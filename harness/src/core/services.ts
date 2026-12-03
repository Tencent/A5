// HarnessServices — top-level dependency container.
//
// The daemon constructs one instance at startup and threads it into the ACP
// agent factory + future plugin-host bridge / ReAct engine. Acts as the
// single seam where Phase 2 stitches workspace / session / permissions /
// logging together.

import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { EventEmitter } from 'node:events';
import { INHERITED_PERMISSION_SOURCE_INVALID_MESSAGE } from '../prompts.js';
import {
  WorkspaceManager,
  WorkspaceNotFoundError,
} from './workspace/index.js';
import { SessionManager } from './session/index.js';
import {
  PermissionManager,
  UserPermissionsStore,
  inheritExecutionPermissions,
  type PermissionsStore,
} from './permissions/index.js';
import { LogWriter, stderrLogLevel } from './logging/index.js';
import { workspaceDir } from './workspace/meta.js';
import { xdgConfigA5 } from './daemon/xdg.js';
import {
  deprecatedDiffEngineProposalConfigKeys,
  inspectConfigReadiness,
  proposalCadence,
  tryLoadConfig,
  type A5Config,
  type ConfigReadiness,
  watchConfig,
} from './daemon/config.js';
import {
  PluginHostBridge,
  type BridgeOptions,
} from './plugin-host/bridge.js';
import { HookBus } from './hooks/bus.js';
import { SteeringQueue } from './steering/queue.js';
import { SteeringInjectionRecorder } from './steering/injections.js';
import { SchedulerService } from './scheduler/index.js';
import { createSteeringMiddleware } from './hooks/system/steering-middleware.js';
import { createMentionedTracker } from './hooks/system/mentioned-tracker.js';
import {
  AutonomousScheduler,
} from './autonomous/runner.js';
import { AgentExecutionService } from './agent-execution/index.js';
import { SubAgentService } from './subagent/index.js';
import { AciStore } from '../aci/store.js';
import { ContentDigestActivityStore } from './content-digest/activity.js';
import {
  WorkspaceMcpRuntime,
  type McpRuntimeLogger,
} from '../mcp/index.js';
import { InboxWatcher } from './proposals/watcher.js';
import { ProposalEngine } from './proposals/engine.js';
import { ProposalStore } from './proposals/store.js';
import { persistScheduledRunNotification } from './proposals/scheduled-run-notification.js';
import {
  drainSessionProposalDeliveries,
  drainSessionProposalDelivery,
} from './proposals/session-source.js';
import { RunRegistry } from './run/registry.js';
import { RunPersistence } from './run/persist.js';
import { envPositiveInt } from '../shared/env.js';
import { prefixedId } from '../shared/ids.js';
import { settlesWithin } from '../shared/with-timeout.js';
import {
  logErrorBestEffort,
  type GuardScope,
} from '../react/error/guarded.js';
import { installDaemonAutoFlush } from './continuation/auto-flush.js';
import {
  BUILT_IN_PLUGIN_NAMES,
  resolveRuntimeLayout,
  resolveRuntimePluginSpec,
  runtimePluginHostCommand,
  type RuntimeLayout,
} from './runtime/layout.js';

export const DEFAULT_RESTORE_STAGGER_MS = 750;
const DEFAULT_RUN_RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_RUN_DEACTIVATE_GRACE_MS = 30_000;
const DEFAULT_RUN_DRAIN_RETRY_MS = 30_000;
export type HarnessRuntimeMode = 'bootstrap' | 'full';

export class WorkspaceHasInteractiveRunsError extends Error {
  constructor(
    public readonly runIds: string[],
    public readonly admissionIds: string[] = [],
  ) {
    super('workspace has interactive turns');
    this.name = 'WorkspaceHasInteractiveRunsError';
  }
}

export class WorkspaceClosingError extends Error {
  constructor(
    public readonly workspaceId: string,
    public readonly stuckRunIds: string[] = [],
  ) {
    super(`workspace is closing: ${workspaceId}`);
    this.name = 'WorkspaceClosingError';
  }
}

export class HarnessServices extends EventEmitter {
  readonly workspaces = new WorkspaceManager(() => this.daemonLog);
  readonly sessions = new SessionManager(this.workspaces, {
    reportError: (error, context) => this.reportCoreError(error, context),
    beforeDelete: (workspaceId, type, id) =>
      this.drainSessionProposalDeliveriesBeforeDelete(workspaceId, type, id),
  });
  readonly steeringQueue = new SteeringQueue();
  readonly steeringInjections = new SteeringInjectionRecorder();
  readonly autonomousScheduler = new AutonomousScheduler(this);
  readonly agentExecutions = new AgentExecutionService(this);
  readonly subagents = new SubAgentService(this, this.agentExecutions);
  readonly runs: RunRegistry;
  /**
   * Session ids whose history is currently being rewritten by a Summary Compact
   * . Shared daemon-wide so BOTH the per-turn engine
   * (while it makes the inline summary call) and the manual `/compact` handler
   * can flip it: an entry here makes `A5Agent.runPromptText` reject a concurrent
   * prompt with `compact_in_flight` (the user can't replace a compaction mid-
   * flight), while `session/cancel` still aborts it. Cleared in a `finally`.
 */
  readonly compacting = new Set<string>();
  hookBus!: HookBus;
  scheduler!: SchedulerService;
  config: A5Config | null = null;
  runtimeMode: HarnessRuntimeMode = 'full';
  configReadiness: ConfigReadiness = { state: 'missing' };
  daemonLog!: LogWriter;
  private readonly pluginHostsById = new Map<string, PluginHostBridge>();
  private readonly workspaceOpsById = new Map<string, Promise<void>>();
  private readonly openedWorkspaceIds = new Set<string>();
  /** Internal access is allowed while source/run admission remains closed. */
  private readonly activatingWorkspaceIds = new Set<string>();
  private readonly closingWorkspaceIds = new Map<string, number>();
  private readonly closingWorkspaceStuckRunIds = new Map<string, string[]>();
  private readonly deletingWorkspaceIds = new Set<string>();
  private readonly restoringWorkspaceIds = new Set<string>();
  private readonly workspaceRestoreFailures = new Map<string, string>();
  private desiredActiveRestore: Promise<void> | null = null;
  private startupRestoreCancelled = false;
  private configWatchCleanup: (() => void) | null = null;

  /**
   * Per-workspace PermissionManager (owns the workspace store and shares the
   * single user store below). Lazy-init via `permissionManagerFor()`.
   *
   * Keyed by workspace id (workspace id is the canonical handle; root
   * is treated as a derived value resolved via `WorkspaceManager.rootById`).
 */
  private readonly permissionManagerById = new Map<string, PermissionManager>();
  /**
   * Single XDG user-tier store for the whole daemon — one watcher / one
   * file handle, shared by every PermissionManager we hand out.
 */
  private userPermissions: UserPermissionsStore | null = null;
  private userPermissionsLoad: Promise<UserPermissionsStore> | null = null;
  private readonly logsById = new Map<string, LogWriter>();
  private readonly aciById = new Map<string, AciStore>();
  private readonly contentDigestActivityById = new Map<string, ContentDigestActivityStore>();
  private readonly mcpById = new Map<string, WorkspaceMcpRuntime>();
  private readonly inboxById = new Map<string, InboxWatcher>();
  private readonly proposalOpenQueues = new Map<string, Promise<unknown>>();
  private readonly proposalStoresById = new Map<string, ProposalStore>();
  private readonly proposalEnginesById = new Map<string, ProposalEngine>();
  private readonly proposalRuntimeLoadsById = new Map<string, Promise<ProposalEngine>>();
  private readonly aciProposalDrainById = new Map<string, Promise<void>>();
  private readonly sessionProposalDrainById = new Map<string, Promise<void>>();

  /**
   * @param agentVersion 产品版本。daemon 启动时由 main.ts 解析后经
   *   startDaemon 注入；其余 `new HarnessServices()` 调用方（smokes）默认 '0.0.0'。
 */
  readonly runtimeLayout: RuntimeLayout;

  constructor(
    public readonly agentVersion: string = '0.0.0',
    runtimeLayout?: RuntimeLayout,
  ) {
    super();
    this.runtimeLayout = runtimeLayout ?? resolveRuntimeLayout(import.meta.url);
    this.workspaces.agentVersion = agentVersion;
    this.workspaces.onMetadataUnavailable = (error, entry) =>
      logErrorBestEffort(
        this.daemonLog,
        {
          kind: 'source',
          workspaceId: entry.id,
          fields: {
            operation: 'workspace_metadata_read',
            workspace_root: entry.root,
          },
        },
        error,
      );
    const persistence = new RunPersistence(
      prefixedId('daemon'),
      envPositiveInt('A5_RUN_RECEIPT_RETENTION_MS') ??
        DEFAULT_RUN_RECEIPT_RETENTION_MS,
      {
        reportError: (error, context) => this.reportCoreError(error, context),
      },
    );
    this.runs = new RunRegistry({
      persistence,
      loadSession: (sessionId) =>
        this.sessions.loadAnyAcrossWorkspaces(sessionId),
      isWorkspaceOpen: (workspaceId) => this.isWorkspaceOpen(workspaceId),
      isCompacting: (sessionId) => this.compacting.has(sessionId),
      onCompactState: (sessionId, compacting) => {
        if (compacting) this.compacting.add(sessionId);
        else this.compacting.delete(sessionId);
      },
      proposalActivationIdFor: (workspaceId) =>
        this.proposalStoresById.get(workspaceId)?.getActivation().activation_id ?? null,
      onProposalSessionDelivery: (workspaceId, sessionId, requestNonce) =>
        this.scheduleSessionProposalDelivery(
          workspaceId,
          sessionId,
          requestNonce,
        ),
      reportError: (error, context) => this.reportCoreError(error, context),
      log: (level, event, fields) => {
        if (!this.daemonLog) return;
        void this.daemonLog
          .write({
            level,
            source: 'harness',
            event,
            fields,
          })
          .catch(() => undefined);
      },
    });
  }

  private readonly reportCoreError = async (
    error: unknown,
    scope: GuardScope,
  ): Promise<void> => {
    let logger: LogWriter | undefined;
    try {
      logger = scope.workspaceId
        ? await this.pickLog(scope.workspaceId)
        : this.daemonLog;
    } catch {
      logger = this.daemonLog;
    }
    await logErrorBestEffort(logger, scope, error);
  };

  async reportError(error: unknown, scope: GuardScope): Promise<void> {
    await this.reportCoreError(error, scope);
  }

  /** Compatibility/read-only liveness view consumed by pluginHost IPC. */
  get interactiveInflight(): Set<string> {
    return this.runs.interactiveInflightSnapshot();
  }

  hasInteractiveInflight(sessionId: string): boolean {
    return this.runs.hasInteractiveInflight(sessionId);
  }

  /** Wire up things that need IO (config / daemon logger / restore active workspaces). */
  async init(
    opts: {
      mode?: HarnessRuntimeMode;
      configReadiness?: ConfigReadiness;
    } = {},
  ): Promise<void> {
    const coreInitStartedAt = Date.now();
    this.runtimeMode = opts.mode ?? 'full';
    if (opts.configReadiness) {
      this.configReadiness = opts.configReadiness;
    }
    if (this.runtimeMode === 'bootstrap') {
      this.config = null;
    } else if (opts.configReadiness?.state === 'valid') {
      this.config = opts.configReadiness.config;
    } else {
      this.config = await tryLoadConfig();
    }
    this.daemonLog = new LogWriter(path.join(xdgConfigA5(), 'logs'), {
      defaultWorkspaceId: '__daemon__',
      mirrorToStderr: process.stderr.isTTY === true,
      stderrMinLevel: stderrLogLevel('info'),
    });
    await this.daemonLog.ensureDir();
    await this.daemonLog.rotateOldFiles();
    if (this.runtimeMode === 'bootstrap') {
      await this.daemonLog.write({
        level: 'info',
        source: 'harness',
        event: 'daemon.bootstrap',
        message: `services initialized in bootstrap mode (${this.configReadiness.state})`,
        fields: {
          config_state: this.configReadiness.state,
          ...(this.configReadiness.state === 'invalid'
            ? { config_error_code: this.configReadiness.code }
            : {}),
        },
      }).catch(() => {
        /* best-effort */
      });
      return;
    }
    await this.logDeprecatedDiffEngineProposalConfig(this.config, 'startup');

    await this.workspaces.restoreActive().catch(() => {
      /* best-effort */
    });

    // Construct HookBus BEFORE `openWorkspace()` so the SourceMultiplexer's
    // initial fullscan (which emits `created` events back via IPC) finds a
    // live `this.hookBus` on the AciStore emitter callback. Otherwise every
    // file in the workspace produced an `emit_source_event.failed` error
    // ("Cannot read properties of undefined (reading 'fire')") during startup.
    this.hookBus = new HookBus({
      bridgeForWorkspace: (workspaceId) =>
        this.pluginHostsById.get(workspaceId) ?? null,
      steeringQueue: this.steeringQueue,
      findSessionMetaById: async (sessionId) =>
        this.sessions.findMetaByIdAcrossWorkspaces(sessionId),
      logDiagnostic: (event, fields) =>
        this.daemonLog.write({
          level: 'debug',
          source: 'hook',
          event,
          fields,
        }),
    });

    // Daemon-global SchedulerService — single owner of every plugin
    // adaptive scheduled task. Constructed before
    // `openWorkspace()` so the bridge's `plugin_registered` callback can
    // forward task registrations as soon as plugins finish loading.
    this.scheduler = new SchedulerService({
      daemonLog: this.daemonLog,
      getBridge: (id) => this.pluginHostFor(id),
      workspaces: this.workspaces,
      enqueueScheduledAgentTask: (input) =>
        this.autonomousScheduler.enqueueScheduledAgentTask(input),
      cancelScheduledAgentTask: (runId, reason) =>
        this.autonomousScheduler.cancelScheduledRun(runId, reason),
      findScheduledSessionByRunId: (workspaceId, runId) =>
        this.sessions.findMetaByScheduledRunId(workspaceId, runId),
      // Keep a truncated run's full final text re-readable next to
      // its execution session. Best-effort — a failure returns null so the record
      // ships `output_truncated` without a path that would not resolve.
      persistFullRunOutput: async (workspaceId, sessionId, fullText) => {
        try {
          const session = await this.sessions.load(workspaceId, 'autonomous', sessionId);
          const archive = await session.writeFinalResult(fullText);
          return archive.relativePath;
        } catch (error) {
          await this.daemonLog
            ?.write({
              level: 'warn',
              source: 'harness',
              event: 'scheduled_task.full_output_persist_failed',
              fields: {
                workspace_id: workspaceId,
                session_id: sessionId,
                error_message: error instanceof Error ? error.message : String(error),
              },
            })
            .catch(() => undefined);
          return null;
        }
      },
      persistRunNotification: async (run) => {
        const workspaceId = run.execution_workspace_id;
        await this.withProposalOpen(workspaceId, async () => {
          const active = this.proposalStoresById.get(workspaceId);
          if (active) {
            await persistScheduledRunNotification(active, run);
            return;
          }
          const workspace = await this.workspaces.findById(workspaceId);
          if (!workspace)
            throw new Error(`workspace not found: ${workspaceId}`);
          // A Scheduler notification may be the first write for a
          // dormant workspace. Establish the same no-backfill ACI barrier as an
          // ordinary workspace activation before creating store.json.
          const aci = new AciStore(workspace.root, workspaceId, {
            emit: () => undefined,
          });
          let store: ProposalStore;
          try {
            const sessionHighWatermark =
              await this.sessions.proposalHighWatermark(workspaceId);
            store = await ProposalStore.open({
              reportError: (error, operation) =>
                this.reportError(error, {
                  kind: 'source',
                  workspaceId,
                  fields: { operation },
                }),
              workspaceId,
              workspaceRoot: workspace.root,
              cadence: proposalCadence(this.config),
              aciHighWatermark: aci.proposalOutboxHighWatermark(),
              sessionHighWatermark,
            });
          } finally {
            aci.close();
          }
          try {
            await persistScheduledRunNotification(store, run);
            await store.drain();
          } finally {
            store.close();
          }
        });
      },
      handleCoreProposalWake: async (workspaceId, operation) => {
        const engine = this.proposalEnginesById.get(workspaceId);
        if (!engine) return;
        await engine.handleWake(operation);
      },
      inheritPermissions: async (workspaceId, sourceSessionId) => {
        if (sourceSessionId) {
          const source = await this.sessions.findMetaById(workspaceId, sourceSessionId);
          if (!source || source.type !== 'interactive') {
            throw new Error(INHERITED_PERMISSION_SOURCE_INVALID_MESSAGE);
          }
        }
        const opened = this.isWorkspaceOpen(workspaceId);
        const manager = opened
          ? await this.permissionManagerFor(workspaceId)
          : new PermissionManager({
              workspaceRoot: this.workspaces.rootById(workspaceId),
              userStore: await this.userPermissionsStore(),
            });
        try {
          if (!opened) await manager.initialize();
          return inheritExecutionPermissions({
            manager,
            ...(sourceSessionId ? { sourceSessionId } : {}),
            visibleToolNames: [...await this.agentExecutions.resolveToolRegistrySnapshot(workspaceId)],
          });
        } finally {
          if (!opened) await manager.close();
        }
      },
      validateAutonomousPermissionCeiling: async (workspaceId, ceiling) => {
        await this.agentExecutions.resolveToolManifest(workspaceId, ceiling);
      },
    });

    this.workspaces.onBeforeActiveChanged = (meta) => {
      if (this.closingWorkspaceIds.has(meta.id)) {
        // A fence can outlive a failed/not-started runtime transition when an
        // embedder detaches lifecycle callbacks. With no runtime resources
        // left to protect, clear that stale generation before reactivation.
        if (
          !this.openedWorkspaceIds.has(meta.id) &&
          !this.deletingWorkspaceIds.has(meta.id)
        ) {
          this.closingWorkspaceIds.delete(meta.id);
          this.closingWorkspaceStuckRunIds.delete(meta.id);
          this.runs.reopenWorkspaceAdmission(meta.id);
          return;
        }
        throw new WorkspaceClosingError(
          meta.id,
          this.closingWorkspaceStuckRunIds.get(meta.id) ?? [],
        );
      }
    };

    this.workspaces.onActiveChanged = async (meta) => {
      await this.openWorkspace(meta.id);
    };

    this.workspaces.onBeforeActiveRemoved = (meta, opts) => {
      if (this.closingWorkspaceIds.has(meta.id)) {
        throw new WorkspaceClosingError(
          meta.id,
          this.closingWorkspaceStuckRunIds.get(meta.id) ?? [],
        );
      }
      const blockers = this.runs.interactiveBlockersForWorkspace(meta.id);
      if (
        !opts.force &&
        (blockers.run_ids.length > 0 || blockers.admission_ids.length > 0)
      ) {
        throw new WorkspaceHasInteractiveRunsError(
          blockers.run_ids,
          blockers.admission_ids,
        );
      }
      if (!opts.installFence) return;
      const generation = this.runs.closeWorkspaceAdmission(meta.id);
      this.closingWorkspaceIds.set(meta.id, generation);
      this.closingWorkspaceStuckRunIds.delete(meta.id);
      return () => {
        if (this.closingWorkspaceIds.get(meta.id) !== generation) return;
        this.closingWorkspaceIds.delete(meta.id);
        this.closingWorkspaceStuckRunIds.delete(meta.id);
        this.runs.reopenWorkspaceAdmission(meta.id);
      };
    };

    // Mirror of `onActiveChanged` for the `active → dormant` direction.
    // `WorkspaceManager.unpin` invokes this as an `afterCommit` step (and
    // awaits it inside the registry transaction), so by the time `unpin()`
    // resolves the pluginHost child is fully shut down and scheduler tasks
    // are unregistered. This closes the SchedulerService transient pin
    // lifecycle: `pin` → open bridge → run task → `unpin`
    // → close bridge. Without this, every transient probe on a dormant ws
    // would leak a pluginHost child that the registry no longer tracks as
    // active.
    this.workspaces.onActiveRemoved = async (meta) => {
      await this.closeWorkspace(meta.id);
    };

    const schedulerInitStartedAt = Date.now();
    await this.scheduler.initialize().catch(async (err) => {
      await this.daemonLog
        .write({
          level: 'warn',
          source: 'harness',
          event: 'scheduler.init_failed',
          message: (err as Error).message,
        })
        .catch(() => { /* best-effort */ });
    });
    await this.logStartupTiming(
      'startup.scheduler_initialized',
      schedulerInitStartedAt,
    );

    // Wire built-in system hooks (plugin hooks fire first,
    // these run after).
    const steeringMw = createSteeringMiddleware({
      steeringQueue: this.steeringQueue,
      injectionRecorder: this.steeringInjections,
    });
    this.hookBus.registerSystemHook('session.before_model_call', steeringMw);

    const mentionedTracker = createMentionedTracker({
      services: this,
    });
    this.hookBus.registerSystemHook('session.user_message', mentionedTracker);
    this.hookBus.registerSystemHook('session.post_tool_use', mentionedTracker);

    installDaemonAutoFlush(this);
    // Active workspace recovery is intentionally started by startDaemon only
    // after ACP is listening and harness.json has been published. Keeping it
    // out of core init prevents cold/cloud-backed workspace I/O from making the
    // daemon look absent to every client.
    await this.daemonLog.write({
      level: 'info',
      source: 'harness',
      event: 'startup.core_initialized',
      message: 'daemon core services initialized',
      fields: {
        pid: process.pid,
        duration_ms: Date.now() - coreInitStartedAt,
        model: this.config?.llm?.model,
      },
    }).catch(() => { /* best-effort */ });

    // SteeringQueue overflow telemetry → daemon log.
    this.steeringQueue.on('warn_threshold', ({ session_id, size }) => {
      this.daemonLog
        .write({
          level: 'warn',
          source: 'harness',
          event: 'steering.queue.high_water',
          message: `steering queue for ${session_id} reached ${size} items`,
          fields: { session_id, size },
        })
        .catch(() => {
          /* best-effort log */
        });
    });

    // Start config file watcher (future: config hot-reload).
    this.startConfigWatcher();
  }

  isBootstrapMode(): boolean {
    return this.runtimeMode === 'bootstrap';
  }

  async refreshConfigReadiness(): Promise<ConfigReadiness> {
    this.configReadiness = await inspectConfigReadiness();
    return this.configReadiness;
  }

  /** Watch for config file changes and reload on modification. */
  private startConfigWatcher(): void {
    this.configWatchCleanup = watchConfig(
      async (newConfig, configPath) => {
        const oldModel = this.config?.llm?.model;
        const newModel = newConfig?.llm?.model;
        const oldPlugins = JSON.stringify(this.config?.plugins?.active ?? null);
        const newPlugins = JSON.stringify(newConfig?.plugins?.active ?? null);
        const pluginsChanged = oldPlugins !== newPlugins;
        await this.logDeprecatedDiffEngineProposalConfig(newConfig, 'reload');

        const configChanged = JSON.stringify(this.config) !== JSON.stringify(newConfig);
        if (configChanged) {
          this.config = newConfig;

          // 通知所有连接的 ACP 客户端配置已更新
          this.emit('config.reloaded', {
            old_model: oldModel,
            new_model: newModel,
            model_changed: oldModel !== newModel,
            llm_endpoint: newConfig?.llm?.endpoint,
          });

          // Invalidate plugin-side config caches in all open workspaces so they
          // re-read fresh values (Diff Engine cooldowns, etc.) on next access.
          void Promise.all(
            [...this.pluginHostsById.entries()].map(([workspaceId, bridge]) =>
              bridge.invalidateConfigCache().catch((error) =>
                this.reportCoreError(error, {
                  kind: 'ipc',
                  workspaceId,
                  fields: { operation: 'invalidate_plugin_config' },
                }),
              ),
            ),
          );
          void Promise.all(
            [...this.proposalStoresById.entries()].map(([workspaceId, store]) =>
              store.updateCadence(proposalCadence(newConfig)).catch((error) =>
                this.reportCoreError(error, {
                  kind: 'source',
                  workspaceId,
                  fields: { operation: 'proposal_cadence_reload' },
                }),
              ),
            ),
          );
        }

        await this.daemonLog.write({
          level: pluginsChanged ? 'warn' : 'info',
          source: 'harness',
          event: 'config.reloaded',
          message: pluginsChanged
            ? `config reloaded from ${configPath}. plugins.active changed — restart affected workspaces to apply: ${oldPlugins} → ${newPlugins}`
            : `config reloaded from ${configPath}`,
          fields: {
            old_model: oldModel,
            new_model: newModel,
            model_changed: oldModel !== newModel,
            config_changed: configChanged,
            plugins_changed: pluginsChanged,
            llm_endpoint: newConfig?.llm?.endpoint,
          },
        }).catch(() => { /* best-effort */ });
      },
      (error, configPath) => {
        this.daemonLog
          .write({
            level: 'error',
            source: 'harness',
            event: 'config.reload_error',
            message: `failed to reload config from ${configPath}: ${error.message}`,
            fields: {
              error_name: error.name,
              config_path: configPath,
            },
          })
          .catch(() => { /* best-effort */ });
      },
    );
  }

  private async logDeprecatedDiffEngineProposalConfig(
    config: A5Config | null,
    phase: 'startup' | 'reload',
  ): Promise<void> {
    const keys = deprecatedDiffEngineProposalConfigKeys(config);
    if (keys.length === 0) return;
    await this.daemonLog.write({
      level: 'warn',
      source: 'harness',
      event: 'config.deprecated_diff_engine_proposal_fields',
      message: 'Diff Engine Proposal settings are ignored; Core Proposal policy is authoritative',
      fields: { phase, keys },
    }).catch(() => {});
  }

  pluginHostFor(workspaceId: string): PluginHostBridge | null {
    return this.pluginHostsById.get(workspaceId) ?? null;
  }

  isWorkspaceOpen(workspaceId: string): boolean {
    return this.openedWorkspaceIds.has(workspaceId);
  }

  isWorkspaceAcceptingAutonomous(workspaceId: string): boolean {
    return (
      this.openedWorkspaceIds.has(workspaceId) &&
      !this.closingWorkspaceIds.has(workspaceId)
    );
  }

  workspaceClosingState(
    workspaceId: string,
  ): { generation: number; stuckRunIds: string[] } | null {
    const generation = this.closingWorkspaceIds.get(workspaceId);
    if (generation === undefined) return null;
    return {
      generation,
      stuckRunIds: [...(this.closingWorkspaceStuckRunIds.get(workspaceId) ?? [])],
    };
  }

  async restoreDesiredActiveSet(): Promise<void> {
    // Scheduler recovery can transiently activate a dormant workspace before
    // this startup phase.  Only restore durable user intent; re-pinning the
    // runtime-active snapshot would promote that lease into registry state.
    const activeIds = this.workspaces.userActiveIdsSnapshot();
    const staggerMs =
      this.config?.autonomous?.restore_stagger_ms ?? DEFAULT_RESTORE_STAGGER_MS;
    await Promise.all(activeIds.map(async (id, index) => {
      // Stagger *starts*, not completions. A single slow workspace must not
      // serialize every later restore, but we still avoid a simultaneous fork
      // storm when many workspaces are user-active.
      if (staggerMs > 0) await delay(staggerMs * (index + 1));
      if (this.startupRestoreCancelled) return;
      const startedAt = Date.now();
      this.restoringWorkspaceIds.add(id);
      this.workspaceRestoreFailures.delete(id);
      await this.daemonLog.write({
        level: 'info',
        source: 'harness',
        event: 'startup.workspace_restore_started',
        message: 'restoring active workspace',
        fields: { workspace_id: id, stagger_index: index },
      }).catch(() => { /* best-effort */ });
      try {
        await this.workspaces.pin(id);
        if (this.startupRestoreCancelled) {
          // Shutdown may have sampled cleanup targets before this pin queued
          // its lifecycle callback. A restore that crosses the cancellation
          // fence owns closing the runtime it just opened.
          await this.closeWorkspace(id);
          return;
        }
        await this.logStartupTiming(
          'startup.workspace_restore_completed',
          startedAt,
          id,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.workspaceRestoreFailures.set(id, message);
        await this.daemonLog.write({
          level: 'error',
          source: 'harness',
          event: 'workspace.restore_failed',
          message,
          fields: {
            workspace_id: id,
            duration_ms: Date.now() - startedAt,
          },
        }).catch(() => {
          /* best-effort */
        });
      } finally {
        this.restoringWorkspaceIds.delete(id);
      }
    }));
  }

  /** Begin durable active-workspace recovery after process-level readiness. */
  startDesiredActiveSetRestore(): Promise<void> {
    if (this.desiredActiveRestore) return this.desiredActiveRestore;
    this.startupRestoreCancelled = false;
    for (const id of this.workspaces.userActiveIdsSnapshot()) {
      this.restoringWorkspaceIds.add(id);
    }
    const restore = this.restoreDesiredActiveSet()
      .catch(async (error) => {
        await this.reportCoreError(error, {
          kind: 'process_top',
          fields: { phase: 'startup_active_workspace_restore' },
        });
      })
      .finally(() => {
        this.restoringWorkspaceIds.clear();
        if (this.desiredActiveRestore === restore) {
          this.desiredActiveRestore = null;
        }
      });
    this.desiredActiveRestore = restore;
    return restore;
  }

  workspaceRuntimeHealth(workspaceId: string): {
    health: 'starting' | 'running' | 'degraded';
    health_message?: string;
  } | null {
    if (
      this.restoringWorkspaceIds.has(workspaceId) ||
      this.activatingWorkspaceIds.has(workspaceId)
    ) {
      return {
        health: 'starting',
        health_message: 'workspace runtime is restoring',
      };
    }
    if (this.openedWorkspaceIds.has(workspaceId)) {
      return { health: 'running' };
    }
    const failure = this.workspaceRestoreFailures.get(workspaceId);
    if (failure) {
      return { health: 'degraded', health_message: failure };
    }
    // `harness.json` is published just before the background restore is
    // scheduled. During that narrow window durable user-active intent must
    // already read as starting, otherwise a newly connected GUI can mistake
    // the workspace for ready and issue runtime-dependent hydration requests.
    if (this.workspaces.userActiveIdsSnapshot().includes(workspaceId)) {
      return {
        health: 'starting',
        health_message: 'workspace runtime is restoring',
      };
    }
    return null;
  }

  private async logStartupTiming(
    event: string,
    startedAt: number,
    workspaceId?: string,
  ): Promise<void> {
    // Focused unit smokes construct HarnessServices without init() and invoke
    // workspace lifecycle methods directly. Timing is observational only.
    if (!this.daemonLog) return;
    await this.daemonLog.write({
      level: 'info',
      source: 'harness',
      event,
      message: event,
      fields: {
        duration_ms: Date.now() - startedAt,
        ...(workspaceId ? { workspace_id: workspaceId } : {}),
      },
    }).catch(() => { /* best-effort */ });
  }

  private runWorkspaceOp(
    workspaceId: string,
    op: () => Promise<void>,
  ): Promise<void> {
    const previous = this.workspaceOpsById.get(workspaceId) ?? Promise.resolve();
    let next!: Promise<void>;
    next = previous
      .catch(() => {
        /* keep this workspace's op queue moving after a failed op */
      })
      .then(op)
      .finally(() => {
        if (this.workspaceOpsById.get(workspaceId) === next) {
          this.workspaceOpsById.delete(workspaceId);
        }
      });
    this.workspaceOpsById.set(workspaceId, next);
    return next;
  }

  async openWorkspace(workspaceId: string): Promise<void> {
    return this.runWorkspaceOp(workspaceId, () =>
      this.doOpenWorkspace(workspaceId),
    );
  }

  private async doOpenWorkspace(workspaceId: string): Promise<void> {
    const meta = await this.workspaces.findById(workspaceId);
    if (!meta) throw new WorkspaceNotFoundError(workspaceId);
    if (this.closingWorkspaceIds.has(workspaceId)) {
      throw new WorkspaceClosingError(workspaceId);
    }

    if (this.openedWorkspaceIds.has(workspaceId)) {
      this.runs.reopenWorkspaceAdmission(workspaceId);
      return;
    }
    this.runs.reopenWorkspaceAdmission(workspaceId);

    const bridge = new PluginHostBridge(this, meta, this.pluginHostOptions());
    // Wire schedule registration BEFORE start() so the load loop's
    // `plugin_registered` events all hit the scheduler.
    bridge.on('plugin_registered', (manifest) => {
      this.scheduler.registerPluginTasks(workspaceId, bridge, manifest);
      void this.registerProposalSources(workspaceId, manifest).catch(async (error) => {
        await this.reportCoreError(error, {
          kind: 'source',
          workspaceId,
          fields: {
            operation: 'proposal_source_registration',
            plugin: manifest.name,
          },
        });
      });
    });
    this.pluginHostsById.set(workspaceId, bridge);
    this.activatingWorkspaceIds.add(workspaceId);
    const openStartedAt = Date.now();
    try {
      await this.ensureWorkspaceRuntimeServices(workspaceId);
      // ProposalStore activation and both source barriers are durable before
      // public run/source admission observes the workspace as open.
      this.openedWorkspaceIds.add(workspaceId);
      this.activatingWorkspaceIds.delete(workspaceId);
      await this.sessions.recoverSubagentDeletions(workspaceId);
      // Restore sweep: a session whose `active_turn` sentinel
      // survived on disk means a prior daemon died mid-turn — mark it interrupted
      // so the reconnecting frontend shows the gap. Interactive-session recovery
      // is independent of the plugin host, so it
      // overlaps the slower fork+load. Sub-agent recovery now validates frozen
      // tool manifests against the complete builtin/plugin/MCP registry and
      // may immediately start an autoflush continuation, so it runs only after
      // bridge.start() has populated the complete tool, skill, and hook registry.
      const interruptedSweepStartedAt = Date.now();
      const bridgeStartedAt = Date.now();
      await Promise.all([
        this.sweepInterruptedTurns(workspaceId).finally(() =>
          this.logStartupTiming(
            'startup.workspace_interrupted_sweep_completed',
            interruptedSweepStartedAt,
            workspaceId,
          ),
        ),
        bridge.start().finally(() =>
          this.logStartupTiming(
            'startup.workspace_plugin_host_started',
            bridgeStartedAt,
            workspaceId,
          ),
        ),
      ]);
      const subagentSweepStartedAt = Date.now();
      await this.subagents.sweepWorkspace(workspaceId);
      await this.logStartupTiming(
        'startup.workspace_subagent_sweep_completed',
        subagentSweepStartedAt,
        workspaceId,
      );
      await this.workspaces.setActivePlugins(
        workspaceId,
        bridge.registry.list().map((manifest) => manifest.name),
      );
      await this.logStartupTiming(
        'startup.workspace_open_completed',
        openStartedAt,
        workspaceId,
      );
    } catch (err) {
      this.scheduler.unregisterPluginTasks(workspaceId);
      // `setActivePlugins()` runs after bridge.start(), so this catch can own a
      // fully live child even when the metadata write is what failed. Shut down
      // the local bridge before removing the only map entry through which the
      // generic runtime cleanup can reach it.
      await bridge.shutdown().catch(() => {
        /* best-effort */
      });
      this.pluginHostsById.delete(workspaceId);
      this.activatingWorkspaceIds.delete(workspaceId);
      this.openedWorkspaceIds.delete(workspaceId);
      await this.closeWorkspaceRuntimeNoLock(workspaceId);
      throw err;
    }
  }

  private async sweepInterruptedTurns(workspaceId: string): Promise<void> {
    try {
      const marked = await this.sessions.markInterruptedTurns(
        workspaceId,
        this.runs.persistence,
        this.proposalStoresById.get(workspaceId)?.getActivation().activation_id ?? null,
      );
      this.scheduleSessionProposalDrain(workspaceId);
      if (marked.length > 0) {
        const log = await this.loggerFor(workspaceId);
        await log.write({
          level: 'warn',
          source: 'harness',
          event: 'session.interrupted_swept',
          message: `marked ${marked.length} session(s) interrupted by a prior daemon restart`,
          fields: { workspace_id: workspaceId, session_ids: marked },
        });
      }
    } catch {
      /* best-effort — sweep failure must not block workspace open */
    }
  }

  private async ensureWorkspaceRuntimeServices(workspaceId: string): Promise<void> {
    await this.loggerFor(workspaceId);
    // Open ACI first so a brand-new Proposal store can record an exact
    // activation watermark. Rows at or below this sequence predate the
    // activation and are acknowledged without being promoted to Evidence.
    const aci = this.aciFor(workspaceId);
    try {
      await this.ensureProposalRuntime(workspaceId, aci.proposalOutboxHighWatermark());
      this.scheduleAciProposalDrain(workspaceId);
      this.scheduleSessionProposalDrain(workspaceId);
    } catch (error) {
      // Fail-closed is scoped to Proposal. A corrupt/unknown store
      // disables its adapters and endpoints while the rest of the workspace
      // (sessions, ACI, summary, steering) remains usable.
      await this.reportCoreError(error, {
        kind: 'source',
        workspaceId,
        fields: { operation: 'proposal_store_open' },
      });
    }
    await this.permissionManagerFor(workspaceId);
    this.mcpFor(workspaceId);
    this.inboxFor(workspaceId);
  }

  async closeWorkspace(workspaceId: string): Promise<void> {
    return this.runWorkspaceOp(workspaceId, () =>
      this.closeWorkspaceRuntimeNoLock(workspaceId),
    );
  }

  /**
   * Drain and close a workspace while retaining its admission/activation fence
   * until the registry forget commits. This prevents a concurrent pin from
   * reopening the runtime between teardown and durable registry deletion.
 */
  async closeWorkspaceForDelete(workspaceId: string): Promise<void> {
    this.deletingWorkspaceIds.add(workspaceId);
    try {
      await this.closeWorkspace(workspaceId);
    } catch (error) {
      this.deletingWorkspaceIds.delete(workspaceId);
      if (error instanceof WorkspaceClosingError) {
        // A timed-out drain remains in the ordinary stopping state and retains
        // its existing retry fence. The registry entry is still present, so a
        // later successful close may be followed by another delete attempt.
      } else {
        const generation = this.closingWorkspaceIds.get(workspaceId);
        if (generation !== undefined && !this.openedWorkspaceIds.has(workspaceId)) {
          this.closingWorkspaceIds.delete(workspaceId);
          this.closingWorkspaceStuckRunIds.delete(workspaceId);
          this.runs.markWorkspaceClosed(workspaceId, generation);
        }
      }
      throw error;
    }
  }

  /** Release the retained delete fence after the registry entry is gone. */
  completeWorkspaceDelete(workspaceId: string): void {
    this.deletingWorkspaceIds.delete(workspaceId);
    const generation = this.closingWorkspaceIds.get(workspaceId);
    if (generation === undefined) return;
    this.closingWorkspaceIds.delete(workspaceId);
    this.closingWorkspaceStuckRunIds.delete(workspaceId);
    this.runs.markWorkspaceClosed(workspaceId, generation);
  }

  private async closeWorkspaceRuntimeNoLock(workspaceId: string): Promise<void> {
    let generation = this.closingWorkspaceIds.get(workspaceId);
    if (generation === undefined) {
      generation = this.runs.closeWorkspaceAdmission(workspaceId);
      this.closingWorkspaceIds.set(workspaceId, generation);
    }
    const deadline =
      Date.now() +
      (envPositiveInt('A5_RUN_DEACTIVATE_GRACE_MS') ??
        DEFAULT_RUN_DEACTIVATE_GRACE_MS);
    const outcome = await this.runs.cancelWorkspaceAndWait(workspaceId, {
      deadline,
      reason: 'workspace_deactivated',
    });
    if (!outcome.ok) {
      const stuckRunIds = outcome.stuck
        .filter((target) => target.kind === 'run')
        .map((target) => target.run_id);
      this.closingWorkspaceStuckRunIds.set(workspaceId, stuckRunIds);
      const retryMs =
        envPositiveInt('A5_RUN_DRAIN_RETRY_MS') ??
        DEFAULT_RUN_DRAIN_RETRY_MS;
      setTimeout(() => {
        if (this.closingWorkspaceIds.get(workspaceId) !== generation) return;
        void this.closeWorkspace(workspaceId).catch(() => {
          /* the next retry is scheduled by the attempted close */
        });
      }, retryMs).unref();
      throw new WorkspaceClosingError(workspaceId, stuckRunIds);
    }
    if (this.closingWorkspaceIds.get(workspaceId) !== generation) return;
    try {
      await this.pluginHostsById.get(workspaceId)?.shutdown().catch(() => {
        /* best-effort */
      });

      await this.permissionManagerById.get(workspaceId)?.close().catch(() => {
        /* best-effort */
      });
      await this.mcpById.get(workspaceId)?.close().catch(() => {
        /* best-effort */
      });
      await this.proposalRuntimeLoadsById.get(workspaceId)?.catch(() => {});
      await this.aciProposalDrainById.get(workspaceId)?.catch(() => {});
      await this.sessionProposalDrainById.get(workspaceId)?.catch(() => {});
      await this.contentDigestActivityById.get(workspaceId)?.close();
      this.aciById.get(workspaceId)?.close();
      this.inboxById.get(workspaceId)?.close();
      this.proposalEnginesById.get(workspaceId)?.close();
      const proposalStore = this.proposalStoresById.get(workspaceId);
      await this.withProposalOpen(workspaceId, async () => {
        await proposalStore?.shutdown();
        this.proposalStoresById.delete(workspaceId);
      });

      const log = this.logsById.get(workspaceId) as
        | (LogWriter & { close?: () => Promise<void> | void })
        | undefined;
      await Promise.resolve(log?.close?.()).catch(() => {
        /* best-effort */
      });
    } finally {
      this.subagents.closeWorkspace(workspaceId);
      this.openedWorkspaceIds.delete(workspaceId);
      this.activatingWorkspaceIds.delete(workspaceId);
      if (this.closingWorkspaceIds.get(workspaceId) === generation) {
        this.closingWorkspaceStuckRunIds.delete(workspaceId);
        if (!this.deletingWorkspaceIds.has(workspaceId)) {
          this.closingWorkspaceIds.delete(workspaceId);
          this.runs.markWorkspaceClosed(workspaceId, generation);
        }
      }
      this.pluginHostsById.delete(workspaceId);
      this.permissionManagerById.delete(workspaceId);
      this.logsById.delete(workspaceId);
      this.aciById.delete(workspaceId);
      this.contentDigestActivityById.delete(workspaceId);
      this.mcpById.delete(workspaceId);
      this.inboxById.delete(workspaceId);
      this.proposalEnginesById.delete(workspaceId);
      this.proposalStoresById.delete(workspaceId);
      this.proposalRuntimeLoadsById.delete(workspaceId);
      this.aciProposalDrainById.delete(workspaceId);
      this.sessionProposalDrainById.delete(workspaceId);
    }
  }

  private async withProposalOpen<T>(
    workspaceId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous =
      this.proposalOpenQueues.get(workspaceId) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(operation);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.proposalOpenQueues.set(workspaceId, settled);
    try {
      return await result;
    } finally {
      if (this.proposalOpenQueues.get(workspaceId) === settled)
        this.proposalOpenQueues.delete(workspaceId);
    }
  }

  private async ensureProposalRuntime(
    workspaceId: string,
    aciHighWatermark?: string,
  ): Promise<ProposalEngine> {
    const existing = this.proposalEnginesById.get(workspaceId);
    if (existing) return existing;
    const currentLoad = this.proposalRuntimeLoadsById.get(workspaceId);
    if (currentLoad) return currentLoad;
    const load = this.withProposalOpen(
      workspaceId,
      async (): Promise<ProposalEngine> => {
        const workspaceRoot = this.workspaces.rootById(workspaceId);
        const storeFile = path.join(
          workspaceRoot,
          '.a5',
          'proposals',
          'store.json',
        );
        const fresh = !(await fs
          .stat(storeFile)
          .then((stat) => stat.isFile())
          .catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return false;
            throw error;
          }));
        const activationAciHighWatermark = fresh
          ? (aciHighWatermark ??
            this.aciFor(workspaceId).proposalOutboxHighWatermark())
          : undefined;
        const sessionHighWatermark = fresh
          ? await this.sessions.proposalHighWatermark(workspaceId)
          : undefined;
        const store = await ProposalStore.open({
          reportError: (error, operation) =>
            this.reportError(error, {
              kind: 'source',
              workspaceId,
              fields: { operation },
            }),
          workspaceId,
          workspaceRoot,
          cadence: proposalCadence(this.config),
          ...(activationAciHighWatermark !== undefined
            ? { aciHighWatermark: activationAciHighWatermark }
            : {}),
          ...(sessionHighWatermark !== undefined
            ? { sessionHighWatermark }
            : {}),
        });
        const engine = new ProposalEngine({
          workspaceId,
          store,
          services: this,
        });
        this.proposalStoresById.set(workspaceId, store);
        this.proposalEnginesById.set(workspaceId, engine);
        try {
          await engine.recover();
          return engine;
        } catch (error) {
          engine.close();
          store.close();
          this.proposalStoresById.delete(workspaceId);
          this.proposalEnginesById.delete(workspaceId);
          throw error;
        }
      },
    );
    this.proposalRuntimeLoadsById.set(workspaceId, load);
    try {
      return await load;
    } finally {
      if (this.proposalRuntimeLoadsById.get(workspaceId) === load) {
        this.proposalRuntimeLoadsById.delete(workspaceId);
      }
    }
  }

  async proposalEngineFor(workspaceId: string): Promise<ProposalEngine> {
    this.assertWorkspaceOpen(workspaceId, 'proposalEngineFor');
    const engine = await this.ensureProposalRuntime(workspaceId);
    this.scheduleAciProposalDrain(workspaceId);
    return engine;
  }

  async proposalStoreFor(workspaceId: string): Promise<ProposalStore> {
    return (await this.proposalEngineFor(workspaceId)).store;
  }

  private async registerProposalSources(
    workspaceId: string,
    manifest: import('@a5/sdk').PluginManifest,
  ): Promise<void> {
    const store = await this.proposalStoreFor(workspaceId);
    const declared = new Set<string>();
    for (const source of manifest.proposal_evidence_sources ?? []) {
      declared.add(source.id);
      await store.registerSource({
        publisher: { kind: 'plugin', id: manifest.name },
        sourceId: source.id,
        signalClass: source.signal_class,
        definition: source as unknown as Record<string, unknown>,
      });
    }
    await store.retirePluginSources(manifest.name, declared);
  }

  private assertWorkspaceOpen(workspaceId: string, accessor: string): void {
    if (
      !this.openedWorkspaceIds.has(workspaceId) &&
      !this.activatingWorkspaceIds.has(workspaceId)
    ) {
      throw new Error(`${accessor}: workspace is not open: ${workspaceId}`);
    }
  }

  /** Configured plugin declarations reported by daemon lifecycle telemetry. */
  configuredActivePluginNames(): string[] {
    return this.pluginHostOptions().activePlugins.map((plugin) => plugin.name);
  }

  private pluginHostOptions(): BridgeOptions {
    // Plugin loading defaults ("v0 内置 only"):
    //   - no `plugins` section in config        → load all 4 built-ins
    //   - `plugins: { active: [...] }` provided → use exactly that active set
    //     (use `[]` to opt out entirely)
    //
    // Built-in plugins are resolved to workspace file URLs here so harness does
    // not need package.json dependencies on plugin packages.
    const pluginsCfg = this.config?.plugins;
    const activePlugins = pluginsCfg === undefined
      ? BUILT_IN_PLUGIN_NAMES.map((name) =>
          resolveRuntimePluginSpec(this.runtimeLayout, name))
      : (pluginsCfg.active ?? []).map((name) =>
          resolveRuntimePluginSpec(this.runtimeLayout, name));
    const pluginHost = runtimePluginHostCommand(this.runtimeLayout);
    return {
      activePlugins,
      pluginHostEntry: pluginHost.entry,
    };
  }

  /**
   * Lazy-init the single user-tier store. Every PermissionManager we hand
   * out shares this instance so the XDG file gets one watcher daemon-wide.
 */
  async userPermissionsStore(): Promise<UserPermissionsStore> {
    if (this.userPermissions) return this.userPermissions;
    if (!this.userPermissionsLoad) {
      const store = new UserPermissionsStore();
      // Wire daemon-level audit log so user-tier `permission.grant` events
      // surface in the daemon log (this store is not workspace-scoped).
      store.setLogger(this.daemonLog);
      this.userPermissionsLoad = store.load().then(() => {
        this.userPermissions = store;
        return store;
      });
    }
    return this.userPermissionsLoad;
  }

  /**
   * Lazy-init per-workspace PermissionManager (single instance per workspace).
   * Owns the workspace `permissions.json` and shares the daemon-wide user
   * store. Use this everywhere you previously called `permissionsFor()` —
   * the workspace store is reachable as `manager.workspaceStore` for the
   * handful of legacy call sites that still need it.
 */
  async permissionManagerFor(workspaceId: string): Promise<PermissionManager> {
    this.assertWorkspaceOpen(workspaceId, 'permissionManagerFor');
    const existing = this.permissionManagerById.get(workspaceId);
    if (existing) return existing;
    const workspaceRoot = this.workspaces.rootById(workspaceId);
    const userStore = await this.userPermissionsStore();
    // Workspace-scoped logger — `permission.grant` lines for workspace /
    // session tiers land in `<ws>/.a5/logs/<date>.jsonl`. We pass the real
    // workspace_id so the log file's `defaultWorkspaceId` is correct; the
    // ALS trace context still overrides this on a per-write basis.
    const log = await this.loggerFor(workspaceId);
    const manager = new PermissionManager({ workspaceRoot, userStore, log });
    await manager.initialize();
    this.permissionManagerById.set(workspaceId, manager);
    return manager;
  }

  /**
   * Backwards-compatible accessor — returns the workspace-tier store from
   * the per-workspace PermissionManager. New code should call
   * `permissionManagerFor()` directly so it can also reach the user tier
   * and the cross-tier `query()` waterfall.
   *
   * @deprecated Prefer `permissionManagerFor(workspaceId)`.
 */
  async permissionsFor(workspaceId: string): Promise<PermissionsStore> {
    const manager = await this.permissionManagerFor(workspaceId);
    return manager.workspaceStore;
  }

  /** Source-owned terminal digest results; never opens a dormant workspace. */
  contentDigestActivityFor(workspaceId: string): ContentDigestActivityStore {
    this.assertWorkspaceOpen(workspaceId, 'contentDigestActivityFor');
    let store = this.contentDigestActivityById.get(workspaceId);
    if (!store) {
      store = new ContentDigestActivityStore(this.workspaces.rootById(workspaceId));
      this.contentDigestActivityById.set(workspaceId, store);
    }
    return store;
  }

  /**
   * Lazy-init per-workspace ACI store. The emitter is bound
   * to HookBus so a node mutation surfaces as a `workspace.aci_node.*` hook
   * chain for Diff Engine and friends.
 */
  aciFor(workspaceId: string): AciStore {
    this.assertWorkspaceOpen(workspaceId, 'aciFor');
    const existing = this.aciById.get(workspaceId);
    if (existing) return existing;
    const workspaceRoot = this.workspaces.rootById(workspaceId);
    const store = new AciStore(workspaceRoot, workspaceId, {
      emit: async (event, payload) => {
        // Defensive: if init order ever leaves us without a hookBus when a
        // source event arrives, we silently drop rather than throwing into
        // the IPC handler (which would surface as `emit_source_event.failed`).
        if (!this.hookBus) return;
        // We `fire` and discard the result — workspace events do not feed
        // back into the current call site; their HookResult would only matter
        // to plugins that observe them (Diff Engine).
        await this.hookBus
          .fire(event, payload as never)
          .catch(() => { /* observer chain failures are non-fatal */ });
      },
      log: (level, event, fields) => {
        void this.pickLog(workspaceId).then((logger) =>
          logger.write({
            level,
            source: 'aci',
            event,
            ...(fields ? { fields } : {}),
          }),
        ).catch(() => { /* best-effort */ });
      },
      proposalDeliveryAvailable: () => this.scheduleAciProposalDrain(workspaceId),
    });
    this.aciById.set(workspaceId, store);
    this.scheduleAciProposalDrain(workspaceId);
    return store;
  }

  private scheduleAciProposalDrain(workspaceId: string): void {
    const previous = this.aciProposalDrainById.get(workspaceId) ?? Promise.resolve();
    let next!: Promise<void>;
    next = previous
      .catch(() => {})
      .then(async () => {
        const aci = this.aciById.get(workspaceId);
        const proposal = this.proposalStoresById.get(workspaceId);
        if (!aci || !proposal) return;
        while (true) {
          const deliveries = aci.pendingProposalDeliveries();
          if (deliveries.length === 0) return;
          for (const delivery of deliveries) {
            const applied = await proposal.applyAciDelivery(delivery.delivery_sequence, {
              node_id: delivery.node_id,
              before_exists: delivery.before_exists,
              ...(delivery.before_revision
                ? { before_revision: delivery.before_revision }
                : {}),
              after_exists: delivery.after_exists,
              ...(delivery.after_revision
                ? { after_revision: delivery.after_revision }
                : {}),
            });
            if (applied.status === 'gap_recovered') {
              await this.reportCoreError(
                new Error(
                  `ACI Proposal delivery gap recovered: expected ${applied.expected_sequence}, got ${applied.received_sequence}`,
                ),
                {
                  kind: 'source',
                  workspaceId,
                  fields: {
                    operation: 'proposal_aci_delivery_gap_recovery',
                    expected_sequence: applied.expected_sequence,
                    received_sequence: applied.received_sequence,
                  },
                },
              );
            }
            if (applied.status === 'source_reset_recovered') {
              await this.reportCoreError(
                new Error(
                  `ACI Proposal source reset recovered: previous ${applied.previous_sequence}, got ${applied.received_sequence}`,
                ),
                {
                  kind: 'source',
                  workspaceId,
                  fields: {
                    operation: 'proposal_aci_delivery_source_reset_recovery',
                    previous_sequence: applied.previous_sequence,
                    received_sequence: applied.received_sequence,
                    source_generation: applied.source_generation,
                  },
                },
              );
            }
            aci.acknowledgeProposalDelivery(delivery.delivery_sequence);
          }
        }
      })
      .catch(async (error) => {
        await this.reportCoreError(error, {
          kind: 'source',
          workspaceId,
          fields: { operation: 'proposal_aci_delivery' },
        });
      })
      .finally(() => {
        if (this.aciProposalDrainById.get(workspaceId) === next) {
          this.aciProposalDrainById.delete(workspaceId);
        }
      });
    this.aciProposalDrainById.set(workspaceId, next);
  }

  private scheduleSessionProposalDrain(workspaceId: string): void {
    const previous = this.sessionProposalDrainById.get(workspaceId) ?? Promise.resolve();
    let next!: Promise<void>;
    next = previous
      .catch(() => {})
      .then(async () => {
        const proposal = this.proposalStoresById.get(workspaceId);
        if (!proposal) return;
        const activationId = proposal.getActivation().activation_id;
        const metas = await this.sessions.list(workspaceId, 'interactive');
        for (const meta of metas) {
          const session = await this.sessions.load(workspaceId, 'interactive', meta.id);
          await drainSessionProposalDeliveries({
            persistence: this.runs.persistence,
            store: proposal,
            session,
            activationId,
          });
        }
      })
      .catch(async (error) => {
        await this.reportCoreError(error, {
          kind: 'source',
          workspaceId,
          fields: { operation: 'proposal_session_recovery_drain' },
        });
      })
      .finally(() => {
        if (this.sessionProposalDrainById.get(workspaceId) === next) {
          this.sessionProposalDrainById.delete(workspaceId);
        }
      });
    this.sessionProposalDrainById.set(workspaceId, next);
  }

  private scheduleSessionProposalDelivery(
    workspaceId: string,
    sessionId: string,
    requestNonce: string,
  ): void {
    const previous =
      this.sessionProposalDrainById.get(workspaceId) ?? Promise.resolve();
    let next!: Promise<void>;
    next = previous
      .catch(() => {})
      .then(async () => {
        const proposal = this.proposalStoresById.get(workspaceId);
        if (!proposal) return;
        const session = await this.sessions.load(
          workspaceId,
          'interactive',
          sessionId,
        );
        await drainSessionProposalDelivery({
          persistence: this.runs.persistence,
          store: proposal,
          session,
          activationId: proposal.getActivation().activation_id,
          requestNonce,
        });
      })
      .catch(async (error) => {
        await this.reportCoreError(error, {
          kind: 'source',
          workspaceId,
          sessionId,
          fields: { operation: 'proposal_session_delivery' },
        });
      })
      .finally(() => {
        if (this.sessionProposalDrainById.get(workspaceId) === next) {
          this.sessionProposalDrainById.delete(workspaceId);
        }
      });
    this.sessionProposalDrainById.set(workspaceId, next);
  }

  private async drainSessionProposalDeliveriesBeforeDelete(
    workspaceId: string,
    type: 'interactive' | 'autonomous',
    sessionId: string,
  ): Promise<void> {
    if (type !== 'interactive') return;
    // A completion hint may already be draining the same receipts. Let that
    // writer finish before the fail-closed delete pass so no late ack can
    // recreate files after the session directory is moved.
    await this.sessionProposalDrainById.get(workspaceId)?.catch(() => undefined);
    const proposal = await this.proposalStoreFor(workspaceId);
    let activationId: string;
    try {
      activationId = proposal.getActivation().activation_id;
    } catch (error) {
      await this.reportCoreError(error, {
        kind: 'source',
        workspaceId,
        sessionId,
        fields: { operation: 'proposal_session_delete_drain_degraded' },
      });
      return;
    }
    const session = await this.sessions.load(workspaceId, type, sessionId);
    await drainSessionProposalDeliveries({
      persistence: this.runs.persistence,
      store: proposal,
      session,
      activationId,
    });
  }

  /**
   * Route a write to the right LogWriter. If a workspaceId is supplied and
   * we can produce a workspace logger, use it; otherwise fall back to
   * `daemonLog`. Returns the LogWriter so the caller can `await.write(...)`.
   *
   * Use this from any in-process site that has a session / workspace context;
   * previously every call site hardcoded `services.daemonLog`, which left
   * `<ws>/.a5/logs/` permanently empty.
 */
  async pickLog(workspaceId?: string): Promise<LogWriter> {
    if (!workspaceId) return this.daemonLog;
    return this.loggerFor(workspaceId);
  }

  /** Lazy-init per-workspace LogWriter (single instance per workspace). */
  async loggerFor(workspaceId: string): Promise<LogWriter> {
    this.assertWorkspaceOpen(workspaceId, 'loggerFor');
    const existing = this.logsById.get(workspaceId);
    if (existing) return existing;
    const workspaceRoot = this.workspaces.rootById(workspaceId);
    const writer = new LogWriter(path.join(workspaceDir(workspaceRoot), 'logs'), {
      defaultWorkspaceId: workspaceId,
      mirrorToStderr: process.stderr.isTTY === true,
      stderrMinLevel: stderrLogLevel('warn'),
    });
    await writer.ensureDir();
    await writer.rotateOldFiles();
    this.logsById.set(workspaceId, writer);
    return writer;
  }

  /** Compatibility watcher for unexpected post-cutover legacy Inbox files. */
  inboxFor(workspaceId: string): InboxWatcher {
    this.assertWorkspaceOpen(workspaceId, 'inboxFor');
    const existing = this.inboxById.get(workspaceId);
    if (existing) return existing;
    const workspaceRoot = this.workspaces.rootById(workspaceId);
    const watcher = new InboxWatcher(workspaceRoot, workspaceId);
    watcher.on('created', () => {
      // The event is an invalidation only. The normalized body is always
      // pulled through ProposalStore's legacy overlay.
      this.proposalStoresById.get(workspaceId)?.notifyLegacyChanged();
    });
    this.inboxById.set(workspaceId, watcher);
    // Start lazily — failures are non-fatal so we swallow.
    void watcher.start().catch(async (err) => {
      await this.daemonLog
        .write({
          level: 'warn',
          source: 'harness',
          event: 'inbox.watch_failed',
          message: (err as Error).message,
          fields: { workspace_id: workspaceId },
        })
        .catch(() => { /* best-effort */ });
    });
    return watcher;
  }

  /**
   * Lazy MCP runtime manager per workspace. Returns `null` when no workspace id is
   * given (engine.ts threads in the empty-string when there's no current
   * workspace — defensive). A non-empty id that doesn't resolve in the
   * cache is a real error: we let `WorkspaceManager.rootById` raise
   * `WorkspaceNotFoundError` so the caller fails fast rather than silently
   * swallowing the typo / stale id (mirrors `aciFor` / `inboxFor` /
   * `loggerFor` / `permissionManagerFor`).
 */
  mcpFor(workspaceId: string): WorkspaceMcpRuntime | null {
    if (!workspaceId) return null;
    this.assertWorkspaceOpen(workspaceId, 'mcpFor');
    const existing = this.mcpById.get(workspaceId);
    if (existing) return existing;
    const workspaceRoot = this.workspaces.rootById(workspaceId);
    const runtime = new WorkspaceMcpRuntime({
      workspaceRoot,
      agentVersion: this.agentVersion,
      logger: this.mcpLogger(workspaceId),
    });
    this.mcpById.set(workspaceId, runtime);
    return runtime;
  }

  /**
   * Resolve tool metadata without activating a dormant workspace. Open
   * workspaces reuse their lifecycle-owned runtime; dormant workspaces get an
   * ephemeral runtime that is always closed after the registry snapshot.
 */
  async withMcpForToolManifest<T>(
    workspaceId: string,
    resolve: (runtime: WorkspaceMcpRuntime | null) => Promise<T>,
  ): Promise<T> {
    if (!workspaceId) return resolve(null);
    if (this.openedWorkspaceIds.has(workspaceId)) {
      return resolve(this.mcpFor(workspaceId));
    }
    const workspaceRoot = this.workspaces.rootById(workspaceId);
    const runtime = new WorkspaceMcpRuntime({
      workspaceRoot,
      agentVersion: this.agentVersion,
      logger: this.mcpLogger(workspaceId),
    });
    try {
      return await resolve(runtime);
    } finally {
      await runtime.close().catch((error) =>
        logErrorBestEffort(this.daemonLog, {
          kind: 'ipc',
          workspaceId,
          fields: { phase: 'ephemeral_mcp_runtime_close' },
        }, error),
      );
    }
  }

  private mcpLogger(workspaceId: string): McpRuntimeLogger {
    const writer = this.logsById.get(workspaceId) ?? this.daemonLog;
    const write = (
      level: 'debug' | 'info' | 'warn' | 'error',
      message: string,
      error?: unknown,
    ): void => {
      if (error !== undefined) {
        void logErrorBestEffort(
          writer,
          {
            kind: 'source',
            workspaceId,
            fields: { operation: 'mcp_runtime', message },
          },
          error,
        );
        return;
      }
      void writer.write({
        level,
        source: 'harness',
        source_detail: 'mcp',
        event: 'mcp.runtime',
        message,
        fields: { workspace_id: workspaceId },
      }).catch(() => undefined);
    };
    return {
      debug: (message) => write('debug', message),
      info: (message) => write('info', message),
      warn: (message) => write('warn', message),
      error: (message, error) => write('error', message, error),
    };
  }

  /** Release file watchers / handles on daemon shutdown. */
  stopAccepting(): void {
    this.startupRestoreCancelled = true;
    this.restoringWorkspaceIds.clear();
    this.scheduler?.stopAccepting();
    this.autonomousScheduler.stopAccepting();
    this.agentExecutions.stopAccepting();
    this.runs.closeGlobalAdmissionGate();
  }

  async shutdown(
    opts: { deadline?: number; skipRunDrain?: boolean } = {},
  ): Promise<void> {
    const deadline = opts.deadline ?? Date.now() + 15_000;
    // Stop config watcher before closing runtime resources.
    if (this.configWatchCleanup) {
      this.configWatchCleanup();
      this.configWatchCleanup = null;
    }
    this.stopAccepting();
    if (!opts.skipRunDrain) {
      await this.runs.shutdown({ deadline });
    }
    const desiredActiveRestore = this.desiredActiveRestore;
    if (desiredActiveRestore) {
      // Startup restore runs outside process readiness. Drain the sampled
      // promise before taking the workspace cleanup snapshot, while sharing
      // the daemon's one hard deadline. The post-pin cancellation fence in
      // restoreDesiredActiveSet() self-closes work that outlives this wait.
      await settlesWithin(
        desiredActiveRestore,
        Math.max(0, deadline - Date.now()),
      );
    }
    await this.scheduler?.shutdown();
    const workspaceIds = new Set([
      ...this.openedWorkspaceIds,
      ...this.activatingWorkspaceIds,
      ...this.workspaces.userActiveIdsSnapshot(),
    ]);
    await Promise.allSettled(
      [...workspaceIds].map((id) => this.closeWorkspace(id)),
    );
    // Daemon shutdown preserves registry.active_ids; only user unpin removes
    // desired activation. closeWorkspace() above owns per-workspace runtime
    // cleanup, so only daemon-wide resources remain here.
    if (this.userPermissions) {
      await this.userPermissions.close().catch(() => {
        /* best-effort */
      });
      this.userPermissions = null;
      this.userPermissionsLoad = null;
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
