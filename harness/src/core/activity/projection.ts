import {
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import {
  sanitizeActivityFailure,
  activityHistoryPolicy,
  isActivityTimestamp,
  isActivityDisplay,
} from '@a5/sdk';
import type {
  ActivityControl,
  ActivityKind,
  ActivityProjectionDiagnostic,
  ActivityState,
  SemanticActivitySnapshotV1,
  SemanticActivityWorkUnitV1,
} from '@a5/sdk';
import type { ProposalRecord } from '../acp/handlers/proposals.js';
import type { HarnessServices } from '../services.js';
import { DIGEST_SOURCE_PAGE_SIZE } from '../content-digest/activity.js';
import type {
  ScheduledAgentRunSummary,
  ScheduledAgentTaskSummary,
} from '../scheduler/agent/types.js';
import type { RunSnapshot } from '../run/types.js';
import type { SubagentSnapshot } from '../subagent/types.js';

const MAX_ACTIVITY_TEXT = 360;
const ACTIVITY_COMMAND_SECRET = randomBytes(32);

const ACTIVITY_STATES = new Set<ActivityState>([
  'queued',
  'running',
  'waiting_for_user',
  'finalizing',
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'skipped',
]);

const ACTIVITY_KINDS = new Set<ActivityKind>([
  'wiki_update',
  'memory_prefetch',
  'memory_extraction',
  'proposal_analysis',
  'scheduled_task_run',
  'subagent',
  'content_digest',
  'autodream',
  'semantic_rebuild',
]);

const TERMINAL_STATES = new Set<ActivityState>([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'skipped',
]);

const TERMINAL_CONVERGENCE_AUTHORITIES = new Set([
  'rfc0037',
  'rfc0039',
]);

export interface ActivityProjectionInput {
  workspaceId: string;
  /** Injectable clock for deterministic retention checks. */
  now?: number;
  limit?: number;
  runs?: readonly RunSnapshot[];
  scheduledTasks?: readonly ScheduledAgentTaskSummary[];
  scheduledRuns?: readonly ScheduledAgentRunSummary[];
  proposals?: readonly ProposalRecord[];
  subagents?: readonly SubagentSnapshot[];
  pluginUnits?: readonly SemanticActivityWorkUnitV1[];
  digestUnits?: readonly SemanticActivityWorkUnitV1[];
  diagnostics?: readonly ActivityProjectionDiagnostic[];
}

export async function loadScheduledActivitySource(
  services: HarnessServices,
  workspaceId: string,
): Promise<{
  tasks: ScheduledAgentTaskSummary[];
  runs: ScheduledAgentRunSummary[];
}> {
  const actor = { kind: 'user' as const, client: 'other_acp' as const };
  const taskPages = await Promise.all(
    (['workspace', 'global'] as const).map(async (scope) => {
      const tasks: ScheduledAgentTaskSummary[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const result = await services.scheduler.commandAgentTask({
          action: 'list',
          task_scope: scope,
          workspace_id: workspaceId,
          actor,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        if (result.action !== 'list') break;
        tasks.push(
          ...result.tasks.filter(
            (task) => task.execution_workspace_id === workspaceId,
          ),
        );
        const next = result.next_cursor;
        if (!next) break;
        if (seenCursors.has(next)) {
          throw new Error('scheduled task pagination repeated a cursor');
        }
        seenCursors.add(next);
        cursor = next;
      } while (cursor);
      return tasks;
    }),
  );
  const tasks = taskPages.flat();
  const runs = (
    await Promise.all(
      tasks.map(async (task) => {
        const items: ScheduledAgentRunSummary[] = [];
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const result = await services.scheduler.commandAgentTask({
            action: 'list_runs',
            task_scope: task.scope,
            workspace_id: workspaceId,
            task_id: task.id,
            actor,
            limit: 100,
            ...(cursor ? { cursor } : {}),
          });
          if (result.action !== 'list_runs') break;
          items.push(...result.runs);
          const next = result.next_cursor;
          if (!next) break;
          if (seenCursors.has(next)) {
            throw new Error('scheduled run pagination repeated a cursor');
          }
          seenCursors.add(next);
          cursor = next;
        } while (cursor);
        return items;
      }),
    )
  ).flat();
  return { tasks, runs };
}

export interface ActivityCommandContext {
  workspace_id: string;
  authority: string;
  source_id: string;
  command_ref: string;
  parent_session_id?: string;
}

export function projectActivitySnapshot(
  input: ActivityProjectionInput,
): SemanticActivitySnapshotV1 {
  const candidates: unknown[] = [
    ...projectScheduledTasks(
      input.workspaceId,
      input.scheduledTasks ?? [],
      input.scheduledRuns ?? [],
      input.runs ?? [],
    ),
    ...(input.subagents ?? []).flatMap((record) => {
      const unit = projectSubagent(input.workspaceId, record);
      return unit ? [unit] : [];
    }),
    ...(input.pluginUnits ?? []),
    ...(input.digestUnits ?? []),
    ...(input.proposals ?? []).flatMap((proposal) => {
      const unit = projectLegacyScheduledNotification(input.workspaceId, proposal);
      return unit ? [unit] : [];
    }),
  ];
  const diagnostics = [...(input.diagnostics ?? [])];
  const units = candidates.flatMap((candidate) => {
    const reason = validateUnit(input.workspaceId, candidate);
    if (!reason) return [candidate as SemanticActivityWorkUnitV1];
    const identity = isRecord(candidate) && isRecord(candidate['identity'])
      ? candidate['identity']
      : null;
    diagnostics.push({
      authority:
        identity && typeof identity['authority'] === 'string'
          ? identity['authority']
          : 'unknown',
      ...(identity && typeof identity['id'] === 'string'
        ? { source_id: identity['id'] }
        : {}),
      reason,
    });
    return [];
  });
  const merged = mergeOwnedUnits(units);
  applyRunOverlays(merged, input.runs ?? []);
  const policy = activityHistoryPolicy();
  const cutoff = (input.now ?? Date.now()) - policy.maxAgeMs;
  const limit = normalizeLimit(input.limit);
  const selected = [...merged.values()]
    .filter((unit) => {
      const timestamp = unit.finished_at ?? unit.started_at;
      return timestamp ? Date.parse(timestamp) >= cutoff : !TERMINAL_STATES.has(unit.state);
    })
    .sort(compareUnits)
    .slice(0, limit);
  const expiries = selected.flatMap((unit) => {
    const timestamp = unit.finished_at ?? unit.started_at;
    return timestamp ? [Date.parse(timestamp) - cutoff + 1] : [];
  });
  return {
    workspace_id: input.workspaceId,
    units: selected,
    diagnostics,
    ...(expiries.length > 0 ? { refresh_after_ms: Math.min(...expiries) } : {}),
  };
}

function projectScheduledTasks(
  workspaceId: string,
  tasks: readonly ScheduledAgentTaskSummary[],
  runs: readonly ScheduledAgentRunSummary[],
  lifecycleRuns: readonly RunSnapshot[],
): SemanticActivityWorkUnitV1[] {
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const lifecycleRunByOccurrence = new Map(
    lifecycleRuns.flatMap((run) =>
      run.external_run_id ? [[run.external_run_id, run] as const] : [],
    ),
  );
  return runs.flatMap((run) => {
    const task = taskById.get(run.task_id);
    if (!task || task.execution_workspace_id !== workspaceId) return [];
    if (!ACTIVITY_STATES.has(run.status)) return [];
    const lifecycleRun = lifecycleRunByOccurrence.get(run.id);
    const lifecycleRunId = lifecycleRun?.run_id;
    const sessionId = run.session_id ?? lifecycleRun?.session_id;
    const controls: ActivityControl[] = [];
    if (run.status === 'queued' || run.status === 'running') {
      controls.push({
        kind: 'cancel',
        command_ref: commandRef({
          action: 'cancel_scheduled_run',
          workspace_id: workspaceId,
          task_scope: task.scope,
          task_id: task.id,
          run_id: run.id,
        }),
      });
    }
    const terminalSummary =
      run.status === 'completed'
        ? 'The scheduled task completed.'
        : run.status === 'failed'
          ? 'The scheduled task could not be completed.'
          : run.status === 'cancelled'
            ? 'The scheduled task was cancelled.'
            : run.status === 'interrupted'
              ? 'The scheduled task was interrupted.'
              : run.status === 'skipped'
                ? skippedSummary(run.skipped_reason)
                : null;
    const sourceDisplayCode = run.status === 'skipped'
      ? ({ misfire: 'activity.task.skipMisfire', overlap: 'activity.task.skipOverlap',
          task_disabled: 'activity.task.skipDisabled', rate_limit: 'activity.task.skipRateLimit' } as Record<string, string>)[run.skipped_reason ?? '']
        ?? 'activity.task.skipped'
      : `activity.task.${run.status}`;
    const sourceSummary = run.output_preview?.trim() ||
      (run.error
        ? sanitizeActivityFailure(
            run.error.message,
            'The scheduled task could not be completed.',
          )
        : undefined) ||
      terminalSummary ||
      task.description?.trim() ||
      (run.status === 'queued'
        ? 'Waiting for capacity to run this scheduled task.'
        : 'Working on the scheduled task now.');
    return [{
      schema_version: 1,
      workspace_id: workspaceId,
      identity: { authority: 'rfc0037', id: run.id },
      kind: 'scheduled_task_run',
      title: boundedText(`Scheduled task: ${task.name}`),
      display: {
        title: { code: 'activity.taskTitle', params: { name: boundedText(task.name) } },
        ...(!task.description?.trim() && !run.output_preview?.trim() && !run.error
          ? { summary: { code: sourceDisplayCode },
              ...(terminalSummary ? { outcome: { code: sourceDisplayCode } } : {}) }
          : !run.output_preview?.trim() && !run.error && terminalSummary
            ? { outcome: { code: sourceDisplayCode } } : {}),
      },
      summary: boundedText(task.description?.trim() || sourceSummary),
      state: run.status,
      ...(terminalSummary
        ? {
            outcome: {
              code: run.status,
              summary: boundedText(sourceSummary),
            },
          }
        : {}),
      started_at: run.started_at ?? run.queued_at,
      ...(run.finished_at ? { finished_at: run.finished_at } : {}),
      ...(lifecycleRunId ? { lifecycle_run_id: lifecycleRunId } : {}),
      ...(sessionId
        ? {
            target: {
              kind: 'scheduled_task',
              scope: task.scope,
              task_id: task.id,
              run_id: run.id,
              session_id: sessionId,
            },
          }
        : {}),
      ...(controls.length > 0 ? { controls } : {}),
      durability: 'source_durable',
    }];
  });
}

function projectSubagent(
  workspaceId: string,
  child: SubagentSnapshot,
): SemanticActivityWorkUnitV1 | null {
  if (!ACTIVITY_STATES.has(child.status)) return null;
  const title = child.task_preview.trim();
  if (!title) return null;
  const terminal = TERMINAL_STATES.has(child.status);
  const hasTerminalResult =
    terminal &&
    child.session_id !== null &&
    child.result_target?.parent_session_id === child.parent_session_id &&
    child.result_target.run_id === child.run_id;
  const rawSummary =
    child.status === 'failed'
      ? sanitizeActivityFailure(
          child.error?.message,
          'The subtask could not be completed.',
        )
      : child.final_text?.trim();
  const summary = rawSummary ||
    (child.session_id === null && terminal
      ? 'The subtask finished; its detailed transcript is no longer available.'
      : child.status === 'queued'
        ? 'Waiting for capacity to start this subtask.'
        : child.status === 'running'
          ? child.workspace_may_be_modified
            ? 'Working on the subtask; workspace files may be updated.'
            : 'Working on the subtask.'
          : child.status === 'finalizing'
            ? 'Saving the subtask result.'
            : child.status === 'completed'
              ? 'The subtask completed.'
              : child.status === 'failed'
                ? 'The subtask could not be completed.'
                : child.status === 'cancelled'
                  ? 'The subtask was cancelled.'
                  : 'The subtask was interrupted.');
  const controls: ActivityControl[] = [];
  if (!terminal) {
    controls.push({
      kind: 'cancel',
      command_ref: commandRef({
        action: 'cancel_subagent',
        workspace_id: workspaceId,
        parent_session_id: child.parent_session_id,
        run_id: child.run_id,
      }),
    });
  } else if (child.session_id) {
    controls.push({
      kind: 'prune',
      command_ref: commandRef({
        action: 'prune_subagent',
        workspace_id: workspaceId,
        parent_session_id: child.parent_session_id,
        run_id: child.run_id,
        session_id: child.session_id,
      }),
    });
  }
  return {
    schema_version: 1,
    workspace_id: workspaceId,
    identity: { authority: 'rfc0039', id: child.run_id },
    kind: 'subagent',
    title: boundedText(`Subtask: ${title}`),
    display: {
      title: { code: 'activity.subtaskTitle', params: { name: boundedText(title) } },
      ...(!rawSummary ? {
        summary: { code: child.session_id === null && terminal ? 'activity.subtask.pruned' :
          child.status === 'running' && child.workspace_may_be_modified ? 'activity.subtask.modifying' :
          `activity.subtask.${child.status}` },
        ...(terminal ? { outcome: { code: child.session_id === null ? 'activity.subtask.pruned' : `activity.subtask.${child.status}` } } : {}),
      } : {}),
    },
    summary: boundedText(summary),
    state: child.status,
    ...(terminal
      ? {
          outcome: {
            code: child.status,
            summary: boundedText(summary),
          },
        }
      : {}),
    started_at: child.started_at ?? child.created_at,
    ...(child.ended_at ? { finished_at: child.ended_at } : {}),
    lifecycle_run_id: child.run_id,
    ...(hasTerminalResult
      ? {
          target: {
            kind: 'subagent_result',
            parent_session_id: child.parent_session_id,
            run_id: child.run_id,
          },
        }
      : {}),
    ...(controls.length > 0 ? { controls } : {}),
    durability: 'source_durable',
  };
}

function projectLegacyScheduledNotification(
  workspaceId: string,
  proposal: ProposalRecord,
): SemanticActivityWorkUnitV1 | null {
  const producer = isRecord(proposal['producer'])
    ? proposal['producer']
    : null;
  const runRef = isRecord(proposal['run_ref'])
    ? proposal['run_ref']
    : null;
  const coreNotification =
    proposal['kind'] === 'notification' &&
    producer?.['kind'] === 'core' &&
    producer['id'] === 'scheduler' &&
    proposal['notification_type'] === 'scheduled_run_terminal' &&
    runRef !== null;
  const actions = Array.isArray(proposal['actions'])
    ? proposal['actions'].filter(isRecord)
    : [];
  const legacyOpen = actions.find(
    (action) =>
      action['type'] === 'open_session' &&
      isRecord(action['payload']),
  );
  const legacyPayload = legacyOpen && isRecord(legacyOpen['payload'])
    ? legacyOpen['payload']
    : null;
  const legacyNotification =
    proposal['source_plugin'] === 'scheduler' &&
    actions.some((action) => action['type'] === 'dismiss') &&
    legacyPayload !== null;
  if (!coreNotification && !legacyNotification) return null;

  const runId = coreNotification
    ? runRef['run_id']
    : legacyPayload?.['run_id'];
  if (typeof runId !== 'string' || !runId) return null;
  const state = (
    coreNotification
      ? runRef['terminal_status']
      : proposal.title
          .match(/ · (Completed|Failed|Cancelled|Interrupted)$/)?.[1]
          ?.toLowerCase()
  ) as ActivityState | undefined;
  if (!state || !TERMINAL_STATES.has(state)) return null;
  const payloadWorkspaceId = legacyPayload?.['workspace_id'];
  const taskId = coreNotification
    ? runRef['task_id']
    : legacyPayload?.['task_id'];
  const sessionId = coreNotification
    ? runRef?.['session_id']
    : legacyPayload?.['session_id'];
  // Notifications are the only surviving source once a run leaves history, so
  // the scope stays optional rather than dropping the session navigation.
  const scope = coreNotification
    ? runRef?.['task_scope']
    : legacyPayload?.['task_scope'];
  const fallback = terminalSummary('scheduled task', state);
  const summary = state === 'failed'
    ? sanitizeActivityFailure(proposal.body, fallback)
    : proposal.body || fallback;
  return {
    schema_version: 1,
    workspace_id:
      typeof payloadWorkspaceId === 'string' && payloadWorkspaceId
        ? payloadWorkspaceId
        : workspaceId,
    identity: { authority: 'legacy-notification', id: runId },
    kind: 'scheduled_task_run',
    title: `Scheduled task: ${proposal.title.replace(
      / · (Completed|Failed|Cancelled|Interrupted)$/,
      '',
    )}`,
    summary: boundedText(summary),
    state,
    outcome: {
      code: state,
      summary: boundedText(summary),
    },
    finished_at: proposal.created_at,
    ...(typeof taskId === 'string' &&
    typeof sessionId === 'string' &&
    sessionId
      ? {
          target: {
            kind: 'scheduled_task',
            ...(scope === 'workspace' || scope === 'global' ? { scope } : {}),
            task_id: taskId,
            run_id: runId,
            session_id: sessionId,
          },
        }
      : {}),
    durability: 'source_durable',
  };
}

function mergeOwnedUnits(
  units: readonly SemanticActivityWorkUnitV1[],
): Map<string, SemanticActivityWorkUnitV1> {
  const merged = new Map<string, SemanticActivityWorkUnitV1>();
  for (const unit of units) {
    const key = canonicalKey(unit);
    const current = merged.get(key);
    if (!current) {
      merged.set(key, cloneUnit(unit));
      continue;
    }
    const unitPriority = sourcePriority(unit);
    const currentPriority = sourcePriority(current);
    const preferred =
      unitPriority === currentPriority
        ? (compareUnits(unit, current) < 0 ? unit : current)
        : unitPriority > currentPriority
          ? unit
          : current;
    const target = preferred.target ?? current.target ?? unit.target;
    merged.set(key, {
      ...cloneUnit(preferred),
      ...(target ? { target } : {}),
      controls: mergeControls(current.controls, unit.controls),
    });
  }
  return merged;
}

function applyRunOverlays(
  units: Map<string, SemanticActivityWorkUnitV1>,
  runs: readonly RunSnapshot[],
): void {
  const byRunId = new Map(
    runs.map((run) => [run.run_id, run]),
  );
  for (const [key, owner] of units) {
    if (!owner.lifecycle_run_id) continue;
    const overlay =
      byRunId.get(owner.lifecycle_run_id) ??
      runs.find((run) => run.external_run_id === owner.lifecycle_run_id);
    if (!overlay || !ACTIVITY_STATES.has(overlay.state as ActivityState)) continue;
    const overlayState = overlay.state as ActivityState;
    const ownerTerminal = TERMINAL_STATES.has(owner.state);
    const overlayTerminal = TERMINAL_STATES.has(overlayState);
    const useOverlay =
      !ownerTerminal &&
      (
        !overlayTerminal ||
        TERMINAL_CONVERGENCE_AUTHORITIES.has(owner.identity.authority)
      );
    if (!useOverlay) continue;
    units.set(key, {
      ...owner,
      state: overlayState,
      started_at: overlay.started_at ?? owner.started_at ?? overlay.admitted_at,
      ...(overlayTerminal && overlay.ended_at
        ? { finished_at: overlay.ended_at }
        : {}),
      ...(overlayTerminal
        ? {
            controls: owner.controls?.filter(
              (control) => control.kind !== 'cancel',
            ),
          }
        : {}),
    });
  }
}

function canonicalKey(unit: SemanticActivityWorkUnitV1): string {
  const authority =
    unit.identity.authority === 'legacy-notification' &&
    unit.kind === 'scheduled_task_run'
      ? 'rfc0037'
      : unit.identity.authority;
  return `${unit.workspace_id}\u0000${authority}\u0000${unit.identity.id}`;
}

function sourcePriority(unit: SemanticActivityWorkUnitV1): number {
  return unit.identity.authority === 'legacy-notification' ? 0 : 1;
}

function compareUnits(
  left: SemanticActivityWorkUnitV1,
  right: SemanticActivityWorkUnitV1,
): number {
  const time = (Date.parse(right.finished_at ?? right.started_at ?? '') || 0) -
    (Date.parse(left.finished_at ?? left.started_at ?? '') || 0);
  return time ||
    left.identity.authority.localeCompare(right.identity.authority) ||
    left.identity.id.localeCompare(right.identity.id);
}

function mergeControls(
  left: ActivityControl[] | undefined,
  right: ActivityControl[] | undefined,
): ActivityControl[] | undefined {
  const byRef = new Map<string, ActivityControl>();
  for (const control of [...(left ?? []), ...(right ?? [])]) {
    byRef.set(control.command_ref, control);
  }
  return byRef.size > 0 ? [...byRef.values()] : undefined;
}

function cloneUnit(
  unit: SemanticActivityWorkUnitV1,
): SemanticActivityWorkUnitV1 {
  return structuredClone(unit);
}

function commandRef(payload: Record<string, unknown>): string {
  const encoded = Buffer.from(
    JSON.stringify({ version: 1, ...payload }),
    'utf8',
  ).toString('base64url');
  const signature = createHmac('sha256', ACTIVITY_COMMAND_SECRET)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${signature}`;
}

export function decodeActivityCommandRef(
  value: string,
): Record<string, unknown> {
  const separator = value.lastIndexOf('.');
  if (separator <= 0 || separator === value.length - 1) {
    throw new Error('invalid Activity command reference');
  }
  const encoded = value.slice(0, separator);
  const supplied = Buffer.from(value.slice(separator + 1), 'base64url');
  const expected = createHmac('sha256', ACTIVITY_COMMAND_SECRET)
    .update(encoded)
    .digest();
  if (
    supplied.length !== expected.length ||
    !timingSafeEqual(supplied, expected)
  ) {
    throw new Error('invalid Activity command reference');
  }
  const decoded = JSON.parse(
    Buffer.from(encoded, 'base64url').toString('utf8'),
  ) as unknown;
  if (!isRecord(decoded) || decoded['version'] !== 1) {
    throw new Error('invalid Activity command reference');
  }
  return decoded;
}

export async function executeActivityCommand(
  services: HarnessServices,
  input: ActivityCommandContext,
): Promise<Record<string, unknown>> {
  const command = decodeActivityCommandRef(input.command_ref);
  if (
    command['workspace_id'] !== input.workspace_id ||
    !commandMatchesSource(input.authority, input.source_id, command)
  ) {
    throw new Error('Activity command reference does not match its source');
  }
  switch (command['action']) {
    case 'cancel_scheduled_run': {
      const taskScope = requireScope(command['task_scope']);
      const taskId = requireString(command, 'task_id');
      const runId = requireString(command, 'run_id');
      const current = await services.scheduler.commandAgentTask({
        action: 'get_run',
        task_scope: taskScope,
        workspace_id: input.workspace_id,
        run_id: runId,
        actor: { kind: 'user', client: 'other_acp' },
      });
      if (
        current.action !== 'get_run' ||
        current.run.task_id !== taskId ||
        (current.run.status !== 'queued' && current.run.status !== 'running')
      ) {
        throw new Error('Activity control is stale');
      }
      return services.scheduler.commandAgentTask({
        action: 'cancel_run',
        task_scope: taskScope,
        workspace_id: input.workspace_id,
        task_id: taskId,
        run_id: runId,
        client_request_id: `activity-${input.source_id}`,
        actor: { kind: 'user', client: 'other_acp' },
      }) as Promise<Record<string, unknown>>;
    }
    case 'cancel_subagent': {
      const parentSessionId = requireString(command, 'parent_session_id');
      const runId = requireString(command, 'run_id');
      if (input.parent_session_id !== parentSessionId) {
        throw new Error('Activity control is outside the visible parent scope');
      }
      const current = await services.subagents.getForOperator(
        input.workspace_id,
        runId,
      );
      if (
        !current ||
        current.parent_session_id !== parentSessionId ||
        TERMINAL_STATES.has(current.status)
      ) {
        throw new Error('Activity control is stale');
      }
      return services.subagents.cancel(
        input.workspace_id,
        parentSessionId,
        runId,
      );
    }
    case 'prune_subagent': {
      const sessionId = requireString(command, 'session_id');
      const parentSessionId = requireString(command, 'parent_session_id');
      const runId = requireString(command, 'run_id');
      if (input.parent_session_id !== parentSessionId) {
        throw new Error('Activity control is outside the visible parent scope');
      }
      const current = await services.subagents.getForOperator(
        input.workspace_id,
        runId,
      );
      if (
        !current ||
        current.parent_session_id !== parentSessionId ||
        current.session_id !== sessionId ||
        !TERMINAL_STATES.has(current.status)
      ) {
        throw new Error('Activity control is stale');
      }
      const sessionHandlers = await import('../acp/handlers/session.js');
      const result = await sessionHandlers.handleDelete(services, {
        workspace_id: input.workspace_id,
        session_id: sessionId,
        hard: true,
      });
      if (result['deleted'] !== true) {
        throw new Error(
          typeof result['reason'] === 'string'
            ? result['reason']
            : 'Activity prune was rejected',
        );
      }
      return result;
    }
    case 'dismiss_proposal': {
      const proposalId = requireString(command, 'proposal_id');
      const proposalHandlers = await import('../acp/handlers/proposals.js');
      const current = await proposalHandlers.handleGet(services, {
        workspace_id: input.workspace_id,
        proposal_id: proposalId,
      });
      const proposal = current['proposal'];
      const producer =
        isRecord(proposal) && isRecord(proposal['producer'])
          ? proposal['producer']
          : null;
      const runRef =
        isRecord(proposal) && isRecord(proposal['run_ref'])
          ? proposal['run_ref']
          : null;
      const coreNotification =
        isRecord(proposal) &&
        proposal['kind'] === 'notification' &&
        producer?.['kind'] === 'core' &&
        producer['id'] === 'scheduler' &&
        proposal['notification_type'] === 'scheduled_run_terminal' &&
        runRef?.['run_id'] === input.source_id;
      const legacyNotification =
        isRecord(proposal) &&
        Array.isArray(proposal['actions']) &&
        proposal['actions'].some(
          (action) =>
            isRecord(action) &&
            action['type'] === 'open_session' &&
            isRecord(action['payload']) &&
            action['payload']['run_id'] === input.source_id,
        );
      if (
        !isRecord(proposal) ||
        proposal['status'] !== 'inbox' ||
        (!coreNotification && !legacyNotification)
      ) {
        throw new Error('Activity control is stale');
      }
      return proposalHandlers.handleAct(services, {
        workspace_id: input.workspace_id,
        proposal_id: proposalId,
        action: 'dismiss',
      });
    }
    default:
      throw new Error('unsupported Activity command');
  }
}

function commandMatchesSource(
  authority: string,
  sourceId: string,
  command: Record<string, unknown>,
): boolean {
  if (authority === 'rfc0037') {
    return (
      (command['action'] === 'cancel_scheduled_run' &&
        command['run_id'] === sourceId) ||
      command['action'] === 'dismiss_proposal'
    );
  }
  if (authority === 'legacy-notification') {
    return command['action'] === 'dismiss_proposal';
  }
  if (authority === 'rfc0039') {
    return (
      (command['action'] === 'cancel_subagent' ||
        command['action'] === 'prune_subagent') &&
      command['run_id'] === sourceId
    );
  }
  return false;
}

function requireString(
  value: Record<string, unknown>,
  key: string,
): string {
  const candidate = value[key];
  if (typeof candidate !== 'string' || !candidate) {
    throw new Error(`invalid Activity command field: ${key}`);
  }
  return candidate;
}

function requireScope(value: unknown): 'workspace' | 'global' {
  if (value !== 'workspace' && value !== 'global') {
    throw new Error('invalid Activity command task scope');
  }
  return value;
}

function skippedSummary(reason: string | undefined): string {
  switch (reason) {
    case 'misfire':
      return 'The scheduled time was missed, so this occurrence was skipped.';
    case 'overlap':
      return 'Another occurrence was already running, so this one was skipped.';
    case 'task_disabled':
      return 'The task was disabled before this occurrence could run.';
    case 'rate_limit':
      return 'The task was skipped to respect the run rate limit.';
    default:
      return 'The scheduled task was skipped.';
  }
}

function terminalSummary(
  subject: string,
  state: ActivityState,
): string {
  switch (state) {
    case 'completed':
      return `The ${subject} completed.`;
    case 'failed':
      return `The ${subject} could not be completed.`;
    case 'cancelled':
      return `The ${subject} was cancelled.`;
    case 'interrupted':
      return `The ${subject} was interrupted.`;
    case 'skipped':
      return `The ${subject} was skipped.`;
    default:
      return `The ${subject} is in progress.`;
  }
}

function boundedText(value: string): string {
  const normalized = value.replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length <= MAX_ACTIVITY_TEXT) return normalized;
  return `${normalized.slice(0, MAX_ACTIVITY_TEXT - 1).trimEnd()}…`;
}

function normalizeLimit(limit: number | undefined): number {
  const maximum = activityHistoryPolicy().limit;
  if (!Number.isFinite(limit)) return maximum;
  return Math.max(1, Math.min(maximum, Math.floor(limit!)));
}

function validateUnit(
  workspaceId: string,
  candidate: unknown,
): ActivityProjectionDiagnostic['reason'] | null {
  if (!isRecord(candidate)) return 'invalid_projection';
  const identity = candidate['identity'];
  if (!isRecord(identity)) return 'invalid_projection';
  const state = candidate['state'];
  if (
    typeof state === 'string' &&
    !ACTIVITY_STATES.has(state as ActivityState)
  ) {
    return 'unsupported_status';
  }
  if (
    (candidate['display'] !== undefined && !isActivityDisplay(candidate['display'])) ||
    candidate['schema_version'] !== 1 ||
    candidate['workspace_id'] !== workspaceId ||
    typeof identity['authority'] !== 'string' ||
    identity['authority'].length === 0 ||
    identity['authority'].length > 120 ||
    typeof identity['id'] !== 'string' ||
    identity['id'].length === 0 ||
    identity['id'].length > 240 ||
    typeof candidate['kind'] !== 'string' ||
    !ACTIVITY_KINDS.has(candidate['kind'] as ActivityKind) ||
    typeof candidate['title'] !== 'string' ||
    !candidate['title'].trim() ||
    candidate['title'].length > MAX_ACTIVITY_TEXT ||
    /[\u0000-\u001f\u007f]/.test(candidate['title']) ||
    typeof candidate['summary'] !== 'string' ||
    !candidate['summary'].trim() ||
    candidate['summary'].length > MAX_ACTIVITY_TEXT ||
    /[\u0000-\u001f\u007f]/.test(candidate['summary']) ||
    (
      (state === 'failed' || state === 'interrupted') &&
      candidate['outcome'] === undefined &&
      !safeActivityFailureText(candidate['summary'])
    ) ||
    typeof state !== 'string' ||
    (candidate['durability'] !== 'live_only' &&
      candidate['durability'] !== 'source_durable') ||
    (candidate['lifecycle_run_id'] !== undefined &&
      (
        typeof candidate['lifecycle_run_id'] !== 'string' ||
        !candidate['lifecycle_run_id']
      )) ||
    !validOptionalTimestamp(candidate['started_at']) ||
    !validOptionalTimestamp(candidate['finished_at']) ||
    (candidate['outcome'] !== undefined &&
      (
        !isRecord(candidate['outcome']) ||
        typeof candidate['outcome']['code'] !== 'string' ||
        !candidate['outcome']['code'] ||
        typeof candidate['outcome']['summary'] !== 'string' ||
        !candidate['outcome']['summary'].trim() ||
        candidate['outcome']['summary'].length > MAX_ACTIVITY_TEXT ||
        /[\u0000-\u001f\u007f]/.test(candidate['outcome']['summary']) ||
        (
          (state === 'failed' || state === 'interrupted') &&
          !safeActivityFailureText(candidate['outcome']['summary'])
        )
      )) ||
    (candidate['target'] !== undefined &&
      (
        !isRecord(candidate['target']) ||
        !validTarget(
          candidate['target'] as unknown as NonNullable<
            SemanticActivityWorkUnitV1['target']
          >,
          candidate['kind'] === 'content_digest' && identity['authority'] === 'content-digest'
            ? DIGEST_SOURCE_PAGE_SIZE
            : 100,
        )
      )) ||
    (candidate['removed_memories'] !== undefined &&
      (candidate['kind'] !== 'memory_extraction' ||
        !validMemoryItems(candidate['removed_memories']))) ||
    (candidate['unavailable_memories'] !== undefined &&
      (candidate['kind'] !== 'memory_extraction' ||
        !validMemoryItems(candidate['unavailable_memories']))) ||
    (candidate['controls'] !== undefined &&
      (
        !Array.isArray(candidate['controls']) ||
        candidate['controls'].some(
          (control) =>
            !isRecord(control) ||
            !['cancel', 'retry', 'prune', 'dismiss'].includes(
              String(control['kind']),
            ) ||
            typeof control['command_ref'] !== 'string' ||
            !control['command_ref'] ||
            control['command_ref'].length > 2048 ||
            !controlAllowed(
              String(identity['authority']),
              String(control['kind']),
            ),
        )
      ))
  ) {
    return 'invalid_projection';
  }
  return null;
}

function safeActivityFailureText(value: string): boolean {
  return sanitizeActivityFailure(value, '') !== '';
}

function validOptionalTimestamp(value: unknown): boolean {
  return value === undefined || isActivityTimestamp(value);
}

function controlAllowed(authority: string, kind: string): boolean {
  if (authority === 'rfc0037') return kind === 'cancel';
  if (authority === 'legacy-notification') return kind === 'dismiss';
  if (authority === 'rfc0039') {
    return kind === 'cancel' || kind === 'prune';
  }
  return false;
}

function validMemoryItems(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.length <= 100 &&
    value.every((item) => isRecord(item) &&
      (item['scope'] === 'workspace' || item['scope'] === 'user') &&
      typeof item['path'] === 'string' && item['path'].length > 0 &&
      !/[\u0000-\u001f\u007f]/.test(item['path']));
}

function validTarget(
  target: NonNullable<SemanticActivityWorkUnitV1['target']>,
  maxContextNodes = 100,
): boolean {
  switch (target.kind) {
    case 'wiki':
      return (
        target.revision === undefined ||
        typeof target.revision === 'string'
      ) && (
        target.page_ids === undefined ||
        (
          Array.isArray(target.page_ids) &&
          target.page_ids.length <= 100 &&
          target.page_ids.every((id) => typeof id === 'string' && id.length > 0)
        )
      );
    case 'scheduled_task':
      return (
        (target.scope === undefined ||
          target.scope === 'workspace' ||
          target.scope === 'global') &&
        typeof target.task_id === 'string' &&
        target.task_id.length > 0 &&
        (target.run_id === undefined ||
          (typeof target.run_id === 'string' && target.run_id.length > 0)) &&
        (target.session_id === undefined ||
          (typeof target.session_id === 'string' && target.session_id.length > 0))
      );
    case 'subagent_result':
      return (
        typeof target.parent_session_id === 'string' &&
        target.parent_session_id.length > 0 &&
        typeof target.run_id === 'string' &&
        target.run_id.length > 0
      );
    case 'memory':
      return validMemoryItems(target.items);
    case 'context':
      return (
        Array.isArray(target.node_ids) &&
        target.node_ids.length > 0 &&
        target.node_ids.length <= maxContextNodes &&
        target.node_ids.every(
          (id) => typeof id === 'string' && id.length > 0,
        ) &&
        (target.content_digest_id === undefined ||
          (typeof target.content_digest_id === 'string' &&
            target.content_digest_id.startsWith('content-digest:') &&
            target.content_digest_id.length <= 240))
      );
    case 'proposal_inbox':
      return (
        Array.isArray(target.proposal_ids) &&
        target.proposal_ids.length > 0 &&
        target.proposal_ids.length <= 100 &&
        target.proposal_ids.every(
          (id) => typeof id === 'string' && id.length > 0,
        )
      );
    default:
      return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
