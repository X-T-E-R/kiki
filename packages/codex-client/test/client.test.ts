import { PassThrough, Writable } from 'node:stream';

import type { NormalizedExecutorEvent } from '@kiki/protocol';
import { describe, expect, it, vi } from 'vitest';

import { CODEX_PROVIDER_LINE_BYTES, CodexAppServerClient } from '../src/client';
import { CodexClientError, CodexRemoteError } from '../src/errors';
import type { CodexProcessDescriptor, HostProcessLike, HostProcessServiceLike } from '../src/types';

type ScriptedFrame = { id?: string; method?: string; params?: unknown };

type ScriptedProcessOptions = {
  readonly modelPage?: (frame: ScriptedFrame, index: number) => unknown;
  readonly threadResult?: (method: 'thread/start' | 'thread/resume', frame: ScriptedFrame) => unknown;
  readonly highWaterMark?: number;
};

function scriptedProcess(
  userAgent?: string,
  turnResult?: (index: number) => unknown,
  holdExit = false,
  options: ScriptedProcessOptions = {},
): {
  readonly process: HostProcessLike;
  readonly stdout: PassThrough;
  readonly dispose: ReturnType<typeof vi.fn>;
  readonly methods: string[];
  readonly frames: ScriptedFrame[];
  readonly kill: ReturnType<typeof vi.fn>;
  exit(): void;
} {
  const stdout = options.highWaterMark === undefined
    ? new PassThrough()
    : new PassThrough({ highWaterMark: options.highWaterMark });
  const stderr = new PassThrough();
  let exitCode: number | null = null;
  let resolveExit!: (code: number) => void;
  const wait = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  let input = '';
  let turnStarts = 0;
  let modelPages = 0;
  const methods: string[] = [];
  const frames: ScriptedFrame[] = [];
  const exit = (): void => {
    if (exitCode !== null) return;
    exitCode = 0;
    stdout.end();
    resolveExit(0);
  };
  const kill = vi.fn(async () => { if (!holdExit) exit(); });
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      input += chunk.toString();
      let newline = input.indexOf('\n');
      while (newline >= 0) {
        const line = input.slice(0, newline);
        input = input.slice(newline + 1);
        const frame = JSON.parse(line) as ScriptedFrame;
        frames.push(frame);
        if (frame.method !== undefined) methods.push(frame.method);
        if (frame.method === 'turn/start' && frame.id !== undefined && turnResult !== undefined) {
          const result = turnResult(++turnStarts);
          if (result !== undefined) stdout.write(`${JSON.stringify({ id: frame.id, result })}\n`);
        }
        if (frame.method === 'turn/interrupt' && frame.id !== undefined) {
          stdout.write(`${JSON.stringify({ id: frame.id, result: {} })}\n`);
        }
        if (frame.method === 'initialize' && frame.id !== undefined) {
          stdout.write(`${JSON.stringify({ id: frame.id, result: { userAgent } })}\n`);
        }
        if (frame.method === 'model/list' && frame.id !== undefined) {
          const result = options.modelPage === undefined
            ? { data: [{ id: 'model-a' }], nextCursor: 'repeat' }
            : options.modelPage(frame, ++modelPages);
          if (result !== undefined) stdout.write(`${JSON.stringify({ id: frame.id, result })}\n`);
        }
        if ((frame.method === 'thread/start' || frame.method === 'thread/resume') && frame.id !== undefined) {
          const result = options.threadResult?.(frame.method, frame) ?? { thread: { id: 'thread-1' } };
          stdout.write(`${JSON.stringify({ id: frame.id, result })}\n`);
        }
        newline = input.indexOf('\n');
      }
      callback();
    },
  });
  const dispose = vi.fn();
  return {
    stdout,
    dispose,
    methods,
    frames,
    kill,
    exit,
    process: {
      pid: 1,
      get exitCode() {
        return exitCode;
      },
      stdin,
      stdout,
      stderr,
      wait: () => wait,
      kill,
      dispose,
    },
  };
}

describe('CodexAppServerClient limits and observers', () => {
  it('redacts account capabilities before protocol observers and response consumers', async () => {
    const fixture = scriptedProcess(undefined, undefined, false, {
      threadResult: () => ({ thread: { id: 'thread-1', path: 'a"b-secret' } }),
    });
    const redactDiagnostic = (value: string) => value.replaceAll('a"b-secret', '[redacted]');
    const onProtocolFrame = vi.fn();
    const client = new CodexAppServerClient({ spawn: async () => fixture.process, redactDiagnostic },
      { id: 'instance-work', command: 'fixture', shutdownGraceMs: 1 }, { onFrame: onProtocolFrame });
    try {
      await client.connect();
      expect(await client.request('thread/start', {})).toMatchObject({ thread: { path: '[redacted]' } });
      expect(JSON.stringify(onProtocolFrame.mock.calls)).not.toContain('b-secret');
    } finally { await client.shutdown(); }
  });
  it('forwards instance environment removal without changing the host', async () => {
    const spawn = vi.fn(async () => { throw new Error('fixture stop'); });
    const envUnset = ['HTTP_PROXY', 'HTTPS_PROXY'];
    const client = new CodexAppServerClient({ spawn }, { id: 'instance-work', command: 'fixture', envUnset });
    await expect(client.connect()).rejects.toThrow('fixture stop');
    expect(spawn).toHaveBeenCalledWith('fixture', expect.any(Array), expect.objectContaining({ envUnset }), expect.any(AbortSignal));
    await client.shutdown();
  });
  it('isolates state observer failures during startup and shutdown', async () => {
    const logger = { error: vi.fn() };
    const spawn = vi.fn(async () => {
      throw new Error('spawn failed');
    });
    const client = new CodexAppServerClient(
      { spawn } as HostProcessServiceLike,
      { id: 'fixture', command: 'fixture' },
      {
        onStateChange: () => {
          throw new Error('observer failed');
        },
        logger,
      },
    );

    await expect(client.connect()).rejects.toThrow('spawn failed');
    expect(spawn).toHaveBeenCalledOnce();
    expect(client.status().state).toBe('broken');
    await client.shutdown();
    expect(client.status().state).toBe('closed');
    expect(logger.error).toHaveBeenCalled();
  });

  it.each([['codex_cli_rs/1.2.3 (Windows)', '1.2.3'], ['unknown', undefined], [undefined, undefined]])('captures the initialize agent version %s', async (userAgent, expected) => {
    const fixture = scriptedProcess(userAgent);
    const client = new CodexAppServerClient({ spawn: async () => fixture.process }, { id: 'fixture', command: 'fixture' });
    await client.connect();
    expect(client.status().agentVersion).toBe(expected);
    await client.shutdown();
  });

  it.each([
    ['workspaceWrite', { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }],
    ['readOnly', { type: 'readOnly' }],
  ] as const)('reads the official sandbox from thread start and resume responses: %s', async (_name, sandbox) => {
    const fixture = scriptedProcess(undefined, undefined, false, {
      threadResult: () => ({ thread: { id: 'thread-1' }, approvalPolicy: 'untrusted', sandbox }),
    });
    const client = new CodexAppServerClient(
      { spawn: async () => fixture.process },
      { id: 'fixture', command: 'fixture' },
    );
    await client.connect();
    await expect(client.startThread({ model: 'gpt-test' })).resolves.toMatchObject({ sandbox });
    await expect(client.resumeThread({ threadId: 'thread-1' })).resolves.toMatchObject({ sandbox });
    await client.shutdown();
  });

  it('fails the connection on repeated model cursors', async () => {
    const fixture = scriptedProcess();
    const client = new CodexAppServerClient(
      { spawn: async () => fixture.process },
      { id: 'fixture', command: 'fixture' },
    );
    await client.connect();

    await expect(client.listModels()).rejects.toMatchObject({ code: 'protocol', message: 'model/list repeated a cursor' });
    expect(fixture.methods.filter((method) => method === 'model/list')).toHaveLength(2);
    expect(client.status().state).toBe('broken');
    expect(fixture.dispose).toHaveBeenCalledOnce();
  });

  it('accepts a valid JSONL frame just over 1 MiB across 64 KiB UTF-8 chunks without killing the process', async () => {
    const fixture = scriptedProcess(undefined, () => ({ turn: { id: 'turn-1' } }));
    const client = turnClient(fixture);
    await client.connect();
    const events: unknown[] = [];
    const handle = await client.startTurn(
      { threadId: 'thread-1', input: [] },
      new AbortController().signal,
      (event) => { events.push(event); },
    );
    const template = JSON.stringify({ method: 'item/agentMessage/delta', params: {
      threadId: 'thread-1', turnId: 'turn-1', itemId: 'large-message', delta: '',
    } });
    const deltaStart = template.indexOf('""') + 1;
    const chunkSize = 64 * 1024;
    const leading = 'x'.repeat(chunkSize - 1 - Buffer.byteLength(template.slice(0, deltaStart), 'utf8'));
    const delta = `${leading}界${'x'.repeat(1024 * 1024)}`;
    const payload = `${template.slice(0, deltaStart)}${delta}${template.slice(deltaStart)}\n`;
    const encoded = Buffer.from(payload, 'utf8');
    expect(encoded.byteLength).toBeGreaterThan(1024 * 1024);
    expect(encoded[chunkSize - 1]).toBeGreaterThanOrEqual(0xc2);
    expect(encoded[chunkSize - 1]).toBeLessThanOrEqual(0xf4);
    for (let offset = 0; offset < encoded.length; offset += chunkSize) {
      fixture.stdout.write(encoded.subarray(offset, Math.min(offset + chunkSize, encoded.length)));
    }
    await vi.waitFor(() => expect(events).toHaveLength(1));
    completeTurn(fixture.stdout);
    await expect(handle.completion).resolves.toMatchObject({ status: 'completed' });
    expect((events[0] as { content: { text: string } }).content.text).toBe(delta);
    expect(fixture.kill).not.toHaveBeenCalled();
    await client.shutdown();
  });

  it('fails closed on malformed JSONL rather than treating it as a valid frame', async () => {
    const fixture = scriptedProcess();
    const client = new CodexAppServerClient(
      { spawn: async () => fixture.process },
      { id: 'fixture', command: 'fixture' },
    );
    await client.connect();

    fixture.stdout.write('{"method":\n');
    await vi.waitFor(() => expect(client.status().state).toBe('broken'));
    expect(fixture.dispose).toHaveBeenCalledOnce();
  });

  it('pulls 1025 early notifications through a slow sink, preserves order and ACK, and applies producer backpressure', async () => {
    // Node's default byte high-water mark is 16 KiB on Windows and 64 KiB
    // elsewhere. These 1025 deltas fit in the larger duplex buffer, so this
    // fixture pins a finite buffer below that payload.
    const fixture = scriptedProcess(undefined, undefined, false, { highWaterMark: 16 * 1024 });
    const client = turnClient(fixture);
    await client.connect();
    const eventIds: string[] = [];
    let releaseFirst!: () => void;
    let markFirst!: () => void;
    const firstEvent = new Promise<void>((resolve) => { markFirst = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let first = true;
    const starting = client.startTurn(
      { threadId: 'thread-1', input: [] },
      new AbortController().signal,
      async (event) => {
        if (event.type === 'message.delta') eventIds.push(event.messageId ?? '');
        if (first) {
          first = false;
          markFirst();
          await firstGate;
        }
      },
    );
    let startSettled = false;
    void starting.then(() => { startSettled = true; });
    const startFrame = await waitForFrame(fixture, 'turn/start');
    let backpressured = false;
    let producerDone = false;
    const producer = (async (): Promise<void> => {
      for (let index = 0; index < 1025; index += 1) {
        const accepted = fixture.stdout.write(`${JSON.stringify({ method: 'item/agentMessage/delta', params: {
          threadId: 'thread-1', turnId: 'turn-1', itemId: `message-${index}`, delta: `${index}`,
        } })}\n`);
        if (!accepted) {
          backpressured = true;
          await new Promise<void>((resolve) => fixture.stdout.once('drain', resolve));
        }
      }
      producerDone = true;
    })();
    await firstEvent;
    expect(startSettled).toBe(false);
    expect(backpressured).toBe(true);
    expect(producerDone).toBe(false);
    expect(fixture.kill).not.toHaveBeenCalled();
    releaseFirst();
    await producer;
    respondToFrame(fixture, startFrame, { turn: { id: 'turn-1' } });
    const handle = await starting;
    expect(startSettled).toBe(true);
    expect(eventIds).toEqual(Array.from({ length: 1025 }, (_, index) => `message-${index}`));
    completeTurn(fixture.stdout);
    await expect(handle.completion).resolves.toMatchObject({ status: 'completed' });
    expect(fixture.kill).not.toHaveBeenCalled();
    await client.shutdown();
  });

  it('B-01 settles natural disconnection while the event sink remains blocked', async () => {
    const fixture = scriptedProcess(undefined, () => ({ turn: { id: 'turn-1' } }));
    const client = turnClient(fixture, { shutdownGraceMs: 5 });
    let releaseSink!: () => void;
    let sinkEntered!: () => void;
    let sinkReleased = false;
    const gate = new Promise<void>((resolve) => { releaseSink = resolve; });
    const entered = new Promise<void>((resolve) => { sinkEntered = resolve; });
    await client.connect();
    const handle = await client.startTurn({ threadId: 'thread-1' }, new AbortController().signal, async () => {
      sinkEntered();
      await gate;
      sinkReleased = true;
    });
    const completed = handle.completion.catch((error: unknown) => error);
    fixture.stdout.write(`${JSON.stringify({ method: 'item/agentMessage/delta', params: {
      threadId: 'thread-1', turnId: 'turn-1', itemId: 'blocked-message', delta: 'blocked',
    } })}\n`);
    await entered;
    fixture.exit();
    await expect(completed).resolves.toMatchObject({ code: 'closed' });
    expect(sinkReleased).toBe(false);
    expect(client.status().state).toBe('broken');
    expect(fixture.dispose).toHaveBeenCalledOnce();
    expect(fixture.kill).not.toHaveBeenCalled();
    releaseSink();
    await client.shutdown();
    expect(fixture.dispose).toHaveBeenCalledOnce();
  });

  it('breaks with the original stdout error while the event sink is blocked', async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown): void => { uncaught.push(error); };
    const onUnhandled = (reason: unknown): void => { uncaught.push(reason); };
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUnhandled);
    const fixture = scriptedProcess(undefined, () => ({ turn: { id: 'turn-1' } }));
    const client = turnClient(fixture, { shutdownGraceMs: 5 });
    let releaseSink!: () => void;
    let sinkEntered!: () => void;
    let sinkReleased = false;
    const gate = new Promise<void>((resolve) => { releaseSink = resolve; });
    const entered = new Promise<void>((resolve) => { sinkEntered = resolve; });
    try {
      await client.connect();
      const handle = await client.startTurn({ threadId: 'thread-1' }, new AbortController().signal, async () => {
        sinkEntered();
        await gate;
        sinkReleased = true;
      });
      const completed = handle.completion.then((value) => value, (error: unknown) => error);
      fixture.stdout.write(`${JSON.stringify({ method: 'item/agentMessage/delta', params: {
        threadId: 'thread-1', turnId: 'turn-1', itemId: 'blocked-message', delta: 'blocked',
      } })}\n`);
      await entered;
      const pending = client.request('pending/rpc', {}).then((value) => value, (error: unknown) => error);
      await waitForFrame(fixture, 'pending/rpc');
      const readFailed = new Error('read failed');
      fixture.stdout.destroy(readFailed);
      await vi.waitFor(() => {
        expect(client.status().state).toBe('broken');
      }, { interval: 1, timeout: 1_000 });
      await expect(completed).resolves.toMatchObject({
        code: 'stdio',
        cause: readFailed,
        data: readFailed,
      });
      await expect(pending).resolves.toMatchObject({ code: 'stdio', cause: readFailed });
      expect(sinkReleased).toBe(false);
      expect(fixture.dispose).toHaveBeenCalledOnce();
      expect(fixture.kill).toHaveBeenCalledOnce();
      expect(uncaught).toEqual([]);
      releaseSink();
      await client.shutdown();
      expect(fixture.dispose).toHaveBeenCalledOnce();
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUnhandled);
      releaseSink();
    }
  });

  it('B-01 drains buffered legal events and terminal before natural-exit cleanup', async () => {
    const fixture = scriptedProcess(undefined, () => ({ turn: { id: 'turn-1' } }));
    const client = turnClient(fixture, { shutdownGraceMs: 100 });
    const texts: string[] = [];
    let releaseSink!: () => void;
    let sinkEntered!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSink = resolve; });
    const entered = new Promise<void>((resolve) => { sinkEntered = resolve; });
    await client.connect();
    const handle = await client.startTurn({ threadId: 'thread-1' }, new AbortController().signal, async (event) => {
      if (event.type !== 'message.delta' || event.content.type !== 'text') return;
      texts.push(event.content.text);
      if (texts.length === 1) { sinkEntered(); await gate; }
    });
    const delta = (text: string): string => `${JSON.stringify({ method: 'item/agentMessage/delta', params: {
      threadId: 'thread-1', turnId: 'turn-1', itemId: 'message', delta: text,
    } })}\n`;
    fixture.stdout.write(delta('first'));
    await entered;
    fixture.stdout.write(delta('tail'));
    completeTurn(fixture.stdout);
    fixture.exit();
    releaseSink();
    await expect(handle.completion).resolves.toMatchObject({ status: 'completed', turnId: 'turn-1' });
    expect(texts).toEqual(['first', 'tail']);
    await vi.waitFor(() => expect(fixture.dispose).toHaveBeenCalledOnce(), { interval: 1 });
    expect(fixture.kill).not.toHaveBeenCalled();
    await client.shutdown();
  });

  it('B-02 lets an asynchronous notification observer await same-connection RPC', async () => {
    const fixture = scriptedProcess(undefined, () => ({ turn: { id: 'turn-1' } }));
    let client!: CodexAppServerClient;
    let observerEntered!: () => void;
    let observerFinished!: (value: unknown) => void;
    const entered = new Promise<void>((resolve) => { observerEntered = resolve; });
    const observed = new Promise<unknown>((resolve) => { observerFinished = resolve; });
    client = new CodexAppServerClient({ spawn: async () => fixture.process }, { id: 'fixture', command: 'fixture' }, {
      onNotification: async (notification) => {
        if (notification.method !== 'thread/status/changed') return;
        observerEntered();
        observerFinished(await client.request('observer/rpc', {}));
      },
    });
    await client.connect();
    const handle = await client.startTurn({ threadId: 'thread-1' }, new AbortController().signal, () => {});
    fixture.stdout.write(`${JSON.stringify({ method: 'thread/status/changed', params: {
      threadId: 'other-thread', status: 'active',
    } })}\n`);
    await entered;
    const rpc = await waitForFrame(fixture, 'observer/rpc');
    respondToFrame(fixture, rpc, { ok: true });
    completeTurn(fixture.stdout);
    await expect(observed).resolves.toEqual({ ok: true });
    await expect(handle.completion).resolves.toMatchObject({ status: 'completed' });
    expect(fixture.methods.filter((method) => method === 'observer/rpc')).toHaveLength(1);
    expect(fixture.kill).not.toHaveBeenCalled();
    await client.shutdown();
  });

  it('cancels and cleans up when the event sink is backpressured', async () => {
    const fixture = scriptedProcess(undefined, () => ({ turn: { id: 'turn-1' } }), true);
    const client = turnClient(fixture);
    await client.connect();
    const controller = new AbortController();
    let releaseSink!: () => void;
    let sinkEntered!: () => void;
    const sinkGate = new Promise<void>((resolve) => { releaseSink = resolve; });
    const sinkStarted = new Promise<void>((resolve) => { sinkEntered = resolve; });
    const handle = await client.startTurn(
      { threadId: 'thread-1' },
      controller.signal,
      async () => {
        sinkEntered();
        await sinkGate;
      },
    );
    const completion = handle.completion.catch((error: unknown) => error);
    fixture.stdout.write(`${JSON.stringify({ method: 'item/agentMessage/delta', params: {
      threadId: 'thread-1', turnId: 'turn-1', itemId: 'blocked-message', delta: 'blocked',
    } })}\n`);
    await sinkStarted;
    controller.abort(new Error('cancel while sink is blocked'));
    await vi.waitFor(() => expect(fixture.kill).toHaveBeenCalled(), { interval: 1 });
    expect(fixture.methods.filter((method) => method === 'turn/interrupt')).toHaveLength(1);
    fixture.exit();
    releaseSink();
    await expect(completion).resolves.toMatchObject({ code: 'timeout' });
    await client.shutdown();
  });

  it('aborts a pre-ACK sink without a fake interrupt turnId and owns grace cleanup', async () => {
    const fixture = scriptedProcess(undefined, undefined, true);
    const client = turnClient(fixture, { shutdownGraceMs: 50 });
    const controller = new AbortController();
    let releaseSink!: () => void;
    let sinkEntered!: () => void;
    const sinkGate = new Promise<void>((resolve) => { releaseSink = resolve; });
    const sinkStarted = new Promise<void>((resolve) => { sinkEntered = resolve; });
    await client.connect();
    const starting = client.startTurn(
      { threadId: 'thread-1' },
      controller.signal,
      async () => {
        sinkEntered();
        await sinkGate;
      },
    );
    void starting.catch(() => undefined);
    await waitForFrame(fixture, 'turn/start');
    fixture.stdout.write(`${JSON.stringify({ method: 'item/agentMessage/delta', params: {
      threadId: 'thread-1', turnId: 'pre-ack-turn', itemId: 'pre-ack-message', delta: 'early',
    } })}\n`);
    await sinkStarted;
    controller.abort(new Error('abort before turn ACK'));
    await expect(starting).rejects.toMatchObject({ code: 'aborted' });
    await expect(client.startTurn(
      { threadId: 'thread-1' },
      new AbortController().signal,
      async () => {},
    )).rejects.toMatchObject({ code: 'protocol' });
    expect(fixture.frames.filter((frame) => frame.method === 'turn/start')).toHaveLength(1);
    expect(fixture.frames.filter((frame) => frame.method === 'turn/interrupt')).toEqual([]);
    await vi.waitFor(() => expect(fixture.kill).toHaveBeenCalled(), { interval: 1 });
    fixture.exit();
    releaseSink();
    await vi.waitFor(() => expect(fixture.dispose).toHaveBeenCalledOnce(), { interval: 1 });
    expect(fixture.frames.filter((frame) => frame.method === 'turn/start')).toHaveLength(1);
    await client.shutdown();
  });
});

describe('Codex request and admission deadlines', () => {
  it('leaves a default-deadline RPC pending past 30 seconds without killing or duplicating an active turn', async () => {
    vi.useFakeTimers();
    const fixture = scriptedProcess(undefined, () => ({ turn: { id: 'turn-1' } }));
    const client = turnClient(fixture);
    try {
      await client.connect();
      const handle = await client.startTurn(
        { threadId: 'thread-1' },
        new AbortController().signal,
        async () => {},
      );
      const pending = client.request('vendor/slow', { request: 'one' });
      const frame = await waitForFrame(fixture, 'vendor/slow');
      await vi.advanceTimersByTimeAsync(30_001);
      expect(fixture.kill).not.toHaveBeenCalled();
      expect(client.status()).toMatchObject({ state: 'turning', turnId: 'turn-1' });
      await expect(client.startTurn(
        { threadId: 'thread-1' },
        new AbortController().signal,
        async () => {},
      )).rejects.toMatchObject({ code: 'closed' });
      respondToFrame(fixture, frame, { ok: true });
      await expect(pending).resolves.toEqual({ ok: true });
      completeTurn(fixture.stdout);
      await handle.completion;
    } finally {
      vi.useRealTimers();
      await client.shutdown();
    }
  });

  it('times out a default-deadline turn/start after 60 seconds when requestTimeoutMs is omitted', async () => {
    vi.useFakeTimers();
    const fixture = scriptedProcess();
    const client = turnClient(fixture);
    try {
      await client.connect();
      const starting = client.startTurn(
        { threadId: 'thread-1' },
        new AbortController().signal,
        async () => {},
      );
      void starting.catch(() => undefined);
      await waitForFrame(fixture, 'turn/start');
      await vi.advanceTimersByTimeAsync(60_001);
      await expect(starting).rejects.toMatchObject({ code: 'timeout' });
    } finally {
      vi.useRealTimers();
      await client.shutdown();
    }
  });

  it('keeps a timed-out RPC identity for its late response and admits the next RPC', async () => {
    vi.useFakeTimers();
    const fixture = scriptedProcess();
    const client = turnClient(fixture, { requestTimeoutMs: 10 });
    try {
      await client.connect();
      const timedOut = client.request('vendor/slow', { request: 'late' });
      void timedOut.catch(() => undefined);
      const lateFrame = await waitForFrame(fixture, 'vendor/slow');
      await vi.advanceTimersByTimeAsync(11);
      await expect(timedOut).rejects.toMatchObject({ code: 'timeout' });
      expect(client.status().state).toBe('ready');
      respondToFrame(fixture, lateFrame, { late: true });
      const next = client.request('vendor/next', { request: 'normal' });
      const nextFrame = await waitForFrame(fixture, 'vendor/next');
      respondToFrame(fixture, nextFrame, { next: true });
      await expect(next).resolves.toEqual({ next: true });
      expect(fixture.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await client.shutdown();
    }
  });

  it('reports no delivery attempt when turn/start fails before writing', async () => {
    const fixture = scriptedProcess();
    const client = turnClient(fixture);
    const delivery = vi.fn();
    try {
      await client.connect();
      const signal = new AbortController();
      signal.abort();
      await expect(client.startTurn({ threadId: 'thread-1' }, signal.signal, () => {}, delivery)).rejects.toBeDefined();
      await expect(client.startTurn({ threadId: undefined }, new AbortController().signal, () => {}, delivery)).rejects.toMatchObject({ code: 'protocol' });
      expect(delivery).not.toHaveBeenCalled();
      expect(fixture.methods).not.toContain('turn/start');
    } finally { await client.shutdown(); }
  });

  it('does not duplicate a timed-out turn/start and associates its late ACK with the original turn', async () => {
    vi.useFakeTimers();
    const fixture = scriptedProcess();
    const client = turnClient(fixture, { requestTimeoutMs: 10 });
    const events: NormalizedExecutorEvent[] = [];
    const delivery = vi.fn();
    try {
      await client.connect();
      const starting = client.startTurn(
        { threadId: 'thread-1' },
        new AbortController().signal,
        (event) => { events.push(event); },
        delivery,
      );
      void starting.catch(() => undefined);
      const firstFrame = await waitForFrame(fixture, 'turn/start');
      expect(delivery).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(11);
      await expect(starting).rejects.toMatchObject({ code: 'timeout' });
      await expect(client.startTurn(
        { threadId: 'thread-1' },
        new AbortController().signal,
        async () => {},
      )).rejects.toMatchObject({ code: 'protocol' });
      expect(fixture.frames.filter((frame) => frame.method === 'turn/start')).toHaveLength(1);
      respondToFrame(fixture, firstFrame, { turn: { id: 'late-turn' } });
      await vi.waitFor(() => expect(client.status().turnId).toBe('late-turn'));
      fixture.stdout.write(`${JSON.stringify({ method: 'item/agentMessage/delta', params: {
        threadId: 'thread-1', turnId: 'late-turn', itemId: 'late-message', delta: 'late',
      } })}\n`);
      completeTurn(fixture.stdout, 'late-turn');
      await vi.waitFor(() => expect(client.status().state).toBe('ready'));
      expect(events).toEqual([{
        type: 'message.delta', role: 'assistant', messageId: 'late-message',
        content: { type: 'text', text: 'late' },
      }]);
      expect(fixture.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await client.shutdown();
    }
  });

  it('preserves vendor error code and data while keeping the transport usable', async () => {
    const fixture = scriptedProcess();
    const client = turnClient(fixture);
    await client.connect();
    const failed = client.request('vendor/error', { input: true });
    const failedFrame = await waitForFrame(fixture, 'vendor/error');
    fixture.stdout.write(`${JSON.stringify({
      id: failedFrame.id,
      error: { code: -32017, message: 'vendor rejected input', data: { vendor: 'fixture', retryable: false } },
    })}\n`);
    await expect(failed).rejects.toBeInstanceOf(CodexRemoteError);
    await expect(failed).rejects.toMatchObject({
      code: 'remote', remoteCode: -32017, data: { vendor: 'fixture', retryable: false },
    });
    const next = client.request('vendor/next', {});
    const nextFrame = await waitForFrame(fixture, 'vendor/next');
    respondToFrame(fixture, nextFrame, { ok: true });
    await expect(next).resolves.toEqual({ ok: true });
    expect(fixture.kill).not.toHaveBeenCalled();
    await client.shutdown();
  });

  it('continues through 101 pages and 10,100 models without page/model caps or process kill', async () => {
    const fixture = scriptedProcess(undefined, undefined, false, {
      modelPage: (_frame, page) => ({
        data: Array.from({ length: 100 }, (_, index) => ({ id: `model-${page}-${index}` })),
        nextCursor: page < 101 ? `cursor-${page}` : null,
      }),
    });
    const client = turnClient(fixture);
    await client.connect();
    const result = await client.listModels();
    expect(result.data).toHaveLength(10_100);
    expect(fixture.methods.filter((method) => method === 'model/list')).toHaveLength(101);
    expect(fixture.kill).not.toHaveBeenCalled();
    expect(client.status().state).toBe('ready');
    await client.shutdown();
  });

  it('allows model pagination cancellation without killing the process', async () => {
    const fixture = scriptedProcess(undefined, undefined, false, { modelPage: () => undefined });
    const client = turnClient(fixture);
    await client.connect();
    const controller = new AbortController();
    const listing = client.listModels(controller.signal);
    await waitForFrame(fixture, 'model/list');
    controller.abort(new Error('stop listing'));
    await expect(listing).rejects.toMatchObject({ code: 'aborted' });
    expect(fixture.kill).not.toHaveBeenCalled();
    expect(client.status().state).toBe('ready');
    await client.shutdown();
  });
});

function turnClient(
  fixture: ReturnType<typeof scriptedProcess>,
  descriptor: Partial<CodexProcessDescriptor> = {},
): CodexAppServerClient {
  return new CodexAppServerClient({ spawn: async () => fixture.process }, {
    id: 'fixture', command: 'fixture', shutdownGraceMs: 5, ...descriptor,
  });
}

function completeTurn(stdout: PassThrough, turnId = 'turn-1', status = 'completed'): void {
  stdout.write(`${JSON.stringify({ method: 'turn/completed', params: {
    threadId: 'thread-1', turn: { id: turnId, status },
  } })}\n`);
}

async function waitForFrame(
  fixture: ReturnType<typeof scriptedProcess>,
  method: string,
  occurrence = 1,
): Promise<ScriptedFrame> {
  await vi.waitFor(() => {
    expect(fixture.frames.filter((frame) => frame.method === method).length).toBeGreaterThanOrEqual(occurrence);
  });
  const frame = fixture.frames.filter((candidate) => candidate.method === method)[occurrence - 1];
  if (frame === undefined || frame.id === undefined) throw new Error(`missing ${method} frame`);
  return frame;
}

function respondToFrame(fixture: ReturnType<typeof scriptedProcess>, frame: ScriptedFrame, result: unknown): void {
  if (frame.id === undefined) throw new Error('cannot respond to a frame without an id');
  fixture.stdout.write(`${JSON.stringify({ id: frame.id, result })}\n`);
}

describe('Codex turn settlement', () => {
  it('settles a normal completion once and admits the next turn', async () => {
    const fixture = scriptedProcess(undefined, (index) => ({ turn: { id: `turn-${index}` } }));
    const client = turnClient(fixture);
    await client.connect();
    const first = await client.startTurn(
      { threadId: 'thread-1' },
      new AbortController().signal,
      async () => {},
    );
    completeTurn(fixture.stdout);
    completeTurn(fixture.stdout);
    await expect(first.completion).resolves.toMatchObject({ status: 'completed' });
    expect(client.status()).toMatchObject({ state: 'ready', turnId: undefined, threadId: undefined });
    expect(await first.cancel()).toBe(false);
    const second = await client.startTurn(
      { threadId: 'thread-1' },
      new AbortController().signal,
      async () => {},
    );
    completeTurn(fixture.stdout, 'turn-2');
    await second.completion;
    await client.shutdown();
    expect(fixture.dispose).toHaveBeenCalledOnce();
  });

  it('ignores notifications from a different Codex thread', async () => {
    const fixture = scriptedProcess(undefined, () => ({ turn: { id: 'turn-1' } }));
    const client = turnClient(fixture);
    await client.connect();
    const events: NormalizedExecutorEvent[] = [];
    const handle = await client.startTurn(
      { threadId: 'thread-1' },
      new AbortController().signal,
      (event) => { events.push(event); },
    );
    fixture.stdout.write(`${JSON.stringify({ method: 'item/agentMessage/delta', params: {
      threadId: 'other-thread', turnId: 'other-turn', itemId: 'other-message', delta: 'wrong',
    } })}\n`);
    fixture.stdout.write(`${JSON.stringify({ method: 'item/agentMessage/delta', params: {
      threadId: 'thread-1', turnId: 'turn-1', itemId: 'message-1', delta: 'right',
    } })}\n`);
    completeTurn(fixture.stdout);
    await handle.completion;
    expect(events).toEqual([{
      type: 'message.delta', role: 'assistant', messageId: 'message-1',
      content: { type: 'text', text: 'right' },
    }]);
    await client.shutdown();
  });

  it('accumulates usage within a turn without charging prior turns', async () => {
    const fixture = scriptedProcess(undefined, () => ({ turn: { id: 'turn-1' } }));
    const client = turnClient(fixture);
    await client.connect();
    const handle = await client.startTurn(
      { threadId: 'thread-1' },
      new AbortController().signal,
      async () => {},
    );
    const usage = (inputTokens: number, outputTokens: number) => ({ inputTokens, cachedInputTokens: 0, outputTokens, totalTokens: inputTokens + outputTokens });
    for (const [last, total] of [[usage(10, 2), usage(110, 22)], [usage(20, 3), usage(130, 25)]]) {
      fixture.stdout.write(`${JSON.stringify({ method: 'thread/tokenUsage/updated', params: {
        threadId: 'thread-1', tokenUsage: { last, total, modelContextWindow: 200000 },
      } })}\n`);
    }
    completeTurn(fixture.stdout);
    await expect(handle.completion).resolves.toMatchObject({ usage: {
      inputTokens: 30, cachedInputTokens: 0, outputTokens: 5, contextWindow: 200000,
    } });
    await client.shutdown();
  });

  it.each([false, true])('requires failed completion after a non-retry error, willRetry=%s', async (willRetry) => {
    const fixture = scriptedProcess(undefined, () => ({ turn: { id: 'turn-1' } }));
    const client = turnClient(fixture);
    await client.connect();
    const handle = await client.startTurn(
      { threadId: 'thread-1' },
      new AbortController().signal,
      async () => {},
    );
    fixture.stdout.write(`${JSON.stringify({ method: 'error', params: {
      threadId: 'thread-1', turnId: 'turn-1', error: { message: 'provider failed' }, willRetry,
    } })}\n`);
    completeTurn(fixture.stdout);
    await expect(handle.completion).resolves.toMatchObject({ status: willRetry ? 'completed' : 'failed' });
    await client.shutdown();
  });

  it('sends one interrupt during repeated active shutdown and settles after process exit', async () => {
    const fixture = scriptedProcess(undefined, () => ({ turn: { id: 'turn-1' } }), true);
    const client = turnClient(fixture);
    await client.connect();
    const handle = await client.startTurn(
      { threadId: 'thread-1' },
      new AbortController().signal,
      async () => {},
    );
    const completion = handle.completion.catch((error: unknown) => error);
    let settled = false;
    void completion.then(() => { settled = true; });
    const shutdown = client.shutdown();
    const repeated = client.shutdown();
    expect(repeated).toBe(shutdown);
    await vi.waitFor(() => expect(fixture.kill).toHaveBeenCalled(), { interval: 1 });
    expect(settled).toBe(false);
    expect(fixture.methods.filter((method) => method === 'turn/interrupt')).toHaveLength(1);
    fixture.exit();
    await shutdown;
    expect(await completion).toMatchObject({ code: 'closed' });
    expect(client.status()).toMatchObject({ state: 'closed', turnId: undefined, threadId: undefined, pid: undefined });
    expect(fixture.dispose).toHaveBeenCalledOnce();
  });

  it('bounds abort ACK without terminal and deduplicates direct cancel', async () => {
    const fixture = scriptedProcess(undefined, () => ({ turn: { id: 'turn-1' } }), true);
    const client = turnClient(fixture);
    await client.connect();
    const signal = new AbortController();
    const handle = await client.startTurn(
      { threadId: 'thread-1' },
      signal.signal,
      async () => {},
    );
    const completion = handle.completion.catch((error: unknown) => error);
    let settled = false;
    void completion.then(() => { settled = true; });
    signal.abort(new Error('cancelled'));
    expect(await handle.cancel()).toBe(true);
    expect(await handle.cancel()).toBe(true);
    await vi.waitFor(() => expect(fixture.kill).toHaveBeenCalled(), { interval: 1 });
    expect(settled).toBe(false);
    expect(fixture.methods.filter((method) => method === 'turn/interrupt')).toHaveLength(1);
    fixture.exit();
    expect(await completion).toMatchObject({ code: 'timeout' });
    expect(client.status()).toMatchObject({ state: 'broken', turnId: undefined });
    await client.shutdown();
    expect(fixture.dispose).toHaveBeenCalledOnce();
  });

  it('accepts interrupted terminal before grace and keeps the connection reusable', async () => {
    const fixture = scriptedProcess(undefined, (index) => ({ turn: { id: `turn-${index}` } }));
    const client = turnClient(fixture);
    await client.connect();
    const handle = await client.startTurn(
      { threadId: 'thread-1' },
      new AbortController().signal,
      async () => {},
    );
    await handle.cancel();
    completeTurn(fixture.stdout, 'turn-1', 'interrupted');
    await expect(handle.completion).resolves.toMatchObject({ status: 'interrupted' });
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(client.status().state).toBe('ready');
    const second = await client.startTurn(
      { threadId: 'thread-1' },
      new AbortController().signal,
      async () => {},
    );
    completeTurn(fixture.stdout, 'turn-2');
    await second.completion;
    await client.shutdown();
  });

  it.each(['eof', 'exit'] as const)('settles an active turn on unexpected %s', async (kind) => {
    const fixture = scriptedProcess(undefined, () => ({ turn: { id: 'turn-1' } }));
    const client = turnClient(fixture);
    await client.connect();
    const handle = await client.startTurn(
      { threadId: 'thread-1' },
      new AbortController().signal,
      async () => {},
    );
    const completion = handle.completion.catch((error: unknown) => error);
    if (kind === 'eof') fixture.stdout.end();
    else fixture.exit();
    expect(await completion).toMatchObject({ code: 'closed' });
    expect(fixture.dispose).toHaveBeenCalledOnce();
    await client.shutdown();
  });

  it('attaches the sink before a malformed start ACK and clears turn admission', async () => {
    const fixture = scriptedProcess(undefined, (index) => {
      if (index === 1) {
        fixture.stdout.write(`${JSON.stringify({ method: 'item/agentMessage/delta', params: {
          itemId: 'early-message', delta: 'EARLY',
        } })}\n`);
        return { turn: {} };
      }
      return { turn: { id: 'turn-2' } };
    });
    const client = turnClient(fixture);
    await client.connect();
    const events: NormalizedExecutorEvent[] = [];
    await expect(client.startTurn(
      { threadId: 'thread-1' },
      new AbortController().signal,
      (event) => { events.push(event); },
    )).rejects.toMatchObject({ code: 'protocol' });
    expect(events).toEqual([{
      type: 'message.delta', role: 'assistant', messageId: 'early-message',
      content: { type: 'text', text: 'EARLY' },
    }]);
    expect(client.status().state).toBe('ready');
    const handle = await client.startTurn(
      { threadId: 'thread-1' },
      new AbortController().signal,
      async () => {},
    );
    expect(fixture.methods.filter((method) => method === 'turn/start')).toHaveLength(2);
    completeTurn(fixture.stdout, 'turn-2');
    await handle.completion;
    await client.shutdown();
  });

  it.each([null, {}, { turn: {} }, { turn: { id: 1 } }])('clears malformed turn/start admission for %j', async (malformed) => {
    const fixture = scriptedProcess(undefined, (index) => index === 1 ? malformed : { turn: { id: 'turn-2' } });
    const client = turnClient(fixture);
    await client.connect();
    await expect(client.startTurn(
      { threadId: 'thread-1' },
      new AbortController().signal,
      async () => {},
    )).rejects.toMatchObject({ code: 'protocol' });
    expect(client.status().state).toBe('ready');
    const handle = await client.startTurn(
      { threadId: 'thread-1' },
      new AbortController().signal,
      async () => {},
    );
    expect(fixture.methods.filter((method) => method === 'turn/start')).toHaveLength(2);
    completeTurn(fixture.stdout, 'turn-2');
    await handle.completion;
    await client.shutdown();
  });
});

describe('Codex thread history pagination and rate limit tracking', () => {
  it('reads paginated thread history via thread/items/list and guards against repeated cursors', async () => {
    const fixture = scriptedProcess();
    const client = turnClient(fixture);
    await client.connect();

    const firstPromise = client.readThreadHistoryPage({ threadId: 'thread-hist', limit: 2 });
    const modeFrame = await waitForFrame(fixture, 'thread/read');
    expect(modeFrame.params).toEqual({ threadId: 'thread-hist', includeTurns: false });
    respondToFrame(fixture, modeFrame, { thread: { id: 'thread-hist', historyMode: 'paginated' } });

    const page1Frame = await waitForFrame(fixture, 'thread/items/list', 1);
    expect(page1Frame.params).toEqual({
      threadId: 'thread-hist',
      limit: 2,
      sortDirection: 'asc',
      cursor: undefined,
    });
    respondToFrame(fixture, page1Frame, {
      data: [
        { turnId: 't-1', item: { id: 'i-1', type: 'userMessage' }, startedAtMs: 10, completedAtMs: 11 },
        { turnId: 't-1', item: { id: 'i-2', type: 'agentMessage' }, startedAtMs: 12, completedAtMs: 15 },
      ],
      nextCursor: 'cur-2',
    });

    const page1 = await firstPromise;
    expect(page1).toEqual({
      mode: 'paginated',
      data: [
        { turnId: 't-1', item: { id: 'i-1', type: 'userMessage' }, startedAt: 10, completedAt: 11 },
        { turnId: 't-1', item: { id: 'i-2', type: 'agentMessage' }, startedAt: 12, completedAt: 15 },
      ],
      nextCursor: 'cur-2',
    });

    const dupPromise = client.readThreadHistoryPage({
      threadId: 'thread-hist',
      limit: 2,
      cursor: 'cur-2',
      mode: 'paginated',
    });
    const page2Frame = await waitForFrame(fixture, 'thread/items/list', 2);
    respondToFrame(fixture, page2Frame, { data: [], nextCursor: 'cur-2' });
    await expect(dupPromise).rejects.toMatchObject({ code: 'protocol' });

    await client.shutdown();
  });

  it('falls back to legacy thread/read turn flattening with local offset cursors when historyMode is absent', async () => {
    const fixture = scriptedProcess();
    const client = turnClient(fixture);
    await client.connect();

    const genPromise = (async () => {
      const rows = [];
      for await (const row of client.readThreadHistory('thread-legacy')) {
        rows.push(row);
      }
      return rows;
    })();

    const modeFrame = await waitForFrame(fixture, 'thread/read', 1);
    respondToFrame(fixture, modeFrame, { thread: { id: 'thread-legacy' } });

    const readFrame = await waitForFrame(fixture, 'thread/read', 2);
    expect(readFrame.params).toEqual({ threadId: 'thread-legacy', includeTurns: true });
    respondToFrame(fixture, readFrame, {
      thread: {
        id: 'thread-legacy',
        turns: [
          { id: 'turn-a', startedAt: 1, completedAt: 2, items: [{ id: 'a1' }, { id: 'a2' }] },
          { id: 'turn-b', startedAt: 3, completedAt: 4, items: [{ id: 'b1' }] },
        ],
      },
    });

    await expect(genPromise).resolves.toEqual([
      { turnId: 'turn-a', item: { id: 'a1' }, startedAt: 1, completedAt: 2 },
      { turnId: 'turn-a', item: { id: 'a2' }, startedAt: 1, completedAt: 2 },
      { turnId: 'turn-b', item: { id: 'b1' }, startedAt: 3, completedAt: 4 },
    ]);

    await client.shutdown();
  });

  it('merges session rateLimits notifications into failed turn outcome usageLimit resetAt', async () => {
    const fixture = scriptedProcess(undefined, () => ({ turn: { id: 'turn-1' } }));
    const client = turnClient(fixture);
    await client.connect();

    fixture.stdout.write(`${JSON.stringify({
      method: 'account/rateLimits/updated',
      params: {
        rateLimits: {
          limitId: 'codex',
          primary: { usedPercent: 100, resetsAt: 1_850_000_000 },
        },
      },
    })}\n`);

    const handle = await client.startTurn(
      { threadId: 'thread-1' },
      new AbortController().signal,
      async () => {},
    );
    fixture.stdout.write(`${JSON.stringify({
      method: 'turn/completed',
      params: {
        threadId: 'thread-1',
        turn: {
          id: 'turn-1',
          status: 'failed',
          error: { message: 'Usage limit exceeded', codexErrorInfo: 'usageLimitExceeded' },
        },
      },
    })}\n`);

    const completion = await handle.completion;
    expect(completion.outcome?.usageLimit).toMatchObject({
      code: 'usageLimitExceeded',
      httpStatusCode: 429,
      resetAt: new Date(1_850_000_000 * 1000).toISOString(),
      resetAtMs: 1_850_000_000 * 1000,
    });
    expect(client.rateLimits()?.primary?.resetsAt).toBe(1_850_000_000);
    await client.shutdown();
  });

  it.each([
    ['newline', true],
    ['EOF', false],
  ] as const)('rejects a multi-chunk error-first oversized RPC response at %s and preserves other pending RPCs', async (_ending, newlineTerminated) => {
    const fixture = scriptedProcess(undefined, undefined, false, { highWaterMark: 1024 });
    const client = turnClient(fixture, { maxLineBytes: 1024 });
    await client.connect();

    const oversized = client.request('thread/items/list', { threadId: 'thread-huge' }).catch((error: unknown) => error);
    const concurrent = client.request('vendor/concurrent', { limit: 1 });
    const oversizedFrame = await waitForFrame(fixture, 'thread/items/list');
    const concurrentFrame = await waitForFrame(fixture, 'vendor/concurrent');
    const oversizedResponse = JSON.stringify({
      error: { code: -32000, message: 'Codex response exceeded the line limit', data: { detail: 'x'.repeat(16 * 1024) } },
      id: oversizedFrame.id,
    });
    const concurrentResponse = JSON.stringify({ id: concurrentFrame.id, result: { ok: true } });
    const wire = newlineTerminated
      ? `${oversizedResponse}\n${concurrentResponse}\n`
      : `${concurrentResponse}\n${oversizedResponse}`;
    const encoded = Buffer.from(wire, 'utf8');
    for (let offset = 0; offset < encoded.length; offset += 257) {
      if (!fixture.stdout.write(encoded.subarray(offset, Math.min(offset + 257, encoded.length)))) {
        await new Promise<void>((resolve) => fixture.stdout.once('drain', resolve));
      }
    }
    if (!newlineTerminated) fixture.stdout.end();

    await expect(oversized).resolves.toMatchObject({
      code: 'response_too_large',
      data: { method: 'thread/items/list', limitBytes: 1024 },
    });
    await expect(concurrent).resolves.toEqual({ ok: true });
    if (newlineTerminated) {
      expect(client.status().state).toBe('ready');
      expect(fixture.kill).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(client.status().state).toBe('broken'));
    }
    await client.shutdown();
  });

  it('rejects only the oversized RPC response past the 128 MiB line cap while keeping the session and subprocess alive', async () => {
    const fixture = scriptedProcess();
    const client = turnClient(fixture);
    await client.connect();

    const oversized = client.request('thread/items/list', { threadId: 'thread-huge' }).catch((error: unknown) => error);
    const concurrent = client.request('vendor/concurrent', { limit: 1 });
    const oversizedFrame = await waitForFrame(fixture, 'thread/items/list');
    const concurrentFrame = await waitForFrame(fixture, 'vendor/concurrent');

    const chunk = Buffer.alloc(1024 * 1024, 'x');
    fixture.stdout.write(`{"id":${JSON.stringify(oversizedFrame.id)},"result":"`);
    for (let index = 0; index < 129; index += 1) {
      if (!fixture.stdout.write(chunk)) {
        await new Promise<void>((resolve) => fixture.stdout.once('drain', resolve));
      }
    }
    fixture.stdout.write(`"}\n${JSON.stringify({ id: concurrentFrame.id, result: { data: [{ id: 'model-ok' }], nextCursor: null } })}\n`);

    const failure = await oversized;
    expect(failure).toBeInstanceOf(CodexClientError);
    expect(failure).toMatchObject({
      code: 'response_too_large',
      data: {
        method: 'thread/items/list',
        limitBytes: CODEX_PROVIDER_LINE_BYTES,
      },
    });
    await expect(concurrent).resolves.toEqual({ data: [{ id: 'model-ok' }], nextCursor: null });
    expect(client.status().state).toBe('ready');
    expect(fixture.kill).not.toHaveBeenCalled();
    expect(fixture.dispose).not.toHaveBeenCalled();

    const followUp = client.request('vendor/alive', {});
    const followUpFrame = await waitForFrame(fixture, 'vendor/alive');
    respondToFrame(fixture, followUpFrame, { alive: true });
    await expect(followUp).resolves.toEqual({ alive: true });
    await client.shutdown();
  });

  it('drains oversized notifications and requests without rejecting unrelated RPCs', async () => {
    const fixture = scriptedProcess();
    const client = turnClient(fixture, { maxLineBytes: 1024 });
    await client.connect();

    const pending = client.request('vendor/pending', {});
    const { id } = await waitForFrame(fixture, 'vendor/pending');
    fixture.stdout.write(`{"method":"item/completed","params":"${'é'.repeat(550)}"}\n`);
    fixture.stdout.write(`{"method":"vendor/ask","params":"${'y'.repeat(1200)}","id":${JSON.stringify(id)}}\n`);
    fixture.stdout.write(`${JSON.stringify({ id, result: 'ok' })}\n`);

    await expect(pending).resolves.toBe('ok');
    expect(client.status().state).toBe('ready');
    expect(fixture.kill).not.toHaveBeenCalled();
    await client.shutdown();
  });

  it('forks and rolls back threads via typed thread/fork and thread/rollback RPCs', async () => {
    const fixture = scriptedProcess();
    const client = turnClient(fixture);
    await client.connect();

    const forking = client.forkThread({
      threadId: 'thread-src',
      beforeTurnId: 'turn-2',
      cwd: '/workspace',
      model: 'gpt-5-codex',
      excludeTurns: true,
      persistExtendedHistory: true,
    });
    const forkFrame = await waitForFrame(fixture, 'thread/fork');
    expect(forkFrame.params).toEqual({
      threadId: 'thread-src',
      beforeTurnId: 'turn-2',
      cwd: '/workspace',
      model: 'gpt-5-codex',
      excludeTurns: true,
      persistExtendedHistory: true,
    });
    respondToFrame(fixture, forkFrame, {
      thread: { id: 'thread-forked', forkedFromId: 'thread-src' },
      model: 'gpt-5-codex',
      modelProvider: 'openai',
      cwd: '/workspace',
      approvalPolicy: 'on-request',
      sandbox: { type: 'workspaceWrite' },
    });
    await expect(forking).resolves.toMatchObject({
      thread: { id: 'thread-forked', forkedFromId: 'thread-src' },
      model: 'gpt-5-codex',
      modelProvider: 'openai',
      approvalPolicy: 'on-request',
      sandbox: { type: 'workspaceWrite' },
    });

    const rollingBack = client.rollbackThread({ threadId: 'thread-forked', numTurns: 2 });
    const rollbackFrame = await waitForFrame(fixture, 'thread/rollback');
    expect(rollbackFrame.params).toEqual({ threadId: 'thread-forked', numTurns: 2 });
    respondToFrame(fixture, rollbackFrame, {
      thread: { id: 'thread-forked', turns: [{ id: 'turn-1' }] },
    });
    await expect(rollingBack).resolves.toEqual({
      thread: { id: 'thread-forked', turns: [{ id: 'turn-1' }] },
    });

    await client.shutdown();
  });

  it('reports onDeliveryAttempt only when written and delivers correlated late onSettled after request timeout', async () => {
    const fixture = scriptedProcess();
    const client = turnClient(fixture, { requestTimeoutMs: 25 });
    await client.connect();

    const preAborted = new AbortController();
    preAborted.abort(new Error('already aborted'));
    const preAttempt = vi.fn();
    const preSettled = vi.fn();
    await expect(client.request('turn/steer', { threadId: 'thread-1' }, preAborted.signal, {
      onDeliveryAttempt: preAttempt,
      onSettled: preSettled,
    })).rejects.toThrow();
    expect(preAttempt).not.toHaveBeenCalled();
    expect(preSettled).not.toHaveBeenCalled();

    const onDeliveryAttempt = vi.fn();
    const settledOutcomes: Array<{ ok: true; value: unknown } | { ok: false; error: unknown }> = [];
    const timedOut = client.request('turn/steer', { threadId: 'thread-1', expectedTurnId: 'turn-1' }, undefined, {
      onDeliveryAttempt,
      onSettled: (outcome) => { settledOutcomes.push(outcome); },
    }).catch((error: unknown) => error);
    const frame = await waitForFrame(fixture, 'turn/steer');
    expect(onDeliveryAttempt).toHaveBeenCalledOnce();
    await expect(timedOut).resolves.toMatchObject({ code: 'timeout' });
    expect(settledOutcomes).toEqual([]);

    respondToFrame(fixture, frame, { turnId: 'turn-1' });
    await vi.waitFor(() => expect(settledOutcomes).toEqual([{ ok: true, value: { turnId: 'turn-1' } }]));

    const lateErrorOutcomes: Array<{ ok: true; value: unknown } | { ok: false; error: unknown }> = [];
    const timedOutErr = client.request('turn/steer', { threadId: 'thread-1', expectedTurnId: 'turn-2' }, undefined, {
      onSettled: (outcome) => { lateErrorOutcomes.push(outcome); },
    }).catch((error: unknown) => error);
    const errFrame = await waitForFrame(fixture, 'turn/steer', 2);
    await expect(timedOutErr).resolves.toMatchObject({ code: 'timeout' });
    fixture.stdout.write(`${JSON.stringify({ id: errFrame.id, error: { code: -32602, message: 'invalid expectedTurnId' } })}\n`);
    await vi.waitFor(() => expect(lateErrorOutcomes).toHaveLength(1));
    expect(lateErrorOutcomes[0]).toMatchObject({ ok: false, error: { code: 'remote', remoteCode: -32602 } });

    await client.shutdown();
  });
});
