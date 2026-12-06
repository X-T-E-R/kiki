/**
 * Renders thinking content in the transcript.
 * Supports live in-place updates while thinking streams, then finalizes
 * without replacing the component.
 * Supports expand/collapse via Ctrl+O (shared with tool output).
 */

import {
  extractThinkingSummary,
  formatThinkingDuration,
  sanitizeThinkingText,
} from '@kiki/session-core/session';
import {
  truncateToWidth,
  type Component,
  type MouseRoutable,
  type SgrMouseEvent,
  type TUI,
} from '@kiki/pi-tui';

import {
  BRAILLE_SPINNER_FRAMES,
  BRAILLE_SPINNER_INTERVAL_MS,
  MESSAGE_INDENT,
  THINKING_PREVIEW_LINES,
} from '#/tui/constant/rendering';
import { FOLD_COLLAPSED_MARK, FOLD_EXPANDED_MARK } from '#/tui/constant/symbols';
import { currentTheme } from '#/tui/theme';
import { IncrementalWrappedLines } from '#/tui/utils/incremental-lines';
import { isRenderCacheEnabled } from '#/tui/utils/render-cache';

export type ThinkingRenderMode = 'live' | 'finalized';

const THINKING_SANITIZE_SENTINEL = /<!--|-->|\[REDACTED\]|\r/iu;
const REDACTED_LINE_SENTINEL = /\[REDACTED\]/iu;

function hasUnclosedHtmlComment(text: string): boolean {
  const openIdx = text.lastIndexOf('<!--');
  if (openIdx === -1) return false;
  return !text.includes('-->', openIdx + 4);
}

function trailingLineHasRedacted(text: string): boolean {
  const lastNl = text.lastIndexOf('\n');
  return REDACTED_LINE_SENTINEL.test(lastNl === -1 ? text : text.slice(lastNl + 1));
}

function sanitizePreservingTrailingNewlines(text: string): string {
  const cleaned = sanitizeThinkingText(text);
  if (cleaned.length === 0) return '';
  let end = text.length;
  while (end > 0 && text.codePointAt(end - 1) === 10) end--;
  return end < text.length ? cleaned + text.slice(end) : cleaned;
}

export class ThinkingComponent implements Component, MouseRoutable {
  private text: string;
  private cleanText: string;
  private unclosedHtmlComment: boolean;
  private trailingRedactedLine: boolean;
  private cachedHeadline: { readonly text: string; readonly streaming: boolean; readonly value: string | undefined } | undefined;
  private mode: ThinkingRenderMode;
  private expanded = false;
  private durationMs: number | undefined;
  private onToggleExpanded: ((expanded: boolean) => void) | undefined;
  private readonly ui: TUI | undefined;
  private spinnerFrame = 0;
  private spinnerInterval: ReturnType<typeof setInterval> | undefined;
  // Hold an incremental line wrapper so streaming appends only wrap the
  // trailing logical line(s) instead of re-wrapping the entire thinking trace
  // on every token delta, and spinner ticks reuse sealed lines verbatim.
  private readonly bodyLines = new IncrementalWrappedLines({
    prefix: MESSAGE_INDENT,
    trimTrailingEmpty: true,
  });

  private renderCache: { width: number; lines: string[] } | undefined;
  private hasTruncationHint = false;

  constructor(
    text: string,
    _showMarker: boolean = true,
    mode: ThinkingRenderMode = 'finalized',
    ui?: TUI,
  ) {
    this.text = text;
    this.cleanText = sanitizePreservingTrailingNewlines(text);
    this.unclosedHtmlComment = hasUnclosedHtmlComment(text);
    this.trailingRedactedLine = trailingLineHasRedacted(text);
    this.mode = mode;
    this.ui = ui;
    if (mode === 'live') {
      this.startSpinner();
    }
  }

  private markRenderDirty(): void {
    this.renderCache = undefined;
  }

  invalidate(): void {
    this.markRenderDirty();
    this.bodyLines.invalidate();
  }

  setText(text: string): void {
    if (this.text === text) return;
    const prevText = this.text;
    const hadUnclosedComment = this.unclosedHtmlComment;
    const hadTrailingRedacted = this.trailingRedactedLine;
    this.text = text;
    this.cachedHeadline = undefined;
    if (
      !hadUnclosedComment &&
      !hadTrailingRedacted &&
      prevText.length > 0 &&
      this.cleanText.length > 0 &&
      text.startsWith(prevText) &&
      !THINKING_SANITIZE_SENTINEL.test(text.slice(Math.max(0, prevText.length - 16)))
    ) {
      // Fast O(delta) append when neither prior state nor the join boundary /
      // new chunk contains HTML comments, case-insensitive redaction markers,
      // or CRs. Trailing newlines are trimmed lazily by `IncrementalWrappedLines`.
      const delta = text.slice(prevText.length);
      this.cleanText += delta;
    } else {
      this.cleanText = sanitizePreservingTrailingNewlines(text);
      this.unclosedHtmlComment = hasUnclosedHtmlComment(text);
      this.trailingRedactedLine = trailingLineHasRedacted(text);
    }
    this.markRenderDirty();
  }

  private getHeadline(streaming: boolean): string | undefined {
    const cached = this.cachedHeadline;
    if (cached !== undefined && cached.text === this.text && cached.streaming === streaming) {
      return cached.value;
    }
    const value = extractThinkingSummary(this.text, { streaming });
    this.cachedHeadline = { text: this.text, streaming, value };
    return value;
  }

  setDurationMs(durationMs: number | undefined): void {
    if (this.durationMs === durationMs) return;
    this.durationMs = durationMs;
    this.markRenderDirty();
  }

  setOnToggleExpanded(listener: ((expanded: boolean) => void) | undefined): void {
    this.onToggleExpanded = listener;
  }

  private styleLine = (line: string): string => currentTheme.italicFg('textDim', line);

  finalize(): void {
    if (this.mode === 'finalized') return;
    this.mode = 'finalized';
    const reconciled = sanitizePreservingTrailingNewlines(this.text);
    if (reconciled !== this.cleanText) {
      this.cleanText = reconciled;
    }
    this.unclosedHtmlComment = false;
    this.trailingRedactedLine = false;
    this.markRenderDirty();
    this.stopSpinner();
  }

  dispose(): void {
    this.stopSpinner();
  }

  setExpanded(expanded: boolean): void {
    if (this.expanded === expanded) return;
    this.expanded = expanded;
    this.markRenderDirty();
  }

  isExpanded(): boolean {
    return this.expanded;
  }

  routeMouse(event: SgrMouseEvent, line: number, _col: number): boolean {
    if (!event.leftClick) return false;
    const isHeaderRow = line === 1;
    const isHintRow = this.hasTruncationHint && line === 1 + THINKING_PREVIEW_LINES;
    if (!isHeaderRow && !isHintRow) return false;
    this.setExpanded(!this.expanded);
    this.onToggleExpanded?.(this.expanded);
    this.ui?.requestRender();
    return true;
  }

  private buildHeaderLine(width: number): string {
    const isLive = this.mode === 'live';
    const marker = this.expanded
      ? currentTheme.fg('primary', FOLD_EXPANDED_MARK)
      : currentTheme.fg('textMuted', FOLD_COLLAPSED_MARK);
    // While live and expanded, keep the top header line completely static so
    // spinner ticks, elapsed duration, and streaming headline updates never
    // mutate a row that has scrolled above TuiMainScreen's viewportTop (which
    // would force a full-screen clear on every tick). The live status renders
    // at the bottom tail instead.
    if (isLive && this.expanded) {
      return truncateToWidth(`  ${marker} ${currentTheme.fg('textDim', 'Thinking')}`, Math.max(1, width), '…');
    }
    const headline = this.getHeadline(isLive);
    const duration = formatThinkingDuration(this.durationMs);
    const parts: string[] = [];
    if (isLive) {
      const spinner = BRAILLE_SPINNER_FRAMES[this.spinnerFrame] ?? BRAILLE_SPINNER_FRAMES[0];
      parts.push(headline !== undefined ? `${spinner} Thinking: ${headline}` : `${spinner} Thinking`);
    } else {
      parts.push(headline !== undefined ? `Thought: ${headline}` : 'Thought');
    }
    if (duration !== undefined) parts.push(duration);
    const label = parts.join(' · ');
    return truncateToWidth(`  ${marker} ${currentTheme.fg('textDim', label)}`, Math.max(1, width), '…');
  }

  private buildLiveFooterLine(width: number): string {
    const headline = this.getHeadline(true);
    const duration = formatThinkingDuration(this.durationMs);
    const spinner = BRAILLE_SPINNER_FRAMES[this.spinnerFrame] ?? BRAILLE_SPINNER_FRAMES[0];
    const parts: string[] = [
      headline !== undefined ? `${spinner} Thinking: ${headline}` : `${spinner} Thinking`,
    ];
    if (duration !== undefined) parts.push(duration);
    return truncateToWidth(`  ${currentTheme.fg('textDim', parts.join(' · '))}`, Math.max(1, width), '…');
  }

  render(width: number): string[] {
    if (
      isRenderCacheEnabled() &&
      this.renderCache !== undefined &&
      this.renderCache.width === width
    ) {
      return this.renderCache.lines;
    }

    this.hasTruncationHint = false;
    const contentLines =
      this.cleanText.length > 0 ? this.bodyLines.render(this.cleanText, width, this.styleLine) : [];
    const header = this.buildHeaderLine(width);

    let rendered: string[];
    if (this.mode === 'live') {
      if (this.expanded) {
        rendered = ['', header, ...contentLines, this.buildLiveFooterLine(width)];
      } else {
        const visibleLines =
          contentLines.length > THINKING_PREVIEW_LINES
            ? contentLines.slice(contentLines.length - THINKING_PREVIEW_LINES)
            : contentLines;
        rendered = ['', header, ...visibleLines];
      }
    } else if (this.expanded) {
      rendered = ['', header, ...contentLines];
    } else {
      // Settled compact state: single informative header (`▸ Thought: <headline> · <duration>`)
      // with zero raw multi-line leakage.
      rendered = ['', header];
    }

    if (isRenderCacheEnabled()) {
      this.renderCache = { width, lines: rendered };
    }
    return rendered;
  }

  private startSpinner(): void {
    if (this.ui === undefined || this.spinnerInterval !== undefined) return;
    this.spinnerInterval = setInterval(() => {
      this.spinnerFrame = (this.spinnerFrame + 1) % BRAILLE_SPINNER_FRAMES.length;
      this.markRenderDirty();
      this.ui?.requestRender();
    }, BRAILLE_SPINNER_INTERVAL_MS);
  }

  private stopSpinner(): void {
    if (this.spinnerInterval === undefined) return;
    clearInterval(this.spinnerInterval);
    this.spinnerInterval = undefined;
  }
}
