import { describe, expect, it, vi } from 'vitest';
import { HttpChannel } from '../src/transports/http/channel.js';
import { HttpSessionViews, type HttpSessionViewOptions } from '../src/transports/http/session-view.js';
import type { KlientFrame } from '../src/transports/codec.js';
import type { SessionViewSignal } from '../src/contract/session/view.js';
import type { SessionViewChannelSubscription } from '../src/core/channel.js';

interface ObservedFrame {
  readonly type?: string;
  readonly id?: string;
  readonly data?: { readonly input?: { readonly transcriptGrades?: Record<string, string> } };
}

function createViews(
  recentRttMs?: () => number | undefined,
  options?: HttpSessionViewOptions,
): { views: HttpSessionViews; frames: ObservedFrame[]; signals: SessionViewSignal[]; subscription: SessionViewChannelSubscription; close: () => void } {
  const frames: ObservedFrame[] = [];
  const signals: SessionViewSignal[] = [];
  let id = 0;
  const host = {
    nextId: () => `v${++id}`,
    connect: () => undefined,
    isOpen: () => true,
    send: (frame: KlientFrame) => { frames.push(frame as ObservedFrame); },
    restart: () => undefined,
    nudge: () => undefined,
    ...(recentRttMs === undefined ? {} : { recentRttMs }),
  };
  const views = new HttpSessionViews(host, options);
  const subscription = views.subscribe('s1', { sessionCursor: { seq: 1 }, transcriptGrades: { '*': 'off', main: 'delta' } }, (signal) => { signals.push(signal); });
  return {
    views,
    frames,
    signals,
    subscription,
    close: () => {
      subscription.close();
      views.close();
    },
  };
}

const attachCount = (frames: ObservedFrame[]): number => frames.filter((frame) => frame.type === 'view_attach').length;
const firstAttachId = (frames: ObservedFrame[]): string | undefined => frames.find((frame) => frame.type === 'view_attach')?.id;

function busyError(id: string | undefined): KlientFrame {
  return { type: 'view_error', id, code: 40901, msg: 'Busy' } as KlientFrame;
}

function jsonResponse(envelope: Record<string, unknown>): Response {
  return new Response(JSON.stringify(envelope), { headers: { 'content-type': 'application/json' } });
}

type Listener = (event: unknown) => void;

class FakeSocket {
  readyState = 0;
  private readonly handlers = new Map<string, Set<Listener>>();
  constructor(private readonly server: FakeWebSocketServer, url: string) {
    server.attach(this, url);
  }
  addEventListener(type: string, listener: Listener): void {
    const handlers = this.handlers.get(type) ?? new Set<Listener>();
    handlers.add(listener);
    this.handlers.set(type, handlers);
  }
  send(data: string): void {
    this.server.receive(data);
  }
  close(): void {
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.fire('open', {});
  }
  deliver(frame: Record<string, unknown>): void {
    queueMicrotask(() => {
      this.fire('message', { data: JSON.stringify(frame) });
    });
  }
  private fire(type: string, event: unknown): void {
    for (const handler of this.handlers.get(type) ?? []) handler(event);
  }
}

class FakeWebSocketServer {
  readonly frames: ObservedFrame[] = [];
  readonly sockets: FakeSocket[] = [];
  attach(socket: FakeSocket, _url: string): void {
    this.sockets.push(socket);
    queueMicrotask(() => { socket.open(); });
  }
  receive(raw: string): void {
    this.frames.push(JSON.parse(raw) as ObservedFrame);
  }
  push(frame: Record<string, unknown>): void {
    this.sockets.at(-1)?.deliver(frame);
  }
}

function fakeWebSocket(server: FakeWebSocketServer): typeof WebSocket {
  class BoundFakeSocket extends FakeSocket {
    static readonly OPEN = 1;
    constructor(url: string | URL) {
      super(server, String(url));
    }
  }
  return BoundFakeSocket as unknown as typeof WebSocket;
}

describe('HttpSessionViews adaptive attach timing', () => {
  it('coalesces turn-grade expansions with the 40 ms default and attaches block or delta changes immediately', async () => {
    vi.useFakeTimers();
    const h = createViews();
    try {
      expect(attachCount(h.frames)).toBe(1);
      h.subscription.setTranscriptGrades({ '*': 'off', main: 'delta', 'child-1': 'turn' });
      h.subscription.setTranscriptGrades({ '*': 'off', main: 'delta', 'child-1': 'turn', 'child-2': 'turn' });
      expect(attachCount(h.frames)).toBe(1);
      await vi.advanceTimersByTimeAsync(39);
      expect(attachCount(h.frames)).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(attachCount(h.frames)).toBe(2);
      const last = h.frames.filter((frame) => frame.type === 'view_attach').at(-1);
      expect(last?.data?.input?.transcriptGrades).toMatchObject({ main: 'delta', 'child-1': 'turn', 'child-2': 'turn' });

      h.subscription.setTranscriptGrades({ '*': 'off', main: 'delta', 'child-1': 'block', 'child-2': 'turn' });
      expect(attachCount(h.frames)).toBe(3);

      h.subscription.setTranscriptGrades({ '*': 'off', main: 'delta', 'child-1': 'block', 'child-2': 'turn', 'child-3': 'turn' });
      expect(attachCount(h.frames)).toBe(3);
      h.subscription.setTranscriptGrades({ '*': 'off', main: 'delta', 'child-1': 'block', 'child-2': 'turn', 'child-3': 'turn', 'child-4': 'delta' });
      expect(attachCount(h.frames)).toBe(4);
      await vi.advanceTimersByTimeAsync(200);
      expect(attachCount(h.frames)).toBe(4);
    } finally {
      h.close();
      vi.useRealTimers();
    }
  });

  it('adapts turn-grade debounce to observed RTT within 16-120 ms and defaults to 40 ms without telemetry', async () => {
    vi.useFakeTimers();
    try {
      const cases: Array<{ rtt?: () => number | undefined; expected: number; label: string }> = [
        { rtt: () => 20, expected: 16, label: 'fast floor' },
        { rtt: () => 193, expected: 97, label: 'balanced' },
        { rtt: () => 800, expected: 120, label: 'slow ceiling' },
        { rtt: () => 0, expected: 40, label: 'zero reading' },
        { rtt: () => undefined, expected: 40, label: 'pending telemetry' },
        { expected: 40, label: 'no telemetry hook' },
      ];
      for (const entry of cases) {
        const h = createViews(entry.rtt);
        try {
          h.subscription.setTranscriptGrades({ '*': 'off', main: 'delta', child: 'turn' });
          await vi.advanceTimersByTimeAsync(entry.expected - 1);
          expect(attachCount(h.frames), entry.label).toBe(1);
          await vi.advanceTimersByTimeAsync(1);
          expect(attachCount(h.frames), entry.label).toBe(2);
        } finally {
          h.close();
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports immediate turn expansion with turnGradeDebounceMs 0 and honors env fallback with option precedence', async () => {
    vi.useFakeTimers();
    process.env['KIKI_KLIENT_TURN_DEBOUNCE_MS'] = '75';
    try {
      const immediate = createViews(() => 20, { turnGradeDebounceMs: 0 });
      try {
        immediate.subscription.setTranscriptGrades({ '*': 'off', main: 'delta', child: 'turn' });
        expect(attachCount(immediate.frames)).toBe(2);
      } finally {
        immediate.close();
      }

      const fromEnv = createViews(() => 20);
      try {
        fromEnv.subscription.setTranscriptGrades({ '*': 'off', main: 'delta', child: 'turn' });
        await vi.advanceTimersByTimeAsync(74);
        expect(attachCount(fromEnv.frames)).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(attachCount(fromEnv.frames)).toBe(2);
      } finally {
        fromEnv.close();
      }

      process.env['KIKI_KLIENT_TURN_DEBOUNCE_MS'] = 'not-a-number';
      const invalidEnv = createViews(() => 20);
      try {
        invalidEnv.subscription.setTranscriptGrades({ '*': 'off', main: 'delta', child: 'turn' });
        await vi.advanceTimersByTimeAsync(15);
        expect(attachCount(invalidEnv.frames)).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(attachCount(invalidEnv.frames)).toBe(2);
      } finally {
        invalidEnv.close();
      }
    } finally {
      delete process.env['KIKI_KLIENT_TURN_DEBOUNCE_MS'];
      vi.useRealTimers();
    }
  });

  it('uses configured and env busy backoff ladders and recovers after exhaustion', async () => {
    vi.useFakeTimers();
    try {
      const configured = createViews(() => 20, { busyAttachBackoffMs: [10, 20] });
      try {
        const id = firstAttachId(configured.frames);
        configured.views.receive(busyError(id));
        await vi.advanceTimersByTimeAsync(9);
        expect(attachCount(configured.frames)).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(attachCount(configured.frames)).toBe(2);
        configured.views.receive(busyError(id));
        await vi.advanceTimersByTimeAsync(19);
        expect(attachCount(configured.frames)).toBe(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(attachCount(configured.frames)).toBe(3);
        configured.views.receive(busyError(id));
        await vi.advanceTimersByTimeAsync(0);
        expect(attachCount(configured.frames)).toBe(3);
        expect(configured.signals).toContainEqual(expect.objectContaining({ type: 'protocolError', recoverable: true }));
        await vi.advanceTimersByTimeAsync(5000);
        expect(attachCount(configured.frames)).toBe(3);
      } finally {
        configured.close();
      }

      process.env['KIKI_KLIENT_BUSY_ATTACH_BACKOFF_MS'] = '7,11';
      const fromEnv = createViews(() => 20);
      try {
        const id = firstAttachId(fromEnv.frames);
        fromEnv.views.receive(busyError(id));
        await vi.advanceTimersByTimeAsync(6);
        expect(attachCount(fromEnv.frames)).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(attachCount(fromEnv.frames)).toBe(2);
        fromEnv.views.receive(busyError(id));
        await vi.advanceTimersByTimeAsync(10);
        expect(attachCount(fromEnv.frames)).toBe(2);
        await vi.advanceTimersByTimeAsync(1);
        expect(attachCount(fromEnv.frames)).toBe(3);
        fromEnv.views.receive(busyError(id));
        await vi.advanceTimersByTimeAsync(0);
        expect(attachCount(fromEnv.frames)).toBe(3);
        expect(fromEnv.signals).toContainEqual(expect.objectContaining({ type: 'protocolError', recoverable: true }));
      } finally {
        fromEnv.close();
      }
    } finally {
      delete process.env['KIKI_KLIENT_BUSY_ATTACH_BACKOFF_MS'];
      vi.useRealTimers();
    }
  });

  it('uses the fast busy ladder for low RTT and the legacy ladder when latency is unobserved or slow', async () => {
    vi.useFakeTimers();
    try {
      const low = createViews(() => 85);
      try {
        low.views.receive(busyError(firstAttachId(low.frames)));
        await vi.advanceTimersByTimeAsync(49);
        expect(attachCount(low.frames)).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(attachCount(low.frames)).toBe(2);
      } finally {
        low.close();
      }

      const unknown = createViews(() => undefined);
      try {
        unknown.views.receive(busyError(firstAttachId(unknown.frames)));
        await vi.advanceTimersByTimeAsync(249);
        expect(attachCount(unknown.frames)).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(attachCount(unknown.frames)).toBe(2);
      } finally {
        unknown.close();
      }

      const slow = createViews(() => 400);
      try {
        slow.views.receive(busyError(firstAttachId(slow.frames)));
        await vi.advanceTimersByTimeAsync(249);
        expect(attachCount(slow.frames)).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(attachCount(slow.frames)).toBe(2);
      } finally {
        slow.close();
      }

      const standalone = createViews();
      try {
        standalone.views.receive(busyError(firstAttachId(standalone.frames)));
        await vi.advanceTimersByTimeAsync(49);
        expect(attachCount(standalone.frames)).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(attachCount(standalone.frames)).toBe(2);
      } finally {
        standalone.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes HttpChannel timing options through to ordered views', async () => {
    vi.useFakeTimers();
    const server = new FakeWebSocketServer();
    const channel = new HttpChannel({
      endpoint: 'http://example.test',
      WebSocket: fakeWebSocket(server),
      turnGradeDebounceMs: 0,
      busyAttachBackoffMs: [12],
    });
    try {
      const subscription = channel.sessionView.subscribe('s1', { sessionCursor: { seq: 1 }, transcriptGrades: { main: 'delta' } }, () => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(attachCount(server.frames)).toBe(1);
      subscription.setTranscriptGrades({ main: 'delta', child: 'turn' });
      expect(attachCount(server.frames)).toBe(2);
      server.push({ type: 'view_error', id: firstAttachId(server.frames), code: 40901, msg: 'Busy' });
      await vi.advanceTimersByTimeAsync(11);
      expect(attachCount(server.frames)).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(attachCount(server.frames)).toBe(3);
      subscription.close();
    } finally {
      await channel.close();
      vi.useRealTimers();
    }
  });

  it('feeds observed HTTP round trips into HttpChannel adaptive attach timing', async () => {
    vi.useFakeTimers();
    let clock = 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const server = new FakeWebSocketServer();
    const fetchImpl = (async () => {
      clock += 120;
      return jsonResponse({ code: 0, msg: 'ok', data: {} });
    }) as typeof fetch;
    const channel = new HttpChannel({ endpoint: 'http://example.test', fetch: fetchImpl, WebSocket: fakeWebSocket(server) });
    try {
      await vi.advanceTimersByTimeAsync(0);
      await channel.sessionView.snapshot('s1');
      const subscription = channel.sessionView.subscribe('s1', { sessionCursor: { seq: 1 }, transcriptGrades: { main: 'delta' } }, () => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(attachCount(server.frames)).toBe(1);
      subscription.setTranscriptGrades({ main: 'delta', child: 'turn' });
      await vi.advanceTimersByTimeAsync(59);
      expect(attachCount(server.frames)).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(attachCount(server.frames)).toBe(2);
      server.push({ type: 'view_error', id: firstAttachId(server.frames), code: 40901, msg: 'Busy' });
      await vi.advanceTimersByTimeAsync(49);
      expect(attachCount(server.frames)).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(attachCount(server.frames)).toBe(3);
      subscription.close();
    } finally {
      nowSpy.mockRestore();
      await channel.close();
      vi.useRealTimers();
    }
  });
});
