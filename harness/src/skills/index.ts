// Skill subsystem entrypoint.
//
// The registry owns harness orchestration skills. ACI and built-in source I/O
// are exposed through structured tools, so neither the old `aci` orchestration
// skill nor thin source tool wrappers are registered as model-visible skills.

import type { SkillManifest } from '@a5/sdk';
import type { LogWriter } from '../core/logging/writer.js';
import { DEEP_RESEARCH_SKILL_CONTENT } from './definitions/deep-research.js';
import { materializeHarnessSkills } from './materialization.js';

export interface SkillDefinition extends Omit<SkillManifest, 'path'> {
  /** The `SKILL.md` entrypoint body (its front-matter is the source of truth
   * for `name` / `description`). */
  content: string;
}

// SKILL.md front-matter is what the runtime loader reads. Definitions derive
// their registry fields from it so model-visible metadata has one source.
function defineHarnessSkill(content: string): SkillDefinition {
  const { name, description } = parseSkillFrontMatter(content);
  if (!name || !description) {
    throw new Error(
      `skill content missing front-matter name/description: ${content.slice(0, 80)}…`,
    );
  }
  return {
    name,
    description,
    source: 'harness',
    content,
  };
}

function parseSkillFrontMatter(
  content: string,
): { name?: string; description?: string } {
  const lines = content.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return {};
  const out: { name?: string; description?: string } = {};
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trim() ?? '';
    if (line === '---') break;
    const m = /^(name|description):\s*(.+)$/i.exec(line);
    if (m) {
      const key = m[1]!.toLowerCase() as 'name' | 'description';
      out[key] = m[2]!.replace(/^["']|["']$/g, '').trim();
    }
  }
  return out;
}

const HARNESS_SKILL_DEFINITIONS: readonly SkillDefinition[] = [
  defineHarnessSkill(DEEP_RESEARCH_SKILL_CONTENT),
];

export { HARNESS_SKILL_DEFINITIONS };

export const ALL_SKILL_DEFINITIONS: readonly SkillDefinition[] =
  HARNESS_SKILL_DEFINITIONS;

export { userSkillPath, userSkillsRoot } from './paths.js';

const REMOVED_BUILTIN_SKILL_NAMES = [
  'aci',
  'localfs-read',
  'localfs-write',
  'webpage-read',
  'webpage-write',
] as const;

export async function ensureHarnessSkills(logger?: LogWriter): Promise<void> {
  await materializeHarnessSkills(ALL_SKILL_DEFINITIONS, REMOVED_BUILTIN_SKILL_NAMES, logger);
}
