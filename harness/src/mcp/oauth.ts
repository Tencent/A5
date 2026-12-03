import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import type {
  OAuthClientProvider,
} from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthDiscoveryState,
} from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { atomicWriteJson } from '../shared/atomic-write.js';
import { xdgConfigA5 } from '../core/daemon/xdg.js';
import type {
  McpRuntimeLogger,
  McpServerDefinition,
} from './config.js';

export type OAuthStatus =
  | 'opening_browser'
  | 'awaiting_browser'
  | 'waiting'
  | 'code_received'
  | 'connected'
  | 'failed';

// Browser-facing callback pages. These are rendered in the user's browser and
// never reach a model, so they stay here rather than in `prompts.ts`.
const HTML_CONTENT_TYPE = 'text/html; charset=utf-8';
const CALLBACK_SUCCESS_HTML =
  '<html><body><h1>Authorization successful</h1><p>You can return to A5.</p></body></html>';
const CALLBACK_FAILED_HTML =
  '<html><body><h1>Authorization failed</h1><p>Return to A5 and retry.</p></body></html>';
const CALLBACK_INACTIVE_HTML =
  '<html><body><h1>Authorization failed</h1><p>No authorization request is active.</p></body></html>';

export interface OAuthEvent {
  server: string;
  status: OAuthStatus;
  url?: string;
  message?: string;
}

export interface OAuthSession {
  provider: OAuthClientProvider;
  waitForAuthorizationCode(): Promise<string>;
  authorizationStarted(): boolean;
  close(): Promise<void>;
}

interface PersistedOAuthState {
  version: 1;
  tokens?: OAuthTokens;
  client_information?: OAuthClientInformationMixed;
  code_verifier?: string;
  state?: string;
  discovery_state?: OAuthDiscoveryState;
}

export async function createOAuthSession(options: {
  definition: McpServerDefinition;
  logger: McpRuntimeLogger;
  emit: (event: OAuthEvent) => void;
  openExternal?: (url: string) => void;
  /** Invocation-owned setup only; shared OAuth sessions have no run signal. */
  signal?: AbortSignal;
}): Promise<OAuthSession> {
  const persistence = new OAuthPersistence(options.definition);
  await persistence.migrateLegacy();
  const redirect = parseRedirectUrl(options.definition.oauthRedirectUrl);
  const callbackServer = http.createServer();
  const port = await listen(callbackServer, redirect.port, redirect.host);
  const redirectUrl = new URL(redirect.url);
  redirectUrl.port = String(port);
  if (!options.definition.oauthClientId) {
    await persistence.clearClientIfRedirectChanged(redirectUrl);
  }
  const provider = new A5OAuthProvider({
    definition: options.definition,
    logger: options.logger,
    persistence,
    redirectUrl,
    callbackServer,
    emit: options.emit,
    signal: options.signal,
    openExternal:
      options.openExternal ??
      ((url) => openExternal(url, options.logger)),
  });
  provider.attachCallback();
  return {
    provider,
    waitForAuthorizationCode: () => provider.waitForAuthorizationCode(),
    authorizationStarted: () => provider.authorizationStarted,
    close: () => provider.close(),
  };
}

class A5OAuthProvider implements OAuthClientProvider {
  private readonly metadata: OAuthClientMetadata;
  private authorization:
    | {
        promise: Promise<string>;
        resolve(code: string): void;
        reject(error: unknown): void;
      }
    | undefined;
  private authorizationState: string | undefined;
  authorizationStarted = false;

  constructor(
    private readonly options: {
      definition: McpServerDefinition;
      logger: McpRuntimeLogger;
      persistence: OAuthPersistence;
      redirectUrl: URL;
      callbackServer: http.Server;
      emit: (event: OAuthEvent) => void;
      openExternal: (url: string) => void;
      signal?: AbortSignal;
    },
  ) {
    this.metadata = {
      client_name:
        options.definition.clientName ?? `A5 (${options.definition.name})`,
      redirect_uris: [options.redirectUrl.toString()],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...(options.definition.oauthScope
        ? { scope: options.definition.oauthScope }
        : {}),
    };
  }

  get redirectUrl(): URL {
    return this.options.redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return this.metadata;
  }

  async state(): Promise<string> {
    this.options.signal?.throwIfAborted();
    if (this.authorizationState) return this.authorizationState;
    const value = randomUUID();
    this.authorizationState = value;
    await this.options.persistence.patch({ state: value }, this.options.signal);
    return value;
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    const definition = this.options.definition;
    if (definition.oauthClientId) {
      const secret = definition.oauthClientSecretEnv
        ? process.env[definition.oauthClientSecretEnv]
        : definition.oauthClientSecret;
      if (definition.oauthClientSecretEnv && !secret) {
        throw new Error(
          `Environment variable '${definition.oauthClientSecretEnv}' is required for MCP OAuth client secret`,
        );
      }
      return {
        client_id: definition.oauthClientId,
        ...(secret ? { client_secret: secret } : {}),
        redirect_uris: [this.redirectUrl.toString()],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        ...(definition.oauthTokenEndpointAuthMethod
          ? {
              token_endpoint_auth_method:
                definition.oauthTokenEndpointAuthMethod,
            }
          : {}),
      };
    }
    return (await this.options.persistence.read()).client_information;
  }

  async saveClientInformation(
    clientInformation: OAuthClientInformationMixed,
  ): Promise<void> {
    await this.options.persistence.patch({
      client_information: clientInformation,
    }, this.options.signal);
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    return (await this.options.persistence.read()).tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.options.persistence.patch({ tokens }, this.options.signal);
    await this.options.persistence.clearAuthorizationFlow();
    this.options.signal?.throwIfAborted();
    this.options.emit({
      server: this.options.definition.name,
      status: 'connected',
    });
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    this.options.signal?.throwIfAborted();
    const url = authorizationUrl.toString();
    this.authorizationStarted = true;
    this.ensureAuthorization();
    this.options.emit({
      server: this.options.definition.name,
      status: 'opening_browser',
      url,
    });
    this.options.signal?.throwIfAborted();
    try {
      this.options.openExternal(url);
    } catch (error) {
      this.options.logger.warn(
        `[a5:mcp] could not open OAuth URL for '${this.options.definition.name}': ${errorMessage(error)}`,
      );
    }
    this.options.signal?.throwIfAborted();
    this.options.emit({
      server: this.options.definition.name,
      status: 'awaiting_browser',
      url,
    });
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await this.options.persistence.patch({ code_verifier: codeVerifier }, this.options.signal);
  }

  async codeVerifier(): Promise<string> {
    const value = (await this.options.persistence.read()).code_verifier;
    if (!value) {
      throw new Error(
        `Missing PKCE code verifier for ${this.options.definition.name}`,
      );
    }
    return value;
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    await this.options.persistence.patch({ discovery_state: state }, this.options.signal);
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    return (await this.options.persistence.read()).discovery_state;
  }

  async invalidateCredentials(
    scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery',
  ): Promise<void> {
    await this.options.persistence.clear(scope, this.options.signal);
  }

  attachCallback(): void {
    this.options.callbackServer.on('request', (request, response) => {
      // This is a source-style callback boundary. Nothing above
      // it can catch a rejection, so a failed response write or a failed
      // credential persist must be logged here instead of escalating into a
      // daemon-level `unhandledRejection`.
      void this.handleCallback(request, response).catch((error: unknown) => {
        this.options.logger.error(
          `[a5:mcp] OAuth callback failed for '${this.options.definition.name}': ${errorMessage(error)}`,
          error,
        );
      });
    });
  }

  waitForAuthorizationCode(): Promise<string> {
    return this.ensureAuthorization().promise;
  }

  async close(): Promise<void> {
    this.authorization?.reject(
      new Error('MCP OAuth session closed before authorization completed'),
    );
    await this.resetAuthorization({ clearVerifier: true });
    if (!this.options.callbackServer.listening) return;
    await new Promise<void>((resolve) => {
      this.options.callbackServer.close(() => resolve());
    });
  }

  private ensureAuthorization(): NonNullable<A5OAuthProvider['authorization']> {
    if (this.authorization) return this.authorization;
    let resolve!: (code: string) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<string>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    void promise.catch(() => undefined);
    this.authorization = { promise, resolve, reject };
    return this.authorization;
  }

  private async handleCallback(
    request: http.IncomingMessage,
    response: http.ServerResponse,
  ): Promise<void> {
    try {
      const callback = new URL(request.url ?? '', this.redirectUrl);
      if (callback.pathname !== this.redirectUrl.pathname) {
        this.respond(response, 404, 'text/plain', 'Not found');
        return;
      }
      if (!this.authorizationStarted || !this.authorization) {
        this.respond(response, 400, HTML_CONTENT_TYPE, CALLBACK_INACTIVE_HTML);
        return;
      }
      const expectedState = this.authorizationState;
      const receivedState = callback.searchParams.get('state');
      if (!expectedState || receivedState !== expectedState) {
        throw new Error('Invalid OAuth state');
      }
      const remoteError = callback.searchParams.get('error');
      if (remoteError) {
        throw new Error(`OAuth error: ${remoteError}`);
      }
      const code = callback.searchParams.get('code');
      if (!code) throw new Error('Missing authorization code');
      this.respond(response, 200, HTML_CONTENT_TYPE, CALLBACK_SUCCESS_HTML);
      this.options.emit({
        server: this.options.definition.name,
        status: 'code_received',
      });
      // The code is handed over before persistence is cleaned up: a failed
      // cleanup must not turn a completed authorization into a failure.
      this.authorization.resolve(code);
      await this.resetAuthorization({ clearVerifier: false });
    } catch (error) {
      this.respond(response, 400, HTML_CONTENT_TYPE, CALLBACK_FAILED_HTML);
      this.options.emit({
        server: this.options.definition.name,
        status: 'failed',
        message: errorMessage(error),
      });
      this.options.logger.error(
        `[a5:mcp] OAuth callback for '${this.options.definition.name}' was rejected: ${errorMessage(error)}`,
        error,
      );
      this.authorization?.reject(error);
      await this.resetAuthorization({ clearVerifier: true });
    }
  }

  /**
   * Write a callback response without letting a dead/duplicated socket escape
   * as a rejection. `writeHead` after `end()` throws `ERR_HTTP_HEADERS_SENT`,
   * and a browser that navigated away leaves nothing to write to — neither is
   * a reason to fail the authorization flow.
 */
  private respond(
    response: http.ServerResponse,
    status: number,
    contentType: string,
    body: string,
  ): void {
    if (response.headersSent || response.writableEnded) return;
    try {
      response.writeHead(status, { 'content-type': contentType });
      response.end(body);
    } catch (error) {
      this.options.logger.warn(
        `[a5:mcp] could not write OAuth callback response for '${this.options.definition.name}': ${errorMessage(error)}`,
      );
    }
  }

  /**
   * Clearing the in-memory flow is what actually closes the replay window, so
   * it happens before the persisted copy is touched. A failed persist is logged
   * rather than propagated: the caller may already have resolved a valid code,
   * and the next `state()` overwrites the stale value anyway.
 */
  private async resetAuthorization(options: {
    clearVerifier: boolean;
  }): Promise<void> {
    this.authorization = undefined;
    this.authorizationStarted = false;
    this.authorizationState = undefined;
    try {
      await this.options.persistence.clearAuthorizationFlow(
        options.clearVerifier,
      );
    } catch (error) {
      this.options.logger.error(
        `[a5:mcp] could not clear the OAuth authorization flow for '${this.options.definition.name}': ${errorMessage(error)}`,
        error,
      );
    }
  }
}

class OAuthPersistence {
  private readonly file: string;
  private readonly definition: McpServerDefinition;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(definition: McpServerDefinition) {
    this.definition = definition;
    // Active OAuth state always lives in A5's own directory at
    // 0600. `tokenCacheDir` is a one-time legacy migration *source* only (see
    // `readLegacyDirectory`) and must never become the write target, or new
    // tokens/client registrations/PKCE verifiers would land outside A5 under a
    // path the user configured for mcporter.
    const descriptor =
      definition.command.kind === 'http'
        ? definition.command.url.toString()
        : `${definition.command.command}\0${definition.command.args.join('\0')}`;
    const hash = createHash('sha256')
      .update(`${definition.name}\0${descriptor}`)
      .digest('hex')
      .slice(0, 16);
    this.file = path.join(
      xdgConfigA5(),
      'mcp',
      'oauth',
      `${sanitizeFileName(definition.name)}-${hash}.json`,
    );
  }

  async migrateLegacy(): Promise<void> {
    try {
      await fs.access(this.file);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const migrated =
      (await this.readLegacyDirectory()) ??
      (await this.readLegacyVault());
    if (migrated) await this.write(migrated);
  }

  async read(): Promise<PersistedOAuthState> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, 'utf8')) as unknown;
      if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        (parsed as { version?: unknown }).version === 1
      ) {
        return parsed as PersistedOAuthState;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return { version: 1 };
  }

  async patch(patch: Partial<PersistedOAuthState>, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.serializeWrite(async () => {
      signal?.throwIfAborted();
      const current = await this.read();
      await this.write({ ...current, ...patch, version: 1 }, signal);
    });
  }

  async clear(
    scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery',
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (scope === 'all') {
      await this.serializeWrite(() => {
        signal?.throwIfAborted();
        return fs.rm(this.file, { force: true });
      });
      return;
    }
    await this.serializeWrite(async () => {
      signal?.throwIfAborted();
      const current = await this.read();
      if (scope === 'client') delete current.client_information;
      if (scope === 'tokens') delete current.tokens;
      if (scope === 'verifier') delete current.code_verifier;
      if (scope === 'discovery') delete current.discovery_state;
      await this.write(current, signal);
    });
  }

  async clearClientIfRedirectChanged(redirectUrl: URL): Promise<void> {
    await this.serializeWrite(async () => {
      const current = await this.read();
      const redirectUris = current.client_information &&
        'redirect_uris' in current.client_information
        ? current.client_information.redirect_uris
        : undefined;
      const cachedRedirect = Array.isArray(redirectUris)
        ? redirectUris[0]
        : undefined;
      if (
        typeof cachedRedirect !== 'string' ||
        cachedRedirect === redirectUrl.toString()
      ) {
        return;
      }
      delete current.client_information;
      await this.write(current);
    });
  }

  async clearAuthorizationFlow(clearVerifier = false): Promise<void> {
    await this.serializeWrite(async () => {
      const current = await this.read();
      delete current.state;
      if (clearVerifier) delete current.code_verifier;
      await this.write(current);
    });
  }

  private async write(state: PersistedOAuthState, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const directory = path.dirname(this.file);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.chmod(directory, 0o700);
    await atomicWriteJson(this.file, state, { mode: 0o600, signal });
  }

  private serializeWrite(write: () => Promise<void>): Promise<void> {
    const pending = this.writeQueue.then(write, write);
    this.writeQueue = pending.catch(() => undefined);
    return pending;
  }

  private async readLegacyDirectory(): Promise<PersistedOAuthState | null> {
    const directory =
      this.definition.tokenCacheDir ??
      path.join(os.homedir(), '.mcporter', this.definition.name);
    const [tokens, clientInformation, codeVerifier, state] = await Promise.all([
      readJsonIfExists<OAuthTokens>(path.join(directory, 'tokens.json')),
      readJsonIfExists<OAuthClientInformationMixed>(
        path.join(directory, 'client.json'),
      ),
      readTextIfExists(path.join(directory, 'code_verifier.txt')),
      readLegacyState(path.join(directory, 'state.txt')),
    ]);
    if (!tokens && !clientInformation && !codeVerifier && !state) return null;
    return {
      version: 1,
      ...(tokens ? { tokens } : {}),
      ...(clientInformation ? { client_information: clientInformation } : {}),
      ...(codeVerifier ? { code_verifier: codeVerifier } : {}),
      ...(state ? { state } : {}),
    };
  }

  private async readLegacyVault(): Promise<PersistedOAuthState | null> {
    const dataHome =
      process.env['XDG_DATA_HOME'] ??
      path.join(os.homedir(), '.local', 'share');
    const candidates = [
      path.join(dataHome, 'mcporter', 'credentials.json'),
      path.join(os.homedir(), '.mcporter', 'credentials.json'),
    ];
    const key = legacyVaultKey(this.definition);
    for (const candidate of candidates) {
      const vault = await readJsonIfExists<{
        version?: unknown;
        entries?: Record<string, {
          tokens?: OAuthTokens;
          clientInfo?: OAuthClientInformationMixed;
          codeVerifier?: string;
          state?: string;
        }>;
      }>(candidate);
      const entry = vault?.version === 1 ? vault.entries?.[key] : undefined;
      if (!entry) continue;
      return {
        version: 1,
        ...(entry.tokens ? { tokens: entry.tokens } : {}),
        ...(entry.clientInfo
          ? { client_information: entry.clientInfo }
          : {}),
        ...(entry.codeVerifier
          ? { code_verifier: entry.codeVerifier }
          : {}),
        ...(entry.state ? { state: entry.state } : {}),
      };
    }
    return null;
  }
}

function parseRedirectUrl(raw: string | undefined): {
  url: URL;
  port: number;
  host: string;
} {
  const url = new URL(raw ?? 'http://127.0.0.1:0/callback');
  if (
    url.protocol !== 'http:' ||
    (url.hostname !== '127.0.0.1' &&
      url.hostname !== 'localhost' &&
      url.hostname !== '::1' &&
      url.hostname !== '[::1]')
  ) {
    throw new Error(
      'MCP OAuth redirect URL must use HTTP on localhost/127.0.0.1/::1',
    );
  }
  const port = url.port ? Number(url.port) : 0;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error('MCP OAuth redirect URL has an invalid port');
  }
  const host =
    url.hostname === '[::1]' ? '::1' : url.hostname;
  return { url, port, host };
}

async function listen(
  server: http.Server,
  port: number,
  host: string,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('MCP OAuth callback server has no TCP address'));
        return;
      }
      resolve(address.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function openExternal(url: string, logger?: McpRuntimeLogger): void {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Refusing to open non-HTTP MCP OAuth URL: ${parsed.protocol}`);
  }
  const stdio = 'ignore';
  let child;
  if (process.platform === 'darwin') {
    child = spawn('open', [parsed.toString()], { stdio, detached: true });
  } else if (process.platform === 'win32') {
    child = spawn(
      'rundll32.exe',
      ['url.dll,FileProtocolHandler', parsed.toString()],
      {
      stdio,
      detached: true,
      },
    );
  } else {
    child = spawn('xdg-open', [parsed.toString()], { stdio, detached: true });
  }
  child.on('error', (error) => {
    logger?.warn(`[a5:mcp] could not open OAuth URL: ${errorMessage(error)}`);
  });
  child.unref();
}

function sanitizeFileName(value: string): string {
  return value.replaceAll(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'server';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function legacyVaultKey(definition: McpServerDefinition): string {
  const descriptor = {
    name: definition.name,
    url:
      definition.command.kind === 'http'
        ? definition.command.url.toString()
        : null,
    command:
      definition.command.kind === 'stdio'
        ? {
            command: definition.command.command,
            args: definition.command.args,
          }
        : null,
  };
  const hash = createHash('sha256')
    .update(JSON.stringify(descriptor))
    .digest('hex')
    .slice(0, 16);
  return `${definition.name}|${hash}`;
}

async function readJsonIfExists<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function readTextIfExists(file: string): Promise<string | undefined> {
  try {
    const value = (await fs.readFile(file, 'utf8')).trim();
    return value || undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function readLegacyState(file: string): Promise<string | undefined> {
  const parsed = await readJsonIfExists<unknown>(file).catch(() => undefined);
  if (typeof parsed === 'string' && parsed) return parsed;
  return readTextIfExists(file);
}
