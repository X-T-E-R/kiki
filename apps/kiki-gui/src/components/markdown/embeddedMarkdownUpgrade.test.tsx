// @vitest-environment jsdom

import { act, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../../i18n';
import { Markdown } from '../Markdown';
import { parseFenceFilename, parseTolerantUnifiedDiff } from './diffBlock';
import { KikiMathDisplay } from './KikiMathDisplay';
import { MarkdownFullscreenHost } from './MarkdownFullscreenHost';
import { closeMarkdownFullscreen } from './markdownFullscreenStore';
import {
  clampOffset,
  containZoom,
  fitZoom,
  parseSvgSize,
  stepZoom,
  stripSvgMaxWidth,
  zoomAroundPoint,
} from './mermaidView';
import {
  extractCleanTableData,
  formatTableCsv,
  formatTableMarkdown,
  formatTableTsv,
} from './tableExport';

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

function makeRoot(): { root: Root; container: HTMLDivElement } {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  return { root, container };
}

async function renderMd(node: ReactNode): Promise<HTMLDivElement> {
  const { root, container } = makeRoot();
  await act(async () => {
    flushSync(() => {
      root.render(
        <MemoryRouter>
          <I18nProvider>
            {node}
            <MarkdownFullscreenHost />
          </I18nProvider>
        </MemoryRouter>,
      );
    });
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return container;
}

beforeAll(() => {
  localStorage.setItem('kiki.locale', 'en');
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  closeMarkdownFullscreen();
});

afterEach(async () => {
  closeMarkdownFullscreen();
  while (roots.length > 0) {
    const root = roots.pop()!;
    await act(async () => {
      flushSync(() => { root.unmount(); });
    });
    containers.pop()!.remove();
  }
});

afterAll(() => {
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

describe('tableExport clean DOM extraction & Streamdown CSV/TSV reuse', () => {
  it('strips [data-source-ignore], .katex-html, and <mark data-kiki-dom-mark>, preserves <br> and alignment, and prepends UTF-8 BOM on CSV', () => {
    const table = document.createElement('table');
    table.innerHTML = `
      <thead>
        <tr>
          <th data-align="left">Service</th>
          <th data-align="center">Formula</th>
          <th data-align="right">Latency</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td data-align="left"><span class="kiki-md-card-label" data-source-ignore="true">Service</span><mark data-kiki-dom-mark="true">auth\\|gw</mark><br>edge</td>
          <td data-align="center"><span class="katex"><span class="katex-mathml"><math><annotation encoding="application/x-tex">O(n \\log n)</annotation></math></span><span class="katex-html">DUPLICATE</span></span></td>
          <td data-align="right">2,410 ms</td>
        </tr>
      </tbody>
    `;
    const data = extractCleanTableData(table);
    expect(data.headers).toEqual(['Service', 'Formula', 'Latency']);
    expect(data.alignments).toEqual(['left', 'center', 'right']);
    expect(data.rows).toEqual([['auth\\|gw\nedge', 'O(n \\log n)', '2,410 ms']]);

    const md = formatTableMarkdown(data);
    expect(md).toContain('| --- | :---: | ---: |');
    expect(md).toContain('auth\\\\\\|gw<br>edge');
    expect(md).not.toContain('DUPLICATE');

    const csv = formatTableCsv(data);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('"2,410 ms"');
    expect(csv).not.toContain('DUPLICATE');

    const tsv = formatTableTsv(data);
    expect(tsv).toContain('Service\tFormula\tLatency');
    expect(tsv).toContain('2,410 ms');
  });
});

describe('KikiMarkdownTable alignment, bottom micro-strip & portaled fullscreen modal', () => {
  it('stamps data-align, mounts bottom actions with data-source-ignore, and opens portaled Fullscreen Modal with Table <-> Cards toggle', async () => {
    const md = [
      '| ID | Module | Env | Count | Amount | Latency |',
      '| :--- | :--- | :---: | ---: | ---: | ---: |',
      '| 01 | `auth` | prod | 128 | 99.50 | 2,410 ms |',
      '| 02 | `billing` | staging | -7 | -12.50 | 42 ms |',
    ].join('\n');

    const container = await renderMd(<Markdown text={md} mode="static" />);
    const rightHeaders = container.querySelectorAll('th[data-align="right"]');
    expect(rightHeaders).toHaveLength(3);
    const rightCells = container.querySelectorAll('td[data-align="right"]');
    expect(rightCells).toHaveLength(6);

    const actions = container.querySelector('.kiki-md-table-actions');
    expect(actions?.getAttribute('data-source-ignore')).toBe('true');

    const expandBtn = container.querySelector<HTMLButtonElement>('[data-table-expand]');
    expect(expandBtn).not.toBeNull();
    await act(async () => { expandBtn!.click(); });

    // Modal is portaled to document.body outside the inline container.
    expect(container.querySelector('.kiki-md-table-modal')).toBeNull();
    const modal = document.body.querySelector('.kiki-md-table-modal');
    expect(modal).not.toBeNull();
    expect(modal?.textContent).toContain('2 rows × 6 cols');

    const cardsBtn = modal?.querySelector<HTMLButtonElement>('[data-modal-table-mode="cards"]');
    expect(cardsBtn).not.toBeNull();
    await act(async () => { cardsBtn!.click(); });

    const modalBody = modal?.querySelector('.kiki-md-table-modal-body');
    expect(modalBody?.getAttribute('data-view')).toBe('cards');
    const cardLabels = modal?.querySelectorAll('.kiki-md-card-label[data-source-ignore="true"]');
    expect((cardLabels?.length ?? 0)).toBeGreaterThanOrEqual(6);
    // Rich inline JSX (`<code>`) survives Cards mode without React.Children cloning.
    expect(modal?.querySelector('code')?.textContent).toBe('auth');
  });
});

describe('Code metastring header, word-wrap toggle & tolerant unified diff fences', () => {
  it('parses fence metastring filenames and toggles word wrap cleanly', async () => {
    expect(parseFenceFilename('title="src/auth/session.ts"')).toBe('src/auth/session.ts');
    expect(parseFenceFilename('filename=lib/core.rs')).toBe('lib/core.rs');
    expect(parseFenceFilename('src/main.ts#L10-20')).toBe('src/main.ts#L10-20');
    expect(parseFenceFilename('{1-3}')).toBeUndefined();

    const md = '```ts title="src/auth.ts"\nconst token = "abc";\n```';
    const container = await renderMd(<Markdown text={md} mode="static" />);
    const header = container.querySelector('.kiki-cb-header');
    expect(header?.getAttribute('data-source-ignore')).toBe('true');
    expect(header?.getAttribute('data-code-filename')).toBe('src/auth.ts');

    const wrapBtn = container.querySelector<HTMLButtonElement>('[data-code-wrap-toggle]');
    expect(wrapBtn?.getAttribute('aria-pressed')).toBe('false');
    await act(async () => { wrapBtn!.click(); });
    expect(wrapBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('.kiki-cb')?.getAttribute('data-wrap')).toBe('true');
  });

  it('parses headerless LLM diff fences without throwing and computes settled intraline spans', async () => {
    const rawDiff = [
      '@@ -10,2 +10,2 @@',
      '-const timeout = 3000;',
      '+const timeout = 5000;',
      ' export default timeout;',
    ].join('\n');

    const settled = parseTolerantUnifiedDiff(rawDiff, true);
    expect(settled.hasLineNumbers).toBe(true);
    expect(settled.rows[1]?.spans?.some((span) => span.changed && span.text.includes('3000'))).toBe(true);
    expect(settled.rows[2]?.spans?.some((span) => span.changed && span.text.includes('5000'))).toBe(true);

    const streaming = parseTolerantUnifiedDiff(rawDiff, false);
    expect(streaming.rows[1]?.spans).toBeUndefined();

    const container = await renderMd(<Markdown text={`\`\`\`diff\n${rawDiff}\n\`\`\``} mode="static" />);
    expect(container.querySelector('.kiki-cb[data-diff-fence="true"]')).not.toBeNull();
    expect(container.querySelectorAll('.kiki-md-diff-gutters[data-source-ignore="true"]').length).toBeGreaterThan(0);
    expect(container.querySelectorAll('.kiki-md-diff-word').length).toBeGreaterThanOrEqual(2);
  });
});

describe('GFM Alerts, streaming empty-body guard & image gallery / captions', () => {
  it('renders all 5 canonical GFM Alerts with data-source-ignore title rows and guards empty streaming alerts', async () => {
    const md = [
      '> [!NOTE]\n> Note body.',
      '> [!TIP]\n> Tip body.',
      '> [!IMPORTANT]\n> Important body.',
      '> [!WARNING]\n> Warning body.',
      '> [!CAUTION]\n> Caution body.',
    ].join('\n\n');

    const container = await renderMd(<Markdown text={md} mode="static" />);
    for (const kind of ['note', 'tip', 'important', 'warning', 'caution']) {
      const alert = container.querySelector(`blockquote.kiki-md-alert[data-alert="${kind}"]`);
      expect(alert).not.toBeNull();
      expect(alert?.querySelector('.kiki-md-alert-title')?.getAttribute('data-source-ignore')).toBe('true');
    }

    // Streaming empty-body guard: marker with zero body stays a quiet plain quote while streaming.
    const streamingContainer = await renderMd(<Markdown text="> [!WARNING]" streaming />);
    expect(streamingContainer.querySelector('blockquote.kiki-md-alert')).toBeNull();
    expect(streamingContainer.querySelector('blockquote')).not.toBeNull();
  });

  it('renders figcaption only for explicit title (never alt) and stamps multi-image paragraphs', async () => {
    const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jE1cAAAAASUVORK5CYII=';
    const md = [
      `![alt-only](${dataUrl})`,
      '',
      `![alt-ignored](${dataUrl} "Explicit Architecture Caption")`,
      '',
      `![img-1](${dataUrl}) ![img-2](${dataUrl})`,
    ].join('\n');

    const container = await renderMd(<Markdown text={md} mode="static" />);
    const captions = container.querySelectorAll('.kiki-md-figcaption');
    expect(captions).toHaveLength(1);
    expect(captions[0]?.textContent).toBe('Explicit Architecture Caption');
    expect(captions[0]?.getAttribute('data-source-ignore')).toBe('true');

    const gallery = container.querySelector('p[data-image-gallery="true"]');
    expect(gallery).not.toBeNull();
    expect(gallery?.querySelectorAll('img')).toHaveLength(2);
  });
});

describe('mermaidView pure geometry contract', () => {
  it('computes crisp width/contain zoom, pointer-anchored pan, clamped offset, and strips svg max-width', () => {
    expect(fitZoom(1200, 600)).toBe(0.5);
    expect(fitZoom(300, 600)).toBe(1);
    expect(containZoom({ width: 1200, height: 800 }, { width: 600, height: 200 })).toBe(0.25);
    expect(stepZoom(1, 1)).toBe(1.25);
    expect(stepZoom(1, -1)).toBe(0.8);
    expect(
      zoomAroundPoint({ zoom: 1, nextZoom: 2, offset: { x: 0, y: 0 }, point: { x: 100, y: 50 } }),
    ).toEqual({ x: -100, y: -50 });
    expect(clampOffset({ x: 50, y: -500 }, { width: 200, height: 600 }, { width: 400, height: 300 })).toEqual({
      x: 100,
      y: -300,
    });
    const svg = '<svg viewBox="0 0 840 420" style="max-width: 840px; background: transparent"></svg>';
    expect(parseSvgSize(svg)).toEqual({ width: 840, height: 420 });
    expect(stripSvgMaxWidth(svg)).not.toContain('max-width');
  });
});

describe('KikiMathDisplay oscillation-free intrinsic breakout', () => {
  it('settles in 1 pass from .katex width without runaway growth and releases when lane widens', async () => {
    const callbacks: Array<() => void> = [];
    const OriginalRO = globalThis.ResizeObserver;
    class MockResizeObserver {
      private cb: () => void;
      constructor(cb: () => void) { this.cb = cb; callbacks.push(cb); }
      observe() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    try {
      let laneWidth = 640;
      const formulaWidth = 720;
      const { root, container } = makeRoot();
      Object.defineProperty(container, 'clientWidth', { get: () => laneWidth, configurable: true });

      await act(async () => {
        flushSync(() => {
          root.render(
            <I18nProvider>
              <KikiMathDisplay className="katex-display">
                <span className="katex">formula</span>
              </KikiMathDisplay>
            </I18nProvider>,
          );
        });
      });

      const wrap = container.querySelector<HTMLElement>('.kiki-md-math-wrap')!;
      const display = container.querySelector<HTMLElement>('.katex-display')!;
      const katex = container.querySelector<HTMLElement>('.katex')!;
      // Simulate a full-width display element whose scrollWidth tracks the expanded breakout width.
      Object.defineProperty(display, 'scrollWidth', {
        get: () => {
          const v = Number.parseInt(wrap.style.getPropertyValue('--kiki-block-intrinsic-w') || '640', 10);
          return Math.max(v, formulaWidth);
        },
        configurable: true,
      });
      vi.spyOn(katex, 'getBoundingClientRect').mockReturnValue({
        x: 0, y: 0, top: 0, left: 0, right: formulaWidth, bottom: 40,
        width: formulaWidth, height: 40, toJSON: () => ({}),
      });

      // Trigger multiple ResizeObserver cycles: breakout must settle at 720 + 24 = 744px, never grow to 768 -> 792...
      for (let cycle = 0; cycle < 5; cycle += 1) {
        await act(async () => { for (const cb of callbacks) cb(); });
      }
      expect(wrap.getAttribute('data-breakout')).toBe('true');
      expect(wrap.style.getPropertyValue('--kiki-block-intrinsic-w')).toBe('744px');

      // Widen prose lane to 900px: breakout must release cleanly OFF.
      laneWidth = 900;
      await act(async () => { for (const cb of callbacks) cb(); });
      expect(wrap.getAttribute('data-breakout')).toBeNull();
      expect(wrap.style.getPropertyValue('--kiki-block-intrinsic-w')).toBe('');
    } finally {
      globalThis.ResizeObserver = OriginalRO;
    }
  });
});
