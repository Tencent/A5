// All harness-builtin tools.
import type { BuiltinTool } from '../types.js';
import { bash } from './bash.js';
import { edit } from './edit.js';
import { read } from './read.js';
import { write } from './write.js';
import { requestUserInput } from './request_user_input.js';
import { skill } from './skill.js';
import { webSearch } from './web_search.js';
import { webFetch } from './web_fetch.js';
import { scheduledTask } from './scheduled-task.js';
import {
  aciContextAnnotate,
  aciContextGet,
  aciContextList,
  aciSemanticTree,
} from './aci.js';
import {
  cancelSubagent,
  inspectSubagent,
  listSubagents,
  spawnSubagent,
} from './subagent.js';

export {
  bash,
  edit,
  read,
  write,
  requestUserInput,
  skill,
  webSearch,
  webFetch,
  scheduledTask,
  spawnSubagent,
  inspectSubagent,
  cancelSubagent,
  listSubagents,
  aciContextList,
  aciContextGet,
  aciContextAnnotate,
  aciSemanticTree,
};

export const BUILTIN_TOOLS: ReadonlyArray<BuiltinTool> = [
  bash,
  read,
  edit,
  write,
  requestUserInput,
  skill,
  webSearch,
  webFetch,
  scheduledTask,
  spawnSubagent,
  inspectSubagent,
  cancelSubagent,
  listSubagents,
  aciContextList,
  aciContextGet,
  aciContextAnnotate,
  aciSemanticTree,
] as ReadonlyArray<BuiltinTool>;

export const BUILTIN_TOOL_NAMES = new Set(BUILTIN_TOOLS.map((t) => t.name));
