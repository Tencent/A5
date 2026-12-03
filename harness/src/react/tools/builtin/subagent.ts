import { A5ErrorCode, type ToolResult } from '@a5/sdk';
import {
  CANCEL_SUBAGENT_TOOL,
  INSPECT_SUBAGENT_TOOL,
  LIST_SUBAGENTS_TOOL,
  SPAWN_SUBAGENT_TOOL,
  renderSubagentDomainError,
} from '../../../prompts.js';
import {
  SubagentDomainError,
  type SpawnSubagentInput,
  type SubagentPublicStatus,
} from '../../../core/subagent/index.js';
import type { BuiltinTool, BuiltinToolContext } from '../types.js';

export const spawnSubagent: BuiltinTool<SpawnSubagentInput> = {
  name: 'spawn_subagent',
  ...SPAWN_SUBAGENT_TOOL,
  async handler(args, ctx): Promise<ToolResult> {
    if (
      (ctx.session.meta.type !== 'interactive' &&
        ctx.session.meta.subagent_delegation === undefined) ||
      !ctx.runId ||
      !ctx.approvedSubagentSpawnPlan
    ) {
      return domainError(
        new SubagentDomainError(
          (ctx.session.meta.type !== 'interactive' &&
            ctx.session.meta.subagent_delegation === undefined) || !ctx.runId
            ? 'parent_not_eligible'
            : 'admission_rejected',
          'spawn_subagent requires a Phase-A approved parent execution plan',
        ),
      );
    }
    try {
      const result = await ctx.subagents.spawn(args, {
        parentRunId: ctx.runId,
        parentSession: ctx.session,
        spawnToolCallId: ctx.tool_use_id,
        causalTrace: {
          trace_id: ctx.trace_id,
          span_id: ctx.span_id,
          workspace_id: ctx.workspace_id,
          session_id: ctx.session_id,
        },
        ...(ctx.abort ? { parentAbort: ctx.abort } : {}),
        requestPermission: ctx.requestPermission,
        resolveSkill: ctx.resolveSkill,
        ...(ctx.parentExecutionCaller
          ? { parentExecutionCaller: ctx.parentExecutionCaller }
          : {}),
      }, ctx.approvedSubagentSpawnPlan);
      return { type: 'ok', content: result };
    } catch (error) {
      if (error instanceof SubagentDomainError) return domainError(error);
      throw error;
    }
  },
};

export const inspectSubagent: BuiltinTool<{ run_id: string }> = {
  name: 'inspect_subagent',
  ...INSPECT_SUBAGENT_TOOL,
  async handler(args, ctx): Promise<ToolResult> {
    try {
      return {
        type: 'ok',
        content: await ctx.subagents.inspect(
          ctx.session.meta.workspace_id,
          ctx.session.meta.id,
          args.run_id,
        ),
      };
    } catch (error) {
      if (error instanceof SubagentDomainError) return domainError(error);
      throw error;
    }
  },
};

export const cancelSubagent: BuiltinTool<{ run_id: string; reason?: string }> = {
  name: 'cancel_subagent',
  ...CANCEL_SUBAGENT_TOOL,
  async handler(args, ctx): Promise<ToolResult> {
    try {
      return {
        type: 'ok',
        content: await ctx.subagents.cancel(
          ctx.session.meta.workspace_id,
          ctx.session.meta.id,
          args.run_id,
          args.reason,
        ),
      };
    } catch (error) {
      if (error instanceof SubagentDomainError) return domainError(error);
      throw error;
    }
  },
};

export const listSubagents: BuiltinTool<{
  status?: SubagentPublicStatus[];
  cursor?: string;
  limit?: number;
}> = {
  name: 'list_subagents',
  ...LIST_SUBAGENTS_TOOL,
  async handler(args, ctx): Promise<ToolResult> {
    try {
      return {
        type: 'ok',
        content: await ctx.subagents.list(
          ctx.session.meta.workspace_id,
          ctx.session.meta.id,
          args,
        ),
      };
    } catch (error) {
      if (error instanceof SubagentDomainError) return domainError(error);
      throw error;
    }
  },
};

function domainError(error: SubagentDomainError): ToolResult {
  return {
    type: 'error',
    error: {
      code:
        error.code === 'invalid_input' ||
        error.code === 'unknown_tool' ||
        error.code === 'forbidden_tool'
          ? A5ErrorCode.TOOL_INVALID_ARGS
          : error.code === 'permission_denied'
            ? A5ErrorCode.TOOL_PERMISSION_DENIED
            : A5ErrorCode.TOOL_EXECUTION_FAILED,
      source: 'tool',
      retryable: false,
      message: renderSubagentDomainError(error.code),
      details: { reason: error.code },
    },
  };
}
