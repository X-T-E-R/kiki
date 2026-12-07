import { IInstantiationService, type ServicesAccessor } from '#/_base/di/instantiation';
import { markAsDisposed, trackDisposable } from '#/_base/di/lifecycle';
import { Emitter } from '#/_base/event';
import { IWorkAdmissionService } from '#/app/workAdmission/workAdmission';
import {
  registerScopedService,
  ScopeActivation,
} from '#/_base/di/scope';
import { abortable, linkAbortSignal } from '#/_base/utils/abort';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentContextInjectorService } from '#/agent/contextInjector/contextInjector';
import { IAgentGoalService } from '#/agent/goal/goal';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { IAgentProfileService, type ProfileBindingSnapshot } from '#/agent/profile/profile';
import { externalPermissionMode } from './externalPermission';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { assertResearchExecutor } from '#/agent/profile/executionRestriction';
import { IAgentStateService } from '#/agent/state/agentState';
import {
  type AgentExecutionStatus,
  type AgentExecutorAgentContext,
  agentExecutorBindingFingerprint,
  agentExecutorBindingMatches,
  IAgentExecutorRegistry,
  type AgentExecutorSession,
} from '#/app/agentExecutor/agentExecutor';
import { LifecycleScope } from '#/app/scopes';
import { Error2, ErrorCodes } from '#/errors';
import { createHooks } from '#/hooks';
import { ISessionDispatchService } from '#/session/dispatch/dispatch';
import { ISessionTodoService } from '#/session/todo/sessionTodo';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { ISessionExecutionControl } from '#/session/executionControl/executionControl';
import type { SessionWorktree } from '#/app/git/worktreeModel';
import type {
  AgentRunHandle,
  AgentRunRequest,
} from '#/session/subagent/subagent';

import { brokenOriginalResumeRefusal, IAgentExecutionService, type AgentExecutionRunContext, type AgentExecutionRunOptions, type ExternalSteerAttempt } from './execution';
import { ExecutorHintDelivery, ExecutorSessionUpdated, externalExecutorKey, externalStateForGeneration } from './externalExecutorOps';
import { ILocalSessionCatalog } from '#/app/agentExecutor/localSessionCatalog';
import { localSourceFromRef, type LocalExecutorSessionSource } from '#/app/agentExecutor/localSessionRef';
import { IFlagService } from '#/app/flag/flag';
import { LOCAL_SESSION_RESUME_FLAG } from '#/app/agentExecutor/flag';
import { externalPromptHints, externalStateHints, type ExternalPromptHint } from './externalPromptHints';
import { NativeAgentExecutorSession } from './nativeAgentExecutorSession';
import { acquireAgentActivityPermit } from './agentActivityPermit';
import type { RequestPermit } from '#/kosong/model/requestAdmission';
import { IAgentMemorySnapshot } from '#/app/memory/memorySnapshot';
import { withoutMemoryWorkset } from '#/app/memory/memoryProjection';
import { harnessCapabilities } from '#/app/agentExecutor/harnessMcp';
import { resolveExecutorPrompt } from '@kiki/agent-profiles/executorPrompt';

interface ActiveRun {
  readonly controller: AbortController;
  readonly unlink: () => void;
  readonly settled: Promise<void>;
  readonly resolveSettled: () => void;
  readonly startedAt: number;
  readonly admission?: boolean;
  admissionClaimed?: boolean;
  external?: boolean;
  turnId?: number;
}

function waitForExecutionRelease(control: ISessionExecutionControl, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => { subscription.dispose(); signal.removeEventListener('abort', aborted); };
    const aborted = (): void => { cleanup(); reject(signal.reason); };
    const released = (): void => { if (!control.isHeld()) { cleanup(); resolve(); } };
    const subscription = control.onDidChange(released);
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
    else released();
  });
}

export class AgentExecutionService implements IAgentExecutionService {
  declare readonly _serviceBrand: undefined;

  readonly hooks = createHooks<{ onWillRun: AgentExecutionRunContext }, 'onWillRun'>([
    'onWillRun',
  ]);

  private readonly statusChanged = new Emitter<AgentExecutionStatus>();
  readonly onDidChangeStatus = this.statusChanged.event;
  private readonly agent: AgentExecutorAgentContext;
  private readonly runs = new Set<ActiveRun>();
  private readonly deliveredHints = new Set<string>();
  private session: AgentExecutorSession | undefined;
  private sessionBindingKey: string | undefined;
  private broken: unknown;
  private externalCleanupFailure: { readonly error: unknown } | undefined;
  private cancelling = false;
  private shuttingDown = false;
  private shutdownCompleted = false;
  private shutdownFailed = false;
  private shutdownPromise: Promise<void> | undefined;

  constructor(
    @IInstantiationService instantiation: IInstantiationService,
    @IAgentScopeContext private readonly scope: IAgentScopeContext,
    @ISessionDispatchService private readonly dispatch: ISessionDispatchService,
    @IAgentProfileService private readonly profile: IAgentProfileService,
    @IAgentExecutorRegistry private readonly executors: IAgentExecutorRegistry,
    @IAgentStateService states: IAgentStateService,
    @IAgentLoopService private readonly loop: IAgentLoopService,
    @IAgentPromptService private readonly prompt: IAgentPromptService,
    @IWorkAdmissionService private readonly workAdmission: IWorkAdmissionService,
  ) {
    trackDisposable(this);
    states.contributeState(externalExecutorKey);
    const accessor: ServicesAccessor = {
      get: (id) => instantiation.invokeFunction((services) => services.get(id)),
    };
    this.agent = { id: scope.agentId, accessor };
  }

  async run(request: AgentRunRequest, options: AgentExecutionRunOptions): Promise<AgentRunHandle> {
    const admission = this.workAdmission.acquire('agent-run');
    try {
      const handle = await admission.run(() => this.runAdmitted(request, options));
      admission.hold(handle.completion);
      return handle;
    } finally { admission.dispose(); }
  }

  private async runAdmitted(
    request: AgentRunRequest,
    { promptAdmissionSignal, ...options }: AgentExecutionRunOptions,
  ): Promise<AgentRunHandle> {
    if (this.shuttingDown) {
      throw new Error2(ErrorCodes.INTERNAL, `Agent executor "${this.agent.id}" is shutting down`);
    }
    options.signal.throwIfAborted();
    const control = this.agent.accessor.get(ISessionExecutionControl);
    if (control.isHeld()) await control.ready();
    const settlingNativeLaunch = control.isPausing() && this.scope.parentAgentId !== undefined &&
      options.parentReceiptManaged === true && options.capacityReservation !== undefined &&
      (this.profile.data().executorId ?? 'native') === 'native';
    if (control.isHeld() && !settlingNativeLaunch) await waitForExecutionRelease(control, options.signal);
    options.signal.throwIfAborted();
    const admission = options.capacityReservation === undefined && promptAdmissionSignal !== undefined && !promptAdmissionSignal.aborted
      ? [...this.runs].find(run => run.admission === true && run.controller.signal === promptAdmissionSignal && run.admissionClaimed !== true)
      : undefined;
    if ([...this.runs].some(run => run.admission !== true && (run.external === true || admission !== undefined))) {
      throw new Error2(ErrorCodes.AGENT_ALREADY_RUNNING, `Agent instance "${this.agent.id}" is already starting or running`, {
        details: { agentId: this.agent.id },
      });
    }
    if (promptAdmissionSignal !== undefined && this.externalCleanupFailure !== undefined) throw this.externalCleanupFailure.error;
    const external = (this.profile.data().executorId ?? 'native') !== 'native';
    const release = this.dispatch.reserveExecution(this.agent.id, this.scope.parentAgentId, options.capacityReservation, admission !== undefined);
    if (admission !== undefined) admission.admissionClaimed = true;
    let activityPermit: RequestPermit | undefined;
    const controller = new AbortController();
    let resolveSettled = (): void => {};
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const active: ActiveRun = {
      external,
      controller,
      unlink: linkAbortSignal(options.signal, controller),
      settled,
      resolveSettled: () => { activityPermit?.release(); release(); resolveSettled(); },
      startedAt: admission?.startedAt ?? Date.now(),
    };
    this.runs.add(active);
    this.cancelling = false;
    this.statusChanged.fire(this.status());
    const afterStartCallbacks: Array<() => Promise<void>> = [];
    const runContext: AgentExecutionRunContext = {
      signal: controller.signal,
      request,
      replaceRequest: (replacement) => {
        runContext.request = replacement;
      },
      afterStart: (callback) => {
        afterStartCallbacks.push(callback);
      },
    };
    let hints: ExternalPromptHint[] = [];
    let session: AgentExecutorSession | undefined;
    try {
      await this.hooks.onWillRun.run(runContext);
      controller.signal.throwIfAborted();
      await this.profile.preparePromptConfiguration();
      const preparedBinding = this.profile.data();
      active.external = (preparedBinding.executorId ?? 'native') !== 'native';
      assertResearchExecutor(preparedBinding.executionRestriction, preparedBinding.executorId ?? 'native');
      activityPermit = await acquireAgentActivityPermit(this.agent.accessor, controller.signal, () => {
        if (this.cancelling || controller.signal.aborted) return 'cancelling';
        if (this.loop.status().finalizing) return 'finalizing';
        return active.turnId === undefined ? 'starting' : 'running';
      });
      controller.signal.throwIfAborted();
      let outbound = runContext.request ?? request;
      const binding = this.profile.data();
      const executorId = binding.executorId ?? 'native';
      const negotiated = executorId === 'native'
        ? undefined
        : this.executors.lastNegotiated?.(executorId) as { readonly slashCommands?: readonly string[] } | undefined;
      const nativeCompact = outbound.kind === 'prompt' &&
        (outbound.prompt.trim() === '/compact' || outbound.prompt.trim().startsWith('/compact ')) &&
        (negotiated?.slashCommands?.some((command) => command === '/compact' || command === 'compact') === true);
      const usesContextHooks = binding.kikiContext?.includes('hooks') === true && binding.executorId !== 'grok-acp';
      if (binding.execution === undefined && executorId !== 'native' && outbound.kind !== 'retry' && !usesContextHooks && !nativeCompact) {
        await this.agent.accessor.get(IAgentContextInjectorService).reconcileAllAtSafeBoundary();
        const todos = this.agent.accessor.get(ISessionTodoService);
        hints = [
          ...externalPromptHints(this.agent.accessor.get(IAgentContextMemoryService).get().map(withoutMemoryWorkset), this.deliveredHints,
            resolveExecutorPrompt(binding.executorPrompt, executorId).include.includes('workspace_info')),
          ...externalStateHints({
            todos: todos.getTodos(this.agent.id),
            notes: todos.getNotes(this.agent.id).notes,
            goal: this.scope.agentId === 'main'
              ? this.agent.accessor.get(IAgentGoalService).getGoal().goal : null,
          }),
        ];
        const deliverable = hints.filter((hint) => hint.text.length > 0);
        if (deliverable.length > 0) outbound = { ...outbound, prompt: [
          ...deliverable.map((hint) => `[Kiki ${hint.origin}]\n${hint.text}`), outbound.prompt,
        ].join('\n\n') };
      }
      const memoryAllowed = harnessCapabilities(binding).context?.includes('memory') === true ||
        resolveExecutorPrompt(binding.executorPrompt, executorId).include.includes('memory_snapshot');
      if (executorId !== 'native' && outbound.kind !== 'retry' && memoryAllowed && !nativeCompact) {
        const memory = this.agent.accessor.get(IAgentMemorySnapshot);
        const inbound = runContext.request ?? request;
        await memory.refreshIfDirty(inbound.kind === 'retry' ? undefined : inbound.prompt);
        const projection = await memory.get();
        if (projection.startsWith('<memory-workset')) {
          hints.push({ origin: 'memory_workset', text: projection });
          outbound = { ...outbound, prompt: `${projection}\n\n${outbound.prompt}` };
        }
      }
      controller.signal.throwIfAborted();
      if (settlingNativeLaunch && (this.profile.data().executorId ?? 'native') !== 'native' && control.isHeld()) {
        await waitForExecutionRelease(control, controller.signal);
      }
      session = await this.resolveSession();
      controller.signal.throwIfAborted();
      this.broken = undefined;
      this.externalCleanupFailure = undefined;
      if ((binding.executorId ?? 'native') !== 'native') await options.onBeforeExternalRun?.();
      const handle = await session.run(outbound, { ...options, signal: controller.signal });
      active.turnId = handle.turn.id;
      this.statusChanged.fire(this.status());
      void handle.completion.then(
        () => { this.finishRunWhenSettled(active, session); },
        (error: unknown) => {
          if (this.isFailedExternalRun(session, active)) {
            void this.finishFailedExternalRun(active, session, error);
          } else {
            this.finishRunWhenSettled(active, session);
          }
        },
      );
      for (const hint of hints) {
        const delivered = hint.text.length > 0;
        if (delivered && hint.id !== undefined) this.deliveredHints.add(hint.id);
        void this.agent.accessor.get(IEventDispatcher).dispatch(new ExecutorHintDelivery({
          executorId: this.profile.data().executorId, turnId: handle.turn.id, origin: hint.origin,
          method: delivered ? 'next_turn_preamble' : 'undelivered',
          status: delivered ? 'delivered' : 'undelivered',
        })).catch(() => undefined);
      }
      await Promise.allSettled(afterStartCallbacks.map(async (callback) => { await callback(); }));
      return handle;
    } catch (error) {
      for (const hint of hints) void this.agent.accessor.get(IEventDispatcher).dispatch(new ExecutorHintDelivery({
        executorId: this.profile.data().executorId, origin: hint.origin,
        method: 'undelivered', status: 'undelivered',
      })).catch(() => undefined);
      if (this.isFailedExternalRun(session, active)) await this.cleanupFailedExternalSession(session, error);
      this.finishRun(active);
      throw error;
    }
  }

  trackPromptRun(completion: Promise<unknown>, signal: AbortSignal): AbortSignal {
    if (this.shuttingDown) {
      throw new Error2(ErrorCodes.INTERNAL, `Agent executor "${this.agent.id}" is shutting down`);
    }
    if (this.broken !== undefined) {
      throw this.broken instanceof Error
        ? this.broken
        : new Error2(ErrorCodes.INTERNAL, `Agent executor "${this.agent.id}" is broken`, { cause: this.broken });
    }
    signal.throwIfAborted();
    const release = this.dispatch.reserveTurnExecution(this.agent.id, this.scope.parentAgentId);
    const controller = new AbortController();
    let resolveSettled = (): void => {};
    const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });
    const loop = this.loop;
    const active: ActiveRun = {
      admission: true,
      controller,
      unlink: linkAbortSignal(signal, controller),
      settled,
      resolveSettled: () => { release(); resolveSettled(); },
      startedAt: Date.now(),
      get turnId() { return loop.status().activeTurnId; },
    };
    this.runs.add(active);
    this.cancelling = false;
    this.statusChanged.fire(this.status());
    void completion.then(() => this.finishRun(active), () => this.finishRun(active));
    return controller.signal;
  }

  status(): AgentExecutionStatus {
    if (this.runs.size > 0) {
      const runs = [...this.runs];
      const turnId = runs.find((run) => run.turnId !== undefined)?.turnId;
      const startedAt = Math.min(...runs.map((run) => run.startedAt));
      if (this.cancelling || runs.every((run) => run.controller.signal.aborted)) {
        return { state: 'cancelling', turnId, startedAt };
      }
      return turnId === undefined ? { state: 'starting', startedAt } : { state: 'running', turnId, startedAt };
    }
    if (this.shuttingDown) {
      if (this.shutdownCompleted) return { state: 'closed' };
      if (this.shutdownFailed) return { state: 'broken' };
      return { state: 'cancelling' };
    }
    if (this.broken !== undefined) return { state: 'broken' };
    return this.session?.status() ?? { state: 'idle' };
  }

  canResumeBrokenOriginal(): boolean {
    if (this.broken !== undefined || this.shuttingDown || this.runs.size > 0) return false;
    return this.session?.canResumeBrokenOriginal?.() === true;
  }

  canRetryBrokenExecution(): boolean {
    return !this.shuttingDown && this.runs.size === 0 && this.broken !== undefined &&
      this.session === undefined && (this.profile.data().executorId ?? 'native') !== 'native';
  }

  waitForSteerBoundary(turnId: number): Promise<boolean> {
    const status = this.status();
    if (status.state !== 'running' || status.turnId !== turnId) return Promise.resolve(false);
    return this.session?.waitForSteerBoundary?.(turnId) ?? Promise.resolve(true);
  }

  steer(
    message: ContextMessage,
    trailingMessages?: readonly ContextMessage[],
    attempt?: ExternalSteerAttempt,
  ): Promise<boolean | 'unknown'> {
    if (this.status().state !== 'running') return Promise.resolve(false);
    return this.session?.steer?.(message, trailingMessages, attempt) ?? Promise.resolve(false);
  }

  cancel(reason?: unknown): boolean {
    let cancelled = false;
    if (this.runs.size > 0) this.cancelling = true;
    for (const run of this.runs) {
      if (!run.controller.signal.aborted) {
        run.controller.abort(reason);
        cancelled = true;
      }
    }
    const sessionCancelled = this.session?.cancel(reason) === true;
    if (cancelled || sessionCancelled) this.statusChanged.fire(this.status());
    return sessionCancelled || cancelled;
  }

  async settled(): Promise<void> {
    for (;;) {
      const pending = [...this.runs].map((run) => run.settled);
      if (pending.length === 0) break;
      await Promise.all(pending);
    }
    await this.session?.settled();
  }

  shutdown(reason?: unknown): Promise<void> {
    if (this.shutdownPromise !== undefined) return this.shutdownPromise;
    this.shuttingDown = true;
    this.shutdownPromise = this.shutdownSession(reason);
    return this.shutdownPromise;
  }

  async dispose(): Promise<void> {
    try {
      await this.shutdown(new Error('Agent execution service disposed'));
    } finally {
      this.statusChanged.dispose();
      markAsDisposed(this);
    }
  }

  private async shutdownSession(reason?: unknown): Promise<void> {
    const session = this.session;
    try {
      this.cancel(reason);
      await Promise.all([this.settled(), session?.shutdown(reason)]);
      if (this.session !== session) await this.session?.shutdown(reason);
      this.session = undefined;
      this.sessionBindingKey = undefined;
      this.shutdownCompleted = true;
    } catch (error) {
      this.shutdownFailed = true;
      if (this.broken === undefined) this.broken = error;
      throw error;
    } finally {
      this.statusChanged.fire(this.status());
    }
  }

  async attachLocalSession(source: LocalExecutorSessionSource): Promise<void> {
    if (!this.agent.accessor.get(IFlagService).enabled(LOCAL_SESSION_RESUME_FLAG)) {
      throw new Error2(ErrorCodes.CONFIG_INVALID, 'Local session continuation is disabled');
    }
    if (this.session !== undefined || this.runs.size > 0 || this.shuttingDown) {
      throw new Error2(ErrorCodes.CONFIG_INVALID, 'Local session attachment requires a new idle agent');
    }
    await this.profile.preparePromptConfiguration();
    const binding = this.profile.data();
    const state = this.agent.accessor.get(IAgentStateService).get(externalExecutorKey);
    if (state.sessionRef !== undefined || binding.executorId !== source.executorId) {
      throw new Error2(ErrorCodes.CONFIG_INVALID, 'Local session does not match the bound executor');
    }
    const catalog = this.agent.accessor.get(ILocalSessionCatalog);
    const detail = await catalog.get(source.executorId, source.localId);
    if (detail === undefined || !detail.summary.resume.supported || detail.summary.externalId !== source.externalId ||
        detail.summary.engine !== source.engine || detail.summary.sourceHome !== source.home) {
      throw new Error2(ErrorCodes.CONFIG_INVALID, 'Local session source is unavailable or cannot be resumed');
    }
    await this.agent.accessor.get(IEventDispatcher).dispatch(new ExecutorSessionUpdated({
      executionGeneration: binding.execution?.generation,
      executorId: source.executorId,
      descriptorRevision: binding.executorDescriptorRevision!,
      bindingFingerprint: agentExecutorBindingFingerprint(binding),
      sessionEpoch: 1,
      sessionRef: { executorId: source.executorId, version: 1, ref: {
        [binding.executorProtocol === 'codex-app-server' ? 'threadId' : 'sessionId']: source.externalId,
        localSource: source,
      } },
    }));
  }

  async waitForPromptRun(signal: AbortSignal): Promise<void> {
    for (;;) {
      signal.throwIfAborted();
      if (this.externalCleanupFailure !== undefined) throw this.externalCleanupFailure.error;
      const active = [...this.runs].find(run => run.external === true);
      if (active === undefined) return;
      await abortable(active.settled, signal);
    }
  }

  private async resolveSession(): Promise<AgentExecutorSession> {
    await this.profile.preparePromptConfiguration();
    const data = this.profile.data();
    const executorId = data.executorId ?? 'native';
    const prior = externalStateForGeneration(this.agent.accessor.get(IAgentStateService).get(externalExecutorKey), data.execution?.generation);
    const source = localSourceFromRef(prior.sessionRef?.ref);
    if (source !== undefined && (source.executorId !== executorId ||
        !agentExecutorBindingMatches(data, prior.bindingFingerprint) ||
        source.home !== await this.agent.accessor.get(ILocalSessionCatalog).sourceHome(executorId))) {
      throw new Error2(ErrorCodes.CONFIG_INVALID, 'Imported local session executor binding fingerprint or source home changed');
    }
    const binding = { ...data, systemPrompt: executorId === 'native'
      ? this.profile.getSystemPrompt() : data.systemPrompt };
    assertResearchExecutor(binding.executionRestriction, executorId);
    const descriptor = this.executors.get?.(executorId);
    const worktree = executorId === 'native' ? undefined : (await this.agent.accessor.get(ISessionMetadata).read()).worktree;
    const externalContext = descriptor === undefined ? undefined : { agent: this.agent, binding, descriptor, worktree };
    const modeKey = descriptor?.permission?.via === 'argv' && externalContext !== undefined
      ? `:permission:${externalPermissionMode(externalContext) ?? 'vendor'}` : '';
    const bindingKey = executorId === 'native' ? 'native'
      : `${agentExecutorBindingFingerprint(binding)}${modeKey}`;
    await this.disposeBrokenExternalSession();
    if (this.session !== undefined && this.sessionBindingKey !== bindingKey) {
      const status = this.session.status();
      if (status.state === 'broken') throw brokenOriginalResumeRefusal(this.agent.id);
      if (status.state !== 'idle') {
        throw new Error2(
          ErrorCodes.CONFIG_INVALID,
          `Agent executor binding cannot change while the executor session is ${status.state}`,
        );
      }
      await this.session.settled();
      await this.session.shutdown(new Error('Agent executor binding changed'));
      this.session = undefined;
      this.sessionBindingKey = undefined;
    }
    if (this.session !== undefined) {
      const status = this.session.status();
      if (status.state === 'broken') {
        if (this.session.canResumeBrokenOriginal?.() !== true) throw brokenOriginalResumeRefusal(this.agent.id);
        this.session.updateBinding?.(binding);
        return this.session;
      }
      if (status.state !== 'idle' && executorId !== 'native') {
        throw new Error2(ErrorCodes.CONFIG_INVALID, 'External executor binding cannot change during a turn');
      }
      this.session.updateBinding?.(binding);
      return this.session;
    }
    try {
      if (executorId === 'native') {
        this.session = new NativeAgentExecutorSession(this.agent, this.loop, this.prompt);
      } else {
        this.session = await this.createExternalSession(binding, executorId, worktree);
      }
      this.sessionBindingKey = bindingKey;
      return this.session;
    } catch (error) {
      this.broken = error;
      throw error;
    }
  }

  private isFailedExternalRun(session: AgentExecutorSession | undefined, active: ActiveRun): session is AgentExecutorSession {
    return session !== undefined && !active.controller.signal.aborted &&
      this.session === session && this.sessionBindingKey !== undefined && this.sessionBindingKey !== 'native';
  }

  private async finishFailedExternalRun(active: ActiveRun, session: AgentExecutorSession, error: unknown): Promise<void> {
    await this.cleanupFailedExternalSession(session, error);
    this.finishRunWhenSettled(active, session);
  }

  private async cleanupFailedExternalSession(session: AgentExecutorSession, error: unknown): Promise<boolean> {
    if (session.canResumeBrokenOriginal !== undefined && session.canRetryBrokenConstruction?.() !== true) return true;
    if (this.broken === undefined) this.broken = error;
    if (this.session !== session || this.sessionBindingKey === 'native') return true;
    try {
      await session.shutdown(error);
    } catch (cleanupError) {
      this.externalCleanupFailure ??= { error: cleanupError };
      return false;
    }
    if (this.session === session) {
      this.session = undefined;
      this.sessionBindingKey = undefined;
    }
    return true;
  }

  private async disposeBrokenExternalSession(): Promise<void> {
    const session = this.session;
    if (session === undefined || this.sessionBindingKey === 'native' ||
        (session.canResumeBrokenOriginal !== undefined && session.canRetryBrokenConstruction?.() !== true) ||
        (session.status().state !== 'broken' && this.broken === undefined)) return;
    await session.settled();
    const reason = this.broken ?? new Error('External executor session failed before explicit resume');
    if (!(await this.cleanupFailedExternalSession(session, reason))) {
      throw reason instanceof Error ? reason : new Error('External executor session cleanup failed', { cause: reason });
    }
  }

  private async createExternalSession(
    binding: ProfileBindingSnapshot,
    executorId: string,
    worktree: SessionWorktree | undefined,
  ): Promise<AgentExecutorSession> {
    const launch = binding.executorLaunch;
    const resolved = launch !== undefined && this.executors.resolveScheduled !== undefined
      ? await this.executors.resolveScheduled(executorId, launch, binding.executorOptions)
      : await this.executors.resolveExecutable(executorId, binding.executorOptions);
    if (this.shuttingDown) {
      throw new Error2(ErrorCodes.INTERNAL, `Agent executor "${this.agent.id}" is shutting down`);
    }
    if (binding.executorProtocol !== resolved.descriptor.protocol) {
      throw new Error2(
        ErrorCodes.CONFIG_INVALID,
        binding.executorProtocol === undefined
          ? `Executor protocol for "${executorId}" is missing from the bound agent profile`
          : `Executor protocol for "${executorId}" changed after the agent profile was bound`,
      );
    }
    if (binding.executorDescriptorRevision !== resolved.descriptor.revision) {
      throw new Error2(
        ErrorCodes.CONFIG_INVALID,
        binding.executorDescriptorRevision === undefined
          ? `Executor descriptor revision for "${executorId}" is missing from the bound agent profile`
          : `Executor descriptor for "${executorId}" changed after the agent profile was bound`,
      );
    }
    if (resolved.provider === undefined) {
      throw new Error2(
        ErrorCodes.CONFIG_INVALID,
        `External executor "${executorId}" is unsupported because protocol "${resolved.descriptor.protocol}" has no registered provider`,
      );
    }
    return resolved.provider.create({
      agent: this.agent,
      descriptor: resolved.descriptor,
      binding,
      worktree,
    });
  }

  private finishRunWhenSettled(active: ActiveRun, session: AgentExecutorSession | undefined): void {
    if (session === undefined || session instanceof NativeAgentExecutorSession) {
      this.finishRun(active);
      return;
    }
    void session.settled().then(() => this.finishRun(active), (error: unknown) => {
      this.externalCleanupFailure ??= { error };
      this.broken ??= error;
      this.finishRun(active);
    });
  }

  private finishRun(active: ActiveRun): void {
    if (!this.runs.delete(active)) return;
    active.unlink();
    active.resolveSettled();
    if (this.runs.size === 0) this.cancelling = false;
    this.statusChanged.fire(this.status());
  }
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentExecutionService,
  AgentExecutionService,
  ScopeActivation.OnScopeCreated,
  'agentExecution',
);
