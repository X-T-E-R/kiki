import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';

import {
  IHistoryArchive,
  IRetainedUsageService,
  ISessionIndex,
  IThreadCommunicationService,
  type HistoryHit,
  type HistorySearchPage,
  type Scope,
  type ScopeSeed,
} from '@kiki/agent-core-v2';
import {
  isPlainAgentId,
  type AgentTranscriptSnapshot,
  type TranscriptTurn,
} from '@kiki/transcript';

import { GlobalSearchError, IGlobalSearchService } from '../search/searchService';
import { makeSnippet } from '../search/snippet';
import { resolveHistoryAgentId } from './history/historyDirectory';
import { matchHistoryText, planHistoryQuery } from './history/historyQuery';
import {
  HISTORY_NAV_SCAN_BYTES,
  HISTORY_NAV_SCAN_RECORDS,
  type HistoryLocatorStore,
} from './history/historyLocatorStore';
import { decodeHistorySortedCursor } from './history/historySortedSearch';
import type {
  BoundedTranscriptSnapshot,
  TranscriptColdReadLimits,
  TranscriptService,
} from './transcript/transcriptService';

const HISTORY_FALLBACK_MAX_BYTES = 2 << 20;
const HISTORY_FALLBACK_MAX_RECORDS = 10_000;
const HISTORY_FALLBACK_CHUNK_BYTES = 64 << 10;
const SEARCH_INDEX_UNAVAILABLE = 'search index unavailable';

interface FallbackInput {
  readonly workspaceId?: string;
  readonly query: string;
  readonly mode?: 'auto' | 'all' | 'any' | 'terms' | 'literal';
  readonly includeToolOutput?: boolean;
  readonly role?: 'user' | 'assistant' | 'tool' | 'record';
  readonly after?: number;
  readonly before?: number;
  readonly sort?: 'relevance' | 'newest' | 'oldest';
  readonly pageSize: number;
  readonly sessionId?: string;
  readonly agentId?: string;
}

function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (!Array.isArray(output)) return '';
  return output
    .filter((part): part is { type: 'text'; text: string } =>
      part !== null && typeof part === 'object' &&
      (part as { type?: unknown }).type === 'text' &&
      typeof (part as { text?: unknown }).text === 'string',
    )
    .map((part) => part.text)
    .join('');
}

function fallbackHits(
  snapshot: AgentTranscriptSnapshot | undefined,
  input: FallbackInput,
): HistoryHit[] {
  if (snapshot === undefined) return [];
  const plan = planHistoryQuery(input.query, input.mode ?? 'auto');
  const includeToolOutput = input.includeToolOutput === true || input.role === 'tool';
  const hits: HistoryHit[] = [];
  for (const item of snapshot.items) {
    if(item.kind==='marker'&&item.marker==='external.text'&&input.role==='record') {
      const record=item.payload as {text?:string;turnId?:number}|undefined;
      const time=item.at===undefined?undefined:Date.parse(item.at);
      if((input.after===undefined||time!==undefined&&time>=input.after)&&(input.before===undefined||time!==undefined&&time<input.before)&&typeof record?.text==='string') {
        const match=matchHistoryText(record.text,plan);
        if(match!==undefined) hits.push({sessionId:input.sessionId!,agentId:input.agentId!,role:'record',turn:record.turnId,time,
          matched:match.matched,snippet:makeSnippet(record.text,match.matched[0]??input.query)});
      }
    }
    if (item.kind !== 'turn') continue;
    const time = item.startedAt === undefined ? undefined : Date.parse(item.startedAt);
    if (input.after !== undefined && (time === undefined || time < input.after)) continue;
    if (input.before !== undefined && (time === undefined || time >= input.before)) continue;
    const prompt = item.prompt?.trim();
    const promptMatch = prompt !== undefined && (input.role === undefined || input.role === 'user')
      ? matchHistoryText(prompt, plan) : undefined;
    if (prompt !== undefined && promptMatch !== undefined) {
      hits.push({
        sessionId: input.sessionId!,
        agentId: input.agentId!,
        role: 'user',
        turn: item.ordinal,
        time, matched: promptMatch.matched,
        snippet: makeSnippet(prompt, promptMatch.matched[0] ?? input.query),
      });
    }
    for (const step of item.steps) {
      for (const frame of step.frames) {
        const role = frame.kind === 'text' && frame.role === 'assistant'
          ? 'assistant' : frame.kind === 'tool' ? 'tool' : undefined;
        if (role === undefined || role === 'tool' && !includeToolOutput ||
            input.role !== undefined && input.role !== role) continue;
        const text = frame.kind === 'text' ? frame.text.trim() :
          frame.kind === 'tool' ? outputText(frame.output).trim() : '';
        const match = text.length > 0 ? matchHistoryText(text, plan) : undefined;
        if (match === undefined) continue;
        hits.push({
          sessionId: input.sessionId!,
          agentId: input.agentId!,
          role,
          turn: item.ordinal,
          stepId: step.stepId,
          time: step.startedAt === undefined ? time : Date.parse(step.startedAt), matched: match.matched,
          snippet: makeSnippet(text, match.matched[0] ?? input.query),
        });
      }
    }
  }
  if (input.sort === 'newest' || input.sort === 'oldest') {
    const direction = input.sort === 'newest' ? -1 : 1;
    hits.sort((left, right) => direction * ((left.time ?? 0) - (right.time ?? 0)) ||
      (left.turn ?? 0) - (right.turn ?? 0));
  } else {
    hits.sort((left, right) => (right.matched?.length ?? 0) - (left.matched?.length ?? 0) ||
      (right.time ?? 0) - (left.time ?? 0));
  }
  return hits;
}

async function fallbackSearch(
  transcript: TranscriptService,
  input: FallbackInput,
  signal?: AbortSignal,
): Promise<HistorySearchPage> {
  const limits: TranscriptColdReadLimits = {
    maxBytes: HISTORY_FALLBACK_MAX_BYTES,
    maxRecords: HISTORY_FALLBACK_MAX_RECORDS,
    chunkBytes: HISTORY_FALLBACK_CHUNK_BYTES,
  };
  let scan: BoundedTranscriptSnapshot | undefined;
  let scanError = false;
  if (input.sessionId !== undefined && input.agentId !== undefined) {
    try {
      scan = signal === undefined
        ? await transcript.readColdSnapshotBounded(input.sessionId, input.agentId, limits)
        : await transcript.readColdSnapshotBounded(input.sessionId, input.agentId, limits, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      scanError = true;
    }
  } else {
    scanError = true;
  }
  const hits = fallbackHits(scan?.snapshot, input);
  const resultLimited = hits.length > input.pageSize;
  const truncated = scanError || scan?.complete === false || resultLimited;
  return {
    items: hits.slice(0, input.pageSize),
    hasMore: false,
    incomplete: scanError ? 'wire_scan_error' : scan?.complete === false ? 'wire_scan_limit' :
      resultLimited ? 'result_limit' : undefined,
    coverage: { complete: !truncated, domain: 'full_text',
      gaps: scanError ? ['wire_scan_error'] : scan?.complete === false ? ['wire_scan_limit'] :
        resultLimited ? ['result_limit_without_cursor'] : undefined,
      scanned: { bytes: scan?.bytesRead ?? 0, records: scan?.recordsRead ?? 0 } },
    continuation: undefined,
    indexState: {
      state: 'unavailable',
      stale: true,
      degraded: SEARCH_INDEX_UNAVAILABLE,
    },
    warning: SEARCH_INDEX_UNAVAILABLE,
    fallback: {
      reason: SEARCH_INDEX_UNAVAILABLE,
      scope: 'requested_session_wire',
      maxBytes: HISTORY_FALLBACK_MAX_BYTES,
      maxRecords: HISTORY_FALLBACK_MAX_RECORDS,
      bytesRead: scan?.bytesRead ?? 0,
      recordsRead: scan?.recordsRead ?? 0,
      truncated,
    },
    source: 'fallback',
  };
}

interface ScanCursor {
  readonly v: 1 | 3;
  readonly offset: number;
  readonly incarnation: string;
  readonly asOf: number;
  readonly requestHash?: string;
}

function parseScanCursor(value: string | undefined): ScanCursor | undefined {
  if (value === undefined) return undefined;
  let raw: unknown;
  try { raw = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); }
  catch { throw new Error('invalid_scan_cursor'); }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid_scan_cursor');
  const c = raw as Partial<ScanCursor>;
  if (c.v !== 1 && c.v !== 3 || !Number.isSafeInteger(c.offset) || c.offset! < 0 ||
      typeof c.incarnation !== 'string' || !c.incarnation ||
      !Number.isSafeInteger(c.asOf) || c.asOf! < c.offset! ||
      c.v === 3 && (typeof c.requestHash !== 'string' || !/^[a-f0-9]{64}$/u.test(c.requestHash))) throw new Error('invalid_scan_cursor');
  return c as ScanCursor;
}

function isTranscriptSearchCursor(value: string | undefined): boolean {
  if (value === undefined) return false;
  try {
    decodeHistorySortedCursor(value);
    return true;
  } catch {
    try { return parseScanCursor(value) !== undefined; }
    catch { return false; }
  }
}

function scanRequestHash(input: FallbackInput): string {
  return createHash('sha256').update(JSON.stringify([input.workspaceId, input.sessionId, input.agentId,
    input.query, input.mode, input.includeToolOutput, input.role, input.after, input.before,
    input.sort, input.pageSize])).digest('hex');
}

async function navigationSearch(transcript: TranscriptService, nav: HistoryLocatorStore,
  input: FallbackInput, pageToken?: string, signal?: AbortSignal): Promise<HistorySearchPage> {
  let version: unknown;
  if (pageToken !== undefined) {
    try { version = (JSON.parse(Buffer.from(pageToken, 'base64url').toString('utf8')) as { v?: unknown })?.v; }
    catch { throw new Error('invalid_scan_cursor'); }
  }
  if (!nav.supportsSortedSearch || version === 1 || version === 3) {
    const page = await legacyNavigationSearch(transcript, nav, input, pageToken, signal);
    return { ...page, warning: 'Legacy transcript scans use source order rather than sort; restart without cursor for sorted navigation.',
      coverage: page.coverage === undefined ? undefined : { ...page.coverage,
        gaps: [...(page.coverage.gaps ?? []), 'legacy_source_order'] } };
  }
  const cursor = pageToken === undefined ? undefined : decodeHistorySortedCursor(pageToken);
  const scan = await nav.scan(input.sessionId!, input.agentId!, signal, {
    query: input.query, mode: input.mode ?? 'auto', includeToolOutput: input.includeToolOutput,
    role: input.role, after: input.after, before: input.before,
    sort: input.sort ?? 'relevance', pageSize: input.pageSize, orderedCursor: cursor,
  });
  if (scan === undefined) return { items: [], hasMore: false, source: 'fallback',
    indexState: { state: 'unavailable' }, incomplete: 'source_missing',
    coverage: { complete: false, domain: 'full_text', gaps: ['source_missing'] } };
  const next = scan.orderedNext === undefined ? undefined : Buffer.from(JSON.stringify(scan.orderedNext)).toString('base64url');
  const gaps = [...new Set([...(scan.gaps ?? []), scan.complete ? undefined : scan.incompleteReason]
    .filter((gap): gap is string => gap !== undefined))];
  return { items: scan.hits ?? [], hasMore: next !== undefined, pageToken: next,
    source: 'fallback', continuation: next === undefined ? undefined : 'scan', incomplete: scan.incompleteReason,
    coverage: { complete: scan.complete, domain: 'full_text', gaps, scanned: { bytes: scan.bytesRead, records: scan.recordsRead } },
    warning: gaps.includes('source_pending') ? 'The captured transcript ends in an unfinished record; restart the query after its writer settles.' :
      gaps.includes('page_local_relevance') ? 'Transcript relevance ranks only this page; continuation scans newest-first and may find stronger matches.' : undefined,
    indexState: { state: 'unavailable', stale: true, degraded: SEARCH_INDEX_UNAVAILABLE },
    fallback: { reason: SEARCH_INDEX_UNAVAILABLE, scope: 'requested_session_wire',
      maxBytes: scan.scanLimits?.maxBytes ?? HISTORY_NAV_SCAN_BYTES,
      maxRecords: scan.scanLimits?.maxRecords ?? HISTORY_NAV_SCAN_RECORDS,
      bytesRead: scan.bytesRead, recordsRead: scan.recordsRead, truncated: !scan.complete } };
}

async function legacyNavigationSearch(transcript: TranscriptService, nav: HistoryLocatorStore,
  input: FallbackInput, pageToken?: string, signal?: AbortSignal): Promise<HistorySearchPage> {
  signal?.throwIfAborted();
  const location = await transcript.historyWireLocation(input.sessionId!, input.agentId!);
  const missing: HistorySearchPage = { items: [], hasMore: false, source: 'fallback',
    indexState: { state: 'unavailable', degraded: 'transcript source missing' },
    incomplete: 'source_missing', coverage: { complete: false, domain: 'full_text', gaps: ['source_missing'] } };
  if (location === undefined) return missing;
  const cursor = parseScanCursor(pageToken);
  const size = cursor?.asOf ?? await stat(location.wirePath).then((info) => info.size, (error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (size === undefined) return missing;
  const asOf = size;
  const requestHash = scanRequestHash(input);
  if (cursor?.v === 3 && cursor.requestHash !== requestHash) throw new Error('stale_scan_cursor');
  const scan = await nav.scan(input.sessionId!, input.agentId!, signal, {
    query: input.query, mode: input.mode ?? 'auto', includeToolOutput: input.includeToolOutput,
    role: input.role, after: input.after, before: input.before, pageSize: input.pageSize, asOf,
    cursor: cursor === undefined ? undefined : { offset: cursor.offset, incarnation: cursor.incarnation },
  });
  if (scan === undefined) return { items: [], hasMore: false, source: 'fallback',
    indexState: { state: 'unavailable' }, incomplete: 'source_missing',
    coverage: { complete: false, domain: 'full_text', gaps: ['source_missing'] } };
  const hits = scan.hits ?? [];
  const stuck = !scan.complete && scan.nextByteOffset <= (cursor?.offset ?? 0);
  const next = scan.complete || stuck ? undefined : Buffer.from(JSON.stringify({ v: 3,
    offset: scan.nextByteOffset, incarnation: scan.incarnation, asOf, requestHash } satisfies ScanCursor)).toString('base64url');
  return { items: hits.slice(0, input.pageSize), hasMore: next !== undefined, pageToken: next,
    source: 'fallback', continuation: next === undefined ? undefined : 'scan',
    incomplete: stuck ? scan.incompleteReason ?? 'wire_scan_error' : !scan.complete ? 'wire_scan_limit' :
      hits.length > input.pageSize ? 'result_limit' : undefined,
    coverage: { complete: scan.complete && hits.length <= input.pageSize, domain: 'full_text',
      gaps: stuck ? [scan.incompleteReason ?? 'wire_scan_error'] :
        hits.length > input.pageSize ? ['result_limit_without_cursor'] : !scan.complete ? ['wire_scan_limit'] : undefined,
      scanned: { bytes: scan.bytesRead, records: scan.recordsRead } },
    indexState: { state: 'unavailable', stale: true, degraded: SEARCH_INDEX_UNAVAILABLE },
    fallback: { reason: SEARCH_INDEX_UNAVAILABLE, scope: 'requested_session_wire',
      maxBytes: scan.scanLimits?.maxBytes ?? HISTORY_NAV_SCAN_BYTES,
      maxRecords: scan.scanLimits?.maxRecords ?? HISTORY_NAV_SCAN_RECORDS,
      bytesRead: scan.bytesRead,
      recordsRead: scan.recordsRead, truncated: !scan.complete || hits.length > input.pageSize },
  };
}

export function historyArchiveSeed(getCore: () => Scope, getTranscript: () => TranscriptService,
  getNavigation?: () => HistoryLocatorStore): ScopeSeed {
  const archive: IHistoryArchive = {
    _serviceBrand: undefined,
    async readRef(ref, signal) {
      const nav = getNavigation?.();
      if (nav === undefined) return { status: 'source_missing' };
      let result: Awaited<ReturnType<HistoryLocatorStore['read']>>;
      try { result = await nav.read(ref, signal); }
      catch (error) {
        if (error instanceof Error && error.message === 'invalid_ref') return { status: 'invalid_ref' };
        throw error;
      }
      if (result.status !== 'ok') return result;
      const { row, text } = result;
      return { status: 'ok', text, turn: row.turn, stepId: row.step, role: row.role,
        toolName: row.toolName, part: row.part, ref: nav.ref(row) };
    },
    async lookupDirectory(workspace, session, agent, turn, step, preparation, signal) {
      const nav = getNavigation?.();
      if (nav === undefined) return { status: 'navigation_unavailable', reason: 'navigation_not_configured' };
      return nav.lookupDirectory(workspace, session, agent, turn, step, preparation, signal);
    },
    async directoryRef(workspace, session, agent, turn, step) {
      return getNavigation?.().directoryRef(workspace, session, agent, turn, step);
    },
    async readDirectory(ref, maxChars, cursor, signal) {
      const nav = getNavigation?.();
      if (nav === undefined) return { status: 'source_missing' };
      try { return await nav.readBlocks(ref, maxChars, cursor, signal); }
      catch (error) {
        if (error instanceof Error && error.message === 'invalid_ref') return { status: 'invalid_ref' };
        throw error;
      }
    },
    search: async ({
      query,
      peer,
      mode,
      workspaceId,
      sessionId,
      agentId,
      includeSubagents,
      includeToolOutput,
      role,
      after,
      before,
      sort,
      source,
      pageSize,
      pageToken,
      signal,
    }) => {
      signal?.throwIfAborted();
      planHistoryQuery(query, mode ?? 'auto');
      const toolOutputScope = includeToolOutput === true || role === 'tool';
      const sessionIndex = getCore().accessor.get(ISessionIndex);
      if (peer === true && role!=='record') {
        let retainedUsage: IRetainedUsageService | undefined;
        try { retainedUsage = getCore().accessor.get(IRetainedUsageService); } catch { retainedUsage = undefined; }
        return peerSearch(getCore().accessor.get(IThreadCommunicationService), sessionIndex, retainedUsage, {
          query, mode, workspaceId, sessionId, includeToolOutput: toolOutputScope, role, after, before, pageSize, pageToken, signal,
        });
      }
      let unavailablePage: HistorySearchPage | undefined;
      const summary=sessionId===undefined?undefined:await sessionIndex.get(sessionId);
      const externalMaterials=summary?.custom?.['externalClient']!==undefined||summary?.custom?.['externalSource']!==undefined;
      const continueTranscript = getNavigation !== undefined && sessionId !== undefined && agentId !== undefined &&
        isTranscriptSearchCursor(pageToken);
      const useIndex = source !== 'transcript' && role !== 'record' && !externalMaterials && !continueTranscript &&
        summary?.private !== true;
      const indexedPhrases = useIndex && sessionId === undefined &&
        (mode === 'auto' || mode === 'all' || mode === 'any');
      if (useIndex && (indexedPhrases || mode === 'terms' || mode === 'literal')) {
        try {
          const page = await getCore().accessor.get(IGlobalSearchService).search({
            query, mode: indexedPhrases ? 'terms' : mode as 'terms' | 'literal',
            historyMode: indexedPhrases ? mode : undefined,
            workspaceId, indexOnly: sessionId === undefined,
            container: sessionId === undefined && agentId === undefined
              ? undefined : { sessionId, agentId }, role, includeToolOutput: toolOutputScope, pageSize, pageToken,
            startTime: after, endTime: before === undefined ? undefined : before - 1,
            sort: sort === 'oldest' ? 'time_asc' : sort === 'newest' ? 'time_desc' : 'score',
          });
          signal?.throwIfAborted();
          if (page.indexState.state !== 'unavailable' || page.items.length > 0) {
            const projected: HistorySearchPage = indexedPhrases || page.indexState.hasQuarantinedFiles ? {
              ...page, coverage: { complete: page.indexState.state === 'ready' &&
                page.indexState.stale !== true && !page.indexState.hasQuarantinedFiles && page.incomplete === undefined && includeSubagents !== true,
              domain: 'indexed_text' as const, gaps: [
                'tool_tail_not_indexed', 'refs_unavailable',
                includeSubagents ? 'subagents_may_be_unindexed' : undefined,
                page.incomplete, page.indexState.state === 'ready' ? undefined : 'index_not_ready',
              ].filter((gap): gap is string => gap !== undefined) },
            } : page;
            return await (sessionId === undefined ? withoutPrivateSessions(projected, sessionIndex, workspaceId) : projected);
          }
          unavailablePage = page;
        } catch (error) {
          if (error instanceof GlobalSearchError && error.reason === 'invalid_page_token' && pageToken !== undefined) throw new Error('stale_scan_cursor', { cause: error });
          if (!(error instanceof GlobalSearchError && error.reason === 'index_unavailable')) throw error;
        }
      }
      if (sessionId === undefined || agentId === undefined || includeSubagents === true) {
        return { ...unavailablePage, items: [], hasMore: false, source: 'index',
          indexState: unavailablePage?.indexState ?? { state: 'unavailable', degraded: SEARCH_INDEX_UNAVAILABLE },
          incomplete: 'index_unavailable',
          coverage: { complete: false, domain: source === 'transcript' ? 'full_text' : 'indexed_text',
            gaps: [includeSubagents ? 'multi_agent_scan_unavailable' : 'index_unavailable'] },
          warning: "The requested range needs a searchable index or a specific session and agent for a transcript scan.",
        };
      }
      const fallback = { workspaceId, query, mode, includeToolOutput: toolOutputScope, role, after, before, sort, pageSize, sessionId, agentId };
      const page = await (getNavigation === undefined ? fallbackSearch(getTranscript(), fallback, signal) :
        navigationSearch(getTranscript(), getNavigation(), fallback, pageToken, signal));
      return sessionId === undefined ? withoutPrivateSessions(page, sessionIndex, workspaceId) : page;
    },
    async readTurn(sessionId, agentId, ordinal, stepId) {
      if (!isPlainAgentId(agentId)) throw new Error('Invalid agent id.');
      const transcript = getTranscript();
      const store = transcript.forSessionLive(sessionId);
      let snapshot: AgentTranscriptSnapshot | undefined;
      if (store !== undefined) snapshot = (await transcript.ensureAgentHistory(sessionId, agentId))?.snapshot();
      let turn = snapshot?.items.find(
        (item): item is TranscriptTurn => item.kind === 'turn' && item.ordinal === ordinal,
      );
      if (turn === undefined) {
        snapshot = await transcript.readColdSnapshot(sessionId, agentId);
        turn = snapshot?.items.find(
          (item): item is TranscriptTurn => item.kind === 'turn' && item.ordinal === ordinal,
        );
      }
      if (turn === undefined) return undefined;
      const steps = stepId === undefined ? turn.steps : turn.steps.filter((step) => step.stepId === stepId);
      if (stepId !== undefined && steps.length === 0) return undefined;
      return JSON.stringify({
        turn: turn.ordinal,
        state: turn.state,
        origin: turn.origin,
        user: stepId === undefined ? turn.prompt : undefined,
        records: snapshot?.items.filter(item=>item.kind==='marker'&&item.marker==='external.text'&&
          (item.payload as {turnId?:number}|undefined)?.turnId===ordinal).map(item=>item.kind==='marker'?item.payload:undefined),
        steps: steps.map((step) => ({
          step_id: step.stepId,
          frames: step.frames.filter((frame) => frame.kind === 'text' || frame.kind === 'tool').map((frame) =>
            frame.kind === 'text' ? { role: frame.role, text: frame.text } :
              { role: 'tool', name: frame.name, input: frame.input, output: frame.output, error: frame.error }),
        })),
      });
    },
    resolveAgentId: (sessionId, selector) => resolveHistoryAgentId(getCore(), sessionId, selector),
  };
  return [[IHistoryArchive, archive]];
}

async function withoutPrivateSessions(page: HistorySearchPage, sessions: ISessionIndex, workspaceId?: string): Promise<HistorySearchPage> {
  const privateBySession = new Map<string, boolean>();
  const items: HistorySearchPage['items'][number][] = [];
  for (const item of page.items) {
    const itemWorkspace = 'workspaceId' in item && typeof item.workspaceId === 'string' ? item.workspaceId : workspaceId;
    const key = `${itemWorkspace ?? ''}\0${item.sessionId}`;
    let isPrivate = privateBySession.get(key);
    if (isPrivate === undefined) {
      const summary = await sessions.get(item.sessionId, itemWorkspace);
      isPrivate = summary === undefined || summary.private === true;
      privateBySession.set(key, isPrivate);
    }
    if (!isPrivate) items.push(item);
  }
  return items.length === page.items.length ? page : { ...page, items };
}

interface PeerBatchCursor {
  readonly v: 'peer2';
  readonly c?: string;
  readonly lastOrder: string;
  readonly lastId: string;
  readonly conditions: string;
}

const VALID_V2_ORDER = /^\d{16}\/[^/]+$/;

function peerMessageOrder(message: { readonly acceptedAt: number; readonly messageId: string }): string {
  return `${Math.max(0, Math.trunc(message.acceptedAt)).toString().padStart(16, '0')}/${message.messageId}`;
}

function peerConditions(workspaceId: string, sessionId?: string): string {
  return JSON.stringify([workspaceId, sessionId ?? null, null]);
}

function extractV2CursorGeneration(token: string | undefined): string | undefined {
  if (token === undefined) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (parsed !== null && typeof parsed === 'object' && parsed['v'] === 2 && parsed['kind'] === 'messages' &&
      typeof parsed['generation'] === 'string') {
      return parsed['generation'];
    }
  } catch {
  }
  return undefined;
}

function encodeV2PeerCursor(conditions: string, before: string, generation: string): string {
  return Buffer.from(JSON.stringify({
    v: 2,
    kind: 'messages',
    conditions,
    before,
    generation,
  })).toString('base64url');
}

function decodePeerCursor(
  token: string | undefined,
  expectedConditions: string,
): { readonly cursor?: string; readonly lastOrder?: string; readonly lastId?: string } {
  if (token === undefined) return { cursor: undefined };
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as Partial<PeerBatchCursor>;
    if (parsed !== null && typeof parsed === 'object' && parsed.v === 'peer2') {
      if (
        parsed.conditions !== expectedConditions ||
        typeof parsed.lastOrder !== 'string' ||
        typeof parsed.lastId !== 'string' ||
        (parsed.c !== undefined && typeof parsed.c !== 'string')
      ) {
        throw new GlobalSearchError('invalid_page_token', 'Communication cursor is invalid or does not match the filters.');
      }
      return { cursor: parsed.c, lastOrder: parsed.lastOrder, lastId: parsed.lastId };
    }
  } catch (error) {
    if (error instanceof GlobalSearchError) throw error;
  }
  return { cursor: token };
}

function encodePeerFallbackCursor(
  batchStartCursor: string | undefined,
  lastOrder: string,
  lastId: string,
  conditions: string,
): string {
  return Buffer.from(
    JSON.stringify({ v: 'peer2', c: batchStartCursor, lastOrder, lastId, conditions } satisfies PeerBatchCursor),
  ).toString('base64url');
}

async function peerSearch(
  service: IThreadCommunicationService,
  sessions: ISessionIndex,
  retainedUsage: IRetainedUsageService | undefined,
  input: FallbackInput & {
    readonly workspaceId: string;
    readonly pageToken?: string;
    readonly signal?: AbortSignal;
  },
): Promise<HistorySearchPage> {
  const plan = planHistoryQuery(input.query, input.mode ?? 'auto');
  const items: HistoryHit[] = [];
  const conditions = peerConditions(input.workspaceId, input.sessionId);
  const decoded = decodePeerCursor(input.pageToken, conditions);
  let cursor = decoded.cursor;
  let pendingLastOrder = decoded.lastOrder;
  let pendingLastId = decoded.lastId;
  let scanned = 0;
  let bytes = 0;
  let more = false;
  let preparing = false;
  const privateEndpoints = new Map<string, boolean>();
  let deletedPrivate: Set<string> | undefined;
  const isPrivate = async (ref: { readonly hostId: string; readonly workspaceId: string; readonly sessionId: string }): Promise<boolean> => {
    if (ref.hostId !== service.hostId) return false;
    const key = `${ref.workspaceId}\0${ref.sessionId}`;
    const known = privateEndpoints.get(key);
    if (known !== undefined) return known;
    const summary = await sessions.get(ref.sessionId, ref.workspaceId);
    let value = summary?.private === true;
    if (!value && summary === undefined && retainedUsage !== undefined) {
      deletedPrivate ??= new Set((await retainedUsage.privateSessions(input.signal)).map((item) => `${item.workspaceId}\0${item.id}`));
      value = deletedPrivate.has(key);
    }
    privateEndpoints.set(key, value);
    return value;
  };
  const PEER_BATCH_SIZE = 50;
  const PEER_MAX_SCAN = 200;
  const PEER_MAX_BYTES = 2 << 20;
  while (items.length < input.pageSize && scanned < PEER_MAX_SCAN && bytes < PEER_MAX_BYTES) {
    input.signal?.throwIfAborted();
    const batchStartCursor = cursor;
    const remaining = PEER_MAX_SCAN - scanned;
    const requestLimit = Math.min(100, Math.min(PEER_BATCH_SIZE, remaining));
    const page = await service.listMessages({
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      cursor: batchStartCursor,
      limit: requestLimit,
    });
    preparing = page.incomplete === 'history_preparing';
    let startIndex = 0;
    if (pendingLastOrder !== undefined || pendingLastId !== undefined) {
      const targetLastId = pendingLastId;
      const targetLastOrder = pendingLastOrder;
      const lastIdx = targetLastId === undefined
        ? -1
        : page.items.findIndex((msg) => msg.messageId === targetLastId);
      if (lastIdx >= 0) {
        startIndex = lastIdx + 1;
      } else if (targetLastOrder !== undefined) {
        const olderIdx = page.items.findIndex((msg) => peerMessageOrder(msg) < targetLastOrder);
        startIndex = olderIdx >= 0 ? olderIdx : page.items.length;
      } else {
        throw new GlobalSearchError('invalid_page_token', 'Communication cursor anchor is no longer valid.');
      }
      pendingLastOrder = undefined;
      pendingLastId = undefined;
    }
    const v2Generation = page.history?.generation ?? extractV2CursorGeneration(page.nextCursor);
    const supportsV2Cursor = page.history !== undefined || v2Generation !== undefined;
    let stoppedMidBatch = false;
    for (let index = startIndex; index < page.items.length; index += 1) {
      const message = page.items[index]!;
      scanned += 1;
      bytes += Buffer.byteLength(message.content);
      const refs = message.source.kind === 'thread' ? [message.source.thread.ref, message.target.ref] : [message.target.ref];
      if (!await Promise.all(refs.map(isPrivate)).then((values) => values.some(Boolean))) {
        if (
          (input.role === undefined || input.role === 'user') &&
          (input.after === undefined || message.acceptedAt >= input.after) &&
          (input.before === undefined || message.acceptedAt < input.before)
        ) {
          const match = matchHistoryText(message.content, plan);
          if (match !== undefined) {
            const { content, ...communication } = message;
            items.push({
              sessionId: message.target.ref.sessionId,
              agentId: 'main',
              role: 'user',
              time: message.acceptedAt,
              snippet: makeSnippet(content, match.matched[0] ?? input.query),
              matched: match.matched,
              communication,
            });
          }
        }
      }
      if (items.length >= input.pageSize || scanned >= PEER_MAX_SCAN || bytes >= PEER_MAX_BYTES) {
        if (index + 1 < page.items.length) {
          const order = peerMessageOrder(message);
          cursor = supportsV2Cursor && VALID_V2_ORDER.test(order)
            ? encodeV2PeerCursor(conditions, order, v2Generation ?? 'unversioned')
            : encodePeerFallbackCursor(batchStartCursor, order, message.messageId, conditions);
          more = true;
          stoppedMidBatch = true;
        }
        break;
      }
    }
    if (stoppedMidBatch) break;
    cursor = page.nextCursor;
    more = cursor !== undefined;
    if (!more || page.incomplete !== undefined || page.items.length === 0) break;
  }
  const incomplete = preparing ? 'history_preparing' : more && items.length < input.pageSize ? 'scan_budget' : undefined;
  return { items, hasMore: more, pageToken: cursor, incomplete, source: 'mailbox',
    indexState: { state: preparing ? 'building' : 'ready' }, continuation: more ? 'scan' : undefined,
    coverage: { complete: incomplete === undefined, domain: 'full_text',
      gaps: incomplete === undefined ? [] : [incomplete], scanned: { bytes, records: scanned } } };
}
