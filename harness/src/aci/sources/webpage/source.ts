// webpage source — `SourceContract<WebpageEntity>`.
//
// The webpage source scans `.a5/aci/webpage-inbox/*.json`. Each inbox file is
// a small JSON envelope contributed by an external integration / browser extension / a
// scraper plugin — anything that wants to feed page content into ACI:
//
//   {
//     "id":           "stable id (defaults to a slug of url)",
//     "url":          "https://...",
//     "title":        "page title",
//     "fetched_at":   "2026-05-12T10:00:00Z",
//     "content_text": "...",          // EITHER text OR html (text preferred)
//     "content_html": "<html>...",
//     "tags":         ["optional", "..."]
//   }
//
// On scan we copy the textual content into `.a5/aci/webpage-cache/<id>.txt`
// (so agents can `read` it via the standard read tool) and emit one
// `created` event per inbox file. The original inbox file is moved into
// `.a5/aci/webpage-archive/<id>.json` to keep replayability for the v0
// `reset` path. Subsequent inbox files with the same `id` emit `changed`.

import * as path from 'node:path';
import * as fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import type {
  SourceContract,
  SourceEvent,
  SourceSubscription,
} from '@a5/sdk';
import type { AciSourceDefinition, AciSourceOptions } from '../definition.js';
import { canonicalWebpageUrl, withWebpageCacheWrite, WebpageCacheBusyError } from './cache.js';
import { atomicWriteFile, atomicWriteJson } from '../../../shared/atomic-write.js';
import { envPositiveInt } from '../../../shared/env.js';

export const WEBPAGE_SOURCE_TYPE = 'webpage';

const INBOX_REL = '.a5/aci/webpage-inbox';
const ARCHIVE_REL = '.a5/aci/webpage-archive';
const CACHE_REL = '.a5/aci/webpage-cache';
const WATCH_DEBOUNCE_MS = 200;

export interface WebpageEntity {
  url: string;
  title: string;
  fetched_at: string;
  cache_path: string;            // workspace-relative path to cached body
  tags?: string[];
}

export const WEBPAGE_SOURCE_DEFINITION = {
  type: WEBPAGE_SOURCE_TYPE,
  create: createWebpageSource,
} satisfies AciSourceDefinition<WebpageEntity>;

interface InboxEnvelope {
  id?: string;
  url: string;
  title?: string;
  fetched_at?: string;
  content_text?: string;
  content_html?: string;
  tags?: string[];
}

export function createWebpageSource(
  workspaceRoot: string,
  options: AciSourceOptions = {},
): SourceContract<WebpageEntity> {
  const absRoot = path.resolve(workspaceRoot);
  const inboxDir = path.join(absRoot, INBOX_REL);
  const archiveDir = path.join(absRoot, ARCHIVE_REL);
  const cacheDir = path.join(absRoot, CACHE_REL);

  return {
    type: WEBPAGE_SOURCE_TYPE,
    async subscribe(cb, sinceSeq) {
      let seq = sinceSeq ?? 0;
      const nextSeq = (): number => ++seq;
      const seen = new Set<string>();

      await ensureDirs(inboxDir, archiveDir, cacheDir);

      const retryMs = envPositiveInt('A5_WEBPAGE_INBOX_RETRY_MS') ?? 1000;
      let closed = false;
      let pending: NodeJS.Timeout | undefined;
      let scanning: Promise<void> | undefined;
      let scanAgain = false;
      const report = (error: unknown): void => {
        if (options.reportError) options.reportError(WEBPAGE_SOURCE_TYPE, error);
        else console.error('[a5] webpage source failed', error);
      };
      const schedule = (delay = WATCH_DEBOUNCE_MS): void => {
        if (closed || pending) return;
        pending = setTimeout(() => {
          pending = undefined;
          void scan();
        }, delay);
        pending.unref();
      };
      const scan = async (): Promise<void> => {
        if (closed) return;
        if (scanning) { scanAgain = true; return; }
        scanning = scanOnce(seen, nextSeq, cb, {
          inboxDir, archiveDir, cacheDir, absRoot, isClosed: () => closed,
        }).catch((error: unknown) => {
          report(error);
          if (error instanceof WebpageCacheBusyError) schedule(retryMs);
        });
        try { await scanning; }
        finally {
          scanning = undefined;
          if (scanAgain) { scanAgain = false; schedule(); }
        }
      };

      // Install the watcher before the initial scan, so both startup contention
      // and newly arriving envelopes follow the same retry/close lifecycle.
      const watcher = fs.watch(inboxDir, { persistent: false }, (_eventType, filename) => {
        if (typeof filename === 'string' && filename.endsWith('.json')) schedule();
      });
      watcher.on('error', report);
      if (sinceSeq !== undefined) cb({ type: 'reset', seq: nextSeq() });
      await scan();

      const sub: SourceSubscription = {
        async close() {
          closed = true;
          if (pending) clearTimeout(pending);
          pending = undefined;
          watcher.close();
          await scanning;
        },
      };
      return sub;
    },
  };
}

async function ensureDirs(...dirs: string[]): Promise<void> {
  for (const d of dirs) {
    await fsp.mkdir(d, { recursive: true });
  }
}

interface ScanCtx {
  inboxDir: string;
  archiveDir: string;
  cacheDir: string;
  absRoot: string;
  isClosed(): boolean;
}

async function scanOnce(
  seen: Set<string>,
  nextSeq: () => number,
  cb: (event: SourceEvent<WebpageEntity>) => void,
  ctx: ScanCtx,
): Promise<void> {
  let entries: string[];
  try {
    entries = await fsp.readdir(ctx.inboxDir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  // Process oldest first so seq order matches insertion order on disk.
  const jsons = entries.filter((e) => e.endsWith('.json')).sort();
  for (const name of jsons) {
    if (ctx.isClosed()) return;
    const inboxPath = path.join(ctx.inboxDir, name);
    let env: InboxEnvelope;
    try {
      env = JSON.parse(await fsp.readFile(inboxPath, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      // Drop malformed envelopes into a sibling `.bad/` so we don't loop on
      // them forever. The watcher's debouncer keeps this from thrashing.
      await moveToBad(inboxPath);
      continue;
    }
    try { canonicalWebpageUrl(env.url); }
    catch {
      await moveToBad(inboxPath);
      continue;
    }
    await withWebpageCacheWrite(ctx.absRoot, env.url, async (id, canonicalUrl) => {
      if (ctx.isClosed()) return;
      const fetchedAt = env.fetched_at ?? new Date().toISOString();
      const cacheAbs = path.join(ctx.cacheDir, `${id}.txt`);
      const body = pickBody(env);
      await atomicWriteFile(cacheAbs, body);
      // Persist the matching envelope before exposing the node to consumers.
      await atomicWriteJson(path.join(ctx.archiveDir, `${id}.json`), {
        ...env, url: canonicalUrl, fetched_at: fetchedAt,
      });
      const entity: WebpageEntity = {
        url: canonicalUrl,
        title: env.title ?? canonicalUrl,
        fetched_at: fetchedAt,
        cache_path: path.relative(ctx.absRoot, cacheAbs),
        ...(env.tags ? { tags: env.tags } : {}),
      };
      const isNew = !seen.has(id);
      seen.add(id);
      cb({
        type: isNew ? 'created' : 'changed',
        seq: nextSeq(),
        updated_at: fetchedAt,
        origin: 'external',
        entity,
        path: entity.cache_path,
        id: `${WEBPAGE_SOURCE_TYPE}:${id}`,
      });
      await fsp.rm(inboxPath, { force: true });
    }, env.id);
  }
}

function pickBody(env: InboxEnvelope): string {
  if (env.content_text && env.content_text !== '') return env.content_text;
  if (env.content_html && env.content_html !== '') return env.content_html;
  return '';
}

// Compatibility exports for existing ACI callers.
export { readWebpageArchiveMeta, slugifyUrl, writeWebpageArchiveMeta } from './cache.js';

async function moveToBad(filePath: string): Promise<void> {
  const dir = path.dirname(filePath);
  const badDir = path.join(dir, '.bad');
  await fsp.mkdir(badDir, { recursive: true });
  const dest = path.join(badDir, path.basename(filePath));
  try {
    await fsp.rename(filePath, dest);
  } catch {
    /* best-effort — leave it; next watch tick will retry */
  }
}

/** Re-export the `SourceEvent` shape so consumers can type-check. */
export type WebpageSourceEvent = SourceEvent<WebpageEntity>;
