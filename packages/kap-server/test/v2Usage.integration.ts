import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  IAppendLogStore,
  IInstantiationService,
  IRetainedUsageService,
  ISessionIndex,
  IUsageReadModel,
  LifecycleScope,
  MAIN_AGENT_ID,
  SessionTitleService,
  type SessionSummary,
} from '@kiki/agent-core-v2';
import { SyncDescriptor } from '@kiki/agent-core-v2/_base/di/descriptors';
import { ServiceCollection } from '@kiki/agent-core-v2/_base/di/serviceCollection';
import type { IAgentScopeHandle } from '@kiki/agent-core-v2/_base/di/scope';
import { Event } from '@kiki/agent-core-v2/_base/event';
import { AgentUsageService } from '@kiki/agent-core-v2/agent/usage/usageService';
import { IAgentUsageService } from '@kiki/agent-core-v2/agent/usage/usage';
import { IAgentProfileService } from '@kiki/agent-core-v2/agent/profile/profile';
import { IAgentScopeContext, makeAgentScopeContext } from '@kiki/agent-core-v2/agent/scopeContext/scopeContext';
import { IAgentStateService } from '@kiki/agent-core-v2/agent/state/agentState';
import { IEventDispatcher } from '@kiki/agent-core-v2/state/eventDispatcher';
import { AGENT_WIRE_RECORD_KEY } from '@kiki/agent-core-v2/wire/record';
import { ISessionContext, makeSessionContext } from '@kiki/agent-core-v2/session/sessionContext/sessionContext';
import { ISessionMetadata, type SessionMeta } from '@kiki/agent-core-v2/session/sessionMetadata/sessionMetadata';
import { IAgentLifecycleService } from '@kiki/agent-core-v2/session/agentLifecycle/agentLifecycle';
import { IEventService } from '@kiki/agent-core-v2/app/event/event';
import { IEventBus } from '@kiki/agent-core-v2/app/event/eventBus';
import { EventBusService } from '@kiki/agent-core-v2/app/event/eventBusService';
import { IAgentPromptService } from '@kiki/agent-core-v2/agent/prompt/prompt';
import { IFlagService } from '@kiki/agent-core-v2/app/flag/flag';
import { IConfigService } from '@kiki/agent-core-v2/app/config/config';
import { SESSION_TITLE_SECTION } from '@kiki/agent-core-v2/session/sessionTitle/configSection';
import { IModelCatalog } from '@kiki/agent-core-v2/kosong/model/catalog';
import type { ModelRequestEvent, ModelRequester } from '@kiki/agent-core-v2/kosong/model/modelRequester';
import { IProviderService } from '@kiki/agent-core-v2/kosong/provider/provider';
import { IOAuthService } from '@kiki/agent-core-v2/app/auth/auth';
import { IAgentTitlePromptSource } from '@kiki/agent-core-v2/session/sessionTitle/agentTitlePromptSource';
import { ISessionTitleService } from '@kiki/agent-core-v2/session/sessionTitle/sessionTitle';
import { HttpChannel } from '@kiki/klient/http';
import { usageAccountingSnapshotSchema, usageResponseSchema, usageRescanStatusSchema, type UsageResponse } from '@kiki/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IModelPricingService } from '../src/pricing/modelPricingService';
import { type RunningServer, startServer } from '../src/start';
import { UsageAggregationService } from '../src/usage/usageAggregationService';
import { UsageSourceTracker, type UsageSourceChange } from '../src/usage/usageSourceTracker';
import { usageRuntime } from '../src/usage/usageRuntime';
import { authedFetch } from './helpers/auth';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';

interface EnvelopeWire {
  code: number;
  msg: string;
  data: UsageResponse | null;
  request_id: string;
  details?: { path: string; message: string }[];
}

const DAY = 24 * 60 * 60 * 1000;
const BASE_TIME = Date.UTC(2026, 8, 1, 0, 0, 0);
const WS_A = 'ws_a';
const WS_B = 'ws_b';

const summaries: SessionSummary[] = [
  {
    id: 'session-high',
    workspaceId: WS_A,
    title: 'High',
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME + 3 * DAY,
    archived: false,
  },
  {
    id: 'session-low',
    workspaceId: WS_A,
    title: 'Low',
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME + 2 * DAY,
    archived: false,
  },
  {
    id: 'session-archived',
    workspaceId: WS_B,
    title: 'Archived',
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME + DAY,
    archived: true,
  },
];

function stubSessionIndex(): ISessionIndex {
  return {
    _serviceBrand: undefined,
    prepare: async () => ({ source: 'read-model', state: 'ready', generation: 1, degradedCount: 0 }),
    onDidChangeStatus: Event.None as ISessionIndex['onDidChangeStatus'],
    status: () => ({ source: 'read-model', state: 'ready', generation: 1, degradedCount: 0 }),
    listRecent: async (query) => {
      let items = summaries;
      if (query.workspaceIds !== undefined) {
        const allowed = new Set(query.workspaceIds);
        items = items.filter((item) => allowed.has(item.workspaceId));
      }
      const start = query.before === undefined
        ? 0
        : Math.max(0, items.findIndex((item) => item.id === query.before) + 1);
      const limit = query.limit ?? items.length;
      const page = items.slice(start, start + limit);
      return {
        items: page,
        nextCursor: start + page.length < items.length ? page.at(-1)?.id : undefined,
      };
    },
    get: async (id) => summaries.find((item) => item.id === id),
    archiveFamily: async () => [],
    count: async () => summaries.length,
    remove: async () => {},
  };
}

const pricingStub: IModelPricingService = {
  _serviceBrand: undefined,
  ready: Promise.resolve(),
  getPricing: async () => ({ items: [], overrides: {} }),
  setPricing: async () => ({ items: [], overrides: {} }),
  resolve: (model) => model === 'unknown-price' ? undefined : {
    requestedModel: model,
    catalogModel: model,
    strategy: 'exact',
    currency: 'USD',
    prices: {
      inputCostPerToken: 0.001,
      outputCostPerToken: 0.001,
      cacheReadInputTokenCost: 0.001,
      cacheCreationInputTokenCost: 0.001,
    },
  },
  calculate: (model, usage) => {
    if (model === 'unknown-price') return undefined;
    return (
      (usage.inputOther ?? 0) +
      (usage.output ?? 0) +
      (usage.inputCacheRead ?? 0) +
      (usage.inputCacheCreation ?? 0)
    ) / 1000;
  },
  refreshNow: async () => false,
  status: () => ({ source: 'empty', keys: 0 }),
};

async function writeWire(
  home: string,
  workspaceId: string,
  sessionId: string,
  agentId: string,
  records: readonly Record<string, unknown>[],
): Promise<void> {
  const dir = join(home, 'sessions', workspaceId, sessionId, 'agents', agentId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'wire.jsonl'), `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
}

function usageRecord(
  time: number,
  model: string,
  output: number,
  attribution: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'usage.record',
    time,
    model,
    usage: {
      inputOther: output,
      output,
      inputCacheRead: output,
      inputCacheCreation: output,
    },
    ...attribution,
  };
}

describe('server /api/usage', () => {
  let server: RunningServer | undefined;
  let home: string | undefined;
  let base = '';

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'kimi-server-v2-usage-'));
    await writeWire(home, WS_A, 'session-high', 'main', [
      usageRecord(BASE_TIME + 60 * 60 * 1000, 'billing-a', 100),
      {
        type: 'usage',
        time: BASE_TIME + 60 * 60 * 1000,
        model: 'billing-a',
        usage: {
          inputOther: 100_000,
          output: 100_000,
          inputCacheRead: 100_000,
          inputCacheCreation: 100_000,
        },
      },
      usageRecord(BASE_TIME + DAY + 60 * 60 * 1000, 'billing-a', 50, {
        turnId: 7,
        agentId: 'agent-child',
        parentAgentId: 'main',
        provider: 'example-provider',
        modelAlias: 'alias-a',
        profileName: 'worker',
      }),
    ]);
    await writeWire(home, WS_A, 'session-low', 'main', [
      usageRecord(BASE_TIME + 2 * DAY + 2 * 60 * 60 * 1000, 'unknown-price', 10, {
        turnId: 3,
        agentId: 'main',
        modelAlias: 'alias-b',
      }),
    ]);
    await writeWire(home, WS_B, 'session-archived', 'main', [
      usageRecord(BASE_TIME + 3 * DAY + 2 * 60 * 60 * 1000, 'billing-a', 25, {
        turnId: 9,
        agentId: 'archived-agent',
        modelAlias: 'alias-a',
      }),
    ]);
    server = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      logLevel: 'silent',
      seeds: [
        [ISessionIndex, stubSessionIndex()],
        [IModelPricingService, pricingStub],
      ],
    });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    if (home !== undefined) {
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as never);
      home = undefined;
    }
  });

  it('keeps ordinary session GET off the accounting flight and exposes independent bounded accounting', async () => {
    const core = (server as RunningServer).core;
    const service = usageRuntime(core).service;
    const index = core.accessor.get(ISessionIndex);
    const get = index.get.bind(index);
    vi.spyOn(index, 'get').mockImplementation(async (id) => {
      const row = await get(id);
      return row === undefined ? row : { ...row, cwd: home };
    });
    const accounting = vi.spyOn(service, 'readSessionAccounting');
    const point = await authedFetch(server as RunningServer, base, '/api/sessions/session-high');
    const row = await point.json() as { code: number; data: { usage?: { accounting?: unknown } } };
    expect(row.code).toBe(0);
    expect(usageAccountingSnapshotSchema.parse(row.data.usage?.accounting)).toMatchObject({ complete: false, freshness: 'unverified' });
    expect(accounting).not.toHaveBeenCalled();
    const channel = new HttpChannel({ endpoint: base, token: server!.localOwnerToken });
    try {
      const snapshot = await channel.rest.sessionUsageAccounting('session-high', { signal: AbortSignal.timeout(2_000) });
      expect(usageAccountingSnapshotSchema.parse(snapshot)).toMatchObject({ complete: true, freshness: 'current', tokens: { output: 150 } });
    } finally { await channel.close(); }
    expect(accounting).toHaveBeenCalledOnce();
    const repeated = await authedFetch(server as RunningServer, base, '/api/sessions/session-high');
    const saved = await repeated.json() as { data: { usage: { accounting: unknown } } };
    expect(usageAccountingSnapshotSchema.parse(saved.data.usage.accounting)).toMatchObject({ complete: true, freshness: 'current', tokens: { output: 150 } });
    expect(accounting).toHaveBeenCalledOnce();
    const missing = await authedFetch(server as RunningServer, base, '/api/usage/sessions/missing/accounting');
    expect((await missing.json() as { code: number }).code).toBe(40401);
  });

  it('refreshes warmed usage after committed live appends, external wire rewrites and new agents', async () => {
    const core = (server as RunningServer).core;
    const sources = new UsageSourceTracker(core);
    const service = new UsageAggregationService(core, Date.now, {}, sources);
    const changed: UsageSourceChange[] = [];
    sources.onDidChange((key) => { changed.push(key); });
    const readComplete = async (output: number): Promise<UsageResponse> => {
      let response = await service.query({});
      for (let attempt = 0; !response.reliability.complete && attempt < 4; attempt += 1) {
        expect([null, 'deadline']).toContain(response.reliability.incomplete_reason);
        await Reflect.get(service, 'modelPreparing');
        response = await service.query({});
      }
      if (!response.reliability.complete) expect([null, 'deadline']).toContain(response.reliability.incomplete_reason);
      expect(response.summary.tokens.output, JSON.stringify(changed)).toBe(output);
      expect(response.reliability).toMatchObject({ complete: true, incomplete_sessions: 0, incomplete_reason: null });
      return response;
    };
    try {
      expect(sources.ready).toBe(true);
      const cold = await readComplete(160);
      expect(await service.query({})).toEqual(cold);
      const logs = core.accessor.get(IAppendLogStore);
      const wireScope = `sessions/${WS_A}/session-high/agents/main`;
      logs.append(wireScope, 'wire.jsonl', usageRecord(BASE_TIME + 4 * DAY, 'billing-a', 7));
      await logs.flush(wireScope, 'wire.jsonl');
      await readComplete(167);
      await writeWire(home as string, WS_A, 'session-high', 'main', [usageRecord(BASE_TIME + DAY, 'billing-a', 5)]);
      await readComplete(15);
      await writeWire(home as string, WS_A, 'session-high', 'child', [usageRecord(BASE_TIME + DAY, 'billing-a', 3)]);
      await readComplete(18);
    } finally {
      service.dispose();
      sources.dispose();
    }
  });

  it('starts a full rescan through REST and exposes validated progress including archived sessions', async () => {
    const readStatus = async () => {
      const response = await authedFetch(server as RunningServer, base, '/api/usage/rescan');
      const envelope = await response.json() as { code: number; data: unknown };
      expect(envelope.code).toBe(0);
      return usageRescanStatusSchema.parse(envelope.data);
    };
    expect((await readStatus()).state).toBe('idle');
    const response = await authedFetch(server as RunningServer, base, '/api/usage/rescan', { method: 'POST' });
    const envelope = await response.json() as { code: number; data: unknown };
    expect(envelope.code).toBe(0);
    const started = usageRescanStatusSchema.parse(envelope.data);
    expect(started.state).toBe('running');
    const status = await vi.waitUntil(async () => {
      const current = await readStatus();
      return current.state === 'running' ? undefined : current;
    }, { timeout: 10_000, interval: 50 });
    expect(status).toMatchObject({ state: 'completed', total_sessions: 3, scanned_sessions: 3, scanned_records: 5, error: null });
    expect(status.finished_at).not.toBeNull();
    expect((await getData('?include_archived=true')).summary.session_count).toBe(3);
  });

  it('reads and writes user pricing through the validated public route and updates usage without wire changes', async () => {
    await server?.close();
    server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0,
      homeDir: home as string, logLevel: 'silent', seeds: [[ISessionIndex, stubSessionIndex()]] });
    base = `http://127.0.0.1:${server.port}`;
    const before = await getData();
    expect(before.reliability.unknown_price_models).toContain('billing-a');
    const prices = { input_cost_per_token: 0.01, output_cost_per_token: 0.02,
      cache_read_input_token_cost: 0.003, cache_creation_input_token_cost: 0.004, currency: 'USD' };
    const put = await authedFetch(server, base, '/api/usage/pricing', { method: 'PUT',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ overrides: { 'billing-a': prices } }) });
    const saved = await put.json() as EnvelopeWire;
    expect(saved.code).toBe(0);
    expect(saved.data).toMatchObject({ overrides: { 'billing-a': prices } });
    const read = await authedFetch(server, base, '/api/usage/pricing?model=billing-a&model=unknown-price');
    expect((await read.json() as EnvelopeWire).data).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ model: 'billing-a', source: 'override', matched_key: 'billing-a', prices }),
      expect.objectContaining({ model: 'unknown-price', source: 'unknown', prices: null }),
    ]) });
    const after = await getData();
    expect(after.summary.cost_usd_estimated).toBeCloseTo(150 * 0.037);
    expect(after.reliability.unknown_price_models).not.toContain('billing-a');
    for (const overrides of [
      { bad: { ...prices, output_cost_per_token: -1 } },
      { bad: { ...prices, currency: 'not-a-currency' } },
      { bad: { ...prices, extra: true } },
    ]) {
      const invalid = await authedFetch(server, base, '/api/usage/pricing', { method: 'PUT',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ overrides }) });
      expect((await invalid.json() as EnvelopeWire).code).toBe(40001);
    }
    const remove = await authedFetch(server, base, '/api/usage/pricing', { method: 'PUT',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ overrides: { 'billing-a': null } }) });
    expect((await remove.json() as EnvelopeWire).code).toBe(0);
    expect((await getData()).reliability.unknown_price_models).toContain('billing-a');
  });

  async function get(query = ''): Promise<{ status: number; body: EnvelopeWire }> {
    const response = await authedFetch(server as RunningServer, base, `/api/usage${query}`);
    return { status: response.status, body: (await response.json()) as EnvelopeWire };
  }

  async function getData(query = ''): Promise<UsageResponse> {
    const service = usageRuntime((server as RunningServer).core).service;
    const read = async (): Promise<UsageResponse> => {
      const { status, body } = await get(query);
      expect(status).toBe(200);
      expect(body.code).toBe(0);
      expect(typeof body.request_id).toBe('string');
      return usageResponseSchema.parse(body.data);
    };
    let data = await read();
    for (let attempt = 0; !data.reliability.complete && attempt < 4; attempt += 1) {
      expect([null, 'deadline']).toContain(data.reliability.incomplete_reason);
      await Reflect.get(service, 'modelPreparing');
      data = await read();
    }
    if (!data.reliability.complete) expect([null, 'deadline']).toContain(data.reliability.incomplete_reason);
    expect(data.reliability).toMatchObject({ complete: true, incomplete_reason: null });
    return data;
  }

  it('serves native source grouping and repeated profile filters with precise session attribution', async () => {
    const at = BASE_TIME + 10 * DAY;
    const identity = { modelAlias: 'shared-alias', agentId: 'same-agent' };
    await writeWire(home!, WS_A, 'session-high', 'main', [
      usageRecord(at - 1, 'billing-a', 99, { ...identity, provider: 'provider-a', profileName: 'explore' }),
      usageRecord(at, 'billing-a', 10, { ...identity, provider: 'provider-a', profileName: 'explore', turnId: 1 }),
      usageRecord(at + 1, 'billing-a', 20, { ...identity, provider: 'provider-b', profileName: 'general', turnId: 2 }),
      usageRecord(at + 2, 'billing-a', 5, identity),
      usageRecord(at + 3, 'unknown-price', 2, { ...identity, provider: 'provider-b', profileName: 'general' }),
      usageRecord(at + 10, 'billing-a', 99, { ...identity, provider: 'provider-a', profileName: 'explore' }),
    ]);
    await writeWire(home!, WS_A, 'session-low', 'main', [
      usageRecord(at, 'billing-a', 3, { ...identity, provider: 'provider-a', profileName: 'explore', turnId: 3 }),
    ]);
    const window = `range=custom&start_at=${at}&end_at=${at + 10}&workspace.id=${WS_A}&granularity=five_hour&timezone_offset_minutes=480`;
    const provider = await getData(`?${window}&dimension=provider`);
    expect(provider.query.profiles).toEqual([]);
    expect(provider.summary).toMatchObject({ cost_usd_estimated: 0.152, cost_unknown: true, session_count: 2 });
    expect(provider.trend[0]?.groups).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'provider:"provider-a"', provider: 'provider-a', cost_usd_estimated: expect.closeTo(0.052, 12) }),
      expect.objectContaining({ key: 'provider:"provider-b"', provider: 'provider-b', cost_usd_estimated: 0.08, cost_unknown: true }),
      expect.objectContaining({ key: 'provider:null', provider: null, cost_usd_estimated: 0.02 }),
    ]));
    const profile = await getData(`?${window}&dimension=profile`);
    expect(profile.summary).toEqual(provider.summary);
    expect(profile.trend[0]?.groups.map((group) => group.profile_name)).toEqual(['general', 'explore', null]);
    const filtered = await getData(`?${window}&dimension=profile&profile=explore&profile=explore&provider=provider-a&model=shared-alias&agent.id=same-agent&page_size=1`);
    expect(filtered.query).toMatchObject({ profiles: ['explore'], providers: ['provider-a'], models: ['shared-alias'] });
    expect(filtered.summary).toMatchObject({ cost_usd_estimated: expect.closeTo(0.052, 12), cost_unknown: false, session_count: 2 });
    expect(filtered.sessions.items[0]).toMatchObject({ id: 'session-high', usage: { cost_usd_estimated: 0.04 }, profile_names: ['explore'] });
    expect(filtered.trend[0]?.drilldown.sessions).toEqual([
      expect.objectContaining({ session_id: 'session-high', turn_ids: [1] }),
      expect.objectContaining({ session_id: 'session-low', turn_ids: [3] }),
    ]);
    const token = filtered.sessions.next_page_token;
    const next = await getData(`?${window}&dimension=profile&profile=explore&provider=provider-a&model=shared-alias&agent.id=same-agent&page_size=1&page_token=${token}`);
    expect(next.sessions.items[0]).toMatchObject({ id: 'session-low', usage: { cost_usd_estimated: 0.012 } });
    const changed = await get(`?${window}&dimension=profile&profile=general&provider=provider-a&model=shared-alias&agent.id=same-agent&page_size=1&page_token=${token}`);
    expect(changed.body.code).toBe(40922);
    const repeated = await getData(`?${window}&dimension=profile&profile=general&profile=explore`);
    expect(repeated.query.profiles).toEqual(['explore', 'general']);
    expect(repeated.summary.cost_usd_estimated).toBeCloseTo(0.132);
    expect(repeated.trend[0]?.groups).toHaveLength(2);
    expect((await get('?dimension=profile&profile=')).body.code).toBe(40001);
  });

  it('carries wire accounting provenance through the public response without hiding unpriced tokens', async () => {
    const at = BASE_TIME + 10 * DAY;
    await writeWire(home!, WS_A, 'session-high', 'main', [
      usageRecord(at, 'billing-a', 0, { usageKnown: false }),
      usageRecord(at + 1, 'billing-a', 0),
      usageRecord(at + 2, 'billing-a', 0, { usageKnown: true }),
      usageRecord(at + 3, 'billing-a', 5, { usageKnown: true }),
      usageRecord(at + 4, 'unknown-price', 2, { usageKnown: true }),
    ]);
    const data = await getData(`?range=custom&start_at=${at}&end_at=${at + 10}`);
    expect(data.summary).toMatchObject({
      tokens: { input_other: 7, output: 7, input_cache_read: 7, input_cache_creation: 7 },
      tokens_unknown: true,
      cost_unknown: true,
      cost_usd_estimated: 0.02,
    });
    expect(data.reliability.usage_coverage).toEqual({ known_records: 3, missing_records: 1, legacy_zero_records: 1 });
    expect(data.reliability.unknown_price_models).toEqual(['unknown-price']);
    expect(data.sessions.items[0]?.usage.tokens_unknown).toBe(true);
    const knownZero = await getData(`?range=custom&start_at=${at + 2}&end_at=${at + 3}`);
    expect(knownZero.summary).toMatchObject({ tokens_unknown: false, cost_unknown: false, cost_usd_estimated: 0 });
    expect(knownZero.reliability.usage_coverage).toEqual({ known_records: 1, missing_records: 0, legacy_zero_records: 0 });
  });

  it('defaults to all history, attributes legacy records to unknown, and ignores context usage events', async () => {
    const data = await getData();

    expect(data.query).toMatchObject({
      granularity: 'day',
      dimension: 'model',
      include_archived: false,
      range: { preset: 'all', start_at: null, end_at: null, defaulted_to_all_history: true },
    });
    expect(data.summary.tokens).toEqual({
      input_other: 160,
      output: 160,
      input_cache_read: 160,
      input_cache_creation: 160,
    });
    expect(data.summary.session_count).toBe(2);
    expect(data.trend.map((bucket) => bucket.start_at)).toEqual([
      BASE_TIME,
      BASE_TIME + DAY,
      BASE_TIME + 2 * DAY,
    ]);
    expect(data.trend[0]?.groups[0]).toMatchObject({
      key: 'unknown',
      provider: null,
      model_alias: null,
      agent_id: null,
    });
    expect(data.trend[0]?.drilldown.sessions).toEqual([
      {
        session_id: 'session-high',
        turn_ids: [],
        turn_count: 0,
        unknown_turn_records: 1,
        turn_ids_truncated: false,
      },
    ]);
    expect(data.trend.map((bucket) => [bucket.turn_count, bucket.request_count])).toEqual([
      [0, 1], [1, 1], [1, 1],
    ]);
    expect(data.sessions.items.find((item) => item.id === 'session-high')).toMatchObject({
      primary_model: 'billing-a',
      profile_names: ['worker'],
    });
    expect(data.reliability.unknown_price_models).toEqual(['unknown-price']);
    expect(data.reliability.includes_deleted_sessions).toBe(false);
  });

  it('combines granularity, custom range, agent dimension, workspace, and archive filters', async () => {
    const query = new URLSearchParams({
      granularity: 'five_hour',
      range: 'custom',
      dimension: 'agent',
      'workspace.id': WS_B,
      include_archived: 'true',
      start_at: String(BASE_TIME + 3 * DAY),
      end_at: String(BASE_TIME + 4 * DAY),
    });
    const data = await getData(`?${query}`);

    expect(data.query).toMatchObject({
      granularity: 'five_hour',
      dimension: 'agent',
      workspace_ids: [WS_B],
      include_archived: true,
    });
    expect(data.summary.session_count).toBe(1);
    expect(data.trend).toHaveLength(1);
    expect(data.trend[0]?.groups[0]?.key).toBe('archived-agent');
    expect(data.trend[0]?.drilldown).toEqual({
      sessions: [
        {
          session_id: 'session-archived',
          turn_ids: [9],
          turn_count: 1,
          unknown_turn_records: 0,
          turn_ids_truncated: false,
        },
      ],
      sessions_truncated: false,
    });
    expect(data.sessions.items[0]).toMatchObject({ id: 'session-archived', archived: true });
  });

  it('uses east-positive timezone offsets for day bucket boundaries', async () => {
    const east = await getData(
      `?workspace.id=${WS_A}&granularity=day&timezone_offset_minutes=480`,
    );
    expect(east.trend.map((bucket) => bucket.start_at)).toEqual([
      BASE_TIME - 8 * 60 * 60 * 1000,
      BASE_TIME + DAY - 8 * 60 * 60 * 1000,
      BASE_TIME + 2 * DAY - 8 * 60 * 60 * 1000,
    ]);

    const west = await getData(
      `?workspace.id=${WS_A}&granularity=day&timezone_offset_minutes=-300`,
    );
    expect(west.trend.map((bucket) => bucket.start_at)).toEqual([
      BASE_TIME - 19 * 60 * 60 * 1000,
      BASE_TIME + DAY - 19 * 60 * 60 * 1000,
      BASE_TIME + 2 * DAY - 19 * 60 * 60 * 1000,
    ]);
  });

  it('sorts session details by estimated cost and paginates with condition-bound tokens', async () => {
    const first = await getData('?page_size=1');
    expect(first.sessions.items.map((item) => item.id)).toEqual(['session-high']);
    expect(first.sessions.has_more).toBe(true);
    expect(first.sessions.next_page_token).not.toBeNull();

    const second = await getData(`?page_size=1&page_token=${first.sessions.next_page_token}`);
    expect(second.sessions.items.map((item) => item.id)).toEqual(['session-low']);
    expect(second.sessions.has_more).toBe(false);

    const drifted = await get(`?page_size=1&dimension=agent&page_token=${first.sessions.next_page_token}`);
    expect(drifted.status).toBe(200);
    expect(drifted.body.code).toBe(40922);
    expect(drifted.body.data).toBeNull();
  });

  it('returns validation envelopes for invalid custom ranges', async () => {
    const { status, body } = await get('?range=custom&start_at=100');
    expect(status).toBe(200);
    expect(body.code).toBe(40001);
    expect(body.data).toBeNull();
    expect(body.details).toContainEqual({ path: 'end_at', message: 'end_at is required for custom range' });
  });

  it('surfaces live subagent wire writes and real SessionTitleService.generateTitle usage in /api/usage while isolating private and ephemeral titles from opt-out exports', async () => {
    const core = (server as RunningServer).core;
    const logs = core.accessor.get(IAppendLogStore);
    const retained = core.accessor.get(IRetainedUsageService);

    const baseline = await getData();
    expect(baseline.summary.tokens.output).toBe(160);

    const subScope = `sessions/${WS_A}/session-high/agents/agent-live-sub`;
    logs.append(subScope, 'wire.jsonl', {
      ...usageRecord(BASE_TIME + 4 * DAY, 'billing-a', 19, { turnId: 11, agentId: 'agent-live-sub', modelAlias: 'alias-a' }),
      usageScope: 'turn',
      executorId: 'native',
    });
    await logs.flush(subScope, 'wire.jsonl');

    const runTitle = async (opts: { sessionId: string; output: number; isPrivate?: boolean; ephemeral?: boolean }): Promise<void> => {
      const sessionScope = opts.ephemeral ? `ephemeral/${WS_A}/${opts.sessionId}` : `sessions/${WS_A}/${opts.sessionId}`;
      const wireScope = `${sessionScope}/agents/${MAIN_AGENT_ID}`;
      const ctx = makeSessionContext({
        sessionId: opts.sessionId,
        workspaceId: WS_A,
        sessionDir: join(home!, sessionScope),
        sessionScope,
        cwd: home!,
        ephemeral: opts.ephemeral === true,
        isPrivate: () => opts.isPrivate === true,
      });
      let meta: SessionMeta = { id: opts.sessionId, createdAt: BASE_TIME, updatedAt: BASE_TIME + 4 * DAY, archived: false };
      const metadata: ISessionMetadata = {
        _serviceBrand: undefined,
        ready: Promise.resolve(),
        onDidChangeMetadata: () => ({ dispose: () => {} }),
        read: async () => meta,
        drain: async () => {},
        snapshot: () => meta,
        getAgentExecutor: async () => 'native',
        usage: () => meta.usage,
        recordUsage: () => {},
        update: async (patch) => { meta = { ...meta, ...patch }; },
        setTitle: async (title) => { meta = { ...meta, title, titleKind: 'custom' }; },
        setGeneratedTitleIfUncustomized: async (title) => { meta = { ...meta, title, titleKind: 'generated' }; return true; },
        setArchived: async (archived) => { meta = { ...meta, archived }; },
        registerAgent: async () => {},
        updateAgent: async () => {},
      };
      let localIx!: IInstantiationService;
      const mainAgent: IAgentScopeHandle = {
        id: MAIN_AGENT_ID,
        kind: LifecycleScope.Agent,
        accessor: { get: (id) => localIx.invokeFunction((accessor) => accessor.get(id)) },
        dispose: () => undefined,
      };
      const localServices = new ServiceCollection();
      const setPartial = <T>(id: Parameters<ServiceCollection['set']>[0], value: Partial<T>): void => {
        localServices.set(id, value as T);
      };
      localServices.set(ISessionContext, ctx);
      localServices.set(ISessionMetadata, metadata);
      localServices.set(IAgentScopeContext, makeAgentScopeContext({ agentId: MAIN_AGENT_ID, agentScope: wireScope }));
      setPartial<IAgentLifecycleService>(IAgentLifecycleService, {
        get: () => mainAgent,
        onDidCreate: () => ({ dispose: () => {} }),
        onDidDispose: () => ({ dispose: () => {} }),
      });
      const stateValues = new Map<string, unknown>([['turn', { nextTurnId: 1 }]]);
      setPartial<IAgentStateService>(IAgentStateService, {
        contributeState: () => ({ dispose: () => {} }),
        get: ((key: { name: string }) => stateValues.get(key.name)) as IAgentStateService['get'],
        set: ((key: { name: string }, value: unknown) => { stateValues.set(key.name, value); }) as IAgentStateService['set'],
      });
      setPartial<IAgentProfileService>(IAgentProfileService, {
        data: () => ({ profileName: 'default', modelAlias: 'alias-a', executorId: 'native' }) as ReturnType<IAgentProfileService['data']>,
      });
      setPartial<IEventDispatcher>(IEventDispatcher, {
        dispatch: async () => undefined,
        dispatchDurably: async (event) => {
          logs.append(wireScope, AGENT_WIRE_RECORD_KEY, {
            ...event.serialize(),
            time: BASE_TIME + 4 * DAY + 1000,
          });
        },
      });
      setPartial<IEventService>(IEventService, { publish: () => {} });
      localServices.set(IEventBus, new SyncDescriptor(EventBusService));
      setPartial<IAgentPromptService>(IAgentPromptService, { list: () => ({ active: undefined, pending: [] }) });
      setPartial<IFlagService>(IFlagService, { enabled: () => true });
      setPartial<IConfigService>(IConfigService, {
        get: ((key: string) => key === SESSION_TITLE_SECTION ? { model: 'alias-a' } : undefined) as IConfigService['get'],
      });
      setPartial<IModelCatalog>(IModelCatalog, {
        getRequester: () => ({
          model: { id: 'billing-a', providerName: 'provider-a' } as ModelRequester['model'],
          request: (_input, _signal, params) => {
            params?.onRequestAttempt?.();
            return (async function* (): AsyncGenerator<ModelRequestEvent> {
              yield { type: 'usage', usage: { inputOther: 12, output: opts.output, inputCacheRead: 0, inputCacheCreation: 0 } };
              yield { type: 'finish', message: { role: 'assistant', content: [{ type: 'text', text: `Title-${opts.sessionId}` }], toolCalls: [] } };
            })();
          },
        }),
      });
      setPartial<IProviderService>(IProviderService, { get: () => ({ type: 'kimi', oauth: { storage: 'file', key: 'test-only' } }) });
      setPartial<IOAuthService>(IOAuthService, { resolveTokenProvider: () => ({ getAccessToken: async () => 'tok' }) });
      localServices.set(IAgentTitlePromptSource, {
        _serviceBrand: undefined,
        firstUserPrompts: async () => ['hello world'],
        firstTurnExcerpt: async () => ({ user: 'hello world', assistant: 'reply' }),
        digestExcerpt: async () => ({ recentUsers: [] }),
      });
      localServices.set(IAgentUsageService, new SyncDescriptor(AgentUsageService));
      localServices.set(ISessionTitleService, new SyncDescriptor(SessionTitleService));
      localIx = core.accessor.get(IInstantiationService).createChild(localServices);
      try {
        await expect(localIx.invokeFunction((accessor) => accessor.get(ISessionTitleService)).generateTitle({ force: true })).resolves.toBe(`Title-${opts.sessionId}`);
        if (opts.ephemeral) await logs.flush(wireScope, 'wire.jsonl');
      } finally {
        await localIx.dispose();
      }
    };

    await runTitle({ sessionId: 'session-high', output: 11 });
    await runTitle({ sessionId: 'session-private', output: 500, isPrivate: true });
    await runTitle({ sessionId: 'session-ephemeral', output: 777, ephemeral: true });
    await vi.waitFor(() => expect(retained.operationWritesPending).toBe(false), { timeout: 5000 });

    const beforeRetain = await getData();
    expect(beforeRetain.summary.tokens.output).toBe(190);
    expect(beforeRetain.reliability).toMatchObject({ complete: true, incomplete_sessions: 0 });
    expect((await getData()).summary.tokens.output).toBe(190);

    await retained.retainEphemeralUsage!(`ephemeral/${WS_A}/session-ephemeral`, WS_A);

    const afterRetain = await getData();
    expect(afterRetain.summary.tokens.output).toBe(190 + 777);
    expect(afterRetain.reliability).toMatchObject({ complete: true, incomplete_sessions: 0 });

    const aggregation = usageRuntime(core).service;
    const exportedOptOutOutputs: number[] = [];
    await aggregation.readExportSources(async (source) => {
      for (const record of source.records) exportedOptOutOutputs.push(record.usage.output);
    }, false);
    expect(exportedOptOutOutputs).not.toContain(500);
    expect(exportedOptOutOutputs).not.toContain(777);
    expect(exportedOptOutOutputs).toContain(11);

    const exportedOptInOutputs: number[] = [];
    await aggregation.readExportSources(async (source) => {
      for (const record of source.records) exportedOptInOutputs.push(record.usage.output);
    }, true);
    expect(exportedOptInOutputs).not.toContain(500);
    expect(exportedOptInOutputs).toContain(777);
    expect(exportedOptInOutputs).toContain(11);
  });

  it('isolates damaged state.json placeholders over real ISessionIndex listRecent without persisting privacy or retiring sources across read-model modes', { timeout: 60_000 }, async () => {
    const READ_MODEL_ENV = 'KIKI_EXPERIMENTAL_PERSISTENCE_MINIDB_READMODEL';
    const prevEnv = process.env[READ_MODEL_ENV];
    const writeState = async (root: string, sessionId: string, body: string): Promise<void> => {
      const dir = join(root, 'sessions', WS_A, sessionId);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'state.json'), body, 'utf8');
    };
    const publicTargetState = JSON.stringify({
      id: 'session-r3target',
      title: 'title-session-r3target',
      createdAt: BASE_TIME,
      updatedAt: BASE_TIME + 2 * DAY,
      archived: false,
      private: false,
    });
    const baseState = JSON.stringify({
      id: 'session-base',
      title: 'title-session-base',
      createdAt: BASE_TIME,
      updatedAt: BASE_TIME + DAY,
      archived: false,
      private: false,
    });
    const privState = JSON.stringify({
      id: 'session-priv',
      title: 'title-session-priv',
      createdAt: BASE_TIME,
      updatedAt: BASE_TIME + 3 * DAY,
      archived: false,
      private: true,
    });

    try {
      for (const readModelFlag of ['false', 'true']) {
        process.env[READ_MODEL_ENV] = readModelFlag;
        const caseHome = await mkdtemp(join(tmpdir(), `kimi-server-v2-usage-r102b-${readModelFlag}-`));
        let localServer: RunningServer | undefined;
        try {
          await writeState(caseHome, 'session-base', baseState);
          await writeWire(caseHome, WS_A, 'session-base', 'main', [
            usageRecord(BASE_TIME + DAY, 'billing-a', 160, { turnId: 1, agentId: 'main' }),
          ]);
          await writeState(caseHome, 'session-r3target', publicTargetState);
          await writeWire(caseHome, WS_A, 'session-r3target', 'main', [
            usageRecord(BASE_TIME + 2 * DAY, 'billing-a', 43, { turnId: 2, agentId: 'main' }),
          ]);
          await writeState(caseHome, 'session-priv', privState);
          await writeWire(caseHome, WS_A, 'session-priv', 'main', [
            usageRecord(BASE_TIME + 3 * DAY, 'billing-a', 97, { turnId: 3, agentId: 'main' }),
          ]);

          const startReal = async (): Promise<{ srv: RunningServer; url: string }> => {
            const srv = await startServer({
              hostIdentity: TEST_HOST_IDENTITY,
              host: '127.0.0.1',
              port: 0,
              homeDir: caseHome,
              logLevel: 'silent',
              seeds: [[IModelPricingService, pricingStub]],
            });
            localServer = srv;
            const index = srv.core.accessor.get(ISessionIndex);
            await index.prepare();
            return { srv, url: `http://127.0.0.1:${srv.port}` };
          };
          const fetchUsage = async (srv: RunningServer, url: string): Promise<UsageResponse> => {
            const resp = await authedFetch(srv, url, '/api/usage');
            expect(resp.status).toBe(200);
            const env = (await resp.json()) as EnvelopeWire;
            expect(env.code).toBe(0);
            return usageResponseSchema.parse(env.data);
          };
          const fetchComplete = async (srv: RunningServer, url: string): Promise<UsageResponse> => {
            const svc = usageRuntime(srv.core).service;
            let data = await fetchUsage(srv, url);
            for (let i = 0; !data.reliability.complete && i < 6; i += 1) {
              await Reflect.get(svc, 'modelPreparing');
              data = await fetchUsage(srv, url);
            }
            return data;
          };

          const first = await startReal();
          const warmed = await fetchComplete(first.srv, first.url);
          expect(warmed.reliability).toMatchObject({ complete: true, incomplete_sessions: 0, incomplete_reason: null });
          expect(warmed.summary.tokens.output).toBe(203);
          expect(warmed.sessions.items.map((item) => item.id).toSorted()).toEqual(['session-base', 'session-r3target']);
          const firstModel = first.srv.core.accessor.get(IUsageReadModel);
          expect(await firstModel.isPrivateSession(WS_A, 'session-priv')).toBe(true);
          expect(await firstModel.isPrivateSession(WS_A, 'session-r3target')).toBe(false);
          await first.srv.close();
          localServer = undefined;

          await writeState(caseHome, 'session-r3target', '{damaged-json');
          const damaged = await startReal();
          const damagedIndex = damaged.srv.core.accessor.get(ISessionIndex);
          if (readModelFlag === 'true') {
            await damagedIndex.reconcileNow?.({ reuseFingerprints: false });
          }
          const listed = await damagedIndex.listRecent({ includeArchived: true, limit: 20 });
          expect(listed.items.find((item) => item.id === 'session-r3target')).toMatchObject({
            id: 'session-r3target',
            private: true,
            archived: true,
          });

          const damagedSvc = usageRuntime(damaged.srv.core).service;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const resp = await fetchUsage(damaged.srv, damaged.url);
            await Reflect.get(damagedSvc, 'modelPreparing');
            expect(resp.reliability.complete).toBe(false);
            expect(resp.reliability.incomplete_reason).toBe('deadline');
            expect(resp.summary.tokens.output).toBe(160);
            expect(resp.sessions.items.map((item) => item.id)).toEqual(['session-base']);
            const serialized = JSON.stringify(resp);
            expect(serialized).not.toContain('title-session-r3target');
            expect(serialized).not.toContain('session-r3target');
            expect(serialized).not.toContain('title-session-priv');
            expect(serialized).not.toContain('session-priv');
          }
          const damagedModel = damaged.srv.core.accessor.get(IUsageReadModel);
          expect(await damagedModel.isPrivateSession(WS_A, 'session-r3target')).toBe(false);
          expect(await damagedModel.isPrivateSession(WS_A, 'session-priv')).toBe(true);
          expect((await damagedModel.source(`sessions/${WS_A}/session-r3target/agents/main`))?.present).toBe(true);

          await writeState(caseHome, 'session-r3target', publicTargetState);
          const recoveredSameInstance = await fetchComplete(damaged.srv, damaged.url);
          expect(recoveredSameInstance.reliability).toMatchObject({ complete: true, incomplete_sessions: 0, incomplete_reason: null });
          expect(recoveredSameInstance.summary.tokens.output).toBe(203);
          expect(recoveredSameInstance.sessions.items.map((item) => item.id).toSorted()).toEqual(['session-base', 'session-r3target']);
          await damaged.srv.close();
          localServer = undefined;

          for (let cold = 0; cold < 2; cold += 1) {
            const restarted = await startReal();
            const res = await fetchComplete(restarted.srv, restarted.url);
            expect(res.reliability).toMatchObject({ complete: true, incomplete_sessions: 0, incomplete_reason: null });
            expect(res.summary.tokens.output).toBe(203);
            expect(res.sessions.items.map((item) => item.id).toSorted()).toEqual(['session-base', 'session-r3target']);
            const model = restarted.srv.core.accessor.get(IUsageReadModel);
            expect(await model.isPrivateSession(WS_A, 'session-r3target')).toBe(false);
            expect(await model.isPrivateSession(WS_A, 'session-priv')).toBe(true);
            await restarted.srv.close();
            localServer = undefined;
          }
        } finally {
          if (localServer !== undefined) await localServer.close();
          await rm(caseHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as never);
        }
      }
    } finally {
      if (prevEnv === undefined) delete process.env[READ_MODEL_ENV];
      else process.env[READ_MODEL_ENV] = prevEnv;
    }
  });
});
