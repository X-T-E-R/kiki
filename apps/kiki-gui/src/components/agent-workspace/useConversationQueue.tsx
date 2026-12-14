import { useCallback, useMemo, useState } from 'react';
import type { DeferredAppendTiming } from '@kiki/protocol';
import { isTimingReadyForTasks, projectSessionQueue, resolveModelSwitchQueueIndex } from '@kiki/session-core/session/modelSwitchQueue';
import { queuedPromptPreviews, isOrdinaryQueueItem, type SessionController, type SessionViewState } from '@kiki/session-core/session';
import { resolveCatalogModel } from '@kiki/session-core/settings';
import { useConnection } from '../../state/connection';
import { useI18n } from '../../i18n';
import { pushToast } from '../../lib/toasts';
import { QueueHeaderSummary, QueueStrip } from '../QueueStrip';
import { ConfirmDialog } from '../ConfirmDialog';
import { TranscriptDetailProvider } from '../transcriptDetail';
import type { ComposerHeaderSection } from '../ComposerHeader';
import { sendNowQueuedNotice, type AgentWorkspaceCoreResult, type AgentWorkspaceTarget } from './useAgentWorkspaceCore';
import { useQueueEditor, type useQueueEditState } from './useQueueEditor';
import type { useMessageRewrites } from './useMessageRewrites';

export function useConversationQueue(
  { sessionId, agentId }: AgentWorkspaceTarget, controller: SessionController | null, core: AgentWorkspaceCoreResult,
  state: SessionViewState, editor: ReturnType<typeof useQueueEditState>,
  loadMessageEditAttachments: ReturnType<typeof useMessageRewrites>['loadMessageEditAttachments'],
  { enabled, nativeSteeringUnavailable, composerBusy, hasActionableDurableIngress = false, openAgent }: {
    enabled: boolean;
    nativeSteeringUnavailable?: boolean;
    composerBusy: boolean;
    hasActionableDurableIngress?: boolean;
    openAgent: (agentId: string) => void;
  },
) {
  const { t } = useI18n();
  const { client } = useConnection();
  const { modelSwitches, modelsQuery, modelSwitchFlow: { noticeActions: modelSwitchActions } } = core;
  const { switches, refresh: refreshSwitches } = modelSwitches;
  const queuedSwitches = useMemo(() => switches.filter(entry => entry.queueIndex >= 0), [switches]);
  const { cancelQueued } = core.timeline.actions;
  const { queueEdit } = editor;
  const recoveryHold = (state.promptQueueHold?.count ?? 0) > 0;
  const [confirmClearQueue, setConfirmClearQueue] = useState(false);
  const handleSendNowQueued = useCallback((promptId: string) => {
    if (controller === null) return;
    return controller.steerQueued(promptId, agentId).then((delivery) => {
      if (delivery.outcome === 'queued') pushToast({ tone: 'info', text: t(sendNowQueuedNotice(delivery.reason)) });
      else if (delivery.outcome === 'not_pending') pushToast({ tone: 'info', text: t('sv.steerQueuedNotPending') });
    }).catch((error: unknown) => {
      pushToast({
        tone: 'error',
        text: t('sv.steerQueuedFailed', { detail: error instanceof Error ? error.message : String(error) }),
      });
    });
  }, [controller, agentId, t]);
  const confirmClearQueueRun = useCallback(() => {
    setConfirmClearQueue(false);
    if (controller === null) return;
    void Promise.all([
      controller.clearQueue(agentId),
      Promise.allSettled(queuedSwitches.map(entry =>
        client.cancelAgentModelSwitch(sessionId, agentId, entry.input.operationId),
      )),
    ]).then(([prompts, cancelled]) => {
      const total = prompts.total + queuedSwitches.length;
      const failed = prompts.failed + cancelled.filter(entry => entry.status === 'rejected').length;
      if (failed > 0) pushToast({ tone: 'error', text: t('sv.queueClearFailed', { failed, total }) });
    }).catch((error: unknown) => {
      pushToast({ tone: 'error', error, text: t('sv.cancelQueuedFailed', { detail: error instanceof Error ? error.message : String(error) }) });
    }).finally(() => {
      if (queuedSwitches.length > 0) refreshSwitches();
    });
  }, [controller, sessionId, client, queuedSwitches, refreshSwitches, agentId, t]);
  const handleClearQueue = useCallback(() => { setConfirmClearQueue(true); }, []);
  const queuedItems = useMemo(() => enabled ? queuedPromptPreviews(state) : [], [enabled, state]);
  // The composer header counts what the user is waiting to send. A scheduled
  // prompt held ahead of that order (`idle`/`steer`) is named separately so it
  // cannot read as one more of their own messages, but it keeps a row in the
  // opened detail — its text is real work waiting to be read.
  const ordinaryQueuedItems = useMemo(() => queuedItems.filter(isOrdinaryQueueItem), [queuedItems]);
  const heldCronItems = useMemo(() => queuedItems.filter((item) => !isOrdinaryQueueItem(item)), [queuedItems]);
  const queuedItemCount = ordinaryQueuedItems.length + queuedSwitches.length;
  const queueRowCount = queuedItems.length + queuedSwitches.length;
  const promptCoverage = state.globalCoverage?.prompts;
  const promptEntityLoad = state.detailLoads['entities:prompt'];
  const hasPromptContinuation = promptCoverage !== undefined && (promptCoverage.hasMore || promptEntityLoad !== undefined);
  const handleLoadPromptEntities = useCallback(() => { void controller?.loadTranscriptEntities(agentId, 'prompt'); }, [agentId, controller]);
  const controls = useQueueEditor(editor, core, controller, state, agentId, queuedItems, loadMessageEditAttachments);
  const { handleStartQueueEdit, handleRemoveQueuedAttachment } = controls;
  const handleMoveQueued = useCallback(
    (promptId: string, targetIndex: number) =>
      controller?.moveQueued(promptId, targetIndex, agentId).then(() => {
        // Message moves also shift the control items' shared queue slots.
        if (queuedSwitches.length > 0) refreshSwitches();
      }).catch((error: unknown) => {
        pushToast({
          tone: 'error',
          text: t('queue.moveFailed', {
            detail: error instanceof Error ? error.message : String(error),
          }),
        });
      }) ?? Promise.resolve(),
    [controller, agentId, t, queuedSwitches, refreshSwitches],
  );
  const handleQueuedTiming = useCallback(
    (promptId: string, timing: DeferredAppendTiming) =>
      controller?.setQueuedTiming(promptId, timing, agentId).catch((error: unknown) => {
        pushToast({
          tone: 'error',
          text: t('queue.timingFailed', {
            detail: error instanceof Error ? error.message : String(error),
          }),
        });
      }) ?? Promise.resolve(),
    [controller, agentId, t],
  );
  // Readiness uses the shared engine-parity projection from session-core.
  const agentIdle = !state.busy;
  const queueTimingReady = useCallback(
    (timing: DeferredAppendTiming) => agentIdle && isTimingReadyForTasks(timing, state.tasks),
    [agentIdle, state.tasks],
  );
  const queueProjection = useMemo(
    () =>
      projectSessionQueue({
        messages: queuedItems.map((item) => ({
          promptId: item.promptId,
          queuePosition: item.queuePosition,
          appendTiming: item.appendTiming,
          deliveryReason: item.deliveryReason,
          steerAccepted: item.steerAccepted,
        })),
        switches: queuedSwitches.map((entry) => ({
          operationId: entry.input.operationId,
          queueIndex: resolveModelSwitchQueueIndex(entry.input.operationId, entry.queueIndex, state.queuedPromptMeta),
          state: entry.receipt.state,
          quarantineReason: entry.quarantineReason,
        })),
        tasks: state.tasks,
        editingItemId: queueEdit?.promptId,
      }),
    [queuedItems, queuedSwitches, state.queuedPromptMeta, state.tasks, queueEdit?.promptId],
  );
  const showQueuePromptContinuation =
    hasPromptContinuation
    && promptCoverage !== undefined
    && (
      recoveryHold
      || hasActionableDurableIngress
      || promptEntityLoad !== undefined
      || queuedItems.length >= Math.max(1, promptCoverage.returned - (composerBusy ? 1 : 0))
    );
  const headerQueueSection = useMemo<ComposerHeaderSection | undefined>(() => {
    // A queued switch is a queue item too: the strip stays visible so its
    // control row can be changed or cancelled before it runs. A scheduled
    // prompt held ahead of the send order counts too — otherwise a session
    // waiting only on one would show nothing at all.
    if (!enabled || queueRowCount === 0) return undefined;
    const idleCount = heldCronItems.filter((item) => !item.steerAccepted && item.cronDeliveryMode === 'idle').length;
    const total = queueRowCount - Math.max(0, idleCount - 1);
    const nextItem =
      heldCronItems.find((item) => item.steerAccepted === true || item.cronDeliveryMode === 'steer') ??
      heldCronItems[0] ??
      (queueProjection.nextToRunId === undefined
        ? undefined
        : ordinaryQueuedItems.find((item) => item.promptId === queueProjection.nextToRunId));
    const ordinaryIds = heldCronItems.length === 0 ? undefined : new Set(ordinaryQueuedItems.map((item) => item.promptId));
    const countOrdinary = (rows: typeof queueProjection.review) =>
      ordinaryIds === undefined ? rows.length : rows.filter((row) => row.kind !== 'message' || ordinaryIds.has(row.itemId)).length;
    return {
      summary: (
        <QueueHeaderSummary
          count={queuedItemCount}
          heldCount={heldCronItems.length}
          reviewCount={countOrdinary(queueProjection.review)}
          waitingCount={countOrdinary(queueProjection.waiting)}
          first={nextItem === undefined ? undefined : {
            text: nextItem.text,
            presentation: nextItem.presentation,
            media: nextItem.media,
            timing: nextItem.appendTiming ?? 'agent_idle',
            cronDeliveryMode: nextItem.originKind === 'cron_job'
              ? (nextItem.steerAccepted ? 'steer' : nextItem.cronDeliveryMode)
              : undefined,
          }}
        />
      ),
      ariaLabel: t('composer.queueStack.openAria'),
      count: total,
      // The round-trip edit keeps its row (and the hold notice) in sight.
      forceOpen: queueEdit !== null,
      panel: (
        <TranscriptDetailProvider controller={controller ?? undefined} loads={state.detailLoads} contentRefs={state.contentRefs}
          sessionId={sessionId} agentId={agentId}>
        <QueueStrip
          items={queuedItems} projection={queueProjection} onSendNow={handleSendNowQueued} onRemove={(promptId) => { void cancelQueued(promptId); }}
          onRemoveAttachment={handleRemoveQueuedAttachment} onEdit={handleStartQueueEdit}
          onMove={handleMoveQueued} onChangeTiming={handleQueuedTiming}
          modelSwitches={modelSwitches.switches}
          queuedPromptMeta={state.queuedPromptMeta}
          resolveModelId={value => resolveCatalogModel(modelsQuery.data?.items ?? [], value)?.id ?? value}
          onEditModelSwitch={modelSwitchActions.edit} onCancelModelSwitch={modelSwitchActions.cancel}
          editingPromptId={queueEdit?.promptId} onClearAll={handleClearQueue}
          sendNowDisabled={state.resyncing || state.resyncFailed}
          sendNowUnavailable={nativeSteeringUnavailable ? t('harness.steerUnsupported') : undefined}
          timingReady={queueTimingReady}
          promptContinuation={showQueuePromptContinuation && promptCoverage !== undefined
            ? { coverage: promptCoverage, status: promptEntityLoad, onRequest: handleLoadPromptEntities }
            : undefined}
          agentRefTasks={state.tasks} onOpenAgent={openAgent}
        />
        </TranscriptDetailProvider>
      ),
    };
  }, [
    queuedItems, ordinaryQueuedItems, queuedItemCount, queueRowCount, heldCronItems, queueProjection, queueEdit, agentId, enabled, t, handleSendNowQueued, cancelQueued,
    handleRemoveQueuedAttachment, handleStartQueueEdit, handleMoveQueued, handleQueuedTiming,
    handleClearQueue, state.resyncing, state.resyncFailed, queueTimingReady, nativeSteeringUnavailable,
    modelSwitches.switches, state.queuedPromptMeta, modelSwitchActions.edit, modelSwitchActions.cancel, modelsQuery.data,
    showQueuePromptContinuation, promptCoverage, promptEntityLoad, handleLoadPromptEntities,
    controller, sessionId, state.detailLoads, state.contentRefs, state.tasks, openAgent,
  ]);
  const clearDialog = enabled && confirmClearQueue ? (
      <ConfirmDialog
        open={confirmClearQueue}
        overlayId={`confirm-clear-queue:${agentId}`}
        title={t('sv.queueClearTitle', { count: queueRowCount })}
        body={t('sv.queueClearBody')}
        confirmLabel={t('sv.queueClearAll')}
        onConfirm={confirmClearQueueRun}
        onCancel={() => { setConfirmClearQueue(false); }}
      />
  ) : null;
  return { ...controls, handleClearQueue, headerQueueSection, queueProjection, queueRowCount, queuedItemCount, clearDialog,
    hasPromptContinuation, promptCoverage, promptEntityLoad, handleLoadPromptEntities };
}
