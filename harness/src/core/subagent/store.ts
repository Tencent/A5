import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { atomicWriteJson } from '../../shared/atomic-write.js';
import { KeyedSerialQueue } from '../../shared/with-timeout.js';
import {
  isSubagentTerminal,
  type SubagentAdmissionReceipt,
  type SubagentRunRecord,
} from './types.js';
import type { SessionType } from '../session/types.js';

export class SubagentStore {
  private readonly locks = new KeyedSerialQueue<string>();

  constructor(
    private readonly workspaceRoot: string,
    readonly parentSessionId: string,
    private readonly parentSessionType: SessionType,
    private readonly reportMaintenanceError?: (
      error: unknown,
      phase: 'index_rebuild' | 'journal_cleanup',
    ) => void | Promise<void>,
  ) {}

  async readReceipt(
    parentRunId: string,
    toolCallId: string,
  ): Promise<SubagentAdmissionReceipt | null> {
    return readJson<SubagentAdmissionReceipt>(
      this.receiptPath(parentRunId, toolCallId),
    );
  }

  async writeDenied(receipt: SubagentAdmissionReceipt): Promise<void> {
    await this.locks.run('admission', async () => {
      const existing = await this.readReceipt(
        receipt.parent_run_id,
        receipt.spawn_tool_call_id,
      );
      // Admission receipts are immutable final decisions. In particular, a
      // late failure handler must never replace an already-admitted authority
      // with a denied replay result.
      if (existing) return;
      await atomicWriteJson(
        this.receiptPath(receipt.parent_run_id, receipt.spawn_tool_call_id),
        receipt,
      );
    });
  }

  /**
   * Journaled two-file commit. The journal makes a crash between the record
   * and receipt renames recoverable without ever inventing a second child.
 */
  async commitAdmission(
    receipt: SubagentAdmissionReceipt,
    record: SubagentRunRecord,
  ): Promise<void> {
    await this.locks.run('admission', async () => {
      const journal = path.join(this.root, `.admission-${receiptFileName(
        receipt.parent_run_id,
        receipt.spawn_tool_call_id,
      )}.json`);
      await atomicWriteJson(journal, { schema_version: 1, receipt, record });
      await atomicWriteJson(this.recordPath(record.run_id), record);
      await atomicWriteJson(
        this.receiptPath(receipt.parent_run_id, receipt.spawn_tool_call_id),
        receipt,
      );
      // The record + admitted receipt above are the authority/commit point.
      // index.json is derived and the journal is only recovery scaffolding;
      // neither may turn an already-admitted child into an apparent failure.
      try {
        await this.rebuildIndex();
      } catch (error) {
        await this.reportMaintenance(error, 'index_rebuild');
        return;
      }
      try {
        await fs.rm(journal, { force: true });
      } catch (error) {
        await this.reportMaintenance(error, 'journal_cleanup');
      }
    });
  }

  async recoverAdmissionJournals(): Promise<void> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const name of entries.filter((entry) => entry.startsWith('.admission-'))) {
      const file = path.join(this.root, name);
      const journal = await readJson<{
        receipt: SubagentAdmissionReceipt;
        record: SubagentRunRecord;
      }>(file);
      if (!journal) continue;
      const [existingReceipt, existingRecord] = await Promise.all([
        this.readReceipt(
          journal.receipt.parent_run_id,
          journal.receipt.spawn_tool_call_id,
        ),
        this.get(journal.record.run_id),
      ]);
      // A receipt is the admission commit point, and a terminal record is
      // later durable evidence. Either makes the original admitting snapshot
      // in this journal obsolete; replaying it would roll state backward.
      if (
        existingReceipt ||
        (existingRecord && isSubagentTerminal(existingRecord.status))
      ) {
        await fs.rm(file, { force: true });
        continue;
      }
      await atomicWriteJson(this.recordPath(journal.record.run_id), journal.record);
      await atomicWriteJson(
        this.receiptPath(
          journal.receipt.parent_run_id,
          journal.receipt.spawn_tool_call_id,
        ),
        journal.receipt,
      );
      await fs.rm(file, { force: true });
    }
    await this.rebuildIndex();
  }

  async get(runId: string): Promise<SubagentRunRecord | null> {
    return readJson<SubagentRunRecord>(this.recordPath(runId));
  }

  async update(
    runId: string,
    mutate: (record: SubagentRunRecord) => SubagentRunRecord,
  ): Promise<SubagentRunRecord> {
    return this.locks.run(`record:${runId}`, async () => {
      const current = await this.get(runId);
      if (!current) throw new Error(`sub-agent record not found: ${runId}`);
      const next = mutate(structuredClone(current));
      await atomicWriteJson(this.recordPath(runId), next);
      return next;
    });
  }

  /**
   * Serialize the durable completion record and its in-memory delivery side
   * effects for every child owned by this parent session.
 */
  async withCompletionDelivery<T>(operation: () => Promise<T>): Promise<T> {
    return this.locks.run('completion-events', operation);
  }

  /**
   * Allocate from the durable event records while the caller holds the parent
   * completion-delivery lock. Gaps are harmless; reusing an order is not.
 */
  async nextCompletionSequence(): Promise<number> {
    const records = await this.list();
    const current = records.reduce((maximum, record) => {
      const sequence = record.completion_event?.delivery_sequence;
      return Number.isSafeInteger(sequence) && sequence! > maximum
        ? sequence!
        : maximum;
    }, 0);
    return current + 1;
  }

  /**
   * Serialize terminal result completion marker as one record write.
   * A retry observes the already-terminal record and cannot create a second
   * event identity for the same child run.
 */
  async commitTerminal(
    runId: string,
    mutate: (record: SubagentRunRecord) => SubagentRunRecord,
  ): Promise<SubagentRunRecord> {
    return this.locks.run(`record:${runId}`, async () => {
      const current = await this.get(runId);
      if (!current) throw new Error(`sub-agent record not found: ${runId}`);
      if (isSubagentTerminal(current.status)) return current;
      const next = mutate(structuredClone(current));
      await atomicWriteJson(this.recordPath(runId), next);
      return next;
    });
  }

  async list(): Promise<SubagentRunRecord[]> {
    let entries: string[];
    try {
      entries = await fs.readdir(this.recordsDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const records = await Promise.all(
      entries
        .filter((name) => name.endsWith('.json'))
        .map((name) => readJson<SubagentRunRecord>(path.join(this.recordsDir, name))),
    );
    return records
      .filter((record): record is SubagentRunRecord => record !== null)
      .sort(
        (a, b) =>
          b.created_at.localeCompare(a.created_at) ||
          b.run_id.localeCompare(a.run_id),
      );
  }

  async rebuildIndex(): Promise<void> {
    const records = await this.list();
    await atomicWriteJson(this.indexPath, {
      schema_version: 1,
      run_ids: records.map((record) => record.run_id),
      updated_at: new Date().toISOString(),
    });
  }

  private get root(): string {
    return path.join(
      this.workspaceRoot,
      '.a5',
      'sessions',
      this.parentSessionType,
      this.parentSessionId,
      'subagents',
    );
  }

  private get recordsDir(): string {
    return path.join(this.root, 'records');
  }

  private get indexPath(): string {
    return path.join(this.root, 'index.json');
  }

  private recordPath(runId: string): string {
    return path.join(this.recordsDir, `${safeRunId(runId)}.json`);
  }

  private receiptPath(parentRunId: string, toolCallId: string): string {
    return path.join(
      this.root,
      'receipts',
      receiptFileName(parentRunId, toolCallId),
    );
  }

  private async reportMaintenance(
    error: unknown,
    phase: 'index_rebuild' | 'journal_cleanup',
  ): Promise<void> {
    if (this.reportMaintenanceError) {
      try {
        await this.reportMaintenanceError(error, phase);
        return;
      } catch (reportError) {
        try {
          process.stderr.write(
            `[subagent-store] maintenance error reporter failed: ${String(reportError)}; original: ${String(error)}\n`,
          );
        } catch {
          // stderr unavailable
        }
        return;
      }
    }
    try {
      process.stderr.write(
        `[subagent-store] ${phase} deferred: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
      );
    } catch {
      // stderr unavailable
    }
  }
}

function receiptFileName(parentRunId: string, toolCallId: string): string {
  return `${createHash('sha256')
    .update(parentRunId)
    .update('\0')
    .update(toolCallId)
    .digest('hex')}.json`;
}

function safeRunId(runId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(runId)) throw new Error('invalid sub-agent run id');
  return runId;
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
