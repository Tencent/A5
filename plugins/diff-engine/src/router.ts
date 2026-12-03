import type { AciContextNode, AciNode, RunningSessionView } from '@a5/sdk';
import { isContextNode } from '@a5/sdk';
import { pluginLog } from '@a5/sdk/runtime';
import {
  judgeSteeringForAciEvent,
  type SteeringEventKind,
} from './judge.js';
import {
  enqueueSummaryRefresh,
  planSummaryRefresh,
  type SummaryRefreshResult,
  type SummaryRefreshTask,
} from './summary.js';
import { listRunningSessions, pushSteering } from './steering.js';
import {
  getState,
  type BatchItem,
  withSummaryFillSpawnSlot,
} from './state.js';

/**
 * Created / changed / deleted are normalized into one event and
 * flow through summary (created/changed only) and realtime steering stages.
 */
interface UnifiedEvent {
  kind: SteeringEventKind;
  node: AciContextNode;
  before: Partial<AciNode>;
  after: Partial<AciNode>;
}

export async function routeBatch(
  workspaceId: string,
  items: BatchItem[],
): Promise<void> {
  if (items.length === 0) return;

  const events: UnifiedEvent[] = [];
  for (const item of items) {
    const ev = toUnifiedEvent(item);
    if (ev) events.push(ev);
  }
  if (events.length === 0) return;

  // ── steering FIRST, while the running-session snapshot is freshest ──
  //. Snapshotting + judging + pushing before the proposal and
  // summary-fill spawns (each a potentially long autonomous agent) keeps the
  // gap between "who is live" and "push" down to a single judge call, so the
  // event still lands in the live turn instead of being dropped at the harness
  // delivery gate once that turn settles. Empty snapshot → skip steering only;
  // proposals/summaries are session-independent and still run below.
  const runningSessions = await listRunningSessions(workspaceId).catch(() => []);
  if (runningSessions.length > 0) {
    await Promise.all(
      events.map((ev) => judgeAndPushSteering(workspaceId, ev, runningSessions)),
    );
  }

  // ── summary candidates (created/changed; deleted has no backing content) ──
  const summaryCandidates: SummaryRefreshTask[] = [];
  for (const ev of events) {
    if (ev.kind === 'deleted') continue;
    const task: SummaryRefreshTask = {
      workspaceId,
      eventKind: ev.kind,
      node: ev.node,
      before: ev.before,
      after: ev.after,
    };
    const plan = await planSummaryRefresh(task);
    if (plan.refresh || plan.skipReason === 'cooldown') summaryCandidates.push(task);
  }

  pluginLog('debug', 'diff-engine.route', `flushed batch of ${items.length}`, {
    batch_size: items.length,
    events: events.length,
    needs_summary: summaryCandidates.length,
  });

  // Dispatch summary-fill under the concurrent_spawn_limit semaphore. Steering
  // is no longer gated on a successful summary refresh now
  // runs up-front (see the steering block near the top of routeBatch).
  await Promise.all(summaryCandidates.map((task) => dispatchSummaryWithLimit(task)));
}

function toUnifiedEvent(item: BatchItem): UnifiedEvent | null {
  if (item.kind === 'created') {
    return { kind: 'created', node: item.node, before: {}, after: item.node };
  }
  if (item.kind === 'changed') {
    const node = item.node;
    if (!node) return null; // unresolved node → can't judge
    if (isSummaryMaintenancePatch(item.before, item.after)) return null;
    return { kind: 'changed', node, before: item.before, after: node };
  }
  // deleted — only context nodes are routed (semantic nodes are out of scope).
  if (isContextNode(item.node)) {
    return { kind: 'deleted', node: item.node, before: item.node, after: {} };
  }
  return null;
}

async function judgeAndPushSteering(
  workspaceId: string,
  ev: UnifiedEvent,
  runningSessions: RunningSessionView[],
): Promise<void> {
  try {
    const decision = await judgeSteeringForAciEvent({
      workspaceId,
      eventKind: ev.kind,
      node: ev.node,
      before: ev.before,
      after: ev.after,
      runningSessions,
    });
    // Defensively keep only ids that are actually in the running set.
    const runningIds = new Set(runningSessions.map((s) => s.session_id));
    const targets = decision.targetSessionIds.filter((id) => runningIds.has(id));
    pluginLog('debug', 'diff-engine.steering.judged', decision.reason, {
      event_kind: ev.kind,
      node_id: ev.node.id,
      path: ev.node.path,
      push_steering: decision.pushSteering,
      target_sessions: targets,
    });
    if (!decision.pushSteering || targets.length === 0) return;

    await pushSteering(targets, decision.message);
    pluginLog(
      'info',
      'diff-engine.steering.pushed',
      `pushed steering for ${ev.node.path}`,
      {
        event_kind: ev.kind,
        node_id: ev.node.id,
        path: ev.node.path,
        target_sessions: targets,
      },
    );
  } catch (err) {
    pluginLog('warn', 'diff-engine.steering.failed', (err as Error).message, {
      event_kind: ev.kind,
      node_id: ev.node.id,
      path: ev.node.path,
    });
  }
}

const SUMMARY_MAINTENANCE_FIELDS = new Set(['summary', 'summary_updated_at']);

function isSummaryMaintenancePatch(
  before: Partial<AciNode>,
  after: Partial<AciNode>,
): boolean {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return keys.size > 0 && [...keys].every((key) =>
    SUMMARY_MAINTENANCE_FIELDS.has(key),
  );
}

async function dispatchSummaryWithLimit(
  task: SummaryRefreshTask,
): Promise<SummaryRefreshResult> {
  return await withSummaryFillSpawnSlot(async () => {
    pluginLog(
      'info',
      'diff-engine.summary_fill.dispatch',
      `spawn summary-fill agent for ${task.node.path}`,
      {
        node_id: task.node.id,
        path: task.node.path,
        source: task.node.source,
        event_kind: task.eventKind,
      },
    );

    return await enqueueSummaryRefresh(task).catch((err) => {
      pluginLog(
        'warn',
        'diff-engine.summary_fill.failed',
        (err as Error).message,
        {
          node_id: task.node.id,
        },
      );
      return { task, refreshed: false };
    });
  });
}
