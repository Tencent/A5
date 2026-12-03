// Log writer.
//
//   - one writer per logs directory (per-workspace, plus an optional daemon
//     writer at `$XDG_CONFIG_HOME/a5/logs/` for pre-workspace events)
//   - per-UTC-date file: `<dir>/<YYYY-MM-DD>.jsonl`
//   - O_APPEND newline-terminated writes; readers must tolerate partial last lines
//   - on startup: any file older than `retainPlainDays` is gzipped + the
//     original removed (best-effort; failures logged, not raised)
//
// The writer auto-enriches each line with current `TraceContext` (workspace_id,
// session_id, trace_id, span_id, parent_span_id) so call sites stay terse.

import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { createReadStream, createWriteStream } from 'node:fs';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { appendJsonl } from '../../shared/atomic-write.js';
import { shortId } from '../../shared/ids.js';
import { currentTrace } from './tracer.js';
import type {
  LogLine,
  LogLevel,
  LogSource,
} from './types.js';
import type { A5Error } from '@a5/sdk';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface LogWriterOptions {
  /** Stamped on lines whose `TraceContext` does not carry a workspace_id. */
  defaultWorkspaceId: string;
  /**
   * Files older than this many days get gzipped on `rotateOldFiles`.
   * Default 7.
 */
  retainPlainDays?: number;
  /**
   * Also mirror writes to stderr for visibility during development.
   * Default false in production; main wires `true` when stderr is a TTY.
 */
  mirrorToStderr?: boolean;
  /** Minimum severity mirrored to stderr. JSONL persistence is unaffected. */
  stderrMinLevel?: LogLevel | 'off';
}

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};
const warnedInvalidStderrLevels = new Set<string>();

/**
 * Resolve the interactive stderr threshold. The env knob is intentionally
 * global so one `A5_LOG_STDERR_LEVEL=debug pnpm harness daemon` invocation can
 * turn every writer verbose without changing persisted config.
 */
export function stderrLogLevel(
  fallback: LogLevel | 'off',
  raw = process.env['A5_LOG_STDERR_LEVEL'],
): LogLevel | 'off' {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return fallback;
  if (
    normalized === 'debug' ||
    normalized === 'info' ||
    normalized === 'warn' ||
    normalized === 'error' ||
    normalized === 'off'
  ) {
    return normalized;
  }
  if (!warnedInvalidStderrLevels.has(normalized)) {
    warnedInvalidStderrLevels.add(normalized);
    process.stderr.write(
      '[a5] ignoring A5_LOG_STDERR_LEVEL: expected debug/info/warn/error/off\n',
    );
  }
  return fallback;
}

export interface WriteLineInput {
  level: LogLevel;
  source: LogSource;
  event: string;
  message?: string;
  source_detail?: string;
  fields?: Record<string, unknown>;
  error?: A5Error;
  /** Override trace context (rare — almost always taken from ALS). */
  trace?: Partial<
    Pick<LogLine, 'trace_id' | 'span_id' | 'parent_span_id' | 'workspace_id' | 'session_id'>
  >;
}

export class LogWriter {
  constructor(
    public readonly logsDir: string,
    private readonly opts: LogWriterOptions,
  ) {}

  /** Ensure the logs dir exists. Call once at startup. */
  async ensureDir(): Promise<void> {
    await fs.mkdir(this.logsDir, { recursive: true });
  }

  /**
   * Gzip old `*.jsonl` files. Best-effort: any failure is logged to stderr
   * and skipped so startup never blocks on rotation.
 */
  async rotateOldFiles(): Promise<void> {
    const retain = this.opts.retainPlainDays ?? 7;
    let entries: string[];
    try {
      entries = await fs.readdir(this.logsDir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    const now = Date.now();
    const cutoff = now - retain * DAY_MS;
    for (const name of entries) {
      if (!name.endsWith('.jsonl')) continue;
      const full = path.join(this.logsDir, name);
      try {
        const stat = await fs.stat(full);
        if (stat.mtimeMs >= cutoff) continue;
        const gz = `${full}.gz`;
        await gzipFile(full, gz);
        await fs.unlink(full);
      } catch (err) {
        process.stderr.write(
          `[log writer] gzip rotate ${name} failed: ${(err as Error).message}\n`,
        );
      }
    }
  }

  /** Write one structured line. Synchronous from the caller's perspective is
   * preserved by O_APPEND — the OS guarantees atomicity for short writes. */
  async write(input: WriteLineInput): Promise<void> {
    const t = currentTrace();
    const override = input.trace ?? {};
    const line: LogLine = {
      ts: new Date().toISOString(),
      level: input.level,
      trace_id: override.trace_id ?? t?.trace_id ?? shortId(),
      span_id: override.span_id ?? t?.span_id ?? shortId(),
      ...(override.parent_span_id !== undefined
        ? { parent_span_id: override.parent_span_id }
        : t?.parent_span_id !== undefined
          ? { parent_span_id: t.parent_span_id }
          : {}),
      workspace_id:
        override.workspace_id ?? t?.workspace_id ?? this.opts.defaultWorkspaceId,
      ...(override.session_id !== undefined
        ? { session_id: override.session_id }
        : t?.session_id !== undefined
          ? { session_id: t.session_id }
          : {}),
      source: input.source,
      ...(input.source_detail !== undefined
        ? { source_detail: input.source_detail }
        : {}),
      event: input.event,
      ...(input.message !== undefined ? { message: input.message } : {}),
      ...(input.fields !== undefined ? { fields: input.fields } : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
    };

    const file = path.join(this.logsDir, `${utcDayString(new Date())}.jsonl`);
    await appendJsonl(file, line);

    const stderrMinLevel = this.opts.stderrMinLevel ?? 'debug';
    if (
      this.opts.mirrorToStderr &&
      stderrMinLevel !== 'off' &&
      LOG_LEVEL_PRIORITY[line.level] >= LOG_LEVEL_PRIORITY[stderrMinLevel]
    ) {
      process.stderr.write(
        `[${line.level}] ${line.source}${line.source_detail ? ':' + line.source_detail : ''}` +
          `${line.workspace_id === '__daemon__' ? '' : ` [${line.workspace_id}]`}` +
          ` ${line.event}${line.message ? ' — ' + line.message : ''}\n`,
      );
    }
  }
}

function utcDayString(d: Date): string {
  return d.toISOString().slice(0, 10);
}

async function gzipFile(src: string, dst: string): Promise<void> {
  await pipeline(createReadStream(src), createGzip(), createWriteStream(dst));
}
