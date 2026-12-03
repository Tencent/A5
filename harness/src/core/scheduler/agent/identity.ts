import { createHash } from 'node:crypto';
import type {
  SchedulerTaskRef,
  ScheduledAgentTask,
  ScheduledAgentTaskId,
} from './types.js';

export function canonicalTaskTuple(ref: SchedulerTaskRef): readonly string[] {
  if (ref.kind === 'core_proposal') {
    return ['core_proposal', 'workspace', ref.workspace_id, ref.operation];
  }
  if (ref.kind === 'plugin_adaptive') {
    return ref.scope.kind === 'workspace'
      ? [
          'plugin_adaptive',
          'workspace',
          'plugin',
          ref.scope.workspace_id,
          ref.plugin,
          ref.task_id,
        ]
      : ['plugin_adaptive', 'global', 'plugin', ref.plugin, ref.task_id];
  }
  return ref.scope.kind === 'workspace'
    ? [
        'agent_calendar',
        'workspace',
        'user',
        ref.scope.workspace_id,
        ref.task_id,
      ]
    : ['agent_calendar', 'global', 'user', ref.task_id];
}

export function canonicalTaskKey(ref: SchedulerTaskRef): string {
  return JSON.stringify(canonicalTaskTuple(ref));
}

export function taskRefHash(ref: SchedulerTaskRef): string {
  return sha256(canonicalTaskKey(ref));
}

export function agentTaskRef(task: ScheduledAgentTask): Extract<
  SchedulerTaskRef,
  { kind: 'agent_calendar' }
> {
  return {
    kind: 'agent_calendar',
    scope:
      task.scope.kind === 'workspace'
        ? { kind: 'workspace', workspace_id: task.scope.workspace_id }
        : { kind: 'global' },
    owner: { kind: 'user', user_id: 'local' },
    task_id: task.id,
  };
}

export function agentRefFor(
  taskId: ScheduledAgentTaskId,
  scope: { kind: 'workspace'; workspace_id: string } | { kind: 'global' },
): Extract<SchedulerTaskRef, { kind: 'agent_calendar' }> {
  return {
    kind: 'agent_calendar',
    scope,
    owner: { kind: 'user', user_id: 'local' },
    task_id: taskId,
  };
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
