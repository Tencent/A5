// L5 main daemon 顶层兜底 + 自重启 + crash-loop 守卫。

import { spawn } from 'node:child_process';
import type { LogWriter } from '../logging/writer.js';
import { logError } from '../../react/error/guarded.js';

export interface RestartWindow {
  count: number;
  windowStart: number;
}

export interface CrashLoopOpts {
  windowMs: number;
  maxRestarts: number;
}

export const DEFAULT_CRASH_LOOP: CrashLoopOpts = { windowMs: 60_000, maxRestarts: 3 };

/** 纯决策：给定历史窗口与当前时刻，决定是否允许再次自重启。 */
export function decideRestart(
  prev: RestartWindow,
  now: number,
  opts: CrashLoopOpts = DEFAULT_CRASH_LOOP,
): { allow: boolean; next: RestartWindow } {
  let { count, windowStart } = prev;
  if (windowStart === 0 || now - windowStart > opts.windowMs) {
    windowStart = now;
    count = 0;
  }
  if (count >= opts.maxRestarts) return { allow: false, next: { count, windowStart } };
  return { allow: true, next: { count: count + 1, windowStart } };
}

export function readRestartWindowFromEnv(env: NodeJS.ProcessEnv): RestartWindow {
  return {
    count: Number(env['A5_RESTART_COUNT'] ?? '0') || 0,
    windowStart: Number(env['A5_RESTART_WINDOW_START'] ?? '0') || 0,
  };
}

export interface ProcessGuardDeps {
  daemonLog: LogWriter;
  /**
   * 崩溃态**最小**释放：仅释放替身重启所需的资源（监听 socket / pid-lock / harness.json），
   * **不**跑完整 `services.shutdown`——进程已处于不一致状态，复杂异步清理（plugin-host
   * teardown 等）可能 hang，会让 re-exec 永远不发生。受 `CRASH_RELEASE_TIMEOUT_MS` 硬超时
   * 保护：即便此函数 hang，也会照常 spawn 替身。
 */
  crashRelease: () => Promise<void>;
  /** re-exec 时传给替身的 internal argv；direct daemon entry uses `[]`. */
  reexecArgv: string[];
  /** 当前已绑定端口；经 env 透传给替身复用，避免换端口断开已连接前端。 */
  boundPort: number;
  /** 当前 token；同样经 env 透传给替身复用（前向兼容 token 鉴权）。 */
  token: string;
}

/** 崩溃态 release 的硬超时；超时后无视未完成的清理，照常拉起替身。 */
export const CRASH_RELEASE_TIMEOUT_MS = 2000;

let installed = false;
/** D6 single-shot：双 fatal（uncaught + 紧随的 rejection）不得跑两次 release/spawn。 */
let handling = false;

export function installProcessGuards(deps: ProcessGuardDeps): void {
  if (installed) return;
  installed = true;
  const onFatal = (kind: 'uncaughtException' | 'unhandledRejection') => (err: unknown): void => {
    void handleFatal(deps, kind, err);
  };
  process.on('uncaughtException', onFatal('uncaughtException'));
  process.on('unhandledRejection', onFatal('unhandledRejection'));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function handleFatal(
  deps: ProcessGuardDeps,
  kind: 'uncaughtException' | 'unhandledRejection',
  err: unknown,
): Promise<void> {
  if (handling) return; // D6：已在处理一个 fatal，后续的并发 fatal 直接忽略。
  handling = true;

  try {
    await logError(deps.daemonLog, { kind: 'process_top' }, err);
  } catch {
    process.stderr.write(`[a5 daemon] ${kind}: ${(err as Error)?.stack ?? String(err)}\n`);
  }

  const decision = decideRestart(readRestartWindowFromEnv(process.env), Date.now());
  if (!decision.allow) {
    try {
      await deps.daemonLog.write({
        level: 'error',
        source: 'harness',
        event: 'daemon.crash_loop',
        message: `crash loop detected (reached ${DEFAULT_CRASH_LOOP.maxRestarts}-restart cap within ${DEFAULT_CRASH_LOOP.windowMs}ms); refusing to re-exec`,
      });
    } catch { /* best-effort */ }
    process.exit(1);
    return;
  }

  // D5：最小释放 + 硬超时——先让替身能 acquireLock / 复用端口，但绝不因清理 hang 而
  // 卡死 re-exec。无论 crashRelease 成功、抛错还是超时，都继续 spawn。
  await Promise.race([
    deps.crashRelease().catch(() => { /* best-effort */ }),
    sleep(CRASH_RELEASE_TIMEOUT_MS),
  ]);

  try {
    const child = spawn(process.execPath, [process.argv[1] as string, ...deps.reexecArgv], {
      detached: true,
      stdio: 'inherit',
      env: {
        ...process.env,
        A5_RESTART_COUNT: String(decision.next.count),
        A5_RESTART_WINDOW_START: String(decision.next.windowStart),
        // D2：透传当前端口 + token，替身优先复用同一 endpoint（绑不上则退回 OS 分配）。
        A5_REEXEC_PORT: String(deps.boundPort),
        A5_REEXEC_TOKEN: deps.token,
      },
    });
    child.unref();
  } catch (e) {
    process.stderr.write(`[a5 daemon] re-exec spawn failed: ${(e as Error).message}\n`);
  }
  process.exit(1);
}
