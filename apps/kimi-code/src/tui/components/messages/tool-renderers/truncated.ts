import { Text, truncateToWidth, type Component } from '@kiki/pi-tui';

import { currentTheme } from '#/tui/theme';
import type { ColorPalette } from '#/tui/theme/colors';
import { isRenderCacheEnabled } from '#/tui/utils/render-cache';

import type { ResultRenderer } from './types';
import { PREVIEW_LINES } from './types';

const DEFAULT_INDENT = 2;

export function trimTrailingEmptyLines(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0) {
    const line = lines[end - 1];
    if (line === undefined || line.length > 0) break;
    end--;
  }
  return lines.slice(0, end);
}

/**
 * Component that renders tool output with wrap-aware line truncation.
 * Uses pi-tui's Text component to compute actual visual wrapped lines,
 * then caps at PREVIEW_LINES. This handles long single-line output (e.g.
 * JSON blobs) that would otherwise wrap to dozens of visual rows.
 */
export class TruncatedOutputComponent implements Component {
  private textComponent: Text;
  private readonly expanded: boolean;
  private readonly maxLines: number;
  private readonly indent: number;
  private readonly expandHint: boolean;
  private readonly tail: boolean;
  /** Truncated output for the Text lines it was cut from, so an unchanged render returns the same array. */
  private truncatedCache: { source: string[]; width: number; lines: string[] } | undefined;

  constructor(
    output: string,
    options: {
      expanded: boolean;
      isError: boolean | undefined;
      maxLines?: number;
      indent?: number;
      // When false, the truncation footer omits the "Ctrl+O to expand" promise
      // (for contexts whose output is fixed-truncated and never expands).
      expandHint?: boolean;
      // When true, collapsed rendering keeps the latest visual rows instead of
      // the first rows. This is useful for live output from a running command.
      tail?: boolean;
      // Foreground colour for successful (non-error) output. Defaults to
      // `textDim`; Bash passes `textMuted` so its result sits one shade below
      // the `textDim` command. Error output always uses `error`.
      color?: keyof ColorPalette;
    },
  ) {
    this.expanded = options.expanded;
    this.maxLines = options.maxLines ?? PREVIEW_LINES;
    this.indent = options.indent ?? DEFAULT_INDENT;
    this.expandHint = options.expandHint ?? true;
    this.tail = options.tail ?? false;
    const cleaned = trimTrailingEmptyLines(output.split('\n')).join('\n');
    const successColor = options.color ?? 'textDim';
    this.textComponent = new Text(
      options.isError ? currentTheme.fg('error', cleaned) : currentTheme.fg(successColor, cleaned),
      this.indent,
      0,
    );
  }

  invalidate(): void {
    // Text component caches wrapped lines; invalidate on terminal resize.
    this.textComponent.invalidate();
    this.truncatedCache = undefined;
  }

  private renderHint(width: number, hint: string): string {
    const indentWidth = Math.min(this.indent, Math.max(0, width));
    const hintWidth = Math.max(0, width - indentWidth);
    return ' '.repeat(indentWidth) + currentTheme.dim(truncateToWidth(hint, hintWidth, '…'));
  }

  render(width: number): string[] {
    const contentLines = this.textComponent.render(width);

    if (this.expanded || contentLines.length <= this.maxLines) {
      return contentLines;
    }
    // Text returns the same array until its text, width or theme changes.
    const cache = this.truncatedCache;
    if (isRenderCacheEnabled() && cache?.source === contentLines && cache.width === width) {
      return cache.lines;
    }
    const lines = this.truncate(contentLines, width);
    if (isRenderCacheEnabled()) this.truncatedCache = { source: contentLines, width, lines };
    return lines;
  }

  private truncate(contentLines: string[], width: number): string[] {
    const remaining = contentLines.length - this.maxLines;
    const noun = remaining === 1 ? 'line' : 'lines';
    if (this.tail) {
      const shown = contentLines.slice(contentLines.length - this.maxLines);
      const hint = this.expandHint
        ? `... (${String(remaining)} earlier ${noun}, Ctrl+O to expand)`
        : `... (${String(remaining)} earlier ${noun})`;
      return [this.renderHint(width, hint), ...shown];
    }

    const shown = contentLines.slice(0, this.maxLines);
    const hint = this.expandHint
      ? `... (${String(remaining)} more ${noun}, Ctrl+O to expand)`
      : `... (${String(remaining)} more ${noun})`;
    return [...shown, this.renderHint(width, hint)];
  }
}

export const renderTruncated: ResultRenderer = (_toolCall, result, ctx) => {
  if (!result.output) return [];
  return [
    new TruncatedOutputComponent(result.output, {
      expanded: ctx.expanded,
      isError: result.is_error ?? false,
    }),
  ];
};
