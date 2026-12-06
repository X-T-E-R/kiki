import {
  parseOsc10ForegroundColor,
  parseOsc11BackgroundColor,
  type RgbColor,
} from '@kiki/pi-tui';

import { ESC, OSC10_RESPONSE, OSC11_RESPONSE } from '#/tui/constant/terminal';

import type { ResolvedTheme } from './colors';

export interface TerminalColorSample {
  readonly fg?: RgbColor | null;
  readonly bg?: RgbColor | null;
}

const DARK_BG_LUMA_THRESHOLD = 0.42;
const LIGHT_BG_LUMA_THRESHOLD = 0.58;

export function relativeLuminance(color: RgbColor): number {
  return (0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b) / 255;
}

export function resolveThemeFromTerminalColors(sample: TerminalColorSample): ResolvedTheme | null {
  const bg = sample.bg ?? null;
  const fg = sample.fg ?? null;
  if (bg !== null && fg !== null) {
    const bgLuma = relativeLuminance(bg);
    if (bgLuma < DARK_BG_LUMA_THRESHOLD) return 'dark';
    if (bgLuma > LIGHT_BG_LUMA_THRESHOLD) return 'light';
    const fgLuma = relativeLuminance(fg);
    return fgLuma > bgLuma ? 'dark' : 'light';
  }
  if (bg !== null) {
    return relativeLuminance(bg) > 0.5 ? 'light' : 'dark';
  }
  if (fg !== null) {
    return relativeLuminance(fg) >= 0.5 ? 'dark' : 'light';
  }
  return null;
}

export function extractOsc10ForegroundColor(data: string): RgbColor | null {
  const match = OSC10_RESPONSE.exec(data);
  if (match === null) return null;
  const seq = match[0].startsWith(ESC) ? match[0] : `${ESC}${match[0]}`;
  return parseOsc10ForegroundColor(seq) ?? null;
}

export function extractOsc11BackgroundColor(data: string): RgbColor | null {
  const match = OSC11_RESPONSE.exec(data);
  if (match === null) return null;
  const seq = match[0].startsWith(ESC) ? match[0] : `${ESC}${match[0]}`;
  return parseOsc11BackgroundColor(seq) ?? null;
}

export function parseOsc10ForegroundTheme(data: string): ResolvedTheme | null {
  const fg = extractOsc10ForegroundColor(data);
  return fg === null ? null : resolveThemeFromTerminalColors({ fg });
}

export function parseOsc11BackgroundTheme(data: string): ResolvedTheme | null {
  const bg = extractOsc11BackgroundColor(data);
  return bg === null ? null : resolveThemeFromTerminalColors({ bg });
}

export function themeFromHexChannels(rHex: string, gHex: string, bHex: string): ResolvedTheme {
  const r = normalizeChannel(rHex);
  const g = normalizeChannel(gHex);
  const b = normalizeChannel(bHex);
  const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luma > 0.5 ? 'light' : 'dark';
}

function normalizeChannel(hex: string): number {
  const max = (1 << (hex.length * 4)) - 1;
  const value = parseInt(hex, 16);
  return Number.isFinite(value) ? value / max : 0;
}
