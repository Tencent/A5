import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';

interface MemoryProposalProvenanceFile {
  version: 1;
  records: Record<string, {
    session_id: string;
    turn_id: string;
    recorded_at: string;
  }>;
}

const writes = new Map<string, Promise<void>>();
const MAX_RECORDS = 4_096;

export function recordWorkspaceMemoryProposalProvenance(input: {
  workspaceRoot: string;
  toolName: 'memory_edit' | 'memory_write' | 'memory_move' | 'memory_delete';
  toolArgs: Record<string, unknown>;
  sessionId: string;
  turnId: string;
}): Promise<void> {
  const previous = writes.get(input.workspaceRoot) ?? Promise.resolve();
  let next!: Promise<void>;
  next = previous
    .catch(() => {})
    .then(() => recordOnce(input))
    .finally(() => {
      if (writes.get(input.workspaceRoot) === next) {
        writes.delete(input.workspaceRoot);
      }
    });
  writes.set(input.workspaceRoot, next);
  return next;
}

async function recordOnce(input: {
  workspaceRoot: string;
  toolName: 'memory_edit' | 'memory_write' | 'memory_move' | 'memory_delete';
  toolArgs: Record<string, unknown>;
  sessionId: string;
  turnId: string;
}): Promise<void> {
  if (input.toolArgs['scope'] !== 'workspace') return;
  const file = path.join(
    input.workspaceRoot,
    '.a5',
    'plugins',
    'memory',
    'proposal-provenance.json',
  );
  const state = await readState(file);
  const recorded = {
    session_id: input.sessionId,
    turn_id: input.turnId,
    recorded_at: new Date().toISOString(),
  };
  if (input.toolName === 'memory_move') {
    const from = normalizedMemoryPath(input.toolArgs['from_path']);
    const to = normalizedMemoryPath(input.toolArgs['to_path']);
    if (!from || !to) return;
    state.records[to] = state.records[from] ?? recorded;
    delete state.records[from];
  } else {
    const target = normalizedMemoryPath(input.toolArgs['path']);
    if (!target) return;
    if (input.toolName === 'memory_delete') delete state.records[target];
    else state.records[target] = recorded;
  }
  const entries = Object.entries(state.records)
    .sort((left, right) =>
      right[1].recorded_at.localeCompare(left[1].recorded_at) ||
      left[0].localeCompare(right[0]),
    )
    .slice(0, MAX_RECORDS);
  state.records = Object.fromEntries(entries);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);
}

async function readState(file: string): Promise<MemoryProposalProvenanceFile> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<MemoryProposalProvenanceFile>;
    if (parsed.version === 1 && parsed.records && typeof parsed.records === 'object') {
      return { version: 1, records: parsed.records } as MemoryProposalProvenanceFile;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { version: 1, records: {} };
}

function normalizedMemoryPath(value: unknown): string | null {
  if (typeof value !== 'string' || !value || path.isAbsolute(value)) return null;
  const normalized = path.posix.normalize(value.replaceAll('\\', '/'));
  if (normalized === '..' || normalized.startsWith('../')) return null;
  return normalized;
}
