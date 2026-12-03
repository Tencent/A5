import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Session } from '../../../core/session/index.js';
import { atomicWriteFile, atomicWriteJson } from '../../../shared/atomic-write.js';
import { KeyedSerialQueue } from '../../../shared/with-timeout.js';
import {
  atomicWriteText,
  clearFileSnapshot,
  withFileMutationLock,
  type ExistingTextTarget,
} from './file-mutation.js';

const FILE_UNDO_DIRNAME = 'file_undo';
const MANIFEST_FILENAME = 'manifest.json';
const checkpointQueue = new KeyedSerialQueue<string>();

interface FileUndoEntryV1 {
  path: string;
  before_digest: string | null;
  before_mode: number | null;
  backup_blob: string | null;
  after_digest: string;
  after_mode: number;
}

interface FileUndoManifestV1 {
  schema_version: 1;
  turn_id: string;
  updated_at: string;
  entries: FileUndoEntryV1[];
}

export interface FileUndoSummary {
  turn_id: string;
  file_count: number;
  paths: string[];
}

export interface FileUndoResult {
  restored_paths: string[];
  conflicted_paths: string[];
}

/**
 * Keep one bounded, hidden checkpoint for the latest interactive turn that
 * changed workspace files through A5's edit/write tools. The first preimage
 * wins for each path; later writes in the same turn only advance the digest
 * fence used to protect subsequent human edits.
  */
export async function recordFileUndoMutation(input: {
  session: Session;
  turnId: string;
  absPath: string;
  previous: ExistingTextTarget | null;
  nextContent: string;
  reportError: (
    error: unknown,
    fields: Record<string, unknown>,
  ) => Promise<void>;
}): Promise<void> {
  if (input.session.meta.type !== 'interactive' || !input.turnId) return;
  const relativePath = workspaceRelativePath(input.session, input.absPath);
  if (relativePath === null || isA5InternalPath(relativePath)) return;
  const nextBytes = Buffer.from(input.nextContent, 'utf8');

  try {
    await checkpointQueue.run(input.session.dir, async () => {
      const nextStat = await fs.lstat(input.absPath);
      if (!nextStat.isFile() || nextStat.isSymbolicLink()) return;
      const nextMode = nextStat.mode & 0o7777;
      let manifest = await loadManifest(input.session);
      if (!manifest || manifest.turn_id !== input.turnId) {
        await fs.rm(checkpointDir(input.session), { recursive: true, force: true });
        manifest = {
          schema_version: 1,
          turn_id: input.turnId,
          updated_at: new Date().toISOString(),
          entries: [],
        };
      }

      let entry = manifest.entries.find((candidate) => candidate.path === relativePath);
      if (!entry) {
        const beforeBytes = input.previous === null
          ? null
          : Buffer.from(input.previous.content, 'utf8');
        const beforeDigest = beforeBytes === null ? null : sha256(beforeBytes);
        const backupBlob = beforeBytes === null ? null : `${beforeDigest}.txt`;
        if (beforeBytes !== null && backupBlob !== null) {
          const blobPath = path.join(checkpointDir(input.session), 'blobs', backupBlob);
          try {
            await fs.access(blobPath);
          } catch (error) {
            if (errnoOf(error) !== 'ENOENT') throw error;
            await atomicWriteFile(blobPath, beforeBytes, { mode: 0o600 });
          }
        }
        entry = {
          path: relativePath,
          before_digest: beforeDigest,
          before_mode: input.previous?.mode ?? null,
          backup_blob: backupBlob,
          after_digest: sha256(nextBytes),
          after_mode: nextMode,
        };
        manifest.entries.push(entry);
      } else {
        entry.after_digest = sha256(nextBytes);
        entry.after_mode = nextMode;
      }

      if (entry.before_digest !== null && entry.before_digest === entry.after_digest) {
        manifest.entries = manifest.entries.filter((candidate) => candidate !== entry);
      }
      if (manifest.entries.length === 0) {
        await fs.rm(checkpointDir(input.session), { recursive: true, force: true });
        return;
      }
      manifest.updated_at = new Date().toISOString();
      await atomicWriteJson(manifestPath(input.session), manifest, { mode: 0o600 });
    });
  } catch (error) {
    // The workspace mutation is already committed before this auxiliary
    // checkpoint runs. Fail open so the tool result remains truthful, but use
    // the canonical structured error logger so the loss of undo capability is
    // visible and diagnosable.
    await input.reportError(error, {
      operation: 'file_undo.checkpoint',
      path: relativePath,
      resolved: input.absPath,
      turn_id: input.turnId,
    });
  }
}

export async function loadFileUndoSummary(
  session: Session,
): Promise<FileUndoSummary | null> {
  return checkpointQueue.run(session.dir, async () => {
    const manifest = await loadManifest(session);
    if (!manifest || manifest.entries.length === 0) return null;
    return {
      turn_id: manifest.turn_id,
      file_count: manifest.entries.length,
      paths: manifest.entries.map((entry) => entry.path),
    };
  });
}

/** Restore only paths that still exactly match the bytes A5 last wrote. */
export async function undoTurnFileChanges(
  session: Session,
  turnId: string,
): Promise<FileUndoResult> {
  const snapshot = await checkpointQueue.run(session.dir, async () => {
    const manifest = await loadManifest(session);
    if (!manifest || manifest.turn_id !== turnId) {
      return null;
    }
    const beforeByPath = new Map<string, Buffer | null>();
    for (const entry of manifest.entries) {
      if (entry.backup_blob === null) {
        beforeByPath.set(entry.path, null);
        continue;
      }
      beforeByPath.set(
        entry.path,
        await fs.readFile(path.join(checkpointDir(session), 'blobs', entry.backup_blob)),
      );
    }
    return { manifest, beforeByPath };
  });
  if (!snapshot) return { restored_paths: [], conflicted_paths: [] };

  const restoredPaths: string[] = [];
  const conflictedPaths: string[] = [];
  for (const entry of snapshot.manifest.entries) {
    const absPath = path.resolve(session.workspace.root, entry.path);
    const beforeBytes = snapshot.beforeByPath.get(entry.path);
    const restored = await withFileMutationLock(absPath, async () =>
      restoreEntry(session, absPath, entry, beforeBytes));
    if (restored) {
      restoredPaths.push(entry.path);
    } else {
      conflictedPaths.push(entry.path);
    }
  }

  await checkpointQueue.run(session.dir, async () => {
    const manifest = await loadManifest(session);
    if (!manifest || manifest.turn_id !== turnId) return;
    const restored = new Set(restoredPaths);
    const remaining = manifest.entries.filter((entry) => !restored.has(entry.path));
    if (remaining.length === 0) {
      await fs.rm(checkpointDir(session), { recursive: true, force: true });
    } else {
      manifest.entries = remaining;
      manifest.updated_at = new Date().toISOString();
      await atomicWriteJson(manifestPath(session), manifest, { mode: 0o600 });
    }
  });
  return {
    restored_paths: restoredPaths,
    conflicted_paths: conflictedPaths,
  };
}

async function restoreEntry(
  session: Session,
  absPath: string,
  entry: FileUndoEntryV1,
  beforeBytes: Buffer | null | undefined,
): Promise<boolean> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  let currentBytes: Buffer;
  try {
    stat = await fs.lstat(absPath);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
    currentBytes = await fs.readFile(absPath);
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return false;
    throw error;
  }
  if (sha256(currentBytes) !== entry.after_digest) return false;
  if ((stat.mode & 0o7777) !== entry.after_mode) return false;

  if (entry.before_digest === null) {
    await fs.unlink(absPath);
    await clearFileSnapshot(session, absPath);
    return true;
  }
  if (entry.backup_blob === null || beforeBytes === null || beforeBytes === undefined) return false;
  if (sha256(beforeBytes) !== entry.before_digest) return false;
  await atomicWriteText(
    session,
    absPath,
    beforeBytes.toString('utf8'),
    {
      content: currentBytes.toString('utf8'),
      digest: entry.after_digest,
      mode: entry.before_mode ?? (stat.mode & 0o7777),
    },
  );
  return true;
}

async function loadManifest(session: Session): Promise<FileUndoManifestV1 | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await fs.readFile(manifestPath(session), 'utf8'));
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return null;
    throw error;
  }
  if (!isManifest(raw)) {
    throw new Error(`invalid file undo manifest: ${manifestPath(session)}`);
  }
  return raw;
}

function isManifest(value: unknown): value is FileUndoManifestV1 {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<FileUndoManifestV1>;
  return candidate.schema_version === 1
    && typeof candidate.turn_id === 'string'
    && typeof candidate.updated_at === 'string'
    && Array.isArray(candidate.entries)
    && candidate.entries.every(isEntry);
}

function isEntry(value: unknown): value is FileUndoEntryV1 {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<FileUndoEntryV1>;
  return typeof candidate.path === 'string'
    && !path.isAbsolute(candidate.path)
    && candidate.path !== '..'
    && !candidate.path.startsWith(`..${path.sep}`)
    && (typeof candidate.before_digest === 'string' || candidate.before_digest === null)
    && (typeof candidate.before_mode === 'number' || candidate.before_mode === null)
    && (typeof candidate.backup_blob === 'string' || candidate.backup_blob === null)
    && typeof candidate.after_digest === 'string'
    && typeof candidate.after_mode === 'number';
}

function checkpointDir(session: Session): string {
  return path.join(session.dir, FILE_UNDO_DIRNAME);
}

function manifestPath(session: Session): string {
  return path.join(checkpointDir(session), MANIFEST_FILENAME);
}

function workspaceRelativePath(session: Session, absPath: string): string | null {
  const relative = path.relative(session.workspace.root, absPath);
  if (
    relative.length === 0
    || path.isAbsolute(relative)
    || relative === '..'
    || relative.startsWith(`..${path.sep}`)
  ) return null;
  return relative;
}

function isA5InternalPath(relativePath: string): boolean {
  return relativePath === '.a5' || relativePath.startsWith(`.a5${path.sep}`);
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function errnoOf(error: unknown): string {
  if (
    error !== null
    && typeof error === 'object'
    && 'code' in error
    && typeof (error as { code?: unknown }).code === 'string'
  ) {
    return (error as { code: string }).code;
  }
  return 'UNKNOWN';
}
