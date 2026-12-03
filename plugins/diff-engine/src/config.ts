import { ipcRequest } from '@a5/sdk/runtime';

export interface DiffEngineRuntimeConfig {
  summary_cooldown_ms: number;
}

const configByWorkspace = new Map<string, Promise<DiffEngineRuntimeConfig>>();

export async function diffEngineConfigFor(
  workspaceId: string,
): Promise<DiffEngineRuntimeConfig> {
  let pending = configByWorkspace.get(workspaceId);
  if (!pending) {
    pending = ipcRequest('main/get_diff_engine_config', {
      workspace_id: workspaceId,
    }).catch((err) => {
      configByWorkspace.delete(workspaceId);
      throw err;
    });
    configByWorkspace.set(workspaceId, pending);
  }
  return await pending;
}

/**
 * Clear the config cache for a workspace (or all workspaces if no id provided).
 * Called by the harness after config reload to ensure fresh values on next read.
  */
export function invalidateDiffEngineConfigCache(workspaceId?: string): void {
  if (workspaceId) {
    configByWorkspace.delete(workspaceId);
  } else {
    configByWorkspace.clear();
  }
}
