import { isPartialOscColorResponse, type RgbColor, type TUI } from '@kiki/pi-tui';

import {
  ESC,
  OSC_COLOR_RESPONSE,
  TERMINAL_THEME_DARK,
  TERMINAL_THEME_DETECT_SETTLE_GRACE_MS,
  TERMINAL_THEME_INPUT_BUFFER_MAX_LENGTH,
  TERMINAL_THEME_LIGHT,
  TERMINAL_THEME_LIVE_QUERY_TIMEOUT_MS,
  TERMINAL_THEME_LIVE_REPROBE_DEBOUNCE_MS,
} from '#/tui/constant/terminal';
import type { ResolvedTheme } from '#/tui/theme/colors';
import { parseColorFgBg } from '#/tui/theme/detect';
import {
  extractOsc10ForegroundColor,
  extractOsc11BackgroundColor,
  resolveThemeFromTerminalColors,
} from '#/tui/theme/terminal-background';

export {
  DISABLE_TERMINAL_THEME_REPORTING,
  ENABLE_TERMINAL_THEME_REPORTING,
  OSC10_QUERY,
  OSC11_QUERY,
  QUERY_TERMINAL_THEME,
  TERMINAL_THEME_DARK,
  TERMINAL_THEME_LIGHT,
} from '#/tui/constant/terminal';

const TERMINAL_THEME_REPORT_GLOBAL = /\u001B\[\?997;(1|2)n/g;
const BRACKETED_PASTE_START = '\u001B[200~';
const BRACKETED_PASTE_END = '\u001B[201~';

export function hasTerminalThemeReport(data: string): boolean {
  return data.includes(TERMINAL_THEME_DARK) || data.includes(TERMINAL_THEME_LIGHT);
}

export interface TerminalThemeInputState {
  oscBuffer: string;
  inBracketedPaste: boolean;
}

export type TerminalThemeInputResult =
  | {
      consume?: boolean;
      data?: string;
    }
  | undefined;

export function createTerminalThemeInputState(): TerminalThemeInputState {
  return { oscBuffer: '', inBracketedPaste: false };
}

export function handleTerminalThemeInput(
  data: string,
  onTheme: (theme: ResolvedTheme) => void,
  inputState: TerminalThemeInputState = createTerminalThemeInputState(),
): TerminalThemeInputResult {
  const hadBuffered = inputState.oscBuffer !== '';
  let output = '';
  let pos = 0;

  while (pos < data.length) {
    if (inputState.inBracketedPaste) {
      const endIdx = data.indexOf(BRACKETED_PASTE_END, pos);
      if (endIdx === -1) {
        output += data.slice(pos);
        break;
      }
      const afterEnd = endIdx + BRACKETED_PASTE_END.length;
      output += data.slice(pos, afterEnd);
      inputState.inBracketedPaste = false;
      pos = afterEnd;
      continue;
    }

    const startIdx = data.indexOf(BRACKETED_PASTE_START, pos);
    const segment = startIdx === -1 ? data.slice(pos) : data.slice(pos, startIdx);
    if (segment.length > 0) {
      output += processNonPasteSegment(segment, onTheme, inputState);
    }

    if (startIdx === -1) break;

    if (inputState.oscBuffer !== '') {
      if (!inputState.oscBuffer.startsWith(ESC)) {
        output += inputState.oscBuffer;
      }
      inputState.oscBuffer = '';
    }
    output += BRACKETED_PASTE_START;
    inputState.inBracketedPaste = true;
    pos = startIdx + BRACKETED_PASTE_START.length;
  }

  if (!hadBuffered && inputState.oscBuffer === '' && output === data) {
    return undefined;
  }
  return resultFromRemaining(output);
}

function processNonPasteSegment(
  segment: string,
  onTheme: (theme: ResolvedTheme) => void,
  inputState: TerminalThemeInputState,
): string {
  if (inputState.oscBuffer !== '') {
    const candidate = `${inputState.oscBuffer}${segment}`;
    const stripped = stripOscColorAndSchemeReports(candidate, onTheme);
    if (stripped !== candidate) {
      inputState.oscBuffer = '';
      const partialStart = findPartialOscColorStart(stripped);
      if (partialStart !== -1) {
        inputState.oscBuffer = stripped.slice(partialStart);
        return stripped.slice(0, partialStart);
      }
      return stripped;
    }

    if (
      isPartialOscColorResponse(candidate) &&
      candidate.length <= TERMINAL_THEME_INPUT_BUFFER_MAX_LENGTH
    ) {
      inputState.oscBuffer = candidate;
      return '';
    }

    const prevBuffer = inputState.oscBuffer;
    inputState.oscBuffer = '';
    const partialStart = findPartialOscColorStart(candidate);
    if (partialStart > 0) {
      inputState.oscBuffer = candidate.slice(partialStart);
      return prevBuffer.startsWith(ESC)
        ? candidate.slice(prevBuffer.length, partialStart)
        : candidate.slice(0, partialStart);
    }
    return prevBuffer.startsWith(ESC) ? segment : candidate;
  }

  const remaining = stripOscColorAndSchemeReports(segment, onTheme);
  const partialStart = findPartialOscColorStart(remaining);
  if (partialStart !== -1) {
    inputState.oscBuffer = remaining.slice(partialStart);
    return remaining.slice(0, partialStart);
  }
  return remaining;
}

function stripOscColorAndSchemeReports(
  data: string,
  onTheme: (theme: ResolvedTheme) => void,
): string {
  let remaining = data;
  let fg: RgbColor | null = null;
  let bg: RgbColor | null = null;

  for (;;) {
    const match = OSC_COLOR_RESPONSE.exec(remaining);
    if (match === null) break;

    if (match[1] === '10') {
      const parsed = extractOsc10ForegroundColor(match[0]);
      if (parsed !== null) fg = parsed;
    } else if (match[1] === '11') {
      const parsed = extractOsc11BackgroundColor(match[0]);
      if (parsed !== null) bg = parsed;
    }

    remaining = `${remaining.slice(0, match.index)}${remaining.slice(match.index + match[0].length)}`;
  }

  let schemeFromReport: ResolvedTheme | null = null;
  if (hasTerminalThemeReport(remaining)) {
    remaining = remaining.replaceAll(TERMINAL_THEME_REPORT_GLOBAL, (_full, code: string) => {
      schemeFromReport = code === '2' ? 'light' : 'dark';
      return '';
    });
  }

  const colorTheme = resolveThemeFromTerminalColors({ fg, bg });
  if (colorTheme !== null) {
    onTheme(colorTheme);
  } else if (schemeFromReport !== null) {
    onTheme(schemeFromReport);
  }

  return remaining;
}

function findPartialOscColorStart(data: string): number {
  for (let i = 0; i < data.length; i++) {
    const ch = data[i];
    if (ch !== ESC && ch !== ']') continue;
    if (isPartialOscColorResponse(data.slice(i))) {
      return i;
    }
  }
  return -1;
}

function resultFromRemaining(data: string): TerminalThemeInputResult {
  if (data.length === 0) return { consume: true };
  return { data };
}

export type LiveTerminalThemeQueryTarget = Pick<
  TUI,
  'queryTerminalForegroundColor' | 'queryTerminalBackgroundColor' | 'queryTerminalColorScheme'
>;

export async function queryLiveTerminalColorsTheme(
  ui: Pick<TUI, 'queryTerminalForegroundColor' | 'queryTerminalBackgroundColor'>,
  timeoutMs = TERMINAL_THEME_LIVE_QUERY_TIMEOUT_MS,
  settleGraceMs = TERMINAL_THEME_DETECT_SETTLE_GRACE_MS,
): Promise<ResolvedTheme | null> {
  const startedAt = Date.now();
  let fg: RgbColor | null = null;
  let bg: RgbColor | null = null;
  let fgDone = false;
  let bgDone = false;

  const { promise, resolve } = Promise.withResolvers<ResolvedTheme | null>();
  let settled = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;

  const finish = (): void => {
    if (settled) return;
    settled = true;
    if (graceTimer !== undefined) {
      clearTimeout(graceTimer);
      graceTimer = undefined;
    }
    resolve(resolveThemeFromTerminalColors({ fg, bg }));
  };

  const onPartial = (): void => {
    if (settled) return;
    if (fgDone && bgDone) {
      finish();
      return;
    }
    if ((fg !== null || bg !== null) && graceTimer === undefined) {
      const remaining = Math.max(0, timeoutMs - (Date.now() - startedAt));
      const graceDelay = Math.min(settleGraceMs, remaining);
      if (graceDelay <= 0) {
        finish();
        return;
      }
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        finish();
      }, graceDelay);
    }
  };

  void ui
    .queryTerminalForegroundColor({ timeoutMs })
    .then((color) => {
      fg = color ?? null;
    })
    .catch(() => {
      fg = null;
    })
    .finally(() => {
      fgDone = true;
      onPartial();
    });

  void ui
    .queryTerminalBackgroundColor({ timeoutMs })
    .then((color) => {
      bg = color ?? null;
    })
    .catch(() => {
      bg = null;
    })
    .finally(() => {
      bgDone = true;
      onPartial();
    });

  return promise;
}

export interface ResolveLiveTerminalThemeOptions {
  readonly timeoutMs?: number;
  readonly settleGraceMs?: number;
  readonly colorFgBg?: string;
  readonly isActive?: () => boolean;
}

export async function resolveLiveTerminalTheme(
  ui: LiveTerminalThemeQueryTarget,
  options: ResolveLiveTerminalThemeOptions = {},
): Promise<ResolvedTheme> {
  if (options.isActive?.() === false) return 'dark';
  const timeoutMs = options.timeoutMs ?? TERMINAL_THEME_LIVE_QUERY_TIMEOUT_MS;
  const fromColors = await queryLiveTerminalColorsTheme(
    ui,
    timeoutMs,
    options.settleGraceMs ?? TERMINAL_THEME_DETECT_SETTLE_GRACE_MS,
  );
  if (fromColors !== null) return fromColors;
  if (options.isActive?.() === false) return 'dark';

  const fromScheme = await ui.queryTerminalColorScheme({ timeoutMs }).catch(() => undefined);
  if (fromScheme !== undefined) return fromScheme;

  const fromColorFgBg = parseColorFgBg(options.colorFgBg ?? process.env['COLORFGBG']);
  if (fromColorFgBg !== null) return fromColorFgBg;

  return 'dark';
}

export interface TerminalThemeTrackingOptions {
  readonly shouldAutoDetect?: () => boolean;
  readonly reprobeDebounceMs?: number;
  readonly queryTimeoutMs?: number;
  readonly settleGraceMs?: number;
}

export interface TerminalThemeTrackingHandle {
  scheduleReprobe(): void;
  dispose(): void;
}

export type TerminalThemeTrackingUI = Pick<
  TUI,
  | 'addInputListener'
  | 'onTerminalColorSchemeChange'
  | 'onTerminalResize'
  | 'setTerminalColorSchemeNotifications'
  | 'queryTerminalForegroundColor'
  | 'queryTerminalBackgroundColor'
>;

export function installTerminalThemeTracking(
  ui: TerminalThemeTrackingUI,
  onTheme: (theme: ResolvedTheme) => void,
  options: TerminalThemeTrackingOptions = {},
): TerminalThemeTrackingHandle {
  const shouldAutoDetect = options.shouldAutoDetect ?? (() => true);
  const reprobeDebounceMs = options.reprobeDebounceMs ?? TERMINAL_THEME_LIVE_REPROBE_DEBOUNCE_MS;
  const queryTimeoutMs = options.queryTimeoutMs ?? TERMINAL_THEME_LIVE_QUERY_TIMEOUT_MS;
  const settleGraceMs = options.settleGraceMs ?? TERMINAL_THEME_DETECT_SETTLE_GRACE_MS;

  let disposed = false;
  let probeInFlight = false;
  let reprobePending = false;
  let reprobeTimer: ReturnType<typeof setTimeout> | undefined;

  const emitIfAuto = (theme: ResolvedTheme): void => {
    if (disposed || !shouldAutoDetect()) return;
    onTheme(theme);
  };

  const inputState = createTerminalThemeInputState();
  const disposeInputListener = ui.addInputListener((data) =>
    handleTerminalThemeInput(data, emitIfAuto, inputState),
  );
  const disposeColorScheme = ui.onTerminalColorSchemeChange((scheme) => {
    emitIfAuto(scheme);
  });

  const scheduleReprobe = (): void => {
    if (disposed || !shouldAutoDetect()) return;
    if (probeInFlight) {
      reprobePending = true;
      return;
    }
    if (reprobeTimer !== undefined) {
      clearTimeout(reprobeTimer);
    }
    reprobeTimer = setTimeout(() => {
      reprobeTimer = undefined;
      if (disposed || !shouldAutoDetect()) return;
      if (probeInFlight) {
        reprobePending = true;
        return;
      }
      probeInFlight = true;
      void queryLiveTerminalColorsTheme(ui, queryTimeoutMs, settleGraceMs)
        .then((detected) => {
          if (detected !== null) emitIfAuto(detected);
        })
        .catch(() => {})
        .finally(() => {
          probeInFlight = false;
          const shouldRetry = reprobePending;
          reprobePending = false;
          if (shouldRetry && !disposed && shouldAutoDetect()) {
            scheduleReprobe();
          }
        });
    }, reprobeDebounceMs);
  };

  const disposeResize = ui.onTerminalResize(() => {
    scheduleReprobe();
  });

  ui.setTerminalColorSchemeNotifications(true);

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    reprobePending = false;
    if (reprobeTimer !== undefined) {
      clearTimeout(reprobeTimer);
      reprobeTimer = undefined;
    }
    disposeResize();
    disposeColorScheme();
    disposeInputListener();
    ui.setTerminalColorSchemeNotifications(false);
  };

  return { scheduleReprobe, dispose };
}
