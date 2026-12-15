import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { shiftTextPresentation, type TextPresentation } from '@kiki/transcript';
import { hasGoalPausedDetail, sessionActionErrorText } from '@kiki/session-core/commands';
import { API_CODES, type SessionCursor } from '@kiki/session-core/transport';
import type { UserBlock } from '@kiki/session-core/session';
import {
  fileMentionFromPathMedia,
  findThreadRefs,
  parseSelectionCarryovers,
  prepareThreadRefContext,
  reconcileEditedThreadRefs,
  retainedAttachmentFromMediaRef,
  retainedAttachmentsFromContent,
  revokeAttachmentPreviewUrl,
  revokeAttachmentPreviewUrls,
  sameComposerAttachment,
  selectionCarryoverPresentation,
  type ComposerAttachment,
} from '@kiki/session-core/composer';
import type { MediaRef } from '@kiki/session-core/composer/media';
import { useI18n } from '../../i18n';
import { useThreadRefDirectory } from '../../lib/threadRefs';
import { Composer } from '../Composer';
import { mergeLoadedAttachments } from '../RowActions';
import type { TranscriptRowActions } from '../Transcript';
import { useRegisterEditingBlock, useTranscriptCursor, useTranscriptTailSignature } from '../timeline/useTimelineRows';
import { useTranscriptTarget } from '../transcriptDetail';
import {
  clearMessageEditDraft,
  messageEditDraftKey,
  readMessageEditDraft,
  writeMessageEditDraft,
} from './editDraftStore';
import { displayUserMessageText, editableUserMessageText } from './messageSource';

interface PendingDetailAttachment {
  readonly detailId: string;
  readonly media: MediaRef;
}

function seedAttachmentsFromBlock(block: UserBlock): {
  readonly attachments: readonly ComposerAttachment[];
  readonly pendingDetails: readonly PendingDetailAttachment[];
} {
  if (block.queuedContent !== undefined) {
    return {
      attachments: retainedAttachmentsFromContent(block.queuedContent),
      pendingDetails: [],
    };
  }
  if (block.media === undefined || block.media.length === 0) {
    return { attachments: [], pendingDetails: [] };
  }
  const attachments: ComposerAttachment[] = [];
  const pendingDetails: PendingDetailAttachment[] = [];
  for (const mediaItem of block.media) {
    const retained = retainedAttachmentFromMediaRef(mediaItem);
    if (retained !== undefined) {
      attachments.push(retained);
      continue;
    }
    const mention = fileMentionFromPathMedia(mediaItem);
    if (mention !== undefined) {
      attachments.push(mention);
      continue;
    }
    if (mediaItem.detail !== undefined) {
      pendingDetails.push({
        detailId: `${mediaItem.detail.agentId}:${mediaItem.detail.attachmentId}`,
        media: mediaItem,
      });
    }
  }
  return { attachments, pendingDetails };
}

function concreteCursor(cursor: SessionCursor | undefined): SessionCursor | undefined {
  if (cursor === undefined) return undefined;
  if (cursor.epoch === undefined && cursor.seq === 0) return undefined;
  return { seq: cursor.seq, epoch: cursor.epoch };
}

function cursorKey(cursor: SessionCursor | undefined): string {
  return cursor === undefined ? '' : `${cursor.epoch ?? ''}:${cursor.seq}`;
}

function isCursorMismatchError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === API_CODES.SESSION_CURSOR_MISMATCH
  );
}

function stripAttachmentPreview(item: ComposerAttachment): ComposerAttachment {
  if (item.kind === 'retained') {
    return item.previewUrl === undefined ? item : { ...item, previewUrl: undefined };
  }
  if (item.kind === 'image') {
    return item.previewUrl === '' ? item : { ...item, previewUrl: '' };
  }
  return item;
}

function attachmentsDiffer(
  current: readonly ComposerAttachment[],
  initial: readonly ComposerAttachment[],
): boolean {
  if (current.length !== initial.length) return true;
  return current.some((item, index) => {
    const baseline = initial[index];
    return baseline === undefined || !sameComposerAttachment(item, baseline);
  });
}

export function EditUserRow({
  block,
  rowActions,
  onClose,
}: {
  block: UserBlock;
  rowActions: Pick<TranscriptRowActions, 'onEditMessage' | 'loadEditAttachments'> & Partial<Pick<TranscriptRowActions, 'disabled' | 'disabledReason'>>;
  onClose: () => void;
}) {
  useRegisterEditingBlock(block.id);
  const display = useMemo(() => displayUserMessageText(block), [block]);
  const carry = useMemo(() => parseSelectionCarryovers(display.text, display.presentation), [display.text, display.presentation]);
  const bodyText = carry.body;
  const editInitialText = useMemo(() => {
    if (display.text === block.text) return bodyText;
    return editableUserMessageText(block);
  }, [display.text, block, bodyText]);
  const initialSeed = useMemo(() => seedAttachmentsFromBlock(block), [block]);
  const threadRefDirectory = useThreadRefDirectory(
    useMemo(() => findThreadRefs(bodyText).map((ref) => ref.sessionId), [bodyText]),
  );
  return (
    <UserMessageEditor
      messageKey={block.userMessageId ?? block.id}
      blockText={block.text}
      initialText={editInitialText}
      initialAttachments={initialSeed.attachments}
      initialPendingDetails={initialSeed.pendingDetails}
      rowDisabled={rowActions.disabled === true}
      rowDisabledReason={rowActions.disabledReason}
      loadAttachments={rowActions.loadEditAttachments === undefined ? undefined : (signal) => rowActions.loadEditAttachments!(block, signal)}
      onSubmit={async (text, attachments, editedPresentation, expectedCursor) => {
        const prepared = reconcileEditedThreadRefs(block, editedPresentation === undefined
          ? prepareThreadRefContext(text, threadRefDirectory.info)
          : { text, presentation: editedPresentation });
        const selections = selectionCarryoverPresentation(carry.selections, []);
        const presentation = { spans: [...selections.presentation.spans, ...(shiftTextPresentation(prepared.presentation, selections.prefix.length)?.spans ?? [])] };
        const submitted = expectedCursor === undefined
          ? await rowActions.onEditMessage(block, selections.prefix + prepared.text, attachments, presentation)
          : await rowActions.onEditMessage(block, selections.prefix + prepared.text, attachments, presentation, expectedCursor);
        if (submitted !== false) onClose();
        return submitted;
      }}
      onCancel={onClose}
    />
  );
}

function UserMessageEditor({
  messageKey,
  blockText,
  initialText,
  initialAttachments = [],
  initialPendingDetails = [],
  rowDisabled = false,
  rowDisabledReason,
  loadAttachments,
  onSubmit,
  onCancel,
}: {
  messageKey: string;
  blockText: string;
  initialText: string;
  initialAttachments?: readonly ComposerAttachment[];
  initialPendingDetails?: readonly PendingDetailAttachment[];
  rowDisabled?: boolean;
  rowDisabledReason?: string;
  loadAttachments?: (signal: AbortSignal) => Promise<readonly ComposerAttachment[]>;
  onSubmit: (
    text: string,
    attachments: readonly ComposerAttachment[],
    presentation?: TextPresentation,
    expectedCursor?: SessionCursor,
  ) => boolean | void | Promise<boolean | void>;
  onCancel: () => void;
}) {
  const { t, locale } = useI18n();
  const target = useTranscriptTarget();
  const tailSignature = useTranscriptTailSignature();
  const sessionCursor = useTranscriptCursor();
  const draftKey = messageEditDraftKey(target?.sessionId, target?.agentId, messageKey);
  const restoredDraft = useMemo(() => readMessageEditDraft(draftKey), [draftKey]);

  const [text, setText] = useState(() => restoredDraft?.text ?? initialText);
  const [attachments, setAttachments] = useState<readonly ComposerAttachment[]>(() => restoredDraft?.attachments ?? initialAttachments);
  const [removedDetailIds, setRemovedDetailIds] = useState<readonly string[]>(() => restoredDraft?.removedDetailIds ?? []);
  const [removedAttachments, setRemovedAttachments] = useState<readonly ComposerAttachment[]>(() => restoredDraft?.removedAttachments ?? []);
  const [pendingDetails, setPendingDetails] = useState<readonly PendingDetailAttachment[]>(() => {
    const removed = new Set(restoredDraft?.removedDetailIds ?? []);
    const restoredDetailIds = new Set(
      (restoredDraft?.attachments ?? []).flatMap((item) => item.kind === 'retained' && item.detailId !== undefined ? [item.detailId] : []),
    );
    return initialPendingDetails.filter((item) => !removed.has(item.detailId) && !restoredDetailIds.has(item.detailId));
  });
  const [loading, setLoading] = useState(loadAttachments !== undefined);
  const [loadError, setLoadError] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitGoalPaused, setSubmitGoalPaused] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [cursorMismatchKey, setCursorMismatchKey] = useState<string | null>(null);
  const [baseline, setBaseline] = useState(() => ({
    text: restoredDraft?.baselineText ?? blockText,
    tailSignature: restoredDraft?.baselineTailSignature ?? tailSignature,
    cursor: restoredDraft !== undefined ? restoredDraft.baselineCursor : concreteCursor(sessionCursor),
  }));

  const loaderRef = useRef(loadAttachments);
  loaderRef.current = loadAttachments;
  const initialRef = useRef(initialAttachments);
  const initialTextRef = useRef(initialText);
  initialTextRef.current = initialText;
  const textRef = useRef(text);
  textRef.current = text;
  const baselineRef = useRef(baseline);
  baselineRef.current = baseline;
  const removedDetailIdsRef = useRef(removedDetailIds);
  removedDetailIdsRef.current = removedDetailIds;
  const removedAttachmentsRef = useRef(removedAttachments);
  removedAttachmentsRef.current = removedAttachments;
  const failedSnapshotRef = useRef<readonly ComposerAttachment[]>([]);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const closedExplicitlyRef = useRef(false);
  const mountedRef = useRef(true);

  // Persist uncommitted edit draft synchronously from user actions (and Composer's
  // unmount flush) so rapid row switches never lose typed edits (E19).
  const persistDraft = useCallback((
    nextText: string,
    nextAttachments: readonly ComposerAttachment[],
    nextRemovedDetailIds: readonly string[],
    nextRemovedAttachments: readonly ComposerAttachment[],
  ) => {
    if (closedExplicitlyRef.current) return;
    const dirty =
      nextText !== initialTextRef.current ||
      nextRemovedDetailIds.length > 0 ||
      nextRemovedAttachments.length > 0 ||
      attachmentsDiffer(nextAttachments, initialRef.current);
    if (dirty) {
      writeMessageEditDraft(draftKey, {
        text: nextText,
        attachments: nextAttachments,
        removedDetailIds: nextRemovedDetailIds,
        removedAttachments: nextRemovedAttachments,
        baselineText: baselineRef.current.text,
        baselineTailSignature: baselineRef.current.tailSignature,
        baselineCursor: baselineRef.current.cursor,
        updatedAt: Date.now(),
      });
    } else {
      clearMessageEditDraft(draftKey, false);
    }
  }, [draftKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (closedExplicitlyRef.current) return;
      const saved = readMessageEditDraft(draftKey);
      if (saved === undefined) {
        revokeAttachmentPreviewUrls(attachmentsRef.current);
      } else {
        const kept = new Set(saved.attachments);
        for (const item of attachmentsRef.current) {
          if (!kept.has(item)) revokeAttachmentPreviewUrl(item);
        }
      }
    };
  }, [draftKey]);

  useEffect(() => {
    const load = loaderRef.current;
    if (load === undefined) {
      setLoading(false);
      return;
    }
    let active = true;
    const abort = new AbortController();
    setLoading(true);
    setLoadError(false);
    void load(abort.signal).then((media) => {
      if (!active) {
        revokeAttachmentPreviewUrls(media);
        return;
      }
      const removedIds = new Set(removedDetailIdsRef.current);
      const removedItems = removedAttachmentsRef.current;
      const filtered: ComposerAttachment[] = [];
      for (const item of media) {
        if (
          (item.kind === 'retained' && item.detailId !== undefined && removedIds.has(item.detailId)) ||
          removedItems.some((candidate) => sameComposerAttachment(item, candidate))
        ) {
          revokeAttachmentPreviewUrl(item);
          continue;
        }
        filtered.push(item);
      }
      failedSnapshotRef.current = [];
      const merged = mergeLoadedAttachments(attachmentsRef.current, filtered, initialRef.current);
      attachmentsRef.current = merged;
      setAttachments(merged);
      setPendingDetails([]);
    })
      .catch(() => {
        if (!active) return;
        failedSnapshotRef.current = initialRef.current;
        setLoadError(true);
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; abort.abort(); };
  }, [attempt]);

  const handleAttachmentsChange = useCallback(
    (next: readonly ComposerAttachment[] | ((previous: readonly ComposerAttachment[]) => readonly ComposerAttachment[])) => {
      setSubmitError(null);
      const current = attachmentsRef.current;
      const resolved = typeof next === 'function' ? next(current) : next;
      const removed = current.filter((item) => !resolved.includes(item));
      const added = resolved.filter((item) => !current.includes(item));
      let nextRemovedDetailIds = removedDetailIdsRef.current;
      let nextRemovedAttachments = removedAttachmentsRef.current;
      if (removed.length > 0 || added.length > 0) {
        const detailIdSet = new Set(nextRemovedDetailIds);
        const removedList = [...nextRemovedAttachments];
        for (const item of removed) {
          revokeAttachmentPreviewUrl(item);
          if (item.kind === 'retained' && item.detailId !== undefined) {
            detailIdSet.add(item.detailId);
          }
          if (!removedList.some((existing) => sameComposerAttachment(existing, item))) {
            removedList.push(stripAttachmentPreview(item));
          }
        }
        for (const item of added) {
          if (item.kind === 'retained' && item.detailId !== undefined) {
            detailIdSet.delete(item.detailId);
          }
          for (let i = removedList.length - 1; i >= 0; i -= 1) {
            if (sameComposerAttachment(removedList[i]!, item)) {
              removedList.splice(i, 1);
            }
          }
        }
        const nextIds = [...detailIdSet];
        if (
          nextIds.length !== nextRemovedDetailIds.length ||
          nextIds.some((id, idx) => id !== nextRemovedDetailIds[idx])
        ) {
          nextRemovedDetailIds = nextIds;
          removedDetailIdsRef.current = nextIds;
          setRemovedDetailIds(nextIds);
        }
        if (
          removedList.length !== nextRemovedAttachments.length ||
          removedList.some((item, idx) => !sameComposerAttachment(item, nextRemovedAttachments[idx]!))
        ) {
          nextRemovedAttachments = removedList;
          removedAttachmentsRef.current = removedList;
          setRemovedAttachments(removedList);
        }
      }
      if (failedSnapshotRef.current.length > 0) {
        const stillHasFailed = failedSnapshotRef.current.some((failed) =>
          resolved.some((item) => sameComposerAttachment(item, failed)),
        );
        if (!stillHasFailed && pendingDetails.length === 0) {
          failedSnapshotRef.current = [];
          setLoadError(false);
        }
      }
      attachmentsRef.current = resolved;
      setAttachments(resolved);
      persistDraft(textRef.current, resolved, nextRemovedDetailIds, nextRemovedAttachments);
    },
    [pendingDetails.length, persistDraft],
  );

  const handleRemovePendingDetail = useCallback((detailId: string) => {
    setSubmitError(null);
    const current = removedDetailIdsRef.current;
    const nextIds = current.includes(detailId) ? current : [...current, detailId];
    removedDetailIdsRef.current = nextIds;
    setRemovedDetailIds(nextIds);
    persistDraft(textRef.current, attachmentsRef.current, nextIds, removedAttachmentsRef.current);
    setPendingDetails((items) => {
      const next = items.filter((item) => item.detailId !== detailId);
      if (next.length === 0 && failedSnapshotRef.current.length === 0) {
        setLoadError(false);
      } else if (next.length === 0 && initialPendingDetails.length > 0) {
        failedSnapshotRef.current = [];
        setLoadError(false);
      }
      return next;
    });
  }, [initialPendingDetails.length, persistDraft]);

  const hasConflict =
    blockText !== baseline.text ||
    (baseline.tailSignature !== '' && tailSignature !== '' && tailSignature !== baseline.tailSignature) ||
    (cursorMismatchKey !== null && cursorKey(baseline.cursor) === cursorMismatchKey);

  const handleConfirmConflict = useCallback(() => {
    const nextBaseline = {
      text: blockText,
      tailSignature,
      cursor: concreteCursor(sessionCursor),
    };
    baselineRef.current = nextBaseline;
    setBaseline(nextBaseline);
    setCursorMismatchKey(null);
    setSubmitError(null);
    persistDraft(
      textRef.current,
      attachmentsRef.current,
      removedDetailIdsRef.current,
      removedAttachmentsRef.current,
    );
  }, [blockText, persistDraft, sessionCursor, tailSignature]);

  const handleReloadConflict = useCallback(() => {
    revokeAttachmentPreviewUrls(attachmentsRef.current);
    clearMessageEditDraft(draftKey, false);
    textRef.current = initialText;
    attachmentsRef.current = initialAttachments;
    removedDetailIdsRef.current = [];
    removedAttachmentsRef.current = [];
    const nextBaseline = { text: blockText, tailSignature, cursor: concreteCursor(sessionCursor) };
    baselineRef.current = nextBaseline;
    setText(initialText);
    setAttachments(initialAttachments);
    setRemovedDetailIds([]);
    setRemovedAttachments([]);
    setPendingDetails(initialPendingDetails);
    setSubmitError(null);
    setCursorMismatchKey(null);
    setBaseline(nextBaseline);
    if (loaderRef.current !== undefined) {
      setAttempt((value) => value + 1);
    }
  }, [blockText, draftKey, initialAttachments, initialPendingDetails, initialText, sessionCursor, tailSignature]);

  const cancel = () => {
    if (submitting) return;
    closedExplicitlyRef.current = true;
    clearMessageEditDraft(draftKey, false);
    revokeAttachmentPreviewUrls(attachmentsRef.current);
    onCancel();
  };

  const hasPendingDetails = pendingDetails.length > 0;
  const effectiveSendDisabled = rowDisabled || loading || loadError || hasPendingDetails || submitting || hasConflict;
  const effectiveSendDisabledTitle =
    loading
      ? t('preview.loading')
      : loadError || hasPendingDetails
        ? t('preview.failed')
        : hasConflict
          ? t('transcript.editConflict')
          : rowDisabled
            ? (rowDisabledReason ?? t('transcript.actionsBusyTitle'))
            : undefined;

  return (
    <div data-edit-editor className="w-full max-w-[85%]">
      <Composer
        busy={false}
        disabled={submitting}
        sendDisabled={effectiveSendDisabled}
        sendDisabledTitle={effectiveSendDisabledTitle}
        variant="subagent" messageEditing autoFocus
        sessionId={target?.sessionId} agentId={target?.agentId}
        attachmentScopeKey={`edit:${messageKey}`}
        value={text}
        onChange={(nextValue) => {
          textRef.current = nextValue;
          persistDraft(nextValue, attachmentsRef.current, removedDetailIdsRef.current, removedAttachmentsRef.current);
          if (mountedRef.current) {
            setSubmitError(null);
            setSubmitGoalPaused(false);
            setText(nextValue);
          }
        }}
        attachments={attachments}
        onChangeAttachments={handleAttachmentsChange}
        model={undefined} defaultModel={undefined} serverDefaultModel={undefined}
        modelSource="server-default" agentProfileCatalogMode={{ mode: 'global' }}
        permissionMode="manual" planMode={false} efforts={undefined} effort={undefined}
        onChangeModel={() => {}} onChangePermissionMode={() => {}}
        onChangePlanMode={() => {}} onChangeEffort={() => {}}
        onQueueEditCancel={cancel}
        onSend={async (body, media, options) => {
          setSubmitting(true);
          setSubmitError(null);
          setSubmitGoalPaused(false);
          const submittedCursor = baselineRef.current.cursor;
          try {
            const submitted = await onSubmit(body, media, options?.presentation, submittedCursor);
            if (submitted !== false) {
              closedExplicitlyRef.current = true;
              clearMessageEditDraft(draftKey, false);
              revokeAttachmentPreviewUrls(attachmentsRef.current);
            }
          } catch (error: unknown) {
            if (mountedRef.current) {
              if (isCursorMismatchError(error)) {
                setCursorMismatchKey(cursorKey(submittedCursor));
              }
              setSubmitError(sessionActionErrorText(locale, error));
              setSubmitGoalPaused(hasGoalPausedDetail(error));
            }
          } finally {
            if (mountedRef.current) setSubmitting(false);
          }
        }}
      />
      {hasPendingDetails ? (
        <div data-edit-pending-attachments className="mt-2 flex flex-wrap items-center gap-1.5 px-1">
          {pendingDetails.map((item) => {
            const label = item.media.name ?? item.media.kind;
            return (
              <span
                key={item.detailId}
                data-edit-pending-attachment={item.detailId}
                className="inline-flex items-center gap-1.5 rounded-md border border-dashed border-hairline-strong bg-paper px-2 py-0.5 text-[11px] text-ink-soft"
              >
                <span className="max-w-[12rem] truncate">{label}</span>
                <span className="text-ink-faint">
                  {loading ? t('preview.loading') : t('transcript.editAttachmentUnresolved')}
                </span>
                <button
                  type="button"
                  data-edit-pending-remove={item.detailId}
                  aria-label={t('transcript.editAttachmentRemove', { name: label })}
                  disabled={submitting}
                  onClick={() => { handleRemovePendingDetail(item.detailId); }}
                  className="cursor-pointer text-ink-faint underline-offset-2 hover:text-ink hover:underline disabled:opacity-40"
                >
                  {t('common.remove')}
                </button>
              </span>
            );
          })}
        </div>
      ) : null}
      {loadError ? (
        <div className="mt-2 flex items-center gap-3 px-1">
          <button
            type="button"
            data-edit-retry
            onClick={() => { setAttempt((value) => value + 1); }}
            className="cursor-pointer text-[11px] text-danger hover:underline"
          >
            {t('preview.failed')} · {t('transcript.detail.retry')}
          </button>
        </div>
      ) : null}
      {hasConflict ? (
        <div
          role="alert"
          data-edit-conflict
          className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-amber-rule/40 bg-amber-card px-2.5 py-1.5 text-[11.5px] text-amber-ink"
        >
          <span className="min-w-0 flex-1">{t('transcript.editConflict')}</span>
          <span className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              data-edit-conflict-reload
              onClick={handleReloadConflict}
              className="cursor-pointer font-normal underline underline-offset-2 hover:opacity-80"
            >
              {t('transcript.editConflictReload')}
            </button>
            <button
              type="button"
              data-edit-conflict-confirm
              onClick={handleConfirmConflict}
              className="cursor-pointer font-normal underline underline-offset-2 hover:opacity-80"
            >
              {t('transcript.editConflictConfirm')}
            </button>
          </span>
        </div>
      ) : null}
      {submitError !== null ? (
        <div
          role="alert"
          data-edit-error
          className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-danger/30 bg-danger/[0.06] px-2.5 py-1.5 text-[11.5px] text-danger"
        >
          <span className="min-w-0 flex-1">
            <span>{t('action.editFailed', { detail: submitError })}</span>
            {submitGoalPaused ? (
              <span data-edit-goal-paused className="mt-1 block text-ink-soft">
                {t('transcript.goalRemainsPausedOnErrorNotice')}
              </span>
            ) : null}
          </span>
          <button
            type="button"
            data-edit-error-dismiss
            onClick={() => {
              setSubmitError(null);
              setSubmitGoalPaused(false);
            }}
            className="shrink-0 cursor-pointer font-normal text-danger/80 underline-offset-2 hover:text-danger hover:underline"
          >
            {t('transcript.editErrorDismiss')}
          </button>
        </div>
      ) : null}
    </div>
  );
}
