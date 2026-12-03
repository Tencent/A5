// `_a5/workspace/*` handler logic.
// Pure functions over `HarnessServices`; called from the agent's `extMethod`
// dispatcher.

import * as path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import {
  WorkspaceClosingError,
  WorkspaceHasInteractiveRunsError,
  type HarnessServices,
} from '../../services.js';
import {
  WorkspaceNotFoundError,
  type WorkspaceMeta,
} from '../../workspace/index.js';

function toJsonable(meta: WorkspaceMeta): Record<string, unknown> {
  return {
    id: meta.id,
    name: meta.name,
    root: meta.root,
    created_at: meta.created_at,
    last_active_at: meta.last_active_at,
    a5_version: meta.a5_version,
    active_plugins: meta.active_plugins,
  };
}

export async function handleList(
  services: HarnessServices,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const entries = await services.workspaces.list();
  if (params['include_unavailable'] !== true) {
    return {
      workspaces: entries.map((entry) => listedWorkspace(services, entry)),
    };
  }
  const registered = await services.workspaces.listRegistered();
  const accessibleByRoot = new Map(
    entries.map((entry) => [entry.root, entry] as const),
  );
  return {
    workspaces: registered.map((registeredEntry) => {
      const entry = accessibleByRoot.get(registeredEntry.root);
      if (entry) {
        return listedWorkspace(services, entry);
      }
      return {
        id: registeredEntry.id,
        name: path.basename(registeredEntry.root) || registeredEntry.root,
        root: registeredEntry.root,
        state: registeredEntry.state,
        active: registeredEntry.state === 'active',
        health: 'degraded',
        health_message: 'workspace files are currently unavailable',
      };
    }),
  };
}

function listedWorkspace(
  services: HarnessServices,
  entry: WorkspaceMeta & { state: 'active' | 'dormant' },
): Record<string, unknown> {
  const closing = services.workspaceClosingState(entry.id);
  const runtime = services.workspaceRuntimeHealth(entry.id);
  return {
    ...toJsonable(entry),
    state: entry.state,
    active: entry.state === 'active',
    ...(closing
      ? {
          health: 'stopping',
          health_message:
            closing.stuckRunIds.length > 0
              ? `waiting for ${closing.stuckRunIds.length} run(s) to stop`
              : 'workspace is stopping',
        }
      : runtime
        ? {
            health: runtime.health,
            ...(runtime.health_message
              ? { health_message: runtime.health_message }
              : {}),
          }
        : {}),
  };
}

export async function handleMount(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const root = requireString(params, 'path');
  const name =
    typeof params['name'] === 'string' ? (params['name'] as string) : undefined;
  const meta = await services.workspaces.mount(root, {
    ...(name !== undefined ? { name } : {}),
    make: 'require_dir',
  });
  await services.openWorkspace(meta.id);
  await services.scheduler.reconcileScheduledTaskWorkspace(meta.id, true);
  const opened = await services.workspaces.findById(meta.id) ?? meta;
  const logger = await services.pickLog(meta.id);
  await logger.write({
    level: 'info',
    source: 'harness',
    event: 'workspace.mount',
    message: `mounted ${meta.name ?? meta.root}`,
    fields: { id: meta.id, root: meta.root, name: meta.name },
  });
  return {
    workspace: {
      ...toJsonable(opened),
      state: 'active',
      active: true,
    },
  };
}

export async function handleCreate(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const root = requireString(params, 'path');
  const name =
    typeof params['name'] === 'string' ? (params['name'] as string) : undefined;
  const meta = await services.workspaces.mount(root, {
    ...(name !== undefined ? { name } : {}),
    make: 'create_dir',
  });
  await services.openWorkspace(meta.id);
  await services.scheduler.reconcileScheduledTaskWorkspace(meta.id, true);
  const opened = await services.workspaces.findById(meta.id) ?? meta;
  const logger = await services.pickLog(meta.id);
  await logger.write({
    level: 'info',
    source: 'harness',
    event: 'workspace.create',
    message: `created ${meta.name ?? meta.root}`,
    fields: { id: meta.id, root: meta.root, name: meta.name },
  });
  return {
    workspace: {
      ...toJsonable(opened),
      state: 'active',
      active: true,
    },
  };
}

export async function handleActivate(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const id = requireString(params, 'workspace_id');
  const meta = await services.workspaces.findById(id);
  if (!meta) throw new WorkspaceNotFoundError(id);
  try {
    await services.workspaces.pin(meta.id);
    const opened = await services.workspaces.findById(meta.id) ?? meta;
    const logger = await services.pickLog(meta.id);
    await logger.write({
      level: 'info',
      source: 'harness',
      event: 'workspace.activate',
      message: `activated ${meta.name ?? meta.root}`,
      fields: { id: meta.id, root: meta.root },
    });
    return {
      workspace: {
        ...toJsonable(opened),
        state: 'active',
        active: true,
      },
    };
  } catch (err) {
    if (err instanceof WorkspaceClosingError) {
      throw lifecycleRejected(
        {
          ok: false,
          reason: 'workspace_closing',
          stuck_run_ids: err.stuckRunIds,
        },
        `workspace ${id} is still closing`,
      );
    }
    await services.reportError(err, {
      kind: 'ipc',
      workspaceId: id,
      fields: {
        method: '_a5/workspace/activate',
        operation: 'workspace_activate',
      },
    });
    throw RequestError.internalError({
      reason: 'workspace_activation_failed',
      workspace_id: id,
    });
  }
}

export async function handleDeactivate(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const id = requireString(params, 'workspace_id');
  const force = params['force'] === true;
  const meta = await services.workspaces.findById(id);
  if (!meta) throw new WorkspaceNotFoundError(id);
  const closing = services.workspaceClosingState(meta.id);
  if (closing) {
    return {
      ok: false,
      reason: 'drain_timeout',
      stuck_run_ids: closing.stuckRunIds,
      closing_generation: closing.generation,
    };
  }
  try {
    await services.workspaces.unpin(meta.id, { force });
  } catch (err) {
    if (err instanceof WorkspaceHasInteractiveRunsError) {
      return {
        ok: false,
        reason: 'workspace_has_interactive_turns',
        run_ids: err.runIds,
        admission_ids: err.admissionIds,
      };
    }
    if (err instanceof WorkspaceClosingError) {
      return {
        ok: false,
        reason: 'drain_timeout',
        stuck_run_ids: err.stuckRunIds,
      };
    }
    throw err;
  }
  const logger = await services.pickLog();
  await logger.write({
    level: 'info',
    source: 'harness',
    event: 'workspace.deactivate',
    message: `deactivated ${meta.name ?? meta.root}`,
    fields: { id: meta.id, root: meta.root },
  });
  return {
    ok: true,
    workspace: {
      ...toJsonable(meta),
      state: 'dormant',
      active: false,
    },
  };
}

export async function handleDelete(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const id = requireString(params, 'workspace_id');
  const meta = await services.workspaces.findById(id);
  const registered = meta
    ? undefined
    : await services.workspaces.findRegisteredById(id);
  if (!meta && !registered) throw new WorkspaceNotFoundError(id);
  const root = meta?.root ?? registered!.root;
  const name = meta?.name ?? (path.basename(root) || root);
  const open = services.isWorkspaceOpen(id);
  // Log while the workspace logger is still reachable. A dormant target has no
  // open per-root logger, so fall back to the daemon log. `forget()` owns the
  // serialized runtime teardown; snapshotting `open` and closing here would
  // race a scheduler transient activation queued at the same time.
  const logger = open ? await services.pickLog(id) : await services.pickLog();
  await logger.write({
    level: 'info',
    source: 'harness',
    event: 'workspace.delete',
    message: `forgot ${name}`,
    fields: { id, root, name },
  });
  try {
    await services.closeWorkspaceForDelete(id);
  } catch (err) {
    if (err instanceof WorkspaceClosingError) {
      throw lifecycleRejected(
        {
          workspace_id: id,
          deleted: false,
          reason: 'drain_timeout',
          stuck_run_ids: err.stuckRunIds,
        },
        `workspace ${id} could not drain before deletion`,
      );
    }
    throw err;
  }
  try {
    await services.workspaces.forgetClosed(id);
  } finally {
    services.completeWorkspaceDelete(id);
  }
  await services.scheduler.reconcileScheduledTaskWorkspace(id, false);
  return { workspace_id: id, deleted: true };
}

function lifecycleRejected(
  data: Record<string, unknown>,
  message: string,
): RequestError {
  return RequestError.invalidRequest(data, message);
}

function requireString(
  params: Record<string, unknown>,
  field: string,
): string {
  const v = params[field];
  if (typeof v !== 'string' || v === '') {
    throw RequestError.invalidParams({ field, reason: 'required string' });
  }
  return v;
}
