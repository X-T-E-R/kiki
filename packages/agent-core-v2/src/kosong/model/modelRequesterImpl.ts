import { createHash, randomUUID } from 'node:crypto';
import type { RequestAdmissionPort, RequestAttribution } from './requestAdmission';
import { AsyncEventQueue } from '#/_base/asyncEventQueue';
import { Error2 } from '#/_base/errors/errors';
import { abortable } from '#/_base/utils/abort';
import {
  APIStatusError,
  CONFIG_INVALID_ERROR_CODE,
  hasExplicitRetryVeto,
  isAbortError,
  requestDeliveryProvenance,
  VideoUploadUnsupportedError,
} from '#/kosong/contract/errors';
import type { VideoURLPart } from '#/kosong/contract/message';
import { generate, readGenerateFailureFacts, type GenerateResult } from '#/kosong/contract/generate';
import type {
  ChatProvider,
  GenerateOptions,
  GatewayListener,
  ImageUploadInput,
  ProviderRequestAuth,
  StreamDecodeStats,
  VideoUploadInput,
} from '#/kosong/contract/provider';
import { sanitizeGatewayError, translateProviderError } from '#/kosong/protocol/errors';
import type { IPluginLlmDirectoryService, PluginLlmProviderEntry } from './pluginLlmDirectory';
import type { IProtocolAdapterRegistry } from '#/kosong/protocol/protocol';

import type { AuthProvider, Model } from './catalog';
import {
  isModelRequestPreDispatchYieldError,
  ModelRequestPreDispatchYieldError,
  stripKikiReservedRequestParams,
  type ModelRequestEvent,
  type ModelRequestInput,
  type ModelRequestParams,
  type ModelRequester,
  type ModelRequestTiming,
} from './modelRequester';
import { isApiDefault } from './parameters';
import { authPrincipalFingerprint } from '#/kosong/provider/bases/request-auth';
import {
  formatReasoningOrigin,
  projectMessagesForModelTarget,
  stampMessageReasoningOrigin,
  stampMessageReasoningOriginInPlace,
  stampStreamPartReasoningOrigin,
} from './reasoningOrigin';
import { verifyAndApplyPreBaselinePatch } from './requestInvariantGuard';
import {
  DEFAULT_REPLAY_SCOPE_HEADERS,
  extractNativeRequestHeaders,
  extractReplayScopeFromHeaders,
  formatNativeReplayOrigin,
  readNativeServerToolUsage,
} from '#/kosong/protocol/nativeTools';

const AUXILIARY_TOOL_ISOLATION_PURPOSES: ReadonlySet<string> = new Set([
  'connectivity_probe',
  'permission_review',
  'session_title',
  'memory_advice',
  'memory_advice_probe',
  'full_compaction',
]);

/** The request executor — the only production code that calls
 *  `IProtocolAdapterRegistry.createChatProvider`: it lazily composes exactly one immutable
 *  `ChatProvider` per Model (on first use) and caches it for the Model's lifetime, maps every
 *  per-turn variation (including the profile's scalar `requestParams`) onto `GenerateOptions`, turns
 *  per-turn input into the `ModelRequestEvent` stream, measures stream timing, and owns the
 *  auth-refresh replay — a 401 against a refreshable (OAuth) provider triggers one forced token
 *  refresh and exactly one replay unless same-request retry is explicitly denied. A surviving
 *  401 surfaces as `provider.auth_error` carrying
 *  the provider's message. Constructed by `ModelCatalog` with plain constructor args, no DI. */
export class ModelRequesterImpl implements ModelRequester {
  private cachedChatProvider: ChatProvider | undefined;
  private readonly adapterBindingKey: string | undefined;
  private readonly nativeProvider?: PluginLlmProviderEntry;
  private renewedListener?: GatewayListener;

  constructor(
    readonly model: Model,
    private readonly protocolRegistry: IProtocolAdapterRegistry,
    private readonly admission?: RequestAdmissionPort,
    private readonly pluginLlm?: IPluginLlmDirectoryService,
  ) {
    if (model.pluginOwner && model.protocol !== 'plugin') this.nativeProvider = pluginLlm?.getProvider(model.pluginOwner.providerId);
    this.adapterBindingKey = this.currentAdapterBindingKey();
  }

  private currentAdapterBindingKey(): string | undefined {
    if (this.model.pluginOwner !== undefined) {
      const live = this.pluginLlm?.getProvider(this.model.pluginOwner.providerId);
      if (live === undefined || live.pluginId !== this.model.pluginOwner.pluginId) {
        return 'plugin:withdrawn';
      }
      return `plugin:${live.pluginId}:${live.definition.id}:${live.generation}`;
    }
    return this.protocolRegistry.adapterCacheKey?.(this.model.protocol, this.model.providerType);
  }

  private assertAdapterBinding(): void {
    const { id } = this.model;
    const owner = this.model.pluginOwner;
    if (this.currentAdapterBindingKey() !== this.adapterBindingKey || (owner && this.model.protocol !== 'plugin' && (
      !this.nativeProvider || this.nativeProvider.generation !== owner.generation || this.nativeProvider !== this.pluginLlm?.getProvider(owner.providerId)
    ))) {
      throw new Error2(CONFIG_INVALID_ERROR_CODE, `Model '${id}' adapter generation changed; rebind required.`);
    }
  }

  private resolveChatProvider(): ChatProvider {
    this.assertAdapterBinding();
    const model = this.model;
    if (this.cachedChatProvider !== undefined) return this.cachedChatProvider;
    if (model.pluginOwner !== undefined && model.protocol === 'plugin') {
      const created = this.pluginLlm?.createChatProvider(model.pluginOwner.providerId, model.id, model.name);
      if (created === undefined) {
        throw new Error2(CONFIG_INVALID_ERROR_CODE, `Plugin provider '${model.pluginOwner.providerId}' is no longer available.`);
      }
      this.cachedChatProvider = created;
      return created;
    }
    this.cachedChatProvider = this.protocolRegistry.createChatProvider({
      protocol: model.protocol,
      providerType: model.providerType,
      baseUrl: model.baseUrl,
      modelId: model.id,
      modelName: model.name,
      pricingModel: model.pricingModel,
      apiKey: '',
      defaultHeaders: model.headers,
      requestCompression: model.requestCompression,
      responsesWebSocket: model.responsesWebSocket,
      anthropicMessageThreads: model.anthropicMessageThreads,
      capabilities: model.capabilities,
      providerOptions: model.providerOptions,
    });
    return this.cachedChatProvider;
  }

  request(
    input: ModelRequestInput,
    signal: AbortSignal | undefined,
    params: ModelRequestParams & { readonly attribution: RequestAttribution },
  ): AsyncIterable<ModelRequestEvent> {
    const attribution = params?.attribution;
    if (attribution === undefined || !attribution.logicalRequestId || !attribution.purpose || attribution.waitBudget === undefined ||
      (attribution.sessionId === undefined
        ? attribution.purpose !== 'connectivity_probe' || attribution.agentId !== undefined || attribution.parentAgentId !== undefined
        : !attribution.sessionId || !attribution.agentId)) {
      throw new Error2(CONFIG_INVALID_ERROR_CODE, 'Model request requires explicit session or system attribution');
    }
    const queue = new AsyncEventQueue<ModelRequestEvent>();
    const controller = new AbortController();
    const lifetime = this.nativeProvider?.runtime.lifetime;
    const requestSignal = AbortSignal.any([controller.signal, ...(signal ? [signal] : []), ...(lifetime ? [lifetime] : [])]);
    const completion = this.runRequest(input, requestSignal, queue, params).then(
      () => queue.end(),
      (error) => queue.fail(error),
    );
    return {
      [Symbol.asyncIterator](): AsyncIterator<ModelRequestEvent> {
        let returned = false;
        return {
          next: async () => {
            if (returned) return { done: true, value: undefined };
            if (requestSignal.aborted) {
              await completion;
              requestSignal.throwIfAborted();
            }
            const next = await queue.next();
            if (requestSignal.aborted) {
              await completion;
              requestSignal.throwIfAborted();
            }
            return next;
          },
          return: async () => {
            returned = true;
            controller.abort();
            await completion;
            return { done: true, value: undefined };
          },
        };
      },
    };
  }

  async uploadImage(
    input: ImageUploadInput,
    options?: { readonly signal?: AbortSignal; readonly cachedFileId?: string; readonly headers?: Readonly<Record<string, string>> },
  ) {
    const provider = this.resolveChatProvider();
    if (provider.uploadImage === undefined) return undefined;
    return this.runWithAuthRefresh(
      (auth, signal) => provider.uploadImage!(input, { signal, auth, cachedFileId: options?.cachedFileId, headers: options?.headers }),
      options?.signal,
    );
  }

  supportsVideoUpload(): boolean {
    return this.resolveChatProvider().uploadVideo !== undefined;
  }

  async uploadVideo(
    input: string | VideoUploadInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<VideoURLPart> {
    const provider = this.resolveChatProvider();
    if (provider.uploadVideo === undefined) {
      throw new VideoUploadUnsupportedError(
        `Model "${this.model.id}" (protocol=${this.model.protocol}) does not support video upload`,
      );
    }
    const uploadVideo = provider.uploadVideo.bind(provider);
    return this.runWithAuthRefresh(
      (auth, signal) => uploadVideo(input, { signal, auth }),
      options?.signal,
    );
  }

  private async runRequest(
    input: ModelRequestInput,
    signal: AbortSignal | undefined,
    queue: AsyncEventQueue<ModelRequestEvent>,
    params: ModelRequestParams & { readonly attribution: RequestAttribution },
  ): Promise<void> {
    signal?.throwIfAborted();
    this.assertAdapterBinding();
    const baseReasoningOrigin = formatReasoningOrigin(this.model);
    let activeReasoningOrigin = baseReasoningOrigin;
    const configured = this.model.generationParameters;
    const preferredTokens = this.model.maxCompletionTokens;
    const requestedTokens = params?.maxCompletionTokens;
    const limit = Math.min(preferredTokens ?? Infinity, requestedTokens ?? Infinity, this.model.maxOutputSize ?? Infinity);
    const maxContextTokens = params?.maxContextTokens ?? this.model.maxContextSize;
    const isolateAuxiliaryTools = params.nativeTools === undefined &&
      params.attribution !== undefined &&
      AUXILIARY_TOOL_ISOLATION_PURPOSES.has(params.attribution.purpose);
    const modelRequestParams = { ...this.model.requestParams };
    const nativeHeaders = extractNativeRequestHeaders(params.nativeTools);
    if (params.nativeTools !== undefined || isolateAuxiliaryTools) delete modelRequestParams['tools'];
    if (isApiDefault(configured?.temperature)) delete modelRequestParams['temperature'];
    if (isApiDefault(configured?.topP)) delete modelRequestParams['top_p'];
    const rawRequestParams = { ...modelRequestParams, ...params?.requestParams };
    if (isolateAuxiliaryTools) delete rawRequestParams['tools'];
    if (this.model.protocol !== 'openai_responses' && Array.isArray(rawRequestParams['tools'])) {
      delete rawRequestParams['tools'];
    }
    const serviceTier = params?.serviceTier ?? configured?.serviceTier ?? this.model.serviceTier;
    if (isApiDefault(serviceTier)) delete rawRequestParams['service_tier'];
    let requestStartedAt = Date.now();
    let requestSentAt: number | undefined;
    let firstChunkAt: number | undefined;
    let streamEndedAt: number | undefined;
    let decodeStats: StreamDecodeStats | undefined;

    const attribution = params.attribution;
    let attemptId: string | undefined;
    let result: GenerateResult;
    const preDispatchAbortSignal = params.preDispatchAbortSignal;
    const preDispatchSignal = preDispatchAbortSignal === undefined
      ? signal
      : signal === undefined
        ? preDispatchAbortSignal
        : AbortSignal.any([signal, preDispatchAbortSignal]);
    try {
      result = await this.runWithAuthRefresh(
        async (auth, requestSignal) => {
          const session = attribution.sessionId === undefined ? undefined : encodeURIComponent(attribution.sessionId) +
            (attribution.agentId === 'main' ? '' : `:${encodeURIComponent(attribution.agentId!)}`);
          if (auth?.gateway && session) auth = { ...auth, gateway: { ...auth.gateway, session } };
          const initialAuthScope = authPrincipalFingerprint(auth, {
            ...this.model.headers,
            ...nativeHeaders,
            ...params?.headers,
          });
          const initialReasoningOrigin = formatReasoningOrigin(this.model, initialAuthScope);
          const projectedMessages = projectMessagesForModelTarget(input.messages, initialReasoningOrigin, {
            unmarkedOpaquePolicy: params?.unmarkedOpaquePolicy,
          });
          const historyUnchanged = projectedMessages === input.messages;
          const canClampToWindow =
            maxContextTokens > 0 &&
            params?.usedContextTokensTrusted !== false &&
            historyUnchanged;
          const usedContextTokens = canClampToWindow ? params?.usedContextTokens : undefined;
          const available = maxContextTokens > 0 ? maxContextTokens - (usedContextTokens ?? 0) : Infinity;
          if (available <= 0) {
            throw new Error2(CONFIG_INVALID_ERROR_CODE, `Model "${this.model.id}" has no remaining context for output`);
          }
          const cap = Math.min(limit, available);
          const hasBudget =
            Number.isFinite(limit) ||
            (canClampToWindow && (params?.maxContextTokens !== undefined || (usedContextTokens ?? 0) > 0));
          const cacheKey = params.cacheKey ?? session;
          const baseOptions: GenerateOptions = {
            toolCallIngress: params.toolCallIngress,
            signal,
            streamIdleTimeoutMs: params?.streamIdleTimeoutMs,
            streamTaps: params.streamTaps,
            cacheKey: auth?.gateway && cacheKey !== undefined
              ? createHash('sha256').update(JSON.stringify([initialAuthScope, cacheKey])).digest('hex')
              : params.cacheKey,
            threadScopeKey:
              params.attribution.sessionId !== undefined && params.attribution.agentId !== undefined
                ? `${params.attribution.sessionId}\0${params.attribution.agentId}`
                : undefined,
            toolChoice: params.toolChoice,
            googleContinuationToken: params?.googleContinuationToken,
            serviceTier: isApiDefault(serviceTier) ? undefined : serviceTier,
            headers: params?.headers,
            requestParams: stripKikiReservedRequestParams(rawRequestParams),
            sampling: {
              temperature: params?.sampling?.temperature ?? (typeof configured?.temperature === 'number' ? configured.temperature : undefined),
              topP: params?.sampling?.topP ?? (typeof configured?.topP === 'number' ? configured.topP : undefined),
            },
            thinking: params?.thinkingEffort === undefined
              ? this.model.preferredThinkingEffort === undefined ? undefined : { effort: this.model.preferredThinkingEffort }
              : { effort: params.thinkingEffort, keep: params.thinkingKeep },
            maxCompletionTokens: hasBudget ? cap : undefined,
            usedContextTokens,
            maxContextTokens,
            onRequestStart: () => {
              requestStartedAt = Date.now();
            },
            onRequestSent: () => {
              requestSentAt = Date.now();
            },
            onStreamEnd: (stats) => {
              streamEndedAt = Date.now();
              decodeStats = stats;
            },
            onTraceId: params?.onTraceId,
            rawResponseObserver: params?.rawResponseObserver,
            requestIdentity: params?.requestIdentity,
            responsesTransport: params?.responsesTransport,
            forceFullResponsesInput: params?.forceFullResponsesInput,
            responsesAuxiliaryNonCommitting: params?.responsesAuxiliaryNonCommitting,
            inheritedAnthropicBreakpoints: params?.inheritedAnthropicBreakpoints,
            anthropicThreadDisposition: params?.anthropicThreadDisposition,
            anthropicThinkingBudgetOverride: params?.anthropicThinkingBudgetOverride,
            onProviderCacheEvidence: params?.onProviderCacheEvidence,
            responseFormat: input.responseFormat,
            nativeTools: params.nativeTools,
            materializeNativeMedia: params.materializeNativeMedia,
            targetSupportsImageInput: params.targetSupportsImageInput,
          };
          const options = verifyAndApplyPreBaselinePatch({
            ...input,
            messages: projectedMessages,
            logicalRequestId: params.attribution.logicalRequestId,
            sessionId: params.attribution.sessionId,
            agentId: params.attribution.agentId,
            modelId: this.model.id,
            modelName: this.model.name,
            protocol: this.model.protocol,
            providerType: this.model.providerType,
            thinkingEffort: baseOptions.thinking?.effort,
            maxCompletionTokens: baseOptions.maxCompletionTokens,
            sampling: baseOptions.sampling,
            serviceTier: baseOptions.serviceTier,
            headers: baseOptions.headers,
          }, baseOptions, params.preBaselinePatch);
          const responseInstanceId = randomUUID();
          attemptId = responseInstanceId;
          throwIfPreDispatchYielded(requestSignal, preDispatchAbortSignal);
          let permit;
          try {
            permit = await this.admission?.acquire({
              ...attribution, attemptId: responseInstanceId, modelId: this.model.id, providerId: this.model.providerName,
            }, preDispatchSignal);
          } catch (error) {
            throwIfPreDispatchYielded(requestSignal, preDispatchAbortSignal);
            throw error;
          }
          try {
            throwIfPreDispatchYielded(requestSignal, preDispatchAbortSignal);
            const selection = params.resolveResponsesTransport?.();
            const responsesTransport = params.resolveResponsesTransport === undefined ? params.responsesTransport : selection?.transport;
            params.onRequestAttempt?.();
            requestStartedAt = Date.now();
            const provider = this.resolveChatProvider();
            const responsesBaselinePolicyKey = this.adapterBindingKey === undefined ? options.responsesBaselinePolicyKey :
              JSON.stringify([this.adapterBindingKey, options.responsesBaselinePolicyKey]);
            const providerEvidenceHandler = params.onProviderCacheEvidence === undefined
              ? undefined
              : (evidence: import('#/kosong/contract/provider').ProviderCacheEvidence) => {
                  params.onProviderCacheEvidence?.({
                    effectiveMaxCompletionTokens: options.maxCompletionTokens,
                    ...evidence,
                  });
                };
            if (providerEvidenceHandler !== undefined && this.model.protocol !== 'anthropic') {
              providerEvidenceHandler({});
            }
            let attemptHeaders = options.headers;
            let attemptRequestIdentity = options.requestIdentity;
            const baseAuthScope = authPrincipalFingerprint(auth, {
              ...this.model.headers,
              ...nativeHeaders,
              ...attemptHeaders,
            });
            if (attemptRequestIdentity?.getTurnState !== undefined) {
              const scopedTurnState = attemptRequestIdentity.getTurnState(baseAuthScope);
              const baseHeaders: Record<string, string> = {};
              if (attemptHeaders !== undefined) {
                for (const [key, value] of Object.entries(attemptHeaders)) {
                  if (key.toLowerCase() === 'x-codex-turn-state') continue;
                  baseHeaders[key] = value;
                }
              }
              if (scopedTurnState !== undefined && scopedTurnState.length > 0) {
                baseHeaders['x-codex-turn-state'] = scopedTurnState;
              }
              attemptHeaders = Object.keys(baseHeaders).length > 0 ? baseHeaders : undefined;
              const baseRequestIdentity = attemptRequestIdentity;
              attemptRequestIdentity = {
                ...baseRequestIdentity,
                getTurnState: () => baseRequestIdentity.getTurnState?.(baseAuthScope),
                onResponseHeaders:
                  baseRequestIdentity.onResponseHeaders === undefined
                    ? undefined
                    : (responseHeaders) => baseRequestIdentity.onResponseHeaders?.(responseHeaders, baseAuthScope),
              };
            }
            const attemptAuthPrincipal = authPrincipalFingerprint(auth, {
              ...this.model.headers,
              ...nativeHeaders,
              ...attemptHeaders,
            });
            const attemptReasoningOrigin = formatReasoningOrigin(this.model, attemptAuthPrincipal);
            activeReasoningOrigin = attemptReasoningOrigin;
            const replayScopeHeaders = params.nativeTools?.replayScopeHeaders ?? DEFAULT_REPLAY_SCOPE_HEADERS;
            const replayScopeEnabled = replayScopeHeaders.length > 0;
            const requestReplayScope = replayScopeEnabled
              ? extractReplayScopeFromHeaders(nativeHeaders, replayScopeHeaders) ??
                extractReplayScopeFromHeaders(attemptHeaders, replayScopeHeaders) ??
                extractReplayScopeFromHeaders(this.model.headers, replayScopeHeaders)
              : undefined;
            const observedScope = replayScopeEnabled
              ? params.resolveObservedReplayScope?.(attemptReasoningOrigin)
              : undefined;
            const attemptNativeReplayOrigin = replayScopeEnabled
              ? formatNativeReplayOrigin(attemptReasoningOrigin, requestReplayScope ?? observedScope)
              : attemptReasoningOrigin;
            const attemptMessages = projectMessagesForModelTarget(input.messages, attemptNativeReplayOrigin, {
              unmarkedOpaquePolicy: params?.unmarkedOpaquePolicy,
            });
            return await generate(
              provider,
              input.systemPrompt,
              [...input.tools],
              [...attemptMessages],
              {
                onMessagePart: (part) => {
                  firstChunkAt ??= Date.now();
                  queue.push({
                    type: 'part',
                    part: stampStreamPartReasoningOrigin(part, attemptReasoningOrigin),
                    responseInstanceId,
                  });
                },
              },
              {
                ...options,
                headers: attemptHeaders,
                requestIdentity: attemptRequestIdentity,
                onProviderCacheEvidence: providerEvidenceHandler,
                nativeReplayOrigin: attemptNativeReplayOrigin,
                onObservedReplayScope: (scope) => {
                  if (!replayScopeEnabled) return;
                  params.onObservedReplayScopeForOrigin?.(attemptReasoningOrigin, scope);
                  params.onObservedReplayScope?.(scope);
                },
                signal: requestSignal,
                auth,
                responsesTransport: auth?.gateway ? undefined : responsesTransport,
                responsesWebSocket: selection?.config,
                responsesBaselinePolicyKey,
              },
            );
          } finally {
            permit?.release();
          }
        },
        signal,
        () => {
          if (attemptId !== undefined) queue.push({ type: 'attempt.discarded', responseInstanceId: attemptId });
        },
        params.retry,
        preDispatchAbortSignal,
      );
    } catch (error) {
      const failureFacts = readGenerateFailureFacts(error);
      if (failureFacts !== undefined) {
        stampMessageReasoningOriginInPlace(failureFacts.message, activeReasoningOrigin);
      }
      if (
        isModelRequestPreDispatchYieldError(error) ||
        isAbortError(error) ||
        signal?.aborted === true ||
        (error instanceof Error2 && error.code === CONFIG_INVALID_ERROR_CODE)
      ) {
        throw error;
      }
      throw translateProviderError(error);
    }

    const serverToolUsage = readNativeServerToolUsage(result.serverToolUsage);
    if (result.usage !== undefined && result.usage !== null) {
      queue.push({
        type: 'usage',
        usage: result.usage,
        model: this.model.name,
        ...(serverToolUsage !== undefined ? { serverToolUsage } : {}),
      });
    }
    queue.push({
      type: 'finish',
      message: stampMessageReasoningOrigin(result.message, activeReasoningOrigin),
      providerFinishReason: result.finishReason ?? undefined,
      completionAuthority: result.completionAuthority,
      rawFinishReason: result.rawFinishReason ?? undefined,
      id: result.id ?? undefined,
      traceId: result.traceId ?? undefined,
      ...(serverToolUsage !== undefined ? { serverToolUsage } : {}),
      ...(result.observedReplayScope !== undefined ? { observedReplayScope: result.observedReplayScope } : {}),
      ...(result.hostedToolExecuted === true ? { hostedToolExecuted: true } : {}),
    });
    if (firstChunkAt !== undefined) {
      queue.push({
        type: 'timing',
        ...buildStreamTiming(
          requestStartedAt,
          requestSentAt,
          firstChunkAt,
          streamEndedAt,
          decodeStats,
        ),
      });
    }
  }

  private async localListener(signal?: AbortSignal): Promise<GatewayListener> {
    const provider = this.nativeProvider;
    const listener = this.renewedListener ?? provider?.listener;
    if (!provider?.target || !listener) throw new Error2(CONFIG_INVALID_ERROR_CODE, 'Missing local gateway identity');
    if (await listener.matches(signal)) return listener;
    const { description } = await provider.runtime.describe(signal).catch((error: unknown) => {
      signal?.throwIfAborted();
      throw new Error2(CONFIG_INVALID_ERROR_CODE, 'Local gateway unavailable or unverified', { cause: error });
    });
    this.assertAdapterBinding();
    if (!('target' in description) || !description.listener || description.readiness !== 'ready' ||
      description.target.sessionHeader !== provider.target.sessionHeader ||
      !description.models.some(({ id, wireModel, protocol }) => id === this.model.id && wireModel === this.model.name && protocol === this.model.protocol)) {
      throw new Error2(CONFIG_INVALID_ERROR_CODE, 'Could not verify the restarted local gateway and selected model');
    }
    this.renewedListener = description.listener;
    return description.listener;
  }

  private async runWithAuthRefresh<T>(
    run: (auth: ProviderRequestAuth | undefined, signal: AbortSignal | undefined) => Promise<T>,
    signal?: AbortSignal,
    onAttemptDiscarded?: () => void,
    retry?: 'never',
    preDispatchAbortSignal?: AbortSignal,
  ): Promise<T> {
    const auth = await awaitAuthOrYield(() => this.authProvider.getAuth(), signal, preDispatchAbortSignal);
    try {
      if (auth?.gateway?.baseUrl.startsWith('http:')) {
        const listener = await this.localListener(signal);
        return await run({ ...auth, gateway: { ...auth.gateway, listener } }, signal);
      }
      return await run(auth, signal);
    } catch (error) {
      if (isModelRequestPreDispatchYieldError(error)) throw error;
      signal?.throwIfAborted();
      if (auth?.gateway && auth.apiKey) throw sanitizeGatewayError(error, auth.apiKey);
      if (retry === 'never' || !this.shouldForceRefresh(error)) throw error;
    }

    onAttemptDiscarded?.();
    const refreshedAuth = await awaitAuthOrYield(
      () => this.authProvider.getAuth({ force: true }),
      signal,
      preDispatchAbortSignal,
    );
    try {
      return await run(refreshedAuth, signal);
    } catch (error) {
      if (isModelRequestPreDispatchYieldError(error)) throw error;
      if (isUnauthorizedStatusError(error)) throw translateProviderError(error);
      throw error;
    }
  }

  private get authProvider(): AuthProvider {
    return this.model.authProvider;
  }

  private shouldForceRefresh(error: unknown): boolean {
    return !hasExplicitRetryVeto(error) && requestDeliveryProvenance(error) === undefined && this.authProvider.canRefresh === true && isUnauthorizedStatusError(error);
  }
}

function isUnauthorizedStatusError(error: unknown): error is APIStatusError {
  return error instanceof APIStatusError && error.statusCode === 401;
}

function throwIfPreDispatchYielded(
  signal: AbortSignal | undefined,
  preDispatchAbortSignal: AbortSignal | undefined,
): void {
  signal?.throwIfAborted();
  if (preDispatchAbortSignal?.aborted === true) {
    throw new ModelRequestPreDispatchYieldError(preDispatchAbortSignal.reason);
  }
}

async function awaitAuthOrYield(
  getAuth: () => Promise<ProviderRequestAuth | undefined>,
  signal: AbortSignal | undefined,
  preDispatchAbortSignal: AbortSignal | undefined,
): Promise<ProviderRequestAuth | undefined> {
  throwIfPreDispatchYielded(signal, preDispatchAbortSignal);
  const authPromise = getAuth();
  const raceSignal = preDispatchAbortSignal === undefined
    ? signal
    : signal === undefined
      ? preDispatchAbortSignal
      : AbortSignal.any([signal, preDispatchAbortSignal]);
  if (raceSignal === undefined) return authPromise;
  void authPromise.catch(() => undefined);
  try {
    const auth = await abortable(authPromise, raceSignal);
    throwIfPreDispatchYielded(signal, preDispatchAbortSignal);
    return auth;
  } catch (error) {
    throwIfPreDispatchYielded(signal, preDispatchAbortSignal);
    throw error;
  }
}

type MutableModelRequestTiming = { -readonly [K in keyof ModelRequestTiming]: ModelRequestTiming[K] };

export function buildStreamTiming(
  requestStartedAt: number,
  requestSentAt: number | undefined,
  firstChunkAt: number,
  streamEndedAt: number | undefined,
  decodeStats: StreamDecodeStats | undefined,
): ModelRequestTiming {
  const outputEndedAt = streamEndedAt ?? Date.now();
  const timing: MutableModelRequestTiming = {
    firstTokenLatencyMs: Math.max(0, firstChunkAt - requestStartedAt),
    streamDurationMs: Math.max(0, outputEndedAt - firstChunkAt),
  };
  if (requestSentAt !== undefined) {
    const sentAt = Math.min(Math.max(requestSentAt, requestStartedAt), firstChunkAt);
    timing.requestBuildMs = sentAt - requestStartedAt;
    timing.serverFirstTokenMs = firstChunkAt - sentAt;
  }
  if (decodeStats !== undefined) {
    timing.serverDecodeMs = Math.max(0, decodeStats.serverDecodeMs);
    timing.clientConsumeMs = Math.max(0, decodeStats.clientConsumeMs);
  }
  return timing;
}
