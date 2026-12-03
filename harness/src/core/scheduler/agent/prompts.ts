// Model-visible scheduled-task actions and run status messages.

export const SCHEDULED_TASK_ACTIONS = [
  'list',
  'get',
  'create',
  'update',
  'set_enabled',
  'delete',
  'run_now',
  'list_runs',
  'get_run',
  'cancel_run',
] as const;

export const SCHEDULED_RUN_CANCELLED_BEFORE_DISPATCH_MESSAGE =
  'scheduled run was cancelled before dispatch';

export const SCHEDULED_RUN_INTERRUPTED_MESSAGE =
  'scheduled autonomous turn was interrupted by scheduler shutdown';

export const SCHEDULED_RUN_TIMEOUT_MESSAGE =
  'scheduled autonomous turn exceeded its run timeout';

export const SCHEDULED_RUN_CANCELLED_MESSAGE =
  'scheduled autonomous turn was cancelled';

export const SCHEDULED_RUN_UNKNOWN_ERROR_MESSAGE =
  'scheduled autonomous runner rejected with an unrecognized error';

export function renderScheduledRunFailedMessage(stopReason?: string): string {
  return stopReason
    ? `scheduled autonomous turn ended with ${stopReason}`
    : 'scheduled autonomous turn ended without a stop reason';
}
