// `_a5/session/*` handler logic.

import type { HarnessServices } from '../../services.js';
import { RequestError } from '@agentclientprotocol/sdk';
import { createHash, randomUUID } from 'node:crypto';
import { SessionNotFoundError } from '../../session/index.js';
import type {
  ConversationLine,
  SessionMeta,
  SessionType,
} from '../../session/index.js';
import type { SteeringItem } from '../../steering/queue.js';
import { workspaceFromAcpParams, requireString } from './workspace-ref.js';
import { envPositiveInt } from '../../../shared/env.js';
import { logErrorBestEffort } from '../../../react/error/guarded.js';
import { isTerminalState } from '../../run/types.js';
import { KeyedSerialQueue } from '../../../shared/with-timeout.js';
import { prepareFileInputs } from '../../../react/file-inputs.js';

const DEFAULT_RUN_SESSION_DELETE_GRACE_MS = 30_000;
const forkCreateLocks = new KeyedSerialQueue<string>();
const userSteeringLocks = new KeyedSerialQueue<string>();

function metaToJson(meta: SessionMeta, title?: string | null): Record<string, unknown> {
  return {
    id: meta.id,
    workspace_id: meta.workspace_id,
    type: meta.type,
    model: meta.model,
    created_at: meta.created_at,
    last_active_at: meta.last_active_at,
    ...(meta.ended_at !== undefined ? { ended_at: meta.ended_at } : {}),
    ...(meta.spawner !== undefined ? { spawner: meta.spawner } : {}),
    current_conversation_version: meta.current_conversation_version,
    // Stored generated `SessionMeta.title`, with a live-conversation fallback
    // for legacy sessions and autonomous seeds.
    ...(title ? { title } : {}),
  };
}

export async function handleList(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const type = (params['type'] as SessionType | undefined) ?? 'interactive';
  const ws = await workspaceFromAcpParams(services, params);
  const spawnerKind = params['spawner_kind'];
  if (
    spawnerKind !== undefined &&
    (spawnerKind !== 'scheduled_task' || type !== 'autonomous')
  ) {
    throw RequestError.invalidParams({
      field: 'spawner_kind',
      reason: 'scheduled_task is only valid for autonomous session lists',
    });
  }
  const metas = spawnerKind === 'scheduled_task'
    ? await services.sessions.listScheduledTaskSessions(ws.id)
    : await services.sessions.list(ws.id, type);
  // Prefer the stored title; fall back to reading the conversation. Keep it
  // best-effort so a single unreadable session cannot fail the whole listing.
  const titles = await Promise.all(
    metas.map((m) => services.sessions.displayTitle(ws, m).catch(() => null)),
  );
  return { sessions: metas.map((m, i) => metaToJson(m, titles[i])) };
}

/**
 * `_a5/session/list_archived` — enumerate soft-deleted sessions still
 * recoverable under `.a5/sessions/.deleted/` for one workspace, so the
 * Settings dialog can offer a workspace-scoped restore search.
 */
export async function handleListArchived(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  const archived = await services.sessions.listArchived(ws.id);
  const titles = await Promise.all(
    archived.map(({ meta }) =>
      services.sessions.displayTitleArchived(ws, meta).catch(() => null),
    ),
  );
  return {
    sessions: archived.map(({ meta, deletion }, i) => ({
      ...metaToJson(meta, titles[i]),
      deleted_at: deletion?.deleted_at,
      triggered_by: deletion?.triggered_by,
    })),
  };
}

/**
 * `_a5/session/restore` — move a soft-deleted session back to its live location.
 */
export async function handleRestore(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const sessionId = requireString(params, 'session_id');
  const ws = await workspaceFromAcpParams(services, params);
  try {
    const { meta, restoredIds } = await services.sessions.restore(ws.id, sessionId);
    for (const restoredId of restoredIds) services.runs.forgetArchivedSession(restoredId);
    return {
      restored: true,
      session: metaToJson(meta),
      restored_ids: restoredIds,
    };
  } catch (err) {
    if (err instanceof SessionNotFoundError) {
      return { restored: false, reason: 'session_not_found' };
    }
    throw err;
  }
}

export async function handleDelete(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const sessionId = requireString(params, 'session_id');
  const hard = params['hard'] === true;
  const ws = await workspaceFromAcpParams(services, params);
  const session = await services.sessions.loadAny(ws.id, sessionId).catch((err) => {
    if (err instanceof SessionNotFoundError) return null;
    throw err;
  });
  if (!session) {
    return { deleted: false, reason: 'session_workspace_mismatch' };
  }
  let childIds: string[] = [];
  const outcome = await services.runs.deleteSessionAndWait(
    sessionId,
    {
      deadline:
        Date.now() +
        (envPositiveInt('A5_RUN_SESSION_DELETE_GRACE_MS') ??
          DEFAULT_RUN_SESSION_DELETE_GRACE_MS),
      reason: 'session_delete',
      hard,
      collect_related_session_ids: async () => {
        childIds = await services.subagents.childSessionIds(ws.id, sessionId);
        const logger = await services.pickLog(ws.id).catch(() => null);
        await logger?.write({
          level: 'info',
          source: 'harness',
          event: 'subagent.parent_delete_drain',
          fields: {
            workspace_id: ws.id,
            parent_session_id: sessionId,
            child_session_ids: childIds,
            child_count: childIds.length,
            hard,
          },
        }).catch(() => undefined);
        return childIds;
      },
    },
    async (permit) => {
      if (childIds.length > 0 || session.meta.type === 'interactive') {
        await services.sessions.deleteWithAutonomousChildren(
          ws.id,
          sessionId,
          childIds,
          permit,
          {
            hard,
            triggered_by: 'user_acp',
            parent_type: session.meta.type,
          },
        );
        return;
      }
      await services.sessions.delete(
        ws.id,
        session.meta.type,
        sessionId,
        permit,
        { hard, triggered_by: 'user_acp' },
      );
    },
  );
  if (!outcome.ok) {
    return {
      deleted: false,
      reason: outcome.reason,
      stuck_run_ids: outcome.stuck_run_ids,
      stuck_admission_ids: outcome.stuck_admission_ids,
    };
  }
  // Drop any in-memory once-tier rules and persisted session-tier rules
  // tied to this session id. Best-effort — the session metadata is already
  // gone, so a permission-store hiccup must not fail the RPC.
  try {
    const manager = await services.permissionManagerFor(ws.id);
    await manager.clearSession(sessionId);
  } catch {
    /* best-effort */
  }
  services.steeringQueue.drainFor(sessionId);
  services.subagents.forgetParent(ws.id, sessionId);
  if (session.meta.spawner?.kind === 'subagent') {
    await services.subagents.markChildSessionDeleted(
      ws.id,
      session.meta.spawner.parent_session_id,
      sessionId,
    ).catch(() => undefined);
  }
  return { deleted: true, hard };
}

/** Fork a completed visible turn into an ordinary independent session. */
export async function handleFork(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const workspace = await workspaceFromAcpParams(services, params);
  const sourceSessionId = requireString(params, 'session_id');
  const anchorTurnId = requireString(params, 'anchor_turn_id');
  const source = await services.sessions.loadAny(workspace.id, sourceSessionId);
  if (source.meta.type !== 'interactive') {
    return { status: 'rejected', reason: 'read_only_session' };
  }

  const anchorRunStillOpen = services.runs.list({
    session_id: sourceSessionId,
    include_terminal: true,
  }).some((run) =>
    run.turn_id === anchorTurnId && !isTerminalState(run.state),
  );
  if (
    source.meta.active_turn?.turn_id === anchorTurnId ||
    anchorRunStillOpen
  ) {
    return { status: 'rejected', reason: 'anchor_turn_not_complete' };
  }

  const display = await source.loadDisplayMessages();
  const indexes = display.flatMap((line, index) =>
    line.turn_id === anchorTurnId ? [index] : [],
  );
  if (indexes.length === 0) {
    return { status: 'rejected', reason: 'anchor_turn_not_found' };
  }
  const anchor = display.slice(indexes[0], indexes.at(-1)! + 1);
  if (
    anchor.some((line) => line.turn_id !== anchorTurnId) ||
    !anchor.some((line) => line.role === 'user' && !line._synthetic) ||
    !isTerminalTurn(anchor)
  ) {
    return { status: 'rejected', reason: 'anchor_turn_not_complete' };
  }

  const prefix = structuredClone(display.slice(0, indexes.at(-1)! + 1));
  // Carry the annotation index only for namespaces whose steering line is
  // actually inside the copied prefix: forking before that line would leave
  // the fork believing the model was told something it cannot read
  const retainedIndex = retainedAnnotationIndex(
    source.meta.session_annotation_index,
    prefix,
  );
  const includedTurns = new Set(prefix.map((line) => line.turn_id));
  const loadedSkills = source.meta.loaded_skills
    ? Object.fromEntries(
        Object.entries(source.meta.loaded_skills).filter(([, skill]) =>
          includedTurns.has(skill.loaded_at_turn_id),
        ),
      )
    : undefined;
  const fork = await forkCreateLocks.run(workspace.id, async () => {
    const sourceTitle = source.meta.title ??
      await services.sessions.displayTitle(workspace, source.meta);
    const existing = await services.sessions.list(workspace.id, 'interactive');
    const title = sourceTitle
      ? nextForkTitle(
          sourceTitle,
          source.meta.forked_from !== undefined,
          existing.flatMap((meta) => meta.title ? [meta.title] : []),
        )
      : undefined;
    return services.sessions.create({
      workspace_id: workspace.id,
      type: 'interactive',
      model: source.meta.model,
      system_prompt_snapshot: structuredClone(source.meta.system_prompt_snapshot),
      bound_plugins_snapshot: [...source.meta.bound_plugins_snapshot],
      acl_snapshot: structuredClone(source.meta.acl_snapshot),
      initial_messages: prefix,
      forked_from: { session_id: sourceSessionId, turn_id: anchorTurnId },
      ...(retainedIndex ? { session_annotation_index: retainedIndex } : {}),
      ...(title ? { title } : {}),
      ...(loadedSkills && Object.keys(loadedSkills).length > 0
        ? { loaded_skills: loadedSkills }
        : {}),
    });
  });
  services.scheduler.recordInteractiveActivity({
    workspaceId: workspace.id,
    occurredAt: fork.meta.created_at,
    kind: 'session_spawn',
  });
  return {
    status: 'forked',
    session_id: fork.meta.id,
    source_session_id: sourceSessionId,
    anchor_turn_id: anchorTurnId,
  };
}

/**
 * Narrow a session's annotation index to the namespaces still represented in
 * `prefix`.
 *
 * The index means "this session was already told X". A fork inherits the
 * prefix, so it inherits that knowledge — but only for the lines it actually
 * copied. Keeping an entry whose steering line sits past the anchor would make
 * the fork skip a notice the model cannot read.
 */
export function retainedAnnotationIndex(
  index: SessionMeta['session_annotation_index'],
  prefix: ConversationLine[],
): SessionMeta['session_annotation_index'] | undefined {
  if (!index) return undefined;
  const present = new Set<string>();
  for (const line of prefix) {
    for (const record of line._annotations ?? []) {
      for (const namespace of Object.keys(record.data ?? {})) {
        present.add(namespace);
      }
    }
  }
  const kept = Object.entries(index).filter(([ns]) => present.has(ns));
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

function nextForkTitle(
  sourceTitle: string,
  sourceIsFork: boolean,
  existingTitles: readonly string[],
): string {
  const trimmed = sourceTitle.trim();
  const base = sourceIsFork
    ? trimmed.replace(/\(\d+\)$/u, '').trimEnd()
    : trimmed;
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const numbered = new RegExp(`^${escaped}\\((\\d+)\\)$`, 'u');
  let highest = 0;
  for (const title of existingTitles) {
    const match = numbered.exec(title.trim());
    if (!match) continue;
    highest = Math.max(highest, Number(match[1]));
  }
  return `${base}(${highest + 1})`;
}

function isTerminalTurn(lines: readonly ConversationLine[]): boolean {
  const last = lines.at(-1);
  if (!last || last.role !== 'assistant') return false;
  if (!Array.isArray(last.content)) return true;
  return !last.content.some((block) =>
    block &&
    typeof block === 'object' &&
    (block as { type?: unknown }).type === 'tool_use',
  );
}

function decodeUriSegment(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function messageRevision(line: ConversationLine): string {
  const content =
    typeof line.content === 'string'
      ? line.content
      : JSON.stringify(line.content);
  return createHash('sha256').update(content).digest('hex');
}

function displayText(line: ConversationLine): string {
  if (line.display?.text !== undefined) return line.display.text;
  if (typeof line.content === 'string') return line.content;
  return (line.content as Array<Record<string, unknown>>)
    .flatMap((block) =>
      block.type === 'text' && typeof block.text === 'string'
        ? [block.text]
        : [],
    )
    .join('');
}

function inspectableMessage(line: ConversationLine | undefined): line is ConversationLine {
  return Boolean(line && line.role === 'user' && !line._synthetic);
}

function isMissingConversationVersion(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Log a `_a5/session/message` read failure so the handler can degrade to
 * `read_failed` instead of throwing across the ACP boundary. I/O
 * failures return an opaque status.
 */
async function reportSessionMessageReadFailure(
  services: HarnessServices,
  input: {
    workspaceId: string;
    sessionId: string;
    phase: string;
    version?: number;
    error: unknown;
  },
): Promise<void> {
  let logger;
  try {
    logger = await services.pickLog(input.workspaceId);
  } catch {
    logger = undefined;
  }
  await logErrorBestEffort(
    logger,
    {
      kind: 'ipc',
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      fields: {
        phase: input.phase,
        ...(input.version !== undefined
          ? { conversation_version: input.version }
          : {}),
      },
    },
    input.error,
  );
}

/**
 * Resolve an immutable session citation without exposing model-only
 * GUI reminder text. The observed hash must still match the persisted source.
 */
export async function handleMessage(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  const sourceUri = requireString(params, 'source_uri');
  const expectedRevision = requireString(params, 'source_revision');

  const versionMatch =
    /^a5:\/\/session\/([^/]+)\/v([1-9]\d*)\/(\d+)$/.exec(sourceUri);
  const triggerMatch =
    /^a5:\/\/trigger-turn\/([^/]+)\/([^/]+)\/(\d+)$/.exec(sourceUri);
  if (!versionMatch && !triggerMatch) {
    return { status: 'unavailable', reason: 'unsupported_source_uri' };
  }

  const encodedSessionId = (versionMatch ?? triggerMatch)?.[1] ?? '';
  const sessionId = decodeUriSegment(encodedSessionId);
  if (!sessionId) {
    return { status: 'unavailable', reason: 'invalid_session_id' };
  }
  // Session load can fail for reasons other than "not found" (permissions,
  // corrupt meta). This is an IPC boundary: classify and degrade here rather
  // than letting the rejection escape `extMethod`, which has no outer guard.
  let session: Awaited<ReturnType<typeof services.sessions.loadAny>> | null;
  try {
    session = await services.sessions.loadAny(ws.id, sessionId);
  } catch (error) {
    if (error instanceof SessionNotFoundError) {
      return { status: 'unavailable', reason: 'session_unavailable' };
    }
    await reportSessionMessageReadFailure(services, {
      workspaceId: ws.id,
      sessionId,
      phase: 'session_message_session_load',
      error,
    });
    return { status: 'read_failed', reason: 'session_read_failed' };
  }
  if (!session || session.meta.type !== 'interactive') {
    return { status: 'unavailable', reason: 'session_unavailable' };
  }

  let line: ConversationLine | undefined;
  let index: number;
  if (versionMatch) {
    const version = Number(versionMatch[2]);
    index = Number(versionMatch[3]);
    if (!Number.isSafeInteger(version) || !Number.isSafeInteger(index)) {
      return { status: 'unavailable', reason: 'invalid_locator' };
    }
    let lines: ConversationLine[];
    try {
      lines = await session.loadConversationVersionMessages(version);
    } catch (error) {
      if (isMissingConversationVersion(error)) {
        return { status: 'unavailable', reason: 'version_unavailable' };
      }
      await reportSessionMessageReadFailure(services, {
        workspaceId: ws.id,
        sessionId,
        phase: 'session_message_version_read',
        version,
        error,
      });
      return { status: 'read_failed', reason: 'version_read_failed' };
    }
    const matches = lines.filter((candidate, position) => (candidate.source_index ?? position) === index);
    if (matches.length > 1) return { status: 'unavailable', reason: 'message_ambiguous' };
    line = matches[0];
  } else {
    const turnId = decodeUriSegment(triggerMatch![2]!);
    index = Number(triggerMatch![3]);
    if (!turnId || !Number.isSafeInteger(index)) {
      return { status: 'unavailable', reason: 'invalid_locator' };
    }
    // Same IPC-boundary discipline as the version branch above: a display
    // rebuild reads conversation files and can fail on permissions or mid-file
    // corruption, so degrade to `read_failed` instead of throwing.
    let lines: ConversationLine[];
    try {
      lines = await session.loadDisplayMessages();
    } catch (error) {
      await reportSessionMessageReadFailure(services, {
        workspaceId: ws.id,
        sessionId,
        phase: 'session_message_display_read',
        error,
      });
      return { status: 'read_failed', reason: 'display_read_failed' };
    }
    const preferred = lines[index];
    if (
      inspectableMessage(preferred) &&
      preferred.turn_id === turnId &&
      messageRevision(preferred) === expectedRevision
    ) {
      line = preferred;
    } else {
      const matches = lines.filter(
        (candidate) =>
          inspectableMessage(candidate) &&
          candidate.turn_id === turnId &&
          messageRevision(candidate) === expectedRevision,
      );
      if (matches.length !== 1) {
        return {
          status: 'unavailable',
          reason: matches.length === 0 ? 'message_unavailable' : 'message_ambiguous',
        };
      }
      line = matches[0];
    }
  }

  if (!inspectableMessage(line)) {
    return { status: 'unavailable', reason: 'message_unavailable' };
  }
  if (messageRevision(line) !== expectedRevision) {
    return { status: 'changed', reason: 'revision_changed' };
  }
  return {
    status: 'ready',
    message: {
      role: line.role,
      text: displayText(line),
      turn_id: line.turn_id,
      index,
      source_uri: sourceUri,
      source_revision: expectedRevision,
    },
  };
}

/**
 * `_a5/session/post_steering` — user input arriving while a turn is still
 * running. Push onto the per-session SteeringQueue with `from='user'`; the
 * before_model_call middleware drains it ahead of the next LLM request.
  */
export async function handlePostSteering(
  services: HarnessServices,
  params: Record<string, unknown>,
  originConnectionId?: string,
): Promise<Record<string, unknown>> {
  const sessionId = requireString(params, 'session_id');
  const attachments = (params['display_context'] as { attachments?: unknown } | undefined)?.attachments;
  // Register with Stop before waiting behind another file read. Keep the FIFO
  // slot in call order; observe admission rejection even while it is waiting.
  const admission = Array.isArray(attachments) && attachments.length > 0 && typeof services.runs.beginExternalAdmission === 'function'
    ? services.runs.beginExternalAdmission({
        workspace_id: requireString(params, 'workspace_id'), session_id: sessionId,
        kind: 'autonomous', cancel_on_session_stop: true,
      }).then(lease => ({ ok: true as const, lease }), error => ({ ok: false as const, error }))
    : Promise.resolve({ ok: true as const, lease: undefined });
  return userSteeringLocks.run(sessionId, async () => {
    const prepared = await admission;
    if (!prepared.ok) throw prepared.error;
    try {
      prepared.lease?.signal.throwIfAborted();
      return await preparePostSteering(services, params, originConnectionId, prepared.lease?.signal);
    } finally {
      prepared.lease?.release();
    }
  });
}

async function preparePostSteering(
  services: HarnessServices,
  params: Record<string, unknown>,
  originConnectionId?: string,
  abort?: AbortSignal,
): Promise<Record<string, unknown>> {
  const sessionId = requireString(params, 'session_id');
  const content = requireString(params, 'content');
  const ws = await workspaceFromAcpParams(services, params);
  const meta = await services.sessions.findMetaById(ws.id, sessionId);
  if (!meta) {
    return { queued: false, reason: 'session_workspace_mismatch' };
  }
  const admissionReason = services.runs.sessionAdmissionReason(sessionId);
  if (admissionReason) {
    return { queued: false, reason: admissionReason };
  }
  if (
    meta.spawner?.kind === 'scheduled_task' ||
    meta.scheduled_run_id !== undefined
  ) {
    return { queued: false, reason: 'scheduled_session_read_only' };
  }
  if (meta.type !== 'interactive') return { queued: false, reason: 'read_only_session' };
  // `from` is reserved for user-authored steering; defaulting to
  // 'user' lets the model distinguish from plugin-provided context.
  const from = 'user';
  const steeringId = typeof params['steering_id'] === 'string' && params['steering_id'].length > 0
    && params['steering_id'].length <= 200 ? params['steering_id'] : randomUUID();
  const displayText =
    typeof params['display_text'] === 'string'
      ? params['display_text']
      : undefined;
  const displayContext =
    typeof params['display_context'] === 'object' &&
    params['display_context'] !== null &&
    !Array.isArray(params['display_context'])
      ? params['display_context']
      : undefined;

  const attachments = (displayContext as { attachments?: unknown } | undefined)?.attachments;
  const hasFiles = Array.isArray(attachments) && attachments.length > 0;
  const prepared = hasFiles
    ? await prepareFileInputs({
        session: await services.sessions.loadAny(ws.id, sessionId),
        text: content,
        context: displayContext,
        abort,
        logError: (error, fields) => services.reportError(error, {
          kind: 'ipc', workspaceId: ws.id, sessionId, fields,
        }),
      })
    : { text: content, fileInputs: [] };
  const currentAdmissionReason = services.runs.sessionAdmissionReason(sessionId);
  if (currentAdmissionReason) return { queued: false, reason: currentAdmissionReason };
  const item: SteeringItem = {
    message: { from, content: prepared.text },
    ...(prepared.fileInputs.length ? { file_inputs: prepared.fileInputs } : {}),
    steering_id: steeringId,
    arrived_at: new Date().toISOString(),
    source: 'user_post_steering',
    ...(displayText !== undefined || displayContext !== undefined
      ? {
          display: {
            text: displayText ?? content,
            ...(displayContext ? { context: structuredClone(displayContext) } : {}),
          },
        }
      : {}),
    ...(originConnectionId
      ? { origin_connection_id: originConnectionId }
      : {}),
  };
  services.steeringQueue.push(sessionId, item);
  return { queued: true, size: services.steeringQueue.size(sessionId), steering_id: steeringId };
}
