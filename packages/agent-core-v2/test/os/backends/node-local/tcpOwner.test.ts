import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { tcpOwner } from '#/os/backends/node-local/tcpOwner';
import { closeSparseFileWorker } from '#/persistence/backends/node-fs/sparseFile';

const loopbacks = Object.values(networkInterfaces()).flat().some((item) => item?.address === '::1')
  ? ['127.0.0.1', '::1'] : ['127.0.0.1'];

afterEach(() => {
  closeSparseFileWorker();
  vi.unstubAllEnvs();
});

it.each(loopbacks)('identifies the listening process and its accepted TCP peer on %s', async (ip) => {
  vi.stubEnv('KIKI_WINDOWS_PROCESS_HELPER', undefined);
  const server = createServer();
  server.listen(0, ip);
  await once(server, 'listening');
  const endpoint = server.address();
  if (!endpoint || typeof endpoint === 'string') throw new Error('Missing loopback port');
  const { port } = endpoint;
  const accepted = once(server, 'connection');
  const socket = connect(port, ip);
  try {
    await Promise.all([accepted, once(socket, 'connect')]);
    const owner = await tcpOwner(ip, port);
    expect(owner?.address).toBe(ip);
    expect(owner?.identity).toMatch(new RegExp(`^${process.pid}:.+`));
    expect(socket.localPort).toBeGreaterThan(0);
    expect(await tcpOwner('localhost', port, socket.localPort)).toEqual(owner);
    expect(await tcpOwner(ip, port, port)).toBeUndefined();
  } finally {
    socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  expect(await tcpOwner(ip, port)).toBeUndefined();
});

it('accepts multiple listeners owned by one process on the same port', async () => {
  vi.stubEnv('KIKI_WINDOWS_PROCESS_HELPER', undefined);
  const first = createServer();
  const second = createServer();
  first.listen({ host: '127.0.0.1', port: 0, reusePort: process.platform === 'linux' });
  await once(first, 'listening');
  try {
    const endpoint = first.address();
    if (!endpoint || typeof endpoint === 'string') throw new Error('Missing loopback port');
    const { port } = endpoint;
    const owner = await tcpOwner('127.0.0.1', port);
    expect(owner?.identity).toMatch(new RegExp(`^${process.pid}:.+`));
    if (process.platform === 'linux') second.listen({ host: '127.0.0.1', port, reusePort: true });
    else second.listen({ host: '::1', port, ipv6Only: true });
    await once(second, 'listening');
    expect((await tcpOwner('localhost', port))?.identity).toBe(owner?.identity);
  } finally {
    first.close();
    second.close();
  }
});
