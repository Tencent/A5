import { ipcRequest, type AutonomousExecutionHandle } from '@a5/sdk/runtime';
import type { WorkspaceCtx } from './types.js';
import { logAutodreamError } from './errors.js';
const terminal = (state: string) => state === 'completed' || state === 'failed' || state === 'cancelled';

/** Do not declare a stage stopped, or release dependent work, without proof. */
export class UnreleasedAutodreamAgentError extends Error {
  constructor(readonly runId: string, cause: unknown) {
    super(`autodream Agent ${runId} release could not be confirmed`, { cause });
  }
}

async function cancelAndDrain(ws: WorkspaceCtx, handle: AutonomousExecutionHandle): Promise<void> {
  // Cancellation must not depend on a preliminary status query succeeding.
  try {
    const result = await handle.cancel('autodream_stage_failed');
    if (!result.cancelled && result.reason === 'not_found') return;
  } catch (error) {
    logAutodreamError('autodream.agent.cancel_failed', error, { workspace_id: ws.id, run_id: handle.run_id });
  }
  try {
    await handle.wait();
    return;
  } catch (error) {
    try {
      if (terminal((await handle.getStatus()).state)) return;
    } catch (queryError) {
      logAutodreamError('autodream.agent.release_query_failed', queryError, {
        workspace_id: ws.id, run_id: handle.run_id,
      });
    }
    throw new UnreleasedAutodreamAgentError(handle.run_id, error);
  }
}

/** Setup/observation failures must settle the admitted Agent before returning. */
export async function withStageAgent<T>(
  ws: WorkspaceCtx,
  handle: AutonomousExecutionHandle,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    logAutodreamError('autodream.agent.failed', error, { workspace_id: ws.id, run_id: handle.run_id });
    await cancelAndDrain(ws, handle);
    throw error;
  }
}

/** Recheck an ambiguous prior attempt before admitting any new W/S/U work. */
export async function settlePreviousStageAgent(ws: WorkspaceCtx): Promise<void> {
  try {
    const { settled } = await ipcRequest('main/settle_autodream_agent', {
      workspace_id: ws.id,
    });
    if (!settled) {
      throw new Error('previous Autodream execution is still releasing');
    }
  } catch (error) {
    throw new UnreleasedAutodreamAgentError('previous execution', error);
  }
}
