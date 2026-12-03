// System prompt three-part assembler.
//
// Order: harness base (+ skill index + workspace block) → plugin contributions
// → user customization. Each plugin owns any contribution-specific budget and
// truncation before returning its section. Tools are NOT in here — they ride
// the Messages API `tools` field (§3.5).
//
// All prose constants live in `harness/src/prompts.ts`; this file owns the
// composition logic only.

import type { SkillManifest } from '@a5/sdk';
import { localDateKey, resolveUserTimeZone } from '@a5/sdk';
import type { SystemPromptSnapshot } from '../../core/session/types.js';
import {
  HARNESS_BASE_PROMPT,
  renderSkillIndex,
  refreshSkillIndex,
  renderWorkspaceBlock,
  type SystemEnvInfo,
} from '../../prompts.js';

/**
 * Resolve the `Session started` env fields from a session's `created_at`
 * .
 *
 * Both halves matter. The date is the user's local calendar, not UTC, so it
 * cannot contradict the current-date steering; and it comes from `created_at`
 * rather than first-turn wall clock, so a session that sits idle overnight
 * still reports the day it was actually created.
 *
 * Returns `undefined` for an unusable `created_at` so the caller omits the
 * line entirely. Inventing a date here would make the prompt disagree with the
 * clock plugin, which treats the same input as "no baseline" and injects the
 * real current date — and a stated-but-wrong anchor is worse than none.
 */
export function sessionStartedEnv(
  createdAt: string | undefined,
): Pick<SystemEnvInfo, 'sessionStartedDate' | 'sessionTimeZone'> | undefined {
  if (!createdAt) return undefined;
  const at = new Date(createdAt);
  if (!Number.isFinite(at.getTime())) return undefined;
  const timeZone = resolveUserTimeZone();
  return {
    sessionStartedDate: localDateKey(timeZone, at),
    sessionTimeZone: timeZone,
  };
}

export interface AssembleInput {
  /** Plugin contributions in manifest declaration order. */
  pluginContributions: Array<{ plugin: string; raw: string }>;
  /** Optional user-supplied additions (workspace or user-level). */
  userCustomization?: string;
  /** Skill descriptions index built from harness + plugin + source skills. */
  skills: SkillManifest[];
  /**
   * Per-turn workspace context — `pwd`, name, id. Rendered into the system
   * prompt so the model can answer "what folder are you in?" without calling
   * `bash(pwd)`. Optional so existing call sites (smokes, autonomous spawns)
   * stay working with an empty context.
 */
  workspace?: { id: string; name?: string; root: string };
  /**
   * Host environment (OS, arch, session-start date) rendered into the workspace
   * block. Optional so existing call sites stay working without it.
 */
  env?: SystemEnvInfo;
}

export interface AssembleOutput {
  final: string;
  snapshot: SystemPromptSnapshot;
}

export function assembleSystemPrompt(input: AssembleInput): AssembleOutput {
  const wsBlock = renderWorkspaceBlock(input.workspace, input.env);
  const skillIndex = renderSkillIndex(input.skills);
  // Skill index before workspace block: skills are stable across a workspace's
  // sessions, while the workspace block carries the per-session `Session started`
  // date. Ordering the stable part first extends the shared Anthropic prefix
  // cache from `base` to `base + skills`.
  const parts0 = [HARNESS_BASE_PROMPT];
  if (skillIndex) parts0.push(skillIndex);
  if (wsBlock) parts0.push(wsBlock);
  const baseWithSkills = parts0.join('\n\n');

  const userCustom = input.userCustomization ?? '';

  const parts: string[] = [baseWithSkills];
  for (const contribution of input.pluginContributions) {
    if (contribution.raw.trim() !== '') parts.push(contribution.raw);
  }
  if (userCustom.trim() !== '') parts.push(userCustom);

  const final = parts.join('\n\n---\n\n');
  const assembledAt = new Date().toISOString();

  return {
    final,
    snapshot: {
      base: baseWithSkills,
      plugin_contributions: input.pluginContributions.map((contribution) => ({
        plugin: contribution.plugin,
        content: contribution.raw,
        truncated: false,
      })),
      user_customization: userCustom,
      final_assembled: final,
      assembled_at: assembledAt,
      // Record the date the block actually states, so a later reader never has
      // to re-derive it. Only when the block renders it: with
      // no workspace there is no block, and `sessionStartedEnv` omits the
      // fields for an unusable `created_at`.
      ...(wsBlock && input.env?.sessionStartedDate && input.env.sessionTimeZone
        ? {
            session_started: {
              date: input.env.sessionStartedDate,
              timezone: input.env.sessionTimeZone,
            },
          }
        : {}),
    },
  };
}

/** A request-local catalogue overlay, not a rewrite of session history. */
export function refreshSystemPromptSkills(
  snapshot: SystemPromptSnapshot,
  skills: SkillManifest[],
): string {
  // Preserve externally supplied autonomous prompt snapshots whose base is not
  // the generated harness section. Their caller owns that prompt's layout.
  if (!snapshot.base || !snapshot.final_assembled.startsWith(snapshot.base)) {
    return snapshot.final_assembled;
  }
  const base = refreshSkillIndex(snapshot.base, skills);
  return base + snapshot.final_assembled.slice(snapshot.base.length);
}
