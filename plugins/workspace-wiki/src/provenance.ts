import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { ipcRequest } from '@a5/sdk/runtime';
import type { AciContextNode } from '@a5/sdk';
import type {
  WikiCitation,
  WikiProvenanceRef,
  WikiSourcePage,
  WorkspaceWikiPage,
} from './schemas.js';
import {
  assertPathWithoutSymlink,
  safeWithin,
} from './paths.js';
import {
  conversationMessageProvenance,
  listInteractiveSessionConversationVersions,
  readInteractiveSessionLines,
  findSessionLineByRevision,
  readInteractiveSessionVisibleLines,
} from './conversation.js';
import {
  buildWikiProvenanceSourceError,
  buildWikiProvenanceValidationError,
  buildWikiSessionProvenanceError,
} from './prompts.js';

function sha(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function messageContentRevision(content: string | unknown[]): string {
  return sha(typeof content === 'string' ? content : JSON.stringify(content));
}

interface ResolvedEvidence {
  sourceUri: string;
  revision: string;
  provenance: 'direct_first_party' | 'direct_external' | 'derived' | 'unverified';
  citationEligible: boolean;
  label?: string;
  locator?: WikiCitation['locator'];
}

async function resolveContextEvidence(input: {
  workspaceRoot: string;
  workspaceId: string;
  sourceUri: string;
}): Promise<ResolvedEvidence> {
  const id = decodeURIComponent(input.sourceUri.slice('a5://aci/context/'.length));
  const node = await ipcRequest('main/get_aci_node', {
    workspace_id: input.workspaceId,
    id,
  }) as AciContextNode | null;
  if (!node || node.tombstoned_at) {
    throw new Error(buildWikiProvenanceSourceError(input.sourceUri, 'unavailable'));
  }
  if (node.source === 'localfs') {
    const file = safeWithin(
      input.workspaceRoot,
      path.join(input.workspaceRoot, node.path),
    );
    await assertPathWithoutSymlink(input.workspaceRoot, file);
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(buildWikiProvenanceSourceError(input.sourceUri, 'unsafe'));
    }
    return {
      sourceUri: `a5://aci/context/${encodeURIComponent(node.id)}`,
      revision: sha(await fs.readFile(file)),
      provenance: 'direct_first_party',
      citationEligible: true,
      label: node.path,
      locator: { path: node.path },
    };
  }
  if (node.id.startsWith('webpage:')) {
    const webId = node.id.slice('webpage:'.length);
    if (!/^[A-Za-z0-9._-]+$/.test(webId)) {
      throw new Error(buildWikiProvenanceSourceError(input.sourceUri, 'invalid'));
    }
    const archiveRoot = path.join(
      input.workspaceRoot,
      '.a5',
      'aci',
      'webpage-archive',
    );
    const archive = safeWithin(
      archiveRoot,
      path.join(archiveRoot, `${webId}.json`),
    );
    await assertPathWithoutSymlink(archiveRoot, archive);
    const stat = await fs.lstat(archive);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(buildWikiProvenanceSourceError(input.sourceUri, 'unsafe'));
    }
    const metadata = JSON.parse(await fs.readFile(archive, 'utf8')) as {
      url?: string;
      title?: string;
      content_text?: string;
      content_html?: string;
      fetched_at?: string;
    };
    const content = typeof metadata.content_text === 'string'
      ? metadata.content_text
      : metadata.content_html;
    if (
      typeof content !== 'string'
      || metadata.fetched_at !== node.updated_at
      || typeof metadata.url !== 'string'
      || !metadata.url
    ) {
      throw new Error(buildWikiProvenanceSourceError(input.sourceUri, 'changed'));
    }
    return {
      sourceUri: `a5://aci/context/${encodeURIComponent(node.id)}`,
      revision: sha(content),
      provenance: 'direct_external',
      citationEligible: true,
      label: typeof metadata.title === 'string' && metadata.title
        ? `${metadata.title} · ${metadata.url}`
        : metadata.url,
      locator: { url: metadata.url },
    };
  }
  throw new Error(buildWikiProvenanceSourceError(input.sourceUri, 'not_verifiable'));
}

function resolvedSessionLine(input: {
  sourceUri: string;
  line: Awaited<ReturnType<typeof readInteractiveSessionLines>>[number];
  label: string;
  locator: WikiCitation['locator'];
}): ResolvedEvidence {
  const provenance = conversationMessageProvenance({
    role: input.line.role,
    content: input.line.content,
    ...(input.line._synthetic ? { synthetic: input.line._synthetic } : {}),
  });
  return {
    sourceUri: input.sourceUri,
    revision: messageContentRevision(input.line.content),
    provenance,
    citationEligible: provenance === 'direct_first_party',
    label: input.label,
    locator: input.locator,
  };
}

async function resolveSessionEvidence(input: {
  workspaceRoot: string;
  sourceUri: string;
  expectedRevision: string;
}): Promise<ResolvedEvidence> {
  if (input.sourceUri.startsWith('a5://session/')) {
    const match = /^a5:\/\/session\/([^/]+)\/v(\d+)\/(\d+)$/.exec(input.sourceUri);
    if (!match) {
      throw new Error(buildWikiSessionProvenanceError(input.sourceUri, 'invalid_session'));
    }
    const sessionId = decodeURIComponent(match[1]!);
    const version = Number(match[2]);
    const index = Number(match[3]);
    const lines = await readInteractiveSessionLines(
      input.workspaceRoot,
      sessionId,
      version,
    );
    const line = findSessionLineByRevision(lines, index, input.expectedRevision);
    if (!line || line._synthetic) {
      throw new Error(buildWikiSessionProvenanceError(input.sourceUri, 'session_unavailable'));
    }
    return resolvedSessionLine({
      sourceUri: `a5://session/${encodeURIComponent(sessionId)}/v${version}/${index}`,
      line,
      label: `Session ${sessionId.slice(0, 8)} · ${line.turn_id}`,
      locator: {
        session_id: sessionId,
        conversation_version: version,
        turn_id: line.turn_id,
      },
    });
  }
  const versioned = /^a5:\/\/trigger-turn\/([^/]+)\/v(\d+)\/([^/]+)\/(\d+)$/.exec(input.sourceUri);
  const legacy = /^a5:\/\/trigger-turn\/([^/]+)\/([^/]+)\/(\d+)$/.exec(input.sourceUri);
  if (!versioned && !legacy) {
    throw new Error(buildWikiSessionProvenanceError(input.sourceUri, 'invalid_trigger'));
  }
  const match = versioned ?? legacy!;
  const sessionId = decodeURIComponent(match[1]!);
  const turnId = decodeURIComponent(match[versioned ? 3 : 2]!);
  const index = Number(match[versioned ? 4 : 3]);
  let version = versioned ? Number(versioned[2]) : undefined;
  let line: Awaited<ReturnType<typeof readInteractiveSessionVisibleLines>>[number] | undefined;
  if (version !== undefined) {
    const lines = await readInteractiveSessionVisibleLines(
      input.workspaceRoot,
      sessionId,
      version,
    );
    line = lines.find((candidate) => candidate.index === index);
  } else {
    // Legacy trigger URIs predate the version segment. Bind them to the oldest
    // retained immutable version containing the exact tuple and revision,
    // never to whichever conversation happens to be current after compact.
    const versions = await listInteractiveSessionConversationVersions(
      input.workspaceRoot,
      sessionId,
    );
    for (const candidateVersion of versions) {
      const lines = await readInteractiveSessionVisibleLines(
        input.workspaceRoot,
        sessionId,
        candidateVersion,
      );
      const candidate = lines.find((item) => item.index === index);
      if (
        candidate
        && candidate.turn_id === turnId
        && !candidate._synthetic
        && messageContentRevision(candidate.content) === input.expectedRevision
      ) {
        version = candidateVersion;
        line = candidate;
        break;
      }
    }
  }
  if (!line || line.turn_id !== turnId || line._synthetic) {
    throw new Error(buildWikiSessionProvenanceError(input.sourceUri, 'trigger_unavailable'));
  }
  return resolvedSessionLine({
    sourceUri: legacy
      ? `a5://trigger-turn/${encodeURIComponent(sessionId)}/${encodeURIComponent(turnId)}/${index}`
      : `a5://trigger-turn/${encodeURIComponent(sessionId)}/v${version!}/${encodeURIComponent(turnId)}/${index}`,
    line,
    label: `Conversation · ${turnId}`,
    locator: {
      session_id: sessionId,
      ...(legacy ? {} : { conversation_version: version! }),
      turn_id: turnId,
    },
  });
}

async function resolveEvidence(input: {
  workspaceRoot: string;
  workspaceId: string;
  sourceUri: string;
  expectedRevision: string;
}): Promise<ResolvedEvidence> {
  if (input.sourceUri.startsWith('a5://aci/context/')) {
    return resolveContextEvidence(input);
  }
  if (
    input.sourceUri.startsWith('a5://session/')
    || input.sourceUri.startsWith('a5://trigger-turn/')
  ) {
    return resolveSessionEvidence(input);
  }
  throw new Error(buildWikiProvenanceSourceError(input.sourceUri, 'not_verifiable'));
}

const LOCATOR_KEYS = [
  'path',
  'url',
  'session_id',
  'conversation_version',
  'turn_id',
  'line_start',
  'line_end',
] as const;

function sameLocator(
  left: WikiCitation['locator'],
  right: WikiCitation['locator'],
): boolean {
  return LOCATOR_KEYS.every((key) => left?.[key] === right?.[key]);
}

async function validateEvidence(input: {
  workspaceRoot: string;
  workspaceId: string;
  evidence: WikiCitation | WikiProvenanceRef;
  pageId: string;
}): Promise<void> {
  if (
    'provenance' in input.evidence
    && (input.evidence.provenance === 'derived'
      || input.evidence.provenance === 'unverified')
  ) {
    return;
  }
  const resolved = await resolveEvidence({
    workspaceRoot: input.workspaceRoot,
    workspaceId: input.workspaceId,
    sourceUri: input.evidence.source_uri,
    expectedRevision: input.evidence.source_revision,
  });
  if (resolved.revision !== input.evidence.source_revision) {
    throw new Error(buildWikiProvenanceValidationError(
      input.pageId,
      input.evidence.source_uri,
      'revision',
    ));
  }
  if (resolved.sourceUri !== input.evidence.source_uri) {
    throw new Error(buildWikiProvenanceValidationError(
      input.pageId,
      input.evidence.source_uri,
      'identity',
    ));
  }
  if (resolved.provenance !== input.evidence.provenance) {
    throw new Error(buildWikiProvenanceValidationError(
      input.pageId,
      input.evidence.source_uri,
      'class',
    ));
  }
  if ('key' in input.evidence) {
    if (
      !resolved.citationEligible
      || resolved.label !== input.evidence.source_label
      || !sameLocator(resolved.locator, input.evidence.locator)
    ) {
      throw new Error(buildWikiProvenanceValidationError(
        input.pageId,
        input.evidence.source_uri,
        'citation_metadata',
      ));
    }
  }
}

/** Re-resolve every direct citation/provenance revision at the final publish
 * boundary. This prevents accepted commits and restored backups from trusting
 * self-declared source metadata. */
export async function validateWikiProvenance(input: {
  workspaceRoot: string;
  workspaceId: string;
  pages: Array<WikiSourcePage | WorkspaceWikiPage>;
}): Promise<void> {
  for (const page of input.pages) {
    for (const citation of page.citations) {
      await validateEvidence({
        workspaceRoot: input.workspaceRoot,
        workspaceId: input.workspaceId,
        evidence: citation,
        pageId: page.id,
      });
    }
    for (const provenance of page.provenance_refs) {
      await validateEvidence({
        workspaceRoot: input.workspaceRoot,
        workspaceId: input.workspaceId,
        evidence: provenance,
        pageId: page.id,
      });
    }
  }
}
