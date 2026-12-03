// Runtime-validated compaction submission. Final assistant prose is never a commit.
import { defineTool, defineHook, getSessionMeta, memoryOverviewStatus, memoryPositiveInt, pluginLog } from '@a5/sdk/runtime';
import { countTokens } from '@a5/sdk/token';
import type { SessionPostToolUsePayload } from '@a5/sdk';
import { canonicalMemoryPath, readMemorySnapshot } from './annotations.js';
import { MEMORY_COMPACTION_REASON, MEMORY_COMPACTION_TOOL, MEMORY_COMPACTION_INVALID } from './prompts.js';
import type { Scope } from './paths.js';

interface CandidateRun {
  scope: Scope;
  root: string;
  source: string;
  sourceId: string;
  pages: string[];
  readPages: Set<number>;
  written: Set<string>;
  verified: Map<string, string>;
  failures: Set<string>;
  candidate?: { overview: string; preserved: Array<{ path: string; digest: string }> };
}
const runs = new Map<string, CandidateRun>();
const pending = new Map<string, CandidateRun>();
export function prepareCompaction(input: {scope: Scope; root: string; source: string; sourceId: string}): void {
  // <= 256 estimated tokens/page, including CJK. The compact input stays small
  // even when legacy MEMORY.md is larger than the model context window.
  const pages: string[] = [];
  const pageLimit = memoryPositiveInt('A5_MEMORY_COMPACTION_PAGE_TOKENS', 256);
  let page = '';
  for (const char of input.source) {
    if (page && countTokens(page + char) > pageLimit) { pages.push(page); page = ''; }
    page += char;
  }
  if (page) pages.push(page);
  pending.set(input.sourceId, {...input, pages, readPages: new Set(), written: new Set(), verified: new Map(), failures: new Set()});
}
export function endCompaction(sourceId: string): CandidateRun['candidate'] {
  const run = pending.get(sourceId);
  pending.delete(sourceId);
  for (const [id, value] of runs) if (value === run) runs.delete(id);
  return run?.candidate;
}
async function runForSession(workspaceId: string, sessionId: string): Promise<CandidateRun | undefined> {
  const existing = runs.get(sessionId);
  if (existing) return existing;
  if (pending.size === 0) return undefined;
  const meta = await getSessionMeta(workspaceId, sessionId);
  const prefix = `${MEMORY_COMPACTION_REASON}:`;
  if (!meta?.spawner?.reason.startsWith(prefix)) return undefined;
  const run = pending.get(meta.spawner.reason.slice(prefix.length));
  if (run) runs.set(sessionId, run);
  return run;
}
export const trackCompactionAttempt = defineHook('session.pre_tool_use', async (payload, ctx) => {
  try {
    const run = await runForSession(ctx.workspace_id, payload.session_id);
    if (!run) return {};
    if (payload.tool_name === 'memory_compaction') {
      if (payload.tool_args['action'] === 'submit') {
        run.candidate = undefined;
        if (run.readPages.size !== run.pages.length || run.failures.size > 0) return { block: { reason: MEMORY_COMPACTION_INVALID } };
      }
      return {};
    }
    const relative = payload.tool_args['path'];
    if (payload.tool_args['scope'] === run.scope && typeof relative === 'string') {
      run.failures.add(`${payload.tool_name}:${canonicalMemoryPath(relative)}`);
      run.candidate = undefined;
    }
  } catch (error) {
    pluginLog('error', 'memory.compaction.attempt_failed', 'Compaction attempt validation failed', { scope: 'hook' }, { code: 'hook.internal_error', source: 'plugin', retryable: false, message: String(error), cause: error instanceof Error ? { name: error.name, message: error.message, stack: error.stack } : undefined });
    return { block: { reason: MEMORY_COMPACTION_INVALID } };
  }
  return {};
}, { id: 'memory-compaction-attempt' });
export function observeCompactionTool(payload: SessionPostToolUsePayload): void {
  const run = runs.get(payload.session_id);
  if (!run || payload.tool_name === 'memory_compaction') return;
  const scope = payload.tool_args['scope'];
  const relative = payload.tool_args['path'];
  if (scope !== run.scope || typeof relative !== 'string') return;
  let canonical: string;
  try { canonical = canonicalMemoryPath(relative); } catch { run.failures.add(payload.tool_use_id); run.candidate = undefined; return; }
  const key = `${payload.tool_name}:${canonical}`;
  if (payload.tool_result.type !== 'ok') { run.failures.add(key); run.candidate = undefined; return; }
  run.failures.delete(key);
  if (payload.tool_name === 'memory_write' || payload.tool_name === 'memory_edit') {
    run.written.add(canonical); run.verified.delete(canonical); run.candidate = undefined;
  }
  if (payload.tool_name === 'memory_read') {
    const value = payload.tool_result.annotations?.['a5.memory/v1'];
    if (value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value['memories'])) {
      for (const item of value['memories']) {
        if (item && typeof item === 'object' && !Array.isArray(item) && item['scope'] === scope &&
            item['path'] === canonical && typeof item['contentDigest'] === 'string') run.verified.set(canonical, item['contentDigest']);
      }
    }
  }
}
export const memoryCompaction = defineTool<{
  scope: Scope; action: 'read' | 'submit'; page?: number; overview?: string; preserved_paths?: string[];
}, unknown>({
  name: 'memory_compaction',
  ...MEMORY_COMPACTION_TOOL,
  handler: async (args, ctx) => {
    const run = await runForSession(ctx.workspace_id, ctx.session_id);
    if (!run || args.scope !== run.scope) throw new Error(MEMORY_COMPACTION_INVALID);
    if (args.action === 'read') {
      const page = args.page ?? 0;
      if (!Number.isInteger(page) || page < 0 || page >= run.pages.length) throw new Error(MEMORY_COMPACTION_INVALID);
      run.readPages.add(page);
      return { page, page_count: run.pages.length, source: run.pages[page], next_page: page + 1 < run.pages.length ? page + 1 : null };
    }
    if (args.action !== 'submit' || !args.overview?.trim() || !Array.isArray(args.preserved_paths) ||
        run.readPages.size !== run.pages.length || run.failures.size > 0 ||
        memoryOverviewStatus(args.overview).tokens > memoryOverviewStatus('').target) throw new Error(MEMORY_COMPACTION_INVALID);
    const preserved: Array<{ path: string; digest: string }> = [];
    for (const relative of new Set([...run.written, ...args.preserved_paths.map(canonicalMemoryPath)])) {
      const expected = run.verified.get(relative);
      if (!expected) throw new Error(MEMORY_COMPACTION_INVALID);
      const current = await readMemorySnapshot(run.root, run.scope, relative);
      if (current.contentDigest !== expected) throw new Error(MEMORY_COMPACTION_INVALID);
      preserved.push({ path: current.path, digest: current.contentDigest });
    }
    run.candidate = { overview: args.overview, preserved };
    return { accepted: true, tokens: memoryOverviewStatus(args.overview).tokens };
  },
});
