import { mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'pathe';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices } from '#/_base/di/test';
import { ILogService } from '#/_base/log/log';
import { stubLog } from '../../_base/log/stubs';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import {
  IMcpConfigStore,
  McpConfigStore,
  type GlobalMcpServerConfig,
} from '#/app/mcpConfig/configStore';
import { IPluginService } from '#/app/plugin/plugin';
import type { PluginMcpServerEntry } from '#/app/plugin/types';
import { IMcpRegistryService, mcpServerConfigsEqual } from '#/app/mcpRegistry/mcpRegistry';
import { McpRegistryService } from '#/app/mcpRegistry/mcpRegistryService';
import { ErrorCodes } from '#/errors';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { writeWorkspaceTrust } from '#/workspace/workspaceTrust/trustRecord';
import { IFileSystemStorageService } from '#/persistence/interface/storage';

function stdioServer(name: string, command = 'npx'): GlobalMcpServerConfig {
  return { name, transport: 'stdio', command };
}

function pluginEntry(
  pluginId: string,
  serverName: string,
  config: PluginMcpServerEntry['config'],
): PluginMcpServerEntry {
  return { name: `plugin-${pluginId}:${serverName}`, config, pluginId, serverName };
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, JSON.stringify(value), 'utf8');
}

describe('McpRegistryService', () => {
  let home: string;
  let disposables: DisposableStore;
  let tempDirs: string[];
  let store: IMcpConfigStore;
  let pluginEntries: PluginMcpServerEntry[];
  let pluginError: Error | undefined;
  let trustDocs: IAtomicDocumentStore;
  let registry: IMcpRegistryService;

  function buildRegistry(spaceBaseHomeDir?: string): IMcpRegistryService {
    const ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.defineInstance(IFileSystemStorageService, new InMemoryStorageService());
        reg.definePartialInstance(IBootstrapService, {
          homeDir: home,
          baseHomeDir: spaceBaseHomeDir,
        });
        reg.define(IMcpConfigStore, McpConfigStore);
        reg.definePartialInstance(IPluginService, {
          mcpServerEntries: async () => {
            if (pluginError !== undefined) throw pluginError;
            return pluginEntries;
          },
        });
        reg.defineInstance(IHostFileSystem, new HostFileSystem());
        reg.define(IAtomicDocumentStore, JsonAtomicDocumentStore);
        reg.defineInstance(ILogService, stubLog());
        reg.define(IMcpRegistryService, McpRegistryService);
      },
    });
    trustDocs = ix.get(IAtomicDocumentStore);
    store = ix.get(IMcpConfigStore);
    return ix.get(IMcpRegistryService);
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'kimi-mcp-registry-home-'));
    vi.stubEnv('KIKI_HOME', home);
    disposables = new DisposableStore();
    tempDirs = [home];
    pluginEntries = [];
    pluginError = undefined;
    registry = buildRegistry();
  });

  afterEach(async () => {
    await disposables.dispose();
    vi.unstubAllEnvs();
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function makeProject(): Promise<{ project: string; sub: string }> {
    const project = mkdtempSync(join(tmpdir(), 'kimi-mcp-registry-proj-'));
    tempDirs.push(project);
    await mkdir(join(project, '.git'), { recursive: true });
    const sub = join(project, 'pkg');
    await mkdir(sub, { recursive: true });
    return { project, sub };
  }

  describe('list', () => {
    it('lists user-level entries with the store path as origin when no cwd is given', async () => {
      await store.add({
        name: 'fs',
        transport: 'stdio',
        command: 'fs-mcp',
        args: ['--readonly'],
      });
      await store.add({ name: 'docs', transport: 'http', url: 'https://example.com/mcp' });

      const entries = await registry.list();

      expect(entries).toHaveLength(2);
      expect(entries[0]).toEqual({
        name: 'fs',
        config: { transport: 'stdio', command: 'fs-mcp', args: ['--readonly'] },
        source: 'global',
        origin: join(home, 'mcp.json'),
        mutable: true,
        plugin: undefined,
      });
      expect(entries[1]).toMatchObject({
        name: 'docs',
        source: 'global',
        origin: join(home, 'mcp.json'),
        mutable: true,
      });
    });

    it('merges the three file layers with origin and mutability tracking when a cwd is given', async () => {
      await writeJson(join(home, 'mcp.json'), {
        mcpServers: {
          shared: { command: 'user-version' },
          userOnly: { command: 'user-only' },
        },
      });
      const { project, sub } = await makeProject();
      await writeJson(join(project, '.mcp.json'), {
        mcpServers: {
          shared: { command: 'repo-version', cwd: './bin' },
          repoOnly: { command: 'repo-only' },
        },
      });
      await writeJson(join(sub, '.kiki', 'mcp.json'), {
        mcpServers: { localOnly: { command: 'local-only' } },
      });

      await writeWorkspaceTrust(trustDocs, sub, 1);
      const entries = await registry.list({ cwd: sub });
      const byName = new Map(entries.map((entry) => [entry.name, entry]));
      expect([...byName.keys()].toSorted()).toEqual([
        'localOnly',
        'repoOnly',
        'shared',
        'userOnly',
      ]);

      expect(byName.get('shared')).toMatchObject({
        source: 'global',
        mutable: false,
        origin: join(project, '.mcp.json'),
      });
      expect(byName.get('shared')?.config).toEqual({
        transport: 'stdio',
        command: 'repo-version',
        cwd: join(project, 'bin'),
      });
      expect(byName.get('userOnly')).toMatchObject({
        mutable: true,
        origin: join(home, 'mcp.json'),
      });
      expect(byName.get('repoOnly')).toMatchObject({
        mutable: false,
        origin: join(project, '.mcp.json'),
      });
      expect(byName.get('localOnly')).toMatchObject({
        mutable: false,
        origin: join(sub, '.kiki', 'mcp.json'),
      });
    });

    it('loads only user and plugin entries when the workspace is untrusted', async () => {
      await store.add(stdioServer('userOnly', 'user-only'));
      const { project, sub } = await makeProject();
      await writeJson(join(project, '.mcp.json'), {
        mcpServers: { repoOnly: { command: 'repo-only' } },
      });
      await writeJson(join(sub, '.kiki', 'mcp.json'), {
        mcpServers: { localOnly: { command: 'local-only' } },
      });
      pluginEntries = [
        pluginEntry('demo', 'api', { transport: 'stdio', command: 'plugin-only' }),
      ];

      const entries = await registry.list({ cwd: sub });

      expect(entries.map((entry) => entry.name).toSorted()).toEqual([
        'plugin-demo:api',
        'userOnly',
      ]);
    });

    it('checks trust at the queried cwd rather than the canonical git root', async () => {
      const { project, sub } = await makeProject();
      await writeJson(join(project, '.mcp.json'), {
        mcpServers: { projectOnly: { command: 'project-only' } },
      });
      await writeWorkspaceTrust(trustDocs, project, 1);

      const entries = await registry.list({ cwd: sub });

      expect(entries.map((entry) => entry.name)).not.toContain('projectOnly');
    });

    it('lists project layers when the queried subdirectory cwd itself is trusted', async () => {
      const { project, sub } = await makeProject();
      await writeJson(join(project, '.mcp.json'), {
        mcpServers: { projectOnly: { command: 'project-only' } },
      });
      await writeJson(join(sub, '.kiki', 'mcp.json'), {
        mcpServers: { localOnly: { command: 'local-only' } },
      });
      await writeWorkspaceTrust(trustDocs, sub, 1);

      const entries = await registry.list({ cwd: sub });

      expect(entries.map((entry) => entry.name)).toEqual(
        expect.arrayContaining(['projectOnly', 'localOnly']),
      );
    });

    it('resolves a relative non-git cwd before checking workspace trust', async () => {
      const project = mkdtempSync(join(tmpdir(), 'kimi-mcp-registry-non-git-'));
      tempDirs.push(project);
      await writeJson(join(project, '.mcp.json'), {
        mcpServers: { relativeOnly: { command: 'relative-only' } },
      });
      await writeWorkspaceTrust(trustDocs, project, 1);

      const entries = await registry.list({ cwd: relative(process.cwd(), project) });

      expect(entries.map((entry) => entry.name)).toContain('relativeOnly');
    });

    it('exposes plugin servers as read-only entries with their effective config', async () => {
      pluginEntries = [
        pluginEntry('demo', 'finance', {
          transport: 'stdio',
          command: 'finance-mcp',
          enabled: true,
        }),
        pluginEntry('demo', 'docs', { transport: 'http', url: 'https://example.com/mcp' }),
      ];

      const entries = await registry.list();

      expect(entries).toHaveLength(2);
      expect(entries[0]).toEqual({
        name: 'plugin-demo:finance',
        config: { transport: 'stdio', command: 'finance-mcp', enabled: true },
        source: 'plugin',
        origin: 'demo',
        mutable: false,
        plugin: { id: 'demo', name: 'finance' },
      });
      expect(entries[1]).toMatchObject({
        name: 'plugin-demo:docs',
        source: 'plugin',
        origin: 'demo',
        mutable: false,
        plugin: { id: 'demo', name: 'docs' },
      });
    });

    it('keeps both sides of a runtime-name collision instead of hiding one', async () => {
      await store.add(stdioServer('plugin-demo:api', 'user-version'));
      pluginEntries = [
        pluginEntry('demo', 'api', { transport: 'http', url: 'https://example.com/mcp' }),
      ];

      const matches = (await registry.list()).filter((entry) => entry.name === 'plugin-demo:api');

      expect(matches).toHaveLength(2);
      expect(matches[0]).toMatchObject({ source: 'global', mutable: true });
      expect(matches[1]).toMatchObject({ source: 'plugin', mutable: false, origin: 'demo' });
    });

    it('keeps file entries and degrades plugin entries when the plugin layer fails', async () => {
      await store.add(stdioServer('fs'));
      pluginError = new Error('plugin state corrupt');

      const entries = await registry.list();

      expect(entries.map((entry) => entry.name)).toEqual(['fs']);
      expect((await registry.get('fs')).name).toBe('fs');
      expect((await registry.resolveRuntimeTarget('fs'))?.name).toBe('fs');
    });
  });

    it('skips a bad entry in the user mcp.json and keeps the valid ones when no cwd is given', async () => {
      const storage = new InMemoryStorageService();
      const ix = createServices(disposables, {
        additionalServices: (reg) => {
          reg.defineInstance(IFileSystemStorageService, storage);
          reg.definePartialInstance(IBootstrapService, { homeDir: home });
          reg.define(IMcpConfigStore, McpConfigStore);
          reg.definePartialInstance(IPluginService, { mcpServerEntries: async () => [] });
          reg.defineInstance(IHostFileSystem, new HostFileSystem());
          reg.define(IAtomicDocumentStore, JsonAtomicDocumentStore);
          reg.defineInstance(ILogService, stubLog());
          reg.define(IMcpRegistryService, McpRegistryService);
        },
      });
      await storage.write('', 'mcp.json', new TextEncoder().encode(JSON.stringify({
        mcpServers: {
          good: { command: 'good-cmd' },
          bad: { transport: 'stdio' },
        },
      })));

      const entries = await ix.get(IMcpRegistryService).list();

      expect(entries.map((entry) => entry.name)).toEqual(['good']);
    });

    it('keeps valid project entries when the user mcp.json is invalid JSON and a cwd is given', async () => {
      await writeFile(join(home, 'mcp.json'), '{not json}', 'utf8');
      const { project, sub } = await makeProject();
      await writeJson(join(project, '.mcp.json'), {
        mcpServers: { projectOnly: { command: 'project-only' } },
      });
      await writeWorkspaceTrust(trustDocs, sub, 1);

      const entries = await registry.list({ cwd: sub });

      expect(entries.map((entry) => entry.name)).toEqual(['projectOnly']);
    });

    it('skips a bad project entry and keeps cross-harness type spellings when a cwd is given', async () => {
      const { project, sub } = await makeProject();
      await writeJson(join(project, '.mcp.json'), {
        mcpServers: {
          typed: { type: 'stdio', command: 'typed-cmd' },
          bad: { transport: 'stdio' },
        },
      });
      await writeWorkspaceTrust(trustDocs, sub, 1);

      const entries = await registry.list({ cwd: sub });

      expect(entries.map((entry) => entry.name)).toEqual(['typed']);
      expect(entries[0]?.config).toEqual({ transport: 'stdio', command: 'typed-cmd', cwd: project });
    });

  describe('get', () => {
    it('returns the first match on a runtime-name collision (globals list first)', async () => {
      await store.add(stdioServer('plugin-demo:api', 'user-version'));
      pluginEntries = [
        pluginEntry('demo', 'api', { transport: 'http', url: 'https://example.com/mcp' }),
      ];

      const entry = await registry.get('plugin-demo:api');

      expect(entry).toMatchObject({
        source: 'global',
        mutable: true,
        config: { command: 'user-version' },
      });
    });

    it('rejects unknown names with the shared not-found error', async () => {
      await expect(registry.get('missing')).rejects.toMatchObject({
        code: ErrorCodes.MCP_SERVER_NOT_FOUND,
        message: 'MCP server "missing" was not found',
      });
    });
  });

  describe('resolveRuntimeTarget', () => {
    it('prefers the file entry over an enabled plugin entry', async () => {
      await store.add(stdioServer('plugin-demo:api', 'user-version'));
      pluginEntries = [
        pluginEntry('demo', 'api', { transport: 'http', url: 'https://example.com/mcp' }),
      ];

      await expect(registry.resolveRuntimeTarget('plugin-demo:api')).resolves.toMatchObject({
        source: 'global',
        config: { command: 'user-version' },
      });
    });

    it('lets a file entry win by presence even when the file entry is disabled', async () => {
      await store.add({ ...stdioServer('plugin-demo:api', 'user-version'), enabled: false });
      pluginEntries = [
        pluginEntry('demo', 'api', { transport: 'http', url: 'https://example.com/mcp' }),
      ];

      await expect(registry.resolveRuntimeTarget('plugin-demo:api')).resolves.toMatchObject({
        source: 'global',
        config: { command: 'user-version', enabled: false },
      });
    });

    it('treats a disabled plugin descriptor as absent and falls back to the file entry', async () => {
      await store.add(stdioServer('plugin-demo:api', 'user-version'));
      pluginEntries = [
        pluginEntry('demo', 'api', {
          transport: 'http',
          url: 'https://example.com/mcp',
          enabled: false,
        }),
      ];

      await expect(registry.resolveRuntimeTarget('plugin-demo:api')).resolves.toMatchObject({
        source: 'global',
        config: { command: 'user-version' },
      });

      await store.remove('plugin-demo:api');
      await expect(registry.resolveRuntimeTarget('plugin-demo:api')).resolves.toBeUndefined();
    });

    it('never picks a disabled plugin descriptor when it is the only entry', async () => {
      pluginEntries = [
        pluginEntry('demo', 'api', {
          transport: 'http',
          url: 'https://example.com/mcp',
          enabled: false,
        }),
      ];
      await expect(registry.resolveRuntimeTarget('plugin-demo:api')).resolves.toBeUndefined();
    });

    it('resolves an enabled plugin entry', async () => {
      pluginEntries = [
        pluginEntry('demo', 'api', { transport: 'http', url: 'https://example.com/mcp' }),
      ];
      await expect(registry.resolveRuntimeTarget('plugin-demo:api')).resolves.toMatchObject({
        source: 'plugin',
      });
    });

    it('returns undefined for a name no source defines', async () => {
      await expect(registry.resolveRuntimeTarget('ghost')).resolves.toBeUndefined();
    });
  });
});

describe('mcpServerConfigsEqual', () => {
  it('ignores key order and undefined fields', () => {
    expect(
      mcpServerConfigsEqual(
        { transport: 'stdio', command: 'a', args: ['x'], enabled: true },
        { command: 'a', transport: 'stdio', args: ['x'], enabled: true, cwd: undefined },
      ),
    ).toBe(true);
    expect(
      mcpServerConfigsEqual(
        { transport: 'stdio', command: 'a', env: { A: '1', B: '2' } },
        { transport: 'stdio', command: 'a', env: { B: '2', A: '1' } },
      ),
    ).toBe(true);
  });

  it('distinguishes structural differences', () => {
    expect(
      mcpServerConfigsEqual(
        { transport: 'stdio', command: 'a' },
        { transport: 'stdio', command: 'a', args: [] },
      ),
    ).toBe(false);
    expect(
      mcpServerConfigsEqual(
        { transport: 'stdio', command: 'a' },
        { transport: 'http', url: 'https://example.com/mcp' },
      ),
    ).toBe(false);
  });
});

describe('McpRegistryService space inheritance', () => {
  let home: string;
  let baseHome: string;
  let disposables: DisposableStore;
  let tempDirs: string[];
  let store: IMcpConfigStore;
  let registry: IMcpRegistryService;

  function build(spaceBaseHomeDir?: string): { store: IMcpConfigStore; registry: IMcpRegistryService } {
    const ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.defineInstance(IFileSystemStorageService, new InMemoryStorageService());
        reg.definePartialInstance(IBootstrapService, { homeDir: home, baseHomeDir: spaceBaseHomeDir });
        reg.define(IMcpConfigStore, McpConfigStore);
        reg.definePartialInstance(IPluginService, { mcpServerEntries: async () => [] });
        reg.defineInstance(IHostFileSystem, new HostFileSystem());
        reg.definePartialInstance(IAtomicDocumentStore, { get: async () => undefined });
        reg.defineInstance(ILogService, stubLog());
        reg.define(IMcpRegistryService, McpRegistryService);
      },
    });
    return { store: ix.get(IMcpConfigStore), registry: ix.get(IMcpRegistryService) };
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'kimi-mcp-registry-space-'));
    baseHome = mkdtempSync(join(tmpdir(), 'kimi-mcp-registry-base-'));
    vi.stubEnv('KIKI_HOME', home);
    disposables = new DisposableStore();
    tempDirs = [home, baseHome];
  });

  afterEach(async () => {
    await disposables.dispose();
    vi.unstubAllEnvs();
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('shows base-home entries as read-only when no cwd is given', async () => {
    await writeJson(join(baseHome, 'mcp.json'), {
      mcpServers: {
        shared: { command: 'base-version' },
        baseOnly: { transport: 'http', url: 'https://base.example.com/mcp' },
      },
    });
    ({ store, registry } = build(baseHome));
    await store.add({ name: 'shared', transport: 'stdio', command: 'space-version' });

    const entries = await registry.list();
    const byName = new Map(entries.map((entry) => [entry.name, entry]));

    expect([...byName.keys()].toSorted()).toEqual(['baseOnly', 'shared']);
    expect(byName.get('shared')).toMatchObject({
      config: { transport: 'stdio', command: 'space-version' },
      origin: join(home, 'mcp.json'),
      mutable: true,
    });
    expect(byName.get('baseOnly')).toEqual({
      name: 'baseOnly',
      config: { transport: 'http', url: 'https://base.example.com/mcp' },
      source: 'global',
      origin: join(baseHome, 'mcp.json'),
      mutable: false,
      plugin: undefined,
    });
  });

  it('shows base-home entries for an untrusted workspace cwd', async () => {
    await writeJson(join(baseHome, 'mcp.json'), {
      mcpServers: { baseOnly: { command: 'base-only' } },
    });
    ({ store, registry } = build(baseHome));
    await store.add({ name: 'spaceOnly', transport: 'stdio', command: 'space-only' });
    const project = mkdtempSync(join(tmpdir(), 'kimi-mcp-registry-untrusted-'));
    tempDirs.push(project);

    const entries = await registry.list({ cwd: project });
    const byName = new Map(entries.map((entry) => [entry.name, entry]));

    expect([...byName.keys()].toSorted()).toEqual(['baseOnly', 'spaceOnly']);
    expect(byName.get('baseOnly')).toMatchObject({
      origin: join(baseHome, 'mcp.json'),
      mutable: false,
    });
    expect(byName.get('spaceOnly')).toMatchObject({ origin: join(home, 'mcp.json'), mutable: true });
  });

  it('resolves an inherited entry by name and as the runtime target', async () => {
    await writeJson(join(baseHome, 'mcp.json'), {
      mcpServers: { baseOnly: { command: 'base-only' } },
    });
    ({ registry } = build(baseHome));

    await expect(registry.get('baseOnly')).resolves.toMatchObject({
      origin: join(baseHome, 'mcp.json'),
      mutable: false,
    });
    await expect(registry.resolveRuntimeTarget('baseOnly')).resolves.toMatchObject({
      name: 'baseOnly',
      mutable: false,
    });
  });

  it('omits base entries when the home is not a space', async () => {
    await writeJson(join(baseHome, 'mcp.json'), {
      mcpServers: { baseOnly: { command: 'base-only' } },
    });
    ({ store, registry } = build(undefined));
    await store.add({ name: 'spaceOnly', transport: 'stdio', command: 'space-only' });

    const entries = await registry.list();

    expect(entries.map((entry) => entry.name)).toEqual(['spaceOnly']);
  });

  it('isolates an invalid filesUrl in inherited base-home mcp.json under strict queries while keeping valid base entries read-only and rejecting corrupt JSON', async () => {
    const baseConfigPath = join(baseHome, 'mcp.json');
    const initialBasePayload = {
      mcpServers: {
        badBase: {
          transport: 'http',
          url: 'https://bad-base.example.test/mcp',
          filesUrl: 'invalid-url',
        },
        goodBase: {
          transport: 'stdio',
          command: 'base-cmd',
        },
      },
    };
    await writeJson(baseConfigPath, initialBasePayload);
    const untrustedCwd = mkdtempSync(join(tmpdir(), 'kimi-mcp-registry-r2-untrusted-'));
    tempDirs.push(untrustedCwd);

    ({ store, registry } = build(baseHome));
    await store.add({
      name: 'goodSpace',
      transport: 'http',
      url: 'https://space.example.test/mcp',
    });

    const strictNoCwd = await registry.list({ strict: true });
    expect(strictNoCwd.map((entry) => entry.name).toSorted()).toEqual(['goodBase', 'goodSpace']);
    expect(strictNoCwd.find((entry) => entry.name === 'goodBase')).toMatchObject({
      mutable: false,
      origin: baseConfigPath,
    });

    const strictUntrusted = await registry.list({ cwd: untrustedCwd, strict: true });
    expect(strictUntrusted.map((entry) => entry.name).toSorted()).toEqual(['goodBase', 'goodSpace']);

    await store.update({
      name: 'goodSpace',
      transport: 'http',
      url: 'https://space-updated.example.test/mcp',
    });
    expect(await store.get('goodSpace')).toMatchObject({
      url: 'https://space-updated.example.test/mcp',
    });

    const baseAfterRaw = JSON.parse(await new HostFileSystem().readText(baseConfigPath)) as unknown;
    expect(baseAfterRaw).toEqual(initialBasePayload);

    await writeFile(baseConfigPath, '{not json', 'utf8');
    await expect(registry.list({ strict: true })).rejects.toMatchObject({
      code: ErrorCodes.CONFIG_INVALID,
    });
  });
});
