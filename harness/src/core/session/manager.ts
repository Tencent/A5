// Session lifecycle.
//
// `SessionManager` is the workspace-scoped entry point: create / load / list /
// delete. Holds a small cache of opened `Session` instances so concurrent
// callers see the same in-memory `meta` object.
//
// Soft delete: `mv.a5/sessions/<type>/<id>/.a5/sessions/.deleted/<id>/`
// plus a `.deletion.json` marker. Autodream (Phase 7) deletes after
// `retain_days` (default 30).
// Hard delete bypasses.deleted/ and runs `fs.rm` recursively.

import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import {
  Session,
  loadSessionMeta,
  loadSessionMetaFromDir,
  writeInitialConversation,
} from './persister.js';
import { lastUserQueryTitle, normalizeTitle } from './title.js';
import {
  sessionDir,
  sessionTypeDir,
  deletedSessionsDir,
  deletedSessionDir,
} from './paths.js';
import {
  SESSION_TYPES,
  type SessionMeta,
  type SessionType,
  type SystemPromptSnapshot,
  type DeletionMeta,
  type ConversationLine,
} from './types.js';
import { uuid } from '../../shared/ids.js';
import { atomicWriteJson, readJsonl } from '../../shared/atomic-write.js';
import { envPositiveInt } from '../../shared/env.js';
import { KeyedSerialQueue } from '../../shared/with-timeout.js';
import type { WorkspaceManager } from '../workspace/manager.js';
import type { WorkspaceMeta } from '../workspace/meta.js';
import type { PermissionRule } from '@a5/sdk';
import type {
  ExternalAdmissionRollbackPermit,
  SessionDeletePermit,
} from '../run/types.js';
import {
  recoverRunArtifacts,
  type RunPersistence,
} from '../run/persist.js';
import type { GuardScope } from '../../react/error/guarded.js';
import { pLimit } from '../../react/p-limit.js';

const EMPTY_SYSTEM_PROMPT: SystemPromptSnapshot = {
  base: '',
  plugin_contributions: [],
  user_customization: '',
  final_assembled: '',
  assembled_at: '',
};

// Workspace switching lists every interactive session. Keep metadata reads
// bounded so large histories do not serialize one filesystem round-trip per
// session, while avoiding an unbounded burst of open files.
const DEFAULT_SESSION_LIST_READ_CONCURRENCY = 32;
const SCHEDULED_TASK_SESSION_INDEX_VERSION = 1;
const SCHEDULED_TASK_SESSION_INDEX_FILE = '.scheduled-task-index.json';

interface ScheduledTaskSessionIndex {
  version: typeof SCHEDULED_TASK_SESSION_INDEX_VERSION;
  session_ids: string[];
}

function resolveSessionListReadConcurrency(): number {
  return (
    envPositiveInt('A5_SESSION_LIST_READ_CONCURRENCY') ??
    DEFAULT_SESSION_LIST_READ_CONCURRENCY
  );
}

export interface ArchivedSessionInfo {
  meta: SessionMeta;
  deletion: DeletionMeta | null;
}

/** Best-effort `.deletion.json` reader; missing/corrupt marker yields `null`. */
async function readDeletionMeta(dir: string): Promise<DeletionMeta | null> {
  try {
    const raw = await fs.readFile(path.join(dir, '.deletion.json'), 'utf8');
    return JSON.parse(raw) as DeletionMeta;
  } catch {
    return null;
  }
}

/**
 * Scan `.deleted/` and build the parent-session-id -> child-ids map
 * recorded by {@link SessionManager.deleteWithAutonomousChildren} in each
 * parent's `.deletion.json`. Shared by `listArchived` (to hide child
 * top-level entries) and `restore` (to resolve the atomic restore group),
 * so a sub-agent family is always treated as one unit on both sides of the
 * archive boundary.
 */
async function loadArchivedFamilies(workspaceRoot: string): Promise<Map<string, string[]>> {
  const root = deletedSessionsDir(workspaceRoot);
  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw e;
  }
  const families = new Map<string, string[]>();
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const deletion = await readDeletionMeta(deletedSessionDir(workspaceRoot, entry.name));
    const childIds = deletion?.child_session_ids ?? [];
    if (childIds.length > 0) families.set(entry.name, [...new Set(childIds)]);
  }
  return families;
}

export interface CreateSessionInput {
  /** Preallocated before autonomous preparation establishes its drain lease. */
  id?: string;
  workspace_id: string;
  type: SessionType;
  model: string;
  /** Required for `type === 'autonomous'`. */
  spawner?: SessionMeta['spawner'];
  /** Hard runtime ceiling captured from the plugin manifest or task snapshot. */
  autonomous_permission_ceiling?: PermissionRule[];
  autonomous_inherited_permissions?: boolean;
  subagent_delegation?: SessionMeta['subagent_delegation'];
  autonomous_visible_tool_names?: string[];
  autonomous_tool_policy_revision?: number;
  autonomous_capability_digest?: string;
  scheduled_run_id?: string;
  /** Phase 4 fills this in; Phase 2 callers pass the empty snapshot. */
  system_prompt_snapshot?: SystemPromptSnapshot;
  bound_plugins_snapshot?: string[];
  acl_snapshot?: SessionMeta['acl_snapshot'];
  initial_messages?: ConversationLine[];
  forked_from?: NonNullable<SessionMeta['forked_from']>;
  title?: string;
  loaded_skills?: SessionMeta['loaded_skills'];
  /**
   * Carried over by a fork along with the inherited history.
   * The copied prefix already contains those steering lines, so the index that
   * describes them belongs with it.
 */
  session_annotation_index?: SessionMeta['session_annotation_index'];
}

export interface SessionManagerOptions {
  reportError?(error: unknown, scope: GuardScope): void | Promise<void>;
  /** Fail-closed barrier for durable consumers of live session files. */
  beforeDelete?(workspaceId: string, type: SessionType, id: string): Promise<void>;
}

export class SessionNotFoundError extends Error {
  constructor(public readonly id: string) {
    super(`session not found: ${id}`);
    this.name = 'SessionNotFoundError';
  }
}

export class SessionManager {
  private cache = new Map<string, Session>();
  private readonly pendingLoads = new Map<string, Promise<Session>>();
  /**
   * Serializes archive-directory mutations (`delete` soft-delete rename and
   * `restore`) per session id.
 */
  private readonly archiveLocks = new KeyedSerialQueue<string>();
  private readonly scheduledTaskIndexLocks = new KeyedSerialQueue<string>();

  constructor(
    private readonly workspaces: WorkspaceManager,
    private readonly options: SessionManagerOptions = {},
  ) {}

  /** Resolve workspace root from workspace_id via WorkspaceManager. */
  private async resolveWorkspaceRoot(workspaceId: string): Promise<string> {
    const ws = await this.workspaces.findById(workspaceId);
    if (!ws) throw new Error(`workspace not found: ${workspaceId}`);
    return ws.root;
  }

  /** Resolve full WorkspaceMeta from workspace_id. */
  private async resolveWorkspace(workspaceId: string) {
    const ws = await this.workspaces.findById(workspaceId);
    if (!ws) throw new Error(`workspace not found: ${workspaceId}`);
    return ws;
  }

  /** Create + persist a new session and return its `Session` handle. */
  async create(input: CreateSessionInput): Promise<Session> {
    const id = input.id ?? uuid();
    return this.archiveLocks.run(id, () => this.createUnlocked({ ...input, id }));
  }

  private async createUnlocked(input: CreateSessionInput & { id: string }): Promise<Session> {
    const ws = await this.resolveWorkspace(input.workspace_id);
    const id = input.id;
    const now = new Date().toISOString();
    const meta: SessionMeta = {
      id,
      workspace_id: ws.id,
      type: input.type,
      ...(input.spawner ? { spawner: input.spawner } : {}),
      ...(input.autonomous_permission_ceiling
        ? {
            autonomous_permission_ceiling:
              input.autonomous_permission_ceiling.map((rule) => ({ ...rule })),
          }
        : {}),
      ...(input.autonomous_inherited_permissions === true
        ? { autonomous_inherited_permissions: true }
        : {}),
      ...(input.autonomous_visible_tool_names
        ? {
            autonomous_visible_tool_names: [
              ...input.autonomous_visible_tool_names,
            ],
          }
        : {}),
      ...(input.autonomous_tool_policy_revision !== undefined
        ? {
            autonomous_tool_policy_revision:
              input.autonomous_tool_policy_revision,
          }
        : {}),
      ...(input.autonomous_capability_digest
        ? { autonomous_capability_digest: input.autonomous_capability_digest }
        : {}),
      ...(input.subagent_delegation
        ? {
            subagent_delegation: {
              permission_ceiling:
                input.subagent_delegation.permission_ceiling.map((rule) => ({ ...rule })),
            },
          }
        : {}),
      ...(input.scheduled_run_id
        ? { scheduled_run_id: input.scheduled_run_id }
        : {}),
      model: input.model,
      created_at: now,
      last_active_at: now,
      ...(input.type === 'interactive'
        ? input.forked_from
          ? {}
          : { title_generation_pending: true }
        : {}),
      ...(input.forked_from ? { forked_from: { ...input.forked_from } } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.loaded_skills
        ? { loaded_skills: structuredClone(input.loaded_skills) }
        : {}),
      system_prompt_snapshot:
        input.system_prompt_snapshot ?? { ...EMPTY_SYSTEM_PROMPT },
      bound_plugins_snapshot: input.bound_plugins_snapshot ?? [],
      acl_snapshot: input.acl_snapshot ?? { allow: [], deny: [] },
      ...(input.session_annotation_index
        ? {
            session_annotation_index: structuredClone(
              input.session_annotation_index,
            ),
          }
        : {}),
      context_usage: {
        used_tokens: 0,
        source: 'estimated',
        updated_at: now,
        conversation_version: 1,
        message_count: 0,
      },
      current_conversation_version: 1,
      conversation_versions: [
        {
          version: 1,
          created_at: now,
          reason: 'initial',
          causal_boundary: { first_assistant_step_id: uuid() },
          snapshot_line_count: input.initial_messages?.length ?? 0,
          operator: 'harness',
        },
      ],
    };
    const session = new Session(meta, ws, this.options.reportError
      ? { reportError: this.options.reportError }
      : {});
    await fs.mkdir(session.dir, { recursive: true });
    if (meta.spawner?.kind === 'scheduled_task') {
      await this.addScheduledTaskSessionToIndex(ws.root, ws.id, id).catch(
        (error) => this.invalidateScheduledTaskSessionIndex(
          ws.root,
          ws.id,
          id,
          'session_scheduled_task_index_create',
          error,
        ),
      );
    }
    await session.saveMeta();
    await writeInitialConversation(ws.root, meta, input.initial_messages ?? []);
    this.cache.set(id, session);
    if (meta.spawner?.kind === 'scheduled_task') {
      // A concurrent indexed list can prune the pre-commit entry while
      // session.json does not exist yet. Re-assert it after the durable commit;
      // the index helper is idempotent in the normal case.
      await this.addScheduledTaskSessionToIndex(ws.root, ws.id, id).catch(
        (error) => this.invalidateScheduledTaskSessionIndex(
          ws.root,
          ws.id,
          id,
          'session_scheduled_task_index_create_commit',
          error,
        ),
      );
    }
    return session;
  }

  async load(
    workspaceId: string,
    type: SessionType,
    id: string,
  ): Promise<Session> {
    const cached = this.cache.get(id);
    if (cached && cached.workspace.id === workspaceId && cached.meta.type === type) return cached;
    const key = JSON.stringify([workspaceId, type, id]);
    const pending = this.pendingLoads.get(key);
    if (pending) return pending;
    const loading = this.archiveLocks.run(id, () => this.loadUncached(workspaceId, type, id));
    this.pendingLoads.set(key, loading);
    try {
      return await loading;
    } finally {
      this.pendingLoads.delete(key);
    }
  }

  private async loadUncached(workspaceId: string, type: SessionType, id: string): Promise<Session> {
    const cached = this.cache.get(id);
    if (cached && cached.workspace.id === workspaceId && cached.meta.type === type) return cached;
    const ws = await this.resolveWorkspace(workspaceId);
    const meta = await loadSessionMeta(ws.root, type, id);
    if (!meta) throw new SessionNotFoundError(id);
    const session = new Session(
      { ...meta, workspace_id: ws.id },
      ws,
      this.options.reportError ? { reportError: this.options.reportError } : {},
    );
    await session.recoverConversationCommit();
    this.cache.set(id, session);
    return session;
  }

  /**
   * Look up a session's metadata by id alone, without constructing a
   * `Session` instance or knowing the session type up-front.
   *
   * Fast path: hit the in-memory cache when the session has already been
   * `create`d / `load`ed in this process. Falls back to probing
   * `interactive/` then `autonomous/` on disk. Returns `null` when neither
   * source has it — callers that prefer an exception should use
   * {@link loadAny} instead.
 */
  async findMetaById(
    workspaceId: string,
    id: string,
  ): Promise<SessionMeta | null> {
    // Validate workspaceId up-front so cache-hit and cache-miss paths
    // reject unknown workspaces uniformly.
    const workspaceRoot = await this.resolveWorkspaceRoot(workspaceId);

    const ws = await this.resolveWorkspace(workspaceId);

    const cached = this.cache.get(id);
    if (cached && cached.workspace.id === ws.id) {
      return { ...cached.meta, workspace_id: ws.id };
    }

    for (const t of SESSION_TYPES) {
      const meta = await loadSessionMeta(workspaceRoot, t, id);
      if (meta) return { ...meta, workspace_id: ws.id };
    }
    return null;
  }

  /**
   * Transitional lookup used by HookBus diagnostics/fallbacks when an older
   * session hook payload lacks workspace_id. This scans known workspaces and
   * is intentionally not used on hot paths.
 */
  async findMetaByIdAcrossWorkspaces(id: string): Promise<SessionMeta | null> {
    const cached = this.cache.get(id);
    if (cached) {
      const ws = await this.workspaces.findById(cached.workspace.id);
      if (ws) return { ...cached.meta, workspace_id: ws.id };
    }

    const workspaces = await this.workspaces.list();
    for (const ws of workspaces) {
      for (const t of SESSION_TYPES) {
        const meta = await loadSessionMeta(ws.root, t, id);
        if (meta) return { ...meta, workspace_id: ws.id };
      }
    }
    return null;
  }

  async findByIdAcrossWorkspaces(id: string): Promise<SessionMeta | null> {
    return this.findMetaByIdAcrossWorkspaces(id);
  }

  /**
   * Recovery lookup for narrow crash window between persisting an
   * autonomous session and writing its id back to the scheduled run record.
   * Scheduled runs execute in a known workspace, so this deliberately avoids
   * a cross-workspace scan.
 */
  async findMetaByScheduledRunId(
    workspaceId: string,
    runId: string,
  ): Promise<SessionMeta | null> {
    const sessions = await this.listScheduledTaskSessions(workspaceId);
    return (
      sessions.find((meta) => meta.scheduled_run_id === runId) ?? null
    );
  }

  async loadAnyAcrossWorkspaces(id: string): Promise<Session> {
    const meta = await this.findMetaByIdAcrossWorkspaces(id);
    if (!meta) throw new SessionNotFoundError(id);
    return this.load(meta.workspace_id, meta.type, id);
  }

  /**
   * Convenience load when the caller does not know the session type.
   * Tries interactive first, then autonomous.
 */
  async loadAny(workspaceId: string, id: string): Promise<Session> {
    const meta = await this.findMetaById(workspaceId, id);
    if (!meta) throw new SessionNotFoundError(id);
    return this.load(workspaceId, meta.type, id);
  }

  /**
   * Restore-time sweep: find sessions whose `active_turn`
   * sentinel survived on disk — i.e. the owning daemon died mid-turn — append a
   * synthetic `interrupted_notice` line so the reconnecting frontend shows the
   * gap, and clear the sentinel. Returns the ids that were marked.
   *
   * Best-effort and idempotent: a session whose sentinel is already clear is
   * skipped, so re-running (e.g. activate after a clean shutdown) is a no-op.
   * One unreadable/unwritable session never fails the others.
 */
  async markInterruptedTurns(
    workspaceId: string,
    runPersistence?: RunPersistence,
    proposalActivationId?: string | null,
  ): Promise<string[]> {
    const marked: string[] = [];
    for (const type of SESSION_TYPES) {
      let metas: SessionMeta[];
      try {
        metas = await this.list(workspaceId, type);
      } catch {
        continue;
      }
      for (const meta of metas) {
        let sentinel = meta.active_turn;
        if (!sentinel && !runPersistence) continue;
        try {
          const session = await this.load(workspaceId, type, meta.id);
          if (runPersistence) {
            const recovered = await recoverRunArtifacts(
              session,
              runPersistence,
              { proposalActivationId },
            );
            if (recovered.interrupted) marked.push(meta.id);
            if (!session.meta.active_turn) continue;
            sentinel = session.meta.active_turn;
          }
          // Re-check the live (possibly cached) meta to avoid racing a turn that
          // is legitimately running in this process.
          if (!session.meta.active_turn) continue;
          // Array (block) content so older history readers still see a valid
          // assistant shape. The user-facing copy lives in the frontend; this
          // synthetic marker is skipped when building LLM messages.
          await session.appendMessage({
            role: 'assistant',
            content: [{ type: 'text', text: '' }],
            turn_id: session.meta.active_turn.turn_id,
            written_at: new Date().toISOString(),
            _synthetic: 'interrupted_notice',
          });
          session.meta.active_turn = undefined;
          await session.saveMeta();
          marked.push(meta.id);
        } catch (error) {
          await this.options.reportError?.(error, {
            kind: 'ipc',
            workspaceId,
            sessionId: meta.id,
            fields: { phase: 'session_interrupted_turn_recovery' },
          });
        }
      }
    }
    return marked;
  }

  /** Return metadata for every persisted session of a given type. */
  async list(
    workspaceId: string,
    type: SessionType,
  ): Promise<SessionMeta[]> {
    const workspaceRoot = await this.resolveWorkspaceRoot(workspaceId);
    const ws = await this.resolveWorkspace(workspaceId);
    const root = sessionTypeDir(workspaceRoot, type);
    let entries: Array<{ name: string; isDirectory(): boolean }>;
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    const sessionEntries = entries.filter(
      (entry) => entry.isDirectory() && !entry.name.startsWith('.'),
    );
    const limit = pLimit(resolveSessionListReadConcurrency());
    const metas = await Promise.all(
      sessionEntries.map((entry) =>
        limit(async () => {
          const meta = await loadSessionMeta(
            workspaceRoot,
            type,
            entry.name,
          );
          return meta ? { ...meta, workspace_id: ws.id } : null;
        }),
      ),
    );
    return metas.filter((meta): meta is SessionMeta => meta !== null);
  }

  /**
   * List only user scheduled-task sessions through a persisted id index.
   *
   * The generic autonomous list may contain thousands of maintenance and
   * sub-agent sessions. Reading all of their metadata (and then deriving
   * legacy titles from transcripts in the ACP handler) is disproportionate
   * when the GUI only needs a handful of scheduled-task conversations.
   * Existing workspaces pay one metadata-only backfill when the index is first
   * requested; subsequent reads touch only indexed session ids.
 */
  async listScheduledTaskSessions(
    workspaceId: string,
  ): Promise<SessionMeta[]> {
    const workspaceRoot = await this.resolveWorkspaceRoot(workspaceId);
    const ws = await this.resolveWorkspace(workspaceId);
    return this.scheduledTaskIndexLocks.run(workspaceId, async () => {
      const indexedIds =
        await this.readScheduledTaskSessionIndex(workspaceRoot) ??
        await this.rebuildScheduledTaskSessionIndex(workspaceRoot);
      const limit = pLimit(resolveSessionListReadConcurrency());
      const loaded = await Promise.all(indexedIds.map((id) =>
        limit(async () => {
          const meta = await loadSessionMeta(workspaceRoot, 'autonomous', id);
          return meta?.spawner?.kind === 'scheduled_task'
            ? { ...meta, workspace_id: ws.id }
            : null;
        }),
      ));
      const metas = loaded.filter((meta): meta is SessionMeta => meta !== null);
      const liveIds = metas.map((meta) => meta.id);
      if (
        liveIds.length !== indexedIds.length ||
        liveIds.some((id, index) => id !== indexedIds[index])
      ) {
        await this.writeScheduledTaskSessionIndex(workspaceRoot, liveIds);
      }
      return metas;
    });
  }

  private scheduledTaskSessionIndexPath(workspaceRoot: string): string {
    return path.join(
      sessionTypeDir(workspaceRoot, 'autonomous'),
      SCHEDULED_TASK_SESSION_INDEX_FILE,
    );
  }

  private async readScheduledTaskSessionIndex(
    workspaceRoot: string,
  ): Promise<string[] | null> {
    try {
      const raw = JSON.parse(await fs.readFile(
        this.scheduledTaskSessionIndexPath(workspaceRoot),
        'utf8',
      )) as Partial<ScheduledTaskSessionIndex>;
      if (
        raw.version !== SCHEDULED_TASK_SESSION_INDEX_VERSION ||
        !Array.isArray(raw.session_ids) ||
        !raw.session_ids.every((id) => typeof id === 'string' && id !== '')
      ) return null;
      return [...new Set(raw.session_ids)];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }

  private async writeScheduledTaskSessionIndex(
    workspaceRoot: string,
    sessionIds: readonly string[],
  ): Promise<void> {
    const file = this.scheduledTaskSessionIndexPath(workspaceRoot);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await atomicWriteJson(file, {
      version: SCHEDULED_TASK_SESSION_INDEX_VERSION,
      session_ids: [...new Set(sessionIds)],
    } satisfies ScheduledTaskSessionIndex);
  }

  private async rebuildScheduledTaskSessionIndex(
    workspaceRoot: string,
  ): Promise<string[]> {
    const root = sessionTypeDir(workspaceRoot, 'autonomous');
    let entries: Array<{ name: string; isDirectory(): boolean }>;
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        await this.writeScheduledTaskSessionIndex(workspaceRoot, []);
        return [];
      }
      throw error;
    }
    const candidates = entries.filter(
      (entry) => entry.isDirectory() && !entry.name.startsWith('.'),
    );
    const limit = pLimit(resolveSessionListReadConcurrency());
    const metas = await Promise.all(candidates.map((entry) =>
      limit(() => loadSessionMeta(workspaceRoot, 'autonomous', entry.name)),
    ));
    const ids = metas.flatMap((meta) =>
      meta?.spawner?.kind === 'scheduled_task' ? [meta.id] : [],
    );
    await this.writeScheduledTaskSessionIndex(workspaceRoot, ids);
    return ids;
  }

  private async addScheduledTaskSessionToIndex(
    workspaceRoot: string,
    workspaceId: string,
    sessionId: string,
  ): Promise<void> {
    await this.scheduledTaskIndexLocks.run(workspaceId, async () => {
      const ids =
        await this.readScheduledTaskSessionIndex(workspaceRoot) ??
        await this.rebuildScheduledTaskSessionIndex(workspaceRoot);
      if (!ids.includes(sessionId)) {
        await this.writeScheduledTaskSessionIndex(workspaceRoot, [
          ...ids,
          sessionId,
        ]);
      }
    });
  }

  private async removeScheduledTaskSessionFromIndex(
    workspaceRoot: string,
    workspaceId: string,
    sessionId: string,
  ): Promise<void> {
    await this.removeScheduledTaskSessionsFromIndex(
      workspaceRoot,
      workspaceId,
      [sessionId],
    );
  }

  private async removeScheduledTaskSessionsFromIndex(
    workspaceRoot: string,
    workspaceId: string,
    sessionIds: readonly string[],
  ): Promise<void> {
    const removed = new Set(sessionIds);
    if (removed.size === 0) return;
    await this.scheduledTaskIndexLocks.run(workspaceId, async () => {
      const ids = await this.readScheduledTaskSessionIndex(workspaceRoot);
      if (!ids?.some((id) => removed.has(id))) return;
      await this.writeScheduledTaskSessionIndex(
        workspaceRoot,
        ids.filter((id) => !removed.has(id)),
      );
    });
  }

  private async invalidateScheduledTaskSessionIndex(
    workspaceRoot: string,
    workspaceId: string,
    sessionId: string,
    phase: string,
    error: unknown,
  ): Promise<void> {
    // The index is derived acceleration data. A failed maintenance write must
    // never turn an already-committed session create/archive/restore into a
    // false operation failure. Removing it forces a metadata-only backfill on
    // the next filtered query.
    await fs.rm(this.scheduledTaskSessionIndexPath(workspaceRoot), {
      force: true,
    }).catch(() => undefined);
    try {
      await this.options.reportError?.(error, {
        kind: 'ipc',
        workspaceId,
        sessionId,
        fields: { phase },
      });
    } catch {
      /* derived-index diagnostics must not fail the owning session mutation */
    }
  }

  /**
   * Activation audit marker. It identifies the latest completed
   * interactive turn visible at the source barrier without creating Evidence
   * or replaying transcript content.
 */
  async proposalHighWatermark(workspaceId: string): Promise<string> {
    const metas = await this.list(workspaceId, 'interactive');
    let latest: { order: string; identity: string } | null = null;
    for (const meta of metas) {
      try {
        const session = await this.load(workspaceId, 'interactive', meta.id);
        const lines = await session.loadDisplayMessages();
        for (const line of lines) {
          if (
            line.role !== 'assistant' ||
            line._synthetic !== undefined ||
            line.turn_id === session.meta.active_turn?.turn_id
          ) continue;
          const order = `${line.written_at}\n${meta.id}\n${line.turn_id}`;
          if (!latest || order > latest.order) {
            latest = { order, identity: `${meta.id}:${line.turn_id}` };
          }
        }
      } catch (error) {
        // A malformed legacy transcript must not become synthesis input. Its
        // absence from this audit watermark is safer than failing workspace
        // activation; no historical turn is backfilled in either case.
        await this.options.reportError?.(error, {
          kind: 'ipc',
          workspaceId,
          sessionId: meta.id,
          fields: { phase: 'proposal_session_high_watermark' },
        });
      }
    }
    return latest?.identity ?? '';
  }

  /**
   * List soft-deleted sessions still recoverable under `.deleted/`
   * . Hard deletes bypass `.deleted/` entirely, so there is
   * nothing to enumerate for those.
 */
  async listArchived(workspaceId: string): Promise<ArchivedSessionInfo[]> {
    const workspaceRoot = await this.resolveWorkspaceRoot(workspaceId);
    const ws = await this.resolveWorkspace(workspaceId);
    const root = deletedSessionsDir(workspaceRoot);
    let entries: Array<{ name: string; isDirectory(): boolean }>;
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    // Children archived alongside a parent are one restore unit
    // with the parent, not independently-restorable sessions — hide their
    // top-level entries so `restore(parent_id)` is the only visible action.
    const families = await loadArchivedFamilies(workspaceRoot);
    const hiddenChildIds = new Set<string>();
    for (const childIds of families.values()) {
      for (const childId of childIds) hiddenChildIds.add(childId);
    }
    const results: ArchivedSessionInfo[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (hiddenChildIds.has(entry.name)) continue;
      const dir = deletedSessionDir(workspaceRoot, entry.name);
      const meta = await loadSessionMetaFromDir(dir);
      if (!meta) continue;
      const deletion = await readDeletionMeta(dir);
      results.push({ meta: { ...meta, workspace_id: ws.id }, deletion });
    }
    return results;
  }

  /**
   * Resolve a session's display title.
   *
   * Prefers the stored `SessionMeta.title` — generated once for new interactive
   * sessions, so it survives conversation-version switches and later turns at
   * no disk-read cost. Falls back to {@link lastUserQuery} only for legacy
   * sessions and autonomous seeds. `null` when neither yields text.
   *
   * Takes the already-resolved workspace + loaded `meta` (both in hand on the
   * `_a5/session/list` path) so listing N sessions doesn't re-resolve the
   * workspace (`findById` re-reads the registry each call). The list-path caller
   * treats a throw as `null` so one unreadable session can't fail the whole
   * listing.
 */
  async displayTitle(
    ws: Readonly<WorkspaceMeta>,
    meta: SessionMeta,
  ): Promise<string | null> {
    const stored = meta.title ? normalizeTitle(meta.title) : null;
    if (stored) return stored;
    return this.lastUserQuery(ws, meta);
  }

  /**
   * Fallback title derivation: the last user-authored query text in a session's
   * *current* conversation, or `null` when none exists yet. Reads the
   * conversation file. Prefer {@link displayTitle}, which consults the stored
   * `SessionMeta.title` first.
 */
  async lastUserQuery(
    ws: Readonly<WorkspaceMeta>,
    meta: SessionMeta,
  ): Promise<string | null> {
    const session = await this.load(ws.id, meta.type, meta.id);
    const messages = await session.loadCurrentMessages();
    return lastUserQueryTitle(messages);
  }

  /**
   * Display title for an archived (soft-deleted) session. Prefers the stored
   * `SessionMeta.title`, then falls back to the last user query in the
   * archived conversation file, reading from the `.deleted/` directory.
 */
  async displayTitleArchived(
    ws: Readonly<WorkspaceMeta>,
    meta: SessionMeta,
  ): Promise<string | null> {
    const stored = meta.title ? normalizeTitle(meta.title) : null;
    if (stored) return stored;
    return this.lastUserQueryArchived(ws, meta);
  }

  /**
   * Fallback title derivation for archived sessions: the last user-authored
   * query in an archived session's conversation, read from `.deleted/<id>/`.
 */
  async lastUserQueryArchived(
    ws: Readonly<WorkspaceMeta>,
    meta: SessionMeta,
  ): Promise<string | null> {
    const archivedDir = deletedSessionDir(ws.root, meta.id);
    const conversationPath = path.join(archivedDir,
      `conversation.v${meta.current_conversation_version}.jsonl`,
    );
    const messages = await readJsonl<ConversationLine>(conversationPath, (line, err) => {});
    return lastUserQueryTitle(messages);
  }

  async delete(
    workspaceId: string,
    type: SessionType,
    id: string,
    permit: SessionDeletePermit,
    opts: { hard?: boolean; triggered_by?: DeletionMeta['triggered_by'] } = {},
  ): Promise<void> {
    if (permit.session_id !== id) {
      throw new Error('session delete permit does not match target session');
    }
    // Domain drains can await background work that loads this session. Run
    // them before taking the storage lock, then re-resolve the owner inside it.
    await this.options.beforeDelete?.(workspaceId, type, id);
    return this.archiveLocks.run(id, async () => {
      const workspaceRoot = await this.resolveWorkspaceRoot(workspaceId);
      const hard = opts.hard ?? false;
      const triggered_by = opts.triggered_by ?? 'user_acp';
      const src = sessionDir(workspaceRoot, type, id);
      const cachedSession = await this.loadUncached(workspaceId, type, id).catch((error) => {
        if (error instanceof SessionNotFoundError) return null;
        throw error;
      });


      if (hard) {
        const remove = async (): Promise<void> => {
          await fs.rm(src, { recursive: true, force: true });
        };
        if (cachedSession) await cachedSession.retireAfter(remove);
        else await remove();
        this.cache.delete(id);
        if (type === 'autonomous') {
          await this.removeScheduledTaskSessionFromIndex(
            workspaceRoot,
            workspaceId,
            id,
          ).catch((error) => this.invalidateScheduledTaskSessionIndex(
            workspaceRoot,
            workspaceId,
            id,
            'session_scheduled_task_index_hard_delete',
            error,
          ));
        }
        return;
      }

      const dstRoot = deletedSessionsDir(workspaceRoot);
      await fs.mkdir(dstRoot, { recursive: true });
      const dst = path.join(dstRoot, id);
      const archive = async (): Promise<void> => {
        // rename is the soft-delete commit point. Keep post-commit marker I/O
        // outside retireAfter so its failure can never reopen the writer gate
        // against a session whose active directory has already moved.
        await fs.rename(src, dst);
      };
      if (cachedSession) await cachedSession.retireAfter(archive);
      else await archive();
      this.cache.delete(id);
      if (type === 'autonomous') {
        await this.removeScheduledTaskSessionFromIndex(
          workspaceRoot,
          workspaceId,
          id,
        ).catch((error) => this.invalidateScheduledTaskSessionIndex(
          workspaceRoot,
          workspaceId,
          id,
          'session_scheduled_task_index_archive',
          error,
        ));
      }
      const marker: DeletionMeta = {
        session_id: id,
        deleted_at: new Date().toISOString(),
        triggered_by,
        hard: false,
      };
      await atomicWriteJson(path.join(dst, '.deletion.json'), marker).catch(
        async (error) => {
          await this.options.reportError?.(error, {
            kind: 'ipc',
            workspaceId,
            sessionId: id,
            fields: {
              phase: 'session_archive_marker_write',
              archive_path: dst,
            },
          });
          // The archive rename is already committed. Reporting the marker
          // failure must not reopen the writer gate against the moved
          // session directory.
        },
      );
    });
  }

  /**
   * Acquire the per-id `archiveLocks` for every id in `ids`, sorted first so
   * two concurrent multi-id restores with overlapping groups always acquire
   * their shared ids in the same order and can't deadlock each other.
 */
  private async withArchiveLocks<T>(
    ids: readonly string[],
    fn: () => Promise<T>,
  ): Promise<T> {
    const sorted = [...new Set(ids)].sort();
    const step = (remaining: readonly string[]): Promise<T> => {
      const [head, ...rest] = remaining;
      return head === undefined ? fn() : this.archiveLocks.run(head, () => step(rest));
    };
    return step(sorted);
  }

  /**
   * Move one member of a restore group from `.deleted/<id>/` back to its
   * live `sessions/<type>/<id>/` location.
 */
  private async restoreOne(
    workspaceRoot: string,
    id: string,
  ): Promise<SessionMeta | null> {
    const src = deletedSessionDir(workspaceRoot, id);
    const meta = await loadSessionMetaFromDir(src);
    if (!meta) return null;
    const dst = sessionDir(workspaceRoot, meta.type, id);
    if (await pathExists(dst)) {
      throw new Error(`session ${id} already exists at its live location`);
    }
    await fs.mkdir(sessionTypeDir(workspaceRoot, meta.type), { recursive: true });
    await fs.rm(path.join(src, '.deletion.json'), { force: true });
    await fs.rename(src, dst);
    return meta;
  }

  /**
   * Restore a soft-deleted session back to its live `sessions/<type>/<id>`
   * location.
   *
   * `id` may name either side of a sub-agent family archived by
   * {@link deleteWithAutonomousChildren} — the parent (whose `.deletion.json`
   * records `child_session_ids`) or one of those children. Restoring only
   * one side would leave the other dangling — an unreachable child the
   * parent's subagent index still expects, or a live child whose
   * `spawner.parent_session_id` points at an archived parent — so the whole
   * family is resolved via `loadArchivedFamilies` and moved back atomically,
   * children first and the parent (and its `child_session_ids` marker) last.
   * No drain barrier is needed here (contrast {@link delete}): an archived
   * session is inert — no live run can hold a reference to it, and the
   * session cache is evicted at delete time, so there is nothing to
   * reconcile on the way back in.
 */
  async restore(
    workspaceId: string,
    id: string,
  ): Promise<{ meta: SessionMeta; restoredIds: string[] }> {
    const workspaceRoot = await this.resolveWorkspaceRoot(workspaceId);
    const ws = await this.resolveWorkspace(workspaceId);
    const families = await loadArchivedFamilies(workspaceRoot);
    let parentId = id;
    if (!families.has(id)) {
      for (const [candidateParentId, childIds] of families) {
        if (childIds.includes(id)) {
          parentId = candidateParentId;
          break;
        }
      }
    }
    const childIds = families.get(parentId) ?? [];
    const groupIds = [...new Set([parentId, ...childIds])];

    const restored = await this.withArchiveLocks(groupIds, async () => {
      // Children move first; the parent's marker stays in place (still
      // hiding its children from `listArchived`) until every child has
      // landed live, so a crash mid-restore never exposes a half-moved
      // family as independently restorable entries.
      const orderedIds = [...groupIds.filter((gid) => gid !== parentId), parentId];
      const metas = new Map<string, SessionMeta>();
      for (const memberId of orderedIds) {
        const meta = await this.restoreOne(workspaceRoot, memberId);
        if (meta) metas.set(memberId, meta);
      }
      for (const memberId of metas.keys()) this.cache.delete(memberId);
      return metas;
    });
    for (const meta of restored.values()) {
      if (meta.spawner?.kind === 'scheduled_task') {
        await this.addScheduledTaskSessionToIndex(
          workspaceRoot,
          workspaceId,
          meta.id,
        ).catch((error) => this.invalidateScheduledTaskSessionIndex(
          workspaceRoot,
          workspaceId,
          meta.id,
          'session_scheduled_task_index_restore',
          error,
        ));
      }
    }

    const requestedMeta = restored.get(id) ?? restored.get(parentId);
    if (!requestedMeta) throw new SessionNotFoundError(id);
    return {
      meta: { ...requestedMeta, workspace_id: ws.id },
      restoredIds: [...restored.keys()],
    };
  }

  /**
   * Parent-owned deletion set. Child sessions are already drained by
   * the supervisor-indexed RunRegistry barrier before this storage callback.
   * The parent moves last, so its durable child index remains available until
   * every child move has committed; a journal records partial soft-delete work.
 */
  async deleteWithAutonomousChildren(
    workspaceId: string,
    parentId: string,
    childIds: readonly string[],
    permit: SessionDeletePermit,
    opts: {
      hard?: boolean;
      triggered_by?: DeletionMeta['triggered_by'];
      parent_type?: SessionType;
    } = {},
  ): Promise<void> {
    if (permit.session_id !== parentId) {
      throw new Error('session delete permit does not match parent target');
    }
    await this.options.beforeDelete?.(workspaceId, opts.parent_type ?? 'interactive', parentId);
    return this.withArchiveLocks([parentId, ...childIds], () =>
      this.deleteFamilyUnlocked(workspaceId, parentId, childIds, opts));
  }

  private async deleteFamilyUnlocked(
    workspaceId: string,
    parentId: string,
    childIds: readonly string[],
    opts: { hard?: boolean; triggered_by?: DeletionMeta['triggered_by']; parent_type?: SessionType },
  ): Promise<void> {
    const workspaceRoot = await this.resolveWorkspaceRoot(workspaceId);
    const hard = opts.hard === true;
    const parentType = opts.parent_type ?? 'interactive';
    const parentSrc = sessionDir(workspaceRoot, parentType, parentId);
    const children = [...new Set(childIds)].map((id) => ({
      id,
      src: sessionDir(workspaceRoot, 'autonomous', id),
    }));
    await this.loadUncached(workspaceId, parentType, parentId);
    // Retire each owner at its own storage commit. Later family bookkeeping
    // failures must not reopen handles whose directories have already moved.
    const retireMember = async (id: string, type: SessionType, action: () => Promise<void>) => {
      const owner = this.cache.get(id);
      if (owner?.meta.workspace_id === workspaceId && owner.meta.type === type) {
        await owner.retireAfter(action);
      } else {
        await action();
      }
      this.cache.delete(id);
    };
    if (hard) {
      for (const child of children) {
        await retireMember(child.id, 'autonomous', () => fs.rm(child.src, { recursive: true, force: true }));
      }
      await retireMember(parentId, parentType, () => fs.rm(parentSrc, { recursive: true, force: true }));
    } else {
      const deletedRoot = deletedSessionsDir(workspaceRoot);
      await fs.mkdir(deletedRoot, { recursive: true });
      const journalPath = path.join(
        sessionTypeDir(workspaceRoot, parentType),
        `.subagent-deletion-${parentId}.json`,
      );
      await atomicWriteJson(journalPath, {
        schema_version: 1,
        parent_session_id: parentId,
        child_session_ids: children.map((child) => child.id),
        created_at: new Date().toISOString(),
        triggered_by: opts.triggered_by ?? 'user_acp',
      });
      for (const child of children) {
        const target = path.join(deletedRoot, child.id);
        await retireMember(child.id, 'autonomous', () => fs.rename(child.src, target).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }));
      }
      const parentTarget = path.join(deletedRoot, parentId);
      await retireMember(parentId, parentType, () => fs.rename(parentSrc, parentTarget));
      await atomicWriteJson(path.join(parentTarget, '.deletion.json'), {
        session_id: parentId,
        deleted_at: new Date().toISOString(),
        triggered_by: opts.triggered_by ?? 'user_acp',
        hard: false,
        child_session_ids: children.map((child) => child.id),
      });
      await fs.rm(journalPath, { force: true });
    }
    const deletedAutonomousIds = [
      ...children.map((child) => child.id),
      ...(parentType === 'autonomous' ? [parentId] : []),
    ];
    await this.removeScheduledTaskSessionsFromIndex(
      workspaceRoot,
      workspaceId,
      deletedAutonomousIds,
    ).catch((error) => this.invalidateScheduledTaskSessionIndex(
      workspaceRoot,
      workspaceId,
      parentId,
      'session_scheduled_task_index_family_delete',
      error,
    ));
  }

  /**
   * Finish soft-delete journals left by a process crash. A journal is
   * created before the first child move and removed only after the parent move
   * and deletion marker, so replay is safe and idempotent.
 */
  async recoverSubagentDeletions(workspaceId: string): Promise<number> {
    const workspaceRoot = await this.resolveWorkspaceRoot(workspaceId);
    let recovered = 0;
    for (const parentType of SESSION_TYPES) {
      const parentRoot = sessionTypeDir(workspaceRoot, parentType);
      const names = await fs.readdir(parentRoot).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      });
      for (const name of names) {
        if (!name.startsWith('.subagent-deletion-') || !name.endsWith('.json')) continue;
        const journalPath = path.join(parentRoot, name);
        try {
          const raw = JSON.parse(await fs.readFile(journalPath, 'utf8')) as {
            schema_version?: unknown;
            parent_session_id?: unknown;
            child_session_ids?: unknown;
            triggered_by?: unknown;
          };
          if (
            raw.schema_version !== 1 ||
            typeof raw.parent_session_id !== 'string' ||
            !isSafeSessionStorageId(raw.parent_session_id) ||
            !Array.isArray(raw.child_session_ids) ||
            !raw.child_session_ids.every(
              (id): id is string => typeof id === 'string' && isSafeSessionStorageId(id),
            ) ||
            name !== `.subagent-deletion-${raw.parent_session_id}.json`
          ) {
            throw new Error(`invalid sub-agent deletion journal: ${name}`);
          }
          const parentId = raw.parent_session_id;
          const childIds = [...new Set(raw.child_session_ids)];
          const deletedRoot = deletedSessionsDir(workspaceRoot);
          await fs.mkdir(deletedRoot, { recursive: true });
          for (const childId of childIds) {
            await replaySessionMove(
              sessionDir(workspaceRoot, 'autonomous', childId),
              path.join(deletedRoot, childId),
            );
            this.cache.delete(childId);
          }
          const parentTarget = path.join(deletedRoot, parentId);
          await replaySessionMove(
            sessionDir(workspaceRoot, parentType, parentId),
            parentTarget,
          );
          if (!(await pathExists(parentTarget))) {
            throw new Error(`sub-agent deletion recovery lost parent session: ${parentId}`);
          }
          await atomicWriteJson(path.join(parentTarget, '.deletion.json'), {
            session_id: parentId,
            deleted_at: new Date().toISOString(),
            triggered_by: isDeletionTrigger(raw.triggered_by)
              ? raw.triggered_by
              : 'user_acp',
            hard: false,
            child_session_ids: childIds,
            recovered_after_crash: true,
          });
          await fs.rm(journalPath, { force: true });
          this.cache.delete(parentId);
          recovered += 1;
        } catch (error) {
          await this.options.reportError?.(error, {
            kind: 'ipc',
            workspaceId,
            fields: {
              phase: 'subagent_parent_delete_recovery',
              parent_session_type: parentType,
              journal_path: journalPath,
            },
          });
        }
      }
    }
    return recovered;
  }

  /**
   * Remove artifacts from an external preparation that never committed a run.
   * The registry-issued permit fences this from a concurrent session archive.
 */
  async rollbackExternalPreparation(
    workspaceRoot: string,
    workspaceId: string,
    type: SessionType,
    id: string,
    permit: ExternalAdmissionRollbackPermit,
  ): Promise<void> {
    if (
      permit.session_id !== id ||
      permit.workspace_id !== workspaceId
    ) {
      throw new Error(
        'external admission rollback permit does not match target session',
      );
    }
    return this.archiveLocks.run(id, async () => {
      const src = sessionDir(workspaceRoot, type, id);
      const cached = this.cache.get(id);
      const cachedSession =
        cached?.meta.workspace_id === workspaceId && cached.meta.type === type
          ? cached
          : null;
      const remove = async (): Promise<void> => {
        await fs.rm(src, { recursive: true, force: true });
      };
      const archivingGeneration = permit.archiving_generation;
      if (
        archivingGeneration !== undefined &&
        archivingGeneration !== permit.session_generation + 1
      ) {
        throw new Error(
          'external admission rollback permit has an invalid archive generation',
        );
      }
      if (cachedSession) {
        // A concurrent delete owns rename/rm. Retiring with a no-op still closes
        // the cached Session writer gate and waits for every registered write;
        // deleteSessionAndWait cannot enter its storage callback until release.
        await cachedSession.retireAfter(
          archivingGeneration === undefined ? remove : async () => undefined,
        );
      } else if (archivingGeneration === undefined) {
        await remove();
      }
      this.cache.delete(id);
      if (type === 'autonomous' && archivingGeneration === undefined) {
        await this.removeScheduledTaskSessionFromIndex(
          workspaceRoot,
          workspaceId,
          id,
        ).catch((error) => this.invalidateScheduledTaskSessionIndex(
          workspaceRoot,
          workspaceId,
          id,
          'session_scheduled_task_index_external_rollback',
          error,
        ));
      }
    });
  }

  /** Test-only — clear the open-session cache. */
  _clearCache(): void {
    this.cache.clear();
  }
}

async function replaySessionMove(source: string, target: string): Promise<void> {
  const [sourceExists, targetExists] = await Promise.all([
    pathExists(source),
    pathExists(target),
  ]);
  if (sourceExists && targetExists) {
    throw new Error(`session deletion recovery collision: ${target}`);
  }
  if (sourceExists) await fs.rename(source, target);
}

async function pathExists(target: string): Promise<boolean> {
  return fs.stat(target).then(() => true, (error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  });
}

function isSafeSessionStorageId(value: string): boolean {
  return value.length > 0 &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('\0') &&
    path.basename(value) === value;
}

function isDeletionTrigger(value: unknown): value is DeletionMeta['triggered_by'] {
  return value === 'user_acp' || value === 'autodream_retention';
}
