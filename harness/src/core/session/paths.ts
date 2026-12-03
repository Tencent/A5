// Session path helpers — separated to avoid persister ↔ manager circular
// imports.

import * as path from 'node:path';
import type { SessionType } from './types.js';

export function sessionsRoot(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.a5', 'sessions');
}

export function sessionTypeDir(workspaceRoot: string, type: SessionType): string {
  return path.join(sessionsRoot(workspaceRoot), type);
}

export function sessionDir(
  workspaceRoot: string,
  type: SessionType,
  id: string,
): string {
  return path.join(sessionTypeDir(workspaceRoot, type), id);
}

export function deletedSessionsDir(workspaceRoot: string): string {
  return path.join(sessionsRoot(workspaceRoot), '.deleted');
}

export function deletedSessionDir(workspaceRoot: string, id: string): string {
  return path.join(deletedSessionsDir(workspaceRoot), id);
}
