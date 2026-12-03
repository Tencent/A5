import { A5ErrorCode, type PermissionRule, type ToolDefinition } from '@a5/sdk';
import { defineTool, ipcRequest } from '@a5/sdk/runtime';
import {
  SEMANTIC_DB_INACTIVE_MESSAGE,
  SEMANTIC_DB_SQL_DESCRIPTION,
  SEMANTIC_DB_TOOL_DESCRIPTION,
  semanticDbFailureMessage,
} from './prompts.js';

let activeGenerationId: string | null = null;

export const SEMANTIC_DB_PERMISSION: PermissionRule = {
  effect: 'allow',
  pattern: 'semantic_db',
};

export function setActiveSemanticGeneration(generationId: string | null): void {
  activeGenerationId = generationId;
}

export const semanticDbTool = defineTool<{ sql: string }, unknown>({
  name: 'semantic_db',
  description: SEMANTIC_DB_TOOL_DESCRIPTION,
  input_schema: {
    type: 'object',
    properties: {
      sql: { type: 'string', description: SEMANTIC_DB_SQL_DESCRIPTION },
    },
    required: ['sql'],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    if (!activeGenerationId) {
      return {
        type: 'error',
        error: {
          code: A5ErrorCode.TOOL_PERMISSION_DENIED,
          source: 'tool',
          retryable: false,
          message: SEMANTIC_DB_INACTIVE_MESSAGE,
        },
      };
    }
    try {
      const result = await ipcRequest('main/execute_aci_semantic_db', {
        workspace_id: ctx.workspace_id,
        generation_id: activeGenerationId,
        sql: args.sql,
      });
      return { type: 'ok', content: result };
    } catch (error) {
      ctx.log('error', 'semantic_db IPC failed', {
        generation_id: activeGenerationId,
        error: serializeSemanticDbLogError(error),
      });
      return {
        type: 'error',
        error: {
          code: A5ErrorCode.TOOL_EXECUTION_FAILED,
          source: 'tool',
          retryable: true,
          message: semanticDbFailureMessage(),
        },
      };
    }
  },
});

function serializeSemanticDbLogError(
  error: unknown,
  remainingCauseDepth = 3,
): Record<string, unknown> {
  if (!(error instanceof Error)) return { message: String(error) };
  const code = (error as NodeJS.ErrnoException).code;
  return {
    name: error.name,
    message: error.message,
    ...(typeof code === 'string' ? { code } : {}),
    ...(error.stack ? { stack: error.stack } : {}),
    ...(remainingCauseDepth > 0 && error.cause !== undefined
      ? { cause: serializeSemanticDbLogError(error.cause, remainingCauseDepth - 1) }
      : {}),
  };
}

export const SEMANTIC_BUILD_TOOLS: ToolDefinition[] = [
  semanticDbTool as unknown as ToolDefinition,
];
