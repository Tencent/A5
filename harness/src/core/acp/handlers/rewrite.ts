// `_a5/session/rewrite/*` protocol adapter.

import { RequestError, type PromptResponse } from '@agentclientprotocol/sdk';
import type { HarnessServices } from '../../services.js';
import {
  commitConversationRewrite,
  ConversationRewriteError,
  ConversationRewriteUnavailableError,
  prepareConversationRewrite,
  type ConversationRewriteKind,
  type Session,
  type UserInputSnapshot,
} from '../../session/index.js';
import { RunAdmissionError } from '../../run/registry.js';
import type { ConnectionRef, RunContext } from '../../run/types.js';
import type { RunTurnInput } from '../../../react/engine.js';
import { collectSkillsForWorkspace } from '../../../react/engine.js';
import { renderMessageContextPrompt, renderFileInputsPrompt } from '../../../prompts.js';
import {
  loadSkillByName,
  MAX_SKILL_INJECTION_CHARS,
  renderSkillInjectionMessage,
} from '../../../react/skill-loader.js';
import { requireString, workspaceFromAcpParams } from './workspace-ref.js';

export interface RewriteRunInput {
  session: Session;
  targetTurnId: string;
  kind: ConversationRewriteKind;
  requestNonce: string;
  snapshot: UserInputSnapshot;
}

export interface RewriteAdmissionDeps {
  services: HarnessServices;
  origin: ConnectionRef;
  executeTurn(
    session: Session,
    ctx: RunContext,
    userInput: NonNullable<RunTurnInput['userInput']>,
  ): Promise<PromptResponse>;
}

/** Admit, publish, and execute one linear rewrite behind the ACP adapter. */
export async function admitConversationRewrite(
  deps: RewriteAdmissionDeps,
  input: RewriteRunInput,
): Promise<Record<string, unknown>> {
  const resolved = await resolveConversationRewriteInput(deps.services, input);
  let published = false;
  let resolvePublished!: (value: Record<string, unknown>) => void;
  let rejectPublished!: (error: unknown) => void;
  const publication = new Promise<Record<string, unknown>>((resolve, reject) => {
    resolvePublished = resolve;
    rejectPublished = reject;
  });

  const admitted = await deps.services.runs.admit({
    sessionId: input.session.meta.id,
    workspaceId: input.session.meta.workspace_id,
    kind: 'prompt',
    origin: deps.origin,
    requestNonce: input.requestNonce,
    admissionPayload: {
      user_text: resolved.modelText,
      display_text: resolved.snapshot.text,
      ...(resolved.snapshot.context !== undefined
        ? { display_context: resolved.snapshot.context }
        : {}),
    },
    execute: async (ctx) => {
      try {
        return await deps.executeTurn(input.session, ctx, {
          text: resolved.modelText,
          turn_id: ctx.turnId,
          displayText: resolved.snapshot.text,
          ...(resolved.snapshot.context !== undefined
            ? { displayContext: resolved.snapshot.context }
            : {}),
          request_nonce: input.requestNonce,
          inputSnapshot: resolved.snapshot,
          suppressTitleGeneration: true,
          persist: async (userMessage) => {
            const version = await commitConversationRewrite(input.session, {
              targetTurnId: input.targetTurnId,
              kind: input.kind,
              requestNonce: input.requestNonce,
              userMessage,
            });
            published = true;
            resolvePublished({
              conversation_version: version,
              run_id: ctx.runId,
              turn_id: ctx.turnId,
              kind: input.kind,
            });
            await ctx.io.sessionNotification?.(
              '_a5/session/rewrite_changed',
              {
                session_id: input.session.meta.id,
                workspace_id: input.session.meta.workspace_id,
                version,
                reason: input.kind,
              },
            );
            deps.services.scheduler.recordInteractiveActivity({
              workspaceId: input.session.meta.workspace_id,
              kind: 'user_message',
            });
            if (resolved.loadedSkill) {
              input.session.meta.loaded_skills = {
                ...(input.session.meta.loaded_skills ?? {}),
                [resolved.loadedSkill.name]: {
                  path: resolved.loadedSkill.path,
                  loaded_at_turn_id: ctx.turnId,
                },
              };
              await input.session.saveMeta();
            }
          },
        });
      } catch (error) {
        if (!published) rejectPublished(error);
        throw error;
      }
    },
  });
  if ('duplicate' in admitted && admitted.duplicate) {
    throw RequestError.invalidRequest(
      { reason: 'request_already_admitted', run_id: admitted.run_id },
      `request nonce was already admitted as ${admitted.run_id}`,
    );
  }
  void admitted.completion.then((completion) => {
    if (!published) {
      rejectPublished(
        new Error(`rewrite ended before publication (${completion.state})`),
      );
    }
  });
  return publication;
}

async function resolveConversationRewriteInput(
  services: HarnessServices,
  input: RewriteRunInput,
): Promise<{
  modelText: string;
  snapshot: UserInputSnapshot;
  loadedSkill?: { name: string; path: string };
}> {
  const visibleText = input.snapshot.text.trim();
  const parsedSkill = resolveRewriteSkillInvocation(
    input.snapshot,
    input.kind,
    visibleText,
  );
  const baseRequestText = input.snapshot.context === undefined
    ? (parsedSkill?.arguments ?? visibleText)
    : renderMessageContextPrompt(
        parsedSkill?.arguments ?? visibleText,
        input.snapshot.context,
      );
  const requestText = renderFileInputsPrompt(baseRequestText, input.snapshot.file_inputs ?? []);
  const frozenFileInputs = input.snapshot.file_inputs !== undefined
    ? { file_inputs: structuredClone(input.snapshot.file_inputs) } : {};
  if (!parsedSkill) {
    return {
      modelText: requestText,
      snapshot: {
        schema_version: 1,
        text: visibleText,
        ...frozenFileInputs,
        ...(input.snapshot.context !== undefined
          ? { context: structuredClone(input.snapshot.context) }
          : {}),
      },
    };
  }

  const skills = await collectSkillsForWorkspace(
    services,
    input.session.meta.workspace_id,
  );
  const loaded = await loadSkillByName({
    skillByName: new Map(skills.map((skill) => [skill.name, skill])),
    name: parsedSkill.name,
  });
  if (!loaded || loaded.content.length > MAX_SKILL_INJECTION_CHARS) {
    throw RequestError.invalidRequest(
      { reason: 'conversation_skill_unavailable', name: parsedSkill.name },
      `skill ${parsedSkill.name} is unavailable`,
    );
  }
  return {
    modelText: renderSkillInjectionMessage(
      {
        kind: 'skill_injection',
        name: loaded.manifest.name,
        path: loaded.manifest.path,
        content: loaded.content,
      },
      requestText,
    ),
    snapshot: {
      schema_version: 1,
      text: visibleText,
      ...frozenFileInputs,
      ...(input.snapshot.context !== undefined
        ? { context: structuredClone(input.snapshot.context) }
        : {}),
      skill: {
        name: loaded.manifest.name,
        arguments: parsedSkill.arguments,
      },
    },
    loadedSkill: {
      name: loaded.manifest.name,
      path: loaded.manifest.path,
    },
  };
}

export function resolveRewriteSkillInvocation(
  snapshot: UserInputSnapshot,
  kind: ConversationRewriteKind,
  visibleText: string,
): { name: string; arguments: string } | null {
  const original = snapshot.skill;
  if (!original) return null;
  if (kind === 'retry') return original;

  const edited = parseSkillInvocation(visibleText);
  if (!edited || edited.name !== original.name) {
    throw RequestError.invalidRequest(
      {
        reason: 'conversation_skill_name_changed',
        expected_name: original.name,
      },
      `edited skill message must keep skill ${original.name}`,
    );
  }
  return edited;
}

function parseSkillInvocation(
  text: string,
): { name: string; arguments: string } | null {
  const visible = text.trim();
  const match = /^\/skill\s+(\S+)(?:\s+([\s\S]*))?$/.exec(visible)
    ?? /^Skill:\s*(\S+)(?:\n([\s\S]*))?$/.exec(visible);
  return match
    ? { name: match[1]!, arguments: match[2] ?? '' }
    : null;
}

export async function handlePrepare(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const workspace = await workspaceFromAcpParams(services, params);
  const sessionId = requireString(params, 'session_id');
  const targetTurnId = requireString(params, 'target_turn_id');
  try {
    const session = await services.sessions.loadAny(workspace.id, sessionId);
    const draft = await prepareConversationRewrite(session, targetTurnId);
    return structuredClone(draft) as unknown as Record<string, unknown>;
  } catch (error) {
    throw rewriteRequestError(error, sessionId);
  }
}

export async function handleCommit(
  services: HarnessServices,
  params: Record<string, unknown>,
  admit: (input: RewriteRunInput) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const workspace = await workspaceFromAcpParams(services, params);
  const sessionId = requireString(params, 'session_id');
  const targetTurnId = requireString(params, 'target_turn_id');
  const requestNonce = requireString(params, 'request_nonce');
  const kind: ConversationRewriteKind = params['kind'] === 'retry' ? 'retry' : 'edit';
  try {
    const session = await services.sessions.loadAny(workspace.id, sessionId);
    const draft = await prepareConversationRewrite(session, targetTurnId);
    const editedText = params['text'];
    if (kind === 'edit' && typeof editedText !== 'string') {
      throw RequestError.invalidRequest(
        { reason: 'missing_edited_text' },
        'text is required for edit',
      );
    }
    const snapshot = kind === 'retry'
      ? draft.input
      : { ...draft.input, text: editedText as string };
    return await admit({
      session,
      targetTurnId,
      kind,
      requestNonce,
      snapshot,
    });
  } catch (error) {
    throw rewriteRequestError(error, sessionId);
  }
}

export async function handleUndo(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const workspace = await workspaceFromAcpParams(services, params);
  const sessionId = requireString(params, 'session_id');
  try {
    const version = await services.runs.runWhenSessionIdle(sessionId, async () => {
      const session = await services.sessions.loadAny(workspace.id, sessionId);
      if (session.meta.type !== 'interactive') {
        throw RequestError.invalidRequest(
          { reason: 'read_only_session', session_id: sessionId },
          'conversation undo is available only for interactive sessions',
        );
      }
      return session.undoConversationRewrite();
    });
    await services.runs.broadcastSessionMetadata(
      sessionId,
      '_a5/session/rewrite_changed',
      {
        session_id: sessionId,
        workspace_id: workspace.id,
        version,
        reason: 'undo',
      },
    );
    return { restored: true, conversation_version: version };
  } catch (error) {
    throw rewriteRequestError(error, sessionId);
  }
}

function rewriteRequestError(error: unknown, sessionId: string): unknown {
  if (error instanceof RunAdmissionError) {
    return RequestError.invalidRequest(
      { reason: 'conversation_busy', session_id: sessionId },
      'conversation is busy',
    );
  }
  if (error instanceof ConversationRewriteUnavailableError) {
    return RequestError.invalidRequest(
      { reason: 'conversation_undo_unavailable', session_id: sessionId },
      error.message,
    );
  }
  if (error instanceof ConversationRewriteError) {
    return RequestError.invalidRequest(
      { reason: error.code, session_id: sessionId },
      error.message,
    );
  }
  return error;
}
