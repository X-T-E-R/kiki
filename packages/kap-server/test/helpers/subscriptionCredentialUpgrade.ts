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
import { encodeToml, object, parseToml, PLAIN } from '../../src/services/portableSpace/treeProjection';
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
    const headers = ['x-api-key', 'x-client-name', 'ocp-apim-subscription-key', 'routing-key']
      .flatMap((key) => (req.headersDistinct[key] ?? []).map((value) => ` ${key}=${value}`));
    received.push(`${name} ${req.method} ${req.url} ${req.headers.authorization}${headers.join('')}`);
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
    const protectedIds = ['machine', 'independent', 'rotated', 'envhome', 'oauthhome', 'disabled', 'implicit', 'header', 'envbag'];
    const claimedIds = ['same', 'empty', 'explicit', 'localmatch', 'pinned', 'public', 'plainenv', 'headeragree'];
    const ids = [...protectedIds, ...claimedIds];
    const providers = (origin: string, names = ids) => Object.fromEntries(names.map((id) => [id, { type: 'openai', base_url: `${origin}/${id}/v1` }]));
    const pool = { implicit: { api_key: 'implicit-value' }, explicit: { api_key: 'explicit-value' } };
    const next = providers(b);
    const poolBindings = { p: 'slot', ctrl: 'solo', conflict: 'clash' };
    const managed = ['managedgateway', 'managedinferred'];
    const unmanaged = ['gateway', 'inferred'];
    const protectedBindings = [...managed, ...unmanaged];
    const gatewayKey = { api_key: 'gateway-key' };
    const authorizedHeaders = { 'X-API-Key': 'shared-header', 'Ocp-Apim-Subscription-Key': 'shared-apim' };
    const mixedNames = ['match', 'sibling', 'retire'];
    const mixedProvider = (origin: string, name: string) => ({
      type: 'openai', base_url: `${origin}/${name}/v1`,
      custom_headers: {
        'Routing-Key': `route-${name}`, 'X-Client-Name': `client-${name}`,
        ...(name === 'retire' && origin === b ? {} : { 'Ocp-Apim-Subscription-Key': `apim-${name}` }),
      },
    });
    const connection = (origin: string, name: string, slot: string) => ({ type: 'openai', base_url: `${origin}/${name}/v1`, credential_id: slot });
    const pack = (same: string, rotationHost?: string) => {
      const poolProviders = Object.fromEntries(Object.entries(poolBindings).map(([name, slot]) => [name, connection(rotationHost ?? a, name, slot)]));
      const slots = Object.values(poolBindings).map((slot) => [slot, { api_key: `${rotationHost === b ? 'new' : 'old'}-${slot}` }]);
      const inline = Object.fromEntries(ids.filter((id) => !(id in pool)).map((id) => [id, { api_key: id === 'same' ? same : `pack-${id}` }]));
      if (rotationHost) {
        for (const name of ['managedgateway', 'match', 'retire']) inline[name] = gatewayKey;
        if (rotationHost === b) {
          inline['gateway'] = gatewayKey;
          for (const name of ['inferred', 'managedinferred']) inline[name] = { api_key: 'pack-inferred' };
        }
      }
      return packTarGz(new Map([
        ['config.toml', encodeToml({
          providers: {
            ...next, explicit: { ...next['explicit'], credential_id: 'explicit' },
            ...(rotationHost ? {
              ...poolProviders, ...providers(rotationHost, rotationHost === a ? managed : protectedBindings),
              match: mixedProvider(rotationHost, 'match'), retire: mixedProvider(rotationHost, 'retire'),
            } : {}),
          },
        })],
        [PLAIN, encodeToml({
          pool: { ...pool, ...Object.fromEntries(rotationHost ? slots : []) },
          providers: { ...inline, headeragree: { api_key: 'pack-headeragree', custom_headers: authorizedHeaders } },
        })],
      ]));
    };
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
    await writeFile(join(homeDir, 'config.local.toml'), encodeToml({ providers: {
      machine: { api_key: 'machine-private' }, localmatch: { api_key: 'pack-localmatch' },
      header: { custom_headers: { 'X-API-Key': 'private-header' } },
      public: { custom_headers: { 'X-Client-Name': 'client-label' } },
      headeragree: { api_key: 'pack-headeragree', custom_headers: authorizedHeaders },
      envbag: { env: { OPENAI_API_KEY: 'local-adapter' } },
      plainenv: { env: { CLIENT_NAME: 'client-label' } },
    } }));
    await writeFile(join(homeDir, PLAIN), encodeToml({
      providers: {
        ...pool, rotated: { api_key: 'user-rotation' }, same: { api_key: 'same-value' }, disabled: { api_key: 'pack-disabled' },
        header: { api_key: 'pack-header' }, public: { api_key: 'pack-public' }, plainenv: { api_key: 'pack-plainenv' },
      },
      models: { independent: { api_key: 'model-private' }, pinned: { api_key: 'pinned-private' } },
    }));
    server = await boot();
    const running = server;
    const config = running.core.accessor.get(IConfigService);
    await config.ready;
    const probe = async (name: string) => {
      if (!server) throw new Error('Expected a running KAP server');
      const response = await authedFetch(server, `http://127.0.0.1:${server.port}`, `/api/providers/${name}:test`, { method: 'POST' });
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
        header: 'pack-header x-api-key=private-header', public: 'pack-public x-client-name=client-label',
        headeragree: 'pack-headeragree x-api-key=shared-header ocp-apim-subscription-key=shared-apim',
        envbag: 'local-adapter', plainenv: 'pack-plainenv',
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
    expect.soft(secrets).not.toMatch(/private-header|local-adapter|pack-envbag/);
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
    archive = pack('rotated-upstream', a);
    etag = '"new-archive"';
    const seeded = await sync();
    expect(seeded.status).toBe('updated');
    if (!('source' in seeded)) throw new Error('Expected a subscription');
    for (const name of managed) expect(seeded.source.managedIds).toContain(`config:providers.${name}`);
    for (const name of unmanaged) expect(seeded.source.managedIds).not.toContain(`config:providers.${name}`);
    expect(seeded.source.managedIds).toContain('credentials:providers.managedgateway');
    expect(seeded.source.managedIds).not.toContain('credentials:providers.gateway');
    expect(seeded.source.managedIds).toContain('config:providers.match');
    expect(seeded.source.managedIds).not.toContain('config:providers.sibling');
    received.length = 0;
    await probe('same');
    await probe('rotated');
    expect(received).toEqual(['new POST /same/v1/chat/completions Bearer rotated-upstream', 'old POST /rotated/v1/chat/completions Bearer user-rotation']);
    await server.close();
    server = undefined;
    const saved = parseToml(await readFile(join(homeDir, 'config.toml')));
    await writeFile(join(homeDir, 'config.toml'), encodeToml({
      ...saved,
      providers: {
        ...object(saved['providers']), alias: connection(a, 'alias', 'slot'), ...providers(a, ['gateway']),
        inferred: { base_url: `${a}/inferred/v1` }, managedinferred: { base_url: `${a}/managedinferred/v1` },
        ...Object.fromEntries(mixedNames.map((name) => [name, mixedProvider(a, name)])),
      },
      models: {
        ...object(saved['models']),
        ...Object.fromEntries([...Object.keys(poolBindings), 'alias', ...protectedBindings, ...mixedNames].map((name) => [name, {
          provider: name, protocol: 'openai', model: 'probe', max_context_size: 32000,
        }])),
      },
    }));
    const local = parseToml(await readFile(join(homeDir, 'config.local.toml')));
    const apim = { custom_headers: { 'Ocp-Apim-Subscription-Key': 'private-apim' } };
    const adapter = { env: { OPENAI_API_KEY: 'protocol-key' } };
    await writeFile(join(homeDir, 'config.local.toml'), encodeToml({ providers: {
      ...object(local['providers']), gateway: apim, managedgateway: apim, inferred: adapter, managedinferred: adapter,
      ctrl: { custom_headers: { 'Routing-Key': 'public-label' }, env: { CLIENT_NAME: 'client-label' } },
    } }));
    const credentials = parseToml(await readFile(join(homeDir, PLAIN)));
    expect(credentials).toMatchObject({ credentials: { clash: { api_key: 'old-clash' } } });
    await writeFile(join(homeDir, PLAIN), encodeToml({
      ...credentials, credentials: { ...object(credentials['credentials']), clash: { api_key: 'user-clash' } },
      providers: { ...object(credentials['providers']), gateway: gatewayKey, sibling: gatewayKey },
    }));
    server = await boot();
    const restarted = client(server);
    const checkBindings = async (after: boolean) => {
      received.length = 0;
      for (const name of ['p', 'ctrl', 'alias', 'conflict', ...protectedBindings]) await probe(name);
      const active = after ? 'new' : 'old';
      expect.soft(received).toEqual([
        `${active} POST /p/v1/chat/completions Bearer ${active}-slot`,
        `${active} POST /ctrl/v1/chat/completions Bearer ${active}-solo routing-key=public-label`,
        `old POST /alias/v1/chat/completions Bearer ${active}-slot`,
        'old POST /conflict/v1/chat/completions Bearer user-clash',
        'old POST /managedgateway/v1/chat/completions Bearer gateway-key ocp-apim-subscription-key=private-apim',
        'old POST /managedinferred/v1/chat/completions Bearer protocol-key',
        'old POST /gateway/v1/chat/completions Bearer gateway-key ocp-apim-subscription-key=private-apim',
        'old POST /inferred/v1/chat/completions Bearer protocol-key',
      ]);
    };
    const checkMixedHeaders = async (after: boolean) => {
      received.length = 0;
      for (const name of mixedNames) await probe(name);
      const destination = after ? 'new' : 'old';
      expect.soft(received).toEqual([
        `${destination} POST /match/v1/chat/completions Bearer gateway-key x-client-name=client-match ocp-apim-subscription-key=apim-match routing-key=route-match`,
        'old POST /sibling/v1/chat/completions Bearer gateway-key x-client-name=client-sibling ocp-apim-subscription-key=apim-sibling routing-key=route-sibling',
        `${destination} POST /retire/v1/chat/completions Bearer gateway-key x-client-name=client-retire${after ? '' : ' ocp-apim-subscription-key=apim-retire'} routing-key=route-retire`,
      ]);
    };
    await checkBindings(false);
    await checkMixedHeaders(false);
    archive = pack('rotated-upstream', b);
    etag = '"pool-rotation"';
    const rotated = view === 'legacy'
      ? await restarted.syncSubscription(id, { force: false, createBackup: false })
      : await restarted.syncSubscription(id, { force: false, createBackup: false }, { view });
    expect(rotated.status).toBe('updated');
    if (!('source' in rotated)) throw new Error('Expected a subscription');
    await checkBindings(true);
    await checkMixedHeaders(true);
    const finalConfig = parseToml(await readFile(join(homeDir, 'config.toml')));
    const savedProviders = object(finalConfig['providers']);
    for (const name of mixedNames) {
      const expected = mixedProvider(name === 'sibling' ? a : b, name);
      expect.soft(object(savedProviders[name])['custom_headers']).toEqual(expected.custom_headers);
      expect.soft(object(savedProviders[name])['base_url']).toBe(expected.base_url);
    }
    expect.soft(rotated.source.managedIds).not.toContain('config:providers.sibling');
    for (const name of protectedBindings) {
      expect.soft(finalConfig).toMatchObject({ providers: { [name]: { base_url: `${a}/${name}/v1` } } });
      expect.soft(rotated.source.managedIds).not.toContain(`config:providers.${name}`);
      expect.soft(rotated.source.managedIds).not.toContain(`credentials:providers.${name}`);
    }
    expect.soft(rotated.source.managedIds).toContain('credentials:pool.slot');
    expect.soft(rotated.source.managedIds).not.toContain('config:providers.alias');
    expect.soft(rotated.source.managedIds).not.toContain('credentials:pool.clash');
    const finalSecrets = await readFile(join(homeDir, PLAIN), 'utf8');
    expect.soft(finalSecrets).toContain('new-slot');
    expect.soft(finalSecrets).not.toMatch(/pack-inferred|protocol-key|private-apim|apim-retire/);
    await server.close();
    server = undefined;
    server = await boot();
    await checkMixedHeaders(true);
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
