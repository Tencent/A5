import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { getSessionMeta, ipcRequest, pluginLog } from '@a5/sdk/runtime';
import { defineWikiTool as defineTool } from './tool.js';
import {
  compileBoundedTextQuery,
  scoreBoundedTextQuery,
  type AciContextNode,
  type AciSemanticNode,
  type ToolCallContext,
} from '@a5/sdk';
import { activeWikiRun, wikiRunReason } from './runtime-state.js';
import { loadRun, saveRun, withStagingMutation } from './store.js';
import { listMemoryMarkdownFiles, searchMemoryRoot } from './memory-search.js';
import type {
  WikiObservedSource,
  WikiProvenanceClass,
  WikiSourceDescriptor,
  WikiSourceKind,
} from './schemas.js';
import { assertPathWithoutSymlink, safeWithin } from './paths.js';
import { conversationMessageProvenance, readInteractiveSessionLines } from './conversation.js';
import {
  WIKI_INVALID_SOURCE_CURSOR_ERROR,
  WIKI_MODEL_ERROR,
  WIKI_SOURCE_READ_CURSOR_DESCRIPTION,
  WIKI_SOURCE_READ_DESCRIPTION,
  WIKI_SOURCE_READ_REF_DESCRIPTION,
  WIKI_TRIGGER_CURSOR_ERROR,
} from './prompts.js';
import { envInt } from './env.js';

const MAX_BYTES_DEFAULT = envInt('A5_WIKI_SOURCE_RESULT_MAX_BYTES', 20_000);
const MAX_SEARCH_CANDIDATES = 10_001;
const ACI_CONTEXT_PAGE_SIZE = 500;
const MAX_SESSION_SEARCH_COUNT = envInt('A5_WIKI_SESSION_SEARCH_LIMIT', 50);
const SESSION_SEARCH_CACHE_LIMIT = 256;
const SEARCHABLE_KINDS: Exclude<WikiSourceKind, 'trigger_turn'>[] = [
  'workspace_memory',
  'user_memory',
  'aci_semantic',
  'aci_context',
  'session',
];

interface CatalogResult { sources: Array<{ kind: WikiSourceKind; available: boolean; count?: number; updated_at?: string }>; }
interface SearchArgs { query: string; kinds?: WikiSourceKind[]; limit?: number; cursor?: string; }
interface ReadArgs { ref: string; cursor?: string; max_bytes?: number; }
interface SearchResult {
  query: string;
  results: Array<Record<string, unknown>>;
  next_cursor?: string;
}
interface SearchCandidate {
  /** Stable source identity used for deterministic tie-breaking and keyset pagination. */
  key: string;
  kind: WikiSourceKind;
  title: string;
  snippet: string;
  rank: number;
  descriptor: WikiSourceDescriptor;
}
interface ReadCursor {
  version: 1;
  kind: 'read';
  ref: string;
  revision: string;
  offset: number;
}
interface SearchCursor {
  version: 1;
  kind: 'search';
  signature: string;
  after: string;
}

export interface BoundRegularFile {
  file: string;
  dev: bigint;
  ino: bigint;
}

function sha(value: string): string { return createHash('sha256').update(value).digest('hex'); }

function encodeCursor(cursor: ReadCursor | SearchCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): unknown {
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
  } catch {
    throw new Error(WIKI_INVALID_SOURCE_CURSOR_ERROR);
  }
}

function isUtf8Continuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

function readCursorState(
  cursor: string | undefined,
  ref: string,
): { offset: number; revision?: string } {
  if (!cursor) return { offset: 0 };
  const parsed = decodeCursor(cursor) as Partial<ReadCursor>;
  if (
    parsed.version !== 1 ||
    parsed.kind !== 'read' ||
    parsed.ref !== ref ||
    typeof parsed.revision !== 'string' ||
    parsed.revision.length === 0 ||
    !Number.isSafeInteger(parsed.offset) ||
    parsed.offset! < 0
  ) {
    throw new Error(WIKI_INVALID_SOURCE_CURSOR_ERROR);
  }
  return { offset: parsed.offset!, revision: parsed.revision };
}

function readCursorOffset(
  cursor: string | undefined,
  ref: string,
  revision: string,
  content: Buffer,
): number {
  const parsed = readCursorState(cursor, ref);
  if (
    (parsed.revision !== undefined && parsed.revision !== revision) ||
    parsed.offset > content.byteLength ||
    (parsed.offset > 0 &&
      parsed.offset < content.byteLength &&
      isUtf8Continuation(content[parsed.offset]))
  ) {
    throw new Error(WIKI_INVALID_SOURCE_CURSOR_ERROR);
  }
  return parsed.offset;
}

function contentPage(
  value: string,
  maxBytes: number,
  ref: string,
  revision: string,
  cursor?: string,
): {
  content: { text: string; truncated: boolean };
  next_cursor?: string;
} {
  const buffer = Buffer.from(value, 'utf8');
  const offset = readCursorOffset(cursor, ref, revision, buffer);
  let end = Math.min(buffer.byteLength, offset + maxBytes);
  while (end > offset && end < buffer.byteLength && isUtf8Continuation(buffer[end])) end -= 1;
  const truncated = end < buffer.byteLength;
  return {
    content: { text: buffer.subarray(offset, end).toString('utf8'), truncated },
    ...(truncated ? {
      next_cursor: encodeCursor({ version: 1, kind: 'read', ref, revision, offset: end }),
    } : {}),
  };
}

/** Hash a filesystem source without materializing it, retaining only the
 * requested UTF-8 page plus one byte needed to find a safe end boundary. */
export async function fileContentPage(
  source: BoundRegularFile,
  maxBytes: number,
  ref: string,
  cursor?: string,
): Promise<{
  revision: string;
  content: { text: string; truncated: boolean };
  next_cursor?: string;
}> {
  const requested = readCursorState(cursor, ref);
  const captured = Buffer.allocUnsafe(maxBytes + 1);
  let capturedBytes = 0;
  let position = 0;
  const hash = createHash('sha256');
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(
      source.file,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'ENOENT' || code === 'ENOTDIR') {
      throw new Error(WIKI_MODEL_ERROR.sourceNotRegular);
    }
    throw error;
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      opened.dev !== source.dev ||
      opened.ino !== source.ino
    ) {
      throw new Error(WIKI_MODEL_ERROR.sourceNotRegular);
    }
    const before = await handle.stat();
    if (!before.isFile()) throw new Error(WIKI_MODEL_ERROR.sourceNotRegular);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    while (position < before.size) {
      const length = Math.min(buffer.byteLength, before.size - position);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      const chunkStart = position;
      const chunkEnd = position + bytesRead;
      const requestedEnd = requested.offset + captured.byteLength;
      const copyStart = Math.max(chunkStart, requested.offset);
      const copyEnd = Math.min(chunkEnd, requestedEnd);
      if (copyEnd > copyStart) {
        chunk.copy(
          captured,
          capturedBytes,
          copyStart - chunkStart,
          copyEnd - chunkStart,
        );
        capturedBytes += copyEnd - copyStart;
      }
      position = chunkEnd;
    }
    const after = await handle.stat();
    if (
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs
    ) {
      throw new Error(WIKI_MODEL_ERROR.sourceChangedDuringRead);
    }
  } finally {
    await handle.close();
  }

  const revision = hash.digest('hex');
  if (
    (requested.revision !== undefined && requested.revision !== revision) ||
    requested.offset > position ||
    (requested.offset > 0 &&
      requested.offset < position &&
      (capturedBytes === 0 || isUtf8Continuation(captured[0])))
  ) {
    throw new Error(WIKI_INVALID_SOURCE_CURSOR_ERROR);
  }
  let length = Math.min(maxBytes, position - requested.offset);
  while (
    length > 0 &&
    requested.offset + length < position &&
    isUtf8Continuation(captured[length])
  ) {
    length -= 1;
  }
  const end = requested.offset + length;
  const truncated = end < position;
  return {
    revision,
    content: {
      text: captured.subarray(0, length).toString('utf8'),
      truncated,
    },
    ...(truncated ? {
      next_cursor: encodeCursor({ version: 1, kind: 'read', ref, revision, offset: end }),
    } : {}),
  };
}

function searchSignature(query: string, kinds: WikiSourceKind[]): string {
  return sha(JSON.stringify({ query, kinds }));
}

function searchCursorAfter(cursor: string | undefined, signature: string): string | undefined {
  if (!cursor) return undefined;
  const parsed = decodeCursor(cursor) as Partial<SearchCursor>;
  if (
    parsed.version !== 1 ||
    parsed.kind !== 'search' ||
    parsed.signature !== signature ||
    typeof parsed.after !== 'string' ||
    parsed.after.length === 0
  ) {
    throw new Error(WIKI_INVALID_SOURCE_CURSOR_ERROR);
  }
  return parsed.after;
}

/** Walk each path component and bind the final regular file's identity so the
 * later open cannot be redirected by replacing the file or a parent. */
export async function assertRegularFileWithoutSymlink(
  root: string,
  file: string,
): Promise<BoundRegularFile> {
  const base = path.resolve(root);
  const target = await assertPathWithoutSymlink(base, file);
  const stat = await fs.lstat(target, { bigint: true });
  if (!stat.isFile()) {
    throw new Error(WIKI_MODEL_ERROR.sourceNotRegular);
  }
  return { file: target, dev: stat.dev, ino: stat.ino };
}

async function requireRun(ctx: ToolCallContext) {
  const session = await getSessionMeta(ctx.workspace_id, ctx.session_id);
  const reason = session?.spawner?.reason;
  const jobId = reason?.slice(reason.lastIndexOf(':') + 1);
  const active = jobId ? activeWikiRun(ctx.workspace_id, jobId) : null;
  if (!active) throw new Error(WIKI_MODEL_ERROR.noActiveMaintenanceRun);
  if (
    session?.id !== ctx.session_id ||
    session.type !== 'autonomous' ||
    session.spawner?.plugin !== 'workspace-wiki' ||
    session.spawner.reason !== wikiRunReason(active.job)
  ) {
    throw new Error(WIKI_MODEL_ERROR.maintenanceAgentOnly);
  }
  return active;
}

async function issueRef(
  staging: string,
  jobId: string,
  descriptor: WikiSourceDescriptor,
): Promise<string> {
  return withStagingMutation(staging, async () => {
    const run = await loadRun(staging, jobId);
    const ref = `a5://wiki/source/${randomUUID()}`;
    run.issued_refs[ref] = descriptor;
    await saveRun(staging, jobId, run);
    return ref;
  });
}

async function observe(staging: string, jobId: string, source: WikiObservedSource): Promise<void> {
  await withStagingMutation(staging, async () => {
    const run = await loadRun(staging, jobId);
    if (!run.observed_sources.some((candidate) =>
      candidate.uri === source.uri && candidate.revision === source.revision,
    )) {
      run.observed_sources.push(source);
      await saveRun(staging, jobId, run);
      pluginLog('info', 'workspace_wiki.source.read', 'Wiki source revision observed', {
        workspace_id: source.workspace_id,
        source_uri: source.uri,
        source_kind: source.kind,
        revision: source.revision,
        citation_eligible: source.citation_eligible,
      });
    }
  });
}

async function searchMemory(
  run: Awaited<ReturnType<typeof requireRun>>,
  kind: 'workspace_memory' | 'user_memory',
  query: string,
  limit: number,
): Promise<SearchCandidate[]> {
  const root = kind === 'workspace_memory'
    ? path.join(run.workspaceRoot, '.a5', 'memory')
    : userMemoryRoot();
  const compiled = compileBoundedTextQuery(query);
  if (!compiled) return [];
  const q = compiled.normalized;
  const out: SearchCandidate[] = [];
  const hits = await searchMemoryRoot(root, query, limit);
  for (const hit of hits) {
    const file = path.join(root, hit.path);
    let content: string;
    try {
      await assertRegularFileWithoutSymlink(root, file);
      content = await fs.readFile(file, 'utf8');
    } catch { continue; }
    // The Wiki-owned BM25 index controls recall and ranking. This substring
    // lookup only centers the bounded display snippet for literal matches.
    const index = content.toLocaleLowerCase().indexOf(q);
    const rel = hit.path.split(path.sep).join('/');
    const title = hit.name ?? path.posix.basename(rel, '.md');
    const rank = scoreBoundedTextQuery(compiled, title, content);
    if (rank === null) continue;
    out.push({
      key: `${kind}:${rel}`,
      kind,
      title,
      snippet: index >= 0
        ? content.slice(Math.max(0, index - 140), index + 360)
        : content.slice(0, 500),
      rank,
      descriptor: {
        kind,
        workspace_id: run.workspaceId,
        title,
        data: { path: rel },
      },
    });
  }
  return out;
}

function userMemoryRoot(): string {
  const xdg = process.env['XDG_CONFIG_HOME'];
  return xdg ? path.join(xdg, 'a5', 'memory') : path.join(process.env['HOME'] ?? '', '.config', 'a5', 'memory');
}

async function searchAci(
  run: Awaited<ReturnType<typeof requireRun>>,
  kind: 'aci_semantic' | 'aci_context',
  query: string,
  limit: number,
): Promise<SearchCandidate[]> {
  const compiled = compileBoundedTextQuery(query);
  if (!compiled) return [];
  const out: SearchCandidate[] = [];
  if (kind === 'aci_semantic') {
    const { nodes } = await ipcRequest('main/list_aci_semantic', { workspace_id: run.workspaceId });
    for (const node of nodes as AciSemanticNode[]) {
      const rank = scoreBoundedTextQuery(compiled, node.name, node.summary);
      if (rank === null) continue;
      out.push({
        key: `${kind}:${node.id}`,
        kind,
        title: node.name,
        snippet: node.summary.slice(0, 500),
        rank,
        descriptor: {
          kind, workspace_id: run.workspaceId, title: node.name, data: { id: node.id },
        },
      });
      if (out.length >= limit) break;
    }
    return out;
  }
  let cursor: { updated_at: string; id: string } | undefined;
  while (out.length < limit) {
    const { nodes } = await ipcRequest('main/list_aci_context_after_cursor', {
      workspace_id: run.workspaceId,
      ...(cursor ? { cursor } : {}),
      limit: ACI_CONTEXT_PAGE_SIZE,
    });
    for (const node of nodes as AciContextNode[]) {
      const content = `${node.path}\n${node.summary ?? ''}`;
      const title = path.basename(node.path);
      const rank = scoreBoundedTextQuery(compiled, title, content);
      if (rank === null) continue;
      out.push({
        key: `${kind}:${node.id}`,
        kind,
        title,
        snippet: (node.summary ?? node.path).slice(0, 500),
        rank,
        descriptor: {
          kind, workspace_id: run.workspaceId, title,
          data: { id: node.id, updated_at: node.updated_at },
        },
      });
      if (out.length >= limit) break;
    }
    const last = nodes.at(-1);
    if (nodes.length < ACI_CONTEXT_PAGE_SIZE || !last) break;
    cursor = { updated_at: last.updated_at, id: last.id };
  }
  return out;
}

interface InteractiveSessionEntry {
  id: string;
  updatedAt: number;
}

async function interactiveSessions(workspaceRoot: string): Promise<InteractiveSessionEntry[]> {
  try {
    const root = path.join(workspaceRoot, '.a5', 'sessions', 'interactive');
    await assertPathWithoutSymlink(workspaceRoot, root);
    const rootStat = await fs.lstat(root);
    if (!rootStat.isDirectory()) return [];
    const ids = (await fs.readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name);
    const sessions = await Promise.all(ids.map(async (id) => {
      try {
        const metaFile = path.join(root, id, 'session.json');
        await assertRegularFileWithoutSymlink(workspaceRoot, metaFile);
        const stat = await fs.stat(metaFile);
        return { id, updatedAt: stat.mtimeMs };
      } catch {
        return { id, updatedAt: 0 };
      }
    }));
    return sessions.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  } catch { return []; }
}

interface CachedSessionLine {
  index: number;
  raw: string;
  lower: string;
}

interface SessionSearchCacheEntry {
  version: number;
  fingerprint: string;
  lines: CachedSessionLine[];
}

const sessionSearchCache = new Map<string, SessionSearchCacheEntry>();

async function cachedSessionLines(
  workspaceRoot: string,
  id: string,
): Promise<{ version: number; lines: CachedSessionLine[] }> {
  const sessionsRoot = path.join(workspaceRoot, '.a5', 'sessions', 'interactive');
  const dir = safeWithin(sessionsRoot, path.join(sessionsRoot, id));
  const metaFile = path.join(dir, 'session.json');
  await assertRegularFileWithoutSymlink(workspaceRoot, metaFile);
  const meta = JSON.parse(await fs.readFile(metaFile, 'utf8')) as {
    current_conversation_version?: number;
  };
  const version = meta.current_conversation_version ?? 1;
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new Error(WIKI_MODEL_ERROR.invalidSessionConversationVersion);
  }
  const conversation = path.join(dir, `conversation.v${version}.jsonl`);
  await assertRegularFileWithoutSymlink(workspaceRoot, conversation);
  const stat = await fs.stat(conversation);
  const fingerprint = `${version}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  const cacheKey = `${workspaceRoot}\u0000${id}`;
  const cached = sessionSearchCache.get(cacheKey);
  if (cached?.fingerprint === fingerprint) {
    sessionSearchCache.delete(cacheKey);
    sessionSearchCache.set(cacheKey, cached);
    return { version: cached.version, lines: cached.lines };
  }
  const lines = (await readInteractiveSessionLines(workspaceRoot, id, version))
    .filter((line) => !line._synthetic)
    .map((line) => {
      const raw = typeof line.content === 'string'
        ? line.content
        : JSON.stringify(line.content);
      return { index: line.index, raw, lower: raw.toLocaleLowerCase() };
    });
  await assertRegularFileWithoutSymlink(workspaceRoot, metaFile);
  const afterMeta = JSON.parse(await fs.readFile(metaFile, 'utf8')) as {
    current_conversation_version?: number;
  };
  const afterVersion = afterMeta.current_conversation_version ?? 1;
  const afterStat = await fs.stat(conversation);
  if (
    afterVersion === version &&
    `${afterVersion}:${afterStat.size}:${afterStat.mtimeMs}:${afterStat.ctimeMs}` === fingerprint
  ) {
    sessionSearchCache.set(cacheKey, { version, fingerprint, lines });
  }
  while (sessionSearchCache.size > SESSION_SEARCH_CACHE_LIMIT) {
    const oldest = sessionSearchCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    sessionSearchCache.delete(oldest);
  }
  return { version, lines };
}

async function searchSessions(
  run: Awaited<ReturnType<typeof requireRun>>,
  query: string,
  limit: number,
): Promise<SearchCandidate[]> {
  const compiled = compileBoundedTextQuery(query);
  if (!compiled) return [];
  const out: SearchCandidate[] = [];
  const sessions = (await interactiveSessions(run.workspaceRoot)).slice(0, MAX_SESSION_SEARCH_COUNT);
  for (const session of sessions) {
    let snapshot: { version: number; lines: CachedSessionLine[] };
    try { snapshot = await cachedSessionLines(run.workspaceRoot, session.id); } catch { continue; }
    const title = `Session ${session.id.slice(0, 8)}`;
    const rankedLines = snapshot.lines
      .map((line) => ({
        line,
        rank: scoreBoundedTextQuery(compiled, title, line.raw),
      }))
      .filter((entry): entry is typeof entry & { rank: number } =>
        entry.rank !== null,
      )
      .sort((left, right) =>
        right.rank - left.rank || left.line.index - right.line.index,
      );
    const best = rankedLines[0];
    if (!best) continue;
    const { line, rank } = best;
    const matchIndex = line.lower.indexOf(compiled.normalized);
    out.push({
      key: `session:${session.id}`,
      kind: 'session',
      title,
      snippet: line.raw.slice(Math.max(0, matchIndex - 140), matchIndex + 360),
      rank,
      descriptor: {
        kind: 'session', workspace_id: run.workspaceId, title,
        data: {
          session_id: session.id,
          line_index: line.index,
          conversation_version: snapshot.version,
          content_revision: sha(line.raw),
        },
      },
    });
    if (out.length >= limit) break;
  }
  return out;
}

export const workspaceWikiSourceCatalog = defineTool<Record<string, never>, CatalogResult>({
  name: 'workspace_wiki_source_catalog',
  description: 'List available, workspace-bounded Wiki source kinds without returning source bodies.',
  input_schema: { type: 'object', properties: {}, additionalProperties: false },
  handler: async (_args, ctx) => {
    const run = await requireRun(ctx);
    const [workspaceMemory, userMemory, sessions, contexts, semantic] = await Promise.all([
      listMemoryMarkdownFiles(path.join(run.workspaceRoot, '.a5', 'memory')),
      listMemoryMarkdownFiles(userMemoryRoot()),
      interactiveSessions(run.workspaceRoot),
      ipcRequest('main/count_aci_nodes', { workspace_id: run.workspaceId }),
      // Counts only — never `main/list_aci_semantic` here: that handler
      // hydrates and serializes the entire semantic forest across IPC, so a
      // large workspace would pay a whole-graph read on every maintenance start
      // just to print one number.
      ipcRequest('main/count_aci_semantic', { workspace_id: run.workspaceId }),
    ]);
    return {
      sources: [
        ...(run.foreground ? [{ kind: 'trigger_turn' as const, available: true, count: run.foreground.messages.length }] : []),
        { kind: 'workspace_memory', available: true, count: workspaceMemory.length },
        { kind: 'user_memory', available: true, count: userMemory.length },
        { kind: 'aci_context', available: true, count: contexts.count },
        { kind: 'aci_semantic', available: true, count: semantic.count },
        { kind: 'session', available: true, count: sessions.length },
      ],
    };
  },
});

export const workspaceWikiSourceSearch = defineTool<SearchArgs, SearchResult>({
  name: 'workspace_wiki_source_search',
  description: 'Search this workspace Wiki source catalog and return bounded snippets with opaque refs. Snippets cannot be cited.',
  input_schema: {
    type: 'object', properties: {
      query: { type: 'string' }, kinds: { type: 'array', items: { type: 'string' } },
      limit: { type: 'number' }, cursor: { type: 'string' },
    }, required: ['query'], additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const run = await requireRun(ctx);
    const requested = args.kinds ?? SEARCHABLE_KINDS;
    const kinds: WikiSourceKind[] = [...new Set(requested.filter(
      (kind): kind is Exclude<WikiSourceKind, 'trigger_turn'> =>
        SEARCHABLE_KINDS.includes(kind as Exclude<WikiSourceKind, 'trigger_turn'>),
    ))];
    const limit = Math.max(1, Math.min(50, Math.floor(args.limit ?? 10)));
    const signature = searchSignature(args.query, kinds);
    const after = searchCursorAfter(args.cursor, signature);
    const buckets = await Promise.all(kinds.map(async (kind) => {
      if (kind === 'workspace_memory' || kind === 'user_memory') {
        return searchMemory(run, kind, args.query, MAX_SEARCH_CANDIDATES);
      }
      if (kind === 'aci_semantic' || kind === 'aci_context') {
        return searchAci(run, kind, args.query, MAX_SEARCH_CANDIDATES);
      }
      if (kind === 'session') return searchSessions(run, args.query, MAX_SEARCH_CANDIDATES);
      return [];
    }));
    const kindOrder = new Map(kinds.map((kind, index) => [kind, index]));
    const candidates = buckets.flat().sort((a, b) =>
      (kindOrder.get(a.kind) ?? Number.MAX_SAFE_INTEGER) -
        (kindOrder.get(b.kind) ?? Number.MAX_SAFE_INTEGER) ||
      b.rank - a.rank ||
      a.key.localeCompare(b.key),
    );
    const start = after === undefined
      ? 0
      : candidates.findIndex((candidate) => candidate.key === after) + 1;
    if (after !== undefined && start === 0) throw new Error(WIKI_INVALID_SOURCE_CURSOR_ERROR);
    const page = candidates.slice(start, start + limit);
    const results = await Promise.all(page.map(async (candidate) => ({
      ref: await issueRef(run.staging, run.job.id, candidate.descriptor),
      kind: candidate.kind,
      title: candidate.title,
      snippet: candidate.snippet,
    })));
    const last = page.at(-1);
    return {
      query: args.query,
      results,
      ...(last && candidates.length > start + page.length ? {
        next_cursor: encodeCursor({ version: 1, kind: 'search', signature, after: last.key }),
      } : {}),
    };
  },
});

async function sourceForContext(
  run: Awaited<ReturnType<typeof requireRun>>,
  descriptor: WikiSourceDescriptor,
  maxBytes: number,
  ref: string,
  cursor?: string,
): Promise<Record<string, unknown>> {
  const id = String(descriptor.data['id'] ?? '');
  const node = await ipcRequest('main/get_aci_node', { workspace_id: run.workspaceId, id });
  if (!node) throw new Error(WIKI_MODEL_ERROR.aciSourceMissing);
  const context = node as AciContextNode;
  if (descriptor.data['updated_at'] && descriptor.data['updated_at'] !== context.updated_at) {
    return { status: 'revision_changed', ref: null };
  }
  const isLocal = context.source === 'localfs';
  let provenance: WikiProvenanceClass = isLocal ? 'direct_first_party' : 'unverified';
  let locator: Record<string, string> = { path: context.path };
  let label = context.path;
  let content: string | undefined;
  if (!isLocal && context.id.startsWith('webpage:')) {
    const webId = context.id.slice('webpage:'.length);
    if (/^[A-Za-z0-9._-]+$/.test(webId)) {
      const archiveRoot = path.join(run.workspaceRoot, '.a5', 'aci', 'webpage-archive');
      const archive = safeWithin(archiveRoot, path.join(archiveRoot, `${webId}.json`));
      try {
        await assertRegularFileWithoutSymlink(archiveRoot, archive);
        const meta = JSON.parse(await fs.readFile(archive, 'utf8')) as {
          url?: string;
          title?: string;
          content_text?: string;
          content_html?: string;
          fetched_at?: string;
        };
        const archivedBody = typeof meta.content_text === 'string'
          ? meta.content_text
          : typeof meta.content_html === 'string' ? meta.content_html : undefined;
        if (
          typeof meta.url === 'string'
          && meta.url
          && archivedBody !== undefined
          && meta.fetched_at === context.updated_at
        ) {
          content = archivedBody;
          provenance = 'direct_external';
          locator = { url: meta.url };
          label = typeof meta.title === 'string' && meta.title ? `${meta.title} · ${meta.url}` : meta.url;
        }
      } catch { /* no stable archive = unverified */ }
    }
  }
  let revision: string;
  let page: {
    content: { text: string; truncated: boolean };
    next_cursor?: string;
  };
  if (content === undefined) {
    const full = safeWithin(run.workspaceRoot, path.join(run.workspaceRoot, context.path));
    const sourceFile = await assertRegularFileWithoutSymlink(run.workspaceRoot, full);
    const streamed = await fileContentPage(sourceFile, maxBytes, ref, cursor);
    revision = streamed.revision;
    page = {
      content: streamed.content,
      ...(streamed.next_cursor ? { next_cursor: streamed.next_cursor } : {}),
    };
  } else {
    revision = sha(content);
    page = contentPage(content, maxBytes, ref, revision, cursor);
  }
  const source: WikiObservedSource = {
    uri: `a5://aci/context/${encodeURIComponent(context.id)}`,
    kind: 'aci_context', workspace_id: run.workspaceId, title: descriptor.title,
    revision, provenance, citation_eligible: provenance === 'direct_first_party' || provenance === 'direct_external',
    label, locator, observed_at: new Date().toISOString(),
  };
  await observe(run.staging, run.job.id, source);
  return {
    ref,
    source: publicSource(source),
    ...page,
  };
}

async function sourceForMemory(
  run: Awaited<ReturnType<typeof requireRun>>,
  descriptor: WikiSourceDescriptor,
  maxBytes: number,
  ref: string,
  cursor?: string,
): Promise<Record<string, unknown>> {
  const root = descriptor.kind === 'workspace_memory' ? path.join(run.workspaceRoot, '.a5', 'memory') : userMemoryRoot();
  const rel = String(descriptor.data['path'] ?? '');
  const full = safeWithin(root, path.join(root, rel));
  const sourceFile = await assertRegularFileWithoutSymlink(root, full);
  const streamed = await fileContentPage(sourceFile, maxBytes, ref, cursor);
  const source: WikiObservedSource = {
    uri: `a5://wiki/${descriptor.kind}/${encodeURIComponent(rel)}`,
    kind: descriptor.kind, workspace_id: run.workspaceId, title: descriptor.title,
    revision: streamed.revision, provenance: 'derived', citation_eligible: false,
    label: rel, locator: { path: rel }, observed_at: new Date().toISOString(),
  };
  await observe(run.staging, run.job.id, source);
  return {
    ref,
    source: publicSource(source),
    content: streamed.content,
    ...(streamed.next_cursor ? { next_cursor: streamed.next_cursor } : {}),
  };
}

async function sourceForSemantic(
  run: Awaited<ReturnType<typeof requireRun>>,
  descriptor: WikiSourceDescriptor,
  maxBytes: number,
  ref: string,
  cursor?: string,
): Promise<Record<string, unknown>> {
  const { nodes } = await ipcRequest('main/list_aci_semantic', { workspace_id: run.workspaceId });
  const id = String(descriptor.data['id'] ?? '');
  const node = (nodes as AciSemanticNode[]).find((candidate) => candidate.id === id);
  if (!node) throw new Error(WIKI_MODEL_ERROR.semanticSourceMissing);
  const content = JSON.stringify(node, null, 2);
  const source: WikiObservedSource = {
    uri: `a5://aci/semantic/${encodeURIComponent(node.id)}`, kind: 'aci_semantic',
    workspace_id: run.workspaceId, title: node.name, revision: sha(content), provenance: 'derived',
    citation_eligible: false, label: node.name, observed_at: new Date().toISOString(),
  };
  const page = contentPage(content, maxBytes, ref, source.revision, cursor);
  await observe(run.staging, run.job.id, source);
  return {
    ref,
    source: publicSource(source),
    ...page,
  };
}

async function sourceForSession(
  run: Awaited<ReturnType<typeof requireRun>>,
  descriptor: WikiSourceDescriptor,
  maxBytes: number,
  ref: string,
  cursor?: string,
): Promise<Record<string, unknown>> {
  const sessionId = String(descriptor.data['session_id'] ?? '');
  const index = Number(descriptor.data['line_index']);
  const version = Number(descriptor.data['conversation_version']);
  const expectedRevision = String(descriptor.data['content_revision'] ?? '');
  if (!Number.isSafeInteger(version) || version < 1
    || !Number.isSafeInteger(index) || index < 0 || !expectedRevision) {
    throw new Error(WIKI_MODEL_ERROR.invalidSessionSourceRef);
  }
  const lines = await readInteractiveSessionLines(run.workspaceRoot, sessionId, version);
  const line = lines.find((candidate) => candidate.index === index);
  if (!line || line._synthetic) throw new Error(WIKI_MODEL_ERROR.sessionSourceUnavailable);
  const content = typeof line.content === 'string' ? line.content : JSON.stringify(line.content);
  const revision = sha(content);
  if (revision !== expectedRevision) return { status: 'revision_changed', ref: null };
  const provenance = conversationMessageProvenance({
    role: line.role,
    content: line.content,
    ...(line._synthetic ? { synthetic: line._synthetic } : {}),
  });
  const source: WikiObservedSource = {
    uri: `a5://session/${encodeURIComponent(sessionId)}/v${version}/${index}`, kind: 'session', workspace_id: run.workspaceId,
    title: descriptor.title, revision, provenance, citation_eligible: provenance === 'direct_first_party',
    label: `${descriptor.title} · ${line.turn_id}`, locator: {
      session_id: sessionId, conversation_version: version, turn_id: line.turn_id,
    },
    observed_at: new Date().toISOString(),
  };
  const page = contentPage(content, maxBytes, ref, source.revision, cursor);
  await observe(run.staging, run.job.id, source);
  return {
    ref,
    source: publicSource(source),
    role: line.role,
    ...page,
  };
}

function publicSource(source: WikiObservedSource): Record<string, unknown> {
  return {
    uri: source.uri, kind: source.kind, title: source.title, revision: source.revision,
    provenance: source.provenance, citation_eligible: source.citation_eligible,
  };
}

async function triggerTurn(
  run: Awaited<ReturnType<typeof requireRun>>,
  maxBytes: number,
  cursor?: string,
): Promise<Record<string, unknown>> {
  if (!run.foreground) throw new Error(WIKI_MODEL_ERROR.triggerTurnMissing);
  if (cursor) throw new Error(WIKI_TRIGGER_CURSOR_ERROR);
  const start = run.foreground.triggerMessageStartIndex ?? 0;
  const messages = await Promise.all(run.foreground.messages.slice(start).map(async (message, offset) => {
    const index = start + offset;
    const ref = await issueRef(run.staging, run.job.id, {
      kind: 'session', workspace_id: run.workspaceId, title: `Trigger turn ${run.foreground!.turnId}`,
      data: {
        session_id: run.foreground!.sessionId,
        conversation_version: run.foreground!.conversationVersion,
        line_index: index,
        trigger_message: true,
        role: message.role,
      },
    });
    const content = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
    return {
      ref,
      role: message.role,
      ...contentPage(content, maxBytes, ref, sha(content)),
    };
  }));
  return { ref: 'a5://wiki/trigger-turn', messages };
}

async function triggerMessage(
  run: Awaited<ReturnType<typeof requireRun>>,
  descriptor: WikiSourceDescriptor,
  maxBytes: number,
  ref: string,
  cursor?: string,
): Promise<Record<string, unknown>> {
  if (!run.foreground) throw new Error(WIKI_MODEL_ERROR.triggerTurnMissing);
  const index = Number(descriptor.data['line_index']);
  const message = run.foreground.messages[index];
  if (!message) throw new Error(WIKI_MODEL_ERROR.triggerMessageUnavailable);
  const content = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
  const provenance = run.foreground.messageProvenance?.[index]
    ?? conversationMessageProvenance({ role: message.role, content: message.content });
  const source: WikiObservedSource = {
    uri: `a5://trigger-turn/${encodeURIComponent(run.foreground.sessionId)}/v${run.foreground.conversationVersion}/${encodeURIComponent(run.foreground.turnId)}/${index}`,
    kind: 'trigger_turn', workspace_id: run.workspaceId, title: `Trigger turn ${run.foreground.turnId}`,
    revision: sha(content), provenance, citation_eligible: provenance === 'direct_first_party',
    label: `Conversation · ${run.foreground.turnId}`,
    locator: {
      session_id: run.foreground.sessionId,
      conversation_version: run.foreground.conversationVersion,
      turn_id: run.foreground.turnId,
    },
    observed_at: new Date().toISOString(),
  };
  const page = contentPage(content, maxBytes, ref, source.revision, cursor);
  await observe(run.staging, run.job.id, source);
  return {
    ref,
    source: publicSource(source),
    role: message.role,
    ...page,
  };
}

export const workspaceWikiSourceRead = defineTool<ReadArgs, Record<string, unknown>>({
  name: 'workspace_wiki_source_read',
  description: WIKI_SOURCE_READ_DESCRIPTION,
  input_schema: {
    type: 'object',
    properties: {
      ref: { type: 'string', description: WIKI_SOURCE_READ_REF_DESCRIPTION },
      cursor: { type: 'string', description: WIKI_SOURCE_READ_CURSOR_DESCRIPTION },
      max_bytes: { type: 'number' },
    },
    required: ['ref'], additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const run = await requireRun(ctx);
    const maxBytes = Math.max(4, Math.min(MAX_BYTES_DEFAULT, Math.floor(args.max_bytes ?? MAX_BYTES_DEFAULT)));
    if (args.ref === 'a5://wiki/trigger-turn') return triggerTurn(run, maxBytes, args.cursor);
    const state = await loadRun(run.staging, run.job.id);
    const descriptor = state.issued_refs[args.ref];
    if (!descriptor || descriptor.workspace_id !== run.workspaceId) {
      throw new Error(WIKI_MODEL_ERROR.sourceRefUnknown);
    }
    if (descriptor.kind === 'workspace_memory' || descriptor.kind === 'user_memory') {
      return sourceForMemory(run, descriptor, maxBytes, args.ref, args.cursor);
    }
    if (descriptor.kind === 'aci_context') return sourceForContext(run, descriptor, maxBytes, args.ref, args.cursor);
    if (descriptor.kind === 'aci_semantic') return sourceForSemantic(run, descriptor, maxBytes, args.ref, args.cursor);
    if (descriptor.kind === 'session' && descriptor.data['trigger_message'] === true) {
      return triggerMessage(run, descriptor, maxBytes, args.ref, args.cursor);
    }
    if (descriptor.kind === 'session') return sourceForSession(run, descriptor, maxBytes, args.ref, args.cursor);
    throw new Error(WIKI_MODEL_ERROR.sourceRefUnsupported);
  },
});
