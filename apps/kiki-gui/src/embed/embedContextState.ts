import type { ComposerAttachment, SelectionQuote } from '@kiki/session-core/composer';

import {
  fileMentionFromEmbedFile,
  imageAttachmentFromEmbedImage,
  quoteFromEmbedQuote,
  type EmbedContextMessage,
} from './protocol';

export const DEFAULT_EMBED_CONTEXT_KEY = 'default';

export interface EmbedContextEntry {
  readonly attachments: readonly ComposerAttachment[];
  readonly quoteIds: readonly string[];
  readonly text: string | undefined;
}

export interface EmbedContextOwnership {
  readonly byKey: ReadonlyMap<string, EmbedContextEntry>;
}

export function emptyEmbedContextOwnership(): EmbedContextOwnership {
  return { byKey: new Map() };
}

export interface EmbedContextSnapshot {
  readonly draft: string;
  readonly attachments: readonly ComposerAttachment[];
  readonly quotes: readonly SelectionQuote[];
  readonly ownership: EmbedContextOwnership;
}

function normalizeContextKey(key: string | undefined): string {
  const trimmed = key?.trim();
  return trimmed !== undefined && trimmed !== '' ? trimmed : DEFAULT_EMBED_CONTEXT_KEY;
}

function removeTextSegment(draft: string, segment: string): string {
  if (segment === '') return draft;
  const idx = draft.indexOf(segment);
  if (idx < 0) return draft;
  const before = draft.slice(0, idx);
  const after = draft.slice(idx + segment.length);
  if (before === '' && after === '') return '';
  if (before === '') return after.replace(/^\n{1,2}/u, '');
  if (after === '') return before.replace(/\n{1,2}$/u, '');
  const trimmedBefore = before.replace(/\n+$/u, '');
  const trimmedAfter = after.replace(/^\n+/u, '');
  return trimmedBefore === '' ? trimmedAfter : trimmedAfter === '' ? trimmedBefore : `${trimmedBefore}\n\n${trimmedAfter}`;
}

function applyDraftTextUpsert(
  currentDraft: string,
  previousSegment: string | undefined,
  nextSegment: string,
): string {
  if (previousSegment !== undefined && previousSegment !== '') {
    if (currentDraft === previousSegment) return nextSegment;
    const idx = currentDraft.indexOf(previousSegment);
    if (idx >= 0) {
      if (nextSegment === '') return removeTextSegment(currentDraft, previousSegment);
      return `${currentDraft.slice(0, idx)}${nextSegment}${currentDraft.slice(idx + previousSegment.length)}`;
    }
  }
  if (nextSegment === '') return currentDraft;
  return currentDraft.trim() === '' ? nextSegment : `${currentDraft}\n\n${nextSegment}`;
}

/**
 * Pure state transition for `kiki-embed:context` (`upsert` / `remove` / `clear`).
 * Preserves manually added user attachments, quotes, and unrelated draft text
 * while keeping every `contextKey` idempotent and individually removable.
 */
export function applyEmbedContextMessage(
  snapshot: EmbedContextSnapshot,
  message: EmbedContextMessage,
): EmbedContextSnapshot {
  const { draft, attachments, quotes, ownership } = snapshot;

  if (message.action === 'clear') {
    const ownedAttachments = new Set<ComposerAttachment>();
    const ownedQuoteIds = new Set<string>();
    let nextDraft = draft;
    for (const entry of ownership.byKey.values()) {
      for (const item of entry.attachments) ownedAttachments.add(item);
      for (const id of entry.quoteIds) ownedQuoteIds.add(id);
      if (entry.text !== undefined) {
        nextDraft = removeTextSegment(nextDraft, entry.text);
      }
    }
    return {
      draft: nextDraft,
      attachments: attachments.filter((item) => !ownedAttachments.has(item)),
      quotes: quotes.filter((item) => !ownedQuoteIds.has(item.id)),
      ownership: emptyEmbedContextOwnership(),
    };
  }

  const key = normalizeContextKey(message.contextKey);
  const existing = ownership.byKey.get(key);

  if (message.action === 'remove') {
    if (existing === undefined) return snapshot;
    const ownedQuoteIds = new Set(existing.quoteIds);
    const nextByKey = new Map(ownership.byKey);
    nextByKey.delete(key);
    const stillReferenced = new Set<ComposerAttachment>();
    for (const entry of nextByKey.values()) {
      for (const item of entry.attachments) stillReferenced.add(item);
    }
    const dropAttachments = new Set(
      existing.attachments.filter((item) => !stillReferenced.has(item)),
    );
    return {
      draft: existing.text !== undefined ? removeTextSegment(draft, existing.text) : draft,
      attachments: attachments.filter((item) => !dropAttachments.has(item)),
      quotes: quotes.filter((item) => !ownedQuoteIds.has(item.id)),
      ownership: { byKey: nextByKey },
    };
  }

  // action === 'upsert'
  const previousAttachments = new Set(existing?.attachments ?? []);
  const previousQuoteIds = new Set(existing?.quoteIds ?? []);

  const nextFiles = message.files !== undefined
    ? message.files.map(fileMentionFromEmbedFile)
    : existing?.attachments.filter((item) => item.kind === 'file') ?? [];

  const nextImages: ComposerAttachment[] = message.images !== undefined
    ? message.images
      .map(imageAttachmentFromEmbedImage)
      .filter((item): item is NonNullable<typeof item> => item !== null)
    : existing?.attachments.filter((item) => item.kind === 'image') ?? [];

  const otherOwnedAttachments = new Set<ComposerAttachment>();
  for (const [otherKey, entry] of ownership.byKey.entries()) {
    if (otherKey === key) continue;
    for (const item of entry.attachments) otherOwnedAttachments.add(item);
  }
  const retainedAttachments = attachments.filter(
    (item) => !previousAttachments.has(item) || otherOwnedAttachments.has(item),
  );
  const nextKeyAttachments: ComposerAttachment[] = [];
  const addedAttachments: ComposerAttachment[] = [];
  for (const file of nextFiles) {
    const existingLive = retainedAttachments.find(
      (item) => item.kind === 'file' && item.path === file.path,
    ) ?? addedAttachments.find(
      (item) => item.kind === 'file' && item.path === file.path,
    );
    if (existingLive !== undefined) {
      if (otherOwnedAttachments.has(existingLive) && !nextKeyAttachments.includes(existingLive)) {
        nextKeyAttachments.push(existingLive);
      }
      continue;
    }
    addedAttachments.push(file);
    nextKeyAttachments.push(file);
  }
  for (const img of nextImages) {
    addedAttachments.push(img);
    nextKeyAttachments.push(img);
  }
  const nextAttachments = [...retainedAttachments, ...addedAttachments];

  let nextQuotes = quotes;
  let nextKeyQuoteIds: readonly string[] = existing?.quoteIds ?? [];
  if (message.quotes !== undefined) {
    const builtQuotes = message.quotes.map((item, idx) => quoteFromEmbedQuote(key, idx, item));
    const retainedQuotes = quotes.filter((item) => !previousQuoteIds.has(item.id));
    nextQuotes = [...retainedQuotes, ...builtQuotes];
    nextKeyQuoteIds = builtQuotes.map((item) => item.id);
  }

  let nextDraft = draft;
  let nextTrackedText = existing?.text;
  if (message.text !== undefined) {
    nextDraft = applyDraftTextUpsert(draft, existing?.text, message.text);
    nextTrackedText = message.text === '' ? undefined : message.text;
  }

  const nextByKey = new Map(ownership.byKey);
  if (nextKeyAttachments.length === 0 && nextKeyQuoteIds.length === 0 && nextTrackedText === undefined) {
    nextByKey.delete(key);
  } else {
    nextByKey.set(key, {
      attachments: nextKeyAttachments,
      quoteIds: nextKeyQuoteIds,
      text: nextTrackedText,
    });
  }

  return {
    draft: nextDraft,
    attachments: nextAttachments,
    quotes: nextQuotes,
    ownership: { byKey: nextByKey },
  };
}

/** Reconcile ownership when the user manually removes attachments via `×` or sends. */
export function pruneEmbedAttachmentOwnership(
  ownership: EmbedContextOwnership,
  liveAttachments: readonly ComposerAttachment[],
): EmbedContextOwnership {
  if (ownership.byKey.size === 0) return ownership;
  const live = new Set(liveAttachments);
  let changed = false;
  const nextByKey = new Map<string, EmbedContextEntry>();
  for (const [key, entry] of ownership.byKey.entries()) {
    const kept = entry.attachments.filter((item) => live.has(item));
    if (kept.length !== entry.attachments.length) changed = true;
    if (kept.length > 0 || entry.quoteIds.length > 0 || entry.text !== undefined) {
      nextByKey.set(key, kept.length === entry.attachments.length ? entry : { ...entry, attachments: kept });
    } else {
      changed = true;
    }
  }
  return changed ? { byKey: nextByKey } : ownership;
}

/** Reconcile ownership when the user manually dismisses a quote chip via `×` or sends. */
export function pruneEmbedQuoteOwnership(
  ownership: EmbedContextOwnership,
  liveQuotes: readonly SelectionQuote[],
): EmbedContextOwnership {
  if (ownership.byKey.size === 0) return ownership;
  const liveIds = new Set(liveQuotes.map((item) => item.id));
  let changed = false;
  const nextByKey = new Map<string, EmbedContextEntry>();
  for (const [key, entry] of ownership.byKey.entries()) {
    const keptIds = entry.quoteIds.filter((id) => liveIds.has(id));
    if (keptIds.length !== entry.quoteIds.length) changed = true;
    if (entry.attachments.length > 0 || keptIds.length > 0 || entry.text !== undefined) {
      nextByKey.set(key, keptIds.length === entry.quoteIds.length ? entry : { ...entry, quoteIds: keptIds });
    } else {
      changed = true;
    }
  }
  return changed ? { byKey: nextByKey } : ownership;
}

export interface EmbedLiveComposerState {
  readonly draft: string;
  readonly attachments: readonly ComposerAttachment[];
  readonly quotes: readonly SelectionQuote[];
}

/**
 * Reconcile ownership against the full surviving live composer state after
 * releasing a submitted turn, preserving ownership for any concurrent items
 * that were not cleared by the submission.
 */
export function pruneEmbedOwnershipForLiveState(
  ownership: EmbedContextOwnership,
  live: EmbedLiveComposerState,
): EmbedContextOwnership {
  if (ownership.byKey.size === 0) return ownership;
  const liveAttachments = new Set(live.attachments);
  const liveQuoteIds = new Set(live.quotes.map((item) => item.id));
  let changed = false;
  const nextByKey = new Map<string, EmbedContextEntry>();
  for (const [key, entry] of ownership.byKey.entries()) {
    const keptAttachments = entry.attachments.filter((item) => liveAttachments.has(item));
    const keptQuoteIds = entry.quoteIds.filter((id) => liveQuoteIds.has(id));
    const keptText = entry.text !== undefined && live.draft.includes(entry.text) ? entry.text : undefined;
    if (
      keptAttachments.length !== entry.attachments.length
      || keptQuoteIds.length !== entry.quoteIds.length
      || keptText !== entry.text
    ) {
      changed = true;
    }
    if (keptAttachments.length > 0 || keptQuoteIds.length > 0 || keptText !== undefined) {
      nextByKey.set(key, {
        attachments: keptAttachments,
        quoteIds: keptQuoteIds,
        text: keptText,
      });
    } else {
      changed = true;
    }
  }
  return changed ? { byKey: nextByKey } : ownership;
}

/**
 * Restore embed ownership for any draft, attachment, or quote items recovered
 * after a failed/cancelled submission while preserving newer concurrent keys.
 */
export function restoreEmbedOwnership(
  current: EmbedContextOwnership,
  captured: EmbedContextOwnership,
  live: EmbedLiveComposerState,
): EmbedContextOwnership {
  const recovered = pruneEmbedOwnershipForLiveState(captured, live);
  if (recovered.byKey.size === 0) return current;
  const nextByKey = new Map<string, EmbedContextEntry>(current.byKey);
  for (const [key, entry] of recovered.byKey.entries()) {
    const existing = nextByKey.get(key);
    if (existing === undefined) {
      nextByKey.set(key, entry);
      continue;
    }
    const attachmentSet = new Set(existing.attachments);
    const mergedAttachments = [
      ...existing.attachments,
      ...entry.attachments.filter((item) => !attachmentSet.has(item)),
    ];
    const quoteSet = new Set(existing.quoteIds);
    const mergedQuoteIds = [
      ...existing.quoteIds,
      ...entry.quoteIds.filter((id) => !quoteSet.has(id)),
    ];
    nextByKey.set(key, {
      attachments: mergedAttachments,
      quoteIds: mergedQuoteIds,
      text: existing.text ?? entry.text,
    });
  }
  return { byKey: nextByKey };
}
