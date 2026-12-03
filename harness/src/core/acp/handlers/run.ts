import { RequestError } from '@agentclientprotocol/sdk';
import type { HarnessServices } from '../../services.js';
import { RunAdmissionError } from '../../run/registry.js';
import type { ConnectionRef } from '../../run/types.js';

export async function handleList(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const sessionId = optionalString(params, 'session_id');
  const requestNonce = optionalString(params, 'request_nonce');
  if (requestNonce) {
    if (!sessionId) {
      throw RequestError.invalidParams({
        field: 'session_id',
        reason: 'required with request_nonce',
      });
    }
    try {
      return await services.runs.queryNonce({
        session_id: sessionId,
        request_nonce: requestNonce,
        ...(optionalString(params, 'daemon_instance_id')
          ? { daemon_instance_id: optionalString(params, 'daemon_instance_id')! }
          : {}),
      });
    } catch (err) {
      if (err instanceof RunAdmissionError) {
        throw RequestError.invalidRequest(
          { reason: err.reason, session_id: sessionId },
          err.message,
        );
      }
      throw err;
    }
  }
  return {
    runs: services.runs.list({
      ...(optionalString(params, 'workspace_id')
        ? { workspace_id: optionalString(params, 'workspace_id')! }
        : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
      include_terminal: params['include_terminal'] === true,
    }),
  };
}

export function handleAttach(
  services: HarnessServices,
  connection: ConnectionRef,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const runId = optionalString(params, 'run_id');
  const sessionId = optionalString(params, 'session_id');
  if ((runId ? 1 : 0) + (sessionId ? 1 : 0) !== 1) {
    throw RequestError.invalidParams({
      reason: 'provide exactly one of run_id or session_id',
    });
  }
  const fromSeq = optionalNonNegativeInt(params, 'from_seq');
  if (sessionId && fromSeq !== undefined) {
    throw RequestError.invalidParams({
      field: 'from_seq',
      reason: 'not supported with session_id',
    });
  }
  if (runId) {
    return {
      runs: services.runs.attach(connection, {
        run_id: runId,
        ...(fromSeq !== undefined ? { from_seq: fromSeq } : {}),
      }),
    };
  }
  const select = params['select'] ?? 'all';
  if (
    select !== 'all' &&
    select !== 'executing' &&
    select !== 'queued'
  ) {
    throw RequestError.invalidParams({
      field: 'select',
      reason: 'expected all, executing, or queued',
    });
  }
  return {
    runs: services.runs.attach(connection, {
      session_id: sessionId!,
      select,
    }),
  };
}

export function handleDetach(
  services: HarnessServices,
  connection: ConnectionRef,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const runId = optionalString(params, 'run_id');
  const sessionId = optionalString(params, 'session_id');
  if (!runId && !sessionId) {
    throw RequestError.invalidParams({
      reason: 'run_id or session_id is required',
    });
  }
  return {
    detached: services.runs.detach(connection.connection_id, {
      ...(runId ? { run_id: runId } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
    }),
  };
}

export function handleCancel(
  services: HarnessServices,
  params: Record<string, unknown>,
): Record<string, unknown> {
  return services.runs.cancel(requireString(params, 'run_id'));
}

export async function handleRespond(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return services.runs.respond(
    requireString(params, 'run_id'),
    requireString(params, 'interaction_id'),
    params['response'],
  );
}

function requireString(
  params: Record<string, unknown>,
  field: string,
): string {
  const value = optionalString(params, field);
  if (!value) {
    throw RequestError.invalidParams({ field, reason: 'required string' });
  }
  return value;
}

function optionalString(
  params: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = params[field];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function optionalNonNegativeInt(
  params: Record<string, unknown>,
  field: string,
): number | undefined {
  const value = params[field];
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw RequestError.invalidParams({
      field,
      reason: 'expected non-negative integer',
    });
  }
  return value as number;
}
