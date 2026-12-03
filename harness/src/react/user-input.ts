import type * as schema from '@agentclientprotocol/sdk';
import { isRecord } from '@a5/sdk';

export const REQUEST_USER_INPUT_TOOL_NAME = 'request_user_input';

export const REQUEST_USER_INPUT_EXCLUSIVE_BATCH_ERROR =
  'request_user_input must be the only tool in a batch; retry after receiving the user answer.';

export type RequestUserInputReason =
  | 'missing_detail'
  | 'fact_conflict'
  | 'confirm_plan'
  | 'preference'
  | 'safety_or_scope'
  | 'blocked'
  | 'other';

export interface RequestUserInputArgs {
  reason: RequestUserInputReason;
  message: string;
  questions: RequestUserQuestion[];
}

export interface RequestUserQuestion {
  id: string;
  label?: string;
  question: string;
  options?: RequestUserOption[];
  allow_free_text?: boolean;
  free_text_label?: string;
  required?: boolean;
}

export interface RequestUserOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface RequestUserInputRuntimeRequest extends RequestUserInputArgs {
  sessionId: string;
  toolCallId?: string;
}

export interface RequestUserInputRuntimeResponse {
  status: 'answered' | 'declined' | 'cancelled';
  answers: Record<string, UserInputAnswer>;
  answered_at: string;
}

export type UserInputAnswer =
  | {
      kind: 'option';
      option_id: string;
      label: string;
    }
  | {
      kind: 'free_text';
      text: string;
    }
  | {
      kind: 'empty';
    };

type ValidationResult =
  | { ok: true; value: RequestUserInputArgs }
  | { ok: false; message: string; details?: Record<string, unknown> };

const REASONS = new Set<RequestUserInputReason>([
  'missing_detail',
  'fact_conflict',
  'confirm_plan',
  'preference',
  'safety_or_scope',
  'blocked',
  'other',
]);

const ID_RE = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_MESSAGE = 500;
const MAX_QUESTION = 300;
const MAX_LABEL = 80;
const MAX_DESCRIPTION = 240;
export const MAX_FREE_TEXT_ANSWER = 2_000;

export function validateRequestUserInputArgs(raw: unknown): ValidationResult {
  if (!isRecord(raw)) {
    return invalid('request_user_input args must be an object');
  }
  const reason = raw['reason'];
  if (typeof reason !== 'string' || !REASONS.has(reason as RequestUserInputReason)) {
    return invalid('reason must be a valid request_user_input reason', { reason });
  }
  const message = raw['message'];
  if (!validText(message, 1, MAX_MESSAGE)) {
    return invalid(`message must be 1-${MAX_MESSAGE} characters`, {
      message_length: typeof message === 'string' ? message.length : null,
    });
  }
  const rawQuestions = raw['questions'];
  if (!Array.isArray(rawQuestions) || rawQuestions.length < 1 || rawQuestions.length > 3) {
    return invalid('questions must contain 1-3 items', {
      questions_length: Array.isArray(rawQuestions) ? rawQuestions.length : null,
    });
  }

  const seenQuestionIds = new Set<string>();
  const questions: RequestUserQuestion[] = [];
  for (let i = 0; i < rawQuestions.length; i++) {
    const q = rawQuestions[i];
    if (!isRecord(q)) return invalid(`questions[${i}] must be an object`);
    const id = q['id'];
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      return invalid(`questions[${i}].id must be lower snake_case, max 40 chars`, { id });
    }
    if (seenQuestionIds.has(id)) {
      return invalid(`duplicate question id: ${id}`, { id });
    }
    seenQuestionIds.add(id);

    const question = q['question'];
    if (!validText(question, 1, MAX_QUESTION)) {
      return invalid(`questions[${i}].question must be 1-${MAX_QUESTION} characters`, {
        id,
      });
    }
    const label = optionalText(q['label'], MAX_LABEL, `questions[${i}].label`);
    if (!label.ok) return label;
    const freeTextLabel = optionalText(
      q['free_text_label'],
      MAX_LABEL,
      `questions[${i}].free_text_label`,
    );
    if (!freeTextLabel.ok) return freeTextLabel;

    const rawOptions = Array.isArray(q['options']) ? q['options'] : [];
    if (q['options'] !== undefined && !Array.isArray(q['options'])) {
      return invalid(`questions[${i}].options must be an array when provided`, { id });
    }
    if (rawOptions.length > 0 && (rawOptions.length < 2 || rawOptions.length > 6)) {
      return invalid(`questions[${i}].options must contain 2-6 items`, {
        id,
        options_length: rawOptions.length,
      });
    }
    const options: RequestUserOption[] = [];
    const seenOptionIds = new Set<string>();
    for (let j = 0; j < rawOptions.length; j++) {
      const opt = rawOptions[j];
      if (!isRecord(opt)) return invalid(`questions[${i}].options[${j}] must be an object`);
      const optionId = opt['id'];
      if (typeof optionId !== 'string' || !ID_RE.test(optionId)) {
        return invalid(`questions[${i}].options[${j}].id must be lower snake_case, max 40 chars`, {
          id,
          option_id: optionId,
        });
      }
      if (seenOptionIds.has(optionId)) {
        return invalid(`duplicate option id in ${id}: ${optionId}`, { id, option_id: optionId });
      }
      seenOptionIds.add(optionId);
      const optLabel = opt['label'];
      if (!validText(optLabel, 1, MAX_LABEL)) {
        return invalid(`questions[${i}].options[${j}].label must be 1-${MAX_LABEL} characters`, {
          id,
          option_id: optionId,
        });
      }
      const description = optionalText(
        opt['description'],
        MAX_DESCRIPTION,
        `questions[${i}].options[${j}].description`,
      );
      if (!description.ok) return description;
      options.push({
        id: optionId,
        label: optLabel,
        ...(description.value ? { description: description.value } : {}),
        ...(opt['recommended'] === true ? { recommended: true } : {}),
      });
    }

    const allowFreeText = options.length === 0 ? true : q['allow_free_text'] === true;
    if (options.length === 0 && q['allow_free_text'] === false) {
      return invalid(`questions[${i}] has no options, so allow_free_text cannot be false`, { id });
    }
    questions.push({
      id,
      ...(label.value ? { label: label.value } : {}),
      question,
      ...(options.length > 0 ? { options } : {}),
      allow_free_text: allowFreeText,
      ...(freeTextLabel.value ? { free_text_label: freeTextLabel.value } : {}),
      required: q['required'] !== false,
    });
  }

  return {
    ok: true,
    value: {
      reason: reason as RequestUserInputReason,
      message,
      questions,
    },
  };
}

export function buildCreateElicitationRequest(
  req: RequestUserInputRuntimeRequest,
): schema.CreateElicitationRequest {
  const properties: Record<string, schema.ElicitationPropertySchema> = {};
  const required: string[] = [];
  for (const question of req.questions) {
    const opts = question.options ?? [];
    const allowFreeText = question.allow_free_text === true || opts.length === 0;
    const prop: schema.ElicitationPropertySchema = {
      type: 'string',
      title: question.label ?? question.question,
      description: question.question,
      maxLength: MAX_FREE_TEXT_ANSWER,
      ...(question.required !== false ? { minLength: 1 } : {}),
      ...(opts.length > 0 && !allowFreeText
        ? { oneOf: opts.map((opt) => ({ const: opt.id, title: opt.label })) }
        : {}),
    };
    properties[question.id] = prop;
    if (question.required !== false) required.push(question.id);
  }
  return {
    mode: 'form',
    sessionId: req.sessionId,
    ...(req.toolCallId ? { toolCallId: req.toolCallId } : {}),
    message: req.message,
    requestedSchema: {
      type: 'object',
      title: 'User input',
      description: req.message,
      properties,
      required,
    },
    _meta: {
      _a5_request_user_input: {
        version: 1,
        reason: req.reason,
        questions: req.questions,
      },
    },
  };
}

export function normalizeElicitationResponse(
  req: RequestUserInputRuntimeRequest,
  response: schema.CreateElicitationResponse,
): RequestUserInputRuntimeResponse {
  const answeredAt = new Date().toISOString();
  if (response.action === 'decline') {
    return { status: 'declined', answers: {}, answered_at: answeredAt };
  }
  if (response.action === 'cancel') {
    return { status: 'cancelled', answers: {}, answered_at: answeredAt };
  }

  const content = response.content ?? {};
  const metaAnswers = extractMetaAnswers(response._meta);
  const answers: Record<string, UserInputAnswer> = {};
  for (const question of req.questions) {
    const fromMeta = metaAnswers[question.id];
    const normalized = fromMeta
      ? normalizeMetaAnswer(question, fromMeta)
      : normalizeContentAnswer(question, content[question.id]);
    answers[question.id] = normalized;
  }
  return { status: 'answered', answers, answered_at: answeredAt };
}

export function cancelledUserInputResponse(): RequestUserInputRuntimeResponse {
  return {
    status: 'cancelled',
    answers: {},
    answered_at: new Date().toISOString(),
  };
}

export function summarizeRequestUserInputResult(
  result: unknown,
): string | null {
  if (!isRecord(result)) return null;
  const status = result['status'];
  if (status === 'declined') return 'User declined to answer.';
  if (status === 'cancelled') return 'User cancelled the input request.';
  if (status !== 'answered' || !isRecord(result['answers'])) return null;

  const lines: string[] = [];
  const answers = result['answers'];
  for (const [id, answer] of Object.entries(answers)) {
    if (!isRecord(answer)) continue;
    if (answer['kind'] === 'option') {
      const label = typeof answer['label'] === 'string' ? answer['label'] : answer['option_id'];
      lines.push(`User chose "${label}" for ${id}.`);
    } else if (answer['kind'] === 'free_text') {
      const text = typeof answer['text'] === 'string' ? answer['text'] : '';
      lines.push(`User answered ${id}: ${truncateForSummary(text)}.`);
    } else if (answer['kind'] === 'empty') {
      lines.push(`User left ${id} empty.`);
    }
  }
  return lines.length > 0 ? lines.join('\n') : 'User answered the input request.';
}

function normalizeMetaAnswer(question: RequestUserQuestion, raw: unknown): UserInputAnswer {
  if (!isRecord(raw)) return normalizeContentAnswer(question, undefined);
  if (raw['kind'] === 'empty') return { kind: 'empty' };
  if (raw['kind'] === 'option') {
    const optionId = typeof raw['option_id'] === 'string' ? raw['option_id'] : '';
    const option = (question.options ?? []).find((opt) => opt.id === optionId);
    return {
      kind: 'option',
      option_id: optionId,
      label: option?.label ?? (typeof raw['label'] === 'string' ? raw['label'] : optionId),
    };
  }
  if (raw['kind'] === 'free_text') {
    const text = typeof raw['text'] === 'string' ? raw['text'] : '';
    assertFreeTextLength(question.id, text);
    return text.length === 0 ? { kind: 'empty' } : { kind: 'free_text', text };
  }
  return normalizeContentAnswer(question, undefined);
}

function normalizeContentAnswer(
  question: RequestUserQuestion,
  value: schema.ElicitationContentValue | undefined,
): UserInputAnswer {
  if (value === undefined || value === null || value === '') {
    return { kind: 'empty' };
  }
  const text = Array.isArray(value) ? value.join(',') : String(value);
  const option = (question.options ?? []).find((opt) => opt.id === text);
  if (option) {
    return { kind: 'option', option_id: option.id, label: option.label };
  }
  if (question.allow_free_text === true || (question.options ?? []).length === 0) {
    assertFreeTextLength(question.id, text);
    return { kind: 'free_text', text };
  }
  return { kind: 'empty' };
}

function extractMetaAnswers(meta: unknown): Record<string, unknown> {
  if (!isRecord(meta)) return {};
  const a5 = meta['_a5_request_user_input'];
  if (!isRecord(a5) || !isRecord(a5['answers'])) return {};
  return a5['answers'];
}

function assertFreeTextLength(id: string, text: string): void {
  if (text.length > MAX_FREE_TEXT_ANSWER) {
    throw new Error(`free-text answer for ${id} exceeds ${MAX_FREE_TEXT_ANSWER} characters`);
  }
}

function optionalText(
  value: unknown,
  max: number,
  field: string,
): { ok: true; value?: string } | { ok: false; message: string; details?: Record<string, unknown> } {
  if (value === undefined || value === null) return { ok: true };
  if (typeof value !== 'string' || value.length > max) {
    return invalid(`${field} must be a string no longer than ${max} characters`, {
      field,
      length: typeof value === 'string' ? value.length : null,
    });
  }
  return value.length > 0 ? { ok: true, value } : { ok: true };
}

function validText(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max;
}


function invalid(message: string, details?: Record<string, unknown>): Extract<ValidationResult, { ok: false }> {
  return { ok: false, message, ...(details ? { details } : {}) };
}

function truncateForSummary(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= 120) return JSON.stringify(normalized);
  return JSON.stringify(`${normalized.slice(0, 117)}...`);
}
