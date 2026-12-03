// Main-side registry of plugin manifests.
//
// Plugin code itself runs in pluginHost; main only needs the manifest data
// (hooks declaration order for chain orchestration, tool catalog, skill index,
// system-prompt contribution config).

import type {
  PluginManifest,
  HookRegistration,
  SkillManifest,
  ToolDefinition,
} from '@a5/sdk';

export class MainPluginRegistry {
  private byName = new Map<string, PluginManifest>();
  private failuresByName = new Map<string, string>();
  private revisionValue = 0;

  /** Changes whenever a tool handler may have been rebound. */
  get revision(): number {
    return this.revisionValue;
  }

  upsert(manifest: PluginManifest): void {
    this.byName.set(manifest.name, manifest);
    this.failuresByName.delete(manifest.name);
    this.revisionValue += 1;
  }

  markFailed(name: string, error: string): void {
    this.byName.delete(name);
    this.failuresByName.set(name, error);
    this.revisionValue += 1;
  }

  failure(name: string): string | undefined {
    return this.failuresByName.get(name);
  }

  remove(name: string): void {
    this.byName.delete(name);
    this.failuresByName.delete(name);
    this.revisionValue += 1;
  }

  /** Active plugins in registration order. */
  list(): PluginManifest[] {
    return [...this.byName.values()];
  }

  get(name: string): PluginManifest | undefined {
    return this.byName.get(name);
  }

  /**
   * Hooks listening on `event`, in manifest declaration order — the order in
   * which HookBus (Phase 5) dispatches them.
 */
  hooksFor(event: string): Array<{ plugin: string; hook: HookRegistration }> {
    const out: Array<{ plugin: string; hook: HookRegistration }> = [];
    for (const m of this.byName.values()) {
      for (const h of m.hooks ?? []) {
        if (h.event === event) out.push({ plugin: m.name, hook: h });
      }
    }
    return out;
  }

  allTools(): Array<{ plugin: string; tool: ToolDefinition }> {
    const out: Array<{ plugin: string; tool: ToolDefinition }> = [];
    for (const m of this.byName.values()) {
      for (const t of m.tools ?? []) out.push({ plugin: m.name, tool: t });
    }
    return out;
  }

  allSkills(): SkillManifest[] {
    const out: SkillManifest[] = [];
    for (const m of this.byName.values()) {
      for (const s of m.skills ?? []) out.push(s);
    }
    return out;
  }

  /**
   * Annotation namespaces declared for `SessionMeta` projection across all
   * active plugins. The harness only matches keys against this
   * set — it never interprets a namespace payload.
 */
  sessionAnnotationIndexNamespaces(): Set<string> {
    const out = new Set<string>();
    for (const m of this.byName.values()) {
      for (const ns of m.session_annotation_index ?? []) {
        if (typeof ns === 'string' && ns !== '') out.add(ns);
      }
    }
    return out;
  }

  /** Namespaces one plugin declared; the read authority for its own index. */
  sessionAnnotationIndexNamespacesFor(plugin: string): Set<string> {
    const declared = this.byName.get(plugin)?.session_annotation_index ?? [];
    return new Set(
      declared.filter((ns): ns is string => typeof ns === 'string' && ns !== ''),
    );
  }

  clear(): void {
    this.byName.clear();
    this.failuresByName.clear();
    this.revisionValue += 1;
  }
}
