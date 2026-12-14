import { WebSocket, WebSocketServer } from 'ws';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IAgentLifecycleService,
  IEventBus,
  IEventService,
  ISessionActivityView,
  ISessionInteractionService,
  ISessionManager,
} from '@kiki/agent-core-v2';
import { AgentTranscript, type TranscriptOperation } from '@kiki/transcript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { IConnectionRegistry } from '../src/transport/ws/connectionRegistry';
import { SessionEventBroadcaster } from '../src/transport/ws/v1/sessionEventBroadcaster';
import {
  type WsConnectionV1Options,
  WsConnectionV1,
  coalesceFrames,
} from '../src/transport/ws/v1/wsConnectionV1';

class FakeSocket {
  readonly OPEN = 1;
  readonly CLOSED = 3;
  readyState = 1;
  bufferedAmount = 0;
  sent: string[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  terminateCalls = 0;
  private readonly handlers = new Map<string, Array<(...a: unknown[]) => void>>();

  on(event: string, cb: (...a: unknown[]) => void): this {
    const list = this.handlers.get(event) ?? [];
    list.push(cb);
    this.handlers.set(event, list);
    return this;
  }

  readonly fragmentBytes: number[] = [];
  private fragments: Buffer[] = [];

  send(data: string | Buffer, options?: { fin: boolean }, callback?: (error?: Error) => void): void {
    if (options === undefined) this.sent.push(data.toString());
    else {
      this.fragmentBytes.push(Buffer.byteLength(data));
      this.fragments.push(Buffer.from(data));
      if (options.fin) {
        this.sent.push(Buffer.concat(this.fragments).toString());
        this.fragments = [];
      }
    }
    callback?.();
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = this.CLOSED;
    this.emit('close');
  }

  terminate(): void {
    this.terminateCalls += 1;
    this.readyState = this.CLOSED;
    this.emit('close');
  }

  emit(event: string, ...a: unknown[]): void {
    for (const cb of this.handlers.get(event) ?? []) cb(...a);
  }

  frames(): unknown[] {
    return this.sent.map((s) => JSON.parse(s));
  }
}

function makeBroadcaster(): SessionEventBroadcaster {
  return {
    subscribe: async () => true,
    unsubscribe: () => {},
    addGlobalTarget: () => {},
    removeGlobalTarget: () => {},
    getCursor: async () => ({ seq: 0, epoch: '' }),
    getBufferedSince: async () => ({
      events: [],
      resyncRequired: false,
      currentSeq: 0,
      epoch: '',
    }),
  } as unknown as SessionEventBroadcaster;
}

function makeRegistry(): IConnectionRegistry {
  return {
    add: () => {},
    remove: () => {},
    get: () => undefined,
    values: () => [],
    closeAll: () => {},
    size: () => 0,
  };
}

function makeConn(socket: FakeSocket, opts: Partial<WsConnectionV1Options> = {}): WsConnectionV1 {
  return new WsConnectionV1({
    socket: socket as unknown as WebSocket,
    broadcaster: makeBroadcaster(),
    connectionRegistry: makeRegistry(),
    remoteAddress: null,
    userAgent: null,
    ...opts,
  });
}

function delta(
  sessionId: string,
  agentId: string,
  turnId: number,
  text: string,
  offset: number,
  type: 'assistant.delta' | 'thinking.delta' = 'assistant.delta',
) {
  return {
    type,
    seq: 1,
    volatile: true as const,
    offset,
    session_id: sessionId,
    timestamp: '2026-01-01T00:00:00.000Z',
    payload: { type, agentId, sessionId, turnId, delta: text },
  };
}

function durable(type: string, sessionId: string, seq: number) {
  return {
    type,
    seq,
    session_id: sessionId,
    timestamp: '2026-01-01T00:00:00.000Z',
    payload: { type, agentId: 'main', sessionId },
  };
}

describe('large transcript transfers', () => {
  it('keeps a progressing real socket alive across heartbeat cycles', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const address = server.address();
    if (typeof address === 'string' || address === null) throw new Error('Expected TCP listener');
    const accepted = once(server, 'connection');
    const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
    const messages: Array<{ type: string; payload?: unknown }> = [];
    client.on('message', (data) => {
      const text = Buffer.isBuffer(data)
        ? data.toString()
        : Array.isArray(data)
          ? Buffer.concat(data).toString()
          : Buffer.from(data).toString();
      const message = JSON.parse(text);
      messages.push(message);
      if (message.type === 'ping') client.send(JSON.stringify({ type: 'pong' }));
    });
    const [socket] = await accepted as [WebSocket];
    const original = socket.send.bind(socket);
    const fragmentSend = vi.spyOn(socket, 'send').mockImplementation(((data: Buffer, options: { fin?: boolean }, callback?: (error?: Error) => void) => {
      if (typeof options?.fin === 'boolean') original(data, options, (error) => setTimeout(() => callback?.(error), 25));
      else original(data);
    }) as typeof socket.send);
    const conn = new WsConnectionV1({ socket, broadcaster: makeBroadcaster(), connectionRegistry: makeRegistry(), remoteAddress: null, userAgent: null, heartbeatIntervalMs: 10 });
    try {
      const frame = { ...durable('transcript.reset', 's1', 1), payload: { text: 'x'.repeat(256 * 1024) } };
      conn.send(frame);
      await conn.drain();
      await vi.waitFor(() => expect(messages).toContainEqual(frame));
      expect(socket.readyState).toBe(WebSocket.OPEN);
      expect(fragmentSend.mock.calls.filter((call) => typeof call[1] === 'object' && call[1]?.fin !== undefined).length).toBeGreaterThan(2);
    } finally {
      client.close();
      conn.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('fragments queued transcripts after another fragmented message and after backpressure', async () => {
    const socket = new FakeSocket();
    const conn = makeConn(socket, { heartbeatIntervalMs: 0 });
    const a = { ...durable('transcript.reset', 's1', 1), payload: { text: 'a'.repeat(128 * 1024) } };
    const b = { ...durable('transcript.ops', 's2', 2), payload: { text: 'b'.repeat(128 * 1024) } };
    conn.send(a);
    conn.send(b);
    await conn.drain();
    expect(socket.frames().slice(1)).toEqual([a, b]);
    expect(socket.fragmentBytes.length).toBe(6);
    expect(Math.max(...socket.fragmentBytes)).toBeLessThanOrEqual(65536);
    socket.bufferedAmount = 2 << 20;
    conn.send(durable('before-transcript', 's1', 3));
    conn.send(b);
    socket.bufferedAmount = 0;
    conn.send(a);
    await conn.drain();
    expect(socket.fragmentBytes.length).toBe(12);
    expect(socket.frames().slice(-3)).toEqual([durable('before-transcript', 's1', 3), b, a]);
    expect(socket.terminateCalls).toBe(0);
    conn.close();
  });

  it('terminates a truly stalled fragment without injecting a JSON heartbeat', async () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    const conn = makeConn(socket, { heartbeatIntervalMs: 10_000 });
    const original = socket.send.bind(socket);
    socket.send = (data, options) => original(data, options);
    try {
      conn.send({ ...durable('transcript.reset', 's1', 1), payload: { text: 'x'.repeat(128 * 1024) } });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(socket.closeCalls).toHaveLength(0);
      expect(socket.terminateCalls).toBe(0);
      expect(socket.frames().some((frame) => (frame as { type: string }).type === 'ping')).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(socket.terminateCalls).toBeGreaterThan(0);
    } finally {
      conn.close();
      vi.useRealTimers();
    }
  });
  it('drains a single oversized item atomically with bounded fragments and ordered following traffic', async () => {
    const socket = new FakeSocket();
    const conn = makeConn(socket, { heartbeatIntervalMs: 0 });
    const envelope = { ...durable('transcript.reset', 'example-session', 1), payload: { text: '恢复😀'.repeat(600_000) } };
    expect(Buffer.byteLength(JSON.stringify(envelope))).toBeGreaterThan(4 << 20);
    conn.send(envelope);
    conn.send(durable('after-reset', 'example-session', 2));
    expect(socket.frames().some((frame) => (frame as { type: string }).type === 'transcript.reset')).toBe(false);
    await conn.drain();
    expect(socket.terminateCalls).toBe(0);
    expect(Math.max(...socket.fragmentBytes)).toBeLessThanOrEqual(64 * 1024);
    expect(socket.frames().slice(1)).toEqual([envelope, durable('after-reset', 'example-session', 2)]);
    conn.close();
  });

  it('does not enqueue the next fragment until the socket write completes', async () => {
    const socket = new FakeSocket();
    const conn = makeConn(socket, { heartbeatIntervalMs: 0 });
    const original = socket.send.bind(socket);
    let complete: (() => void) | undefined;
    socket.send = (data, options, callback) => {
      original(data, options);
      complete = () => callback?.();
    };
    conn.send({ ...durable('transcript.reset', 'example-session', 1), payload: { text: 'x'.repeat(5 << 20) } });
    expect(socket.fragmentBytes).toHaveLength(1);
    await Promise.resolve();
    expect(socket.fragmentBytes).toHaveLength(1);
    complete?.();
    await Promise.resolve();
    expect(socket.fragmentBytes).toHaveLength(2);
    expect(socket.terminateCalls).toBe(0);
    conn.close();
    complete?.();
  });
});

describe('coalesceFrames', () => {
  it('merges adjacent compatible assistant deltas', () => {
    const out = coalesceFrames([
      delta('s1', 'main', 1, 'Hello', 0),
      delta('s1', 'main', 1, ' ', 5),
      delta('s1', 'main', 1, 'world', 6),
    ]);
    expect(out).toHaveLength(1);
    const f = out[0] as { offset: number; volatile: boolean; seq: number; payload: { delta: string } };
    expect(f.payload.delta).toBe('Hello world');
    expect(f.offset).toBe(0);
    expect(f.volatile).toBe(true);
    expect(f.seq).toBe(1);
  });

  it('does not merge across a durable frame', () => {
    const out = coalesceFrames([
      delta('s1', 'main', 1, 'a', 0),
      durable('turn.ended', 's1', 2),
      delta('s1', 'main', 1, 'b', 1),
    ]);
    expect(out).toHaveLength(3);
    expect((out[0] as { payload: { delta: string } }).payload.delta).toBe('a');
    expect((out[1] as { type: string }).type).toBe('turn.ended');
    expect((out[2] as { payload: { delta: string } }).payload.delta).toBe('b');
  });

  it('does not merge different delta types', () => {
    const out = coalesceFrames([
      delta('s1', 'main', 1, 'hi', 0, 'assistant.delta'),
      delta('s1', 'main', 1, 'think', 0, 'thinking.delta'),
    ]);
    expect(out).toHaveLength(2);
  });

  it('does not merge deltas from different sessions / agents / turns', () => {
    expect(
      coalesceFrames([delta('s1', 'main', 1, 'a', 0), delta('s2', 'main', 1, 'b', 0)]),
    ).toHaveLength(2);
    expect(
      coalesceFrames([delta('s1', 'main', 1, 'a', 0), delta('s1', 'sub', 1, 'b', 0)]),
    ).toHaveLength(2);
    expect(
      coalesceFrames([delta('s1', 'main', 1, 'a', 0), delta('s1', 'main', 2, 'b', 0)]),
    ).toHaveLength(2);
  });

  it('leaves non-volatile and non-text frames untouched', () => {
    const toolCallDelta = {
      type: 'tool.call.delta',
      seq: 1,
      volatile: true as const,
      session_id: 's1',
      timestamp: '2026-01-01T00:00:00.000Z',
      payload: { type: 'tool.call.delta', agentId: 'main', turnId: 1, args: { x: 1 } },
    };
    expect(coalesceFrames([toolCallDelta, toolCallDelta])).toHaveLength(2);
  });

  it('does not mutate the input frames', () => {
    const a = delta('s1', 'main', 1, 'a', 0);
    const b = delta('s1', 'main', 1, 'b', 1);
    const out = coalesceFrames([a, b]);
    expect(out).toHaveLength(1);
    expect(a.payload.delta).toBe('a');
    expect(b.payload.delta).toBe('b');
  });

  it('handles empty and single-element input', () => {
    expect(coalesceFrames([])).toEqual([]);
    const only = delta('s1', 'main', 1, 'x', 0);
    const out = coalesceFrames([only]);
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(only);
  });
});

describe('WsConnectionV1 transcript subscriptions (subscribe_v2)', () => {
  interface SubscribeCall {
    sessionId: string;
    filter: unknown;
    grades: unknown;
    opts?: {
      deferTranscriptReset?: boolean;
      transcriptSince?: Record<string, number>;
    };
  }

  function makeCapturingBroadcaster(): {
    broadcaster: SessionEventBroadcaster;
    calls: SubscribeCall[];
    detaches: { sessionId: string; agentIds?: readonly string[] }[];
  } {
    const calls: SubscribeCall[] = [];
    const detaches: { sessionId: string; agentIds?: readonly string[] }[] = [];
    const broadcaster = {
      subscribe: async (
        sessionId: string,
        _target: unknown,
        filter: unknown,
        grades: unknown,
        opts?: {
          deferTranscriptReset?: boolean;
          transcriptSince?: Record<string, number>;
        },
      ) => {
        calls.push({ sessionId, filter, grades, opts });
        return true;
      },
      unsubscribe: () => {},
      unsubscribeTranscript: (sessionId: string, _target: unknown, agentIds?: readonly string[]) => {
        detaches.push({ sessionId, agentIds });
      },
      addGlobalTarget: () => {},
      removeGlobalTarget: () => {},
      getCursor: async () => ({ seq: 0, epoch: '' }),
      getBufferedSince: async () => ({
        events: [],
        resyncRequired: false,
        currentSeq: 0,
        epoch: '',
      }),
    } as unknown as SessionEventBroadcaster;
    return { broadcaster, calls, detaches };
  }

  function controlFrame(type: string, payload: Record<string, unknown>): string {
    return JSON.stringify({ type, id: 'req-1', payload: type === 'subscribe_v2'
      ? { ...payload, transcript_coverage_version: 2 }
      : payload });
  }

  it('rejects a frozen old subscribe_v2 fixture before seeding, including a downgrade after a negotiated attach', async () => {
    const socket = new FakeSocket();
    const { broadcaster, calls, detaches } = makeCapturingBroadcaster();
    const conn = makeConn(socket, { broadcaster });
    const frozenOldRequest = JSON.stringify({ type: 'subscribe_v2', id: 'old-req', payload: {
      session_id: 's1', transcript: { main: 'delta' },
    } });
    socket.emit('message', frozenOldRequest);
    await vi.waitFor(() => expect(socket.sent.map((frame) => JSON.parse(frame)).some((frame) => frame.id === 'old-req')).toBe(true));
    expect(socket.sent.map((frame) => JSON.parse(frame)).find((frame) => frame.id === 'old-req')).toMatchObject({
      type: 'ack', code: 1, msg: expect.stringContaining('upgrade Kiki'),
    });
    expect(calls).toHaveLength(0);
    expect(conn.subscriptions.has('s1')).toBe(false);
    socket.emit('message', JSON.stringify({ type: 'subscribe_v2', id: 'unsupported', payload: {
      session_id: 's1', transcript: { main: 'delta' }, transcript_coverage_version: 3,
    } }));
    await vi.waitFor(() => expect(socket.sent.map((frame) => JSON.parse(frame)).some((frame) => frame.id === 'unsupported')).toBe(true));
    expect(socket.sent.map((frame) => JSON.parse(frame)).find((frame) => frame.id === 'unsupported')).toMatchObject({
      type: 'ack', code: 1, msg: expect.stringContaining('upgrade Kiki'),
    });
    expect(calls).toHaveLength(0);

    socket.emit('message', controlFrame('subscribe_v2', { session_id: 's1', transcript: { main: 'delta' } }));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    socket.emit('message', frozenOldRequest);
    await vi.waitFor(() => expect(detaches).toHaveLength(1));
    expect(conn.subscriptions.get('s1')?.transcriptGrades).toBeUndefined();
    conn.close();
  });

  it('preserves a non-transcript legacy subscription without coverage opt-in', async () => {
    const socket = new FakeSocket();
    const { broadcaster, calls } = makeCapturingBroadcaster();
    const conn = makeConn(socket, { broadcaster });
    socket.emit('message', JSON.stringify({ type: 'subscribe_v2', id: 'off', payload: {
      session_id: 's1', transcript: { '*': 'off' },
    } }));
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(socket.sent.map((frame) => JSON.parse(frame)).find((frame) => frame.id === 'off')).toMatchObject({
      code: 0, payload: { accepted: ['s1'] },
    });
    conn.close();
  });

  it('forwards subscribe_v2 grades and transcript_since to the broadcaster and stores them per session', async () => {
    const socket = new FakeSocket();
    const { broadcaster, calls } = makeCapturingBroadcaster();
    const conn = makeConn(socket, { broadcaster });

    socket.emit(
      'message',
      controlFrame('subscribe_v2', {
        session_id: 's1',
        transcript: { '*': 'delta' },
        transcript_since: { main: 7, '*': 3 },
      }),
    );
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    expect(calls[0]).toMatchObject({
      sessionId: 's1',
      grades: { '*': 'delta' },
      opts: {
        transcriptSince: {
          main: { epoch: undefined, seq: 7 },
          '*': { epoch: undefined, seq: 3 },
        },
      },
    });
    expect(conn.subscriptions.get('s1')).toEqual({
      agentFilter: undefined,
      transcriptGrades: { '*': 'delta' },
    });
    await vi.waitFor(() =>
      expect(socket.sent.some((f) => JSON.parse(f).type === 'ack')).toBe(true),
    );
    const ack = socket.sent.map((f) => JSON.parse(f)).find((f) => f.type === 'ack');
    expect(ack).toMatchObject({ code: 0, payload: { accepted: ['s1'], not_found: [], transcript_coverage_version: 2 } });
    conn.close();
  });

  it('ignores legacy transcript fields on client_hello and subscribe', async () => {
    const socket = new FakeSocket();
    const { broadcaster, calls } = makeCapturingBroadcaster();
    const conn = makeConn(socket, { broadcaster });

    socket.emit(
      'message',
      controlFrame('client_hello', {
        client_id: 'c1',
        subscriptions: ['s1'],
        transcript: { s1: { '*': 'delta' } },
        transcript_since: { s1: { main: 7 } },
      }),
    );
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ sessionId: 's1', grades: undefined });
    expect(calls[0]!.opts?.transcriptSince).toBeUndefined();
    expect(conn.subscriptions.get('s1')).toEqual({
      agentFilter: undefined,
      transcriptGrades: undefined,
    });

    socket.emit(
      'message',
      controlFrame('subscribe', {
        session_ids: ['s2'],
        transcript: { s2: { '*': 'delta' } },
      }),
    );
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toMatchObject({ sessionId: 's2', grades: undefined });
    expect(conn.subscriptions.get('s2')).toEqual({
      agentFilter: undefined,
      transcriptGrades: undefined,
    });
    conn.close();
  });

  it('acks an invalid subscribe_v2 payload with an error and does not attach', async () => {
    const socket = new FakeSocket();
    const { broadcaster, calls } = makeCapturingBroadcaster();
    const conn = makeConn(socket, { broadcaster });

    socket.emit(
      'message',
      controlFrame('subscribe_v2', {
        session_id: 's1',
        transcript: { main: 'everything' },
      }),
    );
    await vi.waitFor(() =>
      expect(socket.sent.some((f) => JSON.parse(f).type === 'ack')).toBe(true),
    );

    expect(calls).toHaveLength(0);
    expect(conn.subscriptions.size).toBe(0);
    const ack = socket.sent.map((f) => JSON.parse(f)).find((f) => f.type === 'ack');
    expect(ack.code).toBe(1);
    conn.close();
  });

  it('preserves the existing agent filter when subscribe_v2 updates the grades', async () => {
    const socket = new FakeSocket();
    const { broadcaster, calls } = makeCapturingBroadcaster();
    const conn = makeConn(socket, { broadcaster });

    socket.emit(
      'message',
      controlFrame('subscribe', { session_ids: ['s1'], agent_filter: { s1: ['main'] } }),
    );
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    socket.emit(
      'message',
      controlFrame('subscribe_v2', { session_id: 's1', transcript: { main: 'block' } }),
    );
    await vi.waitFor(() => expect(calls).toHaveLength(2));

    expect(calls[1]).toMatchObject({ sessionId: 's1', grades: { main: 'block' } });
    expect(calls[1]!.filter).toEqual(new Set(['main']));
    expect(conn.subscriptions.get('s1')).toEqual({
      agentFilter: new Set(['main']),
      transcriptGrades: { main: 'block' },
    });
    conn.close();
  });

  it('keeps subscribe_v2 grades across a plain re-subscribe and filters the cursor replay through them', async () => {
    const socket = new FakeSocket();
    const backlog = [
      durable('turn.started', 's1', 3),
      durable('assistant.delta', 's1', 4),
      durable('event.session.work_changed', 's1', 5),
    ];
    const PROJECTED = new Set(['turn.started', 'assistant.delta']);
    let seenGrades: unknown;
    const broadcaster = {
      subscribe: async (
        _sid: string,
        target: { send: (e: unknown) => void },
        _filter: unknown,
        _grades: unknown,
        opts?: { deferTranscriptReset?: boolean },
      ) => {
        if (opts?.deferTranscriptReset !== true) {
          target.send({ type: 'transcript.reset', seq: 10, session_id: 's1', payload: {} });
        }
        return true;
      },
      flushTranscriptSeed: async (_sid: string, target: { send: (e: unknown) => void }) => {
        target.send({ type: 'transcript.reset', seq: 10, session_id: 's1', payload: {} });
      },
      unsubscribe: () => {},
      addGlobalTarget: () => {},
      removeGlobalTarget: () => {},
      getCursor: async () => ({ seq: 10, epoch: 'e1' }),
      getBufferedSince: async (_sid: string, _cursor: unknown, _filter: unknown, grades: unknown) => {
        seenGrades = grades;
        return {
          events: backlog
            .filter((envelope) => grades === undefined || !PROJECTED.has(envelope.type))
            .map((envelope) => ({ seq: envelope.seq, envelope })),
          resyncRequired: false,
          currentSeq: 10,
          epoch: 'e1',
        };
      },
    } as unknown as SessionEventBroadcaster;
    const conn = makeConn(socket, { broadcaster, flushIntervalMs: 1 });

    socket.emit(
      'message',
      controlFrame('subscribe_v2', { session_id: 's1', transcript: { '*': 'delta' } }),
    );
    await vi.waitFor(() => {
      const types = socket.frames().map((f) => (f as { type: string }).type);
      expect(types).toContain('transcript.reset');
    });
    expect(conn.subscriptions.get('s1')?.transcriptGrades).toEqual({ '*': 'delta' });

    socket.emit(
      'message',
      controlFrame('subscribe', {
        session_ids: ['s1'],
        cursors: { s1: { seq: 2, epoch: 'e1' } },
      }),
    );
    await vi.waitFor(() => expect(seenGrades).toEqual({ '*': 'delta' }));
    expect(conn.subscriptions.get('s1')?.transcriptGrades).toEqual({ '*': 'delta' });

    const types = socket.frames().map((f) => (f as { type: string }).type);
    expect(types).not.toContain('turn.started');
    expect(types).not.toContain('assistant.delta');
    expect(
      types.slice(types.indexOf('event.session.work_changed'), types.lastIndexOf('transcript.reset') + 1),
    ).toEqual(['event.session.work_changed', 'transcript.reset']);
    conn.close();
  });

  it('reports an unknown session in the subscribe_v2 ack not_found list', async () => {
    const socket = new FakeSocket();
    const { broadcaster } = makeCapturingBroadcaster();
    broadcaster.subscribe = async () => false;
    const conn = makeConn(socket, { broadcaster });

    socket.emit(
      'message',
      controlFrame('subscribe_v2', { session_id: 'gone', transcript: { '*': 'delta' } }),
    );
    await vi.waitFor(() =>
      expect(socket.sent.some((f) => JSON.parse(f).type === 'ack')).toBe(true),
    );

    const ack = socket.sent.map((f) => JSON.parse(f)).find((f) => f.type === 'ack');
    expect(ack).toMatchObject({ code: 0, payload: { accepted: [], not_found: ['gone'] } });
    expect(conn.subscriptions.size).toBe(0);
    conn.close();
  });

  it('unsubscribe_v2 detaches listed agents with an explicit off, keeping the filter and other grades', async () => {
    const socket = new FakeSocket();
    const { broadcaster, calls, detaches } = makeCapturingBroadcaster();
    const conn = makeConn(socket, { broadcaster });

    socket.emit(
      'message',
      controlFrame('subscribe', { session_ids: ['s1'], agent_filter: { s1: ['main'] } }),
    );
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    socket.emit(
      'message',
      controlFrame('subscribe_v2', { session_id: 's1', transcript: { '*': 'delta' } }),
    );
    await vi.waitFor(() =>
      expect(conn.subscriptions.get('s1')?.transcriptGrades).toEqual({ '*': 'delta' }),
    );

    socket.emit(
      'message',
      controlFrame('unsubscribe_v2', { session_id: 's1', agent_ids: ['main'] }),
    );
    await vi.waitFor(() => expect(detaches).toHaveLength(1));

    expect(detaches[0]).toEqual({ sessionId: 's1', agentIds: ['main'] });
    expect(conn.subscriptions.get('s1')).toEqual({
      agentFilter: new Set(['main']),
      transcriptGrades: { '*': 'delta', main: 'off' },
    });
    const ack = socket.sent.map((f) => JSON.parse(f)).findLast((f) => f.type === 'ack');
    expect(ack).toMatchObject({ code: 0, payload: { accepted: ['s1'], not_found: [] } });
    conn.close();
  });

  it('unsubscribe_v2 without agent_ids detaches the whole transcript stream', async () => {
    const socket = new FakeSocket();
    const { broadcaster, detaches } = makeCapturingBroadcaster();
    const conn = makeConn(socket, { broadcaster });

    socket.emit(
      'message',
      controlFrame('subscribe_v2', { session_id: 's1', transcript: { '*': 'delta' } }),
    );
    await vi.waitFor(() =>
      expect(conn.subscriptions.get('s1')?.transcriptGrades).toEqual({ '*': 'delta' }),
    );

    socket.emit('message', controlFrame('unsubscribe_v2', { session_id: 's1' }));
    await vi.waitFor(() => expect(detaches).toHaveLength(1));

    expect(detaches[0]).toEqual({ sessionId: 's1', agentIds: undefined });
    expect(conn.subscriptions.get('s1')).toEqual({
      agentFilter: undefined,
      transcriptGrades: undefined,
    });
    conn.close();
  });

  it('unsubscribe_v2 is idempotent for an unsubscribed session and never touches the broadcaster', async () => {
    const socket = new FakeSocket();
    const { broadcaster, calls, detaches } = makeCapturingBroadcaster();
    const conn = makeConn(socket, { broadcaster });

    socket.emit('message', controlFrame('unsubscribe_v2', { session_id: 's1' }));
    await vi.waitFor(() =>
      expect(socket.sent.some((f) => JSON.parse(f).type === 'ack')).toBe(true),
    );

    expect(calls).toHaveLength(0);
    expect(detaches).toHaveLength(0);
    const ack = socket.sent.map((f) => JSON.parse(f)).find((f) => f.type === 'ack');
    expect(ack).toMatchObject({ code: 0, payload: { accepted: ['s1'] } });
    conn.close();
  });

  it('acks an invalid unsubscribe_v2 payload with an error', async () => {
    const socket = new FakeSocket();
    const { broadcaster, detaches } = makeCapturingBroadcaster();
    const conn = makeConn(socket, { broadcaster });

    socket.emit('message', controlFrame('unsubscribe_v2', { agent_ids: ['main'] }));
    socket.emit(
      'message',
      controlFrame('unsubscribe_v2', { session_id: 's1', agent_ids: [] }),
    );
    await vi.waitFor(() =>
      expect(socket.sent.filter((f) => JSON.parse(f).type === 'ack')).toHaveLength(2),
    );

    expect(detaches).toHaveLength(0);
    const acks = socket.sent.map((f) => JSON.parse(f)).filter((f) => f.type === 'ack');
    expect(acks.every((a) => a.code === 1)).toBe(true);
    conn.close();
  });

  it('serializes back-to-back control frames: subscribe then subscribe_v2 lands filter and grades', async () => {
    const socket = new FakeSocket();
    const { broadcaster, calls } = makeCapturingBroadcaster();
    const conn = makeConn(socket, { broadcaster });

    socket.emit(
      'message',
      controlFrame('subscribe', { session_ids: ['s1'], agent_filter: { s1: ['main'] } }),
    );
    socket.emit(
      'message',
      controlFrame('subscribe_v2', { session_id: 's1', transcript: { '*': 'delta' } }),
    );
    await vi.waitFor(() => expect(calls).toHaveLength(2));

    expect(conn.subscriptions.get('s1')).toEqual({
      agentFilter: new Set(['main']),
      transcriptGrades: { '*': 'delta' },
    });
    conn.close();
  });

  it('re-subscribes an agent at full grade after it was detached', async () => {
    const socket = new FakeSocket();
    const { broadcaster, calls } = makeCapturingBroadcaster();
    const conn = makeConn(socket, { broadcaster });

    socket.emit(
      'message',
      controlFrame('subscribe_v2', { session_id: 's1', transcript: { '*': 'delta' } }),
    );
    socket.emit('message', controlFrame('unsubscribe_v2', { session_id: 's1' }));
    await vi.waitFor(() =>
      expect(conn.subscriptions.get('s1')?.transcriptGrades).toBeUndefined(),
    );

    socket.emit(
      'message',
      controlFrame('subscribe_v2', { session_id: 's1', transcript: { main: 'turn' } }),
    );
    await vi.waitFor(() => expect(calls).toHaveLength(2));

    expect(calls[1]).toMatchObject({ sessionId: 's1', grades: { main: 'turn' } });
    expect(conn.subscriptions.get('s1')?.transcriptGrades).toEqual({ main: 'turn' });
    conn.close();
  });
});

describe('WsConnectionV1 outbound buffer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends server_hello immediately', () => {
    const socket = new FakeSocket();
    const conn = makeConn(socket, { flushIntervalMs: 16 });
    expect(socket.frames().map((f) => (f as { type: string }).type)).toEqual(['server_hello']);
    conn.close();
  });

  it('buffers subscribe_v2 transcript frames without merging them', async () => {
    const socket = new FakeSocket();
    const conn = makeConn(socket, { flushIntervalMs: 16 });
    socket.sent = [];

    conn.send(durable('transcript.reset', 's1', 7));
    conn.send(durable('transcript.ops', 's1', 8));
    expect(socket.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(15);
    expect(socket.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);

    const frames = socket.frames() as Array<{ type: string; seq: number }>;
    expect(frames.map((frame) => frame.type)).toEqual(['transcript.reset', 'transcript.ops']);
    expect(frames.map((frame) => frame.seq)).toEqual([7, 8]);
    conn.close();
  });

  it('coalesces adjacent subscribed deltas into one socket.send', async () => {
    const socket = new FakeSocket();
    const conn = makeConn(socket, { flushIntervalMs: 16 });
    socket.sent = [];

    conn.send(delta('s1', 'main', 1, 'Hello', 0));
    conn.send(delta('s1', 'main', 1, ' ', 5));
    conn.send(delta('s1', 'main', 1, 'world', 6));
    expect(socket.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(16);

    const frames = socket.frames();
    expect(frames).toHaveLength(1);
    const f = frames[0] as { type: string; offset: number; payload: { delta: string } };
    expect(f.type).toBe('assistant.delta');
    expect(f.offset).toBe(0);
    expect(f.payload.delta).toBe('Hello world');
    conn.close();
  });

  it('sends public events immediately and preserves FIFO with subscribed events', async () => {
    const socket = new FakeSocket();
    const conn = makeConn(socket, { flushIntervalMs: 16 });
    socket.sent = [];

    conn.send(delta('s1', 'main', 1, 'before', 0));
    expect(socket.sent).toHaveLength(0);
    conn.send(durable('event.session.work_changed', 's1', 2), 'immediate');

    expect(socket.frames().map((f) => (f as { type: string }).type)).toEqual([
      'assistant.delta',
      'event.session.work_changed',
    ]);
    await vi.advanceTimersByTimeAsync(16);
    expect(socket.sent).toHaveLength(2);
    conn.close();
  });

  it('flushes immediately once the subscribed batch reaches maxBatchSize', () => {
    const socket = new FakeSocket();
    const conn = makeConn(socket, { flushIntervalMs: 1000, maxBatchSize: 3 });
    socket.sent = [];

    conn.send(delta('s1', 'main', 1, 'a', 0));
    conn.send(delta('s1', 'main', 1, 'b', 1));
    conn.send(delta('s1', 'main', 1, 'c', 2));

    const frames = socket.frames();
    expect(frames).toHaveLength(1);
    expect((frames[0] as { payload: { delta: string } }).payload.delta).toBe('abc');
    conn.close();
  });

  it('defers flushing while the peer is above the watermark, then coalesces on drain', async () => {
    const socket = new FakeSocket();
    const conn = makeConn(socket, {
      flushIntervalMs: 16,
      highWaterMarkBytes: 100,
    });
    socket.sent = [];

    socket.bufferedAmount = 200;
    conn.send(delta('s1', 'main', 1, 'Hello', 0));
    await vi.advanceTimersByTimeAsync(16);
    expect(socket.sent).toHaveLength(0);

    conn.send(delta('s1', 'main', 1, ' world', 5));
    await vi.advanceTimersByTimeAsync(5);
    expect(socket.sent).toHaveLength(0);

    socket.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(5);
    const frames = socket.frames();
    expect(frames).toHaveLength(1);
    expect((frames[0] as { payload: { delta: string } }).payload.delta).toBe('Hello world');
    conn.close();
  });

  it('terminates when queued outbound bytes exceed the hard cap', () => {
    const socket = new FakeSocket();
    const warn = vi.fn();
    const broadcaster = makeBroadcaster();
    const removeGlobalTarget = vi.spyOn(broadcaster, 'removeGlobalTarget');
    const unsubscribe = vi.spyOn(broadcaster, 'unsubscribe');
    const conn = makeConn(socket, {
      broadcaster,
      flushIntervalMs: 1000,
      highWaterMarkBytes: 10,
      maxOutboundBufferBytes: 300,
      logger: { warn },
    });
    conn.subscriptions.set('s1', {});
    socket.sent = [];
    socket.bufferedAmount = 20;

    conn.send(delta('s1', 'main', 1, 'x'.repeat(1000), 0));

    expect(socket.terminateCalls).toBe(1);
    expect(socket.readyState).toBe(socket.CLOSED);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'slow_consumer', cause: 'queued_bytes' }),
      'terminating unhealthy websocket connection',
    );
    expect((conn as unknown as { outbound: unknown[] }).outbound).toEqual([]);
    expect(removeGlobalTarget).toHaveBeenCalledWith(conn);
    expect(unsubscribe).toHaveBeenCalledWith('s1', conn);
  });

  it('terminates after sustained socket backpressure above the hard cap', async () => {
    const socket = new FakeSocket();
    const warn = vi.fn();
    const conn = makeConn(socket, {
      flushIntervalMs: 1,
      highWaterMarkBytes: 100,
      maxOutboundBufferBytes: 1024,
      maxBackpressureRounds: 3,
      logger: { warn },
    });
    socket.sent = [];
    socket.bufferedAmount = 2048;

    conn.send(delta('s1', 'main', 1, 'slow', 0));
    await vi.advanceTimersByTimeAsync(11);

    expect(socket.terminateCalls).toBe(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'slow_consumer',
        cause: 'socket_buffered_bytes',
        rounds: 3,
      }),
      'terminating unhealthy websocket connection',
    );
    expect((conn as unknown as { outbound: unknown[] }).outbound).toEqual([]);
  });

  it('force-flushes buffered subscription frames on close', () => {
    const socket = new FakeSocket();
    const conn = makeConn(socket, { flushIntervalMs: 1000 });
    socket.sent = [];

    conn.send(delta('s1', 'main', 1, 'tail', 0));
    expect(socket.sent).toHaveLength(0);

    conn.close();
    const frames = socket.frames();
    expect(frames).toHaveLength(1);
    expect((frames[0] as { payload: { delta: string } }).payload.delta).toBe('tail');
  });

  it('drops buffered frames when the socket is already closed at flush time', async () => {
    const socket = new FakeSocket();
    const conn = makeConn(socket, { flushIntervalMs: 16 });
    socket.sent = [];

    socket.readyState = socket.CLOSED;
    conn.send(delta('s1', 'main', 1, 'lost', 0));
    await vi.advanceTimersByTimeAsync(16);
    expect(socket.sent).toHaveLength(0);
  });
});

describe('WsConnectionV1 heartbeat', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function sentTypes(socket: FakeSocket): string[] {
    return socket.frames().map((f) => (f as { type: string }).type);
  }

  function sentPings(
    socket: FakeSocket,
  ): Array<{ type: string; timestamp: string; payload: { nonce: string } }> {
    return socket.frames() as Array<{
      type: string;
      timestamp: string;
      payload: { nonce: string };
    }>;
  }

  it('advertises the heartbeat interval in server_hello', () => {
    const socket = new FakeSocket();
    const conn = makeConn(socket, { heartbeatIntervalMs: 10 });
    const hello = socket.frames()[0] as { type: string; payload: { heartbeat_ms?: number } };
    expect(hello.type).toBe('server_hello');
    expect(hello.payload.heartbeat_ms).toBe(10);
    conn.close();
  });

  it('defaults to a 10s heartbeat interval', () => {
    const socket = new FakeSocket();
    const conn = makeConn(socket);
    const hello = socket.frames()[0] as { payload: { heartbeat_ms?: number } };
    expect(hello.payload.heartbeat_ms).toBe(10_000);
    conn.close();
  });

  it('supports heartbeatIntervalMs overrides and zero disables the heartbeat', () => {
    const socket = new FakeSocket();
    const conn = makeConn(socket, { heartbeatIntervalMs: 25 });
    const hello = socket.frames()[0] as { payload: { heartbeat_ms?: number } };
    expect(hello.payload.heartbeat_ms).toBe(25);
    conn.close();

    const disabledSocket = new FakeSocket();
    const disabled = makeConn(disabledSocket, { heartbeatIntervalMs: 0 });
    const disabledHello = disabledSocket.frames()[0] as { payload: { heartbeat_ms?: number } };
    expect(disabledHello.payload.heartbeat_ms).toBeUndefined();
    disabledSocket.sent = [];
    vi.advanceTimersByTime(100);
    expect(disabledSocket.sent).toHaveLength(0);
    expect(disabledSocket.closeCalls).toHaveLength(0);
    disabled.close();
  });

  it('sends a ping every interval while the peer keeps answering', () => {
    const socket = new FakeSocket();
    const conn = makeConn(socket, { heartbeatIntervalMs: 10 });
    socket.sent = [];

    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(10);
      expect(sentTypes(socket)).toHaveLength(i + 1);
      socket.emit('message', JSON.stringify({ type: 'pong', payload: { nonce: 'n' } }));
    }

    const pings = sentPings(socket);
    expect(pings.every((f) => f.type === 'ping')).toBe(true);
    expect(pings.every((f) => !Number.isNaN(Date.parse(f.timestamp)))).toBe(true);
    expect(typeof pings[0]!.payload.nonce).toBe('string');
    expect(new Set(pings.map((f) => f.payload.nonce)).size).toBe(3);
    expect(socket.closeCalls).toHaveLength(0);
    conn.close();
  });

  it('reaps the connection after two silent cycles', () => {
    const socket = new FakeSocket();
    const conn = makeConn(socket, { heartbeatIntervalMs: 10 });
    socket.sent = [];

    vi.advanceTimersByTime(10);
    expect(sentTypes(socket)).toEqual(['ping']);
    expect(socket.closeCalls).toHaveLength(0);

    vi.advanceTimersByTime(10);
    expect(socket.closeCalls).toEqual([{ code: 1001, reason: 'heartbeat timeout' }]);
    expect(sentTypes(socket)).toEqual(['ping']);

    vi.advanceTimersByTime(100);
    expect(sentTypes(socket)).toEqual(['ping']);
    expect(socket.closeCalls).toHaveLength(1);
  });

  it('treats any inbound frame — not just pong — as proof of life', () => {
    const socket = new FakeSocket();
    const conn = makeConn(socket, { heartbeatIntervalMs: 10 });
    socket.sent = [];

    vi.advanceTimersByTime(15);
    socket.emit('message', JSON.stringify({ type: 'some_future_frame', payload: {} }));

    vi.advanceTimersByTime(20);
    expect(sentTypes(socket)).toEqual(['ping', 'ping', 'ping']);
    expect(socket.closeCalls).toHaveLength(0);

    vi.advanceTimersByTime(5);
    expect(socket.closeCalls).toEqual([{ code: 1001, reason: 'heartbeat timeout' }]);
  });

  it('stops heartbeating once the socket closes on its own', () => {
    const socket = new FakeSocket();
    makeConn(socket, { heartbeatIntervalMs: 10 });
    socket.sent = [];

    vi.advanceTimersByTime(10);
    expect(sentTypes(socket)).toEqual(['ping']);

    socket.terminate();
    vi.advanceTimersByTime(100);
    expect(sentTypes(socket)).toEqual(['ping']);
    expect(socket.closeCalls).toHaveLength(0);
  });
});

describe('WsConnectionV1 global target registration', () => {
  function makeGlobalTargetBroadcaster() {
    const added: unknown[] = [];
    const removed: unknown[] = [];
    const broadcaster = {
      subscribe: async () => true,
      unsubscribe: () => {},
      addGlobalTarget: (target: unknown) => added.push(target),
      removeGlobalTarget: (target: unknown) => removed.push(target),
      getCursor: async () => ({ seq: 0, epoch: '' }),
      getBufferedSince: async () => ({
        events: [],
        resyncRequired: false,
        currentSeq: 0,
        epoch: '',
      }),
    } as unknown as SessionEventBroadcaster;
    return { broadcaster, added, removed };
  }

  it('registers the connection as a global target on construction and unregisters on close', () => {
    const socket = new FakeSocket();
    const { broadcaster, added, removed } = makeGlobalTargetBroadcaster();
    const conn = makeConn(socket, { broadcaster });

    expect(added).toEqual([conn]);
    expect(removed).toEqual([]);

    conn.close();
    expect(removed).toEqual([conn]);
  });

  it('unregisters when the socket closes on its own', () => {
    const socket = new FakeSocket();
    const { broadcaster, added, removed } = makeGlobalTargetBroadcaster();
    const conn = makeConn(socket, { broadcaster });
    expect(added).toEqual([conn]);

    socket.emit('close');
    expect(removed).toEqual([conn]);
  });

});

describe('WsConnectionV1 cursor replay ordering', () => {
  function wireBytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value));
  }

  function sessionFrames(socket: FakeSocket): Array<{ type: string; seq?: number; volatile?: boolean }> {
    return socket.frames().flatMap((frame) => {
      if (typeof frame !== 'object' || frame === null) return [];
      const record = frame as { type?: string; session_id?: string; seq?: number; volatile?: boolean };
      if (record.session_id !== 's1' || record.type === undefined) return [];
      return [{ type: record.type, seq: record.seq, volatile: record.volatile }];
    });
  }

  function replayBooks(conn: WsConnectionV1): { heldBytes: number; heldDuringReplay: Map<string, unknown[]>; outbound: unknown[] } {
    return conn as unknown as { heldBytes: number; heldDuringReplay: Map<string, unknown[]>; outbound: unknown[] };
  }

  function gatedBroadcaster(): {
    broadcaster: SessionEventBroadcaster;
    entered: Promise<void>;
    release: (result: {
      events: ReadonlyArray<{ seq: number; envelope: ReturnType<typeof durable> | ReturnType<typeof delta> }>;
      resyncRequired: false | 'epoch_changed';
      currentSeq: number;
      epoch: string;
    }) => void;
    unsubscribe: ReturnType<typeof vi.fn>;
  } {
    let resolveEntered: () => void = () => {};
    const entered = new Promise<void>((resolve) => {
      resolveEntered = resolve;
    });
    let resolveBuffered: (result: {
      events: ReadonlyArray<{ seq: number; envelope: ReturnType<typeof durable> | ReturnType<typeof delta> }>;
      resyncRequired: false | 'epoch_changed';
      currentSeq: number;
      epoch: string;
    }) => void = () => {};
    const buffered = new Promise<{
      events: ReadonlyArray<{ seq: number; envelope: ReturnType<typeof durable> | ReturnType<typeof delta> }>;
      resyncRequired: false | 'epoch_changed';
      currentSeq: number;
      epoch: string;
    }>((resolve) => {
      resolveBuffered = resolve;
    });
    const unsubscribe = vi.fn();
    const broadcaster = {
      subscribe: async () => true,
      unsubscribe,
      flushTranscriptSeed: async () => {},
      addGlobalTarget: () => {},
      removeGlobalTarget: () => {},
      getCursor: async () => ({ seq: 0, epoch: 'e1' }),
      getBufferedSince: async () => {
        resolveEntered();
        return buffered;
      },
    } as unknown as SessionEventBroadcaster;
    return { broadcaster, entered, release: resolveBuffered, unsubscribe };
  }

  function subscribeWithCursor(socket: FakeSocket): void {
    socket.emit('message', JSON.stringify({
      type: 'subscribe',
      id: 'replay',
      payload: { session_ids: ['s1'], cursors: { s1: { seq: 3, epoch: 'e1' } } },
    }));
  }

  it('replays the backlog before later live frames and emits an overlapping seq once', async () => {
    const socket = new FakeSocket();
    const gate = gatedBroadcaster();
    const conn = makeConn(socket, { broadcaster: gate.broadcaster, flushIntervalMs: 60_000, maxBatchSize: 100 });
    const overlap = durable('turn.ended', 's1', 4);
    const backlogTail = durable('turn.started', 's1', 5);
    const later = durable('event.session.work_changed', 's1', 6);
    const liveVolatile = delta('s1', 'main', 1, 'live', 0);
    const immediate = durable('public.notice', 's1', 9);

    subscribeWithCursor(socket);
    await gate.entered;
    conn.send(overlap);
    conn.send(later);
    conn.send(liveVolatile);
    conn.send(immediate, 'immediate');
    expect(sessionFrames(socket)).toEqual([{ type: 'public.notice', seq: 9, volatile: undefined }]);

    gate.release({
      events: [
        { seq: overlap.seq, envelope: overlap },
        { seq: backlogTail.seq, envelope: backlogTail },
      ],
      resyncRequired: false,
      currentSeq: 5,
      epoch: 'e1',
    });
    await vi.waitFor(() => {
      expect(socket.frames().some((frame) => (frame as { id?: string }).id === 'replay')).toBe(true);
    });

    expect(sessionFrames(socket)).toEqual([
      { type: 'public.notice', seq: 9, volatile: undefined },
      { type: 'turn.ended', seq: 4, volatile: undefined },
      { type: 'turn.started', seq: 5, volatile: undefined },
      { type: 'event.session.work_changed', seq: 6, volatile: undefined },
      { type: 'assistant.delta', seq: 1, volatile: true },
    ]);
    const replayAck = socket.frames().find((frame) => (frame as { id?: string }).id === 'replay') as {
      payload: { cursors: { s1: { seq: number } } };
    };
    expect(replayAck.payload.cursors.s1.seq).toBe(6);
    expect(socket.terminateCalls).toBe(0);
    expect(replayBooks(conn).heldBytes).toBe(0);
    expect(replayBooks(conn).heldDuringReplay.size).toBe(0);
    conn.close();
  });

  it('emits a global immediate frame before the cursor backlog and keeps that backlog exact', async () => {
    const socket = new FakeSocket();
    const gate = gatedBroadcaster();
    const conn = makeConn(socket, { broadcaster: gate.broadcaster, flushIntervalMs: 60_000, maxBatchSize: 100 });
    const backlog = [4, 5, 6, 7, 8, 9].map((seq) => durable('turn.step.completed', 's1', seq));
    const tail = durable('event.session.work_changed', 's1', 10);
    const overlap = durable('turn.ended', 's1', 4);

    subscribeWithCursor(socket);
    await gate.entered;
    conn.send(tail, 'immediate');
    conn.send(overlap);
    expect(sessionFrames(socket)).toEqual([{ type: 'event.session.work_changed', seq: 10, volatile: undefined }]);

    gate.release({
      events: [...backlog.map((envelope) => ({ seq: envelope.seq, envelope })), { seq: tail.seq, envelope: tail }],
      resyncRequired: false,
      currentSeq: 10,
      epoch: 'e1',
    });
    await vi.waitFor(() => {
      expect(socket.frames().some((frame) => (frame as { id?: string }).id === 'replay')).toBe(true);
    });

    expect(sessionFrames(socket)).toEqual([
      { type: 'event.session.work_changed', seq: 10, volatile: undefined },
      ...backlog.map((envelope) => ({ type: envelope.type, seq: envelope.seq, volatile: undefined })),
      { type: 'event.session.work_changed', seq: 10, volatile: undefined },
    ]);
    conn.close();
  });

  it('drops replay-held frames when resync is required and clears their bytes', async () => {
    const socket = new FakeSocket();
    const gate = gatedBroadcaster();
    const conn = makeConn(socket, { broadcaster: gate.broadcaster, flushIntervalMs: 60_000, maxBatchSize: 100 });
    subscribeWithCursor(socket);
    await gate.entered;
    conn.send(durable('turn.ended', 's1', 4));
    conn.send(delta('s1', 'main', 1, 'stale', 0));
    expect(replayBooks(conn).heldBytes).toBeGreaterThan(0);

    gate.release({
      events: [{ seq: 4, envelope: durable('turn.ended', 's1', 4) }],
      resyncRequired: 'epoch_changed',
      currentSeq: 4,
      epoch: 'e2',
    });
    await vi.waitFor(() => {
      expect(socket.frames().some((frame) => (frame as { type?: string }).type === 'resync_required')).toBe(true);
    });

    expect(sessionFrames(socket)).toEqual([]);
    const resync = socket.frames().find((frame) => (frame as { type?: string }).type === 'resync_required') as {
      payload: { session_id: string; reason: string; current_seq: number; epoch?: string };
    };
    expect(resync.payload).toEqual({ session_id: 's1', reason: 'epoch_changed', current_seq: 4, epoch: 'e2' });
    expect(socket.terminateCalls).toBe(0);
    expect(replayBooks(conn).heldBytes).toBe(0);
    expect(replayBooks(conn).heldDuringReplay.size).toBe(0);
    conn.close();
  });

  it('drops replay-held frames when attach fails and clears their bytes', async () => {
    const socket = new FakeSocket();
    let markSubscribed: () => void = () => {};
    const subscribed = new Promise<void>((resolve) => {
      markSubscribed = resolve;
    });
    let acceptAttach: (ok: boolean) => void = () => {};
    const attachDecision = new Promise<boolean>((resolve) => {
      acceptAttach = resolve;
    });
    const unsubscribe = vi.fn();
    let bufferedCalls = 0;
    const broadcaster = {
      subscribe: async () => {
        markSubscribed();
        return attachDecision;
      },
      unsubscribe,
      flushTranscriptSeed: async () => {},
      addGlobalTarget: () => {},
      removeGlobalTarget: () => {},
      getCursor: async () => ({ seq: 0, epoch: 'e1' }),
      getBufferedSince: async () => {
        bufferedCalls += 1;
        return { events: [], resyncRequired: false, currentSeq: 0, epoch: 'e1' };
      },
    } as unknown as SessionEventBroadcaster;
    const conn = makeConn(socket, { broadcaster, flushIntervalMs: 60_000, maxBatchSize: 100 });
    subscribeWithCursor(socket);
    await subscribed;
    conn.send(durable('turn.ended', 's1', 4));
    conn.send(delta('s1', 'main', 1, 'orphan', 0));
    expect(replayBooks(conn).heldBytes).toBeGreaterThan(0);
    acceptAttach(false);
    await vi.waitFor(() => {
      expect(socket.frames().some((frame) => (frame as { id?: string }).id === 'replay')).toBe(true);
    });

    expect(bufferedCalls).toBe(0);
    expect(sessionFrames(socket)).toEqual([]);
    const ack = socket.frames().find((frame) => (frame as { id?: string }).id === 'replay') as {
      payload: { accepted: string[]; not_found: string[] };
    };
    expect(ack.payload).toMatchObject({ accepted: [], not_found: ['s1'] });
    expect(unsubscribe).toHaveBeenCalledWith('s1', conn);
    expect(replayBooks(conn).heldBytes).toBe(0);
    expect(replayBooks(conn).heldDuringReplay.size).toBe(0);
    expect(socket.terminateCalls).toBe(0);
    conn.close();
  });

  it('counts replay-held bytes with queued outbound bytes and clears both when the cap is crossed', async () => {
    const queued = delta('s0', 'main', 1, 'q'.repeat(180), 0);
    const heldFrame = delta('s1', 'main', 1, 'h'.repeat(180), 0);
    const queuedBytes = wireBytes(queued);
    const heldWire = wireBytes(heldFrame);
    const cap = queuedBytes + heldWire - 1;
    expect(queuedBytes).toBeLessThan(cap);
    expect(heldWire).toBeLessThan(cap);
    expect(queuedBytes + heldWire).toBeGreaterThan(cap);

    const socket = new FakeSocket();
    const warn = vi.fn();
    const gate = gatedBroadcaster();
    const conn = makeConn(socket, {
      broadcaster: gate.broadcaster,
      flushIntervalMs: 60_000,
      maxBatchSize: 100,
      maxOutboundBufferBytes: cap,
      logger: { warn },
    });
    conn.send(queued);
    expect(socket.terminateCalls).toBe(0);
    expect(replayBooks(conn).outbound).toHaveLength(1);

    subscribeWithCursor(socket);
    await gate.entered;
    conn.send(heldFrame);

    expect(socket.terminateCalls).toBe(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'slow_consumer',
        cause: 'queued_bytes',
        queuedBytes: queuedBytes + heldWire,
        limitBytes: cap,
      }),
      'terminating unhealthy websocket connection',
    );
    expect(replayBooks(conn).heldBytes).toBe(0);
    expect(replayBooks(conn).heldDuringReplay.size).toBe(0);
    expect(replayBooks(conn).outbound).toEqual([]);
    expect(gate.unsubscribe).toHaveBeenCalledWith('s1', conn);
    gate.release({ events: [], resyncRequired: false, currentSeq: 0, epoch: 'e1' });
  });

  it('acks with resync_required on attachSession error and preserves pre-existing valid subscriptions', async () => {
    const socket = new FakeSocket();
    const warn = vi.fn();
    const unsubscribe = vi.fn();
    const unsubscribeTranscript = vi.fn();
    let callCount = 0;
    const broadcaster = {
      subscribe: vi.fn(async (sid: string) => {
        callCount += 1;
        if (sid === 's1' && callCount === 2) {
          throw new Error('transcript seed boom');
        }
        return true;
      }),
      unsubscribe,
      unsubscribeTranscript,
      flushTranscriptSeed: async () => {},
      addGlobalTarget: () => {},
      removeGlobalTarget: () => {},
      getCursor: async () => ({ seq: 1, epoch: 'e1' }),
      getBufferedSince: async () => ({ events: [], resyncRequired: false, currentSeq: 1, epoch: 'e1' }),
    } as unknown as SessionEventBroadcaster;
    const conn = makeConn(socket, { broadcaster, logger: { warn } });

    socket.emit('message', JSON.stringify({ type: 'subscribe', id: 'sub-1', payload: { session_ids: ['s1'] } }));
    await vi.waitFor(() => {
      expect(socket.frames().some((frame) => (frame as { id?: string }).id === 'sub-1')).toBe(true);
    });
    expect(unsubscribe).not.toHaveBeenCalled();

    socket.emit('message', JSON.stringify({
      type: 'subscribe_v2',
      id: 'sub-v2-fail',
      payload: { session_id: 's1', transcript: { main: 'delta' }, transcript_coverage_version: 2 },
    }));
    await vi.waitFor(() => {
      expect(socket.frames().some((frame) => (frame as { id?: string }).id === 'sub-v2-fail')).toBe(true);
    });
    const ack = socket.frames().find((frame) => (frame as { id?: string }).id === 'sub-v2-fail') as {
      code: number;
      payload: { accepted: string[]; resync_required: string[] };
    };
    expect(ack.code).toBe(0);
    expect(ack.payload).toMatchObject({ accepted: [], resync_required: ['s1'] });
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(unsubscribeTranscript).toHaveBeenCalledWith('s1', conn);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ session_id: 's1' }),
      'ws session attach failed',
    );
    conn.close();
  });

  it('logs control-queue errors and replies with INTERNAL_ERROR ack when frame.id is present', async () => {
    const socket = new FakeSocket();
    const warn = vi.fn();
    const broadcaster = {
      subscribe: async () => true,
      unsubscribe: () => {
        throw new Error('unexpected unsubscribe failure');
      },
      flushTranscriptSeed: async () => {},
      addGlobalTarget: () => {},
      removeGlobalTarget: () => {},
      getCursor: async () => ({ seq: 0, epoch: 'e1' }),
      getBufferedSince: async () => ({ events: [], resyncRequired: false, currentSeq: 0, epoch: 'e1' }),
    } as unknown as SessionEventBroadcaster;
    const conn = makeConn(socket, { broadcaster, logger: { warn } });

    socket.emit('message', JSON.stringify({ type: 'unsubscribe', id: 'unsub-boom', payload: { session_ids: ['s1'] } }));
    await vi.waitFor(() => {
      expect(socket.frames().some((frame) => (frame as { id?: string }).id === 'unsub-boom')).toBe(true);
    });
    const ack = socket.frames().find((frame) => (frame as { id?: string }).id === 'unsub-boom') as {
      code: number;
      msg: string;
    };
    expect(ack.code).toBe(50001);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ frame_type: 'unsubscribe', frame_id: 'unsub-boom' }),
      'ws control frame failed',
    );
    conn.close();
  });

  it('calls broadcaster.restoreSubscription when post-subscribe replay/flushTranscriptSeed or getCursor fails', async () => {
    const socket = new FakeSocket();
    const warn = vi.fn();
    const restoreSubscription = vi.fn();
    const unsubscribe = vi.fn();
    let subCalls = 0;
    const broadcaster = {
      subscribe: vi.fn(async () => {
        subCalls += 1;
        return true;
      }),
      unsubscribe,
      unsubscribeTranscript: vi.fn(),
      restoreSubscription,
      flushTranscriptSeed: vi.fn(async () => {
        if (subCalls === 2) throw new Error('deferred seed failed');
      }),
      addGlobalTarget: () => {},
      removeGlobalTarget: () => {},
      getCursor: vi.fn(async () => {
        if (subCalls === 3) throw new Error('cursor read failed');
        return { seq: 1, epoch: 'e1' };
      }),
      getBufferedSince: async () => ({ events: [], resyncRequired: false, currentSeq: 1, epoch: 'e1' }),
    } as unknown as SessionEventBroadcaster;
    const conn = makeConn(socket, { broadcaster, logger: { warn } });

    socket.emit('message', JSON.stringify({
      type: 'subscribe_v2',
      id: 'sub-initial',
      payload: { session_id: 's1', transcript: { main: 'turn' }, transcript_coverage_version: 2 },
    }));
    await vi.waitFor(() => {
      expect(socket.frames().some((frame) => (frame as { id?: string }).id === 'sub-initial')).toBe(true);
    });

    socket.emit('message', JSON.stringify({
      type: 'subscribe',
      id: 'sub-flush-fail',
      payload: { session_ids: ['s1'], agent_filter: ['child-1'], cursors: { s1: { seq: 1, epoch: 'e1' } } },
    }));
    await vi.waitFor(() => {
      expect(socket.frames().some((frame) => (frame as { id?: string }).id === 'sub-flush-fail')).toBe(true);
    });
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(restoreSubscription).toHaveBeenNthCalledWith(1, 's1', conn, {
      agentFilter: undefined,
      transcriptGrades: { main: 'turn' },
    });

    socket.emit('message', JSON.stringify({
      type: 'subscribe_v2',
      id: 'sub-cursor-fail',
      payload: { session_id: 's1', transcript: { main: 'delta' }, transcript_coverage_version: 2 },
    }));
    await vi.waitFor(() => {
      expect(socket.frames().some((frame) => (frame as { id?: string }).id === 'sub-cursor-fail')).toBe(true);
    });
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(restoreSubscription).toHaveBeenNthCalledWith(2, 's1', conn, {
      agentFilter: undefined,
      transcriptGrades: { main: 'turn' },
    });
    conn.close();
  });

  it('restores ungraded sibling deltas in both live delivery and cursor replay when legacy subscribe follows subscribe_v2 over a real WebSocket', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(wss, 'listening');
    const addr = wss.address() as { port: number };
    const subscribeCalls: Array<{ opts?: Record<string, unknown> }> = [];
    const bufferedCalls: Array<{ transcriptOnly?: boolean }> = [];
    let transcriptOnlyPolicy: boolean | undefined;
    let currentTarget: { send: (env: unknown) => void } | undefined;
    const broadcaster = {
      subscribe: vi.fn(async (_sid: string, target: { send: (env: unknown) => void }, _filter: unknown, _grades: unknown, opts?: Record<string, unknown>) => {
        subscribeCalls.push({ opts });
        currentTarget = target;
        if (opts && 'transcriptOnly' in opts) {
          transcriptOnlyPolicy = opts['transcriptOnly'] as boolean;
        }
        return true;
      }),
      unsubscribe: vi.fn(),
      unsubscribeTranscript: vi.fn(),
      flushTranscriptSeed: vi.fn(async () => {}),
      addGlobalTarget: () => {},
      removeGlobalTarget: () => {},
      getCursor: vi.fn(async () => ({ seq: 2, epoch: 'e1' })),
      getBufferedSince: vi.fn(async (_sid: string, _cursor: unknown, _filter: unknown, _grades: unknown, transcriptOnly?: boolean) => {
        bufferedCalls.push({ transcriptOnly });
        const siblingDelta = {
          type: 'assistant.delta',
          seq: 2,
          epoch: 'e1',
          volatile: false,
          session_id: 's1',
          timestamp: new Date().toISOString(),
          payload: { type: 'assistant.delta', agentId: 'agent-0', delta: 'replayed-token' },
        };
        return {
          events: transcriptOnly === true ? [] : [{ seq: 2, envelope: siblingDelta }],
          resyncRequired: false,
          currentSeq: 2,
          epoch: 'e1',
        };
      }),
    } as unknown as SessionEventBroadcaster;

    let serverConn: WsConnectionV1 | undefined;
    wss.on('connection', (ws) => {
      serverConn = makeConn(ws as unknown as FakeSocket, { broadcaster, flushIntervalMs: 1 });
    });

    const client = new WebSocket(`ws://127.0.0.1:${addr.port}`);
    const received: Array<Record<string, unknown>> = [];
    client.on('message', (raw) => {
      const text = typeof raw === 'string'
        ? raw
        : Buffer.isBuffer(raw)
          ? raw.toString('utf8')
          : Array.isArray(raw)
            ? Buffer.concat(raw).toString('utf8')
            : Buffer.from(raw).toString('utf8');
      received.push(JSON.parse(text) as Record<string, unknown>);
    });
    await once(client, 'open');

    try {
      client.send(JSON.stringify({
        type: 'subscribe_v2',
        id: 'v2-1',
        payload: { session_id: 's1', transcript: { main: 'delta' }, transcript_coverage_version: 2 },
      }));
      await vi.waitFor(() => {
        expect(received.some((frame) => frame['id'] === 'v2-1')).toBe(true);
      });
      expect(subscribeCalls[0]?.opts?.['transcriptOnly']).toBe(true);
      expect(transcriptOnlyPolicy).toBe(true);

      client.send(JSON.stringify({
        type: 'subscribe',
        id: 'legacy-1',
        payload: { session_ids: ['s1'], cursors: { s1: { seq: 1, epoch: 'e1' } } },
      }));
      await vi.waitFor(() => {
        expect(received.some((frame) => frame['id'] === 'legacy-1')).toBe(true);
      });
      expect(subscribeCalls[1]?.opts?.['transcriptOnly']).toBe(false);
      expect(transcriptOnlyPolicy).toBe(false);
      expect(bufferedCalls).toEqual([{ transcriptOnly: false }]);
      expect(received.some((frame) => frame['type'] === 'assistant.delta' && (frame['payload'] as { delta?: string })?.delta === 'replayed-token')).toBe(true);

      currentTarget?.send({
        type: 'assistant.delta',
        seq: 3,
        epoch: 'e1',
        volatile: true,
        session_id: 's1',
        timestamp: new Date().toISOString(),
        payload: { type: 'assistant.delta', agentId: 'agent-0', delta: 'live-token' },
      });
      await vi.waitFor(() => {
        expect(received.some((frame) => frame['type'] === 'assistant.delta' && (frame['payload'] as { delta?: string })?.delta === 'live-token')).toBe(true);
      });
    } finally {
      serverConn?.close();
      client.close();
      await new Promise<void>((resolve) => { wss.close(() => resolve()); });
    }
  });

  it('suppresses unsubscribed child content events on bare subscribe_v2 without prior legacy subscribe across attach and reconnect', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ws-bare-v2-'));
    try {
      const childListeners = new Set<(event: unknown) => void>();
      const mainListeners = new Set<(event: unknown) => void>();
      const makeBus = (listeners: Set<(event: unknown) => void>) => ({
        subscribe: (fn: (event: unknown) => void) => {
          listeners.add(fn);
          return { dispose: () => { listeners.delete(fn); } };
        },
      });
      const liveAgents = [
        { id: 'main', accessor: { get: (token: unknown) => (token === IEventBus ? makeBus(mainListeners) : undefined) } },
        { id: 'child_1', accessor: { get: (token: unknown) => (token === IEventBus ? makeBus(childListeners) : undefined) } },
      ];
      const sessionHandle = {
        accessor: {
          get: (token: unknown) => {
            if (token === IAgentLifecycleService) {
              return { list: () => liveAgents, onDidCreate: () => ({ dispose: () => {} }), onDidDispose: () => ({ dispose: () => {} }) };
            }
            if (token === ISessionActivityView) {
              return { state: () => ({ busy: false, executing: false, mainTurnActive: false, pendingInteraction: false }), onDidChange: () => ({ dispose: () => {} }) };
            }
            if (token === ISessionInteractionService) {
              return {
                listPending: () => [],
                onDidChangePending: () => ({ dispose: () => {} }),
                onDidResolve: () => ({ dispose: () => {} }),
                acquireConsumer: () => {},
                releaseConsumer: () => {},
              };
            }
            return undefined;
          },
        },
      };
      const core = {
        accessor: {
          get: (token: unknown) => {
            if (token === IEventService) return { subscribe: () => ({ dispose: () => {} }) };
            if (token === ISessionManager) {
              return {
                get: (sid: string) => (sid === 's_bare' ? sessionHandle : undefined),
                acquire: async (sid: string) => (sid === 's_bare' ? { handle: sessionHandle, dispose: async () => {} } : undefined),
              };
            }
            return undefined;
          },
        },
      };
      const broadcaster = new SessionEventBroadcaster({ eventsDir: dir, core: core as never });
      const fireChild = (event: unknown) => {
        for (const fn of childListeners) fn(event);
      };
      const legacySock = new FakeSocket();
      const legacyConn = makeConn(legacySock, { broadcaster });
      legacySock.emit('message', JSON.stringify({
        type: 'subscribe',
        id: 'sub-legacy-ctrl',
        payload: { session_ids: ['s_bare'] },
      }));
      await vi.waitFor(() => {
        expect(legacySock.frames().some((f) => (f as { id?: string }).id === 'sub-legacy-ctrl')).toBe(true);
      });
      const runSession = async (reconnect: boolean) => {
        const sock = new FakeSocket();
        const conn = makeConn(sock, { broadcaster });
        sock.emit('message', JSON.stringify({
          type: 'subscribe_v2',
          id: reconnect ? 'sub-v2-reconn' : 'sub-v2-init',
          payload: { session_id: 's_bare', transcript: { main: 'delta' }, transcript_coverage_version: 2 },
        }));
        await vi.waitFor(() => {
          expect(sock.frames().some((f) => (f as { id?: string }).id === (reconnect ? 'sub-v2-reconn' : 'sub-v2-init'))).toBe(true);
        });
        expect(childListeners.size).toBeGreaterThanOrEqual(1);
        fireChild({ type: 'turn.started', agentId: 'child_1', turnId: 1 });
        fireChild({ type: 'assistant.delta', agentId: 'child_1', turnId: 1, delta: 'SECRET_CHILD_DELTA' });
        fireChild({ type: 'tool.result', agentId: 'child_1', turnId: 1, toolCallId: 'tc_1', output: 'SECRET_CHILD_TOOL' });
        fireChild({ type: 'context.append_message', agentId: 'child_1', message: { role: 'assistant', content: 'SECRET_CHILD_MSG' } });
        await vi.waitFor(() => {
          expect(legacySock.frames().some((f) => (f as { type?: string }).type === 'assistant.delta')).toBe(true);
        });
        await new Promise((r) => setTimeout(r, 40));
        const childContentFrames = sock.frames().filter((f) => {
          const frame = f as { type?: string; payload?: { agentId?: string; agent_id?: string } };
          const aid = frame.payload?.agentId ?? frame.payload?.agent_id;
          return aid === 'child_1' && (frame.type === 'assistant.delta' || frame.type === 'tool.result' || frame.type === 'context.append_message');
        });
        expect(childContentFrames).toEqual([]);
        conn.close();
      };
      await runSession(false);
      await runSession(true);
      legacyConn.close();
      await broadcaster.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('resumes legacy session_events for explicitly detached child on partial unsubscribe_v2 while keeping never-subscribed children suppressed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ws-partial-unsub-v2-'));
    try {
      const listeners = new Map<string, Set<(event: unknown) => void>>([
        ['main', new Set()],
        ['child_1', new Set()],
        ['child_2', new Set()],
      ]);
      const makeBus = (agentId: string) => ({
        subscribe: (fn: (event: unknown) => void) => {
          listeners.get(agentId)!.add(fn);
          return { dispose: () => { listeners.get(agentId)!.delete(fn); } };
        },
      });
      const liveAgents = ['main', 'child_1', 'child_2'].map((id) => ({
        id,
        accessor: { get: (token: unknown) => (token === IEventBus ? makeBus(id) : undefined) },
      }));
      const sessionHandle = {
        accessor: {
          get: (token: unknown) => {
            if (token === IAgentLifecycleService) {
              return { list: () => liveAgents, onDidCreate: () => ({ dispose: () => {} }), onDidDispose: () => ({ dispose: () => {} }) };
            }
            if (token === ISessionActivityView) {
              return { state: () => ({ busy: false, executing: false, mainTurnActive: false, pendingInteraction: false }), onDidChange: () => ({ dispose: () => {} }) };
            }
            if (token === ISessionInteractionService) {
              return {
                listPending: () => [],
                onDidChangePending: () => ({ dispose: () => {} }),
                onDidResolve: () => ({ dispose: () => {} }),
                acquireConsumer: () => {},
                releaseConsumer: () => {},
              };
            }
            return undefined;
          },
        },
      };
      const core = {
        accessor: {
          get: (token: unknown) => {
            if (token === IEventService) return { subscribe: () => ({ dispose: () => {} }) };
            if (token === ISessionManager) {
              return {
                get: (sid: string) => (sid === 's_partial' ? sessionHandle : undefined),
                acquire: async (sid: string) => (sid === 's_partial' ? { handle: sessionHandle, dispose: async () => {} } : undefined),
              };
            }
            return undefined;
          },
        },
      };
      const broadcaster = new SessionEventBroadcaster({ eventsDir: dir, core: core as never });
      const sock = new FakeSocket();
      const conn = makeConn(sock, { broadcaster });
      sock.emit('message', JSON.stringify({
        type: 'subscribe_v2',
        id: 'sub-partial',
        payload: { session_id: 's_partial', transcript: { main: 'delta', child_1: 'delta' }, transcript_coverage_version: 2 },
      }));
      await vi.waitFor(() => {
        expect(sock.frames().some((f) => (f as { id?: string }).id === 'sub-partial')).toBe(true);
      });
      expect(listeners.get('child_1')!.size).toBeGreaterThanOrEqual(1);
      sock.emit('message', JSON.stringify({
        type: 'unsubscribe_v2',
        id: 'unsub-child1',
        payload: { session_id: 's_partial', agent_ids: ['child_1'] },
      }));
      await vi.waitFor(() => {
        expect(sock.frames().some((f) => (f as { id?: string }).id === 'unsub-child1')).toBe(true);
      });
      for (const fn of listeners.get('child_1')!) {
        fn({ type: 'turn.started', agentId: 'child_1', turnId: 1 });
        fn({ type: 'assistant.delta', agentId: 'child_1', turnId: 1, delta: 'DETACHED_CHILD1_DELTA' });
      }
      for (const fn of listeners.get('child_2')!) {
        fn({ type: 'turn.started', agentId: 'child_2', turnId: 1 });
        fn({ type: 'assistant.delta', agentId: 'child_2', turnId: 1, delta: 'NEVER_SUBSCRIBED_CHILD2_DELTA' });
      }
      await vi.waitFor(() => {
        const c1 = sock.frames().filter((f) => {
          const frame = f as { type?: string; payload?: { agentId?: string } };
          return frame.type === 'assistant.delta' && frame.payload?.agentId === 'child_1';
        });
        expect(c1.length).toBeGreaterThanOrEqual(1);
      });
      const c2 = sock.frames().filter((f) => {
        const frame = f as { type?: string; payload?: { agentId?: string } };
        return frame.type === 'assistant.delta' && frame.payload?.agentId === 'child_2';
      });
      expect(c2).toEqual([]);
      conn.close();
      await broadcaster.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('coalesces contiguous transcript.ops preserving first cursor.seq, task append safety, and lossless @kiki/transcript replay', () => {
    const mkOpsFrame = (seq: number, ops: readonly TranscriptOperation[]) => ({
      type: 'transcript.ops' as const,
      seq: 100 + seq,
      epoch: 'sess-e1',
      volatile: true as const,
      session_id: 's1',
      timestamp: '2026-01-01T00:00:00.000Z',
      payload: {
        type: 'transcript.ops' as const,
        session_id: 's1',
        agent_id: 'main',
        ops,
        cursor: { epoch: 'ep-1', seq },
        through_seq: seq,
      },
    });
    const frames = [
      mkOpsFrame(10, [
        { op: 'turn.upsert', turn: { kind: 'turn', turnId: 't0', ordinal: 0, state: 'running', origin: { kind: 'user' } } },
        { op: 'step.upsert', turnId: 't0', step: { kind: 'step', stepId: 't0.s1', turnId: 't0', ordinal: 1, state: 'running' } },
        { op: 'task.upsert', task: { taskId: 'task-1', kind: 'subagent', state: 'running', detached: false, outputTail: 'hi' } },
        { op: 'task.upsert', task: { taskId: 'task-2', kind: 'subagent', state: 'running', detached: false, outputTail: '' } },
        {
          op: 'frame.upsert',
          turnId: 't0',
          stepId: 't0.s1',
          frame: {
            kind: 'tool',
            frameId: 'f-call-1',
            toolCallId: 'call-1',
            name: 'AgentRun',
            state: 'running',
            input: { prompt: 'A'.repeat(2048) },
          },
        },
        { op: 'meta.merge', meta: { agent: { model: 'm1' } } },
      ]),
      mkOpsFrame(11, [
        { op: 'append', target: { type: 'task', taskId: 'task-1' }, offset: 2, text: '!' },
        { op: 'task.upsert', task: { taskId: 'task-2', kind: 'subagent', state: 'completed', detached: false, outputTail: '', resultSummary: 'done' } },
        {
          op: 'frame.upsert',
          turnId: 't0',
          stepId: 't0.s1',
          frame: {
            kind: 'tool',
            frameId: 'f-call-1',
            toolCallId: 'call-1',
            name: 'AgentRun',
            state: 'done',
            input: { prompt: 'A'.repeat(2048) },
            output: '{"ok":true}',
          },
        },
        { op: 'meta.merge', meta: { agent: { contextTokens: 4200 } } },
      ]),
      mkOpsFrame(12, [
        { op: 'task.upsert', task: { taskId: 'task-1', kind: 'subagent', state: 'completed', detached: false, outputTail: 'hi!' } },
        { op: 'meta.merge', meta: { activity: 'idle' } },
      ]),
    ];

    const coalesced = coalesceFrames(frames) as Array<{
      payload: { cursor: { epoch: string; seq: number }; through_seq: number; ops: TranscriptOperation[] };
    }>;
    expect(coalesced).toHaveLength(1);
    const merged = coalesced[0]!;
    expect(merged.payload.cursor).toEqual({ epoch: 'ep-1', seq: 10 });
    expect(merged.payload.through_seq).toBe(12);
    expect(Buffer.byteLength(JSON.stringify(merged))).toBeLessThan(
      frames.reduce((sum, f) => sum + Buffer.byteLength(JSON.stringify(f)), 0),
    );

    const directStore = new AgentTranscript('main');
    const coalescedStore = new AgentTranscript('main');
    let watermark = 9;
    let sequenceGaps = 0;
    for (const f of frames) {
      const res = directStore.apply(f.payload.ops);
      expect(res.gap).toBeUndefined();
    }
    for (const f of coalesced) {
      if (f.payload.cursor.seq !== watermark + 1) sequenceGaps += 1;
      const res = coalescedStore.apply(f.payload.ops);
      expect(res.gap).toBeUndefined();
      watermark = f.payload.through_seq;
    }
    expect(sequenceGaps).toBe(0);
    expect(watermark).toBe(12);
    expect(coalescedStore.snapshot()).toEqual(directStore.snapshot());
    expect(coalescedStore.getTask('task-1')?.outputTail).toBe('hi!');
    expect(coalescedStore.getTask('task-2')?.state).toBe('completed');
    expect(coalescedStore.snapshot().meta).toMatchObject({
      agent: { model: 'm1', contextTokens: 4200 },
      activity: 'idle',
    });
  });

  it('compacts adjacent text frame.upsert previews carrying contentRefs while keeping the latest revision and cursor watermark', () => {
    const mkPreview = (seq: number, total: number, revision: string) => ({
      type: 'transcript.ops' as const,
      seq: 200 + seq,
      epoch: 'sess-e1',
      volatile: true as const,
      session_id: 's1',
      timestamp: '2026-01-01T00:00:00.000Z',
      payload: {
        type: 'transcript.ops' as const,
        session_id: 's1',
        agent_id: 'main',
        ops: [{
          op: 'frame.upsert' as const,
          turnId: 't1',
          stepId: 's1',
          frame: {
            kind: 'text' as const,
            frameId: 'f1',
            role: 'assistant' as const,
            text: 'a'.repeat(16_384),
            contentRefs: [{
              source: { kind: 'frame' as const, id: 'f1', turnId: 't1', stepId: 's1' },
              path: ['text'],
              kind: 'text' as const,
              offset: 16_384,
              total,
              revision,
            }],
          },
        }],
        cursor: { epoch: 'ep-1', seq },
        through_seq: seq,
      },
    });
    const frames = Array.from({ length: 16 }, (_, index) => mkPreview(index + 1, 16_400 + index * 16, `rev-${index + 1}`));
    const coalesced = coalesceFrames(frames) as Array<{
      payload: { cursor: { epoch: string; seq: number }; through_seq: number; ops: TranscriptOperation[] };
    }>;
    expect(coalesced).toHaveLength(1);
    expect(coalesced[0]!.payload.cursor).toEqual({ epoch: 'ep-1', seq: 1 });
    expect(coalesced[0]!.payload.through_seq).toBe(16);
    expect(coalesced[0]!.payload.ops).toHaveLength(1);
    expect(coalesced[0]!.payload.ops[0]).toMatchObject({
      op: 'frame.upsert',
      frame: {
        contentRefs: [expect.objectContaining({ total: 16_400 + 15 * 16, revision: 'rev-16' })],
      },
    });
  });

  it('preserves first-insertion frame order when compacting interleaved oversized thinking and text frame.upserts across delta and block grades', () => {
    const mkFrameEnvelope = (
      seq: number,
      ops: TranscriptOperation[],
    ) => ({
      type: 'transcript.ops' as const,
      seq: 300 + seq,
      epoch: 'sess-e1',
      volatile: true as const,
      session_id: 's1',
      timestamp: '2026-01-01T00:00:00.000Z',
      payload: {
        type: 'transcript.ops' as const,
        session_id: 's1',
        agent_id: 'main',
        ops,
        cursor: { epoch: 'ep-1', seq },
        through_seq: seq,
      },
    });

    const thinkText = '思'.repeat(17_000);
    const answerText = 'Final assistant text';
    const mkThinkFrame = (rev: string) => ({
      kind: 'thinking' as const,
      frameId: 'think-1',
      text: thinkText.slice(0, 4000),
      contentRefs: [{
        source: { kind: 'frame' as const, id: 'think-1', turnId: 't1', stepId: 's1' },
        path: ['text'],
        kind: 'text' as const,
        offset: 4000,
        total: thinkText.length,
        revision: rev,
      }],
    });
    const mkTextFrame = (text: string) => ({
      kind: 'text' as const,
      frameId: 'text-1',
      role: 'assistant' as const,
      text,
    });

    for (const grade of ['delta', 'block'] as const) {
      const frames = [
        mkFrameEnvelope(1, [
          { op: 'turn.upsert', turn: { kind: 'turn', turnId: 't1', ordinal: 0, state: 'running', origin: { kind: 'user' } } },
          { op: 'step.upsert', turnId: 't1', step: { kind: 'step', turnId: 't1', stepId: 's1', ordinal: 0, state: 'running' } },
        ]),
        mkFrameEnvelope(2, [
          { op: 'frame.upsert', turnId: 't1', stepId: 's1', frame: mkThinkFrame('rev-1') },
        ]),
        mkFrameEnvelope(3, [
          { op: 'frame.upsert', turnId: 't1', stepId: 's1', frame: mkTextFrame(grade === 'delta' ? 'Final ' : answerText) },
        ]),
        mkFrameEnvelope(4, [
          { op: 'frame.upsert', turnId: 't1', stepId: 's1', frame: mkTextFrame(answerText) },
          { op: 'frame.upsert', turnId: 't1', stepId: 's1', frame: mkThinkFrame('rev-final') },
          { op: 'step.upsert', turnId: 't1', step: { kind: 'step', turnId: 't1', stepId: 's1', ordinal: 0, state: 'completed' } },
        ]),
      ];

      const coalesced = coalesceFrames(frames) as Array<{
        payload: { ops: TranscriptOperation[]; through_seq: number };
      }>;
      expect(coalesced).toHaveLength(1);
      expect(coalesced[0]!.payload.through_seq).toBe(4);

      const directStore = new AgentTranscript('main');
      for (const frame of frames) {
        expect(directStore.apply(frame.payload.ops).gap).toBeUndefined();
      }
      const coalescedStore = new AgentTranscript('main');
      expect(coalescedStore.apply(coalesced[0]!.payload.ops).gap).toBeUndefined();

      const directFrames = directStore.getTurn('t1')!.steps[0]!.frames;
      const coalescedFrames = coalescedStore.getTurn('t1')!.steps[0]!.frames;
      expect(coalescedFrames.map((f) => [f.kind, f.frameId])).toEqual([
        ['thinking', 'think-1'],
        ['text', 'text-1'],
      ]);
      expect(coalescedFrames.map((f) => [f.kind, f.frameId])).toEqual(
        directFrames.map((f) => [f.kind, f.frameId]),
      );
      expect(coalescedFrames[0]!.contentRefs?.[0]?.revision).toBe('rev-final');
      expect(coalescedFrames[1]!.kind === 'text' ? coalescedFrames[1]!.text : '').toBe(answerText);
    }
  });

  it('propagates detachedTranscriptAgents into replay after partial unsubscribe_v2 and caps oversized outbound frames', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ws-detach-replay-'));
    try {
      const listeners = new Map<string, Set<(event: unknown) => void>>([
        ['main', new Set()],
        ['child_1', new Set()],
      ]);
      const makeBus = (agentId: string) => ({
        subscribe: (fn: (event: unknown) => void) => {
          listeners.get(agentId)!.add(fn);
          return { dispose: () => { listeners.get(agentId)!.delete(fn); } };
        },
      });
      const liveAgents = ['main', 'child_1'].map((id) => ({
        id,
        accessor: { get: (token: unknown) => (token === IEventBus ? makeBus(id) : undefined) },
      }));
      const sessionHandle = {
        accessor: {
          get: (token: unknown) => {
            if (token === IAgentLifecycleService) {
              return { list: () => liveAgents, onDidCreate: () => ({ dispose: () => {} }), onDidDispose: () => ({ dispose: () => {} }) };
            }
            if (token === ISessionActivityView) {
              return { state: () => ({ busy: false, executing: false, mainTurnActive: false, pendingInteraction: false }), onDidChange: () => ({ dispose: () => {} }) };
            }
            if (token === ISessionInteractionService) {
              return {
                listPending: () => [],
                onDidChangePending: () => ({ dispose: () => {} }),
                onDidResolve: () => ({ dispose: () => {} }),
                acquireConsumer: () => {},
                releaseConsumer: () => {},
              };
            }
            return undefined;
          },
        },
      };
      const core = {
        accessor: {
          get: (token: unknown) => {
            if (token === IEventService) return { subscribe: () => ({ dispose: () => {} }) };
            if (token === ISessionManager) {
              return {
                get: (sid: string) => (sid === 's_det' ? sessionHandle : undefined),
                acquire: async (sid: string) => (sid === 's_det' ? { handle: sessionHandle, dispose: async () => {} } : undefined),
              };
            }
            return undefined;
          },
        },
      };
      const broadcaster = new SessionEventBroadcaster({ eventsDir: dir, core: core as never });
      const sock = new FakeSocket();
      const conn = makeConn(sock, { broadcaster });

      sock.emit('message', JSON.stringify({
        type: 'subscribe_v2',
        id: 'sub-1',
        payload: { session_id: 's_det', transcript: { main: 'delta', child_1: 'delta' }, transcript_coverage_version: 2 },
      }));
      await vi.waitFor(() => {
        expect(sock.frames().some((f) => (f as { id?: string }).id === 'sub-1')).toBe(true);
      });
      sock.emit('message', JSON.stringify({
        type: 'unsubscribe_v2',
        id: 'unsub-1',
        payload: { session_id: 's_det', agent_ids: ['child_1'] },
      }));
      await vi.waitFor(() => {
        expect(sock.frames().some((f) => (f as { id?: string }).id === 'unsub-1')).toBe(true);
      });
      expect(conn.subscriptions.get('s_det')?.detachedTranscriptAgents?.has('child_1')).toBe(true);

      const cursorBefore = await broadcaster.getCursor('s_det');
      const huge = 'X'.repeat(300 * 1024);
      for (const fn of listeners.get('child_1')!) {
        fn({ type: 'tool.result', agentId: 'child_1', toolCallId: 'c1', output: huge });
      }
      const cursorAfter = await broadcaster.getCursor('s_det');
      expect(cursorAfter.seq).toBe(cursorBefore.seq + 1);

      const replayWithDetach = await broadcaster.getBufferedSince(
        's_det',
        cursorBefore,
        undefined,
        conn.subscriptions.get('s_det')?.transcriptGrades,
        true,
        conn.subscriptions.get('s_det')?.detachedTranscriptAgents,
      );
      expect(replayWithDetach.resyncRequired).toBe('journal_gap');

      const slowSock = new FakeSocket();
      const warn = vi.fn();
      const slowConn = makeConn(slowSock, {
        broadcaster,
        maxOutboundBufferBytes: 1024,
        logger: { warn },
      });
      slowConn.send({
        type: 'tool.result',
        seq: 1,
        session_id: 's_det',
        timestamp: new Date().toISOString(),
        payload: { output: 'Y'.repeat(16 * 1024 * 1024) },
      });
      expect(slowSock.terminateCalls).toBe(1);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'slow_consumer', cause: 'queued_bytes' }),
        'terminating unhealthy websocket connection',
      );

      conn.close();
      await broadcaster.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('holds and reconciles live resync_required gap controls arriving during async WS replay hold', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kap-ws-hold-resync-'));
    try {
      const listeners = new Set<(event: unknown) => void>();
      const mainBus = {
        subscribe: (fn: (event: unknown) => void) => {
          listeners.add(fn);
          return { dispose: () => { listeners.delete(fn); } };
        },
        emit: (event: unknown) => {
          for (const fn of listeners) fn(event);
        },
      };
      const mainAgent = {
        id: 'main',
        accessor: { get: (token: unknown) => (token === IEventBus ? mainBus : undefined) },
      };
      const sessionHandle = {
        accessor: {
          get: (token: unknown) => {
            if (token === IAgentLifecycleService) {
              return { list: () => [mainAgent], onDidCreate: () => ({ dispose: () => {} }), onDidDispose: () => ({ dispose: () => {} }) };
            }
            if (token === ISessionActivityView) {
              return { state: () => ({ busy: false, executing: false, mainTurnActive: false, pendingInteraction: false }), onDidChange: () => ({ dispose: () => {} }) };
            }
            if (token === ISessionInteractionService) {
              return {
                listPending: () => [],
                onDidChangePending: () => ({ dispose: () => {} }),
                onDidResolve: () => ({ dispose: () => {} }),
                acquireConsumer: () => {},
                releaseConsumer: () => {},
              };
            }
            return undefined;
          },
        },
      };
      const core = {
        accessor: {
          get: (token: unknown) => {
            if (token === IEventService) return { subscribe: () => ({ dispose: () => {} }) };
            if (token === ISessionManager) {
              return {
                get: (sid: string) => (sid === 's_hold' ? sessionHandle : undefined),
                acquire: async (sid: string) => (sid === 's_hold' ? { handle: sessionHandle, dispose: async () => {} } : undefined),
              };
            }
            return undefined;
          },
        },
      };
      const broadcaster = new SessionEventBroadcaster({ eventsDir: dir, core: core as never });

      const cursor0 = await broadcaster.getCursor('s_hold');
      mainBus.emit({ type: 'turn.started', turnId: 1 });
      await broadcaster.flushSessionJournal('s_hold');
      const cursor1 = await broadcaster.getCursor('s_hold');
      expect(cursor1.seq).toBe(1);

      let releaseReplay!: () => void;
      const replayEntered = new Promise<void>((resolve) => {
        const origGetBufferedSince = broadcaster.getBufferedSince.bind(broadcaster);
        vi.spyOn(broadcaster, 'getBufferedSince').mockImplementationOnce(async (...args) => {
          const result = await origGetBufferedSince(...args);
          resolve();
          await new Promise<void>((r) => { releaseReplay = r; });
          return result;
        });
      });

      const sock = new FakeSocket();
      const conn = makeConn(sock, { broadcaster });
      sock.emit(
        'message',
        JSON.stringify({
          type: 'subscribe',
          id: 'sub-hold-1',
          payload: {
            session_ids: ['s_hold'],
            cursors: { s_hold: { seq: cursor0.seq, epoch: cursor0.epoch } },
          },
        }),
      );

      await replayEntered;

      mainBus.emit({
        type: 'tool.result',
        turnId: 1,
        toolCallId: 'giant-during-hold',
        output: 'Q'.repeat(16 * 1024 * 1024),
      });
      await broadcaster.flushSessionJournal('s_hold');

      const framesBeforeRelease = sock.frames();
      expect(framesBeforeRelease.some((f) => (f as { type?: string }).type === 'resync_required')).toBe(false);

      releaseReplay();
      await vi.waitFor(() => {
        expect(sock.frames().some((f) => (f as { type?: string; id?: string }).type === 'ack' && (f as { id?: string }).id === 'sub-hold-1')).toBe(true);
      });

      const framesAfter = sock.frames() as Array<Record<string, unknown>>;
      const resyncIdx = framesAfter.findIndex((f) => f['type'] === 'resync_required');
      const ackIdx = framesAfter.findIndex((f) => f['type'] === 'ack' && f['id'] === 'sub-hold-1');
      expect(resyncIdx).toBeGreaterThanOrEqual(0);
      expect(ackIdx).toBeGreaterThan(resyncIdx);
      expect((framesAfter[resyncIdx]!['payload'] as Record<string, unknown>)).toMatchObject({
        session_id: 's_hold',
        reason: 'journal_gap',
        current_seq: 2,
      });
      expect((framesAfter[ackIdx]!['payload'] as Record<string, unknown>)['resync_required']).toEqual(['s_hold']);
      expect(
        ((framesAfter[ackIdx]!['payload'] as Record<string, unknown>)['cursors'] as Record<string, { seq: number }>)['s_hold']?.seq,
      ).toBe(2);

      conn.close();
      await broadcaster.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
