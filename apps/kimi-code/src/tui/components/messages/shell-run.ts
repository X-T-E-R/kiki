import { Container, Text, type Component } from '@kiki/pi-tui';

import { SHELL_OUTPUT_PREVIEW_LINES } from '#/tui/constant/rendering';
import { currentTheme } from '#/tui/theme';
import { IncrementalWrappedLines } from '#/tui/utils/incremental-lines';
import { formatBashOutputForDisplay, sanitizeShellOutput } from '#/tui/utils/shell-output';

import { TruncatedOutputComponent } from './tool-renderers/truncated';

const RUNNING_TAIL_LINES = 5;
const TIMER_INTERVAL_MS = 1000;
// Cap the live running buffer so a command that spews output for minutes can't
// grow memory without bound or make every render re-strip a multi-MB string.
// Only affects the transient running tail; the final view uses the full
// captured stdout/stderr passed to finish(). When the cap drops older output,
// the expanded running view says so via TRUNCATED_RUNNING_NOTICE.
const MAX_COMBINED_CHARS = 256 * 1024;
const KEEP_COMBINED_CHARS = 64 * 1024;

const TRUNCATED_RUNNING_NOTICE = '... (output truncated)';
// ESC or 8-bit C1 control introducers that can span across chunks.
const ESC_OR_C1_RE = /[\u001B\u0090\u0098\u009B\u009D\u009E\u009F]/;

class RunningShellView implements Component {
  private readonly bodyWrapper = new IncrementalWrappedLines({
    prefix: '  ',
    trimTrailingEmpty: true,
  });
  private readonly noticeComponent = new Text('', 0, 0);
  private readonly footerComponent = new Text('', 0, 0);
  private readonly styleDimLine = (line: string): string => currentTheme.fg('textDim', line);

  constructor(
    private readonly getState: () => {
      readonly backgrounded: boolean;
      readonly expanded: boolean;
      readonly truncated: boolean;
      readonly sanitized: string;
      readonly elapsedSec: number;
    },
  ) {}

  invalidate(): void {
    this.bodyWrapper.invalidate();
    this.noticeComponent.invalidate();
    this.footerComponent.invalidate();
  }

  render(width: number): string[] {
    try {
      const state = this.getState();
      const dim = (s: string): string => currentTheme.fg('textDim', s);
      if (state.backgrounded) {
        this.footerComponent.setText(`  ${dim('Moved to background.')}`);
        return this.footerComponent.render(width);
      }

      const trimmed = state.sanitized.trimEnd();
      let bodyLines: string[];
      let extra = 0;
      if (trimmed.length === 0) {
        this.noticeComponent.setText(`  ${dim('Running…')}`);
        bodyLines = this.noticeComponent.render(width);
      } else if (state.expanded) {
        const wrapped = this.bodyWrapper.render(state.sanitized, width, this.styleDimLine);
        if (state.truncated) {
          this.noticeComponent.setText(`  ${dim(TRUNCATED_RUNNING_NOTICE)}`);
          bodyLines = [...this.noticeComponent.render(width), ...wrapped];
        } else {
          bodyLines = wrapped;
        }
      } else {
        // Collapsed live view only renders the last RUNNING_TAIL_LINES logical lines;
        // count newlines directly without splitting/re-wrapping the entire buffer.
        let lineCount = 1;
        let tailStart = 0;
        let newlinesFound = 0;
        for (let i = trimmed.length - 1; i >= 0; i--) {
          if (trimmed.codePointAt(i) === 10) {
            lineCount++;
            newlinesFound++;
            if (newlinesFound === RUNNING_TAIL_LINES) {
              tailStart = i + 1;
            }
          }
        }
        extra = Math.max(0, lineCount - RUNNING_TAIL_LINES);
        const tailText = trimmed.slice(tailStart);
        const formattedTail = tailText
          .split('\n')
          .map((line) => `  ${dim(line)}`)
          .join('\n');
        this.noticeComponent.setText(formattedTail);
        bodyLines = this.noticeComponent.render(width);
      }

      const timing = `  ${dim(`${extra > 0 ? `+${extra} lines ` : ''}(${state.elapsedSec}s)`)}`;
      const hint = `  ${dim('(Ctrl+B to run in background)')}`;
      this.footerComponent.setText(`${timing}\n${hint}`);
      return [...bodyLines, ...this.footerComponent.render(width)];
    } catch {
      this.footerComponent.setText('  (output unavailable)');
      return this.footerComponent.render(width);
    }
  }
}

/**
 * Live view for a user-initiated `!` shell command. Two phases:
 *
 *  - running: dim, ANSI-stripped tail of the combined output (the last
 *    RUNNING_TAIL_LINES lines, or the whole buffer when expanded via
 *    ctrl+o), a `+N lines` overflow marker, an elapsed `(Xs)` timer that
 *    ticks every second, and a `(Ctrl+B to run in background)` hint —
 *    matching claude-code's running card so warnings are grey rather than
 *    red while the command works.
 *  - finished: the standard `formatBashOutputForDisplay` view (stderr red only
 *    on failure) through the shared TruncatedOutputComponent — collapsed to
 *    the first SHELL_OUTPUT_PREVIEW_LINES visual rows, expanded to the full
 *    output by the global ctrl+o toggle.
 *
 * Hardened so a misbehaving command can never crash the TUI: the running
 * buffer is capped, and every render/render-request path swallows errors.
 */
export class ShellRunComponent extends Container {
  private readonly runningView: RunningShellView;
  private finalOutput = '';
  private combined = '';
  // Incrementally sanitized mirror of `combined`: chunks without cross-line
  // escape introducers append in O(chunk) instead of re-running 8 global
  // regexes over up to 256 KiB on every chunk and 1s timer tick.
  private sanitized = '';
  private sanitizedDirty = false;
  private combinedTruncated = false;
  private running = true;
  private backgrounded = false;
  private disposed = false;
  private expanded = false;
  private readonly startedAt = Date.now();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly requestRender: () => void) {
    super();
    this.runningView = new RunningShellView(() => {
      if (this.sanitizedDirty) {
        this.sanitized = sanitizeShellOutput(this.combined);
        this.sanitizedDirty = false;
      }
      return {
        backgrounded: this.backgrounded,
        expanded: this.expanded,
        truncated: this.combinedTruncated,
        sanitized: this.sanitized,
        elapsedSec: Math.floor((Date.now() - this.startedAt) / 1000),
      };
    });
    this.addChild(this.runningView);
    this.timer = setInterval(() => {
      this.tick();
    }, TIMER_INTERVAL_MS);
  }

  append(text: string): void {
    if (this.disposed || !this.running || text.length === 0) return;
    const prevCombined = this.combined;
    this.combined += text;
    if (this.combined.length > MAX_COMBINED_CHARS) {
      let cutStart = this.combined.length - KEEP_COMBINED_CHARS;
      const newline = this.combined.indexOf('\n', cutStart);
      if (newline !== -1 && newline + 1 < this.combined.length) {
        cutStart = newline + 1;
      }
      this.combined = this.combined.slice(cutStart);
      this.combinedTruncated = true;
      this.sanitizedDirty = true;
    } else if (!this.sanitizedDirty) {
      if (!ESC_OR_C1_RE.test(text) && !ESC_OR_C1_RE.test(prevCombined.slice(-64))) {
        this.sanitized += sanitizeShellOutput(text);
      } else {
        this.sanitizedDirty = true;
      }
    }
    this.flush();
  }

  finish(stdout: string, stderr: string, isError?: boolean): void {
    if (this.disposed || !this.running) return;
    this.running = false;
    this.clearTimer();
    this.finalOutput = formatBashOutputForDisplay(stdout, stderr, isError);
    this.rebuildResult();
    this.flush();
  }

  finishBackgrounded(): void {
    if (this.disposed || !this.running) return;
    this.running = false;
    this.backgrounded = true;
    this.clearTimer();
    this.flush();
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
  }

  setExpanded(expanded: boolean): void {
    if (this.disposed || this.expanded === expanded) return;
    this.expanded = expanded;
    // Running and backgrounded views re-render in place; only a finished
    // card rebuilds its result component with the new state.
    if (this.running || this.backgrounded) {
      this.flush();
      return;
    }
    this.rebuildResult();
    this.flush();
  }

  // Rebuild-on-toggle, mirroring ToolCallComponent: the result component is
  // immutable, so a new expansion state means a new component instance.
  private rebuildResult(): void {
    try {
      // Build before clearing: if the constructor throws, the old view stays.
      const next = new TruncatedOutputComponent(this.finalOutput, {
        expanded: this.expanded,
        // The stream colours are already baked into the formatted text, so
        // the component must not re-colour the whole block as an error.
        isError: false,
        maxLines: SHELL_OUTPUT_PREVIEW_LINES,
        expandHint: true,
      });
      this.clear();
      this.addChild(next);
    } catch {
      // finish() runs in a promise continuation and setExpanded() in a key
      // handler — an escaping error would surface as an unhandled rejection
      // or take down the TUI.
    }
  }

  private tick(): void {
    if (!this.running) return;
    this.flush();
  }

  private flush(): void {
    if (this.disposed) return;
    try {
      this.requestRender();
    } catch {
      // Never let a render/render-request error escape into a timer or event
      // handler — an uncaught exception there can take down the whole TUI.
    }
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
