import type { ImageURLPart, Message, StreamedMessagePart, VideoURLPart } from '#/kosong/contract/message';
import type { LLMStreamTapObserver, PreBaselineRequestPatch } from '#/kosong/contract/extensionHooks';
import type {
  AnthropicProvenBreakpoint,
  AnthropicThreadDisposition,
  FinishReason,
  ProviderCacheEvidence,
  ResponseFormat,
  RequestParams,
  SamplingOptions,
  ServiceTier,
  ThinkingEffort,
  ToolChoice,
  RequestIdentityWireOptions,
  RawResponseObserver,
  ImageUploadInput,
  VideoUploadInput,
} from '#/kosong/contract/provider';
import type { ResponsesRequestTransport, ResponsesTransportSelection } from '#/kosong/contract/responsesTransport';
import type { Tool } from '#/kosong/contract/tool';
import type { TokenUsage } from '#/kosong/contract/usage';
import type {
  NativeMediaMaterializer,
  NativeServerToolUsage,
  NativeToolRequestPlan,
} from '#/kosong/protocol/nativeTools';

import type { Model } from './catalog';
import type { RequestAttribution } from './requestAdmission';
import type { OptionalParameter } from './parameters';

/** Raised when a model request yields before provider dispatch because preDispatchAbortSignal fired. */
export class ModelRequestPreDispatchYieldError extends Error {
  constructor(cause?: unknown) {
    super('Model request yielded before provider dispatch', { cause });
    this.name = 'ModelRequestPreDispatchYieldError';
  }
}

/** Type guard for ModelRequestPreDispatchYieldError. */
export function isModelRequestPreDispatchYieldError(error: unknown): error is ModelRequestPreDispatchYieldError {
  return error instanceof ModelRequestPreDispatchYieldError;
}

export interface ModelRequestInput {
  readonly systemPrompt: string;
  readonly tools: readonly Tool[];
  readonly messages: readonly Message[];
  readonly responseFormat?: ResponseFormat;
}

export interface ModelRequestTiming {
  readonly firstTokenLatencyMs: number;
  readonly streamDurationMs: number;
  readonly requestBuildMs?: number;
  readonly serverFirstTokenMs?: number;
  readonly serverDecodeMs?: number;
  readonly clientConsumeMs?: number;
}

export type ModelRequestEvent =
  | { readonly type: 'attempt.discarded'; readonly responseInstanceId: string }
  | { readonly type: 'part'; readonly part: StreamedMessagePart; readonly responseInstanceId?: string }
  | { readonly type: 'usage'; readonly usage: TokenUsage; readonly model?: string; readonly serverToolUsage?: NativeServerToolUsage }
  | {
      readonly type: 'finish';
      readonly message: Message;
      readonly providerFinishReason?: FinishReason;
      readonly completionAuthority?: 'normal';
      readonly rawFinishReason?: string;
      readonly id?: string;
      readonly traceId?: string;
      readonly serverToolUsage?: NativeServerToolUsage;
      readonly observedReplayScope?: string;
      readonly hostedToolExecuted?: boolean;
    }
  | ({ readonly type: 'timing' } & ModelRequestTiming);

export interface ModelRequestParams {
  readonly toolCallIngress?: (call: import('#/kosong/contract/message').ToolCall) => import('#/kosong/contract/message').ToolCall;
  readonly preBaselinePatch?: PreBaselineRequestPatch;
  readonly streamTaps?: readonly LLMStreamTapObserver[];
  readonly cacheKey?: string;
  readonly toolChoice?: ToolChoice;
  readonly googleContinuationToken?: string;
  readonly serviceTier?: OptionalParameter<ServiceTier>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly requestParams?: RequestParams;
  readonly sampling?: SamplingOptions;
  readonly thinkingEffort?: ThinkingEffort;
  readonly thinkingKeep?: string;
  readonly maxCompletionTokens?: number;
  readonly usedContextTokens?: number;
  /** False when the used total is an estimate, not a measurement of this request's context. Defaults to true for direct callers. */
  readonly usedContextTokensTrusted?: boolean;
  readonly maxContextTokens?: number;
  readonly onTraceId?: (traceId: string | null) => void;
  readonly onRequestAttempt?: () => void;
  readonly rawResponseObserver?: RawResponseObserver;
  readonly requestIdentity?: RequestIdentityWireOptions;
  readonly responsesTransport?: ResponsesRequestTransport;
  /** Resolves the live agent-owned transport after admission, once per send attempt. A callback returning undefined selects HTTP instead of responsesTransport; omitting the callback preserves the direct transport. */
  readonly resolveResponsesTransport?: () => ResponsesTransportSelection | undefined;
  readonly forceFullResponsesInput?: boolean;
  readonly responsesAuxiliaryNonCommitting?: boolean;
  readonly inheritedAnthropicBreakpoints?: readonly AnthropicProvenBreakpoint[];
  readonly anthropicThreadDisposition?: AnthropicThreadDisposition;
  readonly anthropicThinkingBudgetOverride?: number;
  readonly onProviderCacheEvidence?: (evidence: ProviderCacheEvidence) => void;
  readonly attribution?: RequestAttribution;
  readonly retry?: 'never';
  /** Optional abort signal honored only before the provider request is dispatched (e.g. during auth or admission wait). */
  readonly preDispatchAbortSignal?: AbortSignal;
  readonly streamIdleTimeoutMs?: number;
  readonly unmarkedOpaquePolicy?: import('./reasoningOrigin').UnmarkedOpaqueReasoningPolicy;
  readonly nativeTools?: NativeToolRequestPlan;
  readonly nativeReplayOrigin?: string;
  readonly materializeNativeMedia?: NativeMediaMaterializer;
  readonly onObservedReplayScope?: (scope: string) => void;
  readonly resolveObservedReplayScope?: (baseOrigin: string) => string | undefined;
  readonly onObservedReplayScopeForOrigin?: (baseOrigin: string, scope: string) => void;
  readonly targetSupportsImageInput?: boolean;
}

/** The `ModelRequester` contract: per-turn input, the streamed `ModelRequestEvent` output, and the
 *  deliberately dialect-free per-turn intent carrier `ModelRequestParams` (prompt-cache key, service
 *  tier, tool choice, transport headers, additional request params, sampling overrides, thinking effort/keep, and
 *  the completion-token budget with its window-clamp companions). The requester maps the params onto
 *  `GenerateOptions`, with the configured model service tier supplying a fallback for the request
 *  tier; typed fields are resolved before `requestParams`, whose entries only fill keys the dialect
 *  has not already produced. */
export interface ModelRequester {
  readonly model: Model;

  request(
    input: ModelRequestInput,
    signal: AbortSignal | undefined,
    params: ModelRequestParams & { readonly attribution: RequestAttribution },
  ): AsyncIterable<ModelRequestEvent>;

  uploadImage?(
    input: ImageUploadInput,
    options?: { readonly signal?: AbortSignal; readonly cachedFileId?: string; readonly headers?: Readonly<Record<string, string>> },
  ): Promise<ImageURLPart | undefined>;

  uploadVideo?(
    input: string | VideoUploadInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<VideoURLPart>;

  supportsVideoUpload?(): boolean;
}

export function effectiveMaxCompletionTokens(params?: ModelRequestParams): number | undefined {
  return params?.maxCompletionTokens;
}

export function stripKikiReservedRequestParams(
  params: RequestParams | undefined,
): RequestParams | undefined {
  if (params === undefined) return undefined;
  const entries = Object.entries(params).filter(([key]) => !key.toLowerCase().startsWith('x-kiki-'));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}
