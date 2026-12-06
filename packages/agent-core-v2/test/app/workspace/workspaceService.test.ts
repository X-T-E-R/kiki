import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { promises as fsp } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { LifecycleScope } from '#/app/scopes';
import {
  ScopeActivation,
  _clearScopedRegistryForTests,
  registerScopedService,
} from '#/_base/di/scope';
import { createScopedTestHost, stubPair } from '#/_base/di/test';
import { ILogService } from '#/_base/log/log';
import { encodeLegacyWorkDirKey, encodeWorkDirKey, workspaceRootKey } from '#/_base/utils/workdir-slug';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IFlagService } from '#/app/flag/flag';
import { ISessionIndex, ISessionIndexMirror } from '#/app/sessionIndex/sessionIndex';
import { FileSessionIndex } from '#/app/sessionIndex/sessionIndexService';
import { FileWorkspacePersistence } from '#/app/workspace/fileWorkspacePersistence';
import { IWorkspaceService } from '#/app/workspace/workspace';
import { WorkspaceService } from '#/app/workspace/workspaceService';
import { IWorkspacePersistence, type PersistedWorkspaceEntry } from '#/app/workspace/workspacePersistence';
import { ErrorCodes } from '#/errors';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { HostFsWatchService } from '#/os/backends/node-local/hostFsWatchService';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { IHostFsWatchService } from '#/os/interface/hostFsWatch';
import { AppendLogStore } from '#/persistence/backends/node-fs/appendLogStore';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { IAppendLogStore } from '#/persistence/interface/appendLogStore';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IQueryStore } from '#/persistence/interface/queryStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';

import { stubLog } from '../../_base/log/stubs';
import { stubQueryStore } from '../../persistence/interface/stubs';
import { stubBootstrap } from '../bootstrap/stubs';
import { stubFlag } from '../flag/stubs';
import { stubSessionIndexMirror } from '../sessionIndex/stubs';

interface SessionIndexLine {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly workDir: string;
  readonly sourceRoot?: string;
}

describe('WorkspaceService (file-backed)', () => {
  let homeDir: string;
  let currentHost: ReturnType<typeof createScopedTestHost> | undefined;

  beforeEach(async () => {
    _clearScopedRegistryForTests();
    registerScopedService(
      LifecycleScope.App,
      IWorkspacePersistence,
      FileWorkspacePersistence,
      ScopeActivation.OnDemand,
      'workspace',
    );
    registerScopedService(
      LifecycleScope.App,
      ISessionIndex,
      FileSessionIndex,
      ScopeActivation.OnDemand,
      'sessionIndex',
    );
    registerScopedService(
      LifecycleScope.App,
      IWorkspaceService,
      WorkspaceService,
      ScopeActivation.OnDemand,
      'workspace',
    );
    homeDir = await fsp.mkdtemp(join(os.tmpdir(), 'ws-registry-'));
  });

  afterEach(async () => {
    await currentHost?.dispose();
    currentHost = undefined;
    await fsp.rm(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  function build(hostFs: IHostFileSystem = new HostFileSystem()): IWorkspaceService {
    const fileStorage = new FileStorageService(homeDir);
    const host = createScopedTestHost([
      stubPair(IFileSystemStorageService, fileStorage),
      stubPair(IAtomicDocumentStore, new JsonAtomicDocumentStore(fileStorage)),
      stubPair(IAppendLogStore, new AppendLogStore(fileStorage)),
      stubPair(IBootstrapService, stubBootstrap(homeDir)),
      stubPair(IQueryStore, stubQueryStore()),
      stubPair(ISessionIndexMirror, stubSessionIndexMirror()),
      stubPair(IFlagService, stubFlag(false)),
      stubPair(ILogService, stubLog()),
      stubPair(IHostFileSystem, hostFs),
      stubPair(IHostFsWatchService, new HostFsWatchService()),
    ]);
    currentHost = host;
    return host.app.accessor.get(IWorkspaceService);
  }

  async function restart(): Promise<IWorkspaceService> {
    await currentHost?.dispose();
    currentHost = undefined;
    return build();
  }

  function allDirsHostFs(): IHostFileSystem {
    return {
      stat: () => Promise.resolve({ isFile: false, isDirectory: true, size: 0 }),
    } as unknown as IHostFileSystem;
  }

  async function seedSessionIndex(entries: SessionIndexLine[]): Promise<void> {
    const text = `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;
    await fsp.writeFile(join(homeDir, 'session_index.jsonl'), text, 'utf8');
  }

  async function seedSessionState(
    workspaceId: string,
    sessionId: string,
    state: Record<string, unknown>,
  ): Promise<void> {
    const dir = join(homeDir, 'sessions', workspaceId, sessionId);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(join(dir, 'state.json'), JSON.stringify(state), 'utf8');
  }

  async function writeWorkspacesJson(
    workspaces: Record<string, PersistedWorkspaceEntry>,
    extra?: { readonly deleted_workspace_ids?: unknown },
  ): Promise<void> {
    await fsp.writeFile(
      join(homeDir, 'workspaces.json'),
      JSON.stringify({ version: 1, workspaces, ...extra }),
      'utf8',
    );
  }

  async function readWorkspacesJson(): Promise<{
    workspaces: Record<string, PersistedWorkspaceEntry>;
    deleted_workspace_ids?: unknown;
  }> {
    return JSON.parse(await fsp.readFile(join(homeDir, 'workspaces.json'), 'utf8')) as {
      workspaces: Record<string, PersistedWorkspaceEntry>;
      deleted_workspace_ids?: unknown;
    };
  }

  it('shares unchanged catalog reads without repeating document IO', async () => {
    const root = join(homeDir, 'catalog-root');
    const id = encodeWorkDirKey(root);
    await writeWorkspacesJson({ [id]: { root, name: 'catalog', created_at: '2026-01-01T00:00:00.000Z', last_opened_at: '2026-01-01T00:00:00.000Z' } });
    const registry = build();
    const documents = currentHost!.app.accessor.get(IAtomicDocumentStore);
    const reads = vi.spyOn(documents, 'get');
    await Promise.all(Array.from({ length: 8 }, () => registry.get(id)));
    expect(reads.mock.calls.filter(([scope, key]) => scope === '' && key === 'workspaces.json')).toHaveLength(1);
    reads.mockClear();
    await Promise.all(Array.from({ length: 8 }, () => registry.get(id)));
    expect(reads.mock.calls.filter(([scope, key]) => scope === '' && key === 'workspaces.json')).toHaveLength(0);
    await writeWorkspacesJson({ [id]: { root, name: 'external replacement', created_at: '2026-01-01T00:00:00.000Z', last_opened_at: '2026-01-01T00:00:00.000Z' } });
    expect((await registry.get(id))?.name).toBe('external replacement');
    expect(reads.mock.calls.filter(([scope, key]) => scope === '' && key === 'workspaces.json')).toHaveLength(1);
  });

  it('creates and opens a registered workspace while legacy inventory discovery is stalled', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const read = vi.spyOn(FileSessionIndex.prototype, 'listRecent').mockImplementation(async () => {
      await gate;
      return { items: [] };
    });
    const registry = build();
    const listing = registry.list();
    await vi.waitFor(() => { expect(read).toHaveBeenCalled(); });
    try {
      const created = await registry.createOrTouch(homeDir, 'new project');
      expect(await registry.get(created.id)).toEqual(created);
      let saved = false;
      const updating = registry.update(created.id, { name: 'renamed project', pinned: true }).then(() => { saved = true; });
      await vi.waitFor(() => { expect(saved).toBe(true); }, { timeout: 500 });
      await updating;
      expect(await registry.get(created.id)).toMatchObject({ name: 'renamed project', pinned: true });
      release();
      expect((await listing).map((item) => item.id)).toContain(created.id);
      expect((await readWorkspacesJson()).workspaces[created.id]).toMatchObject({ name: 'renamed project', pinned: true });
    } finally { release(); read.mockRestore(); await listing; }
  });

  it('persists the catalog across registry instances', async () => {
    const created = await build().createOrTouch(homeDir, 'proj');

    const list = await (await restart()).list();
    expect(list.map((w) => w.id)).toContain(created.id);
    expect(list.find((w) => w.id === created.id)?.name).toBe('proj');
  });

  it('rebuilds from session_index.jsonl when workspaces.json is absent', async () => {
    const workA = join(homeDir, 'proj-a');
    const workB = join(homeDir, 'proj-b');
    await seedSessionIndex([
      {
        sessionId: 's1',
        sessionDir: join(homeDir, 'sessions', encodeWorkDirKey(workA), 's1'),
        workDir: workA,
      },
      {
        sessionId: 's2',
        sessionDir: join(homeDir, 'sessions', encodeWorkDirKey(workB), 's2'),
        workDir: workB,
      },
      {
        sessionId: 's3',
        sessionDir: join(homeDir, 'sessions', encodeWorkDirKey(workA), 's3'),
        workDir: workA,
      },
    ]);

    const list = await build().list();
    expect(list.map((w) => w.id).toSorted()).toEqual(
      [encodeWorkDirKey(workA), encodeWorkDirKey(workB)].toSorted(),
    );
    const a = list.find((w) => w.id === encodeWorkDirKey(workA));
    expect(a?.root).toBe(workA);
    expect(a?.name).toBe('proj-a');

    expect((await (await restart()).list()).map((w) => w.id).toSorted()).toEqual(
      list.map((w) => w.id).toSorted(),
    );
  });

  it('recovers the original workspace from its legacy entry without adding a rebound cwd', async () => {
    const original = join(homeDir, 'original');
    const moved = join(homeDir, 'moved');
    const id = encodeWorkDirKey(original);
    await fsp.writeFile(join(homeDir, 'workspaces.json'), JSON.stringify({
      version: 1,
      workspaces: {},
      legacy_discovery_incomplete: true,
    }));
    await seedSessionIndex([{
      sessionId: 'rebound',
      sessionDir: join(homeDir, 'sessions', id, 'rebound'),
      workDir: original,
    }]);
    await seedSessionState(id, 'rebound', { cwd: moved, createdAt: 1, updatedAt: 1 });

    expect(await build().list()).toMatchObject([{ id, root: original }]);
  });

  it('does not synthesize a workspace at a managed worktree session cwd', async () => {
    const sourceRoot = join(homeDir, 'source');
    const checkout = join(homeDir, 'worktrees', 'bucket');
    await seedSessionIndex([{
      sessionId: 'isolated',
      sessionDir: join(homeDir, 'sessions', encodeWorkDirKey(sourceRoot), 'isolated'),
      workDir: checkout,
      sourceRoot,
    }]);
    const list = await build().list();
    expect(list.map((workspace) => workspace.root)).toEqual([sourceRoot]);
  });

  it('uses the source workspace when rebuilding from only an isolated session state', async () => {
    const sourceRoot = join(homeDir, 'source');
    await seedSessionState(encodeWorkDirKey(sourceRoot), 'isolated', {
      cwd: join(homeDir, 'worktrees', 'bucket'),
      worktree: { sourceRoot, worktreeId: 'wt_test', branch: 'kiki/test', baseRef: 'HEAD' },
      createdAt: 1,
      updatedAt: 1,
    });
    expect((await build().list()).map((workspace) => workspace.root)).toEqual([sourceRoot]);
  });

  it('rebuilds from paged authoritative session states when both indexes are absent', async () => {
    const workA = join(homeDir, 'from-session-a');
    const workB = join(homeDir, 'from-session-b');
    const workspaceId = 'wd_authoritative';
    for (let index = 0; index < 101; index += 1) {
      await seedSessionState(workspaceId, `s-${index.toString().padStart(3, '0')}`, {
        cwd: index === 100 ? workB : workA,
        createdAt: 1_000 - index,
        updatedAt: 1_000 - index,
        archived: index % 2 === 0,
      });
    }
    await seedSessionState(workspaceId, 's-relative', {
      cwd: 'relative/path',
      createdAt: 0,
      updatedAt: 0,
    });

    const list = await build().list();

    expect(list.map((workspace) => workspace.root).toSorted()).toEqual(
      [workA, workB].toSorted(),
    );
    expect(Object.keys((await readWorkspacesJson()).workspaces).toSorted()).toEqual(
      [encodeWorkDirKey(workA), encodeWorkDirKey(workB)].toSorted(),
    );
  });

  it('self-heals an empty catalog from sessions without reviving deleted workspace ids', async () => {
    const deleted = join(homeDir, 'deleted-session-root');
    const fresh = join(homeDir, 'fresh-session-root');
    const deletedWorkspaceId = 'wd_deleted_legacy';
    await writeWorkspacesJson({}, { deleted_workspace_ids: [deletedWorkspaceId] });
    await seedSessionState(deletedWorkspaceId, 'deleted-session', {
      cwd: deleted,
      createdAt: 2,
      updatedAt: 2,
    });
    await seedSessionState('wd_fresh', 'fresh-session', {
      cwd: fresh,
      createdAt: 1,
      updatedAt: 1,
    });

    const list = await build().list();

    expect(list.map((workspace) => workspace.root)).toEqual([fresh]);
    const saved = await readWorkspacesJson();
    expect(saved.deleted_workspace_ids).toEqual([deletedWorkspaceId]);
    expect(saved.workspaces[encodeWorkDirKey(deleted)]).toBeUndefined();
    expect(saved.workspaces[encodeWorkDirKey(fresh)]?.root).toBe(fresh);
  });

  it('rebuilds empty when neither file nor session state exists', async () => {
    expect(await build().list()).toEqual([]);
  });

  it('does not use session-state recovery for a non-empty catalog', async () => {
    const existing = join(homeDir, 'existing-catalog-root');
    const sessionOnly = join(homeDir, 'session-only-root');
    await writeWorkspacesJson({
      [encodeWorkDirKey(existing)]: {
        root: existing,
        name: 'existing',
        created_at: '2024-01-01T00:00:00.000Z',
        last_opened_at: '2024-01-02T00:00:00.000Z',
      },
    });
    await seedSessionState('wd_session_only', 'session-only', {
      cwd: sessionOnly,
      createdAt: 1,
      updatedAt: 1,
    });

    expect((await build().list()).map((workspace) => workspace.root)).toEqual([existing]);
  });

  it('merges session-index workDirs into an existing catalog on load', async () => {
    const work = join(homeDir, 'existing');
    const fromIndex = join(homeDir, 'from-index');
    await writeWorkspacesJson({
      [encodeWorkDirKey(work)]: {
        root: work,
        name: 'existing',
        created_at: '2024-01-01T00:00:00.000Z',
        last_opened_at: '2024-01-02T00:00:00.000Z',
      },
    });
    await seedSessionIndex([
      {
        sessionId: 's9',
        sessionDir: join(homeDir, 'sessions', encodeWorkDirKey(fromIndex), 's9'),
        workDir: fromIndex,
      },
    ]);

    const list = await build().list();
    expect(list.map((w) => w.id).toSorted()).toEqual(
      [encodeWorkDirKey(work), encodeWorkDirKey(fromIndex)].toSorted(),
    );
    const existing = list.find((w) => w.id === encodeWorkDirKey(work));
    expect(existing?.name).toBe('existing');
    expect(existing?.lastOpenedAt).toBe(Date.parse('2024-01-02T00:00:00.000Z'));
    expect(list.find((w) => w.id === encodeWorkDirKey(fromIndex))?.name).toBe('from-index');

    expect((await (await restart()).list()).map((w) => w.id).toSorted()).toEqual(
      list.map((w) => w.id).toSorted(),
    );
  });

  it('merge skips tombstoned ids and tolerates a dirty deleted_workspace_ids field', async () => {
    const work = join(homeDir, 'existing');
    const deleted = join(homeDir, 'deleted');
    const fresh = join(homeDir, 'fresh');
    await writeWorkspacesJson(
      {
        [encodeWorkDirKey(work)]: {
          root: work,
          name: 'existing',
          created_at: '2024-01-01T00:00:00.000Z',
          last_opened_at: '2024-01-02T00:00:00.000Z',
        },
      },
      { deleted_workspace_ids: [encodeWorkDirKey(deleted), 42, null] },
    );
    await seedSessionIndex([
      {
        sessionId: 's1',
        sessionDir: join(homeDir, 'sessions', encodeWorkDirKey(deleted), 's1'),
        workDir: deleted,
      },
      {
        sessionId: 's2',
        sessionDir: join(homeDir, 'sessions', encodeWorkDirKey(fresh), 's2'),
        workDir: fresh,
      },
    ]);

    const list = await build().list();
    expect(list.map((w) => w.id).toSorted()).toEqual(
      [encodeWorkDirKey(work), encodeWorkDirKey(fresh)].toSorted(),
    );
  });

  it('delete tombstones the id and the merge never resurrects it', async () => {
    const dirA = join(homeDir, 'dir-a');
    const dirB = join(homeDir, 'dir-b');
    await fsp.mkdir(dirA);
    await fsp.mkdir(dirB);
    const registry = build();
    const a = await registry.createOrTouch(dirA);
    await registry.createOrTouch(dirB);

    await registry.delete(a.id);
    expect((await registry.list()).map((w) => w.id)).toEqual([encodeWorkDirKey(dirB)]);

    const onDisk = await readWorkspacesJson();
    expect(onDisk.deleted_workspace_ids).toEqual([a.id]);
    expect(onDisk.workspaces[a.id]).toBeUndefined();

    await seedSessionIndex([
      {
        sessionId: 's1',
        sessionDir: join(homeDir, 'sessions', a.id, 's1'),
        workDir: dirA,
      },
    ]);
    expect((await (await restart()).list()).map((w) => w.id)).toEqual([encodeWorkDirKey(dirB)]);
  });

  it('createOrTouch clears the deletion tombstone', async () => {
    const dirA = join(homeDir, 'dir-a');
    await fsp.mkdir(dirA);
    const registry = build();
    const a = await registry.createOrTouch(dirA);
    await registry.delete(a.id);

    await registry.createOrTouch(dirA);
    expect((await registry.list()).map((w) => w.id)).toEqual([a.id]);
    expect(await readWorkspacesJson().then((f) => f.deleted_workspace_ids)).toEqual([]);

    expect((await (await restart()).list()).map((w) => w.id)).toEqual([a.id]);
  });

  it('createOrTouch preserves external additions and tombstones written after load', async () => {
    const dirA = join(homeDir, 'dir-a');
    const dirB = join(homeDir, 'dir-b');
    const dirC = join(homeDir, 'dir-c');
    await fsp.mkdir(dirA);
    await fsp.mkdir(dirC);
    const registry = build();
    await registry.createOrTouch(dirA);

    const onDisk = await readWorkspacesJson();
    onDisk.workspaces[encodeWorkDirKey(dirB)] = {
      root: dirB,
      name: 'dir-b',
      created_at: '2024-01-01T00:00:00.000Z',
      last_opened_at: '2024-01-01T00:00:00.000Z',
    };
    await fsp.writeFile(
      join(homeDir, 'workspaces.json'),
      JSON.stringify({
        version: 1,
        workspaces: onDisk.workspaces,
        deleted_workspace_ids: ['wd_external_tombstone'],
      }),
      'utf8',
    );

    await registry.createOrTouch(dirC);

    const after = await readWorkspacesJson();
    expect(Object.keys(after.workspaces).toSorted()).toEqual(
      [encodeWorkDirKey(dirA), encodeWorkDirKey(dirB), encodeWorkDirKey(dirC)].toSorted(),
    );
    expect(after.deleted_workspace_ids).toEqual(['wd_external_tombstone']);
    expect((await registry.list()).map((w) => w.id)).toContain(encodeWorkDirKey(dirB));
  });

  it('delete adds its tombstone on top of the current file state', async () => {
    const dirA = join(homeDir, 'dir-a');
    await fsp.mkdir(dirA);
    const registry = build();
    const a = await registry.createOrTouch(dirA);

    const onDisk = await readWorkspacesJson();
    await fsp.writeFile(
      join(homeDir, 'workspaces.json'),
      JSON.stringify({
        version: 1,
        workspaces: onDisk.workspaces,
        deleted_workspace_ids: ['wd_external_tombstone'],
      }),
      'utf8',
    );

    await registry.delete(a.id);

    const after = await readWorkspacesJson();
    expect(after.workspaces[a.id]).toBeUndefined();
    expect((after.deleted_workspace_ids as string[]).toSorted()).toEqual(
      ['wd_external_tombstone', a.id].toSorted(),
    );
  });

  it('update renames the current file entry and misses externally removed ids', async () => {
    const dirA = join(homeDir, 'dir-a');
    await fsp.mkdir(dirA);
    const registry = build();
    const a = await registry.createOrTouch(dirA);

    const onDisk = await readWorkspacesJson();
    const entry = onDisk.workspaces[a.id];
    if (entry === undefined) throw new Error('seed entry missing');
    onDisk.workspaces[a.id] = { ...entry, name: 'external-name' };
    await fsp.writeFile(
      join(homeDir, 'workspaces.json'),
      JSON.stringify({ version: 1, workspaces: onDisk.workspaces, deleted_workspace_ids: [] }),
      'utf8',
    );

    const renamed = await registry.update(a.id, { name: 'local-name' });
    expect(renamed?.name).toBe('local-name');
    expect(renamed?.lastOpenedAt).toBe(Date.parse(entry.last_opened_at));

    await fsp.writeFile(
      join(homeDir, 'workspaces.json'),
      JSON.stringify({ version: 1, workspaces: {}, deleted_workspace_ids: [] }),
      'utf8',
    );
    expect(await registry.update(a.id, { name: 'whatever' })).toBeUndefined();
  });

  it('writes through on update and delete', async () => {
    const created = await build().createOrTouch(homeDir, 'proj');
    await build().update(created.id, { name: 'renamed' });

    expect((await (await restart()).get(created.id))?.name).toBe('renamed');

    await build().delete(created.id);
    expect(await (await restart()).get(created.id)).toBeUndefined();
  });

  it('defaults pinned to false and round-trips it through the catalog file', async () => {
    const created = await build().createOrTouch(homeDir, 'proj');
    expect(created.pinned).toBe(false);
    expect(await readWorkspacesJson().then((f) => f.workspaces[created.id]?.pinned)).toBeUndefined();

    const pinned = await build().update(created.id, { pinned: true });
    expect(pinned?.pinned).toBe(true);
    expect(pinned?.name).toBe('proj');
    expect(await readWorkspacesJson().then((f) => f.workspaces[created.id]?.pinned)).toBe(true);
    expect((await (await restart()).get(created.id))?.pinned).toBe(true);

    expect((await build().createOrTouch(homeDir)).pinned).toBe(true);

    await build().update(created.id, { pinned: false });
    expect((await (await restart()).get(created.id))?.pinned).toBe(false);
  });

  it('leaves pinned untouched when the patch only renames', async () => {
    const registry = build();
    const created = await registry.createOrTouch(homeDir, 'proj');
    await registry.update(created.id, { pinned: true });

    const renamed = await registry.update(created.id, { name: 'renamed' });
    expect(renamed?.name).toBe('renamed');
    expect(renamed?.pinned).toBe(true);
  });

  it('rejects createOrTouch when the root directory does not exist', async () => {
    const missing = join(homeDir, 'never-created');
    await expect(build().createOrTouch(missing)).rejects.toMatchObject({
      code: ErrorCodes.FS_PATH_NOT_FOUND,
    });
    expect(await build().list()).toEqual([]);
  });

  it('rejects createOrTouch when the root is not a directory', async () => {
    const file = join(homeDir, 'a-file.txt');
    await fsp.writeFile(file, 'hi', 'utf8');
    await expect(build().createOrTouch(file)).rejects.toMatchObject({
      code: ErrorCodes.FS_PATH_NOT_FOUND,
    });
    expect(await build().list()).toEqual([]);
  });

  it('accepts createOrTouch when the root is given through a symlink', async () => {
    const real = join(homeDir, 'real-root');
    await fsp.mkdir(real, { recursive: true });
    const link = join(homeDir, 'link-root');
    await fsp.symlink(real, link, process.platform === 'win32' ? 'junction' : 'dir');
    const ws = await build().createOrTouch(link);
    expect(ws.root).toBe(link);
    expect(ws.id).toBe(encodeWorkDirKey(link));
  });

  it('rejects createOrTouch when a parent of the root is not a directory', async () => {
    const file = join(homeDir, 'a-file.txt');
    await fsp.writeFile(file, 'hi', 'utf8');
    await expect(build().createOrTouch(join(file, 'child'))).rejects.toMatchObject({
      code: ErrorCodes.FS_PATH_NOT_FOUND,
    });
  });

  it('collapses duplicate registered entries for the same root, preferring the canonical id', async () => {
    const root = join(homeDir, 'dup');
    const canonicalId = encodeWorkDirKey(root);
    const legacyId = 'wd_duplegacy_deadbeef0000';
    const entry: PersistedWorkspaceEntry = {
      root,
      name: 'dup',
      created_at: '2026-01-01T00:00:00.000Z',
      last_opened_at: '2026-01-01T00:00:00.000Z',
    };
    await writeWorkspacesJson({
      [legacyId]: entry,
      [canonicalId]: entry,
    });

    const list = await build().list();
    const matches = list.filter((w) => w.root === root);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.id).toBe(canonicalId);
  });

  it('folds Windows casing/slash variants onto the first-registered entry', async () => {
    const registry = build(allDirsHostFs());

    const first = await registry.createOrTouch('C:\\Users\\Foo\\Proj');
    const cased = await registry.createOrTouch('c:\\Users\\Foo\\Proj');
    const slashed = await registry.createOrTouch('C:/Users/Foo/Proj/');

    expect(cased.id).toBe(first.id);
    expect(slashed.id).toBe(first.id);
    expect(cased.root).toBe('C:\\Users\\Foo\\Proj');
    expect(cased.name).toBe(first.name);
    expect(cased.lastOpenedAt).toBeGreaterThanOrEqual(first.lastOpenedAt);
    expect(await registry.list()).toHaveLength(1);

    const reloaded = await (await restart()).list();
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]?.root).toBe('C:\\Users\\Foo\\Proj');
  });

  it('merges legacy entries whose roots differ only by casing, preferring the canonical id', async () => {
    const lowerRoot = 'c:\\users\\foo\\proj';
    const typedRoot = 'C:\\Users\\Foo\\Proj';
    const legacyId = 'wd_proj_deadbeef0002';
    const canonicalId = encodeWorkDirKey(lowerRoot);
    const entry = (root: string): PersistedWorkspaceEntry => ({
      root,
      name: 'proj',
      created_at: '2026-01-01T00:00:00.000Z',
      last_opened_at: '2026-01-01T00:00:00.000Z',
    });
    await writeWorkspacesJson({
      [legacyId]: entry(typedRoot),
      [canonicalId]: entry(lowerRoot),
    });

    const registry = build();
    expect((await registry.findRegisteredByRoot(typedRoot))?.id).toBe(canonicalId);
    const list = await registry.list();
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(canonicalId);
    expect(list[0]?.root).toBe(lowerRoot);
  });

  it('findRegisteredById reads the catalog without triggering legacy discovery or saving', async () => {
    const registeredRoot = '/tmp/registered';
    const registeredId = encodeWorkDirKey(registeredRoot);
    const unmergedRoot = '/tmp/unmerged';
    const unmergedId = encodeWorkDirKey(unmergedRoot);
    await writeWorkspacesJson({
      [registeredId]: {
        root: registeredRoot,
        name: 'registered',
        created_at: '2026-01-01T00:00:00.000Z',
        last_opened_at: '2026-01-01T00:00:00.000Z',
      },
    });
    await seedSessionIndex([
      { sessionId: 's-unmerged', sessionDir: `sessions/${unmergedId}/s-unmerged`, workDir: unmergedRoot },
    ]);
    const before = await fsp.readFile(join(homeDir, 'workspaces.json'), 'utf8');

    const registry = build();
    expect((await registry.findRegisteredById(registeredId))?.root).toBe(registeredRoot);
    expect(await registry.findRegisteredById(unmergedId)).toBeUndefined();
    expect(await fsp.readFile(join(homeDir, 'workspaces.json'), 'utf8')).toBe(before);
  });

  it('rebuild folds session-index workDir variants into one workspace', async () => {
    const firstSeen = '//Host/Share/Proj';
    await seedSessionIndex([
      { sessionId: 's1', sessionDir: 'sessions/a/s1', workDir: firstSeen },
      { sessionId: 's2', sessionDir: 'sessions/b/s2', workDir: '//host/share/Proj/' },
      { sessionId: 's3', sessionDir: 'sessions/c/s3', workDir: '//HOST/SHARE/PROJ' },
    ]);

    const list = await build().list();
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(encodeWorkDirKey(firstSeen));
    expect(list[0]?.root).toBe(firstSeen);
  });

  it('keeps POSIX roots case-sensitive', async () => {
    const registry = build(allDirsHostFs());

    const upper = await registry.createOrTouch('/tmp/Foo');
    const lower = await registry.createOrTouch('/tmp/foo');

    expect(lower.id).not.toBe(upper.id);
    expect((await registry.list()).map((w) => w.root).toSorted()).toEqual(['/tmp/Foo', '/tmp/foo']);
  });

  it('hashes one Windows path identity across case, separators, trailing slashes, and dot segments', () => {
    const typed = encodeWorkDirKey('C:/Projects/ExampleApp');
    const equivalent = encodeWorkDirKey('c:\\projects\\exampleapp\\.\\nested\\..\\');

    expect(typed).toBe(equivalent);
    expect(typed).toMatch(/^wd_exampleapp_[0-9a-f]{12}$/);
    expect(workspaceRootKey('C:/Projects/ExampleApp/./nested/../')).toBe('c:/projects/exampleapp');
  });

  it('keeps an existing legacy workspace bucket when rebuilding from its session index', async () => {
    const root = 'C:/Projects/ExampleApp';
    const legacyId = encodeLegacyWorkDirKey(root);
    expect(legacyId).not.toBe(encodeWorkDirKey(root));
    await seedSessionIndex([{
      sessionId: 'legacy-session',
      sessionDir: join(homeDir, 'sessions', legacyId, 'legacy-session'),
      workDir: root,
    }]);

    const list = await build(allDirsHostFs()).list();

    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(legacyId);
  });

  it('reuses a legacy workspace bucket found on disk when the catalog is missing', async () => {
    const root = 'C:/Projects/ExampleApp';
    const legacyId = encodeLegacyWorkDirKey(root);
    expect(legacyId).not.toBe(encodeWorkDirKey(root));
    await fsp.mkdir(join(homeDir, 'sessions', legacyId, 'legacy-session'), { recursive: true });

    const workspace = await build(allDirsHostFs()).createOrTouch(root);

    expect(workspace.id).toBe(legacyId);
  });

  it('delete tombstones every folded alias so a legacy split cannot resurface', async () => {
    const typedRoot = 'C:\\Users\\Foo\\Proj';
    const typedId = encodeWorkDirKey(typedRoot);
    const aliasRoot = 'c:\\Users\\Foo\\Proj';
    const aliasId = encodeLegacyWorkDirKey(aliasRoot);
    const indexOnlyRoot = 'C:/users/foo/proj';
    const indexOnlyId = encodeLegacyWorkDirKey(indexOnlyRoot);
    await writeWorkspacesJson({
      [typedId]: {
        root: typedRoot,
        name: 'proj',
        created_at: '2026-01-01T00:00:00.000Z',
        last_opened_at: '2026-01-01T00:00:00.000Z',
      },
      [aliasId]: {
        root: aliasRoot,
        name: 'proj',
        created_at: '2026-01-01T00:00:00.000Z',
        last_opened_at: '2026-01-01T00:00:00.000Z',
      },
    });
    await seedSessionIndex([
      { sessionId: 's1', sessionDir: 'sessions/a/s1', workDir: typedRoot },
      { sessionId: 's2', sessionDir: 'sessions/b/s2', workDir: indexOnlyRoot },
      { sessionId: 's3', sessionDir: 'sessions/c/s3', workDir: join(homeDir, 'unrelated') },
    ]);

    const registry = build();
    await registry.delete(typedId);

    const stillListed = (await registry.list()).filter(
      (w) => workspaceRootKey(w.root) === workspaceRootKey(typedRoot),
    );
    expect(stillListed).toEqual([]);
    const unrelatedId = encodeWorkDirKey(join(homeDir, 'unrelated'));
    const saved = await readWorkspacesJson();
    expect(Object.keys(saved.workspaces)).toEqual([unrelatedId]);
    expect([...(saved.deleted_workspace_ids as string[])].toSorted()).toEqual(
      [typedId, encodeLegacyWorkDirKey(typedRoot), aliasId, indexOnlyId].toSorted(),
    );

    const reopened = await restart();
    const relisted = (await reopened.list()).filter(
      (w) => workspaceRootKey(w.root) === workspaceRootKey(typedRoot),
    );
    expect(relisted).toEqual([]);
    const afterMerge = await readWorkspacesJson();
    expect(Object.keys(afterMerge.workspaces)).toEqual([unrelatedId]);
  });

  it('quarantines corrupt or 0-byte workspaces.json and rebuilds cleanly from disk', async () => {
    const projectRoot = join(homeDir, 'recover-project');
    await fsp.mkdir(projectRoot, { recursive: true });
    const registry = build();
    await registry.createOrTouch(projectRoot);
    await fsp.writeFile(join(homeDir, 'workspaces.json'), '{truncated', 'utf8');

    const reopened = await restart();
    await expect(reopened.list()).resolves.toBeDefined();
    const entries = await fsp.readdir(homeDir);
    expect(entries.some((name) => name.startsWith('workspaces.json.corrupt-'))).toBe(true);

    await fsp.writeFile(join(homeDir, 'workspaces.json'), 'null', 'utf8');
    const reopenedNull = await restart();
    await expect(reopenedNull.list()).resolves.toBeDefined();
  });
});

describe('workspaceRootKey', () => {
  it('folds drive-letter casing and slash direction', () => {
    expect(workspaceRootKey('C:\\Users\\Foo\\Proj')).toBe('c:/users/foo/proj');
    expect(workspaceRootKey('c:/Users/Foo/Proj/')).toBe('c:/users/foo/proj');
    expect(workspaceRootKey('C:\\Users\\Foo\\Proj')).toBe(workspaceRootKey('c:/users/foo/proj'));
  });

  it('folds drive roots before separator stripping can mask the shape', () => {
    expect(workspaceRootKey('C:\\')).toBe('c:');
    expect(workspaceRootKey('C:\\')).toBe(workspaceRootKey('c:\\'));
    expect(workspaceRootKey('C:\\')).toBe(workspaceRootKey('c:/'));
  });

  it('folds UNC hosts and shares', () => {
    expect(workspaceRootKey('\\\\HOST\\Share\\Dir')).toBe('//host/share/dir');
    expect(workspaceRootKey('//HOST/Share/Dir/')).toBe('//host/share/dir');
  });

  it('strips trailing separators but never case-folds POSIX paths', () => {
    expect(workspaceRootKey('/tmp/Foo/')).toBe('/tmp/Foo');
    expect(workspaceRootKey('/tmp/Foo')).not.toBe(workspaceRootKey('/tmp/foo'));
  });
});
