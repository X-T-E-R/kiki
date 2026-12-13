import { useCallback, useMemo } from 'react';
import { isUndoAnchorOrigin } from '@kiki/transcript';
import { assistantMessageIdFromBlock, MAIN_AGENT_ID, type AssistantBlock, type SessionController, type SessionViewState, type UserBlock } from '@kiki/session-core/session';
import { sessionActionErrorText } from '@kiki/session-core/commands';
import { buildPromptContent, fileToImageAttachment, retainedAttachmentsFromContent, type ComposerAttachment, type RetainedAttachment } from '@kiki/session-core/composer';
import { mediaFromContentParts, mediaRefWithAttachmentDetail } from '@kiki/session-core/composer/media';
import { useConnection } from '../../state/connection';
import { useI18n } from '../../i18n';
import { pushToast } from '../../lib/toasts';
import { isMediaPreviewUnavailable } from '../mediaParts';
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

export function useMessageRewrites(controller: SessionController | null, sessionId: string, agentId: string,
  state: SessionViewState, enabled = true) {
  const { t, locale } = useI18n();
  const { client } = useConnection();
  const targets = useMemo(() => enabled && agentId !== MAIN_AGENT_ID ? branchRewriteTargets(state.blocks) : undefined,
    [agentId, enabled, state.blocks]);
  const canRewrite = useCallback((block: UserBlock | AssistantBlock) => enabled &&
    (agentId === MAIN_AGENT_ID || targets?.has(block.id) === true), [enabled, agentId, targets]);
  const loadMessageEditAttachments = useCallback(async (block: Pick<UserBlock, 'queuedContent' | 'media'>, signal?: AbortSignal): Promise<readonly ComposerAttachment[]> => {
    signal?.throwIfAborted();
    const mediaItems = block.queuedContent === undefined ? block.media ?? [] : mediaFromContentParts(block.queuedContent);
    const retained = block.queuedContent === undefined ? [] : retainedAttachmentsFromContent(block.queuedContent);
    return Promise.all(mediaItems.map(async (item, index): Promise<ComposerAttachment> => {
      let media = item;
      const existing = retained[index];
      if (existing !== undefined && (existing.content.type === 'image' || existing.content.type === 'video')) {
        const source = existing.content.source;
        if (source.kind === 'base64') return existing;
      }
      let url = media.blobHash === undefined ? media.url : `blobref:${media.mime};${media.blobHash}`;
      let fileId = media.fileId;
      if (media.detail !== undefined) {
        const detail = await client.klient.session(sessionId).view.transcript.detail?.({
          agentId: media.detail.agentId, kind: 'attachment', id: media.detail.attachmentId,
        }, { signal });
        signal?.throwIfAborted();
        if (detail?.kind !== 'attachment' || detail.attachment.source === undefined) throw new Error(t('preview.failed'));
        const source = detail.attachment.source;
        if (source.kind === 'url') url = source.url;
        else fileId = source.fileId;
        media = mediaRefWithAttachmentDetail(media, detail.attachment);
      }
      if (media.kind === 'file') {
        if (fileId === undefined) throw new Error(t('preview.failed'));
        return existing ?? { kind: 'retained', name: media.name ?? fileId, content: { type: 'file', file_id: fileId, name: media.name ?? fileId, media_type: media.mime ?? 'application/octet-stream', size: media.size ?? 0 } };
      }
      if (url !== undefined && url.startsWith('data:')) {
        return existing ?? {
          kind: 'retained',
          name: media.name ?? media.kind,
          content: { type: media.kind, name: media.name, source: { kind: 'url', url } },
          previewUrl: url,
        };
      }
      const blob = /^blobref:([^;]+);([0-9a-f]{64})$/.exec(url ?? '');
      const originalId = blob === null ? fileId : `blobref:${agentId}:${blob[2]}`;
      if (originalId !== undefined) {
        const baseRetained: RetainedAttachment = existing ?? {
          kind: 'retained',
          name: media.name ?? media.kind,
          content: { type: media.kind, name: media.name, source: url !== undefined ? { kind: 'url', url } : { kind: 'session_media', file_id: fileId! } },
        };
        try {
          const preview = await client.readSessionMediaPreviewBytes(sessionId, originalId, { ...client.readingOptions(), signal, mediaType: media.mime ?? blob?.[1] });
          signal?.throwIfAborted();
          const image = await fileToImageAttachment(new File([preview.bytes as Uint8Array<ArrayBuffer>], media.name ?? media.kind, { type: preview.mime }));
          signal?.throwIfAborted();
          return { ...baseRetained, previewUrl: image.previewUrl };
        } catch (error: unknown) {
          signal?.throwIfAborted();
          if (!isMediaPreviewUnavailable(error)) throw error;
          return baseRetained;
        }
      }
      if (url === undefined && fileId === undefined) throw new Error(t('preview.failed'));
      if (existing !== undefined) return existing;
      return {
        kind: 'retained', name: media.name ?? media.kind,
        content: { type: media.kind, name: media.name, source: url !== undefined ? { kind: 'url', url } : { kind: 'session_media', file_id: fileId! } },
      };
    }));
  }, [agentId, client, sessionId, t]);
  const handleEditMessage = useCallback(
    async (block: UserBlock, text: string, editedAttachments: readonly ComposerAttachment[] = [], presentation?: import('@kiki/transcript').TextPresentation) => {
      if (controller === null || !canRewrite(block) || block.userMessageId === undefined) return;
      const content = buildPromptContent(text, editedAttachments, presentation);
      if (content === null) return;
      try {
        await controller.editMessage(block.userMessageId, { agentId, text, content });
      } catch (error: unknown) {
        pushToast({
          tone: 'error', error,
          text: t('action.editFailed', { detail: sessionActionErrorText(locale, error) }),
        });
        throw error;
      }
    },
    [agentId, canRewrite, controller, t, locale],
  );

  const handleRegenerate = useCallback(
    (block: AssistantBlock) => {
      if (controller === null || !canRewrite(block)) return;
      const messageId = resolveAssistantMessageId(block);
      if (messageId === undefined) {
        pushToast({ tone: 'error', text: t('error.messageActionUnavailable') });
        return;
      }
      const req = agentId === MAIN_AGENT_ID
        ? controller.regenerateMessage(messageId)
        : controller.regenerateMessage(messageId, { agentId });
      void req.catch((error: unknown) => {
        pushToast({
          tone: 'error', error,
          text: t('action.regenerateFailed', { detail: sessionActionErrorText(locale, error) }),
        });
      });
    },
    [agentId, canRewrite, controller, t, locale],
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

  const disabled = state.busy || state.resyncing || state.resyncFailed;
  const rowActions = useMemo<TranscriptRowActions | undefined>(() => enabled ? {
    disabled, canRewrite, onEditMessage: handleEditMessage, loadEditAttachments: loadMessageEditAttachments,
    onRegenerate: handleRegenerate, onAccelerate: canAccelerate ? handleAccelerate : undefined,
  } : undefined, [enabled, disabled, canRewrite, handleEditMessage, loadMessageEditAttachments, handleRegenerate, canAccelerate, handleAccelerate]);
  return { rowActions, canRewrite, loadMessageEditAttachments, resolveAssistantMessageId, handleEditMessage, handleRegenerate };
}
