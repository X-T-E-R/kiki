import { createDecorator } from '#/_base/di/instantiation';
import type { AnthropicResponseCaptureInput, AnthropicResponseCaptureStatus } from './anthropicResponseCapture';
import type { TurnCacheEnvelopeSummary } from './turnCacheEnvelope';
import type { FinishReason, ResponseFormat, ThinkingEffort, ToolChoice } from '#/kosong/contract/provider';
import type { Message, StreamedMessagePart } from '#/kosong/contract/message';
import type { Tool } from '#/kosong/contract/tool';
import type { TokenUsage } from '#/kosong/contract/usage';
import type { NativeServerToolUsage } from '#/kosong/protocol/nativeTools';
import type { LLMRequestTrace } from '#/kosong/contract/requestTrace';
import type { ModelRequestTiming } from '#/kosong/model/modelRequester';
import type { LogContext } from '#/_base/log/log';
import type { PromptOrigin } from '#/agent/contextMemory/types';

export type AgentLLMRequestLogFields = Readonly<LogContext>;

export type AgentLLMRequestSource =
  | {
      readonly type: 'turn';
      readonly turnId: number;
      readonly step?: number;
      readonly origin?: PromptOrigin;
      readonly logFields?: AgentLLMRequestLogFields;
    }
  | {
      readonly type: 'operation';
      readonly turnId?: number;
      readonly requestKind?: string;
      readonly origin?: PromptOrigin;
      readonly logFields?: AgentLLMRequestLogFields;
    };

export type LLMRequestCacheInheritanceMode =
  | 'none'
  | 'last_turn_envelope_exclusive'
  | 'last_turn_envelope_readonly';

export type LLMRequestCacheInheritanceStatus =
  | 'warm_envelope'
  | 'size_degraded'
  | 'cold_no_envelope'
  | 'envelope_scope_mismatch'
  | 'envelope_prefix_mismatch';

export interface LLMRequestCacheInheritanceOptions {
  readonly mode: LLMRequestCacheInheritanceMode;
  readonly allowWarmEnvelope?: boolean;
  readonly baseHistoryLength?: number;
  readonly forceFullIncremental?: boolean;
  readonly requireTextOnly?: boolean;
  readonly coldFreezeKey?: string;
}

export interface AgentLLMRequestFinish {
  message: Message;
  usage: TokenUsage;
  serverToolUsage?: NativeServerToolUsage;
  hostedToolExecuted?: boolean;
  usageKnown?: boolean;
  model?: string | undefined;
  providerFinishReason?: FinishReason;
  completionAuthority?: 'normal';
  rawFinishReason?: string;
  providerMessageId?: string;
  timing?: ModelRequestTiming;
  traceId?: string;
  cacheInheritanceStatus?: LLMRequestCacheInheritanceStatus;
}

export type AgentLLMRequestPartHandler = (part: StreamedMessagePart, responseInstanceId?: string) => void | Promise<void>;
export type AgentLLMAttemptRetryMode = 'discard' | 'retain' | 'continue';

/** Raised when a clean-slate LLM step retry yields to pending steer/Send Now input instead of retrying a stale prompt. */
export class LLMRetryYieldedError extends Error {
  constructor(cause?: unknown) {
    super('LLM retry yielded to pending input', { cause });
    this.name = 'LLMRetryYieldedError';
  }
}

/** Type guard for LLMRetryYieldedError. */
export function isLLMRetryYieldedError(error: unknown): error is LLMRetryYieldedError {
  return error instanceof LLMRetryYieldedError;
}

export interface AgentLLMRequestOverrides {
  messages?: readonly Message[];
  tools?: readonly Tool[];
  systemPrompt?: string;
  source?: AgentLLMRequestSource;
  maxOutputSize?: number;
  thinkingEffort?: ThinkingEffort;
  toolChoice?: ToolChoice;
  responseFormat?: ResponseFormat;
  retry?: 'never';
  retryYieldSignal?: AbortSignal;
  cacheInheritance?: LLMRequestCacheInheritanceOptions;
  onAttemptRetry?: (mode: AgentLLMAttemptRetryMode) => void;
  onRequestAttempt?: () => void;
}

export interface AgentLLMRequestTask {
  readonly trace: LLMRequestTrace;
  readonly result: Promise<AgentLLMRequestFinish>;
}

export interface PreparedTurnRequestConfig {
  readonly thinkingEffort: ThinkingEffort;
}

export interface IAgentLLMRequesterService {
  readonly _serviceBrand: undefined;

  turnCognitionBinding?(turnId: number): Promise<import('#/agent/cognition/cognitionConfig').CognitionBinding>;
  prepareTurnConfig(turnId: number): PreparedTurnRequestConfig | undefined;
  prepareStepToolPolicy?(overrides?: Pick<AgentLLMRequestOverrides, 'tools' | 'toolChoice'>): void;
  supportsAssistantPrefill?(): boolean;
  invalidatePromptSnapshots(): number;
  getTurnCacheEnvelopeSummary?(): TurnCacheEnvelopeSummary | undefined;
  /** Arms an in-memory, default-off diagnostic lease for this exact session/agent and provider/model/effort. Captures future Anthropic SSE bytes in a separate logs append-log, never request/auth headers or canonical history. Expiry is within two hours; 1–100 attempts, 8 MiB per response and 64 MiB per lease are ceilings, not coverage claims. */
  armAnthropicResponseCapture(input: AnthropicResponseCaptureInput): AnthropicResponseCaptureStatus;
  /** Flushes diagnostic records and returns their scope/key and capture health without returning payloads. Null means never armed; process or agent recreation does not restore a lease. */
  anthropicResponseCaptureStatus(): Promise<AnthropicResponseCaptureStatus | null>;
  /** Stops only the matching lease, including capture on active responses, without cancelling model requests; flushes retained records. */
  stopAnthropicResponseCapture(captureId: string): Promise<AnthropicResponseCaptureStatus>;

  request(
    overrides?: AgentLLMRequestOverrides,
    onPart?: AgentLLMRequestPartHandler,
    signal?: AbortSignal,
  ): Promise<AgentLLMRequestFinish>;

  start(
    overrides?: AgentLLMRequestOverrides,
    onPart?: AgentLLMRequestPartHandler,
    signal?: AbortSignal,
  ): AgentLLMRequestTask;
}

export const IAgentLLMRequesterService = createDecorator<IAgentLLMRequesterService>(
  'agentLLMRequesterService',
);
