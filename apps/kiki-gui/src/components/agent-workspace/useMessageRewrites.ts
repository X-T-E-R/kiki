import { createElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isUndoAnchorOrigin } from '@kiki/transcript';
import { assistantMessageIdFromBlock, MAIN_AGENT_ID, type AssistantBlock, type SessionController, type SessionViewState, type UserBlock } from '@kiki/session-core/session';
import type { SessionCursor } from '@kiki/session-core/transport';
import { hasGoalPausedDetail, sessionActionErrorText } from '@kiki/session-core/commands';
import {
  buildPromptContent,
  fileMentionFromPathMedia,
  fileToImageAttachment,
  retainedAttachmentFromMediaRef,
  retainedAttachmentsFromContent,
  revokeAttachmentPreviewUrl,
  type ComposerAttachment,
} from '@kiki/session-core/composer';
import { mediaFromContentParts, mediaRefWithAttachmentDetail, type MediaRef } from '@kiki/session-core/composer/media';
import type { KikiClient } from '../../lib/client';
import { useConnection } from '../../state/connection';
import { useI18n } from '../../i18n';
import { pushToast } from '../../lib/toasts';
import { ConfirmDialog } from '../ConfirmDialog';
import type { TranscriptRowActions } from '../Transcript';
import { sendNowNotice } from './useAgentWorkspaceCore';

/**
 * Wire message id behind an assistant row. Canonical frames carry `messageId`;
 * snapshot-derived block ids still embed it as a fallback.
 */
export function resolveAssistantMessageId(block: AssistantBlock): string | undefined {
  return block.messageId ?? assistantMessageIdFromBlock(block);
}

function isBranchInput(source: UserBlock['sourceOrigin']): boolean {
  if (source === undefined) return true;
  if (!isUndoAnchorOrigin(source) || !source || typeof source !== 'object') return false;
  if ('payload' in source && source.payload !== undefined) return isBranchInput(source.payload);
  if (!('kind' in source)) return false;
  return source.kind === 'user' || source.kind === 'plugin_command' || source.kind === 'skill_activation' ||
    (source.kind === 'merged' && 'origins' in source && Array.isArray(source.origins) &&
      source.origins.length > 0 && source.origins.every(isBranchInput));
}

// The marker separates copied history from this branch's live turns. Never
// infer a boundary from a parent's turn number (the two clocks are local).
export function branchRewriteTargets(blocks: SessionViewState['blocks']): ReadonlySet<string> {
  const targets = new Set<string>();
  const base = blocks.findLastIndex(block => block.kind === 'notice' && block.branchBase !== undefined);
  const compacted = blocks.findLastIndex(block => block.kind === 'notice' && block.compactionPhase === 'completed');
  let anchor: UserBlock | undefined;
  for (const block of blocks.slice(Math.max(base, compacted) + 1)) {
    if (block.kind === 'user') {
      if (block.promptStatus === 'queued' || block.steerStatus !== undefined || block.optimisticStatus !== undefined) continue;
      anchor = undefined;
      if (base < 0 && !block.afterBranchBase) continue;
      if (!block.userMessageId || block.agentMessage || block.peerThread || block.bridgedPeer || block.roomMessage ||
          block.branchFold || !isBranchInput(block.sourceOrigin) ||
          (block.promptOutcome && !(block.promptOutcome.inHistory ?? block.promptOutcome.delivered))) continue;
      anchor = block;
      targets.add(block.id);
    } else if (block.kind === 'assistant' && anchor !== undefined && anchor.turnId === block.turnId) {
      targets.add(block.id);
    }
  }
  return targets;
}

/**
 * Main-thread blocks strictly before the latest known completed compaction
 * marker cannot be undone by the engine (E23). Only blocks before an explicit
 * `compactionPhase === 'completed'` notice are excluded — older unpaged history
 * or partial tool steps do not disable visible messages.
 */
export function mainCompactedBlockIds(blocks: SessionViewState['blocks']): ReadonlySet<string> | undefined {
  const compacted = blocks.findLastIndex((block) => block.kind === 'notice' && block.compactionPhase === 'completed');
  if (compacted < 0) return undefined;
  const blocked = new Set<string>();
  for (let i = 0; i < compacted; i += 1) {
    const block = blocks[i];
    if (block !== undefined && (block.kind === 'user' || block.kind === 'assistant')) {
      blocked.add(block.id);
    }
  }
  return blocked;
}

export interface UseMessageRewritesOptions {
  readonly onRegenerateError?: (error: unknown) => void;
  readonly sessionBusy?: boolean;
}

/** True when any session-wide work, pending interaction, or active goal requires stop-active-work confirmation. */
export function isSessionRewriteBusy(state: SessionViewState, sessionBusy?: boolean): boolean {
  if (sessionBusy === true) return true;
  if (state.busy) return true;
  if (state.pendingInteraction !== 'none') return true;
  if (state.session?.busy === true) return true;
  if (state.session?.executing === true || state.session?.main_turn_active === true) return true;
  if (state.session?.pending_interaction !== undefined && state.session.pending_interaction !== 'none') return true;
  if (state.tasks.some((task) => task.status === 'running')) return true;
  if (state.goal?.status === 'active') return true;
  return state.queuedPromptIds.length > 0;
}

export function useMessageRewrites(
  controller: SessionController | null,
  sessionId: string,
  agentId: string,
  state: SessionViewState,
  enabled = true,
  options?: UseMessageRewritesOptions,
) {
  const { client } = useConnection();
  return useMessageRewritesWithClient(controller, sessionId, agentId, state, client, enabled, options);
}

export function useMessageRewritesWithClient(
  controller: SessionController | null,
  sessionId: string,
  agentId: string,
  state: SessionViewState,
  client: KikiClient | undefined,
  enabled = true,
  options?: UseMessageRewritesOptions,
) {
  const { t, locale } = useI18n();
  const onRegenerateError = options?.onRegenerateError;
  const sessionBusy = isSessionRewriteBusy(state, options?.sessionBusy);
  const busyRef = useRef(sessionBusy);
  busyRef.current = sessionBusy;
  const busyConfirmResolverRef = useRef<((confirmed: boolean) => void) | null>(null);
  const [busyConfirmAction, setBusyConfirmAction] = useState<'edit' | 'regenerate' | null>(null);

  const confirmBusyRewrite = useCallback((action: 'edit' | 'regenerate'): Promise<boolean> => {
    busyConfirmResolverRef.current?.(false);
    return new Promise<boolean>((resolve) => {
      busyConfirmResolverRef.current = resolve;
      setBusyConfirmAction(action);
    });
  }, []);

  const settleBusyConfirm = useCallback((confirmed: boolean) => {
    const resolve = busyConfirmResolverRef.current;
    busyConfirmResolverRef.current = null;
    setBusyConfirmAction(null);
    resolve?.(confirmed);
  }, []);

  useEffect(() => () => {
    const resolve = busyConfirmResolverRef.current;
    busyConfirmResolverRef.current = null;
    resolve?.(false);
  }, []);

  const targets = useMemo(
    () => enabled && agentId !== MAIN_AGENT_ID ? branchRewriteTargets(state.blocks) : undefined,
    [agentId, enabled, state.blocks],
  );
  const mainCompacted = useMemo(
    () => enabled && agentId === MAIN_AGENT_ID ? mainCompactedBlockIds(state.blocks) : undefined,
    [agentId, enabled, state.blocks],
  );
  const canRewrite = useCallback((block: UserBlock | AssistantBlock) => {
    if (!enabled) return false;
    if (agentId !== MAIN_AGENT_ID) return targets?.has(block.id) === true;
    return mainCompacted?.has(block.id) !== true;
  }, [enabled, agentId, targets, mainCompacted]);

  const loadMessageEditAttachments = useCallback(async (block: Pick<UserBlock, 'queuedContent' | 'media'>, signal?: AbortSignal): Promise<readonly ComposerAttachment[]> => {
    signal?.throwIfAborted();
    if (client === undefined) return [];
    const mediaItems = block.queuedContent === undefined ? block.media ?? [] : mediaFromContentParts(block.queuedContent);
    const retained = block.queuedContent === undefined ? [] : retainedAttachmentsFromContent(block.queuedContent);
    return Promise.all(mediaItems.map(async (item, index): Promise<ComposerAttachment> => {
      let media: MediaRef = item;
      const existing = retained[index];
      if (existing !== undefined && (existing.content.type === 'image' || existing.content.type === 'video')) {
        const source = existing.content.source;
        if (source.kind === 'base64') return existing;
      }
      const detailId = media.detail === undefined ? undefined : `${media.detail.agentId}:${media.detail.attachmentId}`;
      if (media.detail !== undefined) {
        const detail = await client.klient.session(sessionId).view.transcript.detail?.({
          agentId: media.detail.agentId, kind: 'attachment', id: media.detail.attachmentId,
        }, { signal });
        signal?.throwIfAborted();
        if (detail?.kind !== 'attachment' || detail.attachment.source === undefined) throw new Error(t('preview.failed'));
        const source = detail.attachment.source;
        const refined = mediaRefWithAttachmentDetail(media, detail.attachment);
        media = {
          ...refined,
          name: refined.name ?? detail.attachment.name,
          mime: refined.mime ?? (detail.attachment.mediaType.endsWith('/*') ? undefined : detail.attachment.mediaType),
          size: refined.size ?? detail.attachment.size,
          originalFileId: refined.originalFileId ?? detail.attachment.originalFileId,
          ...(source.kind === 'url'
            ? { url: source.url, blobHash: undefined }
            : { fileId: source.fileId }),
        };
      }
      const legacyMention = fileMentionFromPathMedia(media);
      if (legacyMention !== undefined) return legacyMention;

      const converted = retainedAttachmentFromMediaRef(media);
      const baseRetained = existing !== undefined
        ? (detailId !== undefined && existing.detailId === undefined ? { ...existing, detailId } : existing)
        : converted;
      if (baseRetained === undefined) throw new Error(t('preview.failed'));
      if (baseRetained.content.type !== 'image') {
        return baseRetained;
      }
      if (baseRetained.previewUrl !== undefined) {
        return baseRetained;
      }

      const url = media.blobHash === undefined ? media.url : `blobref:${media.mime};${media.blobHash}`;
      const blob = /^blobref:([^;]+);([0-9a-f]{64})$/.exec(url ?? '');
      const originalId = blob === null ? media.fileId : `blobref:${agentId}:${blob[2]}`;
      if (originalId === undefined) return baseRetained;

      // Decouple thumbnail preview fetch failure from a valid send-ref (E09):
      // the retained attachment already holds a canonical fileId/blobref, so an
      // unreadable thumbnail must not lock out editing or submit.
      try {
        const preview = await client.readSessionMediaPreviewBytes(sessionId, originalId, {
          ...client.readingOptions(),
          signal,
          mediaType: media.mime ?? blob?.[1],
        });
        signal?.throwIfAborted();
        const image = await fileToImageAttachment(new File([preview.bytes as Uint8Array<ArrayBuffer>], media.name ?? media.kind, { type: preview.mime }));
        if (signal?.aborted) {
          revokeAttachmentPreviewUrl(image);
          signal.throwIfAborted();
        }
        return { ...baseRetained, previewUrl: image.previewUrl };
      } catch (error: unknown) {
        if (signal?.aborted) throw error;
        return baseRetained;
      }
    }));
  }, [agentId, client, sessionId, t]);

  const handleEditMessage = useCallback(
    async (
      block: UserBlock,
      text: string,
      editedAttachments: readonly ComposerAttachment[] = [],
      presentation?: import('@kiki/transcript').TextPresentation,
      expectedCursor?: SessionCursor,
    ): Promise<boolean> => {
      if (controller === null || !canRewrite(block) || block.userMessageId === undefined) return false;
      const content = buildPromptContent(text, editedAttachments, presentation);
      if (content === null) return false;
      const stopActiveWork = busyRef.current;
      if (stopActiveWork) {
        const confirmed = await confirmBusyRewrite('edit');
        if (!confirmed) return false;
      }
      try {
        const result = await controller.editMessage(block.userMessageId, {
          agentId,
          text,
          content,
          expectedCursor,
          ...(stopActiveWork ? { stopActiveWork: true } : {}),
        });
        if (result?.goal_paused === true) {
          pushToast({ tone: 'info', text: t('transcript.goalRemainsPausedNotice') });
        }
        return true;
      } catch (error: unknown) {
        if (hasGoalPausedDetail(error)) {
          pushToast({ tone: 'info', text: t('transcript.goalRemainsPausedOnErrorNotice') });
        }
        throw error;
      }
    },
    [agentId, canRewrite, confirmBusyRewrite, controller, t],
  );

  const handleRegenerate = useCallback(
    (block: AssistantBlock, targetMessageId?: string) => {
      if (controller === null || !canRewrite(block)) return;
      const messageId = targetMessageId ?? resolveAssistantMessageId(block);
      if (messageId === undefined) {
        pushToast({ tone: 'error', text: t('error.messageActionUnavailable') });
        return;
      }
      void (async () => {
        const stopActiveWork = busyRef.current;
        if (stopActiveWork) {
          const confirmed = await confirmBusyRewrite('regenerate');
          if (!confirmed) return;
        }
        const regenerateOptions = {
          ...(agentId === MAIN_AGENT_ID ? {} : { agentId }),
          ...(stopActiveWork ? { stopActiveWork: true } : {}),
        };
        const result = Object.keys(regenerateOptions).length === 0
          ? await controller.regenerateMessage(messageId)
          : await controller.regenerateMessage(messageId, regenerateOptions);
        if (result?.goal_paused === true) {
          pushToast({ tone: 'info', text: t('transcript.goalRemainsPausedNotice') });
        }
      })().catch((error: unknown) => {
        if (hasGoalPausedDetail(error)) {
          pushToast({ tone: 'info', text: t('transcript.goalRemainsPausedOnErrorNotice') });
        }
        if (onRegenerateError !== undefined) {
          onRegenerateError(error);
          return;
        }
        pushToast({
          tone: 'error', error,
          text: t('action.regenerateFailed', { detail: sessionActionErrorText(locale, error) }),
        });
      });
    },
    [agentId, canRewrite, confirmBusyRewrite, controller, t, locale, onRegenerateError],
  );

  const expectedTurnId = state.abortableTurnId;
  const canAccelerate = controller !== null && expectedTurnId !== undefined && !state.resyncing && !state.resyncFailed;
  const handleAccelerate = useCallback(
    (promptId: string) => {
      if (controller === null || expectedTurnId === undefined) return;
      const waiting = controller.getPendingSteers(agentId).some((item) => item.promptId === promptId && item.phase === 'waiting');
      if (!waiting) return;
      void controller.accelerateSteer({ agentId, promptIds: [promptId], expectedTurnId }).then((result) => {
        if (result.outcome === 'unconfirmed') pushToast({ tone: 'info', text: t('transcript.steerUnconfirmed') });
        else {
          const notice = sendNowNotice(result.outcome, result.reason);
          if (notice) pushToast({ tone: notice.tone, text: t(notice.key) });
        }
      }).catch((error: unknown) => {
        pushToast({ tone: 'error', text: t('sv.steerQueuedFailed', { detail: error instanceof Error ? error.message : String(error) }) });
      });
    },
    [agentId, controller, expectedTurnId, t],
  );

  const disabled = state.resyncing || state.resyncFailed;
  const disabledReason = !disabled
    ? undefined
    : state.resyncFailed
      ? t('transcript.actionsResyncFailedTitle')
      : t('transcript.actionsResyncingTitle');

  const rewriteConfirmDialog = useMemo(() => createElement(ConfirmDialog, {
    open: busyConfirmAction !== null,
    stacked: true,
    overlayId: 'busy-rewrite-confirm',
    tone: 'danger',
    title: busyConfirmAction === 'regenerate'
      ? t('transcript.busyRewrite.regenerateTitle')
      : t('transcript.busyRewrite.editTitle'),
    body: t('transcript.busyRewrite.body'),
    consequences: [
      t('transcript.busyRewrite.consequenceTurn'),
      t('transcript.busyRewrite.consequenceBackground'),
    ],
    confirmLabel: busyConfirmAction === 'regenerate'
      ? t('transcript.busyRewrite.confirmRegenerate')
      : t('transcript.busyRewrite.confirmEdit'),
    confirmData: busyConfirmAction === null ? undefined : { 'data-busy-rewrite-confirm': busyConfirmAction },
    onConfirm: () => { settleBusyConfirm(true); },
    onCancel: () => { settleBusyConfirm(false); },
  }), [busyConfirmAction, settleBusyConfirm, t]);

  const rowActions = useMemo<TranscriptRowActions | undefined>(() => enabled ? {
    disabled, disabledReason, canRewrite, onEditMessage: handleEditMessage, loadEditAttachments: loadMessageEditAttachments,
    onRegenerate: handleRegenerate, onAccelerate: canAccelerate ? handleAccelerate : undefined,
  } : undefined, [enabled, disabled, disabledReason, canRewrite, handleEditMessage, loadMessageEditAttachments, handleRegenerate, canAccelerate, handleAccelerate]);
  return { rowActions, rewriteConfirmDialog, canRewrite, loadMessageEditAttachments, resolveAssistantMessageId, handleEditMessage, handleRegenerate };
}
