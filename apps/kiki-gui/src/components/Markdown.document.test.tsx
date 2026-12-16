// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import { I18nProvider } from '../i18n';
import { Markdown } from './Markdown';
import { MarkdownFileImage } from './markdown/MarkdownFileImage';
import { splitStaticDocument } from './markdown/staticDocument';
import { MediaPreviewContext, type MediaPreviewApi } from './mediaPreviewContext';

const readHostMediaPreviewBytes = vi.fn(async (_path: string, _options?: unknown) => ({
  bytes: new Uint8Array([137, 80, 78, 71]), mime: 'image/png',
}));
const renderMermaid = vi.hoisted(() => vi.fn(async (_id: string, _code: string) => ({
  svg: '<svg xmlns="http://www.w3.org/2000/svg" />',
})));
const connectionMock = vi.hoisted(() => ({ activeClient: null as unknown, defaultClient: null as unknown }));
const parseCounts = vi.hoisted(() => ({
  documents: 0,
  blockLexes: 0,
  parsedChars: 0,
  suffixLexCalls: 0,
  suffixLexChars: 0,
}));
vi.mock('marked', async (importOriginal) => {
  const actual = await importOriginal<typeof import('marked')>();
  const originalLex = actual.Lexer.lex.bind(actual.Lexer);
  return {
    ...actual,
    Lexer: Object.assign(actual.Lexer, {
      lex: (src: string, options?: Parameters<typeof actual.Lexer.lex>[1]) => {
        parseCounts.suffixLexCalls += 1;
        parseCounts.suffixLexChars += src.length;
        return originalLex(src, options);
      },
    }),
  };
});
vi.mock('streamdown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('streamdown')>();
  function observeDocumentParse() {
    return (_tree: unknown, file?: { value?: unknown }) => {
      parseCounts.documents += 1;
      if (typeof file?.value === 'string') parseCounts.parsedChars += file.value.length;
    };
  }
  return {
    ...actual,
    defaultRemarkPlugins: { ...actual.defaultRemarkPlugins, observeDocumentParse },
    Streamdown: (props: import('react').ComponentProps<typeof actual.Streamdown>) => (
      <actual.Streamdown {...props} parseMarkdownIntoBlocksFn={props.parseMarkdownIntoBlocksFn ?? ((text) => {
        parseCounts.blockLexes += 1;
        return actual.parseMarkdownIntoBlocks(text);
      })} />
    ),
  };
});
vi.mock('@streamdown/mermaid', () => ({
  mermaid: { getMermaid: () => ({ render: renderMermaid }) },
}));
vi.mock('../host', () => ({ useHost: () => ({ kind: 'browser' }) }));
const fakeClient = { baseUrl: 'http://127.0.0.1:58627', readingOptions: () => ({}), readHostMediaPreviewBytes };
connectionMock.activeClient = fakeClient;
connectionMock.defaultClient = fakeClient;
vi.mock('../state/connection', async (importOriginal) => ({
  ...await importOriginal<typeof import('../state/connection')>(),
  useOptionalConnection: () => ({ client: connectionMock.activeClient, scopeId: 'local' }),
}));

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

async function render(text: string, documentDirectory?: string): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<MemoryRouter><I18nProvider>
      <Markdown mode="static" text={text} documentDirectory={documentDirectory} />
    </I18nProvider></MemoryRouter>);
  });
  return container;
}

beforeAll(() => { (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; });
afterAll(() => { delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT; });
afterEach(() => {
  for (const root of roots.splice(0)) act(() => { root.unmount(); });
  for (const container of containers.splice(0)) container.remove();
  connectionMock.activeClient = connectionMock.defaultClient;
  readHostMediaPreviewBytes.mockClear();
  renderMermaid.mockClear();
});

it('renders complete GFM once while the code engine loads without repairing an unfinished fence', async () => {
  parseCounts.documents = 0;
  const container = await render('# Notes\n\n- [x] done\n\n| a | b |\n| - | - |\n| one | two |\n\n```ts\nconst x = 1');
  await act(async () => { await import('@streamdown/code'); });
  expect(parseCounts.documents).toBe(1);
  expect(container.querySelector('h1')?.textContent).toBe('Notes');
  expect(container.querySelector('input[type="checkbox"]')).not.toBeNull();
  expect(container.querySelector('table')?.textContent).toContain('one');
  expect(container.textContent).toContain('const x = 1');
});

it('preserves exact DOM identity on frozen marked heading, prose, and <mark> when the first trailing $$ lazy-loads @streamdown/math', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);

  const base = '# Heading\n\nSee the selected phrase.\n\n## One\n\n## Two\n\nTail';
  const annotationTargets = [{ id: 'ta-frozen-math', quote: 'the selected', comment: 'stays mounted when math loads' }];
  const draw = (text: string, streaming: boolean) => (
    <MemoryRouter><I18nProvider>
      <Markdown text={text} streaming={streaming} sourceBlockId="stream-math-lazy" annotationTargets={annotationTargets} />
    </I18nProvider></MemoryRouter>
  );

  await act(async () => { root.render(draw(base, true)); });
  const h1Before = container.querySelector('h1')!;
  const pBefore = container.querySelector('p')!;
  const markBefore = container.querySelector('mark[data-annotation-ref="ta-frozen-math"]')!;
  expect(h1Before.textContent).toBe('Heading');
  expect(markBefore.textContent).toBe('the selected');

  // Append the first display math formula into the tail while streaming, triggering lazy @streamdown/math load.
  const withMath = `${base}\n\n$$\nE = mc^2\n$$`;
  await act(async () => { root.render(draw(withMath, true)); });
  await act(async () => { await import('@streamdown/math'); });
  await vi.waitFor(() => {
    expect(container.querySelector('.katex')).not.toBeNull();
  });

  // Frozen prefix heading, prose, and annotation <mark> must keep exact === DOM node identity.
  expect(container.querySelector('h1')).toBe(h1Before);
  expect(container.querySelector('p')).toBe(pBefore);
  expect(container.querySelector('mark[data-annotation-ref="ta-frozen-math"]')).toBe(markBefore);

  // Settling also preserves frozen prefix identity.
  await act(async () => { root.render(draw(withMath, false)); });
  expect(container.querySelector('h1')).toBe(h1Before);
  expect(container.querySelector('p')).toBe(pBefore);
  expect(container.querySelector('mark[data-annotation-ref="ta-frozen-math"]')).toBe(markBefore);
  expect(container.querySelector('.katex')).not.toBeNull();
});

it('preserves all frozen marks and escaped bubbles when two annotations share one link and $$ math streams in, and renders $$ {meta} display math without swallowing following prose', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);

  const base = '# Heading\n\nSee [alpha beta](https://example.test/ab).\n\n## Next\n\nTail.';
  const targets = [
    { id: 'ta-a', quote: 'alpha', comment: 'first link mark' },
    { id: 'ta-b', quote: 'beta', comment: 'second link mark' },
  ];
  const draw = (text: string, streaming: boolean) => (
    <MemoryRouter><I18nProvider>
      <Markdown text={text} streaming={streaming} sourceBlockId="stream-shared-link" annotationTargets={targets} />
    </I18nProvider></MemoryRouter>
  );

  await act(async () => { root.render(draw(base, true)); });
  const markA = container.querySelector('mark[data-annotation-ref="ta-a"]')!;
  const markB = container.querySelector('mark[data-annotation-ref="ta-b"]')!;
  const bubbleA = container.querySelector('span[data-annotation-bubble][data-annotation-ref="ta-a"]')!;
  const bubbleB = container.querySelector('span[data-annotation-bubble][data-annotation-ref="ta-b"]')!;
  expect(markA.textContent).toBe('alpha');
  expect(markB.textContent).toBe('beta');

  const withMetaMath = `${base}\n\n$$ {meta}\n\nx^2\n\n$$\n\nAfter.`;
  await act(async () => { root.render(draw(withMetaMath, true)); });
  await act(async () => { await import('@streamdown/math'); });
  await vi.waitFor(() => {
    expect(container.querySelectorAll('.katex')).toHaveLength(1);
  });
  expect(container.querySelector('mark[data-annotation-ref="ta-a"]')).toBe(markA);
  expect(container.querySelector('mark[data-annotation-ref="ta-b"]')).toBe(markB);
  expect(container.querySelector('span[data-annotation-bubble][data-annotation-ref="ta-a"]')).toBe(bubbleA);
  expect(container.querySelector('span[data-annotation-bubble][data-annotation-ref="ta-b"]')).toBe(bubbleB);

  await act(async () => { root.render(draw(withMetaMath, false)); });
  expect(container.querySelectorAll('.katex')).toHaveLength(1);
  expect([...container.querySelectorAll('p')].at(-1)?.textContent).toBe('After.');
});

it('loads math from the maintained Streamdown plugin', async () => {
  const container = await render('$$\nx^2 + y^2\n$$');
  await act(async () => { await import('@streamdown/math'); });
  expect(container.querySelector('.katex')).not.toBeNull();
});

it('renders inline $...$, \\(...\\), display \\[...\\], standalone $$...$$, and bare \\begin{aligned} while protecting dollar prices', async () => {
  const sample = [
    '质能方程 $E = mc^2$ 与麦克斯韦方程 \\( \\nabla \\cdot \\mathbf{E} = \\frac{\\rho}{\\varepsilon_0} \\)，以及 $10^{-4}$ 和 $0 \\le x \\le 1$。',
    '',
    '$$\\sum_{i=1}^n x_i$$',
    '',
    '\\[ \\int_{-\\infty}^{\\infty} e^{-x^2}\\,dx = \\sqrt{\\pi} \\]',
    '',
    '\\begin{aligned}',
    'a &= b + c \\\\',
    'd &= e - f',
    '\\end{aligned}',
    '',
    '预算为 $10 and $20，而行内代码 `$E = mc^2$` 保持原样。',
  ].join('\n');
  const container = await render(sample);
  await act(async () => { await import('@streamdown/math'); });
  await vi.waitFor(() => {
    expect(container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(7);
  });
  expect(container.querySelectorAll('.katex-display').length).toBeGreaterThanOrEqual(3);
  expect(container.textContent).toContain('$10 and $20');
  expect(container.querySelector('code')?.textContent).toBe('$E = mc^2$');
});

it('does not turn plain US dollar prices into KaTeX math', async () => {
  const container = await render('The plan costs $10 and $20 per month ($19.99 billed yearly).');
  await act(async () => { await import('@streamdown/math'); });
  expect(container.querySelector('.katex')).toBeNull();
  expect(container.textContent).toContain('$10 and $20');
  expect(container.textContent).toContain('$19.99');
});

it('resolves relative Markdown images against the document, not the workspace root', async () => {
  const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:markdown-image');
  const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  try {
    const container = await render('![diagram](./assets/diagram.png)', '/work/docs');
    expect(readHostMediaPreviewBytes).toHaveBeenCalledWith('/work/docs/assets/diagram.png', expect.anything());
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:markdown-image');
  } finally {
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
  }
});

it('loads relative images with URL query and fragment suffixes from the document directory', async () => {
  const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:versioned-image');
  const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  try {
    const container = await render('![logo](assets/logo.png?rev=2#caption)', '/work/docs');
    expect(readHostMediaPreviewBytes).toHaveBeenCalledWith('/work/docs/assets/logo.png', expect.anything());
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:versioned-image');
  } finally {
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
  }
});

it('leaves external image URLs with query strings on the external path', async () => {
  const container = await render('![logo](https://example.test/logo.png?rev=2)', '/work/docs');
  expect(readHostMediaPreviewBytes).not.toHaveBeenCalled();
  expect(container.querySelector('img')).toBeNull();
  await act(async () => { container.querySelector<HTMLButtonElement>('[data-markdown-remote-image]')!.click(); });
  expect(container.querySelector('img')?.getAttribute('src')).toBe('https://example.test/logo.png?rev=2');
  await act(async () => { container.querySelector('img')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })); });
  expect(document.querySelector('[data-menu-item="copy-image"]')).not.toBeNull();
  expect(document.querySelector('[data-menu-item="copy-link"]')).not.toBeNull();
  expect(document.querySelector('[data-menu-item="save-image"]')).not.toBeNull();
});

it('loads a Windows absolute image in ordinary chat through the host preview', async () => {
  const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:chat-windows-image');
  const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const openImage = vi.fn();
  const preview: MediaPreviewApi = {
    cwd: 'C:/work',
    sessionId: 'session-1',
    openImage,
    openFile: vi.fn(),
    openAttachment: vi.fn(),
    openAgentPanel: vi.fn(),
    openBuiltinSkill: vi.fn(),
    previewTabCount: 0,
    previewPanelOpen: false,
    togglePreviewPanel: vi.fn(),
    activeAgentPanelId: undefined,
  };
  try {
    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <MemoryRouter><I18nProvider>
          <MediaPreviewContext.Provider value={preview}>
            <Markdown mode="static" text={'![shot](C:\\Example\\shot.png)'} />
          </MediaPreviewContext.Provider>
        </I18nProvider></MemoryRouter>,
      );
    });
    expect(readHostMediaPreviewBytes).toHaveBeenCalledWith('C:\\Example\\shot.png', expect.anything());
    const image = container.querySelector('img');
    expect(image?.getAttribute('src')).toBe('blob:chat-windows-image');
    await act(async () => {
      image?.closest('button')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(openImage).toHaveBeenCalledWith('blob:chat-windows-image', 'shot.png');
  } finally {
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
  }
});

it('keeps the UNC share prefix when loading a relative image', async () => {
  const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:unc-image');
  const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  try {
    const container = await render('![diagram](./assets/diagram.png)', '//server/share/docs');
    expect(readHostMediaPreviewBytes).toHaveBeenCalledWith('//server/share/docs/assets/diagram.png', expect.anything());
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:unc-image');
  } finally {
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
  }
});

it('does not retain an image from the previous connection while the next one loads', async () => {
  const createObjectURL = vi.spyOn(URL, 'createObjectURL')
    .mockReturnValueOnce('blob:first-host').mockReturnValueOnce('blob:second-host');
  const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  try {
    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    const image = () => <I18nProvider><MarkdownFileImage src="./assets/diagram.png" documentDirectory="/work/docs" /></I18nProvider>;
    await act(async () => { root.render(image()); });
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:first-host');

    let finishRead: ((result: { bytes: Uint8Array; mime: string }) => void) | undefined;
    const pending = new Promise<{ bytes: Uint8Array; mime: string }>((resolve) => { finishRead = resolve; });
    connectionMock.activeClient = { readingOptions: () => ({}), readHostMediaPreviewBytes: () => pending };
    await act(async () => { root.render(image()); });
    expect(container.querySelector('img')?.getAttribute('src')).toBeNull();
    await act(async () => { finishRead?.({ bytes: new Uint8Array([1]), mime: 'image/png' }); });
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:second-host');
  } finally {
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
  }
});

it('keeps hook order when one image switches between a daemon file and a local path', async () => {
  const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:switched-local');
  const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const errors: string[] = [];
  const onError = (event: ErrorEvent) => { errors.push(event.message); };
  window.addEventListener('error', onError);
  try {
    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    const draw = (src: string) => (
      <I18nProvider><MarkdownFileImage src={src} alt="diagram" documentDirectory="/work/docs" /></I18nProvider>
    );
    await act(async () => { root.render(draw('kimi-file://file-daemon')); });
    expect(readHostMediaPreviewBytes).not.toHaveBeenCalled();
    expect(container.querySelector('img')).toBeNull();
    await act(async () => { root.render(draw('./assets/diagram.png')); });
    expect(readHostMediaPreviewBytes).toHaveBeenCalledWith('/work/docs/assets/diagram.png', expect.anything());
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:switched-local');
    readHostMediaPreviewBytes.mockClear();
    await act(async () => { root.render(draw('kimi-file://file-daemon')); });
    expect(readHostMediaPreviewBytes).not.toHaveBeenCalled();
    expect(container.querySelector('img')).toBeNull();
    expect(errors.join('\n')).not.toMatch(/hooks/i);
  } finally {
    window.removeEventListener('error', onError);
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
  }
});

it('clears a decode failure when the same image changes path or connection', async () => {
  const createObjectURL = vi.spyOn(URL, 'createObjectURL')
    .mockReturnValueOnce('blob:broken')
    .mockReturnValueOnce('blob:recovered')
    .mockReturnValueOnce('blob:next-connection');
  const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  try {
    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    const draw = (src: string) => (
      <I18nProvider><MarkdownFileImage src={src} alt="diagram" documentDirectory="/work/docs" /></I18nProvider>
    );
    await act(async () => { root.render(draw('./assets/broken.png')); });
    const broken = container.querySelector('img');
    expect(broken?.getAttribute('src')).toBe('blob:broken');
    await act(async () => { broken?.dispatchEvent(new Event('error')); });
    expect(container.querySelector('img')).toBeNull();

    await act(async () => { root.render(draw('./assets/ok.png')); });
    expect(readHostMediaPreviewBytes).toHaveBeenCalledWith('/work/docs/assets/ok.png', expect.anything());
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:recovered');

    const recovered = container.querySelector('img');
    await act(async () => { recovered?.dispatchEvent(new Event('error')); });
    expect(container.querySelector('img')).toBeNull();
    connectionMock.activeClient = {
      readingOptions: () => ({}),
      readHostMediaPreviewBytes: async () => ({ bytes: new Uint8Array([2]), mime: 'image/png' }),
    };
    await act(async () => { root.render(draw('./assets/ok.png')); });
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:next-connection');
  } finally {
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
  }
});

it('renders Mermaid as an inert image and leaves invalid diagrams as code', async () => {
  const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:markdown-diagram');
  const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  try {
    const container = await render('```mermaid\ngraph LR\n  Start --> Done\n```');
    await act(async () => { await import('@streamdown/mermaid'); });
    expect(renderMermaid).toHaveBeenCalledWith(expect.stringMatching(/^kiki-mermaid-/), 'graph LR\n  Start --> Done');
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:markdown-diagram');
    expect(container.querySelector('[data-mermaid-diagram] svg')).toBeNull();
    expect(createObjectURL.mock.calls[0]?.[0]).toMatchObject({ type: 'image/svg+xml' });

    renderMermaid.mockRejectedValueOnce(new Error('Invalid Mermaid diagram'));
    const invalid = await render('```mermaid\ninvalid\n```');
    expect(invalid.querySelector('img')).toBeNull();
    expect(invalid.textContent).toContain('invalid');
  } finally {
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
  }
});


it('shows timeline data and URL images without weakening link or HTML sanitization', async () => {
  const urls = [
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jE1cAAAAASUVORK5CYII=',
    'data:image/jpeg;base64,/9j/2Q==',
    'data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22/%3E',
    'https://example.test/image.png',
    'blob:example-image',
  ];
  const container = await render(urls.map((url) => `![diagram](${url})`).join('\n\n') + '\n\n[unsafe](javascript:alert(1))\n\n<img src="javascript:alert(1)" onerror="alert(1)"><script>alert(1)</script>');
  expect([...container.querySelectorAll('img')].map((image) => image.getAttribute('src')).filter(Boolean)).toEqual(urls.filter((url) => !url.startsWith('https:')));
  const consent = container.querySelector<HTMLButtonElement>('[data-markdown-remote-image]')!;
  expect(consent.textContent).toContain('example.test');
  await act(async () => { consent.click(); });
  expect([...container.querySelectorAll('img')].map((image) => image.getAttribute('src')).filter(Boolean)).toEqual(urls);
  expect([...container.querySelectorAll('img[src]')].every((image) => image.getAttribute('referrerpolicy') === 'no-referrer')).toBe(true);
  expect(container.textContent).not.toContain('diagram [blocked]');
  expect(container.textContent).toContain('unsafe [blocked]');
  expect(container.textContent).toContain('[Image blocked:');
  expect(container.querySelector('script, [onerror], a[href^="javascript:"]')).toBeNull();
  expect(readHostMediaPreviewBytes).not.toHaveBeenCalled();
});


it('renders current-server session media immediately but gates unrelated loopback URLs', async () => {
  const local = 'http://127.0.0.1:58627/api/sessions/session-1/media/f_image';
  const container = await render(`![session image](${local})\n\n![external image](http://127.0.0.1:9999/pixel.png)`);
  expect(container.querySelector('img')?.getAttribute('src')).toBe(local);
  expect(container.querySelectorAll('img')).toHaveLength(1);
  expect(container.querySelector('[data-markdown-remote-image]')?.textContent).toContain('127.0.0.1:9999');
});

it('requires consent again when the remote image URL changes and ignores alternate sources', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  const draw = (src: string) => <I18nProvider><MarkdownFileImage src={src} alt="Remote diagram" srcSet="https://example.test/alternate.png 2x" /></I18nProvider>;
  await act(async () => { root.render(draw('https://example.com/pixel.png')); });
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('button')?.textContent).toContain('Remote diagram · example.com');
  await act(async () => { container.querySelector('button')!.click(); });
  const image = container.querySelector('img')!;
  expect(image.getAttribute('src')).toBe('https://example.com/pixel.png');
  expect(image.getAttribute('referrerpolicy')).toBe('no-referrer');
  expect(image.getAttribute('srcset')).toBeNull();
  await act(async () => { root.render(draw('https://example.com/changed.png')); });
  expect(container.querySelector('img')).toBeNull();
});

it('keeps a local Markdown image unloaded when its connection is unavailable', async () => {
  connectionMock.activeClient = undefined;
  const container = await render('![diagram](./assets/diagram.png)', '/work/docs');
  expect(container.querySelector('img')?.getAttribute('src')).toBeNull();
  expect(readHostMediaPreviewBytes).not.toHaveBeenCalled();
});


it('parses static documents once without unused streaming lexing or navigation reparses', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  const text = '# Beginning\n\n[local](./other.md)\n\n## End\n\nComplete final paragraph.';
  const draw = (navigation: { path: string } | undefined, content = text, directory = '/work') => (
    <MemoryRouter><I18nProvider>
      <Markdown mode="static" text={content} documentDirectory={directory} documentPath={`${directory}/readme.md`} headingNavigation={navigation} />
    </I18nProvider></MemoryRouter>
  );
  parseCounts.documents = 0;
  parseCounts.blockLexes = 0;
  await act(async () => { root.render(draw({ path: '/work/readme.md' })); });
  expect(parseCounts.documents).toBe(1);
  expect(parseCounts.blockLexes).toBe(0);
  const originalHeading = container.querySelector('h2');
  expect(originalHeading?.textContent).toBe('End');

  await act(async () => { root.render(draw(undefined)); });
  expect(parseCounts.documents).toBe(1);
  expect(container.querySelector('h2')).toBe(originalHeading);
  expect(container.textContent).toContain('Complete final paragraph.');

  await act(async () => { root.render(draw(undefined, `${text}\n\nChanged final content.`)); });
  expect(parseCounts.documents).toBe(2);
  expect(container.textContent).toContain('Changed final content.');

  await act(async () => { root.render(draw(undefined, `${text}\n\nChanged final content.`, '/other')); });
  expect(parseCounts.documents).toBe(3);
  expect(container.querySelector('h2')).not.toBe(originalHeading);
  expect(container.textContent).toContain('Changed final content.');
});


function longDocument(): string {
  return Array.from({ length: 700 }, (_, index) => {
    const n = index + 1;
    return `${index === 0 ? '# Beginning of complete document' : `## Section ${n}`}\n\n` +
      `Paragraph ${n}: read the complete document.${'x'.repeat(112)}\n\n` +
      `\`\`\`ts\nconst value${n} = ${n};\n\`\`\`\n\n` +
      `| Key | Value |\n| --- | --- |\n| ${n} | complete |\n\n` +
      `- [x] Complete item\n- [ ] Next item\n\n` +
      (n === 700 ? 'Final paragraph: all 11200 lines remain readable.' : `Section ${n} ends here.`);
  }).join('\n');
}

function controlledTasks() {
  let next = 0;
  const pending = new Map<unknown, () => void>();
  const request = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
    pending.set(++next, () => { callback(performance.now()); });
    return next;
  });
  const cancel = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => { pending.delete(id); });
  const schedule = vi.spyOn(window, 'setTimeout').mockImplementation((callback) => {
    pending.set(++next, () => { if (typeof callback === 'function') callback(); });
    return next as unknown as ReturnType<typeof window.setTimeout>;
  });
  const clear = vi.spyOn(window, 'clearTimeout').mockImplementation((id) => { if (id !== undefined) pending.delete(id); });
  return {
    pending,
    async step() {
      const callbacks = [...pending.values()];
      pending.clear();
      await act(async () => { for (const callback of callbacks) callback(); });
    },
    restore() { request.mockRestore(); cancel.mockRestore(); schedule.mockRestore(); clear.mockRestore(); },
  };
}

it('renders all 700 sections across separate commits without reparsing the resident prefix', async () => {
  const tasks = controlledTasks();
  try {
    const text = longDocument();
    const segments = splitStaticDocument(text);
    expect(segments.length).toBeGreaterThan(100);
    expect(segments.join('')).toBe(text);
    parseCounts.documents = 0;
    parseCounts.blockLexes = 0;
    const container = await render(text, '/work/docs');
    expect(parseCounts.documents).toBe(1);
    expect(tasks.pending.size).toBeGreaterThan(0);
    const first = container.querySelector('h1');
    expect(first?.textContent).toBe('Beginning of complete document');
    expect(container.textContent).not.toContain('Final paragraph:');
    for (let index = 1; index < segments.length; index += 1) {
      const before = parseCounts.documents;
      await tasks.step();
      expect(parseCounts.documents - before).toBe(1);
      expect(container.querySelector('h1')).toBe(first);
    }
    for (let frame = 0; frame < 3; frame += 1) await tasks.step();
    expect(tasks.pending.size).toBe(0);
    expect(parseCounts.documents).toBe(segments.length);
    expect(parseCounts.blockLexes).toBe(0);
    expect(container.querySelectorAll('h1,h2')).toHaveLength(700);
    expect(container.querySelectorAll('table')).toHaveLength(700);
    expect(container.querySelectorAll('pre')).toHaveLength(700);
    expect(container.querySelectorAll('[data-streamdown="code-block-body"] span[style]')).toHaveLength(5600);
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(1400);
    expect(container.textContent).toContain('Final paragraph: all 11200 lines remain readable.');
  } finally {
    tasks.restore();
  }
}, 30_000);

it('cancels a pending segment when closed and restarts from the current text after replacement', async () => {
  const tasks = controlledTasks();
  try {
    const text = longDocument();
    const container = await render(text);
    const root = roots.at(-1)!;
    await tasks.step();
    const before = parseCounts.documents;
    await act(async () => {
      root.render(<MemoryRouter><I18nProvider><Markdown mode="static" text={text.replace('Beginning of complete document', 'Edited beginning')} /></I18nProvider></MemoryRouter>);
    });
    expect(container.querySelector('h1')?.textContent).toBe('Edited beginning');
    expect(container.textContent).not.toContain('Final paragraph:');
    expect(parseCounts.documents - before).toBe(1);
    expect(tasks.pending.size).toBeGreaterThan(0);
    parseCounts.documents = 0;
    await act(async () => { root.render(null); });
    expect(tasks.pending.size).toBe(0);
    await tasks.step();
    expect(parseCounts.documents).toBe(0);
    expect(container.textContent).toBe('');
  } finally {
    tasks.restore();
  }
});

it('preserves cross-block definitions and multiline math on the document-scoped parser', () => {
  const padding = '# Padding\n\nParagraph.\n\n'.repeat(800);
  for (const suffix of [
    '[reference][target]\n\n[target]: ./other.md',
    '[^note]\n\n[^note]: A footnote',
    '> [target]: ./other.md',
    '$$\nx + y\n\n= z\n$$',
    '\\[x + y\n\n= z\\]',
  ]) {
    const text = padding + suffix;
    expect(splitStaticDocument(text)).toEqual([text]);
  }
});

it('never cuts a fenced block, loose list, blockquote or table at the segment target', () => {
  const padding = '# Padding\n\nParagraph.\n\n'.repeat(800);
  for (const block of [
    `\`\`\`ts\n${'const x = 1;\n\n'.repeat(300)}\`\`\`\n\n`,
    `- first\n\n${'  continued paragraph.\n\n'.repeat(300)}- second\n\n`,
    `> first\n>\n${'> next\n>\n'.repeat(300)}\n`,
    `| A | B |\n| - | - |\n${'| one | two |\n'.repeat(300)}\n`,
  ]) {
    const text = padding + block + '# Tail\n';
    const segments = splitStaticDocument(text);
    expect(segments.join('')).toBe(text);
    expect(segments.some((segment) => segment.includes(block.trim()))).toBe(true);
  }
});


it('waits for pending sections before reporting a missing heading and navigates to a late heading', async () => {
  const tasks = controlledTasks();
  const scrollIntoView = vi.fn();
  const original = HTMLElement.prototype.scrollIntoView;
  HTMLElement.prototype.scrollIntoView = scrollIntoView;
  try {
    const text = '# Beginning\n\n' + 'Paragraph.\n\n'.repeat(1600) + '## Tail\n';
    const container = document.createElement('div');
    document.body.append(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    const onHeadingResult = vi.fn();
    const draw = (heading: string) => <MemoryRouter><I18nProvider>
      <Markdown mode="static" text={text} documentPath="/work/readme.md" headingNavigation={{ path: '/work/readme.md', heading }} onHeadingResult={onHeadingResult} />
    </I18nProvider></MemoryRouter>;
    await act(async () => { root.render(draw('tail')); });
    expect(onHeadingResult).not.toHaveBeenCalled();
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    for (let index = 1; index < splitStaticDocument(text).length; index += 1) await tasks.step();
    expect(onHeadingResult).toHaveBeenLastCalledWith(true);
    expect(onHeadingResult).not.toHaveBeenCalledWith(false);
    await tasks.step();
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
    expect(container.querySelector('[data-markdown-heading="tail"]')?.textContent).toBe('Tail');
    await act(async () => { root.render(draw('absent')); });
    expect(onHeadingResult).toHaveBeenLastCalledWith(false);
  } finally {
    HTMLElement.prototype.scrollIntoView = original;
    tasks.restore();
  }
});

it('streams a 20 KiB multi-block document by reparsing only the trailing active block with zero prefix unmount on settle', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);

  // Build >20 KiB of multi-block Markdown (headings, prose, fenced code, tables, math).
  const sections = Array.from({ length: 24 }, (_, index) => {
    const n = index + 1;
    return [
      `## Section ${n}`,
      '',
      `Section ${n} explains the zero-unmount streaming pipeline with realistic prose density. ${'details '.repeat(90)}`,
      '',
      '```ts',
      `export const block_${n} = ${n};`,
      '```',
      '',
      '| Block | Status |',
      '| --- | --- |',
      `| ${n} | frozen |`,
      '',
    ].join('\n');
  });
  const frozenPrefix = `${sections.join('\n')}\n$$\nE = mc^2\n$$\n\n`;
  expect(frozenPrefix.length).toBeGreaterThan(20_000);

  const draw = (text: string, streaming: boolean) => (
    <MemoryRouter><I18nProvider>
      <Markdown text={text} streaming={streaming} sourceBlockId="stream-20k" />
    </I18nProvider></MemoryRouter>
  );

  // Pre-load math plugin so async math arrival does not skew per-token parse counts.
  await act(async () => { await import('@streamdown/math'); });

  parseCounts.documents = 0;
  parseCounts.blockLexes = 0;
  await act(async () => { root.render(draw(`${frozenPrefix}Tail token 0`, true)); });
  expect(parseCounts.blockLexes).toBe(0);

  const firstHeading = container.querySelector('h2')!;
  const firstCode = container.querySelector('.kiki-cb')!;
  const firstTable = container.querySelector('table')!;
  const mathDisplay = container.querySelector('.katex-display')!;
  expect(firstHeading.textContent).toBe('Section 1');
  expect(mathDisplay).not.toBeNull();

  // Appending 8 tokens to the tail block must only parse and lex the small mutable suffix.
  let currentText = `${frozenPrefix}Tail token 0`;
  for (let token = 1; token <= 8; token += 1) {
    currentText += ` word${token}`;
    const snapshot = currentText;
    const before = parseCounts.documents;
    const charsBefore = parseCounts.parsedChars;
    const lexCharsBefore = parseCounts.suffixLexChars;
    await act(async () => { root.render(draw(snapshot, true)); });
    expect(parseCounts.documents - before).toBe(1);
    expect(parseCounts.parsedChars - charsBefore).toBeLessThan(200);
    expect(parseCounts.suffixLexChars - lexCharsBefore).toBeLessThan(300);
    expect(parseCounts.blockLexes).toBe(0);
    expect(container.querySelector('h2')).toBe(firstHeading);
    expect(container.querySelector('.kiki-cb')).toBe(firstCode);
    expect(container.querySelector('table')).toBe(firstTable);
    expect(container.querySelector('.katex-display')).toBe(mathDisplay);
  }

  // Settling (streaming: true -> false) keeps every frozen prefix DOM node mounted with 0 prefix reparses.
  const beforeSettle = parseCounts.documents;
  await act(async () => { root.render(draw(currentText, false)); });
  expect(parseCounts.documents - beforeSettle).toBeLessThanOrEqual(1);
  expect(parseCounts.blockLexes).toBe(0);
  expect(container.querySelector('h2')).toBe(firstHeading);
  expect(container.querySelector('.kiki-cb')).toBe(firstCode);
  expect(container.querySelector('table')).toBe(firstTable);
  expect(container.querySelector('.katex-display')).toBe(mathDisplay);
  expect(container.textContent).toContain('word8');
});

it('freezes alternating ATX headings and prose without blank lines and preserves fenced ~~~math rendering on streaming and settle', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);

  await act(async () => { await import('@streamdown/math'); });

  const compactSections = Array.from({ length: 40 }, (_, i) =>
    `## Heading ${i + 1}\nCompact paragraph ${i + 1} without blank lines between sections. ${'word '.repeat(100)}`,
  ).join('\n');
  const mathFence = '\n~~~math\nx^2 + y^2 = z^2\n~~~\n';
  const baseText = `${compactSections}${mathFence}Final line`;
  expect(baseText.length).toBeGreaterThan(22_000);

  const draw = (text: string, streaming: boolean) => (
    <MemoryRouter><I18nProvider>
      <Markdown text={text} streaming={streaming} />
    </I18nProvider></MemoryRouter>
  );

  parseCounts.documents = 0;
  parseCounts.parsedChars = 0;
  await act(async () => { root.render(draw(baseText, true)); });
  expect(container.querySelector('.katex')).not.toBeNull();
  expect(container.querySelector('.kiki-cb')).toBeNull();

  const h2First = container.querySelector('h2')!;
  const beforeDocs = parseCounts.documents;
  const beforeChars = parseCounts.parsedChars;
  await act(async () => { root.render(draw(`${baseText} appended`, true)); });
  expect(parseCounts.documents - beforeDocs).toBe(1);
  expect(parseCounts.parsedChars - beforeChars).toBeLessThan(200);
  expect(container.querySelector('h2')).toBe(h2First);

  await act(async () => { root.render(draw(`${baseText} appended`, false)); });
  expect(container.querySelector('h2')).toBe(h2First);
  expect(container.querySelector('.katex')).not.toBeNull();
  expect(container.querySelector('.kiki-cb')).toBeNull();
});

it('keeps O(suffix) incremental parsing and lexing on a 29 KiB streaming reply containing inline $$, inline-code [^n], escaped \\[, and list-marker / list-nested code fence [^n]:', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);

  await act(async () => { await import('@streamdown/math'); });

  const lead = [
    'The cost is $$ per unit in this benchmark.',
    '',
    'Prose \\[as cited in books.',
    '',
    '> Quoted inline code `[^n]` and `$$` must never lock suffix freezing.',
    '',
    '- ```md',
    '  [^n]: Example footnote inside a fence opened on the list-marker line',
    '  ```',
    '',
    '- Example list item',
    '',
    '    ```md',
    '    [^n]: Example footnote inside a list-nested code fence',
    '    ```',
    '',
    '',
  ].join('\n');
  const sections = Array.from({ length: 38 }, (_, i) =>
    `## Section ${i + 1}\n\nDetailed prose for section ${i + 1}. ${'metrics '.repeat(90)}\n\n`,
  ).join('');
  const baseText = `${lead}${sections}Trailing status`;
  expect(baseText.length).toBeGreaterThan(29_000);

  const draw = (text: string, streaming: boolean) => (
    <MemoryRouter><I18nProvider>
      <Markdown text={text} streaming={streaming} />
    </I18nProvider></MemoryRouter>
  );

  parseCounts.documents = 0;
  parseCounts.parsedChars = 0;
  parseCounts.suffixLexChars = 0;
  await act(async () => { root.render(draw(baseText, true)); });
  const firstPara = container.querySelector('p')!;
  expect(firstPara.textContent).toContain('cost is $$ per unit');
  expect(container.querySelector('blockquote code')?.textContent).toBe('[^n]');

  const beforeDocs = parseCounts.documents;
  const beforeChars = parseCounts.parsedChars;
  const beforeLexChars = parseCounts.suffixLexChars;
  await act(async () => { root.render(draw(`${baseText} updated`, true)); });
  expect(parseCounts.documents - beforeDocs).toBe(1);
  expect(parseCounts.parsedChars - beforeChars).toBeLessThan(200);
  // Only the 2 held-back trailing blocks (~750-char section 38 para + tail) are lexed, never the 29 KiB frozen prefix.
  expect(parseCounts.suffixLexChars - beforeLexChars).toBeLessThan(1_000);
  expect(container.querySelector('p')).toBe(firstPara);

  await act(async () => { root.render(draw(`${baseText} updated`, false)); });
  expect(container.querySelector('p')).toBe(firstPara);
  expect(container.textContent).toContain('Trailing status updated');
});

it('keeps already-revealed prefix segments mounted without shrinking when a static document grows past 16 KiB', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);

  const makeBlocks = (count: number) => Array.from(
    { length: count },
    (_, i) => `Paragraph ${i + 1}: ${'delta '.repeat(55)}marker-${i + 1}.\n\n`,
  ).join('');
  const initialText = makeBlocks(42);
  const grownText = makeBlocks(58);
  expect(initialText.length).toBeLessThan(16_000);
  expect(grownText.length).toBeGreaterThan(16_000);

  const draw = (text: string) => (
    <MemoryRouter><I18nProvider>
      <Markdown mode="static" text={text} />
    </I18nProvider></MemoryRouter>
  );

  await act(async () => { root.render(draw(initialText)); });
  expect(container.textContent).toContain('marker-42.');
  const initialLen = container.textContent?.length ?? 0;

  await act(async () => { root.render(draw(grownText)); });
  expect(container.textContent).toContain('marker-42.');
  expect(container.textContent?.length ?? 0).toBeGreaterThanOrEqual(initialLen);

  await vi.waitFor(() => {
    expect(container.textContent).toContain('marker-58.');
  });
});

it('preserves rendered length without collapsing to segment 1 when a plain prose block crosses 16 KiB into StaticDocument', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);

  const plainUnder16k = Array.from(
    { length: 175 },
    (_, i) => `Plain prose paragraph ${i + 1} with deterministic neutral text for continuity verification.`,
  ).join('\n\n');
  const over16kWithTrailingNewlines = `${plainUnder16k}\n\n${Array.from(
    { length: 30 },
    (_, i) => `Trailing paragraph ${i + 1} crossing the sixteen-kilobyte document split threshold.`,
  ).join('\n\n')}\n\n`;
  expect(plainUnder16k.length).toBeGreaterThan(15_000);
  expect(plainUnder16k.length).toBeLessThan(16_000);
  expect(over16kWithTrailingNewlines.length).toBeGreaterThan(16_000);

  const draw = (text: string) => (
    <MemoryRouter><I18nProvider>
      <Markdown text={text} streaming={false} />
    </I18nProvider></MemoryRouter>
  );

  await act(async () => { root.render(draw(plainUnder16k)); });
  const beforeLen = container.textContent?.length ?? 0;
  expect(beforeLen).toBeGreaterThan(14_000);

  await act(async () => { root.render(draw(over16kWithTrailingNewlines)); });
  const immediateAfterLen = container.textContent?.length ?? 0;
  expect(immediateAfterLen).toBeGreaterThanOrEqual(beforeLen);
});
