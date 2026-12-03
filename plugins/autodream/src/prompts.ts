import { memoryUnderstandingBudget, memoryOverviewStatus } from '@a5/sdk/runtime';
// Centralized prompt strings for @a5/plugin-autodream.
import type { PreparedSemanticBuild, SemanticBuildIssue } from '@a5/sdk';
import {
  formatLocalDateTime,
  localDateKey,
  resolveUserTimeZone,
} from '@a5/sdk';
import type { AutodreamStageRun } from './run-context.js';

function efficientRunContract(run?: AutodreamStageRun): string {
  return `Execution contract\n` +
    `- Efficiency comes first: finish all necessary work in this pass as quickly as possible.\n` +
    `- Batch independent reads and independent safe writes; use parallel analysis when useful. Preserve ordering for dependent mutations.\n` +
    `- Avoid repeated reads, model round trips, unrelated investigations, and cosmetic churn. No-op is success.\n` +
    `- Trust successful ordinary edit/move results. Before destructive merges or deletions, verify once that the surviving copy preserves the information.\n` +
    `- When necessary changes and critical checks are complete, return immediately. Do not repeat verification or start one more final audit.\n` +
    `- Tool-call and model-round counts are not fixed quotas. Do not split necessary work merely to meet a count.\n` +
    (run ? `- Stage ${run.stage} started at ${run.started_at}; hard deadline ${run.deadline_at}. This is an emergency limit, not a target duration. Core stops execution at the deadline.\n` : '') +
    `\n`;
}

export type SemanticBuildContinuation =
  | { kind: 'initial' }
  | { kind: 'validation'; issues: SemanticBuildIssue[] }
  | { kind: 'conflict' };

export const SEMANTIC_DB_TOOL_DESCRIPTION =
  'Query or modify the isolated semantic build candidate SQLite database. ' +
  'The production ACI is never writable through this tool. Submit one SQL statement per call.';
export const SEMANTIC_DB_SQL_DESCRIPTION =
  'One SQLite statement to run against the candidate database.';
export const SEMANTIC_DB_INACTIVE_MESSAGE =
  'semantic_db is available only during an active semantic build';
export function semanticDbFailureMessage(): string {
  return 'semantic_db could not execute that statement; inspect the candidate schema or try a safer statement';
}

export function semanticBuildPrompt(
  build: PreparedSemanticBuild,
  continuation: SemanticBuildContinuation,
  run?: AutodreamStageRun,
): string {
  const stats = build.statistics;
  const task = continuation.kind === 'validation'
    ? `The deterministic validator rejected the candidate. Fix every issue in the candidate database and finish again:\n${JSON.stringify(continuation.issues, null, 2)}`
    : continuation.kind === 'conflict'
      ? 'Production semantic data changed during the build. Resolve a three-way merge using read-only base.semantic_node/base.semantic_children/base.semantic_related_context, read-only current.* equivalents, and writable main.* candidate tables. Preserve current user/CLI edits unless they violate a hard invariant.'
      : 'Build the semantic forest now. Work quickly and use bulk SQL or sub-agents whenever useful. Decide your own strategy, node count, depth, branching, and whether to preserve, reshape, or replace the existing forest.';
  return `You are the single main Agent responsible for A5's semantic tree build generation ${build.generation_id}.

${task}

${efficientRunContract(run)}

UTC now=${new Date().toISOString()}.
The isolated candidate is a complete SQLite snapshot. It is the only writable artifact and is accessed through semantic_db({sql}). The production ACI and workspace are not writable. You may read workspace-relative source files and Memory when summaries are ambiguous, and you may delegate independent analysis to sub-agents. Existing semantic data is already in the candidate.

Snapshot: reason=${build.reason}, contexts=${stats.context_count}, semantic_nodes=${stats.semantic_node_count}, roots=${stats.root_count}, classified=${stats.classified_context_count}, unclassified=${stats.unclassified_context_count}.
Canonical writable tables:
- semantic_node(id, name, summary, last_built_at, last_seen_seq)
- semantic_children(parent_id, child_id)
- semantic_related_context(semantic_id, context_id, relation_kind, dangling)
- context_node(id, path, source, summary, tombstoned_at, created_at, updated_at) is snapshot evidence; do not treat edits to it as publication output.

Hard requirements checked after you finish:
- semantic nodes form a strict forest: every child has at most one parent and there are no cycles;
- every live snapshot Context has exactly one primary semantic relation;
- each Context has at most two distinct secondary relations, never duplicating its primary;
- all semantic and Context references are valid;
- node names and summaries are non-empty and useful for human browsing.

There is no fixed node count, depth, width, batch, cursor, or required algorithm. Prefer stable existing node identities when quality is already good, but make any change needed for a high-quality tree. The database is the only result; do not emit a JSON plan. When the candidate is complete, end your response so the host can validate it.`;
}

/** User-local calendar for memory content (W/U). Gate baselines stay UTC in plugin code. */
export function promptMemoryClockBlock(): string {
  const timeZone = resolveUserTimeZone();
  const today = localDateKey(timeZone);
  const nowLocal = formatLocalDateTime(timeZone);
  const nowUtc = new Date().toISOString();
  return (
    `Reference clock (user local): timezone=${timeZone}, today=${today}, now=${nowLocal}\n` +
    `When normalizing or adding dates in memory text, use YYYY-MM-DD from "today" (local) unless the source clearly states another day.\n` +
    `Nightly gather/gate timestamps use UTC (e.g. now_utc=${nowUtc}); do not infer basetimes from local midnight.\n\n`
  );
}
export const PLUGIN_DESCRIPTION =
  'Nightly maintenance of memory, ACI semantic, mentioned[] trim, and soft-delete cleanup.';

/** Where conversations and workspace files live for this spawn (bash cwd = workspace root). */
export function promptWorkspaceContextBlock(workspaceRoot: string): string {
  return (
    `Workspace context (read-only; bash cwd is workspace root):\n` +
    `  Workspace root: ${workspaceRoot}\n` +
    `  Interactive sessions: ${workspaceRoot}/.a5/sessions/interactive/\n` +
    `  Conversation JSONL:   <session_dir>/conversation.v*.jsonl (see session.json for current version)\n` +
    `  Workspace files:      paths relative to workspace root (or read(path=...) from root)\n\n` +
    `To search recent user/assistant text in interactive chats (prefer interactive/ over autonomous/):\n` +
    `  In the example below, replace keyword with the concrete content you want to find.\n` +
    `  bash(command="grep -r 'keyword' .a5/sessions/interactive/ --include='conversation.v*.jsonl' | tail -30")\n` +
    `  bash(command="grep -h '\\"role\\":\\"user\\"' .a5/sessions/interactive/*/conversation.v*.jsonl | tail -20")\n` +
    `To read a workspace file:\n` +
    `  read(path="src/example.ts")\n\n`
  );
}
// ── Shared memory contract block (matches plugin-memory) ────────
//
// there are two altitudes of memory and autodream must respect
// both (see plugins/memory/src/prompts.ts):
//   - `MEMORY.md` (one per scope) is the model's holistic, free-form
//     understanding of that scope — NOT an index. It is loaded into every
//     session's system prompt. Refine it; never turn it back into pointer lines.
//   - Atomic memory files (everything else under the memory dir) each carry
//     frontmatter:
//       ---
//       name:...
//       description:...     ← one line, used by prefetch ranking + Recent memory
//       ---
//
// Both W and U embed this block so the LLM gets the same hard rules.

function memoryContractBlock(scope: 'workspace' | 'user'): string {
  return (
    `MEMORY.md (holistic understanding — one per scope):\n` +
    `  - It is your free-form, high-level understanding of the scope, loaded into every session's\n` +
    `    system prompt. It is NOT an index of the atomic files — never rewrite it into pointer lines.\n` +
    `  - Hard overview limit: ${memoryUnderstandingBudget()} estimated tokens. Aim at most ${memoryOverviewStatus('').target} tokens; writes over the hard limit are rejected. Read the overview before replacing it.\n` +
    `  - Keep it compact and organized by topic. Retain only information that is stable and verified\n` +
    `    AND broadly useful across different tasks: long-term understanding, not temporary priorities.\n` +
    `    Prefer knowledge needed before a specific task can trigger atomic-memory retrieval, or a\n` +
    `    short synthesis repeatedly useful across distinct sessions or tasks.\n` +
    `  - Daily observations, dated market watchpoints, predictions, and short-term task details belong\n` +
    `    in atomic memories for on-demand retrieval, even when several current tasks use them.\n` +
    `  - If long-term understanding has not changed, do not rewrite MEMORY.md. Prefer memory_edit\n` +
    `    for local changes; memory_write is reserved for a necessary full replacement.\n` +
    `  - Move details out of MEMORY.md when they concern one task, project, or narrow domain; are long\n` +
    `    examples, historical process, implementation records, or low-frequency facts; can already be\n` +
    `    recalled reliably through an atomic memory's description plus prefetch/read; or duplicate an\n` +
    `    atomic memory's detailed body. Do not keep the same detailed text at both altitudes long-term.\n` +
    `  - Lack of recent mention is weak evidence only. Never remove a durable fact for that reason alone.\n` +
    `  - Safe compaction order (never reverse it):\n` +
    `      1) use memory_search / memory_list to find an existing atomic memory for the detail;\n` +
    `      2) use memory_edit to merge a localized change into it, or memory_write to create or fully replace it;\n` +
    `      3) memory_read the destination and verify the detail was preserved in the correct scope;\n` +
    `      4) only then remove the detailed copy from the next full MEMORY.md text.\n` +
    `  - Never delete or move MEMORY.md. Preserve a short scope-wide synthesis when useful; do not reduce\n` +
    `    it to file paths. Keep workspace facts in workspace scope and user-wide facts in user scope.\n` +
    `  - ALL changes to MEMORY.md MUST go through memory_edit or memory_write (path="MEMORY.md"). Do NOT use bash\n` +
    `    redirection / tee / sed / cat to create or modify it — those bash forms are not in the\n` +
    `    spawn permission whitelist and will be denied. Pattern:\n` +
    `      1) memory_read(scope="${scope}", path="MEMORY.md") to get the current text (skip on first-ever run when the\n` +
    `         file does not yet exist),\n` +
    `      2) use memory_edit for a localized exact replacement, or compose the new full document,\n` +
    `      3) use memory_write(scope="${scope}", path="MEMORY.md", content=<full text>) only for a full replacement.\n` +
    `\n` +
    `Atomic memory files (everything else under the memory dir) use this frontmatter:\n` +
    `  ---\n` +
    `  name: <short title>\n` +
    `  description: <one-line relevance hint, used by prefetch ranking and the Recent memory list>\n` +
    `  ---\n` +
    `  <markdown body>\n\n`
  );
}

function memoryCompactionReviewBlock(manualReview: boolean): string {
  const mode = manualReview
    ? (
        `  - Manual review: read the full MEMORY.md and memory tree listing once. Identify concrete\n` +
        `    duplication, conflicts, poor grouping, or excessive detail, then open only related files.\n` +
        `    Apply the content contract across the document; this does not require auditing every\n` +
        `    atomic file or recursively following unchanged links. Preserve details before removal.\n`
      )
    : (
        `  - Automatic review: apply the content contract only to MEMORY.md topics affected by this\n` +
        `    run's memory diff or promotion work; leave unrelated sections alone.\n`
      );
  return (
    `MEMORY.md review mode:\n` +
    mode +
    `  - Do not scan the raw session tree solely to infer usage or deletion candidates. Read session\n` +
    `    or workspace files only to resolve a concrete contradiction or uncertainty about a current\n` +
    `    change. Do not check an old report merely because an unchanged memory links to it.\n\n`
  );
}

/**
 * Format a list of `git -C <abs>...` examples for one memory dir at a known
 * baseline. The agent invokes them via the bash tool (read-only).
 */
function gitInspectBlock(memDirAbs: string, baseline: string): string {
  return (
    `  bash(command="git -C ${memDirAbs} status --porcelain")\n` +
    `  bash(command="git -C ${memDirAbs} log ${baseline}..HEAD --name-only --pretty=format:'%h %s'")\n` +
    `  bash(command="git -C ${memDirAbs} diff ${baseline}..HEAD")\n` +
    `  bash(command="git -C ${memDirAbs} diff")                            # uncommitted edits in workdir\n` +
    `  bash(command="git -C ${memDirAbs} show <sha>")\n`
  );
}


// ── Shared unresolved-memory conflict contract ──────────────────────────
//
// A conflict is different from ordinary duplication:
// - duplicate memories can be merged into a surviving canonical file;
// - genuinely incompatible memories must be replaced by a NEW unresolved
//   conflict file, then clarified with the user when the topic is actually used.

function memoryConflictContractBlock(): string {
  return (
    `Unresolved memory conflicts:\n` +
    `  - Treat as a genuine conflict only when claims cannot all be true for the same subject,\n` +
    `    attribute, time, scope, and conditions. Different dates / scopes / workspaces /\n` +
    `    defaults vs exceptions are NOT conflicts — keep them as scoped or dated facts.\n` +
    `  - Never guess which side is right; recency alone does not resolve a conflict unless the\n` +
    `    user explicitly said the newer claim replaces the older one.\n` +
    `  - For a real conflict, write a NEW body file that keeps the shared/compatible facts and\n` +
    `    lists every incompatible variant separately with any known date/scope/context. Use the\n` +
    `    standard frontmatter; mark the unresolved state in name + description, e.g.\n` +
    `      name: <topic> — confirmation required\n` +
    `      description: [UNRESOLVED CONFLICT] ask the user when this topic is needed.\n` +
    `  - If your MEMORY.md understanding referred to the now-superseded memories, update it to\n` +
    `    reflect the unresolved state instead.\n` +
    `  - Safe order: write the new conflict file → read it back to verify → only then memory_delete\n` +
    `    the replaced files. Never leave two active conflict files for the same topic, and never copy\n` +
    `    absolute paths or workspace ids into the body.\n\n`
  );
}

// ── Shared folder-organization contract ─────────────────────────────────
//
// Folder organization is deliberately conservative. The memory tree is a
// retrieval aid, not a taxonomy-completeness exercise: related memories may
// form a folder, while isolated memories are valid at the root/current parent.

function memoryFolderOrganizationBlock(manualReview: boolean): string {
  const reviewMode = manualReview
    ? (
        `Manual Dream memory organization requested.\n` +
        `  - Inspect the current memory tree even when the git diff is empty.\n` +
        `    Use memory_list to inspect the full existing tree. Read only the files needed to judge\n` +
        `    obvious relatedness or whether a singleton folder adds durable scope. Apply only clearly\n` +
        `    useful moves; an empty-diff no-op is valid when the current organization already works.\n`
      )
    : (
        `  - Use memory_list to understand the current tree, then consider only changed/new memories\n` +
        `    and clearly related nearby candidates. Do not redesign the whole tree for aesthetics.\n`
      );
  return (
    `Folder organization (necessary grouping only):\n` +
    reviewMode +
    `  - Create or keep a folder only for a stable, coherent topic with multiple related atomic\n` +
    `    memories (normally at least two). An ungrouped memory at the root/current parent is a\n` +
    `    valid final state; never force every memory into a category.\n` +
    `  - Reduce meaningless singleton leaf folders when their name adds no durable scope: move\n` +
    `    the lone file to its parent/root or into an already-natural related group. Do not invent\n` +
    `    vague catch-all folders merely to eliminate a singleton.\n` +
    `  - Prefer a shallow tree. Add another nesting level only when several durable subtopics make\n` +
    `    navigation materially clearer. Avoid repeated path churn when the current location works.\n` +
    `  - For a path-only change, use memory_move; do not memory_write + memory_delete unchanged\n` +
    `    content. Moving organizes files but does not merge their atomic contents. Never move\n` +
    `    MEMORY.md. If no move is clearly useful, make no folder changes.\n\n`
  );
}

// ── W — per-workspace memory consolidate (single pass, git-driven) ─────

export function workspaceMemoryPrompt(
  memDirAbs: string,
  baseline: string,
  workspaceRoot: string,
  manualReview = false,
  run?: AutodreamStageRun,
): string {
  const inspectInstruction = manualReview
    ? (
        `     This is a manual Dream run; do not stop at an empty diff. Perform the conservative\n` +
        `     memory-tree organization described above.\n`
      )
    : `     (workdir status + ${baseline}..HEAD diff). Focus on the changed atomic memory files.\n`;
  return (
    `You are A5's nightly workspace-memory consolidate agent.\n` +
    efficientRunContract(run) +
    promptMemoryClockBlock() +
    promptWorkspaceContextBlock(workspaceRoot) +
    `Memory store\n` +
    `  scope: workspace\n` +
    `  memory_dir (absolute): ${memDirAbs}\n` +
    `  understanding_file: MEMORY.md\n` +
    `  git baseline (last autodream commit): ${baseline}\n\n` +
    `Tools you may use\n` +
    `  - memory_list / memory_search / memory_read / memory_edit / memory_write / memory_move / memory_delete (scope="workspace")\n` +
    `  - bash: read-only git inside ${memDirAbs}:\n` +
    gitInspectBlock(memDirAbs, baseline) +
    `  - bash: grep within ${memDirAbs} or under the workspace root; tail only to bound grep matches\n` +
    `  - read(*) on session/workspace files (for cross-checking facts)\n\n` +
    memoryContractBlock('workspace') +
    memoryCompactionReviewBlock(manualReview) +
    memoryConflictContractBlock() +
    memoryFolderOrganizationBlock(manualReview) +
    `Procedure\n` +
    `  1. Inspect what changed since baseline using the git commands above\n` +
    inspectInstruction +
    `  2. For each affected atomic memory file:\n` +
    `       - memory_read it\n` +
    `       - if its content/topic/description shifted, update it (frontmatter: name/description + body)\n` +
    `       - if it duplicates or conflicts with another file, follow the contracts above\n` +
    `         (merge duplicates into a survivor; replace genuine conflicts with one unresolved file).\n` +
    `  3. Review the affected topics in the tree and use memory_move for only the clearly useful\n` +
    `     grouping or singleton-folder cleanup described above. Related files may move together;\n` +
    `     unrelated or ambiguous files should remain ungrouped.\n` +
    `  4. Only if long-term understanding changed, refine the relevant MEMORY.md sections via\n` +
    `     memory_edit(scope="workspace", path="MEMORY.md", ...). Use memory_write for a necessary\n` +
    `     full replacement. Read it first (skip if it does not exist yet); never use bash\n` +
    `     redirection / sed / tee. It is free-form prose, not a list of pointers to the files above.\n` +
    `  5. Do NOT generate a changelog or any auxiliary index file.\n` +
    `  6. Do NOT run git commit / branch / reset / checkout — the coordinator commits.\n` +
    `  7. Return when this pass's necessary changes and critical preservation checks are complete.\n`
  );
}

// ── U — user memory consolidate + cross-workspace promotion ────────────

export interface UserStageWorkspaceDiff {
  /** Workspace id (purely informational). */
  workspace_id: string;
  /** Absolute path to that workspace's memory dir. */
  mem_dir_abs: string;
  /** Baseline before this cycle's W. May be null if W just initialized the repo. */
  old_sha: string | null;
  /** New baseline after this cycle's W. */
  new_sha: string;
}

export function userMemoryPrompt(
  userMemDirAbs: string,
  userBaseline: string,
  workspaceDiffs: readonly UserStageWorkspaceDiff[],
  workspaceRoot: string,
  manualReview = false,
  run?: AutodreamStageRun,
  workspaceReady = true,
  userChanges?: readonly string[],
): string {
  if (!workspaceReady) return (
    `You are A5's nightly user-memory consolidate agent.\n` +
    efficientRunContract(run) + promptMemoryClockBlock() +
    `Workspace memory did not complete successfully. Task A (workspace promotion and repair) is skipped.\n` +
    `Do not read, modify, or accept that workspace's incomplete memory. Complete independent user-memory maintenance only.\n` +
    `User memory store: ${userMemDirAbs}\nGit baseline: ${userBaseline}\n` +
    `Tools: memory_list / memory_search / memory_read / memory_edit / memory_write / memory_move / memory_delete, all with scope="user".\n` +
    `The coordinator inspected Git. Changed user-memory paths (including untracked files):\n${JSON.stringify(userChanges ?? [])}\n` +
    `Shell and general file reads are unavailable. Read these paths with memory_read(scope="user").\n` +
    memoryContractBlock('user') + memoryCompactionReviewBlock(manualReview) + memoryConflictContractBlock() +
    memoryFolderOrganizationBlock(manualReview) +
    `Inspect user-memory changes since the baseline, then maintain changed topics and directly related files.\n` +
    `If evidence unavailable in user memory is needed, preserve the unresolved fact rather than consulting the failed workspace.\n` +
    `Do not run git commit / branch / reset / checkout. The coordinator commits only user memory.\n` +
    `Return when necessary maintenance and critical preservation checks are complete; no-op is success.\n`
  );
  const wsBlock = workspaceDiffs.length === 0
    ? `  (no workspaces produced new memory commits this cycle)\n`
    : workspaceDiffs
        .map((w) => {
          const range = w.old_sha ? `${w.old_sha}..${w.new_sha}` : `${w.new_sha} (initial)`;
          return (
            `  [${w.workspace_id}]\n` +
            `    memDir: ${w.mem_dir_abs}\n` +
            `    diff:   ${range}\n` +
            `    inspect via:\n` +
            `      bash(command="git -C ${w.mem_dir_abs} log ${range} --stat")\n` +
            `      bash(command="git -C ${w.mem_dir_abs} diff ${range}")\n` +
            `      memory_read(scope="workspace", path="<rel.md>")\n` +
            `      memory_edit/memory_write/memory_move/memory_delete(scope="workspace", ...)  # allowed when needed\n`
          );
        })
        .join('\n');

  return (
    `You are A5's nightly user-memory consolidate agent.\n` +
    efficientRunContract(run) +
    promptMemoryClockBlock() +
    promptWorkspaceContextBlock(workspaceRoot) +
    `Your job is TWO things in ONE pass:\n` +
    `  A) Promote workspace-level findings into user memory (cross-workspace).\n` +
    `  B) Maintain user memory itself.\n\n` +
    `User memory store\n` +
    `  scope: user\n` +
    `  memory_dir (absolute): ${userMemDirAbs}\n` +
    `  understanding_file: MEMORY.md\n` +
    `  git baseline (last autodream U commit): ${userBaseline}\n\n` +
    `Workspace memory diffs to inspect and maintain when needed:\n` +
    wsBlock + `\n` +
    `Tools you may use\n` +
    `  - memory_list / memory_search / memory_read / memory_edit / memory_write / memory_move / memory_delete\n` +
    `    with scope="user" or scope="workspace". Both scopes may be mutated; choose the scope deliberately.\n` +
    `  - bash: read-only git in any of the memDirs above and in ${userMemDirAbs}:\n` +
    `      git -C <memDir> status / log / diff / show\n` +
    `  - bash: grep within those memDirs and under the workspace root; tail only to bound grep matches\n` +
    `  - read(*) on session/workspace files\n\n` +
    memoryContractBlock('user') +
    memoryCompactionReviewBlock(manualReview) +
    memoryConflictContractBlock() +
    memoryFolderOrganizationBlock(manualReview) +
    `Rules — Cross-workspace promotion (Task A)\n` +
    `  - Look for facts/preferences/constraints that recur across workspaces or are clearly\n` +
    `    user-personal rather than workspace-specific. Examples: preferred language/framework,\n` +
    `    formatting habits, persona/role instructions, long-term negative constraints.\n` +
    `  - Promote them into user memory as atomic files. Skip purely workspace-specific items.\n` +
    `  - Use your judgment: a long-term personal preference may be promoted from one workspace.\n` +
    `    Multiple workspaces or an explicit user declaration are not prerequisites. Distinguish a\n` +
    `    personal preference from a local project choice; do not generalize the latter.\n` +
    `  - Do NOT copy workspace ids, codenames, or absolute paths into the body. The description\n` +
    `    line may briefly note "observed across multiple workspaces" — keep it ≤150 chars.\n` +
    `  - You may correct, consolidate, move, or delete workspace memory when Task A exposes a\n` +
    `    directly related issue; do not investigate unrelated workspace topics. Keep workspace-specific facts in workspace scope and user-general facts in\n` +
    `    user scope; promotion does not require deleting the workspace source.\n\n` +
    `Rules — User-memory maintenance (Task B)\n` +
    `  - This spawn is anchored in the current workspace only. Missing evidence here does not mean a\n` +
    `    user fact is unused across all workspaces and is never, by itself, a reason to remove it.\n` +
    `  - Use 'git -C ${userMemDirAbs} status / diff ${userBaseline}..HEAD' to see what changed\n` +
    `    in user memory since the last U.\n` +
    (manualReview
      ? `  - This is a manual Dream run: an empty user-memory diff does not end Task B;\n` +
        `    inspect the current tree and apply only clearly useful organization changes.\n`
      : '') +
    `  - Update / consolidate / dedupe body files; keep frontmatter accurate.\n` +
    `  - Apply the folder-organization contract to either scope you actually maintain, without\n` +
    `    reorganizing unrelated workspace files. Memories without a natural group stay ungrouped.\n` +
    `  - When one user-memory body file is fully redundant, obsolete, or conflicts with a\n` +
    `    corrected survivor, memory_delete(scope="user", path=...) the obsolete file.\n` +
    `  - Apply the MEMORY.md content contract and review mode while reflecting the files you\n` +
    `    (and the user) changed in tasks A + B. It is free-form prose, not a pointer index.\n\n` +
    `Procedure\n` +
    `  1. For each workspace listed above, read its diff via git; identify candidates for promotion.\n` +
    `  2. memory_read existing user memory files that may already cover those topics — prefer\n` +
    `     updating an existing entry over creating a new one.\n` +
    `  3. Apply Task A changes via memory_edit or memory_write(scope="user", ...).\n` +
    `  4. Inspect the user-memory git diff (Task B); apply consolidation writes.\n` +
    `  5. Use memory_move with the appropriate user/workspace scope for only the necessary\n` +
    `     grouping or singleton-folder cleanup described above.\n` +
    `  6. Delete obsolete duplicate/conflicting user-memory body files only after their correct\n` +
    `     facts have been preserved in a survivor, and never delete MEMORY.md.\n` +
    `  7. Only if long-term understanding changed, refine MEMORY.md (user scope) with memory_edit.\n` +
    `     Read it first with memory_read(scope="user", path="MEMORY.md") (skip if absent).\n` +
    `     Use memory_write only for a necessary full replacement. Never use bash redirection / sed / tee.\n` +
    `  8. Do NOT run git commit / branch / reset / checkout — the coordinator commits both stores.\n` +
    `  9. Do NOT create any changelog or auxiliary index file. Return after necessary changes and critical checks.\n`
  );
}
