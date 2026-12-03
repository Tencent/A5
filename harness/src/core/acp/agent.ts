// A5 Agent implementation.
//
// Phase 2 surface:
//   ACP standard:
//     initialize       — capability advert (Phase 1)
//     newSession       — auto-mount cwd + create interactive session
//     loadSession      — re-open an existing session by id; returns history
//                        in _meta.history for the GUI to display
//     authenticate     — full-runtime compatibility method
//     cancel           — cancel a daemon-owned run by session id
//     prompt           — methodNotFound (Phase 4)
//
//   A5 extensions via extMethod:
//     _a5/workspace/list, /mount, /create, /switch
//     _a5/session/list, /delete, /post_steering, /list_archived, /restore
//     _a5/session/permission_gear
//     _a5/activity/list, /command
//     _a5/permissions/list, /update
//     _a5/skill/list
//     _a5/aci/browse, /resolve, /update
//     _a5/proposals/list, /act, /get
//     _a5/inbox/list, /act
//     _a5/memory/browse, /update
//     _a5/scheduler/run, /status
//     _a5/bootstrap/status
//     _a5/config/get, /update, /validate_and_commit
//
//   Notifications (server → client):
//     _a5/inbox/notification    — proposal arrival (Phase 11.1)
//     _a5/aci/notification      — context/semantic node mutation (Phase 11.x)
//     _a5/mcp/oauth_required    — OAuth handoff (Phase 9.6)
//     _a5/mcp/oauth_status      — OAuth completion (Phase 9.6)

import {
  RequestError,
  PROTOCOL_VERSION,
  type AgentSideConnection,
  type Agent,
} from '@agentclientprotocol/sdk';
import { FILE_CHANGES_ANNOTATION, parseFileChanges, type FileChange } from '@a5/sdk';
import type * as schema from '@agentclientprotocol/sdk';
import type { HarnessServices } from '../services.js';
import type { PluginHostBridge } from '../plugin-host/bridge.js';
import type { ConversationLine, UserInputSnapshot } from '../session/types.js';
import {
  SessionNotFoundError,
  type Session,
} from '../session/index.js';
import * as onboardingHandlers from './handlers/onboarding.js';
import * as workspaceHandlers from './handlers/workspace.js';
import * as sessionHandlers from './handlers/session.js';
import * as permissionHandlers from './handlers/permissions.js';
import * as skillHandlers from './handlers/skills.js';
import * as aciHandlers from './handlers/aci.js';
import * as proposalsHandlers from './handlers/proposals.js';
import * as metaHandlers from './handlers/meta.js';
import * as memoryHandlers from './handlers/memory.js';
import * as schedulerHandlers from './handlers/scheduler.js';
import * as wikiHandlers from './handlers/wiki.js';
import * as scheduledTaskHandlers from './handlers/scheduled-task.js';
import * as configHandlers from './handlers/config.js';
import * as runHandlers from './handlers/run.js';
import * as subagentHandlers from './handlers/subagent.js';
import * as rewriteHandlers from './handlers/rewrite.js';
import * as fileUndoHandlers from './handlers/file-undo.js';
import * as permissionGearHandlers from './handlers/permission-gear.js';
import * as activityHandlers from './handlers/activity.js';
import { toA5RequestError } from './errors.js';
import {
  collectSkillsForWorkspace,
  runTurn,
  type RunTurnInput,
} from '../../react/engine.js';
import {
  computeContextUsageFromLines,
  contextUsageForTokens,
  lineToLLMMessage,
  logTokenCountFallback,
  resolveRequestInputTokens,
} from '../../react/context/usage.js';
import {
  resolveContextBudget,
  resolveContextBudgetTokens,
  resolveMaxTokens,
} from '../daemon/config.js';
import { ContextManager } from '../../react/context/manager.js';
import {
  compactNow,
  preserveCompactedTailMetadata,
  summarizeInline,
} from '../../react/context/pipeline.js';
import { aggregateTools, toAnthropicTools } from '../../react/tools/registry.js';
import {
  makeAnthropicClient,
  resolveInteractiveTokenCountTimeoutMs,
} from '../../react/llm/anthropic-client.js';
import {
  logError,
  runGuarded,
} from '../../react/error/guarded.js';
import type { OAuthEvent } from '../../mcp/oauth.js';
import {
  REQUEST_USER_INPUT_TOOL_NAME,
  summarizeRequestUserInputResult,
} from '../../react/user-input.js';
import {
  scheduledTaskSeedDisplayText,
  subagentTaskDisplayText,
} from '../../prompts.js';
import { prefixedId } from '../../shared/ids.js';
import {
  loadSkillByName,
  MAX_SKILL_INJECTION_CHARS,
  renderSkillInjectionMessage,
} from '../../react/skill-loader.js';
import { loadFileUndoSummary } from '../../react/tools/builtin/file-undo.js';
import {
  isA5Error,
  isContextNode,
  type A5ErrorCode,
  type A5ErrorSource,
  type LLMMessage,
  type WorkspaceAciNodeCreatedPayload,
  type WorkspaceAciNodeChangedPayload,
  type WorkspaceAciNodeDeletedPayload,
  type WorkspaceAciNodeMovedPayload,
} from '@a5/sdk';
import type { WorkspaceWikiNotification } from '@a5/sdk/ipc';
import {
  RunAdmissionError,
} from '../run/registry.js';
import type {
  ConnectionRef,
  RunContext,
} from '../run/types.js';
import {
  scheduleDaemonAutoFlush,
  suppressCompletionEventsOrReport,
} from '../continuation/auto-flush.js';

const AGENT_NAME = 'a5-harness';

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export class A5Agent implements Agent {
  /** Controllers owned by detached load-time work such as token counting. */
  private readonly pendingControllers = new Map<AbortController, string>();
  private readonly disposers: Array<() => void> = [];
  private disposed = false;
  private initialized = false;
  // Compacting session ids live on `services.compacting` (shared daemon-wide) so
  // BOTH this agent's manual `/compact` handler AND the per-turn engine (during
  // its inline summary call) can flip the guard — see HarnessServices.compacting.
  /** Per-workspace MCP runtime we've already attached OAuth listeners to. */
  private readonly mcpRuntimesWired = new Set<string>();
  /** Per-workspace inbox we've already subscribed to. */
  private readonly inboxWired = new Set<string>();
  /** Live per-workspace Wiki bridge subscriptions for this ACP client. */
  private readonly wikiWired = new Map<string, {
    bridge: PluginHostBridge;
    listener: (notification: WorkspaceWikiNotification) => void;
  }>();
  /** Abortable read-only Wiki RPCs owned by this ACP connection. */
  private readonly wikiRequests = new Map<string, AbortController>();
  /**
   * Whether we've registered ACI hookBus system hooks yet. The HookBus is
   * daemon-wide and its events carry `workspace_id`, so a single registration
   * per agent covers all workspaces (the GUI filters by active workspace).
 */
  private aciWired = false;
  private scheduledTaskEventsWired = false;
  private activityEventsWired = false;
  private readonly connectionRef: ConnectionRef;
  constructor(
    private readonly conn: AgentSideConnection,
    private readonly services: HarnessServices,
    connectionRef?: ConnectionRef,
  ) {
    this.connectionRef =
      connectionRef ??
      {
        connection_id: prefixedId('conn'),
        connection: conn,
        close: () => undefined,
        capabilities: {
          a5_run_subscriber: false,
          elicitation_form: false,
        },
      };
    this.services.runs.registerConnection(this.connectionRef);
    this.wireConnectionEvents();
  }

  private wireConnectionEvents(): void {
    this.wireScheduledTaskEvents();
    this.wireSubagentEvents();
    this.wireConfigEvents();
    this.wireActivityEvents();
  }

  private wireSubagentEvents(): void {
    if (
      typeof this.services.on !== 'function' ||
      typeof this.services.off !== 'function'
    ) {
      return;
    }
    const onChanged = (payload: Record<string, unknown>): void => {
      void this.conn
        .extNotification('_a5/subagent/changed', payload)
        .catch(() => undefined);
      void this.conn
        .extNotification('_a5/activity/changed', {
          workspace_id:
            payload['workspace_id'] ?? payload['execution_workspace_id'],
          authority: 'rfc0039',
          source_id: payload['run_id'],
        })
        .catch(() => undefined);
    };
    this.services.on('subagent.changed', onChanged);
    this.disposers.push(() => this.services.off('subagent.changed', onChanged));
  }

  private wireConfigEvents(): void {
    if (
      this.disposed ||
      typeof this.services.on !== 'function' ||
      typeof this.services.off !== 'function'
    ) {
      return;
    }

    const onConfigReloaded = (payload: Record<string, unknown>): void => {
      void this.conn
        .extNotification('_a5/config/reloaded', payload)
        .catch(() => undefined);
    };

    this.services.on('config.reloaded', onConfigReloaded);
    this.disposers.push(() => {
      this.services.off('config.reloaded', onConfigReloaded);
    });
  }

  private wireScheduledTaskEvents(): void {
    const scheduler = this.services.scheduler;
    if (
      this.disposed ||
      this.scheduledTaskEventsWired ||
      !scheduler ||
      typeof scheduler.on !== 'function' ||
      typeof scheduler.off !== 'function'
    ) {
      return;
    }
    this.scheduledTaskEventsWired = true;
    const onScheduledTaskChanged = (
      payload: Record<string, unknown>,
    ): void => {
      void this.conn
        .extNotification('_a5/scheduled_task/changed', payload)
        .catch(() => undefined);
      void this.conn
        .extNotification('_a5/activity/changed', {
          workspace_id:
            payload['workspace_id'] ?? payload['execution_workspace_id'],
          authority: 'rfc0037',
          source_id: payload['task_id'],
        })
        .catch(() => undefined);
    };
    const onScheduledTaskRunChanged = (
      payload: Record<string, unknown>,
    ): void => {
      void this.conn
        .extNotification('_a5/scheduled_task/run_changed', payload)
        .catch(() => undefined);
      void this.conn
        .extNotification('_a5/activity/changed', {
          workspace_id:
            payload['workspace_id'] ?? payload['execution_workspace_id'],
          authority: 'rfc0037',
          source_id: payload['run_id'],
        })
        .catch(() => undefined);
    };
    const onActivityChanged = (
      payload: Record<string, unknown>,
    ): void => {
      void this.conn
        .extNotification('_a5/activity/changed', payload)
        .catch(() => undefined);
    };
    scheduler.on(
      'scheduled_task.changed',
      onScheduledTaskChanged,
    );
    scheduler.on(
      'scheduled_task.run_changed',
      onScheduledTaskRunChanged,
    );
    scheduler.on('activity.changed', onActivityChanged);
    this.disposers.push(() => {
      scheduler.off(
        'scheduled_task.changed',
        onScheduledTaskChanged,
      );
      scheduler.off(
        'scheduled_task.run_changed',
        onScheduledTaskRunChanged,
      );
      scheduler.off('activity.changed', onActivityChanged);
    });
  }

  private wireActivityEvents(): void {
    if (
      this.disposed ||
      this.activityEventsWired ||
      typeof this.services.on !== 'function' ||
      typeof this.services.off !== 'function'
    ) {
      return;
    }
    this.activityEventsWired = true;
    const onChanged = (payload: Record<string, unknown>): void => {
      void this.conn
        .extNotification('_a5/activity/changed', payload)
        .catch(() => undefined);
    };
    this.services.on('activity.changed', onChanged);
    this.disposers.push(() => {
      this.services.off('activity.changed', onChanged);
    });
  }

  /**
   * Release every daemon-wide subscription owned by this ACP connection.
   * Idempotent because both the socket and the ACP stream can report closure.
 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.initialized = false;
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose();
      } catch (err) {
        void this.services
          .pickLog()
          .then((logger) =>
            logError(
              logger,
              {
                kind: 'ipc',
                fields: { phase: 'connection_teardown' },
              },
              err,
            ),
          )
          .catch(() => {
            /* teardown logging is also best-effort */
          });
      }
    }
    for (const controller of this.wikiRequests.values()) controller.abort();
    this.wikiRequests.clear();
    for (const controller of this.pendingControllers.keys()) controller.abort();
    this.pendingControllers.clear();
    for (const workspaceId of [...this.wikiWired.keys()]) this.unwireWikiBridge(workspaceId);
    this.services.runs.detachConnection(this.connectionRef.connection_id);
  }

  async initialize(
    params: schema.InitializeRequest,
  ): Promise<schema.InitializeResponse> {
    this.initialized = true;
    const clientA5 = asRecord(
      asRecord(params.clientCapabilities?._meta)?.['_a5'],
    );
    this.connectionRef.capabilities = {
      a5_run_subscriber: clientA5?.['run_subscriber'] === true,
      elicitation_form:
        params.clientCapabilities?.elicitation?.form != null,
    };
    this.services.runs.updateConnectionCapabilities(
      this.connectionRef.connection_id,
      this.connectionRef.capabilities,
    );
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: AGENT_NAME, version: this.services.agentVersion },
      agentCapabilities: {
        loadSession: !this.isBootstrapMode(),
        _meta: {
          _a5: {
            detachable_runs: !this.isBootstrapMode(),
            daemon_instance_id: this.services.runs.daemonInstanceId,
            runtime_mode: this.services.runtimeMode,
            config_state: this.services.configReadiness.state,
          },
        },
      },
      authMethods: [],
    };
  }

  async newSession(
    params: schema.NewSessionRequest,
  ): Promise<schema.NewSessionResponse> {
    this.requireFullRuntime('session/new');
    if (!params.cwd) {
      throw RequestError.invalidParams({ field: 'cwd', reason: 'required' });
    }
    // Auto-mount cwd as a workspace (idempotent — `mount` re-uses existing
    // `workspace.json` if present and just refreshes `last_active_at`).
    const ws = await this.services.workspaces.mount(params.cwd, {
      make: 'require_dir',
    });
    await this.services.openWorkspace(ws.id);
    await this.services.scheduler.reconcileScheduledTaskWorkspace(ws.id, true);
    const openedWorkspace = await this.services.workspaces.findById(ws.id) ?? ws;
    this.wireMcpOAuthBridge(ws.id);
    this.wireInboxBridge(ws.id);
    this.wireWikiBridge(ws.id);
    this.wireAciBridge();

    const model = this.services.config?.llm?.model ?? 'unknown';
    const aclSnapshot = await this.services
      .permissionManagerFor(ws.id)
      .then((m) => {
        const f = m.workspaceStore.list();
        return { allow: f.allow, deny: f.deny };
      });

    const session = await this.services.sessions.create({
      workspace_id: ws.id,
      type: 'interactive',
      model,
      bound_plugins_snapshot: openedWorkspace.active_plugins,
      acl_snapshot: aclSnapshot,
    });
    this.services.scheduler.recordInteractiveActivity({
      workspaceId: ws.id,
      occurredAt: session.meta.created_at,
      kind: 'session_spawn',
    });

    const logger = await this.services.pickLog(ws.id);
    await logger.write({
      level: 'info',
      source: 'harness',
      event: 'session.created',
      message: `interactive session ${session.meta.id.slice(0, 8)} on ${ws.name ?? ws.root}`,
      fields: {
        session_id: session.meta.id,
        workspace_id: ws.id,
        type: 'interactive',
        model,
      },
    });

    return { sessionId: session.meta.id };
  }

  async loadSession(
    params: schema.LoadSessionRequest,
  ): Promise<schema.LoadSessionResponse> {
    this.requireFullRuntime('session/load');
    const ws = await this.services.workspaces.mount(params.cwd, {
      make: 'require_dir',
    });
    await this.services.openWorkspace(ws.id);
    await this.services.scheduler.reconcileScheduledTaskWorkspace(ws.id, true);
    const session = await this.services.sessions.loadAny(
      ws.id,
      params.sessionId,
    );
    // Update activity timestamp.
    await session.saveMeta();
    this.wireMcpOAuthBridge(ws.id);
    this.wireInboxBridge(ws.id);
    this.wireWikiBridge(ws.id);
    this.wireAciBridge();

    const readHistory = async () => {
      const {
        version: currentVersion,
        messages: currentLines,
        display: displayLines,
        usageGeneration: generation,
      } = await session.loadHistory();
      const legacyScheduledSeed =
        session.meta.spawner?.kind === 'scheduled_task';
      const legacySubagentSeed =
        session.meta.spawner?.kind === 'subagent';
      const contextBudgetTokens = resolveContextBudgetTokens(
        this.services.config?.llm?.context_budget_tokens,
      );
      const contextSystemPrompt =
        session.meta.system_prompt_snapshot.final_assembled || undefined;
      const persistedUsage =
        session.persistedContextUsageFor(currentLines.length);
      const context_usage = persistedUsage
        ? contextUsageForTokens(
            persistedUsage.used_tokens,
            contextBudgetTokens,
          )
        : computeContextUsageFromLines(
            currentLines,
            contextBudgetTokens,
            {
              legacyScheduledSeed,
              system: contextSystemPrompt,
            },
          );
      if (!persistedUsage) {
        void session
          .persistContextUsage(
            {
              used_tokens: context_usage.used_tokens,
              source: 'estimated',
              conversation_version: currentVersion,
              message_count: currentLines.length,
            },
            { generation },
          )
          .catch(() => {
            /* usage persistence is best-effort */
          });
      }
      this.refreshLoadedSessionContextUsage({
        session,
        workspaceId: ws.id,
        currentVersion,
        currentLines,
        legacyScheduledSeed,
        systemPrompt: contextSystemPrompt,
        contextBudgetTokens,
        ...(persistedUsage
          ? {}
          : { minimumUsedTokens: context_usage.used_tokens }),
        generation,
      });
      const file_undo = await loadFileUndoSummary(session);
      return {
        history: buildHistoryPayload(displayLines, {
          legacyScheduledSeed,
          legacySubagentSeed,
        }),
        context_usage,
        pending_steering: this.services.steeringQueue.peekFor(params.sessionId)
          .filter((item) => item.source === 'user_post_steering')
          .map((item) => ({ id: item.steering_id, text: item.display?.text ?? item.message.content })),
        file_undo,
      };
    };

    let unstable = false;
    let loaded!: Awaited<ReturnType<typeof readHistory>>;
    let after = this.services.runs.sampleRunsForLoad(params.sessionId);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const before = this.services.runs.sampleRunsForLoad(params.sessionId);
      loaded = await readHistory();
      after = this.services.runs.sampleRunsForLoad(params.sessionId);
      if (before.run_set_generation === after.run_set_generation) {
        unstable = false;
        break;
      }
      unstable = attempt === 1;
    }

    const runEntries = after.runs.map((run) => {
      if (
        run.state !== 'completed' &&
        run.state !== 'failed' &&
        run.state !== 'cancelled'
      ) {
        const attached = this.services.runs.attach(this.connectionRef, {
          run_id: run.run_id,
        })[0];
        return {
          run: attached?.run ?? run,
          attachment: attached?.attachment ?? null,
          replay: attached?.replay ?? null,
          needs_terminal_reload: true,
          reload_timing: 'after_terminal',
        };
      }
      return {
        run,
        attachment: null,
        replay: null,
        needs_terminal_reload: unstable,
        reload_timing: unstable ? 'immediate' : null,
      };
    });

    return {
      _meta: {
        ...loaded,
        session_type: session.meta.type,
        conversation_version: session.meta.current_conversation_version,
        conversation_rewrite_undo_available:
          session.meta.conversation_rewrite_backup !== undefined,
        // The client must be able to show the gear as soon as
        // the session opens, and it is in-memory daemon state that a
        // reconnecting client cannot infer. Publishing it here avoids a second
        // round-trip on every session open. Never let this reporting field
        // fail a session load — an absent capability reads as `default`.
        permission_gear: await this.sessionPermissionGear(session, ws.id),
        runs: runEntries,
        run_set_generation: after.run_set_generation,
        needs_terminal_reload: unstable,
      },
    };
  }

  /**
   * Best-effort read of a session's permission gear for
   * `loadSession` reporting. Returns `'default'` rather than throwing: this is
   * a display field, and `loadSession` must not fail because permission state
   * was unavailable.
 */
  private async sessionPermissionGear(
    session: { meta: { id: string; type: string } },
    workspaceId: string,
  ): Promise<string> {
    if (session.meta.type !== 'interactive') return 'default';
    try {
      const manager = await this.services.permissionManagerFor?.(workspaceId);
      return manager?.sessionPermissionGear?.(session.meta.id) ?? 'default';
    } catch {
      return 'default';
    }
  }

  /**
   * Refresh load-time usage without delaying `loadSession`. The Session
   * generation fence owns stale-result rejection.
 */
  private refreshLoadedSessionContextUsage(input: {
    session: Session;
    workspaceId: string;
    currentVersion: number;
    currentLines: ConversationLine[];
    legacyScheduledSeed: boolean;
    systemPrompt?: string;
    contextBudgetTokens: number;
    minimumUsedTokens?: number;
    generation: number;
  }): void {
    const llm = this.services.config?.llm;
    if (!llm || this.disposed) return;

    const controller = new AbortController();
    this.pendingControllers.set(controller, input.session.meta.id);
    void (async () => {
      try {
        const aggregated = await aggregateTools({
          pluginHost: this.services.pluginHostFor(input.workspaceId),
          mcpRuntime: this.services.mcpFor(input.workspaceId),
        });
        if (this.disposed || controller.signal.aborted) return;
        const tools = toAnthropicTools(aggregated.tools);
        const messages = input.currentLines
          .map((line) =>
            lineToLLMMessage(line, {
              legacyScheduledSeed: input.legacyScheduledSeed,
            }),
          )
          .filter((message): message is LLMMessage => message !== null);
        const count = await resolveRequestInputTokens(
          makeAnthropicClient(llm),
          {
            model: llm.model,
            system: input.systemPrompt,
            messages,
            tools,
          },
          {
            abort: controller.signal,
            timeoutMs: resolveInteractiveTokenCountTimeoutMs(),
            cacheTransientFailures: false,
          },
        );
        if (count.status === 'cancelled') return;
        if (count.status === 'estimated' && count.error !== undefined) {
          const log = await this.services.pickLog(input.workspaceId);
          await logTokenCountFallback(log, 'session_load', count.error, {
            sessionId: input.session.meta.id,
          });
        }

        const accepted = await input.session.persistContextUsage(
          {
            used_tokens: count.inputTokens,
            source: count.status,
            conversation_version: input.currentVersion,
            message_count: input.currentLines.length,
          },
          {
            generation: input.generation,
            ...(input.minimumUsedTokens !== undefined
              ? { minimumUsedTokens: input.minimumUsedTokens }
              : {}),
          },
        );
        if (!accepted || this.disposed) return;
        const usage = contextUsageForTokens(
          count.inputTokens,
          input.contextBudgetTokens,
        );
        await this.conn
          .extNotification('_a5/session/context_usage', {
            session_id: input.session.meta.id,
            workspace_id: input.workspaceId,
            ...usage,
            source: count.status,
            total_input_tokens: count.inputTokens,
          })
          .catch(() => {
            /* client disconnected */
          });
      } catch (err) {
        // Load-time refinement is optional and must never reject loadSession or
        // create an unhandled detached rejection.
        try {
          const log = await this.services.pickLog(input.workspaceId);
          await logError(
            log,
            {
              kind: 'ipc',
              workspaceId: input.workspaceId,
              sessionId: input.session.meta.id,
              fields: { phase: 'session_load_context_usage_refresh' },
            },
            err,
          );
        } catch (logErr) {
          try {
            process.stderr.write(
              `[session_load_context_usage_refresh] error logging failed: ${String(logErr)}\n`,
            );
          } catch {
            /* stderr unavailable */
          }
        }
      } finally {
        this.pendingControllers.delete(controller);
      }
    })();
  }

  async authenticate(
    _params: schema.AuthenticateRequest,
  ): Promise<schema.AuthenticateResponse | void> {
    this.requireFullRuntime('authenticate');
    return {};
  }

  async prompt(
    params: schema.PromptRequest,
  ): Promise<schema.PromptResponse> {
    this.requireFullRuntime('session/prompt');
    const sessionId = params.sessionId;
    const userText = promptContentToText(params.prompt);
    const displayText = displayTextFrom(params._meta);
    const displayContext = displayContextFrom(params._meta);
    const inputSnapshot =
      displayContext !== undefined ||
      (displayText !== undefined && displayText !== userText)
        ? {
            schema_version: 1 as const,
            text: displayText ?? userText,
            ...(displayContext
              ? { context: structuredClone(displayContext) }
              : {}),
          }
        : undefined;
    return this.runPromptText(
      sessionId,
      userText,
      displayText,
      displayContext,
      undefined,
      requestNonceFrom(params._meta),
      inputSnapshot,
    );
  }

  private async runPromptText(
    sessionId: string,
    userText: string,
    displayText?: string,
    displayContext?: unknown,
    beforeRun?: (turnId: string, session: Awaited<ReturnType<HarnessServices['sessions']['loadAnyAcrossWorkspaces']>>) => Promise<void>,
    requestNonce?: string,
    inputSnapshot?: UserInputSnapshot,
  ): Promise<schema.PromptResponse> {
    // Resolve + validate the session BEFORE marking it inflight. A
    // session_not_found / workspace_not_active throw below happens before the
    // try/finally that clears these sets, so registering earlier would leave a
    // stale entry and make `main/list_running_sessions` report a phantom live
    // interactive turn (#122 review).
    let session;
    try {
      session = await this.services.sessions.loadAnyAcrossWorkspaces(sessionId);
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        throw RequestError.invalidRequest(
          {
            reason: 'session_not_found',
            session_id: sessionId,
          },
          `session ${sessionId} was not found in any workspace`,
        );
      }
      throw err;
    }
    if (session.meta.type !== 'interactive') {
      throw RequestError.invalidRequest(
        {
          reason: 'read_only_session',
          session_id: sessionId,
          session_type: session.meta.type,
        },
        `session ${sessionId} is read-only`,
      );
    }
    if (!this.services.isWorkspaceOpen(session.meta.workspace_id)) {
      throw RequestError.invalidRequest(
        {
          reason: 'workspace_not_active',
          session_id: sessionId,
          workspace_id: session.meta.workspace_id,
        },
        `workspace ${session.meta.workspace_id} is not active`,
      );
    }

    try {
      const admitted = await this.services.runs.admit({
        sessionId,
        workspaceId: session.meta.workspace_id,
        kind: 'prompt',
        origin: this.connectionRef,
        ...(requestNonce ? { requestNonce } : {}),
        admissionPayload: {
          user_text: userText,
          ...(displayText !== undefined ? { display_text: displayText } : {}),
          ...(displayContext ? { display_context: displayContext } : {}),
        },
        execute: async (ctx) => {
          if (beforeRun) await beforeRun(ctx.turnId, session);
          this.services.scheduler.recordInteractiveActivity({
            workspaceId: session.meta.workspace_id,
            kind: 'user_message',
          });
          return this.executePromptTurn(session, ctx, {
            text: userText,
            turn_id: ctx.turnId,
            ...(displayText !== undefined ? { displayText } : {}),
            ...(displayContext ? { displayContext } : {}),
            ...(requestNonce ? { request_nonce: requestNonce } : {}),
            ...(inputSnapshot ? { inputSnapshot } : {}),
          });
        },
      });
      if ('duplicate' in admitted && admitted.duplicate) {
        throw RequestError.invalidRequest(
          {
            reason: 'request_already_admitted',
            run_id: admitted.run_id,
            receipt: admitted.receipt,
          },
          `request nonce was already admitted as ${admitted.run_id}`,
        );
      }
      const completion = await admitted.completion;
      if (completion.state === 'completed') {
        return completion.result;
      }
      if (completion.state === 'cancelled') {
        await suppressCompletionEventsOrReport(
          this.services,
          session.meta.workspace_id,
          sessionId,
          admitted.run_id,
        );
        return { stopReason: 'cancelled' };
      }
      await suppressCompletionEventsOrReport(
        this.services,
        session.meta.workspace_id,
        sessionId,
        admitted.run_id,
      );
      throw RequestError.internalError({
        reason: 'run_failed',
        run_id: admitted.run_id,
        error: completion.error,
      });
    } catch (err) {
      if (err instanceof RunAdmissionError) {
        throw RequestError.invalidRequest(
          { reason: err.reason, session_id: sessionId },
          err.message,
        );
      }
      if (isA5Error(err)) {
        throw toA5RequestError(err);
      }
      throw err;
    }
  }

  private async executePromptTurn(
    session: Session,
    ctx: RunContext,
    userInput: NonNullable<RunTurnInput['userInput']>,
  ): Promise<schema.PromptResponse> {
    try {
      const out = await runTurn({
        session,
        services: this.services,
        userInput,
        io: ctx.io,
        activeTurnOwner: ctx.activeTurnOwner,
        runId: ctx.runId,
        onUserSteeringConsumed: ctx.recordConsumedUserSteering,
      });
      if (out.stopReason === 'cancelled') {
        await suppressCompletionEventsOrReport(
          this.services,
          session.meta.workspace_id,
          session.meta.id,
          ctx.runId,
        );
      }
      return { stopReason: mapStopReason(out.stopReason) };
    } catch (error) {
      try {
        await suppressCompletionEventsOrReport(
          this.services,
          session.meta.workspace_id,
          session.meta.id,
          ctx.runId,
        );
      } catch (suppressionError) {
        throw new AggregateError(
          [error, suppressionError],
          'parent run failed and completion suppression did not commit',
        );
      }
      throw error;
    }
  }

  async cancel(params: schema.CancelNotification): Promise<void> {
    this.requireFullRuntime('session/cancel');
    await this.services.runs.cancelBySession(params.sessionId);
  }

  async extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (
      this.isBootstrapMode() &&
      method !== '_a5/bootstrap/status' &&
      method !== '_a5/config/get' &&
      method !== '_a5/config/models' &&
      method !== '_a5/config/validate_and_commit'
    ) {
      this.requireFullRuntime(method);
    }
    switch (method) {
      case '_a5/config/models':
        return this.guardedExtMethod(method, {}, () => onboardingHandlers.discoverModels(params));
      case '_a5/onboarding/capabilities':
        return this.guardedExtMethod(method, {}, () => onboardingHandlers.capabilities());
      case '_a5/onboarding/inspect_workspace':
        return this.guardedExtMethod(method, params, () => onboardingHandlers.inspectWorkspace(this.services, params));
      case '_a5/onboarding/commit_workspace':
        return this.guardedExtMethod(method, params, () => onboardingHandlers.commitWorkspaceReview(this.services, params));
      case '_a5/bootstrap/status':
        return this.guardedExtMethod(method, params, () =>
          configHandlers.handleBootstrapStatus(this.services));

      // workspace/*
      case '_a5/workspace/list':
        return workspaceHandlers.handleList(this.services, params);
      case '_a5/workspace/mount':
      {
        const result = await workspaceHandlers.handleMount(this.services, params);
        const workspace = result['workspace'] as Record<string, unknown> | undefined;
        this.wireWikiBridge(String(workspace?.['id'] ?? ''));
        return result;
      }
      case '_a5/workspace/create': {
        const result = await workspaceHandlers.handleCreate(this.services, params);
        const workspace = result['workspace'] as Record<string, unknown> | undefined;
        this.wireWikiBridge(String(workspace?.['id'] ?? ''));
        return result;
      }
      case '_a5/workspace/activate': {
        const result = await workspaceHandlers.handleActivate(this.services, params);
        this.wireWikiBridge(String(params['workspace_id']));
        return result;
      }
      case '_a5/workspace/deactivate': {
        const result = await workspaceHandlers.handleDeactivate(this.services, params);
        this.unwireWikiBridge(String(params['workspace_id']));
        return result;
      }
      case '_a5/workspace/delete': {
        const result = await workspaceHandlers.handleDelete(this.services, params);
        this.unwireWikiBridge(String(params['workspace_id']));
        return result;
      }

      // session/*
      case '_a5/session/list':
        return sessionHandlers.handleList(this.services, params);
      case '_a5/session/delete':
        return sessionHandlers.handleDelete(this.services, params);
      case '_a5/session/message':
        return sessionHandlers.handleMessage(this.services, params);
      case '_a5/session/post_steering': {
        const sessionId =
          typeof params['session_id'] === 'string' ? params['session_id'] : '';
        if (sessionId && this.services.compacting.has(sessionId)) {
          return { queued: false, reason: 'compact_in_flight' };
        }
        return this.guardedExtMethod(method, params, () => sessionHandlers.handlePostSteering(
          this.services,
          params,
          this.connectionRef.connection_id,
        ));
      }
      case '_a5/session/compact':
        return this.handleSessionCompact(params);
      case '_a5/session/list_archived':
        return this.guardedExtMethod(method, params, () =>
          sessionHandlers.handleListArchived(this.services, params));
      case '_a5/session/restore':
        return this.guardedExtMethod(method, params, () =>
          sessionHandlers.handleRestore(this.services, params));
      case '_a5/session/rewrite/prepare':
        return this.guardedExtMethod(method, params, () =>
          rewriteHandlers.handlePrepare(this.services, params));
      case '_a5/session/rewrite/commit':
        return this.guardedExtMethod(method, params, () =>
          rewriteHandlers.handleCommit(
            this.services,
            params,
            (input) => rewriteHandlers.admitConversationRewrite(
              {
                services: this.services,
                origin: this.connectionRef,
                executeTurn: (session, ctx, userInput) =>
                  this.executePromptTurn(session, ctx, userInput),
              },
              input,
            ),
          ));
      case '_a5/session/rewrite/undo':
        return this.guardedExtMethod(method, params, () =>
          rewriteHandlers.handleUndo(this.services, params));
      case '_a5/session/files/undo':
        return this.guardedExtMethod(method, params, () =>
          fileUndoHandlers.handleUndoTurnFiles(this.services, params));
      case '_a5/session/fork':
        return this.guardedExtMethod(method, params, () =>
          sessionHandlers.handleFork(this.services, params));
      // Interactive session permission gear. Reads when `gear`
      // is omitted; always echoes the resulting gear.
      case '_a5/session/permission_gear':
        return this.guardedExtMethod(method, params, () =>
          permissionGearHandlers.handlePermissionGear(this.services, params));

      // run/* — daemon-owned execution observation and control.
      case '_a5/run/list':
        return runHandlers.handleList(this.services, params);
      case '_a5/run/attach':
        return runHandlers.handleAttach(
          this.services,
          this.connectionRef,
          params,
        );
      case '_a5/run/detach':
        return runHandlers.handleDetach(
          this.services,
          this.connectionRef,
          params,
        );
      case '_a5/run/cancel':
        return runHandlers.handleCancel(this.services, params);
      case '_a5/run/respond':
        return runHandlers.handleRespond(this.services, params);

      // subagent/* — durable parent-child relation; run streaming remains run/*.
      case '_a5/subagent/list':
        return subagentHandlers.handleList(this.services, params);
      case '_a5/subagent/get':
        return subagentHandlers.handleGet(this.services, params);

      // activity/* — Core-owned semantic projection and opaque controls.
      case '_a5/activity/list':
        return this.guardedExtMethod(method, params, () =>
          activityHandlers.handleList(this.services, params));
      case '_a5/activity/context-sources':
        return this.guardedExtMethod(method, params, () =>
          activityHandlers.handleContextSources(this.services, params));
      case '_a5/activity/command':
        return this.guardedExtMethod(method, params, () =>
          activityHandlers.handleCommand(this.services, params));

      // permissions/*
      case '_a5/permissions/list':
        return permissionHandlers.handleList(this.services, params);
      case '_a5/permissions/update':
        return permissionHandlers.handleUpdate(this.services, params);

      // skill/*
      case '_a5/skill/list':
        return skillHandlers.handleList(this.services, params);
      case '_a5/skill/prompt':
        return this.handleSkillPrompt(params);

      // meta/* — read-only daemon/session stats for the GUI
      case '_a5/meta/info':
        return metaHandlers.handleInfo(this.services, params);

      // memory/* — structured markdown tree browsing + conflict-safe editing.
      case '_a5/memory/browse':
        return memoryHandlers.handleBrowse(this.services, params);
      case '_a5/memory/lifecycle':
        return this.guardedExtMethod(method, params, () =>
          memoryHandlers.handleLifecycle(this.services, params));
      case '_a5/memory/update':
        return memoryHandlers.handleUpdate(this.services, params);

      // wiki/* — published reads, isolated local edits, and maintenance runs.
      case '_a5/wiki/list':
        this.wireWikiBridge(String(params['workspace_id'] ?? ''));
        return this.handleWikiRequest(params, (signal) =>
          wikiHandlers.handleList(this.services, params, signal));
      case '_a5/wiki/get':
        this.wireWikiBridge(String(params['workspace_id'] ?? ''));
        return this.handleWikiRequest(params, (signal) =>
          wikiHandlers.handleGet(this.services, params, signal));
      case '_a5/wiki/status':
        this.wireWikiBridge(String(params['workspace_id'] ?? ''));
        return this.handleWikiRequest(params, (signal) =>
          wikiHandlers.handleStatus(this.services, params, signal));
      case '_a5/wiki/run':
        this.wireWikiBridge(String(params['workspace_id'] ?? ''));
        return wikiHandlers.handleRun(this.services, params);
      case '_a5/wiki/apply_local_changes':
        this.wireWikiBridge(String(params['workspace_id'] ?? ''));
        return this.guardedExtMethod(method, params, () =>
          this.handleWikiRequest(params, (signal) =>
            wikiHandlers.handleApplyLocalChanges(this.services, params, signal)));
      case '_a5/wiki/repair':
        this.wireWikiBridge(String(params['workspace_id'] ?? ''));
        return wikiHandlers.handleRepair(this.services, params);
      case '_a5/wiki/cancel': {
        const requestId = typeof params['request_id'] === 'string' ? params['request_id'] : '';
        const controller = this.wikiRequests.get(requestId);
        controller?.abort();
        return { cancelled: controller !== undefined };
      }

      // aci/*
      case '_a5/aci/browse':
        return aciHandlers.handleBrowse(this.services, params);
      case '_a5/aci/resolve':
        return this.guardedExtMethod(method, params, () =>
          aciHandlers.handleResolve(this.services, params));
      case '_a5/aci/update':
        return aciHandlers.handleUpdate(this.services, params);
      case '_a5/aci/semantic-control':
        return aciHandlers.handleSemanticControl(this.services, params);

      // proposals/* (surface — Diff Engine writes; GUI reads/acts)
      case '_a5/proposals/list':
        return proposalsHandlers.handleList(this.services, params);
      case '_a5/proposals/act':
        return proposalsHandlers.handleAct(this.services, params);
      case '_a5/proposals/get':
        return proposalsHandlers.handleGet(this.services, params);
      case '_a5/proposals/mark_seen':
        return proposalsHandlers.handleMarkSeen(this.services, params);
      case '_a5/proposals/run':
        return this.runProposal(params);
      case '_a5/inbox/list':
        // v0 alias — same inbox as proposals; future may split L0–L3 here.
        return proposalsHandlers.handleList(this.services, params);
      case '_a5/inbox/act':
        return proposalsHandlers.handleAct(this.services, params);

      // scheduler/* (API — `/autodream` slash command etc.)
      case '_a5/scheduler/run':
        return schedulerHandlers.handleRun(this.services, params);
      case '_a5/scheduler/status':
        return schedulerHandlers.handleStatus(this.services, params);
      case '_a5/scheduled_task/command':
        return scheduledTaskHandlers.handleCommand(this.services, params);

      // config/* — read and write ~/.config/a5/config.json from the GUI.
      case '_a5/config/get':
        return this.guardedExtMethod(method, params, () =>
          configHandlers.handleGet(this.services));
      case '_a5/config/update':
        return this.guardedExtMethod(method, params, () =>
          configHandlers.handleUpdate(this.services, params));
      case '_a5/config/validate_and_commit':
        return this.guardedExtMethod(method, params, () =>
          configHandlers.handleValidateAndCommit(this.services, params));

      // mcp/* — OAuth status snapshot (frontends listen to extNotifications
      // for live updates; this is the "what's the current state" pull path).
      case '_a5/mcp/oauth_status': {
        const workspaceId = String(params['workspace_id'] ?? '');
        if (!workspaceId) {
          throw RequestError.invalidParams({
            field: 'workspace_id',
            reason: 'required string',
          });
        }
        const ws = await this.services.workspaces.findById(workspaceId);
        if (!ws) return { servers: [] };
        if (!this.services.isWorkspaceOpen(ws.id)) return { servers: [] };
        const runtime = this.services.mcpFor(ws.id);
        if (!runtime) return { servers: [] };
        return {
          servers: Array.from(runtime.lastStatus.values()).map((status) => ({
            ...status,
            workspace_id: ws.id,
          })) as unknown as Record<string, unknown>,
        };
      }

      default:
        throw RequestError.methodNotFound(method);
    }
  }

  private isBootstrapMode(): boolean {
    // Several deterministic smokes use deliberately partial HarnessServices
    // fixtures. An absent runtimeMode is the historical/full-runtime shape;
    // only the explicit bootstrap discriminator narrows the surface.
    return this.services.runtimeMode === 'bootstrap';
  }

  private requireFullRuntime(operation: string): void {
    if (!this.isBootstrapMode()) return;
    const readiness = this.services.configReadiness;
    throw RequestError.invalidRequest(
      {
        reason:
          readiness.state === 'invalid'
            ? 'configuration_invalid'
            : 'configuration_required',
        config_state: readiness.state,
        operation,
      },
      readiness.state === 'invalid'
        ? 'A5 configuration must be repaired before this operation is available'
        : 'A5 must be configured before this operation is available',
    );
  }

  /**
   * IPC boundary for extMethod cases that do real fs I/O
   * (config read/write, archived-session move) — classify + log via
   * `runGuarded` instead of letting the underlying fs/parse error bare-throw
   * across the ACP boundary.
 */
  private async guardedExtMethod(
    method: string,
    params: Record<string, unknown>,
    fn: () => Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    const workspaceId =
      typeof params['workspace_id'] === 'string' ? params['workspace_id'] : undefined;
    const logger = await this.services.pickLog(workspaceId);
    const result = await runGuarded(
      logger,
      { kind: 'ipc', workspaceId, fields: { method } },
      async () => {
        try {
          return await fn();
        } catch (error) {
          // Handlers already classify protocol errors (e.g. invalid params).
          // Preserve their code/data; only unexpected failures need A5 mapping.
          if (error instanceof RequestError) return error;
          throw error;
        }
      },
    );
    if (result.ok) {
      if (result.value instanceof RequestError) throw result.value;
      return result.value;
    }
    throw toA5RequestError(result.error);
  }

  private async handleSkillPrompt(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const sessionId = requireExtString(params, 'session_id');
    const workspaceId = requireExtString(params, 'workspace_id');
    const name = requireExtString(params, 'name');
    const text = typeof params['text'] === 'string' ? params['text'] as string : '';
    const session = await this.services.sessions.loadAnyAcrossWorkspaces(sessionId);
    if (session.meta.workspace_id !== workspaceId) {
      throw RequestError.invalidParams({
        field: 'workspace_id',
        reason: `session ${sessionId} belongs to workspace ${session.meta.workspace_id}`,
      });
    }
    const ws = await this.services.workspaces.findById(workspaceId);
    if (!ws) {
      throw RequestError.invalidParams({
        field: 'workspace_id',
        reason: `workspace not found: ${workspaceId}`,
      });
    }
    const skills = await collectSkillsForWorkspace(this.services, workspaceId);
    const loaded = await loadSkillByName({
      skillByName: new Map(skills.map((s) => [s.name, s])),
      name,
    });
    if (!loaded) {
      throw RequestError.invalidParams({
        field: 'name',
        reason: `skill not found: ${name}`,
      });
    }
    if (loaded.content.length > MAX_SKILL_INJECTION_CHARS) {
      throw RequestError.invalidParams({
        field: 'name',
        reason: `skill too large to inject: ${name} (${loaded.content.length} chars > ${MAX_SKILL_INJECTION_CHARS})`,
      });
    }
    const canonicalText = renderSkillInjectionMessage({
      kind: 'skill_injection',
      name: loaded.manifest.name,
      path: loaded.manifest.path,
      content: loaded.content,
    }, text);
    // GUI callers may send a natural-language display label. The field is
    // optional so older
    // clients remain wire-compatible.
    const requestedDisplayText =
      typeof params['display_text'] === 'string' && params['display_text'].trim()
        ? params['display_text'].trim()
        : undefined;
    const displayText =
      requestedDisplayText ?? `/skill ${name}${text ? ` ${text}` : ''}`;
    const res = await this.runPromptText(
      sessionId,
      canonicalText,
      displayText,
      asRecord(params['display_context']),
      async (turnId, session) => {
        session.meta.loaded_skills = {
          ...(session.meta.loaded_skills ?? {}),
          [loaded.manifest.name]: {
            path: loaded.manifest.path,
            loaded_at_turn_id: turnId,
          },
        };
        await session.saveMeta();
      },
      requestNonceFrom(asRecord(params['_meta'])),
      {
        schema_version: 1,
        text: displayText,
        ...(asRecord(params['display_context'])
          ? { context: structuredClone(asRecord(params['display_context'])) }
          : {}),
        skill: { name: loaded.manifest.name, arguments: text },
      },
    );
    return { stopReason: res.stopReason };
  }

  // ── Manual compact────────────────────────────────────────
  //
  // `_a5/session/compact` (the GUI `/compact` command) forces a Summary Compact
  // outside the per-turn pipeline: it reuses the same `manager.compact` →
  // inline `summarizeInline` path as the automatic path, then
  // persists via `switchVersion('compact', …)` — but it ignores the `hard`
  // threshold (the user asked) and NEVER degrades to `truncate` (an explicit
  // action must not silently drop history). It runs only on an idle session: a
  // turn in flight is mutating the very conversation we would rewrite, so we
  // reject. We register an AbortController in `inflight` so `session/cancel`
  // aborts the in-flight summary call, and so a second `/compact` (or a
  // prompt) can't race the first.
  private async handleSessionCompact(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const sessionId = requireExtString(params, 'session_id');

    let session;
    try {
      session = await this.services.sessions.loadAnyAcrossWorkspaces(sessionId);
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        throw RequestError.invalidRequest(
          { reason: 'session_not_found', session_id: sessionId },
          `session ${sessionId} was not found in any workspace`,
        );
      }
      throw err;
    }
    const workspaceId = session.meta.workspace_id;
    if (session.meta.type !== 'interactive') {
      throw RequestError.invalidRequest(
        {
          reason: 'read_only_session',
          session_id: sessionId,
          session_type: session.meta.type,
        },
        `session ${sessionId} is read-only`,
      );
    }
    if (!this.services.isWorkspaceOpen(workspaceId)) {
      throw RequestError.invalidRequest(
        {
          reason: 'workspace_not_active',
          session_id: sessionId,
          workspace_id: workspaceId,
        },
        `workspace ${workspaceId} is not active`,
      );
    }

    try {
      const requestNonce = requestNonceFrom(asRecord(params['_meta']));
      const admitted = await this.services.runs.admit({
        sessionId,
        workspaceId,
        kind: 'compact',
        origin: this.connectionRef,
        ...(requestNonce ? { requestNonce } : {}),
        execute: (ctx) => this.executeSessionCompact(session, ctx),
      });
      if ('duplicate' in admitted && admitted.duplicate) {
        throw RequestError.invalidRequest({
          reason: 'request_already_admitted',
          run_id: admitted.run_id,
          receipt: admitted.receipt,
        });
      }
      const completion = await admitted.completion;
      // A completion that arrived while the compact run held the session gate
      // was already scheduled once and deferred. Retry after the gate releases.
      scheduleDaemonAutoFlush(this.services, sessionId);
      if (completion.state === 'completed') return completion.result;
      if (completion.state === 'cancelled') {
        return { status: 'failed', reason: 'cancelled' };
      }
      return {
        status: 'failed',
        reason: completion.error.message,
      };
    } catch (err) {
      if (err instanceof RunAdmissionError) {
        return { status: 'rejected', reason: err.reason };
      }
      throw err;
    }
  }

  private async executeSessionCompact(
    session: Awaited<
      ReturnType<HarnessServices['sessions']['loadAnyAcrossWorkspaces']>
    >,
    ctx: RunContext,
  ): Promise<Record<string, unknown>> {
    if (ctx.abort.aborted) {
      return { status: 'failed', reason: 'cancelled' };
    }
    const sessionId = session.meta.id;
    const workspaceId = session.meta.workspace_id;
    const lines = await session.loadCurrentMessages();
    const legacyScheduledSeed =
      session.meta.spawner?.kind === 'scheduled_task';
    const messages: LLMMessage[] = lines
      .map((line) => lineToLLMMessage(line, { legacyScheduledSeed }))
      .filter((m): m is LLMMessage => m !== null);

    const llmCfg = this.services.config?.llm;
    if (!llmCfg) {
      return { status: 'failed', reason: 'llm_not_configured' };
    }
    const contextBudgetTokens = resolveContextBudgetTokens(
      llmCfg.context_budget_tokens,
    );
    const budget = resolveContextBudget(
      this.services.config?.context,
      contextBudgetTokens,
      resolveMaxTokens(llmCfg.max_tokens),
    );
    // Same summarizer seam as the engine: an INLINE
    // summary call in the main session — the instruction is appended after the
    // conversation head and sent with the SAME `system` + `tools` the session's
    // turns use, so it reuses the warm prefix cache. We rebuild that context
    // here: `system` from the session's cached snapshot, `tools` from the live
    // workspace aggregation. The abort is propagated so cancelling wins.
    const bridge = this.services.pluginHostFor(workspaceId);
    const aggregated = await aggregateTools({
      pluginHost: bridge,
      mcpRuntime: this.services.mcpFor(workspaceId),
    });
    const tools = toAnthropicTools(aggregated.tools);
    const systemPrompt =
      session.meta.system_prompt_snapshot.final_assembled || undefined;
    const client = makeAnthropicClient(llmCfg);
    const cacheEnabled = llmCfg.prompt_cache !== false;
    const log = await this.services.pickLog(workspaceId);
    const countCompactInput = async (requestMessages: LLMMessage[]) => {
      session.beginContextUsageRefresh();
      const count = await resolveRequestInputTokens(
        client,
        {
          model: llmCfg.model,
          system: systemPrompt,
          messages: requestMessages,
          tools,
        },
        { abort: ctx.abort },
      );
      if (count.status === 'estimated' && count.error !== undefined) {
        await logTokenCountFallback(log, 'manual_compact', count.error, {
          turnId: ctx.turnId,
          sessionId,
        });
      }
      return count;
    };
    const ctxMgr = new ContextManager({
      summarize: (toSummarize) =>
        summarizeInline({
          client,
          sessionId: session.meta.id,
          model: llmCfg.model,
          system: systemPrompt,
          tools,
          maxTokens: resolveMaxTokens(llmCfg.max_tokens),
          contextBudgetTokens,
          onTokenCountFallback: (err) =>
            logTokenCountFallback(log, 'manual_compact_summary', err, {
              turnId: ctx.turnId,
              sessionId,
            }),
          usageLog: {
            log,
            turnId: ctx.turnId,
            requestKind: 'manual_compact_summary',
          },
          cacheEnabled,
          head: toSummarize,
          abort: ctx.abort,
        }),
    });
    const result = await compactNow({
      messages,
      manager: ctxMgr,
      countInputTokens: countCompactInput,
      keepTail: budget.keep_tail_units,
      turnId: ctx.turnId,
      log,
    });

    if (result.status !== 'compacted') {
      return {
        status: result.status,
        reason: result.reason,
        before_tokens: result.beforeTokens,
        before_messages: messages.length,
      };
    }

    const compactLines = preserveCompactedTailMetadata(
      result.persist.lines,
      lines,
    );
    await session.switchVersion(result.persist.reason, compactLines);
      // Persist one low-noise UI-only result so a reload does not make a
      // successful manual `/compact` disappear. It is appended *after* the
      // snapshot boundary, so display-history projection retains it; the
      // model/context-usage conversion explicitly filters `compact_notice`.
      // The compact itself is already committed at this point, therefore a
      // notice write failure is best-effort and must not turn success into an
      // inaccurate `failed` response.
    const noticeText = manualCompactNoticeText(
      result.beforeTokens,
      result.afterTokens,
    );
    let compactMessageCount = compactLines.length;
    try {
      await session.appendMessage({
        role: 'assistant',
        content: [{ type: 'text', text: '' }],
        turn_id: ctx.turnId,
        written_at: new Date().toISOString(),
        _synthetic: 'compact_notice',
        display: { text: noticeText },
      });
      compactMessageCount += 1;
    } catch (err) {
      try {
        await log.write({
          level: 'warn',
          source: 'harness',
          event: 'context.compact.notice_persist_failed',
          message: `manual compact succeeded but its display notice could not be persisted: ${(err as Error).message}`,
          fields: {
            turn_id: ctx.turnId,
            manual: true,
            before_tokens: result.beforeTokens,
            after_tokens: result.afterTokens,
          },
        });
      } catch {
        /* logging must never change the compact result */
      }
    }
    await session
      .persistContextUsage({
        used_tokens: result.afterTokens,
        source:
          result.requestInputTokens.status === 'counted'
            ? 'counted'
            : 'estimated',
        conversation_version: session.meta.current_conversation_version,
        message_count: compactMessageCount,
        turn_id: ctx.turnId,
      })
      .catch(() => {
        /* context telemetry must not change the compact result */
      });
    // Refresh the GUI context bar immediately so the freed budget shows up
    // without waiting for the next turn.
    const usage = computeContextUsageFromLines(
      result.persist.lines,
      contextBudgetTokens,
      {
        legacyScheduledSeed:
          session.meta.spawner?.kind === 'scheduled_task',
        system: systemPrompt,
        tools,
        ...(result.requestInputTokens.status === 'counted'
          ? { measuredInputTokens: result.afterTokens }
          : { estimatedInputTokens: result.afterTokens }),
      },
    );
    await ctx.io.extNotification?.('_a5/session/context_usage', {
      session_id: sessionId,
      workspace_id: workspaceId,
      turn_id: ctx.turnId,
      ...usage,
    });
    return {
      status: 'compacted',
      before_tokens: result.beforeTokens,
      after_tokens: result.afterTokens,
      before_messages: messages.length,
      after_messages: result.persist.lines.length,
      tail_messages: result.tailMessageCount,
      percent: usage.percent,
    };
  }

  // ── MCP OAuth bridge (Phase 9.6) ──────────────────────────────────────────
  //
  // Attach one set of `oauth_required` / `oauth_status` listeners per
  // workspace runtime. Listeners forward straight to the connected ACP
  // client via `extNotification`. We dedupe per workspace id so re-entering
  // a workspace (newSession + loadSession) doesn't stack duplicate listeners.
  private wireMcpOAuthBridge(workspaceId: string): void {
    if (this.disposed || this.mcpRuntimesWired.has(workspaceId)) return;
    const runtime = this.services.mcpFor(workspaceId);
    if (!runtime) return;
    this.mcpRuntimesWired.add(workspaceId);
    const onOAuthRequired = (e: OAuthEvent): void => {
      if (this.disposed) return;
      void this.conn
        .extNotification('_a5/mcp/oauth_required', {
          ...(e as unknown as Record<string, unknown>),
          workspace_id: workspaceId,
        })
        .catch(() => { /* client disconnected */ });
    };
    const onOAuthStatus = (e: OAuthEvent): void => {
      if (this.disposed) return;
      void this.conn
        .extNotification('_a5/mcp/oauth_status', {
          ...(e as unknown as Record<string, unknown>),
          workspace_id: workspaceId,
        })
        .catch(() => { /* client disconnected */ });
    };
    runtime.on('oauth_required', onOAuthRequired);
    runtime.on('oauth_status', onOAuthStatus);
    this.disposers.push(() => {
      runtime.off('oauth_required', onOAuthRequired);
      runtime.off('oauth_status', onOAuthStatus);
    });
  }

  /** Durable Proposal → interactive Run admission saga. */
  private async runProposal(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const workspaceId = String(params['workspace_id'] ?? '');
    const proposalId = String(params['proposal_id'] ?? params['proposalId'] ?? '');
    const targetSessionId = String(params['target_session_id'] ?? '');
    const requestId = String(params['request_id'] ?? '');
    if (!workspaceId) {
      throw RequestError.invalidParams({ field: 'workspace_id', reason: 'required string' });
    }
    if (!proposalId) {
      throw RequestError.invalidParams({ field: 'proposal_id', reason: 'required string' });
    }
    if (!targetSessionId) {
      throw RequestError.invalidParams({ field: 'target_session_id', reason: 'required string' });
    }
    if (!requestId || Buffer.byteLength(requestId, 'utf8') > 256) {
      throw RequestError.invalidParams({ field: 'request_id', reason: 'required, at most 256 UTF-8 bytes' });
    }
    if (!this.services.isWorkspaceOpen(workspaceId)) {
      throw RequestError.invalidRequest({ reason: 'workspace_not_active', workspace_id: workspaceId });
    }
    const session = await this.services.sessions.findMetaById(workspaceId, targetSessionId);
    if (!session || session.type !== 'interactive') {
      throw RequestError.invalidRequest({
        reason: session ? 'read_only_session' : 'session_not_found',
        workspace_id: workspaceId,
        session_id: targetSessionId,
      });
    }
    const submittedText = params['submitted_text'];
    if (submittedText !== undefined && typeof submittedText !== 'string') {
      throw RequestError.invalidParams({ field: 'submitted_text', reason: 'must be a string' });
    }

    const store = await this.services.proposalStoreFor(workspaceId);
    let prepared;
    try {
      prepared = await store.prepareRunCommand({
        proposalId,
        requestId,
        targetSessionId,
        ...(typeof submittedText === 'string' ? { submittedText } : {}),
      });
    } catch (error) {
      throw proposalsHandlers.proposalRequestError(error, proposalId);
    }
    if (prepared.command.state === 'admitted' && prepared.command.run_id) {
      return {
        workspace_id: workspaceId,
        proposal_id: proposalId,
        request_id: requestId,
        run_id: prepared.command.run_id,
        status: 'duplicate',
      };
    }
    if (prepared.command.state === 'failed') {
      throw RequestError.invalidRequest({
        reason: prepared.command.error_code ?? 'RUN_ADMISSION_FAILED',
        proposal_id: proposalId,
        request_id: requestId,
      });
    }

    let admissionSucceeded = false;
    try {
      const admitted = await this.services.runs.admit({
        sessionId: targetSessionId,
        workspaceId,
        kind: 'prompt',
        origin: this.connectionRef,
        requestNonce: prepared.command.stable_run_nonce,
        admissionPayload: { user_text: prepared.command.submitted_text },
        execute: async (ctx) => {
          this.services.scheduler.recordInteractiveActivity({
            workspaceId,
            kind: 'user_message',
          });
          const loaded = await this.services.sessions.loadAny(workspaceId, targetSessionId);
          const out = await runTurn({
            session: loaded,
            services: this.services,
            userInput: {
              text: prepared.command.submitted_text,
              turn_id: ctx.turnId,
              request_nonce: prepared.command.stable_run_nonce,
            },
            io: ctx.io,
            activeTurnOwner: ctx.activeTurnOwner,
            runId: ctx.runId,
            onUserSteeringConsumed: ctx.recordConsumedUserSteering,
          });
          return { stopReason: mapStopReason(out.stopReason) };
        },
      });
      admissionSucceeded = true;
      const runId = admitted.run_id;
      const finalized = await store.finalizeRunCommand(prepared.command.command_id, {
        admitted: true,
        runId,
      });
      if (finalized.legacy_sync_pending) {
        await this.services.reportError(
          new Error(`legacy Proposal file sync pending: ${finalized.legacy_sync_error_code}`),
          {
            kind: 'source',
            workspaceId,
            fields: {
              operation: 'proposal_legacy_file_sync',
              proposal_id: proposalId,
              command_id: finalized.command_id,
              attempts: finalized.legacy_sync_attempts,
              error_code: finalized.legacy_sync_error_code,
            },
          },
        );
      }
      return {
        workspace_id: workspaceId,
        proposal_id: proposalId,
        request_id: requestId,
        run_id: runId,
        status: prepared.duplicate || ('duplicate' in admitted && admitted.duplicate)
          ? 'duplicate'
          : 'accepted',
      };
    } catch (error) {
      // Once RunRegistry has returned, its accepted receipt is durable. If the
      // following ProposalStore transition fails, leave the command pending so
      // restart/retry can reconcile that receipt; marking it failed here would
      // orphan an admitted run and make the Proposal executable twice.
      if (!admissionSucceeded) {
        const code = error instanceof RunAdmissionError ? error.reason : 'RUN_ADMISSION_FAILED';
        await store.finalizeRunCommand(prepared.command.command_id, {
          admitted: false,
          errorCode: code,
        }).catch(() => {});
      }
      if (error instanceof RunAdmissionError) {
        throw RequestError.invalidRequest({
          reason: error.reason,
          proposal_id: proposalId,
          session_id: targetSessionId,
        });
      }
      throw error;
    }
  }

  // ── Proposal/inbox invalidation bridge─────────────────────────
  //
  // Store notifications are invalidations only. Clients pull a snapshot and
  // reconcile by mutation_seq; item bodies never ride the live channel.
  private wireInboxBridge(workspaceId: string): void {
    if (this.disposed || this.inboxWired.has(workspaceId)) return;
    // A few protocol embedders construct the agent with a deliberately narrow
    // service facade. Proposal invalidation is optional for those facades; the
    // daemon's concrete HarnessServices always supplies this capability.
    if (typeof this.services.proposalStoreFor !== 'function') return;
    this.inboxWired.add(workspaceId);
    void this.services.proposalStoreFor(workspaceId).then((store) => {
      if (this.disposed) return;
      const onChanged = (event: {
        workspace_id: string;
        mutation_seq: number;
        reason: string;
      }): void => {
        if (this.disposed) return;
        void this.conn.extNotification('_a5/inbox/changed', event).catch(() => {
          /* client disconnected */
        });
      };
      store.on('changed', onChanged);
      this.disposers.push(() => store.off('changed', onChanged));
    }).catch(() => {
      this.inboxWired.delete(workspaceId);
    });
  }

  // ── Workspace Wiki bridge─────────────────────────────────────

  private wireWikiBridge(workspaceId: string): void {
    if (this.disposed || !workspaceId) return;
    const bridge = this.services.pluginHostFor(workspaceId);
    if (!bridge) return;
    const existing = this.wikiWired.get(workspaceId);
    if (existing?.bridge === bridge) return;
    if (existing) existing.bridge.off('wiki_notification', existing.listener);
    const listener = (notification: WorkspaceWikiNotification): void => {
      if (this.disposed) return;
      void this.conn.extNotification('_a5/wiki/notification', notification).catch(() => {
        /* client disconnected */
      });
    };
    bridge.on('wiki_notification', listener);
    this.wikiWired.set(workspaceId, { bridge, listener });
  }

  private unwireWikiBridge(workspaceId: string): void {
    const existing = this.wikiWired.get(workspaceId);
    if (!existing) return;
    existing.bridge.off('wiki_notification', existing.listener);
    this.wikiWired.delete(workspaceId);
  }

  private async handleWikiRequest(
    params: Record<string, unknown>,
    handler: (signal: AbortSignal | undefined) => Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    const requestId = typeof params['request_id'] === 'string' ? params['request_id'] : '';
    if (!requestId) return handler(undefined);
    if (this.wikiRequests.has(requestId)) {
      throw RequestError.invalidParams({ field: 'request_id', reason: 'duplicate Wiki request id' });
    }
    const controller = new AbortController();
    this.wikiRequests.set(requestId, controller);
    try {
      return await handler(controller.signal);
    } catch (error) {
      // The GUI has already completed its local Promise with AbortError before
      // asking the daemon to cancel. Do not let that expected read abort reach
      // the ACP SDK, which would otherwise log it as JSON-RPC -32603.
      if (controller.signal.aborted && isAbortError(error)) {
        return { cancelled: true };
      }
      throw error;
    } finally {
      if (this.wikiRequests.get(requestId) === controller) this.wikiRequests.delete(requestId);
    }
  }

  // ── ACI bridge──────────────────────────────────────────
  //
  // Subscribe to the daemon-wide HookBus for `workspace.aci_node.*` events
  // and forward each as a lightweight `_a5/aci/notification` extNotification.
  // The GUI receives `{ workspace_id, event, node_id, node_type }` and
  // refreshes its Context view via `_a5/aci/browse` when the workspace matches.
  //
  // HookBus is daemon-wide; `workspace_id` in the payload disambiguates. We
  // register once per A5Agent connection and dedupe with `aciWired`.
  private wireAciBridge(): void {
    if (this.disposed || this.aciWired) return;
    this.aciWired = true;

    const push = (
      workspaceId: string,
      event: 'node_created' | 'node_changed' | 'node_deleted' | 'node_moved',
      nodeId: string,
      nodeType: 'context' | 'semantic',
    ): void => {
      if (this.disposed) return;
      void this.conn
        .extNotification('_a5/aci/notification', {
          workspace_id: workspaceId,
          event,
          node_id: nodeId,
          node_type: nodeType,
        })
        .catch(() => { /* client disconnected */ });
    };

    this.disposers.push(this.services.hookBus.registerSystemHook(
      'workspace.aci_node.created',
      (payload: WorkspaceAciNodeCreatedPayload) => {
        push(
          payload.workspace_id,
          'node_created',
          payload.node.id,
          isContextNode(payload.node) ? 'context' : 'semantic',
        );
        return {};
      },
    ));
    this.disposers.push(this.services.hookBus.registerSystemHook(
      'workspace.aci_node.changed',
      (payload: WorkspaceAciNodeChangedPayload) => {
        push(
          payload.workspace_id,
          'node_changed',
          payload.node_id,
          inferAciNodeType(payload.after, payload.before),
        );
        return {};
      },
    ));
    this.disposers.push(this.services.hookBus.registerSystemHook(
      'workspace.aci_node.deleted',
      (payload: WorkspaceAciNodeDeletedPayload) => {
        push(
          payload.workspace_id,
          'node_deleted',
          payload.node_id,
          isContextNode(payload.node) ? 'context' : 'semantic',
        );
        return {};
      },
    ));
    this.disposers.push(this.services.hookBus.registerSystemHook(
      'workspace.aci_node.moved',
      (payload: WorkspaceAciNodeMovedPayload) => {
        // Only context nodes carry paths — moves are context-only.
        push(payload.workspace_id, 'node_moved', payload.node_id, 'context');
        return {};
      },
    ));
  }
}

function promptContentToText(prompt: schema.PromptRequest['prompt']): string {
  if (!Array.isArray(prompt)) return '';
  const parts: string[] = [];
  for (const block of prompt) {
    if (block && typeof block === 'object' && 'type' in block) {
      const b = block as { type: string; text?: string };
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    }
  }
  return parts.join('\n');
}

/**
 * Infer node type from a `workspace.aci_node.changed` payload's `before` /
 * `after` partials. The SDK's `isContextNode` needs both `path` and
 * `mentioned`, which a diff-style partial may lack. We probe each surface in
 * turn and fall back to `context` (the dominant case) when nothing is
 * conclusive — the GUI ignores `node_type` when it just re-fetches via
 * `_a5/aci/browse`, so a wrong guess here is cosmetic.
 */
function inferAciNodeType(
  after: Partial<import('@a5/sdk').AciNode>,
  before: Partial<import('@a5/sdk').AciNode>,
): 'context' | 'semantic' {
  for (const p of [after, before]) {
    if (!p) continue;
    if ('path' in p || 'mentioned' in p) return 'context';
    if ('related_context' in p || 'last_built_at' in p) return 'semantic';
  }
  return 'context';
}

function mapStopReason(reason: string): schema.PromptResponse['stopReason'] {
  switch (reason) {
    case 'end_turn':
      return 'end_turn';
    case 'max_tokens':
      return 'max_tokens';
    case 'cancelled':
      return 'cancelled';
    case 'stop_sequence':
    case 'tool_use':
      return 'end_turn';
    case 'error':
      return 'refusal';
    default:
      return 'end_turn';
  }
}

// ── History replay───────────────────────────────────

interface HistorySegment {
  kind: 'text' | 'thought' | 'user' | 'tool' | 'notice' | 'error';
  text?: string;
  context?: unknown;
  steering_id?: string;
  code?:
    | 'turn_interrupted'
    | 'turn_stopped_by_user'
    | 'compact_auto_failed'
    | 'compact_complete'
    | A5ErrorCode;
  source?: A5ErrorSource;
  id?: string;
  name?: string;
  input?: string;
  state?: 'success' | 'error' | 'running';
  resultText?: string;
  fileChanges?: FileChange[];
}

interface HistoryTurn {
  turnId: string;
  userText: string;
  userContext?: unknown;
  userSteeringIds?: string[];
  userMessages: string[];
  segments: HistorySegment[];
  stopReason: string;
  startedAt?: number;
  endedAt?: number;
}

function buildHistoryPayload(
  lines: ConversationLine[],
  options: {
    legacyScheduledSeed?: boolean;
    legacySubagentSeed?: boolean;
  } = {},
): HistoryTurn[] {
  const legacyTaskIndex = options.legacySubagentSeed
    ? lines.findIndex(
        (line) =>
          line.role === 'user' &&
          !line.display?.text &&
          typeof line.content === 'string' &&
          subagentTaskDisplayText(line.content) !== null,
      )
    : -1;
  const projectedLines = legacyTaskIndex >= 0
    ? lines.slice(legacyTaskIndex)
    : lines;
  const groups = new Map<string, ConversationLine[]>();
  for (const line of projectedLines) {
    if (!line.turn_id) continue;
    let arr = groups.get(line.turn_id);
    if (!arr) {
      arr = [];
      groups.set(line.turn_id, arr);
    }
    arr.push(line);
  }

  const turns: HistoryTurn[] = [];
  for (const [turnId, group] of groups) {
    let userText = '';
    let userContext: unknown;
    let userSteeringIds: string[] | undefined;
    const userMessages: string[] = [];
    const segments: HistorySegment[] = [];
    let turnFailed = false;
    let turnStopped = false;
    const toolResults = new Map<string, { text?: string; isError: boolean; fileChanges: FileChange[] }>();

    // First pass: collect tool results from user messages containing tool_result blocks
    for (const line of group) {
      if (
        line.display?.hidden ||
        line.role !== 'user' ||
        typeof line.content === 'string'
      ) continue;
      for (const block of line.content as Array<Record<string, unknown>>) {
        if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
          const text = typeof block.content === 'string'
            ? block.content
            : Array.isArray(block.content)
              ? (block.content as Array<Record<string, unknown>>)
                  .filter((c) => c.type === 'text' && typeof c.text === 'string')
                  .map((c) => c.text as string)
                  .join('')
              : undefined;
          toolResults.set(block.tool_use_id as string, {
            text: line._synthetic === 'steering_message'
              ? stripHarnessMessages(text)
              : text,
            isError: block.is_error === true,
            fileChanges: (line._annotations ?? []).flatMap(record =>
              record.tool_use_id === block.tool_use_id && (record.from === 'write' || record.from === 'edit')
                ? parseFileChanges(record.data[FILE_CHANGES_ANNOTATION]) : []),
          });
        }
      }
    }

    // Second pass: build segments
    for (const line of group) {
      if (line.display?.hidden) continue;
      if (line.role === 'user') {
        if (line.display && line.display.text !== undefined) {
          userText = line.display.text;
          userContext = line.display.context;
          userSteeringIds = line.display.steering_ids;
        } else if (typeof line.content === 'string' && !line._synthetic) {
          const legacyScheduledDisplay =
            options.legacyScheduledSeed === true
              ? scheduledTaskSeedDisplayText(line.content)
              : null;
          const legacySubagentDisplay =
            options.legacySubagentSeed === true
              ? subagentTaskDisplayText(line.content)
              : null;
          const visibleText =
            legacyScheduledDisplay ?? legacySubagentDisplay ?? line.content;
          userText = visibleText;
          userMessages.push(visibleText);
        }
        if (line._synthetic === 'steering_message') {
          const steeringMessages = line._steering_messages ?? [];
          for (const message of steeringMessages) {
            const display =
              typeof message === 'string' ? { text: message } : message;
            userMessages.push(display.text);
            segments.push({
              kind: 'user',
              text: display.text,
              ...(display.steering_id ? { steering_id: display.steering_id } : {}),
              ...(display.context !== undefined
                ? { context: display.context }
                : {}),
            });
          }
        }
        continue;
      }
      if (line.role !== 'assistant') continue;
      if (line._synthetic === 'interrupted_notice') {
        if (!userText && line.recovery?.user_text) {
          userText = line.recovery.user_text;
          userMessages.push(line.recovery.user_text);
        }
        segments.push({ kind: 'notice', code: 'turn_interrupted' });
        continue;
      }
      if (line._synthetic === 'compact_auto_failed_notice') {
        segments.push({ kind: 'notice', code: 'compact_auto_failed' });
        continue;
      }
      if (line._synthetic === 'compact_notice') {
        segments.push({
          kind: 'notice',
          code: 'compact_complete',
          text: line.display?.text,
        });
        continue;
      }
      if (line._synthetic === 'turn_error_notice') {
        turnFailed = true;
        segments.push({
          kind: 'error',
          text: line.display?.text,
          code: line.display?.error?.code,
          source: line.display?.error?.source,
        });
        continue;
      }
      if (line._synthetic === 'turn_stopped_notice') {
        turnStopped = true;
        segments.push({ kind: 'notice', code: 'turn_stopped_by_user' });
        continue;
      }
      if (!Array.isArray(line.content)) continue;
      for (const block of line.content as Array<Record<string, unknown>>) {
        switch (block.type) {
          case 'text':
            if (typeof block.text === 'string') {
              segments.push({ kind: 'text', text: block.text });
            }
            break;
          case 'thinking':
            if (typeof block.thinking === 'string') {
              segments.push({ kind: 'thought', text: block.thinking });
            }
            break;
          case 'tool_use': {
            const id = block.id as string;
            const result = toolResults.get(id);
            const name = block.name as string;
            segments.push({
              kind: 'tool',
              id,
              name,
              input: previewInput(block.input),
              state: result ? (result.isError ? 'error' : 'success') : 'running',
              resultText: historyToolResultText(name, result?.text),
              ...(result?.fileChanges.length ? { fileChanges: result.fileChanges } : {}),
            });
            break;
          }
        }
      }
    }

    if (!userText && segments.length === 0) continue;
    const writtenTimes = group.flatMap((line) => {
      const value = Date.parse(line.written_at);
      return Number.isFinite(value) ? [value] : [];
    });
    turns.push({
      turnId,
      userText,
      ...(userContext !== undefined ? { userContext } : {}),
      ...(userSteeringIds ? { userSteeringIds } : {}),
      userMessages,
      segments,
      stopReason: turnFailed ? 'error' : turnStopped ? 'cancelled' : 'end_turn',
      ...(writtenTimes.length > 0
        ? {
            startedAt: Math.min(...writtenTimes),
            endedAt: Math.max(...writtenTimes),
          }
        : {}),
    });
  }
  return turns;
}

function stripHarnessMessages(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const stripped = text
    .replace(/\n?\s*<harness-messages>[\s\S]*?<\/harness-messages>\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return stripped.length > 0 ? stripped : undefined;
}

function manualCompactNoticeText(
  beforeTokens: number,
  afterTokens: number,
): string {
  const saved = beforeTokens > 0
    ? Math.max(0, Math.round((1 - afterTokens / beforeTokens) * 100))
    : 0;
  return `Context compacted: ${beforeTokens.toLocaleString('en-US')} → ${afterTokens.toLocaleString('en-US')} tokens (~${saved}% smaller).`;
}

function historyToolResultText(
  toolName: string,
  text: string | undefined,
): string | undefined {
  if (toolName !== REQUEST_USER_INPUT_TOOL_NAME || text === undefined) {
    return text;
  }
  try {
    return summarizeRequestUserInputResult(JSON.parse(text)) ?? text;
  } catch {
    return text;
  }
}

function previewInput(input: unknown): string {
  if (!input) return '';
  try {
    const s = JSON.stringify(input);
    return s.length > 120 ? s.slice(0, 117) + '…' : s;
  } catch {
    return String(input);
  }
}

function requireExtString(
  params: Record<string, unknown>,
  field: string,
): string {
  const value = params[field];
  if (typeof value !== 'string' || value === '') {
    throw RequestError.invalidParams({ field, reason: 'required string' });
  }
  return value;
}

function requestNonceFrom(
  meta: Record<string, unknown> | null | undefined,
): string | undefined {
  const a5 = asRecord(meta?.['_a5']);
  const value = a5?.['request_nonce'];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function displayTextFrom(
  meta: Record<string, unknown> | null | undefined,
): string | undefined {
  const a5 = asRecord(meta?.['_a5']);
  const value = a5?.['display_text'];
  return typeof value === 'string' ? value.trim() : undefined;
}

function displayContextFrom(
  meta: Record<string, unknown> | null | undefined,
): Record<string, unknown> | undefined {
  const a5 = asRecord(meta?.['_a5']);
  return asRecord(a5?.['display_context']);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
