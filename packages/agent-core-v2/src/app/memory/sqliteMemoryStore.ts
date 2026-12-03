import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { createDecorator } from '#/_base/di/instantiation';
import { Disposable } from '#/_base/di/lifecycle';
import { Emitter } from '#/_base/event';
import { registerScopedService, ScopeActivation } from '#/_base/di/scope';
import { LifecycleScope } from '#/app/scopes';
import { IMemoryPersistence, type MemoryCommit, type MemoryObjectEdit, type MemoryReadView, type MemoryProvenance } from '#/persistence/interface/memoryPersistence';
import { IMemoryScopes, type MemoryScope } from './memoryScopes';
import { decodeMemoryEntry, importedMemoryId, type IMemoryStore, type MemoryEntry, type MemoryJournalRecord, type MemoryMutation, type MemoryPutResult, type MemoryStoreChange, type MemoryWriter, type MemoryQuery, type MemoryQueryPage, type MemoryLorebookEntry, type MemorySource, type MemoryStatus } from './memoryStore';
import { MemoryDomainError, memoryApplicability, normalizeMemoryBasis, normalizeMemoryHostApplicability, normalizeMemoryValidity, normalizeOriginHostId } from './memoryMetadata';
import { isMemoryVisibleOnHost, resolveMemoryHostId } from './projectIdentityBindings';
import { memoryQueryCursor, memoryQueryRequest } from './memoryQuery';
import { buildMemoryRecallIndex, rankMemoryRecall, rankMemoryRecallIndexed, type MemoryRecallEntry, type MemoryRecallIndex } from './memoryRecall';
import { redactMemorySecrets } from './memorySafety';
import { memorySourceUnitId } from './memorySourceIdentity';

export interface MemorySourceUnit {
  readonly id: string;
  readonly payload: string;
  readonly locator?: string;
  readonly origin: 'owner' | 'agent' | 'untrusted' | 'system';
  readonly sessionKind?: 'interactive' | 'background';
  readonly aliases?: readonly string[];
  readonly signatures?: readonly string[];
}
export function memoryIngestSourceIds(base: string, unit: MemorySourceUnit): readonly string[] {
  return [...new Set([JSON.stringify([base, unit.id]), ...(unit.aliases ?? []), ...(unit.id.startsWith('source-unit:') ? [unit.id] : [])])];
}
export interface MemoryIngestCandidate {
  readonly mutation: Omit<MemoryMutation, 'action' | 'id' | 'expectedRevision'> | (MemoryMutation & { readonly action: 'update' });
  readonly unit: MemorySourceUnit;
}
export interface MemoryForgetTarget {
  readonly id: string;
  readonly expectedRevision: string;
  readonly entry: MemoryEntry | null;
}
export interface MemoryForgetPreview {
  readonly generation: number;
  readonly targets: readonly MemoryForgetTarget[];
}
export interface ISqliteMemoryStore extends IMemoryStore {
  checkpoint(): Promise<string>;
  snapshot(scopes: readonly MemoryScope[], options?: { readonly statuses?: readonly MemoryStatus[]; readonly hostId?: string; readonly readOnly?: boolean }): Promise<import('./memoryStore').MemoryStoreSnapshot>;
  getRevision(scope: MemoryScope, id: string, revision: string): Promise<MemoryEntry | undefined>;
  provenance(scope: MemoryScope, id: string): Promise<MemoryProvenance>;
  ingest(candidate: MemoryIngestCandidate): Promise<MemoryPutResult>;
  previewForget(scope: MemoryScope, ids: readonly string[]): Promise<MemoryForgetPreview>;
  forget(scope: MemoryScope, targets: readonly { readonly id: string; readonly expectedRevision: string }[], operationId: string): Promise<void>;
}
export const ISqliteMemoryStore = createDecorator<ISqliteMemoryStore>('sqliteMemoryStore');
function fail(code: 'revision_conflict' | 'invalid_input' | 'inactive_target' | 'not_found' | 'covered_target_changed' | 'duplicate_title', message: string): never {
  throw new MemoryDomainError(code, message, 'Read the complete current target and reconcile its conditions before retrying.');
}
function newRevision(): string { return `mem2:${randomUUID()}`; }
function same(a: MemoryEntry, b: MemoryEntry): boolean {
  return ['type', 'title', 'body', 'status', 'pinned', 'basis', 'validity', 'covered_by', 'applicability', 'origin_host_id'].every((key) => JSON.stringify(a[key as keyof MemoryEntry]) === JSON.stringify(b[key as keyof MemoryEntry]));
}
function beforeEntry(raw: string): MemoryEntry { return raw.startsWith('---') ? decodeMemoryEntry(raw) : JSON.parse(raw) as MemoryEntry; }
const MAX_QUERY_VIEW_CACHE = 4;

interface CachedQueryView {
  readonly generation: number;
  readonly entries: readonly MemoryRecallEntry[];
  listOrdered?: readonly { readonly entry: MemoryRecallEntry; readonly scopeKey: string }[];
  recallIndex?: MemoryRecallIndex;
}

function compareListEntries(
  left: { readonly title: string; readonly id: string; readonly scopeKey: string },
  right: { readonly title: string; readonly id: string; readonly scopeKey: string },
): number {
  return left.title.localeCompare(right.title) || left.id.localeCompare(right.id) || left.scopeKey.localeCompare(right.scopeKey);
}

function findFirstAfterListCursor(
  ordered: readonly { readonly entry: MemoryRecallEntry; readonly scopeKey: string }[],
  cursor: readonly [number, string, string, string],
): number {
  const target = { title: cursor[1], id: cursor[2], scopeKey: cursor[3] };
  let low = 0;
  let high = ordered.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const item = ordered[mid]!;
    if (compareListEntries({ title: item.entry.title, id: item.entry.id, scopeKey: item.scopeKey }, target) <= 0) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

export class SqliteMemoryStore extends Disposable implements ISqliteMemoryStore {
  declare readonly _serviceBrand: undefined;
  private readonly emitter = this._register(new Emitter<MemoryStoreChange>());
  readonly onDidChange = this.emitter.event;
  private readonly cursorSalt = randomUUID();
  private readonly queryViewCache = new Map<string, CachedQueryView>();
  constructor(
    @IMemoryPersistence private readonly persistence: IMemoryPersistence,
    @IMemoryScopes private readonly scopes: IMemoryScopes,
  ) { super(); }
  private resolveHostId(explicit?: string): string {
    const dbPath = (this.persistence as { readonly databasePath?: unknown }).databasePath;
    const homeDir = typeof dbPath === 'string' ? dirname(dirname(dirname(dbPath))) : undefined;
    return explicit ?? resolveMemoryHostId(undefined, homeDir);
  }
  private async readBasesFor(scope: MemoryScope, readOnly = false): Promise<readonly string[]> {
    return this.scopes.resolveReadBases !== undefined
      ? this.scopes.resolveReadBases(scope, readOnly)
      : [await this.scopes.resolve(scope, readOnly)];
  }
  private async pointView(scope: MemoryScope, ids: readonly string[], generation?: number): Promise<{ base: string; view: MemoryReadView }> {
    const readBases = await this.readBasesFor(scope);
    const canonicalBase = readBases[0]!;
    if (readBases.length === 1) {
      const view = this.persistence.readIds === undefined
        ? await this.persistence.read([canonicalBase], generation)
        : await this.persistence.readIds(canonicalBase, ids, generation);
      return { base: canonicalBase, view };
    }
    const views = await Promise.all(
      readBases.map((base) =>
        this.persistence.readIds === undefined
          ? this.persistence.read([base], generation)
          : this.persistence.readIds(base, ids, generation),
      ),
    );
    const merged = new Map<string, (typeof views)[number]['objects'][number]>();
    let resolvedBase = canonicalBase;
    for (let index = 0; index < views.length; index += 1) {
      const base = readBases[index]!;
      for (const object of views[index]!.objects) {
        if (!merged.has(object.id) && object.entry !== null) {
          merged.set(object.id, object);
          if (ids.includes(object.id) && resolvedBase === canonicalBase && base !== canonicalBase) {
            resolvedBase = base;
          }
        }
      }
    }
    return { base: resolvedBase, view: { generation: views[0]!.generation, objects: [...merged.values()] } };
  }
  async checkpoint(): Promise<string> { return String((await this.persistence.read([])).generation); }
  async snapshot(scopes: readonly MemoryScope[], options?: { readonly statuses?: readonly MemoryStatus[]; readonly hostId?: string; readonly readOnly?: boolean }): ReturnType<ISqliteMemoryStore['snapshot']> {
    const readOnly = options?.readOnly === true;
    const scopeBases = await Promise.all(scopes.map(async (scope) => ({ scope, bases: await this.readBasesFor(scope, readOnly) })));
    const allBases: string[] = [];
    const scopeByBase = new Map<string, { readonly scope: MemoryScope; readonly priority: number }>();
    for (const { scope, bases } of scopeBases) {
      for (let index = 0; index < bases.length; index += 1) {
        const base = bases[index]!;
        if (!scopeByBase.has(base)) {
          allBases.push(base);
          scopeByBase.set(base, { scope, priority: index });
        }
      }
    }
    const view = await this.persistence.read(allBases, undefined, { excludeTombstones: true, statuses: options?.statuses });
    const hostId = this.resolveHostId(options?.hostId);
    const deduped = new Map<string, { readonly priority: number; readonly entry: MemoryEntry & { readonly scope: MemoryScope } }>();
    for (const object of view.objects) {
      if (object.entry === null) continue;
      if (!isMemoryVisibleOnHost(object.entry, hostId)) continue;
      const mapped = scopeByBase.get(object.scope);
      if (mapped === undefined) continue;
      const key = `${JSON.stringify(mapped.scope)}\0${object.entry.id}`;
      const existing = deduped.get(key);
      if (existing === undefined || mapped.priority < existing.priority) {
        deduped.set(key, { priority: mapped.priority, entry: { ...object.entry, scope: mapped.scope } });
      }
    }
    return { generation: String(view.generation), entries: [...deduped.values()].map((item) => item.entry) };
  }
  async inventory(scope: MemoryScope): ReturnType<IMemoryStore['inventory']> {
    const bases = await this.readBasesFor(scope);
    const view = await this.persistence.read(bases, undefined, { excludeTombstones: true });
    const priorityByBase = new Map(bases.map((base, index) => [base, index]));
    const deduped = new Map<string, { readonly priority: number; readonly entry: MemoryEntry }>();
    for (const object of view.objects) {
      if (object.entry === null) continue;
      const priority = priorityByBase.get(object.scope) ?? Number.MAX_SAFE_INTEGER;
      const existing = deduped.get(object.entry.id);
      if (existing === undefined || priority < existing.priority) {
        deduped.set(object.entry.id, { priority, entry: object.entry });
      }
    }
    return { entries: [...deduped.values()].map((item) => item.entry), complete: true, warnings: [], fingerprint: String(view.generation) };
  }
  async list(scope: MemoryScope, includeInactive = false): ReturnType<IMemoryStore['list']> {
    const bases = await this.readBasesFor(scope);
    const view = await this.persistence.read(bases, undefined, {
      excludeTombstones: true,
      statuses: includeInactive ? undefined : ['active', 'pending'],
    });
    const priorityByBase = new Map(bases.map((base, index) => [base, index]));
    const deduped = new Map<string, { readonly priority: number; readonly entry: MemoryEntry }>();
    for (const object of view.objects) {
      if (object.entry === null) continue;
      if (!(includeInactive || object.entry.status === 'active' || object.entry.status === 'pending')) continue;
      const priority = priorityByBase.get(object.scope) ?? Number.MAX_SAFE_INTEGER;
      const existing = deduped.get(object.entry.id);
      if (existing === undefined || priority < existing.priority) {
        deduped.set(object.entry.id, { priority, entry: object.entry });
      }
    }
    return [...deduped.values()]
      .map((item) => item.entry)
      .toSorted((a, b) => b.updated.localeCompare(a.updated) || a.id.localeCompare(b.id));
  }
  async get(scope: MemoryScope, id: string): Promise<MemoryEntry | undefined> {
    return (await this.pointView(scope, [id])).view.objects.find((object) => object.id === id)?.entry ?? undefined;
  }
  async getMany(scope: MemoryScope, ids: readonly string[]): Promise<ReadonlyMap<string, MemoryEntry>> {
    return new Map((await this.pointView(scope, ids)).view.objects.flatMap((object) => object.entry === null || !ids.includes(object.id) ? [] : [[object.id, object.entry] as const]));
  }
  async getRevision(scope: MemoryScope, id: string, revision: string): Promise<MemoryEntry | undefined> {
    for (const base of await this.readBasesFor(scope)) {
      const entry = await this.persistence.revision(base, id, revision);
      if (entry !== undefined) return entry;
    }
    return undefined;
  }
  async provenance(scope: MemoryScope, id: string): Promise<MemoryProvenance> {
    const located = await this.pointView(scope, [id]);
    return this.persistence.provenance(located.base, id);
  }
  async ingest({ mutation, unit }: MemoryIngestCandidate): Promise<MemoryPutResult> {
    const locator = unit.locator?.replaceAll('\\', '/');
    const sessionDerived = locator?.startsWith('sessions/') || locator?.startsWith('memory/.dreams/session-corpus/');
    if (unit.origin !== 'owner' && unit.origin !== 'agent' || (sessionDerived || unit.sessionKind !== undefined) && unit.sessionKind !== 'interactive') fail('invalid_input', 'Only trusted interactive sources can enter durable Memory');
    return this.mutate({ ...mutation, action: 'action' in mutation ? mutation.action : 'create' }, unit);
  }
  async put(original: MemoryMutation): Promise<MemoryPutResult> { return this.mutate(original); }
  private async mutate(original: MemoryMutation, unit?: MemorySourceUnit): Promise<MemoryPutResult> {
    original.signal?.throwIfAborted();
    let base = await this.scopes.resolve(original.scope);
    if (original.action !== 'create' && original.id !== undefined) {
      const located = await this.pointView(original.scope, [original.id]);
      if (located.view.objects.some((object) => object.id === original.id && object.entry !== null)) {
        base = located.base;
      }
    }
    const operationId = original.operationId ?? randomUUID();
    const request = JSON.stringify({ ...original, unit, signal: undefined, operationId: undefined }, (_key, value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => a.localeCompare(b))) : value);
    const replay = await this.persistence.receipt(operationId, request);
    if (replay !== undefined) {
      if ((replay.result as { forgotten?: boolean }).forgotten) fail('inactive_target', 'This operation refers to forgotten Memory content');
      if (unit === undefined) return replay.result as MemoryPutResult;
    }
    const sourceId = unit === undefined ? `source:${operationId}` : JSON.stringify([base, unit.id]);
    if (unit !== undefined && (!unit.id.trim() || unit.id.length > 1000 || !unit.payload || unit.payload.length > 64 * 1024)) fail('invalid_input', 'Source ingestion requires one stable source unit and a complete source payload');
    const admitted = unit === undefined ? undefined : await this.persistence.source(base, sourceId);
    if (admitted?.state === 'forgotten') fail('inactive_target', 'This exact source unit has been forgotten');
    const initialIds: string[] = [];
    if (original.id !== undefined) initialIds.push(original.id);
    if (original.covered_by !== undefined) initialIds.push(original.covered_by.id);
    if (admitted?.state === 'registered') initialIds.push(...admitted.objectIds);
    const pointSupported = this.persistence.readIds !== undefined && this.persistence.scopeSummary !== undefined;
    let view: MemoryReadView;
    if (pointSupported) {
      view = await this.persistence.readIds!(base, initialIds);
    } else {
      view = await this.persistence.read([base]);
    }
    const objects = new Map(view.objects.map((object) => [object.id, object]));
    if (unit !== undefined) {
      if (admitted?.state === 'registered') {
        if (admitted.source.payload !== unit.payload) fail('invalid_input', 'A changed source requires a new source revision identity');
        if (original.action !== 'create' && !admitted.objectIds.includes(original.id!)) fail('invalid_input', 'This source unit belongs to another Memory lineage');
        return this.retainSource(admitted.objectIds, view);
      }
    }
    let input = original;
    const candidate = input.id === undefined ? undefined : objects.get(input.id)?.entry ?? undefined;
    if (pointSupported && candidate !== undefined) {
      const extraIds: string[] = [];
      if (candidate.supersedes !== undefined && !objects.has(candidate.supersedes)) extraIds.push(candidate.supersedes);
      if (candidate.covered_by !== undefined && !objects.has(candidate.covered_by.id)) extraIds.push(candidate.covered_by.id);
      if (extraIds.length > 0) {
        const extra = await this.persistence.readIds!(base, extraIds, view.generation);
        for (const object of extra.objects) objects.set(object.id, object);
      }
    }
    if (input.action !== 'create' && !input.expectedRevision) throw new MemoryDomainError('missing_revision', 'Memory revision is required', 'Read the complete target and copy its latest revision.');
    if (input.action === 'create' ? input.id !== undefined || input.expectedRevision !== undefined : input.id === undefined) fail('invalid_input', 'Existing targets require ID and revision; create accepts neither');
    if (input.action !== 'create' && (candidate === undefined || candidate.revision !== input.expectedRevision)) fail('revision_conflict', 'Memory revision conflict');
    let accepted: MemoryEntry | undefined;
    if (candidate?.status === 'pending' && !input.pending) {
      if (input.source.writer !== 'user' || input.action !== 'update') fail('inactive_target', 'A pending proposal requires user review');
      if (candidate.pending_action !== undefined) {
        accepted = candidate;
        input = { ...input, action: candidate.pending_action, id: candidate.supersedes, expectedRevision: candidate.supersedes_revision,
          basis: input.basis ?? candidate.basis, validity: input.validity === undefined ? candidate.validity ?? null : input.validity,
          covered_by: candidate.covered_by === undefined ? undefined : { id: candidate.covered_by.id, expected_revision: candidate.covered_by.revision },
          applicability: input.applicability ?? candidate.applicability,
          origin_host_id: input.origin_host_id ?? candidate.origin_host_id };
      }
    } else if (candidate?.status === 'pending' && input.action !== 'update') fail('inactive_target', 'A proposal is not an active replacement target');
    const old = input.id === undefined ? undefined : objects.get(input.id)?.entry ?? undefined;
    if (input.action !== 'create' && (old === undefined || old.revision !== input.expectedRevision)) fail('revision_conflict', 'Proposal target or Memory revision changed');
    const archive = input.action === 'archive';
    const preserveContent = !archive && input.action === 'update' && old !== undefined && input.title === old.title && input.body === old.body;
    const type = archive ? old?.type : input.type;
    const title = archive || preserveContent ? old?.title : redactMemorySecrets(input.title?.trim() ?? '');
    const body = archive || preserveContent ? old?.body : redactMemorySecrets(input.body?.trim() ?? '');
    if (type === undefined || !['user', 'feedback', 'project', 'reference'].includes(type) || !title?.trim() || title.length > 200 || !body?.trim() || body.length > 1500 || !input.reason.trim()) fail('invalid_input', 'Memory type, title, complete body, or reason is invalid');
    const create = input.action === 'create' || input.action === 'supersede';
    const proposal = input.pending === true && candidate?.status !== 'pending' && (input.action === 'update' || archive);
    const changed = old !== undefined && (old.type !== type || old.title !== title || old.body !== body);
    const basis = archive ? old?.basis : input.basis === undefined ? !create && changed && old?.basis !== undefined ? { kind: 'unknown' as const, note: 'content changed without refreshed attribution' } : create ? undefined : old?.basis : normalizeMemoryBasis(input.basis);
    const validity = archive ? old?.validity : input.validity === undefined ? create ? undefined : old?.validity : normalizeMemoryValidity(input.validity);
    const dependency = input.covered_by;
    if (dependency !== undefined) {
      if (!archive) fail('invalid_input', 'covered_by is only accepted for archive');
      const covered = objects.get(dependency.id)?.entry;
      if (dependency.id === input.id || covered === null || covered === undefined || covered.status !== 'active' || covered.revision !== dependency.expected_revision || memoryApplicability(covered) === 'expired') fail('covered_target_changed', 'Retained same-scope memory changed or is not active');
    }
    const now = new Date().toISOString();
    const importedId = importedMemoryId(input);
    if (importedId !== undefined && objects.has(importedId)) fail('invalid_input', 'Imported memory ID already exists');
    const id = create || proposal ? importedId ?? `m_${randomUUID().replaceAll('-', '')}` : input.id!;
    const resolvedApplicability = archive
      ? old?.applicability
      : input.applicability === undefined
        ? (create ? undefined : old?.applicability)
        : normalizeMemoryHostApplicability(input.applicability);
    const explicitOriginHost = archive
      ? old?.origin_host_id
      : input.origin_host_id !== undefined
        ? normalizeOriginHostId(input.origin_host_id)
        : resolvedApplicability === 'portable' && old?.applicability === 'machine-local'
          ? undefined
          : create ? undefined : old?.origin_host_id;
    const resolvedOriginHost =
      explicitOriginHost ?? (resolvedApplicability === 'machine-local' ? this.resolveHostId() : undefined);
    const entry: MemoryEntry = { id, type, title, body, basis, validity, pinned: archive ? old?.pinned ?? false : input.pinned ?? (create ? false : old?.pinned) ?? false,
      applicability: resolvedApplicability,
      origin_host_id: resolvedOriginHost,
      status: input.pending ? 'pending' : archive ? 'archived' : 'active', created: create || proposal ? now : old?.created ?? now, updated: now, revision: newRevision(), source: input.source, reason: redactMemorySecrets(input.reason.trim()),
      supersedes: input.pending ? input.action === 'supersede' || proposal ? input.id : old?.supersedes : candidate?.status === 'pending' ? undefined : old?.supersedes,
      supersedes_revision: input.pending ? input.action === 'supersede' || proposal ? input.expectedRevision : old?.supersedes_revision : undefined,
      superseded_by: archive ? old?.superseded_by : undefined, pending_action: proposal ? input.action as 'update' | 'archive' : input.pending ? old?.pending_action : undefined,
      covered_by: dependency === undefined ? archive ? old?.covered_by : undefined : { id: dependency.id, revision: dependency.expected_revision } };
    const canonicalSource = memorySourceUnitId(base, entry.source, entry.body, entry.basis?.refs);
    const signatures = [...new Set([...(unit?.signatures ?? []), ...(canonicalSource === undefined ? [] : [canonicalSource])])];
    for (const signature of signatures) if ((await this.persistence.source(base, signature)).state === 'forgotten') {
      if (old === undefined || memorySourceUnitId(base, old.source, old.body, old.basis?.refs) !== signature) fail('inactive_target', 'This exact source unit has been forgotten');
    }
    const aliases = unit === undefined ? [] : memoryIngestSourceIds(base, unit).filter((value) => value !== sourceId);
    for (const alias of aliases) {
      const known = await this.persistence.source(base, alias);
      if (known.state === 'forgotten') fail('inactive_target', 'This exact source unit has been forgotten');
      if (known.state === 'registered' && input.action === 'create') {
        const aliasView = pointSupported ? await this.persistence.readIds!(base, known.objectIds, view.generation) : view;
        return this.retainSource(known.objectIds, aliasView);
      }
      if (known.state === 'registered' && unit !== undefined && !known.objectIds.includes(input.id!)) fail('invalid_input', 'This source unit belongs to another Memory lineage');
    }
    if (!create && !proposal && accepted === undefined && old !== undefined && same(old, entry)) return { entry: old, operationId: null, outcome: 'unchanged' };
    if (input.pending) {
      const pendingView = pointSupported
        ? await this.persistence.read([base], view.generation, { excludeTombstones: true, statuses: ['pending'] })
        : view;
      const pendingEntries = pendingView.objects.flatMap((object) => object.entry === null ? [] : [object.entry]);
      const duplicate = pendingEntries.find((item) => item.status === 'pending' && item.supersedes === entry.supersedes && item.supersedes_revision === entry.supersedes_revision && item.pending_action === entry.pending_action && same(item, entry));
      if (duplicate !== undefined) return { entry: duplicate, operationId: null, outcome: 'pending' };
    }
    let predecessor: MemoryEntry | undefined;
    if (!input.pending) {
      predecessor = input.action === 'supersede' ? old : candidate?.status === 'pending' && candidate.pending_action === undefined && candidate.supersedes !== undefined ? objects.get(candidate.supersedes)?.entry ?? undefined : undefined;
      if (candidate?.status === 'pending' && candidate.pending_action === undefined && candidate.supersedes !== undefined && predecessor?.revision !== candidate.supersedes_revision) fail('revision_conflict', 'Proposal predecessor changed');
    }
    const checkDuplicateTitle = input.action === 'create' || (entry.status === 'active' && (old?.status !== 'active' || candidate?.status === 'pending'));
    const duplicateExcludeIds = [id, ...(predecessor === undefined ? [] : [predecessor.id])];
    const summary = pointSupported ? await this.persistence.scopeSummary!(base, checkDuplicateTitle ? title.toLowerCase() : undefined, checkDuplicateTitle ? duplicateExcludeIds : undefined) : undefined;
    if (summary !== undefined && summary.generation !== view.generation) fail('revision_conflict', 'Memory commit generation changed; reread and reconcile');
    if (checkDuplicateTitle) {
      const excluded = new Set(duplicateExcludeIds);
      let hasDuplicateTitle = summary !== undefined
        ? summary.duplicateTitle
        : view.objects.some((object) => object.entry !== null && object.entry.status === 'active' && !excluded.has(object.id) && object.entry.title.toLowerCase() === title.toLowerCase());
      if (!hasDuplicateTitle) {
        const legacyBases = (await this.readBasesFor(original.scope)).filter((candidateBase) => candidateBase !== base);
        for (const legacyBase of legacyBases) {
          if (pointSupported) {
            const legacySummary = await this.persistence.scopeSummary!(legacyBase, title.toLowerCase(), duplicateExcludeIds);
            if (legacySummary.duplicateTitle) {
              hasDuplicateTitle = true;
              break;
            }
          } else {
            const legacyView = await this.persistence.read([legacyBase], view.generation, { excludeTombstones: true, statuses: ['active'] });
            if (legacyView.objects.some((object) => object.entry !== null && object.entry.status === 'active' && !excluded.has(object.id) && object.entry.title.toLowerCase() === title.toLowerCase())) {
              hasDuplicateTitle = true;
              break;
            }
          }
        }
      }
      if (hasDuplicateTitle) fail('duplicate_title', 'Similar memory already exists; update or supersede it');
    }
    const edits: MemoryObjectEdit[] = [];
    const add = (editId: string, value: MemoryEntry | null): void => { edits.push({ scope: base, id: editId, expectedRevision: objects.get(editId)?.revision ?? null, entry: value, revision: value?.revision ?? newRevision() }); };
    if (!input.pending && predecessor !== undefined) {
      add(predecessor.id, { ...predecessor, status: 'superseded', superseded_by: id, updated: now, revision: newRevision() });
    }
    add(id, entry);
    if (accepted !== undefined) add(accepted.id, null);
    let activeCount: number;
    if (summary !== undefined) {
      activeCount = summary.activeCount;
      for (const edit of edits) {
        const wasActive = objects.get(edit.id)?.entry?.status === 'active';
        const willBeActive = edit.entry?.status === 'active';
        if (!wasActive && willBeActive) activeCount += 1;
        else if (wasActive && !willBeActive) activeCount -= 1;
      }
    } else {
      const active = new Map(view.objects.flatMap((object) => object.entry !== null && object.entry.status === 'active' ? [[object.entry.id, object.entry] as const] : []));
      for (const edit of edits) if (edit.entry?.status === 'active') active.set(edit.id, edit.entry); else active.delete(edit.id);
      activeCount = active.size;
    }
    if (activeCount > 300) fail('invalid_input', 'Memory scope is full; merge existing entries');
    const viewForSave: MemoryReadView = { generation: view.generation, objects: [...objects.values()] };
    const result: MemoryPutResult = { entry, operationId, outcome: entry.status === 'pending' ? 'pending' : 'applied', warnings: changed && basis?.kind === 'unknown' ? ['content changed without refreshed attribution'] : undefined };
    original.signal?.throwIfAborted();
    await this.save(original.scope, viewForSave, { operationId, request, expectedGeneration: view.generation, edits,
      sources: [{ id: sourceId, scope: base, objectId: id, payload: unit?.payload ?? JSON.stringify({ writer: input.source, basis }), locator: unit?.locator ?? basis?.refs?.[0], learnedAt: now, aliases, signatures }],
      sourceTransfers: [predecessor, accepted, input.pending && (proposal || input.action === 'supersede') ? old : undefined].flatMap((prior) => prior === undefined ? [] : [{ scope: base, from: prior.id, to: id }]),
      adjudications: input.source.writer === 'user' && !input.pending ? edits.filter((edit) => edit.entry !== null).map((edit) => ({ id: `decision:${operationId}:${edit.id}`, scope: base, objectId: edit.id, kind: archive ? 'retirement' as const : 'correction' as const, revision: edit.revision, reason: entry.reason, sourceIds: [sourceId] })) : undefined,
      journal: edits.map((edit) => ({ scope: base, operationId, action: edit.id === predecessor?.id ? 'supersede_previous' : edit.id === accepted?.id ? 'accept_proposal' : input.action, id: edit.id, at: now, writer: input.source.writer, before: objects.get(edit.id)?.entry ? JSON.stringify(objects.get(edit.id)!.entry) : null, beforeRevision: objects.get(edit.id)?.revision ?? null, afterRevision: edit.entry === null ? null : edit.revision })), result });
    return result;
  }
  private retainSource(ids: readonly string[], view: MemoryReadView): MemoryPutResult {
    const linked = view.objects.flatMap((object) => ids.includes(object.id) && object.entry !== null ? [object.entry] : []);
    const active = linked.filter((entry) => entry.status === 'active');
    if (active.length > 1) fail('invalid_input', 'This source unit has conflicting active successors; review its lineage');
    const retained = active[0] ?? linked.find((entry) => entry.status === 'pending') ?? linked.find((entry) => entry.status === 'archived');
    if (retained === undefined) fail('inactive_target', 'This source unit belongs to a deleted Memory object');
    return { entry: retained, operationId: null, outcome: retained.status === 'pending' ? 'pending' : 'unchanged' };
  }
  private async save(scope: MemoryScope, view: MemoryReadView, commit: MemoryCommit): Promise<void> {
    try { await this.persistence.commit(commit); }
    catch (error) {
      if ((error as { code?: string }).code === 'revision_conflict') fail('revision_conflict', (error as Error).message);
      throw error;
    }
    this.queryViewCache.clear();
    for (const edit of commit.edits) this.emitter.fire({ scope, id: edit.id, operationId: commit.operationId, beforeStatus: view.objects.find((object) => object.id === edit.id)?.entry?.status, afterStatus: edit.entry?.status });
  }
  async delete(scope: MemoryScope, id: string, expectedRevision: string, writer: MemoryWriter = 'user'): Promise<string> {
    const { base, view } = await this.pointView(scope, [id]);
    const old = view.objects.find((object) => object.id === id)?.entry;
    if (old === undefined || old === null || old.revision !== expectedRevision) fail('revision_conflict', 'Memory revision conflict');
    const operationId = randomUUID();
    await this.save(scope, view, { operationId, request: JSON.stringify({ action: 'delete', base, id, expectedRevision }), expectedGeneration: view.generation,
      edits: [{ scope: base, id, expectedRevision, entry: null, revision: newRevision() }],
      journal: [{ scope: base, operationId, action: 'delete', id, at: new Date().toISOString(), writer, before: JSON.stringify(old), beforeRevision: old.revision, afterRevision: null }], result: { operationId } });
    return operationId;
  }
  async journal(scope: MemoryScope, id?: string): ReturnType<IMemoryStore['journal']> {
    const bases = await this.readBasesFor(scope);
    if (bases.length === 1) return this.persistence.journal(bases[0]!, id);
    const lists = await Promise.all(bases.map((base) => this.persistence.journal(base, id)));
    return lists.flat().toSorted((a, b) => a.at.localeCompare(b.at) || a.operationId.localeCompare(b.operationId));
  }
  async undo(scope: MemoryScope, operationId: string | null): Promise<MemoryEntry | undefined> {
    const bases = await this.readBasesFor(scope);
    let owningBase: string | undefined;
    let records: readonly MemoryJournalRecord[] = [];
    for (const candidateBase of bases) {
      const found = (await this.persistence.journal(candidateBase)).filter((record) => record.operationId === operationId);
      if (found.length > 0) {
        owningBase = candidateBase;
        records = found;
        break;
      }
    }
    if (records.length === 0 || owningBase === undefined) fail('not_found', 'Memory operation not found');
    const view = this.persistence.readIds === undefined
      ? await this.persistence.read([owningBase])
      : await this.persistence.readIds(owningBase, records.map((record) => record.id));
    const base = owningBase;
    const nextOperation = randomUUID();
    const edits = records.map((record): MemoryObjectEdit => {
      const current = view.objects.find((object) => object.id === record.id);
      if (current === undefined || (current.entry === null ? null : current.revision) !== record.afterRevision) fail('revision_conflict', 'Undo would overwrite a later Memory edit');
      const before = record.before === null ? null : beforeEntry(record.before);
      const entry = before === null ? null : { ...before, revision: newRevision(), updated: new Date().toISOString() };
      return { scope: base, id: record.id, expectedRevision: current.revision, entry, revision: entry?.revision ?? newRevision() };
    });
    await this.save(scope, view, { operationId: nextOperation, request: JSON.stringify({ action: 'undo', operationId }), expectedGeneration: view.generation, edits,
      adjudications: edits.filter((edit) => edit.entry !== null).map((edit) => ({ id: `decision:${nextOperation}:${edit.id}`, scope: base, objectId: edit.id, kind: 'restoration', revision: edit.revision, reason: `Undo ${operationId}`, sourceIds: [] })),
      journal: edits.map((edit) => { const current = view.objects.find((object) => object.id === edit.id)!; return { scope: base, operationId: nextOperation, action: 'undo', id: edit.id, at: new Date().toISOString(), writer: 'user', before: current.entry === null ? null : JSON.stringify(current.entry), beforeRevision: current.entry?.revision ?? null, afterRevision: edit.entry?.revision ?? null }; }), result: { operationId: nextOperation } });
    const primary = records.find((record) => record.action !== 'supersede_previous') ?? records[0]!;
    return edits.find((edit) => edit.id === primary.id)?.entry ?? undefined;
  }
  async previewForget(scope: MemoryScope, ids: readonly string[]): Promise<MemoryForgetPreview> {
    if (ids.length === 0 || ids.length > 1000) fail('invalid_input', 'Select between one and 1000 Memory objects');
    const related = new Set<string>();
    for (const id of ids) {
      const located = await this.pointView(scope, [id]);
      for (const relatedId of (await this.persistence.provenance(located.base, id)).relatedObjectIds) related.add(relatedId);
    }
    if (related.size > 1000) fail('invalid_input', 'Memory source lineage exceeds the forget batch limit');
    const { view } = await this.pointView(scope, [...related]);
    const targets = [...related].toSorted().map((id): MemoryForgetTarget => {
      const object = view.objects.find((item) => item.id === id);
      if (object === undefined) fail('not_found', 'Memory forget target is missing or already forgotten');
      return { id, expectedRevision: object.revision, entry: object.entry };
    });
    return { generation: view.generation, targets };
  }
  async forget(scope: MemoryScope, targets: readonly { readonly id: string; readonly expectedRevision: string }[], operationId: string): Promise<void> {
    if (!operationId || targets.length === 0 || targets.length > 1000 || new Set(targets.map((target) => target.id)).size !== targets.length) fail('invalid_input', 'Forget requires an operation ID and a nonempty exact target set');
    const request = JSON.stringify({ action: 'forget', scope, targets });
    if (await this.persistence.receipt(operationId, request) !== undefined) return;
    const { base, view } = await this.pointView(scope, targets.map((target) => target.id));
    for (const target of targets) if (view.objects.find((object) => object.id === target.id)?.revision !== target.expectedRevision) fail('revision_conflict', 'Forget preview changed');
    await this.save(scope, view, { operationId, request, expectedGeneration: view.generation, edits: [], barriers: targets.map((target) => ({ scope: base, objectId: target.id, at: new Date().toISOString() })), result: { forgotten: targets.map((target) => target.id) } });
    for (const target of targets) this.emitter.fire({ scope, id: target.id, operationId });
  }
  private async loadQueryView(
    selected: readonly MemoryScope[],
    scopeBases: readonly { readonly scope: MemoryScope; readonly bases: readonly string[] }[],
    statuses: readonly MemoryStatus[],
    type: MemoryQuery['type'],
    hostId: string,
    requestedGeneration?: number,
  ): Promise<CachedQueryView> {
    const allBases: string[] = [];
    const scopeByBase = new Map<string, { readonly scope: MemoryScope; readonly priority: number }>();
    for (const { scope, bases } of scopeBases) {
      for (let index = 0; index < bases.length; index += 1) {
        const base = bases[index]!;
        if (!scopeByBase.has(base)) {
          allBases.push(base);
          scopeByBase.set(base, { scope, priority: index });
        }
      }
    }
    const targetGeneration = requestedGeneration ?? (await this.persistence.read([])).generation;
    const cacheKey = JSON.stringify([targetGeneration, allBases, [...statuses].toSorted(), type ?? null, hostId, selected]);
    const cached = this.queryViewCache.get(cacheKey);
    if (cached !== undefined) {
      this.queryViewCache.delete(cacheKey);
      this.queryViewCache.set(cacheKey, cached);
      return cached;
    }
    const view = await this.persistence.read(allBases, targetGeneration, {
      excludeTombstones: true,
      statuses,
      type,
    });
    const statusSet = new Set(statuses);
    const deduped = new Map<string, { readonly priority: number; readonly entry: MemoryRecallEntry }>();
    for (const object of view.objects) {
      if (object.entry === null) continue;
      if (!isMemoryVisibleOnHost(object.entry, hostId)) continue;
      const mapped = scopeByBase.get(object.scope);
      if (mapped === undefined || !statusSet.has(object.entry.status)) continue;
      if (type !== undefined && object.entry.type !== type) continue;
      const key = `${JSON.stringify(mapped.scope)}\0${object.entry.id}`;
      const existing = deduped.get(key);
      if (existing === undefined || mapped.priority < existing.priority) {
        deduped.set(key, { priority: mapped.priority, entry: { ...object.entry, scope: mapped.scope } });
      }
    }
    const entries = [...deduped.values()].map((item) => item.entry);
    const resolved: CachedQueryView = { generation: view.generation, entries };
    const resolvedKey = JSON.stringify([view.generation, allBases, [...statuses].toSorted(), type ?? null, hostId, selected]);
    if (this.queryViewCache.size >= MAX_QUERY_VIEW_CACHE) {
      const oldest = this.queryViewCache.keys().next().value;
      if (oldest !== undefined) this.queryViewCache.delete(oldest);
    }
    this.queryViewCache.set(resolvedKey, resolved);
    return resolved;
  }

  async query(scopes: readonly MemoryScope[], input: MemoryQuery, signal?: AbortSignal): Promise<MemoryQueryPage> {
    signal?.throwIfAborted();
    const parsed = memoryQueryRequest(scopes, input, this.cursorSalt);
    const { request, position } = parsed;
    const selected = scopes.filter((scope) => request.scope === undefined || request.scope === scope.kind);
    const scopeBases = await Promise.all(selected.map(async (scope) => ({ scope, bases: await this.readBasesFor(scope) })));
    const generation = position.fingerprint === undefined ? undefined : Number(position.fingerprint);
    const hostId = this.resolveHostId(input.hostId);
    const cachedView = await this.loadQueryView(selected, scopeBases, request.statuses!, request.type, hostId, generation);
    signal?.throwIfAborted();
    const last = position.chunkHash === undefined ? undefined : JSON.parse(position.chunkHash) as [number, string, string, string];
    const pageSize = request.page_size!;
    if (request.mode === 'list') {
      cachedView.listOrdered ??= cachedView.entries
        .map((entry) => ({ entry, scopeKey: JSON.stringify(entry.scope) }))
        .toSorted((left, right) => compareListEntries(
          { title: left.entry.title, id: left.entry.id, scopeKey: left.scopeKey },
          { title: right.entry.title, id: right.entry.id, scopeKey: right.scopeKey },
        ));
      const ordered = cachedView.listOrdered;
      const startIndex = last === undefined ? 0 : findFirstAfterListCursor(ordered, last);
      const slice = ordered.slice(startIndex, startIndex + pageSize);
      const exhausted = startIndex + slice.length >= ordered.length;
      const tail = slice.at(-1);
      return {
        items: slice.map((item) => item.entry),
        mode: 'list',
        next_cursor: exhausted || tail === undefined ? null : memoryQueryCursor(
          scopes,
          request,
          { ...position, chunkHash: JSON.stringify([0, tail.entry.title, tail.entry.id, tail.scopeKey]), fingerprint: String(cachedView.generation) },
          this.cursorSalt,
        ),
        coverage: { scopes: selected, statuses: request.statuses!, exhausted, complete: true, warnings: [] },
      };
    }
    cachedView.recallIndex ??= buildMemoryRecallIndex(cachedView.entries);
    const ordered = rankMemoryRecallIndexed(cachedView.recallIndex, request.query!, request.type);
    const key = (item: typeof ordered[number]): [number, string, string, string] => [item.score, item.title, item.id, JSON.stringify(item.scope)];
    const compare = (a: ReturnType<typeof key>, b: ReturnType<typeof key>): number => (b[0] - a[0]) || a[1].localeCompare(b[1]) || a[2].localeCompare(b[2]) || a[3].localeCompare(b[3]);
    const remaining = last === undefined ? ordered : ordered.filter((item) => compare(key(item), last) > 0);
    const items = remaining.slice(0, pageSize);
    const exhausted = items.length >= remaining.length;
    return { items, mode: 'search', next_cursor: exhausted ? null : memoryQueryCursor(scopes, request, { ...position, chunkHash: JSON.stringify(key(items.at(-1)!)), fingerprint: String(cachedView.generation) }, this.cursorSalt), coverage: { scopes: selected, statuses: request.statuses!, exhausted, complete: true, warnings: [] } };
  }
  async search(...[scopes, query, type, includeInactive]: Parameters<IMemoryStore['search']>): ReturnType<IMemoryStore['search']> {
    const view = await this.snapshot(scopes, includeInactive ? undefined : { statuses: ['active'] });
    return rankMemoryRecall(view.entries.filter((entry) => includeInactive || entry.status === 'active'), query, type);
  }
  async listPersonaEntries(personaId: string): ReturnType<IMemoryStore['listPersonaEntries']> {
    const scopes: MemoryScope[] = [{ kind: 'persona', personaId }, ...(await this.scopes.listWorkspaceIds?.() ?? []).map((workspaceId) => ({ kind: 'persona_workspace' as const, workspaceId, personaId }))];
    return (await Promise.all(scopes.map(async (scope) => (await this.list(scope, true)).map((entry) => ({ ...entry, scope }))))).flat();
  }
  async deletePersonaNamespaces(personaId: string): ReturnType<IMemoryStore['deletePersonaNamespaces']> {
    const entries = await this.listPersonaEntries(personaId);
    if (entries.length === 0) return { namespaceCount: 0, entryCount: 0 };
    const namespaces = new Set<string>();
    const resolvedByKey = new Map<string, { readonly scope: MemoryScope; readonly base: string }>();
    for (const entry of entries) {
      const key = JSON.stringify(entry.scope);
      namespaces.add(key);
      if (!resolvedByKey.has(key)) {
        resolvedByKey.set(key, { scope: entry.scope, base: await this.scopes.resolve(entry.scope) });
      }
    }
    const batchSize = 1000;
    for (let offset = 0; offset < entries.length; offset += batchSize) {
      const chunk = entries.slice(offset, offset + batchSize);
      const generation = (await this.persistence.read([])).generation;
      const operationId = randomUUID();
      const at = new Date().toISOString();
      const edits: MemoryObjectEdit[] = [];
      const journal: NonNullable<MemoryCommit['journal']>[number][] = [];
      for (const entry of chunk) {
        const base = resolvedByKey.get(JSON.stringify(entry.scope))!.base;
        edits.push({ scope: base, id: entry.id, expectedRevision: entry.revision, entry: null, revision: newRevision() });
        journal.push({ scope: base, operationId, action: 'delete', id: entry.id, at, writer: 'user', before: JSON.stringify(entry), beforeRevision: entry.revision, afterRevision: null });
      }
      try {
        await this.persistence.commit({
          operationId,
          request: JSON.stringify({ action: 'deletePersonaNamespaces', personaId, offset, ids: chunk.map((entry) => entry.id) }),
          expectedGeneration: generation,
          edits,
          journal,
          result: { operationId, count: chunk.length },
        });
      } catch (error) {
        if ((error as { code?: string }).code === 'revision_conflict') fail('revision_conflict', (error as Error).message);
        throw error;
      }
      for (const entry of chunk) {
        this.emitter.fire({ scope: entry.scope, id: entry.id, operationId, beforeStatus: entry.status, afterStatus: undefined });
      }
      this.queryViewCache.clear();
    }
    return { namespaceCount: namespaces.size, entryCount: entries.length };
  }
  async importLorebook(scope: MemoryScope, entries: readonly MemoryLorebookEntry[], source: Partial<MemorySource> = {}): ReturnType<IMemoryStore['importLorebook']> {
    const result: { entry: MemoryEntry; operationId: string }[] = [];
    if (entries.length === 0) return result;
    const base = await this.scopes.resolve(scope);
    const writer: MemorySource = { ...source, writer: 'import' };
    const existingView = await this.persistence.read([base], undefined, { excludeTombstones: true, statuses: ['active'] });
    const activeObjects = existingView.objects.filter((object) => object.entry !== null);
    const activeTitles = new Set(activeObjects.map((object) => object.entry!.title.toLowerCase()));
    let activeCount = activeObjects.length;
    let generation = existingView.generation;
    const pending: Array<{
      readonly entry: MemoryEntry;
      readonly sourceRecord: NonNullable<MemoryCommit['sources']>[number];
      readonly edit: MemoryObjectEdit;
    }> = [];
    const seenSourceIds = new Set<string>();
    const now = new Date().toISOString();
    for (const [index, item] of entries.entries()) {
      const rawTitle = (item.title ?? item.name ?? `Lorebook entry ${index + 1}`).trim();
      const title = redactMemorySecrets(rawTitle);
      const body = redactMemorySecrets(item.content.trim());
      if (!title || title.length > 200 || !body || body.length > 1500) fail('invalid_input', 'Memory type, title, complete body, or reason is invalid');
      const unitId = memorySourceUnitId(base, writer, item.content, [], `lorebook:${rawTitle}`)!;
      const sourceId = JSON.stringify([base, unitId]);
      if (seenSourceIds.has(sourceId)) continue;
      const unit: MemorySourceUnit = { id: unitId, payload: item.content, origin: 'owner' };
      const admitted = await this.persistence.source(base, sourceId);
      if (admitted.state === 'forgotten') continue;
      if (admitted.state === 'registered') {
        if (admitted.source.payload !== unit.payload) fail('invalid_input', 'A changed source requires a new source revision identity');
        continue;
      }
      const id = `m_${randomUUID().replaceAll('-', '')}`;
      const revision = newRevision();
      const entry: MemoryEntry = {
        id,
        type: 'reference',
        title,
        body,
        basis: undefined,
        validity: undefined,
        pinned: item.constant ?? false,
        status: 'active',
        created: now,
        updated: now,
        revision,
        source: writer,
        reason: 'Imported from Character Card lorebook',
        supersedes: undefined,
        supersedes_revision: undefined,
        superseded_by: undefined,
        pending_action: undefined,
        covered_by: undefined,
      };
      const canonicalSource = memorySourceUnitId(base, entry.source, entry.body, entry.basis?.refs);
      const signatures = canonicalSource === undefined ? [] : [canonicalSource];
      let signatureForgotten = false;
      for (const signature of signatures) {
        if ((await this.persistence.source(base, signature)).state === 'forgotten') {
          signatureForgotten = true;
          break;
        }
      }
      if (signatureForgotten) fail('inactive_target', 'This exact source unit has been forgotten');
      const aliases = memoryIngestSourceIds(base, unit).filter((value) => value !== sourceId);
      let aliasRegistered = false;
      for (const alias of aliases) {
        const known = await this.persistence.source(base, alias);
        if (known.state === 'forgotten') fail('inactive_target', 'This exact source unit has been forgotten');
        if (known.state === 'registered') {
          aliasRegistered = true;
          break;
        }
      }
      if (aliasRegistered) continue;
      const lowerTitle = title.toLowerCase();
      if (activeTitles.has(lowerTitle)) fail('duplicate_title', 'Similar memory already exists; update or supersede it');
      if (activeCount + 1 > 300) fail('invalid_input', 'Memory scope is full; merge existing entries');
      activeTitles.add(lowerTitle);
      activeCount += 1;
      seenSourceIds.add(sourceId);
      pending.push({
        entry,
        edit: { scope: base, id, expectedRevision: null, entry, revision },
        sourceRecord: { id: sourceId, scope: base, objectId: id, payload: item.content, locator: undefined, learnedAt: now, aliases, signatures },
      });
    }
    const batchSize = 1000;
    for (let offset = 0; offset < pending.length; offset += batchSize) {
      const chunk = pending.slice(offset, offset + batchSize);
      const operationId = randomUUID();
      const edits = chunk.map((item) => item.edit);
      const sources = chunk.map((item) => item.sourceRecord);
      const journal = chunk.map((item) => ({
        scope: base,
        operationId,
        action: 'create',
        id: item.entry.id,
        at: now,
        writer: writer.writer,
        before: null,
        beforeRevision: null,
        afterRevision: item.entry.revision,
      }));
      try {
        const receipt = await this.persistence.commit({
          operationId,
          request: JSON.stringify({ action: 'importLorebook', base, offset, ids: chunk.map((item) => item.entry.id) }),
          expectedGeneration: generation,
          edits,
          sources,
          journal,
          result: { operationId, count: chunk.length },
        });
        generation = receipt.generation;
      } catch (error) {
        if ((error as { code?: string }).code === 'revision_conflict') fail('revision_conflict', (error as Error).message);
        throw error;
      }
      for (const item of chunk) {
        this.emitter.fire({ scope, id: item.entry.id, operationId, beforeStatus: undefined, afterStatus: item.entry.status });
        result.push({ entry: item.entry, operationId });
      }
      this.queryViewCache.clear();
    }
    return result;
  }
}

registerScopedService(LifecycleScope.App, ISqliteMemoryStore, SqliteMemoryStore, ScopeActivation.OnDemand, 'memory');
