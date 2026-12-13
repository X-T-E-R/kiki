/**
 * QueueBannerComponent — compact single-owner pending strip displayed above
 * the composer for live ordinary steers and queued next-turn prompts.
 *
 * Pure view: accepts data via `setItems`, renders zero rows when empty,
 * enforces a hard 4-row cap with sanitized single-line previews, preserves the
 * item `↑` will recall under overflow, and renders width-aware action hints
 * whenever an action is eligible.
 */

import type { Component } from '@kiki/pi-tui';
import { truncateToWidth, visibleWidth } from '@kiki/pi-tui';

import {
  QUEUE_BANNER_INDENT,
  QUEUE_BANNER_MAX_ROWS,
  QUEUE_BANNER_NARROW_WIDTH,
} from '#/tui/constant/rendering';
import { currentTheme } from '#/tui/theme';
import { sanitizeShellOutput } from '#/tui/utils/shell-output';

export type QueueBannerPhase =
  | 'sending'
  | 'preparing'
  | 'waiting_tool'
  | 'waiting_step'
  | 'queued'
  | 'model_switch'
  | 'editing'
  | 'waiting_subagents'
  | 'waiting_tasks'
  | 'needs_review';

export interface QueueBannerItem {
  readonly id: string;
  readonly phase: QueueBannerPhase;
  readonly preview: string;
  readonly withdrawable?: boolean;
  readonly acceleratable?: boolean;
  readonly recallTarget?: boolean;
}

const PHASE_LABELS: Readonly<Record<QueueBannerPhase, string>> = {
  sending: 'Sending…',
  preparing: 'Preparing…',
  waiting_tool: 'After tool',
  waiting_step: 'After step',
  queued: 'Next turn',
  model_switch: 'Model switch',
  editing: 'Editing',
  waiting_subagents: 'After subagents',
  waiting_tasks: 'After tasks',
  needs_review: 'Needs review',
};

function sanitizePreview(preview: string): string {
  const cleaned = sanitizeShellOutput(preview)
    .replaceAll(/[\r\n\t\u007F-\u009F]+/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : '(empty)';
}

function pickFromBucket(
  bucket: readonly QueueBannerItem[],
  cap: number,
): readonly QueueBannerItem[] {
  if (cap <= 0 || bucket.length === 0) return [];
  if (bucket.length <= cap) return bucket;
  const recallIndex = bucket.findIndex((item) => item.recallTarget === true);
  if (recallIndex < 0 || recallIndex < cap) return bucket.slice(0, cap);
  return [...bucket.slice(0, cap - 1), bucket[recallIndex]!];
}

function selectVisibleItems(
  turnItems: readonly QueueBannerItem[],
  queuedItems: readonly QueueBannerItem[],
  maxItemRows: number,
): readonly QueueBannerItem[] {
  if (turnItems.length + queuedItems.length <= maxItemRows) {
    return [...turnItems, ...queuedItems];
  }
  if (turnItems.length === 0) return pickFromBucket(queuedItems, maxItemRows);
  if (queuedItems.length === 0) return pickFromBucket(turnItems, maxItemRows);
  if (maxItemRows <= 1) {
    const recallInQueued = queuedItems.some((item) => item.recallTarget === true);
    return recallInQueued
      ? pickFromBucket(queuedItems, 1)
      : pickFromBucket(turnItems, 1);
  }
  let turnCap: number;
  let queuedCap: number;
  if (turnItems.length === 1) {
    turnCap = 1;
    queuedCap = maxItemRows - 1;
  } else if (queuedItems.length === 1) {
    queuedCap = 1;
    turnCap = maxItemRows - 1;
  } else if (queuedItems.some((item) => item.recallTarget === true)) {
    turnCap = 1;
    queuedCap = maxItemRows - 1;
  } else {
    turnCap = maxItemRows - 1;
    queuedCap = 1;
  }
  return [...pickFromBucket(turnItems, turnCap), ...pickFromBucket(queuedItems, queuedCap)];
}

function formatFooterLine(
  width: number,
  hiddenCount: number,
  canEdit: boolean,
  canSendNow: boolean,
): string {
  const prefix = hiddenCount > 0 ? `+${String(hiddenCount)} more` : undefined;
  const preferShortKey = width < QUEUE_BANNER_NARROW_WIDTH;
  const hintCandidates: string[] = [];
  if (canEdit && canSendNow) {
    if (!preferShortKey) hintCandidates.push('↑ edit last · Ctrl+Enter / Ctrl+S send now');
    hintCandidates.push('↑ edit last · Ctrl+S send now');
    hintCandidates.push('↑ edit · Ctrl+S now');
  } else if (canEdit) {
    hintCandidates.push('↑ edit last');
    hintCandidates.push('↑ edit');
  } else if (canSendNow) {
    if (!preferShortKey) hintCandidates.push('Ctrl+Enter / Ctrl+S send now');
    hintCandidates.push('Ctrl+S send now');
    hintCandidates.push('Ctrl+S now');
  }

  if (hintCandidates.length === 0) {
    return `${QUEUE_BANNER_INDENT}${prefix ?? ''}`;
  }

  for (const hint of hintCandidates) {
    const line =
      prefix === undefined
        ? `${QUEUE_BANNER_INDENT}${hint}`
        : `${QUEUE_BANNER_INDENT}${prefix} · ${hint}`;
    if (visibleWidth(line) <= width) return line;
  }

  const compact = hintCandidates.at(-1)!;
  return prefix === undefined
    ? `${QUEUE_BANNER_INDENT}${compact}`
    : `${QUEUE_BANNER_INDENT}${prefix} · ${compact}`;
}

export class QueueBannerComponent implements Component {
  private items: readonly QueueBannerItem[];

  constructor(items: readonly QueueBannerItem[] = []) {
    this.items = [...items];
  }

  setItems(items: readonly QueueBannerItem[]): void {
    this.items = [...items];
  }

  invalidate(): void {}

  render(width: number): string[] {
    if (this.items.length === 0 || width <= 0) return [];

    const turnItems: QueueBannerItem[] = [];
    const queuedItems: QueueBannerItem[] = [];
    for (const item of this.items) {
      if (
        item.phase === 'queued' ||
        item.phase === 'model_switch' ||
        item.phase === 'editing' ||
        item.phase === 'waiting_subagents' ||
        item.phase === 'waiting_tasks' ||
        item.phase === 'needs_review'
      ) {
        queuedItems.push(item);
      } else {
        turnItems.push(item);
      }
    }

    const canEdit = this.items.some((item) => item.withdrawable === true);
    const canSendNow = this.items.some((item) => item.acceleratable === true);
    const totalCount = turnItems.length + queuedItems.length;
    const needsFooter = canEdit || canSendNow || totalCount > QUEUE_BANNER_MAX_ROWS;
    const maxItemRows = needsFooter ? QUEUE_BANNER_MAX_ROWS - 1 : QUEUE_BANNER_MAX_ROWS;

    const shown = selectVisibleItems(turnItems, queuedItems, maxItemRows);
    const hiddenCount = totalCount - shown.length;

    const labelWidth = shown.reduce(
      (max, item) => Math.max(max, visibleWidth(PHASE_LABELS[item.phase])),
      0,
    );
    const blankLabel = ' '.repeat(labelWidth);

    const lines: string[] = [];
    let previousLabel: string | undefined;

    for (const item of shown) {
      const rawLabel = PHASE_LABELS[item.phase];
      const pad = Math.max(0, labelWidth - visibleWidth(rawLabel));
      const labelText =
        rawLabel === previousLabel
          ? blankLabel
          : currentTheme.fg('textMuted', `${rawLabel}${' '.repeat(pad)}`);
      previousLabel = rawLabel;
      const arrow = currentTheme.fg('textMuted', '↳');
      const preview = currentTheme.fg('textDim', sanitizePreview(item.preview));
      lines.push(`${QUEUE_BANNER_INDENT}${labelText}  ${arrow} ${preview}`);
    }

    if (needsFooter) {
      lines.push(
        currentTheme.fg('textMuted', formatFooterLine(width, hiddenCount, canEdit, canSendNow)),
      );
    }

    return lines
      .slice(0, QUEUE_BANNER_MAX_ROWS)
      .map((line) => truncateToWidth(line, width, '…'));
  }
}
