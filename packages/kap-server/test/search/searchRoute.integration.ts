import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { IEventService, ISessionIndex, type SessionSummary } from '@kiki/agent-core-v2';
import { createKlient } from '@kiki/klient/http';
import { SearchIndexStateChanged } from '../../src/search/events';
import { IGlobalSearchService } from '../../src/search/searchService';
import { Event } from '@kiki/agent-core-v2/_base/event';
import { TranscriptStore } from '@kiki/transcript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type RunningServer, startServer } from '../../src/start';
import { TEST_HOST_IDENTITY } from '../helpers/hostIdentity';
import { authedFetch } from '../helpers/auth';

interface Envelope<T> {
  code: number;
  msg: string;
  data: T;
  request_id: string;
  details?: { path: string; message: string }[];
}

interface SearchPageWire {
  items: {
    session_id: string;
    workspace_id: string;
    session_title: string;
    agent_id: string;
    role: string;
    snippet: string;
    time: number;
    turn?: number;
    step_id?: string;
    score: number;
  }[];
  has_more: boolean;
  page_token?: string;
  incomplete?: string;
  index_state: {
    state: string;
    indexed_sessions: number;
    total_sessions: number;
    documents: number;
    reason?: string;
  };
  source: string;
}

const WS = 'ws_route';

function stubSessionIndex(summaries: SessionSummary[]): ISessionIndex {
  return {
    _serviceBrand: undefined,
    prepare: async () => ({ source: 'authoritative', state: 'uninitialized', degradedCount: 0 }),
    onDidChangeStatus: Event.None as ISessionIndex['onDidChangeStatus'],
    status: () => ({ source: 'authoritative', state: 'uninitialized', degradedCount: 0 }),
    listRecent: async () => ({ items: summaries, nextCursor: undefined }),
    get: async () => undefined,
    archiveFamily: async () => [],
    count: async () => summaries.length,
    remove: async () => {},
  };
}

describe('server-v2 /api/search', () => {
  let server: RunningServer | undefined;
  let home: string | undefined;
  let base: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'kimi-server-v2-search-'));
    const sessionDir = join(home, 'sessions', WS, 's1', 'agents', 'main');
    await mkdir(sessionDir, { recursive: true });
    await writeFile(
      join(home, 'sessions', WS, 's1', 'state.json'),
      JSON.stringify({ title: '苹果询价' }),
      'utf8',
    );
    await writeFile(
      join(sessionDir, 'wire.jsonl'),
      [
        JSON.stringify({
          type: 'context.append_message',
          time: 1_700_000_000_000,
          message: {
            role: 'user',
            content: [{ type: 'text', text: '帮我查一下苹果的价格' }],
            origin: { kind: 'user' },
          },
        }),
        JSON.stringify({
          type: 'context.append_loop_event',
          time: 1_700_000_000_100,
          event: { type: 'step.begin', uuid: 'u1', turnId: '0', step: 1 },
        }),
        JSON.stringify({
          type: 'context.append_loop_event',
          time: 1_700_000_000_200,
          event: {
            type: 'content.part',
            stepUuid: 'u1',
            part: { type: 'text', text: '苹果现价每斤九块九。' },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const summaries: SessionSummary[] = [
      {
        id: 's1',
        workspaceId: WS,
        title: '苹果询价',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        archived: false,
      },
    ];
    server = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      logLevel: 'silent',
      seeds: [[ISessionIndex, stubSessionIndex(summaries)]],
    });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    if (home !== undefined) {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      home = undefined;
    }
  });

  async function postSearch(body: unknown): Promise<Envelope<SearchPageWire>> {
    const res = await authedFetch(server!, base, '/api/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return (await res.json()) as Envelope<SearchPageWire>;
  }

  it('S2 forwards klient abort through REST into live preparation and serializes partial coverage', async () => {
    const store = new TranscriptStore('s1');
    store.ensureAgent('main', { agentId: 'main', type: 'main' });
    store.getAgent('main')!.noteOlderHistory();
    let enter!: () => void;
    let stop!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    let preparing = true;
    server!.core.accessor.get(IGlobalSearchService).setLiveTranscriptSource({
      forSessionLive: () => store,
      whenReady: async () => {},
      ensureAgentHistory: async () => { throw new Error('full history must not be requested'); },
    }, {
      scan: async (_session, _agent, signal) => {
        if (!preparing) return { complete: false, nextByteOffset: 0, ordinal: 0, bytesRead: 128,
          recordsRead: 0, incarnation: 'example', gaps: ['record_exceeds_page_budget'], hits: [] };
        enter();
        return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => {
          stop(); reject(signal!.reason);
        }, { once: true }));
      },
    });
    const client = createKlient({ endpoint: base, token: server!.localOwnerToken });
    try {
      const controller = new AbortController();
      const pending = client.rest!.search.messages({ query: 'needle', container: { session_id: 's1', agent_id: 'main' } }, { signal: controller.signal });
      await entered;
      controller.abort();
      await expect(pending).rejects.toBeInstanceOf(Error);
      await stopped;
      preparing = false;
      const partial = await client.rest!.search.messages({ query: 'newneedle', container: { session_id: 's1', agent_id: 'main' } });
      expect(partial.incomplete).toBe('scan_budget');
      expect(partial.coverage).toEqual({ domain: 'full_text', complete: false,
        gaps: ['record_exceeds_page_budget', 'history_partial', 'page_local_order'], scanned: { bytes: 128, records: 0 } });
    } finally { await client.close(); }
  });

  it('SQ2-R2 preserves invalid_page_token through the real SQLite worker, service and REST envelope', async () => {
    const search = server!.core.accessor.get(IGlobalSearchService);
    await search.reindex();
    const query = { query: '苹果', page_size: 1 };
    const first = await postSearch(query);
    expect(first.code).toBe(0);
    expect(first.data.page_token).toBeDefined();
    await search.reindex();
    await expect(search.search({ query: '苹果', pageSize: 1, pageToken: first.data.page_token }))
      .rejects.toMatchObject({ reason: 'invalid_page_token' });
    const stale = await postSearch({ ...query, page_token: first.data.page_token });
    expect(stale.code).toBe(40001);
    expect(stale.msg).toBe('pageToken was issued by an older index generation (the index was rebuilt, reopened or rescanned); restart the search');
  });

  it('delivers index snapshots on the shared authenticated WebSocket without a session subscription', async () => {
    const client = createKlient({ endpoint: base, token: server!.localOwnerToken });
    const received: unknown[] = [];
    const subscription = client.events.on('search.indexStateChanged', (state) => received.push(state));
    try {
      await subscription.ready;
      const state = { state: 'building' as const, indexed_sessions: 2, total_sessions: 3, documents: 100, stale: true };
      server!.core.accessor.get(IEventService).publish(new SearchIndexStateChanged({ payload: state }));
      for (let n = 0; received.length === 0 && n < 100; n++) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(received).toEqual([state]);
      subscription.dispose();
      server!.core.accessor.get(IEventService).publish(new SearchIndexStateChanged({ payload: { ...state, state: 'ready' } }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(received).toHaveLength(1);
    } finally { subscription.dispose(); await client.close(); }
  });

  it('searches across sessions and returns the wire-shaped page', { timeout: 20_000 }, async () => {
    let body: Envelope<SearchPageWire> | undefined;
    for (let attempt = 0; attempt < 100; attempt++) {
      body = await postSearch({ query: '苹果' });
      expect(body.code).toBe(0);
      const items = body.data.items;
      if (
        items.some((h) => h.role === 'user') &&
        items.some((h) => h.role === 'assistant') &&
        items.some((h) => h.role === 'title')
      ) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(body).toBeDefined();
    expect(body!.data.items.length).toBeGreaterThan(0);

    const hit = body!.data.items.find((h) => h.role === 'user');
    expect(hit).toBeDefined();
    expect(hit!.session_id).toBe('s1');
    expect(hit!.workspace_id).toBe(WS);
    expect(hit!.session_title).toBe('苹果询价');
    expect(hit!.agent_id).toBe('main');
    expect(hit!.snippet).toContain('苹果');
    expect(hit!.step_id).toBeUndefined();
    const assistant = body!.data.items.find((h) => h.role === 'assistant');
    expect(assistant).toBeDefined();
    expect(assistant!.turn).toBe(0);
    expect(assistant!.step_id).toBe('t0.1');
    expect(body!.data.items.some((h) => h.role === 'title')).toBe(true);
    expect(body!.data.has_more).toBe(false);
    expect(['building', 'ready', 'readonly']).toContain(body!.data.index_state.state);
    expect(body!.data.source).toBe('index');
  });

  it('reports index progress on an authenticated REST status route', async () => {
    const response = await authedFetch(server!, base, '/api/search/status');
    expect(response.status).toBe(200);
    const body = await response.json() as Envelope<{ index_state: SearchPageWire['index_state'] }>;
    expect(body.code).toBe(0);
    expect(['building', 'ready', 'readonly']).toContain(body.data.index_state.state);
    expect(body.data.index_state.indexed_sessions).toBeGreaterThanOrEqual(0);
    expect(body.data.index_state.total_sessions).toBeGreaterThanOrEqual(0);
  });

  it('accepts an authenticated search retry without a search body', async () => {
    const response = await authedFetch(server!, base, '/api/search/retry', { method: 'POST' });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ code: 0, data: { retried: true } });
  });

  it('rejects invalid bodies with 40001', async () => {
    const emptyQuery = await postSearch({ query: '' });
    expect(emptyQuery.code).toBe(40001);

    const oversizedPage = await postSearch({ query: '苹果', page_size: 51 });
    expect(oversizedPage.code).toBe(40001);

    const badSort = await postSearch({ query: '苹果', sort: 'newest' });
    expect(badSort.code).toBe(40001);

    const badMode = await postSearch({ query: '苹果', mode: 'exact' });
    expect(badMode.code).toBe(40001);

    const emptyWorkspace = await postSearch({ query: '苹果', workspace_id: '' });
    expect(emptyWorkspace.code).toBe(40001);

    const shortLiteral = await postSearch({ query: '苹', mode: 'literal' });
    expect(shortLiteral.code).toBe(40001);
    expect(shortLiteral.msg).toContain('at least 2 characters');

    const nullToken = await postSearch({
      query: '苹果',
      page_token: Buffer.from('null').toString('base64url'),
    });
    expect(nullToken.code).toBe(40001);
  });

  it('scopes results to a workspace_id', { timeout: 20_000 }, async () => {
    let body: Envelope<SearchPageWire> | undefined;
    for (let attempt = 0; attempt < 100; attempt++) {
      body = await postSearch({ query: '苹果', workspace_id: WS });
      expect(body.code).toBe(0);
      if (body.data.items.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(body).toBeDefined();
    expect(body!.data.items.length).toBeGreaterThan(0);
    expect(body!.data.items.every((h) => h.workspace_id === WS)).toBe(true);

    const foreign = await postSearch({ query: '苹果', workspace_id: 'ws_other' });
    expect(foreign.code).toBe(0);
    expect(foreign.data.items).toEqual([]);
  });

  it('serves literal mode through the wire', { timeout: 20_000 }, async () => {
    let body: Envelope<SearchPageWire> | undefined;
    for (let attempt = 0; attempt < 100; attempt++) {
      body = await postSearch({ query: '的价格', mode: 'literal' });
      expect(body.code).toBe(0);
      if (body.data.items.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(body).toBeDefined();
    const hit = body!.data.items.find((h) => h.role === 'user');
    expect(hit).toBeDefined();
    expect(hit!.snippet).toContain('的价格');
    expect(hit!.score).toBe(0);
    expect(body!.data.items.some((h) => h.role === 'assistant')).toBe(false);
    expect(body!.data.incomplete).toBeUndefined();
  });
});

describe('server-v2 session routes with the global search DB unavailable', () => {
  let server: RunningServer | undefined;
  let home: string | undefined;
  let base: string;

  let prevBackend: string | undefined;

  beforeEach(async () => {
    prevBackend = process.env['KIKI_SEARCH_BACKEND'];
    process.env['KIKI_SEARCH_BACKEND'] = 'sqlite';
    home = await mkdtemp(join(tmpdir(), 'kimi-server-v2-search-down-'));
    const directory = join(home, 'search-index-v2');
    await mkdir(directory);
    const foreign = new DatabaseSync(join(directory, 'index.sqlite'));
    foreign.exec('PRAGMA application_id=123; CREATE TABLE user_data(value TEXT)');
    foreign.close();
  });

  afterEach(async () => {
    if (prevBackend === undefined) delete process.env['KIKI_SEARCH_BACKEND'];
    else process.env['KIKI_SEARCH_BACKEND'] = prevBackend;
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    if (home !== undefined) {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      home = undefined;
    }
  });

  async function boot(): Promise<void> {
    server = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home as string,
      logLevel: 'silent',
    });
    base = `http://127.0.0.1:${server.port}`;
  }

  async function getJson<T>(path: string): Promise<Envelope<T>> {
    const res = await authedFetch(server as RunningServer, base, path);
    return (await res.json()) as Envelope<T>;
  }

  async function postJson<T>(path: string, body?: unknown): Promise<Envelope<T>> {
    const res = await authedFetch(server as RunningServer, base, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    return (await res.json()) as Envelope<T>;
  }

  it('session list / create / get / cold resume pass with the search index down', { timeout: 30_000 }, async () => {
    await boot();
    const created = await postJson<{ id: string }>('/api/sessions', {
      metadata: { cwd: home },
    });
    expect(created.code).toBe(0);
    const id = created.data.id;
    const list = await getJson<{ items: { id: string }[] }>('/api/sessions');
    expect(list.code).toBe(0);
    expect(list.data.items.map((item) => item.id)).toContain(id);
    await server!.close();
    server = undefined;

    await boot();
    const coldList = await getJson<{ items: { id: string }[] }>('/api/sessions');
    expect(coldList.code).toBe(0);
    expect(coldList.data.items.map((item) => item.id)).toContain(id);
    const got = await getJson<{ id: string }>(`/api/sessions/${id}`);
    expect(got.code).toBe(0);
    const messages = await getJson<{ items: unknown[] }>(`/api/sessions/${id}/messages`);
    expect(messages.code).toBe(0);

    const probe = await stat(join(home as string, 'search-index-v2', 'index.sqlite'));
    expect(probe.isFile()).toBe(true);
    const foreign = new DatabaseSync(join(home as string, 'search-index-v2', 'index.sqlite'), { readOnly: true });
    try { expect(foreign.prepare("SELECT name FROM sqlite_master WHERE name='user_data'").get()).toBeDefined(); }
    finally { foreign.close(); }
  });

  it('only the full-text search request reports the index outage', { timeout: 30_000 }, async () => {
    await boot();
    const created = await postJson<{ id: string }>('/api/sessions', {
      metadata: { cwd: home },
    });
    expect(created.code).toBe(0);

    await expect
      .poll(
        async () => (await postJson<SearchPageWire>('/api/search', { query: 'anything' })).data?.index_state.reason,
        { timeout: 10_000, interval: 100 },
      )
      .toBe('indexer_backoff');
    const search = await postJson<SearchPageWire>('/api/search', { query: 'anything' });
    expect(search.code).toBe(0);
    expect(search.data.items).toEqual([]);
    expect(search.data.index_state).toMatchObject({ state: 'unavailable', reason: 'indexer_backoff' });

    const list = await getJson<{ items: unknown[] }>('/api/sessions');
    expect(list.code).toBe(0);
  });
});
