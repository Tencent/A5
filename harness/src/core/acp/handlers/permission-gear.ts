// `_a5/session/permission_gear` handler.
//
// Reads or sets one interactive session's permission gear:
//
//   default            — ordinary prompting
//   allow_edit         — `edit` / `write` stop prompting
//   bypass_permission  — every `unknown` verdict is lifted
//
// Gears are ordered and mutually exclusive, so this is a single value rather
// than a set of independent switches.
//
// Three things this handler is deliberately NOT:
//
//   - It is not rule CRUD. A gear is a decision-time branch, not a saved
//     pattern, so it does not go through
//     `_a5/permissions/update` — that surface stays closed to `once` and
//     `built-in`, and gears must never appear in `_a5/permissions/list`.
//   - It is not persistent. The state lives in the workspace's
//     `PermissionManager` and dies with the session, the workspace closing, or
//     the daemon. Callers must treat a local value as a cache and re-read.
//   - It is not an authorization decision. Enforcement of "interactive only"
//     lives at the single decision point in `react/permission/runtime.ts`;
//     rejecting read-only sessions here is an early, friendlier error, not the
//     security boundary.
//
// `gear` is optional: omit it for a pure read. The response always echoes the
// resulting gear so set and read share one shape and a client's optimistic
// value can be reconciled against the daemon.

import { RequestError } from '@agentclientprotocol/sdk';
import type { HarnessServices } from '../../services.js';
import {
  isSessionPermissionGear,
  SESSION_PERMISSION_GEARS,
} from '../../permissions/index.js';
import { requireString } from './workspace-ref.js';

export async function handlePermissionGear(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const sessionId = requireString(params, 'session_id');

  const requested = params['gear'];
  if (requested !== undefined && !isSessionPermissionGear(requested)) {
    throw RequestError.invalidParams({
      field: 'gear',
      expected: SESSION_PERMISSION_GEARS.join('|'),
    });
  }

  const session = await services.sessions.loadAnyAcrossWorkspaces(sessionId);
  if (!session) {
    throw RequestError.invalidParams({
      field: 'session_id',
      reason: 'unknown session',
    });
  }

  const workspaceId = session.meta.workspace_id;
  const claimedWorkspaceId = params['workspace_id'];
  if (
    typeof claimedWorkspaceId === 'string' &&
    claimedWorkspaceId !== '' &&
    claimedWorkspaceId !== workspaceId
  ) {
    throw RequestError.invalidParams({
      field: 'workspace_id',
      reason: 'does not own this session',
    });
  }

  // Gears exist to spare an attended user repeated prompts. A
  // read-only autonomous/scheduled session has nobody to spare and is never
  // lifted by `gearLiftsTool()`, so accepting a gear would report state that
  // can never take effect.
  if (session.meta.type !== 'interactive') {
    throw RequestError.invalidRequest(
      {
        reason: 'read_only_session',
        session_id: sessionId,
        session_type: session.meta.type,
      },
      `session ${sessionId} is read-only`,
    );
  }

  // `permissionManagerFor()` asserts the workspace is open; check first so the
  // caller gets a diagnosable reason instead of an assertion error.
  if (!services.isWorkspaceOpen(workspaceId)) {
    throw RequestError.invalidRequest(
      {
        reason: 'workspace_not_active',
        session_id: sessionId,
        workspace_id: workspaceId,
      },
      `workspace ${workspaceId} is not active`,
    );
  }

  const manager = await services.permissionManagerFor(workspaceId);
  if (requested !== undefined) {
    manager.setSessionPermissionGear(sessionId, requested);
  }

  return {
    workspace_id: workspaceId,
    session_id: sessionId,
    gear: manager.sessionPermissionGear(sessionId),
  };
}
