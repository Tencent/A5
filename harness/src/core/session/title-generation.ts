import type { LLMMessage } from '@a5/sdk';
import type { AutonomousExecutionHandle } from '@a5/sdk/runtime';
import type { HarnessServices } from '../services.js';
import type { SpawnAutonomousInput } from '../autonomous/runner.js';
import { SessionRetiredError, type Session } from './persister.js';
import {
  firstMessageFallbackTitle,
  normalizeGeneratedTitle,
} from './title.js';
import {
  SESSION_TITLE_SYSTEM_PROMPT,
  renderSessionTitleRequest,
} from '../../prompts.js';

export const SESSION_TITLE_SPAWNER = '__harness_session_title__';

type SpawnAutonomous = (
  services: HarnessServices,
  input: SpawnAutonomousInput,
) => Promise<AutonomousExecutionHandle>;

export interface GenerateSessionTitleInput {
  session: Session;
  services: HarnessServices;
  firstUserMessage: string;
  spawnAutonomous: SpawnAutonomous;
}

export function shouldGenerateSessionTitle(
  meta: Pick<Session['meta'], 'type' | 'title_generation_pending'>,
): boolean {
  return meta.type === 'interactive' && meta.title_generation_pending === true;
}

/** Generate and persist a first-message title without blocking the foreground turn. */
export async function generateSessionTitle({
  session,
  services,
  firstUserMessage,
  spawnAutonomous,
}: GenerateSessionTitleInput): Promise<string | null> {
  const task = renderSessionTitleRequest(firstUserMessage);
  const initialMessages: LLMMessage[] = [
    { role: 'user', content: [{ type: 'text', text: task }] },
  ];
  let result: Awaited<ReturnType<AutonomousExecutionHandle['wait']>>;
  try {
    const handle = await spawnAutonomous(services, {
      spawnerPlugin: SESSION_TITLE_SPAWNER,
      workspaceId: session.meta.workspace_id,
      initialMessages,
      permissions: [],
      reason: 'session-title-generation',
      systemPrompt: SESSION_TITLE_SYSTEM_PROMPT,
    });
    result = await handle.wait();
  } catch (err) {
    const fallback = firstMessageFallbackTitle(firstUserMessage);
    if (fallback && !session.meta.title) {
      session.meta.title = fallback;
      try {
        await session.saveMeta();
      } catch (saveErr) {
        // Archiving the foreground session while this detached task was queued
        // is a normal lifecycle outcome, not a title-generation failure.
        if (saveErr instanceof SessionRetiredError) return null;
        throw saveErr;
      }
    }
    throw err;
  }
  const title = result.final_text
    ? normalizeGeneratedTitle(result.final_text, firstUserMessage)
    : null;
  const resolvedTitle = title ?? firstMessageFallbackTitle(firstUserMessage);
  // A concurrent/manual writer always wins over this best-effort background
  // result. In particular, never replace an already generated title.
  if (!resolvedTitle || session.meta.title) return null;
  session.meta.title = resolvedTitle;
  try {
    await session.saveMeta();
  } catch (err) {
    if (err instanceof SessionRetiredError) return null;
    throw err;
  }
  return resolvedTitle;
}
