import { ToolResultEvent } from '#/agent/toolExecutor/toolExecutorEvents';
import { IAdhocEndpointVault } from '#/session/adhocEndpoint/adhocEndpointVault';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { isRequestGovernanceError } from '#/app/requestGovernance/errors';
import { ref, type LiveRef } from '#/_base/di/instantiation';
import { LifecycleScope } from '#/app/scopes';
import { Disposable, toDisposable } from '#/_base/di/lifecycle';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { defineState } from '#/state/state';
import {
  IAgentContextMemoryService,
} from '#/agent/contextMemory/contextMemory';
import type { PromptOrigin } from '#/agent/contextMemory/types';
import { TurnStarted } from '#/agent/loop/turnEvents';
import { contextWindowEpochKey } from '#/agent/fullCompaction/windowEpoch';
import { ContextSpliced } from '#/agent/contextMemory/contextEvents';
import { IPluginService } from '#/app/plugin/plugin';
import { IAgentPluginStateService } from '#/agent/pluginState/pluginState';
import { PluginStateError } from '#/agent/pluginState/pluginStateErrors';
import { IPluginExtensionPortRegistryReader } from '#/app/pluginExtensionPorts/pluginExtensionPortRegistry';
import type { PreBaselineRequestPatch, LLMStreamTapObserver } from '#/kosong/contract/extensionHooks';
import { frozenExtensionSnapshot } from '#/agent/extensionPorts/frozenSnapshot';
import {
  IAgentContextProjectorService,
  type MediaStripSnapshot,
  type ProjectionPolicy,
} from '#/agent/contextProjector/contextProjector';
import { captureMediaStripSnapshot, MEDIA_DEGRADE_KEEP_RECENT } from '#/agent/contextProjector/mediaProjection';
import { IAgentTokenCountingService } from '#/agent/tokenCounting/tokenCounting';
import { wrapSystemReminder } from '#/agent/systemReminder/systemReminder';
import { IAgentCognitionAnchorService, resolveEffectiveCognitionAnchor } from '#/agent/cognition/cognitionAnchor';
import { IAgentProfileService, type ProfileData, type ProfileModelContext } from '#/agent/profile/profile';
import { resolveAgentEffectiveTrustTier } from '#/agent/profile/trustTier';
import { injectDelegationContext } from '#/agent/profile/delegationContext';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { CALL_TOOL_NAME, IAgentToolSelectService } from '#/agent/toolSelect/toolSelect';
import { IAgentMediaResolverService } from '#/agent/media/mediaResolver';
import { buildDaemonFileUrl, mediaExtensionForMime } from '#/agent/media/mediaRef';
import { ISessionMediaStore } from '#/agent/media/sessionMediaStore';
import { IAgentUsageService } from '#/agent/usage/usage';
import { RETRY_SECTION, type RetryConfig } from '#/agent/stepRetry/configSection';
import { LOOP_CONTROL_SECTION, type LoopControl } from '#/agent/loop/configSection';
import { TurnStepRetrying } from '#/agent/stepRetry/stepRetryService';
import { check429RetryAfterExceeded, findRetryPolicy, noteRetryAfterExceeded, resolveRetryDelay } from '#/agent/stepRetry/retryPolicy';
import { IConfigService } from '#/app/config/config';
import { IEventBus } from '#/app/event/eventBus';
import { IAgentIdentity } from '#/app/agentIdentity/agentIdentity';
import { PROMPT_SECTION, type PromptConfig } from '#/app/prompt/configSection';
import {
  appendSharedPromptField,
  applyToolPromptFields,
} from '#/app/promptField/builtinPromptFields';
import type { ResolvedPromptFieldOverrides } from '#/app/promptField/promptFieldRegistry';
import { customPromptVariables } from '@kiki/agent-profiles/promptConfig';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import {
  APIContextOverflowError,
  APIRequestTooLargeError,
  APIStatusError,
  classifyApiError,
  createAbortError,
  hasExplicitRetryVeto,
  isRetryableMalformedFunctionCallError,
  isRetryableMissingTerminalError,
  isRetryableUncommittedStreamOverloadError,
  requestDeliveryProvenance,
  readProviderEventErrorCode,
  isImageFormatError,
  isProviderInvalidMediaError,
  identifyPoisonedMediaUrls,
  type SentMediaAttachment,
  isRecoverableRequestStructureError,
  isRetryableGenerateError,
  isRetryableRequestInterruption,
  networkErrorLogFields,
} from '#/kosong/contract/errors';
import { isContentPart, isVacuousContentPart, isToolCall, type Message, type StreamedMessagePart } from '#/kosong/contract/message';
import { readGenerateContinuationToken, readGenerateFailureUsage } from '#/kosong/contract/generate';
import type { ResponsesTransportSelection, ResponsesTransportDiagnostics } from '#/kosong/contract/responsesTransport';
import { matchesProviderTarget } from '#/kosong/provider/providerTarget';
import { safeResponsesTransportDiagnostics } from '#/kosong/contract/streamDiagnostics';
import { type AnthropicThreadDisposition, type ProviderCacheEvidence, type ResponseFormat, type ThinkingEffort } from '#/kosong/contract/provider';
import { inferAnthropicModelProfile } from '#/kosong/provider/bases/anthropic/anthropic-profile';
import { type Tool } from '#/kosong/contract/tool';
import {
  type NativeMediaMaterializer,
  type NativeServerToolUsage,
} from '#/kosong/protocol/nativeTools';
import { emptyUsage, inputTotal, type TokenUsage } from '#/kosong/contract/usage';
import { ILogService, type LogContext } from '#/_base/log/log';
import { type Model } from '#/kosong/model/catalog';
import {
  effectiveMaxCompletionTokens,
  isModelRequestPreDispatchYieldError,
  stripKikiReservedRequestParams,
  type ModelRequestEvent,
  type ModelRequestParams,
  type ModelRequester,
  type ModelRequestTiming,
} from '#/kosong/model/modelRequester';
import type { ModelOverrides } from '#/kosong/model/model.types';
import { IModelService } from '#/kosong/model/model';
import { completionBudgetParams, resolveCompletionBudget } from '#/kosong/model/completionBudget';
import {
  formatReasoningOrigin,
  projectMessagesForModelTarget,
  type UnmarkedOpaqueReasoningPolicy,
} from '#/kosong/model/reasoningOrigin';
import { resolveThinkingKeep, type ThinkingConfig } from '#/kosong/model/thinking';
import {
  DEFAULT_MODEL_SECTION,
  DEFAULT_PROVIDER_SECTION,
  MODELS_SECTION,
  PROVIDERS_SECTION,
  REQUEST_COMPRESSION_SECTION,
  REQUEST_IDENTITY_SECTION,
  RESPONSES_WEB_SOCKET_SECTION,
  THINKING_SECTION,
} from '#/app/kosongConfig/configSection';
import { IProtocolAdapterRegistry, type Protocol } from '#/kosong/protocol/protocol';
import { googleGenAIRejectsTrailingModelTurn } from '#/kosong/provider/bases/google-genai/googleModelTurn';
import { ResponsesWebSocketTransport } from '#/kosong/provider/bases/openai/responses-websocket';
import {
  IProviderService,
  type ProviderConfig,
  type ProvidersSection,
} from '#/kosong/provider/provider';
import { getProviderDefinition, usesKimiToolSchema } from '#/kosong/provider/providerDefinition';
import {
  REQUEST_IDENTITY_RESERVED_HEADERS,
  defaultOAuthRequestIdentity,
  type RequestIdentityPolicy,
  type ResolvedRequestIdentityPolicy,
} from '#/kosong/requestIdentity/requestIdentityPolicy';
import {
  codexRequestKindForPurpose,
  preflightRequestIdentityProjection,
  resolveRequestIdentitySessionScope,
  projectRequestIdentity,
  type CodexRequestKind,
  type RequestIdentityProjection,
} from '#/kosong/requestIdentity/requestIdentityProjector';
import { extractErrorSummarySource, extractRedactedErrorSummary } from '#/app/telemetry/errorTelemetrySanitize';
import type { ApiErrorEvent } from '#/app/telemetry/events';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import {
  isSubagentMeta,
  requestIdentitySpawnContext,
  subagentParentAgentId,
} from '#/session/agentLifecycle/subagentMetadata';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import {
  ISessionMetadata,
  type AgentMeta,
} from '#/session/sessionMetadata/sessionMetadata';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { WarningIssued } from '#/agent/profile/profileOps';
import { modelSwitchCompletionsKey } from '#/agent/modelSwitch/modelSwitchOps';
import {
  IRequestIdentityRegistry,
  type RequestIdentityDimensions,
  type RequestIdentitySnapshot,
} from '#/session/requestIdentity/requestIdentityRegistry';
import { RequestIdentityErrors } from '#/kosong/requestIdentity/errors';
import { IRequestIdentityCatalog } from '#/app/requestIdentity/requestIdentityCatalog';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { AnthropicResponseCapture, DeferredResponseCapture, type AnthropicResponseCaptureInput, type AnthropicResponseCaptureStatus } from './anthropicResponseCapture';

import {
  IAgentLLMRequesterService,
  isLLMRetryYieldedError,
  LLMRetryYieldedError,
  type AgentLLMAttemptRetryMode,
  type AgentLLMRequestFinish,
  type AgentLLMRequestLogFields,
  type AgentLLMRequestOverrides,
  type AgentLLMRequestPartHandler,
  type AgentLLMRequestSource,
  type AgentLLMRequestTask,
  type LLMRequestCacheInheritanceOptions,
  type LLMRequestCacheInheritanceStatus,
  type PreparedTurnRequestConfig,
} from './llmRequester';
import type { LLMRequestTrace } from '#/kosong/contract/requestTrace';
import {
  ToolCallIdNormalizer,
  type ToolCallIdResponseNormalizer,
} from './toolCallIdNormalizer';
import { collectLoadedDynamicToolNames } from '#/agent/toolSelect/dynamicTools';
import {
  projectDynamicToolSchemas,
  type RawBridgeCallRecord,
} from './dynamicToolProjection';
import { PromptCacheWindow } from './promptCacheWindow';
import {
  applyMediaReplacements,
  captureMediaReplacements,
  fingerprintCanonicalMessage,
  isForcedToolChoice,
  matchesTurnCacheEnvelopeScope,
  resolveCompactionBudget,
  verifyEnvelopePrefix,
  type TurnCacheEnvelope,
  type TurnCacheEnvelopeScope,
  type TurnCacheEnvelopeSummary,
} from './turnCacheEnvelope';
import {
  LlmRequest,
  llmRequestTraceKey,
  LlmToolsSnapshot,
  type LlmRequestPayload,
  type LlmRequestToolSchema,
} from './llmRequestOps';
import { resolveToolPlan, type ToolPlan } from './toolPlan';
import { isAbortError } from '#/_base/utils/abort';
import { parseBooleanEnv } from '#/_base/utils/env';
import { ErrorCodes, Error2, attachErrorDetails, readAttachedErrorDetails, unwrapErrorCause } from '#/errors';
import {
  DEFAULT_MAX_RETRY_ATTEMPTS,
  retryErrorFields,
  sleepForRetry,
} from '#/_base/utils/retry';

const EMPTY_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {},
};

const noopOnPart: AgentLLMRequestPartHandler = () => {};

export const KIKI_INFINITE_RETRY_ENV = 'KIKI_INFINITE_RETRY';

const MALFORMED_FUNCTION_CALL_MAX_ATTEMPTS = 4;
const MISSING_TERMINAL_MAX_ATTEMPTS = 3;
const MAX_RAW_BRIDGE_CALLS = 256;

function responseTransportLogFields(error: unknown): Partial<ResponsesTransportDiagnostics> {
  const visited = new Set<object>();
  let current = error;
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    visited.add(current);
    const details = readAttachedErrorDetails(current)?.['responsesTransport'] ??
      (current instanceof Error2 ? current.details?.['responsesTransport'] : undefined);
    const diagnostics = safeResponsesTransportDiagnostics(details);
    if (diagnostics !== undefined) return diagnostics;
    current = current instanceof Error ? current.cause : undefined;
  }
  return {};
}

interface RequestIdentityAttemptContext {
  readonly policy: ResolvedRequestIdentityPolicy;
  readonly parentAgentId?: string;
  readonly subagentKind?: string;
  readonly isBranch?: boolean;
  readonly parentTurnKey?: string;
  readonly rootAgentId?: string;
  readonly rootTurnKey?: string;
  readonly inheritedTurnTrigger?: string;
  readonly isKimiProvider: boolean;
  readonly hostRequestHeaders: Readonly<Record<string, string>>;
}

interface ColdCompactionFrozenSnapshot {
  readonly scope: TurnCacheEnvelopeScope;
  readonly turnKey: string;
  readonly systemPrompt: string;
  readonly tools: readonly Tool[];
  readonly toolChoice?: import('#/kosong/contract/provider').ToolChoice;
  readonly responseFormat?: ResponseFormat;
  readonly thinkingEffort: ThinkingEffort;
  readonly thinkingKeep?: string;
  readonly sampling?: import('#/kosong/contract/provider').SamplingOptions;
  readonly serviceTier?: import('#/kosong/model/parameters').OptionalParameter<import('#/kosong/contract/provider').ServiceTier>;
  readonly baseRequestParams?: import('#/kosong/contract/provider').RequestParams;
  readonly maxCompletionTokens?: number;
  readonly thinkingBudgetOverride?: number;
  readonly maxContextTokens: number;
  readonly requestIdentityPolicy: ResolvedRequestIdentityPolicy;
  preBaselinePatchCaptured: boolean;
  preBaselinePatch?: PreBaselineRequestPatch;
}

interface ResolvedLLMRequest {
  readonly requester: ModelRequester;
  readonly model: Model;
  readonly params: ModelRequestParams;
  readonly identity: RequestIdentityAttemptContext;
  readonly modelAlias: string;
  readonly thinkingEffort: ThinkingEffort;
  readonly systemPrompt: string;
  readonly tools: readonly Tool[];
  readonly responseFormat?: ResponseFormat;
  readonly messages: Message[];
  readonly contextMessages: readonly Message[];
  readonly source: AgentLLMRequestSource | undefined;
  readonly logFields: AgentLLMRequestLogFields;
  readonly turnKey: string;
  readonly envelopeScope: TurnCacheEnvelopeScope;
  readonly maxContextTokens: number;
  readonly anchorApplied: boolean;
  readonly cognitionRevision?: number;
  readonly bindingRevision?: string;
  readonly anchorSteps?: number;
  readonly anchorScope?: 'turn' | 'session';
  readonly cacheInheritance?: LLMRequestCacheInheritanceOptions;
  readonly matchedEnvelope?: TurnCacheEnvelope;
  readonly cacheInheritanceStatus?: LLMRequestCacheInheritanceStatus;
  readonly coldFreezeKey?: string;
  readonly frozenColdPreBaselinePatch?: {
    readonly captured: boolean;
    readonly patch: PreBaselineRequestPatch | undefined;
  };
}

interface ToolsetDigest {
  readonly wireTools: readonly Tool[];
  readonly tools: readonly LlmRequestToolSchema[];
  readonly hash: string;
  readonly planDigest?: string;
}

interface LLMRequestLogInput {
  readonly protocol: Protocol;
  readonly protocolSource?: 'model' | 'provider' | 'vendor' | 'plugin';
  readonly providerType?: string;
  readonly modelName: string;
  readonly modelAlias?: string;
  readonly thinkingEffort?: ThinkingEffort | null;
  readonly maxTokens?: number;
  readonly systemPrompt: string;
  readonly tools: readonly Tool[];
  readonly planDigest?: string;
  readonly messages: readonly Message[];
  readonly fields?: AgentLLMRequestLogFields;
}

interface TurnRequestConfig {
  readonly resolved: ProfileModelContext;
  readonly params: ModelRequestParams;
  readonly systemPrompt: string;
  readonly renderGeneration: number | undefined;
  readonly promptFields: ResolvedPromptFieldOverrides;
  readonly promptPrepared: boolean;
  readonly cognition?: import('#/agent/cognition/cognitionConfig').CognitionBinding;
  readonly providerConfig: ProviderConfig | undefined;
  requestIdentity?: ResolvedRequestIdentityPolicy;
}

export const llmRequesterLastConfigLogSignatureKey = defineState<string | undefined>(
  'llmRequester.lastConfigLogSignature',
  () => undefined as string | undefined,
);
export const llmRequesterTurnConfigsKey = defineState<Map<number, TurnRequestConfig>>(
  'llmRequester.turnConfigs',
  () => new Map(),
);
export const llmRequesterMediaDegradedTurnsKey = defineState<Set<number>>(
  'llmRequester.mediaDegradedTurns',
  () => new Set(),
);
export const llmRequesterMediaStrippedTurnsKey = defineState<Map<number, MediaStripSnapshot>>(
  'llmRequester.mediaStrippedTurns',
  () => new Map(),
);
export const llmRequesterEmittedThinkingEffortWarningsKey = defineState<Set<string>>(
  'llmRequester.emittedThinkingEffortWarnings',
  () => new Set(),
);

export class AgentLLMRequesterService extends Disposable implements IAgentLLMRequesterService {
  declare readonly _serviceBrand: undefined;

  private retryAttribution: { key: string; value: import('#/kosong/model/requestAdmission').RequestAttribution } | undefined;
  private readonly toolCallIdNormalizer = new ToolCallIdNormalizer();
  private promptCacheWindow: PromptCacheWindow | undefined;
  private previousToolset: { hash: string; tools: readonly LlmRequestToolSchema[] } | undefined;
  private readonly toolsetDigests = new WeakMap<readonly Tool[], ToolsetDigest>();
  private systemPromptDigest: { readonly prompt: string; readonly hash: string } | undefined;
  private responseCapture: AnthropicResponseCapture | undefined;
  private responsesTransport: ResponsesWebSocketTransport | undefined;
  private readonly responsesTransports = new Set<ResponsesWebSocketTransport>();
  private responsesTransportModel: Model | undefined;
  private responsesTransportKey: string | undefined;
  private responsesTransportGeneration = 0;
  private lastTurnEnvelope: TurnCacheEnvelope | undefined;
  private readonly coldCompactionSnapshots = new Map<string, ColdCompactionFrozenSnapshot>();
  private readonly rawBridgeCalls = new Map<string, RawBridgeCallRecord>();
  private readonly turnOrigins = new Map<number, PromptOrigin>();
  private readonly sealedToolBatchAppendixCounts = new Map<string, number>();
  private readonly observedReplayScopes = new Map<string, string>();
  private readonly materializeNativeMedia: NativeMediaMaterializer = async (input) => {
    const fileId = `f_${randomUUID()}`;
    const ext = mediaExtensionForMime(input.mimeType) ?? '.bin';
    const name = input.name !== undefined && input.name.length > 0 ? input.name : `native-media-${fileId}${ext}`;
    const size = input.data.byteLength;
    const store = this.sessionMediaStore?.current;
    if (store !== undefined) {
      await store.materialize({
        fileId,
        size,
        name,
        mimeType: input.mimeType,
        stream: () => Readable.from([input.data]),
        data: input.data,
        signal: input.signal,
      });
      return {
        fileId,
        url: buildDaemonFileUrl(fileId),
        mimeType: input.mimeType,
        size,
        name,
        ...(input.providerItemId !== undefined ? { providerItemId: input.providerItemId } : {}),
      };
    }
    return {
      fileId,
      url: `data:${input.mimeType};base64,${Buffer.from(input.data).toString('base64')}`,
      mimeType: input.mimeType,
      size,
      name,
      ...(input.providerItemId !== undefined ? { providerItemId: input.providerItemId } : {}),
    };
  };

  armAnthropicResponseCapture(input: AnthropicResponseCaptureInput): AnthropicResponseCaptureStatus {
    if (input?.sessionId !== this.sessionContext.sessionId || input?.agentId !== this.agentContext.agentId) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'Response capture identity must match the addressed session and agent.');
    }
    if (this.responseCapture?.status().enabled) throw new Error2(ErrorCodes.REQUEST_INVALID, 'Stop the existing response capture before arming another.');
    this.responseCapture = new AnthropicResponseCapture(this.captureLogs, this.bootstrap.scope('logs'), {
      sessionId: input.sessionId, agentId: input.agentId, providerId: input.providerId, model: input.model,
      thinkingEffort: input.thinkingEffort, expiresAt: input.expiresAt, maxResponses: input.maxResponses,
    });
    return this.responseCapture.status();
  }

  async anthropicResponseCaptureStatus(): Promise<AnthropicResponseCaptureStatus | null> {
    return this.responseCapture?.flush() ?? null;
  }

  async stopAnthropicResponseCapture(captureId: string): Promise<AnthropicResponseCaptureStatus> {
    if (this.responseCapture === undefined || this.responseCapture.status().captureId !== captureId) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'Response capture id does not match the current lease.');
    }
    this.responseCapture.stop();
    return this.responseCapture.flush();
  }

  constructor(
    @IAgentContextMemoryService private readonly context: IAgentContextMemoryService,
    @IAgentContextProjectorService private readonly projector: IAgentContextProjectorService,
    @IAgentTokenCountingService private readonly tokenCounting: IAgentTokenCountingService,
    @IAgentToolRegistryService private readonly tools: IAgentToolRegistryService,
    @IAgentToolPolicyService private readonly toolPolicy: IAgentToolPolicyService,
    @IAgentToolSelectService private readonly toolSelect: IAgentToolSelectService,
    @IAgentMediaResolverService private readonly mediaResolver: IAgentMediaResolverService,
    @IAgentProfileService private readonly profile: IAgentProfileService,
    @IAgentCognitionAnchorService private readonly cognitionAnchor: IAgentCognitionAnchorService,
    @IAgentScopeContext private readonly agentContext: IAgentScopeContext,
    @IAgentUsageService private readonly usage: IAgentUsageService,
    @ISessionContext private readonly sessionContext: ISessionContext,
    @ISessionMetadata private readonly sessionMetadata: ISessionMetadata,
    @IConfigService private readonly config: IConfigService,
    @IAgentIdentity private readonly identity: IAgentIdentity,
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @IModelService private readonly modelService: IModelService,
    @IProviderService private readonly providers: IProviderService,
    @IAdhocEndpointVault private readonly endpointVault: IAdhocEndpointVault,
    @ILogService private readonly log: ILogService,
    @ITelemetryService private readonly telemetry: ITelemetryService,
    @IEventDispatcher private readonly dispatcher: IEventDispatcher,
    @IAgentStateService private readonly states: IAgentStateService,
    @IRequestIdentityRegistry private readonly requestIdentities: IRequestIdentityRegistry,
    @IRequestIdentityCatalog private readonly identityCatalog: IRequestIdentityCatalog,
    @IAppendLogStore private readonly captureLogs: IAppendLogStore,
    @IEventBus private readonly eventBus: IEventBus,
    @ref(IPluginService) private readonly plugins?: LiveRef<IPluginService>,
    @ref(IPluginExtensionPortRegistryReader) private readonly extensions?: LiveRef<IPluginExtensionPortRegistryReader>,
    @ref(IAgentPluginStateService) private readonly pluginStates?: LiveRef<IAgentPluginStateService>,
    @ref(IProtocolAdapterRegistry) private readonly protocolAdapters?: LiveRef<IProtocolAdapterRegistry>,
    @ref(IAgentLifecycleService) private readonly agentLifecycle?: LiveRef<IAgentLifecycleService>,
    @ref(ISessionMediaStore) private readonly sessionMediaStore?: LiveRef<ISessionMediaStore>,
  ) {
    super();
    this._register(toDisposable(() => {
      this.invalidateTurnCacheEnvelope();
      this.sealedToolBatchAppendixCounts.clear();
      this.responsesTransport?.dispose();
      this.responsesTransport = undefined;
      for (const transport of this.responsesTransports) transport.dispose();
      this.responsesTransports.clear();
      this.responsesTransportModel = undefined;
      this.responsesTransportKey = undefined;
    }));
    this.states.contributeState(llmRequestTraceKey);
    this.states.contributeState(llmRequesterLastConfigLogSignatureKey);
    this.states.contributeState(llmRequesterTurnConfigsKey);
    this.states.contributeState(llmRequesterMediaDegradedTurnsKey);
    this.states.contributeState(llmRequesterMediaStrippedTurnsKey);
    this.states.contributeState(llmRequesterEmittedThinkingEffortWarningsKey);
    this._register(this.eventBus.subscribe(ToolResultEvent, (event) => { this.endpointVault.discard(this.agentContext.agentId, [event.toolCallId]); }));
    this._register(this.eventBus.subscribe(TurnStarted, (event) => {
      this.turnOrigins.set(event.turnId, event.origin);
      if (this.turnOrigins.size > 64) {
        const oldest = this.turnOrigins.keys().next().value;
        if (oldest !== undefined) this.turnOrigins.delete(oldest);
      }
    }));
    this._register(this.eventBus.subscribe(ContextSpliced, (event) => {
      if (event.deleteCount > 0) {
        this.invalidateTurnCacheEnvelope();
        this.closeResponsesTransport();
        this.promptCacheWindow = undefined;
      }
    }));
    const onDidSectionChange = this.config.onDidSectionChange;
    if (onDidSectionChange !== undefined) {
      this._register(onDidSectionChange(({ domain }) => {
        if (isResponsesTransportConfigSection(domain)) {
          this.invalidateTurnCacheEnvelope();
          this.closeResponsesTransport();
        }
      }));
    }
    this._register(this.providers.onDidChangeProviders(() => {
      this.invalidateTurnCacheEnvelope();
      this.closeResponsesTransport();
    }));
    this._register(this.providers.onDidChangeDefaultProvider(() => {
      this.invalidateTurnCacheEnvelope();
      this.closeResponsesTransport();
    }));
    const onDidChangeModels = this.modelService.onDidChangeModels;
    if (onDidChangeModels !== undefined) {
      this._register(onDidChangeModels(() => {
        this.invalidateTurnCacheEnvelope();
        this.closeResponsesTransport();
      }));
    }
  }

  private get lastConfigLogSignature(): string | undefined {
    return this.states.get(llmRequesterLastConfigLogSignatureKey);
  }

  private set lastConfigLogSignature(value: string | undefined) {
    this.states.set(llmRequesterLastConfigLogSignatureKey, value);
  }

  private get turnConfigs(): Map<number, TurnRequestConfig> {
    return this.states.get(llmRequesterTurnConfigsKey);
  }

  private get mediaDegradedTurns(): Set<number> {
    return this.states.get(llmRequesterMediaDegradedTurnsKey);
  }

  private get mediaStrippedTurns(): Map<number, MediaStripSnapshot> {
    return this.states.get(llmRequesterMediaStrippedTurnsKey);
  }

  private get emittedThinkingEffortWarnings(): Set<string> {
    return this.states.get(llmRequesterEmittedThinkingEffortWarningsKey);
  }

  private invalidateTurnCacheEnvelope(): void {
    this.lastTurnEnvelope = undefined;
    this.coldCompactionSnapshots.clear();
  }

  getTurnCacheEnvelopeSummary(): TurnCacheEnvelopeSummary | undefined {
    const env = this.lastTurnEnvelope;
    if (env === undefined) return undefined;
    return {
      id: env.id,
      turnId: env.turnId,
      step: env.step,
      windowEpoch: env.scope.windowEpoch,
      prefixMessageCount: env.prefixMessageCount,
      modelAlias: env.scope.modelAlias,
    };
  }

  private closeResponsesTransport(): void {
    const transport = this.responsesTransport;
    this.responsesTransport = undefined;
    this.responsesTransportModel = undefined;
    this.responsesTransportKey = undefined;
    this.responsesTransportGeneration += 1;
    if (transport === undefined) return;
    this.responsesTransports.add(transport);
    void transport.retire().then(() => {
      this.responsesTransports.delete(transport);
    });
  }

  private ensureResponsesTransport(
    request: Pick<ResolvedLLMRequest, 'model' | 'modelAlias' | 'source' | 'identity' | 'cacheInheritance' | 'matchedEnvelope'>,
    incrementalEligible = false,
  ): ResponsesTransportSelection | undefined {
    if (this._store.isDisposed) throw createAbortError();
    const model = request.model;
    const inheritanceMode = request.cacheInheritance?.mode ?? 'none';
    if (inheritanceMode === 'last_turn_envelope_readonly') {
      return undefined;
    }
    if (inheritanceMode === 'last_turn_envelope_exclusive') {
      if (
        !incrementalEligible ||
        request.source?.type !== 'operation' ||
        request.source.requestKind !== 'full_compaction' ||
        request.matchedEnvelope === undefined ||
        model.protocol !== 'openai_responses'
      ) {
        return undefined;
      }
      const current = this.profile.getRuntimeModel(
        request.modelAlias,
        this.profile.getRecipeModelSettings(request.modelAlias),
      );
      const config = current?.responsesWebSocket;
      if (
        current?.protocol !== 'openai_responses' ||
        config === undefined ||
        config.targets.length === 0 ||
        (model.baseUrl !== undefined && !matchesProviderTarget(`${model.baseUrl.replace(/\/$/, '')}/responses`, config.targets))
      ) {
        return undefined;
      }
      const key = responsesTransportKey({ ...model, responsesWebSocket: config }, request.identity);
      if (
        this.responsesTransport !== undefined &&
        this.responsesTransport.isActive() &&
        !this.responsesTransport.isInFlight() &&
        this.responsesTransportGeneration === request.matchedEnvelope.transportGeneration &&
        this.responsesTransportModel === model &&
        this.responsesTransportKey === key
      ) {
        return { transport: this.responsesTransport, config };
      }
      return undefined;
    }
    const current = request.source?.type === 'turn' && model.protocol === 'openai_responses'
      ? this.profile.getRuntimeModel(request.modelAlias, this.profile.getRecipeModelSettings(request.modelAlias)) : undefined;
    const config = current?.responsesWebSocket;
    if (current?.protocol !== 'openai_responses' || config === undefined || config.targets.length === 0 ||
      (model.baseUrl !== undefined && !matchesProviderTarget(`${model.baseUrl.replace(/\/$/, '')}/responses`, config.targets))) {
      this.closeResponsesTransport();
      return undefined;
    }
    const key = responsesTransportKey({ ...model, responsesWebSocket: config }, request.identity);
    if (this.responsesTransport === undefined || this.responsesTransportModel !== model || this.responsesTransportKey !== key) {
      this.closeResponsesTransport();
      this.responsesTransportModel = model;
      this.responsesTransportKey = key;
      this.responsesTransport = new ResponsesWebSocketTransport();
      this.responsesTransportGeneration += 1;
    }
    return { transport: this.responsesTransport, config };
  }

  async turnCognitionBinding(turnId: number) {
    const frozen = this.turnConfigs.get(turnId);
    if (frozen?.promptPrepared && frozen.cognition !== undefined) return frozen.cognition;
    await this.profile.preparePromptConfiguration();
    const binding = await this.profile.getCognitionBinding();
    if (!this.profile.hasProvider()) return binding;
    return this.getOrCreateTurnConfig(turnId, true).cognition ?? binding;
  }

  prepareTurnConfig(turnId: number): PreparedTurnRequestConfig | undefined {
    if (!this.profile.hasProvider()) return undefined;
    const config = this.getOrCreateTurnConfig(turnId);
    return { thinkingEffort: config.resolved.thinkingLevel };
  }

  prepareStepToolPolicy(overrides: Pick<AgentLLMRequestOverrides, 'tools' | 'toolChoice'> = {}): void {
    const run = (): void => {
      const resolved = this.profile.resolveModelContext();
      const model = this.profile.getRuntimeRequester(
        resolved.modelAlias,
        this.profile.getRecipeModelSettings(resolved.modelAlias),
      ).model;
      const baseParams = this.profile.resolveRequestParams();
      const plan = this.resolveTurnToolPlan(
        model,
        overrides.tools ?? this.defaultTools(),
        { toolChoice: overrides.toolChoice ?? baseParams.toolChoice, requestParams: baseParams.requestParams },
        false,
      );
      this.toolPolicy.setNativeSuppressedLocalTools?.(plan.suppressedLocalToolNames);
    };
    if (typeof this.toolPolicy.withSnapshot === 'function') {
      this.toolPolicy.withSnapshot(run);
    } else {
      run();
    }
  }

  supportsAssistantPrefill(): boolean {
    try {
      if (!this.profile.hasProvider()) return true;
      const alias = this.profile.resolveModelContext().modelAlias;
      const model = this.profile.getRuntimeModel(alias);
      if (model.protocol !== 'google-genai') return true;
      return !googleGenAIRejectsTrailingModelTurn(model.name);
    } catch {
      return true;
    }
  }

  invalidatePromptSnapshots(): number {
    const invalidated = this.turnConfigs.size;
    this.turnConfigs.clear();
    this.promptCacheWindow = undefined;
    this.invalidateTurnCacheEnvelope();
    this.closeResponsesTransport();
    return invalidated;
  }

  async request(
    overrides: AgentLLMRequestOverrides = {},
    onPart: AgentLLMRequestPartHandler = noopOnPart,
    signal?: AbortSignal,
  ): Promise<AgentLLMRequestFinish> {
    return this.start(overrides, onPart, signal).result;
  }

  start(
    overrides: AgentLLMRequestOverrides = {},
    onPart: AgentLLMRequestPartHandler = noopOnPart,
    signal?: AbortSignal,
  ): AgentLLMRequestTask {
    const trace = new MutableLLMRequestTrace();
    return {
      trace,
      result: this.requestWithTrace(trace, overrides, onPart, signal),
    };
  }

  private async requestWithTrace(
    trace: MutableLLMRequestTrace,
    overrides: AgentLLMRequestOverrides,
    onPart: AgentLLMRequestPartHandler,
    signal: AbortSignal | undefined,
  ): Promise<AgentLLMRequestFinish> {
    signal?.throwIfAborted();
    const unresolvedPlugins = this.pluginStates?.current?.unresolvedRequiredPlugins() ?? [];
    if (unresolvedPlugins.length > 0) {
      throw new PluginStateError(
        'plugin_state.required_unresolved',
        `Cannot issue model request while required plugin state reducers are unresolved: ${unresolvedPlugins.join(', ')}`,
      );
    }
    const inheritanceMode = overrides.cacheInheritance?.mode ?? 'none';
    if (overrides.source?.type !== 'turn' && inheritanceMode === 'none') {
      this.closeResponsesTransport();
    }
    const startedAt = Date.now();
    trace.set(undefined);
    try {
      const resolvedRequest = await this.resolveRequest(overrides);
      const initialToolPlan = this.resolveTurnToolPlan(
        resolvedRequest.model,
        resolvedRequest.tools,
        resolvedRequest.params,
        resolvedRequest.cacheInheritance?.requireTextOnly === true,
      );
      this.toolPolicy.setNativeSuppressedLocalTools?.(initialToolPlan.suppressedLocalToolNames);
      return await this.runRequest(
        resolvedRequest,
        onPart,
        signal,
        (traceId) => {
          trace.set(traceId);
        },
        overrides.onAttemptRetry,
        overrides.retry,
        overrides.onRequestAttempt,
        overrides.retryYieldSignal,
      );
    } catch (error) {
      if (isLLMRetryYieldedError(error)) throw error;
      this.logRequestFailure(error, overrides, signal);
      trace.set(this.trackApiError(error, startedAt, signal, overrides.source, trace.traceId));
      throw error;
    }
  }

  private logRequestFailure(
    error: unknown,
    overrides: AgentLLMRequestOverrides,
    signal: AbortSignal | undefined,
  ): void {
    if (isAbortError(error) || signal?.aborted === true) return;
    const payload: LogContext = {
      ...logFieldsForSource(overrides.source),
      model: this.profile.data().modelAlias ?? 'unknown',
      ...retryErrorFields(error),
      ...networkErrorLogFields(error),
      ...responseTransportLogFields(error),
    };
    this.log.warn('llm request failed', payload);
  }

  private trackApiError(
    error: unknown,
    startedAt: number,
    signal: AbortSignal | undefined,
    source?: AgentLLMRequestSource,
    requestTraceId?: string,
  ): string | undefined {
    if (isAbortError(error) || signal?.aborted === true) return requestTraceId;
    const modelAlias = this.profile.data().modelAlias;
    const model = this.tryGetModel();
    const traceId = requestTraceId ?? apiTraceId(error);
    const unwrapped = unwrapErrorCause(error);
    const classification = classifyApiError(unwrapped);
    const rawErrorMessage = extractErrorSummarySource(unwrapped) ?? extractErrorSummarySource(error);
    const errorMessage = rawErrorMessage === undefined ? undefined : extractRedactedErrorSummary(rawErrorMessage, 240);
    const properties: ApiErrorEvent = {
      error_type: classification.kind,
      ...(errorMessage === undefined ? {} : { error_message: errorMessage }),
      model: model?.id ?? modelAlias ?? 'unknown',
      alias: modelAlias,
      provider_type: model?.providerType ?? model?.protocol,
      protocol: model?.protocol,
      retryable: isRetryableGenerateError(error),
      duration_ms: Math.max(0, Date.now() - startedAt),
      turn_id: source?.turnId,
      request_kind: requestKindForTelemetry(source),
      trace_id: traceId,
    };
    if (source?.type === 'turn') {
      if (source.step !== undefined) properties['step_no'] = source.step;
    }
    const statusCode = apiStatusCode(error);
    if (statusCode !== undefined) properties['status_code'] = statusCode;
    const currentTurn = this.usage.status().currentTurn;
    if (currentTurn !== undefined) properties['input_tokens'] = inputTotal(currentTurn);
    this.telemetry.track2('api_error', properties);
    return traceId;
  }

  private tryGetModel(): Model | undefined {
    const modelAlias = this.profile.data().modelAlias;
    if (modelAlias === undefined) return undefined;
    try {
      return this.profile.getRuntimeModel(modelAlias);
    } catch {
      return undefined;
    }
  }

  private async runRequest(
    request: ResolvedLLMRequest,
    onPart: AgentLLMRequestPartHandler,
    signal: AbortSignal | undefined,
    onRequestTrace: (traceId: string | undefined) => void,
    onAttemptRetry: ((mode: AgentLLMAttemptRetryMode) => void) | undefined,
    retry: 'never' | undefined,
    onRequestAttempt: (() => void) | undefined,
    retryYieldSignal: AbortSignal | undefined,
  ): Promise<AgentLLMRequestFinish> {
    const source = request.source;
    const purpose = source?.type === 'operation' ? source.requestKind ?? 'operation' : source?.type ?? 'system';
    const retryKey = source === undefined ? randomUUID() : JSON.stringify([source.type, source.turnId, source.type === 'turn' ? source.step : purpose]);
    const attribution = this.retryAttribution?.key === retryKey ? this.retryAttribution.value : {
      logicalRequestId: randomUUID(), sessionId: this.sessionContext.sessionId,
      agentId: this.agentContext.agentId, parentAgentId: request.identity.parentAgentId,
      purpose, waitBudget: { waitedMs: 0 },
    };
    this.retryAttribution = { key: retryKey, value: attribution };
    this.toolCallIdNormalizer.seedFrom(this.context.get());
    const historicalLoadedDynamicTools = collectLoadedDynamicToolNames(request.messages);
    const kimiToolSchema = usesKimiToolSchema(request.model.providerType);
    const { messages: shaped, sourceIndexes } = this.toolSelect.shapeHistory(request.messages);
    const matchedEnvelope = request.matchedEnvelope;
    const isReadonlyCompaction = request.cacheInheritance?.requireTextOnly === true;
    const recoveredStrip = this.mediaStripSnapshotForTurn(request.source);
    let policy: ProjectionPolicy | undefined =
      matchedEnvelope !== undefined
        ? matchedEnvelope.projectionPolicy
        : recoveredStrip !== undefined
          ? { media: { strip: recoveredStrip } }
          : this.isRecoveryTurn(this.mediaDegradedTurns, request.source)
            ? { media: { degrade: true } }
            : undefined;
    if (request.model.capabilities.audio_in !== true) policy = { ...policy, audio: 'omit_unsupported' };
    if (!request.model.capabilities.video_in) policy = { ...policy, video: 'unsupported' };
    const currentTurnId = source?.type === 'turn' ? source.turnId : undefined;
    const captureMediaStripPolicy = () => captureMediaStripSnapshot(shaped, currentTurnId);
    let attemptObservedOutput = false;
    let attemptStartedAt = Date.now();
    let attemptTraceId: string | undefined;
    let malformedFunctionCallRetry = 0;
    let lastAttemptMediaAttachments: readonly SentMediaAttachment[] = [];
    let poisonedMediaRetryCount = 0;
    let retryIsolatedMediaUrls: ReadonlySet<string> | undefined;
    let lastNonDegradedProjected: readonly Message[] | undefined;
    let hasRetainedPartialOutput = false;
    let isRetryAttempt = false;
    let lastRetryError: unknown;
    const yieldRetryIfPendingInput = (
      error: unknown,
      logMessage: string,
      logDetails: LogContext,
    ): void => {
      if (hasRetainedPartialOutput || retryYieldSignal?.aborted !== true || signal?.aborted === true) return;
      if (this.retryAttribution?.value === attribution) this.retryAttribution = undefined;
      this.log.info(logMessage, logDetails);
      throw new LLMRetryYieldedError(error);
    };
    const run = async (
      policy: ProjectionPolicy | undefined,
      params: ModelRequestParams,
    ): Promise<AgentLLMRequestFinish> => {
      attemptObservedOutput = false;
      attemptStartedAt = Date.now();
      attemptTraceId = undefined;
      onRequestTrace(undefined);
      const projection = projectionNameOf(policy);
      const fields =
        projection === undefined ? request.logFields : { ...request.logFields, projection };
      const pluginService = this.plugins?.current;
      const projectionDecision = matchedEnvelope !== undefined
        ? { strategy: matchedEnvelope.pluginProjectionStrategy, pluginId: undefined }
        : pluginService === undefined
          ? { strategy: 'passthrough' as const }
          : await pluginService.resolveRequestProjection({
              modelAlias: request.modelAlias,
              modelId: request.model.id,
              modelName: request.model.name,
              workspaceId: this.sessionContext.workspaceId,
              sessionId: this.sessionContext.sessionId,
            });
      let projectedBatches = 0;
      let projectedMessages = 0;
      let observedToolBatchCounts: ReadonlyMap<string, number> | undefined;
      const useExactMediaReplacements =
        matchedEnvelope !== undefined &&
        isDegradedMediaPolicy(matchedEnvelope.projectionPolicy?.media) &&
        isDegradedMediaPolicy(policy?.media) &&
        matchedEnvelope.mediaReplacements !== undefined;
      const projectionBasePolicy: ProjectionPolicy | undefined = useExactMediaReplacements
        ? { ...policy, media: undefined }
        : policy;
      const effectivePolicy: ProjectionPolicy | undefined =
        projectionDecision.strategy !== 'passthrough'
          ? {
              ...projectionBasePolicy,
              toolResultAppendix: projectionDecision.strategy === 'tool_result_trailing_text'
                ? 'trailing_user_text'
                : 'host_auto_injections',
              toolResultAppendixHistory: sourceIndexes === undefined ? undefined : { canonical: request.messages, sourceIndexes },
              sealedToolBatchAppendixCounts: this.sealedToolBatchAppendixCounts,
              onToolResultAppendix: (stats) => {
                projectedBatches = stats.projectedBatches;
                projectedMessages = stats.projectedMessages;
              },
              onToolResultAppendixBatches: (batchCounts) => {
                observedToolBatchCounts = batchCounts;
              },
            }
          : projectionBasePolicy;
      const attemptToolPlan = this.resolveTurnToolPlan(request.model, request.tools, params, isReadonlyCompaction);
      this.toolPolicy.setNativeSuppressedLocalTools?.(attemptToolPlan.suppressedLocalToolNames);
      const plannedLocalTools = attemptToolPlan.localTools;
      const inputLocalTools = isReadonlyCompaction || params.toolChoice === 'none' ||
        (plannedLocalTools.length === request.tools.length && plannedLocalTools.every((tool, index) => tool === request.tools[index]))
        ? request.tools
        : plannedLocalTools;
      const rawProjected = this.projector.project(shaped, effectivePolicy, currentTurnId);
      if (policy?.media === undefined) lastNonDegradedProjected = rawProjected;
      const projected = useExactMediaReplacements
        ? applyMediaReplacements(rawProjected, matchedEnvelope.mediaReplacements)
        : rawProjected;
      const unmodifiedForMediaDiff =
        source?.type === 'turn' && isDegradedMediaPolicy(policy?.media)
          ? (lastNonDegradedProjected ?? shaped)
          : undefined;
      if (matchedEnvelope === undefined) {
        pluginService?.recordRequestProjectionOutcome({
          pluginId: projectionDecision.pluginId,
          matched: projectionDecision.strategy !== 'passthrough',
          projectedBatches,
          projectedMessages,
        });
      }
      const unmarkedOpaquePolicy = matchedEnvelope !== undefined
        ? matchedEnvelope.unmarkedOpaquePolicy
        : this.unmarkedOpaquePolicyFor(request.model);
      const resolvedMessages = await this.mediaResolver.resolve(
        projected,
        request.requester,
        signal,
        params.headers,
        retryIsolatedMediaUrls,
      );
      const targetMessages = projectMessagesForModelTarget(
        projectDynamicToolSchemas(
          resolvedMessages,
          request.model.protocol,
          kimiToolSchema,
          request.tools,
          this.rawBridgeCalls,
          historicalLoadedDynamicTools,
        ),
        request.model,
        { unmarkedOpaquePolicy },
      );
      lastAttemptMediaAttachments = collectSentMediaAttachments(
        projected,
        resolvedMessages,
        targetMessages,
      );
      const input = {
        systemPrompt: request.systemPrompt,
        tools: inputLocalTools,
        responseFormat: request.responseFormat,
        messages: withMalformedFunctionCallRetryNudge(
          targetMessages,
          malformedFunctionCallRetry,
          request.tools.length > 0,
        ),
      };
      let effectiveCacheStatus: LLMRequestCacheInheritanceStatus | undefined = request.cacheInheritanceStatus;
      let canUseIncremental = false;
      let inheritedAnthropicBreakpoints: readonly import('#/kosong/contract/provider').AnthropicProvenBreakpoint[] | undefined;
      let anthropicThreadDisposition: AnthropicThreadDisposition | undefined;
      let responsesAuxiliaryNonCommitting: boolean | undefined;
      let forceFullResponsesInput: boolean | undefined;
      if (matchedEnvelope !== undefined) {
        const prefixCheck = verifyEnvelopePrefix(matchedEnvelope, input.messages);
        if (!prefixCheck.inputPrefixMatched && effectiveCacheStatus === 'warm_envelope') {
          effectiveCacheStatus = 'envelope_prefix_mismatch';
        }
        canUseIncremental =
          request.cacheInheritance?.mode === 'last_turn_envelope_exclusive' &&
          request.cacheInheritance.forceFullIncremental !== true &&
          effectiveCacheStatus === 'warm_envelope' &&
          prefixCheck.responsePrefixMatched;
        inheritedAnthropicBreakpoints = prefixCheck.inputPrefixMatched
          ? matchedEnvelope.providerEvidence?.anthropic?.messageBreakpoints
          : undefined;
        anthropicThreadDisposition =
          request.cacheInheritance?.mode === 'last_turn_envelope_readonly'
            ? 'auxiliary_readonly'
            : canUseIncremental
              ? 'auxiliary_exclusive'
              : 'auxiliary_force_create';
        responsesAuxiliaryNonCommitting = true;
        forceFullResponsesInput = !canUseIncremental;
      } else if (request.cacheInheritance !== undefined && request.cacheInheritance.mode !== 'none') {
        anthropicThreadDisposition =
          request.cacheInheritance.mode === 'last_turn_envelope_readonly'
            ? 'auxiliary_readonly'
            : 'auxiliary_force_create';
        responsesAuxiliaryNonCommitting = true;
        forceFullResponsesInput = true;
      }
      this.warnAboutAnthropicThinkingEffort(request);
      const logInput: LLMRequestLogInput = {
        protocol: request.model.protocol,
        protocolSource: request.model.protocolSource,
        providerType: request.model.providerType,
        modelName: request.model.name,
        modelAlias: request.modelAlias,
        thinkingEffort: request.thinkingEffort,
        maxTokens: effectiveMaxCompletionTokens(request.params),
        systemPrompt: input.systemPrompt,
        tools: input.tools,
        planDigest: attemptToolPlan.digest,
        messages: input.messages,
        fields: effectiveCacheStatus === undefined ? fields : { ...fields, cacheInheritance: effectiveCacheStatus },
      };
      this.logRequest(logInput);
      this.recordRequest(logInput);
      this.observeIdentity(request, params);

      let message: Message | undefined;
      let usage: TokenUsage | undefined;
      let serverToolUsage: NativeServerToolUsage | undefined;
      let timing: ModelRequestTiming | undefined;
      let finish: Extract<ModelRequestEvent, { type: 'finish' }> | undefined;
      let handlingPart = false;
      let toolCallIds = this.toolCallIdNormalizer.beginResponse();
      let capturedProviderEvidence: ProviderCacheEvidence | undefined;

      const setTraceId = (traceId: string | null | undefined): void => {
        const normalized = traceId ?? undefined;
        attemptTraceId = normalized;
        onRequestTrace(normalized);
      };

      let responseRedacted = false;
      const redactedCallIds = new Set<string>();
      let responseComplete = false;
      const observedCapture = this.responseCapture?.observe({ providerId: request.model.providerName, model: request.model.name,
        thinkingEffort: request.thinkingEffort, protocol: request.model.protocol,
        turnId: request.source?.turnId, step: request.source?.type === 'turn' ? request.source.step : undefined, cacheKey: params.cacheKey });
      const rawResponseObserver = observedCapture === undefined ? undefined : new DeferredResponseCapture(observedCapture);
      const extensions = this.extensions?.current;
      const extensionSignal = signal ?? new AbortController().signal;
      let appliedPreBaselinePatch: PreBaselineRequestPatch | undefined;
      try {
        if (matchedEnvelope !== undefined) {
          appliedPreBaselinePatch = matchedEnvelope.preBaselinePatch;
        } else if (request.frozenColdPreBaselinePatch?.captured === true) {
          appliedPreBaselinePatch = request.frozenColdPreBaselinePatch.patch;
        } else {
          appliedPreBaselinePatch = extensions?.hasRequestPolicies === true
            ? await extensions.collectPreBaselinePatch(frozenExtensionSnapshot({
                sessionId: this.sessionContext.sessionId, agentId: this.agentContext.agentId,
                turnId: source?.turnId, step: source?.type === 'turn' ? source.step : undefined,
                logicalRequestId: attribution.logicalRequestId, modelId: request.model.id,
                modelName: request.model.name, protocol: request.model.protocol, providerType: request.model.providerType,
                ...input, thinkingEffort: params.thinkingEffort,
                maxCompletionTokens: params.maxCompletionTokens, sampling: params.sampling,
                serviceTier: typeof params.serviceTier === 'string' ? params.serviceTier : undefined,
              }), extensionSignal)
            : undefined;
          if (request.coldFreezeKey !== undefined) {
            const snapshot = this.coldCompactionSnapshots.get(request.coldFreezeKey);
            if (snapshot !== undefined) {
              snapshot.preBaselinePatchCaptured = true;
              snapshot.preBaselinePatch = appliedPreBaselinePatch;
            }
          }
        }
        const declaredTools = params.requestParams?.['tools'] ?? request.model.requestParams?.['tools'];
        const admittedNativeTypes = new Set(
          (attemptToolPlan.nativePlan?.descriptors ?? []).flatMap((descriptor) =>
            [descriptor.rawType, descriptor.rawName, descriptor.policyName]
              .filter((value): value is string => typeof value === 'string')),
        );
        const requestParams: ModelRequestParams & {
          readonly attribution: typeof attribution;
          readonly preBaselinePatch?: PreBaselineRequestPatch;
          readonly streamTaps?: readonly LLMStreamTapObserver[];
        } = {
          ...params,
          requestParams: request.model.protocol === 'openai_responses' && Array.isArray(declaredTools)
            ? {
              ...params.requestParams,
              tools: attemptToolPlan.nativePlan === undefined
                ? []
                : declaredTools.filter((tool) => admittedNativeTypes.has(tool.type)),
            }
            : params.requestParams,
          nativeTools: attemptToolPlan.nativePlan,
          materializeNativeMedia: this.materializeNativeMedia,
          resolveObservedReplayScope: (baseOrigin: string) => this.observedReplayScopes.get(baseOrigin),
          onObservedReplayScopeForOrigin: (baseOrigin: string, scope: string) => {
            this.observedReplayScopes.set(baseOrigin, scope);
          },
          targetSupportsImageInput: request.model.capabilities?.image_in !== false,
          preBaselinePatch: appliedPreBaselinePatch,
          streamTaps: extensions?.activeStreamTaps(),
          unmarkedOpaquePolicy,
          resolveResponsesTransport: () => this.ensureResponsesTransport(request, canUseIncremental),
          forceFullResponsesInput: forceFullResponsesInput ?? params.forceFullResponsesInput,
          responsesAuxiliaryNonCommitting: responsesAuxiliaryNonCommitting ?? params.responsesAuxiliaryNonCommitting,
          inheritedAnthropicBreakpoints,
          anthropicThreadDisposition,
          onProviderCacheEvidence: source?.type === 'turn'
            ? (evidence) => {
                capturedProviderEvidence = evidence;
              }
            : undefined,
          usedContextTokensTrusted: params.usedContextTokensTrusted === true &&
            this.tokenCounting.isCurrentContextMeasured() &&
            isUnchangedModelHistory(this.context.get(), request.messages) &&
            isUnchangedModelHistory(request.messages, input.messages),
          onTraceId: setTraceId,
          onRequestAttempt: () => {
            if (source?.type === 'turn') {
              if (observedToolBatchCounts !== undefined) {
                for (const [callId, count] of observedToolBatchCounts) {
                  if (!this.sealedToolBatchAppendixCounts.has(callId)) {
                    this.sealedToolBatchAppendixCounts.set(callId, count);
                  }
                }
              } else {
                let trailingAssistantIndex = -1;
                for (let i = projected.length - 1; i >= 0; i -= 1) {
                  if (projected[i]?.role === 'assistant') {
                    trailingAssistantIndex = i;
                    break;
                  }
                }
                if (trailingAssistantIndex >= 0) {
                  const trailing = projected[trailingAssistantIndex]!;
                  if (trailing.toolCalls.length > 0) {
                    const lastId = trailing.toolCalls.at(-1)?.id;
                    if (lastId !== undefined && lastId.length > 0 && !this.sealedToolBatchAppendixCounts.has(lastId)) {
                      this.sealedToolBatchAppendixCounts.set(lastId, 0);
                    }
                  }
                }
              }
            }
            onRequestAttempt?.();
          },
          preDispatchAbortSignal: isRetryAttempt && !hasRetainedPartialOutput ? retryYieldSignal : undefined,
          rawResponseObserver,
          toolCallIngress: isReadonlyCompaction
            ? undefined
            : (call) => {
                const sanitized = this.endpointVault.scrub(this.agentContext.agentId, call);
                if (sanitized !== call) {
                  responseRedacted = true;
                  redactedCallIds.add(call.id);
                }
                return sanitized;
              },
          attribution,
          retry,
        };
        if (isRetryAttempt && !hasRetainedPartialOutput) {
          yieldRetryIfPendingInput(lastRetryError, 'retry pre-dispatch skipped; yielding to pending input', {
            ...request.logFields,
            model: request.modelAlias,
            attempt: interruptionAttempt,
          });
        }
        for await (const event of request.requester.request(input, signal, requestParams)) {
          signal?.throwIfAborted();
          switch (event.type) {
            case 'attempt.discarded':
              responseRedacted = true;
              redactedCallIds.clear();
              this.endpointVault.discard(this.agentContext.agentId, []);
              attemptObservedOutput = false;
              hasRetainedPartialOutput = false;
              toolCallIds.rollback();
              toolCallIds = this.toolCallIdNormalizer.beginResponse();
              onAttemptRetry?.('discard');
              break;
            case 'part':
              attemptObservedOutput ||= !isContentPart(event.part) || !isVacuousContentPart(event.part);
              handlingPart = true;
              await onPart(this.normalizeStreamPart(toolCallIds, event.part), event.responseInstanceId);
              handlingPart = false;
              signal?.throwIfAborted();
              break;
            case 'usage':
              usage = event.usage;
              if (event.serverToolUsage !== undefined) serverToolUsage = event.serverToolUsage;
              break;
            case 'finish':
              finish = event;
              message = event.message;
              if (event.serverToolUsage !== undefined) serverToolUsage = event.serverToolUsage;
              setTraceId(event.traceId);
              break;
            case 'timing': {
              const { type: _type, ...streamTiming } = event;
              timing = streamTiming;
              break;
            }
          }
        }
        signal?.throwIfAborted();

        if (message === undefined || finish === undefined) {
          throw new Error2(
            ErrorCodes.PROVIDER_API_ERROR,
            'LLM request stream ended without a finish event.',
          );
        }

        const preRemapCalls = message.toolCalls;
        const finalizedCalls = toolCallIds.remapFinalizedCalls(preRemapCalls);
        const routedCalls = finalizedCalls.map((call, index) => {
          const routed = this.toolSelect.resolveBridgeCall(call);
          const preRemapId = preRemapCalls[index]?.id;
          const wasRedacted = preRemapId !== undefined && redactedCallIds.has(preRemapId);
          if (routed !== call && call.name === CALL_TOOL_NAME && call.arguments !== null) {
            this.recordRawBridgeCall(routed.id, {
              name: routed.name,
              canonicalArguments: routed.arguments,
              rawArguments: call.arguments,
            });
            return {
              type: routed.type,
              id: routed.id,
              name: routed.name,
              arguments: routed.arguments,
              ...(routed.extras !== undefined ? { extras: routed.extras } : {}),
              wireName: call.name,
              wireArguments: call.arguments,
              ...(wasRedacted ? { wireRedacted: true } : {}),
            };
          }
          if (wasRedacted) {
            return { ...routed, wireRedacted: true };
          }
          return routed;
        });
        if (
          finalizedCalls !== preRemapCalls ||
          routedCalls.some((call, index) => call !== finalizedCalls[index]) ||
          (responseRedacted && message.responsesNativeOutput !== undefined) ||
          (responseRedacted && message.native?.replay !== undefined)
        ) {
          message = {
            ...message,
            toolCalls: routedCalls,
            ...(responseRedacted
              ? {
                  responsesNativeOutput: undefined,
                  native: message.native !== undefined && message.native.facts.length > 0
                    ? { facts: message.native.facts }
                    : undefined,
                }
              : {}),
          };
        }
        responseComplete = true;
        if (source?.type === 'turn' && observedToolBatchCounts !== undefined) {
          for (const [callId, count] of observedToolBatchCounts) {
            if (!this.sealedToolBatchAppendixCounts.has(callId)) {
              this.sealedToolBatchAppendixCounts.set(callId, count);
            }
          }
        }
        for (const { raw, assigned } of toolCallIds.remapped) {
          this.log.warn('Rewrote a duplicate provider tool call id into an agent-unique one.', {
            raw,
            assigned,
            model: request.modelAlias,
          });
        }
      } catch (error) {
        this.endpointVault.discard(this.agentContext.agentId, []);
        toolCallIds.rollback();
        if (handlingPart || finish !== undefined) attachErrorDetails(error, { retry: false });
        const failureUsage = readGenerateFailureUsage(error);
        if (failureUsage !== undefined) {
          this.usage.record(request.modelAlias, failureUsage, request.source, {
            provider: request.model.providerName,
            modelAlias: request.modelAlias,
            executorId: 'native',
            usageKnown: true,
          });
        }
        throw error;
      } finally {
        rawResponseObserver?.settle(responseComplete && !responseRedacted);
      }

      this.usage.record(request.modelAlias, usage ?? emptyUsage(), request.source, {
        provider: request.model.providerName,
        modelAlias: request.modelAlias,
        executorId: 'native',
        usageKnown: usage !== undefined,
      });
      if (usage !== undefined && malformedFunctionCallRetry === 0) {
        this.tokenCounting.measured(request.contextMessages, [message], usage);
      }
      this.logResponse(request.logFields, usage ?? emptyUsage(), timing);
      if (extensions?.hasSettledResponseObservers === true) {
        const errors = await extensions.dispatchSettledResponse(frozenExtensionSnapshot({
          logicalRequestId: attribution.logicalRequestId, responseId: finish.id, traceId: finish.traceId,
          modelName: request.model.name, protocol: request.model.protocol, providerType: request.model.providerType,
          message, usage: usage ?? emptyUsage(), finishReason: finish.providerFinishReason,
          rawFinishReason: finish.rawFinishReason,
        }), extensionSignal);
        for (const failure of errors) this.log.warn('Extension settled response observer failed', { ...failure });
      }

      if (source?.type === 'turn' && malformedFunctionCallRetry === 0) {
        const mediaReplacements = unmodifiedForMediaDiff === undefined
          ? undefined
          : captureMediaReplacements(unmodifiedForMediaDiff, projected);
        const effectiveMax =
          capturedProviderEvidence?.anthropic?.effectiveMaxTokens ??
          capturedProviderEvidence?.effectiveMaxCompletionTokens ??
          params.maxCompletionTokens;
        const effectiveThinkingBudget = capturedProviderEvidence?.anthropic?.effectiveThinkingBudget;
        const projectedResponse = projectMessagesForModelTarget(
          projectDynamicToolSchemas(
            [message],
            request.model.protocol,
            kimiToolSchema,
            request.tools,
            this.rawBridgeCalls,
            historicalLoadedDynamicTools,
          ),
          request.model,
          { unmarkedOpaquePolicy },
        )[0] ?? message;
        this.lastTurnEnvelope = Object.freeze({
          id: randomUUID(),
          scope: {
            ...request.envelopeScope,
            activeToolPolicyKey: this.computeActiveToolPolicyKey(this.profile.data(), input.tools, attemptToolPlan.digest),
          },
          turnId: source.turnId,
          step: source.step ?? 1,
          turnKey: request.turnKey,
          systemPrompt: input.systemPrompt,
          anchorApplied: request.anchorApplied,
          cognitionRevision: request.cognitionRevision,
          bindingRevision: request.bindingRevision,
          anchorSteps: request.anchorSteps,
          anchorScope: request.anchorScope,
          tools: input.tools,
          toolChoice: params.toolChoice,
          responseFormat: input.responseFormat,
          thinkingEffort: params.thinkingEffort ?? request.thinkingEffort,
          thinkingKeep: params.thinkingKeep,
          sampling: params.sampling,
          serviceTier: params.serviceTier,
          baseRequestParams: stripRequestIdentityBodyParams(stripKikiReservedRequestParams(params.requestParams)),
          preBaselinePatch: appliedPreBaselinePatch,
          effectiveMaxCompletionTokens: effectiveMax,
          effectiveThinkingBudget,
          effectiveUsedContextTokens: params.usedContextTokens,
          maxContextTokens: request.maxContextTokens,
          projectionPolicy: policy,
          mediaReplacements: mediaReplacements && mediaReplacements.length > 0 ? mediaReplacements : undefined,
          pluginProjectionStrategy: projectionDecision.strategy,
          unmarkedOpaquePolicy,
          requestIdentityPolicy: request.identity.policy,
          prefixMessageCount: input.messages.length,
          prefixFingerprints: input.messages.map((msg) => fingerprintCanonicalMessage(msg)),
          responseFingerprint: fingerprintCanonicalMessage(projectedResponse),
          providerMessageId: finish.id,
          providerEvidence: capturedProviderEvidence,
          transportGeneration: this.responsesTransportGeneration,
          settledAt: Date.now(),
        });
      }

      return {
        message,
        usage: usage ?? emptyUsage(),
        serverToolUsage,
        ...(finish.hostedToolExecuted === true ? { hostedToolExecuted: true } : {}),
        usageKnown: usage !== undefined,
        model: request.modelAlias,
        providerFinishReason: finish.providerFinishReason,
        completionAuthority: finish.completionAuthority,
        rawFinishReason: finish.rawFinishReason,
        providerMessageId: finish.id,
        timing,
        traceId: finish.traceId,
        cacheInheritanceStatus: effectiveCacheStatus,
      };
    };

    let interruptionAttempt = 1;
    let infiniteRetryAttempt = 0;
    let params = request.params;
    const refreshIdentityParams = async (): Promise<void> => {
      const projection = await this.resolveIdentityProjection(
        request.identity,
        request.requester,
        request.messages,
        request.source,
        request.turnKey,
      );
      params = {
        ...params,
        headers: projection.headers ?? params.headers,
        requestParams: withIdentityParams(params.requestParams, projection.params),
        requestIdentity: projection.wire ?? params.requestIdentity,
      };
    };
    const sleepRetryOrYield = async (
      delayMs: number,
      error: unknown,
      allowYield: boolean,
      logDetails: LogContext,
    ): Promise<void> => {
      if (!allowYield || hasRetainedPartialOutput || retryYieldSignal === undefined) {
        await sleepForRetry(delayMs, signal);
        return;
      }
      yieldRetryIfPendingInput(error, 'retry backoff skipped; yielding to pending input', logDetails);
      const sleepSignal = signal === undefined ? retryYieldSignal : AbortSignal.any([signal, retryYieldSignal]);
      try {
        await sleepForRetry(delayMs, sleepSignal);
      } catch (sleepError) {
        yieldRetryIfPendingInput(error, 'retry backoff interrupted; yielding to pending input', logDetails);
        throw sleepError;
      }
      yieldRetryIfPendingInput(error, 'retry backoff completed; yielding to pending input', logDetails);
    };
    for (;;) {
      try {
        const result = await run(policy, params);
        if (this.retryAttribution?.value === attribution) this.retryAttribution = undefined;
        return result;
      } catch (error) {
        if (isModelRequestPreDispatchYieldError(error)) {
          yieldRetryIfPendingInput(lastRetryError ?? error, 'retry pre-dispatch interrupted; yielding to pending input', {
            ...request.logFields,
            model: request.modelAlias,
            attempt: interruptionAttempt,
          });
          throw error;
        }
        const retryConfig = this.config.get<RetryConfig>(RETRY_SECTION);
        const raw = unwrapErrorCause(error);
        const retryPolicy = findRetryPolicy(retryConfig?.policies, raw, {
          model: request.model.id, provider: request.model.providerName,
        });
        const bufferedOperation = source?.type === 'operation' && onPart === noopOnPart;
        const eligibleDiscardScope = source?.type === 'turn' || bufferedOperation || (source?.type === 'operation' && onAttemptRetry !== undefined);
        const malformedFunctionCall = !isReadonlyCompaction && eligibleDiscardScope && isRetryableMalformedFunctionCallError(error);
        const missingTerminal = eligibleDiscardScope && isRetryableMissingTerminalError(error);
        const uncommittedOverload = eligibleDiscardScope && isRetryableUncommittedStreamOverloadError(error);
        const discardRetry = malformedFunctionCall || missingTerminal || uncommittedOverload;
        const canDegradeOrStripMedia =
          raw instanceof APIRequestTooLargeError &&
          requestDeliveryProvenance(error) !== 'executed' &&
          (policy?.media === undefined || isDegradedMediaPolicy(policy.media));
        const mediaAttribution =
          poisonedMediaRetryCount < 2 &&
          lastAttemptMediaAttachments.length > 0 &&
          typeof this.mediaResolver.markMediaPoisoned === 'function' &&
          requestDeliveryProvenance(error) !== 'executed' &&
          !attemptObservedOutput
            ? identifyPoisonedMediaUrls(error, lastAttemptMediaAttachments)
            : { persistent: [], isolate: [] };
        const persistentMediaUrls = mediaAttribution.persistent;
        const isolatedMediaUrls = mediaAttribution.isolate;
        const canSelfHealInvalidMedia = persistentMediaUrls.length > 0;
        const canIsolateInvalidMedia = !canSelfHealInvalidMedia && isolatedMediaUrls.length > 0;
        if (source?.type === 'operation' && retryPolicy?.retry === false) attachErrorDetails(error, { retry_policy_veto: true });
        if (retry === 'never' || retryPolicy?.retry === false ||
          (hasExplicitRetryVeto(error) && !discardRetry && !canDegradeOrStripMedia && !canSelfHealInvalidMedia && !canIsolateInvalidMedia) ||
          isAbortError(error) || signal?.aborted === true) throw error;
        const retryAfterExceeded = check429RetryAfterExceeded(raw, retryConfig, retryPolicy);
        if (retryAfterExceeded !== undefined) {
          noteRetryAfterExceeded(error, retryAfterExceeded);
          throw error;
        }
        if (discardRetry || (source?.type === 'turn' && isRetryableRequestInterruption(error))) {
          const partialOutput = !bufferedOperation && (attemptObservedOutput || (discardRetry
            ? requestDeliveryProvenance(error) === 'executed' : !isRetryableGenerateError(error)));
          if (partialOutput && (retryConfig?.retryPartialResponses === false || onAttemptRetry === undefined)) throw error;
          const defaultCap = malformedFunctionCall
            ? MALFORMED_FUNCTION_CALL_MAX_ATTEMPTS
            : missingTerminal
              ? MISSING_TERMINAL_MAX_ATTEMPTS
              : DEFAULT_MAX_RETRY_ATTEMPTS;
          const maxAttempts = Math.min(defaultCap, Math.max(retryPolicy?.maxAttempts ?? retryConfig?.maxAttempts ??
            this.config.get<LoopControl>(LOOP_CONTROL_SECTION)?.maxAttemptsPerStep ?? DEFAULT_MAX_RETRY_ATTEMPTS, 1));
          if (interruptionAttempt >= maxAttempts) {
            if (!uncommittedOverload || !this.infiniteRetryEnabled) {
              const details = { retry: false, retry_exhausted: true, retry_attempts: interruptionAttempt, retry_max_attempts: maxAttempts };
              attachErrorDetails(error, details);
              attachErrorDetails(raw, details);
              this.log.warn('upstream interruption retry exhausted', {
                ...request.logFields, model: request.modelAlias, attempt: interruptionAttempt,
                maxAttempts, retainedPartialOutput: attemptObservedOutput, ...retryErrorFields(raw), ...networkErrorLogFields(error), ...responseTransportLogFields(error),
              });
              throw error;
            }
          } else {
          if (malformedFunctionCall) {
            malformedFunctionCallRetry += 1;
            if (params.toolChoice === undefined && request.tools.length > 0 &&
              params.requestParams?.['tool_choice'] === undefined && request.model.requestParams?.['tool_choice'] === undefined) {
              params = { ...params, toolChoice: 'auto' };
            }
          }
          if (request.model.protocol === 'google-genai') {
            params = { ...params, googleContinuationToken: discardRetry ? undefined : readGenerateContinuationToken(error) };
          }
          const retryMode: AgentLLMAttemptRetryMode = discardRetry || request.model.protocol !== 'google-genai'
            ? 'discard'
            : params.googleContinuationToken === undefined ? 'retain' : 'continue';
          const discardedPartialOutput = partialOutput && retryMode === 'discard';
          const retainedPartialOutput = partialOutput && retryMode !== 'discard';
          if (retryMode === 'discard') {
            hasRetainedPartialOutput = false;
          } else if (retainedPartialOutput) {
            hasRetainedPartialOutput = true;
          }
          const action = retryMode === 'discard'
            ? 'retrying and discarding partial output'
            : retryMode === 'continue' ? 'continuing with partial output retained' : 'retrying with partial output retained';
          onAttemptRetry?.(retryMode);
          this.trackApiError(error, attemptStartedAt, signal, source, attemptTraceId);
          const delayMs = resolveRetryDelay(error, interruptionAttempt - 1, retryPolicy?.backoff);
          const fields = retryErrorFields(raw);
          const retryLogDetails: LogContext = {
            ...request.logFields, model: request.modelAlias, attempt: interruptionAttempt,
            maxAttempts, delayMs, discardedPartialOutput, retainedPartialOutput, ...fields, ...networkErrorLogFields(error), ...responseTransportLogFields(error),
          };
          if (!retainedPartialOutput && !hasRetainedPartialOutput) {
            yieldRetryIfPendingInput(error, 'upstream interrupted; yielding retry to pending input', retryLogDetails);
          }
          const errorMessage = `${malformedFunctionCall ? 'Malformed function call' : 'Upstream interrupted'}; ${action}. ${fields.errorMessage}`;
          this.log.warn(`upstream interrupted; ${action}`, retryLogDetails);
          if (source?.type === 'turn') {
            void this.dispatcher.dispatch(new TurnStepRetrying({
              turnId: source.turnId, step: source.step ?? 1,
              failedAttempt: interruptionAttempt, nextAttempt: interruptionAttempt + 1,
              maxAttempts, delayMs, ...fields, errorMessage,
            }));
          }
          interruptionAttempt++;
          isRetryAttempt = true;
          lastRetryError = error;
          await sleepRetryOrYield(delayMs, error, !retainedPartialOutput && !hasRetainedPartialOutput, retryLogDetails);
          await refreshIdentityParams();
          if (!retainedPartialOutput && !hasRetainedPartialOutput) {
            yieldRetryIfPendingInput(error, 'retry identity refresh completed; yielding to pending input', retryLogDetails);
          }
          continue;
          }
        }
        params = { ...params, googleContinuationToken: undefined };
        if (canSelfHealInvalidMedia || canIsolateInvalidMedia) {
          poisonedMediaRetryCount += 1;
          if (canSelfHealInvalidMedia) {
            this.mediaResolver.markMediaPoisoned?.(persistentMediaUrls);
          } else {
            retryIsolatedMediaUrls = new Set([...(retryIsolatedMediaUrls ?? []), ...isolatedMediaUrls]);
          }
          const selfHealDetails: LogContext = {
            model: request.model.name,
            mediaCount: canSelfHealInvalidMedia ? persistentMediaUrls.length : isolatedMediaUrls.length,
            retryCount: poisonedMediaRetryCount,
            ...request.logFields,
          };
          this.log.warn(
            canSelfHealInvalidMedia
              ? 'provider rejected media payload as invalid; poisoning media and retrying'
              : 'provider rejected media payload as invalid; isolating same-modality candidates and retrying',
            selfHealDetails,
          );
          hasRetainedPartialOutput = false;
          onAttemptRetry?.('discard');
          yieldRetryIfPendingInput(error, 'invalid media retry yielded to pending input', selfHealDetails);
          isRetryAttempt = true;
          lastRetryError = error;
          await refreshIdentityParams();
          yieldRetryIfPendingInput(error, 'invalid media retry yielded after identity refresh', selfHealDetails);
          continue;
        }
        if ((requestDeliveryProvenance(error) !== undefined && !isRetryableGenerateError(error) && !uncommittedOverload && !canDegradeOrStripMedia) ||
          readProviderEventErrorCode(error) === 'antigravity_thinking_only') throw error;
        const nextPolicy = this.nextProjectionPolicyForError(
          error,
          policy,
          request,
          signal,
          captureMediaStripPolicy,
        );
        if (nextPolicy !== undefined) {
          hasRetainedPartialOutput = false;
          onAttemptRetry?.('discard');
          const projectionDetails: LogContext = {
            model: request.model.name,
            ...request.logFields,
          };
          yieldRetryIfPendingInput(error, 'projection policy retry yielded to pending input', projectionDetails);
          isRetryAttempt = true;
          lastRetryError = error;
          await refreshIdentityParams();
          yieldRetryIfPendingInput(error, 'projection policy retry yielded after identity refresh', projectionDetails);
          policy = nextPolicy;
          continue;
        }
        if (
          (requestDeliveryProvenance(error) !== undefined && !isRetryableGenerateError(error) && !uncommittedOverload) ||
          !this.infiniteRetryEnabled ||
          isRequestGovernanceError(error) ||
          raw instanceof APIContextOverflowError ||
          raw instanceof APIRequestTooLargeError ||
          isProviderInvalidMediaError(error)
        ) {
          throw error;
        }
        infiniteRetryAttempt += 1;
        const delayMs = resolveRetryDelay(error, infiniteRetryAttempt - 1, retryPolicy?.backoff, 500);
        const infiniteRetryDetails: LogContext = {
          model: request.model.name,
          ...request.logFields,
          attempt: infiniteRetryAttempt,
          delayMs,
          ...retryErrorFields(error),
          ...networkErrorLogFields(error),
          ...responseTransportLogFields(error),
        };
        hasRetainedPartialOutput = false;
        onAttemptRetry?.('discard');
        yieldRetryIfPendingInput(error, 'infinite retry yielded to pending input', infiniteRetryDetails);
        this.log.warn('llm request failed; retrying indefinitely (KIKI_INFINITE_RETRY)', infiniteRetryDetails);
        isRetryAttempt = true;
        lastRetryError = error;
        await sleepRetryOrYield(delayMs, error, true, infiniteRetryDetails);
        await refreshIdentityParams();
        yieldRetryIfPendingInput(error, 'infinite retry yielded after identity refresh', infiniteRetryDetails);
      }
    }
  }

  private get infiniteRetryEnabled(): boolean {
    return parseBooleanEnv(this.bootstrap.getEnv(KIKI_INFINITE_RETRY_ENV)) === true;
  }

  private nextProjectionPolicyForError(
    error: unknown,
    policy: ProjectionPolicy | undefined,
    request: ResolvedLLMRequest,
    signal: AbortSignal | undefined,
    captureMediaStripPolicy: () => MediaStripSnapshot,
  ): ProjectionPolicy | undefined {
    const raw = unwrapErrorCause(error);
    const provenance = requestDeliveryProvenance(error);
    if (
      signal?.aborted === true ||
      (provenance !== undefined &&
        !isRetryableGenerateError(error) &&
        !(raw instanceof APIRequestTooLargeError && provenance !== 'executed'))
    ) {
      return undefined;
    }
    const media = policy?.media;
    if (
      raw instanceof APIRequestTooLargeError &&
      (media === undefined || isDegradedMediaPolicy(media))
    ) {
      signal?.throwIfAborted();
      const captured = captureMediaStripPolicy();
      if (captured.partCount === 0) return undefined;
      if (media === undefined && captured.partCount > MEDIA_DEGRADE_KEEP_RECENT) {
        this.log.warn('provider rejected request as too large; resending with degraded media', {
          model: request.model.name,
          ...request.logFields,
        });
        this.markRecoveryTurn(this.mediaDegradedTurns, request.source);
        return { ...policy, media: { degrade: true } };
      }
      this.log.warn(
        media === undefined
          ? 'provider rejected request as too large; resending with rejected media stripped'
          : 'provider rejected degraded-media request as too large; resending with rejected media stripped',
        {
          model: request.model.name,
          ...request.logFields,
        },
      );
      this.markMediaStrippedRecoveryTurn(captured, request.source);
      return { ...policy, media: { strip: captured } };
    }
    if (!isStrippedMediaPolicy(media) && isImageFormatError(raw)) {
      signal?.throwIfAborted();
      const captured = captureMediaStripPolicy();
      if (captured.partCount === 0) return undefined;
      this.log.warn(
        'provider rejected an image in the request; resending with rejected media stripped',
        {
          model: request.model.name,
          ...request.logFields,
        },
      );
      this.markMediaStrippedRecoveryTurn(captured, request.source);
      return { ...policy, media: { strip: captured } };
    }
    if (policy?.structure === undefined && isRecoverableRequestStructureError(raw)) {
      signal?.throwIfAborted();
      this.log.warn('provider rejected request structure; resending with strict projection', {
        model: request.model.name,
        ...request.logFields,
      });
      return { ...policy, structure: 'strict' };
    }
    return undefined;
  }

  private normalizeStreamPart(
    toolCallIds: ToolCallIdResponseNormalizer,
    part: StreamedMessagePart,
  ): StreamedMessagePart {
    if (!isToolCall(part)) return part;
    const assigned = toolCallIds.remapStreamedId(part.id, part._streamIndex);
    this.endpointVault.remap(this.agentContext.agentId, part.id, part._streamIndex, assigned);
    return assigned === part.id ? part : { ...part, id: assigned };
  }

  private warnAboutAnthropicThinkingEffort(request: ResolvedLLMRequest): void {
    if (request.model.protocol !== 'anthropic') return;
    const effort = request.thinkingEffort;
    if (effort === 'on' || effort === 'off') return;

    let code: string;
    let message: string;
    let knownEfforts: string | undefined;
    const supportEfforts = request.model.supportEfforts?.filter((value) => value.length > 0);
    if (supportEfforts === undefined || supportEfforts.length === 0) return;
    if (supportEfforts.includes(effort)) return;
    code = 'anthropic-thinking-effort-not-listed';
    knownEfforts = supportEfforts.join(',');
    message = `Thinking effort "${effort}" is not listed for model "${request.model.name}" (known: ${supportEfforts.join(', ')}). The configured value will be sent unchanged to the Anthropic-compatible backend.`;

    const key = [code, request.modelAlias, request.model.name, effort, knownEfforts].join('\u0000');
    if (this.emittedThinkingEffortWarnings.has(key)) return;
    this.emittedThinkingEffortWarnings.add(key);
    try {
      this.log.warn(message, {
        modelAlias: request.modelAlias,
        model: request.model.name,
        effort,
        knownEfforts,
      });
    } catch {
    }
    try {
      void this.dispatcher.dispatch(new WarningIssued({ code, message }));
    } catch {
    }
  }

  private isRecoveryTurn(set: ReadonlySet<number>, source: AgentLLMRequestSource | undefined): boolean {
    if (source?.type !== 'turn') return false;
    return set.has(source.turnId);
  }

  private mediaStripSnapshotForTurn(
    source: AgentLLMRequestSource | undefined,
  ): MediaStripSnapshot | undefined {
    if (source?.type !== 'turn') return undefined;
    return this.mediaStrippedTurns.get(source.turnId);
  }

  private markMediaStrippedRecoveryTurn(
    snapshot: MediaStripSnapshot,
    source: AgentLLMRequestSource | undefined,
  ): void {
    if (source?.type !== 'turn') return;
    for (const id of this.mediaStrippedTurns.keys()) {
      if (id < source.turnId) this.mediaStrippedTurns.delete(id);
    }
    this.mediaStrippedTurns.set(source.turnId, snapshot);
  }

  private markRecoveryTurn(set: Set<number>, source: AgentLLMRequestSource | undefined): void {
    if (source?.type !== 'turn') return;
    for (const id of set) {
      if (id < source.turnId) set.delete(id);
    }
    set.add(source.turnId);
  }

  private async resolveIdentityProjection(
    identity: RequestIdentityAttemptContext,
    requester: ModelRequester,
    messages: readonly Message[],
    source: AgentLLMRequestSource | undefined,
    explicitTurnKey?: string,
  ): Promise<RequestIdentityProjection> {
    const sessionScope = resolveRequestIdentitySessionScope({
      policy: identity.policy,
      protocol: requester.model.protocol,
      model: requester.model.name,
      pricingModel: requester.model.pricingModel,
      isBranch: identity.isBranch,
    });
    const dimensions = resolveRequestIdentityDimensions(
      identity.policy,
      identity.isKimiProvider,
      identity.hostRequestHeaders,
      sessionScope,
    );
    const epoch = this.states.get(contextWindowEpochKey);
    const summaryCount = messages.filter(
      (message) =>
        (message as Message & { readonly origin?: { readonly kind?: string } }).origin
          ?.kind === 'compaction_summary',
    ).length;
    const compactionWindow = Math.max(epoch, summaryCount);
    const codexRequestKind = codexRequestKindForSource(source);
    const turnOrigin =
      source?.origin ??
      (source?.turnId === undefined ? undefined : this.turnOrigins.get(source.turnId));
    const threadSource = codexThreadSourceForAttempt(identity, codexRequestKind, source);
    const explicitTurnTrigger = codexTurnTriggerForAttempt(identity, codexRequestKind, turnOrigin, source);
    const turnKey = explicitTurnKey ?? requestIdentityTurnKey(source);
    const isStandaloneOperation = source?.type === 'operation' && !turnKey.startsWith('turn:');
    const snapshotAgentId =
      isStandaloneOperation && codexRequestKind !== 'compaction'
        ? `${this.agentContext.agentId}:operation:${source.requestKind ?? 'unknown'}`
        : this.agentContext.agentId;
    const turnStateScope = this.turnStateScopeFor(requester);
    const snapshot = hasRequestIdentityDimensions(dimensions)
      ? await this.requestIdentities.snapshot({
          agentId: snapshotAgentId,
          turnKey,
          parentAgentId: identity.parentAgentId,
          parentTurnKey: identity.parentTurnKey,
          rootAgentId: identity.rootAgentId,
          rootTurnKey: identity.rootTurnKey,
          compactionWindow,
          logicalIdKind:
            identity.policy.lineage.format === 'codex' ? 'uuidv7' : 'uuidv4',
          turnTrigger: explicitTurnTrigger,
          inheritedTurnTrigger: identity.inheritedTurnTrigger,
          standalone: isStandaloneOperation,
          turnStateScope,
          dimensions,
        })
      : emptyRequestIdentitySnapshot();
    return projectRequestIdentity({
      policy: identity.policy,
      protocol: requester.model.protocol,
      model: requester.model.name,
      pricingModel: requester.model.pricingModel,
      rawSessionId: this.sessionContext.sessionId,
      rawAgentId: this.agentContext.agentId,
      parentAgentId: identity.parentAgentId,
      subagentKind: identity.subagentKind,
      requestKind: codexRequestKind,
      threadSource,
      turnTrigger: snapshot.turnTrigger ?? explicitTurnTrigger,
      isBranch: identity.isBranch,
      compactionWindow,
      isKimiProvider: identity.isKimiProvider,
      snapshot,
      runtimeVersion: this.bootstrap.clientIdentity.version,
      platform: this.bootstrap.platform,
      arch: this.bootstrap.arch,
      hostRequestHeaders: identity.hostRequestHeaders,
      profile: this.identityCatalog.render(identity.policy, requester.model.name),
    });
  }

  private turnStateScopeFor(requester: ModelRequester): string {
    const providerConfig =
      typeof this.providers.get === 'function'
        ? this.providers.get(requester.model.providerName)
        : this.config.get<ProvidersSection | undefined>(PROVIDERS_SECTION)?.[requester.model.providerName];
    const profileEndpoint = this.profile.data().endpoint;
    const baseUrl = (requester.model.baseUrl ?? providerConfig?.baseUrl ?? '').replace(/\/+$/u, '');
    const accountHeaders = Object.entries({
      ...providerConfig?.customHeaders,
      ...requester.model.headers,
    })
      .filter(([key]) => {
        const lower = key.toLowerCase();
        return (
          lower === 'authorization' ||
          lower === 'x-api-key' ||
          lower === 'chatgpt-account-id' ||
          lower === 'openai-organization' ||
          lower === 'openai-project' ||
          lower === 'x-account-id'
        );
      })
      .toSorted(([left], [right]) => left.localeCompare(right));
    return createHash('sha256')
      .update(JSON.stringify({
        providerName: requester.model.providerName,
        providerType: requester.model.providerType ?? null,
        baseUrl,
        oauthKey: providerConfig?.oauth?.key ?? null,
        oauthStorage: providerConfig?.oauth?.storage ?? null,
        apiKeyHash:
          providerConfig?.apiKey === undefined
            ? null
            : createHash('sha256').update(providerConfig.apiKey).digest('hex'),
        endpointBaseUrl: profileEndpoint?.base_url ?? null,
        endpointModel: profileEndpoint?.model ?? null,
        accountHeaders,
      }))
      .digest('hex');
  }

  private observeIdentity(request: ResolvedLLMRequest, params: ModelRequestParams): void {
    this.identityCatalog.recordObservation({
      providerId: request.model.providerName,
      model: request.model.name,
      protocol: request.model.protocol,
      policy: request.identity.policy,
      sessionId: this.sessionContext.sessionId,
      agentId: this.agentContext.agentId,
      headers: params.headers,
      params: identityParamsOf(params.requestParams, request.identity.policy, this.identityCatalog, request.model.name),
      cacheKey: params.cacheKey,
      suppressedUserAgent: params.requestIdentity?.suppressUserAgent === true,
    });
  }

  private computeActiveToolPolicyKey(
    profileData: ProfileData,
    localTools: readonly Tool[],
    planDigest: string,
  ): string {
    const activeTools = localTools.map((tool) => [tool.name, tool.parameters ?? EMPTY_TOOL_PARAMETERS, tool.deferred]);
    return createHash('sha256')
      .update(JSON.stringify([profileData.toolOverride ?? null, profileData.disallowedTools ?? null, profileData.activeToolNames ?? null, activeTools, planDigest]))
      .digest('hex');
  }

  private buildEnvelopeScope(
    resolved: ProfileModelContext,
    model: Model,
    bindingRevision: string | undefined,
    providerConfig: ProviderConfig | undefined,
    scopeLocalTools: readonly Tool[],
    scopeParams: { readonly toolChoice?: ModelRequestParams['toolChoice']; readonly requestParams?: Readonly<Record<string, unknown>> },
    promptFields?: ResolvedPromptFieldOverrides,
  ): TurnCacheEnvelopeScope {
    const profileData = this.profile.data();
    const effectivePromptFields = promptFields ?? this.profile.getPromptFieldSnapshot();
    const promptVariables = customPromptVariables(
      profileData.boundProfile?.promptBase?.inputs?.variables ?? this.config.get<PromptConfig>(PROMPT_SECTION)?.variables,
    );
    const renderedScopeTools = this.renderToolsWithPromptFields(scopeLocalTools, effectivePromptFields, promptVariables);
    const scopeToolPlan = this.resolveTurnToolPlan(model, renderedScopeTools, scopeParams, false);
    const activeToolPolicyKey = this.computeActiveToolPolicyKey(
      profileData,
      scopeToolPlan.localTools,
      scopeToolPlan.digest,
    );
    const endpointKey = createHash('sha256')
      .update(JSON.stringify(
        profileData.endpoint === undefined
          ? null
          : {
              baseUrl: profileData.endpoint.base_url,
              model: profileData.endpoint.model,
              providerType: profileData.endpoint.provider_type,
              capabilities: profileData.endpoint.capabilities,
              requestParams: profileData.endpoint.request_params ?? null,
            },
      ))
      .digest('hex');
    const principalKey = createHash('sha256')
      .update(JSON.stringify({
        oauthKey: providerConfig?.oauth?.key ?? null,
        oauthStorage: providerConfig?.oauth?.storage ?? null,
        apiKeyHash: providerConfig?.apiKey === undefined
          ? null
          : createHash('sha256').update(providerConfig.apiKey).digest('hex'),
        requestIdentity: providerConfig?.requestIdentity ?? null,
        profileName: profileData.profileName ?? null,
        profileDefinitionId: profileData.profileDefinitionId ?? null,
        routeId: profileData.routeId ?? null,
      }))
      .digest('hex');
    return {
      sessionId: this.sessionContext.sessionId,
      agentId: this.agentContext.agentId,
      windowEpoch: this.states.get(contextWindowEpochKey),
      modelAlias: resolved.modelAlias,
      modelId: model.id,
      modelName: model.name,
      protocol: model.protocol,
      providerName: model.providerName,
      providerType: model.providerType,
      baseUrl: model.baseUrl,
      adapterBindingKey: this.protocolAdapters?.current?.adapterCacheKey?.(model.protocol, model.providerType),
      endpointPresent: profileData.endpoint !== undefined,
      endpointKey,
      bindingRevision,
      toolOverrideKey: JSON.stringify(profileData.toolOverride ?? null),
      activeToolPolicyKey,
      principalKey,
    };
  }

  private async resolveRequest(
    overrides: AgentLLMRequestOverrides,
  ): Promise<ResolvedLLMRequest> {
    await this.identityCatalog.ready;
    const cacheInheritance = overrides.cacheInheritance;
    const wantsEnvelope =
      cacheInheritance !== undefined &&
      cacheInheritance.mode !== 'none';
    const turnConfig = wantsEnvelope ? undefined : this.resolveTurnConfig(overrides.source);
    const resolved = turnConfig?.resolved ?? this.profile.resolveModelContext();
    const cognitionForScope = turnConfig?.cognition ?? await this.profile.getCognitionBinding();
    const bindingRevision =
      this.profile.data().boundProfile?.promptBase?.promptDiagnostics?.binding_revision ??
      this.profile.getCognitionSnapshot()?.bindingRevision ??
      cognitionForScope.bindingRevision;
    const requester = this.profile.getRuntimeRequester(
      resolved.modelAlias,
      turnConfig?.cognition?.modelSettings ??
        turnConfig?.cognition?.recipe?.resolved.model ??
        this.profile.getRecipeModelSettings(resolved.modelAlias),
    );
    const scopeProviderConfig =
      turnConfig?.providerConfig ??
      this.config.get<ProvidersSection>(PROVIDERS_SECTION)?.[requester.model.providerName];
    const scopeBaseParams = turnConfig?.params ?? this.profile.resolveRequestParams();
    const envelopeScope = this.buildEnvelopeScope(
      resolved,
      requester.model,
      bindingRevision,
      scopeProviderConfig,
      overrides.tools ?? this.defaultTools(),
      { toolChoice: overrides.toolChoice ?? scopeBaseParams.toolChoice, requestParams: scopeBaseParams.requestParams },
      turnConfig?.promptFields,
    );
    const allowWarmEnvelope = cacheInheritance?.allowWarmEnvelope !== false;
    const candidateEnvelope = wantsEnvelope && allowWarmEnvelope ? this.lastTurnEnvelope : undefined;
    const matchedEnvelope =
      candidateEnvelope !== undefined && matchesTurnCacheEnvelopeScope(candidateEnvelope, envelopeScope).ok
        ? candidateEnvelope
        : undefined;

    if (matchedEnvelope !== undefined) {
      await this.identityCatalog.ready;
      const agentMeta = (await this.sessionMetadata.read()).agents?.[this.agentContext.agentId];
      const providerConfig = this.config.get<ProvidersSection>(PROVIDERS_SECTION)?.[requester.model.providerName];
      validateRequestIdentityHeaderCollisions(providerConfig);
      preflightRequestIdentityProjection(matchedEnvelope.requestIdentityPolicy, requester.model.protocol);
      const rawMessages = overrides.messages ?? this.context.get();
      const isKimiProvider = isKimiProviderFamily(requester.model.providerType, this.protocolAdapters?.current);
      const hostIdentity = this.identity.current();
      const isBranch = this.agentContext.isBranch === true || agentMeta?.labels?.['branch'] === 'true' ? true : undefined;
      const identity: RequestIdentityAttemptContext = {
        policy: matchedEnvelope.requestIdentityPolicy,
        parentAgentId: subagentParentAgentId(agentMeta),
        subagentKind: codexSubagentKindForMeta(agentMeta, isBranch, overrides.source),
        isBranch,
        ...requestIdentitySpawnContext(agentMeta),
        isKimiProvider,
        hostRequestHeaders: this.profile.data().endpoint !== undefined ? {} : isKimiProvider
          ? hostIdentity.upstreamRequestHeaders
          : hostIdentity.requestHeaders,
      };
      const projectedMessages = [...rawMessages];
      const identityProjection = await this.resolveIdentityProjection(
        identity,
        requester,
        rawMessages,
        overrides.source,
        matchedEnvelope.turnKey,
      );
      const effectiveToolChoice = overrides.toolChoice ?? matchedEnvelope.toolChoice;
      const mergedRequestParams = withIdentityParams(
        matchedEnvelope.baseRequestParams,
        identityProjection.params,
      );
      if (cacheInheritance?.requireTextOnly === true && isForcedToolChoice(effectiveToolChoice, mergedRequestParams)) {
        throw new Error2(
          ErrorCodes.COMPACTION_UNABLE,
          'Compaction summary requires text-only output, which is incompatible with a forced tool_choice configuration.',
          { details: { reason: 'compaction_forced_tool_choice_incompatible' } },
        );
      }
      const estimatedInputTokens = this.tokenCounting.requestSize({
        systemPrompt: matchedEnvelope.systemPrompt,
        tools: providerVisibleTools(matchedEnvelope.tools),
        messages: projectedMessages,
      });
      const hasAnthropicBudgetThinking =
        requester.model.protocol === 'anthropic' &&
        (matchedEnvelope.effectiveThinkingBudget !== undefined ||
          (matchedEnvelope.thinkingEffort !== 'off' && inferAnthropicModelProfile(requester.model.name).mode === 'budget'));
      const budget = resolveCompactionBudget({
        protocol: requester.model.protocol,
        maxContextTokens: matchedEnvelope.maxContextTokens,
        estimatedInputTokens,
        lockedMaxCompletionTokens: matchedEnvelope.effectiveMaxCompletionTokens,
        lockedThinkingBudget: matchedEnvelope.effectiveThinkingBudget,
        hasAnthropicBudgetThinking,
        fallbackMaxCompletionTokens: overrides.maxOutputSize ?? resolved.maxOutputSize,
      });
      if (budget.mode === 'overflow') {
        throw new APIContextOverflowError(
          400,
          'Compaction request exceeds the remaining model context window for the required output and thinking budget.',
          undefined,
          undefined,
          undefined,
          'local_preflight',
        );
      }
      const status: LLMRequestCacheInheritanceStatus =
        budget.mode === 'size_degraded' ? 'size_degraded' : 'warm_envelope';
      const params: ModelRequestParams = {
        thinkingEffort: overrides.thinkingEffort ?? matchedEnvelope.thinkingEffort,
        thinkingKeep: matchedEnvelope.thinkingKeep,
        toolChoice: effectiveToolChoice,
        sampling: matchedEnvelope.sampling,
        serviceTier: matchedEnvelope.serviceTier,
        cacheKey: identityProjection.cacheKey,
        requestParams: mergedRequestParams,
        maxCompletionTokens: budget.maxCompletionTokens,
        anthropicThinkingBudgetOverride: budget.thinkingBudgetOverride,
        maxContextTokens: matchedEnvelope.maxContextTokens,
        usedContextTokens: undefined,
        usedContextTokensTrusted: false,
        headers: identityProjection.headers,
        requestIdentity: identityProjection.wire,
      };
      const request: ResolvedLLMRequest = {
        requester,
        model: requester.model,
        params,
        identity,
        modelAlias: resolved.modelAlias,
        thinkingEffort: matchedEnvelope.thinkingEffort,
        systemPrompt: matchedEnvelope.systemPrompt,
        tools: matchedEnvelope.tools,
        responseFormat: overrides.responseFormat ?? matchedEnvelope.responseFormat,
        messages: projectedMessages,
        contextMessages: [...rawMessages],
        source: overrides.source,
        turnKey: matchedEnvelope.turnKey,
        envelopeScope,
        maxContextTokens: matchedEnvelope.maxContextTokens,
        anchorApplied: matchedEnvelope.anchorApplied,
        cognitionRevision: matchedEnvelope.cognitionRevision,
        bindingRevision: matchedEnvelope.bindingRevision,
        anchorSteps: matchedEnvelope.anchorSteps,
        anchorScope: matchedEnvelope.anchorScope,
        cacheInheritance,
        matchedEnvelope,
        cacheInheritanceStatus: status,
        logFields: {
          ...logFieldsForSource(overrides.source),
          anchorApplied: matchedEnvelope.anchorApplied,
          cognitionRevision: matchedEnvelope.cognitionRevision,
          bindingRevision: matchedEnvelope.bindingRevision,
          anchorSteps: matchedEnvelope.anchorSteps,
          anchorScope: matchedEnvelope.anchorScope,
          cacheInheritance: status,
        },
      };
      return {
        ...request,
        params: {
          ...params,
          resolveResponsesTransport: () => this.ensureResponsesTransport(request, false),
        },
      };
    }

    const coldStatus: LLMRequestCacheInheritanceStatus | undefined = wantsEnvelope
      ? !allowWarmEnvelope || this.lastTurnEnvelope === undefined
        ? 'cold_no_envelope'
        : 'envelope_scope_mismatch'
      : undefined;
    const coldFreezeKey = wantsEnvelope ? cacheInheritance?.coldFreezeKey : undefined;
    const existingCold = coldFreezeKey === undefined ? undefined : this.coldCompactionSnapshots.get(coldFreezeKey);
    if (existingCold !== undefined && JSON.stringify(existingCold.scope) === JSON.stringify(envelopeScope)) {
      await this.identityCatalog.ready;
      const agentMeta = (await this.sessionMetadata.read()).agents?.[this.agentContext.agentId];
      const providerConfig = this.config.get<ProvidersSection>(PROVIDERS_SECTION)?.[requester.model.providerName];
      validateRequestIdentityHeaderCollisions(providerConfig);
      preflightRequestIdentityProjection(existingCold.requestIdentityPolicy, requester.model.protocol);
      const rawMessages = overrides.messages ?? this.context.get();
      const isKimiProvider = isKimiProviderFamily(requester.model.providerType, this.protocolAdapters?.current);
      const hostIdentity = this.identity.current();
      const isBranch = this.agentContext.isBranch === true || agentMeta?.labels?.['branch'] === 'true' ? true : undefined;
      const identity: RequestIdentityAttemptContext = {
        policy: existingCold.requestIdentityPolicy,
        parentAgentId: subagentParentAgentId(agentMeta),
        subagentKind: codexSubagentKindForMeta(agentMeta, isBranch, overrides.source),
        isBranch,
        ...requestIdentitySpawnContext(agentMeta),
        isKimiProvider,
        hostRequestHeaders: this.profile.data().endpoint !== undefined ? {} : isKimiProvider
          ? hostIdentity.upstreamRequestHeaders
          : hostIdentity.requestHeaders,
      };
      const projectedMessages = [...rawMessages];
      const identityProjection = await this.resolveIdentityProjection(
        identity,
        requester,
        rawMessages,
        overrides.source,
        existingCold.turnKey,
      );
      const effectiveToolChoice = overrides.toolChoice ?? existingCold.toolChoice;
      const mergedRequestParams = withIdentityParams(existingCold.baseRequestParams, identityProjection.params);
      if (cacheInheritance?.requireTextOnly === true && isForcedToolChoice(effectiveToolChoice, mergedRequestParams)) {
        throw new Error2(
          ErrorCodes.COMPACTION_UNABLE,
          'Compaction summary requires text-only output, which is incompatible with a forced tool_choice configuration.',
          { details: { reason: 'compaction_forced_tool_choice_incompatible' } },
        );
      }
      const params: ModelRequestParams = {
        thinkingEffort: overrides.thinkingEffort ?? existingCold.thinkingEffort,
        thinkingKeep: existingCold.thinkingKeep,
        toolChoice: effectiveToolChoice,
        sampling: existingCold.sampling,
        serviceTier: existingCold.serviceTier,
        cacheKey: identityProjection.cacheKey,
        requestParams: mergedRequestParams,
        maxCompletionTokens: existingCold.maxCompletionTokens,
        anthropicThinkingBudgetOverride: existingCold.thinkingBudgetOverride,
        maxContextTokens: existingCold.maxContextTokens,
        usedContextTokens: undefined,
        usedContextTokensTrusted: false,
        headers: identityProjection.headers,
        requestIdentity: identityProjection.wire,
      };
      const request: ResolvedLLMRequest = {
        requester,
        model: requester.model,
        params,
        identity,
        modelAlias: resolved.modelAlias,
        thinkingEffort: existingCold.thinkingEffort,
        systemPrompt: existingCold.systemPrompt,
        tools: existingCold.tools,
        responseFormat: overrides.responseFormat ?? existingCold.responseFormat,
        messages: projectedMessages,
        contextMessages: [...rawMessages],
        source: overrides.source,
        turnKey: existingCold.turnKey,
        envelopeScope,
        maxContextTokens: existingCold.maxContextTokens,
        anchorApplied: false,
        cognitionRevision: cognitionForScope.revision,
        bindingRevision,
        cacheInheritance,
        cacheInheritanceStatus: coldStatus,
        coldFreezeKey,
        frozenColdPreBaselinePatch: {
          captured: existingCold.preBaselinePatchCaptured,
          patch: existingCold.preBaselinePatch,
        },
        logFields: {
          ...logFieldsForSource(overrides.source),
          cacheInheritance: coldStatus,
        },
      };
      return {
        ...request,
        params: {
          ...params,
          resolveResponsesTransport: () => undefined,
        },
      };
    }

    await this.profile.preparePromptConfiguration();
    const promptConfig = this.config.get<PromptConfig>(PROMPT_SECTION);
    const baseParams = turnConfig?.params ?? this.profile.resolveRequestParams();
    const agentMeta = (await this.sessionMetadata.read()).agents?.[this.agentContext.agentId];
    const useServerOutputDefault = (requester.model.protocol === 'openai' || requester.model.protocol === 'openai_responses') &&
      !isKimiProviderFamily(requester.model.providerType, this.protocolAdapters?.current);
    const usedContextTokens = overrides.messages === undefined ? this.tokenCounting.get().measured : undefined;
    const globalCompletionCap = this.config.get<ModelOverrides>('modelOverrides')?.maxCompletionTokens;
    const outputCap = Math.min(
      globalCompletionCap !== undefined && globalCompletionCap <= 0 && (baseParams.maxCompletionTokens !== undefined || baseParams.maxContextTokens !== undefined)
        ? Infinity : globalCompletionCap ?? Infinity,
      baseParams.maxCompletionTokens ?? Infinity,
      resolved.maxOutputSize !== undefined && (!useServerOutputDefault || resolved.maxOutputSize > 0) ? resolved.maxOutputSize : Infinity,
      overrides.maxOutputSize !== undefined && (!useServerOutputDefault || overrides.maxOutputSize > 0) ? overrides.maxOutputSize : Infinity,
    );
    const constrainToContext = !useServerOutputDefault || (Number.isFinite(outputCap) && outputCap > 0) ||
      (baseParams.maxContextTokens ?? 0) > 0;
    const completionCap = Math.min(outputCap,
      constrainToContext && resolved.modelCapabilities.max_context_tokens > 0 ? resolved.modelCapabilities.max_context_tokens : Infinity,
      useServerOutputDefault && (baseParams.maxContextTokens ?? 0) > 0 ? baseParams.maxContextTokens! : Infinity,
    );
    const budgetParams = completionBudgetParams({
      budget: resolveCompletionBudget({
        maxOutputSize: overrides.maxOutputSize ?? resolved.maxOutputSize,
        reservedContextSize: resolved.reservedContextSize,
        maxCompletionTokensCap: Number.isFinite(completionCap) ? completionCap : undefined,
        allowFallback: !useServerOutputDefault,
      }),
      capability: resolved.modelCapabilities,
      usedContextTokens,
    });
    await this.identityCatalog.ready;
    const providerConfig =
      turnConfig?.providerConfig ??
      this.config.get<ProvidersSection>(PROVIDERS_SECTION)?.[requester.model.providerName];
    const requestIdentity =
      turnConfig?.requestIdentity ??
      this.resolveRequestIdentityPolicy(resolved, providerConfig);
    if (turnConfig !== undefined && turnConfig.requestIdentity === undefined) {
      turnConfig.requestIdentity = requestIdentity;
    }
    validateRequestIdentityHeaderCollisions(providerConfig);
    preflightRequestIdentityProjection(requestIdentity, requester.model.protocol);

    const messages = overrides.messages ?? this.context.get();
    const isKimiProvider = isKimiProviderFamily(requester.model.providerType, this.protocolAdapters?.current);
    const hostIdentity = this.identity.current();
    const isBranch = this.agentContext.isBranch === true || agentMeta?.labels?.['branch'] === 'true' ? true : undefined;
    const identity: RequestIdentityAttemptContext = {
      policy: requestIdentity,
      parentAgentId: subagentParentAgentId(agentMeta),
      subagentKind: codexSubagentKindForMeta(agentMeta, isBranch, overrides.source),
      isBranch,
      ...requestIdentitySpawnContext(agentMeta),
      isKimiProvider,
      hostRequestHeaders: this.profile.data().endpoint !== undefined ? {} : isKimiProvider
        ? hostIdentity.upstreamRequestHeaders
        : hostIdentity.requestHeaders,
    };
    const turnKey = requestIdentityTurnKey(overrides.source);
    const identityProjection = await this.resolveIdentityProjection(
      identity,
      requester,
      messages,
      overrides.source,
      turnKey,
    );
    const resolvedSystemPrompt =
      overrides.systemPrompt ?? turnConfig?.systemPrompt ?? this.profile.getSystemPrompt();
    const cognition = cognitionForScope;
    const anchoredPrompt = await this.cognitionAnchor.project({
      sourceType: overrides.source?.type,
      turnId: overrides.source?.type === 'turn' ? overrides.source.turnId : undefined,
      step: overrides.source?.type === 'turn' ? overrides.source.step : undefined,
      hasExplicitSystemPrompt: overrides.systemPrompt !== undefined,
      binding: cognition,
    });
    const promptFields = anchoredPrompt === undefined
      ? turnConfig?.promptFields ?? this.profile.getPromptFieldSnapshot()
      : this.profile.getPromptFieldSnapshot({ anchor: true });
    const promptVariables = customPromptVariables(this.profile.data().boundProfile?.promptBase?.inputs?.variables ?? promptConfig?.variables);
    const baseCleanRequestParams = stripRequestIdentityBodyParams(stripKikiReservedRequestParams(baseParams.requestParams));
    const effectiveToolChoice = overrides.toolChoice ?? baseParams.toolChoice;
    const mergedRequestParams = withIdentityParams(baseCleanRequestParams, identityProjection.params);
    if (cacheInheritance?.requireTextOnly === true && isForcedToolChoice(effectiveToolChoice, mergedRequestParams)) {
      throw new Error2(
        ErrorCodes.COMPACTION_UNABLE,
        'Compaction summary requires text-only output, which is incompatible with a forced tool_choice configuration.',
        { details: { reason: 'compaction_forced_tool_choice_incompatible' } },
      );
    }
    const maxContextTokens = baseParams.maxContextTokens ?? resolved.modelCapabilities.max_context_tokens ?? requester.model.maxContextSize;
    const isTurnRequest = overrides.source?.type === 'turn' && overrides.systemPrompt === undefined;
    const sectionsText = isTurnRequest
      ? ''
      : (await this.extensions?.current?.renderPromptSections({
          sessionId: this.sessionContext.sessionId, agentId: this.agentContext.agentId, workspaceId: this.sessionContext.workspaceId,
          profileName: this.profile.data().profileName, modelAlias: resolved.modelAlias, workspaceRoot: this.sessionContext.cwd,
          trustTier: resolveAgentEffectiveTrustTier({
            modelAlias: resolved.modelAlias,
            scope: this.agentContext,
            models: this.modelService,
            providers: this.providers,
            lifecycle: this.agentLifecycle?.current,
            metadata: this.sessionMetadata,
          }),
        }))?.text ?? '';
    const windowKey = JSON.stringify([
      this.states.get(contextWindowEpochKey),
      turnConfig === undefined ? this.profile.data().renderGeneration : turnConfig.renderGeneration,
      bindingRevision,
    ]);
    if (this.promptCacheWindow?.key !== windowKey) this.promptCacheWindow = new PromptCacheWindow(windowKey);
    const requestMessages = [...messages];
    const systemPrompt = anchoredPrompt ?? (overrides.systemPrompt !== undefined
      ? appendSharedPromptField(
          injectDelegationContext(resolvedSystemPrompt, this.profile.data().boundProfile?.promptBase?.delegationSnippet),
          promptFields, promptVariables,
        )
      : resolvedSystemPrompt);
    const fullSystemPrompt = sectionsText ? `${systemPrompt}\n\n${sectionsText}` : systemPrompt;
    const resolvedTools = this.toolsForRequest(overrides, promptFields, promptVariables, this.promptCacheWindow);

    let effectiveMaxCompletionTokensParam = budgetParams?.maxCompletionTokens ?? baseParams.maxCompletionTokens;
    let coldThinkingBudgetOverride: number | undefined;
    if (wantsEnvelope && maxContextTokens > 0) {
      const estimatedInputTokens = this.tokenCounting.requestSize({
        systemPrompt: fullSystemPrompt,
        tools: providerVisibleTools(resolvedTools),
        messages: requestMessages,
      });
      const effectiveEffort = overrides.thinkingEffort ?? baseParams.thinkingEffort ?? resolved.thinkingLevel;
      const hasAnthropicBudgetThinking =
        requester.model.protocol === 'anthropic' &&
        effectiveEffort !== 'off' &&
        inferAnthropicModelProfile(requester.model.name).mode === 'budget';
      const coldBudget = resolveCompactionBudget({
        protocol: requester.model.protocol,
        maxContextTokens,
        estimatedInputTokens,
        lockedMaxCompletionTokens: effectiveMaxCompletionTokensParam,
        hasAnthropicBudgetThinking,
      });
      if (coldBudget.mode === 'overflow') {
        throw new APIContextOverflowError(
          400,
          'Compaction request exceeds the remaining model context window for the required output and thinking budget.',
          undefined,
          undefined,
          undefined,
          'local_preflight',
        );
      }
      effectiveMaxCompletionTokensParam = coldBudget.maxCompletionTokens;
      coldThinkingBudgetOverride = coldBudget.thinkingBudgetOverride;
    }

    const params: ModelRequestParams = {
      ...baseParams,
      thinkingEffort: overrides.thinkingEffort ?? baseParams.thinkingEffort,
      toolChoice: effectiveToolChoice,
      cacheKey: identityProjection.cacheKey,
      requestParams: mergedRequestParams,
      ...budgetParams,
      maxCompletionTokens: effectiveMaxCompletionTokensParam,
      anthropicThinkingBudgetOverride: coldThinkingBudgetOverride,
      usedContextTokens: useServerOutputDefault ? usedContextTokens : budgetParams?.usedContextTokens,
      usedContextTokensTrusted: overrides.messages === undefined && this.tokenCounting.isCurrentContextMeasured(),
      headers: identityProjection.headers,
      requestIdentity: identityProjection.wire,
    };
    if (coldFreezeKey !== undefined) {
      if (this.coldCompactionSnapshots.size >= 8) {
        const oldest = this.coldCompactionSnapshots.keys().next().value;
        if (oldest !== undefined) this.coldCompactionSnapshots.delete(oldest);
      }
      this.coldCompactionSnapshots.set(coldFreezeKey, {
        scope: envelopeScope,
        turnKey,
        systemPrompt: fullSystemPrompt,
        tools: resolvedTools,
        toolChoice: effectiveToolChoice,
        responseFormat: overrides.responseFormat,
        thinkingEffort: overrides.thinkingEffort ?? baseParams.thinkingEffort ?? resolved.thinkingLevel,
        thinkingKeep: baseParams.thinkingKeep,
        sampling: baseParams.sampling,
        serviceTier: baseParams.serviceTier,
        baseRequestParams: baseCleanRequestParams,
        maxCompletionTokens: effectiveMaxCompletionTokensParam,
        thinkingBudgetOverride: coldThinkingBudgetOverride,
        maxContextTokens,
        requestIdentityPolicy: requestIdentity,
        preBaselinePatchCaptured: false,
      });
    }
    const effectiveAnchor = resolveEffectiveCognitionAnchor(cognition);
    const anchorSteps = effectiveAnchor?.steps;
    const anchorScope = effectiveAnchor?.scope;
    const request: ResolvedLLMRequest = {
      requester,
      model: requester.model,
      params,
      identity,
      modelAlias: resolved.modelAlias,
      thinkingEffort: resolved.thinkingLevel,
      systemPrompt: fullSystemPrompt,
      tools: resolvedTools,
      responseFormat: overrides.responseFormat,
      messages: requestMessages,
      contextMessages: [...messages],
      source: overrides.source,
      turnKey,
      envelopeScope,
      maxContextTokens,
      anchorApplied: anchoredPrompt !== undefined,
      cognitionRevision: cognition.revision,
      bindingRevision,
      anchorSteps,
      anchorScope,
      cacheInheritance,
      cacheInheritanceStatus: coldStatus,
      coldFreezeKey,
      logFields: {
        ...logFieldsForSource(overrides.source),
        anchorApplied: anchoredPrompt !== undefined,
        cognitionRevision: cognition.revision,
        bindingRevision: cognition.bindingRevision,
        anchorSteps,
        anchorScope,
        ...(coldStatus === undefined ? {} : { cacheInheritance: coldStatus }),
      },
    };
    return {
      ...request,
      params: {
        ...params,
        resolveResponsesTransport: () => this.ensureResponsesTransport(request),
      },
    };
  }

  private renderToolsWithPromptFields(
    rawTools: readonly Tool[],
    promptFields: ResolvedPromptFieldOverrides,
    promptVariables: ReturnType<typeof customPromptVariables>,
  ): readonly Tool[] {
    return rawTools.map((tool) => ({
      ...tool,
      description: applyToolPromptFields(tool.name, tool.description, promptFields, promptVariables),
    }));
  }

  private toolsForRequest(
    overrides: AgentLLMRequestOverrides,
    promptFields: ResolvedPromptFieldOverrides,
    promptVariables: ReturnType<typeof customPromptVariables>,
    window: PromptCacheWindow,
  ): readonly Tool[] {
    const tools = this.renderToolsWithPromptFields(overrides.tools ?? this.defaultTools(), promptFields, promptVariables);
    if (overrides.source?.type !== 'turn' || overrides.tools !== undefined) return tools;
    return window.toolsForTurn(overrides.source.turnId, tools, JSON.stringify([promptFields.values, promptVariables]));
  }

  private resolveTurnConfig(source: AgentLLMRequestSource | undefined): TurnRequestConfig | undefined {
    if (source?.turnId === undefined) return undefined;
    return this.getOrCreateTurnConfig(source.turnId, true);
  }

  private getOrCreateTurnConfig(turnId: number, preparePrompt = false): TurnRequestConfig {
    for (const id of this.turnConfigs.keys()) {
      if (id < turnId) this.turnConfigs.delete(id);
    }
    let snapshot = this.turnConfigs.get(turnId);
    if (snapshot !== undefined && preparePrompt && !snapshot.promptPrepared) {
      snapshot = {
        ...snapshot,
        systemPrompt: this.profile.getSystemPrompt(),
        renderGeneration: this.profile.data().renderGeneration,
        promptFields: this.profile.getPromptFieldSnapshot(),
        cognition: this.profile.getCognitionSnapshot(),
        promptPrepared: true,
      };
      this.turnConfigs.set(turnId, snapshot);
    }
    if (snapshot === undefined) {
      const resolved = this.profile.resolveModelContext();
      const requester = this.profile.getRuntimeRequester(resolved.modelAlias, this.profile.getRecipeModelSettings(resolved.modelAlias));
      const providerConfig =
        this.config.get<ProvidersSection>(PROVIDERS_SECTION)?.[requester.model.providerName];
      snapshot = {
        resolved,
        params: this.profile.resolveRequestParams(),
        systemPrompt: this.profile.getSystemPrompt(),
        renderGeneration: this.profile.data().renderGeneration,
        promptFields: this.profile.getPromptFieldSnapshot(),
        cognition: this.profile.getCognitionSnapshot(),
        promptPrepared: preparePrompt,
        providerConfig,
      };
      this.turnConfigs.set(turnId, snapshot);
    }
    return snapshot;
  }

  private unmarkedOpaquePolicyFor(targetModel: Model): UnmarkedOpaqueReasoningPolicy {
    if (!this.states.has(modelSwitchCompletionsKey)) return 'retain';
    const currentEpoch = this.states.has(contextWindowEpochKey)
      ? this.states.get(contextWindowEpochKey)
      : 0;
    const targetOrigin = formatReasoningOrigin(targetModel);
    for (const completion of this.states.get(modelSwitchCompletionsKey).values()) {
      const { receipt } = completion;
      if (receipt.mode !== 'direct' || receipt.windowEpoch !== currentEpoch) continue;
      for (const alias of [receipt.fromModel, receipt.toModel]) {
        if (!alias) continue;
        try {
          const candidate = this.profile.getRuntimeRequester(
            alias,
            this.profile.getRecipeModelSettings(alias),
          ).model;
          if (formatReasoningOrigin(candidate) !== targetOrigin) return 'omit';
        } catch {
          return 'omit';
        }
      }
    }
    return 'retain';
  }

  private resolveRequestIdentityPolicy(
    resolved: ProfileModelContext,
    providerConfig: ProviderConfig | undefined,
  ): ResolvedRequestIdentityPolicy {
    if (this.profile.data().endpoint !== undefined) return this.identityCatalog.resolveLayers({ preset: 'none' });
    const modelId = this.modelService.resolveId(resolved.modelAlias) ?? resolved.modelAlias;
    const modelConfig = this.modelService.get(modelId);
    return this.identityCatalog.resolveLayers(
      defaultOAuthRequestIdentity(providerConfig),
      this.config.get<RequestIdentityPolicy | undefined>(REQUEST_IDENTITY_SECTION),
      providerConfig?.requestIdentity,
      modelConfig?.requestIdentity,
    );
  }

  private resolveTurnToolPlan(
    model: Model,
    localTools: readonly Tool[],
    params: { readonly toolChoice?: ModelRequestParams['toolChoice']; readonly requestParams?: Readonly<Record<string, unknown>> },
    requireTextOnly: boolean,
  ): ToolPlan {
    const legacyTools = params.requestParams?.['tools'] ?? model.requestParams?.['tools'];
    const legacyEntries = Array.isArray(legacyTools) ? (legacyTools as Readonly<Record<string, unknown>>[]) : undefined;
    return resolveToolPlan({
      protocol: model.protocol,
      modelNativeTools: model.effectiveNativeTools ?? model.nativeTools,
      legacyRequestParamsTools: legacyEntries,
      localTools,
      requireTextOnly,
      isReadonlyCompaction: requireTextOnly,
      toolChoice: params.toolChoice,
      admitNativeToolDescriptor: (descriptor) => this.toolPolicy.admitNativeToolDescriptor(descriptor),
    });
  }

  private logRequest(input: LLMRequestLogInput): void {
    const logFields: AgentLLMRequestLogFields = input.fields ?? {};
    const toolset = this.toolsetDigest(input.tools, input.planDigest);
    const config = {
      provider: input.protocol,
      model: input.modelName,
      modelAlias: input.modelAlias,
      thinkingEffort: input.thinkingEffort ?? undefined,
      systemPromptChars: input.systemPrompt.length,
      toolCount: toolset.wireTools.length,
    };
    const signature = JSON.stringify({
      ...config,
      systemPromptHash: this.systemPromptHash(input.systemPrompt),
      toolsHash: toolset.hash,
    });
    if (signature !== this.lastConfigLogSignature) {
      this.lastConfigLogSignature = signature;
      this.log.info('llm config', { ...logFields, ...config });
    }

    const partialMessageCount = input.messages.filter((message) => message.partial === true).length;
    const requestFields: LogContext = { ...logFields };
    if (partialMessageCount > 0) requestFields['partialMessageCount'] = partialMessageCount;
    this.log.info('llm request', requestFields);
  }

  private toolsetDigest(tools: readonly Tool[], planDigest?: string): ToolsetDigest {
    const cached = this.toolsetDigests.get(tools);
    if (cached !== undefined && cached.planDigest === planDigest) return cached;
    const wireTools = providerVisibleTools(tools);
    const signature = toolSignature(wireTools);
    const digest = {
      wireTools,
      tools: signature,
      hash: fingerprint(JSON.stringify(planDigest === undefined ? signature : [signature, planDigest])),
      planDigest,
    };
    this.toolsetDigests.set(tools, digest);
    return digest;
  }

  private systemPromptHash(prompt: string): string {
    if (this.systemPromptDigest?.prompt === prompt) return this.systemPromptDigest.hash;
    const hash = fingerprint(prompt);
    this.systemPromptDigest = { prompt, hash };
    return hash;
  }

  private recordRequest(input: LLMRequestLogInput): void {
    const fields = input.fields ?? {};
    const { tools, hash: toolsHash } = this.toolsetDigest(input.tools, input.planDigest);
    const previous = this.previousToolset;
    if (previous !== undefined && previous.hash !== toolsHash) {
      const beforeNames = new Set(previous.tools.map((tool) => tool.name));
      const afterNames = new Set(tools.map((tool) => tool.name));
      const changedNames = [...beforeNames].filter((name) => !afterNames.has(name))
        .concat([...afterNames].filter((name) => !beforeNames.has(name)));
      this.telemetry.track2('tool_cache_breakpoint', {
        reason: changedNames.length === 0 ? 'tool_definition_changed'
          : changedNames.every((name) => name.startsWith('mcp__'))
            ? 'mcp_toolset_changed' : 'tool_configuration_changed',
        before_hash: previous.hash,
        after_hash: toolsHash,
      });
    }
    this.previousToolset = { hash: toolsHash, tools };
    if (!this.states.get(llmRequestTraceKey).seenToolsHashes.includes(toolsHash)) {
      void this.dispatcher.dispatch(new LlmToolsSnapshot({ hash: toolsHash, tools }));
    }

    const kind = requestKindForRecord(fields);
    const trace = this.states.get(llmRequestTraceKey);
    const systemPromptHash = this.systemPromptHash(input.systemPrompt);
    const seenSystemPrompt = trace.seenSystemPromptHashes?.includes(systemPromptHash) === true;
    const overrides = this.config.get<ModelOverrides>('modelOverrides');
    const thinkingConfig = this.config.get<ThinkingConfig>(THINKING_SECTION);
    const modelId =
      input.modelAlias === undefined ? undefined : this.modelService.resolveId(input.modelAlias);
    const modelConfig = modelId === undefined ? undefined : this.modelService.get(modelId);
    const payload: LlmRequestPayload = {
      kind,
      provider: input.protocol,
      protocol: input.protocol,
      protocol_source: input.protocolSource,
      model: input.modelName,
      modelAlias: input.modelAlias,
      thinkingEffort: input.thinkingEffort ?? undefined,
      thinkingKeep: resolveThinkingKeep(
        overrides?.thinkingKeep,
        thinkingConfig?.keep,
        input.thinkingEffort ?? 'off',
      ),
      temperature: overrides?.temperature,
      topP: overrides?.topP,
      maxTokens: input.maxTokens,
      betaApi: modelConfig?.betaApi,
      toolSelect: this.toolSelect.enabled(),
      systemPromptHash,
      systemPrompt:
        input.systemPrompt === '' ||
        input.systemPrompt === this.profile.data().systemPrompt ||
        seenSystemPrompt
          ? undefined
          : input.systemPrompt,
      toolsHash,
      messageCount: input.messages.length,
      turnStep: stringField(fields, 'turnStep'),
      attempt: stringField(fields, 'attempt'),
      projection: projectionField(fields),
      droppedCount: numberField(fields, 'droppedCount'),
      anchorApplied: typeof fields['anchorApplied'] === 'boolean' ? fields['anchorApplied'] : undefined,
      cognitionRevision: numberField(fields, 'cognitionRevision'),
      bindingRevision: stringField(fields, 'bindingRevision'),
      anchorSteps: numberField(fields, 'anchorSteps'),
      anchorScope: fields['anchorScope'] === 'turn' || fields['anchorScope'] === 'session' ? fields['anchorScope'] : undefined,
    };
    void this.dispatcher.dispatch(new LlmRequest(payload));
  }

  private logResponse(
    fields: AgentLLMRequestLogFields | undefined,
    usage: TokenUsage,
    timing: ModelRequestTiming | undefined,
  ): void {
    if (timing === undefined) return;
    const payload: LogContext = {
      ...fields,
      ttftMs: timing.firstTokenLatencyMs,
      streamDurationMs: timing.streamDurationMs,
      outputTokens: usage.output,
    };
    if (timing.requestBuildMs !== undefined) payload['requestBuildMs'] = timing.requestBuildMs;
    if (timing.serverFirstTokenMs !== undefined) {
      payload['serverFirstTokenMs'] = timing.serverFirstTokenMs;
    }
    if (timing.serverDecodeMs !== undefined) payload['serverDecodeMs'] = timing.serverDecodeMs;
    if (timing.clientConsumeMs !== undefined) payload['clientConsumeMs'] = timing.clientConsumeMs;
    this.log.info('llm response', payload);
  }

  private recordRawBridgeCall(callId: string, record: RawBridgeCallRecord): void {
    if (this.rawBridgeCalls.has(callId)) {
      this.rawBridgeCalls.delete(callId);
    } else if (this.rawBridgeCalls.size >= MAX_RAW_BRIDGE_CALLS) {
      const oldest = this.rawBridgeCalls.keys().next().value;
      if (oldest !== undefined) this.rawBridgeCalls.delete(oldest);
    }
    this.rawBridgeCalls.set(callId, record);
  }

  private defaultTools(): readonly Tool[] {
    return this.toolSelect
      .shapeTools(this.tools.list())
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters ?? EMPTY_TOOL_PARAMETERS,
        deferred: tool.deferred,
      }));
  }
}

class MutableLLMRequestTrace implements LLMRequestTrace {
  traceId: string | undefined;

  set(traceId: string | undefined): void {
    this.traceId = traceId;
  }
}

function requestIdentityTurnKey(source: AgentLLMRequestSource | undefined): string {
  if (source?.turnId !== undefined) return `turn:${String(source.turnId)}`;
  return `operation:${source?.type === 'operation' ? (source.requestKind ?? 'unknown') : 'unknown'}:${randomUUID()}`;
}

function codexRequestKindForSource(source: AgentLLMRequestSource | undefined): CodexRequestKind {
  if (source?.type !== 'operation') return 'turn';
  return codexRequestKindForPurpose(source.requestKind);
}

function codexSubagentKindForMeta(
  agentMeta: AgentMeta | undefined,
  isBranch: true | undefined,
  source: AgentLLMRequestSource | undefined,
): string | undefined {
  if (isBranch === true || !isSubagentMeta(agentMeta)) return undefined;
  const explicitKind = agentMeta?.labels?.['subagentKind'];
  if (
    explicitKind === 'compact' ||
    explicitKind === 'review' ||
    explicitKind === 'memory_consolidation'
  ) {
    return explicitKind;
  }
  if (source?.type === 'operation') {
    if (
      source.requestKind === 'memory' ||
      source.requestKind === 'memory_advice' ||
      (source.requestKind?.startsWith('memory_') ?? false)
    ) {
      return 'memory_consolidation';
    }
    if (source.requestKind === 'full_compaction' || source.requestKind === 'compact') {
      return 'compact';
    }
    if (source.requestKind === 'review') return 'review';
  }
  return 'thread_spawn';
}

function codexThreadSourceForAttempt(
  identity: RequestIdentityAttemptContext,
  requestKind: CodexRequestKind,
  source: AgentLLMRequestSource | undefined,
): string {
  if (requestKind === 'memory') return 'memory_consolidation';
  if (identity.isBranch === true) return 'tui_side_chat';
  if (identity.subagentKind !== undefined) return 'subagent';
  if (source?.type === 'operation' && requestKind !== 'compaction') return 'system';
  return 'user';
}

function codexTurnTriggerFromOrigin(origin: PromptOrigin | undefined): string | undefined {
  if (origin === undefined) return undefined;
  if (origin.kind === 'cron_job' || origin.kind === 'cron_missed') {
    return 'automation_cron_scheduled';
  }
  if (origin.kind === 'system_trigger') {
    if (origin.name === 'goal_continuation') return 'goal';
    if (origin.name === 'memory_consolidation') return 'memory_consolidation';
    if (origin.name === 'subagent') return undefined;
    return 'user';
  }
  if (origin.kind === 'agent_message') return undefined;
  if (origin.kind === 'merged') {
    let fallback: string | undefined;
    for (const item of origin.origins) {
      const trigger = codexTurnTriggerFromOrigin(item);
      if (trigger === 'automation_cron_scheduled') return trigger;
      if (trigger === 'goal') fallback = trigger;
      else if (trigger !== undefined && fallback === undefined) fallback = trigger;
    }
    return fallback;
  }
  return 'user';
}

function codexTurnTriggerForAttempt(
  identity: RequestIdentityAttemptContext,
  requestKind: CodexRequestKind,
  origin: PromptOrigin | undefined,
  source: AgentLLMRequestSource | undefined,
): string | undefined {
  if (requestKind === 'memory') return 'memory_consolidation';
  const fromOrigin = codexTurnTriggerFromOrigin(origin);
  if (identity.subagentKind !== undefined && identity.isBranch !== true) {
    return fromOrigin;
  }
  if (source?.type === 'operation' && requestKind !== 'compaction') {
    return fromOrigin ?? 'system';
  }
  return fromOrigin ?? 'user';
}

function isResponsesTransportConfigSection(domain: string): boolean {
  switch (domain) {
    case DEFAULT_MODEL_SECTION:
    case DEFAULT_PROVIDER_SECTION:
    case MODELS_SECTION:
    case PROVIDERS_SECTION:
    case REQUEST_COMPRESSION_SECTION:
    case REQUEST_IDENTITY_SECTION:
    case RESPONSES_WEB_SOCKET_SECTION:
    case THINKING_SECTION:
    case 'modelOverrides':
      return true;
    default:
      return false;
  }
}

function responsesTransportKey(
  model: Model,
  identity: RequestIdentityAttemptContext,
): string {
  const value = {
    model: {
      id: model.id,
      name: model.name,
      protocol: model.protocol,
      providerName: model.providerName,
      providerType: model.providerType,
      baseUrl: model.baseUrl,
      headers: model.headers,
      requestCompression: model.requestCompression,
      providerOptions: model.providerOptions,
      responsesWebSocket: model.responsesWebSocket,
    },
    policy: identity.policy,
    hostRequestHeaders: identity.hostRequestHeaders,
    isKimiProvider: identity.isKimiProvider,
  };
  try {
    return fingerprint(JSON.stringify(value) ?? '');
  } catch {
    return fingerprint(`${model.id}\u0000${model.name}\u0000${model.providerName}`);
  }
}

function validateRequestIdentityHeaderCollisions(
  provider: ProviderConfig | undefined,
): void {
  for (const key of Object.keys(provider?.customHeaders ?? {})) {
    if (REQUEST_IDENTITY_RESERVED_HEADERS.has(key.toLowerCase())) {
      throw new Error2(
        RequestIdentityErrors.codes.REQUEST_IDENTITY_CONFLICT,
        `custom_headers.${key} conflicts with request_identity`,
      );
    }
  }
}

function stripRequestIdentityBodyParams(
  params: ModelRequestParams['requestParams'],
): ModelRequestParams['requestParams'] {
  if (params === undefined) return params;
  const reserved = new Set(['prompt_cache_key', 'client_metadata', 'metadata', 'metadata.user_id']);
  const entries = Object.entries(params).filter(([key]) => !reserved.has(key.toLowerCase()));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function withIdentityParams(
  params: ModelRequestParams['requestParams'],
  identity: Readonly<Record<string, string | number | boolean>> | undefined,
): ModelRequestParams['requestParams'] {
  if (identity === undefined) return params;
  return { ...params, ...identity };
}

function identityParamsOf(
  params: ModelRequestParams['requestParams'],
  policy: ResolvedRequestIdentityPolicy,
  catalog: IRequestIdentityCatalog,
  model: string,
): Record<string, string | number | boolean> {
  const names = Object.keys(catalog.render(policy, model)?.params ?? {});
  return Object.fromEntries(
    names.flatMap((name) => {
      const value = params?.[name];
      return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? [[name, value]] : [];
    }),
  );
}

function isKimiProviderFamily(providerType: string | undefined, registry?: IProtocolAdapterRegistry): boolean {
  return (
    providerType !== undefined &&
    (registry?.providerDefinition?.(providerType) ?? getProviderDefinition(providerType))?.requestIdentityDeviceHeaders === true
  );
}

function resolveRequestIdentityDimensions(
  policy: ResolvedRequestIdentityPolicy,
  isKimiProvider: boolean,
  hostHeaders: Readonly<Record<string, string>>,
  sessionScope: ResolvedRequestIdentityPolicy['lineage']['sessionScope'],
): RequestIdentityDimensions {
  const format = policy.lineage.format;
  const hostHasDeviceIdentity = Object.entries(hostHeaders).some(([name, value]) => {
    if (name.toLowerCase() !== 'x-msh-device-id') return false;
    const cleaned = value.replaceAll(/[^\u0020-\u007E]/gu, '').trim();
    return cleaned.length > 0 && cleaned !== 'unknown';
  });
  return {
    installationIdentity:
      policy.client.installationIdentity === 'persistent_local' &&
      (format === 'codex' ||
        format === 'grok_build' ||
        format === 'claude_code' ||
        (format === 'kimi_code' && isKimiProvider && !hostHasDeviceIdentity)),
    sharedSessionIdentity:
      (policy.lineage.sessionScope === 'shared_session' || sessionScope === 'shared_session') && policy.preset !== 'kimi_code',
    agentSessionIdentity: sessionScope === 'agent_session',
    threadIdentity:
      policy.lineage.threadIdentity === 'agent' ||
      policy.lineage.parentThread === 'immediate_agent',
    logicalRequestIdentity:
      policy.request.logicalId === 'turn' || policy.lineage.turnAncestry === 'spawn_context',
    turnIndex: policy.request.turnIndex === 'agent_session',
    turnState: policy.responsesMetadata === 'codex',
  };
}

function hasRequestIdentityDimensions(dimensions: RequestIdentityDimensions): boolean {
  return Object.values(dimensions).some(Boolean);
}

function emptyRequestIdentitySnapshot(): RequestIdentitySnapshot {
  return { setTurnState: () => undefined };
}

function logFieldsForSource(source: AgentLLMRequestSource | undefined): AgentLLMRequestLogFields {
  switch (source?.type) {
    case 'turn':
      return {
        ...source.logFields,
        ...(source.step === undefined
          ? {}
          : { turnStep: `${String(source.turnId)}.${String(source.step)}` }),
      };
    case 'operation':
      return {
        ...source.logFields,
        ...(source.requestKind === undefined ? {} : { requestKind: source.requestKind }),
      };
    default:
      return {};
  }
}

function requestKindForTelemetry(source: AgentLLMRequestSource | undefined): string | undefined {
  if (source?.type === 'turn') return 'turn';
  if (source?.type === 'operation') return source.requestKind ?? 'operation';
  return undefined;
}

function providerVisibleTools(tools: readonly Tool[]): readonly Tool[] {
  if (!tools.some((tool) => tool.deferred === true)) return tools;
  return tools.filter((tool) => tool.deferred !== true);
}

function toolSignature(tools: readonly Tool[]): readonly LlmRequestToolSchema[] {
  return tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
}

function requestKindForRecord(fields: AgentLLMRequestLogFields): LlmRequestPayload['kind'] {
  if (fields['kind'] === 'compaction') return 'compaction';
  if (fields['requestKind'] === 'full_compaction') return 'compaction';
  return 'loop';
}

function isUnchangedModelHistory(before: readonly Message[], after: readonly Message[]): boolean {
  if (before.length !== after.length) return false;
  return before.every((message, index) => {
    const sent = after[index];
    return sent !== undefined && message.role === sent.role && message.name === sent.name &&
      message.toolCallId === sent.toolCallId && message.partial === sent.partial &&
      message.toolCalls === sent.toolCalls && message.tools === sent.tools &&
      message.content.length === sent.content.length &&
      message.content.every((part, partIndex) => part === sent.content[partIndex]);
  });
}

function stringField(fields: AgentLLMRequestLogFields, key: string): string | undefined {
  const value = fields[key];
  return typeof value === 'string' ? value : undefined;
}

function numberField(fields: AgentLLMRequestLogFields, key: string): number | undefined {
  const value = fields[key];
  return typeof value === 'number' ? value : undefined;
}

type LlmRequestProjection = NonNullable<LlmRequestPayload['projection']>;

function projectionNameOf(policy: ProjectionPolicy | undefined): LlmRequestProjection | undefined {
  if (policy?.structure === 'strict') {
    if (isDegradedMediaPolicy(policy.media)) return 'strict-media-degraded';
    if (isStrippedMediaPolicy(policy.media)) return 'strict-media-stripped';
    return 'strict';
  }
  if (policy === undefined) return undefined;
  if (isDegradedMediaPolicy(policy.media)) return 'media-degraded';
  if (isStrippedMediaPolicy(policy.media)) return 'media-stripped';
  return undefined;
}

function projectionField(fields: AgentLLMRequestLogFields): LlmRequestProjection | undefined {
  const value = fields['projection'];
  switch (value) {
    case 'strict':
    case 'media-degraded':
    case 'media-stripped':
    case 'strict-media-degraded':
    case 'strict-media-stripped':
      return value;
    default:
      return undefined;
  }
}

function withMalformedFunctionCallRetryNudge(
  messages: readonly Message[],
  retryAttempt: number,
  hasTools: boolean,
): readonly Message[] {
  if (retryAttempt <= 0) return messages;
  const guidance = !hasTools
    ? 'No tools are declared for this request; reply in plain text without attempting any tool or function call.'
    : retryAttempt === 1
      ? 'Only call a tool declared in the active tool schemas, emit strictly valid JSON object arguments with properly escaped strings, keep payloads concise, or reply in plain text if no tool call is needed.'
      : `Attempt ${String(retryAttempt + 1)} after ${String(retryAttempt)} consecutive malformed tool/function calls: do not repeat a large or complex call; issue at most one small tool call with minimal, well-formed JSON arguments (split large edits or payloads across steps), or reply in plain text.`;
  const nudge: Message = {
    role: 'user',
    content: [{
      type: 'text',
      text: wrapSystemReminder(
        `Your previous response was rejected because the upstream provider returned a malformed tool/function call. ${guidance}`,
      ),
    }],
    toolCalls: [],
  };
  if (messages.at(-1)?.partial === true) {
    return [...messages.slice(0, -1), nudge, messages.at(-1)!];
  }
  return [...messages, nudge];
}

function fingerprint(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function apiStatusCode(error: unknown): number | undefined {
  const raw = unwrapErrorCause(error);
  if (raw instanceof APIStatusError) return raw.statusCode;
  if (typeof raw === 'object' && raw !== null) {
    const statusCode = (raw as Record<string, unknown>)['statusCode'];
    if (typeof statusCode === 'number') return statusCode;
    const status = (raw as Record<string, unknown>)['status'];
    if (typeof status === 'number') return status;
  }
  if (typeof error === 'object' && error !== null) {
    const details = (error as Record<string, unknown>)['details'];
    if (typeof details === 'object' && details !== null) {
      const statusCode = (details as Record<string, unknown>)['statusCode'];
      if (typeof statusCode === 'number') return statusCode;
    }
  }
  return undefined;
}

function apiTraceId(error: unknown): string | undefined {
  const raw = unwrapErrorCause(error);
  if (raw instanceof APIStatusError && raw.traceId !== null) return raw.traceId;
  if (typeof error === 'object' && error !== null) {
    const details = (error as Record<string, unknown>)['details'];
    if (typeof details === 'object' && details !== null) {
      const traceId = (details as Record<string, unknown>)['traceId'];
      if (typeof traceId === 'string') return traceId;
    }
  }
  return undefined;
}

function extractMediaPartUrl(
  part: Message['content'][number] | undefined,
): { readonly kind: 'image_url' | 'video_url' | 'audio_url'; readonly url: string } | undefined {
  if (part === undefined) return undefined;
  if (part.type === 'image_url') return { kind: 'image_url', url: part.imageUrl.url };
  if (part.type === 'video_url') return { kind: 'video_url', url: part.videoUrl.url };
  if (part.type === 'audio_url') return { kind: 'audio_url', url: part.audioUrl.url };
  return undefined;
}

function isDegradedMediaPolicy(media: ProjectionPolicy['media']): boolean {
  return media === 'degraded' || (typeof media === 'object' && media !== null && 'degrade' in media);
}

function isStrippedMediaPolicy(media: ProjectionPolicy['media']): media is { readonly strip: MediaStripSnapshot } {
  return typeof media === 'object' && media !== null && 'strip' in media;
}

function collectSentMediaAttachments(
  projected: readonly Message[],
  resolvedMessages: readonly Message[],
  targetMessages: readonly Message[],
): readonly SentMediaAttachment[] {
  const sourceByResolvedUrl = new Map<string, Set<string>>();
  for (let messageIndex = 0; messageIndex < resolvedMessages.length; messageIndex += 1) {
    const resolvedMessage = resolvedMessages[messageIndex]!;
    const sourceMessage = projected[messageIndex];
    for (let partIndex = 0; partIndex < resolvedMessage.content.length; partIndex += 1) {
      const resolvedMedia = extractMediaPartUrl(resolvedMessage.content[partIndex]);
      if (resolvedMedia === undefined) continue;
      const sourceMedia = extractMediaPartUrl(sourceMessage?.content[partIndex]);
      if (sourceMedia !== undefined && sourceMedia.kind === resolvedMedia.kind) {
        let sources = sourceByResolvedUrl.get(resolvedMedia.url);
        if (sources === undefined) {
          sources = new Set<string>();
          sourceByResolvedUrl.set(resolvedMedia.url, sources);
        }
        sources.add(sourceMedia.url);
      }
    }
  }
  const byResolvedUrl = new Map<string, { urls: Set<string>; kind: 'image' | 'video' | 'audio' }>();
  for (let messageIndex = 0; messageIndex < targetMessages.length; messageIndex += 1) {
    const targetMessage = targetMessages[messageIndex]!;
    for (const part of targetMessage.content) {
      const targetMedia = extractMediaPartUrl(part);
      if (targetMedia === undefined) continue;
      const kind = targetMedia.kind === 'image_url' ? 'image' : targetMedia.kind === 'video_url' ? 'video' : 'audio';
      const sources = sourceByResolvedUrl.get(targetMedia.url);
      let entry = byResolvedUrl.get(targetMedia.url);
      if (entry === undefined) {
        entry = { urls: new Set<string>([targetMedia.url]), kind };
        byResolvedUrl.set(targetMedia.url, entry);
      }
      if (sources !== undefined) {
        for (const sourceUrl of sources) entry.urls.add(sourceUrl);
      }
    }
  }
  return [...byResolvedUrl.values()].map(({ urls, kind }) => ({
    urls: [...urls],
    kind,
  }));
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentLLMRequesterService,
  AgentLLMRequesterService,
  ScopeActivation.OnScopeCreated,
  'llmRequester',
);
