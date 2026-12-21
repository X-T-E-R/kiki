import { createHash, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { abortable } from '@kiki/agent-core-v2/_base/utils/abort';

import { decodeHistoryDirectoryCursor, encodeHistoryDirectoryCursor,
  type HistoryDirectoryRequest, type HistoryDirectoryPage, type HistoryDirectoryTurn,
} from '@kiki/agent-core-v2/agent/tools/history/historyListTool';
import type { HistoryHit, HistoryPreparation, HistoryDirectoryLookup } from '@kiki/agent-core-v2/agent/tools/history/historyTools';
import type { IQueryStore, WriteOp } from '@kiki/agent-core-v2/persistence/interface/queryStore';
import { NavigationWireAdapter, openingText, type NavigationEffect } from '@kiki/transcript/navigationWireAdapter';
import { type AwaitedWireRecordsStreamOptions, type WireRecordSpan } from '@kiki/transcript-live/wireRecords';

import { decodeHistoryRef, encodeHistoryRef, hashHistoryRecord, historySourceIncarnation, verifyHistorySource,
  type HistorySourceAnchor, type HistoryRefKind } from './historySource';
import type { HistoryNavManifest, LazyHistoryNavigationDb } from './historyNavigationDb';
import { historyNavigationProof, matchesNavigationProof } from './historyNavigationProof';
import { discoverHistoryTurnBoundaries } from './historyTurnBoundaries';
import { historyNavigationRecord } from './historyWirePrefilter';
import { streamLogicalWireRecordsAwaited } from './logicalWireRead';
import { matchHistoryText, planHistoryQuery, type HistoryMode } from './historyQuery';
import { makeSnippet } from '../../search/snippet';
import {
  HISTORY_NAV_ADAPTIVE_MIN_REMAINING_MS,
  computeAdaptiveNextBytes,
  effectiveScanLimits,
  yieldAdaptiveSlice,
  type EffectiveHistoryScanLimits,
} from './historyAdaptiveSlice';
import { searchSortedHistory, type HistorySortedCursor } from './historySortedSearch';
import type { TranscriptService } from '../transcript/transcriptService';
import { HistoryCanonicalReader, type CanonicalToolLookup, type CanonicalEntityLookup } from './historyCanonicalReader';
import type { ContentSource, TranscriptWireRecord } from '@kiki/transcript';
import { discoverHistoryDirectoryTail, historyDirectoryWindowGuard, historyDirectoryWindowStore,
  validateHistoryDirectoryWindow, type HistoryDirectoryWindow } from './historyDirectoryWindow';

export const HISTORY_NAV_COLLECTION = 'history_navigation_v1';
export const HISTORY_NAV_SCAN_BYTES = 8 << 20;
export const HISTORY_NAV_SCAN_RECORDS = 50_000;
const HISTORY_NAV_DEFAULT_SLICE_BUDGET_MS = 250;
const HISTORY_NAV_DEFAULT_MAX_ADAPTIVE_BYTES = 64 << 20;
const HISTORY_NAV_CHUNK_BYTES = 1 << 20;
const HISTORY_NAV_MAX_LINE_BYTES = 32 << 20;
const MAX_SCANNERS = 2;
const MAX_QUEUED_SCANS = 8;
const MAX_SLICE_CONFLICT_RETRIES = 2;

export interface HistoryNavScanLimits {
  readonly maxBytes?: number;
  readonly maxRecords?: number;
  readonly allowOversize?: boolean;
  readonly timeBudgetMs?: number;
}

export type HistoryDirectoryListRequest = HistoryDirectoryRequest & { readonly timeBudgetMs?: number };

interface ResolvedNavigationLimits {
  readonly maxBytes: number;
  readonly maxRecords: number;
  readonly timeBudgetMs: number;
  readonly maxAdaptiveBytes: number;
  readonly adaptive: boolean;
  readonly allowOversize?: boolean;
}

function envNonNegativeInteger(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return fallback;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : fallback;
}

function configuredScanBytes(): number {
  const value = envNonNegativeInteger('KIKI_HISTORY_NAV_SCAN_BYTES', HISTORY_NAV_SCAN_BYTES);
  return value === 0 ? Number.POSITIVE_INFINITY : value;
}

function configuredScanRecords(): number {
  const value = envNonNegativeInteger('KIKI_HISTORY_NAV_SCAN_RECORDS', HISTORY_NAV_SCAN_RECORDS);
  return value === 0 ? Number.POSITIVE_INFINITY : value;
}

function configuredSliceBudgetMs(): number {
  return envNonNegativeInteger('KIKI_HISTORY_NAV_SLICE_BUDGET_MS', HISTORY_NAV_DEFAULT_SLICE_BUDGET_MS);
}

function configuredMaxAdaptiveBytes(): number {
  const value = envNonNegativeInteger('KIKI_HISTORY_NAV_MAX_ADAPTIVE_BYTES', HISTORY_NAV_DEFAULT_MAX_ADAPTIVE_BYTES);
  return value === 0 ? Number.POSITIVE_INFINITY : value;
}

function resolveLimit(explicit: number | undefined, configured: number): { readonly value: number; readonly explicit: boolean } {
  if (explicit === undefined) return { value: configured, explicit: false };
  if (explicit === 0 || explicit === Number.POSITIVE_INFINITY) return { value: Number.POSITIVE_INFINITY, explicit: true };
  if (Number.isFinite(explicit) && explicit > 0) return { value: Math.floor(explicit), explicit: true };
  return { value: configured, explicit: false };
}

function sliceBudgetConfigured(limits: HistoryNavScanLimits | undefined): boolean {
  return limits?.timeBudgetMs !== undefined || process.env['KIKI_HISTORY_NAV_SLICE_BUDGET_MS'] !== undefined;
}

function defaultSliceBudgetLimits(): HistoryNavScanLimits | undefined {
  return process.env['KIKI_HISTORY_NAV_SLICE_BUDGET_MS'] === undefined ? { timeBudgetMs: 0 } : undefined;
}

function resolveNavigationLimits(limits: HistoryNavScanLimits | undefined, tailWindow: boolean): ResolvedNavigationLimits {
  const configuredBytes = configuredScanBytes();
  const configuredTailBytes = tailWindow && Number.isFinite(configuredBytes) ? Math.max(1, Math.floor(configuredBytes / 2)) : configuredBytes;
  const bytes = resolveLimit(limits?.maxBytes, configuredTailBytes);
  const records = resolveLimit(limits?.maxRecords, configuredScanRecords());
  const explicitBudget = limits?.timeBudgetMs;
  const timeBudgetMs = explicitBudget === undefined ? configuredSliceBudgetMs()
    : Number.isFinite(explicitBudget) && explicitBudget > 0 ? Math.floor(explicitBudget) : 0;
  const maxAdaptiveBytes = configuredMaxAdaptiveBytes();
  const adaptive = !bytes.explicit && Number.isFinite(bytes.value) && timeBudgetMs > 0;
  return { maxBytes: bytes.value, maxRecords: records.value, timeBudgetMs, maxAdaptiveBytes, adaptive, allowOversize: limits?.allowOversize };
}

function sameNavManifest(a: HistoryNavManifest | undefined, b: HistoryNavManifest | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.generation === b.generation && a.incarnation === b.incarnation && a.offset === b.offset && a.ordinal === b.ordinal;
}

export interface HistoryNavRow {
  readonly workspace: string;
  readonly session: string;
  readonly agent: string;
  readonly kind: HistoryRefKind;
  readonly turn: number;
  readonly position?: number;
  readonly ended?: boolean;
  readonly step?: string;
  readonly frame?: string;
  readonly part?: 'prompt' | 'text' | 'input' | 'output' | 'record';
  readonly role?: 'user' | 'assistant' | 'tool' | 'record';
  readonly toolName?: string;
  readonly time?: number;
  readonly excerpt?: string;
  readonly answerExcerpt?: string;
  readonly stepCount?: number;
  readonly toolCount?: number;
  readonly contentHash?: string;
  readonly length?: number;
  readonly selector?: string;
  readonly anchor: HistorySourceAnchor;
  readonly active: boolean;
}

export interface HistoryNavScan {
  readonly complete: boolean;
  readonly nextByteOffset: number;
  readonly ordinal: number;
  readonly bytesRead: number;
  readonly recordsRead: number;
  /** Extra source IO to advance the shared projection, separate from query coverage. */
  readonly projectionBytesRead?: number;
  readonly projectionRecordsRead?: number;
  readonly incarnation: string;
  readonly incompleteReason?: string;
  readonly hits?: readonly HistoryHit[];
  readonly ordered?: boolean;
  readonly orderedNext?: HistorySortedCursor;
  readonly gaps?: readonly string[];
  readonly scanLimits?: EffectiveHistoryScanLimits;
}

export interface HistoryNavSearch {
  readonly query: string;
  readonly mode: HistoryMode;
  readonly includeToolOutput?: boolean;
  readonly role?: 'user' | 'assistant' | 'tool' | 'record';
  readonly after?: number;
  readonly before?: number;
  readonly pageSize: number;
  readonly asOf?: number;
  readonly cursor?: { readonly offset: number; readonly incarnation: string };
  readonly sort?: 'relevance' | 'newest' | 'oldest';
  readonly orderedCursor?: HistorySortedCursor;
}

export interface HistoryNavBlock {
  readonly ref: string;
  readonly turn: number;
  readonly stepId?: string;
  readonly role?: HistoryNavRow['role'];
  readonly toolName?: string;
  readonly part?: HistoryNavRow['part'];
  readonly text: string;
  readonly range: { readonly start: number; readonly end: number; readonly total: number; readonly unit: 'utf16' };
}

export interface HistoryNavBlocksPage {
  readonly status: 'ok' | 'stale_ref' | 'source_missing' | 'navigation_building';
  readonly preparation?: HistoryPreparation;
  readonly scanned?: { readonly bytes: number; readonly records: number };
  readonly blocks?: readonly HistoryNavBlock[];
  readonly next?: { readonly position: number; readonly offset: number; readonly watermark: number;
    readonly asOfBytes: number };
  readonly complete?: boolean;
}

interface IndexedNavigationDb {
  hasCanonicalSources(scope: string): boolean;
  readManifest(scope: string): HistoryNavManifest | undefined;
  canonicalSources(scope: string, turnId: string, afterOrdinal: number, limit: number): ReadonlyArray<{ readonly start: number; readonly end: number }>;
}

interface Scanner {
  readonly adapter: NavigationWireAdapter;
  readonly incarnation: string;
  readonly generation: string;
  offset: number;
  ordinal: number;
}

interface NavigationScanFlight<T = HistoryNavScan> {
  readonly controller: AbortController;
  readonly promise: Promise<T>;
  waiters: number;
  settled: boolean;
}

interface PendingRecord {
  readonly operations: readonly NavigationEffect[];
  readonly span: WireRecordSpan;
  readonly digest: string;
  readonly recordTime?: number;
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function sourceMutationOrThrow(error: unknown): false {
  if (error instanceof Error && error.message === 'history_source_changed') return false;
  throw error;
}

const NON_ASCII_LOWERCASE = /[^\u0000-\u007F]|[A-Z]/u;

function rowKey(row: Pick<HistoryNavRow, 'workspace' | 'session' | 'agent' | 'kind' | 'turn' | 'step' | 'frame' | 'part'>): string {
  return `${row.workspace}\0${row.session}\0${row.agent}\0${row.kind}\0${row.turn}\0${row.step ?? ''}\0${row.frame ?? ''}\0${row.kind === 'frame' ? row.part ?? '' : ''}`;
}

function outputText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.filter((entry): entry is { type: 'text'; text: string } =>
    entry !== null && typeof entry === 'object' && (entry as { type?: unknown }).type === 'text' &&
    typeof (entry as { text?: unknown }).text === 'string').map((entry) => entry.text).join('');
}

function detachedExcerpt(text: string): string {
  return JSON.parse(JSON.stringify(text.slice(0, 120))) as string;
}

function originalText(record: Record<string, unknown>, part: HistoryNavRow['part'], selector?: string): string | undefined {
  if(part==='record' && record['type']==='external.text') return typeof record['text']==='string'?record['text']:undefined;
  const message = record['message'];
  const legacy = message !== null && typeof message === 'object' ? message as Record<string, unknown> : undefined;
  if (selector === 'message.content' && part === 'prompt') return openingText(legacy?.['content'], legacy?.['origin']);
  if (selector === 'message.content' && part === 'output') return outputText(legacy?.['content']);
  if (selector?.startsWith('message.content.') && part === 'text') {
    const index = Number(selector.slice('message.content.'.length));
    const value = Array.isArray(legacy?.['content']) ? legacy['content'][index] as Record<string, unknown> | undefined : undefined;
    return value?.['type'] === 'text' ? value['text'] as string : undefined;
  }
  if (selector?.startsWith('message.toolCalls.') && part === 'input') {
    const index = Number(selector.slice('message.toolCalls.'.length, -'.arguments'.length));
    const call = Array.isArray(legacy?.['toolCalls']) ? legacy['toolCalls'][index] as Record<string, unknown> | undefined : undefined;
    const arg = call?.['arguments'];
    if (typeof arg !== 'string') return undefined;
    try { return JSON.stringify(JSON.parse(arg)); } catch { return JSON.stringify(arg); }
  }
  const event = record['event'];
  const data = event !== null && typeof event === 'object' ? event as Record<string, unknown> : undefined;
  if (part === 'prompt') {
    const input = record['input'];
    if (record['type'] === 'turn.prompt' && Array.isArray(input)) return openingText(input, record['origin']);
    return undefined;
  }
  if (part === 'text') {
    const content = data?.['part'];
    if (data?.['type'] === 'content.part' && content !== null && typeof content === 'object' &&
        (content as Record<string, unknown>)['type'] === 'text') {
      return (content as Record<string, unknown>)['text'] as string | undefined;
    }
    return undefined;
  }
  if (part === 'input' && data?.['type'] === 'tool.call') return JSON.stringify(data['args'] ?? null);
  if (part === 'output' && data?.['type'] === 'tool.result') {
    const result = data['result'];
    return result !== null && typeof result === 'object'
      ? outputText((result as Record<string, unknown>)['output']) : undefined;
  }
  return undefined;
}

export type HistoryNavigationSources = Pick<TranscriptService, 'historyWireLocation' | 'detailCacheBudgetBytes' |
  'scheduleHistoryRead' | 'readRetainedColdTurn' | 'readColdWindowTurn' | 'readProjectedColdTurn'>;

export type HistoryLocatorStore = Pick<HistoryLocatorEngine, keyof HistoryLocatorEngine>;

export class HistoryLocatorEngine {
  private readonly scanners = new Map<string, Scanner>();
  private readonly flights = new Map<string, NavigationScanFlight>();
  private scanQueue = { tail: Promise.resolve(), queued: 0 };
  private projectionPrefix = '';
  private readonly directoryPrefixes = new Map<string, HistoryLocatorEngine>();
  private directoryWindow?: HistoryDirectoryWindow;
  private readonly directoryWindows = new Map<string, HistoryLocatorEngine>();
  private readonly directoryFlights = new Map<string, NavigationScanFlight<HistoryDirectoryPage | undefined>>();

  constructor(private readonly store: Pick<IQueryStore, 'get' | 'put' | 'batch' | 'pageByColumn'>,
    private readonly transcript: HistoryNavigationSources, private readonly serial = false) {}

  private canonicalReader?: HistoryCanonicalReader;

  private canonical(): HistoryCanonicalReader {
    if (!('ready' in this.store)) throw new Error('history_canonical_requires_navigation_db');
    return this.canonicalReader ??= new HistoryCanonicalReader(this.store as LazyHistoryNavigationDb,
      this.transcript, (session, agent, signal) => this.scan(session, agent, signal, undefined, undefined,
        defaultSliceBudgetLimits()), this.serial);
  }

  lookupToolCall(session: string, agent: string, toolCallId: string, signal?: AbortSignal): Promise<CanonicalToolLookup> {
    return this.canonical().lookupToolCall(session, agent, toolCallId, signal);
  }

  readCanonicalEntity(session: string, agent: string, source: ContentSource, signal?: AbortSignal,
    allowDirectRead?: boolean): Promise<CanonicalEntityLookup> {
    return this.canonical().readEntity(session, agent, source, signal, allowDirectRead);
  }

  readDurableTurn(session: string, agent: string, turnId: string, signal: AbortSignal): ReturnType<HistoryCanonicalReader['readDurableTurn']> {
    return this.canonical().readDurableTurn(session, agent, turnId, signal);
  }

  readCanonicalTurnHeader(session: string, agent: string, turnId: string, signal?: AbortSignal): ReturnType<HistoryCanonicalReader['readTurnHeader']> {
    return this.canonical().readTurnHeader(session, agent, turnId, signal);
  }

  readCanonicalTurnHeaders(session: string, agent: string, turnIds: readonly string[], signal?: AbortSignal): ReturnType<HistoryCanonicalReader['readTurnHeaders']> {
    return this.canonical().readTurnHeaders(session, agent, turnIds, signal);
  }

  async indexedTurnByte(session: string, agent: string, turnId: string): Promise<number | undefined> {
    const ready = (this.store as { ready?: () => Promise<IndexedNavigationDb> }).ready;
    if (ready === undefined) return undefined;
    const location = await this.transcript.historyWireLocation(session, agent);
    if (location === undefined) return undefined;
    const db = await ready.call(this.store);
    const scope = `${location.workspaceId}\0${session}\0${agent}`;
    const manifest = db.readManifest(scope);
    if (manifest === undefined || !db.hasCanonicalSources(scope)) return undefined;
    const span = db.canonicalSources(scope, turnId, -1, 1)[0];
    if (span === undefined || !Number.isSafeInteger(span.start) || span.start < 0 ||
        !Number.isSafeInteger(span.end) || span.end <= span.start || span.end > manifest.offset) return undefined;
    let proof;
    try { proof = await historyNavigationProof(location.wirePath, manifest.offset); }
    catch (error) {
      if (error instanceof Error && error.message === 'history_source_changed' ||
          (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const current = db.readManifest(scope);
    return current?.generation === manifest.generation && current.offset === manifest.offset &&
      matchesNavigationProof(manifest.source, proof) ? span.start : undefined;
  }

  invalidateCanonical(): void { this.canonicalReader?.invalidate(); }

  async deleteSession(sessionId: string): Promise<number> {
    for (const key of Array.from(this.scanners.keys())) {
      if (key.includes(`\0${sessionId}\0`)) this.scanners.delete(key);
    }
    this.canonicalReader?.invalidate();
    if (!('ready' in this.store)) return 0;
    return (this.store as LazyHistoryNavigationDb).deleteSession(sessionId);
  }

  canonicalReadReport(): ReturnType<HistoryCanonicalReader['report']> {
    return this.canonical().report();
  }

  get supportsSortedSearch(): boolean { return 'ready' in this.store; }

  get retainedBodyChars(): number {
    let chars = 0;
    for (const scanner of this.scanners.values()) chars += scanner.adapter.retainedBodyChars;
    return chars;
  }

  async scan(session: string, agent: string, signal?: AbortSignal,
    search?: HistoryNavSearch, through?: number,
    limits?: HistoryNavScanLimits): Promise<HistoryNavScan | undefined> {
    const location = await this.transcript.historyWireLocation(session, agent);
    if (location === undefined) return undefined;
    const { wirePath, workspaceId: workspace } = location;
    const incarnation = await historySourceIncarnation(wirePath);
    if (incarnation === undefined) return undefined;
    const key = `${this.projectionPrefix}${workspace}\0${session}\0${agent}`;
    signal?.throwIfAborted();
    const flightKey = through === undefined ? key : `${key}\0through:${through}`;
    const existing = search === undefined ? this.flights.get(flightKey) : undefined;
    if (existing !== undefined && !existing.controller.signal.aborted) return this.awaitScan(existing, signal);
    const controller = search === undefined && !this.serial ? new AbortController() : undefined;
    const scanSignal = controller?.signal ?? signal;
    if (this.scanQueue.queued >= MAX_QUEUED_SCANS) throw new Error('history_navigation_busy');
    this.scanQueue.queued += 1;
    const previous = this.scanQueue.tail;
    let release!: () => void;
    this.scanQueue.tail = new Promise<void>((resolve) => { release = resolve; });
    const flight = (async (): Promise<HistoryNavScan> => {
      let entered = false;
      try {
        await (scanSignal === undefined ? previous : abortable(previous, scanSignal));
        entered = true;
        scanSignal?.throwIfAborted();
        const input = { workspace, session, agent, wirePath, incarnation, key, signal: scanSignal, limits };
        if (search?.sort !== undefined && 'ready' in this.store) {
          const resolved = resolveNavigationLimits(limits, false);
          const adaptive = resolved.adaptive && this.directoryWindow === undefined && sliceBudgetConfigured(limits);
          const scanLimits = effectiveScanLimits({
            maxBytes: resolved.maxBytes,
            maxRecords: resolved.maxRecords,
            maxAdaptiveBytes: resolved.maxAdaptiveBytes,
            adaptive,
          });
          return await searchSortedHistory({ ...input, search,
            db: await (this.store as LazyHistoryNavigationDb).ready(),
            maxBytes: resolved.maxBytes,
            maxRecords: resolved.maxRecords,
            timeBudgetMs: resolved.timeBudgetMs,
            maxAdaptiveBytes: resolved.maxAdaptiveBytes,
            adaptive,
            scanLimits,
            prepare: (asOf, stepLimits) => this.scanSlice({ ...input, stopAt: asOf,
              limits: { ...input.limits,
                maxBytes: stepLimits?.maxBytes ?? resolved.maxBytes,
                maxRecords: stepLimits?.maxRecords ?? resolved.maxRecords,
                timeBudgetMs: 0 } }),
            textOf: originalText, refOf: (row, focus) => this.ref(row, focus) });
        }
        return await (search !== undefined && 'ready' in this.store
          ? this.scanSearchSlice(input, search) : this.scanSlice({ ...input, search, stopAt: through }));
      } catch (error) {
        if (entered) {
          this.scanners.delete(key);
          if ('ready' in this.store) await (this.store as LazyHistoryNavigationDb).rollbackSlice();
        }
        throw error;
      } finally {
        this.scanQueue.queued -= 1;
        if (entered) release();
        else void previous.then(release);
      }
    })();
    if (controller === undefined) return flight;
    const shared: NavigationScanFlight = { controller, promise: flight, waiters: 0, settled: false };
    this.flights.set(flightKey, shared);
    void flight.finally(() => {
      shared.settled = true;
      if (this.flights.get(flightKey) === shared) this.flights.delete(flightKey);
    }).catch(() => undefined);
    return this.awaitScan(shared, signal);
  }

  private async awaitScan<T>(flight: NavigationScanFlight<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    flight.waiters += 1;
    let abort: (() => void) | undefined;
    try {
      return await (signal === undefined ? flight.promise : Promise.race([flight.promise,
        new Promise<never>((_, reject) => {
          abort = () => { reject(signal.reason ?? new DOMException('Navigation read aborted', 'AbortError')); };
          signal.addEventListener('abort', abort, { once: true });
          if (signal.aborted) abort();
        })]));
    } finally {
      if (abort !== undefined) signal?.removeEventListener('abort', abort);
      flight.waiters -= 1;
      if (flight.waiters === 0 && !flight.settled) {
        flight.controller.abort();
        await flight.promise.catch(() => undefined);
      }
    }
  }

  /** Search reads a fixed byte page against the one durable session projection. Query state is ephemeral. */
  private async scanSearchSlice(input: { workspace: string; session: string; agent: string; wirePath: string;
    incarnation: string; key: string; signal?: AbortSignal; limits?: HistoryNavScanLimits }, search: HistoryNavSearch): Promise<HistoryNavScan> {
    const db = await (this.store as LazyHistoryNavigationDb).ready();
    const limits = resolveNavigationLimits(input.limits, false);
    const adaptive = limits.adaptive && this.directoryWindow === undefined;
    const scanLimits = effectiveScanLimits({
      maxBytes: limits.maxBytes,
      maxRecords: limits.maxRecords,
      maxAdaptiveBytes: limits.maxAdaptiveBytes,
      adaptive,
    });
    const start = search.cursor?.offset ?? 0;
    const fileSize = (await stat(input.wirePath)).size;
    const asOf = search.asOf ?? fileSize;
    if (search.cursor !== undefined && search.cursor.incarnation !== input.incarnation ||
        !Number.isSafeInteger(asOf) || asOf < 0 || asOf > fileSize ||
        !Number.isSafeInteger(start) || start < 0 || start > asOf) throw new Error('stale_scan_cursor');
    let saved = db.readManifest(input.key);
    if (saved !== undefined) {
      const manifest = saved;
      if (manifest.incarnation !== input.incarnation ||
          !await historyNavigationProof(input.wirePath, manifest.offset, input.signal)
            .then((proof) => matchesNavigationProof(manifest.source, proof), sourceMutationOrThrow)) {
        if (search.cursor !== undefined) throw new Error('stale_scan_cursor');
        saved = undefined;
      }
    }
    if (saved !== undefined && saved.offset > asOf) throw new Error('stale_scan_cursor');
    const plan = planHistoryQuery(search.query, search.mode);
    const asciiClauses = plan.mode !== 'terms' && plan.clauses.length > 0 &&
      plan.clauses.every((clause) => !NON_ASCII_LOWERCASE.test(clause.text))
      ? plan.clauses.map((clause) => clause.text) : undefined;
    const hits: HistoryHit[] = [];
    const emitted = new Set<string>();
    let matchedRecords = 0;
    let projected: HistoryNavScan | undefined;
    let projectionBytesRead = 0;
    let projectionRecordsRead = 0;
    let projectionRecordsRemaining = limits.maxRecords;
    const projectTo = async (target: number, maxBytes: number, maxRecords: number): Promise<void> => {
      while (saved === undefined || saved.offset < target) {
        input.signal?.throwIfAborted();
        if (projectionRecordsRemaining <= 0) break;
        const before = saved?.offset ?? 0;
        const stepRecords = Number.isFinite(projectionRecordsRemaining) ? Math.min(maxRecords, projectionRecordsRemaining) : maxRecords;
        projected = await this.scanSlice({ ...input, stopAt: target, limits: {
          ...input.limits, maxBytes, maxRecords: stepRecords, timeBudgetMs: 0 } });
        projectionBytesRead += projected.bytesRead;
        projectionRecordsRead += projected.recordsRead;
        if (Number.isFinite(projectionRecordsRemaining)) projectionRecordsRemaining -= projected.recordsRead;
        saved = db.readManifest(input.key);
        if (saved === undefined || saved.offset <= before || projected.complete && saved.offset < target) break;
      }
    };
    const scanRecords = (rangeStart: number, rangeBytes: number, maxRecords: number) =>
      streamLogicalWireRecordsAwaited(input.wirePath, {
        startByteOffset: rangeStart, maxBytes: rangeBytes, maxRecords,
        maxLineBytes: HISTORY_NAV_MAX_LINE_BYTES, chunkBytes: HISTORY_NAV_CHUNK_BYTES,
        signal: input.signal, includeRawRecord: true, decodeRecord: historyNavigationRecord,
        onRecord: async (record, span, raw) => {
          const event = record['event'];
          const eventType = event !== null && typeof event === 'object'
            ? (event as Record<string, unknown>)['type'] : undefined;
          const canonicalPart = record['type'] === 'turn.prompt' ? 'prompt' : record['type']==='external.text'?'record':
            eventType === 'content.part' ? 'text' : eventType === 'tool.result' ? 'output' : undefined;
          if (canonicalPart !== undefined) {
            const candidate = originalText(record, canonicalPart);
            if (candidate === undefined) return;
            if (asciiClauses !== undefined && !NON_ASCII_LOWERCASE.test(candidate) &&
                !asciiClauses.some((clause) => candidate.includes(clause))) return;
            if (matchHistoryText(candidate, plan) === undefined) return;
          } else if (record['type'] === 'context.append_loop_event' || record['type'] === 'turn.ended') return;
          const rows = db.rowsAtSource(input.workspace, input.session, input.agent, span.startByteOffset);
          if (rows.length === 0) return;
          const recordDigest = hashHistoryRecord(raw!);
          let matched = false;
          for (const row of rows) {
            const role = row.role ?? (row.kind === 'turn' && row.part === 'prompt' ? 'user' : undefined);
            if (row.part === undefined || row.part === 'input' || role === undefined ||
                row.anchor.end !== span.endByteOffset || row.anchor.digest !== recordDigest ||
                search.role !== undefined && role !== search.role ||
                (role === 'tool' && search.includeToolOutput !== true && search.role !== 'tool' ||
                  role === 'record' && search.role !== 'record') ||
                search.after !== undefined && (row.time === undefined || row.time < search.after) ||
                search.before !== undefined && (row.time === undefined || row.time >= search.before) ||
                emitted.has(rowKey(row))) continue;
            const parent = await db.get<HistoryNavRow>(HISTORY_NAV_COLLECTION, rowKey({ ...row,
              kind: 'turn', step: undefined, frame: undefined }));
            if (parent?.active !== true) continue;
            const text = originalText(record, row.part, row.selector);
            if (text === undefined || digest(text) !== row.contentHash) continue;
            const match = matchHistoryText(text, plan);
            if (match === undefined) continue;
            matched = true;
            emitted.add(rowKey(row));
            hits.push({ sessionId: row.session, agentId: row.agent, turn: row.turn, stepId: row.step,
              role, time: row.time, matched: match.matched,
              ref: this.ref(row, match.start), snippet: makeSnippet(text, match.matched[0] ?? search.query) });
          }
          if (matched) matchedRecords += 1;
          return matchedRecords < search.pageSize;
        },
      });
    if (!adaptive) {
      const target = limits.maxBytes === Number.POSITIVE_INFINITY ? asOf : Math.min(asOf, start + limits.maxBytes);
      await projectTo(target, limits.maxBytes, limits.maxRecords);
      const available = Math.min(target, saved?.offset ?? 0);
      if (available <= start) return { complete: start === asOf, nextByteOffset: start,
        ordinal: saved?.ordinal ?? 0, bytesRead: 0, recordsRead: 0,
        projectionBytesRead, projectionRecordsRead, incarnation: input.incarnation,
        incompleteReason: start === asOf ? undefined : projected?.incompleteReason ?? 'byte_budget',
        hits: [], scanLimits };
      const read = await scanRecords(start, available - start, limits.maxRecords);
      const throughWatermark = read.nextByteOffset >= asOf;
      const complete = throughWatermark || read.complete && available >= asOf;
      return { complete, nextByteOffset: read.nextByteOffset, ordinal: saved?.ordinal ?? 0,
        bytesRead: read.bytesRead, recordsRead: read.recordCount,
        projectionBytesRead, projectionRecordsRead, incarnation: input.incarnation,
        incompleteReason: complete ? undefined : read.incompleteReason ?? projected?.incompleteReason,
        hits, scanLimits };
    }
    const deadline = performance.now() + limits.timeBudgetMs;
    let sliceBytes = limits.maxBytes;
    let nextTarget = Math.min(asOf, start + sliceBytes);
    let queryStart = start;
    let totalQueryBytes = 0;
    let totalQueryRecords = 0;
    let queryRecordsRemaining = limits.maxRecords;
    let lastRead: Awaited<ReturnType<typeof scanRecords>> | undefined;
    let lastAvailable = 0;
    let firstChunk = true;
    for (;;) {
      input.signal?.throwIfAborted();
      const stepStarted = performance.now();
      const projectionBefore = projectionBytesRead;
      await projectTo(nextTarget, sliceBytes, limits.maxRecords);
      const available = Math.min(nextTarget, saved?.offset ?? 0);
      if (available <= queryStart) {
        if (firstChunk) return { complete: queryStart === asOf, nextByteOffset: queryStart,
          ordinal: saved?.ordinal ?? 0, bytesRead: 0, recordsRead: 0,
          projectionBytesRead, projectionRecordsRead, incarnation: input.incarnation,
          incompleteReason: queryStart === asOf ? undefined : projected?.incompleteReason ?? 'byte_budget',
          hits: [], scanLimits };
        break;
      }
      const rangeRecords = Number.isFinite(queryRecordsRemaining) ? queryRecordsRemaining : limits.maxRecords;
      if (rangeRecords <= 0) break;
      const read = await scanRecords(queryStart, available - queryStart, rangeRecords);
      lastRead = read;
      lastAvailable = available;
      totalQueryBytes += read.bytesRead;
      totalQueryRecords += read.recordCount;
      if (Number.isFinite(queryRecordsRemaining)) queryRecordsRemaining = Math.max(0, queryRecordsRemaining - read.recordCount);
      const chunkStart = queryStart;
      queryStart = read.nextByteOffset;
      const throughWatermark = read.nextByteOffset >= asOf;
      const complete = throughWatermark || read.complete && available >= asOf;
      if (complete || hits.length >= search.pageSize) break;
      if (read.incompleteReason !== 'byte_budget') break;
      if (read.nextByteOffset <= chunkStart) break;
      if (queryRecordsRemaining <= 0) break;
      const usedBytes = projectionBytesRead + totalQueryBytes;
      if (limits.maxAdaptiveBytes !== Number.POSITIVE_INFINITY && usedBytes >= limits.maxAdaptiveBytes) break;
      if (deadline - performance.now() <= HISTORY_NAV_ADAPTIVE_MIN_REMAINING_MS) break;
      await yieldAdaptiveSlice();
      input.signal?.throwIfAborted();
      const remainingMs = deadline - performance.now();
      const ceiling = limits.maxAdaptiveBytes === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY : limits.maxAdaptiveBytes - usedBytes;
      if (ceiling <= 0) break;
      const stepElapsed = Math.max(0.001, performance.now() - stepStarted);
      const progressedBytes = Math.max(1, read.nextByteOffset - chunkStart + projectionBytesRead - projectionBefore);
      const nextSlice = computeAdaptiveNextBytes(sliceBytes, progressedBytes / stepElapsed, remainingMs, ceiling);
      if (nextSlice <= 0) break;
      sliceBytes = nextSlice;
      nextTarget = Math.min(asOf, queryStart + sliceBytes);
      firstChunk = false;
    }
    if (lastRead === undefined) return { complete: start === asOf, nextByteOffset: start,
      ordinal: saved?.ordinal ?? 0, bytesRead: 0, recordsRead: 0,
      projectionBytesRead, projectionRecordsRead, incarnation: input.incarnation,
      incompleteReason: start === asOf ? undefined : projected?.incompleteReason ?? 'byte_budget',
      hits: [], scanLimits };
    const throughWatermark = lastRead.nextByteOffset >= asOf;
    const complete = throughWatermark || lastRead.complete && lastAvailable >= asOf;
    return { complete, nextByteOffset: lastRead.nextByteOffset, ordinal: saved?.ordinal ?? 0,
      bytesRead: totalQueryBytes, recordsRead: totalQueryRecords,
      projectionBytesRead, projectionRecordsRead, incarnation: input.incarnation,
      incompleteReason: complete ? undefined : lastRead.incompleteReason ?? projected?.incompleteReason,
      hits, scanLimits };
  }

  private async scanSlice(input: { workspace: string; session: string; agent: string; wirePath: string;
    incarnation: string; key: string; signal?: AbortSignal; search?: HistoryNavSearch;
    stopAt?: number; startAt?: number; limits?: HistoryNavScanLimits }): Promise<HistoryNavScan> {
    const directoryWindow = this.directoryWindow;
    const tailWindow = directoryWindow !== undefined && directoryWindow.mode !== 'prefix';
    const limits = resolveNavigationLimits(input.limits, tailWindow);
    const adaptive = limits.adaptive && directoryWindow === undefined;
    const scanLimits = effectiveScanLimits({
      maxBytes: limits.maxBytes,
      maxRecords: limits.maxRecords,
      maxAdaptiveBytes: limits.maxAdaptiveBytes,
      adaptive,
    });
    if (!adaptive) {
      const step = await this.scanSliceStep({ ...input, limits: { ...input.limits, maxBytes: limits.maxBytes,
        maxRecords: limits.maxRecords, allowOversize: limits.allowOversize, timeBudgetMs: 0 } });
      return { ...step, scanLimits };
    }
    const deadline = performance.now() + limits.timeBudgetMs;
    let stepBytes = limits.maxBytes;
    let remainingRecords = limits.maxRecords;
    let totalBytes = 0;
    let totalRecords = 0;
    let previousOffset: number | undefined;
    let combinedHits: HistoryHit[] | undefined;
    let last: HistoryNavScan | undefined;
    for (;;) {
      input.signal?.throwIfAborted();
      const stepStarted = performance.now();
      const step = await this.scanSliceStep({ ...input, limits: { ...input.limits, maxBytes: stepBytes,
        maxRecords: remainingRecords, allowOversize: limits.allowOversize, timeBudgetMs: 0 } });
      const stepElapsed = Math.max(0.001, performance.now() - stepStarted);
      last = step;
      totalBytes += step.bytesRead;
      totalRecords += step.recordsRead;
      if (step.hits !== undefined) combinedHits = combinedHits === undefined ? [...step.hits] : [...combinedHits, ...step.hits];
      if (Number.isFinite(remainingRecords)) remainingRecords = Math.max(0, remainingRecords - step.recordsRead);
      const progressed = step.recordsRead > 0 &&
        (previousOffset === undefined ? step.bytesRead > 0 : step.nextByteOffset > previousOffset);
      previousOffset = step.nextByteOffset;
      if (step.complete) break;
      if (step.incompleteReason !== 'byte_budget') break;
      if (input.search !== undefined && (combinedHits?.length ?? 0) >= input.search.pageSize) break;
      if (!progressed) break;
      if (remainingRecords <= 0) break;
      if (limits.maxAdaptiveBytes !== Number.POSITIVE_INFINITY && totalBytes >= limits.maxAdaptiveBytes) break;
      if (deadline - performance.now() <= HISTORY_NAV_ADAPTIVE_MIN_REMAINING_MS) break;
      await yieldAdaptiveSlice();
      input.signal?.throwIfAborted();
      const remainingMs = deadline - performance.now();
      const ceiling = limits.maxAdaptiveBytes === Number.POSITIVE_INFINITY
        ? Number.POSITIVE_INFINITY : limits.maxAdaptiveBytes - totalBytes;
      const nextBytes = computeAdaptiveNextBytes(stepBytes, step.bytesRead / stepElapsed, remainingMs, ceiling);
      if (nextBytes <= 0) break;
      stepBytes = nextBytes;
    }
    const result = last;
    return { ...result, bytesRead: totalBytes, recordsRead: totalRecords, scanLimits,
      ...(combinedHits !== undefined ? { hits: combinedHits } : {}) };
  }

  private async scanSliceStep(input: { workspace: string; session: string; agent: string; wirePath: string;
    incarnation: string; key: string; signal?: AbortSignal; search?: HistoryNavSearch;
    stopAt?: number; startAt?: number; limits?: HistoryNavScanLimits }): Promise<HistoryNavScan> {
    const directoryWindow = this.directoryWindow;
    const tailWindow = directoryWindow !== undefined && directoryWindow.mode !== 'prefix';
    const guard = tailWindow ? historyDirectoryWindowGuard() : undefined;
    const stateDb = 'ready' in this.store
      ? await (this.store as LazyHistoryNavigationDb).ready() : undefined;
    for (let attempt = 0; ; attempt += 1) {
    let scanner = this.scanners.get(input.key);
    const saved = stateDb?.readManifest(input.key);
    const cursor = saved === undefined ? undefined : stateDb?.readAdapterCursor(input.key);
    const sourceMatches = saved !== undefined && stateDb?.hasCanonicalSources(input.key) === true && cursor?.ordinal === saved.ordinal &&
      saved.incarnation === input.incarnation && await historyNavigationProof(input.wirePath, saved.offset, input.signal)
        .then((proof) => matchesNavigationProof(saved.source, proof), sourceMutationOrThrow);
    const through = input.stopAt ?? input.search?.asOf ?? (await stat(input.wirePath)).size;
    if (sourceMatches && saved!.offset > through) throw new Error('history_source_changed');
    const source = await historyNavigationProof(input.wirePath, through, input.signal);
    if (source.identity !== input.incarnation) throw new Error('history_source_changed');
    const freshSearch = input.search !== undefined && input.search.cursor === undefined;
    const rebuild = stateDb === undefined
      ? freshSearch || scanner === undefined || scanner.incarnation !== input.incarnation
      : !sourceMatches;
    const startOffset = !rebuild && saved !== undefined
      ? saved.offset
      : !rebuild && scanner !== undefined && scanner.incarnation === input.incarnation
        ? scanner.offset
        : input.startAt ?? 0;
    const startOrdinal = !rebuild && saved !== undefined
      ? saved.ordinal
      : !rebuild && scanner !== undefined && scanner.incarnation === input.incarnation
        ? scanner.ordinal
        : 0;
    if (input.search?.cursor !== undefined && (startOffset !== input.search.cursor.offset ||
        (scanner !== undefined && scanner.incarnation !== input.search.cursor.incarnation))) throw new Error('stale_scan_cursor');
    const pending: PendingRecord[] = [];
    const store = this.store;
    const plan = input.search === undefined ? undefined : planHistoryQuery(input.search.query, input.search.mode);
    const includeToolOutput = input.search?.includeToolOutput === true || input.search?.role === 'tool';
    let matchedRecords = 0;
    const writes: WriteOp[] = [];
    const touched = new Map<string, HistoryNavRow>();
    const hits: HistoryHit[] = [];
    const emitted = new Set<string>();
    const addHit = (row: HistoryNavRow, text: string): void => {
      if (plan === undefined || row.role === undefined ||
          (row.role === 'tool' && !includeToolOutput || row.role === 'record' && input.search?.role !== 'record') ||
          input.search?.role !== undefined && row.role !== input.search.role ||
          input.search?.after !== undefined && (row.time === undefined || row.time < input.search.after) ||
          input.search?.before !== undefined && (row.time === undefined || row.time >= input.search.before)) return;
      const match = matchHistoryText(text, plan);
      if (match === undefined || emitted.has(rowKey(row))) return;
      emitted.add(rowKey(row));
      hits.push({ sessionId: row.session, agentId: row.agent, turn: row.turn, stepId: row.step,
        role: row.role, time: row.time, matched: match.matched,
        ref: this.ref(row, match.start), snippet: makeSnippet(text, match.matched[0] ?? input.search!.query) });
    };
    const load = async (key: string): Promise<HistoryNavRow | undefined> => {
      if (touched.has(key)) return touched.get(key);
      const row = await this.store.get<HistoryNavRow>(HISTORY_NAV_COLLECTION, key);
      if (row !== undefined) touched.set(key, row);
      return row;
    };
    let pendingBytes = 0;
    const foldRecord = async (record: TranscriptWireRecord, span: WireRecordSpan, recordDigest: string): Promise<boolean> => {
      const activeScanner = scanner!;
      const before = activeScanner.adapter.checkpoint();
      const projected = activeScanner.adapter.add(record);
      if (record.type === 'context.clear' || record.type === 'branch.base') stateDb?.clearUnlocatedCanonicalCalls(input.key);
      if (stateDb !== undefined && record.type !== 'context.undo' && record.type !== 'context.clear' && record.type !== 'branch.base') {
        const event = record['event'] as Record<string, unknown> | undefined;
        const scalar = stateDb.scalarState(input.key);
        const rootCallId = record['toolCallId'] ?? record['parentToolCallId'];
        const callId = typeof event?.['toolCallId'] === 'string' ? event['toolCallId'] :
          typeof rootCallId === 'string' ? rootCallId : undefined;
        const message = record['message'] as Record<string, unknown> | undefined;
        const legacyCallId = typeof message?.['toolCallId'] === 'string' ? message['toolCallId'] : undefined;
        const stepId = typeof event?.['stepUuid'] === 'string' ? event['stepUuid'] : undefined;
        const explicitTurn = record['turnId'] ?? event?.['turnId'];
        const explicitTurnText = typeof explicitTurn === 'number' || typeof explicitTurn === 'string'
          ? String(explicitTurn)
          : undefined;
        const effect = projected.find((op) => op.op === 'turn.upsert' || op.op === 'step.upsert' || op.op === 'frame.upsert');
        const turnId = callId !== undefined || legacyCallId !== undefined
          ? scalar.tools.get(callId ?? legacyCallId!)?.turnId ??
            (stepId === undefined ? undefined : scalar.steps.get(stepId)?.turnId) ?? activeScanner.adapter.checkpoint().currentTurn
          : explicitTurnText !== undefined && /^\d+$/u.test(explicitTurnText) ? `t${explicitTurnText}`
            : effect?.op === 'turn.upsert' ? effect.turn.turnId
              : effect?.op === 'step.upsert' || effect?.op === 'frame.upsert' ? effect.turnId
                : (stepId === undefined ? undefined : scalar.steps.get(stepId)?.turnId) ?? activeScanner.adapter.checkpoint().currentTurn;
        const sourceCallId = callId ?? legacyCallId;
        if (sourceCallId !== undefined) stateDb.markCanonicalCall(input.key, sourceCallId,
          scalar.tools.has(sourceCallId), turnId, span.ordinal);
        if (turnId !== undefined) stateDb.addCanonicalSource(input.key,
          { turnId, start: span.startByteOffset, end: span.endByteOffset, ordinal: span.ordinal, digest: recordDigest },
          { legacyTurn: before.legacyTurn, ordinal: before.ordinal });
      }
      pending.push({ operations: projected, span,
        digest: recordDigest, recordTime: typeof record['time'] === 'number' ? record['time'] : undefined });
      pendingBytes += span.endByteOffset - span.startByteOffset;
      if (plan !== undefined) {
        const hasMatch = projected.some((op) => {
          const time = typeof record['time'] === 'number' ? record['time'] : undefined;
          if (input.search?.after !== undefined && (time === undefined || time < input.search.after) ||
              input.search?.before !== undefined && (time === undefined || time >= input.search.before)) return false;
          if (op.op === 'turn.upsert' &&
              (input.search?.role === undefined || input.search.role === 'user')) {
            return op.turn.prompt !== undefined && matchHistoryText(op.turn.prompt, plan) !== undefined;
          }
          if (op.op !== 'frame.upsert') return false;
          const frame = op.frame;
          if (frame.kind === 'text' && frame.role === 'assistant' && frame.text !== undefined &&
              (input.search?.role === undefined || input.search.role === 'assistant')) {
            return matchHistoryText(frame.text, plan) !== undefined;
          }
          if (frame.kind === 'tool' && includeToolOutput &&
              (input.search?.role === undefined || input.search.role === 'tool')) {
            return frame.output !== undefined && matchHistoryText(outputText(frame.output), plan) !== undefined;
          }
          if (frame.kind === 'record' && input.search?.role === 'record') return frame.text !== undefined && matchHistoryText(frame.text, plan) !== undefined;
          return false;
        });
        if (hasMatch) matchedRecords += 1;
      }
      const pageFull = input.search !== undefined && matchedRecords >= input.search.pageSize;
      if (pageFull || pending.length >= 128 || pendingBytes >= (1 << 20)) await flushPending();
      return !pageFull && (input.stopAt === undefined || span.endByteOffset < input.stopAt);
    };
    const buffered: Array<{ record: TranscriptWireRecord; span: WireRecordSpan; digest: string }> = [];
    if (stateDb === undefined) {
      if (rebuild) scanner = undefined;
      if (scanner === undefined || scanner.incarnation !== input.incarnation) {
        const adapter = new NavigationWireAdapter(input.agent);
        scanner = { adapter, incarnation: input.incarnation,
          generation: randomUUID(), offset: startOffset, ordinal: startOrdinal };
        this.scanners.delete(input.key);
        if (this.scanners.size >= MAX_SCANNERS) this.scanners.delete(this.scanners.keys().next().value!);
        this.scanners.set(input.key, scanner);
      }
    }
    const readOptions: AwaitedWireRecordsStreamOptions = {
      startByteOffset: startOffset, startRecordOrdinal: startOrdinal,
      maxBytes: input.limits?.maxBytes ?? (tailWindow ? HISTORY_NAV_SCAN_BYTES / 2 : HISTORY_NAV_SCAN_BYTES),
      endByteOffset: through,
      maxRecords: input.limits?.maxRecords ?? HISTORY_NAV_SCAN_RECORDS,
      maxLineBytes: input.limits?.allowOversize === false
        ? Math.min(input.limits.maxBytes ?? HISTORY_NAV_SCAN_BYTES, HISTORY_NAV_MAX_LINE_BYTES)
        : HISTORY_NAV_MAX_LINE_BYTES,
      chunkBytes: HISTORY_NAV_CHUNK_BYTES,
      signal: input.signal, includeRawRecord: true, decodeRecord: historyNavigationRecord,
      onRecord: async (record, span, raw) => {
        if (input.stopAt !== undefined && span.endByteOffset > input.stopAt) throw new Error('stale_scan_cursor');
        guard?.(record);
        const recordDigest = hashHistoryRecord(raw!);
        if (stateDb !== undefined) {
          buffered.push({ record, span, digest: recordDigest });
          return input.stopAt === undefined || span.endByteOffset < input.stopAt;
        }
        return foldRecord(record, span, recordDigest);
      },
    };
    let read = await streamLogicalWireRecordsAwaited(input.wirePath, readOptions);
    if (input.limits?.allowOversize !== false && input.search === undefined && !tailWindow && read.recordCount === 0 &&
        (read.incompleteReason === 'byte_budget' || read.incompleteReason === 'line_budget') && read.nextByteOffset === startOffset) {
      const attemptedBytes = read.bytesRead;
      read = await streamLogicalWireRecordsAwaited(input.wirePath, {
        ...readOptions, maxBytes: undefined, maxLineBytes: undefined, maxRecords: 1,
        onRecord: async (record, span, raw) => {
          await readOptions.onRecord(record, span, raw);
          return false;
        },
      });
      read = { ...read, bytesRead: attemptedBytes + read.bytesRead };
    }
    async function flushPending(): Promise<void> {
      const commitTouched = async (): Promise<void> => {
        for (const [key, value] of touched) writes.push({ kind: 'put', collection: HISTORY_NAV_COLLECTION,
          key, value, columns: { turn: value.turn, time: value.time ?? 0, position: value.position ?? 0 } });
        if (writes.length > 0) await store.batch(writes);
        writes.length = 0;
        touched.clear();
      };
      for (const record of pending) {
      input.signal?.throwIfAborted();
      const anchorBase = { v: 1 as const, workspace: input.workspace, session: input.session,
        agent: input.agent, incarnation: input.incarnation,
        start: record.span.startByteOffset, end: record.span.endByteOffset, digest: record.digest, window: directoryWindow };
      let sequence = 0;
      const nextPosition = (): number => {
        if (sequence >= 1024 || !Number.isSafeInteger(record.span.ordinal * 1024 + sequence)) {
          throw new Error('history navigation record contains too many projected entries');
        }
        return record.span.ordinal * 1024 + sequence++;
      };
      for (const operation of record.operations) {
        if (operation.op === 'turn.upsert') {
          const turn = operation.turn;
          const row: HistoryNavRow = { workspace: input.workspace, session: input.session,
            agent: input.agent, kind: 'turn', turn: turn.ordinal, position: nextPosition(),
            ended: turn.state !== 'running',
            time: turn.startedAt === undefined ? record.recordTime : Date.parse(turn.startedAt),
            excerpt: turn.prompt === undefined ? undefined : detachedExcerpt(turn.prompt),
            contentHash: turn.prompt === undefined ? undefined : digest(turn.prompt),
            length: turn.prompt?.length, part: turn.prompt === undefined ? undefined : 'prompt',
            role: turn.prompt === undefined ? undefined : 'user', selector: turn.selector,
            anchor: { ...anchorBase, kind: 'turn', turn: turn.ordinal }, active: true };
          const key = rowKey(row);
          const old = await load(key);
          touched.set(key, { ...row, position: old?.active ? old.position ?? row.position : row.position,
            time: turn.startedAt === undefined && old?.active ? old.time : row.time,
            excerpt: row.excerpt ?? old?.excerpt,
            contentHash: row.contentHash ?? old?.contentHash, length: row.length ?? old?.length,
            part: row.part ?? old?.part, role: row.role ?? old?.role,
            selector: row.part === undefined ? old?.selector : row.selector,
            answerExcerpt: old?.answerExcerpt,
            stepCount: old?.active ? old.stepCount ?? 0 : 0,
            toolCount: old?.active ? old.toolCount ?? 0 : 0,
            anchor: old?.active && old.contentHash === row.contentHash ||
              row.part === undefined && old?.active ? old.anchor : row.anchor });
          if (turn.prompt !== undefined) {
            stateDb?.indexText(key, row, turn.prompt);
            addHit(old?.active && old.contentHash === row.contentHash ? old : row, turn.prompt);
          }
        } else if (operation.op === 'step.upsert') {
          const turn = Number(operation.turnId.slice(1));
          const step = `t${turn}.${operation.step.ordinal}`;
          const row: HistoryNavRow = { workspace: input.workspace, session: input.session,
            agent: input.agent, kind: 'step', turn, step, position: nextPosition(),
            ended: operation.step.state !== 'running',
            time: operation.step.startedAt === undefined ? record.recordTime : Date.parse(operation.step.startedAt),
            anchor: { ...anchorBase, kind: 'step', turn, step }, active: true };
          const previousStep = await load(rowKey(row));
          touched.set(rowKey(row), previousStep?.active ? { ...row,
            anchor: previousStep.anchor, position: previousStep.position ?? row.position } : row);
          if (previousStep?.active !== true) {
            const turnId = rowKey({ ...row, kind: 'turn', step: undefined });
            const parent = await load(turnId);
            if (parent !== undefined) touched.set(turnId, { ...parent, stepCount: (parent.stepCount ?? 0) + 1 });
          }
        } else if (operation.op === 'frame.upsert') {
          const turn = Number(operation.turnId.slice(1));
          const step = `t${turn}.${operation.stepOrdinal}`;
          const frame = operation.frame;
          if (frame.kind !== 'text' && frame.kind !== 'tool' && frame.kind !== 'record') continue;
          const parts: Array<{ part: 'text' | 'input' | 'output' | 'record'; text: string;
            role: HistoryNavRow['role']; selector?: string }> = [];
          if (frame.kind === 'text' && frame.role === 'assistant' && frame.text !== undefined) {
            parts.push({ part: 'text', text: frame.text, role: 'assistant', selector: frame.selector });
          } else if(frame.kind==='record' && frame.text!==undefined) {
            parts.push({part:'record',text:frame.text,role:'record',selector:frame.selector});
          } else if (frame.kind === 'tool') {
            if (frame.input !== undefined) parts.push({ part: 'input', text: JSON.stringify(frame.input),
              role: 'tool', selector: frame.selector });
            if (frame.output !== undefined) parts.push({ part: 'output', text: outputText(frame.output),
              role: 'tool', selector: frame.selector });
          }
          for (const part of parts) {
            const id = `${frame.frameId}:${part.part}`;
            if (id.length > 256) continue;
            const row: HistoryNavRow = { workspace: input.workspace, session: input.session,
              agent: input.agent, kind: 'frame', turn, step, frame: id, part: part.part, role: part.role,
              position: nextPosition(), toolName: frame.kind === 'tool' ? frame.name : undefined,
              time: record.recordTime, excerpt: detachedExcerpt(part.text), length: part.text.length,
              contentHash: digest(part.text), selector: part.selector,
              anchor: { ...anchorBase, kind: 'frame', turn, step, frame: id },
              active: true };
            const rowId = rowKey(row);
            const old = await load(rowId);
            if (old?.contentHash === row.contentHash && old?.active === true) {
              if (old.position === undefined) touched.set(rowId, { ...old, position: row.position });
              if (part.part !== 'input') addHit(old, part.text);
              continue;
            }
            touched.set(rowId, { ...row, position: old?.active ? old.position ?? row.position : row.position });
            if (part.part !== 'input') stateDb?.indexText(rowId, row, part.text);
            const parentKey = rowKey({ ...row, kind: 'turn', step: undefined, frame: undefined });
            const parent = await load(parentKey);
            if (parent !== undefined) {
              const countTool = frame.kind === 'tool' && part.part === 'input' && old === undefined;
              const firstAnswer = frame.kind === 'text' && parent.answerExcerpt === undefined;
              if (countTool || firstAnswer) touched.set(parentKey, { ...parent,
                toolCount: (parent.toolCount ?? 0) + (countTool ? 1 : 0),
                answerExcerpt: firstAnswer ? detachedExcerpt(part.text) : parent.answerExcerpt });
            }
            if (part.part !== 'input') addHit(row, part.text);
          }
        } else if (operation.op === 'visibility.reset') {
          if (stateDb !== undefined) {
            await commitTouched();
            stateDb.deactivateRange({ scope: input.key, workspace: input.workspace,
              session: input.session, agent: input.agent,
              range: operation.sequenceRange, retain: operation.retain });
            continue;
          }
          const removed = new Set(operation.turns);
          if (operation.retain !== undefined) removed.add(operation.retain.turn);
          for (const turn of removed) {
            let position = -1;
            for (;;) {
              const page = await store.pageByColumn<HistoryNavRow>(HISTORY_NAV_COLLECTION, {
                column: 'position', dir: 'asc',
                filter: { workspace: input.workspace, session: input.session, agent: input.agent, turn },
                bounds: { gt: position }, limit: 128,
              });
              if (page.items.length === 0) break;
              for (const row of page.items) {
                if (row.position === undefined) continue;
                const retain = operation.retain?.turn === turn;
                if (retain && (row.kind === 'turn' || row.position < operation.retain.beforeOrdinal * 1024)) continue;
                touched.set(rowKey(row), { ...row, active: false });
              }
              position = page.items.at(-1)?.position ?? position;
              if (page.items.length < 128) break;
            }
            for (const [key, row] of touched) {
              if (row.turn !== turn) continue;
              if (operation.retain?.turn === turn && (row.kind === 'turn' ||
                  (row.position ?? -1) < operation.retain.beforeOrdinal * 1024)) continue;
              touched.set(key, { ...row, active: false });
            }
            if (operation.retain?.turn !== turn) {
              const parentKey = rowKey({ workspace: input.workspace, session: input.session, agent: input.agent,
                kind: 'turn', turn });
              const old = await load(parentKey);
              if (old !== undefined) touched.set(parentKey, { ...old, active: false });
            }
          }
        }
      }
    }
      await commitTouched();
      pending.length = 0;
      pendingBytes = 0;
    }
    const nextOrdinal = startOrdinal + read.recordCount;
    const currentSource = await historyNavigationProof(input.wirePath, through, input.signal);
    if (!matchesNavigationProof(source, currentSource)) throw new Error('history_source_changed');
    if (stateDb !== undefined) {
      const proof = read.nextByteOffset === through ? currentSource : await historyNavigationProof(input.wirePath, read.nextByteOffset, input.signal);
      input.signal?.throwIfAborted();
      if (proof.identity !== input.incarnation) throw new Error('history_source_changed');
      stateDb.beginSlice();
      try {
        const latest = stateDb.readManifest(input.key);
        if (!sameNavManifest(saved, latest)) {
          stateDb.rollbackSlice();
          this.scanners.delete(input.key);
          if (attempt < MAX_SLICE_CONFLICT_RETRIES && input.search?.cursor === undefined) continue;
          throw new Error('history_navigation_conflict');
        }
        if (rebuild) {
          stateDb.clearProjection(input.key, input.workspace, input.session, input.agent);
          scanner = undefined;
        }
        if (scanner === undefined || scanner.incarnation !== input.incarnation) {
          const adapter = new NavigationWireAdapter(input.agent, stateDb.scalarState(input.key));
          if (!rebuild && cursor !== undefined) adapter.restore(cursor);
          scanner = { adapter, incarnation: input.incarnation,
            generation: !rebuild && saved !== undefined ? saved.generation : randomUUID(),
            offset: startOffset, ordinal: startOrdinal };
          this.scanners.delete(input.key);
          if (this.scanners.size >= MAX_SCANNERS) this.scanners.delete(this.scanners.keys().next().value!);
          this.scanners.set(input.key, scanner);
        }
        for (const entry of buffered) {
          const cont = await foldRecord(entry.record, entry.span, entry.digest);
          if (!cont) break;
        }
        await flushPending();
        stateDb.commitSlice(input.key, { v: 2, generation: scanner.generation,
          incarnation: input.incarnation, offset: read.nextByteOffset, ordinal: nextOrdinal,
          complete: read.complete, source: proof }, scanner.adapter.checkpoint());
      } catch (error) {
        stateDb.rollbackSlice();
        throw error;
      }
    } else {
      await flushPending();
      await this.store.put(HISTORY_NAV_COLLECTION, `${input.key}\0checkpoint`, {
        v: 1, incarnation: input.incarnation, offset: read.nextByteOffset, ordinal: nextOrdinal,
        complete: read.complete,
      });
    }
    scanner!.offset = read.nextByteOffset;
    scanner!.ordinal = nextOrdinal;
    const activeHits: HistoryHit[] = [];
    for (const hit of hits) {
      const parent = await load(rowKey({ workspace: input.workspace, session: input.session, agent: input.agent,
        kind: 'turn', turn: hit.turn! }));
      if (parent?.active === false || hit.ref === undefined) continue;
      const anchor = decodeHistoryRef(hit.ref);
      const row = await load(rowKey({ workspace: input.workspace, session: input.session, agent: input.agent,
        kind: anchor.kind, turn: anchor.turn, step: anchor.step, frame: anchor.frame,
        part: anchor.frame?.split(':').at(-1) as HistoryNavRow['part'] }));
      if (row?.active !== true || row.anchor.digest !== anchor.digest) continue;
      activeHits.push(hit);
    }
    const watermark = input.stopAt ?? input.search?.asOf;
    const throughWatermark = watermark !== undefined && read.nextByteOffset >= watermark;
    return { complete: read.complete || throughWatermark, nextByteOffset: read.nextByteOffset, ordinal: scanner!.ordinal,
      bytesRead: read.bytesRead, recordsRead: read.recordCount, incarnation: input.incarnation,
      incompleteReason: throughWatermark ? undefined : read.incompleteReason, hits: activeHits };
    }
  }

  private prefixNavigation(anchor: Pick<HistorySourceAnchor, 'workspace' | 'session' | 'agent' | 'incarnation' | 'window'>): HistoryLocatorEngine | undefined {
    if (anchor.window === undefined || !('ready' in this.store)) return undefined;
    const window = { ...anchor.window, start: 0, mode: 'prefix' as const };
    const id = digest(JSON.stringify([anchor.workspace, anchor.session, anchor.agent, anchor.incarnation, window]));
    const cached = this.directoryPrefixes.get(id);
    if (cached !== undefined) {
      this.directoryPrefixes.delete(id);
      this.directoryPrefixes.set(id, cached);
      return cached;
    }
    const child = new HistoryLocatorEngine((this.store as LazyHistoryNavigationDb).projected(id), this.transcript, this.serial);
    child.directoryWindow = window;
    child.projectionPrefix = `directory:${id}\0`;
    child.scanQueue = this.scanQueue;
    if (this.directoryPrefixes.size >= 2) this.directoryPrefixes.delete(this.directoryPrefixes.keys().next().value!);
    this.directoryPrefixes.set(id, child);
    return child;
  }

  private async windowNavigation(anchor: Pick<HistorySourceAnchor, 'workspace' | 'session' | 'agent' | 'incarnation' | 'window'>,
    signal?: AbortSignal): Promise<{ navigation: HistoryLocatorEngine; bytesRead: number; recordsRead: number } | undefined> {
    const window = anchor.window;
    if (window === undefined) return undefined;
    const location = await this.transcript.historyWireLocation(anchor.session, anchor.agent);
    if (location?.workspaceId !== anchor.workspace ||
        !await validateHistoryDirectoryWindow(location.wirePath, window, signal)) return undefined;
    if (window.mode === 'prefix') {
      const navigation = this.prefixNavigation(anchor);
      return navigation === undefined ? undefined : { navigation, bytesRead: 0, recordsRead: 0 };
    }
    const key = `${anchor.workspace}\0${anchor.session}\0${anchor.agent}\0${JSON.stringify(window)}`;
    const cached = this.directoryWindows.get(key);
    if (cached !== undefined) {
      this.directoryWindows.delete(key);
      this.directoryWindows.set(key, cached);
      return { navigation: cached, bytesRead: 0, recordsRead: 0 };
    }
    const child = new HistoryLocatorEngine(historyDirectoryWindowStore(), this.transcript, this.serial);
    child.directoryWindow = window;
    let scan: HistoryNavScan;
    try {
      scan = await child.scanSlice({ workspace: anchor.workspace, session: anchor.session, agent: anchor.agent,
        wirePath: location.wirePath, incarnation: anchor.incarnation, key,
        startAt: window.start, stopAt: window.end, signal });
      if (scan.nextByteOffset !== window.end) return undefined;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && ['history_directory_window_unsupported', 'history_directory_window_limit'].includes(error.message)) return undefined;
      throw error;
    }
    signal?.throwIfAborted();
    if (this.directoryWindows.size >= 2) this.directoryWindows.delete(this.directoryWindows.keys().next().value!);
    this.directoryWindows.set(key, child);
    return { navigation: child, bytesRead: scan.bytesRead, recordsRead: scan.recordsRead };
  }

  private async recentDirectory(request: HistoryDirectoryRequest): Promise<HistoryDirectoryPage | undefined> {
    if (this.directoryWindow !== undefined || !('ready' in this.store) || request.cursor !== undefined ||
        request.order !== 'newest' || request.at !== undefined || request.beforeTurn !== undefined ||
        request.afterTurn !== undefined || request.agentId === undefined) return undefined;
    request.signal?.throwIfAborted();
    if (this.serial) return this.projectRecentDirectory({ ...request, agentId: request.agentId });
    const key = `${request.workspaceId}\0${request.sessionId}\0${request.agentId}\0${request.limit}`;
    const existing = this.directoryFlights.get(key);
    if (existing !== undefined && !existing.controller.signal.aborted) return this.awaitScan(existing, request.signal);
    const controller = new AbortController();
    const promise = this.projectRecentDirectory({ ...request, agentId: request.agentId, signal: controller.signal });
    const shared: NavigationScanFlight<HistoryDirectoryPage | undefined> = { controller, promise, waiters: 0, settled: false };
    this.directoryFlights.set(key, shared);
    void promise.finally(() => {
      shared.settled = true;
      if (this.directoryFlights.get(key) === shared) this.directoryFlights.delete(key);
    }).catch(() => undefined);
    return this.awaitScan(shared, request.signal);
  }

  private async projectRecentDirectory(request: HistoryDirectoryRequest & { readonly agentId: string }): Promise<HistoryDirectoryPage | undefined> {
    const location = await this.transcript.historyWireLocation(request.sessionId, request.agentId);
    if (location?.workspaceId !== request.workspaceId) return undefined;
    const db = await (this.store as LazyHistoryNavigationDb).ready();
    const manifest = db.readManifest(`${request.workspaceId}\0${request.sessionId}\0${request.agentId}`);
    if (manifest?.complete === true) return undefined;
    if (this.scanQueue.queued >= MAX_QUEUED_SCANS) throw new Error('history_navigation_busy');
    this.scanQueue.queued += 1;
    try {
      const tail = await discoverHistoryDirectoryTail(location.wirePath, request.limit, request.signal);
      if (tail === undefined) return undefined;
      const window = await this.windowNavigation({ workspace: request.workspaceId, session: request.sessionId,
        agent: request.agentId, incarnation: tail.window.proof.identity, window: tail.window }, request.signal);
      if (window === undefined) return undefined;
      const child = window.navigation;
      const turns: HistoryDirectoryTurn[] = [];
      for (const id of tail.turns.slice(0, request.limit)) {
        const row = await child.row(request.workspaceId, request.sessionId, request.agentId, 'turn', id);
        if (row === undefined) return undefined;
        const ref = child.ref(row);
        if (ref.length > 2048) return undefined;
        turns.push({ ref, turn: row.turn, startedAt: row.time === undefined ? undefined : new Date(row.time).toISOString(),
          promptExcerpt: row.excerpt, answerExcerpt: row.answerExcerpt, stepCount: row.stepCount ?? 0, toolCount: row.toolCount ?? 0 });
      }
      if (turns.length === 0) return undefined;
      return { status: 'partial', target: { workspaceId: request.workspaceId, sessionId: request.sessionId, agentId: request.agentId },
        source: 'navigation', turns,
        nextCursor: encodeHistoryDirectoryCursor({ v: 1,
          request: { workspaceId: request.workspaceId, sessionId: request.sessionId, agentId: request.agentId,
            kind: 'turns', order: request.order, limit: request.limit },
          afterTurn: turns.at(-1)!.turn, tailRef: turns.at(-1)!.ref }),
        coverage: { complete: false, domain: 'directory', gaps: ['older_navigation_unprepared'],
          scanned: { bytes: tail.bytesRead + window.bytesRead,
            records: tail.recordsRead + window.recordsRead } } };
    } finally {
      this.scanQueue.queued -= 1;
    }
  }

  async list(request: HistoryDirectoryListRequest): Promise<HistoryDirectoryPage> {
    const target = { workspaceId: request.workspaceId, sessionId: request.sessionId, agentId: request.agentId };
    if (request.kind !== 'turns' || request.agentId === undefined) return {
      status: 'unavailable', target, source: 'navigation',
      coverage: { complete: false, domain: 'directory', gaps: ['agent_roster_not_projected'] },
    };
    const cursor = request.cursor === undefined ? undefined : decodeHistoryDirectoryCursor(request.cursor);
    let through: number | undefined;
    if (cursor?.tailRef !== undefined) {
      const source = decodeHistoryRef(cursor.tailRef);
      const location = await this.transcript.historyWireLocation(request.sessionId, request.agentId);
      if (source.workspace !== request.workspaceId || source.session !== request.sessionId || source.agent !== request.agentId ||
          source.window === undefined || location?.workspaceId !== request.workspaceId ||
          !await validateHistoryDirectoryWindow(location.wirePath, source.window, request.signal)) {
        throw new Error('HistoryList source changed; restart without cursor.');
      }
      through = source.window.end;
      if (this.directoryWindow?.mode !== 'prefix') {
        const navigation = this.prefixNavigation(source);
        if (navigation === undefined) throw new Error('history directory projection unavailable');
        return navigation.list(request);
      }
    } else {
      const recent = await this.recentDirectory(request);
      if (recent !== undefined) return recent;
    }
    const scan = await this.scan(request.sessionId, request.agentId, request.signal, undefined, through,
      request.timeBudgetMs === undefined ? defaultSliceBudgetLimits() : { timeBudgetMs: request.timeBudgetMs });
    if (scan === undefined) return { status: 'unavailable', target, source: 'navigation',
      coverage: { complete: false, domain: 'directory', gaps: ['source_missing'] } };
    if (cursor?.preparation !== undefined && (cursor.preparation.incarnation !== scan.incarnation ||
        this.directoryWindow?.mode !== 'prefix' && scan.nextByteOffset < cursor.preparation.offset)) throw new Error('HistoryList source changed; restart without cursor.');
    if (!scan.complete) {
      const previous = this.directoryWindow?.mode === 'prefix' ? 0 : cursor?.preparation?.offset ?? 0;
      const progressed = scan.recordsRead > 0 && scan.nextByteOffset > previous;
      const nextCursor = progressed ? encodeHistoryDirectoryCursor({ v: 1,
        request: { workspaceId: request.workspaceId, sessionId: request.sessionId, kind: 'turns',
          agentId: request.agentId, beforeTurn: request.beforeTurn, afterTurn: request.afterTurn,
          at: request.at, order: request.order, limit: request.limit },
        preparation: { offset: scan.nextByteOffset, incarnation: scan.incarnation },
        afterTurn: cursor?.afterTurn, tailRef: cursor?.tailRef }) : undefined;
      return { status: 'partial', target, source: 'navigation', turns: [], nextCursor,
        coverage: { complete: false, domain: 'directory',
          gaps: [progressed ? 'navigation_building' : scan.incompleteReason ?? 'projection_stalled'],
          scanned: { bytes: scan.bytesRead, records: scan.recordsRead } } };
    }
    const dir = request.order === 'newest' ? 'desc' : 'asc';
    const filter = { workspace: request.workspaceId, session: request.sessionId,
      agent: request.agentId, kind: 'turn', active: true };
    let atTurn: number | undefined;
    if (request.at !== undefined && cursor?.afterTurn === undefined) {
      const [earlier, later] = await Promise.all([
        this.store.pageByColumn<HistoryNavRow>(HISTORY_NAV_COLLECTION, {
          column: 'time', dir: 'desc', bounds: { lte: request.at }, filter, limit: 1,
        }),
        this.store.pageByColumn<HistoryNavRow>(HISTORY_NAV_COLLECTION, {
          column: 'time', dir: 'asc', bounds: { gt: request.at }, filter, limit: 1,
        }),
      ]);
      const lower = earlier.items[0];
      const upper = later.items[0];
      atTurn = lower === undefined ? upper?.turn : upper === undefined ? lower.turn :
        request.at - (lower.time ?? 0) <= (upper.time ?? 0) - request.at ? lower.turn : upper.turn;
    }
    const before = Math.min(request.beforeTurn ?? Number.MAX_SAFE_INTEGER,
      request.order === 'newest' ? cursor?.afterTurn ?? (atTurn === undefined ? Number.MAX_SAFE_INTEGER : atTurn + 1) :
        Number.MAX_SAFE_INTEGER);
    const after = Math.max(request.afterTurn ?? -1,
      request.order === 'oldest' ? cursor?.afterTurn ?? (atTurn === undefined ? -1 : atTurn - 1) : -1);
    const bounds = { gt: after, lt: before };
    const page = await this.store.pageByColumn<HistoryNavRow>(HISTORY_NAV_COLLECTION, {
      column: 'turn', dir, bounds, filter, limit: request.limit + 1,
    });
    const rows = page.items;
    const entries: HistoryDirectoryTurn[] = [];
    let stale = false;
    for (const row of rows.slice(0, request.limit)) {
      const checked = await this.read(this.ref(row), request.signal);
      if (checked.status !== 'ok') { stale = true; continue; }
      entries.push({ ref: this.ref(row), turn: row.turn,
        startedAt: row.time === undefined ? undefined : new Date(row.time).toISOString(),
        promptExcerpt: row.excerpt, answerExcerpt: row.answerExcerpt,
        stepCount: row.stepCount ?? 0, toolCount: row.toolCount ?? 0 });
    }
    const more = rows.length > request.limit;
    const lastTurn = rows[Math.min(rows.length, request.limit) - 1]?.turn;
    const nextCursor = more && lastTurn !== undefined ? encodeHistoryDirectoryCursor({ v: 1,
      request: { workspaceId: request.workspaceId, sessionId: request.sessionId, kind: 'turns',
        agentId: request.agentId, beforeTurn: request.beforeTurn, afterTurn: request.afterTurn,
        at: request.at, order: request.order, limit: request.limit }, afterTurn: lastTurn, tailRef: cursor?.tailRef }) : undefined;
    const complete = scan.complete && !stale;
    return { status: !complete ? 'partial' : entries.length > 0 ? 'ok' : 'no_match',
      target, source: 'navigation', turns: entries, nextCursor,
      coverage: { complete, domain: 'directory',
        gaps: [!scan.complete ? 'navigation_building' : undefined, stale ? 'stale_source' : undefined]
          .filter((item): item is string => item !== undefined),
        scanned: { bytes: scan.bytesRead, records: scan.recordsRead } },
    };
  }

  private async indexedTurnDirectory(workspace: string, session: string, agent: string, turn: number, step: string | undefined,
    signal?: AbortSignal): Promise<HistoryDirectoryLookup | undefined> {
    if (this.directoryWindow !== undefined || !('ready' in this.store)) return undefined;
    const location = await this.transcript.historyWireLocation(session, agent);
    if (location?.workspaceId !== workspace) return undefined;
    const watermark = (await stat(location.wirePath)).size;
    if (watermark <= HISTORY_NAV_SCAN_BYTES) return undefined;
    if (this.scanQueue.queued >= MAX_QUEUED_SCANS) throw new Error('history_navigation_busy');
    this.scanQueue.queued++;
    const previous = this.scanQueue.tail;
    let release!: () => void;
    this.scanQueue.tail = new Promise<void>(resolve => { release = resolve; });
    let entered = false;
    try {
      await (signal === undefined ? previous : abortable(previous, signal));
      entered = true;
      signal?.throwIfAborted();
      const db = await (this.store as LazyHistoryNavigationDb).ready();
      const scope = `${workspace}\0${session}\0${agent}`;
      if (db.readManifest(scope)?.complete === true) return undefined;
      let manifest = db.readBoundaryManifest(scope);
      const current = await historyNavigationProof(location.wirePath, watermark, signal);
      if (manifest === undefined || manifest.watermark !== watermark || !matchesNavigationProof(manifest.proof, current)) {
        const discovered = await discoverHistoryTurnBoundaries(location.wirePath, agent, watermark, signal);
        if (discovered === undefined) return undefined;
        db.writeTurnBoundaries(scope, discovered);
        manifest = discovered;
      }
      const boundary = db.readTurnBoundary(scope, turn);
      if (boundary === undefined || boundary.end - boundary.start > (4 << 20)) return undefined;
      const projected = await this.windowNavigation({ workspace, session, agent, incarnation: manifest.proof.identity,
        window: { start: boundary.start, end: boundary.end, watermark, proof: manifest.proof } }, signal);
      if (projected === undefined) return undefined;
      const row = await projected.navigation.row(workspace, session, agent, step === undefined ? 'turn' : 'step', turn, step);
      return row?.active === true ? { status: 'ok', ref: projected.navigation.ref(row) } : { status: 'not_found' };
    } finally {
      this.scanQueue.queued--;
      if (entered) release(); else void previous.then(release);
    }
  }

  async lookupDirectory(workspace: string, session: string, agent: string, turn: number, step?: string,
    preparation?: HistoryPreparation, signal?: AbortSignal): Promise<HistoryDirectoryLookup> {
    try {
    if (preparation !== undefined) {
      const location = await this.transcript.historyWireLocation(session, agent);
      const incarnation = location === undefined ? undefined : await historySourceIncarnation(location.wirePath);
      if (incarnation === undefined) return { status: 'source_missing' };
      if (preparation.incarnation !== incarnation) return { status: 'stale_ref' };
    } else {
      const indexed = await this.indexedTurnDirectory(workspace, session, agent, turn, step, signal);
      if (indexed !== undefined) return indexed;
    }
    const scan = await this.scan(session, agent, signal);
    if (scan === undefined) return { status: 'source_missing' };
    if (preparation !== undefined && (preparation.incarnation !== scan.incarnation ||
        scan.nextByteOffset < preparation.offset)) return { status: 'stale_ref' };
    if (!scan.complete) {
      if (scan.incompleteReason === 'partial_tail') return { status: 'source_pending' };
      if (scan.recordsRead === 0 || scan.nextByteOffset <= (preparation?.offset ?? 0)) {
        return { status: 'navigation_unavailable', reason: scan.incompleteReason ?? 'projection_stalled' };
      }
      return { status: 'navigation_building', next: { offset: scan.nextByteOffset, incarnation: scan.incarnation },
        scanned: { bytes: scan.bytesRead, records: scan.recordsRead } };
    }
    const row = await this.row(workspace, session, agent, step === undefined ? 'turn' : 'step', turn, step);
    if (row?.active !== true) return { status: 'not_found' };
    if (row.position === undefined) return { status: 'navigation_unavailable', reason: 'position_missing' };
    const checked = await this.read(this.ref(row), signal);
    return checked.status === 'ok' ? { status: 'ok', ref: this.ref(row) } : checked;
    } catch (error) {
      signal?.throwIfAborted();
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'source_missing' };
      throw error;
    }
  }

  async directoryRef(workspace: string, session: string, agent: string,
    turn: number, step?: string): Promise<string | undefined> {
    const lookup = await this.lookupDirectory(workspace, session, agent, turn, step);
    return lookup.status === 'ok' ? lookup.ref : undefined;
  }

  async readBlocks(ref: string, maxChars: number,
    cursor?: { readonly position: number; readonly offset: number; readonly watermark: number;
      readonly asOfBytes: number }, signal?: AbortSignal): Promise<HistoryNavBlocksPage> {
    signal?.throwIfAborted();
    const anchor = decodeHistoryRef(ref);
    if (anchor.window !== undefined && this.directoryWindow === undefined) {
      const child = await this.windowNavigation(anchor, signal);
      return child === undefined ? { status: 'stale_ref' } : child.navigation.readBlocks(ref, maxChars, cursor, signal);
    }
    const source = await this.read(ref, signal);
    if (source.status === 'navigation_building') return { status: source.status,
      preparation: source.next, scanned: source.scanned };
    if (source.status !== 'ok') return source;
    const selected = source.row;
    if (selected.kind === 'frame' || selected.position === undefined) return { status: 'navigation_building' };
    const location = await this.transcript.historyWireLocation(selected.session, selected.agent);
    if (location === undefined) return { status: 'source_missing' };
    const asOfBytes = cursor?.asOfBytes ?? this.directoryWindow?.end ?? (await stat(location.wirePath)).size;
    if (this.directoryWindow !== undefined && asOfBytes !== this.directoryWindow.end) return { status: 'stale_ref' };
    if (selected.anchor.end > asOfBytes) return { status: 'stale_ref' };
    const filter = { workspace: selected.workspace, session: selected.session, agent: selected.agent,
      turn: selected.turn, active: true, ...(selected.kind === 'step' ? { step: selected.step } : {}) };
    const latest = cursor?.watermark ?? (await this.store.pageByColumn<HistoryNavRow>(HISTORY_NAV_COLLECTION,
      { column: 'position', dir: 'desc', filter, limit: 1 })).items[0]?.position;
    if (latest === undefined) return { status: 'navigation_building' };
    const position = cursor?.position ?? -1;
    const page = await this.store.pageByColumn<HistoryNavRow>(HISTORY_NAV_COLLECTION, {
      column: 'position', dir: 'asc', filter,
      bounds: { ...(cursor?.offset ? { gte: position } : { gt: position }), lte: latest }, limit: 33,
    });
    const blocks: HistoryNavBlock[] = [];
    let remaining = maxChars;
    let next: HistoryNavBlocksPage['next'];
    for (let i = 0; i < Math.min(page.items.length, 32); i += 1) {
      const row = page.items[i]!;
      if (row.position === undefined) return { status: 'navigation_building' };
      if (row.anchor.end > asOfBytes) return { status: 'stale_ref' };
      if (row.part === undefined || row.kind === 'step') {
        if (remaining === 0 && (i + 1 < page.items.length || page.items.length > 32)) {
          next = { position: row.position, offset: 0, watermark: latest, asOfBytes };
          break;
        }
        continue;
      }
      signal?.throwIfAborted();
      const checked = await this.read(this.ref(row), signal);
      if (checked.status === 'navigation_building') return { status: checked.status,
        preparation: checked.next, scanned: checked.scanned };
      if (checked.status !== 'ok') return checked;
      const text = checked.text;
      if (text === undefined) return { status: 'stale_ref' };
      const start = row.position === position ? cursor?.offset ?? 0 : 0;
      if (start > text.length) return { status: 'stale_ref' };
      let end = Math.min(text.length, start + remaining);
      if (end < text.length && end > start && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end -= 1;
      if (end > start) blocks.push({ ref: this.ref(row), turn: row.turn, stepId: row.step,
        role: row.role, toolName: row.toolName, part: row.part, text: text.slice(start, end),
        range: { start, end, total: text.length, unit: 'utf16' } });
      remaining -= end - start;
      if (end < text.length || (remaining === 0 && i + 1 < page.items.length) ||
          (i === 31 && page.items.length > 32)) {
        next = { position: row.position, offset: end < text.length ? end : 0,
          watermark: latest, asOfBytes };
        break;
      }
    }
    if (next === undefined && page.items.length > 32) {
      const last = page.items[31]!;
      if (last.position !== undefined) next = { position: last.position, offset: 0,
        watermark: latest, asOfBytes };
    }
    return { status: 'ok', blocks, next, complete: selected.ended === true };
  }

  async row(workspace: string, session: string, agent: string, kind: HistoryRefKind,
    turn: number, step?: string, frame?: string, part?: HistoryNavRow['part']): Promise<HistoryNavRow | undefined> {
    return this.store.get<HistoryNavRow>(HISTORY_NAV_COLLECTION,
      rowKey({ workspace, session, agent, kind, turn, step, frame, part }));
  }

  async read(ref: string, signal?: AbortSignal): Promise<{ status: 'ok'; row: HistoryNavRow; text?: string } |
    { status: 'stale_ref' | 'source_missing' } | Extract<HistoryDirectoryLookup, { status: 'navigation_building' }>> {
    signal?.throwIfAborted();
    const anchor = decodeHistoryRef(ref);
    if (anchor.window !== undefined && this.directoryWindow === undefined) {
      const child = await this.windowNavigation(anchor, signal);
      return child === undefined ? { status: 'stale_ref' } : child.navigation.read(ref, signal);
    }
    const location = await this.transcript.historyWireLocation(anchor.session, anchor.agent);
    if (location === undefined) return { status: 'source_missing' };
    if (location.workspaceId !== anchor.workspace) return { status: 'stale_ref' };
    const result = await verifyHistorySource(location.wirePath, anchor, signal);
    if (result.status !== 'ok') return result;
    if (this.directoryWindow?.mode === 'prefix') {
      const db = await (this.store as LazyHistoryNavigationDb).ready();
      const scope = `${this.projectionPrefix}${anchor.workspace}\0${anchor.session}\0${anchor.agent}`;
      const manifest = db.readManifest(scope);
      if (manifest?.complete !== true || manifest.offset !== this.directoryWindow.end) {
        const scan = await this.scan(anchor.session, anchor.agent, signal, undefined, this.directoryWindow.end);
        if (scan === undefined) return { status: 'source_missing' };
        if (!scan.complete) return { status: 'navigation_building',
          next: { offset: scan.nextByteOffset, incarnation: scan.incarnation },
          scanned: { bytes: scan.bytesRead, records: scan.recordsRead } };
      }
    }
    const row = await this.row(anchor.workspace, anchor.session, anchor.agent,
      anchor.kind, anchor.turn, anchor.step, anchor.frame, anchor.frame?.split(':').at(-1) as HistoryNavRow['part']);
    const turn = await this.row(anchor.workspace, anchor.session, anchor.agent, 'turn', anchor.turn);
    if (row === undefined || !row.active || turn?.active === false ||
        row.anchor.start !== anchor.start || row.anchor.digest !== anchor.digest ||
        row.selector !== anchor.selector) return { status: 'stale_ref' };
    if (row.part === undefined) return { status: 'ok', row };
    const record = JSON.parse(Buffer.from(result.bytes).toString('utf8')) as Record<string, unknown>;
    const text = originalText(record, row.part, row.selector);
    if (text === undefined || digest(text) !== row.contentHash) return { status: 'stale_ref' };
    return { status: 'ok', row, text };
  }

  ref(row: HistoryNavRow, focus?: number): string {
    return encodeHistoryRef({ ...row.anchor, selector: row.selector, focus });
  }
}

export const HistoryLocatorStore = HistoryLocatorEngine;
