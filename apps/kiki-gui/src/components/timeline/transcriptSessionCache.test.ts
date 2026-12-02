import { afterEach, describe, expect, it } from 'vitest';
import { Virtualizer } from '@tanstack/react-virtual';

import {
  buildInitialMeasurementsCache,
  clearTranscriptSessionCache,
  getTranscriptSessionCache,
  getTranscriptSessionCacheSize,
  invalidateTranscriptSessionMeasurements,
  isTranscriptMeasurementCacheValid,
  MAX_CACHED_TRANSCRIPT_SESSIONS,
  peekTranscriptSessionCache,
  setTranscriptSessionCache,
  TRANSCRIPT_CACHE_WIDTH_TOLERANCE_PX,
  transcriptSessionCacheKey,
  type TranscriptSessionCacheEntry,
} from './transcriptSessionCache';

function makeEntry(overrides: Partial<TranscriptSessionCacheEntry> = {}): TranscriptSessionCacheEntry {
  return {
    measurementsByKey: new Map([
      ['row-1', 64],
      ['row-2', 240],
    ]),
    viewportWidth: 900,
    transcriptResetVersion: 1,
    openFolds: new Set(['fold-1']),
    scrollAnchor: {
      atEnd: false,
      key: 'row-2',
      memberId: 'row-2',
      turnId: 't2',
      offset: 14,
      scrollTop: 512,
    },
    ...overrides,
  };
}

afterEach(() => {
  clearTranscriptSessionCache();
});

describe('transcriptSessionCache', () => {
  it('scopes keys uniquely across scopeId, sessionId, agentId, and view', () => {
    const localProcess = transcriptSessionCacheKey(undefined, 's1', 'main', 'process');
    const explicitLocalProcess = transcriptSessionCacheKey('local', 's1', 'main', 'process');
    const remoteProcess = transcriptSessionCacheKey('remote:mac', 's1', 'main', 'process');
    const localMessage = transcriptSessionCacheKey('local', 's1', 'main', 'message');
    const childProcess = transcriptSessionCacheKey('local', 's1', 'sub-1', 'process');

    expect(localProcess).toBe(explicitLocalProcess);
    expect(new Set([localProcess, remoteProcess, localMessage, childProcess]).size).toBe(4);
  });

  it('enforces 16-session true LRU eviction and promotes on get and set', () => {
    for (let i = 1; i <= MAX_CACHED_TRANSCRIPT_SESSIONS; i += 1) {
      setTranscriptSessionCache(
        transcriptSessionCacheKey('local', `s${i}`, 'main', 'process'),
        makeEntry({ scrollAnchor: { atEnd: false, key: `r-${i}`, offset: i } }),
      );
    }
    expect(getTranscriptSessionCacheSize()).toBe(16);

    // Promote s1 via get so s2 becomes the least recently used entry.
    const promoted = getTranscriptSessionCache(transcriptSessionCacheKey('local', 's1', 'main', 'process'));
    expect(promoted?.scrollAnchor.key).toBe('r-1');

    // Inserting 17th entry evicts s2, NOT s1.
    setTranscriptSessionCache(
      transcriptSessionCacheKey('local', 's17', 'main', 'process'),
      makeEntry({ scrollAnchor: { atEnd: false, key: 'r-17', offset: 17 } }),
    );
    expect(getTranscriptSessionCacheSize()).toBe(16);
    expect(peekTranscriptSessionCache(transcriptSessionCacheKey('local', 's2', 'main', 'process'))).toBeUndefined();
    expect(peekTranscriptSessionCache(transcriptSessionCacheKey('local', 's1', 'main', 'process'))).toBeDefined();
    expect(peekTranscriptSessionCache(transcriptSessionCacheKey('local', 's17', 'main', 'process'))).toBeDefined();

    // Updating s3 via set promotes it so s4 becomes LRU and gets evicted by s18.
    setTranscriptSessionCache(
      transcriptSessionCacheKey('local', 's3', 'main', 'process'),
      makeEntry({ scrollAnchor: { atEnd: false, key: 'r-3-updated', offset: 30 } }),
    );
    setTranscriptSessionCache(
      transcriptSessionCacheKey('local', 's18', 'main', 'process'),
      makeEntry({ scrollAnchor: { atEnd: false, key: 'r-18', offset: 18 } }),
    );
    expect(peekTranscriptSessionCache(transcriptSessionCacheKey('local', 's4', 'main', 'process'))).toBeUndefined();
    expect(peekTranscriptSessionCache(transcriptSessionCacheKey('local', 's3', 'main', 'process'))?.scrollAnchor.key).toBe('r-3-updated');
  });

  it('guards measurements by width tolerance (±8px) and transcriptResetVersion while preserving openFolds and scrollAnchor on invalidation', () => {
    const key = transcriptSessionCacheKey('local', 's-guard', 'main', 'process');
    const entry = makeEntry({ viewportWidth: 900, transcriptResetVersion: 3 });
    setTranscriptSessionCache(key, entry);

    expect(isTranscriptMeasurementCacheValid(entry, 900, 3)).toBe(true);
    expect(isTranscriptMeasurementCacheValid(entry, 900 + TRANSCRIPT_CACHE_WIDTH_TOLERANCE_PX, 3)).toBe(true);
    expect(isTranscriptMeasurementCacheValid(entry, 900 - TRANSCRIPT_CACHE_WIDTH_TOLERANCE_PX, 3)).toBe(true);
    expect(isTranscriptMeasurementCacheValid(entry, 900 + TRANSCRIPT_CACHE_WIDTH_TOLERANCE_PX + 1, 3)).toBe(false);
    expect(isTranscriptMeasurementCacheValid(entry, 900, 4)).toBe(false);

    invalidateTranscriptSessionMeasurements(key, 640, 3);
    const updated = peekTranscriptSessionCache(key)!;
    expect(updated.measurementsByKey.size).toBe(0);
    expect(updated.viewportWidth).toBe(640);
    expect(updated.openFolds.has('fold-1')).toBe(true);
    expect(updated.scrollAnchor.key).toBe('row-2');
    expect(updated.scrollAnchor.offset).toBe(14);
  });

  it('preserves exact cached row heights by key across prepends and appends when seeding TanStack Virtualizer', () => {
    const cachedHeights = new Map<string, number>([
      ['msg-a', 78],
      ['msg-b', 312],
      ['msg-c', 54],
    ]);
    // Simulate 2 prepended older rows + 1 appended new row around the 3 cached keys.
    const keys = ['old-1', 'old-2', 'msg-a', 'msg-b', 'msg-c', 'new-1'];
    const fallbackEstimates = new Map<string, number>([
      ['old-1', 48],
      ['old-2', 96],
      ['new-1', 64],
    ]);
    const virtualizer = new Virtualizer<HTMLDivElement, HTMLDivElement>({
      count: keys.length,
      getScrollElement: () => null,
      estimateSize: (index) => fallbackEstimates.get(keys[index]!) ?? 120,
      getItemKey: (index) => keys[index]!,
      initialMeasurementsCache: buildInitialMeasurementsCache(cachedHeights),
      observeElementRect: () => undefined,
      observeElementOffset: () => undefined,
      scrollToFn: () => undefined,
      gap: 16,
    });

    virtualizer.getTotalSize();
    const measurements = virtualizer.measurementsCache;
    expect(measurements.map((item) => [item.key, item.size])).toEqual([
      ['old-1', 48],
      ['old-2', 96],
      ['msg-a', 78],
      ['msg-b', 312],
      ['msg-c', 54],
      ['new-1', 64],
    ]);
    // Cached keys are already registered in itemSizeCache (not first-measure estimates).
    expect(virtualizer.itemSizeCache.get('msg-a')).toBe(78);
    expect(virtualizer.itemSizeCache.get('msg-b')).toBe(312);
    expect(virtualizer.itemSizeCache.get('msg-c')).toBe(54);
    expect(virtualizer.itemSizeCache.has('old-1')).toBe(false);
    expect(virtualizer.itemSizeCache.has('new-1')).toBe(false);
  });
});
