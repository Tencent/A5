import type { LLMMessage, PermissionRule } from '@a5/sdk';
import { spawnAutonomous } from '@a5/sdk/runtime';
import type { AutonomousExecutionResult } from '@a5/sdk/runtime';
import type { WorkspaceCtx } from './types.js';
import { remainingStageMs, startStageRun, type AutodreamStageRun } from './run-context.js';
import { withStageAgent } from './agent-lifecycle.js';

export interface DispatchSpawnOptions {
  trace_id?: string;
  stage_run?: AutodreamStageRun;
}

export async function dispatchSpawn(
  ws: WorkspaceCtx,
  messages: LLMMessage[],
  permissions: PermissionRule[],
  options?: DispatchSpawnOptions,
): Promise<AutonomousExecutionResult> {
  const traceFields = options?.trace_id ? { trace_id: options.trace_id } : {};
  const stageRun = options?.stage_run ?? startStageRun('W');
  // The ReAct engine is the single owner of API transport retries. Retrying
  // the whole autonomous job here duplicates every internal attempt and can
  // turn one transient outage into two long, expensive planning sessions.
  const handle = await spawnAutonomous({
    workspace_id: ws.id,
    initial_messages: messages,
    permissions,
    execution_timeout_ms: remainingStageMs(stageRun),
    execution_deadline_at: stageRun.deadline_at,
    subagent_delegation: {
      permission_ceiling: permissions.filter((rule) => rule.effect === 'allow'),
    },
    ...traceFields,
  });
  const result = await withStageAgent(ws, handle, () => handle.wait());
  if (result.stop_reason !== 'end_turn') {
    throw new Error(
      `autodream autonomous session ${result.session_id} ended with non-success stop_reason ` +
      `${result.stop_reason ?? 'missing'}`,
    );
  }
  return result;
}
