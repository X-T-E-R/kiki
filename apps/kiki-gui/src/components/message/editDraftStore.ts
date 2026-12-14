/**
 * Short-lived in-memory draft store for inline message edits (E19).
 *
 * Scoped by `(sessionId, agentId, messageId)` and intentionally never written
 * to localStorage/sessionStorage so ephemeral sessions stay strictly in-memory.
 * Survives transient row unmounts (view switches, resync, temporary eligibility
 * changes, switching to another message) and revokes minted `blob:` preview
 * URLs when a draft is discarded, submitted, or evicted.
 */

import {
  revokeAttachmentPreviewUrls,
  type ComposerAttachment,
} from '@kiki/session-core/composer';
import type { SessionCursor } from '@kiki/session-core/transport';

export interface MessageEditDraft {
  readonly text: string;
  readonly attachments: readonly ComposerAttachment[];
  readonly removedDetailIds: readonly string[];
  readonly removedAttachments?: readonly ComposerAttachment[];
  readonly baselineText: string;
  readonly baselineTailSignature: string;
  readonly baselineCursor?: SessionCursor;
  readonly updatedAt: number;
}

const MAX_DRAFTS = 32;
const drafts = new Map<string, MessageEditDraft>();

export function messageEditDraftKey(
  sessionId: string | undefined,
  agentId: string | undefined,
  messageId: string,
): string {
  return `${sessionId ?? ''}\0${agentId ?? 'main'}\0${messageId}`;
}

export function readMessageEditDraft(key: string): MessageEditDraft | undefined {
  return drafts.get(key);
}

export function writeMessageEditDraft(key: string, draft: MessageEditDraft): void {
  const previous = drafts.get(key);
  if (previous !== undefined) {
    drafts.delete(key);
  }
  drafts.set(key, draft);
  if (drafts.size > MAX_DRAFTS) {
    const oldest = drafts.keys().next().value;
    if (oldest !== undefined && oldest !== key) {
      const evicted = drafts.get(oldest);
      drafts.delete(oldest);
      revokeAttachmentPreviewUrls(evicted?.attachments);
    }
  }
}

export function clearMessageEditDraft(key: string, revokePreviews = true): void {
  const existing = drafts.get(key);
  if (existing === undefined) return;
  drafts.delete(key);
  if (revokePreviews) {
    revokeAttachmentPreviewUrls(existing.attachments);
  }
}

/** Test-only reset to keep unit tests isolated. */
export function clearAllMessageEditDraftsForTests(): void {
  for (const draft of drafts.values()) {
    revokeAttachmentPreviewUrls(draft.attachments);
  }
  drafts.clear();
}
