import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { prefetchBootMeta, takePrefetchedMeta, takePrefetchedSession } from './bootMetaPrefetch';

afterEach(() => { vi.unstubAllGlobals(); });

it.each(['headers', 'body', 'success', 'cancel'])('bounds and consumes concurrent boot requests: %s', async (mode) => {
  const requests: string[] = [];
  const accepted = Promise.withResolvers<void>();
  const server = createServer((req, res) => {
    requests.push(req.url!);
    if (mode === 'success') res.end(JSON.stringify({ code: 0, data: { id: 'example' } }));
    else if (mode === 'body') res.write('{"code":0,"data":');
    if (requests.length === 2) accepted.resolve();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback server');
    const config = { url: `http://127.0.0.1:${address.port}`, token: 'test-token' };
    vi.stubGlobal('window', { location: { pathname: '/s/example', search: `?server=${config.url}&token=${config.token}` } });
    vi.stubGlobal('AbortSignal', Object.defineProperties(class extends AbortSignal {}, {
      any: { value: undefined }, timeout: { value: undefined },
    }));
    expect(AbortSignal.any).toBeUndefined();
    expect(AbortSignal.timeout).toBeUndefined();
    prefetchBootMeta(750);
    const consumer = new AbortController();
    const meta = takePrefetchedMeta(config.url, config.token, consumer.signal);
    const session = takePrefetchedSession(config, 'example', consumer.signal);
    const reads = Promise.allSettled([meta, session]);
    await accepted.promise;
    if (mode === 'cancel') consumer.abort();
    const results = await reads;
    expect(requests.toSorted()).toEqual(['/api/meta', '/api/sessions/example?prefetch=transcript']);
    for (const result of results) {
      if (mode === 'success') expect(result).toMatchObject({ status: 'fulfilled', value: { id: 'example' } });
      else expect(result).toMatchObject({ status: 'rejected', reason: { name: mode === 'cancel' ? 'AbortError' : 'TimeoutError' } });
    }
    expect(takePrefetchedMeta(config.url, config.token, consumer.signal)).toBeNull();
    expect(takePrefetchedSession(config, 'example', consumer.signal)).toBeNull();
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
