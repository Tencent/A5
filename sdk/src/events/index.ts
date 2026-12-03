// @a5/sdk/events
// EventMap is the single source of truth for the 20 lifecycle events.
// HookHandler / DispatchHookRequest / etc. index into this map by `EventName`.

import type {
  SessionStartPayload,
  SessionUserMessagePayload,
  SessionBeforeModelCallPayload,
  SessionAfterModelCallPayload,
  SessionPreToolUsePayload,
  SessionPostToolUsePayload,
  SessionErrorPayload,
  SessionStopPayload,
} from './session.js';
import type {
  WorkspaceAciNodeCreatedPayload,
  WorkspaceAciNodeChangedPayload,
  WorkspaceAciNodeDeletedPayload,
  WorkspaceAciNodeMovedPayload,
  WorkspaceSessionSpawnedPayload,
  WorkspaceSessionEndedPayload,
  WorkspaceSourceConnectedPayload,
  WorkspaceSourceDisconnectedPayload,
  WorkspacePluginCrashedPayload,
  WorkspacePermissionGrantedPayload,
  WorkspacePermissionRevokedPayload,
  WorkspaceAutodreamCompletedPayload,
} from './workspace.js';

export * from './session.js';
export * from './workspace.js';

export interface EventMap {
  'session.start': SessionStartPayload;
  'session.user_message': SessionUserMessagePayload;
  'session.before_model_call': SessionBeforeModelCallPayload;
  'session.after_model_call': SessionAfterModelCallPayload;
  'session.pre_tool_use': SessionPreToolUsePayload;
  'session.post_tool_use': SessionPostToolUsePayload;
  'session.error': SessionErrorPayload;
  'session.stop': SessionStopPayload;
  'workspace.aci_node.created': WorkspaceAciNodeCreatedPayload;
  'workspace.aci_node.changed': WorkspaceAciNodeChangedPayload;
  'workspace.aci_node.deleted': WorkspaceAciNodeDeletedPayload;
  'workspace.aci_node.moved': WorkspaceAciNodeMovedPayload;
  'workspace.session.spawned': WorkspaceSessionSpawnedPayload;
  'workspace.session.ended': WorkspaceSessionEndedPayload;
  'workspace.source.connected': WorkspaceSourceConnectedPayload;
  'workspace.source.disconnected': WorkspaceSourceDisconnectedPayload;
  'workspace.plugin.crashed': WorkspacePluginCrashedPayload;
  'workspace.permission.granted': WorkspacePermissionGrantedPayload;
  'workspace.permission.revoked': WorkspacePermissionRevokedPayload;
  'workspace.autodream.completed': WorkspaceAutodreamCompletedPayload;
}

export type EventName = keyof EventMap;
export type EventPayload<E extends EventName = EventName> = EventMap[E];

/** Compile-time list of all 20 events; useful for exhaustive switches. */
export const EVENT_NAMES: readonly EventName[] = [
  'session.start',
  'session.user_message',
  'session.before_model_call',
  'session.after_model_call',
  'session.pre_tool_use',
  'session.post_tool_use',
  'session.error',
  'session.stop',
  'workspace.aci_node.created',
  'workspace.aci_node.changed',
  'workspace.aci_node.deleted',
  'workspace.aci_node.moved',
  'workspace.session.spawned',
  'workspace.session.ended',
  'workspace.source.connected',
  'workspace.source.disconnected',
  'workspace.plugin.crashed',
  'workspace.permission.granted',
  'workspace.permission.revoked',
  'workspace.autodream.completed',
] as const;
