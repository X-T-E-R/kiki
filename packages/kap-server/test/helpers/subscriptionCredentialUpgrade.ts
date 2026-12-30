import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IConfigService } from '@kiki/agent-core-v2';
import type { ProvidersSection } from '@kiki/agent-core-v2/kosong/provider/provider';
import { createKlient } from '@kiki/klient/http';
import { providerConnectionTestResultSchema } from '@kiki/protocol';
import { expect, vi } from 'vitest';
import { packTarGz } from '../../src/services/portableSpace/tarArchive';
import { encodeToml, parseToml, PLAIN } from '../../src/services/portableSpace/treeProjection';
import { type RunningServer, startServer } from '../../src/start';
import { authedFetch } from './auth';
import { TEST_HOST_IDENTITY } from './hostIdentity';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback endpoint');
  return `http://127.0.0.1:${address.port}`;
}

async function restoreCredentialOnlyLedger(home: string, id: string, legacy: boolean) {
  const recordsPath = join(home, 'portable-spaces.json');
  const ledgerPath = join(home, 'portable-spaces-center.json');
  const records = JSON.parse(await readFile(recordsPath, 'utf8')) as { id: string; managedIds: string[] }[];
  const source = records.find((item) => item.id === id)!;
  const ledger = JSON.parse(await readFile(ledgerPath, 'utf8')) as { sources: Record<string, {
    appliedExpectedHashes: Record<string, string>; reconcilePolicyVersion?: number; declaredUnitIds: string[];
  }> };
  const entry = ledger.sources[id]!;
  source.managedIds = source.managedIds.filter((unit) => unit.startsWith('credentials:'));
  expect(source.managedIds).toContain('credentials:providers.rotated');
  const base = join(home, '.portable-space-bases', id);
  const hashes = JSON.parse(await readFile(join(base, 'hashes.json'), 'utf8')) as Record<string, string>;
  expect(hashes['credentials:providers.rotated']).toBeTruthy();
  for (const unit of Object.keys(entry.appliedExpectedHashes)) {
    if (!source.managedIds.includes(unit)) delete entry.appliedExpectedHashes[unit];
  }
  if (legacy) {
    entry.declaredUnitIds = source.managedIds;
    await writeFile(join(base, 'public.tgz'), packTarGz(new Map()));
    await writeFile(join(base, 'hashes.json'), JSON.stringify(entry.appliedExpectedHashes));
  } else {
    entry.appliedExpectedHashes = {};
  }
  delete entry.reconcilePolicyVersion;
  await writeFile(recordsPath, JSON.stringify(records));
  await writeFile(ledgerPath, JSON.stringify(ledger));
}

export async function verifySubscriptionCredentialUpgrade(view: 'legacy' | 'center-v1') {
  const homeDir = await mkdtemp(join(tmpdir(), 'subscription-auth-'));
  const received: string[] = [];
  const receiver = (name: string) => createServer((req, res) => {
    received.push(`${name} ${req.method} ${req.url} ${req.headers.authorization}`);
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end('{"error":{"message":"probe complete"}}');
  });
  const oldHost = receiver('old');
  const newHost = receiver('new');
  let server: RunningServer | undefined;
  let archive: Buffer;
  let etag = '"same-archive"';
  const requests: (string | undefined)[] = [];
  const packHost = createServer((req, res) => {
    requests.push(req.headers['if-none-match']);
    if (req.headers['if-none-match'] === etag) res.writeHead(304, { etag }).end();
    else res.writeHead(200, { etag, 'content-type': 'application/gzip' }).end(archive);
  });
  const boot = () => startServer({ host: '127.0.0.1', port: 0, homeDir, hostIdentity: TEST_HOST_IDENTITY, allowLoopbackSubscriptions: true });
  const client = (host: RunningServer) => createKlient({ endpoint: `http://127.0.0.1:${host.port}`, token: host.localOwnerToken }).rest!.portableSpaces;
  vi.stubEnv('KIKI_TEST_SUB_PROVIDER', 'from-env');
  try {
    const [a, b, packOrigin] = await Promise.all([listen(oldHost), listen(newHost), listen(packHost)]);
    const url = `${packOrigin}/pack.tgz`;
    const protectedIds = ['machine', 'independent', 'rotated', 'envhome', 'oauthhome', 'disabled', 'implicit'];
    const claimedIds = ['same', 'empty', 'explicit', 'localmatch', 'pinned'];
    const ids = [...protectedIds, ...claimedIds];
    const providers = (origin: string) => Object.fromEntries(ids.map((id) => [id, { type: 'openai', base_url: `${origin}/${id}/v1` }]));
    const pool = { implicit: { api_key: 'implicit-value' }, explicit: { api_key: 'explicit-value' } };
    const next = providers(b);
    const pack = (same: string) => packTarGz(new Map([
      ['config.toml', encodeToml({ providers: { ...next, explicit: { ...next['explicit'], credential_id: 'explicit' } } })],
      [PLAIN, encodeToml({ pool, providers: Object.fromEntries(ids.filter((id) => !(id in pool)).map((id) => [id, { api_key: id === 'same' ? same : `pack-${id}` }])) })],
    ]));
    archive = pack('same-value');
    server = await boot();
    const first = client(server);
    const preview = view === 'center-v1' ? await first.previewSubscribe({ source: { kind: 'url', url }, linkToSpaceId: 'main' }) : undefined;
    const initial = preview === undefined
      ? await first.subscribe({ url, linkToSpaceId: 'main', autoSync: true, createBackup: false })
      : await first.subscribe({ previewToken: preview.previewToken, syncPolicy: 'auto', selection: preview.defaultSelection, createBackup: false });
    if (!('source' in initial)) throw new Error('Expected a subscription');
    expect(initial.status).toBe('updated');
    const id = initial.source.id;
    await server.close();
    server = undefined;
    await restoreCredentialOnlyLedger(homeDir, id, view === 'legacy');
    const old = providers(a);
    await writeFile(join(homeDir, 'config.toml'), encodeToml({
      providers: {
        ...old,
        disabled: { ...old['disabled'], enabled: false },
        envhome: { ...old['envhome'], api_key_env: 'KIKI_TEST_SUB_PROVIDER' },
        oauthhome: { ...old['oauthhome'], type: 'anthropic', oauth: { storage: 'file', key: 'oauth/claude' } },
      },
      models: {
        ...Object.fromEntries(ids.filter((name) => name !== 'disabled').map((name) => [name, { provider: name, model: 'probe', max_context_size: 32000 }])),
        pinned: { provider: 'pinned', model: 'probe', max_context_size: 32000, base_url: `${a}/pinned/v1` },
      },
    }));
    await writeFile(join(homeDir, 'config.local.toml'), encodeToml({ providers: { machine: { api_key: 'machine-private' }, localmatch: { api_key: 'pack-localmatch' } } }));
    await writeFile(join(homeDir, PLAIN), encodeToml({
      providers: { ...pool, rotated: { api_key: 'user-rotation' }, same: { api_key: 'same-value' }, disabled: { api_key: 'pack-disabled' } },
      models: { independent: { api_key: 'model-private' }, pinned: { api_key: 'pinned-private' } },
    }));
    server = await boot();
    const running = server;
    const config = running.core.accessor.get(IConfigService);
    await config.ready;
    const probe = async (name: string) => {
      const response = await authedFetch(running, `http://127.0.0.1:${running.port}`, `/api/providers/${name}:test`, { method: 'POST' });
      const envelope = await response.json() as { code: number; data: unknown };
      expect(envelope.code).toBe(0);
      return providerConnectionTestResultSchema.parse(envelope.data);
    };
    const verifyRouting = async (after: boolean) => {
      received.length = 0;
      const expected: string[] = [];
      for (const [name, key] of Object.entries({
        machine: 'machine-private', independent: 'model-private', rotated: 'user-rotation', envhome: 'from-env',
        implicit: 'implicit-value', explicit: 'explicit-value', same: 'same-value', localmatch: 'pack-localmatch', pinned: 'pinned-private',
        ...(after ? { empty: 'pack-empty' } : {}),
      })) {
        await probe(name);
        const destination = after && claimedIds.includes(name) && name !== 'pinned' ? 'new' : 'old';
        expected.push(`${destination} POST /${name}/v1/chat/completions Bearer ${key}`);
      }
      expect.soft((await probe('oauthhome')).error_code).toBe('auth.login_required');
      expect.soft(received).toEqual(expected);
    };
    await verifyRouting(false);
    expect(config.get<ProvidersSection>('providers')['disabled']).toBeUndefined();
    const api = client(running);
    const sync = () => view === 'legacy'
      ? api.syncSubscription(id, { force: false, createBackup: false })
      : api.syncSubscription(id, { force: false, createBackup: false }, { view });
    requests.length = 0;
    const upgraded = await sync();
    expect(upgraded.status).toBe('updated');
    if (!('source' in upgraded)) throw new Error('Expected a subscription');
    await verifyRouting(true);
    const disk = parseToml(await readFile(join(homeDir, 'config.toml')));
    const secrets = await readFile(join(homeDir, PLAIN), 'utf8');
    expect.soft(disk).toMatchObject({ providers: { disabled: { enabled: false } } });
    expect.soft(config.get<ProvidersSection>('providers')['disabled']).toBeUndefined();
    expect.soft(secrets).not.toMatch(/machine-private|pack-(envhome|oauthhome|rotated|machine|independent)/);
    expect.soft(secrets).toContain('user-rotation');
    expect.soft(upgraded.deletedIds).not.toContain('credentials:providers.implicit');
    expect.soft(upgraded.deletedIds).toContain('credentials:providers.explicit');
    for (const name of protectedIds) {
      expect.soft(upgraded.source.managedIds).not.toContain(`config:providers.${name}`);
      expect.soft(upgraded.source.managedIds).not.toContain(`credentials:providers.${name}`);
      expect.soft(disk).toMatchObject({ providers: { [name]: { base_url: old[name]!.base_url } } });
    }
    for (const name of claimedIds) {
      expect.soft(upgraded.source.managedIds).toContain(`config:providers.${name}`);
      expect.soft(config.get<ProvidersSection>('providers')[name]?.baseUrl).toBe(`${b}/${name}/v1`);
    }
    const ledger = JSON.parse(await readFile(join(homeDir, 'portable-spaces-center.json'), 'utf8')) as {
      sources: Record<string, { appliedExpectedHashes: Record<string, string> }>;
    };
    const applied = ledger.sources[id]!.appliedExpectedHashes;
    expect(applied['credentials:providers.same']).toBeTruthy();
    expect(applied['credentials:providers.rotated']).toBeUndefined();
    expect((await sync()).status).toBe('not_modified');
    expect(requests).toEqual([undefined, etag]);
    archive = pack('rotated-upstream');
    etag = '"new-archive"';
    expect((await sync()).status).toBe('updated');
    received.length = 0;
    await probe('same');
    await probe('rotated');
    expect(received).toEqual(['new POST /same/v1/chat/completions Bearer rotated-upstream', 'old POST /rotated/v1/chat/completions Bearer user-rotation']);
    return upgraded;
  } finally {
    vi.unstubAllEnvs();
    await server?.close();
    await Promise.all([oldHost, newHost, packHost].map((host) => new Promise<void>((resolve) => {
      host.close(() => { resolve(); });
    })));
    await rm(homeDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
}
