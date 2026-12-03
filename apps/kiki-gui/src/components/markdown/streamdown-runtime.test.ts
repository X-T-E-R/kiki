// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.resetModules();
  vi.doUnmock('streamdown');
  vi.doUnmock('@streamdown/cjk');
  vi.doUnmock('@streamdown/code');
});

describe('streamdown dynamic import retry', () => {
  it('clears the cached promise on streamdown-runtime import failure so subsequent calls retry and succeed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let shouldFail = true;
    const fakeStreamdown = {
      Streamdown: () => null,
      Block: () => null,
      CodeBlock: () => null,
      defaultRemarkPlugins: {},
      defaultRehypePlugins: {},
      parseMarkdownIntoBlocks: (t: string) => [t],
      tableDataToCSV: () => '',
      tableDataToTSV: () => '',
    };
    vi.doMock('streamdown', () => {
      if (shouldFail) throw new Error('chunk load failed');
      return fakeStreamdown;
    });
    vi.doMock('@streamdown/cjk', () => ({ cjk: {} }));

    try {
      vi.resetModules();
      // Module-top test preload runs with shouldFail=true and returns null cleanly.
      const mod = await import('./streamdown-runtime');
      expect(mod.getStreamdownRuntime()).toBeNull();

      // Next call retries and succeeds once the chunk is available.
      shouldFail = false;
      const loaded = await mod.ensureStreamdownRuntime();
      expect(loaded).not.toBeNull();
      expect(loaded?.Streamdown).toBe(fakeStreamdown.Streamdown);
      expect(mod.getStreamdownRuntime()).toBe(loaded);
    } finally {
      warn.mockRestore();
    }
  });

  it('retries @streamdown/code dynamic import after a transient load failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let shouldFail = true;
    const highlightSpy = vi.fn(() => null);
    vi.doMock('@streamdown/code', () => {
      if (shouldFail) throw new Error('shiki chunk failed');
      return {
        createCodePlugin: () => ({
          name: 'shiki',
          type: 'code-highlighter',
          getThemes: () => ['github-light', 'github-dark'],
          getSupportedLanguages: () => ['ts'],
          supportsLanguage: () => true,
          highlight: highlightSpy,
        }),
      };
    });

    try {
      vi.resetModules();
      const { createElement } = await import('react');
      const { act } = await import('react');
      const { createRoot } = await import('react-dom/client');
      const pluginsMod = await import('./streamdown-plugins');

      let pluginConfig: ReturnType<typeof pluginsMod.useStreamdownPlugins> = {};
      function Harness() {
        pluginConfig = pluginsMod.useStreamdownPlugins('```ts\nconst x = 1;\n```');
        return null;
      }

      const container = document.createElement('div');
      const root = createRoot(container);
      await act(async () => { root.render(createElement(Harness)); });
      expect(pluginConfig.code).toBeDefined();

      // First attempt fails transiently and clears cached codeFlight.
      pluginConfig.code!.highlight({ code: 'const x = 1;', language: 'ts' as never, themes: ['github-light', 'github-dark'] }, () => {});
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(highlightSpy).not.toHaveBeenCalled();

      // Second attempt retries and invokes the real highlighter.
      shouldFail = false;
      pluginConfig.code!.highlight({ code: 'const x = 1;', language: 'ts' as never, themes: ['github-light', 'github-dark'] }, () => {});
      await vi.waitFor(() => {
        expect(highlightSpy).toHaveBeenCalledTimes(1);
      });
      await act(async () => { root.unmount(); });
    } finally {
      warn.mockRestore();
    }
  }, 15_000);
});
