// 分层错误边界共享工具：统一 classify → log → 返回结构化结果。
// 不决定降级动作——降级是各边界自身的语义。

import type { A5Error, A5ErrorSource } from '@a5/sdk';
import { A5ErrorCode, isA5Error, truncateCauseChain } from '@a5/sdk';
import type { LogWriter } from '../../core/logging/writer.js';
import type { LogSource } from '../../core/logging/types.js';

// 'tool' 是引入的并发工具执行边界：单个 executeTool 的 throw 必须在此就地
// 降级，不得 reject 批次的 Promise.all（否则丢同批兄弟结果 + 破坏 tool_use/tool_result 配对）。
export type GuardKind =
  | 'turn'
  | 'autonomous'
  | 'source'
  | 'ipc'
  | 'process_top'
  | 'tool';

export interface GuardScope {
  kind: GuardKind;
  /** 默认 'harness'；source 边界传 'source' 等。 */
  source?: A5ErrorSource;
  workspaceId?: string;
  sessionId?: string;
  /** 可选诊断字段，合并进 logError 写入的 fields 对象（source_type / event_type 等）。 */
  fields?: Record<string, unknown>;
}

export type GuardResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: A5Error };

/** 把任意 throw 物归一成带 scope/stack/cause 的 A5Error。 */
export function toGuardedA5Error(err: unknown, scope: GuardScope): A5Error {
  if (isA5Error(err)) {
    const details = { ...(err.details ?? {}), scope: err.details?.['scope'] ?? scope.kind };
    return { ...err, details };
  }
  const native = err instanceof Error ? err : new Error(String(err));
  return {
    code: A5ErrorCode.HARNESS_INTERNAL,
    source: scope.source ?? 'harness',
    retryable: false,
    message: native.message,
    details: { scope: scope.kind },
    cause: serializeNativeCause(native),
  };
}

/** Preserve native cause diagnostics with the same three-level boundary budget. */
function serializeNativeCause(error: Error, depth = 0): NonNullable<A5Error['cause']> {
  return {
    name: error.name,
    message: error.message,
    ...(error.stack ? { stack: error.stack } : {}),
    ...(error.cause !== undefined && depth < 2 ? {
      cause: serializeNativeCause(error.cause instanceof Error ? error.cause : new Error(String(error.cause)), depth + 1),
    } : {}),
  };
}

/**
 * Map A5ErrorSource to the overlapping LogSource values.
 * Only 'source' needs remapping (→ 'harness'); the other five A5ErrorSource values
 * ('tool' | 'model' | 'hook' | 'plugin' | 'harness') are all valid LogSource members,
 * so the cast for those is sound. LogSource also has 'aci' and 'react' which have no
 * A5ErrorSource counterpart, but those are never produced here.
 */
function toLogSource(s: A5ErrorSource): LogSource {
  if (s === 'source') return 'harness';
  return s as LogSource;
}

/** 唯一的错误落盘入口：标准 `error` 字段 + 完整 stack/cause（截断到 3 层）。 */
export async function logError(writer: LogWriter, scope: GuardScope, err: unknown): Promise<void> {
  const a5 = truncateCauseChain(toGuardedA5Error(err, scope));
  const trace: Record<string, string> = {};
  if (scope.workspaceId) trace.workspace_id = scope.workspaceId;
  if (scope.sessionId) trace.session_id = scope.sessionId;
  await writer.write({
    level: 'error',
    source: toLogSource(a5.source),
    event: `error.${scope.kind}`,
    message: a5.message,
    error: a5,
    fields: { ...(scope.fields ?? {}), scope: scope.kind },
    ...(Object.keys(trace).length > 0 ? { trace } : {}),
  });
}

/**
 * Best-effort form of the canonical error logger. Diagnostic I/O must never
 * replace the primary operation's result; when the structured writer is not
 * available (or itself fails), retain a final stderr escape hatch.
 */
export async function logErrorBestEffort(
  writer: LogWriter | null | undefined,
  scope: GuardScope,
  err: unknown,
): Promise<void> {
  if (writer) {
    try {
      await logError(writer, scope, err);
      return;
    } catch (logErr) {
      try {
        process.stderr.write(
          `[logError] failed for ${scope.kind}: ${String(logErr)}; original: ${String(err)}\n`,
        );
      } catch {
        // stderr unavailable
      }
      return;
    }
  }
  try {
    process.stderr.write(
      `[logError] no writer for ${scope.kind}: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
    );
  } catch {
    // stderr unavailable
  }
}

/** 包一个跨边界回调：catch → log → 返回结构化结果，绝不向外 throw。 */
export async function runGuarded<T>(
  writer: LogWriter,
  scope: GuardScope,
  fn: () => Promise<T>,
): Promise<GuardResult<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    // Truncate once here so the returned error and the logged error are identical.
    // logError also calls truncateCauseChain internally, but on an already-truncated
    // A5Error that is idempotent (isA5Error passthrough + no-op on ≤3-deep chain).
    const a5 = truncateCauseChain(toGuardedA5Error(err, scope));
    // Logging failures are contained by the shared best-effort path so the
    // boundary still returns the original structured error.
    await logErrorBestEffort(writer, scope, a5);
    return { ok: false, error: a5 };
  }
}
