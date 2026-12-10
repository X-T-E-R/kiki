import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { getReadingSnapshot, timelineSnapshotKey } from '../../lib/navViewState';
import { locateInTimeline, normalizeTurnId } from '../../lib/timelineLocate';
import { useNavVisitId } from '../../lib/useNavSnapshot';
import { registerTurnLocateHint } from '../Transcript';

export function useRouteTimelineLocator(sessionId: string | undefined, agentId = 'main'): void {
  const location = useLocation();
  const navVisitId = useNavVisitId();
  // Deep-link locators: /s/{id}?turn=N (search hits, the /usage drilldown)
  // and ?block={blockId} go through the timeline's one locate entry, which
  // pages older history in, opens folds, and says so when the place is gone.
  const locatorParams = new URLSearchParams(location.search);
  const turnLocator = locatorParams.get('turn');
  const stepLocator = locatorParams.get('step');
  const queryLocator = locatorParams.get('q');
  const blockLocator = locatorParams.get('block');
  const interactionLocator = locatorParams.get('interaction');
  useEffect(() => {
    if (!sessionId || (turnLocator === null && blockLocator === null && interactionLocator === null)) return;
    // Returning to a visit with an old ?turn/?block URL restores where the
    // reader actually was; the URL's first-entry target must not re-claim it.
    if (navVisitId !== null &&
      getReadingSnapshot(navVisitId, timelineSnapshotKey(sessionId, agentId)) !== undefined) return;
    const target = interactionLocator !== null
      ? { kind: 'interaction' as const, id: interactionLocator }
      : blockLocator !== null ? { kind: 'block' as const, blockId: blockLocator }
        : { kind: 'turn' as const, turnId: normalizeTurnId(turnLocator!) };
    if (target.kind === 'turn' && (stepLocator !== null || queryLocator !== null)) {
      registerTurnLocateHint(sessionId, agentId, target.turnId, {
        stepId: stepLocator ?? undefined,
        query: queryLocator ?? undefined,
      });
    }
    const controller = new AbortController();
    void locateInTimeline(target, { sessionId, agentId, signal: controller.signal });
    return () => { controller.abort(); };
  }, [turnLocator, stepLocator, queryLocator, blockLocator, interactionLocator, sessionId, agentId, navVisitId, location.key]);
}
