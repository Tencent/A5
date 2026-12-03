import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const BUILT_IN_PLUGIN_NAMES = [
  '@a5/plugin-memory',
  '@a5/plugin-diff-engine',
  '@a5/plugin-autodream',
  '@a5/plugin-workspace-wiki',
  '@a5/plugin-clock',
] as const;

export type BuiltInPluginName = (typeof BUILT_IN_PLUGIN_NAMES)[number];

const PLUGIN_SOURCE_DIRECTORIES: Record<BuiltInPluginName, string> = {
  '@a5/plugin-memory': 'memory',
  '@a5/plugin-diff-engine': 'diff-engine',
  '@a5/plugin-autodream': 'autodream',
  '@a5/plugin-workspace-wiki': 'workspace-wiki',
  '@a5/plugin-clock': 'clock',
};

export interface RuntimeLayout {
  backendRoot: string;
  coreEntry: string;
  plugins: Record<BuiltInPluginName, string>;
}

export interface RuntimePluginSpec {
  name: string;
  importSpec: string;
  expectedName?: string;
}

export function resolveRuntimeLayout(metaUrl: string): RuntimeLayout {
  const entry = fileURLToPath(metaUrl);
  const entryDirectory = path.dirname(entry);
  const backendRoot = findDevelopmentBackendRoot(entryDirectory);
  return {
    backendRoot,
    coreEntry: path.join(backendRoot, 'harness', 'dist', 'main.js'),
    plugins: Object.fromEntries(
      BUILT_IN_PLUGIN_NAMES.map((name) => [
        name,
        path.join(
          backendRoot,
          'plugins',
          PLUGIN_SOURCE_DIRECTORIES[name],
          'dist',
          'index.js',
        ),
      ]),
    ) as Record<BuiltInPluginName, string>,
  };
}

export function runtimePluginImportSpec(
  layout: RuntimeLayout,
  name: BuiltInPluginName,
): string {
  return pathToFileURL(layout.plugins[name]).href;
}

export function resolveRuntimePluginSpec(
  layout: RuntimeLayout,
  name: string,
): RuntimePluginSpec {
  if (isBuiltInPluginName(name)) {
    return {
      name,
      importSpec: runtimePluginImportSpec(layout, name),
      expectedName: name.slice('@a5/plugin-'.length),
    };
  }
  return { name, importSpec: name };
}

export function runtimePluginHostCommand(layout: RuntimeLayout): {
  entry: string;
} {
  return {
    entry: path.join(
      layout.backendRoot,
      'harness',
      'dist',
      'plugin-host',
      'main.js',
    ),
  };
}

function isBuiltInPluginName(name: string): name is BuiltInPluginName {
  return (BUILT_IN_PLUGIN_NAMES as readonly string[]).includes(name);
}

function findDevelopmentBackendRoot(start: string): string {
  let current = start;
  for (let depth = 0; depth < 8; depth += 1) {
    if (
      existsSync(path.join(current, 'harness', 'package.json')) &&
      existsSync(path.join(current, 'plugins'))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  // Preserve the development harness/dist/main.js assumption as the final
  // fallback so diagnostic/version paths remain non-throwing.
  return path.resolve(start, '..', '..');
}
