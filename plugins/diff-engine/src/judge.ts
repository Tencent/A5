import type {
  AciContextNode,
  AciNode,
  LLMMessage,
  RunningSessionView,
} from '@a5/sdk';
import { spawnAutonomous } from '@a5/sdk/runtime';
import { buildAutonomousJudgePrompt } from './prompts.js';
import { DIFF_ENGINE_AUTONOMOUS_PERMISSIONS } from './permissions.js';

const MAX_MESSAGE_CHARS = 800;

export type SteeringEventKind = 'created' | 'changed' | 'deleted';

export interface SteeringJudgeInput {
  workspaceId: string;
  eventKind: SteeringEventKind;
  node: AciContextNode;
  before: Partial<AciNode>;
  after: Partial<AciNode>;
  runningSessions: RunningSessionView[];
}

export interface SteeringJudgeDecision {
  pushSteering: boolean;
  targetSessionIds: string[];
  reason: string;
  message: string;
}

export async function judgeSteeringForAciEvent(
  input: SteeringJudgeInput,
): Promise<SteeringJudgeDecision> {
  const messages: LLMMessage[] = [
    {
      role: 'user',
      content: [{ type: 'text', text: buildAutonomousJudgePrompt(input) }],
    },
  ];

  const handle = await spawnAutonomous({
    workspace_id: input.workspaceId,
    initial_messages: messages,
    permissions: DIFF_ENGINE_AUTONOMOUS_PERMISSIONS,
    reason: 'diff-engine.steering_judge',
  });
  const result = await handle.wait();

  return parseJudgeResponse(result.final_text ?? '');
}

function parseJudgeResponse(text: string): SteeringJudgeDecision {
  const parsed = parseJsonObject(text) as {
    push_steering?: unknown;
    target_session_ids?: unknown;
    reason?: unknown;
    message?: unknown;
  };
  if (typeof parsed.push_steering !== 'boolean') {
    throw new Error('judge response missing boolean push_steering');
  }
  const reason =
    typeof parsed.reason === 'string' ? compact(parsed.reason, 400) : '';
  const message =
    typeof parsed.message === 'string'
      ? compact(parsed.message, MAX_MESSAGE_CHARS).trim()
      : '';
  const targetSessionIds = Array.isArray(parsed.target_session_ids)
    ? parsed.target_session_ids.filter(
        (s): s is string => typeof s === 'string' && s.trim() !== '',
      )
    : [];
  // Fallback: push only when the judge wants to, has a message,
  // AND named at least one target session. Empty target → no push.
  const push =
    parsed.push_steering && message.length > 0 && targetSessionIds.length > 0;
  return {
    pushSteering: push,
    targetSessionIds: push ? targetSessionIds : [],
    reason,
    message: push ? message : '',
  };
}

function parseJsonObject(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error('judge response did not contain JSON');
  }
}

function compact(value: string, max: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max).trimEnd()}...`;
}
