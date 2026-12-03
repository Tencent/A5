// @a5/sdk/events/workspace
// 11 workspace lifecycle event payloads.

import type { AciContextNode, AciSemanticNode, AciNode } from '../aci.js';
import type { A5Error } from '../error.js';
import type { PermissionRule } from '../permission.js';
import type { SessionStopPayload } from './session.js';

export interface WorkspaceAciNodeCreatedPayload {
  workspace_id: string;
  node: AciContextNode | AciSemanticNode;
}

export interface WorkspaceAciNodeChangedPayload {
  workspace_id: string;
  node_id: string;
  /** Subset of fields that differ (e.g. summary / summary_updated_at / path). */
  before: Partial<AciNode>;
  after: Partial<AciNode>;
}

export interface WorkspaceAciNodeDeletedPayload {
  workspace_id: string;
  node_id: string;
  /** Snapshot of the node at deletion time. */
  node: AciNode;
}

export interface WorkspaceAciNodeMovedPayload {
  workspace_id: string;
  node_id: string;
  from_path: string;
  to_path: string;
}

export interface WorkspaceSessionSpawnedPayload {
  workspace_id: string;
  session_id: string;
  type: 'interactive' | 'autonomous';
  spawner?: { plugin: string };
}

export interface WorkspaceSessionEndedPayload {
  workspace_id: string;
  session_id: string;
  stop_reason: SessionStopPayload['stop_reason'];
}

export interface WorkspaceSourceConnectedPayload {
  workspace_id: string;
  source_type: string;
  source_id: string;
}

export interface WorkspaceSourceDisconnectedPayload {
  workspace_id: string;
  source_type: string;
  source_id: string;
  error: A5Error;
}

export interface WorkspacePluginCrashedPayload {
  workspace_id: string;
  plugin: string;
  exit_code: number;
  stderr_tail: string;
  /** Names of hook events that were in-flight at crash time. */
  in_flight_events: string[];
}

export interface WorkspacePermissionGrantedPayload {
  workspace_id: string;
  rule: PermissionRule;
  granted_by: 'user' | 'plugin_install';
}

export interface WorkspacePermissionRevokedPayload {
  workspace_id: string;
  rule: PermissionRule;
}

/**
 * Emitted after one workspace's Autodream W → S → U attempt has settled.
 * Consumers must treat this as a lifecycle/audit signal only: the payload is
 * deliberately small and must never be used as prompt material.
 */
export interface WorkspaceAutodreamCompletedPayload {
  workspace_id: string;
  run_id: string;
  trigger: 'manual' | 'idle' | 'safety';
  status: 'ok' | 'partial' | 'failed';
  completed_at: string;
}
