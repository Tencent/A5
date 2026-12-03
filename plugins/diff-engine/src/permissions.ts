import type { PermissionRule } from '@a5/sdk';

export const DIFF_ENGINE_AUTONOMOUS_PERMISSIONS: PermissionRule[] = [
  { effect: 'allow', pattern: 'read(*)' },
  { effect: 'allow', pattern: 'memory_read' },
  { effect: 'allow', pattern: 'aci_context_get(*)' },
  { effect: 'allow', pattern: 'aci_context_list(*)' },
  { effect: 'allow', pattern: 'aci_semantic_tree(*)' },
];
