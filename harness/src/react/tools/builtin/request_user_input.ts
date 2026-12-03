// `request_user_input` builtin tool.
//
// Lets the model ask the user a small structured question set and resumes the
// same ReAct turn with the answer as a normal tool_result.

import { A5ErrorCode } from '@a5/sdk';
import type { BuiltinTool } from '../types.js';
import {
  REQUEST_USER_INPUT_TOOL,
  REQUEST_USER_INPUT_INTERACTIVE_ONLY_MESSAGE,
  REQUEST_USER_INPUT_UNAVAILABLE_MESSAGE,
} from '../../../prompts.js';
import {
  REQUEST_USER_INPUT_TOOL_NAME,
  type RequestUserInputArgs,
  type RequestUserInputRuntimeResponse,
  validateRequestUserInputArgs,
} from '../../user-input.js';

export const requestUserInput: BuiltinTool<
  RequestUserInputArgs,
  RequestUserInputRuntimeResponse
> = {
  name: REQUEST_USER_INPUT_TOOL_NAME,
  ...REQUEST_USER_INPUT_TOOL,
  async handler(args, ctx) {
    const parsed = validateRequestUserInputArgs(args);
    if (!parsed.ok) {
      return {
        type: 'error',
        error: {
          code: A5ErrorCode.TOOL_INVALID_ARGS,
          source: 'tool',
          retryable: false,
          message: parsed.message,
          ...(parsed.details ? { details: parsed.details } : {}),
        },
      };
    }

    if (ctx.session.meta.type === 'autonomous') {
      return {
        type: 'error',
        error: {
          code: A5ErrorCode.TOOL_EXECUTION_FAILED,
          source: 'tool',
          retryable: true,
          message: REQUEST_USER_INPUT_INTERACTIVE_ONLY_MESSAGE,
          details: { reason: 'interactive_user_unavailable' },
        },
      };
    }

    if (!ctx.requestUserInput) {
      return {
        type: 'error',
        error: {
          code: A5ErrorCode.TOOL_EXECUTION_FAILED,
          source: 'tool',
          retryable: false,
          message: REQUEST_USER_INPUT_UNAVAILABLE_MESSAGE,
          details: { reason: 'elicitation_unavailable' },
        },
      };
    }

    try {
      const result = await ctx.requestUserInput({
        ...parsed.value,
        sessionId: ctx.session_id,
        toolCallId: ctx.tool_use_id,
      });
      return {
        type: 'ok',
        content: result,
      };
    } catch (err) {
      return {
        type: 'error',
        error: {
          code: A5ErrorCode.TOOL_EXECUTION_FAILED,
          source: 'tool',
          retryable: false,
          message: (err as Error).message,
          details: { reason: 'elicitation_failed' },
        },
      };
    }
  },
};
