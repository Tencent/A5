import {
  computeBackoffDelay,
  runRetryBackoffFromEnv,
} from '@a5/sdk';
import { RunAdmissionError } from '../run/registry.js';
import type { SteeringItem } from '../steering/queue.js';
import { runTurn } from '../../react/engine.js';
import { logErrorBestEffort } from '../../react/error/guarded.js';
import { childOf } from '../logging/tracer.js';
import { SessionNotFoundError } from '../session/index.js';
import type { HarnessServices } from '../services.js';

const installed = new WeakSet<HarnessServices>();
const pending = new WeakMap<HarnessServices, Map<string, { again: boolean }>>();
const retryAttempts = new WeakMap<HarnessServices, Map<string, number>>();
const retryTimers = new WeakMap<
  HarnessServices,
  Map<string, NodeJS.Timeout>
>();

/**
 * Install the daemon-owned continuation listener independently of ACP clients.
 * The listener must exist before workspace recovery can enqueue completions.
  */
export function installDaemonAutoFlush(services: HarnessServices): void {
  if (installed.has(services)) return;
  installed.add(services);
  pending.set(services, new Map());
  retryAttempts.set(services, new Map());
  retryTimers.set(services, new Map());
  services.steeringQueue.on(
    'pushed',
    ({ session_id, item }) => {
      if (
        item.source !== 'user_post_steering' &&
        item.source !== 'subagent_completion'
      ) return;
      scheduleDaemonAutoFlush(services, session_id);
    },
  );
  services.runs.onReleased?.((run) => {
    if (run.kind !== 'prompt' && run.kind !== 'autoflush') return;
    const userStop = run.state === 'cancelled'
      && run.stop_requested_reason === 'user_cancelled';
    if (run.state !== 'completed' && !userStop) return;
    // New admissions are only possible after terminal persistence and release.
    // A user push during an in-flight auto-flush is coalesced into its final retry.
    if (!services.hasInteractiveInflight(run.session_id)) {
      services.steeringQueue.dropBySource(run.session_id, 'plugin_async');
      services.steeringQueue.dropBySource(run.session_id, 'plugin_hook');
    }
    scheduleDaemonAutoFlush(services, run.session_id);
  });
  scanDaemonAutoFlush(services);
}

/** Schedule every completion already present when a recovery batch finishes. */
export function scanDaemonAutoFlush(services: HarnessServices): void {
  for (const sessionId of services.steeringQueue.sessionIdsWithSource(
    'subagent_completion',
  )) {
    scheduleDaemonAutoFlush(services, sessionId);
  }
}

export function scheduleDaemonAutoFlush(
  services: HarnessServices,
  sessionId: string,
): void {
  const servicePending = pending.get(services);
  if (!servicePending) return;
  const scheduled = servicePending.get(sessionId);
  if (scheduled) {
    scheduled.again = true;
    return;
  }
  const timer = retryTimers.get(services)?.get(sessionId);
  if (timer) {
    clearTimeout(timer);
    retryTimers.get(services)?.delete(sessionId);
  }
  const scheduledWork = { again: false };
  servicePending.set(sessionId, scheduledWork);
  setImmediate(() => {
    void runDaemonAutoFlush(services, sessionId).finally(() => {
      servicePending.delete(sessionId);
      if (scheduledWork.again) scheduleDaemonAutoFlush(services, sessionId);
    });
  });
}

async function runDaemonAutoFlush(
  services: HarnessServices,
  sessionId: string,
): Promise<void> {
  if (
    services.steeringQueue.size(sessionId) === 0 ||
    !hasAutoFlushInput(services, sessionId)
  ) {
    resetRetry(services, sessionId);
    return;
  }
  if (
    services.hasInteractiveInflight(sessionId) ||
    services.runs.list({ session_id: sessionId }).length > 0
  ) {
    return;
  }

  let workspaceId: string | undefined;
  try {
    const session = await services.sessions.loadAnyAcrossWorkspaces(sessionId);
    workspaceId = session.meta.workspace_id;
    if (
      session.meta.type !== 'interactive' ||
      !services.isWorkspaceOpen(workspaceId)
    ) {
      return;
    }
    const firstAutoFlushItem = services.steeringQueue
      .peekFor(sessionId)
      .find(
        (item) =>
          item.source === 'user_post_steering' ||
          item.source === 'subagent_completion',
      );
    const causalTrace =
      firstAutoFlushItem?.source === 'subagent_completion'
        ? firstAutoFlushItem.causal_trace
        : undefined;
    const userItems = services.steeringQueue.peekFor(sessionId)
      .filter((item) => item.source === 'user_post_steering');
    const userInput = userItems.length ? combineUserInput(userItems) : null;
    const originConnectionId = userItems[0]?.origin_connection_id;
    const origin = originConnectionId ? services.runs.connection(originConnectionId) : null;
    const admitted = await services.runs.admit(
      {
        sessionId,
        workspaceId,
        kind: userInput ? 'prompt' : 'autoflush',
        requireIdle: true,
        inheritSessionSubscribers: true,
        origin,
        ...(userInput ? {
          admissionPayload: {
            user_text: userInput.text,
            display_text: userInput.displayText,
            ...(userInput.displayContext
              ? { display_context: userInput.displayContext }
              : {}),
          },
        } : {}),
        execute: async (ctx) => {
          if (userInput) {
            services.scheduler.recordInteractiveActivity({
              workspaceId: session.meta.workspace_id,
              kind: 'user_message',
            });
          }
          try {
            return await runTurn({
              session,
              services,
              userInput: userInput ? {
                ...userInput,
                turn_id: ctx.turnId,
                persist: async (line) => {
                  const ids = userItems.flatMap((item) =>
                    item.steering_id ? [item.steering_id] : []);
                  await session.appendMessage({
                    ...line,
                    display: { ...line.display, steering_ids: ids },
                  }, () => services.steeringQueue.commitItems(sessionId, userItems));
                  await ctx.io.sessionUpdate({
                    sessionId,
                    update: {
                      sessionUpdate: 'user_message_chunk',
                      content: { type: 'text', text: userInput.displayText },
                      _meta: {
                        a5_steering: false,
                        a5_steering_ids: ids,
                        a5_steering_texts: userItems.map((item) =>
                          item.display?.text ?? item.message.content),
                        ...(userInput.displayContext
                          ? { a5_display_context: userInput.displayContext }
                          : {}),
                      },
                    },
                  });
                },
              } : null,
              io: ctx.io,
              activeTurnOwner: ctx.activeTurnOwner,
              turnId: ctx.turnId,
              runId: ctx.runId,
              onUserSteeringConsumed: ctx.recordConsumedUserSteering,
              ...(causalTrace ? {
                traceContext: childOf(causalTrace, {
                  workspace_id: workspaceId,
                  session_id: session.meta.id,
                }),
              } : {}),
            });
          } finally {
            if (ctx.abort.aborted) {
              await suppressCompletionEventsOrReport(
                services, session.meta.workspace_id, sessionId, ctx.runId,
              );
            }
          }
        },
      },
      session,
    );
    if ('duplicate' in admitted && admitted.duplicate) return;
    const completion = await admitted.completion;
    if (completion.state === 'completed') {
      resetRetry(services, sessionId);
      return;
    }
    resetRetry(services, sessionId);
    if (completion.state === 'failed' || completion.stop_reason !== 'user_cancelled') {
      const scheduled = pending.get(services)?.get(sessionId);
      if (scheduled) scheduled.again = false;
    }
    try {
      await suppressCompletionEventsOrReport(
        services,
        workspaceId,
        sessionId,
        admitted.run_id,
      );
    } catch {
      // The suppression seam logs its own structured error. Do not admit a new
      // model run for a completion whose previous continuation already failed.
    }
  } catch (error) {
    if (error instanceof SessionNotFoundError || error instanceof RunAdmissionError) {
      resetRetry(services, sessionId);
      return;
    }
    const writer = workspaceId
      ? await services.pickLog(workspaceId).catch(() => services.daemonLog)
      : services.daemonLog;
    await logErrorBestEffort(writer, {
      kind: 'turn',
      ...(workspaceId ? { workspaceId } : {}),
      sessionId,
      fields: { phase: 'daemon_auto_flush' },
    }, error);
    scheduleRetry(services, sessionId);
  }
}

function scheduleRetry(services: HarnessServices, sessionId: string): void {
  const attempts = retryAttempts.get(services);
  const timers = retryTimers.get(services);
  if (!attempts || !timers || timers.has(sessionId)) return;
  const attempt = (attempts.get(sessionId) ?? 0) + 1;
  attempts.set(sessionId, attempt);
  const delay = computeBackoffDelay(attempt, runRetryBackoffFromEnv());
  const timer = setTimeout(() => {
    timers.delete(sessionId);
    scheduleDaemonAutoFlush(services, sessionId);
  }, delay);
  timer.unref?.();
  timers.set(sessionId, timer);
}

function resetRetry(services: HarnessServices, sessionId: string): void {
  retryAttempts.get(services)?.delete(sessionId);
  const timer = retryTimers.get(services)?.get(sessionId);
  if (timer) clearTimeout(timer);
  retryTimers.get(services)?.delete(sessionId);
}

export async function suppressCompletionEventsOrReport(
  services: HarnessServices,
  workspaceId: string,
  sessionId: string,
  parentRunId: string,
): Promise<void> {
  try {
    await services.subagents.suppressCompletionEvents(
      workspaceId,
      sessionId,
      parentRunId,
    );
  } catch (error) {
    const writer = await services.pickLog(workspaceId).catch(() => null);
    await logErrorBestEffort(writer, {
      kind: 'ipc',
      source: 'harness',
      workspaceId,
      sessionId,
      fields: {
        phase: 'subagent_completion_suppression',
        parent_run_id: parentRunId,
      },
    }, error);
    throw error;
  }
}

function hasAutoFlushInput(
  services: HarnessServices,
  sessionId: string,
): boolean {
  return (
    services.steeringQueue.hasSource(sessionId, 'user_post_steering') ||
    services.steeringQueue.hasSource(sessionId, 'subagent_completion')
  );
}

/** FIFO input text and display metadata are frozen at admission, before awaits. */
function combineUserInput(items: readonly SteeringItem[]) {
  const text = items.map((item) => item.message.content).join('\n\n');
  const displayText = items.map((item) =>
    item.display?.text ?? item.message.content).join('\n\n');
  const contexts = items.map((item) => item.display?.context)
    .filter((value): value is Record<string, unknown> =>
      typeof value === 'object' && value !== null && !Array.isArray(value));
  const displayContext = contexts.length === 1 ? structuredClone(contexts[0])
    : contexts.length > 1 ? {
      version: 1,
      references: contexts.flatMap((context) =>
        Array.isArray(context.references) ? structuredClone(context.references) : []),
      attachments: contexts.flatMap((context) =>
        Array.isArray(context.attachments) ? structuredClone(context.attachments) : []),
    } : undefined;
  return {
    text,
    displayText,
    ...(displayContext ? { displayContext } : {}),
    inputSnapshot: {
      schema_version: 1 as const,
      text: displayText,
      ...(displayContext ? { context: structuredClone(displayContext) } : {}),
      ...(items.some(item => item.file_inputs !== undefined)
        ? { file_inputs: items.flatMap(item => structuredClone(item.file_inputs ?? [])) }
        : {}),
    },
  };
}
