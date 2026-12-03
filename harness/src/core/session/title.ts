// Session title generation normalization + legacy fallback derivation.
//
// New interactive sessions store one model-generated title derived from the
// first real user message. The last-user-query path below remains only for
// sessions created before that behavior existed and for autonomous seeds.
// Two kinds of `user` messages must be skipped by that fallback:
//   - `_synthetic` injections (steering messages / compact summaries), and
//   - tool_result-only messages (ReAct writes tool results back as `role: 'user'`
//     blocks, which carry no text).
// The derived string is single-lined and hard-capped here; the GUI applies its
// own width-based truncation on top.
//
// `SessionMeta.title` stores the generated string so it survives
// conversation-version switches. `lastUserQueryTitle` reads live history only
// as a compatibility fallback for sessions that never stored a title.

import { guiReminderTailPattern } from '@a5/sdk';
import type { ConversationLine } from './types.js';

/**
 * Upper bound on a derived title before the UI applies width-based truncation.
 * Keeps the ACP `_a5/session/list` response from carrying an entire long prompt.
 */
const TITLE_HARD_CAP = 200;
export const GENERATED_TITLE_MIN_CJK_CHARS = 4;
export const GENERATED_TITLE_MAX_CJK_CHARS = 20;
export const GENERATED_TITLE_MIN_WORDS = 2;
export const GENERATED_TITLE_MAX_WORDS = 8;
export const GENERATED_TITLE_MAX_CHARS = 60;

const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_SCRIPT_GLOBAL_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const NON_CJK_WORD_RE = /[\p{Letter}\p{Number}]+/gu;

/**
 * Trailing GUI reminder block (attachments v1 / message context v2). Derived from
 * the `@a5/sdk` marker contract so a GUI rename cannot silently leak reminder
 * text into generated titles.
 */
const GUI_REMINDER_TAIL_RE = guiReminderTailPattern();

/** Concatenate the text of an Anthropic-style content value (string or block array). */
function contentToText(content: ConversationLine['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === 'object' && 'type' in block) {
      const b = block as { type?: unknown; text?: unknown };
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    }
  }
  return parts.join('\n');
}

/**
 * Single-line + hard-cap a raw title string. Returns `null` for whitespace-only
 * input. Used by autonomous seed titles and {@link lastUserQueryTitle}; newly
 * generated interactive titles use the stricter helper below.
 */
export function normalizeTitle(raw: string): string | null {
  const visible = raw.replace(GUI_REMINDER_TAIL_RE, '');
  const oneLine = visible.replace(/\s+/g, ' ').trim();
  if (!oneLine) return null;
  return oneLine.length > TITLE_HARD_CAP
    ? `${oneLine.slice(0, TITLE_HARD_CAP)}…`
    : oneLine;
}

function capCodePoints(value: string, max: number): string {
  const chars = Array.from(value);
  if (chars.length <= max) return value;
  return `${chars.slice(0, Math.max(1, max - 1)).join('')}…`;
}

/**
 * Approximate the dominant script for mixed-language prompts. CJK characters
 * are word-like units, while adjacent Latin/Cyrillic/etc. letters form one
 * word. This keeps a Chinese sentence with an English identifier in CJK mode
 * without treating one quoted Chinese term in an English sentence as dominant.
 */
function hasDominantCjkScript(value: string): boolean {
  let cjkCharacters = 0;
  for (const char of value) {
    if (CJK_SCRIPT_RE.test(char)) cjkCharacters += 1;
  }
  if (cjkCharacters === 0) return false;
  const nonCjkWords =
    value.replace(CJK_SCRIPT_GLOBAL_RE, ' ').match(NON_CJK_WORD_RE)?.length ?? 0;
  return cjkCharacters > nonCjkWords;
}

/**
 * Sanitize and enforce the generated-title contract even if the model returns
 * wrappers or exceeds the requested length. CJK-dominant input requires a CJK
 * title; other language matching is prompt-enforced because script alone
 * cannot distinguish languages such as English, French, and Vietnamese.
 */
export function normalizeGeneratedTitle(
  raw: string,
  firstUserMessage: string,
): string | null {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return null;

  let title = firstLine
    .replace(/^#{1,6}\s*/, '')
    .replace(/^[-*]\s+/, '')
    .replace(/^(?:title|标题)\s*[:：]\s*/iu, '')
    .trim();
  const wrappers: Array<[string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ['`', '`'],
    ['“', '”'],
    ['‘', '’'],
  ];
  for (const [open, close] of wrappers) {
    if (title.startsWith(open) && title.endsWith(close)) {
      title = title.slice(open.length, -close.length).trim();
      break;
    }
  }
  title = title.replace(/\s+/g, ' ').trim();
  if (!title) return null;

  if (hasDominantCjkScript(firstUserMessage)) {
    if (!CJK_SCRIPT_RE.test(title)) return null;
    if (Array.from(title).length < GENERATED_TITLE_MIN_CJK_CHARS) return null;
    return capCodePoints(title, GENERATED_TITLE_MAX_CJK_CHARS);
  }

  const words = title.split(/\s+/);
  if (words.length < GENERATED_TITLE_MIN_WORDS) return null;
  title = words.slice(0, GENERATED_TITLE_MAX_WORDS).join(' ');
  return capCodePoints(title, GENERATED_TITLE_MAX_CHARS);
}

/** Stable first-message fallback used only when title generation fails. */
export function firstMessageFallbackTitle(raw: string): string | null {
  let title = raw.replace(/\s+/g, ' ').trim();
  if (!title) return null;
  if (hasDominantCjkScript(title)) {
    return capCodePoints(title, GENERATED_TITLE_MAX_CJK_CHARS);
  }
  title = title.split(/\s+/).slice(0, GENERATED_TITLE_MAX_WORDS).join(' ');
  return capCodePoints(title, GENERATED_TITLE_MAX_CHARS);
}

/**
 * Derive a one-line session title from its conversation, or `null` when no
 * user-authored text exists yet (e.g. a freshly created, never-prompted session).
 *
 * Fallback only: read paths prefer the stored `SessionMeta.title`. This rescans
 * the live conversation for sessions that predate the stored field, or whose
 * user messages were seeded without going through the turn loop.
 */
export function lastUserQueryTitle(messages: ConversationLine[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user' || m.display?.hidden || m._synthetic) continue;
    const title = normalizeTitle(m.display?.text ?? contentToText(m.content));
    if (title) return title;
  }
  return null;
}
