// System hook: mentioned-tracker.
//
// Extracts candidate file paths / URLs from session.user_message and
// session.post_tool_use payloads. For each candidate that maps to a *known*
// ACI context node id or exact context node path, append a `mentioned[]`
// entry through ContextRepo.
//
// Phase 6 wires the real ACI repo; unknown candidates are silently dropped —
// Matches exact path/id only (fuzzy / prefix推后).

import * as path from 'node:path';
import type {
  EventMap,
  HookResult,
} from '@a5/sdk';
import type { HarnessServices } from '../../services.js';
import type { SystemHookFn } from '../bus.js';

export interface MentionedTrackerDeps {
  services: HarnessServices;
}

type Event = 'session.user_message' | 'session.post_tool_use';

export function createMentionedTracker(
  deps: MentionedTrackerDeps,
): SystemHookFn<Event> {
  return async (
    payload: EventMap[Event],
  ): Promise<Partial<HookResult<Event>>> => {
    const candidates = collectCandidates(payload);
    if (candidates.length === 0) return {};

    const workspaceId = (payload as { workspace_id?: unknown }).workspace_id;
    if (typeof workspaceId !== 'string' || workspaceId === '') return {};
    const ws = await deps.services.workspaces.findById(workspaceId);
    if (!ws) return {};

    const sessionId = (payload as { session_id?: string }).session_id ?? '';
    if (sessionId.trim() === '') return {};

    if (await isAutonomousSession(deps, ws.id, sessionId)) return {};

    const aci = deps.services.aciFor(ws.id);
    const now = new Date().toISOString();
    let added = 0;
    const matchedIds = new Set<string>();
    for (const raw of candidates) {
      const matches = matchedNodeIds(raw, ws.root, aci.context);
      for (const matched of matches) {
        if (matchedIds.has(matched)) continue;
        matchedIds.add(matched);
        const wrote = aci.context.appendMention(matched, {
          time: now,
          session_id: sessionId,
        });
        if (wrote) added += 1;
      }
    }

    if (added > 0) {
      await deps.services.daemonLog
        .write({
          level: 'debug',
          source: 'hook',
          source_detail: 'mentioned-tracker',
          event: 'mention.appended',
          fields: { count: added },
        })
        .catch(() => {});
    }

    return {};
  };
}

async function isAutonomousSession(
  deps: MentionedTrackerDeps,
  workspaceId: string,
  sessionId: string,
): Promise<boolean> {
  try {
    const meta = await deps.services.sessions.findMetaById(workspaceId, sessionId);
    return meta?.type === 'autonomous';
  } catch {
    return false;
  }
}

// ── candidate extraction ────────────────────────────────────────────────────

const PATH_REGEX =
  /(?:^|[\s(`'"])((?:[/~]|\.{1,2}\/)[A-Za-z0-9_\-./+@:]+)(?=[\s)`'"]|$)/g;
const URL_REGEX = /\bhttps?:\/\/[^\s)>"']+/g;
const ACI_ID_REGEX = /\b(?!https?:\/\/)([A-Za-z][A-Za-z0-9_-]*:[^\s)>"']+)/g;

function collectCandidates(payload: EventMap[Event]): string[] {
  const out = new Set<string>();
  if (isPostToolUsePayload(payload)) {
    walk(payload.tool_result, out);
    return [...out];
  }
  walk(payload, out);
  return [...out];
}

function isPostToolUsePayload(
  payload: EventMap[Event],
): payload is EventMap['session.post_tool_use'] {
  return typeof (payload as { tool_name?: unknown }).tool_name === 'string'
    && typeof (payload as { tool_use_id?: unknown }).tool_use_id === 'string'
    && 'tool_result' in payload;
}

function walk(value: unknown, sink: Set<string>): void {
  if (value === null || value === undefined) return;
  if (typeof value === 'string') {
    extract(value, sink);
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) walk(v, sink);
    return;
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      walk(v, sink);
    }
  }
}

function extract(text: string, sink: Set<string>): void {
  for (const m of text.matchAll(PATH_REGEX)) sink.add(m[1]!);
  for (const m of text.matchAll(URL_REGEX)) sink.add(m[0]!);
  for (const m of text.matchAll(ACI_ID_REGEX)) sink.add(m[1]!);
}

type MentionContextRepo = Pick<
  ReturnType<HarnessServices['aciFor']>['context'],
  'exists' | 'list'
>;

function matchedNodeIds(
  raw: string,
  workspaceRoot: string,
  context: MentionContextRepo,
): string[] {
  const out = new Set<string>();
  for (const id of nodeIdCandidates(raw, workspaceRoot)) {
    if (context.exists(id)) out.add(id);
  }
  for (const candidatePath of contextPathCandidates(raw, workspaceRoot)) {
    const nodes = context.list({
      pathPrefix: candidatePath,
      tombstoned: 'exclude',
      limit: 50,
    });
    for (const node of nodes) {
      if (node.path === candidatePath) out.add(node.id);
    }
  }
  return [...out];
}

function nodeIdCandidates(raw: string, workspaceRoot: string): string[] {
  const out = new Set<string>();
  const value = raw.replace(/[.,;]+$/g, '');
  if (value === '') return [];

  out.add(value);

  const namespaced = value.match(/^([A-Za-z][A-Za-z0-9_-]*):(.*)$/);
  if (namespaced && !value.startsWith('http://') && !value.startsWith('https://')) {
    const source = namespaced[1]!;
    const inner = namespaced[2]!;
    if (inner !== '') {
      for (const v of workspacePathVariants(inner, workspaceRoot)) {
        out.add(`${source}:${v}`);
      }
    }
  }

  return [...out];
}

function contextPathCandidates(raw: string, workspaceRoot: string): string[] {
  const value = raw.replace(/[.,;]+$/g, '');
  if (value === '') return [];

  if (value.startsWith('http://') || value.startsWith('https://')) {
    return [value];
  }

  const namespaced = value.match(/^([A-Za-z][A-Za-z0-9_-]*):(.*)$/);
  if (namespaced && namespaced[2] !== '') return [];

  return workspacePathVariants(value, workspaceRoot);
}

function workspacePathVariants(raw: string, workspaceRoot: string): string[] {
  const out = new Set<string>([raw]);
  const noDot = raw.replace(/^\.\//, '');
  out.add(noDot);
  if (path.isAbsolute(raw)) {
    const rel = path.relative(workspaceRoot, raw);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) out.add(rel);
  }
  return [...out].filter((v) => v !== '');
}
