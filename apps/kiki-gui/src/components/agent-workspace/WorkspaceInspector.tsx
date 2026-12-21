import { memo, useCallback, useMemo } from 'react';
import { useLocation } from 'react-router-dom';
import { agentPath, MAIN_AGENT_ID, type SessionController, type SessionViewState, type SubagentBlock } from '@kiki/session-core/session';
import { useTimelineNavigation } from '../../lib/useTimelineNavigation';
import { parsePlaceRoute } from '../../lib/placeRoutes';
import { pendingBlocks } from '../agent-panel/InspectorNow';
import { pendingId } from '../rail-variants/model';
import { RightRail, type RailProps } from '../RightRail';
import { useAgentTimeline, useParentAgentState } from './useAgentTimeline';

interface WorkspaceInspectorProps extends RailProps {
  controller: SessionController | null;
  surfaceAgentId: string;
  focusedAgentId?: string;
  sessionState: SessionViewState;
}

/** Keep the center's presentation state intact when the reader returns from a peek. */
export const WorkspaceInspector = memo(function WorkspaceInspector({
  controller, sessionState, surfaceAgentId, focusedAgentId, state, subagent, forest,
  sessionPending, onReviewPending, ...rail
}: WorkspaceInspectorProps) {
  const { sessionId } = sessionState;
  const { pathname } = useLocation();
  const navigateTimeline = useTimelineNavigation();
  const peeking = focusedAgentId !== undefined;
  const agentId = focusedAgentId ?? surfaceAgentId;
  const timeline = useAgentTimeline(peeking ? controller : null, agentId, {
    sessionId, visible: peeking, sessionState, forest, grade: 'turn',
  });
  const parentId = forest.byId[agentId]?.parentAgentId ?? MAIN_AGENT_ID;
  const parent = useParentAgentState(controller, parentId, sessionState, peeking && parentId !== surfaceAgentId);
  const parentBlocks = parentId === surfaceAgentId ? state.blocks : parent.blocks;
  const inspected = peeking ? timeline.state : state;
  const context = useMemo(() => peeking ? {
    agentId,
    block: parentBlocks.find((block): block is SubagentBlock => block.kind === 'subagent' && block.subagentId === agentId),
    pendingInteractionCount: timeline.pendingInteractionCount,
    onJumpToSpawn: timeline.actions.jumpToSpawn,
  } : subagent, [peeking, agentId, parentBlocks, timeline.pendingInteractionCount, timeline.actions.jumpToSpawn, subagent]);

  const pending = useMemo(() => {
    const all = sessionPending ?? pendingBlocks(sessionState.blocks);
    if (agentId === MAIN_AGENT_ID) return all;
    const items = new Map<string, (typeof all)[number]>();
    const include = (item: (typeof all)[number], owner: string) => {
      const origin = item.originAgentId ?? owner;
      if (origin !== agentId && !agentPath(forest, origin).some((node) => node.agentId === agentId)) return;
      const key = `${item.kind}:${pendingId(item)}`;
      if (!items.has(key)) items.set(key, item.originAgentId === undefined ? { ...item, originAgentId: origin } : item);
    };
    for (const item of all) include(item, MAIN_AGENT_ID);
    for (const item of pendingBlocks(inspected.blocks)) include(item, agentId);
    return [...items.values()];
  }, [agentId, sessionPending, sessionState.blocks, inspected.blocks, forest]);

  const review = useCallback((kind: 'approval' | 'question', id: string) => {
    const matches = (candidate: (typeof pending)[number]) => candidate.kind === kind && pendingId(candidate) === id;
    if (surfaceAgentId === MAIN_AGENT_ID && onReviewPending && sessionPending?.some(matches)) {
      onReviewPending(kind, id);
      return;
    }
    const item = pending.find(matches);
    if (item === undefined) return;
    const origin = item.originAgentId ?? agentId;
    const prefix = parsePlaceRoute(pathname)?.prefix ?? '';
    const base = `${prefix}/s/${encodeURIComponent(sessionId)}`;
    const route = origin === MAIN_AGENT_ID ? base : `${base}/agent/${encodeURIComponent(origin)}`;
    navigateTimeline({ kind: 'interaction', id }, { sessionId, agentId: origin, route });
  }, [agentId, navigateTimeline, onReviewPending, pathname, pending, sessionId, sessionPending, surfaceAgentId]);
  const selected = agentId === MAIN_AGENT_ID ? undefined : agentId;
  return (
    <RightRail {...rail} forest={forest} state={inspected} surfaceAgentId={surfaceAgentId}
      selectedAgentId={selected} taskOwnerAgentId={selected} subagent={context}
      sessionBlocks={sessionState.blocks} sessionPending={pending}
      onReviewPending={review} />
  );
});
