/**
 * Width-aware, kind- and content-bucketed height estimator for virtualized
 * transcript rows.
 *
 * Replaces flat 120px estimation so cold-open scrollbars, initial bottom
 * landings, and FloorNavRail ticks approximate Kiki's Paper-and-Ink row heights
 * before ResizeObserver measures each mounted row.
 */

import type { TranscriptVirtualNode } from './useTimelineRows';

export const DEFAULT_TRANSCRIPT_VIEWPORT_WIDTH = 760;
export const MIN_TRANSCRIPT_COLUMN_WIDTH = 280;
export const MAX_TRANSCRIPT_COLUMN_WIDTH = 640;
export const MIN_PROSE_ROW_HEIGHT = 24;
export const MIN_USER_ROW_HEIGHT = 46;
export const MAX_PROSE_ROW_HEIGHT = 1200;

/** Horizontal padding subtracted from the scroll container width (`px-6` = 48px). */
const TRANSCRIPT_HORIZONTAL_PADDING = 48;
/** Prose body line height (`14.5px * 1.65 ≈ 23.925px`). */
const PROSE_LINE_HEIGHT = 24;
/** Code block line height (`12px * 1.65 ≈ 20px`). */
const CODE_LINE_HEIGHT = 20;
/** Matches `KikiCodeBlock.tsx` default collapse thresholds for settled fences. */
const CODE_COLLAPSE_AFTER_LINES = 40;
const CODE_PREVIEW_LINES = 12;
const CODE_COLLAPSE_FOOTER_HEIGHT = 32;
/** Average Latin character advance at `14.5px` prose font. */
const LATIN_CHAR_WIDTH = 7.8;
/** Approximate CJK/fullwidth character width ratio relative to Latin. */
const WIDE_CHAR_WEIGHT = 1.85;
/** Cap scanned text so pathological megabyte blocks hit the ceiling in O(1). */
const MAX_ESTIMATE_SCAN_CHARS = 12_000;

export interface TranscriptRowEstimateOptions {
  /** True when pending approvals/questions render as 1-line `InteractionRecord` rows because the tray owns the card. */
  readonly inTray?: boolean;
}

export function effectiveTranscriptColumnWidth(viewportWidth?: number): number {
  const raw =
    viewportWidth !== undefined && Number.isFinite(viewportWidth) && viewportWidth > 0
      ? viewportWidth
      : DEFAULT_TRANSCRIPT_VIEWPORT_WIDTH;
  return Math.max(
    MIN_TRANSCRIPT_COLUMN_WIDTH,
    Math.min(MAX_TRANSCRIPT_COLUMN_WIDTH, raw - TRANSCRIPT_HORIZONTAL_PADDING),
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  );
}

function visualLineUnits(line: string): number {
  let units = 0;
  for (let i = 0; i < line.length; i += 1) {
    const code = line.codePointAt(i) ?? 0;
    if (code > 0xffff) i += 1;
    units += isWideCodePoint(code) ? WIDE_CHAR_WEIGHT : 1;
  }
  return units;
}

function isTableLine(trimmed: string): boolean {
  return trimmed.length >= 3 && trimmed.includes('|') && (trimmed.startsWith('|') || trimmed.endsWith('|'));
}

function estimateMarkdownHeight(
  text: string,
  columnWidth: number,
  extraChromePx: number,
  mediaCount: number,
  minHeight = MIN_PROSE_ROW_HEIGHT,
): number {
  const mediaHeight = mediaCount > 0 ? 176 + Math.min(mediaCount - 1, 3) * 32 : 0;
  const trimmedAll = text.trim();
  if (trimmedAll.length === 0) {
    return clamp(Math.round(minHeight + mediaHeight), minHeight, MAX_PROSE_ROW_HEIGHT);
  }
  const sample = trimmedAll.length > MAX_ESTIMATE_SCAN_CHARS
    ? trimmedAll.slice(0, MAX_ESTIMATE_SCAN_CHARS)
    : trimmedAll;
  const charsPerLine = Math.max(20, Math.floor(columnWidth / LATIN_CHAR_WIDTH));
  const lines = sample.split('\n');

  let height = extraChromePx + mediaHeight;
  let inCodeFence = false;
  let codeFenceLines = 0;
  let inTable = false;
  let previousBlank = false;

  const flushCodeFence = () => {
    if (codeFenceLines > CODE_COLLAPSE_AFTER_LINES) {
      height += CODE_PREVIEW_LINES * CODE_LINE_HEIGHT + CODE_COLLAPSE_FOOTER_HEIGHT;
    } else {
      height += codeFenceLines * CODE_LINE_HEIGHT;
    }
    codeFenceLines = 0;
  };

  for (let i = 0; i < lines.length; i += 1) {
    if (height >= MAX_PROSE_ROW_HEIGHT) return MAX_PROSE_ROW_HEIGHT;
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();

    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      if (!inCodeFence) {
        inCodeFence = true;
        codeFenceLines = 0;
        inTable = false;
        previousBlank = false;
        // Code block header bar + top/bottom padding + vertical margins.
        height += 48;
      } else {
        inCodeFence = false;
        flushCodeFence();
      }
      continue;
    }

    if (inCodeFence) {
      codeFenceLines += 1;
      continue;
    }

    if (trimmed.length === 0) {
      inTable = false;
      if (!previousBlank) {
        height += 10;
        previousBlank = true;
      }
      continue;
    }
    previousBlank = false;

    if (isTableLine(trimmed)) {
      if (!inTable) {
        inTable = true;
        height += 14;
      }
      // Separator rows (`| --- | --- |`) don't render as a visible body row.
      if (!/^\|?[\s:-]+(?:\|[\s:-]+)+\|?$/.test(trimmed)) {
        height += 30;
      }
      continue;
    }
    inTable = false;

    const units = visualLineUnits(rawLine);
    const wrappedLines = Math.max(1, Math.ceil(units / charsPerLine));
    const isHeading = trimmed.startsWith('#');
    height += wrappedLines * PROSE_LINE_HEIGHT + (isHeading ? 12 : 0);
  }

  if (inCodeFence && codeFenceLines > 0) {
    flushCodeFence();
  }

  // If the text was truncated at MAX_ESTIMATE_SCAN_CHARS, bump proportionally.
  if (trimmedAll.length > MAX_ESTIMATE_SCAN_CHARS) {
    height = MAX_PROSE_ROW_HEIGHT;
  }

  return clamp(Math.round(height), minHeight, MAX_PROSE_ROW_HEIGHT);
}

/**
 * Pure, width-aware height estimate for one virtualized transcript row.
 * Returns a deterministic positive pixel height tailored to Kiki's Paper-and-Ink
 * row layouts.
 */
export function estimateTranscriptRowHeight(
  node: TranscriptVirtualNode,
  viewportWidth?: number,
  options?: TranscriptRowEstimateOptions,
): number {
  if (node === undefined) return 28;

  if (node.kind === 'history-fold-member') {
    return estimateTranscriptRowHeight(node.member, viewportWidth, options);
  }

  const colWidth = effectiveTranscriptColumnWidth(viewportWidth);
  const inTray = options?.inTray === true;

  switch (node.kind) {
    case 'turn-gap':
      return 32;
    case 'history-fold':
      return 28;
    case 'tool':
    case 'tool-group':
    case 'thinking':
    case 'subagent-event':
    case 'system-reminder':
      return 34;
    case 'shell':
    case 'subagent-ended':
    case 'system':
    case 'skill':
    case 'activity-summary':
      return 36;
    case 'notice':
      return node.tone === 'danger' ? 56 : 36;
    case 'approval':
      if (node.resolution !== undefined || inTray) return 36;
      return 152;
    case 'question': {
      if (node.outcome !== undefined || inTray) return 36;
      const questionCount = node.request.questions?.length ?? 1;
      return clamp(136 + Math.min(questionCount, 3) * 16, 136, 180);
    }
    case 'subagent':
      return 64;
    case 'subagent-group':
      return 40 + Math.min(node.members.length, 6) * 34;
    case 'media-run':
      return node.latest ? 240 : 108;
    case 'user': {
      const bubbleWidth = Math.max(MIN_TRANSCRIPT_COLUMN_WIDTH * 0.8, Math.min(colWidth * 0.8, 520));
      const mediaCount = node.media?.length ?? 0;
      return estimateMarkdownHeight(node.text, bubbleWidth, 22, mediaCount, MIN_USER_ROW_HEIGHT);
    }
    case 'assistant': {
      const mediaCount = node.media?.length ?? 0;
      return estimateMarkdownHeight(node.text, colWidth, 0, mediaCount, MIN_PROSE_ROW_HEIGHT);
    }
    case 'message': {
      if (node.handoff !== undefined || node.status === 'failed' || node.status === 'cancelled') {
        return 36;
      }
      const attachmentCount = node.attachments.length;
      return estimateMarkdownHeight(node.text, colWidth, 22, attachmentCount, MIN_USER_ROW_HEIGHT);
    }
    default: {
      const _exhaustive: never = node;
      return _exhaustive;
    }
  }
}
