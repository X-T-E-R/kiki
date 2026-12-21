/**
 * Activity data for the sidebar. The separate Activity block is retired: its
 * facts now ride the session rows (live turn clock, queued prompts, running
 * background tasks, waiting-on-you tag) and the Running / Needs me filters.
 * This hook keeps the one data source those surfaces read.
 *
 * Data: the polled session list (busy / pending_interaction) plus
 * per-busy-session /tasks queries. Queue depth for an open session comes from
 * the same queuedPromptIds selector QueueStrip uses; REST /prompts is only
 * the fallback for busy sessions that are not currently mounted.
 */

import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { useQueries } from '@tanstack/react-query';

import type { Session } from '@kiki/protocol';
import type { SessionController } from '@kiki/session-core/session';

import { buildActivityModel, type ActivityEntry, type ActivityModel } from '@kiki/session-core/sessions';
import { useI18n } from '../i18n';
import { useDeferCatalogQueries } from '../lib/bootHydrationGate';
import { useConnection, useOptionalControllerRegistry } from '../state/connection';

const noopSubscribe = () => () => {};

const MAX_POLLED_BUSY_SESSIONS = 12;

export function activityPollInterval(busyCount: number): number {
  if (busyCount <= 2) return 5_000;
  if (busyCount <= 5) return 10_000;
  if (busyCount <= 10) return 15_000;
  return 30_000;
}

/**
 * `polling` false pauses the per-session prompt and task reads (the drawer
 * that shows them is closed); the model keeps building from the cached
 * answers, and the reads resume — at once, being stale — when it is true.
 */
export function useSessionActivity(sessions: readonly Session[], polling = true): {
  readonly model: ActivityModel;
  readonly byId: ReadonlyMap<string, ActivityEntry>;
  /**
   * Epoch ms a running main turn's clock counts from, or undefined. The
   * ticking belongs to whoever shows the number (`useElapsedSince`), so this
   * hook's owner — the whole session list — does not re-render every second
   * for as long as any session is working.
   */
  readonly anchorFor: (entry: ActivityEntry) => number | undefined;
} {
  const { client } = useConnection();
  const registry = useOptionalControllerRegistry();
  const deferCatalog = useDeferCatalogQueries();
  const activePolling = polling && !deferCatalog;
  const { t } = useI18n();
  const untitled = t('sidebar.untitled');
  const getLiveSnapshot = useCallback(() => {
    if (registry === null) return '';
    let snap = `${registry.snapshot()}:`;
    for (const controller of registry) {
      const controllerState = controller.getState();
      const runningTasks = controllerState.tasks.filter((task) => task.status === 'running');
      snap += `${controller.sessionId}=${controllerState.queuedPromptIds.length}:${runningTasks.map((task) => `${task.id}@${task.created_at}`).join(',')};`;
    }
    return snap;
  }, [registry]);

  const subscribeLiveState = useCallback(
    (listener: () => void) => {
      if (registry === null) return noopSubscribe();
      const controllerUnsubs = new Map<SessionController, () => void>();
      let lastSnap = getLiveSnapshot();

      const notifyIfChanged = () => {
        const nextSnap = getLiveSnapshot();
        if (nextSnap === lastSnap) return;
        lastSnap = nextSnap;
        listener();
      };

      const syncControllerSubscriptions = () => {
        const currentControllers = new Set<SessionController>();
        for (const controller of registry) {
          currentControllers.add(controller);
          if (!controllerUnsubs.has(controller)) {
            controllerUnsubs.set(controller, controller.subscribe(notifyIfChanged));
          }
        }
        for (const [controller, unsub] of controllerUnsubs) {
          if (!currentControllers.has(controller)) {
            unsub();
            controllerUnsubs.delete(controller);
          }
        }
      };

      syncControllerSubscriptions();

      const unsubRegistry = registry.subscribe(() => {
        syncControllerSubscriptions();
        notifyIfChanged();
      });

      return () => {
        unsubRegistry();
        for (const unsub of controllerUnsubs.values()) {
          unsub();
        }
        controllerUnsubs.clear();
      };
    },
    [registry, getLiveSnapshot],
  );

  const liveSnapshot = useSyncExternalStore(
    subscribeLiveState,
    getLiveSnapshot,
    () => '',
  );

  const busyIds = useMemo(
    () => sessions.filter((session) => session.busy).slice(0, MAX_POLLED_BUSY_SESSIONS).map((session) => session.id),
    [sessions],
  );
  const mountedSessionIds = useMemo(() => {
    const ids = new Set<string>();
    if (registry !== null) {
      for (const controller of registry) ids.add(controller.sessionId);
    }
    return ids;
    // Recompute when liveSnapshot reflects controller attach/detach.
  }, [registry, liveSnapshot]);
  // Keep the single-session cadence; spread requests when many turns are busy.
  const pollInterval = activityPollInterval(busyIds.length);
  const promptQueries = useQueries({
    queries: busyIds.map((sessionId) => ({
      queryKey: ['activity-prompts', sessionId],
      queryFn: () => client.listPrompts(sessionId, { observe: true }),
      refetchInterval: pollInterval,
      refetchOnWindowFocus: false,
      staleTime: pollInterval - 1_000,
      // Open sessions get live queue depth from the controller registry.
      enabled: activePolling && !mountedSessionIds.has(sessionId),
    })),
  });
  const taskQueries = useQueries({
    queries: busyIds.map((sessionId) => ({
      queryKey: ['activity-tasks', sessionId],
      queryFn: () => client.listTasks(sessionId, { status: 'running' }).then((data) => data.items),
      refetchInterval: pollInterval,
      refetchOnWindowFocus: false,
      staleTime: pollInterval - 1_000,
      // Open sessions already receive live task snapshots from their mounted controller.
      enabled: activePolling && !mountedSessionIds.has(sessionId),
    })),
  });

  const stablePromptDataRef = useRef<readonly unknown[]>([]);
  const promptData = promptQueries.map((q) => q.data);
  if (
    promptData.length !== stablePromptDataRef.current.length
    || promptData.some((value, index) => !Object.is(value, stablePromptDataRef.current[index]))
  ) {
    stablePromptDataRef.current = promptData;
  }
  const stablePromptData = stablePromptDataRef.current;

  const stableTaskDataRef = useRef<readonly unknown[]>([]);
  const taskData = taskQueries.map((q) => q.data);
  if (
    taskData.length !== stableTaskDataRef.current.length
    || taskData.some((value, index) => !Object.is(value, stableTaskDataRef.current[index]))
  ) {
    stableTaskDataRef.current = taskData;
  }
  const stableTaskData = stableTaskDataRef.current;

  const model = useMemo(() => {
    const prompts = Object.fromEntries(
      busyIds.map((id, index) => [id, stablePromptData[index] as Awaited<ReturnType<typeof client.listPrompts>> | undefined]),
    );
    const tasks: Record<string, Awaited<ReturnType<typeof client.listTasks>>['items'] | undefined> = Object.fromEntries(
      busyIds.map((id, index) => [id, stableTaskData[index] as Awaited<ReturnType<typeof client.listTasks>>['items'] | undefined]),
    );
    if (registry !== null) {
      for (const controller of registry) {
        tasks[controller.sessionId] = controller.getState().tasks.filter((task) => task.status === 'running');
      }
    }
    const liveQueuedCounts = Object.fromEntries(
      [...(registry ?? [])].map((controller) => [
        controller.sessionId,
        controller.getState().queuedPromptIds.length,
      ]),
    );
    return buildActivityModel({ sessions, prompts, tasks, untitled, liveQueuedCounts });
  }, [sessions, busyIds, stablePromptData, stableTaskData, untitled, registry, liveSnapshot]);

  // First-seen-busy anchors: the timer's fallback when the active prompt (and
  // its created_at) has not been fetched yet.
  // Kept in step during render rather than in an effect: a row reads its
  // anchor in the same pass that first shows it running, and nothing ticks
  // here any more to hand it one a moment later. Idempotent, so a repeated
  // render changes nothing.
  const anchorsRef = useRef(new Map<string, number>());
  const anchoredRunningRef = useRef<ActivityModel['running'] | null>(null);
  if (anchoredRunningRef.current !== model.running) {
    anchoredRunningRef.current = model.running;
    const anchors = anchorsRef.current;
    const runningIds = new Set(model.running.map((entry) => entry.sessionId));
    for (const id of runningIds) {
      if (!anchors.has(id)) anchors.set(id, Date.now());
    }
    for (const id of anchors.keys()) {
      if (!runningIds.has(id)) anchors.delete(id);
    }
  }

  const anchorFor = useCallback((entry: ActivityEntry): number | undefined => {
    if (!entry.mainTurnActive) return undefined;
    const anchor = entry.turnStartedAt !== undefined
      ? new Date(entry.turnStartedAt).getTime()
      : anchorsRef.current.get(entry.sessionId);
    return anchor !== undefined && !Number.isNaN(anchor) ? anchor : undefined;
  }, []);
  const byId = useMemo(
    () => new Map([...model.running, ...model.waiting].map((entry) => [entry.sessionId, entry])),
    [model.running, model.waiting],
  );
  return { model, byId, anchorFor };
}
