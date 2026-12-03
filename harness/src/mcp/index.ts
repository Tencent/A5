// harness/mcp — MCP integration. Main-process module, lazy per workspace.

export {
  WorkspaceMcpRuntime,
  type WorkspaceMcpRuntimeOptions,
} from './manager.js';
export {
  loadMergedMcpConfig,
  type McpConfigDiagnostic,
  type McpRuntimeLogger,
  type McpServerDefinition,
} from './config.js';
export { isAllowed, type FilterLayer, type FilterContext } from './filter.js';
export {
  listMcpTools,
  callMcpTool,
  parseFullName,
  MCP_TOOL_PREFIX,
} from './tools.js';
export { toA5Error as mcpErrorToA5Error } from './error.js';
