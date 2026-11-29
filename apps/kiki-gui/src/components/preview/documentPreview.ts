/**
 * Document preview: one page, sheet or text window of a real file, rendered by
 * the server from bytes it already holds.
 *
 * Three rules shape this view.
 *
 * Fidelity is stated, never implied. `ready` means the server rendered the
 * layout; `text` means it returned the file's own characters, which is not the
 * same as showing the document, and the view says so. A summary is never
 * substituted for a page.
 *
 * Recovery is here, once. A missing renderer names the exact thing to install
 * and reuses this home's Work setup, so the user is not sent through a second
 * flow to get a preview working.
 *
 * The bytes never leave the machine. Assets come back through the same
 * session-scoped route that rendered them; the GUI never hands a local path to
 * an external viewer or a remote renderer.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { DocumentPreviewRequest, DocumentPreviewResponse, DocumentPreviewSource } from '@kiki/protocol';
import { errorText } from '@kiki/session-core/i18n';
import { API_CODES, ApiError } from '@kiki/session-core/transport';

import { useI18n } from '../../i18n';
import type { KikiClient } from '../../lib/client';
import { pushToast } from '../../lib/toasts';

export type DocumentPreviewState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'ready'; readonly response: DocumentPreviewResponse };

/**
 * Where the bytes come from. A workspace path and a session attachment are
 * different sources with different ids: a `file_id` means nothing to the
 * workspace renderer and a path means nothing to the media store, so neither
 * is ever substituted for the other.
 */
export function documentSourceFor(
  input:
    | { readonly path: string; readonly runtimeId?: string }
    | { readonly fileId: string; readonly name?: string; readonly mediaType?: string },
): DocumentPreviewSource {
  return 'fileId' in input
    ? { kind: 'session-media', file_id: input.fileId, name: input.name, media_type: input.mediaType }
    : { kind: 'workspace', path: input.path, runtime_id: input.runtimeId };
}

/** The page/sheet navigation of a rendered answer, when it has one. */
export function navigationOf(response: DocumentPreviewResponse): Extract<DocumentPreviewResponse, { kind: 'ready' }>['navigation'] | undefined {
  return response.kind === 'ready' ? response.navigation : undefined;
}

/** Sheet names, when the server listed them; `page`-only answers have none. */
export function sheetsOf(response: DocumentPreviewResponse): readonly string[] {
  if (response.kind !== 'ready' || response.navigation.kind !== 'sheet') return [];
  const listed = (response.navigation as { readonly sheets?: readonly string[] }).sheets;
  if (listed !== undefined) return listed;
  return response.navigation.sheet === undefined ? [] : [response.navigation.sheet];
}

/** True when the answer shows real layout rather than the file's own text. */
export function isRenderedFidelity(response: DocumentPreviewResponse): boolean {
  return response.kind === 'ready' && response.fidelity === 'rendered';
}

/** The single recovery action a blocked preview offers, if there is one. */
export function recoveryOf(response: DocumentPreviewResponse): Extract<DocumentPreviewResponse, { kind: 'missing_dependency' }>['recovery'] | undefined {
  return response.kind === 'missing_dependency' ? response.recovery : undefined;
}

export interface DocumentPreviewController {
  readonly state: DocumentPreviewState;
  readonly page?: number;
  readonly sheet?: string;
  /** Go to a page, or to a named sheet. Clears the other cursor. */
  readonly goTo: (next: { page?: number; sheet?: string; range?: string; offset?: number }) => void;
  /** Move within the current axis, clamped to what is actually known. */
  readonly step: (delta: number) => void;
  /**
   * The document's real page count, when the client learned it. A PDF page
   * count only exists once the file is open, so it arrives from the renderer
   * rather than from the preview answer.
   */
  readonly numPages?: number;
  readonly setNumPages: (count: number) => void;
  readonly canStepBack: boolean;
  readonly canStepForward: boolean;
  /** Monotonic reload revision so renderers reload bytes after an explicit retry or disk change. */
  readonly revision: number;
  readonly retry: () => void;
}

/**
 * The server rejects a page it cannot produce as a request error. When it knew
 * the document's length it says so (`Page 9 is outside 1-4.`); an Office file
 * whose length it could not count only fails to render the page past the end.
 */
function isPageRejection(error: unknown): error is ApiError {
  return error instanceof ApiError && error.source === 'server' && error.code === API_CODES.REQUEST_INVALID;
}

function rejectedPageCount(error: ApiError): number | undefined {
  const match = /\boutside 1-(\d+)\./u.exec(error.message);
  if (match === null) return undefined;
  const count = Number(match[1]);
  return Number.isSafeInteger(count) && count >= 1 ? count : undefined;
}

export function useDocumentPreview(
  client: KikiClient | undefined,
  sessionId: string | undefined,
  source: DocumentPreviewSource | undefined,
  initial: { page?: number; sheet?: string } = {},
  active = true,
): DocumentPreviewController {
  const { locale } = useI18n();
  const [cursor, setCursor] = useState<{ page?: number; sheet?: string; range?: string; offset?: number }>(initial);
  const [attempt, setAttempt] = useState(0);
  const [numPages, setNumPages] = useState<number | undefined>(undefined);
  const settledKey = useRef<string | undefined>(undefined);
  const displayedCursor = useRef<{ page?: number; sheet?: string } | undefined>(undefined);

  // The source is rebuilt on every parent render; keying the effect on its
  // contents keeps one fetch per actual source instead of one per render.
  const sourceKey = source === undefined ? undefined : JSON.stringify(source);
  const stableSource = useMemo(() => sourceKey === undefined ? undefined : JSON.parse(sourceKey) as DocumentPreviewSource, [sourceKey]);
  const scope = useMemo(() => ({ client, sessionId, sourceKey, attempt }), [client, sessionId, sourceKey, attempt]);
  const [scopedState, setScopedState] = useState<{ scope: typeof scope; value: DocumentPreviewState }>({ scope, value: { kind: 'loading' } });
  const state: DocumentPreviewState = scopedState.scope === scope ? scopedState.value : { kind: 'loading' };
  const setState = useCallback((next: DocumentPreviewState | ((current: DocumentPreviewState) => DocumentPreviewState)) => {
    setScopedState((current) => {
      const value = current.scope === scope ? current.value : { kind: 'loading' } as const;
      return { scope, value: typeof next === 'function' ? next(value) : next };
    });
  }, [scope]);

  // A reload forgets the length too: the file may have gained pages since.
  useEffect(() => { setNumPages(undefined); }, [client, sessionId, sourceKey, attempt]);

  useEffect(() => {
    settledKey.current = undefined;
    displayedCursor.current = undefined;
  }, [client, sessionId, sourceKey, attempt]);

  useEffect(() => {
    if (!active) return;
    if (client === undefined || sessionId === undefined || stableSource === undefined) {
      setState({
        kind: 'failed',
        message: locale === 'zh' ? '没有连接到这台电脑上的服务。' : 'Not connected to the service on this machine.',
      });
      return;
    }
    const key = JSON.stringify([sourceKey, cursor.page ?? null, cursor.sheet ?? null, cursor.range ?? null, cursor.offset ?? null, attempt]);
    if (settledKey.current === key) return;
    const abort = new AbortController();
    setState((current) => current.kind === 'ready' ? current : { kind: 'loading' });
    const request: DocumentPreviewRequest = {
      source: stableSource,
      page: cursor.page,
      sheet: cursor.sheet,
      range: cursor.range,
      offset: cursor.offset,
    };
    const requestedPage = cursor.page;
    client.documentPreview(sessionId, request, abort.signal).then((response) => {
      if (abort.signal.aborted) return;
      settledKey.current = key;
      displayedCursor.current = response.kind === 'ready'
        ? response.navigation.kind === 'page'
          ? { page: response.navigation.page }
          : { sheet: response.navigation.sheet }
        : undefined;
      setState({ kind: 'ready', response });
    }, (error: unknown) => {
      if (abort.signal.aborted) return;
      const shown = displayedCursor.current;
      if (shown !== undefined) {
        settledKey.current = JSON.stringify([sourceKey, shown.page ?? null, shown.sheet ?? null, null, null, attempt]);
        setCursor({ page: shown.page, sheet: shown.sheet });
        // A forward turn the server rejected is the end of the document: record
        // the length so Next disables instead of failing again on every press.
        const shownPage = shown.page;
        const pastEnd = shownPage !== undefined && requestedPage !== undefined && requestedPage > shownPage && isPageRejection(error);
        if (pastEnd) {
          const count = rejectedPageCount(error) ?? shownPage;
          setNumPages((current) => current === undefined ? count : Math.min(current, count));
        } else {
          pushToast({ tone: 'error', text: errorText(locale, error) });
        }
      }
      setState((current) => current.kind === 'ready' ? current : { kind: 'failed', message: errorText(locale, error) });
    });
    return () => { abort.abort(); };
  }, [active, attempt, client, cursor.offset, cursor.page, cursor.range, cursor.sheet, locale, sessionId, sourceKey, stableSource, setState]);

  const goTo = useCallback((next: { page?: number; sheet?: string; range?: string; offset?: number }) => {
    setCursor((previous) => ({ ...previous, ...next }));
  }, []);

  const bounds = useMemo(() => {
    if (state.kind !== 'ready') return { back: false, forward: false };
    const nav = navigationOf(state.response);
    if (nav?.kind === 'page' && state.response.kind === 'ready') {
      const count = nav.page_count ?? numPages;
      const office = state.response.format === 'docx' || state.response.format === 'pptx';
      return { back: (nav.page ?? 1) > 1, forward: count === undefined ? office : (nav.page ?? 1) < count };
    }
    if (nav?.kind === 'sheet') {
      const sheets = sheetsOf(state.response);
      const index = Math.max(0, sheets.findIndex((entry) => entry === nav.sheet));
      return { back: index > 0, forward: sheets.length === 0 ? false : index < sheets.length - 1 };
    }
    return { back: false, forward: false };
  }, [numPages, state]);

  const step = useCallback((delta: number) => {
    setState((current) => {
      if (current.kind !== 'ready') return current;
      const nav = navigationOf(current.response);
      if (nav?.kind === 'page') {
        const next = (nav.page ?? 1) + delta;
        if (next < 1) return current;
        const count = nav.page_count ?? numPages;
        if (count !== undefined && next > count) return current;
        setCursor((previous) => ({ ...previous, page: next, sheet: undefined, range: undefined }));
      } else if (nav?.kind === 'sheet') {
        const sheets = sheetsOf(current.response);
        const index = Math.max(0, sheets.findIndex((entry) => entry === nav.sheet));
        const next = Math.min(sheets.length - 1, Math.max(0, index + delta));
        if (sheets[next] === undefined) return current;
        setCursor((previous) => ({ ...previous, sheet: sheets[next], page: undefined, range: undefined }));
      }
      return current;
    });
  }, [numPages, setState]);

  const retry = useCallback(() => { setAttempt((value) => value + 1); }, []);

  return { state, page: cursor.page, sheet: cursor.sheet, goTo, step, canStepBack: bounds.back, canStepForward: bounds.forward, numPages, setNumPages, revision: attempt, retry };
}
