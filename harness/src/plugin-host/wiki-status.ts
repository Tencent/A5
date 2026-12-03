import { runWithPlugin } from '@a5/sdk/runtime';
import type { WorkspaceWikiStatusResult } from '@a5/sdk/runtime';
import type { PluginRegistry } from './registry.js';

/** Dispatch the workspace-wiki runtime status provider inside plugin attribution. */
export async function dispatchWorkspaceWikiStatus(
  registry: Pick<PluginRegistry, 'resolveWorkspaceWikiStatus'>,
  workspaceId: string,
  signal?: AbortSignal,
): Promise<WorkspaceWikiStatusResult> {
  const resolved = registry.resolveWorkspaceWikiStatus();
  if (!resolved) throw new Error('workspace_wiki_unavailable');
  return runWithPlugin(
    resolved.plugin.manifest.name,
    () => Promise.resolve(resolved.handler(workspaceId, signal)),
  );
}
