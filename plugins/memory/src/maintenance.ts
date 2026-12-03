import { prepareCompaction, endCompaction } from './compaction.js';
import type { A5Error, PermissionRule, ScheduledTaskRegistration } from '@a5/sdk';
import {
  defineScheduledTask, getWorkspaceMeta, spawnAutonomous, pluginLog, ipcRequest,
  memoryPositiveInt, memoryMaintenanceDue, sweepMemory,
  claimMemoryCompaction, finishMemoryCompaction, memoryOverviewStatus,
} from '@a5/sdk/runtime';
import { userMemoryDir, workspaceMemoryDir, type Scope } from './paths.js';
import {
  memoryCompactionPrompt,
  MEMORY_COMPACTION_REASON,
  MEMORY_COMPACTION_SYSTEM,
  MEMORY_COMPACTION_REJECTED,
} from './prompts.js';
import { invalidateIndex } from './search.js';

function maintenanceError(error: unknown, depth = 0): A5Error {
  const native = error instanceof Error ? error : new Error(String(error));
  return {
    code: 'harness.internal', source: 'plugin', retryable: true,
    message: native.message,
    details: {
      scope: 'autonomous',
      stack: native.stack,
      ...(native instanceof AggregateError ? { errors: native.errors.map(e => depth < 2 ? maintenanceError(e, depth + 1) : String(e)) } : {}),
    },
    ...(native.cause !== undefined && depth < 2 ? { cause: maintenanceError(native.cause, depth + 1) } : {}),
  };
}

export async function maintainMemoryRoot(root: string, scope: Scope, workspaceId: string): Promise<void> {
  if (!await memoryMaintenanceDue(root)) return;
  const sweep = await sweepMemory(root, Date.now(), () =>
    ipcRequest('main/get_memory_read_leases', { workspace_id: workspaceId, scope }));
  if (sweep.archived || sweep.deleted) {
    invalidateIndex(root);
    pluginLog('info', 'memory.lifecycle.sweep', 'Memory lifecycle sweep completed', { workspace_id: workspaceId, scope, ...sweep });
  }
  const claim = await claimMemoryCompaction(root);
  if (!claim) return;
  let candidate: ReturnType<typeof endCompaction>;
  prepareCompaction({ root, scope, source: claim.content, sourceId: claim.id });
  try {
    const other = scope === 'workspace' ? 'user' : 'workspace';
    const permissions: PermissionRule[] = [
      ...['memory_read', 'memory_list', 'memory_search', 'memory_write', 'memory_edit', 'memory_compaction'].map(tool => ({ effect: 'allow' as const, pattern: `${tool}({"scope":"${scope}"})` })),
      ...['memory_read', 'memory_list', 'memory_search', 'memory_write', 'memory_edit', 'memory_compaction'].map(tool => ({ effect: 'deny' as const, pattern: `${tool}({"scope":"${other}"})` })),
      { effect: 'deny', pattern: 'memory_delete' },
      { effect: 'deny', pattern: 'memory_write({"path":"MEMORY.md"})' },
      { effect: 'deny', pattern: 'memory_edit({"path":"MEMORY.md"})' },
    ];
    const handle = await spawnAutonomous({
      workspace_id: workspaceId,
      system_prompt: MEMORY_COMPACTION_SYSTEM,
      initial_messages: [{ role: 'user', content: [{ type: 'text', text: memoryCompactionPrompt(scope, claim.content, memoryOverviewStatus(claim.content).target) }] }],
      permissions,
      reason: `${MEMORY_COMPACTION_REASON}:${claim.id}`,
      execution_timeout_ms: memoryPositiveInt('A5_MEMORY_COMPACTION_TIMEOUT_MS', 300_000),
    });
    const result = await handle.wait();
    if (result.stop_reason === 'end_turn') candidate = endCompaction(claim.id);
  } catch (error) {
    pluginLog('error', 'memory.compaction.failed', 'Memory overview compaction failed', {
      workspace_id: workspaceId, scope,
      scope_kind: 'autonomous',
    }, maintenanceError(error));
  } finally { endCompaction(claim.id); }
  const committed = await finishMemoryCompaction(root, claim, candidate?.overview, Date.now(), candidate?.preserved);
  if (!committed) throw new Error(MEMORY_COMPACTION_REJECTED);
  pluginLog('info', 'memory.compaction.completed', 'Memory overview compacted', { workspace_id: workspaceId, scope, before_tokens: memoryOverviewStatus(claim.content).tokens, after_tokens: memoryOverviewStatus(candidate!.overview).tokens });
}

export function registerMemoryMaintenance(): ScheduledTaskRegistration {
  return defineScheduledTask({
    workspace_selector: 'all',
    poll_interval_ms: memoryPositiveInt('A5_MEMORY_MAINTENANCE_POLL_MS', 60_000),
    triggers: {
      manual: { enabled: true },
      safety: { enabled: true, min_since_last_run_ms: memoryPositiveInt('A5_MEMORY_MAINTENANCE_POLL_MS', 60_000) },
    },
    execution: { allow_parallel: false, mode: 'serial_batch', single_flight: true },
    activation_required: 'transient_pin',
    failure_cooldown_ms: memoryPositiveInt('A5_MEMORY_MAINTENANCE_POLL_MS', 60_000),
  }, {
    probe: async ctx => {
      const candidates = [];
      for (const id of ctx.workspace_ids) {
        const ws = await getWorkspaceMeta(id);
        if (ws) candidates.push({ workspace_id: id, needs_run: await memoryMaintenanceDue(workspaceMemoryDir(ws.root)) || await memoryMaintenanceDue(userMemoryDir()) });
      }
      return { candidates };
    },
    run: async ctx => {
      const workspace_results: Record<string, { status: 'ok' | 'failed'; error_message?: string }> = {};
      for (const entry of ctx.workspaces) {
        try {
          const ws = await getWorkspaceMeta(entry.workspace_id);
          if (!ws) throw new Error('Memory maintenance workspace is unavailable');
          const failures: unknown[] = [];
          for (const [root, scope] of [[workspaceMemoryDir(ws.root), 'workspace'], [userMemoryDir(), 'user']] as const) {
            try { await maintainMemoryRoot(root, scope, ws.id); }
            catch (error) { failures.push(error); }
          }
          if (failures.length) throw new AggregateError(failures, 'Memory maintenance failed for one or more scopes');
          workspace_results[ws.id] = { status: 'ok' };
        } catch (error) {
          pluginLog('error', 'memory.maintenance.failed', 'Memory maintenance failed', {
            workspace_id: entry.workspace_id,
            scope_kind: 'autonomous',
          }, maintenanceError(error));
          workspace_results[entry.workspace_id] = { status: 'failed', error_message: String(error) };
        }
      }
      return { status: Object.values(workspace_results).some(r => r.status === 'failed') ? 'failed' : 'ok', workspace_results };
    },
  }, { id: 'memory-maintenance' });
}
