import type { ContextMessage } from '#/agent/contextMemory/types';
import { truncateTextToTokens } from '#/kosong/contract/tokens';

export const CONDENSE_MIN_KEEP_TOKENS = 200;
export const DROP_ACCELERATION_MIN_LENGTH = 8;
export const DROP_ROUND_SHED_RATIO = 0.25;

export function dropLeadingExchange<T extends { readonly role: string }>(
  messages: readonly T[],
): T[] {
  if (messages.length <= 1) return messages.slice();
  let start = 1;
  while (start < messages.length && messages[start]!.role === 'tool') {
    start += 1;
  }
  return start === messages.length ? messages.slice() : messages.slice(start);
}

function leadingDropUnitCost(
  messages: readonly ContextMessage[],
  estimateMessage: (message: ContextMessage) => number,
): number {
  let cost = estimateMessage(messages[0]!);
  for (let i = 1; i < messages.length && messages[i]!.role === 'tool'; i++) {
    cost += estimateMessage(messages[i]!);
  }
  return cost;
}

function leadingUnitShrinkable(
  messages: readonly ContextMessage[],
  estimateText: (text: string) => number,
): boolean {
  let unitLength = 1;
  while (unitLength < messages.length && messages[unitLength]!.role === 'tool') {
    unitLength += 1;
  }
  for (let i = 0; i < unitLength; i++) {
    const message = messages[i]!;
    if (!isCondensableMessage(message)) continue;
    for (const part of message.content) {
      if (part.type === 'text' && estimateText(part.text) > CONDENSE_MIN_KEEP_TOKENS) return true;
    }
  }
  return false;
}

/** Plans one input-only leading drop round: small inputs shed exactly one
 *  exchange per round, larger inputs shed toward the target bounded by a
 *  quarter of the pre-round total, never destroying an oversized indivisible
 *  leading unit that condensation handles better. */
export function planLeadingDrop(
  messages: readonly ContextMessage[],
  targetTokens: number,
  estimateMessage: (message: ContextMessage) => number,
  estimateText: (text: string) => number,
): { readonly messages: readonly ContextMessage[]; readonly droppedCount: number } {
  if (messages.length <= 1) return { messages, droppedCount: 0 };
  if (messages.length < DROP_ACCELERATION_MIN_LENGTH) {
    const reduced = dropLeadingExchange(messages);
    return { messages: reduced, droppedCount: messages.length - reduced.length };
  }
  let total = 0;
  for (const message of messages) total += estimateMessage(message);
  if (total <= targetTokens) return { messages, droppedCount: 0 };
  const shedCap = Math.max(1, Math.floor(total * DROP_ROUND_SHED_RATIO));
  let current: readonly ContextMessage[] = messages;
  let shed = 0;
  while (current.length > 1 && shed < shedCap) {
    if (leadingUnitShrinkable(current, estimateText)) break;
    const unitCost = leadingDropUnitCost(current, estimateMessage);
    const reduced = dropLeadingExchange(current);
    if (reduced.length === current.length) break;
    current = reduced;
    shed += unitCost;
    let remaining = 0;
    for (const message of current) remaining += estimateMessage(message);
    if (remaining <= targetTokens) break;
  }
  return { messages: current, droppedCount: messages.length - current.length };
}

function tailTextWithinTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return '';
  let ascii = 0;
  let nonAscii = 0;
  const codeUnitAt = text.charCodeAt.bind(text);
  let start = text.length;
  while (start > 0) {
    let i = start - 1;
    const code = codeUnitAt(i);
    if (code >= 0xdc00 && code <= 0xdfff && i > 0) {
      const high = codeUnitAt(i - 1);
      if (high >= 0xd800 && high <= 0xdbff) i -= 1;
    }
    const isAscii = code <= 127;
    const nextAscii = ascii + (isAscii ? 1 : 0);
    const nextNonAscii = nonAscii + (isAscii ? 0 : 1);
    if (Math.ceil(nextAscii / 4) + nextNonAscii > maxTokens) break;
    ascii = nextAscii;
    nonAscii = nextNonAscii;
    start = i;
  }
  return text.slice(start);
}

function omissionMarker(omitted: number): string {
  return `\n\n[${String(omitted)} characters omitted here during compaction input preparation — the full output remains in session history]\n\n`;
}

function condenseTextToTokens(text: string, targetTokens: number, estimateText: (text: string) => number): string {
  const available = targetTokens - estimateText(omissionMarker(text.length));
  const headBudget = Math.floor(available * 0.6);
  const tailBudget = available - headBudget;
  const head = truncateTextToTokens(text, headBudget);
  const tail = tailTextWithinTokens(text, tailBudget);
  if (head.length + tail.length >= text.length) {
    return truncateTextToTokens(text, targetTokens);
  }
  return head + omissionMarker(text.length - head.length - tail.length) + tail;
}

function isCondensableMessage(message: ContextMessage): boolean {
  if (message.role === 'tool' || message.role === 'assistant') return true;
  return message.origin?.kind === 'compaction_summary';
}

/** Rewrites the input copy so oversized tool, assistant and prior-summary
 *  text bodies shrink toward the target, largest first, keeping head and
 *  tail with an explicit omission marker. Never mutates the input array or
 *  any message in it. */
export function condenseOversizedBodies(
  messages: readonly ContextMessage[],
  targetTokens: number,
  estimateMessage: (message: ContextMessage) => number,
  estimateText: (text: string) => number,
): { readonly messages: readonly ContextMessage[]; readonly changed: boolean } {
  let total = 0;
  for (const message of messages) total += estimateMessage(message);
  let excess = total - targetTokens;
  if (excess <= 0) return { messages, changed: false };

  interface CondensableSpan {
    readonly messageIndex: number;
    readonly partIndex: number;
    readonly tokens: number;
  }
  const spans: CondensableSpan[] = [];
  messages.forEach((message, messageIndex) => {
    if (!isCondensableMessage(message)) return;
    message.content.forEach((part, partIndex) => {
      if (part.type !== 'text') return;
      const tokens = estimateText(part.text);
      if (tokens > CONDENSE_MIN_KEEP_TOKENS) {
        spans.push({ messageIndex, partIndex, tokens });
      }
    });
  });
  if (spans.length === 0) return { messages, changed: false };
  spans.sort((a, b) => b.tokens - a.tokens);

  const replacements = new Map<string, string>();
  for (const span of spans) {
    if (excess <= 0) break;
    const removable = span.tokens - CONDENSE_MIN_KEEP_TOKENS + estimateText(messages[span.messageIndex]!.role);
    if (removable <= 0) continue;
    const shrinkBy = Math.min(excess, removable);
    const part = messages[span.messageIndex]!.content[span.partIndex]!;
    if (part.type !== 'text') continue;
    const condensed = condenseTextToTokens(part.text, span.tokens - shrinkBy, estimateText);
    const condensedTokens = estimateText(condensed);
    if (condensedTokens >= span.tokens) continue;
    excess -= span.tokens - condensedTokens;
    replacements.set(`${String(span.messageIndex)}:${String(span.partIndex)}`, condensed);
  }
  if (replacements.size === 0) return { messages, changed: false };

  const rewritten = messages.map((message, messageIndex) => {
    let touched = false;
    const content = message.content.map((part, partIndex) => {
      const replacement = replacements.get(`${String(messageIndex)}:${String(partIndex)}`);
      if (replacement === undefined || part.type !== 'text') return part;
      touched = true;
      return { ...part, text: replacement };
    });
    return touched ? { ...message, content } : message;
  });
  return { messages: rewritten, changed: true };
}

export type CompactionInputReductionKind = 'drop' | 'condense' | 'none';

export interface CompactionInputReduction {
  readonly kind: CompactionInputReductionKind;
  readonly messages: readonly ContextMessage[];
  readonly droppedCount: number;
}

/** One input-reduction step for an overflowed compaction request: condense
 *  oversized bodies first (lossless head/tail preservation), fall back to a
 *  leading drop round only when nothing is condensable, and report `none`
 *  when neither lever can change the input. */
export function reduceCompactionInput(
  messages: readonly ContextMessage[],
  targetTokens: number,
  estimateMessage: (message: ContextMessage) => number,
  estimateText: (text: string) => number,
): CompactionInputReduction {
  const condensed = condenseOversizedBodies(messages, targetTokens, estimateMessage, estimateText);
  if (condensed.changed) {
    return { kind: 'condense', messages: condensed.messages, droppedCount: 0 };
  }
  const dropped = planLeadingDrop(messages, targetTokens, estimateMessage, estimateText);
  if (dropped.droppedCount > 0) {
    return { kind: 'drop', messages: dropped.messages, droppedCount: dropped.droppedCount };
  }
  return { kind: 'none', messages, droppedCount: 0 };
}
