// SourceMultiplexer — runs inside the pluginHost child.
//
// Owns the live `SourceSubscription` handles for every registered source. On
// each subscribe callback, forward the event to the main process via
// `main/emit_source_event` (a notification, not a request — emission is
// fire-and-forget; ordering is preserved by Node's IPC channel).

import type { SourceContract, SourceEvent } from '@a5/sdk';
import { shortId } from '../../shared/ids.js';

export interface MultiplexerDeps {
  /** Bound to the IPC channel's `notify` for `main/emit_source_event`. */
  notifyEvent: (sourceType: string, event: SourceEvent) => void;
  /** Bound to `main/get_source_seq` IPC. */
  fetchSinceSeq: (sourceType: string) => Promise<number | undefined>;
  log?: (level: 'warn' | 'error', message: string, fields?: Record<string, unknown>) => void;
}

export class SourceMultiplexer {
  private subs = new Map<string, import('@a5/sdk').SourceSubscription>();

  constructor(private readonly deps: MultiplexerDeps) {}

  async addAndStart(contract: SourceContract): Promise<void> {
    if (this.subs.has(contract.type)) return;
    const sinceSeq = await this.deps.fetchSinceSeq(contract.type).catch(() => undefined);
    try {
      const sub = await contract.subscribe(
        (event) => {
          // Best-effort — IPC backpressure failures bubble to channel.failPending.
          try {
            this.deps.notifyEvent(contract.type, event);
          } catch (err) {
            this.deps.log?.('error', 'source emit failed', {
              source_type: contract.type,
              error_message: (err as Error).message,
            });
          }
        },
        sinceSeq,
      );
      this.subs.set(contract.type, sub);
    } catch (err) {
      this.deps.log?.('warn', 'source subscribe failed', {
        source_type: contract.type,
        error_message: (err as Error).message,
      });
    }
  }

  async stopAll(): Promise<void> {
    const closes = [...this.subs.values()].map((sub) =>
      sub.close().catch(() => { /* best-effort */ }),
    );
    this.subs.clear();
    await Promise.all(closes);
  }

  /** Quick helper used by callers that want a unique source id per session. */
  static newSourceInstanceId(): string {
    return shortId();
  }
}
