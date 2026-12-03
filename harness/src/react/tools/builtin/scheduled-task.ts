import { A5ErrorCode, type ToolResult } from '@a5/sdk';
import { SCHEDULED_TASK_TOOL } from '../../../prompts.js';
import {
  SCHEDULED_TASK_MUTATION_ACTIONS,
  ScheduledTaskDomainError,
  type ScheduledTaskCommandInput,
} from '../../../core/scheduler/index.js';
import type { BuiltinTool } from '../types.js';

type ScheduledTaskArgs = Omit<
  ScheduledTaskCommandInput,
  'workspace_id' | 'actor' | 'client_request_id'
>;

const CREATE_PAYLOAD_FIELDS = [
  'name',
  'description',
  'prompt',
  'schedule',
  'enabled',
  'overlap_policy',
  'misfire_policy',
  'anchor_workspace_id',
] as const;

const PATCH_PAYLOAD_FIELDS = [
  'name',
  'description',
  'prompt',
  'schedule',
  'overlap_policy',
  'misfire_policy',
  'anchor_workspace_id',
] as const;

/**
 * Some model providers occasionally flatten the action payload even though the
 * tool schema nests it under `create` / `patch`. Normalize that provider-facing
 * shape once, before both semantic preview and execution, so an approved card
 * always describes the exact command that will be dispatched.
  */
export function normalizeScheduledTaskToolArgs(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const action = args['action'];
  const payloadKey =
    action === 'create' ? 'create' : action === 'update' ? 'patch' : null;
  if (!payloadKey) return args;

  const existingPayload = args[payloadKey];
  if (existingPayload !== undefined && !isObjectRecord(existingPayload)) {
    return args;
  }

  const fields =
    payloadKey === 'create' ? CREATE_PAYLOAD_FIELDS : PATCH_PAYLOAD_FIELDS;
  const payload: Record<string, unknown> = { ...existingPayload };
  let foundFlatField = false;
  for (const field of fields) {
    if (!Object.hasOwn(args, field)) continue;
    foundFlatField = true;
    if (!Object.hasOwn(payload, field)) payload[field] = args[field];
  }
  if (!foundFlatField) return args;

  const normalized = { ...args };
  for (const field of fields) delete normalized[field];
  normalized[payloadKey] = payload;
  return normalized;
}

export const scheduledTask: BuiltinTool<ScheduledTaskArgs> = {
  name: 'scheduled_task',
  ...SCHEDULED_TASK_TOOL,
  async handler(args, ctx): Promise<ToolResult> {
    if (ctx.session.meta.type !== 'interactive') {
      return {
        type: 'error',
        error: {
          code: A5ErrorCode.TOOL_PERMISSION_DENIED,
          source: 'tool',
          retryable: false,
          message: 'interactive_user_unavailable',
          details: { reason: 'interactive_user_unavailable' },
        },
      };
    }
    try {
      if (
        args.task_scope === 'global' &&
        args.action === 'update' &&
        args.patch?.anchor_workspace_id !== undefined &&
        args.patch.anchor_workspace_id !== ctx.session.meta.workspace_id
      ) {
        throw new ScheduledTaskDomainError(
          'scheduled_task_invalid',
          'assistant-initiated global anchor changes are limited to the current session workspace',
        );
      }
      const normalizedArgs =
        args.task_scope === 'global' &&
        args.action === 'create' &&
        isObjectRecord(args.create)
          ? {
              ...args,
              create: {
                ...args.create,
                anchor_workspace_id: ctx.session.meta.workspace_id,
              },
            }
          : args;
      const result = await ctx.commandScheduledTask({
        ...normalizedArgs,
        workspace_id: ctx.session.meta.workspace_id,
        actor: {
          kind: 'assistant',
          session_id: ctx.session.meta.id,
          tool_use_id: ctx.tool_use_id,
        },
        ...(SCHEDULED_TASK_MUTATION_ACTIONS.has(args.action)
          ? {
              client_request_id: `${ctx.session.meta.id}:${ctx.tool_use_id}`,
            }
          : {}),
      });
      return { type: 'ok', content: result };
    } catch (error) {
      if (error instanceof ScheduledTaskDomainError) {
        return {
          type: 'error',
          error: {
            code:
              error.code === 'scheduled_task_invalid'
                ? A5ErrorCode.TOOL_INVALID_ARGS
                : A5ErrorCode.TOOL_EXECUTION_FAILED,
            source: 'tool',
            retryable: error.retryable,
            message: error.message,
            details: { reason: error.code, ...error.details },
          },
        };
      }
      throw error;
    }
  },
};

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
