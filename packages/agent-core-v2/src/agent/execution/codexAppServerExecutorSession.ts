import { createControlledPromise } from '@antfu/utils';
import { abortError } from '#/_base/utils/abort';
import {
  CodexAppServerClient,
  CodexClientError,
  CodexRemoteError,
  codexUsageLimitResetAt,
  type CodexNotification,
  type CodexRateLimitSnapshot,
  type CodexRequestObserver,
  type CodexServerRequest,
  type CodexServerRequestResponder,
  type CodexThreadResult,
  type CodexTurnHandle,
  type CodexTurnCompletion,
  type HostProcessServiceLike,
  type NormalizedExecutorEvent,
} from '@kiki/codex-client';

import { resolvePromptDelivery } from '#/app/agentExecutor/capabilities';
import { recordNegotiatedSnapshot } from './negotiatedSnapshot';
import { codexAuthObservation, recordExecutorAuth } from './executorAuth';
import type { HarnessMcpLease } from '#/app/agentExecutor/harnessMcp';
import { acquireHarnessMcp, codexHarnessMcpProcess } from './harnessMcpLease';
import { CODEX_ACCOUNT_MODEL_PROVIDER, harnessAccountProcess } from './harnessAccountProcess';
import { codexAttachments, externalAttachments } from './externalAttachments';
import { executorLaunchArgs, executorProcessOptions } from '#/app/agentExecutor/executorOverrides';
import { wrapWindowsNodeShims } from '#/app/agentExecutor/windowsNodeShim';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import {
  agentExecutorBindingFingerprint,
  agentExecutorBindingMatches,
  type AgentExecutionStatus,
  type AgentExecutorContext,
  type AgentExecutorSession,
  type ExternalSteerAttempt,
} from '#/app/agentExecutor/agentExecutor';
import type { IDisposable } from '#/_base/di/lifecycle';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { isUndoAnchorOrigin } from '#/agent/contextMemory/conversationTime';
import { IAgentConversationUndoParticipantRegistry } from '#/agent/contextMemory/conversationUndoParticipants';
import type { PromptOrigin } from '#/agent/contextMemory/types';
import type { Turn, TurnResult } from '#/agent/loop/loop';
import { turnKey } from '#/agent/loop/turnOps';
import { IAgentRuntimeService, inspectAgentWorkspaceRoots } from '#/agent/runtimeBinding/agentRuntime';
import { IAgentStateService } from '#/agent/state/agentState';
import { Error2, ErrorCodes } from '#/errors';
import { createHooks } from '#/hooks';
import type { TokenUsage } from '#/kosong/contract/usage';
import { ISessionApprovalService } from '#/session/approval/approval';
import { ISessionInteractionService, isInteractionCancellation } from '#/session/interaction/interaction';
import {
  ISessionQuestionService,
  type QuestionAnswers,
  type QuestionResult,
} from '#/session/question/question';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import type {
  AgentRunHandle,
  AgentRunRequest,
  RunAgentOptions,
} from '#/session/subagent/subagent';
import type { RuntimeWorkspaceRoots } from '#/runtime/runtime';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { IWireService } from '#/wire/wire';

import { buildHandoff } from './acpAgentExecutorSession';
import { acpFormFields, acpFormResponse } from './acpElicitation';
import { assertExternalPermissionSupport, externalPermissionMode } from './externalPermission';
import type { AcpElicitationRequest } from '@kiki/acp-client';
import {
  ExecutorSessionUpdated,
  externalExecutorKey,
  externalStateForGeneration,
  type ExecutorLossCode,
  type ExecutorResumeMode,
} from './externalExecutorOps';
import {
  ExternalTurnRecorder,
  resolveExternalModelProvider,
} from './externalTurnRecorder';
import { normalizeExternalExecutorError } from './externalUsageLimitParser';
import { prepareCodexShadowHome, resolveSharedCodexHome } from './codexHomeOverlay';
import { readCodexTurnHistory, rewindCodexThread, type CodexRewindClient } from './codexUndoParticipant';
import { ILogService } from '#/_base/log/log';

interface CodexClientLike extends CodexRewindClient {
  status(): ReturnType<CodexAppServerClient['status']>;
  rateLimits?(): CodexRateLimitSnapshot | undefined;
  stderrTail?(): string;
  connect(signal?: AbortSignal): Promise<void>;
  startThread(params: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<CodexThreadResult>;
  resumeThread(params: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<CodexThreadResult>;
  startTurn(
    params: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
    onEvent: (event: NormalizedExecutorEvent) => void | Promise<void>,
    onDeliveryAttempt?: () => void,
  ): Promise<CodexTurnHandle>;
  request(method: string, params: unknown, signal?: AbortSignal, observer?: CodexRequestObserver): Promise<unknown>;
  shutdown(reason?: unknown): Promise<void>;
}

const CODEX_DEFINITE_REFUSAL_CODES = new Set<number>([-32601, -32600, -32602]);

function isDefiniteCodexRefusal(error: unknown): boolean {
  return error instanceof CodexRemoteError && CODEX_DEFINITE_REFUSAL_CODES.has(error.remoteCode);
}

interface MutableExternalTurn extends Turn {
  state: NonNullable<Turn['state']>;
}

interface ActiveCodexTurn {
  readonly turn: MutableExternalTurn;
  readonly recorder: ExternalTurnRecorder;
  readonly handle: CodexTurnHandle;
  readonly completion: Promise<{ readonly summary: string; readonly usage?: TokenUsage }>;
}

interface OpenedThread {
  readonly threadId: string;
  readonly mode: ExecutorResumeMode;
  readonly actualModel?: string;
  readonly modelProvider?: string;
  readonly approvalPolicy?: CodexThreadResult['approvalPolicy'];
  readonly sandbox?: CodexThreadResult['sandbox'];
  readonly handoff?: { readonly text: string; readonly truncated: boolean };
}

interface PermissionContext {
  readonly turn: MutableExternalTurn;
  readonly recorder: ExternalTurnRecorder;
  readonly signal: AbortSignal;
}

const HANDOFF_BEGIN = '--- BEGIN KIKI PRIOR TRANSCRIPT HANDOFF ---';
const HANDOFF_END = '--- END KIKI PRIOR TRANSCRIPT HANDOFF ---';

const DEFAULT_CODEX_STARTUP_TIMEOUT_MS = 60_000;
const DEFAULT_CODEX_REQUEST_TIMEOUT_MS = 60_000;

export class CodexAppServerExecutorSession implements AgentExecutorSession {
  readonly hooks = createHooks<{ onWillRun: { signal: AbortSignal } }, 'onWillRun'>([
    'onWillRun',
  ]);

  readonly #runtimeLease;
  readonly #createClient: () => CodexClientLike;
  #client: CodexClientLike;
  #kikiToolsApproved = false;
  readonly #states: IAgentStateService;
  readonly #dispatcher: IEventDispatcher;
  readonly #workspace: RuntimeWorkspaceRoots;
  readonly #memory: IAgentContextMemoryService;
  readonly #interaction: ISessionInteractionService;
  #threadId: string | undefined;
  #vendorApprovalPolicy: CodexThreadResult['approvalPolicy'];
  #vendorSandbox: CodexThreadResult['sandbox'];
  #approvalRestore: { readonly threadId: string; readonly policy: NonNullable<CodexThreadResult['approvalPolicy']>; readonly sandbox?: CodexThreadResult['sandbox'] } | undefined;
  #active: ActiveCodexTurn | undefined;
  #permissionContext: PermissionContext | undefined;
  #settled: Promise<void> = Promise.resolve();
  #authUpdates: Promise<void> = Promise.resolve();
  #nextReservedTurnId: number | undefined;
  #shutdown = false;
  #harnessMcp: HarnessMcpLease | undefined;

  constructor(
    private context: AgentExecutorContext,
    clientFactory: (
      processService: HostProcessServiceLike,
      onServerRequest: (
        request: CodexServerRequest,
        responder: CodexServerRequestResponder,
        signal: AbortSignal,
      ) => Promise<void>,
      onNotification: (notification: CodexNotification) => void,
    ) => CodexClientLike = (processService, onServerRequest, onNotification) =>
      new CodexAppServerClient(
        processService,
        {
          id: context.descriptor.id,
          command: requiredCommand(context),
          commandArgsPrefix: context.descriptor.launchArgs,
          args: executorLaunchArgs(context.descriptor, context.descriptor.args),
          ...executorProcessOptions(context.descriptor, processService.redactDiagnostic),
          startupTimeoutMs: context.descriptor.startupTimeoutMs ?? DEFAULT_CODEX_STARTUP_TIMEOUT_MS,
          requestTimeoutMs: DEFAULT_CODEX_REQUEST_TIMEOUT_MS,
          shutdownGraceMs: context.descriptor.shutdownGraceMs,
          clientName: 'kiki-agent-core-v2',
        },
        { onServerRequest, onNotification },
      ),
  ) {
    const runtime = context.agent.accessor.get(IAgentRuntimeService);
    this.#runtimeLease = runtime.acquire(['process']);
    const processService = this.#runtimeLease.runtime.process;
    if (processService === undefined) {
      this.#runtimeLease.dispose();
      throw new Error2(
        ErrorCodes.CONFIG_INVALID,
        `Runtime for external executor "${context.descriptor.id}" has no process service`,
      );
    }
    this.#states = context.agent.accessor.get(IAgentStateService);
    this.#dispatcher = context.agent.accessor.get(IEventDispatcher);
    this.#workspace = inspectAgentWorkspaceRoots(
      runtime,
      context.agent.accessor.get(ISessionWorkspaceContext),
    );
    this.#memory = context.agent.accessor.get(IAgentContextMemoryService);
    this.#interaction = context.agent.accessor.get(ISessionInteractionService);
    const processes = codexHarnessMcpProcess(wrapWindowsNodeShims(processService, this.#runtimeLease.runtime.fs,
      () => context.agent.accessor.get(IBootstrapService)), () => this.#harnessMcp, () => this.#kikiToolsApproved);
    this.#createClient = () => {
      const launchedContext = this.context;
      const cwd = this.#roots().workDir;
      return clientFactory(harnessAccountProcess(processes, launchedContext, this.#runtimeLease.runtime.identity.runtimeId).processes,
        (request, responder, signal) => this.#handleServerRequest(request, responder, signal),
        (notification) => {
          if (launchedContext.descriptor.instance?.configuration.kind === 'plugin_account') return;
          const auth = codexAuthObservation(notification);
          if (auth === undefined) return;
          this.#authUpdates = this.#authUpdates.then(() => recordExecutorAuth(launchedContext, cwd, auth));
          void this.#authUpdates.catch(() => undefined);
        });
    };
    this.#client = this.#createClient();
    this.#undoParticipant = context.agent.accessor.get(IAgentConversationUndoParticipantRegistry).register({
      id: 'codex-app-server',
      reconcileAfterUndo: () => this.#reconcileAfterUndo(),
    });
  }

  readonly #undoParticipant: IDisposable;

  async #prepareHome(): Promise<void> {
    const descriptor = this.context.descriptor;
    if (this.#runtimeLease.runtime.identity.runtimeId !== 'local' ||
        descriptor.instance?.configuration.kind === 'plugin_account') return;
    const home = executorProcessOptions(descriptor).env?.['CODEX_HOME'] ?? descriptor.homeDir;
    if (!home) return;
    const bootstrap = this.context.agent.accessor.get(IBootstrapService);
    await prepareCodexShadowHome({
      shadowHomePath: home,
      sharedHomePath: resolveSharedCodexHome(bootstrap.osHomeDir, bootstrap.getEnv('CODEX_HOME'), home),
      onWarn: (message, details) => this.context.agent.accessor.get(ILogService).warn(message, details),
    });
  }

  async #reconcileAfterUndo(signal?: AbortSignal): Promise<void> {
    await this.settled();
    const state = externalStateForGeneration(this.#states.get(externalExecutorKey), this.context.binding.execution?.generation);
    const threadId = threadIdFromState(state.sessionRef);
    if (threadId === undefined || !agentExecutorBindingMatches(this.context.binding, state.bindingFingerprint)) return;
    const ref = state.sessionRef!.ref;
    const pending = ref['kikiPendingUndoCount'];
    if (typeof pending !== 'number' || pending === 0) return;
    const baseTurns = ref['kikiThreadBaseTurns'];
    const savedModel = ref['kikiThreadModel'];
    const savedProvider = ref['kikiThreadModelProvider'];
    const rewound = await rewindCodexThread({
      client: this.#client, threadId, recordedTurns: readCodexTurnHistory(state.sessionRef), undoCount: pending,
      journal: () => this.context.agent.accessor.get(IWireService).readJournal({ signal }),
      baseTurnCount: typeof baseTurns === 'number' ? baseTurns : undefined,
      cwd: this.#roots().workDir,
      model: this.context.binding.modelAlias ?? (typeof savedModel === 'string' ? savedModel : undefined),
      modelProvider: this.#accountModelProvider() ?? (typeof savedProvider === 'string' ? savedProvider : undefined),
      instructions: this.#instructions(), signal,
    });
    const restore = this.#approvalRestore ?? codexApprovalRestore(state.sessionRef);
    this.#approvalRestore = rewound.threadId === undefined || restore === undefined
      ? undefined : { ...restore, threadId: rewound.threadId };
    const sessionRef = {
      executorId: this.context.descriptor.id, version: 1,
      ref: { ...ref, threadId: rewound.threadId,
        localSource: undefined, kikiPermissionRestore: this.#approvalRestore,
        kikiPendingUndoCount: undefined,
        kikiTurnHistory: rewound.survivingTurns,
        kikiThreadBaseTurns: rewound.baseTurnCount,
        kikiThreadModel: rewound.model, kikiThreadModelProvider: rewound.modelProvider },
    };
    await this.#dispatcher.dispatch(new ExecutorSessionUpdated({
      executionGeneration: this.context.binding.execution?.generation,
      executorId: this.context.descriptor.id, descriptorRevision: this.context.descriptor.revision,
      bindingFingerprint: agentExecutorBindingFingerprint(this.context.binding),
      sessionRef, sessionEpoch: (state.sessionEpoch ?? 0) + 1,
      profileDeliveredSessionId: rewound.threadId,
    }));
    await this.#dispatcher.flush();
    this.#threadId = rewound.threadId;
    this.#vendorApprovalPolicy = rewound.approvalPolicy ?? this.#vendorApprovalPolicy;
    this.#vendorSandbox = rewound.sandbox ?? this.#vendorSandbox;
  }

  async #alignKikiToolApproval(): Promise<void> {
    const wanted = this.#harnessMcp !== undefined &&
      externalPermissionMode(this.context) === 'yolo';
    if (wanted === this.#kikiToolsApproved) return;
    const state = this.#client.status().state;
    this.#kikiToolsApproved = wanted;
    if (state === 'cold') return;
    await this.#client.shutdown(new Error('Codex restarts to apply the Kiki tool approval for the new permission mode'));
    this.#client = this.#createClient();
    this.#threadId = undefined;
  }

  async run(request: AgentRunRequest, options: RunAgentOptions): Promise<AgentRunHandle> {
    const attempt = { possibleDelivery: false };
    try { return await this.#runOnce(request, options, attempt); }
    catch (error) {
      if (!attempt.possibleDelivery) await options.onExternalRunNotSent?.();
      throw error;
    }
  }

  async #runOnce(
    request: AgentRunRequest,
    options: RunAgentOptions,
    attempt: { possibleDelivery: boolean },
  ): Promise<AgentRunHandle> {
    if (this.#shutdown) {
      throw new Error2(ErrorCodes.INTERNAL, 'Codex app-server executor session is shut down');
    }
    if (this.#active !== undefined) {
      throw new Error2(ErrorCodes.AGENT_ALREADY_RUNNING, 'Codex app-server executor already has an active turn');
    }
    if (request.kind === 'retry') {
      throw new Error2(ErrorCodes.CONFIG_INVALID, 'Retry is unsupported for Codex app-server executors');
    }
    options.signal.throwIfAborted();
    await this.hooks.onWillRun.run({ signal: options.signal });
    options.signal.throwIfAborted();
    assertExternalPermissionSupport(this.context);

    const turnId = this.#reserveTurnId();
    const prompt = request.prompt;
    const origin: PromptOrigin = request.kind === 'mailbox'
      ? request.message.origin ?? { kind: 'system_trigger', name: 'subagent' }
      : request.origin ?? { kind: 'system_trigger', name: 'subagent' };
    const controller = new AbortController();
    const relayAbort = (): void => controller.abort(options.signal.reason);
    options.signal.addEventListener('abort', relayAbort, { once: true });
    if (options.signal.aborted) relayAbort();

    const roots = this.#roots();
    this.#harnessMcp ??= await acquireHarnessMcp(this.context, roots.workDir);
    await this.#alignKikiToolApproval();
    if (this.#client.status().state === 'cold') await this.#prepareHome();
    try {
      await this.#client.connect(controller.signal);
    } finally {
      await this.#authUpdates;
    }
    await recordNegotiatedSnapshot(this.context, {
      agentVersion: this.#client.status().agentVersion,
    });
    await this.#reconcileAfterUndo(controller.signal);
    const opened = await this.#openThread(roots, controller.signal).catch(async (error: unknown) => {
      if (this.#accountModelProvider() === undefined) throw error;
      await this.#client.shutdown(error);
      controller.signal.throwIfAborted();
      throw this.#normalizeCodexFailure(error);
    });
    const prior = externalStateForGeneration(this.#states.get(externalExecutorKey), this.context.binding.execution?.generation);
    const priorThreadId = threadIdFromState(prior.sessionRef);
    if (this.#approvalRestore?.threadId !== opened.threadId) this.#approvalRestore = undefined;
    if (priorThreadId === opened.threadId) this.#approvalRestore ??= codexApprovalRestore(prior.sessionRef);
    if (this.#approvalRestore === undefined && opened.approvalPolicy !== undefined) this.#vendorApprovalPolicy = opened.approvalPolicy;
    this.#vendorSandbox = this.#approvalRestore?.sandbox ?? opened.sandbox ?? this.#vendorSandbox;
    const override = this.#approvalPolicy();
    const fullAccess = externalPermissionMode(this.context) === 'yolo';
    if (override !== undefined && this.#approvalRestore === undefined) {
      if (this.#vendorApprovalPolicy === undefined) throw new Error2(ErrorCodes.CONFIG_INVALID,
        'Codex does not expose its inherited approval policy for restoration');
      this.#approvalRestore = { threadId: opened.threadId, policy: this.#vendorApprovalPolicy, sandbox: fullAccess ? this.#vendorSandbox : undefined };
    }
    if (fullAccess && this.#approvalRestore?.sandbox === undefined) {
      if (this.#vendorSandbox === undefined) throw new Error2(ErrorCodes.CONFIG_INVALID,
        'Codex does not expose its inherited sandbox policy for Full access restoration');
      this.#approvalRestore = { ...this.#approvalRestore!, sandbox: this.#vendorSandbox };
    }
    const approvalPolicy = override ?? this.#approvalRestore?.policy;
    const sandboxPolicy = fullAccess ? { type: 'dangerFullAccess' } : this.#approvalRestore?.sandbox;
    let sessionRef = { executorId: this.context.descriptor.id, version: 1,
      ref: { threadId: opened.threadId, localSource: prior.sessionRef?.ref['localSource'],
        kikiLaunchHome: this.context.descriptor.homeDir ?? '',
        kikiPermissionRestore: this.#approvalRestore,
        kikiThreadBaseTurns: priorThreadId === opened.threadId ? prior.sessionRef?.ref['kikiThreadBaseTurns'] : 0,
        kikiThreadModel: opened.actualModel ?? prior.sessionRef?.ref['kikiThreadModel'],
        kikiThreadModelProvider: opened.modelProvider ?? prior.sessionRef?.ref['kikiThreadModelProvider'],
        kikiTurnHistory: priorThreadId === opened.threadId ? readCodexTurnHistory(prior.sessionRef) : [] } };
    const sessionEpoch = priorThreadId === opened.threadId
      ? prior.sessionEpoch ?? 1
      : (prior.sessionEpoch ?? 0) + 1;
    const losses = new Set<ExecutorLossCode>(['codex_no_step_boundaries']);
    if (opened.handoff !== undefined) {
      losses.add('resume_new_session_handoff');
      if (opened.handoff.truncated) losses.add('handoff_truncated');
    }
    const delivery = resolvePromptDelivery(this.context.descriptor, this.context.binding);
    if (delivery.downgraded) losses.add('prompt_delivery_downgraded');
    const deliverPreamble = delivery.actual === 'preamble' &&
      (prior.profileDeliveredSessionId !== opened.threadId || opened.mode === 'new' || opened.mode === 'handoff');
    if (deliverPreamble) losses.add('profile_as_user_preamble');
    const remotePrompt = [
      deliverPreamble ? `--- BEGIN KIKI PROFILE ---\n${this.context.binding.systemPrompt}\n--- END KIKI PROFILE ---` : undefined,
      opened.handoff === undefined ? undefined : `${HANDOFF_BEGIN}\n${opened.handoff.text}\n${HANDOFF_END}`,
      prompt,
    ].filter((part) => part !== undefined).join('\n\n');
    const recorder = new ExternalTurnRecorder(
      this.context.agent,
      turnId,
      `${opened.threadId}:e${sessionEpoch}`,
      {
        parentReceiptManaged: options.parentReceiptManaged,
        executorId: this.context.descriptor.id,
        protocol: this.context.descriptor.protocol,
        model: this.context.binding.modelAlias ?? 'harness-default',
        modelAlias: this.context.binding.modelAlias,
        provider: resolveExternalModelProvider(
          this.context.agent,
          this.context.binding.modelAlias,
        ),
        resumeMode: opened.mode,
        profileDelivery: delivery.actual === 'preamble' ? 'first_prompt_preamble'
          : delivery.actual === 'replace' ? 'base_instructions' : 'developer_instructions',
        outboundPrompt: remotePrompt,
        initialLosses: [...losses],
      },
    );
    await recorder.begin(prompt, origin, externalAttachments(request), request.kind === 'prompt' ? request.promptId : undefined,
      request.kind === 'prompt' ? request.contextMessages : undefined);
    if (opened.actualModel !== undefined || opened.modelProvider !== undefined) {
      await recorder.record({
        type: 'session.info',
        meta: {
          source: 'codex-app-server',
          actualModel: opened.actualModel,
          modelProvider: opened.modelProvider,
        },
      });
    }

    const ready = createControlledPromise<void>();
    const result = createControlledPromise<TurnResult>();
    void ready.catch(() => undefined);
    const turn: MutableExternalTurn = {
      id: turnId,
      state: 'running',
      signal: controller.signal,
      ready,
      result,
      cancel: (reason?: unknown) => {
        if (controller.signal.aborted || isTerminalTurnState(turn.state)) return false;
        controller.abort(reason);
        return true;
      },
    };
    this.#permissionContext = { turn, recorder, signal: controller.signal };

    let handle: CodexTurnHandle;
    let deliveryAttempted = false;
    let acknowledged = false;
    try {
      if (priorThreadId !== opened.threadId || this.#approvalRestore !== undefined) {
        await this.#dispatcher.dispatch(new ExecutorSessionUpdated({
          executionGeneration: this.context.binding.execution?.generation, executorId: this.context.descriptor.id,
          descriptorRevision: this.context.descriptor.revision, bindingFingerprint: agentExecutorBindingFingerprint(this.context.binding),
          sessionRef, sessionEpoch, profileDeliveredSessionId: priorThreadId === opened.threadId ? prior.profileDeliveredSessionId : undefined,
        }));
        await this.#dispatcher.flush();
      }
      handle = await this.#client.startTurn({
        threadId: opened.threadId,
        input: [{ type: 'text', text: remotePrompt }, ...codexAttachments(externalAttachments(request))],
        model: this.context.binding.modelAlias,
        effort: this.context.binding.execution !== undefined ? this.context.binding.execution.effective.thinking
          : this.context.binding.thinkingEffortExplicit === true && this.context.binding.thinkingLevel !== 'off'
            ? this.context.binding.thinkingLevel : undefined,
        approvalPolicy,
        sandboxPolicy,
      }, controller.signal, recorder.record.bind(recorder), () => { deliveryAttempted = true; attempt.possibleDelivery = true; });
      acknowledged = true;
      attempt.possibleDelivery = true;
      sessionRef = { ...sessionRef, ref: { ...sessionRef.ref,
        kikiTurnHistory: [...sessionRef.ref.kikiTurnHistory, {
          kikiTurnId: turnId, codexTurnId: handle.turnId, isAnchor: isUndoAnchorOrigin(origin),
        }],
      } };
      if (override === undefined && this.#approvalRestore !== undefined) {
        this.#vendorApprovalPolicy = this.#approvalRestore.policy;
        this.#vendorSandbox = this.#approvalRestore.sandbox ?? this.#vendorSandbox;
        this.#approvalRestore = undefined;
        sessionRef = { ...sessionRef, ref: { ...sessionRef.ref, kikiPermissionRestore: undefined } };
      }
      await this.#dispatcher.dispatch(new ExecutorSessionUpdated({
        executionGeneration: this.context.binding.execution?.generation,
        executorId: this.context.descriptor.id,
        descriptorRevision: this.context.descriptor.revision,
        bindingFingerprint: agentExecutorBindingFingerprint(this.context.binding),
        sessionRef,
        sessionEpoch,
        profileDeliveredSessionId: opened.threadId,
      }));
      ready.resolve();
      options.onReady?.();
    } catch (error) {
      const outcomeUnknown = !acknowledged && deliveryAttempted && !(error instanceof CodexRemoteError);
      attempt.possibleDelivery = acknowledged || outcomeUnknown;
      const classify = (cause: unknown): unknown => acknowledged
        ? new Error2(ErrorCodes.EXECUTOR_SESSION_FAILED,
            'Codex started this turn, but local session recording failed. Inspect the external session before starting another run.',
            { cause, details: { executorId: this.context.descriptor.id, threadId: opened.threadId, turnId: handle?.turnId, deliveryOutcome: 'started' } })
        : outcomeUnknown
          ? new Error2(ErrorCodes.EXECUTOR_SESSION_FAILED,
              'Codex may have received this prompt, but its start could not be confirmed. Inspect the external session before starting another run.',
              { cause, details: { executorId: this.context.descriptor.id, threadId: opened.threadId, deliveryOutcome: 'unknown' } })
          : this.#normalizeCodexFailure(cause);
      const failure = classify(await this.#authUpdates.then(() => error, (authError: unknown) => authError));
      turn.state = controller.signal.aborted ? 'cancelled' : 'failed';
      ready.reject(toError(failure, 'Codex turn failed to start'));
      try {
        if (controller.signal.aborted) {
          await recorder.cancel(controller.signal.reason ?? failure);
          result.resolve({ type: 'cancelled', steps: 1, reason: controller.signal.reason ?? failure });
        } else {
          await recorder.fail(failure);
          result.resolve({ type: 'failed', steps: 1, error: failure });
        }
      } catch (recordError) {
        throw classify(recordError);
      } finally {
        this.#permissionContext = undefined;
        options.signal.removeEventListener('abort', relayAbort);
      }
      throw failure;
    }

    const completion = this.#completeTurn(
      turn,
      recorder,
      handle,
      result,
      controller,
      () => options.signal.removeEventListener('abort', relayAbort),
    );
    const active: ActiveCodexTurn = { turn, recorder, handle, completion };
    this.#active = active;
    this.#settled = completion.then(() => undefined, () => undefined).finally(() => {
      if (this.#active === active) this.#active = undefined;
    });
    void completion.catch(() => undefined);
    return { agentId: this.context.agent.id, turn, completion };
  }

  status(): AgentExecutionStatus {
    if (this.#active !== undefined) {
      return {
        state: this.#active.turn.signal.aborted ? 'cancelling' : 'running',
        turnId: this.#active.turn.id,
      };
    }
    const state = this.#client.status().state;
    if (state === 'broken') return { state: 'broken' };
    if (state === 'spawning' || state === 'initializing') return { state: 'starting' };
    return { state: 'idle' };
  }

  updateBinding(binding: AgentExecutorContext['binding']): void {
    if (this.#active !== undefined) throw new Error2(ErrorCodes.CONFIG_INVALID, 'Codex binding cannot change during a turn');
    this.context = { ...this.context, binding };
  }

  async waitForSteerBoundary(turnId: number): Promise<boolean> {
    const active = this.#active;
    return active?.turn.id === turnId && await active.recorder.toolsSettled(active.turn.signal) && this.#active === active;
  }

  async steer(
    message: import('#/agent/contextMemory/types').ContextMessage,
    _trailingMessages?: readonly import('#/agent/contextMemory/types').ContextMessage[],
    attempt?: ExternalSteerAttempt,
  ): Promise<boolean | 'unknown'> {
    const active = this.#active;
    const remote = this.#client.status();
    if (
      active === undefined ||
      active.turn.signal.aborted ||
      (remote.state !== 'ready' && remote.state !== 'turning') ||
      remote.threadId !== this.#threadId ||
      !remote.turnId
    ) return false;
    if (message.content.length === 0 || message.content.some((part) => part.type !== 'text')) return false;
    const text = message.content.map((part) => part.type === 'text' ? part.text : '').join('\n');
    if (text.trim().length === 0) return false;
    const expectedTurnId = remote.turnId;
    const discardEcho = attempt === undefined
      ? active.recorder.expectUserEcho(text)
      : active.recorder.expectUserEcho(text, attempt.attemptId);
    let deliveryAttempted = false;
    let foregroundSettled = false;
    let outcome: boolean | 'unknown' = false;
    let lateDecisionEmitted = false;
    try {
      const response = await this.#client.request('turn/steer', {
        threadId: remote.threadId,
        expectedTurnId,
        input: [{ type: 'text', text }],
      }, active.turn.signal, {
        onDeliveryAttempt: () => { deliveryAttempted = true; },
        onSettled: (settled) => {
          if (!foregroundSettled || outcome !== 'unknown' || !deliveryAttempted || lateDecisionEmitted) return;
          if (settled.ok) {
            const value = settled.value;
            if (typeof value === 'object' && value !== null && 'turnId' in value && (value as { turnId?: unknown }).turnId === expectedTurnId) {
              lateDecisionEmitted = true;
              attempt?.onReceipt('delivered');
            }
          } else if (isDefiniteCodexRefusal(settled.error)) {
            lateDecisionEmitted = true;
            discardEcho();
            attempt?.onReceipt('not_delivered');
          }
        },
      });
      outcome = typeof response === 'object' && response !== null && 'turnId' in response && response.turnId === expectedTurnId
        ? true
        : 'unknown';
      return outcome;
    } catch (error) {
      if (isDefiniteCodexRefusal(error)) {
        outcome = false;
        return false;
      }
      const attempted = deliveryAttempted || error instanceof CodexRemoteError;
      if (!attempted && (error instanceof CodexClientError || active.turn.signal.aborted)) {
        outcome = false;
        return false;
      }
      if (error instanceof CodexRemoteError || error instanceof CodexClientError || active.turn.signal.aborted) {
        outcome = 'unknown';
        return 'unknown';
      }
      throw error;
    } finally {
      foregroundSettled = true;
      if (outcome === false) discardEcho();
    }
  }

  cancel(reason?: unknown): boolean {
    const active = this.#active;
    if (active === undefined) return false;
    const cancelled = active.turn.cancel(reason);
    void active.handle.cancel(reason);
    this.#interaction.cancelPendingForTurn(active.turn.id, this.context.agent.id);
    return cancelled;
  }

  async settled(): Promise<void> {
    await this.#settled;
    await this.#authUpdates;
  }

  async shutdown(reason?: unknown): Promise<void> {
    if (this.#shutdown) {
      await this.settled();
      return;
    }
    this.#shutdown = true;
    await this.#undoParticipant.dispose();
    this.cancel(reason);
    try {
      await Promise.all([this.settled(), this.#client.shutdown(reason)]);
    } finally {
      this.#harnessMcp?.dispose();
      this.#runtimeLease.dispose();
    }
  }

  async #completeTurn(
    turn: MutableExternalTurn,
    recorder: ExternalTurnRecorder,
    handle: CodexTurnHandle,
    result: ReturnType<typeof createControlledPromise<TurnResult>>,
    controller: AbortController,
    cleanup: () => void,
  ): Promise<{ readonly summary: string; readonly usage?: TokenUsage }> {
    try {
      let completed: Awaited<typeof handle.completion>;
      try {
        completed = await handle.completion;
      } finally {
        await this.#authUpdates;
      }
      const turnResult = turnResultFromCodex(completed);
      if (turnResult.type === 'completed') {
        const usage = usageFromCodex(completed);
        turn.state = 'completed';
        await recorder.complete(completed.status, usage);
        result.resolve(turnResult);
        return { summary: recorder.summary(), usage };
      }
      if (turnResult.type === 'cancelled') {
        const localAbort = controller.signal.aborted;
        const reason = localAbort && controller.signal.reason !== undefined
          ? controller.signal.reason
          : turnResult.reason;
        turn.state = 'cancelled';
        await recorder.cancel(reason);
        result.resolve({ ...turnResult, reason });
        throw localAbort
          ? toCancelError(reason, 'Codex turn was interrupted')
          : toError(reason, 'Codex turn was interrupted');
      }
      turn.state = 'failed';
      const error = this.#normalizeCodexFailure(turnResult.error, completed);
      await recorder.fail(error);
      result.resolve({ ...turnResult, error });
      throw toError(error, 'Codex turn failed');
    } catch (error) {
      if (!isTerminalTurnState(turn.state)) {
        if (controller.signal.aborted) {
          const reason = controller.signal.reason ?? error;
          turn.state = 'cancelled';
          await recorder.cancel(reason);
          result.resolve({ type: 'cancelled', steps: 1, reason });
          throw toCancelError(reason, 'Codex turn was interrupted');
        }
        const normalized = this.#normalizeCodexFailure(error);
        turn.state = 'failed';
        await recorder.fail(normalized);
        result.resolve({ type: 'failed', steps: 1, error: normalized });
        throw normalized;
      }
      throw error;
    } finally {
      cleanup();
      if (this.#permissionContext?.turn === turn) this.#permissionContext = undefined;
      this.#interaction.cancelPendingForTurn(turn.id, this.context.agent.id);
    }
  }

  async #openThread(
    roots: { readonly workDir: string; readonly additionalDirs?: readonly string[] },
    signal: AbortSignal,
  ): Promise<OpenedThread> {
    const state = externalStateForGeneration(this.#states.get(externalExecutorKey), this.context.binding.execution?.generation);
    if (state.sessionRef?.ref['localSource'] !== undefined &&
        !agentExecutorBindingMatches(this.context.binding, state.bindingFingerprint)) {
      throw new Error2(ErrorCodes.CONFIG_INVALID, 'Imported local session binding fingerprint changed');
    }
    if (this.#threadId !== undefined) return { threadId: this.#threadId, mode: 'live' };
    if (
      state.executorId !== undefined &&
      (state.executorId !== this.context.descriptor.id ||
        state.descriptorRevision !== this.context.descriptor.revision)
    ) {
      throw new Error2(
        ErrorCodes.CONFIG_INVALID,
        `Executor session state does not match descriptor "${this.context.descriptor.id}"`,
      );
    }
    const savedHome = state.sessionRef?.ref['kikiLaunchHome'];
    const homeMismatch = typeof savedHome === 'string' && savedHome !== (this.context.descriptor.homeDir ?? '');
    const copiedIdentity = state.sessionRef?.ref['copiedIdentity'] === true;
    const reusable =
      !copiedIdentity && !homeMismatch && agentExecutorBindingMatches(this.context.binding, state.bindingFingerprint);
    const priorThreadId = reusable ? threadIdFromState(state.sessionRef) : undefined;
    if (state.sessionRef?.ref['localSource'] !== undefined && priorThreadId === undefined && !homeMismatch) {
      throw new Error2(ErrorCodes.CONFIG_INVALID, 'Imported local session binding fingerprint or thread reference changed');
    }
    if (priorThreadId !== undefined) {
      try {
        const resumed = await this.#client.resumeThread({
          threadId: priorThreadId,
          model: this.context.binding.modelAlias,
          modelProvider: this.#accountModelProvider(),
          cwd: roots.workDir,
          approvalPolicy: undefined,
          sandbox: undefined,
          ...this.#instructions(),
        }, signal);
        this.#assertAccountThread(resumed);
        this.#threadId = resumed.thread.id;
        return {
          threadId: resumed.thread.id,
          mode: 'resume',
          actualModel: resumed.model,
          modelProvider: resumed.modelProvider,
          approvalPolicy: resumed.approvalPolicy, sandbox: resumed.sandbox,
        };
      } catch (error) {
        if (this.context.binding.execution !== undefined || state.sessionRef?.ref['localSource'] !== undefined || !isResumeProtocolFailure(error)) throw error;
        const handoff = this.context.binding.execution === undefined ? buildHandoff(this.#memory.get()) : undefined;
        const fresh = await this.#startFreshThread(roots, signal);
        return {
          threadId: fresh.thread.id,
          mode: handoff === undefined ? 'new' : 'handoff',
          actualModel: fresh.model,
          modelProvider: fresh.modelProvider,
          approvalPolicy: fresh.approvalPolicy, sandbox: fresh.sandbox,
          handoff,
        };
      }
    }
    if (copiedIdentity || (this.context.binding.execution === undefined && state.sessionRef !== undefined && !reusable)) {
      const handoff = buildHandoff(this.#memory.get());
      const fresh = await this.#startFreshThread(roots, signal);
      return {
        threadId: fresh.thread.id,
        mode: 'handoff',
        actualModel: fresh.model,
        modelProvider: fresh.modelProvider,
        approvalPolicy: fresh.approvalPolicy, sandbox: fresh.sandbox,
        handoff,
      };
    }
    const fresh = await this.#startFreshThread(roots, signal);
    return {
      threadId: fresh.thread.id,
      mode: 'new',
      actualModel: fresh.model,
      modelProvider: fresh.modelProvider,
      approvalPolicy: fresh.approvalPolicy, sandbox: fresh.sandbox,
    };
  }

  async #startFreshThread(
    roots: { readonly workDir: string; readonly additionalDirs?: readonly string[] },
    signal: AbortSignal,
  ): Promise<CodexThreadResult> {
    const started = await this.#client.startThread({
      model: this.context.binding.modelAlias,
      modelProvider: this.#accountModelProvider(),
      cwd: roots.workDir,
      approvalPolicy: undefined,
      sandbox: undefined,
      ...this.#instructions(),
    }, signal);
    this.#assertAccountThread(started);
    this.#threadId = started.thread.id;
    return started;
  }

  #accountModelProvider(): string | undefined {
    return this.context.descriptor.instance?.configuration.kind === 'plugin_account' ? CODEX_ACCOUNT_MODEL_PROVIDER : undefined;
  }

  #normalizeCodexFailure(error: unknown, completed?: CodexTurnCompletion): unknown {
    const configuration = this.context.descriptor.instance?.configuration;
    const rateLimits = completed?.rateLimits ?? this.#client.rateLimits?.();
    const observedResetAt = completed?.outcome?.usageLimit?.resetAt ?? (codexUsageLimitResetAt(rateLimits) ?? undefined);
    const stderrTail = completed?.stderrTail ?? this.#client.stderrTail?.();
    const enriched = completed?.outcome !== undefined && !(error instanceof Error && 'outcome' in error)
      ? {
          message: error instanceof Error ? error.message : completed.outcome.errorMessage,
          cause: error,
          outcome: completed.outcome,
          stderrTail,
        }
      : error;
    const normalized = normalizeExternalExecutorError(enriched, {
      executorId: this.context.descriptor.id,
      stderrTail,
      observedResetAt,
      accountLabel: configuration?.kind === 'plugin_account' ? (this.context.descriptor.label ?? this.context.descriptor.id) : undefined,
      accountSource: configuration?.kind === 'plugin_account' ? configuration.source : undefined,
    });
    return normalized === enriched ? error : normalized;
  }

  #assertAccountThread(thread: CodexThreadResult): void {
    const expected = this.#accountModelProvider();
    if (expected !== undefined && thread.modelProvider !== expected) {
      throw new Error2(ErrorCodes.CONFIG_INVALID, `Codex did not accept the selected account for instance "${this.context.descriptor.label ?? this.context.descriptor.id}".`);
    }
  }

  #instructions(): Readonly<Record<string, string>> {
    const delivery = resolvePromptDelivery(this.context.descriptor, this.context.binding).actual;
    const prompt = this.context.binding.systemPrompt;
    if (prompt.length === 0 || delivery === 'preamble') return {};
    return delivery === 'replace' ? { baseInstructions: prompt } : { developerInstructions: prompt };
  }

  #approvalPolicy(): string | undefined {
    const mode = externalPermissionMode(this.context);
    return mode === undefined ? undefined : mode === 'yolo' ? 'never' : 'on-request';
  }

  #roots(): { readonly workDir: string; readonly additionalDirs?: readonly string[] } {
    return this.#runtimeLease.runtime.workspace.mapRoots({
      workDir: this.#workspace.workDir,
      additionalDirs: this.#workspace.additionalDirs,
    });
  }

  #reserveTurnId(): number {
    const modelNextId = this.#states.get(turnKey).nextTurnId;
    const id = Math.max(modelNextId, this.#nextReservedTurnId ?? modelNextId);
    this.#nextReservedTurnId = id + 1;
    return id;
  }

  async #handleServerRequest(
    request: CodexServerRequest,
    responder: CodexServerRequestResponder,
    signal: AbortSignal,
  ): Promise<void> {
    const active = this.#permissionContext;
    if (active === undefined || active.signal.aborted || signal.aborted) {
      await responder.respondError(-32000, 'No active interaction consumer');
      return;
    }
    if (request.method === 'item/commandExecution/requestApproval') {
      await this.#commandApproval(request, responder, active);
      return;
    }
    if (request.method === 'item/fileChange/requestApproval') {
      await this.#fileApproval(request, responder, active);
      return;
    }
    if (request.method === 'item/permissions/requestApproval') {
      await this.#permissionsApproval(request, responder, active);
      return;
    }
    if (request.method === 'item/tool/requestUserInput') {
      await this.#userInput(request, responder, active);
      return;
    }
    if (request.method === 'mcpServer/elicitation/request') {
      await this.#mcpElicitation(request, responder, active, signal);
      return;
    }
    await responder.respondError(-32601, `Unsupported server request: ${request.method}`);
  }

  async #mcpElicitation(request: CodexServerRequest, responder: CodexServerRequestResponder, active: PermissionContext, requestSignal: AbortSignal): Promise<void> {
    const params = request.params;
    if (params['threadId'] !== this.#threadId || params['mode'] !== 'form' || typeof params['message'] !== 'string') {
      await responder.respond({ action: 'decline', content: null });
      return;
    }
    const form = { ...params, mode: 'form' } as unknown as AcpElicitationRequest;
    const fields = acpFormFields(form);
    if (fields === undefined) { await responder.respond({ action: 'decline', content: null }); return; }
    const signal = AbortSignal.any([active.signal, requestSignal]);
    const meta = isObject(params['_meta']) ? params['_meta'] : undefined;
    if (meta?.['codex_approval_kind'] === 'mcp_tool_call' || fields.length === 0) {
      const scopes = fields.length === 0 ? [] : fields.length === 1 && fields[0]?.key === 'persist'
        ? fields[0].choices.filter((choice) => ['once', 'session', 'always'].includes(choice.value)) : undefined;
      if (scopes === undefined || (fields.length > 0 && scopes.length === 0)) { await responder.respond({ action: 'decline', content: null }); return; }
      const choices = scopes.length === 0 ? [{ value: 'once', label: 'Allow once' }] : scopes;
      const response = await raceInteraction(this.context.agent.accessor.get(ISessionApprovalService).request({
        id: `codex:${String(request.id)}`, agentId: this.context.agent.id, turnId: active.turn.id,
        toolName: typeof params['serverName'] === 'string' ? params['serverName'] : 'MCP tool', action: params['message'],
        display: { kind: 'external_permission', summary: params['message'], detail: params,
          options: [...choices.map((choice) => ({ id: choice.value, label: choice.label, kind: choice.value === 'once' ? 'allow_once' : 'allow_always' })),
            { id: 'decline', label: 'Decline', kind: 'reject_once' }] },
      }), signal);
      if (response === undefined || response.decision === 'cancelled') {
        await responder.respond({ action: 'cancel', content: null });
      } else if (response.decision === 'approved') {
        const selected = response.selectedOptionId ?? 'once';
        await responder.respond(choices.some((choice) => choice.value === selected)
          ? { action: 'accept', content: scopes.length === 0 ? null : { persist: selected } }
          : { action: 'decline', content: null });
      } else await responder.respond({ action: 'decline', content: null });
      return;
    }
    const result = await this.context.agent.accessor.get(ISessionQuestionService).request({
      id: `codex:${String(request.id)}`, turnId: active.turn.id, questions: fields.map((field) => field.question),
    }, { signal, agentId: this.context.agent.id });
    const response = signal.aborted ? { action: 'cancel' as const } : acpFormResponse(form, fields, result);
    await responder.respond({ ...response, content: 'content' in response ? response.content : null });
  }

  async #commandApproval(
    request: CodexServerRequest,
    responder: CodexServerRequestResponder,
    active: PermissionContext,
  ): Promise<void> {
    const raw = Array.isArray(request.params['availableDecisions'])
      ? request.params['availableDecisions']
      : ['accept', 'acceptForSession', 'decline', 'cancel'];
    const decisions = raw.map((decision) => ({
      id: decisionId(decision),
      raw: decision,
      label: decisionLabel(decision),
      kind: decisionKind(decision),
    }));
    const selected = await this.#approval(
      request,
      active,
      optionalString(request.params['command']) ?? 'Command execution',
      decisions,
    );
    const decision = decisions.find((candidate) => candidate.id === selected)?.raw ?? 'cancel';
    await responder.respond({ decision });
  }

  async #fileApproval(
    request: CodexServerRequest,
    responder: CodexServerRequestResponder,
    active: PermissionContext,
  ): Promise<void> {
    if (request.params['threadId'] !== this.#threadId) {
      await responder.respondError(-32602, 'File approval belongs to a different thread');
      return;
    }
    const decisions = ['accept', 'acceptForSession', 'decline', 'cancel'].map((decision) => ({
      id: decision,
      raw: decision,
      label: decisionLabel(decision),
      kind: decisionKind(decision),
    }));
    const selected = await this.#approval(request, active, 'File change', decisions);
    await responder.respond({ decision: decisions.find((candidate) => candidate.id === selected)?.raw ?? 'cancel' });
  }

  async #permissionsApproval(
    request: CodexServerRequest,
    responder: CodexServerRequestResponder,
    active: PermissionContext,
  ): Promise<void> {
    const requested = request.params['permissions'];
    const decisions = [
      { id: 'grant-turn', raw: 'grant-turn', label: 'Allow for this turn', kind: 'allow_once' },
      { id: 'grant-session', raw: 'grant-session', label: 'Allow for this session', kind: 'allow_always' },
      { id: 'deny', raw: 'deny', label: 'Deny', kind: 'reject_once' },
    ];
    const selected = await this.#approval(request, active, 'Additional permissions', decisions);
    if (selected === 'grant-turn' || selected === 'grant-session') {
      await responder.respond({
        permissions: requested,
        scope: selected === 'grant-session' ? 'session' : 'turn',
      });
      return;
    }
    await responder.respond({ permissions: {}, scope: 'turn' });
  }

  async #userInput(
    request: CodexServerRequest,
    responder: CodexServerRequestResponder,
    active: PermissionContext,
  ): Promise<void> {
    const parsed = parseUserInputRequest(request.params);
    if (parsed === undefined) {
      await responder.respondError(-32602, 'Invalid user input question payload');
      return;
    }
    if (!parsed.isBlocking) {
      await responder.respondError(-32601, 'Non-blocking user input is unsupported');
      return;
    }
    if (parsed.questions.some((question) => question.isSecret)) {
      await responder.respondError(-32601, 'Secret user input is unsupported');
      return;
    }
    const questionIds = parsed.questions.map((question) => question.id);
    const questions = parsed.questions.map((question) => ({
      question: question.question,
      header: question.header,
      options: question.options,
      multiSelect: false,
    }));
    const response = await this.context.agent.accessor.get(ISessionQuestionService).request(
      {
        id: `codex:${String(request.id)}`,
        turnId: active.turn.id,
        toolCallId: active.recorder.toolCallId(requiredItemId(request)),
        questions,
      },
      { signal: active.signal, agentId: this.context.agent.id },
    );
    const values = questionAnswerValues(response);
    const answers: Record<string, { readonly answers: readonly string[] }> = {};
    questionIds.forEach((id, index) => {
      const value = values[String(index)] ?? values[id];
      answers[id] = { answers: value === undefined ? [] : [String(value)] };
    });
    await responder.respond({ answers });
  }

  async #approval(
    request: CodexServerRequest,
    active: PermissionContext,
    action: string,
    decisions: readonly {
      readonly id: string;
      readonly raw: unknown;
      readonly label: string;
      readonly kind: string;
    }[],
  ): Promise<string | undefined> {
    const response = await raceInteraction(this.context.agent.accessor.get(ISessionApprovalService).request({
      id: `codex:${String(request.id)}`, agentId: this.context.agent.id, turnId: active.turn.id,
      toolCallId: active.recorder.toolCallId(requiredItemId(request)), toolName: action, action,
      display: { kind: 'external_permission', summary: action, detail: request.params,
        options: decisions.map((decision) => ({ id: decision.id, label: decision.label, kind: decision.kind })) },
    }), active.signal);
    const selected = decisions.find((decision) => decision.id === response?.selectedOptionId);
    return response === undefined || response.decision === 'cancelled' || selected === undefined ||
      (response.decision === 'approved') !== selected.kind.startsWith('allow_') ? undefined : selected.id;
  }
}

interface ParsedUserInputQuestion {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly isSecret: boolean;
  readonly options: readonly { readonly label: string; readonly description: string }[];
}

function parseUserInputRequest(
  params: Readonly<Record<string, unknown>>,
): { readonly isBlocking: boolean; readonly questions: readonly ParsedUserInputQuestion[] } | undefined {
  if (params['isBlocking'] !== undefined && typeof params['isBlocking'] !== 'boolean') {
    return undefined;
  }
  if (!Array.isArray(params['questions'])) return undefined;
  const questions: ParsedUserInputQuestion[] = [];
  for (const raw of params['questions']) {
    if (
      !isObject(raw) ||
      typeof raw['id'] !== 'string' ||
      typeof raw['header'] !== 'string' ||
      typeof raw['question'] !== 'string' ||
      raw['isSecret'] !== undefined && typeof raw['isSecret'] !== 'boolean' ||
      raw['isOther'] !== undefined && typeof raw['isOther'] !== 'boolean'
    ) {
      return undefined;
    }
    const rawOptions = raw['options'];
    if (rawOptions !== null && rawOptions !== undefined && !Array.isArray(rawOptions)) {
      return undefined;
    }
    const options: Array<{ readonly label: string; readonly description: string }> = [];
    for (const option of rawOptions ?? []) {
      if (
        !isObject(option) ||
        typeof option['label'] !== 'string' ||
        typeof option['description'] !== 'string'
      ) {
        return undefined;
      }
      options.push({ label: option['label'], description: option['description'] });
    }
    questions.push({
      id: raw['id'],
      header: raw['header'],
      question: raw['question'],
      isSecret: raw['isSecret'] === true,
      options,
    });
  }
  return {
    isBlocking: params['isBlocking'] !== false,
    questions,
  };
}

function questionAnswerValues(response: QuestionResult): QuestionAnswers {
  if (response === null || isInteractionCancellation(response)) return {};
  const nested = response['answers'];
  return typeof nested === 'object' && nested !== null ? nested : response as QuestionAnswers;
}

function requiredCommand(context: AgentExecutorContext): string {
  const command = context.descriptor.command;
  if (command === undefined || command.trim().length === 0) {
    throw new Error2(
      ErrorCodes.CONFIG_INVALID,
      `External executor "${context.descriptor.id}" has no resolved command`,
    );
  }
  return command;
}

function threadIdFromState(
  ref: { readonly ref: Readonly<Record<string, unknown>> } | undefined,
): string | undefined {
  const threadId = ref?.ref['threadId'];
  return typeof threadId === 'string' ? threadId : undefined;
}

function codexApprovalRestore(ref: { readonly ref: Readonly<Record<string, unknown>> } | undefined) {
  const value = ref?.ref['kikiPermissionRestore'];
  if (value === null || typeof value !== 'object') return undefined;
  const restore = value as Record<string, unknown>;
  const threadId = restore['threadId'];
  const policy = restore['policy'];
  if (typeof threadId !== 'string' || threadId !== threadIdFromState(ref) ||
      !(typeof policy === 'string' || typeof policy === 'object' && policy !== null && !Array.isArray(policy))) return undefined;
  return { threadId, policy: policy as NonNullable<CodexThreadResult['approvalPolicy']>,
    sandbox: isObject(restore['sandbox']) ? restore['sandbox'] : undefined };
}

function isResumeProtocolFailure(error: unknown): boolean {
  if (error instanceof CodexClientError && error.code === 'protocol') return true;
  if (!(error instanceof CodexRemoteError)) return false;
  const details = `${error.message} ${JSON.stringify(error.data ?? '')}`.toLowerCase();
  return /\b(?:unknown|missing|deleted)\s+thread\b|\bthread(?:\s+id)?\s+(?:not[ _-]?found|does[ _-]?not[ _-]?exist)\b/.test(details);
}

function turnResultFromCodex(completed: CodexTurnCompletion): TurnResult {
  if (completed.status === 'completed') return { type: 'completed', steps: 1, truncated: false };
  if (completed.status === 'interrupted') {
    return { type: 'cancelled', steps: 1, reason: new Error('Codex turn interrupted') };
  }
  const fallback = completed.outcome?.errorMessage ?? `Codex turn completed with status ${completed.status}`;
  return {
    type: 'failed',
    steps: 1,
    error: toError(completed.error, fallback),
  };
}

function usageFromCodex(completed: CodexTurnCompletion): TokenUsage | undefined {
  const usage = completed.usage;
  if (usage === undefined) return undefined;
  return {
    inputOther: Math.max(0, usage.inputTokens - usage.cachedInputTokens),
    inputCacheRead: usage.cachedInputTokens,
    inputCacheCreation: 0,
    output: usage.outputTokens,
  };
}

function decisionId(value: unknown): string {
  return typeof value === 'string' ? value : `json:${JSON.stringify(value)}`;
}

function decisionLabel(value: unknown): string {
  if (value === 'accept') return 'Allow once';
  if (value === 'acceptForSession') return 'Allow for session';
  if (value === 'decline') return 'Decline';
  if (value === 'cancel') return 'Cancel turn';
  if (isObject(value) && Object.hasOwn(value, 'acceptWithExecpolicyAmendment')) {
    return 'Allow with command policy amendment';
  }
  if (isObject(value) && Object.hasOwn(value, 'applyNetworkPolicyAmendment')) {
    return 'Apply network policy amendment';
  }
  return 'Provider decision';
}

function decisionKind(value: unknown): string {
  if (value === 'accept') return 'allow_once';
  if (value === 'acceptForSession') return 'allow_always';
  if (value === 'decline') return 'reject_once';
  if (value === 'cancel') return 'reject_always';
  return 'allow_always';
}

function requiredItemId(request: CodexServerRequest): string {
  const itemId = request.params['itemId'];
  if (typeof itemId !== 'string') {
    throw new CodexClientError('protocol', `${request.method}.itemId must be a string`);
  }
  return itemId;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTerminalTurnState(state: NonNullable<Turn['state']>): boolean {
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}

function toCancelError(value: unknown, fallback: string): Error {
  if (value instanceof Error) return value;
  return abortError(typeof value === 'string' && value.length > 0 ? value : fallback);
}

function toError(value: unknown, fallback: string): Error {
  if (value instanceof Error) return value;
  if (isObject(value) && typeof value['message'] === 'string') {
    return new CodexClientError('remote', value['message'], value);
  }
  return new Error(typeof value === 'string' ? value : fallback);
}

async function raceInteraction<T>(
  interaction: Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> {
  if (signal.aborted) return undefined;
  return new Promise<T | undefined>((resolve) => {
    let settled = false;
    const finish = (value: T | undefined): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = (): void => finish(undefined);
    signal.addEventListener('abort', onAbort, { once: true });
    void interaction.then((value) => finish(value), () => finish(undefined));
  });
}
