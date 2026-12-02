/**
 * Module-level 16-session LRU cache for virtualized transcript geometry and
 * reading state (`measurementsByKey`, `openFolds`, `cardForms`, `scrollAnchor`).
 *
 * Adapted from OpenCode's 16-session measurement LRU cache
 * (`message-timeline.tsx:91, 423, 544–546`, MIT), hardened with:
 * - Scope + session + agent + view key isolation so remote spaces and
 *   Process/Message views never collide.
 * - Key-based height storage (`Map<rowKey, px>`) so appended tail rows or
 *   prepended older turns retain exact cached heights for every surviving row.
 * - Width tolerance (`±8px`) and `transcriptResetVersion` guards that
 *   invalidate stale row heights while preserving `openFolds` and `scrollAnchor`.
 */

import type { VirtualItem } from '@tanstack/react-virtual';

import { registerNavHistoryReset } from '../../lib/navHistory';
import type { TimelineView } from '../message/messageViewMode';
import type { SubagentCardForm } from './subagentShared';

export const MAX_CACHED_TRANSCRIPT_SESSIONS = 16;
export const TRANSCRIPT_CACHE_WIDTH_TOLERANCE_PX = 8;

export interface TranscriptCachedScrollAnchor {
  readonly atEnd: boolean;
  readonly key?: string;
  readonly memberId?: string;
  readonly turnId?: string;
  readonly offset: number;
  readonly scrollTop?: number;
}

export interface TranscriptSessionCacheEntry {
  readonly measurementsByKey: ReadonlyMap<string, number>;
  readonly viewportWidth: number;
  readonly transcriptResetVersion: number;
  readonly openFolds: ReadonlySet<string>;
  readonly cardForms?: ReadonlyMap<string, SubagentCardForm>;
  readonly scrollAnchor: TranscriptCachedScrollAnchor;
}

const sessionCache = new Map<string, TranscriptSessionCacheEntry>();

registerNavHistoryReset(() => {
  sessionCache.clear();
});

/**
 * Canonical cache key isolating remote spaces, sessions, agents, and timeline
 * views (`'process' | 'message'`).
 */
export function transcriptSessionCacheKey(
  scopeId: string | undefined,
  sessionId: string,
  agentId: string,
  view: TimelineView,
): string {
  return `${scopeId ?? 'local'}\0${sessionId}\0${agentId}\0${view}`;
}

/** Read an entry and promote it to most-recently-used. */
export function getTranscriptSessionCache(key: string): TranscriptSessionCacheEntry | undefined {
  const entry = sessionCache.get(key);
  if (entry === undefined) return undefined;
  sessionCache.delete(key);
  sessionCache.set(key, entry);
  return entry;
}

/** Read an entry without changing LRU recency order. */
export function peekTranscriptSessionCache(key: string): TranscriptSessionCacheEntry | undefined {
  return sessionCache.get(key);
}

/** Store an entry as most-recently-used, evicting the least-recently-used beyond 16. */
export function setTranscriptSessionCache(key: string, entry: TranscriptSessionCacheEntry): void {
  if (sessionCache.has(key)) {
    sessionCache.delete(key);
  }
  sessionCache.set(key, entry);
  while (sessionCache.size > MAX_CACHED_TRANSCRIPT_SESSIONS) {
    const oldestKey = sessionCache.keys().next().value;
    if (oldestKey === undefined) break;
    sessionCache.delete(oldestKey);
  }
}

/**
 * Invalidate only cached row heights (e.g. after a viewport width shift >8px or
 * transcript reset) while preserving `openFolds`, `cardForms`, and `scrollAnchor`.
 */
export function invalidateTranscriptSessionMeasurements(
  key: string,
  nextViewportWidth?: number,
  nextResetVersion?: number,
): void {
  const existing = sessionCache.get(key);
  if (existing === undefined) return;
  const updated: TranscriptSessionCacheEntry = {
    ...existing,
    measurementsByKey: new Map(),
    viewportWidth: nextViewportWidth ?? existing.viewportWidth,
    transcriptResetVersion: nextResetVersion ?? existing.transcriptResetVersion,
  };
  sessionCache.delete(key);
  sessionCache.set(key, updated);
}

export function deleteTranscriptSessionCache(key: string): void {
  sessionCache.delete(key);
}

export function clearTranscriptSessionCache(): void {
  sessionCache.clear();
}

export function getTranscriptSessionCacheSize(): number {
  return sessionCache.size;
}

/**
 * Check whether an entry's cached row heights can be reused at the current
 * viewport width and transcript reset version.
 */
export function isTranscriptMeasurementCacheValid(
  entry: TranscriptSessionCacheEntry | undefined,
  currentViewportWidth: number | undefined,
  currentResetVersion: number,
): entry is TranscriptSessionCacheEntry {
  if (entry === undefined || entry.measurementsByKey.size === 0) return false;
  if (entry.transcriptResetVersion !== currentResetVersion) return false;
  if (
    currentViewportWidth !== undefined &&
    Number.isFinite(currentViewportWidth) &&
    currentViewportWidth > 0 &&
    entry.viewportWidth > 0 &&
    Math.abs(currentViewportWidth - entry.viewportWidth) > TRANSCRIPT_CACHE_WIDTH_TOLERANCE_PX
  ) {
    return false;
  }
  return true;
}

/**
 * Project a key-indexed height map into TanStack Virtual's
 * `initialMeasurementsCache` shape so surviving row keys populate
 * `virtualizer.itemSizeCache` on first render even after prepends or appends.
 */
export function buildInitialMeasurementsCache(
  measurementsByKey: ReadonlyMap<string, number> | undefined,
): VirtualItem[] {
  if (measurementsByKey === undefined || measurementsByKey.size === 0) return [];
  const items: VirtualItem[] = [];
  let index = 0;
  let start = 0;
  for (const [key, size] of measurementsByKey) {
    if (key === '' || !Number.isFinite(size) || size <= 0) continue;
    const end = start + size;
    items.push({ key, index, start, end, size, lane: 0 });
    start = end;
    index += 1;
  }
  return items;
}
