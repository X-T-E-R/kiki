import { BEL, ESC, ST } from "#/constant/terminal";

export { BEL, ESC, ST } from "#/constant/terminal";

// Terminal theme reporting uses private CSI sequences: enable reporting,
// query once, then parse dark/light reports from the input stream.
export const QUERY_TERMINAL_THEME = `${ESC}[?996n`;
export const TERMINAL_THEME_DARK = `${ESC}[?997;1n`;
export const TERMINAL_THEME_LIGHT = `${ESC}[?997;2n`;
export const ENABLE_TERMINAL_THEME_REPORTING = `${ESC}[?2031h`;
export const DISABLE_TERMINAL_THEME_REPORTING = `${ESC}[?2031l`;

// Xterm-style focus reporting. Input listeners consume these bytes so
// they do not leak into the editor.
export const TERMINAL_FOCUS_IN = `${ESC}[I`;
export const TERMINAL_FOCUS_OUT = `${ESC}[O`;
export const ENABLE_TERMINAL_FOCUS_REPORTING = `${ESC}[?1004h`;
export const DISABLE_TERMINAL_FOCUS_REPORTING = `${ESC}[?1004l`;

// Standard OSC 10 (foreground) & OSC 11 (background) color queries. The
// response regexes intentionally allow a missing leading ESC because terminals
// can echo replies alongside other raw input, while requiring an OSC terminator
// (BEL or ST) so fragmented color channels are not parsed as complete replies.
export const OSC10_QUERY = `${ESC}]10;?${BEL}`;
export const OSC11_QUERY = `${ESC}]11;?${BEL}`;
const OSC_COLOR_TERMINATOR_PATTERN = `(?:${BEL}|${ESC}\\\\)`;
const OSC_COLOR_PAYLOAD_PATTERN = String.raw`(?:rgba?:[0-9a-f]{1,4}\/[0-9a-f]{1,4}\/[0-9a-f]{1,4}(?:\/[0-9a-f]{1,4})?|#(?:[0-9a-f]{12}|[0-9a-f]{9}|[0-9a-f]{6}|[0-9a-f]{3}))`;
export const OSC10_RESPONSE = new RegExp(
  String.raw`${ESC}?\]10;(${OSC_COLOR_PAYLOAD_PATTERN})${OSC_COLOR_TERMINATOR_PATTERN}`,
  'i',
);
export const OSC11_RESPONSE = new RegExp(
  String.raw`${ESC}?\]11;(${OSC_COLOR_PAYLOAD_PATTERN})${OSC_COLOR_TERMINATOR_PATTERN}`,
  'i',
);
export const OSC_COLOR_RESPONSE = new RegExp(
  String.raw`${ESC}?\](10|11);(${OSC_COLOR_PAYLOAD_PATTERN})${OSC_COLOR_TERMINATOR_PATTERN}`,
  'i',
);
export const OSC10_RESPONSE_PREFIX = `${ESC}]10;`;
export const OSC10_RESPONSE_PREFIX_NO_ESC = ']10;';
export const OSC11_RESPONSE_PREFIX = `${ESC}]11;`;
export const OSC11_RESPONSE_PREFIX_NO_ESC = ']11;';
export const OSC_COLOR_RESPONSE_PREFIXES = [
  OSC10_RESPONSE_PREFIX,
  OSC11_RESPONSE_PREFIX,
] as const;
export const OSC_COLOR_RESPONSE_NO_ESC_PREFIXES = [
  OSC10_RESPONSE_PREFIX_NO_ESC,
  OSC11_RESPONSE_PREFIX_NO_ESC,
] as const;

// Keep notification/title payloads bounded so terminal tabs and desktop
// notifications stay readable.
export const MAX_TERMINAL_NOTIFICATION_MESSAGE_LENGTH = 240;
export const MAX_TERMINAL_TITLE_LENGTH = 32;

// OSC 10/11 probing must be short because unsupported terminals do not reply.
export const TERMINAL_THEME_DETECT_TIMEOUT_MS = 250;
export const TERMINAL_THEME_DETECT_SETTLE_GRACE_MS = 40;
export const TERMINAL_THEME_LIVE_QUERY_TIMEOUT_MS = 250;
export const TERMINAL_THEME_LIVE_REPROBE_DEBOUNCE_MS = 150;
export const TERMINAL_THEME_INPUT_BUFFER_MAX_LENGTH = 512;
