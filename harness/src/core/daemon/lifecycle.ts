// Daemon startup / shutdown orchestrator.
//
// Startup sequence:
//   1. acquire PID lock
//   2. initialize process-level services
//   3. start ACP TCP server on 127.0.0.1:0 (OS-assigned port)
//   4. write harness.json (endpoint + pid; development mode also publishes token)
//   5. register signal/process guards
//   6. restore active workspace runtimes in the background
//   7. return — Node event loop keeps the process alive (server holds it open)
//
// Graceful shutdown (SIGTERM / SIGINT):
//   1. synchronously freeze scheduler + run admission
//   2. stop accepting new ACP connections
//   3. cancel and drain runs under one absolute deadline
//   4. concurrently clean resources under the daemon hard deadline
//      (skip service/resource cleanup when a run remains stuck)
//   5. fenced-remove discovery, release the PID lock last, then exit

import * as crypto from 'node:crypto';
import { acquireLock, releaseLock } from './pid-lock.js';
import {
  writeHarnessJson,
  removeHarnessJson,
  type HarnessDiscovery,
} from './harness-json.js';
import { registerCleanup, runCleanups } from './cleanup-registry.js';
import { startAcpServer, type AcpServerHandle } from '../acp/server.js';
import { HarnessServices } from '../services.js';
import {
  CRASH_RELEASE_TIMEOUT_MS,
  installProcessGuards,
} from './process-guard.js';
import { logErrorBestEffort } from '../../react/error/guarded.js';
import {
  envIntAtLeast,
  envPositiveInt,
} from '../../shared/env.js';
import { inspectConfigReadiness } from './config.js';
import type { RuntimeLayout } from '../runtime/layout.js';

export interface DaemonOptions {
  /** Override TCP bind host. Default `127.0.0.1` (loopback-only). */
  host?: string;
  /** Override TCP port. Default `0` = OS-assigned. */
  port?: number;
  /** Override token. Default = 64-char random hex. */
  token?: string;
  /** 产品版本；由 main.ts 解析后注入。Default '0.0.0'。 */
  agentVersion?: string;
  /** Optional runtime layout override; defaults to resolving from module URL. */
  runtimeLayout?: RuntimeLayout;
}

export interface DaemonHandle {
  acp: AcpServerHandle;
  discovery: HarnessDiscovery;
  services: HarnessServices;
  /** Imperative shutdown; same code path as SIGTERM. */
  shutdown(): Promise<void>;
}

const SHUTDOWN_LOG_PREFIX = '[a5 daemon]';
const DEFAULT_DAEMON_SHUTDOWN_BUDGET_MS = 40_000;
const DEFAULT_RUN_SHUTDOWN_GRACE_MS = 15_000;
const POST_DRAIN_RESERVE_MS = 15_000;
const NORMAL_PID_LOCK_RESERVE_MS = 250;
const CRASH_DISCOVERY_MAX_MS = Math.floor(CRASH_RELEASE_TIMEOUT_MS / 2);
const CRASH_PID_LOCK_RESERVE_MS = 250;

class CrashCleanupTimeoutError extends Error {
  override name = 'CrashCleanupTimeoutError';

  constructor(step: string, timeoutMs: number) {
    super(`crash cleanup '${step}' exceeded ${timeoutMs}ms`);
  }
}

class ShutdownCleanupBudgetError extends Error {
  override name = 'ShutdownCleanupBudgetError';

  constructor(step: string) {
    super(`shutdown cleanup '${step}' has no remaining budget`);
  }
}

async function withinTimeout<T>(
  step: string,
  timeoutMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  if (timeoutMs <= 0) throw new CrashCleanupTimeoutError(step, timeoutMs);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new CrashCleanupTimeoutError(step, timeoutMs)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Parse `A5_REEXEC_PORT` env (set by our own re-exec); ignore anything not a valid TCP port. */
function parseReexecPort(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
}

export async function startDaemon(
  opts: DaemonOptions = {},
): Promise<DaemonHandle> {
  const daemonStartStartedAt = Date.now();
  const host = opts.host ?? '127.0.0.1';
  // After a crash re-exec, the predecessor透传了它的 endpoint，替身优先复用（让已连接
  // 前端重连到同一 endpoint）。显式 opts 优先于 env，env 优先于「OS 分配」。
  const reexecPort = parseReexecPort(process.env['A5_REEXEC_PORT']);
  const desiredPort = opts.port ?? reexecPort ?? 0;
  const token =
    opts.token ?? (process.env['A5_REEXEC_TOKEN'] || crypto.randomBytes(32).toString('hex'));
  const configReadiness = await inspectConfigReadiness();

  const lock = await acquireLock();
  if (lock.recoveredStale) {
    console.warn(
      `${SHUTDOWN_LOG_PREFIX} recovered stale PID lock from previous crash`,
    );
  }
  const services = new HarnessServices(
    opts.agentVersion ?? '0.0.0',
    opts.runtimeLayout,
  );
  await services.init({
    mode: configReadiness.state === 'valid' ? 'full' : 'bootstrap',
    configReadiness,
  });
  let servicesCleanupDeadline: number | undefined;
  registerCleanup('services', () =>
    services.shutdown({
      ...(servicesCleanupDeadline !== undefined
        ? { deadline: servicesCleanupDeadline }
        : {}),
      skipRunDrain: true,
    }),
  );

  // 复用预定端口；若该端口仍被占用（EADDRINUSE，如前任尚未完全退出），退回 OS 分配，
  // 新 endpoint 经 harness.json 公布供客户端重新发现。
  let acp: AcpServerHandle;
  try {
    acp = await startAcpServer({
      host,
      port: desiredPort,
      services,
    });
  } catch (e) {
    if (desiredPort !== 0 && (e as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      console.warn(
        `${SHUTDOWN_LOG_PREFIX} re-exec port ${desiredPort} busy; falling back to OS-assigned port`,
      );
      acp = await startAcpServer({
        host,
        port: 0,
        services,
      });
    } else {
      throw e;
    }
  }
  registerCleanup('acp-server', () => acp.closeConnections());

  const discovery: HarnessDiscovery = {
    endpoint: `tcp://${host}:${acp.port}`,
    token,
    pid: process.pid,
    daemon_instance_id: services.runs.daemonInstanceId,
    agent_version: opts.agentVersion ?? '0.0.0',
    runtime_mode: services.runtimeMode,
    config_state: services.configReadiness.state,
    started_at: new Date().toISOString(),
  };
  await writeHarnessJson(discovery);
  await services.daemonLog.write({
    level: 'info',
    source: 'harness',
    event: 'daemon.up',
    message: 'daemon ACP endpoint is ready',
    fields: {
      pid: process.pid,
      endpoint: discovery.endpoint,
      duration_ms: Date.now() - daemonStartStartedAt,
      model: services.config?.llm?.model,
      active_plugins: services.configuredActivePluginNames(),
    },
  }).catch(() => { /* best-effort */ });

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    const startedAt = Date.now();
    const budgetMs =
      envIntAtLeast('A5_DAEMON_SHUTDOWN_BUDGET_MS', 20_000) ??
      DEFAULT_DAEMON_SHUTDOWN_BUDGET_MS;
    const hardDeadline = startedAt + budgetMs;
    const configuredRunGrace =
      envPositiveInt('A5_RUN_SHUTDOWN_GRACE_MS') ??
      DEFAULT_RUN_SHUTDOWN_GRACE_MS;
    const maximumRunDeadline = hardDeadline - POST_DRAIN_RESERVE_MS;
    const requestedRunDeadline = startedAt + configuredRunGrace;
    const runDeadline = Math.min(
      requestedRunDeadline,
      maximumRunDeadline,
    );
    if (requestedRunDeadline > maximumRunDeadline) {
      console.warn(
        `${SHUTDOWN_LOG_PREFIX} clamping A5_RUN_SHUTDOWN_GRACE_MS to preserve ` +
          `${POST_DRAIN_RESERVE_MS}ms for cleanup`,
      );
    }

    // Freeze producers before sampling drain targets. All operations here are
    // synchronous and must happen before the first drain await.
    services.stopAccepting();
    acp.stopAccepting();

    let drainOk = false;
    try {
      const outcome = await services.runs.shutdown({ deadline: runDeadline });
      drainOk = outcome.ok;
      if (!outcome.ok) {
        console.error(
          `${SHUTDOWN_LOG_PREFIX} run drain timed out; skipping services cleanup`,
          outcome.stuck,
        );
      }
    } catch (error) {
      console.error(
        `${SHUTDOWN_LOG_PREFIX} run drain failed; skipping services cleanup`,
        error,
      );
    }

    servicesCleanupDeadline = hardDeadline;
    const skippedCleanups = new Set<string>();
    if (!drainOk) skippedCleanups.add('services');
    const failures = await runCleanups({
      deadline: hardDeadline,
      skip: skippedCleanups,
    });
    // Discovery and the PID lock are shutdown authority, not ordinary peers.
    // Keep both published while services/plugin hosts/scheduler/storage drain;
    // remove discovery first, then release the updater's final barrier last.
    const discoveryBudgetMs =
      hardDeadline - Date.now() - NORMAL_PID_LOCK_RESERVE_MS;
    if (discoveryBudgetMs > 0) {
      try {
        await removeHarnessJson(discovery.daemon_instance_id!, {
          timeoutMs: discoveryBudgetMs,
        });
      } catch (error) {
        failures.push({ name: 'harness-json', error });
      }
    } else {
      failures.push({
        name: 'harness-json',
        error: new ShutdownCleanupBudgetError('harness-json'),
      });
    }
    // Once shutdown has decided to exit, a PID lock cannot protect unfinished
    // cleanup: it only advertises a live authority that no longer exists.
    // Release it last even when ordinary or discovery cleanup failed.
    try {
      await releaseLock();
    } catch (error) {
      failures.push({ name: 'pid-lock', error });
    }
    for (const f of failures) {
      console.error(
        `${SHUTDOWN_LOG_PREFIX} cleanup '${f.name}' failed:`,
        f.error,
      );
    }
  };

  const installSignal = (sig: NodeJS.Signals) => {
    process.once(sig, () => {
      console.log(`${SHUTDOWN_LOG_PREFIX} received ${sig}, shutting down`);
      shutdown()
        .then(() => process.exit(0))
        .catch((e) => {
          console.error(`${SHUTDOWN_LOG_PREFIX} shutdown error`, e);
          process.exit(1);
        });
    });
  };
  installSignal('SIGINT');
  installSignal('SIGTERM');

  installProcessGuards({
    daemonLog: services.daemonLog,
    // 崩溃态最小释放（不跑完整 services.shutdown，见 process-guard 注释）：只松开替身
    // 复活所需的监听 socket → fenced harness.json → pid-lock。受 process-guard 的硬超时保护。
    crashRelease: async () => {
      const deadline = Date.now() + CRASH_RELEASE_TIMEOUT_MS;
      const crashFailures: Array<{ name: string; error: unknown }> = [];
      const socketBudgetMs = Math.max(
        1,
        CRASH_RELEASE_TIMEOUT_MS -
          CRASH_DISCOVERY_MAX_MS -
          CRASH_PID_LOCK_RESERVE_MS,
      );
      try {
        await withinTimeout('acp-server', socketBudgetMs, () => acp.close());
      } catch (error) {
        crashFailures.push({ name: 'acp-server', error });
      }
      const discoveryBudgetMs = Math.max(
        0,
        Math.min(
          CRASH_DISCOVERY_MAX_MS,
          deadline - Date.now() - CRASH_PID_LOCK_RESERVE_MS,
        ),
      );
      try {
        await withinTimeout('harness-json', discoveryBudgetMs, () =>
          removeHarnessJson(discovery.daemon_instance_id!, {
            timeoutMs: discoveryBudgetMs,
          }),
        );
      } catch (error) {
        crashFailures.push({ name: 'harness-json', error });
      }
      try {
        await releaseLock();
      } catch (error) {
        crashFailures.push({ name: 'pid-lock', error });
      }
      await Promise.all(
        crashFailures.map((failure) =>
          logErrorBestEffort(
            services.daemonLog,
            {
              kind: 'process_top',
              fields: {
                phase: 'crash_cleanup',
                cleanup: failure.name,
              },
            },
            failure.error,
          ),
        ),
      );
    },
    reexecArgv: [],
    boundPort: acp.port,
    token,
  });

  // Process readiness is now durable and discoverable. Workspace restoration
  // may hydrate cold files, fork plugin hosts, and replay recovery state; none
  // of that work is allowed to hold the process-level endpoint hostage.
  if (!services.isBootstrapMode()) {
    void services.startDesiredActiveSetRestore();
  }

  return { acp, discovery, services, shutdown };
}
