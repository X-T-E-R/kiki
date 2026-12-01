/**
 * In-panel directory listing tab for folder links in timeline messages and
 * `FS_IS_DIRECTORY` auto-upgrades from `TextTabView`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { FileReference } from '@kiki/session-core/composer/media';
import { useI18n } from '#/i18n';
import { copyTextToClipboard } from '#/lib/clipboard';
import { usePhoneMode } from '#/lib/layoutHooks';
import { useOptionalConnection } from '#/state/connection';
import { classifyHostFileReadError } from '#/state/hostFileEditor';
import {
  classifyResource,
  type PreviewReadFailureReason,
  type PreviewReadState,
} from '#/state/previewResource';
import { Icon, type IconName } from '../icons';
import { useMediaPreview } from '../mediaPreviewContext';
import { PreviewHeaderActionsPortal, usePreviewHeaderSlot } from './PreviewHeaderSlot';
import {
  CAPTION_ACTION_CLASS,
  DelayedReadingNotice,
  HEADER_ACTION_CLASS,
  isLocalKikiComputer,
  PreviewReadFailureView,
  readPreviewDirectory,
  useFileOpeners,
  type DirectoryEntryItem,
  type DirectoryListingResult,
} from './shared';

const FILTER_THRESHOLD = 12;

export interface DirectoryBreadcrumb {
  readonly label: string;
  readonly path: string;
}

export function buildDirectoryBreadcrumbs(rawPath: string): readonly DirectoryBreadcrumb[] {
  const normalized = rawPath.trim().replaceAll('\\', '/');
  if (normalized === '') return [];

  const driveMatch = /^([A-Za-z]:)(?:\/(.*))?$/u.exec(normalized);
  if (driveMatch !== null) {
    const driveRoot = `${driveMatch[1]!}/`;
    const rest = (driveMatch[2] ?? '').replace(/\/+$/u, '');
    const crumbs: DirectoryBreadcrumb[] = [{ label: driveRoot, path: driveRoot }];
    if (rest === '') return crumbs;
    let acc = driveMatch[1]!;
    for (const part of rest.split('/').filter(Boolean)) {
      acc = `${acc}/${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  const uncMatch = /^(\/\/[^/]+\/[^/]+)(?:\/(.*))?$/u.exec(normalized);
  if (uncMatch !== null) {
    const uncRoot = uncMatch[1]!;
    const rest = (uncMatch[2] ?? '').replace(/\/+$/u, '');
    const crumbs: DirectoryBreadcrumb[] = [{ label: uncRoot, path: uncRoot }];
    if (rest === '') return crumbs;
    let acc = uncRoot;
    for (const part of rest.split('/').filter(Boolean)) {
      acc = `${acc}/${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  if (normalized.startsWith('/')) {
    const rest = normalized.replaceAll(/^\/+|\/+$/gu, '');
    const crumbs: DirectoryBreadcrumb[] = [{ label: '/', path: '/' }];
    if (rest === '') return crumbs;
    let acc = '';
    for (const part of rest.split('/').filter(Boolean)) {
      acc = `${acc}/${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  if (normalized === '~' || normalized.startsWith('~/')) {
    const rest = normalized.slice(1).replaceAll(/^\/+|\/+$/gu, '');
    const crumbs: DirectoryBreadcrumb[] = [{ label: '~', path: '~' }];
    if (rest === '') return crumbs;
    let acc = '~';
    for (const part of rest.split('/').filter(Boolean)) {
      acc = `${acc}/${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  const cleaned = normalized.replace(/\/+$/u, '');
  const crumbs: DirectoryBreadcrumb[] = [];
  let acc = '';
  for (const part of cleaned.split('/').filter(Boolean)) {
    acc = acc === '' ? part : `${acc}/${part}`;
    crumbs.push({ label: part, path: acc });
  }
  return crumbs;
}

function fileIconFor(name: string): IconName {
  const kind = classifyResource({ name });
  if (kind === 'html') return 'web';
  if (kind === 'markdown' || kind === 'pdf' || kind === 'office') return 'read';
  return 'file';
}

function formatEntrySize(bytes: number | undefined): string | null {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError')
  );
}

type DirectoryFetchState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly listing: DirectoryListingResult }
  | { readonly status: 'error'; readonly reason: PreviewReadFailureReason };

export interface DirectoryTabViewProps {
  readonly path: string;
  readonly sessionId?: string;
  readonly workspaceRoot?: string;
  readonly visible: boolean;
  readonly navigation?: FileReference;
  readonly externalReloadNonce?: number;
  readonly onCloseTab?: () => void;
  readonly onOpenFile?: (path: string) => void;
  readonly onReadStateChange?: (state: PreviewReadState) => void;
}

export function DirectoryTabView({
  path,
  sessionId,
  workspaceRoot,
  visible,
  navigation,
  externalReloadNonce = 0,
  onCloseTab,
  onOpenFile,
  onReadStateChange,
}: DirectoryTabViewProps) {
  const { t } = useI18n();
  const phoneMode = usePhoneMode();
  const headerSlot = usePreviewHeaderSlot();
  const connection = useOptionalConnection();
  const client = connection?.client;
  const localKikiComputer = isLocalKikiComputer(connection);
  const remoteBrokered = connection?.connectionSource === 'remote';
  const openers = useFileOpeners();
  const preview = useMediaPreview();

  const [currentPath, setCurrentPath] = useState(path);
  const [filter, setFilter] = useState('');
  const [reloadNonce, setReloadNonce] = useState(0);
  const [state, setState] = useState<DirectoryFetchState>({ status: 'loading' });

  const onReadStateChangeRef = useRef(onReadStateChange);
  onReadStateChangeRef.current = onReadStateChange;
  const lastNavigationRef = useRef<FileReference | undefined>(navigation);

  useEffect(() => {
    setCurrentPath(path);
    setFilter('');
  }, [path]);

  useEffect(() => {
    if (navigation !== undefined && navigation !== lastNavigationRef.current) {
      lastNavigationRef.current = navigation;
      setCurrentPath(path);
      setFilter('');
    }
  }, [navigation, path]);

  const reload = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  const navigateToDirectory = useCallback((nextPath: string) => {
    setCurrentPath(nextPath);
    setFilter('');
  }, []);

  useEffect(() => {
    if (client === undefined) {
      setState({ status: 'error', reason: 'remote-unreadable' });
      onReadStateChangeRef.current?.({
        status: 'failed',
        readableFromDevice: false,
        originalReadable: false,
        failureReason: 'remote-unreadable',
        isDirectory: true,
      });
      return undefined;
    }

    const controller = new AbortController();
    setState({ status: 'loading' });
    onReadStateChangeRef.current?.({
      status: 'loading',
      readableFromDevice: true,
      originalReadable: true,
      isDirectory: true,
    });

    void readPreviewDirectory(
      client,
      currentPath,
      { sessionId, workspaceRoot, localKikiComputer, remoteBrokered },
      { signal: controller.signal },
    ).then(
      (listing) => {
        if (controller.signal.aborted) return;
        setState({ status: 'ready', listing });
        onReadStateChangeRef.current?.({
          status: 'ready',
          readableFromDevice: true,
          originalReadable: true,
          truncated: listing.truncated,
          isDirectory: true,
        });
      },
      (error: unknown) => {
        if (controller.signal.aborted || isAbortError(error)) return;
        const reason = classifyHostFileReadError(error);
        setState({ status: 'error', reason });
        onReadStateChangeRef.current?.({
          status: 'failed',
          readableFromDevice: false,
          originalReadable: false,
          failureReason: reason,
          isDirectory: true,
        });
      },
    );

    return () => {
      controller.abort();
    };
  }, [client, currentPath, sessionId, workspaceRoot, localKikiComputer, remoteBrokered, reloadNonce, externalReloadNonce]);

  const resolvedDisplayPath = state.status === 'ready' ? state.listing.path : currentPath;
  const breadcrumbs = useMemo(() => buildDirectoryBreadcrumbs(resolvedDisplayPath), [resolvedDisplayPath]);

  const entries = state.status === 'ready' ? state.listing.entries : [];
  const trimmedFilter = filter.trim().toLowerCase();
  const visibleEntries = useMemo<readonly DirectoryEntryItem[]>(() => {
    if (trimmedFilter === '') return entries;
    return entries.filter((entry) => entry.name.toLowerCase().includes(trimmedFilter));
  }, [entries, trimmedFilter]);

  const showFilter = state.status === 'ready' && (entries.length > FILTER_THRESHOLD || filter !== '');
  const useUnifiedHead = visible && headerSlot.unifiedHead && headerSlot.actionsSlot !== null;
  const compact = phoneMode || headerSlot.widthTier === 'compact';

  const handleOpenEntry = useCallback(
    (entry: DirectoryEntryItem) => {
      if (entry.isDir) {
        navigateToDirectory(entry.path);
        return;
      }
      if (onOpenFile !== undefined) {
        onOpenFile(entry.path);
        return;
      }
      preview?.openFile(entry.path);
    },
    [navigateToDirectory, onOpenFile, preview],
  );

  const openInManager = openers?.openFolder ?? openers?.open ?? openers?.reveal;

  const headerControls = (
    <div className="flex shrink-0 items-center gap-1">
      {openInManager !== undefined ? (
        compact ? (
          <button
            type="button"
            title={t('preview.openInFileManager')}
            aria-label={t('preview.openInFileManager')}
            data-dir-open-manager
            onClick={() => { openInManager(resolvedDisplayPath); }}
            className={CAPTION_ACTION_CLASS}
          >
            <Icon name="external" size={14} />
          </button>
        ) : (
          <button
            type="button"
            data-dir-open-manager
            onClick={() => { openInManager(resolvedDisplayPath); }}
            className={HEADER_ACTION_CLASS}
          >
            {t('preview.openInFileManager')}
          </button>
        )
      ) : null}
      <button
        type="button"
        title={t('file.copyPath')}
        aria-label={t('file.copyPath')}
        data-dir-copy-path
        onClick={() => { void copyTextToClipboard(resolvedDisplayPath); }}
        className={CAPTION_ACTION_CLASS}
      >
        <Icon name="copy" size={14} />
      </button>
      <button
        type="button"
        title={t('preview.reloadFile')}
        aria-label={t('preview.reloadFile')}
        data-dir-reload
        onClick={reload}
        className={CAPTION_ACTION_CLASS}
      >
        <Icon name="refresh" size={14} />
      </button>
    </div>
  );

  const countLabel =
    state.status === 'ready'
      ? state.listing.truncated
        ? t('preview.dirItemCountTruncated', { count: state.listing.entries.length })
        : t('preview.dirItemCount', { count: state.listing.entries.length })
      : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-preview-directory={resolvedDisplayPath}>
      {useUnifiedHead ? (
        <PreviewHeaderActionsPortal active={visible}>
          {headerControls}
        </PreviewHeaderActionsPortal>
      ) : (
        <div
          data-preview-secondary-bar
          className="flex h-9 shrink-0 items-center gap-2 border-b border-hairline px-3"
        >
          <span
            className="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-faint"
            title={resolvedDisplayPath}
          >
            {resolvedDisplayPath}
          </span>
          {headerControls}
        </div>
      )}

      <div
        data-dir-breadcrumbs
        className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline/70 px-3 py-1.5"
      >
        <nav
          aria-label={resolvedDisplayPath}
          className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto font-mono text-[11.5px] leading-5"
        >
          {breadcrumbs.map((crumb, index) => {
            const isLast = index === breadcrumbs.length - 1;
            return (
              <span key={crumb.path} className="flex shrink-0 items-center gap-0.5">
                {index > 0 ? (
                  <Icon name="chevron" size={12} className="shrink-0 text-ink-faint/60" />
                ) : null}
                {isLast ? (
                  <span
                    data-dir-crumb-current
                    className="truncate px-1 text-ink"
                    title={crumb.path}
                  >
                    {crumb.label}
                  </span>
                ) : (
                  <button
                    type="button"
                    data-dir-crumb={crumb.path}
                    onClick={() => { navigateToDirectory(crumb.path); }}
                    className="rounded px-1 text-ink-faint transition-colors hover:bg-ink/[0.04] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink"
                    title={crumb.path}
                  >
                    {crumb.label}
                  </button>
                )}
              </span>
            );
          })}
        </nav>
        {countLabel !== null ? (
          <span
            data-dir-count
            className="shrink-0 text-[11px] tabular-nums text-ink-faint"
          >
            {countLabel}
          </span>
        ) : null}
      </div>

      {showFilter ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-hairline/70 px-3 py-1.5">
          <Icon name="search" size={12} className="shrink-0 text-ink-faint" />
          <input
            type="search"
            value={filter}
            onChange={(event) => { setFilter(event.target.value); }}
            placeholder={t('preview.dirFilterPlaceholder')}
            aria-label={t('preview.dirFilterPlaceholder')}
            data-dir-filter
            className="min-w-0 flex-1 bg-transparent text-[12px] text-ink placeholder:text-ink-faint focus:outline-none"
          />
          {filter !== '' ? (
            <button
              type="button"
              aria-label={t('common.close')}
              onClick={() => { setFilter(''); }}
              className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint transition-colors hover:text-ink"
            >
              <Icon name="close" size={12} />
            </button>
          ) : null}
        </div>
      ) : null}

      {state.status === 'loading' ? (
        <DelayedReadingNotice active />
      ) : state.status === 'error' ? (
        <PreviewReadFailureView
          reason={state.reason}
          path={resolvedDisplayPath}
          onReload={reload}
          onCloseTab={onCloseTab}
        />
      ) : (
        <div data-preview-scroll className="min-h-0 flex-1 overflow-auto py-1">
          {state.listing.parent !== null && trimmedFilter === '' ? (
            <button
              type="button"
              data-dir-parent={state.listing.parent}
              onClick={() => { navigateToDirectory(state.listing.parent!); }}
              className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-[13px] leading-5 text-ink-faint transition-colors hover:bg-ink/[0.04] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink"
            >
              <Icon name="arrowUp" size={14} className="shrink-0 text-ink-faint" />
              <span className="font-mono text-[12px]">..</span>
              <span className="truncate text-[12px] text-ink-faint">{t('preview.dirParent')}</span>
            </button>
          ) : null}

          {visibleEntries.length === 0 ? (
            <p
              data-dir-empty
              className="px-3 py-6 text-center text-[12px] text-ink-faint"
            >
              {entries.length === 0 ? t('preview.dirEmpty') : t('preview.dirNoMatches')}
            </p>
          ) : (
            <div role="list" className="flex flex-col">
              {visibleEntries.map((entry) => {
                const formattedSize = entry.isDir ? null : formatEntrySize(entry.size);
                return (
                  <button
                    key={entry.path}
                    type="button"
                    role="listitem"
                    data-dir-entry={entry.path}
                    data-dir-entry-kind={entry.isDir ? 'dir' : 'file'}
                    onClick={() => { handleOpenEntry(entry); }}
                    className="group flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-[13px] leading-5 transition-colors hover:bg-ink/[0.04] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink"
                  >
                    <Icon
                      name={entry.isDir ? 'folder' : fileIconFor(entry.name)}
                      size={14}
                      className={`shrink-0 ${entry.isDir ? 'text-ink-soft' : 'text-ink-faint'}`}
                    />
                    <span
                      className={`min-w-0 flex-1 truncate ${entry.isDir ? 'font-normal text-ink' : 'text-ink-soft'}`}
                      title={entry.path}
                    >
                      {entry.name}
                    </span>
                    {formattedSize !== null ? (
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-faint">
                        {formattedSize}
                      </span>
                    ) : entry.isDir ? (
                      <Icon
                        name="chevron"
                        size={12}
                        className="shrink-0 text-ink-faint/50 transition-colors group-hover:text-ink-faint"
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}

          {state.listing.truncated ? (
            <p
              data-dir-truncated
              className="border-t border-hairline/70 px-3 py-2 text-[11.5px] text-ink-faint"
            >
              {t('preview.dirTruncatedNotice', { count: state.listing.entries.length })}
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}
