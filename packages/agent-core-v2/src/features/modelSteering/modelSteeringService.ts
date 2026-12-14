import { modelSteeringSourceIds } from '@kiki/protocol';
import { Disposable } from '#/_base/di/lifecycle';
import {
  IAgentContextInjectorService,
  type ContextInjectionContext,
  type ContextInjectionResult,
} from '#/agent/contextInjector/contextInjector';
import { wrapSystemReminder } from '#/agent/systemReminder/systemReminder';
import { readCognitionContent } from '#/agent/cognition/cognitionFiles';
import { loadSteeringSources } from '#/agent/cognition/steeringBinding';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import type { ContextMessage, PromptOrigin } from '#/agent/contextMemory/types';
import { IAgentTaskService } from '#/agent/task/task';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentLoopService } from '#/agent/loop/loop';
import { TurnStarted } from '#/agent/loop/turnEvents';
import { IEventBus } from '#/app/event/eventBus';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IHostEnvironment } from '#/os/interface/hostEnvironment';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { CREATED_BY_SESSION_ID_KEY } from '#/app/sessionIndex/sessionIndex';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { IAgentModelSteeringService } from './modelSteering';
import { steeringInputSource, steeringInputSources, type SteeringInputSource } from './modelSteeringSources';

const MODEL_STEERING_INJECTION_VARIANT = 'model_steering';
export const DEFAULT_SAME_SOURCE_STEER_STEPS = 10;

export type ModelSteeringTriggerKind = 'turn' | 'input' | 'interval';

export interface ModelSteeringTriggerInstance {
  readonly logicalStepId: string;
  readonly source: SteeringInputSource;
  readonly inputKey: string;
  readonly triggers: readonly ModelSteeringTriggerKind[];
}

export interface ModelSteeringDisclosure {
  readonly bindingKey: string;
  readonly sources: readonly SteeringInputSource[];
  readonly instances?: readonly ModelSteeringTriggerInstance[];
}

const PASSIVE_META_TOOLS = new Set([
  'TaskWait',
  'TaskOutput',
  'TaskList',
  'AgentList',
  'Clock',
  'TodoList',
  'MemoryRead',
  'MemorySearch',
  'MemoryWrite',
  'HistoryList',
  'HistoryRead',
  'HistorySearch',
  'SelectTools',
]);

const READ_INSPECTION_TOOLS = new Set([
  'Read',
  'ReadMediaFile',
  'Grep',
  'Glob',
  'WebSearch',
  'FetchURL',
]);

export function countCoalescedSteps(history: readonly ContextMessage[], startIndex: number): number {
  const toolErrorsByCallId = new Map<string, boolean>();
  for (let i = Math.max(0, startIndex); i < history.length; i++) {
    const msg = history[i]!;
    if (msg.role === 'tool' && msg.toolCallId !== undefined) {
      toolErrorsByCallId.set(msg.toolCallId, msg.isError === true);
    }
  }
  let inReadRun = false;
  let steps = 0;
  for (let i = Math.max(0, startIndex); i < history.length; i++) {
    const message = history[i]!;
    if (message.role !== 'assistant') continue;
    const nonPassiveCalls = message.toolCalls.filter(
      (tc) => !PASSIVE_META_TOOLS.has(tc.name) && !toolErrorsByCallId.get(tc.id),
    );
    const hasVisibleText = message.content.some(
      (part) => part.type === 'text' && part.text.trim().length > 0,
    );
    if (nonPassiveCalls.length === 0 && (!hasVisibleText || message.toolCalls.length > 0)) {
      continue;
    }
    if (nonPassiveCalls.length > 0 && nonPassiveCalls.every((tc) => READ_INSPECTION_TOOLS.has(tc.name))) {
      if (!inReadRun) {
        steps += 1;
        inReadRun = true;
      }
      continue;
    }
    steps += 1;
    inReadRun = false;
  }
  return steps;
}

function findLastSameSteeringText(history: readonly ContextMessage[], wrappedText: string): number {
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]!;
    if (
      message.role === 'user' &&
      message.origin?.kind === 'injection' &&
      message.origin.variant === MODEL_STEERING_INJECTION_VARIANT &&
      message.content.some((part) => part.type === 'text' && part.text === wrappedText)
    ) {
      return i;
    }
  }
  return -1;
}

function hasAssistantMessageSince(history: readonly ContextMessage[], startIndex: number): boolean {
  for (let i = Math.max(0, startIndex); i < history.length; i++) {
    if (history[i]!.role === 'assistant') return true;
  }
  return false;
}

function isNonConversationalOrigin(origin: PromptOrigin | undefined): boolean {
  return (
    origin?.kind === 'injection' ||
    origin?.kind === 'hook_result' ||
    origin?.kind === 'compaction_summary' ||
    origin?.kind === 'persona_greeting' ||
    origin?.kind === 'shell_command'
  );
}

/** Frozen per-source steering at safe request boundaries. Verified child completions and, when the thread source is unconfigured, a new thread's first instruction and later messages from the thread that created it inherit steering; other non-user sources require configuration. */
export class AgentModelSteeringService extends Disposable implements IAgentModelSteeringService {
  declare readonly _serviceBrand: undefined;
  private lastStepId: string | undefined;
  private currentStepKey: string | undefined;
  private inStep = false;
  private stepCounter = 0;
  private unmaterializedBaseStep = 0;
  private readonly lastEmittedStepByText = new Map<string, number>();
  private trackedInjectedAt: number | null | undefined = undefined;
  private activeSources = new Set<SteeringInputSource>();
  private completedSubagentInput = false;
  private threadOrigins: readonly PromptOrigin[] = [];
  private observedTail: ContextMessage | undefined;
  private turnSources: Set<SteeringInputSource> | undefined;
  private turnId: number | undefined;

  constructor(
    @IAgentContextInjectorService injector: IAgentContextInjectorService,
    @IAgentProfileService private readonly profile: IAgentProfileService,
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @IHostFileSystem private readonly fs: IHostFileSystem,
    @IHostEnvironment private readonly hostEnv: IHostEnvironment,
    @IAgentContextMemoryService private readonly context: IAgentContextMemoryService,
    @IAgentLoopService loop: IAgentLoopService,
    @IEventBus events: IEventBus,
    @IAgentTaskService private readonly tasks: IAgentTaskService,
    @ISessionMetadata private readonly metadata: ISessionMetadata,
  ) {
    super();
    this._register(events.subscribe(TurnStarted, (event) => {
      this.turnId = event.turnId;
      if (event.origin.kind === 'retry') {
        if (this.activeSources.size === 0) {
          const lastInput = this.context.get().findLast((message) => message.role === 'user' && !isNonConversationalOrigin(message.origin));
          this.activeSources = steeringInputSources(lastInput?.origin);
          this.completedSubagentInput = this.isCompletedSubagentInput(lastInput?.origin);
          this.threadOrigins = threadInputOrigins(lastInput?.origin);
        }
        return;
      }
      this.turnSources = steeringInputSources(event.origin);
      this.completedSubagentInput = this.isCompletedSubagentInput(event.origin);
      this.threadOrigins = threadInputOrigins(event.origin);
    }));
    this._register(loop.hooks.onWillBeginStep.register('model-steering.cadence', async ({ stepId, logicalStepId, signal }, next) => {
      signal.throwIfAborted();
      const stepKey = logicalStepId ?? stepId;
      const uniqueStep = stepKey === undefined || stepKey !== this.lastStepId;
      const previousInStep = this.inStep;
      const previousStepKey = this.currentStepKey;
      this.inStep = uniqueStep;
      this.currentStepKey = stepKey;
      if (uniqueStep) {
        this.stepCounter += 1;
      }
      this.lastStepId = stepKey;
      try {
        await next();
      } finally {
        this.inStep = previousInStep;
        this.currentStepKey = previousStepKey;
      }
    }, { before: 'context-injector' }));
    this._register(injector.register<ModelSteeringDisclosure>(MODEL_STEERING_INJECTION_VARIANT, (ctx) => this.reminder(ctx)));
  }

  private async reminder({
    isNewTurn,
    lastInjectedAt,
    step,
  }: ContextInjectionContext<ModelSteeringDisclosure>): Promise<ContextInjectionResult<ModelSteeringDisclosure> | undefined> {
    const activeStep = this.inStep && step !== undefined;
    const activeLogicalStepId = this.currentStepKey;
    if (
      (this.trackedInjectedAt !== undefined && this.trackedInjectedAt !== lastInjectedAt) ||
      (lastInjectedAt === null && this.lastEmittedStepByText.size > 0)
    ) {
      this.unmaterializedBaseStep = activeStep ? this.stepCounter - 1 : this.stepCounter;
      this.lastEmittedStepByText.clear();
    }
    this.trackedInjectedAt = lastInjectedAt;
    const binding = await this.profile.getCognitionBinding();
    const bindingKey = `${binding.modelAlias}:${binding.position}:${binding.revision}:${binding.contentRevision}`;
    const { sources: inputSources, hasInput } = this.readInputs(lastInjectedAt);
    if (this.turnSources !== undefined) {
      this.activeSources = this.turnSources;
      this.turnSources = undefined;
    }
    if (hasInput) this.activeSources = inputSources;
    const history = this.context.get();
    const hasAssistantInHistory = hasAssistantMessageSince(history, 0);
    const stepsWithoutPriorSameText = hasAssistantInHistory
      ? countCoalescedSteps(history, 0) + (activeStep ? 1 : 0)
      : Math.max(0, this.stepCounter - this.unmaterializedBaseStep);
    const frozen = binding.steeringSources ?? (binding.slots === undefined ? await loadSteeringSources(this.fs, this.bootstrap.homeDir, binding.config, undefined, this.hostEnv.pathClass) : undefined);
    const texts = new Set<string>();
    const emittedSources: SteeringInputSource[] = [];
    const emittedInstances: ModelSteeringTriggerInstance[] = [];
    for (const source of ['user', ...modelSteeringSourceIds] as const) {
      if (!this.activeSources.has(source)) continue;
      const setting = source === 'user' ? undefined : frozen?.[source];
      const inheritCompletion = source === 'task' && setting === undefined && this.completedSubagentInput;
      const inheritThreadCreate = source === 'thread' && setting === undefined && await this.fromThreadCreator(this.threadOrigins);
      if (source !== 'user' && !inheritCompletion && !inheritThreadCreate && (setting === undefined || setting.mode === 'off')) continue;
      const inherited = source === 'user' || inheritCompletion || inheritThreadCreate || setting?.mode === 'inherit';
      const onTurn = inherited ? binding.config?.steeringOnTurn ?? true : setting?.custom?.steering_on_turn ?? true;
      const onInput = inherited ? binding.config?.steeringOnInput ?? true : setting?.custom?.steering_on_input ?? true;
      const interval = inherited ? binding.config?.steeringIntervalSteps ?? 0 : setting?.custom?.steering_interval_steps ?? 0;
      if (!onTurn && !onInput && interval <= 0) continue;

      const text = inherited ? binding.slots === undefined ? await readCognitionContent(this.fs, this.bootstrap.homeDir, 'steering', binding.config?.steering, this.hostEnv.pathClass) : binding.slots.steering : setting?.custom?.steering;
      if (text === undefined || text.trim().length === 0) continue;
      const wrapped = wrapSystemReminder(text);

      const intervalOnly = !onTurn && !onInput && interval > 0;
      const turnTriggered = isNewTurn && onTurn;
      const inputTriggered = inputSources.has(source) && onInput;
      const hasTurnOrInputTrigger = turnTriggered || inputTriggered;
      const lastSameTextIdx = findLastSameSteeringText(history, wrapped);
      let stepsSinceSameText: number;
      if (lastSameTextIdx < 0) {
        stepsSinceSameText = stepsWithoutPriorSameText;
      } else {
        const sameSliceStart = lastSameTextIdx + 1;
        stepsSinceSameText = hasAssistantMessageSince(history, sameSliceStart)
          ? countCoalescedSteps(history, sameSliceStart)
          : (() => {
              const emittedAt = this.lastEmittedStepByText.get(wrapped);
              return emittedAt === undefined ? 0 : Math.max(0, this.stepCounter - emittedAt);
            })();
      }

      const intervalTriggered = activeStep && interval > 0 && stepsSinceSameText >= interval;
      let shouldFire = false;
      let cooldown = 0;
      if (intervalOnly) {
        shouldFire = intervalTriggered;
      } else if (lastSameTextIdx < 0) {
        shouldFire = hasTurnOrInputTrigger || intervalTriggered;
      } else {
        const explicitCooldown = inherited
          ? binding.config?.steeringSameSourceCooldownSteps
          : setting?.custom?.steering_same_source_cooldown_steps;
        const defaultCooldown = interval > 0
          ? Math.min(DEFAULT_SAME_SOURCE_STEER_STEPS, interval)
          : DEFAULT_SAME_SOURCE_STEER_STEPS;
        cooldown = explicitCooldown ?? defaultCooldown;
        shouldFire =
          (hasTurnOrInputTrigger && stepsSinceSameText >= cooldown) ||
          intervalTriggered;
      }
      if (!shouldFire) continue;

      const firedTriggers: ModelSteeringTriggerKind[] = [];
      if (!intervalOnly && turnTriggered && (lastSameTextIdx < 0 || stepsSinceSameText >= cooldown)) {
        firedTriggers.push('turn');
      }
      if (!intervalOnly && inputTriggered && (lastSameTextIdx < 0 || stepsSinceSameText >= cooldown)) {
        firedTriggers.push('input');
      }
      if (intervalTriggered) {
        firedTriggers.push('interval');
      }
      const inputKey = latestInputKeyForSource(history, source, this.turnId);
      if (
        lastSameTextIdx >= 0 &&
        activeLogicalStepId !== undefined &&
        firedTriggers.length > 0 &&
        hasVisibleSameTriggerInstance(history[lastSameTextIdx]!, activeLogicalStepId, source, inputKey, firedTriggers)
      ) {
        continue;
      }

      texts.add(wrapped);
      emittedSources.push(source);
      if (activeLogicalStepId !== undefined && firedTriggers.length > 0) {
        emittedInstances.push({
          logicalStepId: activeLogicalStepId,
          source,
          inputKey,
          triggers: firedTriggers,
        });
      }
    }
    if (texts.size === 0) return undefined;
    const disclosure: ModelSteeringDisclosure = emittedInstances.length > 0
      ? { bindingKey, sources: emittedSources, instances: emittedInstances }
      : { bindingKey, sources: emittedSources };
    for (const wrapped of texts) {
      this.lastEmittedStepByText.set(wrapped, this.stepCounter);
    }
    this.trackedInjectedAt = undefined;
    return {
      content: { message: { role: 'user', content: [...texts].map((text) => ({ type: 'text', text })) } },
      disclosure,
    };
  }

  private readInputs(lastInjectedAt: number | null) {
    const history = this.context.get();
    const tailIndex = this.observedTail === undefined ? -1 : history.indexOf(this.observedTail);
    const floor = Math.max(tailIndex, lastInjectedAt ?? -1);
    const sources = new Set<SteeringInputSource>();
    let hasInput = false;
    let completedSubagentInput = false;
    const threadOrigins: PromptOrigin[] = [];
    for (let index = history.length - 1; index > floor; index--) {
      const message = history[index]!;
      if (message.role === 'assistant' && tailIndex < 0) break;
      if (message.role !== 'user' || isNonConversationalOrigin(message.origin)) continue;
      if (this.turnId !== undefined && message.source?.turnId !== undefined && message.source.turnId !== this.turnId) continue;
      hasInput = true;
      completedSubagentInput ||= this.isCompletedSubagentInput(message.origin);
      threadOrigins.push(...threadInputOrigins(message.origin));
      for (const source of steeringInputSources(message.origin)) sources.add(source);
    }
    if (hasInput) {
      this.completedSubagentInput = completedSubagentInput;
      this.threadOrigins = threadOrigins;
    }
    this.observedTail = history.at(-1);
    return { sources, hasInput };
  }

  private isCompletedSubagentInput(origin: PromptOrigin | undefined): boolean {
    if (origin?.kind === 'merged') return origin.origins.some((item) => this.isCompletedSubagentInput(item));
    if (origin?.kind !== 'task' || origin.status !== 'completed') return false;
    const task = this.tasks.getTask(origin.taskId);
    return task?.kind === 'agent' && task.status === 'completed' && task.receiptVerification === 'verified';
  }

  private async fromThreadCreator(origins: readonly PromptOrigin[]): Promise<boolean> {
    if (origins.some((origin) => origin.kind === 'system_trigger' && origin.name === 'thread_create')) return true;
    if (!origins.some((origin) => origin.kind === 'peer_thread' || origin.kind === 'bridged_peer')) return false;
    const creator = (await this.metadata.read()).custom?.[CREATED_BY_SESSION_ID_KEY];
    if (typeof creator !== 'string' || creator === '') return false;
    return origins.some((origin) => origin.kind === 'peer_thread'
      ? origin.source.sessionId === creator
      : origin.kind === 'bridged_peer' && `${origin.source.hostId}:${origin.source.sessionId}` === creator);
  }
}

function threadInputOrigins(origin: PromptOrigin | undefined): PromptOrigin[] {
  if (origin === undefined) return [];
  if (origin.kind === 'merged') return origin.origins.flatMap((item) => threadInputOrigins(item));
  return steeringInputSource(origin) === 'thread' ? [origin] : [];
}

function originInputIdentity(origin: PromptOrigin | undefined): string {
  if (origin === undefined) return 'user';
  switch (origin.kind) {
    case 'task':
      return `task:${origin.taskId}:${origin.notificationId}:${origin.status}`;
    case 'agent_message':
      return `agent_message:${origin.messageId}`;
    case 'peer_thread':
      return `peer_thread:${origin.messageId}`;
    case 'bridged_peer':
      return `bridged_peer:${origin.messageId}`;
    case 'external_thread':
      return `external_thread:${origin.messageId}`;
    case 'room_message':
      return `room_message:${origin.roomId}:${origin.messageId}`;
    case 'branch_fold':
      return `branch_fold:${origin.foldId}`;
    case 'cron_job':
      return `cron_job:${origin.jobId}:${origin.coalescedCount}`;
    case 'cron_missed':
      return `cron_missed:${origin.count}`;
    case 'merged':
      return `merged:[${origin.origins.map(originInputIdentity).join(',')}]`;
    case 'system_trigger':
      return `system_trigger:${origin.name}`;
    default:
      return origin.kind;
  }
}

function hasUniqueOriginIdentity(origin: PromptOrigin | undefined): boolean {
  if (origin === undefined) return false;
  switch (origin.kind) {
    case 'task':
    case 'agent_message':
    case 'peer_thread':
    case 'bridged_peer':
    case 'external_thread':
    case 'room_message':
    case 'branch_fold':
      return true;
    case 'merged':
      return origin.origins.length > 0 && origin.origins.every(hasUniqueOriginIdentity);
    default:
      return false;
  }
}

function latestInputKeyForSource(
  history: readonly ContextMessage[],
  source: SteeringInputSource,
  turnId: number | undefined,
): string {
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index]!;
    if (message.role !== 'user' || isNonConversationalOrigin(message.origin)) continue;
    if (turnId !== undefined && message.source?.turnId !== undefined && message.source.turnId !== turnId) continue;
    if (!steeringInputSources(message.origin).has(source)) continue;
    if (message.id !== undefined) return `id:${message.id}|${originInputIdentity(message.origin)}`;
    if (hasUniqueOriginIdentity(message.origin)) return originInputIdentity(message.origin);
    return `idx:${index}|turn:${message.source?.turnId ?? ''}|${originInputIdentity(message.origin)}`;
  }
  return `turn:${turnId ?? ''}|source:${source}`;
}

function hasVisibleSameTriggerInstance(
  message: ContextMessage,
  logicalStepId: string,
  source: SteeringInputSource,
  inputKey: string,
  firedTriggers: readonly ModelSteeringTriggerKind[],
): boolean {
  if (message.origin?.kind !== 'injection') return false;
  const disclosure = message.origin.disclosure as ModelSteeringDisclosure | undefined;
  const instances = disclosure?.instances;
  if (!Array.isArray(instances)) return false;
  return instances.some(
    (entry) =>
      entry.logicalStepId === logicalStepId &&
      entry.source === source &&
      entry.inputKey === inputKey &&
      firedTriggers.every((trigger) => entry.triggers.includes(trigger)),
  );
}
