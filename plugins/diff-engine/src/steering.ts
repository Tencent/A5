import type { RunningSessionView } from '@a5/sdk';
import { ipcRequest } from '@a5/sdk/runtime';

/**
 * Currently-running *interactive* sessions in the workspace,
 * used by the steering judge to decide which live work a new ACI event is
 * relevant to. Diff Engine only steers interactive sessions: autonomous jobs
 * are headless one-shot tasks with no human in the loop, so draining steering
 * into them is low value, and targeting them is what enabled the `maybeAutoFlush`
 * concurrency race flagged in the #122 review. Excluding autonomous also keeps
 * the judge input (and cost) smaller and subsumes the old `diff-engine.*`
 * self-spawn filter.
 */
export async function listRunningSessions(
  workspaceId: string,
): Promise<RunningSessionView[]> {
  const res = await ipcRequest('main/list_running_sessions', {
    workspace_id: workspaceId,
  });
  return res.sessions.filter((s) => s.type === 'interactive');
}

export async function pushSteering(
  targetSessions: string[],
  message: string,
): Promise<void> {
  await ipcRequest('main/push_steering', {
    target_sessions: targetSessions,
    items: [
      {
        message: {
          from: 'diff',
          content: message,
        },
        arrived_at: new Date().toISOString(),
        source: 'plugin_async',
      },
    ],
  });
}
