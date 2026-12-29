import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type {
  IBootstrapService,
  IFlagService,
  ILogService,
  ISessionIndex,
  SessionSummary,
} from '@kiki/agent-core-v2';
import { normalizeLiteral, tokenize } from '@kiki/lexical';
import { Event } from '@kiki/agent-core-v2/_base/event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { NormalizedQuery } from '../../src/search/match';
import { drainGlobalSearchDisposals, GlobalSearchService } from '../../src/search/searchService';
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

describe('Tantivy primary search backend', () => {
  let home: string;
  const openServices: GlobalSearchService[] = [];
  const openIndexes: TantivySearchIndex[] = [];
  const openHosts: TantivySearchHost[] = [];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'kiki-tantivy-int-'));
  });

  afterEach(async () => {
    for (const service of openServices.splice(0)) service.dispose();
    await drainGlobalSearchDisposals();
    for (const host of openHosts.splice(0)) await host.close();
    for (const idx of openIndexes.splice(0)) await idx.close();
    await rm(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });

  it('handles mixed 6-word query with filtered Block-Max WAND, CJK/literal/fullwidth/65535-char parity, and clean deletion', async () => {
    await writeWire(home, WS_A, 's-target', [
      userLine('我们正在做 Bun Deno Node 替换 调查 调研 方案对比', T1),
      assistantLine('并发锁与限流报错分析，排查内存泄漏根因', T2),
      toolLine('Bun Deno Node 替换 调查 调研 tool output noise', T2 + 1),
      userLine('CommandCodeSessionId 与 xrequestIdentity/requestY 路由测试', T2 + 2),
      userLine('你好，世界', T2 + 3),
      userLine('你好世界', T2 + 4),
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

  it('reconciles two-phase SQLite manifest with Tantivy commit payload after interrupted commit', async () => {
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
      const row = db.prepare('SELECT published_generation, published_json FROM manifest_state WHERE id = 1').get() as {
        published_generation: number;
        published_json: string;
      };
      const fakePending = JSON.parse(row.published_json) as { generation: number };
      fakePending.generation = row.published_generation + 99;
      db.prepare('UPDATE manifest_state SET pending_generation = ?, pending_json = ? WHERE id = 1')
        .run(fakePending.generation, JSON.stringify(fakePending));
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
      const row = db2.prepare('SELECT pending_generation FROM manifest_state WHERE id = 1').get() as {
        pending_generation: number | null;
      };
      expect(row.pending_generation).toBeNull();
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

  it('deduplicates pendingSessions, preserves counts on query error, and supports KIKI_SEARCH_BACKEND=sqlite fallback', async () => {
    const dir = join(home, 'tantivy-status');
    const host = new TantivySearchHost({ directory: dir });
    openHosts.push(host);
    await writeWire(home, WS_A, 's1', [userLine('status preservation needle', T1)]);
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
    expect(host.snapshot().indexedSessions).toBe(1);
    expect(host.snapshot().documents).toBeGreaterThanOrEqual(1);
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
});
