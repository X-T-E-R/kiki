// @vitest-environment jsdom

/**
 * Markdown link context menus (G-1): file links raise preview/copy-path/
 * copy-absolute (plus the desktop opener pair off-browser), external links
 * raise open/copy. The shiki loader is mocked out; the connection is absent,
 * so the tests drive the menus without opening real previews.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { act, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../i18n';
import { Markdown } from './Markdown';
import { registerCodeBlockBody, syncDomAnnotationMarks, unwrapDomAnnotationMarks, unwrapDomMarksInCodeBlocks } from './markdown/domAnnotationMarks';
import { projectStreamingDocument, type StreamingDocumentState } from './markdown/streamingDocument';
import { canonicalSelectionText, selectionSourceAnchor, sourceTextVersion } from '@kiki/session-core/composer';
import { MediaArtifactList } from './media/MediaArtifactList';
import { MediaPart } from './mediaParts';
import { FilePathLink, MediaPreviewProvider } from './mediaPreview';
import { LazyMediaLightbox, LazyPreviewWorkspace } from './preview/PreviewLoadBoundary';
import { MediaPreviewContext, type MediaPreviewApi } from './mediaPreviewContext';
import type { KikiComputerConnection } from '../state/previewResource';

const hostMocks = vi.hoisted(() => ({ revealPath: vi.fn(), openPath: vi.fn(), openUrl: vi.fn(), desktop: false }));
const connectionScope = vi.hoisted(() => ({
  scopeId: null as string | null,
  override: undefined as (KikiComputerConnection & { client?: unknown }) | null | undefined,
}));
vi.mock('../host', () => ({
  useHost: () => hostMocks.desktop
    ? { kind: 'tauri', revealPath: hostMocks.revealPath, openPath: hostMocks.openPath, openUrl: hostMocks.openUrl }
    : { kind: 'browser' },
}));

const STABLE_EMPTY_PLUGINS = {};
vi.mock('./markdown/streamdown-plugins', async (importOriginal) => {
  const original = await importOriginal<typeof import('./markdown/streamdown-plugins')>();
  return { ...original, useStreamdownPlugins: () => STABLE_EMPTY_PLUGINS };
});

vi.mock('../state/connection', async (importOriginal) => {
  const original = await importOriginal<typeof import('../state/connection')>();
  return {
    ...original,
    useOptionalConnection: () => {
      if (connectionScope.override !== undefined) return connectionScope.override;
      if (connectionScope.scopeId !== null) return { scopeId: connectionScope.scopeId };
      if (hostMocks.desktop) return { scopeId: 'local', spaceKey: 'main', connectionSource: 'desktop' as const };
      return null;
    },
  };
});

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];
const writeText = vi.fn(async () => {});

function makeRoot(): { root: Root; container: HTMLDivElement } {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  return { root, container };
}

async function renderSettled(root: Root, node: ReactNode): Promise<void> {
  await act(async () => {
    flushSync(() => {
      root.render(<I18nProvider>{node}</I18nProvider>);
    });
  });
}

async function rightClick(element: Element): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
  });
}

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await Promise.all([LazyPreviewWorkspace.preload(), LazyMediaLightbox.preload()]);
});

afterAll(() => {
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

beforeEach(() => {
  hostMocks.desktop = false;
  connectionScope.scopeId = null;
  connectionScope.override = undefined;
  hostMocks.openPath.mockReset();
  hostMocks.openUrl.mockReset();
  hostMocks.revealPath.mockReset();
  writeText.mockClear();
  Object.defineProperty(window.navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  });
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => { root.unmount(); });
  }
  for (const container of containers.splice(0)) container.remove();
  document.body.innerHTML = '';
});

describe('Markdown link menus', () => {
  it.each([
    ['taskService.ts:1063:7', 'C:/work/taskService.ts', 1063, 7],
    ['/C:/work/中%20a.ts:12', 'C:/work/中 a.ts', 12, undefined],
    ['file:///C:/work/taskService.ts#L3', 'C:/work/taskService.ts', 3, undefined],
    ['/C:/work/dir', 'C:/work/dir', undefined, undefined],
  ])('keeps citation position out of native actions for %s', async (href, path, line, column) => {
    hostMocks.desktop = true;
    const openFile = vi.fn();
    const api: MediaPreviewApi = {
      cwd: 'C:/work', sessionId: undefined, openFile,
      openImage: vi.fn(), openAttachment: vi.fn(), previewTabCount: 0,
      previewPanelOpen: false, togglePreviewPanel: vi.fn(), openAgentPanel: vi.fn(),
      openBuiltinSkill: vi.fn(), activeAgentPanelId: undefined,
    };
    const probe = makeRoot();
    await renderSettled(probe.root,
      <MediaPreviewContext.Provider value={api}>
        <Markdown text={`[source](${href})`} />
      </MediaPreviewContext.Provider>,
    );
    const link = probe.container.querySelector('a')!;
    expect(link).not.toBeNull();
    await act(async () => { link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
    expect(openFile).toHaveBeenLastCalledWith(expect.objectContaining({ path }));
    expect(openFile.mock.lastCall?.[0].line).toBe(line);
    expect(openFile.mock.lastCall?.[0].column).toBe(column);
    for (const [key, action] of [['show-in-folder', hostMocks.revealPath], ['open-default-app', hostMocks.openPath]] as const) {
      await rightClick(link);
      await act(async () => {
        document.querySelector(`[data-menu-item="${key}"]`)!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      expect(action).toHaveBeenLastCalledWith(path);
    }
  });

  it.each([
    ['/C:/work/a%20b.ts', 'C:/work/a%20b.ts'],
    ['C:/work/a b.ts', 'C:/work/a b.ts'],
    ['/work/a.ts:12', '/work/a.ts:12'],
    ['src/中 a.ts', 'C:/work/src/中 a.ts'],
    ['./nested/../说明 1.md', 'C:/work/说明 1.md'],
  ])('preserves raw FilePathLink target %s in preview and native actions', async (input, path) => {
    hostMocks.desktop = true;
    const probe = makeRoot();
    await renderSettled(probe.root,
      <MediaPreviewProvider cwd="C:/work"><FilePathLink path={input} /></MediaPreviewProvider>,
    );
    const link = probe.container.querySelector('[role="link"]')!;
    for (const [key, action] of [['show-in-folder', hostMocks.revealPath], ['open-default-app', hostMocks.openPath]] as const) {
      await rightClick(link);
      await act(async () => { document.querySelector(`[data-menu-item="${key}"]`)!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
      expect(action).toHaveBeenLastCalledWith(path);
    }
    await rightClick(link);
    const copyAbsolute = document.querySelector<HTMLButtonElement>('[data-menu-item="copy-absolute"]');
    if (path !== input) {
      expect(copyAbsolute).not.toBeNull();
      await act(async () => { copyAbsolute!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
      expect(writeText).toHaveBeenLastCalledWith(path);
    }
    await act(async () => { link.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(document.querySelector<HTMLElement>('[data-preview-tab]')?.dataset['previewTab']).toBe(path);
  });

  it('keeps FilePathLink preview and copy but hides local openers in SSH scope', async () => {
    hostMocks.desktop = true;
    connectionScope.scopeId = 'ssh:remote-1';
    const probe = makeRoot();
    await renderSettled(probe.root,
      <MediaPreviewProvider cwd="/remote"><FilePathLink path="/remote/output.txt" /></MediaPreviewProvider>,
    );
    await rightClick(probe.container.querySelector('[role="link"]')!);
    const menu = document.querySelector('[data-file-link-menu]')!;
    expect(menu.querySelector('[data-menu-item="open-preview"]')).not.toBeNull();
    expect(menu.querySelector('[data-menu-item="copy-path"]')).not.toBeNull();
    expect(menu.querySelector('[data-menu-item="show-in-folder"]')).toBeNull();
    expect(menu.querySelector('[data-menu-item="open-default-app"]')).toBeNull();
  });

  it('file links raise the file menu and copy both path forms', async () => {
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <MediaPreviewProvider cwd="/work/app">
        <Markdown text={'See [the config](./config/app.toml) for details.'} />
      </MediaPreviewProvider>,
    );
    const link = probe.container.querySelector('a')!;
    await rightClick(link);
    const menu = document.body.querySelector('[data-file-link-menu]')!;
    expect(menu).not.toBeNull();
    expect(menu.querySelector('[data-menu-item="open-preview"]')?.textContent).toBe('Open preview');
    expect(menu.querySelector('[data-menu-item="copy-path"]')).not.toBeNull();
    expect(menu.querySelector('[data-menu-item="copy-absolute"]')).not.toBeNull();
    // Browser runtime: the desktop opener pair stays out.
    expect(menu.querySelector('[data-menu-item="show-in-folder"]')).toBeNull();
    expect(menu.querySelector('[data-menu-item="open-default-app"]')).toBeNull();

    await act(async () => {
      menu
        .querySelector<HTMLButtonElement>('[data-menu-item="copy-path"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(writeText).toHaveBeenCalledWith('./config/app.toml');
    expect(document.body.querySelector('[data-file-link-menu]')).toBeNull();

    await rightClick(link);
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-menu-item="copy-absolute"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(writeText).toHaveBeenCalledWith('/work/app/config/app.toml');
  });

  it('hides local desktop file openers for a remote SSH scope', async () => {
    hostMocks.desktop = true;
    connectionScope.scopeId = 'ssh:remote-1';
    const probe = makeRoot();
    await renderSettled(probe.root,
      <MediaPreviewProvider cwd="/remote"><Markdown text="[source](./config.toml)" /></MediaPreviewProvider>,
    );
    await rightClick(probe.container.querySelector('a')!);
    const menu = document.body.querySelector('[data-file-link-menu]')!;
    expect(menu.querySelector('[data-menu-item="open-preview"]')).not.toBeNull();
    expect(menu.querySelector('[data-menu-item="copy-absolute"]')).not.toBeNull();
    expect(menu.querySelector('[data-menu-item="show-in-folder"]')).toBeNull();
    expect(menu.querySelector('[data-menu-item="open-default-app"]')).toBeNull();
  });

  it('offers copy-path without show/open in a remote non-SSH space, all three on local desktop, and none without a path (#35)', async () => {
    hostMocks.desktop = true;
    connectionScope.override = {
      scopeId: 'remote:space-1',
      spaceKey: 'remote:space-1',
      connectionSource: 'remote',
      client: {},
    };
    const remoteProbe = makeRoot();
    await renderSettled(
      remoteProbe.root,
      <MediaPreviewProvider sessionId="session-1" cwd="/remote/work">
        <Markdown text="[reply link](./src/server.ts)" />
        <FilePathLink path="src/server.ts" />
      </MediaPreviewProvider>,
    );
    await rightClick(remoteProbe.container.querySelector('a')!);
    const remoteMdMenu = document.body.querySelector('[data-file-link-menu]')!;
    expect(remoteMdMenu.querySelector('[data-menu-item="copy-path"]')).not.toBeNull();
    expect(remoteMdMenu.querySelector('[data-menu-item="show-in-folder"]')).toBeNull();
    expect(remoteMdMenu.querySelector('[data-menu-item="open-default-app"]')).toBeNull();
    await act(async () => {
      remoteMdMenu.querySelector<HTMLButtonElement>('[data-menu-item="copy-path"]')!.click();
    });

    await rightClick(remoteProbe.container.querySelector('[role="link"]')!);
    const remotePathMenu = document.body.querySelector('[data-file-link-menu]')!;
    expect(remotePathMenu.querySelector('[data-menu-item="copy-path"]')).not.toBeNull();
    expect(remotePathMenu.querySelector('[data-menu-item="show-in-folder"]')).toBeNull();
    expect(remotePathMenu.querySelector('[data-menu-item="open-default-app"]')).toBeNull();
    await act(async () => {
      remotePathMenu.querySelector<HTMLButtonElement>('[data-menu-item="copy-path"]')!.click();
    });

    connectionScope.override = {
      scopeId: 'local',
      spaceKey: 'main',
      connectionSource: 'desktop',
      client: {},
    };
    const localProbe = makeRoot();
    await renderSettled(
      localProbe.root,
      <MediaPreviewProvider sessionId="session-1" cwd="C:/work">
        <Markdown text="[reply link](./src/server.ts)" />
        <FilePathLink path="src/server.ts" />
        <MediaPart item={{ kind: 'file', fileId: 'file_plain_1', name: 'notes.pdf', mime: 'application/pdf' }} />
        <MediaArtifactList
          sessionId="session-1"
          artifacts={[
            {
              id: 'art_1',
              file_id: 'file_secret_id_999',
              name: 'transcript-summary.txt',
              mime: 'text/plain',
              bytes: 512,
              kind: 'file',
              role: 'original',
              complete: true,
            },
          ]}
        />
      </MediaPreviewProvider>,
    );

    for (const selector of ['a', '[role="link"]']) {
      await rightClick(localProbe.container.querySelector(selector)!);
      const localMenu = document.body.querySelector('[data-file-link-menu]')!;
      expect(localMenu.querySelector('[data-menu-item="copy-path"]')).not.toBeNull();
      expect(localMenu.querySelector('[data-menu-item="show-in-folder"]')).not.toBeNull();
      expect(localMenu.querySelector('[data-menu-item="open-default-app"]')).not.toBeNull();
      await act(async () => {
        localMenu.querySelector<HTMLButtonElement>('[data-menu-item="copy-path"]')!.click();
      });
    }

    const chipButtons = [...localProbe.container.querySelectorAll('button')];
    const pdfChip = chipButtons.find((btn) => btn.textContent?.includes('notes.pdf'))!;
    expect(pdfChip).toBeDefined();
    await rightClick(pdfChip);
    const chipMenu = document.body.querySelector('[data-file-link-menu]')!;
    expect(chipMenu.querySelector('[data-menu-item="open-preview"]')).not.toBeNull();
    expect(chipMenu.querySelector('[data-menu-item="download"]')).not.toBeNull();
    expect(chipMenu.querySelector('[data-menu-item="copy-path"]')).toBeNull();
    expect(chipMenu.querySelector('[data-menu-item="show-in-folder"]')).toBeNull();
    expect(chipMenu.querySelector('[data-menu-item="open-default-app"]')).toBeNull();
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    const artifactButton = localProbe.container.querySelector<HTMLButtonElement>('[data-media-artifact="art_1"] button')!;
    expect(artifactButton.getAttribute('title')).toBe('transcript-summary.txt');
    expect(artifactButton.getAttribute('title')).not.toContain('file_secret_id_999');
    await rightClick(artifactButton);
    const artifactMenu = document.body.querySelector('[data-file-link-menu]')!;
    expect(artifactMenu.querySelector('[data-menu-item="open-preview"]')).not.toBeNull();
    expect(artifactMenu.querySelector('[data-menu-item="download"]')).not.toBeNull();
  });

  it('forwards optional line and column from FilePathLink to openFile (#35)', async () => {
    const openFile = vi.fn();
    const api: MediaPreviewApi = {
      cwd: 'C:/work',
      sessionId: 'session-1',
      openFile,
      openImage: vi.fn(),
      openAttachment: vi.fn(),
      previewTabCount: 0,
      previewPanelOpen: false,
      togglePreviewPanel: vi.fn(),
      openAgentPanel: vi.fn(),
      openBuiltinSkill: vi.fn(),
      activeAgentPanelId: undefined,
    };
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <MediaPreviewContext.Provider value={api}>
        <FilePathLink path="src/server.ts" line={42} column={5} />
      </MediaPreviewContext.Provider>,
    );
    const link = probe.container.querySelector('[role="link"]')!;
    await act(async () => {
      link.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(openFile).toHaveBeenCalledWith({
      path: 'C:/work/src/server.ts',
      line: 42,
      column: 5,
      heading: undefined,
    });
  });

  it('external links raise open/copy and copy writes the URL', async () => {
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <MediaPreviewProvider cwd="/work/app">
        <Markdown text={'[Docs](https://example.test/docs)'} />
      </MediaPreviewProvider>,
    );
    const link = probe.container.querySelector('a')!;
    await rightClick(link);
    const menu = document.body.querySelector('[data-link-menu]')!;
    expect(menu.querySelector('[data-menu-item="open-link"]')?.textContent).toBe('Open link');
    await act(async () => {
      menu
        .querySelector<HTMLButtonElement>('[data-menu-item="copy-link"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(writeText).toHaveBeenCalledWith('https://example.test/docs');
  });

  it('uses the native host opener for external clicks and context-menu opens', async () => {
    hostMocks.desktop = true;
    hostMocks.openUrl.mockResolvedValue(undefined);
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <MediaPreviewProvider cwd="/work/app">
        <Markdown text={'[Docs](https://example.test/docs)'} />
      </MediaPreviewProvider>,
    );
    const link = probe.container.querySelector<HTMLAnchorElement>('a')!;
    const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true });
    await act(async () => { link.dispatchEvent(clickEvent); });
    expect(clickEvent.defaultPrevented).toBe(true);
    expect(hostMocks.openUrl).toHaveBeenCalledExactlyOnceWith('https://example.test/docs');

    await rightClick(link);
    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-menu-item="open-link"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(hostMocks.openUrl).toHaveBeenCalledTimes(2);
  });

  it('Escape closes the menu', async () => {
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <MediaPreviewProvider cwd="/work/app">
        <Markdown text={'[Docs](https://example.test/docs)'} />
      </MediaPreviewProvider>,
    );
    await rightClick(probe.container.querySelector('a')!);
    expect(document.body.querySelector('[data-link-menu]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(document.body.querySelector('[data-link-menu]')).toBeNull();
  });
});

describe('Markdown internal links', () => {
  it.each([
    ['/rooms/release-contract', 'room'],
    ['/s/session_example', 'thread'],
    ['/memory', 'memory'],
    ['/usage', 'usage'],
  ])('marks a link to a real page %s and keeps the author text', async (to, name) => {
    const probe = makeRoot();
    await renderSettled(probe.root, <MemoryRouter><Markdown text={`[see the contract](${to})`} /></MemoryRouter>);
    const link = probe.container.querySelector(`[data-internal-link="${name}"]`)!;
    expect(link).not.toBeNull();
    expect(link.getAttribute('href')).toBe(to);
    // The writer's own words are the label; only the mark is added.
    expect(link.textContent).toBe('see the contract');
    expect(link.querySelector('svg')).not.toBeNull();
    await act(async () => { probe.root.unmount(); });
  });

  it('leaves an unknown in-app path as a plain router link with no mark', async () => {
    const probe = makeRoot();
    await renderSettled(probe.root, <MemoryRouter><Markdown text={'[custom](/custom/thing)'} /></MemoryRouter>);
    const link = probe.container.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('/custom/thing');
    expect(probe.container.querySelector('[data-internal-link]')).toBeNull();
    await act(async () => { probe.root.unmount(); });
  });

  it('keeps an external link external, with its own menu', async () => {
    const probe = makeRoot();
    await renderSettled(probe.root, <MemoryRouter><Markdown text={'[example](https://example.com/rooms/x)'} /></MemoryRouter>);
    const link = probe.container.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('https://example.com/rooms/x');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(probe.container.querySelector('[data-internal-link]')).toBeNull();
    await act(async () => { probe.root.unmount(); });
  });
});

describe('Markdown autolinks beside CJK punctuation', () => {
  const real = '新版预览已启动：**http://127.0.0.1:63474**，浏览器也已打开。';

  it('keeps the URL a real link and gives the swallowed sentence back', async () => {
    const probe = makeRoot();
    await renderSettled(probe.root, <MemoryRouter><Markdown text={real} /></MemoryRouter>);
    const link = probe.container.querySelector('a')!;
    expect(link).not.toBeNull();
    expect(link.getAttribute('href')).toBe('http://127.0.0.1:63474/');
    expect(link.textContent).toBe('http://127.0.0.1:63474');
    // The tail the autolink swallowed is readable prose again, and the block
    // marker is gone.
    expect(probe.container.textContent).toContain('浏览器也已打开。');
    expect(probe.container.textContent).not.toContain('[blocked]');
    // The emphasis the writer put around the URL is emphasis again, not raw
    // `**` beside it.
    expect(probe.container.textContent).not.toContain('**');
    expect(probe.container.querySelector('[data-streamdown="strong"] a')).not.toBeNull();
    await act(async () => { probe.root.unmount(); });
  });

  it('renders the same way while the text is still streaming', async () => {
    const probe = makeRoot();
    await renderSettled(probe.root, <MemoryRouter><Markdown text={real} mode="streaming" /></MemoryRouter>);
    expect(probe.container.querySelector('a')?.getAttribute('href')).toBe('http://127.0.0.1:63474/');
    expect(probe.container.textContent).not.toContain('[blocked]');
    await act(async () => { probe.root.unmount(); });
  });

  it.each([
    ['a **http://127.0.0.1:63474** b', 'http://127.0.0.1:63474/'],
    ['see http://127.0.0.1:63474 now', 'http://127.0.0.1:63474/'],
    ['see https://example.com/x now', 'https://example.com/x'],
  ])('leaves an ordinary link alone: %s', async (text, href) => {
    const probe = makeRoot();
    await renderSettled(probe.root, <MemoryRouter><Markdown text={text} /></MemoryRouter>);
    expect(probe.container.querySelector('a')?.getAttribute('href')).toBe(href);
    await act(async () => { probe.root.unmount(); });
  });

  it('leaves an author-written link alone even when its URL is malformed', async () => {
    const probe = makeRoot();
    // `[说明](https://example.com:bad)` is the writer's own link with a bad URL.
    // Re-cutting it would invent a different address AND replace their label.
    await renderSettled(probe.root, <MemoryRouter><Markdown text={'[说明](https://example.com:bad)'} /></MemoryRouter>);
    expect(probe.container.textContent).toContain('说明');
    expect(probe.container.textContent).not.toContain('https://example.com/');
    await act(async () => { probe.root.unmount(); });
  });

  it.each([
    ['inline with a matching label', '[https://example.com:bad](https://example.com:bad)'],
    ['a reference link', '[https://example.com:bad]'],
    ['an autolink in angle brackets', '<https://example.com:bad>'],
  ])('never trims an explicit link: %s', async (_label, text) => {
    const probe = makeRoot();
    // Each of these carries an author's own malformed URL and a label equal to
    // it, which is not evidence that GFM built a bare autolink. Trimming it
    // would silently invent a different address.
    await renderSettled(probe.root, <MemoryRouter><Markdown text={text} /></MemoryRouter>);
    const shown = probe.container.textContent ?? '';
    expect(shown).toContain('https://example.com:bad');
    expect(probe.container.querySelector('a[href="https://example.com/"]')).toBeNull();
    await act(async () => { probe.root.unmount(); });
  });

  it('keeps the label of a valid link whose path is Chinese', async () => {
    const probe = makeRoot();
    await renderSettled(probe.root, <MemoryRouter><Markdown text={'[说明](https://example.com/中文路径)'} /></MemoryRouter>);
    const link = probe.container.querySelector('a')!;
    expect(link.textContent).toBe('说明');
    expect(link.getAttribute('href')).toBe('https://example.com/%E4%B8%AD%E6%96%87%E8%B7%AF%E5%BE%84');
    await act(async () => { probe.root.unmount(); });
  });

  it('still refuses a dangerous scheme', async () => {
    const probe = makeRoot();
    await renderSettled(probe.root, <MemoryRouter><Markdown text={'[click](javascript:alert(1))'} /></MemoryRouter>);
    // The sanitizer is untouched: nothing becomes a live javascript: link.
    const link = probe.container.querySelector('a');
    expect(link?.getAttribute('href') ?? '').not.toContain('javascript:');
    await act(async () => { probe.root.unmount(); });
  });
});

describe('Markdown annotation marks', () => {
  const annotation = {
    id: 'ta-marked',
    quote: 'marked words',
    comment: 'Keep this visible',
  };

  it('marks an annotation in the plain-prose fast path', async () => {
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <Markdown text="Before marked words after" annotationTargets={[annotation]} />,
    );

    const mark = probe.container.querySelector<HTMLElement>('[data-annotation-ref="ta-marked"]');
    expect(mark?.textContent).toBe('marked words');
    expect(mark?.getAttribute('role')).toBe('button');
    expect(mark?.tabIndex).toBe(0);
  });

  it('keeps one keyboard target when markdown formatting splits a marked passage', async () => {
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <Markdown text="Before **marked** words after" annotationTargets={[annotation]} />,
    );

    const marks = [...probe.container.querySelectorAll<HTMLElement>('[data-annotation-ref="ta-marked"]')];
    expect(marks.map((mark) => mark.textContent).join('')).toBe('marked words');
    expect(probe.container.querySelector('mark[data-annotation-ref="ta-marked"]')?.contains(
      probe.container.querySelector('span[data-annotation-ref="ta-marked"]'),
    )).toBe(false);
    expect(marks.filter((mark) => mark.tabIndex === 0)).toHaveLength(1);
    expect(probe.container.querySelector('[data-streamdown="strong"]')?.textContent).toBe('marked');
  });
});


describe('file citation entrances', () => {
  function api(openFile = vi.fn()): MediaPreviewApi {
    return { cwd: 'C:/work', sessionId: undefined, openFile, openImage: vi.fn(), openAttachment: vi.fn(), previewTabCount: 0, previewPanelOpen: false, togglePreviewPanel: vi.fn(), openAgentPanel: vi.fn(), openBuiltinSkill: vi.fn(), activeAgentPanelId: undefined };
  }
  it.each([
    ['See C:\\Example\\analyses\\pending-decisions.md:309', 'C:\\Example\\analyses\\pending-decisions.md', 309, undefined],
    ['See C:/Example/analyses/pending-decisions.md:309', 'C:/Example/analyses/pending-decisions.md', 309, undefined],
    ['See C:\\Example\\.tmp\\_notes.md:309', 'C:\\Example\\.tmp\\_notes.md', 309, undefined],
    ['See `src/example.ts:12:7`', 'C:/work/src/example.ts', 12, 7],
    ['See src/example.ts:12:7', 'C:/work/src/example.ts', 12, 7],
    ['See `C:/Example/a b.md:3`', 'C:/Example/a b.md', 3, undefined],
    ['See `src/a%3A%23.ts:12`', 'C:/work/src/a%3A%23.ts', 12, undefined],
    ['See src/a%20b.ts:12', 'C:/work/src/a%20b.ts', 12, undefined],
    ['See ~/.kiki/config.toml:42', '~/.kiki/config.toml', 42, undefined],
    ['See `~/.kiki/AGENTS.md:10`', '~/.kiki/AGENTS.md', 10, undefined],
    ['See [config](~/.kiki/config.toml:1)', '~/.kiki/config.toml', 1, undefined],
  ])('renders and opens %s as a path and position', async (text, path, line, column) => {
    const preview = api();
    const probe = makeRoot();
    await renderSettled(probe.root, <MediaPreviewContext.Provider value={preview}><Markdown text={text} /></MediaPreviewContext.Provider>);
    const link = probe.container.querySelector('a')!;
    expect(link).not.toBeNull();
    await act(async () => { link.click(); });
    expect(preview.openFile).toHaveBeenLastCalledWith(expect.objectContaining({ path, line, column }));
  });
  it('does not linkify commands, fenced code, app routes or external URLs', async () => {
    const preview = api();
    const probe = makeRoot();
    await renderSettled(probe.root, <MemoryRouter><MediaPreviewContext.Provider value={preview}><Markdown text={'`cat src/example.ts`\n\n`./script.sh argument`\n\n```sh\ncat src/example.ts:12\n```\n\n[settings](/settings/models) [external](https://example.test/file.md#L12)'} /></MediaPreviewContext.Provider></MemoryRouter>);
    const links = probe.container.querySelectorAll('a');
    expect(links).toHaveLength(2);
    expect([...links].some((link) => link.href.includes('__kiki-'))).toBe(false);
  });
  it('opens document-local and cross-file heading references relative to the document', async () => {
    const preview = api();
    const probe = makeRoot();
    await renderSettled(probe.root, <MediaPreviewContext.Provider value={preview}><Markdown mode="static" documentDirectory="C:/other/docs" documentPath="C:/other/docs/current%23.md" text={'[here](#%E4%B8%AD%E6%96%87) [other](./a%20b.md#hello-world) [range](a.md#L3-L7)'} /></MediaPreviewContext.Provider>);
    const links = probe.container.querySelectorAll('a');
    expect(links).toHaveLength(3);
    await act(async () => { links[0]!.click(); });
    expect(preview.openFile).toHaveBeenLastCalledWith(expect.objectContaining({ path: 'C:/other/docs/current%23.md', heading: '中文' }));
    await act(async () => { links[1]!.click(); });
    expect(preview.openFile).toHaveBeenLastCalledWith(expect.objectContaining({ path: 'C:/other/docs/a b.md', heading: 'hello-world' }));
    await act(async () => { links[2]!.click(); });
    expect(preview.openFile).toHaveBeenLastCalledWith(expect.objectContaining({ path: 'C:/other/docs/a.md', line: 3, endLine: 7 }));
  });
  it('indexes actual rendered headings with stable duplicate slugs and locates each new request', async () => {
    const probe = makeRoot();
    const result = vi.fn();
    const scroll = vi.fn();
    const originalScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scroll;
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => { callback(0); return 0; });
    try {
      const render = async (heading: string) => renderSettled(probe.root, <Markdown mode="static" text={'# Hello **World**!\n\n## 中文\n\n## 中文\n\n## 中文-1'} documentPath="C:/work/example.md" headingNavigation={{ path: 'C:/work/example.md', heading }} onHeadingResult={result} />);
      await render('中文-1');
      expect([...probe.container.querySelectorAll<HTMLElement>('[data-markdown-heading]')].map((element) => element.dataset['markdownHeading'])).toEqual(['hello-world', '中文', '中文-1', '中文-1-1']);
      expect(result).toHaveBeenLastCalledWith(true);
      expect(scroll.mock.instances.at(-1)).toBe(probe.container.querySelectorAll('h2')[1]);
      await render('hello-world');
      expect(scroll.mock.instances.at(-1)).toBe(probe.container.querySelector('h1'));
      await render('missing');
      expect(result).toHaveBeenLastCalledWith(false);
    } finally { raf.mockRestore(); HTMLElement.prototype.scrollIntoView = originalScroll; }
  });
});

describe('mobile reading & containment', () => {
  it('copies fenced code through execCommand fallback when navigator.clipboard is unavailable on HTTP LAN', async () => {
    Object.defineProperty(window.navigator, 'clipboard', {
      value: undefined,
      configurable: true,
    });
    const originalExecCommand = document.execCommand;
    const execCommand = vi.fn((command: string) => command === 'copy');
    Object.defineProperty(document, 'execCommand', {
      value: execCommand,
      configurable: true,
    });
    try {
      const probe = makeRoot();
      await renderSettled(probe.root, <Markdown mode="static" text={'```ts\nconst port = 58627;\n```'} />);
      const copyButton = probe.container.querySelector<HTMLButtonElement>('.kiki-cb-copy')!;
      expect(copyButton).not.toBeNull();
      await act(async () => {
        copyButton.click();
      });
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(probe.container.querySelector<HTMLElement>('.kiki-cb-tools')?.dataset['copied']).toBe('true');
      expect(copyButton.textContent).toContain('copied');
    } finally {
      Object.defineProperty(document, 'execCommand', {
        value: originalExecCommand,
        configurable: true,
      });
    }
  });

  it('collapses long code blocks with fade state and toggles aria-expanded cleanly', async () => {
    const lines = Array.from({ length: 46 }, (_, index) => `const line_${index + 1} = ${index + 1};`).join('\n');
    const probe = makeRoot();
    await renderSettled(probe.root, <Markdown mode="static" text={`\`\`\`ts\n${lines}\n\`\`\``} />);
    const block = probe.container.querySelector<HTMLElement>('.kiki-cb')!;
    const body = probe.container.querySelector<HTMLElement>('.kiki-cb-body')!;
    const toggle = probe.container.querySelector<HTMLButtonElement>('.kiki-cb-toggle')!;

    expect(block.dataset['collapsed']).toBe('true');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('View more (34 lines)');
    expect(body.style.maxHeight).not.toBe('');

    await act(async () => {
      toggle.click();
    });
    expect(block.dataset['collapsed']).toBeUndefined();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toContain('Show less');
    expect(body.style.maxHeight).toBe('');
  });

  it('renders plain 12-line preview when collapsed in phone mode, highlights on expand, and keeps desktop highlighted (#34)', async () => {
    const lines = Array.from({ length: 48 }, (_, index) => `const row_${index + 1} = ${index + 1};`).join('\n');
    const originalMatchMedia = window.matchMedia;

    const desktopProbe = makeRoot();
    await renderSettled(desktopProbe.root, <Markdown mode="static" text={`\`\`\`ts\n${lines}\n\`\`\``} />);
    expect(desktopProbe.container.querySelector('[data-plain-preview]')).toBeNull();
    expect(desktopProbe.container.querySelector('pre > code')?.textContent).toBe(lines);
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(desktopProbe.container.querySelector('[data-streamdown="code-block"]')).not.toBeNull();
    });

    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({
        matches: query.includes('(pointer: coarse)') && query.includes('(max-width: 639px)'),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
    try {
      const phoneProbe = makeRoot();
      await renderSettled(phoneProbe.root, <Markdown mode="static" text={`\`\`\`ts\n${lines}\n\`\`\``} />);
      const plainPreview = phoneProbe.container.querySelector<HTMLElement>('[data-plain-preview]');
      expect(plainPreview).not.toBeNull();
      expect(phoneProbe.container.querySelector('[data-streamdown="code-block"]')).toBeNull();
      expect(plainPreview?.textContent?.split('\n')).toHaveLength(12);
      expect(plainPreview?.textContent).toContain('const row_12 = 12;');
      expect(plainPreview?.textContent).not.toContain('const row_13 = 13;');

      const toggle = phoneProbe.container.querySelector<HTMLButtonElement>('.kiki-cb-toggle')!;
      await act(async () => {
        toggle.click();
      });
      expect(phoneProbe.container.querySelector('[data-plain-preview]')).toBeNull();
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(phoneProbe.container.querySelector('[data-streamdown="code-block"]')).not.toBeNull();
      });
      expect(phoneProbe.container.querySelector('.kiki-cb-body')?.textContent).toContain('const row_48 = 48;');
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: originalMatchMedia,
      });
    }
  });

  it('tracks horizontal overflow and directional scroll edges on wide tables', async () => {
    const probe = makeRoot();
    const md = [
      '| Module | Narrow 320px | Mobile 390px | Desktop | Notes |',
      '| --- | --- | --- | --- | --- |',
      '| Markdown | Contained | Contained | Full column | Scrollable locally |',
    ].join('\n');
    await renderSettled(probe.root, <Markdown mode="static" text={md} />);

    const wrapper = probe.container.querySelector<HTMLElement>('[data-streamdown="table-wrapper"]')!;
    const scroller = probe.container.querySelector<HTMLElement>('.kiki-md-table-scroll')!;
    expect(wrapper).not.toBeNull();
    expect(scroller).not.toBeNull();
    expect(wrapper.dataset['overflowX']).toBeUndefined();
    expect(scroller.getAttribute('tabindex')).toBeNull();

    let scrollLeft = 0;
    Object.defineProperty(scroller, 'clientWidth', { get: () => 260, configurable: true });
    Object.defineProperty(scroller, 'scrollWidth', { get: () => 620, configurable: true });
    Object.defineProperty(scroller, 'scrollLeft', { get: () => scrollLeft, configurable: true });

    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(wrapper.dataset['overflowX']).toBe('true');
    expect(scroller.getAttribute('tabindex')).toBe('0');
    expect(wrapper.dataset['canScrollLeft']).toBeUndefined();
    expect(wrapper.dataset['canScrollRight']).toBe('true');

    scrollLeft = 140;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(wrapper.dataset['canScrollLeft']).toBe('true');
    expect(wrapper.dataset['canScrollRight']).toBe('true');

    scrollLeft = 360;
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(wrapper.dataset['canScrollLeft']).toBe('true');
    expect(wrapper.dataset['canScrollRight']).toBeUndefined();
  });

  it('wraps standalone markdown images in a bounded Lightbox trigger without altering src', async () => {
    const openImage = vi.fn();
    const preview: MediaPreviewApi = {
      cwd: 'C:/work',
      sessionId: 'session_test',
      openFile: vi.fn(),
      openImage,
      openAttachment: vi.fn(),
      previewTabCount: 0,
      previewPanelOpen: false,
      togglePreviewPanel: vi.fn(),
      openAgentPanel: vi.fn(),
      openBuiltinSkill: vi.fn(),
      activeAgentPanelId: undefined,
    };
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <MediaPreviewContext.Provider value={preview}>
        <Markdown mode="static" text={'![Tall mobile screenshot](https://example.test/tall-shot.png)'} />
      </MediaPreviewContext.Provider>,
    );
    expect(probe.container.querySelector('img')).toBeNull();
    const consent = probe.container.querySelector<HTMLButtonElement>('[data-markdown-remote-image]')!;
    expect(consent.textContent).toContain('Tall mobile screenshot · example.test');
    await act(async () => { consent.click(); });
    const trigger = probe.container.querySelector<HTMLButtonElement>('.kiki-md-img-trigger')!;
    const img = trigger.querySelector<HTMLImageElement>('img.kiki-md-img')!;
    expect(img.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(img.getAttribute('src')).toBe('https://example.test/tall-shot.png');
    expect(img.getAttribute('alt')).toBe('Tall mobile screenshot');
    await act(async () => {
      trigger.click();
    });
    expect(openImage).toHaveBeenCalledOnce();
  });

  it('extends .kiki-md link tap area into the line leading on coarse pointers without altering line-height', () => {
    const css = readFileSync(resolve(import.meta.dirname, '../index.css'), 'utf8');
    const coarseBlock = css.match(/@media \(pointer: coarse\) \{\s*\.kiki-md a \{[\s\S]*?\}\s*\}/);
    expect(coarseBlock).not.toBeNull();
    expect(coarseBlock![0]).toContain('padding-block: 0.25em;');
    expect(coarseBlock![0]).toContain('margin-block: -0.25em;');
    expect(coarseBlock![0]).not.toContain('line-height');
  });

  it('preserves unencoded CJK #heading links and scrolls matching headings in-container without documentPath', async () => {
    const probe = makeRoot();
    const md = ['[跳到概述](#概述)', '', '## 概述', '', '正文内容'].join('\n');
    await renderSettled(probe.root, <Markdown mode="static" text={md} />);

    expect(probe.container.textContent).not.toContain('[blocked]');
    const anchor = probe.container.querySelector<HTMLAnchorElement>('a')!;
    expect(anchor).not.toBeNull();
    expect(anchor.textContent).toBe('跳到概述');

    const heading = probe.container.querySelector<HTMLElement>('[data-markdown-heading="概述"]')!;
    expect(heading).not.toBeNull();
    const scrollIntoView = vi.fn();
    heading.scrollIntoView = scrollIntoView;

    await act(async () => {
      anchor.click();
    });
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
  });

  it('opens explicit relative extensionless files (./LICENSE) in preview instead of navigating the SPA router', async () => {
    const openFile = vi.fn();
    const preview: MediaPreviewApi = {
      cwd: '/work/repo',
      sessionId: 'session_test',
      openFile,
      openImage: vi.fn(),
      openAttachment: vi.fn(),
      previewTabCount: 0,
      previewPanelOpen: false,
      togglePreviewPanel: vi.fn(),
      openAgentPanel: vi.fn(),
      openBuiltinSkill: vi.fn(),
      activeAgentPanelId: undefined,
    };
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <MediaPreviewContext.Provider value={preview}>
        <Markdown mode="static" text={'See [license](./LICENSE) and [parent makefile](../Makefile).'} documentDirectory="/work/repo/docs" />
      </MediaPreviewContext.Provider>,
    );

    const links = Array.from(probe.container.querySelectorAll<HTMLAnchorElement>('a'));
    expect(links).toHaveLength(2);
    expect(links[0]!.getAttribute('title')).toBe('/work/repo/docs/LICENSE');
    expect(links[1]!.getAttribute('title')).toBe('/work/repo/Makefile');
    expect(probe.container.querySelector('[data-internal-link]')).toBeNull();

    await act(async () => {
      links[0]!.click();
      links[1]!.click();
    });
    expect(openFile).toHaveBeenNthCalledWith(1, { path: '/work/repo/docs/LICENSE' });
    expect(openFile).toHaveBeenNthCalledWith(2, { path: '/work/repo/Makefile' });
  });

  it('preserves anchored annotations below a collapsed phone code block via omitted canonical char compensation', async () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: (query: string) => ({
        matches: query.includes('(pointer: coarse)') && query.includes('(max-width: 639px)'),
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
    try {
      const codeLines = Array.from({ length: 46 }, (_, i) => `const row_${i} = ${i};`).join('\n');
      const trailingProse = 'Important conclusion after long code block.';
      const md = `\`\`\`ts\n${codeLines}\n\`\`\`\n\n${trailingProse}`;
      const start = canonicalSelectionText(codeLines).length;
      const quote = 'Important conclusion';
      const anchorText = canonicalSelectionText(quote);
      const probe = makeRoot();
      await renderSettled(
        probe.root,
        <Markdown
          mode="static"
          text={md}
          sourceBlockId="block-long-code"
          annotationTargets={[
            {
              id: 'ta-after-code',
              quote,
              comment: 'check this',
              source: {
                blockId: 'block-long-code',
                version: sourceTextVersion(md),
                start,
                end: start + anchorText.length,
                text: anchorText,
              },
            },
          ]}
        />,
      );
      expect(probe.container.querySelector('[data-plain-preview="true"]')).not.toBeNull();
      const mark = probe.container.querySelector<HTMLElement>('mark[data-annotation-ref="ta-after-code"]');
      expect(mark).not.toBeNull();
      expect(mark?.textContent).toBe(quote);
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMatchMedia });
    }
  });

  it('scopes Shiki code-block unwrapping to the owning root even when two timelines share identical code, and restores focus after unwrap+resync', () => {
    const sharedCode = 'const sharedVal = 1;';
    const mainRoot = document.createElement('div');
    mainRoot.innerHTML = `<div class="kiki-cb-body"><pre><code>${sharedCode}</code></pre></div>`;
    const subRoot = document.createElement('div');
    subRoot.innerHTML = `<div class="kiki-cb-body"><pre><code>${sharedCode}</code></pre></div>`;
    document.body.append(mainRoot, subRoot);
    const mainBody = mainRoot.querySelector<HTMLElement>('.kiki-cb-body')!;
    const subBody = subRoot.querySelector<HTMLElement>('.kiki-cb-body')!;
    const unregisterMain = registerCodeBlockBody(sharedCode, mainBody);
    const unregisterSub = registerCodeBlockBody(sharedCode, subBody);
    try {
      expect(syncDomAnnotationMarks(mainRoot, [{ id: 'ann-main', quote: 'sharedVal', comment: null }])).toBe(true);
      expect(syncDomAnnotationMarks(subRoot, [{ id: 'ann-sub', quote: 'sharedVal', comment: null }])).toBe(true);
      const mainMark = mainRoot.querySelector<HTMLElement>('mark[data-annotation-ref="ann-main"]')!;
      mainMark.focus();
      expect(document.activeElement).toBe(mainMark);

      // Async Shiki highlight finishing in subRoot for IDENTICAL code must NOT unwrap mainRoot's mark or drop main's focus.
      unwrapDomMarksInCodeBlocks(sharedCode, subRoot);
      expect(subRoot.querySelector('mark[data-annotation-ref="ann-sub"]')).toBeNull();
      expect(mainRoot.querySelector('mark[data-annotation-ref="ann-main"]')).toBe(mainMark);
      expect(document.activeElement).toBe(mainMark);

      // Focus inside a root that IS unwrapped by Shiki is recovered once syncDomAnnotationMarks re-runs.
      expect(syncDomAnnotationMarks(subRoot, [{ id: 'ann-sub', quote: 'sharedVal', comment: null }])).toBe(true);
      const subMark = subRoot.querySelector<HTMLElement>('mark[data-annotation-ref="ann-sub"]')!;
      subMark.focus();
      expect(document.activeElement).toBe(subMark);
      unwrapDomAnnotationMarks(subBody);
      expect(document.activeElement).toBe(document.body);
      expect(syncDomAnnotationMarks(subRoot, [{ id: 'ann-sub', quote: 'sharedVal', comment: null }])).toBe(true);
      expect((document.activeElement as HTMLElement | null)?.dataset['annotationRef']).toBe('ann-sub');
    } finally {
      unregisterMain();
      unregisterSub();
      mainRoot.remove();
      subRoot.remove();
    }
  });
});

describe('Markdown URL vs local path routing and user variant', () => {
  const makePreviewApi = (openFile = vi.fn(), openWeb = vi.fn()): MediaPreviewApi => ({
    cwd: 'C:/work',
    sessionId: undefined,
    openFile,
    openWeb,
    openImage: vi.fn(),
    openAttachment: vi.fn(),
    previewTabCount: 0,
    previewPanelOpen: false,
    togglePreviewPanel: vi.fn(),
    openAgentPanel: vi.fn(),
    openBuiltinSkill: vi.fn(),
    activeAgentPanelId: undefined,
  });

  it('routes CJK-adjacent URLs, bare domains, IP/localhost ports, and wss links as external links instead of local file previews', async () => {
    const openFile = vi.fn();
    const api = makePreviewApi(openFile);
    const probe = makeRoot();
    const sample = [
      '见https://github.com/X-T-E-R/kiki/blob/main/README.md，以及 https://example.com/a，详见说明.md。',
      '还有 nav.zjuam.art、127.0.0.1:8080、localhost:5173/src/main.tsx、havetml.com/f/8q59yeWATg。',
      '查看 [docs](example.com/guide.md) 和 wss://kiki.zjuam.art/api/kiki/relay，本地文件是 apps/kiki-gui/src/App.tsx:42。',
    ].join('\n');

    await renderSettled(probe.root,
      <MemoryRouter>
        <MediaPreviewContext.Provider value={api}>
          <Markdown text={sample} />
        </MediaPreviewContext.Provider>
      </MemoryRouter>,
    );

    const anchors = [...probe.container.querySelectorAll('a')];
    const hrefs = anchors.map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('https://github.com/X-T-E-R/kiki/blob/main/README.md');
    expect(hrefs).toContain('https://example.com/a');
    expect(hrefs).toContain('https://nav.zjuam.art/');
    expect(hrefs).toContain('http://127.0.0.1:8080/');
    expect(hrefs).toContain('http://localhost:5173/src/main.tsx');
    expect(hrefs).toContain('https://havetml.com/f/8q59yeWATg');
    expect(hrefs).toContain('https://example.com/guide.md');
    expect(hrefs).toContain('wss://kiki.zjuam.art/api/kiki/relay');

    // None of the network links should be marked as local file links or call openFile on click
    const externalHrefs = [
      'https://github.com/X-T-E-R/kiki/blob/main/README.md',
      'https://example.com/a',
      'https://nav.zjuam.art/',
      'http://127.0.0.1:8080/',
      'http://localhost:5173/src/main.tsx',
      'https://havetml.com/f/8q59yeWATg',
      'https://example.com/guide.md',
    ];
    for (const href of externalHrefs) {
      const a = anchors.find((el) => el.getAttribute('href') === href);
      expect(a, `missing anchor for ${href}`).toBeDefined();
      expect(a!.dataset['fileLink']).toBeUndefined();
      await act(async () => { a!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
    }
    expect(openFile).not.toHaveBeenCalled();

    // Real local file citation still calls openFile with line number
    const localLink = anchors.find((el) => el.textContent?.includes('App.tsx:42'));
    expect(localLink).toBeDefined();
    await act(async () => { localLink!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
    expect(openFile).toHaveBeenCalledWith(expect.objectContaining({ path: 'C:/work/apps/kiki-gui/src/App.tsx', line: 42 }));
  });

  it('recognizes /p, /h, and /spaces app routes as internal links instead of local file links', async () => {
    const openFile = vi.fn();
    const api = makePreviewApi(openFile);
    const probe = makeRoot();
    await renderSettled(probe.root,
      <MemoryRouter>
        <MediaPreviewContext.Provider value={api}>
          <Markdown text={'[peer](/p/conn-1/s/session_abc) [home](/h/home-1/usage) [spaces](/spaces)'} />
        </MediaPreviewContext.Provider>
      </MemoryRouter>,
    );
    const links = [...probe.container.querySelectorAll('a')];
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['/p/conn-1/s/session_abc', '/h/home-1/usage', '/spaces']);
    for (const link of links) {
      expect(link.dataset['fileLink']).toBeUndefined();
      await act(async () => { link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
    }
    expect(openFile).not.toHaveBeenCalled();
  });

  it('renders user variant with soft line breaks, fenced code, inline refs, and annotation highlights', async () => {
    const probe = makeRoot();
    const content = [
      '第一行 **重点**',
      '第二行 见https://example.com/spec 还有 @worker 与 /s/session_example',
      '',
      '```ts',
      'const keep = 1;',
      '```',
    ].join('\n');

    await renderSettled(probe.root,
      <MemoryRouter>
        <Markdown
          text={content}
          variant="user"
          userRefs={{}}
          annotationTargets={[{ id: 'ta-user-1', quote: '重点', comment: null }]}
        />
      </MemoryRouter>,
    );

    expect(probe.container.querySelector('.kiki-md--user')).not.toBeNull();
    expect(probe.container.querySelector('strong, [data-streamdown="strong"]')?.textContent).toBe('重点');
    expect(probe.container.querySelector('br')).not.toBeNull();
    expect(probe.container.querySelector('pre code')?.textContent).toContain('const keep = 1;');
    expect(probe.container.querySelector('a[href="https://example.com/spec"]')).not.toBeNull();
    expect(probe.container.querySelector('[data-ref-chip="subagent"]')).not.toBeNull();
    expect(probe.container.querySelector('[data-thread-ref-chip]')).not.toBeNull();
    expect(probe.container.querySelector('mark[data-annotation-ref="ta-user-1"]')?.textContent).toBe('重点');
  });

  it('does not autolink everyday code identifiers or local bundle paths into external https URLs, while autolinking linux.do/t/123', async () => {
    const api = makePreviewApi();
    const probe = makeRoot();
    await renderSettled(probe.root,
      <MemoryRouter>
        <MediaPreviewContext.Provider value={api}>
          <Markdown
            mode="static"
            text="Check session.id, console.info, button.click, task.run, Kiki.app, Kiki.app/Contents/MacOS/Kiki, router.link, rect.top, api.docs, room.chat, agent.bot, and linux.do/t/123."
          />
        </MediaPreviewContext.Provider>
      </MemoryRouter>,
    );
    const externalLinks = [...probe.container.querySelectorAll('a[target="_blank"]')].map((a) => a.getAttribute('href'));
    expect(externalLinks).toEqual(['https://linux.do/t/123']);
  });

  it('keeps settled static user bubbles free of streaming remend auto-completion artifacts', async () => {
    const probe = makeRoot();
    await renderSettled(probe.root,
      <MemoryRouter>
        <Markdown
          mode="static"
          variant="user"
          text={'check [WIP\n看下 `foo 怎么回事\n*note: check this'}
        />
      </MemoryRouter>,
    );
    expect(probe.container.querySelector('a')).toBeNull();
    expect(probe.container.querySelector('code')).toBeNull();
    expect(probe.container.querySelector('em')).toBeNull();
    expect(probe.container.textContent).toContain('check [WIP');
    expect(probe.container.textContent).toContain('看下 `foo 怎么回事');
    expect(probe.container.textContent).toContain('*note: check this');
  });

  it('renders variant="inline" without nesting block div elements inside phrasing wrappers', async () => {
    const probe = makeRoot();
    await renderSettled(probe.root,
      <MemoryRouter>
        <button type="button">
          <Markdown text="**Option A** `streamdown` https://example.com/a" mode="static" variant="inline" nonInteractiveLinks />
        </button>
      </MemoryRouter>,
    );
    const button = probe.container.querySelector('button')!;
    expect(button.querySelector('div')).toBeNull();
    expect(button.querySelector('p')).toBeNull();
    expect(button.querySelector('a')).toBeNull();
    expect(button.querySelector('strong, [data-streamdown="strong"]')?.textContent).toBe('Option A');
    expect(button.querySelector('code')?.textContent).toBe('streamdown');
  });

  it('never throws URIError on lone UTF-16 surrogates in prose, inline code, links, images, or user tokens', async () => {
    const api = makePreviewApi();
    const cases = [
      'saved to report\uD83D.md ok',
      'see notes/plan-\uD83D.md',
      '`out/\uDE00x.png`',
      '[x](docs/\uD800a.md)',
      '[rel](./dir\uD83D)',
      '![i](a\uDC00.png)',
    ];
    for (const mode of ['streaming', 'static'] as const) {
      for (const sample of cases) {
        const probe = makeRoot();
        await renderSettled(
          probe.root,
          <MemoryRouter>
            <MediaPreviewContext.Provider value={api}>
              <Markdown mode={mode} text={sample} variant="user" userRefs={{}} />
            </MediaPreviewContext.Provider>
          </MemoryRouter>,
        );
        expect(probe.container.querySelector('.kiki-md')).not.toBeNull();
        expect(probe.container.innerHTML).not.toBe('');
      }
    }
  });

  it('renders 200 KB pathological unclosed GFM tables, emphasis storms, deep blockquotes, and HTML storms in < 100 ms without freezing', async () => {
    const pathologicalCases = [
      '| x | y \n'.repeat(25_000),
      '*a_b**c__'.repeat(23_000),
      `${'>'.repeat(5000)} x`,
      '<div><span>'.repeat(18_000),
      `${'['.repeat(20_000)}x${']'.repeat(20_000)}`,
    ];
    for (const mode of ['streaming', 'static'] as const) {
      for (const sample of pathologicalCases) {
        const probe = makeRoot();
        const started = performance.now();
        await renderSettled(
          probe.root,
          <MemoryRouter>
            <Markdown mode={mode} text={sample} />
          </MemoryRouter>,
        );
        const elapsedMs = performance.now() - started;
        expect(elapsedMs).toBeLessThan(100);
        expect(probe.container.querySelector('[data-markdown-fallback="pathological"]')).not.toBeNull();
      }
    }
  });

  it('keeps legitimate 600-row tables and link-dense reference blocks on the full Markdown path', async () => {
    const bigTable = [
      '| id | name | status |',
      '| --- | --- | --- |',
      ...Array.from({ length: 600 }, (_, i) => `| ${i + 1} | item-${i + 1} | ok |`),
    ].join('\n');
    const tableProbe = makeRoot();
    await renderSettled(
      tableProbe.root,
      <MemoryRouter>
        <Markdown mode="static" text={bigTable} />
      </MemoryRouter>,
    );
    expect(tableProbe.container.querySelector('[data-markdown-fallback="pathological"]')).toBeNull();
    const tableWrapper = tableProbe.container.querySelector<HTMLElement>('[data-streamdown="table-wrapper"]');
    const tableEl = tableProbe.container.querySelector('table');
    expect(tableEl).not.toBeNull();
    expect(tableWrapper?.getAttribute('data-virtualized')).toBe('true');
    expect(tableWrapper?.getAttribute('data-table-total-rows')).toBe('600');
    expect(tableEl?.getAttribute('aria-rowcount')).toBe('601');
    const mountedRows = tableProbe.container.querySelectorAll('tbody tr:not([data-table-spacer])');
    expect(mountedRows.length).toBeGreaterThan(0);
    expect(mountedRows.length).toBeLessThan(60);

    const manyLinks = Array.from(
      { length: 1_100 },
      (_, i) => `- [ref-${i + 1}](https://example.com/item/${i + 1})`,
    ).join('\n');
    const linksProbe = makeRoot();
    await renderSettled(
      linksProbe.root,
      <MemoryRouter>
        <Markdown mode="static" text={manyLinks} />
      </MemoryRouter>,
    );
    expect(linksProbe.container.querySelector('[data-markdown-fallback="pathological"]')).toBeNull();
    expect(linksProbe.container.querySelectorAll('a')).toHaveLength(1_100);
  });

  it('does not link prose framework names, abbreviations, method calls, or IPv6 URLs as local files while keeping CJK-punctuated README.md clickable', async () => {
    const openFile = vi.fn();
    const api = makePreviewApi(openFile);
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <MemoryRouter>
        <MediaPreviewContext.Provider value={api}>
          <Markdown
            mode="static"
            text="Using Node.js, Next.js, Vue.js, Three.js (e.g. console.log() or foo.py()). Visit http://[::1]:8080/test.md or [::1]:8080/test.md. 请看 README.md。然后继续。"
          />
        </MediaPreviewContext.Provider>
      </MemoryRouter>,
    );
    const links = [...probe.container.querySelectorAll('a')];
    const fileLinks = links.filter((a) => a.getAttribute('title') !== null);
    expect(fileLinks.map((a) => a.textContent)).toEqual(['README.md']);
    expect(fileLinks[0]!.getAttribute('title')).toBe('C:/work/README.md');
    const externalHrefs = links.filter((a) => a.getAttribute('target') === '_blank').map((a) => a.getAttribute('href'));
    expect(externalHrefs).toContain('http://[::1]:8080/test.md');
  });

  it('links inline-code and Markdown folders, POSIX absolute paths, line ranges, file:/// URIs, and well-known extensionless files', async () => {
    const openFile = vi.fn();
    const api = makePreviewApi(openFile);
    const probe = makeRoot();
    const sample = [
      'Inspect `apps/kiki-gui/`, `~/.kiki/`, `C:\\Users\\me\\repo\\`, and `/Users/me/project/`.',
      'See [routes](./apps/kiki-gui/) and [home](~/projects/).',
      'Also check `/Users/me/app.ts`, `/etc/nginx/nginx.conf`, `/opt/tools/run.sh:42`, `src/app.ts:10-20`, `src/app.ts:10\u201320`, `src/app.ts:L10-L20`, `src/app.ts:L10C5`, `fs.ts:311,864`, `file:///C:/Users/me/My%20Docs/notes.md`, `Makefile`, `Dockerfile`, `README`, `src/Makefile`, and `.gitignore`.',
      'Prose Windows dir C:\\Users\\me\\repo\\ and file C:\\Users\\me\\repo\\index.ts:12-20.',
    ].join('\n\n');

    await renderSettled(
      probe.root,
      <MemoryRouter>
        <MediaPreviewContext.Provider value={api}>
          <Markdown mode="static" text={sample} />
        </MediaPreviewContext.Provider>
      </MemoryRouter>,
    );

    const links = [...probe.container.querySelectorAll('a')];
    const clickByText = async (text: string) => {
      const target = links.find((a) => a.textContent === text);
      expect(target, `expected clickable link for "${text}"`).toBeDefined();
      await act(async () => {
        target!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
    };

    await clickByText('apps/kiki-gui/');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: 'C:/work/apps/kiki-gui', isDirectory: true }),
    );

    await clickByText('~/.kiki/');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: '~/.kiki/', isDirectory: true }),
    );

    await clickByText('C:\\Users\\me\\repo\\');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: 'C:\\Users\\me\\repo\\', isDirectory: true }),
    );

    await clickByText('/Users/me/project/');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: '/Users/me/project/', isDirectory: true }),
    );

    await clickByText('routes');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: 'C:/work/apps/kiki-gui', isDirectory: true }),
    );

    await clickByText('home');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: '~/projects/', isDirectory: true }),
    );

    await clickByText('/Users/me/app.ts');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: '/Users/me/app.ts' }),
    );

    await clickByText('/etc/nginx/nginx.conf');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: '/etc/nginx/nginx.conf' }),
    );

    await clickByText('/opt/tools/run.sh:42');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: '/opt/tools/run.sh', line: 42 }),
    );

    await clickByText('src/app.ts:10-20');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: 'C:/work/src/app.ts', line: 10 }),
    );

    await clickByText('src/app.ts:10\u201320');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: 'C:/work/src/app.ts', line: 10 }),
    );

    await clickByText('src/app.ts:L10-L20');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: 'C:/work/src/app.ts', line: 10 }),
    );

    await clickByText('src/app.ts:L10C5');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: 'C:/work/src/app.ts', line: 10, column: 5 }),
    );

    await clickByText('fs.ts:311,864');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: 'C:/work/fs.ts', line: 311 }),
    );

    await clickByText('file:///C:/Users/me/My%20Docs/notes.md');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: 'C:/Users/me/My Docs/notes.md' }),
    );

    await clickByText('Makefile');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: 'C:/work/Makefile' }),
    );

    await clickByText('Dockerfile');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: 'C:/work/Dockerfile' }),
    );

    await clickByText('README');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: 'C:/work/README' }),
    );

    await clickByText('src/Makefile');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: 'C:/work/src/Makefile' }),
    );

    await clickByText('.gitignore');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: 'C:/work/.gitignore' }),
    );

    await clickByText('C:\\Users\\me\\repo\\index.ts:12-20');
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ path: 'C:\\Users\\me\\repo\\index.ts', line: 12 }),
    );
  });

  it('keeps API endpoints, shell commands, flags, and ordinary identifiers unlinked inside inline code', async () => {
    const openFile = vi.fn();
    const api = makePreviewApi(openFile);
    const probe = makeRoot();
    await renderSettled(
      probe.root,
      <MemoryRouter>
        <MediaPreviewContext.Provider value={api}>
          <Markdown
            mode="static"
            text="Keep `/api/v1/sessions`, `/healthz`, `/v1/chat/completions`, `/metrics`, `/s/session_1`, `git status`, `npm run build`, `--flag`, `foo`, and `10:20` unlinked."
          />
        </MediaPreviewContext.Provider>
      </MemoryRouter>,
    );
    expect(probe.container.querySelectorAll('a')).toHaveLength(0);
    expect(openFile).not.toHaveBeenCalled();
  });
});

describe('zero-unmount streaming Markdown pipeline', () => {
  const makePreviewApi = (openFile = vi.fn()): MediaPreviewApi => ({
    cwd: 'C:/work',
    sessionId: undefined,
    openFile,
    openImage: vi.fn(),
    openAttachment: vi.fn(),
    previewTabCount: 0,
    previewPanelOpen: false,
    togglePreviewPanel: vi.fn(),
    openAgentPanel: vi.fn(),
    openBuiltinSkill: vi.fn(),
    activeAgentPanelId: undefined,
  });

  it('partitions via parseMarkdownIntoBlocks with a 2-block trailing holdback across fences, loose lists, display math, tables, HTML, inline $$, and ref-defs', () => {
    let state: StreamingDocumentState | null = null;
    const step = (text: string, streaming = true) => {
      state = projectStreamingDocument(state, text, streaming);
      expect(state.blocks.map((b) => b.raw).join('')).toBe(text);
      return state;
    };

    // Unclosed backtick fence with blank line inside stays in one open block.
    const s1 = step('Intro paragraph.\n\n```ts\nconst a = 1;\n\nconst b = 2;');
    expect(s1.blocks).toHaveLength(2);
    expect(s1.blocks[0]!.frozen).toBe(false);
    expect(s1.blocks[1]!.frozen).toBe(false);
    expect(s1.blocks[1]!.openFence).toEqual({ char: '`', length: 3 });

    // O(suffix) open-fence append reuses preceding block reference verbatim without re-lexing.
    const s2 = step('Intro paragraph.\n\n```ts\nconst a = 1;\n\nconst b = 2;\nconst c = 3;');
    expect(s2.blocks[0]).toBe(s1.blocks[0]);
    expect(s2.blocks[1]!.openFence).toEqual({ char: '`', length: 3 });

    // Closing fence without trailing newline is NOT yet confirmed closed while streaming.
    const s3 = step('Intro paragraph.\n\n```ts\nconst a = 1;\n\nconst b = 2;\nconst c = 3;\n```');
    expect(s3.blocks[1]!.frozen).toBe(false);
    expect(s3.blocks[1]!.openFence).toEqual({ char: '`', length: 3 });

    // Once newline terminates the closing fence, openFence clears with the same key; a 3rd block freezes block 0.
    const s4 = step('Intro paragraph.\n\n```ts\nconst a = 1;\n\nconst b = 2;\nconst c = 3;\n```\n');
    expect(s4.blocks[0]).toBe(s1.blocks[0]);
    expect(s4.blocks[1]!.key).toBe(s1.blocks[1]!.key);
    expect(s4.blocks[1]!.openFence).toBeUndefined();

    const s5 = step('Intro paragraph.\n\n```ts\nconst a = 1;\n\nconst b = 2;\nconst c = 3;\n```\n\nAfter fence.');
    expect(s5.blocks).toHaveLength(3);
    expect(s5.blocks[0]!.frozen).toBe(true);
    expect(s5.blocks[1]!.key).toBe(s1.blocks[1]!.key);
    expect(s5.blocks[2]!.raw).toBe('After fence.');

    // Tilde fence spanning blank lines stays together and freezes once 2 trailing blocks follow.
    const tilde = projectStreamingDocument(null, '~~~\nline 1\n\nline 2\n~~~\n\nAfter\n\nThird', true);
    expect(tilde.blocks.map((b) => b.raw).join('')).toBe('~~~\nline 1\n\nline 2\n~~~\n\nAfter\n\nThird');
    expect(tilde.blocks).toHaveLength(3);
    expect(tilde.blocks[0]!.frozen).toBe(true);
    expect(tilde.blocks[0]!.raw).toContain('line 1\n\nline 2');

    // Display math ($$, $$ {meta}, \[, \begin{aligned}) across blank lines never splits prematurely.
    for (const mathBlock of [
      '$$\na = 1\n\nb = 2\n$$\n\nNext\n\nThird',
      '$$ {meta}\n\nx^2\n\n$$\n\nNext\n\nThird',
      '\\[\nx + y\n\n= z\n\\]\n\nNext\n\nThird',
      '\\begin{aligned}\na &= 1 \\\\\n\nb &= 2\n\\end{aligned}\n\nNext\n\nThird',
    ]) {
      const m = projectStreamingDocument(null, mathBlock, true);
      expect(m.blocks.map((b) => b.raw).join('')).toBe(mathBlock);
      expect(m.blocks).toHaveLength(3);
      expect(m.blocks[0]!.frozen).toBe(true);
      expect(m.blocks[1]!.raw.trim()).toBe('Next');
    }

    // Inline literal `$$` in prose or inline code NEVER locks subsequent blocks from freezing.
    const inlineDollarDoc = 'Cost is $$ per unit.\n\n$$ is the shell PID.\n\nUse `$$` here.\n\nFourth\n\nFifth';
    const inlineDollarState = projectStreamingDocument(null, inlineDollarDoc, true);
    expect(inlineDollarState.blocks.map((b) => b.raw).join('')).toBe(inlineDollarDoc);
    expect(inlineDollarState.blocks).toHaveLength(5);
    expect(inlineDollarState.frozenCount).toBe(3);

    // Split-chunk multiword `$$ equation label` coalesces cleanly once its closing `$$` arrives.
    const metaMathHalf = projectStreamingDocument(null, 'Intro.\n\n$$ equation label\n\nx^2\n\ny^2', true);
    const metaMathFull = projectStreamingDocument(metaMathHalf, 'Intro.\n\n$$ equation label\n\nx^2\n\ny^2\n\n$$\n\nAfter.', false);
    const metaMathOneShot = projectStreamingDocument(null, 'Intro.\n\n$$ equation label\n\nx^2\n\ny^2\n\n$$\n\nAfter.', false);
    expect(metaMathFull.blocks.map((b) => b.raw)).toEqual(metaMathOneShot.blocks.map((b) => b.raw));
    expect(metaMathFull.blocks).toHaveLength(3);
    expect(metaMathFull.blocks[0]!.raw.trim()).toBe('Intro.');
    expect(metaMathFull.blocks[1]!.raw).toContain('equation label');
    expect(metaMathFull.blocks[1]!.raw).toContain('$$');
    expect(metaMathFull.blocks[2]!.raw.trim()).toBe('After.');

    // Loose list with indented heading stays ONE list block across blank lines.
    const indentedHeadingList = projectStreamingDocument(null, '- first\n\n  ## detail\n\n- second', true);
    expect(indentedHeadingList.blocks).toHaveLength(1);
    expect(indentedHeadingList.blocks[0]!.raw).toBe('- first\n\n  ## detail\n\n- second');

    // Retroactive merge: `Intro\n#` holds back `Intro\n` so `Intro\n#topic` collapses into 1 paragraph.
    const partialHash = projectStreamingDocument(null, 'Intro\n#', true);
    expect(partialHash.frozenCount).toBe(0);
    const mergedHash = projectStreamingDocument(partialHash, 'Intro\n#topic', true);
    expect(mergedHash.blocks).toHaveLength(1);
    expect(mergedHash.blocks[0]!.raw).toBe('Intro\n#topic');

    // Loose list across blank lines stays ONE block until non-list siblings follow.
    const listOpen = projectStreamingDocument(null, '- first\n\n- second\n\n  nested para\n\n', true);
    expect(listOpen.blocks).toHaveLength(1);
    expect(listOpen.blocks[0]!.frozen).toBe(false);
    const listClosed = projectStreamingDocument(listOpen, '- first\n\n- second\n\n  nested para\n\nAfter list.\n\nThird.', true);
    expect(listClosed.blocks).toHaveLength(3);
    expect(listClosed.blocks[0]!.frozen).toBe(true);
    expect(listClosed.blocks[0]!.raw).toContain('- second');
    expect(listClosed.blocks[1]!.raw.trim()).toBe('After list.');

    // Multi-line HTML block stays intact across blank lines.
    const html = projectStreamingDocument(null, '<details>\n\nHidden body\n\n</details>\n\nAfter\n\nThird', true);
    expect(html.blocks).toHaveLength(3);
    expect(html.blocks[0]!.frozen).toBe(true);
    expect(html.blocks[0]!.raw).toContain('</details>');

    // Growing table stays in one block until blank line + following blocks.
    const tableGrow = projectStreamingDocument(null, '| A | B |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n', true);
    expect(tableGrow.blocks).toHaveLength(1);
    const tableDone = projectStreamingDocument(tableGrow, '| A | B |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n\nSummary.\n\nEnd.', true);
    expect(tableDone.blocks).toHaveLength(3);
    expect(tableDone.blocks[0]!.frozen).toBe(true);

    // Footnote definition uses whole-document mode and bumps the block key when `[^1]:` arrives.
    const fnBefore = projectStreamingDocument(null, 'Claim[^1].\n\nBody.', true);
    expect(fnBefore.wholeDocument).toBe(true);
    expect(fnBefore.blocks).toHaveLength(1);
    const fnAfter = projectStreamingDocument(fnBefore, 'Claim[^1].\n\nBody.\n\n[^1]: Proof.', true);
    expect(fnAfter.wholeDocument).toBe(true);
    expect(fnAfter.blocks[0]!.key).not.toBe(fnBefore.blocks[0]!.key);
    const fnContinued = projectStreamingDocument(fnAfter, 'Claim[^1].\n\nBody.\n\n[^1]: Proof extended.', true);
    expect(fnContinued.blocks[0]!.key).toBe(fnAfter.blocks[0]!.key);

    // Late EOF reference link definition without trailing newline publishes on settle (streaming: false).
    const refStream = projectStreamingDocument(null, 'Read [guide][g].\n\n[g]: https://example.test/g', true);
    expect(refStream.refDefMap.size).toBe(0);
    expect(refStream.hasPendingRefDefAtEof).toBe(true);
    const refSettled = projectStreamingDocument(refStream, 'Read [guide][g].\n\n[g]: https://example.test/g', false);
    expect(refSettled.refDefMap.get('g')).toBe('[g]: https://example.test/g');

    // Fence opened on a list-marker line (`- ```md`) containing `[^n]:` never locks wholeDocument or blocks freezing.
    const markerFenceDoc = '- ```md\n  [^n]: Example\n  ```\n\nSecond block.\n\nThird block.\n\nFourth block.';
    const markerFenceState = projectStreamingDocument(null, markerFenceDoc, true);
    expect(markerFenceState.wholeDocument).toBe(false);
    expect(markerFenceState.frozenEndOffset).toBeGreaterThan(0);
    expect(markerFenceState.blocks.map((b) => b.raw).join('')).toBe(markerFenceDoc);

    // Mid-line escaped `\[` prose never opens a multi-block display-math merge.
    const escapedBracketDoc = 'Prose \\[as cited in books.\n\nSecond block.\n\nThird block.';
    const escapedBracketState = projectStreamingDocument(null, escapedBracketDoc, true);
    expect(escapedBracketState.blocks).toHaveLength(3);
    expect(escapedBracketState.frozenCount).toBe(1);

    // Dedent out of an unclosed indented list fence followed by top-level `[^n]:` updates the whole-doc signature.
    const dedentBefore = projectStreamingDocument(null, 'Claim[^n].\n\n- item\n\n  ```text\n  literal\n\n', true);
    expect(dedentBefore.wholeDocument).toBe(true);
    const dedentAfter = projectStreamingDocument(
      dedentBefore,
      'Claim[^n].\n\n- item\n\n  ```text\n  literal\n\n[^n]: A proper footnote after the list.\n',
      true,
    );
    expect(dedentAfter.wholeDocument).toBe(true);
    expect(dedentAfter.blocks[0]!.key).not.toBe(dedentBefore.blocks[0]!.key);

    // Projection before lazy runtime loads re-partitions cleanly once marked Lexer arrives.
    const multiBlockText = 'First block.\n\nSecond block.\n\nThird block.';
    const preLoad = projectStreamingDocument(null, multiBlockText, true, null);
    expect(preLoad.wholeDocument).toBe(true);
    expect(preLoad.awaitingParser).toBe(true);
    const postLoad = projectStreamingDocument(preLoad, multiBlockText, true);
    expect(postLoad.wholeDocument).toBe(false);
    expect(postLoad.blocks).toHaveLength(3);
    expect(postLoad.frozenCount).toBe(1);
  });

  it('preserves 100% of committed prefix DOM nodes and live selection across tail growth and streaming: true -> false', async () => {
    const openFile = vi.fn();
    const api = makePreviewApi(openFile);
    const probe = makeRoot();
    const prefix = [
      '# Architecture Overview',
      '',
      'Inspect `apps/kiki-gui/src/components/Markdown.tsx:10-20` and `~/.kiki/` for details.',
      '',
      '```ts',
      'const stableCode = 42;',
      '```',
      '',
      '| Metric | Target |',
      '| --- | --- |',
      '| Unmounts | 0 |',
      '',
      '',
    ].join('\n');

    const draw = (text: string, streaming: boolean) => (
      <MemoryRouter>
        <MediaPreviewContext.Provider value={api}>
          <Markdown text={text} streaming={streaming} sourceBlockId="msg-stream-1" />
        </MediaPreviewContext.Provider>
      </MemoryRouter>
    );

    await renderSettled(probe.root, draw(`${prefix}Streaming tail part 1`, true));

    const rootEl = probe.container.querySelector<HTMLElement>('[data-source-block-id="msg-stream-1"]')!;
    const h1Before = probe.container.querySelector('h1')!;
    const proseBefore = probe.container.querySelector('p')!;
    const fileLinkBefore = probe.container.querySelector('a')!;
    const codeBlockBefore = probe.container.querySelector('.kiki-cb')!;
    const tableBefore = probe.container.querySelector('table')!;

    expect(rootEl).not.toBeNull();
    expect(h1Before.textContent).toBe('Architecture Overview');
    expect(fileLinkBefore.textContent).toBe('apps/kiki-gui/src/components/Markdown.tsx:10-20');
    expect(codeBlockBefore.textContent).toContain('const stableCode = 42;');
    expect(tableBefore.textContent).toContain('Unmounts');

    // Establish a live DOM text selection inside the committed prefix prose.
    const selection = window.getSelection()!;
    const range = document.createRange();
    const h1TextNode = h1Before.firstChild!;
    range.setStart(h1TextNode, 0);
    range.setEnd(h1TextNode, 'Architecture'.length);
    selection.removeAllRanges();
    selection.addRange(range);
    expect(selection.toString()).toBe('Architecture');

    // Observe the frozen prefix nodes for any DOM mutation while tail grows and settles.
    let prefixMutations = 0;
    const observer = new MutationObserver((records) => { prefixMutations += records.length; });
    observer.observe(h1Before, { childList: true, subtree: true, characterData: true });
    observer.observe(proseBefore, { childList: true, subtree: true, characterData: true });
    observer.observe(tableBefore, { childList: true, subtree: true, characterData: true });

    try {
      // Append multiple streaming chunks to the tail.
      for (const tail of [
        'Streaming tail part 1, adding **bold',
        'Streaming tail part 1, adding **bold** text',
        'Streaming tail part 1, adding **bold** text and final words.',
      ]) {
        await renderSettled(probe.root, draw(`${prefix}${tail}`, true));
      }

      // Transition streaming: true -> false (turn end).
      await renderSettled(
        probe.root,
        draw(`${prefix}Streaming tail part 1, adding **bold** text and final words.`, false),
      );

      // Single root and EVERY committed prefix DOM node must keep exact identity (zero unmount).
      expect(probe.container.querySelector('[data-source-block-id="msg-stream-1"]')).toBe(rootEl);
      expect(probe.container.querySelector('h1')).toBe(h1Before);
      expect(probe.container.querySelector('p')).toBe(proseBefore);
      expect(probe.container.querySelector('a')).toBe(fileLinkBefore);
      expect(probe.container.querySelector('.kiki-cb')).toBe(codeBlockBefore);
      expect(probe.container.querySelector('table')).toBe(tableBefore);
      expect(prefixMutations).toBe(0);

      // Live selection on committed prefix survived both streaming appends and settle.
      expect(selection.toString()).toBe('Architecture');
      expect(selection.anchorNode).toBe(h1TextNode);
      const captured = selectionSourceAnchor(selection);
      expect(captured).not.toBeNull();
      expect(captured?.blockId).toBe('msg-stream-1');

      // Settled tail rendered formatted bold text cleanly.
      expect(probe.container.querySelector('[data-streamdown="strong"]')?.textContent).toBe('bold');

      // Slice-0 file links inside the frozen prefix remain interactive after settle.
      await act(async () => {
        fileLinkBefore.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(openFile).toHaveBeenCalledWith(
        expect.objectContaining({ path: 'C:/work/apps/kiki-gui/src/components/Markdown.tsx', line: 10 }),
      );
    } finally {
      observer.disconnect();
    }
  });

  it('preserves prefix DOM identity across mode="streaming" -> mode="static" transitions as well', async () => {
    const probe = makeRoot();
    const md = '## Section One\n\nParagraph before code.\n\n```js\nconsole.log(1);\n```\n\nFinal tail.';
    await renderSettled(probe.root, <MemoryRouter><Markdown text={md} mode="streaming" /></MemoryRouter>);
    const h2Before = probe.container.querySelector('h2')!;
    const codeBefore = probe.container.querySelector('.kiki-cb')!;

    await renderSettled(probe.root, <MemoryRouter><Markdown text={md} mode="static" /></MemoryRouter>);
    expect(probe.container.querySelector('h2')).toBe(h2Before);
    expect(probe.container.querySelector('.kiki-cb')).toBe(codeBefore);
    expect(probe.container.textContent).toContain('Final tail.');
  });

  it('refreshes only blocks referencing a late [ref]: url while leaving inline-link headings and code blocks untouched', async () => {
    const probe = makeRoot();
    const part1 = [
      '# [Inline Link](https://example.test/inline)',
      '',
      'Read [the manual][manual] for full setup.',
      '',
      '```ts',
      'const unchangedCode = true;',
      '```',
      '',
      'Wrapping up',
    ].join('\n');

    await renderSettled(probe.root, <MemoryRouter><Markdown text={part1} streaming={true} /></MemoryRouter>);
    const h1Before = probe.container.querySelector('h1')!;
    const inlineLinkBefore = h1Before.querySelector('a')!;
    const codeBlockBefore = probe.container.querySelector('.kiki-cb')!;
    expect(probe.container.querySelector('a[href="https://example.test/manual"]')).toBeNull();

    const part2 = `${part1}.\n\n[manual]: https://example.test/manual`;
    await renderSettled(probe.root, <MemoryRouter><Markdown text={part2} streaming={false} /></MemoryRouter>);

    // The link in block 1 resolved cleanly once the late definition arrived.
    const link = probe.container.querySelector<HTMLAnchorElement>('a[href="https://example.test/manual"]');
    expect(link).not.toBeNull();
    expect(link?.textContent).toBe('the manual');
    // Unrelated frozen heading (with inline link) and code block stayed mounted with identical DOM identity.
    expect(probe.container.querySelector('h1')).toBe(h1Before);
    expect(probe.container.querySelector('h1 a')).toBe(inlineLinkBefore);
    expect(probe.container.querySelector('.kiki-cb')).toBe(codeBlockBefore);
  });

  it('maintains CommonMark/GFM parity for headings+ref-defs, quoted/multiline defs, quoted footnotes, malformed defs, ambiguous EOF ordered lists, and HTML processing instructions', async () => {
    const cases: Array<{ readonly label: string; readonly chunks: readonly string[]; readonly assert: (container: HTMLElement) => void }> = [
      {
        label: 'definition immediately after ATX heading',
        chunks: ['# Heading\n[ref]: https://example.test/h\n\nSee [link][ref].'],
        assert: (c) => {
          expect(c.querySelector('a[href="https://example.test/h"]')?.textContent).toBe('link');
        },
      },
      {
        label: 'definition inside blockquote',
        chunks: ['See [quoted][q].\n\n', 'See [quoted][q].\n\n> [q]: https://example.test/q'],
        assert: (c) => {
          expect(c.querySelector('a[href="https://example.test/q"]')?.textContent).toBe('quoted');
        },
      },
      {
        label: 'multiline reference label definition',
        chunks: ['See [multi][my\nref].\n\n', 'See [multi][my\nref].\n\n[my\nref]: https://example.test/ml'],
        assert: (c) => {
          expect(c.querySelector('a[href="https://example.test/ml"]')?.textContent).toBe('multi');
        },
      },
      {
        label: 'quoted footnote definition',
        chunks: ['Claim[^1].\n\n', 'Claim[^1].\n\n> [^1]: Quoted footnote body.'],
        assert: (c) => {
          expect(c.querySelector('[data-footnotes], section.footnotes')).not.toBeNull();
          expect(c.textContent).toContain('Quoted footnote body.');
        },
      },
      {
        label: 'malformed definition preserves literal text',
        chunks: ['Intro.\n\n[x]: not(a'],
        assert: (c) => {
          expect(c.textContent).toContain('[x]: not(a');
        },
      },
      {
        label: 'ambiguous EOF digit after ordered list stays one <ol>',
        chunks: ['1. one\n\n2', '1. one\n\n2. two'],
        assert: (c) => {
          expect(c.querySelectorAll('ol')).toHaveLength(1);
          expect(c.querySelectorAll('ol li')).toHaveLength(2);
        },
      },
      {
        label: 'HTML processing instruction spans blank lines without leaking inner markdown',
        chunks: ['<?start\n\n**inside**', '<?start\n\n**inside**\n\n?>\n\nAfter'],
        assert: (c) => {
          expect(c.querySelector('strong, [data-streamdown="strong"]')).toBeNull();
          expect(c.textContent).toContain('After');
        },
      },
      {
        label: 'loose list containing an indented ATX heading stays one <ul>',
        chunks: ['- first\n\n  ## detail', '- first\n\n  ## detail\n\n- second'],
        assert: (c) => {
          expect(c.querySelectorAll('ul')).toHaveLength(1);
          expect(c.querySelectorAll('ul > li')).toHaveLength(2);
          expect(c.querySelector('ul > li h2')?.textContent).toBe('detail');
        },
      },
      {
        label: 'partial # after paragraph merges back into one paragraph when topic arrives',
        chunks: ['Intro\n#', 'Intro\n#topic'],
        assert: (c) => {
          expect(c.querySelector('h1')).toBeNull();
          expect(c.querySelectorAll('p')).toHaveLength(1);
          expect(c.querySelector('p')?.textContent).toContain('Intro');
          expect(c.querySelector('p')?.textContent).toContain('#topic');
        },
      },
      {
        label: 'late footnote definition upgrades earlier Claim[^n]. instead of serving stale memoized literal',
        chunks: ['Claim[^n].\n\nMore prose.', 'Claim[^n].\n\nMore prose.\n\n[^n]: Note'],
        assert: (c) => {
          const firstPara = c.querySelector('p')!;
          expect(firstPara.textContent).not.toContain('[^n]');
          expect(firstPara.querySelector('sup a')).not.toBeNull();
          expect(c.querySelector('[data-footnotes], section.footnotes')?.textContent).toContain('Note');
        },
      },
      {
        label: 'legitimate [x] shortcut reference link resolves outside task-list checkboxes',
        chunks: [
          '- [x] done\n\nRead [x] for details.\n\nAnother paragraph.\n\nTail',
          '- [x] done\n\nRead [x] for details.\n\nAnother paragraph.\n\nTail\n\n[x]: https://example.test/x',
        ],
        assert: (c) => {
          expect(c.querySelector('input[type="checkbox"]')).not.toBeNull();
          const link = c.querySelector<HTMLAnchorElement>('a[href="https://example.test/x"]');
          expect(link).not.toBeNull();
          expect(link?.textContent).toBe('x');
        },
      },
      {
        label: 'reference link definition nested inside a loose list item resolves across blocks',
        chunks: [
          '- item\n\n  [nested]: https://example.test/nested\n\n',
          '- item\n\n  [nested]: https://example.test/nested\n\nSee [nested].',
        ],
        assert: (c) => {
          const link = c.querySelector<HTMLAnchorElement>('a[href="https://example.test/nested"]');
          expect(link).not.toBeNull();
          expect(link?.textContent).toBe('nested');
        },
      },
      {
        label: 'CRLF line endings preserve exact block boundaries without splitting words mid-token',
        chunks: [
          '# Heading\r\n\r\nParagraph\r\n\r\n## Next',
          '# Heading\r\n\r\nParagraph\r\n\r\n## Next\r\n\r\nFinal',
        ],
        assert: (c) => {
          expect(c.querySelector('h1')?.textContent).toBe('Heading');
          expect(c.querySelector('h2')?.textContent).toBe('Next');
          const paragraphs = [...c.querySelectorAll('p')].map((p) => p.textContent);
          expect(paragraphs).toEqual(['Paragraph', 'Final']);
        },
      },
      {
        label: 'shortcut ref followed by colon (See [x]: why.) and inline-code label ([`foo`]) resolve late defs',
        chunks: [
          'See [x]: why. Also [`foo`] works.\n\nMiddle block.\n\nTail block.',
          'See [x]: why. Also [`foo`] works.\n\nMiddle block.\n\nTail block.\n\n[x]: https://example.test/x\n[`foo`]: https://example.test/foo',
        ],
        assert: (c) => {
          expect(c.querySelector('a[href="https://example.test/x"]')?.textContent).toBe('x');
          const codeLink = c.querySelector('a[href="https://example.test/foo"]');
          expect(codeLink?.querySelector('code')?.textContent).toBe('foo');
        },
      },
      {
        label: 'multiline quoted ref def completion inside a footnote document updates the rendered link',
        chunks: [
          'Claim[^n].\n\nSee [x].\n\n[^n]: Note\n\n> [x]:',
          'Claim[^n].\n\nSee [x].\n\n[^n]: Note\n\n> [x]:\n> https://example.test/x',
        ],
        assert: (c) => {
          expect(c.querySelector('sup a')).not.toBeNull();
          expect(c.querySelector('a[href="https://example.test/x"]')?.textContent).toBe('x');
        },
      },
      {
        label: 'formatted shortcut label ([**API**]) and Unicode case-folded label ([Straße] vs [STRASSE]) resolve late defs in frozen blocks',
        chunks: [
          'See [**API**] and [Straße].\n\nMiddle block.\n\nTail block.',
          'See [**API**] and [Straße].\n\nMiddle block.\n\nTail block.\n\n[**API**]: https://example.test/api\n[STRASSE]: https://example.test/strasse',
        ],
        assert: (c) => {
          expect(c.querySelector('a[href="https://example.test/api"]')?.textContent).toBe('API');
          expect(c.querySelector('a[href="https://example.test/strasse"]')?.textContent).toBe('Straße');
        },
      },
      {
        label: 'dedent out of an unclosed indented list fence recognizes a following top-level footnote definition',
        chunks: [
          'Claim[^n].\n\n- item\n\n  ```text\n  literal\n\n',
          'Claim[^n].\n\n- item\n\n  ```text\n  literal\n\n[^n]: A proper footnote after the list.\n',
        ],
        assert: (c) => {
          const firstPara = c.querySelector('p')!;
          expect(firstPara.textContent).not.toContain('[^n]');
          expect(firstPara.querySelector('sup a')).not.toBeNull();
          expect(c.querySelector('[data-footnotes], section.footnotes')?.textContent).toContain('A proper footnote after the list.');
        },
      },
    ];

    for (const tc of cases) {
      const probe = makeRoot();
      for (const chunk of tc.chunks) {
        await renderSettled(probe.root, <MemoryRouter><Markdown text={chunk} streaming={true} /></MemoryRouter>);
      }
      await renderSettled(
        probe.root,
        <MemoryRouter><Markdown text={tc.chunks.at(-1)!} streaming={false} /></MemoryRouter>,
      );
      tc.assert(probe.container);
    }
  });

  it('marks frozen prefix blocks during streaming without settle remount and preserves active overlapping selection even when a late ref activates on settle', async () => {
    const probe = makeRoot();
    const md = [
      '# Stable Heading',
      '',
      'Frozen prefix paragraph with frozen target phrase.',
      '',
      'See [x] and the selected phrase carefully.',
      '',
      '[x]: https://example.test/x',
    ].join('\n');
    const targets = [
      { id: 'ta-frozen-prefix', quote: 'frozen target', comment: 'marks before settle so width never wraps at settle' },
      { id: 'ta-tail-overlap', quote: 'the selected', comment: 'defers on mutable tail and preserves selection on settle' },
    ];

    await renderSettled(
      probe.root,
      <MemoryRouter><Markdown text={md} streaming={true} sourceBlockId="stream-mark-1" annotationTargets={targets} /></MemoryRouter>,
    );
    const h1Before = probe.container.querySelector('h1')!;
    // Frozen prefix block already carries its mark during streaming (0px settle wrap shift).
    expect(probe.container.querySelector('mark[data-annotation-ref="ta-frozen-prefix"]')?.textContent).toBe('frozen target');
    // Mutable tail block defers its mark until settle.
    expect(probe.container.querySelector('mark[data-annotation-ref="ta-tail-overlap"]')).toBeNull();
    // EOF [x] definition has no trailing newline yet, so [x] is still literal while streaming.
    expect(probe.container.querySelector('a[href="https://example.test/x"]')).toBeNull();

    // Select "selected phrase" inside the mutable paragraph that ALSO contains `[x]` (which will activate and shrink `[x]` -> `x` on settle!).
    const mutablePara = probe.container.querySelectorAll('p')[1]!;
    const textNode = mutablePara.firstChild as Text;
    const startIdx = textNode.data.indexOf('selected phrase');
    const endIdx = startIdx + 'selected phrase'.length;
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.setStart(textNode, startIdx);
    range.setEnd(textNode, endIdx);
    selection.removeAllRanges();
    selection.addRange(range);
    expect(selection.toString()).toBe('selected phrase');

    await renderSettled(
      probe.root,
      <MemoryRouter><Markdown text={md} streaming={false} sourceBlockId="stream-mark-1" annotationTargets={targets} /></MemoryRouter>,
    );
    expect(probe.container.querySelector('h1')).toBe(h1Before);
    expect(probe.container.querySelector('a[href="https://example.test/x"]')?.textContent).toBe('x');
    expect(probe.container.querySelector('mark[data-annotation-ref="ta-tail-overlap"]')?.textContent).toBe('the selected');
    expect(selection.isCollapsed).toBe(false);
    expect(selection.toString()).toBe('selected phrase');

    // Backward (right-to-left) selection across an annotation mark also survives mark replacement.
    if (typeof selection.setBaseAndExtent === 'function') {
      const updatedPara = probe.container.querySelectorAll('p')[1]!;
      const markText = updatedPara.querySelector('mark[data-annotation-ref="ta-tail-overlap"]')!.firstChild as Text;
      const tailText = updatedPara.lastChild as Text;
      selection.setBaseAndExtent(tailText, ' phrase'.length, markText, 'the '.length);
      expect(selection.toString()).toBe('selected phrase');
      await renderSettled(
        probe.root,
        <MemoryRouter>
          <Markdown
            text={md}
            streaming={false}
            sourceBlockId="stream-mark-1"
            annotationTargets={[{ id: 'ta-settle-updated', quote: 'selected phrase', comment: 'exact match' }]}
          />
        </MemoryRouter>,
      );
      expect(probe.container.querySelector('mark[data-annotation-ref="ta-settle-updated"]')?.textContent).toBe('selected phrase');
      expect(selection.toString()).toBe('selected phrase');
      if (selection.anchorNode === selection.focusNode) {
        expect(selection.anchorOffset).toBeGreaterThan(selection.focusOffset);
      }
    }
  });

  it('keeps loose lists, growing tables, and blockquotes semantically coherent during streaming and after settle', async () => {
    const probe = makeRoot();
    const draw = (text: string, streaming: boolean) => (
      <MemoryRouter><Markdown text={text} streaming={streaming} /></MemoryRouter>
    );

    await renderSettled(probe.root, draw('- first item\n\n', true));
    await renderSettled(probe.root, draw('- first item\n\n- second item\n\n| K | V |\n| - | - |\n| a | 1 |\n', true));
    await renderSettled(
      probe.root,
      draw('- first item\n\n- second item\n\n| K | V |\n| - | - |\n| a | 1 |\n| b | 2 |\n\n> quoted line 1\n>\n> quoted line 2', false),
    );

    expect(probe.container.querySelectorAll('ul')).toHaveLength(1);
    expect(probe.container.querySelectorAll('ul li')).toHaveLength(2);
    expect(probe.container.querySelectorAll('table')).toHaveLength(1);
    expect(probe.container.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(probe.container.querySelectorAll('blockquote')).toHaveLength(1);
  });

  it('supports late annotations spanning frozen prefix and settled tail after streaming completes', async () => {
    const probe = makeRoot();
    const text = 'First **frozen** paragraph.\n\nSecond *settled* paragraph.';

    await renderSettled(probe.root, <MemoryRouter><Markdown text="First **frozen** paragraph.\n\nSecond *set" streaming={true} sourceBlockId="stream-ann" /></MemoryRouter>);
    await renderSettled(probe.root, <MemoryRouter><Markdown text={text} streaming={false} sourceBlockId="stream-ann" /></MemoryRouter>);

    const rootEl = probe.container.querySelector('[data-source-block-id="stream-ann"]')!;
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.setStart(probe.container.querySelector('[data-streamdown="strong"]')!.firstChild!, 0);
    range.setEnd(probe.container.querySelector('em')!.firstChild!, 'settled'.length);
    selection.removeAllRanges();
    selection.addRange(range);
    const source = selectionSourceAnchor(selection);
    expect(source).not.toBeNull();

    await renderSettled(
      probe.root,
      <MemoryRouter>
        <Markdown
          text={text}
          streaming={false}
          sourceBlockId="stream-ann"
          annotationTargets={[{ id: 'ta-stream-cross', quote: selection.toString(), comment: 'cross-block', source }]}
        />
      </MemoryRouter>,
    );

    expect(probe.container.querySelector('[data-source-block-id="stream-ann"]')).toBe(rootEl);
    const marks = [...probe.container.querySelectorAll('mark[data-annotation-ref="ta-stream-cross"]')];
    expect(marks.map((m) => m.textContent).join('')).toBe('frozen paragraph.Second settled');
    expect(probe.container.querySelectorAll('span[data-annotation-ref="ta-stream-cross"]')).toHaveLength(1);
  });

  it('preserves a backward selection spanning multiple blocks when settling injects a deferred annotation mark on the tail block', async () => {
    const probe = makeRoot();
    const text = '# Heading\n\nFirst paragraph.\n\nSecond annotated paragraph.';
    const targets = [{ id: 'ta-cross-tail', quote: 'Second', comment: 'marks tail on settle' }];

    await renderSettled(
      probe.root,
      <MemoryRouter><Markdown text={text} streaming={true} sourceBlockId="stream-cross-sel" annotationTargets={targets} /></MemoryRouter>,
    );
    expect(probe.container.querySelector('mark[data-annotation-ref="ta-cross-tail"]')).toBeNull();

    const h1Text = probe.container.querySelector('h1')!.firstChild as Text;
    const secondParaText = probe.container.querySelectorAll('p')[1]!.firstChild as Text;
    const selection = window.getSelection()!;
    if (typeof selection.setBaseAndExtent === 'function') {
      selection.setBaseAndExtent(secondParaText, 'Second'.length, h1Text, 'He'.length);
    } else {
      const range = document.createRange();
      range.setStart(h1Text, 'He'.length);
      range.setEnd(secondParaText, 'Second'.length);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    const beforeSelected = selection.toString();
    expect(beforeSelected).toContain('ading');
    expect(beforeSelected).toContain('Second');

    await renderSettled(
      probe.root,
      <MemoryRouter><Markdown text={text} streaming={false} sourceBlockId="stream-cross-sel" annotationTargets={targets} /></MemoryRouter>,
    );
    expect(probe.container.querySelector('mark[data-annotation-ref="ta-cross-tail"]')?.textContent).toBe('Second');
    expect(selection.isCollapsed).toBe(false);
    expect(selection.toString()).toBe(beforeSelected);
  });
});

describe('Markdown GFM strikethrough single-tilde discipline', () => {
  const CJK_APPROX_PROSE =
    '宽带巨型星座（Starlink ~1.1 万 + OneWeb/Kuiper/千帆/国网 ~1,600）+ 全球四大导航星座（GPS/北斗/GLONASS/Galileo 各 30–40 颗 ≈ 140 颗）+ GEO 电视广播/气象（~560 颗）+ 商业遥感/科研/军用（~3,000–4,000 颗）';

  it('keeps single-tilde approximation numbers intact with zero <del> tags across static, streaming, and inline modes', async () => {
    const cases: readonly { label: string; node: ReactNode }[] = [
      { label: 'static', node: <Markdown text={CJK_APPROX_PROSE} mode="static" /> },
      { label: 'streaming', node: <Markdown text={CJK_APPROX_PROSE} streaming={true} /> },
      { label: 'inline', node: <Markdown text={CJK_APPROX_PROSE} mode="static" variant="inline" /> },
    ];
    for (const tc of cases) {
      const probe = makeRoot();
      await renderSettled(probe.root, <MemoryRouter>{tc.node}</MemoryRouter>);
      expect(probe.container.querySelectorAll('del'), `mode=${tc.label}`).toHaveLength(0);
      expect(probe.container.textContent, `mode=${tc.label}`).toContain('~1.1 万');
      expect(probe.container.textContent, `mode=${tc.label}`).toContain('~1,600');
      expect(probe.container.textContent, `mode=${tc.label}`).toContain('~560 颗');
      expect(probe.container.textContent, `mode=${tc.label}`).toContain('~3,000–4,000 颗');
    }
  });

  it('still renders double-tilde strikethrough for ASCII and CJK-adjacent prose', async () => {
    const text = 'Keep ~~deleted~~ and 这是~~已删除~~文字 intact.';
    for (const streaming of [false, true]) {
      const probe = makeRoot();
      await renderSettled(
        probe.root,
        <MemoryRouter><Markdown text={text} mode={streaming ? 'streaming' : 'static'} streaming={streaming} /></MemoryRouter>,
      );
      const dels = [...probe.container.querySelectorAll('del')].map((el) => el.textContent);
      expect(dels).toEqual(['deleted', '已删除']);
    }
  });
});
