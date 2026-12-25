/**
 * Scenario: a host manages and checks user-global MCP servers without a session.
 * Responsibilities: global-only CRUD, safe malformed-file handling, standalone
 * connection checks, and host-driven OAuth URL/cancellation orchestration.
 * Wiring: real KimiHarness/Core/filesystem and stdio transport; only the OAuth
 * RPC boundary is stubbed so no external authorization service is contacted.
 * Run: pnpm exec vitest run packages/node-sdk/test/mcp-config.test.ts
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createKimiHarness,
  KimiHarness,
  SDKRpcClient,
  SDKRpcClientBase,
} from '#/index';
import { HostProcessService } from '@kiki/agent-core-v2/os/backends/node-local/hostProcessService';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFileMcpOAuthService } from './mcp-oauth-store';

import { startMcpAuthStatusServer } from './mcp-auth-status-server';
import { TEST_IDENTITY } from './test-identity';

const tempDirs: string[] = [];
// The engine reports config-file provenance through pathe, so an `origin` comes
// back forward-slashed even on Windows.
const toPosix = (path: string): string => path.replaceAll('\\', '/');
const stdioFixture = join(
  import.meta.dirname,
  '../../agent-core-v2/test/mcpCore/fixtures/mock-stdio-server.mjs',
);

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })),
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kimi-sdk-mcp-'));
  tempDirs.push(dir);
  return dir;
}

async function writeMcpConfig(homeDir: string, value: unknown): Promise<void> {
  await mkdir(homeDir, { recursive: true });
  await writeFile(join(homeDir, 'mcp.json'), JSON.stringify(value), 'utf-8');
}

function definePrototypeNamedMcpServer(
  servers: Record<string, unknown>,
  url: string,
): Record<string, unknown> {
  Object.defineProperty(servers, '__proto__', {
    value: { transport: 'http', url },
    enumerable: true,
  });
  return servers;
}

async function readMcpConfig(homeDir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(homeDir, 'mcp.json'), 'utf-8')) as Record<
    string,
    unknown
  >;
}

describe('global MCP configuration (persisted user entries)', () => {
  it('lists only user-global servers when project config also exists', async () => {
    const homeDir = await makeTempDir();
    const projectDir = await makeTempDir();
    // Keep the root MCP layer in this fixture, not in an ancestor checkout.
    await mkdir(join(projectDir, '.git'));
    await writeMcpConfig(homeDir, {
      mcpServers: { global: { command: 'global-command' } },
    });
    await writeFile(
      join(projectDir, '.mcp.json'),
      JSON.stringify({ mcpServers: { project: { command: 'project-command' } } }),
      'utf-8',
    );
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      await expect(harness.listMcpServers()).resolves.toEqual([
        {
          name: 'global',
          transport: 'stdio',
          command: 'global-command',
          source: 'global',
          origin: toPosix(join(homeDir, 'mcp.json')),
          mutable: true,
        },
      ]);
      // The project layer is behind workspace trust: an untrusted workspace
      // contributes nothing even when `cwd` points at it (the gated entries
      // are what `getWorkspaceTrustInfo` reports).
      await expect(harness.listMcpServers({ cwd: projectDir })).resolves.toEqual([
        {
          name: 'global',
          transport: 'stdio',
          command: 'global-command',
          source: 'global',
          origin: toPosix(join(homeDir, 'mcp.json')),
          mutable: true,
        },
      ]);

      // Once trusted, `cwd` adds the project layer as read-only entries tagged
      // with their defining file.
      await harness.trustWorkspace(projectDir);
      await expect(harness.listMcpServers({ cwd: projectDir })).resolves.toEqual([
        {
          name: 'global',
          transport: 'stdio',
          command: 'global-command',
          source: 'global',
          origin: toPosix(join(homeDir, 'mcp.json')),
          mutable: true,
        },
        {
          name: 'project',
          transport: 'stdio',
          command: 'project-command',
          cwd: toPosix(projectDir),
          source: 'global',
          origin: toPosix(join(projectDir, '.mcp.json')),
          mutable: false,
        },
      ]);
    } finally {
      await harness.close();
    }
  });

  it('resolves one managed entry by name', async () => {
    const homeDir = await makeTempDir();
    await writeMcpConfig(homeDir, {
      mcpServers: { docs: { command: 'docs-command' } },
    });
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      await expect(harness.getMcpServer('docs')).resolves.toEqual({
        name: 'docs',
        transport: 'stdio',
        command: 'docs-command',
        source: 'global',
        origin: toPosix(join(homeDir, 'mcp.json')),
        mutable: true,
      });
      await expect(harness.getMcpServer('missing')).rejects.toMatchObject({
        code: 'mcp.server_not_found',
      });
    } finally {
      await harness.close();
    }
  });

  it('preserves unrelated file content when a server is added', async () => {
    const homeDir = await makeTempDir();
    await writeMcpConfig(homeDir, {
      custom: { keep: true },
      mcpServers: { existing: { command: 'existing-command' } },
    });
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      await harness.addMcpServer({
        name: 'added',
        transport: 'stdio',
        command: 'added-command',
      });

      await expect(readMcpConfig(homeDir)).resolves.toEqual({
        custom: { keep: true },
        mcpServers: {
          existing: { command: 'existing-command' },
          added: { transport: 'stdio', command: 'added-command' },
        },
      });
    } finally {
      await harness.close();
    }
  });

  it('replaces the named entry when an existing server is updated', async () => {
    const homeDir = await makeTempDir();
    await writeMcpConfig(homeDir, {
      mcpServers: { docs: { command: 'old-command', args: ['old'] } },
    });
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      await harness.updateMcpServer({
        name: 'docs',
        transport: 'http',
        url: 'https://example.test/mcp',
        filesUrl: 'https://example.test/files',
        affinityScope: 'agent',
        auth: 'oauth',
      });

      await expect(harness.listMcpServers()).resolves.toEqual([
        {
          name: 'docs',
          transport: 'http',
          url: 'https://example.test/mcp',
          filesUrl: 'https://example.test/files',
          affinityScope: 'agent',
          auth: 'oauth',
          source: 'global',
          origin: toPosix(join(homeDir, 'mcp.json')),
          mutable: true,
        },
      ]);
      await expect(readMcpConfig(homeDir)).resolves.toMatchObject({
        mcpServers: {
          docs: {
            transport: 'http',
            url: 'https://example.test/mcp',
            filesUrl: 'https://example.test/files',
            affinityScope: 'agent',
            auth: 'oauth',
          },
        },
      });
      await expect(
        harness.updateMcpServer({
          name: 'docs',
          transport: 'http',
          url: 'https://example.test/mcp',
          filesUrl: 'file:///etc/passwd',
        }),
      ).rejects.toThrow();
      await expect(
        harness.updateMcpServer({
          name: 'docs',
          transport: 'http',
          url: 'https://example.test/mcp',
          affinityScope: 'workspace' as unknown as 'agent',
        }),
      ).rejects.toThrow();
      await harness.updateMcpServer({
        name: 'docs',
        transport: 'http',
        url: 'https://example.test/mcp',
        affinityScope: '   ' as unknown as 'agent',
      });
      const clearedList = await harness.listMcpServers();
      expect(clearedList[0]?.transport).toBe('http');
      if (clearedList[0]?.transport === 'http') {
        expect(clearedList[0].affinityScope).toBeUndefined();
      }
    } finally {
      await harness.close();
    }
  });

  it('removes only the named entry when a server is deleted', async () => {
    const homeDir = await makeTempDir();
    await writeMcpConfig(homeDir, {
      mcpServers: {
        remove: { command: 'remove-command' },
        keep: { command: 'keep-command' },
      },
    });
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      await harness.removeMcpServer('remove');

      await expect(harness.listMcpServers()).resolves.toEqual([
        {
          name: 'keep',
          transport: 'stdio',
          command: 'keep-command',
          source: 'global',
          origin: toPosix(join(homeDir, 'mcp.json')),
          mutable: true,
        },
      ]);
    } finally {
      await harness.close();
    }
  });

  it('rejects a mutation when mcp.json is malformed without changing its bytes', async () => {
    const homeDir = await makeTempDir();
    const malformed = '{ not valid json';
    await writeFile(join(homeDir, 'mcp.json'), malformed, 'utf-8');
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      await expect(
        harness.addMcpServer({
          name: 'unsafe',
          transport: 'stdio',
          command: 'unsafe-command',
        }),
      ).rejects.toMatchObject({ code: 'config.invalid' });
      await expect(readFile(join(homeDir, 'mcp.json'), 'utf-8')).resolves.toBe(malformed);
    } finally {
      await harness.close();
    }
  });
});

describe('standalone MCP check (connection result)', () => {
  it('reports discovered tools when a stdio server connects', async () => {
    const homeDir = await makeTempDir();
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      await harness.addMcpServer({
        name: 'working',
        transport: 'stdio',
        command: process.execPath,
        args: [stdioFixture],
      });

      await expect(harness.testMcpServer('working')).resolves.toMatchObject({
        success: true,
        output: expect.stringContaining('Available tools: 4'),
      });
    } finally {
      await harness.close();
    }
  }, 15_000);

  it('probes an inline config without persisting it', async () => {
    const homeDir = await makeTempDir();
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      await expect(
        harness.testMcpServerConfig({
          name: 'inline',
          transport: 'stdio',
          command: process.execPath,
          args: [stdioFixture],
        }),
      ).resolves.toMatchObject({
        success: true,
        output: expect.stringContaining('Available tools: 4'),
      });
      // The probe needed nothing on disk and wrote nothing.
      await expect(readFile(join(homeDir, 'mcp.json'), 'utf-8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      await harness.close();
    }
  }, 15_000);

  it('returns a failed result when the stdio executable is missing', async () => {
    const homeDir = await makeTempDir();
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      await harness.addMcpServer({
        name: 'missing',
        transport: 'stdio',
        command: '/definitely/not/a/real/mcp-executable',
      });

      const result = await harness.testMcpServer('missing');

      expect(result.success).toBe(false);
      // Linux reports a missing spawn as ENOENT. Windows reports the same
      // failed CreateProcess without that token.
      expect(result.output).toMatch(/ENOENT|not found|spawn|CreateProcess/i);
    } finally {
      await harness.close();
    }
  });
});

describe('session MCP servers (live session adds)', () => {
  it('adds a session-local server and reconnects it with a replacement config', async () => {
    const homeDir = await makeTempDir();
    const workDir = await makeTempDir();
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      const session = await harness.createSession({ workDir });
      const sibling = await harness.createSession({ workDir });
      // persist defaults to false: the overlay records source `caller` and
      // writes nothing. The returned entry is the connection snapshot and
      // has no source field.
      const added = await session.addMcpServer({
        name: 'session-server',
        transport: 'stdio',
        command: process.execPath,
        args: [stdioFixture],
      });
      expect(added).toMatchObject({
        name: 'session-server',
        transport: 'stdio',
        status: 'connected',
        toolCount: 4,
      });
      expect(Object.hasOwn(added, 'source')).toBe(false);
      expect((await sibling.listMcpServers()).map((server) => server.name)).not.toContain(
        'session-server',
      );
      await expect(readFile(join(homeDir, 'mcp.json'), 'utf-8')).rejects.toMatchObject({
        code: 'ENOENT',
      });

      // A config-bearing reconnect replaces the running config on this
      // session and keeps the caller scope: the sibling still cannot see it,
      // and mcp.json is still absent.
      await session.reconnectMcpServer('session-server', {
        name: 'session-server',
        transport: 'stdio',
        command: process.execPath,
        args: [stdioFixture],
        enabledTools: ['echo'],
      });
      const narrowed = (await session.listMcpServers()).find(
        (server) => server.name === 'session-server',
      );
      expect(narrowed).toMatchObject({ status: 'connected', toolCount: 1 });
      expect(Object.hasOwn(narrowed ?? {}, 'source')).toBe(false);
      expect((await sibling.listMcpServers()).map((server) => server.name)).not.toContain(
        'session-server',
      );
      await expect(readFile(join(homeDir, 'mcp.json'), 'utf-8')).rejects.toMatchObject({
        code: 'ENOENT',
      });

      await expect(
        session.reconnectMcpServer('session-server', {
          name: 'session-server',
          transport: 'stdio',
          command: process.execPath,
          args: [stdioFixture],
          enabled: false,
        }),
      ).rejects.toThrow(/MCP server is disabled: session-server/);
      expect(
        (await session.listMcpServers()).find((server) => server.name === 'session-server'),
      ).toMatchObject({ status: 'connected', toolCount: 1 });

      // persist: true writes the user-level file under this name. The list
      // entry still has no source field; the file is the global record.
      const persisted = await session.addMcpServer(
        {
          name: 'persisted',
          transport: 'stdio',
          command: process.execPath,
          args: [stdioFixture],
        },
        { persist: true },
      );
      expect(persisted).toMatchObject({ name: 'persisted', status: 'connected' });
      expect(Object.hasOwn(persisted, 'source')).toBe(false);
      const written = {
        mcpServers: {
          persisted: { transport: 'stdio', command: process.execPath, args: [stdioFixture] },
        },
      };
      await expect(readMcpConfig(homeDir)).resolves.toEqual(written);
      // The store rejects a second add of the same name and does not replace
      // the existing file or report a successful connect.
      await expect(
        session.addMcpServer(
          {
            name: 'persisted',
            transport: 'stdio',
            command: process.execPath,
            args: [stdioFixture],
            enabledTools: ['echo'],
          },
          { persist: true },
        ),
      ).rejects.toThrow(/already exists/);
      await expect(readMcpConfig(homeDir)).resolves.toEqual(written);
      expect(
        (await session.listMcpServers()).find((server) => server.name === 'persisted'),
      ).toMatchObject({ status: 'connected', toolCount: 4 });
    } finally {
      await harness.close();
    }
  }, 20_000);

  it('keeps an unpersisted disabled server on the owning session without spawning', async () => {
    const homeDir = await makeTempDir();
    const workDir = await makeTempDir();
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });
    const spawn = vi.spyOn(HostProcessService.prototype, 'spawn');
    const command = 'disabled-session-mcp-must-not-spawn';
    try {
      const session = await harness.createSession({ workDir });
      const sibling = await harness.createSession({ workDir });
      const added = await session.addMcpServer({
        name: 'disabled-local',
        transport: 'stdio',
        command,
        enabled: false,
      });
      expect(added).toMatchObject({
        name: 'disabled-local',
        transport: 'stdio',
        status: 'disabled',
        toolCount: 0,
      });
      expect(Object.hasOwn(added, 'source')).toBe(false);
      expect((await session.listMcpServers()).find((server) => server.name === 'disabled-local'))
        .toMatchObject({ status: 'disabled', toolCount: 0 });
      expect((await sibling.listMcpServers()).map((server) => server.name)).not.toContain('disabled-local');
      await expect(readFile(join(homeDir, 'mcp.json'), 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
      expect(spawn.mock.calls.some((call) => call[0] === command)).toBe(false);
    } finally {
      spawn.mockRestore();
      await harness.close();
    }
  }, 20_000);

  it('persists a disabled server as disabled and does not spawn it', async () => {
    const homeDir = await makeTempDir();
    const workDir = await makeTempDir();
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });
    const spawn = vi.spyOn(HostProcessService.prototype, 'spawn');
    const command = 'disabled-session-mcp-must-not-spawn';
    try {
      const session = await harness.createSession({ workDir });
      const added = await session.addMcpServer(
        { name: 'disabled-persisted', transport: 'stdio', command, enabled: false },
        { persist: true },
      );
      expect(added).toMatchObject({
        name: 'disabled-persisted',
        status: 'disabled',
        toolCount: 0,
      });
      await expect(readMcpConfig(homeDir)).resolves.toEqual({
        mcpServers: {
          'disabled-persisted': { transport: 'stdio', command, enabled: false },
        },
      });
      expect((await session.listMcpServers()).find((server) => server.name === 'disabled-persisted'))
        .toMatchObject({ status: 'disabled', toolCount: 0 });
      expect(spawn.mock.calls.some((call) => call[0] === command)).toBe(false);
    } finally {
      spawn.mockRestore();
      await harness.close();
    }
  }, 20_000);

  it('accepts a disabled add while the same global server stays off', async () => {
    const homeDir = await makeTempDir();
    const workDir = await makeTempDir();
    await writeMcpConfig(homeDir, {
      mcpServers: {
        'example-server': {
          transport: 'stdio',
          command: process.execPath,
          args: [stdioFixture],
        },
      },
    });
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });
    const spawn = vi.spyOn(HostProcessService.prototype, 'spawn');
    const fixtureSpawns = (): number => spawn.mock.calls.filter((call) =>
      call[0] === process.execPath && Array.isArray(call[1]) && call[1][0] === stdioFixture,
    ).length;
    try {
      const session = await harness.createSession({ workDir });
      const sibling = await harness.createSession({ workDir });
      await vi.waitFor(async () => {
        const entry = (await session.listMcpServers()).find((server) => server.name === 'example-server');
        if (entry?.status !== 'connected') throw new Error(`example-server status ${entry?.status ?? 'missing'}`);
      });
      const agent = (harness as unknown as { readonly rpc: SDKRpcClient }).rpc.klient
        .session(session.id)
        .agent('main');
      await agent.setMcpSessionOverride({
        locator: { source: 'global', name: 'example-server' },
        override: 'off',
      });
      expect((await session.listMcpServers()).map((server) => server.name)).not.toContain('example-server');
      const siblingBefore = await sibling.listMcpServers();
      expect(siblingBefore.map((server) => server.name)).toContain('example-server');
      const fileBefore = await readFile(join(homeDir, 'mcp.json'), 'utf-8');
      const spawnsBefore = fixtureSpawns();
      const added = await session.addMcpServer({
        name: 'example-server',
        transport: 'stdio',
        command: process.execPath,
        args: [stdioFixture],
        enabled: false,
      });
      expect(added).toMatchObject({
        name: 'example-server',
        transport: 'stdio',
        status: 'disabled',
        toolCount: 0,
      });
      expect(Object.hasOwn(added, 'source')).toBe(false);
      expect((await session.listMcpServers()).map((server) => server.name)).not.toContain('example-server');
      expect(await sibling.listMcpServers()).toEqual(siblingBefore);
      expect(await readFile(join(homeDir, 'mcp.json'), 'utf-8')).toBe(fileBefore);
      expect(fixtureSpawns()).toBe(spawnsBefore);
      await expect(agent.listMcpSessionCapabilities()).resolves.toContainEqual(
        expect.objectContaining({
          locator: { source: 'global', name: 'example-server' },
          override: 'off',
          connection: 'disabled',
        }),
      );
    } finally {
      spawn.mockRestore();
      await harness.close();
    }
  }, 20_000);
});

describe('MCP OAuth facade (host-controlled browser flow)', () => {
  it('merges global and plugin MCP entries without writing plugin entries to mcp.json', async () => {
    const homeDir = await makeTempDir();
    const pluginDir = await makeTempDir();
    const statusServer = await startMcpAuthStatusServer();
    await writeMcpConfig(homeDir, {
      mcpServers: { global: { transport: 'http', url: statusServer.plainUrl } },
    });
    await writeFile(
      join(pluginDir, 'kimi.plugin.json'),
      JSON.stringify({
        name: 'status-plugin',
        mcpServers: {
          remote: { transport: 'http', url: statusServer.oauthUrl, auth: 'oauth' },
        },
      }),
      'utf-8',
    );
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      const plan = await harness.previewPlugin({ source: pluginDir });
      await harness.installPlugin(pluginDir, { fingerprint: plan.fingerprint, consent: true });
      await expect(harness.inspectAppMcpServers()).resolves.toEqual([
        expect.objectContaining({
          serverId: 'global:global',
          locator: { source: 'global', name: 'global' },
          runtimeName: 'global',
          origin: 'global',
          editable: true,
          authStatus: 'not-applicable',
        }),
        expect.objectContaining({
          serverId: 'plugin:status-plugin:remote',
          locator: { source: 'plugin', pluginId: 'status-plugin', serverName: 'remote' },
          runtimeName: 'plugin-status-plugin:remote',
          origin: 'plugin',
          editable: false,
          enabled: true,
          authStatus: 'oauth-required',
        }),
      ]);
      expect(await readMcpConfig(homeDir)).toEqual({
        mcpServers: { global: { transport: 'http', url: statusServer.plainUrl } },
      });

      const collidingName = 'plugin-status-plugin:remote';
      // The management API rejects a user-level add shadowing the read-only
      // plugin entry, so the colliding runtime name is written directly.
      // An enabled OAuth plugin is probed; a second enabled server with the
      // same runtime name makes that inspection unavailable.
      await writeMcpConfig(homeDir, {
        mcpServers: {
          global: { transport: 'http', url: statusServer.plainUrl },
          [collidingName]: { transport: 'http', url: statusServer.oauthUrl, auth: 'oauth' },
        },
      });
      await expect(
        harness.inspectAppMcpServers([
          { source: 'plugin', pluginId: 'status-plugin', serverName: 'remote' },
        ]),
      ).resolves.toEqual([
        expect.objectContaining({
          runtimeName: collidingName,
          enabled: true,
          authStatus: 'unavailable',
        }),
      ]);

      await harness.setPluginMcpServerEnabled('status-plugin', 'remote', false);
      await expect(
        harness.inspectAppMcpServers([
          { source: 'plugin', pluginId: 'status-plugin', serverName: 'remote' },
        ]),
      ).resolves.toEqual([
        expect.objectContaining({
          enabled: false,
          authStatus: 'not-applicable',
        }),
      ]);
      // The colliding global entry is still enabled, so the shared runtime
      // name keeps locator-addressed OAuth operations ambiguous.
      await expect(
        harness.resetAppMcpServerAuth({
          source: 'plugin',
          pluginId: 'status-plugin',
          serverName: 'remote',
        }),
      ).rejects.toThrow('is shared by multiple enabled servers');
      // With the collision gone the plugin locator works again.
      await writeMcpConfig(homeDir, {
        mcpServers: { global: { transport: 'http', url: statusServer.plainUrl } },
      });
      await expect(
        harness.resetAppMcpServerAuth({
          source: 'plugin',
          pluginId: 'status-plugin',
          serverName: 'remote',
        }),
      ).resolves.toBeUndefined();
    } finally {
      await harness.close();
      await statusServer.close();
    }
  }, 15_000);

  it('reports authorization from a real MCP connection instead of token presence alone', async () => {
    const homeDir = await makeTempDir();
    const statusServer = await startMcpAuthStatusServer();
    const externalOAuth = createFileMcpOAuthService(homeDir);
    await externalOAuth
      .getProvider('oauth-authorized', statusServer.oauthUrl)
      .saveTokens({ access_token: statusServer.authToken, token_type: 'Bearer' });
    await externalOAuth
      .getProvider('oauth-stale', statusServer.oauthUrl)
      .saveTokens({ access_token: 'stale-test-access-token', token_type: 'Bearer' });
    await writeMcpConfig(homeDir, {
      mcpServers: {
        stdio: { command: 'local-command' },
        plain: { transport: 'http', url: statusServer.plainUrl },
        detected: { transport: 'http', url: statusServer.oauthUrl },
        bearer: {
          transport: 'http',
          url: 'https://bearer.example.test/mcp',
          bearerTokenEnvVar: 'EXAMPLE_MCP_TOKEN',
        },
        'oauth-required': {
          transport: 'http',
          url: statusServer.oauthUrl,
          auth: 'oauth',
        },
        'oauth-authorized': {
          transport: 'http',
          url: statusServer.oauthUrl,
          auth: 'oauth',
        },
        'oauth-stale': {
          transport: 'http',
          url: statusServer.oauthUrl,
          auth: 'oauth',
        },
        'unavailable-explicit': {
          transport: 'http',
          url: statusServer.unavailableUrl,
          auth: 'oauth',
        },
        'unavailable-dynamic': {
          transport: 'http',
          url: statusServer.unavailableUrl,
        },
      },
    });
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      await expect(
        harness
          .inspectAppMcpServers()
          .then((servers) =>
            servers.map(({ runtimeName: name, authStatus }) => ({ name, authStatus })),
          ),
      ).resolves.toEqual([
        { name: 'stdio', authStatus: 'not-applicable' },
        { name: 'plain', authStatus: 'not-applicable' },
        { name: 'detected', authStatus: 'oauth-required' },
        { name: 'bearer', authStatus: 'bearer-token' },
        { name: 'oauth-required', authStatus: 'oauth-required' },
        { name: 'oauth-authorized', authStatus: 'oauth-authorized' },
        // A stored grant the server rejects is a dead credential: re-login.
        { name: 'oauth-stale', authStatus: 'oauth-expired' },
        { name: 'unavailable-explicit', authStatus: 'unavailable' },
        { name: 'unavailable-dynamic', authStatus: 'unavailable' },
      ]);
    } finally {
      await harness.close();
      await statusServer.close();
    }
  }, 15_000);

  it('reports persisted authorization without starting an OAuth flow', async () => {
    const homeDir = await makeTempDir();
    const statusServer = await startMcpAuthStatusServer();
    const authorizedUrl = 'https://authorized.example.test/mcp';
    const externalOAuth = createFileMcpOAuthService(homeDir);
    await externalOAuth
      .getProvider('oauth-authorized', authorizedUrl)
      .saveTokens({ access_token: 'test-access-token', token_type: 'Bearer' });
    await externalOAuth
      .getProvider('sse', statusServer.oauthUrl)
      .saveTokens({ access_token: 'stale-sse-token', token_type: 'Bearer' });
    await writeMcpConfig(homeDir, {
      mcpServers: definePrototypeNamedMcpServer(
        {
          stdio: { command: 'local-command' },
          plain: { transport: 'http', url: statusServer.plainUrl },
          detected: { transport: 'http', url: statusServer.oauthUrl },
          sse: { transport: 'sse', url: statusServer.oauthUrl },
          'sse-oauth': { transport: 'sse', url: statusServer.oauthUrl, auth: 'oauth' },
          bearer: {
            transport: 'http',
            url: 'https://bearer.example.test/mcp',
            bearerTokenEnvVar: 'EXAMPLE_MCP_TOKEN',
          },
          'oauth-required': {
            transport: 'http',
            url: 'https://required.example.test/mcp',
            auth: 'oauth',
          },
          'oauth-authorized': {
            transport: 'http',
            url: authorizedUrl,
            auth: 'oauth',
          },
        },
        statusServer.oauthUrl,
      ),
    });
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      await expect(harness.listMcpServerAuthStatuses()).resolves.toEqual([
        { name: 'stdio', authStatus: 'not-applicable' },
        { name: 'plain', authStatus: 'not-applicable' },
        { name: 'detected', authStatus: 'oauth-required' },
        { name: 'sse', authStatus: 'not-applicable' },
        { name: 'sse-oauth', authStatus: 'oauth-required' },
        { name: 'bearer', authStatus: 'bearer-token' },
        { name: 'oauth-required', authStatus: 'oauth-required' },
        { name: 'oauth-authorized', authStatus: 'oauth-authorized' },
        { name: '__proto__', authStatus: 'oauth-required' },
      ]);
    } finally {
      await harness.close();
      await statusServer.close();
    }
  }, 15_000);

  it('settles a revoked grant as oauth-expired under online verification', async () => {
    const homeDir = await makeTempDir();
    const statusServer = await startMcpAuthStatusServer();
    const externalOAuth = createFileMcpOAuthService(homeDir);
    // Stored but server-rejected: offline this reads as authorized; the
    // verify probe is what catches the dead grant.
    await externalOAuth
      .getProvider('oauth-stale', statusServer.oauthUrl)
      .saveTokens({ access_token: 'stale-test-access-token', token_type: 'Bearer' });
    await writeMcpConfig(homeDir, {
      mcpServers: {
        'oauth-stale': { transport: 'http', url: statusServer.oauthUrl, auth: 'oauth' },
      },
    });
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      await expect(harness.listMcpServerAuthStatuses()).resolves.toEqual([
        { name: 'oauth-stale', authStatus: 'oauth-authorized' },
      ]);
      await expect(harness.listMcpServerAuthStatuses({ verify: true })).resolves.toEqual([
        { name: 'oauth-stale', authStatus: 'oauth-expired' },
      ]);
    } finally {
      await harness.close();
      await statusServer.close();
    }
  }, 15_000);

  it('distinguishes oauth-expired from recoverable grants offline', async () => {
    const homeDir = await makeTempDir();
    const expiredUrl = 'https://expired.example.test/mcp';
    const refreshableUrl = 'https://refreshable.example.test/mcp';
    const externalOAuth = createFileMcpOAuthService(homeDir);
    // `expires_in: 0` with the save-time `obtained_at` stamp is already past
    // its absolute expiry by the time the status is computed.
    await externalOAuth.getProvider('expired', expiredUrl).saveTokens({
      access_token: 'expired-access-token',
      token_type: 'Bearer',
      expires_in: 0,
    });
    await externalOAuth.getProvider('refreshable', refreshableUrl).saveTokens({
      access_token: 'refreshable-access-token',
      token_type: 'Bearer',
      expires_in: 0,
      refresh_token: 'refresh-token',
    });
    await writeMcpConfig(homeDir, {
      mcpServers: {
        expired: { transport: 'http', url: expiredUrl, auth: 'oauth' },
        refreshable: { transport: 'http', url: refreshableUrl, auth: 'oauth' },
      },
    });
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      // Offline: the refresh-token-less dead grant needs a re-login, while an
      // equally expired grant with a refresh token recovers on next connect.
      await expect(harness.listMcpServerAuthStatuses()).resolves.toEqual([
        { name: 'expired', authStatus: 'oauth-expired' },
        { name: 'refreshable', authStatus: 'oauth-authorized' },
      ]);
    } finally {
      await harness.close();
    }
  });

  it('resets authorization for a configured remote server', async () => {
    const homeDir = await makeTempDir();
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      await harness.addMcpServer({
        name: 'remote',
        transport: 'http',
        url: 'https://mcp.example.test/mcp',
        auth: 'oauth',
      });

      await expect(harness.resetMcpServerAuth('remote')).resolves.toBeUndefined();
    } finally {
      await harness.close();
    }
  });

  it('rejects authorization when the configured server uses stdio', async () => {
    const homeDir = await makeTempDir();
    const harness = createKimiHarness({ homeDir, identity: TEST_IDENTITY });

    try {
      await harness.addMcpServer({
        name: 'local',
        transport: 'stdio',
        command: process.execPath,
      });

      await expect(
        harness.authenticateMcpServer('local', { onAuthorizationUrl: () => undefined }),
      ).rejects.toMatchObject({ code: 'request.invalid' });
    } finally {
      await harness.close();
    }
  });

  it('completes the flow after the host receives the authorization URL', async () => {
    const rpc = new OAuthRpc();
    const harness = oauthHarness(rpc);
    const urls: string[] = [];

    try {
      await harness.authenticateMcpServer('remote', {
        onAuthorizationUrl: (url) => {
          urls.push(url);
        },
      });

      expect(urls).toEqual(['https://auth.example.test/authorize?state=test']);
      expect(rpc.completedFlowIds).toEqual(['flow_test']);
    } finally {
      await harness.close();
    }
  });

  it('cancels the core flow when the host aborts OAuth authorization', async () => {
    const rpc = new OAuthRpc();
    const harness = oauthHarness(rpc);
    const controller = new AbortController();

    try {
      await expect(
        harness.authenticateMcpServer('remote', {
          onAuthorizationUrl: () => {
            controller.abort(new Error('OAuth authorization cancelled by user'));
          },
          signal: controller.signal,
        }),
      ).rejects.toThrow('OAuth authorization cancelled by user');
      expect(rpc.cancelledFlowIds).toEqual(['flow_test']);
    } finally {
      await harness.close();
    }
  });
});

class OAuthRpc extends SDKRpcClientBase {
  readonly completedFlowIds: string[] = [];
  readonly cancelledFlowIds: string[] = [];

  protected async getRpc(): Promise<never> {
    throw new Error('not used');
  }

  override async beginGlobalMcpServerAuth() {
    return {
      status: 'authorization-required' as const,
      flowId: 'flow_test',
      authorizationUrl: 'https://auth.example.test/authorize?state=test',
    };
  }

  override async completeGlobalMcpServerAuth(
    input: { readonly flowId: string },
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    this.completedFlowIds.push(input.flowId);
  }

  override async cancelGlobalMcpServerAuth(flowId: string): Promise<void> {
    this.cancelledFlowIds.push(flowId);
  }
}

function oauthHarness(rpc: OAuthRpc): KimiHarness {
  return new KimiHarness(rpc, {
    homeDir: '/tmp/kimi-sdk-mcp-oauth-home',
    configPath: '/tmp/kimi-sdk-mcp-oauth-home/config.toml',
    auth: {} as never,
    telemetry: { track: () => undefined },
    ensureConfigFile: async () => undefined,
    onClose: async () => undefined,
  });
}
