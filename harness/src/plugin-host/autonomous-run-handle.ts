import type {
  AutonomousExecutionHandle,
  AutonomousExecutionResult,
  RunCancelResult,
  RunStatus,
} from '@a5/sdk/runtime';
import type { GetRunResponse } from '@a5/sdk/ipc';

const INITIAL_POLL_DELAY_MS = 500;
const MAX_POLL_DELAY_MS = 2_000;
const MAX_TRANSIENT_ERROR_DELAY_MS = 5_000;

export interface AutonomousRunTransport {
  getRun(signal?: AbortSignal): Promise<GetRunResponse>;
  cancelRun(reason?: string): Promise<RunCancelResult>;
}

interface PollingOptions {
  initialDelayMs?: number;
  maxDelayMs?: number;
  maxTransientErrorDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onTransientQueryError?: (error: unknown) => void;
}

/**
 * Wrap the short pluginHost IPC operations in the SDK's deep RunHandle
 * interface. Each wait owns only its observer; aborting it never calls cancel.
  */
export function createAutonomousExecutionHandle(
  identity: { run_id: string; session_id: string },
  transport: AutonomousRunTransport,
  polling: PollingOptions = {},
): AutonomousExecutionHandle {
  const initialDelayMs = polling.initialDelayMs ?? INITIAL_POLL_DELAY_MS;
  const maxDelayMs = polling.maxDelayMs ?? MAX_POLL_DELAY_MS;
  const maxTransientErrorDelayMs =
    polling.maxTransientErrorDelayMs ?? MAX_TRANSIENT_ERROR_DELAY_MS;
  const sleep = polling.sleep ?? delay;

  const query = async (signal?: AbortSignal): Promise<RunStatus<AutonomousExecutionResult>> => {
    const status = await transport.getRun(signal);
    if (status.state === 'not_found') {
      throw new Error(
        `autonomous run not found, expired, or not owned: ${identity.run_id}`,
      );
    }
    return status;
  };

  return {
    run_id: identity.run_id,
    session_id: identity.session_id,
    getStatus: () => query(),
    wait: async (options = {}) => {
      let pollDelayMs = initialDelayMs;
      let transientErrorDelayMs = initialDelayMs;
      while (true) {
        throwIfAborted(options.signal);
        let status: RunStatus<AutonomousExecutionResult>;
        try {
          status = await query(options.signal);
          transientErrorDelayMs = initialDelayMs;
        } catch (error) {
          if (options.signal?.aborted) throw abortReason(options.signal);
          if (!isRetryableQueryError(error)) throw error;
          polling.onTransientQueryError?.(error);
          await sleep(transientErrorDelayMs, options.signal);
          transientErrorDelayMs = Math.min(
            maxTransientErrorDelayMs,
            Math.max(initialDelayMs, transientErrorDelayMs * 2),
          );
          continue;
        }

        if (status.state === 'completed') return status.result;
        if (status.state === 'failed') {
          throw new Error(
            status.stop_reason
              ? `${status.error} (stop_reason=${status.stop_reason})`
              : status.error,
          );
        }
        if (status.state === 'cancelled') {
          throw new Error(`autonomous run cancelled: ${status.stop_reason}`);
        }

        await sleep(pollDelayMs, options.signal);
        pollDelayMs = Math.min(
          maxDelayMs,
          Math.max(initialDelayMs, pollDelayMs * 2),
        );
      }
    },
    cancel: (reason) => transport.cancelRun(reason),
  };
}

function isRetryableQueryError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /timed out|timeout|backpressure|temporarily unavailable/i.test(message);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortReason(signal);
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError');
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, Math.max(0, ms));
    const onAbort = (): void => {
      clearTimeout(timer);
      cleanup();
      reject(abortReason(signal!));
    };
    const cleanup = (): void => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
