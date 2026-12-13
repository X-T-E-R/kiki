import { mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { join } from 'pathe';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices } from '#/_base/di/test';
import { AsyncEmitter, Emitter, Event } from '#/_base/event';
import { IPluginUsageService, type PluginUsageChange } from '#/app/pluginUsage/pluginUsage';
import { ILogService } from '#/_base/log/log';
import { loadMcpServersDetailed, parseMcpJsonTextTolerant } from '#/app/mcpConfig/configLoader';
import { describeWorkspaceTrustSources } from '#/workspace/workspaceTrust/mcpDisclosure';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IConfigService } from '#/app/config/config';
import { MCP_SECTION, type McpSection } from '#/app/mcpConfig/configSection';
import {
  IMcpConfigStore,
  type McpConfigWriteEvent,
} from '#/app/mcpConfig/configStore';
import { IPluginService, type PluginChangeEvent } from '#/app/plugin/plugin';
import type { PluginReloadEvent } from '#/app/plugin/types';
import type { McpServerConfig } from '#/mcpCore/config-schema';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import {
  IHostFsWatchService,
  type HostFsChange,
  type IHostFsWatchHandle,
} from '#/os/interface/hostFsWatch';
import { IWorkspaceContext } from '#/workspace/workspaceContext/workspaceContext';
import {
  IWorkspaceMcpConfigService,
  type McpServersChange,
} from '#/workspace/workspaceMcpConfig/workspaceMcpConfig';
import { WorkspaceMcpConfigService } from '#/workspace/workspaceMcpConfig/workspaceMcpConfigService';
import {
  IWorkspaceTrust,
  type WorkspaceTrustChange,
} from '#/workspace/workspaceTrust/workspaceTrust';

import { stubLog } from '../../_base/log/stubs';

function stdioConfig(command: string): McpServerConfig {
  return { transport: 'stdio', command, args: [] };
}

describe('WorkspaceMcpConfigService', () => {
  let cwd: string;
  let homeDir: string;
  let disposables: DisposableStore;
  let watchFires: Map<string, Emitter<HostFsChange>>;
  let pluginServers: Record<string, McpServerConfig>;
  let pluginReloads: AsyncEmitter<PluginReloadEvent>;
  let pluginChanges: AsyncEmitter<PluginChangeEvent>;
  let storeWrites: AsyncEmitter<McpConfigWriteEvent>;
  let trusted: boolean;
  let trustFlips: Emitter<WorkspaceTrustChange>;
  let changes: McpServersChange[];

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'kimi-workspace-mcp-config-cwd-'));
    homeDir = mkdtempSync(join(tmpdir(), 'kimi-workspace-mcp-config-home-'));
    disposables = new DisposableStore();
    watchFires = new Map();
    pluginServers = {};
    pluginReloads = disposables.add(new AsyncEmitter<PluginReloadEvent>());
    pluginChanges = disposables.add(new AsyncEmitter<PluginChangeEvent>());
    storeWrites = disposables.add(new AsyncEmitter<McpConfigWriteEvent>());
    trusted = true;
    trustFlips = new Emitter<WorkspaceTrustChange>();
    changes = [];
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await disposables.dispose();
    await Promise.all([
      rm(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }),
      rm(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }),
    ]);
  });

  function fsWatchStub(): IHostFsWatchService {
    return {
      _serviceBrand: undefined,
      watch: (path: string): IHostFsWatchHandle => {
        let emitter = watchFires.get(path);
        if (emitter === undefined) {
          emitter = new Emitter<HostFsChange>();
          watchFires.set(path, emitter);
        }
        return { ready: Promise.resolve(), onDidChange: emitter.event, dispose: () => {} };
      },
    };
  }

  function createService(mcpSection?: McpSection, usage?: IPluginUsageService, log = stubLog()): IWorkspaceMcpConfigService {
    const ix = createServices(disposables, {
      strict: true,
      additionalServices: (reg) => {
        reg.definePartialInstance(IBootstrapService, { homeDir });
        reg.definePartialInstance(IWorkspaceContext, { cwd, workspaceId: 'workspace-a' });
        reg.definePartialInstance(IPluginService, {
          enabledMcpServers: async () => pluginServers,
          mcpServerEntries: async () => ['plugin-example-shared', 'plugin-example-only'].map((name) => ({ name, pluginId: 'example', serverName: name, config: stdioConfig('plugin') })),
          onWillChange: pluginChanges.event,
          onDidReload: pluginReloads.event,
        });
        if (usage !== undefined) reg.defineInstance(IPluginUsageService, usage);
        else reg.definePartialInstance(IPluginUsageService, { enabled: () => false, onDidChange: Event.None as IPluginUsageService['onDidChange'] });
        reg.defineInstance(ILogService, log);
        reg.definePartialInstance(IConfigService, {
          ready: Promise.resolve(),
          get: <T = unknown>(domain: string): T =>
            (domain === MCP_SECTION ? mcpSection : undefined) as T,
        });
        reg.defineInstance(IHostFsWatchService, fsWatchStub());
        reg.defineInstance(IHostFileSystem, new HostFileSystem());
        reg.definePartialInstance(IWorkspaceTrust, {
          ready: Promise.resolve(),
          isTrusted: () => trusted,
          onDidChange: trustFlips.event,
        });
        reg.definePartialInstance(IMcpConfigStore, { onDidWrite: storeWrites.event });
        reg.define(IWorkspaceMcpConfigService, WorkspaceMcpConfigService);
      },
    });
    const service = ix.get(IWorkspaceMcpConfigService);
    service.onDidChange(({ upsert, remove }) => changes.push({ upsert, remove }));
    return service;
  }

  async function writeProjectConfig(servers: Record<string, McpServerConfig>): Promise<string> {
    const dir = join(cwd, '.kiki');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'mcp.json');
    await writeFile(file, JSON.stringify({ mcpServers: servers }), 'utf8');
    return file;
  }

  it('withdraws only changing plugin servers, joins cleanup and restores after an abandoned change', async () => {
    pluginServers = { 'plugin-example:server': stdioConfig('example'), 'plugin-other:server': stdioConfig('other') };
    const service = createService();
    await service.ready;
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => { release = resolve; });
    const subscription = service.onDidChange((event) => {
      if (event.remove.includes('plugin-example:server')) event.waitUntil(cleanup);
    });
    let drained = false;
    const changing = pluginChanges.fireAsync({ affected: ['example'], finished }, new AbortController().signal).then(() => { drained = true; });
    await vi.waitFor(() => expect(service.servers()).toEqual({ 'plugin-other:server': stdioConfig('other') }));
    expect(drained).toBe(false);
    release();
    await changing;
    finish();
    await vi.waitFor(() => expect(service.servers()).toEqual(pluginServers));
    subscription.dispose();
  });

  it('restores a fresh plugin snapshot on reload after a global change', async () => {
    pluginServers = { 'plugin-example:server': stdioConfig('old') };
    const service = createService();
    await service.ready;
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    await pluginChanges.fireAsync({ finished }, new AbortController().signal);
    expect(service.servers()).toEqual({});
    pluginServers = { 'plugin-example:server': stdioConfig('new') };
    await pluginReloads.fireAsync({ added: [], removed: [], errors: [] }, new AbortController().signal);
    finish();
    expect(service.servers()).toEqual(pluginServers);
  });

  it('merges file and plugin servers in the initial resolve (file wins name collisions)', async () => {
    await writeProjectConfig({
      shared: stdioConfig('file-version'),
      fileOnly: stdioConfig('file'),
    });
    pluginServers = { shared: stdioConfig('plugin-version'), pluginOnly: stdioConfig('plugin') };

    const service = createService();
    await service.ready;

    expect(service.servers()).toEqual({
      shared: stdioConfig('file-version'),
      fileOnly: stdioConfig('file'),
      pluginOnly: stdioConfig('plugin'),
    });
    expect(changes).toEqual([]);
  });

  it('skips the project-level config files while the workspace is untrusted', async () => {
    await writeProjectConfig({ fileOnly: stdioConfig('file') });
    pluginServers = { pluginOnly: stdioConfig('plugin') };
    trusted = false;

    const service = createService();
    await service.ready;

    expect(service.servers()).toEqual({ pluginOnly: stdioConfig('plugin') });
  });

  it('picks up the project servers when the workspace becomes trusted', async () => {
    await writeProjectConfig({ fileOnly: stdioConfig('file') });
    trusted = false;
    const service = createService();
    await service.ready;
    expect(service.servers()).toEqual({});

    trusted = true;
    trustFlips.fire({ trusted: true });

    await vi.waitFor(
      () => {
        expect(changes).toEqual([{ upsert: { fileOnly: stdioConfig('file') }, remove: [] }]);
      },
      { timeout: 10000, interval: 50 },
    );
    expect(service.servers()).toEqual({ fileOnly: stdioConfig('file') });
  }, 20000);

  it('drops the project servers when the workspace loses trust', async () => {
    await writeProjectConfig({ fileOnly: stdioConfig('file') });
    pluginServers = { pluginOnly: stdioConfig('plugin') };
    const service = createService();
    await service.ready;
    expect(service.servers()).toEqual({
      fileOnly: stdioConfig('file'),
      pluginOnly: stdioConfig('plugin'),
    });

    trusted = false;
    trustFlips.fire({ trusted: false });

    await vi.waitFor(
      () => {
        expect(changes).toEqual([{ upsert: {}, remove: ['fileOnly'] }]);
      },
      { timeout: 10000, interval: 50 },
    );
    expect(service.servers()).toEqual({ pluginOnly: stdioConfig('plugin') });
  }, 20000);

  it('exposes the [mcp] section as tunables, resolved live', async () => {
    const service = createService({ startupTimeoutMs: 1234, toolTimeoutMs: 5678 });
    await service.ready;

    expect(service.tunables()).toEqual({ startupTimeoutMs: 1234, toolTimeoutMs: 5678 });
  });

  it('publishes the diff when a watched config file changes', async () => {
    const file = await writeProjectConfig({ alpha: stdioConfig('alpha') });
    const service = createService();
    await service.ready;
    expect(service.servers()).toEqual({ alpha: stdioConfig('alpha') });

    await writeProjectConfig({ beta: stdioConfig('beta') });
    watchFires.get(cwd)?.fire({ path: file, action: 'modified', kind: 'file' });

    await vi.waitFor(
      () => {
        expect(changes).toEqual([{ upsert: { beta: stdioConfig('beta') }, remove: ['alpha'] }]);
      },
      { timeout: 10000, interval: 50 },
    );
    expect(service.servers()).toEqual({ beta: stdioConfig('beta') });
  }, 20000);

  it('revives the same-named plugin entry when the winning file entry vanishes', async () => {
    await writeProjectConfig({ shared: stdioConfig('file-version') });
    pluginServers = { shared: stdioConfig('plugin-version') };
    const service = createService();
    await service.ready;
    expect(service.servers()).toEqual({ shared: stdioConfig('file-version') });

    await writeProjectConfig({});
    await storeWrites.fireAsync({}, new AbortController().signal);
    pluginServers = {
      shared: stdioConfig('plugin-version'),
      pluginOnly: stdioConfig('plugin'),
    };
    await pluginReloads.fireAsyncConcurrent(
      { added: [], removed: [], errors: [] },
      new AbortController().signal,
    );

    await vi.waitFor(
      () => {
        expect(changes).toEqual([
          { upsert: { shared: stdioConfig('plugin-version') }, remove: [] },
          { upsert: { pluginOnly: stdioConfig('plugin') }, remove: [] },
        ]);
      },
      { timeout: 10000, interval: 50 },
    );
    expect(service.servers()).toEqual({
      shared: stdioConfig('plugin-version'),
      pluginOnly: stdioConfig('plugin'),
    });
  }, 20000);

  it('publishes a plugin server that appears on plugin reload', async () => {
    const service = createService();
    await service.ready;

    pluginServers = { gamma: stdioConfig('gamma') };
    await pluginReloads.fireAsyncConcurrent(
      { added: [], removed: [], errors: [] },
      new AbortController().signal,
    );

    await vi.waitFor(
      () => {
        expect(changes).toEqual([{ upsert: { gamma: stdioConfig('gamma') }, remove: [] }]);
      },
      { timeout: 10000, interval: 50 },
    );
    expect(service.servers()).toEqual({ gamma: stdioConfig('gamma') });
  }, 20000);

  it('settles the plugin reload event only after the workspace reconcile is published', async () => {
    const service = createService();
    await service.ready;

    pluginServers = { gamma: stdioConfig('gamma') };
    await pluginReloads.fireAsyncConcurrent(
      { added: [], removed: [], errors: [] },
      new AbortController().signal,
    );

    expect(changes).toEqual([{ upsert: { gamma: stdioConfig('gamma') }, remove: [] }]);
    expect(service.servers()).toEqual({ gamma: stdioConfig('gamma') });
  });

  it('removes a plugin server that vanishes on plugin reload', async () => {
    pluginServers = { alpha: stdioConfig('alpha') };
    const service = createService();
    await service.ready;

    pluginServers = {};
    await pluginReloads.fireAsyncConcurrent(
      { added: [], removed: [], errors: [] },
      new AbortController().signal,
    );

    await vi.waitFor(
      () => {
        expect(changes).toEqual([{ upsert: {}, remove: ['alpha'] }]);
      },
      { timeout: 10000, interval: 50 },
    );
  }, 20000);

  it('keeps a file-winning plugin-shaped name callable while workspace plugin admission closes immediately', async () => {
    await writeProjectConfig({ 'plugin-example-shared': stdioConfig('file-version') });
    pluginServers = { 'plugin-example-shared': stdioConfig('plugin'), 'plugin-example-only': stdioConfig('plugin') };
    const change = disposables.add(new Emitter<PluginUsageChange>());
    let allowed = true;
    const usage: IPluginUsageService = { _serviceBrand: undefined, enabled: () => true,
      read: async (workspaceId) => ({ workspaceId, revision: 0, overrides: {}, applyState: 'applied', errors: [] }),
      allows: async () => allowed, set: async () => { throw new Error('unused'); },
      registerPluginStateReader: () => ({ dispose: () => {} }),
      readSession: async (workspaceId, sessionId) => ({ workspaceId, sessionId, revision: 0, overrides: {}, applyState: 'applied' as const, errors: [] }),
      applySession: async (snapshot) => snapshot,
      onDidChange: change.event, onDidApply: Event.None as IPluginUsageService['onDidApply'] };
    const service = createService(undefined, usage);
    await service.ready;
    expect(await service.allowsCall!('plugin-example-only')).toBe(true);
    allowed = false;
    pluginServers = {};
    const work: Promise<unknown>[] = [];
    change.fire({ workspaceId: 'workspace-a', pluginId: 'example', revision: 1, waitUntil: (promise) => { work.push(promise); } });
    expect(await service.allowsCall!('plugin-example-only')).toBe(false);
    expect(await service.allowsCall!('plugin-example-shared')).toBe(true);
    await Promise.all(work);
    expect(service.servers()).toEqual({ 'plugin-example-shared': stdioConfig('file-version') });
    expect(changes).toEqual([{ upsert: {}, remove: ['plugin-example-only'] }]);
  });

  it('rejects workspace usage application when a runtime consumer reports failure', async () => {
    pluginServers = { 'plugin-example-only': stdioConfig('plugin') };
    const change = disposables.add(new Emitter<PluginUsageChange>());
    const usage: IPluginUsageService = { _serviceBrand: undefined, enabled: () => true,
      read: async (workspaceId) => ({ workspaceId, revision: 0, overrides: {}, applyState: 'applied', errors: [] }),
      allows: async () => true, set: async () => { throw new Error('unused'); },
      registerPluginStateReader: () => ({ dispose: () => {} }),
      readSession: async (workspaceId, sessionId) => ({ workspaceId, sessionId, revision: 0, overrides: {}, applyState: 'applied' as const, errors: [] }),
      applySession: async (snapshot) => snapshot,
      onDidChange: change.event, onDidApply: Event.None as IPluginUsageService['onDidApply'] };
    const service = createService(undefined, usage);
    await service.ready;
    const failed = disposables.add(service.onDidChange((event) => {
      event.waitUntil(Promise.resolve().then(() => { event.reportFailure?.(new Error('Example runtime failure')); }));
    }));
    pluginServers = {};
    const work: Promise<unknown>[] = [];
    change.fire({ workspaceId: 'workspace-a', pluginId: 'example', revision: 1, waitUntil: (promise) => { work.push(promise); } });
    await expect(Promise.all(work)).rejects.toThrow('Workspace MCP application failed');
    failed.dispose();
    const retry: Promise<unknown>[] = [];
    change.fire({ workspaceId: 'workspace-a', pluginId: 'example', revision: 1, waitUntil: (promise) => { retry.push(promise); } });
    await Promise.all(retry);
    expect(changes.map((event) => event.remove)).toEqual([['plugin-example-only'], ['plugin-example-only']]);
  });

  it('keeps the winning file server when the same-named plugin entry vanishes', async () => {
    await writeProjectConfig({ shared: stdioConfig('file-version') });
    pluginServers = { shared: stdioConfig('plugin-version') };
    const service = createService();
    await service.ready;
    expect(service.servers()).toEqual({ shared: stdioConfig('file-version') });

    pluginServers = {};
    await pluginReloads.fireAsyncConcurrent(
      { added: [], removed: [], errors: [] },
      new AbortController().signal,
    );

    expect(changes).toEqual([]);
    expect(service.servers()).toEqual({ shared: stdioConfig('file-version') });
  });

  it('reloads immediately on a management-plane write, without the watch debounce', async () => {
    const service = createService();
    await service.ready;
    expect(service.servers()).toEqual({});

    await writeFile(
      join(homeDir, 'mcp.json'),
      JSON.stringify({ mcpServers: { added: stdioConfig('added') } }),
      'utf8',
    );
    await storeWrites.fireAsync({}, new AbortController().signal);

    await vi.waitFor(
      () => {
        expect(changes).toEqual([{ upsert: { added: stdioConfig('added') }, remove: [] }]);
      },
      { timeout: 10000, interval: 20 },
    );
    expect(service.servers()).toEqual({ added: stdioConfig('added') });
  }, 20000);

  async function writeRawProjectConfig(servers: Record<string, unknown>): Promise<void> {
    const dir = join(cwd, '.kiki');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: servers }), 'utf8');
  }

  it('keeps valid entries and plugin servers when the project .mcp.json has one bad entry', async () => {
    await writeRawProjectConfig({
      good: { transport: 'stdio', command: 'good', args: [] },
      bad: { transport: 'stdio' },
    });
    pluginServers = { pluginOnly: stdioConfig('plugin') };

    const service = createService();
    await service.ready;

    expect(service.servers()).toEqual({
      good: stdioConfig('good'),
      pluginOnly: stdioConfig('plugin'),
    });
  });

  it('omits MCP secrets from syntax and schema warnings, logs and the trust disclosure', async () => {
    const syntax = '{"mcpServers":{"broken":{"env":{"TOKEN":SENTINEL_ENV}}}}';
    await writeFile(join(cwd, '.mcp.json'), syntax);
    const entries = {
      good: { command: 'good', env: { TOKEN: 'SENTINEL_GOOD' } },
      bad: { url: 'https://example.test', headers: { token: ['SENTINEL_HEADER'] }, auth: 'SENTINEL_AUTH' },
    };
    await writeRawProjectConfig(entries);
    const log = stubLog();
    const warn = vi.spyOn(log, 'warn');
    const service = createService(undefined, undefined, log);
    await service.ready;
    expect(service.servers()['good']).toMatchObject({ command: 'good' });
    const input = { fs: new HostFileSystem(), cwd, homeDir };
    const detailed = await loadMcpServersDetailed({ ...input, tolerant: true });
    const trust = await describeWorkspaceTrustSources({ ...input, osHomeDir: homeDir,
      readAdditionalDirs: async () => ({ projectRoot: cwd, configPath: '', additionalDirs: [] }) });
    expect(trust.gatedMcpServers.map((entry) => entry.name)).toEqual(['good']);
    const storageWarnings = [parseMcpJsonTextTolerant('user', syntax).warnings,
      parseMcpJsonTextTolerant('user', JSON.stringify({ mcpServers: entries })).warnings];
    for (const output of [detailed.warnings, storageWarnings, warn.mock.calls, trust]) {
      const serialized = JSON.stringify(output);
      expect.soft(serialized).not.toContain('SENTINEL_');
      expect.soft(serialized).toContain('invalid JSON');
      expect.soft(serialized).toContain('headers');
      expect.soft(serialized).toContain('invalid_type');
    }
  });

  it('keeps plugin servers when a project .mcp.json file is invalid JSON', async () => {
    const dir = join(cwd, '.kiki');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'mcp.json'), '{not json}', 'utf8');
    pluginServers = { pluginOnly: stdioConfig('plugin') };

    const service = createService();
    await service.ready;

    expect(service.servers()).toEqual({ pluginOnly: stdioConfig('plugin') });
  });

  it('keeps file servers when plugin enumeration fails during the initial load', async () => {
    await writeProjectConfig({ fileOnly: stdioConfig('file') });
    const ix = createServices(disposables, {
      strict: true,
      additionalServices: (reg) => {
        reg.definePartialInstance(IBootstrapService, { homeDir });
        reg.definePartialInstance(IWorkspaceContext, { cwd, workspaceId: 'workspace-a' });
        reg.definePartialInstance(IPluginService, {
          enabledMcpServers: async () => { throw new Error('plugin layer exploded'); },
          mcpServerEntries: async () => [],
          onWillChange: pluginChanges.event,
          onDidReload: pluginReloads.event,
        });
        reg.definePartialInstance(IPluginUsageService, { enabled: () => false, onDidChange: Event.None as IPluginUsageService['onDidChange'] });
        reg.defineInstance(ILogService, stubLog());
        reg.definePartialInstance(IConfigService, {
          ready: Promise.resolve(),
          get: <T = unknown>(domain: string): T => undefined as T,
        });
        reg.defineInstance(IHostFsWatchService, fsWatchStub());
        reg.defineInstance(IHostFileSystem, new HostFileSystem());
        reg.definePartialInstance(IWorkspaceTrust, {
          ready: Promise.resolve(),
          isTrusted: () => trusted,
          onDidChange: trustFlips.event,
        });
        reg.definePartialInstance(IMcpConfigStore, { onDidWrite: storeWrites.event });
        reg.define(IWorkspaceMcpConfigService, WorkspaceMcpConfigService);
      },
    });
    const service = ix.get(IWorkspaceMcpConfigService);
    await service.ready;

    expect(service.servers()).toEqual({ fileOnly: stdioConfig('file') });
  });

  it('loads cross-harness type and disabled spellings from file servers', async () => {
    await writeRawProjectConfig({
      typed: { type: 'stdio', command: 'typed-cmd' },
      off: { command: 'off-cmd', disabled: true },
    });

    const service = createService();
    await service.ready;

    expect(service.servers()).toEqual({
      typed: { transport: 'stdio', command: 'typed-cmd' },
      off: { transport: 'stdio', command: 'off-cmd', enabled: false },
    });
  });
});
