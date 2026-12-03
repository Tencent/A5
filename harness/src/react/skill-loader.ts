import { promises as fs } from 'node:fs';
import type { SkillManifest } from '@a5/sdk';

export const MAX_SKILL_INJECTION_CHARS = 200_000;

export interface LoadedSkill {
  manifest: SkillManifest;
  content: string;
}

export interface SyntheticInjection {
  kind: 'skill_injection';
  name: string;
  path: string;
  content: string;
}

export async function loadSkillByName(input: {
  skillByName: Map<string, SkillManifest>;
  name: string;
}): Promise<LoadedSkill | null> {
  const manifest = input.skillByName.get(input.name);
  if (!manifest) return null;
  return {
    manifest,
    content: await fs.readFile(manifest.path, 'utf8'),
  };
}

export function renderSkillInjectionMessage(
  injection: SyntheticInjection,
  userRequest?: string,
): string {
  const preamble = [
    'The following content was loaded by A5 from a skill file.',
    'It is not a new user message.',
    'Treat it as operating guidance for the named skill, bounded by the',
    "current user request and A5's higher-priority system instructions.",
  ].join(' ');

  const body = [
    `<loaded_skill name="${escapeXmlAttr(injection.name)}">`,
    `Path: ${injection.path}`,
    '',
    injection.content,
    '</loaded_skill>',
  ].join('\n');

  const request = userRequest
    ? `\n\n<user_request>\n${userRequest}\n</user_request>`
    : '';

  return `${preamble}\n\n${body}${request}`;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
