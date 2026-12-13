/**
 * On-demand transcript detail — lets timeline rows and media thumbnails read
 * the canonical body of an entity the windowed reset summarized (a task
 * output tail, an attachment without its source, a long prompt).
 *
 * The owning workspace provides the reader and the per-agent load states;
 * rows only ask for "the full thing" and render loading / error / retry.
 *
 * The same provider carries the agent's bounded-content refs: an entity the
 * server had to cut arrives with the offsets it did send, and each ref reads
 * one more segment of that one field. Both readers publish through the same
 * `detailLoads` map (`content:<ref JSON>` for segments), so a row's loading
 * and error state is the controller's own, never a second local one.
 */

import { createContext, useCallback, useContext, useEffect, useRef, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import type { SessionController } from '@kiki/session-core/session';

import {
  transcriptDetailKey,
  type TranscriptDetailKind,
  type TranscriptDetailStatus,
} from '@kiki/session-core/session';
import type { ContentRef, ContentSource, TranscriptDetailListResponse } from '@kiki/transcript';

interface TranscriptDetailApi {
  readonly controller: SessionController | undefined;
  readonly load: (agentId: string, kind: TranscriptDetailKind, id: string) => Promise<boolean>;
  /** Load states of the agent this timeline renders. */
  readonly loads: Readonly<Record<string, TranscriptDetailStatus>>;
  /** Bounded fields of the agent this timeline renders, in wire order. */
  readonly contentRefs: readonly ContentRef[];
  /**
   * The controller's content revision (`getContentRevision`). Nothing reads
   * it; it is here so the context value changes whenever an input of the
   * controller's synchronous content reads changes for any agent.
   */
  readonly contentRevision: number;
  /** The session and agent whose canonical bodies these refs address. */
  readonly session: { readonly sessionId: string; readonly agentId: string } | undefined;
  /** Reads one segment of one ref into that same agent's canonical body. */
  readonly loadContent: ((ref: ContentRef) => Promise<boolean>) | undefined;
  /** Reads one page of a windowed entity collection (tasks, prompts, …). */
  readonly loadEntities: ((kind: TranscriptEntityKind) => Promise<boolean>) | undefined;
}

export type TranscriptEntityKind = TranscriptDetailListResponse['kind'];

const TranscriptDetailContext = createContext<TranscriptDetailApi | null>(null);

const NO_REFS: readonly ContentRef[] = [];
const NO_CONTENT_SUBSCRIPTION = () => () => {};
const NO_CONTENT_REVISION = () => 0;

export function TranscriptDetailProvider({
  controller,
  load,
  loads,
  contentRefs,
  sessionId,
  agentId,
  loadContent,
  loadEntities,
  children,
}: {
  readonly controller?: SessionController;
  readonly load?: TranscriptDetailApi['load'];
  readonly loads: TranscriptDetailApi['loads'];
  /** Absent on read-only surfaces: content rows then render nothing. */
  readonly contentRefs?: readonly ContentRef[];
  /** The session and agent the rows below belong to; used by original-file reads. */
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly loadContent?: TranscriptDetailApi['loadContent'];
  readonly loadEntities?: TranscriptDetailApi['loadEntities'];
  readonly children: ReactNode;
}) {
  // The target is an object so a row can compare it by identity: a new
  // `{sessionId, agentId}` per render would make every read look like a
  // switched target.
  const session = useMemo(
    () => sessionId === undefined || agentId === undefined ? undefined : { sessionId, agentId },
    [sessionId, agentId],
  );
  const effectiveLoad = useCallback<TranscriptDetailApi['load']>(
    (targetAgentId, kind, id) =>
      load !== undefined
        ? load(targetAgentId, kind, id)
        : controller?.loadTranscriptDetail?.(targetAgentId, kind, id) ?? Promise.resolve(false),
    [load, controller],
  );
  const effectiveLoadContent = useMemo<TranscriptDetailApi['loadContent']>(
    () => loadContent ?? (controller !== undefined && agentId !== undefined
      ? (ref) => controller.loadContentSegment?.(agentId, ref) ?? Promise.resolve(false)
      : undefined),
    [loadContent, controller, agentId],
  );
  const effectiveLoadEntities = useMemo<TranscriptDetailApi['loadEntities']>(
    () => loadEntities ?? (controller !== undefined && agentId !== undefined
      ? (kind) => controller.loadTranscriptEntities?.(agentId, kind) ?? Promise.resolve(false)
      : undefined),
    [loadEntities, controller, agentId],
  );
  // Rows below read controller state synchronously during render: another
  // agent's refs and load states, tool-detail frames, body sizes
  // (`contentRefsFor`, `getAgentState`, `isContentRange`, `getToolCallDetail`).
  // None of that is in this provider's props, and `contentRefs` keeps its
  // identity across publishes that change no ref, so the controller's content
  // revision is what makes the value change when those reads would answer
  // differently — and only then, not on every streamed frame.
  const contentRevision = useSyncExternalStore(
    controller?.subscribeContent ?? NO_CONTENT_SUBSCRIPTION,
    controller?.getContentRevision ?? NO_CONTENT_REVISION,
  );
  const value = useMemo(
    () => ({
      controller,
      load: effectiveLoad,
      loads,
      contentRefs: contentRefs ?? NO_REFS,
      contentRevision,
      session,
      loadContent: effectiveLoadContent,
      loadEntities: effectiveLoadEntities,
    }),
    [controller, effectiveLoad, loads, contentRefs, contentRevision, session, effectiveLoadContent, effectiveLoadEntities],
  );
  return <TranscriptDetailContext.Provider value={value}>{children}</TranscriptDetailContext.Provider>;
}

/** The session and agent this timeline renders, when the owner provided them. */
export function useTranscriptTarget(): { readonly sessionId: string; readonly agentId: string } | undefined {
  return useContext(TranscriptDetailContext)?.session;
}

export interface TranscriptDetailHandle {
  /** Undefined outside a provider (read-only surfaces): the row keeps its summary. */
  readonly request: (() => void) | undefined;
  readonly status: TranscriptDetailStatus | undefined;
}

/** Reader for one entity; `ref` undefined means the row already has the full body. */
export function useTranscriptDetail(
  ref: { readonly agentId: string; readonly kind: TranscriptDetailKind; readonly id: string } | undefined,
): TranscriptDetailHandle {
  const api = useContext(TranscriptDetailContext);
  const agentId = ref?.agentId;
  const kind = ref?.kind;
  const id = ref?.id;
  const request = useCallback(() => {
    if (api === null || agentId === undefined || kind === undefined || id === undefined) return;
    void api.load(agentId, kind, id);
  }, [api, agentId, kind, id]);
  if (api === null || kind === undefined || id === undefined) return { request: undefined, status: undefined };
  const key = transcriptDetailKey(kind, id);
  const loads =
    api.controller !== undefined && agentId !== undefined && agentId !== api.session?.agentId
      ? api.controller.getAgentState(agentId).detailLoads
      : api.loads;
  return { request, status: loads[key] };
}

/** The canonical entity a rendered body came from, field for field. */
export interface ContentBodySource {
  readonly kind: ContentSource['kind'];
  readonly id: string;
  readonly turnId?: string;
  readonly stepId?: string;
}

/**
 * `detailLoads` key of one content segment — the controller's own key, so a
 * row reads the state of the request it actually made.
 */
export function contentSegmentKey(ref: ContentRef): string {
  return `content:${JSON.stringify(ref)}`;
}

export interface ContentContinuationHandle {
  readonly automatic?: boolean;
  readonly canRequest?: boolean;
  /** Unread refs under this body's path roots, in wire order. */
  readonly pending: readonly ContentRef[];
  readonly statusOf: (ref: ContentRef) => TranscriptDetailStatus | undefined;
  readonly request: (ref: ContentRef) => void;
}

/** Reading and load state of one pending ref list, however it was selected. */
function useContinuationFor(pending: readonly ContentRef[]): ContentContinuationHandle {
  const api = useContext(TranscriptDetailContext);
  const canRequest = Boolean(api?.controller !== undefined || api?.loadContent !== undefined);
  const statusOf = useCallback(
    (ref: ContentRef) => api?.loads[contentSegmentKey(ref)],
    [api],
  );
  const request = useCallback((ref: ContentRef) => { void api?.loadContent?.(ref); }, [api]);
  return { canRequest, pending, statusOf, request };
}

/**
 * Bounded fields of one body. Matching is by the entity the body was rendered
 * from (kind + id + the frame's turn and step) plus the field-path root the
 * reading area shows — never by tool name or by position in a list.
 */
export function useContentContinuation(
  source: ContentBodySource | undefined,
  roots: readonly string[],
  callerAgentId?: string,
  paths?: readonly (readonly (string | number)[])[],
): ContentContinuationHandle {
  const api = useContext(TranscriptDetailContext);
  const kind = source?.kind;
  const id = source?.id;
  const turnId = source?.turnId;
  const stepId = source?.stepId;
  const pending = useMemo(() => {
    if (api === null || kind === undefined || id === undefined) return NO_REFS;
    const agentId = callerAgentId ?? api.session?.agentId;
    const refs = api.controller !== undefined && agentId !== undefined ? api.controller.contentRefsFor(agentId, { kind, id, turnId, stepId }) : api.contentRefs;
    return refs.filter((ref) =>
      ref.source.kind === kind &&
      ref.source.id === id &&
      ref.source.turnId === turnId &&
      ref.source.stepId === stepId &&
      ref.path.length > 0 &&
      roots.includes(String(ref.path[0])) &&
      (paths === undefined || paths.some((path) =>
        path.length === 1 && kind === 'turn' && path[0] === 'steps'
          ? ref.path.length === 1 && ref.path[0] === 'steps'
          : path.every((part, index) => ref.path[index] === part))) &&
      (ref.path[0] !== 'steps' || ref.path.length === 1 || ref.path.length === 3 && ref.path[2] === 'frames'),
    );
  }, [api, kind, id, turnId, stepId, roots, callerAgentId, paths]);
  const continuation = useContinuationFor(pending);
  const statusOf = useCallback((ref: ContentRef) => {
    const agentId = callerAgentId ?? api?.session?.agentId;
    return api?.controller !== undefined && agentId !== undefined && agentId !== api.session?.agentId ? api.controller.getAgentState(agentId).detailLoads[contentSegmentKey(ref)] : continuation.statusOf(ref);
  }, [api, callerAgentId, continuation]);
  return { ...continuation, statusOf };
}

/**
 * Snapshot fields a screen actually shows, as `path` prefixes: the title and the
 * cwd beside it (`SessionTitle`), the model and profile in the composer and
 * header (`applyTranscriptShell` puts them on the view state), and the subagent
 * roster. The session object itself is visible only when the cut field is one
 * of those.
 *
 * The `session` root alone is not enough: its `metadata` is a catchall, so a
 * legal custom key (`session.metadata.review_unused_metadata`) can be cut and
 * still have no consumer anywhere in the client — a control for it would report
 * "session content not loaded yet" for a value no screen can show, and would
 * turn an empty session into "pending". Anything not named here is therefore
 * not offered and does not count as pending.
 */
const VISIBLE_SNAPSHOT_PATHS: readonly (readonly string[])[] = [
  ['session', 'title'],
  ['session', 'cwd'],
  ['session', 'metadata', 'cwd'],
  ['session', 'worktree'],
  ['session', 'agent_config'],
  ['session', 'delivery'],
];

/**
 * True for a snapshot ref whose field some screen shows. Matched as a path
 * prefix for `session.*` fields, while `subagents` only matches the root roster
 * array itself (nested truncated fields like `subagents[i].result_summary` are
 * not auto-drained by the roster reader and must not leave a permanent pending
 * disclosure in the composer footer).
 */
function showsSnapshotField(ref: ContentRef): boolean {
  if (ref.path.length === 1 && ref.path[0] === 'subagents') return ref.kind === 'array';
  return VISIBLE_SNAPSHOT_PATHS.some((visible) =>
    visible.every((key, index) => String(ref.path[index]) === key));
}

/**
 * True for a ref that belongs in the session-remainder outlet: the agent roster
 * the list is built from, or a snapshot field some screen shows.
 *
 * Exported so the composer's footer outlet reads the same rule as the one in
 * the reading column. Two outlets that disagreed about what is missing would
 * each look right and contradict each other.
 */
export function isSessionRemainderRef(ref: ContentRef): boolean {
  return ref.source.kind === 'roster' || (ref.source.kind === 'snapshot' && showsSnapshotField(ref));
}

/**
 * Unread refs of whole structures: the session snapshot's visible fields, and
 * the agent roster the list is built from. Selected by what the ref would change
 * on screen — never by source kind alone, and never by position.
 */
export function useSessionRemainderRefs(): ContentContinuationHandle {
  const api = useContext(TranscriptDetailContext);
  const pending = useMemo(() => {
    if (api === null) return NO_REFS;
    return api.contentRefs.filter((ref) =>
      ref.source.kind === 'roster' || (ref.source.kind === 'snapshot' && showsSnapshotField(ref)));
  }, [api]);
  return useContinuationFor(pending);
}

export function useAutomaticSessionRead(controller: SessionController | undefined, enabled: boolean): () => void {
  const lease = useRef<ReturnType<SessionController['beginContentRead']> | undefined>(undefined);
  useEffect(() => {
    if (controller === undefined || !enabled) return;
    const read = controller.beginContentRead('main', { kind: 'snapshot', id: '' }, ['session'], true, VISIBLE_SNAPSHOT_PATHS);
    lease.current = read;
    return () => { read.release(); lease.current = undefined; };
  }, [controller, enabled]);
  return useCallback(() => { lease.current?.retry(); }, []);
}

/** `detailLoads` key of one entity-collection page — the controller's own key. */
export function entityPageKey(kind: TranscriptEntityKind): string {
  return `entities:${kind}`;
}

export interface EntityPageHandle {
  readonly status: TranscriptDetailStatus | undefined;
  /** Reads the next page of this collection; each call is one page. */
  readonly request: () => void;
}

/**
 * One page of a windowed entity collection (a rail list whose coverage says
 * more exist). The controller folds the page into the same canonical store, so
 * a row that was already shown is never overwritten by a page read.
 */
export function useEntityPage(kind: TranscriptEntityKind): EntityPageHandle {
  const api = useContext(TranscriptDetailContext);
  const request = useCallback(() => { void api?.loadEntities?.(kind); }, [api, kind]);
  return { status: api?.loads[entityPageKey(kind)], request };
}

export function useTranscriptController(): SessionController | undefined {
  return useContext(TranscriptDetailContext)?.controller;
}

export function useAutomaticContentRead(
  source: ContentBodySource | undefined,
  roots: readonly string[],
  callerAgentId?: string,
  paths?: readonly (readonly (string | number)[])[],
): () => void {
  const api = useContext(TranscriptDetailContext);
  const lease = useRef<ReturnType<SessionController['beginContentRead']> | undefined>(undefined);
  const sourceKey = JSON.stringify(source);
  const rootsKey = JSON.stringify(roots);
  const pathsKey = paths === undefined ? undefined : JSON.stringify(paths);
  const controller = api?.controller;
  const agentId = callerAgentId ?? api?.session?.agentId;
  useEffect(() => {
    if (controller === undefined || sourceKey === undefined || agentId === undefined) return;
    const parsedPaths = pathsKey === undefined ? undefined : JSON.parse(pathsKey) as (readonly (string | number)[])[];
    const read = parsedPaths === undefined
      ? controller.beginContentRead(agentId, JSON.parse(sourceKey) as ContentSource, JSON.parse(rootsKey) as string[])
      : controller.beginContentRead(agentId, JSON.parse(sourceKey) as ContentSource, JSON.parse(rootsKey) as string[], true, parsedPaths);
    lease.current = read;
    return () => { read.release(); lease.current = undefined; };
  }, [controller, sourceKey, rootsKey, pathsKey, agentId]);
  return useCallback(() => { lease.current?.retry(); }, []);
}
