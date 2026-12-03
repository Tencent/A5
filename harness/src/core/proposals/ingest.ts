import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import type {
  PluginManifest,
  ProposalEvidenceMetrics,
  ProposalEvidenceRef,
  ProposalEvidenceSourceDefinition,
  PublishEvidenceErrorCode,
  PublishProposalEvidenceInput,
  PublishProposalEvidenceResult,
} from '@a5/sdk';
import type { HarnessServices } from '../services.js';
import { PROPOSAL_OBJECT_UNKNOWN_FIELDS, renderProposalUnknownFields } from '../../prompts.js';
import {
  ProposalStoreConflictError,
  ProposalStoreResourceError,
} from './store.js';

const execFileAsync = promisify(execFile);
const SOURCE_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const MAX_INT = 2_147_483_647;

export class ProposalPublishError extends Error {
  readonly code = -32100;
  readonly data: {
    proposal_error: {
      code: PublishEvidenceErrorCode;
      message: string;
      retryable: boolean;
      retry_after_ms?: number;
    };
  };

  constructor(
    errorCode: PublishEvidenceErrorCode,
    message: string,
    retryable = false,
    retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'ProposalPublishError';
    this.data = {
      proposal_error: {
        code: errorCode,
        message,
        retryable,
        ...(retryAfterMs !== undefined ? { retry_after_ms: retryAfterMs } : {}),
      },
    };
  }
}

export async function publishPluginEvidence(options: {
  services: HarnessServices;
  workspaceId: string;
  workspaceRoot: string;
  manifest: PluginManifest | undefined;
  publisherPlugin: string;
  params: Record<string, unknown>;
}): Promise<PublishProposalEvidenceResult> {
  const { manifest, publisherPlugin, params } = options;
  rejectUnknownKeys(params, [
    'source_id',
    'idempotency_key',
    'occurred_at',
    'refs',
    'metrics',
    'derived_from',
  ]);
  if (!manifest || manifest.name !== publisherPlugin) {
    throw new ProposalPublishError('SOURCE_NOT_DECLARED', 'publisher is not registered');
  }
  if (Buffer.byteLength(JSON.stringify(params), 'utf8') > 64 * 1024) {
    throw invalid('serialized payload exceeds 64 KiB');
  }
  const sourceId = expectString(params['source_id'], 'source_id');
  if (!SOURCE_ID.test(sourceId)) throw invalid('source_id has an invalid format');
  const source = (manifest.proposal_evidence_sources ?? []).find(
    (definition) => definition.id === sourceId,
  );
  if (!source) {
    throw new ProposalPublishError('SOURCE_NOT_DECLARED', 'source is not declared by the plugin');
  }

  const store = await options.services.proposalStoreFor(options.workspaceId);
  // Registration is repeated here intentionally: manifest events are async,
  // while the first publish may arrive immediately after load.
  await store.registerSource({
    publisher: { kind: 'plugin', id: publisherPlugin },
    sourceId,
    signalClass: source.signal_class,
    definition: source as unknown as Record<string, unknown>,
  });

  const input = await validateInput(options, source);
  try {
    return await store.publishEvidence({
      publisher: { kind: 'plugin', id: publisherPlugin },
      sourceId,
      input,
    });
  } catch (error) {
    if (error instanceof ProposalStoreResourceError) {
      throw new ProposalPublishError(
        'RESOURCE_EXHAUSTED',
        error.message,
        true,
        error.retryAfterMs,
      );
    }
    if (error instanceof ProposalStoreConflictError) {
      const code = error.message === 'IDEMPOTENCY_CONFLICT'
        ? 'IDEMPOTENCY_CONFLICT'
        : error.message === 'SOURCE_NOT_DECLARED'
          ? 'SOURCE_NOT_DECLARED'
          : 'INVALID_ARGUMENT';
      throw new ProposalPublishError(code, error.message);
    }
    throw error;
  }
}

async function validateInput(
  options: {
    services: HarnessServices;
    workspaceId: string;
    workspaceRoot: string;
    params: Record<string, unknown>;
  },
  source: ProposalEvidenceSourceDefinition,
): Promise<Omit<PublishProposalEvidenceInput, 'source_id' | 'metrics'> & {
  metrics: ProposalEvidenceMetrics;
}> {
  const idempotencyKey = expectString(options.params['idempotency_key'], 'idempotency_key');
  if (
    Buffer.byteLength(idempotencyKey, 'utf8') < 1 ||
    Buffer.byteLength(idempotencyKey, 'utf8') > 256
  ) throw invalid('idempotency_key must be 1-256 UTF-8 bytes');
  const occurredAt = expectString(options.params['occurred_at'], 'occurred_at');
  const normalizedOccurredAt = parseRfc3339(occurredAt);
  if (!normalizedOccurredAt) {
    throw invalid('occurred_at must be an RFC 3339 timestamp');
  }
  const rawRefs = options.params['refs'];
  if (!Array.isArray(rawRefs) || rawRefs.length < 1 || rawRefs.length > 32) {
    throw invalid('refs must contain 1-32 entries');
  }
  const refs: ProposalEvidenceRef[] = [];
  for (const raw of rawRefs) {
    refs.push(await validateRef(options, raw));
  }
  const rawDerived = options.params['derived_from'];
  if (rawDerived !== undefined && (!Array.isArray(rawDerived) || rawDerived.length > 32)) {
    throw invalid('derived_from must contain at most 32 Evidence IDs');
  }
  const derivedFrom = (rawDerived ?? []).map((value: unknown) => {
    if (typeof value !== 'string' || !value) throw invalid('derived_from values must be non-empty strings');
    return value;
  });
  return {
    idempotency_key: idempotencyKey,
    occurred_at: normalizedOccurredAt,
    refs,
    metrics: validateMetrics(options.params['metrics'], source.signal_class),
    derived_from: derivedFrom,
  };
}

async function validateRef(
  options: {
    services: HarnessServices;
    workspaceId: string;
    workspaceRoot: string;
  },
  raw: unknown,
): Promise<ProposalEvidenceRef> {
  if (!isRecord(raw) || typeof raw['kind'] !== 'string') throw invalid('invalid Evidence ref');
  if (raw['kind'] === 'session_turn') {
    exactKeys(raw, ['kind', 'session_id', 'turn_id']);
    const sessionId = expectString(raw['session_id'], 'session_id');
    const turnId = expectString(raw['turn_id'], 'turn_id');
    const meta = await options.services.sessions.findMetaById(options.workspaceId, sessionId);
    if (!meta || meta.type !== 'interactive') throw invalid('session_turn is not an interactive session in this workspace');
    if (meta.active_turn?.turn_id === turnId) {
      throw invalid('session_turn is still active and has not committed');
    }
    const session = await options.services.sessions.loadAny(options.workspaceId, sessionId);
    if (session.meta.active_turn?.turn_id === turnId) {
      throw invalid('session_turn is still active and has not committed');
    }
    const messages = await session.loadDisplayMessages();
    if (!messages.some((message) => message.turn_id === turnId)) {
      throw invalid('session_turn is not committed in this workspace');
    }
    return { kind: 'session_turn', session_id: sessionId, turn_id: turnId };
  }
  if (raw['kind'] === 'aci_node') {
    exactKeys(raw, ['kind', 'node_id', 'revision']);
    const nodeId = expectString(raw['node_id'], 'node_id');
    const node = options.services.aciFor(options.workspaceId).context.get(nodeId);
    if (!node) throw invalid('aci_node does not exist in this workspace');
    const revision = raw['revision'];
    if (revision !== undefined && typeof revision !== 'string') throw invalid('aci_node revision must be a string');
    if (revision !== undefined && revision !== node.updated_at) {
      throw invalid('aci_node revision does not match current workspace state');
    }
    return { kind: 'aci_node', node_id: nodeId, ...(revision ? { revision } : {}) };
  }
  if (raw['kind'] === 'workspace_path') {
    exactKeys(raw, ['kind', 'path', 'revision']);
    const relative = normalizedWorkspacePath(expectString(raw['path'], 'path'));
    const target = path.resolve(options.workspaceRoot, relative);
    const rootReal = await fs.realpath(options.workspaceRoot);
    const targetReal = await fs.realpath(target).catch(() => null);
    if (!targetReal || !isContained(rootReal, targetReal)) {
      throw invalid('workspace_path does not resolve inside this workspace');
    }
    const revision = await validatePathRevision(options.workspaceRoot, relative, targetReal, raw['revision']);
    const localfsNode = options.services
      .aciFor(options.workspaceId)
      .context.list({
        source: 'localfs',
        pathPrefix: relative,
        tombstoned: 'exclude',
        limit: 2,
      })
      .find((node) => node.path === relative);
    if (localfsNode) {
      return {
        kind: 'aci_node',
        node_id: localfsNode.id,
        revision: localfsNode.updated_at,
      };
    }
    return { kind: 'workspace_path', path: relative, ...(revision ? { revision } : {}) };
  }
  throw invalid('unsupported Evidence ref kind');
}

function parseRfc3339(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 || month > 12 ||
    day < 1 || day > daysInMonth(year, month) ||
    hour > 23 || minute > 59 || second > 59
  ) return null;
  const zone = match[7]!;
  if (zone !== 'Z' && zone !== 'z') {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  }
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function validateMetrics(raw: unknown, signalClass: ProposalEvidenceSourceDefinition['signal_class']): ProposalEvidenceMetrics {
  if (!isRecord(raw)) throw invalid('metrics must be an object');
  if (signalClass === 'conversation_activity') {
    exactKeys(raw, ['completed_turns', 'user_text_tokens']);
    return {
      signal_class: signalClass,
      completed_turns: metric(raw['completed_turns'], 'completed_turns'),
      user_text_tokens: metric(raw['user_text_tokens'], 'user_text_tokens'),
    };
  }
  if (signalClass === 'context_change') {
    exactKeys(raw, ['created', 'changed', 'deleted']);
    return {
      signal_class: signalClass,
      created: metric(raw['created'], 'created'),
      changed: metric(raw['changed'], 'changed'),
      deleted: metric(raw['deleted'], 'deleted'),
    };
  }
  exactKeys(raw, ['net_new_items']);
  return {
    signal_class: signalClass,
    net_new_items: metric(raw['net_new_items'], 'net_new_items'),
  };
}

async function validatePathRevision(
  workspaceRoot: string,
  relative: string,
  targetReal: string,
  raw: unknown,
): Promise<Extract<ProposalEvidenceRef, { kind: 'workspace_path' }>['revision'] | undefined> {
  if (raw === undefined) return undefined;
  if (!isRecord(raw) || (raw['kind'] !== 'content_hash' && raw['kind'] !== 'git_range')) {
    throw invalid('invalid workspace_path revision');
  }
  if (raw['kind'] === 'content_hash') {
    exactKeys(raw, ['kind', 'value']);
    const expected = expectString(raw['value'], 'revision.value');
    const stat = await fs.stat(targetReal);
    if (!stat.isFile()) throw invalid('content_hash revision requires a file');
    const actual = createHash('sha256').update(await fs.readFile(targetReal)).digest('hex');
    if (actual !== expected) throw invalid('workspace_path content_hash does not match');
    return { kind: 'content_hash', value: expected };
  }
  exactKeys(raw, ['kind', 'from', 'to']);
  const to = expectString(raw['to'], 'revision.to');
  const from = raw['from'] === undefined ? undefined : expectString(raw['from'], 'revision.from');
  if (!GIT_OBJECT_ID.test(to) || (from !== undefined && !GIT_OBJECT_ID.test(from))) {
    throw invalid('workspace_path git_range revisions must be full Git object IDs');
  }
  try {
    const nestedGit = await fs.stat(path.join(targetReal, '.git')).catch(() => null) !== null;
    const gitRoot = nestedGit ? targetReal : workspaceRoot;
    await execFileAsync(
      'git',
      ['cat-file', '-e', nestedGit ? `${to}^{commit}` : `${to}:${relative}`],
      { cwd: gitRoot },
    );
    if (from) await execFileAsync('git', ['cat-file', '-e', `${from}^{commit}`], { cwd: gitRoot });
  } catch {
    throw invalid('workspace_path git_range cannot be verified');
  }
  return { kind: 'git_range', ...(from ? { from } : {}), to };
}

function normalizedWorkspacePath(value: string): string {
  if (value.includes('\0') || path.isAbsolute(value) || value.includes('\\')) {
    throw invalid('workspace_path must be a normalized relative path');
  }
  const normalized = path.posix.normalize(value);
  if (!value || normalized !== value || normalized === '..' || normalized.startsWith('../')) {
    throw invalid('workspace_path must be a normalized relative path');
  }
  return normalized;
}

function isContained(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function exactKeys(value: Record<string, unknown>, keys: string[]): void {
  const allowed = new Set(keys);
  if (Object.keys(value).some((key) => !allowed.has(key))) throw invalid(PROPOSAL_OBJECT_UNKNOWN_FIELDS);
  if (keys.filter((key) => key !== 'revision' && key !== 'from').some((key) => !(key in value))) {
    throw invalid('object is missing required fields');
  }
}

function rejectUnknownKeys(value: Record<string, unknown>, keys: string[]): void {
  const allowed = new Set(keys);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    throw invalid(renderProposalUnknownFields(unknown));
  }
}

function metric(value: unknown, field: string): number {
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > MAX_INT) {
    throw invalid(`${field} must be an integer from 0 to ${MAX_INT}`);
  }
  return value as number;
}

function expectString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw invalid(`${field} must be a non-empty string`);
  return value;
}

function invalid(message: string): ProposalPublishError {
  return new ProposalPublishError('INVALID_ARGUMENT', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
