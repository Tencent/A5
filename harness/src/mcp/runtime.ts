import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  UnauthorizedError,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  ErrorCode,
  McpError,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  resolveEnvValue,
  type McpRuntimeLogger,
  type McpServerDefinition,
} from './config.js';
import {
  createOAuthSession,
  type OAuthEvent,
  type OAuthSession,
} from './oauth.js';
import { envPositiveInt } from '../shared/env.js';
import { waitWithAbort } from '../shared/abort.js';

const DEFAULT_MCP_OAUTH_TIMEOUT_MS = 300_000;
const NON_FATAL_MCP_ERROR_CODES = new Set<number>([
  ErrorCode.InvalidRequest,
  ErrorCode.MethodNotFound,
  ErrorCode.InvalidParams,
]);

export interface ServerToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
}

interface ClientContext {
  server: string;
  client: Client;
  transport: Transport;
  oauthSession?: OAuthSession;
}

export class A5McpRuntime {
  private readonly definitions: Map<string, McpServerDefinition>;
  private readonly clients = new Map<string, Promise<ClientContext>>();
  private readonly toolNames = new Map<string, ReadonlySet<string>>();
  private readonly pendingConnections = new Set<Promise<ClientContext>>();
  private readonly liveContexts = new Set<ClientContext>();
  private readonly liveOAuthSessions = new Set<OAuthSession>();
  private readonly idleTimers = new Map<string, NodeJS.Timeout>();
  private readonly activeOperations = new Map<ClientContext, number>();
  private closed = false;

  constructor(
    definitions: readonly McpServerDefinition[],
    private readonly options: {
      agentVersion: string;
      logger: McpRuntimeLogger;
      emitOAuth: (event: OAuthEvent) => void;
      openExternal?: (url: string) => void;
      oauthTimeoutMs?: number;
    },
  ) {
    this.definitions = new Map(
      definitions.map((definition) => [definition.name, definition]),
    );
  }

  async listTools(
    server: string,
    options: { includeSchema?: boolean; signal?: AbortSignal } = {},
  ): Promise<ServerToolInfo[]> {
    return this.withConnection(server, async ({ client }) => {
      const tools: ServerToolInfo[] = [];
      let cursor: string | undefined;
      do {
        options.signal?.throwIfAborted();
        const response = await client.listTools(
          cursor ? { cursor } : undefined,
          { signal: options.signal },
        );
        for (const tool of response.tools) {
          if (!isServerToolAllowed(tool.name, this.definition(server))) {
            continue;
          }
          tools.push({
            name: tool.name,
            ...(tool.description ? { description: tool.description } : {}),
            ...(options.includeSchema
              ? {
                  inputSchema: tool.inputSchema,
                  ...(tool.outputSchema
                    ? { outputSchema: tool.outputSchema }
                    : {}),
                }
              : {}),
          });
        }
        cursor = response.nextCursor;
      } while (cursor);
      this.toolNames.set(
        server.trim(),
        new Set(tools.map((tool) => tool.name)),
      );
      return tools;
    }, options.signal);
  }

  async callTool(
    server: string,
    toolName: string,
    options: {
      args?: Record<string, unknown>;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<CallToolResult> {
    options.signal?.throwIfAborted();
    const definition = this.definition(server);
    if (!isServerToolAllowed(toolName, definition)) {
      throw new McpError(
        ErrorCode.MethodNotFound,
        `Tool '${toolName}' is not accessible on server '${definition.name}'`,
      );
    }
    const knownTools =
      this.toolNames.get(server.trim()) ??
      new Set((await this.listTools(server, { signal: options.signal })).map((tool) => tool.name));
    options.signal?.throwIfAborted();
    if (!knownTools.has(toolName)) {
      throw new McpError(
        ErrorCode.MethodNotFound,
        `Unknown MCP tool '${toolName}' on server '${definition.name}'`,
      );
    }
    return this.withConnection(server, ({ client }) =>
      client.callTool(
        { name: toolName, arguments: options.args ?? {} },
        undefined,
        {
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.timeoutMs
            ? {
              timeout: options.timeoutMs,
              resetTimeoutOnProgress: true,
              maxTotalTimeout: options.timeoutMs,
            }
            : {}),
        },
      ) as Promise<CallToolResult>,
      options.signal,
    );
  }

  async close(server?: string): Promise<void> {
    if (server !== undefined) {
      await this.closeOne(server.trim());
      return;
    }
    this.closed = true;
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    this.clients.clear();
    this.toolNames.clear();
    await Promise.allSettled([
      ...[...this.liveContexts].map((context) =>
        this.disposeContext(context)),
      ...[...this.liveOAuthSessions].map((session) =>
        this.closeOAuthSession(session)),
    ]);
    await Promise.allSettled([...this.pendingConnections]);
  }

  private async withConnection<T>(
    server: string,
    operation: (context: ClientContext) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const normalized = server.trim();
    const definition = this.definition(normalized);
    const ephemeral = definition.lifecycle?.mode === 'ephemeral';
    // Ephemeral setup belongs to this invocation. Await its actual cancellation
    // and cleanup; shared setup only retires this caller's observation.
    const connection = this.connect(normalized, !ephemeral, ephemeral ? signal : undefined);
    // Discovery normally initializes shared clients first. A cancelled cold
    // call must not dispatch later when shared connection setup finishes.
    const context = await (ephemeral ? connection : waitWithAbort(connection, signal)).catch((error) => {
      if (signal?.aborted) {
        if (!ephemeral) void connection.then((lateContext) => {
          // Setup is shared and may finish after its cancelled caller leaves.
          this.armIdleClose(normalized, definition, lateContext);
        }).catch((closeError) => {
          this.options.logger.error(`[a5:mcp] cancelled connection cleanup failed`, closeError);
        });
      }
      throw error;
    });
    if (!ephemeral) {
      this.clearIdleClose(normalized);
      this.activeOperations.set(context, (this.activeOperations.get(context) ?? 0) + 1);
    }
    try {
      signal?.throwIfAborted();
      return await operation(context);
    } catch (error) {
      if (!ephemeral && !signal?.aborted && shouldResetConnection(error)) {
        await this.closeOne(normalized).catch((closeError) => {
          this.options.logger.warn(
            `[a5:mcp] failed to reset '${normalized}': ${errorMessage(closeError)}`,
          );
        });
      }
      throw error;
    } finally {
      if (ephemeral) {
        await this.disposeContext(context);
      } else {
        const remaining = (this.activeOperations.get(context) ?? 1) - 1;
        if (remaining > 0) this.activeOperations.set(context, remaining);
        else {
          this.activeOperations.delete(context);
          this.armIdleClose(normalized, definition, context);
        }
      }
    }
  }

  private async connect(
    server: string,
    cache: boolean,
    signal?: AbortSignal,
  ): Promise<ClientContext> {
    if (this.closed) throw new Error('A5 MCP runtime is closed');
    this.clearIdleClose(server);
    if (cache) {
      const existing = this.clients.get(server);
      if (existing) return existing;
    }
    const definition = this.definition(server);
    const pending = this.createContext(definition, signal);
    this.pendingConnections.add(pending);
    if (cache) this.clients.set(server, pending);
    try {
      const context = await pending;
      if (this.closed) {
        await this.disposeContext(context);
        throw new Error('A5 MCP runtime is closed');
      }
      context.client.onclose = () => {
        if (this.clients.get(server) === pending) {
          this.clients.delete(server);
          this.clearIdleClose(server);
        }
        this.liveContexts.delete(context);
        if (context.oauthSession) {
          void this.closeOAuthSession(context.oauthSession);
        }
      };
      return context;
    } catch (error) {
      if (cache && this.clients.get(server) === pending) {
        this.clients.delete(server);
      }
      throw error;
    } finally {
      this.pendingConnections.delete(pending);
    }
  }

  private async createContext(
    definition: McpServerDefinition,
    signal?: AbortSignal,
  ): Promise<ClientContext> {
    signal?.throwIfAborted();
    if (definition.command.kind === 'stdio') {
      const client = this.createClient(definition);
      const envOverrides = materializeRecord(
        definition.env,
        `MCP environment for '${definition.name}'`,
      );
      const environment = {
        ...process.env,
        ...(envOverrides ?? {}),
      };
      const transport = new StdioClientTransport({
        command: resolveEnvValue(
          definition.command.command,
          `MCP command for '${definition.name}'`,
          environment,
        ),
        args: definition.command.args.map((argument) =>
          resolveEnvValue(
            argument,
            `MCP command for '${definition.name}'`,
            environment,
          )),
        cwd: definition.command.cwd,
        env: {
          ...stringEnvironment(process.env),
          ...(envOverrides ?? {}),
        },
        stderr: 'inherit',
      });
      const context: ClientContext = {
        server: definition.name,
        client,
        transport,
      };
      this.liveContexts.add(context);
      try {
        await client.connect(transport, { signal });
        return context;
      } catch (error) {
        await this.disposeContext(context);
        throw error;
      }
    }
    return this.createHttpContext(definition, signal);
  }

  private async createHttpContext(
    definition: McpServerDefinition,
    signal?: AbortSignal,
  ): Promise<ClientContext> {
    if (definition.command.kind !== 'http') {
      throw new Error(`Server '${definition.name}' is not configured for HTTP`);
    }
    const command = definition.command;
    const transportKinds =
      command.transport === 'sse'
        ? (['sse'] as const)
        : command.transport === 'streamable-http'
          ? (['streamable-http'] as const)
          : (['streamable-http', 'sse'] as const);
    let oauth = definition.auth === 'oauth';
    let lastError: unknown;

    for (let promotionAttempt = 0; promotionAttempt < 2; promotionAttempt += 1) {
      signal?.throwIfAborted();
      const oauthSession = oauth
        ? await createOAuthSession({
            definition,
            logger: this.options.logger,
            emit: this.options.emitOAuth,
            signal,
            ...(this.options.openExternal
              ? { openExternal: this.options.openExternal }
              : {}),
          })
        : undefined;
      if (oauthSession) {
        if (this.closed) {
          await oauthSession.close().catch(() => undefined);
          throw new Error('A5 MCP runtime is closed');
        }
        this.liveOAuthSessions.add(oauthSession);
      }
      try {
        signal?.throwIfAborted();
        for (const kind of transportKinds) {
          try {
            return await this.connectHttpTransport(
              definition,
              kind,
              oauthSession,
              signal,
            );
          } catch (error) {
            lastError = error;
            signal?.throwIfAborted();
            if (
              kind === 'streamable-http' &&
              transportKinds.length > 1 &&
              isLegacyTransportMismatch(error)
            ) {
              this.options.logger.info(
                `[a5:mcp] falling back to SSE for '${definition.name}': ${errorMessage(error)}`,
              );
              continue;
            }
            throw error;
          }
        }
      } catch (error) {
        lastError = error;
        if (oauthSession) await this.closeOAuthSession(oauthSession);
        signal?.throwIfAborted();
        if (!oauth && isUnauthorized(error)) {
          oauth = true;
          this.options.logger.info(
            `[a5:mcp] detected OAuth requirement for '${definition.name}'`,
          );
          continue;
        }
        this.emitOAuthFailure(definition.name, error);
        throw error;
      }
    }
    this.emitOAuthFailure(definition.name, lastError);
    throw lastError;
  }

  private async connectHttpTransport(
    definition: McpServerDefinition,
    kind: 'streamable-http' | 'sse',
    oauthSession?: OAuthSession,
    signal?: AbortSignal,
  ): Promise<ClientContext> {
    if (definition.command.kind !== 'http') {
      throw new Error(`Server '${definition.name}' is not configured for HTTP`);
    }
    const command = definition.command;
    const client = this.createClient(definition);
    let establishing = true;
    const makeTransport = (): Transport & {
      finishAuth?(authorizationCode: string): Promise<void>;
    } => {
      const envOverrides = materializeRecord(
        definition.env,
        `MCP environment for '${definition.name}'`,
      );
      const headers = materializeRecord(
        command.headers,
        `MCP headers for '${definition.name}'`,
        {
          ...process.env,
          ...(envOverrides ?? {}),
        },
      );
      if (oauthSession) removeAuthorizationHeader(headers);
      const requestInit =
        headers && Object.keys(headers).length > 0 ? { headers } : undefined;
      const fetchDuringSetup: typeof fetch = (input, init) => {
        // Established tool calls use SDK cancellation. Its cancellation POSTs
        // and mandatory session DELETE must remain possible after Stop.
        // OAuth discovery catches fetch failures and tries fallback addresses;
        // an aborted signal must still fence those requests and late auth IO.
        const endpoint = input instanceof Request ? input.url : input.toString();
        const setupSignal = (establishing || endpoint !== command.url.toString())
          && !isMcpCleanupRequest(endpoint, command.url, init) ? signal : undefined;
        setupSignal?.throwIfAborted();
        return fetch(input, {
          ...init,
          ...(setupSignal ? { signal: init?.signal ? AbortSignal.any([init.signal, setupSignal]) : setupSignal } : {}),
        });
      };
      return kind === 'sse'
        ? new SSEClientTransport(command.url, {
            ...(signal ? { fetch: fetchDuringSetup } : {}),
            ...(requestInit ? { requestInit } : {}),
            ...(oauthSession ? { authProvider: oauthSession.provider } : {}),
          })
        : new StreamableHTTPClientTransport(command.url, {
            ...(signal ? { fetch: fetchDuringSetup } : {}),
            ...(requestInit ? { requestInit } : {}),
            ...(oauthSession ? { authProvider: oauthSession.provider } : {}),
          });
    };
    let transport = makeTransport();
    let context: ClientContext = {
      server: definition.name,
      client,
      transport,
      ...(oauthSession ? { oauthSession } : {}),
    };
    this.liveContexts.add(context);
    try {
      await client.connect(transport, { signal });
      establishing = false;
      if (oauthSession) {
        this.options.emitOAuth({
          server: definition.name,
          status: 'connected',
        });
      }
      return context;
    } catch (error) {
      await client.close().catch(() => undefined);
      this.liveContexts.delete(context);
      signal?.throwIfAborted();
      if (!oauthSession || !isUnauthorized(error)) throw error;
      if (!oauthSession.authorizationStarted()) {
        throw new Error(
          `OAuth authorization for '${definition.name}' did not produce an authorization URL`,
          { cause: error },
        );
      }
      this.options.emitOAuth({
        server: definition.name,
        status: 'waiting',
      });
      const code = await withTimeout(
        waitWithAbort(oauthSession.waitForAuthorizationCode(), signal),
        this.options.oauthTimeoutMs ?? resolveOAuthTimeoutMs(),
        `OAuth authorization for '${definition.name}' timed out`,
      );
      if (!transport.finishAuth) {
        throw new Error(
          `MCP ${kind} transport cannot finish OAuth authorization`,
        );
      }
      signal?.throwIfAborted();
      await transport.finishAuth(code);
      signal?.throwIfAborted();
      const retryClient = this.createClient(definition);
      transport = makeTransport();
      context = {
        server: definition.name,
        client: retryClient,
        transport,
        oauthSession,
      };
      this.liveContexts.add(context);
      try {
        await retryClient.connect(transport, { signal });
        establishing = false;
        this.options.emitOAuth({
          server: definition.name,
          status: 'connected',
        });
        return context;
      } catch (retryError) {
        await this.disposeContext(context, { closeOAuth: false });
        throw retryError;
      }
    }
  }

  private createClient(definition: McpServerDefinition): Client {
    const client = new Client({
      name: definition.clientName ?? 'a5-harness',
      version: this.options.agentVersion,
    });
    client.onerror = (error) => {
      this.options.logger.warn(
        `[a5:mcp] '${definition.name}' client error: ${error.message}`,
      );
    };
    return client;
  }

  private definition(server: string): McpServerDefinition {
    const definition = this.definitions.get(server.trim());
    if (!definition) throw new Error(`Unknown MCP server '${server.trim()}'`);
    return definition;
  }

  private armIdleClose(
    server: string,
    definition: McpServerDefinition,
    context: ClientContext,
  ): void {
    if (this.closed || !this.liveContexts.has(context) || this.activeOperations.has(context)) return;
    const timeout = definition.lifecycle?.mode === 'keep-alive'
      ? definition.lifecycle.idleTimeoutMs
      : undefined;
    if (!timeout) return;
    this.clearIdleClose(server);
    const timer = setTimeout(() => {
      this.idleTimers.delete(server);
      if (this.liveContexts.has(context) && !this.activeOperations.has(context)) {
        void this.closeOne(server);
      }
    }, timeout);
    timer.unref?.();
    this.idleTimers.set(server, timer);
  }

  private clearIdleClose(server: string): void {
    const timer = this.idleTimers.get(server);
    if (!timer) return;
    clearTimeout(timer);
    this.idleTimers.delete(server);
  }

  private async closeOne(server: string): Promise<void> {
    this.clearIdleClose(server);
    const pending = this.clients.get(server);
    this.clients.delete(server);
    this.toolNames.delete(server);
    const live = [...this.liveContexts].filter(
      (context) => context.server === server,
    );
    await Promise.allSettled(
      live.map((context) => this.disposeContext(context)),
    );
    if (pending) {
      const context = await pending.catch(() => null);
      if (context) await this.disposeContext(context);
    }
  }

  private async disposeContext(
    context: ClientContext,
    options: { closeOAuth?: boolean } = {},
  ): Promise<void> {
    if (!this.liveContexts.delete(context)) return;
    if (options.closeOAuth !== false && context.oauthSession) {
      this.liveOAuthSessions.delete(context.oauthSession);
    }
    await closeClientContext(context, options);
  }

  private async closeOAuthSession(session: OAuthSession): Promise<void> {
    if (!this.liveOAuthSessions.delete(session)) return;
    await session.close().catch(() => undefined);
  }

  private emitOAuthFailure(server: string, error: unknown): void {
    this.options.emitOAuth({
      server,
      status: 'failed',
      message: errorMessage(error),
    });
  }
}

function isMcpCleanupRequest(
  endpoint: string,
  serverUrl: URL,
  init?: RequestInit,
): boolean {
  if (endpoint !== serverUrl.toString()) return false;
  if (init?.method === 'DELETE') return true;
  if (init?.method !== 'POST' || typeof init.body !== 'string') return false;
  try {
    const parsed: unknown = JSON.parse(init.body);
    const messages: unknown[] = Array.isArray(parsed) ? parsed : [parsed];
    return messages.length > 0 && messages.every((message) => {
      if (!message || typeof message !== 'object') return false;
      const notification = message as Record<string, unknown>;
      return notification['jsonrpc'] === '2.0'
        && notification['method'] === 'notifications/cancelled'
        && !('id' in notification);
    });
  } catch {
    // Unrecognized requests retain the invocation's cancellation constraint.
    return false;
  }
}

async function closeClientContext(
  context: ClientContext,
  options: { closeOAuth?: boolean } = {},
): Promise<void> {
  const terminateSession = (
    context.transport as Transport & {
      terminateSession?: () => Promise<void>;
    }
  ).terminateSession;
  if (typeof terminateSession === 'function') {
    await terminateSession.call(context.transport).catch(() => undefined);
  }
  await context.client.close().catch(() => undefined);
  if (options.closeOAuth !== false) {
    await context.oauthSession?.close().catch(() => undefined);
  }
}

function materializeRecord(
  values: Record<string, string> | undefined,
  purpose: string,
  environment: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  if (!values) return undefined;
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      resolveEnvValue(value, purpose, environment),
    ]),
  );
}

function removeAuthorizationHeader(
  headers: Record<string, string> | undefined,
): void {
  if (!headers) return;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'authorization') delete headers[key];
  }
}

function stringEnvironment(
  environment: NodeJS.ProcessEnv,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

function isLegacyTransportMismatch(error: unknown): boolean {
  return statusCode(error) === 404 || statusCode(error) === 405;
}

function isUnauthorized(error: unknown): boolean {
  if (error instanceof UnauthorizedError) return true;
  return statusCode(error) === 401 || statusCode(error) === 403;
}

function statusCode(error: unknown): number | undefined {
  if (error instanceof StreamableHTTPError) return error.code;
  if (!error || typeof error !== 'object') return undefined;
  const record = error as Record<string, unknown>;
  for (const candidate of [
    record['code'],
    record['status'],
    record['statusCode'],
  ]) {
    if (typeof candidate === 'number') return candidate;
    if (typeof candidate === 'string' && /^\d+$/.test(candidate)) {
      return Number(candidate);
    }
  }
  return undefined;
}

function shouldResetConnection(error: unknown): boolean {
  if (error instanceof McpError) {
    return !NON_FATAL_MCP_ERROR_CODES.has(error.code);
  }
  return error instanceof Error;
}

function isServerToolAllowed(
  toolName: string,
  definition: McpServerDefinition,
): boolean {
  if (definition.allowedTools !== undefined) {
    return definition.allowedTools.includes(toolName);
  }
  if (definition.blockedTools !== undefined) {
    return !definition.blockedTools.includes(toolName);
  }
  return true;
}

function resolveOAuthTimeoutMs(): number {
  return (
    envPositiveInt('A5_MCP_OAUTH_TIMEOUT_MS') ??
    DEFAULT_MCP_OAUTH_TIMEOUT_MS
  );
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
