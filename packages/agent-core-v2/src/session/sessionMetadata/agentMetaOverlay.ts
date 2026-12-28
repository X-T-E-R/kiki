import { createHash } from 'node:crypto';

import type { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import type { IFileSystemStorageService } from '#/persistence/interface/storage';
import type { AgentMeta, SessionMeta } from './sessionMetadata';

/** Relative atomic document key for the lightweight per-agent overlay index. */
export const AGENT_META_OVERLAY_INDEX_KEY = 'agent-meta/index.json';

const AGENT_META_ROW_PREFIX = 'agent-meta/rows/';
const AGENT_META_ROW_RE = /^agent-meta\/rows\/[a-f0-9]{32}\.json$/;
const OVERLAY_READ_CONCURRENCY = 16;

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

/** Deterministic, cross-platform-safe document key for one agent's overlay row. */
export function agentMetaOverlayRowKey(agentId: string): string {
  const hash = createHash('sha256').update(agentId).digest('hex').slice(0, 32);
  return `${AGENT_META_ROW_PREFIX}${hash}.json`;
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
  if (typeof candidate['revision'] !== 'number' || candidate['revision'] < expectedRevision) return false;
  const meta = candidate['meta'];
  return meta !== null && typeof meta === 'object' && !Array.isArray(meta);
}

/** Result of merging `agent-meta/index.json` and active overlay rows onto a base `SessionMeta`. */
export interface MergedAgentMetaOverlay {
  readonly meta: SessionMeta;
  readonly index: AgentMetaOverlayIndex | undefined;
  readonly revision: number;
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
export async function mergeAgentMetaOverlay(
  store: Pick<IAtomicDocumentStore, 'get'>,
  scope: string,
  base: SessionMeta,
  storage?: Pick<IFileSystemStorageService, 'stat' | 'size'>,
): Promise<MergedAgentMetaOverlay> {
  if (!canHaveAgentMetaOverlay(base)) {
    return { meta: base, index: undefined, revision: 0 };
  }
  const baseWithOverlay = base as BaseSessionMetaWithOverlay;
  const compactedRevision =
    typeof baseWithOverlay.agentOverlayCompactedRevision === 'number' &&
    Number.isSafeInteger(baseWithOverlay.agentOverlayCompactedRevision) &&
    baseWithOverlay.agentOverlayCompactedRevision >= 0
      ? baseWithOverlay.agentOverlayCompactedRevision
      : 0;
  if (storage !== undefined) {
    const exists = storage.stat !== undefined
      ? (await storage.stat(scope, AGENT_META_OVERLAY_INDEX_KEY)) !== undefined
      : (await storage.size(scope, AGENT_META_OVERLAY_INDEX_KEY)) !== undefined;
    if (!exists) {
      return { meta: base, index: undefined, revision: compactedRevision };
    }
  }
  const rawIndex = await store.get<AgentMetaOverlayIndex>(scope, AGENT_META_OVERLAY_INDEX_KEY);
  if (!isValidAgentMetaOverlayIndex(rawIndex) || rawIndex.revision <= compactedRevision) {
    return { meta: base, index: undefined, revision: compactedRevision };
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
      meta: base,
      index: rawIndex,
      revision: Math.max(compactedRevision, rawIndex.revision),
    };
  }
  const mergedAgents: Record<string, AgentMeta> = { ...base.agents };
  let changed = false;
  const toRead: Array<readonly [string, AgentMetaOverlayEntry]> = [];
  for (const [agentId, entry] of activeEntries) {
    if (entry.deleted === true) {
      if (Object.hasOwn(mergedAgents, agentId)) {
        delete mergedAgents[agentId];
        changed = true;
      }
      continue;
    }
    if (isValidAgentMetaOverlayRowKey(entry.docKey)) {
      toRead.push([agentId, entry]);
    }
  }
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
      if (isValidRowDocument(row, agentId, entry.revision)) {
        mergedAgents[agentId] = row.meta;
        changed = true;
      }
    }
  }
  const nextUpdatedAt =
    typeof rawIndex.updatedAt === 'number' && Number.isFinite(rawIndex.updatedAt) && rawIndex.updatedAt > base.updatedAt
      ? rawIndex.updatedAt
      : base.updatedAt;
  if (!changed && nextUpdatedAt === base.updatedAt) {
    return {
      meta: base,
      index: rawIndex,
      revision: Math.max(compactedRevision, rawIndex.revision),
    };
  }
  return {
    meta: { ...base, agents: mergedAgents, updatedAt: nextUpdatedAt },
    index: rawIndex,
    revision: Math.max(compactedRevision, rawIndex.revision),
  };
}

/** Reads `state.json` and merges any active per-agent overlay entries on top. */
export async function readSessionMetaWithOverlay(
  store: Pick<IAtomicDocumentStore, 'get'>,
  scope: string,
  metaKey = 'state.json',
): Promise<SessionMeta | undefined> {
  const base = await store.get<SessionMeta>(scope, metaKey);
  if (base === undefined) return undefined;
  return (await mergeAgentMetaOverlay(store, scope, base)).meta;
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
  const rawIndex = await store.get<AgentMetaOverlayIndex>(scope, AGENT_META_OVERLAY_INDEX_KEY).catch(() => undefined);
  if (!isValidAgentMetaOverlayIndex(rawIndex) || rawIndex.revision <= compactedRevision) {
    return ids;
  }
  for (const [agentId, entry] of Object.entries(rawIndex.entries)) {
    if (entry === null || typeof entry !== 'object' || typeof entry.revision !== 'number' || entry.revision <= compactedRevision) {
      continue;
    }
    if (entry.deleted === true) ids.delete(agentId);
    else ids.add(agentId);
  }
  return ids;
}
