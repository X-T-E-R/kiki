import { ulid } from 'ulid';

import type { IAgentScopeHandle } from '#/_base/di/scope';
import { IInstantiationService, ref, type LiveRef, type ServicesAccessor } from '#/_base/di/instantiation';
import { Emitter } from '#/_base/event';
import { ILogService } from '#/_base/log/log';
import {
  PERSISTED_AGENT_PROFILE_INLINE_BYTE_BUDGET,
  readPersistedAgentProfileSnapshot,
  resolvePersistedAgentCreateOptions,
} from '#/session/agentProfileSnapshot';
import { Service } from '#/_base/di/service';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { BranchBase } from '#/agent/contextMemory/contextEvents';
import {
  PLUGIN_TOOL_CONTEXT_VERSION,
  PluginToolContextSeeded,
  readPluginToolContextState,
  resolveBranchPluginToolContextSeed,
} from '#/agent/plugin/pluginToolContextOps';
import { newMessageId } from '#/agent/contextMemory/messageId';
import type { BranchFoldOrigin, ContextMessage } from '#/agent/contextMemory/types';
import { IAgentFullCompactionService } from '#/agent/fullCompaction/fullCompaction';
import { contextWindowEpochKey } from '#/agent/fullCompaction/windowEpoch';
import { turnKey } from '#/agent/loop/turnOps';
import { IAgentProfileService } from '#/agent/profile/profile';
import { resolveAgentEffectiveTrustTier } from '#/agent/profile/trustTier';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentSystemReminderService } from '#/agent/systemReminder/systemReminder';
import { IAgentTokenCountingService } from '#/agent/tokenCounting/tokenCounting';
import { IAgentToolApprovalService } from '#/agent/toolApproval/toolApproval';
import { denyToolExecution } from '#/agent/toolExecutor/beforeToolExecuteEvent';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import { DEFAULT_AGENT_PROFILE_NAME } from '#/app/agentProfileCatalog/agentProfileCatalog';
import { BRANCH_CONFIG_SECTION, type BranchConfig } from '#/app/branch/configSection';
import { IConfigService } from '#/app/config/config';
import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { Error2, ErrorCodes } from '#/errors';
import { IModelService } from '#/kosong/model/model';
import { IProviderService } from '#/kosong/provider/provider';
import { isUntrustedTrustTier, resolveEffectiveTrustTier } from '#/kosong/provider/trustTier';
import { IAgentCollaborationMessageStore } from '#/session/agentCollaboration/messageMailbox';
import { COLLABORATION_TASK_NAME_LABEL, IAgentCollaborationRegistry } from '#/session/agentCollaboration/registry';
import { subagentParentAgentId } from '#/session/agentLifecycle/subagentMetadata';
import { IAgentLifecycleService, MAIN_AGENT_ID } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata, type AgentMeta } from '#/session/sessionMetadata/sessionMetadata';
import { AUTONOMOUS_RECEIPT_POLICY_LABEL } from '#/session/subagent/autonomousReceipt';
import { readTodoState, todoKey, ToolsUpdateStore } from '#/session/todo/todoOps';
import { IEventDispatcher } from '#/state/eventDispatcher';

import { IAgentBranchGuardService } from './agentBranchGuardService';
import {
  AgentBranchSealed,
  BranchTurnMerged,
  AgentToolLockChanged,
  branchCoverageKey,
  branchSealedKey,
  branchToolLockKey,
  isBranchWorkCovered,
} from './branchOps';
import {
  type CreateSessionBranchInput,
  type CreateSessionBranchResult,
  type DiscardSessionBranchInput,
  type DiscardSessionBranchResult,
  type FoldSessionBranchInput,
  type FoldSessionBranchResult,
  ISessionBranchService,
  ISessionBtwService,
  type SetSessionBranchToolsLockInput,
  type SetSessionBranchToolsLockResult,
  SIDE_QUESTION_SYSTEM_REMINDER,
  TOOL_CALL_DISABLED_MESSAGE,
} from './btw';
import { buildBranchSeedMessages } from './seedBuilder';

const FOLD_PROMPT_MESSAGE =
  'Summarize the key findings, decisions, and outcomes of this branch, then call the Merge tool with `done: true` so the main conversation receives a clean handoff.';

interface FoldOperationRecord {
  readonly foldId: string;
  readonly capturedWorkSeq: number;
  parentEnqueued: boolean;
  completed?: FoldSessionBranchResult;
}

export class SessionBranchService extends Service implements ISessionBranchService {
  declare readonly _serviceBrand: undefined;
  private readonly profileHost: { readonly accessor: ServicesAccessor };
  private readonly foldTails = new Map<string, Promise<unknown>>();
  private readonly foldingBranches = new Map<string, number>();
  private readonly foldOperations = new Map<string, FoldOperationRecord>();
  private readonly foldSettled = this._register(new Emitter<string>());
  readonly onDidSettleFold = this.foldSettled.event;
  private readonly lifetime = new AbortController();

  constructor(
    @IInstantiationService instantiation: IInstantiationService,
    @IAgentLifecycleService private readonly lifecycle: IAgentLifecycleService,
    @ISessionMetadata private readonly metadata: ISessionMetadata,
    @IAgentCollaborationRegistry private readonly names: IAgentCollaborationRegistry,
    @ISessionContext private readonly session: ISessionContext,
    @IConfigService private readonly configService: IConfigService,
    @IOptionalCapabilityPolicy private readonly capabilities?: IOptionalCapabilityPolicy,
    @ref(IAgentCollaborationMessageStore) private readonly mailboxRef?: LiveRef<IAgentCollaborationMessageStore>,
  ) {
    super();
    this.profileHost = { accessor: { get: (id) => instantiation.invokeFunction((accessor) => accessor.get(id)) } };
    this._register({ dispose: () => { this.lifetime.abort(new Error('Session branch service disposed')); } });
  }

  isBranch(agentId: string): boolean {
    if (agentId === MAIN_AGENT_ID) return false;
    const agent = this.metadata.peekAgent !== undefined ? this.metadata.peekAgent(agentId) : this.metadata.snapshot().agents?.[agentId];
    return agent?.labels?.['branch'] === 'true';
  }

  isToolsLocked(agentId: string): boolean {
    const handle = this.lifecycle.get(agentId);
    if (handle !== undefined) {
      return handle.accessor.get(IAgentStateService).get(branchToolLockKey) === true;
    }
    const agent = this.metadata.peekAgent !== undefined ? this.metadata.peekAgent(agentId) : this.metadata.snapshot().agents?.[agentId];
    return agent?.labels?.['toolsLocked'] === 'true';
  }

  isSealed(agentId: string): boolean {
    const handle = this.lifecycle.get(agentId);
    if (handle !== undefined) {
      const states = handle.accessor.get(IAgentStateService);
      if (states.get(branchSealedKey) !== true) return false;
      const coverage = readBranchCoverage(states);
      if (coverage !== undefined && !isBranchWorkCovered(coverage)) return false;
      if (hasPendingBranchPrompts(handle)) return false;
      return true;
    }
    const agent = this.metadata.peekAgent !== undefined ? this.metadata.peekAgent(agentId) : this.metadata.snapshot().agents?.[agentId];
    return agent?.labels?.['branchSealed'] === 'true';
  }

  isFolding(agentId: string): boolean {
    return this.foldingBranches.has(agentId);
  }

  private assertBranchAllowed(initiator: 'user' | 'agent', toolsLocked: boolean, callerAgentId: string): void {
    const branchConfig = this.configService.get<BranchConfig>(BRANCH_CONFIG_SECTION);
    if (initiator === 'agent') {
      if (branchConfig?.enabled === false) {
        throw new Error2(ErrorCodes.REQUEST_INVALID, 'Session branching is disabled in configuration ([branch].enabled = false).');
      }
      if (this.capabilities !== undefined) {
        const admission = this.capabilities.admit('branch', {
          sessionId: this.session.sessionId,
          workspaceId: this.session.workspaceId,
          agentId: callerAgentId,
        });
        if (!admission.admitted) {
          throw new Error2(ErrorCodes.REQUEST_INVALID, `Branch capability is disabled for this session (${admission.reason}).`);
        }
      }
      return;
    }
    if (!toolsLocked && branchConfig?.enabled === false) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'Session branching is disabled in configuration ([branch].enabled = false).');
    }
  }

  private async ensureLiveAgent(agentId: string): Promise<IAgentScopeHandle> {
    const live = this.lifecycle.get(agentId);
    if (live !== undefined) return live;
    const sessionMeta = await this.metadata.read();
    const meta = sessionMeta.agents?.[agentId];
    if (agentId !== MAIN_AGENT_ID && meta === undefined) {
      throw new Error2(ErrorCodes.AGENT_NOT_FOUND, `Agent "${agentId}" does not exist`, {
        details: { agentId },
      });
    }
    if (agentId === MAIN_AGENT_ID && meta === undefined) {
      return this.lifecycle.create({
        agentId: MAIN_AGENT_ID,
        binding: { profile: DEFAULT_AGENT_PROFILE_NAME },
      });
    }
    const profile = await readPersistedAgentProfileSnapshot(
      this.profileHost,
      this.session.workspaceId,
      this.session.sessionId,
      agentId,
      meta,
      undefined,
      { inlineByteBudget: PERSISTED_AGENT_PROFILE_INLINE_BYTE_BUDGET, skipRequestAndMcp: true, sessionScope: this.session.scope() },
    );
    const createOptions = resolvePersistedAgentCreateOptions(agentId, meta, profile);
    return this.lifecycle.create(createOptions ?? {
      agentId,
      delegator: meta?.delegator,
      userLabel: meta?.userLabel,
      labels: meta?.labels,
    });
  }

  async createBranch(input: CreateSessionBranchInput = {}): Promise<CreateSessionBranchResult> {
    const parentAgentId = input.parentAgentId ?? MAIN_AGENT_ID;
    const name = normalizeNonBlank(input.name);
    const owner = { kind: 'agent' as const, agentId: parentAgentId };
    const parentClosed = new AbortController();
    const onParentClosed = (agentId: string): void => {
      if (agentId === parentAgentId) parentClosed.abort(new Error(`Parent agent "${parentAgentId}" closed`));
    };
    const listeners = [this.lifecycle.onDidDispose(onParentClosed), this.lifecycle.onWillRemove?.(onParentClosed)];
    try {
      const signals = [this.lifetime.signal, parentClosed.signal];
      if (input.signal !== undefined) signals.push(input.signal);
      const signal = AbortSignal.any(signals);
      if (name === undefined) return await this.createBranchWithin(input, parentAgentId, signal);
      if (name === MAIN_AGENT_ID || name === 'root' || !await this.names.reserve(name, owner)) {
        throw new Error2(ErrorCodes.AGENT_ALREADY_EXISTS, `Agent name "${name}" is reserved or already used in this session.`, { details: { name } });
      }
      try {
        const result = await this.createBranchWithin(input, parentAgentId, signal);
        this.names.commit(name, owner);
        return result;
      } catch (error) {
        this.names.release(name, owner);
        throw error;
      }
    } finally {
      for (const listener of listeners) listener?.dispose();
    }
  }

  private async createBranchWithin(
    input: CreateSessionBranchInput,
    parentAgentId: string,
    signal: AbortSignal,
  ): Promise<CreateSessionBranchResult> {
    const initiator = input.initiator ?? 'user';
    const toolsLocked = input.toolsLocked === true;
    const seedMode = input.seed ?? (toolsLocked ? 'verbatim' : 'fresh');

    signal.throwIfAborted();
    this.assertBranchAllowed(initiator, toolsLocked, parentAgentId);

    const parent = await this.ensureLiveAgent(parentAgentId);
    signal.throwIfAborted();
    const parentData = parent.accessor.get(IAgentProfileService).data();
    const parentHistory = parent.accessor.get(IAgentContextMemoryService).get();
    const parentState = parent.accessor.get(IAgentStateService);
    const parentToolContext = readPluginToolContextState(parentState);
    const parentTodoState = readTodoState(parentState.get(todoKey));
    const parentEpoch = parentState.get(contextWindowEpochKey);
    const tokenCounting = parent.accessor.get(IAgentTokenCountingService);

    const unboundDefaultModel =
      parentData.profileName === undefined &&
      parentData.execution === undefined &&
      parentData.endpoint === undefined
        ? normalizeNonBlank(input.model) ?? normalizeNonBlank(this.configService.get<string>('default_model'))
        : undefined;
    let branchModels: IModelService | undefined;
    let branchProviders: IProviderService | undefined;
    try { branchModels = parent.accessor.get(IModelService); } catch { branchModels = undefined; }
    try { branchProviders = parent.accessor.get(IProviderService); } catch { branchProviders = undefined; }
    const parentTrustTier = resolveAgentEffectiveTrustTier({
      modelAlias: parentData.modelAlias,
      scope: parent.accessor.get(IAgentScopeContext),
      models: branchModels,
      providers: branchProviders,
      lifecycle: this.lifecycle,
      metadata: this.metadata,
    });
    const branchChildUntrusted = isUntrustedTrustTier(resolveEffectiveTrustTier({
      modelAlias: input.model ?? unboundDefaultModel,
      models: branchModels,
      providers: branchProviders,
      parentTier: parentTrustTier,
    }));

    const builtSeed = await buildBranchSeedMessages({
      stripSensitivePromptSections: branchChildUntrusted,
      mode: seedMode,
      carry: input.carry,
      sourceHistory: parentHistory,
      sourceAgentId: parentAgentId,
      sessionId: this.session.sessionId,
      epoch: parentEpoch,
      notes: parentTodoState.notes,
      meta: parentTodoState.notesMeta,
      todos: parentTodoState.items,
      estimateText: (text) => tokenCounting.estimateText(text),
      summarize: seedMode === 'compact'
        ? async (settled, compactCount) => {
            const compactor = parent.accessor.get(IAgentFullCompactionService);
            if (typeof compactor.prepareSummary === 'function') {
              return compactor.prepareSummary({
                authorizedHistory: settled,
                compactCount,
                disposition: 'branch_seed',
                scope: {
                  sessionId: this.session.sessionId,
                  agentId: parentAgentId,
                  windowEpoch: parentEpoch,
                  allowSourceCacheEnvelope: true,
                },
              }, signal);
            }
            return compactor.prepareModelSwitchSummary(settled.slice(0, compactCount), signal);
          }
        : undefined,
    });

    const title = normalizeNonBlank(input.title) ?? (toolsLocked ? 'BTW' : deriveBranchTitle(input.task ?? input.prompt));
    const taskName = normalizeNonBlank(input.name);
    const labels: Record<string, string> = {
      [AUTONOMOUS_RECEIPT_POLICY_LABEL]: 'local',
      branch: 'true',
      profileName: parentData.profileName ?? DEFAULT_AGENT_PROFILE_NAME,
      branchSeed: seedMode,
      branchInitiator: initiator,
      toolsLocked: toolsLocked ? 'true' : 'false',
      ...(builtSeed.baseAnchor?.turnId === undefined ? {} : { branchBaseTurnId: String(builtSeed.baseAnchor.turnId) }),
      ...(builtSeed.baseAnchor?.messageId === undefined ? {} : { branchBaseMessageId: builtSeed.baseAnchor.messageId }),
      ...(taskName === undefined ? {} : { [COLLABORATION_TASK_NAME_LABEL]: taskName }),
    };

    const parentRoots = parent.accessor.get(IAgentRuntimeService).workspaceRoots?.();
    const workspaceRoots = normalizeNonBlank(input.cwd) === undefined
      ? parentRoots
      : {
          workDir: input.cwd!.trim(),
          additionalDirs: parentRoots?.additionalDirs,
        };

    const overrideBinding = input.executor !== undefined
      ? {
          execution: {
            executor: input.executor,
            profile: parentData.profileName,
            overrides: {
              model: input.model,
              thinking: input.thinking,
            },
          },
          model: input.model,
          thinking: input.thinking,
        }
      : {
          profile: unboundDefaultModel !== undefined ? DEFAULT_AGENT_PROFILE_NAME : undefined,
          model: input.model ?? unboundDefaultModel,
          thinking: input.thinking,
        };

    signal.throwIfAborted();
    const child = await this.lifecycle.fork(parentAgentId, {
      binding: overrideBinding,
      labels,
      userLabel: title,
      workspaceRoots,
      skipMessageSeed: true,
      deferCreateEvent: true,
    });

    const initialText = buildInitialBranchPrompt(input.task, input.prompt);
    let opening: { id: string; prompts: IAgentPromptService } | undefined;
    try {
      signal.throwIfAborted();
      const childDispatcher = child.accessor.get(IEventDispatcher);
      const childContext = child.accessor.get(IAgentContextMemoryService);
      if (builtSeed.messages.length > 0) {
        childContext.append(...builtSeed.messages);
      }
      await childDispatcher.dispatch(new BranchBase({
        version: 1,
        parentAgentId,
        seed: seedMode,
        inheritedCount: builtSeed.inheritedCount,
        baseAnchor: builtSeed.baseAnchor,
      }));
      const toolContextSeed = resolveBranchPluginToolContextSeed({
        mode: seedMode,
        parentState: parentToolContext,
        parentHistory,
        baseAnchor: builtSeed.baseAnchor,
      });
      await childDispatcher.dispatch(new PluginToolContextSeeded({
        version: PLUGIN_TOOL_CONTEXT_VERSION,
        seed: seedMode,
        lineageComplete: toolContextSeed.lineageComplete,
        touchedOwners: toolContextSeed.touchedOwners,
      }));

      if (parentTodoState.items.length > 0) {
        await childDispatcher.dispatch(new ToolsUpdateStore({
          key: 'todo',
          value: parentTodoState.items,
        }));
      }
      if (parentTodoState.notes !== undefined || parentTodoState.notesMeta !== undefined) {
        await childDispatcher.dispatch(new ToolsUpdateStore({
          key: 'todo_notes',
          value: { notes: parentTodoState.notes, notesMeta: parentTodoState.notesMeta },
        }));
      }

      if (toolsLocked) {
        await childDispatcher.dispatch(new AgentToolLockChanged({ locked: true }));
        child.accessor.get(IAgentSystemReminderService)?.appendSystemReminder(
          SIDE_QUESTION_SYSTEM_REMINDER,
          { kind: 'injection', variant: 'btw' },
        );
      }

      await this.metadata.updateAgent(child.id, (current) => ({
        ...current,
        displayName: title ?? current.displayName,
        userLabel: title ?? current.userLabel,
        labels: {
          ...current.labels,
          ...labels,
        },
      }));

      signal.throwIfAborted();
      this.lifecycle.commitCreate(child.id);
      if (initialText !== undefined) {
        opening = { id: newMessageId(), prompts: child.accessor.get(IAgentPromptService) };
        await opening.prompts.enqueue({
          message: {
            id: opening.id,
            role: 'user',
            content: [{ type: 'text', text: initialText }],
            toolCalls: [],
            origin: { kind: 'user' },
          },
          waitForLaunch: false,
        });
      }
    } catch (error) {
      if (opening !== undefined && (this.lifecycle.get(child.id) !== child || opening.prompts.lookup(opening.id) !== undefined ||
          opening.prompts.hasQueuedWork() || child.accessor.get(IAgentStateService).get(turnKey).nextTurnId > 0)) throw error;
      await this.lifecycle.discard(child.id).catch((rollbackError) => {
        this.get(ILogService).warn('failed to discard rejected branch', { agentId: child.id, error: rollbackError });
      });
      throw error;
    }

    return {
      branchId: child.id,
      parentAgentId,
      seed: seedMode,
      title,
      toolsLocked,
      started: opening !== undefined,
    };
  }

  private runSerializedFold<T>(branchId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.foldTails.get(branchId) ?? Promise.resolve();
    const current = previous.then(work, work);
    const tail = current.then(
      () => undefined,
      () => undefined,
    );
    this.foldTails.set(branchId, tail);
    void tail.finally(() => {
      if (this.foldTails.get(branchId) === tail) {
        this.foldTails.delete(branchId);
      }
    });
    return current;
  }

  async foldBranch(input: FoldSessionBranchInput): Promise<FoldSessionBranchResult> {
    const branchId = input.branchId.trim();
    if (branchId.length === 0 || branchId === MAIN_AGENT_ID) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'branchId must identify a non-main branch agent.');
    }
    this.foldingBranches.set(branchId, (this.foldingBranches.get(branchId) ?? 0) + 1);
    try {
      return await this.foldSerialized(branchId, input);
    } finally {
      const remaining = (this.foldingBranches.get(branchId) ?? 1) - 1;
      if (remaining === 0) this.foldingBranches.delete(branchId);
      else this.foldingBranches.set(branchId, remaining);
      this.foldSettled.fire(branchId);
    }
  }

  private requireBranch(branchId: string, agent: AgentMeta | undefined): AgentMeta {
    if (agent?.labels?.['branch'] !== 'true' || branchId === MAIN_AGENT_ID) {
      throw new Error2(ErrorCodes.AGENT_NOT_FOUND, `Branch "${branchId}" does not exist`, { details: { agentId: branchId } });
    }
    return agent;
  }

  private foldSerialized(branchId: string, input: FoldSessionBranchInput): Promise<FoldSessionBranchResult> {
    return this.runSerializedFold(branchId, async () => {
      const sessionMeta = await this.metadata.read();
      const branchMeta = this.requireBranch(branchId, sessionMeta.agents?.[branchId]);
      const cleanOperationId = normalizeNonBlank(input.operationId)?.replaceAll(/[^A-Za-z0-9._:-]/g, '_');
      const opKey = cleanOperationId !== undefined ? `${branchId}:${cleanOperationId}` : undefined;
      const existingOp = opKey !== undefined ? this.foldOperations.get(opKey) : undefined;
      if (existingOp?.completed !== undefined) return existingOp.completed;
      const branchHandle = await this.ensureLiveAgent(branchId);
      await branchHandle.accessor.get(IAgentBranchGuardService)?.revived();
      const branchStates = branchHandle.accessor.get(IAgentStateService);
      const turnState = branchStates.get(turnKey);
      const throughTurnId = Math.max(0, (turnState?.nextTurnId ?? 0) - 1);
      const hasTurns = (turnState?.nextTurnId ?? 0) > 0;

      const authoredBody = normalizeNonBlank(input.context) ?? normalizeNonBlank(input.summary);
      if (authoredBody === undefined) {
        if (input.fromTool === true) {
          throw new Error2(ErrorCodes.REQUEST_INVALID, 'Merge requires a non-empty summary or context.');
        }
        const promptId = opKey === undefined ? undefined : `fold_prompt_${branchId}_${cleanOperationId}`;
        await branchHandle.accessor.get(IAgentPromptService).enqueue({
          id: promptId,
          message: {
            id: promptId ?? newMessageId(),
            role: 'user',
            content: [{ type: 'text', text: FOLD_PROMPT_MESSAGE }],
            toolCalls: [],
            origin: { kind: 'user' },
          },
          waitForLaunch: false,
        });
        const result: FoldSessionBranchResult = {
          branchId,
          status: 'prompted',
          done: false,
          sealed: false,
          handedBackCount: 0,
          throughTurnId,
        };
        if (opKey !== undefined && promptId !== undefined) {
          this.rememberFoldOperation(opKey, { foldId: promptId, capturedWorkSeq: 0, parentEnqueued: false, completed: result });
        }
        return result;
      }

      const done = input.done !== false;

      const initialCoverage = readBranchCoverage(branchStates);
      const foldId = existingOp?.foldId
        ?? (cleanOperationId !== undefined ? `fold_${branchId}_${cleanOperationId}` : `fold_${ulid()}`);
      if (initialCoverage?.completedFoldIds?.includes(foldId)) {
        const alreadyCompleted: FoldSessionBranchResult = {
          branchId,
          foldId,
          status: 'merged',
          done,
          sealed: this.isSealed(branchId),
          handedBackCount: 0,
          throughTurnId: initialCoverage.throughTurnId ?? throughTurnId,
        };
        return alreadyCompleted;
      }

      const capturedWorkSeq = existingOp?.capturedWorkSeq ?? (initialCoverage?.workSeq ?? 0);
      const opRecord: FoldOperationRecord | undefined = opKey !== undefined
        ? (existingOp ?? this.rememberFoldOperation(opKey, { foldId, capturedWorkSeq, parentEnqueued: false }))
        : undefined;

      const branchTitle = branchMeta.userLabel ?? branchMeta.displayName;
      const asks = input.asks?.map((item) => item.trim()).filter((item) => item.length > 0);
      const targetAgentId = branchMeta.parentAgentId ?? MAIN_AGENT_ID;
      const targetHandle = await this.ensureLiveAgent(targetAgentId);

      const foldText = formatBranchFoldText({
        branchId,
        branchTitle,
        body: authoredBody,
        asks,
        throughTurnId,
        hasTurns,
        done,
      });

      const origin: BranchFoldOrigin = {
        kind: 'branch_fold',
        foldId,
        branchId,
        branchTitle,
        asks: asks !== undefined && asks.length > 0 ? asks : undefined,
        throughTurnId,
        done,
      };

      const foldMessage: ContextMessage = {
        id: newMessageId(),
        role: 'user',
        content: [{ type: 'text', text: foldText }],
        toolCalls: [],
        origin,
      };

      if (opRecord?.parentEnqueued !== true) {
        await targetHandle.accessor.get(IAgentPromptService).enqueue({ id: foldId, message: foldMessage, waitForLaunch: false });
        if (opRecord !== undefined) opRecord.parentEnqueued = true;
      }

      if (hasTurns) {
        await branchHandle.accessor.get(IEventDispatcher).dispatchDurably(
          new BranchTurnMerged({ turnId: throughTurnId, foldId, done, workSeq: capturedWorkSeq }),
        );
      }

      let sealed = false;
      if (done) {
        const postCoverage = readBranchCoverage(branchStates);
        const covered = postCoverage === undefined || isBranchWorkCovered(postCoverage);
        const pendingInput = await this.hasPendingBranchInput(branchId, branchHandle);
        if (covered && !pendingInput) {
          await this.metadata.updateAgent(branchId, (current) => ({
            ...current,
            completedAt: current?.completedAt ?? Date.now(),
            labels: {
              ...current.labels,
              branchSealed: 'true',
            },
          }));
          await branchHandle.accessor.get(IEventDispatcher).dispatch(new AgentBranchSealed({
            sealed: true,
            foldId,
            workSeq: capturedWorkSeq,
          }));
          sealed = true;
        }
      }

      const result: FoldSessionBranchResult = {
        branchId,
        foldId,
        status: 'merged',
        done,
        sealed,
        handedBackCount: 0,
        throughTurnId,
      };
      if (opRecord !== undefined) opRecord.completed = result;
      return result;
    });
  }

  private rememberFoldOperation(key: string, record: FoldOperationRecord): FoldOperationRecord {
    if (this.foldOperations.size >= 128) {
      const oldest = this.foldOperations.keys().next().value;
      if (oldest !== undefined) this.foldOperations.delete(oldest);
    }
    this.foldOperations.set(key, record);
    return record;
  }

  private async hasPendingBranchInput(branchId: string, branchHandle: IAgentScopeHandle): Promise<boolean> {
    if (hasPendingBranchPrompts(branchHandle)) return true;
    const mailbox = this.mailboxRef?.current;
    if (mailbox === undefined) return false;
    const pending = await mailbox.listPendingAgents(this.session.sessionId);
    return pending.includes(branchId);
  }

  async discardBranch(input: DiscardSessionBranchInput): Promise<DiscardSessionBranchResult> {
    const branchId = input.branchId.trim();
    if (branchId.length === 0 || branchId === MAIN_AGENT_ID) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'Cannot discard main agent.');
    }
    const { agents = {} } = await this.metadata.read();
    if (!Object.hasOwn(agents, branchId)) return { branchId, discarded: false };
    this.requireBranch(branchId, agents[branchId]);
    const children = Object.keys(agents).filter(id => subagentParentAgentId(agents[id]) === branchId);
    if (children.length > 0) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, `Cannot discard branch "${branchId}": child agents still depend on it: ${children.join(', ')}.`, {
        details: { branchId, children },
      });
    }
    await this.lifecycle.remove(branchId, 'cancel');
    await this.metadata.unregisterAgent?.(branchId);
    return { branchId, discarded: true };
  }

  async setToolsLocked(input: SetSessionBranchToolsLockInput): Promise<SetSessionBranchToolsLockResult> {
    const branchId = input.branchId.trim();
    if (branchId.length === 0 || branchId === MAIN_AGENT_ID) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'branchId must identify a branch agent.');
    }
    this.requireBranch(branchId, (await this.metadata.read()).agents?.[branchId]);
    const handle = await this.ensureLiveAgent(branchId);
    await this.metadata.updateAgent(branchId, (current: AgentMeta) => ({
      ...current,
      labels: {
        ...current.labels,
        toolsLocked: input.locked ? 'true' : 'false',
      },
    }));
    await handle.accessor.get(IEventDispatcher).dispatch(new AgentToolLockChanged({ locked: input.locked }));
    return { branchId, toolsLocked: input.locked };
  }
}

export class SessionBtwService extends Service implements ISessionBtwService {
  declare readonly _serviceBrand: undefined;

  constructor(
    @IAgentLifecycleService private readonly lifecycle: IAgentLifecycleService,
    @ISessionBranchService private readonly branches?: ISessionBranchService,
  ) {
    super();
  }

  async start(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (this.branches !== undefined) {
      const created = await this.branches.createBranch({
        parentAgentId: MAIN_AGENT_ID,
        initiator: 'user',
        seed: 'verbatim',
        title: 'BTW',
        toolsLocked: true,
        signal,
      });
      return created.branchId;
    }

    const child = await this.lifecycle.fork(MAIN_AGENT_ID);
    signal?.throwIfAborted();
    const meta = child.accessor.get(ISessionMetadata);
    await meta?.updateAgent(child.id, (current) => ({
      ...current,
      labels: {
        ...current.labels,
        [AUTONOMOUS_RECEIPT_POLICY_LABEL]: 'local',
        branch: 'true',
        profileName: child.accessor.get(IAgentProfileService).data().profileName ?? DEFAULT_AGENT_PROFILE_NAME,
        branchSeed: 'verbatim',
        branchInitiator: 'user',
        toolsLocked: 'true',
      },
    }));
    child.accessor.get(IAgentSystemReminderService)?.appendSystemReminder(
      SIDE_QUESTION_SYSTEM_REMINDER,
      { kind: 'injection', variant: 'btw' },
    );
    const executor = child.accessor.get(IAgentToolExecutorService);
    const approval = child.accessor.get(IAgentToolApprovalService);
    if (executor !== undefined) {
      this._register(
        executor.onBeforeExecuteTool((event) => {
          if (event.toolCall.name === 'Merge') return;
          const reason = approval?.formatDenyMessage(TOOL_CALL_DISABLED_MESSAGE) ?? TOOL_CALL_DISABLED_MESSAGE;
          event.veto(denyToolExecution(reason));
        }),
      );
    }
    return child.id;
  }
}

function readBranchCoverage(states: IAgentStateService | undefined): ReturnType<typeof branchCoverageKey.initial> extends infer T
  ? { readonly [K in keyof T]: T[K] extends Array<infer U> | undefined ? ReadonlyArray<U> | undefined : T[K] } | undefined
  : never {
  if (states === undefined) return undefined;
  if (typeof states.has === 'function' && !states.has(branchCoverageKey)) return undefined;
  return states.get(branchCoverageKey);
}

function hasPendingBranchPrompts(branchHandle: IAgentScopeHandle): boolean {
  try {
    const prompts = branchHandle.accessor.get(IAgentPromptService)?.list();
    return (prompts?.pending.length ?? 0) > 0 || prompts?.launching !== undefined;
  } catch {
    return false;
  }
}

function normalizeNonBlank(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function deriveBranchTitle(text: string | undefined): string | undefined {
  const cleaned = normalizeNonBlank(text)?.replaceAll(/\s+/g, ' ');
  if (cleaned === undefined) return undefined;
  return cleaned.length <= 48 ? cleaned : `${cleaned.slice(0, 47).trimEnd()}…`;
}

function buildInitialBranchPrompt(task: string | undefined, prompt: string | undefined): string | undefined {
  const cleanTask = normalizeNonBlank(task);
  const cleanPrompt = normalizeNonBlank(prompt);
  if (cleanTask !== undefined && cleanPrompt !== undefined && cleanTask !== cleanPrompt) {
    return `${cleanTask}\n\n${cleanPrompt}`;
  }
  return cleanPrompt ?? cleanTask;
}

export function formatBranchFoldText(input: {
  readonly branchId: string;
  readonly branchTitle?: string;
  readonly body: string;
  readonly asks?: readonly string[];
  readonly throughTurnId: number;
  readonly hasTurns: boolean;
  readonly done: boolean;
}): string {
  const titleSuffix = input.branchTitle !== undefined && input.branchTitle !== input.branchId
    ? ` (${input.branchTitle})`
    : '';
  const header = input.done
    ? `Merged branch ${input.branchId}${titleSuffix}:`
    : `Interim update from branch ${input.branchId}${titleSuffix}:`;
  const asksBlock = input.asks !== undefined && input.asks.length > 0
    ? `\n\nOpen asks:\n${input.asks.map((ask) => `- ${ask}`).join('\n')}`
    : '';
  const pointer = input.hasTurns
    ? `Branch history: HistoryList({ agent_id: ${JSON.stringify(input.branchId)} }) · HistoryRead({ agent_id: ${JSON.stringify(input.branchId)}, turn: ${input.throughTurnId} })`
    : `Branch history: HistoryList({ agent_id: ${JSON.stringify(input.branchId)} })`;
  return `${header}\n\n${input.body.trim()}${asksBlock}\n\n${pointer}`;
}
