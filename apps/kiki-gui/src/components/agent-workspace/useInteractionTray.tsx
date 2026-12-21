import { useRef, useState, useMemo, useCallback, useEffect, type ReactNode, type ComponentProps } from 'react';
import { MAIN_AGENT_ID, type SessionController, type SessionViewState, type ApprovalBlock, type QuestionBlock, type AgentForest } from '@kiki/session-core/session';
import type { InteractionPlacement } from '../Interactions';
import { NeedsYouTray, type NeedsYouTrayHandle } from '../NeedsYouTray';
import { TranscriptDetailProvider } from '../transcriptDetail';
import type { AgentTimelineActions } from './useAgentTimeline';
import type { AgentWorkspaceTarget } from './useAgentWorkspaceCore';

const EMPTY_TRAY_ITEMS: readonly (ApprovalBlock | QuestionBlock)[] = [];
const EMPTY_TRAY_AGENT_NAMES: ReadonlyMap<string, string> = new Map();
const EMPTY_PENDING_REFS: readonly ({ readonly kind: 'approval'; readonly id: string } | { readonly kind: 'question'; readonly id: string })[] = [];
const INLINE_INTERACTION_PLACEMENT: InteractionPlacement = { inTray: false };

export function useInteractionTray({ sessionId, agentId }: AgentWorkspaceTarget, controller: SessionController | null,
  state: SessionViewState, forest: AgentForest | undefined, actions: AgentTimelineActions,
  { enabled, permissionMode, onChangePermissionMode: handlePermissionChange, onRequestBatchResolve: handleBatchResolve }:
    { enabled: boolean } & Pick<ComponentProps<typeof NeedsYouTray>, 'permissionMode' | 'onChangePermissionMode' | 'onRequestBatchResolve'>,
) {
  const trayRef = useRef<NeedsYouTrayHandle>(null);
  const prevTrayItemsRef = useRef<readonly (ApprovalBlock | QuestionBlock)[]>(EMPTY_TRAY_ITEMS);
  const trayItems = useMemo(() => {
    if (!enabled) {
      prevTrayItemsRef.current = EMPTY_TRAY_ITEMS;
      return EMPTY_TRAY_ITEMS;
    }
    let next: (ApprovalBlock | QuestionBlock)[] | undefined;
    for (const block of state.blocks) {
      if (
        ((block.kind === 'approval' && block.resolution === undefined) ||
          (block.kind === 'question' && block.outcome === undefined)) &&
        (agentId === MAIN_AGENT_ID || block.originAgentId === agentId)
      ) {
        (next ??= []).push(block);
      }
    }
    if (next === undefined) {
      prevTrayItemsRef.current = EMPTY_TRAY_ITEMS;
      return EMPTY_TRAY_ITEMS;
    }
    const prev = prevTrayItemsRef.current;
    if (prev.length === next.length && prev.every((item, index) => item === next[index])) {
      return prev;
    }
    prevTrayItemsRef.current = next;
    return next;
  }, [agentId, enabled, state.blocks]);
  const trayAgentNames = useMemo(() => {
    if (trayItems.length === 0 || forest === undefined) return EMPTY_TRAY_AGENT_NAMES;
    const names = new Map<string, string>();
    for (const item of trayItems) {
      const origin = item.originAgentId;
      if (origin === undefined || names.has(origin)) continue;
      const node = forest.byId[origin];
      if (node !== undefined) names.set(origin, node.label);
    }
    return names;
  }, [forest, trayItems]);
  // A Review action (rail, timeline record) takes the card over even with a
  // draft in it, then focuses the item once the tray has mounted.
  const [reviewRequest, setReviewRequest] = useState<{ readonly kind: 'approval' | 'question'; readonly id: string; readonly seq: number } | null>(null);
  const reviewPending = useCallback((kind: 'approval' | 'question', id: string) => {
    setReviewRequest((current) => ({ kind, id, seq: (current?.seq ?? 0) + 1 }));
  }, []);
  useEffect(() => {
    if (reviewRequest === null) return;
    const frame = requestAnimationFrame(() => { trayRef.current?.focusItem(reviewRequest.kind, reviewRequest.id); });
    return () => { cancelAnimationFrame(frame); };
  }, [reviewRequest]);
  const composerNeedsYou = useMemo(() => (
    trayItems.length === 0 ? undefined : {
      count: trayItems.length,
      takeOverSeq: reviewRequest?.seq,
      // The composer sits outside the timeline's detail provider; an approval
      // card needs one to know its display arrived whole and to read the rest.
      render: (footer: ReactNode) => (
        <TranscriptDetailProvider controller={controller ?? undefined} loads={state.detailLoads} contentRefs={state.contentRefs}
          sessionId={sessionId} agentId={agentId}>
        <NeedsYouTray
          ref={trayRef}
          placement="card"
          footer={footer}
          items={trayItems}
          agentNames={trayAgentNames}
          onResolveApproval={actions.resolveApproval}
          onAnswerQuestion={actions.answerQuestion}
          onDismissQuestion={actions.dismissQuestion}
          onRequestBatchResolve={handleBatchResolve}
          permissionMode={permissionMode}
          onChangePermissionMode={handlePermissionChange}
        />
        </TranscriptDetailProvider>
      ),
    }
  ), [trayItems, trayAgentNames, reviewRequest?.seq, actions.resolveApproval, actions.answerQuestion, actions.dismissQuestion, handleBatchResolve,
    agentId, controller, state.detailLoads, state.contentRefs, sessionId, permissionMode, handlePermissionChange]);
  const pendingInteractionRefs = useMemo(
    () => trayItems.length === 0 ? EMPTY_PENDING_REFS : [
      ...trayItems
        .filter((item): item is ApprovalBlock => item.kind === 'approval')
        .map((item) => ({ kind: 'approval' as const, id: item.request.approval_id })),
      ...trayItems
        .filter((item): item is QuestionBlock => item.kind === 'question')
        .map((item) => ({ kind: 'question' as const, id: item.request.question_id })),
    ],
    [trayItems],
  );
  const interactionPlacement = useMemo<InteractionPlacement>(
    () => enabled ? { inTray: true, onReview: reviewPending, pendingItems: pendingInteractionRefs } : INLINE_INTERACTION_PLACEMENT,
    [enabled, reviewPending, pendingInteractionRefs],
  );
  return { trayItems, composerNeedsYou, interactionPlacement, reviewPending };
}
