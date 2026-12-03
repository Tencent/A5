import * as os from 'node:os';
import * as path from 'node:path';
import { existsSync, promises as fs, statSync } from 'node:fs';
import {
  parse as parseJsonWithComments,
  printParseErrorCode,
  type ParseError,
} from 'jsonc-parser';

export interface McpConfigDiagnostic {
  path: string;
  message: string;
}

export interface McpRuntimeLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string, error?: unknown): void;
  debug?(message: string): void;
}

export type McpServerLifecycle =
  | { mode: 'keep-alive'; idleTimeoutMs?: number }
  | { mode: 'ephemeral' };

export type McpServerCommand =
  | {
      kind: 'stdio';
      command: string;
      args: string[];
      cwd: string;
    }
  | {
      kind: 'http';
      url: URL;
      headers?: Record<string, string>;
      transport: 'auto' | 'streamable-http' | 'sse';
    };

export interface McpServerDefinition {
  name: string;
  description?: string;
  command: McpServerCommand;
  env?: Record<string, string>;
  auth?: 'oauth';
  tokenCacheDir?: string;
  clientName?: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthClientSecretEnv?: string;
  oauthTokenEndpointAuthMethod?: string;
  oauthRedirectUrl?: string;
  oauthScope?: string;
  lifecycle?: McpServerLifecycle;
  allowedTools?: readonly string[];
  blockedTools?: readonly string[];
}

export interface LoadedMcpConfig {
  servers: McpServerDefinition[];
  filter: {
    allowedTools?: readonly string[];
    blockedTools?: readonly string[];
  };
  diagnostics: McpConfigDiagnostic[];
}

const TOP_LEVEL_FIELDS = new Set([
  '$schema',
  'imports',
  'mcpServers',
  'allowedTools',
  'blockedTools',
]);

const SERVER_FIELDS = new Set([
  'description',
  'transport',
  'baseUrl',
  'base_url',
  'url',
  'serverUrl',
  'server_url',
  'command',
  'executable',
  'args',
  'cwd',
  'headers',
  'env',
  'auth',
  'tokenCacheDir',
  'token_cache_dir',
  'clientName',
  'client_name',
  'oauthClientId',
  'oauth_client_id',
  'oauthClientSecret',
  'oauth_client_secret',
  'oauthClientSecretEnv',
  'oauth_client_secret_env',
  'oauthTokenEndpointAuthMethod',
  'oauth_token_endpoint_auth_method',
  'oauthRedirectUrl',
  'oauth_redirect_url',
  'oauthScope',
  'oauth_scope',
  'oauthCommand',
  'oauth_command',
  'bearerToken',
  'bearer_token',
  'bearerTokenEnv',
  'bearer_token_env',
  'lifecycle',
  'logging',
  'allowedTools',
  'allowed_tools',
  'blockedTools',
  'blocked_tools',
]);

export async function loadMergedMcpConfig(options: {
  workspaceRoot: string;
  globalConfigPath?: string;
  logger?: McpRuntimeLogger;
}): Promise<LoadedMcpConfig> {
  const globalPath =
    options.globalConfigPath ?? path.join(os.homedir(), '.a5', 'mcp.json');
  const workspacePath = path.join(options.workspaceRoot, '.a5', 'mcp.json');
  const diagnostics: McpConfigDiagnostic[] = [];
  const report = (diagnostic: McpConfigDiagnostic): void => {
    diagnostics.push(diagnostic);
    options.logger?.warn(`[a5:mcp] ${diagnostic.path}: ${diagnostic.message}`);
  };
  const globalConfig = await loadMcpConfigFile(globalPath, report);
  const workspaceConfig = await loadMcpConfigFile(workspacePath, report);
  const merged = new Map<string, McpServerDefinition>();
  for (const server of globalConfig.servers) merged.set(server.name, server);
  for (const server of workspaceConfig.servers) merged.set(server.name, server);
  return {
    servers: [...merged.values()],
    filter: {
      allowedTools: dedupe([
        ...(globalConfig.filter.allowedTools ?? []),
        ...(workspaceConfig.filter.allowedTools ?? []),
      ]),
      blockedTools: dedupe([
        ...(globalConfig.filter.blockedTools ?? []),
        ...(workspaceConfig.filter.blockedTools ?? []),
      ]),
    },
    diagnostics,
  };
}

async function loadMcpConfigFile(
  filePath: string,
  report: (diagnostic: McpConfigDiagnostic) => void,
): Promise<Omit<LoadedMcpConfig, 'diagnostics'>> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { servers: [], filter: {} };
    }
    throw error;
  }

  let parsed: unknown;
  const parseErrors: ParseError[] = [];
  parsed = parseJsonWithComments(raw, parseErrors, {
    allowTrailingComma: true,
  });
  const firstParseError = parseErrors[0];
  if (firstParseError) {
    throw new Error(
      `mcp: ${filePath} is not valid JSON: ` +
        `${printParseErrorCode(firstParseError.error)} at offset ${firstParseError.offset}`,
    );
  }
  const root = requireRecord(parsed, filePath);
  reportUnknownFields(root, TOP_LEVEL_FIELDS, filePath, report);

  const imports = root['imports'];
  if (imports !== undefined) {
    const values = requireStringArray(imports, `${filePath}.imports`);
    if (values.length > 0) {
      report({
        path: `${filePath}.imports`,
        message:
          'external MCP config imports are not supported; only A5 global/workspace mcp.json files are loaded',
      });
    }
  }

  const serversValue = root['mcpServers'];
  if (serversValue === undefined) {
    throw new Error(`mcp: ${filePath}.mcpServers is required`);
  }
  const serversRecord = requireRecord(
    serversValue,
    `${filePath}.mcpServers`,
  );
  const servers = Object.entries(serversRecord).map(([name, value]) =>
    normalizeServer(name, value, filePath, report),
  );
  return {
    servers,
    filter: {
      ...(root['allowedTools'] !== undefined
        ? {
            allowedTools: requireStringArray(
              root['allowedTools'],
              `${filePath}.allowedTools`,
            ),
          }
        : {}),
      ...(root['blockedTools'] !== undefined
        ? {
            blockedTools: requireStringArray(
              root['blockedTools'],
              `${filePath}.blockedTools`,
            ),
          }
        : {}),
    },
  };
}

function normalizeServer(
  name: string,
  value: unknown,
  filePath: string,
  report: (diagnostic: McpConfigDiagnostic) => void,
): McpServerDefinition {
  if (!name.trim()) {
    throw new Error(`mcp: ${filePath}.mcpServers contains an empty server name`);
  }
  const location = `${filePath}.mcpServers.${name}`;
  const raw = requireRecord(value, location);
  reportUnknownFields(raw, SERVER_FIELDS, location, report);
  for (const field of ['oauthCommand', 'oauth_command', 'logging']) {
    if (raw[field] !== undefined) {
      report({
        path: `${location}.${field}`,
        message: 'field is not supported by the A5-owned MCP runtime and is ignored',
      });
    }
  }

  const allowedTools = optionalStringArray(
    raw['allowedTools'] ?? raw['allowed_tools'],
    `${location}.allowedTools`,
  );
  const blockedTools = optionalStringArray(
    raw['blockedTools'] ?? raw['blocked_tools'],
    `${location}.blockedTools`,
  );
  if (allowedTools !== undefined && blockedTools !== undefined) {
    throw new Error(
      `mcp: ${location} cannot specify both allowedTools and blockedTools`,
    );
  }

  const baseDir = path.dirname(filePath);
  const urlValue = firstString(raw, [
    'baseUrl',
    'base_url',
    'url',
    'serverUrl',
    'server_url',
  ]);
  const commandValue = raw['command'] ?? raw['executable'];
  const declaredTransport = optionalString(raw['transport'], `${location}.transport`);
  let command: McpServerCommand;
  if (urlValue !== undefined) {
    if (declaredTransport === 'stdio') {
      throw new Error(`mcp: ${location}.transport=stdio requires a command`);
    }
    if (
      declaredTransport !== undefined &&
      declaredTransport !== 'http' &&
      declaredTransport !== 'streamable-http' &&
      declaredTransport !== 'sse'
    ) {
      throw new Error(
        `mcp: ${location}.transport must be stdio, http, streamable-http, or sse`,
      );
    }
    const url = new URL(urlValue);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`mcp: ${location} URL must use http or https`);
    }
    const headers = optionalStringRecord(raw['headers'], `${location}.headers`);
    const bearerToken = optionalString(
      raw['bearerToken'] ?? raw['bearer_token'],
      `${location}.bearerToken`,
    );
    const bearerTokenEnv = optionalString(
      raw['bearerTokenEnv'] ?? raw['bearer_token_env'],
      `${location}.bearerTokenEnv`,
    );
    const mergedHeaders = { ...(headers ?? {}) };
    if (bearerToken !== undefined) {
      mergedHeaders.Authorization = `Bearer ${bearerToken}`;
    }
    if (bearerTokenEnv !== undefined) {
      mergedHeaders.Authorization = `$env:${bearerTokenEnv}`;
    }
    command = {
      kind: 'http',
      url,
      transport:
        declaredTransport === 'sse'
          ? 'sse'
          : declaredTransport === 'streamable-http'
            ? 'streamable-http'
            : 'auto',
      ...(Object.keys(mergedHeaders).length > 0
        ? { headers: mergedHeaders }
        : {}),
    };
  } else {
    if (
      declaredTransport !== undefined &&
      declaredTransport !== 'stdio'
    ) {
      throw new Error(`mcp: ${location}.${declaredTransport} requires a URL`);
    }
    const parsedCommand = normalizeCommand(
      commandValue,
      raw['args'],
      location,
      baseDir,
    );
    command = {
      kind: 'stdio',
      command: parsedCommand.command,
      args: parsedCommand.args,
      cwd: resolveConfiguredPath(
        optionalString(raw['cwd'], `${location}.cwd`) ?? baseDir,
        baseDir,
      ),
    };
  }

  const authValue = optionalString(raw['auth'], `${location}.auth`);
  if (authValue !== undefined && authValue.toLowerCase() !== 'oauth') {
    throw new Error(`mcp: ${location}.auth only supports "oauth"`);
  }
  if (authValue && command.kind !== 'http') {
    report({
      path: `${location}.auth`,
      message: 'OAuth is supported only for HTTP MCP servers and is ignored',
    });
  }
  const description = optionalString(
    raw['description'],
    `${location}.description`,
  );
  const env = optionalStringRecord(raw['env'], `${location}.env`);

  return {
    name,
    command,
    ...(description !== undefined ? { description } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(authValue && command.kind === 'http'
      ? { auth: 'oauth' as const }
      : {}),
    ...optionalAliasPath(raw, 'tokenCacheDir', 'token_cache_dir', location),
    ...optionalAliasString(raw, 'clientName', 'client_name', location),
    ...optionalAliasString(raw, 'oauthClientId', 'oauth_client_id', location),
    ...optionalAliasString(raw, 'oauthClientSecret', 'oauth_client_secret', location),
    ...optionalAliasString(
      raw,
      'oauthClientSecretEnv',
      'oauth_client_secret_env',
      location,
    ),
    ...optionalAliasString(
      raw,
      'oauthTokenEndpointAuthMethod',
      'oauth_token_endpoint_auth_method',
      location,
    ),
    ...optionalAliasString(raw, 'oauthRedirectUrl', 'oauth_redirect_url', location),
    ...optionalAliasString(raw, 'oauthScope', 'oauth_scope', location),
    ...(raw['lifecycle'] !== undefined
      ? { lifecycle: normalizeLifecycle(raw['lifecycle'], `${location}.lifecycle`) }
      : {}),
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    ...(blockedTools !== undefined ? { blockedTools } : {}),
  };
}

function normalizeCommand(
  commandValue: unknown,
  argsValue: unknown,
  location: string,
  baseDir: string,
): { command: string; args: string[] } {
  const explicitArgs =
    argsValue === undefined
      ? undefined
      : requireStringArray(argsValue, `${location}.args`);
  if (Array.isArray(commandValue)) {
    const tokens = requireStringArray(commandValue, `${location}.command`);
    if (tokens.length === 0) {
      throw new Error(`mcp: ${location}.command must not be empty`);
    }
    if (explicitArgs?.length) {
      throw new Error(
        `mcp: ${location} cannot combine an array command with args`,
      );
    }
    return { command: tokens[0]!, args: tokens.slice(1) };
  }
  if (typeof commandValue !== 'string' || commandValue.trim() === '') {
    throw new Error(`mcp: ${location} requires a URL or command`);
  }
  if (explicitArgs !== undefined) {
    return {
      command: resolveCommandExecutable(commandValue, baseDir),
      args: explicitArgs,
    };
  }
  const expanded = expandHome(commandValue.trim());
  const possiblePath = path.isAbsolute(expanded)
    ? expanded
    : path.resolve(baseDir, expanded);
  if (
    commandValue.includes(' ') &&
    looksLikePath(commandValue) &&
    existsSync(possiblePath) &&
    statSync(possiblePath).isFile()
  ) {
    return { command: possiblePath, args: [] };
  }
  const tokens = splitCommand(commandValue);
  if (tokens.length === 0) {
    throw new Error(`mcp: ${location}.command must not be empty`);
  }
  return {
    command: resolveCommandExecutable(tokens[0]!, baseDir),
    args: tokens.slice(1),
  };
}

function splitCommand(value: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (const character of value.trim()) {
    if (escaped) {
      current += character;
      escaped = false;
      continue;
    }
    if (character === '\\') {
      escaped = true;
      continue;
    }
    if ((character === "'" || character === '"') && quote !== character) {
      if (quote === null) {
        quote = character;
        continue;
      }
    } else if (character === quote) {
      quote = null;
      continue;
    }
    if (/\s/.test(character) && quote === null) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += character;
  }
  if (escaped) current += '\\';
  if (quote !== null) throw new Error('mcp: command contains an unmatched quote');
  if (current) tokens.push(current);
  return tokens;
}

function normalizeLifecycle(value: unknown, location: string): McpServerLifecycle {
  if (value === 'keep-alive' || value === 'ephemeral') {
    return { mode: value };
  }
  const raw = requireRecord(value, location);
  const mode = raw['mode'];
  if (mode !== 'keep-alive' && mode !== 'ephemeral') {
    throw new Error(`mcp: ${location}.mode must be keep-alive or ephemeral`);
  }
  if (mode === 'ephemeral') return { mode };
  const idleTimeout = raw['idleTimeoutMs'];
  if (idleTimeout === undefined) return { mode };
  if (
    typeof idleTimeout !== 'number' ||
    !Number.isSafeInteger(idleTimeout) ||
    idleTimeout <= 0
  ) {
    throw new Error(`mcp: ${location}.idleTimeoutMs must be a positive integer`);
  }
  return { mode, idleTimeoutMs: idleTimeout };
}

function optionalAliasString(
  raw: Record<string, unknown>,
  camel: string,
  snake: string,
  location: string,
): Record<string, string> {
  const value = optionalString(raw[camel] ?? raw[snake], `${location}.${camel}`);
  return value === undefined ? {} : { [camel]: value };
}

function optionalAliasPath(
  raw: Record<string, unknown>,
  camel: string,
  snake: string,
  location: string,
): Record<string, string> {
  const value = optionalString(raw[camel] ?? raw[snake], `${location}.${camel}`);
  return value === undefined ? {} : { [camel]: expandHome(value) };
}

function firstString(
  raw: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    if (raw[key] === undefined) continue;
    return optionalString(raw[key], key);
  }
  return undefined;
}

function optionalString(value: unknown, location: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`mcp: ${location} must be a string`);
  }
  return value;
}

function optionalStringArray(
  value: unknown,
  location: string,
): string[] | undefined {
  return value === undefined ? undefined : requireStringArray(value, location);
}

function requireStringArray(value: unknown, location: string): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
    throw new Error(`mcp: ${location} must be an array of strings`);
  }
  return [...value];
}

function optionalStringRecord(
  value: unknown,
  location: string,
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const record = requireRecord(value, location);
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry !== 'string') {
      throw new Error(`mcp: ${location}.${key} must be a string`);
    }
  }
  return record as Record<string, string>;
}

function requireRecord(value: unknown, location: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`mcp: ${location} must be an object`);
  }
  return value as Record<string, unknown>;
}

function reportUnknownFields(
  value: Record<string, unknown>,
  supported: ReadonlySet<string>,
  location: string,
  report: (diagnostic: McpConfigDiagnostic) => void,
): void {
  for (const key of Object.keys(value)) {
    if (supported.has(key)) continue;
    report({
      path: `${location}.${key}`,
      message: 'unsupported field is ignored',
    });
  }
}

function resolveConfiguredPath(value: string, baseDir: string): string {
  const expanded = expandHome(value);
  return path.isAbsolute(expanded) ? expanded : path.resolve(baseDir, expanded);
}

function resolveCommandExecutable(value: string, baseDir: string): string {
  const expanded = expandHome(value.trim());
  if (path.isAbsolute(expanded)) return expanded;
  if (expanded.startsWith('./') || expanded.startsWith('../')) {
    return path.resolve(baseDir, expanded);
  }
  return expanded;
}

function looksLikePath(value: string): boolean {
  const trimmed = value.trim();
  return (
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('~/')
  );
}

export function expandHome(value: string): string {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

/**
 * `${VAR}` requires the variable to resolve to a non-empty value; only the
 * explicit default forms (`${VAR:-fallback}` / `${VAR:fallback}` /
 * `${VAR-fallback}`) may substitute one. A bare placeholder must never degrade
 * to an empty string: the same resolver materializes HTTP headers, so an unset
 * variable has to fail closed rather than send a request with a blank
 * credential. `\${VAR}` stays literal.
  */
const ENV_PLACEHOLDER =
  /\\?\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(?::-|:|-)([^}]*))?\}/g;

export function resolveEnvValue(
  value: string,
  purpose: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  if (value.startsWith('$env:')) {
    const name = value.slice('$env:'.length);
    const resolved = environment[name];
    if (resolved === undefined || resolved === '') {
      throw new Error(`Environment variable '${name}' is required for ${purpose}`);
    }
    return resolved;
  }
  const missing = new Set<string>();
  const resolved = value.replace(
    ENV_PLACEHOLDER,
    (placeholder, name: string, fallback: string | undefined) => {
      if (placeholder.startsWith('\\')) return placeholder.slice(1);
      const current = environment[name];
      if (current !== undefined && current !== '') return current;
      if (fallback !== undefined) return fallback;
      missing.add(name);
      return placeholder;
    },
  );
  if (missing.size > 0) {
    throw new Error(
      `Environment variable(s) ${[...missing].toSorted().join(', ')} must be set for ${purpose}`,
    );
  }
  return resolved;
}

function dedupe(values: readonly string[]): string[] | undefined {
  const result = [...new Set(values)];
  return result.length > 0 ? result : undefined;
}
