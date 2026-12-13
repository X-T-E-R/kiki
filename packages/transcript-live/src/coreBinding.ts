import {
  IAgentLifecycleService,
  IAgentActivityView,
  IAgentPermissionModeService,
  IAgentPromptService,
  IAgentProfileService,
  IAgentTaskService,
  IEventBus,
  ISessionMetadata,
  ISessionInteractionService,
  MAIN_AGENT_ID,
  type AgentMeta,
  type IDisposable,
  type IAgentScopeHandle,
  type Interaction,
  type ISessionScopeHandle,
  type PromptSnapshot,
} from '@kiki/agent-core-v2';
import {
  TranscriptFactReducer,
  TranscriptWireAdapter,
  transcriptWireFactId,
  type TranscriptWireAdapterCheckpoint,
  type AgentDescriptor,
  type TranscriptChangeEvent,
  type TranscriptFact,
  type TranscriptPrompt,
  type TranscriptStore,
  type TranscriptWireRecord,
} from '@kiki/transcript';

import { projectPromptContentParts } from './promptProjection';
import {
  resolveSubagentDisplayName,
  subagentParentAgentId,
  subagentUserLabel,
} from './subagentProjection';
import {
  AgentTranscriptLiveAdapter,
  type LiveAdapterBusEvent,
  type LiveAdapterInteraction,
} from './liveAdapter';

/** Minimal warn sink (matches `JournalLogger`). */
export interface TranscriptBindingLogger {
  warn(obj: unknown, msg: string): void;
}

/** In-memory durable replay state captured before cold finalization. */
export interface TranscriptReplayState {
  readonly adapter: TranscriptWireAdapterCheckpoint;
  readonly acceptedDurableFacts: readonly string[];
}

/** The live binding plus its deferred seeding hook. */
export interface TranscriptBinding extends IDisposable {
  seedPendingInteractions(agentId?: string): void;
  seedRunningTasks(agentId?: string): void;
  seedPrompts(agentId?: string): void;
  beginReplay(agentId: string): void;
  finishReplay(agentId: string, state?: TranscriptReplayState): void;
  releaseDurableTurns(agentId: string, turnIds: readonly string[], promptIds: readonly string[]): void;
}

export function bindSessionTranscript(
  store: TranscriptStore,
  session: ISessionScopeHandle,
  logger?: TranscriptBindingLogger,
  onOps?: (event: TranscriptChangeEvent) => void,
  bufferDuringReplay: boolean = false,
): TranscriptBinding {
  const agents = session.accessor.get(IAgentLifecycleService);
  const interactions = session.accessor.get(ISessionInteractionService);
  const disposables: IDisposable[] = [];
  const agentDisposables = new Map<string, IDisposable[]>();
  const subscribedAgents = new Set<string>();
  const liveAdapters = new Map<string, AgentTranscriptLiveAdapter>();
  const reducers = new Map<string, TranscriptFactReducer>();
  const wireAdapters = new Map<string, TranscriptWireAdapter>();
  const bufferedEvents = new Map<string, TranscriptWireRecord[]>();
  const replayingAgents = new Set<string>();
  const interactionAgents = new Map<string, string>();
  const knownInteractions = new Set<string>();
  const unseeded = new Map<string, Interaction>();
  const earlyResolves = new Map<string, { agentId: string; response: unknown }>();
  const seededAgents = new Set<string>();
  let transientFactSeq = 0;
  let seededAll = false;
  const isSeeded = (agentId: string): boolean => seededAll || seededAgents.has(agentId);

  const toolFrameFor = (agentId: string, toolCallId: string) =>
    store.getAgent(agentId)?.getToolCall(toolCallId);

  const reducerFor = (agentId: string): TranscriptFactReducer => {
    let reducer = reducers.get(agentId);
    if (reducer === undefined) {
      reducer = new TranscriptFactReducer(store.ensureAgent(agentId));
      reducers.set(agentId, reducer);
    }
    return reducer;
  };

  const applyFacts = (agentId: string, facts: readonly TranscriptFact[]): void => {
    if (facts.length === 0) return;
    const result = reducerFor(agentId).apply(facts);
    if (result.gap !== undefined) {
      logger?.warn(
        { sessionId: store.sessionId, agentId, gap: result.gap },
        'transcript: append gap — producer/consumer skew',
      );
    }
    if (result.acceptedOperations.length > 0) {
      onOps?.({ agentId, ops: result.acceptedOperations });
    }
  };

  const applyOps = (agentId: string, ops: ReturnType<AgentTranscriptLiveAdapter['map']>): void => {
    if (ops.length === 0) return;
    applyFacts(agentId, [
      {
        factId: `transient:${agentId}:${++transientFactSeq}`,
        durability: 'transient',
        operations: ops,
      },
    ]);
  };

  const wireAdapterFor = (agentId: string): TranscriptWireAdapter => {
    let adapter = wireAdapters.get(agentId);
    if (adapter === undefined) {
      adapter = new TranscriptWireAdapter(agentId, {
        turn: (turnId) => store.getAgent(agentId)?.getTurn(turnId),
        tool: (toolCallId) => toolFrameFor(agentId, toolCallId),
        task: (taskId) => store.getAgent(agentId)?.getTask(taskId),
        todo: (todoId) => store.getAgent(agentId)?.getTodo(todoId),
        prompt: (promptId) => store.getAgent(agentId)?.getPrompt(promptId),
      });
      wireAdapters.set(agentId, adapter);
    }
    return adapter;
  };

  const liveAdapterFor = (agentId: string): AgentTranscriptLiveAdapter => {
    let liveAdapter = liveAdapters.get(agentId);
    if (liveAdapter === undefined) {
      liveAdapter = new AgentTranscriptLiveAdapter(agentId, {
        stepFrames: (turnId, stepId) =>
          store.getAgent(agentId)?.getTurn(turnId)?.steps.find((s) => s.stepId === stepId)?.frames,
        toolFrame: (toolCallId) => toolFrameFor(agentId, toolCallId),
        stepOrdinal: (turnId) => {
          const agentHandle = agents.get(agentId);
          if (agentHandle === undefined) return undefined;
          const view: IAgentActivityView | undefined = agentHandle.accessor.get(IAgentActivityView);
          const turn = view?.state().turn;
          return turn === undefined || `t${turn.turnId}` !== turnId ? undefined : turn.step;
        },
        turn: (turnId) => store.getAgent(agentId)?.getTurn(turnId),
        turnDetails: (turnId) => store.getAgent(agentId)?.getTurn(turnId),
        task: (taskId) => store.getAgent(agentId)?.getTask(taskId),
        goal: () => store.getAgent(agentId)?.getMeta().goal,
      });
      for (const agent of agents.list()) {
        if (agent.id !== agentId) continue;
        const tasks = agent.accessor.get(IAgentTaskService)?.list() ?? [];
        for (const info of tasks) {
          if (info.kind === 'agent' && typeof info.agentId === 'string' && info.agentId.length > 0) {
            applyOps(
              agentId,
              liveAdapter.seedSubagentTask({
                taskId: info.taskId,
                agentId: info.agentId,
                name: info.collaborationTaskName,
                subagentName: info.profile,
                thinkingEffort: info.thinkingEffort,
                thinkingEffortExplicit: info.thinkingEffortExplicit,
                executorId: info.executorId,
                executorProtocol: info.executorProtocol,
                sourceRef: info.sourceRef,
                description: info.description,
                status: info.status,
                detached: info.detached ?? false,
                startedAt: info.startedAt,
              }),
            );
          }
        }
      }
      liveAdapters.set(agentId, liveAdapter);
    }
    return liveAdapter;
  };

  const seedPrompts = (agentId?: string): void => {
    for (const agent of agents.list()) {
      if (agentId !== undefined && agent.id !== agentId) continue;
      const liveAdapter = liveAdapterFor(agent.id);
      let snapshot: ReturnType<IAgentPromptService['list']>;
      try {
        snapshot = agent.accessor.get(IAgentPromptService).list();
      } catch {
        continue;
      }
      const orderedIds = [
        ...snapshot.pending.map((item) => ({ id: item.id, index: item.queueIndex ?? Number.MAX_SAFE_INTEGER })),
        ...(snapshot.modelSwitches ?? [])
          .filter((entry) => entry.queueIndex >= 0)
          .map((entry) => ({ id: `\u0000model-switch:${entry.input.operationId}`, index: entry.queueIndex })),
      ]
        .toSorted((left, right) => left.index - right.index)
        .map((entry) => entry.id);
      const seededSwitchPositions: Record<string, number> = {};
      for (const [slot, id] of orderedIds.entries()) {
        if (id.startsWith('\u0000model-switch:')) {
          seededSwitchPositions[id.slice('\u0000model-switch:'.length)] = slot;
        }
      }
      const nextSwitchMeta =
        Object.keys(seededSwitchPositions).length > 0
          ? seededSwitchPositions
          : store.getAgent(agent.id)?.getMeta().modelSwitchQueuePositions !== undefined
            ? null
            : undefined;
      const ops: ReturnType<AgentTranscriptLiveAdapter['seedPrompt']> = [
        {
          op: 'meta.merge',
          meta: nextSwitchMeta === undefined
            ? { promptQueueHold: snapshot.hold ?? null }
            : { promptQueueHold: snapshot.hold ?? null, modelSwitchQueuePositions: nextSwitchMeta },
        },
      ];
      const wireAdapter = wireAdapterFor(agent.id);
      const syncedPositions = Object.keys(seededSwitchPositions).length > 0 ? seededSwitchPositions : undefined;
      liveAdapter.syncQueueOrder(orderedIds);
      liveAdapter.syncSwitchPositions(syncedPositions);
      wireAdapter.syncQueueOrder(orderedIds);
      wireAdapter.syncSwitchPositions(syncedPositions);
      if (snapshot.active !== undefined && isQueueVisiblePrompt(snapshot.active)) {
        const running = promptFromSnapshot(snapshot.active, 'running');
        ops.push(...liveAdapter.seedPrompt(running));
        wireAdapter.syncPrompt(running);
      }
      for (const pending of snapshot.pending) {
        if (!isQueueVisiblePrompt(pending)) continue;
        const queued = promptFromSnapshot(pending, 'queued');
        ops.push(...liveAdapter.seedPrompt(queued));
        wireAdapter.syncPrompt(queued);
      }
      applyOps(agent.id, ops);
    }
  };

  const seedRunningTasks = (agentId?: string): void => {
    for (const agent of agents.list()) {
      if (agentId !== undefined && agent.id !== agentId) continue;
      const liveAdapter = liveAdapterFor(agent.id);
      for (const info of agent.accessor.get(IAgentTaskService)?.list(true) ?? []) {
        if (info.kind !== 'agent' || info.agentId === undefined || info.agentId === '') continue;
        applyOps(
          agent.id,
          liveAdapter.seedSubagentTask({
            taskId: info.taskId,
            agentId: info.agentId,
            name: info.collaborationTaskName,
            subagentName: info.profile,
            model: info.model,
            thinkingEffort: info.thinkingEffort,
            thinkingEffortExplicit: info.thinkingEffortExplicit,
            executorId: info.executorId,
            executorProtocol: info.executorProtocol,
            sourceRef: info.sourceRef,
            description: info.description,
            status: info.status,
            detached: info.detached ?? false,
            startedAt: info.startedAt,
          }),
        );
      }
    }
  };

  const processEvent = (agentId: string, event: TranscriptWireRecord): void => {
    if (event.type === 'context.spliced') return;
    if (event.type === 'prompt.steer_accepted' || event.type === 'prompt.enqueued') {
      const facts = wireAdapterFor(agentId).add(event);
      applyFacts(agentId, facts);
      for (const fact of facts) for (const op of fact.operations) {
        if (op.op === 'prompt.upsert') liveAdapterFor(agentId).syncPrompt(op.prompt);
      }
      liveAdapterFor(agentId).syncQueueOrder(wireAdapterFor(agentId).queueOrder());
      liveAdapterFor(agentId).syncSwitchPositions(wireAdapterFor(agentId).switchPositions());
      return;
    }
    const promptId = event['promptId'];
    const prompt = typeof promptId === 'string' ? store.getAgent(agentId)?.getPrompt(promptId) : undefined;
    if (event.type === 'prompt.launch_committed') {
      if (prompt?.originKind === 'cron_job') {
        const ops = liveAdapterFor(agentId).seedPrompt({ ...prompt, status: 'running', queuePosition: undefined });
        applyOps(agentId, ops);
        for (const op of ops) if (op.op === 'prompt.upsert') wireAdapterFor(agentId).syncPrompt(op.prompt);
        wireAdapterFor(agentId).syncQueueOrder(liveAdapterFor(agentId).queueOrder());
        wireAdapterFor(agentId).syncSwitchPositions(liveAdapterFor(agentId).switchPositions());
        return;
      }
      if (typeof promptId === 'string') {
        const ops = liveAdapterFor(agentId).dropQueueSlot(promptId);
        applyOps(agentId, ops);
        for (const op of ops) if (op.op === 'prompt.upsert') wireAdapterFor(agentId).syncPrompt(op.prompt);
        wireAdapterFor(agentId).syncQueueOrder(liveAdapterFor(agentId).queueOrder());
        wireAdapterFor(agentId).syncSwitchPositions(liveAdapterFor(agentId).switchPositions());
        return;
      }
    }
    const liveOwned =
      (event.type.startsWith('prompt.') && !event.type.startsWith('prompt.model_switch_') && event.type !== 'prompt.outcome_committed') ||
      event.type === 'subagent.spawned' ||
      event.type === 'subagent.started' ||
      event.type === 'subagent.completed' ||
      event.type === 'subagent.failed' ||
      event.type === 'subagent.suspended';
    const normalizeWireRecord =
      !liveOwned && (event.type.startsWith('full_compaction.') || event.type === 'context.apply_compaction');
    const serializer = normalizeWireRecord ? event['serialize'] : undefined;
    const wireRecord =
      typeof serializer === 'function'
        ? (serializer.call(event) as TranscriptWireRecord)
        : event;
    const identity = liveOwned ? undefined : transcriptWireFactId(wireRecord);
    if (identity !== undefined && reducerFor(agentId).hasAcceptedDurableFact(identity)) return;
    const wireFacts = liveOwned ? [] : wireAdapterFor(agentId).add(wireRecord);
    if (event.type === 'context.clear') {
      const ids = (store.getAgent(agentId)?.getItems() ?? []).flatMap((item) =>
        item.kind === 'turn' ? [item.turnId]
          : item.kind === 'marker' && item.marker === 'message.delivery' ? [item.markerId] : [],
      );
      if (ids.length > 0) applyOps(agentId, [{ op: 'items.remove', ids }]);
    }
    applyFacts(agentId, wireFacts);
    if (
      event.type === 'prompt.outcome_committed' ||
      event.type === 'agent.model_switch' ||
      event.type.startsWith('prompt.model_switch_')
    ) {
      for (const fact of wireFacts) for (const op of fact.operations) {
        if (op.op === 'prompt.upsert') liveAdapterFor(agentId).syncPrompt(op.prompt);
      }
      liveAdapterFor(agentId).syncQueueOrder(wireAdapterFor(agentId).queueOrder());
      liveAdapterFor(agentId).syncSwitchPositions(wireAdapterFor(agentId).switchPositions());
      if (event.type === 'prompt.outcome_committed') return;
    }
    if (event.type === 'prompt.moved') seedPrompts(agentId);
    if (
      event.type.startsWith('compaction.') ||
      event.type.startsWith('full_compaction.') ||
      event.type === 'task.started' ||
      event.type === 'task.terminated' ||
      (event.type === 'task.notified' && wireAdapterFor(agentId).hasTaskNotification(event)) ||
      event.type === 'tools.update_store' ||
      event.type === 'goal.create' ||
      event.type === 'goal.update' ||
      event.type === 'goal.clear' ||
      event.type === 'plan_mode.enter' ||
      event.type === 'plan_mode.exit' ||
      event.type === 'plan_mode.cancel' ||
      event.type === 'plan.revision' ||
      event.type === 'interaction.request' ||
      event.type === 'interaction.resolved' ||
      event.type === 'permission.set_mode' ||
      event.type === 'turn.step.retrying' ||
      event.type === 'turn.cancel' ||
      event.type === 'branch.base' ||
      event.type === 'agent_message.delivered' ||
      (event.type === 'executor.runtime.update' && event['kind'] === 'usage')
    ) {
      return;
    }
    const liveOps = liveAdapterFor(agentId).map(event as unknown as LiveAdapterBusEvent);
    const wireEndedTurn = event.type === 'turn.ended' && wireFacts.some((fact) =>
      fact.operations.some((op) => op.op === 'turn.upsert'),
    );
    applyOps(agentId, wireEndedTurn ? liveOps.filter((op) => op.op !== 'turn.upsert') : liveOps);
    if (event.type.startsWith('prompt.')) {
      for (const op of liveOps) if (op.op === 'prompt.upsert') wireAdapterFor(agentId).syncPrompt(op.prompt);
      wireAdapterFor(agentId).syncQueueOrder(liveAdapterFor(agentId).queueOrder());
      wireAdapterFor(agentId).syncSwitchPositions(liveAdapterFor(agentId).switchPositions());
    }
  };

  const republishAgentStatus = (handle: IAgentScopeHandle | undefined): void => {
    if (handle === undefined) return;
    handle.accessor.get(IAgentProfileService)?.republishStatus();
    try {
      const mode = handle.accessor.get(IAgentPermissionModeService)?.mode;
      if (mode !== undefined) {
        applyOps(handle.id, [{ op: 'meta.merge', meta: { agent: { permission: mode } } }]);
      }
    } catch {}
  };

  const finishReplay = (agentId: string, state?: TranscriptReplayState): void => {
    if (state !== undefined) {
      wireAdapterFor(agentId).restore(state.adapter);
      reducerFor(agentId).restore(state.acceptedDurableFacts);
      applyOps(agentId, wireAdapterFor(agentId).activeCompactionOperations());
    }
    replayingAgents.delete(agentId);
    const buffered = bufferedEvents.get(agentId) ?? [];
    bufferedEvents.delete(agentId);
    for (const event of buffered) processEvent(agentId, event);
    republishAgentStatus(agents.get(agentId));
  };

  const subscribeAgent = (handle: IAgentScopeHandle, replay: boolean): void => {
    if (subscribedAgents.has(handle.id)) return;
    subscribedAgents.add(handle.id);
    if (replay) {
      replayingAgents.add(handle.id);
      bufferedEvents.set(handle.id, []);
    }
    liveAdapterFor(handle.id);
    store.ensureAgent(handle.id, { agentId: handle.id });
    const bus = handle.accessor.get(IEventBus);
    const busD = bus.subscribe((event) => {
      if (event.type === 'agent.tool_lock_changed' || event.type === 'agent.branch_sealed') {
        const metadata = session.accessor.get(ISessionMetadata);
        const meta = metadata.peekAgent?.(handle.id) ?? metadata.snapshot().agents?.[handle.id];
        if (meta !== undefined) store.describeAgent(descriptorFromMeta(handle.id, meta));
      }
      const record = event as unknown as TranscriptWireRecord;
      if (replayingAgents.has(handle.id)) {
        bufferedEvents.get(handle.id)?.push(record);
        return;
      }
      processEvent(handle.id, record);
    });
    const list = agentDisposables.get(handle.id) ?? [];
    list.push(busD);
    agentDisposables.set(handle.id, list);
    if (!replay) republishAgentStatus(handle);
  };

  const interactionAgentId = (interaction: Interaction): string => {
    const payloadAgent = (interaction.payload as { agentId?: unknown }).agentId;
    return (
      interaction.origin.agentId ??
      (typeof payloadAgent === 'string' ? payloadAgent : undefined) ??
      MAIN_AGENT_ID
    );
  };

  const announceInteraction = (interaction: Interaction): void => {
    if (interaction.kind !== 'approval' && interaction.kind !== 'question') return;
    const agentId = interactionAgentId(interaction);
    interactionAgents.set(interaction.id, agentId);
    const request: LiveAdapterInteraction = {
      id: interaction.id,
      kind: interaction.kind,
      payload: interaction.payload,
      origin: interaction.origin,
      createdAt: interaction.createdAt,
    };
    for (const target of agentId === MAIN_AGENT_ID ? [agentId] : [agentId, MAIN_AGENT_ID]) {
      applyOps(target, liveAdapterFor(target).mapInteractionRequested(request));
    }
  };

  const refreshDescriptors = (): void => {
    void session.accessor
      .get(ISessionMetadata)
      .read()
      .then((meta) => {
        for (const agentId of liveAdapters.keys()) {
          store.describeAgent(descriptorFromMeta(agentId, meta.agents?.[agentId]));
        }
      })
      .catch(() => {
      });
  };

  for (const handle of agents.list()) subscribeAgent(handle, bufferDuringReplay);
  disposables.push(
    agents.onDidCreate((handle) => {
      subscribeAgent(handle, false);
      seededAgents.add(handle.id);
      refreshDescriptors();
    }),
    agents.onDidDispose(async (agentId) => {
      for (const d of agentDisposables.get(agentId) ?? []) await d.dispose();
      agentDisposables.delete(agentId);
      subscribedAgents.delete(agentId);
      liveAdapters.delete(agentId);
      reducers.delete(agentId);
      wireAdapters.delete(agentId);
      replayingAgents.delete(agentId);
      bufferedEvents.delete(agentId);
      store.markDisposed(agentId, new Date().toISOString());
    }),
  );

  for (const pending of interactions.listPending()) {
    if (pending.kind !== 'approval' && pending.kind !== 'question') continue;
    if (knownInteractions.has(pending.id)) continue;
    knownInteractions.add(pending.id);
    interactionAgents.set(pending.id, interactionAgentId(pending));
    unseeded.set(pending.id, pending);
  }
  const seedPendingInteractions = (agentId?: string): void => {
    if (agentId === undefined) seededAll = true;
    else seededAgents.add(agentId);
    for (const [id, interaction] of unseeded) {
      if (agentId !== undefined && interactionAgents.get(id) !== agentId) continue;
      unseeded.delete(id);
      announceInteraction(interaction);
      const early = earlyResolves.get(id);
      if (early === undefined) continue;
      interactionAgents.delete(id);
      earlyResolves.delete(id);
      for (const target of
        early.agentId === MAIN_AGENT_ID ? [early.agentId] : [early.agentId, MAIN_AGENT_ID]) {
        const liveAdapter = liveAdapters.get(target);
        if (liveAdapter !== undefined) {
          applyOps(target, liveAdapter.mapInteractionResolved(id, early.response));
        }
      }
    }
    for (const pending of interactions.listPending()) {
      if (knownInteractions.has(pending.id)) continue;
      if (agentId !== undefined && interactionAgentId(pending) !== agentId) continue;
      knownInteractions.add(pending.id);
      announceInteraction(pending);
    }
  };
  disposables.push(
    interactions.onDidChangePending(() => {
      for (const pending of interactions.listPending()) {
        if (knownInteractions.has(pending.id)) continue;
        const agentId = interactionAgentId(pending);
        knownInteractions.add(pending.id);
        if (!isSeeded(agentId)) {
          interactionAgents.set(pending.id, agentId);
          unseeded.set(pending.id, pending);
          continue;
        }
        announceInteraction(pending);
      }
    }),
    interactions.onDidResolve(({ id, response }) => {
      knownInteractions.delete(id);
      const agentId = interactionAgents.get(id);
      if (agentId === undefined) return;
      interactionAgents.delete(id);
      if (unseeded.has(id)) {
        earlyResolves.set(id, { agentId, response });
        return;
      }
      for (const target of agentId === MAIN_AGENT_ID ? [agentId] : [agentId, MAIN_AGENT_ID]) {
        const liveAdapter = liveAdapters.get(target);
        if (liveAdapter !== undefined) {
          applyOps(target, liveAdapter.mapInteractionResolved(id, response));
        }
      }
    }),
  );

  refreshDescriptors();

  return {
    seedPendingInteractions,
    seedRunningTasks,
    seedPrompts,
    beginReplay: (agentId) => {
      if (!replayingAgents.has(agentId)) bufferedEvents.set(agentId, []);
      replayingAgents.add(agentId);
    },
    finishReplay,
    releaseDurableTurns: (agentId, turnIds, promptIds) => {
      wireAdapters.get(agentId)?.releaseDurableTurns(turnIds);
      liveAdapters.get(agentId)?.releaseDurableTurns(turnIds, promptIds);
    },
    dispose: async () => {
      for (const d of disposables) await d.dispose();
      for (const list of agentDisposables.values()) {
        for (const d of list) await d.dispose();
      }
      agentDisposables.clear();
      liveAdapters.clear();
      reducers.clear();
      wireAdapters.clear();
      replayingAgents.clear();
      bufferedEvents.clear();
      interactionAgents.clear();
      knownInteractions.clear();
      unseeded.clear();
      earlyResolves.clear();
    },
  };
}

function isQueueVisiblePrompt(snapshot: PromptSnapshot): boolean {
  const kind = snapshot.message.origin?.kind ?? 'user';
  return kind === 'user' || kind === 'cron_job';
}

function promptFromSnapshot(
  snapshot: PromptSnapshot,
  status: Extract<TranscriptPrompt['status'], 'running' | 'queued'>,
): TranscriptPrompt {
  const scheduling = snapshot as PromptSnapshot & {
    readonly appendTiming?: TranscriptPrompt['appendTiming'];
    readonly revision?: number;
  };
  return {
    promptId: snapshot.id,
    status,
    steerAccepted: snapshot.deliveryState === 'accepted' ? true : undefined,
    deliveryReason: snapshot.deliveryReason,
    runtimeControls: snapshot.execution === undefined ? undefined : {
      execution: snapshot.execution.execution,
      profile: snapshot.execution.profile,
      model: snapshot.execution.model,
      modelSwitchMode: snapshot.execution.modelSwitchMode,
      thinking: snapshot.execution.thinking,
      permissionMode: snapshot.execution.permissionMode,
      planGate: snapshot.execution.planGate,
      planMode: snapshot.execution.planMode,
    },
    originKind: snapshot.message.origin?.kind === 'cron_job' ? 'cron_job' : undefined,
    originDeliveryMode: snapshot.message.origin?.kind === 'cron_job'
      ? snapshot.message.origin.deliveryMode
      : undefined,
    userMessageId: snapshot.userMessageId,
    content: projectPromptContentParts(snapshot.message.content),
    createdAt: snapshot.createdAt,
    queuePosition: snapshot.queueIndex,
    appendTiming: scheduling.appendTiming,
    revision: scheduling.revision,
  };
}

export function descriptorFromMeta(agentId: string, meta: AgentMeta | undefined): AgentDescriptor {
  const parentAgentId = subagentParentAgentId(meta);
  const delegator =
    meta?.delegator ??
    (parentAgentId === undefined ? undefined : { kind: 'agent' as const, agentId: parentAgentId });
  const userLabel = subagentUserLabel(meta);
  const type = meta?.type ?? (agentId === MAIN_AGENT_ID ? 'main' : 'sub');
  const labels = meta?.labels;
  const isBranch = labels?.['branch'] === 'true' ? true : undefined;
  const rawSeed = labels?.['branchSeed'];
  const branchSeed = rawSeed === 'fresh' || rawSeed === 'compact' || rawSeed === 'verbatim' ? rawSeed : undefined;
  const rawInitiator = labels?.['branchInitiator'];
  const branchInitiator = rawInitiator === 'user' || rawInitiator === 'agent' ? rawInitiator : undefined;
  const toolsLocked = labels?.['toolsLocked'] === 'true' ? true : labels?.['toolsLocked'] === 'false' ? false : undefined;
  const branchSealed = labels?.['branchSealed'] === 'true' ? true : undefined;
  const rawBaseTurn = labels?.['branchBaseTurnId'];
  const parsedBaseTurn = rawBaseTurn !== undefined && /^\d+$/.test(rawBaseTurn) ? Number(rawBaseTurn) : undefined;
  const branchBaseTurnId = parsedBaseTurn !== undefined && Number.isSafeInteger(parsedBaseTurn) ? parsedBaseTurn : undefined;
  const rawBaseMessageId = labels?.['branchBaseMessageId'];
  const branchBaseMessageId = typeof rawBaseMessageId === 'string' && rawBaseMessageId.length > 0 ? rawBaseMessageId : undefined;
  return {
    agentId,
    createdAt: meta?.createdAt === undefined ? undefined : new Date(meta.createdAt).toISOString(),
    type,
    parentAgentId,
    delegator,
    label:
      type === 'sub' || isBranch === true
        ? resolveSubagentDisplayName(userLabel, meta?.displayName, agentId)
        : undefined,
    name: labels?.['collaborationTaskName'],
    branchTitle: isBranch ? meta?.userLabel ?? labels?.['branchTitle'] ?? meta?.displayName : undefined,
    isBranch,
    branchSeed,
    branchInitiator,
    toolsLocked,
    branchSealed,
    branchBaseTurnId,
    branchBaseMessageId,
  };
}
