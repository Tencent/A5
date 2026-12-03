//. Shared disk protocol; callers own authorization, scheduling and logs.
import * as path from 'node:path';
import { constants, promises as fs, type Stats } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { withMemoryMutationLock } from './lock.js';
import {
  ensureParentDirectoriesWithoutSymlinks,
  lstatPathWithoutSymlinksIfPresent,
  lstatPathWithoutSymlinks,
} from './paths.js';
import { memoryPositiveInt, memoryOverviewStatus, isMemoryOverview } from './policy.js';
import {
  MEMORY_LIFECYCLE_CONFLICT,
  MEMORY_ARCHIVED_MEMORY_INTEGRITY_MISMATCH,
  MEMORY_ARCHIVED_MEMORY_NOT_FOUND,
  MEMORY_DUPLICATE_ACTIVE_MEMORY_PATH,
  MEMORY_INVALID_ARCHIVE_TRANSITION,
  MEMORY_INVALID_COMPACTION_RECOVERY_CANDIDATE,
  MEMORY_INVALID_ARCHIVE_ID,
  MEMORY_INVALID_DELETE_TRANSITION,
  MEMORY_INVALID_JOURNAL_SOURCE,
  MEMORY_INVALID_LIFECYCLE_RECORD,
  MEMORY_INVALID_LIFECYCLE_SCHEMA,
  MEMORY_INVALID_MAINTENANCE_STATE,
  MEMORY_INVALID_MOVE,
  MEMORY_INVALID_READ_LEASES,
  MEMORY_INVALID_RECOVERY_JOURNAL,
  MEMORY_INVALID_RELOCATION_TRANSITION,
  MEMORY_INVALID_RETENTION_POLICY,
  MEMORY_EXPIRY_MUST_BE_FUTURE,
  MEMORY_PATH_IS_NOT_A_REGULAR_FILE,
  MEMORY_RESTORE_TARGET_UNAVAILABLE,
  MEMORY_TRANSACTION_CANCELLATION_CLEANUP_FAILED,
  MEMORY_MISSING_MEMORY_TRANSACTION_SOURCE,
  MEMORY_MISSING_OVERVIEW_RECOVERY_COPY,
  MEMORY_PROTECTED_MEMORY_CANNOT_EXPIRE,
} from './prompts.js';

export interface MemoryLifecycleRecord {
  id: string;
  path: string;
  digest: string;
  adopted_at: number;
  last_used_at: number;
  state: 'active' | 'archived';
  protected: boolean;
  policy_revision?: number;
  expires_at?: number;
  archived_at?: number;
  archive_reason?: 'unused' | 'expired';
}
interface Ledger {
  version: 1;
  last_transaction?: string;
  records: MemoryLifecycleRecord[];
  last_sweep_at?: number;
  compact_after?: number;
  compact_claim?: { id: string; digest: string; until: number };
  readers?: Array<{ id: string; pid: number; memory_ids: string[] }>;
}
interface FileIdentity {
  dev: number;
  ino: number;
  birthtime: number;
}
interface Transaction {
  version: 1 | 2;
  kind: 'archive' | 'restore' | 'move' | 'delete' | 'compact';
  id: string;
  from: string;
  to?: string;
  digest: string;
  content?: string;
  next: Ledger;
  transaction_id?: string;
  previous?: Ledger;
  source_identity?: FileIdentity;
  snapshot_identity?: FileIdentity;
  destination_identity?: FileIdentity;
  compact_limit?: number;
  preserved?: Array<{ path: string; digest: string }>;
  phase?: 'applying' | 'aborting';
}
function identity(stat: Stats): FileIdentity {
  return { dev: stat.dev, ino: stat.ino, birthtime: stat.birthtimeMs };
}
function sameIdentity(stat: Stats | null, expected: FileIdentity | undefined): boolean {
  return !!stat && !!expected && stat.dev === expected.dev && stat.ino === expected.ino && stat.birthtimeMs === expected.birthtime;
}
function validIdentity(value: FileIdentity | undefined): boolean {
  return !!value && Number.isSafeInteger(value.dev) && Number.isSafeInteger(value.ino) && Number.isFinite(value.birthtime);
}
const activeReadLeases = new Map<string, Set<string>>();
export function activeMemoryReadLeaseIds(root: string): string[] { return [...(activeReadLeases.get(path.resolve(root)) ?? [])]; }
const DAY = 86_400_000;
const ID = /^[a-f0-9-]{36}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

export function memoryDigest(content: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}
export function memoryLifecycleDir(root: string): string { return `${root}.lifecycle`; }
export function memoryArchiveFile(root: string, id: string): string {
  if (!ID.test(id)) throw new Error(MEMORY_INVALID_ARCHIVE_ID);
  return path.join(memoryLifecycleDir(root), 'archive', `${id}.md`);
}
function validPath(rel: string): boolean {
  return typeof rel === 'string' && rel.length > 0 && rel.endsWith('.md') &&
    !path.posix.isAbsolute(rel) && !path.win32.isAbsolute(rel) &&
    !rel.includes('\\') && !rel.includes('\0') &&
    rel.split('/').every(s => s !== '' && s !== '.' && s !== '..' && s !== '.git');
}
function time(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
function validate(value: unknown): Ledger {
  const v = value as Ledger;
  if (!v || v.version !== 1 || !Array.isArray(v.records) || (v.last_transaction !== undefined && !ID.test(v.last_transaction))) throw new Error(MEMORY_INVALID_LIFECYCLE_SCHEMA);
  const ids = new Set<string>();
  const active = new Set<string>();
  for (const r of v.records) {
    if (!r || !ID.test(r.id) || ids.has(r.id) || !validPath(r.path) || isMemoryOverview(r.path) ||
      !DIGEST.test(r.digest) || !time(r.adopted_at) || !time(r.last_used_at) ||
      !['active', 'archived'].includes(r.state) || typeof r.protected !== 'boolean' ||
      (r.expires_at !== undefined && !time(r.expires_at)) ||
      (r.protected && r.expires_at !== undefined) ||
      (r.policy_revision !== undefined && (!Number.isSafeInteger(r.policy_revision) || r.policy_revision < 0)) ||
      (r.state === 'archived' && (!time(r.archived_at) || !['unused', 'expired'].includes(r.archive_reason ?? '')))) {
      throw new Error(MEMORY_INVALID_LIFECYCLE_RECORD);
    }
    ids.add(r.id);
    if (r.state === 'active') {
      if (active.has(r.path)) throw new Error(MEMORY_DUPLICATE_ACTIVE_MEMORY_PATH);
      active.add(r.path);
    }
  }
  if ((v.last_sweep_at !== undefined && !time(v.last_sweep_at)) ||
    (v.compact_after !== undefined && !time(v.compact_after)) ||
    (v.compact_claim && (!ID.test(v.compact_claim.id) || !DIGEST.test(v.compact_claim.digest) || !time(v.compact_claim.until)))) {
    throw new Error(MEMORY_INVALID_MAINTENANCE_STATE);
  }
  if (v.readers !== undefined && (!Array.isArray(v.readers) || v.readers.some(reader =>
    !reader || !ID.test(reader.id) || !Number.isInteger(reader.pid) || reader.pid <= 0 ||
    !Array.isArray(reader.memory_ids) || reader.memory_ids.some(id => !ID.test(id))))) {
    throw new Error(MEMORY_INVALID_READ_LEASES);
  }
  return v;
}
async function readOptional(root: string, file: string): Promise<Buffer | null> {
  const stat = await lstatPathWithoutSymlinksIfPresent(root, file);
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(MEMORY_PATH_IS_NOT_A_REGULAR_FILE);
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || (stat.ino && opened.ino && (stat.ino !== opened.ino || stat.dev !== opened.dev))) throw new Error(MEMORY_LIFECYCLE_CONFLICT);
    return await handle.readFile();
  } finally { await handle.close(); }
}
async function syncDir(directory: string): Promise<void> {
  const handle = await fs.open(directory, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
async function atomic(root: string, file: string, content: string | Buffer, expectedDigest?: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await ensureParentDirectoriesWithoutSymlinks(root, file);
  await lstatPathWithoutSymlinksIfPresent(root, file);
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    const h = await fs.open(tmp, 'wx', 0o600);
    try { await h.writeFile(content); await h.sync(); } finally { await h.close(); }
    await lstatPathWithoutSymlinksIfPresent(root, file);
    if (expectedDigest !== undefined) {
      const current = await readOptional(root, file);
      if (!current || memoryDigest(current) !== expectedDigest) throw new Error(MEMORY_LIFECYCLE_CONFLICT);
    }
    signal?.throwIfAborted();
    await fs.rename(tmp, file);
    await syncDir(path.dirname(file));
  } catch (error) {
    try { await fs.unlink(tmp); } catch (cleanup) {
      if ((cleanup as NodeJS.ErrnoException).code !== 'ENOENT') throw new AggregateError([error, cleanup], 'Memory temporary cleanup failed');
    }
    throw error;
  }
}
async function load(root: string): Promise<Ledger> {
  const dir = memoryLifecycleDir(root);
  const bytes = await readOptional(dir, path.join(dir, 'state.json'));
  return bytes ? validate(JSON.parse(bytes.toString('utf8'))) : { version: 1, records: [] };
}
async function save(root: string, state: Ledger): Promise<void> {
  const dir = memoryLifecycleDir(root);
  await atomic(dir, path.join(dir, 'state.json'), JSON.stringify(validate(state)));
}
async function walk(root: string, dir = root): Promise<string[]> {
  const stat = await lstatPathWithoutSymlinksIfPresent(root, dir);
  if (!stat) return [];
  const out: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(root, full));
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(path.relative(root, full).split(path.sep).join('/'));
  }
  return out;
}
async function reconcile(root: string, state: Ledger, now: number): Promise<void> {
  const files = (await walk(root)).filter(p => !isMemoryOverview(p));
  const paths = new Set(files);
  state.records = state.records.filter(r => r.state !== 'active' || paths.has(r.path));
  for (const rel of files) await reconcileFile(root, state, rel, now);
}
async function reconcileFile(root: string, state: Ledger, rel: string, now: number): Promise<MemoryLifecycleRecord | undefined> {
  if (!validPath(rel) || isMemoryOverview(rel)) return undefined;
  const full = path.join(root, rel);
  const bytes = await readOptional(root, full);
  if (!bytes) {
    state.records = state.records.filter(r => r.state !== 'active' || r.path !== rel);
    return undefined;
  }
  // readOptional has checked every component for symlinks. realpath preserves
  // actual filesystem spelling, so case aliases share an id on macOS without
  // merging distinct files on case-sensitive filesystems.
  const canonicalRoot = await fs.realpath(root);
  const canonicalFile = await fs.realpath(full);
  rel = path.relative(canonicalRoot, canonicalFile).split(path.sep).join('/');
  if (!validPath(rel) || isMemoryOverview(rel)) return undefined;
  const record = state.records.find(r => r.state === 'active' && r.path === rel);
  const digest = memoryDigest(bytes);
  if (record) { record.digest = digest; return record; }
  const added: MemoryLifecycleRecord = {
    id: randomUUID(), path: rel, digest, adopted_at: now,
    last_used_at: now, state: 'active', protected: false
  };
  state.records.push(added);
  return added;
}

function transactionPaths(root: string, tx: Transaction) {
  const dir = memoryLifecycleDir(root);
  const fromRoot = tx.kind === 'restore' || tx.kind === 'delete' ? dir : root;
  const source = tx.kind === 'restore' || tx.kind === 'delete'
    ? memoryArchiveFile(root, tx.id) : path.join(root, tx.from);
  const destination = tx.kind === 'archive' ? memoryArchiveFile(root, tx.id)
    : tx.kind === 'compact' ? path.join(dir, 'overview-backups', `${tx.id}.md`)
    : tx.to ? path.join(root, tx.to) : null;
  const toRoot = tx.kind === 'archive' || tx.kind === 'compact' ? dir : root;
  const snapshot = tx.transaction_id ? path.join(dir, 'transactions', `${tx.transaction_id}.md`) : null;
  const publish = tx.transaction_id ? path.join(dir, 'transactions', `${tx.transaction_id}.publish`) : null;
  return { dir, fromRoot, source, destination, toRoot, snapshot, publish };
}
function validateTransaction(tx: Transaction): void {
  if (!tx || ![1, 2].includes(tx.version) || !ID.test(tx.id) || !validPath(tx.from) || !DIGEST.test(tx.digest) ||
    !['archive', 'restore', 'move', 'delete', 'compact'].includes(tx.kind) ||
    (tx.to !== undefined && !validPath(tx.to))) throw new Error(MEMORY_INVALID_RECOVERY_JOURNAL);
  validate(tx.next);
  if (tx.preserved !== undefined && (tx.kind !== 'compact' || !Array.isArray(tx.preserved) ||
      tx.preserved.some(item => !item || !validPath(item.path) || isMemoryOverview(item.path) || !DIGEST.test(item.digest)))) throw new Error(MEMORY_INVALID_RECOVERY_JOURNAL);
  if (tx.version === 2) {
    if (!tx.transaction_id || !ID.test(tx.transaction_id) || !tx.previous || !validIdentity(tx.source_identity) ||
      !validIdentity(tx.snapshot_identity) || !validIdentity(tx.destination_identity) || tx.next.last_transaction !== tx.transaction_id) throw new Error(MEMORY_INVALID_RECOVERY_JOURNAL);
    validate(tx.previous);
    if (tx.phase !== undefined && tx.phase !== 'applying' && tx.phase !== 'aborting') throw new Error(MEMORY_INVALID_RECOVERY_JOURNAL);
    const expected = structuredClone(tx.previous);
    const record = expected.records.find(item => item.id === tx.id);
    const next = tx.next.records.find(item => item.id === tx.id);
    if (tx.kind === 'compact') {
      if (expected.compact_claim?.id !== tx.id || expected.compact_claim.digest !== tx.digest) throw new Error(MEMORY_INVALID_RECOVERY_JOURNAL);
      delete expected.compact_claim;
      expected.compact_after = 0;
    } else {
      if (!record || record.path !== tx.from || record.digest !== tx.digest) throw new Error(MEMORY_INVALID_RECOVERY_JOURNAL);
      if (tx.kind === 'archive') {
        if (record.state !== 'active' || record.protected || !next) throw new Error(MEMORY_INVALID_ARCHIVE_TRANSITION);
        record.state = 'archived';
        record.archived_at = next.archived_at;
        record.archive_reason = next.archive_reason;
      } else if (tx.kind === 'restore') {
        if (record.state !== 'archived' || !next || next.last_used_at < record.last_used_at) throw new Error(MEMORY_INVALID_RELOCATION_TRANSITION);
        record.path = tx.to!; record.state = 'active'; record.last_used_at = next.last_used_at;
        if (record.expires_at !== undefined) record.policy_revision = (record.policy_revision ?? 0) + 1;
        delete record.archived_at; delete record.archive_reason; delete record.expires_at;
      } else if (tx.kind === 'move') {
        if (record.state !== 'active') throw new Error(MEMORY_INVALID_RELOCATION_TRANSITION);
        record.path = tx.to!;
      } else {
        if (record.state !== 'archived' || record.protected || record.expires_at === undefined) throw new Error(MEMORY_INVALID_DELETE_TRANSITION);
        expected.records = expected.records.filter(item => item.id !== tx.id);
      }
    }
    expected.last_transaction = tx.transaction_id;
    if (!isDeepStrictEqual(expected, tx.next)) throw new Error(MEMORY_INVALID_RECOVERY_JOURNAL);
  } else if (tx.transaction_id !== undefined || tx.previous !== undefined || tx.phase !== undefined || tx.snapshot_identity !== undefined || tx.source_identity !== undefined || tx.destination_identity !== undefined) {
    throw new Error(MEMORY_INVALID_RECOVERY_JOURNAL);
  }
  const nextRecord = tx.next.records.find(r => r.id === tx.id);
  if (tx.kind !== 'compact' && isMemoryOverview(tx.from)) throw new Error(MEMORY_INVALID_JOURNAL_SOURCE);
  if (tx.kind === 'archive' && (!nextRecord || nextRecord.state !== 'archived' || nextRecord.path !== tx.from || nextRecord.digest !== tx.digest || tx.to !== undefined)) throw new Error(MEMORY_INVALID_ARCHIVE_TRANSITION);
  if ((tx.kind === 'restore' || tx.kind === 'move') &&
    (!tx.to || isMemoryOverview(tx.to) || !nextRecord || nextRecord.state !== 'active' || nextRecord.path !== tx.to || nextRecord.digest !== tx.digest || (tx.kind === 'move' && tx.from === tx.to))) throw new Error(MEMORY_INVALID_RELOCATION_TRANSITION);
  if (tx.kind === 'delete' && (nextRecord || tx.to !== undefined)) throw new Error(MEMORY_INVALID_DELETE_TRANSITION);
  if (tx.kind === 'compact' && (typeof tx.content !== 'string' || !tx.content.trim() ||
    !isMemoryOverview(tx.from) || tx.to !== undefined || (tx.version === 2 &&
    (!Number.isSafeInteger(tx.compact_limit) || tx.compact_limit! < 1 ||
      memoryOverviewStatus(tx.content, tx.compact_limit).tokens > memoryOverviewStatus('', tx.compact_limit).target)))) {
    throw new Error(MEMORY_INVALID_COMPACTION_RECOVERY_CANDIDATE);
  }
}
async function clearTransaction(root: string, tx: Transaction): Promise<void> {
  const { dir, snapshot, publish } = transactionPaths(root, tx);
  await fs.unlink(path.join(dir, 'journal.json'));
  await syncDir(dir);
  const rollback = tx.transaction_id ? path.join(dir, 'transactions', `${tx.transaction_id}.rollback`) : null;
  for (const staged of [snapshot, publish, rollback]) {
    if (!staged) continue;
    try { await fs.unlink(staged); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}
async function linkSnapshot(root: string, snapshot: string, destination: string): Promise<void> {
  await ensureParentDirectoriesWithoutSymlinks(root, destination);
  await fs.link(snapshot, destination); // exclusive destination; source is an independent immutable copy
  await syncDir(path.dirname(destination));
}
async function abortTransaction(root: string, tx: Transaction): Promise<void> {
  const { dir, snapshot, fromRoot, source, toRoot, destination } = transactionPaths(root, tx);
  if (tx.version === 2 && tx.phase !== 'aborting') {
    tx.phase = 'aborting';
    await atomic(dir, path.join(dir, 'journal.json'), JSON.stringify(tx));
  }
  // Preserve the original before changing endpoints or marking the abort done.
  // A crash after the state commit may cause replay to only clean staging files.
  if (snapshot) {
    const captured = await readOptional(dir, snapshot);
    if (!captured || memoryDigest(captured) !== tx.digest) throw new Error(MEMORY_INVALID_RECOVERY_JOURNAL);
    const recoveryCopy = path.join(dir, 'conflicts', `${tx.transaction_id}.md`);
    const existing = await readOptional(dir, recoveryCopy);
    if (existing && memoryDigest(existing) !== tx.digest) throw new Error(MEMORY_INVALID_RECOVERY_JOURNAL);
    if (!existing) await atomic(dir, recoveryCopy, captured);
  }
  // Restore the captured source only to an absent path; preserve any new user file.
  if (snapshot && !await lstatPathWithoutSymlinksIfPresent(fromRoot, source)) {
    const rollback = path.join(dir, 'transactions', `${tx.transaction_id}.rollback`);
    await atomic(dir, rollback, (await readOptional(dir, snapshot))!);
    await linkSnapshot(fromRoot, rollback, source);
  }
  if (destination && tx.kind !== 'compact') {
    const stat = await lstatPathWithoutSymlinksIfPresent(toRoot, destination);
    if (sameIdentity(stat, tx.destination_identity) && memoryDigest(await readOptional(toRoot, destination) ?? Buffer.alloc(0)) === tx.digest) {
      await fs.unlink(destination);
      await syncDir(path.dirname(destination));
    }
  }
  const previous = structuredClone(tx.previous ?? await load(root));
  previous.last_transaction = tx.transaction_id;
  if (tx.kind === 'compact') {
    delete previous.compact_claim;
    previous.compact_after = Date.now() + memoryPositiveInt('A5_MEMORY_COMPACTION_RETRY_MS', 3_600_000);
  }
  await save(root, previous);
  await clearTransaction(root, tx);
  throw new Error(MEMORY_LIFECYCLE_CONFLICT);
}
async function finishTransaction(root: string, tx: Transaction): Promise<void> {
  validateTransaction(tx);
  const current = await load(root);
  const { dir, fromRoot, source, destination, toRoot, snapshot, publish } = transactionPaths(root, tx);
  // A committed transaction must never re-execute filesystem mutations: paths
  // may already refer to completely new files, even if their bytes are identical.
  if ((tx.transaction_id && current.last_transaction === tx.transaction_id) ||
      (!tx.transaction_id && JSON.stringify(current) === JSON.stringify(tx.next))) {
    await clearTransaction(root, tx);
    return;
  }
  if (tx.previous && JSON.stringify(current) !== JSON.stringify(tx.previous)) throw new Error(MEMORY_INVALID_RECOVERY_JOURNAL);
  if (snapshot) {
    const captured = await readOptional(dir, snapshot);
    const stat = await lstatPathWithoutSymlinksIfPresent(dir, snapshot);
    if (!captured || memoryDigest(captured) !== tx.digest || !sameIdentity(stat, tx.snapshot_identity)) throw new Error(MEMORY_INVALID_RECOVERY_JOURNAL);
  }
  if (tx.phase === 'aborting') return abortTransaction(root, tx);
  const before = await readOptional(fromRoot, source);
  const after = destination ? await readOptional(toRoot, destination) : null;
  const sourceStat = await lstatPathWithoutSymlinksIfPresent(fromRoot, source);
  const sourceMatches = !!before && memoryDigest(before) === tx.digest &&
    (tx.version === 1 || sameIdentity(sourceStat, tx.source_identity));
  const destinationMatches = !!after && memoryDigest(after) === tx.digest &&
    (tx.version === 1 || sameIdentity(await lstatPathWithoutSymlinksIfPresent(toRoot, destination!), tx.destination_identity));
  if (tx.kind === 'compact') {
    if (before && memoryDigest(before) === memoryDigest(tx.content!)) {
      if (!after && snapshot) {
        // Equal candidate bytes are also possible after an external edit. Keep
        // that file, but reconstruct the missing original from validated staging.
        await atomic(dir, destination!, (await readOptional(dir, snapshot))!);
      } else if (!after || memoryDigest(after) !== tx.digest) {
        if (snapshot) return abortTransaction(root, tx);
        throw new Error(MEMORY_MISSING_OVERVIEW_RECOVERY_COPY);
      }
    } else {
      if (!sourceMatches) return abortTransaction(root, tx);
      for (const preserved of tx.preserved ?? []) {
        const content = await readOptional(root, path.join(root, preserved.path));
        if (!content || memoryDigest(content) !== preserved.digest) return abortTransaction(root, tx);
      }
      if (after && memoryDigest(after) !== tx.digest) return abortTransaction(root, tx);
      if (!after) await atomic(dir, destination!, before!);
      await atomic(root, source, tx.content!, tx.digest);
    }
  } else if (tx.kind === 'delete') {
    if (before && !sourceMatches) return abortTransaction(root, tx);
    if (before) { await fs.unlink(source); await syncDir(path.dirname(source)); }
  } else {
    if ((before && !sourceMatches) || (after && !destinationMatches)) return abortTransaction(root, tx);
    if (!before && !after) return abortTransaction(root, tx);
    if (!after) {
      if (tx.kind === 'move') {
        // Same-tree relocation preserves inode and nanosecond timestamps. The
        // independent snapshot still protects recovery from external edits.
        await linkSnapshot(toRoot, source, destination!);
      } else if (snapshot) {
        const staged = await readOptional(dir, publish!);
        if (!staged || memoryDigest(staged) !== tx.digest ||
            !sameIdentity(await lstatPathWithoutSymlinksIfPresent(dir, publish!), tx.destination_identity)) return abortTransaction(root, tx);
        await linkSnapshot(toRoot, publish!, destination!);
      }
      else {
        // Legacy prepared journals have no immutable stage; capture before unlink.
        await atomic(toRoot, destination!, before!);
      }
    }
    if (before) {
      const sourceNow = await readOptional(fromRoot, source);
      const statNow = await lstatPathWithoutSymlinksIfPresent(fromRoot, source);
      if (!sourceNow || memoryDigest(sourceNow) !== tx.digest || (tx.version === 2 && !sameIdentity(statNow, tx.source_identity))) return abortTransaction(root, tx);
      await fs.unlink(source);
      await syncDir(path.dirname(source));
    }
  }
  await save(root, tx.next);
  await clearTransaction(root, tx);
}
async function cleanupAbandonedStaging(root: string): Promise<void> {
  const dir = memoryLifecycleDir(root);
  const uuid = '[a-f0-9-]{36}';
  const groups = [
    { directory: dir, pattern: new RegExp(`^(?:state|journal)\\.json\\.${uuid}\\.tmp$`) },
    { directory: path.join(dir, 'transactions'), pattern: new RegExp(`^${uuid}\\.(?:md|publish|rollback)(?:\\.${uuid}\\.tmp)?$`) },
    { directory: path.join(dir, 'overview-backups'), pattern: new RegExp(`^${uuid}\\.md\\.${uuid}\\.tmp$`) },
    { directory: path.join(dir, 'conflicts'), pattern: new RegExp(`^${uuid}\\.md\\.${uuid}\\.tmp$`) },
  ];
  // Caller holds the root mutation lock and has retired the only journal.
  // Unpublished snapshots can no longer be needed by a live transaction.
  for (const { directory, pattern } of groups) {
    const stat = await lstatPathWithoutSymlinksIfPresent(dir, directory);
    if (!stat) continue;
    let changed = false;
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !pattern.test(entry.name)) continue;
      const full = path.join(directory, entry.name);
      await lstatPathWithoutSymlinks(dir, full);
      await fs.unlink(full);
      changed = true;
    }
    if (changed) await syncDir(directory);
  }
}
async function recover(root: string): Promise<void> {
  const dir = memoryLifecycleDir(root);
  const journal = await readOptional(dir, path.join(dir, 'journal.json'));
  if (journal) await finishTransaction(root, JSON.parse(journal.toString('utf8')));
  await cleanupAbandonedStaging(root);
}
async function transact(root: string, tx: Transaction, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const transactionId = randomUUID();
  const prepared: Transaction = {
    ...tx, version: 2, phase: 'applying', transaction_id: transactionId,
    previous: await load(root), next: { ...tx.next, last_transaction: transactionId },
    ...(tx.kind === 'compact' ? { compact_limit: memoryOverviewStatus('').limit } : {}),
  };
  const { dir, source, fromRoot, snapshot, publish } = transactionPaths(root, prepared);
  const stat = await lstatPathWithoutSymlinks(fromRoot, source);
  const bytes = await readOptional(fromRoot, source);
  if (!bytes || memoryDigest(bytes) !== tx.digest) throw new Error(MEMORY_LIFECYCLE_CONFLICT);
  prepared.source_identity = identity(stat);
  try {
    await atomic(dir, snapshot!, bytes);
    // Keep a recovery copy separate from the published inode: a user can edit a
    // restored target in place before journal finalization.
    await atomic(dir, publish!, bytes);
    prepared.snapshot_identity = identity(await lstatPathWithoutSymlinks(dir, snapshot!));
    prepared.destination_identity = tx.kind === 'move'
      ? prepared.source_identity : identity(await lstatPathWithoutSymlinks(dir, publish!));
    validateTransaction(prepared);
    await atomic(dir, path.join(dir, 'journal.json'), JSON.stringify(prepared), undefined, signal);
  } catch (error) {
    if (signal?.aborted) {
      try { await recover(root); } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], MEMORY_TRANSACTION_CANCELLATION_CLEANUP_FAILED);
      }
    }
    throw error;
  }
  // Installing the durable journal commits the transaction. Stop cannot leave
  // its link/unlink, ledger update, or staging cleanup half-finished.
  await finishTransaction(root, prepared);
  tx.next.last_transaction = transactionId;
}
async function locked<T>(root: string, fn: (state: Ledger) => Promise<T>): Promise<T> {
  return withMemoryMutationLock(root, async () => { await recover(root); return fn(await load(root)); });
}

export async function withMemoryLifecycleSnapshot<T>(root: string, operation: (records: MemoryLifecycleRecord[]) => Promise<T>, now = Date.now()): Promise<T> {
  return locked(root, async state => {
    await reconcile(root, state, now);
    await save(root, state);
    return operation(structuredClone(state.records));
  });
}
export async function memoryLifecycleSnapshot(root: string, now = Date.now()): Promise<MemoryLifecycleRecord[]> {
  return withMemoryLifecycleSnapshot(root, async records => records, now);
}
export async function memoryIdentityForRead(root: string, rel: string, digest: string): Promise<string | undefined> {
  if (isMemoryOverview(rel)) return undefined;
  return locked(root, async state => {
    const before = JSON.stringify(state);
    const record = await reconcileFile(root, state, rel, Date.now());
    if (before !== JSON.stringify(state)) await save(root, state);
    return record?.digest === digest ? record.id : undefined;
  });
}
type ArchivedMemoryContent = { record: MemoryLifecycleRecord; content: string };

function expiredActiveMemory(record: MemoryLifecycleRecord, now: number): boolean {
  return record.state === 'active' && !record.protected &&
    record.expires_at !== undefined && now >= record.expires_at;
}

function temporaryArchiveDeleteDue(record: MemoryLifecycleRecord, now: number, recovery: number): boolean {
  return record.state === 'archived' && record.expires_at !== undefined &&
    now >= record.expires_at && now >= record.archived_at! + recovery;
}

async function refreshExpiredMemories(root: string, state: Ledger, now: number): Promise<void> {
  const pending = state.records.filter(record => expiredActiveMemory(record, now));
  if (!pending.length) return;
  const before = JSON.stringify(state);
  for (const record of pending) await reconcileFile(root, state, record.path, now);
  if (before !== JSON.stringify(state)) await save(root, state);
}

async function readArchiveRecord(root: string, record: MemoryLifecycleRecord): Promise<ArchivedMemoryContent> {
  const pending = record.state === 'active';
  const body = pending
    ? await readOptional(root, path.join(root, record.path))
    : await readOptional(memoryLifecycleDir(root), memoryArchiveFile(root, record.id));
  if (!body || memoryDigest(body) !== record.digest) throw new Error(MEMORY_ARCHIVED_MEMORY_INTEGRITY_MISMATCH);
  return { record: { ...record, ...(pending ? { archive_reason: 'expired' as const } : {}) }, content: body.toString('utf8') };
}

export async function readArchivedMemory(root: string, id: string): Promise<ArchivedMemoryContent> {
  return locked(root, async state => {
    const now = Date.now();
    await refreshExpiredMemories(root, state, now);
    const record = state.records.find(r => r.id === id && (r.state === 'archived' || expiredActiveMemory(r, now)));
    if (!record) throw new Error(MEMORY_ARCHIVED_MEMORY_NOT_FOUND);
    return readArchiveRecord(root, record);
  });
}

/** One ledger snapshot and lock for a complete archive browse/search. */
export async function readArchivedMemories(root: string): Promise<ArchivedMemoryContent[]> {
  return locked(root, async state => {
    const memories: ArchivedMemoryContent[] = [];
    const now = Date.now();
    await refreshExpiredMemories(root, state, now);
    for (const record of state.records) {
      if (record.state === 'archived' || expiredActiveMemory(record, now)) memories.push(await readArchiveRecord(root, record));
    }
    return memories;
  });
}
/** Caller already holds the shared mutation lock. */
export async function adoptMemoryBeforeMutation(root: string, now = Date.now(), rel?: string): Promise<void> {
  await recover(root);
  const state = await load(root);
  const before = JSON.stringify(state);
  if (rel !== undefined) await reconcileFile(root, state, rel, now);
  else await reconcile(root, state, now);
  if (before !== JSON.stringify(state)) await save(root, state);
}
/** Caller already holds the shared mutation lock; source validation remains caller-owned. */
export async function moveMemoryLifecycle(root: string, from: string, to: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (!validPath(from) || !validPath(to) || isMemoryOverview(from) || isMemoryOverview(to)) throw new Error(MEMORY_INVALID_MOVE);
  await recover(root);
  const state = await load(root);
  await reconcile(root, state, Date.now());
  await save(root, state);
  const record = state.records.find(r => r.state === 'active' && r.path === from);
  if (!record || await readOptional(root, path.join(root, to))) throw new Error(MEMORY_LIFECYCLE_CONFLICT);
  record.path = to;
  await transact(root, { version: 1, kind: 'move', id: record.id, from, to, digest: record.digest, next: state }, signal);
}
export async function recordMemoryUse(root: string, refs: Array<{ path: string; contentDigest: string; memoryId?: string }>, now = Date.now()): Promise<void> {
  if (!refs.length) return;
  await locked(root, async state => {
    const before = JSON.stringify(state);
    for (const ref of refs) {
      const existing = state.records.find(r => (ref.memoryId ? r.id === ref.memoryId : r.path === ref.path) && r.state === 'active');
      const r = existing ? await reconcileFile(root, state, existing.path, now)
        : !ref.memoryId ? await reconcileFile(root, state, ref.path, now) : undefined;
      if (r && r.digest === ref.contentDigest) r.last_used_at = Math.max(r.last_used_at, now);
    }
    if (before !== JSON.stringify(state)) await save(root, state);
  });
}
/** Protect request inputs during streaming/retries without extending retention. */
export async function acquireMemoryReadLease(root: string, refs: Array<{ path: string; contentDigest: string; memoryId?: string }>): Promise<() => Promise<void>> {
  if (!refs.length) return async () => { };
  const id = randomUUID();
  const key = path.resolve(root);
  const active = activeReadLeases.get(key) ?? new Set<string>();
  activeReadLeases.set(key, active);
  active.add(id);
  try {
  await locked(root, async state => {
    const memory_ids: string[] = [];
    for (const ref of refs) {
      const existing = state.records.find(r => (ref.memoryId ? r.id === ref.memoryId : r.path === ref.path) && r.state === 'active');
      const record = existing ? await reconcileFile(root, state, existing.path, Date.now())
        : !ref.memoryId ? await reconcileFile(root, state, ref.path, Date.now()) : undefined;
      if (record && record.digest === ref.contentDigest) memory_ids.push(record.id);
    }
    (state.readers ??= []).push({ id, pid: process.pid, memory_ids: [...new Set(memory_ids)] });
    await save(root, state);
  });
  } catch (error) {
    active.delete(id);
    if (active.size === 0 && activeReadLeases.get(key) === active) activeReadLeases.delete(key);
    throw error;
  }
  return async () => {
    active.delete(id); // request ended even when durable cleanup fails
    if (active.size === 0 && activeReadLeases.get(key) === active) activeReadLeases.delete(key);
    await locked(root, async state => {
      state.readers = (state.readers ?? []).filter(reader => reader.id !== id);
      await save(root, state);
    });
  };
}

function readerAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
export async function setMemoryRetention(root: string, rel: string, policy: { protected?: boolean; expires_at?: number | null }, userAction: boolean, expectedDigest?: string, expectedPolicy?: { id: string; revision: number }): Promise<MemoryLifecycleRecord> {
  if (!validPath(rel) || isMemoryOverview(rel) || (policy.protected !== undefined && !userAction) ||
    (policy.expires_at !== undefined && policy.expires_at !== null && !time(policy.expires_at))) throw new Error(MEMORY_INVALID_RETENTION_POLICY);
  return locked(root, async state => {
    const now = Date.now();
    await reconcile(root, state, now);
    const r = state.records.find(r => r.state === 'active' && r.path === rel);
    if (!r || (expectedDigest && r.digest !== expectedDigest) ||
        (userAction && (!expectedPolicy || expectedPolicy.id !== r.id || expectedPolicy.revision !== (r.policy_revision ?? 0)))) throw new Error(MEMORY_LIFECYCLE_CONFLICT);
    if (userAction && policy.expires_at !== undefined && policy.expires_at !== null && policy.expires_at <= Date.now()) {
      throw new Error(MEMORY_EXPIRY_MUST_BE_FUTURE);
    }
    if (policy.protected !== undefined) r.protected = policy.protected;
    if (policy.expires_at === null) delete r.expires_at;
    else if (policy.expires_at !== undefined) r.expires_at = policy.expires_at;
    if (r.protected && r.expires_at !== undefined) throw new Error(MEMORY_PROTECTED_MEMORY_CANNOT_EXPIRE);
    r.policy_revision = (r.policy_revision ?? 0) + 1;
    await save(root, state);
    return structuredClone(r);
  });
}
export async function restoreMemory(root: string, id: string, destination?: string, now = Date.now()): Promise<string> {
  return locked(root, async state => {
    const r = state.records.find(r => r.id === id && (r.state === 'archived' || expiredActiveMemory(r, now)));
    const rel = destination ?? r?.path;
    if (r && expiredActiveMemory(r, now)) {
      if (rel !== r.path) throw new Error(MEMORY_RESTORE_TARGET_UNAVAILABLE);
      const body = await readOptional(root, path.join(root, r.path));
      if (!body || memoryDigest(body) !== r.digest) throw new Error(MEMORY_LIFECYCLE_CONFLICT);
      r.last_used_at = Math.max(now, r.last_used_at);
      r.policy_revision = (r.policy_revision ?? 0) + 1;
      delete r.expires_at;
      await save(root, state);
      return r.path;
    }
    if (!r || !rel || !validPath(rel) || isMemoryOverview(rel) || await readOptional(root, path.join(root, rel))) throw new Error(MEMORY_RESTORE_TARGET_UNAVAILABLE);
    const from = r.path;
    r.path = rel; r.state = 'active'; r.last_used_at = Math.max(now, r.last_used_at);
    if (r.expires_at !== undefined) r.policy_revision = (r.policy_revision ?? 0) + 1;
    delete r.archived_at; delete r.archive_reason; delete r.expires_at;
    await transact(root, { version: 1, kind: 'restore', id, from, to: rel, digest: r.digest, next: state });
    return rel;
  });
}
export async function sweepMemory(root: string, now = Date.now(), readerAuthority?: () => Promise<{ pid: number; active_ids: string[] }>): Promise<{ archived: number; deleted: number }> {
  return locked(root, async state => {
    await reconcile(root, state, now);
    let archived = 0, deleted = 0;
    const retention = memoryPositiveInt('A5_MEMORY_RETENTION_DAYS', 180) * DAY;
    const recovery = memoryPositiveInt('A5_MEMORY_RECOVERY_DAYS', 30) * DAY;
    const authority = readerAuthority ? await readerAuthority() : { pid: process.pid, active_ids: activeMemoryReadLeaseIds(root) };
    const liveIds = new Set(authority.active_ids);
    state.readers = (state.readers ?? []).filter(reader => reader.pid === authority.pid
      ? liveIds.has(reader.id) : readerAlive(reader.pid));
    const inUse = new Set(state.readers.flatMap(reader => reader.memory_ids));
    await save(root, state);
    for (const r of [...state.records]) {
      if (r.protected || inUse.has(r.id)) continue;
      if (r.state === 'active') {
        const expired = r.expires_at !== undefined && now >= r.expires_at;
        if (!expired && now - r.last_used_at < retention) continue;
        r.state = 'archived'; r.archived_at = now; r.archive_reason = expired ? 'expired' : 'unused';
        await transact(root, { version: 1, kind: 'archive', id: r.id, from: r.path, digest: r.digest, next: state });
        archived++;
      } else if (temporaryArchiveDeleteDue(r, now, recovery)) {
        state.records = state.records.filter(x => x.id !== r.id);
        await transact(root, { version: 1, kind: 'delete', id: r.id, from: r.path, digest: r.digest, next: state });
        deleted++;
      }
    }
    state.last_sweep_at = now;
    await save(root, state);
    return { archived, deleted };
  });
}
/** Active discovery excludes expired notes before the next mechanical sweep. */
export async function filterActiveMemoryPaths(root: string, paths: string[], now = Date.now()): Promise<string[]> {
  return locked(root, async state => {
    const unavailable = new Set(state.records.filter(record => record.state === 'active' &&
      !record.protected && record.expires_at !== undefined && now >= record.expires_at).map(record => record.path));
    return paths.filter(relative => !unavailable.has(relative));
  });
}
export async function memoryMaintenanceDue(root: string, now = Date.now()): Promise<boolean> {
  return locked(root, async state => {
    if (state.last_sweep_at === undefined || now - state.last_sweep_at >= memoryPositiveInt('A5_MEMORY_SWEEP_INTERVAL_MS', DAY)) return true;
    const retirement = memoryPositiveInt('A5_MEMORY_RETENTION_DAYS', 180) * DAY;
    const recovery = memoryPositiveInt('A5_MEMORY_RECOVERY_DAYS', 30) * DAY;
    if (state.records.some(record => !record.protected && (record.state === 'active'
      ? now >= Math.min(record.last_used_at + retirement, record.expires_at ?? Infinity)
      : temporaryArchiveDeleteDue(record, now, recovery)))) return true;
    const overview = await readOptional(root, path.join(root, 'MEMORY.md'));
    return !!overview && memoryOverviewStatus(overview.toString('utf8')).needsCompaction &&
      now >= (state.compact_after ?? 0) && now >= (state.compact_claim?.until ?? 0);
  });
}
export async function claimMemoryCompaction(root: string, now = Date.now()): Promise<{ id: string; content: string; digest: string } | null> {
  return locked(root, async state => {
    if (now < (state.compact_after ?? 0) || now < (state.compact_claim?.until ?? 0)) return null;
    const bytes = await readOptional(root, path.join(root, 'MEMORY.md'));
    if (!bytes || !memoryOverviewStatus(bytes.toString('utf8')).needsCompaction) return null;
    const claim = { id: randomUUID(), digest: memoryDigest(bytes), until: now + memoryPositiveInt('A5_MEMORY_COMPACTION_TIMEOUT_MS', 300_000) + 60_000 };
    state.compact_claim = claim;
    await save(root, state);
    return { id: claim.id, digest: claim.digest, content: bytes.toString('utf8') };
  });
}
export async function finishMemoryCompaction(root: string, claim: { id: string; digest: string }, candidate?: string, now = Date.now(), preserved: Array<{ path: string; digest: string }> = []): Promise<boolean> {
  return locked(root, async state => {
    if (state.compact_claim?.id !== claim.id) return false;
    delete state.compact_claim;
    state.compact_after = now + memoryPositiveInt('A5_MEMORY_COMPACTION_RETRY_MS', 3_600_000);
    const source = await readOptional(root, path.join(root, 'MEMORY.md'));
    if (!candidate?.trim() || memoryOverviewStatus(candidate).tokens > memoryOverviewStatus(candidate).target || !source || memoryDigest(source) !== claim.digest) {
      await save(root, state); return false;
    }
    for (const item of preserved) {
      if (!validPath(item.path) || isMemoryOverview(item.path) || !DIGEST.test(item.digest)) throw new Error(MEMORY_INVALID_COMPACTION_RECOVERY_CANDIDATE);
      const detail = await readOptional(root, path.join(root, item.path));
      if (!detail || memoryDigest(detail) !== item.digest) { await save(root, state); return false; }
    }
    state.compact_after = 0;
    await transact(root, { version: 1, kind: 'compact', id: claim.id, from: 'MEMORY.md', digest: claim.digest, content: candidate, preserved, next: state });
    return true;
  });
}
