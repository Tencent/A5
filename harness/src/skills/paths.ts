// Skill materialization paths.
//
// Leaf module: only depends on `xdgConfigA5`. Importing this from
// `aci/sources/*` does NOT pull in any skill registry / materializer code,
// so the dependency direction stays acyclic:
//
//   skills/index.ts ──► aci/sources/index.ts (data only)
//   aci/sources/* ──► skills/paths.ts        (path helper only)

import * as path from 'node:path';
import * as os from 'node:os';
import { xdgConfigA5 } from '../core/daemon/xdg.js';

/** `~/.config/a5/skills` — A5-owned skill materialization root. */
export function userSkillsRoot(): string {
  return path.join(xdgConfigA5(), 'skills');
}

/** Shared user-installed skills; discovery only, never a materialization target. */
export function sharedSkillsRoot(): string {
  return path.join(os.homedir(), '.agents', 'skills');
}

/**
 * `~/.config/a5/skills/<name>/SKILL.md` — the canonical materialization target.
 *
 * Each skill is a directory whose entrypoint is `SKILL.md`, matching the open
 * Agent Skills layout (so resources / scripts can live alongside the skill body
 * under the same `<name>/` folder).
 */
export function userSkillPath(skillName: string): string {
  return path.join(userSkillsRoot(), skillName, 'SKILL.md');
}
