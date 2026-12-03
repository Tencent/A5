import type { HarnessServices } from '../../services.js';
import { collectSkillsForWorkspace } from '../../../react/engine.js';
import { workspaceFromAcpParams } from './workspace-ref.js';

// `_a5/skill/list` — the data source behind GUI skill discovery and `/skill`.
export async function handleList(
  services: HarnessServices,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const ws = await workspaceFromAcpParams(services, params);

  const skills = await collectSkillsForWorkspace(services, ws.id);

  return {
    skills: skills.map((s) => ({
      name: s.name,
      description: s.description,
      path: s.path,
      source: s.source,
    })),
  };
}
