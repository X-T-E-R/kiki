import { describe, expect, it, vi } from 'vitest';
import { IRetainedUsageService, ISessionIndex, IThreadCommunicationService, type HistorySearchPage, type Scope, type SessionSummary } from '@kiki/agent-core-v2';
import { Event } from '@kiki/agent-core-v2/_base/event';
import { ThreadCommunicationService } from '@kiki/agent-core-v2/app/threadCommunication/threadCommunicationService';
import type { TranscriptService } from '../src/services/transcript/transcriptService';
import { historyArchiveSeed } from '../src/services/historyArchive';

function fixture(live: boolean, unavailable = false, degradedBuilding = false) {
  const turn = {
    kind: 'turn', ordinal: 4, state: 'completed', origin: { kind: 'user' },
    prompt: '用户压缩前的原话', steps: [
      { stepId: 't4.1', frames: [{ kind: 'text', role: 'assistant', text: '旧回答' }] },
      { stepId: 't4.2', frames: [{ kind: 'tool', name: 'Read', input: { path: 'old.txt' }, output: '工具原始结果' }] },
    ],
  };
  const readColdSnapshotBounded = vi.fn(async () => ({
    snapshot: { items: [turn] }, bytesRead: 1234, recordsRead: 17, complete: true,
  }));
  const transcript = {
    forSessionLive: vi.fn(() => live ? {
      getAgent: () => ({ snapshot: () => ({ items: [] }) }),
    } : undefined),
    whenReady: vi.fn(async () => {}),
    ensureAgentHistory: vi.fn(async () => {}),
    readColdSnapshot: vi.fn(async () => ({ items: [turn] })),
    readColdSnapshotBounded,
  } as unknown as TranscriptService;
  const search = vi.fn(async () => ({
    items: [], hasMore: false,
    indexState: unavailable
      ? { state: 'unavailable' }
      : degradedBuilding
        ? { state: 'building', degraded: 'refresh failed' }
        : { state: 'ready' },
    source: 'index', unavailable: unavailable || undefined,
  }));
  const core = { accessor: { get: () => ({ search, get: async () => undefined }) } } as unknown as Scope;
  const seed = historyArchiveSeed(() => core, () => transcript);
  const archive = seed[0]![1] as ReturnType<typeof historyArchiveSeed>[number][1] & {
    readTurn(sessionId: string, agentId: string, turn: number, stepId?: string): Promise<string | undefined>;
    search(query: unknown): Promise<unknown>;
  };
  return { archive, transcript, search, readColdSnapshotBounded };
}

describe('history archive', () => {
  it('does not claim complete peer search when history is preparing without a cursor', async () => {
    const listMessages = vi.fn(async () => ({ items: [], incomplete: 'history_preparing' }));
    const core = { accessor: { get: () => ({ listMessages }) } } as unknown as Scope;
    const archive = historyArchiveSeed(() => core, () => ({} as TranscriptService))[0]![1] as {
      search(input: unknown): Promise<HistorySearchPage>;
    };
    const page = await archive.search({ peer: true, workspaceId: 'example-workspace', query: 'needle', pageSize: 5 });
    expect(page).toMatchObject({ items: [], hasMore: false, incomplete: 'history_preparing',
      indexState: { state: 'building' }, coverage: { complete: false, gaps: ['history_preparing'] } });
    expect(listMessages).toHaveBeenCalledOnce();
  });
  it('drops peer history when either local endpoint is private or a deleted private session', async () => {
    const ref = (sessionId: string) => ({ hostId: 'local', workspaceId: 'ws-a', sessionId });
    const messages = [
      { messageId: 'private-source', source: { kind: 'thread' as const, thread: { ref: ref('private-source'), deleted: false, archived: false } },
        target: { ref: ref('public-target'), deleted: false, archived: false }, content: 'needle', acceptedAt: 1, targetSeq: 1, delivery: 'delivered' as const },
      { messageId: 'deleted-private-source', source: { kind: 'thread' as const, thread: { ref: ref('deleted-private'), deleted: true, archived: false } },
        target: { ref: ref('public-target'), deleted: false, archived: false }, content: 'needle', acceptedAt: 1, targetSeq: 2, delivery: 'delivered' as const },
      { messageId: 'private-target', source: { kind: 'thread' as const, thread: { ref: ref('public-source'), deleted: false, archived: false } },
        target: { ref: ref('private-target'), deleted: false, archived: false }, content: 'needle', acceptedAt: 2, targetSeq: 1, delivery: 'delivered' as const },
      { messageId: 'public-pair', source: { kind: 'thread' as const, thread: { ref: ref('public-source'), deleted: false, archived: false } },
        target: { ref: ref('public-target'), deleted: false, archived: false }, content: 'needle', acceptedAt: 3, targetSeq: 1, delivery: 'delivered' as const },
    ];
    const service = { hostId: 'local', listMessages: vi.fn(async () => ({ items: messages, nextCursor: undefined })) };
    const sessions = { get: vi.fn(async (id: string) => id === 'deleted-private' ? undefined : ({ id, workspaceId: 'ws-a', private: id.startsWith('private') })) };
    const retained = { privateSessions: vi.fn(async () => [{ id: 'deleted-private', workspaceId: 'ws-a' }]) };
    const core = { accessor: { get: (id: unknown) => id === ISessionIndex ? sessions : id === IThreadCommunicationService ? service : id === IRetainedUsageService ? retained : undefined } } as unknown as Scope;
    const archive = historyArchiveSeed(() => core, () => ({} as TranscriptService))[0]![1] as {
      search(input: unknown): Promise<HistorySearchPage>;
    };
    const page = await archive.search({ peer: true, query: 'needle', workspaceId: 'ws-a', pageSize: 5 });
    expect(page.items.map((item) => item.communication?.messageId)).toEqual(['public-pair']);
    expect(sessions.get).toHaveBeenCalledWith('private-source', 'ws-a');
    expect(sessions.get).toHaveBeenCalledWith('private-target', 'ws-a');
    expect(retained.privateSessions).toHaveBeenCalledOnce();
  });

  it('routes private own-session literal and terms search through canonical transcript instead of empty global index', async () => {
    const { transcript, search, readColdSnapshotBounded } = fixture(true);
    const sessions = { get: vi.fn(async (id: string) => ({ id, workspaceId: 'ws-a', private: true })) };
    const core = { accessor: { get: (id: unknown) => id === ISessionIndex ? sessions : { search } } } as unknown as Scope;
    const archive = historyArchiveSeed(() => core, () => transcript)[0]![1] as {
      search(input: unknown): Promise<HistorySearchPage>;
    };
    for (const mode of ['literal', 'terms'] as const) {
      const page = await archive.search({ query: '旧回答', mode, workspaceId: 'ws-a', sessionId: 'private-self', agentId: 'main', pageSize: 5 });
      expect(page.items).toHaveLength(1);
      expect(page.items[0]?.snippet).toContain('旧回答');
    }
    expect(search).not.toHaveBeenCalled();
    expect(readColdSnapshotBounded).toHaveBeenCalledTimes(2);
  });

  it('recovers the exact user text and tool output from persisted pre-compaction transcript', async () => {
    const { archive, transcript, search } = fixture(true);
    const turn = await archive.readTurn('current', 'main', 4);
    expect(JSON.parse(turn!)).toMatchObject({ user: '用户压缩前的原话', steps: [
      { step_id: 't4.1', frames: [{ text: '旧回答' }] },
      { step_id: 't4.2', frames: [{ role: 'tool', output: '工具原始结果' }] },
    ] });
    expect(transcript.readColdSnapshot).toHaveBeenCalledWith('current', 'main');
    const step = JSON.parse((await archive.readTurn('current', 'main', 4, 't4.2'))!);
    expect(step.steps).toHaveLength(1);
    expect(step.steps[0].frames[0].output).toBe('工具原始结果');
    expect(await archive.readTurn('current', 'main', 4, 't4.9')).toBeUndefined();
    expect(search).not.toHaveBeenCalled();
  });

  it('filters private session hits from workspace history search without exposing their ids', async () => {
    const globalSearch = { search: vi.fn(async () => ({
      items: [
        { sessionId: 'private-session', workspaceId: 'ws-a', sessionTitle: 'Private', agentId: 'main',
          role: 'user' as const, snippet: 'needle', time: 1, score: 1 },
        { sessionId: 'public-session', workspaceId: 'ws-a', sessionTitle: 'Public', agentId: 'main',
          role: 'user' as const, snippet: 'needle', time: 2, score: 1 },
      ], hasMore: true, pageToken: 'next-page', indexState: { state: 'ready' as const }, source: 'index' as const,
    })) };
    const sessions = { get: vi.fn(async (id: string) => ({ id, workspaceId: 'ws-a', private: id === 'private-session' })) };
    const core = { accessor: { get: (id: unknown) => id === ISessionIndex ? sessions : globalSearch } } as unknown as Scope;
    const archive = historyArchiveSeed(() => core, () => ({} as TranscriptService))[0]![1] as {
      search(input: unknown): Promise<HistorySearchPage>;
    };
    const page = await archive.search({ query: 'needle', mode: 'literal', workspaceId: 'ws-a', pageSize: 5 });
    expect(page.items.map((item) => item.sessionId)).toEqual(['public-session']);
    expect(page).toMatchObject({ hasMore: true, pageToken: 'next-page' });
    expect(sessions.get).toHaveBeenCalledWith('private-session', 'ws-a');
  });

  it('delegates workspace-constrained search to the existing global index', async () => {
    const { archive, search } = fixture(false);
    await archive.search({ query: 'needle', mode: 'terms', workspaceId: 'ws-a', sessionId: 'old', pageSize: 8 });
    expect(search).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: 'ws-a', indexOnly: false, container: { sessionId: 'old', agentId: undefined }, pageSize: 8,
    }));
    await expect(archive.readTurn('old', '../outside', 0)).rejects.toThrow('Invalid agent id');
  });

  it('routes workspace auto/all/any through scoped indexed phrase confirmation', async () => {
    const { archive, search } = fixture(false);
    for (const mode of ['auto', 'all', 'any'] as const) {
      const page = await archive.search({ query: 'state badge', mode, workspaceId: 'ws-a',
        agentId: 'main', pageSize: 5 }) as HistorySearchPage;
      expect(search).toHaveBeenLastCalledWith(expect.objectContaining({
        query: 'state badge', mode: 'terms', historyMode: mode, workspaceId: 'ws-a',
        indexOnly: true, container: { sessionId: undefined, agentId: 'main' },
      }));
      expect(page.coverage).toMatchObject({ complete: true, domain: 'indexed_text',
        gaps: ['tool_tail_not_indexed', 'refs_unavailable'] });
    }
  });

  it('keeps partial building results on the index instead of using the fallback heuristic', async () => {
    const { archive, readColdSnapshotBounded } = fixture(false, false, true);
    const page = await archive.search({ query: 'needle', mode: 'terms', pageSize: 8 }) as HistorySearchPage;
    expect(page.source).toBe('index');
    expect(page.indexState.state).toBe('building');
    expect(readColdSnapshotBounded).not.toHaveBeenCalled();
  });

  it('handles index unavailability during the workspace privacy filter without hiding other errors', async () => {
    const { GlobalSearchError } = await import('../src/search/contract');
    const { transcript } = fixture(false);
    const search = vi.fn(async () => ({ items: [{ sessionId: 'example' }], hasMore: false, indexState: { state: 'ready' }, source: 'index' }));
    const lookup = vi.fn<() => Promise<never>>()
      .mockRejectedValueOnce(new GlobalSearchError('index_unavailable', 'workspace index unavailable'))
      .mockRejectedValueOnce(new Error('unexpected filter failure'));
    const core = { accessor: { get: (id: unknown) => id === ISessionIndex ? { get: lookup } : { search } } } as unknown as Scope;
    const archive = historyArchiveSeed(() => core, () => transcript)[0]![1] as {
      search(input: unknown): Promise<HistorySearchPage>;
    };
    const input = { query: 'needle', mode: 'terms', workspaceId: 'ws-a', pageSize: 5 };
    await expect(archive.search(input)).resolves.toMatchObject({ items: [], incomplete: 'index_unavailable', coverage: { complete: false } });
    await expect(archive.search(input)).rejects.toThrow('unexpected filter failure');
  });

  it('reports unavailable workspace coverage without silently narrowing to the current session', async () => {
    const { archive, readColdSnapshotBounded } = fixture(false, true);
    const page = await archive.search({ query: '原话', mode: 'terms', workspaceId: 'ws-a', pageSize: 8 }) as HistorySearchPage;
    expect(page).toMatchObject({ items: [], hasMore: false, source: 'index', incomplete: 'index_unavailable' });
    expect(page.coverage).toMatchObject({ complete: false, gaps: ['index_unavailable'] });
    expect(readColdSnapshotBounded).not.toHaveBeenCalled();
  });

  it.each([['current', 'main'], ['other', 'agent-example']])(
    'searches the explicitly requested %s / %s with bounded fallback', async (sessionId, agentId) => {
      const { archive, readColdSnapshotBounded, search } = fixture(false, true);
      const page = await archive.search({ query: '原话', mode: 'terms', workspaceId: 'ws-a',
        sessionId, agentId, pageSize: 8 }) as HistorySearchPage;
      expect(search).toHaveBeenCalledOnce();
      expect(readColdSnapshotBounded).toHaveBeenCalledWith(
        sessionId, agentId, expect.objectContaining({ maxBytes: 2 << 20, maxRecords: 10_000 }),
      );
      expect(page.warning).toBe('search index unavailable');
      expect(page.source).toBe('fallback');
      expect(page.items).toEqual([expect.objectContaining({ sessionId, agentId, role: 'user', turn: 4 })]);
      expect(page.fallback).toMatchObject({
        scope: 'requested_session_wire', maxBytes: 2 << 20, maxRecords: 10_000,
        bytesRead: 1234, recordsRead: 17, truncated: false,
      });
      expect(JSON.parse((await archive.readTurn(sessionId, agentId, 4))!).user).toBe('用户压缩前的原话');
      expect(search).toHaveBeenCalledOnce();
    },
  );

  it('keeps bounded history search on conversation text unless tool output is explicit', async () => {
    const { archive, readColdSnapshotBounded } = fixture(false, true);
    const base = { workspaceId: 'ws-a', sessionId: 'current', agentId: 'main', pageSize: 8 };
    expect((await archive.search({ ...base, query: '工具原始结果', mode: 'literal' }) as HistorySearchPage).items).toEqual([]);
    expect((await archive.search({ ...base, query: '工具原始结果', mode: 'literal', includeToolOutput: true }) as HistorySearchPage).items)
      .toEqual([expect.objectContaining({ role: 'tool', stepId: 't4.2' })]);
    expect((await archive.search({ ...base, query: '工具原始结果', mode: 'literal', role: 'tool' }) as HistorySearchPage).items)
      .toEqual([expect.objectContaining({ role: 'tool', stepId: 't4.2' })]);
    expect((await archive.search({ ...base, query: 'old.txt', mode: 'literal', includeToolOutput: true }) as HistorySearchPage).items).toEqual([]);
    expect(readColdSnapshotBounded).toHaveBeenCalledTimes(4);
  });

  it('applies auto/all/any phrase matching to the bounded transcript domain', async () => {
    const { archive, search, readColdSnapshotBounded } = fixture(false, false);
    const base = { query: '用户压缩前的原话 不存在', workspaceId: 'ws-a',
      sessionId: 'current', agentId: 'main', pageSize: 5 };
    const auto = await archive.search({ ...base, mode: 'auto' }) as HistorySearchPage;
    expect(auto.items).toEqual([expect.objectContaining({ role: 'user', turn: 4, matched: ['用户压缩前的原话'] })]);
    expect(auto.coverage).toMatchObject({ complete: true, domain: 'full_text', scanned: { bytes: 1234, records: 17 } });
    expect(((await archive.search({ ...base, mode: 'all' })) as HistorySearchPage).items).toEqual([]);
    expect(((await archive.search({ ...base, mode: 'any' })) as HistorySearchPage).items).toHaveLength(1);
    expect(search).not.toHaveBeenCalled();
    expect(readColdSnapshotBounded).toHaveBeenCalledTimes(3);
  });

  it('turns a rewritten live search continuation into the recoverable restart signal', async () => {
    const { GlobalSearchError } = await import('../src/search/contract');
    const { archive, search } = fixture(true);
    search.mockRejectedValueOnce(new GlobalSearchError('invalid_page_token', 'live transcript was rewritten since this search started; restart the search'));
    await expect(archive.search({ query: 'needle', mode: 'literal', workspaceId: 'ws-a', sessionId: 'current', agentId: 'main', pageSize: 5, pageToken: 'next' }))
      .rejects.toThrow('stale_scan_cursor');
    search.mockRejectedValueOnce(new GlobalSearchError('invalid_page_token', 'pageToken is malformed'));
    await expect(archive.search({ query: 'needle', mode: 'literal', workspaceId: 'ws-a', sessionId: 'current', agentId: 'main', pageSize: 5 }))
      .rejects.toMatchObject({ reason: 'invalid_page_token' });
  });

  it('batches peerSearch listMessages calls and resumes mid-batch without skipping or duplicating messages', async () => {
    const messages = Array.from({ length: 12 }, (_, idx) => ({
      messageId: `msg-${idx}`,
      acceptedAt: 1_700_000_000_000 + (12 - idx) * 1000,
      content: idx % 2 === 0 ? `peer batch needle #${idx}` : `unrelated chatter #${idx}`,
      source: { kind: 'external' as const },
      target: { ref: { hostId: 'host-local', workspaceId: 'ws-a', sessionId: 'current' } },
    }));
    const listMessages = vi.fn(async (req: { cursor?: string; limit?: number }) => {
      const start = req.cursor === undefined ? 0 : Number(req.cursor);
      const limit = req.limit ?? 20;
      const slice = messages.slice(start, start + limit);
      const next = start + slice.length < messages.length ? String(start + slice.length) : undefined;
      return { items: slice, nextCursor: next };
    });
    const core = {
      accessor: {
        get: (id: unknown) => {
          if (id === ISessionIndex) return { get: async () => undefined };
          if (id === IThreadCommunicationService) return { hostId: 'host-local', listMessages };
          throw new Error(`unexpected token ${String(id)}`);
        },
      },
    } as unknown as Scope;
    const { transcript } = fixture(false);
    const archive = historyArchiveSeed(() => core, () => transcript)[0]![1] as {
      search(input: unknown): Promise<HistorySearchPage>;
    };

    const collected: string[] = [];
    let token: string | undefined;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await archive.search({
        query: 'needle',
        mode: 'literal',
        peer: true,
        workspaceId: 'ws-a',
        pageSize: 2,
        pageToken: token,
      });
      expect(page.source).toBe('mailbox');
      for (const hit of page.items) {
        collected.push(hit.communication!.messageId);
      }
      if (!page.hasMore) break;
      token = page.pageToken;
      expect(token).toBeDefined();
    }

    expect(collected).toEqual(['msg-0', 'msg-2', 'msg-4', 'msg-6', 'msg-8', 'msg-10']);
    expect(listMessages.mock.calls.length).toBeLessThanOrEqual(4);
    expect(listMessages.mock.calls.every((call) => (call[0]?.limit ?? 0) > 1)).toBe(true);
  });

  it('F8: preserves real ThreadCommunicationService v2 cursor semantics across mid-pagination visibility changes and rejects generation drift', async () => {
    let generation = 'gen-1';
    const summaries = new Map<string, SessionSummary>([
      ['s3', { id: 's3', workspaceId: 'ws-a', title: 'S3', createdAt: 1_700_000_003_000, updatedAt: 1_700_000_003_000, archived: false, private: false }],
      ['s2', { id: 's2', workspaceId: 'ws-a', title: 'S2', createdAt: 1_700_000_002_000, updatedAt: 1_700_000_002_000, archived: false, private: false }],
      ['s1', { id: 's1', workspaceId: 'ws-a', title: 'S1', createdAt: 1_700_000_001_000, updatedAt: 1_700_000_001_000, archived: false, private: false }],
    ]);
    const orderOf = (acceptedAt: number, messageId: string) =>
      `${acceptedAt.toString().padStart(16, '0')}/${messageId}`;
    const bootstrap = { homeDir: '/tmp/kiki-peer-r2-test', scope: (name: string) => name };
    const sessionIndex = { get: async (id: string) => summaries.get(id) };
    const sessionManager = {
      list: () => [],
      onDidCreateSession: Event.None,
      onDidForkSession: Event.None,
      onDidArchiveSession: Event.None,
      onDidDeleteSession: Event.None,
    };
    const records: Array<{
      order: string;
      message: {
        messageId: string;
        target: { hostId: string; workspaceId: string; sessionId: string };
        producer: { kind: 'room'; roomId: string };
        content: string;
        acceptedAt: number;
        targetSeq: number;
      };
      delivery: 'delivered';
    }> = [];
    const mailbox = {
      readMessages: async (req: { before?: string; generation?: string; limit: number }) => {
        if (req.generation !== undefined && req.generation !== generation) {
          return {
            items: [],
            cursorExpired: true,
            history: { state: 'complete' as const, generation },
          };
        }
        const remaining = records.filter((row) => req.before === undefined || row.order < req.before);
        const slice = remaining.slice(0, req.limit);
        const nextBefore = remaining.length > slice.length ? slice.at(-1)?.order : undefined;
        return {
          items: slice,
          nextBefore,
          cursorExpired: false,
          history: { state: 'complete' as const, generation },
        };
      },
    };
    const comm = new ThreadCommunicationService(
      bootstrap as never,
      {} as never,
      {} as never,
      sessionIndex as never,
      sessionManager as never,
      mailbox as never,
      {} as never,
      { get: async () => undefined } as never,
      { warn() {}, info() {}, error() {}, debug() {}, trace() {} } as never,
      {} as never,
    );
    records.push(
      {
        order: orderOf(1_700_000_003_000, 'm3'),
        message: {
          messageId: 'm3',
          target: { hostId: comm.hostId, workspaceId: 'ws-a', sessionId: 's3' },
          producer: { kind: 'room', roomId: 'room-1' },
          content: 'shared needle m3',
          acceptedAt: 1_700_000_003_000,
          targetSeq: 3,
        },
        delivery: 'delivered',
      },
      {
        order: orderOf(1_700_000_002_000, 'm2'),
        message: {
          messageId: 'm2',
          target: { hostId: comm.hostId, workspaceId: 'ws-a', sessionId: 's2' },
          producer: { kind: 'room', roomId: 'room-1' },
          content: 'shared needle m2',
          acceptedAt: 1_700_000_002_000,
          targetSeq: 2,
        },
        delivery: 'delivered',
      },
      {
        order: orderOf(1_700_000_001_000, 'm1'),
        message: {
          messageId: 'm1',
          target: { hostId: comm.hostId, workspaceId: 'ws-a', sessionId: 's1' },
          producer: { kind: 'room', roomId: 'room-1' },
          content: 'shared needle m1',
          acceptedAt: 1_700_000_001_000,
          targetSeq: 1,
        },
        delivery: 'delivered',
      },
    );
    const listSpy = vi.spyOn(comm, 'listMessages');
    const core = {
      accessor: {
        get: (id: unknown) => {
          if (id === ISessionIndex) return sessionIndex;
          if (id === IThreadCommunicationService) return comm;
          throw new Error(`unexpected token ${String(id)}`);
        },
      },
    } as unknown as Scope;
    const { transcript } = fixture(false);
    const archive = historyArchiveSeed(() => core, () => transcript)[0]![1] as {
      search(input: unknown): Promise<HistorySearchPage>;
    };

    try {
      const page1 = await archive.search({
        query: 'needle',
        mode: 'literal',
        peer: true,
        workspaceId: 'ws-a',
        pageSize: 1,
      });
      expect(page1.items.map((h) => h.communication?.messageId)).toEqual(['m3']);
      expect(page1.hasMore).toBe(true);
      expect(page1.pageToken).toBeDefined();
      const decodedToken = JSON.parse(Buffer.from(page1.pageToken!, 'base64url').toString('utf8')) as {
        v: number;
        kind: string;
        before: string;
        generation: string;
      };
      expect(decodedToken).toMatchObject({
        v: 2,
        kind: 'messages',
        before: orderOf(1_700_000_003_000, 'm3'),
        generation: 'gen-1',
      });

      summaries.set('s3', { ...summaries.get('s3')!, private: true });
      const page2 = await archive.search({
        query: 'needle',
        mode: 'literal',
        peer: true,
        workspaceId: 'ws-a',
        pageSize: 1,
        pageToken: page1.pageToken,
      });
      expect(page2.items.map((h) => h.communication?.messageId)).toEqual(['m2']);
      expect(page2.hasMore).toBe(true);

      const page3 = await archive.search({
        query: 'needle',
        mode: 'literal',
        peer: true,
        workspaceId: 'ws-a',
        pageSize: 1,
        pageToken: page2.pageToken,
      });
      expect(page3.items.map((h) => h.communication?.messageId)).toEqual(['m1']);
      expect(page3.hasMore).toBe(false);
      expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(3);

      generation = 'gen-2';
      await expect(archive.search({
        query: 'needle',
        mode: 'literal',
        peer: true,
        workspaceId: 'ws-a',
        pageSize: 1,
        pageToken: page1.pageToken,
      })).rejects.toMatchObject({ code: 'thread.cursor_invalid' });
    } finally {
      await comm.shutdown();
    }
  });
});
