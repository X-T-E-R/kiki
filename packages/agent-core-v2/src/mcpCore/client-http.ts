import { AsyncLocalStorage } from 'node:async_hooks';
import { ErrorCodes, Error2 } from '#/errors';
import type { McpAffinityScope, McpServerHttpConfig } from './config-schema';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ServerCapabilities } from '@modelcontextprotocol/sdk/types.js';

import {
  buildRequestOptions,
  KIMI_MCP_CLIENT_NAME,
  KIMI_MCP_CLIENT_VERSION,
  MCP_LIVENESS_PROBE_TIMEOUT_MS,
  McpToolsListChanged,
  listAllMcpTools,
  toMcpToolResult,
  type UnexpectedCloseListener,
  type UnexpectedCloseReason,
} from './client-shared';
import { buildMcpRemoteHeaders } from './client-remote';
import { createMcpOAuthFetch } from './oauth/provider';
import { resolveMcpFilesUrl } from './openai-file-params';
import type {
  MCPClient,
  MCPFileUploadCallContext,
  MCPFileUploadContext,
  MCPToolCallContext,
  MCPToolDefinition,
  MCPToolResult,
} from './types';

export const MCP_AFFINITY_ID_HEADER = 'X-Mcp-Affinity-Id';

const NON_AFFINITY_JSONRPC_METHODS = new Set([
  'initialize',
  'tools/list',
  'resources/list',
  'resources/templates/list',
  'prompts/list',
  'ping',
]);

export interface HttpMcpClientOptions {
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly startupTimeoutMs?: number;
  readonly toolCallTimeoutMs?: number;
  readonly envLookup?: (name: string) => string | undefined;
  readonly fetch?: typeof fetch;
  readonly oauthProvider?: OAuthClientProvider;
}

export class HttpMcpClient implements MCPClient {
  private readonly toolsListChanged: McpToolsListChanged;
  private readonly client: Client;
  private readonly transport: StreamableHTTPClientTransport;
  private readonly endpointOrigin: string;
  private readonly endpointPathname: string;
  private readonly filesUrl?: string;
  private readonly affinityScope?: McpAffinityScope;
  private readonly affinityStore = new AsyncLocalStorage<{ readonly affinityId: string } | undefined>();
  private readonly staticHeaders?: Readonly<Record<string, string>>;
  private readonly oauthProvider?: OAuthClientProvider;
  private readonly fetchFn?: typeof fetch;
  private readonly startupTimeoutMs?: number;
  private readonly toolCallTimeoutMs?: number;
  private started = false;
  private closed = false;
  private ready = false;
  private hooksInstalled = false;
  private unexpectedCloseListener: UnexpectedCloseListener | undefined;
  private lastTransportError: Error | undefined;
  private pendingUnexpectedClose: UnexpectedCloseReason | undefined;
  private unexpectedCloseFired = false;

  constructor(config: McpServerHttpConfig, options: HttpMcpClientOptions = {}) {
    const envLookup = options.envLookup ?? ((name) => process.env[name]);
    const headers = buildMcpHttpHeaders(config, envLookup);
    const oauthFetch = createMcpOAuthFetch(options.oauthProvider, options.fetch);
    const endpointUrl = new URL(config.url);

    this.endpointOrigin = endpointUrl.origin;
    this.endpointPathname = endpointUrl.pathname;
    this.filesUrl = resolveMcpFilesUrl(config);
    this.affinityScope = config.affinityScope;
    this.staticHeaders = headers;
    this.oauthProvider = options.oauthProvider;
    this.fetchFn = oauthFetch;
    const transportFetch = this.createAffinityTransportFetch(oauthFetch);
    this.transport = new StreamableHTTPClientTransport(endpointUrl, {
      requestInit: headers !== undefined ? { headers } : undefined,
      fetch: transportFetch,
      authProvider: options.oauthProvider,
    });
    this.client = new Client({
      name: options.clientName ?? KIMI_MCP_CLIENT_NAME,
      version: options.clientVersion ?? KIMI_MCP_CLIENT_VERSION,
    });
    this.toolsListChanged = new McpToolsListChanged(this.client);
    this.startupTimeoutMs = options.startupTimeoutMs;
    this.toolCallTimeoutMs = options.toolCallTimeoutMs;
  }

  async connect(): Promise<void> {
    if (this.closed) {
      throw new Error2(ErrorCodes.MCP_STARTUP_FAILED, 'MCP HTTP client is closed');
    }
    if (this.started) return;
    this.started = true;
    this.installTransportHooks();
    try {
      await this.client.connect(
        this.transport,
        buildRequestOptions(this.startupTimeoutMs, undefined),
      );
    } catch (error) {
      await this.closeStartedClient();
      throw error;
    }
    if (this.closed) {
      await this.closeStartedClient();
      throw new Error2(ErrorCodes.MCP_STARTUP_FAILED, 'MCP HTTP client was closed during startup');
    }
    this.ready = true;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.toolsListChanged.close();
    await this.closeStartedClient();
  }

  onUnexpectedClose(listener: UnexpectedCloseListener): void {
    this.unexpectedCloseListener = listener;
    const pending = this.pendingUnexpectedClose;
    if (pending !== undefined) {
      this.pendingUnexpectedClose = undefined;
      listener(pending);
    }
  }

  async listTools(): Promise<MCPToolDefinition[]> {
    return this.affinityStore.run(undefined, () =>
      listAllMcpTools(this.client, this.startupTimeoutMs),
    );
  }

  onToolsListChanged(listener: () => void): () => void {
    return this.toolsListChanged.subscribe(listener);
  }

  getServerCapabilities(): ServerCapabilities | undefined {
    return this.client.getServerCapabilities();
  }

  getAffinityScope(): McpAffinityScope | undefined {
    return this.affinityScope;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    context?: MCPToolCallContext,
  ): Promise<MCPToolResult> {
    const requestOptions = buildRequestOptions(this.toolCallTimeoutMs, signal);
    const params =
      context?.meta === undefined
        ? { name, arguments: args }
        : { name, arguments: args, _meta: context.meta };
    const affinityId =
      this.affinityScope !== undefined &&
      context?.affinityId !== undefined &&
      context.affinityId.trim().length > 0
        ? context.affinityId.trim()
        : undefined;
    const invoke = () => this.client.callTool(params, undefined, requestOptions);
    const result =
      affinityId !== undefined
        ? await this.affinityStore.run({ affinityId }, invoke)
        : await invoke();
    return toMcpToolResult(result);
  }

  async ping(signal?: AbortSignal): Promise<void> {
    await this.affinityStore.run(undefined, () =>
      this.client.ping(buildRequestOptions(MCP_LIVENESS_PROBE_TIMEOUT_MS, signal)),
    );
  }

  async getFileUploadContext(
    callContext?: MCPFileUploadCallContext,
  ): Promise<MCPFileUploadContext | undefined> {
    if (this.filesUrl === undefined) return undefined;
    const headers: Record<string, string> = { ...this.staticHeaders };
    const hasAuthorization = Object.keys(headers).some(
      (key) => key.toLowerCase() === 'authorization',
    );
    if (!hasAuthorization && this.oauthProvider !== undefined) {
      const tokens = await this.oauthProvider.tokens();
      if (tokens?.access_token !== undefined && tokens.access_token.length > 0) {
        headers['Authorization'] = `Bearer ${tokens.access_token}`;
      }
    }
    const affinityId =
      this.affinityScope !== undefined &&
      callContext?.affinityId !== undefined &&
      callContext.affinityId.trim().length > 0
        ? callContext.affinityId.trim()
        : undefined;
    if (affinityId !== undefined) {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === MCP_AFFINITY_ID_HEADER.toLowerCase()) {
          delete headers[key];
        }
      }
      headers[MCP_AFFINITY_ID_HEADER] = affinityId;
    }
    return {
      filesUrl: this.filesUrl,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      sessionId: this.transport.sessionId,
      fetch: this.fetchFn,
    };
  }

  private createAffinityTransportFetch(baseFetch: typeof fetch | undefined): typeof fetch | undefined {
    if (this.affinityScope === undefined) return baseFetch;
    const underlying = baseFetch ?? fetch;
    return (input, init) => {
      const affinityId = this.affinityStore.getStore()?.affinityId;
      if (affinityId === undefined || affinityId.length === 0) {
        return underlying(input, init);
      }
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      if (method !== 'POST') {
        return underlying(input, init);
      }
      if (!isAffinityEligibleJsonRpcBody(init?.body)) {
        return underlying(input, init);
      }
      const target = parseFetchUrl(input);
      if (
        target === undefined ||
        target.origin !== this.endpointOrigin ||
        target.pathname !== this.endpointPathname
      ) {
        return underlying(input, init);
      }
      const nextHeaders = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      nextHeaders.set(MCP_AFFINITY_ID_HEADER, affinityId);
      return underlying(input, { ...init, headers: nextHeaders });
    };
  }

  private async closeStartedClient(): Promise<void> {
    this.toolsListChanged.close();
    if (!this.started) return;
    this.started = false;
    await this.client.close();
  }

  private installTransportHooks(): void {
    if (this.hooksInstalled) return;
    this.hooksInstalled = true;
    this.client.onclose = () => {
      this.toolsListChanged.close();
      if (this.closed) return;
      if (!this.ready) return;
      this.fireUnexpectedClose({ error: this.lastTransportError });
    };
    this.client.onerror = (error) => {
      this.lastTransportError = error;
      const terminal = isTerminalTransportError(error);
      if (terminal) this.toolsListChanged.close();
      if (this.closed) return;
      if (!this.ready) return;
      if (terminal) this.fireUnexpectedClose({ error });
    };
  }

  private fireUnexpectedClose(reason: UnexpectedCloseReason): void {
    if (this.unexpectedCloseFired) return;
    this.unexpectedCloseFired = true;
    const listener = this.unexpectedCloseListener;
    if (listener !== undefined) {
      listener(reason);
    } else {
      this.pendingUnexpectedClose = reason;
    }
  }
}

export function isTerminalTransportError(error: Error): boolean {
  if (error.name === 'UnauthorizedError') return true;
  if (/Maximum reconnection attempts/i.test(error.message)) return true;
  return false;
}

export function buildMcpHttpHeaders(
  config: McpServerHttpConfig,
  envLookup: (name: string) => string | undefined,
): Record<string, string> | undefined {
  const raw = buildMcpRemoteHeaders(config, envLookup);
  if (raw === undefined) return undefined;
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key.toLowerCase() === MCP_AFFINITY_ID_HEADER.toLowerCase()) continue;
    filtered[key] = value;
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

function isAffinityEligibleJsonRpcBody(body: RequestInit['body']): boolean {
  if (typeof body !== 'string') return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  if (messages.length === 0) return false;
  for (const msg of messages) {
    if (typeof msg !== 'object' || msg === null) return false;
    const method = (msg as { readonly method?: unknown }).method;
    if (typeof method !== 'string') return false;
    if (method.startsWith('notifications/') || NON_AFFINITY_JSONRPC_METHODS.has(method)) {
      return false;
    }
  }
  return true;
}

function parseFetchUrl(input: Parameters<typeof fetch>[0]): URL | undefined {
  if (input instanceof URL) return input;
  const raw = typeof input === 'string' ? input : input.url;
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}
