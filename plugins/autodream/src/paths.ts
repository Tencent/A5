// Daemon-global paths for Autodream.

import * as os from 'node:os';
import * as path from 'node:path';

export const EPOCH_BASETIME = '1970-01-01T00:00:00.000Z';

function xdgConfigA5(): string {
  const xdg = process.env['XDG_CONFIG_HOME'];
  if (xdg) return path.join(xdg, 'a5');
  return path.join(os.homedir(), '.config', 'a5');
}

function autodreamDaemonDir(): string {
  return path.join(xdgConfigA5(), 'plugins', 'autodream');
}

export function coordinatorStatePath(): string {
  return path.join(autodreamDaemonDir(), 'nightly-coordinator.json');
}

export function userMemoryStatePath(): string {
  return path.join(autodreamDaemonDir(), 'user-memory-state.json');
}
