import type { SchedulerNotificationRecord } from '@a5/sdk';
import type { ScheduledAgentRunRecord } from '../scheduler/agent/types.js';
import type { ProposalStore } from './store.js';

const NOTIFIABLE_STATUSES = new Set<ScheduledAgentRunRecord['status']>([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
]);

const STATUS_LABELS = {
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
} as const;

export async function persistScheduledRunNotification(
  store: ProposalStore,
  run: ScheduledAgentRunRecord,
): Promise<SchedulerNotificationRecord | null> {
  if (!run.finished_at || !NOTIFIABLE_STATUSES.has(run.status)) return null;
  const status = run.status as keyof typeof STATUS_LABELS;
  const record: SchedulerNotificationRecord = {
    id: `scheduled-${run.id}`,
    kind: 'notification',
    producer: { kind: 'core', id: 'scheduler' },
    notification_type: 'scheduled_run_terminal',
    created_at: run.finished_at,
    title: `${run.task_snapshot.name} · ${STATUS_LABELS[status]}`,
    body: notificationBody(run),
    status: 'inbox',
    related: {
      sessions: run.session_id ? [{ session_id: run.session_id }] : [],
      aci_nodes: [],
      workspace_paths: [],
    },
    actions: run.session_id
      ? [{ type: 'open_session', session_id: run.session_id }]
      : [],
    run_ref: {
      task_id: run.task_id,
      task_scope: run.task_scope,
      run_id: run.id,
      ...(run.session_id ? { session_id: run.session_id } : {}),
      terminal_status: status,
    },
  };
  return await store.persistNotification(record) ? record : null;
}

function notificationBody(run: ScheduledAgentRunRecord): string {
  const output = run.output_preview?.trim();
  if (output) return output;
  const error = run.error?.message.trim();
  if (error) return error;
  switch (run.status) {
    case 'completed': return 'The scheduled task completed.';
    case 'cancelled': return 'The scheduled task was cancelled.';
    case 'interrupted': return 'The scheduled task was interrupted.';
    default: return 'The scheduled task failed.';
  }
}
