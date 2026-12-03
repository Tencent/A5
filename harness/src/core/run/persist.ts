import * as crypto from 'node:crypto';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { atomicWriteJson } from '../../shared/atomic-write.js';
import { KeyedSerialQueue } from '../../shared/with-timeout.js';
import type { Session } from '../session/persister.js';
import type { ConversationLine } from '../session/types.js';
import type { GuardScope } from '../../react/error/guarded.js';
import {
  isTerminalState,
  type AdmissionJournal,
  type AdmissionReceipt,
  type PersistedRun,
  type RunState,
} from './types.js';
import { proposalSessionDelivery } from '../proposals/session-source.js';

const RUN_FILE = 'run.json';
const ADMITTED_DIR = 'admitted';
const RECEIPTS_DIR = 'run-receipts';

export interface ReceiptQuery {
  status: 'accepted' | 'admission_pending' | 'not_admitted' | 'unknown';
  receipt?: AdmissionReceipt;
}

export interface RunPersistenceOptions {
  reportError?(error: unknown, scope: GuardScope): void | Promise<void>;
}

export interface PendingProposalSessionDelivery {
  request_nonce: string;
  delivery: NonNullable<AdmissionReceipt['proposal_source_delivery']>;
}

export class RunPersistence {
  private readonly receiptWrites = new KeyedSerialQueue<string>();

  constructor(
    public readonly daemonInstanceId: string,
    private readonly receiptRetentionMs: number,
    private readonly options: RunPersistenceOptions = {},
  ) {}

  runPath(session: Session): string {
    return path.join(session.dir, RUN_FILE);
  }

  journalPath(session: Session, runId: string): string {
    return path.join(session.dir, ADMITTED_DIR, `${runId}.json`);
  }

  receiptPath(session: Session, nonce: string): string {
    return path.join(
      session.dir,
      RECEIPTS_DIR,
      `${crypto.createHash('sha256').update(nonce).digest('hex')}.json`,
    );
  }

  async writeJournal(session: Session, journal: AdmissionJournal): Promise<void> {
    await atomicWriteJson(this.journalPath(session, journal.run_id), journal);
  }

  async readJournal(
    session: Session,
    runId: string,
  ): Promise<AdmissionJournal | null> {
    return readJson<AdmissionJournal>(this.journalPath(session, runId));
  }

  async removeJournal(session: Session, runId: string): Promise<void> {
    await fs.rm(this.journalPath(session, runId), { force: true });
  }

  async writeRun(session: Session, run: PersistedRun): Promise<void> {
    await atomicWriteJson(this.runPath(session), run);
  }

  async readRun(session: Session): Promise<PersistedRun | null> {
    return readJson<PersistedRun>(this.runPath(session));
  }

  async removeRun(session: Session): Promise<void> {
    await fs.rm(this.runPath(session), { force: true });
  }

  async createPreparingReceipt(
    session: Session,
    receipt: AdmissionReceipt,
  ): Promise<'created' | 'exists'> {
    const file = this.receiptPath(session, receipt.request_nonce);
    await fs.mkdir(path.dirname(file), { recursive: true });
    let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
    try {
      handle = await fs.open(file, 'wx', 0o600);
      await handle.writeFile(`${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
      await handle.sync();
      return 'created';
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return 'exists';
      throw err;
    } finally {
      await handle?.close();
    }
  }

  async readReceipt(
    session: Session,
    nonce: string,
  ): Promise<AdmissionReceipt | null> {
    const receipt = await readJson<AdmissionReceipt>(
      this.receiptPath(session, nonce),
    );
    if (receipt && receipt.request_nonce !== nonce) {
      throw new Error('run receipt nonce hash collision or storage corruption');
    }
    return receipt;
  }

  async writeReceipt(
    session: Session,
    receipt: AdmissionReceipt,
  ): Promise<void> {
    const file = this.receiptPath(session, receipt.request_nonce);
    await this.receiptWrites.run(file, async () => {
      const current = await readJson<AdmissionReceipt>(file);
      const merged = mergeReceipt(current, receipt);
      await atomicWriteJson(file, merged, { mode: 0o600 });
    });
  }

  async removeReceipt(session: Session, nonce: string): Promise<void> {
    await fs.rm(this.receiptPath(session, nonce), { force: true });
  }

  async queryReceipt(
    session: Session,
    nonce: string,
    requestedDaemonInstanceId?: string,
  ): Promise<ReceiptQuery> {
    const receipt = await this.readReceipt(session, nonce);
    if (receipt?.admission_state === 'accepted') {
      return { status: 'accepted', receipt };
    }
    if (receipt?.admission_state === 'preparing') {
      const journal = await this.readJournal(session, receipt.run_id);
      if (journal) {
        const repaired = { ...receipt, admission_state: 'accepted' as const };
        await this.writeReceipt(session, repaired);
        return { status: 'accepted', receipt: repaired };
      }
      await this.removeReceipt(session, nonce);
    }
    return {
      status:
        requestedDaemonInstanceId === this.daemonInstanceId
          ? 'not_admitted'
          : 'unknown',
    };
  }

  async listPendingProposalDeliveries(
    session: Session,
  ): Promise<PendingProposalSessionDelivery[]> {
    const dir = path.join(session.dir, RECEIPTS_DIR);
    const names = await fs.readdir(dir).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    });
    const out: PendingProposalSessionDelivery[] = [];
    for (const name of names.sort()) {
      if (!name.endsWith('.json')) continue;
      const receipt = await readJson<AdmissionReceipt>(path.join(dir, name));
      const delivery = receipt?.proposal_source_delivery;
      if (!receipt || !delivery || delivery.state !== 'pending') continue;
      out.push({
        request_nonce: receipt.request_nonce,
        delivery: structuredClone(delivery),
      });
    }
    return out;
  }

  async acknowledgeProposalDelivery(
    session: Session,
    nonce: string,
    evidenceId: string,
  ): Promise<void> {
    const receipt = await this.readReceipt(session, nonce);
    const delivery = receipt?.proposal_source_delivery;
    if (!receipt || !delivery) throw new Error('Proposal session delivery receipt is missing');
    if (delivery.state === 'delivered') {
      if (delivery.evidence_id !== evidenceId) {
        throw new Error('Proposal session delivery Evidence identity changed');
      }
      return;
    }
    await this.writeReceipt(session, {
      ...receipt,
      proposal_source_delivery: {
        ...delivery,
        state: 'delivered',
        evidence_id: evidenceId,
      },
    });
  }

  async sweepReceiptRetention(session: Session, now = Date.now()): Promise<void> {
    const dir = path.join(session.dir, RECEIPTS_DIR);
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((err) => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const file = path.join(dir, entry.name);
      let receipt: AdmissionReceipt | null;
      try {
        receipt = await readJson<AdmissionReceipt>(file);
      } catch (error) {
        await this.options.reportError?.(error, {
          kind: 'ipc',
          workspaceId: session.meta.workspace_id,
          sessionId: session.meta.id,
          fields: {
            phase: 'run_receipt_retention_read',
            receipt_path: file,
          },
        });
        continue;
      }
      const endedAt = receipt?.ended_at ? Date.parse(receipt.ended_at) : NaN;
      if (
        receipt &&
        receipt.proposal_source_delivery?.state !== 'pending' &&
        receipt.daemon_instance_id !== this.daemonInstanceId &&
        Number.isFinite(endedAt) &&
        now - endedAt > this.receiptRetentionMs
      ) {
        await fs.rm(file, { force: true });
      }
    }
  }

  async listReceipts(session: Session): Promise<AdmissionReceipt[]> {
    const dir = path.join(session.dir, RECEIPTS_DIR);
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((err) => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    });
    const receipts: AdmissionReceipt[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const receipt = await readJson<AdmissionReceipt>(
        path.join(dir, entry.name),
      );
      if (receipt) receipts.push(receipt);
    }
    return receipts;
  }

  /** One-pass receipt read + retention sweep used only when recovery has work. */
  async inspectReceiptsForRecovery(
    session: Session,
    now = Date.now(),
  ): Promise<AdmissionReceipt[]> {
    const dir = path.join(session.dir, RECEIPTS_DIR);
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((err) => {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    });
    const receipts: AdmissionReceipt[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const file = path.join(dir, entry.name);
      let receipt: AdmissionReceipt | null;
      try {
        receipt = await readJson<AdmissionReceipt>(file);
      } catch (error) {
        await this.options.reportError?.(error, {
          kind: 'ipc',
          workspaceId: session.meta.workspace_id,
          sessionId: session.meta.id,
          fields: {
            phase: 'run_receipt_recovery_read',
            receipt_path: file,
          },
        });
        throw error;
      }
      if (!receipt) continue;
      const endedAt = receipt.ended_at ? Date.parse(receipt.ended_at) : NaN;
      if (
        receipt.proposal_source_delivery?.state !== 'pending' &&
        receipt.daemon_instance_id !== this.daemonInstanceId &&
        Number.isFinite(endedAt) &&
        now - endedAt > this.receiptRetentionMs
      ) {
        await fs.rm(file, { force: true });
        continue;
      }
      receipts.push(receipt);
    }
    return receipts;
  }

}

export async function recoverRunArtifacts(
  session: Session,
  persistence: RunPersistence,
  options: { proposalActivationId?: string | null } = {},
): Promise<{ interrupted: boolean; handledActiveTurn: boolean }> {
  const run = await persistence.readRun(session);
  const journals = await readJournals(session);
  if (!run && journals.length === 0) {
    await persistence.sweepReceiptRetention(session);
    return { interrupted: false, handledActiveTurn: false };
  }

  const artifactRunIds = new Set(journals.map((journal) => journal.run_id));
  if (run) artifactRunIds.add(run.run_id);
  const receipts = await persistence.inspectReceiptsForRecovery(session);
  const receiptsByRunId = new Map(
    receipts.map((receipt) => [receipt.run_id, receipt] as const),
  );
  for (const receipt of receipts) {
    if (
      receipt.admission_state === 'preparing' &&
      !artifactRunIds.has(receipt.run_id)
    ) {
      await persistence.removeReceipt(session, receipt.request_nonce);
    }
  }
  let interrupted = false;
  let handledActiveTurn = false;
  const artifacts = new Map(
    journals.map((journal) => [journal.run_id, journal] as const),
  );
  if (run) {
    const fromRun = runToJournal(run);
    const journal = artifacts.get(run.run_id);
    artifacts.set(run.run_id, {
      ...journal,
      ...fromRun,
      ...(journal?.user_text !== undefined
        ? { user_text: journal.user_text }
        : {}),
      ...(journal?.display_text !== undefined
        ? { display_text: journal.display_text }
        : {}),
      ...(journal?.display_context !== undefined
        ? { display_context: journal.display_context }
        : {}),
    });
  }

  const needsConversation = [...artifacts.values()].some((artifact) => {
    const receipt = receiptsByRunId.get(artifact.run_id);
    if (terminalAuthority(artifact.state, receipt?.state)) return false;
    return (
      artifact.kind === 'prompt' ||
      (artifact.turn_id !== null &&
        session.meta.active_turn?.turn_id === artifact.turn_id)
    );
  });
  const lines = needsConversation
    ? await session.loadCurrentMessages()
    : [];

  for (const artifact of artifacts.values()) {
    const receipt = artifact.request_nonce
      ? receiptsByRunId.get(artifact.run_id) ??
        (await persistence.readReceipt(session, artifact.request_nonce))
      : null;
    const terminalState = terminalAuthority(artifact.state, receipt?.state);

    if (terminalState) {
      if (artifact.request_nonce) {
        const endedAt =
          artifact.ended_at ?? receipt?.ended_at ?? new Date().toISOString();
        const needsProposalDelivery =
          terminalState === 'completed' &&
          artifact.kind === 'prompt' &&
          artifact.turn_id !== null &&
          !receipt?.proposal_source_delivery;
        if (needsProposalDelivery && !options.proposalActivationId) {
          throw new Error(
            'cannot repair completed prompt receipt while Proposal source is unavailable',
          );
        }
        await persistence.writeReceipt(session, {
          request_nonce: artifact.request_nonce,
          run_id: artifact.run_id,
          daemon_instance_id:
            receipt?.daemon_instance_id ?? persistence.daemonInstanceId,
          admitted_at: receipt?.admitted_at ?? artifact.admitted_at,
          admission_state: 'accepted',
          state: terminalState,
          ended_at: endedAt,
          stop_reason: artifact.stop_reason ?? receipt?.stop_reason ?? null,
          ...(artifact.result ?? receipt?.result
            ? { result: artifact.result ?? receipt?.result }
            : {}),
          ...(receipt?.proposal_source_delivery
            ? { proposal_source_delivery: receipt.proposal_source_delivery }
            : needsProposalDelivery
              ? {
                  proposal_source_delivery: proposalSessionDelivery({
                    activationId: options.proposalActivationId!,
                    workspaceId: session.meta.workspace_id,
                    sessionId: session.meta.id,
                    turnId: artifact.turn_id!,
                    runId: artifact.run_id,
                    occurredAt: endedAt,
                    journal: artifact,
                  }),
                }
              : {}),
        });
      }
      if (
        artifact.turn_id &&
        session.meta.active_turn?.turn_id === artifact.turn_id
      ) {
        session.meta.active_turn = undefined;
        await session.saveMeta();
        handledActiveTurn = true;
      }
      await persistence.removeJournal(session, artifact.run_id);
      if (run?.run_id === artifact.run_id) await persistence.removeRun(session);
      continue;
    }

    const turnId = artifact.turn_id;
    const userAlreadyPersisted =
      turnId !== null && lines.some((line) => line.turn_id === turnId && line.role === 'user');
    const noticeExists = lines.some(
      (line) =>
        line._synthetic === 'interrupted_notice' &&
        line.recovery?.run_id === artifact.run_id,
    );
    const isPrompt = artifact.kind === 'prompt';
    const sentinelMatches =
      turnId !== null && session.meta.active_turn?.turn_id === turnId;
    const shouldWriteNotice =
      !noticeExists &&
      (sentinelMatches || (isPrompt && !userAlreadyPersisted));
    if (shouldWriteNotice) {
      const notice: ConversationLine = {
        role: 'assistant',
        content: [{ type: 'text', text: '' }],
        turn_id: turnId ?? artifact.run_id,
        written_at: new Date().toISOString(),
        _synthetic: 'interrupted_notice',
        recovery: {
          run_id: artifact.run_id,
          ...(artifact.request_nonce
            ? { request_nonce: artifact.request_nonce }
            : {}),
          interrupted_while: artifact.state === 'waiting_for_user'
            ? 'waiting_for_user'
            : sentinelMatches
              ? 'running'
              : 'admitted',
          ...(artifact.user_text ? { user_text: artifact.user_text } : {}),
        },
      };
      await session.appendMessage(notice);
      lines.push(notice);
      interrupted = true;
    }

    if (artifact.request_nonce) {
      await persistence.writeReceipt(session, {
        request_nonce: artifact.request_nonce,
        run_id: artifact.run_id,
        daemon_instance_id:
          receipt?.daemon_instance_id ?? persistence.daemonInstanceId,
        admitted_at: receipt?.admitted_at ?? artifact.admitted_at,
        admission_state: 'accepted',
        state: 'failed',
        ended_at: new Date().toISOString(),
        stop_reason: 'daemon_restart_interrupted',
      });
    }
    if (
      turnId &&
      session.meta.active_turn?.turn_id === turnId
    ) {
      session.meta.active_turn = undefined;
      await session.saveMeta();
      handledActiveTurn = true;
      if (shouldWriteNotice) interrupted = true;
    }
    await persistence.removeJournal(session, artifact.run_id);
    if (run?.run_id === artifact.run_id) await persistence.removeRun(session);
  }

  return { interrupted, handledActiveTurn };
}

async function readJournals(session: Session): Promise<AdmissionJournal[]> {
  const dir = path.join(session.dir, ADMITTED_DIR);
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  });
  const out: AdmissionJournal[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const journal = await readJson<AdmissionJournal>(path.join(dir, entry.name));
    if (journal) out.push(journal);
  }
  return out;
}

function runToJournal(run: PersistedRun): AdmissionJournal {
  return {
    run_id: run.run_id,
    kind: run.kind,
    state: run.state,
    admitted_at: run.started_at,
    ...(run.request_nonce ? { request_nonce: run.request_nonce } : {}),
    daemon_instance_id: '',
    turn_id: run.turn_id,
    ...(run.ended_at ? { ended_at: run.ended_at } : {}),
    ...(run.stop_reason ? { stop_reason: run.stop_reason } : {}),
    ...(run.result ? { result: run.result } : {}),
  };
}

function terminalAuthority(
  artifactState: RunState,
  receiptState: RunState | undefined,
): RunState | null {
  if (isTerminalState(artifactState)) return artifactState;
  if (receiptState && isTerminalState(receiptState)) return receiptState;
  return null;
}

function mergeReceipt(
  current: AdmissionReceipt | null,
  next: AdmissionReceipt,
): AdmissionReceipt {
  if (!current) return next;
  if (
    current.request_nonce !== next.request_nonce ||
    current.run_id !== next.run_id
  ) {
    throw new Error('run receipt identity changed during serialized update');
  }

  const currentTerminal = isTerminalState(current.state);
  const nextTerminal = isTerminalState(next.state);
  if (currentTerminal && !nextTerminal) {
    return current;
  }
  if (currentTerminal && nextTerminal && current.state === next.state) {
    return {
      ...current,
      ...next,
      admission_state: 'accepted',
      ended_at: next.ended_at ?? current.ended_at,
      stop_reason: next.stop_reason ?? current.stop_reason,
    };
  }
  if (nextTerminal) {
    // The caller has already established a durable terminal marker. A terminal
    // write therefore repairs any older/nonterminal receipt, including a
    // conflicting terminal receipt logged by the registry recovery path.
    return { ...next, admission_state: 'accepted' };
  }

  const admissionState =
    current.admission_state === 'accepted' ||
    next.admission_state === 'accepted'
      ? 'accepted'
      : 'preparing';
  const state = mergeNonterminalReceiptState(current.state, next.state);
  return {
    ...current,
    ...next,
    admission_state: admissionState,
    state,
    ended_at: null,
    stop_reason: null,
  };
}

function mergeNonterminalReceiptState(
  current: RunState,
  next: RunState,
): RunState {
  if (isTerminalState(current) || isTerminalState(next)) return next;
  if (current === 'finalizing') return current;
  if (current === 'waiting_for_user' && next === 'queued') return current;
  if (current === 'running' && next === 'queued') return current;
  return next;
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}
