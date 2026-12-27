import type {
  ColumnBounds,
  IndexDef,
  QueryFilter,
  SidebarCompoundPageQuery,
  SidebarGroupMembersQuery,
  SidebarResolveUnitsQuery,
  SortDir,
  StagedWrite,
  WriteCondition,
  WriteOp,
} from '../../interface/queryStore.ts';

export interface ReadQuery {
  readonly collection: string;
  readonly filter?: QueryFilter;
  readonly column?: { readonly name: string; readonly bounds: ColumnBounds };
  readonly sort?: { readonly field: string; readonly dir: SortDir };
  readonly columnOrder?: SortDir;
  readonly limit?: number;
  readonly cursor?: string;
}

export type StoreOperation =
  | { readonly type: 'get'; readonly collection: string; readonly keys: readonly string[]; readonly priority?: boolean }
  | { readonly type: 'batch'; readonly ops: readonly WriteOp[]; readonly conditions?: readonly WriteCondition[]; readonly staged?: StagedWrite }
  | { readonly type: 'query'; readonly query: ReadQuery }
  | { readonly type: 'sidebarPage'; readonly query: SidebarCompoundPageQuery }
  | { readonly type: 'sidebarGroupMembers'; readonly query: SidebarGroupMembersQuery }
  | { readonly type: 'sidebarResolveUnits'; readonly query: SidebarResolveUnitsQuery }
  | { readonly type: 'keys'; readonly collection: string }
  | { readonly type: 'drop'; readonly collection: string }
  | { readonly type: 'index'; readonly collection: string; readonly definition: IndexDef }
  | { readonly type: 'close' };

export interface StoreRequest {
  readonly id: number;
  readonly operation: StoreOperation;
  readonly cancellation?: SharedArrayBuffer;
}

export interface StoreTiming {
  readonly waitMs: number;
  readonly execMs: number;
}

export type StoreResponse =
  | { readonly id: number; readonly result: unknown; readonly timing?: StoreTiming }
  | { readonly id: number; readonly error: { readonly message: string; readonly code?: string; readonly errcode?: number; readonly committed?: boolean }; readonly timing?: StoreTiming };

export type QueryStoreCollectionCategory =
  | 'checkpoint'
  | 'staging'
  | 'transcript_projection'
  | 'message_spill'
  | 'session'
  | 'sidebar'
  | 'session_index'
  | 'other'
  | 'mixed'
  | 'none';

export function queryStoreCollectionCategory(collection: string): QueryStoreCollectionCategory {
  if (collection === '__checkpoint__') return 'checkpoint';
  if (collection === '__transcript_projection_checkpoint__') return 'transcript_projection';
  if (collection === '__message_history_spill__') return 'message_spill';
  if (collection === '__query_staging_v1__' || collection.includes(':stage:')) return 'staging';
  if (collection.startsWith('session:v')) return 'session';
  if (collection.startsWith('sidebarUnit:')) return 'sidebar';
  if (collection.startsWith('sessionCounters:') || collection.startsWith('sessionSources:') || collection.startsWith('sessionWorkspaceSources:')) return 'session_index';
  return 'other';
}

export function queryStoreOperationCollectionCategory(operation: StoreOperation): QueryStoreCollectionCategory {
  if (operation.type === 'close') return 'none';
  if (operation.type === 'sidebarPage' || operation.type === 'sidebarGroupMembers' || operation.type === 'sidebarResolveUnits') return 'sidebar';
  if (operation.type === 'batch') {
    const collections = [
      ...operation.ops.map((op) => op.collection),
      ...(operation.conditions ?? []).map((condition) => condition.collection),
      ...(operation.staged === undefined ? [] : [operation.staged.source, operation.staged.collection]),
    ];
    if (collections.length === 0) return 'none';
    const categories = new Set(collections.map(queryStoreCollectionCategory));
    return categories.size === 1 ? [...categories][0]! : 'mixed';
  }
  if (operation.type === 'query') return queryStoreCollectionCategory(operation.query.collection);
  return queryStoreCollectionCategory(operation.collection);
}

let entry: string | undefined;
export function configureQueryStoreWorkerRuntime(path: string): void { entry = path; }
export function queryStoreWorkerEntry(): string | undefined { return entry; }
