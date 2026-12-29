/// <reference types="node" />

export interface TantivyOpenOptions {
  readonly writerHeapBytes?: number;
  readonly writerThreads?: number;
  readonly mergeThreads?: number;
  readonly readOnly?: boolean;
}

export interface TantivyDocInput {
  readonly docId: string;
  readonly sessionId: string;
  readonly fileKey: string;
  readonly workspaceId: string;
  readonly agentId: string;
  readonly role: 'user' | 'assistant' | 'tool' | 'title';
  readonly sessionTitle: string;
  readonly sessionIdentity: string;
  readonly time: number;
  readonly turn?: number;
  readonly stepId?: string;
  readonly text: string;
}

export interface TantivyHistoryClause {
  readonly text: string;
  readonly weak: boolean;
}

export interface TantivySearchRequest {
  readonly query: string;
  readonly mode: 'terms' | 'literal';
  readonly op: 'AND' | 'OR';
  readonly historyMode?: 'auto' | 'all' | 'any';
  readonly historyClauses?: readonly TantivyHistoryClause[];
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly workspaceId?: string;
  readonly role?: 'user' | 'assistant' | 'tool' | 'title';
  readonly includeToolOutput: boolean;
  readonly startTime?: number;
  readonly endTime?: number;
  readonly sort: 'score' | 'time_desc' | 'time_asc';
  readonly limit: number;
  readonly boundaryScore?: number;
  readonly boundaryTime?: number;
  readonly boundaryDocId?: string;
  readonly legacySkip?: number;
  readonly maxCandidates?: number;
  readonly deadlineMs?: number;
}

export interface TantivySearchHit {
  readonly docId: string;
  readonly sessionId: string;
  readonly workspaceId: string;
  readonly sessionTitle: string;
  readonly sessionIdentity: string;
  readonly agentId: string;
  readonly role: 'user' | 'assistant' | 'tool' | 'title';
  readonly text: string;
  readonly time: number;
  readonly turn?: number;
  readonly stepId?: string;
  readonly score: number;
  readonly anchor?: number;
}

export interface TantivySearchResponse {
  readonly hits: TantivySearchHit[];
  readonly hasMore: boolean;
  readonly incomplete?: 'deadline' | 'candidate_cap';
  readonly elapsedMs: number;
  readonly totalCandidates: number;
}

export interface TantivyStats {
  readonly numDocs: number;
  readonly segmentCount: number;
  readonly storeBytes: number;
}

export interface TantivyCommitStats extends TantivyStats {
  readonly opstamp: number;
}

export interface TantivyIndexHandle {
  acquireWriter(): Promise<boolean>;
  upsertBatch(docs: readonly TantivyDocInput[]): Promise<number>;
  deleteBySession(sessionId: string): Promise<void>;
  deleteByFileKey(fileKey: string): Promise<void>;
  deleteByDocId(docId: string): Promise<void>;
  commit(payload?: string): Promise<TantivyCommitStats>;
  rollback(): Promise<number>;
  commitPayload(): Promise<string | null>;
  reload(): Promise<TantivyStats>;
  clearAll(payload?: string): Promise<void>;
  stats(): Promise<TantivyStats>;
  search(request: TantivySearchRequest): Promise<TantivySearchResponse>;
  close(): Promise<void>;
}

export function prebuildPath(): string;
export function isAvailable(): boolean;
export function loadError(): string | null;
export function openIndex(dir: string, options?: TantivyOpenOptions): Promise<TantivyIndexHandle>;
