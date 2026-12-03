// `read` builtin tool (table of builtins).
//
// Read a file with Node's UTF-8-compatible decoding OR extract text from a PDF.
// Optional `offset` (1-based line number) and `limit` (number of lines) slice
// the output so the model can inspect long files in bounded chunks.
//
// PDF handling: any file whose first 5 bytes are `%PDF-` (or whose extension
// is `.pdf`) is routed through `pdftotext -layout` to extract its text
// stream. If A5 cannot find pdftotext we return a helpful A5Error explaining
// executable search and installation, rather than dumping binary garbage
// as "text".
//
// `section` (markdown # header) is **not implemented in Phase 4.2**; we return
// `TOOL_INVALID_ARGS` to make the gap explicit. Phase 5+ will add it.

import { promises as fs } from 'node:fs';
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { A5ErrorCode, type ToolResult } from '@a5/sdk';
import type { BuiltinTool, BuiltinToolContext } from '../types.js';
import {
  READ_TOOL,
  pdfNoTextLayerHint,
  pdftotextMissingHint,
  readGrepTimeoutHint,
  readGrepUnavailableHint,
  readInvalidGrepHint,
} from '../../../prompts.js';
import { grepLines, validateGrepPattern } from './read-grep.js';
import { pdfToolEnv } from '../../../shared/pdf-tool-env.js';
import {
  clearFileSnapshot,
  readTextAndSnapshot,
  resolveContainedReadToolPath,
  resolveFileToolPath,
  toFileToolError,
  readExplicitFileBytes,
  snapshotReadTextBytes,
} from './file-mutation.js';

const PDF_MAGIC = Buffer.from('%PDF-', 'utf8');

interface ReadArgs {
  path: string;
  /** Internal explicit-file-input identity; not a model tool schema field. */
  expected_file?: { size: number; revision: string };
  /** 1-based starting line. Default 1. */
  offset?: number;
  /**
   * Number of lines to return after `offset`. Default = all. In `grep` mode this
   * caps the number of *matching* lines instead, so one loose pattern can't
   * flood the context window.
 */
  limit?: number;
  /** Markdown section selector — not yet implemented (Phase 5+). */
  section?: string;
  /**
   * Optional regular expression. When present, return matching
   * lines with 1-based line numbers rather than a contiguous slice. This is the
   * focused-search path for derived-result references: a `grep` over
   * `raw_content_path` locates a passage without paging through the whole body.
   *
   * Search lives on `read` rather than a `bash(grep **)` grant on purpose — that
   * pattern only constrains the command's first word, so it would also allow
   * `grep x f > victim.txt`, `grep x ~/.ssh/id_rsa` and `grep x $(rm -rf ~)`.
   * `read`'s permission pattern is structured, so `read({"path":"…/**"})`
   * genuinely scopes access to a directory.
 */
  grep?: string;
  /** With `grep`, how many context lines to keep around each match. Default 0. */
  grep_context?: number;
}

export interface ReadResult {
  path: string;
  content: string;
  total_lines: number;
  /**
   * Range actually returned, 1-based inclusive. In `grep` mode this is the range
   * that was *searched*, not the lines returned.
 */
  range: { start: number; end: number };
  /** Number of matching lines. Only present in `grep` mode. */
  match_count?: number;
  /** Set when the match cap was reached, so `match_count` is not the total. */
  matches_capped?: boolean;
  /** Resume a capped search after its last match, before context-only lines. */
  next_offset?: number;
}

export const read: BuiltinTool<ReadArgs, ReadResult> = {
  name: 'read',
  ...READ_TOOL,
  handler: readFile,
};

/** Shared read behavior for tool dispatch and explicit user file input. */
export async function readFile(
  args: ReadArgs,
  ctx: Pick<BuiltinToolContext, 'session' | 'abort'>,
  options: {
    recordSnapshot?: boolean;
    onTextRead?: (path: string) => void;
    /** Log the original exception before mapping it to a public read result. */
    onReadError?: (error: unknown) => Promise<void>;
  } = {},
): Promise<ToolResult> {
  ctx.abort?.throwIfAborted();
  if (args.section !== undefined) {
    return {
      type: 'error',
      error: {
        code: A5ErrorCode.TOOL_INVALID_ARGS,
        source: 'tool',
        retryable: false,
        message: '`section` is not implemented yet (Phase 5+).',
        details: { argument: 'section' },
      },
    };
  }
  // Resolve workspace-relative paths against the session's workspace root,
  // NOT the daemon's process.cwd(). Absolute paths are passed through.
  let abs: string;
  try {
    abs = args.expected_file
      ? resolveFileToolPath(ctx.session, args.path)
      : await resolveContainedReadToolPath(ctx.session, args.path);
  } catch (error) {
    await options.onReadError?.(error);
    if (options.recordSnapshot !== false && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      try {
        await clearFileSnapshot(ctx.session, resolveFileToolPath(ctx.session, args.path));
      } catch {
        // The normal error mapping below owns invalid path reporting.
      }
    }
    return {
      type: 'error',
      error: toFileToolError(error, {
        tool: 'read',
        path: typeof args.path === 'string' ? args.path : '',
      }),
    };
  }

  // Sniff first bytes so an extension-less PDF (e.g. downloaded blob)
  // still routes through the extractor. Cheap — 5 bytes.
  let head: Buffer;
  let explicitBytes: Buffer | undefined;
  try {
    if (args.expected_file) {
      explicitBytes = await readExplicitFileBytes(
        abs, args.expected_file, ctx.abort,
        isAbsolute(args.path) ? undefined : ctx.session.workspace.root,
      );
      head = explicitBytes.subarray(0, PDF_MAGIC.length);
    } else {
      const fh = await fs.open(abs, 'r');
      try {
        const buf = Buffer.alloc(PDF_MAGIC.length);
        const { bytesRead } = await fh.read(buf, 0, PDF_MAGIC.length, 0);
        head = buf.subarray(0, bytesRead);
      } finally {
        await fh.close();
      }
    }
  } catch (err) {
    await options.onReadError?.(err);
    const code = (err as NodeJS.ErrnoException).code ?? 'UNKNOWN';
    if (options.recordSnapshot !== false && code === 'ENOENT') await clearFileSnapshot(ctx.session, abs);
    return {
      type: 'error',
      error: {
        code: code === 'ENOENT' ? A5ErrorCode.TOOL_NOT_FOUND : A5ErrorCode.TOOL_EXECUTION_FAILED,
        source: 'tool',
        retryable: false,
        message: (err as Error).message,
        details: { path: args.path, resolved: abs, errno: code },
      },
    };
  }

  const looksLikePdf =
    head.equals(PDF_MAGIC) ||
    (head.length >= PDF_MAGIC.length && head.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) ||
    abs.toLowerCase().endsWith('.pdf');

  let raw: string;
  ctx.abort?.throwIfAborted();
  if (looksLikePdf) {
    const pdfResult = await extractPdfText(abs, ctx.abort, explicitBytes);
    if (pdfResult.kind === 'error') {
      await options.onReadError?.(pdfResult.error);
      return pdfResult.result;
    }
    raw = pdfResult.text;
    // Some PDFs have no real text layer — they're scanned images, or use
    // CID font subsets that pdftotext can't decode. We get back mostly
    // form-feed bytes + control chars. Surface that as a clear error so
    // the agent can switch strategy (OCR via `bash tesseract` etc.)
    // rather than silently consuming a token of nonsense.
    if (!looksReadable(raw)) {
      return {
        type: 'error',
        error: {
          code: A5ErrorCode.TOOL_EXECUTION_FAILED,
          source: 'tool',
          retryable: false,
          message: pdfNoTextLayerHint(abs),
          details: {
            path: abs,
            bytes_returned: raw.length,
            alnum_ratio: alnumRatio(raw),
          },
        },
      };
    }
  } else {
    try {
      raw = explicitBytes
        ? options.recordSnapshot === false
          ? explicitBytes.toString('utf8')
          : snapshotReadTextBytes(ctx.session, abs, explicitBytes)
        : await readTextAndSnapshot(ctx.session, abs, ctx.abort);
      options.onTextRead?.(abs);
    } catch (err) {
      await options.onReadError?.(err);
      return {
        type: 'error',
        error: toFileToolError(err, {
          tool: 'read',
          path: args.path,
          resolved: abs,
        }),
      };
    }
  }

  const lines = raw.split('\n');
  const total = lines.length;
  const start = Math.max(1, args.offset ?? 1);

  if (args.grep !== undefined) {
    // Compile inline for validation only — compilation cannot backtrack, so
    // an invalid pattern fails fast without paying for a worker spawn. The
    // *matching* deliberately does not happen here (see `read-grep.ts`).
    try {
      validateGrepPattern(args.grep);
    } catch (err) {
      await options.onReadError?.(err);
      return {
        type: 'error',
        error: {
          code: A5ErrorCode.TOOL_INVALID_ARGS,
          source: 'tool',
          retryable: false,
          message: readInvalidGrepHint(args.grep, (err as Error).message),
          details: { argument: 'grep', path: args.path },
        },
      };
    }
    // `limit` caps matches, so the searched window runs to EOF unless `offset`
    // narrowed it — otherwise `limit` would silently mean two different things.
    const searchEnd = total;
    const context = Math.max(0, args.grep_context ?? 0);

    const outcome = await grepLines({
      signal: ctx.abort,
      content: raw,
      pattern: args.grep,
      startIndex: start - 1,
      ...(args.limit !== undefined ? { maxMatches: Math.max(0, args.limit) } : {}),
    });
    ctx.abort?.throwIfAborted();
    if (outcome.kind === 'timeout') {
      return {
        type: 'error',
        error: {
          code: A5ErrorCode.TOOL_EXECUTION_FAILED,
          source: 'tool',
          retryable: false,
          message: readGrepTimeoutHint(args.grep, outcome.timeoutMs),
          details: { argument: 'grep', path: args.path, timeout_ms: outcome.timeoutMs },
        },
      };
    }
    if (outcome.kind === 'failed') {
      // Never silently fall back to in-process matching: that is exactly the
      // event-loop hazard this seam exists to prevent.
      return {
        type: 'error',
        error: {
          code: A5ErrorCode.TOOL_EXECUTION_FAILED,
          source: 'tool',
          retryable: true,
          message: readGrepUnavailableHint(outcome.message),
          details: { argument: 'grep', path: args.path },
        },
      };
    }
    const matched = outcome.matched;
    // Merge the context windows as INTERVALS rather than materializing every
    // line index. Per-line insertion costs matches × window, which a large
    // `grep_context` makes enormous even though the windows overlap almost
    // completely: 1000 matches × 1e6 context measured at 17.5 s of frozen
    // event loop — and the worker's timeout cannot help here, because by this
    // point the match already returned and this loop runs on the main thread.
    // Merging is linear in the (already ascending) match list, and the emitted
    // range is bounded by the file itself, which a plain `read` may return
    // anyway.
    const spans: Array<{ from: number; to: number }> = [];
    for (const idx of matched) {
      const from = Math.max(start - 1, idx - context);
      const to = Math.min(searchEnd - 1, idx + context);
      const last = spans[spans.length - 1];
      // `+ 1` also merges windows that merely touch, so two adjacent regions
      // never get a separator that implies a gap between them.
      if (last && from <= last.to + 1) {
        if (to > last.to) last.to = to;
        continue;
      }
      spans.push({ from, to });
    }
    const rendered: string[] = [];
    for (const [spanIndex, span] of spans.entries()) {
      // Spans are disjoint and non-touching by construction, so the boundary
      // between them is a real gap: mark it so the model never reads two
      // distant regions as if they were adjacent.
      if (spanIndex > 0) rendered.push('--');
      for (let i = span.from; i <= span.to; i++) {
        rendered.push(`${i + 1}:${lines[i] ?? ''}`);
      }
    }
    return {
      type: 'ok',
      content: {
        path: abs,
        content: rendered.join('\n'),
        total_lines: total,
        range: { start, end: searchEnd },
        match_count: matched.length,
        // Tell the model its answer is partial rather than letting it read a
        // capped result as "these are all the matches".
        ...(outcome.capped ? {
          matches_capped: true,
          next_offset: matched.length ? matched[matched.length - 1]! + 2 : start,
        } : {}),
      } satisfies ReadResult,
    };
  }

  const end = args.limit !== undefined ? Math.min(total, start + args.limit - 1) : total;
  const slice = lines.slice(start - 1, end).join('\n');
  return {
    type: 'ok',
    content: {
      path: abs,
      content: slice,
      total_lines: total,
      range: { start, end },
    } satisfies ReadResult,
  };
}

// ── PDF extraction via poppler's pdftotext ─────────────────────────────────
//
// Why shell out instead of pulling in `pdfjs-dist`/`pdf-parse`:
//   - `pdftotext` is the de-facto standard, available on macOS via
//     `brew install poppler` and on every Linux distro via the package manager
//   - Pure-JS PDF libs are 15-200 MB and slow to load at process startup
//   - Failure path is graceful: we surface a clear A5Error pointing the agent
//     at `bash pdftotext` or an install hint

/**
 * Heuristic: declare the extracted text "readable" if at least 5% of the
 * non-whitespace characters in the first 4 KB are alphanumeric. Below that
 * threshold the PDF effectively has no text layer (scanned image / CID font
 * subsets) and we'd rather surface an error than feed the model garbage.
 */
function looksReadable(text: string): boolean {
  return alnumRatio(text) >= 0.05;
}

function alnumRatio(text: string): number {
  const sample = text.slice(0, 4096);
  let total = 0;
  let alnum = 0;
  for (const ch of sample) {
    // Treat form feeds and other C0 control chars as noise.
    if (ch <= ' ' && ch !== '\n' && ch !== '\t') continue;
    if (ch === '\n' || ch === '\t' || ch === ' ') continue;
    total += 1;
    if (/[\p{L}\p{N}]/u.test(ch)) alnum += 1;
  }
  if (total === 0) return 0;
  return alnum / total;
}

type PdfExtractResult =
  | { kind: 'ok'; text: string }
  | { kind: 'error'; result: ToolResult; error: unknown };

async function extractPdfText(absPath: string, signal?: AbortSignal, bytes?: Buffer): Promise<PdfExtractResult> {
  signal?.throwIfAborted();
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let stdinError: Error | undefined;
    const child = spawn('pdftotext', ['-layout', bytes ? '-' : absPath, '-'], {
      env: pdfToolEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      signal,
      killSignal: 'SIGKILL',
    });
    if (bytes && child.stdin) {
      // Feed the verified snapshot rather than reopening a replaceable pathname.
      child.stdin.on('error', (error) => { stdinError = error; });
      child.stdin.end(bytes);
    } else child.stdin.end();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.once('error', (err) => {
      // ENOENT = pdftotext not on PATH. Give the agent a useful hint rather
      // than a cryptic spawn failure.
      const e = err as NodeJS.ErrnoException;
      const installHint =
        e.code === 'ENOENT'
          ? pdftotextMissingHint(e.message)
          : `pdftotext spawn failed: ${e.message}`;
      resolve({
        kind: 'error',
        error: err,
        result: {
          type: 'error',
          error: {
            code: A5ErrorCode.TOOL_EXECUTION_FAILED,
            source: 'tool',
            retryable: false,
            message: installHint,
            details: { path: absPath, errno: e.code ?? 'UNKNOWN' },
          },
        },
      });
    });
    child.once('close', (code) => {
      if (code === 0 && !stdinError) {
        resolve({ kind: 'ok', text: stdout });
        return;
      }
      resolve({
        kind: 'error',
        error: stdinError ?? new Error(`pdftotext exited with code ${code}: ${stderr.trim() || 'no stderr'}`),
        result: {
          type: 'error',
          error: {
            code: A5ErrorCode.TOOL_EXECUTION_FAILED,
            source: 'tool',
            retryable: false,
            message: stdinError?.message ?? `pdftotext exited with code ${code}: ${stderr.trim() || 'no stderr'}`,
            details: { path: absPath, exit_code: code },
          },
        },
      });
    });
  });
}
