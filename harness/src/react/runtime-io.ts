// IO surface the ReAct engine consumes from the ACP layer.
//
// The Agent (`core/acp/agent.ts`) constructs a `RuntimeIO` per prompt call and
// hands it to `engine.runTurn`. This keeps engine.ts ACP-agnostic — tests can
// pass in a fake `RuntimeIO` without spinning up the SDK.

import type * as schema from '@agentclientprotocol/sdk';
import type {
  RequestUserInputRuntimeRequest,
  RequestUserInputRuntimeResponse,
} from './user-input.js';

export interface RuntimeIO {
  /** In-memory source publication after the run owner durably commits success. */
  afterSuccessfulRun?: (effect: () => Promise<void>) => void;
  /** ACP `session/request_permission`. Returns the user's decision. */
  requestPermission: (
    params: schema.RequestPermissionRequest,
  ) => Promise<schema.RequestPermissionResponse>;
  /**
   * ACP `elicitation/create` bridge used by the builtin `request_user_input`.
   * Optional so older clients/tests can omit it; the tool degrades with a
   * model-visible error when unavailable.
 */
  requestUserInput?: (
    params: RequestUserInputRuntimeRequest,
  ) => Promise<RequestUserInputRuntimeResponse>;
  /** ACP `session/update` notification — streamed chunks, tool call events, etc. */
  sessionUpdate: (params: schema.SessionNotification) => Promise<void>;
  /**
   * Generic ACP extension notification — drives the `_a5/*` channel set
   * (e.g. `_a5/session/context_usage` telemetry and
   * `_a5/session/title_changed`). Optional so plain mocks / tests
   * don't have to wire it up; the
   * engine treats absence as silently dropping the push.
 */
  extNotification?: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<void>;
  /**
   * Session-scoped, non-run notification. Unlike `extNotification`, this does
   * not consume a run sequence or enter EventTail and is delivered to every
   * connection currently subscribed to the session.
 */
  sessionNotification?: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<void>;
  /**
   * Daemon-internal durable handoff checkpoint. Registry-owned runs use this
   * to retire their admission journal only after the user line is on disk.
 */
  runCheckpoint?: (checkpoint: {
    type: 'user_message_persisted';
    turn_id: string;
  }) => Promise<void>;
  /** Honored by long-running steps (LLM stream, bash). Aborted on `session/cancel`. */
  abort?: AbortSignal;
}
