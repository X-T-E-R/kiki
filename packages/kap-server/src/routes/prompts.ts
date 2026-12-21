import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { sessionAccessStore, sessionAccessToken } from '../services/sessionAccess/access';
import {
  attachTurnBudgetCharging,
  awaitPromptLookupResult,
  createPromptWaitObserver,
  trackInflightWaitResult,
  type PromptWaitObserver,
} from './promptWait';
import { sendMappedError as dispatchMappedError, type MappedErrorSpec } from './_error';

import {
  DEFAULT_AGENT_PROFILE_NAME,
  DisposableStore,
  IAtomicDocumentStore,
  IBootstrapService,
  IFileSystemStorageService,
  IHostFileSystem,
  IInstantiationService,
  agentScopeOf,
  sessionScopeOf,
  workspacePersistenceScope,
  IAgentLifecycleService,
  IAgentLoopService,
  IAgentPermissionModeService,
  IAgentPlanService,
  IAgentTaskService,
  IAgentTokenCountingService,
  IAgentProfileService,
  IAgentToolPolicyService,
  IAgentPromptService,
  IAgentSkillService,
  IAgentUsageService,
  IAgentGoalService,
  IConfigService,
  IEventBus,
  IEventDispatcher,
  IEventService,
  IFileService,
  IModelAliasService,
  IModelService,
  ISessionMediaStore,
  ISessionMetadata,
  ISessionIndex,
  ISessionAgentProfileCatalog,
  ISessionDispatchService,
  ISessionSkillCatalog,
  isUserActivatableSkillType,
  promptMetadataTextFromContentParts,
  ProfileError,
  PromptDeliveryReasonChanged,
  PromptSteered,
  SubagentCompleted,
  SubagentFailed,
  SubagentStarted,
  SubagentTask,
  emitAgentRunSpawned,
  ILogService,
  ISessionSubagentService,
  type ISyncDisposable,
  submitReservedSkillPrompt,
  type PromptCompletion,
  type PromptExecutionBinding,
  type PromptHandle,
  type PromptQueueSnapshot,
  type PromptReservation,
  type PromptWithSkillsResult,
  reservePrompt,
  promptRetryFor,
  bundledSkillActivations,
  ISessionContext,
  ISessionManager,
  IWorkAdmissionService,
  ITelemetryService,
  applyPromptMetadataUpdate,
  isError2,
  Error2,
  ErrorCodes,
  sessionMediaOriginalsDir,
  type ISessionScopeHandle,
  type Scope,
} from '@kiki/agent-core-v2';
import {
  turnAbortResponseSchema,
  ErrorCode,
  promptAbortResponseSchema,
  promptItemSchema,
  promptListResponseSchema,
  promptMoveRequestSchema,
  promptMoveResultSchema,
  promptReplaceRequestSchema,
  promptReplaceResultSchema,
  promptSteerRequestSchema,
  promptSteerSubmissionRequestSchema,
  promptSteerResultSchema,
  promptSubmissionSchema,
  promptSubmitResultSchema,
  promptSubmitReceiptSchema,
  promptTimingRequestSchema,
  promptTimingResultSchema,
  promptHoldRequestSchema,
  promptHoldResultSchema,
  modelSwitchInputSchema,
  modelSwitchReceiptSchema,
  queuedModelSwitchSchema,
  modelSwitchActionSchema,
  resolveModelSwitchPolicy,
  validateSupportedOutputSchema,
  type PromptSkillActivation,
} from '@kiki/protocol';
import { toErrorMessage } from '@kiki/agent-core-v2/_base/errors/errorMessage';
import { abortable } from '@kiki/agent-core-v2/_base/utils/abort';
import { validatePromptRuntimeControls } from '@kiki/agent-core-v2/agent/prompt/runtimeControls';
import { promptLaunchFailure } from '@kiki/agent-core-v2/agent/prompt/promptFailure';
import { PromptAborted } from '@kiki/agent-core-v2/agent/prompt/promptService';
import { PromptOutcomeCommitted } from '@kiki/agent-core-v2/agent/prompt/promptReplay';
import { PersistedModelSwitchReader } from '@kiki/agent-core-v2/agent/prompt/modelSwitchQueueRead';
import { ICpuWorkerService } from '@kiki/agent-core-v2/app/cpuWorker/cpuWorkerService';
import { delegatorRef } from '@kiki/agent-core-v2/session/agentLifecycle/subagentMetadata';
import { COLLABORATION_TASK_NAME_LABEL } from '@kiki/agent-core-v2/session/agentCollaboration/registry';
import { latestAssistantText } from '@kiki/agent-core-v2/session/subagent/runAgentTurn';
import { IAgentContextMemoryService } from '@kiki/agent-core-v2/agent/contextMemory/contextMemory';
import type { ProfileModelBinding } from '@kiki/agent-core-v2/agent/profile/profileOps';
import { MODEL_SWITCH_SECTION, type ModelSwitchPreferencesConfig } from '@kiki/agent-core-v2/app/modelSwitchPreferences/configSection';
import {
  PERSISTED_AGENT_PROFILE_INLINE_BYTE_BUDGET,
  readPersistedAgentProfileSnapshot,
} from '@kiki/agent-core-v2/session/agentProfileSnapshot';
import { readColdSessionMeta } from '../services/snapshot/coldSessionMeta';
import { ensurePromptAuthReady } from '../lib/promptAuth';
import { projectPromptContentParts } from '../services/messages/messageProjection';
import { prepareReplacementMedia, retainConversationTarget } from '../services/messages/conversationTarget';
import { z } from 'zod';

import { errEnvelope, okEnvelope } from '../envelope';
import {
  assertPromptFileRefs,
  contentToCoreParts,
  resolvePromptMediaFiles,
  resolvePromptSessionMediaRefs,
  sessionPromptFiles,
  type PromptMediaPreparation,
} from '../lib/promptMedia';
import { requestLog } from '../lib/requestLog';
import { withReplyCloseSignal } from '../procedures/requestSignal';
import { publishedInlineMediaReader } from '../services/publishedMedia';
import type { TranscriptService } from '../services/transcript/transcriptService';
import { acquireSessionOperation, withSessionOperation, type SessionOperationLease } from '../lib/sessionOperationLease';
import { observeRestore, timeRestorePhase, withRestoreDeadline } from '@kiki/agent-core-v2/session/agentLifecycle/restoreTiming';
import { defineRoute } from '../middleware/defineRoute';
import { MAIN_AGENT_ID } from '../transport/mainAgent';
import { ensureSessionAgent } from '../lib/sessionAgent';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { parseActionSuffix } from './action-suffix';
import { KLIENT_CALL_BODY_LIMIT_BYTES } from '../transport/klient/registerKlientHttp';
import {
  PromptIngress,
  type ExternalUncertaintySettlement,
  type PromptIngressExecution,
  type PromptIngressResult,
} from '../services/promptIngress';
import { mountRoute, type RouteHost } from '../middleware/routeHost';

export const PROMPT_BODY_LIMIT_BYTES = KLIENT_CALL_BODY_LIMIT_BYTES;

const sessionIdParamSchema = z.object({
  session_id: z.string().min(1),
});

const promptActionQuerySchema = z.object({
  agent_id: z.string().min(1).optional(),
  admission: z.literal('durable').optional(),
  queued_only: z.literal('true').optional(),
}).strict();

const validationDetailsSchema = z.array(z.object({ path: z.string(), message: z.string() }));
const authProviderDetailsSchema = z.object({ provider_id: z.string() });
const authModelDetailsSchema = z.object({ model_id: z.string(), provider_id: z.string() }).partial();

function promptPayloadFingerprint(payload: z.infer<typeof promptSubmissionSchema>): string {
  const { wait: _wait, include_thinking: _includeThinking, preempt_foreground: _preemptForeground, ...stablePayload } = payload;
  const canonical = JSON.stringify(stablePayload, (_key, value: unknown) =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).toSorted(([left], [right]) => left < right ? -1 : left > right ? 1 : 0))
      : value,
  );
  return createHash('sha256').update(canonical).digest('hex');
}

function projectPromptRetryReceipt(id: string, receipt: import('@kiki/agent-core-v2').PromptRetryReceipt, fallbackContent: z.infer<typeof promptSubmissionSchema>['content']) {
  const replacements = new Map(receipt.resolvedParts?.map(({ index, content }) => [index, projectPromptContentParts(content)]));
  const content = receipt.message !== undefined
    ? projectPromptContentParts(receipt.message.content.slice(bundledSkillActivations(receipt.message.origin).length))
    : fallbackContent.flatMap((part, index) => replacements.get(index) ?? [part]);
  return promptSubmitResultSchema.parse({
    prompt_id: id, user_message_id: receipt.userMessageId ?? id, status: receipt.status,
    origin: receipt.message?.origin ?? receipt.origin, content,
    delivery_state: receipt.deliveryState, delivery_reason: receipt.deliveryReason,
    created_at: receipt.createdAt, append_timing: receipt.appendTiming, revision: receipt.revision,
  });
}

function requireSession(session: ISessionScopeHandle | undefined, sessionId: string): ISessionScopeHandle {
  if (session === undefined) {
    throw new Error2('session.not_found', `session ${sessionId} does not exist`);
  }
  return session;
}

async function resolvePromptFromSession(
  core: Scope,
  session: ISessionScopeHandle,
  agentId?: string,
) {
  const agent = await ensureSessionAgent(core, session, agentId);
  return {
    agent,
    agentId: agent.id,
    accessor: agent.accessor,
    prompt: agent.accessor.get(IAgentPromptService),
    skill: agent.accessor.get(IAgentSkillService),
    events: agent.accessor.get(IEventBus),
    profile: agent.accessor.get(IAgentProfileService),
    toolPolicy: agent.accessor.get(IAgentToolPolicyService),
  };
}

type ResolvedPromptAgent = Awaited<ReturnType<typeof resolvePromptFromSession>>;

interface PromptRunAdmission {
  readonly reservation: PromptReservation;
  fail(error: unknown): void;
}

async function admitPromptRun(
  core: Scope,
  session: ISessionScopeHandle,
  resolved: ResolvedPromptAgent,
  reservation: PromptReservation,
): Promise<PromptRunAdmission> {
  if (resolved.agentId === MAIN_AGENT_ID) return { reservation, fail: () => {} };
  const meta = (await session.accessor.get(ISessionMetadata).read()).agents?.[resolved.agentId];
  if (meta?.labels?.['branch'] === 'true' || meta?.labels?.['autonomousReceiptPolicy'] === 'local') {
    const subagents = session.accessor.get(ISessionSubagentService);
    const retained = subagents.retain(resolved.agentId);
    return {
      reservation: {
        id: reservation.id,
        dispose: () => reservation.dispose(),
        submit: async (message, execution, disabledTools, timing) => {
          try {
            const handle = await reservation.submit(message, execution, disabledTools, timing);
            void handle.completion.then(() => retained.dispose(), () => retained.dispose());
            return handle;
          } catch (error) { retained.dispose(); throw error; }
        },
      },
      fail: () => retained.dispose(),
    };
  }
  const parentRef = delegatorRef(meta);
  const parentId = parentRef?.kind === 'agent' ? parentRef.agentId : MAIN_AGENT_ID;
  if (parentId === resolved.agentId) {
    throw new Error2(ErrorCodes.CONFIG_INVALID, `Agent "${resolved.agentId}" cannot own its own prompt task`);
  }
  const parent = await resolvePromptFromSession(core, session, parentId);
  const binding = resolved.profile.data();
  const profileName = binding.profileName ?? binding.routeId ?? meta?.displayName ?? resolved.agentId;
  const taskName = meta?.labels?.[COLLABORATION_TASK_NAME_LABEL];
  const controller = new AbortController();
  let resolve!: (value: PromptCompletion | PromiseLike<PromptCompletion>) => void;
  let reject!: (error: unknown) => void;
  const completion = new Promise<PromptCompletion>((res, rej) => { resolve = res; reject = rej; });
  const completedReplySummary = (settlement: PromptCompletion): string => {
    const turnId = resolved.prompt.lookup(settlement.promptId)?.turnId;
    if (turnId === undefined) return '';
    try {
      const messages = resolved.accessor.get(IAgentContextMemoryService).get();
      return latestAssistantText(messages.filter((message) => message.source?.turnId === turnId));
    } catch {
      return '';
    }
  };
  const taskCompletion = completion.then((settlement) => {
    if (settlement.state === 'completed' || settlement.state === 'blocked') {
      const summary = completedReplySummary(settlement);
      return { result: summary !== '' ? summary : `Prompt ${settlement.state}` };
    }
    if (settlement.state === 'cancelled') {
      throw controller.signal.reason ?? new Error('terminated');
    }
    const error = settlement.result?.type === 'failed' ? settlement.result.error : undefined;
    throw error instanceof Error ? error : new Error(error === undefined ? 'Prompt failed' : toErrorMessage(error));
  });
  void taskCompletion.catch(() => {});
  const tasks = parent.accessor.get(IAgentTaskService);
  const dispatcher = parent.accessor.get(IEventDispatcher);
  const log = core.accessor.get(ILogService);
  const fail = (error: unknown): void => {
    const reason = controller.signal.aborted ? controller.signal.reason : error;
    reject(reason);
    controller.abort(reason);
  };
  let taskId: string | undefined;
  try {
    const signal = session.accessor.get(ISessionSubagentService).trackPromptRun(
      resolved.agentId, completion, controller.signal,
    );
    taskId = tasks.registerTask(
      new SubagentTask(
        {
          agentId: resolved.agentId,
          name: taskName,
          profileName,
          model: binding.modelAlias,
          thinkingEffort: binding.effectiveThinkingLevel ?? binding.thinkingLevel,
          thinkingEffortExplicit: binding.thinkingEffortExplicit,
          executorId: binding.executorId,
          executorProtocol: binding.executorProtocol,
          completion: taskCompletion,
        },
        meta?.userLabel ?? profileName,
        controller,
        taskName === undefined ? undefined : { taskName, agentType: profileName },
      ),
      { detached: true },
    );
    await tasks.suppressTerminalNotification(taskId);
    await session.accessor.get(ISessionDispatchService).recordRun(resolved.agentId, taskId);
    signal.throwIfAborted();
    emitAgentRunSpawned(parent.agent, resolved.agentId, {
      profileName,
      name: taskName,
      description: meta?.userLabel,
      runInBackground: true,
      model: binding.modelAlias,
      thinkingEffortExplicit: binding.thinkingEffortExplicit,
      executorId: binding.executorId,
      executorProtocol: binding.executorProtocol,
      taskId,
    });
    await dispatcher.dispatch(new SubagentStarted({ subagentId: resolved.agentId, taskId }));
    const admittedTaskId = taskId;
    void completion.then(
      (settlement) => {
        if (settlement.state === 'completed' || settlement.state === 'blocked') {
          return dispatcher.dispatch(new SubagentCompleted({
            subagentId: resolved.agentId,
            taskId: admittedTaskId,
            resultSummary: completedReplySummary(settlement),
          }));
        }
        const error = settlement.state === 'cancelled'
          ? 'terminated'
          : settlement.result?.type === 'failed'
            ? toErrorMessage(settlement.result.error)
            : 'Prompt failed';
        return dispatcher.dispatch(new SubagentFailed({ subagentId: resolved.agentId, taskId: admittedTaskId, error }));
      },
      (error) => dispatcher.dispatch(new SubagentFailed({
        subagentId: resolved.agentId,
        taskId: admittedTaskId,
        error: error instanceof Error ? error.message : toErrorMessage(error),
      })),
    ).catch((error) => log.warn('prompt task lifecycle publication failed', { agentId: resolved.agentId, error: toErrorMessage(error) }));
    return {
      reservation: {
        id: reservation.id,
        dispose: () => reservation.dispose(),
        submit: async (message, execution, disabledTools, timing) => {
          try {
            signal.throwIfAborted();
            const handle = await reservation.submit(message, execution, disabledTools, timing, signal);
            resolve(handle.completion);
            return handle;
          } catch (error) {
            fail(error);
            throw error;
          }
        },
      },
      fail,
    };
  } catch (error) {
    fail(error);
    if (taskId !== undefined) await tasks.stop(taskId, 'Prompt admission failed');
    throw error;
  }
}

async function assertActivatableSkills(
  catalog: ISessionSkillCatalog,
  skills: readonly PromptSkillActivation[],
): Promise<void> {
  await catalog.ready;
  for (const skill of skills) {
    const definition = catalog.catalog.getSkill(skill.name);
    if (definition === undefined) {
      throw new Error2(ErrorCodes.SKILL_NOT_FOUND, `Skill "${skill.name}" was not found`);
    }
    if (!isUserActivatableSkillType(definition.metadata.type)) {
      throw new Error2(
        ErrorCodes.SKILL_TYPE_UNSUPPORTED,
        `Skill "${definition.name}" cannot be activated by the user`,
      );
    }
  }
}

async function validateProfileSelection(
  session: ISessionScopeHandle,
  profile: IAgentProfileService,
  profileName: string,
): Promise<void> {
  const current = profile.data();
  if (current.profileName === profileName) return;
  if (current.routeId !== undefined) {
    throw new Error2(
      ErrorCodes.REQUEST_INVALID,
      `agent route is already bound to "${current.routeId}"; cannot switch profile in this session`,
    );
  }
  const catalog = session.accessor.get(ISessionAgentProfileCatalog);
  await catalog.ready;
  const selected = profileName === DEFAULT_AGENT_PROFILE_NAME
    ? catalog.getDefault()
    : catalog.get(profileName);
  if (selected !== undefined) return;
  const available = catalog.list().map((item) => item.name).join(', ');
  throw new Error2(
    ErrorCodes.REQUEST_INVALID,
    `Unknown agent profile: "${profileName}". Available profiles: ${available}`,
  );
}

export function registerPromptsRoutes(app: RouteHost, core: Scope, transcriptService?: TranscriptService): void {
  const resolveExternalSettlementFromPrompt = (
    prompt: IAgentPromptService,
    promptId: string,
  ): ExternalUncertaintySettlement | undefined => {
    const info = prompt.lookup(promptId);
    if (info?.steered === true) return { kind: 'steered' };
    if (info?.phase === 'launched') {
      return { kind: 'queued', deliveryReason: 'executor_deferred' };
    }
    if (
      info?.phase === 'terminal' &&
      (info.turnId !== undefined ||
        info.terminal?.turnId !== undefined ||
        (info.terminal !== undefined && info.terminal.state !== 'cancelled'))
    ) {
      return { kind: 'queued', deliveryReason: 'executor_deferred' };
    }
    const pending = prompt.list().pending.find((item) => item.id === promptId);
    if (pending?.deliveryReason === 'executor_deferred' || pending?.deliveryReason === 'no_active_turn') {
      return { kind: 'queued', deliveryReason: pending.deliveryReason };
    }
    return undefined;
  };
  const ingress = new PromptIngress(core, {
    resolveExternalSettlement: (sessionId, agentId, promptId) => {
      const prompt = core.accessor.get(ISessionManager).get(sessionId)?.accessor.get(IAgentLifecycleService).get(agentId)?.accessor.get(IAgentPromptService);
      return prompt === undefined ? undefined : resolveExternalSettlementFromPrompt(prompt, promptId);
    },
    projectDelivery: (sessionId, agentId, result) => {
      if (result.delivery_state !== 'accepted') return result;
      const prompt = core.accessor.get(ISessionManager).get(sessionId)?.accessor.get(IAgentLifecycleService).get(agentId)?.accessor.get(IAgentPromptService);
      const state = prompt === undefined ? undefined : nativeSteerState(prompt, result.prompt_id);
      return state === undefined ? result : projectNativeSteer(result, state);
    },
    submit: async (sessionId, execution) => {
      let result: PromptIngressResult | undefined;
      await executeSubmit({ id: execution.body.prompt_id!, params: { session_id: sessionId }, body: execution.body, query: {} },
        { send: payload => {
          const data = (payload as { data: PromptIngressResult }).data;
          result = { ...promptSubmitResultSchema.parse(data), resolved_parts: data.resolved_parts };
        } }, execution);
      if (result === undefined) throw new Error2(ErrorCodes.INTERNAL, 'Prompt admission returned no receipt.');
      return result;
    },
    cancel: async (sessionId, agentId, promptId, signal, queuedOnly) => {
      const lease = await acquireSessionOperation(core, sessionId, 'prompt-ingress-cancel', signal, { priority: 'interactive' });
      try {
        const resolved = await abortable(resolvePromptFromSession(core, requireSession(lease.handle, sessionId), agentId), signal);
        signal.throwIfAborted();
        if (resolved.prompt.lookup(promptId) === undefined) return;
        if (queuedOnly === true) {
          await resolved.prompt.abortQueued(promptId);
        } else {
          await resolved.prompt.abortDurably(promptId);
        }
      } catch (error) {
        if (!isError2(error) || error.code !== ErrorCodes.PROMPT_ALREADY_COMPLETED) throw error;
      } finally { await lease.dispose(); }
    },
  });
  const reconcileSubscriptions = new DisposableStore();
  const sessionReconcileScopes = new Map<string, DisposableStore>();
  const attachSessionExternalReconcile = (session: ISessionScopeHandle) => {
    const sessionId = session.accessor.get(ISessionContext).sessionId;
    void sessionReconcileScopes.get(sessionId)?.dispose();
    const sessionScope = new DisposableStore();
    sessionReconcileScopes.set(sessionId, sessionScope);
    const lifecycle = session.accessor.get(IAgentLifecycleService);
    const agentScopes = new Map<string, { readonly scope: DisposableStore; readonly controller: AbortController }>();
    const disposeAgentScope = (agentId: string) => {
      const entry = agentScopes.get(agentId);
      if (entry === undefined) return;
      agentScopes.delete(agentId);
      entry.controller.abort();
      void entry.scope.dispose();
    };
    const ensureAgentEntry = (agent: { readonly id: string; readonly accessor: { get<T>(id: import('@kiki/agent-core-v2').ServiceIdentifier<T>): T } }) => {
      const existing = agentScopes.get(agent.id);
      if (existing !== undefined) return existing;
      const scope = new DisposableStore();
      const controller = new AbortController();
      const entry = { scope, controller };
      agentScopes.set(agent.id, entry);
      scope.add(agent.accessor.get(IInstantiationService).onWillDispose(() => {
        if (agentScopes.get(agent.id) === entry) disposeAgentScope(agent.id);
        else controller.abort();
      }));
      return entry;
    };
    const attachAgent = (agent: { readonly id: string; readonly accessor: { get<T>(id: import('@kiki/agent-core-v2').ServiceIdentifier<T>): T } }) => {
      disposeAgentScope(agent.id);
      const { scope: agentScope } = ensureAgentEntry(agent);
      const bus = agent.accessor.get(IEventBus);
      agentScope.add(bus.subscribe(PromptSteered, (event) => {
        for (const promptId of event.promptIds) {
          void ingress.reconcileExternalUncertainty(sessionId, agent.id, promptId, { kind: 'steered' });
        }
      }));
      agentScope.add(bus.subscribe(PromptDeliveryReasonChanged, (event) => {
        if (event.deliveryReason === 'executor_deferred' || event.deliveryReason === 'no_active_turn') {
          void ingress.reconcileExternalUncertainty(sessionId, agent.id, event.promptId, {
            kind: 'queued',
            deliveryReason: event.deliveryReason,
          });
        }
      }));
    };
    const reconcileAgentPersisted = (agent: { readonly id: string; readonly accessor: { get<T>(id: import('@kiki/agent-core-v2').ServiceIdentifier<T>): T } }) => {
      const { controller } = ensureAgentEntry(agent);
      if (controller.signal.aborted) return;
      let prompt: IAgentPromptService;
      try {
        prompt = agent.accessor.get(IAgentPromptService);
      } catch {
        return;
      }
      void ingress.reconcilePersistedExternalHolds(
        sessionId,
        agent.id,
        (promptId) => controller.signal.aborted ? undefined : resolveExternalSettlementFromPrompt(prompt, promptId),
        controller.signal,
      ).catch((error) => {
        if (controller.signal.aborted) return;
        core.accessor.get(ILogService).warn('failed to reconcile persisted external prompt holds', {
          sessionId,
          agentId: agent.id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    };
    sessionScope.add({
      dispose: () => {
        for (const agentId of agentScopes.keys()) disposeAgentScope(agentId);
      },
    });
    sessionScope.add(session.accessor.get(IInstantiationService).onWillDispose(() => {
      if (sessionReconcileScopes.get(sessionId) === sessionScope) {
        sessionReconcileScopes.delete(sessionId);
      }
      void sessionScope.dispose();
    }));
    sessionScope.add(lifecycle.onWillCreate((agent) => attachAgent(agent)));
    sessionScope.add(lifecycle.onDidCreate((agent) => reconcileAgentPersisted(agent)));
    if (lifecycle.onWillRemove !== undefined) {
      sessionScope.add(lifecycle.onWillRemove((agentId) => disposeAgentScope(agentId)));
    }
    sessionScope.add(lifecycle.onDidDispose((agentId) => disposeAgentScope(agentId)));
    for (const agent of lifecycle.list()) {
      attachAgent(agent);
      reconcileAgentPersisted(agent);
    }
  };
  const sessionManager = core.accessor.get(ISessionManager);
  for (const session of sessionManager.list()) attachSessionExternalReconcile(session);
  if (sessionManager.onDidCreateSession !== undefined) {
    reconcileSubscriptions.add(sessionManager.onDidCreateSession(({ handle }) => {
      attachSessionExternalReconcile(handle);
    }));
  }
  if (sessionManager.onWillCloseSession !== undefined) {
    reconcileSubscriptions.add(sessionManager.onWillCloseSession(({ sessionId }) => {
      void sessionReconcileScopes.get(sessionId)?.dispose();
      sessionReconcileScopes.delete(sessionId);
    }));
  }
  if (sessionManager.onDidCloseSession !== undefined) {
    reconcileSubscriptions.add(sessionManager.onDidCloseSession(({ sessionId }) => {
      void sessionReconcileScopes.get(sessionId)?.dispose();
      sessionReconcileScopes.delete(sessionId);
    }));
  }
  app.addHook?.('preClose', () => {
    void reconcileSubscriptions.dispose();
    for (const scope of sessionReconcileScopes.values()) void scope.dispose();
    sessionReconcileScopes.clear();
    return ingress.close();
  });
  app.addHook?.('onListen', async () => { ingress.start(); });
  let modelSwitchReader: PersistedModelSwitchReader | undefined;
  const switchParams = z.object({ session_id: z.string().min(1), agent_id: z.string().min(1) });
  const operationParams = switchParams.extend({ operation_id: z.string().min(1) });
  const switchPath = '/sessions/{session_id}/agents/{agent_id}/model-switches';
  const readColdModelSwitches = async (
    session_id: string,
    agent_id: string,
    req: FastifyRequest,
    reply: FastifyReply,
  ) => {
    const live = core.accessor.get(ISessionManager).get(session_id);
    const summary = live === undefined ? await core.accessor.get(ISessionIndex).get(session_id) : undefined;
    if (live === undefined && summary === undefined) {
      throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${session_id} does not exist`);
    }
    const workspaceId = live?.accessor.get(ISessionContext).workspaceId ?? summary!.workspaceId;
    if (!/^[a-zA-Z0-9_-]+$/.test(agent_id)) {
      throw new Error2(ErrorCodes.AGENT_NOT_FOUND, `agent ${agent_id} does not exist`);
    }
    if (agent_id !== MAIN_AGENT_ID) {
      const metadata = live !== undefined
        ? await live.accessor.get(ISessionMetadata).read()
        : await readColdSessionMeta(core, workspaceId, session_id);
      if (!Object.hasOwn(metadata?.agents ?? {}, agent_id)) {
        throw new Error2(ErrorCodes.AGENT_NOT_FOUND, `agent ${agent_id} does not exist`);
      }
    }
    let cpuWorkers: ICpuWorkerService | undefined;
    try { cpuWorkers = core.accessor.get(ICpuWorkerService); } catch { cpuWorkers = undefined; }
    modelSwitchReader ??= new PersistedModelSwitchReader({
      docs: core.accessor.get(IAtomicDocumentStore),
      storage: core.accessor.get(IFileSystemStorageService),
      files: core.accessor.get(IHostFileSystem),
      workers: cpuWorkers,
    });
    const sessionScope = live !== undefined
      ? live.accessor.get(ISessionContext).scope()
      : sessionScopeOf(
          workspacePersistenceScope(core.accessor.get(IBootstrapService).scope('sessions'), workspaceId),
          session_id,
        );
    return withReplyCloseSignal(
      reply,
      async (signal) => {
        if (transcriptService !== undefined && typeof transcriptService.hasColdWireMarker === 'function') {
          const hasSwitch = await transcriptService.hasColdWireMarker(session_id, agent_id, 'prompt.model_switch', signal);
          if (hasSwitch === false) return [];
        }
        return modelSwitchReader!.readReady(agentScopeOf(sessionScope, agent_id), signal);
      },
      req,
    );
  };
  const switchList = defineRoute({ method: 'GET', path: switchPath, params: switchParams,
    success: { data: z.array(queuedModelSwitchSchema) }, errors: { [ErrorCode.SESSION_NOT_FOUND]: {}, [ErrorCode.VALIDATION_FAILED]: {} },
    description: 'Read model switch queue and operation states', tags: ['prompts'], operationId: 'listModelSwitches' }, async (req, reply) => {
    try {
      const { session_id, agent_id } = req.params;
      const live = core.accessor.get(ISessionManager).get(session_id);
      const resident = live?.accessor.get(IAgentLifecycleService).get(agent_id);
      if (resident !== undefined) {
        reply.send(okEnvelope(resident.accessor.get(IAgentPromptService).listModelSwitches(), req.id));
        return;
      }
      const items = await readColdModelSwitches(session_id, agent_id, req, reply);
      reply.send(okEnvelope(items, req.id));
    } catch (error) { sendMappedError(reply, req, error); }
  });
  mountRoute(app, switchList);
  const switchSubmit = defineRoute({ method: 'POST', path: switchPath, params: switchParams, body: modelSwitchInputSchema,
    success: { data: modelSwitchReceiptSchema }, errors: { [ErrorCode.SESSION_NOT_FOUND]: {}, [ErrorCode.VALIDATION_FAILED]: {}, [ErrorCode.WORK_ADMISSION_FENCED]: {} },
    description: 'Queue a native model and context switch before the next model request', tags: ['prompts'], operationId: 'switchModel' }, async (req, reply) => {
    try {
      await withReplyCloseSignal(
        reply,
        (signal) => withSessionOperation(core, req.params.session_id, async (handle) => {
          signal.throwIfAborted();
          const session = requireSession(handle, req.params.session_id);
          const { agent_id } = req.params;
          if (!/^[a-zA-Z0-9_-]+$/.test(agent_id)) {
            throw new Error2(ErrorCodes.REQUEST_INVALID, 'Invalid agent_id');
          }
          if (sessionAccessToken(req) !== undefined && agent_id !== MAIN_AGENT_ID &&
              (await session.accessor.get(ISessionMetadata).read()).agents?.[agent_id] === undefined) {
            throw new Error2(ErrorCodes.REQUEST_INVALID, 'Invalid session access model-switch field: agent_id');
          }
          const resolved = await resolvePromptFromSession(core, session, agent_id);
          const logContext = { session_id: req.params.session_id, agent_id, operation_id: req.body.operationId, model: req.body.model, mode: req.body.mode };
          let receipt;
          try {
            receipt = await resolved.prompt.switchModel(req.body);
          } catch (error) {
            core.accessor.get(ILogService).warn('model switch submission rejected', { ...logContext, outcome: 'rejected', error_code: error instanceof Error2 ? error.code : 'unexpected_error' });
            throw error;
          }
          core.accessor.get(ILogService).info('model switch submission accepted', { ...logContext, outcome: 'accepted', receipt_state: receipt.state });
          reply.send(okEnvelope(receipt, req.id));
        }, signal),
        req,
      );
    } catch (error) { sendMappedError(reply, req, error); }
  });
  mountRoute(app, switchSubmit);
  const switchRead = defineRoute({ method: 'GET', path: `${switchPath}/{operation_id}`, params: operationParams,
    success: { data: modelSwitchReceiptSchema.nullable() }, errors: { [ErrorCode.SESSION_NOT_FOUND]: {}, [ErrorCode.VALIDATION_FAILED]: {} },
    description: 'Read a model switch by its idempotent operation ID', tags: ['prompts'], operationId: 'getModelSwitch' }, async (req, reply) => {
    try {
      const { session_id, agent_id, operation_id } = req.params;
      const live = core.accessor.get(ISessionManager).get(session_id);
      const resident = live?.accessor.get(IAgentLifecycleService).get(agent_id);
      if (resident !== undefined) {
        reply.send(okEnvelope(resident.accessor.get(IAgentPromptService).getModelSwitch(operation_id) ?? null, req.id));
        return;
      }
      const items = await readColdModelSwitches(session_id, agent_id, req, reply);
      const matched = items.find((item) => item.input.operationId === operation_id);
      reply.send(okEnvelope(matched?.receipt ?? null, req.id));
    } catch (error) { sendMappedError(reply, req, error); }
  });
  mountRoute(app, switchRead);
  const switchAction = defineRoute({ method: 'POST', path: `${switchPath}/{operation_id}`, params: operationParams, body: modelSwitchActionSchema,
    success: { data: modelSwitchReceiptSchema }, errors: { [ErrorCode.SESSION_NOT_FOUND]: {}, [ErrorCode.VALIDATION_FAILED]: {}, [ErrorCode.WORK_ADMISSION_FENCED]: {} },
    description: 'Edit, cancel, reorder, hold or recover a model switch operation', tags: ['prompts'], operationId: 'recoverModelSwitch' }, async (req, reply) => {
    try {
      await withSessionOperation(core, req.params.session_id, async (handle) => {
        const resolved = await resolvePromptFromSession(core, requireSession(handle, req.params.session_id), req.params.agent_id);
        const id = req.params.operation_id;
        const action = req.body;
        let receipt;
        const logContext = { session_id: req.params.session_id, agent_id: req.params.agent_id, operation_id: id, action: action.action };
        try {
          if (action.action === 'update') receipt = await resolved.prompt.updateModelSwitch({ ...action.input, operationId: id }, action.expectedRevision);
          else if (action.action === 'cancel') receipt = await resolved.prompt.cancelModelSwitch(id);
          else if (action.action === 'move' || action.action === 'hold') {
            if (action.action === 'move') resolved.prompt.move(id, action.targetIndex);
            else resolved.prompt.setEditHold(id, action.held);
            receipt = resolved.prompt.getModelSwitch(id);
          } else receipt = await resolved.prompt.recoverModelSwitch(id, action.action, action.mode);
        } catch (error) {
          core.accessor.get(ILogService).warn('model switch action failed', { ...logContext, outcome: 'rejected', error_code: error instanceof Error2 ? error.code : 'unexpected_error' });
          throw error;
        }
        if (receipt === undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, `Unknown model switch ${id}`);
        core.accessor.get(ILogService).info('model switch action applied', { ...logContext, outcome: 'applied', receipt_state: receipt.state });
        reply.send(okEnvelope(receipt, req.id));
      });
    } catch (error) { sendMappedError(reply, req, error); }
  });
  mountRoute(app, switchAction);
  const listRoute = defineRoute(
    {
      method: 'GET',
      path: '/sessions/{session_id}/prompts',
      params: sessionIdParamSchema,
      querystring: z.object({ admission: z.literal('durable').optional(), agent_id: z.string().min(1).optional(), cursor: z.string().optional(), observe: z.literal('true').optional() }),
      success: { data: promptListResponseSchema },
      errors: { [ErrorCode.SESSION_NOT_FOUND]: {} },
      description: 'List the active prompt and queued prompts for a session',
      tags: ['prompts'],
      operationId: 'listPrompts',
    },
    async (req, reply) => {
      try {
        const { session_id } = req.params;
        if (req.query.admission === 'durable') {
          const page = await ingress.list(session_id, req.query.agent_id, req.query.cursor);
          reply.send(okEnvelope({ active: null, queued: [], ingress: page.items, ingress_next_cursor: page.nextCursor }, req.id));
          return;
        }
        if (req.query.observe === 'true') {
          const live = core.accessor.get(ISessionManager).get(session_id);
          if (live !== undefined) {
            const agent = live.accessor.get(IAgentLifecycleService).get(req.query.agent_id ?? MAIN_AGENT_ID);
            reply.send(okEnvelope(agent === undefined
              ? { active: null, queued: [] }
              : projectPromptList(agent.accessor.get(IAgentPromptService).list()), req.id));
            return;
          }
          const summary = await core.accessor.get(ISessionIndex).get(session_id);
          if (summary === undefined) throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${session_id} does not exist`);
          reply.send(okEnvelope({ active: null, queued: [] }, req.id));
          return;
        }
        await withSessionOperation(core, session_id, async (handle) => {
          const session = requireSession(handle, session_id);
          const result = projectPromptList((await resolvePromptFromSession(core, session, req.query.agent_id)).prompt.list());
          reply.send(okEnvelope(result, req.id));
        });
      } catch (error) {
        sendMappedError(reply, req, error);
      }
    },
  );
  mountRoute(app, listRoute);
  const ingressRead = defineRoute({ method: 'GET', path: '/sessions/{session_id}/prompts/{prompt_id}',
    params: sessionIdParamSchema.extend({ prompt_id: z.string().min(1).max(256) }),
    querystring: z.object({ admission: z.literal('durable'), agent_id: z.string().min(1).optional() }),
    success: { data: promptItemSchema }, errors: { [ErrorCode.SESSION_NOT_FOUND]: {}, [ErrorCode.PROMPT_NOT_FOUND]: {} },
    description: 'Read a saved durable request without restoring its agent', tags: ['prompts'], operationId: 'getDurablePrompt' }, async (req, reply) => {
    try {
      const item = await ingress.lookup(req.params.session_id, req.query.agent_id ?? MAIN_AGENT_ID, req.params.prompt_id);
      if (item === undefined) throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'Saved request not found.');
      reply.send(okEnvelope(promptItemSchema.parse(item), req.id));
    }
    catch (error) { sendMappedError(reply, req, error); }
  });
  mountRoute(app, ingressRead);

  const promptSubmissionErrors = {
    [ErrorCode.VALIDATION_FAILED]: { detailsSchema: validationDetailsSchema },
    [ErrorCode.SKILL_NOT_FOUND]: {},
    [ErrorCode.SKILL_NOT_ACTIVATABLE]: {},
    [ErrorCode.AUTH_PROVISIONING_REQUIRED]: {},
    [ErrorCode.AUTH_TOKEN_MISSING]: { detailsSchema: authProviderDetailsSchema },
    [ErrorCode.AUTH_TOKEN_UNAUTHORIZED]: { detailsSchema: authProviderDetailsSchema },
    [ErrorCode.AUTH_MODEL_NOT_RESOLVED]: { detailsSchema: authModelDetailsSchema },
    [ErrorCode.SESSION_NOT_FOUND]: {},
    [ErrorCode.PROMPT_ID_CONFLICT]: {},
    [ErrorCode.PROMPT_ALREADY_COMPLETED]: { dataSchema: z.object({ aborted: z.literal(false) }) },
    [ErrorCode.WORK_ADMISSION_FENCED]: {},
  };
  const submitRoute = defineRoute(
    {
      method: 'POST',
      path: '/sessions/{session_id}/prompts',
      body: promptSubmissionSchema,
      params: sessionIdParamSchema,
      querystring: z.object({ receipt: z.literal('true').optional() }).strict(),
      success: { data: z.union([promptItemSchema, promptSubmitReceiptSchema]) },
      errors: promptSubmissionErrors,
      description: 'Submit a prompt; requests with a client prompt_id replay an accepted matching receipt',
      tags: ['prompts'],
      operationId: 'submitPrompt',
    },
    (req, reply) => withReplyCloseSignal(reply, signal => executeSubmit(req, reply, undefined, signal)),
  );
  async function executeSubmit(
    req: { id: string; params: { session_id: string }; body: z.infer<typeof promptSubmissionSchema>; query: { receipt?: 'true' } },
    reply: { code?(status: number): { send(payload: unknown): unknown }; send(payload: unknown): unknown },
    ingressExecution?: PromptIngressExecution,
    requestSignal?: AbortSignal,
  ): Promise<void> {
    const effectiveDeliveryMode = resolveEffectiveDeliveryMode(core, req);
    try {
      await core.accessor.get(IWorkAdmissionService).run('rest-prompt', () => executeSubmitAdmitted(req, reply, effectiveDeliveryMode, ingressExecution, requestSignal));
    } catch (error) {
      if (ingressExecution !== undefined) throw error;
      const bootstrap = core.accessor.get(IBootstrapService);
      const outboxManaged = bootstrap.getEnv('KIKI_RUNTIME_MANAGED') === '1' || bootstrap.getEnv('KIKI_DESKTOP_BUNDLED') === '1';
      if (sessionAccessToken(req) === undefined && isError2(error) && error.code === ErrorCodes.WORK_ADMISSION_FENCED && req.body.prompt_id !== undefined && outboxManaged) {
        try {
          const body = { ...req.body, admission: undefined };
          const live = core.accessor.get(ISessionManager).get(req.params.session_id);
          const liveAgent = effectiveDeliveryMode === 'steer'
            ? live?.accessor.get(IAgentLifecycleService).get(req.body.agent_id ?? MAIN_AGENT_ID) : undefined;
          const steerTarget = effectiveDeliveryMode === 'steer'
            ? { turnId: liveAgent?.accessor.get(IAgentLoopService).status().activeTurnId,
              promptId: liveAgent?.accessor.get(IAgentPromptService).list().active?.id }
            : undefined;
          const item = await ingress.submitWaitingSwitch(req.params.session_id, body, promptPayloadFingerprint(body), steerTarget);
          reply.send(okEnvelope(req.query.receipt === 'true' ? promptSubmitReceiptSchema.parse(item) : item, req.id));
        } catch (outboxError) { sendMappedError(reply, req, outboxError); }
        return;
      }
      sendMappedError(reply, req, error);
    }
  }

  async function executeSubmitAdmitted(
    req: { id: string; params: { session_id: string }; body: z.infer<typeof promptSubmissionSchema>; query: { receipt?: 'true' } },
    reply: { code?(status: number): { send(payload: unknown): unknown }; send(payload: unknown): unknown },
    effectiveDeliveryMode: z.infer<typeof promptSubmissionSchema>['delivery_mode'],
    ingressExecution?: PromptIngressExecution,
    requestSignal?: AbortSignal,
  ): Promise<void> {
      const signal = ingressExecution?.signal ?? requestSignal;
      const { session_id } = req.params;
      const live = core.accessor.get(ISessionManager).get(session_id);
      const liveAgent = effectiveDeliveryMode === 'steer'
        ? live?.accessor.get(IAgentLifecycleService).get(req.body.agent_id ?? MAIN_AGENT_ID) : undefined;
      const steerTarget = ingressExecution === undefined
        ? { turnId: liveAgent?.accessor.get(IAgentLoopService).status().activeTurnId,
          promptId: liveAgent?.accessor.get(IAgentPromptService).list().active?.id }
        : ingressExecution.steerTarget;
      let preparedMedia: PromptMediaPreparation | undefined;
      let reservation: PromptReservation | undefined;
      let lease: SessionOperationLease | undefined;
      let enqueued = false;
      let budgetRelease: (() => void) | undefined;
      let budgetAttachedToTurn = false;
      let waitObserver: PromptWaitObserver | undefined;
      let submittedHandle: PromptHandle | undefined;
      let retryContentRanges: readonly import('@kiki/agent-core-v2').PromptContentRange[] | undefined;
      const log = core.accessor.get(ILogService);
      const logContext = { sessionId: session_id, agentId: req.body.agent_id ?? 'main', promptId: req.body.prompt_id, requestId: req.id };
      const phase = <T>(name: string, action: () => Promise<T>) => observeRestore(progress => ingressExecution?.onRestoreProgress(progress), () => withRestoreDeadline(() => timeRestorePhase(log, logContext, name, action)));
      const admissionSubphases: Record<string, number> = {};
      const recordSubphase = (name: string, elapsedMs: number): void => {
        admissionSubphases[name] = elapsedMs;
        if (log.level === 'debug') {
          log.debug('prompt admission subphase', { ...logContext, subphase: name, elapsedMs });
        }
      };
      const subphase = async <T>(name: string, action: () => Promise<T>): Promise<T> => {
        const started = performance.now();
        try {
          return await action();
        } finally {
          recordSubphase(name, Number((performance.now() - started).toFixed(2)));
        }
      };
      const syncSubphase = <T>(name: string, action: () => T): T => {
        const started = performance.now();
        try {
          return action();
        } finally {
          recordSubphase(name, Number((performance.now() - started).toFixed(2)));
        }
      };
      const sendResult = (result: z.input<typeof promptItemSchema> & Pick<PromptIngressResult, 'resolved_parts'>) => {
        const agent_id = result.agent_id ?? (req.body.agent_id !== undefined && req.body.agent_id !== MAIN_AGENT_ID ? req.body.agent_id : undefined);
        const withAgent = agent_id === undefined ? result : { ...result, agent_id };
        const resolved_parts = withAgent.resolved_parts ?? (retryContentRanges ?? preparedMedia?.sourceRanges)?.map(({ index, start, end }) => ({ index, content: withAgent.content.slice(start, end) }));
        const data = req.query.receipt === 'true' ? promptSubmitReceiptSchema.parse({ ...withAgent, resolved_parts })
          : ingressExecution === undefined ? withAgent : { ...withAgent, resolved_parts };
        return reply.send(okEnvelope(data, req.id));
      };
      try {
        if (req.body.admission === 'durable' && req.body.wait === true) {
          reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, 'wait=true cannot be combined with admission="durable"', req.id));
          return;
        }
        if (req.body.output_schema !== undefined) {
          const schemaIssues = validateSupportedOutputSchema(req.body.output_schema);
          if (schemaIssues.length > 0) {
            reply.send(
              errEnvelope(
                ErrorCode.VALIDATION_FAILED,
                `Unsupported output_schema: ${schemaIssues.map((i) => `${i.path || '$'}: ${i.message}`).join('; ')}`,
                req.id,
              ),
            );
            return;
          }
        }
        const accessToken = sessionAccessToken(req);
        const accessStore = sessionAccessStore(req);
        if (accessToken !== undefined && accessStore !== undefined && ingressExecution === undefined) {
          const estimatedTokens = Math.max(1, Math.ceil(JSON.stringify(req.body.content).length / 4));
          const budget = accessStore.admitBudget(accessToken, estimatedTokens);
          if (!budget.ok) {
            if (reply.code !== undefined) {
              reply.code(429).send(errEnvelope(ErrorCode.RATE_LIMITED, budget.reason, req.id));
            } else {
              reply.send(errEnvelope(ErrorCode.RATE_LIMITED, budget.reason, req.id));
            }
            return;
          }
          budgetRelease = budget.release;
        }
        if (ingressExecution === undefined) {
          await assertAliasRepointConfirmedBeforeEnqueue(core, session_id, live, req.body, signal);
        }
        if (req.body.admission === 'durable' && ingressExecution === undefined) {
          const body = { ...req.body, admission: undefined };
          const releasePreempt = preemptLiveDurableSteer(core, live, liveAgent, req.body, effectiveDeliveryMode, steerTarget);
          try {
            sendResult(await ingress.submit(session_id, body, promptPayloadFingerprint(body), steerTarget, releasePreempt));
          } catch (error) {
            releasePreempt?.();
            throw error;
          }
          return;
        }
        lease = await phase('prompt_acquire', () => acquireSessionOperation(core, session_id, 'operation', signal, { priority: 'interactive' }));
        const session = requireSession(lease.handle, session_id);
        if (sessionAccessToken(req) !== undefined && req.body.agent_id !== undefined && req.body.agent_id !== MAIN_AGENT_ID &&
            (await session.accessor.get(ISessionMetadata).read()).agents?.[req.body.agent_id] === undefined) {
          throw new Error2(ErrorCodes.REQUEST_INVALID, 'Invalid session access prompt field: agent_id');
        }
        if (req.body.prompt_id === undefined && req.body.skills !== undefined) {
          await assertActivatableSkills(session.accessor.get(ISessionSkillCatalog), req.body.skills);
        }
        const isPlainTextOnly = req.body.content.every((part) => part.type === 'text');
        const sessionMedia = isPlainTextOnly ? undefined : session.accessor.get(ISessionMediaStore);
        const files = isPlainTextOnly
          ? undefined
          : (ingressExecution?.files ?? sessionPromptFiles(core.accessor.get(IFileService), sessionMedia!));
        if (!isPlainTextOnly && req.body.prompt_id === undefined) {
          await assertPromptFileRefs(req.body.content, files!);
        }
        const restoring = resolvePromptFromSession(core, session, req.body.agent_id);
        const resolved = await phase('prompt_ensure_main', () => signal === undefined ? restoring : abortable(restoring, signal));
        const retryPromptId = req.body.prompt_id;
        signal?.throwIfAborted();
        const retryFingerprint = retryPromptId === undefined ? undefined : ingressExecution?.fingerprint ?? promptPayloadFingerprint(req.body);
        let replayedSubmission = false;
        const submit = async () => {
        if (retryPromptId !== undefined && retryFingerprint !== undefined) {
          const receipt = await subphase('retry_lookup', () => promptRetryFor(resolved.prompt).lookup(retryPromptId, retryFingerprint));
          if (receipt !== undefined) {
            replayedSubmission = true;
            retryContentRanges = receipt.contentRanges;
            return projectPromptRetryReceipt(retryPromptId, receipt, req.body.content);
          }
        }
        const submittedContent = await subphase('media_and_refs', async () => {
          if (req.body.skills !== undefined) await assertActivatableSkills(session.accessor.get(ISessionSkillCatalog), req.body.skills);
          if (isPlainTextOnly) return req.body.content;
          await assertPromptFileRefs(req.body.content, files!);
          const resolveContent = (abortSignal?: AbortSignal) => resolvePromptSessionMediaRefs(req.body.content,
            sessionMedia!,
            transcriptService === undefined ? undefined : publishedInlineMediaReader(core, transcriptService, session_id, abortSignal),
            files!);
          return resolveContent(signal);
        });
        await subphase('auth_ready', () => ensurePromptAuthReady(session, resolved.accessor, {
          ...req.body,
          hasMedia: !isPlainTextOnly,
        }));

        if (!isPlainTextOnly) {
          const telemetry = core.accessor.get(ITelemetryService).withContext({ sessionId: session_id });
          let cpuWorker: ICpuWorkerService | undefined;
          try { cpuWorker = core.accessor.get(ICpuWorkerService); } catch { cpuWorker = undefined; }
          preparedMedia = await subphase('media_files', () => resolvePromptMediaFiles(
            submittedContent,
            files!,
            core.accessor.get(IBootstrapService).cacheDir,
            {
              telemetry,
              cpuWorker,
              sessionMedia: sessionMedia!,
              providerType: resolved.profile.getModelProviderType(req.body.model),
              resolveOriginalsDir: async () =>
                sessionMediaOriginalsDir(session.accessor.get(ISessionContext).sessionDir),
              resolveAttachmentsDir: async () =>
                join(session.accessor.get(ISessionContext).sessionDir, 'attachments'),
            },
          ));
        }
        const { parts } = syncSubphase('content_prepare', () => {
          const resolvedContent = preparedMedia === undefined ? submittedContent : preparedMedia.content;
          const nextParts = contentToCoreParts(resolvedContent);
          retryContentRanges = preparedMedia?.sourceRanges;
          if (nextParts.length !== resolvedContent.length && retryContentRanges !== undefined) {
            let skipped = 0;
            retryContentRanges = retryContentRanges.map(({ index, start, end }) => {
              const first = start - skipped;
              const length = contentToCoreParts(resolvedContent.slice(start, end)).length;
              skipped += end - start - length;
              return { index, start: first, end: first + length };
            });
          }
          reservation = reservePrompt(resolved.prompt, req.body.prompt_id, retryPromptId !== undefined || req.query.receipt === 'true', retryFingerprint, {
            waitForLaunch: req.query.receipt === 'true' || ingressExecution !== undefined || effectiveDeliveryMode === 'steer' ? false : undefined,
            nativeSteer: effectiveDeliveryMode === 'steer' && (resolved.profile.data().executorId ?? 'native') === 'native'
              ? { turnId: steerTarget?.turnId, preemptForeground: req.body.preempt_foreground } : undefined,
            contentRanges: retryContentRanges,
            parentReceiptManaged: resolved.agentId !== MAIN_AGENT_ID,
          });
          return { parts: nextParts };
        });

        const { execution, deferredDisabledTools } = await subphase('profile_and_controls', async () => {
          if (req.body.profile !== undefined) {
            await validateProfileSelection(session, resolved.profile, req.body.profile);
          }
          const nextExecution: PromptExecutionBinding | undefined =
            req.body.execution === undefined && req.body.profile === undefined &&
              req.body.model === undefined &&
              req.body.model_switch_mode === undefined &&
              req.body.confirm_alias_repoint === undefined &&
              req.body.thinking === undefined &&
              req.body.permission_mode === undefined &&
              req.body.plan_gate === undefined &&
              req.body.plan_mode === undefined &&
              req.body.goal_objective === undefined &&
              req.body.goal_replace === undefined &&
              req.body.goal_follow_up_timing === undefined &&
              req.body.goal_initial_status === undefined &&
              req.body.goal_control === undefined &&
              req.body.persona_greeting_reply === undefined &&
              req.body.after_model_switch === undefined &&
              req.body.output_schema === undefined
              ? undefined
              : {
                  execution: req.body.execution,
                  afterModelSwitch: req.body.after_model_switch,
                  modelSwitchMode: req.body.model_switch_mode,
                  confirmAliasRepoint: req.body.confirm_alias_repoint,
                  profile: req.body.profile,
                  model: req.body.model,
                  thinking: req.body.thinking,
                  permissionMode: req.body.permission_mode,
                  planGate: req.body.plan_gate,
                  planMode: req.body.plan_mode,
                  goalObjective: req.body.goal_objective,
                  goalReplace: req.body.goal_replace,
                  goalFollowUpTiming: req.body.goal_follow_up_timing,
                  goalInitialStatus: req.body.goal_initial_status,
                  goalControl: req.body.goal_control,
                  personaGreetingReply: req.body.persona_greeting_reply,
                  outputSchema: req.body.output_schema,
                };
          validatePromptRuntimeControls(resolved.accessor, nextExecution);
          let nextDeferredDisabledTools: readonly string[] | undefined;
          if (req.body.disabled_tools !== undefined) {
            if (nextExecution !== undefined && !resolved.profile.isRunnable()) {
              nextDeferredDisabledTools = req.body.disabled_tools;
            } else {
              try {
                await resolved.toolPolicy.setSessionDisabledTools(req.body.disabled_tools);
              } catch (error) {
                if (error instanceof ProfileError) {
                  throw new Error2(ErrorCodes.REQUEST_INVALID, error.message);
                }
                throw error;
              }
            }
          }
          return { execution: nextExecution, deferredDisabledTools: nextDeferredDisabledTools };
        });
        if (ingressExecution !== undefined) {
          let beforeSubmitDetailed = false;
          const beforeSubmitStarted = performance.now();
          try {
            await ingressExecution.beforeSubmit({
              liveSessionPinned: !session.accessor.get(ISessionContext).ephemeral,
              onSubphase: (name, elapsedMs) => {
                beforeSubmitDetailed = true;
                recordSubphase(name, elapsedMs);
              },
            });
          } finally {
            if (!beforeSubmitDetailed) {
              recordSubphase('before_submit', Number((performance.now() - beforeSubmitStarted).toFixed(2)));
            }
          }
        }
        const admission = await subphase('admit_run', () => admitPromptRun(core, session, resolved, reservation!));
        try {
          if (resolved.agentId === MAIN_AGENT_ID) {
            await subphase('metadata_update', () => applyPromptMetadataUpdate({
              metadata: session.accessor.get(ISessionMetadata),
              eventService: core.accessor.get(IEventService),
              sessionId: session_id,
            }, promptMetadataTextFromContentParts(parts)));
          }
          if (req.body.skills !== undefined) {
            const settlement = watchPromptSettlements(resolved.events);
            let result: PromptWithSkillsResult;
            try {
              result = await subphase('skill_submit', () => submitReservedSkillPrompt(resolved.skill, {
                input: parts,
                skills: req.body.skills!,
                execution,
                appendTiming: req.body.append_timing,
                deferredDisabledTools,
              }, admission.reservation));
            } catch (error) {
              await settlement.dispose();
              throw error;
            }
            enqueued = true;
            settlement.settle(result.prompt_id, () => preparedMedia?.discard());
            if (retryFingerprint !== undefined) {
              const receipt = await subphase('receipt_lookup', () => promptRetryFor(resolved.prompt).lookup(result.prompt_id, retryFingerprint));
              if (receipt === undefined) throw new Error2(ErrorCodes.INTERNAL, 'Prompt receipt is missing.');
              return projectPromptRetryReceipt(result.prompt_id, receipt, req.body.content);
            }
            return {
              prompt_id: result.prompt_id,
              user_message_id: result.prompt_id,
              status: result.state,
              content: projectPromptContentParts(parts),
              created_at: result.created_at,
              append_timing: result.append_timing,
              revision: result.revision,
            };
          }
          signal?.throwIfAborted();
          const token = sessionAccessToken(req);
          const tokenStore = sessionAccessStore(req);
          const usageService = resolved.accessor.get(IAgentUsageService);
          if (req.body.wait === true) {
            waitObserver = createPromptWaitObserver(
              resolved.events,
              usageService,
              req.body.include_thinking === true,
            );
          }
          let handle: PromptHandle;
          try {
            handle = await subphase('reservation_submit', () => admission.reservation.submit({
              role: 'user',
              content: parts,
              toolCalls: [],
              origin: token === undefined ? { kind: 'user' } : { kind: 'user', via: { client: token.client.name, channel: token.channel } },
            }, execution, deferredDisabledTools, req.body.append_timing));
          } catch (submitError) {
            waitObserver?.dispose();
            waitObserver = undefined;
            throw submitError;
          }
          enqueued = true;
          submittedHandle = handle;
          if (token !== undefined && tokenStore !== undefined) {
            budgetAttachedToTurn = true;
            attachTurnBudgetCharging(handle, usageService, core, token, tokenStore, budgetRelease);
          }
          const staging = preparedMedia;
          void Promise.race([handle.launched, handle.completion]).then(
            () => staging?.discard(),
            () => staging?.discard(),
          );
          const baseReceipt = retryFingerprint !== undefined
            ? await (async () => {
                const receipt = await subphase('receipt_lookup', () => promptRetryFor(resolved.prompt).lookup(handle.id, retryFingerprint));
                if (receipt === undefined) throw new Error2(ErrorCodes.INTERNAL, 'Prompt receipt is missing.');
                return projectPromptRetryReceipt(handle.id, receipt, req.body.content);
              })()
            : syncSubphase('receipt_project', () => promptSubmitResultSchema.parse(projectPromptHandle(handle)));
          return baseReceipt;
        } catch (error) {
          if (!enqueued) admission.fail(error);
          throw error;
        }
        };
        const submitAndDeliver = async () => {
          const admissionStarted = performance.now();
          let result: Awaited<ReturnType<typeof submit>>;
          try {
            result = await phase('prompt_admission', submit);
          } finally {
            const totalMs = Number((performance.now() - admissionStarted).toFixed(2));
            if (totalMs >= 250 || log.level === 'debug') {
              log.info('prompt admission breakdown', {
                ...logContext,
                elapsedMs: totalMs,
                subphases: admissionSubphases,
                ...(preparedMedia?.imageStats !== undefined ? { images: preparedMedia.imageStats } : {}),
              });
            }
          }
          if (replayedSubmission && req.body.delivery_mode === undefined) return result;
          if (effectiveDeliveryMode !== 'steer') return result;
          const native = nativeSteerState(resolved.prompt, result.prompt_id);
          if (native !== undefined) {
            ingressExecution?.onSteerHandedOff?.();
            return projectNativeSteer(result, native);
          }
          const queue = resolved.prompt.list();
          const pending = queue.pending.find(item => item.id === result.prompt_id);
          if (pending === undefined) {
            if (resolved.prompt.lookup(result.prompt_id)?.steered === true) {
              return { ...result, delivery_state: 'steered' as const };
            }
            return { ...result, delivery_reason: 'prompt_no_longer_pending' as const };
          }
          if (replayedSubmission && (resolved.profile.data().executorId ?? 'native') !== 'native') {
            if (ingressExecution !== undefined && pending.deliveryReason === 'external_retry') {
              ingressExecution.onExternalUncertainty?.(result);
              throw new Error2(ErrorCodes.REQUEST_INVALID, 'The external delivery result is unknown. Check the executor result before explicitly retrying the quarantined prompt.');
            }
            return { ...result, delivery_state: 'queued' as const, delivery_reason: pending.deliveryReason };
          }
          signal?.throwIfAborted();
          const activeTurnId = resolved.accessor.get(IAgentLoopService).status().activeTurnId;
          const activePromptId = queue.active?.id ?? queue.launching?.id;
          if ((activeTurnId !== undefined && activeTurnId !== steerTarget?.turnId) ||
              (activePromptId !== undefined && activePromptId !== steerTarget?.promptId)) {
            return { ...result, delivery_state: 'queued' as const, delivery_reason: 'target_changed' as const };
          }
          let handle: PromptHandle | undefined;
          try {
            [handle] = await resolved.prompt.acceptSteer([result.prompt_id], activeTurnId, { preemptForeground: req.body.preempt_foreground });
          } catch (error) {
            if (!isError2(error) || (error.code !== ErrorCodes.PROMPT_NOT_FOUND && error.code !== ErrorCodes.REQUEST_INVALID)) throw error;
            return { ...result, delivery_state: resolved.prompt.list().pending.some(item => item.id === result.prompt_id) ? 'queued' as const : undefined,
              delivery_reason: error.code === ErrorCodes.REQUEST_INVALID ? 'steer_rejected' as const : 'prompt_no_longer_pending' as const };
          }
          if (ingressExecution !== undefined && handle?.deliveryReason === 'external_retry') {
            ingressExecution.onExternalUncertainty?.(result);
            throw new Error2(ErrorCodes.REQUEST_INVALID, 'The external delivery result is unknown. Check the executor result before explicitly retrying the quarantined prompt.');
          }
          return { ...result,
            status: handle?.state === 'blocked' ? 'blocked' as const : handle?.state === 'running' ? 'running' as const : result.status,
            delivery_state: wasSteeredIntoTurn(resolved.prompt, handle, activeTurnId) ? 'steered' as const : handle?.state === 'pending' ? 'queued' as const : undefined,
            delivery_reason: handle?.deliveryReason };
        };
        const result = retryPromptId === undefined || retryFingerprint === undefined ? await submitAndDeliver()
          : await promptRetryFor(resolved.prompt).run(retryPromptId, retryFingerprint, async () => {
              const delivered = await submitAndDeliver();
              if (!replayedSubmission && req.body.delivery_mode === undefined && effectiveDeliveryMode === 'steer') {
                await promptRetryFor(resolved.prompt).recordDelivery(retryPromptId, retryFingerprint, {
                  status: delivered.status, deliveryState: delivered.delivery_state, deliveryReason: delivered.delivery_reason,
                });
              }
              return delivered;
            });
        if (req.body.wait === true) {
          const contextMemory = resolved.accessor.get(IAgentContextMemoryService);
          const turnResult = waitObserver !== undefined && submittedHandle !== undefined
            ? await (async () => {
                const tracked = trackInflightWaitResult(
                  resolved.prompt,
                  submittedHandle.id,
                  waitObserver.awaitResult(submittedHandle, contextMemory, {
                    outputSchema: req.body.output_schema,
                    includeThinking: req.body.include_thinking === true,
                  }),
                );
                return signal === undefined ? tracked : abortable(tracked, signal);
              })()
            : await awaitPromptLookupResult(resolved.prompt, resolved.events, contextMemory, result.prompt_id, {
                outputSchema: req.body.output_schema,
                includeThinking: req.body.include_thinking === true,
                signal,
              });
          waitObserver = undefined;
          sendResult({ ...result, turn_result: turnResult });
          return;
        }
        sendResult(result);
      } catch (error) {
        if (!enqueued) await preparedMedia?.discard();
        if (ingressExecution !== undefined || (isError2(error) && error.code === ErrorCodes.WORK_ADMISSION_FENCED)) throw error;
        sendMappedError(reply, req, error);
      } finally {
        waitObserver?.dispose();
        if (!budgetAttachedToTurn) budgetRelease?.();
        await reservation?.dispose();
        await lease?.dispose();
      }
  }
  mountRoute(app, submitRoute, { bodyLimit: PROMPT_BODY_LIMIT_BYTES });

  const steerManyRoute = defineRoute(
    {
      method: 'POST',
      path: '/sessions/{session_id}/prompts::steer',
      body: z.union([promptSteerSubmissionRequestSchema, promptSteerRequestSchema]),
      params: sessionIdParamSchema,
      querystring: z.object({ receipt: z.literal('true').optional() }).strict(),
      success: { data: z.union([promptSteerResultSchema, promptItemSchema, promptSubmitReceiptSchema]) },
      errors: { ...promptSubmissionErrors, [ErrorCode.PROMPT_NOT_FOUND]: {} },
      description: 'Submit new content or steer queued prompts into the active turn',
      tags: ['prompts'],
      operationId: 'steerPrompts',
    },
    async (req, reply) => {
      if ('content' in req.body) {
        const submission = req as typeof req & { body: z.infer<typeof promptSubmissionSchema> };
        submission.body = { ...req.body, delivery_mode: 'steer' };
        await withReplyCloseSignal(reply, signal => executeSubmit(submission, reply, undefined, signal));
        return;
      }
      try {
        const { session_id } = req.params;
        const promptIds = req.body.prompt_ids;
        const agentId = req.body.agent_id;
        const accelerate = req.body.accelerate;
        const expectedTurnId = req.body.expected_turn_id;
        await withSessionOperation(core, session_id, async (handle) => {
          const session = requireSession(handle, session_id);
          if (sessionAccessToken(req) !== undefined && agentId !== undefined && agentId !== MAIN_AGENT_ID &&
              (await session.accessor.get(ISessionMetadata).read()).agents?.[agentId] === undefined) {
            throw new Error2(ErrorCodes.REQUEST_INVALID, 'Invalid session access prompt field: agent_id');
          }
          const resolved = await resolvePromptFromSession(core, session, agentId);
          reply.send(okEnvelope(
            await steerPendingPrompts(
              resolved.prompt,
              promptIds,
              resolved.accessor.get(IAgentLoopService).status().activeTurnId,
              { accelerate, expectedTurnId },
            ),
            req.id,
          ));
        });
      } catch (error) {
        sendMappedError(reply, req, error);
      }
    },
  );
  mountRoute(app, steerManyRoute, { bodyLimit: PROMPT_BODY_LIMIT_BYTES });

  const actionRoute = defineRoute(
    {
      method: 'POST',
      path: '/sessions/{session_id}/prompts/{tail}',
      querystring: promptActionQuerySchema,
      body: z.record(z.string(), z.unknown()).optional(),
      success: {
        data: z.union([
          promptAbortResponseSchema,
          promptMoveResultSchema,
          promptItemSchema,
          promptReplaceResultSchema,
          promptTimingResultSchema,
          promptHoldResultSchema,
          promptSteerResultSchema,
        ]),
      },
      errors: {
        [ErrorCode.VALIDATION_FAILED]: {},
        [ErrorCode.SESSION_NOT_FOUND]: {},
        [ErrorCode.PROMPT_NOT_FOUND]: {},
        [ErrorCode.PROMPT_ALREADY_COMPLETED]: { dataSchema: z.object({ aborted: z.literal(false) }) },
        [ErrorCode.WORK_ADMISSION_FENCED]: {},
      },
      description: 'Abort, move, replace, retime, hold for editing, or steer a prompt',
      tags: ['prompts'],
      operationId: 'promptAction',
    },
    async (req, reply) => {
      let preparedMedia: PromptMediaPreparation | undefined;
      let lease: SessionOperationLease | undefined;
      let pin: ISyncDisposable | undefined;
      let replaced = false;
      try {
        const { session_id, tail } = req.params as { session_id: string; tail: string };
        const parsed = parseActionSuffix({
          tail,
          allowedActions: ['abort', 'cancel', 'move', 'replace', 'timing', 'hold', 'steer', 'resume'] as const,
          resourceLabel: 'prompt',
        });
        if (parsed.kind !== 'action') {
          const message = parsed.kind === 'invalid' ? parsed.reason : `unsupported action: ${tail}`;
          reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, message, req.id));
          return;
        }
        const body = req.body;
        const isEmptyBody = body === undefined || Object.keys(body).length === 0;
        if (parsed.action === 'resume') {
          if (!isEmptyBody && !promptSubmissionSchema.safeParse(body).success) {
            throw new Error2(ErrorCodes.REQUEST_INVALID, 'Invalid resume request body.');
          }
          if (req.query.admission !== 'durable') throw new Error2(ErrorCodes.REQUEST_INVALID, 'Durable admission is required to resume a saved request.');
          const item = await ingress.resume(session_id, req.query.agent_id ?? MAIN_AGENT_ID, parsed.id);
          if (item === undefined) throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'Saved request not found.');
          reply.send(okEnvelope(item, req.id));
          return;
        }
        if (parsed.action === 'abort' || parsed.action === 'cancel') {
          if (!isEmptyBody) {
            throw new Error2(ErrorCodes.REQUEST_INVALID, `Unexpected request body for ${parsed.action}.`);
          }
          const queuedOnly = parsed.action === 'cancel' || req.query.queued_only === 'true';
          const aborted = await ingress.abort(session_id, req.query.agent_id ?? MAIN_AGENT_ID, parsed.id, queuedOnly);
          if (aborted !== undefined) { reply.send(okEnvelope({ aborted }, req.id)); return; }
        }
        if (req.query.admission === 'durable' && parsed.action !== 'abort' && parsed.action !== 'cancel') {
          throw new Error2(ErrorCodes.REQUEST_INVALID, 'Cancel the saved request and send a new request to edit it.');
        }
        const replaceBody = parsed.action === 'replace' ? promptReplaceRequestSchema.safeParse(body) : undefined;
        if (replaceBody !== undefined && !replaceBody.success) {
          throw new Error2(ErrorCodes.REQUEST_INVALID, 'replacement content is required');
        }
        const moveBody = parsed.action === 'move' ? promptMoveRequestSchema.safeParse(body) : undefined;
        if (moveBody !== undefined && !moveBody.success) {
          throw new Error2(ErrorCodes.REQUEST_INVALID, 'target_index is required');
        }
        const timingBody = parsed.action === 'timing' ? promptTimingRequestSchema.safeParse(body) : undefined;
        if (timingBody !== undefined && !timingBody.success) {
          throw new Error2(ErrorCodes.REQUEST_INVALID, 'append_timing is required');
        }
        const holdBody = parsed.action === 'hold' ? promptHoldRequestSchema.safeParse(body) : undefined;
        if (holdBody !== undefined && !holdBody.success) {
          throw new Error2(ErrorCodes.REQUEST_INVALID, 'held is required');
        }
        if (parsed.action === 'steer' && !isEmptyBody) {
          throw new Error2(ErrorCodes.REQUEST_INVALID, 'Unexpected request body for steer.');
        }
        lease = await acquireSessionOperation(core, session_id, 'operation', undefined, { priority: 'interactive' });
        const session = requireSession(lease.handle, session_id);
        const agentId = req.query.agent_id ?? MAIN_AGENT_ID;
        const editing = parsed.action !== 'steer' && parsed.action !== 'abort' && parsed.action !== 'cancel';
        const target = editing ? await retainConversationTarget(core, session, agentId) : undefined;
        pin = target?.pin;
        const agent = target?.agent ?? await ensureSessionAgent(core, session, agentId);
        const prompt = agent.accessor.get(IAgentPromptService);
        if (parsed.action === 'replace') {
          const parsedReplace = replaceBody!.data!;
          const queued = prompt.list().pending.find((entry) => entry.id === parsed.id);
          if (queued === undefined) throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, `prompt ${parsed.id} is not replaceable`);
          if (parsedReplace.expected_revision !== undefined && queued.revision !== parsedReplace.expected_revision) {
            throw new Error2(ErrorCodes.REQUEST_INVALID, `prompt ${parsed.id} revision changed`, {
              details: { expected_revision: parsedReplace.expected_revision, current_revision: queued.revision },
            });
          }
          preparedMedia = await withReplyCloseSignal(reply, (signal) => prepareReplacementMedia(
            core, session, agent, transcriptService, parsedReplace.content, signal, queued.execution?.model,
          ));
          const handle = parsedReplace.expected_revision === undefined
            ? prompt.replace(parsed.id, contentToCoreParts(preparedMedia.content), parsedReplace.replace_attachments)
            : prompt.replace(parsed.id, contentToCoreParts(preparedMedia.content), parsedReplace.replace_attachments, parsedReplace.expected_revision);
          replaced = true;
          const staging = preparedMedia;
          void Promise.race([handle.launched, handle.completion]).then(
            () => staging?.discard(),
            () => staging?.discard(),
          );
          reply.send(okEnvelope(projectPromptHandle(handle, agentId), req.id));
        } else if (parsed.action === 'move') {
          const parsedMove = moveBody!.data!;
          prompt.move(parsed.id, parsedMove.target_index);
          reply.send(okEnvelope({
            moved: true,
            prompt_id: parsed.id,
            target_index: parsedMove.target_index,
            queued_prompt_ids: sharedQueueOrder(prompt.list()),
          }, req.id));
        } else if (parsed.action === 'timing') {
          const parsedTiming = timingBody!.data!;
          const handle = prompt.changeTiming(parsed.id, parsedTiming.append_timing, parsedTiming.expected_revision);
          reply.send(okEnvelope(projectPromptHandle(handle, agentId), req.id));
        } else if (parsed.action === 'hold') {
          const parsedHold = holdBody!.data!;
          if (parsedHold.owner_id === undefined) prompt.setEditHold(parsed.id, parsedHold.held);
          else prompt.setEditHold(parsed.id, parsedHold.held, parsedHold.owner_id);
          reply.send(okEnvelope({ prompt_id: parsed.id, held: parsedHold.held }, req.id));
        } else if (parsed.action === 'abort' || parsed.action === 'cancel') {
          if (parsed.action === 'cancel' || req.query.queued_only === 'true') {
            let aborted = await prompt.abortQueued(parsed.id);
            if (!aborted && prompt.lookup(parsed.id) === undefined && transcriptService !== undefined) {
              const liveStore = await transcriptService.ensureAgentHistory(session_id, agentId, { tailFirst: true });
              const stale = liveStore !== undefined
                ? liveStore.getPrompt(parsed.id)?.status === 'queued'
                : (await transcriptService.readColdSnapshot(session_id, agentId, undefined, undefined, undefined, true))
                    ?.prompts.some((item) => item.promptId === parsed.id && item.status === 'queued') === true;
              if (stale && prompt.lookup(parsed.id) === undefined) {
                const dispatcher = agent.accessor.get(IEventDispatcher);
                await dispatcher.dispatch(new PromptAborted({ promptId: parsed.id, abortedAt: new Date().toISOString(), beforeStart: true }));
                await dispatcher.dispatch(new PromptOutcomeCommitted({ terminal: { promptId: parsed.id, state: 'cancelled' } }));
                aborted = true;
              }
            }
            await agent.accessor.get(IEventDispatcher).flush();
            reply.send(okEnvelope({ aborted }, req.id));
            return;
          }
          const aborted = await prompt.abortDurably(parsed.id);
          if (!aborted) throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, `prompt ${parsed.id} already settled`);
          await agent.accessor.get(IEventDispatcher).flush();
          requestLog(req)?.info({ session_id, prompt_id: parsed.id }, 'prompt aborted');
          reply.send(okEnvelope({ aborted }, req.id));
        } else {
          reply.send(okEnvelope(await steerPendingPrompts(
            prompt,
            [parsed.id],
            agent.accessor.get(IAgentLoopService).status().activeTurnId,
            { retryQuarantined: true },
          ), req.id));
        }
      } catch (error) {
        if (!replaced) await preparedMedia?.discard();
        sendMappedError(reply, req, error);
      } finally {
        pin?.dispose();
        await lease?.dispose();
      }
    },
  );
  mountRoute(app, actionRoute, { bodyLimit: PROMPT_BODY_LIMIT_BYTES });

  const abortTurnRoute = defineRoute(
    {
      method: 'POST',
      path: '/sessions/{session_id}/turns/{tail}',
      params: sessionIdParamSchema.extend({ tail: z.string().min(1) }),
      success: { data: turnAbortResponseSchema },
      errors: {
        [ErrorCode.VALIDATION_FAILED]: {},
        [ErrorCode.SESSION_NOT_FOUND]: {},
      },
      description: 'Abort the active main-agent turn by its turn ID',
      tags: ['prompts'],
      operationId: 'abortTurn',
    },
    async (req, reply) => {
      try {
        const { session_id, tail } = req.params;
        const parsed = parseActionSuffix({ tail, allowedActions: ['abort'] as const, resourceLabel: 'turn' });
        if (parsed.kind !== 'action' || !/^(0|[1-9]\d*)$/.test(parsed.id) || !Number.isSafeInteger(Number(parsed.id))) {
          reply.send(errEnvelope(ErrorCode.VALIDATION_FAILED, `invalid turn action: ${tail}`, req.id));
          return;
        }
        const turnId = Number(parsed.id);
        await withSessionOperation(core, session_id, async (handle) => {
          const resolved = await resolvePromptFromSession(core, requireSession(handle, session_id));
          const loop = resolved.accessor.get(IAgentLoopService);
          const aborted = loop.status().activeTurnId === turnId && loop.cancel(turnId);
          reply.send(okEnvelope({ aborted }, req.id));
        });
      } catch (error) {
        sendMappedError(reply, req, error);
      }
    },
  );
  mountRoute(app, abortTurnRoute);
}

function preemptLiveDurableSteer(
  core: Scope,
  live: ISessionScopeHandle | undefined,
  liveAgent: ReturnType<IAgentLifecycleService['get']>,
  body: z.infer<typeof promptSubmissionSchema>,
  effectiveDeliveryMode: z.infer<typeof promptSubmissionSchema>['delivery_mode'],
  steerTarget: PromptIngressExecution['steerTarget'],
): (() => void) | undefined {
  if (body.preempt_foreground === false) return undefined;
  if (effectiveDeliveryMode !== 'steer' || live === undefined || liveAgent === undefined || steerTarget?.turnId === undefined) return undefined;
  if (live.accessor.get(ISessionContext).ephemeral) return undefined;
  if (core.accessor.get(IWorkAdmissionService).state().operationId !== undefined) return undefined;
  if (body.prompt_id === undefined || body.prompt_id.length > 256) return undefined;
  if (body.content.every((part) => part.type === 'text' && part.text.trim() === '')) return undefined;
  const loop = liveAgent.accessor.get(IAgentLoopService);
  const loopStatus = loop.status();
  if (loopStatus.executionPaused === true || loopStatus.activeTurnId !== steerTarget.turnId) return undefined;
  if (liveAgent.accessor.get(IAgentPromptService).lookup(body.prompt_id) !== undefined) return undefined;
  const profile = liveAgent.accessor.get(IAgentProfileService).data();
  if ((profile.executorId ?? 'native') !== 'native') return undefined;
  if (
    body.execution !== undefined ||
    body.after_model_switch !== undefined ||
    body.model_switch_mode !== undefined ||
    (body.profile !== undefined && body.profile !== profile.profileName) ||
    (body.model !== undefined && body.model !== profile.modelAlias) ||
    (body.thinking !== undefined && (body.thinking === null || body.thinking !== profile.thinkingLevel)) ||
    (body.permission_mode !== undefined && body.permission_mode !== liveAgent.accessor.get(IAgentPermissionModeService).mode) ||
    (body.plan_gate !== undefined && body.plan_gate !== liveAgent.accessor.get(IAgentPlanService).planGate) ||
    (body.plan_mode !== undefined && body.plan_mode !== liveAgent.accessor.get(IAgentPlanService).isActive) ||
    body.goal_objective !== undefined ||
    body.goal_replace !== undefined ||
    body.goal_control !== undefined ||
    body.persona_greeting_reply === true
  ) {
    return undefined;
  }
  return loop.preemptForegroundForInput?.(steerTarget.turnId, 10_000);
}

function resolveEffectiveDeliveryMode(
  core: Scope,
  req: { params: { session_id: string }; body: z.infer<typeof promptSubmissionSchema> },
): z.infer<typeof promptSubmissionSchema>['delivery_mode'] {
  if (req.body.delivery_mode !== undefined) return req.body.delivery_mode;
  if (req.body.append_timing !== undefined) return undefined;
  if (sessionAccessToken(req)?.channel !== 'terminal') return undefined;
  const liveAgent = core.accessor.get(ISessionManager).get(req.params.session_id)
    ?.accessor.get(IAgentLifecycleService).get(req.body.agent_id ?? MAIN_AGENT_ID);
  if (liveAgent === undefined) return undefined;
  const queue = liveAgent.accessor.get(IAgentPromptService).list();
  if (liveAgent.accessor.get(IAgentLoopService).status().activeTurnId === undefined &&
      queue.active === undefined && queue.launching === undefined) return undefined;
  if ((req.body.agent_id ?? MAIN_AGENT_ID) === MAIN_AGENT_ID &&
      liveAgent.accessor.get(IAgentGoalService).getGoal().goal?.status === 'active') return undefined;
  return 'steer';
}

function projectPromptList(snapshot: PromptQueueSnapshot) {
  return {
    active: snapshot.active === undefined ? null : projectPromptSnapshot(snapshot.active),
    queued: snapshot.pending.map(projectPromptSnapshot),
    recovery_hold: snapshot.hold,
  };
}

async function steerPendingPrompts(
  prompt: IAgentPromptService,
  promptIds: readonly string[],
  activeTurnId?: number,
  options?: { readonly accelerate?: boolean; readonly expectedTurnId?: number; readonly retryQuarantined?: boolean },
): Promise<z.infer<typeof promptSteerResultSchema>> {
  const accelerate = options?.accelerate === true;
  const pending = () => new Set(prompt.list().pending.map((item) => item.id));
  const disposition = () => {
    const states = promptIds.map(id => nativeSteerState(prompt, id));
    const state = states[0];
    if (state !== undefined && states.every(item => item === state)) {
      return { steered: state === 'steered', prompt_ids: [...promptIds], delivery_state: state };
    }
    if (!accelerate) return undefined;
    if (states.some(item => item === 'accepted')) {
      return { steered: false, prompt_ids: [...promptIds], delivery_state: 'accepted' as const };
    }
    if (states.every(item => item === 'steered' || item === 'started')) {
      const allSteered = states.every(item => item === 'steered');
      return { steered: allSteered, prompt_ids: [...promptIds], delivery_state: allSteered ? 'steered' as const : 'started' as const };
    }
    return undefined;
  };
  const available = pending();
  if (accelerate) {
    if (promptIds.some(id => !available.has(id) && prompt.lookup(id) === undefined)) {
      throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'one or more prompts were not found');
    }
    const stillPending = promptIds.filter(id => available.has(id));
    if (stillPending.length === 0) {
      return disposition() ?? { steered: false, prompt_ids: [...promptIds], delivery_reason: 'prompt_no_longer_pending' };
    }
    try {
      const handles = await prompt.acceptSteer(stillPending, options?.expectedTurnId ?? activeTurnId, {
        preemptForeground: true,
        accelerate: true,
        expectedTurnId: options?.expectedTurnId,
      });
      return disposition() ?? projectSteerResult(prompt, handles, promptIds, activeTurnId);
    } catch (error) {
      if (isError2(error) && error.code === ErrorCodes.PROMPT_NOT_FOUND && promptIds.every(id => prompt.lookup(id) !== undefined)) {
        return disposition() ?? { steered: false, prompt_ids: [...promptIds], delivery_state: promptIds.every(id => pending().has(id)) ? 'queued' : undefined,
          delivery_reason: 'prompt_no_longer_pending' };
      }
      throw error;
    }
  }
  if (promptIds.some(id => !available.has(id))) {
    if (promptIds.every(id => prompt.lookup(id) !== undefined)) {
      return disposition() ?? { steered: false, prompt_ids: [...promptIds], delivery_reason: 'prompt_no_longer_pending' };
    }
    throw new Error2(ErrorCodes.PROMPT_NOT_FOUND, 'one or more prompts were not found');
  }
  try {
    const handles = await prompt.acceptSteer(
      promptIds,
      activeTurnId,
      options?.retryQuarantined === true ? { retryQuarantined: true } : undefined,
    );
    return disposition() ?? projectSteerResult(prompt, handles, promptIds, activeTurnId);
  } catch (error) {
    if (isError2(error) && error.code === ErrorCodes.PROMPT_NOT_FOUND && promptIds.every(id => prompt.lookup(id) !== undefined)) {
      return disposition() ?? { steered: false, prompt_ids: [...promptIds], delivery_state: promptIds.every(id => pending().has(id)) ? 'queued' : undefined,
        delivery_reason: 'prompt_no_longer_pending' };
    }
    throw error;
  }
}

function nativeSteerState(prompt: IAgentPromptService, id: string): 'accepted' | 'steered' | 'started' | 'failed' | 'cancelled' | undefined {
  const receipt = prompt.lookup(id);
  if (!receipt?.steerAccepted) return undefined;
  if (receipt.steered) return 'steered';
  if (receipt.turnId !== undefined) return 'started';
  if (receipt.terminal?.state === 'cancelled') return 'cancelled';
  if (receipt.terminal?.state === 'failed' || receipt.terminal?.state === 'blocked') return 'failed';
  return 'accepted';
}

function projectNativeSteer<T extends { readonly status: 'queued' | 'running' | 'blocked' }>(result: T, state: NonNullable<ReturnType<typeof nativeSteerState>>): T & { delivery_state: typeof state } {
  return { ...result, status: state === 'started' || state === 'steered' ? 'running' : state === 'failed' ? 'blocked' : result.status,
    delivery_state: state };
}

function wasSteeredIntoTurn(prompt: IAgentPromptService, handle: PromptHandle | undefined, turnId?: number): boolean {
  return handle !== undefined && (handle.state === 'steered' || (turnId !== undefined && prompt.lookup(handle.id)?.turnId === turnId));
}

function projectSteerResult(prompt: IAgentPromptService, handles: readonly PromptHandle[], promptIds: readonly string[], turnId?: number): z.infer<typeof promptSteerResultSchema> {
  const single = handles.length === 1 ? handles[0] : undefined;
  return {
    steered: handles.every((handle) => wasSteeredIntoTurn(prompt, handle, turnId)),
    prompt_ids: [...promptIds],
    delivery_state: wasSteeredIntoTurn(prompt, single, turnId)
      ? 'steered'
      : handles.length > 0 && handles.every((handle) => handle.state === 'pending')
        ? 'queued'
        : undefined,
    delivery_reason: single?.deliveryReason,
  };
}

function sharedQueueOrder(queue: PromptQueueSnapshot): string[] {
  return [
    ...queue.pending.map((item) => ({ id: item.id, index: item.queueIndex ?? Number.MAX_SAFE_INTEGER })),
    ...(queue.modelSwitches ?? []).filter((item) => item.queueIndex >= 0)
      .map((item) => ({ id: `\u0000model-switch:${item.input.operationId}`, index: item.queueIndex })),
  ].toSorted((a, b) => a.index - b.index).map((item) => item.id);
}

export function projectPromptHandle(handle: PromptHandle, agentId = MAIN_AGENT_ID) {
  return { ...projectPromptSnapshot(handle), agent_id: agentId === MAIN_AGENT_ID ? undefined : agentId };
}

export function projectPromptSnapshot(prompt: PromptQueueSnapshot['pending'][number]) {
  if (prompt.state === 'failed' || prompt.state === 'cancelled') {
    throw promptLaunchFailure(prompt);
  }
  const status = prompt.state === 'running' || prompt.state === 'steered'
    ? 'running'
    : prompt.state === 'blocked' ? 'blocked' : 'queued';
  const origin = prompt.message.origin;
  const bundled = bundledSkillActivations(origin).length;
  const content = bundled === 0 ? prompt.message.content : prompt.message.content.slice(bundled);
  return {
    prompt_id: prompt.id,
    user_message_id: prompt.userMessageId,
    status,
    delivery_state: prompt.deliveryState,
    delivery_reason: prompt.deliveryReason,
    origin,
    content: projectPromptContentParts(content),
    runtime_controls: prompt.execution === undefined ? undefined : {
      execution: prompt.execution.execution,
      profile: prompt.execution.profile,
      model: prompt.execution.model,
      modelSwitchMode: prompt.execution.modelSwitchMode,
      thinking: prompt.execution.thinking,
      permissionMode: prompt.execution.permissionMode,
      planGate: prompt.execution.planGate,
      planMode: prompt.execution.planMode,
    },
    created_at: prompt.createdAt,
    append_timing: prompt.appendTiming ?? 'agent_idle',
    revision: prompt.revision ?? 0,
    model: prompt.execution?.model,
    thinking: prompt.execution?.thinking,
    after_model_switch: prompt.execution?.afterModelSwitch,
    queue_index: prompt.queueIndex,
  };
}

export function watchPromptSettlements(events: IEventBus): {
  settle(promptId: string, discard: () => void | Promise<void>): void;
  dispose(): Promise<void>;
} {
  const settledIds = new Set<string>();
  const parentOf = new Map<string, string>();
  let armed: { id: string; discard: () => void | Promise<void> } | undefined;
  let pending = Promise.resolve();
  const schedule = (task: () => void | Promise<void>): void => {
    pending = pending.then(task);
  };
  const stop = (): void => {
    schedule(() => subscription.dispose());
  };
  const subscription = events.subscribe((event) => {
    if (event.type === 'prompt.steered') {
      const steered = event as {
        readonly promptIds?: unknown;
        readonly activePromptId?: unknown;
      };
      if (Array.isArray(steered.promptIds) && typeof steered.activePromptId === 'string') {
        for (const childId of steered.promptIds) {
          if (typeof childId === 'string') parentOf.set(childId, steered.activePromptId);
        }
        if (armed !== undefined && steered.promptIds.includes(armed.id)) {
          armed = { id: steered.activePromptId, discard: armed.discard };
        }
      }
      return;
    }
    if (event.type !== 'prompt.completed' && event.type !== 'prompt.aborted') return;
    const id = (event as { readonly promptId?: unknown }).promptId;
    if (typeof id !== 'string') return;
    settledIds.add(id);
    if (armed !== undefined && armed.id === id) {
      const { discard } = armed;
      armed = undefined;
      stop();
      schedule(discard);
    }
  });
  return {
    settle(promptId: string, discard: () => void | Promise<void>): void {
      if (settledIds.has(promptId) || settledIds.has(parentOf.get(promptId) ?? '')) {
        stop();
        schedule(discard);
        return;
      }
      armed = { id: promptId, discard };
    },
    async dispose(): Promise<void> {
      armed = undefined;
      stop();
      await pending;
    },
  };
}

async function assertAliasRepointConfirmedBeforeEnqueue(
  core: Scope,
  sessionId: string,
  live: ISessionScopeHandle | undefined,
  body: z.infer<typeof promptSubmissionSchema>,
  signal?: AbortSignal,
): Promise<void> {
  if (
    body.confirm_alias_repoint === true ||
    body.after_model_switch !== undefined ||
    body.model !== undefined ||
    body.execution !== undefined ||
    body.profile !== undefined
  ) {
    return;
  }
  const aliasService = core.accessor.get(IModelAliasService);
  const targetAgentId = body.agent_id ?? MAIN_AGENT_ID;
  let currentModel: string | undefined;
  let currentBinding: ProfileModelBinding | undefined;
  let executorId: string | undefined;
  let estimatedTokens: number | undefined;
  let contextHasMedia = false;

  if (live !== undefined) {
    const agent = live.accessor.get(IAgentLifecycleService).get(targetAgentId);
    if (agent === undefined) return;
    if (body.prompt_id !== undefined && agent.accessor.get(IAgentPromptService).lookup(body.prompt_id) !== undefined) return;
    const data = agent.accessor.get(IAgentProfileService).data();
    currentModel = data.modelAlias;
    currentBinding = data.modelBinding;
    executorId = data.executorId;
    estimatedTokens = agent.accessor.get(IAgentTokenCountingService).get().size;
    contextHasMedia = agent.accessor.get(IAgentContextMemoryService)
      .get()
      .some((msg) => msg.content.some((part) => part.type !== 'text'));
  } else {
    const summary = await core.accessor.get(ISessionIndex).get(sessionId);
    if (summary === undefined) return;
    const saved = await readColdSessionMeta(core, summary.workspaceId, sessionId);
    const agentMeta = saved?.agents?.[targetAgentId];
    const snapshot = await readPersistedAgentProfileSnapshot(
      core,
      summary.workspaceId,
      sessionId,
      targetAgentId,
      agentMeta,
      signal,
      { inlineByteBudget: PERSISTED_AGENT_PROFILE_INLINE_BYTE_BUDGET, skipRequestAndMcp: true },
    );
    currentModel = snapshot?.modelAlias ?? agentMeta?.model;
    currentBinding = snapshot?.modelBinding ?? agentMeta?.modelBinding;
    executorId = snapshot?.executorId ?? agentMeta?.executor;
  }

  if (currentBinding?.kind !== 'alias' || (executorId ?? 'native') !== 'native') return;
  if (!aliasService.has(currentBinding.ref)) return;

  const hasMedia = contextHasMedia || body.content.some((part) => part.type !== 'text');
  const resolved = await aliasService.resolveForAdmission(
    currentBinding.ref,
    {
      sessionId,
      agentId: targetAgentId,
      callerKind: targetAgentId === MAIN_AGENT_ID ? 'main' : 'subagent',
      currentModel,
      estimatedTokens,
      hasMedia,
    },
    {
      requestedEffort: currentBinding.requestedEffort,
      effortSource: currentBinding.effortSource,
      signal,
    },
  );
  signal?.throwIfAborted();
  if (resolved === undefined || resolved.concreteModel === currentModel) return;

  const config = core.accessor.get(IConfigService);
  const models = core.accessor.get(IModelService);
  const switchConfig = config.get<ModelSwitchPreferencesConfig>(MODEL_SWITCH_SECTION);
  const sourceModelSwitchMode = currentModel !== undefined ? models.get(currentModel)?.switchMode : undefined;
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
    currentModel ?? '',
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
  if (!policy.confirm) return;
  throw new Error2(
    ErrorCodes.REQUEST_INVALID,
    `Model alias "${resolved.aliasName}" repoint from "${currentModel ?? ''}" to "${resolved.concreteModel}" (${policy.mode}) requires confirmation.`,
    {
      details: {
        reason: 'model_switch_confirmation_required',
        alias: resolved.aliasName,
        fromModel: currentModel,
        toModel: resolved.concreteModel,
        mode: policy.mode,
        overflowMode: policy.overflowMode,
        effortMismatch: policy.effortMismatch,
        ...(policy.matchedRuleId !== undefined ? { matchedRuleId: policy.matchedRuleId } : {}),
      },
    },
  );
}

const PROMPT_ERROR_SPEC: MappedErrorSpec = {
  detailsCodes: new Set<string>([
    ErrorCodes.WORK_ADMISSION_FENCED,
    'request.invalid',
    'validation.failed',
    'config.invalid',
  ]),
  codes: {
    [ErrorCodes.WORK_ADMISSION_FENCED]: ErrorCode.WORK_ADMISSION_FENCED,
    'session.not_found': ErrorCode.SESSION_NOT_FOUND,
    'agent.not_found': ErrorCode.SESSION_NOT_FOUND,
    'file.not_found': ErrorCode.FILE_NOT_FOUND,
    'prompt.not_found': ErrorCode.PROMPT_NOT_FOUND,
    'prompt.id_conflict': ErrorCode.PROMPT_ID_CONFLICT,
    'session.busy': ErrorCode.SESSION_BUSY,
    'request.invalid': ErrorCode.VALIDATION_FAILED,
    'validation.failed': ErrorCode.VALIDATION_FAILED,
    'config.invalid': ErrorCode.VALIDATION_FAILED,
    'skill.not_found': ErrorCode.SKILL_NOT_FOUND,
    'skill.type_unsupported': ErrorCode.SKILL_NOT_ACTIVATABLE,
  },
  custom: (err, requestId, reply, req) => {
    if (!isError2(err)) return false;
    switch (err.code) {
      case 'prompt.already_completed':
        reply.send({
          code: ErrorCode.PROMPT_ALREADY_COMPLETED,
          msg: err.message,
          data: { aborted: false },
          request_id: requestId,
          stack: err.stack,
        });
        return true;
      case 'auth.provisioning_required':
        reply.send({
          code: ErrorCode.AUTH_PROVISIONING_REQUIRED,
          msg: err.message,
          data: null,
          request_id: requestId,
          stack: err.stack,
          details: null,
        });
        return true;
      case 'auth.token_missing':
      case 'auth.token_unauthorized': {
        const details = authProviderDetails(err);
        if (details === undefined) {
          if (req !== undefined) requestLog(req)?.error({ err }, 'prompt request failed');
          reply.send(
            errEnvelope(
              ErrorCode.INTERNAL_ERROR,
              `auth error ${err.code} missing provider_id`,
              requestId,
            ),
          );
          return true;
        }
        reply.send({
          code: err.code === 'auth.token_missing'
            ? ErrorCode.AUTH_TOKEN_MISSING
            : ErrorCode.AUTH_TOKEN_UNAUTHORIZED,
          msg: err.message,
          data: null,
          request_id: requestId,
          stack: err.stack,
          details,
        });
        return true;
      }
      case 'auth.model_not_resolved':
        reply.send({
          code: ErrorCode.AUTH_MODEL_NOT_RESOLVED,
          msg: err.message,
          data: null,
          request_id: requestId,
          stack: err.stack,
          details: authModelDetails(err),
        });
        return true;
      default:
        return false;
    }
  },
  fallback: { logMessage: 'prompt request failed' },
};

function sendMappedError(
  reply: { send(payload: unknown): unknown },
  req: { id: string },
  err: unknown,
): void {
  dispatchMappedError(reply, req, err, PROMPT_ERROR_SPEC);
}

function authProviderDetails(err: Error2): { provider_id: string } | undefined {
  const providerId = err.details?.['provider_id'];
  if (typeof providerId !== 'string') return undefined;
  return { provider_id: providerId };
}

function authModelDetails(err: Error2): { model_id?: string; provider_id?: string } | null {
  const details: { model_id?: string; provider_id?: string } = {};
  const modelId = err.details?.['model_id'];
  const providerId = err.details?.['provider_id'];
  if (typeof modelId === 'string') details.model_id = modelId;
  if (typeof providerId === 'string') details.provider_id = providerId;
  return Object.keys(details).length === 0 ? null : details;
}
