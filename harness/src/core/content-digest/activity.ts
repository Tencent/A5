// Source-owned Content Digest results.
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { sanitizeActivityFailure, type SemanticActivityWorkUnitV1, type ToolResult } from '@a5/sdk';
import { atomicWriteJson } from '../../shared/atomic-write.js';
import { envPositiveInt } from '../../shared/env.js';
import { KeyedSerialQueue } from '../../shared/with-timeout.js';
import { canonicalWebpageUrl } from '../../aci/sources/webpage/cache.js';

const DAY_MS = 86_400_000;
// Maximum source IDs returned in one Activity target / collection page.
export const DIGEST_SOURCE_PAGE_SIZE = 1000;
const MAX_CONTEXT_CHARS = 160;
type PageMode = 'full' | 'digest' | 'prefix';
interface PageResult { order: number; nodeId?: string; mode?: PageMode }
export interface DigestActivityRecord {
  id: string;
  parent_run_id: string;
  turn_id: string;
  started_at: string;
  finished_at: string;
  context: string;
  page_count: number;
  full_count: number;
  summarized_count: number;
  fallback_count: number;
  failed_count: number;
  node_ids: string[];
}

/** Lives only for this turn: no pending record can survive a process crash. */
export class ContentDigestTurn {
  private readonly pages = new Map<string, PageResult>();
  private sequence = 0;
  private context = '';
  private readonly pageWrites = new KeyedSerialQueue<string>();
  private readonly attempts = new Map<string, { key: string; order: number }>();
  private readonly startedAt = new Date().toISOString();

  constructor(private readonly runId: string, private readonly turnId: string) {}

  async track<T extends ToolResult>(
    name: string,
    args: Record<string, unknown>,
    execute: () => Promise<T>,
    toolUseId?: string,
  ): Promise<T> {
    if (name !== 'web_fetch') return execute();
    const key = this.pageKey(name, args);
    if (!key) return execute();
    const reserved = toolUseId ? this.attempts.get(toolUseId) : undefined;
    if (toolUseId) this.attempts.delete(toolUseId);
    const order = reserved?.key === key ? reserved.order : ++this.sequence;
    if (!reserved || reserved.key !== key) this.pages.set(key, { order });
    if (!this.context && typeof args['goal'] === 'string') {
      this.context = sanitizeActivityFailure(
        sanitizeActivityFailure(args['goal'], '').slice(0, MAX_CONTEXT_CHARS).trim(), '',
      );
    }
    const run = async (): Promise<T> => {
      const result = await execute();
      if (this.pages.get(key)?.order === order && result.type === 'ok') {
        const content = result.content;
        if (content && typeof content === 'object' && !Array.isArray(content)) {
          const value = content as Record<string, unknown>;
          const nodeId = value['aci_node_id'];
          const mode = value['content_mode'];
          if (typeof nodeId === 'string' && nodeId.startsWith('webpage:') &&
              (mode === 'full' || mode === 'digest' || mode === 'prefix')) {
            this.pages.set(key, { order, nodeId, mode });
          }
        }
      }
      return result;
    };
    // Engine reservations are queued before asynchronous dispatch preparation.
    // Direct builtin callers still get the same per-page serialization here.
    return reserved?.key === key ? run() : this.pageWrites.run(key, run);
  }

  queueExecution<T>(name: string, args: Record<string, unknown>, execute: () => Promise<T>): Promise<T> {
    const key = this.pageKey(name, args);
    return key ? this.pageWrites.run(key, execute) : execute();
  }

  reserve(toolUseId: string, name: string, args: Record<string, unknown>): void {
    const key = this.pageKey(name, args);
    if (!key) return;
    const order = ++this.sequence;
    this.attempts.set(toolUseId, { key, order });
    this.pages.set(key, { order });
  }

  private pageKey(name: string, args: Record<string, unknown>): string | null {
    if (name !== 'web_fetch') return null;
    const raw = args['url'];
    try {
      return createHash('sha256').update(canonicalWebpageUrl(typeof raw === 'string' ? raw : '')).digest('hex');
    } catch { return null; }
  }

  finish(now = new Date().toISOString()): DigestActivityRecord | null {
    const pages = [...this.pages.values()];
    const saved = pages.filter((page) => page.nodeId);
    if (!saved.length) return null;
    return {
      id: `content-digest:${this.runId}:${this.turnId}`,
      parent_run_id: this.runId,
      turn_id: this.turnId,
      started_at: this.startedAt,
      finished_at: now,
      context: this.context,
      page_count: pages.length,
      full_count: saved.filter((page) => page.mode === 'full').length,
      summarized_count: saved.filter((page) => page.mode === 'digest').length,
      fallback_count: saved.filter((page) => page.mode === 'prefix').length,
      failed_count: pages.length - saved.length,
      node_ids: [...new Set(saved.map((page) => page.nodeId!))],
    };
  }
}

/** One serialized, atomic, bounded snapshot owned by the workspace source. */
export class ContentDigestActivityStore {
  private readonly file: string;
  private tail: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(workspaceRoot: string) {
    this.file = path.join(workspaceRoot, '.a5', 'content-digest', 'activity.json');
  }

  save(record: DigestActivityRecord): Promise<void> {
    return this.serial(async () => {
      if (!validRecord(record)) throw new Error('Invalid Content Digest activity record');
      const records = await this.read();
      const next = this.retained([...records.filter((item) => item.id !== record.id), record]);
      await atomicWriteJson(this.file, { schema_version: 1, records: next }, { mode: 0o600 });
    });
  }

  list(workspaceId: string): Promise<SemanticActivityWorkUnitV1[]> {
    return this.serial(async () => {
      const records = await this.read();
      const retained = this.retained(records);
      if (retained.length !== records.length) {
        await atomicWriteJson(this.file, { schema_version: 1, records: retained }, { mode: 0o600 });
      }
      return retained.map((record) => projectRecord(workspaceId, record));
    });
  }

  sources(id: string, cursor: number, limit: number): Promise<{
    node_ids: string[]; total: number; next_cursor?: number;
  } | null> {
    return this.serial(async () => {
      const record = this.retained(await this.read()).find((item) => item.id === id);
      if (!record) return null;
      const nodeIds = record.node_ids.slice(cursor, cursor + limit);
      const next = cursor + nodeIds.length;
      return {
        node_ids: nodeIds, total: record.node_ids.length,
        ...(next < record.node_ids.length ? { next_cursor: next } : {}),
      };
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.tail;
  }

  private async read(): Promise<DigestActivityRecord[]> {
    let raw: string;
    try { raw = await fs.readFile(this.file, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const data = JSON.parse(raw) as { schema_version?: unknown; records?: unknown };
    if (data?.schema_version !== 1 || !Array.isArray(data.records) ||
        !data.records.every(validRecord) || new Set(data.records.map((r) => r.id)).size !== data.records.length) {
      throw new Error('Invalid Content Digest activity snapshot');
    }
    return data.records;
  }

  private retained(records: DigestActivityRecord[]): DigestActivityRecord[] {
    const days = envPositiveInt('A5_CONTENT_DIGEST_ACTIVITY_RETENTION_DAYS') ?? 30;
    const limit = envPositiveInt('A5_CONTENT_DIGEST_ACTIVITY_MAX_RECORDS') ?? 1000;
    const cutoff = Date.now() - days * DAY_MS;
    return records.filter((record) => Date.parse(record.finished_at) >= cutoff)
      .sort((a, b) => b.finished_at.localeCompare(a.finished_at) || a.id.localeCompare(b.id))
      .slice(0, limit);
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Content Digest activity source is closed'));
    const next = this.tail.then(operation);
    this.tail = next.then(() => undefined, () => undefined);
    return next;
  }
}

function validRecord(value: unknown): value is DigestActivityRecord {
  if (!value || typeof value !== 'object') return false;
  const r = value as DigestActivityRecord;
  const counts = [r.page_count, r.full_count, r.summarized_count, r.fallback_count, r.failed_count];
  return typeof r.parent_run_id === 'string' && r.parent_run_id.length > 0 && r.parent_run_id.length <= 160 &&
    typeof r.turn_id === 'string' && r.turn_id.length > 0 && r.turn_id.length <= 160 &&
    r.id === `content-digest:${r.parent_run_id}:${r.turn_id}` && r.id.length <= 240 &&
    typeof r.started_at === 'string' && Number.isFinite(Date.parse(r.started_at)) &&
    typeof r.finished_at === 'string' && Number.isFinite(Date.parse(r.finished_at)) &&
    typeof r.context === 'string' && r.context.length <= MAX_CONTEXT_CHARS && sanitizeActivityFailure(r.context, '') === r.context &&
    counts.every((count) => Number.isSafeInteger(count) && count >= 0) &&
    r.page_count > r.failed_count &&
    r.page_count === r.full_count + r.summarized_count + r.fallback_count + r.failed_count &&
    Array.isArray(r.node_ids) && r.node_ids.length > 0 && r.node_ids.length <= r.page_count - r.failed_count &&
    r.node_ids.every((id) => typeof id === 'string' && id.startsWith('webpage:') && id.length <= 104) &&
    new Set(r.node_ids).size === r.node_ids.length;
}

function projectRecord(workspaceId: string, r: DigestActivityRecord): SemanticActivityWorkUnitV1 {
  const saved = r.page_count - r.failed_count;
  const details = [
    `${r.full_count} full text`,
    `${r.summarized_count} summarized`,
    ...(r.fallback_count ? [`${r.fallback_count} not summarized; originals saved`] : []),
    ...(r.failed_count ? [`${r.failed_count} could not be fetched or saved`] : []),
  ].join(' · ');
  return {
    schema_version: 1,
    workspace_id: workspaceId,
    identity: { authority: 'content-digest', id: r.id },
    kind: 'content_digest',
    display: {
      title: { code: 'activity.webpagesCollected', params: { count: saved } },
      summary: { code: r.context ? 'activity.collectionGoal' : 'activity.webpagesSaved',
        params: r.context ? { goal: r.context } : { count: saved, total: r.page_count } },
      outcome: { code: r.context ? 'activity.digestOutcomeGoal' : 'activity.digestOutcome', params: {
        full: r.full_count, summarized: r.summarized_count, fallback: r.fallback_count,
        failed: r.failed_count, ...(r.context ? { goal: r.context } : {}),
      } },
    },
    title: `Collected ${saved} webpage${saved === 1 ? '' : 's'}`,
    summary: r.context ? `For ${r.context}` : `Saved ${saved} of ${r.page_count} webpages to Context`,
    state: 'completed',
    outcome: { code: r.failed_count ? 'partial' : 'completed', summary: r.context ? `For ${r.context} · ${details}` : details },
    started_at: r.started_at,
    finished_at: r.finished_at,
    lifecycle_run_id: r.parent_run_id,
    target: {
      kind: 'context', node_ids: r.node_ids.slice(0, DIGEST_SOURCE_PAGE_SIZE),
      ...(r.node_ids.length > DIGEST_SOURCE_PAGE_SIZE ? { content_digest_id: r.id } : {}),
    },
    durability: 'source_durable',
  };
}
