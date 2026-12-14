import { useCallback, useEffect, useRef, useState } from 'react';
import type { MessageContent } from '@kiki/protocol';
import { contentTextPresentation } from '@kiki/transcript';
import { randomUuid } from '@kiki/session-core/util';
import {
  addAnnotation,
  buildPromptContent,
  fileMentionFromPathMedia as sharedFileMentionFromPathMedia,
  parseSelectionCarryovers,
  reconcileEditedThreadRefs,
  retainedAttachmentsFromContent,
  revokeAttachmentPreviewUrls,
  sameComposerAttachment,
  selectionCarryoverPresentation,
  readComposerState,
  writeComposerState,
  writeDraft,
  type ComposerAttachment,
  type FileMention,
  type SelectionAnnotation,
} from '@kiki/session-core/composer';
import { mediaFromContentParts, type MediaRef } from '@kiki/session-core/composer/media';
import { type SessionController, type SessionViewState, type UserBlock } from '@kiki/session-core/session';
import { useI18n } from '../../i18n';
import { pushToast } from '../../lib/toasts';
import { mergeLoadedAttachments } from '../RowActions';
import type { AgentWorkspaceCoreResult } from './useAgentWorkspaceCore';
import type { useMessageRewrites } from './useMessageRewrites';

/** Renew cadence for a queue-edit hold (the server lets it lapse after 5 minutes). */
export const QUEUE_EDIT_HOLD_RENEW_MS = 60_000;

type QueuedMediaContent = Extract<MessageContent, { type: 'image' | 'video' | 'audio' | 'file' }>;

type QueuedAttachmentRemoval = {
  readonly text: string;
  readonly media: readonly QueuedMediaContent[];
  readonly presentation?: import('@kiki/transcript').TextPresentation;
};

function isQueuedMediaContent(part: MessageContent): part is QueuedMediaContent {
  return part.type === 'image' || part.type === 'video' || part.type === 'audio' || part.type === 'file';
}

function sameAnnotation(left: SelectionAnnotation, right: SelectionAnnotation): boolean {
  return left.quote === right.quote &&
    left.comment === right.comment &&
    left.source?.blockId === right.source?.blockId &&
    left.source?.start === right.source?.start &&
    left.source?.end === right.source?.end;
}

function areAnnotationsModified(
  current: readonly SelectionAnnotation[],
  initial: readonly SelectionAnnotation[],
): boolean {
  if (current.length !== initial.length) return true;
  return current.some((item, index) => {
    const baseline = initial[index];
    return baseline === undefined || !sameAnnotation(item, baseline);
  });
}

function adjustPresentationAfterTextRemoval(
  span: import('@kiki/transcript').TextPresentationSpan,
  removeStart: number,
  removeEnd: number,
  removedLength: number,
): import('@kiki/transcript').TextPresentationSpan[] {
  if (span.end <= removeStart) return [span];
  if (span.start >= removeEnd) return [{ ...span, start: span.start - removedLength, end: span.end - removedLength }];
  const pieces: import('@kiki/transcript').TextPresentationSpan[] = [];
  if (span.start < removeStart) pieces.push({ ...span, end: Math.min(span.end, removeStart) });
  if (span.end > removeEnd) {
    pieces.push({
      ...span,
      start: Math.max(span.start, removeEnd) - removedLength,
      end: span.end - removedLength,
    });
  }
  return pieces.filter((piece) => piece.end > piece.start);
}

export function removeQueuedAttachment(
  content: readonly MessageContent[],
  attachmentIndex: number,
  separator = '\n\n',
): QueuedAttachmentRemoval {
  const media = content.filter(isQueuedMediaContent);
  const textParts = content.filter((part): part is Extract<MessageContent, { type: 'text' }> => part.type === 'text');
  const text = textParts.map((part) => part.text).join(separator);
  const presentation = contentTextPresentation(content, separator);
  const structuredCount = media.length;
  if (attachmentIndex < structuredCount) {
    return {
      text,
      media: media.filter((_, index) => index !== attachmentIndex),
      presentation,
    };
  }

  const attachmentSpans = (presentation?.spans ?? []).flatMap((span, index) => (
    span.kind === 'attachment' && span.attachment !== undefined ? [{ span, index }] : []
  ));
  const target = attachmentSpans[attachmentIndex - structuredCount];
  if (target === undefined) return { text, media, presentation };
  const targetStart = target.span.start;
  const targetEnd = target.span.end;
  const textRanges: { start: number; end: number }[] = [];
  let cursor = 0;
  for (const [index, part] of textParts.entries()) {
    const end = cursor + part.text.length;
    textRanges.push({ start: cursor, end });
    cursor = end + (index === textParts.length - 1 ? 0 : separator.length);
  }
  const targetPartIndex = textRanges.findIndex((range) => targetStart >= range.start && targetEnd <= range.end);
  const targetPart = targetPartIndex === -1 ? undefined : textRanges[targetPartIndex];
  let removeStart = targetStart;
  let removeEnd = targetEnd;
  if (targetPart !== undefined && targetStart === targetPart.start && targetEnd === targetPart.end) {
    if (targetPartIndex > 0) removeStart -= separator.length;
    else if (textParts.length > 1) removeEnd += separator.length;
  }
  const removedLength = removeEnd - removeStart;
  const nextPresentationSpans = (presentation?.spans ?? []).flatMap((span, index) => (
    index === target.index ? [] : adjustPresentationAfterTextRemoval(span, removeStart, removeEnd, removedLength)
  ));
  return {
    text: `${text.slice(0, removeStart)}${text.slice(removeEnd)}`,
    media,
    presentation: nextPresentationSpans.length === 0 ? undefined : { spans: nextPresentationSpans },
  };
}

function queuedAttachmentAt(
  content: readonly MessageContent[],
  attachmentIndex: number,
  separator = '\n\n',
): MediaRef | undefined {
  const media = content.filter(isQueuedMediaContent);
  if (attachmentIndex < media.length) {
    const part = media[attachmentIndex];
    return part === undefined ? undefined : mediaFromContentParts([part])[0];
  }
  const presentation = contentTextPresentation(content, separator);
  const span = (presentation?.spans ?? []).filter(
    (entry) => entry.kind === 'attachment' && entry.attachment !== undefined,
  )[attachmentIndex - media.length];
  if (span?.attachment === undefined) return undefined;
  return {
    kind: 'file',
    path: span.attachment.path,
    name: span.attachment.name,
    mime: span.attachment.mime,
    size: span.attachment.size,
  };
}

function matchesQueuedAttachment(candidate: MediaRef, expected: MediaRef): boolean {
  if (candidate.kind !== expected.kind) return false;
  if (expected.fileId !== undefined) return candidate.fileId === expected.fileId;
  if (expected.blobHash !== undefined) return candidate.blobHash === expected.blobHash;
  if (expected.url !== undefined) return candidate.url === expected.url;
  if (expected.path !== undefined) return candidate.path === expected.path;
  if (expected.name !== undefined && candidate.name !== expected.name) return false;
  if (expected.mime !== undefined && candidate.mime !== expected.mime) return false;
  if (expected.size !== undefined && candidate.size !== expected.size) return false;
  return true;
}

export function fileMentionFromPathMedia(media: NonNullable<UserBlock['media']>[number]): FileMention | undefined {
  return sharedFileMentionFromPathMedia(media);
}

export function useQueueEditState(storageKey: string) {
  // Queue edit round-trip: the queued text being edited lives in the composer;
  // `savedDraft`/`savedAnnotations` are what the composer held before the edit.
  const [queueEdit, setQueueEdit] = useState<{
    readonly promptId: string;
    readonly owner: string;
    readonly expectedRevision?: number;
    readonly abort: AbortController;
    readonly loading: boolean;
    readonly loadError: boolean;
    readonly attachments: readonly ComposerAttachment[];
    readonly initialAttachments: readonly ComposerAttachment[];
    readonly initialAnnotations: readonly SelectionAnnotation[];
    readonly initialBody: string;
    readonly savedDraft: string;
    readonly savedAnnotations: readonly SelectionAnnotation[];
    readonly original: { readonly text: string; readonly presentation?: import('@kiki/transcript').TextPresentation };
  } | null>(null);
  const queueEditRef = useRef(queueEdit);
  queueEditRef.current = queueEdit;
  const restoreBeforeUnmount = () => {
    const edit = queueEditRef.current;
    if (edit === null) return;
    edit.abort.abort();
    revokeAttachmentPreviewUrls(edit.attachments);
    queueEditRef.current = null;
    writeDraft(storageKey, edit.savedDraft);
    const chrome = readComposerState(storageKey);
    writeComposerState(storageKey, {
      ...chrome,
      attachments: chrome.attachments ?? [],
      annotations: edit.savedAnnotations,
      permissionMode: chrome.permissionMode,
      planMode: chrome.planMode,
      planGate: chrome.planGate,
      goalObjective: chrome.goalObjective,
      modelOverride: chrome.modelOverride,
      effortOverride: chrome.effortOverride,
    });
  };
  return { queueEdit, setQueueEdit, queueEditRef, restoreBeforeUnmount };
}

function queueTarget(agentId: string): [] | [string] {
  return agentId === 'main' ? [] : [agentId];
}

function readQueuedRevision(
  controller: SessionController,
  state: SessionViewState,
  agentId: string,
  promptId: string,
): number | undefined {
  return controller.getAgentState?.(agentId)?.queuedPromptMeta?.[promptId]?.revision
    ?? state.queuedPromptMeta[promptId]?.revision;
}

export function useQueueEditor(
  editor: ReturnType<typeof useQueueEditState>, core: AgentWorkspaceCoreResult, controller: SessionController | null,
  state: SessionViewState, agentId: string, queuedItems: ReturnType<typeof import('@kiki/session-core/session').queuedPromptPreviews>,
  loadMessageEditAttachments: ReturnType<typeof useMessageRewrites>['loadMessageEditAttachments'],
) {
  const { t, locale } = useI18n();
  const { queueEdit, setQueueEdit, queueEditRef } = editor;
  const { composerOwnerActive, draftRef, updateDraft, setAttachments, annotations: { annotationsRef: draftSelectionsRef, setAnnotations } } = core;
  const { cancelQueued } = core.timeline.actions;
  const editQueued = useCallback(async (
    promptId: string,
    text: string,
    media: readonly MessageContent[],
    presentation?: import('@kiki/transcript').TextPresentation,
    expectedRevision?: number,
  ) => {
    if (controller === null) return;
    try {
      await controller.replaceQueued(promptId, text, media, presentation, agentId, expectedRevision);
    } catch (error) {
      pushToast({ tone: 'error', text: t('sv.editQueuedFailed', { detail: error instanceof Error ? error.message : String(error) }) });
      throw error;
    }
  }, [controller, agentId, t]);
  const removalReads = useRef<AbortController | null>(null);
  useEffect(() => () => {
    removalReads.current?.abort();
    removalReads.current = null;
  }, [controller, agentId]);
  const handleRemoveQueuedAttachment = useCallback(async (promptId: string, attachmentIndex: number, expectedAttachment?: MediaRef) => {
    if (controller === null) return;
    const expected = expectedAttachment ?? queuedItems.find((entry) => entry.promptId === promptId)?.media?.[attachmentIndex];
    const expectedRevision = readQueuedRevision(controller, state, agentId, promptId);
    const { signal } = removalReads.current ??= new AbortController();
    try {
      const content = await controller.readQueuedPromptContent(promptId, signal, ...queueTarget(agentId));
      if (signal.aborted || content === undefined) return;
      const latestRevision = readQueuedRevision(controller, state, agentId, promptId);
      if (expectedRevision !== undefined && latestRevision !== undefined && latestRevision !== expectedRevision) return;
      const target = queuedAttachmentAt(content, attachmentIndex);
      if (target === undefined || (expected !== undefined && !matchesQueuedAttachment(target, expected))) return;
      const replacement = removeQueuedAttachment(content, attachmentIndex);
      await controller.replaceQueued(promptId, replacement.text, replacement.media, replacement.presentation, agentId, expectedRevision);
    } catch (error) {
      if (!signal.aborted) pushToast({ tone: 'error', text: t('sv.editQueuedFailed', { detail: error instanceof Error ? error.message : String(error) }) });
    }
  }, [agentId, controller, queuedItems, state, t]);
  // Queue edit round-trip: "edit" parks the queued text in the composer
  // (remembering the in-progress draft, quote and notes); confirm replaces it
  // in place, cancel/remove hand the saved state back.
  const handleStartQueueEdit = useCallback(
    (promptId: string) => {
      if (queueEditRef.current !== null || controller === null) return;
      const item = queuedItems.find((entry) => entry.promptId === promptId);
      const block = state.blocks.find(
        (candidate): candidate is UserBlock => candidate.kind === 'user' && candidate.promptId === promptId,
      );
      if (item === undefined || (item.text === '' && (item.media?.length ?? 0) === 0)) return;
      const pathFileMentions = (block?.media ?? item.media ?? []).flatMap((media) => {
        const mention = fileMentionFromPathMedia(media);
        return mention === undefined ? [] : [mention];
      });
      let initialAttachments = retainedAttachmentsFromContent(item.content ?? []);
      const abort = new AbortController();
      const incomplete = controller.contentRefsFor(agentId, { kind: 'prompt', id: promptId }).some((ref) => ref.path[0] === 'content');
      const original = { text: block?.text ?? item.text, presentation: block?.presentation ?? contentTextPresentation(item.content ?? [], '\n\n') };
      const carryovers = parseSelectionCarryovers(original.text, original.presentation);
      const annotationsFromCarryovers = (selections: typeof carryovers.selections) => selections.reduce<readonly SelectionAnnotation[]>(
        (current, note) => addAnnotation(current, note.quote, note.comment, note.source), [],
      );
      const startingAnnotations = annotationsFromCarryovers(carryovers.selections);
      const startingAttachments = [...initialAttachments, ...pathFileMentions];
      const expectedRevision = readQueuedRevision(controller, state, agentId, promptId);
      const edit = {
        promptId, owner: randomUuid(), expectedRevision, abort, loading: incomplete, loadError: false,
        attachments: startingAttachments,
        initialAttachments: startingAttachments,
        initialAnnotations: startingAnnotations,
        initialBody: carryovers.body,
        savedDraft: draftRef.current,
        savedAnnotations: draftSelectionsRef.current,
        original,
      };
      queueEditRef.current = edit;
      setQueueEdit(edit);
      updateDraft(carryovers.body);
      setAnnotations(startingAnnotations);
      const ownsEdit = () => !abort.signal.aborted && composerOwnerActive.current && queueEditRef.current?.owner === edit.owner;
      void (async () => {
        try {
          const content = incomplete ? await controller.readQueuedPromptContent(promptId, abort.signal, ...queueTarget(agentId)) : item.content ?? [];
          abort.signal.throwIfAborted();
          if (!ownsEdit()) return;
          if (content === undefined) throw new Error(t('preview.failed'));
          if (incomplete) {
            const completeAttachments = retainedAttachmentsFromContent(content);
            const previous = initialAttachments;
            const loadedOriginal = { text: content.filter((part) => part.type === 'text').map((part) => part.text).join('\n\n'), presentation: contentTextPresentation(content, '\n\n') };
            const complete = parseSelectionCarryovers(loadedOriginal.text, loadedOriginal.presentation);
            const loadedAnnotations = annotationsFromCarryovers(complete.selections);
            setQueueEdit((current) => current?.owner !== edit.owner ? current : {
              ...current,
              expectedRevision: current.expectedRevision ?? readQueuedRevision(controller, state, agentId, promptId),
              loading: false,
              original: loadedOriginal,
              initialBody: complete.body,
              initialAnnotations: loadedAnnotations,
              attachments: mergeLoadedAttachments(current.attachments, completeAttachments, previous),
              initialAttachments: mergeLoadedAttachments(current.initialAttachments, completeAttachments, previous),
            });
            initialAttachments = completeAttachments;
            updateDraft(complete.body);
            setAnnotations(loadedAnnotations);
          }
          const loaded = await loadMessageEditAttachments({ queuedContent: [...content] }, abort.signal).catch((error: unknown) => {
            abort.signal.throwIfAborted();
            if (ownsEdit()) pushToast({ tone: 'info', text: t('transcript.editAttachmentsLoadFailed'), detail: error instanceof Error ? error.message : String(error) });
            return undefined;
          });
          if (loaded !== undefined) {
            if (!ownsEdit()) {
              revokeAttachmentPreviewUrls(loaded);
              return;
            }
            setQueueEdit((current) => current?.owner !== edit.owner ? current : {
              ...current,
              attachments: mergeLoadedAttachments(current.attachments, loaded, initialAttachments),
              initialAttachments: mergeLoadedAttachments(current.initialAttachments, loaded, initialAttachments),
            });
          }
        } catch (error: unknown) {
          if (!ownsEdit()) return;
          setQueueEdit((current) => current?.owner !== edit.owner ? current : { ...current, loading: false, loadError: true });
          pushToast({ tone: 'error', text: t('sv.editQueuedFailed', { detail: error instanceof Error ? error.message : String(error) }) });
        }
      })();
    },
    [agentId, queuedItems, state, updateDraft, controller, loadMessageEditAttachments, t, composerOwnerActive, draftRef, draftSelectionsRef, queueEditRef, setAnnotations, setQueueEdit],
  );
  const updateQueueEditAttachments = useCallback((next: readonly ComposerAttachment[] | ((previous: readonly ComposerAttachment[]) => readonly ComposerAttachment[])) => {
    const owner = queueEdit?.owner;
    setQueueEdit((current) => current === null || current.owner !== owner || current.loading ? current : {
      ...current,
      attachments: typeof next === 'function' ? next(current.attachments) : next,
    });
  }, [queueEdit?.owner, setQueueEdit]);
  const handleQueueEditLeftQueue = useCallback((editedText?: string, editedAttachments?: readonly ComposerAttachment[]) => {
    const edit = queueEditRef.current;
    if (edit === null) return;
    edit.abort.abort();
    queueEditRef.current = null;
    setQueueEdit(null);
    const currentText = editedText ?? draftRef.current;
    const currentAttachments = editedAttachments ?? edit.attachments;
    const currentAnnotations = draftSelectionsRef.current;
    const textModified = currentText.trim() !== edit.initialBody.trim();
    const addedAttachments = currentAttachments.filter(
      (a) => !edit.initialAttachments.some((init) => sameComposerAttachment(a, init)),
    );
    const attachmentsModified =
      currentAttachments.length !== edit.initialAttachments.length ||
      currentAttachments.some((a, i) => {
        const init = edit.initialAttachments[i];
        return init === undefined || !sameComposerAttachment(a, init);
      });
    const notesModified = areAnnotationsModified(currentAnnotations, edit.initialAnnotations);
    if (textModified || attachmentsModified || notesModified) {
      if (textModified) {
        const mergedDraft = edit.savedDraft.trim() !== '' && currentText.trim() !== '' && edit.savedDraft !== currentText
          ? `${edit.savedDraft}\n\n${currentText}`
          : (currentText.trim() !== '' ? currentText : edit.savedDraft);
        updateDraft(mergedDraft);
      } else {
        updateDraft(edit.savedDraft);
      }
      const carriedAttachments = addedAttachments.length > 0
        ? addedAttachments
        : (attachmentsModified && currentAttachments.length > 0 ? currentAttachments : []);
      if (carriedAttachments.length > 0) {
        setAttachments((current) => [
          ...current,
          ...carriedAttachments.filter((a) => !current.some((existing) => sameComposerAttachment(a, existing))),
        ]);
      }
      const keptSet = new Set(carriedAttachments);
      revokeAttachmentPreviewUrls(edit.attachments.filter((item) => !keptSet.has(item)));
      if (notesModified) {
        const extraNotes = currentAnnotations.filter(
          (note) => !edit.savedAnnotations.some((saved) => sameAnnotation(note, saved)),
        );
        setAnnotations([...edit.savedAnnotations, ...extraNotes]);
      } else {
        setAnnotations(edit.savedAnnotations);
      }
      pushToast({
        tone: 'info',
        text: locale === 'zh'
          ? '原排队消息已开始执行或移出队列，你的修改已保留到输入框草稿中。'
          : 'The queued prompt already started or left the queue; your edits were kept in the draft.',
      });
      return;
    }
    revokeAttachmentPreviewUrls(edit.attachments);
    updateDraft(edit.savedDraft);
    setAnnotations(edit.savedAnnotations);
  }, [updateDraft, locale, draftRef, draftSelectionsRef, queueEditRef, setAnnotations, setAttachments, setQueueEdit]);
  const handleQueueEditConfirm = useCallback(
    (text: string, editedAttachments: readonly ComposerAttachment[], argumentPresentation?: import('@kiki/transcript').TextPresentation): Promise<void> => {
      const edit = queueEdit;
      if (edit === null || edit.loading || edit.loadError) return Promise.resolve();
      const exit = () => {
        if (!composerOwnerActive.current || queueEditRef.current?.owner !== edit.owner) return;
        edit.abort.abort();
        revokeAttachmentPreviewUrls(edit.attachments);
        queueEditRef.current = null;
        setQueueEdit(null);
        updateDraft(edit.savedDraft);
        setAnnotations(edit.savedAnnotations);
      };
      const item = queuedItems.find((entry) => entry.promptId === edit.promptId);
      const carry = selectionCarryoverPresentation(draftSelectionsRef.current, []);
      const prepared = reconcileEditedThreadRefs(edit.original, { text, presentation: argumentPresentation });
      const presentation: import('@kiki/transcript').TextPresentation = {
        spans: [
          ...carry.presentation.spans,
          ...(prepared.presentation?.spans ?? []).map((span) => ({
            ...span,
            start: span.start + carry.prefix.length,
            end: span.end + carry.prefix.length,
          })),
        ],
      };
      const content = buildPromptContent(`${carry.prefix}${prepared.text}`, editedAttachments, presentation);
      if (item === undefined) {
        handleQueueEditLeftQueue(text, editedAttachments);
        return Promise.resolve();
      }
      if (controller === null || content === null) return Promise.resolve();
      const finalText = content.filter((part) => part.type === 'text').map((part) => part.text).join('\n\n');
      const media = content.filter((part) => part.type !== 'text');
      return editQueued(edit.promptId, finalText, media, contentTextPresentation(content, '\n\n'), edit.expectedRevision)
        .then(exit)
        .catch(() => undefined);
    },
    [queueEdit, queuedItems, controller, editQueued, updateDraft, handleQueueEditLeftQueue, composerOwnerActive, draftSelectionsRef, queueEditRef, setAnnotations, setQueueEdit],
  );
  const handleQueueEditCancel = useCallback(() => {
    const edit = queueEditRef.current;
    if (edit === null) return;
    edit.abort.abort();
    revokeAttachmentPreviewUrls(edit.attachments);
    updateDraft(edit.savedDraft);
    setAnnotations(edit.savedAnnotations);
    queueEditRef.current = null;
    setQueueEdit(null);
  }, [updateDraft, queueEditRef, setAnnotations, setQueueEdit]);
  const removingOwnerRef = useRef<string | null>(null);
  const handleQueueEditRemove = useCallback(() => {
    const edit = queueEditRef.current;
    if (edit === null || removingOwnerRef.current === edit.owner) return;
    removingOwnerRef.current = edit.owner;
    void cancelQueued(edit.promptId).then((aborted) => {
      if (removingOwnerRef.current === edit.owner) removingOwnerRef.current = null;
      if (!composerOwnerActive.current || queueEditRef.current?.owner !== edit.owner) return;
      if (aborted === true) {
        edit.abort.abort();
        revokeAttachmentPreviewUrls(edit.attachments);
        queueEditRef.current = null;
        setQueueEdit(null);
        updateDraft(edit.savedDraft);
        setAnnotations(edit.savedAnnotations);
      } else if (aborted === false) {
        handleQueueEditLeftQueue();
      }
    });
  }, [updateDraft, cancelQueued, composerOwnerActive, handleQueueEditLeftQueue, queueEditRef, setAnnotations, setQueueEdit]);
  // Self-heal: if the row being edited leaves the queue (steered, cleared, or
  // aborted from another surface), leave edit mode without discarding modified edits.
  useEffect(() => {
    if (queueEdit === null || !state.loaded) return;
    if (!state.queuedPromptIds.includes(queueEdit.promptId)) {
      handleQueueEditLeftQueue();
    }
  }, [queueEdit, state.loaded, state.queuedPromptIds, handleQueueEditLeftQueue]);
  // Edit hold: while a queued prompt sits in the composer for editing, the
  // engine must not launch it (nor anything queued behind it; prompts ahead
  // of it still run). The server lets an unrenewed hold lapse, so renew it
  // while the edit stays open; leaving the edit (save, cancel, remove, the
  // row vanishing) releases it and the queue resumes in order.
  const editHoldPromptId = queueEdit?.promptId;
  const editHoldOwner = queueEdit?.owner;
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const holdTargetRef = useRef({ controller, agentId });
  holdTargetRef.current = { controller, agentId };
  useEffect(() => {
    if (editHoldPromptId === undefined || editHoldOwner === undefined || controller === null) return;
    let active = true;
    let warned = false;
    let inFlight: Promise<unknown> = Promise.resolve();
    const warn = (error?: unknown) => {
      if (!active || warned) return;
      warned = true;
      pushToast({
        tone: 'info', error,
        text: localeRef.current === 'zh'
          ? '未能暂停该排队消息，若当前轮次结束它可能提前发出（你的修改不会被清空）。'
          : 'Could not hold the queued prompt; if the current turn finishes it may run, while your edits stay safe.',
      });
    };
    const hold = () => {
      if (!active) return;
      inFlight = controller.holdQueued(editHoldPromptId, true, agentId, editHoldOwner).then((held) => {
        if (!held) warn();
      }, warn);
    };
    hold();
    const renew = setInterval(hold, QUEUE_EDIT_HOLD_RENEW_MS);
    return () => {
      active = false;
      clearInterval(renew);
      void inFlight.then(() => {
        if (
          !composerOwnerActive.current ||
          holdTargetRef.current.controller !== controller ||
          holdTargetRef.current.agentId !== agentId ||
          queueEditRef.current?.promptId !== editHoldPromptId ||
          queueEditRef.current?.owner !== editHoldOwner
        ) {
          void controller.holdQueued(editHoldPromptId, false, agentId, editHoldOwner).catch(() => undefined);
        }
      });
    };
  }, [controller, agentId, editHoldPromptId, editHoldOwner, composerOwnerActive, queueEditRef]);
  return { handleStartQueueEdit, handleRemoveQueuedAttachment, updateQueueEditAttachments, handleQueueEditConfirm,
    handleQueueEditCancel, handleQueueEditRemove };
}
