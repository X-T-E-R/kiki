import type { GlobalSearchIncomplete, GlobalSearchUnavailableReason } from './contract';
import type { MatchedRow, NormalizedQuery, SearchBudgets } from './match';

export interface SearchSessionInput {
  readonly id: string;
  readonly workspaceId: string;
  readonly dir: string;
  readonly updatedAt: number;
  readonly title?: string;
}

export interface SearchIndexResult {
  readonly rows: MatchedRow[];
  readonly hasMore: boolean;
  readonly pageToken?: string;
  readonly incomplete?: GlobalSearchIncomplete;
}

export interface SearchSyncStatus {
  readonly state: 'ready' | 'wal_stuck';
  readonly walBytes?: number;
  readonly peakWalBytes?: number;
  readonly wireBytesRead: number;
  readonly wireFilesRead: number;
  readonly hasQuarantinedFiles?: boolean;
  readonly indexedSessions?: number;
  readonly documents?: number;
}

export interface SearchHostSnapshot {
  readonly state: 'building' | 'ready' | 'readonly' | 'unavailable';
  readonly reason?: GlobalSearchUnavailableReason;
  readonly degraded?: string;
  readonly stale: boolean;
  readonly indexedSessions: number;
  readonly totalSessions: number;
  readonly documents: number;
  readonly retryAfterMs?: number;
  readonly indexerTerminal?: boolean;
  readonly indexerPid?: number;
  readonly indexerRss?: number;
  readonly indexerHeapLimit?: number;
  readonly dbBytes?: number;
  readonly filesPending?: number;
  readonly lastBatchMs?: number;
  readonly indexerStatus?: SearchSyncStatus;
  readonly inflight?: string;
  readonly pendingSessions: number;
  readonly queryWorkers?: number;
  readonly watchdogTimeouts?: number;
}

export interface SearchHostResult extends SearchIndexResult {
  readonly stale: boolean;
}

export interface SearchHost {
  snapshot(): SearchHostSnapshot;
  open(): Promise<void>;
  sync(sessions: readonly SearchSessionInput[]): void;
  syncSession(session: SearchSessionInput): void;
  retireSession(sessionId: string): void;
  invalidateQueryCache(): void;
  reindex(sessions: readonly SearchSessionInput[]): Promise<{ sessions: number; documents: number }>;
  retryIndexer(): void;
  search(query: NormalizedQuery, pageToken?: string, budgets?: SearchBudgets, signal?: AbortSignal): Promise<SearchHostResult>;
  close(): Promise<void>;
}
