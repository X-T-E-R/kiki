// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeFact, NativeServerToolUsage } from '@kiki/transcript';
import { createViewState, type AssistantBlock, type SessionViewState } from '@kiki/session-core/session';

import { I18nProvider } from '../../i18n';
import { Transcript } from '../Transcript';
import { NativeFactsRow, safeExternalHref, sourceHostname } from './NativeFactsRow';

const containers: HTMLDivElement[] = [];
const roots: Root[] = [];

beforeAll(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute('data-transcript-scroll')) return 480;
      return 96;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute('data-transcript-scroll')) return 760;
      return 400;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.hasAttribute('data-transcript-scroll')) return 480;
      return 96;
    },
  });
});

beforeEach(() => {
  localStorage.clear();
});

afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  for (const container of containers.splice(0)) container.remove();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

async function renderRow(
  props: {
    facts?: readonly NativeFact[];
    usage?: NativeServerToolUsage;
    streaming?: boolean;
  },
  locale: 'zh' | 'en' = 'zh',
): Promise<HTMLDivElement> {
  localStorage.setItem('kiki.locale', locale);
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <I18nProvider>
        <NativeFactsRow {...props} />
      </I18nProvider>,
    );
  });
  return container;
}

describe('NativeFactsRow helpers', () => {
  it('accepts only http/https external URLs and extracts clean hostnames', () => {
    expect(safeExternalHref('https://www.example.com/docs?q=1')).toBe('https://www.example.com/docs?q=1');
    expect(safeExternalHref('http://example.test/page')).toBe('http://example.test/page');
    expect(safeExternalHref('javascript:alert(1)')).toBeUndefined();
    expect(safeExternalHref('data:text/html,<b>hi</b>')).toBeUndefined();
    expect(sourceHostname('https://www.docs.example.test/api')).toBe('docs.example.test');
  });
});

describe('NativeFactsRow', () => {
  it('renders nothing when neither facts nor positive usage counts exist', async () => {
    const empty = await renderRow({ facts: [], usage: { webSearchCalls: 0 } });
    expect(empty.querySelector('[data-native-facts-row]')).toBeNull();
  });

  it('defaults to a collapsed single-line summary and expands search sources + code execution details', async () => {
    const facts: NativeFact[] = [
      {
        id: 'ws_1',
        protocol: 'openai_responses',
        category: 'web',
        toolName: 'web_search',
        status: 'completed',
        query: 'Kiki native tools spec',
        sources: [
          {
            title: 'Responses API Tools Guide',
            url: 'https://platform.openai.com/docs/guides/tools',
            snippet: 'Built-in server-side web search and code interpreter.',
          },
          {
            title: 'Unsafe Link Should Not Be Anchor',
            url: 'javascript:alert(1)',
            snippet: 'Must render as plain text only.',
          },
        ],
      },
      {
        id: 'ci_1',
        protocol: 'openai_responses',
        category: 'code',
        toolName: 'code_interpreter',
        status: 'completed',
        codeExecution: {
          language: 'python',
          code: 'print(6 * 7)',
          stdout: '42\n',
          outcome: 'OK',
        },
      },
    ];
    const usage: NativeServerToolUsage = {
      webSearchCalls: 1,
      codeExecutionCalls: 1,
    };

    const container = await renderRow({ facts, usage }, 'zh');
    const row = container.querySelector('[data-native-facts-row]');
    expect(row).not.toBeNull();
    expect(row?.getAttribute('data-expanded')).toBe('false');
    expect(container.querySelector('[data-native-facts-body]')).toBeNull();

    // Summary shows combined facts without fabricating cost figures.
    expect(row?.textContent).toContain('服务端工具');
    expect(row?.textContent).toContain('上游搜索');
    expect(row?.textContent).toContain('2 条来源');
    expect(row?.textContent).toContain('上游代码执行');
    expect(row?.textContent).not.toContain('$');

    // Expand row.
    const toggle = container.querySelector<HTMLButtonElement>('[data-native-facts-toggle]');
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle!.click();
    });

    expect(row?.getAttribute('data-expanded')).toBe('true');
    const body = container.querySelector('[data-native-facts-body]');
    expect(body).not.toBeNull();
    expect(body?.textContent).toContain('web_search');
    expect(body?.textContent).toContain('Kiki native tools spec');
    expect(body?.textContent).toContain('platform.openai.com');
    expect(body?.textContent).toContain('Built-in server-side web search and code interpreter.');

    // Only the safe HTTPS link renders as an anchor; javascript: URL renders as plain text.
    const links = [...body!.querySelectorAll<HTMLAnchorElement>('[data-native-source-link]')];
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute('href')).toBe('https://platform.openai.com/docs/guides/tools');
    expect(links[0]?.getAttribute('rel')).toContain('noopener');
    expect(body?.textContent).toContain('Unsafe Link Should Not Be Anchor');
    expect(body?.querySelector('a[href^="javascript:"]')).toBeNull();

    // Code execution details render language, code, stdout, and outcome.
    const codeSection = body?.querySelector('[data-native-fact-code]');
    expect(codeSection?.textContent).toContain('python');
    expect(codeSection?.textContent).toContain('print(6 * 7)');
    expect(codeSection?.textContent).toContain('42');
    expect(codeSection?.textContent).toContain('OK');
  });

  it('renders English copy for single-category media fact without duplicating image elements', async () => {
    const facts: NativeFact[] = [
      {
        id: 'img_1',
        protocol: 'openai_responses',
        category: 'media',
        toolName: 'image_generation',
        status: 'completed',
        fileIds: ['att-img-1'],
        summary: 'Generated diagram',
      },
    ];
    const container = await renderRow({ facts, usage: { imageGenerationCalls: 1 } }, 'en');
    expect(container.textContent).toContain('Server image');
    expect(container.textContent).toContain('1 image');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-facts-toggle]')?.click();
    });
    expect(container.querySelectorAll('img')).toHaveLength(0);
    expect(container.textContent).toContain('image_generation');
    expect(container.textContent).toContain('Generated diagram');
  });

  it('renders failed status badge and stderr cleanly without hiding errors', async () => {
    const facts: NativeFact[] = [
      {
        id: 'ce_err',
        protocol: 'anthropic',
        category: 'code',
        toolName: 'code_execution_20250522',
        status: 'failed',
        codeExecution: {
          language: 'bash',
          stderr: 'ZeroDivisionError',
          outcome: 'FAILED',
        },
      },
    ];
    const container = await renderRow({ facts }, 'zh');
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-facts-toggle]')?.click();
    });
    expect(container.textContent).toContain('失败');
    expect(container.textContent).toContain('ZeroDivisionError');
  });

  it('renders nativeFacts inside real Transcript AssistantMessage without duplicating generated media', async () => {
    localStorage.setItem('kiki.locale', 'zh');
    const block: AssistantBlock = {
      kind: 'assistant',
      id: 'asst-native-1',
      turnId: 'turn-1',
      text: '这是结合搜索与生图后的最终答复。',
      streaming: false,
      createdAt: '2026-12-25T10:00:00.000Z',
      media: [
        {
          kind: 'image',
          url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          mime: 'image/png',
          name: 'diagram.png',
        },
      ],
      nativeFacts: [
        {
          id: 'ws_tx',
          protocol: 'openai_responses',
          category: 'web',
          toolName: 'web_search',
          status: 'completed',
          query: 'Kiki architecture',
          sources: [
            {
              title: 'Kiki Protocol Docs',
              url: 'https://docs.example.test/kiki/native-tools',
              snippet: 'Layered provider and model native tool slots.',
            },
          ],
        },
        {
          id: 'ig_tx',
          protocol: 'openai_responses',
          category: 'media',
          toolName: 'image_generation',
          status: 'completed',
          fileIds: ['att-diagram-1'],
        },
      ],
      serverToolUsage: {
        webSearchCalls: 1,
        imageGenerationCalls: 1,
      },
    };
    const state: SessionViewState = {
      ...createViewState('session-native-test'),
      loaded: true,
      transcriptReady: true,
      blocks: [block],
    };

    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <I18nProvider>
          <MemoryRouter>
            <Transcript
              state={state}
              onLoadOlder={() => Promise.resolve(false)}
              onResolveApproval={async () => {}}
              onAnswerQuestion={async () => {}}
              onDismissQuestion={async () => {}}
            />
          </MemoryRouter>
        </I18nProvider>,
      );
    });

    // DedupedAssistantMedia renders the generated image once; NativeFactsRow starts collapsed.
    expect(container.querySelectorAll('img')).toHaveLength(1);
    const nativeRow = container.querySelector('[data-native-facts-row]');
    expect(nativeRow).not.toBeNull();
    expect(nativeRow?.getAttribute('data-expanded')).toBe('false');
    expect(nativeRow?.textContent).toContain('上游搜索 1 条来源');
    expect(nativeRow?.textContent).toContain('上游生图 1 张');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-native-facts-toggle]')?.click();
    });

    // Expanding shows citations while keeping total image count at 1 (no duplicate gallery).
    expect(nativeRow?.getAttribute('data-expanded')).toBe('true');
    expect(container.querySelectorAll('img')).toHaveLength(1);
    const link = container.querySelector<HTMLAnchorElement>('[data-native-source-link]');
    expect(link?.getAttribute('href')).toBe('https://docs.example.test/kiki/native-tools');
  });
});
