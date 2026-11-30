import { APIProviderRateLimitError, Error2, ErrorCodes } from '@kiki/agent-core-v2';
import { ErrorCode } from '@kiki/protocol';
import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';

import { mapError } from '../src/transport/errors';
import { installErrorHandler } from '../src/error-handler';

describe('/api/debug transport mapError', () => {
  it.each([
    [ErrorCodes.OS_FS_NOT_FOUND, ErrorCode.FS_PATH_NOT_FOUND],
    [ErrorCodes.OS_FS_NOT_DIRECTORY, ErrorCode.FS_PATH_NOT_FOUND],
    [ErrorCodes.OS_FS_IS_DIRECTORY, ErrorCode.FS_IS_DIRECTORY],
    [ErrorCodes.OS_FS_ALREADY_EXISTS, ErrorCode.FS_ALREADY_EXISTS],
    [ErrorCodes.OS_FS_PERMISSION_DENIED, ErrorCode.FS_PERMISSION_DENIED],
    [ErrorCodes.STORAGE_IO_FAILED, ErrorCode.PERSISTENCE_FAILURE],
    [ErrorCodes.STORAGE_LOCKED, ErrorCode.SESSION_LOCKED],
    [ErrorCodes.CONFIG_INVALID, ErrorCode.VALIDATION_FAILED],
    [ErrorCodes.GOAL_UNSUPPORTED_AGENT, ErrorCode.GOAL_UNSUPPORTED_AGENT],
    [ErrorCodes.PROMPT_ID_CONFLICT, ErrorCode.PROMPT_ID_CONFLICT],
    [ErrorCodes.WORK_ADMISSION_FENCED, ErrorCode.WORK_ADMISSION_FENCED],
  ])('maps domain code %s to its wire equivalent', (code, wire) => {
    const env = mapError(new Error2(code, 'boom'), 'req-1');
    expect(env.code).toBe(wire);
  });

  it('preserves dispatch capacity rejection details across transport', () => {
    const details = { layer: 'tree', current: 2, limit: 2, owner: 'main' };
    const env = mapError(
      new Error2(ErrorCodes.DISPATCH_LIMIT_EXCEEDED, 'capacity exhausted', { details }),
      'req-capacity',
    );
    expect(env).toMatchObject({
      code: 42904,
      msg: 'capacity exhausted',
      request_id: 'req-capacity',
      details,
    });
  });

  it('falls back to INTERNAL_ERROR for coded errors without a wire equivalent', () => {
    const env = mapError(new Error2(ErrorCodes.OS_FS_UNKNOWN, 'boom'), 'req-1');
    expect(env.code).toBe(ErrorCode.INTERNAL_ERROR);
  });
});

describe('installErrorHandler (catch-all)', () => {
  function run(err: unknown): { code: number; msg: string; details?: unknown } {
    let installed: unknown;
    installErrorHandler({
      setErrorHandler: (h) => {
        installed = h;
        return undefined;
      },
    });
    const handler = installed as (
      e: unknown,
      req: { id: string; log: { error: () => void } },
      reply: { status: (code: number) => { send: (p: unknown) => void } },
    ) => void;
    let payload: { code: number; msg: string } | undefined;
    const reply = {
      type: () => reply,
      serializer: () => reply,
      removeHeader: () => reply,
      status: () => reply,
      send: (p: unknown) => void (payload = p as typeof payload),
    };
    handler(err, { id: 'req-1', log: { error: () => {} } }, reply);
    return payload!;
  }

  it('maps an escaped config.invalid to VALIDATION_FAILED', () => {
    const env = run(new Error2(ErrorCodes.CONFIG_INVALID, 'broken pool'));
    expect(env.code).toBe(ErrorCode.VALIDATION_FAILED);
    expect(env.msg).toContain('broken pool');
  });

  it('maps an escaped storage.locked to SESSION_LOCKED', () => {
    const env = run(new Error2(ErrorCodes.STORAGE_LOCKED, 'held by pid 1234'));
    expect(env.code).toBe(ErrorCode.SESSION_LOCKED);
    expect(env.msg).toContain('held by pid 1234');
  });

  it('maps an escaped work.admission_fenced to WORK_ADMISSION_FENCED with details', () => {
    const env = run(new Error2(ErrorCodes.WORK_ADMISSION_FENCED, 'fenced for switch', { details: { operationId: 'op-1' } }));
    expect(env.code).toBe(ErrorCode.WORK_ADMISSION_FENCED);
    expect(env.details).toEqual({ operationId: 'op-1' });
  });

  it('replaces binary response framing and its success serializer when sending an error', async () => {
    const app = Fastify();
    installErrorHandler(app);
    app.addHook('onSend', async (_req, _reply, payload) => payload);
    app.get('/media', { schema: { response: { 200: { type: 'string', format: 'binary' } } } }, async (_req, reply) => {
      reply.type('image/png').header('content-length', 100).header('content-range', 'bytes 0-99/100').header('content-disposition', 'inline');
      throw new Error('preview failed');
    });
    app.get('/healthy', async () => ({ alive: true }));
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const { port } = app.server.address() as { port: number };
      const response = await fetch(`http://127.0.0.1:${port}/media`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(response.headers.get('content-range')).toBeNull();
      expect(response.headers.get('content-disposition')).toBeNull();
      expect(await response.json()).toMatchObject({ code: 50001, msg: 'preview failed', data: null });
      expect(await (await fetch(`http://127.0.0.1:${port}/healthy`)).json()).toEqual({ alive: true });
    } finally { await app.close(); }
  });

  it('does not report a client disconnect abort as an unhandled error', async () => {
    const lines: { level: number; msg: string; error_type?: unknown }[] = [];
    const app = Fastify({ logger: { level: 'debug', stream: { write: (line: string) => void lines.push(JSON.parse(line)) } } });
    installErrorHandler(app);
    app.get('/slow', async (_req, reply) => {
      const disconnect = new AbortController();
      reply.raw.once('close', () => { if (!reply.raw.writableFinished) disconnect.abort(); });
      await new Promise((_resolve, reject) => disconnect.signal.addEventListener('abort', () => reject(disconnect.signal.reason)));
    });
    app.get('/broken', async () => { throw new DOMException('upstream gave up', 'AbortError'); });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const { port } = app.server.address() as { port: number };
      const client = new AbortController();
      const pending = fetch(`http://127.0.0.1:${port}/slow`, { signal: client.signal }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 50));
      client.abort();
      await pending;
      await expect.poll(() => lines.some((line) => line.msg === 'request aborted by client' || line.msg === 'unhandled error')).toBe(true);
      expect(lines.filter((line) => line.msg === 'unhandled error')).toEqual([]);
      expect(lines.some((line) => line.msg === 'request aborted by client')).toBe(true);
      expect(await (await fetch(`http://127.0.0.1:${port}/broken`)).json()).toMatchObject({ code: ErrorCode.INTERNAL_ERROR });
      expect(lines.filter((line) => line.msg === 'unhandled error')).toHaveLength(1);
    } finally { await app.close(); }
  });

  it('keeps unknown exceptions at INTERNAL_ERROR', () => {
    expect(run(new Error('boom')).code).toBe(ErrorCode.INTERNAL_ERROR);
  });

  it('forwards the stable provider error kind an escaped provider failure carries', () => {
    const env = run(new APIProviderRateLimitError('Too many requests', 'req-upstream'));
    expect(env.code).toBe(ErrorCode.INTERNAL_ERROR);
    expect(env.msg).toContain('Too many requests');
    expect(env.details).toEqual({ error_kind: 'rate_limit' });
  });

  it('forwards no details for a coded error without a provider kind', () => {
    const env = run(new Error2(ErrorCodes.OS_FS_UNKNOWN, 'boom', { details: { path: '/tmp/x' } }));
    expect(env.code).toBe(ErrorCode.INTERNAL_ERROR);
    expect(env.details).toBeUndefined();
  });

  it('skips mutating headers or sending a duplicate response when reply is already sent or destroyed, and logs DOMException names instead of numeric codes', () => {
    type HandlerFn = Parameters<Parameters<typeof installErrorHandler>[0]['setErrorHandler']>[0];
    let handler: HandlerFn | undefined;
    installErrorHandler({
      setErrorHandler(fn) {
        handler = fn;
      },
    });
    expect(handler).toBeDefined();

    for (const finalized of [
      { sent: true, raw: { destroyed: false, writableEnded: false, headersSent: true } },
      { sent: false, raw: { destroyed: false, writableEnded: true, headersSent: true } },
      { sent: false, raw: { destroyed: true, writableEnded: true, headersSent: true } },
    ]) {
      const errorLogs: Array<{ meta: unknown; msg?: string }> = [];
      let sendCalls = 0;
      let headerMutations = 0;
      handler!(
        new DOMException('operation timed out', 'TimeoutError') as unknown as Parameters<HandlerFn>[0],
        {
          id: 'req-finalized',
          log: {
            error: (meta, msg) => errorLogs.push({ meta, msg }),
            debug: () => {},
          },
        },
        {
          ...finalized,
          type() {
            headerMutations += 1;
            return this;
          },
          serializer() {
            return this;
          },
          removeHeader() {
            headerMutations += 1;
            return this;
          },
          status() {
            return this;
          },
          send() {
            sendCalls += 1;
            throw new Error('Reply was already sent');
          },
        } as unknown as Parameters<HandlerFn>[2],
      );
      expect(sendCalls).toBe(0);
      expect(headerMutations).toBe(0);
      expect(errorLogs).toEqual([
        { meta: { error_type: 'TimeoutError', request_id: 'req-finalized' }, msg: 'unhandled error' },
      ]);
    }
  });

  it('suppresses AbortError, ABORT_ERR, and ECONNRESET on disconnected clients before or after reply finalization', () => {
    type HandlerFn = Parameters<Parameters<typeof installErrorHandler>[0]['setErrorHandler']>[0];
    let handler: HandlerFn | undefined;
    installErrorHandler({
      setErrorHandler(fn) {
        handler = fn;
      },
    });
    expect(handler).toBeDefined();

    const abortErr = Object.assign(new Error('cancelled by disconnect'), { code: 'ABORT_ERR' });
    const resetErr = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const cases = [
      {
        err: abortErr,
        reqRaw: { destroyed: true, aborted: false },
        replyRaw: { destroyed: false, writableEnded: false, headersSent: false },
      },
      {
        err: resetErr,
        reqRaw: { destroyed: false, aborted: false },
        replyRaw: { destroyed: true, writableEnded: false, headersSent: false },
      },
      {
        err: new DOMException('aborted', 'AbortError'),
        reqRaw: { destroyed: false, aborted: true },
        replyRaw: { destroyed: false, writableEnded: false, headersSent: false },
      },
    ];

    for (const c of cases) {
      const errorLogs: unknown[] = [];
      const debugLogs: Array<{ meta: unknown; msg?: string }> = [];
      let sendCalls = 0;
      handler!(
        c.err as unknown as Parameters<HandlerFn>[0],
        {
          id: 'req-abort',
          method: 'GET',
          routeOptions: { url: '/api/sessions/:id/transcript' },
          raw: c.reqRaw,
          log: {
            error: (meta, msg) => errorLogs.push({ meta, msg }),
            debug: (meta, msg) => debugLogs.push({ meta, msg }),
          },
        },
        {
          sent: false,
          raw: c.replyRaw,
          type() { return this; },
          serializer() { return this; },
          removeHeader() { return this; },
          status() { return this; },
          send() {
            sendCalls += 1;
            return this;
          },
        } as unknown as Parameters<HandlerFn>[2],
      );
      expect(sendCalls).toBe(0);
      expect(errorLogs).toEqual([]);
      expect(debugLogs).toEqual([
        {
          meta: { request_id: 'req-abort', method: 'GET', route: '/api/sessions/:id/transcript' },
          msg: 'request aborted by client',
        },
      ]);
    }
  });

  it('logs static route pattern and method on unhandled errors without exposing raw req.url or query parameters', async () => {
    const lines: Record<string, unknown>[] = [];
    const app = Fastify({ logger: { level: 'debug', stream: { write: (line: string) => void lines.push(JSON.parse(line)) } } });
    installErrorHandler(app);
    app.get('/api/sessions/:id/preview', async () => {
      throw new Error('unexpected crash');
    });
    try {
      await app.listen({ host: '127.0.0.1', port: 0 });
      const { port } = app.server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${port}/api/sessions/secret-session-42/preview?token=super-secret-token`);
      expect(await res.json()).toMatchObject({ code: ErrorCode.INTERNAL_ERROR });
      const unhandled = lines.filter((entry) => entry['msg'] === 'unhandled error');
      expect(unhandled).toHaveLength(1);
      expect(unhandled[0]).toMatchObject({
        error_type: 'Error',
        method: 'GET',
        route: '/api/sessions/:id/preview',
      });
      const serialized = JSON.stringify(unhandled[0]);
      expect(serialized).not.toContain('secret-session-42');
      expect(serialized).not.toContain('super-secret-token');
    } finally {
      await app.close();
    }
  });
});
