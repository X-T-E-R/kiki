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
  extractCleanTableDataFromMarkdownTable,
  formatTableCsv,
  formatTableMarkdown,
  formatTableTsv,
} from './tableExport';
import { projectStreamingDocument } from './streamingDocument';
import { isPathologicalMarkdown } from './markdownSafety';
import { getStreamdownRuntime } from './streamdown-runtime';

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

describe('Incremental streaming large GFM tables, virtualization & lossless export', () => {
  it('freezes completed table rows in O(suffix) without re-lexing the growing table and closes cleanly on trailing prose', () => {
    const runtime = getStreamdownRuntime()!;
    const lexSpy = vi.fn((md: string) => runtime.lexMarkdownTokens(md));
    const header = '| Column | Result | Status |\n| :--- | :---: | ---: |\n';
    const body = Array.from({ length: 240 }, (_, i) => `| **row-${i + 1}** | \`sample-${i + 1}\` | ${i + 1} |\n`).join('');
    const full = `${header}${body}\nTrailing summary paragraph.`;

    let state = null;
    let firstFrozenRowRef: unknown = null;
    for (let cursor = 512; cursor < full.length; cursor += 512) {
      state = projectStreamingDocument(state, full.slice(0, cursor), true, lexSpy);
      const tableBlock = state.blocks.find((b) => b.table !== undefined);
      if (tableBlock?.table !== undefined && tableBlock.table.frozenRowCount > 0) {
        if (firstFrozenRowRef === null) {
          firstFrozenRowRef = tableBlock.table.rows[0];
        } else {
          // Frozen row identity is preserved across every subsequent delta.
          expect(tableBlock.table.rows[0]).toBe(firstFrozenRowRef);
        }
      }
    }
    state = projectStreamingDocument(state, full, false, lexSpy);

    // Growing a 240-row table in 512-char chunks must NOT re-lex the table on every chunk.
    expect(lexSpy.mock.calls.length).toBeLessThanOrEqual(4);
    expect(state.blocks.length).toBeGreaterThanOrEqual(2);
    const tableBlock = state.blocks[0]!;
    expect(tableBlock.frozen).toBe(true);
    expect(tableBlock.table?.closed).toBe(true);
    expect(tableBlock.table?.rows).toHaveLength(240);
    expect(tableBlock.table?.alignments).toEqual(['left', 'center', 'right']);
    expect(state.blocks.at(-1)?.raw).toContain('Trailing summary paragraph.');

    // Lossless full-table extraction preserves all 240 rows, inline text, and alignments.
    const clean = extractCleanTableDataFromMarkdownTable(tableBlock.table!, runtime.parseInlineHtml);
    expect(clean.headers).toEqual(['Column', 'Result', 'Status']);
    expect(clean.alignments).toEqual(['left', 'center', 'right']);
    expect(clean.rows).toHaveLength(240);
    expect(clean.rows[0]).toEqual(['row-1', 'sample-1', '1']);
    expect(clean.rows[239]).toEqual(['row-240', 'sample-240', '240']);
    const mdOut = formatTableMarkdown(clean);
    expect(mdOut).toContain('| row-1 | sample-1 | 1 |');
    expect(mdOut).toContain('| row-240 | sample-240 | 240 |');
    const csvOut = formatTableCsv(clean);
    expect(csvOut.startsWith('\uFEFF')).toBe(true);
    expect(csvOut).toContain('row-240,sample-240,240');
  });

  it('virtualizes large tables in DOM while copying all rows losslessly and avoiding ResizeObserver churn', async () => {
    let roConstructions = 0;
    class CountingRO {
      constructor() { roConstructions += 1; }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', CountingRO);

    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    try {
      const header = '| ID | Label | Value |\n| :--- | :--- | ---: |\n';
      const makeRows = (count: number) =>
        header + Array.from({ length: count }, (_, i) => `| ${i + 1} | **item-${i + 1}** \`code-${i + 1}\` | ${i * 10} |\n`).join('');

      const { root, container } = makeRoot();
      await act(async () => {
        flushSync(() => {
          root.render(
            <MemoryRouter>
              <I18nProvider>
                <Markdown text={makeRows(80)} streaming />
                <MarkdownFullscreenHost />
              </I18nProvider>
            </MemoryRouter>,
          );
        });
      });

      const wrapper = container.querySelector<HTMLElement>('[data-streamdown="table-wrapper"]')!;
      expect(wrapper).not.toBeNull();
      expect(wrapper.getAttribute('data-virtualized')).toBe('true');
      expect(wrapper.getAttribute('data-table-total-rows')).toBe('80');
      const initialRoCount = roConstructions;

      // Stream 220 more rows across updates: ResizeObserver must NOT be recreated per delta.
      for (const nextCount of [140, 220, 300]) {
        await act(async () => {
          flushSync(() => {
            root.render(
              <MemoryRouter>
                <I18nProvider>
                  <Markdown text={makeRows(nextCount)} streaming />
                  <MarkdownFullscreenHost />
                </I18nProvider>
              </MemoryRouter>,
            );
          });
        });
      }
      expect(roConstructions).toBe(initialRoCount);
      expect(wrapper.getAttribute('data-table-total-rows')).toBe('300');
      const mountedDataRows = container.querySelectorAll('tbody tr:not([data-table-spacer])');
      expect(mountedDataRows.length).toBeGreaterThan(0);
      expect(mountedDataRows.length).toBeLessThan(60);
      // Rich inline formatting renders inside mounted virtual cells.
      expect(container.querySelector('tbody strong')?.textContent).toContain('item-');
      expect(container.querySelector('tbody code')?.textContent).toContain('code-');

      // Clicking Copy exports all 300 rows (including row 300 outside the mounted window).
      const copyBtn = container.querySelector<HTMLButtonElement>('[data-table-copy]')!;
      await act(async () => { copyBtn.click(); });
      expect(writeText).toHaveBeenCalledTimes(1);
      const copiedMarkdown = writeText.mock.calls[0]![0] as string;
      expect(copiedMarkdown).toContain('| 1 | item-1 code-1 | 0 |');
      expect(copiedMarkdown).toContain('| 300 | item-300 code-300 | 2990 |');

      // Fullscreen modal reports all 300 rows and keeps DOM virtualized too.
      const expandBtn = container.querySelector<HTMLButtonElement>('[data-table-expand]')!;
      await act(async () => { expandBtn.click(); });
      const modal = document.body.querySelector('.kiki-md-table-modal')!;
      expect(modal).not.toBeNull();
      expect(modal.textContent).toContain('300 rows × 3 cols');
      const modalMountedRows = modal.querySelectorAll('tbody tr:not([data-table-spacer])');
      expect(modalMountedRows.length).toBeLessThan(60);
    } finally {
      vi.unstubAllGlobals();
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it('keeps >128 KB legitimate GFM tables on the virtualized path while still flagging unclosed pipe storms as pathological', () => {
    const validLargeTable = [
      '| Row ID | Metric Label | Status Value | Notes |',
      '| ---: | :--- | :---: | :--- |',
      ...Array.from(
        { length: 2_000 },
        (_, i) => `| row-${String(i + 1).padStart(4, '0')} | **diagnostic-${i + 1}** | \`sample-${i % 97}\` | Pipe \\| escaped & CJK 指标校验 ${i + 1} |`,
      ),
    ].join('\n');
    expect(validLargeTable.length).toBeGreaterThan(128 * 1024);
    expect(isPathologicalMarkdown(validLargeTable)).toBe(false);

    const unclosedPipeStorm = '| x | y \n'.repeat(25_000);
    expect(isPathologicalMarkdown(unclosedPipeStorm)).toBe(true);

    const largeTableWithHeading = `${validLargeTable}\n\n# Post-Table Summary Heading\n\nTrailing prose paragraph.`;
    expect(isPathologicalMarkdown(largeTableWithHeading)).toBe(false);
  });

  it('never misclassifies 4-space indented pipe code as a virtualized table and keeps autolink/HTML cells inside a streaming table', async () => {
    const indentedCode = [
      '    | ColA | ColB |',
      '    | --- | --- |',
      ...Array.from({ length: 85 }, (_, i) => `    | code-${i + 1} | val-${i + 1} |`),
    ].join('\n');

    const staticCodeContainer = await renderMd(<Markdown text={indentedCode} mode="static" />);
    expect(staticCodeContainer.querySelector('pre code')).not.toBeNull();
    expect(staticCodeContainer.querySelector('[data-virtualized="true"]')).toBeNull();

    const streamingCodeContainer = await renderMd(<Markdown text={indentedCode} streaming />);
    expect(streamingCodeContainer.querySelector('pre code')).not.toBeNull();
    expect(streamingCodeContainer.querySelector('[data-virtualized="true"]')).toBeNull();

    const htmlLinkTable = [
      '| Case | Content |',
      '| :--- | :--- |',
      ...Array.from(
        { length: 45 },
        (_, i) => `| r-${i + 1} | <https://example.com/${i + 1}> <b>tag-${i + 1}</b><br>line2 |`,
      ),
    ].join('\n');
    let state = null;
    for (let cursor = 128; cursor < htmlLinkTable.length; cursor += 128) {
      state = projectStreamingDocument(state, htmlLinkTable.slice(0, cursor), true);
    }
    state = projectStreamingDocument(state, htmlLinkTable, false);
    const tableBlocks = state.blocks.filter((b) => b.table !== undefined);
    expect(tableBlocks).toHaveLength(1);
    expect(tableBlocks[0]!.table!.rows).toHaveLength(45);
  });

  it('virtualizes large tables embedded between prose paragraphs in static mode and matches small-table inline rendering (KaTeX, links, entities)', async () => {
    const richCells = [
      '| Key | Math | Docs | Url | Entities |',
      '| :--- | :---: | :--- | :--- | :--- |',
      '| special | $x^2 + y^2$ | `docs/guide.md` | https://example.com/guide.md | `&lt;` &amp;lt; &#65; |',
    ];
    const smallMd = [
      ...richCells,
      ...Array.from({ length: 7 }, (_, i) => `| s-${i + 1} | $a_${i + 1}$ | plain | ok | text |`),
    ].join('\n');
    const largeEmbeddedMd = [
      'Leading prose paragraph before the table.',
      '',
      ...richCells,
      ...Array.from({ length: 89 }, (_, i) => `| b-${i + 1} | $a_${i + 1}$ | plain | ok | text |`),
      '',
      'Trailing prose paragraph after the table.',
    ].join('\n');

    const smallContainer = await renderMd(<Markdown text={smallMd} mode="static" />);
    const largeContainer = await renderMd(<Markdown text={largeEmbeddedMd} mode="static" />);

    expect(largeContainer.textContent).toContain('Leading prose paragraph before the table.');
    expect(largeContainer.textContent).toContain('Trailing prose paragraph after the table.');
    const wrapper = largeContainer.querySelector<HTMLElement>('[data-streamdown="table-wrapper"]');
    expect(wrapper?.getAttribute('data-virtualized')).toBe('true');
    expect(wrapper?.getAttribute('data-table-total-rows')).toBe('90');
    const mountedRows = largeContainer.querySelectorAll('tbody tr:not([data-table-spacer])');
    expect(mountedRows.length).toBeGreaterThan(0);
    expect(mountedRows.length).toBeLessThan(40);

    // First row parity between small (non-virtualized) and large (virtualized) tables.
    const smallFirstRow = smallContainer.querySelector('tbody tr')!;
    const largeFirstRow = largeContainer.querySelector('tbody tr:not([data-table-spacer])')!;
    expect(smallFirstRow.querySelector('.katex')).not.toBeNull();
    expect(largeFirstRow.querySelector('.katex')).not.toBeNull();
    const smallLink = smallFirstRow.querySelector('a[href="https://example.com/guide.md"]');
    const largeLink = largeFirstRow.querySelector('a[href="https://example.com/guide.md"]');
    expect(smallLink?.textContent).toBe(largeLink?.textContent);
    const smallEntityCell = smallFirstRow.querySelectorAll('td')[4]!;
    const largeEntityCell = largeFirstRow.querySelectorAll('td')[4]!;
    expect(largeEntityCell.textContent).toBe(smallEntityCell.textContent);
    expect(largeEntityCell.textContent).toContain('&lt;');
    expect(largeEntityCell.textContent).toContain('A');

    // Bottom spacer carries canonical omitted char count without data-source-ignore.
    const spacers = largeContainer.querySelectorAll('tbody tr[data-table-spacer]');
    expect(spacers.length).toBeGreaterThanOrEqual(1);
    for (const spacer of spacers) {
      expect(spacer.hasAttribute('data-source-ignore')).toBe(false);
      expect(Number(spacer.getAttribute('data-source-omitted-canonical-chars'))).toBeGreaterThan(0);
    }
  });

  it('live-syncs an open fullscreen modal as a streaming table grows and exports RFC 4180 CSV with newlines + formula protection', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    try {
      const makeTable = (count: number) => [
        '| ID | Complex | Formula |',
        '| :--- | :--- | :--- |',
        '| 1 | 甲,乙"丙"<br>丁 | =1+1 |',
        ...Array.from({ length: count - 1 }, (_, i) => `| ${i + 2} | row-${i + 2} | +SUM(A${i + 2}) |`),
      ].join('\n');

      const { root, container } = makeRoot();
      await act(async () => {
        flushSync(() => {
          root.render(
            <MemoryRouter>
              <I18nProvider>
                <Markdown text={makeTable(60)} streaming />
                <MarkdownFullscreenHost />
              </I18nProvider>
            </MemoryRouter>,
          );
        });
      });

      const expandBtn = container.querySelector<HTMLButtonElement>('[data-table-expand]')!;
      await act(async () => { expandBtn.click(); });
      const modal = document.body.querySelector('.kiki-md-table-modal')!;
      expect(modal.textContent).toContain('60 rows × 3 cols');
      expect(modal.querySelector('table')?.getAttribute('aria-rowcount')).toBe('61');

      // Stream 60 more rows while modal remains open: header, ARIA, body, and Copy must sync.
      await act(async () => {
        flushSync(() => {
          root.render(
            <MemoryRouter>
              <I18nProvider>
                <Markdown text={makeTable(120)} streaming />
                <MarkdownFullscreenHost />
              </I18nProvider>
            </MemoryRouter>,
          );
        });
      });

      expect(modal.textContent).toContain('120 rows × 3 cols');
      expect(modal.querySelector('table')?.getAttribute('aria-rowcount')).toBe('121');

      // Verify CSV preserves in-cell newline & prefixes formula triggers, while Markdown stays raw.
      const csv = formatTableCsv({
        headers: ['ID', 'Complex', 'Formula'],
        alignments: ['left', 'left', 'left'],
        rows: [
          ['1', '甲,乙"丙"\n丁', '=1+1'],
          ['2', 'normal', '+SUM(A1)'],
          ['3', 'minus', '-2+3'],
          ['4', 'at', '@cmd'],
        ],
      });
      expect(csv.startsWith('\uFEFF')).toBe(true);
      expect(csv).toContain('"甲,乙""丙""\n丁"');
      expect(csv).toContain("'=1+1");
      expect(csv).toContain("'+SUM(A1)");
      expect(csv).toContain("'-2+3");
      expect(csv).toContain("'@cmd");

      const md = formatTableMarkdown({
        headers: ['ID', 'Complex', 'Formula'],
        alignments: ['left', 'left', 'left'],
        rows: [['1', '甲,乙"丙"\n丁', '=1+1']],
      });
      expect(md).toContain('| 1 | 甲,乙"丙"<br>丁 | =1+1 |');
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it('hits shared LRUCache on production runtime.parseInlineHtml calls across repeated rich cells (AS2-LRU)', () => {
    const runtime = getStreamdownRuntime()!;
    const spy = vi.spyOn(runtime, 'parseInlineHtml');
    try {
      const uniqueCell = '**lru-unique-cell-marker** `code-hit`';
      const md = [
        '| Col | Value |',
        '| :--- | :--- |',
        ...Array.from({ length: 50 }, (_, i) => `| r-${i + 1} | ${uniqueCell} |`),
      ].join('\n');
      const state = projectStreamingDocument(null, md, false);
      const table = state.blocks.find((b) => b.table !== undefined)!.table!;
      const extracted = extractCleanTableDataFromMarkdownTable(table, runtime.parseInlineHtml);
      expect(extracted.rows).toHaveLength(50);
      expect(extracted.rows[0]?.[1]).toBe('lru-unique-cell-marker code-hit');
      expect(extracted.rows[49]?.[1]).toBe('lru-unique-cell-marker code-hit');
      // 50 identical rich cells must hit LRUCache 49 times and invoke parseInlineHtml only once.
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps an open fullscreen modal synced when a streaming table grows from 15 rows across the 40-row virtualization threshold to 160 rows (D1)', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    try {
      const makeRows = (count: number) =>
        [
          '| Row | Label | Val | Notes |',
          '| :--- | :--- | ---: | :--- |',
          ...Array.from({ length: count }, (_, i) => `| ${i + 1} | record-${i + 1} | ${i % 4} | ok-${i + 1} |`),
        ].join('\n');

      const { root, container } = makeRoot();
      await act(async () => {
        flushSync(() => {
          root.render(
            <MemoryRouter>
              <I18nProvider>
                <Markdown text={makeRows(15)} streaming sourceBlockId="msg-d1-cross" />
                <MarkdownFullscreenHost />
              </I18nProvider>
            </MemoryRouter>,
          );
        });
      });

      // Below 40 rows: ordinary Streamdown KikiMarkdownTable, NOT virtualized yet.
      expect(container.querySelector('[data-virtualized="true"]')).toBeNull();
      const expandBtn = container.querySelector<HTMLButtonElement>('[data-table-expand]')!;
      expect(expandBtn).not.toBeNull();
      await act(async () => { expandBtn.click(); });

      const modal = document.body.querySelector('.kiki-md-table-modal')!;
      expect(modal).not.toBeNull();
      expect(modal.textContent).toContain('15 rows × 4 cols');
      expect(modal.querySelector('table')?.getAttribute('aria-rowcount')).toBe('16');

      // Grow to 30 rows (still non-virtualized) -> modal updates live.
      await act(async () => {
        flushSync(() => {
          root.render(
            <MemoryRouter>
              <I18nProvider>
                <Markdown text={makeRows(30)} streaming sourceBlockId="msg-d1-cross" />
                <MarkdownFullscreenHost />
              </I18nProvider>
            </MemoryRouter>,
          );
        });
      });
      expect(modal.textContent).toContain('30 rows × 4 cols');
      expect(modal.querySelector('table')?.getAttribute('aria-rowcount')).toBe('31');

      // Cross 40 rows to 160 rows and settle (streaming=false) -> seamless handoff to VirtualizedMarkdownTable.
      await act(async () => {
        flushSync(() => {
          root.render(
            <MemoryRouter>
              <I18nProvider>
                <Markdown text={makeRows(160)} streaming={false} sourceBlockId="msg-d1-cross" />
                <MarkdownFullscreenHost />
              </I18nProvider>
            </MemoryRouter>,
          );
        });
      });

      expect(container.querySelector('[data-virtualized="true"]')).not.toBeNull();
      expect(modal.textContent).toContain('160 rows × 4 cols');
      expect(modal.querySelector('table')?.getAttribute('aria-rowcount')).toBe('161');
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it('targets exact rows across two 180-row virtualized tables in the same message via full-table match counts (F1-b)', async () => {
    const makeTable = (prefix: string) =>
      [
        '| Row | Label | Notes |',
        '| :--- | :--- | :--- |',
        ...Array.from({ length: 180 }, (_, i) => {
          const n = i + 1;
          const note = n === 15 || n === 114 ? `repeatKey ${prefix}${n}` : `${prefix}-${n}`;
          return `| ${n} | ${prefix}-label-${n} | ${note} |`;
        }),
      ].join('\n');
    const md = `${makeTable('A')}\n\nBreak\n\n${makeTable('B')}`;
    const container = await renderMd(<Markdown text={md} mode="static" />);
    const tables = [...container.querySelectorAll<HTMLElement>('[data-virtual-table-scroll]')];
    expect(tables).toHaveLength(2);

    const dispatchReveal = (occurrence: number) => {
      for (const el of tables) {
        el.dispatchEvent(
          new CustomEvent('kiki:reveal-table-match', {
            detail: { pattern: /repeatKey/gi, occurrence, blockRoot: container },
          }),
        );
      }
      return tables.map((el) => el.dataset['findTargetRow'] ?? null);
    };

    // 0 -> A15 (index 14), 1 -> A114 (index 113), 2 -> B15 (index 14), 3 -> B114 (index 113)
    expect(dispatchReveal(0)).toEqual(['14', null]);
    expect(dispatchReveal(1)).toEqual(['113', null]);
    expect(dispatchReveal(2)).toEqual([null, '14']);
    expect(dispatchReveal(3)).toEqual([null, '113']);
  });
});
