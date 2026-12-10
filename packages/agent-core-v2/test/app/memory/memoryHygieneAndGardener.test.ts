import { promises as fsPromises } from 'node:fs';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SyncDescriptor } from '#/_base/di/descriptors';
import { TestInstantiationService } from '#/_base/di/test';
import { ILogService } from '#/_base/log/log';
import { Emitter } from '#/_base/event';
import {
  encodeLegacyWorkDirKey,
  encodeWorkDirKey,
  workDirKeyAliases,
} from '#/_base/utils/workdir-slug';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IConfigService } from '#/app/config/config';
import { MEMORY_SECTION, MemoryConfigSchema, type MemoryConfig } from '#/app/memory/configSection';
import { IMemoryGardenerService, MemoryGardenerService } from '#/app/memory/memoryGardener';
import { MemoryDomainError } from '#/app/memory/memoryMetadata';
import { IMemoryScopes, MemoryScopes, type MemoryScope } from '#/app/memory/memoryScopes';
import { IMemoryStore, MemoryStore } from '#/app/memory/memoryStore';
import { ProjectIdentityBindingIndex } from '#/app/memory/projectIdentityBindings';
import { SqliteMemoryStore } from '#/app/memory/sqliteMemoryStore';
import { IWorkspacePersistence } from '#/app/workspace/workspacePersistence';
import type { Workspace } from '#/app/workspace/workspace';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { SqliteMemoryPersistence } from '#/persistence/backends/sqliteMemory/sqliteMemoryPersistence';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
});

interface HarnessOptions {
  readonly memoryConfig?: Partial<MemoryConfig>;
  readonly workspaces?: readonly Workspace[];
  readonly hostId?: string;
}

async function createSqliteHarness(options: HarnessOptions = {}) {
  const homeDir = await mkdtemp(join(tmpdir(), 'kiki-gardener-test-'));
  cleanups.push(async () => {
    await rm(homeDir, { recursive: true, force: true });
  });
  const storage = new FileStorageService(homeDir);
  const documents = new JsonAtomicDocumentStore(storage);
  const configEmitter = new Emitter<{ readonly domain: string }>();
  let currentConfig: MemoryConfig = MemoryConfigSchema.parse(options.memoryConfig ?? {});
  const config = {
    _serviceBrand: undefined,
    onDidChangeConfiguration: configEmitter.event,
    get: () => currentConfig,
    set: async (_section: string, patch: Partial<MemoryConfig>) => {
      currentConfig = MemoryConfigSchema.parse({ ...currentConfig, ...patch });
      configEmitter.fire({ domain: MEMORY_SECTION });
    },
    replace: async (_section: string, next: MemoryConfig) => {
      currentConfig = MemoryConfigSchema.parse(next);
      configEmitter.fire({ domain: MEMORY_SECTION });
    },
  } as unknown as IConfigService;
  const bootstrap = {
    _serviceBrand: undefined,
    homeDir,
    storeDir: join(homeDir, 'store'),
    getEnv: (name: string) => (name === 'KIKI_HOST_ID' ? options.hostId : undefined),
  } as unknown as IBootstrapService;
  const records = [...(options.workspaces ?? [])];
  const workspaces = {
    _serviceBrand: undefined,
    load: async () => ({ workspaces: records }),
    save: async () => {},
  } as unknown as IWorkspacePersistence;
  const persistence = new SqliteMemoryPersistence(bootstrap);
  const scopes = new MemoryScopes(workspaces, storage);
  const store = new SqliteMemoryStore(persistence, scopes);
  const ix = new TestInstantiationService();
  const warn = vi.fn();
  ix.stub(ILogService, { warn });
  ix.set(IMemoryStore, store);
  ix.set(IMemoryScopes, scopes);
  ix.set(IAtomicDocumentStore, documents);
  ix.set(IConfigService, config);
  ix.set(IBootstrapService, bootstrap);
  ix.set(IWorkspacePersistence, workspaces);
  ix.set(IMemoryGardenerService, new SyncDescriptor(MemoryGardenerService));
  const gardener = ix.get(IMemoryGardenerService);
  cleanups.push(async () => {
    await ix.dispose();
    configEmitter.dispose();
    await persistence.close();
    await persistence.dispose();
  });
  return {
    homeDir,
    storage,
    documents,
    config,
    bootstrap,
    workspaces,
    persistence,
    scopes,
    store,
    gardener,
    warn,
    setConfig: async (next: Partial<MemoryConfig>) => {
      currentConfig = MemoryConfigSchema.parse(next);
      configEmitter.fire({ domain: MEMORY_SECTION });
    },
  };
}

async function createLegacyMemoryStore() {
  const homeDir = await mkdtemp(join(tmpdir(), 'kiki-legacy-mem-'));
  cleanups.push(async () => {
    await rm(homeDir, { recursive: true, force: true });
  });
  const storage = new FileStorageService(homeDir);
  const workspaces = {
    _serviceBrand: undefined,
    load: async () => ({ workspaces: [] }),
    save: async () => {},
  } as unknown as IWorkspacePersistence;
  const scopes = new MemoryScopes(workspaces, storage);
  const store = new MemoryStore(storage, scopes);
  return { store, scopes };
}

describe('Module B core fixes', () => {
  it('resolves legacy and current workdir-slug aliases to one logical workspace without doubling counts', async () => {
    const repoRoot = 'C:\\WorkSpaces\\AliasRepo';
    const canonicalKey = encodeWorkDirKey(repoRoot);
    const legacySlugKey = encodeLegacyWorkDirKey(repoRoot);
    expect(legacySlugKey).not.toBe(canonicalKey);
    expect(workDirKeyAliases(repoRoot)).toEqual([canonicalKey, legacySlugKey]);

    const workspaceRecord: Workspace = {
      id: canonicalKey,
      name: 'Alias Repo',
      root: repoRoot,
      createdAt: 1796083200000,
      lastOpenedAt: 1796083200000,
      pinned: false,
    };
    const harness = await createSqliteHarness({ workspaces: [workspaceRecord] });
    const bindings = new ProjectIdentityBindingIndex(harness.storage);
    const bound = await bindings.bindWorkspace(repoRoot, {
      gitRunner: async (_cwd, args) => {
        if (args[0] === 'rev-parse') return repoRoot;
        if (args[0] === 'remote') return 'https://example.test/org/alias-repo.git';
        if (args[0] === 'rev-list') return '1111111111111111111111111111111111111111';
        return undefined;
      },
    });
    expect(await bindings.resolveCanonicalWorkspaceId(legacySlugKey)).toBe(bound.projectId);

    const legacyScope: MemoryScope = { kind: 'workspace', workspaceId: legacySlugKey };
    const canonicalScope: MemoryScope = { kind: 'workspace', workspaceId: canonicalKey };
    const created = await harness.store.put({
      action: 'create',
      scope: legacyScope,
      type: 'project',
      title: 'Shared build rule',
      body: 'Run pnpm build before packaging.',
      source: { writer: 'user' },
      reason: 'Seed under legacy slug',
    });

    const fetchedByCanonical = await harness.store.get(canonicalScope, created.entry.id);
    expect(fetchedByCanonical?.id).toBe(created.entry.id);
    expect(fetchedByCanonical?.body).toBe('Run pnpm build before packaging.');

    const updated = await harness.store.put({
      action: 'update',
      scope: canonicalScope,
      id: created.entry.id,
      expectedRevision: created.entry.revision,
      type: 'project',
      title: 'Shared build rule',
      body: 'Run pnpm build and typecheck before packaging.',
      source: { writer: 'user' },
      reason: 'Update via canonical slug',
    });
    expect(updated.entry.id).toBe(created.entry.id);

    const listedLegacy = await harness.store.list(legacyScope, false);
    const listedCanonical = await harness.store.list(canonicalScope, false);
    expect(listedLegacy).toHaveLength(1);
    expect(listedCanonical).toHaveLength(1);
    expect(listedLegacy[0]?.body).toBe('Run pnpm build and typecheck before packaging.');
  });

  it.each(['sqlite', 'legacy'] as const)(
    'preserves pending applicability and origin_host_id across user approval (%s store)',
    async (kind) => {
      const store: IMemoryStore =
        kind === 'sqlite'
          ? (await createSqliteHarness({ hostId: 'host-alpha' })).store
          : (await createLegacyMemoryStore()).store;
      const scope: MemoryScope = { kind: 'global' };
      const initial = await store.put({
        action: 'create',
        scope,
        type: 'reference',
        title: 'Local CUDA cache',
        body: 'Cache lives at C:\\cuda-cache on workstation A.',
        applicability: 'portable',
        source: { writer: 'user' },
        reason: 'Initial portable entry',
      });
      const proposed = await store.put({
        action: 'update',
        scope,
        id: initial.entry.id,
        expectedRevision: initial.entry.revision,
        type: 'reference',
        title: 'Local CUDA cache',
        body: 'Cache lives at C:\\cuda-cache on workstation A.',
        applicability: 'machine-local',
        origin_host_id: 'host-alpha',
        pending: true,
        source: { writer: 'consolidator' },
        reason: 'Mark machine-local for workstation A',
      });
      expect(proposed.entry.status).toBe('pending');
      expect(proposed.entry.applicability).toBe('machine-local');
      expect(proposed.entry.origin_host_id).toBe('host-alpha');

      const approved = await store.put({
        action: 'update',
        scope,
        id: proposed.entry.id,
        expectedRevision: proposed.entry.revision,
        type: proposed.entry.type,
        title: proposed.entry.title,
        body: proposed.entry.body,
        source: { writer: 'user' },
        reason: 'Approve pending proposal',
      });
      expect(approved.entry.status).toBe('active');
      expect(approved.entry.applicability).toBe('machine-local');
      expect(approved.entry.origin_host_id).toBe('host-alpha');

      const visibleAlpha = await store.query([scope], { mode: 'list', hostId: 'host-alpha' });
      const visibleBeta = await store.query([scope], { mode: 'list', hostId: 'host-beta' });
      expect(visibleAlpha.items.map((item) => item.id)).toContain(initial.entry.id);
      expect(visibleBeta.items.map((item) => item.id)).not.toContain(initial.entry.id);

      const backToPortable = await store.put({
        action: 'update',
        scope,
        id: approved.entry.id,
        expectedRevision: approved.entry.revision,
        type: approved.entry.type,
        title: approved.entry.title,
        body: approved.entry.body,
        applicability: 'portable',
        pending: true,
        source: { writer: 'consolidator' },
        reason: 'Propose making portable again',
      });
      const approvedPortable = await store.put({
        action: 'update',
        scope,
        id: backToPortable.entry.id,
        expectedRevision: backToPortable.entry.revision,
        type: backToPortable.entry.type,
        title: backToPortable.entry.title,
        body: backToPortable.entry.body,
        source: { writer: 'user' },
        reason: 'Approve portable restoration',
      });
      expect(approvedPortable.entry.applicability).toBe('portable');
      expect(approvedPortable.entry.origin_host_id).toBeUndefined();
    },
  );

  it.each(['sqlite', 'legacy'] as const)(
    'rejects a second same-title pending create at activation while allowing active update and supersede (%s store)',
    async (kind) => {
      const store: IMemoryStore =
        kind === 'sqlite'
          ? (await createSqliteHarness()).store
          : (await createLegacyMemoryStore()).store;
      const scope: MemoryScope = { kind: 'global' };
      const first = await store.put({
        action: 'create',
        scope,
        type: 'feedback',
        title: 'Release cadence',
        body: 'Cut releases on Mondays.',
        pending: true,
        source: { writer: 'agent' },
        reason: 'Proposal 1',
      });
      const second = await store.put({
        action: 'create',
        scope,
        type: 'feedback',
        title: 'Release cadence',
        body: 'Cut releases on Fridays.',
        pending: true,
        source: { writer: 'agent' },
        reason: 'Proposal 2',
      });
      expect(first.entry.status).toBe('pending');
      expect(second.entry.status).toBe('pending');

      const activatedFirst = await store.put({
        action: 'update',
        scope,
        id: first.entry.id,
        expectedRevision: first.entry.revision,
        type: first.entry.type,
        title: first.entry.title,
        body: first.entry.body,
        source: { writer: 'user' },
        reason: 'Approve proposal 1',
      });
      expect(activatedFirst.entry.status).toBe('active');

      await expect(
        store.put({
          action: 'update',
          scope,
          id: second.entry.id,
          expectedRevision: second.entry.revision,
          type: second.entry.type,
          title: second.entry.title,
          body: second.entry.body,
          source: { writer: 'user' },
          reason: 'Approve proposal 2',
        }),
      ).rejects.toThrow(MemoryDomainError);

      const updatedActive = await store.put({
        action: 'update',
        scope,
        id: activatedFirst.entry.id,
        expectedRevision: activatedFirst.entry.revision,
        type: activatedFirst.entry.type,
        title: activatedFirst.entry.title,
        body: 'Cut releases on Tuesdays.',
        source: { writer: 'user' },
        reason: 'Ordinary update keeps same title',
      });
      expect(updatedActive.entry.status).toBe('active');

      const superseded = await store.put({
        action: 'supersede',
        scope,
        id: updatedActive.entry.id,
        expectedRevision: updatedActive.entry.revision,
        type: updatedActive.entry.type,
        title: updatedActive.entry.title,
        body: 'Cut releases on Wednesdays.',
        source: { writer: 'user' },
        reason: 'Supersede with same title retires predecessor',
      });
      expect(superseded.entry.status).toBe('active');
      expect(superseded.entry.id).not.toBe(updatedActive.entry.id);
    },
  );
});

describe('Module C1 MemoryGardenerService MVP', () => {
  it('detects all 7 Stage-1 deterministic rules, skips non-local refs into unverified_refs, and emits AGENTS.md line anchors', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'kiki-gardener-ws-'));
    cleanups.push(async () => {
      await rm(workspaceRoot, { recursive: true, force: true });
    });
    const workspaceId = encodeWorkDirKey(workspaceRoot);
    await writeFile(
      join(workspaceRoot, 'AGENTS.md'),
      [
        '# Workspace Rules',
        '',
        'Always verify production schema migrations against an isolated staging database before running release scripts in production.',
        '',
        'Use structured error envelopes everywhere.',
      ].join('\n'),
      'utf8',
    );
    await mkdir(join(workspaceRoot, 'existing'), { recursive: true });
    const existingFile = join(workspaceRoot, 'existing', 'ok.txt');
    await writeFile(existingFile, 'ok', 'utf8');
    const missingFile = join(workspaceRoot, 'missing-artifact-999.ts');

    const harness = await createSqliteHarness({
      hostId: 'host-local-1',
      workspaces: [
        {
          id: workspaceId,
          name: 'Gardener WS',
          root: workspaceRoot,
          createdAt: 1796083200000,
          lastOpenedAt: 1796083200000,
          pinned: false,
        },
      ],
    });
    const globalScope: MemoryScope = { kind: 'global' };
    const wsScope: MemoryScope = { kind: 'workspace', workspaceId };

    const expired = await harness.store.put({
      action: 'create',
      scope: globalScope,
      type: 'project',
      title: 'Temporary freeze window',
      body: 'Hold deploys until migration completes.',
      validity: { check: 'Verify migration window', until: '2020-01-01T00:00:00Z' },
      source: { writer: 'agent' },
      reason: 'Seed expired',
    });

    const brokenRef = await harness.store.put({
      action: 'create',
      scope: wsScope,
      type: 'reference',
      title: 'Broken script pointer',
      body: `See ${missingFile} and https://example.test/docs and \\\\fileserver\\share\\doc.md and ${existingFile}`,
      basis: { kind: 'observed', note: 'Observed script pointer', refs: [missingFile, 'https://example.test/spec', '\\\\fileserver\\share\\doc.md'] },
      source: { writer: 'agent' },
      reason: 'Seed broken local ref',
    });

    const echo = await harness.store.put({
      action: 'create',
      scope: wsScope,
      type: 'feedback',
      title: 'Duplicate AGENTS rule',
      body: 'Always verify production schema migrations against an isolated staging database before running release scripts in production.',
      source: { writer: 'agent' },
      reason: 'Seed AGENTS echo',
    });

    await harness.store.put({
      action: 'create',
      scope: wsScope,
      type: 'feedback',
      title: 'Retry policy alpha',
      body: 'Use exponential backoff retries with jitter for upstream gateway timeout failures on worker queues.',
      source: { writer: 'agent' },
      reason: 'Cluster member 1',
    });
    await harness.store.put({
      action: 'create',
      scope: wsScope,
      type: 'feedback',
      title: 'Retry policy beta',
      body: 'Use exponential backoff retries with jitter for upstream gateway timeout failures on worker queues.',
      source: { writer: 'agent' },
      reason: 'Cluster member 2',
    });

    const hostSignal = await harness.store.put({
      action: 'create',
      scope: globalScope,
      type: 'reference',
      title: 'Local gateway endpoint',
      body: 'Connect to http://127.0.0.1:4195/api on this workstation.',
      applicability: 'portable',
      source: { writer: 'agent' },
      reason: 'Seed host binding signal',
    });

    await harness.store.put({
      action: 'create',
      scope: globalScope,
      type: 'feedback',
      title: 'Shared Cross Scope Title',
      body: 'Global guidance body.',
      source: { writer: 'agent' },
      reason: 'Global copy',
    });
    await harness.store.put({
      action: 'create',
      scope: wsScope,
      type: 'feedback',
      title: 'Shared Cross Scope Title',
      body: 'Workspace guidance body.',
      source: { writer: 'agent' },
      reason: 'Workspace copy',
    });

    const scan = await harness.gardener.scan({
      workspace_id: workspaceId,
      soft_caps: { global: 1, workspace: 1 },
    });

    const kinds = new Set(scan.findings.map((finding) => finding.kind));
    expect(kinds).toEqual(
      new Set([
        'expired_until',
        'broken_local_ref',
        'agents_md_echo',
        'lexical_cluster',
        'suspicious_host_binding',
        'scope_soft_cap',
        'cross_scope_duplicate_title',
      ]),
    );

    const expiredFinding = scan.findings.find((f) => f.kind === 'expired_until' && f.target_id === expired.entry.id);
    expect(expiredFinding?.suggested_proposal?.action).toBe('prune');

    const brokenFinding = scan.findings.find((f) => f.kind === 'broken_local_ref' && f.target_id === brokenRef.entry.id);
    expect(brokenFinding?.suggested_proposal?.action).toBe('prune');
    expect(brokenFinding?.evidence.some((item) => item.locator === missingFile)).toBe(true);
    expect(scan.unverified_refs.some((ref) => ref.ref.includes('https://example.test'))).toBe(true);
    expect(scan.unverified_refs.some((ref) => ref.reason === 'remote_path_not_probed')).toBe(true);

    const echoFinding = scan.findings.find((f) => f.kind === 'agents_md_echo' && f.target_id === echo.entry.id);
    expect(echoFinding?.evidence[0]?.locator).toMatch(/AGENTS\.md:3-3$/);
    expect(echoFinding?.suggested_proposal?.action).toBe('prune');

    const clusterFinding = scan.findings.find((f) => f.kind === 'lexical_cluster');
    expect(clusterFinding?.suggested_proposal).toBeUndefined();

    const hostFinding = scan.findings.find(
      (f) => f.kind === 'suspicious_host_binding' && f.target_id === hostSignal.entry.id,
    );
    expect(hostFinding?.suggested_proposal).toBeUndefined();
    const stillPortable = await harness.store.get(globalScope, hostSignal.entry.id);
    expect(stillPortable?.applicability).toBe('portable');
  });

  it('enforces physical write constraints: consolidator+pending only, freezes pinned/user entries, guards dedup-merge & metadata-fix, and suppresses discarded proposals', async () => {
    const harness = await createSqliteHarness({
      hostId: 'host-one',
      memoryConfig: { enabled: true, approval: 'auto' },
    });
    const scope: MemoryScope = { kind: 'global' };

    const pinnedAgent = await harness.store.put({
      action: 'create',
      scope,
      type: 'project',
      title: 'Pinned deadline',
      body: 'Pinned expired note.',
      pinned: true,
      validity: { check: 'Check date', until: '2020-01-01T00:00:00Z' },
      source: { writer: 'agent' },
      reason: 'Seed pinned',
    });

    const userWritten = await harness.store.put({
      action: 'create',
      scope,
      type: 'project',
      title: 'User authored deadline',
      body: 'Human expired note.',
      validity: { check: 'Check date', until: '2020-01-01T00:00:00Z' },
      source: { writer: 'user' },
      reason: 'Seed user',
    });

    const agentExpired = await harness.store.put({
      action: 'create',
      scope,
      type: 'project',
      title: 'Agent expired note',
      body: 'Temporary sprint flag.',
      validity: { check: 'Check sprint end', until: '2020-01-01T00:00:00Z' },
      source: { writer: 'agent' },
      reason: 'Seed agent expired',
    });

    const portableTarget = await harness.store.put({
      action: 'create',
      scope,
      type: 'feedback',
      title: 'Portable target',
      body: 'Shared cross-machine convention for workers.',
      applicability: 'portable',
      source: { writer: 'agent' },
      reason: 'Seed portable target',
    });

    const localSurvivor = await harness.store.put({
      action: 'create',
      scope,
      type: 'feedback',
      title: 'Machine local survivor',
      body: 'Shared cross-machine convention for workers with local extra.',
      applicability: 'machine-local',
      origin_host_id: 'host-one',
      source: { writer: 'agent' },
      reason: 'Seed machine-local survivor',
    });

    const unrelatedSurvivor = await harness.store.put({
      action: 'create',
      scope,
      type: 'feedback',
      title: 'Unrelated survivor',
      body: 'Completely unrelated caching policy.',
      applicability: 'portable',
      source: { writer: 'agent' },
      reason: 'Seed unrelated survivor',
    });

    const portableSurvivor = await harness.store.put({
      action: 'create',
      scope,
      type: 'feedback',
      title: 'Portable survivor',
      body: 'Shared   cross-machine   convention for workers.',
      applicability: 'portable',
      source: { writer: 'agent' },
      reason: 'Seed portable survivor',
    });

    const negatedWrapperSurvivor = await harness.store.put({
      action: 'create',
      scope,
      type: 'feedback',
      title: 'Negated wrapper survivor',
      body: 'Never follow: Shared cross-machine convention for workers.',
      applicability: 'portable',
      source: { writer: 'agent' },
      reason: 'Seed negated wrapper survivor',
    });

    const differentTypeSurvivor = await harness.store.put({
      action: 'create',
      scope,
      type: 'project',
      title: 'Different type survivor',
      body: 'Shared cross-machine convention for workers.',
      applicability: 'portable',
      source: { writer: 'agent' },
      reason: 'Seed different type survivor',
    });

    const reorderedTarget = await harness.store.put({
      action: 'create',
      scope,
      type: 'feedback',
      title: 'Deploy order A',
      body: 'Always deploy staging before production.',
      applicability: 'portable',
      source: { writer: 'agent' },
      reason: 'Seed deploy order target',
    });

    const reorderedSurvivor = await harness.store.put({
      action: 'create',
      scope,
      type: 'feedback',
      title: 'Deploy order B',
      body: 'Always deploy production before staging.',
      applicability: 'portable',
      source: { writer: 'agent' },
      reason: 'Seed opposite deploy order survivor',
    });

    const scan = await harness.gardener.scan();
    const pinnedFinding = scan.findings.find((f) => f.target_id === pinnedAgent.entry.id);
    const userFinding = scan.findings.find((f) => f.target_id === userWritten.entry.id);
    const agentFinding = scan.findings.find((f) => f.target_id === agentExpired.entry.id);
    expect(pinnedFinding?.frozen).toBe(true);
    expect(pinnedFinding?.frozen_reason).toBe('pinned');
    expect(pinnedFinding?.suggested_proposal).toBeUndefined();
    expect(userFinding?.frozen).toBe(true);
    expect(userFinding?.frozen_reason).toBe('user_written');
    expect(userFinding?.suggested_proposal).toBeUndefined();
    expect(agentFinding?.frozen).toBe(false);
    expect(agentFinding?.suggested_proposal?.action).toBe('prune');

    const proposeRes = await harness.gardener.propose({
      proposals: [
        {
          action: 'prune',
          scope,
          target_id: pinnedAgent.entry.id,
          expected_revision: pinnedAgent.entry.revision,
          evidence_hash: pinnedFinding!.evidence_hash,
          reason: 'Should be blocked by pinned freeze',
        },
        {
          action: 'prune',
          scope,
          target_id: userWritten.entry.id,
          expected_revision: userWritten.entry.revision,
          evidence_hash: userFinding!.evidence_hash,
          reason: 'Should be blocked by user freeze',
        },
        {
          action: 'prune',
          scope,
          target_id: agentExpired.entry.id,
          expected_revision: agentExpired.entry.revision,
          evidence_hash: agentFinding!.evidence_hash,
          reason: 'Stage pending prune',
        },
        {
          action: 'dedup-merge',
          scope,
          target_id: portableTarget.entry.id,
          expected_revision: portableTarget.entry.revision,
          survivor_id: localSurvivor.entry.id,
          survivor_revision: localSurvivor.entry.revision,
          reason: 'Must fail narrowing applicability',
        },
        {
          action: 'dedup-merge',
          scope,
          target_id: portableTarget.entry.id,
          expected_revision: portableTarget.entry.revision,
          survivor_id: unrelatedSurvivor.entry.id,
          survivor_revision: unrelatedSurvivor.entry.revision,
          reason: 'Must fail uncovered target',
        },
        {
          action: 'dedup-merge',
          scope,
          target_id: portableTarget.entry.id,
          expected_revision: portableTarget.entry.revision,
          survivor_id: negatedWrapperSurvivor.entry.id,
          survivor_revision: negatedWrapperSurvivor.entry.revision,
          reason: 'Must reject negated wrapper substring',
        },
        {
          action: 'dedup-merge',
          scope,
          target_id: portableTarget.entry.id,
          expected_revision: portableTarget.entry.revision,
          survivor_id: differentTypeSurvivor.entry.id,
          survivor_revision: differentTypeSurvivor.entry.revision,
          reason: 'Must reject mismatched type',
        },
        {
          action: 'dedup-merge',
          scope,
          target_id: reorderedTarget.entry.id,
          expected_revision: reorderedTarget.entry.revision,
          survivor_id: reorderedSurvivor.entry.id,
          survivor_revision: reorderedSurvivor.entry.revision,
          reason: 'Must reject reordered bag-of-words survivor',
        },
        {
          action: 'dedup-merge',
          scope,
          target_id: portableTarget.entry.id,
          expected_revision: portableTarget.entry.revision,
          survivor_id: portableSurvivor.entry.id,
          survivor_revision: portableSurvivor.entry.revision,
          reason: 'Valid same-base non-narrowing lossless merge',
        },
        {
          action: 'metadata-fix',
          scope,
          target_id: portableSurvivor.entry.id,
          expected_revision: portableSurvivor.entry.revision,
          metadata_patch: {
            applicability: 'machine-local',
            validity: { check: 'Recheck host path' },
          },
          reason: 'Metadata-only patch',
        },
      ],
    });

    expect(proposeRes.results[0]).toMatchObject({ status: 'skipped', code: 'frozen_pinned' });
    expect(proposeRes.results[1]).toMatchObject({ status: 'skipped', code: 'frozen_user_written' });
    expect(proposeRes.results[2]).toMatchObject({ status: 'proposed' });
    expect(proposeRes.results[3]).toMatchObject({ status: 'rejected', code: 'applicability_narrowed' });
    expect(proposeRes.results[4]).toMatchObject({ status: 'rejected', code: 'uncovered_target' });
    expect(proposeRes.results[5]).toMatchObject({ status: 'rejected', code: 'uncovered_target' });
    expect(proposeRes.results[6]).toMatchObject({ status: 'rejected', code: 'uncovered_target' });
    expect(proposeRes.results[7]).toMatchObject({ status: 'rejected', code: 'uncovered_target' });
    expect(proposeRes.results[8]).toMatchObject({ status: 'proposed' });
    expect(proposeRes.results[9]).toMatchObject({ status: 'proposed' });

    const activeAgentStillLive = await harness.store.get(scope, agentExpired.entry.id);
    expect(activeAgentStillLive?.status).toBe('active');

    const pruneProposal = await harness.store.get(scope, proposeRes.results[2]!.proposal_id!);
    expect(pruneProposal?.status).toBe('pending');
    expect(pruneProposal?.source.writer).toBe('consolidator');
    expect(pruneProposal?.pending_action).toBe('archive');
    expect(pruneProposal?.body).toBe(agentExpired.entry.body);

    const mergeProposal = await harness.store.get(scope, proposeRes.results[8]!.proposal_id!);
    expect(mergeProposal?.status).toBe('pending');
    expect(mergeProposal?.source.writer).toBe('consolidator');
    expect(mergeProposal?.covered_by).toEqual({
      id: portableSurvivor.entry.id,
      revision: portableSurvivor.entry.revision,
    });
    expect((await harness.store.get(scope, portableSurvivor.entry.id))?.body).toBe(portableSurvivor.entry.body);

    const metadataProposal = await harness.store.get(scope, proposeRes.results[9]!.proposal_id!);
    expect(metadataProposal?.status).toBe('pending');
    expect(metadataProposal?.source.writer).toBe('consolidator');
    expect(metadataProposal?.body).toBe(portableSurvivor.entry.body);
    expect(metadataProposal?.title).toBe(portableSurvivor.entry.title);
    expect(metadataProposal?.type).toBe(portableSurvivor.entry.type);
    expect(metadataProposal?.pinned).toBe(portableSurvivor.entry.pinned);
    expect(metadataProposal?.applicability).toBe('machine-local');
    expect(metadataProposal?.validity).toEqual({ check: 'Recheck host path' });

    await harness.store.delete(scope, pruneProposal!.id, pruneProposal!.revision);
    const rescanAfterDiscard = await harness.gardener.scan();
    const suppressedFinding = rescanAfterDiscard.findings.find(
      (f) => f.kind === 'expired_until' && f.target_id === agentExpired.entry.id,
    );
    expect(suppressedFinding?.frozen).toBe(true);
    expect(suppressedFinding?.frozen_reason).toBe('dismissed');
    expect(suppressedFinding?.suggested_proposal).toBeUndefined();

    const duplicateSubmit = await harness.gardener.propose({
      proposals: [
        {
          action: 'prune',
          scope,
          target_id: agentExpired.entry.id,
          expected_revision: agentExpired.entry.revision,
          evidence_hash: agentFinding!.evidence_hash,
          reason: 'Retry after user discard',
        },
      ],
    });
    expect(duplicateSubmit.results[0]).toMatchObject({ status: 'skipped', code: 'previously_dismissed' });

    const revised = await harness.store.put({
      action: 'update',
      scope,
      id: agentExpired.entry.id,
      expectedRevision: agentExpired.entry.revision,
      type: agentExpired.entry.type,
      title: agentExpired.entry.title,
      body: 'Temporary sprint flag updated.',
      validity: { check: 'Check sprint end', until: '2020-02-01T00:00:00Z' },
      source: { writer: 'agent' },
      reason: 'Advance revision',
    });
    const rescanAfterRevision = await harness.gardener.scan();
    const reemergedFinding = rescanAfterRevision.findings.find(
      (f) => f.kind === 'expired_until' && f.target_id === revised.entry.id,
    );
    expect(reemergedFinding?.frozen).toBe(false);
    expect(reemergedFinding?.suggested_proposal?.action).toBe('prune');
  });

  it.each([1, 720])('waits the full %i hours for an opted-in read-only scan', async (hours) => {
    const realSetTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const harness = await createSqliteHarness({
      memoryConfig: { enabled: true, gardener: { enabled: false, interval_hours: 168 } },
    });
    const putSpy = vi.spyOn(harness.store, 'put');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(harness.gardener.lastScheduledScan()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);

    const cause = new Error('State unavailable');
    vi.spyOn(harness.documents, 'get').mockRejectedValueOnce(cause);
    await harness.setConfig({ enabled: true, gardener: { enabled: true, interval_hours: hours } });
    await vi.waitFor(() => expect(harness.warn).toHaveBeenCalledWith('Failed to read memory gardener schedule', cause));
    await vi.advanceTimersByTimeAsync(3_600_000);
    for (let i = 0; i < 100 && vi.getTimerCount() === 0; i += 1) {
      await new Promise<void>((resolve) => {
        realSetTimeout(resolve, 10);
      });
    }
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    const intermediate = Math.min(hours * 3_600_000 - 1, 2_147_483_647);
    await vi.advanceTimersByTimeAsync(intermediate);
    expect(harness.gardener.lastScheduledScan()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(hours * 3_600_000 - intermediate);
    vi.useRealTimers();
    await vi.waitFor(() => {
      expect(harness.gardener.lastScheduledScan()).toBeDefined();
    }, { timeout: 5_000 });
    expect(putSpy).not.toHaveBeenCalled();
  });

  it('keeps scan strictly read-only through IMemoryStore, blocks symlink escapes, isolates workspace AGENTS.md, preserves dismissals across aliases, and keeps migration inventory physical', async () => {
    const aliasRoot = 'C:\\WorkSpaces\\MixedCaseAlias';
    const canonicalKey = encodeWorkDirKey(aliasRoot);
    const legacyKey = encodeLegacyWorkDirKey(aliasRoot);
    expect(legacyKey).not.toBe(canonicalKey);

    const repoRoot = await mkdtemp(join(tmpdir(), 'kiki-ws-iso-'));
    const outsideDir = await mkdtemp(join(tmpdir(), 'kiki-outside-'));
    cleanups.push(async () => {
      await rm(repoRoot, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    });
    const repoKey = encodeWorkDirKey(repoRoot);

    const workspaceAgentsText =
      'Always verify workspace-specific release artifacts with deterministic SHA256 checksums before uploading to staging.';
    await writeFile(join(repoRoot, 'AGENTS.md'), `${workspaceAgentsText}\n`, 'utf8');

    const outsideSecretText =
      'Confidential external vault passphrase rotation instructions that must never be read via symlink escape.';
    await writeFile(join(outsideDir, 'outside.md'), `${outsideSecretText}\n`, 'utf8');

    const harness = await createSqliteHarness({
      hostId: 'host-iso',
      workspaces: [
        {
          id: canonicalKey,
          name: 'MixedCase WS',
          root: aliasRoot,
          createdAt: 1796083200000,
          lastOpenedAt: 1796083200000,
          pinned: false,
        },
        {
          id: repoKey,
          name: 'Isolated Real WS',
          root: repoRoot,
          createdAt: 1796083200000,
          lastOpenedAt: 1796083200000,
          pinned: false,
        },
      ],
    });
    const legacyStore = new MemoryStore(harness.storage, harness.scopes);
    const legacyEntryMd = `---\n${JSON.stringify({
      id: 'm_legacy_only_1',
      type: 'project',
      title: 'Legacy folder note',
      status: 'active',
      pinned: false,
      created: '2026-12-01T00:00:00Z',
      updated: '2026-12-01T00:00:00Z',
      source: { writer: 'agent' },
      reason: 'Seed legacy',
    })}\n---\nBody in legacy folder.\n`;
    const canonicalEntryMd = `---\n${JSON.stringify({
      id: 'm_canonical_only_1',
      type: 'project',
      title: 'Canonical folder note',
      status: 'active',
      pinned: false,
      created: '2026-12-01T00:00:00Z',
      updated: '2026-12-01T00:00:00Z',
      source: { writer: 'agent' },
      reason: 'Seed canonical',
    })}\n---\nBody in canonical folder.\n`;
    const enc = new TextEncoder();
    await harness.storage.write(`memory/workspaces/${legacyKey}`, 'entries/m_legacy_only_1.md', enc.encode(legacyEntryMd));
    await harness.storage.write(`memory/workspaces/${canonicalKey}`, 'entries/m_canonical_only_1.md', enc.encode(canonicalEntryMd));

    const physLegacy = await legacyStore.inventory({ kind: 'workspace', workspaceId: legacyKey }, { physicalOnly: true });
    const physCanonical = await legacyStore.inventory({ kind: 'workspace', workspaceId: canonicalKey }, { physicalOnly: true });
    expect(physLegacy.entries.map((e) => e.id)).toEqual(['m_legacy_only_1']);
    expect(physCanonical.entries.map((e) => e.id)).toEqual(['m_canonical_only_1']);

    const mergedLogical = await legacyStore.inventory({ kind: 'workspace', workspaceId: canonicalKey });
    expect(mergedLogical.entries.map((e) => e.id).toSorted()).toEqual(['m_canonical_only_1', 'm_legacy_only_1']);

    const globalEntry = await harness.store.put({
      action: 'create',
      scope: { kind: 'global' },
      type: 'feedback',
      title: 'Global checksum rule',
      body: workspaceAgentsText,
      source: { writer: 'agent' },
      reason: 'Global entry matching workspace AGENTS text',
    });
    const wsExpired = await harness.store.put({
      action: 'create',
      scope: { kind: 'workspace', workspaceId: canonicalKey },
      type: 'project',
      title: 'Alias expired item',
      body: 'Expires soon.',
      validity: { check: 'Check date', until: '2020-01-01T00:00:00Z' },
      source: { writer: 'agent' },
      reason: 'Seed expired in workspace',
    });

    const snapshotSpy = vi.spyOn(harness.store, 'snapshot');
    const docSetSpy = vi.spyOn(harness.documents, 'set');
    const storageWriteSpy = vi.spyOn(harness.storage, 'write');
    const scan = await harness.gardener.scan({
      scopes: [{ kind: 'global' }, { kind: 'workspace', workspaceId: legacyKey }, { kind: 'workspace', workspaceId: repoKey }],
    });
    expect(snapshotSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ readOnly: true }),
    );
    expect(docSetSpy).not.toHaveBeenCalled();
    expect(storageWriteSpy).not.toHaveBeenCalled();
    expect(
      scan.findings.some((f) => f.kind === 'agents_md_echo' && f.target_id === globalEntry.entry.id),
    ).toBe(false);

    let symlinkCreated = false;
    try {
      await symlink(join(outsideDir, 'outside.md'), join(harness.homeDir, 'AGENTS.md'));
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      const secretEcho = await harness.store.put({
        action: 'create',
        scope: { kind: 'global' },
        type: 'feedback',
        title: 'Secret mirror candidate',
        body: outsideSecretText,
        source: { writer: 'agent' },
        reason: 'Test symlink escape rejection',
      });
      const symlinkScan = await harness.gardener.scan({ scopes: [{ kind: 'global' }] });
      expect(
        symlinkScan.findings.some((f) => f.kind === 'agents_md_echo' && f.target_id === secretEcho.entry.id),
      ).toBe(false);
    }

    const expFinding = scan.findings.find(
      (f) => f.kind === 'expired_until' && f.target_id === wsExpired.entry.id,
    );
    expect(expFinding).toBeDefined();

    const staged = await harness.gardener.propose({
      proposals: [
        {
          action: 'prune',
          scope: { kind: 'workspace', workspaceId: legacyKey },
          target_id: wsExpired.entry.id,
          expected_revision: wsExpired.entry.revision,
          evidence_hash: expFinding!.evidence_hash,
          reason: 'Prune via legacy alias',
        },
      ],
    });
    expect(staged.proposed).toBe(1);
    const prop = await harness.store.get({ kind: 'workspace', workspaceId: canonicalKey }, staged.results[0]!.proposal_id!);
    await harness.store.delete({ kind: 'workspace', workspaceId: canonicalKey }, prop!.id, prop!.revision);

    const scanViaCanonical = await harness.gardener.scan({ workspace_id: canonicalKey });
    const suppressed = scanViaCanonical.findings.find(
      (f) => f.kind === 'expired_until' && f.target_id === wsExpired.entry.id,
    );
    expect(suppressed?.frozen).toBe(true);
    expect(suppressed?.frozen_reason).toBe('dismissed');
  });

  it('enforces pre-probe path containment, exclude_paths boundary matching, symlink/junction escape blocking, and disabled-workspace exclusion', async () => {
    const baseDir = await mkdtemp(join(tmpdir(), 'kiki-gardener-iso-'));
    cleanups.push(async () => {
      await rm(baseDir, { recursive: true, force: true });
    });

    const enabledWsRoot = join(baseDir, 'enabled-ws');
    const disabledWsRoot = join(baseDir, 'disabled-ws');
    const excludedDir = join(baseDir, 'enabled-ws', 'restricted');
    const siblingDir = join(baseDir, 'enabled-ws', 'restricted-extra');
    const outsideDir = join(baseDir, 'outside-host');
    await mkdir(enabledWsRoot, { recursive: true });
    await mkdir(disabledWsRoot, { recursive: true });
    await mkdir(excludedDir, { recursive: true });
    await mkdir(siblingDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const existingInside = join(enabledWsRoot, 'present.txt');
    const missingInside = join(enabledWsRoot, 'missing-in-admitted.txt');
    const siblingMissing = join(siblingDir, 'missing-in-sibling.txt');
    const excludedTarget = join(excludedDir, 'secret-note.txt');
    const disabledTarget = join(disabledWsRoot, 'disabled-note.txt');
    const outsideTarget = join(outsideDir, 'unadmitted.txt');
    await writeFile(existingInside, 'present', 'utf8');
    await writeFile(excludedTarget, 'secret', 'utf8');
    await writeFile(outsideTarget, 'outside', 'utf8');
    await writeFile(
      join(disabledWsRoot, 'AGENTS.md'),
      'Disabled workspace authoritative instruction text that must never be loaded during memory gardener scans.\n',
      'utf8',
    );

    const escapeLinkDir = join(enabledWsRoot, 'escape-dir');
    const escapeExcludedLinkDir = join(enabledWsRoot, 'escape-excluded');
    let linkKind: 'junction' | 'dir' = process.platform === 'win32' ? 'junction' : 'dir';
    let linksCreated = false;
    try {
      await symlink(outsideDir, escapeLinkDir, linkKind);
      await symlink(excludedDir, escapeExcludedLinkDir, linkKind);
      linksCreated = true;
    } catch {
      linkKind = 'dir';
      linksCreated = false;
    }

    const enabledWsId = encodeWorkDirKey(enabledWsRoot);
    const disabledWsCanonicalId = encodeWorkDirKey(disabledWsRoot);
    const disabledWsLegacyId = encodeLegacyWorkDirKey(disabledWsRoot);

    const harness = await createSqliteHarness({
      hostId: 'host-isolation',
      memoryConfig: {
        enabled: true,
        workspaces: { [disabledWsLegacyId]: false },
        gardener: {
          enabled: false,
          interval_hours: 168,
          exclude_paths: [excludedDir],
        },
      },
      workspaces: [
        {
          id: enabledWsId,
          name: 'Enabled WS',
          root: enabledWsRoot,
          createdAt: 1796083200000,
          lastOpenedAt: 1796083200000,
          pinned: false,
        },
        {
          id: disabledWsCanonicalId,
          name: 'Disabled WS',
          root: disabledWsRoot,
          createdAt: 1796083200000,
          lastOpenedAt: 1796083200000,
          pinned: false,
        },
      ],
    });

    await harness.store.put({
      action: 'create',
      scope: { kind: 'workspace', workspaceId: disabledWsCanonicalId },
      type: 'project',
      title: 'Disabled workspace expired entry',
      body: 'Should be skipped by resolveScanScopes.',
      validity: { check: 'Check date', until: '2020-01-01T00:00:00Z' },
      source: { writer: 'agent' },
      reason: 'Seed disabled workspace entry',
    });

    const globalMixedRefs = await harness.store.put({
      action: 'create',
      scope: { kind: 'global' },
      type: 'reference',
      title: 'Mixed path pointers',
      body: [
        `Admitted ok: ${existingInside}`,
        `Admitted missing: ${missingInside}`,
        `Sibling prefix missing: ${siblingMissing}`,
        `Excluded: ${excludedTarget}`,
        `Disabled workspace: ${disabledTarget}`,
        `Outside host: ${outsideTarget}`,
        ...(linksCreated
          ? [
              `Escape outside: ${join(escapeLinkDir, 'unadmitted.txt')}`,
              `Escape excluded: ${join(escapeExcludedLinkDir, 'secret-note.txt')}`,
            ]
          : []),
      ].join('\n'),
      basis: {
        kind: 'observed',
        note: 'Observed paths',
        refs: [
          existingInside,
          missingInside,
          siblingMissing,
          excludedTarget,
          disabledTarget,
          outsideTarget,
          ...(linksCreated
            ? [
                join(escapeLinkDir, 'unadmitted.txt'),
                join(escapeExcludedLinkDir, 'secret-note.txt'),
              ]
            : []),
        ],
      },
      source: { writer: 'agent' },
      reason: 'Seed containment test',
    });

    const perCallExcludedDir = join(enabledWsRoot, 'per-call-excluded');
    await mkdir(perCallExcludedDir, { recursive: true });
    const perCallExcludedFile = join(perCallExcludedDir, 'missing-secret.txt');
    const perCallEntry = await harness.store.put({
      action: 'create',
      scope: { kind: 'workspace', workspaceId: enabledWsId },
      type: 'reference',
      title: 'Per-call exclusion entry',
      body: `See ${perCallExcludedFile}`,
      basis: { kind: 'derived', note: 'Per-call excluded ref', refs: [perCallExcludedFile] },
      source: { writer: 'agent' },
      reason: 'Seed per-call exclusion',
    });

    const statSpy = vi.spyOn(fsPromises, 'stat');
    const scan = await harness.gardener.scan({
      scopes: [
        { kind: 'global' },
        { kind: 'workspace', workspaceId: enabledWsId },
        { kind: 'workspace', workspaceId: disabledWsCanonicalId },
        { kind: 'persona_workspace', workspaceId: disabledWsCanonicalId, personaId: 'assistant-role' },
      ],
      exclude_paths: [perCallExcludedDir],
    });

    expect(scan.scopes.map((item) => item.scope)).toEqual([
      { kind: 'global' },
      { kind: 'workspace', workspaceId: enabledWsId },
    ]);

    const statPaths = statSpy.mock.calls.map(([target]) => String(target).replaceAll('\\', '/').toLowerCase());
    const normalizedOutside = outsideDir.replaceAll('\\', '/').toLowerCase();
    const normalizedExcluded = excludedDir.replaceAll('\\', '/').toLowerCase();
    const normalizedDisabled = disabledWsRoot.replaceAll('\\', '/').toLowerCase();
    const normalizedPerCallExcluded = perCallExcludedDir.replaceAll('\\', '/').toLowerCase();

    expect(statPaths.some((p) => p.startsWith(normalizedOutside))).toBe(false);
    expect(statPaths.some((p) => p.startsWith(normalizedExcluded) && !p.startsWith(siblingDir.replaceAll('\\', '/').toLowerCase()))).toBe(false);
    expect(statPaths.some((p) => p.startsWith(normalizedDisabled))).toBe(false);
    expect(statPaths.some((p) => p.startsWith(normalizedPerCallExcluded))).toBe(false);
    expect(statPaths.some((p) => p === existingInside.replaceAll('\\', '/').toLowerCase())).toBe(true);

    const brokenFinding = scan.findings.find(
      (f) => f.kind === 'broken_local_ref' && f.target_id === globalMixedRefs.entry.id,
    );
    expect(brokenFinding).toBeDefined();
    expect(brokenFinding?.target_basis_kind).toBe('observed');
    const brokenLocators = brokenFinding?.evidence.map((item) => item.locator) ?? [];
    expect(brokenLocators).toContain(missingInside);
    expect(brokenLocators).toContain(siblingMissing);
    expect(brokenLocators).not.toContain(existingInside);
    expect(brokenLocators).not.toContain(excludedTarget);
    expect(brokenLocators).not.toContain(disabledTarget);
    expect(brokenLocators).not.toContain(outsideTarget);

    expect(
      scan.findings.some((f) => f.kind === 'broken_local_ref' && f.target_id === perCallEntry.entry.id),
    ).toBe(false);

    const serializedScan = JSON.stringify(scan);
    for (const forbidden of [
      excludedTarget,
      disabledTarget,
      outsideTarget,
      perCallExcludedFile,
      'secret-note.txt',
      'disabled-note.txt',
      'unadmitted.txt',
      'missing-secret.txt',
      'outside-host',
      'escape-dir',
      'escape-excluded',
    ]) {
      expect(serializedScan).not.toContain(forbidden);
      expect(serializedScan).not.toContain(JSON.stringify(forbidden).slice(1, -1));
    }

    const outsideUnverified = scan.unverified_refs.filter((ref) => ref.reason === 'outside_admitted_roots');
    expect(outsideUnverified.length).toBeGreaterThanOrEqual(linksCreated ? 2 : 1);
    expect(outsideUnverified.every((ref) => !ref.ref.includes('outside-host') && !ref.ref.includes('unadmitted.txt'))).toBe(true);
    statSpy.mockRestore();
  });

  it('populates target_basis_kind on findings and enforces opt-in protect_human_basis and protect_persona_scope in propose()', async () => {
    const harness = await createSqliteHarness({ hostId: 'host-redzone' });
    const globalScope: MemoryScope = { kind: 'global' };
    const personaScope: MemoryScope = { kind: 'persona', personaId: 'companion' };

    const humanBasisExpired = await harness.store.put({
      action: 'create',
      scope: globalScope,
      type: 'project',
      title: 'Human basis expired note',
      body: 'Confirmed by human in prior turn.',
      basis: { kind: 'human', note: 'Human stated rule directly' },
      validity: { check: 'Recheck', until: '2020-01-01T00:00:00Z' },
      source: { writer: 'agent' },
      reason: 'Seed human-basis agent entry',
    });

    const observedExpired = await harness.store.put({
      action: 'create',
      scope: globalScope,
      type: 'project',
      title: 'Observed expired note',
      body: 'Observed build script timeout.',
      basis: { kind: 'observed', note: 'Observed during run' },
      validity: { check: 'Recheck', until: '2020-01-01T00:00:00Z' },
      source: { writer: 'agent' },
      reason: 'Seed observed agent entry',
    });

    const personaExpired = await harness.store.put({
      action: 'create',
      scope: personaScope,
      type: 'project',
      title: 'Persona expired note',
      body: 'Persona memory item.',
      basis: { kind: 'derived', note: 'Derived persona fact' },
      validity: { check: 'Recheck', until: '2020-01-01T00:00:00Z' },
      source: { writer: 'agent' },
      reason: 'Seed persona entry',
    });

    const scan = await harness.gardener.scan({ scopes: [globalScope, personaScope] });
    const humanFinding = scan.findings.find((f) => f.target_id === humanBasisExpired.entry.id);
    const observedFinding = scan.findings.find((f) => f.target_id === observedExpired.entry.id);
    const personaFinding = scan.findings.find((f) => f.target_id === personaExpired.entry.id);

    expect(humanFinding?.target_basis_kind).toBe('human');
    expect(observedFinding?.target_basis_kind).toBe('observed');
    expect(personaFinding?.target_basis_kind).toBe('derived');

    const protectedPropose = await harness.gardener.propose({
      protect_human_basis: true,
      protect_persona_scope: true,
      proposals: [
        {
          action: 'prune',
          scope: globalScope,
          target_id: humanBasisExpired.entry.id,
          expected_revision: humanBasisExpired.entry.revision,
          evidence_hash: humanFinding!.evidence_hash,
          reason: 'Automated cleanup should skip human basis',
        },
        {
          action: 'prune',
          scope: personaScope,
          target_id: personaExpired.entry.id,
          expected_revision: personaExpired.entry.revision,
          evidence_hash: personaFinding!.evidence_hash,
          reason: 'Automated cleanup should skip persona scope',
        },
        {
          action: 'prune',
          scope: globalScope,
          target_id: observedExpired.entry.id,
          expected_revision: observedExpired.entry.revision,
          evidence_hash: observedFinding!.evidence_hash,
          reason: 'Automated cleanup may stage observed entry',
        },
      ],
    });
    expect(protectedPropose.proposed).toBe(1);
    expect(protectedPropose.skipped).toBe(2);
    expect(protectedPropose.results[0]).toMatchObject({ status: 'skipped', code: 'frozen_human_basis' });
    expect(protectedPropose.results[1]).toMatchObject({ status: 'skipped', code: 'frozen_persona_scope' });
    expect(protectedPropose.results[2]).toMatchObject({ status: 'proposed' });

    const manualPropose = await harness.gardener.propose({
      proposals: [
        {
          action: 'prune',
          scope: globalScope,
          target_id: humanBasisExpired.entry.id,
          expected_revision: humanBasisExpired.entry.revision,
          evidence_hash: humanFinding!.evidence_hash,
          reason: 'Manual proposal preserves default behavior',
        },
        {
          action: 'prune',
          scope: personaScope,
          target_id: personaExpired.entry.id,
          expected_revision: personaExpired.entry.revision,
          evidence_hash: personaFinding!.evidence_hash,
          reason: 'Manual persona proposal preserves default behavior',
        },
      ],
    });
    expect(manualPropose.proposed).toBe(2);
    expect(manualPropose.skipped).toBe(0);
  });
});
