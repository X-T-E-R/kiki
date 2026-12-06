import { truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from '@kiki/pi-tui';

import { currentTheme, type ColorPalette, type ColorToken } from '#/tui/theme';
import { isRenderCacheEnabled } from '#/tui/utils/render-cache';

export interface IncrementalWrapOptions {
  readonly prefix?: string;
  readonly indent?: number;
  readonly trimTrailingEmpty?: boolean;
}

/**
 * Incrementally wraps multi-line text into width-padded visual lines so
 * streaming appends only wrap the trailing logical line(s) after the last
 * newline, keeping every sealed prefix line reference-identical across frames.
 */
export class IncrementalWrappedLines {
  private readonly prefix: string;
  private readonly rightPadWidth: number;
  private readonly trimTrailingEmpty: boolean;

  private cachedWidth = -1;
  private cachedPalette: ColorPalette | undefined;
  private lastText = '';
  private sealedEnd = 0;
  private sealedVisualLines: string[] = [];
  private sealedNonEmptyVisualEnd = 0;
  private cachedOutput: string[] = [];

  constructor(options: IncrementalWrapOptions = {}) {
    if (options.prefix !== undefined) {
      this.prefix = options.prefix;
      this.rightPadWidth = 0;
    } else {
      const indent = Math.max(0, options.indent ?? 0);
      this.prefix = ' '.repeat(indent);
      this.rightPadWidth = indent;
    }
    this.trimTrailingEmpty = options.trimTrailingEmpty ?? false;
  }

  invalidate(): void {
    this.cachedWidth = -1;
    this.cachedPalette = undefined;
    this.lastText = '';
    this.sealedEnd = 0;
    this.sealedVisualLines = [];
    this.sealedNonEmptyVisualEnd = 0;
    this.cachedOutput = [];
  }

  render(text: string, width: number, styleLine: (line: string) => string): string[] {
    const safeWidth = Math.max(1, width);
    const palette = currentTheme.palette;
    const cacheEnabled = isRenderCacheEnabled();

    if (
      cacheEnabled &&
      this.cachedWidth === safeWidth &&
      this.cachedPalette === palette &&
      this.lastText === text
    ) {
      return this.cachedOutput;
    }

    if (text.length === 0 || (this.trimTrailingEmpty && text.trim().length === 0)) {
      this.cachedWidth = safeWidth;
      this.cachedPalette = palette;
      this.lastText = text;
      this.sealedEnd = 0;
      this.sealedVisualLines = [];
      this.sealedNonEmptyVisualEnd = 0;
      this.cachedOutput = [];
      return this.cachedOutput;
    }

    const canReuseSealed =
      cacheEnabled &&
      this.cachedWidth === safeWidth &&
      this.cachedPalette === palette &&
      this.sealedEnd > 0 &&
      text.length >= this.sealedEnd &&
      (text.startsWith(this.lastText) ||
        text.startsWith(this.lastText.slice(0, this.sealedEnd)));

    if (!canReuseSealed) {
      this.sealedEnd = 0;
      this.sealedVisualLines = [];
      this.sealedNonEmptyVisualEnd = 0;
    }

    const prefixWidth = this.prefix.length;
    const contentWidth = Math.max(1, safeWidth - prefixWidth - this.rightPadWidth);
    const rightMargin = this.rightPadWidth > 0 ? ' '.repeat(this.rightPadWidth) : '';

    const tailSlice = this.sealedEnd === 0 ? text : text.slice(this.sealedEnd);
    const lastNewline = tailSlice.lastIndexOf('\n');

    if (lastNewline !== -1) {
      const newlySealed = tailSlice.slice(0, lastNewline);
      const rawSealedLines = newlySealed.split('\n');
      for (const rawLine of rawSealedLines) {
        this.pushWrappedLine(rawLine, contentWidth, safeWidth, rightMargin, styleLine, true);
      }
      this.sealedEnd += lastNewline + 1;
    }

    const unsealedRaw = lastNewline === -1 ? tailSlice : tailSlice.slice(lastNewline + 1);
    const tailVisualLines: string[] = [];
    let tailHasNonEmpty = false;
    if (unsealedRaw.length > 0) {
      tailHasNonEmpty = true;
      this.wrapInto(
        unsealedRaw,
        contentWidth,
        safeWidth,
        rightMargin,
        styleLine,
        tailVisualLines,
      );
    } else if (!this.trimTrailingEmpty && lastNewline !== -1) {
      this.wrapInto('', contentWidth, safeWidth, rightMargin, styleLine, tailVisualLines);
    }

    let output: string[];
    if (this.trimTrailingEmpty && !tailHasNonEmpty) {
      output =
        this.sealedNonEmptyVisualEnd === this.sealedVisualLines.length
          ? this.sealedVisualLines.slice()
          : this.sealedVisualLines.slice(0, this.sealedNonEmptyVisualEnd);
    } else if (tailVisualLines.length === 0) {
      output = this.sealedVisualLines.slice();
    } else {
      output = this.sealedVisualLines.concat(tailVisualLines);
    }

    this.cachedWidth = safeWidth;
    this.cachedPalette = palette;
    this.lastText = text;
    this.cachedOutput = output;
    return output;
  }

  private pushWrappedLine(
    rawLine: string,
    contentWidth: number,
    fullWidth: number,
    rightMargin: string,
    styleLine: (line: string) => string,
    trackNonEmpty: boolean,
  ): void {
    this.wrapInto(
      rawLine,
      contentWidth,
      fullWidth,
      rightMargin,
      styleLine,
      this.sealedVisualLines,
    );
    if (trackNonEmpty && rawLine.length > 0) {
      this.sealedNonEmptyVisualEnd = this.sealedVisualLines.length;
    }
  }

  private wrapInto(
    rawLine: string,
    contentWidth: number,
    fullWidth: number,
    rightMargin: string,
    styleLine: (line: string) => string,
    target: string[],
  ): void {
    const normalized = rawLine.includes('\t') ? rawLine.replaceAll('\t', '   ') : rawLine;
    const styled = normalized.length > 0 ? styleLine(normalized) : '';
    const wrapped = wrapTextWithAnsi(styled, contentWidth);
    for (const line of wrapped) {
      const withMargins = this.prefix + line + rightMargin;
      const paddingNeeded = Math.max(0, fullWidth - visibleWidth(withMargins));
      target.push(paddingNeeded > 0 ? withMargins + ' '.repeat(paddingNeeded) : withMargins);
    }
  }
}

export interface LiveOutputComponentOptions {
  readonly expanded: boolean;
  readonly maxLines: number;
  readonly indent?: number;
  readonly color?: ColorToken;
  readonly expandHint?: boolean;
}

/**
 * Persistent streaming tool-output component backed by `IncrementalWrappedLines`.
 * Replaces per-chunk `ShellExecutionComponent` -> `TruncatedOutputComponent`
 * reconstruction so streaming hundreds of KB of live Bash output stays O(delta).
 */
export class IncrementalLiveOutputComponent implements Component {
  private readonly wrapper: IncrementalWrappedLines;
  private readonly indent: number;
  private readonly maxLines: number;
  private readonly color: ColorToken;
  private readonly expandHint: boolean;
  private expanded: boolean;
  private text: string;
  private truncatedCache: { source: string[]; width: number; expanded: boolean; lines: string[] } | undefined;

  constructor(text: string, options: LiveOutputComponentOptions) {
    this.text = text;
    this.expanded = options.expanded;
    this.maxLines = options.maxLines;
    this.indent = options.indent ?? 2;
    this.color = options.color ?? 'textMuted';
    this.expandHint = options.expandHint ?? true;
    this.wrapper = new IncrementalWrappedLines({
      indent: this.indent,
      trimTrailingEmpty: true,
    });
  }

  setText(text: string): void {
    if (this.text === text) return;
    this.text = text;
    this.truncatedCache = undefined;
  }

  setExpanded(expanded: boolean): void {
    if (this.expanded === expanded) return;
    this.expanded = expanded;
    this.truncatedCache = undefined;
  }

  invalidate(): void {
    this.wrapper.invalidate();
    this.truncatedCache = undefined;
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, width);
    const allLines = this.wrapper.render(this.text, safeWidth, (line) =>
      currentTheme.fg(this.color, line),
    );
    if (this.expanded || allLines.length <= this.maxLines) {
      return allLines;
    }
    const cached = this.truncatedCache;
    if (
      isRenderCacheEnabled() &&
      cached !== undefined &&
      cached.source === allLines &&
      cached.width === safeWidth &&
      cached.expanded === this.expanded
    ) {
      return cached.lines;
    }
    const remaining = allLines.length - this.maxLines;
    const noun = remaining === 1 ? 'line' : 'lines';
    const hintText = this.expandHint
      ? `... (${String(remaining)} earlier ${noun}, Ctrl+O to expand)`
      : `... (${String(remaining)} earlier ${noun})`;
    const indentWidth = Math.min(this.indent, safeWidth);
    const hintRow =
      ' '.repeat(indentWidth) +
      currentTheme.dim(truncateToWidth(hintText, Math.max(0, safeWidth - indentWidth), '…'));
    const lines = [hintRow, ...allLines.slice(allLines.length - this.maxLines)];
    if (isRenderCacheEnabled()) {
      this.truncatedCache = { source: allLines, width: safeWidth, expanded: this.expanded, lines };
    }
    return lines;
  }
}
