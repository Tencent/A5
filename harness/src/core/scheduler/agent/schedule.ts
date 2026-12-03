import type {
  ScheduledAgentSchedule,
  ScheduledOccurrenceView,
} from './types.js';
import { ScheduledTaskDomainError } from './types.js';

export const DEFAULT_SCHEDULED_TASK_MIN_INTERVAL_MS = 300_000;
export const DEFAULT_SCHEDULED_TASK_MISFIRE_GRACE_MS = 10_000;

const CRON_CALENDAR_CYCLE_DAYS = 146_097;
const CRON_TIMEZONE_VALIDATION_YEARS = 8;
const TIMEZONE_TRANSITION_SCAN_STEP_MS = 6 * 60 * 60_000;

interface CronField {
  wildcard: boolean;
  values: Set<number>;
}

interface ParsedCron {
  minute: CronField;
  hour: CronField;
  dayOfMonth: CronField;
  month: CronField;
  dayOfWeek: CronField;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
  label: string;
}

const WEEKDAYS: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const zonedFormatters = new Map<string, Intl.DateTimeFormat>();
const forwardTransitionCache = new Map<string, readonly number[]>();

export function normalizeAndValidateSchedule(
  input: ScheduledAgentSchedule,
  createdAt: string,
  minIntervalMs = DEFAULT_SCHEDULED_TASK_MIN_INTERVAL_MS,
): ScheduledAgentSchedule {
  const createdMs = requireInstant(createdAt, 'created_at');
  let normalized: ScheduledAgentSchedule;
  switch (input.kind) {
    case 'once': {
      if (typeof input.run_at !== 'string') {
        invalid('once.run_at must be a string');
      }
      if (!hasExplicitOffset(input.run_at)) {
        invalid('once.run_at must be RFC 3339 with an explicit offset');
      }
      normalized = {
        kind: 'once',
        run_at: new Date(requireInstant(input.run_at, 'schedule.run_at')).toISOString(),
      };
      break;
    }
    case 'interval': {
      if (
        input.anchor_at !== undefined &&
        typeof input.anchor_at !== 'string'
      ) {
        invalid('interval.anchor_at must be an RFC 3339 string');
      }
      if (
        input.anchor_at !== undefined &&
        !hasExplicitOffset(input.anchor_at)
      ) {
        invalid('interval.anchor_at must be RFC 3339 with an explicit offset');
      }
      if (!Number.isInteger(input.every_ms) || input.every_ms < minIntervalMs) {
        invalid(`interval.every_ms must be an integer >= ${minIntervalMs}`);
      }
      const anchorAt =
        input.anchor_at === undefined
          ? new Date(createdMs).toISOString()
          : new Date(requireInstant(input.anchor_at, 'schedule.anchor_at')).toISOString();
      normalized = {
        kind: 'interval',
        every_ms: input.every_ms,
        anchor_at: anchorAt,
      };
      break;
    }
    case 'cron': {
      if (
        typeof input.expression !== 'string' ||
        typeof input.timezone !== 'string'
      ) {
        invalid('cron.expression and cron.timezone must be strings');
      }
      const expression = input.expression.trim().replace(/\s+/g, ' ');
      const cron = parseCron(expression);
      const timezone = input.timezone.trim();
      validateTimezone(timezone);
      validateCronMinimumInterval(
        cron,
        expression,
        timezone,
        minIntervalMs,
        createdMs,
      );
      normalized = { kind: 'cron', expression, timezone };
      break;
    }
    default:
      return invalid('unsupported schedule kind');
  }

  const previews = nextScheduleInstants(
    normalized,
    new Date(
      normalized.kind === 'once'
        ? Math.min(createdMs, Date.parse(normalized.run_at)) - 1
        : createdMs - 1,
    ).toISOString(),
    4,
  );
  if (previews.length === 0) {
    invalid('schedule has no computable occurrence');
  }
  for (let index = 1; index < previews.length; index++) {
    const delta =
      Date.parse(previews[index]!.instant) - Date.parse(previews[index - 1]!.instant);
    if (delta < minIntervalMs) {
      invalid(`schedule occurrences must be at least ${minIntervalMs}ms apart`);
    }
  }
  return normalized;
}

export function nextScheduleInstants(
  schedule: ScheduledAgentSchedule,
  after: string,
  count = 3,
  inclusive = false,
): ScheduledOccurrenceView[] {
  if (!Number.isInteger(count) || count < 1) return [];
  const afterMs = requireInstant(after, 'after');
  switch (schedule.kind) {
    case 'once': {
      const runMs = requireInstant(schedule.run_at, 'schedule.run_at');
      if (runMs < afterMs || (!inclusive && runMs === afterMs)) return [];
      return [occurrenceView(runMs, 'UTC')];
    }
    case 'interval': {
      const anchorMs = requireInstant(
        schedule.anchor_at ?? after,
        'schedule.anchor_at',
      );
      const interval = schedule.every_ms;
      if (!Number.isInteger(interval) || interval < 1) return [];
      let n = Math.max(0, Math.floor((afterMs - anchorMs) / interval));
      let candidate = anchorMs + n * interval;
      if (candidate < afterMs || (!inclusive && candidate === afterMs)) {
        n += 1;
        candidate = anchorMs + n * interval;
      }
      const out: ScheduledOccurrenceView[] = [];
      for (let index = 0; index < count; index++) {
        out.push(occurrenceView(candidate + index * interval, 'UTC'));
      }
      return out;
    }
    case 'cron':
      return nextCronInstants(schedule.expression, schedule.timezone, afterMs, count, inclusive);
  }
}

export function scheduleTimezone(schedule: ScheduledAgentSchedule): string {
  return schedule.kind === 'cron' ? schedule.timezone : 'UTC';
}

export function scheduleLocalLabel(
  schedule: ScheduledAgentSchedule,
  instant: string,
): string {
  const ms = requireInstant(instant, 'instant');
  if (schedule.kind !== 'cron') return new Date(ms).toISOString();
  return zonedParts(ms, schedule.timezone).label;
}

/**
 * Find the latest cron occurrence at or before `now` and count occurrences
 * since the already-known first due instant.  This avoids replaying every
 * missed occurrence through nextScheduleInstants(), which made frequent cron
 * schedules linear in the number of missed runs.
 */
export function latestCronOccurrence(
  expression: string,
  timezone: string,
  firstDueAt: string,
  now: number,
): { instant: string; occurrenceCount: number } {
  const firstMs = requireInstant(firstDueAt, 'first_due_at');
  const cron = parseCron(expression);
  validateTimezone(timezone);
  const minuteMs = 60_000;
  let low = Math.floor(firstMs / minuteMs) * minuteMs;
  let high = Math.floor(now / minuteMs) * minuteMs;
  let latestMs = firstMs;

  // Predicate: the first cron occurrence at/after this minute is still due.
  // It is monotonic, so a time-domain binary search finds the last occurrence
  // with only O(log elapsed-minutes) evaluator calls.
  while (low <= high) {
    const middleMinute = Math.floor((low / minuteMs + high / minuteMs) / 2);
    const middle = middleMinute * minuteMs;
    const next = nextCronInstants(
      expression,
      timezone,
      middle,
      1,
      true,
    )[0];
    const nextMs = next ? Date.parse(next.instant) : Number.POSITIVE_INFINITY;
    if (nextMs <= now) {
      latestMs = Math.max(latestMs, nextMs);
      low = Math.max(middle + minuteMs, nextMs + minuteMs);
    } else {
      high = middle - minuteMs;
    }
  }

  return {
    instant: new Date(latestMs).toISOString(),
    occurrenceCount: countCronLabels(
      cron,
      timezone,
      firstMs,
      latestMs,
    ),
  };
}

function countCronLabels(
  cron: ParsedCron,
  timezone: string,
  firstMs: number,
  latestMs: number,
): number {
  const firstLabel = zonedParts(firstMs, timezone).label;
  const latestLabel = zonedParts(latestMs, timezone).label;
  const firstDate = firstLabel.slice(0, 10);
  const latestDate = latestLabel.slice(0, 10);
  const [firstYear, firstMonth, firstDay] = firstDate.split('-').map(Number);
  const [lastYear, lastMonth, lastDay] = latestDate.split('-').map(Number);
  let dateCursor = Date.UTC(firstYear!, firstMonth! - 1, firstDay!);
  const lastDateCursor = Date.UTC(lastYear!, lastMonth! - 1, lastDay!);
  let count = 0;

  while (dateCursor <= lastDateCursor) {
    const date = new Date(dateCursor);
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    const weekday = date.getUTCDay();
    const dateKey =
      `${String(year).padStart(4, '0')}-` +
      `${String(month).padStart(2, '0')}-` +
      String(day).padStart(2, '0');
    const localDate = `${year}-${month}-${day}`;
    if (cronDateMatches(cron, month, day, weekday)) {
      count += timezoneTransitionOnDate(dateCursor, timezone, localDate)
        ? countCronLabelsByInstant(
            cron,
            timezone,
            dateCursor,
            localDate,
            firstLabel,
            latestLabel,
          )
        : countOrdinaryCronLabels(cron, dateKey, firstLabel, latestLabel);
    }
    dateCursor += 24 * 60 * 60_000;
  }
  return Math.max(1, count);
}

function countOrdinaryCronLabels(
  cron: ParsedCron,
  dateKey: string,
  firstLabel: string,
  latestLabel: string,
): number {
  let count = 0;
  for (const hour of cron.hour.values) {
    for (const minute of cron.minute.values) {
      const label = `${dateKey}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
      if (label >= firstLabel && label <= latestLabel) count += 1;
    }
  }
  return count;
}

function timezoneTransitionOnDate(
  syntheticDateMs: number,
  timezone: string,
  localDate: string,
): boolean {
  if (timezone === 'UTC') return false;
  const start = syntheticDateMs - 36 * 60 * 60_000;
  const end = syntheticDateMs + 60 * 60 * 60_000;
  let previousInstant = start;
  let previousOffset = timezoneOffsetMs(start, timezone);
  for (
    let cursor = start + 12 * 60 * 60_000;
    cursor <= end;
    cursor += 12 * 60 * 60_000
  ) {
    const offset = timezoneOffsetMs(cursor, timezone);
    if (offset !== previousOffset) {
      let low = previousInstant;
      let high = cursor;
      while (high - low > 60_000) {
        const middle =
          Math.floor((low / 60_000 + high / 60_000) / 2) * 60_000;
        if (timezoneOffsetMs(middle, timezone) === previousOffset) {
          low = middle;
        } else {
          high = middle;
        }
      }
      const beforeDate = localDateKey(zonedParts(high - 60_000, timezone));
      const afterDate = localDateKey(zonedParts(high, timezone));
      if (beforeDate === localDate || afterDate === localDate) return true;
    }
    previousInstant = cursor;
    previousOffset = offset;
  }
  return false;
}

function countCronLabelsByInstant(
  cron: ParsedCron,
  timezone: string,
  syntheticDateMs: number,
  localDate: string,
  firstLabel: string,
  latestLabel: string,
): number {
  const labels = new Set<string>();
  const start = syntheticDateMs - 36 * 60 * 60_000;
  const end = syntheticDateMs + 60 * 60 * 60_000;
  for (let cursor = start; cursor <= end; cursor += 60_000) {
    const parts = zonedParts(cursor, timezone);
    if (localDateKey(parts) !== localDate || !cronMatches(cron, parts)) continue;
    if (parts.label >= firstLabel && parts.label <= latestLabel) {
      labels.add(parts.label);
    }
  }
  return labels.size;
}

export function validateTimezone(timezone: string): void {
  if (
    !timezone ||
    timezone.toLowerCase() === 'local' ||
    (/^[A-Z]{2,5}$/.test(timezone) && timezone !== 'UTC')
  ) {
    invalid('cron.timezone must be an explicit IANA timezone');
  }
  try {
    formatterFor(timezone).format(new Date(0));
  } catch {
    invalid(`unknown IANA timezone: ${timezone}`);
  }
}

function nextCronInstants(
  expression: string,
  timezone: string,
  afterMs: number,
  count: number,
  inclusive: boolean,
): ScheduledOccurrenceView[] {
  const cron = parseCron(expression);
  validateTimezone(timezone);
  const minute = 60_000;
  let cursor = Math.floor(afterMs / minute) * minute;
  if (!inclusive || cursor < afterMs) cursor += minute;
  const end = cursor + 366 * 24 * 60 * minute * CRON_TIMEZONE_VALIDATION_YEARS;
  const out: ScheduledOccurrenceView[] = [];
  const seenLabels = new Set<string>();
  if (!inclusive && afterMs % minute === 0) {
    seenLabels.add(zonedParts(afterMs, timezone).label);
  }
  while (cursor <= end && out.length < count) {
    const parts = zonedParts(cursor, timezone);
    if (
      !cronDateMatches(
        cron,
        parts.month,
        parts.day,
        parts.weekday,
      )
    ) {
      cursor = firstInstantOfNextLocalDate(
        cursor,
        end,
        timezone,
        localDateKey(parts),
      );
      continue;
    }
    if (!cronMatches(cron, parts)) {
      cursor += minute;
      continue;
    }
    // During fall-back, the same wall-clock label maps to two UTC instants.
    // Executes only the first.
    if (
      seenLabels.has(parts.label) ||
      hasEarlierInstantWithLocalLabel(cursor, timezone, parts.label)
    ) {
      cursor += minute;
      continue;
    }
    seenLabels.add(parts.label);
    out.push({
      instant: new Date(cursor).toISOString(),
      display_time: parts.label,
      timezone,
    });
    cursor += minute;
  }
  return out;
}

function firstInstantOfNextLocalDate(
  cursor: number,
  end: number,
  timezone: string,
  currentDate: string,
): number {
  const minute = 60_000;
  const coarseStep = 6 * 60 * minute;
  let sameDate = cursor;
  let differentDate = Math.min(end, cursor + coarseStep);
  while (
    differentDate <= end &&
    localDateKey(zonedParts(differentDate, timezone)) === currentDate
  ) {
    if (differentDate === end) return end + minute;
    sameDate = differentDate;
    differentDate = Math.min(end, differentDate + coarseStep);
  }
  if (
    localDateKey(zonedParts(differentDate, timezone)) === currentDate
  ) {
    return end + minute;
  }

  let low = Math.floor(sameDate / minute);
  let high = Math.ceil(differentDate / minute);
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (
      localDateKey(zonedParts(middle * minute, timezone)) === currentDate
    ) {
      low = middle;
    } else {
      high = middle;
    }
  }
  return high * minute;
}

function hasEarlierInstantWithLocalLabel(
  instantMs: number,
  timezone: string,
  label: string,
): boolean {
  const currentOffset = timezoneOffsetMs(instantMs, timezone);
  const earlierOffset = timezoneOffsetMs(
    instantMs - 3 * 60 * 60_000,
    timezone,
  );
  const repeatedWidth = earlierOffset - currentOffset;
  return (
    repeatedWidth > 0 &&
    zonedParts(instantMs - repeatedWidth, timezone).label === label
  );
}

function timezoneOffsetMs(instantMs: number, timezone: string): number {
  const parts = zonedParts(instantMs, timezone);
  return (
    Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
    ) - instantMs
  );
}

function parseCron(expression: string): ParsedCron {
  if (!expression || expression.startsWith('@')) {
    return invalid('cron.expression must be a standard five-field expression');
  }
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    return invalid('cron.expression must contain exactly five fields');
  }
  return {
    minute: parseCronField(fields[0]!, 0, 59, false, 'minute'),
    hour: parseCronField(fields[1]!, 0, 23, false, 'hour'),
    dayOfMonth: parseCronField(fields[2]!, 1, 31, false, 'day-of-month'),
    month: parseCronField(fields[3]!, 1, 12, false, 'month'),
    dayOfWeek: parseCronField(fields[4]!, 0, 7, true, 'day-of-week'),
  };
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  sundaySeven: boolean,
  label: string,
): CronField {
  if (/[?LW#]/i.test(raw)) {
    return invalid(`cron ${label} contains an unsupported extension`);
  }
  const values = new Set<number>();
  const wildcard = raw === '*' || raw.startsWith('*/');
  for (const part of raw.split(',')) {
    if (!part) return invalid(`cron ${label} contains an empty list item`);
    const [base, stepRaw, ...extra] = part.split('/');
    if (extra.length > 0 || base === undefined) {
      return invalid(`cron ${label} has an invalid step`);
    }
    const step =
      stepRaw === undefined ? 1 : parseInteger(stepRaw, 1, max - min + 1, label);
    let start: number;
    let end: number;
    if (base === '*') {
      start = min;
      end = max;
    } else if (base.includes('-')) {
      const range = base.split('-');
      if (range.length !== 2) return invalid(`cron ${label} has an invalid range`);
      start = parseInteger(range[0]!, min, max, label);
      end = parseInteger(range[1]!, min, max, label);
      if (end < start) return invalid(`cron ${label} range must be ascending`);
    } else {
      start = parseInteger(base, min, max, label);
      end = stepRaw === undefined ? start : max;
    }
    for (let value = start; value <= end; value += step) {
      values.add(sundaySeven && value === 7 ? 0 : value);
    }
  }
  return { wildcard, values };
}

function cronMatches(cron: ParsedCron, parts: ZonedParts): boolean {
  if (
    !cron.minute.values.has(parts.minute) ||
    !cron.hour.values.has(parts.hour)
  ) {
    return false;
  }
  return cronDateMatches(
    cron,
    parts.month,
    parts.day,
    parts.weekday,
  );
}

function cronDateMatches(
  cron: ParsedCron,
  month: number,
  day: number,
  weekday: number,
): boolean {
  if (!cron.month.values.has(month)) return false;
  const dom = cron.dayOfMonth.values.has(day);
  const dow = cron.dayOfWeek.values.has(weekday);
  if (!cron.dayOfMonth.wildcard && !cron.dayOfWeek.wildcard) {
    return dom || dow;
  }
  return dom && dow;
}

/**
 * Five-field cron calendars repeat every 400 Gregorian years. Analyze that
 * complete date cycle plus every selected minute-of-day, rather than assuming
 * the first few preview occurrences expose the minimum gap.
 */
function validateCronMinimumInterval(
  cron: ParsedCron,
  expression: string,
  timezone: string,
  minIntervalMs: number,
  createdMs: number,
): void {
  const minuteMs = 60_000;
  const dayMs = 24 * 60 * minuteMs;
  const times = [...cron.hour.values]
    .flatMap((hour) =>
      [...cron.minute.values].map((minute) => hour * 60 + minute),
    )
    .sort((left, right) => left - right);
  if (times.length === 0) return;

  for (let index = 1; index < times.length; index++) {
    if ((times[index]! - times[index - 1]!) * minuteMs < minIntervalMs) {
      invalid(`schedule occurrences must be at least ${minIntervalMs}ms apart`);
    }
  }

  const firstMinute = times[0]!;
  const lastMinute = times[times.length - 1]!;
  const adjacentDayGap =
    (24 * 60 - lastMinute + firstMinute) * minuteMs;
  if (adjacentDayGap < minIntervalMs) {
    const cycleStart = Date.UTC(2000, 0, 1);
    let firstMatchingDay: number | null = null;
    let previousMatchingDay: number | null = null;
    for (let dayIndex = 0; dayIndex < CRON_CALENDAR_CYCLE_DAYS; dayIndex++) {
      const date = new Date(cycleStart + dayIndex * dayMs);
      if (
        !cronDateMatches(
          cron,
          date.getUTCMonth() + 1,
          date.getUTCDate(),
          date.getUTCDay(),
        )
      ) {
        continue;
      }
      firstMatchingDay ??= dayIndex;
      if (
        previousMatchingDay !== null &&
        (dayIndex - previousMatchingDay - 1) * dayMs + adjacentDayGap <
          minIntervalMs
      ) {
        invalid(`schedule occurrences must be at least ${minIntervalMs}ms apart`);
      }
      previousMatchingDay = dayIndex;
    }
    if (
      firstMatchingDay !== null &&
      previousMatchingDay !== null &&
      (CRON_CALENDAR_CYCLE_DAYS +
        firstMatchingDay -
        previousMatchingDay -
        1) *
          dayMs +
        adjacentDayGap <
        minIntervalMs
    ) {
      invalid(`schedule occurrences must be at least ${minIntervalMs}ms apart`);
    }
  }

  validateCronTimezoneTransitions(
    expression,
    timezone,
    minIntervalMs,
    createdMs,
  );
}

/**
 * A spring-forward transition can make two valid wall-clock occurrences
 * closer together than their local labels imply. Inspect the adjacent cron
 * instants around every forward offset transition in the evaluator's
 * eight-year computation horizon. Fall-back transitions only lengthen the
 * gap; nextCronInstants() already handles nonexistent and repeated labels.
 */
function validateCronTimezoneTransitions(
  expression: string,
  timezone: string,
  minIntervalMs: number,
  createdMs: number,
): void {
  const minuteMs = 60_000;
  if (timezone === 'UTC' || minIntervalMs <= minuteMs) return;

  for (const transition of forwardTimezoneTransitions(timezone, createdMs)) {
    const windowEnd = transition + minIntervalMs;
    const occurrences = nextCronInstants(
      expression,
      timezone,
      transition - minIntervalMs,
      3,
      true,
    );
    let previous: number | null = null;
    for (const occurrence of occurrences) {
      const instant = Date.parse(occurrence.instant);
      if (instant > windowEnd) break;
      if (previous !== null && instant - previous < minIntervalMs) {
        invalid(`schedule occurrences must be at least ${minIntervalMs}ms apart`);
      }
      previous = instant;
    }
  }
}

function forwardTimezoneTransitions(
  timezone: string,
  referenceMs: number,
): readonly number[] {
  const referenceYear = new Date(referenceMs).getUTCFullYear();
  const cacheKey = `${timezone}:${referenceYear}`;
  const cached = forwardTransitionCache.get(cacheKey);
  if (cached) return cached;

  const minuteMs = 60_000;
  const start = Date.UTC(referenceYear, 0, 1);
  const end = Date.UTC(
    referenceYear + CRON_TIMEZONE_VALIDATION_YEARS,
    0,
    1,
  );
  const transitions: number[] = [];
  let previousInstant = start;
  let previousOffset = timezoneOffsetMs(previousInstant, timezone);
  while (previousInstant < end) {
    const instant = Math.min(
      end,
      previousInstant + TIMEZONE_TRANSITION_SCAN_STEP_MS,
    );
    const offset = timezoneOffsetMs(instant, timezone);
    if (offset !== previousOffset) {
      let low = Math.floor(previousInstant / minuteMs);
      let high = Math.ceil(instant / minuteMs);
      while (high - low > 1) {
        const middle = Math.floor((low + high) / 2);
        if (timezoneOffsetMs(middle * minuteMs, timezone) === previousOffset) {
          low = middle;
        } else {
          high = middle;
        }
      }
      const transition = high * minuteMs;
      const nextOffset = timezoneOffsetMs(transition, timezone);
      if (nextOffset > previousOffset) transitions.push(transition);
    }
    previousInstant = instant;
    previousOffset = offset;
  }
  forwardTransitionCache.set(cacheKey, transitions);
  return transitions;
}

function localDateKey(parts: ZonedParts): string {
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function formatterFor(timezone: string): Intl.DateTimeFormat {
  const existing = zonedFormatters.get(timezone);
  if (existing) return existing;
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    calendar: 'gregory',
    numberingSystem: 'latn',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  });
  zonedFormatters.set(timezone, formatter);
  return formatter;
}

function zonedParts(ms: number, timezone: string): ZonedParts {
  const values: Record<string, string> = {};
  for (const part of formatterFor(timezone).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') values[part.type] = part.value;
  }
  const weekday = WEEKDAYS[values['weekday'] ?? ''];
  if (weekday === undefined) return invalid(`could not resolve weekday in ${timezone}`);
  const year = Number(values['year']);
  const month = Number(values['month']);
  const day = Number(values['day']);
  const hour = Number(values['hour']);
  const minute = Number(values['minute']);
  return {
    year,
    month,
    day,
    hour,
    minute,
    weekday,
    label: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

function occurrenceView(ms: number, timezone: string): ScheduledOccurrenceView {
  const instant = new Date(ms).toISOString();
  return {
    instant,
    display_time:
      timezone === 'UTC' ? instant : zonedParts(ms, timezone).label,
    timezone,
  };
}

function requireInstant(value: string, label: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) invalid(`${label} must be a valid RFC 3339 instant`);
  return parsed;
}

function hasExplicitOffset(value: string): boolean {
  return /(?:Z|[+-]\d{2}:\d{2})$/i.test(value);
}

function parseInteger(raw: string, min: number, max: number, label: string): number {
  if (!/^\d+$/.test(raw)) return invalid(`cron ${label} must be numeric`);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    return invalid(`cron ${label} must be between ${min} and ${max}`);
  }
  return value;
}

function invalid(message: string): never {
  throw new ScheduledTaskDomainError('scheduled_task_invalid', message);
}
