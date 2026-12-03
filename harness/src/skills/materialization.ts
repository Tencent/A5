// Discovery can follow links, but built-in maintenance cannot claim
// linked user data merely because its spelling is under the A5 XDG directory.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { atomicWriteFile } from '../shared/atomic-write.js';
import { logErrorBestEffort } from '../react/error/guarded.js';
import { sharedSkillsRoot, userSkillsRoot } from './paths.js';
import type { LogWriter } from '../core/logging/writer.js';

export async function materializeHarnessSkills(
  definitions: readonly { name: string; content: string }[],
  retiredNames: readonly string[],
  logger?: LogWriter,
): Promise<void> {
  try {
    await maintainSkills(definitions, retiredNames, logger);
  } catch (error) {
    // Optional user skill paths must not prevent workspace activation.
    await logErrorBestEffort(logger, {
      kind: 'source', fields: { subsystem: 'skill_materialization', path: userSkillsRoot() },
    }, error);
  }
}

async function maintainSkills(
  definitions: readonly { name: string; content: string }[],
  retiredNames: readonly string[],
  logger?: LogWriter,
): Promise<void> {
  const root = userSkillsRoot();
  if (!await ordinaryDirectory(path.dirname(root), logger) || !await ordinaryDirectory(root, logger)) return;
  const resolvedRoot = await resolvePotentialPath(root);
  const protectedPaths = await sharedSkillTargets();
  if (overlap(resolvedRoot, protectedPaths[0]!)) {
    await reportSkipped(root, logger);
    return;
  }

  const writableDirectory = async (name: string): Promise<string | null> => {
    const directory = path.join(root, name);
    if (!await ordinaryDirectory(directory, logger)) return null;
    // Canonicalize existing children too: on case-insensitive filesystems the
    // builtin spelling can differ from the directory's actual stored case.
    const resolvedDirectory = await resolvePotentialPath(directory);
    if (protectedPaths.some((target) => overlap(resolvedDirectory, target))) {
      await reportSkipped(directory, logger);
      return null;
    }
    return directory;
  };

  for (const name of retiredNames) {
    const directory = await writableDirectory(name);
    if (directory) await fs.rm(directory, { recursive: true, force: true });
  }
  for (const definition of definitions) {
    const directory = await writableDirectory(definition.name);
    if (!directory) continue;
    const file = path.join(directory, 'SKILL.md');
    const entry = await lstatOrMissing(file);
    if (entry && !entry.isFile()) {
      await reportSkipped(file, logger);
      continue;
    }
    const current = entry ? await fs.readFile(file, 'utf8') : null;
    if (current === definition.content) continue;
    // Replace the entry instead of truncating its inode, preserving hard-linked
    // user copies. Shared symlink targets were checked before this write.
    await atomicWriteFile(file, definition.content);
  }
}

/** One discovery pass per maintenance call, independent of the builtin count. */
async function sharedSkillTargets(): Promise<string[]> {
  const root = sharedSkillsRoot();
  const targets = [await resolvePotentialPath(root)];
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return targets;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const directory = path.join(root, entry.name);
    try {
      if (entry.isSymbolicLink()) targets.push(await resolvePotentialPath(directory));
      const file = path.join(directory, 'SKILL.md');
      if ((await lstatOrMissing(file))?.isSymbolicLink()) {
        targets.push(await resolvePotentialPath(file));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') continue;
      throw error;
    }
  }
  return targets;
}

async function ordinaryDirectory(directory: string, logger?: LogWriter): Promise<boolean> {
  const entry = await lstatOrMissing(directory);
  if (!entry || entry.isDirectory()) return true;
  await reportSkipped(directory, logger);
  return false;
}

async function lstatOrMissing(file: string) {
  return fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

/** Resolve even dangling links without creating their targets. */
async function resolvePotentialPath(file: string, resolving = new Set<string>()): Promise<string> {
  const absolute = path.resolve(file);
  const parent = path.dirname(absolute);
  if (parent === absolute) return absolute;
  const realParent = await resolvePotentialPath(parent, resolving);
  const candidate = path.join(realParent, path.basename(absolute));
  let entry;
  try {
    entry = await fs.lstat(candidate);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return candidate;
    throw error;
  }
  if (!entry.isSymbolicLink()) return fs.realpath(candidate);
  if (resolving.has(candidate)) {
    throw Object.assign(new Error(`Cyclic skill path symlink: ${candidate}`), { code: 'ELOOP' });
  }
  resolving.add(candidate);
  try {
    const target = path.resolve(realParent, await fs.readlink(candidate));
    return await resolvePotentialPath(target, resolving);
  } finally {
    resolving.delete(candidate);
  }
}

function contains(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function overlap(a: string, b: string): boolean {
  return contains(a, b) || contains(b, a);
}

async function reportSkipped(file: string, logger?: LogWriter): Promise<void> {
  await logErrorBestEffort(logger, {
    kind: 'source',
    fields: { subsystem: 'skill_materialization', path: file },
  }, new Error(`Skipped built-in skill maintenance on a linked or shared path: ${file}`));
}
