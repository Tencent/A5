// Tool aggregation + dispatch.
//
// Three sources, merged at session start:
//   1. harness builtins (no namespace prefix)
//   2. plugin tools (namespaced like `memory_read`) — proxied via PluginHostBridge
//   3. MCP tools (`mcp__<server>__<tool>`) — Phase 8 plugs in here
//
// On the wire to the model, all three become `Anthropic.Messages.Tool` shapes
// via `toAnthropicTools`. Dispatch is decided by name shape:
//   - exact match in BUILTIN_TOOL_NAMES → local handler with BuiltinToolContext
//   - starts with `mcp__`                → MCP dispatcher (Phase 8)
//   - otherwise                         → PluginHostBridge.callPluginTool

import {
  A5ErrorCode,
  type LLMTool,
  type PermissionRule,
  type SkillManifest,
  type ToolCallContext,
  type ToolDefinition,
  type ToolResult,
} from '@a5/sdk';
import type Anthropic from '@anthropic-ai/sdk';
import type { Session } from '../../core/session/index.js';
import type { PluginHostBridge } from '../../core/plugin-host/bridge.js';
import {
  AUTONOMOUS_FORBIDDEN_TOOL_NAMES,
  AutonomousToolPolicyError,
  SUBAGENT_TOOL_NAMES,
  validateAutonomousVisibleToolNames,
} from '../../core/subagent/tool-policy.js';
import { BUILTIN_TOOLS, BUILTIN_TOOL_NAMES } from './builtin/index.js';
import type { BuiltinTool, BuiltinToolContext } from './types.js';
import type { SyntheticInjection } from '../skill-loader.js';
import type { RuntimeIO } from '../runtime-io.js';
import {
  renderMcpConfigurationMissing,
  renderToolNotVisibleMessage,
} from '../../prompts.js';
import {
  callMcpTool,
  listMcpTools,
  type WorkspaceMcpRuntime,
  type FilterContext as McpFilterContext,
} from '../../mcp/index.js';
import {
  sameToolProvider,
  type RuntimeToolBinding,
  type RuntimeToolProfile,
  type ToolProvider,
} from './profile.js';
import {
  renderProposalProfileDenied,
  renderProposalProfileInvalid,
} from '../../prompts.js';

interface AggregateSources {
  /** Optional — when null, no plugin tools are listed. */
  pluginHost: PluginHostBridge | null;
  /** Optional — when null, no MCP tools are listed (Phase 8). */
  mcpRuntime?: WorkspaceMcpRuntime | null;
  /** Per-session filter overlay on top of `.a5/mcp.json`. */
  mcpSessionFilter?: McpFilterContext['session'];
  /** Daemon-minted per-execution visibility and dispatch capability. */
  toolProfile?: RuntimeToolProfile;
}

export type AggregateInput = AggregateSources & (
  | {
      sessionKind?: 'interactive';
      visibleToolNames?: never;
    }
  | {
      sessionKind: 'autonomous';
      /** Frozen derivative of the autonomous permission ceiling. */
      visibleToolNames: readonly string[];
      /** Explicit maintenance-root meta-tool authority. */
      allowSubagentDelegation?: boolean;
    }
);

export interface AggregateOutput {
  tools: ToolDefinition[];
  /** Subset that are builtins, keyed by name for dispatch. */
  builtinByName: Map<string, BuiltinTool>;
  providerByName: Map<string, ToolProvider>;
  profileBindingByName: Map<string, RuntimeToolBinding>;
  /** Execution-local plugin bridge binding captured with the descriptors. */
  pluginHost: PluginHostBridge | null;
  pluginRegistryRevision?: number;
  /** Execution-local MCP binding captured with the descriptors. */
  mcpRuntime: WorkspaceMcpRuntime | null;
  /** Present only for autonomous aggregation and used by runtime dispatch. */
  visibleToolNames?: ReadonlySet<string>;
}

export async function aggregateTools(input: AggregateInput): Promise<AggregateOutput> {
  const collected = await collectRegisteredTools(input);
  const profiled = input.toolProfile
    ? applyToolProfile(collected, input.toolProfile)
    : collected;
  if (input.sessionKind !== 'autonomous') return profiled;

  const visibleToolNames = validateAssemblyManifest(
    input.visibleToolNames,
    new Set(profiled.tools.map((tool) => tool.name)),
    input.allowSubagentDelegation === true,
  );
  const builtinByName = new Map(
    [...profiled.builtinByName].filter(([name]) => visibleToolNames.has(name)),
  );
  return {
    ...profiled,
    tools: profiled.tools.filter((tool) => visibleToolNames.has(tool.name)),
    builtinByName,
    visibleToolNames,
  };
}

export async function resolveAutonomousToolManifest(input: {
  permissionCeiling: readonly PermissionRule[];
  pluginHost: PluginHostBridge | null;
  mcpRuntime?: WorkspaceMcpRuntime | null;
  mcpSessionFilter?: McpFilterContext['session'];
  frozenVisibleToolNames?: readonly string[];
  registeredToolNames?: ReadonlySet<string>;
  allowUnavailableFrozenToolNames?: boolean;
  allowSubagentDelegation?: boolean;
}): Promise<string[]> {
  const registeredToolNames = input.registeredToolNames ??
    await collectAutonomousToolRegistry({
      pluginHost: input.pluginHost,
      ...(input.mcpRuntime ? { mcpRuntime: input.mcpRuntime } : {}),
      ...(input.mcpSessionFilter
        ? { mcpSessionFilter: input.mcpSessionFilter }
        : {}),
    });
  return validateAutonomousVisibleToolNames({
    ceiling: input.permissionCeiling,
    registeredToolNames,
    ...(input.frozenVisibleToolNames
      ? { frozenVisibleToolNames: input.frozenVisibleToolNames }
      : {}),
    ...(input.allowUnavailableFrozenToolNames
      ? { allowUnavailableFrozenToolNames: true }
      : {}),
    ...(input.allowSubagentDelegation
      ? { allowSubagentDelegation: true }
      : {}),
  });
}

/** Resolve one immutable registry snapshot for an admission/restore batch. */
export async function collectAutonomousToolRegistry(
  input: AggregateSources,
): Promise<ReadonlySet<string>> {
  const collected = await collectRegisteredTools(input);
  return new Set(collected.tools.map((tool) => tool.name));
}

async function collectRegisteredTools(
  input: AggregateSources,
): Promise<AggregateOutput> {
  const builtinByName = new Map<string, BuiltinTool>();
  const tools: ToolDefinition[] = [];
  const providerByName = new Map<string, ToolProvider>();
  for (const tool of BUILTIN_TOOLS) {
    builtinByName.set(tool.name, tool);
    if (!providerByName.has(tool.name)) {
      providerByName.set(tool.name, { kind: 'builtin', id: 'harness' });
    }
    tools.push({
      name: tool.name,
      description: tool.description,
      input_schema: tool.input_schema,
    });
  }
  if (input.pluginHost) {
    for (const { plugin, tool } of input.pluginHost.registry.allTools()) {
      if (!providerByName.has(tool.name)) {
        providerByName.set(tool.name, { kind: 'plugin', id: plugin });
      }
      tools.push({
        name: tool.name,
        description: tool.description,
        input_schema: tool.input_schema,
      });
    }
  }
  if (input.mcpRuntime && !input.toolProfile) {
    const mcpTools = await listMcpTools(input.mcpRuntime, {
      ...(input.mcpSessionFilter ? { session: input.mcpSessionFilter } : {}),
    });
    for (const tool of mcpTools) {
      if (!providerByName.has(tool.name)) {
        providerByName.set(tool.name, {
          kind: 'mcp',
          id: tool.name.split('__')[1] ?? 'unknown',
        });
      }
      tools.push(tool);
    }
  }
  return {
    tools,
    builtinByName,
    pluginHost: input.pluginHost,
    ...(input.pluginHost
      ? { pluginRegistryRevision: input.pluginHost.registry.revision }
      : {}),
    mcpRuntime: input.mcpRuntime ?? null,
    providerByName,
    profileBindingByName: new Map(),
  };
}

function applyToolProfile(
  collected: AggregateOutput,
  profile: RuntimeToolProfile,
): AggregateOutput {
  const tools = [...collected.tools];
  const providers = new Map(collected.providerByName);
  for (const binding of profile.bindings) {
    if (binding.expectedProvider.kind !== 'core') continue;
    if (!binding.definition || binding.definition.name !== binding.name) {
      profile.reportDiagnostic?.('invalid_core_tool_binding', {
        profile_id: profile.profileId,
        tool: binding.name,
      });
      continue;
    }
    tools.push(binding.definition);
    if (!providers.has(binding.name)) {
      providers.set(binding.name, binding.expectedProvider);
    }
  }

  const visible: ToolDefinition[] = [];
  const providerByName = new Map<string, ToolProvider>();
  const profileBindingByName = new Map<string, RuntimeToolBinding>();
  for (const binding of profile.bindings) {
    const candidates = tools.filter((tool) => tool.name === binding.name);
    if (candidates.length !== 1) {
      profile.reportDiagnostic?.(
        candidates.length === 0 ? 'tool_missing' : 'tool_shadowed',
        {
          profile_id: profile.profileId,
          tool: binding.name,
          candidate_count: candidates.length,
        },
      );
      continue;
    }
    const actualProvider = providers.get(binding.name);
    if (!actualProvider || !sameToolProvider(actualProvider, binding.expectedProvider)) {
      profile.reportDiagnostic?.('tool_provider_mismatch', {
        profile_id: profile.profileId,
        tool: binding.name,
        expected: binding.expectedProvider,
        actual: actualProvider,
      });
      continue;
    }
    visible.push(candidates[0]!);
    providerByName.set(binding.name, actualProvider);
    profileBindingByName.set(binding.name, binding);
  }
  const visibleNames = new Set(visible.map((tool) => tool.name));
  return {
    ...collected,
    tools: visible,
    builtinByName: new Map(
      [...collected.builtinByName].filter(([name]) => visibleNames.has(name)),
    ),
    providerByName,
    profileBindingByName,
  };
}

function validateAssemblyManifest(
  requested: readonly string[],
  registered: ReadonlySet<string>,
  allowSubagentDelegation: boolean,
): ReadonlySet<string> {
  const sorted = [...new Set(requested)].sort();
  if (
    sorted.length !== requested.length ||
    sorted.some((name, index) => name !== requested[index])
  ) {
    throw new AutonomousToolPolicyError(
      'visible_manifest_mismatch',
      '<manifest>',
      'frozen visible tool manifest must be sorted and unique',
    );
  }
  for (const name of sorted) {
    if (
      AUTONOMOUS_FORBIDDEN_TOOL_NAMES.has(name) &&
      !(allowSubagentDelegation && SUBAGENT_TOOL_NAMES.has(name))
    ) {
      throw new AutonomousToolPolicyError(
        'forbidden_tool',
        name,
        `autonomous executions cannot expose ${name}`,
      );
    }
  }
  // Registry sources may disappear between session restore and assembly.
  // Keep the frozen set as the upper bound while exposing only live tools.
  return new Set(sorted.filter((name) => registered.has(name)));
}

/** Convert ToolDefinition[] to the Anthropic Messages API `tools` shape. */
export function toAnthropicTools(
  defs: ToolDefinition[],
): Anthropic.Messages.Tool[] {
  return defs.map((t) => ({
    name: t.name,
    description: t.description,
    // ToolDefinition.input_schema is already JSON Schema compatible.
    input_schema: t.input_schema as Anthropic.Messages.Tool['input_schema'],
  }));
}

export interface DispatchInput {
  digestTurn?: import('../../core/content-digest/activity.js').ContentDigestTurn;
  name: string;
  args: Record<string, unknown>;
  ctx: ToolCallContext;
  /** Canonical structured logger for builtin best-effort failures. */
  logError: BuiltinToolContext['logError'];
  session: Session;
  pluginHost: PluginHostBridge | null;
  pluginRegistryRevision?: number;
  mcpRuntime?: WorkspaceMcpRuntime | null;
  builtinByName: Map<string, BuiltinTool>;
  /** Frozen autonomous visibility gate; omitted for interactive sessions. */
  visibleToolNames?: ReadonlySet<string>;
  /** Resolve a model-visible skill manifest by name. */
  resolveSkill: (name: string) => SkillManifest | undefined;
  abort?: AbortSignal;
  /** Loaded user config, threaded into BuiltinToolContext so tools can read credentials. */
  config: import('../../core/daemon/config.js').A5Config | null;
  /** Interactive structured user input bridge for the request_user_input builtin. */
  requestUserInput?: RuntimeIO['requestUserInput'];
  requestPermission: RuntimeIO['requestPermission'];
  /** Per-workspace ACI store accessor — `services.aciFor.bind(services)`. */
  aciFor: (
    workspaceId: string,
  ) => import('../../aci/store.js').AciStore;
  /** Inline autonomous spawn used by builtins such as Fetch-then-Digest. */
  spawnAutonomous: (
    input: import('../../core/autonomous/runner.js').SpawnAutonomousInput,
  ) => Promise<import('@a5/sdk/runtime').AutonomousExecutionHandle>;
  commandScheduledTask: (
    input: import('../../core/scheduler/index.js').ScheduledTaskCommandInput,
  ) => Promise<import('../../core/scheduler/index.js').ScheduledTaskCommandResult>;
  subagents: import('../../core/subagent/index.js').SubAgentService;
  approvedSubagentSpawnPlan?: import('../../core/subagent/index.js').ApprovedSubagentSpawnPlan;
  parentExecutionCaller?: import('../../core/agent-execution/index.js').AgentExecutionCaller;
  turnId: string;
  runId?: string;
  toolProfile?: RuntimeToolProfile;
  providerByName?: Map<string, ToolProvider>;
  profileBindingByName?: Map<string, RuntimeToolBinding>;
}

export interface ToolDispatchOutcome {
  result: ToolResult;
  injections: SyntheticInjection[];
}

/**
 * Route a tool call to its handler. Caller is responsible for permission
 * checks (Phase 4.3) and archive (Phase 4.3); this function only owns
 * "which handler runs and how to format the result".
 */
export async function dispatchTool(
  input: DispatchInput,
): Promise<ToolDispatchOutcome> {
  // A Phase-B plan can wait behind other tools after its permission check.
  // Recheck at dispatch so cancellation never starts another queued write.
  input.abort?.throwIfAborted();
  if (input.visibleToolNames && !input.visibleToolNames.has(input.name)) {
    return {
      result: {
        type: 'error',
        error: {
          code: A5ErrorCode.TOOL_NOT_VISIBLE,
          source: 'tool',
          retryable: false,
          message: renderToolNotVisibleMessage(input.name),
          details: { reason: 'tool_not_visible', tool: input.name },
        },
      },
      injections: [],
    };
  }
  let args = input.args;
  const executionContext = {
    toolCall: input.ctx,
    session: input.session,
    ...(input.abort ? { abort: input.abort } : {}),
  };
  const binding = input.toolProfile
    ? input.profileBindingByName?.get(input.name)
    : undefined;
  if (input.toolProfile) {
    const actualProvider = input.providerByName?.get(input.name);
    if (!binding || !actualProvider || !sameToolProvider(actualProvider, binding.expectedProvider)) {
      return {
        result: profileDenied(input.name),
        injections: [],
      };
    }
    try {
      args = binding.bindArguments
        ? await binding.bindArguments(args, executionContext)
        : args;
      input.abort?.throwIfAborted();
    } catch (error) {
      return {
        result: profileInvalid(input.name, error),
        injections: [],
      };
    }
    if (binding.expectedProvider.kind === 'core') {
      if (!binding.execute) {
        return { result: profileDenied(input.name), injections: [] };
      }
      let result = await binding.execute(args, executionContext);
      if (binding.observeResult) {
        result = (await binding.observeResult(args, result, executionContext)) ?? result;
      }
      return { result, injections: [] };
    }
  }
  const outcome = await dispatchRegisteredTool({ ...input, args });
  if (binding?.observeResult) {
    outcome.result =
      (await binding.observeResult(args, outcome.result, executionContext)) ??
      outcome.result;
  }
  return outcome;
}

async function dispatchRegisteredTool(
  input: DispatchInput,
): Promise<ToolDispatchOutcome> {
  if (BUILTIN_TOOL_NAMES.has(input.name)) {
    const tool = input.builtinByName.get(input.name);
    if (!tool) {
      return { result: notFound(input.name), injections: [] };
    }
    const enriched: BuiltinToolContext = {
      ...input.ctx,
      logError: input.logError,
      session: input.session,
      resolveSkill: input.resolveSkill,
      config: input.config,
      aciFor: input.aciFor,
      spawnAutonomous: input.spawnAutonomous,
      commandScheduledTask: input.commandScheduledTask,
      subagents: input.subagents,
      ...(input.approvedSubagentSpawnPlan
        ? { approvedSubagentSpawnPlan: input.approvedSubagentSpawnPlan }
        : {}),
      ...(input.parentExecutionCaller
        ? { parentExecutionCaller: input.parentExecutionCaller }
        : {}),
      turnId: input.turnId,
      ...(input.runId ? { runId: input.runId } : {}),
      requestPermission: input.requestPermission,
      ...(input.requestUserInput ? { requestUserInput: input.requestUserInput } : {}),
      ...(input.abort ? { abort: input.abort } : {}),
    };
    try {
      const execute = () => tool.handler(input.args, enriched);
      const result = input.digestTurn
        ? await input.digestTurn.track(input.name, input.args, execute, input.ctx.tool_use_id)
        : await execute();
      const withInjections = result as ToolResult & { injections?: SyntheticInjection[] };
      const injections = withInjections.injections ?? [];
      delete withInjections.injections;
      return { result: withInjections, injections };
    } catch (err) {
      return {
        result: {
          type: 'error',
          error: {
            code: A5ErrorCode.TOOL_EXECUTION_FAILED,
            source: 'tool',
            retryable: false,
            message: (err as Error).message,
            details: { tool: input.name },
          },
        },
        injections: [],
      };
    }
  }
  if (input.name.startsWith('mcp__')) {
    if (!input.mcpRuntime) {
      return {
        result: {
          type: 'error',
          error: {
            code: A5ErrorCode.TOOL_NOT_FOUND,
            source: 'tool',
            retryable: false,
            message: renderMcpConfigurationMissing(
              input.name.split('__')[1] ?? 'unknown',
            ),
          },
        },
        injections: [],
      };
    }
    return {
      result: await callMcpTool(
        input.mcpRuntime,
        input.name,
        input.args,
        input.ctx,
      ),
      injections: [],
    };
  }
  // Plugin tool — proxy through pluginHost.
  if (!input.pluginHost) {
    return { result: notFound(input.name), injections: [] };
  }
  return {
    result: await input.pluginHost.callPluginTool(
      input.name,
      input.args,
      input.ctx,
      {
        sessionKind: input.session.meta.type,
        ...(input.runId ? { runId: input.runId } : {}),
      },
      input.pluginRegistryRevision,
    ),
    injections: [],
  };
}

function profileDenied(name: string): ToolResult {
  return {
    type: 'error',
    error: {
      code: A5ErrorCode.TOOL_PERMISSION_DENIED,
      source: 'tool',
      retryable: false,
      message: renderProposalProfileDenied(name),
    },
  };
}

function profileInvalid(name: string, error: unknown): ToolResult {
  return {
    type: 'error',
    error: {
      code: A5ErrorCode.TOOL_INVALID_ARGS,
      source: 'tool',
      retryable: false,
      message: error instanceof Error ? error.message : renderProposalProfileInvalid(name),
    },
  };
}

function notFound(name: string): ToolResult {
  return {
    type: 'error',
    error: {
      code: A5ErrorCode.TOOL_NOT_FOUND,
      source: 'tool',
      retryable: false,
      message: `tool not registered: ${name}`,
    },
  };
}
