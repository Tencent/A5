import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { promisify } from 'node:util';
import {
  A5ErrorCode,
  type LLMMessage,
  type ProposalEvidenceRef,
  type SubmitProposalSynthesisInput,
  type ToolDefinition,
  type ToolResult,
} from '@a5/sdk';
import type { HarnessServices } from '../services.js';
import { read } from '../../react/tools/builtin/read.js';
import type { BuiltinToolContext } from '../../react/tools/types.js';
import type {
  RuntimeToolBinding,
  RuntimeToolProfile,
  ToolProfileExecutionContext,
} from '../../react/tools/profile.js';
import type {
  AnalysisRunRecord,
  EvidenceRecord,
  ProposalStoreFileV1,
  SupportingReadRef,
} from './types.js';
import { ProposalStore } from './store.js';
import { searchProposalWorkspace } from './workspace-search.js';
import {
  SynthesisValidationError,
  SYNTHESIS_SCHEMA,
  validateSynthesisInput,
  type SynthesisValidationIssue,
} from './validation.js';
import {
  PROPOSAL_SYNTHESIS_MESSAGES,
  PROPOSAL_SYNTHESIS_SYSTEM_PROMPT,
  PROPOSAL_SYNTHESIS_TOOL_DESCRIPTIONS,
  renderProposalPathError,
  renderProposalReadCallLimit,
  renderProposalReturnedBytesLimit,
  renderProposalSynthesisInitialPrompt,
  renderProposalValidationFailed,
} from '../../prompts.js';

const MAX_READ_CALLS = 32;
const MAX_RETURNED_BYTES = 2 * 1024 * 1024;
const MAX_TERMINAL_ATTEMPTS = 2;
const execFileAsync = promisify(execFile);
const GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

const READ_LIKE_TOOLS = new Set([
  'read',
  'memory_list',
  'memory_search',
  'memory_read',
  'workspace_wiki_page_list',
  'workspace_wiki_tag_list',
  'workspace_wiki_page_read',
  'read_evidence_ref',
  'search_workspace',
  'search_proposal_history',
  'read_proposal_history',
]);

export interface ProposalSynthesisAttemptSnapshot {
  submission: SubmitProposalSynthesisInput | null;
  supportingRefs: SupportingReadRef[];
  validation: {
    repair_used: boolean;
    errors: SynthesisValidationIssue[];
  };
  failure: { code: string; summary: string } | null;
  readCalls: number;
  returnedBytes: number;
  terminalAttempts: number;
}

/** Read exactly the immutable diff authorized by a workspace git-range ref. */
export async function readWorkspaceGitRange(
  workspaceRoot: string,
  rawPath: string,
  revision: { kind: 'git_range'; from?: string; to: string },
  signal?: AbortSignal,
): Promise<{ content: string; revision: string }> {
  if (
    !GIT_OBJECT_ID.test(revision.to) ||
    (revision.from !== undefined && !GIT_OBJECT_ID.test(revision.from))
  ) {
    throw new Error('invalid Git object ID');
  }
  const relative = normalizeWorkspaceRelativePath(rawPath, true);
  const target = path.join(workspaceRoot, relative);
  const stat = await fs.stat(target).catch(() => null);
  const nestedGit = stat?.isDirectory() === true &&
    await fs.stat(path.join(target, '.git')).catch(() => null) !== null;
  if (nestedGit) {
    const rootReal = await fs.realpath(workspaceRoot);
    const targetReal = await fs.realpath(target);
    const contained = path.relative(rootReal, targetReal);
    if (contained.startsWith('..') || path.isAbsolute(contained)) {
      throw new Error(PROPOSAL_SYNTHESIS_MESSAGES.resolvedPathOutsideWorkspace);
    }
  }
  const cwd = nestedGit ? target : workspaceRoot;
  const pathspec = nestedGit ? '.' : relative;
  const range = revision.from
    ? `${revision.from}..${revision.to}`
    : revision.to;
  const args = revision.from
    ? ['diff', '--no-ext-diff', '--no-color', '--unified=3', revision.from, revision.to, '--', pathspec]
    : ['show', '--no-ext-diff', '--no-color', '--format=', '--unified=3', revision.to, '--', pathspec];
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_RETURNED_BYTES + 1,
    ...(signal ? { signal } : {}),
  });
  return { content: stdout, revision: range };
}

/** Owns one in-memory, restart-discardable Proposal synthesis capability. */
export class ProposalSynthesisAttempt {
  readonly profile: RuntimeToolProfile;
  readonly initialMessages: LLMMessage[];
  readonly systemPrompt: string;

  private submission: SubmitProposalSynthesisInput | null = null;
  private readonly supportingRefs: SupportingReadRef[] = [];
  private readonly validationErrors: SynthesisValidationIssue[] = [];
  private failure: { code: string; summary: string } | null = null;
  private readCalls = 0;
  private returnedBytes = 0;
  private terminalAttempts = 0;
  private historySearches = 0;
  private readonly historySearchHits = new Set<string>();
  private readonly historyReads = new Set<string>();
  private readonly issuedRefs = new Map<string, ProposalEvidenceRef>();
  private readonly pendingSupportingByToolUse = new Map<string, SupportingReadRef[]>();
  private nextRef = 1;
  private readonly batchIds: Set<string>;
  private readonly evidenceById: Map<string, EvidenceRecord>;

  constructor(private readonly input: {
    services: HarnessServices;
    workspaceId: string;
    workspaceRoot: string;
    store: ProposalStore;
    evidence?: EvidenceRecord[];
    snapshot?: ProposalStoreFileV1;
    run: AnalysisRunRecord;
  }) {
    this.batchIds = new Set(input.run.evidence.map((entry) => entry.evidence_id));
    this.evidenceById = new Map(
      (input.evidence ?? input.snapshot?.evidence ?? [])
        .filter((record) => this.batchIds.has(record.evidence_id))
        .map((record) => [record.evidence_id, record]),
    );
    this.systemPrompt = PROPOSAL_SYNTHESIS_SYSTEM_PROMPT;
    this.initialMessages = proposalInitialMessages(input.evidence ?? input.snapshot?.evidence ?? [], input.run);
    this.profile = {
      profileId: `proposal:${input.run.analysis_run_id}:${input.run.attempt_count + 1}`,
      bindings: this.buildBindings(),
      lifecycleHooks: 'suppress',
      archiveToolResults: true,
      reportDiagnostic: (code, fields) => {
        void input.services.daemonLog.write({
          level: 'warn',
          source: 'harness',
          event: 'proposal.tool_profile_diagnostic',
          message: code,
          fields: { workspace_id: input.workspaceId, ...fields },
        }).catch(() => {});
      },
    };
  }

  snapshot(): ProposalSynthesisAttemptSnapshot {
    return {
      submission: this.submission ? structuredClone(this.submission) : null,
      supportingRefs: structuredClone(this.supportingRefs),
      validation: {
        repair_used: this.terminalAttempts > 1,
        errors: structuredClone(this.validationErrors),
      },
      failure: this.failure ? { ...this.failure } : null,
      readCalls: this.readCalls,
      returnedBytes: this.returnedBytes,
      terminalAttempts: this.terminalAttempts,
    };
  }

  private buildBindings(): RuntimeToolBinding[] {
    return [
      this.readBinding(),
      this.pluginBinding('memory_list', 'memory', (args) =>
        this.bindMemory(args, ['scope', 'dir'])),
      this.pluginBinding('memory_search', 'memory', (args) =>
        this.bindMemory(args, ['scope', 'query', 'limit'])),
      this.pluginBinding('memory_read', 'memory', (args) =>
        this.bindMemory(args, ['scope', 'path']),
        (args, result) => this.observeMemoryRead(args, result)),
      this.pluginBinding('workspace_wiki_page_list', 'workspace-wiki', (args) =>
        exactArguments(args, ['include_archived', 'query', 'tags', 'tag_mode', 'cursor', 'limit'])),
      this.pluginBinding('workspace_wiki_tag_list', 'workspace-wiki', (args) =>
        exactArguments(args, ['include_archived', 'cursor', 'limit'])),
      this.pluginBinding('workspace_wiki_page_read', 'workspace-wiki', (args) =>
        exactArguments(args, ['page_id']),
        (args, result) => this.observeWikiRead(args, result)),
      this.coreBinding(readEvidenceDefinition(), (args, context) =>
        this.readEvidenceRef(args, context)),
      this.coreBinding(searchWorkspaceDefinition(), (args) =>
        this.searchWorkspace(args)),
      this.coreBinding(searchHistoryDefinition(), (args) =>
        this.searchHistory(args)),
      this.coreBinding(readHistoryDefinition(), (args, context) =>
        this.readHistory(args, context)),
      this.terminalBinding(),
    ];
  }

  private readBinding(): RuntimeToolBinding {
    return this.withReadBudget({
      name: 'read',
      expectedProvider: { kind: 'builtin', id: 'harness' },
      bindArguments: async (args) => {
        exactArguments(args, ['path', 'offset', 'limit', 'section']);
        const relative = await resolveContainedPath(
          this.input.workspaceRoot,
          args['path'],
          false,
        );
        return { ...args, path: relative };
      },
      observeResult: async (args, result) => {
        if (result.type === 'error') return redactPathError('read', String(args['path'] ?? ''), result);
        const content = record(result.content);
        const text = typeof content?.['content'] === 'string' ? content['content'] : null;
        if (text === null) return result;
        const relative = String(args['path']);
        const absolute = path.join(this.input.workspaceRoot, relative);
        const digest = createHash('sha256').update(await fs.readFile(absolute)).digest('hex');
        const range = record(content?.['range']);
        this.supportingRefs.push({
          tool: 'read',
          ref: {
            kind: 'workspace_path',
            path: relative,
            revision: { kind: 'content_hash', value: digest },
          },
          revision: digest,
          ...(typeof range?.['start'] === 'number' && typeof range['end'] === 'number'
            ? { range: { start: range['start'], end: range['end'] } }
            : {}),
          returned_bytes: Buffer.byteLength(text, 'utf8'),
        });
        return result;
      },
    });
  }

  private pluginBinding(
    name: string,
    plugin: string,
    bindArguments?: RuntimeToolBinding['bindArguments'],
    observeResult?: RuntimeToolBinding['observeResult'],
  ): RuntimeToolBinding {
    return this.withReadBudget({
      name,
      expectedProvider: { kind: 'plugin', id: plugin },
      ...(bindArguments ? { bindArguments } : {}),
      ...(observeResult ? { observeResult } : {}),
    });
  }

  private coreBinding(
    definition: ToolDefinition,
    execute: NonNullable<RuntimeToolBinding['execute']>,
  ): RuntimeToolBinding {
    return this.withReadBudget({
      name: definition.name,
      expectedProvider: { kind: 'core', id: 'proposal-engine' },
      definition,
      bindArguments: (args) => exactArguments(
        args,
        Object.keys(
          record(definition.input_schema['properties']) ?? {},
        ),
      ),
      execute,
    });
  }

  private withReadBudget(binding: RuntimeToolBinding): RuntimeToolBinding {
    if (!READ_LIKE_TOOLS.has(binding.name)) return binding;
    const originalBind = binding.bindArguments;
    const originalObserve = binding.observeResult;
    return {
      ...binding,
      bindArguments: async (args, context) => {
        if (this.submission) throw new Error(PROPOSAL_SYNTHESIS_MESSAGES.terminalAlreadySubmitted);
        this.readCalls += 1;
        if (this.readCalls > MAX_READ_CALLS) {
          this.fail('RESOURCE_READ_CALLS', renderProposalReadCallLimit(MAX_READ_CALLS));
          throw new Error(this.failure!.summary);
        }
        return originalBind ? originalBind(args, context) : args;
      },
      observeResult: async (args, result, context) => {
        let next = result;
        if (next.type === 'ok') {
          const bytes = Buffer.byteLength(JSON.stringify(next.content) ?? '', 'utf8');
          if (this.returnedBytes + bytes > MAX_RETURNED_BYTES) {
            this.pendingSupportingByToolUse.delete(context.toolCall.tool_use_id);
            this.fail('RESOURCE_RETURNED_BYTES', renderProposalReturnedBytesLimit(MAX_RETURNED_BYTES));
            return toolError(A5ErrorCode.TOOL_EXECUTION_FAILED, this.failure!.summary);
          }
          this.returnedBytes += bytes;
          const pending = this.pendingSupportingByToolUse.get(
            context.toolCall.tool_use_id,
          );
          if (pending) this.supportingRefs.push(...pending);
        }
        this.pendingSupportingByToolUse.delete(context.toolCall.tool_use_id);
        if (originalObserve) {
          next = (await originalObserve(args, next, context)) ?? next;
        }
        return next;
      },
    };
  }

  private terminalBinding(): RuntimeToolBinding {
    return {
      name: 'submit_proposal_synthesis',
      expectedProvider: { kind: 'core', id: 'proposal-engine' },
      definition: terminalDefinition(),
      bindArguments: (args) => {
        if (this.submission) return args;
        this.terminalAttempts += 1;
        if (this.terminalAttempts > MAX_TERMINAL_ATTEMPTS) {
          this.fail('TERMINAL_ATTEMPT_LIMIT', PROPOSAL_SYNTHESIS_MESSAGES.terminalSubmissionLimitExceeded);
          throw new Error(this.failure!.summary);
        }
        return args;
      },
      execute: async (args) => {
        if (this.submission) {
          return toolError(A5ErrorCode.TOOL_INVALID_ARGS, PROPOSAL_SYNTHESIS_MESSAGES.terminalAlreadyAccepted);
        }
        const issues: SynthesisValidationIssue[] = [];
        let submission: SubmitProposalSynthesisInput | null = null;
        try {
          submission = validateSynthesisInput(args, this.batchIds);
        } catch (error) {
          if (error instanceof SynthesisValidationError) issues.push(...error.errors);
          else issues.push({ code: 'INVALID_SUBMISSION', summary: String(error) });
        }
        if (this.historySearches === 0) {
          issues.push({
            code: 'HISTORY_SEARCH_REQUIRED',
            summary: PROPOSAL_SYNTHESIS_MESSAGES.historySearchRequired,
          });
        }
        if (submission) {
          for (const [index, proposal] of submission.proposals.entries()) {
            if (
              proposal.reconsidered_from &&
              !this.historyReads.has(proposal.reconsidered_from)
            ) {
              issues.push({
                code: 'RECONSIDERATION_READ_REQUIRED',
                path: `proposals[${index}].reconsidered_from`,
                summary: PROPOSAL_SYNTHESIS_MESSAGES.reconsiderationReadRequired,
              });
            }
          }
        }
        if (issues.length > 0 || !submission) {
          if (this.validationErrors.length === 0) this.validationErrors.push(...issues);
          if (this.terminalAttempts >= MAX_TERMINAL_ATTEMPTS) {
            this.fail('INVALID_SYNTHESIS_OUTPUT', issues.map((issue) => issue.summary).join('; '));
          }
          return {
            type: 'error',
            error: {
              code: A5ErrorCode.TOOL_INVALID_ARGS,
              source: 'tool',
              retryable: false,
              message: renderProposalValidationFailed(issues),
              details: { errors: issues.slice(0, 32) },
            },
          };
        }
        this.submission = structuredClone(submission);
        return {
          type: 'ok',
          content: {
            accepted: true,
            proposal_count: submission.proposals.length,
            instruction: PROPOSAL_SYNTHESIS_MESSAGES.submissionAccepted,
          },
        };
      },
    };
  }

  private bindMemory(
    args: Record<string, unknown>,
    allowedKeys: string[],
  ): Record<string, unknown> {
    exactArguments(args, allowedKeys);
    if (args['scope'] !== 'workspace' && args['scope'] !== 'user') {
      throw new Error(PROPOSAL_SYNTHESIS_MESSAGES.invalidMemoryScope);
    }
    return args;
  }

  private observeMemoryRead(args: Record<string, unknown>, result: ToolResult): ToolResult {
    if (result.type !== 'ok') return result;
    const content = record(result.content);
    const text = typeof content?.['content'] === 'string' ? content['content'] : null;
    const logicalPath = typeof content?.['path'] === 'string'
      ? content['path']
      : String(args['path'] ?? '');
    if (text === null || !logicalPath) return result;
    const digest = sha256(text);
    if (args['scope'] === 'user') {
      this.supportingRefs.push({
        tool: 'memory_read',
        ref: {
          kind: 'user_memory_background',
          logical_path: logicalPath,
          content_hash: digest,
        },
        revision: digest,
        returned_bytes: Buffer.byteLength(text, 'utf8'),
      });
      return result;
    }
    this.supportingRefs.push({
      tool: 'memory_read',
      ref: {
        kind: 'workspace_path',
        path: path.posix.join('.a5/memory', logicalPath),
        revision: { kind: 'content_hash', value: digest },
      },
      revision: digest,
      returned_bytes: Buffer.byteLength(text, 'utf8'),
    });
    return result;
  }

  private observeWikiRead(args: Record<string, unknown>, result: ToolResult): ToolResult {
    if (result.type !== 'ok') return result;
    const page = record(record(result.content)?.['page']);
    if (!page) return result;
    const pageId = String(page['id'] ?? args['page_id'] ?? '');
    const body = typeof page['body_markdown'] === 'string'
      ? page['body_markdown']
      : JSON.stringify(page);
    const digest = sha256(body);
    this.supportingRefs.push({
      tool: 'workspace_wiki_page_read',
      ref: {
        kind: 'workspace_path',
        path: path.posix.join('.a5/wiki', pageId),
        revision: { kind: 'content_hash', value: digest },
      },
      revision: digest,
      returned_bytes: Buffer.byteLength(body, 'utf8'),
    });
    return result;
  }

  private async readEvidenceRef(
    args: Record<string, unknown>,
    context: ToolProfileExecutionContext,
  ): Promise<ToolResult> {
    const ref = this.resolveAuthorizedRef(args);
    if (ref.kind === 'workspace_path') {
      if (ref.revision?.kind === 'git_range') {
        let versioned: { content: string; revision: string };
        try {
          versioned = await readWorkspaceGitRange(
            this.input.workspaceRoot,
            ref.path,
            ref.revision,
            context.abort,
          );
        } catch {
          return toolError(
            A5ErrorCode.TOOL_INVALID_ARGS,
            PROPOSAL_SYNTHESIS_MESSAGES.workspaceRevisionChanged,
          );
        }
        const sliced = sliceText(
          versioned.content,
          integer(args['offset']) ? args['offset'] as number : undefined,
          integer(args['limit']) ? args['limit'] as number : undefined,
        );
        this.queueSupporting(context, {
          tool: 'read_evidence_ref',
          ref: structuredClone(ref),
          revision: versioned.revision,
          range: { start: sliced.range.start, end: sliced.range.end },
          returned_bytes: Buffer.byteLength(sliced.content, 'utf8'),
        });
        return { type: 'ok', content: sliced };
      }
      const relative = await resolveContainedPath(this.input.workspaceRoot, ref.path, true);
      const stat = await fs.stat(path.join(this.input.workspaceRoot, relative));
      if (!stat.isFile()) {
        return toolError(A5ErrorCode.TOOL_INVALID_ARGS, PROPOSAL_SYNTHESIS_MESSAGES.unreadableAuthorizedRef);
      }
      const result = await read.handler(
        {
          path: relative,
          ...(integer(args['offset']) ? { offset: args['offset'] as number } : {}),
          ...(integer(args['limit']) ? { limit: args['limit'] as number } : {}),
        },
        {
          ...context.toolCall,
          session: context.session,
          ...(context.abort ? { abort: context.abort } : {}),
        } as BuiltinToolContext,
      );
      if (result.type === 'error') return redactPathError('read_evidence_ref', relative, result);
      const content = record(result.content);
      const text = typeof content?.['content'] === 'string' ? content['content'] : '';
      const digest = createHash('sha256')
        .update(await fs.readFile(path.join(this.input.workspaceRoot, relative)))
        .digest('hex');
      if (ref.revision?.kind === 'content_hash' && ref.revision.value !== digest) {
        return toolError(
          A5ErrorCode.TOOL_INVALID_ARGS,
          PROPOSAL_SYNTHESIS_MESSAGES.workspaceRevisionChanged,
        );
      }
      const range = record(content?.['range']);
      this.queueSupporting(context, {
        tool: 'read_evidence_ref',
        ref: structuredClone(ref),
        revision: digest,
        ...(typeof range?.['start'] === 'number' && typeof range['end'] === 'number'
          ? { range: { start: range['start'], end: range['end'] } }
          : {}),
        returned_bytes: Buffer.byteLength(text, 'utf8'),
      });
      return result;
    }
    if (ref.kind === 'aci_node') {
      const node = this.input.services.aciFor(this.input.workspaceId).context.get(ref.node_id);
      if (!node) return toolError(A5ErrorCode.TOOL_NOT_FOUND, PROPOSAL_SYNTHESIS_MESSAGES.aciUnavailable);
      if (ref.revision && ref.revision !== node.updated_at) {
        return toolError(
          A5ErrorCode.TOOL_INVALID_ARGS,
          PROPOSAL_SYNTHESIS_MESSAGES.aciRevisionChanged,
        );
      }
      const content = { node };
      const bytes = Buffer.byteLength(JSON.stringify(content), 'utf8');
      this.queueSupporting(context, {
        tool: 'read_evidence_ref',
        ref: structuredClone(ref),
        revision: node.updated_at,
        returned_bytes: bytes,
      });
      return { type: 'ok', content };
    }
    const meta = await this.input.services.sessions.findMetaById(
      this.input.workspaceId,
      ref.session_id,
    );
    if (!meta || meta.type !== 'interactive') {
      return toolError(A5ErrorCode.TOOL_NOT_FOUND, PROPOSAL_SYNTHESIS_MESSAGES.sessionTurnUnavailable);
    }
    const session = await this.input.services.sessions.load(
      this.input.workspaceId,
      'interactive',
      ref.session_id,
    );
    const lines = (await session.loadDisplayMessages())
      .filter((line) => line.turn_id === ref.turn_id)
      .map((line) => ({ role: line.role, content: line.content }));
    if (lines.length === 0) return toolError(A5ErrorCode.TOOL_NOT_FOUND, PROPOSAL_SYNTHESIS_MESSAGES.sessionTurnUnavailable);
    const content = { session_id: ref.session_id, turn_id: ref.turn_id, messages: lines };
    const serialized = JSON.stringify(content);
    const digest = sha256(serialized);
    this.queueSupporting(context, {
      tool: 'read_evidence_ref',
      ref: structuredClone(ref),
      revision: digest,
      returned_bytes: Buffer.byteLength(serialized, 'utf8'),
    });
    return { type: 'ok', content };
  }

  private resolveAuthorizedRef(args: Record<string, unknown>): ProposalEvidenceRef {
    if (typeof args['ref_token'] === 'string') {
      const ref = this.issuedRefs.get(args['ref_token']);
      if (!ref) throw new Error(PROPOSAL_SYNTHESIS_MESSAGES.unknownRefToken);
      return structuredClone(ref);
    }
    const evidenceId = args['evidence_id'];
    const index = args['ref_index'];
    if (typeof evidenceId !== 'string' || !this.batchIds.has(evidenceId) || !integer(index)) {
      throw new Error(PROPOSAL_SYNTHESIS_MESSAGES.evidenceRefRequired);
    }
    const ref = this.evidenceById.get(evidenceId)?.refs[index as number];
    if (!ref) throw new Error(PROPOSAL_SYNTHESIS_MESSAGES.evidenceRefOutOfRange);
    return structuredClone(ref);
  }

  private async searchWorkspace(args: Record<string, unknown>): Promise<ToolResult> {
    const query = args['query'];
    if (typeof query !== 'string') throw new Error(PROPOSAL_SYNTHESIS_MESSAGES.queryMustBeString);
    const hits = await searchProposalWorkspace({
      services: this.input.services,
      workspaceId: this.input.workspaceId,
      workspaceRoot: this.input.workspaceRoot,
      query,
      ...(integer(args['limit']) ? { limit: args['limit'] as number } : {}),
    });
    return {
      type: 'ok',
      content: {
        results: hits.map((hit) => {
          const token = `proposal_ref_${this.nextRef++}`;
          this.issuedRefs.set(token, hit.ref);
          return {
            kind: hit.kind,
            title: hit.title,
            snippet: hit.snippet,
            ref_token: token,
          };
        }),
      },
    };
  }

  private async searchHistory(args: Record<string, unknown>): Promise<ToolResult> {
    const query = args['query'];
    if (typeof query !== 'string') throw new Error(PROPOSAL_SYNTHESIS_MESSAGES.queryMustBeString);
    const results = await this.input.store.searchProposalHistory(
      query,
      integer(args['limit']) ? args['limit'] as number : 10,
    );
    this.historySearches += 1;
    for (const result of results) this.historySearchHits.add(result.proposal_id);
    return { type: 'ok', content: { results } };
  }

  private async readHistory(
    args: Record<string, unknown>,
    context?: ToolProfileExecutionContext,
  ): Promise<ToolResult> {
    const proposalId = args['proposal_id'];
    if (typeof proposalId !== 'string' || !this.historySearchHits.has(proposalId)) {
      throw new Error(PROPOSAL_SYNTHESIS_MESSAGES.historyIdMustComeFromSearch);
    }
    const result = await this.input.store.readProposalHistory(proposalId);
    if (!result) return toolError(A5ErrorCode.TOOL_NOT_FOUND, PROPOSAL_SYNTHESIS_MESSAGES.historyUnavailable);
    this.historyReads.add(proposalId);
    const bytes = Buffer.byteLength(JSON.stringify(result.record), 'utf8');
    const supporting: SupportingReadRef = {
      tool: 'read_proposal_history',
      ref: result.ref,
      revision: result.ref.record_hash,
      returned_bytes: bytes,
    };
    if (context) this.queueSupporting(context, supporting);
    else this.supportingRefs.push(supporting);
    return { type: 'ok', content: result.record };
  }

  private queueSupporting(
    context: ToolProfileExecutionContext,
    supporting: SupportingReadRef,
  ): void {
    const key = context.toolCall.tool_use_id;
    const pending = this.pendingSupportingByToolUse.get(key);
    if (pending) pending.push(supporting);
    else this.pendingSupportingByToolUse.set(key, [supporting]);
  }

  private fail(code: string, summary: string): void {
    this.failure ??= { code, summary: summary.slice(0, 1024) };
  }
}

function proposalInitialMessages(
  records: EvidenceRecord[],
  run: AnalysisRunRecord,
): LLMMessage[] {
  const byId = new Map(records.map((record) => [record.evidence_id, record]));
  const evidence = run.evidence.map((entry) => byId.get(entry.evidence_id));
  return [{
    role: 'user',
    content: [{
      type: 'text',
      text: renderProposalSynthesisInitialPrompt({
        analysisRunId: run.analysis_run_id,
        policySnapshot: run.policy_snapshot,
        evidence,
      }),
    }],
  }];
}

async function resolveContainedPath(
  workspaceRoot: string,
  raw: unknown,
  allowInternal: boolean,
): Promise<string> {
  const normalized = normalizeWorkspaceRelativePath(raw, allowInternal);
  const rootReal = await fs.realpath(workspaceRoot);
  const targetReal = await fs.realpath(path.join(workspaceRoot, normalized));
  const relative = path.relative(rootReal, targetReal);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(PROPOSAL_SYNTHESIS_MESSAGES.resolvedPathOutsideWorkspace);
  }
  return normalized;
}

function normalizeWorkspaceRelativePath(raw: unknown, allowInternal: boolean): string {
  if (typeof raw !== 'string' || !raw || raw.includes('\0') || path.isAbsolute(raw) || raw.includes('\\')) {
    throw new Error(PROPOSAL_SYNTHESIS_MESSAGES.pathMustBeRelative);
  }
  const normalized = path.posix.normalize(raw);
  if (normalized !== raw || normalized === '..' || normalized.startsWith('../')) {
    throw new Error(PROPOSAL_SYNTHESIS_MESSAGES.pathEscapesWorkspace);
  }
  if (!allowInternal && (normalized === '.a5' || normalized.startsWith('.a5/'))) {
    throw new Error(PROPOSAL_SYNTHESIS_MESSAGES.internalPathUnreadable);
  }
  return normalized;
}

function readEvidenceDefinition(): ToolDefinition {
  return {
    name: 'read_evidence_ref',
    description: PROPOSAL_SYNTHESIS_TOOL_DESCRIPTIONS.readEvidence,
    input_schema: {
      type: 'object',
      properties: {
        evidence_id: { type: 'string' },
        ref_index: { type: 'integer', minimum: 0 },
        ref_token: { type: 'string' },
        offset: { type: 'integer', minimum: 1 },
        limit: { type: 'integer', minimum: 1 },
      },
      additionalProperties: false,
    },
  };
}

function searchWorkspaceDefinition(): ToolDefinition {
  return {
    name: 'search_workspace',
    description: PROPOSAL_SYNTHESIS_TOOL_DESCRIPTIONS.searchWorkspace,
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 256 },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  };
}

function searchHistoryDefinition(): ToolDefinition {
  return {
    name: 'search_proposal_history',
    description: PROPOSAL_SYNTHESIS_TOOL_DESCRIPTIONS.searchHistory,
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 512 },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  };
}

function readHistoryDefinition(): ToolDefinition {
  return {
    name: 'read_proposal_history',
    description: PROPOSAL_SYNTHESIS_TOOL_DESCRIPTIONS.readHistory,
    input_schema: {
      type: 'object',
      properties: { proposal_id: { type: 'string' } },
      required: ['proposal_id'],
      additionalProperties: false,
    },
  };
}

function terminalDefinition(): ToolDefinition {
  return {
    name: 'submit_proposal_synthesis',
    description: PROPOSAL_SYNTHESIS_TOOL_DESCRIPTIONS.submit,
    input_schema: SYNTHESIS_SCHEMA,
  };
}

function redactPathError(tool: string, relative: string, result: ToolResult): ToolResult {
  if (result.type !== 'error') return result;
  return {
    type: 'error',
    error: {
      ...result.error,
      message: renderProposalPathError(tool, relative),
      details: { path: relative },
    },
  };
}

function toolError(code: A5ErrorCode, message: string): ToolResult {
  return {
    type: 'error',
    error: { code, source: 'tool', retryable: false, message },
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function integer(value: unknown): boolean {
  return Number.isInteger(value) && (value as number) >= 0;
}

function sliceText(
  raw: string,
  offset?: number,
  limit?: number,
): { content: string; total_lines: number; range: { start: number; end: number } } {
  const lines = raw.split('\n');
  const total = lines.length;
  const start = Math.max(1, offset ?? 1);
  const end = limit !== undefined ? Math.min(total, start + limit - 1) : total;
  return {
    content: lines.slice(start - 1, end).join('\n'),
    total_lines: total,
    range: { start, end },
  };
}

function exactArguments(
  args: Record<string, unknown>,
  allowedKeys: string[],
): Record<string, unknown> {
  const allowed = new Set(allowedKeys);
  if (Object.keys(args).some((key) => !allowed.has(key))) {
    throw new Error(PROPOSAL_SYNTHESIS_MESSAGES.unexpectedToolArguments);
  }
  return args;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
