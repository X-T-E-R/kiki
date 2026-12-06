import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Container, type Terminal, TuiMainScreen } from '@kiki/pi-tui';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_TUI_CONFIG } from '#/tui/config';
import {
  OSC10_QUERY,
  OSC11_QUERY,
  QUERY_TERMINAL_THEME,
  TERMINAL_FOCUS_IN,
} from '#/tui/constant/terminal';
import { DaemonTUI } from '#/tui/daemon/daemon-tui';
import { ScreenController } from '#/tui/screen-controller';
import { currentTheme, getBuiltInPalette } from '#/tui/theme';
import { darkColors, lightColors } from '#/tui/theme/colors';
import { detectTerminalTheme, parseColorFgBg } from '#/tui/theme/detect';
import {
  parseOsc10ForegroundTheme,
  parseOsc11BackgroundTheme,
  resolveThemeFromTerminalColors,
  themeFromHexChannels,
} from '#/tui/theme/terminal-background';
import {
  DISABLE_TERMINAL_THEME_REPORTING,
  ENABLE_TERMINAL_THEME_REPORTING,
  TERMINAL_THEME_DARK,
  TERMINAL_THEME_LIGHT,
  createTerminalThemeInputState,
  handleTerminalThemeInput,
  hasTerminalThemeReport,
  installTerminalThemeTracking,
  resolveLiveTerminalTheme,
} from '#/tui/utils/terminal-theme';

const DARK_OSC11_REPORT = '\u001B]11;rgb:2828/2c2c/3434\u0007';
const LIGHT_OSC11_REPORT = '\u001B]11;rgb:fafa/fbfb/fcfc\u0007';
const DARK_OSC10_REPORT = '\u001B]10;rgb:1111/1111/1111\u0007';
const LIGHT_OSC10_REPORT = '\u001B]10;rgb:eeee/eeee/eeee\u001B\\';

class MockTerminal implements Terminal {
  private inputHandler: ((data: string) => void) | undefined;
  private resizeHandler: (() => void) | undefined;
  readonly writes: string[] = [];

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.inputHandler = onInput;
    this.resizeHandler = onResize;
  }

  stop(): void {
    this.inputHandler = undefined;
    this.resizeHandler = undefined;
  }

  async drainInput(): Promise<void> {}

  write(data: string): void {
    this.writes.push(data);
  }

  get columns(): number {
    return 100;
  }

  get rows(): number {
    return 30;
  }

  get kittyProtocolActive(): boolean {
    return false;
  }

  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}

  sendInput(data: string): void {
    this.inputHandler?.(data);
  }

  sendResize(): void {
    this.resizeHandler?.();
  }
}

const temporaryHomes: string[] = [];
const activeTuis: DaemonTUI[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  currentTheme.setPalette(darkColors);
  while (activeTuis.length > 0) {
    const tui = activeTuis.pop()!;
    await tui.close();
  }
  while (temporaryHomes.length > 0) {
    rmSync(temporaryHomes.pop()!, { recursive: true, force: true });
  }
});

describe('terminal-background OSC 10 & OSC 11 resolution', () => {
  it('parses rgb:, rgba:, #RRGGBB, and #RRRRGGGGBBBB with BEL or ST terminators', () => {
    expect(parseOsc11BackgroundTheme('\u001B]11;#262626\u0007')).toBe('dark');
    expect(parseOsc11BackgroundTheme('\u001B]11;#fefefe\u001B\\')).toBe('light');
    expect(parseOsc11BackgroundTheme('\u001B]11;#262626262626\u0007')).toBe('dark');
    expect(parseOsc11BackgroundTheme(']11;rgba:fafa/fbfb/fcfc/ffff\u001B\\')).toBe('light');
    expect(parseOsc10ForegroundTheme('\u001B]10;#eeeeee\u0007')).toBe('dark');
    expect(parseOsc10ForegroundTheme('\u001B]10;#111111\u001B\\')).toBe('light');
    expect(parseOsc10ForegroundTheme('\u001B]10;rgb:ffff/ffff/ffff\u0007')).toBe('dark');
    expect(themeFromHexChannels('2626', '2626', '2626')).toBe('dark');
    expect(themeFromHexChannels('f', 'f', 'f')).toBe('light');
  });

  it('resolves dark, light, mid-gray fg-vs-bg tiebreak, single-channel, and empty samples', () => {
    // macOS Apprentice Default (#262626 bg, #bcbcbc fg)
    expect(
      resolveThemeFromTerminalColors({
        bg: { r: 0x26, g: 0x26, b: 0x26 },
        fg: { r: 0xbc, g: 0xbc, b: 0xbc },
      }),
    ).toBe('dark');
    expect(
      resolveThemeFromTerminalColors({
        bg: { r: 245, g: 245, b: 245 },
        fg: { r: 20, g: 20, b: 20 },
      }),
    ).toBe('light');

    // Ambiguous mid-gray background (luma ~0.502 in [0.42, 0.58]): break ties using fg vs bg
    expect(
      resolveThemeFromTerminalColors({
        bg: { r: 128, g: 128, b: 128 },
        fg: { r: 240, g: 240, b: 240 },
      }),
    ).toBe('dark');
    expect(
      resolveThemeFromTerminalColors({
        bg: { r: 128, g: 128, b: 128 },
        fg: { r: 20, g: 20, b: 20 },
      }),
    ).toBe('light');

    // Background only (> 0.5 light, <= 0.5 dark)
    expect(resolveThemeFromTerminalColors({ bg: { r: 128, g: 128, b: 128 } })).toBe('light');
    expect(resolveThemeFromTerminalColors({ bg: { r: 127, g: 127, b: 127 } })).toBe('dark');

    // Foreground only (>= 0.5 dark, < 0.5 light)
    expect(resolveThemeFromTerminalColors({ fg: { r: 128, g: 128, b: 128 } })).toBe('dark');
    expect(resolveThemeFromTerminalColors({ fg: { r: 127, g: 127, b: 127 } })).toBe('light');

    expect(resolveThemeFromTerminalColors({})).toBeNull();
  });
});

describe('detectTerminalTheme startup OSC 10 + OSC 11 probe', () => {
  function stubTtyStreams() {
    const fakeStdin = Object.assign(new EventEmitter(), {
      isTTY: true,
      isRaw: false,
      setRawMode: vi.fn((mode: boolean) => {
        fakeStdin.isRaw = mode;
        return fakeStdin;
      }),
    });
    const writes: string[] = [];
    const origStdinDesc = Object.getOwnPropertyDescriptor(process, 'stdin');
    const origStdoutTtyDesc = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    Object.defineProperty(process, 'stdin', { value: fakeStdin, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });

    const restore = () => {
      writeSpy.mockRestore();
      if (origStdinDesc !== undefined) {
        Object.defineProperty(process, 'stdin', origStdinDesc);
      }
      if (origStdoutTtyDesc !== undefined) {
        Object.defineProperty(process.stdout, 'isTTY', origStdoutTtyDesc);
      }
    };
    return { fakeStdin, writes, restore };
  }

  it('writes OSC 10 + OSC 11 together and resolves immediately with mid-gray tiebreak', async () => {
    vi.stubEnv('NO_COLOR', '');
    vi.stubEnv('FORCE_COLOR', '');
    vi.stubEnv('CI', '');
    vi.stubEnv('COLORFGBG', '');
    const { fakeStdin, writes, restore } = stubTtyStreams();
    try {
      const promise = detectTerminalTheme({ timeoutMs: 250, settleGraceMs: 40 });
      expect(writes).toEqual([`${OSC10_QUERY}${OSC11_QUERY}`]);

      // Mid-gray bg (#808080) with dark fg (#101010) -> light
      fakeStdin.emit('data', Buffer.from('\u001B]11;#808080\u001B\\'));
      fakeStdin.emit('data', Buffer.from('\u001B]10;rgb:1010/1010/1010\u0007'));

      await expect(promise).resolves.toBe('light');
      expect(fakeStdin.setRawMode).toHaveBeenCalledWith(true);
      expect(fakeStdin.setRawMode).toHaveBeenCalledWith(false);
    } finally {
      restore();
    }
  });

  it('uses the short settle grace window when only OSC 10 replies', async () => {
    vi.useFakeTimers();
    vi.stubEnv('NO_COLOR', '');
    vi.stubEnv('FORCE_COLOR', '');
    vi.stubEnv('CI', '');
    const { fakeStdin, restore } = stubTtyStreams();
    try {
      const promise = detectTerminalTheme({ timeoutMs: 250, settleGraceMs: 40 });
      fakeStdin.emit('data', Buffer.from('\u001B]10;#111111\u0007'));

      // Should settle after 40ms grace window, well before 250ms timeout.
      await vi.advanceTimersByTimeAsync(45);
      await expect(promise).resolves.toBe('light');
    } finally {
      restore();
    }
  });

  it('falls back to COLORFGBG when stdin already has a data listener', async () => {
    vi.stubEnv('NO_COLOR', '');
    vi.stubEnv('FORCE_COLOR', '');
    vi.stubEnv('CI', '');
    vi.stubEnv('COLORFGBG', '0;15');
    const { fakeStdin, writes, restore } = stubTtyStreams();
    fakeStdin.on('data', () => {});
    try {
      await expect(detectTerminalTheme({ timeoutMs: 20 })).resolves.toBe('light');
      expect(writes).toEqual([]);
      expect(parseColorFgBg('15;0')).toBe('dark');
    } finally {
      restore();
    }
  });
});

describe('terminal theme input parsing & live tracking', () => {
  it('recognizes terminal theme reports as change notifications', () => {
    expect(hasTerminalThemeReport(TERMINAL_THEME_DARK)).toBe(true);
    expect(hasTerminalThemeReport(TERMINAL_THEME_LIGHT)).toBe(true);
    expect(hasTerminalThemeReport(`x${TERMINAL_THEME_LIGHT}y`)).toBe(true);
    expect(hasTerminalThemeReport('x')).toBe(false);
  });

  it('strips coalesced CSI 997 reports and forwards resolved scheme without dropping text', () => {
    const onTheme = vi.fn();

    expect(handleTerminalThemeInput(TERMINAL_THEME_DARK, onTheme)).toEqual({ consume: true });
    expect(onTheme).toHaveBeenLastCalledWith('dark');

    expect(handleTerminalThemeInput(`a${TERMINAL_THEME_LIGHT}b`, onTheme)).toEqual({
      data: 'ab',
    });
    expect(onTheme).toHaveBeenLastCalledWith('light');
  });

  it('consumes OSC 10 & OSC 11 reports in rgb:/#hex formats and combines fg+bg in the same chunk', () => {
    const onTheme = vi.fn();

    expect(handleTerminalThemeInput(DARK_OSC11_REPORT, onTheme)).toEqual({ consume: true });
    expect(onTheme).toHaveBeenLastCalledWith('dark');

    expect(handleTerminalThemeInput(LIGHT_OSC11_REPORT, onTheme)).toEqual({ consume: true });
    expect(onTheme).toHaveBeenLastCalledWith('light');

    expect(handleTerminalThemeInput(DARK_OSC10_REPORT, onTheme)).toEqual({ consume: true });
    expect(onTheme).toHaveBeenLastCalledWith('light');

    expect(handleTerminalThemeInput(LIGHT_OSC10_REPORT, onTheme)).toEqual({ consume: true });
    expect(onTheme).toHaveBeenLastCalledWith('dark');

    // Combined mid-gray bg (#808080) + bright fg (#ffffff) in one chunk -> dark
    expect(
      handleTerminalThemeInput('a\u001B]10;#ffffff\u0007\u001B]11;#808080\u001B\\b', onTheme),
    ).toEqual({ data: 'ab' });
    expect(onTheme).toHaveBeenLastCalledWith('dark');

    expect(handleTerminalThemeInput('x', onTheme)).toBeUndefined();
    expect(handleTerminalThemeInput(']', onTheme)).toBeUndefined();
  });

  it('accumulates fragmented OSC 10 & OSC 11 reports including back-to-back splits', () => {
    const onTheme = vi.fn();
    const inputState = createTerminalThemeInputState();

    expect(handleTerminalThemeInput('\u001B]10;rgb:eeee/ee', onTheme, inputState)).toEqual({
      consume: true,
    });
    expect(onTheme).not.toHaveBeenCalled();

    // Completes OSC 10 and immediately begins fragmented OSC 11
    expect(handleTerminalThemeInput('ee/eeee\u0007\u001B]11;#262', onTheme, inputState)).toEqual({
      consume: true,
    });
    expect(onTheme).toHaveBeenLastCalledWith('dark');
    expect(inputState.oscBuffer).toBe('\u001B]11;#262');

    expect(handleTerminalThemeInput('626\u001B\\x', onTheme, inputState)).toEqual({ data: 'x' });
    expect(onTheme).toHaveBeenLastCalledWith('dark');
    expect(inputState.oscBuffer).toBe('');
  });

  it('never strips or buffers inside bracketed paste and never swallows non-color ]10;? or mismatched keys', () => {
    const onTheme = vi.fn();
    const inputState = createTerminalThemeInputState();

    // Whole bracketed paste containing literal ]10;? passes through verbatim
    const pastePayload = "\u001B[200~printf '\\e]10;?\\a'\u001B[201~";
    expect(handleTerminalThemeInput(pastePayload, onTheme, inputState)).toBeUndefined();
    expect(inputState.oscBuffer).toBe('');
    expect(inputState.inBracketedPaste).toBe(false);

    // Subsequent keys are never swallowed
    expect(handleTerminalThemeInput('next\r', onTheme, inputState)).toBeUndefined();

    // Split bracketed paste across chunks containing even a valid-looking OSC 11 string passes through untouched
    expect(handleTerminalThemeInput('\u001B[200~echo \u001B]11;#262626\u0007', onTheme, inputState)).toBeUndefined();
    expect(inputState.inBracketedPaste).toBe(true);
    expect(handleTerminalThemeInput(' done\u001B[201~', onTheme, inputState)).toBeUndefined();
    expect(inputState.inBracketedPaste).toBe(false);
    expect(onTheme).not.toHaveBeenCalled();

    // Bare ]10;? outside paste is never buffered
    expect(handleTerminalThemeInput(']10;?', onTheme, inputState)).toBeUndefined();
    expect(inputState.oscBuffer).toBe('');

    // Truncated ESC-led partial color prefix followed by an ordinary key drops the dead escape prefix so the key arrives standalone
    expect(handleTerminalThemeInput('\u001B]11;#262', onTheme, inputState)).toEqual({
      consume: true,
    });
    expect(handleTerminalThemeInput('z', onTheme, inputState)).toEqual({
      data: 'z',
    });
    expect(inputState.oscBuffer).toBe('');
    expect(handleTerminalThemeInput(' next', onTheme, inputState)).toBeUndefined();

    // Non-ESC literal prefix followed by a non-hex character preserves all typed characters
    expect(handleTerminalThemeInput(']11;#262', onTheme, inputState)).toEqual({
      consume: true,
    });
    expect(handleTerminalThemeInput('z', onTheme, inputState)).toEqual({
      data: ']11;#262z',
    });
    expect(inputState.oscBuffer).toBe('');
  });

  it('tracks Mode 2031 notifications and debounced resize re-probes on real TuiMainScreen', async () => {
    vi.useFakeTimers();
    const terminal = new MockTerminal();
    const ui = new TuiMainScreen(terminal);
    const onTheme = vi.fn();
    let autoEnabled = true;

    ui.start();
    const tracker = installTerminalThemeTracking(ui, onTheme, {
      shouldAutoDetect: () => autoEnabled,
      reprobeDebounceMs: 150,
      queryTimeoutMs: 250,
      settleGraceMs: 40,
    });

    try {
      expect(terminal.writes).toContain(ENABLE_TERMINAL_THEME_REPORTING);

      // Mode 2031 notification reaches onTheme via pi-tui's onTerminalColorSchemeChange
      terminal.sendInput(TERMINAL_THEME_LIGHT);
      expect(onTheme).toHaveBeenLastCalledWith('light');

      // Rapid resize bursts coalesce into a single debounced OSC 10 + OSC 11 probe
      terminal.writes.length = 0;
      terminal.sendResize();
      vi.advanceTimersByTime(50);
      terminal.sendResize();
      vi.advanceTimersByTime(149);
      expect(terminal.writes).toEqual([]);

      vi.advanceTimersByTime(1);
      expect(terminal.writes.filter((w) => w === OSC10_QUERY)).toHaveLength(1);
      expect(terminal.writes.filter((w) => w === OSC11_QUERY)).toHaveLength(1);

      terminal.sendInput('\u001B]10;#bcbcbc\u0007');
      terminal.sendInput('\u001B]11;#262626\u0007');
      await vi.advanceTimersByTimeAsync(0);
      expect(onTheme).toHaveBeenLastCalledWith('dark');

      // Explicit theme preference disables both Mode 2031 and re-probe writes
      autoEnabled = false;
      onTheme.mockClear();
      terminal.writes.length = 0;
      terminal.sendInput(TERMINAL_THEME_LIGHT);
      tracker.scheduleReprobe();
      vi.advanceTimersByTime(300);
      expect(onTheme).not.toHaveBeenCalled();
      expect(terminal.writes).toEqual([]);
    } finally {
      tracker.dispose();
      expect(terminal.writes).toContain(DISABLE_TERMINAL_THEME_REPORTING);
      ui.stop();
    }
  });

  it('resolves live terminal theme via OSC 10/11, then DSR 996, then COLORFGBG, then dark', async () => {
    vi.useFakeTimers();
    const terminal = new MockTerminal();
    const ui = new TuiMainScreen(terminal);
    ui.start();

    try {
      // 1. Live OSC 10 + OSC 11 wins
      const livePromise = resolveLiveTerminalTheme(ui, { timeoutMs: 200, settleGraceMs: 40 });
      terminal.sendInput('\u001B]10;#111111\u0007');
      terminal.sendInput('\u001B]11;#808080\u0007');
      await expect(livePromise).resolves.toBe('light');

      // 2. No OSC 10/11 reply -> falls back to DSR CSI ? 996 n
      const dsrPromise = resolveLiveTerminalTheme(ui, { timeoutMs: 100, settleGraceMs: 20 });
      await vi.advanceTimersByTimeAsync(100);
      terminal.sendInput(TERMINAL_THEME_LIGHT);
      await expect(dsrPromise).resolves.toBe('light');

      // 3. No OSC / DSR reply -> falls back to COLORFGBG
      const envPromise = resolveLiveTerminalTheme(ui, {
        timeoutMs: 50,
        settleGraceMs: 20,
        colorFgBg: '0;15',
      });
      await vi.advanceTimersByTimeAsync(120);
      await expect(envPromise).resolves.toBe('light');

      // 4. Nothing available -> falls back to dark
      const defaultPromise = resolveLiveTerminalTheme(ui, {
        timeoutMs: 50,
        settleGraceMs: 20,
        colorFgBg: '',
      });
      await vi.advanceTimersByTimeAsync(120);
      await expect(defaultPromise).resolves.toBe('dark');

      // 5. Stopping UI during live probe must NOT fall through and write CSI ? 996 n
      terminal.writes.length = 0;
      let started = true;
      const stoppedPromise = resolveLiveTerminalTheme(ui, {
        timeoutMs: 250,
        settleGraceMs: 40,
        isActive: () => started,
      });
      expect(terminal.writes).toContain(OSC10_QUERY);
      expect(terminal.writes).toContain(OSC11_QUERY);
      terminal.writes.length = 0;
      started = false;
      ui.stop();
      await expect(stoppedPromise).resolves.toBe('dark');
      expect(terminal.writes).not.toContain(QUERY_TERMINAL_THEME);
    } finally {
      ui.stop();
    }
  });
});

describe('ScreenController theme & resize proxy forwarding', () => {
  it('preserves Mode 2031 notifications, listeners, and OSC 10/11 queries across main/alt switches', async () => {
    const terminal = new MockTerminal();
    const controller = new ScreenController({
      terminal,
      initialMode: 'main',
      savedMousePreference: false,
      containers: {
        breadcrumbContainer: new Container(),
        transcriptContainer: new Container(),
        activityContainer: new Container(),
        todoPanelContainer: new Container(),
        queueContainer: new Container(),
        btwPanelContainer: new Container(),
        editorContainer: new Container(),
      },
    });

    const schemes: string[] = [];
    let resizes = 0;
    const disposeScheme = controller.ui.onTerminalColorSchemeChange((s) => schemes.push(s));
    const disposeResize = controller.ui.onTerminalResize(() => {
      resizes += 1;
    });

    controller.ui.start();
    controller.ui.setTerminalColorSchemeNotifications(true);
    expect(terminal.writes).toContain(ENABLE_TERMINAL_THEME_REPORTING);

    terminal.writes.length = 0;
    const switchedToAlt = await controller.switchScreen('alt');
    expect(switchedToAlt.switched).toBe(true);
    // Old renderer disabled Mode 2031 on stop and new renderer re-enabled it on swap.
    expect(terminal.writes).toContain(DISABLE_TERMINAL_THEME_REPORTING);
    expect(terminal.writes).toContain(ENABLE_TERMINAL_THEME_REPORTING);

    // Listeners survived the renderer swap
    terminal.sendInput(TERMINAL_THEME_LIGHT);
    terminal.sendResize();
    expect(schemes).toEqual(['light']);
    expect(resizes).toBe(1);

    // OSC 10, OSC 11, and DSR queries forward cleanly on the new alt renderer
    const fgQuery = controller.ui.queryTerminalForegroundColor({ timeoutMs: 500 });
    const bgQuery = controller.ui.queryTerminalBackgroundColor({ timeoutMs: 500 });
    const schemeQuery = controller.ui.queryTerminalColorScheme({ timeoutMs: 500 });
    terminal.sendInput('\u001B]10;#eeeeee\u0007');
    terminal.sendInput('\u001B]11;#262626\u0007');
    terminal.sendInput(TERMINAL_THEME_DARK);

    await expect(fgQuery).resolves.toEqual({ r: 238, g: 238, b: 238 });
    await expect(bgQuery).resolves.toEqual({ r: 38, g: 38, b: 38 });
    await expect(schemeQuery).resolves.toBe('dark');

    // Disposing listeners after a renderer swap removes them from the active renderer
    disposeScheme();
    disposeResize();
    schemes.length = 0;
    terminal.sendInput(TERMINAL_THEME_LIGHT);
    terminal.sendResize();
    expect(schemes).toEqual([]);
    expect(resizes).toBe(1);

    controller.ui.stop();
  });
});

describe('DaemonTUI live auto-theme switching', () => {
  async function startMockDaemonTui(theme: 'auto' | 'dark' | 'light' = 'auto') {
    const home = mkdtempSync(join(tmpdir(), 'kiki-live-theme-'));
    temporaryHomes.push(home);
    vi.stubEnv('KIKI_HOME', home);

    const terminal = new MockTerminal();
    const tui = new DaemonTUI(
      { url: 'http://127.0.0.1:57580', token: 'secret' },
      {
        cliOptions: {
          continue: false,
          yolo: false,
          auto: false,
          plan: false,
          agentFiles: [],
          skillsDirs: [],
        },
        tuiConfig: { ...DEFAULT_TUI_CONFIG, theme },
        version: '1.0.0',
        workDir: home,
      },
      terminal,
    );
    activeTuis.push(tui);

    const internal = tui as unknown as {
      client: {
        klient: { events: { on: () => { ready: Promise<void>; dispose: () => void } } };
        close: () => Promise<void>;
      };
      programStatus: { start: () => void; dispose: () => Promise<void> };
      refreshAgentCommands: () => Promise<void>;
      initializeSession: () => Promise<void>;
      applyTheme: (name: string, persist?: boolean) => Promise<void>;
      showThemePicker: () => void;
    };
    internal.client.klient = {
      events: {
        on: () => ({ ready: Promise.resolve(), dispose: vi.fn() }),
      },
    };
    internal.client.close = vi.fn(async () => {});
    internal.programStatus.start = vi.fn();
    internal.programStatus.dispose = vi.fn(async () => {});
    internal.refreshAgentCommands = vi.fn(async () => {});
    internal.initializeSession = vi.fn(async () => {});

    await tui.start();
    return { tui, terminal, internal };
  }

  it('switches live on Mode 2031, Focus-In, and resize without redundant redraws or editor leakage', async () => {
    vi.useFakeTimers();
    currentTheme.setPalette(darkColors);
    const { tui, terminal } = await startMockDaemonTui('auto');
    const invalidateSpy = vi.spyOn(tui.state.ui, 'invalidate');
    const renderSpy = vi.spyOn(tui.state.ui, 'requestRender');

    // Mode 2031 light notification switches immediately
    terminal.sendInput(TERMINAL_THEME_LIGHT);
    expect(currentTheme.palette).toBe(lightColors);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(renderSpy).toHaveBeenCalledWith(true);

    // Repeating same scheme does not trigger a redundant full redraw
    invalidateSpy.mockClear();
    renderSpy.mockClear();
    terminal.sendInput(TERMINAL_THEME_LIGHT);
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(renderSpy).not.toHaveBeenCalled();

    // Focus-In triggers debounced OSC 10 + OSC 11 re-probe (Apprentice #262626 dark)
    terminal.writes.length = 0;
    terminal.sendInput(TERMINAL_FOCUS_IN);
    vi.advanceTimersByTime(150);
    expect(terminal.writes).toContain(OSC10_QUERY);
    expect(terminal.writes).toContain(OSC11_QUERY);

    terminal.sendInput('\u001B]10;#bcbcbc\u0007');
    terminal.sendInput('\u001B]11;#262626\u0007');
    await vi.advanceTimersByTimeAsync(0);
    expect(currentTheme.palette).toBe(darkColors);
    expect(tui.state.editor.getText()).toBe('');

    // Resize triggers debounced OSC 10 + OSC 11 re-probe back to light (mid-gray tiebreak)
    terminal.writes.length = 0;
    terminal.sendResize();
    vi.advanceTimersByTime(150);
    expect(terminal.writes).toContain(OSC10_QUERY);
    expect(terminal.writes).toContain(OSC11_QUERY);
    terminal.sendInput('\u001B]10;#111111\u001B\\');
    terminal.sendInput('\u001B]11;#808080\u001B\\');
    await vi.advanceTimersByTimeAsync(0);
    expect(currentTheme.palette).toBe(lightColors);
    expect(tui.state.editor.getText()).toBe('');

    // Dispose cleanly disables Mode 2031
    terminal.writes.length = 0;
    await tui.close();
    expect(terminal.writes).toContain(DISABLE_TERMINAL_THEME_REPORTING);
  });

  it('probes live terminal on /theme auto and never overrides explicit theme choices', async () => {
    vi.useFakeTimers();
    currentTheme.setPalette(darkColors);
    const { tui, terminal, internal } = await startMockDaemonTui('dark');

    // Explicit 'dark' ignores Mode 2031, Focus-In, and resize
    terminal.writes.length = 0;
    terminal.sendInput(TERMINAL_THEME_LIGHT);
    terminal.sendInput(TERMINAL_FOCUS_IN);
    terminal.sendResize();
    vi.advanceTimersByTime(250);
    expect(currentTheme.palette).toBe(darkColors);
    expect(terminal.writes).not.toContain(OSC10_QUERY);
    expect(terminal.writes).not.toContain(OSC11_QUERY);

    // Switching to `/theme auto` probes the live terminal via OSC 10 + OSC 11
    const applyPromise = internal.applyTheme('auto', false);
    expect(terminal.writes).toContain(OSC10_QUERY);
    expect(terminal.writes).toContain(OSC11_QUERY);
    terminal.sendInput('\u001B]10;#111111\u0007');
    terminal.sendInput('\u001B]11;#ffffff\u0007');
    await applyPromise;

    expect(tui.state.appState.theme).toBe('auto');
    expect(currentTheme.palette).toBe(lightColors);

    // Switching back to explicit 'light' blocks subsequent auto updates
    await internal.applyTheme('light', false);
    terminal.sendInput(TERMINAL_THEME_DARK);
    expect(currentTheme.palette).toBe(lightColors);
    expect(tui.state.appState.theme).toBe('light');

    // Theme selector preview of 'auto' probes live terminal colors instead of falling back blindly
    terminal.writes.length = 0;
    internal.showThemePicker();
    // Initial selection is 'light' (index 2); move up twice to highlight 'auto' (index 0)
    terminal.sendInput('\u001B[A');
    terminal.sendInput('\u001B[A');
    expect(terminal.writes).toContain(OSC10_QUERY);
    expect(terminal.writes).toContain(OSC11_QUERY);
    terminal.sendInput('\u001B]10;#eeeeee\u0007');
    terminal.sendInput('\u001B]11;#262626\u0007');
    await vi.advanceTimersByTimeAsync(0);
    expect(currentTheme.palette).toBe(darkColors);

    // Cancelling picker restores original explicit 'light' palette
    terminal.sendInput('\u001B');
    expect(currentTheme.palette).toBe(lightColors);
    expect(tui.state.appState.theme).toBe('light');
  });

  it('prevents stale /theme auto from overwriting newer explicit /theme light, open ThemeSelector, or writing DSR after ui.stop', async () => {
    vi.useFakeTimers();
    currentTheme.setPalette(darkColors);
    const { tui, terminal, internal } = await startMockDaemonTui('dark');
    const persistSpy = vi.spyOn(
      tui as unknown as { persistTuiConfigPatch: (patch: { theme: string }) => void },
      'persistTuiConfigPatch',
    );

    // 1. Start `/theme auto` (in-flight live probe), then supersede with `/theme light`
    const staleAutoPromise = internal.applyTheme('auto', true);
    await internal.applyTheme('light', true);
    expect(tui.state.appState.theme).toBe('light');
    expect(currentTheme.palette).toBe(lightColors);
    expect(persistSpy).toHaveBeenCalledTimes(1);
    expect(persistSpy).toHaveBeenLastCalledWith({ theme: 'light' });

    // Stale probe finishes returning dark — must NOT overwrite palette, appState, or tui.toml
    terminal.sendInput('\u001B]10;#eeeeee\u0007');
    terminal.sendInput('\u001B]11;#262626\u0007');
    await staleAutoPromise;
    expect(tui.state.appState.theme).toBe('light');
    expect(currentTheme.palette).toBe(lightColors);
    expect(persistSpy).toHaveBeenCalledTimes(1);

    // 2. Start `/theme auto`, then open ThemeSelector before probe finishes — picker must not be clobbered
    persistSpy.mockClear();
    const pendingAutoBeforePicker = internal.applyTheme('auto', true);
    internal.showThemePicker();
    terminal.sendInput('\u001B]10;#eeeeee\u0007');
    terminal.sendInput('\u001B]11;#262626\u0007');
    await pendingAutoBeforePicker;
    expect(tui.state.appState.theme).toBe('light');
    expect(currentTheme.palette).toBe(lightColors);
    expect(persistSpy).not.toHaveBeenCalled();
    terminal.sendInput('\u001B'); // close picker

    // 3. Bracketed paste with literal ]10;? reaches editor intact along with subsequent keys
    terminal.sendInput("\u001B[200~printf '\\e]10;?\\a'\u001B[201~");
    terminal.sendInput(' ');
    terminal.sendInput('next');
    expect(tui.state.editor.getText()).toBe("printf '\\e]10;?\\a' next");

    // 4. Stopping UI (like openExternalEditor) during pending /theme auto must NOT write CSI ? 996 n
    terminal.writes.length = 0;
    const autoDuringStop = internal.applyTheme('auto', false);
    expect(terminal.writes).toContain(OSC10_QUERY);
    terminal.writes.length = 0;
    tui.state.ui.stop({ preserveScreen: true });
    await autoDuringStop;
    expect(terminal.writes).not.toContain(QUERY_TERMINAL_THEME);
  });
});

describe('ColorPalette warning token', () => {
  it('has a defined warning color in both themes', () => {
    expect(darkColors.warning).toBeTruthy();
    expect(lightColors.warning).toBeTruthy();
    expect(darkColors.warning).not.toBe(lightColors.warning);
  });

  it('resolves the correct palette by theme name', () => {
    expect(getBuiltInPalette('dark')).toBe(darkColors);
    expect(getBuiltInPalette('light')).toBe(lightColors);
  });
});
