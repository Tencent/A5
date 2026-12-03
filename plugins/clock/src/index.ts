// @a5/plugin-clock
//
// The system prompt's `Session started` line is frozen into the session
// snapshot, so a session that lives past midnight leaves the model with a
// possibly-stale date and no way to learn the real one. That failure is
// silent: the model does not error, it just answers "today" wrong — and in
// Memory / Wiki those dates become durable.
//
// This plugin injects one short steering message on the first user turn of a
// new calendar day, carrying the absolute date plus its IANA timezone.
//
// Deliberately minimal: one hook, no tools, no sources, no scheduled tasks,
// no system-prompt section. Everything else is reused:
//   - `session.user_message` fires only for interactive user turns, so idle
//     and autonomous sessions are untouched without any extra guard;
//   - `additional_context` + `annotations` ride the existing steering queue,
//     which already persists annotations only after a model call succeeds;
//   - `supersede_key` keeps a retried turn from queueing two dates at once;
//   - `session_annotation_index` projects the delivered date onto SessionMeta
//     so dedup survives compact, truncate and daemon restarts.

import { defineHook } from '@a5/sdk/runtime';
import type { HookResult, PluginManifest } from '@a5/sdk';
import { CURRENT_DATE_NAMESPACE } from './annotation.js';
import { currentDateHook } from './hooks.js';
import { PLUGIN_DESCRIPTION } from './prompts.js';

const PLUGIN_NAME = 'clock';

const userMessageHook = defineHook(
  'session.user_message',
  async (payload): Promise<HookResult<'session.user_message'>> =>
    currentDateHook(payload),
  { id: 'clock-current-date' },
);

export default function register(): PluginManifest {
  return {
    name: PLUGIN_NAME,
    version: '0.1.0',
    sdk_version: '^0.1.0',
    description: PLUGIN_DESCRIPTION,
    hooks: [userMessageHook],
    session_annotation_index: [CURRENT_DATE_NAMESPACE],
  };
}

export {
  CURRENT_DATE_NAMESPACE,
  CURRENT_DATE_SLOT,
  currentDateAnnotations,
  parseCurrentDateIdentity,
} from './annotation.js';
export { currentDateHook } from './hooks.js';
export { renderCurrentDateSteering } from './prompts.js';
