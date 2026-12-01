// @vitest-environment jsdom

import { act, useMemo, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FsBrowseResponse, FsListResponse } from '@kiki/protocol';
import { browserHost, HostProvider, type HostAdapter } from '#/host';
import { I18nProvider } from '#/i18n';
import type { KikiClient } from '#/lib/client';
import { ConnectionContext, type ConnectionValue } from '#/state/connection';
import { MediaPreviewProvider, useMediaPreview } from '../mediaPreview';
import { LazyMediaLightbox, LazyPreviewWorkspace } from './PreviewLoadBoundary';
import { buildDirectoryBreadcrumbs } from './DirectoryTabView';

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

function makeRoot() {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  return { root, container };
}

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makeConnectionValue(
  client: Partial<KikiClient>,
  overrides?: Partial<ConnectionValue>,
): ConnectionValue {
  return {
    config: { url: 'http://127.0.0.1:4190', token: 'test-token' },
    client: client as KikiClient,
    status: 'connected',
    connectionSource: 'desktop',
    scopeId: 'local',
    ...overrides,
  } as ConnectionValue;
}

function OpenPathButton({ path }: { readonly path: string }) {
  const preview = useMediaPreview();
  return (
    <button
      type="button"
      data-open-test-path={path}
      onClick={() => { preview?.openFile(path); }}
    >
      open {path}
    </button>
  );
}

function Harness({
  client,
  connectionOverrides,
  host = browserHost,
  cwd = '/work',
  sessionId = 'sess-dir-1',
  children,
}: {
  readonly client: Partial<KikiClient>;
  readonly connectionOverrides?: Partial<ConnectionValue>;
  readonly host?: HostAdapter;
  readonly cwd?: string;
  readonly sessionId?: string;
  readonly children: ReactNode;
}) {
  const connectionValue = useMemo(
    () => makeConnectionValue(client, connectionOverrides),
    [client, connectionOverrides],
  );
  return (
    <MemoryRouter>
      <HostProvider host={host}>
        <I18nProvider>
          <ConnectionContext.Provider value={connectionValue}>
            <MediaPreviewProvider cwd={cwd} sessionId={sessionId}>
              {children}
            </MediaPreviewProvider>
          </ConnectionContext.Provider>
        </I18nProvider>
      </HostProvider>
    </MemoryRouter>
  );
}

beforeAll(async () => {
  await Promise.all([LazyPreviewWorkspace.preload(), LazyMediaLightbox.preload()]);
}, 30_000);

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  localStorage.setItem('kiki.locale', 'en');
});

afterEach(async () => {
  while (mounted.length > 0) {
    const entry = mounted.pop()!;
    await act(async () => {
      entry.root.unmount();
    });
    entry.container.remove();
  }
});

describe('buildDirectoryBreadcrumbs', () => {
  it('splits Windows drive, UNC, POSIX, home, and relative paths into navigable segments', () => {
    expect(buildDirectoryBreadcrumbs('C:\\Users\\me\\repo\\')).toEqual([
      { label: 'C:/', path: 'C:/' },
      { label: 'Users', path: 'C:/Users' },
      { label: 'me', path: 'C:/Users/me' },
      { label: 'repo', path: 'C:/Users/me/repo' },
    ]);
    expect(buildDirectoryBreadcrumbs('//server/share/docs/sub')).toEqual([
      { label: '//server/share', path: '//server/share' },
      { label: 'docs', path: '//server/share/docs' },
      { label: 'sub', path: '//server/share/docs/sub' },
    ]);
    expect(buildDirectoryBreadcrumbs('/Users/me/project/')).toEqual([
      { label: '/', path: '/' },
      { label: 'Users', path: '/Users' },
      { label: 'me', path: '/Users/me' },
      { label: 'project', path: '/Users/me/project' },
    ]);
    expect(buildDirectoryBreadcrumbs('~/.kiki/sessions')).toEqual([
      { label: '~', path: '~' },
      { label: '.kiki', path: '~/.kiki' },
      { label: 'sessions', path: '~/.kiki/sessions' },
    ]);
    expect(buildDirectoryBreadcrumbs('apps/kiki-gui/')).toEqual([
      { label: 'apps', path: 'apps' },
      { label: 'kiki-gui', path: 'apps/kiki-gui' },
    ]);
  });
});

describe('DirectoryTabView in PreviewWorkspace', () => {
  it('lists directories and files, navigates subfolders/parent/breadcrumbs, opens files, filters >12 entries, and opens in file manager on desktop', async () => {
    const listings: Record<string, FsBrowseResponse> = {
      '/work/apps': {
        path: '/work/apps',
        parent: '/work',
        entries: [
          { name: 'kiki-gui', path: '/work/apps/kiki-gui', is_dir: true },
          { name: 'README.md', path: '/work/apps/README.md', is_dir: false },
        ],
      },
      '/work/apps/kiki-gui': {
        path: '/work/apps/kiki-gui',
        parent: '/work/apps',
        truncated: true,
        entries: Array.from({ length: 14 }, (_, idx) => ({
          name: idx === 0 ? 'src' : `file-${String(idx).padStart(2, '0')}.ts`,
          path: idx === 0 ? '/work/apps/kiki-gui/src' : `/work/apps/kiki-gui/file-${String(idx).padStart(2, '0')}.ts`,
          is_dir: idx === 0,
        })),
      },
      '/work': {
        path: '/work',
        parent: '/',
        entries: [{ name: 'apps', path: '/work/apps', is_dir: true }],
      },
    };
    const browseHostFolder = vi.fn(async (targetPath?: string) => {
      const key = (targetPath ?? '/work').replace(/\/+$/u, '') || '/';
      const found = listings[key];
      if (found === undefined) throw Object.assign(new Error('not found'), { code: 40409 });
      return found;
    });
    const previewHostFile = vi.fn(async (targetPath: string) => ({
      text: `# ${targetPath}\n`,
      truncated: false,
      lossless: true,
    }));
    const openPath = vi.fn(async () => undefined);
    const revealPath = vi.fn(async () => undefined);
    const desktopHost: HostAdapter = {
      ...browserHost,
      openPath,
      revealPath,
    };

    const probe = makeRoot();
    await act(async () => {
      probe.root.render(
        <Harness
          client={{ browseHostFolder, previewHostFile }}
          host={desktopHost}
        >
          <OpenPathButton path="apps/" />
        </Harness>,
      );
    });

    await act(async () => {
      probe.container.querySelector<HTMLButtonElement>('[data-open-test-path="apps/"]')!.click();
    });
    await settle();

    expect(browseHostFolder).toHaveBeenCalledWith(
      '/work/apps',
      expect.objectContaining({ includeFiles: true }),
    );
    expect(probe.container.querySelector('[data-preview-directory="/work/apps"]')).not.toBeNull();
    expect(probe.container.querySelector('[data-dir-filter]')).toBeNull();
    expect(probe.container.querySelector('[data-dir-count]')?.textContent).toBe('2 items');

    // Desktop "Open in file manager" button calls host.openPath
    await act(async () => {
      probe.container.querySelector<HTMLButtonElement>('[data-dir-open-manager]')!.click();
    });
    expect(openPath).toHaveBeenCalledWith('/work/apps');

    // Click subfolder -> navigates in-place and reveals filter (>12 entries) + truncated banner
    await act(async () => {
      probe.container
        .querySelector<HTMLButtonElement>('[data-dir-entry="/work/apps/kiki-gui"]')!
        .click();
    });
    await settle();

    expect(probe.container.querySelector('[data-preview-directory="/work/apps/kiki-gui"]')).not.toBeNull();
    expect(probe.container.querySelector('[data-dir-truncated]')).not.toBeNull();
    expect(probe.container.querySelector('[data-dir-count]')?.textContent).toBe('14+ items');

    const filterInput = probe.container.querySelector<HTMLInputElement>('[data-dir-filter]')!;
    expect(filterInput).not.toBeNull();
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      nativeSetter.call(filterInput, 'file-12');
      filterInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle();
    const filteredEntries = [...probe.container.querySelectorAll<HTMLElement>('[data-dir-entry]')];
    expect(filteredEntries.map((el) => el.dataset['dirEntry'])).toEqual([
      '/work/apps/kiki-gui/file-12.ts',
    ]);

    // Clear filter and click parent `..` -> navigates back to /work/apps
    await act(async () => {
      nativeSetter.call(filterInput, '');
      filterInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle();
    await act(async () => {
      probe.container.querySelector<HTMLButtonElement>('[data-dir-parent="/work/apps"]')!.click();
    });
    await settle();
    expect(probe.container.querySelector('[data-preview-directory="/work/apps"]')).not.toBeNull();

    // Click breadcrumb ancestor `/work` -> navigates to /work
    await act(async () => {
      probe.container.querySelector<HTMLButtonElement>('[data-dir-crumb="/work"]')!.click();
    });
    await settle();
    expect(probe.container.querySelector('[data-preview-directory="/work"]')).not.toBeNull();

    // Re-clicking the original `apps/` timeline link resets the drilled directory back to /work/apps
    await act(async () => {
      probe.container.querySelector<HTMLButtonElement>('[data-open-test-path="apps/"]')!.click();
    });
    await settle();
    expect(probe.container.querySelector('[data-preview-directory="/work/apps"]')).not.toBeNull();

    // Click a file -> opens file preview tab
    await act(async () => {
      probe.container
        .querySelector<HTMLButtonElement>('[data-dir-entry="/work/apps/README.md"]')!
        .click();
    });
    await settle();
    expect(previewHostFile).toHaveBeenCalledTimes(1);
    expect(previewHostFile).toHaveBeenCalledWith('/work/apps/README.md');
    expect(probe.container.querySelector('[data-preview-tabpanel="/work/apps/README.md"]')).not.toBeNull();
  });

  it('auto-upgrades a slashless directory carrying a binary-like extension out of BinaryTabView into DirectoryTabView', async () => {
    const browseHostFolder = vi.fn(async (targetPath?: string) => {
      if (targetPath === '/work/archive.zip') {
        return {
          path: '/work/archive.zip',
          parent: '/work',
          entries: [{ name: 'part1.txt', path: '/work/archive.zip/part1.txt', is_dir: false }],
        };
      }
      throw Object.assign(new Error('not found'), { code: 40409 });
    });

    const probe = makeRoot();
    await act(async () => {
      probe.root.render(
        <Harness client={{ browseHostFolder }}>
          <OpenPathButton path="/work/archive.zip" />
        </Harness>,
      );
    });

    await act(async () => {
      probe.container.querySelector<HTMLButtonElement>('[data-open-test-path="/work/archive.zip"]')!.click();
    });
    await settle();

    expect(probe.container.querySelector('[data-preview-directory="/work/archive.zip"]')).not.toBeNull();
    expect(probe.container.querySelector('[data-dir-entry="/work/archive.zip/part1.txt"]')).not.toBeNull();
  });

  it('auto-upgrades a dot-prefixed or slashless folder path from 409 FS_IS_DIRECTORY into DirectoryTabView', async () => {
    const previewHostFile = vi.fn(async (targetPath: string) => {
      if (targetPath === '/work/.kiki') {
        throw Object.assign(new Error('FS_IS_DIRECTORY'), { code: 40906, status: 409 });
      }
      return { text: 'ok', truncated: false, lossless: true };
    });
    const browseHostFolder = vi.fn(async () => ({
      path: '/work/.kiki',
      parent: '/work',
      entries: [{ name: 'config.toml', path: '/work/.kiki/config.toml', is_dir: false }],
    }));

    const probe = makeRoot();
    await act(async () => {
      probe.root.render(
        <Harness client={{ previewHostFile, browseHostFolder }}>
          <OpenPathButton path="/work/.kiki" />
        </Harness>,
      );
    });

    await act(async () => {
      probe.container.querySelector<HTMLButtonElement>('[data-open-test-path="/work/.kiki"]')!.click();
    });
    await settle();

    // `.kiki` must not be misrouted to BinaryTabView; it hits TextTabView -> 40906 -> upgrades to DirectoryTabView
    expect(previewHostFile).toHaveBeenCalled();
    expect(browseHostFolder).toHaveBeenCalledWith('/work/.kiki', expect.objectContaining({ includeFiles: true }));
    expect(probe.container.querySelector('[data-preview-directory="/work/.kiki"]')).not.toBeNull();
    expect(probe.container.querySelector('[data-dir-entry="/work/.kiki/config.toml"]')).not.toBeNull();
    expect(probe.container.querySelector('[data-preview-read-state="unsupported"]')).toBeNull();
  });

  it('uses session fsList for remote brokered connections', async () => {
    const fsList = vi.fn(
      async (): Promise<FsListResponse> => ({
        items: [
          { path: 'src/components', name: 'components', kind: 'directory', size: 0, modified_at: '2026-01-01T00:00:00.000Z' },
          { path: 'src/main.tsx', name: 'main.tsx', kind: 'file', size: 2048, modified_at: '2026-01-01T00:00:00.000Z' },
        ],
        truncated: false,
      }),
    );

    const probe = makeRoot();
    await act(async () => {
      probe.root.render(
        <Harness
          client={{ fsList }}
          connectionOverrides={{ connectionSource: 'remote', scopeId: 'remote-1' }}
        >
          <OpenPathButton path="src/" />
        </Harness>,
      );
    });

    await act(async () => {
      probe.container.querySelector<HTMLButtonElement>('[data-open-test-path="src/"]')!.click();
    });
    await settle();

    expect(fsList).toHaveBeenCalledWith(
      'sess-dir-1',
      expect.objectContaining({ path: 'src', depth: 1, limit: 500, sort: 'type_first' }),
      expect.anything(),
    );
    expect(probe.container.querySelector('[data-dir-entry="/work/src/components"]')).not.toBeNull();
    const fileRow = probe.container.querySelector('[data-dir-entry="/work/src/main.tsx"]');
    expect(fileRow).not.toBeNull();
    expect(fileRow?.textContent).toContain('2.0 KB');
  });
});
