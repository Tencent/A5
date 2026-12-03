import type { PermissionRule } from '@a5/sdk';
import type {
  AgentExecutionCompletion,
  AgentExecutionDurability,
} from '../agent-execution/index.js';
import type { HarnessServices } from '../services.js';
import { prefixedId, uuid } from '../../shared/ids.js';
import { ProposalStore } from './store.js';
import type { AnalysisRunRecord } from './types.js';
import { ProposalSynthesisAttempt } from './synthesis-session.js';

export type ProposalSchedulerOperation =
  | 'close_aci_epoch'
  | 'drain_capacity'
  | 'analyze'
  | 'expire_sweep';

export interface ProposalEngineOptions {
  workspaceId: string;
  store: ProposalStore;
  services: HarnessServices;
  now?: () => number;
}

/**
 * Workspace-scoped coordinator. Durable truth stays in ProposalStore;
 * synthesis runs in the daemon-global background Agent execution lane with a
 * per-attempt exact-name/provider tool capability.
 */
export class ProposalEngine {
  private readonly now: () => number;
  private readonly dispatching = new Set<string>();
  private closed = false;

  constructor(private readonly options: ProposalEngineOptions) {
    this.now = options.now ?? (() => Date.now());
    options.store.on('state_changed', () => this.reconcile(this.store.getScheduleState(), true));
    this.reconcile(options.store.getScheduleState(), true);
  }

  get store(): ProposalStore {
    return this.options.store;
  }

  async recover(): Promise<void> {
    const active = this.store.getActiveAnalysis();
    if (active?.status === 'running') {
      await this.store.recordAnalysisFailure({
        analysisRunId: active.analysis_run_id,
        code: 'DAEMON_RESTARTED',
        summary: 'running Proposal analysis was interrupted by daemon restart',
        durationMs: active.started_at
          ? Math.max(0, this.now() - Date.parse(active.started_at))
          : 0,
        stopReason: 'daemon_restarted',
      });
    }
    for await (const command of this.store.recoverableCommands()) {
      try {
        if (
          command.target_kind === 'legacy' &&
          command.run_id &&
          (command.state === 'legacy_accept_pending' || command.legacy_sync_pending)
        ) {
          const finalized = await this.store.finalizeRunCommand(command.command_id, {
            admitted: true,
            runId: command.run_id,
          });
          if (finalized.legacy_sync_pending) {
            await this.options.services.reportError(
              new Error(`legacy Proposal file sync remains pending: ${finalized.legacy_sync_error_code}`),
              {
                kind: 'source',
                workspaceId: this.options.workspaceId,
                fields: {
                  operation: 'proposal_legacy_file_sync',
                  command_id: command.command_id,
                  proposal_id: command.proposal_id,
                  attempts: finalized.legacy_sync_attempts,
                  error_code: finalized.legacy_sync_error_code,
                },
              },
            );
          }
          continue;
        }
        const target = await this.options.services.sessions.findMetaById(
          this.options.workspaceId,
          command.target_session_id,
        );
        if (!target) {
          await this.store.finalizeRunCommand(command.command_id, {
            admitted: false,
            errorCode: 'RECOVERY_SESSION_NOT_FOUND',
          });
          continue;
        }
        const query = await this.options.services.runs.queryNonce({
          session_id: command.target_session_id,
          request_nonce: command.stable_run_nonce,
        });
        const receipt = query['receipt'] as { run_id?: unknown } | undefined;
        if (query['status'] === 'accepted' && typeof receipt?.run_id === 'string') {
          await this.store.finalizeRunCommand(command.command_id, {
            admitted: true,
            runId: receipt.run_id,
          });
        } else {
          await this.store.finalizeRunCommand(command.command_id, {
            admitted: false,
            errorCode: 'RECOVERY_NOT_ADMITTED',
          });
        }
      } catch (error) {
        await this.options.services.reportError(error, {
          kind: 'source',
          workspaceId: this.options.workspaceId,
          fields: {
            operation: 'proposal_run_reconcile',
            command_id: command.command_id,
          },
        });
      }
    }
    this.reconcile(this.store.getScheduleState(), true);
  }

  async handleWake(operation: ProposalSchedulerOperation): Promise<void> {
    if (this.closed) return;
    switch (operation) {
      case 'close_aci_epoch':
        await this.store.closeAciEpoch();
        break;
      case 'expire_sweep':
        await this.store.expireSweep();
        break;
      case 'drain_capacity':
        await this.store.drainCapacity();
        break;
      case 'analyze':
        await this.handleAnalyzeWake();
        break;
    }
    // A capacity wait is event-driven. This wake must be removed after a no-op
    // drain instead of immediately scheduling itself again at `now`.
    this.reconcile(this.store.getScheduleState(), false);
  }

  close(): void {
    this.closed = true;
    this.options.services.scheduler.unregisterCoreProposalWorkspace(
      this.options.workspaceId,
    );
  }

  private async handleAnalyzeWake(): Promise<void> {
    let run = this.store.getActiveAnalysis();
    if (run?.status === 'capacity_wait') {
      await this.store.drainCapacity();
      return;
    }
    if (run?.status === 'retry_wait') {
      if (run.retry_not_before && Date.parse(run.retry_not_before) > this.now()) return;
    } else if (run?.status === 'running') {
      return;
    }
    if (!run) {
      run = await this.store.claimAnalysis();
      if (!run) return;
    }
    if (this.dispatching.has(run.analysis_run_id)) return;
    this.dispatching.add(run.analysis_run_id);
    try {
      this.store.verifyAnalysisClaim(run.analysis_run_id);
      await this.dispatchAttempt(run);
    } catch (error) {
      await this.recordDispatchFailureIfClaimed(run, error);
    } finally {
      this.dispatching.delete(run.analysis_run_id);
    }
  }

  private async dispatchAttempt(
    run: AnalysisRunRecord,
  ): Promise<void> {
    const workspaceRoot = this.options.services.workspaces.rootById(
      this.options.workspaceId,
    );
    const attempt = new ProposalSynthesisAttempt({
      services: this.options.services,
      workspaceId: this.options.workspaceId,
      workspaceRoot,
      store: this.store,
      evidence: this.store.getAnalysisBatch(run.analysis_run_id),
      run,
    });
    const attemptNo = run.attempt_count + 1;
    const sessionId = uuid();
    const executionRunId = prefixedId('run');
    const durability: AgentExecutionDurability = {
      commitAdmission: async () => {
        this.store.verifyAnalysisClaim(run.analysis_run_id);
        await this.store.startAnalysisAttempt(run.analysis_run_id, sessionId);
      },
      updateRuntime: async () => undefined,
      commitTerminal: async (completion) => {
        await this.commitAttemptTerminal(run, attemptNo, attempt, completion);
      },
    };
    const handle = await this.options.services.agentExecutions.submit(
      {
        run_id: executionRunId,
        session_id: sessionId,
        workspace_id: this.options.workspaceId,
        origin: { kind: 'internal', feature: 'proposal_synthesis' },
        lane: 'internal',
        initial_messages: attempt.initialMessages,
        system_context: {
          base: attempt.systemPrompt,
          plugin_contributions: [],
          user_customization: '',
          final_assembled: attempt.systemPrompt,
          assembled_at: new Date(this.now()).toISOString(),
        },
        permission_ceiling: proposalPermissionCeiling(),
        workspace_may_be_modified: false,
        budget: { deadline_ms: 10 * 60_000, max_tool_calls: 34 },
        model_token_budget_mode: 'hard',
        title: 'Core Proposal synthesis',
        tool_profile: attempt.profile,
      },
      durability,
    );
    void handle.completion
      .then(() => this.reconcile(this.store.getScheduleState(), false))
      .catch((error) => this.options.services.reportError(error, {
        kind: 'source',
        workspaceId: this.options.workspaceId,
        fields: {
          operation: 'proposal_analysis_completion',
          analysis_run_id: run.analysis_run_id,
          execution_run_id: executionRunId,
        },
      }));
  }

  private async commitAttemptTerminal(
    run: AnalysisRunRecord,
    attemptNo: number,
    attempt: ProposalSynthesisAttempt,
    completion: AgentExecutionCompletion,
  ): Promise<void> {
    const state = attempt.snapshot();
    const model = this.options.services.config?.llm
      ? {
          provider: this.options.services.config.llm.provider,
          model: this.options.services.config.llm.model,
        }
      : undefined;
    const usage = { input_tokens: completion.usage.model_tokens };
    if (completion.status === 'completed' && state.submission && !state.failure) {
      try {
        await this.store.commitSynthesis({
          analysisRunId: run.analysis_run_id,
          attemptNo,
          submitted: state.submission,
          validation: state.validation,
          supportingRefs: state.supportingRefs,
          ...(model ? { model } : {}),
          usage,
          durationMs: completion.usage.elapsed_ms,
          stopReason: completion.stop_reason,
        });
      } catch (error) {
        await this.store.recordAnalysisFailure({
          analysisRunId: run.analysis_run_id,
          code: 'SYNTHESIS_COMMIT_FAILED',
          summary: error instanceof Error ? error.message : String(error),
          durationMs: completion.usage.elapsed_ms,
          stopReason: completion.stop_reason ?? 'durability_commit_failed',
        });
      }
      return;
    }
    const failure = state.failure ?? {
      code:
        completion.status === 'completed'
          ? 'MISSING_TERMINAL_SUBMISSION'
          : 'PROPOSAL_AGENT_FAILED',
      summary:
        completion.error?.message ??
        (completion.status === 'completed'
          ? 'Proposal agent ended without an accepted terminal submission'
          : `Proposal agent ended with ${completion.status}`),
    };
    await this.store.recordAnalysisFailure({
      analysisRunId: run.analysis_run_id,
      code: failure.code,
      summary: failure.summary,
      durationMs: completion.usage.elapsed_ms,
      validationErrors: state.validation.errors,
      validationRepairUsed: state.validation.repair_used,
      supportingRefs: state.supportingRefs,
      ...(model ? { model } : {}),
      usage,
      stopReason: completion.stop_reason,
    });
  }

  private async recordDispatchFailureIfClaimed(
    run: AnalysisRunRecord,
    error: unknown,
  ): Promise<void> {
    const current = this.store.getActiveAnalysis();
    if (!current || current.analysis_run_id !== run.analysis_run_id) return;
    if (current.status === 'queued' || current.status === 'retry_wait') {
      await this.store.startAnalysisAttempt(run.analysis_run_id);
    } else if (current.status !== 'running') {
      return;
    }
    await this.store.recordAnalysisFailure({
      analysisRunId: run.analysis_run_id,
      code: errorCode(error),
      summary: error instanceof Error ? error.message : String(error),
      durationMs: 0,
      stopReason: 'dispatch_failed',
    });
  }

  private reconcile(
    snapshot: ReturnType<ProposalStore['getScheduleState']>,
    capacitySignal = false,
  ): void {
    if (this.closed || !this.options.services.scheduler) return;
    const active = snapshot.active_analysis;
    const now = new Date(this.now()).toISOString();
    this.options.services.scheduler.reconcileCoreProposalWorkspace(
      this.options.workspaceId,
      {
        close_aci_epoch: snapshot.aci_epoch?.close_due_at ?? null,
        expire_sweep: snapshot.engine_state.next_expiry_due ?? null,
        drain_capacity:
          capacitySignal && active?.status === 'capacity_wait' ? now : null,
        analyze:
          active?.status === 'retry_wait'
            ? active.retry_not_before ?? now
            : active?.status === 'queued'
              ? now
              : snapshot.engine_state.next_due ?? null,
      },
    );
  }
}


function proposalPermissionCeiling(): PermissionRule[] {
  return [
    'read',
    'memory_list',
    'memory_search',
    'memory_read',
    'workspace_wiki_page_list',
    'workspace_wiki_tag_list',
    'workspace_wiki_page_read',
    'read_evidence_ref',
    'search_workspace',
    'search_proposal_history',
    'read_proposal_history',
    'submit_proposal_synthesis',
  ].map((pattern) => ({ effect: 'allow', pattern }));
}

function errorCode(error: unknown): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return error.code;
  }
  return 'PROPOSAL_ANALYSIS_DISPATCH_FAILED';
}
