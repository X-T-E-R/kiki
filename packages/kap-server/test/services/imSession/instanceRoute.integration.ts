import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { startServer } from '../../../src/start';
import { authHeaders } from '../../helpers/auth';
import { TEST_HOST_IDENTITY } from '../../helpers/hostIdentity';

it('routes a full-length encoded plugin instance ID to the IM handler', async () => {
  const home = await mkdtemp(join(tmpdir(), 'kiki-im-route-'));
  try {
    const server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: home, logLevel: 'silent' });
    try {
      const id = encodeURIComponent(`plugin:${'p'.repeat(64)}/${'a'.repeat(64)}`);
      const response = await fetch(`http://127.0.0.1:${server.port}/api/im/sessions/instances/${id}`, { method: 'DELETE', headers: authHeaders(server) });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ code: 40001, msg: 'unknown_instance' });
    } finally {
      await server.close();
    }
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});
