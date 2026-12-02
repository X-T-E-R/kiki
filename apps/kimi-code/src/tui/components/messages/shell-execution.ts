import type { Component } from '@kiki/pi-tui';
import { Container, Text, truncateToWidth } from '@kiki/pi-tui';

import {
  NARROW_COMMAND_PREVIEW_LINES,
  NARROW_VIEWPORT_WIDTH,
  SHELL_ERROR_PREVIEW_LINES,
} from '#/tui/constant/rendering';
import { currentTheme } from '#/tui/theme';
import type { ToolCallBlockData, ToolResultBlockData } from '#/tui/types';
import { isRenderCacheEnabled } from '#/tui/utils/render-cache';

import type { ResultRenderer } from './tool-renderers/types';
import { PREVIEW_LINES } from './tool-renderers/types';
import { TruncatedOutputComponent } from './tool-renderers/truncated';

const COMMAND_INDENT = 2;

class WrappedCommandPreviewComponent implements Component {
  private readonly textComponent: Text;
  private cache: { width: number; source: string[]; lines: string[] } | undefined;

  constructor(
    command: string,
    private readonly maxLines: number | undefined,
  ) {
    const formatted = command
      .split('\n')
      .map((line, i) =>
        i === 0
          ? currentTheme.fg('shellMode', '$ ') + currentTheme.dim(line)
          : `  ${currentTheme.dim(line)}`,
      )
      .join('\n');
    this.textComponent = new Text(formatted, COMMAND_INDENT, 0);
  }

  invalidate(): void {
    this.textComponent.invalidate();
    this.cache = undefined;
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, width);
    const visualLines = this.textComponent.render(safeWidth);
    const effectiveMaxLines =
      this.maxLines === undefined
        ? undefined
        : safeWidth < NARROW_VIEWPORT_WIDTH
          ? Math.min(this.maxLines, NARROW_COMMAND_PREVIEW_LINES)
          : this.maxLines;
    if (effectiveMaxLines === undefined || visualLines.length <= effectiveMaxLines) {
      return visualLines;
    }
    const cached = this.cache;
    if (isRenderCacheEnabled() && cached?.width === safeWidth && cached.source === visualLines) {
      return cached.lines;
    }
    const remaining = visualLines.length - effectiveMaxLines;
    const noun = remaining === 1 ? 'line' : 'lines';
    const indentWidth = Math.min(COMMAND_INDENT, safeWidth);
    const hintText = `... (+${String(remaining)} more ${noun}, Ctrl+O to expand)`;
    const hintRow =
      ' '.repeat(indentWidth) +
      currentTheme.dim(truncateToWidth(hintText, Math.max(0, safeWidth - indentWidth), '…'));
    const lines = [...visualLines.slice(0, effectiveMaxLines), hintRow];
    if (isRenderCacheEnabled()) {
      this.cache = { width: safeWidth, source: visualLines, lines };
    }
    return lines;
  }
}

export interface ShellExecutionOptions {
  readonly command?: string;
  readonly result?: ToolResultBlockData;
  readonly expanded?: boolean;
  readonly showCommand?: boolean;
  /**
   * Max command lines to render. `undefined` means no cap — used by the
   * ctrl+o expanded view so the user can see the full multi-line command
   * even when the header preview was truncated.
   */
  readonly commandPreviewLines?: number;
  readonly resultPreviewLines?: number;
  readonly tailOutput?: boolean;
  readonly expandHint?: boolean;
}

export class ShellExecutionComponent extends Container {
  private renderCache: { width: number; childLines: string[][]; lines: string[] } | undefined;

  constructor(options: ShellExecutionOptions) {
    super();

    if (options.showCommand === true) {
      this.addCommandPreview(options.command ?? '', options.commandPreviewLines);
    }

    if (options.result !== undefined) {
      this.addResultPreview(
        options.result,
        options.expanded ?? false,
        options.resultPreviewLines ?? PREVIEW_LINES,
        options.tailOutput ?? false,
        options.expandHint ?? true,
      );
    }
  }

  // Returns the previous array while every child returns its previous array,
  // so the tool card around this one can reuse its own output too.
  override render(width: number): string[] {
    const safeWidth = Math.max(1, width);
    const childLines = this.children.map((child) => child.render(safeWidth));
    const cache = this.renderCache;
    if (
      isRenderCacheEnabled() &&
      cache?.width === safeWidth &&
      cache.childLines.length === childLines.length &&
      childLines.every((lines, index) => lines === cache.childLines[index])
    ) {
      return cache.lines;
    }
    const lines = childLines.flat();
    if (isRenderCacheEnabled()) this.renderCache = { width: safeWidth, childLines, lines };
    return lines;
  }

  private addCommandPreview(command: string, previewLines: number | undefined): void {
    if (command.length === 0) return;
    this.addChild(new WrappedCommandPreviewComponent(command, previewLines));
  }

  private addResultPreview(
    result: ToolResultBlockData,
    expanded: boolean,
    previewLines: number,
    tailOutput: boolean,
    expandHint: boolean,
  ): void {
    if (!result.output) return;
    this.addChild(
      new TruncatedOutputComponent(result.output, {
        expanded,
        isError: result.is_error ?? false,
        maxLines: previewLines,
        tail: tailOutput,
        expandHint,
        color: 'textMuted',
      }),
    );
  }
}

export const shellExecutionResultRenderer: ResultRenderer = (
  _toolCall: ToolCallBlockData,
  result: ToolResultBlockData,
  ctx,
): Component[] => [
  // Result only. The command preview is owned by ToolCallComponent's
  // buildCallPreview across the whole lifecycle (streaming, running, and
  // done); rendering it here too would duplicate the command once the result
  // lands.
  new ShellExecutionComponent({
    result,
    expanded: ctx.expanded,
    resultPreviewLines: result.is_error === true ? SHELL_ERROR_PREVIEW_LINES : undefined,
    tailOutput: result.is_error === true,
  }),
];
