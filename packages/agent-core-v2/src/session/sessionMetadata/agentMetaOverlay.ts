import { createHash } from 'node:crypto';

import { Error2, ErrorCodes } from '#/errors';
import type { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import type { IFileSystemStorageService } from '#/persistence/interface/storage';
import type { AgentMeta, SessionMeta } from './sessionMetadata';

/** Relative atomic document key for the lightweight per-agent overlay index. */
export const AGENT_META_OVERLAY_INDEX_KEY = 'agent-meta/index.json';

const AGENT_META_ROW_PREFIX = 'agent-meta/rows/';
const AGENT_META_ROW_RE = /^agent-meta\/rows\/[a-f0-9]{32}(?:-r\d+)?\.json$/;
const OVERLAY_READ_CONCURRENCY = 16;
const MAX_OVERLAY_READ_RETRIES = 2;
const META_KEY = 'state.json';

/** Minimum total agent count before single-agent mutations write to the O(1) overlay instead of rewriting `state.json`. */
export const AGENT_META_OVERLAY_THRESHOLD = 32;

/** Maximum dirty overlay rows before compacting back into `state.json` on the next full write. */
export const AGENT_META_OVERLAY_COMPACT_LIMIT = 256;

/** Single entry inside `agent-meta/index.json`. */
export interface AgentMetaOverlayEntry {
  readonly docKey: string;
  readonly revision: number;
  readonly deleted?: true;
}

/** Lightweight atomic index tracking per-agent mutations layered over `state.json`. */
export interface AgentMetaOverlayIndex {
  readonly version: 1;
  readonly revision: number;
  readonly baseCompactedRevision?: number;
  readonly updatedAt?: number;
  readonly entries: Readonly<Record<string, AgentMetaOverlayEntry>>;
}

/** Per-agent sidecar row stored in `agent-meta/rows/<hash>.json`. */
export interface AgentMetaOverlayRowDocument {
  readonly version: 1;
  readonly agentId: string;
  readonly revision: number;
  readonly meta: AgentMeta;
}

/** Optional internal field stamped onto `state.json` when an overlay has been compacted into the base document. */
export type BaseSessionMetaWithOverlay = SessionMeta & {
  readonly agentOverlayCompactedRevision?: number;
};

/** Deterministic, immutable revision-versioned document key for one agent's overlay row. */
export function agentMetaOverlayRowKey(agentId: string, revision: number): string {
  const hash = createHash('sha256').update(agentId).digest('hex').slice(0, 32);
  return `${AGENT_META_ROW_PREFIX}${hash}-r${revision}.json`;
}

/** Validates an overlay row document key. */
export function isValidAgentMetaOverlayRowKey(value: unknown): value is string {
  return typeof value === 'string' && AGENT_META_ROW_RE.test(value);
}

/** Validates a loaded `agent-meta/index.json` document. */
export function isValidAgentMetaOverlayIndex(value: unknown): value is AgentMetaOverlayIndex {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate['version'] !== 1) return false;
  if (typeof candidate['revision'] !== 'number' || !Number.isSafeInteger(candidate['revision']) || candidate['revision'] < 0) {
    return false;
  }
  const baseCompacted = candidate['baseCompactedRevision'];
  if (
    baseCompacted !== undefined &&
    (typeof baseCompacted !== 'number' || !Number.isSafeInteger(baseCompacted) || baseCompacted < 0)
  ) {
    return false;
  }
  const entries = candidate['entries'];
  if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) return false;
  return true;
}

function isValidRowDocument(
  value: unknown,
  expectedAgentId: string,
  expectedRevision: number,
): value is AgentMetaOverlayRowDocument {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate['version'] !== 1) return false;
  if (candidate['agentId'] !== expectedAgentId) return false;
  if (candidate['revision'] !== expectedRevision) return false;
  const meta = candidate['meta'];
  return meta !== null && typeof meta === 'object' && !Array.isArray(meta);
}

/** Result of merging `agent-meta/index.json` and active overlay rows onto a base `SessionMeta`. */
export interface MergedAgentMetaOverlay<T = SessionMeta> {
  readonly meta: T;
  readonly index: AgentMetaOverlayIndex | undefined;
  readonly revision: number;
  readonly overlayRowBytes: number;
}

/** Returns true when a session's `state.json` is large enough or previously compacted to carry an active overlay. */
export function canHaveAgentMetaOverlay(base: {
  readonly agents?: Record<string, unknown>;
  readonly agentOverlayCompactedRevision?: unknown;
}): boolean {
  if (typeof base.agentOverlayCompactedRevision === 'number') return true;
  if (base.agents === undefined) return false;
  let count = 0;
  for (const _ in base.agents) {
    count += 1;
    if (count >= AGENT_META_OVERLAY_THRESHOLD) return true;
  }
  return false;
}

/** Reads `agent-meta/index.json` and merges every entry newer than `base.agentOverlayCompactedRevision` onto `base`. */
export async function mergeAgentMetaOverlay<T extends { readonly agents?: Record<string, AgentMeta>; readonly updatedAt?: number }>(
  store: Pick<IAtomicDocumentStore, 'get'>,
  scope: string,
  base: T,
  storage?: Pick<IFileSystemStorageService, 'stat' | 'size'>,
): Promise<MergedAgentMetaOverlay<T>> {
  let currentBase = base;
  for (let attempt = 0; attempt <= MAX_OVERLAY_READ_RETRIES; attempt += 1) {
    if (!canHaveAgentMetaOverlay(currentBase as { readonly agents?: Record<string, unknown>; readonly agentOverlayCompactedRevision?: unknown })) {
      return { meta: currentBase, index: undefined, revision: 0, overlayRowBytes: 0 };
    }
    const baseWithOverlay = currentBase as T & { readonly agentOverlayCompactedRevision?: number };
    const compactedRevision =
      typeof baseWithOverlay.agentOverlayCompactedRevision === 'number' &&
      Number.isSafeInteger(baseWithOverlay.agentOverlayCompactedRevision) &&
      baseWithOverlay.agentOverlayCompactedRevision >= 0
        ? baseWithOverlay.agentOverlayCompactedRevision
        : 0;
    if (attempt === 0 && storage !== undefined) {
      const exists = storage.stat !== undefined
        ? (await storage.stat(scope, AGENT_META_OVERLAY_INDEX_KEY)) !== undefined
        : (await storage.size(scope, AGENT_META_OVERLAY_INDEX_KEY)) !== undefined;
      if (!exists) {
        return { meta: currentBase, index: undefined, revision: compactedRevision, overlayRowBytes: 0 };
      }
    }
    const rawIndex = await store.get<AgentMetaOverlayIndex>(scope, AGENT_META_OVERLAY_INDEX_KEY);
    if (rawIndex === undefined) {
      return { meta: currentBase, index: undefined, revision: compactedRevision, overlayRowBytes: 0 };
    }
    if (!isValidAgentMetaOverlayIndex(rawIndex)) {
      throw new Error2(ErrorCodes.STORAGE_DECODE_FAILED, `Invalid agent metadata overlay index in "${scope}".`);
    }
    if (rawIndex.revision <= compactedRevision) {
      return { meta: currentBase, index: undefined, revision: compactedRevision, overlayRowBytes: 0 };
    }
    if (
      typeof rawIndex.baseCompactedRevision === 'number' &&
      rawIndex.baseCompactedRevision > compactedRevision
    ) {
      if (attempt < MAX_OVERLAY_READ_RETRIES) {
        const latestBase = await store.get<T>(scope, META_KEY);
        if (latestBase !== undefined) {
          currentBase = latestBase;
          continue;
        }
      }
      throw new Error2(
        ErrorCodes.STORAGE_DECODE_FAILED,
        `Stale base session metadata for overlay index in "${scope}".`,
      );
    }
    const activeEntries = Object.entries(rawIndex.entries).filter(
      ([, entry]) =>
        entry !== null &&
        typeof entry === 'object' &&
        typeof entry.revision === 'number' &&
        entry.revision > compactedRevision,
    );
    if (activeEntries.length === 0) {
      return {
        meta: currentBase,
        index: rawIndex,
        revision: Math.max(compactedRevision, rawIndex.revision),
        overlayRowBytes: 0,
      };
    }
    const mergedAgents: Record<string, AgentMeta> = { ...currentBase.agents };
    let changed = false;
    let overlayRowBytes = 0;
    const toRead: Array<readonly [string, AgentMetaOverlayEntry]> = [];
    for (const [agentId, entry] of activeEntries) {
      if (entry.deleted === true) {
        if (Object.hasOwn(mergedAgents, agentId)) {
          delete mergedAgents[agentId];
          changed = true;
        }
        continue;
      }
      if (!isValidAgentMetaOverlayRowKey(entry.docKey)) {
        throw new Error2(
          ErrorCodes.STORAGE_DECODE_FAILED,
          `Invalid agent metadata overlay row key for "${agentId}" in "${scope}".`,
        );
      }
      toRead.push([agentId, entry]);
    }
    let superseded = false;
    for (let offset = 0; offset < toRead.length; offset += OVERLAY_READ_CONCURRENCY) {
      const slice = toRead.slice(offset, offset + OVERLAY_READ_CONCURRENCY);
      const loaded = await Promise.all(
        slice.map(async ([agentId, entry]) => ({
          agentId,
          entry,
          row: await store.get<AgentMetaOverlayRowDocument>(scope, entry.docKey),
        })),
      );
      for (const { agentId, entry, row } of loaded) {
        if (row === undefined) {
          if (attempt < MAX_OVERLAY_READ_RETRIES) {
            const latestIndex = await store.get<AgentMetaOverlayIndex>(scope, AGENT_META_OVERLAY_INDEX_KEY);
            const indexChanged =
              latestIndex === undefined ||
              (isValidAgentMetaOverlayIndex(latestIndex) &&
                (latestIndex.revision !== rawIndex.revision || latestIndex.entries[agentId]?.docKey !== entry.docKey));
            if (indexChanged) {
              const latestBase = await store.get<T>(scope, META_KEY);
              if (latestBase !== undefined) {
                currentBase = latestBase;
                superseded = true;
                break;
              }
            }
          }
          throw new Error2(
            ErrorCodes.STORAGE_DECODE_FAILED,
            `Missing or inconsistent agent metadata overlay row "${entry.docKey}" for "${agentId}" in "${scope}".`,
          );
        }
        if (!isValidRowDocument(row, agentId, entry.revision)) {
          throw new Error2(
            ErrorCodes.STORAGE_DECODE_FAILED,
            `Missing or inconsistent agent metadata overlay row "${entry.docKey}" for "${agentId}" in "${scope}".`,
          );
        }
        overlayRowBytes += Buffer.byteLength(JSON.stringify(row), 'utf8');
        mergedAgents[agentId] = row.meta;
        changed = true;
      }
      if (superseded) break;
    }
    if (superseded) continue;
    const baseUpdatedAt = typeof currentBase.updatedAt === 'number' ? currentBase.updatedAt : 0;
    const nextUpdatedAt =
      typeof rawIndex.updatedAt === 'number' && Number.isFinite(rawIndex.updatedAt) && rawIndex.updatedAt > baseUpdatedAt
        ? rawIndex.updatedAt
        : currentBase.updatedAt;
    if (!changed && nextUpdatedAt === currentBase.updatedAt) {
      return {
        meta: currentBase,
        index: rawIndex,
        revision: Math.max(compactedRevision, rawIndex.revision),
        overlayRowBytes,
      };
    }
    return {
      meta: { ...currentBase, agents: mergedAgents, updatedAt: nextUpdatedAt },
      index: rawIndex,
      revision: Math.max(compactedRevision, rawIndex.revision),
      overlayRowBytes,
    };
  }
  throw new Error2(ErrorCodes.STORAGE_DECODE_FAILED, `Agent metadata overlay in "${scope}" changed concurrently across retries.`);
}

/** Lists effective agent IDs from `state.json` merged with `agent-meta/index.json` without reading row bodies. */
export async function mergeOverlayAgentIds(
  store: Pick<IAtomicDocumentStore, 'get'>,
  scope: string,
  base: { readonly agents?: Record<string, unknown>; readonly agentOverlayCompactedRevision?: unknown },
): Promise<Set<string>> {
  const ids = new Set<string>(Object.keys(base.agents ?? {}));
  if (!canHaveAgentMetaOverlay(base)) return ids;
  const compactedRevision =
    typeof base.agentOverlayCompactedRevision === 'number' && Number.isSafeInteger(base.agentOverlayCompactedRevision)
      ? base.agentOverlayCompactedRevision
      : 0;
  const rawIndex = await store.get<AgentMetaOverlayIndex>(scope, AGENT_META_OVERLAY_INDEX_KEY);
  if (rawIndex === undefined) return ids;
  if (!isValidAgentMetaOverlayIndex(rawIndex)) {
    throw new Error2(ErrorCodes.STORAGE_DECODE_FAILED, `Invalid agent metadata overlay index in "${scope}".`);
  }
  if (rawIndex.revision <= compactedRevision) {
    return ids;
  }
  let effectiveCompactedRevision = compactedRevision;
  if (
    typeof rawIndex.baseCompactedRevision === 'number' &&
    rawIndex.baseCompactedRevision > effectiveCompactedRevision
  ) {
    const latestBase = await store.get<{ readonly agents?: Record<string, unknown>; readonly agentOverlayCompactedRevision?: unknown }>(
      scope,
      META_KEY,
    );
    if (latestBase !== undefined) {
      ids.clear();
      for (const id of Object.keys(latestBase.agents ?? {})) ids.add(id);
      effectiveCompactedRevision =
        typeof latestBase.agentOverlayCompactedRevision === 'number' &&
        Number.isSafeInteger(latestBase.agentOverlayCompactedRevision)
          ? latestBase.agentOverlayCompactedRevision
          : 0;
      if (rawIndex.revision <= effectiveCompactedRevision) {
        return ids;
      }
    }
  }
  for (const [agentId, entry] of Object.entries(rawIndex.entries)) {
    if (entry === null || typeof entry !== 'object' || typeof entry.revision !== 'number' || entry.revision <= effectiveCompactedRevision) {
      continue;
    }
    if (entry.deleted === true) ids.delete(agentId);
    else ids.add(agentId);
  }
  return ids;
}
