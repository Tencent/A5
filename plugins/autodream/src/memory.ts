// memory dir resolvers.
//
// Change detection used to live here as mtime-vs-basetime gathering. That has
// been replaced by the git baseline in `git-memory.ts`. The remaining helpers
// are simple path resolvers shared between coordinator, prompts, and tests.

import * as os from 'node:os';
import * as path from 'node:path';

export function userMemoryDir(): string {
  const xdg = process.env['XDG_CONFIG_HOME'];
  if (xdg) return path.join(xdg, 'a5', 'memory');
  return path.join(os.homedir(), '.config', 'a5', 'memory');
}

export function workspaceMemoryDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.a5', 'memory');
}
