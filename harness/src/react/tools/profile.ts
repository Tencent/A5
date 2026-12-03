import type {
  ToolCallContext,
  ToolDefinition,
  ToolResult,
} from '@a5/sdk';
import type { Session } from '../../core/session/index.js';

export type ToolProvider =
  | { kind: 'builtin'; id: 'harness' }
  | { kind: 'core'; id: string }
  | { kind: 'plugin'; id: string }
  | { kind: 'mcp'; id: string };

export interface ToolProfileExecutionContext {
  toolCall: ToolCallContext;
  session: Session;
  abort?: AbortSignal;
}

/**
 * Main-process capability used by one trusted execution. It is deliberately
 * absent from Session metadata and every wire contract: callers cannot mint or
 * widen it, and a daemon restart must create a fresh bounded attempt.
  */
export interface RuntimeToolBinding {
  name: string;
  expectedProvider: ToolProvider;
  /** Required only for Core-owned tools that are not in the global catalog. */
  definition?: ToolDefinition;
  bindArguments?: (
    args: Record<string, unknown>,
    context: ToolProfileExecutionContext,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  execute?: (
    args: Record<string, unknown>,
    context: ToolProfileExecutionContext,
  ) => Promise<ToolResult>;
  observeResult?: (
    args: Record<string, unknown>,
    result: ToolResult,
    context: ToolProfileExecutionContext,
  ) => Promise<ToolResult | void> | ToolResult | void;
}

export interface RuntimeToolProfile {
  readonly profileId: string;
  readonly bindings: readonly RuntimeToolBinding[];
  /** Explicit policy; profiles do not silently disable session plugin hooks. */
  readonly lifecycleHooks?: 'normal' | 'suppress';
  /** Defaults true so large read results still use the normal context archive. */
  readonly archiveToolResults?: boolean;
  /** Best-effort diagnostics for missing, shadowed, or drifted providers. */
  readonly reportDiagnostic?: (
    code: string,
    fields: Record<string, unknown>,
  ) => void;
}

export function sameToolProvider(left: ToolProvider, right: ToolProvider): boolean {
  return left.kind === right.kind && left.id === right.id;
}
