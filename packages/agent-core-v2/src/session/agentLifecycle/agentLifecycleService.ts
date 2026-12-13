import { randomUUID } from 'node:crypto';

import { IInstantiationService } from '#/_base/di/instantiation';
import { Disposable, type IDisposable } from '#/_base/di/lifecycle';
import { isPromiseLike } from '#/_base/lifecycle/disposer';
import { AsyncEmitter, Emitter } from '#/_base/event';
import { ILogService } from '#/_base/log/log';
import { timeRestorePhase } from './restoreTiming';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { Error2, ErrorCodes, isError2 } from '#/errors';
import { join } from 'pathe';
import { LifecycleScope } from '#/app/scopes';
import {
  createScopedChildHandle,
  type IAgentScopeHandle,
  ScopeActivation,
  registerScopedService,
} from '#/_base/di/scope';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IConfigService } from '#/app/config/config';
import { MEMORY_SECTION, memoryEnabled, type MemoryConfig } from '#/app/memory/configSection';
import { IEventBus } from '#/app/event/eventBus';
import { DEFAULT_PERMISSION_MODE_SECTION } from '#/agent/permissionMode/configSection';
import { permissionModeConfiguredKey } from '#/agent/permissionMode/permissionModeOps';
import type { PermissionMode } from '#/agent/permissionPolicy/types';
import { IAgentTaskService } from '#/agent/task/task';
import { IAgentUsageService } from '#/agent/usage/usage';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import { ISessionMetadata, type AgentMeta } from '#/session/sessionMetadata/sessionMetadata';
import { IAgentScopeContext, makeAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentExecutionService } from '#/agent/execution/execution';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { TurnEnded } from '#/agent/loop/turnOps';
import { IAgentProfileService, type ProfileData } from '#/agent/profile/profile';
import { dynamicPromptKey, ProfileDynamicSnapshot } from '#/agent/profile/dynamicPrompt';
import { WarningIssued } from '#/agent/profile/profileOps';
import { IAgentExecutorRegistry } from '#/app/agentExecutor/agentExecutor';
import { DEFAULT_AGENT_PROFILE_NAME } from '#/app/agentProfileCatalog/agentProfileCatalog';
import { abortError } from '#/_base/utils/abort';
import { constrainPermissionMode, IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { trimToSettledContextMessages } from '#/agent/contextMemory/settledTrim';
import { stripSensitivePromptSectionMessages } from '#/agent/extensionPorts/promptSectionInjection';
import { resolveAgentEffectiveTrustTier } from '#/agent/profile/trustTier';
import { IModelService } from '#/kosong/model/model';
import { IProviderService } from '#/kosong/provider/provider';
import { isUntrustedTrustTier } from '#/kosong/provider/trustTier';
import { IAgentRuntimeBindingSeed, IAgentRuntimeBindingService } from '#/agent/runtimeBinding/runtimeBinding';
import { IAgentRuntimeService, IAgentWorkspaceRootsSeed } from '#/agent/runtimeBinding/agentRuntime';
import '#/agent/runtimeBinding/runtimeBindingService';
import { IAgentFullCompactionService } from '#/agent/fullCompaction/fullCompaction';
import { IAgentToolActivationService } from '#/agent/toolActivation/toolActivation';
import { IAgentMediaToolsRegistrar } from '#/agent/media/mediaTools';
import { IAgentPluginToolService } from '#/agent/userTool/pluginToolService';
import { IAgentRemoteToolService } from '#/agent/remoteTools/agentRemoteToolService';
import { ISessionInteractionService } from '#/session/interaction/interaction';
import { interactionKey } from '#/session/interaction/interactionOps';
import { IWireService } from '#/wire/wire';
import { AGENT_WIRE_RECORD_KEY } from '#/wire/record';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { IAgentStateService } from '#/agent/state/agentState';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { ITelemetryService, privateSessionTelemetry } from '#/app/telemetry/telemetry';
import {
  type AgentCallerOutcome,
  type AgentCleanupOutcome,
  type AgentCleanupReceipt,
  type AgentFailureDomain,
  type AgentListFilter,
  type AgentRemovalMode,
  type AgentRestoreBinding,
  type AgentWillSealTranscriptEvent,
  type CreateAgentOptions,
  type ForkAgentOptions,
  IAgentLifecycleService,
  MAIN_AGENT_ID,
} from './agentLifecycle';
import {
  delegatorRef,
  labelsFromAgentMeta,
  subagentWorkspaceRoots,
  withSubagentProfile,
  workspaceRootsLabels,
} from './subagentMetadata';
import { resolveDelegationPosition } from '#/agent/profile/delegationContext';

const DEFAULT_AGENT_EXIT_DRAIN_TIMEOUT_MS = 2_500;
const AGENT_REMOTE_TOOLS_CREATE_WAIT_MS = 250;
const EXIT_REPLAY_CHECKPOINT_TIMEOUT_MS = 500;
let agentExitDrainTimeoutMs = DEFAULT_AGENT_EXIT_DRAIN_TIMEOUT_MS;

async function waitBriefly(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  void promise.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Overrides the agent exit-drain timeout in tests and returns the previous value. */
export function setAgentExitDrainTimeoutForTesting(timeoutMs: number): number {
  const previous = agentExitDrainTimeoutMs;
  agentExitDrainTimeoutMs = timeoutMs;
  return previous;
}

function runWithinDeadline<T>(
  operation: () => T | Promise<T>,
  deadlineAt: number,
  onTimeout: () => Error,
): Promise<T> {
  const remainingMs = Math.max(0, deadlineAt - Date.now());
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(onTimeout());
    }, remainingMs);
    timer.unref?.();
    Promise.resolve()
      .then(operation)
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        },
      );
  });
}

interface AgentCreation {
  generation: number;
  pending: Promise<IAgentScopeHandle>;
}

interface AgentSlot {
  generation: number;
  handle: IAgentScopeHandle | undefined;
  creating: AgentCreation | undefined;
  removing: Promise<void> | undefined;
  deferredCreateEvent: boolean;
}

export class AgentLifecycleService extends Disposable implements IAgentLifecycleService {
  declare readonly _serviceBrand: undefined;
  private nextAgentId = 0;
  private readonly slots = new Map<string, AgentSlot>();
  private readonly onWillCreateEmitter = this._register(new Emitter<IAgentScopeHandle>());
  private readonly onDidCreateEmitter = this._register(new Emitter<IAgentScopeHandle>());
  private readonly onDidDisposeEmitter = this._register(new Emitter<string>());
  private readonly onWillRemoveEmitter = this._register(new Emitter<string>());
  readonly onWillRemove = this.onWillRemoveEmitter.event;
  private readonly onDidCleanupEmitter = this._register(new Emitter<AgentCleanupReceipt>());
  private readonly onWillSealTranscriptEmitter = this._register(new AsyncEmitter<AgentWillSealTranscriptEvent>());
  private readonly interactionBusDisposables = new Map<string, IDisposable>();
  private readonly usageDisposables = new Map<string, IDisposable>();
  private turnBurstStart = 0;
  private turnResetScheduled = false;
  private inFlightLifecycleOps = 0;

  private async yieldIfTurnBudgetExceeded(): Promise<void> {
    if (this.inFlightLifecycleOps <= 1) return;
    while (this.turnBurstStart !== 0 && performance.now() - this.turnBurstStart >= 4) {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
    }
    if (this.turnBurstStart === 0) {
      this.turnBurstStart = performance.now();
      if (!this.turnResetScheduled) {
        this.turnResetScheduled = true;
        setImmediate(() => {
          this.turnBurstStart = 0;
          this.turnResetScheduled = false;
        });
      }
    }
  }

  get onWillCreate() {
    return this.onWillCreateEmitter.event;
  }
  get onDidCreate() {
    return this.onDidCreateEmitter.event;
  }
  get onDidDispose() {
    return this.onDidDisposeEmitter.event;
  }
  get onDidCleanup() {
    return this.onDidCleanupEmitter.event;
  }
  get onWillSealTranscript() {
    return this.onWillSealTranscriptEmitter.event;
  }

  constructor(
    @IInstantiationService private readonly instantiation: IInstantiationService,
    @ISessionContext private readonly ctx: ISessionContext,
    @ISessionWorkspaceContext private readonly sessionWorkspace: ISessionWorkspaceContext,
    @ISessionMetadata private readonly sessionMetadata: ISessionMetadata,
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @IConfigService private readonly config: IConfigService,
    @ISessionInteractionService private readonly interaction: ISessionInteractionService,
    @ITelemetryService private readonly telemetry: ITelemetryService,
    @IFileSystemStorageService private readonly storage: IFileSystemStorageService,
    @ILogService private readonly log: ILogService,
  ) {
    super();
    this._register(
      this.onDidDispose((agentId) => {
        for (const interaction of this.interaction.listPending(undefined, { agentId })) {
          this.interaction.respond(interaction.id, { cancelled: true, reason: 'agent_closed' });
        }
        for (const disposables of [this.interactionBusDisposables, this.usageDisposables]) {
          const result = disposables.get(agentId)?.dispose();
          if (isPromiseLike(result)) result.catch(onUnexpectedError);
          disposables.delete(agentId);
        }
      }),
    );
    this._register({
      dispose: () => {
        for (const disposables of [this.interactionBusDisposables, this.usageDisposables]) {
          for (const d of disposables.values()) {
            const result = d.dispose();
            if (isPromiseLike(result)) result.catch(onUnexpectedError);
          }
          disposables.clear();
        }
      },
    });
  }

  private slotOf(agentId: string): AgentSlot {
    const existing = this.slots.get(agentId);
    if (existing !== undefined) return existing;
    const slot: AgentSlot = {
      generation: 0,
      handle: undefined,
      creating: undefined,
      removing: undefined,
      deferredCreateEvent: false,
    };
    this.slots.set(agentId, slot);
    return slot;
  }

  private releaseSlot(agentId: string, slot: AgentSlot): void {
    if (
      slot.handle !== undefined ||
      slot.creating !== undefined ||
      slot.removing !== undefined
    ) {
      return;
    }
    if (this.slots.get(agentId) === slot) this.slots.delete(agentId);
  }

  private liveHandles(): IAgentScopeHandle[] {
    const handles: IAgentScopeHandle[] = [];
    for (const slot of this.slots.values()) {
      if (slot.handle !== undefined) handles.push(slot.handle);
    }
    return handles;
  }

  private isOccupied(agentId: string): boolean {
    const slot = this.slots.get(agentId);
    return (
      slot !== undefined &&
      (slot.handle !== undefined || slot.creating !== undefined || slot.removing !== undefined)
    );
  }

  private pendingCreate(agentId: string): AgentCreation | undefined {
    const slot = this.slots.get(agentId);
    if (slot === undefined || slot.removing !== undefined) return undefined;
    const creating = slot.creating;
    if (creating === undefined || creating.generation !== slot.generation) return undefined;
    return creating;
  }

  private assertCreateStillCurrent(agentId: string, slot: AgentSlot, generation: number): void {
    if (this.slots.get(agentId) === slot && slot.generation === generation) return;
    throw new Error2(
      ErrorCodes.AGENT_REMOVED,
      `Agent "${agentId}" was removed before its creation completed`,
      { details: { agentId } },
    );
  }

  private subscribeInteractionBus(handle: IAgentScopeHandle): void {
    if (this.interactionBusDisposables.has(handle.id)) return;
    const d = handle.accessor
      .get(IEventBus)
      .subscribe(TurnEnded, (e) => this.interaction.cancelPendingForTurn(e.turnId, handle.id));
    this.interactionBusDisposables.set(handle.id, d);
  }

  private subscribeUsage(handle: IAgentScopeHandle): void {
    if (this.usageDisposables.has(handle.id)) return;
    const d = handle.accessor
      .get(IAgentUsageService)
      .onDidRecord(({ model, usage, usageKnown }) => {
        if ((this.sessionMetadata.isPrivate?.() ?? this.sessionMetadata.snapshot().private === true) !== true) this.sessionMetadata.recordUsage(model, usage, usageKnown);
      });
    this.usageDisposables.set(handle.id, d);
  }

  async create(opts: CreateAgentOptions = {}): Promise<IAgentScopeHandle> {
    return this.createInternal(opts);
  }

  private async createInternal(input: CreateAgentOptions): Promise<IAgentScopeHandle> {
    let opts = input;
    if (opts.agentId !== undefined) {
      const meta = (await this.sessionMetadata.read()).agents?.[opts.agentId];
      if (meta === undefined && (opts.restoreBinding !== undefined || opts.requireExisting)) {
        throw new Error2(ErrorCodes.AGENT_NOT_FOUND, `Agent instance "${opts.agentId}" does not exist`, {
          details: { agentId: opts.agentId },
        });
      }
      if (meta !== undefined) {
        if (opts.restoreBinding !== undefined) this.validateRestoreBindingInput(opts.agentId, opts.restoreBinding);
        opts = {
          ...opts,
          forkedFrom: opts.forkedFrom ?? meta.forkedFrom,
          labels: opts.labels ?? labelsFromAgentMeta(meta),
          delegator: opts.delegator ?? delegatorRef(meta),
          userLabel: opts.userLabel ?? meta.userLabel,
          workspaceRoots: subagentWorkspaceRoots(meta, opts.agentId) ?? opts.workspaceRoots,
        };
      }
    }
    const agentId = opts.agentId ?? (await this.nextAvailableAgentId());
    for (;;) {
      const slot = this.slots.get(agentId);
      if (slot === undefined) return this.startCreate(agentId, opts);
      if (slot.removing !== undefined) {
        try {
          await slot.removing;
        } catch (error) {
          if (slot.removing !== undefined) throw error;
        }
        continue;
      }
      const creating = this.pendingCreate(agentId);
      if (creating !== undefined) {
        const handle = await creating.pending;
        if (opts.restoreBinding !== undefined) {
          await this.validateRestoredBinding(handle, opts.restoreBinding);
        }
        return handle;
      }
      if (slot.creating !== undefined) {
        await slot.creating.pending.then(() => undefined, () => undefined);
        continue;
      }
      if (slot.handle !== undefined) return this.reuseExisting(agentId, slot.handle, opts);
      return this.startCreate(agentId, opts);
    }
  }

  private async reuseExisting(
    agentId: string,
    handle: IAgentScopeHandle,
    opts: CreateAgentOptions,
  ): Promise<IAgentScopeHandle> {
    const profile = handle.accessor.get(IAgentProfileService);
    const persisted = profile.data();
    const validation =
      opts.binding === undefined
        ? undefined
        : profile.validateBinding({
            modelAlias: opts.binding.model,
            thinkingEffort: typeof opts.binding.thinking === 'string' ? opts.binding.thinking : undefined,
          });
    if (validation !== undefined && !validation.ok) {
      throw new Error2(ErrorCodes.CONFIG_INVALID, validation.diagnostic);
    }
    if (opts.binding !== undefined && opts.binding.route !== persisted.routeId) {
      throw new Error2(
        ErrorCodes.ROUTE_SWITCH_FORBIDDEN,
        `Agent "${agentId}" is bound to route "${persisted.routeId ?? 'base'}" and cannot switch to "${opts.binding.route}"`,
      );
    }
    if (opts.restoreBinding !== undefined) {
      await this.validateRestoredBinding(handle, opts.restoreBinding);
    }
    return handle;
  }

  private startCreate(agentId: string, opts: CreateAgentOptions): Promise<IAgentScopeHandle> {
    const slot = this.slotOf(agentId);
    const generation = slot.generation + 1;
    slot.generation = generation;
    const pending = this.doCreate(agentId, opts, slot, generation);
    slot.creating = { generation, pending };
    const settled = (): void => {
      if (slot.creating?.pending === pending) slot.creating = undefined;
      this.releaseSlot(agentId, slot);
    };
    void pending.then(settled, settled);
    return pending;
  }

  private async nextAvailableAgentId(): Promise<string> {
    let maxSuffix = -1;
    const consider = (id: string): void => {
      const match = /^agent-(\d+)$/.exec(id);
      if (match !== null) maxSuffix = Math.max(maxSuffix, Number(match[1]));
    };
    for (const [agentId, slot] of this.slots) {
      if (slot.handle !== undefined || slot.creating !== undefined) consider(agentId);
    }
    const persisted = (await this.sessionMetadata.read()).agents ?? {};
    for (const id of Object.keys(persisted)) consider(id);
    for (;;) {
      const candidate = Math.max(maxSuffix + 1, this.nextAgentId);
      this.nextAgentId = candidate + 1;
      const agentId = `agent-${String(candidate)}`;
      const wireSize = await this.storage.size(this.ctx.scope(`agents/${agentId}`), AGENT_WIRE_RECORD_KEY);
      if (wireSize === undefined) return agentId;
    }
  }

  private async doCreate(
    agentId: string,
    opts: CreateAgentOptions,
    slot: AgentSlot,
    generation: number,
  ): Promise<IAgentScopeHandle> {
    const creationTime = Date.now();
    let createdAt: number | undefined;
    let priorAgentMeta: AgentMeta | undefined;
    let appliedAgentMeta: AgentMeta | undefined;
    let bootstrapBinding: AgentMeta | undefined;
    const appliedLabels: Record<string, string> = {};
    const agentScope = this.ctx.scope(`agents/${agentId}`);
    const agentHomedir = join(this.bootstrap.homeDir, agentScope);
    const parentAgentId =
      agentId === 'main'
        ? undefined
        : opts.delegator?.kind === 'external'
          ? this.get('main')?.accessor.get(IAgentProfileService).data().allowKikiSubagents === true ? 'main' : undefined
          : opts.delegator?.kind === 'agent'
            ? opts.delegator.agentId
            : 'main';
    const workspaceRoots = opts.workspaceRoots ?? {
      workDir: this.sessionWorkspace.workDir,
      additionalDirs: this.sessionWorkspace.additionalDirs,
    };
    const isBranch = opts.labels?.['branch'] === 'true' ? true : undefined;
    this.inFlightLifecycleOps += 1;
    let createdHandle: IAgentScopeHandle | undefined;
    let wire: IWireService | undefined;
    try {
      if (this.inFlightLifecycleOps > 1) await this.yieldIfTurnBudgetExceeded();
      this.assertCreateStillCurrent(agentId, slot, generation);
      const handle = createScopedChildHandle(
        this.instantiation,
        LifecycleScope.Agent,
        agentId,
        {
          seeds: [
            [IAgentScopeContext, makeAgentScopeContext({ agentId, agentScope, parentAgentId, isBranch })],
            [ITelemetryService, privateSessionTelemetry(this.telemetry.withContext({ agent_id: agentId }), () => this.sessionMetadata.isPrivate?.() ?? this.sessionMetadata.snapshot().private === true)],
            [IAgentRuntimeBindingSeed, {
              _serviceBrand: undefined,
              binding: { workspaceId: this.ctx.workspaceId, runtimeId: opts.runtimeId ?? 'local' },
            }],
            ...(opts.workspaceRoots === undefined ? [] : [
              [IAgentWorkspaceRootsSeed, { _serviceBrand: undefined, roots: workspaceRoots }] as const,
            ]),
          ],
        },
      ) as IAgentScopeHandle;
      createdHandle = handle;
      priorAgentMeta = (await this.sessionMetadata.read()).agents?.[agentId];
      if (priorAgentMeta === undefined && opts.requireExisting) {
        throw new Error2(ErrorCodes.AGENT_NOT_FOUND, `Agent instance "${agentId}" does not exist`, { details: { agentId } });
      }
      let verifyNewWire: (() => boolean) | undefined;
      if (priorAgentMeta === undefined && opts.restoreBinding === undefined &&
        (opts.copiedIdentity === true || await this.storage.size(agentScope, AGENT_WIRE_RECORD_KEY) === undefined)) {
        createdAt = creationTime;
        if (agentId === 'main' && opts.copiedIdentity !== true) {
          verifyNewWire = this.ctx.ownsFreshSessionLock;
        }
      }
      wire = handle.accessor.get(IWireService);
      await wire.seal(verifyNewWire);
      await wire.beginTranscriptEpoch?.();
      handle.accessor.get(IAgentStateService).contributeState(interactionKey);
      this.subscribeInteractionBus(handle);
      this.subscribeUsage(handle);
      this.onWillCreateEmitter.fire(handle);
      const phase = <T>(name: string, action: () => Promise<T>) => timeRestorePhase(this.log, { sessionId: this.ctx.sessionId, agentId }, name, action);
      await phase('agent_replay', () => handle.accessor.get(IEventDispatcher).restore());
      const beforeBinding = handle.accessor.get(IAgentProfileService).data();
      const writesBinding = opts.binding !== undefined || (opts.restoreBinding !== undefined &&
        beforeBinding.execution === undefined && beforeBinding.profileName === undefined && beforeBinding.routeId === undefined);
      const profileService = handle.accessor.get(IAgentProfileService);
      if (this.inFlightLifecycleOps > 1) await this.yieldIfTurnBudgetExceeded();
      const restoreFellBack = await phase('agent_binding', () => this.bindBootstrap(handle, opts));
      const binding = profileService.data();
      const boundParentSteering = profileService.getParentSteering() ?? null;
      const boundModelName = profileService.getModelDisplayName?.();
      if (writesBinding) bootstrapBinding = { execution: binding.execution, personaId: binding.personaId, model: binding.modelAlias, modelName: boundModelName, thinkingEffort: binding.thinkingLevel,
        thinkingEffortExplicit: binding.thinkingEffortExplicit, parentSteering: boundParentSteering, executor: binding.executorId ?? 'native', executorProtocol: binding.executorProtocol,
        negotiated: priorAgentMeta?.executor === binding.executorId ? priorAgentMeta?.negotiated : undefined,
        allowKikiSubagents: binding.allowKikiSubagents };
      if (opts.restoreBinding !== undefined) {
        await this.validateRestoredBinding(handle, opts.restoreBinding, restoreFellBack);
      }
      let pendingRemoteToolsReady: Promise<void> | undefined;
      const profile = handle.accessor.get(IAgentProfileService).data();
      if ((profile.executorId ?? 'native') === 'native' && profile.boundProfile?.promptContextPending !== true) {
        if (this.inFlightLifecycleOps > 1) await this.yieldIfTurnBudgetExceeded();
        handle.accessor.get(IAgentMediaToolsRegistrar).refresh();
        await phase('agent_tools', () => handle.accessor.get(IAgentToolActivationService).activate());
        await phase('agent_plugin_tools', () => handle.accessor.get(IAgentPluginToolService).ready());
        const remoteToolsReady = handle.accessor.get(IAgentRemoteToolService).ready();
        const remoteSettled = await phase('agent_remote_tools', () => waitBriefly(remoteToolsReady, AGENT_REMOTE_TOOLS_CREATE_WAIT_MS));
        if (!remoteSettled) pendingRemoteToolsReady = remoteToolsReady;
      }
      if (priorAgentMeta !== undefined || opts.restoreBinding !== undefined) {
        if (pendingRemoteToolsReady === undefined) {
          await handle.accessor.get(IAgentProfileService).warnRestoredUnavailableTools();
        } else {
          void pendingRemoteToolsReady.then(async () => {
            if (this.slots.get(agentId) !== slot || slot.generation !== generation || slot.removing !== undefined) return;
            await handle.accessor.get(IAgentProfileService).warnRestoredUnavailableTools();
          }).catch(() => undefined);
        }
      }
      const delegationPosition = resolveDelegationPosition(agentId, opts.delegator, opts.labels);
      this.assertCreateStillCurrent(agentId, slot, generation);
      const requestedLabels = withSubagentProfile(
        opts.workspaceRoots === undefined ? opts.labels : { ...opts.labels, ...workspaceRootsLabels(workspaceRoots) },
        delegationPosition === 'main' ? undefined : profile.profileName,
      );
      const applyIdentity = (current: AgentMeta): AgentMeta => {
        const labels = { ...current.labels };
        for (const [key, value] of Object.entries(requestedLabels ?? {})) {
          if (key === 'profileName' || value !== priorAgentMeta?.labels?.[key] || current.labels?.[key] === priorAgentMeta?.labels?.[key]) {
            labels[key] = value;
            if (current.labels?.[key] !== value) appliedLabels[key] = value;
          }
        }
        appliedAgentMeta = {
          ...current, homedir: agentHomedir, type: delegationPosition, parentAgentId, delegator: opts.delegator,
          forkedFrom: opts.forkedFrom, labels: current.labels === undefined && requestedLabels === undefined ? undefined : labels,
          displayName: current.displayName ?? profile.routeId ?? profile.profileName,
          userLabel: opts.userLabel ?? current.userLabel,
          execution: profile.execution, personaId: profile.personaId, model: profile.modelAlias, modelName: profileService.getModelDisplayName?.(), thinkingEffort: profile.effectiveThinkingLevel ?? profile.thinkingLevel,
          thinkingEffortExplicit: profile.thinkingEffortExplicit,
          parentSteering: boundParentSteering,
          executor: profile.executorId ?? 'native', executorProtocol: profile.executorProtocol,
          negotiated: current.executor === profile.executorId ? current.negotiated : undefined,
          allowKikiSubagents: profile.allowKikiSubagents,
        };
        return appliedAgentMeta;
      };
      if (priorAgentMeta === undefined) {
        await this.sessionMetadata.registerAgent(agentId, applyIdentity({ createdAt }));
      } else {
        await this.sessionMetadata.updateAgent(agentId, applyIdentity);
        if (appliedAgentMeta === undefined) throw new Error2(ErrorCodes.AGENT_REMOVED,
          `Agent "${agentId}" was unregistered before its creation completed`, { details: { agentId } });
      }
      if (this.inFlightLifecycleOps > 1) await this.yieldIfTurnBudgetExceeded();
      this.assertCreateStillCurrent(agentId, slot, generation);
      slot.handle = handle;
      if (opts.deferCreateEvent === true) slot.deferredCreateEvent = true;
      else this.announceAgentCreated(handle);
      return handle;
    } catch (error) {
      slot.deferredCreateEvent = false;
      if (createdHandle !== undefined && slot.handle === createdHandle) slot.handle = undefined;
      if (priorAgentMeta === undefined) {
        await this.sessionMetadata.unregisterAgent?.(agentId).catch((rollbackError) => {
          this.log.warn('failed to unregister agent metadata during creation rollback', { agentId, error: rollbackError });
        });
      } else if (appliedAgentMeta !== undefined || bootstrapBinding !== undefined) {
        const prior = priorAgentMeta;
        const written = appliedAgentMeta ?? bootstrapBinding!;
        await this.sessionMetadata.updateAgent(agentId, (current) => {
          const next = { ...current };
          const bindingKeys = ['execution', 'personaId', 'model', 'modelName', 'thinkingEffort', 'thinkingEffortExplicit', 'parentSteering', 'executor', 'executorProtocol', 'negotiated', 'allowKikiSubagents'] as const;
          const keys = appliedAgentMeta === undefined ? bindingKeys
            : [...bindingKeys, 'homedir', 'type', 'parentAgentId', 'delegator', 'forkedFrom', 'displayName', 'userLabel'] as const;
          for (const key of keys) {
            if (JSON.stringify(current[key]) === JSON.stringify(written[key])) Object.assign(next, { [key]: prior[key] });
          }
          if (Object.keys(appliedLabels).length > 0) {
            const labels = { ...current.labels };
            for (const [key, value] of Object.entries(appliedLabels)) {
              if (labels[key] !== value) continue;
              if (prior.labels?.[key] === undefined) delete labels[key];
              else labels[key] = prior.labels[key]!;
            }
            next.labels = labels;
          }
          return next;
        }).catch((rollbackError) => {
          this.log.warn('failed to restore agent metadata during creation rollback', { agentId, error: rollbackError });
        });
      }
      try {
        await createdHandle?.dispose();
      } catch (disposeError) {
        this.log.warn('failed to dispose agent handle during creation rollback', { agentId, error: disposeError });
      }
      if (createdHandle !== undefined) this.onDidDisposeEmitter.fire(agentId);
      try {
        await wire?.flush();
      } catch (flushError) {
        if (flushError !== error) {
          throw new AggregateError([error, flushError], 'Failed to drain rejected agent creation writes', { cause: error });
        }
      }
      throw error;
    } finally {
      this.inFlightLifecycleOps -= 1;
    }
  }

  commitCreate(agentId: string): void {
    const slot = this.slots.get(agentId);
    if (slot === undefined || !slot.deferredCreateEvent) return;
    slot.deferredCreateEvent = false;
    if (slot.handle !== undefined) this.announceAgentCreated(slot.handle);
    this.releaseSlot(agentId, slot);
  }

  private announceAgentCreated(handle: IAgentScopeHandle): void {
    this.onDidCreateEmitter.fire(handle);
    void handle.accessor.get(IAgentTaskService).resumeRestoration?.().catch((error) => {
      this.log.error('agent task restoration failed', { agentId: handle.id, error });
    });
  }

  async discard(agentId: string): Promise<void> {
    const slot = this.slots.get(agentId);
    if (slot !== undefined) slot.deferredCreateEvent = false;
    await this.remove(agentId);
    await this.sessionMetadata.unregisterAgent?.(agentId);
  }

  private async bindBootstrap(
    handle: IAgentScopeHandle,
    opts: CreateAgentOptions,
  ): Promise<boolean> {
    const profile = handle.accessor.get(IAgentProfileService);
    let restoreFellBack = false;
    const delegationPosition = resolveDelegationPosition(handle.id, opts.delegator, opts.labels);
    if (opts.binding !== undefined) {
      await profile.bind({
        ...opts.binding,
        delegationPosition,
      });
    } else if (
      opts.restoreBinding !== undefined &&
      profile.data().execution === undefined &&
      profile.data().profileName === undefined &&
      profile.data().routeId === undefined
    ) {
      const restoreThinking = opts.restoreBinding.executorId !== undefined && opts.restoreBinding.executorId !== 'native' &&
        opts.restoreBinding.thinkingEffortExplicit !== true
        ? undefined : opts.restoreBinding.thinkingEffort;
      try {
        await profile.bind({
          profile: opts.restoreBinding.profileName,
          route: opts.restoreBinding.routeId,
          model: opts.restoreBinding.modelAlias,
          thinking: restoreThinking,
          delegationPosition,
          unavailableTools: 'restore',
          lockedExecutorId: opts.restoreBinding.executorId,
        });
      } catch (error) {
        if (
          !isError2(error) ||
          (error.code !== ErrorCodes.PROFILE_UNKNOWN &&
            error.code !== ErrorCodes.ROUTE_UNKNOWN &&
            error.code !== ErrorCodes.ROUTE_BASE_MISSING)
        ) {
          throw error;
        }
        restoreFellBack = true;
        await profile.bind({
          profile: DEFAULT_AGENT_PROFILE_NAME,
          model: opts.restoreBinding.modelAlias,
          thinking: restoreThinking,
          delegationPosition,
        });
        await handle.accessor.get(IEventDispatcher).dispatch(new WarningIssued({
          code: 'restore-profile-missing',
          message: `Persisted profile "${opts.restoreBinding.profileName ?? opts.restoreBinding.routeId ?? ''}" is unavailable; restored with the default profile instead.`,
        }));
      }
    } else if (
      opts.restoreBinding !== undefined &&
      handle.id === 'main' &&
      memoryEnabled(this.config.get<MemoryConfig>(MEMORY_SECTION), this.ctx.workspaceId)
    ) {
      await profile.refreshMemorySnapshot();
    }
    const permissionMode = this.config.get<PermissionMode>(DEFAULT_PERMISSION_MODE_SECTION);
    const hasRestoredPermissionMode = handle.accessor
      .get(IAgentStateService)
      .get(permissionModeConfiguredKey);
    const permissionModeService = handle.accessor.get(IAgentPermissionModeService);
    if (permissionMode !== undefined && !hasRestoredPermissionMode) {
      permissionModeService.setMode(permissionMode, 'ambient');
    }
    const profilePermissionMode = profile.data().permissionMode;
    if (profilePermissionMode !== undefined && !hasRestoredPermissionMode) {
      permissionModeService.setMode(profilePermissionMode, 'ambient');
    }
    const scopeCtx = handle.accessor.get(IAgentScopeContext);
    if (scopeCtx.parentAgentId !== undefined) {
      const parentHandle = this.get(scopeCtx.parentAgentId);
      if (parentHandle !== undefined) {
        const parentPerm = parentHandle.accessor.get(IAgentPermissionModeService);
        const parentCap = scopeCtx.isBranch === true
          ? constrainPermissionMode(parentPerm.mode, parentPerm.modeCeiling ?? 'yolo')
          : parentPerm.modeCeiling;
        if (parentCap !== undefined) permissionModeService.setModeCeiling(constrainPermissionMode(parentCap, permissionModeService.modeCeiling ?? 'yolo'));
      }
    }
    return restoreFellBack;
  }

  private validateRestoreBindingInput(agentId: string, binding: AgentRestoreBinding): void {
    const required: readonly (readonly [keyof AgentRestoreBinding, string | undefined])[] = [
      ...(binding.executorId === undefined || binding.executorId === 'native'
        ? [['modelAlias', binding.modelAlias] as const] : []),
      ['thinkingEffort', binding.thinkingEffort],
      ['executorId', binding.executorId],
      ['executorProtocol', binding.executorProtocol],
    ];
    const missingFields: string[] = required
      .filter(([, value]) => value === undefined || value.length === 0)
      .map(([field]) => field);
    if (
      (binding.profileName === undefined || binding.profileName.length === 0) &&
      (binding.routeId === undefined || binding.routeId.length === 0)
    ) {
      missingFields.unshift('profileNameOrRouteId');
    }
    if (missingFields.length === 0) return;
    throw new Error2(
      ErrorCodes.CONFIG_INVALID,
      `Persisted binding metadata for agent "${agentId}" is incomplete: ${missingFields.join(', ')}`,
      { details: { agentId, missingFields } },
    );
  }

  private async validateRestoredBinding(
    handle: IAgentScopeHandle,
    binding: AgentRestoreBinding,
    restoreFellBack = false,
  ): Promise<void> {
    const profile = handle.accessor.get(IAgentProfileService);
    const data = profile.data();
    const actual: AgentRestoreBinding = {
      profileName: data.profileName,
      routeId: data.routeId,
      modelAlias: data.modelAlias,
      thinkingEffort: data.thinkingLevel,
      thinkingEffortExplicit: data.thinkingEffortExplicit,
      executorId: data.executorId,
      executorProtocol: data.executorProtocol,
    };
    const mismatches = (Object.keys(binding) as (keyof AgentRestoreBinding)[])
      .filter((field) => !(restoreFellBack && (field === 'profileName' || field === 'routeId')))
      .filter((field) => binding[field] !== undefined && binding[field] !== actual[field])
      .map((field) => ({ field, expected: binding[field], actual: actual[field] }));
    if (mismatches.length > 0) {
      throw new Error2(
        ErrorCodes.CONFIG_INVALID,
        `Restored binding for agent "${handle.id}" does not match its persisted snapshot`,
        { details: { agentId: handle.id, mismatches } },
      );
    }
    const registry = handle.accessor.get(IAgentExecutorRegistry);
    const executor = data.executorLaunch !== undefined && data.executorId !== undefined && registry.resolveScheduled !== undefined
      ? await registry.resolveScheduled(data.executorId, data.executorLaunch, data.executorOptions)
      : await registry.resolveExecutable(data.executorId, data.executorOptions);
    if (executor.descriptor.protocol !== data.executorProtocol) {
      throw new Error2(
        ErrorCodes.CONFIG_INVALID,
        `Restored executor protocol for agent "${handle.id}" is unavailable`,
        {
          details: {
            agentId: handle.id,
            executorId: data.executorId,
            expectedProtocol: data.executorProtocol,
            actualProtocol: executor.descriptor.protocol,
          },
        },
      );
    }
  }

  async fork(sourceAgentId: string, opts?: ForkAgentOptions): Promise<IAgentScopeHandle> {
    const source = this.slots.get(sourceAgentId)?.handle;
    if (source === undefined) {
      throw new Error2(ErrorCodes.AGENT_NOT_FOUND, `Source agent "${sourceAgentId}" does not exist`, {
        details: { agentId: sourceAgentId },
      });
    }
    if (opts?.agentId !== undefined && this.isOccupied(opts.agentId)) {
      throw new Error2(ErrorCodes.AGENT_ALREADY_EXISTS, `Agent "${opts.agentId}" already exists`, {
        details: { agentId: opts.agentId },
      });
    }
    const sourceData = source.accessor.get(IAgentProfileService).data();
    const isBranch = opts?.labels?.['branch'] === 'true';
    const override = opts?.binding;
    const branchAllowParentNotify = isBranch ? (override?.allowParentNotify ?? true) : override?.allowParentNotify;
    const overrideBinding =
      override?.execution !== undefined || override?.profile !== undefined || override?.route !== undefined
        ? {
            ...override,
            profile: override.profile,
            route: override.route,
            model: override.model ?? (override.execution === undefined ? sourceData.modelAlias : undefined),
            thinking: override.thinking === undefined && override.execution === undefined ? sourceData.thinkingLevel : override.thinking,
            allowParentNotify: branchAllowParentNotify,
          }
        : sourceData.profileName === undefined && sourceData.execution === undefined &&
            (override?.model !== undefined || override?.thinking !== undefined)
          ? {
              profile: opts?.labels?.['profileName'] ?? DEFAULT_AGENT_PROFILE_NAME,
              model: override.model,
              thinking: override.thinking,
              allowParentNotify: branchAllowParentNotify,
            }
          : undefined;
    if (overrideBinding === undefined && sourceData.endpoint !== undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, 'Ad-hoc endpoint credentials cannot be inherited by a session branch. Select a catalog model before branching.');
    const child = await this.create({
      agentId: opts?.agentId,
      runtimeId: source.accessor.get(IAgentRuntimeBindingService).current.runtimeId,
      workspaceRoots: opts?.workspaceRoots ?? source.accessor.get(IAgentRuntimeService).workspaceRoots?.(),
      forkedFrom: source.id,
      binding: overrideBinding,
      delegator: { kind: 'agent', agentId: source.id },
      userLabel: opts?.userLabel,
      deferCreateEvent: opts?.deferCreateEvent,
      labels:
        overrideBinding === undefined
          ? withSubagentProfile(opts?.labels, opts?.labels?.['branch'] === 'true' ? undefined : sourceData.profileName)
          : opts?.labels,
    });
    const inherited = overrideBinding === undefined && (sourceData.profileName !== undefined || sourceData.execution !== undefined)
      ? isBranch ? { ...sourceData, allowParentNotify: branchAllowParentNotify } : sourceData
      : undefined;
    try {
      await this.initializeFork(source, child, inherited, opts);
      return child;
    } catch (error) {
      if (opts?.deferCreateEvent && this.get(child.id) === child) {
        await this.discard(child.id).catch((rollbackError) => {
          this.log.warn('failed to discard unpublished fork', { agentId: child.id, error: rollbackError });
        });
      }
      throw error;
    }
  }

  private async initializeFork(source: IAgentScopeHandle, child: IAgentScopeHandle, inherited: ProfileData | undefined, opts?: ForkAgentOptions): Promise<void> {
    const childProfile = child.accessor.get(IAgentProfileService);
    if (inherited !== undefined) {
      const override = opts?.binding;
      childProfile.applyBindingSnapshot(inherited);
      const dynamicPrompt = source.accessor.get(IAgentStateService).get(dynamicPromptKey);
      if (dynamicPrompt !== undefined) await child.accessor.get(IEventDispatcher).dispatch(new ProfileDynamicSnapshot(dynamicPrompt));
      if (override?.thinking === null && inherited.execution?.selection.executor === 'native' && opts?.labels?.['branch'] === 'true') {
        await childProfile.bind({
          execution: inherited.execution.selection,
          model: override.model,
          thinking: null,
          delegationPosition: 'main',
          personaSnapshot: inherited.persona,
          roomPrompt: inherited.roomPrompt,
          memoryReadContext: inherited.memoryReadContext,
        });
      } else {
        if (override?.model !== undefined) await childProfile.setModel(override.model);
        if (typeof override?.thinking === 'string') childProfile.setThinking(override.thinking);
        else if (override?.thinking === null) childProfile.restoreDefaultThinking();
      }
      if ((childProfile.data().executorId ?? 'native') === 'native') {
        child.accessor.get(IAgentMediaToolsRegistrar).refresh();
        await child.accessor.get(IAgentToolActivationService).activate();
        await child.accessor.get(IAgentPluginToolService).ready();
        await waitBriefly(child.accessor.get(IAgentRemoteToolService).ready(), AGENT_REMOTE_TOOLS_CREATE_WAIT_MS);
      }
      const bound = childProfile.data();
      await this.sessionMetadata.updateAgent(child.id, (current) => ({
        ...current,
        displayName: current.displayName ?? bound.routeId ?? bound.profileName,
        execution: bound.execution,
        personaId: bound.personaId,
        model: bound.modelAlias,
        modelName: childProfile.getModelDisplayName?.(),
        thinkingEffort: bound.effectiveThinkingLevel ?? bound.thinkingLevel,
        thinkingEffortExplicit: bound.thinkingEffortExplicit,
        executor: bound.executorId ?? 'native',
        executorProtocol: bound.executorProtocol,
        allowKikiSubagents: bound.allowKikiSubagents,
      }));
    }

    const sourcePermission = source.accessor.get(IAgentPermissionModeService);
    const effectivePermission = sourcePermission.modeCeiling === undefined
      ? sourcePermission.mode
      : constrainPermissionMode(sourcePermission.mode, sourcePermission.modeCeiling);
    const childPermission = child.accessor.get(IAgentPermissionModeService);
    childPermission.setModeCeiling(effectivePermission);
    childPermission.setMode(effectivePermission, 'binding');

    if (opts?.skipMessageSeed !== true) {
      const sourceMessages = source.accessor.get(IAgentContextMemoryService)?.get();
      if (sourceMessages !== undefined && sourceMessages.length > 0) {
        let childModels: IModelService | undefined;
        let childProviders: IProviderService | undefined;
        try { childModels = child.accessor.get(IModelService); } catch { childModels = undefined; }
        try { childProviders = child.accessor.get(IProviderService); } catch { childProviders = undefined; }
        const childUntrusted = isUntrustedTrustTier(resolveAgentEffectiveTrustTier({
          modelAlias: childProfile.data().modelAlias,
          scope: child.accessor.get(IAgentScopeContext),
          models: childModels,
          providers: childProviders,
          lifecycle: this,
          metadata: this.sessionMetadata,
        }));
        let settled = trimToSettledContextMessages(sourceMessages);
        if (childUntrusted) settled = stripSensitivePromptSectionMessages(settled);
        if (settled.length > 0) {
          child.accessor.get(IAgentContextMemoryService)?.append(...settled);
        }
      }
    }
  }

  get(agentId: string): IAgentScopeHandle | undefined {
    return this.slots.get(agentId)?.handle;
  }

  list(filter?: AgentListFilter): readonly IAgentScopeHandle[] {
    const all = this.liveHandles();
    const prefix = filter?.prefix;
    if (prefix === undefined) return all;
    return all.filter((handle) => handle.id.startsWith(prefix));
  }

  broadcastPermissionMode(mode: PermissionMode): void {
    const mainCeiling = this.get(MAIN_AGENT_ID)?.accessor.get(IAgentPermissionModeService).modeCeiling;
    const cappedMode = mainCeiling === undefined ? mode : constrainPermissionMode(mode, mainCeiling);
    for (const handle of this.liveHandles()) {
      const perm = handle.accessor.get(IAgentPermissionModeService);
      const scopeCtx = handle.accessor.get(IAgentScopeContext);
      if (scopeCtx.isBranch === true) {
        const parentPerm = scopeCtx.parentAgentId === undefined ? undefined : this.get(scopeCtx.parentAgentId)?.accessor.get(IAgentPermissionModeService);
        const cap = parentPerm?.modeCeiling === undefined ? cappedMode : constrainPermissionMode(cappedMode, parentPerm.modeCeiling);
        perm.setModeCeiling(cap);
      }
      perm.setMode(cappedMode, 'ambient');
    }
  }

  countPendingBackgroundTasks(): number {
    let count = 0;
    for (const handle of this.liveHandles()) {
      count += handle.accessor.get(IAgentTaskService).list(true).length;
    }
    return count;
  }

  async drainBackgroundTasks(timeoutMs: number): Promise<void> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'Background drain timeout must be positive and finite');
    }
    const deadline = Date.now() + timeoutMs;
    const seen = new Set<string>();
    while (Date.now() < deadline) {
      const batch: Promise<unknown>[] = [];
      const suppressions: Promise<void>[] = [];
      let activeCount = 0;
      for (const handle of this.liveHandles()) {
        const tasks = handle.accessor.get(IAgentTaskService);
        for (const task of tasks.list(true)) {
          activeCount++;
          const key = `${handle.id}/${task.taskId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          suppressions.push(tasks.suppressTerminalNotification(task.taskId));
          batch.push(tasks.wait(task.taskId, Math.max(1, deadline - Date.now())));
        }
      }
      await Promise.all([...suppressions, ...batch]);
      if (activeCount === 0 || batch.length === 0) break;
    }
  }

  async remove(agentId: string, mode: AgentRemovalMode = 'cancel'): Promise<void> {
    const slot = this.slots.get(agentId);
    if (slot === undefined) return;
    if (slot.removing !== undefined) return slot.removing;
    slot.generation += 1;
    slot.deferredCreateEvent = false;
    const handle = slot.handle;
    const creating = slot.creating?.pending;
    slot.handle = undefined;
    let lateDisposal: Promise<void> | undefined;
    const clear = () => {
      slot.removing = undefined;
      this.releaseSlot(agentId, slot);
    };
    slot.removing = Promise.resolve().then(async () => {
      if (creating !== undefined) await creating.then(() => undefined, () => undefined);
      if (handle !== undefined) await this.doRemove(agentId, handle, mode, pending => { lateDisposal = pending; });
    }).finally(() => {
      if (lateDisposal === undefined) clear();
      else void lateDisposal.then(clear, (error: unknown) => {
        clear();
        this.log.warn('agent scope disposal failed', { agentId, error });
      });
    });
    this.onWillRemoveEmitter.fire(agentId);
    return slot.removing;
  }

  private async doRemove(agentId: string, handle: IAgentScopeHandle, mode: AgentRemovalMode, onLateDisposal: (pending: Promise<void>) => void): Promise<void> {
    const operationId = randomUUID();
    let callerOutcome: AgentCallerOutcome = 'rejected';
    let cleanupOutcome: AgentCleanupOutcome = 'cleanup_failed';
    let failureDomain: AgentFailureDomain | undefined;
    let disposed = false;
    const failures: Array<{ readonly error: unknown; readonly domain: AgentFailureDomain }> = [];
    const collect = async (
      operation: () => unknown,
      domain: AgentFailureDomain,
    ): Promise<void> => {
      try {
        await operation();
      } catch (error) {
        failures.push({ error, domain });
      }
    };
    const drainTimeoutMs = agentExitDrainTimeoutMs;
    const drainDeadline = Date.now() + drainTimeoutMs;
    const collectBounded = async (
      stage: string,
      operation: () => unknown,
      domain: AgentFailureDomain,
      deadlineAt = drainDeadline,
    ): Promise<boolean> => {
      try {
        await runWithinDeadline(operation, deadlineAt, () => {
          this.log.warn('agent exit drain timed out; continuing teardown', {
            agentId,
            stage,
            timeoutMs: drainTimeoutMs,
          });
          return new Error(`Agent "${agentId}" exit drain timed out at stage "${stage}" after ${String(drainTimeoutMs)}ms`);
        });
        return true;
      } catch (error) {
        failures.push({ error, domain });
        return false;
      }
    };
    this.inFlightLifecycleOps += 1;
    try {
      if (mode === 'preserve-pending') handle.accessor.get(IAgentPromptService).preservePendingForClose();
      await collectBounded('tasks', () => handle.accessor.get(IAgentTaskService).stopAllOnExit('Session closed'), 'cleanup');
      const reason = abortError('Agent removed');
      let execution: IAgentExecutionService | undefined;
      let loop: IAgentLoopService | undefined;
      let compaction: IAgentFullCompactionService['compacting'] | null | undefined;
      let promptDrain: Promise<void> | undefined;
      try {
        execution = handle.accessor.get(IAgentExecutionService);
      } catch (error) {
        failures.push({ error, domain: 'cleanup' });
      }
      try {
        compaction = handle.accessor.get(IAgentFullCompactionService).compacting;
      } catch (error) {
        failures.push({ error, domain: 'cleanup' });
      }
      try {
        loop = handle.accessor.get(IAgentLoopService);
      } catch (error) {
        failures.push({ error, domain: 'cleanup' });
      }
      const parked = mode === 'preserve-pending' && loop?.preservePausedForExit?.() === true;
      if (execution !== undefined && !parked) await collectBounded('execution_cancel', () => execution!.cancel(reason), 'cleanup');
      if (loop !== undefined && !parked) {
        let pendingTurnIds: readonly number[] = [];
        try {
          pendingTurnIds = loop.status().pendingTurnIds;
        } catch (error) {
          failures.push({ error, domain: 'cleanup' });
        }
        for (const turnId of pendingTurnIds) await collectBounded('loop_cancel', () => loop!.cancel(turnId, reason), 'cleanup');
        await collectBounded('loop_cancel', () => loop!.cancel(undefined, reason), 'cleanup');
      }
      try {
        promptDrain = handle.accessor.get(IAgentPromptService).drain(reason, mode);
      } catch (error) {
        failures.push({ error, domain: 'cleanup' });
      }
      if (compaction !== null && compaction !== undefined && !compaction.abortController.signal.aborted) {
        await collect(() => compaction!.abortController.abort(reason), 'cleanup');
      }
      if (execution !== undefined) await collectBounded('execution_shutdown', () => execution!.shutdown(reason), 'cleanup');
      if (compaction?.promise !== undefined) await collectBounded('compaction', () => compaction!.promise.catch(() => undefined), 'cleanup');
      if (promptDrain !== undefined) await collectBounded('prompt_drain', () => promptDrain!, 'cleanup');
      const loopSettled = loop === undefined
        ? true
        : await collectBounded('loop_settled', () => loop!.settled(), 'cleanup');
      let loopQuiescent = loopSettled;
      if (loopQuiescent && loop !== undefined) {
        try {
          const loopState = loop.status();
          loopQuiescent = loopState.state === 'idle' && !loopState.finalizing;
        } catch {
          loopQuiescent = false;
        }
      }
      await collect(() => this.onWillSealTranscriptEmitter.fireAsync({ handle,
        fail: (error) => { failures.push({ error, domain: 'persistence' }); },
      }, new AbortController().signal), 'persistence');
      await collect(async () => {
        try {
          await handle.accessor.get(IEventDispatcher).flush();
        } catch (error) {
          onUnexpectedError(error);
          throw error;
        }
      }, 'persistence');
      if (loopQuiescent) {
        await collect(async () => {
          try {
            await handle.accessor.get(IWireService).sealTranscriptEpoch?.();
          } catch (error) {
            onUnexpectedError(error);
            throw error;
          }
        }, 'persistence');
      }
      await collect(async () => {
        if (this.inFlightLifecycleOps > 1) await this.yieldIfTurnBudgetExceeded();
        try {
          const dispatcher = handle.accessor.get(IEventDispatcher);
          if (dispatcher.saveReplayCheckpoint === undefined) return;
          const checkpointSignal = AbortSignal.timeout(EXIT_REPLAY_CHECKPOINT_TIMEOUT_MS);
          const savePromise = dispatcher.saveReplayCheckpoint(checkpointSignal);
          const finished = await waitBriefly(savePromise, EXIT_REPLAY_CHECKPOINT_TIMEOUT_MS);
          if (!finished) {
            this.log.warn('agent replay checkpoint timed out before removal', {
              agentId,
              timeoutMs: EXIT_REPLAY_CHECKPOINT_TIMEOUT_MS,
            });
            return;
          }
          if (await savePromise !== true) {
            this.log.warn('agent replay checkpoint was not saved before removal', { agentId });
          }
        } catch (error) {
          this.log.warn('agent replay checkpoint failed before removal', {
            agentId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }, 'cleanup');
      const disposal = (async () => {
        if (this.inFlightLifecycleOps > 1) await this.yieldIfTurnBudgetExceeded();
        await handle.dispose();
        disposed = true;
        this.onDidDisposeEmitter.fire(agentId);
      })();
      if (!await collectBounded('dispose', () => disposal, 'cleanup', Date.now() + Math.max(2_000, drainTimeoutMs))) {
        onLateDisposal(disposal);
      }
      if (failures.length > 0) {
        const primary = failures.find((failure) => failure.domain === 'persistence') ?? failures[0]!;
        failureDomain = primary.domain;
        throw primary.error;
      }
      cleanupOutcome = 'closed';
      callerOutcome = 'resolved';
    } catch (error) {
      failureDomain ??= 'cleanup';
      throw error;
    } finally {
      this.inFlightLifecycleOps -= 1;
      const primary = failures.find((failure) => failure.domain === 'persistence') ?? failures[0];
      const error = primary?.error instanceof Error ? primary.error : undefined;
      const errorCode = error === undefined ? undefined : (error as { readonly code?: unknown }).code;
      this.onDidCleanupEmitter.fire({
        operationId,
        agentId,
        mode,
        callerOutcome,
        terminalOwner: 'agent',
        cleanupOutcome,
        resourcesBefore: 1,
        resourcesAfter: disposed ? 0 : 1,
        ...(failureDomain === undefined ? {} : { failureDomain }),
        ...(typeof errorCode === 'string' ? { errorCode } : {}),
        ...(error === undefined ? {} : { errorName: error.name, errorMessage: error.message }),
        settledAt: Date.now(),
      });
    }
  }
}

registerScopedService(
  LifecycleScope.Session,
  IAgentLifecycleService,
  AgentLifecycleService,
  ScopeActivation.OnScopeCreated,
  'agentLifecycle',
);
