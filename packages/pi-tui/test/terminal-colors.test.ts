import assert from "node:assert";
import { describe, it, mock } from "node:test";
import {
	type Component,
	isOsc10ForegroundColorResponse,
	isOsc11BackgroundColorResponse,
	parseOsc10ForegroundColor,
	parseOsc11BackgroundColor,
	parseTerminalColorSchemeReport,
	StdinBuffer,
	type Terminal,
	type TUI,
	TuiMainScreen,
} from "../src/index.ts";

class TestTerminal implements Terminal {
	private inputHandler?: (data: string) => void;
	private resizeHandler?: () => void;
	private readonly columnCount: number;
	private readonly rowCount: number;
	readonly writes: string[] = [];

	constructor(columnCount = 80, rowCount = 24) {
		this.columnCount = columnCount;
		this.rowCount = rowCount;
	}

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.inputHandler = onInput;
		this.resizeHandler = onResize;
	}

	stop(): void {
		this.inputHandler = undefined;
		this.resizeHandler = undefined;
	}

	async drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {}

	write(data: string): void {
		this.writes.push(data);
	}

	get columns(): number {
		return this.columnCount;
	}

	get rows(): number {
		return this.rowCount;
	}

	get kittyProtocolActive(): boolean {
		return false;
	}

	moveBy(_lines: number): void {}

	hideCursor(): void {}

	showCursor(): void {}

	clearLine(): void {}

	clearFromCursor(): void {}

	clearScreen(): void {}

	setTitle(_title: string): void {}

	setProgress(_active: boolean): void {}

	sendInput(data: string): void {
		this.inputHandler?.(data);
	}

	sendResize(): void {
		this.resizeHandler?.();
	}
}

class InputRecorder implements Component {
	readonly inputs: string[] = [];

	render(_width: number): string[] {
		return [];
	}

	handleInput(data: string): void {
		this.inputs.push(data);
	}

	invalidate(): void {}
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("parseOsc11BackgroundColor", () => {
	it("parses 16-bit OSC 11 rgb responses", () => {
		assert.deepStrictEqual(parseOsc11BackgroundColor("\x1b]11;rgb:0000/8000/ffff\x07"), {
			r: 0,
			g: 128,
			b: 255,
		});
	});

	it("parses OSC 11 hex responses", () => {
		assert.deepStrictEqual(parseOsc11BackgroundColor("\x1b]11;#ffffff\x1b\\"), { r: 255, g: 255, b: 255 });
		assert.deepStrictEqual(parseOsc11BackgroundColor("\x1b]11;#000000\x07"), { r: 0, g: 0, b: 0 });
	});

	it("rejects non-strict OSC 11 responses", () => {
		assert.strictEqual(parseOsc11BackgroundColor(`x\x1b]11;#ffffff\x07`), undefined);
		assert.strictEqual(parseOsc11BackgroundColor("\x1b]10;#ffffff\x07"), undefined);
		assert.strictEqual(parseOsc11BackgroundColor("\x1b]11;#ffffff\x07x"), undefined);
	});

	it("parses rgba: and 48-bit hex OSC 11 responses", () => {
		assert.deepStrictEqual(parseOsc11BackgroundColor("\x1b]11;rgba:2626/2626/2626/ffff\x07"), {
			r: 38,
			g: 38,
			b: 38,
		});
		assert.deepStrictEqual(parseOsc11BackgroundColor("\x1b]11;#262626262626\x1b\\"), {
			r: 38,
			g: 38,
			b: 38,
		});
		assert.strictEqual(isOsc11BackgroundColorResponse("\x1b]11;not-a-color\x07"), true);
		assert.strictEqual(isOsc11BackgroundColorResponse("\x1b]10;#ffffff\x07"), false);
	});
});

describe("parseOsc10ForegroundColor", () => {
	it("parses 16-bit and 8-bit OSC 10 rgb/rgba responses with BEL or ST", () => {
		assert.deepStrictEqual(parseOsc10ForegroundColor("\x1b]10;rgb:ffff/8000/0000\x07"), {
			r: 255,
			g: 128,
			b: 0,
		});
		assert.deepStrictEqual(parseOsc10ForegroundColor("\x1b]10;rgb:f/8/0\x1b\\"), {
			r: 255,
			g: 136,
			b: 0,
		});
		assert.deepStrictEqual(parseOsc10ForegroundColor("\x1b]10;rgba:eeee/eeee/eeee/ffff\x07"), {
			r: 238,
			g: 238,
			b: 238,
		});
	});

	it("parses OSC 10 hex responses (#RRGGBB and #RRRRGGGGBBBB)", () => {
		assert.deepStrictEqual(parseOsc10ForegroundColor("\x1b]10;#eeeeee\x1b\\"), { r: 238, g: 238, b: 238 });
		assert.deepStrictEqual(parseOsc10ForegroundColor("\x1b]10;#262626262626\x07"), { r: 38, g: 38, b: 38 });
	});

	it("rejects non-strict or wrong-code OSC 10 responses", () => {
		assert.strictEqual(parseOsc10ForegroundColor("x\x1b]10;#ffffff\x07"), undefined);
		assert.strictEqual(parseOsc10ForegroundColor("\x1b]11;#ffffff\x07"), undefined);
		assert.strictEqual(parseOsc10ForegroundColor("\x1b]10;#ffffff\x07x"), undefined);
		assert.strictEqual(parseOsc10ForegroundColor("\x1b]10;rgb:12345/0000/0000\x07"), undefined);
		assert.strictEqual(isOsc10ForegroundColorResponse("\x1b]10;not-a-color\x07"), true);
		assert.strictEqual(isOsc10ForegroundColorResponse("\x1b]11;#ffffff\x07"), false);
	});
});

describe("parseTerminalColorSchemeReport", () => {
	it("parses color scheme reports", () => {
		assert.strictEqual(parseTerminalColorSchemeReport("\x1b[?997;1n"), "dark");
		assert.strictEqual(parseTerminalColorSchemeReport("\x1b[?997;2n"), "light");
		assert.strictEqual(parseTerminalColorSchemeReport("\x1b[?997;2n\x1b[?997;1n\x1b[?997;1n"), "dark");
		assert.strictEqual(parseTerminalColorSchemeReport("\x1b[?997;1n\x1b[?997;2n\x1b[?997;2n"), "light");
		assert.strictEqual(parseTerminalColorSchemeReport("\x1b[?997;3n"), undefined);
		assert.strictEqual(parseTerminalColorSchemeReport("\x1b[?996n"), undefined);
		assert.strictEqual(parseTerminalColorSchemeReport("x\x1b[?997;1n"), undefined);
	});
});

describe("TUI.queryTerminalBackgroundColor", () => {
	it("writes OSC 11 query and resolves with the parsed RGB reply", async () => {
		const terminal = new TestTerminal();
		const tui: TUI = new TuiMainScreen(terminal);
		tui.start();
		try {
			const query = tui.queryTerminalBackgroundColor({ timeoutMs: 1000 });
			assert.ok(terminal.writes.includes("\x1b]11;?\x07"));

			terminal.sendInput("\x1b]11;#ffffff\x07");

			assert.deepStrictEqual(await query, { r: 255, g: 255, b: 255 });
		} finally {
			tui.stop();
		}
	});

	it("consumes OSC 11 replies before input listeners and focused component dispatch", async () => {
		const terminal = new TestTerminal();
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new InputRecorder();
		const listenerInputs: string[] = [];
		tui.addChild(component);
		tui.setFocus(component);
		tui.addInputListener((data) => {
			listenerInputs.push(data);
			return undefined;
		});
		tui.start();
		try {
			const query = tui.queryTerminalBackgroundColor({ timeoutMs: 1000 });

			terminal.sendInput("\x1b]11;#000000\x07");

			assert.deepStrictEqual(await query, { r: 0, g: 0, b: 0 });
			assert.deepStrictEqual(listenerInputs, []);
			assert.deepStrictEqual(component.inputs, []);
		} finally {
			tui.stop();
		}
	});

	it("consumes unparseable strict OSC 11 replies and resolves undefined", async () => {
		const terminal = new TestTerminal();
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new InputRecorder();
		const listenerInputs: string[] = [];
		tui.addChild(component);
		tui.setFocus(component);
		tui.addInputListener((data) => {
			listenerInputs.push(data);
			return undefined;
		});
		tui.start();
		try {
			const query = tui.queryTerminalBackgroundColor({ timeoutMs: 1000 });

			terminal.sendInput("\x1b]11;not-a-color\x07");

			assert.strictEqual(await query, undefined);
			assert.deepStrictEqual(listenerInputs, []);
			assert.deepStrictEqual(component.inputs, []);
		} finally {
			tui.stop();
		}
	});

	it("dispatches non-matching input normally while waiting for an OSC 11 reply", async () => {
		const terminal = new TestTerminal();
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new InputRecorder();
		const listenerInputs: string[] = [];
		tui.addChild(component);
		tui.setFocus(component);
		tui.addInputListener((data) => {
			listenerInputs.push(data);
			return undefined;
		});
		tui.start();
		try {
			let settled = false;
			const query = tui.queryTerminalBackgroundColor({ timeoutMs: 1000 }).then((rgb) => {
				settled = true;
				return rgb;
			});

			terminal.sendInput("x");
			await Promise.resolve();

			assert.strictEqual(settled, false);
			assert.deepStrictEqual(listenerInputs, ["x"]);
			assert.deepStrictEqual(component.inputs, ["x"]);

			terminal.sendInput("\x1b]11;#ffffff\x07");
			assert.deepStrictEqual(await query, { r: 255, g: 255, b: 255 });
		} finally {
			tui.stop();
		}
	});

	it("keeps consuming a late OSC 11 reply after timeout", async () => {
		const terminal = new TestTerminal();
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new InputRecorder();
		const listenerInputs: string[] = [];
		tui.addChild(component);
		tui.setFocus(component);
		tui.addInputListener((data) => {
			listenerInputs.push(data);
			return undefined;
		});
		tui.start();
		try {
			const query = tui.queryTerminalBackgroundColor({ timeoutMs: 1 });
			await wait(5);

			assert.strictEqual(await query, undefined);

			terminal.sendInput("\x1b]11;#ffffff\x07");

			assert.deepStrictEqual(listenerInputs, []);
			assert.deepStrictEqual(component.inputs, []);
		} finally {
			tui.stop();
		}
	});

	it("handles late/unsolicited replies and post-timeout queries without queue corruption", async () => {
		const terminal = new TestTerminal();
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new InputRecorder();
		const listenerInputs: string[] = [];
		tui.addChild(component);
		tui.setFocus(component);
		tui.addInputListener((data) => {
			listenerInputs.push(data);
			return undefined;
		});
		tui.start();
		try {
			// Unsolicited OSC 11 never leaks to input listeners or focused editor.
			terminal.sendInput("\x1b]11;#262626\x07");
			assert.deepStrictEqual(listenerInputs, []);
			assert.deepStrictEqual(component.inputs, []);

			// Query 1 times out without ever getting a reply; Query 2 must still receive its reply.
			const q1 = tui.queryTerminalBackgroundColor({ timeoutMs: 1 });
			await wait(5);
			assert.strictEqual(await q1, undefined);

			const q2 = tui.queryTerminalBackgroundColor({ timeoutMs: 1000 });
			terminal.sendInput("\x1b]11;rgb:2626/2626/2626\x1b\\");
			assert.deepStrictEqual(await q2, { r: 38, g: 38, b: 38 });
			assert.deepStrictEqual(listenerInputs, []);
			assert.deepStrictEqual(component.inputs, []);
		} finally {
			tui.stop();
		}
	});
});

describe("TUI.queryTerminalForegroundColor", () => {
	it("writes OSC 10 query and resolves with the parsed RGB reply", async () => {
		const terminal = new TestTerminal();
		const tui: TUI = new TuiMainScreen(terminal);
		tui.start();
		try {
			const query = tui.queryTerminalForegroundColor({ timeoutMs: 1000 });
			assert.ok(terminal.writes.includes("\x1b]10;?\x07"));

			terminal.sendInput("\x1b]10;rgb:eeee/eeee/eeee\x07");

			assert.deepStrictEqual(await query, { r: 238, g: 238, b: 238 });
		} finally {
			tui.stop();
		}
	});

	it("consumes solicited, unsolicited, and late OSC 10 replies without leaking to focused editor", async () => {
		const terminal = new TestTerminal();
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new InputRecorder();
		const listenerInputs: string[] = [];
		tui.addChild(component);
		tui.setFocus(component);
		tui.addInputListener((data) => {
			listenerInputs.push(data);
			return undefined;
		});
		tui.start();
		try {
			// Unsolicited OSC 10
			terminal.sendInput("\x1b]10;#eeeeee\x1b\\");
			assert.deepStrictEqual(listenerInputs, []);
			assert.deepStrictEqual(component.inputs, []);

			// Timed-out OSC 10 followed by a late reply
			const q1 = tui.queryTerminalForegroundColor({ timeoutMs: 1 });
			await wait(5);
			assert.strictEqual(await q1, undefined);
			terminal.sendInput("\x1b]10;#ffffff\x07");

			// Subsequent query succeeds without queue corruption
			const q2 = tui.queryTerminalForegroundColor({ timeoutMs: 1000 });
			terminal.sendInput("\x1b]10;#111111\x07");
			assert.deepStrictEqual(await q2, { r: 17, g: 17, b: 17 });
			assert.deepStrictEqual(listenerInputs, []);
			assert.deepStrictEqual(component.inputs, []);
		} finally {
			tui.stop();
		}
	});

	it("supports concurrent OSC 10 and OSC 11 queries resolving in either order", async () => {
		const terminal = new TestTerminal();
		const tui: TUI = new TuiMainScreen(terminal);
		tui.start();
		try {
			const fgQuery = tui.queryTerminalForegroundColor({ timeoutMs: 1000 });
			const bgQuery = tui.queryTerminalBackgroundColor({ timeoutMs: 1000 });

			terminal.sendInput("\x1b]11;#262626\x07");
			terminal.sendInput("\x1b]10;#bcbcbc\x1b\\");

			assert.deepStrictEqual(await fgQuery, { r: 188, g: 188, b: 188 });
			assert.deepStrictEqual(await bgQuery, { r: 38, g: 38, b: 38 });
		} finally {
			tui.stop();
		}
	});

	it("reassembles split OSC 10/11 replies across timeout boundaries and ignores bracketed paste", async () => {
		mock.timers.enable({ apis: ["setTimeout"] });
		const terminal = new TestTerminal();
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new InputRecorder();
		const stdinBuffer = new StdinBuffer({ timeout: 50, escapeTimeout: 30 });
		stdinBuffer.on("data", (seq) => terminal.sendInput(seq));
		stdinBuffer.on("paste", (content) => terminal.sendInput(`\x1b[200~${content}\x1b[201~`));

		tui.addChild(component);
		tui.setFocus(component);
		tui.start();
		try {
			// Split across StdinBuffer's 50ms sequence timeout: ESC ] 11 ; #262 then 70ms later 626\x07
			const bgQuery = tui.queryTerminalBackgroundColor({ timeoutMs: 1000 });
			stdinBuffer.process("\x1b]11;#262");
			mock.timers.tick(70);
			stdinBuffer.process("626\x07");

			assert.deepStrictEqual(await bgQuery, { r: 38, g: 38, b: 38 });
			assert.deepStrictEqual(component.inputs, []);

			// Split after lone ESC (30ms escape timeout) followed by ]10;rgb:eeee/eeee/eeee\x07
			const fgQuery = tui.queryTerminalForegroundColor({ timeoutMs: 1000 });
			stdinBuffer.process("\x1b");
			mock.timers.tick(35); // lone ESC flushes at 30ms (divergence #9 preserved)
			stdinBuffer.process("]10;rgb:eeee/eeee/eeee\x07");

			assert.deepStrictEqual(await fgQuery, { r: 238, g: 238, b: 238 });
			assert.deepStrictEqual(component.inputs, ["\x1b"]);

			// Bracketed paste containing literal ]10;? passes through completely untouched along with subsequent keys
			component.inputs.length = 0;
			stdinBuffer.process("\x1b[200~printf '\\e]10;?\\a'\x1b[201~");
			stdinBuffer.process("next\r");
			assert.deepStrictEqual(component.inputs, [
				"\x1b[200~printf '\\e]10;?\\a'\x1b[201~",
				"n",
				"e",
				"x",
				"t",
				"\r",
			]);
		} finally {
			stdinBuffer.destroy();
			tui.stop();
			mock.timers.reset();
		}
	});

	it("does not write OSC or DSR queries after stop and cancels in-flight DSR queries on stop", async () => {
		const terminal = new TestTerminal();
		const tui: TUI = new TuiMainScreen(terminal);
		tui.start();

		const inFlightScheme = tui.queryTerminalColorScheme({ timeoutMs: 5000 });
		const inFlightFg = tui.queryTerminalForegroundColor({ timeoutMs: 5000 });
		const inFlightBg = tui.queryTerminalBackgroundColor({ timeoutMs: 5000 });

		terminal.writes.length = 0;
		tui.stop();

		assert.strictEqual(await inFlightScheme, undefined);
		assert.strictEqual(await inFlightFg, undefined);
		assert.strictEqual(await inFlightBg, undefined);

		terminal.writes.length = 0;
		assert.strictEqual(await tui.queryTerminalForegroundColor({ timeoutMs: 100 }), undefined);
		assert.strictEqual(await tui.queryTerminalBackgroundColor({ timeoutMs: 100 }), undefined);
		assert.strictEqual(await tui.queryTerminalColorScheme({ timeoutMs: 100 }), undefined);
		assert.deepStrictEqual(terminal.writes, []);
	});
});

describe("TUI.onTerminalResize", () => {
	it("notifies subscribed listeners on terminal resize and stops after unsubscribe", () => {
		const terminal = new TestTerminal();
		const tui: TUI = new TuiMainScreen(terminal);
		let count = 0;
		const unsubscribe = tui.onTerminalResize(() => {
			count += 1;
		});
		tui.start();
		try {
			terminal.sendResize();
			assert.strictEqual(count, 1);

			unsubscribe();
			terminal.sendResize();
			assert.strictEqual(count, 1);
		} finally {
			tui.stop();
		}
	});
});
