export interface RgbColor {
	r: number;
	g: number;
	b: number;
}

export type TerminalColorScheme = "dark" | "light";

function parseOscHexChannel(channel: string): number | undefined {
	if (!/^[0-9a-f]{1,4}$/i.test(channel)) {
		return undefined;
	}
	if (channel.length === 2) {
		return parseInt(channel, 16);
	}
	const max = 16 ** channel.length - 1;
	return Math.round((parseInt(channel, 16) / max) * 255);
}

function parseOscRgbColorPayload(payload: string): RgbColor | undefined {
	const value = payload.trim();
	if (value.startsWith("#")) {
		const hex = value.slice(1);
		if (!/^[0-9a-f]+$/i.test(hex)) {
			return undefined;
		}
		const channelLength = hex.length / 3;
		if (!Number.isInteger(channelLength) || channelLength < 1 || channelLength > 4) {
			return undefined;
		}
		const r = parseOscHexChannel(hex.slice(0, channelLength));
		const g = parseOscHexChannel(hex.slice(channelLength, channelLength * 2));
		const b = parseOscHexChannel(hex.slice(channelLength * 2, channelLength * 3));
		return r !== undefined && g !== undefined && b !== undefined ? { r, g, b } : undefined;
	}

	const isRgba = /^rgba:/i.test(value);
	if (!/^rgba?:/i.test(value)) {
		return undefined;
	}
	const parts = value.replace(/^rgba?:/i, "").split("/");
	if (parts.length !== 3 && !(isRgba && parts.length === 4)) {
		return undefined;
	}
	const [red, green, blue, alpha] = parts;
	if (red === undefined || green === undefined || blue === undefined) {
		return undefined;
	}
	if (alpha !== undefined && parseOscHexChannel(alpha) === undefined) {
		return undefined;
	}
	const r = parseOscHexChannel(red);
	const g = parseOscHexChannel(green);
	const b = parseOscHexChannel(blue);
	return r !== undefined && g !== undefined && b !== undefined ? { r, g, b } : undefined;
}

const OSC10_FOREGROUND_COLOR_RESPONSE_PATTERN = /^\x1b\]10;([^\x07\x1b]*)(?:\x07|\x1b\\)$/i;
const OSC11_BACKGROUND_COLOR_RESPONSE_PATTERN = /^\x1b\]11;([^\x07\x1b]*)(?:\x07|\x1b\\)$/i;
const LEADING_OSC_COLOR_RESPONSE_PATTERN =
	/^\x1b\]1[01];[^\x07\x1b]*(?:\x07|\x1b\\)|^\]1[01];(?:rgba?:[0-9a-f]{1,4}\/[0-9a-f]{1,4}\/[0-9a-f]{1,4}(?:\/[0-9a-f]{1,4})?|#(?:[0-9a-f]{12}|[0-9a-f]{9}|[0-9a-f]{6}|[0-9a-f]{3}))(?:\x07|\x1b\\)/i;
const PARTIAL_OSC_COLOR_WITH_ESC_PATTERN =
	/^\x1b\](?:1(?:[01](?:;(?:r(?:g(?:b(?:a?)?)?)?|rgb:(?:[0-9a-f]{1,4}\/){0,2}[0-9a-f]{0,4}\x1b?|rgba:(?:[0-9a-f]{1,4}\/){0,3}[0-9a-f]{0,4}\x1b?|#[0-9a-f]{0,12}\x1b?)?)?)?)?$/i;
const PARTIAL_OSC_COLOR_NO_ESC_PATTERN =
	/^\]1[01];(?:rgb:(?:[0-9a-f]{1,4}\/){0,2}[0-9a-f]{0,4}\x1b?|rgba:(?:[0-9a-f]{1,4}\/){0,3}[0-9a-f]{0,4}\x1b?|#[0-9a-f]{0,12}\x1b?)$/i;
const COLOR_SCHEME_REPORT_PATTERN = /^(?:\x1b\[\?997;(1|2)n)+$/;

export function isOsc10ForegroundColorResponse(data: string): boolean {
	return OSC10_FOREGROUND_COLOR_RESPONSE_PATTERN.test(data);
}

export function isPartialOscColorResponse(data: string): boolean {
	if (data.length < 2) {
		return false;
	}
	return PARTIAL_OSC_COLOR_WITH_ESC_PATTERN.test(data) || PARTIAL_OSC_COLOR_NO_ESC_PATTERN.test(data);
}

export function matchLeadingOscColorResponse(data: string): string | undefined {
	const match = LEADING_OSC_COLOR_RESPONSE_PATTERN.exec(data);
	return match?.[0];
}

export function parseOsc10ForegroundColor(data: string): RgbColor | undefined {
	const match = data.match(OSC10_FOREGROUND_COLOR_RESPONSE_PATTERN);
	if (!match) {
		return undefined;
	}
	return parseOscRgbColorPayload(match[1]!);
}

export function isOsc11BackgroundColorResponse(data: string): boolean {
	return OSC11_BACKGROUND_COLOR_RESPONSE_PATTERN.test(data);
}

export function parseOsc11BackgroundColor(data: string): RgbColor | undefined {
	const match = data.match(OSC11_BACKGROUND_COLOR_RESPONSE_PATTERN);
	if (!match) {
		return undefined;
	}
	return parseOscRgbColorPayload(match[1]!);
}

export function parseTerminalColorSchemeReport(data: string): TerminalColorScheme | undefined {
	const match = data.match(COLOR_SCHEME_REPORT_PATTERN);
	if (!match) {
		return undefined;
	}
	return match[1] === "2" ? "light" : "dark";
}
