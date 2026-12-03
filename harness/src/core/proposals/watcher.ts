// InboxWatcher — fs.watch on `.a5/proposals/inbox/` per workspace.
//
// Hard-cutover compatibility watcher. New writers never use this
// directory; the watcher only detects an unexpected legacy file so Core can
// emit an invalidation and clients can pull the normalized legacy overlay.

import * as path from 'node:path';
import * as fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import { EventEmitter } from 'node:events';

const INBOX_REL = '.a5/proposals/inbox';
const DEBOUNCE_MS = 200;

export interface ProposalNotification {
  workspaceId: string;
  proposal: Record<string, unknown>;
}

export interface InboxWatcherEvents {
  created: (n: ProposalNotification) => void;
}

export class InboxWatcher extends EventEmitter {
  private watcher: fs.FSWatcher | null = null;
  private debounceTimers = new Map<string, NodeJS.Timeout>();
  /** Files we've already announced — avoids duplicate invalidations. */
  private seen = new Set<string>();
  private started = false;

  constructor(
    public readonly workspaceRoot: string,
    public readonly workspaceId: string,
  ) {
    super();
  }

  async start(): Promise<void> {
    if (this.started) return;
    const dir = path.join(this.workspaceRoot, INBOX_REL);
    await fsp.mkdir(dir, { recursive: true });
    // Pre-seed seen[] with current contents so a freshly-restored workspace
    // doesn't replay every old proposal as new.
    try {
      const existing = await fsp.readdir(dir);
      for (const name of existing) {
        if (name.endsWith('.json')) this.seen.add(name);
      }
    } catch {
      /* dir was just created above; readdir failures are benign */
    }
    this.watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
      if (typeof filename !== 'string') return;
      if (!filename.endsWith('.json')) return;
      const existing = this.debounceTimers.get(filename);
      if (existing) clearTimeout(existing);
      this.debounceTimers.set(
        filename,
        setTimeout(() => {
          this.debounceTimers.delete(filename);
          void this.maybeAnnounce(dir, filename);
        }, DEBOUNCE_MS),
      );
    });
    this.watcher.on('error', () => {
      /* best-effort watcher */
    });
    this.started = true;
  }

  private async maybeAnnounce(dir: string, filename: string): Promise<void> {
    if (this.seen.has(filename)) return;
    let raw: string;
    try {
      raw = await fsp.readFile(path.join(dir, filename), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; // moved before we got to it
      return;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    this.seen.add(filename);
    this.emit('created', {
      workspaceId: this.workspaceId,
      proposal: parsed,
    });
  }

  close(): void {
    this.watcher?.close();
    this.watcher = null;
    for (const t of this.debounceTimers.values()) clearTimeout(t);
    this.debounceTimers.clear();
    this.removeAllListeners();
  }

  // Typed event hooks (override Node's loose typing).
  override on<E extends keyof InboxWatcherEvents>(event: E, listener: InboxWatcherEvents[E]): this;
  override on(event: string | symbol, listener: (...args: unknown[]) => void): this;
  override on(event: string | symbol, listener: (...args: unknown[]) => void): this {
    return super.on(event, listener);
  }

  override emit<E extends keyof InboxWatcherEvents>(event: E, payload: ProposalNotification): boolean;
  override emit(event: string | symbol, ...args: unknown[]): boolean;
  override emit(event: string | symbol, ...args: unknown[]): boolean {
    return super.emit(event, ...args);
  }
}
