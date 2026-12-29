import { existsSync } from 'node:fs';
import { appendFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type {
  IBootstrapService,
  IConfigService,
  IEventService,
  IFlagService,
  ILogService,
  ISessionIndex,
  Scope,
  SessionSummary,
} from '@kiki/agent-core-v2';
import { Event } from '@kiki/agent-core-v2/_base/event';
import { normalizeLiteral, tokenize } from '@kiki/lexical';
import { TranscriptStore } from '@kiki/transcript';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerSearchRoutes } from '../../src/routes/search';
import { GlobalSearchError } from '../../src/search/contract';
import type { NormalizedQuery } from '../../src/search/match';
import { SearchConfigSchema, type SearchConfig } from '../../src/search/searchConfig';
import { DEFAULT_SEARCH_BUDGETS } from '../../src/search/sqlite/queryBudget';
import {
  drainGlobalSearchDisposals,
  GlobalSearchService,
  IGlobalSearchService,
} from '../../src/search/searchService';
import { TantivySearchHost } from '../../src/search/tantivy/host';
import { TantivySearchIndex } from '../../src/search/tantivy/index';
import { requireTantivyNative } from '../../src/search/tantivy/loader';

const WS_A = 'ws_tantivy_a';
const WS_B = 'ws_tantivy_b';
const T1 = 1_700_000_000_000;
const T2 = 1_700_000_010_000;
const T3 = 1_700_000_020_000;

function userLine(text: string, time = T1): string {
  return JSON.stringify({
    type: 'context.append_message',
    time,
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
      origin: { kind: 'user' },
    },
  });
}

function assistantLine(text: string, time = T2): string {
  return JSON.stringify({
    type: 'context.append_loop_event',
    time,
    event: { type: 'content.part', part: { type: 'text', text } },
  });
}

function toolLine(text: string, time = T2): string {
  return JSON.stringify({
    type: 'context.append_loop_event',
    time,
    event: { type: 'tool.result', toolCallId: 'tc-1', result: { output: text } },
  });
}

function makeQuery(
  query: string,
  mode: 'terms' | 'literal' = 'terms',
  sort: NormalizedQuery['sort'] = 'score',
  pageSize = 20,
): NormalizedQuery {
  return {
    query,
    mode,
    sort,
    pageSize,
    op: 'AND',
    termsQuery: mode === 'terms' ? [...new Set(tokenize(query))] : undefined,
    literalQuery: mode === 'literal' ? normalizeLiteral(query) : undefined,
  };
}

function undoLine(count = 1, time = T3): string {
  return JSON.stringify({
    type: 'context.undo',
    time,
    count,
  });
}

async function writeWire(home: string, workspaceId: string, sessionId: string, lines: readonly string[]): Promise<string> {
  const dir = join(home, 'sessions', workspaceId, sessionId, 'agents', 'main');
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, 'wire.jsonl');
  await writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  return filePath;
}

function makeSummary(workspaceId: string, id: string, title = '', updatedAt = T1): SessionSummary {
  return {
    id,
    workspaceId,
    title,
    createdAt: updatedAt,
    updatedAt,
    archived: false,
  };
}

function makeSessionIndex(items: SessionSummary[]): ISessionIndex {
  return {
    _serviceBrand: undefined,
    prepare: async () => ({ source: 'authoritative', state: 'ready', degradedCount: 0 }),
    onDidChangeStatus: Event.None as ISessionIndex['onDidChangeStatus'],
    status: () => ({ source: 'authoritative', state: 'ready', degradedCount: 0 }),
    listRecent: async () => ({ items: [...items], nextCursor: undefined }),
    get: async (id: string) => items.find((item) => item.id === id),
    archiveFamily: async () => [],
    count: async () => items.length,
    remove: async () => {},
  } as ISessionIndex;
}

const noopLog = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as ILogService;

const makeFlags = (): IFlagService => ({
  _serviceBrand: undefined,
  enabled: () => true,
  definitions: () => [],
  snapshot: () => ({}),
  onDidChange: Event.None,
} as unknown as IFlagService);

const makeBootstrap = (homeDir: string): IBootstrapService => ({
  homeDir,
  scope: (name: string) => name,
} as unknown as IBootstrapService);

function makeConfig(search?: Partial<SearchConfig>, backend?: string): IConfigService {
  const parsed = search === undefined ? undefined : SearchConfigSchema.parse(search);
  return {
    get: (section: string) => {
      if (section === 'search') return parsed;
      if (section === 'search_backend') return backend;
      return undefined;
    },
  } as unknown as IConfigService;
}

function makeLiveStore(sessionId: string, prompts: readonly string[]): TranscriptStore {
  const store = new TranscriptStore(sessionId);
  store.ensureAgent('main', { agentId: 'main', type: 'main' });
  const agent = store.getAgent('main')!;
  for (let i = 0; i < prompts.length; i += 1) {
    agent.apply([
      {
        op: 'turn.upsert',
        turn: {
          kind: 'turn',
          turnId: `t${i}`,
          ordinal: i,
          state: 'completed',
          origin: { kind: 'user' },
          prompt: prompts[i]!,
          startedAt: new Date(T1 + i * 1000).toISOString(),
        },
      },
    ]);
  }
  return store;
}

describe('Tantivy primary search backend', () => {
  let home: string;
  const openServices: GlobalSearchService[] = [];
  const openIndexes: TantivySearchIndex[] = [];
  const openHosts: TantivySearchHost[] = [];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'kiki-tantivy-int-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const service of openServices.splice(0)) service.dispose();
    await drainGlobalSearchDisposals();
    for (const host of openHosts.splice(0)) await host.close();
    for (const idx of openIndexes.splice(0)) await idx.close();
    await rm(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });

  it('handles mixed 6-word query with filtered Block-Max WAND, F5 Unicode/snippet parity, 65535-char boundary, and clean deletion', async () => {
    const accentedPrefix = 'e\u0301'.repeat(110);
    const ligatureRun = '\uFB03'.repeat(100);
    await writeWire(home, WS_A, 's-target', [
      userLine('我们正在做 Bun Deno Node 替换 调查 调研 方案对比', T1),
      assistantLine('并发锁与限流报错分析，排查内存泄漏根因', T2),
      toolLine('Bun Deno Node 替换 调查 调研 tool output noise', T2 + 1),
      userLine('CommandCodeSessionId 与 xrequestIdentity/requestY 路由测试', T2 + 2),
      userLine('你好，世界', T2 + 3),
      userLine('你好世界', T2 + 4),
      userLine('ｶﾀｶﾅ 与 ＡＢ 兼容性校验', T2 + 5),
      userLine(`${accentedPrefix}needle-anchor-check`, T2 + 6),
      userLine(`${ligatureRun}ligature-tail`, T2 + 7),
    ]);
    await writeWire(home, WS_A, 's-weak', [
      userLine('只提到了一次 Node 替换', T1 + 5),
    ]);
    await writeWire(home, WS_B, 's-other-ws', [
      userLine('Bun Deno Node 替换 调查 调研 Bun Deno Node 替换 调查 调研', T3),
    ]);

    const items = [
      makeSummary(WS_A, 's-target', 'target', T3),
      makeSummary(WS_A, 's-weak', 'weak', T2),
      makeSummary(WS_B, 's-other-ws', 'other', T3),
    ];
    const service = new GlobalSearchService(makeSessionIndex(items), makeBootstrap(home), noopLog, makeFlags());
    openServices.push(service);
    await service.reindex();

    expect(existsSync(join(home, 'search-index-tantivy-v1', 'manifest.sqlite'))).toBe(true);
    expect(existsSync(join(home, 'search-index-v2'))).toBe(false);

    const started = performance.now();
    const page1 = await service.search({
      query: 'Bun Deno Node 替换 调查 调研',
      op: 'OR',
      workspaceId: WS_A,
      pageSize: 1,
      indexOnly: true,
    });
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(2000);
    expect(page1.incomplete).toBeUndefined();
    expect(page1.items).toHaveLength(1);
    expect(page1.items[0]?.sessionId).toBe('s-target');
    expect(page1.items[0]?.role).toBe('user');
    expect(page1.hasMore).toBe(true);
    expect(page1.pageToken).toBeDefined();

    const page2 = await service.search({
      query: 'Bun Deno Node 替换 调查 调研',
      op: 'OR',
      workspaceId: WS_A,
      pageSize: 1,
      pageToken: page1.pageToken,
      indexOnly: true,
    });
    expect(page2.items.map((h) => h.sessionId)).toEqual(['s-weak']);
    expect(page2.hasMore).toBe(false);

    expect((await service.search({ query: '锁', workspaceId: WS_A, indexOnly: true })).items).toHaveLength(1);
    expect((await service.search({ query: '限流', workspaceId: WS_A, indexOnly: true })).items).toHaveLength(1);
    expect((await service.search({ query: '报错', workspaceId: WS_A, indexOnly: true })).items).toHaveLength(1);
    expect((await service.search({ query: '内存泄漏', workspaceId: WS_A, indexOnly: true })).items).toHaveLength(1);
    expect((await service.search({ query: 'SessionId', mode: 'literal', workspaceId: WS_A, indexOnly: true })).items).toHaveLength(1);
    expect((await service.search({ query: 'requestIdentity/request', mode: 'literal', workspaceId: WS_A, indexOnly: true })).items).toHaveLength(1);
    expect((await service.search({ query: 'requestIdentity/request', historyMode: 'auto', workspaceId: WS_A, indexOnly: true })).items).toHaveLength(1);

    const katakana = await service.search({ query: 'カタ', mode: 'literal', workspaceId: WS_A, indexOnly: true });
    expect(katakana.items).toHaveLength(1);
    const fullwidthAuto = await service.search({ query: 'ab', historyMode: 'auto', workspaceId: WS_A, indexOnly: true });
    expect(fullwidthAuto.items).toHaveLength(1);

    const accentHit = await service.search({ query: 'needle-anchor-check', mode: 'literal', workspaceId: WS_A, indexOnly: true });
    expect(accentHit.items).toHaveLength(1);
    expect(accentHit.items[0]?.snippet).toContain('needle-anchor-check');

    const ligatureHit = await service.search({ query: 'ligature-tail', mode: 'literal', workspaceId: WS_A, indexOnly: true });
    expect(ligatureHit.items).toHaveLength(1);
    expect(ligatureHit.items[0]?.snippet).toContain('ligature-tail');

    const punct = await service.search({ query: '你好，世界', workspaceId: WS_A, indexOnly: true });
    expect(punct.items.map((h) => h.time)).toEqual([T2 + 3]);

    const rawDir = join(home, 'raw-65535');
    const rawHandle = await requireTantivyNative().openIndex(rawDir);
    try {
      const longest = 'a'.repeat(65_535);
      const almost = `${'a'.repeat(65_534)}b`;
      await rawHandle.upsertBatch([
        {
          docId: 'long-a',
          sessionId: 's1',
          fileKey: 'f1',
          workspaceId: WS_A,
          agentId: 'main',
          role: 'user',
          sessionTitle: '',
          sessionIdentity: 'id1',
          time: T2 + 5,
          text: longest,
        },
        {
          docId: 'long-b',
          sessionId: 's1',
          fileKey: 'f1',
          workspaceId: WS_A,
          agentId: 'main',
          role: 'user',
          sessionTitle: '',
          sessionIdentity: 'id1',
          time: T2 + 6,
          text: almost,
        },
      ]);
      await rawHandle.commit('1');
      const longRes = await rawHandle.search({
        query: longest,
        mode: 'terms',
        op: 'AND',
        includeToolOutput: false,
        sort: 'score',
        limit: 5,
      });
      expect(longRes.hits.map((h) => h.docId)).toEqual(['long-a']);
    } finally {
      await rawHandle.close();
    }

    const withTool = await service.search({
      query: 'Bun Deno Node 替换 调查 调研',
      op: 'OR',
      workspaceId: WS_A,
      includeToolOutput: true,
      indexOnly: true,
    });
    expect(withTool.items.some((h) => h.role === 'tool')).toBe(true);

    items.splice(items.findIndex((item) => item.id === 's-weak'), 1);
    await rm(join(home, 'sessions', WS_A, 's-weak'), { recursive: true, force: true });
    await service.reindex();
    const afterDelete = await service.search({ query: '只提到了一次', workspaceId: WS_A, indexOnly: true });
    expect(afterDelete.items).toEqual([]);
  });

  it('reconciles two-phase per-session SQLite manifest with Tantivy commit payload after interrupted commit', async () => {
    const dir = join(home, 'tantivy-crash-test');
    await writeWire(home, WS_A, 's1', [userLine('atomic recovery alpha', T1)]);
    const s1 = {
      id: 's1',
      workspaceId: WS_A,
      title: 's1',
      dir: join(home, 'sessions', WS_A, 's1'),
      updatedAt: T1,
    };

    const idx1 = await TantivySearchIndex.open(dir);
    openIndexes.push(idx1);
    await idx1.syncSession(s1);
    await idx1.flush();
    expect((await idx1.search(makeQuery('alpha'))).rows).toHaveLength(1);
    await idx1.close();
    openIndexes.pop();

    const db = new DatabaseSync(join(dir, 'manifest.sqlite'));
    try {
      const meta = db.prepare('SELECT published_generation, cursor_generation FROM manifest_meta WHERE id = 1').get() as {
        published_generation: number;
        cursor_generation: number;
      };
      const fakeGen = meta.published_generation + 99;
      db.prepare('UPDATE manifest_meta SET pending_generation = ?, pending_cursor_generation = ? WHERE id = 1')
        .run(fakeGen, meta.cursor_generation);
      db.prepare('INSERT INTO manifest_pending_deltas(generation, kind, key, payload) VALUES(?, ?, ?, ?)')
        .run(fakeGen, 'session_upsert', 'ghost-session', JSON.stringify({
          workspaceId: WS_A,
          title: 'ghost',
          dir: join(home, 'sessions', WS_A, 'ghost-session'),
          identity: 'ghost',
          updatedAt: T2,
          hasTitleDoc: false,
        }));
    } finally {
      db.close();
    }

    const idx2 = await TantivySearchIndex.open(dir);
    openIndexes.push(idx2);
    expect(idx2.syncStatus.indexedSessions).toBe(1);
    expect((await idx2.search(makeQuery('alpha'))).rows).toHaveLength(1);
    await idx2.close();
    openIndexes.pop();

    const db2 = new DatabaseSync(join(dir, 'manifest.sqlite'), { readOnly: true });
    try {
      const meta = db2.prepare('SELECT pending_generation FROM manifest_meta WHERE id = 1').get() as {
        pending_generation: number | null;
      };
      const pendingCount = (db2.prepare('SELECT count(*) AS n FROM manifest_pending_deltas').get() as { n: number }).n;
      expect(meta.pending_generation).toBeNull();
      expect(pendingCount).toBe(0);
    } finally {
      db2.close();
    }
  });

  it('handles Windows concurrent micro-batch writes and searches then deletes directory with zero EBUSY', async () => {
    const dir = join(home, 'tantivy-win-rm');
    const host = new TantivySearchHost({ directory: dir });
    openHosts.push(host);

    const filePath = await writeWire(home, WS_A, 's-live', [userLine('microbatch seed zero', T1)]);
    const input = {
      id: 's-live',
      workspaceId: WS_A,
      title: 'live',
      dir: join(home, 'sessions', WS_A, 's-live'),
      updatedAt: T1,
    };
    host.sync([input]);

    for (let i = 1; i <= 5; i += 1) {
      await appendFile(filePath, `${userLine(`microbatch update token${i}`, T1 + i * 1000)}\n`, 'utf8');
      host.syncSession({ ...input, updatedAt: T1 + i * 1000 });
      await Promise.all([
        host.search(makeQuery('microbatch')),
        host.search(makeQuery(`token${i}`, 'literal')),
      ]);
    }
    await appendFile(filePath, `${undoLine(1, T3)}\n`, 'utf8');
    host.syncSession({ ...input, updatedAt: T3 });
    await expect.poll(async () => (await host.search(makeQuery('token5'))).rows.length, { timeout: 10_000 }).toBe(1);

    await host.close();
    openHosts.pop();
    await rm(dir, { recursive: true, force: false });
  });

  it('deduplicates pendingSessions, preserves real counts on injected query failure, and isolates KIKI_SEARCH_BACKEND=sqlite', async () => {
    await writeWire(home, WS_A, 's1', [userLine('status preservation needle', T1)]);
    const items = [makeSummary(WS_A, 's1', 's1', T1)];
    const service = new GlobalSearchService(makeSessionIndex(items), makeBootstrap(home), noopLog, makeFlags());
    openServices.push(service);
    await service.reindex();

    const searchSpy = vi.spyOn(TantivySearchHost.prototype, 'search').mockRejectedValueOnce(new Error('injected_search_boom'));
    const failedPage = await service.search({ query: 'needle', indexOnly: true });
    expect(searchSpy).toHaveBeenCalledOnce();
    expect(failedPage.unavailable).toBe(true);
    expect(failedPage.indexState.state).toBe('unavailable');
    expect(failedPage.indexState.degraded).toContain('injected_search_boom');
    expect(failedPage.items).toEqual([]);
    expect(failedPage.indexState.indexedSessions).toBe(1);
    expect(failedPage.indexState.totalSessions).toBe(1);
    expect(failedPage.indexState.documents).toBeGreaterThanOrEqual(1);

    const recoveredPage = await service.search({ query: 'needle', indexOnly: true });
    expect(recoveredPage.incomplete).toBeUndefined();
    expect(recoveredPage.items).toHaveLength(1);

    const dir = join(home, 'tantivy-pending-dedupe');
    const host = new TantivySearchHost({ directory: dir });
    openHosts.push(host);
    const input = {
      id: 's1',
      workspaceId: WS_A,
      title: 's1',
      dir: join(home, 'sessions', WS_A, 's1'),
      updatedAt: T1,
    };
    host.sync([input]);
    host.syncSession(input);
    expect(host.snapshot().pendingSessions).toBeLessThanOrEqual(1);
    await expect.poll(() => host.snapshot().state, { timeout: 10_000 }).toBe('ready');
    await host.close();
    openHosts.pop();

    const prev = process.env['KIKI_SEARCH_BACKEND'];
    process.env['KIKI_SEARCH_BACKEND'] = 'sqlite';
    try {
      const sqliteHome = await mkdtemp(join(tmpdir(), 'kiki-sqlite-fallback-'));
      try {
        await writeWire(sqliteHome, WS_A, 's-fb', [userLine('sqlite fallback verified', T1)]);
        const svc = new GlobalSearchService(
          makeSessionIndex([makeSummary(WS_A, 's-fb', 'fb', T1)]),
          makeBootstrap(sqliteHome),
          noopLog,
          makeFlags(),
        );
        openServices.push(svc);
        await svc.reindex();
        expect(existsSync(join(sqliteHome, 'search-index-v2', 'index.sqlite'))).toBe(true);
        expect(existsSync(join(sqliteHome, 'search-index-tantivy-v1'))).toBe(false);
        const res = await svc.search({ query: 'fallback', indexOnly: true });
        expect(res.items).toHaveLength(1);
        expect(res.items[0]?.sessionId).toBe('s-fb');
        svc.dispose();
        await drainGlobalSearchDisposals();
        openServices.pop();
      } finally {
        await rm(sqliteHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
      }
    } finally {
      if (prev === undefined) delete process.env['KIKI_SEARCH_BACKEND'];
      else process.env['KIKI_SEARCH_BACKEND'] = prev;
    }
  });

  it('F2: leaves zero ghost documents when a multi-batch wire file stops mid-sync and is later replaced', async () => {
    const dir = join(home, 'tantivy-f2');
    const lines = Array.from({ length: 4000 }, (_, i) => userLine(`alpha ghostline ${i}`, T1 + i));
    const filePath = await writeWire(home, WS_A, 's-f2', lines);
    const session = {
      id: 's-f2',
      workspaceId: WS_A,
      title: 'f2',
      dir: join(home, 'sessions', WS_A, 's-f2'),
      updatedAt: T2,
    };

    let batches = 0;
    const idx1 = await TantivySearchIndex.open(dir, {
      isStopped: () => batches >= 1,
      afterBatch: async () => { batches += 1; },
    });
    openIndexes.push(idx1);
    const finished = await idx1.syncSession(session);
    expect(finished).toBe(false);
    expect(batches).toBeGreaterThanOrEqual(1);
    expect((await idx1.search(makeQuery('alpha'))).rows.length).toBeGreaterThan(0);
    await idx1.close();
    openIndexes.pop();

    const snapshotDir = join(home, 'tantivy-f2-copy');
    await cp(dir, snapshotDir, { recursive: true });
    await writeFile(filePath, `${userLine('replacement cleanbody', T3)}\n`, 'utf8');

    const idx2 = await TantivySearchIndex.open(snapshotDir);
    openIndexes.push(idx2);
    await idx2.syncSession({ ...session, updatedAt: T3 });
    await idx2.flush();
    expect((await idx2.search(makeQuery('alpha'))).rows).toEqual([]);
    expect((await idx2.search(makeQuery('replacement'))).rows).toHaveLength(1);
    await idx2.close();
    openIndexes.pop();
  });

  it('F3a & F3b: paginates 330 equal-timestamp docs completely across all modes and guards score cursor against BM25 drift', async () => {
    const lines = Array.from({ length: 330 }, (_, i) => userLine(`tie samebody item${i}`, T1));
    const filePath = await writeWire(home, WS_A, 's-f3', lines);
    const items = [makeSummary(WS_A, 's-f3', 'f3', T1)];
    const service = new GlobalSearchService(makeSessionIndex(items), makeBootstrap(home), noopLog, makeFlags());
    openServices.push(service);
    await service.reindex();

    for (const spec of [
      { label: 'score', params: { query: 'tie', sort: 'score' as const } },
      { label: 'time_asc', params: { query: 'tie', sort: 'time_asc' as const } },
      { label: 'literal', params: { query: 'tie', mode: 'literal' as const, sort: 'time_desc' as const } },
      { label: 'history_auto', params: { query: 'tie', historyMode: 'auto' as const, workspaceId: WS_A, sort: 'score' as const } },
    ]) {
      const seen = new Set<string>();
      let token: string | undefined;
      for (let guard = 0; guard < 50; guard += 1) {
        const page = await service.search({ ...spec.params, pageSize: 10, pageToken: token, indexOnly: true });
        for (const hit of page.items) {
          seen.add(`${hit.sessionId}:${hit.turn}:${hit.snippet}`);
        }
        if (!page.hasMore) break;
        token = page.pageToken;
        expect(token).toBeDefined();
      }
      expect(seen.size, spec.label).toBe(330);
    }

    const scorePage1 = await service.search({ query: 'tie', sort: 'score', pageSize: 5, indexOnly: true });
    expect(scorePage1.pageToken).toBeDefined();
    const timePage1 = await service.search({ query: 'tie', sort: 'time_asc', pageSize: 5, indexOnly: true });
    expect(timePage1.pageToken).toBeDefined();

    service.syncDebounceMs = 0;
    await appendFile(filePath, `${userLine('tie beta drift', T2)}\n`, 'utf8');
    items[0] = makeSummary(WS_A, 's-f3', 'f3', T2);
    await expect.poll(async () => (await service.search({ query: 'beta', indexOnly: true })).items.length, { timeout: 10_000 }).toBe(1);

    await expect(
      service.search({ query: 'tie', sort: 'score', pageSize: 5, pageToken: scorePage1.pageToken, indexOnly: true }),
    ).rejects.toMatchObject({ reason: 'invalid_page_token' });

    const timePage2 = await service.search({ query: 'tie', sort: 'time_asc', pageSize: 5, pageToken: timePage1.pageToken, indexOnly: true });
    expect(timePage2.items).toHaveLength(5);
  });

  it('F4: keeps failed sessions pending with honest unavailable status and recovers on retryIndexer', async () => {
    const dir = join(home, 'tantivy-f4');
    const filePath = await writeWire(home, WS_A, 's-f4', [userLine('seed f4 initial', T1)]);
    const input = {
      id: 's-f4',
      workspaceId: WS_A,
      title: 'f4',
      dir: join(home, 'sessions', WS_A, 's-f4'),
      updatedAt: T1,
    };
    const host = new TantivySearchHost({ directory: dir });
    openHosts.push(host);
    host.sync([input]);
    await expect.poll(() => host.snapshot().state, { timeout: 10_000 }).toBe('ready');

    const db = new DatabaseSync(join(dir, 'manifest.sqlite'));
    try {
      db.exec(`CREATE TRIGGER fail_manifest_pending BEFORE INSERT ON manifest_pending_deltas BEGIN SELECT RAISE(ABORT, 'injected_manifest_fail'); END;`);
    } finally {
      db.close();
    }

    await appendFile(filePath, `${userLine('afterfail recoveredword', T2)}\n`, 'utf8');
    host.syncSession({ ...input, updatedAt: T2 });
    await expect.poll(() => host.snapshot().state, { timeout: 10_000 }).toBe('unavailable');
    const broken = host.snapshot();
    expect(broken.stale).toBe(true);
    expect(broken.pendingSessions).toBeGreaterThan(0);
    expect(broken.degraded).toContain('injected_manifest_fail');

    const db2 = new DatabaseSync(join(dir, 'manifest.sqlite'));
    try {
      db2.exec('DROP TRIGGER fail_manifest_pending');
    } finally {
      db2.close();
    }

    host.retryIndexer();
    await expect.poll(() => host.snapshot().state === 'ready' && host.snapshot().pendingSessions === 0, { timeout: 10_000 }).toBe(true);
    expect(host.snapshot().degraded).toBeUndefined();
    expect((await host.search(makeQuery('recoveredword'))).rows).toHaveLength(1);
  });

  it('F6: projects live session title on untouched body hits and refreshes title doc timestamp on updatedAt change', async () => {
    const dir = join(home, 'tantivy-f6');
    const sessionDir = join(home, 'sessions', WS_A, 's-f6');
    await writeWire(home, WS_A, 's-f6', [userLine('unchanged body marker', T1)]);
    await writeFile(join(sessionDir, 'state.json'), JSON.stringify({ title: 'OldTitleAlpha' }), 'utf8');
    const idx = await TantivySearchIndex.open(dir);
    openIndexes.push(idx);
    const base = {
      id: 's-f6',
      workspaceId: WS_A,
      dir: sessionDir,
    };
    await idx.syncSession({ ...base, title: 'OldTitleAlpha', updatedAt: T1 });
    await idx.flush();

    await writeFile(join(sessionDir, 'state.json'), JSON.stringify({ title: 'NewTitleBeta' }), 'utf8');
    await idx.syncSession({ ...base, title: 'NewTitleBeta', updatedAt: T2 });
    await idx.flush();

    const bodyHit = await idx.search(makeQuery('unchanged'));
    expect(bodyHit.rows).toHaveLength(1);
    expect(bodyHit.rows[0]?.value.sessionTitle).toBe('NewTitleBeta');

    const titleHit = await idx.search(makeQuery('NewTitleBeta'));
    expect(titleHit.rows).toHaveLength(1);
    expect(titleHit.rows[0]?.value.time).toBe(T2);
    expect((await idx.search(makeQuery('OldTitleAlpha'))).rows).toEqual([]);

    await idx.syncSession({ ...base, title: 'NewTitleBeta', updatedAt: T3 });
    await idx.flush();
    const refreshedTitle = await idx.search(makeQuery('NewTitleBeta'));
    expect(refreshedTitle.rows).toHaveLength(1);
    expect(refreshedTitle.rows[0]?.value.time).toBe(T3);
  });

  it('F7: promotes readonly host to writer via retryIndexer after primary closes and indexes queued updates', async () => {
    const dir = join(home, 'tantivy-f7');
    const filePath = await writeWire(home, WS_A, 's-f7', [userLine('lease primary seed', T1)]);
    const input = {
      id: 's-f7',
      workspaceId: WS_A,
      title: 'f7',
      dir: join(home, 'sessions', WS_A, 's-f7'),
      updatedAt: T1,
    };

    const host1 = new TantivySearchHost({ directory: dir });
    openHosts.push(host1);
    host1.sync([input]);
    await expect.poll(() => host1.snapshot().state, { timeout: 10_000 }).toBe('ready');

    const host2 = new TantivySearchHost({ directory: dir });
    openHosts.push(host2);
    await host2.open();
    expect(host2.snapshot().state).toBe('readonly');
    expect((await host2.search(makeQuery('seed'))).rows).toHaveLength(1);

    await appendFile(filePath, `${userLine('pastlease promotedhit', T2)}\n`, 'utf8');
    host2.syncSession({ ...input, updatedAt: T2 });
    expect(host2.snapshot().state).toBe('readonly');

    await host1.close();
    openHosts.splice(openHosts.indexOf(host1), 1);

    host2.retryIndexer();
    await expect.poll(() => host2.snapshot().state === 'ready' && host2.snapshot().pendingSessions === 0, { timeout: 10_000 }).toBe(true);
    expect((await host2.search(makeQuery('pastlease'))).rows).toHaveLength(1);
  });

  it('treats zero queryDeadlineMs and maxCandidates as unlimited while reporting candidate_cap honestly when capped', async () => {
    const dir = join(home, 'tantivy-budget');
    const lines = Array.from({ length: 30 }, (_, i) => userLine(`capword item${i}`, T1 + i));
    await writeWire(home, WS_A, 's-cap', lines);
    const idx = await TantivySearchIndex.open(dir);
    openIndexes.push(idx);
    await idx.syncSession({
      id: 's-cap',
      workspaceId: WS_A,
      title: 'cap',
      dir: join(home, 'sessions', WS_A, 's-cap'),
      updatedAt: T2,
    });
    await idx.flush();

    const capped = await idx.search(makeQuery('capword', 'terms', 'score', 50), undefined, {
      ...DEFAULT_SEARCH_BUDGETS,
      maxTextHits: 5,
      queryDeadlineMs: 0,
    });
    expect(capped.incomplete).toBe('candidate_cap');
    expect(capped.rows.length).toBeLessThanOrEqual(5);

    const unlimited = await idx.search(makeQuery('capword', 'terms', 'score', 50), undefined, {
      ...DEFAULT_SEARCH_BUDGETS,
      maxTextHits: 0,
      queryDeadlineMs: 0,
    });
    expect(unlimited.incomplete).toBeUndefined();
    expect(unlimited.rows).toHaveLength(30);
  });

  it('rejects malformed page tokens with GlobalSearchError', async () => {
    const dir = join(home, 'tantivy-bad-token');
    const idx = await TantivySearchIndex.open(dir);
    openIndexes.push(idx);
    await expect(idx.search(makeQuery('anything', 'terms', 'score', 10), 'not-a-token'))
      .rejects.toBeInstanceOf(GlobalSearchError);
  });

  it('F4a: rolls back native IndexWriter on pre-commit failure so reverted lines never leak into next retry commit', async () => {
    const dir = join(home, 'tantivy-f4a');
    const baselineLine = userLine('baseline keepword', T1);
    const filePath = await writeWire(home, WS_A, 's-f4a', [baselineLine]);
    const input = {
      id: 's-f4a',
      workspaceId: WS_A,
      title: 'f4a',
      dir: join(home, 'sessions', WS_A, 's-f4a'),
      updatedAt: T1,
    };
    const host = new TantivySearchHost({ directory: dir });
    openHosts.push(host);
    host.sync([input]);
    await expect.poll(() => host.snapshot().state, { timeout: 10_000 }).toBe('ready');
    expect(host.snapshot().documents).toBe(1);

    const db = new DatabaseSync(join(dir, 'manifest.sqlite'));
    try {
      db.exec(`CREATE TRIGGER refuse_two_docs BEFORE INSERT ON manifest_pending_deltas BEGIN SELECT RAISE(ABORT, 'reject two session docs'); END;`);
    } finally {
      db.close();
    }

    await appendFile(filePath, `${userLine('badfirst staged', T2)}\n${userLine('badsecond staged', T2 + 1)}\n`, 'utf8');
    host.syncSession({ ...input, updatedAt: T2 + 1 });
    await expect.poll(() => host.snapshot().state, { timeout: 10_000 }).toBe('unavailable');
    expect(host.snapshot().pendingSessions).toBe(1);
    expect(host.snapshot().documents).toBe(1);

    const db2 = new DatabaseSync(join(dir, 'manifest.sqlite'));
    try {
      db2.exec('DROP TRIGGER refuse_two_docs');
    } finally {
      db2.close();
    }

    await writeFile(filePath, `${baselineLine}\n${userLine('goodretry committed', T3)}\n`, 'utf8');
    host.retryIndexer();
    await expect.poll(() => host.snapshot().state === 'ready' && host.snapshot().pendingSessions === 0, { timeout: 10_000 }).toBe(true);
    expect(host.snapshot().documents).toBe(2);
    expect((await host.search(makeQuery('keepword'))).rows).toHaveLength(1);
    expect((await host.search(makeQuery('goodretry'))).rows).toHaveLength(1);
    expect((await host.search(makeQuery('badfirst'))).rows).toEqual([]);
    expect((await host.search(makeQuery('badsecond'))).rows).toEqual([]);
  });

  it('F4a: promotes committed pending manifest on clean reopen without wiping the index after post-commit promotion failure', async () => {
    const dir = join(home, 'tantivy-f4a-post-reopen');
    const baselineLines = [
      userLine('baseline keepword', T1),
      ...Array.from({ length: 332 }, (_, idx) => userLine(`baseline filler ${idx}`, T1 + idx + 1)),
    ];
    const filePath = await writeWire(home, WS_A, 's-f4a-post-reopen', baselineLines);
    const input = {
      id: 's-f4a-post-reopen',
      workspaceId: WS_A,
      title: '',
      dir: join(home, 'sessions', WS_A, 's-f4a-post-reopen'),
      updatedAt: T1,
    };
    const host = new TantivySearchHost({ directory: dir });
    openHosts.push(host);
    host.sync([input]);
    await expect.poll(() => host.snapshot().state, { timeout: 10_000 }).toBe('ready');
    expect(host.snapshot().documents).toBe(333);

    const manifestPath = join(dir, 'manifest.sqlite');
    const db = new DatabaseSync(manifestPath);
    try {
      db.exec(
        `CREATE TRIGGER refuse_post BEFORE UPDATE OF published_generation ON manifest_meta ` +
        `WHEN NEW.published_generation > OLD.published_generation ` +
        `BEGIN SELECT RAISE(ABORT, 'reject_post'); END;`,
      );
    } finally {
      db.close();
    }

    await appendFile(filePath, `${userLine('badfirst staged', T2)}\n${userLine('badsecond staged', T2 + 1)}\n`, 'utf8');
    host.syncSession({ ...input, updatedAt: T2 + 1 });
    await expect.poll(() => host.snapshot().state, { timeout: 10_000 }).toBe('unavailable');
    expect(host.snapshot().stale).toBe(true);
    expect(host.snapshot().pendingSessions).toBe(1);
    expect(host.snapshot().documents).toBe(333);

    const metaJson = JSON.parse(await readFile(join(dir, 'tantivy', 'meta.json'), 'utf8')) as { payload?: string };
    expect(metaJson.payload).toBe('2');

    const dbCheck = new DatabaseSync(manifestPath);
    try {
      const meta = dbCheck.prepare(
        'SELECT published_generation, pending_generation FROM manifest_meta WHERE id = 1',
      ).get() as { published_generation: number; pending_generation: number | null };
      const deltaCount = (dbCheck.prepare(
        'SELECT COUNT(*) AS count FROM manifest_pending_deltas WHERE generation = 2',
      ).get() as { count: number }).count;
      expect(meta.published_generation).toBe(1);
      expect(meta.pending_generation).toBe(2);
      expect(deltaCount).toBeGreaterThan(0);
      dbCheck.exec('DROP TRIGGER refuse_post');
    } finally {
      dbCheck.close();
    }

    await host.close();

    const reopened = new TantivySearchHost({ directory: dir });
    openHosts.push(reopened);
    await reopened.open();
    expect(reopened.snapshot().state).toBe('ready');
    expect(reopened.snapshot().documents).toBe(335);
    expect((await reopened.search(makeQuery('keepword'))).rows).toHaveLength(1);
    expect((await reopened.search(makeQuery('badfirst'))).rows).toHaveLength(1);
    expect((await reopened.search(makeQuery('badsecond'))).rows).toHaveLength(1);

    const dbAfter = new DatabaseSync(manifestPath);
    try {
      const meta = dbAfter.prepare(
        'SELECT published_generation, pending_generation FROM manifest_meta WHERE id = 1',
      ).get() as { published_generation: number; pending_generation: number | null };
      const sessions = (dbAfter.prepare('SELECT COUNT(*) AS count FROM manifest_sessions').get() as { count: number }).count;
      const docSum = (dbAfter.prepare('SELECT SUM(doc_count) AS total FROM manifest_files').get() as { total: number }).total;
      expect(meta.published_generation).toBe(2);
      expect(meta.pending_generation).toBeNull();
      expect(sessions).toBe(1);
      expect(docSum).toBe(335);
    } finally {
      dbAfter.close();
    }
  });

  it('F4a: consumes committed pending manifest before retrying reverted source so withdrawn lines never remain', async () => {
    const dir = join(home, 'tantivy-f4a-post-retry');
    const baselineLines = [
      userLine('baseline keepword', T1),
      ...Array.from({ length: 332 }, (_, idx) => userLine(`baseline filler ${idx}`, T1 + idx + 1)),
    ];
    const filePath = await writeWire(home, WS_A, 's-f4a-post-retry', baselineLines);
    const input = {
      id: 's-f4a-post-retry',
      workspaceId: WS_A,
      title: '',
      dir: join(home, 'sessions', WS_A, 's-f4a-post-retry'),
      updatedAt: T1,
    };
    const host = new TantivySearchHost({ directory: dir });
    openHosts.push(host);
    host.sync([input]);
    await expect.poll(() => host.snapshot().state, { timeout: 10_000 }).toBe('ready');
    expect(host.snapshot().documents).toBe(333);

    const manifestPath = join(dir, 'manifest.sqlite');
    const db = new DatabaseSync(manifestPath);
    try {
      db.exec(
        `CREATE TRIGGER refuse_post BEFORE UPDATE OF published_generation ON manifest_meta ` +
        `WHEN NEW.published_generation > OLD.published_generation ` +
        `BEGIN SELECT RAISE(ABORT, 'reject_post'); END;`,
      );
    } finally {
      db.close();
    }

    await appendFile(filePath, `${userLine('badfirst staged', T2)}\n${userLine('badsecond staged', T2 + 1)}\n`, 'utf8');
    host.syncSession({ ...input, updatedAt: T2 + 1 });
    await expect.poll(() => host.snapshot().state, { timeout: 10_000 }).toBe('unavailable');
    expect(host.snapshot().stale).toBe(true);
    expect(host.snapshot().pendingSessions).toBe(1);
    expect(host.snapshot().documents).toBe(333);

    const dbDrop = new DatabaseSync(manifestPath);
    try {
      const meta = dbDrop.prepare(
        'SELECT published_generation, pending_generation FROM manifest_meta WHERE id = 1',
      ).get() as { published_generation: number; pending_generation: number | null };
      expect(meta.published_generation).toBe(1);
      expect(meta.pending_generation).toBe(2);
      dbDrop.exec('DROP TRIGGER refuse_post');
    } finally {
      dbDrop.close();
    }

    await writeFile(filePath, `${[...baselineLines, userLine('goodretry committed', T3)].join('\n')}\n`, 'utf8');
    host.retryIndexer();
    await expect.poll(
      () => host.snapshot().state === 'ready' && !host.snapshot().stale && host.snapshot().pendingSessions === 0,
      { timeout: 10_000 },
    ).toBe(true);
    expect(host.snapshot().documents).toBe(334);
    expect((await host.search(makeQuery('keepword'))).rows).toHaveLength(1);
    expect((await host.search(makeQuery('goodretry'))).rows).toHaveLength(1);
    expect((await host.search(makeQuery('badfirst'))).rows).toEqual([]);
    expect((await host.search(makeQuery('badsecond'))).rows).toEqual([]);

    const dbAfterRetry = new DatabaseSync(manifestPath);
    try {
      const docSum = (dbAfterRetry.prepare('SELECT SUM(doc_count) AS total FROM manifest_files').get() as { total: number }).total;
      const meta = dbAfterRetry.prepare(
        'SELECT published_generation, pending_generation FROM manifest_meta WHERE id = 1',
      ).get() as { published_generation: number; pending_generation: number | null };
      expect(docSum).toBe(334);
      expect(meta.pending_generation).toBeNull();
    } finally {
      dbAfterRetry.close();
    }

    await host.close();

    const reopened = new TantivySearchHost({ directory: dir });
    openHosts.push(reopened);
    await reopened.open();
    expect(reopened.snapshot().state).toBe('ready');
    expect(reopened.snapshot().documents).toBe(334);
    expect((await reopened.search(makeQuery('keepword'))).rows).toHaveLength(1);
    expect((await reopened.search(makeQuery('goodretry'))).rows).toHaveLength(1);
    expect((await reopened.search(makeQuery('badfirst'))).rows).toEqual([]);
    expect((await reopened.search(makeQuery('badsecond'))).rows).toEqual([]);
  });

  it('F4a: retains authoritative retirement when reindex([s2]) fails during pending promotion and converges on single retryIndexer', async () => {
    const dir = join(home, 'tantivy-f4a-reindex-retire');
    const baselineLines = [
      userLine('baseline keepword commonword', T1),
      ...Array.from({ length: 332 }, (_, idx) => userLine(`baseline filler ${idx} commonword`, T1 + idx + 1)),
    ];
    const s1Path = await writeWire(home, WS_A, 's-f4a-old', baselineLines);
    await writeWire(home, WS_A, 's-f4a-new', [userLine('freshonly commonword', T3)]);
    const s1 = {
      id: 's-f4a-old',
      workspaceId: WS_A,
      title: '',
      dir: join(home, 'sessions', WS_A, 's-f4a-old'),
      updatedAt: T1,
    };
    const s2 = {
      id: 's-f4a-new',
      workspaceId: WS_A,
      title: '',
      dir: join(home, 'sessions', WS_A, 's-f4a-new'),
      updatedAt: T3,
    };
    const host = new TantivySearchHost({ directory: dir });
    openHosts.push(host);
    host.sync([s1]);
    await expect.poll(() => host.snapshot().state, { timeout: 10_000 }).toBe('ready');
    expect(host.snapshot().documents).toBe(333);

    const manifestPath = join(dir, 'manifest.sqlite');
    const db = new DatabaseSync(manifestPath);
    try {
      db.exec(
        `CREATE TRIGGER refuse_post BEFORE UPDATE OF published_generation ON manifest_meta ` +
        `WHEN NEW.published_generation > OLD.published_generation ` +
        `BEGIN SELECT RAISE(ABORT, 'reject_post'); END;`,
      );
    } finally {
      db.close();
    }

    await appendFile(s1Path, `${userLine('badfirst staged', T2)}\n${userLine('badsecond staged', T2 + 1)}\n`, 'utf8');
    host.syncSession({ ...s1, updatedAt: T2 + 1 });
    await expect.poll(() => host.snapshot().state, { timeout: 10_000 }).toBe('unavailable');

    await expect(host.reindex([s2])).rejects.toThrow('reject_post');
    expect(host.snapshot().state).toBe('unavailable');

    const dbDrop = new DatabaseSync(manifestPath);
    try {
      dbDrop.exec('DROP TRIGGER refuse_post');
    } finally {
      dbDrop.close();
    }

    host.retryIndexer();
    await expect.poll(
      () => host.snapshot().state === 'ready' && !host.snapshot().stale && host.snapshot().pendingSessions === 0,
      { timeout: 10_000 },
    ).toBe(true);
    expect(host.snapshot().indexedSessions).toBe(1);
    expect(host.snapshot().documents).toBe(1);
    expect((await host.search(makeQuery('keepword'))).rows).toEqual([]);
    expect((await host.search(makeQuery('badfirst'))).rows).toEqual([]);
    expect((await host.search(makeQuery('badsecond'))).rows).toEqual([]);
    expect((await host.search(makeQuery('freshonly'))).rows).toHaveLength(1);
    expect((await host.search(makeQuery('commonword', 'terms', 'time_desc', 20))).rows).toHaveLength(1);

    await host.close();

    const reopened = new TantivySearchHost({ directory: dir });
    openHosts.push(reopened);
    await reopened.open();
    expect(reopened.snapshot().state).toBe('ready');
    expect(reopened.snapshot().indexedSessions).toBe(1);
    expect(reopened.snapshot().documents).toBe(1);
    expect((await reopened.search(makeQuery('keepword'))).rows).toEqual([]);
    expect((await reopened.search(makeQuery('freshonly'))).rows).toHaveLength(1);
  });

  it('F4a: retains authoritative retirement when reindex([]) fails during pending promotion and converges to zero on single retryIndexer', async () => {
    const dir = join(home, 'tantivy-f4a-reindex-empty');
    const baselineLines = [
      userLine('baseline keepword', T1),
      ...Array.from({ length: 332 }, (_, idx) => userLine(`baseline filler ${idx}`, T1 + idx + 1)),
    ];
    const s1Path = await writeWire(home, WS_A, 's-f4a-empty', baselineLines);
    const s1 = {
      id: 's-f4a-empty',
      workspaceId: WS_A,
      title: '',
      dir: join(home, 'sessions', WS_A, 's-f4a-empty'),
      updatedAt: T1,
    };
    const host = new TantivySearchHost({ directory: dir });
    openHosts.push(host);
    host.sync([s1]);
    await expect.poll(() => host.snapshot().state, { timeout: 10_000 }).toBe('ready');
    expect(host.snapshot().documents).toBe(333);

    const manifestPath = join(dir, 'manifest.sqlite');
    const db = new DatabaseSync(manifestPath);
    try {
      db.exec(
        `CREATE TRIGGER refuse_post BEFORE UPDATE OF published_generation ON manifest_meta ` +
        `WHEN NEW.published_generation > OLD.published_generation ` +
        `BEGIN SELECT RAISE(ABORT, 'reject_post'); END;`,
      );
    } finally {
      db.close();
    }

    await appendFile(s1Path, `${userLine('badfirst staged', T2)}\n${userLine('badsecond staged', T2 + 1)}\n`, 'utf8');
    host.syncSession({ ...s1, updatedAt: T2 + 1 });
    await expect.poll(() => host.snapshot().state, { timeout: 10_000 }).toBe('unavailable');

    await expect(host.reindex([])).rejects.toThrow('reject_post');
    expect(host.snapshot().state).toBe('unavailable');

    const dbDrop = new DatabaseSync(manifestPath);
    try {
      dbDrop.exec('DROP TRIGGER refuse_post');
    } finally {
      dbDrop.close();
    }

    host.retryIndexer();
    await expect.poll(
      () => host.snapshot().state === 'ready' && !host.snapshot().stale && host.snapshot().pendingSessions === 0,
      { timeout: 10_000 },
    ).toBe(true);
    expect(host.snapshot().indexedSessions).toBe(0);
    expect(host.snapshot().documents).toBe(0);
    expect((await host.search(makeQuery('keepword'))).rows).toEqual([]);
    expect((await host.search(makeQuery('badfirst'))).rows).toEqual([]);
    expect((await host.search(makeQuery('badsecond'))).rows).toEqual([]);

    await host.close();

    const reopened = new TantivySearchHost({ directory: dir });
    openHosts.push(reopened);
    await reopened.open();
    expect(reopened.snapshot().state).toBe('ready');
    expect(reopened.snapshot().indexedSessions).toBe(0);
    expect(reopened.snapshot().documents).toBe(0);
    expect((await reopened.search(makeQuery('keepword'))).rows).toEqual([]);
  });

  it('F4b: retains unpublished pending sessions when reindex final flush fails and recovers via retryIndexer', async () => {
    await writeWire(home, WS_A, 's-r1', [userLine('present alpha one', T1)]);
    await writeWire(home, WS_A, 's-r2', [userLine('present beta two', T2)]);
    const items = [makeSummary(WS_A, 's-r1', 'r1', T1), makeSummary(WS_A, 's-r2', 'r2', T2)];
    const service = new GlobalSearchService(makeSessionIndex(items), makeBootstrap(home), noopLog, makeFlags());
    openServices.push(service);
    await service.reindex();
    expect((await service.search({ query: 'present', indexOnly: true })).items).toHaveLength(2);

    const manifestPath = join(home, 'search-index-tantivy-v1', 'manifest.sqlite');
    const db = new DatabaseSync(manifestPath);
    try {
      db.exec(`CREATE TRIGGER fail_stage BEFORE INSERT ON manifest_pending_deltas WHEN NEW.kind = 'session_upsert' BEGIN SELECT RAISE(ABORT, 'reject_final_flush'); END;`);
    } finally {
      db.close();
    }

    await expect(service.reindex()).rejects.toThrow('reject_final_flush');
    const failedStatus = (await service.status()).indexer!;
    expect(failedStatus.state).toBe('unavailable');
    expect(failedStatus.stale).toBe(true);
    expect(failedStatus.pendingSessions).toBe(2);
    expect(failedStatus.degraded).toContain('reject_final_flush');

    const db2 = new DatabaseSync(manifestPath);
    try {
      db2.exec('DROP TRIGGER fail_stage');
    } finally {
      db2.close();
    }

    service.retryIndexer();
    await expect.poll(async () => {
      const st = (await service.status()).indexer!;
      return st.state === 'ready' && st.pendingSessions === 0;
    }, { timeout: 10_000 }).toBe(true);
    const recovered = await service.search({ query: 'present', indexOnly: true });
    expect(recovered.items).toHaveLength(2);
  });

  it('F7: preserves existing indexed sessions when readonly host promotes without authoritative full inventory', async () => {
    const dir = join(home, 'tantivy-f7-takeover');
    await writeWire(home, WS_A, 's1', [userLine('targetword session one', T1)]);
    await writeWire(home, WS_A, 's2', [userLine('targetword session two', T2)]);
    const s1 = { id: 's1', workspaceId: WS_A, title: 's1', dir: join(home, 'sessions', WS_A, 's1'), updatedAt: T1 };
    const s2 = { id: 's2', workspaceId: WS_A, title: 's2', dir: join(home, 'sessions', WS_A, 's2'), updatedAt: T2 };

    const host1 = new TantivySearchHost({ directory: dir });
    openHosts.push(host1);
    host1.sync([s1, s2]);
    await expect.poll(() => host1.snapshot().state === 'ready' && host1.snapshot().indexedSessions === 2, { timeout: 10_000 }).toBe(true);

    const host2 = new TantivySearchHost({ directory: dir });
    openHosts.push(host2);
    await host2.open();
    expect(host2.snapshot().state).toBe('readonly');
    expect((await host2.search(makeQuery('targetword'))).rows).toHaveLength(2);

    await host1.close();
    openHosts.splice(openHosts.indexOf(host1), 1);

    host2.retryIndexer();
    await expect.poll(() => host2.snapshot().state === 'ready', { timeout: 10_000 }).toBe(true);
    expect((await host2.search(makeQuery('targetword'))).rows).toHaveLength(2);
    const dbCheck1 = new DatabaseSync(join(dir, 'manifest.sqlite'), { readOnly: true });
    try {
      expect((dbCheck1.prepare('SELECT count(*) AS n FROM manifest_sessions').get() as { n: number }).n).toBe(2);
    } finally {
      dbCheck1.close();
    }

    const host3 = new TantivySearchHost({ directory: dir });
    openHosts.push(host3);
    await host3.open();
    expect(host3.snapshot().state).toBe('readonly');
    await host2.close();
    openHosts.splice(openHosts.indexOf(host2), 1);

    host3.syncSession(s1);
    host3.retryIndexer();
    await expect.poll(() => host3.snapshot().state === 'ready' && host3.snapshot().pendingSessions === 0, { timeout: 10_000 }).toBe(true);
    expect((await host3.search(makeQuery('targetword'))).rows).toHaveLength(2);
    const dbCheck2 = new DatabaseSync(join(dir, 'manifest.sqlite'), { readOnly: true });
    try {
      expect((dbCheck2.prepare('SELECT count(*) AS n FROM manifest_sessions').get() as { n: number }).n).toBe(2);
    } finally {
      dbCheck2.close();
    }
  });

  it('B1: treats query_deadline_ms=0 and max_candidates=0 as unlimited consistently across Tantivy, SQLite, and live routes', async () => {
    const lines = Array.from({ length: 30 }, (_, i) => userLine(`capword row${i}`, T1 + i));
    const sessionDir = join(home, 'sessions', WS_A, 's-b1');
    await writeWire(home, WS_A, 's-b1', lines);
    await writeFile(join(sessionDir, 'state.json'), JSON.stringify({ title: 'b1' }), 'utf8');
    const items = [makeSummary(WS_A, 's-b1', 'b1', T2)];
    const store = makeLiveStore('s-b1', ['capword live0', 'capword live1', 'capword live2', 'capword live3']);
    const liveSource = {
      forSessionLive: (id: string) => (id === 's-b1' ? store : undefined),
      whenReady: async () => {},
      ensureAgentHistory: async (_sessionId: string, agentId: string) => store.getAgent(agentId),
    };

    const cases = [
      { deadline: 5000, cap: 100, expectedIndex: 30, expectedLive: 4, expectCap: false },
      { deadline: 0, cap: 100, expectedIndex: 30, expectedLive: 4, expectCap: false },
      { deadline: 5000, cap: 0, expectedIndex: 30, expectedLive: 4, expectCap: false },
      { deadline: 0, cap: 0, expectedIndex: 30, expectedLive: 4, expectCap: false },
      { deadline: 5000, cap: 5, expectedIndex: 5, expectedLive: 4, expectCap: true },
    ] as const;

    for (const backend of ['tantivy', 'sqlite'] as const) {
      for (const spec of cases) {
        const subHome = await mkdtemp(join(home, `b1-${backend}-${spec.deadline}-${spec.cap}-`));
        await writeWire(subHome, WS_A, 's-b1', lines);
        await writeFile(join(subHome, 'sessions', WS_A, 's-b1', 'state.json'), JSON.stringify({ title: 'b1' }), 'utf8');
        const svc = new GlobalSearchService(
          makeSessionIndex(items),
          makeBootstrap(subHome),
          noopLog,
          makeFlags(),
          makeConfig({ query_deadline_ms: spec.deadline, max_candidates: spec.cap }, backend),
        );
        openServices.push(svc);
        await svc.reindex();
        svc.setLiveTranscriptSource(liveSource);

        const termsRes = await svc.search({ query: 'capword', pageSize: 50, indexOnly: true });
        const litRes = await svc.search({ query: 'capword', mode: 'literal', pageSize: 50, indexOnly: true });
        const liveRes = await svc.search({ query: 'capword', container: { sessionId: 's-b1' }, pageSize: 50 });

        expect(termsRes.items.length, `${backend} terms ${spec.deadline}/${spec.cap}`).toBe(spec.expectedIndex);
        expect(litRes.items.length, `${backend} literal ${spec.deadline}/${spec.cap}`).toBe(spec.expectedIndex);
        expect(liveRes.items.length, `${backend} live ${spec.deadline}/${spec.cap}`).toBe(spec.expectedLive);
        if (spec.expectCap) {
          expect(termsRes.incomplete).toBe('candidate_cap');
          expect(litRes.incomplete).toBe('candidate_cap');
        } else {
          expect(termsRes.incomplete).toBeUndefined();
          expect(litRes.incomplete).toBeUndefined();
          expect(liveRes.incomplete).toBeUndefined();
        }
        svc.dispose();
        await drainGlobalSearchDisposals();
        openServices.pop();
      }
    }
  }, 60_000);

  it('B2: continues past 100 stale-directory hits to return the 101st valid document at pageSize 1 and 10', async () => {
    const retiringLines = Array.from({ length: 100 }, (_, i) => userLine(`retiring validword ${i}`, T2 + i));
    await writeWire(home, WS_A, 's-retiring', retiringLines);
    await writeWire(home, WS_A, 's-wanted', [userLine('wanted validword survivor', T1)]);
    const items = [makeSummary(WS_A, 's-retiring', 'retiring', T3), makeSummary(WS_A, 's-wanted', 'wanted', T1)];
    const service = new GlobalSearchService(
      makeSessionIndex(items),
      makeBootstrap(home),
      noopLog,
      makeFlags(),
      makeConfig({ query_deadline_ms: 0, max_candidates: 0 }),
    );
    openServices.push(service);
    await service.reindex();

    service.syncDebounceMs = 60_000;
    await rm(join(home, 'sessions', WS_A, 's-retiring'), { recursive: true, force: true });

    for (const pageSize of [1, 10]) {
      const page = await service.search({
        query: 'validword',
        sort: 'time_desc',
        pageSize,
        indexOnly: true,
      });
      expect(page.items.map((h) => h.sessionId), `pageSize=${pageSize}`).toEqual(['s-wanted']);
      expect(page.hasMore).toBe(false);
      expect(page.incomplete).toBeUndefined();
    }
  });

  it('F4c: surfaces SQLite write failure via degraded state/events and immediately wakes live indexer on retryIndexer', async () => {
    const sqliteHome = await mkdtemp(join(home, 'f4c-sqlite-'));
    const filePath = await writeWire(sqliteHome, WS_A, 's-sql', [userLine('seed sqlite initial', T1)]);
    const items = [makeSummary(WS_A, 's-sql', 'sql', T1)];
    const publishedEvents: unknown[] = [];
    const events = {
      publish: (event: unknown) => { publishedEvents.push(event); },
      onDidPublish: Event.None,
    } as unknown as IEventService;
    const service = new GlobalSearchService(
      makeSessionIndex(items),
      makeBootstrap(sqliteHome),
      noopLog,
      makeFlags(),
      makeConfig(undefined, 'sqlite'),
      events,
    );
    openServices.push(service);
    await service.reindex();

    const dbPath = join(sqliteHome, 'search-index-v2', 'index.sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TRIGGER fail_sqlite_update BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'sqlite_readback_reject'); END;`);
    } finally {
      db.close();
    }

    service.syncDebounceMs = 0;
    await appendFile(filePath, `${userLine('recoveredword sqlite live', T2)}\n`, 'utf8');
    items[0] = makeSummary(WS_A, 's-sql', 'sql', T2);
    await service.search({ query: 'seed', indexOnly: true });

    await expect.poll(async () => (await service.status()).indexer?.state, { timeout: 10_000 }).toBe('unavailable');
    const failedIndexer = (await service.status()).indexer!;
    expect(failedIndexer.stale).toBe(true);
    expect(failedIndexer.degraded).toContain('sqlite_readback_reject');
    expect(
      publishedEvents.some((ev) =>
        typeof ev === 'object' && ev !== null && 'payload' in ev &&
        typeof (ev as { payload?: { degraded?: string } }).payload?.degraded === 'string' &&
        (ev as { payload?: { degraded?: string } }).payload!.degraded!.includes('sqlite_readback_reject'),
      ),
    ).toBe(true);

    const app = Fastify();
    registerSearchRoutes(app, {
      accessor: { get: (id: unknown) => (id === IGlobalSearchService ? service : undefined) },
    } as unknown as Scope);
    try {
      const statusBefore = await app.inject({ method: 'GET', url: '/search/status' });
      expect(statusBefore.statusCode).toBe(200);
      const statusBeforeBody = statusBefore.json() as {
        data: { index_state: { state: string; stale?: boolean; degraded?: string } };
      };
      expect(statusBeforeBody.data.index_state.state).toBe('unavailable');
      expect(statusBeforeBody.data.index_state.stale).toBe(true);
      expect(statusBeforeBody.data.index_state.degraded).toContain('sqlite_readback_reject');

      const db2 = new DatabaseSync(dbPath);
      try {
        db2.exec('DROP TRIGGER fail_sqlite_update');
      } finally {
        db2.close();
      }

      const retryStart = performance.now();
      const retryRes = await app.inject({ method: 'POST', url: '/search/retry' });
      expect(retryRes.statusCode).toBe(200);
      await expect.poll(async () => {
        const st = (await service.status()).indexer!;
        return st.state === 'ready' && st.pendingSessions === 0;
      }, { timeout: 5_000 }).toBe(true);
      expect(performance.now() - retryStart).toBeLessThan(5_000);

      const statusAfter = await app.inject({ method: 'GET', url: '/search/status' });
      expect(statusAfter.statusCode).toBe(200);
      const statusAfterBody = statusAfter.json() as {
        data: { index_state: { state: string; degraded?: string } };
      };
      expect(statusAfterBody.data.index_state.state).toBe('ready');
      expect(statusAfterBody.data.index_state.degraded).toBeUndefined();
      expect((await service.search({ query: 'recoveredword', indexOnly: true })).items).toHaveLength(1);
    } finally {
      await app.close();
    }
  }, 30_000);

  it('F5: frames long-body normalized auto matches past offset 220 with original fullwidth and halfwidth katakana text', async () => {
    const prefix = '日志'.repeat(110);
    await writeWire(home, WS_A, 's-f5-long', [
      userLine(`${prefix} ＡＢ route marker`, T1),
      userLine(`${prefix} ｶﾀｶﾅ tail marker`, T2),
    ]);
    const items = [makeSummary(WS_A, 's-f5-long', 'f5-long', T2)];
    const service = new GlobalSearchService(makeSessionIndex(items), makeBootstrap(home), noopLog, makeFlags());
    openServices.push(service);
    await service.reindex();

    const fw = await service.search({ query: 'ab', historyMode: 'auto', workspaceId: WS_A, indexOnly: true });
    expect(fw.items).toHaveLength(1);
    expect(fw.items[0]?.snippet).toContain('ＡＢ');

    const hw = await service.search({ query: 'カタ', historyMode: 'auto', workspaceId: WS_A, indexOnly: true });
    expect(hw.items).toHaveLength(1);
    expect(hw.items[0]?.snippet).toContain('ｶﾀｶﾅ');
  });
});
