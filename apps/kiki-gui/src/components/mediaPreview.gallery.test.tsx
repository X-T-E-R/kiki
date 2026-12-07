// @vitest-environment jsdom
import { act, useLayoutEffect, useMemo, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { I18nProvider } from '../i18n';
import { resetMediaOutcomes } from './imageActions';
import { Markdown } from './Markdown';
import { ensureStreamdownRuntime } from './markdown/streamdown-runtime';
import { MediaArtifactList } from './media/MediaArtifactList';
import { MediaPartList, MediaPreviewProvider } from './mediaPreview';
import { LazyMediaLightbox, LazyPreviewWorkspace } from './preview/PreviewLoadBoundary';
import { MediaGalleryOrder, useMediaPreview } from './mediaPreviewContext';
import { MessageRow } from './message/MessageRow';
import { MessageViewContext } from './message/messageViewContext';
import { Transcript } from './Transcript';
import type { MediaRef } from '@kiki/session-core/composer/media';
import { agentTranscriptToBlocks, createViewState, type Block, type MediaRun, type MessageBlock, type SessionViewState, type ToolBlock } from '@kiki/session-core/session';
import { AgentTranscript, TranscriptFactReducer, TranscriptWireAdapter, type AgentTranscriptSnapshot } from '@kiki/transcript';
import { MediaRunRow } from './timeline/FoldRows';
import type { MediaArtifact } from '../lib/mediaSources';
import { ConnectionContext, type ConnectionValue } from '../state/connection';

const connectionState: { client: unknown; scopeId: string } = {
  client: undefined,
  scopeId: 'gallery',
};

const TINY_PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const BATCH_MESSAGE_VIEW_CONTEXT = {
  persona: { id: 'p1', name: 'Bot', description: '' },
  sessionId: 'session',
  internalProse: true,
};

function createFakeMediaClient(names: Readonly<Record<string, string>> = {}) {
  return {
    readingOptions: () => ({}),
    readSessionMediaPreviewBytes: vi.fn(async (_sessionId: string, fileId: string) => ({
      bytes: TINY_PNG_BYTES,
      mime: 'image/png',
      name: names[fileId] ?? `${fileId}.png`,
    })),
    readSessionMediaBytes: vi.fn(async (_sessionId: string, fileId: string) => ({
      bytes: TINY_PNG_BYTES,
      mime: 'image/png',
      name: names[fileId] ?? `${fileId}.png`,
    })),
  };
}

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

function render(node: ReactNode): HTMLDivElement {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  act(() => {
    flushSync(() => {
      root.render(
        <ConnectionContext.Provider value={connectionState as unknown as ConnectionValue}>
          <I18nProvider>{node}</I18nProvider>
        </ConnectionContext.Provider>,
      );
    });
  });
  return container;
}

function rerender(root: Root, node: ReactNode): void {
  act(() => {
    flushSync(() => {
      root.render(
        <ConnectionContext.Provider value={connectionState as unknown as ConnectionValue}>
          <I18nProvider>{node}</I18nProvider>
        </ConnectionContext.Provider>,
      );
    });
  });
}

function showRemoteImages(container: ParentNode): void {
  act(() => {
    for (const button of container.querySelectorAll<HTMLButtonElement>('[data-markdown-remote-image]')) button.click();
  });
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  connectionState.client = undefined;
  vi.stubGlobal('IntersectionObserver', undefined);
  if (typeof URL.createObjectURL !== 'function') {
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:test-media'),
      revokeObjectURL: vi.fn(),
    }));
  }
  await Promise.all([LazyPreviewWorkspace.preload(), LazyMediaLightbox.preload(), ensureStreamdownRuntime()]);
});

afterEach(async () => {
  connectionState.client = undefined;
  for (const root of roots.splice(0)) await act(async () => { root.unmount(); });
  for (const container of containers.splice(0)) container.remove();
  vi.unstubAllGlobals();
});

describe('image gallery', () => {
  it('orders by the block index rather than mount order and ignores another agent', () => {
    const first: MediaRef = { kind: 'image', url: 'https://example.test/first.png', name: 'first.png' };
    const second: MediaRef = { kind: 'image', url: 'https://example.test/second.png', name: 'second.png' };
    const other: MediaRef = { kind: 'image', url: 'https://example.test/other.png', name: 'other.png' };
    const container = render(
      <MediaPreviewProvider sessionId="session">
        <MediaGalleryOrder agentId="main" order={2} blockId="later">
          <MediaPartList media={[second]} />
        </MediaGalleryOrder>
        <MediaGalleryOrder agentId="other" order={0} blockId="foreign">
          <MediaPartList media={[other]} />
        </MediaGalleryOrder>
        <MediaGalleryOrder agentId="main" order={1} blockId="earlier">
          <MediaPartList media={[first]} />
        </MediaGalleryOrder>
      </MediaPreviewProvider>,
    );
    expect(container.querySelector('img')).toBeNull();
    act(() => {
      for (const button of container.querySelectorAll<HTMLButtonElement>('[data-markdown-remote-image]')) {
        if (!button.textContent?.includes('other.png')) button.click();
      }
    });
    const open = (name: string) => container.querySelector<HTMLButtonElement>(`img[alt="${name}"]`)!.closest('button')!;
    act(() => { open('second.png').click(); });
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('2 / 2');
    expect(dialog?.querySelector('img')?.getAttribute('src')).toBe(second.url);
    act(() => { dialog?.querySelector<HTMLButtonElement>('[aria-label="Previous image"]')?.click(); });
    expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe(first.url);
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('other.png');
  });

  it('keeps registered images after the thumbnails unmount and can leave a broken image', () => {
    const first: MediaRef = { kind: 'image', url: 'https://example.test/keep-a.png', name: 'keep-a.png' };
    const second: MediaRef = { kind: 'image', url: 'https://example.test/keep-b.png', name: 'keep-b.png' };
    function Open({ item }: { item: MediaRef }) {
      const preview = useMediaPreview();
      return <button type="button" data-open-kept onClick={() => { preview?.openGalleryImage?.(item, 'main'); }}>open</button>;
    }
    const container = render(<MediaPreviewProvider sessionId="session"><MediaPartList media={[first, second]} /><Open item={first} /></MediaPreviewProvider>);
    showRemoteImages(container);
    expect(container.querySelectorAll('img')).toHaveLength(2);
    rerender(roots[0]!, <MediaPreviewProvider sessionId="session"><Open item={first} /></MediaPreviewProvider>);
    expect(container.querySelector('img')).toBeNull();
    act(() => { container.querySelector<HTMLButtonElement>('[data-open-kept]')!.click(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('1 / 2');
    act(() => { document.querySelector('[role="dialog"] img')?.dispatchEvent(new Event('error')); });
    expect(document.querySelector('[role="alert"]')).not.toBeNull();
    act(() => { document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click(); });
    expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe(second.url);
  });

  it('restores only the url thumbnail whose viewer retry loaded', () => {
    resetMediaOutcomes();
    const broken: MediaRef = { kind: 'image', url: 'https://example.test/broken.png', name: 'broken.png' };
    const kept: MediaRef = { kind: 'image', url: 'https://example.test/kept.png', name: 'kept.png' };
    const foreign: MediaRef = { kind: 'image', url: 'https://example.test/foreign.png', name: 'foreign.png' };
    const container = render(
      <MediaPreviewProvider sessionId="session">
        <MediaGalleryOrder agentId="other" order={0} blockId="foreign">
          <MediaPartList media={[foreign]} />
        </MediaGalleryOrder>
        <MediaGalleryOrder agentId="main" order={0} blockId="main">
          <MediaPartList media={[broken, kept]} />
        </MediaGalleryOrder>
      </MediaPreviewProvider>,
    );
    showRemoteImages(container);
    const keptImage = container.querySelector<HTMLImageElement>('img[alt="kept.png"]')!;
    const foreignImage = container.querySelector<HTMLImageElement>('img[alt="foreign.png"]')!;
    act(() => { container.querySelector('img[alt="broken.png"]')!.dispatchEvent(new Event('error')); });
    expect(container.querySelector('[data-media-broken="decode"]')).not.toBeNull();
    act(() => { keptImage.closest('button')!.click(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('2 / 2');
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('foreign.png');
    act(() => { document.querySelector<HTMLButtonElement>('[aria-label="Previous image"]')!.click(); });
    act(() => { document.querySelector('[role="dialog"] img')!.dispatchEvent(new Event('error')); });
    act(() => { document.querySelector<HTMLButtonElement>('[role="dialog"] [role="alert"] button')!.click(); });
    act(() => { document.querySelector('[role="dialog"] img')!.dispatchEvent(new Event('load')); });
    expect(container.querySelector('[data-media-broken]')).toBeNull();
    expect(container.querySelector('img[alt="broken.png"]')?.getAttribute('src')).toBe(broken.url);
    expect(container.querySelector('img[alt="kept.png"]')).toBe(keptImage);
    expect(container.querySelector('img[alt="foreign.png"]')).toBe(foreignImage);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('1 / 2');
  });

  it('uses the original mixed-media slot for a folded image and opens a single gallery occurrence', () => {
    const image: MediaRef = { kind: 'image', url: 'https://example.test/visual.png', name: 'visual.png' };
    const tool: ToolBlock = {
      kind: 'tool', id: 'mixed-tool', toolCallId: 'mixed-call', name: 'ReadMediaFile', status: 'done',
      argsText: '', args: {}, display: undefined, description: undefined, output: undefined,
      isError: undefined, durationMs: undefined, progressText: undefined,
      media: [{ kind: 'file', fileId: 'notes', name: 'notes.txt' }, image],
    };
    const run: MediaRun = { kind: 'media-run', id: 'media-mixed', turnId: 't1', members: [tool], latest: false };
    const unloaded: ToolBlock = { ...tool, id: 'unloaded-tool', toolCallId: 'unloaded-call', media: [{ kind: 'image', url: 'https://example.test/unloaded.png' }] };
    const view = { sessionId: 'session', blocks: [tool, unloaded] } as unknown as SessionViewState;
    const container = render(<MediaPreviewProvider sessionId="session" sessionViewState={view}>
      <MediaRunRow run={run} agentId="main" blockOrder={new Map([['mixed-tool', 0]])} />
    </MediaPreviewProvider>);
    expect(container.querySelectorAll('[data-media-thumb]')).toHaveLength(1);
    showRemoteImages(container);
    act(() => { container.querySelector<HTMLButtonElement>('[data-media-thumb] button')!.click(); });
    expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe(image.url);
    expect(document.querySelector('[role="dialog"] [aria-label="Next image"]')).toBeNull();
    expect(document.querySelector('[role="dialog"] [aria-label="Previous image"]')).toBeNull();
  });

  it('renders a bounded wire result with two attachments and only its first output image once per call', async () => {
    connectionState.client = createFakeMediaClient();
    const originals = [
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGOYai27z02DoTdQdFeCCgAfDQRLsfu+ogAAAABJRU5ErkJggg==',
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGOQnWrttsCNQXS1sdMuJwActQRLdz7l3wAAAABJRU5ErkJggg==',
    ];
    const image = originals.map((data) => ({ type: 'image_url', imageUrl: { url: `data:image/png;base64,${data}` } }));
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter('main');
    for (const record of [
      { type: 'turn.prompt', turnId: 0, promptId: 'prompt', input: [{ type: 'text', text: 'show both' }], origin: { kind: 'user' } },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' } },
      { type: 'context.append_loop_event', event: { type: 'tool.call', turnId: 0, stepUuid: 'step-1', toolCallId: 'call-1', name: 'ReadMediaFile' } },
      { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: 'call-1', result: { output: [image[0], ...Array.from({ length: 3 }, (_, index) => ({ type: 'text', text: `segment ${index}` })), image[1]] } } },
      { type: 'context.append_loop_event', event: { type: 'tool.call', turnId: 0, stepUuid: 'step-1', toolCallId: 'call-2', name: 'ReadMediaFile' } },
      { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: 'call-2', result: { output: [image[0]] } } },
    ]) reducer.apply(adapter.add(record));
    const rawSnapshot = transcript.snapshot();
    const projected: AgentTranscriptSnapshot = {
      ...rawSnapshot,
      attachments: rawSnapshot.attachments.map((att, index) => ({
        ...att,
        source: att.source?.kind === 'file' ? att.source : { kind: 'file' as const, fileId: `blobref:main:img-${index}` },
      })),
      items: rawSnapshot.items.map((item) => {
        if (item.kind !== 'turn') return item;
        return {
          ...item,
          steps: item.steps.map((step) => ({
            ...step,
            frames: step.frames.map((frame) => {
              if (frame.kind !== 'tool' || frame.toolCallId !== 'call-1') return frame;
              return {
                ...frame,
                output: undefined,
                contentRefs: [{
                  source: { kind: 'frame' as const, id: frame.frameId, turnId: item.turnId, stepId: step.stepId },
                  path: ['output'],
                  kind: 'text' as const,
                  offset: 9,
                  total: 4096,
                  revision: 'rev-call-1',
                }],
              };
            }),
          })),
        };
      }),
    };
    const blocks = agentTranscriptToBlocks({ agent_id: 'main', ...projected });
    const tools = blocks.filter((block): block is ToolBlock => block.kind === 'tool');
    expect(tools).toHaveLength(2);
    const tool = tools[0]!;
    expect(tool.outputPending).toBe(true);
    expect(tool.media).toHaveLength(2);
    expect(tool.media![0]?.fileId).not.toBe(tool.media![1]?.fileId);
    expect(tools[1]?.media).toHaveLength(1);
    const view = { sessionId: 'session', blocks } as unknown as SessionViewState;
    const run: MediaRun = { kind: 'media-run', id: 'media-bounded', turnId: 't1', members: tools, latest: false };
    const order = new Map(tools.map((block) => [block.id, blocks.indexOf(block)]));
    const container = render(<MediaPreviewProvider sessionId="session" sessionViewState={view}>
      <MediaRunRow run={run} agentId="main" blockOrder={order} />
    </MediaPreviewProvider>);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const thumbs = container.querySelectorAll('[data-media-thumb]');
    expect(thumbs).toHaveLength(3);
    act(() => { thumbs[0]!.querySelector('button')!.click(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('1 / 3');
    act(() => { document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('2 / 3');
    act(() => { document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('3 / 3');
  });

  it('opens a 5,000-image session gallery with bounded filmstrip thumbnail nodes', () => {
    const count = 5000;
    const blocks = Array.from({ length: count }, (_, index) => ({
      kind: 'tool' as const,
      id: `tool-${index}`,
      toolCallId: `call-${index}`,
      name: 'ReadMediaFile',
      status: 'done' as const,
      argsText: '',
      args: {},
      display: undefined,
      description: undefined,
      output: undefined,
      isError: undefined,
      durationMs: undefined,
      progressText: undefined,
      media: [{ kind: 'image' as const, url: `data:image/png;base64,AA${index}`, name: `shot-${index}.png` }],
    }));
    const target = blocks[1234]!.media![0]!;
    function OpenTarget() {
      const preview = useMediaPreview();
      return (
        <button type="button" data-open-huge-gallery onClick={() => { preview?.openGalleryImage?.(target, 'main'); }}>
          open
        </button>
      );
    }
    const view = { sessionId: 'session-huge', blocks } as unknown as SessionViewState;
    const container = render(
      <MediaPreviewProvider sessionId="session-huge" sessionViewState={view}>
        <OpenTarget />
      </MediaPreviewProvider>,
    );
    act(() => { container.querySelector<HTMLButtonElement>('[data-open-huge-gallery]')!.click(); });
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('1235 / 5000');
    expect(dialog.querySelectorAll('[data-lightbox-thumb]').length).toBeLessThanOrEqual(40);
    expect(dialog.querySelectorAll('img').length).toBeLessThanOrEqual(41);
  });

  it('keeps true updated block order after virtualized unmount, older-history prepend, and mid-list turn expansion', () => {
    const imgOld0: MediaRef = { kind: 'image', url: 'data:image/png;base64,OLD0', name: 'old-0.png' };
    const imgOld1: MediaRef = { kind: 'image', url: 'data:image/png;base64,OLD1', name: 'old-1.png' };
    const imgMid: MediaRef = { kind: 'image', url: 'data:image/png;base64,MID', name: 'mid.png' };
    const imgLater: MediaRef = { kind: 'image', url: 'data:image/png;base64,LATER', name: 'later.png' };
    const makeBlock = (id: string, media: MediaRef): Block => ({
      kind: 'assistant',
      id,
      text: '',
      media: [media],
      streaming: false,
      createdAt: undefined,
    });
    const laterBlock = makeBlock('block-later', imgLater);
    const initialView = { sessionId: 'session', blocks: [laterBlock] } as unknown as SessionViewState;

    function Open({ item }: { item: MediaRef }) {
      const preview = useMediaPreview();
      return <button type="button" data-open onClick={() => { preview?.openGalleryImage?.(item, 'main'); }}>open</button>;
    }

    // Mount laterBlock at stale index 0 so it registers order [0, 1, 0].
    const container = render(
      <MediaPreviewProvider sessionId="session" sessionViewState={initialView}>
        <MediaGalleryOrder agentId="main" order={0} blockId="block-later">
          <MediaPartList media={[imgLater]} />
        </MediaGalleryOrder>
        <Open item={imgOld0} />
      </MediaPreviewProvider>,
    );

    // Virtualizer unmounts block-later, older history prepends 2 blocks, and a mid-list turn expands.
    const expandedView = {
      sessionId: 'session',
      blocks: [
        makeBlock('block-old-0', imgOld0),
        makeBlock('block-old-1', imgOld1),
        makeBlock('block-mid', imgMid),
        laterBlock,
      ],
    } as unknown as SessionViewState;

    rerender(
      roots[0]!,
      <MediaPreviewProvider sessionId="session" sessionViewState={expandedView}>
        <Open item={imgOld0} />
      </MediaPreviewProvider>,
    );

    // Open at old-0 and walk forward: must traverse old-0 -> old-1 -> mid -> later (never stale later at front).
    act(() => { container.querySelector<HTMLButtonElement>('[data-open]')!.click(); });
    const seen: (string | null)[] = [];
    for (let step = 0; step < 4; step += 1) {
      seen.push(document.querySelector('[role="dialog"] img')?.getAttribute('src') ?? null);
      if (step < 3) {
        act(() => { document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click(); });
      }
    }
    expect(seen).toEqual([imgOld0.url, imgOld1.url, imgMid.url, imgLater.url]);

    // While lightbox is open on later (4 / 4), prepend an even older block: stay anchored on later (5 / 5).
    const imgAncient: MediaRef = { kind: 'image', url: 'data:image/png;base64,ANCIENT', name: 'ancient.png' };
    const furtherPrependedView = {
      sessionId: 'session',
      blocks: [makeBlock('block-ancient', imgAncient), ...expandedView.blocks],
    } as unknown as SessionViewState;
    rerender(
      roots[0]!,
      <MediaPreviewProvider sessionId="session" sessionViewState={furtherPrependedView}>
        <Open item={imgOld0} />
      </MediaPreviewProvider>,
    );
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('5 / 5');
    expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe(imgLater.url);
  });

  it('orders multi-paragraph streaming Markdown images strictly by document offset rather than per-chunk reset or alphabet', () => {
    const zUrl = 'https://example.test/z.png';
    const aUrl = 'https://example.test/a.png';
    const markdown = `See figure:\n![z](${zUrl})\n\n![a](${aUrl})`;
    const container = render(
      <MediaPreviewProvider sessionId="session">
        <MediaGalleryOrder agentId="main" order={0} blockId="md-stream">
          <Markdown text={markdown} streaming />
        </MediaGalleryOrder>
      </MediaPreviewProvider>,
    );
    showRemoteImages(container);
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('button.kiki-md-img-trigger')];
    expect(buttons).toHaveLength(2);
    // Click first image (z.png): must be 1 / 2, and Next must advance to a.png (2 / 2).
    act(() => { buttons[0]!.click(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('1 / 2');
    expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe(zUrl);
    act(() => { document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('2 / 2');
    expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe(aUrl);
  });

  it('keeps monotonic order across multi-segment StaticDocument and raw HTML img nodes without AST positions', async () => {
    const zUrl = 'https://example.test/seg-z.png';
    const rawMidUrl = 'https://example.test/seg-raw-mid.png';
    const aUrl = 'https://example.test/seg-a.png';
    const filler = Array.from({ length: 180 }, (_, idx) => `Paragraph ${idx} `.repeat(8)).join('\n\n');
    const longStaticMarkdown = `Lead text:\n![z](${zUrl})\n\n<img src="${rawMidUrl}" alt="raw-mid" />\n\n${filler}\n\n![a](${aUrl})`;
    expect(longStaticMarkdown.length).toBeGreaterThan(16_000);
    const container = render(
      <MediaPreviewProvider sessionId="session">
        <MediaGalleryOrder agentId="main" order={0} blockId="static-long">
          <Markdown text={longStaticMarkdown} mode="static" />
        </MediaGalleryOrder>
      </MediaPreviewProvider>,
    );
    // Let StaticDocument progressive segment timers flush all segments.
    for (let tick = 0; tick < 15; tick += 1) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    }
    showRemoteImages(container);
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('button.kiki-md-img-trigger')];
    expect(buttons).toHaveLength(3);
    act(() => { buttons[0]!.click(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('1 / 3');
    expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe(zUrl);
    act(() => { document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('2 / 3');
    expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe(rawMidUrl);
    act(() => { document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('3 / 3');
    expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe(aUrl);
  });

  it('registers kimi-file Markdown images once in document order before block attachments without lane-1 collision', async () => {
    connectionState.client = createFakeMediaClient({
      'md-z': 'md-z.png',
      'md-a': 'md-a.png',
      'att-1': 'att-1.png',
    });
    const markdown = 'First:\n![first](kimi-file://md-z)\n\n![second](kimi-file://md-a)';
    const assistantBlock: Block = {
      kind: 'assistant',
      id: 'asst-md-daemon',
      text: markdown,
      media: [{ kind: 'image', fileId: 'att-1', name: 'att-1.png' }],
      streaming: false,
      createdAt: undefined,
    };
    const view = { sessionId: 'session', blocks: [assistantBlock] } as unknown as SessionViewState;
    const container = render(
      <MediaPreviewProvider sessionId="session" sessionViewState={view}>
        <MediaGalleryOrder agentId="main" order={0} blockId="asst-md-daemon">
          <Markdown text={markdown} streaming />
          <MediaPartList media={assistantBlock.media!} />
        </MediaGalleryOrder>
      </MediaPreviewProvider>,
    );
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const thumbButtons = [...container.querySelectorAll<HTMLButtonElement>('button')].filter(
      (btn) => btn.querySelector('img') !== null,
    );
    expect(thumbButtons).toHaveLength(3);

    // Click the second inline kimi-file image (md-a): must open at 2 / 3 with zero duplicates.
    act(() => { thumbButtons[1]!.click(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('2 / 3');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('md-a.png');

    act(() => { document.querySelector<HTMLButtonElement>('[aria-label="Previous image"]')!.click(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('1 / 3');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('md-z.png');

    act(() => { document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click(); });
    act(() => { document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('3 / 3');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('att-1.png');
  });

  it('preserves exact non-alphabetical order in MediaArtifactList and MessageRow with zero slot-0 collisions', async () => {
    connectionState.client = createFakeMediaClient({
      'art-z': 'z-art.png',
      'art-a': 'a-art.png',
      'art-m': 'm-art.png',
      'msg-z': 'z-msg.png',
      'msg-a': 'a-msg.png',
      'msg-m': 'm-msg.png',
    });
    const artifacts: MediaArtifact[] = [
      { id: '1', kind: 'image', role: 'original', complete: true, file_id: 'art-z', name: 'z-art.png', mime: 'image/png', bytes: 10 },
      { id: '2', kind: 'image', role: 'original', complete: true, file_id: 'art-a', name: 'a-art.png', mime: 'image/png', bytes: 10 },
      { id: '3', kind: 'image', role: 'original', complete: true, file_id: 'art-m', name: 'm-art.png', mime: 'image/png', bytes: 10 },
    ];
    const messageBlock: MessageBlock = {
      kind: 'message',
      id: 'msg-multi',
      origin: 'send_message',
      status: 'sent',
      text: 'Delivered images',
      attachments: [
        { blobId: 'msg-z', path: 'z-msg.png', kind: 'image', mimeType: 'image/png' },
        { blobId: 'msg-a', path: 'a-msg.png', kind: 'image', mimeType: 'image/png' },
        { blobId: 'msg-m', path: 'm-msg.png', kind: 'image', mimeType: 'image/png' },
      ],
      deliveredTo: ['internal'],
    };
    const container = render(
      <MediaPreviewProvider sessionId="session">
        <MediaGalleryOrder agentId="main" order={0} blockId="job-block">
          <MediaArtifactList artifacts={artifacts} sessionId="session" agentId="main" />
        </MediaGalleryOrder>
        <MediaGalleryOrder agentId="main" order={1} blockId="msg-multi">
          <MessageRow
            block={messageBlock}
            speaker={{ id: 'bot', name: 'Bot' }}
            continued={false}
            currentSessionId="session"
          />
        </MediaGalleryOrder>
      </MediaPreviewProvider>,
    );
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('button')].filter(
      (btn) => btn.querySelector('img') !== null,
    );
    expect(buttons).toHaveLength(6);

    act(() => { buttons[0]!.click(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const titles: string[] = [];
    for (let step = 0; step < 6; step += 1) {
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.textContent).toContain(`${step + 1} / 6`);
      titles.push(dialog.querySelector('[title]')?.getAttribute('title') ?? '');
      if (step < 5) {
        act(() => { dialog.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click(); });
        await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      }
    }
    expect(titles).toEqual(['z-art.png', 'a-art.png', 'm-art.png', 'z-msg.png', 'a-msg.png', 'm-msg.png']);
  });

  it('handles ToolBlock output media, unmounted tools, and duplicate occurrences of the same file with unique filmstrip keys', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      connectionState.client = createFakeMediaClient({ 'same-file': 'same.png' });
      const unmountedTool: ToolBlock = {
        kind: 'tool',
        id: 'tool-0',
        toolCallId: 'c0',
        name: 'ReadMediaFile',
        status: 'done',
        argsText: '',
        args: {},
        display: undefined,
        description: undefined,
        output: [{ type: 'image_url', imageUrl: { url: 'data:image/png;base64,UNMOUNTED' } }],
        isError: undefined,
        durationMs: undefined,
        progressText: undefined,
      };
      const dupTool1: ToolBlock = {
        ...unmountedTool,
        id: 'tool-1',
        toolCallId: 'c1',
        output: undefined,
        media: [{ kind: 'image', fileId: 'same-file', name: 'same.png' }],
      };
      const dupTool2: ToolBlock = {
        ...unmountedTool,
        id: 'tool-2',
        toolCallId: 'c2',
        output: undefined,
        media: [{ kind: 'image', fileId: 'same-file', name: 'same.png' }],
      };
      const view = { sessionId: 'session', blocks: [unmountedTool, dupTool1, dupTool2] } as unknown as SessionViewState;
      const run: MediaRun = { kind: 'media-run', id: 'run-dup', turnId: 't1', members: [dupTool1, dupTool2], latest: true };
      const order = new Map([['tool-1', 1], ['tool-2', 2]]);
      const container = render(
        <MediaPreviewProvider sessionId="session" sessionViewState={view}>
          <MediaRunRow run={run} agentId="main" blockOrder={order} />
        </MediaPreviewProvider>,
      );
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      const thumbs = container.querySelectorAll('[data-media-thumb] button');
      expect(thumbs).toHaveLength(2);

      // Click the second occurrence of same-file: must open 3 / 3 (after unmounted tool-0 and first dup tool-1).
      act(() => { (thumbs[1] as HTMLButtonElement).click(); });
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain('3 / 3');
      expect(document.querySelectorAll('[data-lightbox-thumb]')).toHaveLength(3);

      // Click first filmstrip thumb: jumps to unmounted tool-0's output image.
      act(() => { document.querySelector<HTMLButtonElement>('[data-lightbox-thumb="0"]')!.click(); });
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain('1 / 3');
      expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe('data:image/png;base64,UNMOUNTED');

      // Zero React duplicate key warnings.
      const keyWarnings = errorSpy.mock.calls.filter((args) => String(args[0]).includes('same key'));
      expect(keyWarnings).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('tracks live subagent blocks after prepend independently from main even with colliding blockIds', () => {
    const mainImg: MediaRef = { kind: 'image', url: 'data:image/png;base64,MAIN', name: 'main.png' };
    const subOldImg: MediaRef = { kind: 'image', url: 'data:image/png;base64,SUBOLD', name: 'sub-old.png' };
    const subLaterImg: MediaRef = { kind: 'image', url: 'data:image/png;base64,SUBLATER', name: 'sub-later.png' };

    const mainView = {
      sessionId: 'session',
      blocks: [{ kind: 'assistant', id: 'shared-id', text: '', media: [mainImg], streaming: false, createdAt: undefined }],
    } as unknown as SessionViewState;

    const subLaterBlock: Block = {
      kind: 'assistant',
      id: 'shared-id',
      text: '',
      media: [subLaterImg],
      streaming: false,
      createdAt: undefined,
    };
    const subOldBlock: Block = {
      kind: 'assistant',
      id: 'sub-old',
      text: '',
      media: [subOldImg],
      streaming: false,
      createdAt: undefined,
    };

    function SubagentHarness({ subBlocks, mountLater }: { subBlocks: readonly Block[]; mountLater: boolean }) {
      const preview = useMediaPreview();
      const owner = useMemo(() => ({}), []);
      useLayoutEffect(() => {
        preview?.registerAgentBlocks?.('sub-1', owner, subBlocks);
      }, [preview, owner, subBlocks]);
      useLayoutEffect(() => () => {
        preview?.registerAgentBlocks?.('sub-1', owner, undefined);
      }, [preview, owner]);
      return (
        <>
          {mountLater ? (
            <MediaGalleryOrder agentId="sub-1" order={0} blockId="shared-id">
              <MediaPartList media={[subLaterImg]} agentId="sub-1" />
            </MediaGalleryOrder>
          ) : null}
          <button
            type="button"
            data-open-sub
            onClick={() => { preview?.openGalleryImage?.(subOldImg, 'sub-1'); }}
          >
            open sub
          </button>
        </>
      );
    }

    // Initially sub-1 has only subLaterBlock at index 0 (colliding blockId 'shared-id' with main).
    const container = render(
      <MediaPreviewProvider sessionId="session" sessionViewState={mainView}>
        <SubagentHarness subBlocks={[subLaterBlock]} mountLater />
      </MediaPreviewProvider>,
    );

    // Subagent history prepends subOldBlock and virtualizer unmounts subLaterBlock.
    rerender(
      roots[0]!,
      <MediaPreviewProvider sessionId="session" sessionViewState={mainView}>
        <SubagentHarness subBlocks={[subOldBlock, subLaterBlock]} mountLater={false} />
      </MediaPreviewProvider>,
    );

    act(() => { container.querySelector<HTMLButtonElement>('[data-open-sub]')!.click(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('1 / 2');
    expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe(subOldImg.url);
    act(() => { document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('2 / 2');
    expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe(subLaterImg.url);
  });

  it('preserves live subagent gallery order when a second coexisting view unmounts', () => {
    const subOldImg: MediaRef = { kind: 'image', url: 'data:image/png;base64,COEXISTOLD', name: 'old.png' };
    const subLaterImg: MediaRef = { kind: 'image', url: 'data:image/png;base64,COEXISTLATER', name: 'later.png' };
    const subOldBlock: Block = {
      kind: 'assistant',
      id: 'sub-old',
      text: '',
      media: [subOldImg],
      streaming: false,
      createdAt: undefined,
    };
    const subLaterBlock: Block = {
      kind: 'assistant',
      id: 'sub-later',
      text: '',
      media: [subLaterImg],
      streaming: false,
      createdAt: undefined,
    };

    function AgentBlocksRegistrar({ agentId, blocks }: { agentId: string; blocks: readonly Block[] }) {
      const preview = useMediaPreview();
      const owner = useMemo(() => ({}), []);
      useLayoutEffect(() => {
        preview?.registerAgentBlocks?.(agentId, owner, blocks);
      }, [preview, agentId, owner, blocks]);
      useLayoutEffect(() => () => {
        preview?.registerAgentBlocks?.(agentId, owner, undefined);
      }, [preview, agentId, owner]);
      return null;
    }

    function SubOpener() {
      const preview = useMediaPreview();
      return (
        <button type="button" data-open-coexist onClick={() => { preview?.openGalleryImage?.(subOldImg, 'sub-1'); }}>
          open
        </button>
      );
    }

    const initialBlocks = [subLaterBlock];
    const prependedBlocks = [subOldBlock, subLaterBlock];
    const container = render(
      <MediaPreviewProvider sessionId="session">
        <AgentBlocksRegistrar agentId="sub-1" blocks={initialBlocks} />
        <AgentBlocksRegistrar agentId="sub-1" blocks={initialBlocks} />
        <MediaGalleryOrder agentId="sub-1" order={0} blockId="sub-later">
          <MediaPartList media={[subLaterImg]} agentId="sub-1" />
        </MediaGalleryOrder>
        <SubOpener />
      </MediaPreviewProvider>,
    );

    // Unmount the second view while the surviving view updates to prepended blocks.
    rerender(
      roots[0]!,
      <MediaPreviewProvider sessionId="session">
        <AgentBlocksRegistrar agentId="sub-1" blocks={prependedBlocks} />
        <MediaGalleryOrder agentId="sub-1" order={0} blockId="sub-later">
          <MediaPartList media={[subLaterImg]} agentId="sub-1" />
        </MediaGalleryOrder>
        <SubOpener />
      </MediaPreviewProvider>,
    );

    act(() => { container.querySelector<HTMLButtonElement>('[data-open-coexist]')!.click(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('1 / 2');
    expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe(subOldImg.url);
    act(() => { document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('2 / 2');
    expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe(subLaterImg.url);
  });

  it('keeps batch SendMessage rows ordered with repeated attachments and remote Markdown images in Transcript', async () => {
    connectionState.client = createFakeMediaClient({
      'dup-img': 'dup.png',
      'tail-img': 'tail.png',
    });
    const remoteUrl = 'https://example.test/batch-remote.png';
    const sourceTool: ToolBlock = {
      kind: 'tool',
      id: 'call-batch-1',
      toolCallId: 'call-batch-1',
      name: 'SendMessage',
      status: 'done',
      argsText: '',
      args: {},
      display: undefined,
      description: undefined,
      output: undefined,
      isError: undefined,
      durationMs: undefined,
      progressText: undefined,
    };
    const msg0: MessageBlock = {
      kind: 'message',
      id: 'call-batch-1:message:0',
      origin: 'send_message',
      status: 'sent',
      text: `First batch:\n![remote](${remoteUrl})`,
      attachments: [
        { blobId: 'dup-img', path: 'dup.png', kind: 'image', mimeType: 'image/png' },
      ],
      deliveredTo: ['user'],
      sourceTool,
      turnId: 't1',
    };
    const msg1: MessageBlock = {
      kind: 'message',
      id: 'call-batch-1:message:1',
      origin: 'send_message',
      status: 'sent',
      text: 'Second batch',
      attachments: [
        { blobId: 'dup-img', path: 'dup.png', kind: 'image', mimeType: 'image/png' },
      ],
      deliveredTo: ['user'],
      sourceTool,
      turnId: 't1',
    };
    const tailBlock: Block = {
      kind: 'assistant',
      id: 'asst-tail',
      text: 'Closing reply',
      media: [{ kind: 'image', fileId: 'tail-img', name: 'tail.png' }],
      streaming: false,
      createdAt: undefined,
      turnId: 't2',
    };
    const blocks: Block[] = [msg0, msg1, tailBlock];
    const transcriptState: SessionViewState = {
      ...createViewState('session'),
      loaded: true,
      transcriptReady: true,
      blocks,
    };

    const originalHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    const originalWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
    const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
    const originalResizeObserver = globalThis.ResizeObserver;

    class StaticResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }

    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) { return Object.hasOwn(this.dataset, 'transcriptScroll') ? 4000 : 40; },
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
      configurable: true,
      get(this: HTMLElement) { return Object.hasOwn(this.dataset, 'transcriptScroll') ? 760 : 0; },
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) { return Object.hasOwn(this.dataset, 'transcriptScroll') ? 4000 : 0; },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) { return Object.hasOwn(this.dataset, 'transcriptScroll') ? 4000 : 0; },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value() {} });
    globalThis.ResizeObserver = StaticResizeObserver as unknown as typeof ResizeObserver;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      for (const viewMode of ['process', 'message'] as const) {
        const container = render(
          <MemoryRouter>
            <QueryClientProvider client={queryClient}>
              <MessageViewContext.Provider value={BATCH_MESSAGE_VIEW_CONTEXT}>
                <MediaPreviewProvider sessionId="session" sessionViewState={transcriptState}>
                  <Transcript
                    state={transcriptState}
                    agentId="main"
                    view={viewMode}
                    onLoadOlder={() => Promise.resolve(false)}
                    onResolveApproval={() => Promise.resolve()}
                    onAnswerQuestion={() => Promise.resolve()}
                    onDismissQuestion={() => Promise.resolve()}
                  />
                </MediaPreviewProvider>
              </MessageViewContext.Provider>
            </QueryClientProvider>
          </MemoryRouter>,
        );
        await act(async () => { await Promise.resolve(); await Promise.resolve(); });
        showRemoteImages(container);
        await act(async () => { await Promise.resolve(); await Promise.resolve(); });

        // Order must be: 1/4 remoteUrl (msg0 lane 0), 2/4 dup.png (msg0 lane 1),
        // 3/4 dup.png (msg1 lane 1), 4/4 tail.png (tailBlock lane 1).
        const remoteTrigger = container.querySelector<HTMLButtonElement>('button.kiki-md-img-trigger');
        expect(remoteTrigger).not.toBeNull();
        act(() => { remoteTrigger!.click(); });
        await act(async () => { await Promise.resolve(); await Promise.resolve(); });
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain('1 / 4');
        expect(document.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe(remoteUrl);

        act(() => { document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click(); });
        await act(async () => { await Promise.resolve(); await Promise.resolve(); });
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain('2 / 4');
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain('dup.png');

        act(() => { document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click(); });
        await act(async () => { await Promise.resolve(); await Promise.resolve(); });
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain('3 / 4');
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain('dup.png');

        act(() => { document.querySelector<HTMLButtonElement>('[aria-label="Next image"]')!.click(); });
        await act(async () => { await Promise.resolve(); await Promise.resolve(); });
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain('4 / 4');
        expect(document.querySelector('[role="dialog"]')?.textContent).toContain('tail.png');

        // Unmount before testing the next view mode.
        const root = roots.pop()!;
        act(() => { flushSync(() => { root.unmount(); }); });
        containers.pop()?.remove();
      }
    } finally {
      queryClient.clear();
      globalThis.ResizeObserver = originalResizeObserver;
      const restore = (key: PropertyKey, desc: PropertyDescriptor | undefined) => {
        if (desc === undefined) delete (HTMLElement.prototype as unknown as Record<PropertyKey, unknown>)[key];
        else Object.defineProperty(HTMLElement.prototype, key, desc);
      };
      restore('offsetHeight', originalHeight);
      restore('offsetWidth', originalWidth);
      restore('clientHeight', originalClientHeight);
      restore('scrollHeight', originalScrollHeight);
      restore('scrollTo', originalScrollTo);
    }
  });
});
