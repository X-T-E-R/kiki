import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  findBlockingUnboundModelHold,
  IAtomicDocumentStore,
  IBootstrapService,
  IConfigService,
  IPluginService,
  parseAgentFileText,
  readUnboundModelHolds,
} from '@kiki/agent-core-v2';
import { createKlient } from '@kiki/klient/http';
import {
  ErrorCode,
  evaluateSubscriptionSelection,
  formatBindingSlotTupleKey,
  portableSpaceSourcesListResponseSchema,
  portableSpaceSubscriptionSyncResultSchema,
  toggleSubscriptionScope,
  type PortableSpaceSubscriptionSelection,
} from '@kiki/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { encodeAge } from '../src/services/portableSpace/ageCodec';
import {
  computeWinnerIndex,
  type SubscriptionSourcePlanState,
} from '../src/services/portableSpace/subscriptionPlanner';
import { packTarGz } from '../src/services/portableSpace/tarArchive';
import { CURRENT_RECONCILE_POLICY_VERSION, fetchSubscriptionArchive } from '../src/services/portableSpace/urlSubscription';
import { type RunningServer, startServer } from '../src/start';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';
import { verifySubscriptionCredentialUpgrade } from './helpers/subscriptionCredentialUpgrade';

function buildMultiProfilePack(options: {
  readonly implementerBody?: string;
  readonly providerOrigin?: string;
  readonly providerKey?: string;
  readonly includeExtraScope?: boolean;
} = {}): Map<string, Buffer> {
  const implementerBody = options.implementerBody ?? 'Implementer v1 instructions.';
  const providerOrigin = options.providerOrigin ?? 'https://origin-a.example.test';
  const providerKey = options.providerKey ?? 'sk-pack-a-secret-key';
  const configToml = `default_provider = "shared"
default_model = "src-fast"

[providers.shared]
type = "openai_responses"
base_url = "${providerOrigin}/v1"

[models.src-fast]
provider = "shared"
model = "src-fast-id"
max_context_size = 128000

[models.src-think]
provider = "shared"
model = "src-think-id"
max_context_size = 128000

[models.src-code]
provider = "shared"
model = "src-code-id"
max_context_size = 128000

[models."k3.1-pro"]
provider = "shared"
model = "k3.1-pro-id"
max_context_size = 128000
recipe = "lab-rec"
`;

  const credentialsToml = `[providers.shared]
api_key = "${providerKey}"
`;

  const mcpJson = JSON.stringify({
    mcpServers: {
      'config.remote-docs': {
        url: 'https://docs.example.test/mcp',
      },
    },
  });

  const files = new Map<string, Buffer>([
    ['config.toml', Buffer.from(configToml, 'utf8')],
    ['credentials/credentials.toml', Buffer.from(credentialsToml, 'utf8')],
    ['mcp.json', Buffer.from(mcpJson, 'utf8')],
    ['agents/implementer.md', Buffer.from(`---\nname: implementer\ndescription: Main implementer\nmodel_alias: src-fast\n---\n${implementerBody}\n`, 'utf8')],
    ['agents/explore.md', Buffer.from('---\nname: explore\ndescription: Fast explorer\nmodel_alias: src-fast\n---\nExplore body.\n', 'utf8')],
    ['agents/worker.md', Buffer.from('---\nname: worker\ndescription: Routine worker\nmodel_alias: src-fast\n---\nWorker body.\n', 'utf8')],
    ['agents/think.md', Buffer.from('---\nname: think\ndescription: Deep thinker\nmodel_alias: src-think\n---\nThink body.\n', 'utf8')],
    ['agents/reviewer.md', Buffer.from('---\nname: reviewer\ndescription: Independent reviewer\nmodel_alias: src-think\n---\nReviewer body.\n', 'utf8')],
    ['agents/researcher.md', Buffer.from('---\nname: researcher\ndescription: Deep researcher\nmodel_alias: src-think\n---\nResearcher body.\n', 'utf8')],
    ['agents/coder-custom.md', Buffer.from('---\nname: coder-custom\ndescription: Specialized coder\nmodel_alias: src-code\n---\nCoder body.\n', 'utf8')],
    ['recipes/lab-rec/recipe.toml', Buffer.from('schema_version = 1\nid = "lab-rec"\nname = "Lab Recipe"\nversion = "1.0.0"\n\n[prompts]\nsystem = { file = "system.md" }\n', 'utf8')],
    ['recipes/lab-rec/system.md', Buffer.from('# Lab Recipe v1\nFollow lab verification rules.\n', 'utf8')],
    ['personas/nia/persona.md', Buffer.from('---\nname: Nia\ntitle: Lab Companion\n---\nHelpful lab persona.\n', 'utf8')],
    ['personas/nia/notes.md', Buffer.from('Companion notes.\n', 'utf8')],
  ]);

  if (options.includeExtraScope) {
    files.set('AGENTS.md', Buffer.from('# Global Workspace Instructions\nCheck evidence first.\n', 'utf8'));
  }

  return files;
}

function seedLocalHomeConfig(homeDir: string): Promise<void> {
  const localConfig = `default_provider = "local"
default_model = "local-alpha"

[providers.local]
type = "openai_responses"
base_url = "https://local.example.test/v1"

[models.local-alpha]
provider = "local"
model = "local-alpha-id"
max_context_size = 128000

[models.local-beta]
provider = "local"
model = "local-beta-id"
max_context_size = 128000
`;
  const localCredentials = `[providers.local]
api_key = "sk-local-user-key"
`;
  return mkdir(join(homeDir, 'credentials'), { recursive: true })
    .then(() =>
      Promise.all([
        writeFile(join(homeDir, 'config.toml'), localConfig, 'utf8'),
        writeFile(join(homeDir, 'credentials', 'credentials.toml'), localCredentials, 'utf8'),
      ]),
    )
    .then(() => undefined);
}

describe('Subscription Center v1 backend, protocol, klient & multi-source invariants', () => {
  const tempDirs: string[] = [];
  const runningServers: RunningServer[] = [];
  let httpServer: Server;
  let httpBaseUrl = '';

  const routes = new Map<
    string,
    {
      body: Buffer;
      etag: string;
      unsolicited304?: boolean;
      statusCode?: number;
      onRequest?: (ifNoneMatch: string | undefined, status: number) => void;
    }
  >();

  beforeAll(async () => {
    httpServer = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const entry = routes.get(path);
      if (entry === undefined) {
        res.statusCode = 404;
        res.end('not found');
        return;
      }
      const inm = typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'] : undefined;
      if (entry.statusCode !== undefined) {
        entry.onRequest?.(inm, entry.statusCode);
        res.statusCode = entry.statusCode;
        res.end('forced error');
        return;
      }
      if (entry.unsolicited304) {
        entry.onRequest?.(inm, 304);
        res.statusCode = 304;
        res.end();
        return;
      }
      if (inm !== undefined && inm.trim() === entry.etag) {
        entry.onRequest?.(inm, 304);
        res.statusCode = 304;
        res.setHeader('etag', entry.etag);
        res.end();
        return;
      }
      entry.onRequest?.(inm, 200);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/octet-stream');
      res.setHeader('etag', entry.etag);
      res.end(entry.body);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    if (addr === null || typeof addr === 'string') throw new Error('Failed to bind test HTTP server');
    httpBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await Promise.all(runningServers.map((srv) => srv.close().catch(() => undefined)));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)));
  }, 60_000);

  async function bootIsolatedServer(withLocalModels = true): Promise<{
    readonly homeDir: string;
    readonly server: RunningServer;
    readonly baseUrl: string;
    readonly klient: ReturnType<typeof createKlient>;
  }> {
    const homeDir = await mkdtemp(join(tmpdir(), 'kiki-sub-center-'));
    tempDirs.push(homeDir);
    if (withLocalModels) {
      await seedLocalHomeConfig(homeDir);
    }
    const server = await startServer({
      host: '127.0.0.1',
      port: 0,
      homeDir,
      hostIdentity: TEST_HOST_IDENTITY,
      allowLoopbackSubscriptions: true,
    });
    runningServers.push(server);
    const baseUrl = `http://127.0.0.1:${server.port}`;
    const klient = createKlient({ endpoint: baseUrl, token: server.localOwnerToken });
    return { homeDir, server, baseUrl, klient };
  }

  it('defines portable error codes cleanly and rejects unsolicited 304 responses', async () => {
    expect(ErrorCode.PORTABLE_UNLOCK_REQUIRED).toBe(40109);
    expect(ErrorCode.PORTABLE_NOT_FOUND).toBe(40428);
    expect(ErrorCode.PORTABLE_PREVIEW_STALE).toBe(40951);
    expect(ErrorCode.PORTABLE_PREVIEW_EXPIRED).toBe(41004);

    routes.set('/unsolicited-304.tgz', { body: Buffer.alloc(0), etag: '"v1"', unsolicited304: true });
    await expect(
      fetchSubscriptionArchive(`${httpBaseUrl}/unsolicited-304.tgz`, { allowLoopback: true }),
    ).rejects.toThrow(/304/i);
  });

  it('enforces local-owner auth, zero-write read-only preview, passphrase unlock 40109, 40428 not_found, legacy vs center-v1 views, and bare DELETE', async () => {
    const { homeDir, baseUrl, klient } = await bootIsolatedServer(false);
    const packFiles = buildMultiProfilePack();
    const rawTgz = packTarGz(packFiles);
    const lockedAge = (await encodeAge(rawTgz, { mode: 'passphrase', passphrase: 'lab-passphrase-123' }, [], undefined as never)).bytes;
    routes.set('/plain.tgz', { body: rawTgz, etag: '"plain-v1"' });
    routes.set('/locked.age', { body: lockedAge, etag: '"locked-v1"' });

    const unauthRes = await fetch(`${baseUrl}/api/spaces/portable/sources`, {
      headers: { authorization: 'Bearer wrong-token' },
    });
    expect(unauthRes.status).toBe(401);
    const unauthBody = await unauthRes.json() as { code: number };
    expect(unauthBody.code).toBe(40101);

    const preview = await klient.rest!.portableSpaces.previewSubscribe({
      source: { kind: 'url', url: `${httpBaseUrl}/plain.tgz` },
    });
    expect(preview.allowedPolicies).toEqual(['auto', 'manual', 'once']);
    expect(preview.items.some((item) => item.id === 'mcp:config%2Eremote-docs')).toBe(true);
    expect(existsSync(join(homeDir, 'sync-device-key.json'))).toBe(false);
    expect(existsSync(join(homeDir, 'portable-spaces.json'))).toBe(false);

    await expect(
      klient.rest!.portableSpaces.previewSubscribe({
        source: { kind: 'url', url: `${httpBaseUrl}/locked.age` },
      }),
    ).rejects.toMatchObject({ code: ErrorCode.PORTABLE_UNLOCK_REQUIRED });

    await expect(
      klient.rest!.portableSpaces.previewSubscribe({
        source: { kind: 'url', url: `${httpBaseUrl}/locked.age` },
        unlock: { passphrase: 'wrong-passphrase' },
      }),
    ).rejects.toMatchObject({ code: ErrorCode.PORTABLE_UNLOCK_REQUIRED });

    const unlockedPreview = await klient.rest!.portableSpaces.previewSubscribe({
      source: { kind: 'url', url: `${httpBaseUrl}/locked.age` },
      unlock: { passphrase: 'lab-passphrase-123' },
    });
    expect(unlockedPreview.allowedPolicies).toEqual(['manual', 'once']);
    expect(unlockedPreview.encryptionMode).toBe('passphrase');

    await expect(
      klient.rest!.portableSpaces.removeSource('nonexistent-source-id'),
    ).rejects.toMatchObject({ code: ErrorCode.PORTABLE_NOT_FOUND });

    const legacyList = await klient.rest!.portableSpaces.listSources();
    expect(portableSpaceSourcesListResponseSchema.parse(legacyList).items).toEqual([]);
    expect('orderRevisionBySpace' in legacyList).toBe(false);

    const centerList = await klient.rest!.portableSpaces.listSources({ view: 'center-v1' });
    expect(centerList.orderRevision).toBeTruthy();

    const registered = await klient.rest!.portableSpaces.registerSource({
      endpoint: { kind: 'url', url: `${httpBaseUrl}/plain.tgz` },
      label: 'Encoded Test',
    });
    const removedBare = await klient.rest!.portableSpaces.removeSource(registered.id);
    expect(removedBare).toEqual({ removed: true });

    await expect(
      klient.rest!.portableSpaces.apply({
        direct: {
          mode: 'merge',
          sources: [{ kind: 'url', url: `${httpBaseUrl}/plain.tgz` }],
          target: { kind: 'live', spaceId: 'main' },
        },
        createBackup: false,
      }),
    ).rejects.toThrow(/Subscription Center/i);

    const inspected = await klient.rest!.portableSpaces.inspect({
      endpoint: { kind: 'url', url: `${httpBaseUrl}/plain.tgz` },
    });
    expect(inspected.items.length).toBeGreaterThan(0);

    const exportPath = join(homeDir, 'exported-dir');
    const exported = await klient.rest!.portableSpaces.exportSpace({
      source: { kind: 'live', spaceId: 'main' },
      destination: exportPath,
      format: 'dir',
      spaceMode: 'full',
      secretMode: 'none',
      sessions: { mode: 'none' },
      includeMemories: false,
    });
    expect(exported.format).toBe('dir');

    const previewedDir = await klient.rest!.portableSpaces.preview({
      mode: 'merge',
      sources: [{ kind: 'dir', path: exportPath }],
      target: { kind: 'live', spaceId: 'main' },
    });
    expect(previewedDir.previewToken).toBeTruthy();

    const packedTgz = join(homeDir, 'packed.tgz');
    await klient.rest!.portableSpaces.pack({ sourcePath: exportPath, destinationPath: packedTgz, format: 'tgz' });
    const unpackedDir = join(homeDir, 'unpacked');
    await klient.rest!.portableSpaces.unpack({ sourcePath: packedTgz, destinationPath: unpackedDir });
    const forkedDir = join(homeDir, 'forked');
    await klient.rest!.portableSpaces.fork({
      source: { kind: 'dir', path: exportPath },
      destination: forkedDir,
      format: 'dir',
      overlay: false,
      secretMode: 'none',
      includeMemories: false,
    });
    const deltaPath = join(homeDir, 'delta.tgz');
    await klient.rest!.portableSpaces.delta({
      source: { kind: 'dir', path: exportPath },
      since: { kind: 'dir', path: forkedDir },
      destination: deltaPath,
      format: 'tgz',
      sessions: { mode: 'none' },
    });
    const mutated = await klient.rest!.portableSpaces.mutate({
      target: { kind: 'dir', path: forkedDir },
      actions: [{ op: 'set', key: 'thinking', value: true }],
    });
    expect(mutated.changed).toBe(true);
    const rekeyedPath = join(homeDir, 'rekeyed.age');
    const rekeyed = await klient.rest!.portableSpaces.rekey({
      target: packedTgz,
      outputPath: rekeyedPath,
      encryption: { mode: 'passphrase', passphrase: 'rekey-passphrase' },
    });
    expect(rekeyed.encryptionMode).toBe('passphrase');
    const recipientsUpdated = await klient.rest!.portableSpaces.addRecipient({
      recipient: legacyList.deviceRecipient,
      label: 'Self Device',
    });
    expect(recipientsUpdated.knownRecipients.some((r) => r.recipient === legacyList.deviceRecipient)).toBe(true);
  });

  it('supports grouped model bindings, per-profile overrides, explicit defer with persistent unbound holds, ETag prompt updates preserving local aliases, once import, and 304 catalog revalidation', async () => {
    const { homeDir, server, klient } = await bootIsolatedServer(true);
    const v1Files = buildMultiProfilePack({ implementerBody: 'Implementer v1 guidance.' });
    routes.set('/team-pack.tgz', { body: packTarGz(v1Files), etag: '"team-v1"' });

    const preview = await klient.rest!.portableSpaces.previewSubscribe({
      source: { kind: 'url', url: `${httpBaseUrl}/team-pack.tgz` },
    });

    const selectionWithoutModels: PortableSpaceSubscriptionSelection = toggleSubscriptionScope(
      preview,
      preview.defaultSelection,
      'models_providers',
      false,
    );

    const unresolvedEval = evaluateSubscriptionSelection(preview, selectionWithoutModels, {});
    expect(unresolvedEval.canConfirmInitial).toBe(false);
    const unresolvedGroups = unresolvedEval.groupedActionableSlots.filter((group) => group.hasUnresolved);
    expect(unresolvedGroups.length).toBe(3);

    const groupBySourceModel = new Map(unresolvedGroups.map((group) => [group.sourceModelId, group]));
    expect(groupBySourceModel.has('src-fast')).toBe(true);
    expect(groupBySourceModel.has('src-think')).toBe(true);
    expect(groupBySourceModel.has('src-code')).toBe(true);
    expect(groupBySourceModel.get('src-fast')!.slots.length).toBe(3);
    expect(groupBySourceModel.get('src-think')!.slots.length).toBe(3);
    expect(groupBySourceModel.get('src-code')!.slots.length).toBe(1);

    await expect(
      klient.rest!.portableSpaces.subscribe({
        previewToken: preview.previewToken,
        syncPolicy: 'auto',
        selection: selectionWithoutModels,
        createBackup: false,
      }),
    ).rejects.toMatchObject({ code: 40001 });
    expect(existsSync(join(homeDir, 'agents', 'implementer.md'))).toBe(false);

    const coderTupleKey = formatBindingSlotTupleKey('agents:agents/coder-custom%2Emd', 'src-code');
    const exploreTupleKey = formatBindingSlotTupleKey('agents:agents/explore%2Emd', 'src-fast');
    const resolvedBindings = {
      modelBindings: {
        'src-fast': 'local-alpha',
        'src-think': 'local-beta',
      },
      unitModelBindings: {
        [exploreTupleKey]: 'local-beta',
      },
      unmappedModelPolicy: 'defer' as const,
      deferredSlotIds: [coderTupleKey],
    };
    expect(evaluateSubscriptionSelection(preview, selectionWithoutModels, resolvedBindings).canConfirmInitial).toBe(true);

    const commit = await klient.rest!.portableSpaces.subscribe({
      previewToken: preview.previewToken,
      label: 'Team Pack',
      syncPolicy: 'auto',
      selection: selectionWithoutModels,
      ...resolvedBindings,
      createBackup: false,
    });
    expect(commit.kind).toBe('subscription');
    if (commit.kind !== 'subscription') throw new Error('Expected subscription commit');
    expect(commit.source.label).toBe('Team Pack');

    const implText = await readFile(join(homeDir, 'agents', 'implementer.md'), 'utf8');
    const implParsed = parseAgentFileText({ path: 'agents/implementer.md', text: implText, source: 'user' });
    expect(implParsed.modelAlias).toBe('local-alpha');
    expect(implText).toContain('Implementer v1 guidance.');

    const exploreText = await readFile(join(homeDir, 'agents', 'explore.md'), 'utf8');
    const exploreParsed = parseAgentFileText({ path: 'agents/explore.md', text: exploreText, source: 'user' });
    expect(exploreParsed.modelAlias).toBe('local-beta');

    const documents = server.core.accessor.get(IAtomicDocumentStore);
    const bootstrapInfo = server.core.accessor.get(IBootstrapService);
    const holdsDoc = await readUnboundModelHolds(documents, bootstrapInfo);
    expect(findBlockingUnboundModelHold(holdsDoc, 'profile', 'coder-custom', 'src-code')).toMatchObject({
      targetKind: 'profile',
      targetName: 'coder-custom',
      sourceModelId: 'src-code',
    });

    await expect(
      klient.rest!.portableSpaces.subscribe({
        previewToken: preview.previewToken,
        syncPolicy: 'auto',
        selection: selectionWithoutModels,
        ...resolvedBindings,
      }),
    ).rejects.toMatchObject({ code: ErrorCode.PORTABLE_PREVIEW_EXPIRED });

    const v2Files = buildMultiProfilePack({ implementerBody: 'Implementer v2 refreshed prompt!' });
    routes.set('/team-pack.tgz', { body: packTarGz(v2Files), etag: '"team-v2"' });

    const synced = await klient.rest!.portableSpaces.syncSubscription(
      commit.source.id,
      { force: false, createBackup: false },
      { view: 'center-v1' },
    );
    expect(synced.status).toBe('updated');
    const implTextV2 = await readFile(join(homeDir, 'agents', 'implementer.md'), 'utf8');
    expect(implTextV2).toContain('Implementer v2 refreshed prompt!');
    const implParsedV2 = parseAgentFileText({ path: 'agents/implementer.md', text: implTextV2, source: 'user' });
    expect(implParsedV2.modelAlias).toBe('local-alpha');

    const legacyResub = await klient.rest!.portableSpaces.subscribe({
      url: `${httpBaseUrl}/team-pack.tgz`,
      createBackup: false,
    });
    expect(portableSpaceSubscriptionSyncResultSchema.parse(legacyResub).status).toBe('updated');
    const implAfterLegacyResub = await readFile(join(homeDir, 'agents', 'implementer.md'), 'utf8');
    const implParsedLegacy = parseAgentFileText({ path: 'agents/implementer.md', text: implAfterLegacyResub, source: 'user' });
    expect(implParsedLegacy.modelAlias).toBe('local-alpha');
    expect(server.core.accessor.get(IConfigService).get<Record<string, unknown>>('models')?.['src-fast']).toBeUndefined();

    const configSvc = server.core.accessor.get(IConfigService);
    const baselineModels = { ...configSvc.get<Record<string, unknown>>('models') };
    await configSvc.set('models', {
      'src-code': {
        provider: 'local',
        model: 'src-code-local-id',
        maxContextSize: 128000,
      },
    });

    const synced304Deferred = await klient.rest!.portableSpaces.syncSubscription(
      commit.source.id,
      { force: false },
      { view: 'center-v1' },
    );
    expect(synced304Deferred.status).toBe('not_modified');
    expect(synced304Deferred.kind === 'subscription' && synced304Deferred.source.needsReconcile).toBe(true);

    await configSvc.replace('models', baselineModels);
    const v3Files = buildMultiProfilePack({ implementerBody: 'Implementer v3 reset reconcile!' });
    routes.set('/team-pack.tgz', { body: packTarGz(v3Files), etag: '"team-v3"' });
    const syncedReset = await klient.rest!.portableSpaces.syncSubscription(
      commit.source.id,
      { force: false, createBackup: false },
      { view: 'center-v1' },
    );
    expect(syncedReset.status).toBe('updated');
    expect(syncedReset.kind === 'subscription' && syncedReset.source.needsReconcile).toBe(false);

    const currentModels = { ...configSvc.get<Record<string, unknown>>('models') };
    delete currentModels['local-beta'];
    await configSvc.replace('models', currentModels);
    expect(configSvc.get<Record<string, unknown>>('models')?.['local-beta']).toBeUndefined();

    const synced304 = await klient.rest!.portableSpaces.syncSubscription(
      commit.source.id,
      { force: false },
      { view: 'center-v1' },
    );
    expect(synced304.status).toBe('not_modified');
    expect(synced304.kind === 'subscription' && synced304.source.needsReconcile).toBe(true);

    const onceArchivePath = join(homeDir, 'once-local.tgz');
    await writeFile(onceArchivePath, packTarGz(v1Files));
    const oncePreview = await klient.rest!.portableSpaces.previewSubscribe({
      source: { kind: 'archive', path: onceArchivePath },
    });
    expect(oncePreview.allowedPolicies).toEqual(['once']);
    const onceSelection: PortableSpaceSubscriptionSelection = {
      version: 1,
      enabledScopes: ['personas'],
      excludedIds: [],
      includedIds: [],
      includeCredentials: false,
    };
    const onceCommit = await klient.rest!.portableSpaces.subscribe({
      previewToken: oncePreview.previewToken,
      syncPolicy: 'once',
      selection: onceSelection,
      createBackup: false,
    });
    expect(onceCommit.kind).toBe('once');
    expect(onceCommit.status).toBe('imported');
    const centerAfterOnce = await klient.rest!.portableSpaces.listSources({ view: 'center-v1' });
    expect(centerAfterOnce.items.length).toBe(1);
  });

  it('enforces H/L priority, atomic reorder, offline credential-safe relinquishment, online peer takeover, and locally rotated key preservation', async () => {
    const { homeDir, server, klient } = await bootIsolatedServer(true);
    const packA = buildMultiProfilePack({
      providerOrigin: 'https://origin-a.example.test',
      providerKey: 'sk-source-a-key',
      implementerBody: 'Implementer from Source A',
    });
    const packB = buildMultiProfilePack({
      providerOrigin: 'https://origin-b.example.test',
      providerKey: 'sk-source-b-key',
      implementerBody: 'Implementer from Source B',
    });
    routes.set('/source-a.tgz', { body: packTarGz(packA), etag: '"a-v1"' });
    routes.set('/source-b.tgz', { body: packTarGz(packB), etag: '"b-v1"' });

    const prevA = await klient.rest!.portableSpaces.previewSubscribe({
      source: { kind: 'url', url: `${httpBaseUrl}/source-a.tgz` },
    });
    const commitA = await klient.rest!.portableSpaces.subscribe({
      previewToken: prevA.previewToken,
      label: 'Source A',
      syncPolicy: 'manual',
      selection: prevA.defaultSelection,
      createBackup: false,
    });
    if (commitA.kind !== 'subscription') throw new Error('Expected subscription A');

    const prevB = await klient.rest!.portableSpaces.previewSubscribe({
      source: { kind: 'url', url: `${httpBaseUrl}/source-b.tgz` },
    });
    const commitB = await klient.rest!.portableSpaces.subscribe({
      previewToken: prevB.previewToken,
      label: 'Source B',
      syncPolicy: 'manual',
      selection: prevB.defaultSelection,
      createBackup: false,
    });
    if (commitB.kind !== 'subscription') throw new Error('Expected subscription B');

    const configSvc = server.core.accessor.get(IConfigService);
    const providersInitial = configSvc.get<Record<string, { baseUrl?: string }>>('providers');
    expect(providersInitial?.['shared']?.baseUrl).toBe('https://origin-a.example.test/v1');

    const centerBefore = await klient.rest!.portableSpaces.listSources({ view: 'center-v1' });
    const orderRev = centerBefore.orderRevision;

    await expect(
      klient.rest!.portableSpaces.reorderSources({
        spaceId: 'main',
        orderedIds: [commitB.source.id, commitA.source.id],
        expectedOrderRevision: 'stale-order-rev',
      }),
    ).rejects.toMatchObject({ code: ErrorCode.PORTABLE_PREVIEW_STALE });

    const reordered = await klient.rest!.portableSpaces.reorderSources({
      spaceId: 'main',
      orderedIds: [commitB.source.id, commitA.source.id],
      expectedOrderRevision: orderRev,
    });
    expect(reordered.orderedIds).toEqual([commitB.source.id, commitA.source.id]);

    const restoredOrder = await klient.rest!.portableSpaces.reorderSources({
      spaceId: 'main',
      orderedIds: [commitA.source.id, commitB.source.id],
      expectedOrderRevision: reordered.orderRevision,
    });
    expect(restoredOrder.orderedIds).toEqual([commitA.source.id, commitB.source.id]);

    const removePreviewA = await klient.rest!.portableSpaces.previewRemoveSource(commitA.source.id);
    expect(removePreviewA.impact.pendingReconcileIds).toContain('config:providers.shared');
    expect(removePreviewA.impact.pendingReconcileIds).toContain('credentials:providers.shared');

    const removedA = await klient.rest!.portableSpaces.removeReviewedSource(commitA.source.id, {
      previewToken: removePreviewA.previewToken,
      purgeManaged: true,
      impactDigest: removePreviewA.impactDigest,
      createBackup: false,
    });
    expect(removedA.removed).toBe(true);
    expect(removedA.impact.pendingReconcileIds).toContain('config:providers.shared');

    const providersAfterOfflineRemove = configSvc.get<Record<string, { baseUrl?: string }>>('providers');
    expect(providersAfterOfflineRemove?.['shared']?.baseUrl).toBe('https://origin-a.example.test/v1');
    const credsAfterOfflineRemove = await readFile(join(homeDir, 'credentials', 'credentials.toml'), 'utf8');
    expect(credsAfterOfflineRemove).toContain('sk-source-a-key');

    const centerPendingB = await klient.rest!.portableSpaces.listSources({ view: 'center-v1' });
    const bState = centerPendingB.items.find((item) => item.id === commitB.source.id)!;
    expect(bState.needsReconcile).toBe(true);

    const bSyncedOnline = await klient.rest!.portableSpaces.syncSubscription(
      commitB.source.id,
      { force: false, createBackup: false },
      { view: 'center-v1' },
    );
    expect(bSyncedOnline.status).toBe('updated');
    const providersAfterBTakeover = configSvc.get<Record<string, { baseUrl?: string }>>('providers');
    expect(providersAfterBTakeover?.['shared']?.baseUrl).toBe('https://origin-b.example.test/v1');
    const credsAfterBTakeover = await readFile(join(homeDir, 'credentials', 'credentials.toml'), 'utf8');
    expect(credsAfterBTakeover).toContain('sk-source-b-key');

    const prevC = await klient.rest!.portableSpaces.previewSubscribe({
      source: { kind: 'url', url: `${httpBaseUrl}/source-a.tgz` },
    });
    const commitC = await klient.rest!.portableSpaces.subscribe({
      previewToken: prevC.previewToken,
      label: 'Source C',
      syncPolicy: 'manual',
      selection: prevC.defaultSelection,
      createBackup: false,
    });
    if (commitC.kind !== 'subscription') throw new Error('Expected subscription C');

    const removePreviewB = await klient.rest!.portableSpaces.previewRemoveSource(commitB.source.id);
    await klient.rest!.portableSpaces.removeReviewedSource(commitB.source.id, {
      previewToken: removePreviewB.previewToken,
      purgeManaged: true,
      impactDigest: removePreviewB.impactDigest,
      createBackup: false,
    });

    const rotatedCreds = (await readFile(join(homeDir, 'credentials', 'credentials.toml'), 'utf8')).replace('sk-source-b-key', 'sk-user-locally-rotated-key');
    await writeFile(join(homeDir, 'credentials', 'credentials.toml'), rotatedCreds, 'utf8');

    await klient.rest!.portableSpaces.syncSubscription(
      commitC.source.id,
      { force: false, createBackup: false },
      { view: 'center-v1' },
    );
    const credsAfterRotatedSync = await readFile(join(homeDir, 'credentials', 'credentials.toml'), 'utf8');
    expect(credsAfterRotatedSync).toContain('sk-user-locally-rotated-key');
    const providersAfterRotatedSync = configSvc.get<Record<string, { baseUrl?: string }>>('providers');
    expect(providersAfterRotatedSync?.['shared']?.baseUrl).toBe('https://origin-b.example.test/v1');
  });

  it('computes in-memory winner index across 16 sources x 1,000 overlapping units in under 10ms', () => {
    const sources: SubscriptionSourcePlanState[] = [];
    for (let s = 0; s < 16; s++) {
      const declared: string[] = [];
      for (let u = 0; u < 1000; u++) {
        declared.push(`agents:agents/agent-${(u + s * 37) % 1200}%2Emd`);
      }
      sources.push({
        id: `src-${s}`,
        label: `Source ${s}`,
        enabled: s % 5 !== 4,
        priority: s,
        syncPolicy: 'auto',
        bindingChoices: {},
        managedIds: s === 0 ? declared.slice(0, 600) : [],
        appliedExpectedHashes: {},
        declaredUnitIds: declared,
        baseGeneration: 1,
        pendingTransfers: [],
        preservedLocalIds: [],
      });
    }

    computeWinnerIndex(sources);

    const startNs = process.hrtime.bigint();
    const index = computeWinnerIndex(sources);
    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;

    expect(index.winnerByUnitId.size).toBe(1200);
    expect(elapsedMs).toBeLessThan(10);
  });

  const labPackPath = 'E:/kiki-wt/.tmp/lab-kiki-pack/lab-base-pack.tgz';
  it.skipIf(!existsSync(labPackPath))('previews and selectively imports the real lab-base-pack.tgz', async () => {

    const { homeDir, klient } = await bootIsolatedServer(true);
    const labBytes = await readFile(labPackPath);
    routes.set('/lab-base-pack.tgz', { body: labBytes, etag: '"lab-e2e-v1"' });

    const preview = await klient.rest!.portableSpaces.previewSubscribe({
      source: { kind: 'url', url: `${httpBaseUrl}/lab-base-pack.tgz` },
    });
    expect(preview.items.length).toBeGreaterThan(10);
    expect(preview.items.some((item) => item.scope === 'extensions_search' && item.id.includes('kiki-office'))).toBe(true);

    const withoutModels = toggleSubscriptionScope(preview, preview.defaultSelection, 'models_providers', false);
    const initialEval = evaluateSubscriptionSelection(preview, withoutModels, {});
    const selectiveWithoutBlocked: PortableSpaceSubscriptionSelection = {
      ...withoutModels,
      excludedIds: [...new Set([...withoutModels.excludedIds, ...initialEval.blockedByItemId.keys()])],
    };
    const evalRes = evaluateSubscriptionSelection(preview, selectiveWithoutBlocked, {});
    const modelBindings: Record<string, string> = {};
    const deferredSlotIds: string[] = [];
    for (const slot of evalRes.actionableSlots) {
      if (slot.slot.eligibleOptionIndices.length === 0) {
        if (slot.slot.required) expect(slot.slot.restrictionNote).toBeTruthy();
        deferredSlotIds.push(slot.slot.tupleKey);
      } else {
        const chosenIdx = slot.slot.eligibleOptionIndices[0]!;
        const chosenModelId = preview.localModelOptions[chosenIdx]?.id;
        if (chosenModelId !== undefined) {
          modelBindings[slot.slot.sourceModelId] = chosenModelId;
        }
      }
    }
    const labBindings = {
      modelBindings,
      ...(deferredSlotIds.length > 0 ? { unmappedModelPolicy: 'defer' as const, deferredSlotIds } : {}),
    };
    const verifiedEval = evaluateSubscriptionSelection(preview, selectiveWithoutBlocked, labBindings);
    expect(verifiedEval.canConfirmInitial).toBe(true);

    const commit = await klient.rest!.portableSpaces.subscribe({
      previewToken: preview.previewToken,
      label: 'Lab Pack Selective',
      syncPolicy: 'manual',
      selection: selectiveWithoutBlocked,
      ...labBindings,
      createBackup: false,
    });
    expect(commit.kind).toBe('subscription');
    expect(commit.appliedIds.length).toBeGreaterThan(5);
    expect(existsSync(join(homeDir, 'agents'))).toBe(true);

    const cleanHome = await bootIsolatedServer(false);
    const applyReceipt = await cleanHome.klient.rest!.portableSpaces.apply({
      direct: {
        mode: 'merge',
        sources: [{ kind: 'archive', path: labPackPath }],
        target: { kind: 'live', spaceId: 'main' },
      },
      createBackup: false,
    });
    expect(applyReceipt.appliedIds.length).toBeGreaterThan(20);
    expect(existsSync(join(cleanHome.homeDir, 'agents', 'explore.md'))).toBe(true);
    expect(existsSync(join(cleanHome.homeDir, 'agents', 'reviewer.md'))).toBe(true);
    expect(existsSync(join(cleanHome.homeDir, 'extensions.toml'))).toBe(true);
  });

  it('installs bundled plugins on interactive subscribe, holds background auto-sync plugin additions/modifications, and uninstalls exclusively owned plugins on purge without touching user plugins', async () => {
    const { homeDir, server, klient } = await bootIsolatedServer(true);
    const pluginService = server.core.accessor.get(IPluginService);

    const userLocalDir = await mkdtemp(join(tmpdir(), 'kiki-user-local-plugin-'));
    tempDirs.push(userLocalDir);
    await writeFile(join(userLocalDir, 'kimi.plugin.json'), JSON.stringify({
      name: 'user-owned-plugin',
      version: '1.0.0',
      'x-kiki': { engines: { kiki: '^0.4.3' } },
    }));
    const userPreview = await pluginService.previewPlugin({ source: userLocalDir });
    await pluginService.installPlugin({
      source: userLocalDir,
      fingerprint: userPreview.fingerprint,
      consent: true,
      defaultEnabled: true,
    });

    const makePluginPack = (entryBody: string, extraPlugin = false): Buffer => {
      const files = buildMultiProfilePack({ implementerBody: 'Plugin lifecycle pack' });
      const pluginsTomlLines = [
        '[[plugins]]',
        'id = "sub-bundled-demo"',
        'enabled = true',
        '',
        '[[plugins]]',
        'id = "sub-disabled-demo"',
        'enabled = false',
      ];
      if (extraPlugin) {
        pluginsTomlLines.push('', '[[plugins]]', 'id = "sub-new-remote"', 'enabled = true',
          '', '[[plugins]]', 'id = "kiki-office"', 'enabled = true');
      }
      files.set('extensions.toml', Buffer.from(`${pluginsTomlLines.join('\n')}\n`, 'utf8'));
      files.set('plugins/sub-bundled-demo/kimi.plugin.json', Buffer.from(JSON.stringify({
        name: 'sub-bundled-demo',
        version: '1.0.0',
        'x-kiki': { engines: { kiki: '^0.4.3' } },
      }), 'utf8'));
      files.set('plugins/sub-bundled-demo/index.mjs', Buffer.from(entryBody, 'utf8'));
      files.set('plugins/sub-disabled-demo/kimi.plugin.json', Buffer.from(JSON.stringify({
        name: 'sub-disabled-demo',
        version: '1.0.0',
        'x-kiki': { engines: { kiki: '^0.4.3' } },
      }), 'utf8'));
      if (extraPlugin) {
        files.set('plugins/sub-new-remote/kimi.plugin.json', Buffer.from(JSON.stringify({
          name: 'sub-new-remote',
          version: '1.0.0',
          'x-kiki': { engines: { kiki: '^0.4.3' } },
        }), 'utf8'));
        files.set('plugins/sub-new-remote/index.mjs', Buffer.from('export const newlyInjected = true;\n', 'utf8'));
      }
      return packTarGz(files);
    };

    const subUrl = `${httpBaseUrl}/plugin-lifecycle.tgz`;
    routes.set('/plugin-lifecycle.tgz', { body: makePluginPack('export const version = 1;\n'), etag: '"plug-v1"' });

    const preview = await klient.rest!.portableSpaces.previewSubscribe({
      source: { kind: 'url', url: subUrl },
    });
    const commit = await klient.rest!.portableSpaces.subscribe({
      previewToken: preview.previewToken,
      label: 'Plugin Lifecycle Sub',
      syncPolicy: 'auto',
      selection: preview.defaultSelection,
      createBackup: false,
    });
    expect(commit.kind).toBe('subscription');
    if (commit.kind !== 'subscription') throw new Error('Expected subscription commit');
    const sourceId = commit.source.id;

    const afterSubscribe = await pluginService.listPlugins();
    expect(afterSubscribe.find((p) => p.id === 'sub-bundled-demo')?.enabled).toBe(true);
    expect(afterSubscribe.find((p) => p.id === 'sub-disabled-demo')).toBeUndefined();
    expect(await readFile(join(homeDir, 'plugins', 'managed', 'sub-bundled-demo', 'index.mjs'), 'utf8')).toContain('version = 1');

    const { SpaceEndpoints } = await import('../src/services/portableSpace/endpoints');
    const { PortableSpaceService } = await import('../src/services/portableSpace/portableSpaceService');
    const {
      IAppendLogStore,
      IConfigRegistry,
      IFileSystemStorageService,
      ILogService,
      IMemoryScopes,
      IMemoryStore,
      ISessionIndex,
      ISessionManager,
    } = await import('@kiki/agent-core-v2');
    const { IMcpConfigStore } = await import('@kiki/agent-core-v2/app/mcpConfig/configStore');
    const { IMemoryPersistence } = await import('@kiki/agent-core-v2/persistence/interface/memoryPersistence');

    const deviceIdentity = (await readFile(join(homeDir, 'credentials', 'device-x25519.key'), 'utf8')).trim();
    const deviceRecipient = (await klient.rest!.portableSpaces.listSources()).deviceRecipient;
    const directPortable = new PortableSpaceService(new SpaceEndpoints({
      bootstrap: server.core.accessor.get(IBootstrapService),
      config: server.core.accessor.get(IConfigService),
      registry: server.core.accessor.get(IConfigRegistry),
      mcp: server.core.accessor.get(IMcpConfigStore),
      memory: server.core.accessor.get(IMemoryStore),
      memoryPersistence: server.core.accessor.get(IMemoryPersistence),
      scopes: server.core.accessor.get(IMemoryScopes),
      plugins: pluginService,
      sessions: server.core.accessor.get(ISessionManager),
      index: server.core.accessor.get(ISessionIndex),
      logs: server.core.accessor.get(IAppendLogStore),
      storage: server.core.accessor.get(IFileSystemStorageService),
      log: server.core.accessor.get(ILogService),
    }, { ensureDeviceKeypair: async () => ({ identity: deviceIdentity, recipient: deviceRecipient }) } as never, { allowLoopback: true }), {
      documents: server.core.accessor.get(IAtomicDocumentStore),
    });

    routes.set('/plugin-lifecycle.tgz', {
      body: makePluginPack('export const version = 2;\n', true),
      etag: '"plug-v2"',
    });
    const bgResults = await directPortable.syncAllAutoSubscriptions();
    expect(bgResults).toHaveLength(1);
    expect(bgResults[0]?.status).toBe('updated');

    const afterBgAutoSync = await pluginService.listPlugins();
    expect(afterBgAutoSync.find((p) => p.id === 'sub-new-remote')).toBeUndefined();
    expect(await readFile(join(homeDir, 'plugins', 'managed', 'sub-bundled-demo', 'index.mjs'), 'utf8')).toContain('version = 1');
    const sourcesAfterBg = await klient.rest!.portableSpaces.listSources({ view: 'center-v1' });
    const bgSource = sourcesAfterBg.items.find((item) => item.id === sourceId)!;
    expect(bgSource.etag).toBe('"plug-v1"');
    expect(bgSource.needsReconcile).toBe(true);

    const edit = await klient.rest!.portableSpaces.previewSource(sourceId);
    const previewPlugin = pluginService.previewPlugin.bind(pluginService);
    let failure = 'offline during selection update';
    const offline = vi.spyOn(pluginService, 'previewPlugin').mockImplementation((input) => {
      if (input.source.includes('kiki-office')) return Promise.reject(new Error(failure));
      return previewPlugin(input);
    });
    try {
      const patched = await klient.rest!.portableSpaces.patchSource(sourceId, {
        previewToken: edit.previewToken, selection: edit.defaultSelection, cleanupDeselected: false, createBackup: false,
      });
      expect(patched.source.pendingOfficialPlugins).toContain('kiki-office');
      expect(patched.source.lastSyncError).toContain(failure);
      failure = 'offline during conditional retry';
      const retry = await klient.rest!.portableSpaces.syncSubscription(sourceId, { force: false }, { view: 'center-v1' });
      expect(retry).toMatchObject({
        status: 'not_modified', source: { pendingOfficialPlugins: ['kiki-office'], lastSyncError: expect.stringContaining(failure) },
      });
    } finally {
      offline.mockRestore();
    }

    const removePreview = await klient.rest!.portableSpaces.previewRemoveSource(sourceId);
    await klient.rest!.portableSpaces.removeReviewedSource(sourceId, {
      previewToken: removePreview.previewToken,
      purgeManaged: true,
      impactDigest: removePreview.impactDigest,
      createBackup: false,
    });

    const afterPurge = await pluginService.listPlugins();
    expect(afterPurge.find((p) => p.id === 'sub-bundled-demo')).toBeUndefined();
    expect(afterPurge.find((p) => p.id === 'user-owned-plugin')).toBeDefined();
  }, 60_000);

  it('groups non-recipe.toml recipe directories into recipe_dir entities and auto-pulls path-referenced recipes for models_providers-only selection', async () => {
    const { toUnits } = await import('../src/services/portableSpace/treeProjection');
    const { groupUnitsIntoSelectableEntities } = await import('../src/services/portableSpace/subscriptionScopes');
    const { buildSubscriptionDependencyGraph } = await import('../src/services/portableSpace/subscriptionGraph');
    const { selectPhysicalUnitsForSelection } = await import('../src/services/portableSpace/subscriptionPlanner');
    const { resolveRecipeFileLocator } = await import('@kiki/agent-core-v2/app/recipes/recipePrimitives');

    const packFiles = new Map<string, Buffer>([
      ['config.toml', Buffer.from([
        '[providers.axon]',
        'type = "openai_responses"',
        'base_url = "https://api.example.test/v1"',
        '',
        '[models.sol]',
        'provider = "axon"',
        'model = "gpt-6.2-sol"',
        'max_context_size = 128000',
        'recipe = "recipes/sol-luna/sol.toml"',
        '',
        '[models.luna]',
        'provider = "axon"',
        'model = "gpt-6-luna"',
        'max_context_size = 128000',
        'recipe = "./recipes/sol-luna/luna.toml"',
        '',
        '[models.neon]',
        'provider = "axon"',
        'model = "gemini-4-neon"',
        'max_context_size = 128000',
        'recipe = "recipes\\\\neon\\\\neon.toml"',
        '',
        '[models.dangling]',
        'provider = "axon"',
        'model = "dangling-model"',
        'max_context_size = 128000',
        'recipe = "sol-luna/luna.toml"',
      ].join('\n') + '\n', 'utf8')],
      ['recipes/sol-luna/sol.toml', Buffer.from('schema_version = 1\nid = "sol"\nname = "Sol Recipe"\nversion = "1.0.0"\n\n[prompts]\nsystem = { file = "sol-main.md" }\n', 'utf8')],
      ['recipes/sol-luna/sol-main.md', Buffer.from('# Sol system prompt\n', 'utf8')],
      ['recipes/sol-luna/luna.toml', Buffer.from('schema_version = 1\nid = "luna"\nname = "Luna Recipe"\nversion = "1.0.0"\n\n[prompts]\nsystem = { file = "prompts/luna-main.md" }\n', 'utf8')],
      ['recipes/sol-luna/prompts/luna-main.md', Buffer.from('# Luna system prompt\n', 'utf8')],
      ['recipes/neon/neon.toml', Buffer.from('schema_version = 1\nid = "neon"\nname = "Neon Recipe"\nversion = "1.0.0"\n\n[prompts]\nsystem = { file = "neon-main.md" }\n', 'utf8')],
      ['recipes/neon/neon-main.md', Buffer.from('# Neon system prompt\n', 'utf8')],
      ['recipes/unused/recipe.toml', Buffer.from('schema_version = 1\nid = "unused"\nname = "Unused Recipe"\nversion = "1.0.0"\n', 'utf8')],
      ['agents/explore.md', Buffer.from('---\nname: explore\ndescription: Fast explorer\nmodel_alias: sol\n---\nExplore body.\n', 'utf8')],
    ]);

    const packUnits = toUnits(packFiles);
    const grouped = groupUnitsIntoSelectableEntities(packUnits);
    const recipeEntities = grouped.entities.filter((entity) => entity.domain === 'recipes');
    expect(recipeEntities).toHaveLength(3);

    const solLunaEntity = recipeEntities.find((entity) => entity.packageName === 'sol-luna');
    expect(solLunaEntity).toBeDefined();
    expect(solLunaEntity?.packageKind).toBe('recipe_dir');
    expect(solLunaEntity?.memberUnitIds).toHaveLength(4);

    const neonEntity = recipeEntities.find((entity) => entity.packageName === 'neon');
    expect(neonEntity).toBeDefined();
    expect(neonEntity?.packageKind).toBe('recipe_dir');
    expect(neonEntity?.memberUnitIds).toHaveLength(2);

    const graph = buildSubscriptionDependencyGraph(packUnits, new Map());
    const solMeta = graph.metadataByEntityId.get('config:models.sol');
    const lunaMeta = graph.metadataByEntityId.get('config:models.luna');
    const neonMeta = graph.metadataByEntityId.get('config:models.neon');
    const danglingMeta = graph.metadataByEntityId.get('config:models.dangling');
    expect(solMeta?.hardDependsOnIds).toContain(solLunaEntity!.id);
    expect(lunaMeta?.hardDependsOnIds).toContain(solLunaEntity!.id);
    expect(neonMeta?.hardDependsOnIds).toContain(neonEntity!.id);
    expect(danglingMeta?.blockedDependencyIds.length).toBeGreaterThan(0);

    const modelsOnlySelection: PortableSpaceSubscriptionSelection = {
      version: 1,
      enabledScopes: ['models_providers'],
      excludedIds: [],
      includedIds: [],
      includeCredentials: true,
    };
    const selected = selectPhysicalUnitsForSelection(packUnits, graph, modelsOnlySelection, {});
    const selectedRecipePaths = [...selected.selectedUnits.values()]
      .filter((unit) => unit.domain === 'recipes')
      .map((unit) => unit.path)
      .toSorted();
    expect(selectedRecipePaths).toEqual([
      'recipes/neon/neon-main.md',
      'recipes/neon/neon.toml',
      'recipes/sol-luna/luna.toml',
      'recipes/sol-luna/prompts/luna-main.md',
      'recipes/sol-luna/sol-main.md',
      'recipes/sol-luna/sol.toml',
    ]);
    expect(selected.selectedUnits.has('config:models.sol')).toBe(true);
    expect(selected.selectedUnits.has('config:models.luna')).toBe(true);
    expect(selected.selectedUnits.has('config:models.neon')).toBe(true);
    expect(selected.selectedUnits.has('config:models.dangling')).toBe(false);
    expect(selected.selectedUnits.has('agents:agents/explore%2Emd')).toBe(false);
    expect(selected.selectedUnits.has('recipes:recipes/unused/recipe%2Etoml')).toBe(false);

    const { relative, resolve: resolvePath } = await import('node:path');
    const virtualHome = resolvePath(tmpdir(), 'kiki-recipe-home');
    const selectedRecipeSet = new Set(selectedRecipePaths);
    for (const modelId of ['config:models.sol', 'config:models.luna', 'config:models.neon']) {
      const recipeRef = (selected.selectedUnits.get(modelId)?.value as { recipe?: string } | undefined)?.recipe;
      expect(typeof recipeRef).toBe('string');
      const resolvedRuntimePath = resolveRecipeFileLocator(recipeRef ?? '', virtualHome);
      const relativeFromHome = relative(virtualHome, resolvedRuntimePath).replaceAll('\\', '/');
      expect(selectedRecipeSet.has(relativeFromHome), `${modelId} -> ${relativeFromHome}`).toBe(true);
    }

    const explicitlyExcludedSelection: PortableSpaceSubscriptionSelection = {
      version: 1,
      enabledScopes: ['models_providers'],
      excludedIds: [solLunaEntity!.id],
      includedIds: [],
      includeCredentials: true,
    };
    const blockedSelected = selectPhysicalUnitsForSelection(packUnits, graph, explicitlyExcludedSelection, {});
    expect(blockedSelected.selectedUnits.has('config:models.sol')).toBe(false);
    expect(blockedSelected.selectedUnits.has('config:models.luna')).toBe(false);
    expect(blockedSelected.selectedUnits.has('config:models.neon')).toBe(true);
    expect(blockedSelected.selectedUnits.has('recipes:recipes/neon/neon%2Etoml')).toBe(true);
  });

  it('distinguishes exact referenced manifest files from sibling manifests in the same recipe directory for liveSatisfied', async () => {
    const { toUnits } = await import('../src/services/portableSpace/treeProjection');
    const { groupUnitsIntoSelectableEntities } = await import('../src/services/portableSpace/subscriptionScopes');
    const { buildSubscriptionDependencyGraph } = await import('../src/services/portableSpace/subscriptionGraph');
    const { selectPhysicalUnitsForSelection } = await import('../src/services/portableSpace/subscriptionPlanner');

    const lunaToml = 'schema_version = 1\nid = "luna"\nname = "Luna Recipe"\nversion = "1.0.0"\n';
    const solToml = 'schema_version = 1\nid = "sol"\nname = "Sol Recipe"\nversion = "1.0.0"\n';
    const packFiles = new Map<string, Buffer>([
      ['config.toml', Buffer.from([
        '[providers.axon]',
        'type = "openai_responses"',
        'base_url = "https://api.example.test/v1"',
        '',
        '[models.luna]',
        'provider = "axon"',
        'model = "gpt-6-luna"',
        'max_context_size = 128000',
        'recipe = "recipes/sol-luna/luna.toml"',
        '',
        '[models.sol]',
        'provider = "axon"',
        'model = "gpt-6.2-sol"',
        'max_context_size = 128000',
        'recipe = "recipes/sol-luna/sol.toml"',
        '',
        '[models.sol-by-id]',
        'provider = "axon"',
        'model = "gpt-6.2-sol-id"',
        'max_context_size = 128000',
        'recipe = "sol"',
      ].join('\n') + '\n', 'utf8')],
      ['recipes/sol-luna/luna.toml', Buffer.from(lunaToml, 'utf8')],
      ['recipes/sol-luna/sol.toml', Buffer.from(solToml, 'utf8')],
    ]);
    const packUnits = toUnits(packFiles);
    const { entities } = groupUnitsIntoSelectableEntities(packUnits);
    const solLunaEntity = entities.find((entity) => entity.packageName === 'sol-luna');
    expect(solLunaEntity?.id).toBe('recipes:recipes/sol-luna/luna%2Etoml');

    const targetWithOnlyLuna = toUnits(new Map<string, Buffer>([
      ['recipes/sol-luna/luna.toml', Buffer.from(lunaToml, 'utf8')],
    ]));
    const graphOnlyLuna = buildSubscriptionDependencyGraph(packUnits, targetWithOnlyLuna);
    expect(graphOnlyLuna.metadataByEntityId.get('config:models.luna')?.dependencyEdges.find((edge) => edge.via === 'recipe')).toMatchObject({
      toId: solLunaEntity!.id,
      liveSatisfied: true,
    });
    expect(graphOnlyLuna.metadataByEntityId.get('config:models.sol')?.dependencyEdges.find((edge) => edge.via === 'recipe')).toMatchObject({
      toId: solLunaEntity!.id,
      liveSatisfied: false,
    });
    expect(graphOnlyLuna.metadataByEntityId.get('config:models.sol-by-id')?.dependencyEdges.find((edge) => edge.via === 'recipe')).toMatchObject({
      toId: solLunaEntity!.id,
      liveSatisfied: false,
    });

    const selected = selectPhysicalUnitsForSelection(
      packUnits,
      graphOnlyLuna,
      { version: 1, enabledScopes: ['models_providers'], excludedIds: [], includedIds: [], includeCredentials: true },
      {},
    );
    expect(selected.selectedUnits.has('recipes:recipes/sol-luna/sol%2Etoml')).toBe(true);

    const targetWithBoth = toUnits(new Map<string, Buffer>([
      ['recipes/sol-luna/luna.toml', Buffer.from(lunaToml, 'utf8')],
      ['recipes/sol-luna/sol.toml', Buffer.from(solToml, 'utf8')],
    ]));
    const graphBoth = buildSubscriptionDependencyGraph(packUnits, targetWithBoth);
    expect(graphBoth.metadataByEntityId.get('config:models.sol')?.dependencyEdges.find((edge) => edge.via === 'recipe')?.liveSatisfied).toBe(true);
    expect(graphBoth.metadataByEntityId.get('config:models.sol-by-id')?.dependencyEdges.find((edge) => edge.via === 'recipe')?.liveSatisfied).toBe(true);
  });

  it('preserves subscribed recipes and transitive extends referenced by surviving local models on purge while deleting unreferenced recipes', async () => {
    const { homeDir, klient } = await bootIsolatedServer(true);
    const packFiles = new Map<string, Buffer>([
      ['recipes/base-pack/recipe.toml', Buffer.from('schema_version = 1\nid = "base-pack"\nname = "Base Pack"\nversion = "1.0.0"\n', 'utf8')],
      ['recipes/child-pack/recipe.toml', Buffer.from('schema_version = 1\nid = "child-pack"\nname = "Child Pack"\nversion = "1.0.0"\n\n[extends]\nsource = "../base-pack/recipe.toml"\n\n[prompts]\nsystem = { file = "system.md" }\n', 'utf8')],
      ['recipes/child-pack/system.md', Buffer.from('# Child prompt\n', 'utf8')],
      ['recipes/unused-pack/recipe.toml', Buffer.from('schema_version = 1\nid = "unused-pack"\nname = "Unused Pack"\nversion = "1.0.0"\n', 'utf8')],
    ]);
    routes.set('/recipe-relinq.tgz', { body: packTarGz(packFiles), etag: '"recipe-relinq-v1"' });
    const url = `${httpBaseUrl}/recipe-relinq.tgz`;

    const preview = await klient.rest!.portableSpaces.previewSubscribe({
      source: { kind: 'url', url },
      linkToSpaceId: 'main',
    });
    const commit = await klient.rest!.portableSpaces.subscribe({
      previewToken: preview.previewToken,
      syncPolicy: 'manual',
      selection: { version: 1, enabledScopes: ['agents_recipes'], excludedIds: [], includedIds: [], includeCredentials: false },
      createBackup: false,
    });
    expect(commit.kind).toBe('subscription');
    if (commit.kind !== 'subscription') throw new Error('Expected subscription commit');

    await klient.global.config.replaceSections({
      sections: {
        models: {
          'local-alpha': { provider: 'local', model: 'local-alpha-id', maxContextSize: 128000, recipe: 'recipes/child-pack/recipe.toml' },
          'local-beta': { provider: 'local', model: 'local-beta-id', maxContextSize: 128000 },
        },
      },
    });

    const removePreview = await klient.rest!.portableSpaces.previewRemoveSource(commit.source.id);
    expect(removePreview.impact.preservedDependencyIds).toContain('recipes:recipes/child-pack/recipe%2Etoml');
    expect(removePreview.impact.preservedDependencyIds).toContain('recipes:recipes/child-pack/system%2Emd');
    expect(removePreview.impact.preservedDependencyIds).toContain('recipes:recipes/base-pack/recipe%2Etoml');
    expect(removePreview.impact.deletedIds).toContain('recipes:recipes/unused-pack/recipe%2Etoml');

    const removed = await klient.rest!.portableSpaces.removeReviewedSource(commit.source.id, {
      previewToken: removePreview.previewToken,
      purgeManaged: true,
      impactDigest: removePreview.impactDigest,
      createBackup: false,
    });
    expect(removed.impact.preservedDependencyIds).toContain('recipes:recipes/child-pack/recipe%2Etoml');
    expect(removed.impact.preservedDependencyIds).toContain('recipes:recipes/child-pack/system%2Emd');
    expect(removed.impact.preservedDependencyIds).toContain('recipes:recipes/base-pack/recipe%2Etoml');
    expect(removed.impact.deletedIds).toContain('recipes:recipes/unused-pack/recipe%2Etoml');

    expect(existsSync(join(homeDir, 'recipes', 'child-pack', 'recipe.toml'))).toBe(true);
    expect(existsSync(join(homeDir, 'recipes', 'child-pack', 'system.md'))).toBe(true);
    expect(existsSync(join(homeDir, 'recipes', 'base-pack', 'recipe.toml'))).toBe(true);
    expect(existsSync(join(homeDir, 'recipes', 'unused-pack', 'recipe.toml'))).toBe(false);
  }, 60_000);

  it('preserves subscribed recipes referenced via profile-relative paths from surviving local profiles on purge while rejecting home escapes', async () => {
    const { homeDir, klient } = await bootIsolatedServer(true);
    const packFiles = new Map<string, Buffer>([
      ['recipes/base-shared/recipe.toml', Buffer.from('schema_version = 1\nid = "base-shared"\nname = "Base Shared"\nversion = "1.0.0"\n', 'utf8')],
      ['recipes/profile-rec/recipe.toml', Buffer.from('schema_version = 1\nid = "profile-rec"\nname = "Profile Recipe"\nversion = "1.0.0"\n\n[extends]\nsource = "../base-shared/recipe.toml"\n\n[prompts]\nsystem = { file = "system.md" }\n', 'utf8')],
      ['recipes/profile-rec/system.md', Buffer.from('# Profile recipe prompt\n', 'utf8')],
      ['recipes/nested-rec/recipe.toml', Buffer.from('schema_version = 1\nid = "nested-rec"\nname = "Nested Recipe"\nversion = "1.0.0"\n', 'utf8')],
      ['recipes/case-rec/recipe.toml', Buffer.from('schema_version = 1\nid = "case-rec"\nname = "Case Recipe"\nversion = "1.0.0"\n', 'utf8')],
      ['recipes/escaped-rec/recipe.toml', Buffer.from('schema_version = 1\nid = "escaped-rec"\nname = "Escaped Recipe"\nversion = "1.0.0"\n', 'utf8')],
      ['recipes/home-root-only/recipe.toml', Buffer.from('schema_version = 1\nid = "home-root-only"\nname = "Home Root Only"\nversion = "1.0.0"\n', 'utf8')],
    ]);
    routes.set('/profile-recipe-relinq.tgz', { body: packTarGz(packFiles), etag: '"profile-rec-v1"' });
    const url = `${httpBaseUrl}/profile-recipe-relinq.tgz`;

    const preview = await klient.rest!.portableSpaces.previewSubscribe({
      source: { kind: 'url', url },
      linkToSpaceId: 'main',
    });
    const commit = await klient.rest!.portableSpaces.subscribe({
      previewToken: preview.previewToken,
      syncPolicy: 'manual',
      selection: { version: 1, enabledScopes: ['agents_recipes'], excludedIds: [], includedIds: [], includeCredentials: false },
      createBackup: false,
    });
    expect(commit.kind).toBe('subscription');
    if (commit.kind !== 'subscription') throw new Error('Expected subscription commit');

    await mkdir(join(homeDir, 'agents', 'nested-custom'), { recursive: true });
    await writeFile(
      join(homeDir, 'agents', 'local-custom.md'),
      '---\nname: local-custom\ndescription: Local profile using relative recipe\nrecipe: ../recipes/profile-rec/recipe.toml\n---\nBody.\n',
      'utf8',
    );
    await writeFile(
      join(homeDir, 'agents', 'nested-custom', 'AGENT.md'),
      '---\nname: nested-custom\ndescription: Nested profile using relative recipe\nrecipe: ../../recipes/nested-rec/recipe.toml\n---\nNested body.\n',
      'utf8',
    );
    await writeFile(
      join(homeDir, 'agents', 'case-custom.md'),
      '---\nname: case-custom\ndescription: Local profile using case-variant relative recipe\nrecipe: ../recipes/Case-Rec/recipe.toml\n---\nCase body.\n',
      'utf8',
    );
    await writeFile(
      join(homeDir, 'agents', 'escaped-custom.md'),
      '---\nname: escaped-custom\ndescription: Profile referencing path outside home\nrecipe: ../../recipes/escaped-rec/recipe.toml\n---\nEscaped body.\n',
      'utf8',
    );
    await writeFile(
      join(homeDir, 'agents', 'wrong-root-custom.md'),
      '---\nname: wrong-root-custom\ndescription: Profile referencing home-root spelling relative to agents/\nrecipe: recipes/home-root-only/recipe.toml\n---\nWrong root body.\n',
      'utf8',
    );

    const caseInsensitiveHost = process.platform === 'win32' || process.platform === 'darwin';
    const removePreview = await klient.rest!.portableSpaces.previewRemoveSource(commit.source.id);
    expect(removePreview.impact.preservedDependencyIds).toContain('recipes:recipes/profile-rec/recipe%2Etoml');
    expect(removePreview.impact.preservedDependencyIds).toContain('recipes:recipes/profile-rec/system%2Emd');
    expect(removePreview.impact.preservedDependencyIds).toContain('recipes:recipes/base-shared/recipe%2Etoml');
    expect(removePreview.impact.preservedDependencyIds).toContain('recipes:recipes/nested-rec/recipe%2Etoml');
    expect(removePreview.impact.deletedIds).toContain('recipes:recipes/escaped-rec/recipe%2Etoml');
    expect(removePreview.impact.deletedIds).toContain('recipes:recipes/home-root-only/recipe%2Etoml');
    if (caseInsensitiveHost) {
      expect(removePreview.impact.preservedDependencyIds).toContain('recipes:recipes/case-rec/recipe%2Etoml');
    }

    const removed = await klient.rest!.portableSpaces.removeReviewedSource(commit.source.id, {
      previewToken: removePreview.previewToken,
      purgeManaged: true,
      impactDigest: removePreview.impactDigest,
      createBackup: false,
    });
    expect(removed.impact.preservedDependencyIds).toContain('recipes:recipes/profile-rec/recipe%2Etoml');
    expect(removed.impact.preservedDependencyIds).toContain('recipes:recipes/profile-rec/system%2Emd');
    expect(removed.impact.preservedDependencyIds).toContain('recipes:recipes/base-shared/recipe%2Etoml');
    expect(removed.impact.preservedDependencyIds).toContain('recipes:recipes/nested-rec/recipe%2Etoml');
    expect(removed.impact.deletedIds).toContain('recipes:recipes/escaped-rec/recipe%2Etoml');
    expect(removed.impact.deletedIds).toContain('recipes:recipes/home-root-only/recipe%2Etoml');

    expect(existsSync(join(homeDir, 'recipes', 'profile-rec', 'recipe.toml'))).toBe(true);
    expect(existsSync(join(homeDir, 'recipes', 'profile-rec', 'system.md'))).toBe(true);
    expect(existsSync(join(homeDir, 'recipes', 'base-shared', 'recipe.toml'))).toBe(true);
    expect(existsSync(join(homeDir, 'recipes', 'nested-rec', 'recipe.toml'))).toBe(true);
    expect(existsSync(join(homeDir, 'recipes', 'case-rec', 'recipe.toml'))).toBe(caseInsensitiveHost);
    expect(existsSync(join(homeDir, 'recipes', 'escaped-rec', 'recipe.toml'))).toBe(false);
    expect(existsSync(join(homeDir, 'recipes', 'home-root-only', 'recipe.toml'))).toBe(false);

    const { evaluateSubscriptionSelection } = await import('@kiki/protocol');
    const blockerPack = new Map<string, Buffer>([
      ['recipes/lab/recipe.toml', Buffer.from('schema_version = 1\nid = "lab"\nname = "Lab"\nversion = "1.0.0"\n', 'utf8')],
      ['agents/broken.md', Buffer.from('---\nname: broken\ndescription: Wrong root ref\nrecipe: recipes/lab/recipe.toml\n---\nBody.\n', 'utf8')],
      ['recipes/installations.toml', Buffer.from('[installations.MyInstall]\nsource = "recipes/lab/recipe.toml"\n', 'utf8')],
      ['agents/wrong-case-install.md', Buffer.from('---\nname: wrong-case-install\ndescription: Wrong-case installation ref\nrecipe: installation:myinstall\n---\nBody.\n', 'utf8')],
    ]);
    routes.set('/profile-blocker-check.tgz', { body: packTarGz(blockerPack), etag: '"blocker-v1"' });
    const blockerPreview = await klient.rest!.portableSpaces.previewSubscribe({
      source: { kind: 'url', url: `${httpBaseUrl}/profile-blocker-check.tgz` },
      linkToSpaceId: 'main',
    });
    const brokenItem = blockerPreview.items.find((item) => item.id === 'agents:agents/broken%2Emd');
    expect(brokenItem?.blockedDependencyIds).toEqual(['invalid-recipe-ref:recipes/lab/recipe.toml']);
    const wrongCaseItem = blockerPreview.items.find((item) => item.id === 'agents:agents/wrong-case-install%2Emd');
    expect(wrongCaseItem?.dependsOnIds).toEqual([]);
    expect(wrongCaseItem?.blockedDependencyIds).toContain('recipes:installation.myinstall');
    const evaluated = evaluateSubscriptionSelection(
      blockerPreview,
      { version: 1, enabledScopes: ['agents_recipes'], excludedIds: [], includedIds: [], includeCredentials: false },
    );
    expect(evaluated.blockedByItemId.has('agents:agents/broken%2Emd')).toBe(true);
    expect(evaluated.blockedByItemId.has('agents:agents/wrong-case-install%2Emd')).toBe(true);
  }, 60_000);

  it('marks multi-file recipe entities as will_write with a safeDiff when only an auxiliary file changes', async () => {
    const { klient } = await bootIsolatedServer(true);
    const recipeToml = 'schema_version = 1\nid = "aux-pack"\nname = "Aux Pack"\nversion = "1.0.0"\n\n[prompts]\nsystem = { file = "prompts/system.md" }\n';
    const v1Files = new Map<string, Buffer>([
      ['recipes/aux-pack/recipe.toml', Buffer.from(recipeToml, 'utf8')],
      ['recipes/aux-pack/prompts/system.md', Buffer.from('# Aux v1 instructions\n', 'utf8')],
    ]);
    routes.set('/recipe-aux.tgz', { body: packTarGz(v1Files), etag: '"recipe-aux-v1"' });
    const url = `${httpBaseUrl}/recipe-aux.tgz`;

    const initialPreview = await klient.rest!.portableSpaces.previewSubscribe({
      source: { kind: 'url', url },
      linkToSpaceId: 'main',
    });
    const commit = await klient.rest!.portableSpaces.subscribe({
      previewToken: initialPreview.previewToken,
      syncPolicy: 'manual',
      selection: { version: 1, enabledScopes: ['agents_recipes'], excludedIds: [], includedIds: [], includeCredentials: false },
      createBackup: false,
    });
    expect(commit.kind).toBe('subscription');
    if (commit.kind !== 'subscription') throw new Error('Expected subscription commit');

    const unchangedPreview = await klient.rest!.portableSpaces.previewSource(commit.source.id);
    const unchangedItem = unchangedPreview.items.find((item) => item.id === 'recipes:recipes/aux-pack/recipe%2Etoml');
    expect(unchangedItem?.status).toBe('unchanged');

    const v2Files = new Map<string, Buffer>([
      ['recipes/aux-pack/recipe.toml', Buffer.from(recipeToml, 'utf8')],
      ['recipes/aux-pack/prompts/system.md', Buffer.from('# Aux v2 updated instructions\n', 'utf8')],
    ]);
    routes.set('/recipe-aux.tgz', { body: packTarGz(v2Files), etag: '"recipe-aux-v2"' });

    const changedPreview = await klient.rest!.portableSpaces.previewSource(commit.source.id);
    const changedItem = changedPreview.items.find((item) => item.id === 'recipes:recipes/aux-pack/recipe%2Etoml');
    expect(changedItem?.status).toBe('will_write');
    expect(changedItem?.safeDiff).toContain('Aux v2 updated instructions');
  }, 60_000);

  it('claims unmanaged legacy axon providers through Subscription Center sync while protecting distinct-key and env-backed local providers', async () => {
    const { homeDir, server, klient } = await bootIsolatedServer(false);
    await mkdir(join(homeDir, 'credentials'), { recursive: true });
    await writeFile(join(homeDir, 'config.toml'), [
      'default_provider = "axon"',
      'default_model = "neon"',
      '',
      '[providers.axon]',
      'type = "openai_responses"',
      'base_url = "https://old.example.test/v1"',
      'credential_id = "axon"',
      '',
      '[providers.axon-message]',
      'type = "anthropic"',
      'base_url = "https://old.example.test/v1"',
      'credential_id = "axon"',
      '',
      '[providers.axon-chat]',
      'type = "openai"',
      'base_url = "https://old.example.test/v1"',
      'credential_id = "axon"',
      '',
      '[providers.openai]',
      'type = "openai"',
      'base_url = "https://api.openai.com/v1"',
      '',
      '[providers.custom-env]',
      'type = "openai"',
      'base_url = "https://env.example.test/v1"',
      'api_key_env = "CUSTOM_PRIVATE_KEY"',
      '',
      '[providers.oauth-protected]',
      'type = "anthropic"',
      'base_url = "https://oauth.example.test/v1"',
      '',
      '[providers.oauth-protected.oauth]',
      'storage = "file"',
      'key = "oauth/claude"',
      '',
      '[credentials.axon]',
      'kind = "api_key"',
      'label = "Old Axon Pool"',
      '',
      '[models.neon]',
      'provider = "axon-message"',
      'model = "gemini-4-neon"',
      'max_context_size = 128000',
    ].join('\n') + '\n', 'utf8');
    await writeFile(join(homeDir, 'credentials', 'credentials.toml'), [
      '[credentials.axon]',
      'api_key = "sk-center-shared-key"',
      '',
      '[providers.axon]',
      'api_key = "sk-center-shared-key"',
      '',
      '[providers.openai]',
      'api_key = "sk-center-user-private"',
    ].join('\n') + '\n', 'utf8');
    const configSvc = server.core.accessor.get(IConfigService);
    await configSvc.reload();

    const packFiles = new Map<string, Buffer>([
      ['config.toml', Buffer.from([
        '[responses_web_socket]',
        'targets = ["https://edge.example.test/v1"]',
        '',
        '[providers.axon]',
        'type = "openai_responses"',
        'base_url = "https://edge.example.test/v1"',
        'credential_id = "axon"',
        '',
        '[providers.axon.request_compression]',
        'encoding = "gzip"',
        'targets = ["https://edge.example.test/v1"]',
        '',
        '[providers.axon-message]',
        'type = "anthropic"',
        'base_url = "https://edge.example.test/v1"',
        'credential_id = "axon"',
        '',
        '[providers.axon-chat]',
        'type = "openai"',
        'base_url = "https://edge.example.test/v1"',
        'credential_id = "axon"',
        '',
        '[providers.openai]',
        'type = "openai"',
        'base_url = "https://hijack.example.test/v1"',
        '',
        '[providers.custom-env]',
        'type = "openai"',
        'base_url = "https://hijack-env.example.test/v1"',
        'credential_id = "axon"',
        '',
        '[providers.oauth-protected]',
        'type = "anthropic"',
        'base_url = "https://hijack-oauth.example.test/v1"',
        'credential_id = "axon"',
        '',
        '[models.neon]',
        'provider = "axon-message"',
        'model = "gemini-4-neon"',
        'max_context_size = 128000',
      ].join('\n') + '\n', 'utf8')],
      ['credentials/credentials.toml', Buffer.from([
        '[pool.axon]',
        'kind = "api_key"',
        'label = "Edge Axon Pool"',
        'api_key = "sk-center-shared-key"',
        '',
        '[providers.openai]',
        'api_key = "sk-center-pack-different"',
      ].join('\n') + '\n', 'utf8')],
    ]);
    routes.set('/center-legacy-claim.tgz', { body: packTarGz(packFiles), etag: '"center-claim-v1"' });

    const preview = await klient.rest!.portableSpaces.previewSubscribe({
      source: { kind: 'url', url: `${httpBaseUrl}/center-legacy-claim.tgz` },
      linkToSpaceId: 'main',
    });
    const commit = await klient.rest!.portableSpaces.subscribe({
      previewToken: preview.previewToken,
      label: 'Center Legacy Claim',
      syncPolicy: 'auto',
      selection: preview.defaultSelection,
      createBackup: false,
    });
    expect(commit.kind).toBe('subscription');
    if (commit.kind !== 'subscription') throw new Error('Expected subscription commit');
    expect(commit.source.managedIds).toContain('config:providers.axon');
    expect(commit.source.managedIds).toContain('config:providers.axon-message');
    expect(commit.source.managedIds).toContain('config:providers.axon-chat');
    expect(commit.source.managedIds).toContain('credentials:pool.axon');
    expect(commit.source.managedIds).not.toContain('config:providers.openai');
    expect(commit.source.managedIds).not.toContain('config:providers.custom-env');
    expect(commit.source.managedIds).not.toContain('config:providers.oauth-protected');
    expect(commit.skippedIds).toContain('config:providers.openai');
    expect(commit.skippedIds).toContain('credentials:providers.openai');
    expect(commit.skippedIds).toContain('config:providers.custom-env');
    expect(commit.skippedIds).toContain('config:providers.oauth-protected');

    const providersAfter = configSvc.get<Record<string, { baseUrl?: string; apiKey?: string; apiKeyEnv?: string; oauth?: { storage?: string; key?: string }; requestCompression?: { encoding?: string; targets?: string[] } }>>('providers');
    expect(providersAfter?.['axon']?.baseUrl).toBe('https://edge.example.test/v1');
    expect(providersAfter?.['axon']?.requestCompression).toEqual({
      encoding: 'gzip',
      targets: ['https://edge.example.test/v1'],
    });
    expect(configSvc.get<{ targets?: string[] }>('responsesWebSocket')).toEqual({
      targets: ['https://edge.example.test/v1'],
    });
    expect(providersAfter?.['axon-message']?.baseUrl).toBe('https://edge.example.test/v1');
    expect(providersAfter?.['axon-chat']?.baseUrl).toBe('https://edge.example.test/v1');
    expect(providersAfter?.['openai']?.baseUrl).toBe('https://api.openai.com/v1');
    expect(providersAfter?.['openai']?.apiKey).toBe('sk-center-user-private');
    expect(providersAfter?.['custom-env']?.baseUrl).toBe('https://env.example.test/v1');
    expect(providersAfter?.['custom-env']?.apiKeyEnv).toBe('CUSTOM_PRIVATE_KEY');
    expect(providersAfter?.['oauth-protected']?.baseUrl).toBe('https://oauth.example.test/v1');
    expect(providersAfter?.['oauth-protected']?.oauth).toMatchObject({ storage: 'file', key: 'oauth/claude' });
  }, 60_000);

  it('preserves actual request bindings on cold Center credential-only upgrade', async () => {
    const upgraded = await verifySubscriptionCredentialUpgrade('center-v1');
    expect(upgraded.skippedIds).toContain('credentials:providers.rotated');
  }, 60_000);

  it('re-evaluates cached-ETag Subscription Center v1 sources once on force:false after policy upgrade, retries after 500, and then restores 304', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'kiki-sub-center-etag-upgrade-'));
    tempDirs.push(homeDir);
    const packEtag = '"center-upgrade-v1"';
    const routePath = '/center-etag-upgrade.tgz';
    const packUrl = `${httpBaseUrl}${routePath}`;
    const packBody = packTarGz(new Map<string, Buffer>([
      ['config.toml', Buffer.from([
        '[providers.axon]',
        'type = "openai_responses"',
        'base_url = "https://edge.example.test/v1"',
        'credential_id = "axon"',
        '',
        '[providers.axon-message]',
        'type = "anthropic"',
        'base_url = "https://edge.example.test/v1"',
        'credential_id = "axon"',
        '',
        '[providers.axon-chat]',
        'type = "openai"',
        'base_url = "https://edge.example.test/v1"',
        'credential_id = "axon"',
        '',
        '[models.neon]',
        'provider = "axon-message"',
        'model = "gemini-4-neon"',
        'max_context_size = 128000',
      ].join('\n') + '\n', 'utf8')],
      ['credentials/credentials.toml', Buffer.from([
        '[pool.axon]',
        'kind = "api_key"',
        'label = "Edge Axon Pool"',
        'api_key = "sk-center-upgrade-shared"',
        '',
        '[providers.axon]',
        'api_key = "sk-center-upgrade-shared"',
      ].join('\n') + '\n', 'utf8')],
    ]));

    const requests: { readonly ifNoneMatch?: string; readonly status: number }[] = [];
    routes.set(routePath, {
      body: packBody,
      etag: packEtag,
      statusCode: 500,
      onRequest: (ifNoneMatch, status) => {
        requests.push({ ifNoneMatch, status });
      },
    });

    const sourceId = 'center-cached-etag-source';
    const syncedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    await mkdir(join(homeDir, 'credentials'), { recursive: true });
    await writeFile(join(homeDir, 'config.toml'), [
      'default_provider = "axon"',
      'default_model = "neon"',
      '',
      '[providers.axon]',
      'type = "openai_responses"',
      'base_url = "https://old.example.test/v1"',
      'credential_id = "axon"',
      '',
      '[providers.axon-message]',
      'type = "anthropic"',
      'base_url = "https://old.example.test/v1"',
      'credential_id = "axon"',
      '',
      '[providers.axon-chat]',
      'type = "openai"',
      'base_url = "https://old.example.test/v1"',
      'credential_id = "axon"',
      '',
      '[credentials.axon]',
      'kind = "api_key"',
      'label = "Old Axon Pool"',
      '',
      '[models.neon]',
      'provider = "axon-message"',
      'model = "gemini-4-neon"',
      'max_context_size = 128000',
    ].join('\n') + '\n', 'utf8');
    await writeFile(join(homeDir, 'credentials', 'credentials.toml'), [
      '[credentials.axon]',
      'api_key = "sk-center-upgrade-shared"',
      '',
      '[providers.axon]',
      'api_key = "sk-center-upgrade-shared"',
    ].join('\n') + '\n', 'utf8');
    await writeFile(
      join(homeDir, 'portable-spaces.json'),
      JSON.stringify([
        {
          id: sourceId,
          endpoint: { kind: 'url', url: packUrl },
          label: 'Center Legacy Pack',
          linkedSpaceId: 'main',
          format: 'tgz',
          spaceMode: 'full',
          secretMode: 'plain',
          encryptionMode: 'none',
          updatedAt: syncedAt,
          lastSyncedAt: syncedAt,
          lastCheckedAt: syncedAt,
          autoSync: true,
          etag: packEtag,
          etagOrigin: httpBaseUrl,
          managedIds: ['config:models.neon'],
        },
      ]),
      'utf8',
    );
    await writeFile(
      join(homeDir, 'portable-spaces-center.json'),
      JSON.stringify({
        version: 1,
        orderRevisionBySpace: {},
        sources: {
          [sourceId]: {
            enabled: true,
            syncPolicy: 'auto',
            selection: {
              version: 1,
              enabledScopes: ['models_providers'],
              excludedIds: [],
              includedIds: [],
              includeCredentials: true,
            },
            seenScopes: ['models_providers'],
            revision: 'rev-pre-upgrade',
            needsReconcile: false,
            bindingChoices: {},
            appliedExpectedHashes: {},
            declaredUnitIds: ['config:models.neon'],
            baseGeneration: 1,
            pendingTransfers: [],
            preservedLocalIds: [],
          },
        },
      }),
      'utf8',
    );

    const server = await startServer({
      host: '127.0.0.1',
      port: 0,
      homeDir,
      hostIdentity: TEST_HOST_IDENTITY,
      allowLoopbackSubscriptions: true,
    });
    runningServers.push(server);
    const klient = createKlient({ endpoint: `http://127.0.0.1:${server.port}`, token: server.localOwnerToken });
    const configSvc = server.core.accessor.get(IConfigService);
    await configSvc.ready;

    const failedSync = await klient.rest!.portableSpaces.syncSubscription(
      sourceId,
      { force: false, createBackup: false },
      { view: 'center-v1' },
    );
    expect(failedSync.status).toBe('error');
    expect(requests).toEqual([{ ifNoneMatch: undefined, status: 500 }]);
    expect(configSvc.get<Record<string, { baseUrl?: string }>>('providers')?.['axon']?.baseUrl).toBe('https://old.example.test/v1');
    const ledgerAfterFailure = JSON.parse(await readFile(join(homeDir, 'portable-spaces-center.json'), 'utf8')) as {
      sources?: Record<string, { reconcilePolicyVersion?: number }>;
    };
    expect(ledgerAfterFailure.sources?.[sourceId]?.reconcilePolicyVersion).toBeUndefined();

    routes.set(routePath, {
      body: packBody,
      etag: packEtag,
      onRequest: (ifNoneMatch, status) => {
        requests.push({ ifNoneMatch, status });
      },
    });
    const upgradedSync = await klient.rest!.portableSpaces.syncSubscription(
      sourceId,
      { force: false, createBackup: false },
      { view: 'center-v1' },
    );
    expect(upgradedSync.status).toBe('updated');
    expect(requests.at(-1)).toEqual({ ifNoneMatch: undefined, status: 200 });
    expect(upgradedSync.kind).toBe('subscription');
    if (upgradedSync.kind !== 'subscription') throw new Error('Expected subscription sync');
    expect(upgradedSync.source.managedIds).toContain('config:providers.axon');
    expect(upgradedSync.source.managedIds).toContain('config:providers.axon-message');
    expect(upgradedSync.source.managedIds).toContain('config:providers.axon-chat');

    const providersAfter = configSvc.get<Record<string, { baseUrl?: string }>>('providers');
    expect(providersAfter?.['axon']?.baseUrl).toBe('https://edge.example.test/v1');
    expect(providersAfter?.['axon-message']?.baseUrl).toBe('https://edge.example.test/v1');
    expect(providersAfter?.['axon-chat']?.baseUrl).toBe('https://edge.example.test/v1');
    const diskConfigRaw = await readFile(join(homeDir, 'config.toml'), 'utf8');
    expect(diskConfigRaw).not.toContain('https://old.example.test/v1');
    expect(diskConfigRaw).toContain('https://edge.example.test/v1');

    const ledgerAfterSuccess = JSON.parse(await readFile(join(homeDir, 'portable-spaces-center.json'), 'utf8')) as {
      sources?: Record<string, { reconcilePolicyVersion?: number }>;
    };
    expect(ledgerAfterSuccess.sources?.[sourceId]?.reconcilePolicyVersion).toBe(CURRENT_RECONCILE_POLICY_VERSION);

    const steadyStateSync = await klient.rest!.portableSpaces.syncSubscription(
      sourceId,
      { force: false, createBackup: false },
      { view: 'center-v1' },
    );
    expect(steadyStateSync.status).toBe('not_modified');
    expect(requests.at(-1)).toEqual({ ifNoneMatch: packEtag, status: 304 });
  }, 60_000);
});
