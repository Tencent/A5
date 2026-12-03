// Builtin tool context — superset of the public `ToolCallContext`.
//
// Plugin tools receive the plain `ToolCallContext` exported from `@a5/sdk`.
// Builtin tools run inside the harness process and need access to the live
// `Session` (for tool-result archive) plus a few extra hooks. We materialize
// this as a separate type so plugin authors never see the harness internals.

import type { ToolCallContext, ToolDefinition, ToolResult } from '@a5/sdk';
import type { Session } from '../../core/session/index.js';
import type { A5Config } from '../../core/daemon/config.js';
import type { AciStore } from '../../aci/store.js';
import type {
  SpawnAutonomousInput,
} from '../../core/autonomous/runner.js';
import type { AutonomousExecutionHandle } from '@a5/sdk/runtime';
import type { SyntheticInjection } from '../skill-loader.js';
import type { RuntimeIO } from '../runtime-io.js';
import type {
  ScheduledTaskCommandInput,
  ScheduledTaskCommandResult,
} from '../../core/scheduler/index.js';
import type {
  ApprovedSubagentSpawnPlan,
  SubAgentService,
} from '../../core/subagent/index.js';
import type { AgentExecutionCaller } from '../../core/agent-execution/index.js';

export type ToolResultWithInjections = ToolResult & {
  injections?: SyntheticInjection[];
};

export interface BuiltinToolContext extends ToolCallContext {
  session: Session;
  /**
   * Canonical structured error logger for best-effort builtin side effects.
   * Use this when the primary tool operation has already succeeded and a
   * secondary capability must fail open without losing diagnostics.
 */
  logError: (
    error: unknown,
    fields?: Record<string, unknown>,
  ) => Promise<void>;
  /** Resolves a skill manifest by name (harness + plugin + source skills). */
  resolveSkill: (
    name: string,
  ) => import('@a5/sdk').SkillManifest | undefined;
  /** Honored by long-running tools (e.g. bash). Aborted on session/cancel. */
  abort?: AbortSignal;
  /**
   * The loaded user config (`~/.config/a5/config.json`) at dispatch time, or
   * `null` when none is loaded. Builtin web tools read credentials and runtime
   * knobs from here (e.g. `web_fetch` uses `config.jina`, while `web_search`
   * uses `config.web_search` plus top-level `config.jina` for the Jina provider).
 */
  config: A5Config | null;
  /**
   * Lazy per-workspace ACI store accessor. Tools that want to persist into
   * the workspace's contextual index (e.g. `web_fetch` writing a `webpage:`
   * context_node) call this with the session's workspace id.
 */
  aciFor: (workspaceId: string) => AciStore;
  /**
   * Submit a Core-owned autonomous run. Builtins that need the result call
   * `handle.wait()` explicitly.
 */
  spawnAutonomous: (input: SpawnAutonomousInput) => Promise<AutonomousExecutionHandle>;
  /** Current ReAct turn id, for metadata written by builtins. */
  turnId: string;
  /** Daemon-global run identity; required by parent-child execution tools. */
  runId?: string;
  /** Runtime permission bridge used for child-scoped grant review. */
  requestPermission: RuntimeIO['requestPermission'];
  /** Interactive structured user input bridge, present in interactive ACP runs. */
  requestUserInput?: RuntimeIO['requestUserInput'];
  /** User task command seam owned by the daemon SchedulerService. */
  commandScheduledTask: (
    input: ScheduledTaskCommandInput,
  ) => Promise<ScheduledTaskCommandResult>;
  /** Parent-owned one-shot child execution service. */
  subagents: SubAgentService;
  /** Digest-bound Phase-A plan; present only for spawn_subagent dispatch. */
  approvedSubagentSpawnPlan?: ApprovedSubagentSpawnPlan;
  /** Active opted-in maintenance root authority, when applicable. */
  parentExecutionCaller?: AgentExecutionCaller;
}

/**
 * Builtin tool — same shape as `ToolDefinition` but handler signature is
 * widened to the enriched context.
 */
export interface BuiltinTool<TArgs = unknown, TResult = unknown>
  extends Omit<ToolDefinition<TArgs, TResult>, 'handler'> {
  handler: (args: TArgs, ctx: BuiltinToolContext) => Promise<ToolResultWithInjections>;
}
