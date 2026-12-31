import type { ImageURLPart, Message, StreamedMessagePart, VideoURLPart } from './message';
import type { Tool } from './tool';
import type { TokenUsage } from './usage';
import type { StreamDiagnostics } from './streamDiagnostics';
import type { ResponsesRequestTransport, ResponsesWebSocketConfig } from './responsesTransport';
import type { LLMStreamTapObserver, TransportJsonValue } from './extensionHooks';
import type {
  NativeMediaMaterializer,
  NativeServerToolUsageEnvelope,
  NativeToolRequestPlanEnvelope,
} from './nativeTools';

export type ThinkingEffort = 'off' | 'on' | (string & {});

export type ServiceTier = 'auto' | 'default' | 'flex' | 'priority';

export type ToolChoice = 'auto' | 'none' | 'required' | { readonly type: 'function'; readonly name: string };

export type RequestParamValue = string | number | boolean | readonly ({ readonly type: 'web_search' | 'x_search' } & Readonly<Record<string, TransportJsonValue>>)[];
export type RequestParams = Readonly<Record<string, RequestParamValue>>;

export type JsonSchemaObject = Record<string, unknown>;

export interface JsonObjectResponseFormat {
  readonly type: 'json_object';
}

export interface JsonSchemaResponseFormat {
  readonly type: 'json_schema';
  readonly jsonSchema: {
    readonly name: string;
    readonly schema: JsonSchemaObject;
    readonly strict?: boolean;
    readonly description?: string;
  };
}

export type ResponseFormat = JsonObjectResponseFormat | JsonSchemaResponseFormat;

export type FinishReason =
  | 'completed'
  | 'tool_calls'
  | 'truncated'
  | 'filtered'
  | 'paused'
  | 'other';

export interface StreamedMessage {
  [Symbol.asyncIterator](): AsyncIterator<StreamedMessagePart>;
  readonly id: string | null;
  readonly usage: TokenUsage | null;
  readonly finishReason: FinishReason | null;
  readonly rawFinishReason: string | null;
  readonly traceId?: string | null;
  readonly diagnostics?: StreamDiagnostics;
  readonly completionAuthority?: 'normal';
  readonly continuationToken?: string;
  readonly thinkingOnlyRecoveryBlocked?: boolean;
  readonly hostedToolExecuted?: boolean;
  readonly serverToolUsage?: NativeServerToolUsageEnvelope;
  readonly observedReplayScope?: string;
  readonly hasNativeArtifacts?: boolean;
  readonly canonicalToolCallOrder?: readonly (string | number)[];
  setIdleActivityCallback?(onActivity: () => void): void;
  finalizeNativeOutput?(
    message: Message,
    options?: {
      readonly materializeMedia?: NativeMediaMaterializer;
      readonly signal?: AbortSignal;
      readonly onPart?: (part: StreamedMessagePart) => void | Promise<void>;
    },
  ): Promise<void>;
  commitMessage?(message: Message): void;
  discardMessage?(): void;
  cancel?(): void | Promise<void>;
}

export interface GatewayListener {
  readonly address: string;
  matches(signal?: AbortSignal, peerPort?: number): Promise<boolean>;
}

export interface ProviderRequestAuth {
  readonly gateway?: import('@kiki/protocol').PluginLlmTarget & {
    readonly protocol: import('@kiki/protocol').ModelProtocol;
    readonly session?: string;
    readonly listener?: GatewayListener;
  };
  apiKey?: string;
  headers?: Record<string, string>;
}

export interface SamplingOptions {
  readonly temperature?: number;
  readonly topP?: number;
}

export interface ThinkingRequestOptions {
  readonly effort: ThinkingEffort;
  readonly keep?: string;
}

export interface RequestIdentityWireOptions {
  readonly suppressUserAgent?: boolean;
  readonly suppressIdentity?: boolean;
  readonly suppressMessagesMetadataUserId?: boolean;
  readonly responsesClientMetadata?: Readonly<Record<string, string>>;
  readonly getTurnState?: (authScope?: string) => string | undefined;
  readonly onResponseHeaders?: (headers: Headers, authScope?: string) => void;
}

export interface ToolCallIdPolicy {
  normalize: (id: string) => string;
  maxLength?: number;
}

export interface StreamDecodeStats {
  readonly serverDecodeMs: number;
  readonly clientConsumeMs: number;
}

export interface VideoUploadInput {
  readonly data: Uint8Array;
  readonly mimeType: string;
  readonly filename?: string | undefined;
}

export interface ImageUploadInput {
  readonly data: Uint8Array;
  readonly mimeType: string;
  readonly filename?: string;
}

export interface ImageUploadOptions extends GenerateOptions {
  readonly cachedFileId?: string;
}

export interface RawResponseObserver {
  start(response: { status: number; contentType: string | null; requestId: string | null; alternateRequestId: string | null; traceId: string | null }): void;
  chunk(bytes: Uint8Array): void;
  end(outcome: string): void;
}

export interface AnthropicProvenBreakpoint {
  readonly messageIndex: number;
  readonly blockIndex: number;
  readonly role: 'user' | 'assistant';
  readonly blockDigest: string;
  readonly ttl?: '5m' | '1h';
}

export interface ProviderCacheEvidence {
  readonly effectiveMaxCompletionTokens?: number;
  readonly anthropic?: {
    readonly messageBreakpoints: readonly AnthropicProvenBreakpoint[];
    readonly fixedBreakpointCount: number;
    readonly effectiveMaxTokens?: number;
    readonly effectiveThinkingBudget?: number;
  };
}

export type AnthropicThreadDisposition =
  | 'turn'
  | 'auxiliary_exclusive'
  | 'auxiliary_readonly'
  | 'auxiliary_force_create';

export interface GenerateOptions {
  readonly toolCallIngress?: (call: import('./message').ToolCall) => import('./message').ToolCall;
  rawResponseObserver?: RawResponseObserver;
  streamTaps?: readonly LLMStreamTapObserver[];
  deterministicVendorFields?: Readonly<Record<string, TransportJsonValue>>;
  forceFullResponsesInput?: boolean;
  responsesAuxiliaryNonCommitting?: boolean;
  responsesBaselinePolicyKey?: string;
  inheritedAnthropicBreakpoints?: readonly AnthropicProvenBreakpoint[];
  anthropicThreadDisposition?: AnthropicThreadDisposition;
  anthropicThinkingBudgetOverride?: number;
  onProviderCacheEvidence?: (evidence: ProviderCacheEvidence) => void;
  signal?: AbortSignal;
  streamIdleTimeoutMs?: number;
  auth?: ProviderRequestAuth;
  responseFormat?: ResponseFormat;
  toolChoice?: ToolChoice;
  cacheKey?: string;
  threadScopeKey?: string;
  googleContinuationToken?: string;
  serviceTier?: ServiceTier;
  headers?: Readonly<Record<string, string>>;
  requestParams?: RequestParams;
  sampling?: SamplingOptions;
  thinking?: ThinkingRequestOptions;
  maxCompletionTokens?: number;
  usedContextTokens?: number;
  maxContextTokens?: number;
  onRequestStart?: () => void;
  onRequestSent?: () => void;
  onStreamEnd?: (stats?: StreamDecodeStats) => void;
  onTraceId?: (traceId: string | null) => void;
  requestIdentity?: RequestIdentityWireOptions;
  responsesTransport?: ResponsesRequestTransport;
  responsesWebSocket?: ResponsesWebSocketConfig;
  nativeTools?: NativeToolRequestPlanEnvelope;
  nativeReplayOrigin?: string;
  materializeNativeMedia?: NativeMediaMaterializer;
  onNativeActivity?: () => void;
  onObservedReplayScope?: (scope: string) => void;
  targetSupportsImageInput?: boolean;
}

/** The L0 `ChatProvider` wire contract (the file is named `provider`, but this is the contract, not an
 *  implementation). Two invariants: a provider is immutable after construction — there are no `with*`
 *  methods, so every per-turn intent (prompt-cache key, service tier, additional request params,
 *  tool choice, sampling overrides, thinking effort/keep, completion-token budget) flows through `GenerateOptions`
 *  on each `generate` call; and `GenerateOptions` is the per-turn intent carrier, whose encoding each
 *  wire dialect decides (a cache key may become `prompt_cache_key`, `metadata.user_id`, or be silently
 *  dropped), while request headers stay on the transport options rather than the body. */
export interface ChatProvider {
  readonly name: string;
  readonly modelName: string;
  readonly thinkingEffort: ThinkingEffort | null;
  readonly maxCompletionTokens?: number;
  generate(
    systemPrompt: string,
    tools: Tool[],
    history: Message[],
    options?: GenerateOptions,
  ): Promise<StreamedMessage>;
  uploadImage?(input: ImageUploadInput, options?: ImageUploadOptions): Promise<ImageURLPart | undefined>;
  uploadVideo?(input: string | VideoUploadInput, options?: GenerateOptions): Promise<VideoURLPart>;
}
