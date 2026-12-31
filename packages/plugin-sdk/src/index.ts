import type { Buffer } from 'node:buffer';
import type { HarnessAccountSourceDefinition, HarnessAccountAdapter } from './harness-account.js';
import type { HarnessQuotaSourceDefinition, HarnessQuotaAdapter, PluginHarnessQuotaApi } from './harness-quota.js';
import type { PluginImAdapterDefinition, PluginImAdapter } from './im.js';
import type { LlmProviderContributionDefinition, LlmProviderAdapter, NativeLlmProviderDefinition, NativeLlmProviderAdapter } from './llm-provider.js';
import type { MediaProviderDefinition, MediaProviderAdapter, PluginMediaApi } from './media.js';
import type { AsrProviderDefinition, AsrProviderAdapter } from './asr.js';
import type { PluginMessagesApi } from './messages.js';
import type { PluginModelsApi, PluginCredentialsApi, PluginPanelContext } from './models.js';
import type { ProviderQuotaSourceDefinition, ProviderQuotaAdapter } from './provider-quota.js';
import type { SessionSourceDefinition, ImportProbe, ImportParsePage, ImportDiscoveryPage } from './session-import.js';
import type { PluginControlBinding, PluginInvocation } from './invocation.js';
export * from './models.js';
export * from './invocation.js';

export type * from './cordis.js';
export * from './harness-account.js';
export * from './harness-quota.js';
export * from './im.js';
export * from './llm-provider.js';
export * from './media.js';
export * from './asr.js';
export * from './messages.js';
export * from './provider-quota.js';
export * from './session-import.js';

export interface SessionSourceContext {
  readonly signal: AbortSignal;
  readonly settings: Readonly<Record<string, unknown>>;
}
export interface SessionSourceAdapter {
  discover(input: { home: string; cursor?: string }, context: SessionSourceContext): Promise<ImportDiscoveryPage>;
  probe(input: { home: string; externalId: string; mode?: 'native-session' }, context: SessionSourceContext): Promise<ImportProbe>;
  parse(input: { home: string; externalId: string; revision: string; cursor?: string; mode?: 'native-session' }, context: SessionSourceContext): Promise<ImportParsePage>;
}

export const RPC_PROTOCOL_VERSION = 1 as const;

export interface ToolAccess {
  readonly kind: 'all' | 'file';
  readonly operation?: 'read' | 'write' | 'readwrite' | 'search';
  readonly path?: string;
  readonly recursive?: boolean;
}

export interface PluginToolDefinition {
  readonly schemaVersion: 1;
  readonly name: string;
  readonly description: string;
  readonly parameters?: Record<string, unknown>;
  readonly accesses?: readonly ToolAccess[];
  /** Treat broad access as read-only for scheduling; permissions and declared file conflicts remain unchanged. */
  readonly concurrencySafe?: boolean;
  readonly display?: Record<string, unknown>;
  readonly approvalRule?: string;
  readonly disclosure?: 'inline' | 'deferred';
  readonly mediaInputs?: boolean;
}

export type PluginContentPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image_url'; readonly imageUrl: { readonly url: string } };

export interface PluginExecutionContext extends PluginInvocation {
  readonly origin: 'tool';
  readonly agentId?: string;
  bindControl(binding: PluginControlBinding): Promise<void>;
  readonly signal: AbortSignal;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly workspaceRoot?: string;
  /** Host-bound IM chat; absent without a unique active binding. Chat-scoped tools must not treat absence as unrestricted access. */
  readonly chatId?: string;
  /** Kiki data home supplied by hosts supporting plugin protocol 0.4.1 or later. */
  readonly kikiHome?: string;
  readonly approvedPaths: readonly string[];
  readonly imageIn: boolean;
  readonly media: PluginMediaApi;
  readonly messages: PluginMessagesApi;
  /** Available on Kiki plugin engine 0.4.3 and later. */
  readonly models: PluginModelsApi;
  /** Cached harness quota. Available on hosts that publish executor quota sources. Does not poll. */
  readonly harnessQuota?: PluginHarnessQuotaApi;
  readonly credentials: PluginCredentialsApi;
  progress(update: { kind: 'progress' | 'status' | 'stdout' | 'stderr'; text?: string; percent?: number }): void;
}

export interface PluginTool {
  readonly definition: PluginToolDefinition;
  readonly execute: (args: unknown, context: PluginExecutionContext) => Promise<{ output: string | readonly PluginContentPart[]; isError?: boolean }>;
}

export interface PluginPanelStreamSession {
  readonly signal: AbortSignal;
  sendBinary(chunk: Uint8Array | ArrayBuffer): boolean;
  sendText(value: string | Record<string, unknown>): boolean;
  close(reason?: string): void;
  onBinary(listener: (chunk: Buffer) => void): () => void;
  onText(listener: (text: string) => void): () => void;
  onClose(listener: (reason?: string) => void): () => void;
  bufferedAmount(): number;
}

export interface PluginPanelStreamContext extends PluginPanelContext {
  readonly panelId: string;
}

export interface PluginPanelStreamOpened {
  readonly result: unknown;
  readonly onBinary?: (chunk: Buffer) => void;
  readonly onText?: (text: string) => void;
  readonly onClose?: (reason?: string) => void;
}

export type PluginPanelStreamHandler = (stream: string, args: unknown, session: PluginPanelStreamSession, context: PluginPanelStreamContext) => unknown;

export interface PluginRegistrationHandle {
  invalidate(): void;
}

export interface PluginRegistrationApi {
  registerPanelStream?(handler: PluginPanelStreamHandler): void;
  registerTool(definition: PluginToolDefinition, execute: PluginTool['execute']): void;
  registerSessionSource(definition: SessionSourceDefinition, adapter: SessionSourceAdapter): void;
  registerMediaProvider(definition: MediaProviderDefinition, adapter: MediaProviderAdapter): void;
  registerAsrProvider(definition: AsrProviderDefinition | string, adapter: AsrProviderAdapter): void;
  registerHarnessAccountSource(definition: HarnessAccountSourceDefinition, adapter: HarnessAccountAdapter): void;
  registerHarnessQuotaSource(definition: HarnessQuotaSourceDefinition, adapter: HarnessQuotaAdapter): void;
  registerImAdapter(definition: PluginImAdapterDefinition, adapter: PluginImAdapter): void;
  registerLlmProvider(definition: Extract<LlmProviderContributionDefinition, { schemaVersion: 1 }>, adapter: LlmProviderAdapter): PluginRegistrationHandle;
  registerLlmProvider(definition: NativeLlmProviderDefinition, adapter: NativeLlmProviderAdapter): PluginRegistrationHandle;
  registerProviderQuotaSource(definition: ProviderQuotaSourceDefinition, adapter: ProviderQuotaAdapter): PluginRegistrationHandle;
}

export type PluginEntryApi = PluginRegistrationApi;

export function definePlugin(tools: readonly PluginTool[]) {
  return {
    tools,
    register(api: PluginEntryApi): void {
      for (const tool of tools) api.registerTool(tool.definition, tool.execute);
    },
  };
}

/** Outbound-only bridge to a channel the user already configured. Old hosts omit it. */
export interface PluginImCapabilities {
  readonly outbound: boolean;
  /** This host has no inbound IM contract. */
  readonly inbound: false;
}

/** A sendable notification route. No credentials, endpoints, or message text. */
export interface PluginImRoute {
  readonly channelId: string;
  readonly providerId: string;
  readonly label?: string;
  readonly routeRevision: string;
}

export type PluginImSendStatus =
  | 'queued'
  | 'accepted'
  | 'failed'
  | 'unknown'
  | 'suppressed'
  | 'cancelled';

export type PluginImErrorKind =
  | 'auth'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'transient'
  | 'too_long'
  | 'bad_format'
  | 'dependency_missing'
  | 'configuration'
  | 'protocol'
  | 'unknown';

/** UTF-8 byte budget for one digest. Not a per-provider chat limit, and not `string.length`. */
export const PLUGIN_IM_DIGEST_MAX_UTF8_BYTES = 16 * 1024;

export interface PluginImSendRequest {
  readonly channelId: string;
  readonly routeRevision: string;
  readonly idempotencyKey: string;
  readonly accountRef: string;
  readonly text: string;
}

export interface PluginImSendReceipt {
  readonly status: PluginImSendStatus;
  readonly retryable: boolean;
  readonly diagnosticCode?: string;
  readonly errorKind?: PluginImErrorKind;
}

export interface PluginImBridge {
  capabilities(signal: AbortSignal): Promise<PluginImCapabilities>;
  listRoutes(signal: AbortSignal): Promise<readonly PluginImRoute[]>;
  send(request: PluginImSendRequest, signal: AbortSignal): Promise<PluginImSendReceipt>;
}

/** Settings and owned lifetime supplied only to an explicitly App-activated plugin. */
export interface PluginAppContext {
  readonly settings: Readonly<Record<string, unknown>>;
  readonly userHome: string;
  readonly dataDir: string;
  readonly signal: AbortSignal;
  updateSettings(values: Record<string, string | number | boolean | null>): Promise<unknown>;
  onActivity(listener: (activity: readonly PluginSessionActivity[]) => void): () => void;
  focusSession(sessionId: string): Promise<unknown>;
  /** Absent on hosts that predate the digest bridge. */
  readonly im?: PluginImBridge;
}

/** Privacy-filtered live activity; no prompts, tool arguments, paths or credentials. */
export interface PluginSessionActivity {
  readonly sessionId: string;
  readonly busy: boolean;
  readonly pendingInteraction: 'none' | 'approval' | 'question';
  readonly lastTurnReason?: 'completed' | 'cancelled' | 'failed';
  readonly at: number;
}

/** Entry module lifecycle exports; deactivate must release every owned child process. */
export interface PluginAppLifecycle {
  activate(context: PluginAppContext): Promise<unknown>;
  deactivate(): Promise<void>;
}
