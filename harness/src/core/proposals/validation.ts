import type { SubmitProposalSynthesisInput } from '@a5/sdk';
import { PROPOSAL_SYNTHESIS_FIELD_GUIDANCE } from '../../prompts.js';

export interface SynthesisValidationIssue {
  code: string;
  path?: string;
  summary: string;
}

export class SynthesisValidationError extends Error {
  constructor(readonly errors: SynthesisValidationIssue[]) {
    super(errors.map((error) => error.summary).join('; '));
    this.name = 'SynthesisValidationError';
  }
}

export function parseSynthesisText(
  raw: string,
  batchIds: ReadonlySet<string>,
): SubmitProposalSynthesisInput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new SynthesisValidationError([{
      code: 'INVALID_JSON',
      summary: error instanceof Error ? error.message : 'invalid JSON',
    }]);
  }
  return validateSynthesisInput(parsed, batchIds);
}

export function validateSynthesisInput(
  parsed: unknown,
  batchIds: ReadonlySet<string>,
): SubmitProposalSynthesisInput {
  if (
    !isRecord(parsed) ||
    Object.keys(parsed).some((key) => key !== 'proposals') ||
    !Array.isArray(parsed['proposals'])
  ) {
    throw new SynthesisValidationError([{
      code: 'INVALID_ROOT',
      path: 'proposals',
      summary: 'root must contain only proposals array',
    }]);
  }
  if (parsed['proposals'].length > 16) {
    throw new SynthesisValidationError([{
      code: 'TOO_MANY_CANDIDATES',
      path: 'proposals',
      summary: 'proposals must contain at most 16 candidates',
    }]);
  }
  const errors: SynthesisValidationIssue[] = [];
  const proposals: SubmitProposalSynthesisInput['proposals'] = [];
  for (const [index, value] of parsed['proposals'].entries()) {
    const prefix = `proposals[${index}]`;
    if (!isRecord(value)) {
      errors.push({ code: 'INVALID_CANDIDATE', path: prefix, summary: 'candidate must be an object' });
      continue;
    }
    const allowed = new Set([
      'disposition',
      'title',
      'body',
      'why_now',
      'evidence_ids',
      'reconsidered_from',
    ]);
    if (Object.keys(value).some((key) => !allowed.has(key))) {
      errors.push({ code: 'UNKNOWN_FIELD', path: prefix, summary: 'candidate contains unknown fields' });
      continue;
    }
    const disposition = value['disposition'];
    const title = value['title'];
    const body = value['body'];
    const whyNow = value['why_now'];
    const evidenceIds = value['evidence_ids'];
    if (disposition !== 'auto' && disposition !== 'suggest' && disposition !== null) {
      errors.push({ code: 'INVALID_DISPOSITION', path: `${prefix}.disposition`, summary: 'invalid disposition' });
      continue;
    }
    if (typeof title !== 'string' || !title.trim() || [...title.trim()].length > 120) {
      errors.push({ code: 'INVALID_TITLE', path: `${prefix}.title`, summary: 'title must be 1-120 code points' });
      continue;
    }
    if (typeof body !== 'string' || !body.trim() || Buffer.byteLength(body.trim(), 'utf8') > 16 * 1024) {
      errors.push({ code: 'INVALID_BODY', path: `${prefix}.body`, summary: 'body must be non-empty and at most 16 KiB' });
      continue;
    }
    if (typeof whyNow !== 'string' || !whyNow.trim() || Buffer.byteLength(whyNow.trim(), 'utf8') > 4 * 1024) {
      errors.push({ code: 'INVALID_WHY_NOW', path: `${prefix}.why_now`, summary: 'why_now must be non-empty and at most 4 KiB' });
      continue;
    }
    if (
      !Array.isArray(evidenceIds) ||
      evidenceIds.length < 1 ||
      evidenceIds.length > 32 ||
      evidenceIds.some((id) => typeof id !== 'string' || !batchIds.has(id)) ||
      new Set(evidenceIds).size !== evidenceIds.length
    ) {
      errors.push({ code: 'INVALID_EVIDENCE', path: `${prefix}.evidence_ids`, summary: 'evidence_ids must contain 1-32 unique current-batch IDs' });
      continue;
    }
    if (value['reconsidered_from'] !== undefined && typeof value['reconsidered_from'] !== 'string') {
      errors.push({ code: 'INVALID_RECONSIDERATION', path: `${prefix}.reconsidered_from`, summary: 'reconsidered_from must be a string' });
      continue;
    }
    proposals.push({
      disposition,
      title: title.trim(),
      body: body.trim(),
      why_now: whyNow.trim(),
      evidence_ids: evidenceIds as string[],
      ...(typeof value['reconsidered_from'] === 'string'
        ? { reconsidered_from: value['reconsidered_from'] }
        : {}),
    });
  }
  if (errors.length > 0) throw new SynthesisValidationError(errors);
  return { proposals };
}

export const SYNTHESIS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['proposals'],
  properties: {
    proposals: {
      type: 'array',
      maxItems: 16,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['disposition', 'title', 'body', 'why_now', 'evidence_ids'],
        properties: {
          disposition: {
            enum: ['auto', 'suggest', null],
            description: PROPOSAL_SYNTHESIS_FIELD_GUIDANCE.disposition,
          },
          title: {
            type: 'string',
            minLength: 1,
            description: PROPOSAL_SYNTHESIS_FIELD_GUIDANCE.title,
          },
          body: {
            type: 'string',
            minLength: 1,
            description: PROPOSAL_SYNTHESIS_FIELD_GUIDANCE.body,
          },
          why_now: {
            type: 'string',
            minLength: 1,
            description: PROPOSAL_SYNTHESIS_FIELD_GUIDANCE.whyNow,
          },
          evidence_ids: {
            type: 'array',
            minItems: 1,
            maxItems: 32,
            uniqueItems: true,
            items: { type: 'string' },
            description: PROPOSAL_SYNTHESIS_FIELD_GUIDANCE.evidenceIds,
          },
          reconsidered_from: {
            type: 'string',
            description: PROPOSAL_SYNTHESIS_FIELD_GUIDANCE.reconsideredFrom,
          },
        },
      },
    },
  },
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
