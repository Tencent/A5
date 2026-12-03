// Bounded keyword search for the `read` builtin.
//
// The match runs in a worker thread under a hard timeout, NOT on the daemon's
// own event loop. `RegExp.prototype.test` is synchronous and Node offers no
// regex timeout, so a catastrophically backtracking pattern pins the single
// event loop for as long as it takes to finish: measured at 121 s from a
// 41-byte file with `(a+)+$`, during which ZERO timer callbacks were serviced.
// That is not a slow tool call — it is every workspace's turns, the ACP stream,
// the scheduler and the Electron heartbeat all stopped at once, followed by the
// App declaring the daemon lost and restarting it.
//
// A worker is the only construct that can actually be stopped mid-backtrack:
// `terminate()` kills a blocked isolate, whereas a deadline check between lines
// never runs, because one pathological line never yields. The pattern reaches
// this seam from any agent holding `read(*)` — including autonomous and
// scheduled ones — so failing closed here is a requirement, not a
// nicety.
//
// The worker source is inlined as a string on purpose:bundles the
// backend into a single `a5-core.mjs`, so a sibling worker file would simply
// not exist in a release. `eval: true` evaluates it as CommonJS, which is why
// it uses `require` rather than `import`.

import { Worker } from 'node:worker_threads';
import { envPositiveInt } from '../../../shared/env.js';

const DEFAULT_GREP_TIMEOUT_MS = 2_000;
const DEFAULT_GREP_MAX_MATCHES = 1_000;

const GREP_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const { content, pattern, startIndex, maxMatches } = workerData;
const re = new RegExp(pattern);
const lines = content.split('\\n');
const matched = [];
let capped = false;
for (let i = startIndex; i < lines.length; i++) {
  if (!re.test(lines[i])) continue;
  if (matched.length >= maxMatches) { capped = true; break; }
  matched.push(i);
}
parentPort.postMessage({ matched, capped });
`;

export interface GrepLinesInput {
  /** Full file text; the worker splits it so only one string is cloned. */
  content: string;
  pattern: string;
  /** 0-based line index to start searching from. */
  startIndex: number;
  /** Caller-supplied cap on matches; clamped by `A5_READ_GREP_MAX_MATCHES`. */
  maxMatches?: number;
  signal?: AbortSignal;
}

export type GrepLinesOutcome =
  /** 0-based indices of matching lines. `capped` marks an incomplete answer. */
  | { kind: 'ok'; matched: number[]; capped: boolean }
  /** The pattern did not finish inside the budget; the worker was killed. */
  | { kind: 'timeout'; timeoutMs: number }
  /** The worker could not run at all — never fall back to in-process matching. */
  | { kind: 'failed'; message: string };

export function readGrepTimeoutMs(): number {
  return envPositiveInt('A5_READ_GREP_TIMEOUT_MS') ?? DEFAULT_GREP_TIMEOUT_MS;
}

export function readGrepMaxMatches(): number {
  return envPositiveInt('A5_READ_GREP_MAX_MATCHES') ?? DEFAULT_GREP_MAX_MATCHES;
}

/**
 * Compile `pattern` for validation only. Compilation itself cannot backtrack,
 * so this is safe to run inline and lets an invalid pattern fail fast as
 * `TOOL_INVALID_ARGS` instead of paying for a worker spawn.
 *
 * @throws {SyntaxError} when the pattern is not a valid regular expression.
 */
export function validateGrepPattern(pattern: string): void {
  void new RegExp(pattern);
}

/** Run the match in a killable worker. Never rejects — failures are outcomes. */
export async function grepLines(
  input: GrepLinesInput,
): Promise<GrepLinesOutcome> {
  if (input.signal?.aborted) {
    return { kind: 'failed', message: String(input.signal.reason) };
  }
  const timeoutMs = readGrepTimeoutMs();
  const maxMatches = Math.min(
    input.maxMatches ?? Number.POSITIVE_INFINITY,
    readGrepMaxMatches(),
  );

  let worker: Worker;
  try {
    worker = new Worker(GREP_WORKER_SOURCE, {
      eval: true,
      workerData: {
        content: input.content,
        pattern: input.pattern,
        startIndex: input.startIndex,
        maxMatches,
      },
      // The worker only matches text: no stdio, no env, no argv.
      stdin: false,
      env: {},
      argv: [],
    });
  } catch (error) {
    return { kind: 'failed', message: (error as Error).message };
  }

  return await new Promise<GrepLinesOutcome>((resolve) => {
    let settled = false;
    const settle = (outcome: GrepLinesOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
      // Return only once the blocked isolate has actually stopped.
      void worker.terminate().then(
        () => resolve(outcome),
        (error: Error) => resolve({ kind: 'failed', message: error.message }),
      );
    };

    const timer = setTimeout(() => {
      settle({ kind: 'timeout', timeoutMs });
    }, timeoutMs);
    // Do not hold the daemon open on account of a search.
    timer.unref?.();
    const onAbort = (): void => {
      settle({ kind: 'failed', message: String(input.signal?.reason) });
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });
    if (input.signal?.aborted) onAbort();

    worker.once('message', (message: { matched: number[]; capped: boolean }) => {
      settle({
        kind: 'ok',
        matched: Array.isArray(message?.matched) ? message.matched : [],
        capped: message?.capped === true,
      });
    });
    worker.once('error', (error: Error) => {
      settle({ kind: 'failed', message: error.message });
    });
    worker.once('exit', (code) => {
      // A clean exit after `message` is normal; anything else here means the
      // worker died without answering.
      settle({ kind: 'failed', message: `grep worker exited with code ${code}` });
    });
  });
}
