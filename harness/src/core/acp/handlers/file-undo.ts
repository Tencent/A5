import { RequestError } from '@agentclientprotocol/sdk';
import type { HarnessServices } from '../../services.js';
import { RunAdmissionError } from '../../run/registry.js';
import { undoTurnFileChanges } from '../../../react/tools/builtin/file-undo.js';
import { requireString, workspaceFromAcpParams } from './workspace-ref.js';

export async function handleUndoTurnFiles(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const workspace = await workspaceFromAcpParams(services, params);
  const sessionId = requireString(params, 'session_id');
  const turnId = requireString(params, 'turn_id');
  try {
    const result = await services.runs.runWhenSessionIdle(sessionId, async () => {
      const session = await services.sessions.loadAny(workspace.id, sessionId);
      if (session.meta.type !== 'interactive') {
        throw RequestError.invalidRequest(
          { reason: 'file_undo_not_interactive', session_id: sessionId },
          'file undo is available only for interactive sessions',
        );
      }
      return undoTurnFileChanges(session, turnId);
    });
    return {
      restored: result.restored_paths.length > 0,
      restored_paths: result.restored_paths,
      conflicted_paths: result.conflicted_paths,
    };
  } catch (error) {
    if (error instanceof RunAdmissionError) {
      throw RequestError.invalidRequest(
        { reason: 'conversation_busy', session_id: sessionId },
        'conversation is busy',
      );
    }
    throw error;
  }
}
