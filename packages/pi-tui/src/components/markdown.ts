import { Marked, type Token, Tokenizer, type TokenizerExtension, type Tokens } from "marked";
import { renderLatex } from "../latex.ts";
import { getCapabilities, hyperlink, isImageLine } from "../terminal-image.ts";
import type { Component } from "../tui.ts";
import { applyBackgroundToLine, visibleWidth, wrapTextWithAnsi } from "../utils.ts";

const STRICT_STRIKETHROUGH_REGEX = /^(~~)(?=[^\s~])((?:\\.|[^\\])*?(?:\\.|[^\s~\\]))\1(?=[^~]|$)/;

class StrictStrikethroughTokenizer extends Tokenizer {
	override del(src: string): Tokens.Del | undefined {
		const match = STRICT_STRIKETHROUGH_REGEX.exec(src);
		if (!match) {
			return undefined;
		}

		const text = match[2]!;
		return {
			type: "del",
			raw: match[0],
			text,
			tokens: this.lexer.inlineTokens(text),
		};
	}
}

// Local divergence (not upstream; keep StrictStrikethroughTokenizer untouched
// for re-vendoring): marked's GFM autolink accepts any non-space characters
// after the domain and its backpedal only strips ASCII trailing punctuation,
// so CJK/full-width punctuation right after a bare URL is absorbed into the
// link text and href (`.../pull/232（本地` becomes one anchor). Cut the match
// at the first CJK punctuation character BEFORE the ASCII backpedal so trailing
// ASCII punctuation left by the cut is still normalized away. Full-width
// parentheses are handled like GFM handles ASCII ones: balanced pairs stay
// part of the URL (`.../wiki/中华人民共和国（1949年）`, punctuation inside
// them included), and only an unbalanced `（` / `）` terminates the match.
// Guarded by the "CJK punctuation after bare URLs" tests in
// test/markdown.test.ts.
const FULLWIDTH_LEFT_PAREN = 0xff08; // （
const FULLWIDTH_RIGHT_PAREN = 0xff09; // ）
const CJK_URL_TERMINATOR_REGEX =
	/[\u3000-\u303f\uff01-\uff07\uff0a-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\u2013\u2014\u2018\u2019\u201c\u201d\u2026]/;

/**
 * Index at which to cut an autolink match, or -1 to keep it whole. Non-paren
 * CJK punctuation terminates the URL outside of full-width parens; full-width
 * parens only terminate it when unbalanced. Punctuation inside a balanced
 * parenthetical (e.g. the ，in （北京，1949年）) stays part of the URL —
 * prose parentheticals contain spaces and never survive marked's match this
 * far, so a balanced group is almost always deliberate URL content.
 */
function findCjkUrlBoundary(match: string): number {
	let parenDepth = 0;
	let unmatchedOpen = -1;
	for (let i = 0; i < match.length; i++) {
		const code = match.charCodeAt(i);
		if (code === FULLWIDTH_LEFT_PAREN) {
			parenDepth++;
			if (unmatchedOpen === -1) {
				unmatchedOpen = i;
			}
		} else if (code === FULLWIDTH_RIGHT_PAREN) {
			if (parenDepth === 0) {
				return i;
			}
			parenDepth--;
			if (parenDepth === 0) {
				unmatchedOpen = -1;
			}
		} else if (parenDepth === 0 && CJK_URL_TERMINATOR_REGEX.test(match[i]!)) {
			return i;
		}
	}
	return parenDepth > 0 ? unmatchedOpen : -1;
}

class CjkBoundaryUrlTokenizer extends StrictStrikethroughTokenizer {
	override url(src: string): Tokens.Link | undefined {
		const cap = this.rules.inline.url.exec(src);
		if (!cap) {
			return undefined;
		}
		// Autolinked emails (cap[2] === "@") skip the backpedal upstream; keep
		// that behavior exactly.
		if (cap[2] === "@") {
			const text = cap[0];
			return {
				type: "link",
				raw: text,
				text,
				href: `mailto:${text}`,
				tokens: [{ type: "text", raw: text, text }],
			};
		}
		const boundary = findCjkUrlBoundary(cap[0]);
		if (boundary !== -1) {
			cap[0] = cap[0].slice(0, boundary);
		}
		if (!cap[0]) {
			return undefined;
		}
		let previous: string;
		do {
			previous = cap[0];
			cap[0] = this.rules.inline._backpedal.exec(cap[0])?.[0] ?? "";
		} while (previous !== cap[0]);
		const text = cap[0];
		const href = cap[1] === "www." ? `http://${text}` : text;
		return {
			type: "link",
			raw: text,
			text,
			href,
			tokens: [{ type: "text", raw: text, text }],
		};
	}
}

interface LatexToken extends Tokens.Generic {
	type: "latex" | "latexBlock";
	text: string;
	pending?: boolean;
}

function isEscaped(source: string, index: number): boolean {
	let backslashes = 0;
	for (let position = index - 1; position >= 0 && source[position] === "\\"; position--) {
		backslashes++;
	}
	return backslashes % 2 === 1;
}

function findClosingDelimiter(source: string, closing: string, start: number): number {
	let index = source.indexOf(closing, start);
	while (index >= 0 && isEscaped(source, index)) {
		index = source.indexOf(closing, index + closing.length);
	}
	return index;
}

function looksLikePendingDollarMath(source: string): boolean {
	return /\\[A-Za-z]+|[_^=+*/<>()[\]|±≤≥≠≈∈→⇒∞∫∑√-]/.test(source);
}

function tokenizeInlineLatex(source: string): LatexToken | undefined {
	let opening = "";
	let closing = "";
	if (source.startsWith("$$")) {
		opening = "$$";
		closing = "$$";
	} else if (source.startsWith("\\(")) {
		opening = "\\(";
		closing = "\\)";
	} else if (source.startsWith("\\[")) {
		opening = "\\[";
		closing = "\\]";
	} else if (source.startsWith("$") && !/^\$\s/.test(source)) {
		opening = "$";
		closing = "$";
	} else {
		return undefined;
	}

	const closingIndex = findClosingDelimiter(source, closing, opening.length);
	if (
		closingIndex >= 0 &&
		opening === "$" &&
		(/\s$/.test(source.slice(opening.length, closingIndex)) ||
			/^\d/.test(source.slice(closingIndex + 1)) ||
			(/^[A-Z_][A-Z0-9_]*(?:[^A-Za-z0-9_\s])?$/.test(source.slice(opening.length, closingIndex)) &&
				/^[A-Za-z_][A-Za-z0-9_]*/.test(source.slice(closingIndex + 1))) ||
			source.slice(opening.length, closingIndex).includes("`"))
	) {
		return undefined;
	}

	if (closingIndex < 0) {
		const pendingSource = source.slice(opening.length);
		if (opening.startsWith("\\") || looksLikePendingDollarMath(pendingSource)) {
			return { type: "latex", raw: source, text: pendingSource, pending: true };
		}
		return undefined;
	}

	const text = source.slice(opening.length, closingIndex);
	if (!text || text.includes("\n")) {
		return undefined;
	}

	const raw = source.slice(0, closingIndex + closing.length);
	return { type: "latex", raw, text };
}

function tokenizeBlockLatex(source: string): LatexToken | undefined {
	const dollarMatch = /^ {0,3}\$\$[ \t]*(?:\n)?([\s\S]*?)\$\$[ \t]*(?:\n|$)/.exec(source);
	if (dollarMatch?.[1]) {
		return { type: "latexBlock", raw: dollarMatch[0], text: dollarMatch[1].trim() };
	}

	const bracketMatch = /^ {0,3}\\\[[ \t]*(?:\n)?([\s\S]*?)\\\][ \t]*(?:\n|$)/.exec(source);
	if (bracketMatch?.[1]) {
		return { type: "latexBlock", raw: bracketMatch[0], text: bracketMatch[1].trim() };
	}

	const pendingBracket = /^ {0,3}\\\[[ \t]*(?:\n)?([\s\S]*)$/.exec(source);
	if (pendingBracket) {
		return { type: "latexBlock", raw: pendingBracket[0], text: pendingBracket[1]!, pending: true };
	}
	const pendingDollar = /^ {0,3}\$\$[ \t]*(?:\n)?([\s\S]*)$/.exec(source);
	if (pendingDollar?.[1] && looksLikePendingDollarMath(pendingDollar[1])) {
		return { type: "latexBlock", raw: pendingDollar[0], text: pendingDollar[1], pending: true };
	}
	return undefined;
}

const LATEX_MARKDOWN_EXTENSIONS: readonly TokenizerExtension[] = [
	{
		name: "latexBlock",
		level: "block",
		start(source) {
			const match = /(?:^|\n) {0,3}(?:\$\$|\\\[)/.exec(source);
			return match ? match.index + (match[0].startsWith("\n") ? 1 : 0) : undefined;
		},
		tokenizer: tokenizeBlockLatex,
	},
	{
		name: "latex",
		level: "inline",
		start(source) {
			const indices = [source.indexOf("$"), source.indexOf("\\("), source.indexOf("\\[")].filter(
				(index) => index >= 0,
			);
			return indices.length > 0 ? Math.min(...indices) : undefined;
		},
		tokenizer: tokenizeInlineLatex,
	},
];

const MAX_MARKDOWN_PARSE_BYTES = 64 * 1024;
const MAX_BLOCKQUOTE_DEPTH = 8;
const MIN_BLOCKQUOTE_CONTENT_WIDTH = 8;
const MAX_LIST_DEPTH = 16;
const NARROW_TABLE_CARD_THRESHOLD_WIDTH = 72;
const MIN_READABLE_TABLE_COLUMN_WIDTH = 10;
const MIN_NARROW_TABLE_WORD_COLUMN_WIDTH = 18;
const PRINTABLE_ASCII_REGEX = /^[\x20-\x7e]*$/;

function wrapPlainAsciiLine(line: string, contentWidth: number): string[] {
	if (line.length <= contentWidth) {
		return [line];
	}
	const out: string[] = [];
	let start = 0;
	while (start < line.length) {
		const remaining = line.length - start;
		if (remaining <= contentWidth) {
			out.push(line.slice(start));
			break;
		}
		let end = start + contentWidth;
		let spaceIdx = -1;
		for (let pos = end; pos > start; pos--) {
			if (line.charCodeAt(pos) === 0x20) {
				spaceIdx = pos;
				break;
			}
		}
		if (spaceIdx > start) {
			end = spaceIdx;
			out.push(line.slice(start, end));
			start = end + 1;
		} else {
			out.push(line.slice(start, end));
			start = end;
		}
	}
	return out;
}

const DEEP_BLOCKQUOTE_LINE_REGEX = /^(?: {0,3}>[ \t]?){9,}/m;

function appendLines(target: string[], source: readonly string[]): void {
	for (let i = 0; i < source.length; i++) {
		target.push(source[i]!);
	}
}

function exceedsByteLimit(text: string, maxBytes: number): boolean {
	if (text.length > maxBytes) {
		return true;
	}
	if (text.length * 3 <= maxBytes) {
		return false;
	}
	return Buffer.byteLength(text, "utf8") > maxBytes;
}

function clampDeepBlockquotes(text: string): string {
	if (!DEEP_BLOCKQUOTE_LINE_REGEX.test(text)) {
		return text;
	}
	const lines = text.split("\n");
	let fenceChar: string | undefined;
	let fenceLen = 0;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
		if (fenceMatch) {
			const marker = fenceMatch[1]!;
			if (fenceChar === undefined) {
				fenceChar = marker[0];
				fenceLen = marker.length;
			} else if (marker[0] === fenceChar && marker.length >= fenceLen && line.trim() === marker) {
				fenceChar = undefined;
				fenceLen = 0;
			}
			continue;
		}
		if (fenceChar !== undefined) {
			continue;
		}
		let pos = 0;
		let depth = 0;
		let keptEnd = 0;
		while (pos < line.length) {
			let spaces = 0;
			while (spaces < 3 && pos + spaces < line.length && line[pos + spaces] === " ") {
				spaces++;
			}
			if (pos + spaces >= line.length || line[pos + spaces] !== ">") {
				break;
			}
			pos += spaces + 1;
			if (pos < line.length && (line[pos] === " " || line[pos] === "\t")) {
				pos++;
			}
			depth++;
			if (depth === MAX_BLOCKQUOTE_DEPTH) {
				keptEnd = pos;
			}
		}
		if (depth > MAX_BLOCKQUOTE_DEPTH) {
			lines[i] = line.slice(0, keptEnd) + line.slice(pos);
		}
	}
	return lines.join("\n");
}

function extractFlatTokenText(tokens: readonly Token[]): string {
	const parts: string[] = [];
	const stack: Token[] = [];
	for (let i = tokens.length - 1; i >= 0; i--) {
		stack.push(tokens[i]!);
	}
	while (stack.length > 0) {
		const token = stack.pop()!;
		if (token.type === "list") {
			const items = (token as Tokens.List).items;
			for (let i = items.length - 1; i >= 0; i--) {
				const itemTokens = items[i]?.tokens ?? [];
				for (let j = itemTokens.length - 1; j >= 0; j--) {
					stack.push(itemTokens[j]!);
				}
			}
			continue;
		}
		if ("tokens" in token && Array.isArray(token.tokens) && token.tokens.length > 0) {
			for (let i = token.tokens.length - 1; i >= 0; i--) {
				stack.push(token.tokens[i]!);
			}
			continue;
		}
		if ("text" in token && typeof token.text === "string") {
			parts.push(token.text);
		} else if (typeof token.raw === "string") {
			parts.push(token.raw);
		}
	}
	return parts.join("");
}

function trimPartialClosingFences(tokens: readonly Token[]): void {
	let currentTokens: readonly Token[] = tokens;
	while (currentTokens.length > 0) {
		const token = currentTokens[currentTokens.length - 1];
		if (token?.type === "list") {
			currentTokens = token.items[token.items.length - 1]?.tokens ?? [];
			continue;
		}
		if (token?.type === "blockquote") {
			currentTokens = token.tokens ?? [];
			continue;
		}
		if (token?.type !== "code") {
			return;
		}

		// Trim streamed partial closing fences so code blocks do not shrink/flicker
		// when the final fence character arrives. See https://github.com/earendil-works/pi/issues/5825.
		const marker = /^(`{3,}|~{3,})/.exec(token.raw)?.[1];
		const lastLine = token.raw.split("\n").pop();
		if (!marker || !lastLine || lastLine.length >= marker.length || lastLine !== marker[0]?.repeat(lastLine.length)) {
			return;
		}

		token.text = token.text.slice(0, -lastLine.length).replace(/\n$/, "");
		return;
	}
}

const markdownParser = new Marked();
markdownParser.setOptions({
	tokenizer: new CjkBoundaryUrlTokenizer(),
});
markdownParser.use({ extensions: [...LATEX_MARKDOWN_EXTENSIONS] });

/**
 * Default text styling for markdown content.
 * Applied to all text unless overridden by markdown formatting.
 */
export interface DefaultTextStyle {
	/** Foreground color function */
	color?: (text: string) => string;
	/** Background color function */
	bgColor?: (text: string) => string;
	/** Bold text */
	bold?: boolean;
	/** Italic text */
	italic?: boolean;
	/** Strikethrough text */
	strikethrough?: boolean;
	/** Underline text */
	underline?: boolean;
}

/**
 * Theme functions for markdown elements.
 * Each function takes text and returns styled text with ANSI codes.
 */
export interface MarkdownTheme {
	heading: (text: string) => string;
	link: (text: string) => string;
	linkUrl: (text: string) => string;
	code: (text: string) => string;
	codeBlock: (text: string) => string;
	codeBlockBorder: (text: string) => string;
	quote: (text: string) => string;
	quoteBorder: (text: string) => string;
	hr: (text: string) => string;
	listBullet: (text: string) => string;
	bold: (text: string) => string;
	italic: (text: string) => string;
	strikethrough: (text: string) => string;
	underline: (text: string) => string;
	highlightCode?: (code: string, lang?: string) => string[];
	/** Prefix applied to each rendered code block line (default: "  ") */
	codeBlockIndent?: string;
}

export interface MarkdownOptions {
	/** Preserve source list markers instead of normalizing them. */
	preserveOrderedListMarkers?: boolean;
	/** Preserve source backslash escapes instead of normalizing escaped punctuation. */
	preserveBackslashEscapes?: boolean;
	/** Transform source Markdown before parsing, with the exact width available for content. */
	transform?: (markdown: string, availableWidth: number) => string;
	/** Render supported LaTeX math expressions as Unicode text (default: true). */
	renderLatex?: boolean;
}

interface InlineStyleContext {
	applyText: (text: string) => string;
	stylePrefix: string;
}

interface RenderedMarkdownBlock {
	text: string;
	type: string;
	nextTokenType?: string;
	start: number;
	lineStart: number;
	lines: string[];
}

interface RenderedMarkdownBlocks {
	blocks: RenderedMarkdownBlock[];
	contentLines: string[];
	sourceMatches: boolean;
}

const REFERENCE_DEFINITION_REGEX = /^ {0,3}\[[^\n]*\]:/m;

export class Markdown implements Component {
	private text: string;
	private paddingX: number; // Left/right padding
	private paddingY: number; // Top/bottom padding
	private defaultTextStyle?: DefaultTextStyle;
	private theme: MarkdownTheme;
	private options: MarkdownOptions;
	private defaultStylePrefix?: string;

	// Cache for rendered output
	private cachedText?: string;
	private cachedWidth?: number;
	private cachedLines?: string[];

	// Top-level token blocks cache rendered ANSI lines. Theme, default style, padding,
	// and options are constructor-scoped; width and block text are stored explicitly.
	private cachedNormalizedText?: string;
	private cachedBlockWidth?: number;
	private cachedBlocks?: RenderedMarkdownBlock[];
	private cachedContentLines?: string[];
	private cachedHasReferenceDefinitions = false;

	constructor(
		text: string,
		paddingX: number,
		paddingY: number,
		theme: MarkdownTheme,
		defaultTextStyle?: DefaultTextStyle,
		options?: MarkdownOptions,
	) {
		this.text = text;
		this.paddingX = paddingX;
		this.paddingY = paddingY;
		this.theme = theme;
		this.defaultTextStyle = defaultTextStyle;
		this.options = options ? { ...options } : {};
	}

	setText(text: string): void {
		if (text === this.text) {
			return;
		}

		const isAppend = text.startsWith(this.text);
		this.text = text;
		this.cachedText = undefined;
		this.cachedWidth = undefined;
		this.cachedLines = undefined;

		if (!isAppend) {
			this.clearBlockCache();
		}
	}

	invalidate(): void {
		this.cachedText = undefined;
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
		this.clearBlockCache();
	}

	private clearBlockCache(): void {
		this.cachedNormalizedText = undefined;
		this.cachedBlockWidth = undefined;
		this.cachedBlocks = undefined;
		this.cachedContentLines = undefined;
		this.cachedHasReferenceDefinitions = false;
	}

	render(width: number): string[] {
		// Check cache
		if (this.cachedLines && this.cachedText === this.text && this.cachedWidth === width) {
			return this.cachedLines;
		}

		// Calculate available width for content (subtract horizontal padding)
		const contentWidth = Math.max(1, width - this.paddingX * 2);
		let text = this.text;
		try {
			text = this.options.transform?.(this.text, contentWidth) ?? this.text;
		} catch {
			text = this.text;
		}

		// Don't render anything if there's no actual text
		if (!text || text.trim() === "") {
			const result: string[] = [];
			this.cachedText = this.text;
			this.cachedWidth = width;
			this.cachedLines = result;
			this.clearBlockCache();
			return result;
		}

		// Replace tabs with 3 spaces for consistent rendering
		const rawNormalizedText = text.replace(/\t/g, "   ");
		if (exceedsByteLimit(rawNormalizedText, MAX_MARKDOWN_PARSE_BYTES)) {
			const result = this.renderPlainTextFallback(rawNormalizedText, contentWidth, width);
			this.cachedText = this.text;
			this.cachedWidth = width;
			this.cachedLines = result;
			this.clearBlockCache();
			return result.length > 0 ? result : [""];
		}

		try {
			const normalizedText = clampDeepBlockquotes(rawNormalizedText);
			const renderedBlocks =
				this.renderIncrementalBlocks(normalizedText, contentWidth, width) ??
				this.renderAllBlocks(normalizedText, contentWidth, width);

			// Add top/bottom padding (empty lines)
			const bgFn = this.defaultTextStyle?.bgColor;
			const emptyLine = " ".repeat(Math.max(0, width));
			const emptyLines: string[] = [];
			for (let i = 0; i < this.paddingY; i++) {
				const line = bgFn ? applyBackgroundToLine(emptyLine, width, bgFn) : emptyLine;
				emptyLines.push(line);
			}

			// Combine top padding, content, and bottom padding
			const result = emptyLines.concat(renderedBlocks.contentLines, emptyLines);

			// Update cache
			this.cachedText = this.text;
			this.cachedWidth = width;
			this.cachedLines = result;
			this.cachedNormalizedText = normalizedText;
			this.cachedBlockWidth = width;
			this.cachedBlocks = renderedBlocks.sourceMatches ? renderedBlocks.blocks : undefined;
			this.cachedContentLines = renderedBlocks.sourceMatches ? renderedBlocks.contentLines : undefined;
			this.cachedHasReferenceDefinitions = REFERENCE_DEFINITION_REGEX.test(normalizedText);

			return result.length > 0 ? result : [""];
		} catch {
			const result = this.renderPlainTextFallback(rawNormalizedText, contentWidth, width);
			this.cachedText = this.text;
			this.cachedWidth = width;
			this.cachedLines = result;
			this.clearBlockCache();
			return result.length > 0 ? result : [""];
		}
	}

	private renderPlainTextFallback(normalizedText: string, contentWidth: number, width: number): string[] {
		const leftMargin = " ".repeat(Math.max(0, this.paddingX));
		const rightMargin = " ".repeat(Math.max(0, this.paddingX));
		const bgFn = this.defaultTextStyle?.bgColor;
		const emptyLine = " ".repeat(Math.max(0, width));
		const emptyLines: string[] = [];
		for (let i = 0; i < this.paddingY; i++) {
			const line = bgFn ? applyBackgroundToLine(emptyLine, width, bgFn) : emptyLine;
			emptyLines.push(line);
		}

		const contentLines: string[] = [];
		const rawLines = normalizedText.split("\n");
		const hasDefaultStyle = this.defaultTextStyle !== undefined;
		for (let i = 0; i < rawLines.length; i++) {
			const rawLine = rawLines[i]!;
			const isPureAscii = PRINTABLE_ASCII_REGEX.test(rawLine);
			const wrapped = isPureAscii
				? wrapPlainAsciiLine(rawLine, contentWidth)
				: wrapTextWithAnsi(this.applyDefaultStyle(rawLine), contentWidth);
			for (let j = 0; j < wrapped.length; j++) {
				const segment = isPureAscii && hasDefaultStyle ? this.applyDefaultStyle(wrapped[j]!) : wrapped[j]!;
				const lineWithMargins = leftMargin + segment + rightMargin;
				if (bgFn) {
					contentLines.push(applyBackgroundToLine(lineWithMargins, width, bgFn));
				} else if (isPureAscii && !hasDefaultStyle) {
					const paddingNeeded = Math.max(0, width - lineWithMargins.length);
					contentLines.push(lineWithMargins + " ".repeat(paddingNeeded));
				} else {
					const visibleLen = visibleWidth(lineWithMargins);
					const paddingNeeded = Math.max(0, width - visibleLen);
					contentLines.push(lineWithMargins + " ".repeat(paddingNeeded));
				}
			}
		}

		return emptyLines.concat(contentLines, emptyLines);
	}

	private renderIncrementalBlocks(
		normalizedText: string,
		contentWidth: number,
		width: number,
	): RenderedMarkdownBlocks | undefined {
		const previousText = this.cachedNormalizedText;
		const previousBlocks = this.cachedBlocks;
		const previousContentLines = this.cachedContentLines;
		if (
			previousText === undefined ||
			previousBlocks === undefined ||
			previousContentLines === undefined ||
			this.cachedBlockWidth !== width ||
			this.cachedHasReferenceDefinitions ||
			!normalizedText.startsWith(previousText)
		) {
			return undefined;
		}

		// A newly completed reference definition can change inline tokens anywhere in
		// the document, so fall back to a full parse when the changed final line can
		// now be interpreted as one.
		const changedLineStart = previousText.lastIndexOf("\n") + 1;
		if (REFERENCE_DEFINITION_REGEX.test(normalizedText.slice(changedLineStart))) {
			return undefined;
		}

		let lastContentBlock = previousBlocks.length - 1;
		while (lastContentBlock >= 0 && previousBlocks[lastContentBlock]!.type === "space") {
			lastContentBlock--;
		}

		// Re-lex from the blank-line token before the changing final block. Keeping
		// that separator in the tail prevents lists, tables, blockquotes, fenced or
		// indented code, and setext headings from crossing the cache boundary.
		let tailStartBlock = lastContentBlock - 1;
		while (tailStartBlock >= 0 && previousBlocks[tailStartBlock]!.type !== "space") {
			tailStartBlock--;
		}
		if (tailStartBlock < 0) {
			return undefined;
		}

		const tailStartBlockCache = previousBlocks[tailStartBlock]!;
		const tailStart = tailStartBlockCache.start;
		const tailLineStart = tailStartBlockCache.lineStart;
		const tailText = normalizedText.slice(tailStart);
		const tailTokens = markdownParser.lexer(tailText);
		trimPartialClosingFences(tailTokens);
		if (tailTokens[0]?.type !== "space") {
			return undefined;
		}

		const renderedTail = this.renderParsedBlocks(
			tailTokens,
			tailText,
			contentWidth,
			width,
			tailStart,
			tailLineStart,
		);
		if (!renderedTail.sourceMatches) {
			return undefined;
		}

		const blocks = previousBlocks.slice(0, tailStartBlock).concat(renderedTail.blocks);
		const contentLines = previousContentLines.slice(0, tailLineStart).concat(renderedTail.contentLines);
		return { blocks, contentLines, sourceMatches: true };
	}

	private renderAllBlocks(normalizedText: string, contentWidth: number, width: number): RenderedMarkdownBlocks {
		const tokens = markdownParser.lexer(normalizedText);
		trimPartialClosingFences(tokens);
		return this.renderParsedBlocks(tokens, normalizedText, contentWidth, width, 0, 0);
	}

	private renderParsedBlocks(
		tokens: readonly Token[],
		sourceText: string,
		contentWidth: number,
		width: number,
		startOffset: number,
		startLine: number,
	): RenderedMarkdownBlocks {
		const blocks: RenderedMarkdownBlock[] = [];
		const contentLines: string[] = [];
		let sourceOffset = 0;
		let sourceMatches = true;

		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i]!;
			const nextTokenType = tokens[i + 1]?.type;
			const blockText = sourceText.slice(sourceOffset, sourceOffset + token.raw.length);
			if (blockText !== token.raw) {
				sourceMatches = false;
			}

			const lines = this.renderAndPadToken(token, contentWidth, width, nextTokenType);
			blocks.push({
				text: blockText,
				type: token.type,
				nextTokenType,
				start: startOffset + sourceOffset,
				lineStart: startLine + contentLines.length,
				lines,
			});
			appendLines(contentLines, lines);
			sourceOffset += token.raw.length;
		}

		if (sourceOffset !== sourceText.length) {
			sourceMatches = false;
		}
		return { blocks, contentLines, sourceMatches };
	}

	private renderAndPadToken(token: Token, contentWidth: number, width: number, nextTokenType?: string): string[] {
		const renderedLines = this.renderToken(token, contentWidth, nextTokenType);
		const wrappedLines: string[] = [];
		for (const line of renderedLines) {
			if (isImageLine(line)) {
				wrappedLines.push(line);
			} else {
				appendLines(wrappedLines, wrapTextWithAnsi(line, contentWidth));
			}
		}

		const leftMargin = " ".repeat(this.paddingX);
		const rightMargin = " ".repeat(this.paddingX);
		const bgFn = this.defaultTextStyle?.bgColor;
		const contentLines: string[] = [];
		for (const line of wrappedLines) {
			if (isImageLine(line)) {
				contentLines.push(line);
				continue;
			}

			const lineWithMargins = leftMargin + line + rightMargin;
			if (bgFn) {
				contentLines.push(applyBackgroundToLine(lineWithMargins, width, bgFn));
			} else {
				const visibleLen = visibleWidth(lineWithMargins);
				const paddingNeeded = Math.max(0, width - visibleLen);
				contentLines.push(lineWithMargins + " ".repeat(paddingNeeded));
			}
		}
		return contentLines;
	}

	/**
	 * Apply default text style to a string.
	 * This is the base styling applied to all text content.
	 * NOTE: Background color is NOT applied here - it's applied at the padding stage
	 * to ensure it extends to the full line width.
	 */
	private applyDefaultStyle(text: string): string {
		if (!this.defaultTextStyle) {
			return text;
		}

		let styled = text;

		// Apply foreground color (NOT background - that's applied at padding stage)
		if (this.defaultTextStyle.color) {
			styled = this.defaultTextStyle.color(styled);
		}

		// Apply text decorations using this.theme
		if (this.defaultTextStyle.bold) {
			styled = this.theme.bold(styled);
		}
		if (this.defaultTextStyle.italic) {
			styled = this.theme.italic(styled);
		}
		if (this.defaultTextStyle.strikethrough) {
			styled = this.theme.strikethrough(styled);
		}
		if (this.defaultTextStyle.underline) {
			styled = this.theme.underline(styled);
		}

		return styled;
	}

	private getDefaultStylePrefix(): string {
		if (!this.defaultTextStyle) {
			return "";
		}

		if (this.defaultStylePrefix !== undefined) {
			return this.defaultStylePrefix;
		}

		const sentinel = "\u0000";
		let styled = sentinel;

		if (this.defaultTextStyle.color) {
			styled = this.defaultTextStyle.color(styled);
		}

		if (this.defaultTextStyle.bold) {
			styled = this.theme.bold(styled);
		}
		if (this.defaultTextStyle.italic) {
			styled = this.theme.italic(styled);
		}
		if (this.defaultTextStyle.strikethrough) {
			styled = this.theme.strikethrough(styled);
		}
		if (this.defaultTextStyle.underline) {
			styled = this.theme.underline(styled);
		}

		const sentinelIndex = styled.indexOf(sentinel);
		this.defaultStylePrefix = sentinelIndex >= 0 ? styled.slice(0, sentinelIndex) : "";
		return this.defaultStylePrefix;
	}

	private getStylePrefix(styleFn: (text: string) => string): string {
		const sentinel = "\u0000";
		const styled = styleFn(sentinel);
		const sentinelIndex = styled.indexOf(sentinel);
		return sentinelIndex >= 0 ? styled.slice(0, sentinelIndex) : "";
	}

	private getDefaultInlineStyleContext(): InlineStyleContext {
		return {
			applyText: (text: string) => this.applyDefaultStyle(text),
			stylePrefix: this.getDefaultStylePrefix(),
		};
	}

	private renderToken(
		token: Token,
		width: number,
		nextTokenType?: string,
		styleContext?: InlineStyleContext,
		blockquoteDepth = 0,
	): string[] {
		const lines: string[] = [];

		switch (token.type) {
			case "heading": {
				const headingLevel = token.depth;
				const headingPrefix = `${"#".repeat(headingLevel)} `;

				// Build a heading-specific style context so inline tokens (codespan, bold, etc.)
				// restore heading styling after their own ANSI resets instead of falling back to
				// the default text style.
				let headingStyleFn: (text: string) => string;
				if (headingLevel === 1) {
					headingStyleFn = (text: string) => this.theme.heading(this.theme.bold(this.theme.underline(text)));
				} else {
					headingStyleFn = (text: string) => this.theme.heading(this.theme.bold(text));
				}

				const headingStyleContext: InlineStyleContext = {
					applyText: headingStyleFn,
					stylePrefix: this.getStylePrefix(headingStyleFn),
				};

				const headingText = this.renderInlineTokens(token.tokens || [], headingStyleContext);
				const styledHeading = headingLevel >= 3 ? headingStyleFn(headingPrefix) + headingText : headingText;
				lines.push(styledHeading);
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after headings (unless space token follows)
				}
				break;
			}

			case "paragraph": {
				const paragraphText = this.renderInlineTokens(token.tokens || [], styleContext);
				lines.push(paragraphText);
				// Don't add spacing if next token is space or list
				if (nextTokenType && nextTokenType !== "list" && nextTokenType !== "space") {
					lines.push("");
				}
				break;
			}

			case "text":
				lines.push(this.renderInlineTokens([token], styleContext));
				break;

			case "latexBlock": {
				const latexToken = token as LatexToken;
				const rendered =
					!latexToken.pending && this.options.renderLatex !== false
						? (renderLatex(latexToken.text, { display: true }) ?? latexToken.raw.trim())
						: latexToken.raw.trim();
				for (const line of rendered.split("\n")) {
					lines.push(this.applyDefaultStyle(line));
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push("");
				}
				break;
			}

			case "code": {
				const indent = this.theme.codeBlockIndent ?? "  ";
				lines.push(this.theme.codeBlockBorder(`\`\`\`${token.lang || ""}`));
				if (this.theme.highlightCode) {
					const highlightedLines = this.theme.highlightCode(token.text, token.lang);
					for (const hlLine of highlightedLines) {
						lines.push(`${indent}${hlLine}`);
					}
				} else {
					// Split code by newlines and style each line
					const codeLines = token.text.split("\n");
					for (const codeLine of codeLines) {
						lines.push(`${indent}${this.theme.codeBlock(codeLine)}`);
					}
				}
				lines.push(this.theme.codeBlockBorder("```"));
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after code blocks (unless space token follows)
				}
				break;
			}

			case "list": {
				const listLines = this.renderList(token as Tokens.List, 0, width, styleContext, blockquoteDepth);
				appendLines(lines, listLines);
				// Don't add spacing after lists if a space token follows
				// (the space token will handle it)
				break;
			}

			case "table": {
				const tableLines = this.renderTable(token as Tokens.Table, width, nextTokenType, styleContext);
				appendLines(lines, tableLines);
				break;
			}

			case "blockquote": {
				const quoteStyle = (text: string) => this.theme.quote(this.theme.italic(text));
				const quoteStylePrefix = this.getStylePrefix(quoteStyle);
				const applyQuoteStyle = (line: string): string => {
					if (!quoteStylePrefix) {
						return quoteStyle(line);
					}
					const lineWithReappliedStyle = line.replace(/\x1b\[0m/g, `\x1b[0m${quoteStylePrefix}`);
					return quoteStyle(lineWithReappliedStyle);
				};

				// Calculate available width for quote content (subtract border "│ " = 2 chars)
				const quoteContentWidth = Math.max(1, width - 2);
				const quoteTokens = token.tokens || [];
				if (
					blockquoteDepth >= MAX_BLOCKQUOTE_DEPTH ||
					(blockquoteDepth > 0 && quoteContentWidth < MIN_BLOCKQUOTE_CONTENT_WIDTH)
				) {
					const flatText = extractFlatTokenText(quoteTokens).trimEnd();
					if (flatText.length > 0) {
						const flatLines = flatText.split("\n");
						for (let i = 0; i < flatLines.length; i++) {
							lines.push(applyQuoteStyle(flatLines[i]!));
						}
					}
					if (nextTokenType && nextTokenType !== "space") {
						lines.push("");
					}
					break;
				}

				// Blockquotes contain block-level tokens (paragraph, list, code, etc.), so render
				// children with renderToken() instead of renderInlineTokens().
				// Default message style should not apply inside blockquotes.
				const quoteInlineStyleContext: InlineStyleContext = {
					applyText: (text: string) => text,
					stylePrefix: quoteStylePrefix,
				};
				const renderedQuoteLines: string[] = [];
				for (let i = 0; i < quoteTokens.length; i++) {
					const quoteToken = quoteTokens[i]!;
					const nextQuoteToken = quoteTokens[i + 1];
					appendLines(
						renderedQuoteLines,
						this.renderToken(
							quoteToken,
							quoteContentWidth,
							nextQuoteToken?.type,
							quoteInlineStyleContext,
							blockquoteDepth + 1,
						),
					);
				}

				// Avoid rendering an extra empty quote line before the outer blockquote spacing.
				while (renderedQuoteLines.length > 0 && renderedQuoteLines[renderedQuoteLines.length - 1] === "") {
					renderedQuoteLines.pop();
				}

				for (const quoteLine of renderedQuoteLines) {
					const styledLine = applyQuoteStyle(quoteLine);
					const wrappedLines = wrapTextWithAnsi(styledLine, quoteContentWidth);
					for (const wrappedLine of wrappedLines) {
						lines.push(this.theme.quoteBorder("│ ") + wrappedLine);
					}
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after blockquotes (unless space token follows)
				}
				break;
			}

			case "hr":
				lines.push(this.theme.hr("─".repeat(Math.max(0, Math.min(width, 80)))));
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after horizontal rules (unless space token follows)
				}
				break;

			case "html":
				// Render HTML as plain text (escaped for terminal)
				if ("raw" in token && typeof token.raw === "string") {
					lines.push(this.applyDefaultStyle(token.raw.trim()));
				}
				break;

			case "space":
				// Space tokens represent blank lines in markdown
				lines.push("");
				break;

			default:
				// Handle any other token types as plain text
				if ("text" in token && typeof token.text === "string") {
					lines.push(token.text);
				}
		}

		return lines;
	}

	private renderInlineTokens(tokens: Token[], styleContext?: InlineStyleContext): string {
		let result = "";
		const resolvedStyleContext = styleContext ?? this.getDefaultInlineStyleContext();
		const { applyText, stylePrefix } = resolvedStyleContext;
		const applyTextWithNewlines = (text: string): string => {
			const segments: string[] = text.split("\n");
			return segments.map((segment: string) => applyText(segment)).join("\n");
		};

		for (const token of tokens) {
			switch (token.type) {
				case "latex": {
					const latexToken = token as LatexToken;
					const rendered =
						!latexToken.pending && this.options.renderLatex !== false
							? (renderLatex(latexToken.text) ?? latexToken.raw)
							: latexToken.raw;
					result += applyTextWithNewlines(rendered);
					break;
				}

				case "escape":
					result += applyTextWithNewlines(this.options.preserveBackslashEscapes ? token.raw : token.text);
					break;

				case "text":
					// Text tokens in list items can have nested tokens for inline formatting
					if (token.tokens && token.tokens.length > 0) {
						result += this.renderInlineTokens(token.tokens, resolvedStyleContext);
					} else {
						result += applyTextWithNewlines(token.text);
					}
					break;

				case "paragraph":
					// Paragraph tokens contain nested inline tokens
					result += this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					break;

				case "strong": {
					const boldContent = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.theme.bold(boldContent) + stylePrefix;
					break;
				}

				case "em": {
					const italicContent = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.theme.italic(italicContent) + stylePrefix;
					break;
				}

				case "codespan":
					result += this.theme.code(token.text) + stylePrefix;
					break;

				case "link": {
					const linkText = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					const styledLink = this.theme.link(this.theme.underline(linkText));
					if (getCapabilities().hyperlinks) {
						// OSC 8: render as a clickable hyperlink. The URL is not printed inline,
						// so we always show only the link text regardless of whether it matches href.
						result += hyperlink(styledLink, token.href) + stylePrefix;
					} else {
						// Fallback: print URL in parentheses when text differs from href.
						// Compare raw token.text (not styled) against href for the equality check.
						// For mailto: links strip the prefix (autolinked emails use text="foo@bar.com"
						// but href="mailto:foo@bar.com").
						const hrefForComparison = token.href.startsWith("mailto:") ? token.href.slice(7) : token.href;
						if (token.text === token.href || token.text === hrefForComparison) {
							result += styledLink + stylePrefix;
						} else {
							result += styledLink + this.theme.linkUrl(` (${token.href})`) + stylePrefix;
						}
					}
					break;
				}

				case "br":
					result += "\n";
					break;

				case "del": {
					const delContent = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.theme.strikethrough(delContent) + stylePrefix;
					break;
				}

				case "html":
					// Render inline HTML as plain text
					if ("raw" in token && typeof token.raw === "string") {
						result += applyTextWithNewlines(token.raw);
					}
					break;

				default:
					// Handle any other inline token types as plain text
					if ("text" in token && typeof token.text === "string") {
						result += applyTextWithNewlines(token.text);
					}
			}
		}

		while (stylePrefix && result.endsWith(stylePrefix)) {
			result = result.slice(0, -stylePrefix.length);
		}

		return result;
	}

	private getOrderedListMarker(item: Tokens.ListItem): string | undefined {
		const match = /^(?: {0,3})(\d{1,9}[.)])[ \t]+/.exec(item.raw);
		return match ? `${match[1]} ` : undefined;
	}

	private getUnorderedListMarker(item: Tokens.ListItem): string | undefined {
		const match = /^(?: {0,3})([-+*])(?:[ \t]+|(?=\r?\n|$))/.exec(item.raw);
		return match ? `${match[1]} ` : undefined;
	}

	/**
	 * Render a list with proper nesting support
	 */
	private renderList(
		token: Tokens.List,
		depth: number,
		width: number,
		styleContext?: InlineStyleContext,
		blockquoteDepth = 0,
	): string[] {
		const lines: string[] = [];
		const effectiveDepth = Math.min(depth, MAX_LIST_DEPTH);
		const indent = "    ".repeat(effectiveDepth);
		// Use the list's start property (defaults to 1 for ordered lists)
		const startNumber = typeof token.start === "number" ? token.start : 1;

		for (let i = 0; i < token.items.length; i++) {
			const item = token.items[i]!;
			const isLastItem = i === token.items.length - 1;
			const bullet = token.ordered
				? this.options.preserveOrderedListMarkers
					? (this.getOrderedListMarker(item) ?? `${startNumber + i}. `)
					: `${startNumber + i}. `
				: this.options.preserveOrderedListMarkers
					? (this.getUnorderedListMarker(item) ?? "- ")
					: "- ";
			const taskMarker = item.task ? `[${item.checked ? "x" : " "}] ` : "";
			const marker = bullet + taskMarker;
			const firstPrefix = indent + this.theme.listBullet(marker);
			const continuationPrefix = indent + " ".repeat(visibleWidth(marker));
			const itemWidth = Math.max(1, width - visibleWidth(firstPrefix));
			let renderedAnyLine = false;

			for (const itemToken of item.tokens) {
				if (itemToken.type === "list") {
					if (depth + 1 >= MAX_LIST_DEPTH) {
						const flatText = extractFlatTokenText([itemToken]).trimEnd();
						if (flatText.length > 0) {
							for (const flatLine of flatText.split("\n")) {
								for (const wrappedLine of wrapTextWithAnsi(this.applyDefaultStyle(flatLine), itemWidth)) {
									const linePrefix = renderedAnyLine ? continuationPrefix : firstPrefix;
									lines.push(linePrefix + wrappedLine);
									renderedAnyLine = true;
								}
							}
						}
					} else {
						appendLines(
							lines,
							this.renderList(itemToken as Tokens.List, depth + 1, width, styleContext, blockquoteDepth),
						);
						renderedAnyLine = true;
					}
					continue;
				}

				const itemLines = this.renderToken(itemToken, itemWidth, undefined, styleContext, blockquoteDepth);
				for (const line of itemLines) {
					for (const wrappedLine of wrapTextWithAnsi(line, itemWidth)) {
						const linePrefix = renderedAnyLine ? continuationPrefix : firstPrefix;
						lines.push(linePrefix + wrappedLine);
						renderedAnyLine = true;
					}
				}
			}

			if (!renderedAnyLine) {
				lines.push(firstPrefix);
			}

			if (token.loose && !isLastItem) {
				lines.push("");
			}
		}

		return lines;
	}

	/**
	 * Get the visible width of the longest word in a string.
	 */
	private getLongestWordWidth(text: string, maxWidth?: number): number {
		const words = text.split(/\s+/).filter((word) => word.length > 0);
		let longest = 0;
		for (const word of words) {
			longest = Math.max(longest, visibleWidth(word));
		}
		if (maxWidth === undefined) {
			return longest;
		}
		return Math.min(longest, maxWidth);
	}

	/**
	 * Wrap a table cell to fit into a column.
	 *
	 * Delegates to wrapTextWithAnsi() so ANSI codes + long tokens are handled
	 * consistently with the rest of the renderer.
	 */
	private wrapCellText(text: string, maxWidth: number): string[] {
		return wrapTextWithAnsi(text, Math.max(1, maxWidth));
	}

	/**
	 * Render a multi-column table as stacked key-value cards when the viewport is
	 * too narrow for tabular columns to remain readable without shredding words or URLs.
	 */
	private renderTableCards(
		headerTexts: readonly string[],
		renderedRows: readonly (readonly string[])[],
		availableWidth: number,
		nextTokenType?: string,
	): string[] {
		const lines: string[] = [];
		const ruleWidth = Math.max(1, Math.min(availableWidth, 32));
		const separator = this.theme.hr("─".repeat(ruleWidth));

		for (let rowIndex = 0; rowIndex < renderedRows.length; rowIndex++) {
			const row = renderedRows[rowIndex]!;
			for (let colIndex = 0; colIndex < headerTexts.length; colIndex++) {
				const headerText = headerTexts[colIndex] ?? "";
				const cellText = row[colIndex] ?? "";
				if (headerText.length === 0 && cellText.length === 0) {
					continue;
				}
				if (headerText.length === 0) {
					lines.push(cellText);
				} else if (cellText.length === 0) {
					lines.push(`${this.theme.bold(headerText)}:`);
				} else {
					lines.push(`${this.theme.bold(headerText)}: ${cellText}`);
				}
			}
			if (rowIndex < renderedRows.length - 1) {
				lines.push(separator);
			}
		}

		if (nextTokenType && nextTokenType !== "space") {
			lines.push("");
		}
		return lines;
	}

	/**
	 * Render a table with width-aware cell wrapping.
	 * Cells that don't fit are wrapped to multiple lines; narrow multi-column
	 * tables whose columns would be shredded fall back to stacked cards.
	 */
	private renderTable(
		token: Tokens.Table,
		availableWidth: number,
		nextTokenType?: string,
		styleContext?: InlineStyleContext,
	): string[] {
		const lines: string[] = [];
		const numCols = token.header.length;

		if (numCols === 0) {
			return lines;
		}

		const headerTexts: string[] = [];
		for (let i = 0; i < numCols; i++) {
			headerTexts.push(this.renderInlineTokens(token.header[i]!.tokens || [], styleContext));
		}
		const renderedRows: string[][] = token.rows.map((row) =>
			Array.from({ length: numCols }, (_, i) => this.renderInlineTokens(row[i]?.tokens || [], styleContext)),
		);

		// Calculate border overhead: "│ " + (n-1) * " │ " + " │"
		// = 2 + (n-1) * 3 + 2 = 3n + 1
		const borderOverhead = 3 * numCols + 1;
		const availableForCells = availableWidth - borderOverhead;
		if (availableForCells < numCols) {
			if (numCols >= 2 && renderedRows.length > 0) {
				return this.renderTableCards(headerTexts, renderedRows, availableWidth, nextTokenType);
			}
			// Too narrow to render a stable table. Fall back to raw markdown.
			const fallbackLines = token.raw ? wrapTextWithAnsi(token.raw, availableWidth) : [];
			if (nextTokenType && nextTokenType !== "space") {
				fallbackLines.push("");
			}
			return fallbackLines;
		}

		const maxUnbrokenWordWidth = 30;

		// Calculate natural column widths (what each column needs without constraints)
		const naturalWidths: number[] = [];
		const minWordWidths: number[] = [];
		for (let i = 0; i < numCols; i++) {
			const headerText = headerTexts[i]!;
			naturalWidths[i] = visibleWidth(headerText);
			minWordWidths[i] = Math.max(1, this.getLongestWordWidth(headerText, maxUnbrokenWordWidth));
		}
		for (const row of renderedRows) {
			for (let i = 0; i < numCols; i++) {
				const cellText = row[i]!;
				naturalWidths[i] = Math.max(naturalWidths[i] || 0, visibleWidth(cellText));
				minWordWidths[i] = Math.max(
					minWordWidths[i] || 1,
					this.getLongestWordWidth(cellText, maxUnbrokenWordWidth),
				);
			}
		}

		let minColumnWidths = minWordWidths;
		let minCellsWidth = minColumnWidths.reduce((a, b) => a + b, 0);

		if (minCellsWidth > availableForCells) {
			minColumnWidths = new Array(numCols).fill(1);
			const remaining = availableForCells - numCols;

			if (remaining > 0) {
				const totalWeight = minWordWidths.reduce((total, width) => total + Math.max(0, width - 1), 0);
				const growth = minWordWidths.map((width) => {
					const weight = Math.max(0, width - 1);
					return totalWeight > 0 ? Math.floor((weight / totalWeight) * remaining) : 0;
				});

				for (let i = 0; i < numCols; i++) {
					minColumnWidths[i]! += growth[i] ?? 0;
				}

				const allocated = growth.reduce((total, width) => total + width, 0);
				let leftover = remaining - allocated;
				for (let i = 0; leftover > 0 && i < numCols; i++) {
					minColumnWidths[i]!++;
					leftover--;
				}
			}

			minCellsWidth = minColumnWidths.reduce((a, b) => a + b, 0);
		}

		// Calculate column widths that fit within available width
		const totalNaturalWidth = naturalWidths.reduce((a, b) => a + b, 0) + borderOverhead;
		let columnWidths: number[];

		if (totalNaturalWidth <= availableWidth) {
			// Everything fits naturally
			columnWidths = naturalWidths.map((width, index) => Math.max(width, minColumnWidths[index]!));
		} else {
			// Need to shrink columns to fit
			const totalGrowPotential = naturalWidths.reduce((total, width, index) => {
				return total + Math.max(0, width - minColumnWidths[index]!);
			}, 0);
			const extraWidth = Math.max(0, availableForCells - minCellsWidth);
			columnWidths = minColumnWidths.map((minWidth, index) => {
				const naturalWidth = naturalWidths[index]!;
				const minWidthDelta = Math.max(0, naturalWidth - minWidth);
				let grow = 0;
				if (totalGrowPotential > 0) {
					grow = Math.floor((minWidthDelta / totalGrowPotential) * extraWidth);
				}
				return minWidth + grow;
			});

			// Adjust for rounding errors - distribute remaining space
			const allocated = columnWidths.reduce((a, b) => a + b, 0);
			let remaining = availableForCells - allocated;
			while (remaining > 0) {
				let grew = false;
				for (let i = 0; i < numCols && remaining > 0; i++) {
					if (columnWidths[i]! < naturalWidths[i]!) {
						columnWidths[i]!++;
						remaining--;
						grew = true;
					}
				}
				if (!grew) {
					break;
				}
			}
		}

		// Switch squeezed multi-column tables to stacked key-value cards when columns
		// cannot fit their words without shredding identifiers, URLs, or headers.
		if (numCols >= 2 && totalNaturalWidth > availableWidth && renderedRows.length > 0) {
			const wordShredded = columnWidths.some((colWidth, i) => {
				const minWord = minWordWidths[i] ?? 0;
				return colWidth < minWord && colWidth < MIN_NARROW_TABLE_WORD_COLUMN_WIDTH;
			});
			const columnCrushed =
				availableWidth < NARROW_TABLE_CARD_THRESHOLD_WIDTH &&
				columnWidths.some((colWidth, i) => {
					const minWord = Math.min(minWordWidths[i] ?? 0, MIN_READABLE_TABLE_COLUMN_WIDTH);
					return minWord > 0 && colWidth < minWord;
				});
			if (wordShredded || columnCrushed) {
				return this.renderTableCards(headerTexts, renderedRows, availableWidth, nextTokenType);
			}
		}

		// Render top border
		const topBorderCells = columnWidths.map((w) => "─".repeat(w));
		lines.push(`┌─${topBorderCells.join("─┬─")}─┐`);

		// Render header with wrapping
		const headerCellLines: string[][] = headerTexts.map((text, i) => {
			return this.wrapCellText(text, columnWidths[i]!);
		});
		const headerLineCount = Math.max(...headerCellLines.map((c) => c.length));

		for (let lineIdx = 0; lineIdx < headerLineCount; lineIdx++) {
			const rowParts = headerCellLines.map((cellLines, colIdx) => {
				const text = cellLines[lineIdx] || "";
				const padded = text + " ".repeat(Math.max(0, columnWidths[colIdx]! - visibleWidth(text)));
				return this.theme.bold(padded);
			});
			lines.push(`│ ${rowParts.join(" │ ")} │`);
		}

		// Render separator
		const separatorCells = columnWidths.map((w) => "─".repeat(w));
		const separatorLine = `├─${separatorCells.join("─┼─")}─┤`;
		lines.push(separatorLine);

		// Render rows with wrapping
		for (let rowIndex = 0; rowIndex < renderedRows.length; rowIndex++) {
			const row = renderedRows[rowIndex]!;
			const rowCellLines: string[][] = row.map((text, i) => {
				return this.wrapCellText(text, columnWidths[i]!);
			});
			const rowLineCount = Math.max(...rowCellLines.map((c) => c.length));

			for (let lineIdx = 0; lineIdx < rowLineCount; lineIdx++) {
				const rowParts = rowCellLines.map((cellLines, colIdx) => {
					const text = cellLines[lineIdx] || "";
					return text + " ".repeat(Math.max(0, columnWidths[colIdx]! - visibleWidth(text)));
				});
				lines.push(`│ ${rowParts.join(" │ ")} │`);
			}

			if (rowIndex < renderedRows.length - 1) {
				lines.push(separatorLine);
			}
		}

		// Render bottom border
		const bottomBorderCells = columnWidths.map((w) => "─".repeat(w));
		lines.push(`└─${bottomBorderCells.join("─┴─")}─┘`);

		if (nextTokenType && nextTokenType !== "space") {
			lines.push(""); // Add spacing after table
		}
		return lines;
	}
}
