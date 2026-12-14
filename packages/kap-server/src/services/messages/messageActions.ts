import { createHash, randomUUID } from 'node:crypto';

import {
  DEFAULT_AGENT_PROFILE_NAME,
  Error2,
  ErrorCodes,
  IAgentActivityView,
  IAgentBlobService,
  IAgentContextMemoryService,
  IAgentConversationUndoService,
  IAgentFullCompactionService,
  IAgentLifecycleService,
  IAgentProfileService,
  IAgentPromptService,
  IConfigService,
  IEventService,
  ISessionActivityView,
  ISessionAgentProfileCatalog,
  ISessionHistoryMutationService,
  ISessionInteractionService,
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

export interface MessageActionDeps {
  readonly core: Scope;
  readonly broadcaster: SessionEventBroadcaster;
  readonly transcriptService: TranscriptService;
}

export async function editAndResendMessage(
  deps: MessageActionDeps,
  session: ISessionScopeHandle,
  agent: IAgentScopeHandle,
  targetMessageId: string,
  body: EditMessageRequest,
  resolvedContent: PromptSubmission['content'],
): Promise<PromptHandle> {
  return rewriteMessage(deps, session, agent, targetMessageId, body, resolvedContent);
}

export async function regenerateMessage(
  deps: MessageActionDeps,
  session: ISessionScopeHandle,
  agent: IAgentScopeHandle,
  targetMessageId: string,
  body: RegenerateMessageRequest,
): Promise<PromptHandle> {
  return rewriteMessage(deps, session, agent, targetMessageId, body);
}

interface PendingRewriteReconcile {
  readonly sessionId: string;
  readonly agentId: string;
  readonly action: 'edit_resend' | 'regenerate';
  readonly targetMessageId: string;
  readonly branch: boolean;
  readonly replacement: ContextMessage;
  metadataUpdated: boolean;
  transcriptReconciled: boolean;
  transcriptRefreshed: boolean;
  historyCursor?: { seq: number; epoch: string };
  resyncBroadcast: boolean;
}

const pendingRewriteReconciles = new WeakMap<Scope, Map<string, PendingRewriteReconcile>>();
const pendingRewriteLifecycleScopes = new WeakSet<Scope>();

function reconcileKey(sessionId: string, agentId: string, operationId: string): string {
  return `${sessionId}\0${agentId}\0${operationId}`;
}

function getPendingReconcileMap(core: Scope): Map<string, PendingRewriteReconcile> {
  if (!pendingRewriteLifecycleScopes.has(core)) {
    pendingRewriteLifecycleScopes.add(core);
    followSessionLifecycles(core.accessor, (service) => service.onDidCloseSession(({ sessionId }) => {
      const map = pendingRewriteReconciles.get(core);
      if (map === undefined) return;
      const prefix = `${sessionId}\0`;
      for (const key of map.keys()) {
        if (key.startsWith(prefix)) map.delete(key);
      }
    }));
  }
  let map = pendingRewriteReconciles.get(core);
  if (map === undefined) {
    map = new Map();
    pendingRewriteReconciles.set(core, map);
  }
  return map;
}

async function completePostCommitReconcile(
  deps: MessageActionDeps,
  session: ISessionScopeHandle,
  pending: PendingRewriteReconcile,
): Promise<boolean> {
  if (!pending.metadataUpdated) {
    await updateLastPrompt(deps.core, session, pending.replacement);
    pending.metadataUpdated = true;
  }
  let justReconciled = false;
  if (!pending.transcriptReconciled) {
    const reconciled = await deps.transcriptService.reconcileAfterRewrite(pending.sessionId, pending.agentId);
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
  }
  if (!pending.resyncBroadcast) {
    deps.broadcaster.broadcastHistoryResync(pending.sessionId, pending.historyCursor);
    pending.resyncBroadcast = true;
  }
  return pending.metadataUpdated && pending.transcriptReconciled && pending.transcriptRefreshed && pending.historyCursor !== undefined && pending.resyncBroadcast;
}

async function repairPendingReconcile(
  deps: MessageActionDeps,
  session: ISessionScopeHandle,
  agentId: string,
  operationId: string,
): Promise<void> {
  const map = pendingRewriteReconciles.get(deps.core);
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
): Promise<PromptHandle | undefined> {
  if (body.operation_id === undefined) return undefined;
  const prompt = agent.accessor.get(IAgentPromptService);
  const receipt = await promptRetryFor(prompt).lookup(body.operation_id, actionFingerprint(action, targetMessageId, body));
  if (receipt === undefined) return undefined;
  const key = reconcileKey(session.id, agent.id, body.operation_id);
  if (pendingRewriteReconciles.get(deps.core)?.has(key) === true) {
    const lease = await session.accessor.get(ISessionHistoryMutationService).acquire();
    try {
      await repairPendingReconcile(deps, session, agent.id, body.operation_id);
    } finally {
      lease.dispose();
    }
  }
  return replayHandle(prompt, body.operation_id, receipt);
}

async function rewriteMessage(
  deps: MessageActionDeps,
  session: ISessionScopeHandle,
  agent: IAgentScopeHandle,
  targetMessageId: string,
  body: EditMessageRequest | RegenerateMessageRequest,
  resolvedContent?: PromptSubmission['content'],
): Promise<PromptHandle> {
  const action = resolvedContent === undefined ? 'regenerate' : 'edit_resend';
  const id = body.operation_id ?? randomUUID();
  const fingerprint = actionFingerprint(action, targetMessageId, body);
  const prompt = agent.accessor.get(IAgentPromptService);
  const lease = await session.accessor.get(ISessionHistoryMutationService).acquire();
  try {
    const receipt = await promptRetryFor(prompt).lookup(id, fingerprint);
    if (receipt !== undefined) {
      await repairPendingReconcile(deps, session, agent.id, id);
      return await replayHandle(prompt, id, receipt);
    }
    if (prompt.lookup(id) !== undefined) throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, 'This operation ID is already in use.');
    await ensurePromptAuthReady(session, agent.accessor, body);
    const branch = agent.id !== MAIN_AGENT_ID;
    await assertCursor(deps.broadcaster, session.id, body.expected_cursor, branch ? agent.id : undefined);
    assertSessionIdle(session);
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
    let { origin, content } = original;
    if (resolvedContent !== undefined) {
      const input = contentToCoreParts(resolvedContent);
      if (origin?.kind === 'skill_activation' || origin?.kind === 'plugin_command') origin = { kind: 'user' };
      if (origin?.kind === 'user') {
        const originalInput = origin.originalInput !== undefined || origin.skillActivations?.length ? input : undefined;
        origin = { ...origin, originalInput, agentRefs: undefined, agentRefContext: undefined };
      }
      content = [...original.content.slice(0, bundledSkillActivations(origin).length), ...input];
    }
    const replacement: ContextMessage = { ...original, id: userMessageId, origin, source: undefined, content };
    const key = reconcileKey(session.id, agent.id, id);
    const handle = await prompt.enqueue({
      id, userMessageId, message: replacement, retryFingerprint: fingerprint,
      execution, deferredDisabledTools: body.disabled_tools,
      historyMutationLease: lease, alreadyMaterialized: true, parentReceiptManaged: branch,
      commitHistoryRewrite: async (record) => {
        await agent.accessor.get(IAgentConversationUndoService).undo(turns, lease, record);
        const pending: PendingRewriteReconcile = {
          sessionId: session.id,
          agentId: agent.id,
          action,
          targetMessageId,
          branch,
          replacement,
          metadataUpdated: branch,
          transcriptReconciled: false,
          transcriptRefreshed: false,
          resyncBroadcast: false,
        };
        const map = getPendingReconcileMap(deps.core);
        map.set(key, pending);
        const complete = await completePostCommitReconcile(deps, session, pending);
        if (complete && map.get(key) === pending) map.delete(key);
      },
    });
    const accepted = await promptRetryFor(prompt).lookup(id, fingerprint);
    if (accepted === undefined) throw new Error2(ErrorCodes.INTERNAL, 'History rewrite receipt is missing.');
    return normalizeRewriteHandle(prompt, id, handle, accepted);
  } finally {
    lease.dispose();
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

export function assertSessionIdle(session: ISessionScopeHandle): void {
  const lifecycle = session.accessor.get(IAgentLifecycleService);
  for (const agent of lifecycle.list()) {
    const activity = agent.accessor.get(IAgentActivityView).state();
    if (activity.turn !== undefined) throw busy('active_turn');
    const prompts = agent.accessor.get(IAgentPromptService).list();
    if (prompts.active !== undefined || prompts.pending.length > 0) throw busy('queued_prompt');
    if (agent.accessor.get(IAgentFullCompactionService).compacting !== null) throw busy('compaction');
    if (activity.background.length > 0) throw busy('background_work');
  }
  const activity = session.accessor.get(ISessionActivityView).state();
  if (
    activity.pendingInteraction !== 'none' ||
    session.accessor.get(ISessionInteractionService).listPending().length > 0
  ) {
    throw busy('pending_interaction');
  }
  if (activity.busy) throw busy('background_work');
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

function isBranchRestore(replay: BufferedSinceResult, since: number, branchId: string): boolean {
  if (replay.resyncRequired || replay.events.length !== replay.currentSeq - since) return false;
  let creations = 0;
  for (const { envelope } of replay.events) {
    const payload = typeof envelope.payload === 'object' && envelope.payload !== null
      ? envelope.payload as Record<string, unknown>
      : undefined;
    if (envelope.type === 'event.session.work_changed') {
      if (payload?.['executing'] !== false || payload?.['main_turn_active'] !== false || payload?.['pending_interaction'] !== 'none') return false;
      continue;
    }
    if ((envelope.type !== 'agent.created' && envelope.type !== 'agent.disposed' && envelope.type !== 'task.restoration_settled') || payload?.['agentId'] !== branchId) return false;
    if (envelope.type === 'agent.created') creations++;
  }
  return creations === 1;
}

export async function assertCursor(
  broadcaster: SessionEventBroadcaster,
  sessionId: string,
  expected: { seq: number; epoch: string },
  restoredBranchId?: string,
): Promise<void> {
  const current = await broadcaster.getCursor(sessionId);
  if (expected.seq === current.seq && expected.epoch === current.epoch) return;
  if (restoredBranchId !== undefined && expected.epoch === current.epoch && expected.seq < current.seq) {
    const replay = await broadcaster.getBufferedSince(sessionId, expected);
    if (isBranchRestore(replay, expected.seq, restoredBranchId)) return;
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
  const latestInput = entries.findLast((entry) => isUndoAnchor(entry.contextMessage));
  if (target.contextMessage.role === 'user') {
    if (target === latestInput) return target;
    unavailable('regenerate', targetMessageId, isUndoAnchor(target.contextMessage) ? 'not_latest_user_input' : 'unsupported_origin_or_role', 'user');
  }
  const latestAssistant = entries.findLast((entry) => entry.contextMessage.role === 'assistant' && entry.contextMessage.toolCalls.length === 0);
  if (
    target.contextMessage.role !== 'assistant' ||
    target.contextMessage.toolCalls.length > 0 ||
    latestAssistant !== target || (latestInput !== undefined && latestInput.index > target.index)
  ) {
    unavailable(
      'regenerate',
      targetMessageId,
      'not_latest_final_assistant',
      target.contextMessage.role,
      latestAssistant?.message.id,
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
    latestAssistant?.message.id,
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
