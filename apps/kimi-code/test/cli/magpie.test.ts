import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { json } from 'node:stream/consumers';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureRootOptions } from '#/cli/root-options';
import { registerProviderCommand } from '#/cli/sub/provider';

const ensureServer = vi.hoisted(() => vi.fn());
vi.mock('#/kiki/serve', () => ({ ensureServer }));

const endpoint = '/api/plugins/magpie-bridge/panels/connection/bridge';
const requests: { path: string; body: unknown; auth?: string }[] = [];
const usage = { period: '30d', since: '2026-01-01', calls: 5, errors: 0, input: 8, output: 4, cache_read: 0, cache_write: 0, reasoning: 2, cost: 0, unpriced: 5 };
const server = createServer((req, res) => { void respond(req, res); });
async function respond(req: IncomingMessage, res: ServerResponse) {
  const path = req.url!;
  const body = await json(req) as { action: string };
  requests.push({ path, body, auth: req.headers.authorization });
  const result = body.action === 'usage' ? { ok: true, usage }
    : body.action === 'connect' || body.action === 'start' ? { ok: false, canStart: true, message: 'Not running' }
      : body.action === 'refresh' ? { ok: false, message: 'Gateway unavailable' }
        : { ok: true, connection: { configured: false } };
  res.writeHead(path === endpoint && req.method === 'POST' ? 200 : 404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ code: 0, msg: 'OK', data: { result }, request_id: 'test' }));
}

const originalExitCode = process.exitCode;
beforeEach(async () => {
  requests.length = 0;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port');
  ensureServer.mockResolvedValue({ url: `http://127.0.0.1:${address.port}`, token: 'test-owner' });
});
afterEach(async () => {
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  server.close();
  await once(server, 'close');
});

async function run(...args: string[]) {
  const program = configureRootOptions(new Command(), '0.0.1').exitOverride();
  registerProviderCommand(program);
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  await program.parseAsync(['provider', 'magpie', ...args, '--json'], { from: 'user' });
  const output = stdout.mock.calls.map(call => String(call[0])).join('');
  stdout.mockRestore();
  return JSON.parse(output) as { state: string; ok: boolean };
}

describe('provider magpie', () => {
  it.each(['status', 'connect', 'start', 'refresh', 'usage', 'disconnect'])('routes %s through the Kiki service', async action => {
    const result = await run(action);
    const local = action === 'start' || action === 'connect';
    expect(requests).toEqual([{ path: endpoint, auth: 'Bearer test-owner', body: { method: 'plugin.call', action, args: local ? { mode: 'local' } : {} } }]);
    expect(result.ok).toBe(!local && action !== 'refresh');
    if (action === 'usage') expect(result).toMatchObject({ usage });
    if (local) expect(result.state).toBe('not-running');
    if (!result.ok) expect(process.exitCode).toBe(1);
  });

  it('refuses missing remote credentials without attempting local discovery and reads a named key without printing it', async () => {
    const url = 'https://gateway.example.test';
    expect((await run('connect', '--url', url)).ok).toBe(false);
    expect(requests).toHaveLength(0);
    vi.stubEnv('TEST_MAGPIE_KEY', 'temporary-fixture-only');
    const result = await run('connect', '--url', url, '--key-env', 'TEST_MAGPIE_KEY');
    expect(requests[0]?.body).toMatchObject({ action: 'connect', args: { mode: 'remote', baseUrl: url, key: 'temporary-fixture-only' } });
    expect(JSON.stringify(result)).not.toContain('temporary-fixture-only');
  });
});
