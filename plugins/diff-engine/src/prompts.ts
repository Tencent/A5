// Centralized prompt strings for @a5/plugin-diff-engine.
//
// The autonomous-spawn prompts are the load-bearing ones — they're sent as
// `initial_messages` to focused agents. Keep wording here so we can tune
// behavior centrally.

import type {
  AciContextNode,
  AciNode,
  RunningSessionView,
} from '@a5/sdk';
import type { SteeringEventKind } from './judge.js';

export const PLUGIN_DESCRIPTION =
  'ACI context summary refresh and realtime steering router.';

const MAX_STEERING_FIELD_CHARS = 1_200;

// ───────────────────────── spawnAutonomous: refresh_summary ─────────────────

/**
 * Used when Diff Engine spawns an autonomous agent to write or refresh a
 * summary for an ACI context node. The agent receives the ACI node change,
 * not source-specific metadata or pre-read contents, and should inspect the
 * backing source with available tools before writing the summary.
  */
export interface SummaryRefreshPromptInput {
  eventKind: 'created' | 'changed';
  node: AciContextNode;
  before: Partial<AciNode>;
  after: Partial<AciNode>;
}

const ACI_SUMMARY_SYSTEM = [
  'You write compact Agentic Context Index summaries for context nodes from any ACI source.',
  'Return only the summary, with no heading, preamble, markdown fence, or patch command.',
  'Use 1-3 sentences, under 80 words.',
  'You are given ACI node change data, not source-specific file metadata or a pre-read content excerpt.',
  'Before writing the summary, you must first try to inspect the current backing source content with available tools or source skills.',
  'Do not invent details that are not present in the ACI node change or in tool results you inspect.',
  'Use the most relevant available inspection path, such as aci_context_get, read, or memory_read.',
  'If the backing source cannot be inspected, summarize only what is known and say that deeper inspection requires a source-specific tool or skill.',
].join(' ');

export function buildAutonomousSummaryPrompt(
  input: SummaryRefreshPromptInput,
): string {
  return [
    'Instructions:',
    ACI_SUMMARY_SYSTEM,
    '',
    'ACI context node change:',
    `event: ${input.eventKind}`,
    `id: ${input.node.id}`,
    `path: ${input.node.path}`,
    `source: ${input.node.source}`,
    `current_summary: ${compactPromptField(input.node.summary ?? '')}`,
    `summary_updated_at: ${input.node.summary_updated_at ?? ''}`,
    `created_at: ${input.node.created_at}`,
    `updated_at: ${input.node.updated_at}`,
    '',
    'Before snapshot:',
    compactPromptField(JSON.stringify(compactNode(input.before), null, 2)),
    '',
    'After snapshot:',
    compactPromptField(JSON.stringify(compactNode(input.after), null, 2)),
    '',
    'Write the summary for the current backing source. Diff Engine will persist your final text.',
  ].join('\n');
}

// ───────────────────────── spawnAutonomous: steering judge ─────────────────

export interface SteeringJudgePromptInput {
  workspaceId: string;
  eventKind: SteeringEventKind;
  node: AciContextNode;
  before: Partial<AciNode>;
  after: Partial<AciNode>;
  runningSessions: RunningSessionView[];
}

const STEERING_JUDGE_SYSTEM = [
  'You are A5 Diff Engine steering judge.',
  'A new ACI context node event (created, changed, or deleted) just happened. You are given the list of sessions currently RUNNING in this workspace and what each is working on.',
  'Decide whether this event is relevant enough to ANY running session to interrupt it with a steering message, and if so, which sessions.',
  'A session is relevant when the event likely affects what it is currently doing — e.g. it references the same entity, or the change touches an API / spec / RFC / config / dependency / behavior contract or a tracked resource its task depends on.',
  'Inspect the original backing source/entity content with available tools when the snapshots are not enough to judge relevance.',
  'Steer only running sessions that are genuinely affected. Do not steer sessions the change does not concern. Do not push for timestamp-only updates, routine metadata churn, or events with too little evidence.',
  'Return only JSON with keys: push_steering boolean, target_session_ids string[], reason string, message string.',
  'target_session_ids must be a subset of the given running session ids.',
  'If push_steering is false, message must be an empty string and target_session_ids must be [].',
  'If push_steering is true, target_session_ids must be non-empty and message must state what changed and what conclusion or implication follows for those sessions.',
].join(' ');

export function buildAutonomousJudgePrompt(input: SteeringJudgePromptInput): string {
  return [
    'Instructions:',
    STEERING_JUDGE_SYSTEM,
    '',
    buildJudgePrompt(input),
  ].join('\n');
}

function buildJudgePrompt(input: SteeringJudgePromptInput): string {
  return [
    'ACI context node event:',
    `event: ${input.eventKind}`,
    `id: ${input.node.id}`,
    `path: ${input.node.path}`,
    `source: ${input.node.source}`,
    `summary: ${compactPromptField(input.node.summary ?? '')}`,
    `updated_at: ${input.node.updated_at}`,
    '',
    'Running sessions (steer only the relevant ones, by session id):',
    renderRunningSessions(input.runningSessions),
    '',
    'Before snapshot:',
    compactPromptField(JSON.stringify(compactNode(input.before), null, 2)),
    '',
    'Event node snapshot:',
    compactPromptField(JSON.stringify(compactNode(input.node), null, 2)),
    '',
    'Pick the running sessions this event is relevant to. If you push steering, write a concise message for the agents in those sessions stating both the observed change and the conclusion or implication.',
  ].join('\n');
}

function renderRunningSessions(sessions: RunningSessionView[]): string {
  if (sessions.length === 0) return '  (none running)';
  return sessions
    .map((s) => {
      const title = s.title ? compactPromptField(s.title) : '(no title)';
      const refs =
        s.mentioned_node_ids && s.mentioned_node_ids.length > 0
          ? ` referencing: ${s.mentioned_node_ids.slice(0, 20).join(', ')}`
          : '';
      return `  - ${s.session_id} [${s.type}] ${title}${refs}`;
    })
    .join('\n');
}

function compactNode(node: Partial<AciNode>): Record<string, unknown> {
  const n = node as Partial<AciContextNode>;
  return {
    id: n.id,
    path: n.path,
    source: n.source,
    summary: n.summary,
    summary_updated_at: n.summary_updated_at,
    tombstoned_at: n.tombstoned_at,
    updated_at: n.updated_at,
  };
}

function compactPromptField(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= MAX_STEERING_FIELD_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_STEERING_FIELD_CHARS).trimEnd()}...`;
}
