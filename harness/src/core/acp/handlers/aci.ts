// `_a5/aci/*` handler logic.

import { RequestError } from '@agentclientprotocol/sdk';
import type { HarnessServices } from '../../services.js';
import type {
  AciContextNode,
  AciSemanticNode,
} from '@a5/sdk';
import { readWebpageArchiveMeta } from '../../../aci/sources/webpage/source.js';
import { workspaceFromAcpParams } from './workspace-ref.js';
import {
  getAciSemanticRebuildStatus,
  requestAciSemanticRebuild,
} from '../../../aci/semantic-control.js';
import { envPositiveInt } from '../../../shared/env.js';

const DEFAULT_BROWSE_LIMIT = 100;
/**
 * Hard ceiling for one `_a5/aci/browse` page. The request `limit` used to be
 * accepted verbatim, so a client asking for 100000 got 100000 rows on the
 * daemon's thread. Frontends paginate, so a bounded page is not a
 * capability loss — it only removes the unbounded request.
 */
const MAX_BROWSE_LIMIT = 500;
/** Per-page node ceiling for the expanded semantic forest. */
const MAX_BROWSE_SEMANTIC_NODES = 2_000;
/** Depth ceiling per expanded root, mirroring the model-side tool. */
const MAX_BROWSE_SEMANTIC_DEPTH = 32;
/** Keys per `_a5/aci/resolve` request. */
const MAX_RESOLVE_KEYS = 200;

function browseLimit(raw: unknown): number {
  const max = envPositiveInt('A5_ACI_BROWSE_MAX_LIMIT') ?? MAX_BROWSE_LIMIT;
  const requested =
    typeof raw === 'number' && Number.isFinite(raw) && raw > 0
      ? Math.floor(raw)
      : DEFAULT_BROWSE_LIMIT;
  return Math.min(requested, max);
}

export async function handleBrowse(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  const store = services.aciFor(ws.id);
  const type = (params['type'] as 'context' | 'semantic' | undefined) ?? 'context';
  const pathPrefix =
    typeof params['path_prefix'] === 'string'
      ? (params['path_prefix'] as string)
      : undefined;
  const source =
    typeof params['source'] === 'string'
      ? (params['source'] as string)
      : undefined;
  const limit = browseLimit(params['limit']);
  const rawCursor = params['cursor'];
  const cursor = typeof rawCursor === 'object' && rawCursor !== null
    ? rawCursor as Record<string, unknown>
    : undefined;

  const query = typeof params['query'] === 'string' ? params['query'] : undefined;

  if (type === 'semantic') {
    const after = cursor && typeof cursor['last_built_at'] === 'string' && typeof cursor['id'] === 'string'
      ? { last_built_at: cursor['last_built_at'], id: cursor['id'] }
      : undefined;
    const safeLimit = Math.max(1, Math.floor(limit));

    if (query !== undefined && query.trim() !== '') {
      return {
        workspace_id: ws.id,
        type,
        nodes: store.semantic.search(query, safeLimit),
        truncated: false,
      };
    }

    // `parent_id` is the lazy-loading entry point: one level at a time, with
    // no subtree expansion. Absent means "the roots", preserving the original
    // contract.
    const parentId = typeof params['parent_id'] === 'string' ? params['parent_id'] : undefined;
    if (parentId !== undefined) {
      const page = store.semantic.getChildren(parentId, {
        limit: safeLimit + 1,
        ...(after ? { after } : {}),
      });
      const more = page.length > safeLimit;
      const children = more ? page.slice(0, safeLimit) : page;
      const last = children.at(-1);
      return {
        workspace_id: ws.id,
        type,
        parent_id: parentId,
        nodes: children,
        truncated: false,
        child_counts: Object.fromEntries(
          store.semantic.childCounts(children.map((node) => node.id)),
        ),
        ...(more && last
          ? { next_cursor: { last_built_at: last.last_built_at, id: last.id } }
          : {}),
      };
    }

    // `expand: false` returns the root level only — the shape the lazy tree
    // wants. The default stays "expand subtrees" for existing clients.
    if (params['expand'] === false) {
      const page = store.semantic.getRoots({
        limit: safeLimit + 1,
        ...(after ? { after } : {}),
      });
      const more = page.length > safeLimit;
      const rootLevel = more ? page.slice(0, safeLimit) : page;
      const last = rootLevel.at(-1);
      return {
        workspace_id: ws.id,
        type,
        nodes: rootLevel,
        truncated: false,
        child_counts: Object.fromEntries(
          store.semantic.childCounts(rootLevel.map((node) => node.id)),
        ),
        ...(more && last
          ? { next_cursor: { last_built_at: last.last_built_at, id: last.id } }
          : {}),
      };
    }

    const rootPage = store.semantic.getRoots({
      limit: safeLimit + 1,
      ...(after ? { after } : {}),
    });
    const hasMore = rootPage.length > safeLimit;
    const roots = hasMore ? rootPage.slice(0, safeLimit) : rootPage;
    // Bounded read contract. This path used to call
    // `getSubtree(root.id)` with no depth/node bound, which the repo widens to
    // POSITIVE_INFINITY — one request could expand the entire forest (issue
    // #456). `truncated` reports the clamp the same way `aci_semantic_tree`
    // does, so a frontend can tell a partial page from a complete one.
    const maxNodes = envPositiveInt('A5_ACI_BROWSE_MAX_SEMANTIC_NODES')
      ?? MAX_BROWSE_SEMANTIC_NODES;
    const seen = new Set<string>();
    const nodes: AciSemanticNode[] = [];
    let truncated = false;
    // The cursor is root-granular, so it may only advance past roots this page
    // emitted in full — stepping past a root the node cap cut short would make
    // the next page skip it silently. When the cap cuts inside the very first
    // root there is no such root, and the cursor must still advance by one to
    // guarantee forward progress: the alternative is a client that re-requests
    // the same truncated page forever. That root's tail is reported lost via
    // `truncated`; clients can recover it through bounded level reads.
    let lastEmittedRoot: AciSemanticNode | undefined;
    for (const root of roots) {
      const subtree = store.semantic.getSubtree(
        root.id,
        MAX_BROWSE_SEMANTIC_DEPTH,
        maxNodes - nodes.length,
      );
      // Emit even a cut-short subtree — an oversized first root must still
      // render something rather than yielding an empty page.
      for (const node of subtree.nodes) {
        if (seen.has(node.id)) continue;
        seen.add(node.id);
        nodes.push(node);
      }
      if (subtree.truncated) {
        truncated = true;
        // Only the first root needs the forward-progress exception. A later
        // partial root must be retried with the next page's full node budget.
        lastEmittedRoot ??= root;
        break;
      }
      lastEmittedRoot = root;
      if (nodes.length >= maxNodes) {
        // Cap reached exactly at a root boundary: this root is complete, but
        // any remaining roots are not in this page.
        if (root !== roots.at(-1)) truncated = true;
        break;
      }
    }
    const moreRoots = hasMore || lastEmittedRoot !== roots.at(-1);
    return {
      workspace_id: ws.id,
      type,
      nodes,
      truncated,
      ...(moreRoots && lastEmittedRoot
        ? {
            next_cursor: {
              last_built_at: lastEmittedRoot.last_built_at,
              id: lastEmittedRoot.id,
            },
          }
        : {}),
    };
  }
  const contextCursor = cursor && typeof cursor['updated_at'] === 'string' && typeof cursor['id'] === 'string'
    ? { updated_at: cursor['updated_at'], id: cursor['id'] }
    : undefined;
  const unorganized = params['unorganized'] === true;
  const page = store.context.listPage({
    ...(source !== undefined ? { source } : {}),
    ...(pathPrefix !== undefined ? { pathPrefix } : {}),
    ...(contextCursor ? { cursor: contextCursor } : {}),
    ...(unorganized ? { unorganized: true } : {}),
    ...(query !== undefined ? { query } : {}),
    limit,
  });
  return {
    workspace_id: ws.id,
    type,
    nodes: enrichWebpageNodes(store, page.nodes),
    // Workspace-wide totals. A frontend holding one bounded page cannot derive
    // either of these from `nodes`, and both are load-bearing: `total_count`
    // labels the index, and `unorganized_count` signals whether Autodream is
    // keeping up.
    total_count: store.context.countLive(),
    unorganized_count: store.context.countUnorganized(),
    ...(page.nextCursor ? { next_cursor: page.nextCursor } : {}),
  };
}

/**
 * Webpage nodes only carry the cache path in the DB; enrich each with its
 * original URL + page title (from the archived envelope) so frontends can
 * open the real page and label it, not the opaque `<slug>.txt` cache file.
 */
function enrichWebpageNodes(
  store: ReturnType<HarnessServices['aciFor']>,
  nodes: AciContextNode[],
): AciContextNode[] {
  return nodes.map((n) => {
    if (n.source !== 'webpage') return n;
    const meta = readWebpageArchiveMeta(store.workspaceRoot, n.id);
    return meta ? { ...n, ...meta } : n;
  });
}

/**
 * `_a5/aci/resolve` — fetch specific context/semantic nodes by key.
 *
 * Inline `[aci:…]` references, Wiki citations and `a5://` deep links each need
 * one node, not the whole index. They previously scanned a fully materialized
 * list — and when a key was missing, `production-navigation.ts` re-browsed
 * *everything* to find it. This is the bounded replacement.
 */
export async function handleResolve(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  const store = services.aciFor(ws.id);
  const rawKeys = params['keys'];
  if (!Array.isArray(rawKeys)) {
    throw RequestError.invalidParams({ field: 'keys', reason: 'required array' });
  }
  const keys = rawKeys.filter((key): key is string => typeof key === 'string' && key !== '');
  const max = envPositiveInt('A5_ACI_RESOLVE_MAX_KEYS') ?? MAX_RESOLVE_KEYS;
  if (keys.length > max) {
    throw RequestError.invalidParams({
      field: 'keys',
      reason: `at most ${max} keys per request`,
      max_keys: max,
    });
  }
  const type = (params['type'] as 'context' | 'semantic' | undefined) ?? 'context';
  if (type === 'semantic') {
    return { workspace_id: ws.id, type, nodes: store.semantic.findByIds(keys) };
  }
  return {
    workspace_id: ws.id,
    type,
    nodes: enrichWebpageNodes(store, store.context.findByKeys(keys)),
  };
}

/**
 * `_a5/aci/update` — user-driven edit of a context or semantic node. The GUI uses this for "I'll rewrite this summary myself" UX.
 * Request shape:
 * { type: 'context' | 'semantic', node: <partial AciContextNode | AciSemanticNode> }
  */
export async function handleUpdate(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  const store = services.aciFor(ws.id);
  const type = (params['type'] as 'context' | 'semantic' | undefined) ?? 'context';
  const rawNode = params['node'];
  if (typeof rawNode !== 'object' || rawNode === null) {
    throw RequestError.invalidParams({ field: 'node', reason: 'required object' });
  }
  if (type === 'context') {
    const node = rawNode as AciContextNode;
    if (typeof node.id !== 'string') {
      throw RequestError.invalidParams({ field: 'node.id', reason: 'required string' });
    }
    await store.upsertContext(node);
    return { workspace_id: ws.id, type, node_id: node.id, applied: true };
  }
  const sem = rawNode as AciSemanticNode;
  if (typeof sem.id !== 'string') {
    throw RequestError.invalidParams({ field: 'node.id', reason: 'required string' });
  }
  store.upsertSemantic(sem);
  return { workspace_id: ws.id, type, node_id: sem.id, applied: true };
}

export async function handleSemanticControl(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);
  const store = services.aciFor(ws.id);
  const action = params['action'];
  if (action === 'set_parent' || action === 'unset_parent') {
    const childId = String(params['child_id'] ?? '');
    if (!childId) throw RequestError.invalidParams({ field: 'child_id', reason: 'required string' });
    const parentId = action === 'set_parent'
      ? String(params['parent_id'] ?? '')
      : null;
    if (action === 'set_parent' && !parentId) {
      throw RequestError.invalidParams({ field: 'parent_id', reason: 'required string' });
    }
    try {
      store.setSemanticParent(childId, parentId);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw RequestError.internalError({
        reason,
      });
    }
    return { applied: true, child_id: childId, parent_id: store.semantic.getParent(childId) };
  }
  if (action === 'rebuild') {
    try {
      return {
        ...(await requestAciSemanticRebuild(services, ws.id)),
      };
    } catch (error) {
      throw RequestError.internalError({
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (action === 'rebuild_status') {
    return { ...(await getAciSemanticRebuildStatus(services, ws.id)) };
  }
  throw RequestError.invalidParams({ field: 'action', reason: 'unknown semantic control action' });
}
