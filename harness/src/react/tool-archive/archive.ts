// Tool result archive.
//
// When a tool's textual output is large, we:
//   1. write the full text to `.a5/sessions/<type>/<id>/tool_results/<tool_use_id>.txt`
//      via `Session.writeToolResult`
//   2. shrink the in-conversation `content` to a truncated prefix + a notice
//      pointing the model at the workspace-relative archive file.
//
// Thresholds:
//   bash → 10 000 chars
//   read → 20 000 chars
//
// Coverage is deliberately limited to these two. `web_fetch`,
// `memory_read`, `web_search(include_content)`, Wiki page
// reads and dynamic MCP results pass through untouched — do NOT describe this
// archive as a safety net for them. The fetch tools carry their own
// dereferenceable reference instead: a digest or prefix always
// ships a `raw_content_path`, and a cache failure honestly returns the full
// body rather than a truncation with nowhere to read back from.

import type { ToolResult } from '@a5/sdk';
import type { Session } from '../../core/session/index.js';
import { renderToolArchiveNotice, isReadResult, renderReadResult } from '../../prompts.js';

export const TOOL_TRUNCATE_THRESHOLDS: Readonly<Record<string, number>> = {
  bash: 10_000,
  read: 20_000,
};

export interface MaybeArchiveInput {
  session: Session;
  toolName: string;
  toolUseId: string;
  result: ToolResult;
}

export async function maybeArchive(
  input: MaybeArchiveInput,
): Promise<ToolResult> {
  const threshold = TOOL_TRUNCATE_THRESHOLDS[input.toolName];
  if (threshold === undefined) return input.result;
  if (input.result.type !== 'ok') return input.result;

  const readResult = input.toolName === 'read' && isReadResult(input.result.content)
    ? input.result.content : undefined;
  const text = readResult ? renderReadResult(readResult) :
    typeof input.result.content === 'string'
      ? input.result.content
      : JSON.stringify(input.result.content, null, 2);
  if (text.length <= threshold) return input.result;

  const archive = await input.session.writeToolResult(input.toolUseId, text);
  const notice = (omittedChars: number) => renderToolArchiveNotice({
    relativePath: archive.relativePath,
    sizeLabel: formatBytes(archive.sizeBytes),
    lineCount: countLines(text),
    omittedChars,
  });
  const truncated = readResult
    ? renderReadResult(readResult, { maxChars: threshold, archiveNotice: notice })
    : text.slice(0, threshold) + `\n\n${notice(text.length - threshold)}`;
  // The conversation no longer contains the exact original body, so hidden
  // provenance attached to that body must not survive this transform.
  return { type: 'ok', content: truncated };
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  return text.split('\n').length;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${formatOneDecimal(kib)} KiB`;
  const mib = kib / 1024;
  if (mib < 1024) return `${formatOneDecimal(mib)} MiB`;
  return `${formatOneDecimal(mib / 1024)} GiB`;
}

function formatOneDecimal(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}
