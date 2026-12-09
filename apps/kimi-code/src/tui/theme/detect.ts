/**
 * Terminal color-scheme detection (pre-TUI startup).
 *
 * Strategy, in priority order:
 *   1. Reject — non-TTY, NO_COLOR, FORCE_COLOR=0, CI → safe `'dark'`.
 *   2. OSC 10 + OSC 11 — write `OSC10_QUERY + OSC11_QUERY`, parse foreground
 *      and background RGB/hex replies, resolve via `resolveThemeFromTerminalColors`.
 *      Resolves immediately when both arrive, or after a brief settle grace window
 *      when only one arrives, capped at `timeoutMs`.
 *   3. COLORFGBG — VT100 / xterm fallback exposing `"fg;bg"`.
 *   4. Default — `'dark'`.
 *
 * Must run before pi-tui enters raw mode; once the framework owns stdin, live
 * detection uses `pi-tui`'s `queryTerminalForegroundColor` / `queryTerminalBackgroundColor`.
 */

import type { RgbColor } from '@kiki/pi-tui';

import {
  OSC10_QUERY,
  OSC11_QUERY,
  TERMINAL_THEME_DETECT_SETTLE_GRACE_MS,
  TERMINAL_THEME_DETECT_TIMEOUT_MS,
} from '#/tui/constant/terminal';

import type { ResolvedTheme } from './colors';
import {
  extractOsc10ForegroundColor,
  extractOsc11BackgroundColor,
  resolveThemeFromTerminalColors,
} from './terminal-background';

export interface DetectOptions {
  readonly timeoutMs?: number;
  readonly settleGraceMs?: number;
}

export async function detectTerminalTheme(opts: DetectOptions = {}): Promise<ResolvedTheme> {
  if (!isInteractiveTerminal()) return 'dark';
  if (isColorOptOut()) return 'dark';

  const fromOsc = await queryOscColors({
    timeoutMs: opts.timeoutMs ?? TERMINAL_THEME_DETECT_TIMEOUT_MS,
    settleGraceMs: opts.settleGraceMs ?? TERMINAL_THEME_DETECT_SETTLE_GRACE_MS,
  });
  if (fromOsc !== null) return fromOsc;

  const fromColorFgBg = parseColorFgBg(process.env['COLORFGBG']);
  if (fromColorFgBg !== null) return fromColorFgBg;

  return 'dark';
}

function isInteractiveTerminal(): boolean {
  return (process.stdin.isTTY ?? false) && (process.stdout.isTTY ?? false);
}

function isColorOptOut(): boolean {
  const env = process.env;
  if (env['NO_COLOR'] !== undefined && env['NO_COLOR'] !== '') return true;
  if (env['FORCE_COLOR'] === '0') return true;
  if (env['CI'] !== undefined && env['CI'] !== '' && env['CI'] !== '0') return true;
  return false;
}

interface RawModeStdin {
  isRaw?: boolean;
  setRawMode(mode: boolean): NodeJS.ReadStream;
  on(event: 'data', listener: (data: Buffer) => void): NodeJS.ReadStream;
  off(event: 'data', listener: (data: Buffer) => void): NodeJS.ReadStream;
}

async function queryOscColors(opts: {
  timeoutMs: number;
  settleGraceMs: number;
}): Promise<ResolvedTheme | null> {
  const stdin = process.stdin as unknown as RawModeStdin;
  if (typeof stdin.setRawMode !== 'function') return null;
  // If something else is already listening on stdin (e.g. another raw-mode
  // consumer), don't fight for it — punt to COLORFGBG instead.
  if (process.stdin.listenerCount('data') > 0) return null;

  const wasRaw = stdin.isRaw === true;
  const startedAt = Date.now();
  let buffer = '';
  let fg: RgbColor | null = null;
  let bg: RgbColor | null = null;
  let listener: ((data: Buffer) => void) | null = null;
  let timeoutTimer: NodeJS.Timeout | null = null;
  let graceTimer: NodeJS.Timeout | null = null;

  try {
    if (!wasRaw) stdin.setRawMode(true);

    const { promise, resolve } = Promise.withResolvers<ResolvedTheme | null>();
    let settled = false;
    const finish = (theme: ResolvedTheme | null): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      resolve(theme);
    };

    listener = (chunk: Buffer): void => {
      buffer += chunk.toString('utf8');
      fg ??= extractOsc10ForegroundColor(buffer);
      bg ??= extractOsc11BackgroundColor(buffer);

      if (fg !== null && bg !== null) {
        finish(resolveThemeFromTerminalColors({ fg, bg }));
        return;
      }
      if ((fg !== null || bg !== null) && graceTimer === null) {
        const remaining = Math.max(0, opts.timeoutMs - (Date.now() - startedAt));
        const graceDelay = Math.min(opts.settleGraceMs, remaining);
        if (graceDelay <= 0) {
          finish(resolveThemeFromTerminalColors({ fg, bg }));
          return;
        }
        graceTimer = setTimeout(() => {
          graceTimer = null;
          finish(resolveThemeFromTerminalColors({ fg, bg }));
        }, graceDelay);
      }
    };

    stdin.on('data', listener);
    timeoutTimer = setTimeout(() => {
      timeoutTimer = null;
      finish(resolveThemeFromTerminalColors({ fg, bg }));
    }, opts.timeoutMs);
    try {
      process.stdout.write(`${OSC10_QUERY}${OSC11_QUERY}`);
    } catch {
      finish(null);
    }

    return await promise;
  } catch {
    return null;
  } finally {
    if (timeoutTimer !== null) clearTimeout(timeoutTimer);
    if (graceTimer !== null) clearTimeout(graceTimer);
    if (listener !== null) stdin.off('data', listener);
    if (!wasRaw) {
      try {
        stdin.setRawMode(false);
      } catch {
        /* ignore — raw mode restoration best-effort */
      }
    }
  }
}

/**
 * COLORFGBG is `"fg;bg"` (sometimes `"fg;default;bg"`). The last token is
 * the background ANSI 16-color index; 0–6 and 8 are dark, the rest light.
 */
export function parseColorFgBg(value: string | undefined): ResolvedTheme | null {
  if (value === undefined || value === '') return null;
  const parts = value.split(';');
  const bgRaw = parts.at(-1);
  if (bgRaw === undefined) return null;
  const bg = parseInt(bgRaw, 10);
  if (!Number.isInteger(bg)) return null;
  // ANSI 0=black, 1=red, 2=green, 3=yellow, 4=blue, 5=magenta, 6=cyan, 8=bright black.
  const darkBgs = new Set([0, 1, 2, 3, 4, 5, 6, 8]);
  return darkBgs.has(bg) ? 'dark' : 'light';
}
