// A5-owned MCP runtime façade.
//
// One instance belongs to one open workspace. Configuration remains lazy: the
// global/workspace files are loaded and transports are created only when tool
// discovery or execution first needs MCP.

import { EventEmitter } from 'node:events';
import {
  loadMergedMcpConfig,
  type McpConfigDiagnostic,
  type McpRuntimeLogger,
  type McpServerDefinition,
} from './config.js';
import {
  A5McpRuntime,
  type ServerToolInfo,
} from './runtime.js';
import type { OAuthEvent } from './oauth.js';

export interface WorkspaceMcpRuntimeOptions {
  workspaceRoot: string;
  /** Product version reported to MCP servers in clientInfo. */
  agentVersion: string;
  /** Optional bridge to the harness logger. */
  logger?: McpRuntimeLogger;
  /** Test seam; production uses the historical A5 global path. */
  globalConfigPath?: string;
  /** Test/embedder seam for opening OAuth authorization URLs. */
  openExternal?: (url: string) => void;
  /** Test/diagnostic override for the OAuth callback wait. */
  oauthTimeoutMs?: number;
}

export type { OAuthEvent, OAuthStatus } from './oauth.js';

export interface WorkspaceMcpRuntimeEvents {
  oauth_required: (event: OAuthEvent) => void;
  oauth_status: (event: OAuthEvent) => void;
}

export interface WorkspaceMcpClient {
  listTools(
    server: string,
    options?: { includeSchema?: boolean },
  ): Promise<ServerToolInfo[]>;
  callTool(
    server: string,
    toolName: string,
    options?: {
      args?: Record<string, unknown>;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<unknown>;
  close(server?: string): Promise<void>;
}

export class WorkspaceMcpRuntime extends EventEmitter {
  private runtime: A5McpRuntime | null = null;
  private ensurePromise: Promise<A5McpRuntime | null> | null = null;
  private closed = false;
  workspaceFilter: {
    allowedTools?: readonly string[];
    blockedTools?: readonly string[];
  } = {};
  private serverDefs: McpServerDefinition[] = [];
  readonly diagnostics: McpConfigDiagnostic[] = [];
  readonly lastStatus = new Map<string, OAuthEvent>();

  constructor(public readonly opts: WorkspaceMcpRuntimeOptions) {
    super();
  }

  override on<E extends keyof WorkspaceMcpRuntimeEvents>(
    event: E,
    listener: WorkspaceMcpRuntimeEvents[E],
  ): this;
  override on(
    event: string | symbol,
    listener: (...args: unknown[]) => void,
  ): this;
  override on(
    event: string | symbol,
    listener: (...args: unknown[]) => void,
  ): this {
    return super.on(event, listener);
  }

  override emit<E extends keyof WorkspaceMcpRuntimeEvents>(
    event: E,
    payload: OAuthEvent,
  ): boolean;
  override emit(event: string | symbol, ...args: unknown[]): boolean;
  override emit(event: string | symbol, ...args: unknown[]): boolean {
    return super.emit(event, ...args);
  }

  async ensure(): Promise<WorkspaceMcpClient | null> {
    if (this.closed) throw new Error('A5 workspace MCP runtime is closed');
    if (this.runtime) return this.runtime;
    if (this.ensurePromise) return this.ensurePromise;
    this.ensurePromise = this.initialize().finally(() => {
      this.ensurePromise = null;
    });
    return this.ensurePromise;
  }

  listServerNames(): string[] {
    return this.serverDefs.map((definition) => definition.name);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const pending = this.ensurePromise;
    this.ensurePromise = null;
    const runtime = this.runtime ?? (pending ? await pending.catch(() => null) : null);
    this.runtime = null;
    await runtime?.close().catch(() => undefined);
    this.removeAllListeners();
  }

  reportServerFailure(
    server: string,
    operation: 'list_tools' | 'call_tool',
    error: unknown,
  ): void {
    this.logger().error(
      `[a5:mcp] ${operation} failed for '${server}': ${errorMessage(error)}`,
      error,
    );
  }

  private async initialize(): Promise<A5McpRuntime | null> {
    const loaded = await loadMergedMcpConfig({
      workspaceRoot: this.opts.workspaceRoot,
      ...(this.opts.globalConfigPath
        ? { globalConfigPath: this.opts.globalConfigPath }
        : {}),
      logger: this.logger(),
    });
    this.serverDefs = loaded.servers;
    this.workspaceFilter = loaded.filter;
    this.diagnostics.splice(0, this.diagnostics.length, ...loaded.diagnostics);
    if (this.serverDefs.length === 0) return null;

    const runtime = new A5McpRuntime(this.serverDefs, {
      agentVersion: this.opts.agentVersion,
      logger: this.logger(),
      emitOAuth: (event) => this.recordOAuthEvent(event),
      ...(this.opts.openExternal
        ? { openExternal: this.opts.openExternal }
        : {}),
      ...(this.opts.oauthTimeoutMs
        ? { oauthTimeoutMs: this.opts.oauthTimeoutMs }
        : {}),
    });
    this.runtime = runtime;
    return runtime;
  }

  private recordOAuthEvent(event: OAuthEvent): void {
    this.lastStatus.set(event.server, event);
    const channel =
      event.status === 'opening_browser' ||
      event.status === 'awaiting_browser' ||
      event.status === 'waiting'
        ? 'oauth_required'
        : 'oauth_status';
    this.emit(channel, event);
  }

  private logger(): McpRuntimeLogger {
    return this.opts.logger ?? {
      info: (message) => console.info(message),
      warn: (message) => console.warn(message),
      error: (message, error) => console.error(message, error),
      debug: (message) => console.debug(message),
    };
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
