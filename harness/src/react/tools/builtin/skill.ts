// `skill` builtin tool.
//
// Loads a named skill on demand. The public tool_result is intentionally short;
// the full SKILL.md body is injected by the engine as a hidden user message.

import { A5ErrorCode } from '@a5/sdk';
import { promises as fs } from 'node:fs';
import type { BuiltinTool, ToolResultWithInjections } from '../types.js';
import { SKILL_TOOL } from '../../../prompts.js';
import { MAX_SKILL_INJECTION_CHARS } from '../../skill-loader.js';

interface SkillArgs {
  name: string;
}

interface SkillResult {
  name: string;
  path: string;
  loaded: boolean;
  already_loaded?: boolean;
}

export const skill: BuiltinTool<SkillArgs, SkillResult> = {
  name: 'skill',
  ...SKILL_TOOL,
  async handler(args, ctx): Promise<ToolResultWithInjections> {
    const manifest = ctx.resolveSkill(args.name);
    if (!manifest) {
      return {
        type: 'error',
        error: {
          code: A5ErrorCode.TOOL_NOT_FOUND,
          source: 'tool',
          retryable: false,
          message: `skill not found: ${args.name}`,
          details: { name: args.name },
        },
      };
    }
    const loaded = ctx.session.meta.loaded_skills?.[manifest.name];
    if (loaded?.path === manifest.path) {
      return {
        type: 'ok',
        content: {
          name: manifest.name,
          path: manifest.path,
          loaded: true,
          already_loaded: true,
        } satisfies SkillResult,
      };
    }
    try {
      const content = await fs.readFile(manifest.path, 'utf8');
      if (content.length > MAX_SKILL_INJECTION_CHARS) {
        return {
          type: 'error',
          error: {
            code: A5ErrorCode.TOOL_EXECUTION_FAILED,
            source: 'tool',
            retryable: false,
            message: `skill too large to inject: ${args.name} (${content.length} chars > ${MAX_SKILL_INJECTION_CHARS})`,
            details: { name: args.name, path: manifest.path },
          },
        };
      }
      ctx.session.meta.loaded_skills = {
        ...(ctx.session.meta.loaded_skills ?? {}),
        [manifest.name]: {
          path: manifest.path,
          loaded_at_turn_id: ctx.turnId,
        },
      };
      await ctx.session.saveMeta();
      return {
        type: 'ok',
        content: {
          name: manifest.name,
          path: manifest.path,
          loaded: true,
        } satisfies SkillResult,
        injections: [{
          kind: 'skill_injection',
          name: manifest.name,
          path: manifest.path,
          content,
        }],
      };
    } catch (err) {
      return {
        type: 'error',
        error: {
          code: A5ErrorCode.TOOL_EXECUTION_FAILED,
          source: 'tool',
          retryable: false,
          message: (err as Error).message,
          details: { name: args.name, path: manifest.path },
        },
      };
    }
  },
};
