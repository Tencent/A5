// `_a5/permissions/*` handler logic.
//
// Phase 2 surface:
//   _a5/permissions/list    → returns one persistent tier's allow/deny lists
//   _a5/permissions/update  → add or remove one rule; persists to disk
//
// The pretty-named ACP `session/request_permission` is the Phase 4 prompter,
// not this module. Here we only expose user-managed CRUD over the file.
//
// Both methods accept an optional persistent hierarchy (`workspace` | `user` |
// `session`). Omitting hierarchy on list preserves the legacy workspace-only
// string-array response; explicit hierarchy returns structured entries.

import { RequestError } from '@agentclientprotocol/sdk';
import type { HarnessServices } from '../../services.js';
import type { PermissionRule } from '@a5/sdk';
import { inferScope } from '../../permissions/index.js';
import type {
  PermissionHierarchy,
  PermissionRuleSet,
  PermissionScope,
} from '../../permissions/index.js';
import { workspaceFromAcpParams, requireString } from './workspace-ref.js';

export async function handleList(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  const manager = await services.permissionManagerFor(ws.id);
  const hierarchy = parseListHierarchy(params['hierarchy']);
  if (hierarchy) {
    const sessionId =
      hierarchy === 'session' ? requireString(params, 'session_id') : undefined;
    const rules = publicRuleSet(manager.list(hierarchy, sessionId));
    return {
      workspace_id: ws.id,
      hierarchy,
      ...(sessionId ? { session_id: sessionId } : {}),
      allow: rules.allow,
      deny: rules.deny,
    };
  }

  // Backward-compatible legacy response used by older ACP clients.
  const file = manager.workspaceStore.list();
  return {
    workspace_id: ws.id,
    allow: file.allow,
    deny: file.deny,
  };
}

export async function handleUpdate(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const op = requireString(params, 'op');
  const rule = parseRule(params['rule']);
  const hierarchy = parseHierarchy(params['hierarchy']);
  const ws = await workspaceFromAcpParams(services, params);
  const manager = await services.permissionManagerFor(ws.id);
  const sessionId =
    hierarchy === 'session' ? requireString(params, 'session_id') : undefined;
  if (op === 'add') {
    const scope: PermissionScope = inferScope(rule.pattern);
    const r = await manager.update(
      { effect: rule.effect, pattern: rule.pattern, scope },
      {
        hierarchy,
        ...(sessionId ? { sessionId } : {}),
        persist: true,
        grantedBy: 'user',
      },
    );
    return {
      applied: r.applied,
      op,
      hierarchy,
      ...(sessionId ? { session_id: sessionId } : {}),
    };
  }
  if (op === 'remove') {
    const r = await manager.remove(rule, {
      hierarchy,
      ...(sessionId ? { sessionId } : {}),
      persist: true,
    });
    return {
      applied: r.applied,
      op,
      hierarchy,
      ...(sessionId ? { session_id: sessionId } : {}),
    };
  }
  throw RequestError.invalidParams({ field: 'op', expected: 'add|remove' });
}

function parseRule(raw: unknown): PermissionRule {
  if (typeof raw !== 'object' || raw === null) {
    throw RequestError.invalidParams({ field: 'rule', reason: 'required object' });
  }
  const o = raw as Record<string, unknown>;
  const effect = o['effect'];
  const pattern = o['pattern'];
  if (effect !== 'allow' && effect !== 'deny') {
    throw RequestError.invalidParams({ field: 'rule.effect', expected: 'allow|deny' });
  }
  if (typeof pattern !== 'string' || pattern === '') {
    throw RequestError.invalidParams({ field: 'rule.pattern', reason: 'required non-empty string' });
  }
  return { effect, pattern };
}

/**
 * Optional persistent `hierarchy` param. Defaults to `'workspace'`.
 * `once` remains runtime-only and is never exposed through manual CRUD.
 */
function parseHierarchy(raw: unknown): Extract<
  PermissionHierarchy,
  'session' | 'workspace' | 'user'
> {
  if (raw === undefined || raw === null) return 'workspace';
  if (raw !== 'session' && raw !== 'workspace' && raw !== 'user') {
    throw RequestError.invalidParams({
      field: 'hierarchy',
      expected: 'session|workspace|user',
    });
  }
  return raw;
}

function parseListHierarchy(
  raw: unknown,
): Extract<PermissionHierarchy, 'session' | 'workspace' | 'user'> | null {
  if (raw === undefined || raw === null) return null;
  return parseHierarchy(raw);
}

/**
 * Manual management exposes only durable entries. Transient session grants
 * (`persist:false`) are runtime capabilities and must not become editable
 * saved rules merely because another write happens while the dialog is open.
 */
function publicRuleSet(set: PermissionRuleSet): PermissionRuleSet {
  const copy = (entries: PermissionRuleSet['allow']) =>
    entries
      .filter((entry) => entry.persist !== false)
      .map(({ pattern, scope }) => ({
        pattern,
        ...(scope ? { scope } : {}),
      }));
  return { allow: copy(set.allow), deny: copy(set.deny) };
}
