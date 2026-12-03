// `session.user_message` hook — the cross-day decision.

import {
  getSessionAnnotationIndex,
  getSessionMeta,
  pluginLog,
} from '@a5/sdk/runtime';
import {
  isCalendarDateKey,
  isSupportedTimeZone,
  localDateKey,
  resolveUserTimeZone,
} from '@a5/sdk';
import type { EventMap, HookResult } from '@a5/sdk';
import type { SessionAnnotationIndexEntry } from '@a5/sdk/runtime';
import {
  CURRENT_DATE_NAMESPACE,
  CURRENT_DATE_SLOT,
  currentDateAnnotations,
  parseCurrentDateIdentity,
  type CurrentDateIdentity,
} from './annotation.js';
import { renderCurrentDateSteering } from './prompts.js';

type Payload = EventMap['session.user_message'];

/**
 * Inject the current date when it differs from this session's baseline.
 *
 * Only reached for interactive user turns: `runTurn()` fires
 * `session.user_message` exclusively when `userInput` is present, and every
 * autonomous entry point passes `null`. The explicit `type`
 * check below is belt-and-braces.
 */
export async function currentDateHook(
  payload: Payload,
): Promise<HookResult<'session.user_message'>> {
  const { workspace_id: workspaceId, session_id: sessionId } = payload;
  if (!workspaceId || !sessionId) return {};

  const meta = await getSessionMeta(workspaceId, sessionId).catch(() => null);
  if (!meta || meta.type !== 'interactive') return {};

  const timezone = resolveUserTimeZone();
  const today = localDateKey(timezone);

  const baseline = await resolveBaseline({
    workspaceId,
    sessionId,
    promptStated: meta.session_started,
    createdAt: meta.created_at,
    timezone,
  });

  // Comparing the timezone too, not just the date: after the user changes
  // `A5_USER_TIMEZONE` the previously delivered date was stated in a frame of
  // reference that no longer holds. Timezones rarely change, so this cannot
  // cause day-to-day re-injection.
  if (
    baseline !== null &&
    baseline.date === today &&
    baseline.timezone === timezone
  ) {
    return {};
  }

  const identity: CurrentDateIdentity = { date: today, timezone };
  return {
    additional_context: renderCurrentDateSteering(today, timezone),
    annotations: currentDateAnnotations(identity),
    // One slot, keyed without the date: a notice queued on a turn whose model
    // call then failed must be *replaced* by the next day's, not sit beside it.
    // Including the date would put them in different slots and the model would
    // read two contradicting `Current date` lines in one message.
    supersede_key: CURRENT_DATE_SLOT,
  };
}

/**
 * The date this session was last told.
 *
 * Returns `null` when that cannot be established, which forces an injection —
 * the safe direction, since the alternative is a model silently working from a
 * stale date.
 */
async function resolveBaseline(args: {
  workspaceId: string;
  sessionId: string;
  promptStated: CurrentDateIdentity | undefined;
  createdAt: string | undefined;
  timezone: string;
}): Promise<CurrentDateIdentity | null> {
  const { workspaceId, sessionId, promptStated, createdAt, timezone } = args;

  // An IPC failure degrades to "never told" rather than failing the
  // foreground turn: worst case one extra injection.
  const index = await getSessionAnnotationIndex(workspaceId, sessionId, [
    CURRENT_DATE_NAMESPACE,
  ]).catch((error: unknown) => {
    pluginLog(
      'warn',
      'clock.annotation_index_unavailable',
      'falling back to the date stated by the frozen system prompt',
      {
        session_id: sessionId,
        error: error instanceof Error ? error.message : String(error),
      },
    );
    return {} as Record<string, SessionAnnotationIndexEntry>;
  });

  const recorded = parseCurrentDateIdentity(
    index[CURRENT_DATE_NAMESPACE]?.data,
  );
  if (recorded) return recorded;

  // Never successfully steered, so the baseline is whatever the frozen system
  // prompt states — that snapshot *is* the record of what the model was told.
  //
  // Deliberately not re-derived from `created_at`: a forked session inherits
  // its parent's snapshot verbatim but gets a fresh `created_at`, so deriving
  // would claim the model already knows today's date while the prompt it can
  // actually read still names the parent's start day.
  if (promptStated) {
    return isCalendarDateKey(promptStated.date) &&
      isSupportedTimeZone(promptStated.timezone)
      ? promptStated
      : null;
  }

  // No recorded date and no prompt line — a legacy session predating this
  // field, or one assembled without a workspace block. `created_at` is the
  // last resort; for those sessions it is also what the prompt would have
  // stated. Costs at most one extra injection, with no text-based migration
  // guesswork.
  if (!createdAt) return null;
  const parsed = new Date(createdAt);
  if (!Number.isFinite(parsed.getTime())) return null;
  return { date: localDateKey(timezone, parsed), timezone };
}
