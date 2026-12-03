import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import {
  compileBoundedTextQuery,
  scoreBoundedTextQuery,
  type BoundedTextQuery,
  type ProposalEvidenceRef,
} from '@a5/sdk';
import type { HarnessServices } from '../services.js';
import { PROPOSAL_SYNTHESIS_MESSAGES } from '../../prompts.js';
import { envPositiveInt } from '../../shared/env.js';
import { pathOnlyIgnoreRules } from '../../shared/ingestion-ignore.js';

/** Content-worthless paths shared with ingestion — see the predicate below. */
const EXCLUDED_PATH_RULES = pathOnlyIgnoreRules();

const DEFAULT_MAX_SCANNED_FILES = 2_000;
const DEFAULT_MAX_SCANNED_ENTRIES = 10_000;
const DEFAULT_MAX_SCANNED_SESSIONS = 200;
const DEFAULT_MAX_SCANNED_SESSION_LINES = 10_000;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const DEFAULT_MAX_SNIPPET_CODEPOINTS = 800;

interface ProposalWorkspaceSearchLimits {
  scannedFiles: number;
  scannedEntries: number;
  scannedSessions: number;
  scannedSessionLines: number;
  fileBytes: number;
  snippetCodepoints: number;
}

export function proposalWorkspaceSearchLimits(): ProposalWorkspaceSearchLimits {
  return {
    scannedFiles:
      envPositiveInt('A5_PROPOSAL_SEARCH_MAX_SCANNED_FILES') ??
      DEFAULT_MAX_SCANNED_FILES,
    scannedEntries:
      envPositiveInt('A5_PROPOSAL_SEARCH_MAX_SCANNED_ENTRIES') ??
      DEFAULT_MAX_SCANNED_ENTRIES,
    scannedSessions:
      envPositiveInt('A5_PROPOSAL_SEARCH_MAX_SCANNED_SESSIONS') ??
      DEFAULT_MAX_SCANNED_SESSIONS,
    scannedSessionLines:
      envPositiveInt('A5_PROPOSAL_SEARCH_MAX_SCANNED_SESSION_LINES') ??
      DEFAULT_MAX_SCANNED_SESSION_LINES,
    fileBytes:
      envPositiveInt('A5_PROPOSAL_SEARCH_MAX_FILE_BYTES') ??
      DEFAULT_MAX_FILE_BYTES,
    snippetCodepoints:
      envPositiveInt('A5_PROPOSAL_SEARCH_MAX_SNIPPET_CODEPOINTS') ??
      DEFAULT_MAX_SNIPPET_CODEPOINTS,
  };
}

/**
 * Proposal search shares ingestion's content-worthless rules rather than keeping its own list, which had already drifted — it
 * excluded only `.a5` / `.git` / `node_modules` while ingestion also excluded
 * `dist`, and neither excluded media or lockfiles.
 * It uses `pathOnlyIgnoreRules()`, NOT the full `@defaults`: the `.*` blanket is
 * calibrated to ingestion's cost model (one model call per surviving node),
 * whereas this search is already bounded by `A5_PROPOSAL_SEARCH_*` byte and file
 * budgets, so hiding `.github/workflows/*.yml` from Proposal evidence would be
 * a real loss. `.a5ignore` is likewise not read here: that file scopes automated
 * analysis, not evidence retrieval.
  */
export function isProposalSearchExcludedPath(relative: string): boolean {
  return EXCLUDED_PATH_RULES.classify(relative) === 'exclude';
}

export interface ProposalWorkspaceSearchHit {
  kind: 'session_turn' | 'aci_node' | 'workspace_path';
  title: string;
  snippet: string;
  ref: ProposalEvidenceRef;
  /** Shared Core ranking score; callers need not expose it to the model. */
  rank: number;
}

/**
 * Core-owned bounded workspace search used by Proposal synthesis. It returns
 * snippets plus typed capabilities; snippets are discovery metadata and are
 * intentionally not counted as supporting reads.
 */
export async function searchProposalWorkspace(input: {
  services: HarnessServices;
  workspaceId: string;
  workspaceRoot: string;
  query: string;
  limit?: number;
}): Promise<ProposalWorkspaceSearchHit[]> {
  const query = compileBoundedTextQuery(input.query);
  if (!query) {
    throw new Error(PROPOSAL_SYNTHESIS_MESSAGES.queryCodepointRange);
  }
  const limit = Math.max(1, Math.min(20, Math.floor(input.limit ?? 10)));
  const limits = proposalWorkspaceSearchLimits();
  const [sessions, aci, files] = await Promise.all([
    searchSessions(input.services, input.workspaceId, query, limit, limits),
    searchAci(input.services, input.workspaceId, query, limit, limits),
    searchFiles(input.workspaceRoot, query, limit, limits),
  ]);
  return [...sessions, ...aci, ...files]
    .sort((left, right) =>
      right.rank - left.rank ||
      left.kind.localeCompare(right.kind) ||
      left.title.localeCompare(right.title),
    )
    .slice(0, limit);
}

async function searchSessions(
  services: HarnessServices,
  workspaceId: string,
  query: BoundedTextQuery,
  limit: number,
  limits: ProposalWorkspaceSearchLimits,
): Promise<ProposalWorkspaceSearchHit[]> {
  const out: ProposalWorkspaceSearchHit[] = [];
  const metas = (await services.sessions.list(workspaceId, 'interactive'))
    .sort((left, right) =>
      right.last_active_at.localeCompare(left.last_active_at) || left.id.localeCompare(right.id),
    )
    .slice(0, limits.scannedSessions);
  let scannedLines = 0;
  for (const meta of metas) {
    if (scannedLines >= limits.scannedSessionLines) break;
    const session = await services.sessions.load(workspaceId, 'interactive', meta.id);
    for (const line of await session.loadDisplayMessages()) {
      scannedLines += 1;
      const text = textFromContent(line.content);
      const rank = scoreBoundedTextQuery(query, meta.title ?? '', text);
      if (rank === null) continue;
      out.push({
        kind: 'session_turn',
        title: meta.title ?? `Session ${meta.id}`,
        snippet: snippetAround(text, query.normalized, limits.snippetCodepoints),
        ref: { kind: 'session_turn', session_id: meta.id, turn_id: line.turn_id },
        rank,
      });
      if (scannedLines >= limits.scannedSessionLines) break;
    }
  }
  return out
    .sort((left, right) => right.rank - left.rank || left.title.localeCompare(right.title))
    .slice(0, limit);
}

async function searchAci(
  services: HarnessServices,
  workspaceId: string,
  query: BoundedTextQuery,
  limit: number,
  limits: ProposalWorkspaceSearchLimits,
): Promise<ProposalWorkspaceSearchHit[]> {
  return services.aciFor(workspaceId).context
    .list({ tombstoned: 'any', limit: 500 })
    .map((node) => ({
      node,
      rank: scoreBoundedTextQuery(query, node.path, node.summary ?? ''),
    }))
    .filter((entry): entry is typeof entry & { rank: number } =>
      entry.rank !== null,
    )
    .sort((left, right) =>
      right.rank - left.rank || left.node.id.localeCompare(right.node.id),
    )
    .slice(0, limit)
    .map(({ node, rank }) => ({
      kind: 'aci_node' as const,
      title: node.path,
      snippet: snippetAround(
        node.summary ?? node.path,
        query.normalized,
        limits.snippetCodepoints,
      ),
      ref: {
        kind: 'aci_node' as const,
        node_id: node.id,
        revision: node.updated_at,
      },
      rank,
    }));
}

async function searchFiles(
  workspaceRoot: string,
  query: BoundedTextQuery,
  limit: number,
  limits: ProposalWorkspaceSearchLimits,
): Promise<ProposalWorkspaceSearchHit[]> {
  const out: ProposalWorkspaceSearchHit[] = [];
  const queue = [''];
  let scanned = 0;
  let scannedEntries = 0;
  while (
    queue.length > 0 &&
    scanned < limits.scannedFiles &&
    scannedEntries < limits.scannedEntries
  ) {
    const relativeDir = queue.shift()!;
    const absoluteDir = path.join(workspaceRoot, relativeDir);
    const entries = await fs.readdir(absoluteDir, { withFileTypes: true }).catch(() => []);
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      scannedEntries += 1;
      if (scannedEntries > limits.scannedEntries) break;
      if (entry.isSymbolicLink()) continue;
      const relative = path.posix.join(relativeDir.split(path.sep).join('/'), entry.name);
      if (isProposalSearchExcludedPath(relative)) continue;
      if (entry.isDirectory()) {
        queue.push(relative);
        continue;
      }
      if (!entry.isFile()) continue;
      scanned += 1;
      const absolute = path.join(workspaceRoot, relative);
      const stat = await fs.stat(absolute).catch(() => null);
      if (!stat || stat.size > limits.fileBytes) continue;
      const bytes = await fs.readFile(absolute).catch(() => null);
      if (!bytes || bytes.includes(0)) continue;
      const text = bytes.toString('utf8');
      const rank = scoreBoundedTextQuery(query, relative, text);
      if (rank === null) continue;
      out.push({
        kind: 'workspace_path',
        title: relative,
        snippet: snippetAround(text, query.normalized, limits.snippetCodepoints),
        ref: { kind: 'workspace_path', path: relative },
        rank,
      });
      if (scanned >= limits.scannedFiles) break;
    }
  }
  return out
    .sort((left, right) => right.rank - left.rank || left.title.localeCompare(right.title))
    .slice(0, limit);
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return '';
      const record = block as Record<string, unknown>;
      return typeof record['text'] === 'string' ? record['text'] : '';
    })
    .filter(Boolean)
    .join('\n');
}

function snippetAround(
  text: string,
  normalizedQuery: string,
  maxCodepoints: number,
): string {
  const normalized = text.toLocaleLowerCase();
  const match = Math.max(0, normalized.indexOf(normalizedQuery));
  const start = Math.max(0, match - 200);
  return [...text.slice(start)].slice(0, maxCodepoints).join('').trim();
}
