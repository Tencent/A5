// Atomic write helper.
//
// All JSON metadata files (`workspace.json`, `permissions.json`, `session.json`,
// `proposals/.meta.json`, etc.) MUST be written via this function so a crash
// mid-write can never leave a half-written file at the canonical path.
//
// Procedure:
//   1. write `<file>.<pid>.tmp`
//   2. fsync the tmp file's data + metadata
//   3. rename(tmp, file) — POSIX atomic on the same filesystem
//
// Append-only JSONL files (conversation.v<n>.jsonl, logs/<date>.jsonl) use
// `appendJsonl()` instead; readers must tolerate a partial trailing line
// (discard and log warn).

import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';

export interface AtomicWriteOptions {
  /** File mode for the final file (default 0o644; secrets should use 0o600). */
  mode?: number;
  /** Encoding for string content (ignored for Buffer). Default 'utf8'. */
  encoding?: BufferEncoding;
  /** Cancel before the atomic rename; a committed write is never rolled back. */
  signal?: AbortSignal;
}

export async function atomicWriteFile(
  file: string,
  content: string | Uint8Array,
  opts: AtomicWriteOptions = {},
): Promise<void> {
  opts.signal?.throwIfAborted();
  const mode = opts.mode ?? 0o644;
  const encoding = opts.encoding ?? 'utf8';

  await fs.mkdir(path.dirname(file), { recursive: true });

  // A per-call suffix is required even in one process: independent lifecycle
  // paths can update the same metadata file concurrently. Reusing only the PID
  // lets writers truncate/rename each other's temporary file, producing ENOENT
  // or concatenated/corrupt JSON at the canonical path.
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  let renamed = false;
  try {
    handle = await fs.open(tmp, 'wx', mode);
    if (typeof content === 'string') {
      await handle.writeFile(content, encoding);
    } else {
      await handle.writeFile(content);
    }
    await handle.sync();
    await handle.close();
    handle = null;
    opts.signal?.throwIfAborted();
    await fs.rename(tmp, file);
    renamed = true;
  } finally {
    await handle?.close().catch(() => undefined);
    if (!renamed) await fs.rm(tmp, { force: true }).catch(() => undefined);
  }
}

/** Convenience: stringify + atomic-write JSON. Pretty-printed for grep-friendliness. */
export async function atomicWriteJson(
  file: string,
  value: unknown,
  opts: AtomicWriteOptions = {},
): Promise<void> {
  await atomicWriteFile(file, JSON.stringify(value, null, 2) + '\n', opts);
}

/**
 * Append a single line (newline-terminated) to a JSONL file.
 * Uses O_APPEND so concurrent appenders never tear lines.
 * Readers MUST handle a partial final line (crash recovery).
 */
export async function appendJsonl(
  file: string,
  value: unknown,
): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const line = JSON.stringify(value) + '\n';
  // 'a' = O_APPEND on POSIX; writes are atomic up to PIPE_BUF (4096 bytes on
  // Linux/macOS). Long lines may interleave under heavy concurrent write,
  // but in v0 main process is single-writer per file.
  await fs.appendFile(file, line, { encoding: 'utf8' });
}

/**
 * Read all JSONL lines, tolerating a partial trailing line from a crashed write.
 * Returns parsed values; logs (via caller-supplied callback) any line that
 * fails to parse.
 *
 * `onBadLine` receives `trailing: true` when the unparseable line is the final
 * one in a file that ended without a newline — the benign "interrupted append"
 * case. Callers that treat corruption as fatal must check this flag, or a
 * healthy mid-append file reads as corrupt.
 */
export async function readJsonl<T = unknown>(
  file: string,
  onBadLine?: (
    line: string,
    err: unknown,
    info: { trailing: boolean },
  ) => void,
): Promise<T[]> {
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const out: T[] = [];
  const lines = raw.split('\n');
  // If file ended without a newline (crash), the last entry is a partial line.
  // We drop it silently for the typical "trailing partial" case.
  // If file ended with a newline, split() yields an empty final element which
  // we also drop.
  const last = lines.length - 1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === '' || line === undefined) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch (err) {
      if (i === last) {
        // Partial trailing line — silently drop; caller can detect via length.
        onBadLine?.(line, err, { trailing: true });
        continue;
      }
      // Mid-file corruption — surface to caller but keep parsing.
      onBadLine?.(line, err, { trailing: false });
    }
  }
  return out;
}
