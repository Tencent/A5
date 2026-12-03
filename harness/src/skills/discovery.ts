// One read-only catalogue for the GUI, explicit calls and each turn.
import { promises as fs, type Dirent } from 'node:fs';
import * as path from 'node:path';
import type { SkillManifest } from '@a5/sdk';
import { JSON_SCHEMA, load as loadYaml } from 'js-yaml';
import type { HarnessServices } from '../core/services.js';
import { logErrorBestEffort } from '../react/error/guarded.js';
import { sharedSkillsRoot, userSkillsRoot } from './paths.js';

export async function collectSkillsForWorkspace(
  services: HarnessServices,
  workspaceId: string,
): Promise<SkillManifest[]> {
  const skills: SkillManifest[] = [];
  const names = new Set<string>();
  const paths = new Set<string>();
  const report = async (error: unknown, source: string, filePath: string, operation: string) => {
    const scope = {
      kind: 'source' as const,
      workspaceId,
      fields: { subsystem: 'skill_discovery', skill_source: source, path: filePath, operation },
    };
    // A missing diagnostic writer must not turn one broken skill into a failed
    // catalogue. Keep both the logging failure and the original filesystem error.
    let writer;
    try {
      writer = await services.pickLog(workspaceId);
    } catch (logError) {
      writer = services.daemonLog;
      await logErrorBestEffort(writer, scope, logError);
    }
    await logErrorBestEffort(writer, scope, error);
  };
  const add = (skill: SkillManifest) => {
    if (names.has(skill.name) || paths.has(skill.path)) return;
    names.add(skill.name);
    paths.add(skill.path);
    skills.push(skill);
  };

  for (const [root, source] of [
    [userSkillsRoot(), 'harness'],
    [sharedSkillsRoot(), 'shared'],
  ] as const) {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch (error) {
      // Distinguish an absent optional root from a dangling root symlink.
      if (isMissing(error)) {
        try {
          await fs.lstat(root);
        } catch (statError) {
          if (isMissing(statError)) continue;
          await report(statError, source, root, 'lstat_root');
          continue;
        }
      }
      await report(error, source, root, 'readdir');
      continue;
    }
    entries.sort((a, b) => compare(a.name, b.name));
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const directory = path.join(root, entry.name);
      let filePath = directory;
      let operation = 'stat_directory';
      try {
        if (entry.isSymbolicLink() && !(await fs.stat(directory)).isDirectory()) continue;
        filePath = path.join(directory, 'SKILL.md');
        operation = 'lstat_entrypoint';
        // A plain directory without SKILL.md is not a broken skill. lstat
        // still distinguishes a dangling SKILL.md link from a missing file.
        const entrypoint = await fs.lstat(filePath);
        if (!entrypoint.isFile() && !entrypoint.isSymbolicLink()) continue;
        operation = 'realpath';
        const realPath = await fs.realpath(filePath);
        operation = 'stat_entrypoint';
        if (!(await fs.stat(realPath)).isFile()) continue;
        operation = 'read';
        const content = await fs.readFile(realPath, 'utf8');
        const metadata = readSkillDescription(content, entry.name);
        if (metadata.error) await report(metadata.error, source, realPath, 'parse_metadata');
        add({
          name: entry.name,
          description: metadata.description,
          path: realPath,
          source,
        });
      } catch (error) {
        if (operation === 'lstat_entrypoint' && isMissing(error)) continue;
        await report(error, source, filePath, operation);
      }
    }
  }

  const pluginSkills = services.pluginHostFor(workspaceId)?.registry.allSkills() ?? [];
  pluginSkills.sort((a, b) => compare(a.name, b.name)
    || compare(a.owner ?? '', b.owner ?? '') || compare(a.path, b.path));
  for (const skill of pluginSkills) {
    try {
      const realPath = await fs.realpath(skill.path);
      if (!(await fs.stat(realPath)).isFile()) continue;
      // A broken higher-priority entry must not reserve its name or file.
      await fs.readFile(realPath, 'utf8');
      add({ ...skill, path: realPath });
    } catch (error) {
      await report(error, skill.source, skill.path, 'read_plugin');
    }
  }
  return skills;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function readSkillDescription(content: string, fallback: string): { description: string; error?: unknown } {
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  let body = content;
  let error: unknown;
  if (frontmatter) {
    body = content.slice(frontmatter[0].length);
    try {
      const metadata: unknown = loadYaml(frontmatter[1]!, { schema: JSON_SCHEMA });
      if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
        const description = (metadata as Record<string, unknown>)['description'];
        if (typeof description === 'string' && description.trim()) {
          return { description: description.trim().replace(/\s+/g, ' ') };
        }
      }
    } catch (parseError) {
      error = parseError;
    }
  }
  const paragraph: string[] = [];
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') {
      if (paragraph.length > 0) break;
      continue;
    }
    if (line.startsWith('#') || line === '---') continue;
    paragraph.push(line);
  }
  return {
    description: paragraph.length > 0 ? paragraph.join(' ').replace(/\s+/g, ' ') : fallback,
    ...(error ? { error } : {}),
  };
}
