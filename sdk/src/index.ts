// @a5/sdk — public type surface
// Plugin authors and harness internals import from this entry. The two
// subpaths `@a5/sdk/runtime` and `@a5/sdk/ipc` are exported separately:
//   - `/runtime` carries module-level state (defineHook collectors etc.) —
//     importing it transitively from `.` would pull that state everywhere
//   - `/ipc` is harness/pluginHost-only; plugin authors should not depend on it

export const SDK_VERSION = '0.1.34' as const;

export { FILE_CHANGES_ANNOTATION, isWorkspaceFilePath, parseFileChanges } from './file-reference.js';
export type { FileChange } from './file-reference.js';

export {
  computeBackoffDelay,
  envPositiveInt,
  runRetryBackoffFromEnv,
  DEFAULT_RUN_RETRY_BACKOFF,
  isRecord,
  classifyRunSequence,
  replayNeedsImmediateReload,
  GUI_REMINDER_MARKERS,
  GUI_REMINDER_END,
  guiReminderTailPattern,
} from './utils.js';
export type { BackoffParams, RunSequenceDisposition } from './utils.js';

// Core-owned autonomous execution handles. Type-only re-exports
// keep the stateful runtime module out of this entry's JavaScript graph.
export type {
  RunHandle,
  RunStatus,
  RunCancelResult,
  AutonomousExecutionResult,
  AutonomousExecutionHandle,
} from './runtime.js';

// error model
export {
  A5ErrorCode,
  A5_ERROR_CAUSE_MAX_DEPTH,
  truncateCauseChain,
  isA5Error,
  extractA5Error,
} from './error.js';
export type { A5Error, A5ErrorSource, SerializedNativeError } from './error.js';

// permissions
export type { PermissionRule } from './permission.js';

// proposal evidence / unified Inbox
export type {
  ProposalCadence,
  ProposalSignalClass,
  ProposalEvidenceSourceDefinition,
  ProposalEvidenceRef,
  ProposalEvidenceMetrics,
  PublishedProposalEvidenceMetrics,
  PublishProposalEvidenceInput,
  PublishProposalEvidenceResult,
  PublishEvidenceErrorCode,
  PublishEvidenceError,
  InboxStatus,
  InboxRelated,
  InboxNavigationAction,
  InboxItemBase,
  CoreProposalRecord,
  SchedulerNotificationRecord,
  CoreInboxItem,
  SubmitProposalSynthesisInput,
} from './proposal.js';

// hidden semantic annotations
export {
  MAX_ANNOTATIONS_BYTES,
  normalizeAnnotations,
} from './annotations.js';
export type { Annotations, JsonValue } from './annotations.js';

// user-local calendar clock
export {
  resolveUserTimeZone,
  localDateKey,
  formatLocalDateTime,
  isCalendarDateKey,
  isSupportedTimeZone,
} from './clock.js';

// source-owned Activity
export {
  sanitizeActivityFailure,
  activityHistoryPolicy,
  isActivityTimestamp,
  isActivityDisplay,
  ACTIVITY_HISTORY_MAX_DAYS,
  ACTIVITY_HISTORY_MAX_RECORDS,
} from './activity.js';
export type {
  ActivityDisplayTextV1,
  ActivityDisplayV1,
  ActivityControl,
  ActivityControlKind,
  ActivityKind,
  ActivityProjectionDiagnostic,
  ActivitySourceContext,
  ActivitySourceProvider,
  ActivityState,
  ActivityTarget,
  SemanticActivitySnapshotV1,
  SemanticActivityWorkUnitV1,
} from './activity.js';

// llm (re-exported Anthropic Messages API types)
export type {
  LLMMessage,
  LLMResponse,
  LLMContentBlock,
  LLMContentBlockParam,
  LLMStreamEvent,
  LLMTool,
  LLMStopReason,
  LLMUsage,
} from './llm.js';

// persisted conversation → model-visible message mapping
export { conversationLineToLLMMessage } from './conversation.js';
export type { ModelConversationLine } from './conversation.js';

// tool
export { annotated, err, isAnnotatedToolOutput, ok } from './tool.js';
export type {
  AnnotatedToolOutput,
  ToolDefinition,
  ToolCallContext,
  ToolResult,
  JSONSchema,
} from './tool.js';

// skill
export type { SkillManifest } from './skill.js';

// aci
export { isContextNode, isSemanticNode, isSummaryStale } from './aci.js';
export type {
  AciContextNode,
  AciSemanticNode,
  AciRelatedContextRef,
  AciMention,
  AciNode,
  SemanticRebuildStatusView,
  SemanticBuildReason,
  SemanticBuildPhase,
  SemanticBuildStatistics,
  PreparedSemanticBuild,
  SemanticBuildIssue,
  PublishSemanticBuildResult,
  SemanticDbResult,
  SemanticBuildStatusView,
  SemanticBuildProbe,
} from './aci.js';

// running-session view — DTO plugins consume from the
// main/list_running_sessions IPC; the IPC machinery itself stays in `/ipc`.
export type { RecentMemoryView, RecentSessionView, RunningSessionView } from './ipc.js';

// bounded text query/ranking shared by Core and built-in workspace plugins
export {
  compileBoundedTextQuery,
  scoreBoundedTextQuery,
} from './search.js';
export type { BoundedTextQuery } from './search.js';

// source
export type {
  SourceContract,
  SourceEvent,
  SourceEventOrigin,
  SourceResetReason,
  SourceSubscription,
} from './source.js';

// events
export { EVENT_NAMES } from './events/index.js';
export type {
  EventMap,
  EventName,
  EventPayload,
  SessionStartPayload,
  SessionUserMessagePayload,
  SessionBeforeModelCallPayload,
  SessionAfterModelCallPayload,
  SessionPreToolUsePayload,
  SessionPostToolUsePayload,
  SessionErrorPayload,
  SessionStopPayload,
  WorkspaceAciNodeCreatedPayload,
  WorkspaceAciNodeChangedPayload,
  WorkspaceAciNodeDeletedPayload,
  WorkspaceAciNodeMovedPayload,
  WorkspaceSessionSpawnedPayload,
  WorkspaceSessionEndedPayload,
  WorkspaceSourceConnectedPayload,
  WorkspaceSourceDisconnectedPayload,
  WorkspacePluginCrashedPayload,
  WorkspacePermissionGrantedPayload,
  WorkspacePermissionRevokedPayload,
  WorkspaceAutodreamCompletedPayload,
} from './events/index.js';

// hook
export type { HookResult, HookHandler, HookContext } from './hook.js';

// plugin
export type {
  PluginManifest,
  HookRegistration,
  HookMatcher,
  PluginImpls,
  SystemPromptSectionContext,
} from './plugin.js';

// schedule (legacy countdown API removed; see sdk/src/schedule.ts)
// scheduled tasks (adaptive plugin scheduler)
export type {
  ScheduledTaskTrigger,
  ScheduledTaskWorkspaceSelector,
  ScheduledTaskActivationRequired,
  ScheduledTaskTriggers,
  ScheduledTaskExecution,
  ScheduledTaskExecutionSerial,
  ScheduledTaskExecutionParallel,
  ScheduledTaskPolicy,
  ScheduledTaskRegistration,
  ScheduledTaskWorkspaceStateView,
  ScheduledTaskPublicStatus,
  PluginAdaptiveLastRun,
  ScheduledTaskStateView,
  ScheduledTaskProbeContext,
  ScheduledWorkspaceCandidate,
  ScheduledTaskProbeResult,
  ScheduledTaskRunContext,
  ScheduledTaskWorkspaceResult,
  ScheduledTaskRunResult,
  ScheduledTaskProbeHandler,
  ScheduledTaskRunHandler,
  ScheduledTaskRequestContext,
  ScheduledTaskRequestResult,
  ScheduledTaskRequestHandler,
  ScheduledTaskStatusContext,
  ScheduledTaskStatusResult,
  ScheduledTaskStatusHandler,
} from './scheduler.js';
