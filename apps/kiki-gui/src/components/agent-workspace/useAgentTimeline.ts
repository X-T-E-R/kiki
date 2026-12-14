import React, { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';

import {
  createViewState,
  interactiveInputRemainingMs,
  MAIN_AGENT_ID,
  sessionAgentForest,
  type AgentForest,
  type AgentTreeNode,
  type Block,
  type SessionController,
  type SessionViewState,
  type SubagentBlock,
} from '@kiki/session-core/session';

import { useLocation } from 'react-router-dom';
import { useI18n } from '../../i18n';
import { parsePlaceRoute } from '../../lib/placeRoutes';
import { isConversationBranchNode } from '../agent-panel/branchModel';
import type { PlanReviewResponse } from '../Interactions';
import { blockIdForMessage, locateInTimeline, locateSpawnTarget, normalizeTurnId } from '../../lib/timelineLocate';
import { pushToast } from '../../lib/toasts';
import { useTimelineNavigation } from '../../lib/useTimelineNavigation';

const emptyView = createViewState('');
const noopSubscribe = () => () => {};

function hasUrgentAppendedBlock(prevBlocks: readonly Block[], nextBlocks: readonly Block[]): boolean {
  if (nextBlocks.length <= prevBlocks.length) return false;
  for (let index = prevBlocks.length; index < nextBlocks.length; index += 1) {
    const kind = nextBlocks[index]?.kind;
    if (kind === 'user' || kind === 'approval' || kind === 'question') return true;
  }
  return false;
}

/**
 * Pure streaming delta updates (token appends, tool progress, thinking chunks)
 * can render inside a low-priority React transition while the user is actively
 * typing so keystrokes and IME preedits interrupt transcript work. Interactive
 * or structural transitions (busy/load changes, approvals/questions, user send,
 * queued prompts, resync) always commit synchronously.
 */
export function isDeferrableStreamUpdate(prev: SessionViewState, next: SessionViewState): boolean {
  if (
    prev.sessionId !== next.sessionId
    || prev.loaded !== next.loaded
    || prev.transcriptReady !== next.transcriptReady
    || prev.busy !== next.busy
    || prev.pendingInteraction !== next.pendingInteraction
    || prev.resyncing !== next.resyncing
    || prev.resyncFailed !== next.resyncFailed
    || prev.loadError !== next.loadError
    || prev.queuedPromptIds !== next.queuedPromptIds
    || prev.queuedPromptMeta !== next.queuedPromptMeta
    || prev.promptQueueHold !== next.promptQueueHold
    || prev.abortablePromptId !== next.abortablePromptId
    || prev.abortableTurnId !== next.abortableTurnId
    || prev.session?.id !== next.session?.id
    || prev.session?.main_turn_active !== next.session?.main_turn_active
  ) {
    return false;
  }
  return !hasUrgentAppendedBlock(prev.blocks, next.blocks);
}

/**
 * Subscribe to a `SessionController` snapshot with interruptible concurrent
 * transitions for pure streaming deltas during active typing, while preserving
 * immediate synchronous commits for idle updates and interactive state changes.
 */
function useInterruptibleSessionState(
  subscribe: (listener: () => void) => () => void,
  getSnapshot: () => SessionViewState,
): SessionViewState {
  const [storeState, setStoreState] = useState<{
    readonly getSnapshot: () => SessionViewState;
    readonly value: SessionViewState;
  }>(() => ({ getSnapshot, value: getSnapshot() }));

  let value = storeState.value;
  if (storeState.getSnapshot !== getSnapshot) {
    const fresh = getSnapshot();
    value = fresh;
    setStoreState({ getSnapshot, value: fresh });
  }

  const committedRef = useRef(value);
  committedRef.current = value;

  useLayoutEffect(() => {
    const commitNext = (next: SessionViewState) => {
      setStoreState((prev) =>
        Object.is(prev.value, next) && prev.getSnapshot === getSnapshot
          ? prev
          : { getSnapshot, value: next },
      );
    };
    commitNext(getSnapshot());
    return subscribe(() => {
      const next = getSnapshot();
      if (interactiveInputRemainingMs() > 0 && isDeferrableStreamUpdate(committedRef.current, next)) {
        React.startTransition(() => {
          commitNext(next);
        });
      } else {
        commitNext(next);
      }
    });
  }, [subscribe, getSnapshot]);

  return value;
}

/** Pending approvals plus unanswered questions among an agent's blocks. */
export function countPendingInteractions(blocks: readonly Block[]): number {
  let count = 0;
  for (const block of blocks) {
    if (
      (block.kind === 'approval' && block.resolution === undefined) ||
      (block.kind === 'question' && block.outcome === undefined)
    ) {
      count += 1;
    }
  }
  return count;
}

export interface AgentTimelineActions {
  readonly loadOlder: (signal?: AbortSignal) => Promise<boolean>;
  readonly retryLoad: (() => void) | undefined;
  readonly resolveApproval: (
    approvalId: string,
    decision: 'approved' | 'rejected' | 'cancelled',
    scope?: 'session',
    selectedOptionId?: string,
    review?: PlanReviewResponse,
  ) => Promise<void>;
  readonly answerQuestion: (
    questionId: string,
    answers: Parameters<SessionController['answerQuestion']>[1],
  ) => Promise<void>;
  readonly dismissQuestion: (questionId: string) => Promise<void>;
  /**
   * Abort a queued prompt. Resolves `true` when aborted, `false` when already
   * started/removed from the queue, or `undefined` when the request failed
   * (with an error toast already emitted).
   */
  readonly cancelQueued: (promptId: string) => Promise<boolean | undefined>;
  readonly revealLatest: () => void;
  readonly jumpToSpawn: (() => void) | undefined;
}

export interface UseAgentTimelineOptions {
  readonly visible: boolean;
  readonly grade?: 'turn' | 'delta';
  readonly sessionId?: string;
  readonly sessionState?: SessionViewState;
  readonly forest?: AgentForest;
}

export interface AgentTimelineResult {
  readonly state: SessionViewState;
  readonly actions: AgentTimelineActions;
  readonly hasBranchAnchor: boolean;
  readonly pendingInteractionCount: number;
}

/**
 * Shared timeline state, demand lease, pending-interaction count, and row
 * actions for any agent — `main` included.
 */
export function agentContinuationAvailable(input: {
  readonly controller: SessionController | null;
  readonly node: AgentTreeNode | undefined;
  readonly subagent: SubagentBlock | undefined;
  readonly state: Pick<SessionViewState, 'blocks' | 'model' | 'historyCoverageKind' | 'transcriptReady'>;
}): boolean {
  if (input.controller === null) return input.node !== undefined || input.subagent !== undefined;
  const status = input.node?.status ?? input.subagent?.status;
  if (status !== undefined && status !== 'unknown') return true;
  if (input.state.blocks.length > 0 || input.state.model !== undefined) return true;
  if (typeof input.controller.retainAgentView === 'function' && !input.state.transcriptReady) return false;
  return input.state.historyCoverageKind === 'full';
}

/** The spawning card and its stop task live on the parent, not necessarily main. */
export function useParentAgentState(
  controller: SessionController | null, parentId: string, session: SessionViewState, visible: boolean,
): SessionViewState {
  const nested = visible && parentId !== MAIN_AGENT_ID && controller !== null;
  const lease = useId();
  const subscribe = useCallback((listener: () => void) => nested
    ? controller.subscribeAgent(parentId, listener) : noopSubscribe(), [controller, nested, parentId]);
  const read = useCallback(() => nested ? controller.getAgentState(parentId) : session, [controller, nested, parentId, session]);
  useLayoutEffect(() => {
    if (!nested || typeof controller.retainAgentView !== 'function') return;
    const viewId = `workspace:${session.sessionId}:${parentId}:${lease}:parent`;
    controller.retainAgentView(viewId, parentId, 'turn');
    return () => { controller.releaseAgentView?.(viewId); };
  }, [controller, lease, nested, parentId, session.sessionId]);
  return React.useSyncExternalStore(subscribe, read);
}

export function useAgentTimeline(
  controller: SessionController | null,
  agentId: string,
  options: UseAgentTimelineOptions,
): AgentTimelineResult {
  const { visible, grade = 'delta', sessionId: explicitSessionId, sessionState: explicitSessionState, forest: explicitForest } = options;
  const { pathname } = useLocation();
  const { t } = useI18n();
  const navigateTimeline = useTimelineNavigation();

  const subscribeAgent = useCallback(
    (listener: () => void) => {
      if (controller === null || !visible) return noopSubscribe();
      if (typeof controller.subscribeAgent === 'function') {
        return controller.subscribeAgent(agentId, listener);
      }
      if (agentId === MAIN_AGENT_ID && typeof controller.subscribe === 'function') {
        return controller.subscribe(listener);
      }
      return noopSubscribe();
    },
    [controller, agentId, visible],
  );
  const getAgentSnapshot = useCallback((): SessionViewState => {
    if (controller === null) return emptyView;
    if (typeof controller.getAgentState === 'function') {
      return controller.getAgentState(agentId);
    }
    if (agentId === MAIN_AGENT_ID && typeof controller.getState === 'function') {
      return controller.getState();
    }
    return emptyView;
  }, [controller, agentId]);
  const agentLiveState = useInterruptibleSessionState(subscribeAgent, getAgentSnapshot);

  const subscribeShell = useCallback(
    (listener: () => void) => {
      if (
        controller === null ||
        agentId === MAIN_AGENT_ID ||
        explicitSessionState !== undefined ||
        !visible ||
        typeof controller.subscribe !== 'function'
      ) {
        return noopSubscribe();
      }
      return controller.subscribe(listener);
    },
    [controller, agentId, explicitSessionState, visible],
  );
  const getShellSnapshot = useCallback((): SessionViewState => {
    if (explicitSessionState !== undefined) return explicitSessionState;
    if (controller !== null && typeof controller.getState === 'function') {
      return controller.getState();
    }
    return emptyView;
  }, [controller, explicitSessionState]);
  const subscribedShellState = useInterruptibleSessionState(subscribeShell, getShellSnapshot);
  const shellState = explicitSessionState ?? (agentId === MAIN_AGENT_ID ? agentLiveState : subscribedShellState);

  const sessionId = explicitSessionId ?? controller?.sessionId ?? shellState.session?.id ?? shellState.sessionId;

  // Demand lease for non-main agents: held per hook instance so the routed
  // page and a preview tab showing the same agent never release each other's
  // demand, lowered to `off` when hidden in one step. Main's lease comes from
  // focus (`controller.setFocusedAgent`) so no second main lease is added.
  const leaseId = useId();
  const viewId = grade === 'turn' ? `session-rail-focus:${leaseId}` : `workspace:${sessionId}:${agentId}:${leaseId}`;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  useLayoutEffect(() => {
    if (agentId === MAIN_AGENT_ID || controller === null || typeof controller.retainAgentView !== 'function') return;
    controller.retainAgentView(viewId, agentId, visibleRef.current ? grade : 'off');
    return () => { controller.releaseAgentView?.(viewId); };
  }, [controller, viewId, agentId, grade]);
  useLayoutEffect(() => {
    if (agentId === MAIN_AGENT_ID || controller === null || typeof controller.updateAgentView !== 'function') return;
    controller.updateAgentView(viewId, visible ? grade : 'off');
  }, [controller, viewId, agentId, visible, grade]);

  const resolvedForest = useMemo(
    () => explicitForest ?? controller?.getForest() ?? sessionAgentForest(shellState),
    [explicitForest, controller, shellState],
  );
  const selectedNode = resolvedForest.byId[agentId];
  const selectedSubagent = useMemo(
    () =>
      agentId === MAIN_AGENT_ID
        ? undefined
        : shellState.blocks.find(
            (block): block is SubagentBlock =>
              block.kind === 'subagent' && block.subagentId === agentId,
          ),
    [agentId, shellState.blocks],
  );
  const agentReadUnavailable = useMemo(() => {
    if (agentId === MAIN_AGENT_ID || controller === null || !agentLiveState.transcriptReady) return false;
    return !agentContinuationAvailable({
      controller,
      node: selectedNode,
      subagent: selectedSubagent,
      state: agentLiveState,
    });
  }, [
    agentId,
    controller,
    selectedNode,
    selectedSubagent,
    agentLiveState.blocks,
    agentLiveState.model,
    agentLiveState.historyCoverageKind,
    agentLiveState.transcriptReady,
  ]);

  const loadError =
    agentId === MAIN_AGENT_ID
      ? agentLiveState.loadError
      : shellState.loadError ??
        (agentReadUnavailable
          ? t('subagent.name.unreported', { id: agentId })
          : !agentLiveState.transcriptReady && shellState.resyncFailed
            ? shellState.resyncError?.message
            : undefined);

  const shellSession = shellState.session;
  const shellResyncing = shellState.resyncing;
  const shellResyncFailed = shellState.resyncFailed;
  const shellResyncError = shellState.resyncError;

  const state = useMemo<SessionViewState>(() => {
    if (agentId === MAIN_AGENT_ID) return agentLiveState;
    return {
      ...agentLiveState,
      session: shellSession,
      loadError,
      resyncing: shellResyncing,
      resyncFailed: shellResyncFailed,
      resyncError: shellResyncError,
    };
  }, [
    agentId,
    agentLiveState,
    shellSession,
    loadError,
    shellResyncing,
    shellResyncFailed,
    shellResyncError,
  ]);

  const pendingInteractionCount = useMemo(
    () => countPendingInteractions(agentLiveState.blocks),
    [agentLiveState.blocks],
  );

  const loadOlder = useCallback(
    (signal?: AbortSignal): Promise<boolean> =>
      controller?.loadOlderMessages(agentId, signal) ?? Promise.resolve(false),
    [controller, agentId],
  );
  const retryLoad = useMemo(
    () => (controller === null ? undefined : () => { void controller.retryOpen(); }),
    [controller],
  );
  const resolveApproval = useCallback(
    (
      approvalId: string,
      decision: 'approved' | 'rejected' | 'cancelled',
      scope?: 'session',
      selectedOptionId?: string,
      review?: PlanReviewResponse,
    ): Promise<void> =>
      controller?.resolveApproval(approvalId, decision, scope, selectedOptionId, review) ??
      Promise.resolve(),
    [controller],
  );
  const answerQuestion = useCallback(
    (
      questionId: string,
      answers: Parameters<SessionController['answerQuestion']>[1],
    ): Promise<void> =>
      controller?.answerQuestion(questionId, answers) ?? Promise.resolve(),
    [controller],
  );
  const dismissQuestion = useCallback(
    (questionId: string): Promise<void> =>
      controller?.dismissQuestion(questionId) ?? Promise.resolve(),
    [controller],
  );
  const cancelQueued = useCallback(
    async (promptId: string): Promise<boolean | undefined> => {
      if (controller === null) return false;
      const abort =
        agentId === MAIN_AGENT_ID
          ? controller.abortPrompt(promptId)
          : controller.abortPrompt(promptId, agentId);
      try {
        const aborted = await abort;
        return aborted !== false;
      } catch (error: unknown) {
        pushToast({
          tone: 'error',
          text: t('sv.cancelQueuedFailed', {
            detail: error instanceof Error ? error.message : String(error),
          }),
        });
        return undefined;
      }
    },
    [controller, agentId, t],
  );
  const revealLatest = useCallback(() => {
    if (!sessionId) return;
    void locateInTimeline({ kind: 'latest' }, { sessionId, agentId, notify: false });
  }, [sessionId, agentId]);

  const marker = useMemo(() => agentId === MAIN_AGENT_ID ? undefined : agentLiveState.blocks
    .find((block) => block.kind === 'notice' && block.branchBase !== undefined), [agentId, agentLiveState.blocks]);
  const base = marker?.kind === 'notice' ? marker.branchBase : undefined;
  const parentAgentId = selectedNode?.parentAgentId ?? base?.sourceAgentId ?? selectedSubagent?.parentAgentId ?? MAIN_AGENT_ID;
  const isBranch = isConversationBranchNode(selectedNode) || selectedNode?.branchSeed !== undefined || base !== undefined;
  const messageId = selectedNode?.branchBaseMessageId;
  const turnId = selectedNode?.branchBaseTurnId ?? base?.baseTurnId;
  const mainBlocks = messageId && parentAgentId === MAIN_AGENT_ID ? shellState.blocks : undefined;
  const hasBranchAnchor = !!messageId || turnId !== undefined || selectedSubagent !== undefined;
  const hasAnchor = !isBranch || hasBranchAnchor;
  const jumpToSpawn = useMemo(() => {
    if (agentId === MAIN_AGENT_ID || !sessionId || !hasAnchor) return undefined;
    return () => {
      const spawn = locateSpawnTarget(sessionId, agentId, parentAgentId);
      const blockId = messageId ? blockIdForMessage(mainBlocks ?? controller?.getAgentState(parentAgentId).blocks ?? [], messageId) : undefined;
      const target = blockId !== undefined ? { kind: 'block' as const, blockId }
        : turnId !== undefined ? { kind: 'turn' as const, turnId: normalizeTurnId(turnId) }
        : messageId ? { kind: 'block' as const, blockId: messageId } : spawn.target;
      navigateTimeline(target, { ...spawn.options, route: `${parsePlaceRoute(pathname)?.prefix ?? ''}${spawn.route}` });
    };
  }, [agentId, sessionId, hasAnchor, messageId, turnId, parentAgentId, mainBlocks, controller, navigateTimeline, pathname]);

  const actions = useMemo<AgentTimelineActions>(
    () => ({
      loadOlder,
      retryLoad,
      resolveApproval,
      answerQuestion,
      dismissQuestion,
      cancelQueued,
      revealLatest,
      jumpToSpawn,
    }),
    [
      loadOlder,
      retryLoad,
      resolveApproval,
      answerQuestion,
      dismissQuestion,
      cancelQueued,
      revealLatest,
      jumpToSpawn,
    ],
  );

  return { state, actions, hasBranchAnchor, pendingInteractionCount };
}
