// Shared webpage cache identity and writes for fetch tools and inbox ingestion.
// One canonical URL keeps its source across every input path.
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import { atomicWriteJson } from '../../../shared/atomic-write.js';
import { KeyedSerialQueue } from '../../../shared/with-timeout.js';
import { acquireExclusive } from '../../../core/lockfile.js';
import { envPositiveInt } from '../../../shared/env.js';
import { setTimeout as sleep } from 'node:timers/promises';

const ARCHIVE_REL = '.a5/aci/webpage-archive';
const CACHE_REL = '.a5/aci/webpage-cache';
const IDENTITY_REL = `${CACHE_REL}/.identities`;
// The inbox writer lives in pluginHost, fetch tools in daemon main. Serialize
// locally, then reuse the process-shared lock primitive for their short writes.
const cacheWrites = new KeyedSerialQueue<string>();

export function canonicalWebpageUrl(raw: string): string {
  const url = new URL(raw.trim());
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Unsupported webpage cache URL');
  }
  url.hash = '';
  return url.href;
}

/** Fixed-size URL -> slug sidecar: no growing workspace index or directory scan. */
async function readCacheIdentity(file: string): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try { handle = await fs.open(file, 'r'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const buffer = Buffer.alloc(256);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead === buffer.length) throw new Error('Oversized webpage cache identity');
    const value = JSON.parse(buffer.toString('utf8', 0, bytesRead)) as { schema_version?: unknown; slug?: unknown } | null;
    if (value?.schema_version !== 1 || typeof value.slug !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,96}$/.test(value.slug)) {
      throw new Error('Invalid webpage cache identity');
    }
    return value.slug;
  } finally { await handle.close(); }
}

async function cacheSlot(root: string, slug: string, canonicalUrl: string): Promise<'same' | 'free' | 'occupied' | 'unattributed'> {
  const meta = readWebpageArchiveMeta(root, `webpage:${slug}`);
  if (meta) {
    try { return canonicalWebpageUrl(meta.url) === canonicalUrl ? 'same' : 'occupied'; }
    catch { return 'occupied'; }
  }
  // A legacy body or malformed archive without an attributable URL must survive.
  for (const file of [
    path.join(root, CACHE_REL, `${slug}.txt`),
    path.join(root, '.a5/aci/webpage-archive', `${slug}.json`),
  ]) {
    try { await fs.stat(file); return 'unattributed'; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
  }
  return 'free';
}

async function resolveCacheSlug(root: string, rawUrl: string, canonicalUrl: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256').update(canonicalUrl).digest('hex');
  const identityFile = path.join(root, IDENTITY_REL, `${hash}.json`);
  const pinned = await readCacheIdentity(identityFile);
  const legacy = slugifyUrl(rawUrl);
  const base = slugifyUrl(canonicalUrl);
  // Full hash stays within the existing 96-character slug / 104-character node ID.
  const collision = `${base.slice(0, 31)}-${hash}`;
  let selected: string | undefined;
  // An identity sidecar remains authoritative when best-effort archive metadata
  // is missing. A positively identified different URL still blocks reuse.
  if (pinned && await cacheSlot(root, pinned, canonicalUrl) !== 'occupied') selected = pinned;
  // Preserve a pre-existing raw-URL identity (fragment/case/default-port included).
  if (!selected && legacy && await cacheSlot(root, legacy, canonicalUrl) === 'same') selected = legacy;
  if (!selected && await cacheSlot(root, collision, canonicalUrl) === 'same') selected = collision;
  if (!selected) {
    const slot = await cacheSlot(root, base, canonicalUrl);
    if (slot === 'same' || slot === 'free') selected = base;
  }
  if (!selected && await cacheSlot(root, collision, canonicalUrl) === 'free') selected = collision;
  if (!selected) throw new Error('Webpage cache identity collision');
  if (selected !== pinned) {
    await atomicWriteJson(identityFile, { schema_version: 1, slug: selected }, { mode: 0o600, signal });
  }
  return selected;
}

export class WebpageCacheBusyError extends Error {
  constructor() { super('Webpage cache is busy'); this.name = 'WebpageCacheBusyError'; }
}

/** Serialize identity allocation and source writes across all webpage writers. */
export function withWebpageCacheWrite<T>(
  root: string,
  rawUrl: string,
  write: (slug: string, canonicalUrl: string) => Promise<T>,
  explicitId?: string,
  signal?: AbortSignal,
): Promise<T> {
  const canonicalUrl = canonicalWebpageUrl(rawUrl);
  const workspaceRoot = path.resolve(root);
  return cacheWrites.run(workspaceRoot, async () => {
    signal?.throwIfAborted();
    const dir = path.join(workspaceRoot, CACHE_REL);
    await fs.mkdir(dir, { recursive: true });
    const deadline = Date.now() + (envPositiveInt('A5_WEBPAGE_CACHE_LOCK_TIMEOUT_MS') ?? 5000);
    const retryMs = envPositiveInt('A5_WEBPAGE_CACHE_LOCK_RETRY_MS') ?? 10;
    const conflict = new WebpageCacheBusyError();
    let lock;
    while (!lock) {
      signal?.throwIfAborted();
      try {
        lock = await acquireExclusive({
          lockPath: path.join(dir, '.write.lock'),
          payload: String(process.pid),
          mode: 0o600,
          recoverTimeoutMs: Math.max(1, deadline - Date.now()),
          isHeld: (content) => {
            const pid = Number(content);
            if (!Number.isSafeInteger(pid) || pid <= 0) return false;
            try { process.kill(pid, 0); return true; }
            catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
          },
          conflictError: () => conflict,
          signal,
        });
      } catch (error) {
        if (error !== conflict || Date.now() >= deadline) throw error;
        await sleep(Math.min(retryMs, deadline - Date.now()), undefined, { signal });
      }
    }
    try {
      signal?.throwIfAborted();
      const slug = explicitId || await resolveCacheSlug(workspaceRoot, rawUrl, canonicalUrl, signal);
      signal?.throwIfAborted();
      return await write(slug, canonicalUrl);
    } finally { await lock.release(); }
  }, signal);
}

/**
 * Best-effort lookup of a webpage node's original URL + title from the archive
 * dir (`.a5/aci/webpage-archive/<id>.json`). Two writers land there: the inbox
 * source archives the full envelope, and the `web_fetch` cache path
 * writes a fetched envelope (see {@link writeWebpageArchiveMeta}). Both carry
 * the URL + title. The `context_node` row stores neither (only the
 * cache path), so `_a5/aci/browse` enriches webpage nodes with this so frontends
 * can open the real page and label it instead of the opaque cache filename.
 * Returns null when the sidecar is missing / malformed. Sync (small JSON;
 * callers already do sync SQLite work).
 */
export function readWebpageArchiveMeta(
  workspaceRoot: string,
  nodeId: string,
): { url: string; title: string; fetched_at?: string } | null {
  const prefix = 'webpage:';
  if (!nodeId.startsWith(prefix)) return null;
  const id = nodeId.slice(prefix.length);
  // Guard against path traversal — the id is a slug/envelope id, never a path.
  if (!id || id.includes('/') || id.includes('\\') || id.includes('..')) {
    return null;
  }
  const archivePath = path.join(path.resolve(workspaceRoot), ARCHIVE_REL, `${id}.json`);
  try {
    const env = JSON.parse(readFileSync(archivePath, 'utf8')) as {
      url?: unknown;
      title?: unknown;
      fetched_at?: unknown;
    };
    if (typeof env.url !== 'string' || env.url === '') return null;
    const title =
      typeof env.title === 'string' && env.title !== '' ? env.title : env.url;
    return { url: env.url, title,
      ...(typeof env.fetched_at === 'string' && Number.isFinite(Date.parse(env.fetched_at))
        ? { fetched_at: env.fetched_at } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Persist a webpage node's fetched envelope into the archive dir so
 * {@link readWebpageArchiveMeta} (and thus `_a5/aci/browse` → the frontends) can
 * resolve the real page. Written by the `web_fetch` cache path, which
 * unlike the inbox source — has no envelope of its own, so without this the
 * node's URL and immutable citation body are lost. Best-effort by
 * contract: callers swallow failures (a missing sidecar just degrades the
 * frontend to opening the cached copy).
 *
 * The inbox source and this cache path share the same `<slug>.json` archive file
 * deliberately (a re-fetch of an inbox URL collides on the same node id). The
 * fetch path supplies `content_text`, binding Wiki citations to the archived
 * revision instead of the mutable cache file.
 */
export async function writeWebpageArchiveMeta(
  workspaceRoot: string,
  slug: string,
  meta: { url: string; title?: string; content_text?: string; fetched_at?: string },
): Promise<void> {
  if (!slug || slug.includes('/') || slug.includes('\\') || slug.includes('..')) {
    return;
  }
  const dir = path.join(path.resolve(workspaceRoot), ARCHIVE_REL);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${slug}.json`);

  // Preserve an existing (possibly full inbox) envelope: merge over it so a
  // re-fetch never discards content_text / content_html / tags / fetched_at.
  let existing: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object') existing = parsed as Record<string, unknown>;
  } catch {
    /* missing / malformed → start fresh with just the meta below */
  }
  const merged: Record<string, unknown> = {
    ...existing,
    url: meta.url,
    ...(meta.title ? { title: meta.title } : {}),
    ...(meta.content_text !== undefined ? { content_text: meta.content_text } : {}),
    ...(meta.fetched_at ? { fetched_at: meta.fetched_at } : {}),
  };
  await atomicWriteJson(file, merged);
}

export function slugifyUrl(url: string): string {
  // Stable, deterministic, filesystem-safe. Not cryptographically interesting;
  // collisions across very different URLs are still possible but unlikely
  // for the typical workspace size.
  return url
    .replace(/^https?:\/\//, '')
    .replace(/[^a-zA-Z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96);
}
