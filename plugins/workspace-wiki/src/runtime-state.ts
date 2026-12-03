import type { WikiForegroundSnapshot, WorkspaceWikiJob } from './schemas.js';

export interface ActiveWikiRun {
  workspaceRoot: string;
  workspaceId: string;
  staging: string;
  job: WorkspaceWikiJob;
  foreground?: WikiForegroundSnapshot;
}

const active = new Map<string, ActiveWikiRun>();
export interface ActiveInteractiveWikiEdit {
  workspaceRoot: string;
  workspaceId: string;
  sessionId: string;
  staging: string;
  job: WorkspaceWikiJob;
  baseSourceCommit: string;
}

const interactiveEdits = new Map<string, ActiveInteractiveWikiEdit>();

function interactiveKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}\u0000${sessionId}`;
}

export function wikiRunReason(job: WorkspaceWikiJob): string {
  const kind = job.trigger === 'turn'
    ? 'turn-maintenance'
    : job.trigger === 'manual'
      ? 'manual-reconcile'
      : 'autodream-reconcile';
  return `workspace-wiki.${kind}:${job.id}`;
}

function runKey(workspaceId: string, jobId: string): string {
  return `${workspaceId}\u0000${jobId}`;
}

export function setActiveWikiRun(run: ActiveWikiRun): void {
  active.set(runKey(run.workspaceId, run.job.id), run);
}
export function activeWikiRun(workspaceId: string, jobId: string): ActiveWikiRun | null {
  return active.get(runKey(workspaceId, jobId)) ?? null;
}
export function clearActiveWikiRun(workspaceId: string, jobId: string): void {
  active.delete(runKey(workspaceId, jobId));
}
export function activeWikiRunIds(workspaceId: string): string[] {
  const ids: string[] = [];
  for (const run of active.values()) {
    if (run.workspaceId === workspaceId) ids.push(run.job.id);
  }
  return ids.sort();
}

export function setActiveInteractiveWikiEdit(edit: ActiveInteractiveWikiEdit): void {
  interactiveEdits.set(interactiveKey(edit.workspaceId, edit.sessionId), edit);
}

export function activeInteractiveWikiEdit(
  workspaceId: string,
  sessionId: string,
): ActiveInteractiveWikiEdit | null {
  return interactiveEdits.get(interactiveKey(workspaceId, sessionId)) ?? null;
}

export function clearActiveInteractiveWikiEdit(
  workspaceId: string,
  sessionId: string,
  jobId?: string,
): void {
  const key = interactiveKey(workspaceId, sessionId);
  if (!jobId || interactiveEdits.get(key)?.job.id === jobId) {
    interactiveEdits.delete(key);
  }
}
