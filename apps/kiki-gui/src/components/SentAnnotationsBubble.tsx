/**
 * SentAnnotationsBubble — the notes a sent user message carried, folded into
 * small bubbles beside that message (annotations no longer mark the timeline;
 * only the composer's draft notes do). Up to three notes get one bubble each
 * (pencil + a preview of the comment); more collapse into a single bubble
 * reading "{count} annotations". Clicking a bubble opens the list: quote +
 * comment per note. Edits and removals write the same local overlay store the
 * old timeline editor used, keyed by the carrying message's id, so overrides
 * made before this change keep applying.
 */

import { memo, useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import {
  annotationOverrideId,
  getAnnotationOverride,
  subscribeAnnotationOverrideIds,
  writeAnnotationOverride,
} from '@kiki/session-core/composer';
import { findFileReferences } from '@kiki/session-core/composer/media';
import { useI18n } from '../i18n';
import { Icon } from './icons';
import { Markdown } from './Markdown';
import { hasBareNetworkHostHint } from './markdown/remarkLinks';
import { AnchoredPopover, usePopover } from './overlays';

interface SentNote {
  readonly id: string;
  readonly quote: string;
  readonly comment: string;
}

/** At most this many notes get their own bubble; past it they merge into one. */
const MAX_NOTE_BUBBLES = 3;
/** Comment preview length in code points before an ellipsis takes over. */
const NOTE_PREVIEW_LENGTH = 7;

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** First few characters of a comment, single line, ellipsized past the cap. */
export function notePreviewText(comment: string): string {
  const flat = oneLine(comment);
  const characters = Array.from(flat);
  return characters.length <= NOTE_PREVIEW_LENGTH
    ? flat
    : `${characters.slice(0, NOTE_PREVIEW_LENGTH).join('')}…`;
}

function sameSentNotes(left: readonly SentNote[], right: readonly SentNote[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.id !== b.id || a.quote !== b.quote || a.comment !== b.comment) return false;
  }
  return true;
}

export const SentAnnotationsBubble = memo(function SentAnnotationsBubble({
  blockId,
  annotations,
}: {
  readonly blockId: string;
  readonly annotations: readonly { quote: string; comment: string }[];
}) {
  const { t, tp } = useI18n();
  // Same id scheme as collectTimelineAnnotations: the annotation segments lead
  // the carry-over prefix, so the ordinal is the index inside `annotations`.
  const baseNotes = useMemo<readonly SentNote[]>(
    () =>
      annotations.map((annotation, ordinal) => ({
        id: annotationOverrideId(annotation.quote, annotation.comment, blockId, ordinal),
        quote: annotation.quote,
        comment: annotation.comment,
      })),
    [blockId, annotations],
  );
  const noteIds = useMemo(() => baseNotes.map((note) => note.id), [baseNotes]);
  const cachedNotesRef = useRef<readonly SentNote[]>(baseNotes);

  const subscribe = useCallback(
    (listener: () => void) =>
      noteIds.length === 0 ? () => {} : subscribeAnnotationOverrideIds(noteIds, listener),
    [noteIds],
  );

  const getSnapshot = useCallback((): readonly SentNote[] => {
    const next: SentNote[] = [];
    for (let index = 0; index < baseNotes.length; index += 1) {
      const note = baseNotes[index]!;
      const override = getAnnotationOverride(note.id);
      if (override?.deleted === true) continue;
      if (override?.comment !== undefined && override.comment !== note.comment) {
        next.push({ id: note.id, quote: note.quote, comment: override.comment });
      } else {
        next.push(note);
      }
    }
    if (sameSentNotes(cachedNotesRef.current, next)) {
      return cachedNotesRef.current;
    }
    cachedNotesRef.current = next;
    return next;
  }, [baseNotes]);

  const notes = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  if (notes.length === 0) return null;

  if (notes.length > MAX_NOTE_BUBBLES) {
    return (
      <NoteBubble
        blockId={blockId}
        notes={notes}
        ariaLabel={tp('transcript.annotation.bubbleAria', notes.length)}
        title={tp('transcript.annotation.bubbleAria', notes.length)}
        label={t('transcript.annotation.bubbleSummary', { count: notes.length })}
      />
    );
  }

  return notes.map((note) => (
    <NoteBubble
      key={note.id}
      blockId={blockId}
      noteId={note.id}
      notes={notes}
      ariaLabel={t('transcript.annotation.openAria', { quote: oneLine(note.quote) })}
      title={oneLine(note.comment)}
      label={notePreviewText(note.comment)}
    />
  ));
});

function NoteBubble({
  blockId,
  noteId,
  notes,
  ariaLabel,
  title,
  label,
}: {
  readonly blockId: string;
  readonly noteId?: string;
  readonly notes: readonly SentNote[];
  readonly ariaLabel: string;
  readonly title: string;
  readonly label: string;
}) {
  const { t } = useI18n();
  const pop = usePopover();

  const saveNote = (id: string, comment: string) => {
    writeAnnotationOverride(id, { ...getAnnotationOverride(id), comment });
  };
  const removeNote = (id: string) => {
    writeAnnotationOverride(id, { ...getAnnotationOverride(id), deleted: true });
  };

  return (
    <>
      <button
        {...pop.triggerProps}
        type="button"
        data-annotation-bubble={blockId}
        data-annotation-bubble-note={noteId}
        aria-label={ariaLabel}
        title={title}
        className="flex h-7 min-w-0 max-w-full items-center gap-1 rounded-full bg-paper px-2 text-[12px] font-normal text-ink-soft shadow-[var(--kiki-sheet-shadow)] transition-colors duration-[var(--kiki-motion-quick)] hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none pointer-coarse:h-9"
      >
        <span aria-hidden className="flex shrink-0 text-accent-ink/80"><Icon name="edit" size={12} /></span>
        <span className="min-w-0 truncate">{label}</span>
      </button>
      <AnchoredPopover
        {...pop.popoverProps}
        label={t('transcript.annotation.notesAria')}
        align="end"
        widthClassName="w-80"
        className="p-1.5"
        data={{ 'data-annotation-bubble-panel': '' }}
      >
        <ul className="max-h-[min(40vh,320px)] overflow-y-auto">
          {notes.map((note) => (
            <SentNoteRow key={note.id} note={note} onSave={saveNote} onRemove={removeNote} />
          ))}
        </ul>
      </AnchoredPopover>
    </>
  );
}

const ROW_ACTION =
  'min-h-7 shrink-0 rounded-md px-1.5 text-[12px] font-normal text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none pointer-coarse:min-h-10';

const NOTE_MARKDOWN_HINT = /[`*_~#[\]|<>]|(?:https?|wss?|ftp):\/\/|www\.|^\s*(?:[-+>]|\d+[.)]\s)/imu;

function hasNoteMarkdown(text: string): boolean {
  return NOTE_MARKDOWN_HINT.test(text) || hasBareNetworkHostHint(text) || findFileReferences(text).length > 0;
}

function SentNoteRow({
  note,
  onSave,
  onRemove,
}: {
  readonly note: SentNote;
  readonly onSave: (id: string, comment: string) => void;
  readonly onRemove: (id: string) => void;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(note.comment);
  const composingRef = useRef(false);
  const trimmed = draft.trim();
  const canSave = trimmed !== '' && trimmed !== note.comment;
  const quoteLabel = oneLine(note.quote);
  const cancel = () => {
    setDraft(note.comment);
    setEditing(false);
  };
  const commit = () => {
    if (!canSave) return;
    onSave(note.id, trimmed);
    setEditing(false);
  };
  return (
    <li data-annotation-bubble-row={note.id} className="rounded-lg px-2 py-1.5 hover:bg-ink/[0.025]">
      <p className="border-l-2 border-accent/50 pl-2 text-[11.5px] leading-snug whitespace-pre-wrap text-ink-faint [overflow-wrap:anywhere]">
        <span aria-hidden>“</span>
        <span data-annotation-bubble-quote className="whitespace-pre-wrap [overflow-wrap:anywhere]">{note.quote}</span>
        <span aria-hidden>”</span>
      </p>
      {editing ? (
        <div className="mt-1.5 flex flex-wrap items-start gap-1.5">
          <textarea
            rows={3}
            data-annotation-bubble-input
            data-autofocus
            autoFocus
            value={draft}
            aria-label={t('annotationTray.editAria', { quote: quoteLabel })}
            onChange={(event) => { setDraft(event.target.value); }}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; }}
            onKeyDown={(event) => {
              event.stopPropagation();
              const imeActive = composingRef.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
              if (imeActive) return;
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.shiftKey) {
                event.preventDefault();
                commit();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                cancel();
              }
            }}
            className="min-h-20 min-w-0 flex-1 resize-y rounded-md border border-hairline bg-paper px-2 py-1.5 text-[12.5px] leading-snug text-ink outline-none focus:border-accent focus:ring-2 focus:ring-selected-ink/20"
          />
          <button type="button" data-annotation-bubble-save disabled={!canSave} onClick={commit}
            className="min-h-8 rounded-md bg-ink/[0.06] px-3 text-[12px] font-normal text-ink transition-colors hover:bg-ink/[0.1] disabled:cursor-not-allowed disabled:opacity-40">
            {t('annotationTray.save')}
          </button>
          <button type="button" onClick={cancel} className={ROW_ACTION}>
            {t('annotationTray.cancel')}
          </button>
        </div>
      ) : (
        <div className="mt-1 flex items-start gap-1">
          {hasNoteMarkdown(note.comment) ? (
            <div data-annotation-bubble-comment className="min-w-0 flex-1 text-[13px] leading-snug text-ink [overflow-wrap:anywhere]">
              <Markdown text={note.comment} mode="static" variant="compact" preserveLineBreaks />
            </div>
          ) : (
            <p className="min-w-0 flex-1 text-[13px] leading-snug whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">
              <span data-annotation-bubble-comment className="whitespace-pre-wrap [overflow-wrap:anywhere]">{note.comment}</span>
            </p>
          )}
          <button
            type="button"
            data-annotation-bubble-edit
            onClick={() => { setDraft(note.comment); setEditing(true); }}
            aria-label={t('annotationTray.editAria', { quote: quoteLabel })}
            title={t('annotationTray.edit')}
            className={`${ROW_ACTION} w-7 justify-center px-0 pointer-coarse:w-10`}
          >
            <Icon name="edit" size={12} />
          </button>
          <button
            type="button"
            data-annotation-bubble-remove
            onClick={() => { onRemove(note.id); }}
            aria-label={t('transcript.annotation.remove')}
            title={t('transcript.annotation.remove')}
            className={`${ROW_ACTION} w-7 justify-center px-0 hover:bg-danger/[0.08] hover:text-danger pointer-coarse:w-10`}
          >
            <Icon name="close" size={12} />
          </button>
        </div>
      )}
    </li>
  );
}
