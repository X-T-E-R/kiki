import { createHash, randomUUID } from 'node:crypto';

import {
  DEFAULT_AGENT_PROFILE_NAME,
  Error2,
  ErrorCodes,
  IAgentBlobService,
  IAgentContextMemoryService,
  IAgentConversationUndoService,
  IAgentLifecycleService,
  IAgentProfileService,
  IAgentPromptService,
  IConfigService,
  IEventService,
  IWireService,
  ISessionAgentProfileCatalog,
  ISessionHistoryMutationService,
  ISessionMetadata,
  MAIN_AGENT_ID,
  applyPromptMetadataUpdate,
  bundledSkillActivations,
  followSessionLifecycles,
  isUndoAnchor,
  promptMetadataTextFromContentParts,
  promptRetryFor,
  toErrorPayload,
  type PromptRetryReceipt,
  type ContextMessage,
  type IAgentScopeHandle,
  type ISessionScopeHandle,
  type PromptHandle,
  type Scope,
  type SessionHistoryMutationLease,
} from '@kiki/agent-core-v2';
import { IAgentExecutorRegistry } from '@kiki/agent-core-v2/app/agentExecutor/agentExecutor';
import { onUnexpectedError } from '@kiki/agent-core-v2/_base/errors/unexpectedError';
import { externalExecutorKey, externalStateForGeneration } from '@kiki/agent-core-v2/agent/execution/externalExecutorOps';
import { IAgentStateService } from '@kiki/agent-core-v2/agent/state/agentState';
import { validatePromptRuntimeControls } from '@kiki/agent-core-v2/agent/prompt/runtimeControls';

import type { EditMessageRequest, RegenerateMessageRequest, PromptExecutionOverrides, PromptSubmission } from '@kiki/protocol';
import { contentToCoreParts } from '../../lib/promptMedia';
import { ensurePromptAuthReady } from '../../lib/promptAuth';
import type { TranscriptService } from '../transcript/transcriptService';
import type { BufferedSinceResult, SessionEventBroadcaster } from '../../transport/ws/v1/sessionEventBroadcaster';
import { loadMessageHistoryEntries, type MessageHistoryEntry } from './messageHistory';
import {
  quiesceTargetAgentForHistoryMutation,
  targetAgentBusyReason,
  withTargetAgentRewriteGate,
  type QuiesceTargetAgentResult,
} from './stopActiveWork';

export interface MessageActionDeps {
  readonly core: Scope;
  readonly broadcaster: SessionEventBroadcaster;
  readonly transcriptService: TranscriptService;
}

export interface MessageActionResult {
  readonly handle: PromptHandle;
  readonly goalPaused?: boolean;
}

export async function editAndResendMessage(
  deps: MessageActionDeps,
  session: ISessionScopeHandle,
  agent: IAgentScopeHandle,
  targetMessageId: string,
  body: EditMessageRequest,
  resolvedContent: PromptSubmission['content'],
): Promise<MessageActionResult> {
  return rewriteMessage(deps, session, agent, targetMessageId, body, resolvedContent);
}

export async function regenerateMessage(
  deps: MessageActionDeps,
  session: ISessionScopeHandle,
  agent: IAgentScopeHandle,
  targetMessageId: string,
  body: RegenerateMessageRequest,
): Promise<MessageActionResult> {
  return rewriteMessage(deps, session, agent, targetMessageId, body);
}

interface PendingRewriteReconcile {
  readonly sessionId: string;
  readonly agentId: string;
  readonly action: 'edit_resend' | 'regenerate';
  readonly targetMessageId: string;
  readonly promptId: string;
  lastPrompt?: ContextMessage;
  transcriptReconciled: boolean;
  transcriptRefreshed: boolean;
  historyCursor?: { seq: number; epoch: string };
  resyncBroadcast: boolean;
}

interface InFlightMessageAction {
  readonly fingerprint: string;
  readonly promise: Promise<MessageActionResult>;
}

const pendingRewriteReconciles = new WeakMap<ISessionScopeHandle, Map<string, PendingRewriteReconcile>>();
const inFlightMessageActions = new WeakMap<Scope, Map<string, InFlightMessageAction>>();
const agentLastStructuralSeq = new WeakMap<Scope, Map<string, { readonly epoch: string; readonly seq: number }>>();
const pendingRewriteLifecycleScopes = new WeakSet<Scope>();

function reconcileKey(sessionId: string, agentId: string, operationId: string): string {
  return `${sessionId}\0${agentId}\0${operationId}`;
}

function agentStructuralKey(sessionId: string, agentId: string): string {
  return `${sessionId}\0${agentId}`;
}

function ensureRewriteLifecycleCleanup(core: Scope): void {
  if (pendingRewriteLifecycleScopes.has(core)) return;
  pendingRewriteLifecycleScopes.add(core);
  followSessionLifecycles(core.accessor, (service) => service.onDidCloseSession(({ sessionId }) => {
    const prefix = `${sessionId}\0`;
    const inFlight = inFlightMessageActions.get(core);
    if (inFlight !== undefined) {
      for (const key of inFlight.keys()) {
        if (key.startsWith(prefix)) inFlight.delete(key);
      }
    }
    const structural = agentLastStructuralSeq.get(core);
    if (structural !== undefined) {
      for (const key of structural.keys()) {
        if (key.startsWith(prefix)) structural.delete(key);
      }
    }
  }));
}

function reconcileComplete(pending: PendingRewriteReconcile): boolean {
  return pending.lastPrompt === undefined && pending.transcriptReconciled && pending.transcriptRefreshed &&
    pending.historyCursor !== undefined && pending.resyncBroadcast;
}

function getPendingReconcileMap(session: ISessionScopeHandle): Map<string, PendingRewriteReconcile> {
  const existing = pendingRewriteReconciles.get(session);
  if (existing !== undefined) return existing;
  const map = new Map<string, PendingRewriteReconcile>();
  pendingRewriteReconciles.set(session, map);
  session.accessor.get(IAgentLifecycleService).onDidDispose((agentId) => {
    if (agentId === MAIN_AGENT_ID) return;
    for (const [key, pending] of map) {
      if (pending.agentId !== agentId) continue;
      pending.transcriptReconciled = true;
      if (reconcileComplete(pending)) map.delete(key);
    }
  });
  return map;
}

function getInFlightMessageActionMap(core: Scope): Map<string, InFlightMessageAction> {
  ensureRewriteLifecycleCleanup(core);
  let map = inFlightMessageActions.get(core);
  if (map === undefined) {
    map = new Map();
    inFlightMessageActions.set(core, map);
  }
  return map;
}

/** Records the latest structural history mutation cursor for an agent so older cursors are rejected even after ring-buffer eviction. */
export function recordAgentStructuralMutation(
  core: Scope,
  sessionId: string,
  agentId: string,
  cursor: { readonly epoch: string; readonly seq: number },
): void {
  ensureRewriteLifecycleCleanup(core);
  let map = agentLastStructuralSeq.get(core);
  if (map === undefined) {
    map = new Map();
    agentLastStructuralSeq.set(core, map);
  }
  const key = agentStructuralKey(sessionId, agentId);
  const existing = map.get(key);
  if (existing !== undefined && existing.epoch === cursor.epoch && existing.seq >= cursor.seq) {
    return;
  }
  map.set(key, { epoch: cursor.epoch, seq: cursor.seq });
}

async function completePostCommitReconcile(
  deps: MessageActionDeps,
  session: ISessionScopeHandle,
  pending: PendingRewriteReconcile,
): Promise<boolean> {
  if (pending.lastPrompt !== undefined) {
    await updateLastPrompt(deps.core, session, pending.lastPrompt);
    pending.lastPrompt = undefined;
  }
  let justReconciled = false;
  if (!pending.transcriptReconciled) {
    const reconciled = await deps.transcriptService.reconcileAfterRewrite(pending.sessionId, pending.agentId, pending.promptId);
    if (reconciled) {
      pending.transcriptReconciled = true;
      justReconciled = true;
    }
  }
  if (!pending.transcriptRefreshed || justReconciled) {
    deps.broadcaster.refreshTranscriptAfterHistoryRewrite(pending.sessionId, pending.agentId);
    pending.transcriptRefreshed = true;
  }
  if (pending.historyCursor === undefined) {
    pending.historyCursor = await deps.broadcaster.publishHistoryRewritten(
      pending.sessionId,
      pending.action,
      pending.targetMessageId,
      pending.agentId,
    );
    recordAgentStructuralMutation(deps.core, pending.sessionId, pending.agentId, pending.historyCursor);
  }
  if (!pending.resyncBroadcast) {
    deps.broadcaster.broadcastHistoryResync(pending.sessionId, pending.historyCursor);
    pending.resyncBroadcast = true;
  }
  return reconcileComplete(pending);
}

async function repairPendingReconcile(
  deps: MessageActionDeps,
  session: ISessionScopeHandle,
  agentId: string,
  operationId: string,
): Promise<void> {
  const map = pendingRewriteReconciles.get(session);
  const key = reconcileKey(session.id, agentId, operationId);
  const pending = map?.get(key);
  if (pending === undefined) return;
  try {
    const complete = await completePostCommitReconcile(deps, session, pending);
    if (complete && map?.get(key) === pending) map.delete(key);
  } catch (error) {
    onUnexpectedError(error);
  }
}

export async function replayMessageOperation(
  deps: MessageActionDeps,
  session: ISessionScopeHandle,
  agent: IAgentScopeHandle,
  targetMessageId: string,
  body: EditMessageRequest | RegenerateMessageRequest,
  action: 'edit_resend' | 'regenerate' = 'edit_resend',
): Promise<MessageActionResult | undefined> {
  if (body.operation_id === undefined) return undefined;
  const fingerprint = actionFingerprint(action, targetMessageId, body);
  const key = reconcileKey(session.id, agent.id, body.operation_id);
  const inFlight = inFlightMessageActions.get(deps.core)?.get(key);
  if (inFlight !== undefined) {
    if (inFlight.fingerprint !== fingerprint) {
      throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, 'This operation ID belongs to a different request.');
    }
    return inFlight.promise;
  }
  const prompt = agent.accessor.get(IAgentPromptService);
  const receipt = await promptRetryFor(prompt).lookup(body.operation_id, fingerprint);
  if (receipt === undefined) return undefined;
  if (pendingRewriteReconciles.get(session)?.has(key) === true) {
    const lease = await session.accessor.get(ISessionHistoryMutationService).acquire();
    try {
      await repairPendingReconcile(deps, session, agent.id, body.operation_id);
    } finally {
      lease.dispose();
    }
  }
  const handle = await replayHandle(prompt, body.operation_id, receipt);
  return { handle };
}

async function rewriteMessage(
  deps: MessageActionDeps,
  session: ISessionScopeHandle,
  agent: IAgentScopeHandle,
  targetMessageId: string,
  body: EditMessageRequest | RegenerateMessageRequest,
  resolvedContent?: PromptSubmission['content'],
): Promise<MessageActionResult> {
  const action = resolvedContent === undefined ? 'regenerate' : 'edit_resend';
  const id = body.operation_id ?? randomUUID();
  const fingerprint = actionFingerprint(action, targetMessageId, body);
  const prompt = agent.accessor.get(IAgentPromptService);
  const key = reconcileKey(session.id, agent.id, id);
  const existingInFlight = inFlightMessageActions.get(deps.core)?.get(key);
  if (existingInFlight !== undefined) {
    if (existingInFlight.fingerprint !== fingerprint) {
      throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, 'This operation ID belongs to a different request.');
    }
    return existingInFlight.promise;
  }
  const runPromise = promptRetryFor(prompt).run(id, fingerprint, async () => {
    const receipt = await promptRetryFor(prompt).lookup(id, fingerprint);
    if (receipt !== undefined) {
      if (pendingRewriteReconciles.get(session)?.has(key) === true) {
        const repairLease = await session.accessor.get(ISessionHistoryMutationService).acquire();
        try {
          await repairPendingReconcile(deps, session, agent.id, id);
        } finally {
          repairLease.dispose();
        }
      }
      const handle = await replayHandle(prompt, id, receipt);
      return { handle };
    }
    if (prompt.lookup(id) !== undefined) throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, 'This operation ID is already in use.');
    await ensurePromptAuthReady(session, agent.accessor, body);
    const branch = agent.id !== MAIN_AGENT_ID;
    const verifyTargetUnchanged = async (): Promise<boolean> => {
      try {
        const entries = await loadMessageHistoryEntries(deps.core, session.id, agent);
        const target = requireTarget(entries, session.id, targetMessageId);
        if (branch && target.contextMessage.inheritedSeed === true) return false;
        const userEntry = action === 'regenerate' ? resolveRegenerationInput(entries, target, targetMessageId) : target;
        if (!isEditableInput(userEntry.contextMessage, branch)) return false;
        const original = await locateLiveUser(agent, userEntry, action);
        return undoCountFrom(agent, original) > 0;
      } catch {
        return false;
      }
    };
    const validateCursor = () =>
      assertCursor(deps.broadcaster, session.id, body.expected_cursor, agent.id, {
        core: deps.core,
        verifyTargetUnchanged,
      });
    const preparePlan = async () => {
      await validateCursor();
      const entries = await loadMessageHistoryEntries(deps.core, session.id, agent);
      const target = requireTarget(entries, session.id, targetMessageId);
      if (branch && target.contextMessage.inheritedSeed === true) {
        unavailable(action, targetMessageId, 'outside_branch_history', target.contextMessage.role);
      }
      const userEntry = action === 'regenerate' ? resolveRegenerationInput(entries, target, targetMessageId) : target;
      if (!isEditableInput(userEntry.contextMessage, branch)) {
        unavailable(action, targetMessageId, 'unsupported_origin_or_role', userEntry.contextMessage.role);
      }
      const original = await locateLiveUser(agent, userEntry, action);
      const turns = undoCountFrom(agent, original);
      const userMessageId = original.id ?? userEntry.message.id;
      const execution = await prepareExecutionOverrides(agent, body);
      validatePromptRuntimeControls(agent.accessor, execution);
      await assertRewriteLaunchPrerequisites(session, agent, body, execution);
      return { original, turns, userMessageId, execution };
    };
    const committed = await withTargetAgentRewriteGate(session, agent.id, async () => {
      await preparePlan();
      const quiesced: QuiesceTargetAgentResult = await quiesceTargetAgentForHistoryMutation(session, agent, {
        validateCursor,
        reason: 'Stopped for message rewrite',
      });
      try {
        const plan = await preparePlan();
        let { origin, content } = plan.original;
        if (resolvedContent !== undefined) {
          const input = contentToCoreParts(resolvedContent);
          if (origin?.kind === 'skill_activation' || origin?.kind === 'plugin_command') origin = { kind: 'user' };
          if (origin?.kind === 'user') {
            const originalInput = origin.originalInput !== undefined || origin.skillActivations?.length ? input : undefined;
            origin = { ...origin, originalInput, agentRefs: undefined, agentRefContext: undefined };
          }
          content = [...plan.original.content.slice(0, bundledSkillActivations(origin).length), ...input];
        }
        const replacement: ContextMessage = { ...plan.original, id: plan.userMessageId, origin, source: undefined, content };
        const activeLease: SessionHistoryMutationLease = quiesced.lease;
        const handle = await prompt.enqueue({
          id, userMessageId: plan.userMessageId, message: replacement, retryFingerprint: fingerprint,
          execution: plan.execution, deferredDisabledTools: body.disabled_tools,
          priority: 'front',
          historyMutationLease: activeLease, alreadyMaterialized: true, parentReceiptManaged: branch,
          commitHistoryRewrite: async (record) => {
            await agent.accessor.get(IWireService).prepareTranscriptRewrite?.();
            await agent.accessor.get(IAgentConversationUndoService).undo(plan.turns, activeLease, record);
            const pending: PendingRewriteReconcile = {
              sessionId: session.id,
              agentId: agent.id,
              action,
              targetMessageId,
              promptId: record.promptId,
              lastPrompt: branch ? undefined : replacement,
              transcriptReconciled: false,
              transcriptRefreshed: false,
              resyncBroadcast: false,
            };
            const map = getPendingReconcileMap(session);
            map.set(key, pending);
            const complete = await completePostCommitReconcile(deps, session, pending);
            if (complete && map.get(key) === pending) map.delete(key);
          },
        });
        const accepted = await promptRetryFor(prompt).lookup(id, fingerprint);
        if (accepted === undefined) throw new Error2(ErrorCodes.INTERNAL, 'History rewrite receipt is missing.');
        const replacementOutcome =
          handle.state === 'blocked' || handle.state === 'failed' || handle.state === 'cancelled'
            ? handle.state
            : undefined;
        quiesced.release({ evaluateGoalScheduling: false, replacementOutcome });
        return { handle, accepted };
      } catch (error) {
        quiesced.release({ evaluateGoalScheduling: true });
        throw error;
      }
    });
    const normalized = normalizeRewriteHandle(prompt, id, committed.handle, committed.accepted);
    return { handle: normalized };
  });
  const inFlightMap = getInFlightMessageActionMap(deps.core);
  inFlightMap.set(key, { fingerprint, promise: runPromise });
  try {
    return await runPromise;
  } finally {
    if (inFlightMap.get(key)?.promise === runPromise) {
      inFlightMap.delete(key);
    }
  }
}

async function replayHandle(prompt: IAgentPromptService, id: string, receipt: PromptRetryReceipt): Promise<PromptHandle> {
  if (receipt.message === undefined || receipt.userMessageId === undefined) throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, 'This operation ID belongs to a different request.');
  const handle = await prompt.enqueue({ id, userMessageId: receipt.userMessageId, message: receipt.message,
    execution: receipt.execution, deferredDisabledTools: receipt.deferredDisabledTools,
    appendTiming: receipt.appendTiming, alreadyMaterialized: true });
  return normalizeRewriteHandle(prompt, id, handle, receipt);
}

function normalizeRewriteHandle(
  prompt: IAgentPromptService,
  id: string,
  handle: PromptHandle,
  receipt: PromptRetryReceipt,
): PromptHandle {
  const lookup = prompt.lookup(id);
  const preLaunchTerminal =
    (handle.state === 'failed' || handle.state === 'cancelled') && lookup?.turnId === undefined;
  if (preLaunchTerminal) {
    const terminalResult = lookup?.terminal?.result;
    const error = handle.error ?? (terminalResult?.type === 'failed' && terminalResult.error !== undefined
      ? toErrorPayload(terminalResult.error)
      : undefined);
    return {
      ...handle,
      error,
      createdAt: receipt.createdAt,
      appendTiming: receipt.appendTiming,
      revision: receipt.revision,
    };
  }
  if (handle.state === 'blocked') {
    return {
      ...handle,
      createdAt: receipt.createdAt,
      appendTiming: receipt.appendTiming,
      revision: receipt.revision,
    };
  }
  const state = receipt.status === 'running' ? 'running' : 'pending';
  return {
    ...handle,
    state,
    createdAt: receipt.createdAt,
    appendTiming: receipt.appendTiming,
    revision: receipt.revision,
  };
}

async function validateRewriteExecutionBinding(
  agent: IAgentScopeHandle,
  execution: import('@kiki/agent-core-v2').PromptExecutionBinding | undefined,
): Promise<void> {
  const profile = agent.accessor.get(IAgentProfileService);
  const binding = profile.data();
  const concreteThinking = typeof execution?.thinking === 'string' ? execution.thinking : undefined;
  if (
    execution?.execution === undefined &&
    binding.driver !== 'external' &&
    (binding.executorId ?? 'native') === 'native' &&
    binding.execution === undefined &&
    binding.profileName === undefined &&
    binding.modelAlias === undefined
  ) {
    await profile.validateBind({
      profile: execution?.profile,
      model: execution?.model,
      thinking: concreteThinking,
      strictThinking: concreteThinking !== undefined,
    });
    return;
  }
  if (execution === undefined) {
    if (binding.execution?.schedule?.choice === 'auto' && (binding.executorId ?? 'native') !== 'native') {
      await profile.validateBind({ execution: binding.execution.selection });
    }
    return;
  }
  if (execution.thinking === null && execution.execution === undefined && execution.profile === undefined) {
    if (binding.execution !== undefined) {
      await profile.validateBind({
        execution: {
          ...binding.execution.selection,
          overrides: { ...binding.execution.selection.overrides, thinking: null },
        },
        model: execution.model,
        thinking: null,
      });
    }
    return;
  }
  if (execution.execution !== undefined) {
    await profile.validateBind({
      execution: {
        ...execution.execution,
        overrides: {
          ...execution.execution.overrides,
          permission_mode: execution.permissionMode ?? execution.execution.overrides?.permission_mode,
        },
      },
      model: execution.model,
      thinking: execution.thinking,
    });
    return;
  }
  if (binding.execution !== undefined && execution.profile === undefined && (execution.model !== undefined || concreteThinking !== undefined)) {
    await profile.validateBind({
      execution: binding.execution.selection,
      model: execution.model,
      thinking: concreteThinking,
    });
    return;
  }
  if (execution.profile !== undefined && binding.profileName !== execution.profile) {
    await profile.validateBind({
      profile: execution.profile,
      model: execution.model,
      thinking: concreteThinking,
      strictThinking: concreteThinking !== undefined,
    });
  }
}

async function assertRewriteLaunchPrerequisites(
  session: ISessionScopeHandle,
  agent: IAgentScopeHandle,
  overrides: PromptExecutionOverrides,
  execution: import('@kiki/agent-core-v2').PromptExecutionBinding | undefined,
): Promise<void> {
  await validateRewriteExecutionBinding(agent, execution);
  const profile = agent.accessor.get(IAgentProfileService);
  const binding = profile.data();
  const config = agent.accessor.get(IConfigService);
  const defaultModel = nonEmptyString(config.get<string>('defaultModel'));
  const concreteThinking = typeof overrides.thinking === 'string' ? overrides.thinking : undefined;

  let effectiveExecutor = binding.executorId ?? 'native';
  if (overrides.execution !== undefined) {
    effectiveExecutor = overrides.execution.executor;
  } else if (overrides.profile !== undefined && overrides.profile !== binding.profileName) {
    const catalog = session.accessor.get(ISessionAgentProfileCatalog);
    await catalog.ready;
    const selected = overrides.profile === DEFAULT_AGENT_PROFILE_NAME
      ? catalog.getDefault()
      : catalog.get(overrides.profile);
    if (selected === undefined) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, `Unknown agent profile: "${overrides.profile}"`);
    }
    effectiveExecutor = selected.executor ?? 'native';
  } else if (effectiveExecutor === 'native') {
    const boundModel = nonEmptyString(binding.modelAlias);
    const requestedModel = nonEmptyString(overrides.model);
    if (boundModel === undefined && binding.endpoint === undefined && requestedModel === undefined) {
      let defaultProfileModel: string | undefined;
      let defaultProfileEndpoint = false;
      if (binding.profileName === undefined) {
        const catalog = session.accessor.get(ISessionAgentProfileCatalog);
        await catalog.ready;
        const selected = catalog.getDefault();
        if ((selected.executor ?? 'native') !== 'native') {
          effectiveExecutor = selected.executor!;
        } else {
          defaultProfileModel = nonEmptyString(selected.modelAlias);
          defaultProfileEndpoint = selected.endpoint !== undefined;
        }
      }
      if (effectiveExecutor === 'native' && defaultProfileModel === undefined && !defaultProfileEndpoint && defaultModel === undefined) {
        throw new Error2(ErrorCodes.MODEL_NOT_CONFIGURED, 'No model is configured for this agent.');
      }
    }
    if (effectiveExecutor === 'native' && boundModel === undefined && (requestedModel !== undefined || concreteThinking !== undefined)) {
      const validation = profile.validateBinding({ modelAlias: requestedModel, thinkingEffort: concreteThinking });
      if (!validation.ok) throw new Error2(ErrorCodes.REQUEST_INVALID, validation.diagnostic);
    }
  }

  if (effectiveExecutor !== 'native') {
    const externalState = externalStateForGeneration(
      agent.accessor.get(IAgentStateService).get(externalExecutorKey),
      binding.execution?.generation,
    );
    const sessionRef = externalState.sessionRef;
    const hasRemoteAcpSession = typeof sessionRef?.ref['sessionId'] === 'string' && sessionRef.ref['sessionId'].length > 0;
    const alreadyInvalidated =
      sessionRef?.ref['copiedIdentity'] === true ||
      sessionRef?.ref['kikiPoisonedSessionId'] === sessionRef?.ref['sessionId'] ||
      sessionRef?.ref['kikiUndoInvalidatedSessionId'] === sessionRef?.ref['sessionId'];
    if (hasRemoteAcpSession && !alreadyInvalidated) {
      const registry = agent.accessor.get(IAgentExecutorRegistry);
      const protocol = registry.get(effectiveExecutor)?.protocol ?? registry.get(externalState.executorId ?? '')?.protocol;
      if (protocol !== 'codex-app-server') {
        throw new Error2(
          ErrorCodes.SESSION_UNDO_UNAVAILABLE,
          'History rewrite is not supported for this ACP session because its remote session cannot be rewound.',
          {
            details: {
              reason: 'external_executor_rewind_unsupported',
              executor_id: effectiveExecutor,
              protocol: protocol ?? 'acp-v1',
            },
          },
        );
      }
    }
  }
}

function nonEmptyString(value: string | undefined): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function actionFingerprint(action: string, target: string, body: EditMessageRequest | RegenerateMessageRequest): string {
  const canonical = JSON.stringify({ action, target, body }, (_key, value: unknown) =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).toSorted(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) : value);
  return createHash('sha256').update(canonical).digest('hex');
}

export function assertTargetAgentIdle(session: ISessionScopeHandle, agent: IAgentScopeHandle): void {
  const reason = targetAgentBusyReason(session, agent);
  if (reason !== undefined) throw busy(reason);
}

export function resolveForkMessageBoundary(
  entries: readonly MessageHistoryEntry[],
  targetMessageId: string,
): { turnIndex: number; throughUserMessage: boolean } {
  let turnIndex = -1;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (isForkUserBoundary(entry.contextMessage)) turnIndex += 1;
    if (!matchesTargetMessage(entry, targetMessageId)) continue;
    if (isForkUserBoundary(entry.contextMessage)) {
      return { turnIndex, throughUserMessage: true };
    }
    if (entry.contextMessage.role !== 'assistant' || entry.contextMessage.toolCalls.length > 0 || entry.contextMessage.partial === true) {
      unavailable('fork', targetMessageId, 'unsupported_message_boundary', entry.contextMessage.role);
    }
    const turnId = entry.contextMessage.source?.turnId;
    let end = entries.length;
    for (let next = index + 1; next < entries.length; next += 1) {
      const message = entries[next]!.contextMessage;
      if (isForkUserBoundary(message) || (turnId !== undefined && message.source?.turnId !== undefined && message.source.turnId !== turnId)) {
        end = next;
        break;
      }
    }
    const finalAssistant = entries
      .slice(0, end)
      .findLast((candidate) =>
        candidate.contextMessage.role === 'assistant' &&
        candidate.contextMessage.toolCalls.length === 0,
      );
    if (finalAssistant !== entry || turnIndex < 0) {
      unavailable(
        'fork',
        targetMessageId,
        'not_final_assistant_boundary',
        entry.contextMessage.role,
        finalAssistant?.message.id,
      );
    }
    return { turnIndex, throughUserMessage: false };
  }
  unavailable('fork', targetMessageId, 'target_not_found', 'unknown');
}

const STRUCTURAL_CURSOR_EVENT_TYPES = new Set<string>([
  'event.session.history_rewritten',
  'context.undo',
  'context.undone',
  'context.clear',
  'context.spliced',
  'context.apply_compaction',
  'full_compaction.complete',
  'agent.branch_sealed',
]);

function isStructuralEventForAgent(
  envelope: { readonly type: string; readonly payload: unknown },
  targetAgentId: string,
): boolean {
  if (!STRUCTURAL_CURSOR_EVENT_TYPES.has(envelope.type)) return false;
  const payload = typeof envelope.payload === 'object' && envelope.payload !== null
    ? envelope.payload as Record<string, unknown>
    : undefined;
  const eventAgentId = typeof payload?.['agentId'] === 'string' && payload['agentId'].length > 0
    ? payload['agentId']
    : typeof payload?.['agent_id'] === 'string' && payload['agent_id'].length > 0
      ? payload['agent_id']
      : undefined;
  if (eventAgentId === undefined) return true;
  return eventAgentId === targetAgentId;
}

function isTargetCursorAdvanceAllowed(
  replay: BufferedSinceResult,
  since: number,
  targetAgentId: string,
): boolean {
  if (replay.resyncRequired || replay.events.length !== replay.currentSeq - since) return false;
  for (const { envelope } of replay.events) {
    if (isStructuralEventForAgent(envelope, targetAgentId)) return false;
  }
  return true;
}

export interface AssertCursorOptions {
  readonly core?: Scope;
  readonly verifyTargetUnchanged?: () => Promise<boolean>;
}

export async function assertCursor(
  broadcaster: SessionEventBroadcaster,
  sessionId: string,
  expected: { seq: number; epoch: string },
  targetAgentId = MAIN_AGENT_ID,
  options?: AssertCursorOptions,
): Promise<void> {
  const current = await broadcaster.getCursor(sessionId);
  if (expected.seq === current.seq && expected.epoch === current.epoch) return;
  if (expected.epoch === current.epoch && expected.seq < current.seq) {
    const lastStructural = options?.core === undefined
      ? undefined
      : agentLastStructuralSeq.get(options.core)?.get(agentStructuralKey(sessionId, targetAgentId));
    if (lastStructural !== undefined && lastStructural.epoch === current.epoch && expected.seq < lastStructural.seq) {
      throw new Error2(ErrorCodes.SESSION_CURSOR_MISMATCH, 'Session cursor no longer matches', {
        details: { expected, current },
      });
    }
    const replay = await broadcaster.getBufferedSince(sessionId, expected);
    if (isTargetCursorAdvanceAllowed(replay, expected.seq, targetAgentId)) return;
    if (
      replay.resyncRequired === 'buffer_overflow' &&
      options?.verifyTargetUnchanged !== undefined &&
      await options.verifyTargetUnchanged()
    ) {
      return;
    }
  }
  throw new Error2(ErrorCodes.SESSION_CURSOR_MISMATCH, 'Session cursor no longer matches', {
    details: { expected, current },
  });
}

function matchesTargetMessage(entry: MessageHistoryEntry, targetMessageId: string): boolean {
  if (entry.message.id === targetMessageId) return true;
  return entry.contextMessage.role === 'assistant' && entry.contextMessage.source?.stepId === targetMessageId;
}

function requireTarget(
  entries: readonly MessageHistoryEntry[],
  sessionId: string,
  targetMessageId: string,
): MessageHistoryEntry {
  const matches = entries.filter((entry) => matchesTargetMessage(entry, targetMessageId));
  if (matches.length === 1) return matches[0]!;
  throw new Error2(ErrorCodes.MESSAGE_ACTION_UNAVAILABLE, 'Target message is unavailable', {
    details: {
      action: 'locate',
      target_message_id: targetMessageId,
      reason: matches.length > 1 ? 'ambiguous_target' : `message_not_found_in_session:${sessionId}`,
    },
  });
}

function isEditableInput(message: ContextMessage, branch: boolean): boolean {
  const { origin } = message;
  if (!isUndoAnchor(message)) return false;
  if (!branch || origin === undefined || origin.kind === 'user' || origin.kind === 'plugin_command' || origin.kind === 'skill_activation') return true;
  return origin.kind === 'merged' && origin.origins.every((part) => isEditableInput({ ...message, origin: part }, branch));
}

function resolveRegenerationInput(
  entries: readonly MessageHistoryEntry[],
  target: MessageHistoryEntry,
  targetMessageId: string,
): MessageHistoryEntry {
  if (target.contextMessage.role === 'user') {
    if (isUndoAnchor(target.contextMessage)) return target;
    unavailable('regenerate', targetMessageId, 'unsupported_origin_or_role', 'user');
  }
  if (target.contextMessage.role !== 'assistant') {
    unavailable('regenerate', targetMessageId, 'unsupported_origin_or_role', target.contextMessage.role);
  }
  if (target.contextMessage.toolCalls.length > 0 || target.contextMessage.partial === true) {
    unavailable('regenerate', targetMessageId, 'not_final_assistant_in_turn', target.contextMessage.role);
  }
  const turnId = target.contextMessage.source?.turnId;
  let end = entries.length;
  for (let next = target.index + 1; next < entries.length; next += 1) {
    const message = entries[next]!.contextMessage;
    if (
      isUndoAnchor(message) ||
      message.origin?.kind === 'compaction_summary' ||
      message.inheritedSeed === true ||
      (turnId !== undefined && message.source?.turnId !== undefined && message.source.turnId !== turnId)
    ) {
      end = next;
      break;
    }
  }
  const finalAssistantInTurn = entries
    .slice(0, end)
    .findLast((candidate) =>
      candidate.contextMessage.role === 'assistant' &&
      candidate.contextMessage.toolCalls.length === 0 &&
      candidate.contextMessage.partial !== true,
    );
  if (finalAssistantInTurn !== target) {
    unavailable(
      'regenerate',
      targetMessageId,
      'not_final_assistant_in_turn',
      target.contextMessage.role,
      finalAssistantInTurn?.message.id,
    );
  }
  for (let index = target.index - 1; index >= 0; index -= 1) {
    const candidate = entries[index];
    if (candidate === undefined) continue;
    if (candidate.contextMessage.origin?.kind === 'compaction_summary' || candidate.contextMessage.inheritedSeed === true) {
      throw new Error2(
        ErrorCodes.SESSION_UNDO_UNAVAILABLE,
        'Message is behind a compaction or checkpoint boundary',
        { details: { reason: 'compaction_boundary', target_message_id: targetMessageId } },
      );
    }
    const inputTurn = candidate.contextMessage.source?.turnId;
    const replyTurn = target.contextMessage.source?.turnId;
    if (candidate.contextMessage.role === 'user' && inputTurn !== undefined && replyTurn !== undefined && inputTurn !== replyTurn) break;
    if (isUndoAnchor(candidate.contextMessage)) return candidate;
  }
  unavailable(
    'regenerate',
    targetMessageId,
    'assistant_has_no_completed_user_turn',
    target.contextMessage.role,
    finalAssistantInTurn?.message.id,
  );
}

function liveUndoBoundaryIndex(history: readonly ContextMessage[]): number {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index]!;
    if (message.origin?.kind === 'compaction_summary' || message.inheritedSeed === true) {
      return index + 1;
    }
  }
  return 0;
}

async function locateLiveUser(
  agent: IAgentScopeHandle,
  entry: MessageHistoryEntry,
  action: 'edit_resend' | 'regenerate',
): Promise<ContextMessage> {
  const history = agent.accessor.get(IAgentContextMemoryService).get();
  const boundary = liveUndoBoundaryIndex(history);
  const undoable = history.slice(boundary).filter(isUndoAnchor);
  const target = entry.contextMessage;
  if (target.id !== undefined) {
    const match = undoable.findLast((message) => message.id === target.id && message.providerMessageId === target.providerMessageId);
    if (match !== undefined) return match;
    if (agent.id !== MAIN_AGENT_ID && !history.some((message) => message.id === target.id && message.providerMessageId === target.providerMessageId)) {
      unavailable(action, entry.message.id, 'outside_branch_history', target.role);
    }
  } else if (boundary === 0) {
    const indexed = history[entry.index];
    if (indexed !== undefined && indexed.id === undefined && isUndoAnchor(indexed) &&
        JSON.stringify(indexed.origin) === JSON.stringify(target.origin)) {
      const blobs = agent.accessor.get(IAgentBlobService);
      const content = await blobs.loadParts(target.content);
      if (JSON.stringify(await blobs.loadParts(indexed.content)) === JSON.stringify(content)) return indexed;
    }
  }
  throw new Error2(
    ErrorCodes.SESSION_UNDO_UNAVAILABLE,
    'Message is behind a compaction or checkpoint boundary',
    { details: { reason: 'compaction_boundary', target_message_id: entry.message.id } },
  );
}

function undoCountFrom(agent: IAgentScopeHandle, target: ContextMessage): number {
  const history = agent.accessor.get(IAgentContextMemoryService).get();
  const index = history.indexOf(target);
  const count = index === -1 ? 0 : history.slice(index).filter(isUndoAnchor).length;
  if (count <= 0) {
    throw new Error2(ErrorCodes.SESSION_UNDO_UNAVAILABLE, 'Message is no longer undoable', {
      details: { reason: 'checkpoint_lost', target_message_id: target.id },
    });
  }
  return count;
}

export async function prepareExecutionOverrides(
  agent: IAgentScopeHandle,
  overrides: PromptExecutionOverrides,
): Promise<import('@kiki/agent-core-v2').PromptExecutionBinding | undefined> {
  const profile = agent.accessor.get(IAgentProfileService);
  const concreteThinking = typeof overrides.thinking === 'string' ? overrides.thinking : undefined;
  if (overrides.execution === undefined && (overrides.model !== undefined || concreteThinking !== undefined)) {
    const binding = profile.data();
    if ((binding.executorId ?? 'native') === 'native') {
      if (binding.modelAlias !== undefined && (overrides.profile === undefined || overrides.profile === binding.profileName)) {
        const prepared = await profile.prepareModelSwitchBinding(overrides.model ?? binding.modelAlias, concreteThinking);
        prepared.assertCurrent();
      }
    } else {
      const validation = profile.validateBinding({ modelAlias: overrides.model, thinkingEffort: concreteThinking });
      if (!validation.ok) throw new Error2(ErrorCodes.REQUEST_INVALID, validation.diagnostic);
    }
  }
  const execution = {
    execution: overrides.execution, profile: overrides.profile, model: overrides.model, thinking: overrides.thinking,
    permissionMode: overrides.permission_mode, planGate: overrides.plan_gate, planMode: overrides.plan_mode,
    personaGreetingReply: overrides.persona_greeting_reply,
  };
  return Object.values(execution).every((value) => value === undefined) ? undefined : execution;
}

async function updateLastPrompt(
  core: Scope,
  session: ISessionScopeHandle,
  message: ContextMessage,
): Promise<void> {
  await applyPromptMetadataUpdate(
    {
      metadata: session.accessor.get(ISessionMetadata),
      eventService: core.accessor.get(IEventService),
      sessionId: session.id,
    },
    promptMetadataTextFromContentParts(message.content),
  );
}

function busy(reason: string): Error2 {
  return new Error2(ErrorCodes.SESSION_BUSY, 'Session must be completely idle', {
    details: { reason },
  });
}

function isForkUserBoundary(message: ContextMessage): boolean {
  if (isUndoAnchor(message)) return true;
  return message.role === 'user' &&
    message.inheritedSeed !== true &&
    message.origin?.kind === 'shell_command' &&
    message.origin.phase === 'input';
}

function unavailable(
  action: 'edit_resend' | 'regenerate' | 'fork',
  targetMessageId: string,
  reason: string,
  targetRole: string,
  latestAssistantMessageId?: string,
): never {
  throw new Error2(ErrorCodes.MESSAGE_ACTION_UNAVAILABLE, 'Message action is unavailable', {
    details: {
      action,
      target_message_id: targetMessageId,
      reason,
      target_role: targetRole,
      latest_assistant_message_id: latestAssistantMessageId,
    },
  });
}
