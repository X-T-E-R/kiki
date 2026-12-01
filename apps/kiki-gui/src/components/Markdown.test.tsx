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
import { canonicalSelectionText, sourceTextVersion } from '@kiki/session-core/composer';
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

vi.mock('./markdown/streamdown-plugins', async (importOriginal) => {
  const original = await importOriginal<typeof import('./markdown/streamdown-plugins')>();
  return { ...original, useStreamdownPlugins: () => ({}) };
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
    expect(tableProbe.container.querySelector('table')).not.toBeNull();
    expect(tableProbe.container.querySelectorAll('tbody tr')).toHaveLength(600);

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
