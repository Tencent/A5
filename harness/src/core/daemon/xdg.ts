// XDG-style path resolver for A5 user-level files
//
// Layout:
//   $XDG_CONFIG_HOME/a5/        (default: ~/.config/a5/)
//     ├── config.json
//     ├── harness.json          (service discovery; mode 0o600)
//     ├── harness.pid           (single-instance lock)
//     ├── inbox.jsonl
//     └── memory/               (Memory plugin user-level tree)
//
//   ~/.a5/                      (legacy fallback; auto-resolved when present)

import * as os from 'node:os';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';

const A5_DIR = 'a5';
const LEGACY_DIRNAME = '.a5';

/** `$XDG_CONFIG_HOME/a5` (defaults to `~/.config/a5`). */
export function xdgConfigA5(): string {
  const base =
    process.env['XDG_CONFIG_HOME'] ?? path.join(os.homedir(), '.config');
  return path.join(base, A5_DIR);
}

/** `~/.a5/` legacy root. */
export function legacyA5(): string {
  return path.join(os.homedir(), LEGACY_DIRNAME);
}

/**
 * Resolve a user-level path, preferring XDG but falling back to legacy `~/.a5/`
 * when only the legacy path exists. Used for read-side lookups; **writes**
 * should always go through `xdgConfigA5()`.
 */
export async function resolveUserPath(filename: string): Promise<string> {
  const xdg = path.join(xdgConfigA5(), filename);
  const legacy = path.join(legacyA5(), filename);
  if (!(await fileExists(xdg)) && (await fileExists(legacy))) {
    return legacy;
  }
  return xdg;
}

/** Ensure the XDG A5 dir exists (no-op if already there). */
export async function ensureXdgA5Dir(): Promise<string> {
  const dir = xdgConfigA5();
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}
