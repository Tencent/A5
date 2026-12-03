import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import type {
  WikiCitation,
  WikiObservedSource,
  WikiRunFile,
  WikiRunSummary,
  WikiTransactionActor,
  WorkspaceWikiCurrent,
  WorkspaceWikiCurrentV2,
  WorkspaceWikiJob,
  WorkspaceWikiManifest,
  WorkspaceWikiManifestV2,
  WorkspaceWikiPage,
  WorkspaceWikiState,
} from './schemas.js';
import { WIKI_OVERVIEW_PAGE_ID } from './schemas.js';
import {
  currentPath,
  generationDir,
  manifestPath,
  runRecordLockPath,
  runtimeRunsRoot,
  statePath,
  wikiRoot,
  assertPathWithoutSymlink,
  assertPageId,
  assertWikiJobId,
} from './paths.js';
import { withFileLock, withProcessLock } from './locks.js';
import {
  atomicWriteJson,
  atomicWriteText,
  durableAppendText,
  syncDirectory,
} from './durability.js';
import {
  buildWikiCitationEligibilityError,
  buildWikiGeneratedOverviewTitle,
  buildWikiPageEditExistingMetadataError,
  buildWikiPageEditMetadataOverlapError,
  buildWikiPageEditMissingMetadataError,
  buildWikiPageEditMultipleMatchesError,
  buildWikiPageEditUnknownCitationError,
  buildWikiPageBodyLimitError,
  buildWikiPageLimitError,
  buildWikiTerminalReceiptConflictError,
  buildWikiInteractivePageAlreadyExistsError,
  buildWikiInteractivePageChangedError,
  buildWikiInteractivePageMissingError,
  WIKI_GENERATED_OVERVIEW_BODY,
  WIKI_GENERATED_OVERVIEW_SUMMARY,
  WIKI_DUPLICATE_OVERVIEW_REPAIR_ERROR,
  WIKI_OVERVIEW_ARCHIVE_ERROR,
  WIKI_PAGE_EDIT_EDGE_WHITESPACE,
  WIKI_PAGE_EDIT_EMPTY_OLD_STRING,
  WIKI_PAGE_EDIT_IDENTICAL_STRINGS,
  WIKI_PAGE_EDIT_INVALID_ARGUMENTS,
  WIKI_PAGE_EDIT_INVALID_TEXT,
  WIKI_PAGE_EDIT_NO_MATCH,
  WIKI_PAGE_NOT_FOUND_ERROR,
  WIKI_PAGE_CITATION_KEYS_UNIQUE_ERROR,
  WIKI_PAGE_CITATION_TABLE_MISMATCH_ERROR,
  WIKI_PAGE_PROVENANCE_UNOBSERVED_ERROR,
  WIKI_PAGE_SECRET_ERROR,
  WIKI_PAGE_TITLE_SUMMARY_REQUIRED_ERROR,
  WIKI_RUN_FINISHED_ERROR,
  WIKI_MODEL_ERROR,
} from './prompts.js';
import {
  citationMarkers,
  pageContainsSecret,
  validateWikiPages,
} from './validation.js';
import { envInt } from './env.js';
import { hasWikiPublicationOperation, onWikiPublicationRollback, withWikiPublicationOperation } from './publication.js';
import {
  cleanupGitWikiTransaction,
  ensureGitWikiStorage,
  hasGitWikiTransaction,
  legacyRunToGitWorktree,
  loadGitWikiCurrent,
  loadGitWikiTransaction,
  prepareGitWikiRelease,
  publishGitWikiRelease,
  releaseSnapshotMatchesWorkspace,
} from './git-store.js';
import {
  loadWikiSourceTree,
  parseWikiSourceMetadata,
  serializeWikiSourcePage,
  toWikiSourcePage,
  writeWikiSourceTree,
} from './source-format.js';
import { logWikiCleanupFailure } from './diagnostics.js';

const PAGE_MAX_BYTES = envInt('A5_WIKI_PAGE_MAX_BYTES', 100_000);
const MAX_PAGES = envInt('A5_WIKI_MAX_PAGES', 1_000);

export interface WikiPageInput {
  id?: string;
  title: string;
  summary: string;
  body_markdown: string;
  tags?: string[];
  aliases?: string[];
  links?: string[];
  citations?: Array<Pick<WikiCitation, 'key' | 'source_uri' | 'source_revision'>>;
  provenance_refs?: Array<{
    source_uri: string;
    source_revision: string;
  }>;
}

export type WikiPageTextField = 'title' | 'summary' | 'body_markdown';
export type WikiPageMetadataField = 'tags' | 'aliases' | 'links';

export interface WikiPageCollectionPatch {
  add?: string[];
  remove?: string[];
}

export interface WikiPageMetadataPatch {
  tags?: WikiPageCollectionPatch;
  aliases?: WikiPageCollectionPatch;
  links?: WikiPageCollectionPatch;
}

export interface WikiPageEditInput {
  page_id: string;
  field?: WikiPageTextField;
  old_string?: string;
  new_string?: string;
  replace_all?: boolean;
  metadata_patch?: WikiPageMetadataPatch;
}

export interface WikiPageEditResult {
  page: WorkspaceWikiPage;
  replacements: number;
  metadata_changes: number;
}
const atomicJson = atomicWriteJson;
const activeRuns = new Map<string, WikiRunFile>();
const activeManifests = new Map<string, WorkspaceWikiManifest>();

function activeRunKey(staging: string, jobId: string): string {
  return `${path.resolve(staging)}\u0000${jobId}`;
}

async function readJson<T>(boundary: string, file: string): Promise<T | null> {
  try {
    const target = await assertPathWithoutSymlink(boundary, file);
    if (!(await fs.lstat(target)).isFile()) {
      throw new Error(WIKI_MODEL_ERROR.metadataPathNotRegular);
    }
    return JSON.parse(await fs.readFile(target, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function now(): string { return new Date().toISOString(); }

function nextRevisionTimestamp(prior?: string): string {
  const priorMs = prior === undefined ? Number.NaN : Date.parse(prior);
  return new Date(Math.max(Date.now(), Number.isFinite(priorMs) ? priorMs + 1 : 0)).toISOString();
}

function normalize(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

function canonicalList(value: string[] | undefined): string[] {
  return [...new Set((value ?? []).map((item) => item.trim()).filter(Boolean))].sort();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function assertLosslessWikiEditText(value: string): void {
  if (value.includes('\0') || Buffer.from(value, 'utf8').toString('utf8') !== value) {
    throw new Error(WIKI_PAGE_EDIT_INVALID_TEXT);
  }
}

function truncateUtf8(value: string, maxBytes: number): string {
  let bytes = 0;
  let result = '';
  for (const character of value) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > maxBytes) break;
    result += character;
    bytes += size;
  }
  return result;
}

export function pageIdFrom(input: WikiPageInput): string {
  if (input.id) return input.id;
  const slug = input.title.normalize('NFKC').toLocaleLowerCase().trim()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/(^-|-$)/g, '')
    .replace(/-+/g, '-');
  const bounded = truncateUtf8(slug, 120).replace(/-$/g, '');
  return bounded || `page-${randomUUID().slice(0, 8)}`;
}

function active(page: WorkspaceWikiPage): boolean { return !page.archived_at; }

function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }

/**
 * Keep one page slot available for the required overview while a Wiki is
 * still being bootstrapped. A legacy Wiki that already consumed the whole
 * limit is allowed to add that one missing overview page as a migration
 * exception; arbitrary new pages never receive that exception.
  */
function canCreatePage(manifest: WorkspaceWikiManifest, id: string): boolean {
  const hasOverview = manifest.pages.some((page) => page.id === WIKI_OVERVIEW_PAGE_ID);
  if (id === WIKI_OVERVIEW_PAGE_ID && !hasOverview) {
    return manifest.pages.length <= MAX_PAGES;
  }
  const pageLimit = hasOverview ? MAX_PAGES : Math.max(0, MAX_PAGES - 1);
  return manifest.pages.length < pageLimit;
}

function generatedOverviewTitle(manifest: WorkspaceWikiManifest): string {
  const used = new Set(
    manifest.pages.filter(active).flatMap((page) => [page.title, ...page.aliases]).map(normalize),
  );
  let suffix = 1;
  while (used.has(normalize(buildWikiGeneratedOverviewTitle(suffix)))) suffix += 1;
  return buildWikiGeneratedOverviewTitle(suffix);
}

export function withStagingMutation<T>(
  staging: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withProcessLock(`staging:${path.resolve(staging)}`, fn);
}

export async function loadCurrent(root: string): Promise<{
  current: WorkspaceWikiCurrent | WorkspaceWikiCurrentV2 | null;
  manifest: WorkspaceWikiManifest | WorkspaceWikiManifestV2 | null;
}> {
  try {
    const metadata = parseWikiSourceMetadata(
      await fs.readFile(path.join(root, 'wiki-format.json'), 'utf8'),
    );
    return loadGitWikiCurrent({
      workspaceRoot: path.dirname(path.dirname(root)),
      workspaceId: metadata.workspace_id,
    });
  } catch (error) {
    try {
      await fs.lstat(path.join(root, '.git'));
      throw error;
    } catch (repoError) {
      if ((repoError as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const current = await readJson<WorkspaceWikiCurrent>(root, currentPath(root));
  if (!current) return { current: null, manifest: null };
  const manifest = await readJson<WorkspaceWikiManifest>(
    root,
    manifestPath(generationDir(root, current.generation_id)),
  );
  if (!manifest) throw new Error(WIKI_MODEL_ERROR.currentManifestMissing);
  return { current, manifest };
}

export async function loadState(root: string): Promise<WorkspaceWikiState> {
  return (await readJson<WorkspaceWikiState>(root, statePath(root))) ?? {
    version: 1,
    consecutive_failures: 0,
  };
}

export async function saveState(root: string, state: WorkspaceWikiState): Promise<void> {
  await atomicJson(root, statePath(root), state);
}

export async function startStaging(input: {
  workspaceRoot: string;
  job: WorkspaceWikiJob;
  actor?: WikiTransactionActor;
  baseSourceCommit?: string;
}): Promise<{ root: string; staging: string; run: WikiRunFile }> {
  assertWikiJobId(input.job.id);
  await ensureGitWikiStorage({
    workspaceRoot: input.workspaceRoot,
    workspaceId: input.job.workspace_id,
  });
  const git = await legacyRunToGitWorktree({
    workspaceRoot: input.workspaceRoot,
    workspaceId: input.job.workspace_id,
    transactionId: input.job.id,
    job: input.job,
    ...(input.actor ? { actor: input.actor } : {}),
    ...(input.baseSourceCommit ? { baseSourceCommit: input.baseSourceCommit } : {}),
  });
  await registerActiveStaging(git.staging, git.run, 'shared-workspace');
  return { root: wikiRoot(input.workspaceRoot), staging: git.staging, run: git.run };
}

async function registerActiveStaging(
  staging: string,
  run: WikiRunFile,
  generationId: string,
): Promise<void> {
  await withStagingMutation(staging, async () => {
    const stagingKey = path.resolve(staging);
    if (!activeManifests.has(stagingKey)) {
      const source = await loadWikiSourceTree(staging, run.workspace_id);
      const timestamp = now();
      activeManifests.set(stagingKey, {
        version: 1,
        workspace_id: run.workspace_id,
        generation_id: generationId,
        created_by_job_id: run.job.id,
        published_at: timestamp,
        page_count: source.pages.length,
        active_page_count: source.pages.filter((page) => !page.archived_at).length,
        page_checksums: source.page_checksums,
        pages: source.pages.map((page) => ({
          ...page,
          created_at: timestamp,
          updated_at: timestamp,
        })),
      });
    }
    activeRuns.set(activeRunKey(staging, run.job.id), clone(run));
  });
}

export async function loadRun(staging: string, jobId: string): Promise<WikiRunFile> {
  const run = activeRuns.get(activeRunKey(staging, jobId));
  if (!run) throw new Error(WIKI_MODEL_ERROR.stagingRunMissing);
  return clone(run);
}

export async function saveRun(staging: string, jobId: string, run: WikiRunFile): Promise<void> {
  activeRuns.set(activeRunKey(staging, jobId), clone(run));
}

export async function loadStagingManifest(staging: string): Promise<WorkspaceWikiManifest> {
  const key = path.resolve(staging);
  const cached = activeManifests.get(key);
  if (!cached) throw new Error(WIKI_MODEL_ERROR.stagingManifestMissing);
  const source = await loadWikiSourceTree(staging, cached.workspace_id);
  const timestamp = now();
  const priorById = new Map(cached.pages.map((page) => [page.id, page]));
  const pages = source.pages.map((page) => {
    const prior = priorById.get(page.id);
    const unchanged = prior
      && JSON.stringify(toWikiSourcePage(prior)) === JSON.stringify(page);
    return {
      ...page,
      created_at: prior?.created_at ?? timestamp,
      updated_at: unchanged
        ? prior.updated_at
        : nextRevisionTimestamp(prior?.updated_at),
    };
  });
  const manifest: WorkspaceWikiManifest = {
    ...cached,
    page_count: pages.length,
    active_page_count: pages.filter(active).length,
    page_checksums: source.page_checksums,
    pages,
  };
  activeManifests.set(key, clone(manifest));
  return clone(manifest);
}

async function saveStagingManifest(staging: string, manifest: WorkspaceWikiManifest): Promise<void> {
  manifest.page_count = manifest.pages.length;
  manifest.active_page_count = manifest.pages.filter(active).length;
  activeManifests.set(path.resolve(staging), clone(manifest));
  await writeWikiSourceTree({
    sourceRoot: staging,
    workspaceId: manifest.workspace_id,
    pages: manifest.pages.map(toWikiSourcePage),
  });
}

export async function listPages(staging: string, includeArchived = false): Promise<WorkspaceWikiPage[]> {
  return withStagingMutation(staging, async () => {
    const manifest = await loadStagingManifest(staging);
    return manifest.pages.filter((page) => includeArchived || active(page)).map(clone);
  });
}

export async function readPage(staging: string, id: string): Promise<WorkspaceWikiPage | null> {
  return withStagingMutation(staging, async () => {
    assertPageId(id);
    const manifest = await loadStagingManifest(staging);
    const page = manifest.pages.find((candidate) => candidate.id === id);
    return page ? clone(page) : null;
  });
}

function citationsForInput(
  input: WikiPageInput,
  observed: WikiObservedSource[],
  prior: WorkspaceWikiPage | undefined,
): WikiCitation[] {
  const priorByKey = new Map((prior?.citations ?? []).map((citation) => [citation.key, citation]));
  const observedByVersion = new Map(observed.map((source) => [`${source.uri}\n${source.revision}`, source]));
  return (input.citations ?? []).map((citation) => {
    const source = observedByVersion.get(`${citation.source_uri}\n${citation.source_revision}`);
    if (source) {
      if (!source.citation_eligible || (source.provenance !== 'direct_first_party' && source.provenance !== 'direct_external')) {
        throw new Error(buildWikiCitationEligibilityError(citation.key, 'ineligible'));
      }
      return {
        key: citation.key,
        source_uri: source.uri,
        source_revision: source.revision,
        source_label: source.label,
        provenance: source.provenance,
        ...(source.locator ? { locator: source.locator } : {}),
        observed_at: source.observed_at,
      };
    }
    const inherited = priorByKey.get(citation.key);
    if (inherited && inherited.source_uri === citation.source_uri && inherited.source_revision === citation.source_revision) {
      return inherited;
    }
    throw new Error(buildWikiCitationEligibilityError(citation.key, 'unread'));
  });
}

const PAGE_TEXT_FIELDS: readonly WikiPageTextField[] = [
  'title',
  'summary',
  'body_markdown',
];
const PAGE_METADATA_FIELDS: readonly WikiPageMetadataField[] = [
  'tags',
  'aliases',
  'links',
];

interface NormalizedTextEdit {
  field: WikiPageTextField;
  oldString: string;
  newString: string;
  replaceAll: boolean;
}

interface NormalizedCollectionPatch {
  field: WikiPageMetadataField;
  add: string[];
  remove: string[];
}

function normalizeCollectionPatch(
  field: WikiPageMetadataField,
  value: unknown,
): NormalizedCollectionPatch {
  if (!isPlainObject(value) || Object.keys(value).some((key) => key !== 'add' && key !== 'remove')) {
    throw new Error(WIKI_PAGE_EDIT_INVALID_ARGUMENTS);
  }
  const rawAdd = value['add'] ?? [];
  const rawRemove = value['remove'] ?? [];
  if (
    !Array.isArray(rawAdd)
    || !rawAdd.every((item) => typeof item === 'string')
    || !Array.isArray(rawRemove)
    || !rawRemove.every((item) => typeof item === 'string')
  ) {
    throw new Error(WIKI_PAGE_EDIT_INVALID_ARGUMENTS);
  }
  const validateValues = (values: string[]): string[] => {
    for (const value of values) {
      assertLosslessWikiEditText(value);
      if (!value.trim()) throw new Error(WIKI_PAGE_EDIT_INVALID_ARGUMENTS);
    }
    const normalized = canonicalList(values);
    if (normalized.length !== values.length) {
      throw new Error(WIKI_PAGE_EDIT_INVALID_ARGUMENTS);
    }
    return normalized;
  };
  const add = validateValues(rawAdd);
  const remove = validateValues(rawRemove);
  if (add.length === 0 && remove.length === 0) {
    throw new Error(WIKI_PAGE_EDIT_INVALID_ARGUMENTS);
  }
  const removeSet = new Set(remove);
  if (add.some((value) => removeSet.has(value))) {
    throw new Error(buildWikiPageEditMetadataOverlapError(field));
  }
  return { field, add, remove };
}

function normalizePageEdit(input: WikiPageEditInput): {
  textEdit?: NormalizedTextEdit;
  metadataPatches: NormalizedCollectionPatch[];
} {
  if (typeof input.page_id !== 'string') {
    throw new Error(WIKI_PAGE_EDIT_INVALID_ARGUMENTS);
  }
  assertPageId(input.page_id);

  const hasTextArguments =
    input.field !== undefined
    || input.old_string !== undefined
    || input.new_string !== undefined
    || input.replace_all !== undefined;
  let textEdit: NormalizedTextEdit | undefined;
  if (hasTextArguments) {
    if (
      typeof input.field !== 'string'
      || !PAGE_TEXT_FIELDS.includes(input.field as WikiPageTextField)
      || typeof input.old_string !== 'string'
      || typeof input.new_string !== 'string'
      || (input.replace_all !== undefined && typeof input.replace_all !== 'boolean')
    ) {
      throw new Error(WIKI_PAGE_EDIT_INVALID_ARGUMENTS);
    }
    if (!input.old_string) throw new Error(WIKI_PAGE_EDIT_EMPTY_OLD_STRING);
    if (input.old_string === input.new_string) {
      throw new Error(WIKI_PAGE_EDIT_IDENTICAL_STRINGS);
    }
    assertLosslessWikiEditText(input.old_string);
    assertLosslessWikiEditText(input.new_string);
    textEdit = {
      field: input.field as WikiPageTextField,
      oldString: input.old_string,
      newString: input.new_string,
      replaceAll: input.replace_all === true,
    };
  }

  const metadataPatches: NormalizedCollectionPatch[] = [];
  if (input.metadata_patch !== undefined) {
    if (
      !isPlainObject(input.metadata_patch)
      || Object.keys(input.metadata_patch).some((key) =>
        !PAGE_METADATA_FIELDS.includes(key as WikiPageMetadataField))
    ) {
      throw new Error(WIKI_PAGE_EDIT_INVALID_ARGUMENTS);
    }
    for (const field of PAGE_METADATA_FIELDS) {
      const value = input.metadata_patch[field];
      if (value !== undefined) metadataPatches.push(normalizeCollectionPatch(field, value));
    }
    if (metadataPatches.length === 0) {
      throw new Error(WIKI_PAGE_EDIT_INVALID_ARGUMENTS);
    }
  }
  if (!textEdit && metadataPatches.length === 0) {
    throw new Error(WIKI_PAGE_EDIT_INVALID_ARGUMENTS);
  }
  return { ...(textEdit ? { textEdit } : {}), metadataPatches };
}

function replaceWikiPageText(
  value: string,
  edit: NormalizedTextEdit,
): { value: string; replacements: number } {
  let occurrences = 0;
  let cursor = 0;
  while (true) {
    const index = value.indexOf(edit.oldString, cursor);
    if (index === -1) break;
    occurrences += 1;
    cursor = index + edit.oldString.length;
  }
  if (occurrences === 0) throw new Error(WIKI_PAGE_EDIT_NO_MATCH);
  if (occurrences > 1 && !edit.replaceAll) {
    throw new Error(buildWikiPageEditMultipleMatchesError(edit.field, occurrences));
  }

  let result = '';
  cursor = 0;
  const replacements = edit.replaceAll ? occurrences : 1;
  for (let replaced = 0; replaced < replacements; replaced += 1) {
    const index = value.indexOf(edit.oldString, cursor);
    result += value.slice(cursor, index) + edit.newString;
    cursor = index + edit.oldString.length;
  }
  return { value: result + value.slice(cursor), replacements };
}

function applyCollectionPatch(
  page: WorkspaceWikiPage,
  patch: NormalizedCollectionPatch,
): number {
  const values = new Set(page[patch.field]);
  for (const value of patch.remove) {
    if (!values.has(value)) {
      throw new Error(buildWikiPageEditMissingMetadataError(patch.field, value));
    }
    values.delete(value);
  }
  for (const value of patch.add) {
    if (values.has(value)) {
      throw new Error(buildWikiPageEditExistingMetadataError(patch.field, value));
    }
    values.add(value);
  }
  page[patch.field] = [...values].sort();
  return patch.add.length + patch.remove.length;
}

export async function editPage(
  input: WikiPageEditInput & { staging: string; jobId: string },
): Promise<WikiPageEditResult> {
  return withStagingMutation(input.staging, async () => {
    const normalized = normalizePageEdit(input);
    const manifest = await loadStagingManifest(input.staging);
    const run = await loadRun(input.staging, input.jobId);
    if (run.finish) throw new Error(WIKI_RUN_FINISHED_ERROR);
    const prior = manifest.pages.find((page) => page.id === input.page_id);
    if (!prior) throw new Error(WIKI_PAGE_NOT_FOUND_ERROR);
    const next = clone(prior);

    let replacements = 0;
    if (normalized.textEdit) {
      const replaced = replaceWikiPageText(
        next[normalized.textEdit.field],
        normalized.textEdit,
      );
      next[normalized.textEdit.field] = replaced.value;
      replacements = replaced.replacements;
      if (
        normalized.textEdit.field !== 'body_markdown'
        && replaced.value.trim() !== replaced.value
      ) {
        throw new Error(WIKI_PAGE_EDIT_EDGE_WHITESPACE);
      }
    }

    let metadataChanges = 0;
    for (const patch of normalized.metadataPatches) {
      metadataChanges += applyCollectionPatch(next, patch);
    }
    for (const value of [
      next.title,
      next.summary,
      next.body_markdown,
      ...next.tags,
      ...next.aliases,
      ...next.links,
    ]) {
      assertLosslessWikiEditText(value);
    }

    const markerKeys = new Set(citationMarkers(next.body_markdown));
    const priorCitations = new Map(prior.citations.map((citation) => [citation.key, citation]));
    for (const key of markerKeys) {
      if (!priorCitations.has(key)) {
        throw new Error(buildWikiPageEditUnknownCitationError(key));
      }
    }
    const citations = prior.citations
      .filter((citation) => markerKeys.has(citation.key))
      .map(({ key, source_uri, source_revision }) => ({ key, source_uri, source_revision }));
    const page = await upsertPageUnlocked({
      staging: input.staging,
      jobId: input.jobId,
      preserve_provenance_refs: true,
      value: {
        id: next.id,
        title: next.title,
        summary: next.summary,
        body_markdown: next.body_markdown,
        tags: next.tags,
        aliases: next.aliases,
        links: next.links,
        citations,
      },
    });
    return { page, replacements, metadata_changes: metadataChanges };
  });
}

export async function upsertPage(input: {
  staging: string;
  jobId: string;
  value: WikiPageInput;
  /** Trusted host path for foreground edits; never exposed in the tool schema. */
  preserve_provenance_refs?: boolean;
  /** Trusted host-side optimistic precondition, checked under the staging lock. */
  precondition?: {
    operation: 'create' | 'update';
    expectedUpdatedAt?: string;
  };
}): Promise<WorkspaceWikiPage> {
  return withStagingMutation(input.staging, () => upsertPageUnlocked(input));
}

async function upsertPageUnlocked(input: {
  staging: string;
  jobId: string;
  value: WikiPageInput;
  preserve_provenance_refs?: boolean;
  precondition?: {
    operation: 'create' | 'update';
    expectedUpdatedAt?: string;
  };
}): Promise<WorkspaceWikiPage> {
  const manifest = await loadStagingManifest(input.staging);
  const run = await loadRun(input.staging, input.jobId);
  if (run.finish) throw new Error(WIKI_RUN_FINISHED_ERROR);
  const id = pageIdFrom(input.value);
  assertPageId(id);
  if (Buffer.byteLength(input.value.body_markdown, 'utf8') > PAGE_MAX_BYTES) {
    throw new Error(buildWikiPageBodyLimitError(PAGE_MAX_BYTES));
  }
  if (pageContainsSecret(input.value)) {
    throw new Error(WIKI_PAGE_SECRET_ERROR);
  }
  const existingIndex = manifest.pages.findIndex((page) => page.id === id);
  const prior = existingIndex >= 0 ? manifest.pages[existingIndex] : undefined;
  if (input.precondition?.operation === 'create' && prior) {
    throw new Error(buildWikiInteractivePageAlreadyExistsError(id));
  }
  if (input.precondition?.operation === 'update') {
    if (!prior) throw new Error(buildWikiInteractivePageMissingError(id));
    if (prior.updated_at !== input.precondition.expectedUpdatedAt) {
      throw new Error(buildWikiInteractivePageChangedError(id));
    }
  }
  const citations = citationsForInput(input.value, run.observed_sources, prior);
  const markers = citationMarkers(input.value.body_markdown);
  const markerKeys = new Set(markers);
  if (new Set(citations.map((c) => c.key)).size !== citations.length) {
    throw new Error(WIKI_PAGE_CITATION_KEYS_UNIQUE_ERROR);
  }
  if (
    markerKeys.size !== citations.length
    || [...markerKeys].some((key) => !citations.some((citation) => citation.key === key))
  ) {
    throw new Error(WIKI_PAGE_CITATION_TABLE_MISMATCH_ERROR);
  }
  const timestamp = nextRevisionTimestamp(prior?.updated_at);
  const page: WorkspaceWikiPage = {
    id,
    title: input.value.title.trim(),
    summary: input.value.summary.trim(),
    body_markdown: input.value.body_markdown,
    tags: canonicalList(input.value.tags),
    aliases: canonicalList(input.value.aliases),
    links: canonicalList(input.value.links),
    citations,
    provenance_refs: input.preserve_provenance_refs
      ? clone(prior?.provenance_refs ?? [])
      : (input.value.provenance_refs ?? []).map((ref) => {
        const observed = run.observed_sources.find((source) =>
          source.uri === ref.source_uri && source.revision === ref.source_revision,
        );
        if (!observed) throw new Error(WIKI_PAGE_PROVENANCE_UNOBSERVED_ERROR);
        return {
          source_uri: observed.uri,
          source_revision: observed.revision,
          provenance: observed.provenance,
          observed_at: observed.observed_at,
        };
      }),
    created_at: prior?.created_at ?? timestamp,
    updated_at: timestamp,
    ...(prior?.archived_at ? { archived_at: prior.archived_at } : {}),
  };
  if (!page.title || !page.summary) throw new Error(WIKI_PAGE_TITLE_SUMMARY_REQUIRED_ERROR);
  if (existingIndex >= 0) manifest.pages[existingIndex] = page;
  else {
    if (!canCreatePage(manifest, id)) throw new Error(buildWikiPageLimitError(MAX_PAGES));
    manifest.pages.push(page);
  }
  await saveStagingManifest(input.staging, manifest);
  return clone(page);
}

export async function archivePage(
  staging: string,
  id: string,
  jobId: string,
): Promise<WorkspaceWikiPage> {
  return withStagingMutation(staging, () => archivePageUnlocked(staging, id, jobId));
}

async function archivePageUnlocked(
  staging: string,
  id: string,
  jobId: string,
): Promise<WorkspaceWikiPage> {
  const manifest = await loadStagingManifest(staging);
  const run = await loadRun(staging, jobId);
  if (run.finish) throw new Error(WIKI_RUN_FINISHED_ERROR);
  const page = manifest.pages.find((candidate) => candidate.id === id);
  if (!page) throw new Error(WIKI_PAGE_NOT_FOUND_ERROR);
  if (id === WIKI_OVERVIEW_PAGE_ID) {
    throw new Error(WIKI_OVERVIEW_ARCHIVE_ERROR);
  }
  if (!page.archived_at) {
    page.archived_at = nextRevisionTimestamp(page.updated_at);
    page.updated_at = page.archived_at;
    await saveStagingManifest(staging, manifest);
  }
  return clone(page);
}

export function validateManifest(manifest: WorkspaceWikiManifest): void {
  validateWikiPages(manifest.pages);
}

/**
 * Repair only the navigation invariants that an interactive mutation can
 * deterministically maintain. Content, citations, duplicate ids, and
 * unknown links remain validation errors instead of being silently discarded.
  */
export async function repairInteractiveNavigation(staging: string): Promise<boolean> {
  return withStagingMutation(staging, async () => {
    const manifest = await loadStagingManifest(staging);
    const overviewPages = manifest.pages.filter((page) => page.id === WIKI_OVERVIEW_PAGE_ID);
    if (overviewPages.length > 1) {
      throw new Error(WIKI_DUPLICATE_OVERVIEW_REPAIR_ERROR);
    }

    let overview = overviewPages[0];
    const changedPages = new Set<WorkspaceWikiPage>();
    if (!overview) {
      if (!canCreatePage(manifest, WIKI_OVERVIEW_PAGE_ID)) {
        throw new Error(buildWikiPageLimitError(MAX_PAGES));
      }
      const timestamp = now();
      overview = {
        id: WIKI_OVERVIEW_PAGE_ID,
        title: generatedOverviewTitle(manifest),
        summary: WIKI_GENERATED_OVERVIEW_SUMMARY,
        body_markdown: WIKI_GENERATED_OVERVIEW_BODY,
        tags: [],
        aliases: [],
        links: [],
        citations: [],
        provenance_refs: [],
        created_at: timestamp,
        updated_at: timestamp,
      };
      manifest.pages.push(overview);
      changedPages.add(overview);
    } else if (overview.archived_at) {
      delete overview.archived_at;
      overview.updated_at = nextRevisionTimestamp(overview.updated_at);
      changedPages.add(overview);
    }

    const activeDetails = manifest.pages.filter((page) => active(page) && page.id !== WIKI_OVERVIEW_PAGE_ID);
    const overviewLinks = canonicalList(activeDetails.map((page) => page.id));
    if (JSON.stringify(overview.links) !== JSON.stringify(overviewLinks)) {
      overview.links = overviewLinks;
      overview.updated_at = nextRevisionTimestamp(overview.updated_at);
      changedPages.add(overview);
    }

    for (const page of activeDetails) {
      // Archiving a page must remove all inbound navigation links to it. Keep
      // unknown links intact so the strict validator still exposes malformed
      // model/user input instead of silently hiding it.
      const links = canonicalList(page.links.filter((link) => {
        const target = manifest.pages.find((candidate) => candidate.id === link);
        return !target?.archived_at;
      }));
      if (!links.includes(WIKI_OVERVIEW_PAGE_ID)) links.push(WIKI_OVERVIEW_PAGE_ID);
      links.sort();
      if (JSON.stringify(page.links) !== JSON.stringify(links)) {
        page.links = links;
        page.updated_at = nextRevisionTimestamp(page.updated_at);
        changedPages.add(page);
      }
    }

    if (changedPages.size > 0) await saveStagingManifest(staging, manifest);
    return changedPages.size > 0;
  });
}

/** Validate at the tool boundary so the maintenance agent can repair a bad
 * page and call finish again within the same autonomous turn. */
export async function validateStaging(staging: string): Promise<void> {
  await withStagingMutation(staging, async () => {
    validateManifest(await loadStagingManifest(staging));
  });
}

export async function markStagingFinished(
  staging: string,
  jobId: string,
  outcome: 'publish' | 'no_change',
): Promise<void> {
  await withStagingMutation(staging, async () => {
    const run = await loadRun(staging, jobId);
    if (run.finish) throw new Error(WIKI_MODEL_ERROR.finishAlreadyCalled);
    const previousRun = clone(run);
    onWikiPublicationRollback(() => withStagingMutation(staging, () => saveRun(staging, jobId, previousRun)));
    if (outcome === 'publish') {
      const manifest = await loadStagingManifest(staging);
      const overviewPages = manifest.pages.filter((page) => page.id === WIKI_OVERVIEW_PAGE_ID);
      const legacyOverview = overviewPages.length === 1 && overviewPages[0]!.archived_at
        ? overviewPages[0]!
        : undefined;
      if (legacyOverview) {
        delete legacyOverview.archived_at;
        legacyOverview.updated_at = nextRevisionTimestamp(legacyOverview.updated_at);
        await saveStagingManifest(staging, manifest);
      }
      validateManifest(manifest);
    }
    run.finish = outcome;
    await saveRun(staging, jobId, run);
  });
}

export async function finishStaging(input: {
  workspaceRoot: string;
  job: WorkspaceWikiJob;
  outcome: 'publish' | 'no_change';
}): Promise<{
  status: 'published' | 'no_change';
  sourceCommit?: string;
  hasUnpublishedChanges?: boolean;
}> {
  return withWikiPublicationOperation(() => finishStagingInOperation(input));
}

async function finishStagingInOperation(input: {
  workspaceRoot: string;
  job: WorkspaceWikiJob;
  outcome: 'publish' | 'no_change';
}): Promise<{
  status: 'published' | 'no_change';
  sourceCommit?: string;
  hasUnpublishedChanges?: boolean;
}> {
  const transaction = await loadGitWikiTransaction(
    input.workspaceRoot,
    input.job.id,
  );
  const staging = transaction.worktree_path;
  await assertPathWithoutSymlink(
    input.workspaceRoot,
    transaction.worktree_path,
  );
  if (input.outcome === 'no_change') {
    await markStagingFinished(staging, input.job.id, 'no_change');
    return { status: 'no_change' };
  }
  const request = {
    workspaceRoot: input.workspaceRoot,
    workspaceId: input.job.workspace_id,
    transactionId: input.job.id,
    actor: transaction.actor,
    reason: input.job.trigger,
  } as const;
  const snapshot = await withStagingMutation(staging, async () => {
    const run = await loadRun(staging, input.job.id);
    if (run.finish) throw new Error(WIKI_MODEL_ERROR.finishAlreadyCalled);
    const manifest = await loadStagingManifest(staging);
    const overviewPages = manifest.pages.filter((page) => page.id === WIKI_OVERVIEW_PAGE_ID);
    const legacyOverview = overviewPages.length === 1 && overviewPages[0]!.archived_at
      ? overviewPages[0]!
      : undefined;
    if (legacyOverview) {
      delete legacyOverview.archived_at;
      legacyOverview.updated_at = nextRevisionTimestamp(legacyOverview.updated_at);
      await saveStagingManifest(staging, manifest);
    }
    validateManifest(manifest);
    await writeWikiSourceTree({
      sourceRoot: staging,
      workspaceId: input.job.workspace_id,
      pages: manifest.pages.map(toWikiSourcePage),
    });
    return prepareGitWikiRelease(request);
  });
  const gitFinished = await publishGitWikiRelease(request, snapshot);
  let workspaceStillMatchesSnapshot = false;
  await withStagingMutation(staging, async () => {
    workspaceStillMatchesSnapshot = await releaseSnapshotMatchesWorkspace(
      input.workspaceRoot,
      snapshot,
    );
    const run = await loadRun(staging, input.job.id);
    const previousRun = clone(run);
    onWikiPublicationRollback(() => withStagingMutation(staging, () => saveRun(staging, input.job.id, previousRun)));
    run.finish = gitFinished.status === 'published' ? 'publish' : 'no_change';
    run.source_commit = gitFinished.sourceCommit;
    await saveRun(staging, input.job.id, run);
  });
  const hasUnpublishedChanges = !workspaceStillMatchesSnapshot;
  return {
    status: gitFinished.status,
    sourceCommit: gitFinished.sourceCommit,
    ...(hasUnpublishedChanges ? { hasUnpublishedChanges: true } : {}),
  };
}

export async function discardStaging(workspaceRoot: string, jobId: string): Promise<void> {
  assertWikiJobId(jobId);
  if (hasGitWikiTransaction(workspaceRoot, jobId)) {
    const transaction = await loadGitWikiTransaction(workspaceRoot, jobId);
    const { cleanupGitWikiTransaction } = await import('./git-store.js');
    const staging = path.resolve(transaction.worktree_path);
    await cleanupGitWikiTransaction(workspaceRoot, jobId);
    const key = activeRunKey(staging, jobId);
    const run = activeRuns.get(key);
    if (run && staging === path.resolve(wikiRoot(workspaceRoot))) {
      onWikiPublicationRollback(async () => { activeRuns.set(key, run); });
    }
    activeRuns.delete(key);
    if (staging !== path.resolve(wikiRoot(workspaceRoot))) activeManifests.delete(staging);
    return;
  }
  for (const [key, run] of activeRuns) {
    if (run.job.id === jobId) {
      activeRuns.delete(key);
    }
  }
}

/** End one failed run without resetting or replacing the shared working tree. */
export async function preserveStaging(
  workspaceRoot: string,
  jobId: string,
  reason: string,
): Promise<void> {
  assertWikiJobId(jobId);
  const transaction = await loadGitWikiTransaction(workspaceRoot, jobId);
  const staging = path.resolve(transaction.worktree_path);
  const { failGitWikiTransaction } = await import('./git-store.js');
  await failGitWikiTransaction(workspaceRoot, jobId, reason);
  activeRuns.delete(activeRunKey(staging, jobId));
  if (staging !== path.resolve(wikiRoot(workspaceRoot))) activeManifests.delete(staging);
}

function terminalReceiptPath(root: string, jobId: string): string {
  assertWikiJobId(jobId);
  return path.join(runtimeRunsRoot(root), 'completed', `${jobId}.json`);
}

export async function loadRecordedRun(
  root: string,
  jobId: string,
): Promise<WikiRunSummary | null> {
  return readJson<WikiRunSummary>(root, terminalReceiptPath(root, jobId));
}

function auditContainsJob(raw: string, jobId: string): boolean {
  return raw.split('\n').some((line) => {
    if (!line.trim()) return false;
    try {
      return (JSON.parse(line) as { job_id?: unknown }).job_id === jobId;
    } catch {
      return false;
    }
  });
}

/** Remove only this unfinished publication's projections. Other background
 * attempts may have appended records while the foreground tool was running. */
async function rollbackRecordedPublication(
  root: string,
  summary: WikiRunSummary,
  previous: WorkspaceWikiState,
  auditExisted: boolean,
): Promise<void> {
  const lock = await assertPathWithoutSymlink(root, runRecordLockPath(root));
  await withFileLock(lock, async () => {
    const receipt = await loadRecordedRun(root, summary.job_id);
    if (receipt && JSON.stringify(receipt) !== JSON.stringify(summary)) {
      throw new Error(buildWikiTerminalReceiptConflictError(summary.job_id));
    }
    const state = await loadState(root);
    if (state.last_attempt?.job_id === summary.job_id) {
      if (previous.last_attempt) state.last_attempt = previous.last_attempt;
      else delete state.last_attempt;
    }
    if (state.last_success?.job_id === summary.job_id) {
      if (previous.last_success) state.last_success = previous.last_success;
      else delete state.last_success;
      state.consecutive_failures += previous.consecutive_failures;
    }
    await saveState(root, state);
    const runs = runtimeRunsRoot(root);
    const audit = await assertPathWithoutSymlink(root, path.join(runs, `${summary.completed_at!.slice(0, 7)}.jsonl`));
    const raw = await fs.readFile(audit, 'utf8').catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    });
    const retained = raw.split('\n').filter((line) => {
      try { return (JSON.parse(line) as { job_id?: string }).job_id !== summary.job_id; }
      catch { return true; }
    }).join('\n');
    if (!retained && !auditExisted) {
      await fs.unlink(audit).then(() => syncDirectory(root, runs), (error) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      });
    } else if (retained !== raw) {
      await atomicWriteText(root, audit, retained);
    }
    if (receipt) await fs.unlink(await assertPathWithoutSymlink(root, terminalReceiptPath(root, summary.job_id)));
    if (receipt) await syncDirectory(root, path.dirname(terminalReceiptPath(root, summary.job_id)));
  });
}

/**
 * Persist a per-job terminal receipt before updating the state/audit
 * projections. The receipt keeps concurrent Agent completions idempotent if a
 * caller retries after an interrupted projection update.
  */
export async function recordRun(
  root: string,
  summary: WikiRunSummary,
): Promise<WikiRunSummary> {
  if (summary.status === 'running' || !summary.completed_at) {
    throw new Error(WIKI_MODEL_ERROR.completedRunRequired);
  }
  const lock = await assertPathWithoutSymlink(root, runRecordLockPath(root));
  return withFileLock(lock, async () => {
    const existing = await loadRecordedRun(root, summary.job_id);
    const canonical = existing ?? summary;
    if (existing && JSON.stringify(existing) !== JSON.stringify(summary)) {
      throw new Error(buildWikiTerminalReceiptConflictError(summary.job_id));
    }
    const state = await loadState(root);
    if (!existing && hasWikiPublicationOperation()
      && (canonical.status === 'published' || canonical.status === 'no_change')) {
      const audit = await assertPathWithoutSymlink(root,
        path.join(runtimeRunsRoot(root), `${canonical.completed_at!.slice(0, 7)}.jsonl`));
      const auditExisted = await fs.lstat(audit).then(() => true, (error) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      });
      const previousState = clone(state);
      onWikiPublicationRollback(() => rollbackRecordedPublication(root, canonical, previousState, auditExisted));
    }
    if (!existing) {
      await atomicJson(root, terminalReceiptPath(root, summary.job_id), summary);
    }

    if (state.last_attempt?.job_id !== canonical.job_id) {
      state.last_attempt = canonical;
      if (canonical.status === 'published' || canonical.status === 'no_change') {
        state.last_success = canonical;
        state.consecutive_failures = 0;
      } else if (canonical.status === 'failed') {
        state.consecutive_failures += 1;
      }
      await saveState(root, state);
    }

    const month = canonical.completed_at!.slice(0, 7);
    const runs = await assertPathWithoutSymlink(root, runtimeRunsRoot(root));
    await fs.mkdir(runs, { recursive: true });
    await assertPathWithoutSymlink(root, runs);
    const audit = await assertPathWithoutSymlink(root, path.join(runs, `${month}.jsonl`));
    let raw = '';
    try {
      raw = await fs.readFile(audit, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (!auditContainsJob(raw, canonical.job_id)) {
      await durableAppendText(root, audit, `${JSON.stringify(canonical)}\n`);
    }
    return canonical;
  });
}
