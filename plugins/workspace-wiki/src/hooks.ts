import { defineHook, getSessionMeta, pluginLog } from '@a5/sdk/runtime';
import type { HookResult } from '@a5/sdk';
import { captureForegroundSnapshot } from './conversation.js';
import { startWikiMaintenance } from './maintenance.js';
import { workspaceRoot } from './paths.js';
import { abortActiveInteractiveWikiEdit } from './page-tools.js';
import { serializeWikiLogError } from './diagnostics.js';

export const updateWikiHook = defineHook(
  'session.stop',
  async (payload, ctx): Promise<HookResult<'session.stop'>> => {
    const session = await getSessionMeta(ctx.workspace_id, payload.session_id);
    if (session?.type !== 'interactive') return {};
    await abortActiveInteractiveWikiEdit(
      ctx.workspace_id,
      payload.session_id,
      `session_stop:${payload.stop_reason}`,
    );
    if (payload.stop_reason !== 'end_turn') return {};
    const root = await workspaceRoot(ctx.workspace_id);
    if (!root) return {};
    let foreground: Awaited<ReturnType<typeof captureForegroundSnapshot>> | undefined;
    try {
      foreground = await captureForegroundSnapshot({
        workspaceRoot: root, workspaceId: ctx.workspace_id, sessionId: payload.session_id, turnId: payload.turn_id,
      });
    } catch (error) {
      pluginLog('warn', 'workspace_wiki.snapshot.capture_failed', 'Wiki foreground snapshot was unavailable', {
        workspace_id: ctx.workspace_id, session_id: payload.session_id, turn_id: payload.turn_id,
        scope: 'workspace_wiki.hook.foreground_snapshot',
        error: serializeWikiLogError(error),
      });
    }
    if (foreground === null) return {};
    await startWikiMaintenance({
      request_key: `${ctx.workspace_id}:turn:${payload.session_id}:${payload.turn_id}`,
      trigger: 'turn', workspace_id: ctx.workspace_id, session_id: payload.session_id, turn_id: payload.turn_id,
      ...(foreground ? {
        conversation_version: foreground.conversationVersion,
        prefix_message_count: foreground.cachePrefixMessageCount,
        prefix_last_message_hash: foreground.lastMessageHash,
      } : {}),
      requested_at: new Date().toISOString(),
    });
    return {};
  },
  {
    id: 'workspace-wiki-update-on-stop',
  },
);

export const reconcileWikiAfterAutodreamHook = defineHook(
  'workspace.autodream.completed',
  async (payload): Promise<HookResult<'workspace.autodream.completed'>> => {
    if (payload.status === 'failed') return {};
    try {
      await startWikiMaintenance({
        request_key: `${payload.workspace_id}:autodream:${payload.run_id}`,
        trigger: 'autodream', workspace_id: payload.workspace_id, autodream_run_id: payload.run_id,
        requested_at: new Date().toISOString(),
      });
    } catch (error) {
      pluginLog('warn', 'workspace_wiki.autodream.start_failed', 'failed to start Wiki reconciliation Agent', {
        workspace_id: payload.workspace_id, run_id: payload.run_id,
        scope: 'workspace_wiki.hook.autodream_reconcile',
        error: serializeWikiLogError(error),
      });
      throw error;
    }
    return {};
  },
  {
    id: 'workspace-wiki-reconcile-after-autodream',
  },
);
