import { describe, expect, it, vi } from 'vitest';

import type { IRetainedUsageService } from '#/app/retainedUsage/retainedUsage';
import { stubFlag } from '../../app/flag/stubs';
import type { Workspace, IWorkspaceService } from '#/app/workspace/workspace';
import { FakeRuntime } from '#/runtime/fakeRuntime';
import type { Runtime } from '#/runtime/runtime';
import type { RuntimeProviderFactory } from '#/runtime/runtimeProvider';
import type { RuntimeRegistry } from '#/runtime/runtimeRegistry';
import type {
  RuntimeProviderHost,
  RuntimeProviderRuntimeHandle,
  RuntimeUnitHandle,
  RuntimeUnitHost,
  RuntimeUnitHostFactory,
} from '#/runtime/runtimeUnitHost';
import { WorkspaceInstanceManager } from '#/workspace/workspaceInstance/workspaceInstanceManagerService';
import { IWorkspaceInstanceManager } from '#/workspace/workspaceInstance/workspaceInstanceManager';
import { _util, IInstantiationService } from '#/_base/di/instantiation';
import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices } from '#/_base/di/test';
import { IWorkspaceService as WorkspaceToken } from '#/app/workspace/workspace';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IHostEnvironment } from '#/os/interface/hostEnvironment';
import { IFlagService } from '#/app/flag/flag';
import { IConfigService } from '#/app/config/config';
import { IAgentProfileRegistry } from '#/app/agentProfileCatalog/agentProfileRegistry';
import { ISshHostService } from '#/app/ssh/sshService';
import type { SshHostRecord } from '#/app/ssh/sshHosts';

const imports = { root: [], imports: [], local: [] } as const;

function deferred(): { readonly promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function workspace(id: string): Workspace {
  return { id, root: `/${id}`, name: id, createdAt: 0, lastOpenedAt: 0, pinned: false };
}

function runtime(workspaceId: string, runtimeId: string, status: Runtime['status'] = 'connecting'): FakeRuntime {
  return new FakeRuntime({ workspaceId, runtimeId, generation: `${runtimeId}-one` }, { status });
}

class TestRuntimeUnitHost implements RuntimeUnitHost {
  private readonly units: RuntimeUnitHandle[] = [];

  constructor(private readonly registry: RuntimeRegistry) {}

  async provide<T extends { dispose(): void | Promise<void> }>(
    _imports: typeof imports,
    prepare: (host: RuntimeProviderHost) => Promise<T>,
  ): Promise<RuntimeUnitHandle> {
    const registrations: RuntimeProviderRuntimeHandle[] = [];
    const host: RuntimeProviderHost = {
      get: () => { throw new Error('no imports'); },
      provide: () => { throw new Error('no local services'); },
      registerRuntime: (value) => {
        const registration = this.registry.register(value);
        const handle: RuntimeProviderRuntimeHandle = {
          runtimeId: value.identity.runtimeId,
          update: async (next) => { await registration.replace(await next()); },
          remove: () => registration.remove(),
        };
        registrations.push(handle);
        return handle;
      },
    };
    let attachment: T;
    try {
      attachment = await prepare(host);
    } catch (error) {
      for (const registration of registrations.toReversed()) await registration.remove();
      throw error;
    }
    let active = true;
    const dispose = async (): Promise<void> => {
      if (!active) return;
      active = false;
      await attachment.dispose();
      for (const registration of registrations.toReversed()) await registration.remove();
      const index = this.units.indexOf(handle);
      if (index >= 0) this.units.splice(index, 1);
    };
    const handle: RuntimeUnitHandle = {
      update: async () => { throw new Error('not supported'); },
      remove: dispose,
      dispose,
    };
    this.units.push(handle);
    return handle;
  }

  async update(): Promise<void> {
    throw new Error('not supported');
  }

  remove(handle: RuntimeUnitHandle): Promise<void> {
    return handle.dispose();
  }

  async dispose(): Promise<void> {
    for (const unit of [...this.units].toReversed()) await unit.dispose();
  }
}

class TestRuntimeUnitHostFactory implements RuntimeUnitHostFactory {
  create(_root: never, registry: RuntimeRegistry): RuntimeUnitHost {
    return new TestRuntimeUnitHost(registry);
  }
}

function provider(
  id: string,
  runtimeId: string,
  events: string[],
  options: { failWorkspace?: string; status?: Runtime['status'] } = {},
): RuntimeProviderFactory {
  return {
    id,
    imports,
    attach: async (context, host) => {
      events.push(`attach:${id}:${context.id}`);
      if (options.failWorkspace === context.id) throw new Error(`attach failed ${context.id}`);
      host.registerRuntime(runtime(context.id, runtimeId, options.status));
      return { dispose: () => { events.push(`detach:${id}:${context.id}`); } };
    },
  };
}

function manager(
  values: readonly Workspace[],
  ready: Promise<void> = Promise.resolve(),
  events: string[] = [],
  idleTtlMs = 5 * 60 * 1000,
): WorkspaceInstanceManager {
  const byId = new Map(values.map((value) => [value.id, value]));
  const workspaces: IWorkspaceService = {
    _serviceBrand: undefined,
    list: async () => values,
    get: vi.fn(async (id: string) => byId.get(id)),
    findRegisteredById: async (id: string) => byId.get(id),
    findRegisteredByRoot: async (root: string) => values.find((entry) => entry.root === root),
    createOrTouch: vi.fn(async (root: string) => {
      const value = values.find((entry) => entry.root === root);
      if (value === undefined) throw new Error(`unknown root ${root}`);
      return value;
    }),
    update: async () => undefined,
    delete: async () => {},
  };
  const fixture = {
    instantiation: {},
    bootstrap: { scope: () => 'sessions' },
    workspaces,
    environment: { ready },
    appState: undefined,
    config: undefined,
    cronStore: undefined,
    event: undefined,
    flags: stubFlag(false),
    git: { current: undefined },
    identity: undefined,
    index: undefined,
    indexMirror: undefined,
    retainedUsage: {
      _serviceBrand: undefined,
      privateSessions: async () => [],
      recordOperation: async () => {},
      readOperationSummary: async () => ({ complete: true }),
      retainDeletedSession: async () => { throw new Error('retained usage is not used'); },
      listImportedUsageSources: async () => [],
      putImportedUsageLedger: async () => { throw new Error('retained usage is not used'); },
      removeImportedUsageLedger: async () => false,
      onDidChangeImportedUsage: () => ({ dispose: () => undefined }),
      listDeletedSessions: async () => ({ items: [], complete: true, scannedRecords: 0 }),
    } satisfies IRetainedUsageService,
    log: undefined,
    models: undefined,
    oauth: undefined,
    configStore: undefined,
    plugins: undefined,
    modelProviders: undefined,
    sessionManager: { current: undefined },
    agentProfiles: { entries: () => [] },
    agentExecutors: undefined,
    builtinAgentProfiles: undefined,
    shippedProfiles: undefined,
    builtinSkills: undefined,
    telemetry: undefined,
    appendLogStore: undefined,
    docs: undefined,
    storage: undefined,
    unitHostFactory: new TestRuntimeUnitHostFactory(),
    idleTtlMs,
  };
  const value = Reflect.construct(WorkspaceInstanceManager, [
    fixture.instantiation,
    fixture.bootstrap,
    fixture.workspaces,
    fixture.environment,
    fixture.appState,
    fixture.config,
    fixture.cronStore,
    fixture.event,
    fixture.flags,
    fixture.git,
    fixture.identity,
    fixture.index,
    fixture.indexMirror,
    fixture.retainedUsage,
    fixture.log,
    fixture.models,
    fixture.oauth,
    fixture.configStore,
    fixture.plugins,
    fixture.modelProviders,
    fixture.sessionManager,
    fixture.agentProfiles,
    fixture.agentExecutors,
    fixture.builtinAgentProfiles,
    fixture.shippedProfiles,
    fixture.builtinSkills,
    fixture.telemetry,
    fixture.appendLogStore,
    fixture.docs,
    fixture.storage,
    undefined,
    fixture.unitHostFactory,
    fixture.idleTtlMs,
  ]) as WorkspaceInstanceManager;
  const providers = (value as unknown as { providers: Map<string, RuntimeProviderFactory> }).providers;
  providers.clear();
  providers.set('local', provider('local', 'local', events));
  return value;
}

describe('WorkspaceInstanceManager', () => {
  it('single-flights materialization and closes an in-flight workspace without leaving an instance', async () => {
    const gate = deferred();
    const events: string[] = [];
    const value = manager([workspace('one')], gate.promise, events);
    const first = value.getOrCreate({ workspaceId: 'one' });
    const second = value.getOrCreate({ workspaceId: 'one' });
    const inflight = (value as unknown as { inflight: Map<string, Promise<unknown>> }).inflight;
    while (!inflight.has('one')) await Promise.resolve();
    const closing = value.close('one');
    gate.resolve();

    const [firstInstance, secondInstance] = await Promise.all([first, second]);
    expect(firstInstance).toBe(secondInstance);
    await closing;
    expect(value.get('one')).toBeUndefined();
    expect(events).toEqual(['attach:local:one', 'detach:local:one']);
  });

  it('counts concurrent leases without materializing the workspace twice', async () => {
    const events: string[] = [];
    const value = manager([workspace('one')], Promise.resolve(), events);
    const [first, second] = await Promise.all([
      value.acquire({ workspaceId: 'one' }),
      value.acquire({ workspaceId: 'one' }),
    ]);

    expect(first.instance).toBe(second.instance);
    expect(value.referenceCount('one')).toBe(2);
    expect(events.filter((event) => event === 'attach:local:one')).toHaveLength(1);

    first.dispose();
    expect(value.referenceCount('one')).toBe(1);
    second.dispose();
    expect(value.referenceCount('one')).toBe(0);
    await value.dispose();
  });

  it('evicts an idle workspace after its final lease reaches the configured TTL', async () => {
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      const value = manager([workspace('one')], Promise.resolve(), events, 50);
      const lease = await value.acquire({ workspaceId: 'one' });
      lease.dispose();

      await vi.advanceTimersByTimeAsync(49);
      expect(value.get('one')).toBe(lease.instance);
      await vi.advanceTimersByTimeAsync(1);
      expect(value.get('one')).toBeUndefined();
      expect(events).toEqual(['attach:local:one', 'detach:local:one']);
      await value.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('force-evicts referenced workspaces during manager disposal', async () => {
    const events: string[] = [];
    const value = manager([workspace('one')], Promise.resolve(), events);
    const lease = await value.acquire({ workspaceId: 'one' });

    await value.dispose();

    expect(value.get('one')).toBeUndefined();
    expect(value.referenceCount('one')).toBe(0);
    expect(events).toEqual(['attach:local:one', 'detach:local:one']);
    lease.dispose();
    expect(value.referenceCount('one')).toBe(0);
  });

  it('keeps runtime registries and provider attachments isolated across workspaces', async () => {
    const events: string[] = [];
    const value = manager([workspace('one'), workspace('two')], Promise.resolve(), events);
    const one = await value.getOrCreate({ workspaceId: 'one' });
    const two = await value.getOrCreate({ workspaceId: 'two' });

    expect(one.runtimes.current('local')?.identity.workspaceId).toBe('one');
    expect(two.runtimes.current('local')?.identity.workspaceId).toBe('two');
    expect(one.runtimes.current('local')).not.toBe(two.runtimes.current('local'));

    await value.close('one');
    expect(value.get('two')).toBe(two);
    expect(two.runtimes.current('local')).toBeDefined();
    await value.dispose();
  });

  it('maintains both provider and workspace axes and detaches each matrix cell', async () => {
    const events: string[] = [];
    const value = manager([workspace('one'), workspace('two')], Promise.resolve(), events);
    const one = await value.getOrCreate({ workspaceId: 'one' });
    const remote = await value.addProvider(provider('remote-provider', 'remote', events, { status: 'ready' }));
    const two = await value.getOrCreate({ workspaceId: 'two' });

    expect(one.runtimes.current('remote')).toBeDefined();
    expect(two.runtimes.current('remote')).toBeDefined();

    await remote.dispose();
    expect(one.runtimes.current('remote')).toBeUndefined();
    expect(two.runtimes.current('remote')).toBeUndefined();
    expect(events.filter((event) => event.startsWith('detach:remote-provider:')).toSorted()).toEqual([
      'detach:remote-provider:one',
      'detach:remote-provider:two',
    ]);
    await value.dispose();
  });

  it('rolls back earlier attachments when adding a provider fails on a later workspace', async () => {
    const events: string[] = [];
    const value = manager([workspace('one'), workspace('two')], Promise.resolve(), events);
    const one = await value.getOrCreate({ workspaceId: 'one' });
    await value.getOrCreate({ workspaceId: 'two' });

    await expect(value.addProvider(provider('broken', 'remote', events, { failWorkspace: 'two' })))
      .rejects.toThrow('attach failed two');
    expect(one.runtimes.current('remote')).toBeUndefined();
    expect(events).toContain('detach:broken:one');

    const three = workspace('three');
    await value.dispose();
    expect(three.id).toBe('three');
  });

  it('materializes once required local structure exists without waiting for ready status', async () => {
    const value = manager([workspace('one')]);
    const instance = await value.getOrCreate({ workspaceId: 'one' });

    expect(instance.runtimes.current('local')?.status).toBe('connecting');
    expect(instance.program.status).toBe('preparing');
    expect(instance.snapshot().lifecycle).toBe('active');
    await value.dispose();
  });

  describe('findContaining', () => {
    function rootedWorkspace(id: string, root: string): Workspace {
      return { id, root, name: id, createdAt: 0, lastOpenedAt: 0, pinned: false };
    }

    it('matches exact and nested cwds, preferring the longest containing root', async () => {
      const value = manager([
        rootedWorkspace('repo', '/repo'),
        rootedWorkspace('sub', '/repo/sub'),
      ]);
      await value.getOrCreate({ workspaceId: 'repo' });
      await value.getOrCreate({ workspaceId: 'sub' });

      expect(value.findContaining('/repo')?.id).toBe('repo');
      expect(value.findContaining('/repo/sub')?.id).toBe('sub');
      expect(value.findContaining('/repo/sub/deep/pkg')?.id).toBe('sub');
      expect(value.findContaining('/repo/other')?.id).toBe('repo');
      expect(value.findContaining('/repo-other')).toBeUndefined();
      expect(value.findContaining('/outside')).toBeUndefined();
      await value.dispose();
    });

    it('matches across Windows spelling variants', async () => {
      const value = manager([rootedWorkspace('win', 'C:\\Users\\Foo\\Repo')]);
      await value.getOrCreate({ workspaceId: 'win' });

      expect(value.findContaining('c:/users/foo/repo')?.id).toBe('win');
      expect(value.findContaining('C:/Users/Foo/Repo/sub')?.id).toBe('win');
      expect(value.findContaining('D:/elsewhere')).toBeUndefined();
      await value.dispose();
    });

    it('matches any absolute cwd against a workspace rooted at /', async () => {
      const value = manager([
        rootedWorkspace('root', '/'),
        rootedWorkspace('repo', '/repo'),
      ]);
      await value.getOrCreate({ workspaceId: 'root' });
      await value.getOrCreate({ workspaceId: 'repo' });

      expect(value.findContaining('/')?.id).toBe('root');
      expect(value.findContaining('/elsewhere')?.id).toBe('root');
      expect(value.findContaining('/repo/sub')?.id).toBe('repo');
      await value.dispose();
    });
  });
});

function sshManagerFixture() {
  const disposables = new DisposableStore();
  let enabled = false;
  let failInventory = false;
  let blocked: Promise<void> | undefined;
  const listeners = new Set<(workspaceId?: string) => void | Promise<void>>();
  const listRuntimeHosts = vi.fn(async (): Promise<readonly SshHostRecord[]> => {
    await blocked;
    if (failInventory) throw new Error('fixture inventory unavailable');
    return [{ id: 'dev', name: 'Dev', source: 'kiki' }];
  });
  const refreshRuntimeHosts = vi.fn(async (workspaceId: string) => {
    await Promise.all([...listeners].map(async (listener) => { await listener(workspaceId); }));
  });
  const connect = vi.fn(async () => { throw new Error('unexpected network connection'); });
  const ix = createServices(disposables, {
    strict: true,
    additionalServices: (reg) => {
      for (const dependency of _util.getServiceDependencies(WorkspaceInstanceManager as unknown as _util.DI_TARGET_OBJ)) {
        if (dependency.kind !== 'instance' || dependency.id === IInstantiationService) continue;
        reg.definePartialInstance(dependency.id, {});
      }
      reg.definePartialInstance(IBootstrapService, { scope: () => 'sessions' });
      reg.definePartialInstance(WorkspaceToken, {
        get: async (id) => ['one', 'two'].includes(id) ? workspace(id) : undefined,
      });
      reg.definePartialInstance(IHostEnvironment, { ready: Promise.resolve() });
      reg.definePartialInstance(IFlagService, { enabled: () => enabled });
      reg.definePartialInstance(IConfigService, { get: <T>() => ({}) as T });
      reg.definePartialInstance(IAgentProfileRegistry, { entries: () => [] });
      reg.definePartialInstance(ISshHostService, {
        listRuntimeHosts, refreshRuntimeHosts, connect,
        onHostsChanged: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        onStatus: () => () => {}, status: (hostId) => ({ hostId, state: 'idle', generation: 0 }),
      });
      reg.define(IWorkspaceInstanceManager, WorkspaceInstanceManager);
    },
  });
  const value = ix.get(IWorkspaceInstanceManager);
  if (!(value instanceof WorkspaceInstanceManager)) throw new Error('Unexpected workspace manager implementation');
  Object.assign(value, { providers: new Map([['local', provider('local', 'local', [])]]) });
  return {
    value, listeners, connect, listRuntimeHosts, refreshRuntimeHosts,
    enable: () => { enabled = true; }, disable: () => { enabled = false; },
    fail: (next: boolean) => { failInventory = next; }, block: (next?: Promise<void>) => { blocked = next; },
    dispose: async () => { await value.dispose(); await disposables.dispose(); },
  };
}

describe('workspace SSH preparation after late enablement', () => {
  it('single-flights the existing workspace attachment without changing other workspaces or connecting', async () => {
    const f = sshManagerFixture();
    try {
      const one = await f.value.getOrCreate({ workspaceId: 'one' });
      const two = await f.value.getOrCreate({ workspaceId: 'two' });
      expect(one.runtimes.current('ssh:dev')).toBeUndefined();
      await expect(f.value.prepareSshRuntime('one')).rejects.toThrow('Native SSH is disabled');
      f.enable();
      await Promise.all([f.value.prepareSshRuntime('one'), f.value.prepareSshRuntime('one')]);
      expect(one.runtimes.current('ssh:dev')).toBeDefined();
      expect(two.runtimes.current('ssh:dev')).toBeUndefined();
      expect(f.listeners.size).toBe(1);
      expect(f.refreshRuntimeHosts).toHaveBeenCalledTimes(1);
      await f.value.prepareSshRuntime('one');
      expect(f.listeners.size).toBe(1);
      await f.value.prepareSshRuntime('two');
      expect(f.listeners.size).toBe(2);
      f.disable();
      await expect(f.value.prepareSshRuntime('one')).rejects.toThrow('Native SSH is disabled');
      expect(f.connect).not.toHaveBeenCalled();
      await expect(f.value.prepareSshRuntime('absent')).rejects.toThrow('Native SSH is disabled');
      f.enable();
      await expect(f.value.prepareSshRuntime('absent')).rejects.toThrow('not materialized');
    } finally { await f.dispose(); }
  });

  it('cleans a failed attachment and retries without leaking subscriptions or registrations', async () => {
    const f = sshManagerFixture();
    try {
      const one = await f.value.getOrCreate({ workspaceId: 'one' });
      f.enable(); f.fail(true);
      await expect(f.value.prepareSshRuntime('one')).rejects.toThrow('fixture inventory unavailable');
      expect(f.listeners.size).toBe(0);
      expect(one.runtimes.current('ssh:dev')).toBeUndefined();
      expect(f.value.referenceCount('one')).toBe(0);
      f.fail(false);
      await f.value.prepareSshRuntime('one');
      expect(f.listeners.size).toBe(1);
      expect(one.runtimes.current('ssh:dev')).toBeDefined();
      expect(f.connect).not.toHaveBeenCalled();
    } finally { await f.dispose(); }
  });

  it('waits for preparation before workspace close so no late attachment survives disposal', async () => {
    const f = sshManagerFixture();
    try {
      const one = await f.value.getOrCreate({ workspaceId: 'one' });
      const gate = deferred();
      f.enable(); f.block(gate.promise);
      const preparing = f.value.prepareSshRuntime('one');
      const closing = f.value.close('one');
      gate.resolve();
      await Promise.all([preparing, closing]);
      expect(f.value.get('one')).toBeUndefined();
      expect(one.runtimes.current('ssh:dev')).toBeUndefined();
      expect(f.listeners.size).toBe(0);
      expect(f.connect).not.toHaveBeenCalled();
    } finally { await f.dispose(); }
  });

  it('refuses to resurrect a tombstoned workspace via createOrTouch during getOrCreate', async () => {
    const instance = manager([]);
    const createOrTouch = vi.fn(async () => workspace('deleted-ws'));
    const workspaces: IWorkspaceService = {
      _serviceBrand: undefined,
      list: async () => [],
      get: async () => undefined,
      findRegisteredById: async () => undefined,
      findRegisteredByRoot: async () => undefined,
      isDeleted: vi.fn(async (id?: string, root?: string) => id === 'deleted-ws' || root === '/deleted-ws'),
      createOrTouch,
      update: async () => undefined,
      delete: async () => {},
    };
    (instance as unknown as { workspaces: IWorkspaceService }).workspaces = workspaces;
    try {
      await expect(instance.getOrCreate({ workspaceId: 'deleted-ws', root: '/deleted-ws' })).rejects.toMatchObject({
        code: 'workspace.not_found',
      });
      expect(workspaces.isDeleted).toHaveBeenCalledWith('deleted-ws', '/deleted-ws');
      expect(createOrTouch).not.toHaveBeenCalled();
    } finally {
      await instance.dispose();
    }
  });
});
