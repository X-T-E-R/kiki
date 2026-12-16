import { adhocEndpointModelId, mergeEndpointInputs } from '@kiki/protocol';
import { IAdhocEndpointVault } from '#/session/adhocEndpoint/adhocEndpointVault';
import { resolveEndpointBinding, endpointThinking, assertEndpointConstraints } from '#/session/adhocEndpoint/endpointBinding';
import { assertEndpointSourceTrusted, authorizeEndpoint } from '#/session/adhocEndpoint/endpointConsent';
import { IWorkspaceService } from '#/app/workspace/workspace';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { modelAliasResolverForExecutor } from '@kiki/agent-profiles/ports';
import { isNativeTarget } from '@kiki/agent-profiles/nativeTarget';
import { normalizeAgentProfile } from '@kiki/agent-profiles/agentProfile';
import { applySpawnPolicy } from '@kiki/agent-profiles/applySubagentLease';
import { IAgentExecutorRegistry } from '#/app/agentExecutor/agentExecutor';
import { IPluginExtensionPortRegistryReader } from '#/app/pluginExtensionPorts/pluginExtensionPortRegistry';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { AGENT_EXECUTOR_OVERRIDES_SECTION, type AgentExecutorOverridesConfig } from '#/app/agentExecutor/executorOverrides';
import { resolveNativeTargetBinding } from '#/session/subagent/nativeTargetBinding';
import { randomUUID } from 'node:crypto';

import { IAgentModelSwitchService, resolveResumeContextMode } from '#/agent/modelSwitch/modelSwitch';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { resolveAgentRunSource } from '#/agent/prompt/agentReferences';
import { assertResumeFingerprint, bindResumeTask, readResumeRecord, resumeFingerprint, writeResumeRecord, type DispatchResumeRecord } from './resume';

import { Emitter } from '#/_base/event';
import { DispatchCapacity } from './capacity';
import { inheritProfileFileSources } from './profileFile';
import { evaluateDispatchAdmission, tightenDispatchLaunchPolicy, type DispatchLaunchPolicy } from './launchPolicy';
import { abortable } from '#/_base/utils/abort';
import { setClampedTimeout } from '#/_base/utils/timer';
import { LifecycleScope } from '#/app/scopes';
import { IWorkAdmissionService } from '#/app/workAdmission/workAdmission';
import { ScopeActivation, registerScopedService, type IAgentScopeHandle } from '#/_base/di/scope';
import { Error2, ErrorCodes, isCodedError } from '#/errors';
import { brokenOriginalResumeRefusal, IAgentExecutionService } from '#/agent/execution/execution';
import { IAgentLoopService } from '#/agent/loop/loop';
import { constrainPermissionMode, IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import { IAgentProfileService, type ProfileData } from '#/agent/profile/profile';
import { assertNativeToolOverride } from '#/agent/profile/toolBinding';
import { IAgentMemorySnapshot } from '#/app/memory/memorySnapshot';
import { IAgentTaskService } from '#/agent/task/task';
import { SubagentTask, type SubagentHandle } from '#/agent/tools/agent/subagent-task';
import { IAgentUserToolService } from '#/agent/userTool/userTool';
import { IConfigService } from '#/app/config/config';
import { DEFAULT_AGENT_PROFILE_NAME } from '#/app/agentProfileCatalog/agentProfileCatalog';
import { applyProfilePromptPrefix } from '#/app/agentProfileCatalog/promptPrefix';
import { fillLeasePins, spawnConstraintOrigin } from '#/app/agentProfileCatalog/applySubagentLease';
import { resolveSubagentTarget } from '#/app/agentProfileCatalog/subagentDispatch';
import {
  findBlockingUnboundModelHold,
  formatUnboundModelHoldMessage,
  readUnboundModelHolds,
} from '#/app/agentProfileCatalog/unboundModelHolds';
import { IModelAliasService } from '#/app/modelAliases/modelAlias';
import { IModelCatalog } from '#/kosong/model/catalog';
import { IModelService } from '#/kosong/model/model';
import { resolveThinkingEffortForModel } from '#/kosong/model/thinking';
import { ILogService } from '#/_base/log/log';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import {
  delegatorRef,
  isSubagentMeta,
  labelsFromAgentMeta,
  requestIdentitySpawnLabels,
  subagentLabels,
} from '#/session/agentLifecycle/subagentMetadata';
import {
  COLLABORATION_AGENT_TYPE_LABEL,
  COLLABORATION_LATEST_TASK_LABEL,
  COLLABORATION_TASK_NAME_LABEL,
  IAgentCollaborationRegistry,
} from '#/session/agentCollaboration/registry';
import type { DelegatorRef, AgentMeta } from '#/session/sessionMetadata/sessionMetadata';
import { IRequestIdentityRegistry } from '#/session/requestIdentity/requestIdentityRegistry';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { ISessionAgentProfileCatalog } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalog';
import {
  assertSubagentModelNotDenied,
  AUTO_MODEL_ALIAS,
  canonicalizeSubagentBinding,
  INHERIT_MODEL_ALIAS,
  resolveDispatchCapacityLimits,
  resolveInheritedModelAlias,
  resolveSubagentBinding,
  resolveSubagentTimeoutMs,
  SUBAGENT_SECTION,
  usesAutoModel,
  type SubagentConfig,
} from '#/session/subagent/configSection';
import { mirrorAgentRun, SubagentStarted } from '#/session/subagent/mirrorAgentRun';
import { buildSubagentBindingConstraintLayers, resolveRoleThinkingDefault, roleConstraintsFromProfile } from '#/session/subagent/modelConstraints';
import { ISessionSubagentService, type AgentRunRequest } from '#/session/subagent/subagent';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { ref, type LiveRef } from '#/_base/di/instantiation';
import { IHostProcessService } from '#/os/interface/hostProcess';
import { IPluginHostService } from '#/app/plugin/pluginHostService';
import { autoModelCandidates, weightedAutoModel, requireAutoModelChoice } from '#/session/subagent/autoModel';
import { resolveAutoModelScript, runAutoModelScript } from '#/session/subagent/autoModelScript';
import { resolveAutoModelPlugin, runAutoModelPlugin } from '#/session/subagent/autoModelPlugin';
import { autoModelApprovalContext, authorizeAutoModelSelector } from '#/session/subagent/autoModelApproval';
import { IAgentPermissionGate } from '#/agent/permissionGate/permissionGate';
import { IAgentRuntimeService, inspectAgentWorkspaceRoots } from '#/agent/runtimeBinding/agentRuntime';
import { RuntimeWorkspaceView } from '#/runtime/runtimeWorkspaceView';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';

import {
  ISessionDispatchService,
  type DispatchChild,
  type DispatchIdlePolicy,
  type DispatchLaunchInput,
  type DispatchResolvedBinding,
  type DispatchRun,
  type DispatchRunOptions,
  type DispatchWaitResult,
  type DispatchWaitSource,
} from './dispatch';

export class SessionDispatchService implements ISessionDispatchService {
  declare readonly _serviceBrand: undefined;
  private readonly delegatedRun = new Emitter<{ requesterAgentId: string; agentId: string }>();
  readonly onDidDelegateRun = this.delegatedRun.event;
  private readonly planStateReaders = new Map<string, () => boolean>();
  private readonly resumeRuns = new Map<string, { readonly fingerprint: string; readonly promise: Promise<DispatchRun> }>();

  registerPlanStateReader(requesterAgentId: string, read: () => boolean): { dispose(): void } {
    this.planStateReaders.set(requesterAgentId, read);
    return { dispose: () => {
      if (this.planStateReaders.get(requesterAgentId) === read) this.planStateReaders.delete(requesterAgentId);
    } };
  }

  readLaunchPolicy(requesterAgentId: string): DispatchLaunchPolicy {
    const requester = this.requireHandle(requesterAgentId, 'Requester agent');
    return Object.freeze({
      planActive: this.planStateReaders.get(requesterAgentId)?.() === true,
      callerRestriction: requester.accessor.get(IAgentProfileService).data().executionRestriction,
    });
  }

  constructor(
    @IAgentLifecycleService private readonly lifecycle: IAgentLifecycleService,
    @ISessionSubagentService private readonly runs: ISessionSubagentService,
    @ISessionAgentProfileCatalog private readonly profiles: ISessionAgentProfileCatalog,
    @ISessionMetadata private readonly metadata: ISessionMetadata,
    @IAgentCollaborationRegistry private readonly names: IAgentCollaborationRegistry,
    @IConfigService private readonly config: IConfigService,
    @IModelCatalog private readonly modelCatalog: IModelCatalog,
    @IAdhocEndpointVault private readonly endpointVault: IAdhocEndpointVault,
    @IAtomicDocumentStore private readonly documents: IAtomicDocumentStore,
    @IWorkspaceService private readonly registeredWorkspaces: IWorkspaceService,
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @IModelService private readonly models: IModelService,
    @ILogService private readonly log: ILogService,
    @IAgentExecutorRegistry private readonly executors: IAgentExecutorRegistry,
    @ref(IHostProcessService) private readonly hostProcess: LiveRef<IHostProcessService>,
    @ref(IPluginHostService) private readonly pluginHost: LiveRef<IPluginHostService>,
    @IWorkAdmissionService private readonly workAdmission: IWorkAdmissionService,
    @ref(IPluginExtensionPortRegistryReader) private readonly extensions?: LiveRef<IPluginExtensionPortRegistryReader>,
    @ref(IRequestIdentityRegistry) private readonly requestIdentities?: LiveRef<IRequestIdentityRegistry>,
    @ref(IModelAliasService) private readonly modelAliases?: LiveRef<IModelAliasService>,
  ) {}

  private readonly capacity = new DispatchCapacity();

  reserveExecution(agentId: string, parentAgentId?: string, reservation?: import('./capacity').DispatchReservation, joinAdmission = false): () => void {
    if (agentId === 'main') return () => {};
    if (reservation !== undefined) {
      reservation.claim(agentId);
      return reservation;
    }
    if (joinAdmission) {
      const retained = this.capacity.retain(agentId);
      if (retained !== undefined) return retained;
    }
    const slot = this.capacity.reserve(parentAgentId ?? 'main', resolveDispatchCapacityLimits(this.config), agentId);
    slot.claim(agentId);
    return slot;
  }

  reserveTurnExecution(agentId: string, parentAgentId?: string): () => void {
    if (agentId === 'main') return () => {};
    return this.capacity.retain(agentId) ?? this.reserveExecution(agentId, parentAgentId);
  }

  launch(input: DispatchLaunchInput): Promise<DispatchRun> {
    return this.workAdmission.run('dispatch-launch', () => this.launchAdmitted(input));
  }

  private async launchAdmitted(input: DispatchLaunchInput): Promise<DispatchRun> {
    input.signal.throwIfAborted();
    const release = this.capacity.reserve(input.requesterAgentId, resolveDispatchCapacityLimits(this.config));
    try {
      return this.trackCapacity(await this.launchReserved(input, release), release);
    } catch (error) {
      release();
      throw error;
    }
  }

  private trackCapacity(run: DispatchRun, release: () => void): DispatchRun {
    void run.started.then((started) => {
      void started.completion.then(release, release);
    }, release);
    return run;
  }

  private async launchReserved(input: DispatchLaunchInput, reservation: import('./capacity').DispatchReservation): Promise<DispatchRun> {
    const requester = this.requireHandle(input.requesterAgentId, 'Requester agent');
    let policy = tightenDispatchLaunchPolicy(this.readLaunchPolicy(input.requesterAgentId), input.capturedLaunchPolicy);
    let researchReadonly = policy.planActive;
    const checkLaunchPolicy = (executorId?: string): void => {
      input.signal.throwIfAborted();
      policy = tightenDispatchLaunchPolicy(this.readLaunchPolicy(input.requesterAgentId), policy);
      const admission = evaluateDispatchAdmission(policy, 'spawn', executorId);
      if (!admission.allowed) throw new Error2(ErrorCodes.REQUEST_INVALID, admission.reason!);
      researchReadonly = admission.executionRestriction === 'research-readonly';
    };
    checkLaunchPolicy();
    await this.profiles.ready;
    checkLaunchPolicy();
    const requesterData =
      input.requesterProfileData ?? requester.accessor.get(IAgentProfileService).data();
    const caller = requesterData;
    const target = resolveSubagentTarget(
      this.profiles,
      caller,
      {
        resolvedProfile: input.resolvedProfile,
        profileName: input.profileName,
        routeId: input.routeId,
        selectionKind: input.selectionKind,
        selectionOrigin: input.selectionOrigin,
        fallback: input.recommendationFallback,
        snapshot: inheritProfileFileSources(requesterData, this.profiles, input.snapshot),
      },
      this.models,
    );
    const selection = target.selection;
    const profile = target.effectiveProfile;
    const referencesNamedTarget = input.selectionKind !== 'profile_file' && selection.route === undefined;
    const sourceRef = !referencesNamedTarget ? undefined : resolveAgentRunSource(
      requester.accessor.get(IAgentContextMemoryService).get(), target.decision.requestedProfile,
      profile.executor ?? 'native', isNativeTarget(profile) ? 'native' : 'profile', input.sourceRef);
    if (input.sourceRef !== undefined && !referencesNamedTarget) throw new Error2(ErrorCodes.REQUEST_INVALID,
      'source_ref must identify the referenced registered profile, not a profile_file or a different route.');
    assertNativeToolOverride(profile.executor, input.toolOverride);
    checkLaunchPolicy(profile.executor);
    if (input.executorPolicy === 'native' && (profile.executor ?? 'native') !== 'native') {
      throw new Error2(
        ErrorCodes.REQUEST_INVALID,
        'Harness executors are unsupported for this dispatch seat.',
      );
    }
    const callerBinding = requester.accessor.get(IAgentProfileService).data();
    const endpoint = resolveEndpointBinding(profile, input.endpoint, input.modelAlias, this.endpointVault, input.endpointSecretRef);
    const endpointEffort = endpoint === undefined ? undefined : endpointThinking(endpoint, input.thinkingEffort, profile.thinkingEffort);
    if (endpoint !== undefined) {
      if (profile.endpoint !== undefined) await assertEndpointSourceTrusted(profile, requester.accessor.get(ISessionContext).cwd, this.documents, this.registeredWorkspaces,
        { path: input.runtime.path, realpath: (path) => input.runtime.fs!.realpath(path), roots: input.workspaceRoots ?? new RuntimeWorkspaceView(input.runtime,
          inspectAgentWorkspaceRoots(requester.accessor.get(IAgentRuntimeService), requester.accessor.get(ISessionWorkspaceContext))),
          operatorRoots: input.runtime.identity.runtimeId === 'local'
            ? [this.bootstrap.homeDir, this.bootstrap.userAgentProfileHomeDir, this.bootstrap.baseHomeDir].flatMap((home) => home === undefined ? [] : [input.runtime.path.join(home, 'agents')]) : [] });
      assertEndpointConstraints(endpoint, endpointEffort!, this.config, [profile, target.lease, target.spawnPolicy]);
      if (selection.route?.lockedModelAlias !== undefined && selection.route.lockedModelAlias !== adhocEndpointModelId(endpoint)) throw new Error2(ErrorCodes.PROFILE_CONSTRAINT_VIOLATION, 'The route model pin does not permit this endpoint.');
      await authorizeEndpoint(endpoint, this.endpointVault, requester, input.workDir, input.signal, input.selectorCall);
    }
    if (endpoint === undefined && input.resolvedBinding === undefined) {
      const holdDoc = await readUnboundModelHolds(this.documents, this.bootstrap);
      const profileHold = findBlockingUnboundModelHold(
        holdDoc,
        'profile',
        selection.baseProfile.name,
        selection.route?.lockedModelAlias ?? profile.modelAlias,
        input.modelAlias ?? target.lease?.modelAlias,
      );
      if (profileHold !== undefined) {
        throw new Error2(
          ErrorCodes.MODEL_NOT_CONFIGURED,
          formatUnboundModelHoldMessage(profileHold),
          { details: { profile: selection.baseProfile.name, sourceModelId: profileHold.sourceModelId, tupleKey: profileHold.tupleKey } },
        );
      }
    }
    const auto = endpoint === undefined && input.resolvedBinding === undefined && usesAutoModel(this.config, profile, input.modelAlias);
    const extensions = this.extensions?.current;
    const advice = extensions?.hasSubagentDispatchAdvisors !== true ? undefined : await extensions.proposeSubagentDispatch(Object.freeze({
      sessionId: requester.accessor.get(ISessionContext).sessionId,
      requesterAgentId: input.requesterAgentId, targetProfileName: profile.name, routeId: selection.route?.id,
      requestedModelAlias: input.modelAlias, requestedThinkingEffort: input.thinkingEffort,
      requestedExecutorInstance: typeof input.executorInstance === 'object' ? input.executorInstance?.account_id : input.executorInstance,
      allowedModels: profile.allowedModels === undefined ? undefined : Object.freeze([...profile.allowedModels]),
      deniedModels: profile.denyModels === undefined ? undefined : Object.freeze([...profile.denyModels]),
    }), input.signal);
    checkLaunchPolicy(profile.executor);
    let advisedBinding: DispatchResolvedBinding | undefined;
    if (endpoint === undefined && !auto && input.resolvedBinding === undefined && advice !== undefined) {
      const modelAlias = input.modelAlias === undefined && target.lease?.modelAlias === undefined && selection.route?.lockedModelAlias === undefined
        ? advice.recommendedModelAlias : undefined;
      const thinkingEffort = input.thinkingEffort === undefined && target.lease?.thinkingEffort === undefined && selection.route?.lockedThinkingEffort === undefined
        ? advice.recommendedThinkingEffort : undefined;
      if (modelAlias !== undefined || thinkingEffort !== undefined) {
        try {
          advisedBinding = this.resolveBinding({ ...input, modelAlias: input.modelAlias ?? modelAlias,
            thinkingEffort: input.thinkingEffort ?? thinkingEffort }, target, callerBinding);
        } catch (error) {
          if (!isCodedError(error)) throw error;
          this.log.warn('Ignored inadmissible extension dispatch advice', { code: error.code, profile: profile.name });
        }
      }
    }
    const staticBinding = endpoint !== undefined ? { model: adhocEndpointModelId(endpoint), thinking: endpointEffort } : auto ? undefined : advisedBinding ?? this.resolveBinding(input, target, callerBinding);
    const executor = profile.executor ?? 'native';
    const defaultInstance = this.config.get<AgentExecutorOverridesConfig>(AGENT_EXECUTOR_OVERRIDES_SECTION)?.[executor]?.defaults?.executor_instance;
    const advisedInstance = executor !== 'native' && input.executorInstance === undefined && input.executorLaunch === undefined
      && profile.executorInstance === undefined && defaultInstance === 'auto' && advice?.recommendedExecutorAccountId !== undefined
      ? this.executors.list().find(candidate => candidate.instanceIssue === undefined
        && candidate.instance?.source_executor === executor
        && candidate.instance.quota_account_id === advice.recommendedExecutorAccountId)?.id
      : undefined;
    const inheritAlias = (alias: string | undefined) => {
      if (alias === INHERIT_MODEL_ALIAS && callerBinding.endpoint !== undefined) throw new Error2(ErrorCodes.PROFILE_CONSTRAINT_VIOLATION, 'Ad-hoc endpoint bindings cannot be inherited by another child.');
      return resolveInheritedModelAlias(alias, callerBinding.modelAlias);
    };
    const resolvedProfile = isNativeTarget(profile) ? profile : selection.baseProfile.modelAlias === INHERIT_MODEL_ALIAS
      ? { ...selection.baseProfile, modelAlias: inheritAlias(selection.baseProfile.modelAlias) }
      : selection.baseProfile;
    const resolvedRoute = selection.route === undefined ? undefined : {
      ...selection.route,
      lockedModelAlias: inheritAlias(selection.route.lockedModelAlias),
      modelAlias: inheritAlias(selection.route.modelAlias),
      effectiveProfile: selection.route.effectiveProfile.modelAlias === INHERIT_MODEL_ALIAS
        ? { ...selection.route.effectiveProfile, modelAlias: inheritAlias(selection.route.effectiveProfile.modelAlias) }
        : selection.route.effectiveProfile,
    };
    const lease = target.lease?.modelAlias === INHERIT_MODEL_ALIAS
      ? { ...target.lease, modelAlias: inheritAlias(target.lease.modelAlias) }
      : target.lease;
    const name = input.name?.trim();
    if (name !== undefined && !(await this.names.reserve(name, input.delegator))) {
      throw new Error2(
        ErrorCodes.AGENT_ALREADY_EXISTS,
        `Agent name "${name}" is already used in this session. Pick another name or continue that agent.`,
        { details: { name } },
      );
    }
    let child: IAgentScopeHandle | undefined;
    let retained = false;
    try {
      const requesterUserTools = requester.accessor.get(IAgentUserToolService);
      const requesterMeta = (await this.metadata.read()).agents?.[input.requesterAgentId];
      const relationshipLabels =
        input.delegator.kind === 'agent'
          ? subagentLabels(input.delegator.agentId)
          : {};
      const identityLabels =
        input.parentTurnId === undefined
          ? {}
          : requestIdentitySpawnLabels(
              input.requesterAgentId,
              input.parentTurnId,
              requesterMeta,
              this.requestIdentities?.current?.turnTrigger?.(
                input.requesterAgentId,
                `turn:${String(input.parentTurnId)}`,
              ),
            );
      checkLaunchPolicy(profile.executor);
      const binding = staticBinding ?? await this.resolveAutoBinding(input, target, callerBinding, researchReadonly);
      checkLaunchPolicy(profile.executor);
      child = await this.lifecycle.create({
        deferCreateEvent: true,
        binding: {
          endpoint,
          toolOverride: input.toolOverride,
          memoryReadContext: requester.accessor.get(IAgentMemorySnapshot).getPersona(),
          executionRestriction: researchReadonly ? 'research-readonly' : undefined,
          allowParentNotify: input.allowParentNotify ?? profile.allowParentNotify,
          profile: selection.baseProfile.name,
          route: selection.route?.id,
          resolvedProfile,
          resolvedRoute,
          model: binding.model,
          modelBinding: binding.modelBinding,
          thinking: binding.thinking,
          executorInstance: input.executorInstance === undefined ? advisedInstance : input.executorInstance,
          executorLaunch: input.executorLaunch,
          bindingSelection: binding.selection,
          strictThinking:
            input.strictThinking ??
            (input.strictThinkingFromProfile === true
              ? input.thinkingEffort !== undefined || profile.thinkingEffort !== undefined
              : undefined),
          inheritedUserToolNames: researchReadonly
            ? undefined
            : requesterUserTools.list().filter((tool) => tool.inherit !== false).map((tool) => tool.name),
          lease,
          spawnPolicy: target.spawnPolicy,
          dispatchDecision: target.decision,
        },
        labels: {
          ...relationshipLabels,
          ...identityLabels,
          ...input.labels,
          ...(name === undefined
            ? {}
            : {
                [COLLABORATION_TASK_NAME_LABEL]: name,
                [COLLABORATION_AGENT_TYPE_LABEL]: selection.baseProfile.name,
              }),
        },
        delegator: input.delegator,
        userLabel: input.userLabel,
        runtimeId: input.runtimeId ?? input.runtime.identity.runtimeId,
        workspaceRoots: input.workspaceRoots,
      });
      reservation.bind(child.id);
      const permissionMode = child.accessor.get(IAgentPermissionModeService);
      const requesterPermission = requester.accessor.get(IAgentPermissionModeService);
      const inheritedCeiling = requesterPermission.modeCeiling;
      const ceiling = inheritedCeiling === undefined ? input.permissionModeCeiling
        : constrainPermissionMode(input.permissionModeCeiling ?? inheritedCeiling, inheritedCeiling);
      if (ceiling !== undefined) permissionMode.setModeCeiling(constrainPermissionMode(ceiling, permissionMode.modeCeiling ?? 'yolo'));
      permissionMode.setMode(
        input.permissionMode ?? requesterPermission.mode,
        input.permissionMode === undefined || input.permissionModeSource === 'ambient' ? 'ambient' : 'runtime',
      );
      if (!researchReadonly) {
        child.accessor.get(IAgentUserToolService).inheritUserTools(requesterUserTools);
      }
      const dispatchChild = { ...this.childView(
        child,
        name,
        selection.route?.id ?? profile.name,
        profile,
      ), sourceRef, modelSelection: auto ? 'auto' as const : undefined };
      const prompt = researchReadonly
        ? input.message
        : await applyProfilePromptPrefix(profile, input.message, {
            cwd: input.workDir,
            process: input.runtime.process!,
            log: this.log,
          });
      input.signal.throwIfAborted();
      await input.onCreated?.(dispatchChild, () => { retained = true; });
      if (name !== undefined) this.names.commit(name, input.delegator);
      retained = true;
      this.lifecycle.commitCreate(child.id);
      child.accessor.get(IAgentProfileService).publishBindingAdvisories?.();
      if (input.delegator.kind === 'agent') {
        this.recordDelegatedRun(input.requesterAgentId, dispatchChild.agentId);
      }
      const request = { kind: 'prompt', prompt } as const;
      return {
        child: dispatchChild,
        request,
        started: this.runs.run(child.id, request, {
          signal: input.signal,
          onReady: input.onReady,
          capacityReservation: reservation,
        }),
      };
    } catch (error) {
      const cleanupErrors: unknown[] = [];
      if (child !== undefined) {
        try {
          if (retained) this.lifecycle.commitCreate(child.id);
          else await this.lifecycle.discard(child.id);
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
      }
      try {
        if (name !== undefined) this.names.release(name, input.delegator);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError([error, ...cleanupErrors], 'Dispatch launch and cleanup failed', { cause: error });
      }
      throw error;
    }
  }

  async resolveOwnedChild(delegator: DelegatorRef, rawRef: string): Promise<DispatchChild> {
    const ref = rawRef.trim();
    const agents = (await this.metadata.read()).agents ?? {};
    const matches = Object.entries(agents).filter(([agentId, meta]) => {
      if (!sameDelegator(delegatorRef(meta), delegator)) return false;
      return (
        agentId === ref ||
        meta.labels?.[COLLABORATION_TASK_NAME_LABEL] === ref ||
        meta.labels?.['externalDelegationTaskName'] === ref
      );
    });
    const resolvedAgentId = matches.length === 1 ? matches[0]![0] : ref;
    const meta = agents[resolvedAgentId];
    if (meta === undefined) {
      throw new Error2(
        ErrorCodes.AGENT_NOT_FOUND,
        `Agent instance "${resolvedAgentId}" does not exist`,
        { details: { agentId: resolvedAgentId } },
      );
    }
    if (delegator.kind === 'agent' && !isSubagentMeta(meta)) {
      throw new Error2(
        ErrorCodes.AGENT_NOT_A_SUBAGENT,
        `Agent instance "${resolvedAgentId}" is not a subagent`,
        { details: { agentId: resolvedAgentId } },
      );
    }
    if (!sameDelegator(delegatorRef(meta), delegator)) {
      throw new Error2(
        ErrorCodes.AGENT_NOT_OWNED,
        `Agent instance "${resolvedAgentId}" does not belong to this delegator`,
        { details: { agentId: resolvedAgentId, delegator } },
      );
    }
    const childDelegator = delegatorRef(meta)!;
    const live = this.lifecycle.get(resolvedAgentId);
    const child =
      live ??
      (await this.lifecycle.create({
        agentId: resolvedAgentId,
        forkedFrom: meta.forkedFrom,
        labels: labelsFromAgentMeta(meta),
        delegator: childDelegator,
      }));
    const childProfile = child.accessor.get(IAgentProfileService);
    const currentData = childProfile.data();
    if (
      live === undefined &&
      meta.labels?.['branch'] === 'true' &&
      (currentData.executorId ?? 'native') === 'native' &&
      (currentData.modelAlias === undefined || currentData.modelAlias.length === 0)
    ) {
      await childProfile.bind({
        profile: currentData.profileName ?? meta.labels['profileName'] ?? DEFAULT_AGENT_PROFILE_NAME,
        route: currentData.routeId,
        model: meta.model,
        thinking: meta.thinkingEffort,
        allowParentNotify: currentData.allowParentNotify ?? true,
      });
    }
    const data = childProfile.data();
    if (live === undefined && childDelegator.kind === 'agent') {
      const delegator = this.requireHandle(childDelegator.agentId, 'Delegator agent');
      child
        .accessor.get(IAgentPermissionModeService)
        .setMode(delegator.accessor.get(IAgentPermissionModeService).mode, 'ambient');
    }
    return this.childView(
      child,
      meta.labels?.[COLLABORATION_TASK_NAME_LABEL] ??
        meta.labels?.['externalDelegationTaskName'],
      data.routeId ?? data.profileName ?? meta.displayName ?? 'subagent',
      undefined,
      meta,
    );
  }

  runOnExisting(child: DispatchChild, requestInput: string | AgentRunRequest, options: DispatchRunOptions): Promise<DispatchRun> {
    return this.workAdmission.run('dispatch-resume', () => this.runOnExistingAdmitted(child, requestInput, options));
  }

  private async runOnExistingAdmitted(
    child: DispatchChild,
    requestInput: string | AgentRunRequest,
    options: DispatchRunOptions,
  ): Promise<DispatchRun> {
    options.signal.throwIfAborted();
    resolveResumeContextMode(options.bindingOverride);
    if (options.requesterAgentId !== undefined) {
      const caller = this.requireHandle(options.requesterAgentId, 'Requester agent');
      const inheritedCeiling = caller.accessor.get(IAgentPermissionModeService).modeCeiling;
      if (inheritedCeiling !== undefined) {
        const permission = child.agent.accessor.get(IAgentPermissionModeService);
        permission.setModeCeiling(constrainPermissionMode(inheritedCeiling, permission.modeCeiling ?? 'yolo'));
      }
      const binding = child.agent.accessor.get(IAgentProfileService).data();
      const selectionKind = binding.dispatchDecision?.selectionKind;
      const referencesNamedTarget = selectionKind !== 'profile_file' && selectionKind !== 'route'
        && binding.profileSource !== 'profile-file' && binding.routeId === undefined;
      if (options.sourceRef !== undefined && !referencesNamedTarget) throw new Error2(ErrorCodes.REQUEST_INVALID,
        'source_ref must identify the referenced registered profile, not a profile_file or a different route.');
      child = { ...child, sourceRef: !referencesNamedTarget ? undefined : resolveAgentRunSource(caller.accessor.get(IAgentContextMemoryService).get(),
        child.profileName, binding.executorId ?? 'native', binding.execution !== undefined && binding.execution.selection.profile === undefined ? 'native' : 'profile', options.sourceRef) };
    } else if (options.sourceRef !== undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, 'source_ref requires a caller agent.');
    const operationId = options.operationId ?? randomUUID();
    const request: AgentRunRequest = typeof requestInput === 'string' ? { kind: 'prompt', prompt: requestInput } : requestInput;
    const fingerprint = resumeFingerprint(request, options);
    const key = JSON.stringify([child.agentId, operationId]);
    const existing = this.resumeRuns.get(key);
    if (existing !== undefined) {
      assertResumeFingerprint(existing.fingerprint, fingerprint);
      return existing.promise;
    }
    const promise = this.runExistingOnce(child, request, { ...options, operationId, ephemeralResumeRecord: options.operationId === undefined });
    this.resumeRuns.set(key, { fingerprint, promise });
    void promise.catch(() => { this.resumeRuns.delete(key); });
    return promise;
  }

  private async runExistingOnce(child: DispatchChild, requestInput: AgentRunRequest, options: DispatchRunOptions): Promise<DispatchRun> {
    options.signal.throwIfAborted();
    const retained = this.runs.retain(child.agentId);
    try {
      const run = await this.runExistingRetained(child, requestInput, options);
      void run.started.then(() => { retained.dispose(); }, () => { retained.dispose(); });
      return run;
    } catch (error) {
      retained.dispose();
      throw error;
    }
  }

  private async runExistingRetained(
    child: DispatchChild,
    requestInput: AgentRunRequest,
    options: DispatchRunOptions,
  ): Promise<DispatchRun> {
    options.signal.throwIfAborted();
    const loop = child.agent.accessor.get(IAgentLoopService);
    if ((child.agent.accessor.get(IAgentProfileService).data().executorId ?? 'native') === 'native' && loop.status().persistenceFailure !== undefined) {
      await abortable(loop.recoverPersistence({ throwOnFailure: true }), options.signal);
      if (loop.status().state === 'idle') await abortable(child.agent.accessor.get(IAgentExecutionService).settled(), options.signal);
      options.signal.throwIfAborted();
    }
    this.requireIdle(child.agent, options.idlePolicy ?? 'execution');
    const meta = child.meta ?? (await this.metadata.read()).agents?.[child.agentId];
    const delegator = meta === undefined ? undefined : delegatorRef(meta);
    const owner = delegator?.kind === 'agent' ? delegator.agentId : options.requesterAgentId ?? 'main';
    const reservation = child.agentId === 'main'
      ? undefined
      : this.capacity.reserve(owner, resolveDispatchCapacityLimits(this.config), child.agentId);
    const release = reservation ?? (() => {});
    let cleanup = (): void => {};
    try {
      const branchMailbox = requestInput.kind === 'mailbox' && meta?.labels?.['branch'] === 'true';
      const requester = !branchMailbox && delegator?.kind === 'agent' && options.requesterAgentId === undefined
        ? this.requireHandle(delegator.agentId, 'Delegator agent')
        : undefined;
      const controller = requester === undefined ? undefined : new AbortController();
      if (controller !== undefined) {
        const abort = (): void => { controller.abort(options.signal.reason); };
        options.signal.addEventListener('abort', abort, { once: true });
        cleanup = (): void => { options.signal.removeEventListener('abort', abort); };
      }
      const run = await this.runExistingReserved(
        child,
        requestInput,
        controller === undefined ? options : { ...options, signal: controller.signal },
        reservation,
      );
      const tracked = this.trackCapacity(run, release);
      return requester === undefined || controller === undefined
        ? tracked
        : this.registerOwnedContinuation(
            tracked,
            requester,
            controller,
            cleanup,
            options.operationId,
            options.ownerTurnId ?? options.selectorCall?.turnId,
          );
    } catch (error) {
      cleanup();
      release();
      throw error;
    }
  }

  private async runExistingReserved(
    child: DispatchChild,
    requestInput: string | AgentRunRequest,
    options: DispatchRunOptions,
    reservation?: import('./capacity').DispatchReservation,
  ): Promise<DispatchRun> {
    let policy = options.capturedLaunchPolicy;
    const checkResume = (): void => {
      if (options.requesterAgentId === undefined) return;
      policy = tightenDispatchLaunchPolicy(this.readLaunchPolicy(options.requesterAgentId), policy);
      const admission = evaluateDispatchAdmission(policy, 'resume');
      if (!admission.allowed) throw new Error2(ErrorCodes.REQUEST_INVALID, admission.reason!);
    };
    checkResume();
    this.requireIdle(child.agent, options.idlePolicy ?? 'execution');
    const childProfile = child.agent.accessor.get(IAgentProfileService);
    const readCallerConstraints = () => {
      const caller = options.requesterAgentId === undefined ? undefined
        : this.requireHandle(options.requesterAgentId, 'Requester agent').accessor.get(IAgentProfileService).data();
      const childProfileName = childProfile.data().profileName ?? child.profileName;
      const decision = childProfile.data().dispatchDecision;
      const lease = decision?.version === 2 && decision.selectionKind === 'profile_file'
        ? undefined : caller?.subagentLeases?.[childProfileName];
      return [
        ...(caller?.spawnPolicy === undefined ? [] : [{
          constraints: caller.spawnPolicy,
          ruleSource: 'caller-spawn-constraints',
        }]),
        ...(lease === undefined ? [] : [{
          constraints: lease,
          ruleSource: `caller-lease:${childProfileName}`,
        }]),
      ];
    };
    await options.onBeforeRun?.(child);
    checkResume();
    this.requireIdle(child.agent, options.idlePolicy ?? 'execution');
    const callerConstraints = readCallerConstraints();
    const callerConstraintKey = JSON.stringify(callerConstraints);
    const wantsInheritance = options.bindingOverride?.modelAlias === INHERIT_MODEL_ALIAS;
    const callerProfile = wantsInheritance && options.requesterAgentId !== undefined
      ? this.requireHandle(options.requesterAgentId, 'Requester agent').accessor.get(IAgentProfileService)
      : undefined;
    const callerData = callerProfile?.data();
    if (wantsInheritance && callerData?.endpoint !== undefined) throw new Error2(ErrorCodes.PROFILE_CONSTRAINT_VIOLATION, 'Ad-hoc endpoint bindings cannot be inherited by another child.');
    const inheritedModel = wantsInheritance
      ? resolveInheritedModelAlias(INHERIT_MODEL_ALIAS, callerData?.modelAlias)
      : undefined;
    await this.profiles.ready;
    const childData = childProfile.data();
    const childRoleProfile = childProfile.resolveCurrentRoleProfile?.() ?? childData.boundProfile;
    let endpoint = options.bindingOverride?.modelAlias === undefined ? childData.endpoint : undefined;
    if (options.endpoint !== undefined) {
      if (options.bindingOverride?.modelAlias !== undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, 'model_alias cannot be combined with endpoint overrides.');
      if (endpoint === undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, 'This child has no ad-hoc endpoint to override.');
      const { credential, ...fields } = endpoint;
      const base = { ...fields, api_key: credential.kind === 'ephemeral' ? '[REDACTED]' : undefined, api_key_env: credential.kind === 'env' ? credential.env : undefined };
      const merged = mergeEndpointInputs(base, options.endpoint)!;
      const ref = options.endpoint.api_key !== undefined ? options.endpointSecretRef : merged.api_key === '[REDACTED]' && credential.kind === 'ephemeral' ? credential.secretRef : undefined;
      endpoint = this.endpointVault.bind(merged, ref);
    }
    if (endpoint !== undefined) {
      assertEndpointConstraints(endpoint, endpointThinking(endpoint, options.bindingOverride?.thinkingEffort ?? childData.thinkingLevel), this.config,
        [childRoleProfile, ...callerConstraints.map((layer) => layer.constraints)]);
      const owner = options.requesterAgentId === undefined ? child.agent : this.requireHandle(options.requesterAgentId, 'Requester agent');
      await authorizeEndpoint(endpoint, this.endpointVault, owner, owner.accessor.get(ISessionWorkspaceContext).workDir, options.signal, options.selectorCall);
    }
    assertNativeToolOverride(childData.executorId, options.toolOverride);
    const modelProfileThinking = childRoleProfile === undefined || inheritedModel === undefined
      ? undefined
      : resolveRoleThinkingDefault(roleConstraintsFromProfile(childRoleProfile), inheritedModel,
          childData.executorId === 'native' ? this.models : undefined);
    const pinnedThinking = childData.lockedThinkingEffort ?? childData.appliedLease?.thinkingEffort ??
      modelProfileThinking ?? childRoleProfile?.thinkingEffort;
    const inheritedThinking = wantsInheritance
      ? options.bindingOverride?.thinkingEffort ?? pinnedThinking ?? callerData?.effectiveThinkingLevel ?? callerData?.thinkingLevel
      : options.bindingOverride?.thinkingEffort;
    const operationId = options.operationId!;
    const originalRequest: AgentRunRequest = typeof requestInput === 'string' ? { kind: 'prompt', prompt: requestInput } : requestInput;
    const fingerprint = resumeFingerprint(originalRequest, options);
    const saved = readResumeRecord((await this.metadata.read()).agents?.[child.agentId], operationId);
    if (saved !== undefined) assertResumeFingerprint(saved.fingerprint, fingerprint);
    if (saved !== undefined && (childData.executorId ?? 'native') !== 'native' &&
      (saved.state === 'started' || (saved.externalStart !== 'not_sent' && (saved.state === 'ready' || saved.externalStart !== undefined)))) {
      const confirmedStarted = saved.state === 'started' || saved.externalStart === 'started';
      throw new Error2(ErrorCodes.EXECUTOR_SESSION_FAILED,
        confirmedStarted
          ? 'This resume already started an external turn. Inspect the original remote session and saved task result; this operation will not send the prompt again.'
          : 'This resume may already have delivered an external prompt. Inspect the original remote session and saved task result; this operation will not send the prompt again.',
        { details: { operationId, agentId: child.agentId, executorId: childData.executorId, turnId: saved.turnId,
          externalStart: saved.externalStart ?? (confirmedStarted ? 'started' : 'unconfirmed'),
          deliveryOutcome: confirmedStarted ? 'started' : 'unknown' } });
    }
    const contextMode = resolveResumeContextMode(options.bindingOverride);
    if (childData.execution !== undefined && childData.modelAlias === undefined && options.bindingOverride?.modelAlias === undefined) {
      if (contextMode !== 'direct' || options.bindingOverride?.thinkingEffort !== undefined || options.bindingOverride?.executorInstance !== undefined) {
        throw new Error2(ErrorCodes.REQUEST_INVALID, 'Select an explicit vendor model before changing the native context or effort; ordinary resume keeps the original native session and defaults.');
      }
      const frozen = childData.boundProfile;
      if (frozen === undefined || !isNativeTarget(frozen)) throw new Error2(ErrorCodes.CONFIG_INVALID, 'The native target policy is unavailable.');
      let policyProfile = normalizeAgentProfile({ ...frozen, systemPrompt: () => '' });
      for (const constraint of callerConstraints) policyProfile = applySpawnPolicy(policyProfile, constraint.constraints);
      resolveNativeTargetBinding(policyProfile, {}, this.config, this.executors, childData.execution);
      checkResume();
      const record = saved ?? { operationId, fingerprint, request: originalRequest,
        switchInput: { operationId, mode: 'direct' as const }, state: 'accepted' as const };
      if (options.ephemeralResumeRecord !== true) await writeResumeRecord(this.metadata, child.agentId, { ...record, state: 'ready',
        externalStart: (childData.executorId ?? 'native') !== 'native' ? 'not_sent' : undefined });
      const request: AgentRunRequest = originalRequest.kind === 'prompt'
        ? { ...originalRequest, promptId: originalRequest.promptId ?? `resume-prompt:${operationId}` } : originalRequest;
      if (options.requesterAgentId !== undefined) this.recordDelegatedRun(options.requesterAgentId, child.agentId);
      const started = this.startResume(child, request, record, options, reservation);
      return { child: { ...this.childView(child.agent, child.name, child.profileName, child.effectiveProfile, child.meta), sourceRef: child.sourceRef }, request, lineage: options.lineage, started };
    }
    if (saved !== undefined && saved.switchInput.model === undefined) throw new Error2(ErrorCodes.REQUEST_INVALID,
      'The original resume used native defaults, but the binding changed. Inspect that operation before starting another run.');
    const modelSwitch = child.agent.accessor.get(IAgentModelSwitchService);
    const switchState = modelSwitch.get(operationId)?.state;
    const recoveringCommit = saved !== undefined && (switchState === 'preparing' || switchState === 'completed');
    const wantsAuto = options.bindingOverride?.modelAlias?.trim() === AUTO_MODEL_ALIAS;
    let autoChoice: import('#/session/subagent/autoModel').AutoModelCandidate | undefined;
    if (wantsAuto && saved === undefined) {
      const frozen = childRoleProfile;
      if (frozen === undefined) throw new Error2(ErrorCodes.CONFIG_INVALID, 'The saved role constraints are unavailable for automatic model selection.');
      if (originalRequest.kind !== 'prompt') throw new Error2(ErrorCodes.REQUEST_INVALID, 'Automatic model selection on resume requires a prompt request.');
      const executor = childData.executorId ?? frozen.executor ?? 'native';
      if (executor !== 'native' && contextMode !== 'direct') {
        throw new Error2(ErrorCodes.REQUEST_INVALID, 'This executor does not support rebuilding a model switch context window.');
      }
      const resolveId = executor === 'native' ? (alias: string) => this.models.resolveId(alias) : undefined;
      let effectiveProfile = normalizeAgentProfile({ ...frozen, executor, executorOptions: childData.executorOptions ?? frozen.executorOptions, systemPrompt: () => '' });
      for (const constraint of callerConstraints) effectiveProfile = applySpawnPolicy(effectiveProfile, constraint.constraints, resolveId);
      autoChoice = await this.selectAutoModel({
        profile: effectiveProfile, thinkingEffort: options.bindingOverride?.thinkingEffort,
        description: options.description, prompt: originalRequest.prompt, signal: options.signal,
        requesterAgentId: options.requesterAgentId ?? child.agentId, selectorCall: options.selectorCall,
        workDir: () => child.agent.accessor.get(IAgentRuntimeService).workspaceRoots?.()?.workDir ?? child.agent.accessor.get(ISessionWorkspaceContext).workDir,
        current: { model: childData.modelAlias, thinking: childData.thinkingLevel },
      });
      checkResume();
      this.requireIdle(child.agent, options.idlePolicy ?? 'execution');
    }
    const binding = recoveringCommit ? undefined : await childProfile.prepareResumeBinding({
      ...options.bindingOverride,
      endpoint,
      modelAlias: wantsAuto ? saved?.switchInput.model ?? autoChoice?.alias : inheritedModel ?? options.bindingOverride?.modelAlias,
      thinkingEffort: wantsAuto ? saved?.switchInput.thinking ?? autoChoice?.thinking_effort : inheritedThinking,
      allowParentNotify: options.allowParentNotify,
      toolOverride: options.toolOverride,
      callerConstraints,
    });
    checkResume();
    this.requireIdle(child.agent, options.idlePolicy ?? 'execution');
    const assertAdmission = (): void => {
      checkResume();
      options.signal.throwIfAborted();
      if (callerConstraintKey !== JSON.stringify(readCallerConstraints())) {
        throw new Error2(ErrorCodes.REQUEST_INVALID, 'Caller constraints changed during resume admission. Retry against the current caller policy.');
      }
      if (wantsInheritance && (callerProfile?.data().modelAlias !== callerData?.modelAlias ||
        callerProfile?.getEffectiveThinkingLevel() !== (callerData?.effectiveThinkingLevel ?? callerData?.thinkingLevel))) {
        throw new Error2(ErrorCodes.REQUEST_INVALID, 'Caller model or thinking effort changed during resume admission. Retry against its current binding.');
      }
    };
    assertAdmission();
    const record = saved ?? {
      operationId, fingerprint, request: originalRequest, state: 'accepted' as const,
      endpoint,
      toolOverride: binding!.config.toolOverride,
      switchInput: { operationId, model: binding!.model, thinking: binding!.thinking,
        mode: contextMode },
    };
    if (saved === undefined && options.ephemeralResumeRecord !== true) await writeResumeRecord(this.metadata, child.agentId, record);
    if (record.switchInput.model === undefined) throw new Error2(ErrorCodes.REQUEST_INVALID, 'A model switch requires an explicit bound model.');
    const receipt = await modelSwitch.execute(record.switchInput, {
      binding: binding === undefined ? undefined : { ...binding, assertCurrent: () => { binding.assertCurrent(); assertAdmission(); } },
      signal: options.signal,
    });
    if (receipt.state !== 'completed') {
      throw new Error2(receipt.state === 'preparing' ? ErrorCodes.STORAGE_IO_FAILED : ErrorCodes.REQUEST_INVALID,
        receipt.error?.message ?? 'The model switch has not completed. Retry this resume operation before starting its task.',
        { details: { operationId, modelSwitchState: receipt.state } });
    }
    if (recoveringCommit) {
      if (childProfile.getModel() !== record.switchInput.model || childProfile.getEffectiveThinkingLevel() !== record.switchInput.thinking
        || JSON.stringify(childProfile.data().toolOverride) !== JSON.stringify(record.toolOverride)) {
        throw new Error2(ErrorCodes.REQUEST_INVALID, 'The agent binding changed after this resume was committed. Inspect the original operation before starting another run.');
      }
      const admission = await childProfile.prepareResumeBinding({ modelAlias: record.switchInput.model,
        endpoint: record.endpoint,
        thinkingEffort: record.switchInput.thinking, executorInstance: options.bindingOverride?.executorInstance,
        allowModelChange: true, allowParentNotify: options.allowParentNotify,
        callerConstraints: readCallerConstraints() });
      admission.assertCurrent();
      checkResume();
      if (callerConstraintKey !== JSON.stringify(readCallerConstraints())) {
        throw new Error2(ErrorCodes.REQUEST_INVALID, 'Caller constraints changed during resume recovery. Retry against the current caller policy.');
      }
    }
    assertAdmission();
    if (options.ephemeralResumeRecord !== true) await writeResumeRecord(this.metadata, child.agentId, { ...record, state: 'ready',
      externalStart: (childData.executorId ?? 'native') !== 'native' ? 'not_sent' : undefined });
    assertAdmission();
    const request: AgentRunRequest = originalRequest.kind === 'prompt'
      ? { ...originalRequest, promptId: originalRequest.promptId ?? `resume-prompt:${operationId}` }
      : originalRequest;
    if (options.requesterAgentId !== undefined) {
      this.recordDelegatedRun(options.requesterAgentId, child.agentId);
    }
    const started = this.startResume(child, request, record, options, reservation);
    return {
      child: { ...this.childView(child.agent, child.name, child.profileName, child.effectiveProfile, child.meta), sourceRef: child.sourceRef,
        modelSelection: wantsAuto ? 'auto' : undefined },
      request,
      lineage: options.lineage,
      started,
    };
  }

  private async startResume(
    child: DispatchChild,
    request: AgentRunRequest,
    initialRecord: DispatchResumeRecord,
    options: DispatchRunOptions,
    reservation?: import('./capacity').DispatchReservation,
  ): Promise<import('#/session/subagent/subagent').AgentRunHandle> {
    let record = initialRecord;
    const external = (child.agent.accessor.get(IAgentProfileService).data().executorId ?? 'native') !== 'native';
    const persistResumeRecords = options.ephemeralResumeRecord !== true;
    const persistExternalStart = async (externalStart: NonNullable<DispatchResumeRecord['externalStart']>): Promise<void> => {
      const next = { ...record, externalStart };
      if (persistResumeRecords) await writeResumeRecord(this.metadata, child.agentId, next);
      record = next;
    };
    try {
      const handle = await this.runs.run(child.agentId, request, {
        signal: options.signal, onReady: options.onReady, onQueued: options.onQueued, capacityReservation: reservation,
        onBeforeExternalRun: external ? () => persistExternalStart('attempting') : undefined,
        onExternalRunNotSent: external ? () => persistExternalStart('not_sent') : undefined,
      });
      try {
        if (persistResumeRecords) await writeResumeRecord(this.metadata, child.agentId, { ...record, state: 'started', turnId: handle.turn.id,
          externalStart: external ? 'started' : undefined });
      } catch (error) {
        this.log.warn('resume started but metadata confirmation failed', { operationId: record.operationId, agentId: child.agentId, turnId: handle.turn.id, error });
      }
      this.resumeRuns.delete(JSON.stringify([child.agentId, record.operationId]));
      return handle;
    } catch (error) {
      const deliveryOutcome = isCodedError(error) ? error.details?.['deliveryOutcome'] : undefined;
      const confirmedStarted = deliveryOutcome === 'started';
      const unknown = deliveryOutcome === 'unknown';
      if (external && (confirmedStarted || record.externalStart === 'attempting' || unknown)) {
        try { await persistExternalStart(confirmedStarted ? 'started' : 'unknown'); }
        catch (saveError) { this.log.warn('external resume outcome could not be saved; retained attempt still prevents replay', { operationId: record.operationId, agentId: child.agentId, error: saveError }); }
      }
      if (record.externalStart !== 'attempting' && record.externalStart !== 'unknown' && record.externalStart !== 'started' && !unknown && !confirmedStarted) {
        this.resumeRuns.delete(JSON.stringify([child.agentId, record.operationId]));
      }
      throw error;
    }
  }

  private registerOwnedContinuation(
    run: DispatchRun,
    requester: IAgentScopeHandle,
    controller: AbortController,
    cleanup: () => void,
    operationId?: string,
    ownerTurnId?: number,
  ): DispatchRun {
    return {
      ...run,
      started: run.started.then(async (execution) => {
        void execution.completion.then(cleanup, cleanup);
        let resolveRunTask!: (taskId: string | undefined) => void;
        const runTask = new Promise<string | undefined>((resolve) => { resolveRunTask = resolve; });
        const mirrored = mirrorAgentRun(requester, execution, {
          profileName: run.child.profileName,
          prompt: run.request.kind === 'prompt' ? run.request.prompt : undefined,
          signal: controller.signal,
          deferStarted: true,
          resolveTaskId: () => runTask,
          cancel: (reason) => { controller.abort(reason); },
        });
        const childProfileService = run.child.agent.accessor.get(IAgentProfileService);
        const childProfile = childProfileService.data();
        const handle: SubagentHandle = {
          agentId: run.child.agentId,
          profileName: run.child.profileName,
          name: run.child.name,
          model: run.child.modelAlias,
          thinkingEffort: run.child.thinkingEffort,
          thinkingEffortExplicit: childProfile.thinkingEffortExplicit,
          parentSteering: childProfileService.getParentSteering?.(),
          completion: mirrored.then((result) => ({ result: result.summary, usage: result.usage, continued: result.continued })),
        };
        let taskId: string | undefined;
        try {
          taskId = requester.accessor.get(IAgentTaskService).registerTask(
            new SubagentTask(
              handle,
              run.child.name === undefined ? `Continue ${run.child.profileName} agent` : `Continue ${run.child.name} agent`,
              controller,
              run.child.name === undefined
                ? undefined
                : { taskName: run.child.name, agentType: run.child.profileName },
              () => childProfileService.getParentSteering?.(),
            ),
            { timeoutMs: resolveSubagentTimeoutMs(this.config), ownerTurnId, detached: true },
          );
          await this.recordRun(run.child.agentId, taskId, run.child.sourceRef, operationId);
          await requester.accessor.get(IEventDispatcher).dispatch(
            new SubagentStarted({ subagentId: run.child.agentId, taskId }),
          );
          resolveRunTask(taskId);
          return execution;
        } catch (error) {
          resolveRunTask(taskId);
          controller.abort(error);
          void handle.completion.catch(() => {});
          throw error;
        }
      }, (error: unknown) => {
        cleanup();
        throw error;
      }),
    };
  }

  async recordRun(agentId: string, runId: string, sourceRef?: import('@kiki/protocol').AgentRunSource, operationId?: string): Promise<void> {
    await this.metadata.updateAgent(agentId, (meta) => bindResumeTask({
      ...meta,
      runSources: sourceRef === undefined ? meta.runSources : { ...meta.runSources, [runId]: sourceRef },
      labels: {
        ...meta.labels,
        [COLLABORATION_LATEST_TASK_LABEL]: runId,
      },
    }, operationId, runId));
  }

  recordDelegatedRun(requesterAgentId: string, agentId: string): void {
    this.delegatedRun.fire({ requesterAgentId, agentId });
  }

  async wait<T>(
    source: DispatchWaitSource<T>,
    options: { readonly key?: string; readonly timeoutMs: number; readonly signal?: AbortSignal },
  ): Promise<DispatchWaitResult<T>> {
    const startedAt = Date.now();
    const initial = source.read();
    const trackedKeys =
      options.key === undefined
        ? initial.filter((item) => !source.terminal(item)).map((item) => source.key(item))
        : [options.key];
    if (trackedKeys.length === 0) {
      return {
        waitStatus: 'no_items',
        waitedMs: 0,
        completedDuringWait: [],
      };
    }
    const deadline = startedAt + Math.max(0, options.timeoutMs);
    while (true) {
      const wake = nextWake(source.onDidChange, Math.max(0, deadline - Date.now()), options.signal);
      const current = source.read();
      const completed = trackedKeys.flatMap((key) => {
        const item = current.find((candidate) => source.key(candidate) === key);
        return item !== undefined && source.terminal(item) ? [item] : [];
      });
      if (completed.length > 0) {
        wake.dispose();
        return {
          waitStatus: 'completed',
          waitedMs: Date.now() - startedAt,
          item: completed[0],
          completedDuringWait: completed.slice(1),
        };
      }
      const blockedKey = source.blockedKey?.();
      if (blockedKey !== undefined && trackedKeys.includes(blockedKey)) {
        wake.dispose();
        return {
          waitStatus: 'blocked',
          waitedMs: Date.now() - startedAt,
          item: current.find((candidate) => source.key(candidate) === blockedKey),
          completedDuringWait: [],
        };
      }
      if (Date.now() >= deadline) {
        wake.dispose();
        return {
          waitStatus: 'timed_out',
          waitedMs: Date.now() - startedAt,
          item:
            options.key === undefined
              ? undefined
              : current.find((candidate) => source.key(candidate) === options.key),
          completedDuringWait: [],
        };
      }
      try {
        await wake.promise;
      } finally {
        wake.dispose();
      }
    }
  }

  private async resolveAutoBinding(
    input: DispatchLaunchInput,
    target: ReturnType<typeof resolveSubagentTarget>,
    caller: ProfileData,
    researchReadonly: boolean,
  ): Promise<DispatchResolvedBinding> {
    const { effectiveProfile: profile, selection, lease } = target;
    const filled = fillLeasePins({ thinkingEffort: input.thinkingEffort }, lease, selection.route);
    const chosen = await this.selectAutoModel({
      profile: { ...profile, modelAlias: resolveInheritedModelAlias(profile.modelAlias, caller.modelAlias) },
      thinkingEffort: filled.thinkingEffort ?? selection.route?.lockedThinkingEffort,
      description: input.description, prompt: input.message, signal: input.signal,
      requesterAgentId: input.requesterAgentId, selectorCall: input.selectorCall,
      workDir: () => input.workDir, researchReadonly,
    });
    return {
      model: chosen.alias,
      thinking: chosen.thinking_effort,
      selection: {
        model: { source: input.modelAlias === AUTO_MODEL_ALIAS ? 'dispatch-explicit' : profile.modelSelection === 'auto' ? 'profile-default' : 'config-default', requestedValue: AUTO_MODEL_ALIAS },
        thinking: { source: input.thinkingEffort === undefined ? 'model-default' : 'dispatch-explicit', requestedValue: input.thinkingEffort },
      },
    };
  }

  private async selectAutoModel(input: {
    readonly profile: import('@kiki/agent-profiles/agentProfile').AgentProfile;
    readonly thinkingEffort?: string;
    readonly description?: string;
    readonly prompt: string;
    readonly signal: AbortSignal;
    readonly requesterAgentId: string;
    readonly selectorCall?: import('./dispatch').DispatchSelectorCall;
    readonly workDir: () => string;
    readonly researchReadonly?: boolean;
    readonly current?: { readonly model?: string; readonly thinking: string };
  }): Promise<import('#/session/subagent/autoModel').AutoModelCandidate> {
    const readConfig = () => this.config.get<SubagentConfig>(SUBAGENT_SECTION)?.autoModel;
    const config = readConfig();
    const candidatesForRequest = () => {
      const candidates = autoModelCandidates(input.profile, input.thinkingEffort, {
        config: this.config, models: this.models, modelCatalog: this.modelCatalog, executors: this.executors,
      }, input.current);
      if (candidates.length === 0) {
        throw new Error2(ErrorCodes.MODEL_NOT_CONFIGURED, 'Automatic model selection found no model and effort that satisfy this dispatch.');
      }
      return candidates;
    };
    const candidates = candidatesForRequest();
    if (config?.script === undefined && config?.plugin === undefined) return weightedAutoModel(candidates, config?.weights);
    const assertSelectorAllowed = () => {
      const policy = this.readLaunchPolicy(input.requesterAgentId);
      if (input.researchReadonly || policy.planActive || policy.callerRestriction === 'research-readonly') {
        throw new Error2(ErrorCodes.REQUEST_INVALID, 'Plan-mode dispatch cannot run a model selector script or plugin. Specify a concrete model.');
      }
    };
    assertSelectorAllowed();
    const workDir = input.workDir();
    const authorize = async (destination: unknown) => {
      const caller = this.requireHandle(input.requesterAgentId, 'Requester agent');
      await authorizeAutoModelSelector(caller.accessor.get(IAgentPermissionGate),
        autoModelApprovalContext(destination, workDir, input.signal, input.selectorCall));
      assertSelectorAllowed();
    };
    const makeRequest = () => ({ description: input.description ?? '', prompt: input.prompt, candidates: candidatesForRequest() });
    const changed = () => new Error2(ErrorCodes.CONFIG_INVALID, 'The configured model selector changed during approval. Retry against the current configuration.');
    if (config.script !== undefined) {
      const processes = this.hostProcess.current;
      if (processes === undefined) throw new Error2(ErrorCodes.CONFIG_INVALID, 'The local process service is unavailable for the model selector.');
      const script = resolveAutoModelScript(config, workDir);
      await authorize(script);
      if (JSON.stringify(resolveAutoModelScript(readConfig(), workDir)) !== JSON.stringify(script)) throw changed();
      const request = makeRequest();
      return requireAutoModelChoice(await runAutoModelScript(processes, script, request, input.signal), request.candidates);
    }
    const hosts = this.pluginHost.current;
    if (hosts === undefined) throw new Error2(ErrorCodes.CONFIG_INVALID, 'The local plugin host is unavailable for the model selector.');
    const plugin = await resolveAutoModelPlugin(hosts, config.plugin!);
    await authorize(plugin);
    const current = readConfig()?.plugin;
    if (current?.id !== plugin.id || current.tool !== plugin.tool) throw changed();
    const request = makeRequest();
    return requireAutoModelChoice(await runAutoModelPlugin(hosts, plugin, request, input.signal), request.candidates);
  }

  private resolveBinding(
    input: DispatchLaunchInput,
    target: ReturnType<typeof resolveSubagentTarget>,
    caller: ProfileData,
  ): DispatchResolvedBinding {
    const selection = target.selection;
    const profile = target.effectiveProfile;
    if (isNativeTarget(profile)) {
      const result = resolveNativeTargetBinding(profile, {
        modelAlias: input.modelAlias ?? input.resolvedBinding?.model,
        thinkingEffort: input.thinkingEffort ?? input.resolvedBinding?.thinking,
      }, this.config, this.executors);
      return { model: result.execution.effective.model, thinking: result.execution.effective.thinking };
    }
    const native = (profile.executor ?? 'native') === 'native';
    const resolver = modelAliasResolverForExecutor(profile.executor, this.models);
    if (input.resolvedBinding !== undefined) {
      if (input.resolvedBinding.model === undefined) throw new Error2(ErrorCodes.MODEL_NOT_CONFIGURED, 'A role profile requires a configured model');
      const model = resolver.resolveId(input.resolvedBinding.model) ?? input.resolvedBinding.model;
      const thinking = native
        ? resolveThinkingEffortForModel(input.resolvedBinding.thinking, undefined, this.modelCatalog.get(model), false, true)
        : input.resolvedBinding.thinking;
      return {
        model,
        thinking,
        selection: input.resolvedBinding.selection ?? {
          model: { source: 'dispatch-explicit', requestedValue: input.resolvedBinding.model },
          thinking: input.resolvedBinding.thinking === undefined ? undefined : {
            source: 'dispatch-explicit', requestedValue: input.resolvedBinding.thinking,
          },
        },
      };
    }
    const filled = fillLeasePins(
      { modelAlias: input.modelAlias, thinkingEffort: input.thinkingEffort },
      target.lease,
      selection.route,
    );
    const roleConstraints = roleConstraintsFromProfile(
      profile,
      spawnConstraintOrigin(target.lease, target.spawnPolicy),
    );
    const constraintLayers = buildSubagentBindingConstraintLayers({
      baseProfile: {
        ...selection.profile,
        restrictModelsToMenu: profile.restrictModelsToMenu,
        modelMenuConstraint: profile.modelMenuConstraint,
      },
      lease: target.lease,
      spawnPolicy: target.spawnPolicy,
      profileName: profile.name,
    });
    const candidateAliasName =
      filled.modelAlias?.trim() ||
      selection.route?.lockedModelAlias?.trim() ||
      profile.modelAlias?.trim() ||
      this.config.get<SubagentConfig | undefined>(SUBAGENT_SECTION)?.defaultModel?.trim();
    const aliasService = native ? this.modelAliases?.current : undefined;
    if (native && candidateAliasName !== undefined && aliasService?.has(candidateAliasName) === true) {
      const requestedThinking =
        filled.thinkingEffort ??
        selection.route?.lockedThinkingEffort ??
        resolveRoleThinkingDefault(roleConstraints, candidateAliasName, this.models) ??
        profile.thinkingEffort;
      const resolvedAlias = aliasService.resolvePrimary(candidateAliasName, {
        requestedEffort: requestedThinking,
        effortSource: requestedThinking !== undefined ? 'explicit' : 'target',
      });
      if (resolvedAlias !== undefined) {
        assertSubagentModelNotDenied(this.config, candidateAliasName, this.models);
        assertSubagentModelNotDenied(this.config, resolvedAlias.concreteModel, this.models);
        for (const layer of constraintLayers) {
          const denied = layer.constraints.denyModels ?? [];
          for (const entry of denied) {
            const entryCanonical = this.models.resolveId(entry) ?? entry;
            if (entry === candidateAliasName || entryCanonical === resolvedAlias.concreteModel) {
              throw new Error2(
                ErrorCodes.PROFILE_CONSTRAINT_VIOLATION,
                `Hard constraint ${layer.ruleSource}.deny_models rejects model "${resolvedAlias.concreteModel}".`,
                { details: { strength: 'hard', ruleSource: `${layer.ruleSource}.deny_models`, model: resolvedAlias.concreteModel } },
              );
            }
          }
          const allowed = layer.constraints.allowedModels;
          if (allowed !== undefined && allowed.length > 0 && !allowed.includes('*')) {
            const permitsAlias = allowed.some((entry) => {
              const entryCanonical = this.models.resolveId(entry) ?? entry;
              return entry === candidateAliasName || entryCanonical === resolvedAlias.concreteModel;
            });
            if (!permitsAlias) {
              throw new Error2(
                ErrorCodes.PROFILE_CONSTRAINT_VIOLATION,
                `Hard constraint ${layer.ruleSource}.allowed_models rejects model "${candidateAliasName}" (resolved "${resolvedAlias.concreteModel}").`,
                { details: { strength: 'hard', ruleSource: `${layer.ruleSource}.allowed_models`, model: resolvedAlias.concreteModel } },
              );
            }
          }
        }
        const modelSource = input.modelAlias !== undefined ? 'dispatch-explicit' as const
          : selection.route?.lockedModelAlias !== undefined ? 'route-default' as const
            : target.lease?.modelAlias !== undefined ? 'caller-lease-default' as const
              : profile.modelAlias !== undefined ? 'profile-default' as const : 'config-default' as const;
        const thinkingSource = input.thinkingEffort !== undefined ? 'dispatch-explicit' as const
          : selection.route?.lockedThinkingEffort !== undefined ? 'route-default' as const
            : target.lease?.thinkingEffort !== undefined ? 'caller-lease-default' as const
              : requestedThinking !== undefined ? 'profile-default' as const : 'model-default' as const;
        return {
          model: resolvedAlias.concreteModel,
          modelBinding: {
            kind: 'alias',
            ref: resolvedAlias.aliasName,
            revision: resolvedAlias.revision,
            requestedEffort: requestedThinking ?? null,
            effortSource: requestedThinking !== undefined
              ? 'explicit'
              : resolvedAlias.targetThinkingEffort !== undefined
                ? 'target'
                : 'default',
          },
          thinking: resolvedAlias.thinkingEffort,
          selection: {
            model: { source: modelSource, requestedValue: candidateAliasName },
            thinking: { source: thinkingSource, requestedValue: requestedThinking },
          },
        };
      }
    }
    const resolved = resolveSubagentBinding(
      this.config,
      { ...filled, thinkingEffort: filled.thinkingEffort ?? selection.route?.lockedThinkingEffort },
      {
        modelAlias: selection.route?.lockedModelAlias ?? profile.modelAlias,
        thinkingEffort:
          selection.route?.lockedThinkingEffort ?? profile.thinkingEffort,
      },
      native ? this.models : undefined,
      roleConstraints,
      { profileName: profile.name, routeId: selection.route?.id, constraintLayers },
      { modelAlias: caller.modelAlias, thinkingEffort: caller.effectiveThinkingLevel ?? caller.thinkingLevel },
    );
    const binding = native ? canonicalizeSubagentBinding(resolved, this.models) : resolved;
    const thinking = native
      ? resolveThinkingEffortForModel(binding.thinking, undefined, this.modelCatalog.get(binding.model), false, true)
      : binding.thinking;
    const modelSource = input.modelAlias !== undefined ? 'dispatch-explicit' as const
      : selection.route?.lockedModelAlias !== undefined ? 'route-default' as const
        : target.lease?.modelAlias !== undefined ? 'caller-lease-default' as const
          : profile.modelAlias !== undefined ? 'profile-default' as const : 'config-default' as const;
    const profileThinking = resolveRoleThinkingDefault(
      roleConstraints,
      binding.model,
      native ? this.models : undefined,
    );
    const thinkingSource = input.thinkingEffort !== undefined ? 'dispatch-explicit' as const
      : selection.route?.lockedThinkingEffort !== undefined ? 'route-default' as const
        : target.lease?.thinkingEffort !== undefined ? 'caller-lease-default' as const
          : profileThinking !== undefined ? 'model-profile-default' as const
            : binding.thinking !== undefined ? 'profile-default' as const : 'model-default' as const;
    return {
      ...binding,
      thinking,
      selection: {
        model: { source: modelSource, requestedValue: resolved.displayModel },
        thinking: {
          source: thinkingSource,
          requestedValue: resolved.thinking,
        },
      },
    };
  }

  private childView(
    agent: IAgentScopeHandle,
    name: string | undefined,
    profileName: string,
    effectiveProfile?: DispatchChild['effectiveProfile'],
    meta?: AgentMeta,
  ): DispatchChild {
    const data = agent.accessor.get(IAgentProfileService).data();
    return {
      agent,
      agentId: agent.id,
      name,
      profileName,
      modelAlias: data.modelAlias,
      thinkingEffort: data.effectiveThinkingLevel ?? data.thinkingLevel,
      thinkingEffortSource: data.thinkingEffortSource,
      routeDetached: data.routeDetached,
      profileSource: data.profileSource,
      bindingAdvisories: data.bindingAdvisories,
      dispatchDecision: data.dispatchDecision,
      effectiveProfile,
      meta,
    };
  }

  private requireHandle(agentId: string, label: string): IAgentScopeHandle {
    const handle = this.lifecycle.get(agentId);
    if (handle === undefined) {
      throw new Error2(
        ErrorCodes.AGENT_NOT_FOUND,
        `${label} "${agentId}" does not exist`,
        { details: { agentId } },
      );
    }
    return handle;
  }

  private requireIdle(child: IAgentScopeHandle, policy: DispatchIdlePolicy): void {
    if (policy !== 'execution') {
      if (quiescent(child.accessor.get(IAgentLoopService).status())) return;
      throw alreadyRunning(child.id);
    }
    const execution = child.accessor.get(IAgentExecutionService);
    const state = execution.status().state;
    if (state === 'idle') return;
    if (state === 'broken') {
      if (execution.canResumeBrokenOriginal?.() || execution.canRetryBrokenExecution?.()) return;
      throw brokenOriginalResumeRefusal(child.id);
    }
    throw alreadyRunning(child.id);
  }
}

interface Wake {
  readonly promise: Promise<void>;
  dispose(): void;
}

function nextWake(
  onDidChange: DispatchWaitSource<unknown>['onDidChange'],
  timeoutMs: number,
  signal?: AbortSignal,
): Wake {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let subscription: { dispose(): void } | undefined;
  const promise = new Promise<void>((resolve) => {
    subscription = onDidChange(() => resolve());
    timeout = setClampedTimeout(resolve, timeoutMs);
    timeout.unref?.();
  });
  return {
    promise: signal === undefined ? promise : abortable(promise, signal),
    dispose: () => {
      subscription?.dispose();
      if (timeout !== undefined) clearTimeout(timeout);
    },
  };
}

function alreadyRunning(agentId: string): Error2 {
  return new Error2(
    ErrorCodes.AGENT_ALREADY_RUNNING,
    `Agent instance "${agentId}" is already running and cannot run concurrently`,
    { details: { agentId } },
  );
}

function quiescent(status: ReturnType<IAgentLoopService['status']>): boolean {
  return (
    status.state === 'idle' &&
    status.pendingTurnIds.length === 0 &&
    !status.hasPendingRequests
  );
}

function sameDelegator(left: DelegatorRef | undefined, right: DelegatorRef): boolean {
  if (left?.kind !== right.kind) return false;
  return left.kind === 'agent' && right.kind === 'agent'
    ? left.agentId === right.agentId
    : left.kind === 'external' && right.kind === 'external' &&
        left.delegationId === right.delegationId;
}

registerScopedService(
  LifecycleScope.Session,
  ISessionDispatchService,
  SessionDispatchService,
  ScopeActivation.OnDemand,
  'dispatch',
);
