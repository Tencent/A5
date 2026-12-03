import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import type {
  WikiCitation,
  WikiProvenanceClass,
  WikiProvenanceRef,
  WikiSourcePage,
  WorkspaceWikiPage,
} from './schemas.js';
import {
  assertPageId,
  assertPathWithoutSymlink,
  pagePath,
  pagesDir,
  safeWithin,
} from './paths.js';
import { envInt } from './env.js';
import { currentWikiGitSignal } from './operation-signal.js';
import {
  buildWikiInvalidSourcePageEntryError,
  buildWikiPageLimitError,
  buildWikiSourceCitationLocatorError,
  buildWikiSourceEntryNotRegularError,
  buildWikiSourceFieldError,
  buildWikiSourceFileError,
  buildWikiSourcePageBytesError,
  buildWikiSourcePageIdMismatchError,
  buildWikiSourcePageMissingFieldError,
  buildWikiUnsupportedSourceEntryError,
  buildWikiUnsupportedSourceFieldError,
  WIKI_MODEL_ERROR,
} from './prompts.js';

export const WIKI_SOURCE_FORMAT_VERSION = 1 as const;
export const WIKI_SOURCE_FORMAT_FILE = 'wiki-format.json';
export const WIKI_IGNORED_SOURCE_ROOT_FILES: readonly string[] = ['.DS_Store'];
const LEGACY_GITIGNORE_FILE = '.gitignore';
const LEGACY_GITIGNORE_CONTENT = '.runtime/\n';

const PAGE_MAX_BYTES = envInt('A5_WIKI_PAGE_MAX_BYTES', 100_000);
const MAX_PAGES = envInt('A5_WIKI_MAX_PAGES', 1_000);
const SECRET_PATTERN = /(?:-----BEGIN(?: [A-Z]+)? PRIVATE KEY-----|\b(?:api[_-]?key|secret|token|password)\s*[:=]\s*['"]?[A-Za-z0-9_\-/+=]{16,})/i;
const SOURCE_KEYS = [
  'id',
  'title',
  'summary',
  'tags',
  'aliases',
  'links',
  'citations',
  'provenance_refs',
  'archived_at',
] as const;

export interface WikiSourceFormatMetadata {
  format_version: typeof WIKI_SOURCE_FORMAT_VERSION;
  workspace_id: string;
}

export interface LoadedWikiSourceTree {
  metadata: WikiSourceFormatMetadata;
  pages: WikiSourcePage[];
  page_checksums: Record<string, string>;
  /** Exact preflighted bytes for checkpointing an external-editor snapshot. */
  source_files?: Record<string, Buffer>;
}

interface BoundDirectory {
  dev: bigint;
  ino: bigint;
}

async function bindDirectory(
  boundary: string,
  directory: string,
): Promise<BoundDirectory> {
  const safe = await assertPathWithoutSymlink(boundary, directory);
  const stat = await fs.lstat(safe, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(WIKI_MODEL_ERROR.sourcePagesNotDirectory);
  }
  return { dev: stat.dev, ino: stat.ino };
}

async function assertBoundDirectory(
  boundary: string,
  directory: string,
  expected: BoundDirectory,
): Promise<void> {
  const current = await bindDirectory(boundary, directory);
  if (current.dev !== expected.dev || current.ino !== expected.ino) {
    throw new Error(WIKI_MODEL_ERROR.sourceDirectoryChangedDuringWrite);
  }
}

async function atomicReplaceRegularFile(input: {
  boundary: string;
  directory: string;
  directoryIdentity: BoundDirectory;
  target: string;
  content: string;
}): Promise<void> {
  const signal = currentWikiGitSignal();
  signal?.throwIfAborted();
  const target = safeWithin(input.directory, input.target);
  const temp = safeWithin(
    input.directory,
    path.join(
      input.directory,
      `.a5-${path.basename(target)}-${randomUUID()}.tmp`,
    ),
  );
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  let committed = false;
  let failure: unknown;
  let cleanupFailure: unknown;
  try {
    await assertBoundDirectory(
      input.boundary,
      input.directory,
      input.directoryIdentity,
    );
    handle = await fs.open(
      temp,
      fsConstants.O_WRONLY
        | fsConstants.O_CREAT
        | fsConstants.O_EXCL
        | fsConstants.O_NOFOLLOW,
      0o600,
    );
    await assertBoundDirectory(
      input.boundary,
      input.directory,
      input.directoryIdentity,
    );
    await handle.writeFile(input.content, { encoding: 'utf8' });
    await handle.sync();
    await handle.close();
    handle = undefined;
    await assertBoundDirectory(
      input.boundary,
      input.directory,
      input.directoryIdentity,
    );
    // rename(2) replaces a raced final-component symlink itself; it never
    // follows that symlink to its target. Keeping the random source file in
    // the verified directory also makes a parent-directory swap fail closed:
    // the replacement directory cannot contain this unpredictable source.
    signal?.throwIfAborted();
    await fs.rename(temp, target);
    committed = true;
    await assertBoundDirectory(
      input.boundary,
      input.directory,
      input.directoryIdentity,
    );
    const finalStat = await fs.lstat(target);
    if (!finalStat.isFile() || finalStat.isSymbolicLink()) {
      throw new Error(WIKI_MODEL_ERROR.sourceNotRegular);
    }
  } catch (error) {
    failure = error;
  }
  if (handle) {
    try {
      await handle.close();
    } catch (error) {
      cleanupFailure = error;
    }
  }
  if (!committed) {
    try {
      await fs.unlink(temp);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        cleanupFailure ??= error;
      }
    }
  }
  if (failure && cleanupFailure) {
    throw new AggregateError(
      [failure, cleanupFailure],
      WIKI_MODEL_ERROR.sourceAtomicWriteCleanupFailed,
    );
  }
  if (failure) throw failure;
  if (cleanupFailure) throw cleanupFailure;
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new Error(buildWikiSourceFieldError(field, 'string'));
  }
  return value;
}

function stringList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(buildWikiSourceFieldError(field, 'string_array'));
  }
  const list = value as string[];
  if (list.some((item) => !item.trim())) {
    throw new Error(buildWikiSourceFieldError(field, 'empty'));
  }
  return [...list];
}

function locator(value: unknown): WikiCitation['locator'] | undefined {
  if (value === undefined) return undefined;
  if (!plainRecord(value)) throw new Error(WIKI_MODEL_ERROR.sourceCitationLocatorInvalid);
  const allowed = new Set([
    'path', 'url', 'session_id', 'conversation_version', 'turn_id', 'line_start', 'line_end',
  ]);
  for (const [key, item] of Object.entries(value)) {
    if (!allowed.has(key)) {
      throw new Error(buildWikiUnsupportedSourceFieldError('citation_locator', key));
    }
    if (key === 'conversation_version' || key === 'line_start' || key === 'line_end') {
      if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0) {
        throw new Error(buildWikiSourceCitationLocatorError(key));
      }
    } else if (typeof item !== 'string') {
      throw new Error(buildWikiSourceCitationLocatorError(key));
    }
  }
  return value as WikiCitation['locator'];
}

function citation(value: unknown): WikiCitation {
  if (!plainRecord(value)) throw new Error(WIKI_MODEL_ERROR.sourceCitationInvalid);
  const allowed = new Set([
    'key', 'source_uri', 'source_revision', 'source_label', 'provenance', 'locator', 'observed_at',
  ]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new Error(buildWikiUnsupportedSourceFieldError('citation', key));
    }
  }
  const provenance = value['provenance'];
  if (provenance !== 'direct_first_party' && provenance !== 'direct_external') {
    throw new Error(WIKI_MODEL_ERROR.sourceCitationProvenanceInvalid);
  }
  const parsedLocator = locator(value['locator']);
  return {
    key: requiredString(value['key'], 'citation.key'),
    source_uri: requiredString(value['source_uri'], 'citation.source_uri'),
    source_revision: requiredString(value['source_revision'], 'citation.source_revision'),
    source_label: requiredString(value['source_label'], 'citation.source_label'),
    provenance,
    ...(parsedLocator ? { locator: parsedLocator } : {}),
    observed_at: requiredString(value['observed_at'], 'citation.observed_at'),
  };
}

function provenanceRef(value: unknown): WikiProvenanceRef {
  if (!plainRecord(value)) throw new Error(WIKI_MODEL_ERROR.sourceProvenanceRefInvalid);
  const allowed = new Set(['source_uri', 'source_revision', 'provenance', 'observed_at']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new Error(buildWikiUnsupportedSourceFieldError('provenance', key));
    }
  }
  const provenance = value['provenance'];
  if (
    provenance !== 'direct_first_party'
    && provenance !== 'direct_external'
    && provenance !== 'derived'
    && provenance !== 'unverified'
  ) {
    throw new Error(WIKI_MODEL_ERROR.sourceProvenanceClassInvalid);
  }
  return {
    source_uri: requiredString(value['source_uri'], 'provenance.source_uri'),
    source_revision: requiredString(value['source_revision'], 'provenance.source_revision'),
    provenance: provenance as WikiProvenanceClass,
    observed_at: requiredString(value['observed_at'], 'provenance.observed_at'),
  };
}

function sourceHeader(page: WikiSourcePage): Record<string, unknown> {
  return {
    id: page.id,
    title: page.title,
    summary: page.summary,
    tags: page.tags,
    aliases: page.aliases,
    links: page.links,
    citations: page.citations,
    provenance_refs: page.provenance_refs,
    ...(page.archived_at ? { archived_at: page.archived_at } : {}),
  };
}

export function toWikiSourcePage(page: WorkspaceWikiPage | WikiSourcePage): WikiSourcePage {
  return {
    id: page.id,
    title: page.title,
    summary: page.summary,
    body_markdown: page.body_markdown,
    tags: [...page.tags],
    aliases: [...page.aliases],
    links: [...page.links],
    citations: structuredClone(page.citations),
    provenance_refs: structuredClone(page.provenance_refs),
    ...(page.archived_at ? { archived_at: page.archived_at } : {}),
  };
}

export function serializeWikiSourcePage(page: WorkspaceWikiPage | WikiSourcePage): string {
  const source = toWikiSourcePage(page);
  assertPageId(source.id);
  return `---\n${JSON.stringify(sourceHeader(source))}\n---\n${source.body_markdown}`;
}

export function parseWikiSourcePage(raw: string, expectedPageId?: string): WikiSourcePage {
  const match = /^---\n([^\n]+)\n---\n([\s\S]*)$/.exec(raw);
  if (!match) throw new Error(WIKI_MODEL_ERROR.sourceFrontmatterInvalid);
  let value: unknown;
  try {
    value = JSON.parse(match[1]!);
  } catch (error) {
    throw new Error(WIKI_MODEL_ERROR.sourceFrontmatterJsonInvalid, { cause: error });
  }
  if (!plainRecord(value)) throw new Error(WIKI_MODEL_ERROR.sourceFrontmatterNotObject);
  const allowed = new Set<string>(SOURCE_KEYS);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(buildWikiUnsupportedSourceFieldError('page', key));
  }
  for (const key of SOURCE_KEYS.slice(0, -1)) {
    if (!(key in value)) throw new Error(buildWikiSourcePageMissingFieldError(key));
  }
  const id = requiredString(value['id'], 'id');
  assertPageId(id);
  if (expectedPageId !== undefined && id !== expectedPageId) {
    throw new Error(buildWikiSourcePageIdMismatchError(id, expectedPageId));
  }
  const parsed: WikiSourcePage = {
    id,
    title: requiredString(value['title'], 'title'),
    summary: requiredString(value['summary'], 'summary'),
    body_markdown: match[2]!,
    tags: stringList(value['tags'], 'tags'),
    aliases: stringList(value['aliases'], 'aliases'),
    links: stringList(value['links'], 'links'),
    citations: Array.isArray(value['citations'])
      ? value['citations'].map(citation)
      : (() => { throw new Error(WIKI_MODEL_ERROR.sourceCitationsNotArray); })(),
    provenance_refs: Array.isArray(value['provenance_refs'])
      ? value['provenance_refs'].map(provenanceRef)
      : (() => { throw new Error(WIKI_MODEL_ERROR.sourceProvenanceRefsNotArray); })(),
    ...(value['archived_at'] !== undefined
      ? { archived_at: requiredString(value['archived_at'], 'archived_at') }
      : {}),
  };
  if (!parsed.title.trim() || !parsed.summary.trim()) {
    throw new Error(WIKI_MODEL_ERROR.sourceTitleSummaryRequired);
  }
  if (SECRET_PATTERN.test(raw)) throw new Error(WIKI_MODEL_ERROR.sourceSecret);
  return parsed;
}

export function serializeWikiSourceMetadata(workspaceId: string): string {
  if (!workspaceId) throw new Error(WIKI_MODEL_ERROR.sourceWorkspaceIdRequired);
  return `${JSON.stringify({ format_version: WIKI_SOURCE_FORMAT_VERSION, workspace_id: workspaceId })}\n`;
}

export function parseWikiSourceMetadata(raw: string): WikiSourceFormatMetadata {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(WIKI_MODEL_ERROR.sourceMetadataInvalid, { cause: error });
  }
  if (
    !plainRecord(value)
    || Object.keys(value).length !== 2
    || value['format_version'] !== WIKI_SOURCE_FORMAT_VERSION
    || typeof value['workspace_id'] !== 'string'
    || !value['workspace_id']
  ) {
    throw new Error(WIKI_MODEL_ERROR.sourceMetadataUnsupported);
  }
  return {
    format_version: WIKI_SOURCE_FORMAT_VERSION,
    workspace_id: value['workspace_id'],
  };
}

function strictUtf8(buffer: Buffer, label: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch (error) {
    throw new Error(buildWikiSourceFileError(label, 'utf8'), { cause: error });
  }
}

async function regularFile(boundary: string, file: string, label: string): Promise<Buffer> {
  const safe = await assertPathWithoutSymlink(boundary, file);
  const stat = await fs.lstat(safe);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(buildWikiSourceFileError(label, 'regular'));
  }
  return fs.readFile(safe);
}

export function wikiSourceChecksum(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

async function validateSourceRootEntries(root: string): Promise<void> {
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new Error(buildWikiUnsupportedSourceEntryError(entry.name));
    }
    if (entry.name === '.git') {
      if (!entry.isFile() && !entry.isDirectory()) {
        throw new Error(WIKI_MODEL_ERROR.legacyGitEntryUnsupported);
      }
      continue;
    }
    if (entry.name === 'pages') {
      if (!entry.isDirectory()) {
        throw new Error(WIKI_MODEL_ERROR.pagesEntryUnsupported);
      }
      continue;
    }
    if (entry.name === WIKI_SOURCE_FORMAT_FILE || entry.name === LEGACY_GITIGNORE_FILE) {
      if (!entry.isFile()) {
        throw new Error(buildWikiUnsupportedSourceEntryError(entry.name));
      }
      continue;
    }
    if (WIKI_IGNORED_SOURCE_ROOT_FILES.includes(entry.name)) {
      if (!entry.isFile()) {
        throw new Error(buildWikiUnsupportedSourceEntryError(entry.name));
      }
      continue;
    }
    throw new Error(buildWikiUnsupportedSourceEntryError(entry.name));
  }
}

/**
 * Validate and load the controlled source subset before any Git object is
 * created. Callers must invoke this before `git add`, `hash-object` or commit.
  */
export async function loadWikiSourceTree(
  sourceRoot: string,
  expectedWorkspaceId?: string,
  options: { captureSourceFiles?: boolean } = {},
): Promise<LoadedWikiSourceTree> {
  const root = path.resolve(sourceRoot);
  await validateSourceRootEntries(root);
  try {
    const legacyIgnore = await regularFile(
      root,
      safeWithin(root, path.join(root, LEGACY_GITIGNORE_FILE)),
      LEGACY_GITIGNORE_FILE,
    );
    if (strictUtf8(legacyIgnore, LEGACY_GITIGNORE_FILE) !== LEGACY_GITIGNORE_CONTENT) {
      throw new Error(WIKI_MODEL_ERROR.legacyGitignoreInvalid);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const metadataBuffer = await regularFile(
    root,
    safeWithin(root, path.join(root, WIKI_SOURCE_FORMAT_FILE)),
    WIKI_SOURCE_FORMAT_FILE,
  );
  const metadata = parseWikiSourceMetadata(strictUtf8(metadataBuffer, WIKI_SOURCE_FORMAT_FILE));
  const sourceFiles: Record<string, Buffer> | undefined = options.captureSourceFiles
    ? { [WIKI_SOURCE_FORMAT_FILE]: metadataBuffer }
    : undefined;
  if (expectedWorkspaceId !== undefined && metadata.workspace_id !== expectedWorkspaceId) {
    throw new Error(WIKI_MODEL_ERROR.sourceWorkspaceMismatch);
  }
  const pageRoot = await assertPathWithoutSymlink(root, pagesDir(root));
  const pageRootStat = await fs.lstat(pageRoot);
  if (!pageRootStat.isDirectory() || pageRootStat.isSymbolicLink()) {
    throw new Error(WIKI_MODEL_ERROR.sourcePagesNotDirectory);
  }
  const entries = await fs.readdir(pageRoot, { withFileTypes: true });
  if (entries.length > MAX_PAGES + 1) {
    throw new Error(buildWikiPageLimitError(MAX_PAGES));
  }
  const pages: WikiSourcePage[] = [];
  const pageChecksums: Record<string, string> = {};
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith('.md')) {
      throw new Error(buildWikiInvalidSourcePageEntryError(entry.name));
    }
    const id = entry.name.slice(0, -3);
    assertPageId(id);
    const buffer = await regularFile(root, pagePath(root, id), `source page ${id}`);
    if (buffer.byteLength > PAGE_MAX_BYTES) {
      throw new Error(buildWikiSourcePageBytesError(id, PAGE_MAX_BYTES));
    }
    const raw = strictUtf8(buffer, `source page ${id}`);
    pages.push(parseWikiSourcePage(raw, id));
    if (sourceFiles) sourceFiles[`pages/${id}.md`] = buffer;
    pageChecksums[id] = wikiSourceChecksum(raw);
  }
  if (new Set(pages.map((page) => page.id)).size !== pages.length) {
    throw new Error(WIKI_MODEL_ERROR.duplicateSourcePageIds);
  }
  return { metadata, pages, page_checksums: pageChecksums, ...(sourceFiles ? { source_files: sourceFiles } : {}) };
}

/** Rewrite the controlled source subset deterministically. No Git command is
 * run here; the caller must load/preflight the result before object creation. */
export async function writeWikiSourceTree(input: {
  sourceRoot: string;
  workspaceId: string;
  pages: Array<WorkspaceWikiPage | WikiSourcePage>;
}): Promise<void> {
  const signal = currentWikiGitSignal();
  signal?.throwIfAborted();
  const root = path.resolve(input.sourceRoot);
  const pageRoot = pagesDir(root);
  await fs.mkdir(root, { recursive: true });
  const rootIdentity = await bindDirectory(root, root);
  try {
    await fs.mkdir(pageRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const pageRootIdentity = await bindDirectory(root, pageRoot);
  const wanted = new Set(input.pages.map((page) => `${page.id}.md`));
  for (const entry of await fs.readdir(pageRoot, { withFileTypes: true })) {
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new Error(buildWikiInvalidSourcePageEntryError(entry.name));
    }
    if (!wanted.has(entry.name)) {
      await assertBoundDirectory(root, pageRoot, pageRootIdentity);
      signal?.throwIfAborted();
      await fs.unlink(safeWithin(pageRoot, path.join(pageRoot, entry.name)));
      await assertBoundDirectory(root, pageRoot, pageRootIdentity);
    }
  }
  for (const page of input.pages) {
    const raw = serializeWikiSourcePage(page);
    if (Buffer.byteLength(raw, 'utf8') > PAGE_MAX_BYTES) {
      throw new Error(buildWikiSourcePageBytesError(page.id, PAGE_MAX_BYTES));
    }
    if (SECRET_PATTERN.test(raw)) throw new Error(WIKI_MODEL_ERROR.sourceSecret);
    await atomicReplaceRegularFile({
      boundary: root,
      directory: pageRoot,
      directoryIdentity: pageRootIdentity,
      target: pagePath(root, page.id),
      content: raw,
    });
  }
  await assertBoundDirectory(root, root, rootIdentity);
  await atomicReplaceRegularFile({
    boundary: root,
    directory: root,
    directoryIdentity: rootIdentity,
    target: safeWithin(root, path.join(root, WIKI_SOURCE_FORMAT_FILE)),
    content: serializeWikiSourceMetadata(input.workspaceId),
  });
  await assertBoundDirectory(root, root, rootIdentity);
  signal?.throwIfAborted();
  await fs.rm(safeWithin(root, path.join(root, LEGACY_GITIGNORE_FILE)), { force: true });
  await assertBoundDirectory(root, root, rootIdentity);
}

/** Parse the exact controlled source subset directly from one Git commit. */
export async function loadWikiSourceCommit(input: {
  repoDir: string;
  commitOid: string;
  expectedWorkspaceId?: string;
  readFile: (
    repoDir: string,
    commitOid: string,
    relativePath: string,
  ) => Promise<Buffer>;
  listEntries: (
    repoDir: string,
    commitOid: string,
  ) => Promise<Array<{ mode: string; type: string; path: string }>>;
}): Promise<LoadedWikiSourceTree> {
  const entries = await input.listEntries(input.repoDir, input.commitOid);
  const unsafeEntry = entries.find((entry) =>
    entry.mode !== '100644' || entry.type !== 'blob');
  if (unsafeEntry) {
    throw new Error(buildWikiSourceEntryNotRegularError(unsafeEntry.path));
  }
  const files = entries.map((entry) => entry.path);
  const allowed = files.filter((file) =>
    file === WIKI_SOURCE_FORMAT_FILE
    || file === LEGACY_GITIGNORE_FILE
    || /^pages\/[^/]+\.md$/u.test(file));
  if (allowed.length !== files.length) {
    const unsupported = files.find((file) => !allowed.includes(file));
    throw new Error(buildWikiUnsupportedSourceEntryError(unsupported ?? 'unknown'));
  }
  if (!files.includes(WIKI_SOURCE_FORMAT_FILE)) {
    throw new Error(WIKI_MODEL_ERROR.sourceMetadataMissing);
  }
  if (
    files.includes(LEGACY_GITIGNORE_FILE)
    && strictUtf8(
      await input.readFile(input.repoDir, input.commitOid, LEGACY_GITIGNORE_FILE),
      LEGACY_GITIGNORE_FILE,
    )
      !== LEGACY_GITIGNORE_CONTENT
  ) {
    throw new Error(WIKI_MODEL_ERROR.legacyGitignoreInvalid);
  }
  const metadata = parseWikiSourceMetadata(
    strictUtf8(
      await input.readFile(input.repoDir, input.commitOid, WIKI_SOURCE_FORMAT_FILE),
      WIKI_SOURCE_FORMAT_FILE,
    ),
  );
  if (
    input.expectedWorkspaceId !== undefined
    && metadata.workspace_id !== input.expectedWorkspaceId
  ) {
    throw new Error(WIKI_MODEL_ERROR.sourceWorkspaceMismatch);
  }
  const pageFiles = files
    .filter((file) => file.startsWith('pages/'))
    .sort((left, right) => left.localeCompare(right));
  // One extra slot is reserved for repairing a legacy Wiki that already used
  // the full detail-page budget before the required overview existed.
  if (pageFiles.length > MAX_PAGES + 1) {
    throw new Error(buildWikiPageLimitError(MAX_PAGES));
  }
  const pages: WikiSourcePage[] = [];
  const pageChecksums: Record<string, string> = {};
  for (const file of pageFiles) {
    const name = file.slice('pages/'.length);
    const id = name.slice(0, -3);
    assertPageId(id);
    const buffer = await input.readFile(input.repoDir, input.commitOid, file);
    if (buffer.byteLength > PAGE_MAX_BYTES) {
      throw new Error(buildWikiSourcePageBytesError(id, PAGE_MAX_BYTES));
    }
    const raw = strictUtf8(buffer, `source page ${id}`);
    pages.push(parseWikiSourcePage(raw, id));
    pageChecksums[id] = wikiSourceChecksum(raw);
  }
  return { metadata, pages, page_checksums: pageChecksums };
}
