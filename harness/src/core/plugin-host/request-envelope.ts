import {
  PLUGIN_REQUEST_ENVELOPE_FIELDS,
  type PluginRequestEnvelope,
  type TraceFields,
} from '@a5/sdk/ipc';

/** Keep unknown business fields intact so the receiving domain can reject them. */
export function splitPluginRequestEnvelope(params: Record<string, unknown>): {
  envelope: Record<string, unknown>;
  payload: Record<string, unknown>;
} {
  const entries = Object.entries(params);
  return {
    envelope: Object.fromEntries(entries.filter(([key]) =>
      Object.hasOwn(PLUGIN_REQUEST_ENVELOPE_FIELDS, key))),
    payload: Object.fromEntries(entries.filter(([key]) =>
      !Object.hasOwn(PLUGIN_REQUEST_ENVELOPE_FIELDS, key))),
  };
}

/** Only declared metadata can flow out of the ambient trace into IPC params. */
export function enrichPluginRequest(
  params: Record<string, unknown>,
  trace: TraceFields,
  attribution: Pick<PluginRequestEnvelope, 'publisher_plugin' | 'caller_invocation_token'>,
  method: string,
): Record<string, unknown> {
  const pluginParams = { ...params };
  // Omit is compile-time only: JS plugins can still supply these fields.
  // Remove forged values even when the host has no value to overwrite them.
  delete pluginParams['caller_invocation_token'];
  if (method === 'main/publish_proposal_evidence') delete pluginParams['session_id'];
  return {
    ...splitPluginRequestEnvelope({ ...trace }).envelope,
    ...pluginParams,
    // Preserve host-bound identity even if plugin-authored params forge it.
    ...splitPluginRequestEnvelope(attribution).envelope,
  };
}
