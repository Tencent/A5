// Permission runtime — the "ask the user" piece.
// Flow for each tool call:
//   1. compose a `ruleStr` from (tool_name, permission identity args); file,
//      Memory, and Wiki mutations project content-bearing input onto their
//      durable target identity
//   2. ask the `PermissionManager` for the five-tier verdict
//        (built-in → once → session → workspace → user). Fast path returns
//        immediately. The `built-in` tier is the allow-only default grant set
//; a deny at any writable tier still beats it.
//   3. on `unknown`:
//        - autonomous session → return `deny` + push UserInbox (Phase 7)
//        - interactive with a permission gear that covers this
//          tool → `allow` (see `gearLiftsTool`; only `bypass_permission`
//          reaches bash, and bash keeps its per-segment fail-closed carve-out)
//        - interactive       → send ACP `session/request_permission`,
//                              translate the user's choice + maybe persist
// **bash compound-command path**:
// when `toolName === 'bash'` the "ask the user" stage is run **per shell
// segment** instead of once for the whole `command` string. The flow is:
//   a. `splitBashSegments(command)` — *always*, with NO whole-string fast
//      path. A whole-string `query(...)` first would let a broad pattern
//      like `bash({"command":"cd **"})` silently authorise dangerous tail
//      segments of `cd /tmp && rm -rf foo`, defeating the entire point of
//      segmentation. Parse failure (unclosed quote, etc.) → fail-safe ask
//      about the whole string as one segment with `parseFailed: true`, and
//      the store's `allow` fast path is **disabled** for that segment (see
//      step b) because the "segment" is the whole unsplit command.
//   b. iterate segments in declaration order:
//        - per-segment `query` → `deny`  ⇒ return integer `deny` (early
//          stop; later segments are NOT asked, the bash dispatch is NOT
//          invoked).
//        - per-segment `query` → `allow` ⇒ skip, continue — *unless* the
//          split failed or the segment carries an expanded here-doc body that
//          can run a command, in which case it is treated as `unknown`.
//        - per-segment `query` → `unknown` ⇒ fire a *single-segment*
//          `session/request_permission` carrying segment metadata in
//          `_meta._a5_segment` and the segment's own `formatRuleString`
//          as `toolCall.title` / `rawInput`. User answers
//          `deny`         ⇒ early-stop integer `deny`.
//          `allow_once`   ⇒ continue (no persist).
//          `always_allow_*` ⇒ persist for **this segment's rule string**
//                             only (never the whole compound), continue.
//   c. all segments cleared (mix of allow + just-allowed) ⇒ integer `allow`.
// "Approve a whole compound chain in one go" is still reachable: land
// segment-scoped `always_allow_*` rules for each segment (one per
// per-segment prompt) and subsequent identical compounds will sail
// through without re-prompting — but each segment is decided on its own
// rule, never on a string-prefix accident on the whole compound.
// Autonomous sessions never prompt: any segment-level `unknown` (or a
// parse failure) collapses to integer `deny`. UserInbox notify is wired
// up in a later phase; v0 just denies.
// Initial 4 prompt buttons (evolution):
//   button effect scope hierarchy persist?
//   allow_once allow   —         —           no  (return-only)
//   deny_once deny    —         —           no  (return-only)
//   allow_exact_session allow exact session yes (session bucket)
//   allow_pattern_session:<pat>  allow pattern session yes (session bucket)
// A 5th `customize:<effect>:<scope>:<hierarchy>:<pattern>` option lets the
// GUI surface the full permission triple — every cell of the
// effect × scope × hierarchy cube. Wire format:
//   customize:allow:exact:workspace:bash({"command":"git status"})
//   customize:deny:tool:user:bash(*)
//   customize:allow:pattern:session:read({"path":"/foo/**"})
//   customize:allow:exact:once:-                          (once → no write,
//                                                          pattern is moot)
// Parsing splits on `:` for the first four segments and treats the rest as
// the pattern verbatim, so JSON-with-globs patterns (which contain `:`) round-
// trip cleanly.
// User-tier grants previously had to be hand-authored in
// `$XDG_CONFIG_HOME/a5/permissions.json`; with `customize` they're now
// reachable from the prompt too.

import path from 'node:path';
import { promises as fsp } from 'node:fs';
import type * as schema from '@agentclientprotocol/sdk';
import type { PermissionManager } from '../../core/permissions/index.js';
import {
  SCHEDULED_TASK_MUTATION_ACTIONS,
  SCHEDULED_TASK_READ_ACTIONS,
} from '../../core/scheduler/agent/types.js';
import {
  formatRuleString,
  parsePattern,
} from '../../core/permissions/matcher.js';
import {
  permissionArgsForTool,
  suggestPatterns,
} from './format.js';
import {
  splitBashSegmentsDetailed,
  BashParseError,
  type BashSegment,
} from './bash-split.js';
import type { RuntimeIO } from '../runtime-io.js';
import { REQUEST_USER_INPUT_TOOL_NAME } from '../user-input.js';
import type { PermissionRule } from '@a5/sdk';
import {
  matchesAny,
  matchesAnyWithExactJsonShape,
  subsumes,
} from '../../core/autonomous/permission-ceiling.js';
import { renderScheduledTaskConfirmationTitle } from '../../prompts.js';
import type {
  PermissionEffect,
  PermissionHierarchy,
  PermissionScope,
  SessionPermissionGear,
} from '../../core/permissions/types.js';
import { ALLOW_EDIT_GEAR_TOOLS } from '../../core/permissions/types.js';

export type PermissionDecision = 'allow' | 'deny' | 'tool_not_visible';

/** A semantic review failed before the user was ever asked for permission. */
export class ScheduledTaskPreviewError extends Error {
  readonly previewCause: unknown;

  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Scheduled task semantic preview failed: ${detail}`);
    this.name = 'ScheduledTaskPreviewError';
    this.previewCause = cause;
  }
}

export function renderToolPermissionDeniedMessage(input: {
  toolName: string;
  sessionKind: 'interactive' | 'autonomous';
  scheduledTask: boolean;
}): string {
  if (input.scheduledTask) {
    return (
      `Tool ${input.toolName} was denied because this unattended scheduled run ` +
      'has no effective permission matching the requested call.'
    );
  }
  if (input.sessionKind === 'autonomous') {
    return (
      `Tool ${input.toolName} was denied because it is not permitted in this ` +
      'autonomous session.'
    );
  }
  return `Tool ${input.toolName} was denied by the user.`;
}

const OPTION_IDS = {
  ALLOW_ONCE: 'allow_once',
  DENY_ONCE: 'deny_once',
  ALLOW_EXACT_SESSION: 'allow_exact_session',
  ALLOW_PATTERN_SESSION: 'allow_pattern_session',
  CUSTOMIZE: 'customize',
} as const;

export interface CheckPermissionInput {
  sessionId: string;
  toolName: string;
  toolUseId: string;
  toolArgs: Record<string, unknown>;
  /** Interactive sessions prompt; autonomous deny + inbox. */
  sessionKind: 'interactive' | 'autonomous';
  /** Hard ceiling captured from the autonomous session's spawner manifest. */
  autonomousCeiling?: PermissionRule[];
  /** Frozen model/dispatcher surface derived from autonomousCeiling. */
  visibleToolNames?: ReadonlySet<string>;
  manager: PermissionManager;
  io: RuntimeIO;
  /** Heuristic for the ACP `kind` field (read / edit / execute / …). */
  toolKind?: schema.ToolKind;
  /** Human title shown in the GUI prompt. Defaults to the rule string. */
  toolTitle?: string;
  /** Session-local hard ceiling for scheduled autonomous work. */
  autonomousPermissionCeiling?: PermissionRule[];
  /** Legacy complete-argument ceiling semantics for explicit-grant runs. */
  strictAutonomousPermissionCeiling?: boolean;
  /** Explicit maintenance-root meta-tool authority. */
  allowSubagentDelegation?: boolean;
  /**
   * Absolute workspace root, used only by the `allow_edit` gear to
   * confine a waived `write`/`edit` target. Absent ⇒ the gear fails closed and
   * the call falls through to the ordinary prompt.
 */
  workspaceRoot?: string;
  /** Resolve the durable target into a semantic mutation review. */
  scheduledTaskPreview?: (
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown> | null>;
}

/**
 * Per-segment ask context. Used inside the bash
 * compound-command loop and (degenerate) on non-bash / single-segment
 * paths so the prompter call site has one shape.
 */
interface AskSegmentCtx {
  /** The segment's rule-string (`bash({"command":"<seg>"})` for bash). */
  ruleStr: string;
  /** Args used for permission matching/persistence (one bash segment or projected input). */
  args: Record<string, unknown>;
  /** Full input displayed for review; may contain fields excluded from permission identity. */
  rawInput: Record<string, unknown>;
  /** Tool name (constant across segments — bash). */
  toolName: string;
  /** Whole-command string for diagnostic surfacing on bash; null for non-bash. */
  wholeCommand: string | null;
  /** 0-based; null when there's only one segment / non-bash. */
  segmentIndex: number | null;
  /** Total segments in the compound; null when there's only one / non-bash. */
  segmentCount: number | null;
  /** True when bash split parser threw — UI should surface "couldn't reliably split". */
  parseFailed: boolean;
  /**
   * True when the segment carries an expanded here-doc body that can run a
   * command — UI should surface "this here-doc body is expanded by bash".
 */
  expandingHeredoc: boolean;
}

/**
 * Query options for this call's session kind.
 *
 * The `built-in` default grant set answers only for attended
 * (interactive) sessions. An autonomous run never prompts, so letting the tier
 * answer for it would grant capability nobody approved and would keep working
 * after the user revoked the `live` grant the run was admitted under.
 */
function queryOptionsFor(
  input: CheckPermissionInput,
): { includeBuiltin: boolean } {
  return { includeBuiltin: input.sessionKind === 'interactive' };
}

export async function checkPermission(
  input: CheckPermissionInput,
): Promise<PermissionDecision> {
  if (
    input.sessionKind === 'autonomous' &&
    input.visibleToolNames !== undefined &&
    !input.visibleToolNames.has(input.toolName)
  ) {
    return 'tool_not_visible';
  }
  if (
    input.toolName === 'spawn_subagent' &&
    input.sessionKind === 'autonomous'
  ) {
    return input.allowSubagentDelegation ? 'allow' : 'deny';
  }
  if (
    input.toolName === 'inspect_subagent' ||
    input.toolName === 'list_subagents' ||
    input.toolName === 'cancel_subagent'
  ) {
    const saved = input.manager.query(
      formatRuleString(input.toolName, input.toolArgs),
      input.sessionId,
      queryOptionsFor(input),
    );
    if (saved === 'deny') return 'deny';
    // These controls intentionally add no prompt. A saved allow or unknown is
    // usable only from an eligible interactive parent or an explicitly
    // delegated maintenance root; other autonomous callers remain denied.
    return input.sessionKind === 'interactive' || input.allowSubagentDelegation
      ? 'allow'
      : 'deny';
  }
  // request_user_input is permissionless for interactive sessions, but an
  // autonomous session with a captured ceiling still cannot expand past it.
  // Scheduled sessions never have an interactive user to answer the request.
  if (input.toolName === REQUEST_USER_INPUT_TOOL_NAME) {
    if (
      input.sessionKind !== 'autonomous'
      || autonomousCeilingFor(input) === undefined
    ) {
      return 'allow';
    }
    return input.strictAutonomousPermissionCeiling === true
      ? 'deny'
      : withinAutonomousCeiling(input, input.toolName) ? 'allow' : 'deny';
  }
  if (input.toolName === 'scheduled_task') {
    return checkScheduledTaskPermission(input);
  }

  // ── non-bash path: one-rule waterfall (mutation contents are projected) ─
  if (input.toolName !== 'bash') {
    const permissionArgs = permissionArgsForTool(
      input.toolName,
      input.toolArgs,
    );
    const ruleStr = formatRuleString(input.toolName, permissionArgs);
    if (!withinAutonomousCeiling(input, ruleStr)) return 'deny';
    const cached = input.manager.query(
      ruleStr,
      input.sessionId,
      queryOptionsFor(input),
    );
    if (cached === 'deny') return 'deny';

    // The inherited allow_edit gear is a hard delegated boundary, including
    // when a saved allow would otherwise bypass the gear's target checks.
    // Children and scheduled runs use this same decision point and validator.
    if (
      input.sessionKind === 'autonomous' &&
      permissionGearFor(input) === 'allow_edit' &&
      ALLOW_EDIT_GEAR_TOOLS.has(input.toolName)
    ) {
      return (await gearLiftsTool(input, input.toolName)) ? 'allow' : 'deny';
    }
    if (cached === 'allow') return 'allow';

    if (await gearLiftsTool(input, input.toolName)) return 'allow';
    if (input.sessionKind === 'autonomous') {
      // Autonomous sessions never prompt; deny + (later) Inbox.
      return 'deny';
    }
    return askSegment(input, {
      ruleStr,
      args: permissionArgs,
      rawInput: input.toolArgs,
      toolName: input.toolName,
      wholeCommand: null,
      segmentIndex: null,
      segmentCount: null,
      parseFailed: false,
      expandingHeredoc: false,
    });
  }

  // ── bash path ──────────────────────────────────────────────────────────
  //
  // **No whole-string fast path.** A previous iteration tried to honour an
  // exact / pattern allow on the full `command` string before splitting,
  // on the theory that "user already approved this exact compound, don't
  // re-ask". That's unsafe: any pattern broad enough to *also* match a
  // compound string (e.g. `bash({"command":"cd **"})` covers
  // `cd /tmp && rm -rf foo && echo done`) would silently authorise the
  // dangerous tail segments without ever splitting. The user thought they
  // were granting "any cd command"; the matcher saw a string starting with
  // `cd ` and said yes. The whole point is that
  // **compound commands MUST be evaluated segment-by-segment**, period.
  //
  // If a user genuinely wants to authorise a specific compound chain, they
  // can land matching `always_allow_*` rules for *each* segment — those
  // segment rules will quietly clear the per-segment `query` below and the
  // user won't be re-prompted. That path is safe because each rule is
  // confined to its own segment's rule-string.

  const command =
    typeof input.toolArgs['command'] === 'string'
      ? (input.toolArgs['command'] as string)
      : '';

  // (a) split. On parser failure → fail-safe single-segment ask.
  let segments: BashSegment[];
  let parseFailed = false;
  try {
    segments = splitBashSegmentsDetailed(command);
  } catch (e) {
    if (!(e instanceof BashParseError)) throw e;
    parseFailed = true;
    segments = [{ text: command, expandingHeredoc: false }];
  }
  if (segments.length === 0) {
    segments = [{ text: command, expandingHeredoc: false }];
  }

  // (b) iterate. Single-segment is *not* a special case — it shares the
  // loop body, just with `segmentIndex = 0 / segmentCount = 1` so the
  // prompter UI can suppress the "1/1" badge if it wants.
  const total = segments.length;

  for (let idx = 0; idx < total; idx++) {
    const segment = segments[idx];
    const seg = segment?.text ?? '';
    const expandingHeredoc = segment?.expandingHeredoc ?? false;
    // Preserve every argument for ceiling and live-rule matching; replace
    // only command with the current segment. Inherited rules use the same
    // subset matching as the parent, including optional cwd/timeout_ms.
    const segArgs: Record<string, unknown> = {
      ...input.toolArgs,
      command: seg,
    };
    const segRule = formatRuleString('bash', segArgs);
    if (!withinAutonomousCeiling(input, segRule)) return 'deny';

    // Per-segment store query.
    const cached = input.manager.query(
      segRule,
      input.sessionId,
      queryOptionsFor(input),
    );
    if (cached === 'deny') {
      // Early-return integer deny; later segments are NOT asked.
      return 'deny';
    }
    // A stored `allow` may only clear a segment we can vouch for as a single
    // command. Two cases break that, and both fall through to the fail-safe
    // ask (interactive) / deny (autonomous) below. Deny still short-circuits
    // above either way.
    //
    //   parseFailed — (5): `seg` is the *whole* unsegmented
    //     command, so any pattern broad enough to match its first word (e.g.
    //     `echo**` against `echo $'it\'s ok'\nrm -rf ~/tmp`, valid bash our
    //     grammar can't split) would authorise every later top-level command.
    //
    //   expandingHeredoc — the segment carries an
    //     unquoted-terminator here-doc whose body reaches a command, e.g.
    //     `python3 - <<PY\n$(rm -rf ~)\nPY`. Bash expands that body and runs
    //     the substitution before python starts, but it is one segment by
    //     construction, so segmentation never surfaced the nested command and
    //     a `python3**` grant would cover it. `<<'PY'` keeps the body literal
    //     and stays on the fast path.
    if (cached === 'allow' && !parseFailed && !expandingHeredoc) {
      continue;
    }

    // unknown → ask user (interactive) or deny (autonomous).

    // Only `bypass_permission` reaches bash — `allow_edit` is
    // scoped to `edit`/`write` and bash is `kind: 'execute'`, so "let the
    // agent edit files" must not become "let the agent run anything".
    //
    // The lift is per segment, never the whole compound string. Segments
    // flagged `parseFailed` or `expandingHeredoc` are excluded and still
    // prompt: both flags mean the splitter could not establish this segment's
    // real content boundary (`parseFailed` → the "segment" is the entire
    // unsplit command; `expandingHeredoc` → a nested command hides in a body
    // bash will expand). Waiving review for input we cannot analyse would
    // defeat the purpose of segmenting in the first place, so gears fail
    // closed here.
    if (
      (await gearLiftsTool(input, 'bash')) &&
      !parseFailed &&
      !expandingHeredoc
    ) {
      continue;
    }

    if (input.sessionKind === 'autonomous') return 'deny';

    const segDecision = await askSegment(input, {
      ruleStr: segRule,
      args: segArgs,
      rawInput: segArgs,
      toolName: 'bash',
      wholeCommand: command,
      segmentIndex: idx,
      segmentCount: total,
      parseFailed,
      expandingHeredoc,
    });
    if (segDecision === 'deny') {
      // User rejected this segment → integer deny, later segments not asked.
      return 'deny';
    }
    // segDecision === 'allow' (allow_once / always_allow_*); continue loop.
  }

  // All segments cleared.
  return 'allow';
}

async function checkScheduledTaskPermission(
  input: CheckPermissionInput,
): Promise<PermissionDecision> {
  // Scheduled/autonomous sessions cannot enumerate or recursively mutate the
  // user's automation resources.
  if (input.sessionKind === 'autonomous') return 'deny';
  const action =
    typeof input.toolArgs['action'] === 'string'
      ? input.toolArgs['action']
      : '';
  if (SCHEDULED_TASK_READ_ACTIONS.has(action)) {
    return 'allow';
  }
  if (!SCHEDULED_TASK_MUTATION_ACTIONS.has(action)) {
    return 'deny';
  }
  const ruleStr = formatRuleString(input.toolName, input.toolArgs);
  // Consistent with the other three production `query()` calls. Currently
  // redundant (autonomous already returned above, and `scheduled_task` is not
  // in the built-in set), but correctness should not depend on a guard twelve
  // lines away.
  const managementDecision = input.manager.query(
    ruleStr,
    input.sessionId,
    queryOptionsFor(input),
  );
  if (managementDecision === 'deny') return 'deny';

  let semanticPreview: Record<string, unknown> | null = null;
  const needsSemanticPreview = managementDecision === 'unknown';
  if (needsSemanticPreview && input.scheduledTaskPreview) {
    try {
      semanticPreview = await input.scheduledTaskPreview(input.toolArgs);
    } catch (error) {
      throw new ScheduledTaskPreviewError(error);
    }
    if (!semanticPreview) {
      throw new ScheduledTaskPreviewError(
        new Error('preview returned no semantic review'),
      );
    }
  }
  const onceRunAt = scheduledTaskOnceRunAt(input.toolArgs);
  const willRunImmediately =
    action === 'run_now' ||
    semanticPreview?.['will_run_immediately'] === true ||
    (onceRunAt !== null && Date.parse(onceRunAt) <= Date.now());
  // Execution permissions are inherited by the daemon; no task-local grant review.
  if (managementDecision === 'allow') return 'allow';

  // Inherited gear also governs ordinary task-management permission.
  if (await gearLiftsTool(input, input.toolName)) return 'allow';

  const response = await requestPermissionWithStandardOptions(input, {
    sessionId: input.sessionId,
    _meta: {
      _a5_scheduled_task: {
        ...scheduledTaskConfirmationReview(
          semanticPreview ?? {
            action,
            task_scope: input.toolArgs['task_scope'] ?? 'workspace',
            task_id: input.toolArgs['task_id'],
            run_id: input.toolArgs['run_id'],
            create: input.toolArgs['create'],
            patch: input.toolArgs['patch'],
            enabled: input.toolArgs['enabled'],
          },
        ),
        will_run_immediately: willRunImmediately,
      },
    },
    toolCall: {
      toolCallId: input.toolUseId,
      title: renderScheduledTaskConfirmationTitle(willRunImmediately),
      status: 'pending',
      rawInput: input.toolArgs,
    },
  }, input.toolName, input.toolArgs);
  return applyPermissionResponse(input, {
    response,
    ruleStr,
    toolName: input.toolName,
    args: input.toolArgs,
  });
}

function scheduledTaskConfirmationReview(
  review: Record<string, unknown>,
): Record<string, unknown> {
  const sanitized = { ...review };
  delete sanitized['permission_grants'];
  for (const key of ['create', 'patch'] as const) {
    const value = sanitized[key];
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const container = { ...(value as Record<string, unknown>) };
    delete container['permission_grants'];
    sanitized[key] = container;
  }
  return sanitized;
}

function scheduledTaskOnceRunAt(
  args: Record<string, unknown>,
): string | null {
  const container =
    args['action'] === 'create' ? args['create'] : args['patch'];
  if (!container || typeof container !== 'object') return null;
  const schedule = (container as Record<string, unknown>)['schedule'];
  if (!schedule || typeof schedule !== 'object') return null;
  const value = schedule as Record<string, unknown>;
  return value['kind'] === 'once' && typeof value['run_at'] === 'string'
    ? value['run_at']
    : null;
}

function autonomousCeilingFor(
  input: CheckPermissionInput,
): PermissionRule[] | undefined {
  return input.autonomousPermissionCeiling ?? input.autonomousCeiling;
}

/**
 * Paths `allow_edit` never waives, even inside the workspace.
 *
 * These files *are* permission or execution policy, so waiving a prompt on them
 * lets the agent widen its own authority. `.a5/permissions.json` is the sharpest
 * case: `PermissionsStore` watches it, so one unprompted write grants any rule
 * the model likes — `bash(*)` included — and unlike a gear it **persists on
 * disk** across sessions. `.git/hooks/*` execute on the next git invocation and
 * `.a5/mcp.json` selects which external servers load.
 *
 * Containment alone does not cover this: these are workspace-*relative* paths.
 */
const ALLOW_EDIT_GEAR_DENIED_PREFIXES: readonly string[] = ['.a5/', '.git/'];

/**
 * Whether an `allow_edit`-eligible call targets a path the gear may waive.
 *
 * `write` / `edit` resolve their `path` with a bare `path.resolve()` and let the
 * filesystem follow symlinks (unlike `read`, which containment-checks), so this
 * has to reject three independent escapes:
 *
 *   1. absolute paths and `..` traversal — syntactic;
 *   2. **in-workspace symlinks pointing outside** — needs `realpath`, which is
 *      why this is async. A purely syntactic check happily passes
 *      `escape/authorized_keys` where `escape` links to `~/.ssh`;
 *   3. **policy files inside the workspace** — `ALLOW_EDIT_GEAR_DENIED_PREFIXES`.
 *
 * Interactive rejections fall through to the ordinary prompt. Delegated
 * allow_edit calls use this same check as a hard boundary and return deny.
 * Fails closed on a missing/non-string path, an unresolvable parent, or a
 * missing workspace root.
 */
async function allowEditTargetIsWaivable(
  args: Record<string, unknown>,
  workspaceRoot: string | undefined,
): Promise<boolean> {
  const target = args['path'];
  if (typeof target !== 'string' || target === '') return false;
  if (target.includes('\0')) return false;
  if (path.isAbsolute(target)) return false;
  if (workspaceRoot === undefined || workspaceRoot === '') return false;

  // Cheap syntactic traversal check first.
  const normalized = path.normalize(target);
  if (normalized === '..' || normalized.startsWith(`..${path.sep}`)) {
    return false;
  }

  // Reject policy files on the declared path.
  const declaredPosix = normalized.split(path.sep).join('/');
  if (
    ALLOW_EDIT_GEAR_DENIED_PREFIXES.some((p) => declaredPosix.startsWith(p))
  ) {
    return false;
  }

  // Symlink-aware containment. Neither the target nor its parent directories
  // need exist yet (`write` legitimately creates them), so walk up to the
  // nearest existing ancestor, realpath *that*, and re-attach the remainder.
  // Only an existing path can be a symlink, so this resolves every link that
  // could actually redirect the write.
  const absolute = path.resolve(workspaceRoot, normalized);
  try {
    const realRoot = await fsp.realpath(workspaceRoot);
    let existing = absolute;
    const trailing: string[] = [];
    for (;;) {
      try {
        existing = await fsp.realpath(existing);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        // A dangling symlink exists even when realpath returns ENOENT. Treat
        // it as unresolved, not as a missing filename safe to append below.
        try {
          await fsp.lstat(existing);
          return false;
        } catch (statError) {
          if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError;
        }
        const parent = path.dirname(existing);
        // Ran out of ancestors without finding one that exists: the path is not
        // under a resolvable root, so fail closed.
        if (parent === existing) return false;
        trailing.unshift(path.basename(existing));
        existing = parent;
      }
    }
    const resolved = path.join(existing, ...trailing);
    const relative = path.relative(realRoot, resolved);
    if (
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      return false;
    }
    // Re-check the deny list against the *resolved* location, so an
    // innocuously-named symlink cannot land on `.a5/` or `.git/`.
    const resolvedPosix = relative.split(path.sep).join('/');
    return !ALLOW_EDIT_GEAR_DENIED_PREFIXES.some((p) =>
      resolvedPosix.startsWith(p),
    );
  } catch {
    // Unresolvable root, permission error, or a race: fail closed and let the
    // user see the prompt.
    return false;
  }
}

/**
 * Whether this session's permission gear permits `toolName`.
 * Interactive callers use it to lift unknown; inherited allow_edit callers
 * also enforce it against a saved allow before accepting a delegated write.
 *
 * Gears are ordered and each contains the previous one:
 *   `default`           — never lifts.
 *   `allow_edit`        — lifts only `ALLOW_EDIT_GEAR_TOOLS` (`edit`/`write`),
 *                         and only for waivable in-workspace targets.
 *   `bypass_permission` — lifts anything.
 *
 * Boundaries, all enforced here so there is exactly one decision point:
 *   - interactive sessions read their current gear; autonomous sessions read
 *     only the creation-time inherited gear bound during preparation;
 *   - callers must have already handled `deny`, which keeps saved denies at
 *     every tier authoritative;
 *   - the autonomous ceiling is checked before `manager.query()` upstream, so
 *     no gear can widen it.
 *
 * Fails closed if the injected manager predates gears: an absent capability
 * must read as `default` rather than throw out of the permission gate
 * (a tool boundary degrades, it does not crash the turn).
 */
async function gearLiftsTool(
  input: CheckPermissionInput,
  toolName: string,
): Promise<boolean> {
  const gear = permissionGearFor(input);
  if (gear === 'bypass_permission') return true;
  if (gear === 'allow_edit') {
    return (
      ALLOW_EDIT_GEAR_TOOLS.has(toolName) &&
      (await allowEditTargetIsWaivable(input.toolArgs, input.workspaceRoot))
    );
  }
  return false;
}

function permissionGearFor(input: CheckPermissionInput): SessionPermissionGear {
  const readGear = input.sessionKind === 'interactive'
    ? input.manager.sessionPermissionGear
    : input.manager.inheritedPermissionGear;
  return typeof readGear === 'function'
    ? readGear.call(input.manager, input.sessionId)
    : 'default';
}

function withinAutonomousCeiling(
  input: CheckPermissionInput,
  rule: string,
): boolean {
  if (input.sessionKind !== 'autonomous') return true;
  const ceiling = autonomousCeilingFor(input);
  if (ceiling === undefined) return true;
  if (ceiling.some((candidate) => candidate.effect === 'deny' && subsumes(candidate.pattern, rule))) return false;
  return input.strictAutonomousPermissionCeiling === true
    ? matchesAnyWithExactJsonShape(rule, ceiling)
    : matchesAny(rule, ceiling);
}

/**
 * Ask the user about one rule-string. Used by both the non-bash path and
 * each iteration of the bash compound-command loop. The caller has
 * already done a per-segment `query` and confirmed it's `unknown`
 * (or, for non-bash, the whole-args query was unknown).
 *
 * `seg.args` / `seg.ruleStr` are the **segment's own** values — for the
 * bash loop they describe just that segment, not the whole compound.
 * `always_allow_*` therefore persists *segment-scoped* rules, which is
 * the entire point of the per-segment design.
 *
 * Segment metadata (`segmentIndex` / `segmentCount` / `wholeCommand` /
 * `parseFailed` / `expandingHeredoc`) is forwarded to the client via ACP
 * `_meta` under the `_a5_segment` private namespace. ACP clients that don't
 * understand it MUST ignore it (per the protocol's _meta semantics); ones that
 * do can render "2 / 3 — segment of `echo hi && rm -rf /tmp`" badges.
 */
async function askSegment(
  input: CheckPermissionInput,
  seg: AskSegmentCtx,
): Promise<PermissionDecision> {
  const options = standardPermissionOptions(seg.toolName, seg.args);

  // Build segment metadata under the private `_a5_segment` namespace.
  // Only emit the field on the bash compound path (segmentIndex!== null)
  // so non-bash callers don't pay for a no-op _meta block.
  const segMeta: Record<string, unknown> | null =
    seg.segmentIndex !== null && seg.segmentCount !== null
      ? {
          index: seg.segmentIndex,
          count: seg.segmentCount,
          whole_command: seg.wholeCommand,
          parse_failed: seg.parseFailed,
          expanding_heredoc: seg.expandingHeredoc,
        }
      : null;
  const meta: Record<string, unknown> | null = segMeta
    ? { _a5_segment: segMeta }
    : null;

  // Title / rawInput describe **this segment**, not the whole compound,
  // so the GUI shows what the user is actually being asked about.
  const segTitle =
    seg.segmentIndex !== null && seg.segmentCount !== null
      ? `${input.toolTitle ?? input.toolName} [segment ${seg.segmentIndex + 1}/${seg.segmentCount}]`
      : input.toolTitle ?? seg.ruleStr;

  const response = await input.io.requestPermission({
    sessionId: input.sessionId,
    ...(meta ? { _meta: meta } : {}),
    toolCall: {
      toolCallId: input.toolUseId,
      title: segTitle,
      ...(input.toolKind ? { kind: input.toolKind } : {}),
      status: 'pending',
      rawInput: seg.rawInput,
    },
    options,
  });

  return applyPermissionResponse(input, {
    response,
    ruleStr: seg.ruleStr,
    toolName: seg.toolName,
    args: seg.args,
  });
}

function standardPermissionOptions(
  toolName: string,
  args: Record<string, unknown>,
): schema.PermissionOption[] {
  const suggestions = suggestPatterns(toolName, args);
  return [
    {
      kind: 'allow_once',
      optionId: OPTION_IDS.ALLOW_ONCE,
      name: 'Allow once',
    },
    {
      kind: 'reject_once',
      optionId: OPTION_IDS.DENY_ONCE,
      name: 'Deny once',
    },
    {
      kind: 'allow_always',
      optionId: OPTION_IDS.ALLOW_EXACT_SESSION,
      name: 'Allow this exact call (session)',
    },
    {
      kind: 'allow_always',
      // Carry the suggested pattern in the optionId so the GUI can decide on
      // it without re-deriving — matches the legacy `always_pattern:<pat>`
      // shape.
      optionId: `${OPTION_IDS.ALLOW_PATTERN_SESSION}:${suggestions.pattern}`,
      name: `Allow this pattern (session): ${suggestions.pattern}`,
    },
    {
      kind: 'allow_always',
      // Customize is a *family* of optionIds (see header). The harness still
      // advertises a single representative entry for ACP clients that don't
      // know about the family; the GUI builds the concrete
      // `customize:<e>:<s>:<h>:<pat>` string from its picker before
      // sending the response.
      optionId: OPTION_IDS.CUSTOMIZE,
      name: 'Customize…',
    },
  ];
}

async function requestPermissionWithStandardOptions(
  input: CheckPermissionInput,
  request: Omit<schema.RequestPermissionRequest, 'options'>,
  toolName: string,
  args: Record<string, unknown>,
): Promise<schema.RequestPermissionResponse> {
  return input.io.requestPermission({
    ...request,
    options: standardPermissionOptions(toolName, args),
  });
}

async function applyPermissionResponse(
  input: CheckPermissionInput,
  selection: {
    response: schema.RequestPermissionResponse;
    ruleStr: string;
    toolName: string;
    args: Record<string, unknown>;
    patternOverride?: string;
  },
): Promise<PermissionDecision> {
  const { response, ruleStr, toolName, args, patternOverride } = selection;
  if (response.outcome.outcome === 'cancelled') return 'deny';
  const selected = response.outcome.optionId;

  // ── return-only buttons ───────────────────────────────────────────────
  if (selected === OPTION_IDS.DENY_ONCE) return 'deny';
  // `allow_once` is intentionally *not* memoised — every subsequent
  // identical tool_use re-prompts the user. (We deliberately do not stage
  // it into the `once` tier; that tier exists for callers that want
  // session-scoped "remember for this session" semantics, not for the
  // single-shot button.)
  if (selected === OPTION_IDS.ALLOW_ONCE) return 'allow';

  // ── session-scoped allows ─────────────────────────────────────────────
  if (selected === OPTION_IDS.ALLOW_EXACT_SESSION) {
    const suggestions = suggestPatterns(toolName, args);
    const persistedPattern = projectMutationPermissionPattern(
      toolName,
      patternOverride ?? suggestions.exact,
      ruleStr,
    );
    await input.manager.update(
      {
        effect: 'allow',
        pattern: persistedPattern,
        scope: patternOverride ? inferPermissionScope(patternOverride) : 'exact',
      },
      {
        hierarchy: 'session',
        sessionId: input.sessionId,
        persist: true,
        grantedBy: 'user',
      },
    );
    return 'allow';
  }
  if (selected.startsWith(`${OPTION_IDS.ALLOW_PATTERN_SESSION}:`)) {
    const pattern = projectMutationPermissionPattern(
      toolName,
      selected.slice(OPTION_IDS.ALLOW_PATTERN_SESSION.length + 1),
      ruleStr,
    );
    await input.manager.update(
      { effect: 'allow', pattern, scope: 'pattern' },
      {
        hierarchy: 'session',
        sessionId: input.sessionId,
        persist: true,
        grantedBy: 'user',
      },
    );
    return 'allow';
  }

  // ── full triple (customize) ───────────────────────────────────────────
  if (
    selected === OPTION_IDS.CUSTOMIZE ||
    selected.startsWith(`${OPTION_IDS.CUSTOMIZE}:`)
  ) {
    // Bare `customize` (no triple) means the client never opened the picker
    // treat as cancellation rather than guessing a triple for them.
    if (selected === OPTION_IDS.CUSTOMIZE) return 'deny';

    const parsed = parseCustomizeOptionId(selected);
    if (!parsed) return 'deny';
    const { effect, scope, hierarchy, pattern } = parsed;

    // `once` is return-only by design (see file header). It must NEVER write
    // a once-tier bucket; we honour the effect and bail out without
    // touching the manager.
    if (hierarchy === 'once') {
      return effect === 'allow' ? 'allow' : 'deny';
    }

    // For session/workspace/user we persist a real triple. The pattern was
    // chosen by the picker; for `tool` scope it's already `${toolName}(*)`,
    // for `exact` it's the current rule (or explicit override), for `pattern`
    // it's whatever the user edited.
    const selectedPattern =
      scope === 'tool'
        ? `${toolName}(*)`
        : scope === 'exact'
          ? patternOverride ?? ruleStr
          : pattern || patternOverride || ruleStr;
    const finalPattern = projectMutationPermissionPattern(
      toolName,
      selectedPattern,
      ruleStr,
    );

    await input.manager.update(
      { effect, pattern: finalPattern, scope },
      {
        hierarchy,
        ...(hierarchy === 'session' ? { sessionId: input.sessionId } : {}),
        persist: true,
        grantedBy: 'user',
      },
    );
    return effect === 'allow' ? 'allow' : 'deny';
  }

  // Unknown optionId — fail closed.
  return 'deny';
}

function projectMutationPermissionPattern(
  toolName: string,
  pattern: string,
  fallback: string,
): string {
  if (
    toolName !== 'edit'
    && toolName !== 'write'
    && toolName !== 'memory_edit'
    && toolName !== 'workspace_wiki_page_edit'
    && toolName !== 'aci_context_annotate'
  ) {
    return pattern;
  }
  try {
    const parsed = parsePattern(pattern);
    if (parsed.tool !== toolName) return fallback;
    if (
      parsed.argPattern === undefined ||
      parsed.argPattern === '*' ||
      parsed.argPattern === '**'
    ) {
      return pattern;
    }
    const args = JSON.parse(parsed.argPattern) as unknown;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return fallback;
    const permissionArgs = permissionArgsForTool(
      toolName,
      args as Record<string, unknown>,
    );
    return Object.keys(permissionArgs).length > 0
      ? formatRuleString(toolName, permissionArgs)
      : fallback;
  } catch {
    return fallback;
  }
}

function inferPermissionScope(
  pattern: string,
): PermissionScope {
  const parsed = parsePattern(pattern);
  if (
    parsed.argPattern === undefined ||
    parsed.argPattern === '' ||
    parsed.argPattern === '*' ||
    parsed.argPattern === '**'
  ) {
    return 'tool';
  }
  return parsed.argPattern.includes('*') ? 'pattern' : 'exact';
}

/**
 * Parse a `customize:<effect>:<scope>:<hierarchy>:<pattern>` optionId.
 *
 * Splits on `:` but only consumes the first four segments — everything
 * after the 4th colon is the pattern verbatim. This matters because the
 * JSON-with-globs pattern grammar uses `:` inside JSON object literals
 * (e.g. `bash({"command":"git status"})`), and naive split-everywhere
 * would corrupt them.
 *
 * Returns `null` when the prefix is missing, when any of the three enum
 * fields fails validation, or when the pattern segment is missing for a
 * non-`once` hierarchy where it's required.
 */
export function parseCustomizeOptionId(raw: string): {
  effect: PermissionEffect;
  scope: PermissionScope;
  hierarchy: PermissionHierarchy;
  pattern: string;
} | null {
  const prefix = `${OPTION_IDS.CUSTOMIZE}:`;
  if (!raw.startsWith(prefix)) return null;
  const rest = raw.slice(prefix.length);

  // Hand-rolled split-with-limit-3-then-rest. `String.prototype.split` with
  // a limit truncates rather than collecting the tail, which is the wrong
  // behaviour for pattern strings containing `:`.
  const seg1End = rest.indexOf(':');
  if (seg1End < 0) return null;
  const seg2End = rest.indexOf(':', seg1End + 1);
  if (seg2End < 0) return null;
  const seg3End = rest.indexOf(':', seg2End + 1);
  if (seg3End < 0) return null;

  const effectS = rest.slice(0, seg1End);
  const scopeS = rest.slice(seg1End + 1, seg2End);
  const hierarchyS = rest.slice(seg2End + 1, seg3End);
  const pattern = rest.slice(seg3End + 1);

  if (effectS !== 'allow' && effectS !== 'deny') return null;
  if (scopeS !== 'exact' && scopeS !== 'pattern' && scopeS !== 'tool') return null;
  if (
    hierarchyS !== 'once' &&
    hierarchyS !== 'session' &&
    hierarchyS !== 'workspace' &&
    hierarchyS !== 'user'
  ) {
    return null;
  }
  return {
    effect: effectS,
    scope: scopeS,
    hierarchy: hierarchyS,
    pattern,
  };
}
