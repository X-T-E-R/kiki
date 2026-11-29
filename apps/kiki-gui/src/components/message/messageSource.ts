/**
 * Display projection for user messages that arrived from another agent or
 * thread rather than from this window's composer.
 *
 * The durable text of such a message opens with the producer's envelope
 * (`Message from agent "…" (…):`, `Message from thread …:`, `Verified
 * message from space …`) because the model reads that line; the wire record
 * stays byte-exact. The transcript already states the source in its own line
 * above the bubble (the sender label, or the bridged-origin row), so the
 * bubble, its copy text, and reply quotes show only the body.
 *
 * The envelope comes off only when both halves of the contract hold: the
 * block carries the trusted origin metadata for that source (the text alone
 * is never evidence), and the text still opens with the exact envelope shape
 * the producer writes. A literal "Message from" someone typed, an old record
 * without origin metadata, and a producer that no longer wraps all render
 * untouched rather than being eaten by a looser rule.
 *
 * Editing runs the projection the other way: the editor opens the durable
 * bytes the producer wrote — envelope included, because a rewrite replaces
 * that record — while the generated material the presentation marks (context
 * blocks, attachment notices, carry selections) stays stripped. An envelope
 * the projection strips as a source span would otherwise be quietly dropped
 * from the message the model reads.
 */

import { parseSelectionCarryovers } from '@kiki/session-core/composer';
import type { UserBlock } from '@kiki/session-core/session';
import { shiftTextPresentation, type TextPresentation } from '@kiki/transcript';

/** The trusted source a user block carries: mailbox agent, peer thread, bridged home, or folded session branch. */
export type UserMessageSource = 'agent' | 'thread' | 'bridged' | 'branch';

const AGENT_ENVELOPE = /^Message from (?:external )?agent "[^"\r\n]*" \([^\r\n()]*\):\r?\n\r?\n/;
const THREAD_ENVELOPE = /^Message from thread (?:"[^"\r\n]*" \([^\r\n()]*\)|[^\r\n():]*):\r?\n\r?\n/;
const BRIDGED_ENVELOPE = /^Verified message from space \S+ · thread \S+ \((?:local|network)\):\r?\n\r?\n/;
const BRANCH_ENVELOPE = /^(?:Merged branch|Interim update from branch) [^\r\n:]+:\r?\n\r?\n/;
const BRANCH_FOOTER = /\r?\n\r?\nBranch history: HistoryList\([^\r\n]+\)(?: · HistoryRead\([^\r\n]+\))?\s*$/;

const ENVELOPES: Readonly<Record<UserMessageSource, RegExp>> = {
  agent: AGENT_ENVELOPE,
  thread: THREAD_ENVELOPE,
  bridged: BRIDGED_ENVELOPE,
  branch: BRANCH_ENVELOPE,
};

/** The source the origin metadata proves, or undefined for the user's own voice. */
export function userMessageSource(
  block: Pick<UserBlock, 'agentMessage' | 'peerThread' | 'bridgedPeer' | 'branchFold'>,
): UserMessageSource | undefined {
  if (block.agentMessage !== undefined) return 'agent';
  if (block.peerThread !== undefined) return 'thread';
  if (block.bridgedPeer !== undefined) return 'bridged';
  if (block.branchFold !== undefined) return 'branch';
  return undefined;
}

/**
 * True when a `UserBlock` arrived from another thread, bridged space, agent,
 * or room rather than being typed by the human user in this conversation.
 */
export function isInboundCommUserBlock(
  block: Pick<UserBlock, 'agentMessage' | 'peerThread' | 'bridgedPeer' | 'roomMessage' | 'sourceOrigin'>,
): boolean {
  const originKind =
    typeof block.sourceOrigin === 'object' && block.sourceOrigin !== null
      ? (block.sourceOrigin as { kind?: unknown }).kind
      : undefined;
  return (
    block.agentMessage !== undefined ||
    block.peerThread !== undefined ||
    block.bridgedPeer !== undefined ||
    block.roomMessage !== undefined ||
    originKind === 'room_message'
  );
}

/**
 * Strip a leading `来自 <sender>：` or `群聊 #room：` prefix when the row's
 * own label already names the sender or room.
 */
export function stripLeadingPeerPrefix(text: string, hasExplicitSender: boolean, isRoom = false): string {
  let out = text;
  if (hasExplicitSender) out = out.replace(/^来自\s*[^：:\r\n]+[：:]\s*/u, '');
  if (isRoom) out = out.replace(/^(?:群聊|房间|Room)\s+#?[^\s：:\r\n]+[：:]\s*/iu, '');
  return out;
}

/**
 * Flatten a Markdown body into a clean single-line collapsed preview without
 * raw inline backticks or bold markers; expanded views still render verbatim Markdown.
 */
export function inlinePlainPreview(text: string): string {
  return text
    .replace(/`([^`\r\n]+)`/g, '$1')
    .replace(/\*\*([^*\r\n]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The envelope this block's own text opens with, once metadata and text shape agree on it. */
function envelopeOf(
  block: Pick<UserBlock, 'text' | 'agentMessage' | 'peerThread' | 'bridgedPeer' | 'branchFold'>,
): string | undefined {
  const source = userMessageSource(block);
  return source === undefined ? undefined : ENVELOPES[source].exec(block.text)?.[0];
}

/**
 * The text the transcript shows: the body without the transport envelope
 * when the metadata-gated contract holds, the verbatim text otherwise.
 * Presentation spans are code-unit offsets into the raw text, so they shift
 * by the removed prefix; a span the envelope fully covered is gone.
 */
export function displayUserMessageText(
  block: Pick<UserBlock, 'text' | 'presentation' | 'agentMessage' | 'peerThread' | 'bridgedPeer' | 'branchFold'>,
): { readonly text: string; readonly presentation?: TextPresentation } {
  const envelope = envelopeOf(block);
  if (envelope === undefined) return { text: block.text, presentation: block.presentation };
  const cut = envelope.length;
  let body = block.text.slice(cut);
  let presentation = shiftPastEnvelope(block.presentation, cut);
  if (block.branchFold !== undefined) {
    const footer = BRANCH_FOOTER.exec(body)?.[0];
    if (footer !== undefined) {
      body = body.slice(0, body.length - footer.length);
      if (presentation !== undefined) {
        const nextSpans = presentation.spans
          .filter((span) => span.start < body.length)
          .map((span) => ({ ...span, end: Math.min(span.end, body.length) }))
          .filter((span) => span.end > span.start);
        presentation = nextSpans.length > 0 ? { spans: nextSpans } : undefined;
      }
    }
  }
  return { text: body, presentation };
}

/**
 * The text an edit opens with, and so the text a rewrite sends back: the
 * durable message with every generated span its presentation marks removed —
 * the transport envelope excepted, since that line is what the model reads
 * and only the bubble hides it. Without a proven envelope this is the
 * ordinary carry projection, so user-authored text keeps its own rules.
 */
export function editableUserMessageText(
  block: Pick<UserBlock, 'text' | 'presentation' | 'agentMessage' | 'peerThread' | 'bridgedPeer' | 'branchFold'>,
): string {
  const envelope = envelopeOf(block);
  if (envelope === undefined) return parseSelectionCarryovers(block.text, block.presentation).body;
  return parseSelectionCarryovers(block.text, withoutEnvelopeSpans(block.presentation, envelope.length)).body;
}

/**
 * Drop `cut` code units from the front of the presentation. The offset
 * arithmetic stays in the transcript contract's own shift; a span the cut
 * covered entirely falls out, and one that straddled the cut clamps to the
 * new start instead of going negative.
 */
function shiftPastEnvelope(presentation: TextPresentation | undefined, cut: number): TextPresentation | undefined {
  if (presentation === undefined) return undefined;
  const spans = (shiftTextPresentation(presentation, -cut)?.spans ?? [])
    .filter((span) => span.end > 0)
    .map((span) => (span.start < 0 ? { ...span, start: 0 } : span));
  return spans.length === 0 ? undefined : { spans };
}

/**
 * The presentation as an edit projection must read it. The envelope's own byte
 * range is durable rather than generated, so a span lying inside it leaves the
 * list entirely, and a span that reaches past the cut is clipped to the body
 * side: the envelope keeps every byte the producer wrote, while the generated
 * part of that span is still projected out.
 */
function withoutEnvelopeSpans(presentation: TextPresentation | undefined, cut: number): TextPresentation | undefined {
  const spans = (presentation?.spans ?? [])
    .filter((span) => span.end > cut)
    .map((span) => (span.start < cut ? { ...span, start: cut } : span));
  return spans.length === 0 ? undefined : { spans };
}
