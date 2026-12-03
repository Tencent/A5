import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { pluginLog } from '@a5/sdk/runtime';

interface ProvenanceRecord {
  session_id: string;
  turn_id: string;
}

/** Resolve host-recorded memory mutations to the Core Evidence ack in receipts. */
export async function workspaceMemoryEvidenceAttribution(
  workspaceRoot: string,
): Promise<Map<string, string[]>> {
  try {
    const provenanceFile = path.join(
      workspaceRoot,
      '.a5',
      'plugins',
      'memory',
      'proposal-provenance.json',
    );
    const parsed = JSON.parse(await fs.readFile(provenanceFile, 'utf8')) as {
      version?: unknown;
      records?: unknown;
    };
    if (parsed.version !== 1 || !isRecord(parsed.records)) return new Map();
    const records = Object.entries(parsed.records)
      .filter((entry): entry is [string, ProvenanceRecord] =>
        isProvenanceRecord(entry[1]),
      )
      .slice(0, 4_096);
    const evidenceByTurn = new Map<string, string>();
    for (const sessionId of new Set(records.map(([, record]) => record.session_id))) {
      const receiptsDir = path.join(
        workspaceRoot,
        '.a5',
        'sessions',
        'interactive',
        sessionId,
        'run-receipts',
      );
      const names = await fs.readdir(receiptsDir).catch(() => []);
      for (const name of names.sort()) {
        if (!name.endsWith('.json')) continue;
        const receipt = await readJson(path.join(receiptsDir, name));
        const delivery = isRecord(receipt)
          ? receipt['proposal_source_delivery']
          : undefined;
        if (
          !isRecord(delivery) ||
          delivery['state'] !== 'delivered' ||
          typeof delivery['session_id'] !== 'string' ||
          typeof delivery['turn_id'] !== 'string' ||
          typeof delivery['evidence_id'] !== 'string'
        ) continue;
        evidenceByTurn.set(
          `${delivery['session_id']}\n${delivery['turn_id']}`,
          delivery['evidence_id'],
        );
      }
    }
    const attribution = new Map<string, string[]>();
    for (const [memoryPath, record] of records) {
      const evidenceId = evidenceByTurn.get(
        `${record.session_id}\n${record.turn_id}`,
      );
      if (evidenceId) attribution.set(memoryPath, [evidenceId]);
    }
    return attribution;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      pluginLog('warn', 'autodream.proposal_provenance.unavailable',
        'workspace memory Proposal provenance could not be resolved', {
          error: error instanceof Error ? error.message : String(error),
        });
    }
    return new Map();
  }
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

function isProvenanceRecord(value: unknown): value is ProvenanceRecord {
  return isRecord(value) &&
    typeof value['session_id'] === 'string' &&
    typeof value['turn_id'] === 'string';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
