import { parseSgrMouse } from '@kiki/pi-tui';
import chalk from 'chalk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FooterComponent } from '#/tui/components/chrome/footer';
import { setRainbowDance, type RainbowDanceController } from '#/tui/easter-eggs/dance';
import { currentTheme, darkColors, lightColors } from '#/tui/theme';
import type { ModelAlias } from '@kiki/node-sdk';
import type { AppState } from '#/tui/types';

vi.mock('node:os', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:os')>(),
  homedir: () => 'C:\\Users\\example',
}));

const TRUECOLOR_PATTERN = /\[38;2;(\d+);(\d+);(\d+)m/g;

function truecolorCodes(text: string): Set<string> {
  const codes = new Set<string>();
  for (const match of text.matchAll(TRUECOLOR_PATTERN)) {
    codes.add(`${match[1]},${match[2]},${match[3]}`);
  }
  return codes;
}

// Dark dance colors the footer never uses outside of /dance.
const RAINBOW_CYAN = '91,192,190';
const RAINBOW_GREEN = '78,200,126';

function setDanceView(colored: boolean, phase: number): void {
  const dance: RainbowDanceController = {
    colored,
    phase,
    start: () => {},
    stop: () => {},
    dispose: () => {},
  };
  setRainbowDance(dance);
}

const appState: AppState = {
  version: '1.2.3',
  workDir: '/tmp/project',
  additionalDirs: [],
  sessionId: 'ses-1',
  sessionTitle: null,
  model: 'kimi-k2',
  permissionMode: 'manual',
  thinkingEffort: 'off',
  contextUsage: 0,
  contextTokens: 0,
  maxContextTokens: 0,
  isCompacting: false,
  isReplaying: false,
  streamingPhase: 'idle',
  streamingStartTime: 0,
  stepRetry: null,
  planMode: false,
  inputMode: 'prompt',
  theme: 'dark',
  editorCommand: null,
  notifications: { enabled: true, condition: 'unfocused' },
  availableModels: {},
  availableProviders: {},
  mcpServersSummary: null,
};

describe('FooterComponent', () => {
  it.each([
    ['C:\\Users\\example', '~'],
    ['C:\\Users\\example\\repo', '~\\repo'],
    ['C:/Users/example/repo', '~/repo'],
    ['C:\\Users\\example/repo', '~/repo'],
    ['C:\\Users\\example-backup\\repo', '…/Users/example-backup/repo'],
    ['C:/Users/examplex/repo', '…/Users/examplex/repo'],
    ['C:\\other\\one\\two\\three', '…/one/two/three'],
  ])('aliases home with separator boundaries and preserves the last three directories (%s)', (workDir, expected) => {
    const footer = new FooterComponent({ ...appState, workDir, statusLine: { items: ['cwd'], command: null } });
    try {
      const output = footer.render(120).join('\n');
      expect(output).toContain(expected);
      if (workDir.includes('example-backup') || workDir.includes('examplex')) expect(output).not.toContain('~');
    } finally {
      footer.dispose();
    }
  });

  const previousChalkLevel = chalk.level;

  beforeEach(() => {
    chalk.level = 3;
  });

  afterEach(() => {
    chalk.level = previousChalkLevel;
    setRainbowDance(undefined);
  });

  it('paints the model name in rainbow while colored', () => {
    setDanceView(true, 0);
    const footer = new FooterComponent(appState);

    const codes = truecolorCodes(footer.render(120).join('\n'));

    // "kimi-k2" spreads across the palette, pulling in colors the footer
    // never renders on its own.
    expect(codes.has(RAINBOW_CYAN)).toBe(true);
    expect(codes.has(RAINBOW_GREEN)).toBe(true);
  });

  it('renders the model name in its normal color when not dancing', () => {
    const footer = new FooterComponent(appState);

    const codes = truecolorCodes(footer.render(120).join('\n'));

    expect(codes.has(RAINBOW_CYAN)).toBe(false);
    expect(codes.has(RAINBOW_GREEN)).toBe(false);
  });

  it('repaints from the active palette on the next render (no setColors needed)', () => {
    const footer = new FooterComponent(appState);
    const before = footer.render(120).join('\n');

    currentTheme.setPalette(lightColors);
    try {
      const after = footer.render(120).join('\n');
      // Reads currentTheme live, so a palette swap changes the emitted colours.
      expect(after).not.toBe(before);
    } finally {
      currentTheme.setPalette(darkColors);
    }
  });

  it('shows the effort for an effort-capable model', () => {
    const effortModel: ModelAlias = {
      provider: 'managed:kimi-code',
      model: 'kimi-k2',
      maxContextSize: 262144,
      supportEfforts: ['low', 'high', 'max'],
      defaultEffort: 'high',
    };
    const state: AppState = {
      ...appState,
      thinkingEffort: 'max',
      availableModels: { 'kimi-k2': effortModel },
    };
    const footer = new FooterComponent(state);

    expect(footer.render(120).join('\n')).toContain('thinking: max');
  });

  it('does not show the effort for a legacy boolean model', () => {
    const plainModel: ModelAlias = {
      provider: 'managed:kimi-code',
      model: 'kimi-k2',
      maxContextSize: 262144,
      capabilities: ['thinking'],
    };
    const state: AppState = {
      ...appState,
      thinkingEffort: 'high',
      availableModels: { 'kimi-k2': plainModel },
    };
    const footer = new FooterComponent(state);
    const rendered = footer.render(120).join('\n');

    expect(rendered).toContain('thinking');
    expect(rendered).not.toContain('thinking:high');
  });
});

describe('FooterComponent overrides', () => {
  it('shows the overridden effort list', () => {
    const effortModelWithOverride: ModelAlias = {
      provider: 'managed:kimi-code',
      model: 'kimi-k2',
      maxContextSize: 262144,
      supportEfforts: ['low', 'high', 'max'],
      defaultEffort: 'max',
      overrides: { supportEfforts: ['low', 'high'], defaultEffort: 'high' },
    };
    const state: AppState = {
      ...appState,
      thinkingEffort: 'high',
      availableModels: { 'kimi-k2': effortModelWithOverride },
    };
    const footer = new FooterComponent(state);

    expect(footer.render(120).join('\n')).toContain('thinking: high');
  });
});

describe('FooterComponent displayName override', () => {
  it('renders the overridden display name', () => {
    const state: AppState = {
      ...appState,
      model: 'kimi-k2',
      availableModels: {
        'kimi-k2': {
          provider: 'managed:kimi-code',
          model: 'kimi-k2',
          maxContextSize: 262144,
          displayName: 'Remote Name',
          overrides: { displayName: 'Custom Name' },
        },
      },
    };
    const footer = new FooterComponent(state);

    expect(footer.render(120).join('\n')).toContain('Custom Name');
    expect(footer.render(120).join('\n')).not.toContain('Remote Name');
  });
});

describe('FooterComponent line-2 hints', () => {
  function stripAnsi(text: string): string {
    return text.replaceAll(/\[[0-9;]*m/g, '');
  }

  it('shows the warning hint on line 2', () => {
    const footer = new FooterComponent(appState);
    footer.setWarningHint('Goal objective is too long');

    const line2 = stripAnsi(footer.render(120)[1] ?? '');

    expect(line2).toContain('Goal objective is too long');
  });

  it('gives the transient hint precedence, then restores the warning hint', () => {
    const footer = new FooterComponent(appState);
    footer.setWarningHint('Goal objective is too long');

    footer.setTransientHint('Press Ctrl+C again to exit');
    expect(stripAnsi(footer.render(120)[1] ?? '')).toContain('Press Ctrl+C again to exit');
    expect(stripAnsi(footer.render(120)[1] ?? '')).not.toContain('Goal objective is too long');

    footer.setTransientHint(null);
    expect(stripAnsi(footer.render(120)[1] ?? '')).toContain('Goal objective is too long');
  });

  it('clears the warning hint with null', () => {
    const footer = new FooterComponent(appState);
    footer.setWarningHint('Goal objective is too long');
    footer.setWarningHint(null);

    expect(stripAnsi(footer.render(120)[1] ?? '')).not.toContain('Goal objective is too long');
  });

  it('keeps the rotating tip stable across time advances until advanceTip() or setTipIndex() is called', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(0);
    try {
      const footer = new FooterComponent({
        ...appState,
        statusLine: { items: ['tips'], command: null },
      });
      footer.setTipIndex(0);
      const initial = stripAnsi(footer.render(200)[0] ?? '').trim();
      expect(initial.length).toBeGreaterThan(0);

      // Simulate mid-typing redraws across multiple 10s intervals: tip must not jump.
      nowSpy.mockReturnValue(10_500);
      expect(stripAnsi(footer.render(200)[0] ?? '').trim()).toBe(initial);
      nowSpy.mockReturnValue(35_000);
      expect(stripAnsi(footer.render(200)[0] ?? '').trim()).toBe(initial);

      // Explicit advanceTip() moves to the next rotation slot, and setTipIndex(0) restores it.
      footer.advanceTip();
      const advanced = stripAnsi(footer.render(200)[0] ?? '').trim();
      expect(advanced).not.toBe(initial);

      footer.setTipIndex(0);
      expect(stripAnsi(footer.render(200)[0] ?? '').trim()).toBe(initial);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps default footer on 1 line across wide and narrow viewports via priority shedding, falling back to 2 lines only with hints', () => {
    const state: AppState = {
      ...appState,
      permissionMode: 'yolo',
      screenMode: 'alt',
      mouse: false,
      contextUsage: 0.58,
      contextTokens: 155_648,
      maxContextTokens: 262_144,
    };
    const footer = new FooterComponent(state);
    footer.setBackgroundCounts({ bashTasks: 1, agentTasks: 2 });
    const actions: string[] = [];
    footer.setOnAction((action) => actions.push(action));

    const wide = footer.render(120).map(stripAnsi);
    expect(wide).toHaveLength(1);
    expect(wide[0]).toContain('kimi-k2');
    expect(wide[0]).toContain('[1 task running]');
    expect(wide[0]).toContain('[2 agents running]');
    expect(wide[0]).toContain('context: 60% (152k/256k)');

    const ctxCol = wide[0]!.indexOf('context:');
    const click = parseSgrMouse(`\u001B[<0;${String(ctxCol + 3)};1M`)!;
    expect(footer.routeMouse(click, 0, ctxCol + 2)).toBe(true);
    expect(actions).toEqual(['usage']);

    // 72 cols stays 1 line with full context by shedding cwd/tips.
    const medium = footer.render(72).map(stripAnsi);
    expect(medium).toHaveLength(1);
    expect(medium[0]).toContain('60%');
    expect(medium[0]).not.toMatch(/\[[^\]]*…/u);

    // 58 cols (mobile) hides [mouse:off], compacts tasks to [1t 2a], keeps ctx 60%, zero broken brackets.
    const mobile = footer.render(58).map(stripAnsi);
    expect(mobile).toHaveLength(1);
    expect(mobile[0]).not.toContain('[mouse:off]');
    expect(mobile[0]).toContain('[1t 2a]');
    expect(mobile[0]).toContain('60%');
    expect(mobile[0]).not.toMatch(/\[[^\]]*…/u);

    // Clicking [1t] vs [2a] inside the compact badge still routes to distinct actions.
    actions.length = 0;
    const tCol = mobile[0]!.indexOf('1t');
    const aCol = mobile[0]!.indexOf('2a');
    expect(footer.routeMouse(parseSgrMouse(`\u001B[<0;${String(tCol + 1)};1M`)!, 0, tCol)).toBe(true);
    expect(footer.routeMouse(parseSgrMouse(`\u001B[<0;${String(aCol + 1)};1M`)!, 0, aCol)).toBe(true);
    expect(actions).toEqual(['tasks', 'agents']);

    // Width where bare `60%` fits with thinking retained while `ctx 60%` would not:
    // `yolo  kimi-k2 thinking  [1t 2a]` (31) + gap (2) + `60%` (3) = 36 cols (`ctx 60%` needs 40).
    const thinkingWithPctFooter = new FooterComponent({
      ...state,
      thinkingEffort: 'on',
    });
    thinkingWithPctFooter.setBackgroundCounts({ bashTasks: 1, agentTasks: 2 });
    const barePctLine = thinkingWithPctFooter.render(38).map(stripAnsi);
    expect(barePctLine).toHaveLength(1);
    expect(barePctLine[0]).toContain('thinking');
    expect(barePctLine[0]).toContain('[1t 2a]');
    expect(barePctLine[0]).toContain('60%');
    expect(barePctLine[0]).not.toContain('ctx 60%');

    // 32 cols sheds tasks rather than chopping mid-bracket and still shows %.
    const ultraNarrow = footer.render(32).map(stripAnsi);
    expect(ultraNarrow).toHaveLength(1);
    expect(ultraNarrow[0]).toContain('60%');
    expect(ultraNarrow[0]).not.toMatch(/\[[^\]]*…/u);

    // Active transient hint still uses line 2 cleanly.
    footer.setTransientHint('Press Ctrl+C again to exit');
    const withHint = footer.render(80).map(stripAnsi);
    expect(withHint).toHaveLength(2);
    expect(withHint[1]).toContain('Press Ctrl+C again to exit');
    expect(withHint[1]).toContain('context: 60% (152k/256k)');
  });
});
