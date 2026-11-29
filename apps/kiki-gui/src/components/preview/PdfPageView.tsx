/**
 * One PDF page, rendered in the browser.
 *
 * PDF.js is loaded through a dynamic import, so a user who never opens a PDF
 * pays nothing at startup and no PDF code ships in the initial bundle. The
 * worker, the standard fonts and the CMaps come with the same lazy chunk: a
 * document in Chinese is ordinary content, not an edge case, so the asset set
 * that renders it is the one that ships.
 *
 * Bytes come from the client, never from a bare URL. The asset route is behind
 * the same bearer gate as the rest of `/api`, so the file is read over the
 * connection it lives on and handed to pdf.js as an ArrayBuffer. That is also
 * what makes a remote scope work: the request goes to the remote host through
 * the client's own transport instead of resolving against this page's origin.
 *
 * The page is scaled to the canvas's own measured width, so the aspect ratio is
 * the document's own whether the panel is wide or narrow.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist';
import { isNetworkHostTarget, joinPath, normalizeNetworkHostHref, resolveFileReference } from '@kiki/session-core/composer/media';
import { cMapUrl, standardFontDataUrl, workerSrc } from 'virtual:kiki-pdf-assets';

import { openExternalUrl, useHost } from '../../host';
import { useI18n } from '../../i18n';
import type { KikiClient } from '../../lib/client';
import { runToastAction } from '../../lib/toasts';
import { useMediaPreview } from '../mediaPreviewContext';

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');

let modulePromise: Promise<PdfJs> | undefined;

/**
 * Loads PDF.js once per app run, on the first PDF the user opens. The legacy
 * build, not the default one: the default calls `Promise.withResolvers` and
 * other recent APIs unpolyfilled, which WebKit only ships from Safari 17.4,
 * while the macOS app supports macOS 13.5 and phone WebViews can be older.
 * The worker served by `vite/pdfAssets.ts` is the matching legacy one.
 */
function loadPdfJs(): Promise<PdfJs> {
  modulePromise ??= import('pdfjs-dist/legacy/build/pdf.mjs').then((mod) => {
    mod.GlobalWorkerOptions.workerSrc = workerSrc;
    return mod;
  });
  return modulePromise;
}

type PdfPage = Awaited<ReturnType<PDFDocumentProxy['getPage']>>;

type PdfLoadingTask = PDFDocumentLoadingTask & {
  readonly promise: Promise<PDFDocumentProxy>;
};

interface PdfSession {
  readonly loadingTask: PdfLoadingTask;
  document?: PDFDocumentProxy;
}

interface ActiveRender {
  readonly cancel: () => void;
}

async function disposePdfSession(session: PdfSession): Promise<void> {
  try {
    if (session.document !== undefined) await session.document.destroy();
    else await session.loadingTask.destroy();
  } catch {
    return;
  }
}

/** A reopen of one source waits for its own destroy, never for another preview. */
const pdfDisposalTails = new Map<string, Promise<void>>();

function queuePdfSessionDisposal(sourceIdentity: string, session: PdfSession): void {
  const previous = pdfDisposalTails.get(sourceIdentity) ?? Promise.resolve();
  const next = previous.then(() => disposePdfSession(session)).catch(() => undefined);
  pdfDisposalTails.set(sourceIdentity, next);
  void next.then(() => {
    if (pdfDisposalTails.get(sourceIdentity) === next) pdfDisposalTails.delete(sourceIdentity);
  });
}

function waitForPdfDisposal(pending: Promise<void>, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(ready);
    };
    const onAbort = () => { finish(false); };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    void pending.then(() => { finish(true); }, () => { finish(true); });
  });
}

function cleanupPage(page: PdfPage): void {
  try {
    page.cleanup();
  } catch {
    return;
  }
}

function clearCanvas(canvas: HTMLCanvasElement | null): void {
  if (canvas === null) return;
  canvas.width = 0;
  canvas.height = 0;
}

function isRenderCancellation(error: unknown): boolean {
  return error instanceof Error && error.name === 'RenderingCancelledException';
}

export type PdfPageState = 'loading' | 'ready' | 'failed';

type PdfNamedAction = 'NextPage' | 'PrevPage' | 'FirstPage' | 'LastPage';

type PdfLinkTarget =
  | { readonly kind: 'external'; readonly url: string }
  | { readonly kind: 'file'; readonly rawTarget: string }
  | { readonly kind: 'dest'; readonly dest: unknown }
  | { readonly kind: 'action'; readonly action: PdfNamedAction };

interface PdfLinkOverlayItem {
  readonly id: string;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly target: PdfLinkTarget;
}

function parseExternalPdfUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
      return parsed.href;
    }
  } catch {}
  return undefined;
}

function extractPdfPageLinks(
  annotations: readonly unknown[],
  unit: { readonly width: number; readonly height: number; readonly convertToViewportRectangle?: (rect: number[]) => number[] },
): readonly PdfLinkOverlayItem[] {
  if (unit.width <= 0 || unit.height <= 0) return [];
  const items: PdfLinkOverlayItem[] = [];
  for (let index = 0; index < annotations.length; index += 1) {
    const entry = annotations[index] as {
      readonly id?: unknown;
      readonly subtype?: unknown;
      readonly rect?: unknown;
      readonly url?: unknown;
      readonly unsafeUrl?: unknown;
      readonly dest?: unknown;
      readonly action?: unknown;
    } | null | undefined;
    if (entry === null || entry === undefined || entry.subtype !== 'Link' || !Array.isArray(entry.rect) || entry.rect.length < 4) continue;
    const rawRect = entry.rect.map(Number);
    if (rawRect.slice(0, 4).some((coord) => !Number.isFinite(coord))) continue;
    const converted = typeof unit.convertToViewportRectangle === 'function'
      ? unit.convertToViewportRectangle(rawRect)
      : [rawRect[0]!, unit.height - rawRect[3]!, rawRect[2]!, unit.height - rawRect[1]!];
    const minX = Math.max(0, Math.min(converted[0]!, converted[2]!));
    const maxX = Math.min(unit.width, Math.max(converted[0]!, converted[2]!));
    const minY = Math.max(0, Math.min(converted[1]!, converted[3]!));
    const maxY = Math.min(unit.height, Math.max(converted[1]!, converted[3]!));
    if (maxX <= minX || maxY <= minY) continue;

    let target: PdfLinkTarget | undefined;
    const externalUrl = parseExternalPdfUrl(entry.url) ?? parseExternalPdfUrl(entry.unsafeUrl);
    const trimmedUnsafe = typeof entry.unsafeUrl === 'string' ? entry.unsafeUrl.trim() : '';
    if (externalUrl !== undefined) {
      target = { kind: 'external', url: externalUrl };
    } else if (trimmedUnsafe !== '' && isNetworkHostTarget(trimmedUnsafe)) {
      target = { kind: 'external', url: normalizeNetworkHostHref(trimmedUnsafe) };
    } else if (
      trimmedUnsafe !== '' &&
      !/^[a-z][a-z\d+.-]*:/iu.test(trimmedUnsafe) &&
      !trimmedUnsafe.startsWith('//')
    ) {
      target = { kind: 'file', rawTarget: trimmedUnsafe };
    } else if (entry.dest !== undefined && entry.dest !== null && entry.dest !== '') {
      target = { kind: 'dest', dest: entry.dest };
    } else if (
      entry.action === 'NextPage' ||
      entry.action === 'PrevPage' ||
      entry.action === 'FirstPage' ||
      entry.action === 'LastPage'
    ) {
      target = { kind: 'action', action: entry.action };
    }
    if (target === undefined) continue;

    items.push({
      id: typeof entry.id === 'string' && entry.id !== '' ? entry.id : `pdf-link-${index}`,
      left: (minX / unit.width) * 100,
      top: (minY / unit.height) * 100,
      width: ((maxX - minX) / unit.width) * 100,
      height: ((maxY - minY) / unit.height) * 100,
      target,
    });
  }
  return items;
}

export interface PdfPageViewProps {
  /** The connection that owns the file; its client carries the bearer token. */
  readonly client: KikiClient | undefined;
  /**
   * The asset URL the document-preview response returned. Read through the
   * client, not fetched from the page, because the route is authenticated.
   */
  readonly assetUrl: string;
  /**
   * Stable identity of the source and its connection scope. It must stay the
   * same while only the PDF page changes, and change when the source or scope
   * changes. The asset URL is used as a fallback for direct callers that do not
   * provide an identity.
   */
  readonly sourceKey?: string;
  readonly page: number;
  /** Name for the alternative text and the failure message. */
  readonly name: string;
  /** Optional directory containing the PDF when previewing a workspace file, for relative file links. */
  readonly documentDirectory?: string;
  /** Real page count, once the document has loaded. */
  readonly onPageCount?: (numPages: number) => void;
  /** Navigate to another 1-based page when an internal PDF link or named action is clicked. */
  readonly onNavigatePage?: (page: number) => void;
  readonly onRetry?: () => void;
  /** Zoom percentage relative to fit-width (`100` = fit-width, clamped to `50..300`). */
  readonly zoomPercent?: number;
}

export function PdfPageView({ client, assetUrl, sourceKey, page, name, documentDirectory, onPageCount, onNavigatePage, onRetry, zoomPercent = 100 }: PdfPageViewProps) {
  const host = useHost();
  const preview = useMediaPreview();
  const { t } = useI18n();
  const frame = useRef<HTMLDivElement | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const session = useRef<PdfSession | undefined>(undefined);
  const activeRender = useRef<ActiveRender | undefined>(undefined);
  const reportedPages = useRef(0);
  const renderedKey = useRef<string | undefined>(undefined);
  const lastError = useRef<string | undefined>(undefined);
  const assetUrlRef = useRef(assetUrl);
  const onPageCountRef = useRef(onPageCount);
  const onNavigatePageRef = useRef(onNavigatePage);
  const tRef = useRef(t);
  const [state, setState] = useState<PdfPageState>('loading');
  const [aspect, setAspect] = useState<number | null>(null);
  const [links, setLinks] = useState<readonly PdfLinkOverlayItem[]>([]);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const [documentVersion, setDocumentVersion] = useState(0);
  const [contentWidth, setContentWidth] = useState<number | undefined>(undefined);
  const sourceIdentity = sourceKey ?? assetUrl;
  const assetTrackRef = useRef<{ sourceIdentity: string; page: number; assetUrl: string; assetRevision: number }>({
    sourceIdentity,
    page,
    assetUrl,
    assetRevision: 0,
  });
  if (assetTrackRef.current.sourceIdentity !== sourceIdentity) {
    assetTrackRef.current = { sourceIdentity, page, assetUrl, assetRevision: 0 };
  } else if (assetTrackRef.current.assetUrl !== assetUrl) {
    const samePageReload = assetTrackRef.current.page === page;
    assetTrackRef.current = {
      sourceIdentity,
      page,
      assetUrl,
      assetRevision: samePageReload ? assetTrackRef.current.assetRevision + 1 : assetTrackRef.current.assetRevision,
    };
  } else if (assetTrackRef.current.page !== page) {
    assetTrackRef.current = { ...assetTrackRef.current, page };
  }
  const assetRevision = assetTrackRef.current.assetRevision;
  const zoomScale = Math.min(3, Math.max(0.5, zoomPercent / 100));
  const layoutWidth = contentWidth ?? 640;
  const targetWidth = Math.max(1, Math.round(layoutWidth * zoomScale));
  const renderKey = `${sourceIdentity}\u0000${assetRevision}\u0000${attempt}\u0000${page}\u0000${targetWidth}`;
  const isCurrentRender = state === 'ready' && renderedKey.current === renderKey;

  assetUrlRef.current = assetUrl;
  onPageCountRef.current = onPageCount;
  onNavigatePageRef.current = onNavigatePage;
  tRef.current = t;

  const cancelActiveRender = useCallback(() => {
    const render = activeRender.current;
    activeRender.current = undefined;
    if (render === undefined) return;
    try {
      render.cancel();
    } catch {
      return;
    }
  }, []);

  const reload = useCallback(() => { setAttempt((value) => value + 1); }, []);

  useEffect(() => {
    const element = frame.current;
    if (element === null) return;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const applyWidth = (reported?: number) => {
      const measured = reported && reported > 0
        ? reported
        : element.getBoundingClientRect().width || element.clientWidth || canvas.current?.clientWidth || element.parentElement?.clientWidth || 640;
      const next = Math.max(1, Math.round(measured));
      setContentWidth((current) => {
        if (current === next) return current;
        // Ignore tiny scrollbar-induced width jitters once already measured.
        if (current !== undefined && current > 0 && Math.abs(current - next) <= 12) return current;
        return next;
      });
    };
    const scheduleMeasure = (reported?: number) => {
      if (timerId !== null) clearTimeout(timerId);
      timerId = setTimeout(() => {
        timerId = null;
        applyWidth(reported);
      }, 60);
    };
    applyWidth();
    if (typeof ResizeObserver === 'undefined') {
      const onResize = () => { scheduleMeasure(); };
      globalThis.addEventListener('resize', onResize);
      return () => {
        if (timerId !== null) clearTimeout(timerId);
        globalThis.removeEventListener('resize', onResize);
      };
    }
    const observer = new ResizeObserver((entries) => { scheduleMeasure(entries[0]?.contentRect.width); });
    observer.observe(element);
    return () => {
      if (timerId !== null) clearTimeout(timerId);
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    let cancelled = false;
    const previous = session.current;
    cancelActiveRender();
    if (previous !== undefined) queuePdfSessionDisposal(sourceIdentity, previous);
    const priorDisposal = pdfDisposalTails.get(sourceIdentity) ?? Promise.resolve();
    session.current = undefined;
    clearCanvas(canvas.current);
    reportedPages.current = 0;
    renderedKey.current = undefined;
    setState('loading');
    setFailure(undefined);
    setAspect(null);
    setLinks([]);
    lastError.current = undefined;

    if (client === undefined) {
      setState('failed');
      setFailure(tRef.current('preview.failed'));
      return () => {
        cancelled = true;
        abort.abort();
      };
    }

    const run = async (): Promise<void> => {
      try {
        const pdfjs = await loadPdfJs();
        if (!await waitForPdfDisposal(priorDisposal, abort.signal)) return;
        if (cancelled) return;
        const { bytes } = await client.readDocumentPreviewAsset(assetUrlRef.current, abort.signal);
        if (cancelled) return;
        const loadingTask = pdfjs.getDocument({
          data: bytes.slice().buffer,
          cMapUrl,
          cMapPacked: true,
          standardFontDataUrl,
        }) as PdfLoadingTask;
        const nextSession: PdfSession = { loadingTask };
        session.current = nextSession;
        const document = await loadingTask.promise;
        if (cancelled || session.current !== nextSession) return;
        nextSession.document = document;
        if (reportedPages.current !== document.numPages) {
          reportedPages.current = document.numPages;
          onPageCountRef.current?.(document.numPages);
        }
        setDocumentVersion((value) => value + 1);
      } catch (error: unknown) {
        if (cancelled || abort.signal.aborted) return;
        setState('failed');
        lastError.current = error instanceof Error ? error.message : String(error);
        setFailure(tRef.current('preview.pdfFailed'));
      }
    };

    void run();
    return () => {
      cancelled = true;
      abort.abort();
      cancelActiveRender();
      const active = session.current;
      session.current = undefined;
      if (active !== undefined) queuePdfSessionDisposal(sourceIdentity, active);
    };
  }, [assetRevision, attempt, cancelActiveRender, client, sourceIdentity]);

  useEffect(() => {
    const currentSession = session.current;
    const document = currentSession?.document;
    const node = canvas.current;
    if (document === undefined || node === null) return;
    let cancelled = false;
    let pageProxy: PdfPage | undefined;
    let render: ActiveRender | undefined;
    setState('loading');
    setFailure(undefined);
    clearCanvas(node);
    setAspect(null);
    setLinks([]);

    const run = async (): Promise<void> => {
      try {
        const pageNumber = Math.min(Math.max(1, page), document.numPages);
        pageProxy = await document.getPage(pageNumber);
        if (cancelled || session.current !== currentSession) {
          cleanupPage(pageProxy);
          return;
        }
        const unit = pageProxy.getViewport({ scale: 1 });
        const dpr = Math.min(globalThis.devicePixelRatio || 1, 2);
        const viewport = pageProxy.getViewport({ scale: (targetWidth / unit.width) * dpr });
        node.width = Math.floor(viewport.width);
        node.height = Math.floor(viewport.height);
        setAspect(unit.width / unit.height);
        const context = node.getContext('2d');
        if (context === null) throw new Error('PDF canvas is unavailable.');
        if (cancelled || session.current !== currentSession) return;
        const annotationsPromise = typeof (pageProxy as { getAnnotations?: unknown }).getAnnotations === 'function'
          ? pageProxy.getAnnotations({ intent: 'display' }).catch(() => [])
          : Promise.resolve([]);
        const renderTask = pageProxy.render({ canvasContext: context, viewport });
        render = { cancel: () => { renderTask.cancel(); } };
        activeRender.current = render;
        const [, rawAnnotations] = await Promise.all([renderTask.promise, annotationsPromise]);
        if (cancelled || session.current !== currentSession) return;
        setLinks(extractPdfPageLinks(Array.isArray(rawAnnotations) ? rawAnnotations : [], unit));
        renderedKey.current = renderKey;
        setState('ready');
      } catch (error: unknown) {
        if (cancelled || isRenderCancellation(error)) return;
        setState('failed');
        lastError.current = error instanceof Error ? error.message : String(error);
        setFailure(tRef.current('preview.pdfFailed'));
      } finally {
        if (render !== undefined && activeRender.current === render) activeRender.current = undefined;
        if (pageProxy !== undefined) cleanupPage(pageProxy);
      }
    };

    void run();
    return () => {
      cancelled = true;
      if (render === undefined || activeRender.current !== render) return;
      activeRender.current = undefined;
      try {
        render.cancel();
      } catch {
        return;
      }
    };
  }, [cancelActiveRender, documentVersion, page, renderKey, sourceIdentity, targetWidth]);

  const navigateDestination = useCallback(async (dest: unknown): Promise<void> => {
    const doc = session.current?.document as (PDFDocumentProxy & {
      getDestination?: (id: string) => Promise<unknown[] | null>;
      getPageIndex?: (ref: unknown) => Promise<number>;
    }) | undefined;
    if (doc === undefined || onNavigatePageRef.current === undefined) return;
    try {
      const explicit = typeof dest === 'string'
        ? (typeof doc.getDestination === 'function' ? await doc.getDestination(dest) : null)
        : Array.isArray(dest)
          ? dest
          : null;
      const ref = explicit?.[0];
      let targetPage: number | undefined;
      if (typeof ref === 'number' && Number.isFinite(ref)) {
        targetPage = ref + 1;
      } else if (typeof ref === 'object' && ref !== null && typeof doc.getPageIndex === 'function') {
        targetPage = (await doc.getPageIndex(ref as Parameters<PDFDocumentProxy['getPageIndex']>[0])) + 1;
      }
      if (targetPage !== undefined && targetPage >= 1 && targetPage <= doc.numPages) {
        onNavigatePageRef.current(targetPage);
      }
    } catch {}
  }, []);

  const navigateAction = useCallback((action: PdfNamedAction): void => {
    const doc = session.current?.document;
    if (doc === undefined || onNavigatePageRef.current === undefined) return;
    const current = Math.min(Math.max(1, page), doc.numPages);
    const next = action === 'FirstPage'
      ? 1
      : action === 'LastPage'
        ? doc.numPages
        : action === 'PrevPage'
          ? Math.max(1, current - 1)
          : Math.min(doc.numPages, current + 1);
    onNavigatePageRef.current(next);
  }, [page]);

  return (
    <div ref={frame} className="mx-auto w-full max-w-[900px]" data-pdf-page data-page={page} data-state={state} title={lastError.current}>
      {state === 'failed' ? (
        <div className="flex flex-col items-start gap-2.5 rounded-lg border border-danger bg-[#fbeceb] px-3 py-2.5" role="alert">
          <p className="text-[12px] text-danger">{failure ?? t('preview.pdfFailed')}</p>
          <button
            type="button"
            onClick={() => { reload(); onRetry?.(); }}
            className="text-[12px] font-normal text-danger underline underline-offset-2"
            data-retry-pdf
          >
            {t('preview.tryAgain')}
          </button>
        </div>
      ) : (
        <>
          <div
            className="relative mx-auto"
            style={zoomScale === 1 ? { width: '100%' } : { width: `${targetWidth}px` }}
          >
            <canvas
              ref={canvas}
              className="block w-full rounded-[3px] bg-white shadow-[var(--kiki-sheet-shadow)]"
              style={{ visibility: isCurrentRender ? 'visible' : 'hidden', ...(aspect === null ? {} : { aspectRatio: String(aspect) }) }}
              aria-label={t('preview.pageAlt', { name, page: String(page) })}
            />
            {isCurrentRender && links.length > 0 ? (
              <div className="pointer-events-none absolute inset-0" data-pdf-links>
                {links.map((item) => {
                  const target = item.target;
                  const style = {
                    left: `${item.left}%`,
                    top: `${item.top}%`,
                    width: `${item.width}%`,
                    height: `${item.height}%`,
                  };
                  if (target.kind === 'external') {
                    const url = target.url;
                    return (
                      <a
                        key={item.id}
                        href={url}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-pdf-link="external"
                        style={style}
                        onClickCapture={(event) => {
                          if (host.openUrl === undefined) return;
                          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                          event.preventDefault();
                          void openExternalUrl(host, url, t('common.popupBlocked')).catch(() => {
                            runToastAction(t('link.open'), () => Promise.reject(new Error(t('common.popupBlocked'))));
                          });
                        }}
                        className="pointer-events-auto absolute block rounded-[2px] hover:bg-accent/10 focus-visible:outline-2 focus-visible:outline-selected-ink"
                      />
                    );
                  }
                  return (
                    <a
                      key={item.id}
                      href="#"
                      data-pdf-link={target.kind}
                      style={style}
                      onClick={(event) => {
                        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                        event.preventDefault();
                        if (target.kind === 'dest') {
                          void navigateDestination(target.dest);
                          return;
                        }
                        if (target.kind === 'action') {
                          navigateAction(target.action);
                          return;
                        }
                        if (preview === null) return;
                        const baseDir = documentDirectory ?? preview.cwd;
                        const resolved = resolveFileReference(target.rawTarget, baseDir);
                        if (resolved !== undefined) {
                          preview.openFile(resolved);
                        } else if (/^\.\.?\//.test(target.rawTarget) && baseDir !== undefined && baseDir.trim() !== '') {
                          const rawPathPart = target.rawTarget.split(/[?#]/, 1)[0]!;
                          if (rawPathPart !== '' && !rawPathPart.endsWith('/')) {
                            let decodedPath = rawPathPart;
                            try { decodedPath = decodeURIComponent(rawPathPart); } catch {}
                            preview.openFile({ path: joinPath(baseDir, decodedPath) });
                          }
                        }
                      }}
                      className="pointer-events-auto absolute block rounded-[2px] hover:bg-accent/10 focus-visible:outline-2 focus-visible:outline-selected-ink"
                    />
                  );
                })}
              </div>
            ) : null}
          </div>
          {state === 'loading' ? (
            <div className="pointer-events-none sticky bottom-2 mt-2 flex h-0 items-center justify-center overflow-visible text-[11.5px] text-ink-faint" role="status">
              <span className="inline-flex items-center gap-2 rounded-full bg-paper/90 px-2.5 py-0.5 shadow-xs">
                <span className="h-1 w-1 animate-pulse rounded-full bg-ink-faint" aria-hidden />
                {t('preview.rendering')}
              </span>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
