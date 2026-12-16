import { describe, expect, it, vi } from 'vitest';
import { TRANSCRIPT_COVERAGE_VERSION } from '@kiki/transcript';

import { createKlient } from '../src/transports/http/index.js';
import { HttpSessionViews } from '../src/transports/http/session-view.js';
import { KlientValidationError } from '../src/core/validation.js';

function envelope(data: unknown): Response {
  return new Response(JSON.stringify({ code: 0, msg: 'success', data, request_id: 'r1' }), { headers: { 'content-type': 'application/json' } });
}

const task = {
  taskId: 'task-1', kind: 'shell', state: 'completed', outputTail: 'full output', description: 'build', detached: false,
};

describe('session view transcript detail', () => {
  it('aborts a paged canonical preview request without serializing cancellation metadata', async () => {
    const controller = new AbortController();
    let observed: AbortSignal | null | undefined;
    let requested: URL | undefined;
    const fetchMock: typeof fetch = async (input, init) => {
      requested = new URL(input instanceof Request ? input.url : input);
      observed = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        observed?.addEventListener('abort', () => reject(observed?.reason), { once: true });
      });
    };
    const klient = createKlient({ endpoint: 'http://example.test', fetch: fetchMock });
    try {
      const pending = klient.session('s1').view.transcript.page({ agentId: 'main', beforeItem: 'turn:t10', pageSize: 20 }, { signal: controller.signal });
      const rejected = expect(pending).rejects.toBeDefined();
      await vi.waitFor(() => expect(observed).toBeInstanceOf(AbortSignal));
      expect(requested?.searchParams.get('signal')).toBeNull();
      expect(requested?.searchParams.get('page_size')).toBe('20');
      controller.abort(new Error('preview closed'));
      await rejected;
      expect(observed?.aborted).toBe(true);
    } finally { await klient.close(); }
  });
  it('preserves structured stale page and entity responses through HTTP validation', async () => {
    const read = { source: 'cold', readiness: 'partial', reason: 'source_changed', stale: { reason: 'source_changed', retry: 'authoritative' } };
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = new URL(String(input));
      return envelope(url.pathname.endsWith('/details')
        ? { session_id: 's1', agent_id: 'main', kind: 'task', items: [], has_more: true, read }
        : { session_id: 's1', agent_id: 'main', items: [], tasks: [], meta: {}, agents: [], pending_interactions: [], has_more: true,
          coverage: { kind: 'unknown', hasMoreOlder: true }, transcript_coverage_version: TRANSCRIPT_COVERAGE_VERSION, read });
    });
    const klient = createKlient({ endpoint: 'http://example.test', fetch: fetchMock as typeof fetch });
    try {
      const transcript = klient.session('s1').view.transcript;
      await expect(transcript.page({ agentId: 'main', beforeItem: 'source-bound' })).resolves.toMatchObject({ items: [], has_more: true, read });
      await expect(transcript.entities!({ agentId: 'main', kind: 'task', cursor: 'source-bound' })).resolves.toMatchObject({ items: [], has_more: true, read });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally { await klient.close(); }
  });
  it('reads one entity through the authenticated session detail route', async () => {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe('/api/sessions/s%201/transcript/detail');
      expect(Object.fromEntries(url.searchParams)).toEqual({ agent_id: 'main', kind: 'task', id: 'task-1' });
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer secret');
      return envelope({ session_id: 's 1', agent_id: 'main', kind: 'task', task });
    });
    const klient = createKlient({ endpoint: 'http://example.test', token: 'secret', fetch: fetchMock as typeof fetch });
    try {
      const detail = klient.session('s 1').view.transcript.detail;
      expect(detail).toBeTypeOf('function');
      await expect(detail!({ agentId: 'main', kind: 'task', id: 'task-1' })).resolves.toMatchObject({
        kind: 'task', task: { taskId: 'task-1', outputTail: 'full output' },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      await klient.close();
    }
  });

  it('rejects a path-like agent id before sending and a malformed body after', async () => {
    const fetchMock = vi.fn(async () => envelope({ session_id: 's1', agent_id: 'main', kind: 'task', task: { taskId: 'x' } }));
    const klient = createKlient({ endpoint: 'http://example.test', fetch: fetchMock as typeof fetch });
    try {
      const detail = klient.session('s1').view.transcript.detail!;
      await expect(detail({ agentId: '../main', kind: 'task', id: 'x' })).rejects.toBeInstanceOf(KlientValidationError);
      expect(fetchMock).not.toHaveBeenCalled();
      await expect(detail({ agentId: 'main', kind: 'task', id: 'x' })).rejects.toBeInstanceOf(KlientValidationError);
    } finally {
      await klient.close();
    }
  });
});


describe('session history page lifecycle', () => {
  it('waits beyond the ordinary request deadline by default and samples a new reading deadline on the same client', async () => {
    let readingTimeout = 0;
    const fetchMock = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 45);
        init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Cancelled', 'AbortError')); }, { once: true });
      });
      return envelope({ session_id: 's1', agent_id: 'main', epoch: 'epoch-1', through_seq: 1, complete: true, batches: [] });
    });
    const klient = createKlient({ endpoint: 'http://example.test', timeoutMs: 5,
      readingTimeoutMs: () => readingTimeout, fetch: fetchMock as typeof fetch });
    try {
      await expect(klient.session('s1').view.transcript.catchUp({ agentId: 'main', since: { seq: 0 } })).resolves.toMatchObject({ complete: true });
      readingTimeout = 10;
      await expect(klient.session('s1').view.transcript.catchUp({ agentId: 'main', since: { seq: 0 } })).rejects.toThrow('call timed out after 10ms');
      readingTimeout = 0;
      await expect(klient.session('s1').view.transcript.catchUp({ agentId: 'main', since: { seq: 0 } })).resolves.toMatchObject({ complete: true });
      await expect(klient.session('s1').status()).rejects.toThrow('call timed out after 5ms');
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally { await klient.close(); }
  });
  it.each(['page', 'catchUp'] as const)('forwards %s cancellation through body consumption without putting the signal in wire input', async (kind) => {
    let receivedSignal: AbortSignal | undefined;
    let requestedUrl: URL | undefined;
    let bodyStarted = false;
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      requestedUrl = new URL(String(input));
      receivedSignal = init?.signal ?? undefined;
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"code":0,"msg":"success","data":'));
          bodyStarted = true;
          receivedSignal?.addEventListener('abort', () => controller.error(new DOMException('Cancelled', 'AbortError')), { once: true });
        },
      }));
    });
    const klient = createKlient({ endpoint: 'http://example.test', fetch: fetchMock as typeof fetch });
    const controller = new AbortController();
    try {
      const transcript = klient.session('s1').view.transcript;
      const pending = kind === 'page'
        ? transcript.page({ agentId: 'main', beforeItem: 'cursor-1', pageSize: 100 }, { signal: controller.signal })
        : transcript.catchUp({ agentId: 'main', since: { seq: 4, epoch: 'epoch-1' } }, { signal: controller.signal });
      const failure = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(bodyStarted).toBe(true);
      expect(receivedSignal?.aborted).toBe(false);
      expect(requestedUrl?.searchParams.has('signal')).toBe(false);
      controller.abort();
      await failure;
      expect(receivedSignal?.aborted).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally { await klient.close(); }
  });

  it('classifies /sessions/:id/subagents as a reading operation with readingTimeoutMs and uncapped body size', async () => {
    let readingTimeout = 0;
    const fetchMock = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 45);
        init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Cancelled', 'AbortError')); }, { once: true });
      });
      return envelope({
        items: [{
          id: 'task_sub_1',
          session_id: 's1',
          kind: 'subagent',
          agent_id: 'sub_1',
          status: 'completed',
          description: 'needle',
        }],
        total: 1,
        matched: 1,
        has_more: false,
      });
    });
    const klient = createKlient({ endpoint: 'http://example.test', timeoutMs: 5,
      readingTimeoutMs: () => readingTimeout, fetch: fetchMock as typeof fetch });
    try {
      await expect(klient.session('s1').view.subagents!({ q: 'needle' })).resolves.toMatchObject({ matched: 1 });
      readingTimeout = 10;
      await expect(klient.session('s1').view.subagents!({ q: 'needle' })).rejects.toThrow('call timed out after 10ms');
      readingTimeout = 0;
      await expect(klient.session('s1').view.subagents!({ q: 'needle' })).resolves.toMatchObject({ matched: 1 });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally { await klient.close(); }
  });

  it('still rejects malformed JSON and invalid UTF-8 on uncapped history pages', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{invalid json'))
      .mockResolvedValueOnce(new Response(new Uint8Array([0xff, 0xfe])));
    const klient = createKlient({ endpoint: 'http://example.test', fetch: fetchMock as typeof fetch });
    try {
      await expect(klient.session('s1').view.transcript.page({ agentId: 'main' })).rejects.toThrow('non-JSON response');
      await expect(klient.session('s1').view.transcript.page({ agentId: 'main' })).rejects.toThrow();
    } finally { await klient.close(); }
  });

  it('keeps view attached and emits recoverable protocolError when SESSION_BUSY attach retries are exhausted', () => {
    vi.useFakeTimers();
    try {
      const sent: unknown[] = [];
      let nextSeq = 1;
      const views = new HttpSessionViews({
        nextId: () => `v${nextSeq++}`,
        connect: () => {},
        isOpen: () => true,
        send: (frame) => { sent.push(frame); },
        restart: () => {},
        nudge: () => {},
      });
      const signals: Array<{ type: string; recoverable?: boolean }> = [];
      const handle = views.subscribe(
        's1',
        { sessionCursor: { seq: 0 }, transcriptGrades: { main: 'block' } },
        (signal) => { signals.push(signal as { type: string; recoverable?: boolean }); },
      );
      const attachFrame = sent[0] as { id: string };
      for (let i = 0; i < 4; i += 1) {
        views.receive({ type: 'view_error', id: attachFrame.id, code: 40901, msg: 'History readers are busy' });
        vi.advanceTimersByTime(3_000);
      }
      views.receive({ type: 'view_error', id: attachFrame.id, code: 40901, msg: 'History readers are busy' });
      expect(signals).toContainEqual(
        expect.objectContaining({ type: 'protocolError', recoverable: true }),
      );
      const beforeReconnect = sent.length;
      views.opened();
      expect(sent.length).toBeGreaterThan(beforeReconnect);
      handle.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends monotonic attach_seq on grade updates, drops stale view_signal/view_error, and clears per-agent transcriptSince', () => {
    const sent: Array<{ type: string; id?: string; data?: { attach_seq?: number; input?: { transcriptSince?: Record<string, unknown> } } }> = [];
    let nextSeq = 1;
    const views = new HttpSessionViews({
      nextId: () => `v${nextSeq++}`,
      connect: () => {},
      isOpen: () => true,
      send: (frame) => { sent.push(frame as { type: string; id?: string; data?: { attach_seq?: number; input?: { transcriptSince?: Record<string, unknown> } } }); },
      restart: () => {},
      nudge: () => {},
    });
    const signals: Array<{ type: string }> = [];
    const handle = views.subscribe(
      's1',
      { sessionCursor: { seq: 0 }, transcriptGrades: { main: 'block' } },
      (signal) => { signals.push(signal as { type: string }); },
    );
    const firstAttach = sent[0]!;
    expect(firstAttach.type).toBe('view_attach');
    expect(firstAttach.data?.attach_seq).toBe(1);

    handle.updateTranscriptCursor('main', { seq: 5, epoch: 'ep-1' });
    handle.updateTranscriptCursor('agent-352', { seq: 9, epoch: 'ep-1' });
    handle.updateTranscriptCursor('agent-352', undefined);
    handle.setTranscriptGrades({ main: 'block', 'agent-352': 'delta' });
    const secondAttach = sent[1]!;
    expect(secondAttach.type).toBe('view_attach');
    expect(secondAttach.data?.attach_seq).toBe(2);
    expect(secondAttach.data?.input?.transcriptSince).toEqual({ main: { seq: 5, epoch: 'ep-1' } });

    views.receive({ type: 'view_signal', id: firstAttach.id!, data: { type: 'ready', attach_seq: 1 } });
    views.receive({ type: 'view_error', id: firstAttach.id!, code: 50001, msg: 'stale attach error', data: { attach_seq: 1 } });
    expect(signals.filter((s) => s.type === 'ready' || s.type === 'protocolError')).toHaveLength(0);

    views.receive({ type: 'view_signal', id: secondAttach.id!, data: { type: 'ready', attach_seq: 2 } });
    expect(signals.filter((s) => s.type === 'ready')).toHaveLength(1);
    handle.close();
  });
});
