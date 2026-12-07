// @vitest-environment jsdom

import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { API_CODES, ApiError } from '@kiki/session-core/transport';
import { browserHost, HostProvider, type HostAdapter } from '#/host';
import { I18nProvider } from '#/i18n';
import { applyTheme, isDarkTheme } from '#/lib/theme';
import { ConnectionContext, type ConnectionValue } from '#/state/connection';
import type { PreviewTab } from '#/state/previewWorkspace';
import { PluginPanelHost } from '../capabilities/PluginPanelHost';
import { CodeEditor } from '../CodeEditor';
import { parseSvgRasterDimensions } from '../imageActions';
import { ImageViewport } from '../ImageViewport';
import { KikiMarkdownPre } from '../markdown/KikiCodeBlock';
import { MarkdownFileImage } from '../markdown/MarkdownFileImage';
import { MediaPartList } from '../mediaParts';
import { MediaPreviewContext, type MediaPreviewApi } from '../mediaPreviewContext';
import { PreviewAttachmentView } from './AttachmentTabView';
import { DocumentTabView } from './DocumentTabView';
import { ImageTabView } from './ImageTabView';
import { AudioTabView, VideoTabView } from './MediaTabView';
import { PreviewHeaderSlotProvider } from './PreviewHeaderSlot';
import { PreviewTabStrip } from './TabStrip';
import { PreviewWebView } from './WebTabView';

const mermaidRenderSpy = vi.hoisted(() => vi.fn(async (_id: string, code: string) => ({
  svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><text>${code}</text></svg>`,
})));
const getMermaidSpy = vi.hoisted(() => vi.fn((_config?: { theme?: string }) => ({
  render: mermaidRenderSpy,
})));

vi.mock('@streamdown/mermaid', () => ({
  mermaid: {
    name: 'mermaid',
    type: 'diagram',
    language: 'mermaid',
    getMermaid: getMermaidSpy,
  },
}));

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  applyTheme('light');
  getMermaidSpy.mockClear();
  mermaidRenderSpy.mockClear();
  if (typeof URL.createObjectURL !== 'function') {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:mock-url'),
    });
  }
  if (typeof URL.revokeObjectURL !== 'function') {
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
  }
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  for (const container of containers.splice(0)) {
    container.remove();
  }
  applyTheme('light');
  vi.restoreAllMocks();
});

async function flush(steps = 8): Promise<void> {
  await act(async () => {
    for (let index = 0; index < steps; index += 1) {
      await Promise.resolve();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function mount(element: ReactElement): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div');
  document.body.append(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(element);
  });
  return { container, root };
}

function withConnection(client: Record<string, unknown>, overrides: Partial<ConnectionValue> = {}): ConnectionValue {
  return {
    client: client as never,
    scopeId: 'local:main',
    connectionSource: 'desktop',
    config: { url: 'http://127.0.0.1:4100' },
    meta: { server_id: 'srv-1' },
    ...overrides,
  } as unknown as ConnectionValue;
}

describe('P0-2/P0-3/P1-3/P2-5: PluginPanelHost & WebTabView', () => {
  it('renders PluginPanelHost with fullscreen allowance, light isolation, and relative baseUrl', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const client = {
      baseUrl: '/kiki',
      getPluginPanelDocument: vi.fn(async () => ({ html: '<p>ok</p>', url: '/plugin-panel/doc-1' })),
    };
    const { container } = mount(
      <QueryClientProvider client={queryClient}>
        <I18nProvider>
          <HostProvider host={browserHost}>
            <ConnectionContext.Provider value={withConnection(client)}>
              <PluginPanelHost pluginId="kiki-phone" panelId="screen" title="Phone" />
            </ConnectionContext.Provider>
          </HostProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
    await flush();
    const iframe = container.querySelector<HTMLIFrameElement>('iframe[data-plugin-panel="kiki-phone:screen"]');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('src')).toBe(`${window.location.origin}/plugin-panel/doc-1`);
    expect(iframe?.getAttribute('allow')).toBe('fullscreen');
    expect(iframe?.hasAttribute('allowfullscreen')).toBe(true);
    expect(iframe?.className).toContain('bg-white');
    expect(iframe?.style.colorScheme).toBe('light');
  });

  it('renders PreviewWebView with fullscreen, light isolation, and persistent Open-in-Browser control after onLoad', () => {
    const { container } = mount(
      <I18nProvider>
        <HostProvider host={browserHost}>
          <PreviewHeaderSlotProvider value={{ unifiedHead: false, paneWidth: 360, widthTier: 'compact', actionsSlot: null }}>
            <PreviewWebView
              tabKey="web:https://example.com"
              url="https://example.com"
              visible
            />
          </PreviewHeaderSlotProvider>
        </HostProvider>
      </I18nProvider>,
    );
    const iframe = container.querySelector<HTMLIFrameElement>('iframe[data-preview-web]');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('allow')).toBe('fullscreen');
    expect(iframe?.hasAttribute('allowfullscreen')).toBe(true);
    expect(iframe?.className).toContain('bg-white');
    expect(iframe?.style.colorScheme).toBe('light');
    act(() => {
      iframe?.dispatchEvent(new Event('load'));
    });
    expect(container.querySelector('[data-web-open-external]')).not.toBeNull();
  });
});

describe('P1-1 & P1-2 & P2-3: CodeEditor dark reactivity, Mermaid theme, and MarkdownFileImage %20 resolution', () => {
  it('switches CodeEditor theme compartment reactively on Dark <-> Light changes', async () => {
    applyTheme('dark');
    expect(isDarkTheme()).toBe(true);
    const { container } = mount(
      <CodeEditor
        path="/work/sample.ts"
        value={'const answer = 42;\nexport default answer;\n'}
        generation={1}
        readOnly
        searchNonce={0}
        onChange={() => {}}
        ariaLabel="sample.ts"
      />,
    );
    await flush();
    const wrapper = container.querySelector('[data-code-editor="/work/sample.ts"]');
    expect(wrapper?.getAttribute('data-code-editor-theme')).toBe('dark');
    expect(container.querySelector('.cm-editor')).not.toBeNull();

    await act(async () => {
      applyTheme('light');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(wrapper?.getAttribute('data-code-editor-theme')).toBe('light');
  });

  it('re-renders KikiMermaidBlock with theme dark/default when theme flips', async () => {
    applyTheme('dark');
    const { container } = mount(
      <I18nProvider>
        <KikiMarkdownPre>
          <code className="language-mermaid">{'graph TD\nA-->B'}</code>
        </KikiMarkdownPre>
      </I18nProvider>,
    );
    await flush();
    expect(getMermaidSpy).toHaveBeenCalledWith({ theme: 'dark' });
    expect(container.querySelector('[data-mermaid-theme="dark"]')).not.toBeNull();

    await act(async () => {
      applyTheme('light');
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();
    expect(getMermaidSpy).toHaveBeenCalledWith({ theme: 'default' });
    expect(container.querySelector('[data-mermaid-theme="default"]')).not.toBeNull();
  });

  it('resolves percent-encoded %20 and %25 paths in MarkdownFileImage via resolveFileReference without double decoding', async () => {
    const readHostMediaPreviewBytes = vi.fn(async () => ({
      bytes: Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
      mime: 'image/png',
    }));
    const previewApi: MediaPreviewApi = {
      cwd: '/work/docs',
      sessionId: 'sess-1',
      openFile: vi.fn(),
      openImage: vi.fn(),
      openAttachment: vi.fn(),
      previewTabCount: 0,
      previewPanelOpen: false,
      togglePreviewPanel: vi.fn(),
      openAgentPanel: vi.fn(),
      openBuiltinSkill: vi.fn(),
      activeAgentPanelId: undefined,
    };
    mount(
      <I18nProvider>
        <HostProvider host={browserHost}>
          <ConnectionContext.Provider value={withConnection({ readHostMediaPreviewBytes, readingOptions: () => ({}) })}>
            <MediaPreviewContext.Provider value={previewApi}>
              <>
                <MarkdownFileImage src="./my%20figure.png" alt="Chart" />
                <MarkdownFileImage src="./100%25%20done.png" alt="Percent" />
              </>
            </MediaPreviewContext.Provider>
          </ConnectionContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    await flush();
    expect(readHostMediaPreviewBytes).toHaveBeenCalledWith('/work/docs/my figure.png', expect.anything());
    expect(readHostMediaPreviewBytes).toHaveBeenCalledWith('/work/docs/100% done.png', expect.anything());
  });
});

describe('P1-4 & P1-5: MediaTabView parity, fileWriteEpoch, and background pause', () => {
  it('pauses AudioTabView and VideoTabView on visible=false unless video is in fullscreen, pauses on fullscreen exit, and surfaces fileWriteEpoch reload', async () => {
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const client = {
      openHostMediaPreview: vi.fn(async () => ({
        preview_id: 'a'.repeat(64),
        url: 'http://127.0.0.1:4100/media-preview/' + 'a'.repeat(64),
        mime: 'video/mp4',
        size: 1024,
        expires_at: Date.now() + 60_000,
      })),
      closeHostMediaPreview: vi.fn(async () => {}),
    };
    const renderVideo = (visible: boolean, fileWriteEpoch = 0) => (
      <I18nProvider>
        <HostProvider host={browserHost}>
          <ConnectionContext.Provider value={withConnection(client)}>
            <VideoTabView
              path="/work/clip.mp4"
              scopeId="local:main"
              visible={visible}
              fileWriteEpoch={fileWriteEpoch}
            />
          </ConnectionContext.Provider>
        </HostProvider>
      </I18nProvider>
    );
    const { container, root } = mount(renderVideo(true, 0));
    await flush();
    const video = container.querySelector<HTMLVideoElement>('video[data-preview-video]');
    expect(video).not.toBeNull();
    Object.defineProperty(video!, 'paused', { configurable: true, value: false });

    // Fullscreen video must NOT be paused when visible flips false
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: video });
    act(() => { root.render(renderVideo(false, 0)); });
    expect(pauseSpy).not.toHaveBeenCalled();

    // Exiting fullscreen while still hidden pauses the video
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
    act(() => { document.dispatchEvent(new Event('fullscreenchange')); });
    expect(pauseSpy).toHaveBeenCalledTimes(1);

    // Non-fullscreen video MUST be paused when visible flips false
    act(() => { root.render(renderVideo(true, 0)); });
    act(() => { root.render(renderVideo(false, 0)); });
    expect(pauseSpy).toHaveBeenCalledTimes(2);

    // fileWriteEpoch bump displays ChangedOnDiskStrip
    act(() => { root.render(renderVideo(true, 1)); });
    expect(container.querySelector('[data-changed-on-disk]')).not.toBeNull();

    // AudioTabView pauses when hidden
    const audioPauseBefore = pauseSpy.mock.calls.length;
    const renderAudio = (visible: boolean) => (
      <I18nProvider>
        <HostProvider host={browserHost}>
          <ConnectionContext.Provider value={withConnection(client)}>
            <AudioTabView
              path="/work/sound.mp3"
              scopeId="local:main"
              visible={visible}
            />
          </ConnectionContext.Provider>
        </HostProvider>
      </I18nProvider>
    );
    const mountedAudio = mount(renderAudio(true));
    await flush();
    const audio = mountedAudio.container.querySelector<HTMLAudioElement>('audio[data-preview-audio]');
    expect(audio).not.toBeNull();
    Object.defineProperty(audio!, 'paused', { configurable: true, value: false });
    act(() => { mountedAudio.root.render(renderAudio(false)); });
    expect(pauseSpy.mock.calls.length).toBe(audioPauseBefore + 1);
  });
});

describe('P1-6: DocumentTabView zoom controls, fileWriteEpoch, and Office EOF clamping', () => {
  it('supports zoom controls, fileWriteEpoch reload notice, and clamps Office EOF page turns', async () => {
    const documentPreview = vi.fn(async (_sessionId: string, req: { page?: number }) => {
      if ((req.page ?? 1) > 1) {
        throw new ApiError({
          code: API_CODES.REQUEST_INVALID,
          msg: 'The document page could not be rendered.',
          data: null,
          source: 'server',
        });
      }
      return {
        kind: 'ready',
        format: 'docx',
        fidelity: 'rendered',
        renderer: 'officecli',
        source: {
          kind: 'workspace',
          name: 'memo.docx',
          media_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          size: 2048,
        },
        navigation: { kind: 'page', page: 1 },
        assets: [{ asset_id: 'a1', mime: 'image/png', url: '/api/sessions/s1/document-preview/assets/a1', width: 800, height: 1000 }],
        read_only: true,
      };
    });
    const readDocumentPreviewAsset = vi.fn(async () => ({
      bytes: Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
      mime: 'image/png',
    }));
    const client = { documentPreview, readDocumentPreviewAsset } as never;

    const renderDoc = (fileWriteEpoch = 0) => (
      <I18nProvider>
        <HostProvider host={browserHost}>
          <DocumentTabView
            source={{ kind: 'workspace', path: '/work/memo.docx' }}
            sessionId="s1"
            client={client}
            fileWriteEpoch={fileWriteEpoch}
          />
        </HostProvider>
      </I18nProvider>
    );

    const { container, root } = mount(renderDoc(0));
    await flush();

    // Zoom controls step up and reset
    const zoomIn = container.querySelector<HTMLButtonElement>('[data-document-zoom-in]');
    const zoomReset = container.querySelector<HTMLButtonElement>('[data-document-zoom-reset]');
    expect(zoomIn).not.toBeNull();
    expect(zoomReset?.textContent).toBe('100%');
    act(() => { zoomIn!.click(); });
    expect(zoomReset?.textContent).toBe('125%');
    act(() => { zoomIn!.click(); });
    expect(zoomReset?.textContent).toBe('150%');
    expect(container.querySelector('[data-preview-document]')?.getAttribute('data-zoom-percent')).toBe('150');
    act(() => { zoomReset!.click(); });
    expect(zoomReset?.textContent).toBe('100%');

    // Office EOF page turn clamps count and disables Next
    const nextBtn = container.querySelector<HTMLButtonElement>('[data-preview-page-control] button:last-child');
    expect(nextBtn?.disabled).toBe(false);
    await act(async () => { nextBtn!.click(); });
    await flush();
    expect(nextBtn?.disabled).toBe(true);

    // fileWriteEpoch triggers ChangedOnDiskStrip
    act(() => { root.render(renderDoc(1)); });
    expect(container.querySelector('[data-changed-on-disk]')).not.toBeNull();
  });
});

describe('P1-7 & P2-1: ImageTabView MIME sniffing, SVG Source toggle, ImageViewport backdrop, SVG viewBox raster, and TabStrip dirtyPaths', () => {
  it('computes crisp raster dimensions for viewBox-only SVGs', () => {
    expect(parseSvgRasterDimensions('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"><path d="M0 0h100"/></svg>')).toEqual({
      width: 512,
      height: 256,
      explicit: false,
    });
    expect(parseSvgRasterDimensions('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300"></svg>')).toEqual({
      width: 400,
      height: 300,
      explicit: true,
    });
    expect(parseSvgRasterDimensions('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4000 2000"></svg>')).toEqual({
      width: 2048,
      height: 1024,
      explicit: false,
    });
  });

  it('cycles transparent image backdrop plate on 1-click in ImageViewport', () => {
    const { container } = mount(
      <I18nProvider>
        <ImageViewport
          src="blob:svg"
          alt="diagram.svg"
          caption="diagram.svg"
        />
      </I18nProvider>,
    );
    const toggle = container.querySelector<HTMLButtonElement>('[data-image-backdrop-toggle]');
    const img = container.querySelector<HTMLImageElement>('img');
    expect(toggle).not.toBeNull();
    expect(img?.getAttribute('data-image-backdrop')).toBe('none');

    act(() => { toggle!.click(); });
    expect(img?.getAttribute('data-image-backdrop')).toBe('checker');
    expect(img?.className).toContain('kiki-image-checkerboard');

    act(() => { toggle!.click(); });
    expect(img?.getAttribute('data-image-backdrop')).toBe('light');
    expect(img?.className).toContain('bg-white');

    act(() => { toggle!.click(); });
    expect(img?.getAttribute('data-image-backdrop')).toBe('none');
  });

  it('sniffs SVG MIME from octet-stream bytes and toggles Rendered <-> Source in ImageTabView', async () => {
    const svgSource = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 40"><line x1="0" y1="20" x2="80" y2="20" stroke="#111"/></svg>';
    const bytes = new TextEncoder().encode(svgSource);
    const createdBlobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      if (obj instanceof Blob) createdBlobs.push(obj);
      return 'blob:svg-preview';
    });
    const client = {
      readHostFileBytes: vi.fn(async () => ({ bytes, mime: 'application/octet-stream', etag: '"e1"' })),
    };

    const { container } = mount(
      <I18nProvider>
        <HostProvider host={browserHost}>
          <ConnectionContext.Provider value={withConnection(client)}>
            <ImageTabView
              path="/work/logo.svg"
              onOpenImage={vi.fn()}
            />
          </ConnectionContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    await flush();
    expect(createdBlobs[0]?.type).toBe('image/svg+xml');
    expect(container.querySelector('[data-svg-view-mode]')).not.toBeNull();

    const sourceBtn = container.querySelector<HTMLButtonElement>('[data-svg-mode="source"]');
    expect(sourceBtn).not.toBeNull();
    act(() => { sourceBtn!.click(); });
    await flush();
    expect(container.querySelector('[data-svg-source-editor]')).not.toBeNull();
    expect(container.querySelector('[data-code-editor="/work/logo.svg"]')).not.toBeNull();
  });

  it('matches normalized dirtyPaths in PreviewTabStrip for relative host-file paths', () => {
    const tab: PreviewTab = {
      kind: 'resource',
      resource: {
        source: { kind: 'host-file', path: 'src/app.ts' },
        type: 'text',
        name: 'app.ts',
      },
    };
    const { container } = mount(
      <I18nProvider>
        <PreviewTabStrip
          tabs={[tab]}
          active="file:/work/src/app.ts"
          dirtyPaths={new Set(['/work/src/app.ts'])}
          tabReadStates={{}}
          cwd="/work"
          phoneMode={false}
          widthTier="wide"
          unifiedHead={false}
          isFullscreen={false}
          onToggleFullscreen={vi.fn()}
          onCollapse={vi.fn()}
          onActivate={vi.fn()}
          onClose={vi.fn()}
          onMove={vi.fn()}
          onOpenContextMenu={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(container.querySelector('[data-preview-tab] [aria-label]')).not.toBeNull();
  });

  it('reads remote workspace-path Markdown images and host-path audio via fsRead, classifies outside-workspace paths as missing, and shows a video play-card placeholder without calling /api/fs:content', async () => {
    const pngBytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
    const oggBytes = Uint8Array.of(0x4f, 0x67, 0x67, 0x53);
    const fsRead = vi.fn(async (_sessionId: string, body: { path: string }) => {
      if (body.path === 'out/fig.png') {
        return {
          encoding: 'base64' as const,
          content: btoa(String.fromCodePoint(...pngBytes)),
          mime: 'image/png',
          etag: '"fig-1"',
          truncated: false,
          is_binary: true,
        };
      }
      if (body.path === 'out/voice.ogg') {
        return {
          encoding: 'base64' as const,
          content: btoa(String.fromCodePoint(...oggBytes)),
          mime: 'audio/ogg',
          etag: '"voice-1"',
          truncated: false,
          is_binary: true,
        };
      }
      throw new Error(`Unexpected fsRead path: ${body.path}`);
    });
    const readHostMediaPreviewBytes = vi.fn(async () => {
      throw Object.assign(new Error('Operation is not available to a remote space'), { code: 40301 });
    });
    const readHostFileBytes = vi.fn(async () => {
      throw Object.assign(new Error('Operation is not available to a remote space'), { code: 40301 });
    });
    const previewApi: MediaPreviewApi = {
      cwd: '/work',
      sessionId: 'sess-remote-1',
      openFile: vi.fn(),
      openImage: vi.fn(),
      openAttachment: vi.fn(),
      previewTabCount: 0,
      previewPanelOpen: false,
      togglePreviewPanel: vi.fn(),
      openAgentPanel: vi.fn(),
      openBuiltinSkill: vi.fn(),
      activeAgentPanelId: undefined,
    };
    const remoteConnection = withConnection(
      {
        isBrokeredRemote: true,
        readingOptions: () => ({ timeoutMs: 0 }),
        fsRead,
        readHostMediaPreviewBytes,
        readHostFileBytes,
      },
      {
        scopeId: 'remote:space-1',
        connectionSource: 'remote',
        config: { url: 'https://remote.example.test', token: '' },
      },
    );

    const { container } = mount(
      <I18nProvider>
        <HostProvider host={browserHost}>
          <ConnectionContext.Provider value={remoteConnection}>
            <MediaPreviewContext.Provider value={previewApi}>
              <>
                <MarkdownFileImage src="./out/fig.png" alt="Figure" />
                <MarkdownFileImage src="/etc/outside.png" alt="Outside" />
                <MediaPartList
                  media={[
                    { kind: 'audio', path: './out/voice.ogg', mime: 'audio/ogg', name: 'voice.ogg' },
                    { kind: 'video', path: './out/clip.mp4', mime: 'video/mp4', name: 'clip.mp4' },
                  ]}
                />
              </>
            </MediaPreviewContext.Provider>
          </ConnectionContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    await flush();

    expect(readHostMediaPreviewBytes).not.toHaveBeenCalled();
    expect(readHostFileBytes).not.toHaveBeenCalled();
    expect(fsRead).toHaveBeenCalledWith('sess-remote-1', expect.objectContaining({ path: 'out/fig.png', encoding: 'base64' }), expect.anything());
    expect(fsRead).toHaveBeenCalledWith('sess-remote-1', expect.objectContaining({ path: 'out/voice.ogg', encoding: 'base64' }), expect.anything());
    expect(fsRead).not.toHaveBeenCalledWith('sess-remote-1', expect.objectContaining({ path: 'out/clip.mp4' }), expect.anything());

    expect(container.querySelector('img[alt="Figure"]')?.getAttribute('src')).toMatch(/^blob:/);
    expect(container.querySelector('[data-media-failure-kind="missing"]')?.textContent).toContain('outside.png');
    expect(container.querySelector('audio')?.getAttribute('src')).toMatch(/^blob:/);
    expect(container.querySelector('[data-media-video-placeholder]')?.textContent).toContain('clip.mp4');
  });

  it('replaces dead blob audio/video controls in AttachmentTabView on decode error with a working download action', async () => {
    const corruptBytes = new Uint8Array([0x00, 0x01, 0x02, 0x03]);
    const written: Uint8Array[] = [];
    const hostWithSave: HostAdapter = {
      ...browserHost,
      openSaveSink: vi.fn(async () => ({
        streaming: true,
        write: async (chunk: Uint8Array) => { written.push(chunk); },
        close: async () => true,
        abort: async () => {},
      })),
    };
    const downloadSessionMedia = vi.fn(async (_sid: string, _fid: string, sink: (chunk: Uint8Array, progress: { bytes: number; totalBytes?: number }) => Promise<void>) => {
      await sink(corruptBytes, { bytes: corruptBytes.byteLength, totalBytes: corruptBytes.byteLength });
      return { bytes: corruptBytes.byteLength, mime: 'audio/ogg', notModified: false };
    });
    const readSessionMediaBytes = vi.fn(async (_sid: string, fileId: string) => ({
      bytes: corruptBytes,
      mime: fileId === 'bad-video' ? 'video/mp4' : 'audio/ogg',
      name: fileId === 'bad-video' ? 'corrupt.mp4' : 'corrupt.ogg',
    }));
    const remoteConnection = withConnection(
      {
        isBrokeredRemote: true,
        readingOptions: () => ({ timeoutMs: 0 }),
        readSessionMediaBytes,
        downloadSessionMedia,
      },
      {
        scopeId: 'remote:space-1',
        connectionSource: 'remote',
        config: { url: 'https://remote.example.test', token: '' },
      },
    );

    const { container } = mount(
      <I18nProvider>
        <HostProvider host={hostWithSave}>
          <ConnectionContext.Provider value={remoteConnection}>
            <PreviewAttachmentView
              tabKey="tab-bad-audio"
              resource={{
                type: 'audio',
                name: 'corrupt.ogg',
                mime: 'audio/ogg',
                source: { kind: 'session-copy', sessionId: 'sess-1', fileId: 'bad-audio' },
              }}
              sessionId="sess-1"
              visible
              onOpenImage={vi.fn()}
            />
          </ConnectionContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    await flush();

    const audioEl = container.querySelector<HTMLAudioElement>('[data-preview-audio]');
    expect(audioEl).not.toBeNull();
    act(() => { audioEl!.dispatchEvent(new Event('error')); });
    await flush();

    expect(container.querySelector('[data-preview-audio]')).toBeNull();
    expect(container.querySelector('[data-preview-attachment-error][data-preview-media-decode-error]')).not.toBeNull();
    const downloadBtn = container.querySelector<HTMLButtonElement>('[data-preview-media-decode-error] [data-download-file]');
    expect(downloadBtn).not.toBeNull();
    await act(async () => {
      downloadBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(downloadSessionMedia).toHaveBeenCalledWith('sess-1', 'bad-audio', expect.any(Function), expect.anything());
    expect(written).toHaveLength(1);

    const { container: videoContainer } = mount(
      <I18nProvider>
        <HostProvider host={hostWithSave}>
          <ConnectionContext.Provider value={remoteConnection}>
            <PreviewAttachmentView
              tabKey="tab-bad-video"
              resource={{
                type: 'video',
                name: 'corrupt.mp4',
                mime: 'video/mp4',
                source: { kind: 'session-copy', sessionId: 'sess-1', fileId: 'bad-video' },
              }}
              sessionId="sess-1"
              visible
              onOpenImage={vi.fn()}
            />
          </ConnectionContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    await flush();

    const videoEl = videoContainer.querySelector<HTMLVideoElement>('[data-preview-video]');
    expect(videoEl).not.toBeNull();
    act(() => { videoEl!.dispatchEvent(new Event('error')); });
    await flush();

    expect(videoContainer.querySelector('[data-preview-video]')).toBeNull();
    expect(videoContainer.querySelector('[data-preview-attachment-error][data-preview-media-decode-error] [data-download-file]')).not.toBeNull();
  });
});
