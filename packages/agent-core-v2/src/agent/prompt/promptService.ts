/* oxlint-disable typescript-eslint/no-unsafe-declaration-merging, eslint-plugin-import/namespace -- Event2 class+payload-interface declaration merging is the sanctioned event-declaration idiom. */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ISessionExecutionControl } from '#/session/executionControl/executionControl';
import { z } from 'zod';
import { castDraft } from 'immer';

import { IInstantiationService, ref, type LiveRef } from '#/_base/di/instantiation';
import { prepareAgentReferences } from '#/agent/prompt/agentReferences';
import { findAgentRefs, resolveModelSwitchPolicy } from '@kiki/protocol';
import { IConfigService } from '#/app/config/config';
import { IModelAliasService } from '#/app/modelAliases/modelAlias';
import { MODEL_SWITCH_SECTION, type ModelSwitchPreferencesConfig } from '#/app/modelSwitchPreferences/configSection';
import { IModelService } from '#/kosong/model/model';
import { ConfigUpdate } from '#/agent/profile/profileOps';
import { IAgentTokenCountingService } from '#/agent/tokenCounting/tokenCounting';
import { ISessionAgentProfileCatalog } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalog';
import { ILogService } from '#/_base/log/log';
import { timeRestorePhase, withoutRestoreAttempt } from '#/session/agentLifecycle/restoreTiming';
import { IWorkAdmissionService, type WorkAdmission } from '#/app/workAdmission/workAdmission';
import { RefCountedDisposable, toDisposable, type IDisposable } from '#/_base/di/lifecycle';
import { renderCronFireXml } from '#/app/cron/format';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { defineState } from '#/state/state';
import { extractImageCompressionCaptions } from '#/agent/media/image-compress';
import { abortable, abortError, userCancellationReason } from '#/_base/utils/abort';
import { toErrorPayload, type ErrorPayload } from '#/_base/errors/serialize';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { ContextUndo } from '#/agent/contextMemory/contextEvents';
import { newMessageId } from '#/agent/contextMemory/messageId';
import { deliveryOriginOf, newDeliveryId } from '#/agent/contextMemory/messageDelivery';
import { USER_PROMPT_ORIGIN, type BundledSkillActivation, type ContextMessage, type PromptOrigin } from '#/agent/contextMemory/types';
import { IAgentExecutionService, type ExternalSteerAttempt } from '#/agent/execution/execution';
import { ExecutorHintDelivery } from '#/agent/execution/externalExecutorOps';
import { IAgentFullCompactionService } from '#/agent/fullCompaction/fullCompaction';
import { isExternalExecutorProfile } from '#/agent/fullCompaction/proactiveRenewal';
import { IAgentLoopService, TurnPersistenceError, type EnqueueReceipt, type Turn, type TurnResult } from '#/agent/loop/loop';
import { IAgentLLMRequesterService } from '#/agent/llmRequester/llmRequester';
import { TurnEnded, TurnPrompt, TurnSteer, hasUnfinishedTurn, turnKey } from '#/agent/loop/turnOps';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentSystemReminderService } from '#/agent/systemReminder/systemReminder';
import { IAgentTaskService, type AgentTaskInfo } from '#/agent/task/task';
import { TaskRestorationSettled, TaskSettlementReady } from '#/agent/task/taskOps';
import type { ExecutableToolResult } from '#/tool/toolContract';
import type { ToolDidExecuteContext } from '#/agent/toolExecutor/toolHooks';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import { IAgentToolPolicyService } from '#/agent/toolPolicy/toolPolicy';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import { IAgentPlanService } from '#/features/plan/plan';
import { IFileService } from '#/app/file/fileService';
import { resolveOriginalImagePart } from '#/agent/media/originalImage';
import type { ContentPart } from '#/kosong/contract/message';
import { IEventService } from '#/app/event/event';
import { IEventBus } from '#/app/event/eventBus';
import { Event2, registerEvent2Class } from '#/app/event/event2';
import { ErrorCodes, Error2, isError2 } from '#/errors';
import { OrderedHookSlot } from '#/hooks';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { MAIN_AGENT_ID } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { applyPromptMetadataUpdate } from '#/session/sessionMetadata/promptMetadata';
import { ISessionHistoryMutationService } from '#/session/historyMutation/historyMutation';
import { KeyReservationRegistry } from '#/session/dispatch/reservation';
import { hasMailboxMessageInContext } from '#/session/agentCollaboration/messageIdentity';
import type { PartsTransformer, WireRecord } from '#/wire/record';
import { IWireService } from '#/wire/wire';
import { IBlobStore } from '#/persistence/interface/blobStore';

import {
  IAgentPromptService,
  promptAdmission,
  promptRetry,
  type DeferredAppendTiming,
  type PromptCompletion,
  type PromptExecutionBinding,
  type PromptHandle,
  type PromptInput,
  type PromptInjectOptions,
  type PromptLaunchResult,
  type PromptPayload,
  type PromptQueueHold,
  type PromptQueueSnapshot,
  PROMPT_EDIT_HOLD_TTL_MS,
  type PromptReservation,
  type PromptSnapshot,
  type PromptState,
  type PromptSubmitContext,
  type PromptTerminalResult,
  type SteerPayload,
} from './prompt';
import { IAgentModelSwitchService, type ModelSwitchInput, type ModelSwitchReceipt } from '#/agent/modelSwitch/modelSwitch';
import { ModelSwitchQueued, ModelSwitchQueueStatus, modelSwitchQueueKey } from './modelSwitchQueueOps';
import { matchesPromptIdentity, promptFingerprint, promptRequestFingerprint, updatePromptRequestFingerprint, PromptOutcomeCommitted, type PromptIdentity, type PromptLookup } from './promptReplay';
import { promptMetadataTextFromContentParts } from './promptMetadataText';
import { promptLaunchFailure } from './promptFailure';
import { capturePromptGoalId, hasPromptRuntimeControls, preparePromptRuntimeControls, readPromptRuntimeControlChanges, validatePromptRuntimeControls } from './runtimeControls';
import { PromptStepRequest, RetryStepRequest, SteerStepRequest } from './promptStepRequests';
import { PromptAccepted, PromptRetryCommitted, promptAdmissionKey, promptRetryReceiptKey, type PromptRetryReceipt } from './promptOps';
import { daemonFileRefFromPart } from '#/agent/media/mediaRef';
import {
  INVALID_IMAGE_DATA_URL_MESSAGE,
  isDataUrl,
  matchesKnownTruncatedImageDataUrl,
  parseCompleteImageDataUrl,
} from '#/agent/media/image-format-policy';
import { materializePromptDaemonRefs } from '#/agent/media/promptMediaIntake';
import { ISessionMediaStore } from '#/agent/media/sessionMediaStore';

export interface PromptCompletedPayload {
  readonly promptId: string;
  readonly finishedAt: string;
  readonly reason: 'completed' | 'failed' | 'blocked';
  readonly error?: ErrorPayload;
}

const promptCompletedSchema = z.object({
  promptId: z.string().min(1),
  finishedAt: z.string(),
  reason: z.union([z.literal('completed'), z.literal('failed'), z.literal('blocked')]),
  error: z.custom<ErrorPayload>().optional(),
});

export class PromptCompleted extends Event2<PromptCompletedPayload> {
  static override readonly type = 'prompt.completed';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = promptCompletedSchema;
}
export interface PromptCompleted extends PromptCompletedPayload {}

export interface PromptAbortedPayload {
  readonly promptId: string;
  readonly abortedAt: string;
  readonly beforeStart?: boolean;
}

const promptAbortedSchema = z.object({
  promptId: z.string().min(1),
  abortedAt: z.string(),
  beforeStart: z.boolean().optional(),
});

export class PromptAborted extends Event2<PromptAbortedPayload> {
  static override readonly type = 'prompt.aborted';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = promptAbortedSchema;
}
export interface PromptAborted extends PromptAbortedPayload {}

export interface PromptSteeredPayload {
  readonly activePromptId: string;
  readonly promptIds: string[];
  readonly content: ContentPart[];
  readonly steeredAt: string;
}

const promptSteeredSchema = z.object({
  activePromptId: z.string(),
  promptIds: z.array(z.string()),
  content: z.custom<ContentPart[]>(),
  steeredAt: z.string(),
});

export class PromptSteered extends Event2<PromptSteeredPayload> {
  static override readonly type = 'prompt.steered';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = promptSteeredSchema;
}
export interface PromptSteered extends PromptSteeredPayload {}

export class PromptSteerAccepted extends Event2<{ readonly promptIds: readonly string[] }> {
  declare readonly promptIds: readonly string[];
  static override readonly type = 'prompt.steer_accepted';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = z.object({ promptIds: z.array(z.string().min(1)).min(1) });
}

export interface PromptExternalSteerStartedPayload {
  readonly promptIds: readonly string[];
  readonly attemptId?: string;
  readonly turnId?: number;
}

export class PromptExternalSteerStarted extends Event2<PromptExternalSteerStartedPayload> {
  declare readonly promptIds: readonly string[];
  declare readonly attemptId: string | undefined;
  declare readonly turnId: number | undefined;
  static override readonly type = 'prompt.external_steer_started';
  static override readonly durable = true;
  static override readonly schema = z.object({
    promptIds: z.array(z.string().min(1)).min(1),
    attemptId: z.string().min(1).optional(),
    turnId: z.number().int().nonnegative().optional(),
  });
}

export const promptResolutionKey = defineState('promptResolution', (): Map<string, true> => new Map())
  .replayable({ schema: z.map(z.string(), z.literal(true)) })
  .on(PromptCompleted, (state, event) => {
    if (state.has(event.promptId)) return state;
    state.set(event.promptId, true);
  })
  .on(PromptAborted, (state, event) => {
    if (state.has(event.promptId)) return state;
    state.set(event.promptId, true);
  })
  .on(PromptSteered, (state, event) => {
    for (const promptId of event.promptIds) {
      if (!state.has(promptId)) state.set(promptId, true);
    }
  });

const appendTimingSchema = z.enum(['agent_idle', 'subagents_done', 'tasks_done']);

export interface PromptQueuedPayload {
  readonly promptId: string;
  readonly userMessageId?: string;
  readonly origin?: PromptOrigin;
  readonly content: ContentPart[];
  readonly queueLength: number;
  readonly appendTiming?: DeferredAppendTiming;
  readonly revision?: number;
}

export class PromptQueued extends Event2<PromptQueuedPayload> {
  static override readonly type = 'prompt.queued';
  static override readonly observable = true;
}
export interface PromptQueued extends PromptQueuedPayload {}

export interface PromptQueueHoldChangedPayload {
  readonly hold: PromptQueueHold | null;
}

export class PromptQueueHoldChanged extends Event2<PromptQueueHoldChangedPayload> {
  static override readonly type = 'prompt.queue_hold_changed';
  static override readonly observable = true;
}
export interface PromptQueueHoldChanged extends PromptQueueHoldChangedPayload {}

export interface PromptDeliveryReasonChangedPayload {
  readonly promptId: string;
  readonly deliveryReason: PromptSnapshot['deliveryReason'] | null;
}

export class PromptDeliveryReasonChanged extends Event2<PromptDeliveryReasonChangedPayload> {
  static override readonly type = 'prompt.delivery_reason_changed';
  static override readonly observable = true;
}
export interface PromptDeliveryReasonChanged extends PromptDeliveryReasonChangedPayload {}

export interface PromptEnqueuedPayload {
  readonly schemaVersion: 1;
  readonly promptId: string;
  readonly userMessageId: string;
  readonly createdAt: string;
  readonly message: ContextMessage;
  readonly execution?: PromptExecutionBinding;
  readonly goalId?: string | null;
  readonly deferredDisabledTools?: readonly string[];
  readonly alreadyMaterialized: boolean;
  readonly appendTiming: DeferredAppendTiming;
  readonly revision: number;
  readonly queueIndex: number;
  readonly steerAccepted?: true;
  readonly retryFingerprint?: string;
  readonly retryStatus?: 'running' | 'queued';
  readonly retryContentRanges?: readonly import('./prompt').PromptContentRange[];
}

const promptEnqueuedSchema = z.object({
  schemaVersion: z.literal(1),
  promptId: z.string().min(1),
  userMessageId: z.string().min(1),
  createdAt: z.string(),
  message: z.custom<ContextMessage>(),
  execution: z.custom<PromptExecutionBinding>().optional(),
  goalId: z.string().nullable().optional(),
  deferredDisabledTools: z.array(z.string()).optional(),
  alreadyMaterialized: z.boolean(),
  appendTiming: appendTimingSchema,
  revision: z.number().int().nonnegative(),
  queueIndex: z.number().int().nonnegative(),
  steerAccepted: z.literal(true).optional(),
  retryFingerprint: z.string().optional(),
  retryStatus: z.enum(['running', 'queued']).optional(),
  retryContentRanges: z.array(z.object({ index: z.number().int().nonnegative(), start: z.number().int().nonnegative(), end: z.number().int().nonnegative() })).optional(),
});

export class PromptEnqueued extends Event2<PromptEnqueuedPayload> {
  static override readonly type = 'prompt.enqueued';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = promptEnqueuedSchema;
}
export interface PromptEnqueued extends PromptEnqueuedPayload {}

promptAdmissionKey.on(PromptEnqueued, (state, event) => {
  state.set(event.promptId, true);
});
promptRetryReceiptKey.on(PromptEnqueued, (state, event) => {
  if (event.retryFingerprint === undefined || state.has(event.promptId)) return;
  state.set(event.promptId, { fingerprint: event.retryFingerprint, receipt: {
    status: event.retryStatus ?? 'queued', createdAt: event.createdAt, appendTiming: event.appendTiming,
    revision: event.revision, userMessageId: event.userMessageId, message: castDraft(event.message),
    execution: castDraft(event.execution), deferredDisabledTools: castDraft(event.deferredDisabledTools),
    contentRanges: castDraft(event.retryContentRanges),
    deliveryState: event.steerAccepted ? 'accepted' : undefined,
  } });
});

export interface PromptReplacedPayload {
  readonly promptId: string;
  readonly content: ContentPart[];
  readonly message: ContextMessage;
  readonly execution?: PromptExecutionBinding;
  readonly revision: number;
  readonly replacedAt: string;
}

const promptReplacedSchema = z.object({
  promptId: z.string().min(1),
  content: z.custom<ContentPart[]>(),
  message: z.custom<ContextMessage>(),
  execution: z.custom<PromptExecutionBinding>().optional(),
  revision: z.number().int().nonnegative(),
  replacedAt: z.string(),
});

export class PromptReplaced extends Event2<PromptReplacedPayload> {
  static override readonly type = 'prompt.replaced';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = promptReplacedSchema;
}
export interface PromptReplaced extends PromptReplacedPayload {}

export interface PromptTimingChangedPayload {
  readonly promptId: string;
  readonly appendTiming: DeferredAppendTiming;
  readonly revision: number;
  readonly changedAt: string;
}

const promptTimingChangedSchema = z.object({
  promptId: z.string().min(1),
  appendTiming: appendTimingSchema,
  revision: z.number().int().nonnegative(),
  changedAt: z.string(),
});

export class PromptTimingChanged extends Event2<PromptTimingChangedPayload> {
  static override readonly type = 'prompt.timing_changed';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = promptTimingChangedSchema;
}
export interface PromptTimingChanged extends PromptTimingChangedPayload {}

export interface PromptMovedPayload {
  readonly promptId: string;
  readonly targetIndex: number;
  readonly queuedPromptIds: string[];
  readonly movedAt: string;
}

const promptMovedSchema = z.object({
  promptId: z.string().min(1),
  targetIndex: z.number().int().nonnegative(),
  queuedPromptIds: z.array(z.string().min(1)),
  movedAt: z.string(),
});

export class PromptMoved extends Event2<PromptMovedPayload> {
  static override readonly type = 'prompt.moved';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = promptMovedSchema;
}
export interface PromptMoved extends PromptMovedPayload {}
registerEvent2Class(PromptMoved);

export interface PromptLaunchCommittedPayload {
  readonly launchId: string;
  readonly promptId: string;
  readonly revision: number;
  readonly committedAt: string;
}

const promptLaunchCommittedSchema = z.object({
  launchId: z.string().min(1),
  promptId: z.string().min(1),
  revision: z.number().int().nonnegative(),
  committedAt: z.string(),
});

export class PromptLaunchCommitted extends Event2<PromptLaunchCommittedPayload> {
  static override readonly type = 'prompt.launch_committed';
  static override readonly durable = true;
  static override readonly schema = promptLaunchCommittedSchema;
}
export interface PromptLaunchCommitted extends PromptLaunchCommittedPayload {}

export interface PromptSubmittedPayload {
  readonly agentId: string;
  readonly promptId: string;
  readonly userMessageId: string;
  readonly status: 'running' | 'queued';
  readonly content: ContentPart[];
  readonly createdAt: string;
  readonly appendTiming: DeferredAppendTiming;
  readonly revision: number;
}

export class PromptSubmitted extends Event2<PromptSubmittedPayload> {
  static override readonly type = 'prompt.submitted';
  static override readonly observable = true;
}
export interface PromptSubmitted extends PromptSubmittedPayload {}

export interface PromptStartedPayload {
  readonly agentId: string;
  readonly promptId: string;
}

export class PromptStarted extends Event2<PromptStartedPayload> {
  static override readonly type = 'prompt.started';
  static override readonly observable = true;
}
export interface PromptStarted extends PromptStartedPayload {}

interface PersistedPromptQueueEntry extends PromptEnqueuedPayload {
  readonly originalMessage?: ContextMessage;
  readonly externalDeliveryReason?: 'executor_deferred' | 'external_retry';
}

interface PersistedPromptQueueState {
  readonly deliveryVersion: 1;
  readonly entries: Map<string, unknown>;
  readonly order: string[];
}

async function transformPromptRecord(
  record: WireRecord,
  transform: PartsTransformer,
): Promise<WireRecord> {
  if (record.type !== PromptEnqueued.type && record.type !== PromptReplaced.type) return record;
  const message = record['message'] as ContextMessage | undefined;
  if (message === undefined) return record;
  const content = await transform(message.content);
  if (content === message.content) return record;
  return { ...record, message: { ...message, content: [...content] } };
}

async function transformPromptQueueState(
  state: PersistedPromptQueueState,
  transform: PartsTransformer,
): Promise<PersistedPromptQueueState> {
  let changed = false;
  const entries = new Map<string, unknown>();
  for (const [promptId, raw] of state.entries) {
    const entry = raw as PersistedPromptQueueEntry;
    const content = await transform(entry.message.content);
    if (content === entry.message.content) {
      entries.set(promptId, entry);
      continue;
    }
    changed = true;
    entries.set(promptId, {
      ...entry,
      message: { ...entry.message, content: [...content] },
    });
  }
  return changed ? { ...state, entries } : state;
}

export const promptQueueKey = defineState(
  'prompt.queue',
  (): PersistedPromptQueueState => ({ deliveryVersion: 1, entries: new Map(), order: [] }),
).replayable({
  schema: z.custom<PersistedPromptQueueState>()
    .refine(state => state.deliveryVersion === 1 || state.entries.size === 0)
    .transform((state): PersistedPromptQueueState => state.deliveryVersion === 1 ? state : { ...state, deliveryVersion: 1 }),
  blobs: {
    dehydrate: transformPromptRecord,
    rehydrate: transformPromptQueueState,
  },
})
  .on(PromptEnqueued, (state, event) => {
    state.entries.set(event.promptId, Object.assign({}, event, { originalMessage: event.message }));
    const existing = state.order.indexOf(event.promptId);
    if (existing >= 0) state.order.splice(existing, 1);
    state.order.splice(Math.min(event.queueIndex, state.order.length), 0, event.promptId);
  })
  .on(PromptExternalSteerStarted, (state, event) => {
    for (const promptId of event.promptIds) {
      const entry = state.entries.get(promptId) as PersistedPromptQueueEntry | undefined;
      if (entry !== undefined) state.entries.set(promptId, { ...entry, externalDeliveryReason: 'external_retry' });
    }
  })
  .on(ExecutorHintDelivery, (state, event) => {
    const entry = event.promptId === undefined ? undefined : state.entries.get(event.promptId) as PersistedPromptQueueEntry | undefined;
    if (entry === undefined) return;
    const externalDeliveryReason = event.status === 'undelivered' ? 'external_retry'
      : event.status === 'queued' ? 'executor_deferred' : undefined;
    state.entries.set(entry.promptId, { ...entry, externalDeliveryReason });
  })
  .on(ContextUndo, (state, { replacementPrompt: event }) => {
    if (event === undefined) return;
    state.entries.set(event.promptId, Object.assign({}, event, { originalMessage: event.message }));
    const existing = state.order.indexOf(event.promptId);
    if (existing >= 0) state.order.splice(existing, 1);
    state.order.splice(Math.min(event.queueIndex, state.order.length), 0, event.promptId);
  })
  .on(PromptReplaced, (state, event) => {
    const entry = state.entries.get(event.promptId) as PersistedPromptQueueEntry | undefined;
    if (entry === undefined) return;
    state.entries.set(event.promptId, Object.assign({}, entry, {
      originalMessage: entry.originalMessage ?? entry.message,
      message: event.message,
      execution: event.execution ?? entry.execution,
      revision: event.revision,
    }));
  })
  .on(PromptTimingChanged, (state, event) => {
    const entry = state.entries.get(event.promptId) as PersistedPromptQueueEntry | undefined;
    if (entry === undefined) return;
    state.entries.set(event.promptId, Object.assign({}, entry, {
      appendTiming: event.appendTiming,
      revision: event.revision,
    }));
  })
  .on(ModelSwitchQueued, (state, event) => {
    const id = modelSwitchQueueId(event.entry.input.operationId);
    const existing = state.order.indexOf(id);
    if (existing >= 0) state.order.splice(existing, 1);
    if (event.entry.placement !== 'setting') state.order.splice(Math.min(event.queueIndex, state.order.length), 0, id);
  })
  .on(ModelSwitchQueueStatus, (state, event) => {
    if (event.receipt.state === 'pending' || event.receipt.state === 'preparing') return;
    const index = state.order.indexOf(modelSwitchQueueId(event.operationId));
    if (index >= 0) state.order.splice(index, 1);
  })
  .on(PromptMoved, (state, event) => {
    state.order.splice(0, state.order.length, ...event.queuedPromptIds);
  })
  .on(PromptOutcomeCommitted, (state, event) => {
    state.entries.delete(event.terminal.promptId);
    const index = state.order.indexOf(event.terminal.promptId);
    if (index >= 0) state.order.splice(index, 1);
  })
  .on(PromptLaunchCommitted, (state, event) => {
    state.entries.delete(event.promptId);
    const index = state.order.indexOf(event.promptId);
    if (index >= 0) state.order.splice(index, 1);
  })
  .on(PromptAborted, (state, event) => {
    state.entries.delete(event.promptId);
    const index = state.order.indexOf(event.promptId);
    if (index >= 0) state.order.splice(index, 1);
  })
  .on(PromptCompleted, (state, event) => {
    state.entries.delete(event.promptId);
    const index = state.order.indexOf(event.promptId);
    if (index >= 0) state.order.splice(index, 1);
  })
  .on(PromptSteered, (state, event) => {
    for (const promptId of event.promptIds) {
      state.entries.delete(promptId);
      const index = state.order.indexOf(promptId);
      if (index >= 0) state.order.splice(index, 1);
    }
  });

export const promptIdentityKey = defineState('prompt.identity', (): Map<string, PromptIdentity> => new Map())
  .replayable({ schema: z.custom<Map<string, PromptIdentity>>().refine((value) =>
    value instanceof Map && [...value.values()].every((identity) => identity.currentRequest !== undefined)) })
  .on(PromptEnqueued, (state, event) => {
    if (!state.has(event.promptId)) state.set(event.promptId, { promptId: event.promptId, phase: 'pending', steerAccepted: event.steerAccepted,
      fingerprint: promptFingerprint(event), retryFingerprint: event.retryFingerprint, currentRequest: promptRequestFingerprint(event) });
  })
  .on(PromptSteerAccepted, (state, event) => {
    for (const id of event.promptIds) {
      const entry = state.get(id);
      if (entry?.phase === 'pending') state.set(id, { ...entry, steerAccepted: true });
    }
  })
  .on(ContextUndo, (state, { replacementPrompt: event }) => {
    if (event === undefined || state.has(event.promptId)) return;
    state.set(event.promptId, { promptId: event.promptId, phase: 'pending',
      fingerprint: promptFingerprint(event), retryFingerprint: event.retryFingerprint, currentRequest: promptRequestFingerprint(event) });
  })
  .on(PromptReplaced, (state, event) => {
    const entry = state.get(event.promptId);
    if (entry?.currentRequest === undefined || entry.phase !== 'pending') return;
    state.set(event.promptId, { ...entry, currentRequest: updatePromptRequestFingerprint(entry.currentRequest, event) });
  })
  .on(PromptTimingChanged, (state, event) => {
    const entry = state.get(event.promptId);
    if (entry?.currentRequest === undefined || entry.phase !== 'pending') return;
    state.set(event.promptId, { ...entry, currentRequest: updatePromptRequestFingerprint(entry.currentRequest, event) });
  })
  .on(PromptLaunchCommitted, (state, event) => {
    const entry = state.get(event.promptId);
    if (entry !== undefined) state.set(event.promptId, { ...entry, phase: 'launched' });
  })
  .on(TurnPrompt, (state, event) => {
    const entry = event.promptId === undefined ? undefined : state.get(event.promptId);
    if (entry !== undefined) state.set(entry.promptId, { ...entry, phase: 'launched', turnId: event.turnId });
  })
  .on(TurnSteer, (state, event) => {
    const entry = event.promptId === undefined ? undefined : state.get(event.promptId);
    if (entry !== undefined) {
      state.delete(entry.promptId);
      state.set(entry.promptId, { ...entry, phase: 'launched', turnId: event.turnId });
    }
  })
  .on(PromptSteered, (state, event) => {
    const turnId = state.get(event.activePromptId)?.turnId ?? event.promptIds.map(id => state.get(id)?.turnId).find(id => id !== undefined);
    for (const promptId of event.promptIds) {
      const entry = state.get(promptId);
      if (entry !== undefined) {
        state.delete(promptId);
        state.set(promptId, { ...entry, phase: 'launched', steered: true, turnId: turnId ?? entry.turnId });
      }
    }
  })
  .on(PromptOutcomeCommitted, (state, event) => {
    const entry = state.get(event.terminal.promptId);
    if (entry !== undefined) state.set(event.terminal.promptId, { ...entry, phase: 'terminal', turnId: event.terminal.turnId, terminal: event.terminal });
  });

interface Deferred<T> { readonly promise: Promise<T>; resolve(value: T): void; reject(reason: unknown): void }
interface Record extends PromptSnapshot {
  readonly submissionSignal?: AbortSignal;
  readonly parentReceiptManaged?: boolean;
  readonly priority?: 'front';
  state: PromptState;
  deliveryReason?: PromptHandle['deliveryReason'];
  error?: ErrorPayload;
  message: ContextMessage;
  originalMessage: ContextMessage;
  appendTiming: DeferredAppendTiming;
  revision: number;
  execution?: PromptExecutionBinding;
  readonly goalId?: string | null;
  readonly deferredDisabledTools?: readonly string[];
  readonly alreadyMaterialized: boolean;
  readonly historyMutationLease?: PromptInput['historyMutationLease'];
  workAdmission?: WorkAdmission;
  workHold?: IDisposable;
  readonly launchedDeferred: Deferred<Turn | undefined>;
  readonly completionDeferred: Deferred<PromptCompletion>;
  handle: PromptHandle;
  detachedForClose?: boolean;
  releaseSubmissionSignal?: () => void;
  outcomeCommitted?: boolean;
  referencesPreparedRevision?: number;
}

export function bundledSkillActivations(origin: PromptOrigin | undefined): readonly BundledSkillActivation[] {
  if (origin?.kind === 'merged') return origin.origins.flatMap((item) => bundledSkillActivations(item));
  return origin?.kind === 'user' ? origin.skillActivations ?? [] : [];
}

function bundledSkillBlockCount(message: ContextMessage): number {
  return bundledSkillActivations(message.origin).length;
}

function stripBundledSkillBlocks(message: ContextMessage): ContentPart[] {
  return message.content.slice(bundledSkillBlockCount(message));
}

function replacePromptContent(
  message: ContextMessage,
  replacement: readonly ContentPart[],
  replaceAttachments: boolean,
): ContentPart[] {
  const skillBlockCount = bundledSkillBlockCount(message);
  const skillBlocks = message.content.slice(0, skillBlockCount);
  if (replaceAttachments || replacement.some((part) => part.type !== 'text')) return [...skillBlocks, ...replacement];
  const content: ContentPart[] = [];
  let replacedText = false;
  for (const part of message.content.slice(skillBlockCount)) {
    if (part.type !== 'text') {
      content.push(part);
    } else if (!replacedText) {
      content.push(...replacement);
      replacedText = true;
    }
  }
  if (!replacedText) content.unshift(...replacement);
  return [...skillBlocks, ...content];
}

function mergeSteerMessages(records: readonly Pick<Record, 'message'>[]): ContextMessage {
  const skillActivations = records.flatMap((item) => bundledSkillActivations(item.message.origin));
  return {
    id: records[0]?.message.id,
    role: 'user',
    content: [
      ...records.flatMap((item) => item.message.content.slice(0, bundledSkillBlockCount(item.message))),
      ...records.flatMap((item) => stripBundledSkillBlocks(item.message)),
    ],
    toolCalls: [],
    origin: sharedSteerOrigin(records, skillActivations),
  };
}

function sharedSteerOrigin(
  records: readonly Pick<Record, 'message'>[],
  skillActivations: readonly BundledSkillActivation[],
): PromptOrigin {
  const origins = records.map((item): PromptOrigin => item.message.origin ?? { kind: 'unknown' });
  if (origins.length === 1) return origins[0]!;
  if (origins.every((origin) => origin.kind === 'user')) return skillActivations.length > 0 ? { kind: 'user', skillActivations } : USER_PROMPT_ORIGIN;
  return { kind: 'merged', origins };
}

interface PresentedSpan {
  readonly start: number;
  readonly end: number;
  readonly kind: string;
  readonly [key: string]: unknown;
}

interface TextRange {
  start: number;
  end: number;
}

function readPresentedSpans(value: unknown): readonly PresentedSpan[] {
  if (typeof value !== 'object' || value === null) return [];
  const spans = (value as { spans?: unknown }).spans;
  if (!Array.isArray(spans)) return [];
  return spans.filter((span): span is PresentedSpan => {
    if (typeof span !== 'object' || span === null) return false;
    const candidate = span as { start?: unknown; end?: unknown; kind?: unknown };
    return Number.isInteger(candidate.start) && Number.isInteger(candidate.end) && typeof candidate.kind === 'string';
  });
}

function compressionCaptionRanges(text: string, presentation: unknown): TextRange[] {
  const ranges = readPresentedSpans(presentation)
    .filter((span) => span.kind === 'image_compression' && span.start >= 0 && span.end > span.start && span.end <= text.length)
    .map(({ start, end }) => ({ start, end }))
    .toSorted((left, right) => left.start - right.start || left.end - right.end);
  const merged: TextRange[] = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous !== undefined && range.start < previous.end) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push(range);
    }
  }
  return merged;
}

function offsetAfterRemoving(offset: number, removals: readonly TextRange[]): number {
  let removed = 0;
  for (const range of removals) {
    if (range.end <= offset) {
      removed += range.end - range.start;
    } else if (range.start < offset) {
      removed += offset - range.start;
      break;
    } else {
      break;
    }
  }
  return offset - removed;
}

function removeTextRanges(text: string, removals: readonly TextRange[]): string {
  let cursor = 0;
  let result = '';
  for (const range of removals) {
    result += text.slice(cursor, range.start);
    cursor = range.end;
  }
  return result + text.slice(cursor);
}

function removePresentationRanges(
  presentation: unknown,
  textLength: number,
  removals: readonly TextRange[],
): unknown {
  if (typeof presentation !== 'object' || presentation === null) return undefined;
  const spans = readPresentedSpans(presentation);
  const next: PresentedSpan[] = [];
  for (const span of spans) {
    if (span.kind === 'image_compression') continue;
    const start = Math.max(0, Math.min(textLength, span.start));
    const end = Math.max(start, Math.min(textLength, span.end));
    if (end <= start) continue;
    let pieces: TextRange[] = [{ start, end }];
    for (const removal of removals) {
      pieces = pieces.flatMap((piece) => {
        if (removal.end <= piece.start || removal.start >= piece.end) return [piece];
        const result: TextRange[] = [];
        if (piece.start < removal.start) result.push({ start: piece.start, end: removal.start });
        if (removal.end < piece.end) result.push({ start: removal.end, end: piece.end });
        return result;
      });
    }
    for (const piece of pieces) {
      next.push({
        ...span,
        start: offsetAfterRemoving(piece.start, removals),
        end: offsetAfterRemoving(piece.end, removals),
      });
    }
  }
  if (next.length === 0) return undefined;
  return { ...(presentation as { readonly [key: string]: unknown }), spans: next };
}

function extractMarkedCompressionCaptions(
  text: string,
  presentation: unknown,
): { readonly text: string; readonly presentation: unknown; readonly captions: readonly string[] } {
  const removals = compressionCaptionRanges(text, presentation);
  if (removals.length === 0) return { text, presentation, captions: [] };
  const captions: string[] = [];
  for (const range of removals) {
    const marked = text.slice(range.start, range.end);
    const extracted = extractImageCompressionCaptions(marked);
    captions.push(...(extracted.captions.length > 0 ? extracted.captions : [marked]));
  }
  return {
    text: removeTextRanges(text, removals),
    presentation: removePresentationRanges(presentation, text.length, removals),
    captions,
  };
}

function extractHookBlockError(messages: readonly ContextMessage[]): ErrorPayload | undefined {
  for (const message of messages) {
    if (message.role !== 'assistant' || message.origin?.kind !== 'hook_result' || message.origin.blocked !== true) continue;
    const raw = message.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n').trim();
    const match = /^<hook_result\b[^>]*>\s*([\s\S]*?)\s*<\/hook_result>$/i.exec(raw);
    const reason = (match?.[1] ?? raw).trim();
    if (reason.length > 0) return { code: ErrorCodes.REQUEST_INVALID, message: reason, retryable: false };
  }
  return undefined;
}

export const promptLaunchingKey = defineState<boolean>('prompt.launching', () => false);

export class AgentPromptService implements IAgentPromptService {
  declare readonly _serviceBrand: undefined;
  private active: (Record & { turn: Turn }) | undefined;
  private readonly pending: Record[] = [];
  private readonly immediatePromptIds = new Set<string>();
  private readonly passiveSteerPromptIds = new Set<string>();
  private readonly pendingLaunchSteerIds = new Set<string>();
  private readonly pendingAbortCommits = new Set<Promise<void>>();
  private readonly appliedThinkingClears = new Set<string>();
  private readonly queuedExternalSteerIds = new Set<string>();
  private readonly steered = new Map<string, Record[]>();
  private readonly steeredTurnIds = new Map<string, number>();
  private readonly steeringFlights = new Map<
    string,
    { readonly record: Record; readonly receipt: EnqueueReceipt; readonly turnId: number; reason?: Error }
  >();
  private launchingBatch: readonly Record[] = [];
  private launchingCommitStarted = false;
  private launchingSteerAccepted = false;
  private launchingPrompt: {
    readonly record: Record;
    readonly controller: AbortController;
    readonly settled: Promise<void>;
    waitingForExternalCleanup?: boolean;
    receipt?: EnqueueReceipt;
  } | undefined;
  private readonly promptIds = new KeyReservationRegistry<string>();
  private readonly steeringPromptIds = new Set<string>();
  private readonly steerHookControllers = new Map<string, AbortController>();
  private readonly recoveryPendingIds = new Set<string>();
  private readonly interruptedCohortPromptIds = new Set<string>();
  private historyRewriteBarrierDepth = 0;
  private readonly interruptedCohortSwitchIds = new Set<string>();
  private steering = 0;
  private waitingForLoop = false;
  private restoredDormant = false;
  private recoveryFlight: Promise<void> | undefined;
  private readonly editHolds = new Map<string, { readonly promptId: string; timer: ReturnType<typeof setTimeout> }>();
  private fullCompactionService: IAgentFullCompactionService | undefined;
  readonly hooks = { onBeforeSubmitPrompt: new OrderedHookSlot<PromptSubmitContext>() };

  constructor(
    @IAgentContextMemoryService private readonly context: IAgentContextMemoryService,
    @IAgentSystemReminderService private readonly reminders: IAgentSystemReminderService,
    @IInstantiationService private readonly instantiation: IInstantiationService,
    @IAgentLoopService private readonly loop: IAgentLoopService,
    @IAgentTaskService private readonly tasks: IAgentTaskService,
    @IAgentProfileService private readonly profile: IAgentProfileService,
    @IAgentPermissionModeService private readonly permissionMode: IAgentPermissionModeService,
    @IAgentPlanService private readonly plan: IAgentPlanService,
    @IAgentToolExecutorService toolExecutor: IAgentToolExecutorService,
    @IAgentToolPolicyService private readonly toolPolicy: IAgentToolPolicyService,
    @IEventDispatcher private readonly dispatcher: IEventDispatcher,
    @IAgentStateService private readonly states: IAgentStateService,
    @IEventBus private readonly eventBus: IEventBus,
    @ITelemetryService private readonly telemetry: ITelemetryService,
    @ISessionMetadata private readonly metadata: ISessionMetadata,
    @IEventService private readonly eventService: IEventService,
    @ISessionContext private readonly sessionContext: ISessionContext,
    @IAgentScopeContext private readonly scopeContext: IAgentScopeContext,
    @ISessionHistoryMutationService
    private readonly historyMutation: ISessionHistoryMutationService,
    @IWireService private readonly wire: IWireService,
    @IBlobStore private readonly blobs: IBlobStore,
    @ILogService private readonly log: ILogService,
    @ISessionExecutionControl private readonly executionControl: ISessionExecutionControl,
    @IWorkAdmissionService private readonly workAdmission: IWorkAdmissionService,
    @ref(IModelAliasService) private readonly modelAliasesRef?: LiveRef<IModelAliasService>,
    @ref(IConfigService) private readonly configRef?: LiveRef<IConfigService>,
    @ref(IModelService) private readonly modelsRef?: LiveRef<IModelService>,
    @ref(IAgentTokenCountingService) private readonly tokensRef?: LiveRef<IAgentTokenCountingService>,
  ) {
    let executionWasHeld = false;
    void executionControl.read().then((initial) => {
      if (initial.phase !== 'running') executionWasHeld = true;
    }, () => undefined);
    const executionSubscription = executionControl.onDidChange((state) => {
      const held = state.phase !== 'running';
      if (executionControl.isDurablyPaused()) this.releaseDurablyPausedAdmissions();
      if (state.phase === 'resuming' || (executionWasHeld && !held)) {
        this.activateRestoredQueue();
        this.ensurePendingWorkAdmissions();
      }
      executionWasHeld = held;
      if (!executionControl.isHeld()) this.scheduleNext();
    });
    instantiation.onWillDispose(() => { executionSubscription.dispose(); });
    this.states.contributeState(promptLaunchingKey);
    this.states.contributeState(promptAdmissionKey);
    this.states.contributeState(promptRetryReceiptKey);
    this.states.contributeState(promptResolutionKey);
    this.states.contributeState(promptQueueKey);
    this.states.contributeState(modelSwitchQueueKey);
    this.states.contributeState(promptIdentityKey);
    this.dispatcher.hooks.onDidRestore.register('prompt-queue', async (_ctx, next) => {
      await this.restorePendingQueue();
      const restored = await this.executionControl.read().catch(() => undefined);
      if (restored !== undefined && restored.phase !== 'running') executionWasHeld = true;
      await next();
    });
    const taskSettlementSubscription = eventBus.subscribe(TaskSettlementReady, () => {
      this.scheduleNext();
    });
    const taskRestorationSubscription = eventBus.subscribe(TaskRestorationSettled, () => {
      this.activateRestoredQueue();
      this.scheduleNext();
    });
    instantiation.onWillDispose(() => {
      void taskSettlementSubscription.dispose();
      void taskRestorationSubscription.dispose();
    });
    toolExecutor.hooks.onDidExecuteTool.register('prompt-service-delivery', async (ctx, next) => {
      await this.deliverToolResult(ctx);
      await next();
    });
  }

  private get launching(): boolean {
    return this.states.get(promptLaunchingKey);
  }

  private set launching(value: boolean) {
    this.states.set(promptLaunchingKey, value);
  }

  private switchFlight?: { operationId: string; controller: AbortController; receipt: ModelSwitchReceipt; summarizing?: boolean; promise?: Promise<ModelSwitchReceipt> };
  private readonly immediateModelSwitchIds = new Set<string>();
  private readonly modelSwitchAdmissions = new Map<string, WorkAdmission>();

  private admitModelSwitch(operationId: string, allowWhilePaused = false): void {
    if (!allowWhilePaused && this.executionControl.isDurablyPaused()) return;
    if (!this.modelSwitchAdmissions.has(operationId)) this.modelSwitchAdmissions.set(operationId, this.workAdmission.acquire('model-switch'));
  }

  private attachRecordWorkAdmission(record: Record, kind: string, allowWhilePaused = false): void {
    if ((!allowWhilePaused && this.executionControl.isDurablyPaused()) || record.workAdmission !== undefined) return;
    record.workAdmission = this.workAdmission.acquire(kind);
    record.workHold = record.workAdmission.hold(record.completionDeferred.promise);
    void record.completionDeferred.promise.then(
      () => this.releaseRecordWorkAdmission(record),
      () => this.releaseRecordWorkAdmission(record),
    );
  }

  private releaseRecordWorkAdmission(record: Record): void {
    void record.workHold?.dispose();
    record.workHold = undefined;
    record.workAdmission?.dispose();
    record.workAdmission = undefined;
  }

  private releaseDurablyPausedAdmissions(): void {
    if (this.active !== undefined && this.executionControl.resumePoint(this.scopeContext.agentId)?.turnId === this.active.turn.id) {
      this.releaseRecordWorkAdmission(this.active);
      for (const steered of this.steered.get(this.active.id) ?? []) this.releaseRecordWorkAdmission(steered);
    }
    for (const record of this.pending) this.releaseRecordWorkAdmission(record);
    for (const [operationId, admission] of this.modelSwitchAdmissions) {
      if (this.switchFlight?.operationId === operationId) continue;
      this.modelSwitchAdmissions.delete(operationId);
      admission.dispose();
    }
  }

  private activateRestoredQueue(): void {
    if (!this.restoredDormant || this.executionControl.isHeld()) return;
    this.restoredDormant = false;
    this.ensurePendingWorkAdmissions();
  }

  private isPromptQuarantined(item: Record): boolean {
    return item.deliveryReason === 'external_retry' ||
      item.deliveryReason === 'interrupted_turn' ||
      this.interruptedCohortPromptIds.has(item.id);
  }

  private isModelSwitchQuarantined(operationId: string): boolean {
    return this.interruptedCohortSwitchIds.has(operationId);
  }

  private setPromptDeliveryReason(item: Record, reason: PromptSnapshot['deliveryReason']): void {
    if (item.deliveryReason === reason) return;
    item.deliveryReason = reason;
    this.publishDeliveryReasonChanged(item.id, reason);
  }

  private ensurePendingWorkAdmissions(): void {
    if (this.active !== undefined && this.active.workAdmission === undefined) {
      try {
        this.attachRecordWorkAdmission(this.active, 'resumed-prompt', true);
        for (const steered of this.steered.get(this.active.id) ?? []) {
          this.attachRecordWorkAdmission(steered, 'resumed-steer', true);
        }
      } catch { return; }
    }
    if (this.restoredDormant) return;
    for (const record of this.pending) {
      if (record.workAdmission !== undefined || this.isPromptQuarantined(record)) continue;
      try { this.attachRecordWorkAdmission(record, 'restored-prompt', true); }
      catch { return; }
    }
    for (const entry of this.states.get(modelSwitchQueueKey).values()) {
      if (entry.receipt.state !== 'pending' && entry.receipt.state !== 'preparing') continue;
      if (this.isModelSwitchQuarantined(entry.input.operationId)) continue;
      try { this.admitModelSwitch(entry.input.operationId, true); }
      catch { return; }
    }
  }

  private releaseFinishedModelSwitches(): void {
    const finished = [...this.modelSwitchAdmissions].filter(([operationId]) => {
      const state = this.getModelSwitch(operationId)?.state;
      return state !== 'pending' && state !== 'preparing';
    });
    if (finished.length === 0) return;
    void this.wire.flush().then(() => {
      for (const [operationId, admission] of finished) {
        const state = this.getModelSwitch(operationId)?.state;
        if (this.modelSwitchAdmissions.get(operationId) !== admission || state === 'pending' || state === 'preparing') continue;
        this.modelSwitchAdmissions.delete(operationId);
        admission.dispose();
      }
    }, onUnexpectedError);
  }
  private readonly boundaryPromptIds = new Set<string>();
  private readonly acceptedBoundaryPromptIds = new Set<string>();
  private readonly boundarySteeringIds = new Set<string>();
  private readonly promptSwitchControllers = new Map<string, AbortController>();

  private get switchEngine(): IAgentModelSwitchService {
    return this.instantiation.invokeFunction((accessor) => accessor.get(IAgentModelSwitchService));
  }

  private get queueOrder(): readonly string[] {
    return this.states.get(promptQueueKey).order;
  }

  getModelSwitch(operationId: string): ModelSwitchReceipt | undefined {
    const entry = this.states.get(modelSwitchQueueKey).get(operationId);
    if (entry === undefined) return undefined;
    if (this.switchFlight?.operationId === operationId) return this.switchFlight.receipt;
    if (entry.receipt.state === 'preparing' || entry.receipt.state === 'completed') return entry.receipt;
    return this.switchEngine.get(operationId) ?? entry.receipt;
  }

  listModelSwitches(): ReturnType<IAgentPromptService['listModelSwitches']> {
    return [...this.states.get(modelSwitchQueueKey).values()].map((entry) => ({
      ...entry, receipt: this.getModelSwitch(entry.input.operationId) ?? entry.receipt,
      queueIndex: this.queueOrder.indexOf(modelSwitchQueueId(entry.input.operationId)),
      quarantineReason: this.interruptedCohortSwitchIds.has(entry.input.operationId) ? 'interrupted_turn' : undefined,
    }));
  }

  switchModel(input: ModelSwitchInput): Promise<ModelSwitchReceipt> {
    return this.workAdmission.run('model-switch', () => this.switchModelAdmitted(input));
  }

  private async switchModelAdmitted(input: ModelSwitchInput): Promise<ModelSwitchReceipt> {
    await this.historyMutation.runAdmission(undefined, async () => {
      if (!input.operationId.trim() || !input.model.trim() || !['direct', 'compact', 'fresh'].includes(input.mode)) {
        throw new Error2(ErrorCodes.REQUEST_INVALID, 'Model switching requires an operationId, model and explicit mode.');
      }
      if (input.intent === 'setting' && input.mode !== 'direct') {
        throw new Error2(ErrorCodes.REQUEST_INVALID, 'Only a direct binding change can be applied as a setting.');
      }
      const existing = this.states.get(modelSwitchQueueKey).get(input.operationId);
      if (existing !== undefined) {
        if (existing.input.model !== input.model || existing.input.mode !== input.mode || existing.input.thinking !== input.thinking || existing.input.intent !== input.intent) {
          throw new Error2(ErrorCodes.REQUEST_INVALID, 'This operationId already belongs to another model switch.');
        }
        await this.wire.flush();
        return;
      }
      await this.profile.validateModelSwitchTarget(input.model, input.thinking);
      const placement = input.intent === 'setting' && this.queueOrder.length === 0 ? 'setting' as const : undefined;
      if (placement === 'setting') {
        for (const entry of this.states.get(modelSwitchQueueKey).values()) {
          if (entry.placement !== 'setting' || this.getModelSwitch(entry.input.operationId)?.state !== 'pending') continue;
          await this.dispatcher.dispatch(new ModelSwitchQueueStatus({ operationId: entry.input.operationId, receipt: { ...entry.receipt, state: 'cancelled' } }));
        }
      }
      const originalBinding = { model: this.profile.getModel(), thinking: this.profile.data().thinkingLevel };
      const receipt: ModelSwitchReceipt = { operationId: input.operationId, agentId: this.scopeContext.agentId,
        state: 'pending', fromModel: originalBinding.model, toModel: input.model, mode: input.mode };
      if (this.executionControl.isHeld()) await this.executionControl.retainAgent(this.scopeContext.agentId);
      this.admitModelSwitch(input.operationId);
      await this.dispatcher.dispatch(new ModelSwitchQueued({ entry: { input: { ...input }, receipt, revision: 0, originalBinding, placement }, queueIndex: this.queueOrder.length }));
      await this.wire.flush();
    });
    this.activateRestoredQueue();
    this.releaseFinishedModelSwitches();
    if (this.getModelSwitch(input.operationId)?.state === 'preparing' && this.switchFlight?.operationId !== input.operationId
      && !this.queueOrder.includes(modelSwitchQueueId(input.operationId))) {
      return this.recoverModelSwitch(input.operationId, 'retry');
    }
    if (!this.scheduleLiveModelSwitch(input.operationId)) await this.startNext();
    return this.getModelSwitch(input.operationId)!;
  }

  private readonly liveSwitchBoundaries = new Map<string, { operationId: string; setting: boolean; prompts: Record[]; promise: Promise<void> }>();

  private scheduleLiveModelSwitch(operationId: string): boolean {
    if ((this.profile.data().executorId ?? 'native') !== 'native' || this.loop.status().state !== 'running') return false;
    const entry = this.requireModelSwitch(operationId);
    if (entry.input.intent === 'setting' && entry.placement !== 'setting') return false;
    if (this.liveSwitchBoundaries.has(operationId)) return true;
    if (entry.placement === 'setting') {
      const scheduled = [...this.liveSwitchBoundaries.values()].find(live => live.setting && live.prompts.length === 0);
      if (scheduled !== undefined) {
        this.liveSwitchBoundaries.delete(scheduled.operationId);
        scheduled.operationId = operationId;
        this.liveSwitchBoundaries.set(operationId, scheduled);
        return true;
      }
    }
    const live = { operationId, setting: entry.placement === 'setting', prompts: [] as Record[], promise: Promise.resolve() };
    this.liveSwitchBoundaries.set(operationId, live);
    live.promise = this.loop.atStepBoundary(async boundary => {
      do {
        const target = live.operationId;
        if (this.getModelSwitch(target)?.state !== 'pending' || this.isQueueSlotEditHeld(modelSwitchQueueId(target))) return;
        if (live.prompts.length > 0) await this.runSwitchBoundary(live.prompts, boundary);
        else await this.runModelSwitch(target, boundary);
        if (target === live.operationId) return;
      } while (live.setting && this.switchFlight === undefined && this.getModelSwitch(live.operationId)?.state === 'pending');
    }, { preemptForeground: false }).catch(onUnexpectedError).finally(() => {
      this.liveSwitchBoundaries.delete(live.operationId);
      for (const item of live.prompts) this.boundaryPromptIds.delete(item.id);
    });
    return true;
  }

  async updateModelSwitch(input: ModelSwitchInput, expectedRevision?: number): Promise<ModelSwitchReceipt> {
    const entry = this.requireModelSwitch(input.operationId);
    if (entry.receipt.state !== 'pending' || this.switchFlight?.operationId === input.operationId ||
        (expectedRevision !== undefined && expectedRevision !== entry.revision)) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'Only an unchanged pending model switch can be edited.');
    }
    if (!input.model.trim() || !['direct', 'compact', 'fresh'].includes(input.mode)) throw new Error2(ErrorCodes.REQUEST_INVALID, 'Invalid model switch target or mode.');
    await this.profile.validateModelSwitchTarget(input.model, input.thinking);
    const receipt = { ...entry.receipt, toModel: input.model, mode: input.mode };
    const placement = input.mode === 'direct' ? entry.placement : undefined;
    await this.dispatcher.dispatch(new ModelSwitchQueued({ entry: { ...entry, input: { ...input, intent: input.mode === 'direct' ? input.intent : undefined }, placement, receipt, revision: entry.revision + 1 }, queueIndex: Math.max(0, this.queueOrder.indexOf(modelSwitchQueueId(input.operationId))) }));
    await this.wire.flush();
    if (!this.scheduleLiveModelSwitch(input.operationId)) this.scheduleNext();
    return receipt;
  }

  private requireModelSwitch(operationId: string) {
    const entry = this.states.get(modelSwitchQueueKey).get(operationId);
    if (entry === undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, `Model switch ${operationId} does not exist.`);
    return entry;
  }

  async cancelModelSwitch(operationId: string): Promise<ModelSwitchReceipt> {
    const entry = this.requireModelSwitch(operationId);
    const flight = this.switchFlight;
    if (flight?.operationId === operationId) {
      flight.controller.abort(userCancellationReason());
      return await flight.promise ?? this.getModelSwitch(operationId)!;
    }
    const current = this.getModelSwitch(operationId)!;
    if (current.state === 'completed' || current.state === 'cancelled') return current;
    if (current.state === 'preparing') throw new Error2(ErrorCodes.REQUEST_INVALID, 'Recover this switch by operationId before cancelling; its commit may already exist.');
    const receipt: ModelSwitchReceipt = { ...entry.receipt, state: 'cancelled' };
    await this.dispatcher.dispatch(new ModelSwitchQueueStatus({ operationId, receipt }));
    await this.wire.flush();
    this.interruptedCohortSwitchIds.delete(operationId);
    this.releaseFinishedModelSwitches();
    this.syncRecoveryHold();
    this.scheduleNext();
    return receipt;
  }

  recoverModelSwitch(operationId: string, action: 'retry' | 'keep_original', mode?: import('#/agent/modelSwitch/modelSwitch').ModelSwitchMode): Promise<ModelSwitchReceipt> {
    const run = () => this.recoverModelSwitchAdmitted(operationId, action, mode);
    const admitted = this.modelSwitchAdmissions.get(operationId);
    return action === 'keep_original' ? run() : admitted === undefined ? this.workAdmission.run('model-switch-retry', run) : admitted.run(run);
  }

  private async recoverModelSwitchAdmitted(operationId: string, action: 'retry' | 'keep_original', mode?: import('#/agent/modelSwitch/modelSwitch').ModelSwitchMode): Promise<ModelSwitchReceipt> {
    let retained: ModelSwitchReceipt | undefined;
    let joinFlight = false;
    await this.historyMutation.runAdmission(undefined, async () => {
      if (this.switchFlight?.operationId === operationId && this.switchFlight.receipt.state !== 'preparing' && this.switchFlight.promise !== undefined) {
        await this.switchFlight.promise;
      }
      const entry = this.requireModelSwitch(operationId);
      const current = this.getModelSwitch(operationId)!;
      if (mode !== undefined && (!['direct', 'compact', 'fresh'].includes(mode) || action !== 'retry' || current.state === 'cancelled')) {
        throw new Error2(ErrorCodes.REQUEST_INVALID, 'A recovery mode is only supported by retry of a non-cancelled model switch.');
      }
      const changedMode = mode !== undefined && mode !== entry.input.mode;
      if (changedMode && current.state !== 'failed') {
        throw new Error2(ErrorCodes.REQUEST_INVALID, 'Only a failed model switch can select a different recovery mode; an accepted or committed mode cannot be changed.');
      }
      if (current.state === 'completed') {
        retained = current;
        return;
      }
      if (action === 'keep_original') {
        if (current.state !== 'failed' && current.state !== 'cancelled') throw new Error2(ErrorCodes.REQUEST_INVALID, 'Only a failed or cancelled switch can retain the original binding.');
        for (const item of this.pending) {
          if (item.execution?.afterModelSwitch !== operationId) continue;
          item.execution = { ...item.execution, afterModelSwitch: undefined, model: current.fromModel, thinking: entry.originalBinding.thinking };
          await this.dispatcher.dispatch(new PromptReplaced({ promptId: item.id, content: stripBundledSkillBlocks(item.message), message: item.message,
            execution: item.execution, revision: item.revision, replacedAt: new Date().toISOString() }));
        }
        if (current.state === 'failed') {
          const retired: ModelSwitchReceipt = { ...current, state: 'cancelled' };
          await this.dispatcher.dispatch(new ModelSwitchQueueStatus({ operationId, receipt: retired }));
          retained = retired;
        } else {
          retained = current;
        }
        await this.wire.flush();
        return;
      }
      if (this.switchFlight?.operationId === operationId) {
        joinFlight = true;
        return;
      }
      if (current.state === 'cancelled') throw new Error2(ErrorCodes.REQUEST_INVALID, 'A cancelled switch requires a new operationId.');
      await this.profile.validateModelSwitchTarget(entry.input.model, entry.input.thinking);
      const input = changedMode ? { ...entry.input, mode: mode!, intent: undefined } : entry.input;
      const receipt: ModelSwitchReceipt = { ...current, mode: input.mode, state: current.state === 'preparing' ? 'preparing' : 'pending', error: undefined };
      const oldIndex = this.queueOrder.indexOf(modelSwitchQueueId(operationId));
      this.interruptedCohortSwitchIds.delete(operationId);
      this.activateRestoredQueue();
      this.admitModelSwitch(operationId);
      await this.dispatcher.dispatch(new ModelSwitchQueued({ entry: { ...entry, input, receipt, placement: changedMode ? undefined : entry.placement, revision: entry.revision + (changedMode ? 1 : 0) }, queueIndex: oldIndex < 0 ? this.queueOrder.length : oldIndex }));
      await this.wire.flush();
      this.immediateModelSwitchIds.add(operationId);
    });
    if (retained !== undefined) {
      if (action === 'keep_original') this.scheduleNext();
      return retained;
    }
    const accepted = this.pending.filter(item => item.execution?.afterModelSwitch === operationId && this.acceptedBoundaryPromptIds.has(item.id));
    if (accepted.length > 0 && this.switchFlight?.promise === undefined) {
      await this.scheduleSwitchBoundary(accepted);
      return this.getModelSwitch(operationId)!;
    }
    if (joinFlight) {
      if (this.switchFlight?.operationId === operationId && this.switchFlight.summarizing === true) return this.switchFlight.receipt;
      return this.runModelSwitch(operationId);
    }
    if (!this.scheduleLiveModelSwitch(operationId)) await this.startNext();
    if (this.switchFlight?.operationId === operationId) return this.runModelSwitch(operationId);
    return this.getModelSwitch(operationId)!;
  }

  private runModelSwitch(operationId: string, boundary?: import('#/agent/loop/loop').StepBoundary): Promise<ModelSwitchReceipt> {
    const run = () => this.runModelSwitchAdmitted(operationId, boundary);
    const admission = this.modelSwitchAdmissions.get(operationId);
    return admission === undefined ? this.workAdmission.run('model-switch-execute', run) : admission.run(run);
  }

  private async runModelSwitchAdmitted(operationId: string, boundary?: import('#/agent/loop/loop').StepBoundary): Promise<ModelSwitchReceipt> {
    if (this.switchFlight?.promise !== undefined) {
      return boundary === undefined && this.switchFlight.operationId === operationId && this.switchFlight.summarizing === true
        ? this.switchFlight.receipt
        : this.switchFlight.promise;
    }
    const entry = this.requireModelSwitch(operationId);
    const flight = this.switchFlight ?? { operationId, controller: new AbortController(), receipt: { ...entry.receipt, state: 'preparing' as const } };
    this.switchFlight = flight;
    this.immediateModelSwitchIds.delete(operationId);
    const summarizing = boundary === undefined ? deferred<ModelSwitchReceipt>() : undefined;
    const promise = (async () => {
      const originalBinding = entry.receipt.state === 'preparing' ? entry.originalBinding : { model: this.profile.getModel(), thinking: this.profile.data().thinkingLevel };
      const preparing: ModelSwitchReceipt = { ...entry.receipt, state: 'preparing', fromModel: originalBinding.model };
      await this.dispatcher.dispatch(new ModelSwitchQueued({ entry: { ...entry, receipt: preparing, originalBinding }, queueIndex: Math.max(0, this.queueOrder.indexOf(modelSwitchQueueId(operationId))) }));
      let receipt: ModelSwitchReceipt;
      try {
        const executor = this.profile.data().executorId ?? 'native';
        receipt = executor === 'native'
          ? await this.switchEngine.execute(entry.input, {
            signal: flight.controller.signal,
            boundary,
            onSummarizing: summarizing === undefined ? undefined : async (prepared) => {
              const current = this.states.get(modelSwitchQueueKey).get(operationId);
              if (current !== undefined && prepared.toModel !== current.receipt.toModel) {
                await this.dispatcher.dispatch(new ModelSwitchQueued({
                  entry: { ...current, receipt: prepared },
                  queueIndex: Math.max(0, this.queueOrder.indexOf(modelSwitchQueueId(operationId))),
                }));
              }
              await this.wire.flush();
              flight.receipt = prepared;
              flight.summarizing = true;
              summarizing.resolve(prepared);
            },
          })
          : { ...preparing, state: 'failed', error: { code: ErrorCodes.REQUEST_INVALID,
            message: `Model switching for executor "${executor}" requires a verified remote model/context adapter; the current executor has none.` } };
        if (this.closing === 'preserve-pending' && flight.controller.signal.aborted && receipt.state === 'cancelled') {
          receipt = { ...preparing, toModel: receipt.toModel, state: 'pending', error: undefined };
        }
      } catch (error) {
        if (!isError2(error) || error.code !== ErrorCodes.TURN_AGENT_BUSY) throw error;
        receipt = { ...preparing, state: 'pending' };
        this.waitingForLoop = true;
        void this.loop.settled().then(() => { this.waitingForLoop = false; this.scheduleNext(); });
      }
      flight.receipt = receipt;
      await this.dispatcher.dispatch(new ModelSwitchQueueStatus({ operationId, receipt }));
      await this.wire.flush();
      if (receipt.state !== 'preparing' && this.switchFlight === flight) this.switchFlight = undefined;
      return receipt;
    })().catch((error: unknown) => {
      flight.receipt = { ...flight.receipt, state: 'preparing', error: { code: isError2(error) ? error.code : ErrorCodes.STORAGE_IO_FAILED,
        message: error instanceof Error ? error.message : String(error) } };
      return flight.receipt;
    }).finally(() => {
      flight.summarizing = false;
      flight.promise = undefined;
      this.releaseFinishedModelSwitches();
      this.syncRecoveryHold();
      if (this.switchFlight === undefined) this.scheduleNext();
    });
    flight.promise = promise;
    return summarizing === undefined ? promise : Promise.race([promise, summarizing.promise]);
  }

  private isDependencyReady(execution: PromptExecutionBinding | undefined): boolean {
    return execution?.afterModelSwitch === undefined || this.getModelSwitch(execution.afterModelSwitch)?.state === 'completed';
  }

  private resolveExecutionBinding(execution: PromptExecutionBinding | undefined): PromptExecutionBinding | undefined {
    if (execution?.afterModelSwitch === undefined) return execution;
    const completed = this.getModelSwitch(execution.afterModelSwitch);
    if (completed?.state !== 'completed' || completed.binding === undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, 'The referenced model switch has not completed.');
    const completedBinding = completed.binding.modelBinding;
    const profile = this.profile.data();
    const alreadyBoundToSwitch =
      profile.modelAlias === completed.binding.model &&
      (completedBinding?.kind === 'alias'
        ? profile.modelBinding?.kind === 'alias' && profile.modelBinding.ref === completedBinding.ref
        : profile.modelBinding?.kind !== 'alias');
    const targetModel = alreadyBoundToSwitch
      ? undefined
      : completedBinding?.kind === 'alias'
        ? completedBinding.ref
        : completed.binding.model;
    const targetThinking =
      completedBinding?.kind === 'alias'
        ? completedBinding.effortSource === 'explicit'
          ? (completedBinding.requestedEffort ?? completed.binding.thinking)
          : undefined
        : completed.binding.thinking;
    return { ...execution, model: targetModel, thinking: targetThinking };
  }

  private providerType(): string | undefined {
    return this.profile.getModelProviderType();
  }

  private assertNativePromptExecutor(): void {
    const executorId = this.profile.data().executorId;
    if (executorId !== undefined && executorId !== 'native') {
      throw new Error2(
        ErrorCodes.REQUEST_INVALID,
        `Direct prompts and steering are unsupported for external executor "${executorId}"; use AgentSend to deliver a mailbox message instead`,
      );
    }
  }

  readonly [promptRetry] = {
    recordDelivery: async (promptId: string, fingerprint: string, delivery: Pick<PromptRetryReceipt, 'status' | 'deliveryState' | 'deliveryReason'>): Promise<void> => {
      const receipt = await this[promptRetry].lookup(promptId, fingerprint);
      if (receipt === undefined) throw new Error2(ErrorCodes.INTERNAL, 'Prompt receipt is missing.');
      if (receipt.deliveryState === delivery.deliveryState && receipt.deliveryReason === delivery.deliveryReason && receipt.status === delivery.status) return;
      await this.dispatcher.dispatchDurably(new PromptRetryCommitted({ promptId, fingerprint, receipt: {
        createdAt: receipt.createdAt, appendTiming: receipt.appendTiming, revision: receipt.revision, ...delivery,
      } }));
    },
    lookup: async (promptId: string, fingerprint: string): Promise<PromptRetryReceipt | undefined> => {
      const activeInject = this.injectFlights.get(promptId);
      if (activeInject !== undefined) {
        if (activeInject.fingerprint !== fingerprint) {
          throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, `prompt_id '${promptId}' is already in use`);
        }
        await activeInject.promise.catch(() => undefined);
      }
      const committed = this.states.get(promptRetryReceiptKey).get(promptId);
      if (committed === undefined) {
        if (this.states.get(promptAdmissionKey).has(promptId) && !this.states.get(promptIdentityKey).has(promptId)) {
          throw new Error2(
            ErrorCodes.PROMPT_ID_CONFLICT,
            `prompt_id '${promptId}' was accepted without a replayable receipt; inspect the child before resubmitting`,
          );
        }
        return undefined;
      }
      if (committed.fingerprint !== fingerprint) {
        throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, `prompt_id '${promptId}' is already in use`);
      }
      if (this.unlaunchedInjectedIds.has(promptId)) {
        return undefined;
      }
      if (this.unflushedPromptIds.has(promptId)) {
        await this.flushPendingWireIds();
      }
      return committed.receipt as PromptRetryReceipt;
    },
    commit: async (promptId: string, fingerprint: string, receipt: PromptRetryReceipt): Promise<void> => {
      const existing = this.states.get(promptRetryReceiptKey).get(promptId);
      if (existing !== undefined) {
        if (existing.fingerprint !== fingerprint || JSON.stringify(existing.receipt) !== JSON.stringify(receipt)) {
          throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, `prompt_id '${promptId}' is already in use`);
        }
        if (this.unflushedPromptIds.has(promptId)) {
          await this.flushPendingWireIds();
        }
        return;
      }
      if (
        !this.states.get(promptAdmissionKey).has(promptId) &&
        this.states.get(promptIdentityKey).get(promptId) === undefined
      ) {
        throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, `prompt_id '${promptId}' is not accepted`);
      }
      if (this.states.get(promptIdentityKey).get(promptId)?.terminal !== undefined) {
        if (this.unflushedPromptIds.has(promptId)) {
          await this.flushPendingWireIds();
        }
        return;
      }
      this.unflushedPromptIds.add(promptId);
      await this.dispatcher.dispatch(new PromptRetryCommitted({ promptId, fingerprint, receipt }));
      await this.flushPendingWireIds();
    },
    run: async <T>(promptId: string, fingerprint: string, operation: () => Promise<T>): Promise<T> => {
      const activeInject = this.injectFlights.get(promptId);
      if (activeInject !== undefined) {
        if (activeInject.fingerprint !== fingerprint) {
          throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, `prompt_id '${promptId}' is already in use`);
        }
        await activeInject.promise.catch(() => undefined);
      }
      const existing = this.retryFlights.get(promptId);
      if (existing !== undefined) {
        if (existing.fingerprint !== fingerprint) {
          throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, `prompt_id '${promptId}' is already in use`);
        }
        return existing.promise as Promise<T>;
      }
      const committed = this.states.get(promptRetryReceiptKey).get(promptId);
      if (committed !== undefined && committed.fingerprint !== fingerprint) {
        throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, `prompt_id '${promptId}' is already in use`);
      }
      if (committed === undefined && this.states.get(promptAdmissionKey).has(promptId) && !this.states.get(promptIdentityKey).has(promptId)) {
        throw new Error2(
          ErrorCodes.PROMPT_ID_CONFLICT,
          `prompt_id '${promptId}' was accepted without a replayable receipt; inspect the child before resubmitting`,
        );
      }
      const promise = Promise.resolve().then(operation);
      this.retryFlights.set(promptId, { fingerprint, promise });
      try {
        return await promise;
      } finally {
        if (this.retryFlights.get(promptId)?.promise === promise) this.retryFlights.delete(promptId);
      }
    },
  };

  [promptAdmission](promptId?: string, durableAcceptance = false, retryFingerprint?: string, options?: import('./prompt').PromptAdmissionOptions): PromptReservation {
    if (promptId !== undefined && promptId.length === 0) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'prompt_id must not be empty');
    }
    const accepted = this.states.get(promptAdmissionKey);
    let id = promptId ?? newMessageId();
    let reservation = this.promptIds.reserve(
      id,
      id,
      accepted.has(id) || this.injectFlights.has(id) ? { fingerprint: id, result: id } : undefined,
      false,
    );
    while (reservation.kind === 'conflict') {
      if (promptId !== undefined) {
        throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, `prompt_id '${id}' is already in use`);
      }
      id = newMessageId();
      reservation = this.promptIds.reserve(
        id,
        id,
        accepted.has(id) || this.injectFlights.has(id) ? { fingerprint: id, result: id } : undefined,
        false,
      );
    }
    if (reservation.kind !== 'reserved') {
      throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, `prompt_id '${id}' is already in use`);
    }
    let work: WorkAdmission;
    try { work = this.workAdmission.acquire('prompt-reservation'); }
    catch (error) { reservation.release(); throw error; }
    let submitted = false;
    return {
      id,
      submit: (message, execution, deferredDisabledTools, appendTiming, signal) => work.run(async () => {
        if (submitted) throw new Error2(ErrorCodes.REQUEST_INVALID, 'prompt reservation already submitted');
        this.instantiation.invokeFunction((accessor) => validatePromptRuntimeControls(accessor, execution));
        submitted = true;
        reservation.commit(id);
        if (signal?.aborted) throw submissionCancelled(id);
        if (retryFingerprint === undefined) {
          this.unflushedPromptIds.add(id);
          await this.dispatcher.dispatch(new PromptAccepted({ promptId: id }));
        }
        if (signal?.aborted) throw submissionCancelled(id);
        const handle = await this.enqueue({ id, message, execution, appendTiming, deferredDisabledTools, signal, retryFingerprint,
          waitForLaunch: options?.waitForLaunch, nativeSteer: options?.nativeSteer, retryContentRanges: options?.contentRanges,
          parentReceiptManaged: message.origin?.kind === 'user' ? false : options?.parentReceiptManaged });
        if (durableAcceptance && this.unflushedPromptIds.has(id)) {
          await this.timeSubphase(id, 'durable_wire_flush', () => this.flushPendingWireIds());
        }
        return handle;
      }),
      dispose: () => {
        reservation.release();
        work.dispose();
      },
    };
  }

  private readonly promptHandles = new Map<string, PromptHandle>();
  private readonly synchronousAdmissions = new WeakSet<PromptHandle>();
  private readonly unflushedPromptIds = new Set<string>();
  private readonly unlaunchedInjectedIds = new Set<string>();
  private readonly injectFlights = new Map<string, { readonly fingerprint: string; readonly promise: Promise<Turn | undefined> }>();

  private async flushPendingWireIds(): Promise<void> {
    const snapshot = [...this.unflushedPromptIds];
    await this.wire.flush();
    for (const id of snapshot) {
      this.unflushedPromptIds.delete(id);
    }
  }

  private async timeSubphase<T>(promptId: string, subphase: string, action: () => Promise<T>): Promise<T> {
    if (this.log.level !== 'debug') return action();
    const started = performance.now();
    try {
      return await action();
    } finally {
      this.log.debug('prompt admission subphase', {
        sessionId: this.sessionContext.sessionId,
        agentId: this.scopeContext.agentId,
        promptId,
        subphase,
        elapsedMs: Number((performance.now() - started).toFixed(3)),
      });
    }
  }

  private async awaitAdmission(handle: PromptHandle): Promise<PromptHandle> {
    if (this.synchronousAdmissions.has(handle)) {
      await this.timeSubphase(handle.id, 'await_launch', () => Promise.race([handle.launched, handle.completion]).then(() => undefined));
    }
    return handle;
  }
  private readonly originalPromptMessages = new Map<string, ContextMessage>();
  private readonly enqueueFlights = new Map<string, { fingerprint: string; promise: Promise<PromptHandle> }>();
  private readonly retryFlights = new Map<string, { fingerprint: string; promise: Promise<unknown> }>();

  lookup(promptId: string, input?: PromptInput): PromptLookup | undefined {
    const persisted = this.states.get(promptIdentityKey).get(promptId);
    const identity = persisted ?? this.enqueueFlights.get(promptId);
    if (input !== undefined && identity !== undefined && !matchesPromptIdentity(identity, input)) {
      throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, `prompt_id '${promptId}' already belongs to another request`);
    }
    if (persisted === undefined) return undefined;
    const turnId = this.active?.id === promptId ? this.active.turn.id : (this.steeredTurnIds.get(promptId) ?? persisted.turnId);
    return { promptId, phase: persisted.phase, turnId, terminal: persisted.terminal,
      steerAccepted: persisted.steerAccepted, steered: persisted.steered };
  }

  enqueueCron(input: { readonly origin: import('#/agent/contextMemory/types').CronJobOrigin; readonly prompt: string; readonly scriptOutput?: string; readonly canAdmit?: () => boolean }): Promise<PromptHandle> {
    return this.workAdmission.run('cron', () => this.enqueueCronAdmitted(input));
  }

  private async enqueueCronAdmitted(input: { readonly origin: import('#/agent/contextMemory/types').CronJobOrigin; readonly prompt: string; readonly scriptOutput?: string; readonly canAdmit?: () => boolean }): Promise<PromptHandle> {
    const handle = await this.historyMutation.runAdmission(undefined, async () => {
      if (input.canAdmit?.() === false) throw new Error2(ErrorCodes.REQUEST_INVALID, 'Cron trigger authorization changed before admission.');
      let origin = input.origin;
      const existing = origin.deliveryMode === 'idle'
        ? this.pending.find((item) => item.message.origin?.kind === 'cron_job' &&
          item.message.origin.jobId === origin.jobId && item.message.origin.deliveryMode === 'idle' &&
          !this.steeringPromptIds.has(item.id))
        : undefined;
      if (existing?.message.origin?.kind === 'cron_job') {
        origin = { ...origin, coalescedCount: existing.message.origin.coalescedCount + origin.coalescedCount,
          stale: existing.message.origin.stale || origin.stale };
      }
      const message: ContextMessage = { role: 'user', content: [{ type: 'text', text: renderCronFireXml(origin, input.prompt, input.scriptOutput) }], toolCalls: [], origin };
      if (existing === undefined) return this.enqueueNow({ message });
      existing.message = { ...message, id: existing.id };
      existing.revision++;
      await this.dispatcher.dispatch(new PromptReplaced({ promptId: existing.id, content: [...existing.message.content],
        message: existing.message, revision: existing.revision, replacedAt: new Date().toISOString() }));
      return existing.handle;
    });
    await this.wire.flush();
    if (input.origin.deliveryMode === 'steer' && handle.state === 'pending') {
      void this.steer([handle.id]).catch(() => {
        if (!this.pending.some((item) => item.id === handle.id)) return;
        this.immediatePromptIds.add(handle.id);
        this.scheduleNext();
      });
    }
    return this.awaitAdmission(handle);
  }

  enqueue(input: PromptInput): Promise<PromptHandle> {
    return this.workAdmission.run('prompt', () => this.enqueueAdmitted(input));
  }

  beginHistoryRewrite(): IDisposable {
    this.historyRewriteBarrierDepth += 1;
    let disposed = false;
    return toDisposable(() => {
      if (disposed) return;
      disposed = true;
      this.historyRewriteBarrierDepth = Math.max(0, this.historyRewriteBarrierDepth - 1);
      if (this.historyRewriteBarrierDepth === 0) {
        this.scheduleNext();
      }
    });
  }

  private async enqueueAdmitted(input: PromptInput): Promise<PromptHandle> {
    if (this.loop.status().persistenceFailure !== undefined) void this.loop.recoverPersistence();
    if (input.execution?.afterModelSwitch !== undefined && this.getModelSwitch(input.execution.afterModelSwitch) === undefined) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'Unknown model switch dependency.');
    }
    const id = input.id ?? input.message.id;
    if (id === undefined) return this.awaitAdmission(await this.historyMutation.runAdmission(input.historyMutationLease, () => this.enqueueNow(input)));
    if (id.startsWith(MODEL_SWITCH_QUEUE_PREFIX)) throw new Error2(ErrorCodes.REQUEST_INVALID, 'Reserved prompt ID prefix.');
    const fingerprint = promptFingerprint(input);
    const flight = this.enqueueFlights.get(id);
    if (flight !== undefined) {
      if (flight.fingerprint !== fingerprint) throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, `prompt_id '${id}' already belongs to another request`);
      return flight.promise;
    }
    const identity = this.states.get(promptIdentityKey).get(id);
    if (identity !== undefined) {
      if (!matchesPromptIdentity(identity, input)) throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, `prompt_id '${id}' already belongs to another request`);
      const handle = this.promptHandles.get(id);
      if (handle !== undefined) { await this.wire.flush(); return handle; }
      if (identity.terminal !== undefined) {
        await this.wire.flush();
        return { id, userMessageId: input.userMessageId ?? id, createdAt: new Date(0).toISOString(), state: identity.terminal.state,
          message: { ...input.message, id: input.userMessageId ?? id }, execution: input.execution, appendTiming: input.appendTiming ?? 'agent_idle', revision: 0,
          launched: Promise.resolve(undefined), completion: Promise.resolve({ promptId: id, state: identity.terminal.state, result: identity.terminal.result }) };
      }
      throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, `prompt_id '${id}' was already launched; its result is not confirmed. Inspect lookup before recovery.`);
    }
    const promise = this.historyMutation.runAdmission(input.historyMutationLease, () => this.enqueueNow(input)).then(handle => this.awaitAdmission(handle));
    this.enqueueFlights.set(id, { fingerprint, promise });
    try { return await promise; } finally { this.enqueueFlights.delete(id); }
  }

  private async prepareReferenceMessage(message: ContextMessage, messageId: string, signal?: AbortSignal): Promise<ContextMessage> {
    if (message.origin?.kind === 'user' && message.content.some(part => part.type === 'text' && findAgentRefs(part.text).length > 0)) {
      const ready = this.instantiation.invokeFunction(accessor => accessor.get(ISessionAgentProfileCatalog).ready);
      await (signal === undefined ? ready : abortable(ready, signal));
      if (signal?.aborted || this.closing !== undefined) throw submissionCancelled(messageId);
    }
    return this.instantiation.invokeFunction(accessor => prepareAgentReferences(message, messageId, accessor));
  }

  private async enqueueNow(input: PromptInput): Promise<PromptHandle> {
    const origin = input.message.origin;
    if (input.alreadyMaterialized !== true &&
        (origin?.kind === 'peer_thread' || origin?.kind === 'bridged_peer' || origin?.kind === 'room_message')) {
      const existing = this.findMailboxOriginHandle(origin.messageId);
      if (existing !== undefined) return existing;
    }
    const id = input.id ?? input.message.id ?? newMessageId();
    const signal = input.signal;
    if (signal?.aborted || this.closing !== undefined) throw submissionCancelled(id);
    const userMessageId = input.userMessageId ?? id;
    const changesCaller = input.execution?.profile !== undefined || input.execution?.execution !== undefined;
    const message = changesCaller ? { ...input.message, id: userMessageId }
      : await this.prepareReferenceMessage({ ...input.message, id: userMessageId }, userMessageId, signal);
    const launchedDeferred = deferred<Turn | undefined>();
    const completionDeferred = deferred<PromptCompletion>();
    const goalId = this.instantiation.invokeFunction((accessor) => capturePromptGoalId(accessor, input.execution));
    const appendTiming = input.appendTiming ?? 'agent_idle';
    const frontPriority = input.priority === 'front' || input.commitHistoryRewrite !== undefined;
    const record = {} as Record;
    Object.assign(record, {
      id,
      userMessageId,
      createdAt: new Date().toISOString(),
      state: 'pending',
      message,
      originalMessage: message,
      execution: input.execution,
      goalId,
      appendTiming,
      revision: 0,
      referencesPreparedRevision: changesCaller ? undefined : 0,
      deferredDisabledTools: input.deferredDisabledTools,
      alreadyMaterialized: input.alreadyMaterialized === true,
      parentReceiptManaged: input.parentReceiptManaged,
      priority: frontPriority ? 'front' : undefined,
      submissionSignal: signal,
      historyMutationLease: input.historyMutationLease,
      launchedDeferred,
      completionDeferred,
    });
    record.handle = this.createHandle(record);
    await this.timeSubphase(id, 'remember_original', () => this.rememberOriginalPromptMessage(id, message));
    if (signal?.aborted || this.closing !== undefined) {
      this.detachPendingForClose(record);
      throw submissionCancelled(id);
    }
    this.activateRestoredQueue();
    const queued = !this.canLaunchImmediately(record);
    const enqueued: PromptEnqueuedPayload = {
      schemaVersion: 1,
      promptId: record.id,
      userMessageId: record.userMessageId,
      createdAt: record.createdAt,
      message: record.message,
      execution: record.execution,
      goalId: record.goalId,
      deferredDisabledTools: record.deferredDisabledTools,
      alreadyMaterialized: record.alreadyMaterialized,
      appendTiming: record.appendTiming,
      revision: record.revision,
      queueIndex: frontPriority ? 0 : this.queueOrder.length,
      steerAccepted: input.nativeSteer === undefined ? undefined : true,
      retryFingerprint: input.retryFingerprint,
      retryStatus: queued || input.waitForLaunch === false ? 'queued' : 'running',
      retryContentRanges: input.retryContentRanges,
    };
    if (this.executionControl.isHeld()) await this.executionControl.retainAgent(this.scopeContext.agentId);
    this.unflushedPromptIds.add(id);
    if (input.commitHistoryRewrite === undefined) {
      await this.timeSubphase(id, 'enqueue_dispatch', () => this.dispatcher.dispatch(new PromptEnqueued(enqueued)));
    } else {
      try {
        await input.commitHistoryRewrite(enqueued);
        this.unflushedPromptIds.delete(id);
      }
      catch (error) {
        if (!this.states.get(promptIdentityKey).has(id)) throw error;
        onUnexpectedError(error);
      }
    }
    if (this.closing !== undefined) {
      if (this.closing === 'preserve-pending') this.detachPendingForClose(record);
      else this.cancelUnlaunched(record, true);
      await this.flushPendingWireIds();
      return record.handle;
    }
    if (signal?.aborted) {
      this.cancelUnlaunched(record, true);
      throw submissionCancelled(record.id);
    }
    this.attachRecordWorkAdmission(record, 'prompt');
    if (frontPriority) this.pending.unshift(record);
    else this.pending.push(record);
    this.bindSubmissionSignal(record, signal);
    this.publishSubmitted(record, queued ? 'queued' : 'running');
    if (queued) {
      this.publishQueued(record);
    }
    if (input.nativeSteer !== undefined) {
      await this.acceptSteer([record.id], input.nativeSteer.turnId, {
        preemptForeground: input.nativeSteer.preemptForeground,
      });
      return record.handle;
    }
    if (queued) {
      this.scheduleNext();
      return record.handle;
    }
    if (input.waitForLaunch !== false) this.synchronousAdmissions.add(record.handle);
    this.scheduleNext();
    return record.handle;
  }

  private bindSubmissionSignal(record: Record, signal: AbortSignal | undefined): void {
    if (signal === undefined || signal.aborted) return;
    const onAbort = (): void => {
      this.cancelLivePrompt(record.id, signalReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    record.releaseSubmissionSignal = () => {
      signal.removeEventListener('abort', onAbort);
      record.releaseSubmissionSignal = undefined;
    };
    void record.completionDeferred.promise.then(() => record.releaseSubmissionSignal?.());
  }

  private findMailboxOriginHandle(messageId: string): PromptHandle | undefined {
    const live = [this.active, ...this.pending]
      .filter((item): item is Record => item !== undefined)
      .find(
        (item) =>
          (item.message.origin?.kind === 'peer_thread' || item.message.origin?.kind === 'bridged_peer' || item.message.origin?.kind === 'room_message') &&
          item.message.origin.messageId === messageId,
      );
    if (live !== undefined) return live.handle;
    const persisted = this.context
      .get()
      .find(
        (message) =>
          (message.origin?.kind === 'peer_thread' || message.origin?.kind === 'bridged_peer' || message.origin?.kind === 'room_message') &&
          message.origin.messageId === messageId,
      );
    if (persisted === undefined) return undefined;
    const id = persisted.id ?? messageId;
    const completion: PromptCompletion = {
      promptId: id,
      result: undefined,
      state: 'completed',
    };
    return {
      id,
      userMessageId: id,
      createdAt: new Date(0).toISOString(),
      state: 'completed',
      message: persisted,
      appendTiming: 'agent_idle',
      revision: 0,
      launched: Promise.resolve(undefined),
      completion: Promise.resolve(completion),
    };
  }

  async submit(payload: PromptPayload): Promise<PromptLaunchResult | undefined> {
    const handle = await this.submitPrompt(payload);
    if (handle.state === 'pending') return undefined;
    const turn = await handle.launched;
    const turnId = turn?.id ?? this.lookup(handle.id)?.turnId;
    if (turnId === undefined && handle.state !== 'blocked') {
      throw promptLaunchFailure(handle);
    }
    return turnId === undefined ? undefined : { turn_id: turnId };
  }

  async submitAndWait(payload: PromptPayload, signal?: AbortSignal): Promise<PromptTerminalResult> {
    signal?.throwIfAborted();
    const handle = await this.submitPrompt(payload);
    const completion = await (signal === undefined ? handle.completion : abortable(handle.completion, signal));
    const turn = await handle.launched;
    const result = completion.result;
    return {
      promptId: completion.promptId,
      turnId: turn?.id ?? this.lookup(handle.id)?.turnId,
      state: completion.state,
      result: result?.type === 'failed'
        ? { ...result, error: toErrorPayload(result.error) }
        : result?.type === 'cancelled'
          ? { ...result, reason: toErrorPayload(result.reason) }
          : result,
    };
  }

  private submitPrompt(payload: PromptPayload): Promise<PromptHandle> {
    return this.workAdmission.run('prompt-submit', () => this.submitPromptAdmitted(payload));
  }

  private async submitPromptAdmitted(payload: PromptPayload): Promise<PromptHandle> {
    const message: ContextMessage = { role: 'user', content: [...payload.input], toolCalls: [], origin: { kind: 'user' } };
    const fingerprint = payload.promptId === undefined ? undefined : promptFingerprint({ message,
      execution: payload.execution, deferredDisabledTools: payload.disabledTools, appendTiming: payload.appendTiming });
    const submit = async (): Promise<PromptHandle> => {
      if (payload.promptId !== undefined && fingerprint !== undefined) {
        const receipt = await this[promptRetry].lookup(payload.promptId, fingerprint);
        if (receipt?.message !== undefined) return this.enqueue({ id: payload.promptId, message: receipt.message,
          execution: receipt.execution, deferredDisabledTools: receipt.deferredDisabledTools, appendTiming: receipt.appendTiming });
        if (this.states.get(promptIdentityKey).has(payload.promptId)) {
          return this.enqueue({ id: payload.promptId, message,
            execution: payload.execution, deferredDisabledTools: payload.disabledTools, appendTiming: payload.appendTiming });
        }
      }
      const reservation = this[promptAdmission](payload.promptId, fingerprint !== undefined, fingerprint);
      try {
        this.instantiation.invokeFunction((accessor) => validatePromptRuntimeControls(accessor, payload.execution));
        let deferredDisabledTools: readonly string[] | undefined;
        if (payload.disabledTools !== undefined) {
          if (payload.execution !== undefined && !this.profile.isRunnable()) {
            deferredDisabledTools = payload.disabledTools;
          } else {
            try {
              await this.toolPolicy.setSessionDisabledTools(payload.disabledTools);
            } catch (error) {
              throw new Error2(ErrorCodes.REQUEST_INVALID, error instanceof Error ? error.message : String(error));
            }
          }
        }
        await this.updatePromptMetadata(promptMetadataTextFromContentParts(payload.input));
        return await reservation.submit(message, payload.execution, deferredDisabledTools, payload.appendTiming);
      } finally {
        await reservation.dispose();
      }
    };
    return payload.promptId === undefined || fingerprint === undefined ? submit()
      : this[promptRetry].run(payload.promptId, fingerprint, submit);
  }

  submitSteer(payload: SteerPayload): Promise<PromptLaunchResult | undefined> {
    return this.workAdmission.run('steer', () => this.submitSteerAdmitted(payload));
  }

  private async submitSteerAdmitted(payload: SteerPayload): Promise<PromptLaunchResult | undefined> {
    this.telemetry.track2('input_steer', { parts: payload.input.length });
    await this.updatePromptMetadata(promptMetadataTextFromContentParts(payload.input));
    const queued = await this.enqueue({ message: {
      role: 'user',
      content: [...payload.input],
      toolCalls: [],
      origin: USER_PROMPT_ORIGIN,
    } });
    if (queued.state !== 'pending') {
      const turn = await queued.launched;
      return turn === undefined ? undefined : { turn_id: turn.id };
    }
    try {
      const [steered] = await this.steer([queued.id]);
      const turn = await steered?.launched;
      return turn === undefined ? undefined : { turn_id: turn.id };
    } catch (error) {
      if (isError2(error) && error.code === ErrorCodes.PROMPT_NOT_FOUND) return undefined;
      throw error;
    }
  }

  private async updatePromptMetadata(text: string | undefined): Promise<void> {
    if (this.scopeContext.agentId !== MAIN_AGENT_ID) return;
    await applyPromptMetadataUpdate(
      {
        metadata: this.metadata,
        eventService: this.eventService,
        sessionId: this.sessionContext.sessionId,
      },
      text,
    );
  }

  list(): PromptQueueSnapshot {
    return {
      active: this.active === undefined ? undefined : snapshot(this.active),
      pending: this.pending.map((item) => ({ ...snapshot(item), queueIndex: this.queueOrder.indexOf(item.id),
        deliveryState: this.lookup(item.id)?.steerAccepted ? 'accepted' : undefined })),
      modelSwitches: this.states.get(modelSwitchQueueKey).size === 0 ? undefined : this.listModelSwitches(),
      launching: this.launchingPrompt === undefined ? undefined : snapshot(this.launchingPrompt.record),
      hold: this.queueHold(),
    };
  }

  hasQueuedWork(): boolean {
    if (this.queueOrder.length > 0) return true;
    for (const { receipt } of this.states.get(modelSwitchQueueKey).values()) {
      if (receipt.state === 'pending' || receipt.state === 'preparing') return true;
    }
    return false;
  }

  hasActivePendingWork(): boolean {
    if (this.restoredDormant) return false;
    if (this.switchFlight !== undefined) return true;
    if (this.pending.some((item) => !this.isPromptQuarantined(item))) return true;
    for (const entry of this.states.get(modelSwitchQueueKey).values()) {
      if ((entry.receipt.state === 'pending' || entry.receipt.state === 'preparing') &&
          !this.isModelSwitchQuarantined(entry.input.operationId)) {
        return true;
      }
    }
    return false;
  }

  hasReadyPending(): boolean {
    if (this.restoredDormant) return false;
    return this.switchFlight !== undefined || this.nextReadyQueueId() !== undefined;
  }

  private canLaunchImmediately(record: Record): boolean {
    if (this.recoveryFlight !== undefined) return false;
    const frontPriority = record.priority === 'front';
    if (this.historyRewriteBarrierDepth > 0 && !frontPriority) return false;
    const pausedChildAllowed = this.executionControl.isPausing() &&
      this.scopeContext.parentAgentId !== undefined &&
      record.parentReceiptManaged === true;
    if (this.executionControl.isHeld() && !pausedChildAllowed) return false;
    if (this.active !== undefined || this.launching || this.switchFlight !== undefined || this.waitingForLoop || this.steering > 0) return false;
    if (this.loop.status().state !== 'idle') return false;
    if (this.fullCompaction.compacting !== null) return false;
    if (!this.isDependencyReady(record.execution) || !this.isTimingReady(record.appendTiming)) return false;
    if (frontPriority) return true;
    const cronPriority = record.message.origin?.kind === 'cron_job' &&
      (record.message.origin.deliveryMode === 'idle' || record.message.origin.deliveryMode === 'steer');
    if (!cronPriority && this.isEditHoldBlockingTail()) return false;
    const existingReady = this.nextReadyQueueId();
    if (existingReady === undefined) return true;
    if (!cronPriority) return false;
    const existingPrompt = this.pending.find((item) => item.id === existingReady);
    if (existingPrompt === undefined) {
      const switchId = existingReady.startsWith(MODEL_SWITCH_QUEUE_PREFIX) ? existingReady.slice(MODEL_SWITCH_QUEUE_PREFIX.length) : undefined;
      const entry = switchId === undefined ? undefined : this.states.get(modelSwitchQueueKey).get(switchId);
      return entry?.placement !== 'setting';
    }
    const existingCronPriority = existingPrompt.message.origin?.kind === 'cron_job' &&
      (existingPrompt.message.origin.deliveryMode === 'idle' || existingPrompt.message.origin.deliveryMode === 'steer');
    return !existingCronPriority && this.lookup(existingPrompt.id)?.steerAccepted !== true;
  }

  private orderedAcceptedPending(): Record[] {
    const accepted = this.pending.filter(item => this.lookup(item.id)?.steerAccepted);
    if (accepted.length <= 1 || this.immediatePromptIds.size === 0) return accepted;
    const byId = new Map(accepted.map(item => [item.id, item]));
    const ordered: Record[] = [];
    for (const id of this.immediatePromptIds) {
      const item = byId.get(id);
      if (item === undefined) continue;
      ordered.push(item);
      byId.delete(id);
    }
    for (const item of byId.values()) ordered.push(item);
    return ordered;
  }

  private nextReadyQueueId(): string | undefined {
    const frontPrompt = this.pending.find((item) => item.priority === 'front' && this.isReadyPending(item, this.pending.indexOf(item)));
    if (frontPrompt !== undefined) return frontPrompt.id;
    if (this.historyRewriteBarrierDepth > 0) return undefined;
    const setting = [...this.states.get(modelSwitchQueueKey).values()].find(entry =>
      entry.placement === 'setting' && (entry.receipt.state === 'pending' || entry.receipt.state === 'preparing') &&
      (!this.isModelSwitchQuarantined(entry.input.operationId) || this.immediateModelSwitchIds.has(entry.input.operationId)));
    if (setting !== undefined) return modelSwitchQueueId(setting.input.operationId);
    const accepted = this.orderedAcceptedPending();
    if (
      accepted.some(item => this.steeringPromptIds.has(item.id)) ||
      this.pending.some(item => this.immediatePromptIds.has(item.id) && this.steeringPromptIds.has(item.id))
    ) {
      return undefined;
    }
    const readyAccepted = accepted.find(item => this.isReadyPending(item, this.pending.indexOf(item)));
    if (readyAccepted !== undefined) return readyAccepted.id;
    const priority = this.queueOrder.find((id) => {
      const prompt = this.pending.find((item) => item.id === id);
      return prompt?.message.origin?.kind === 'cron_job' &&
        (prompt.message.origin.deliveryMode === 'idle' || prompt.message.origin.deliveryMode === 'steer') &&
        this.isReadyPending(prompt, this.pending.indexOf(prompt));
    });
    return priority ?? this.queueOrder.find((id) => {
      const prompt = this.pending.find((item) => item.id === id);
      if (prompt !== undefined) return this.isReadyPending(prompt, this.pending.indexOf(prompt));
      if (!this.isQueuedModelSwitch(id)) return false;
      const opId = id.slice(MODEL_SWITCH_QUEUE_PREFIX.length);
      return this.immediateModelSwitchIds.has(opId) || (!this.isModelSwitchQuarantined(opId) && !this.isQueueSlotEditHeld(id));
    });
  }

  private isReadyPending(item: Record, index: number): boolean {
    if (this.steeringPromptIds.has(item.id) || this.isPromptQuarantined(item) || !this.isDependencyReady(item.execution)) return false;
    if (item.priority === 'front') return this.isTimingReady(item.appendTiming);
    if (this.immediatePromptIds.has(item.id) || this.lookup(item.id)?.steerAccepted) return true;
    const cronPriority = item.message.origin?.kind === 'cron_job' &&
      (item.message.origin.deliveryMode === 'idle' || item.message.origin.deliveryMode === 'steer');
    return (cronPriority || !this.isEditHeld(index)) && this.isTimingReady(item.appendTiming);
  }

  private isEditHoldTargetEligibleNow(heldId: string): boolean {
    const prompt = this.pending.find((item) => item.id === heldId);
    if (prompt !== undefined) {
      if (this.steeringPromptIds.has(prompt.id) || this.isPromptQuarantined(prompt) || !this.isDependencyReady(prompt.execution)) {
        return false;
      }
      if (this.immediatePromptIds.has(prompt.id) || this.lookup(prompt.id)?.steerAccepted) return true;
      return this.isTimingReady(prompt.appendTiming);
    }
    if (this.isQueuedModelSwitch(heldId)) {
      const opId = heldId.slice(MODEL_SWITCH_QUEUE_PREFIX.length);
      return !this.isModelSwitchQuarantined(opId);
    }
    return false;
  }

  private isEditHoldBlockingTail(): boolean {
    for (const hold of this.editHolds.values()) {
      if (this.queueOrder.indexOf(hold.promptId) >= 0 && this.isEditHoldTargetEligibleNow(hold.promptId)) {
        return true;
      }
    }
    return false;
  }

  private isQueueSlotEditHeld(id: string): boolean {
    if (this.editHolds.size === 0) return false;
    const itemIndex = this.queueOrder.indexOf(id);
    for (const hold of this.editHolds.values()) {
      if (hold.promptId === id) return true;
      const heldIndex = this.queueOrder.indexOf(hold.promptId);
      if (heldIndex < 0 || itemIndex < heldIndex) continue;
      if (this.isEditHoldTargetEligibleNow(hold.promptId)) return true;
    }
    return false;
  }

  private isEditHeld(index: number): boolean {
    const item = this.pending[index];
    return item !== undefined && this.isQueueSlotEditHeld(item.id);
  }

  setEditHold(promptId: string, held: boolean, ownerId?: string): void {
    if (!this.pending.some((item) => item.id === promptId) && this.states.get(modelSwitchQueueKey).has(promptId)) promptId = modelSwitchQueueId(promptId);
    const ownerKey = ownerId === undefined ? '' : `owner:${ownerId}`;
    if (!held) {
      const existing = this.editHolds.get(ownerKey);
      if (existing?.promptId !== promptId) return;
      clearTimeout(existing.timer);
      this.editHolds.delete(ownerKey);
      this.activateRestoredQueue();
      this.scheduleNext();
      return;
    }
    if ((!this.pending.some((candidate) => candidate.id === promptId) && !this.queueOrder.includes(promptId)) ||
        this.steeringPromptIds.has(promptId) || modelSwitchQueueId(this.switchFlight?.operationId ?? '') === promptId) {
      throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, `queue item ${promptId} is not holdable`);
    }
    const previous = this.editHolds.get(ownerKey);
    if (previous !== undefined) clearTimeout(previous.timer);
    const timer = setTimeout(() => {
      const active = this.editHolds.get(ownerKey);
      if (active?.timer !== timer) return;
      this.editHolds.delete(ownerKey);
      this.scheduleNext();
    }, PROMPT_EDIT_HOLD_TTL_MS);
    (timer as { unref?: () => void }).unref?.();
    this.editHolds.set(ownerKey, { promptId, timer });
  }

  private releaseEditHold(): void {
    if (this.editHolds.size === 0) return;
    for (const hold of this.editHolds.values()) clearTimeout(hold.timer);
    this.editHolds.clear();
  }

  private syncEditHold(): void {
    if (this.editHolds.size === 0) return;
    for (const [ownerKey, hold] of this.editHolds) {
      const id = hold.promptId;
      if (!this.pending.some((candidate) => candidate.id === id) && !(id.startsWith(MODEL_SWITCH_QUEUE_PREFIX) && this.queueOrder.includes(id))) {
        clearTimeout(hold.timer);
        this.editHolds.delete(ownerKey);
      }
    }
  }

  resumeRecoveredQueue(): void {
    if (this.recoveryFlight !== undefined) {
      void this.recoveryFlight.then(() => this.resumeRecoveredQueue(), onUnexpectedError);
      return;
    }
    if (!this.restoredDormant) {
      this.scheduleNext();
      return;
    }
    const admission = this.workAdmission.acquire('recovered-queue');
    try {
      admission.run(() => {
        this.activateRestoredQueue();
        this.scheduleNext();
      });
    } finally { admission.dispose(); }
  }

  releaseInterruptedCohort(): void {
    if (this.recoveryFlight !== undefined) {
      void this.recoveryFlight.then(() => this.releaseInterruptedCohort(), onUnexpectedError);
      return;
    }
    this.activateRestoredQueue();
    if (this.interruptedCohortPromptIds.size === 0 && this.interruptedCohortSwitchIds.size === 0) {
      this.scheduleNext();
      return;
    }
    const admission = this.workAdmission.acquire('recovered-queue');
    try {
      admission.run(() => {
        for (const record of this.pending) {
          if (!this.interruptedCohortPromptIds.delete(record.id)) continue;
          if (record.deliveryReason === 'interrupted_turn') {
            this.setPromptDeliveryReason(record, undefined);
          }
          this.attachRecordWorkAdmission(record, 'restored-prompt');
        }
        this.interruptedCohortPromptIds.clear();
        for (const operationId of this.interruptedCohortSwitchIds) {
          const state = this.getModelSwitch(operationId)?.state;
          if (state === 'pending' || state === 'preparing') this.admitModelSwitch(operationId);
        }
        this.interruptedCohortSwitchIds.clear();
        this.scheduleNext();
      });
    } finally { admission.dispose(); }
  }

  private isQueuedModelSwitch(id: string): boolean {
    if (!id.startsWith(MODEL_SWITCH_QUEUE_PREFIX)) return false;
    const entry = this.states.get(modelSwitchQueueKey).get(id.slice(MODEL_SWITCH_QUEUE_PREFIX.length));
    return entry?.receipt.state === 'pending' || entry?.receipt.state === 'preparing';
  }

  private queueHold(): PromptQueueHold | undefined {
    return undefined;
  }

  private isTimingReady(timing: DeferredAppendTiming): boolean {
    if (timing === 'agent_idle') return true;
    if (this.tasks.hasTimingBlocker !== undefined) {
      return !this.tasks.hasTimingBlocker(timing);
    }
    const active = this.tasks.list(true);
    if (active.some((task) => task.kind === 'agent')) return false;
    if (timing === 'subagents_done') return true;
    return !active.some(isBlockingFiniteTask);
  }

  private createHandle(record: Record): PromptHandle {
    const handle: PromptHandle = {
      get id() { return record.id; },
      get userMessageId() { return record.userMessageId; },
      get createdAt() { return record.createdAt; },
      get state() { return record.state; },
      get deliveryReason() { return record.deliveryReason; },
      get message() { return record.message; },
      get execution() { return record.execution; },
      get appendTiming() { return record.appendTiming; },
      get revision() { return record.revision; },
      get error() { return record.error; },
      launched: record.launchedDeferred.promise,
      completion: record.completionDeferred.promise,
    };
    this.promptHandles.set(record.id, handle);
    void record.completionDeferred.promise.then((completion) => {
      void record.launchedDeferred.promise.then((turn) => {
        if (record.detachedForClose) return;
        this.commitOutcome(record, completion, turn);
      });
    });
    return handle;
  }

  private buildPromptTerminalResult(record: Record, completion: PromptCompletion, turn: Turn | undefined): PromptTerminalResult {
    const result = completion.result;
    return {
      promptId: record.id,
      turnId: turn?.id,
      state: completion.state,
      result: result?.type === 'failed'
        ? { ...result, error: toErrorPayload(result.error) }
        : result?.type === 'cancelled'
          ? { ...result, reason: toErrorPayload(result.reason) }
          : result,
    };
  }

  private commitOutcome(record: Record, completion: PromptCompletion, turn: Turn | undefined): void {
    if (record.outcomeCommitted) return;
    record.outcomeCommitted = true;
    const terminal = this.buildPromptTerminalResult(record, completion, turn);
    void withoutRestoreAttempt(() => this.timePhase(record.id, 'prompt_outcome_commit', () => this.dispatcher.dispatch(new PromptOutcomeCommitted({ terminal }))).catch(onUnexpectedError));
  }

  private timePhase<T>(promptId: string, phase: string, action: () => Promise<T>): Promise<T> {
    return timeRestorePhase(this.log, { sessionId: this.sessionContext.sessionId, agentId: this.scopeContext.agentId, promptId }, phase, action);
  }

  private restorePendingQueue(): Promise<void> {
    if (this.closing !== undefined) return Promise.resolve();
    this.recoveryFlight ??= this.restorePendingEntries().finally(() => {
      this.recoveryFlight = undefined;
      this.syncRecoveryHold();
    });
    return this.recoveryFlight;
  }

  private async restorePendingEntries(): Promise<void> {
    const persisted = this.states.get(promptQueueKey);
    const identities = this.states.get(promptIdentityKey);
    const interruptedTurn = this.states.has(turnKey) && hasUnfinishedTurn(this.states.get(turnKey));
    const liveIds = new Set(this.pending.map((item) => item.id));
    if (this.active !== undefined) liveIds.add(this.active.id);
    if (this.launchingPrompt !== undefined) liveIds.add(this.launchingPrompt.record.id);
    let hasNonQuarantined = false;
    for (const promptId of persisted.order) {
      if (liveIds.has(promptId)) continue;
      const entry = persisted.entries.get(promptId) as PersistedPromptQueueEntry | undefined;
      const identity = identities.get(promptId);
      if (entry === undefined || entry.promptId !== promptId || identity?.promptId !== promptId ||
          identity.phase !== 'pending' || identity.currentRequest === undefined) continue;
      const launchedDeferred = deferred<Turn | undefined>();
      const completionDeferred = deferred<PromptCompletion>();
      const deliveryReason: PromptSnapshot['deliveryReason'] = entry.externalDeliveryReason === 'external_retry'
        ? 'external_retry'
        : interruptedTurn
          ? 'interrupted_turn'
          : entry.externalDeliveryReason;
      const record = {
        id: entry.promptId,
        userMessageId: entry.userMessageId,
        createdAt: entry.createdAt,
        state: 'pending' as const,
        message: { ...entry.message, id: entry.userMessageId },
        originalMessage: { ...(entry.originalMessage ?? entry.message), id: entry.userMessageId },
        execution: entry.execution,
        goalId: entry.goalId,
        deferredDisabledTools: entry.deferredDisabledTools,
        alreadyMaterialized: entry.alreadyMaterialized,
        appendTiming: entry.appendTiming,
        revision: entry.revision,
        deliveryReason,
        launchedDeferred,
        completionDeferred,
      } as Record;
      await this.rememberOriginalPromptMessage(record.id, record.originalMessage);
      if (this.closing !== undefined) {
        if (this.closing === 'preserve-pending') this.detachPendingForClose(record);
        else this.cancelUnlaunched(record, true);
        continue;
      }
      const current = this.states.get(promptIdentityKey).get(record.id);
      if (current?.phase !== 'pending' || current.currentRequest !== identity.currentRequest) continue;
      record.handle = this.createHandle(record);
      this.pending.push(record);
      this.recoveryPendingIds.add(record.id);
      if (deliveryReason === 'interrupted_turn') {
        this.interruptedCohortPromptIds.add(record.id);
      } else if (deliveryReason !== 'external_retry') {
        hasNonQuarantined = true;
      }
      if (entry.externalDeliveryReason !== undefined || deliveryReason === 'external_retry') {
        this.queuedExternalSteerIds.add(record.id);
      }
      liveIds.add(record.id);
    }
    const queueIndex = new Map(persisted.order.map((id, index) => [id, index]));
    this.pending.sort((left, right) =>
      (queueIndex.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (queueIndex.get(right.id) ?? Number.MAX_SAFE_INTEGER));
    for (const entry of this.states.get(modelSwitchQueueKey).values()) {
      if (entry.receipt.state !== 'pending' && entry.receipt.state !== 'preparing') continue;
      if (interruptedTurn) {
        this.interruptedCohortSwitchIds.add(entry.input.operationId);
      } else {
        hasNonQuarantined = true;
      }
    }
    this.restoredDormant = hasNonQuarantined;
  }

  private async rememberOriginalPromptMessage(
    promptId: string,
    message: ContextMessage,
  ): Promise<void> {
    if (!message.content.some((part) => part.type === 'image_url')) return;
    const content: ContentPart[] = [];
    let changed = false;
    for (const part of message.content) {
      const canonical = await this.canonicalStableImage(part);
      content.push(canonical ?? part);
      changed ||= canonical !== undefined;
    }
    if (changed) this.originalPromptMessages.set(promptId, { ...message, content });
  }

  private canonicalStableImage(part: ContentPart): Promise<ContentPart | undefined> {
    return resolveOriginalImagePart(part, this.scopeContext.agentId,
      (hash) => this.blobs.get(this.scopeContext.scope('blobs'), hash));
  }

  private repairKnownTruncatedImages(
    promptId: string,
    content: readonly ContentPart[],
  ): ContentPart[] {
    const original = this.originalPromptMessages.get(promptId);
    if (original === undefined) {
      for (const part of content) {
        if (part.type === 'image_url' && isDataUrl(part.imageUrl.url) && parseCompleteImageDataUrl(part.imageUrl.url) === null) {
          throw new Error2(ErrorCodes.REQUEST_INVALID, INVALID_IMAGE_DATA_URL_MESSAGE);
        }
      }
      return [...content];
    }
    const originalImages = original.content.filter(
      (part): part is Extract<ContentPart, { type: 'image_url' }> => part.type === 'image_url',
    );
    return content.map((part) => {
      if (part.type !== 'image_url' || !isDataUrl(part.imageUrl.url)) return part;
      const matches = originalImages.filter((source) =>
        matchesKnownTruncatedImageDataUrl(part.imageUrl.url, source.imageUrl.url),
      );
      if (matches.length === 1) {
        return {
          type: 'image_url',
          imageUrl: { ...part.imageUrl, url: matches[0]!.imageUrl.url },
        };
      }
      if (matches.length > 1 || parseCompleteImageDataUrl(part.imageUrl.url) === null) {
        throw new Error2(ErrorCodes.REQUEST_INVALID, INVALID_IMAGE_DATA_URL_MESSAGE);
      }
      return part;
    });
  }

  replace(
    promptId: string,
    content: readonly ContentPart[],
    replaceAttachments = false,
    expectedRevision?: number,
  ): PromptHandle {
    const item = this.pending.find((candidate) => candidate.id === promptId);
    if (item === undefined || item.alreadyMaterialized || this.steeringPromptIds.has(promptId)) {
      throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, `prompt ${promptId} is not replaceable`);
    }
    if (expectedRevision !== undefined && expectedRevision !== item.revision) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, `prompt ${promptId} revision changed`, {
        details: { expected_revision: expectedRevision, current_revision: item.revision },
      });
    }
    const nextContent = this.repairKnownTruncatedImages(
      item.id,
      replacePromptContent(item.message, content, replaceAttachments),
    );
    const origin = item.message.origin;
    const nextOrigin = origin?.kind === 'user' && (origin.originalInput !== undefined || origin.skillActivations?.length)
      ? { ...origin, originalInput: nextContent.slice(bundledSkillBlockCount(item.message)) } : origin;
    const nextMessage = { ...item.message, id: item.userMessageId, content: nextContent, origin: nextOrigin };
    item.message = item.execution?.profile !== undefined || item.execution?.execution !== undefined ? nextMessage
      : this.instantiation.invokeFunction(accessor => prepareAgentReferences(nextMessage, item.userMessageId, accessor));
    item.revision += 1;
    this.latestExternalSteerAttemptByPrompt.delete(item.id);
    const execution = this.syncGoalCreationObjective(item, content);
    void this.dispatcher.dispatch(
      new PromptReplaced({
        promptId: item.id,
        content: stripBundledSkillBlocks(item.message),
        message: item.message,
        execution,
        revision: item.revision,
        replacedAt: new Date().toISOString(),
      }),
    );
    this.activateRestoredQueue();
    this.scheduleNext();
    return item.handle;
  }

  private syncGoalCreationObjective(
    item: Record,
    content: readonly ContentPart[],
  ): PromptExecutionBinding | undefined {
    if (item.execution?.goalObjective === undefined || item.goalId !== null) return undefined;
    const objective = promptMetadataTextFromContentParts(content);
    if (objective === undefined) return undefined;
    const execution = { ...item.execution, goalObjective: objective };
    item.execution = execution;
    return execution;
  }

  changeTiming(
    promptId: string,
    appendTiming: DeferredAppendTiming,
    expectedRevision?: number,
  ): PromptHandle {
    const item = this.pending.find((candidate) => candidate.id === promptId);
    if (item === undefined || this.steeringPromptIds.has(promptId)) {
      throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, `prompt ${promptId} timing is not changeable`);
    }
    if (expectedRevision !== undefined && expectedRevision !== item.revision) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, `prompt ${promptId} revision changed`);
    }
    if (item.appendTiming === appendTiming) return item.handle;
    item.appendTiming = appendTiming;
    item.revision += 1;
    void this.dispatcher.dispatch(new PromptTimingChanged({
      promptId,
      appendTiming,
      revision: item.revision,
      changedAt: new Date().toISOString(),
    }));
    this.activateRestoredQueue();
    this.scheduleNext();
    return item.handle;
  }

  move(promptId: string, targetIndex: number): void {
    const id = this.pending.some((item) => item.id === promptId) ? promptId : modelSwitchQueueId(promptId);
    const order = [...this.queueOrder].filter((candidate) => candidate.startsWith(MODEL_SWITCH_QUEUE_PREFIX) || this.pending.some((item) => item.id === candidate));
    const sourceIndex = order.indexOf(id);
    if (sourceIndex < 0 || this.steeringPromptIds.has(promptId) || this.switchFlight?.operationId === promptId) {
      throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, `queue item ${promptId} is not movable`);
    }
    if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= order.length) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'target_index is outside the queued item range');
    }
    if (sourceIndex === targetIndex) return;
    order.splice(sourceIndex, 1);
    order.splice(targetIndex, 0, id);
    this.pending.sort((left, right) => order.indexOf(left.id) - order.indexOf(right.id));
    void this.dispatcher.dispatch(new PromptMoved({ promptId: id, targetIndex, queuedPromptIds: order, movedAt: new Date().toISOString() }));
    this.activateRestoredQueue();
    this.scheduleNext();
  }

  private promoteSendNow(items: readonly Record[], promoted: ReadonlySet<string>): void {
    const order = [...this.queueOrder].filter((candidate) => candidate.startsWith(MODEL_SWITCH_QUEUE_PREFIX) || this.pending.some((item) => item.id === candidate));
    const moving = items.map(item => item.id).filter(id => order.includes(id));
    if (moving.length === 0) return;
    const rest = order.filter(id => !moving.includes(id));
    let lead = 0;
    while (lead < rest.length && promoted.has(rest[lead]!)) lead++;
    const next = [...rest.slice(0, lead), ...moving, ...rest.slice(lead)];
    if (next.every((id, index) => id === order[index])) return;
    this.pending.sort((left, right) => next.indexOf(left.id) - next.indexOf(right.id));
    void this.dispatcher.dispatch(new PromptMoved({ promptId: moving[0]!, targetIndex: lead, queuedPromptIds: next, movedAt: new Date().toISOString() }));
  }

  private scheduleSwitchBoundary(selected: readonly Record[]): Promise<void> {
    const fresh = selected.filter(item => !this.boundaryPromptIds.has(item.id));
    if (fresh.length === 0) return Promise.resolve();
    for (const item of fresh) this.boundaryPromptIds.add(item.id);
    const operationId = fresh[0]?.execution?.afterModelSwitch;
    const live = operationId === undefined ? undefined : this.liveSwitchBoundaries.get(operationId);
    if (live !== undefined) {
      live.prompts.push(...fresh);
      const activeTurnId = this.active?.turn.id ?? this.loop.status().activeTurnId;
      if (activeTurnId !== undefined) {
        const release = this.loop.preemptForegroundForInput?.(activeTurnId);
        if (release !== undefined) {
          queueMicrotask(release);
        }
      }
      return live.promise;
    }
    return this.loop.atStepBoundary(boundary => this.runSwitchBoundary(fresh, boundary)).catch(error => {
      for (const item of fresh) this.boundaryPromptIds.delete(item.id);
      onUnexpectedError(error);
    });
  }

  private async runSwitchBoundary(fresh: readonly Record[], boundary: import('#/agent/loop/loop').StepBoundary | undefined): Promise<void> {
    try {
      for (const item of fresh) {
        if (!this.pending.includes(item)) continue;
        const operationId = item.execution?.afterModelSwitch;
        const index = operationId === undefined ? -1 : this.queueOrder.indexOf(modelSwitchQueueId(operationId));
        const operations = operationId === undefined ? [] : index < 0 ? [operationId] : this.queueOrder.slice(0, index + 1)
          .filter(id => id.startsWith(MODEL_SWITCH_QUEUE_PREFIX)).map(id => id.slice(MODEL_SWITCH_QUEUE_PREFIX.length));
        for (const id of operations) {
          const receipt = this.getModelSwitch(id);
          if (receipt?.state === 'cancelled') return;
          if (receipt?.state !== 'completed' && (await this.runModelSwitch(id, boundary)).state !== 'completed') return;
        }
        if (!this.isDependencyReady(item.execution)) return;
        const execution = this.resolveExecutionBinding(item.execution);
        if (execution !== undefined && this.hasExecutionBindingChange({ ...execution, afterModelSwitch: undefined, model: undefined, thinking: undefined, modelSwitchMode: undefined })) {
          this.immediatePromptIds.add(item.id);
          this.scheduleNext();
          continue;
        }
        if (this.hasExecutionBindingChange(execution, item.id)) {
          const lease = this.loop.tryAcquireQuiescence({ pendingSteps: 'preserve', boundary });
          if (lease === undefined) return;
          const shared = new RefCountedDisposable(lease);
          try {
            const changed = this.instantiation.invokeFunction(accessor => readPromptRuntimeControlChanges(accessor, execution));
            if (await changed()) return;
            const { message: rerouted } = this.extractCompressionCaptions(mergeSteerMessages([item]));
            await this.materializeDaemonRefs(rerouted);
            if (!this.pending.includes(item)) continue;
            let bindingCommitted = false;
            const assertCurrent = () => {
              if (bindingCommitted) return;
              if (!this.pending.includes(item)) throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, `prompt ${item.id} was cancelled before binding commit`);
              bindingCommitted = true;
            };
            try { await this.applyPromptExecutionBinding(item, execution, shared, assertCurrent); }
            catch (error) {
              if (!bindingCommitted && !this.pending.includes(item)) continue;
              if (item.execution?.modelSwitchMode === undefined) throw error;
              this.pending.splice(this.pending.indexOf(item), 1);
              item.state = 'failed'; item.error = toErrorPayload(error);
              item.launchedDeferred.resolve(undefined);
              item.completionDeferred.resolve({ promptId: item.id, result: { type: 'failed', steps: 0, error }, state: 'failed' });
              this.publishCompleted(item, 'failed');
              continue;
            }
            this.instantiation.invokeFunction(accessor => accessor.get(IAgentLLMRequesterService)).invalidatePromptSnapshots();
          } finally { await shared.release(); }
        }
        const pending = fresh.filter(candidate => this.pending.includes(candidate) &&
          candidate.execution?.afterModelSwitch === operationId && !this.hasExecutionBindingChange(candidate.execution, candidate.id));
        for (const candidate of pending) this.boundarySteeringIds.add(candidate.id);
        try { if (pending.length > 0) await this.steer(pending.map(candidate => candidate.id)); }
        finally { for (const candidate of pending) this.boundarySteeringIds.delete(candidate.id); }
        const remaining = fresh.filter(candidate => this.pending.includes(candidate) && !pending.includes(candidate));
        queueMicrotask(() => { this.scheduleSwitchBoundary(remaining).catch(onUnexpectedError); });
        return;
      }
    } finally { for (const item of fresh) this.boundaryPromptIds.delete(item.id); }
  }

  private readonly steerAcceptances = new Map<string, Promise<void>>();
  private readonly externalSteerBatches = new Map<number | undefined, { readonly ids: Set<string>; readonly done: Promise<void> }>();
  private externalSteerTail = Promise.resolve();
  private readonly pendingExternalSteerAttempts = new Map<string, {
    readonly attemptId: string;
    readonly activePromptId: string;
    readonly activeTurn: Turn;
    readonly members: readonly { readonly promptId: string; readonly revision: number }[];
    foregroundSettled: boolean;
    earlyDecision?: 'delivered' | 'not_delivered';
    settled: boolean;
  }>();
  private readonly latestExternalSteerAttemptByPrompt = new Map<string, string>();
  private readonly recentTurnOutcomes = new Map<number, {
    readonly activePromptId: string;
    readonly state: 'completed' | 'failed' | 'cancelled';
    readonly result: TurnResult;
  }>();
  private externalSteerSettlementTail = Promise.resolve();

  async acceptSteer(
    promptIds: readonly string[],
    targetTurnId?: number,
    options?: import('./prompt').AcceptSteerOptions,
  ): Promise<readonly PromptHandle[]> {
    const ids = new Set(promptIds);
    const selected = this.pending.filter(item => ids.has(item.id));
    if (ids.size === 0) throw new Error2(ErrorCodes.REQUEST_INVALID, 'prompt_ids must not be empty');
    if (ids.size !== promptIds.length || selected.length !== ids.size) throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'one or more prompts are not pending');
    const retryQuarantined = options?.retryQuarantined === true;
    const accelerate = options?.accelerate === true;
    const eligible = selected.filter(item => {
      if (item.deliveryReason === 'external_retry') return retryQuarantined;
      if (this.isPromptQuarantined(item)) return !accelerate;
      return true;
    });
    if ((this.profile.data().executorId ?? 'native') !== 'native') {
      const fresh = eligible.filter(item => !this.steerAcceptances.has(item.id));
      if (fresh.length > 0) {
        if (fresh.some(item => item.execution?.afterModelSwitch !== undefined || this.hasExecutionBindingChange(item.execution, item.id))) {
          throw new Error2(ErrorCodes.REQUEST_INVALID, 'Prompts with a model-switch dependency or different execution binding must run as their own turn');
        }
        this.activateRestoredQueue();
        for (const item of fresh) {
          this.interruptedCohortPromptIds.delete(item.id);
          this.attachRecordWorkAdmission(item, 'restored-prompt');
        }
        const effectiveTargetTurnId = options?.expectedTurnId ?? targetTurnId;
        const turnId = this.active?.turn.id;
        const targetMatches = effectiveTargetTurnId === undefined || turnId === effectiveTargetTurnId;
        const batchKey = targetMatches ? turnId : undefined;
        let batch = this.externalSteerBatches.get(batchKey);
        if (batch === undefined) {
          const ids = new Set<string>();
          const done = this.externalSteerTail.then(async () => {
            const execution = this.instantiation.invokeFunction(accessor => accessor.get(IAgentExecutionService));
            let ready = false;
            try {
              ready = targetMatches && turnId !== undefined && this.active?.turn.id === turnId &&
                (await execution.waitForSteerBoundary?.(turnId) ?? true);
            } finally {
              this.externalSteerBatches.delete(batchKey);
            }
            const pending = [...ids].filter(id => this.pending.some(item => item.id === id));
            if (pending.length > 0 && this.closing === undefined) {
              await this.steerExternal(pending, true, ready && this.active?.turn.id === turnId, effectiveTargetTurnId);
            }
          }).finally(() => {
            for (const id of ids) {
              this.steerAcceptances.delete(id);
              this.steeringPromptIds.delete(id);
            }
            if (this.active === undefined) this.scheduleNext();
          });
          batch = { ids, done };
          this.externalSteerBatches.set(batchKey, batch);
          this.externalSteerTail = done.catch(() => {});
        }
        for (const item of fresh) {
          batch.ids.add(item.id);
          this.steeringPromptIds.add(item.id);
          this.steerAcceptances.set(item.id, batch.done);
        }
      }
      await Promise.all(selected.map(item => this.steerAcceptances.get(item.id)).filter(promise => promise !== undefined));
      return selected.map(item => item.handle);
    }
    if (eligible.length === 0) return selected.map(item => item.handle);
    this.activateRestoredQueue();
    for (const item of eligible) {
      if (this.isPromptQuarantined(item)) {
        this.interruptedCohortPromptIds.delete(item.id);
        this.setPromptDeliveryReason(item, undefined);
        this.attachRecordWorkAdmission(item, 'restored-prompt');
      }
    }
    const preemptForeground = accelerate || options?.preemptForeground !== false;
    const expectedTurnId = options?.expectedTurnId;
    const effectiveTargetTurnId = expectedTurnId ?? targetTurnId;
    const activeTurnId = this.active?.turn.id ?? this.loop.status().activeTurnId;
    if (expectedTurnId !== undefined && activeTurnId !== expectedTurnId) {
      return selected.map(item => item.handle);
    }
    const canPreemptItems = (items: readonly Record[]): boolean =>
      activeTurnId !== undefined &&
      (effectiveTargetTurnId === undefined || activeTurnId === effectiveTargetTurnId) &&
      !items.some(item => this.hasExecutionBindingChange(item.execution, item.id) ||
        item.execution?.afterModelSwitch !== undefined ||
        item.execution?.personaGreetingReply === true ||
        item.execution?.goalObjective !== undefined ||
        item.execution?.goalControl !== undefined ||
        (item.execution?.planMode !== undefined && this.plan.isActive !== undefined && item.execution.planMode !== this.plan.isActive));
    if (preemptForeground && !accelerate) {
      for (const item of eligible) this.passiveSteerPromptIds.delete(item.id);
    }
    const fresh = eligible.filter(item => !this.steerAcceptances.has(item.id));
    if (fresh.length > 0) {
      for (const item of fresh) {
        this.steeringPromptIds.add(item.id);
        this.immediatePromptIds.add(item.id);
        if (!preemptForeground) this.passiveSteerPromptIds.add(item.id);
      }
      const canPreemptNow = preemptForeground && !accelerate && canPreemptItems(fresh);
      const releasePreemptHold = canPreemptNow ? this.loop.preemptForegroundForInput?.(activeTurnId!) : undefined;
      const uncommitted = fresh.filter(item => !this.lookup(item.id)?.steerAccepted);
      const commit = async () => {
        if (uncommitted.length === 0) { await this.flushPendingWireIds(); return; }
        if (this.executionControl.isHeld()) await this.executionControl.retainAgent(this.scopeContext.agentId);
        await this.dispatcher.dispatchDurably(new PromptSteerAccepted({ promptIds: uncommitted.map(item => item.id) }));
      };
      const acceptance = commit().then(() => {
        if (accelerate) {
          for (const item of fresh) this.steeringPromptIds.delete(item.id);
          if (this.active === undefined) this.scheduleNext();
          return;
        }
        for (const item of fresh) void this.deliverAcceptedSteer(item, effectiveTargetTurnId);
        if (releasePreemptHold !== undefined) {
          const release = releasePreemptHold;
          queueMicrotask(release);
        }
      }).catch(error => {
        releasePreemptHold?.();
        for (const item of fresh) {
          this.steeringPromptIds.delete(item.id);
          this.immediatePromptIds.delete(item.id);
          this.passiveSteerPromptIds.delete(item.id);
          this.steerAcceptances.delete(item.id);
        }
        throw error;
      });
      for (const item of fresh) {
        this.steerAcceptances.set(item.id, acceptance);
        void item.completionDeferred.promise.then(() => { this.steerAcceptances.delete(item.id); });
      }
    } else if (preemptForeground && !accelerate && canPreemptItems(eligible)) {
      const batch = activeTurnId === undefined ? undefined : this.steerBatches.get(activeTurnId);
      if (batch !== undefined) batch.preemptForeground = true;
      const release = this.loop.preemptForegroundForInput?.(activeTurnId!);
      if (release !== undefined) queueMicrotask(release);
    }
    await Promise.all(eligible.map(item => this.steerAcceptances.get(item.id)).filter(promise => promise !== undefined));
    if (accelerate) {
      this.acceleratePendingSteer(eligible, effectiveTargetTurnId);
    }
    return selected.map(item => item.handle);
  }

  private acceleratePendingSteer(selected: readonly Record[], expectedTurnId: number | undefined): void {
    const currentTurnId = this.active?.turn.id ?? this.loop.status().activeTurnId;
    if (currentTurnId === undefined) return;
    if (expectedTurnId !== undefined && currentTurnId !== expectedTurnId) return;
    const stillPending = selected.filter(
      item => this.pending.includes(item) && !this.steeringFlights.has(item.id) && !this.steeredTurnIds.has(item.id),
    );
    if (stillPending.length === 0) return;
    for (const item of stillPending) {
      this.passiveSteerPromptIds.delete(item.id);
      this.immediatePromptIds.add(item.id);
    }
    if (this.loop.hasPreemptibleForegroundWork?.(currentTurnId) === true) {
      const batch = this.steerBatches.get(currentTurnId);
      if (batch !== undefined) batch.preemptForeground = true;
      for (const item of stillPending) {
        if (!this.steeringPromptIds.has(item.id)) {
          this.steeringPromptIds.add(item.id);
          void this.deliverAcceptedSteer(item, currentTurnId);
        }
      }
      const release = this.loop.preemptForegroundForInput?.(currentTurnId);
      if (release !== undefined) queueMicrotask(release);
      return;
    }
    this.loop.cancel(currentTurnId);
  }

  private async deliverAcceptedSteer(item: Record, targetTurnId?: number): Promise<void> {
    try {
      if (this.closing !== undefined || !this.pending.includes(item)) return;
      if (this.launching && this.active === undefined && (targetTurnId === undefined || this.launchingSteerAccepted)) {
        this.pendingLaunchSteerIds.add(item.id);
        return;
      }
      const activeTurnId = this.active?.turn.id ?? this.loop.status().activeTurnId;
      if (targetTurnId !== undefined && activeTurnId !== targetTurnId) return;
      if (activeTurnId === undefined) return;
      this.pendingLaunchSteerIds.delete(item.id);
      if (this.passiveSteerPromptIds.has(item.id)) {
        await this.steerWithPolicy([item.id], false);
      } else {
        await this.steer([item.id]);
      }
    } catch (error) {
      if (this.closing !== undefined || !this.pending.includes(item)) return;
      const currentTurnId = this.active?.turn.id ?? this.loop.status().activeTurnId;
      if ((targetTurnId !== undefined && currentTurnId !== targetTurnId) || (isError2(error) && error.code === ErrorCodes.PROMPT_NOT_FOUND)) return;
      this.pendingLaunchSteerIds.delete(item.id);
      this.passiveSteerPromptIds.delete(item.id);
      this.pending.splice(this.pending.indexOf(item), 1);
      item.state = 'failed'; item.error = toErrorPayload(error);
      item.launchedDeferred.resolve(undefined);
      item.completionDeferred.resolve({ promptId: item.id, result: undefined, state: 'failed' });
      this.publishCompleted(item, 'failed');
      this.syncRecoveryHold();
    } finally {
      this.steeringPromptIds.delete(item.id);
      if (this.active === undefined) this.scheduleNext();
    }
  }

  private readonly steerBatches = new Map<number, {
    readonly ids: Set<string>;
    preemptForeground: boolean;
    readonly calls: { readonly ids: ReadonlySet<string>; readonly result: Deferred<readonly PromptHandle[]> }[];
  }>();

  async steer(promptIds: readonly string[]): Promise<readonly PromptHandle[]> {
    return this.steerWithPolicy(promptIds, true);
  }

  private async steerWithPolicy(promptIds: readonly string[], preemptForeground: boolean): Promise<readonly PromptHandle[]> {
    if ((this.profile.data().executorId ?? 'native') !== 'native') return this.steerExternal(promptIds);
    const turnId = this.active?.turn.id ?? this.loop.status().activeTurnId;
    if (turnId === undefined || promptIds.some(id => this.boundarySteeringIds.has(id))) return this.steerNow(promptIds);
    const ids = new Set(promptIds);
    const selected = this.pending.filter(item => ids.has(item.id));
    if (ids.size === 0 || ids.size !== promptIds.length || selected.length !== ids.size) return this.steerNow(promptIds);
    if (selected.some(item => this.hasExecutionBindingChange(item.execution, item.id) || item.execution?.afterModelSwitch !== undefined)) return this.steerNow(promptIds);
    const orderedIds = new Set(selected.map(item => item.id));
    let batch = this.steerBatches.get(turnId);
    const result = deferred<readonly PromptHandle[]>();
    if (batch === undefined) {
      batch = { ids: new Set(), preemptForeground, calls: [] };
      this.steerBatches.set(turnId, batch);
      const scheduled = batch;
      const hadActive = this.active?.turn.id === turnId;
      queueMicrotask(() => {
        if (this.loop.status().activeTurnId !== turnId || (hadActive && this.active?.turn.id !== turnId)) {
          if (this.steerBatches.get(turnId) === scheduled) this.steerBatches.delete(turnId);
          for (const id of scheduled.ids) this.steeringPromptIds.delete(id);
          const turnEndedError = new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'no active turn to steer into');
          for (const call of scheduled.calls) call.result.reject(turnEndedError);
          if (this.active === undefined) this.scheduleNext();
          return;
        }
        void this.loop.atStepBoundary(async () => {
          if (this.steerBatches.get(turnId) === scheduled) this.steerBatches.delete(turnId);
          try {
            if (this.loop.status().activeTurnId !== turnId || (hadActive && this.active?.turn.id !== turnId)) {
              throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'no active turn to steer into');
            }
            const valid = scheduled.calls.filter(call => {
              if ([...call.ids].every(id => this.pending.some(item => item.id === id))) return true;
              call.result.reject(new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'one or more prompts are no longer pending'));
              return false;
            });
            if (valid.length === 0) return;
            const ids = new Set(valid.flatMap(call => [...call.ids]));
            const handles = await this.steerNow([...ids], true);
            for (const call of valid) call.result.resolve(handles.filter(handle => call.ids.has(handle.id)));
          } catch (error) {
            for (const call of scheduled.calls) call.result.reject(error);
          } finally {
            for (const id of scheduled.ids) this.steeringPromptIds.delete(id);
            if (this.active === undefined) this.scheduleNext();
          }
        }, { preemptForeground: scheduled.preemptForeground }).catch(error => {
          if (this.steerBatches.get(turnId) === scheduled) this.steerBatches.delete(turnId);
          for (const id of scheduled.ids) this.steeringPromptIds.delete(id);
          const turnEnded = this.loop.status().activeTurnId !== turnId || (hadActive && this.active?.turn.id !== turnId);
          const normalized = this.closing === undefined && turnEnded
            ? new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'no active turn to steer into')
            : error;
          for (const call of scheduled.calls) call.result.reject(normalized);
          if (this.active === undefined) this.scheduleNext();
        });
      });
    } else if (preemptForeground && !batch.preemptForeground) {
      batch.preemptForeground = true;
      const release = this.loop.preemptForegroundForInput?.(turnId);
      if (release !== undefined) queueMicrotask(release);
    }
    for (const id of ids) {
      batch.ids.add(id);
      this.steeringPromptIds.add(id);
    }
    batch.calls.push({ ids: orderedIds, result });
    return result.promise;
  }

  private async steerNow(promptIds: readonly string[], preserveOrder = false): Promise<readonly PromptHandle[]> {
    this.assertNativePromptExecutor();
    if (promptIds.length === 0) throw new Error2(ErrorCodes.REQUEST_INVALID, 'prompt_ids must not be empty');
    const targetTurnId = this.active?.turn.id ?? this.loop.status().activeTurnId;
    const ids = new Set(promptIds);
    if (ids.size !== promptIds.length || this.pending.filter((item) => ids.has(item.id)).length !== ids.size) {
      throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'one or more prompts are not pending');
    }
    const selected = preserveOrder ? promptIds.map(id => this.pending.find(item => item.id === id)!) : this.pending.filter(item => ids.has(item.id));
    this.activateRestoredQueue();
    for (const item of selected) {
      this.interruptedCohortPromptIds.delete(item.id);
      this.setPromptDeliveryReason(item, undefined);
      this.attachRecordWorkAdmission(item, 'restored-prompt');
    }
    const directBindingBoundary = targetTurnId !== undefined && selected.some(item =>
      !this.boundarySteeringIds.has(item.id) && this.hasExecutionBindingChange(item.execution, item.id)) &&
      selected.every(item => item.execution === undefined || !this.hasExecutionBindingChange({ ...item.execution, model: undefined, thinking: undefined, modelSwitchMode: undefined }));
    if (directBindingBoundary || selected.some(item => item.execution?.afterModelSwitch !== undefined && !this.boundarySteeringIds.has(item.id))) {
      for (const item of selected) {
        this.setPromptDeliveryReason(item, 'model_switch_boundary');
        this.acceptedBoundaryPromptIds.add(item.id);
      }
      void this.scheduleSwitchBoundary(selected);
      return selected.map(item => item.handle);
    }
    if (targetTurnId === undefined) {
      this.promoteSendNow(selected, this.immediatePromptIds);
      for (const item of selected) {
        this.setPromptDeliveryReason(item, 'no_active_turn');
        this.immediatePromptIds.add(item.id);
      }
      this.scheduleNext();
      return selected.map((item) => item.handle);
    }
    const allSelected = [...selected];
    for (const item of selected) this.steeringPromptIds.add(item.id);
    try {
      const activeAtEntry = this.active;
      for (const item of allSelected) {
        const bindingChanged = this.hasExecutionBindingChange(item.execution, item.id);
        const controlsChanged = !bindingChanged && hasPromptRuntimeControls(item.execution) &&
          await this.instantiation.invokeFunction(accessor => readPromptRuntimeControlChanges(accessor, item.execution))();
        if (!bindingChanged && !controlsChanged) continue;
        if (this.lookup(item.id)?.steerAccepted) {
          selected.splice(selected.indexOf(item), 1);
          continue;
        }
        throw new Error2(ErrorCodes.REQUEST_INVALID, bindingChanged
          ? 'Prompts with a different profile, model, thinking, permission or plan gate must run as their own turn'
          : 'Prompts with pending plan or goal changes must run as their own turn');
      }
      if (selected.length === 0) return allSelected.map(item => item.handle);
      for (const item of selected) item.message = await this.prepareReferenceMessage(item.message, item.userMessageId);
      const batch = selected.map(item => this.extractCompressionCaptions({ ...item.message,
        content: this.repairKnownTruncatedImages(item.id, item.message.content) }));
      const rerouted = mergeSteerMessages(batch);
      const hookMessages: ContextMessage[] = [];
      const steerController = new AbortController();
      for (const item of selected) this.steerHookControllers.set(item.id, steerController);
      const isActiveTurnAborted = (): boolean => activeAtEntry?.turn.signal.aborted === true;
      const abortHookOnTurnCancel = (): void => {
        steerController.abort(activeAtEntry?.turn.signal.reason ?? userCancellationReason());
      };
      if (isActiveTurnAborted()) {
        abortHookOnTurnCancel();
      } else {
        activeAtEntry?.turn.signal.addEventListener('abort', abortHookOnTurnCancel, { once: true });
      }
      const stopOnTurnEnd = this.eventBus.subscribe(TurnEnded, (event) => {
        if (event.turnId === targetTurnId) steerController.abort(userCancellationReason());
      });
      let blocked: boolean;
      try {
        if (steerController.signal.aborted) {
          throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'one or more prompts are no longer pending');
        }
        blocked = await this.blockedByHook(
          rerouted,
          true,
          message => hookMessages.push(message),
          batch.map(item => item.message),
          selected[0]?.id,
          selected[0]?.userMessageId,
          steerController.signal,
        );
      } catch (error) {
        if (steerController.signal.aborted) {
          throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'one or more prompts are no longer pending');
        }
        throw error;
      } finally {
        activeAtEntry?.turn.signal.removeEventListener('abort', abortHookOnTurnCancel);
        void stopOnTurnEnd.dispose();
        for (const item of selected) {
          if (this.steerHookControllers.get(item.id) === steerController) {
            this.steerHookControllers.delete(item.id);
          }
        }
      }
      if (selected.some((item) => !this.pending.includes(item)) || this.active !== activeAtEntry || this.loop.status().activeTurnId !== targetTurnId || isActiveTurnAborted()) throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'one or more prompts are no longer pending');
      if (blocked) {
        const blockError = extractHookBlockError(hookMessages);
        for (const item of selected) {
          this.pendingLaunchSteerIds.delete(item.id);
          this.passiveSteerPromptIds.delete(item.id);
          this.pending.splice(this.pending.indexOf(item), 1);
          item.state = 'blocked';
          item.error = blockError;
          item.launchedDeferred.resolve(undefined);
          item.completionDeferred.resolve({ promptId: item.id, result: undefined, state: 'blocked' });
          this.publishCompleted(item, 'blocked');
        }
        for (const message of hookMessages) {
          if (message.role === 'user') this.context.appendObservable(message);
          else this.context.append(message);
        }
        this.syncRecoveryHold();
        return allSelected.map(item => item.handle);
      }
      await this.materializeDaemonRefs(rerouted);
      if (selected.some((item) => !this.pending.includes(item)) || this.active !== activeAtEntry ||
          this.loop.status().activeTurnId !== targetTurnId || isActiveTurnAborted()) {
        throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'one or more prompts are no longer pending');
      }
      if (selected.some((item) => this.hasExecutionBindingChange(item.execution, item.id))) {
        throw new Error2(ErrorCodes.REQUEST_INVALID, 'Prompt execution settings changed during steering; run it as its own turn');
      }
      this.steering++;
      const removed: { readonly item: Record; readonly index: number }[] = [];
      for (const item of selected) {
        const index = this.pending.indexOf(item);
        removed.push({ item, index });
        this.pending.splice(index, 1);
      }
      const request = new SteerStepRequest(rerouted, [], this.reminders, this.providerType(), () => {},
        () => {}, 'activeTurnOnly', 'queue', hookMessages, batch);
      let turn: Turn | undefined;
      try {
        const receipt = this.loop.enqueue(request);
        for (const { item } of removed) {
          this.steeringFlights.set(item.id, { record: item, receipt, turnId: targetTurnId });
        }
        turn = (await receipt.assigned).turn;
      } catch {
        turn = undefined;
      } finally {
        this.steering--;
      }
      const cancelled = selected.some((item) => this.steeringFlights.get(item.id)?.reason !== undefined);
      if (cancelled && turn?.id === targetTurnId) {
        const result = await turn.result;
        for (const item of selected) {
          item.launchedDeferred.resolve(turn);
          item.state = 'cancelled';
          item.completionDeferred.resolve({ promptId: item.id, result, state: 'cancelled' });
          this.publishAborted(item, false);
        }
        return selected.map((item) => item.handle);
      }
      if (turn === undefined || turn.id !== targetTurnId || this.active !== activeAtEntry) {
        for (const { item, index } of removed.toReversed()) {
          if (this.steeringFlights.get(item.id)?.reason !== undefined) this.cancelUnlaunched(item, true);
          else this.pending.splice(index, 0, item);
        }
        this.syncRecoveryHold();
        throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'no active turn to steer into');
      }
      for (const item of selected) {
        this.immediatePromptIds.delete(item.id);
        this.passiveSteerPromptIds.delete(item.id);
        this.pendingLaunchSteerIds.delete(item.id);
        item.state = 'steered';
        item.launchedDeferred.resolve(turn);
        this.steeredTurnIds.set(item.id, turn.id);
      }
      if (activeAtEntry !== undefined) {
        this.steered.set(activeAtEntry.id, [...(this.steered.get(activeAtEntry.id) ?? []), ...selected]);
      } else {
        this.whenTurnDurable(turn, (result) => {
          const state = result.type === 'cancelled' ? 'cancelled' : result.type === 'failed' ? 'failed' : 'completed';
          for (const item of selected) {
            item.state = state;
            item.completionDeferred.resolve({ promptId: item.id, result, state });
            this.steeredTurnIds.delete(item.id);
            if (state === 'cancelled') this.publishAborted(item, false);
            else this.publishCompleted(item, state);
          }
        });
      }
      for (const item of selected) this.originalPromptMessages.delete(item.id);
      await this.dispatcher.dispatch(new TurnSteer({ turnId: turn.id, promptId: selected[0]!.id,
        revision: undefined, lineage: undefined, input: rerouted.content,
        origin: rerouted.origin ?? USER_PROMPT_ORIGIN, managed: true }));
      void this.dispatcher.dispatch(
        new PromptSteered({ activePromptId: activeAtEntry?.id ?? selected[0]!.id, promptIds: selected.map((x) => x.id), content: selected.flatMap((item) => stripBundledSkillBlocks(item.message)), steeredAt: new Date().toISOString() }),
      );
      this.syncRecoveryHold();
      return allSelected.map((item) => item.handle);
    } finally {
      for (const item of allSelected) {
        this.steeringPromptIds.delete(item.id);
        this.steeringFlights.delete(item.id);
      }
      if (this.active === undefined) this.scheduleNext();
    }
  }

  private async steerExternal(
    promptIds: readonly string[],
    retainUnknown = false,
    deliverInTurn = true,
    targetTurnId?: number,
  ): Promise<readonly PromptHandle[]> {
    if (promptIds.length === 0) throw new Error2(ErrorCodes.REQUEST_INVALID, 'prompt_ids must not be empty');
    const ids = new Set(promptIds);
    if (ids.size !== promptIds.length || this.pending.filter((item) => ids.has(item.id)).length !== ids.size) {
      throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'one or more prompts are not pending');
    }
    const selected = retainUnknown ? promptIds.map(id => this.pending.find(item => item.id === id)!) : this.pending.filter(item => ids.has(item.id));
    if (selected.some((item) => item.execution?.afterModelSwitch !== undefined || this.hasExecutionBindingChange(item.execution, item.id))) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'Prompts with a model-switch dependency or different execution binding must run as their own turn');
    }
    const active = this.active;
    const effectiveDeliverInTurn = deliverInTurn && active !== undefined && (targetTurnId === undefined || active.turn.id === targetTurnId);
    let deliveryAttempted = false;
    let outcome: boolean | 'unknown' = false;
    let registeredAttemptId: string | undefined;
    this.activateRestoredQueue();
    for (const item of selected) {
      this.interruptedCohortPromptIds.delete(item.id);
      this.setPromptDeliveryReason(item, undefined);
      this.attachRecordWorkAdmission(item, 'restored-prompt');
      this.steeringPromptIds.add(item.id);
    }
    try {
      for (const item of selected) item.message = await this.prepareReferenceMessage(item.message, item.userMessageId);
      if (selected.some(item => !this.pending.includes(item)) || this.active !== active) throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'one or more prompts are no longer pending');
      const message = mergeSteerMessages(selected);
      const execution = this.instantiation.invokeFunction((accessor) => accessor.get(IAgentExecutionService));
      const textOnly = message.content.every((part) => part.type === 'text');
      const canAttemptInTurn = effectiveDeliverInTurn && active !== undefined && (targetTurnId === undefined || active.turn.id === targetTurnId) && textOnly && execution.steer !== undefined;
      if (canAttemptInTurn) {
        const attemptId = randomUUID();
        registeredAttemptId = attemptId;
        const attemptState: {
          readonly attemptId: string;
          readonly activePromptId: string;
          readonly activeTurn: Turn;
          readonly members: readonly { readonly promptId: string; readonly revision: number }[];
          foregroundSettled: boolean;
          earlyDecision?: 'delivered' | 'not_delivered';
          settled: boolean;
        } = {
          attemptId,
          activePromptId: active.id,
          activeTurn: active.turn,
          members: selected.map(item => ({ promptId: item.id, revision: item.revision })),
          foregroundSettled: false,
          settled: false,
        };
        this.pendingExternalSteerAttempts.set(attemptId, attemptState);
        for (const item of selected) this.latestExternalSteerAttemptByPrompt.set(item.id, attemptId);
        let preSubmissionFailed = false;
        const externalAttempt: ExternalSteerAttempt = {
          attemptId,
          turnId: active.turn.id,
          markPreSubmissionFailure: () => { preSubmissionFailed = true; },
          onReceipt: (decision) => {
            const current = this.pendingExternalSteerAttempts.get(attemptId);
            if (current === undefined || current.settled) return;
            if (!current.foregroundSettled) {
              current.earlyDecision = decision;
              return;
            }
            this.enqueueExternalSteerSettlement(attemptId, decision);
          },
        };
        if (retainUnknown) {
          if (this.executionControl.isHeld()) await this.executionControl.retainAgent(this.scopeContext.agentId);
          await this.dispatcher.dispatchDurably(new PromptExternalSteerStarted({
            promptIds: selected.map(item => item.id),
            attemptId,
            turnId: active.turn.id,
          }));
        }
        if (this.closing === undefined && this.active === active && selected.every(item => this.pending.includes(item))) {
          deliveryAttempted = true;
          try { outcome = await execution.steer!(message, undefined, externalAttempt); }
          catch (error) {
            if (preSubmissionFailed) {
              deliveryAttempted = false;
              if (!retainUnknown) throw error;
              outcome = false;
            } else {
              if (!retainUnknown) throw error;
              outcome = 'unknown';
            }
          }
        }
      }
      const remaining = selected.filter(item => this.pending.includes(item));
      if (remaining.length === 0) {
        if (registeredAttemptId !== undefined) this.retireExternalSteerAttempt(registeredAttemptId);
        return selected.map(item => item.handle);
      }
      if (outcome === 'unknown') {
        for (const item of remaining) {
          this.immediatePromptIds.delete(item.id);
          this.releaseRecordWorkAdmission(item);
          this.setPromptDeliveryReason(item, 'external_retry');
          this.recoveryPendingIds.add(item.id);
          this.queuedExternalSteerIds.add(item.id);
          await this.dispatcher.dispatch(new ExecutorHintDelivery({
            executorId: this.profile.data().executorId, promptId: item.id, origin: item.message.origin?.kind ?? 'user',
            method: 'undelivered', status: 'undelivered',
          }));
        }
        if (retainUnknown) await this.wire.flush();
        if (registeredAttemptId !== undefined) {
          const attemptState = this.pendingExternalSteerAttempts.get(registeredAttemptId);
          if (attemptState !== undefined && !attemptState.settled) {
            attemptState.foregroundSettled = true;
            if (attemptState.earlyDecision !== undefined) {
              const decision = attemptState.earlyDecision;
              attemptState.earlyDecision = undefined;
              this.enqueueExternalSteerSettlement(registeredAttemptId, decision);
            }
          }
        }
        return selected.map((item) => item.handle);
      }
      if (registeredAttemptId !== undefined) this.retireExternalSteerAttempt(registeredAttemptId);
      if (outcome === true && active !== undefined) {
        await this.commitExternalSteerDelivered(remaining, active.id, active.turn);
      } else {
        this.promoteSendNow(remaining, this.queuedExternalSteerIds);
        for (const item of remaining) {
          this.immediatePromptIds.add(item.id);
          this.setPromptDeliveryReason(item, this.active === undefined ? 'no_active_turn' : 'executor_deferred');
          this.queuedExternalSteerIds.add(item.id);
          await this.dispatcher.dispatch(new ExecutorHintDelivery({
            executorId: this.profile.data().executorId, promptId: item.id, origin: item.message.origin?.kind ?? 'user',
            method: 'next_turn_preamble', status: 'queued',
          }));
        }
      }
      if (retainUnknown) await this.wire.flush();
      return selected.map((item) => item.handle);
    } catch (error) {
      if (registeredAttemptId !== undefined) this.retireExternalSteerAttempt(registeredAttemptId);
      if (deliveryAttempted && selected.some(item => this.pending.includes(item))) {
        for (const item of selected) {
          if (!this.pending.includes(item)) continue;
          this.immediatePromptIds.delete(item.id);
          this.releaseRecordWorkAdmission(item);
          this.setPromptDeliveryReason(item, 'external_retry');
        }
      }
      throw error;
    } finally {
      for (const item of selected) this.steeringPromptIds.delete(item.id);
      if (this.active === undefined) this.scheduleNext();
    }
  }

  private retireExternalSteerAttempt(attemptId: string): void {
    const attempt = this.pendingExternalSteerAttempts.get(attemptId);
    if (attempt !== undefined) attempt.settled = true;
    this.pendingExternalSteerAttempts.delete(attemptId);
    for (const [promptId, owner] of this.latestExternalSteerAttemptByPrompt) {
      if (owner === attemptId) this.latestExternalSteerAttemptByPrompt.delete(promptId);
    }
  }

  private enqueueExternalSteerSettlement(attemptId: string, decision: 'delivered' | 'not_delivered'): void {
    this.externalSteerSettlementTail = this.externalSteerSettlementTail
      .then(() => this.settleExternalSteerAttempt(attemptId, decision))
      .catch(onUnexpectedError);
  }

  private async settleExternalSteerAttempt(attemptId: string, decision: 'delivered' | 'not_delivered'): Promise<void> {
    const attempt = this.pendingExternalSteerAttempts.get(attemptId);
    if (attempt === undefined || attempt.settled || this.closing !== undefined) return;
    attempt.settled = true;
    this.pendingExternalSteerAttempts.delete(attemptId);
    const surviving: Record[] = [];
    for (const member of attempt.members) {
      const owner = this.latestExternalSteerAttemptByPrompt.get(member.promptId);
      if (owner === attemptId) this.latestExternalSteerAttemptByPrompt.delete(member.promptId);
      if (owner !== attemptId) continue;
      const item = this.pending.find(candidate => candidate.id === member.promptId);
      if (item === undefined || item.revision !== member.revision || item.deliveryReason !== 'external_retry') continue;
      surviving.push(item);
    }
    if (surviving.length === 0) return;
    if (decision === 'delivered') {
      await this.commitExternalSteerDelivered(surviving, attempt.activePromptId, attempt.activeTurn);
      await this.wire.flush();
      return;
    }
    this.promoteSendNow(surviving, this.queuedExternalSteerIds);
    for (const item of surviving) {
      this.recoveryPendingIds.delete(item.id);
      this.immediatePromptIds.add(item.id);
      this.queuedExternalSteerIds.add(item.id);
      this.setPromptDeliveryReason(item, this.active === undefined ? 'no_active_turn' : 'executor_deferred');
      await this.dispatcher.dispatch(new ExecutorHintDelivery({
        executorId: this.profile.data().executorId,
        promptId: item.id,
        origin: item.message.origin?.kind ?? 'user',
        method: 'next_turn_preamble',
        status: 'queued',
      }));
    }
    await this.wire.flush();
    for (const item of surviving) {
      if (!this.pending.includes(item) || item.workAdmission !== undefined) continue;
      try {
        this.attachRecordWorkAdmission(item, 'restored-prompt', true);
      } catch {
        break;
      }
    }
    this.scheduleNext();
  }

  private async commitExternalSteerDelivered(
    items: readonly Record[],
    activePromptId: string,
    activeTurn: Turn,
  ): Promise<void> {
    const turnStillActive = this.active?.id === activePromptId && this.active.turn.id === activeTurn.id;
    const recorded = turnStillActive
      ? undefined
      : (this.recentTurnOutcomes.get(activeTurn.id) ?? {
          activePromptId,
          state: 'completed' as const,
          result: { type: 'completed' as const, steps: 1, truncated: false },
        });
    for (const item of items) {
      const materialized = item.message.origin?.kind === 'agent_message'
        ? hasMailboxMessageInContext(this.context.get(), item.message)
        : item.alreadyMaterialized || this.context.get().some(existing => existing.id === item.userMessageId);
      if (!materialized) {
        const { message, captions } = this.extractCompressionCaptions(item.message);
        this.appendPrompt(message, captions, activeTurn.id);
      }
      const pendingIndex = this.pending.indexOf(item);
      if (pendingIndex >= 0) this.pending.splice(pendingIndex, 1);
      this.recoveryPendingIds.delete(item.id);
      this.queuedExternalSteerIds.delete(item.id);
      this.immediatePromptIds.delete(item.id);
      this.interruptedCohortPromptIds.delete(item.id);
      item.deliveryReason = undefined;
      this.originalPromptMessages.delete(item.id);
    }
    if (turnStillActive) {
      this.steered.set(activePromptId, [...(this.steered.get(activePromptId) ?? []), ...items]);
    }
    await this.dispatcher.dispatch(new PromptSteered({
      activePromptId,
      promptIds: items.map((item) => item.id),
      content: items.flatMap((item) => stripBundledSkillBlocks(item.message)),
      steeredAt: new Date().toISOString(),
    }));
    for (const item of items) {
      await this.dispatcher.dispatch(new ExecutorHintDelivery({
        turnId: activeTurn.id,
        executorId: this.profile.data().executorId,
        promptId: item.id,
        origin: item.message.origin?.kind ?? 'user',
        method: 'native_steer',
        status: 'delivered',
      }));
    }
    for (const item of items) {
      if (turnStillActive) {
        if (
          !item.outcomeCommitted &&
          item.state !== 'completed' &&
          item.state !== 'failed' &&
          item.state !== 'cancelled' &&
          item.state !== 'blocked'
        ) {
          item.state = 'steered';
          this.steeredTurnIds.set(item.id, activeTurn.id);
          if (this.active?.workAdmission !== undefined) this.attachRecordWorkAdmission(item, 'resumed-steer', true);
        }
        item.launchedDeferred.resolve(activeTurn);
      } else {
        const completion: PromptCompletion = { promptId: item.id, result: recorded!.result, state: recorded!.state };
        if (!item.outcomeCommitted) {
          item.outcomeCommitted = true;
          const terminal = this.buildPromptTerminalResult(item, completion, activeTurn);
          await this.dispatcher.dispatch(new PromptOutcomeCommitted({ terminal }));
        }
        item.launchedDeferred.resolve(activeTurn);
        item.state = recorded!.state;
        item.completionDeferred.resolve(completion);
        this.steeredTurnIds.delete(item.id);
        this.releaseRecordWorkAdmission(item);
      }
    }
    this.syncRecoveryHold();
  }

  private recordRecentTurnOutcome(
    turnId: number,
    activePromptId: string,
    state: 'completed' | 'failed' | 'cancelled',
    result: TurnResult,
  ): void {
    this.recentTurnOutcomes.delete(turnId);
    this.recentTurnOutcomes.set(turnId, { activePromptId, state, result });
    if (this.recentTurnOutcomes.size > 32) {
      const oldest = this.recentTurnOutcomes.keys().next().value;
      if (oldest !== undefined) this.recentTurnOutcomes.delete(oldest);
    }
  }

  private persistRestoredPendingAbort(promptId: string): Promise<void> {
    const aborted = this.dispatcher.dispatch(new PromptAborted({ promptId, abortedAt: new Date().toISOString(), beforeStart: true }));
    const outcome = this.dispatcher.dispatch(new PromptOutcomeCommitted({ terminal: { promptId, state: 'cancelled' } }));
    this.syncRecoveryHold();
    const commit = (async () => {
      await aborted;
      await outcome;
      await this.dispatcher.flush();
    })();
    this.pendingAbortCommits.add(commit);
    const cleanup = (): void => {
      this.pendingAbortCommits.delete(commit);
    };
    void commit.then(cleanup, cleanup);
    return commit;
  }

  abort(promptId: string, reason: Error = userCancellationReason()): boolean {
    const cancelled = this.cancelLivePrompt(promptId, reason);
    if (cancelled === undefined) {
      const known = this.lookup(promptId);
      if (known?.phase === 'pending') {
        void this.persistRestoredPendingAbort(promptId).catch(onUnexpectedError);
        return true;
      }
      if (known !== undefined) return false;
      throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, `prompt ${promptId} not found`);
    }
    return cancelled;
  }

  async abortDurably(promptId: string, reason: Error = userCancellationReason()): Promise<boolean> {
    const cancelled = this.cancelLivePrompt(promptId, reason);
    if (cancelled === undefined) {
      const known = this.lookup(promptId);
      if (known?.phase === 'pending') {
        await this.persistRestoredPendingAbort(promptId);
        return true;
      }
      if (known !== undefined) return false;
      throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, `prompt ${promptId} not found`);
    }
    if (cancelled) await this.wire.flush();
    return cancelled;
  }

  async abortQueued(promptId: string): Promise<boolean> {
    if (this.lookup(promptId)?.phase !== 'pending' || this.active?.id === promptId ||
      this.steeringFlights.has(promptId) || this.steeredTurnIds.has(promptId)) return false;
    const secondary = this.launchingBatch.find((item) => item.id === promptId &&
      item !== this.launchingPrompt?.record && !this.pending.includes(item));
    if (secondary !== undefined) {
      if (secondary.state === 'cancelled') return false;
      this.cancelUnlaunched(secondary, true);
      this.syncRecoveryHold();
      await this.wire.flush();
      return true;
    }
    if (this.launchingPrompt?.record.id === promptId && this.launchingCommitStarted) return false;
    if (this.pending.some((item) => item.id === promptId) || this.launchingPrompt?.record.id === promptId) {
      return this.abortDurably(promptId);
    }
    await this.persistRestoredPendingAbort(promptId);
    return true;
  }

  private cancelLivePrompt(promptId: string, reason: Error, activateRemaining = true): boolean | undefined {
    this.promptSwitchControllers.get(promptId)?.abort(reason);
    if (this.active?.id === promptId) return this.loop.cancel(this.active.turn.id, reason) || this.active.turn.cancel(reason);
    const flight = this.steeringFlights.get(promptId);
    if (flight !== undefined) {
      if (flight.reason !== undefined) return false;
      flight.reason = reason;
      flight.receipt.abort(reason);
      this.loop.cancel(flight.turnId, reason);
      return true;
    }
    const steeredTurnId = this.steeredTurnIds.get(promptId);
    if (steeredTurnId !== undefined) return this.loop.cancel(steeredTurnId, reason);
    const launching = this.launchingPrompt;
    if (launching !== undefined && (launching.record.id === promptId ||
        this.launchingBatch.some(item => item.id === promptId && !this.pending.includes(item)))) {
      if (launching.controller.signal.aborted) return false;
      launching.controller.abort(reason);
      if (launching.receipt !== undefined) launching.receipt.abort(reason);
      else this.cancelUnlaunched(launching.record, true);
      return true;
    }
    const index = this.pending.findIndex((item) => item.id === promptId);
    if (index < 0) return undefined;
    const [item] = this.pending.splice(index, 1) as [Record];
    this.cancelUnlaunched(item, true);
    this.syncRecoveryHold();
    if (activateRemaining && this.closing === undefined && this.pending.some((candidate) => !this.isPromptQuarantined(candidate))) {
      this.activateRestoredQueue();
    }
    this.scheduleNext();
    return true;
  }

  private syncRecoveryHold(): void {
    this.releaseFinishedModelSwitches();
    this.syncEditHold();
    if (!this.restoredDormant) return;
    const hasPendingNonQuarantined = this.pending.some((item) => !this.isPromptQuarantined(item)) ||
      [...this.states.get(modelSwitchQueueKey).values()].some((entry) =>
        (entry.receipt.state === 'pending' || entry.receipt.state === 'preparing') &&
        !this.isModelSwitchQuarantined(entry.input.operationId));
    if (!hasPendingNonQuarantined && this.recoveryFlight === undefined) {
      this.restoredDormant = false;
    }
  }

  private cancelUnlaunched(item: Record, beforeStart: boolean): void {
    this.steerHookControllers.get(item.id)?.abort(userCancellationReason());
    this.releaseRecordWorkAdmission(item);
    this.immediatePromptIds.delete(item.id);
    this.passiveSteerPromptIds.delete(item.id);
    this.pendingLaunchSteerIds.delete(item.id);
    this.recoveryPendingIds.delete(item.id);
    this.interruptedCohortPromptIds.delete(item.id);
    this.latestExternalSteerAttemptByPrompt.delete(item.id);
    if (this.queuedExternalSteerIds.delete(item.id)) void this.dispatcher.dispatch(new ExecutorHintDelivery({
      executorId: this.profile.data().executorId, promptId: item.id, origin: item.message.origin?.kind ?? 'user', method: 'undelivered', status: 'undelivered',
    })).catch(onUnexpectedError);
    item.state = 'cancelled';
    item.launchedDeferred.resolve(undefined);
    const completion: PromptCompletion = { promptId: item.id, result: undefined, state: 'cancelled' };
    item.completionDeferred.resolve(completion);
    this.publishAborted(item, beforeStart);
    this.commitOutcome(item, completion, undefined);
  }

  private closing: 'cancel' | 'preserve-pending' | undefined;

  preservePendingForClose(): void {
    this.closing = 'preserve-pending';
    for (const item of this.pending) {
      item.releaseSubmissionSignal?.();
      this.releaseRecordWorkAdmission(item);
    }
    this.releaseDurablyPausedAdmissions();
    const launching = this.launchingPrompt;
    if (launching !== undefined && !this.launchingCommitStarted) {
      for (const item of this.launchingBatch) item.releaseSubmissionSignal?.();
      if (launching.waitingForExternalCleanup) {
        this.detachPendingForClose(launching.record);
        launching.controller.abort(abortError('Session closed'));
      }
    }
  }

  private detachPendingForClose(item: Record): void {
    this.releaseRecordWorkAdmission(item);
    item.detachedForClose = true;
    item.state = 'cancelled';
    this.immediatePromptIds.delete(item.id);
    this.passiveSteerPromptIds.delete(item.id);
    this.pendingLaunchSteerIds.delete(item.id);
    this.recoveryPendingIds.delete(item.id);
    this.interruptedCohortPromptIds.delete(item.id);
    this.latestExternalSteerAttemptByPrompt.delete(item.id);
    item.launchedDeferred.resolve(undefined);
    item.completionDeferred.resolve({ promptId: item.id, result: undefined, state: 'cancelled' });
  }

  async drain(reason: Error, mode: 'cancel' | 'preserve-pending' = 'cancel'): Promise<void> {
    this.closing = mode;
    if (mode === 'preserve-pending' && this.active !== undefined && this.loop.preservePausedForExit?.()) {
      const active = this.active;
      active.detachedForClose = true;
      this.active = undefined;
      active.completionDeferred.resolve({ promptId: active.id, result: undefined, state: 'cancelled' });
    }
    for (const controller of this.promptSwitchControllers.values()) controller.abort(reason);
    for (const controller of this.steerHookControllers.values()) controller.abort(reason);
    const switchFlight = this.switchFlight;
    switchFlight?.controller.abort(reason);
    this.releaseEditHold();
    for (const flight of this.steeringFlights.values()) {
      this.cancelLivePrompt(flight.record.id, reason);
    }
    if (mode === 'preserve-pending') {
      for (const item of this.pending.splice(0)) this.detachPendingForClose(item);
    } else {
      for (const item of this.pending.slice()) this.abort(item.id, reason);
    }
    const launching = this.launchingPrompt;
    if (launching !== undefined) {
      if (mode === 'preserve-pending' && this.states.get(promptIdentityKey).get(launching.record.id)?.phase === 'pending') {
        for (const candidate of this.launchingBatch) {
          if (this.states.get(promptIdentityKey).get(candidate.id)?.phase === 'pending') {
            this.detachPendingForClose(candidate);
          }
        }
        launching.controller.abort(reason);
      } else this.abort(launching.record.id, reason);
    }
    await launching?.settled;
    await switchFlight?.promise;
    const active = this.active;
    if (active !== undefined) {
      if (mode === 'preserve-pending' && this.loop.preservePausedForExit?.()) {
        active.detachedForClose = true;
        this.active = undefined;
        active.completionDeferred.resolve({ promptId: active.id, result: undefined, state: 'cancelled' });
      } else this.abort(active.id, reason);
      await active.turn.result;
    }
    for (const attemptId of this.pendingExternalSteerAttempts.keys()) {
      this.retireExternalSteerAttempt(attemptId);
    }
    await this.externalSteerSettlementTail;
    await this.recoveryFlight;
    await Promise.allSettled(this.pendingAbortCommits);
  }

  inject(message: ContextMessage, options?: PromptInjectOptions): Promise<Turn | undefined> {
    if (isExternalExecutorProfile(this.profile.data())) {
      return this.enqueue({
        id: options?.promptId,
        userMessageId: options?.userMessageId,
        message,
        retryFingerprint: options?.retryFingerprint,
        appendTiming: 'agent_idle',
        parentReceiptManaged: false,
      }).then((handle) => handle.launched);
    }
    return this.workAdmission.run('prompt-inject', () => this.injectAdmitted(message, options));
  }

  private async injectAdmitted(message: ContextMessage, options?: PromptInjectOptions): Promise<Turn | undefined> {
    this.activateRestoredQueue();
    const managed = options?.promptId !== undefined && options.retryFingerprint !== undefined;
    if (!managed && options?.promptId !== undefined && this.injectFlights.has(options.promptId)) {
      throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, `prompt_id '${options.promptId}' is already in use`);
    }
    if (managed && options !== undefined) {
      const promptId = options.promptId!;
      const retryFingerprint = options.retryFingerprint!;
      const existingFlight = this.injectFlights.get(promptId);
      if (existingFlight !== undefined) {
        if (existingFlight.fingerprint !== retryFingerprint) {
          throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, `prompt_id '${promptId}' is already in use`);
        }
        return existingFlight.promise;
      }
      const activeRetryFlight = this.retryFlights.get(promptId);
      if (activeRetryFlight !== undefined && activeRetryFlight.fingerprint !== retryFingerprint) {
        throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, `prompt_id '${promptId}' is already in use`);
      }
      const existingReceipt = this.states.get(promptRetryReceiptKey).get(promptId);
      if (existingReceipt !== undefined && existingReceipt.fingerprint !== retryFingerprint) {
        throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, `prompt_id '${promptId}' is already in use`);
      }
      if (existingReceipt === undefined && this.states.get(promptAdmissionKey).has(promptId) && !this.states.get(promptIdentityKey).has(promptId)) {
        throw new Error2(
          ErrorCodes.PROMPT_ID_CONFLICT,
          `prompt_id '${promptId}' was accepted without a replayable receipt; inspect the child before resubmitting`,
        );
      }
      const existingIdentity = this.states.get(promptIdentityKey).get(promptId);
      if (existingIdentity !== undefined && !this.unlaunchedInjectedIds.has(promptId)) {
        if (this.unflushedPromptIds.has(promptId)) await this.flushPendingWireIds();
        return this.active?.turn;
      }
      const userMessageId = options.userMessageId ?? promptId;
      const promise = (async (): Promise<Turn | undefined> => {
        const { message: rerouted, captions } = this.extractCompressionCaptions(message);
        await this.materializeDaemonRefs(rerouted);
        const managedMessage = { ...rerouted, id: userMessageId };
        this.unlaunchedInjectedIds.add(promptId);
        if (this.executionControl.isHeld()) await this.executionControl.retainAgent(this.scopeContext.agentId);
        if (this.states.get(promptIdentityKey).get(promptId) === undefined) {
          this.unflushedPromptIds.add(promptId);
          await this.dispatcher.dispatch(new PromptEnqueued({
            schemaVersion: 1,
            promptId,
            userMessageId,
            createdAt: new Date().toISOString(),
            message: managedMessage,
            execution: undefined,
            goalId: undefined,
            deferredDisabledTools: undefined,
            alreadyMaterialized: false,
            appendTiming: 'agent_idle',
            revision: 0,
            queueIndex: this.queueOrder.length,
            retryFingerprint,
            retryStatus: 'running',
          }));
        }
        if (this.unflushedPromptIds.has(promptId)) await this.flushPendingWireIds();
        if (this.states.get(promptIdentityKey).get(promptId)?.phase !== 'launched') {
          this.unflushedPromptIds.add(promptId);
          await this.dispatcher.dispatch(new PromptLaunchCommitted({
            launchId: randomUUID(),
            promptId,
            revision: 0,
            committedAt: new Date().toISOString(),
          }));
        }
        if (this.unflushedPromptIds.has(promptId)) await this.flushPendingWireIds();
        this.unlaunchedInjectedIds.delete(promptId);
        const request = new SteerStepRequest(managedMessage, captions, this.reminders, this.providerType(), (materialized) => {
          void this.dispatcher.dispatch(
            new TurnSteer({
              turnId: this.loop.status().activeTurnId ?? this.active?.turn.id ?? 0,
              promptId: materialized.id,
              revision: undefined,
              lineage: undefined,
              input: materialized.content,
              origin: materialized.origin ?? USER_PROMPT_ORIGIN,
              managed: true,
            }),
          );
        }, () => {}, 'activeOrNewTurn');
        return (await this.loop.enqueue(request).assigned).turn;
      })();
      this.injectFlights.set(promptId, { fingerprint: retryFingerprint, promise });
      try {
        return await promise;
      } finally {
        if (this.injectFlights.get(promptId)?.promise === promise) {
          this.injectFlights.delete(promptId);
        }
      }
    }
    const { message: rerouted, captions } = this.extractCompressionCaptions(message);
    await this.materializeDaemonRefs(rerouted);
    const request = new SteerStepRequest(rerouted, captions, this.reminders, this.providerType(), (materialized) => {
      void this.dispatcher.dispatch(
        new TurnSteer({
          turnId: this.loop.status().activeTurnId ?? this.active?.turn.id ?? 0,
          promptId: materialized.id,
          revision: undefined,
          lineage: undefined,
          input: materialized.content,
          origin: materialized.origin ?? USER_PROMPT_ORIGIN,
          managed: true,
        }),
      );
    }, () => {}, 'activeOrNewTurn');
    return (await this.loop.enqueue(request).assigned).turn;
  }

  async retry(options?: { readonly parentReceiptManaged?: boolean }): Promise<Turn | undefined> {
    const profileData = this.profile.data();
    if (isExternalExecutorProfile(profileData)) {
      throw new Error2(
        ErrorCodes.REQUEST_INVALID,
        `Retry is unsupported for external executor "${profileData.executorId ?? 'external'}"`,
      );
    }
    this.activateRestoredQueue();
    return (await this.loop.enqueue(new RetryStepRequest(options?.parentReceiptManaged)).assigned).turn;
  }

  async clear(): Promise<void> {
    for (const item of this.pending.slice()) this.cancelLivePrompt(item.id, userCancellationReason(), false);
    if (this.launchingPrompt !== undefined) this.abort(this.launchingPrompt.record.id);
    if (this.active !== undefined) this.abort(this.active.id);
    await this.context.clear();
  }

  private async compatibleAcceptedSteerBatch(first: Record): Promise<Record[]> {
    if (
      (this.profile.data().executorId ?? 'native') !== 'native' ||
      (first.message.origin ?? USER_PROMPT_ORIGIN).kind !== 'user' ||
      first.alreadyMaterialized
    ) {
      return [];
    }
    const effectivePermissionMode = first.execution?.permissionMode ?? this.permissionMode.mode;
    const effectivePlanGate = first.execution?.planGate ?? this.plan.planGate;
    const firstHasRuntimeControls = hasPromptRuntimeControls(first.execution);
    const selected: Record[] = [];
    for (const candidate of this.orderedAcceptedPending()) {
      if (
        !this.isReadyPending(candidate, this.pending.indexOf(candidate)) ||
        (candidate.message.origin ?? USER_PROMPT_ORIGIN).kind !== 'user' ||
        candidate.alreadyMaterialized ||
        candidate.parentReceiptManaged !== first.parentReceiptManaged ||
        candidate.goalId !== first.goalId ||
        !isDeepStrictEqual(candidate.deferredDisabledTools, first.deferredDisabledTools) ||
        !isDeepStrictEqual(candidate.execution?.outputSchema, first.execution?.outputSchema) ||
        candidate.execution?.personaGreetingReply !== first.execution?.personaGreetingReply ||
        candidate.execution?.modelSwitchMode !== undefined ||
        (candidate.execution?.afterModelSwitch !== undefined &&
          candidate.execution.afterModelSwitch !== first.execution?.afterModelSwitch)
      ) {
        break;
      }
      if (!isDeepStrictEqual(candidate.execution, first.execution)) {
        const effectiveExecution = candidate.execution === undefined ? undefined : {
          ...candidate.execution,
          permissionMode: candidate.execution.permissionMode === effectivePermissionMode ? undefined : candidate.execution.permissionMode,
          planGate: candidate.execution.planGate === effectivePlanGate ? undefined : candidate.execution.planGate,
        };
        if (this.hasExecutionBindingChange(effectiveExecution, candidate.id)) break;
        if (hasPromptRuntimeControls(candidate.execution)) {
          if (firstHasRuntimeControls) break;
          const controlsChanged = await this.instantiation.invokeFunction(accessor =>
            readPromptRuntimeControlChanges(accessor, candidate.execution),
          )();
          if (controlsChanged) break;
        }
      } else if (candidate.execution?.goalObjective !== undefined || candidate.execution?.goalControl !== undefined) {
        break;
      }
      selected.push(candidate);
    }
    return selected.filter(candidate => this.pending.includes(candidate));
  }

  private scheduleNext(): void {
    withoutRestoreAttempt(() => {
      this.startNext().catch(onUnexpectedError);
    });
  }

  private async startNext(): Promise<void> {
    if (this.restoredDormant || this.recoveryFlight !== undefined) return;
    if (this.executionControl.isHeld()) {
      await this.executionControl.ready();
      if (this.executionControl.isHeld() && !this.executionControl.isPausing()) return;
    }
    if (this.restoredDormant || this.closing || this.active !== undefined || this.launching || this.switchFlight !== undefined || this.waitingForLoop || this.steering > 0) return;
    if (this.fullCompaction.compacting !== null && this.loop.status().state !== 'running') return;
    const candidateId = this.nextReadyQueueId();
    if (candidateId === undefined) return;
    const work = this.pending.find(item => item.id === candidateId)?.workAdmission
      ?? (candidateId.startsWith(MODEL_SWITCH_QUEUE_PREFIX) ? this.modelSwitchAdmissions.get(candidateId.slice(MODEL_SWITCH_QUEUE_PREFIX.length)) : undefined);
    if (work !== undefined) {
      await work.run(() => this.startNextAdmitted());
      return;
    }
    await this.startNextAdmitted();
  }

  private async startNextAdmitted(): Promise<void> {
    if (this.restoredDormant || this.recoveryFlight !== undefined) return;
    await this.executionControl.ready();
    if (this.executionControl.isHeld() && !this.executionControl.isPausing()) return;
    if (this.restoredDormant || this.closing || this.active !== undefined || this.launching || this.switchFlight !== undefined || this.waitingForLoop || this.steering > 0) return;
    if (this.fullCompaction.compacting !== null && this.loop.status().state !== 'running') return;
    const candidateId = this.nextReadyQueueId();
    if (candidateId === undefined) return;
    if (this.executionControl.isHeld() && (this.scopeContext.parentAgentId === undefined ||
      this.pending.find(candidate => candidate.id === candidateId)?.parentReceiptManaged !== true)) return;
    if (candidateId.startsWith(MODEL_SWITCH_QUEUE_PREFIX)) {
      if (this.loop.status().state !== 'idle') {
        if (!this.waitingForLoop) {
          this.waitingForLoop = true;
          void this.loop.settled().then(() => { this.waitingForLoop = false; this.scheduleNext(); });
        }
        return;
      }
      await this.runModelSwitch(candidateId.slice(MODEL_SWITCH_QUEUE_PREFIX.length));
      return;
    }
    const candidateIndex = this.pending.findIndex((candidate) => candidate.id === candidateId);
    if (candidateIndex < 0) return;
    let admission: ReturnType<IAgentLoopService['tryAcquireQuiescence']>;
    try {
      admission = this.loop.tryAcquireQuiescence({ pendingSteps: 'preserve' });
    } catch (error) {
      for (const pending of this.pending.slice()) {
        this.abort(pending.id, error instanceof Error ? error : undefined);
      }
      return;
    }
    if (admission === undefined) {
      if (!this.waitingForLoop) {
        this.waitingForLoop = true;
        void this.loop.settled().then(() => { this.waitingForLoop = false; this.scheduleNext(); });
      }
      return;
    }
    const sharedAdmission = new RefCountedDisposable(admission);
    admission = toDisposable(async () => { await sharedAdmission.release(); });
    const [item] = this.pending.splice(candidateIndex, 1) as [Record];
    const leadSteerAccepted = this.lookup(item.id)?.steerAccepted === true;
    const immediate = this.immediatePromptIds.has(item.id) || leadSteerAccepted;
    this.syncRecoveryHold();
    const controller = new AbortController();
    const launchSettled = deferred<void>();
    const launching: NonNullable<AgentPromptService['launchingPrompt']> = { record: item, controller, settled: launchSettled.promise };
    this.launchingPrompt = launching;
    this.launching = true;
    let selected = [item];
    this.launchingBatch = selected;
    this.launchingSteerAccepted = leadSteerAccepted;
    try {
      if ((this.profile.data().executorId ?? 'native') !== 'native') {
        const execution = this.instantiation.invokeFunction(accessor => accessor.get(IAgentExecutionService));
        launching.waitingForExternalCleanup = true;
        await execution.waitForPromptRun(controller.signal);
        launching.waitingForExternalCleanup = false;
        controller.signal.throwIfAborted();
      }
      this.instantiation.invokeFunction((accessor) => validatePromptRuntimeControls(accessor, item.execution));
      let bindingCommitted = false;
      await this.timePhase(item.id, 'prompt_launch_binding', () => this.applyPromptExecutionBinding(item, this.resolveExecutionBinding(item.execution), sharedAdmission, () => {
        if (bindingCommitted) return;
        controller.signal.throwIfAborted();
        bindingCommitted = true;
      }, controller.signal));
      controller.signal.throwIfAborted();
      if (item.deferredDisabledTools !== undefined) {
        await this.toolPolicy.setSessionDisabledTools(item.deferredDisabledTools);
        controller.signal.throwIfAborted();
      }
      await this.timePhase(item.id, 'prompt_launch_admission', () => this.historyMutation.runAdmission(item.historyMutationLease, async () => {}));
      controller.signal.throwIfAborted();
      if (leadSteerAccepted) {
        const followers = await this.compatibleAcceptedSteerBatch(item);
        controller.signal.throwIfAborted();
        if (followers.length > 0) {
          selected = [item, ...followers];
          this.launchingBatch = selected;
        }
      }
      for (const candidate of selected) {
        this.steeringPromptIds.add(candidate.id);
        const hasImages = this.originalPromptMessages.has(candidate.id) ||
          candidate.message.content.some((part) => part.type === 'image_url');
        if (candidate.referencesPreparedRevision !== candidate.revision || hasImages) {
          candidate.message = await this.prepareReferenceMessage({ ...candidate.message,
            content: hasImages ? this.repairKnownTruncatedImages(candidate.id, candidate.message.content) : candidate.message.content },
            candidate.userMessageId, controller.signal);
          candidate.referencesPreparedRevision = candidate.revision;
        }
      }
      const batch = selected.map(candidate => ({ ...this.extractCompressionCaptions(candidate.message),
        alreadyMaterialized: candidate.message.origin?.kind === 'agent_message'
          ? hasMailboxMessageInContext(this.context.get(), candidate.message)
          : candidate.alreadyMaterialized,
      }));
      const message = selected.length === 1 ? batch[0]!.message : mergeSteerMessages(batch);
      const captions = batch[0]!.captions;
      await this.materializeDaemonRefs(message);
      controller.signal.throwIfAborted();
      if (selected.slice(1).some(candidate => !this.pending.includes(candidate))) {
        this.pending.splice(Math.min(candidateIndex, this.pending.length), 0, item);
        return;
      }
      const hookMessages: ContextMessage[] = [];
      const blocked = await this.timePhase(item.id, 'prompt_launch_hooks', () =>
        this.blockedByHook(message, false, message => hookMessages.push(message), batch.map(item => item.message), item.id, item.userMessageId, controller.signal));
      controller.signal.throwIfAborted();
      if (selected.slice(1).some(candidate => !this.pending.includes(candidate))) {
        this.pending.splice(Math.min(candidateIndex, this.pending.length), 0, item);
        return;
      }
      if (blocked) {
        const blockError = extractHookBlockError(hookMessages);
        for (let index = 0; index < selected.length; index++) {
          const candidate = selected[index]!;
          if (candidate !== item) this.pending.splice(this.pending.indexOf(candidate), 1);
          this.immediatePromptIds.delete(candidate.id);
          this.pendingLaunchSteerIds.delete(candidate.id);
          const materialized = batch[index]!;
          const originKind = (materialized.message.origin ?? USER_PROMPT_ORIGIN).kind;
          if (!materialized.alreadyMaterialized && originKind !== 'user') {
            this.appendPrompt(materialized.message, materialized.captions);
          }
          candidate.state = 'blocked';
          candidate.error = blockError;
          candidate.launchedDeferred.resolve(undefined);
          candidate.completionDeferred.resolve({ promptId: candidate.id, result: undefined, state: 'blocked' });
          this.publishCompleted(candidate, 'blocked');
        }
        for (const feedback of hookMessages) {
          if (feedback.role === 'user') this.context.appendObservable(feedback);
          else this.context.append(feedback);
        }
        this.syncRecoveryHold();
        return;
      }
      if (!immediate && selected.some(candidate => !this.isTimingReady(candidate.appendTiming))) {
        this.pending.splice(Math.min(candidateIndex, this.pending.length), 0, item);
        return;
      }
      for (const candidate of selected.slice(1)) this.pending.splice(this.pending.indexOf(candidate), 1);
      this.syncRecoveryHold();
      this.launchingCommitStarted = true;
      await this.timePhase(item.id, 'prompt_launch', async () => {
        for (const candidate of selected) {
          if (candidate.state === 'cancelled') continue;
          await this.dispatcher.dispatch(new PromptLaunchCommitted({
            launchId: randomUUID(),
            promptId: candidate.id,
            revision: candidate.revision,
            committedAt: new Date().toISOString(),
          }));
        }
        await this.flushPendingWireIds();
      });
      controller.signal.throwIfAborted();
      const deliverable = selected.filter((candidate) => candidate.state !== 'cancelled');
      const deliverableBatch = deliverable.map((candidate) => batch[selected.indexOf(candidate)]!);
      const deliveredMessage = deliverable.length === selected.length ? message : deliverable.length === 1
        ? deliverableBatch[0]!.message : mergeSteerMessages(deliverableBatch);
      const applyControls = this.instantiation.invokeFunction((accessor) =>
        preparePromptRuntimeControls(accessor, item.execution, item.goalId));
      await this.timePhase(item.id, 'prompt_runtime_controls', applyControls);
      controller.signal.throwIfAborted();
      if (item.execution?.permissionMode !== undefined) this.permissionMode.setMode(item.execution.permissionMode);
      if (item.execution?.planGate !== undefined) this.plan.setGate(item.execution.planGate);
      let recovered = false;
      for (const candidate of deliverable) {
        if (this.recoveryPendingIds.delete(candidate.id)) recovered = true;
      }
      let turn: Turn | undefined;
      if ((this.profile.data().executorId ?? 'native') === 'native') {
        const receipt = this.loop.enqueue(
          new PromptStepRequest(deliveredMessage, captions, this.reminders, this.providerType(), deliverableBatch[0]?.alreadyMaterialized === true, recovered ? 'recovery' : undefined, item.id, deliverableBatch,
            deliverable.length > 1 ? () => {
              void this.dispatcher.dispatch(new PromptSteered({ activePromptId: item.id,
                promptIds: deliverable.slice(1).map(candidate => candidate.id),
                content: deliverable.slice(1).flatMap(candidate => stripBundledSkillBlocks(candidate.message)),
                steeredAt: new Date().toISOString() }));
            } : undefined, hookMessages, item.parentReceiptManaged,
            item.execution?.outputSchema === undefined ? undefined : {
              type: 'json_schema',
              jsonSchema: {
                name: 'output',
                schema: item.execution.outputSchema,
                strict: true,
              },
            }),
          { at: 'head' },
        );
        launching.receipt = receipt;
        await admission.dispose();
        turn = (await receipt.assigned).turn;
      } else {
        const text = deliveredMessage.content.filter((part) => part.type === 'text').map((part) => part.text).join('');
        await admission.dispose();
        const execution = this.instantiation.invokeFunction((accessor) => accessor.get(IAgentExecutionService));
        turn = (await execution.run({ kind: 'prompt', prompt: text, promptId: item.id, input: deliveredMessage.content, origin: deliveredMessage.origin,
          contextMessages: deliverableBatch.filter(candidate => !candidate.alreadyMaterialized).map(candidate => candidate.message) },
          { signal: controller.signal, parentReceiptManaged: item.parentReceiptManaged, promptAdmissionSignal: item.submissionSignal })).turn;
        if (this.queuedExternalSteerIds.delete(item.id)) {
          await this.dispatcher.dispatch(new ExecutorHintDelivery({
            executorId: this.profile.data().executorId, turnId: turn.id,
            promptId: item.id, origin: message.origin?.kind ?? 'user',
            method: 'next_turn_preamble', status: 'delivered',
          }));
        }
      }
      if (turn === undefined) {
        throw new Error2(ErrorCodes.INTERNAL, 'Prompt launch was not assigned after launch commit');
      }
      this.active = Object.assign(item, { turn });
      if (deliverable.length > 1) this.steered.set(item.id, deliverable.slice(1));
      for (const candidate of deliverable) {
        candidate.state = candidate === item ? 'running' : 'steered';
        candidate.launchedDeferred.resolve(turn);
        this.immediatePromptIds.delete(candidate.id);
        this.passiveSteerPromptIds.delete(candidate.id);
        this.pendingLaunchSteerIds.delete(candidate.id);
        this.recoveryPendingIds.delete(candidate.id);
        if (candidate !== item) {
          this.steeredTurnIds.set(candidate.id, turn.id);
          this.originalPromptMessages.delete(candidate.id);
          this.acceptedBoundaryPromptIds.delete(candidate.id);
        }
        if (candidate === item && !controller.signal.aborted) this.publishStarted(candidate);
      }
      if (controller.signal.aborted) turn.cancel(controller.signal.reason);
      else if (this.pendingLaunchSteerIds.size > 0 && (this.profile.data().executorId ?? 'native') === 'native') {
        const queuedSteers = [...this.pendingLaunchSteerIds];
        this.pendingLaunchSteerIds.clear();
        for (const queuedId of queuedSteers) {
          const pending = this.pending.find((candidate) => candidate.id === queuedId);
          if (pending === undefined || this.steeringPromptIds.has(pending.id)) continue;
          this.steeringPromptIds.add(pending.id);
          void this.deliverAcceptedSteer(pending, turn.id);
        }
      }
      this.whenTurnDurable(turn, (result) => this.settle(item, result));
    } catch (error) {
      if (this.queuedExternalSteerIds.delete(item.id)) await this.dispatcher.dispatch(new ExecutorHintDelivery({
        executorId: this.profile.data().executorId, promptId: item.id, origin: item.message.origin?.kind ?? 'user', method: 'undelivered', status: 'undelivered',
      })).catch(onUnexpectedError);
      for (const candidate of selected) {
        if (candidate.state === 'cancelled') continue;
        const index = this.pending.indexOf(candidate);
        if (controller.signal.aborted && candidate !== item && index >= 0) continue;
        if (index >= 0) this.pending.splice(index, 1);
        if (controller.signal.aborted) {
          this.cancelUnlaunched(candidate, true);
        } else {
          this.immediatePromptIds.delete(candidate.id);
          this.passiveSteerPromptIds.delete(candidate.id);
          this.pendingLaunchSteerIds.delete(candidate.id);
          candidate.state = 'failed';
          const payload = toErrorPayload(error);
          const code = error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
            ? error.code : payload.code;
          candidate.error = { ...payload, details: { ...payload.details, reason_code: payload.details?.['reason_code'] ?? code } };
          candidate.launchedDeferred.resolve(undefined);
          candidate.completionDeferred.resolve({ promptId: candidate.id, result: { type: 'failed', steps: 0, error }, state: 'failed' });
          this.publishCompleted(candidate, 'failed');
        }
      }
    } finally {
      try { await admission.dispose(); }
      finally {
        for (const candidate of selected) this.steeringPromptIds.delete(candidate.id);
        this.launchingBatch = [];
        this.launchingCommitStarted = false;
        this.launchingSteerAccepted = false;
        this.launchingPrompt = undefined;
        this.launching = false;
        launchSettled.resolve();
        if (this.active === undefined) {
          this.pendingLaunchSteerIds.clear();
          this.scheduleNext();
        }
      }
    }
  }

  attachPausedTurn(turn: Turn): void {
    this.whenTurnDurable(turn, result => {
      if (this.executionControl.isParked(this.scopeContext.agentId)) return;
      for (const identity of this.states.get(promptIdentityKey).values()) {
        if (identity.phase !== 'launched' || identity.turnId !== turn.id) continue;
        const terminal: PromptTerminalResult = {
          promptId: identity.promptId, turnId: turn.id, state: result.type,
          result: result.type === 'failed' ? { ...result, error: toErrorPayload(result.error) }
            : result.type === 'cancelled' ? { ...result, reason: toErrorPayload(result.reason) } : result,
        };
        void this.dispatcher.dispatch(new PromptOutcomeCommitted({ terminal }));
      }
    });
  }

  private whenTurnDurable(turn: Turn, complete: (result: TurnResult) => void): void {
    void turn.result.then(complete, (error: unknown) => {
      if (error instanceof TurnPersistenceError) {
        void this.loop.settled().then(() => complete(error.executionResult));
      } else {
        complete({ type: 'failed', steps: 0, error });
      }
    });
  }

  private settle(item: Record, result: TurnResult): void {
    if (this.active?.id !== item.id) return;
    const endedTurnId = this.active.turn.id;
    this.active = undefined;
    const state = result.type === 'cancelled' ? 'cancelled' : result.type === 'failed' ? 'failed' : 'completed';
    this.recordRecentTurnOutcome(endedTurnId, item.id, state, result);
    item.state = state; item.completionDeferred.resolve({ promptId: item.id, result, state });
    for (const child of this.steered.get(item.id) ?? []) {
      child.state = state;
      child.completionDeferred.resolve({ promptId: child.id, result, state });
      this.steeredTurnIds.delete(child.id);
    }
    this.steered.delete(item.id);
    if (state === 'cancelled') this.publishAborted(item, false); else this.publishCompleted(item, state);
    this.scheduleNext();
  }

  private hasExecutionBindingChange(execution: PromptExecutionBinding | undefined, promptId?: string): boolean {
    if (execution === undefined) return false;
    if (execution.modelSwitchMode !== undefined && (promptId === undefined || this.switchEngine.get(`prompt:${promptId}`)?.state !== 'completed')) return true;
    if (execution.afterModelSwitch !== undefined && this.isDependencyReady(execution)) execution = this.resolveExecutionBinding(execution)!;
    const profile = this.profile.data();
    const thinkingChanged = execution.thinking === null
      ? promptId === undefined || !this.appliedThinkingClears.has(promptId)
      : execution.thinking !== undefined && execution.thinking !== profile.thinkingLevel;
    const modelChanged = execution.model !== undefined && (
      this.modelAliasesRef?.current?.has(execution.model)
        ? profile.modelBinding?.kind !== 'alias' || profile.modelBinding.ref !== execution.model
        : execution.model !== profile.modelAlias || profile.modelBinding?.kind === 'alias'
    );
    return execution.execution !== undefined || (execution.profile !== undefined && execution.profile !== profile.profileName) ||
      modelChanged ||
      thinkingChanged ||
      (execution.permissionMode !== undefined && execution.permissionMode !== this.permissionMode.mode) ||
      (execution.planGate !== undefined && execution.planGate !== this.plan.planGate);
  }

  private async resolveExplicitAliasForPrompt(
    item: Record,
    modelName: string | undefined,
    requestedThinking: string | undefined,
    signal?: AbortSignal,
  ): Promise<import('#/app/modelAliases/modelAlias').ResolvedModelAlias | undefined> {
    if (modelName === undefined) return undefined;
    const aliasService = this.modelAliasesRef?.current;
    if (aliasService === undefined || !aliasService.has(modelName)) return undefined;
    const currentProfile = this.profile.data();
    const hasMedia =
      item.message.content.some((part) => part.type !== 'text') ||
      this.context.get().some((message) => message.content.some((part) => part.type !== 'text'));
    const tokens = this.tokensRef?.current;
    const estimatedTokens =
      tokens === undefined
        ? undefined
        : Math.max(tokens.get().size, tokens.estimateMessages(this.context.get()) + tokens.estimateMessage(item.message));
    const callerKind = this.scopeContext.agentId === MAIN_AGENT_ID ? 'main' : 'subagent';
    const resolved = await aliasService.resolveForAdmission(
      modelName,
      {
        sessionId: this.sessionContext.sessionId,
        agentId: this.scopeContext.agentId,
        callerKind,
        currentModel: currentProfile.modelAlias,
        estimatedTokens,
        hasMedia,
      },
      {
        requestedEffort: requestedThinking ?? null,
        effortSource: requestedThinking !== undefined ? 'explicit' : 'target',
        signal,
      },
    );
    signal?.throwIfAborted();
    return resolved;
  }

  private async applyPromptExecutionBinding(item: Record, execution: PromptExecutionBinding | undefined, shared: RefCountedDisposable, assertCurrent: () => void, signal?: AbortSignal): Promise<void> {
    if (execution?.modelSwitchMode === undefined || (this.profile.data().executorId ?? 'native') !== 'native') {
      if (execution?.modelSwitchMode !== undefined && execution.modelSwitchMode !== 'direct') {
        throw new Error2(ErrorCodes.REQUEST_INVALID, 'This executor does not support rebuilding a prompt-bound model switch context window.');
      }
      const effectiveExecutor = execution?.execution?.executor ?? (this.profile.data().executorId ?? 'native');
      const isNative = effectiveExecutor === 'native';
      const explicitAliasModel = execution?.model ?? (execution?.execution?.overrides?.model ?? undefined);
      const explicitThinking = typeof execution?.thinking === 'string'
        ? execution.thinking
        : typeof execution?.execution?.overrides?.thinking === 'string'
          ? execution.execution.overrides.thinking
          : undefined;
      const explicitResolvedAlias = isNative
        ? await this.resolveExplicitAliasForPrompt(
            item,
            explicitAliasModel,
            explicitThinking,
            signal,
          )
        : undefined;
      await this.applyExecutionBinding(execution, assertCurrent, explicitResolvedAlias);
      if (execution?.thinking === null) this.appliedThinkingClears.add(item.id);
      if (explicitAliasModel === undefined && execution?.afterModelSwitch === undefined && (this.profile.data().executorId ?? 'native') === 'native') {
        await this.repointVirtualAliasAtAdmission(item, shared, assertCurrent, signal);
      }
      return;
    }
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    this.promptSwitchControllers.set(item.id, controller);
    try {
      controller.signal.throwIfAborted();
      const switchThinking = typeof execution.thinking === 'string' ? execution.thinking : undefined;
      const explicitResolvedAlias = await this.resolveExplicitAliasForPrompt(item, execution.model, switchThinking, controller.signal);
      const prepared = await this.profile.prepareModelSwitchBinding(
        execution.model!,
        switchThinking,
        explicitResolvedAlias !== undefined ? { resolvedAlias: explicitResolvedAlias } : undefined,
      );
      const receipt = await this.switchEngine.execute({ operationId: `prompt:${item.id}`, model: execution.model!, thinking: switchThinking, mode: execution.modelSwitchMode }, {
        signal: controller.signal,
        binding: { ...prepared, assertCurrent: () => { prepared.assertCurrent(); controller.signal.throwIfAborted(); assertCurrent(); } },
        quiescence: () => { shared.acquire(); return toDisposable(async () => { await shared.release(); }); },
      });
      if (receipt.state !== 'completed') throw new Error2(ErrorCodes.REQUEST_INVALID, receipt.error?.message ?? `Prompt-bound model switch ${receipt.state}.`);
    } finally {
      signal?.removeEventListener('abort', abort);
      this.promptSwitchControllers.delete(item.id);
    }
  }

  private async repointVirtualAliasAtAdmission(
    item: Record,
    shared: RefCountedDisposable,
    assertCurrent: () => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const aliasService = this.modelAliasesRef?.current;
    if (aliasService === undefined) return;
    const currentProfile = this.profile.data();
    const binding = currentProfile.modelBinding;
    if (binding?.kind !== 'alias' || (currentProfile.executorId ?? 'native') !== 'native') return;

    const hasMedia =
      item.message.content.some((part) => part.type !== 'text') ||
      this.context.get().some((message) => message.content.some((part) => part.type !== 'text'));
    const tokens = this.tokensRef?.current;
    const estimatedTokens =
      tokens === undefined
        ? undefined
        : Math.max(tokens.get().size, tokens.estimateMessages(this.context.get()) + tokens.estimateMessage(item.message));
    const callerKind = this.scopeContext.agentId === MAIN_AGENT_ID ? 'main' : 'subagent';
    const resolved = await aliasService.resolveForAdmission(
      binding.ref,
      {
        sessionId: this.sessionContext.sessionId,
        agentId: this.scopeContext.agentId,
        callerKind,
        currentModel: currentProfile.modelAlias,
        estimatedTokens,
        hasMedia,
      },
      {
        requestedEffort: binding.requestedEffort,
        effortSource: binding.effortSource,
        signal,
      },
    );
    signal?.throwIfAborted();
    if (resolved === undefined) {
      this.log.warn('Bound model alias no longer exists in configuration; keeping current concrete model', {
        alias: binding.ref,
        currentModel: currentProfile.modelAlias,
      });
      return;
    }

    const nextBinding: import('#/agent/profile/profileOps').ProfileModelBinding = {
      kind: 'alias',
      ref: resolved.aliasName,
      revision: resolved.revision,
      requestedEffort: binding.requestedEffort ?? null,
      effortSource: resolved.effortSource,
    };
    if (resolved.concreteModel === currentProfile.modelAlias) {
      const revisionChanged = resolved.revision !== binding.revision;
      const effortChanged = resolved.thinkingEffort !== (currentProfile.effectiveThinkingLevel ?? currentProfile.thinkingLevel);
      if (revisionChanged || effortChanged) {
        if (effortChanged) {
          this.profile.assertBindingConstraints(resolved.concreteModel, resolved.thinkingEffort, resolved.aliasName);
        }
        assertCurrent();
        await this.dispatcher.dispatch(new ConfigUpdate({
          modelAlias: resolved.concreteModel,
          modelBinding: nextBinding,
          ...(effortChanged ? { thinkingEffort: resolved.thinkingEffort } : {}),
        }));
        await this.syncProfileBindingMetadata();
      }
      return;
    }

    const switchConfig = this.configRef?.current?.get<ModelSwitchPreferencesConfig>(MODEL_SWITCH_SECTION);
    const sourceModelSwitchMode =
      currentProfile.modelAlias !== undefined
        ? this.modelsRef?.current?.get(currentProfile.modelAlias)?.switchMode
        : undefined;
    const policy = resolveModelSwitchPolicy(
      {
        defaultMode: switchConfig?.defaultMode ?? 'fresh',
        confirm: switchConfig?.confirm ?? true,
        overflowMode: switchConfig?.overflowMode ?? 'compact',
        effortMismatch: switchConfig?.effortMismatch ?? 'nearest',
        aliasSwitchMode: switchConfig?.aliasSwitchMode ?? 'direct',
        aliasConfirm: switchConfig?.aliasConfirm ?? false,
        rules: switchConfig?.rules ?? [],
      },
      currentProfile.modelAlias ?? '',
      resolved.concreteModel,
      undefined,
      {
        sourceModelSwitchMode,
        aliasSwitchMode: resolved.switchMode,
        aliasOverflowMode: resolved.overflowMode,
        aliasEffortMismatch: resolved.effortMismatch,
        isAliasRepoint: true,
      },
    );

    if (policy.confirm && item.execution?.confirmAliasRepoint !== true) {
      throw new Error2(
        ErrorCodes.REQUEST_INVALID,
        `Model alias "${resolved.aliasName}" repoint from "${currentProfile.modelAlias ?? ''}" to "${resolved.concreteModel}" (${policy.mode}) requires confirmation.`,
        {
          details: {
            reason: 'model_switch_confirmation_required',
            alias: resolved.aliasName,
            fromModel: currentProfile.modelAlias,
            toModel: resolved.concreteModel,
            mode: policy.mode,
            overflowMode: policy.overflowMode,
            effortMismatch: policy.effortMismatch,
            ...(policy.matchedRuleId !== undefined ? { matchedRuleId: policy.matchedRuleId } : {}),
          },
        },
      );
    }

    const requestedThinking = binding.effortSource === 'explicit' ? (binding.requestedEffort ?? undefined) : undefined;
    const prepared = await this.profile.prepareModelSwitchBinding(resolved.aliasName, requestedThinking, {
      resolvedAlias: resolved,
    });
    const receipt = await this.switchEngine.execute(
      {
        operationId: `alias-repoint:${item.id}`,
        model: resolved.concreteModel,
        thinking: prepared.thinking,
        mode: policy.mode,
      },
      {
        signal,
        overflowMode: policy.overflowMode,
        binding: {
          ...prepared,
          assertCurrent: () => {
            prepared.assertCurrent();
            signal?.throwIfAborted();
            assertCurrent();
          },
        },
        quiescence: () => {
          shared.acquire();
          return toDisposable(async () => {
            await shared.release();
          });
        },
      },
    );
    if (receipt.state !== 'completed') {
      throw new Error2(
        ErrorCodes.REQUEST_INVALID,
        receipt.error?.message ?? `Virtual model alias repoint switch ${receipt.state}.`,
      );
    }
  }

  private async applyExecutionBinding(
    execution: PromptExecutionBinding | undefined,
    assertCurrent?: () => void,
    resolvedAlias?: import('#/app/modelAliases/modelAlias').ResolvedModelAlias,
  ): Promise<void> {
    const binding = this.profile.data();
    const concreteThinking = typeof execution?.thinking === 'string' ? execution.thinking : undefined;
    if (
      execution?.execution === undefined &&
      binding.driver !== 'external' &&
      (binding.executorId ?? 'native') === 'native' &&
      binding.execution === undefined &&
      binding.profileName === undefined &&
      binding.modelAlias === undefined
    ) {
      await this.profile.bind({
        profile: execution?.profile,
        model: execution?.model,
        resolvedAlias,
        thinking: concreteThinking,
        strictThinking: concreteThinking !== undefined,
      }, assertCurrent);
      await this.syncProfileBindingMetadata();
      return;
    }
    if (execution === undefined) {
      if (binding.execution?.schedule?.choice === 'auto' && (binding.executorId ?? 'native') !== 'native') {
        await this.profile.bind({ execution: binding.execution.selection }, assertCurrent);
        await this.syncProfileBindingMetadata();
      }
      return;
    }
    if (execution.thinking === null && execution.execution === undefined && execution.profile === undefined) {
      const currentExecution = this.profile.data().execution;
      if (currentExecution !== undefined) {
        await this.profile.bind({
          execution: {
            ...currentExecution.selection,
            overrides: { ...currentExecution.selection.overrides, thinking: null },
          },
          model: execution.model,
          resolvedAlias,
          thinking: null,
        }, assertCurrent);
      } else {
        if (execution.model !== undefined) {
          await this.profile.setModel(
            execution.model,
            assertCurrent,
            resolvedAlias !== undefined ? { resolvedAlias } : undefined,
          );
        }
        assertCurrent?.();
        this.profile.restoreDefaultThinking();
      }
      await this.syncProfileBindingMetadata();
      return;
    }
    if (execution.execution !== undefined) {
      await this.profile.bind({ execution: { ...execution.execution, overrides: {
        ...execution.execution.overrides,
        permission_mode: execution.permissionMode ?? execution.execution.overrides?.permission_mode,
      } }, model: execution.model, resolvedAlias, thinking: execution.thinking }, assertCurrent);
      const permission = this.profile.data().execution?.effective.permission_mode;
      this.permissionMode.setMode(permission ?? this.permissionMode.mode, 'binding');
      await this.syncProfileBindingMetadata();
      return;
    }
    const currentExecution = this.profile.data().execution;
    if (currentExecution !== undefined && execution.profile === undefined && (execution.model !== undefined || concreteThinking !== undefined)) {
      await this.profile.bind({ execution: currentExecution.selection, model: execution.model, resolvedAlias, thinking: concreteThinking }, assertCurrent);
      await this.syncProfileBindingMetadata();
      return;
    }
    let profileChanged = false;
    let thinkingConsumed = false;
    if (
      execution.profile !== undefined &&
      this.profile.data().profileName !== execution.profile
    ) {
      await this.profile.bind({
        profile: execution.profile,
        model: execution.model,
        resolvedAlias,
        thinking: concreteThinking,
        strictThinking: concreteThinking !== undefined,
      }, assertCurrent);
      profileChanged = true;
      thinkingConsumed = execution.thinking !== undefined;
    }
    if (execution.model !== undefined) {
      const passAliasThinking = resolvedAlias !== undefined && concreteThinking !== undefined && !thinkingConsumed;
      await this.profile.setModel(
        execution.model,
        assertCurrent,
        resolvedAlias !== undefined
          ? {
              resolvedAlias,
              ...(passAliasThinking ? { requestedThinking: concreteThinking } : {}),
            }
          : undefined,
      );
      if (passAliasThinking) thinkingConsumed = true;
    }
    if (concreteThinking !== undefined && !thinkingConsumed) {
      assertCurrent?.();
      this.profile.setThinking(concreteThinking);
    } else if (execution.thinking === null && !thinkingConsumed) {
      assertCurrent?.();
      this.profile.restoreDefaultThinking();
    }
    if (profileChanged || execution.thinking !== undefined) await this.syncProfileBindingMetadata();
  }

  private async syncProfileBindingMetadata(): Promise<void> {
    const binding = this.profile.data();
    const executor = binding.executorId ?? 'native';
    await this.metadata.updateAgent(this.scopeContext.agentId, (current) => ({
      ...current,
      displayName: binding.routeId ?? binding.profileName,
      model: binding.modelAlias,
      modelBinding: binding.modelBinding,
      thinkingEffort: binding.thinkingLevel,
      executor,
      executorProtocol: binding.executorProtocol,
      negotiated: (current.executor ?? 'native') === executor ? current.negotiated : undefined,
      allowKikiSubagents: binding.allowKikiSubagents,
    }));
  }

  private async materializeDaemonRefs(message: ContextMessage): Promise<void> {
    if (!message.content.some((part) => daemonFileRefFromPart(part) !== undefined)) return;
    const files = this.instantiation.invokeFunction((accessor) => accessor.get(IFileService));
    const mediaStore = this.instantiation.invokeFunction((accessor) => accessor.get(ISessionMediaStore));
    await materializePromptDaemonRefs(message.content, { files, mediaStore });
  }

  private async blockedByHook(promptMessage: ContextMessage, isSteer: boolean, appendMessage?: (message: ContextMessage) => void, messages?: readonly ContextMessage[], promptId?: string, userMessageId?: string, signal?: AbortSignal): Promise<boolean> {
    const ctx: PromptSubmitContext = { promptId, userMessageId, promptMessage, messages, isSteer, appendMessage, signal, block: false }; await this.hooks.onBeforeSubmitPrompt.run(ctx); return ctx.block;
  }
  private get fullCompaction(): IAgentFullCompactionService {
    if (this.fullCompactionService === undefined) {
      this.fullCompactionService = this.instantiation.invokeFunction((a) => a.get(IAgentFullCompactionService));
      this.fullCompactionService.onDidFinishCompaction(() => { this.scheduleNext(); });
    }
    return this.fullCompactionService;
  }
  private extractCompressionCaptions(message: ContextMessage): { message: ContextMessage; captions: readonly string[] } {
    if ((message.origin ?? USER_PROMPT_ORIGIN).kind !== 'user') return { message, captions: [] };
    const captions: string[] = []; const parts: ContentPart[] = [];
    for (const part of message.content) {
      if (part.type !== 'text') { parts.push(part); continue; }
      const extracted = extractMarkedCompressionCaptions(part.text, part.presentation);
      captions.push(...extracted.captions);
      if (extracted.captions.length === 0) {
        if (part.text.trim().length > 0) parts.push(part);
      } else if (extracted.text.trim().length > 0) {
        parts.push({ ...part, text: extracted.text, presentation: extracted.presentation });
      }
    }
    return { message: captions.length === 0 ? message : { ...message, content: parts }, captions };
  }
  private appendPrompt(message: ContextMessage, captions: readonly string[], turnId?: number): void {
    const ownerPromptId = message.id ?? newMessageId();
    for (const caption of captions) {
      this.reminders.appendSystemReminder(caption, {
        kind: 'injection',
        variant: 'image_compression',
        ownerPromptId,
      });
    }
    if (message.content.length > 0) {
      this.context.appendManaged({ ...message, id: ownerPromptId }, {
        deliveryId: newDeliveryId(),
        messageId: ownerPromptId,
        turnId,
        deliveredAt: new Date().toISOString(),
        origin: deliveryOriginOf(message.origin),
      });
    }
  }
  private async deliverToolResult(ctx: ToolDidExecuteContext): Promise<void> {
    const delivery = ctx.result.delivery; if (delivery === undefined) return;
    const { delivery: _delivery, ...rest } = ctx.result; ctx.result = rest as ExecutableToolResult;
    if (delivery.kind === 'steer') await this.inject(delivery.message as ContextMessage);
  }
  private publishCompleted(record: Record, reason: 'completed' | 'failed' | 'blocked'): void {
    this.acceptedBoundaryPromptIds.delete(record.id);
    this.originalPromptMessages.delete(record.id);
    if ((record.message.origin ?? USER_PROMPT_ORIGIN).kind !== 'user') return;
    void this.dispatcher.dispatch(new PromptCompleted({ promptId: record.id, finishedAt: new Date().toISOString(), reason, error: record.error }));
  }
  private publishQueued(record: Record): void {
    if ((record.message.origin ?? USER_PROMPT_ORIGIN).kind !== 'user') return;
    void this.dispatcher.dispatch(new PromptQueued({
      promptId: record.id,
      userMessageId: record.userMessageId,
      origin: record.message.origin,
      content: stripBundledSkillBlocks(record.message),
      queueLength: this.pending.length,
      appendTiming: record.appendTiming,
      revision: record.revision,
    }));
  }
  private publishSubmitted(record: Record, status: 'running' | 'queued'): void {
    if ((record.message.origin ?? USER_PROMPT_ORIGIN).kind !== 'user') return;
    void this.dispatcher.dispatch(new PromptSubmitted({
      agentId: this.scopeContext.agentId,
      promptId: record.id,
      userMessageId: record.userMessageId,
      status,
      content: stripBundledSkillBlocks(record.message),
      createdAt: record.createdAt,
      appendTiming: record.appendTiming,
      revision: record.revision,
    }));
  }
  private publishStarted(record: Record): void {
    if ((record.message.origin ?? USER_PROMPT_ORIGIN).kind !== 'user') return;
    void this.dispatcher.dispatch(new PromptStarted({ agentId: this.scopeContext.agentId, promptId: record.id }));
  }
  private publishDeliveryReasonChanged(promptId: string, deliveryReason: PromptSnapshot['deliveryReason']): void {
    void this.dispatcher.dispatch(new PromptDeliveryReasonChanged({ promptId, deliveryReason: deliveryReason ?? null }));
  }
  private publishAborted(record: Record, beforeStart: boolean): void {
    this.acceptedBoundaryPromptIds.delete(record.id);
    this.originalPromptMessages.delete(record.id);
    if ((record.message.origin ?? USER_PROMPT_ORIGIN).kind !== 'user') return;
    void this.dispatcher.dispatch(new PromptAborted({ promptId: record.id, abortedAt: new Date().toISOString(), beforeStart }));
  }
}

function snapshot(item: Record): PromptSnapshot {
  return {
    id: item.id,
    userMessageId: item.userMessageId,
    createdAt: item.createdAt,
    state: item.state,
    message: item.message,
    execution: item.execution,
    appendTiming: item.appendTiming,
    revision: item.revision,
    error: item.error,
    deliveryReason: item.deliveryReason,
  };
}
const MODEL_SWITCH_QUEUE_PREFIX = '\u0000model-switch:';
function modelSwitchQueueId(operationId: string): string { return `${MODEL_SWITCH_QUEUE_PREFIX}${operationId}`; }

function isBlockingFiniteTask(task: AgentTaskInfo): boolean {
  return task.kind === 'agent' || ((task.kind === 'process' || task.kind === 'media') && task.lifetime !== 'service');
}
function deferred<T>(): Deferred<T> { let resolve!: (value: T) => void; let reject!: (reason: unknown) => void; const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; }
function submissionCancelled(promptId: string): Error2 {
  return new Error2(
    ErrorCodes.PROMPT_ALREADY_COMPLETED,
    `prompt ${promptId} was cancelled before it could start`,
  );
}
function signalReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : abortError('Prompt submission cancelled');
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentPromptService,
  AgentPromptService,
  ScopeActivation.OnScopeCreated,
  'prompt',
);
