import { createReadStream } from 'node:fs';
import { PROPOSAL_STORE_ERRORS } from '../../prompts.js';
import { ProposalStoreCorruptionError } from './store-contract.js';

/** Streaming V1 top-level object reader. Only one array element is buffered. */
export async function* readSnapshotRecords(
  file: string,
  maxBytes: number,
): AsyncGenerator<{
  collection: string;
  ordinal: number;
  value: unknown;
}> {
  let phase:
    | 'open'
    | 'key'
    | 'colon'
    | 'value'
    | 'array'
    | 'after_value'
    | 'after_element'
    | 'done' = 'open';
  let token = '',
    key = '',
    ordinal = 0,
    depth = 0,
    quoted = false,
    escaped = false;
  let capturing = false,
    bytes = 0,
    allowEnd = true;
  const seen = new Set<string>();
  let inEpoch = false;
  const bad = (): never => {
    throw new ProposalStoreCorruptionError(
      PROPOSAL_STORE_ERRORS.INVALID_STREAMING_PROPOSAL_SNAPSHOT,
    );
  };
  const parse = () => {
    try {
      return JSON.parse(token);
    } catch {
      return bad();
    }
  };
  for await (const chunk of createReadStream(file, {
    encoding: 'utf8',
    highWaterMark: 64 * 1024,
  })) {
    for (const char of chunk) {
      if (capturing) {
        // Primitive values end before their delimiter; process that delimiter below.
        if (!quoted && depth === 0 && /[ \t\r\n,}\]]/.test(char)) {
          const value = parse();
          capturing = false;
          if (phase === 'key') bad();
          yield {
            collection: key,
            ordinal: phase === 'array' ? ordinal++ : -1,
            value,
          };
          phase = phase === 'array' ? 'after_element' : 'after_value';
          token = '';
        } else {
          token += char;
          bytes += Buffer.byteLength(char);
          if (bytes > maxBytes)
            throw new ProposalStoreCorruptionError(
              PROPOSAL_STORE_ERRORS.PROPOSAL_MIGRATION_RECORD_EXCEEDS_CONFIGURED_BYTE_BUDGET,
            );
          if (quoted) {
            if (escaped) escaped = false;
            else if (char === '\\') escaped = true;
            else if (char === '"') quoted = false;
          } else if (char === '"') quoted = true;
          else if (char === '{' || char === '[') depth++;
          else if (char === '}' || char === ']') depth--;
          if (depth < 0) bad();
          if (
            !quoted &&
            depth === 0 &&
            (char === '"' || char === '}' || char === ']')
          ) {
            const value = parse();
            capturing = false;
            token = '';
            if (phase === 'key') {
              if (typeof value !== 'string') bad();
              if (!inEpoch && (value as string).includes('.')) bad();
              key = inEpoch ? `aci_epoch.${value}` : (value as string);
              if (seen.has(key)) bad();
              seen.add(key);
              phase = 'colon';
            } else {
              yield {
                collection: key,
                ordinal: phase === 'array' ? ordinal++ : -1,
                value,
              };
              phase = phase === 'array' ? 'after_element' : 'after_value';
            }
          }
          continue;
        }
      }
      if (/[ \t\r\n]/.test(char)) continue;
      if (phase === 'done') bad();
      if (phase === 'open') {
        if (char !== '{') bad();
        phase = 'key';
        allowEnd = true;
        continue;
      }
      if (phase === 'key' && char === '}' && allowEnd) {
        if (inEpoch) {
          inEpoch = false;
          phase = 'after_value';
        } else phase = 'done';
        continue;
      }
      if (phase === 'colon') {
        if (char !== ':') bad();
        phase = 'value';
        continue;
      }
      if (phase === 'after_value') {
        if (char === '}') {
          if (inEpoch) {
            inEpoch = false;
            phase = 'after_value';
          } else phase = 'done';
        } else if (char === ',') {
          phase = 'key';
          allowEnd = false;
        } else bad();
        continue;
      }
      if (phase === 'after_element') {
        if (char === ']') phase = 'after_value';
        else if (char === ',') {
          phase = 'array';
          allowEnd = false;
        } else bad();
        continue;
      }
      if (phase === 'array' && char === ']' && allowEnd) {
        phase = 'after_value';
        continue;
      }
      if (phase === 'value' && key === 'aci_epoch' && char === '{') {
        inEpoch = true;
        phase = 'key';
        allowEnd = true;
        yield { collection: 'aci_epoch', ordinal: -3, value: true };
        continue;
      }
      if (phase === 'value' && char === '[') {
        phase = 'array';
        ordinal = 0;
        allowEnd = true;
        yield { collection: key, ordinal: -2, value: [] };
        continue;
      }
      if (phase === 'key' && char !== '"') bad();
      capturing = true;
      token = char;
      bytes = Buffer.byteLength(char);
      quoted = char === '"';
      escaped = false;
      depth = char === '{' || char === '[' ? 1 : 0;
    }
  }
  if (capturing || phase !== 'done') bad();
}
