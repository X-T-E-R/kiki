import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import {
  AGENT_WIRE_RECORD_KEY,
  IAppendLogStore,
  IBootstrapService,
  IEventService,
  IFileSystemStorageService,
  ILogService,
  IQueryStore,
  IRequestGovernance,
  IRetainedUsageService,
  ISessionIndex,
  ISessionIndexMirror,
  IInstantiationService,
  IUsageFactStore,
  IUsageReadModel,
  IWorkspaceService,
  type IBootstrapService as Bootstrap,
  type Scope,
  type SessionSummary,
  type WireRecord,
} from '@kiki/agent-core-v2';
import { FileStorageService } from '@kiki/agent-core-v2/persistence/backends/node-fs/fileStorageService';
import { AppendLogStore } from '@kiki/agent-core-v2/persistence/backends/node-fs/appendLogStore';
import { IAtomicDocumentStore } from '@kiki/agent-core-v2/persistence/interface/atomicDocumentStore';
import { JsonAtomicDocumentStore } from '@kiki/agent-core-v2/persistence/backends/node-fs/atomicDocumentStore';
import { SqliteQueryStore } from '@kiki/agent-core-v2/persistence/backends/sqlite/sqliteQueryStore';
import { drainQueryStoreDisposals } from '@kiki/agent-core-v2/persistence/queryStoreDisposals';
import { SqliteUsageReadModel } from '@kiki/agent-core-v2/persistence/backends/sqlite/sqliteUsageReadModel';
import { UsageFactStore } from '@kiki/agent-core-v2/app/usageFacts/usageFactStore';
import { RetainedUsageService } from '@kiki/agent-core-v2/app/retainedUsage/retainedUsageService';
import { EventService } from '@kiki/agent-core-v2/app/event/eventService';
import { SyncDescriptor } from '@kiki/agent-core-v2/_base/di/descriptors';
import { TestInstantiationService } from '@kiki/agent-core-v2/_base/di/test';
import { stubLog } from '../../agent-core-v2/test/_base/log/stubs';
import { stubSessionIndexMirror } from '../../agent-core-v2/test/app/sessionIndex/stubs';
import { usageImportBundleSchema, type ModelPriceOverride, type UsageImportBundle, type UsageResponse } from '@kiki/protocol';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { IModelPricingService, type IModelPricingService as Pricing } from '../src/pricing/modelPricingService';
import { registerV2UsageRoutes, type UsageImportPeerTransferOptions } from '../src/routes/v2/usage';
import { UsageAggregationService } from '../src/usage/usageAggregationService';

const SENTINEL = 'SECRET_HOST_PATH_PROMPT_TITLE_CWD';
const T = Date.UTC(2026, 0, 1);
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).toReversed()) await close(); });

interface EnvelopeWire<T> {
  code: number;
  msg: string;
  data: T;
  request_id: string;
}

function usageRecord(time: number, model: string, inputOther: number, attribution: Record<string, unknown> = {}): WireRecord {
  return {
    type: 'usage.record',
    time,
    model,
    usageKnown: true,
    usage: { inputOther, output: 3, inputCacheRead: 4, inputCacheCreation: 5 },
    prompt: SENTINEL,
    reply: SENTINEL,
    ...attribution,
  };
}

function mutablePricing(initial: Record<string, ModelPriceOverride> = {}): Pricing & { readonly stored: Record<string, ModelPriceOverride> } {
  const stored: Record<string, ModelPriceOverride> = { ...initial };
  return {
    stored,
    _serviceBrand: undefined,
    ready: Promise.resolve(),
    getPricing: async () => ({ items: [], overrides: structuredClone(stored) }),
    setPricing: async (update) => {
      for (const [model, price] of Object.entries(update.overrides)) {
        if (price === null) delete stored[model];
        else stored[model] = price;
      }
      return { items: [], overrides: structuredClone(stored) };
    },
    resolve: (model) => ({
      requestedModel: model,
      catalogModel: model,
      strategy: 'exact',
      currency: 'USD',
      prices: {
        inputCostPerToken: 1e-6,
        outputCostPerToken: 1e-6,
        cacheReadInputTokenCost: 1e-7,
        cacheCreationInputTokenCost: 1e-6,
      },
    }),
    calculate: (model, usage) => (usage.inputOther ?? 0) * 1e-6 + (usage.output ?? 0) * 1e-6 + (usage.inputCacheRead ?? 0) * 1e-7 + (usage.inputCacheCreation ?? 0) * 1e-6,
    refreshNow: async () => false,
    status: () => ({ source: 'empty', keys: 1 }),
  };
}

async function fixture(
  seedSessions: SessionSummary[],
  pricing: Pricing,
  workspaces: Record<string, string> = {},
  usagePeerTransfer?: UsageImportPeerTransferOptions['usagePeerTransfer'],
) {
  const home = await mkdtemp(join(tmpdir(), 'kiki-usage-import-'));
  cleanup.push(() => rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const storage = new FileStorageService(home, 0o700, 0o600);
  const append = new AppendLogStore(storage);
  cleanup.push(async () => { await append.flush(); await append.dispose(); });
  const bootstrap = { homeDir: home, scope: (name: string) => name, credentialsHomeDir: home, cacheDir: join(home, 'cache') } as Bootstrap;
  const ix = new TestInstantiationService();
  const log = stubLog();
  ix.stub(IBootstrapService, bootstrap);
  ix.stub(IFileSystemStorageService, storage);
  ix.stub(IAppendLogStore, append);
  ix.stub(ILogService, log);
  ix.set(IEventService, new SyncDescriptor(EventService));
  ix.set(IUsageReadModel, new SyncDescriptor(SqliteUsageReadModel));
  ix.set(IRetainedUsageService, new SyncDescriptor(RetainedUsageService));
  ix.set(IAtomicDocumentStore, new SyncDescriptor(JsonAtomicDocumentStore));
  ix.set(IQueryStore, new SyncDescriptor(SqliteQueryStore));
  ix.set(IUsageFactStore, new SyncDescriptor(UsageFactStore));
  const model = ix.get(IUsageReadModel);
  cleanup.push(async () => { await model.close(); await ix.dispose(); await drainQueryStoreDisposals(); });
  const retained = ix.get(IRetainedUsageService);
  const facts = ix.get(IUsageFactStore);
  const sessions = [...seedSessions];
  const index = {
    _serviceBrand: undefined,
    get: async (id: string) => sessions.find((session) => session.id === id),
    listRecent: async (query: { before?: string; limit?: number; workspaceIds?: readonly string[] }) => {
      const pool = query.workspaceIds === undefined ? sessions : sessions.filter((session) => query.workspaceIds!.includes(session.workspaceId));
      const start = query.before === undefined ? 0 : pool.findIndex((session) => session.id === query.before) + 1;
      const items = pool.slice(start, start + (query.limit ?? 100));
      return { items, nextCursor: start + items.length < pool.length ? items.at(-1)?.id : undefined };
    },
  };
  const workspaceService = {
    _serviceBrand: undefined,
    findRegisteredById: async (id: string) => id in workspaces
      ? { id, root: `/workspaces/${id}`, name: workspaces[id]!, createdAt: T, lastOpenedAt: T, pinned: false }
      : undefined,
  };
  const governance = { _serviceBrand: undefined, snapshot: () => ({}), agentSnapshot: () => ({}) };
  const services = new Map<unknown, unknown>([
    [ISessionIndexMirror, stubSessionIndexMirror()],
    [IInstantiationService, ix],
    [IFileSystemStorageService, storage],
    [IRetainedUsageService, retained],
    [ISessionIndex, index],
    [IModelPricingService, pricing],
    [IBootstrapService, bootstrap],
    [IAppendLogStore, append],
    [IUsageFactStore, facts],
    [IUsageReadModel, model],
    [IQueryStore, ix.get(IQueryStore)],
    [ILogService, log],
    [IWorkspaceService, workspaceService],
    [IRequestGovernance, governance],
  ]);
  const core = { accessor: { get: (key: unknown) => services.get(key) } } as Scope;
  const aggregation = new UsageAggregationService(core, Date.now, {});
  cleanup.push(async () => { aggregation.dispose(); });
  const app = Fastify();
  app.setValidatorCompiler(() => () => true);
  app.setSerializerCompiler(() => (data) => JSON.stringify(data));
  await app.register(async (api) => {
    registerV2UsageRoutes(api, core, { usagePeerTransfer });
  }, { prefix: '/api' });
  await app.listen({ port: 0, host: '127.0.0.1' });
  cleanup.push(() => app.close());
  const address = app.server.address();
  if (address === null || typeof address === 'string') throw new Error('missing-rest-address');
  const base = `http://127.0.0.1:${address.port}`;
  const write = async (workspaceId: string, session: string, agent: string, records: readonly WireRecord[]) =>
    append.rewrite(`sessions/${workspaceId}/${session}/agents/${agent}`, AGENT_WIRE_RECORD_KEY, records);
  return { home, core, app, base, retained, sessions, write, aggregation };
}

async function post<T>(app: FastifyInstance, path: string, body?: unknown): Promise<EnvelopeWire<T>> {
  const response = await app.inject({ method: 'POST', url: path, payload: body ?? {} });
  return JSON.parse(response.body) as EnvelopeWire<T>;
}

async function get<T>(app: FastifyInstance, path: string): Promise<EnvelopeWire<T>> {
  const response = await app.inject({ method: 'GET', url: path });
  return JSON.parse(response.body) as EnvelopeWire<T>;
}

function ledgerLines(bundle: UsageImportBundle): Record<string, unknown>[] {
  return gunzipSync(Buffer.from(bundle.ledger_gzip_base64, 'base64')).toString('utf8').split('\n').filter((row) => row.length > 0).map((row) => JSON.parse(row) as Record<string, unknown>);
}

function usageSummary(response: UsageResponse) {
  return {
    tokens: response.summary.tokens,
    requests: response.summary.request_count,
    turns: response.summary.turn_count,
    sessions: response.summary.session_count,
  };
}

describe('usage import end to end', () => {
  it('exports sanitized bundles and imports them with filtering, idempotent rewrite and clean removal', { timeout: 120_000 }, async () => {
    const sourceSessions: SessionSummary[] = [
      { id: 'live-alpha', workspaceId: 'ws-alpha', createdAt: T, updatedAt: T + 1000, archived: false, title: SENTINEL, cwd: SENTINEL, lastPrompt: SENTINEL, custom: { secret: SENTINEL } },
      { id: 'live-beta', workspaceId: 'ws-beta', createdAt: T, updatedAt: T + 1000, archived: false },
      { id: 'live-private', workspaceId: 'ws-alpha', createdAt: T, updatedAt: T + 1000, archived: false, private: true },
    ];
    const sourcePricing = mutablePricing({
      'kimi-x1': { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, currency: 'USD' },
      'other-model': { input_cost_per_token: 3e-6, output_cost_per_token: 4e-6, currency: 'USD' },
    });
    const source = await fixture(sourceSessions, sourcePricing, { 'ws-alpha': 'Alpha Project', 'ws-beta': 'Beta Lab' });
    const targetPricing = mutablePricing();
    const target = await fixture([], targetPricing);

    await source.write('ws-alpha', 'live-alpha', 'main', [
      usageRecord(T + 100, 'kimi-x1', 1000, { turnId: 1, agentId: 'main', provider: 'moonshot', modelAlias: 'alias-x', profileName: 'coder' }),
      usageRecord(T + 200, 'kimi-x1', 2000, { turnId: 2, agentId: 'main', provider: 'moonshot', modelAlias: 'alias-x', profileName: 'coder' }),
    ]);
    await source.write('ws-alpha', 'live-alpha', 'child-agent-secret-name', [
      usageRecord(T + 300, 'kimi-x1', 4000, { turnId: 2, agentId: 'child-agent-secret-name', parentAgentId: 'main', provider: 'moonshot', modelAlias: 'alias-x', profileName: 'coder' }),
    ]);
    await source.write('ws-beta', 'live-beta', 'main', [
      usageRecord(T + 100, 'other-model', 800, { turnId: 5, agentId: 'main', provider: 'other-provider' }),
    ]);
    await source.write('ws-alpha', 'live-private', 'main', [
      usageRecord(T + 100, 'kimi-x1', 99999, { turnId: 1, agentId: 'main', provider: 'moonshot' }),
    ]);

    const exported = await post<UsageImportBundle>(source.app, '/api/usage/imports:export', { source_id: 'srcbox', label: 'SrcBox' });
    expect(exported.code).toBe(0);
    const bundle = usageImportBundleSchema.parse(exported.data);
    expect(bundle.source_id).toBe('srcbox');
    expect(bundle.session_count).toBe(2);
    expect(bundle.record_count).toBe(4);
    expect(bundle.total_tokens).toBe(1000 + 2000 + 4000 + 800 + 4 * 12);
    expect(bundle.pricing_overrides).toHaveProperty('kimi-x1');
    expect(bundle.pricing_overrides).toHaveProperty('other-model');

    const lines = ledgerLines(bundle);
    const metas = lines.filter((line) => line['kind'] === 'meta');
    expect(metas).toHaveLength(2);
    for (const meta of metas) {
      const serialized = JSON.stringify(meta);
      expect(serialized).not.toContain(SENTINEL);
      expect(meta).not.toHaveProperty('cwd');
      expect(meta).not.toHaveProperty('lastPrompt');
      expect(meta).not.toHaveProperty('custom');
      expect(meta['deleted']).toBe(true);
      expect(meta['complete']).toBe(true);
    }
    const alphaMeta = metas.find((meta) => String(meta['title']).includes('Alpha Project'));
    expect(alphaMeta).toBeDefined();
    expect(String(alphaMeta!['title'])).toContain('[SrcBox] Alpha Project');
    const betaMeta = metas.find((meta) => !String(meta['title']).includes('Alpha Project'));
    expect(betaMeta).toBeDefined();
    expect(String(betaMeta!['title'])).toContain('[SrcBox] Beta Lab');
    const records = lines.filter((line) => line['kind'] === 'record').map((line) => line['record'] as Record<string, unknown>);
    expect(records).toHaveLength(4);
    for (const record of records) {
      expect(JSON.stringify(record)).not.toContain(SENTINEL);
      expect(record).not.toHaveProperty('executorId');
    }
    const subRecord = records.find((record) => record['agentId'] !== 'main' && record['agentId'] !== undefined);
    expect(subRecord).toBeDefined();
    expect(String(subRecord!['agentId'])).toMatch(/^sub_[0-9a-f]{10}$/);
    expect(subRecord!['parentAgentId']).toBe('main');
    const sessionHeaders = lines.filter((line) => line['kind'] === 'session');
    expect(sessionHeaders.every((line) => String(line['id']).startsWith('imported:srcbox:'))).toBe(true);
    expect(sessionHeaders.every((line) => String(line['workspaceId']).startsWith('[SrcBox] '))).toBe(true);

    const put = await source.app.inject({ method: 'PUT', url: '/api/usage/imports/otherbox', payload: bundle });
    expect((JSON.parse(put.body) as EnvelopeWire<null>).code).toBe(40001);

    const imported = await target.app.inject({ method: 'PUT', url: '/api/usage/imports/srcbox', payload: bundle });
    const importedEnvelope = JSON.parse(imported.body) as EnvelopeWire<Record<string, unknown>>;
    expect(importedEnvelope.code).toBe(0);
    expect(importedEnvelope.data['source_id']).toBe('srcbox');
    expect(importedEnvelope.data['record_count']).toBe(4);
    expect(targetPricing.stored['kimi-x1']).toEqual({ input_cost_per_token: 1e-6, output_cost_per_token: 2e-6, currency: 'USD' });
    expect(targetPricing.stored['other-model']).toEqual({ input_cost_per_token: 3e-6, output_cost_per_token: 4e-6, currency: 'USD' });

    const readUsage = async (query = ''): Promise<UsageResponse> => {
      for (let attempt = 0; attempt < 10; attempt++) {
        const response = await get<UsageResponse>(target.app, `/api/usage${query}`);
        expect(response.code).toBe(0);
        if (response.data.reliability.complete) return response.data;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const final = await get<UsageResponse>(target.app, `/api/usage${query}`);
      return final.data;
    };

    const all = await readUsage('?include_archived=true');
    expect(usageSummary(all)).toEqual({
      tokens: { input_other: 1000 + 2000 + 4000 + 800, output: 12, input_cache_read: 16, input_cache_creation: 20 },
      requests: 4,
      turns: 4,
      sessions: 2,
    });

    const groupTotals = (response: UsageResponse): Map<string, number> => {
      const totals = new Map<string, number>();
      for (const bucket of response.trend) {
        for (const group of bucket.groups) {
          totals.set(group.key, (totals.get(group.key) ?? 0) + group.tokens.input_other);
        }
      }
      return totals;
    };

    const byWorkspace = await readUsage('?dimension=project&include_archived=true');
    expect([...groupTotals(byWorkspace).entries()].toSorted()).toEqual([['[SrcBox] Alpha Project', 7000], ['[SrcBox] Beta Lab', 800]]);

    const byProvider = await readUsage('?dimension=provider&include_archived=true');
    expect([...groupTotals(byProvider).entries()].toSorted()).toEqual([['provider:"moonshot"', 7000], ['provider:"other-provider"', 800]]);

    const byProfile = await readUsage('?dimension=profile&include_archived=true');
    expect(groupTotals(byProfile).get('profile:"coder"')).toBe(7000);

    const byModel = await readUsage('?dimension=model&include_archived=true');
    expect(groupTotals(byModel).get('alias-x')).toBe(7000);

    const workspaceFiltered = await readUsage(`?include_archived=true&workspace.id=${encodeURIComponent('[SrcBox] Alpha Project')}`);
    expect(usageSummary(workspaceFiltered).tokens.input_other).toBe(7000);

    const alphaSession = sessionHeaders.find((line) => String(line['workspaceId']) === '[SrcBox] Alpha Project');
    expect(all.sessions.items.some((item) => item.id === alphaSession!['id'])).toBe(true);
    expect(all.sessions.items.every((item) => item.deleted)).toBe(true);

    const reimport = await target.app.inject({ method: 'PUT', url: '/api/usage/imports/srcbox', payload: bundle });
    expect((JSON.parse(reimport.body) as EnvelopeWire<unknown>).code).toBe(0);
    const afterReimport = await readUsage('?include_archived=true');
    expect(usageSummary(afterReimport)).toEqual(usageSummary(all));

    const listed = await get<{ sources: Record<string, unknown>[] }>(target.app, '/api/usage/imports');
    expect(listed.code).toBe(0);
    expect(listed.data.sources).toHaveLength(1);
    expect(listed.data.sources[0]?.['source_id']).toBe('srcbox');

    const removed = await target.app.inject({ method: 'DELETE', url: '/api/usage/imports/srcbox' });
    expect((JSON.parse(removed.body) as EnvelopeWire<{ removed: boolean }>).data.removed).toBe(true);
    const afterRemove = await readUsage('?include_archived=true');
    expect(afterRemove.summary.request_count).toBe(0);

    const removedAgain = await target.app.inject({ method: 'DELETE', url: '/api/usage/imports/srcbox' });
    expect((JSON.parse(removedAgain.body) as EnvelopeWire<{ removed: boolean }>).data.removed).toBe(false);
  });

  it('merges all workspaces under the target workspace label and honors anonymized numbering', { timeout: 120_000 }, async () => {
    const sourceSessions: SessionSummary[] = [
      { id: 'merge-a', workspaceId: 'ws-a', createdAt: T, updatedAt: T + 1000, archived: false },
      { id: 'merge-b', workspaceId: 'ws-b', createdAt: T, updatedAt: T + 1000, archived: false },
    ];
    const source = await fixture(sourceSessions, mutablePricing(), { 'ws-a': 'Secret Project Alpha' });
    await source.write('ws-a', 'merge-a', 'main', [usageRecord(T + 100, 'kimi-x1', 100, { turnId: 1, agentId: 'main' })]);
    await source.write('ws-b', 'merge-b', 'main', [usageRecord(T + 100, 'kimi-x1', 200, { turnId: 1, agentId: 'main' })]);

    const merged = await post<UsageImportBundle>(source.app, '/api/usage/imports:export', { source_id: 'srcbox', label: 'SrcBox', target_workspace_label: 'Combined' });
    expect(merged.code).toBe(0);
    const mergedLines = ledgerLines(usageImportBundleSchema.parse(merged.data));
    const headers = mergedLines.filter((line) => line['kind'] === 'session');
    expect(headers).toHaveLength(2);
    expect(new Set(headers.map((line) => line['workspaceId']))).toEqual(new Set(['[SrcBox] Combined']));
    expect(new Set(headers.map((line) => line['id'])).size).toBe(2);

    const anonymized = await post<UsageImportBundle>(source.app, '/api/usage/imports:export', { source_id: 'srcbox', label: 'SrcBox', anonymize_workspaces: true });
    expect(anonymized.code).toBe(0);
    const anonymizedLines = ledgerLines(usageImportBundleSchema.parse(anonymized.data));
    const anonymizedHeaders = anonymizedLines.filter((line) => line['kind'] === 'session');
    expect(JSON.stringify(anonymizedHeaders)).not.toContain('Secret Project Alpha');
    expect(anonymizedHeaders.map((line) => String(line['workspaceId'])).every((workspace) => /^\[SrcBox\] Workspace #[12]$/.test(workspace))).toBe(true);
  });

  it('rejects tampered ledgers and invalid export selections', { timeout: 120_000 }, async () => {
    const source = await fixture([{ id: 'live-x', workspaceId: 'ws-x', createdAt: T, updatedAt: T, archived: false }], mutablePricing());
    const target = await fixture([], mutablePricing());
    await source.write('ws-x', 'live-x', 'main', [usageRecord(T + 100, 'kimi-x1', 100, { turnId: 1, agentId: 'main' })]);
    const exported = await post<UsageImportBundle>(source.app, '/api/usage/imports:export', { source_id: 'srcbox' });
    expect(exported.code).toBe(0);
    const bundle = usageImportBundleSchema.parse(exported.data);

    const lines = ledgerLines(bundle);
    const truncated = lines.slice(0, -1).map((line) => JSON.stringify(line)).join('\n');
    const { gzipSync } = await import('node:zlib');
    const tampered = { ...bundle, ledger_gzip_base64: gzipSync(truncated).toString('base64') };
    const tamperedPut = await target.app.inject({ method: 'PUT', url: '/api/usage/imports/srcbox', payload: tampered });
    expect((JSON.parse(tamperedPut.body) as EnvelopeWire<unknown>).code).toBe(40001);
    const listed = await get<{ sources: unknown[] }>(target.app, '/api/usage/imports');
    expect(listed.data.sources).toHaveLength(0);

    const garbage = { ...bundle, ledger_gzip_base64: Buffer.from('not a gzip stream').toString('base64') };
    const garbagePut = await target.app.inject({ method: 'PUT', url: '/api/usage/imports/srcbox', payload: garbage });
    expect((JSON.parse(garbagePut.body) as EnvelopeWire<unknown>).code).toBe(40001);

    const emptyExport = await post<unknown>(target.app, '/api/usage/imports:export', { source_id: 'emptybox' });
    expect(emptyExport.code).toBe(40001);

    const filtered = await post<UsageImportBundle>(source.app, '/api/usage/imports:export', { source_id: 'srcbox', workspace_ids: ['ws-other'] });
    expect(filtered.code).toBe(40001);
  });

  it('honors export selection filters through paired peer push and pull', { timeout: 120_000 }, async () => {
    const peerSessions: SessionSummary[] = [
      { id: 'peer-a', workspaceId: 'ws-a', createdAt: T, updatedAt: T + 1000, archived: false },
      { id: 'peer-b', workspaceId: 'ws-b', createdAt: T, updatedAt: T + 1000, archived: false },
    ];
    const peer = await fixture(peerSessions, mutablePricing(), { 'ws-a': 'Peer Alpha', 'ws-b': 'Peer Beta' });
    await peer.write('ws-a', 'peer-a', 'main', [
      usageRecord(T + 100, 'kimi-x1', 100, { turnId: 1, agentId: 'main' }),
      usageRecord(T + 5000, 'kimi-x1', 900, { turnId: 2, agentId: 'main' }),
    ]);
    await peer.write('ws-b', 'peer-b', 'main', [
      usageRecord(T + 200, 'kimi-x1', 800, { turnId: 1, agentId: 'main' }),
    ]);

    interface ForwardCall {
      readonly peerId: string;
      readonly operation: string;
      readonly body: unknown;
      readonly params?: Record<string, string>;
      readonly data?: unknown;
    }
    const forwards: ForwardCall[] = [];
    const usagePeerTransfer: NonNullable<UsageImportPeerTransferOptions['usagePeerTransfer']> = async (peerId, operation, body, params) => {
      const call: { peerId: string; operation: string; body: unknown; params?: Record<string, string>; data?: unknown } = { peerId, operation, body, ...(params !== undefined ? { params } : {}) };
      forwards.push(call);
      if (operation === 'usageImportExport') {
        const response = await peer.app.inject({ method: 'POST', url: '/api/usage/imports:export', payload: (body ?? {}) as Record<string, unknown> });
        const envelope = JSON.parse(response.body) as { code?: number; msg?: string; data?: unknown };
        call.data = envelope.data;
        return { status: response.statusCode, envelope };
      }
      if (operation === 'usageImportPut') {
        const bundle = body as { source_id: string };
        const response = await peer.app.inject({ method: 'PUT', url: `/api/usage/imports/${encodeURIComponent(bundle.source_id)}`, payload: body as Record<string, unknown> });
        const envelope = JSON.parse(response.body) as { code?: number; msg?: string; data?: unknown };
        call.data = envelope.data;
        return { status: response.statusCode, envelope };
      }
      throw new Error(`unexpected peer operation ${operation}`);
    };
    const local = await fixture([], mutablePricing(), {}, usagePeerTransfer);

    const pulled = await post<Record<string, unknown>>(local.app, '/api/usage/imports/peers/peerbox/pull', {
      source_id: 'peerbox', label: 'PeerBox', workspace_ids: ['ws-a'], start_at: T, end_at: T + 1000,
    });
    expect(pulled.code).toBe(0);
    expect(pulled.data['source_id']).toBe('peerbox');
    expect(pulled.data['record_count']).toBe(1);
    expect(pulled.data['total_tokens']).toBe(100 + 3 + 4 + 5);

    const exportForward = forwards.find((forward) => forward.operation === 'usageImportExport');
    expect(exportForward).toBeDefined();
    expect(exportForward!.peerId).toBe('peerbox');
    expect(exportForward!.body).toEqual({ source_id: 'peerbox', label: 'PeerBox', workspace_ids: ['ws-a'], start_at: T, end_at: T + 1000 });
    const pulledBundle = usageImportBundleSchema.parse(exportForward!.data);
    const pulledLines = ledgerLines(pulledBundle);
    expect(pulledLines.filter((line) => line['kind'] === 'session')).toHaveLength(1);
    const pulledRecords = pulledLines.filter((line) => line['kind'] === 'record');
    expect(pulledRecords).toHaveLength(1);
    expect((pulledRecords[0]!['record'] as { time: number }).time).toBe(T + 100);
    expect(JSON.stringify(pulledLines)).not.toContain('Peer Beta');

    const readUsage = async (app: typeof local.app, query = ''): Promise<UsageResponse> => {
      for (let attempt = 0; attempt < 10; attempt++) {
        const response = await get<UsageResponse>(app, `/api/usage${query}`);
        expect(response.code).toBe(0);
        if (response.data.reliability.complete) return response.data;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const final = await get<UsageResponse>(app, `/api/usage${query}`);
      return final.data;
    };
    const localAfterPull = await readUsage(local.app, '?include_archived=true');
    expect(usageSummary(localAfterPull).tokens.input_other).toBe(100);
    expect(usageSummary(localAfterPull).sessions).toBe(1);

    local.sessions.push(
      { id: 'local-x', workspaceId: 'ws-local-x', createdAt: T, updatedAt: T + 1000, archived: false },
      { id: 'local-y', workspaceId: 'ws-local-y', createdAt: T, updatedAt: T + 1000, archived: false },
    );
    await local.write('ws-local-x', 'local-x', 'main', [usageRecord(T + 300, 'kimi-x1', 300, { turnId: 1, agentId: 'main' })]);
    await local.write('ws-local-y', 'local-y', 'main', [usageRecord(T + 400, 'kimi-x1', 400, { turnId: 1, agentId: 'main' })]);

    const pushesBefore = forwards.filter((forward) => forward.operation === 'usageImportPut').length;
    const pushed = await post<Record<string, unknown>>(local.app, '/api/usage/imports/peers/peerbox/push', {
      source_id: 'localbox', label: 'LocalBox', session_ids: ['local-x'], end_at: T + 1000,
    });
    expect(pushed.code).toBe(0);
    const putForwards = forwards.filter((forward) => forward.operation === 'usageImportPut');
    expect(putForwards).toHaveLength(pushesBefore + 1);
    const pushedBundle = usageImportBundleSchema.parse(putForwards.at(-1)!.body);
    expect(pushedBundle.source_id).toBe('localbox');
    expect(pushedBundle.session_count).toBe(1);
    expect(pushedBundle.record_count).toBe(1);
    const pushedLines = ledgerLines(pushedBundle);
    const pushedRecords = pushedLines.filter((line) => line['kind'] === 'record');
    expect(pushedRecords).toHaveLength(1);
    expect((pushedRecords[0]!['record'] as { time: number }).time).toBe(T + 300);

    const peerAfterPush = await readUsage(peer.app, '?include_archived=true');
    expect(usageSummary(peerAfterPush).tokens.input_other).toBe(100 + 900 + 800 + 300);
    expect(usageSummary(peerAfterPush).sessions).toBe(3);
  });

  it('rejects the peers reserved source id through route params validation', async () => {
    const target = await fixture([], mutablePricing());
    const reserved = await target.app.inject({ method: 'DELETE', url: '/api/usage/imports/peers' });
    expect((JSON.parse(reserved.body) as EnvelopeWire<null>).code).toBe(40001);
  });
});
