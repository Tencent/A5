// @a5/sdk/plugin
// Plugin manifest is the contract returned by a plugin's default export
// `register()` function.

import type { EventName } from './events/index.js';
import type { HookHandler } from './hook.js';
import type { ToolDefinition } from './tool.js';
import type { SkillManifest } from './skill.js';
import type { SourceContract } from './source.js';
import type { PermissionRule } from './permission.js';
import type {
  ScheduledTaskRegistration,
  ScheduledTaskProbeHandler,
  ScheduledTaskRunHandler,
  ScheduledTaskRequestHandler,
  ScheduledTaskStatusHandler,
} from './scheduler.js';
import type {
  WorkspaceWikiManualRunHandler,
  WorkspaceWikiStatusHandler,
} from './runtime.js';
import type { ProposalEvidenceSourceDefinition } from './proposal.js';

/**
 * Hook matcher used at registration time. Harness applies it before dispatch.
 *
 *   - `tool_name`  → only fires when `session.pre_tool_use` / `session.post_tool_use`
 *     payload's `tool_name` matches the glob.
 *   - `path_glob`  → only fires when `workspace.aci_node.changed` etc. payload's
 *     `path` matches.
 *   - `always`     → default; no filtering.
 */
export type HookMatcher =
  | { type: 'tool_name'; pattern: string }
  | { type: 'path_glob'; pattern: string }
  | { type: 'always' };

/**
 * Registration record produced by `defineHook`.
 *
 * The actual handler function is held in a module-level collector inside
 * `@a5/sdk/runtime` and harvested by the pluginHost loader after `register()`
 * returns. The plugin manifest only carries the registration record.
 */
export interface HookRegistration {
  id: string;
  event: EventName;
  matcher?: HookMatcher;
  /** Override the default 5 s hook timeout. */
  timeout_ms?: number;
}

/**
 * Context passed to a `system_prompt_section.content` provider. Carries the
 * session's `workspace_id` so the provider can resolve per-workspace state
 * (e.g. that workspace's MEMORY.md) by id via main, never a process-global.
 */
export interface SystemPromptSectionContext {
  workspace_id: string;
}

export interface PluginManifest {
  /** Plugin namespace; must be unique workspace-wide. */
  name: string;
  /** Plugin semver. */
  version: string;
  /** Compatible `@a5/sdk` version range. */
  sdk_version: string;
  description: string;

  hooks?: HookRegistration[];
  tools?: ToolDefinition[];
  sources?: SourceContract[];
  skills?: SkillManifest[];
  /**
   * Adaptive scheduler tasks. Plugin's only entry point for
   * background periodic work. Each registration carries a probe + run
   * pair (collected via `defineScheduledTask`); the daemon-global
   * SchedulerService is the single owner of *when* to fire each task.
 */
  scheduled_tasks?: ScheduledTaskRegistration[];

  /** Immutable Evidence sources this plugin may publish. */
  proposal_evidence_sources?: ProposalEvidenceSourceDefinition[];

  /**
   * Annotation namespaces to project onto `SessionMeta` when a
   * steering message carrying them is successfully committed to canonical
   * history. The harness filters by key and moves the payload verbatim — it
   * never interprets the namespace, so the declaring plugin stays the sole
   * owner of its schema. Read the projection back through
   * `main/get_session_annotation_index`.
   *
   * Use this only for "has this session ever been told X?" questions, which
   * must survive compact/truncate. For "is X still in the current model
   * context?", read the current conversation version instead.
 */
  session_annotation_index?: string[];

  /** Per-plugin system prompt contribution config. */
  system_prompt_section?: {
    /**
     * Markdown contribution returned by `host/get_system_prompt_section`.
     * Either a static string, or a provider invoked once per session at
     * first-turn assembly (the result is frozen on the session snapshot
     * thereafter, so the prompt-cache prefix stays stable across the
     * session's turns). The provider receives the session's `workspace_id`
     * so it can resolve per-workspace state instead of a process-global.
 */
    content?:
      | string
      | ((ctx: SystemPromptSectionContext) => string | Promise<string>);
    /** v0 only supports `'session_start'`. */
    refresh_on?: 'session_start';
  };

  /**
   * Ceiling for permissions granted to autonomous sessions this plugin spawns
   * (OAuth-scope style). User approves at install time.
   * Per-spawn `permissions` must be a subset.
 */
  autonomous_permission_ceiling?: PermissionRule[];

  /** Descriptive only — no runtime effect. */
  services?: string[];

  /** Optional unload hook (Autodream `clearInterval`). */
  onUnload?: () => void | Promise<void>;
}

/**
 * Internal — only used at pluginHost load time to bind handlers to
 * registrations after `register()` returns. Plugin authors do not see this.
 */
export interface PluginImpls {
  hookHandlers: Map<string, HookHandler<EventName>>;
  toolHandlers: Map<string, ToolDefinition['handler']>;
  sourceContracts: Map<string, SourceContract>;
  /** Per-task `probe` and `run` handlers, keyed by task id. */
  scheduledTaskHandlers: Map<
    string,
    {
      probe: ScheduledTaskProbeHandler;
      run: ScheduledTaskRunHandler;
      request?: ScheduledTaskRequestHandler;
      status?: ScheduledTaskStatusHandler;
    }
  >;
  workspaceWikiManualRunHandler: WorkspaceWikiManualRunHandler | null;
  workspaceWikiStatusHandler: WorkspaceWikiStatusHandler | null;
}
