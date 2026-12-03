// pluginHost-side registry of loaded plugins.
//
// Holds the resolved manifest and the handlers harvested from
// `@a5/sdk/runtime` collectors after each plugin's `register()` runs.
//
// Hooks/tools/sources/scheduled tasks are indexed for O(1) dispatch.

import type {
  PluginManifest,
  HookRegistration,
  EventName,
  HookHandler,
  ToolDefinition,
  SourceContract,
  SkillManifest,
  ScheduledTaskRegistration,
  ScheduledTaskProbeHandler,
  ScheduledTaskRunHandler,
  ScheduledTaskRequestHandler,
  ScheduledTaskStatusHandler,
  ActivitySourceProvider,
} from '@a5/sdk';
import type {
  WorkspaceWikiCommandHandler,
  WorkspaceWikiManualRunHandler,
  WorkspaceWikiStatusHandler,
} from '@a5/sdk/runtime';

export interface LoadedPlugin {
  manifest: PluginManifest;
  /** id → handler (from `@a5/sdk/runtime` `_harvestCollectors`). */
  hookHandlers: Map<string, HookHandler<EventName>>;
  /** tool.name → handler. Built from manifest.tools[*].handler. */
  toolHandlers: Map<string, NonNullable<ToolDefinition['handler']>>;
  /** source.type → contract. Sources stay pluginHost-local. */
  sourceContracts: Map<string, SourceContract>;
  /** task_id → { probe, run }. Adaptive scheduler dispatches via
   * `host/probe_scheduled_task` / `host/dispatch_scheduled_task`. */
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
  workspaceWikiCommandHandler: WorkspaceWikiCommandHandler | null;
  activitySourceProvider: ActivitySourceProvider | null;
  /** Optional callback invoked when daemon config is reloaded.
   * Plugins use this to invalidate cached config values. */
  onConfigReload?: () => Promise<void>;
}

/**
 * SDK contract: `HookRegistration.id` and `ScheduledTaskRegistration.id` are
 * **plugin-local** ( — see `sdk/src/scheduler.ts`
 * line 122 "Plugin-local task id; routed via (plugin, task_id) by daemon
 * scheduler."). A flat `Map<id, owner>` would silently let a later plugin
 * overwrite an earlier one's same-named id, after which dispatch for the
 * earlier plugin's id resolves to the wrong owner (or to `undefined` after
 * the cross-check in `resolveScheduledTask`). We avoid that by keying these
 * indexes on the `(plugin, id)` composite.
 *
 * Tool names are different — they're surfaced to the LLM as a flat global
 * catalog (no plugin prefix in the tool-call envelope, see
 * `harness/src/core/plugin-host/bridge.ts` `callPluginTool`), so tool names
 * are a *global* namespace by design. Cross-plugin collisions there are a
 * configuration error and we fail-fast at `register()` rather than picking a
 * silent winner.
 */
function ownerKey(plugin: string, id: string): string {
  // `\u0000` cannot appear in plugin names (npm spec) or in plugin-local ids
  // (TS identifier-ish), so it is a safe separator that prevents pathological
  // collisions like `('a', 'b::c')` colliding with `('a::b', 'c')`.
  return `${plugin}\u0000${id}`;
}

export class PluginRegistry {
  private byName = new Map<string, LoadedPlugin>();
  /** `(plugin, hook_id)` → owning plugin (for fast lookup in dispatch). */
  private hookOwner = new Map<string, { plugin: string; reg: HookRegistration }>();
  /** tool.name → owning plugin. Tool names are a *global* namespace (see
   * module doc above); collisions are rejected at register time. */
  private toolOwner = new Map<string, string>();
  /** `(plugin, task_id)` → owning plugin. */
  private taskOwner = new Map<
    string,
    { plugin: string; reg: ScheduledTaskRegistration }
  >();

  register(plugin: LoadedPlugin): void {
    if (this.byName.has(plugin.manifest.name)) {
      throw new Error(
        `plugin already registered: ${plugin.manifest.name}`,
      );
    }
    // Validate tool-name collisions across plugins BEFORE we touch any state
    // so a failed registration leaves the registry exactly as we found it.
    for (const t of plugin.manifest.tools ?? []) {
      const existing = this.toolOwner.get(t.name);
      if (existing && existing !== plugin.manifest.name) {
        throw new Error(
          `tool name collision: '${t.name}' already registered by plugin '${existing}', ` +
            `cannot also be registered by '${plugin.manifest.name}'`,
        );
      }
    }
    this.byName.set(plugin.manifest.name, plugin);
    for (const reg of plugin.manifest.hooks ?? []) {
      this.hookOwner.set(
        ownerKey(plugin.manifest.name, reg.id),
        { plugin: plugin.manifest.name, reg },
      );
    }
    for (const t of plugin.manifest.tools ?? []) {
      this.toolOwner.set(t.name, plugin.manifest.name);
    }
    for (const reg of plugin.manifest.scheduled_tasks ?? []) {
      this.taskOwner.set(
        ownerKey(plugin.manifest.name, reg.id),
        { plugin: plugin.manifest.name, reg },
      );
    }
  }

  get(pluginName: string): LoadedPlugin | undefined {
    return this.byName.get(pluginName);
  }

  /**
   * Lookup a hook handler by `(plugin, hook_id)`. Daemon `HookBus` always
   * knows which plugin owns a hook (`MainPluginRegistry.hooksFor(event)`
   * yields `{ plugin, hook }`), so the dispatcher passes both fields in the
   * `host/dispatch_hook` envelope.
 */
  resolveHook(
    pluginName: string,
    hookId: string,
  ): {
    plugin: LoadedPlugin;
    handler: HookHandler<EventName>;
    reg: HookRegistration;
  } | undefined {
    const owner = this.hookOwner.get(ownerKey(pluginName, hookId));
    if (!owner) return undefined;
    const plugin = this.byName.get(owner.plugin);
    if (!plugin) return undefined;
    const handler = plugin.hookHandlers.get(hookId);
    if (!handler) return undefined;
    return { plugin, handler, reg: owner.reg };
  }

  /** Lookup a plugin tool by full name. Tool names are global (see module
   * doc) so no plugin disambiguation is needed at dispatch. */
  resolveTool(name: string): {
    plugin: LoadedPlugin;
    handler: NonNullable<ToolDefinition['handler']>;
  } | undefined {
    const pluginName = this.toolOwner.get(name);
    if (!pluginName) return undefined;
    const plugin = this.byName.get(pluginName);
    if (!plugin) return undefined;
    const handler = plugin.toolHandlers.get(name);
    if (!handler) return undefined;
    return { plugin, handler };
  }

  /**
   * lookup a scheduled task's probe/run handlers by
   * `(plugin, task_id)`. Daemon scheduler always supplies the plugin name in
   * the IPC envelope, which is the only safe way to disambiguate two plugins
   * that both registered the same plugin-local task id (e.g. both name a task
   * `'maintenance'`).
 */
  resolveScheduledTask(
    pluginName: string,
    taskId: string,
  ): {
    plugin: LoadedPlugin;
    probe: ScheduledTaskProbeHandler;
    run: ScheduledTaskRunHandler;
    request?: ScheduledTaskRequestHandler;
    status?: ScheduledTaskStatusHandler;
    reg: ScheduledTaskRegistration;
  } | undefined {
    const owner = this.taskOwner.get(ownerKey(pluginName, taskId));
    if (!owner) return undefined;
    const plugin = this.byName.get(owner.plugin);
    if (!plugin) return undefined;
    const handlers = plugin.scheduledTaskHandlers.get(taskId);
    if (!handlers) return undefined;
    return {
      plugin,
      probe: handlers.probe,
      run: handlers.run,
      ...(handlers.request ? { request: handlers.request } : {}),
      ...(handlers.status ? { status: handlers.status } : {}),
      reg: owner.reg,
    };
  }

  resolveWorkspaceWikiManualRun(): {
    plugin: LoadedPlugin;
    handler: WorkspaceWikiManualRunHandler;
  } | undefined {
    const plugin = this.byName.get('workspace-wiki');
    if (!plugin?.workspaceWikiManualRunHandler) return undefined;
    return { plugin, handler: plugin.workspaceWikiManualRunHandler };
  }

  resolveWorkspaceWikiStatus(): {
    plugin: LoadedPlugin;
    handler: WorkspaceWikiStatusHandler;
  } | undefined {
    const plugin = this.byName.get('workspace-wiki');
    if (!plugin?.workspaceWikiStatusHandler) return undefined;
    return { plugin, handler: plugin.workspaceWikiStatusHandler };
  }

  resolveWorkspaceWikiCommand(): {
    plugin: LoadedPlugin;
    handler: WorkspaceWikiCommandHandler;
  } | undefined {
    const plugin = this.byName.get('workspace-wiki');
    if (!plugin?.workspaceWikiCommandHandler) return undefined;
    return { plugin, handler: plugin.workspaceWikiCommandHandler };
  }

  allActivitySources(): Array<{
    plugin: LoadedPlugin;
    provider: ActivitySourceProvider;
  }> {
    return [...this.byName.values()].flatMap((plugin) =>
      plugin.activitySourceProvider
        ? [{ plugin, provider: plugin.activitySourceProvider }]
        : [],
    );
  }

  allSkills(): SkillManifest[] {
    const out: SkillManifest[] = [];
    for (const p of this.byName.values()) {
      for (const s of p.manifest.skills ?? []) out.push(s);
    }
    return out;
  }

  allSources(): Array<{ plugin: string; contract: SourceContract }> {
    const out: Array<{ plugin: string; contract: SourceContract }> = [];
    for (const p of this.byName.values()) {
      for (const c of p.sourceContracts.values()) {
        out.push({ plugin: p.manifest.name, contract: c });
      }
    }
    return out;
  }

  list(): LoadedPlugin[] {
    return [...this.byName.values()];
  }

  all(): IterableIterator<[string, LoadedPlugin]> {
    return this.byName.entries();
  }
}
