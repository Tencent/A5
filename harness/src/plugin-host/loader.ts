// Plugin loader.
//
// One plugin at a time:
//   1. `_clearCollectors()` — purge SDK module-level state
//   2. `await import(spec)` — ESM dynamic import resolves a bare package name,
//      absolute path, or file URL supplied by the main process
//   3. plugin's default export `register()` returns its `PluginManifest`;
//      during this call `defineHook` / `defineTool` / `defineSource` push
//      handlers into the SDK collectors
//   4. `_harvestCollectors()` pulls them back out
//   5. bind harvested handlers to manifest registrations by id / name
//
// Failures are scoped per-plugin: one plugin's broken `register()` does NOT
// stop the others.

import {
  _clearCollectors,
  _harvestCollectors,
} from '@a5/sdk/runtime';
import type {
  PluginManifest,
  ToolDefinition,
} from '@a5/sdk';
import type { LoadedPlugin } from './registry.js';

export interface LoadResult {
  ok: true;
  plugin: LoadedPlugin;
}

export interface LoadFailure {
  ok: false;
  pluginName: string;
  error: Error;
}

/**
 * Load a single plugin. `spec` is the importable name (workspace package or
 * file path); `expectedName` is optional — when provided we sanity-check that
 * the returned manifest's `name` matches.
 */
export async function loadPlugin(
  spec: string,
  expectedName?: string,
): Promise<LoadResult | LoadFailure> {
  const reportedName = expectedName ?? spec;
  try {
    _clearCollectors();

    const mod = (await import(spec)) as {
      default?: () => PluginManifest | Promise<PluginManifest>;
    };
    if (typeof mod.default !== 'function') {
      throw new Error(
        `plugin ${spec} has no default export function (got ${typeof mod.default})`,
      );
    }
    const manifest = await mod.default();
    if (!manifest || typeof manifest.name !== 'string') {
      throw new Error(
        `plugin ${spec} register() returned a malformed manifest`,
      );
    }
    if (expectedName && manifest.name !== expectedName) {
      throw new Error(
        `plugin ${spec} returned name '${manifest.name}', expected '${expectedName}'`,
      );
    }
    validateProposalEvidenceSources(manifest);

    const harvested = _harvestCollectors();

    // Bind tool handlers: prefer the harvested map (keyed by tool.name), but
    // fall back to manifest.tools[*].handler so authors can also pass plain
    // ToolDefinition objects without calling `defineTool`.
    const toolHandlers = new Map<string, NonNullable<ToolDefinition['handler']>>();
    for (const [name, h] of harvested.toolHandlers) toolHandlers.set(name, h);
    for (const t of manifest.tools ?? []) {
      if (t.handler && !toolHandlers.has(t.name)) {
        toolHandlers.set(t.name, t.handler);
      }
    }

    return {
      ok: true,
      plugin: {
        manifest,
        hookHandlers: harvested.hookHandlers,
        toolHandlers,
        sourceContracts: harvested.sourceContracts,
        scheduledTaskHandlers: harvested.scheduledTaskHandlers,
        workspaceWikiManualRunHandler: harvested.workspaceWikiManualRunHandler,
        workspaceWikiStatusHandler: harvested.workspaceWikiStatusHandler,
        workspaceWikiCommandHandler: harvested.workspaceWikiCommandHandler,
        activitySourceProvider: harvested.activitySourceProvider,
        onConfigReload: harvested.configReloadHandler ?? undefined,
      },
    };
  } catch (err) {
    return {
      ok: false,
      pluginName: reportedName,
      error: err instanceof Error ? err : new Error(String(err)),
    };
  }
}

function validateProposalEvidenceSources(manifest: PluginManifest): void {
  const sources = manifest.proposal_evidence_sources;
  if (sources === undefined) return;
  if (!Array.isArray(sources)) {
    throw new Error(`plugin ${manifest.name} proposal_evidence_sources must be an array`);
  }
  const ids = new Set<string>();
  for (const source of sources) {
    if (
      !source ||
      typeof source !== 'object' ||
      typeof source.id !== 'string' ||
      !/^[a-z][a-z0-9_-]{0,63}$/.test(source.id) ||
      ![
        'conversation_activity',
        'context_change',
        'knowledge_delta',
      ].includes(source.signal_class) ||
      Object.keys(source).some((key) => key !== 'id' && key !== 'signal_class')
    ) {
      throw new Error(`plugin ${manifest.name} has an invalid Proposal Evidence source`);
    }
    if (ids.has(source.id)) {
      throw new Error(`plugin ${manifest.name} repeats Proposal Evidence source '${source.id}'`);
    }
    ids.add(source.id);
  }
}
