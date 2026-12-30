import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo as HttpAddress } from 'node:net';
import { copyFile, rm } from 'node:fs/promises';
import { ComputerAdmissionController } from '#/mcpCore/computer';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'pathe';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { z } from 'zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Error2 } from '#/errors';
import { StdioMcpClient } from '#/mcpCore/client-stdio';
import { KIMI_MCP_CLIENT_NAME } from '#/mcpCore/client-shared';
import { McpConnectionManager, type McpConnectionManagerOptions, type McpServerEntry } from '#/mcpCore/connection-manager';
import { McpOAuthService } from '#/mcpCore/oauth/service';
import { FakeRuntime } from '#/runtime/fakeRuntime';
import { HostProcessService } from '#/os/backends/node-local/hostProcessService';
import type { RuntimeBinding } from '#/runtime/runtime';

import {
  closeServer,
  crashAfterConnectFixture,
  createMemoryMcpOAuthStore,
  cwdStdioFixture,
  hangingListStdioFixture,
  hostProcessPathClass,
  noToolsStdioFixture,
  slowStdioFixture,
  slowToolStdioFixture,
  stderrThenExitFixture,
  startAnonymousDiscoveryHttpMcpServer,
  startInProcessHttpMcpServer,
  startInProcessSseMcpServer,
  stdioFixture,
} from './stubs';

const testRuntimeBinding: RuntimeBinding = { workspaceId: 'test-workspace', runtimeId: 'local' };
const testProcess = new HostProcessService();
const testRuntime = Object.assign(
  new FakeRuntime({ ...testRuntimeBinding, generation: 'test-generation' }, {
    capabilities: ['process'],
    pathClass: hostProcessPathClass,
    environment: { osKind: process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux' },
  }),
  { process: testProcess },
);
const testRuntimeResolver = {
  _serviceBrand: undefined,
  inspect: () => testRuntime,
  acquire: () => ({
    runtime: testRuntime,
    track: <T extends { dispose(): void | Promise<void> }>(resource: T): T => resource,
    dispose: () => {},
  }),
};

function createManager(options: McpConnectionManagerOptions = {}): McpConnectionManager {
  return new McpConnectionManager({
    runtimeResolver: testRuntimeResolver,
    workspaceId: testRuntimeBinding.workspaceId,
    runtimeId: testRuntimeBinding.runtimeId,
    stdioCwd: process.cwd(),
    ...options,
  });
}

function stdioConfig(args: string[] = [stdioFixture]) {
  return {
    transport: 'stdio' as const,
    command: process.execPath,
    args,
  };
}

function captureRemoteRequests(serverUrl: string): {
  requests: Array<{ method: string; authorization: string | null }>;
  restore: () => void;
} {
  const requests: Array<{ method: string; authorization: string | null }> = [];
  const origin = new URL(serverUrl).origin;
  const originalFetch = globalThis.fetch;
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === origin) {
      requests.push({
        method: init?.method ?? (input instanceof Request ? input.method : 'GET'),
        authorization: new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get('authorization'),
      });
    }
    return originalFetch(input, init);
  });
  return { requests, restore: () => spy.mockRestore() };
}

describe('McpConnectionManager', () => {
  it('drains existing computer leases and closes the real stdio client before granting Dive ownership', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dive-admission-'));
    const command = join(root, process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver');
    const admission = new ComputerAdmissionController();
    const cm = createManager({ computerAdmission: admission });
    try {
      await copyFile(process.execPath, command);
      await cm.connectAll({ desktop: { ...stdioConfig([stdioFixture, 'mcp', '--direct']), command } });
      const original = cm.resolved('desktop')!;
      expect(original.tools).toHaveLength(4);
      const lease = await original.admitCall!();
      expect(lease).toBeDefined();
      let complete = false;
      const handoff = admission.setDiveActive(true).then(() => { complete = true; });
      try {
        await new Promise((resolve) => setImmediate(resolve));
        expect(complete).toBe(false);
        expect(await original.admitCall!()).toBeUndefined();
      } finally { lease!.release(); }
      await handoff;
      expect(cm.get('desktop')?.status).toBe('disabled');
      await admission.setDiveActive(false);
      expect(cm.get('desktop')?.status).toBe('connected');
      const fail = admission.onChange(async () => {
        fail();
        throw new Error('cleanup failed');
      });
      await expect(admission.setDiveActive(true)).rejects.toThrow('handoff failed');
      expect(admission.selection()).toBeUndefined();
      expect(cm.get('desktop')?.status).toBe('connected');
    } finally {
      await cm.shutdown();
      await rm(root, { recursive: true, force: true, maxRetries: 4 });
    }
  }, 30000);

  it('connects servers in parallel and exposes connected entries with their tool count', async () => {
    const cm = createManager();
    try {
      await cm.connectAll({ alpha: stdioConfig(), beta: stdioConfig() });
      const entries = cm.list();
      expect(entries.map((e) => e.name).toSorted()).toEqual(['alpha', 'beta']);
      for (const entry of entries) {
        expect(entry.status).toBe('connected');
        expect(entry.toolCount).toBe(4);
        expect(entry.transport).toBe('stdio');
      }
    } finally {
      await cm.shutdown();
    }
  }, 20000);

  it('refreshes tools after dynamic list notifications, coalesces repeats, and ignores stale clients', async () => {
    const initialTools = [{
      name: 'echo',
      description: 'Echoes back',
      inputSchema: { type: 'object', properties: {} },
    }];
    const refreshedTools = [...initialTools, {
      name: 'dynamic',
      description: 'Added after connect',
      inputSchema: { type: 'object', properties: {} },
    }];
    const snapshots = [initialTools, refreshedTools];
    const notifications: Array<() => void> = [];
    const connect = vi.spyOn(StdioMcpClient.prototype, 'connect').mockResolvedValue();
    const listTools = vi.spyOn(StdioMcpClient.prototype, 'listTools').mockImplementation(async () =>
      snapshots.shift() ?? refreshedTools,
    );
    const onToolsListChanged = vi.spyOn(StdioMcpClient.prototype, 'onToolsListChanged').mockImplementation((listener) => {
      notifications.push(listener);
      return () => {};
    });
    const cm = createManager();
    try {
      await cm.connectAll({ dynamic: stdioConfig() });
      expect(cm.get('dynamic')?.toolCount).toBe(1);
      expect(notifications).toHaveLength(1);

      const staleNotification = notifications[0]!;
      staleNotification();
      staleNotification();
      await vi.waitFor(() => expect(cm.get('dynamic')?.toolCount).toBe(2));
      expect(connect).toHaveBeenCalledOnce();

      await cm.reconnect('dynamic');
      expect(cm.get('dynamic')?.toolCount).toBe(2);
      expect(notifications).toHaveLength(2);
      const listCallsAfterReconnect = listTools.mock.calls.length;
      staleNotification();
      await Promise.resolve();
      expect(listTools).toHaveBeenCalledTimes(listCallsAfterReconnect);
    } finally {
      await cm.shutdown();
      onToolsListChanged.mockRestore();
      listTools.mockRestore();
      connect.mockRestore();
    }
  });

  it('refreshes the current client explicitly without reconnecting or replacing it', async () => {
    const tools = [{ name: 'initial', description: '', inputSchema: { type: 'object', properties: {} } }];
    const connect = vi.spyOn(StdioMcpClient.prototype, 'connect').mockResolvedValue();
    const listTools = vi.spyOn(StdioMcpClient.prototype, 'listTools').mockImplementation(async () => [...tools]);
    const cm = createManager();
    try {
      await cm.connectAll({ current: stdioConfig(), disabled: { ...stdioConfig(), enabled: false } });
      const client = cm.resolved('current')?.client;
      tools.push({ name: 'added', description: '', inputSchema: { type: 'object', properties: {} } });
      await cm.refreshToolList('current');
      expect(cm.resolved('current')?.rawTools.map((tool) => tool.name)).toEqual(['initial', 'added']);
      expect(cm.resolved('current')?.client).toBe(client);
      expect(connect).toHaveBeenCalledOnce();
      const calls = listTools.mock.calls.length;
      await cm.refreshToolList('disabled');
      await cm.refreshToolList('missing');
      expect(listTools).toHaveBeenCalledTimes(calls);
    } finally {
      await cm.shutdown();
      listTools.mockRestore();
      connect.mockRestore();
    }
  });

  it('isolates failures: a bad server is marked failed without blocking the rest', async () => {
    const cm = createManager();
    try {
      await cm.connectAll({
        good: stdioConfig(),
        bad: { transport: 'stdio', command: '/this/path/does/not/exist/anywhere' },
      });
      expect(cm.get('good')?.status).toBe('connected');
      expect(cm.get('bad')?.status).toBe('failed');
      expect(cm.get('bad')?.error).toBeDefined();
    } finally {
      await cm.shutdown();
    }
  }, 20000);

  it('marks a server without a tools capability as connected with zero tools', async () => {
    const cm = createManager();
    try {
      await cm.connectAll({ promptsOnly: stdioConfig([noToolsStdioFixture]) });
      const entry = cm.get('promptsOnly');
      expect(entry?.status).toBe('connected');
      expect(entry?.toolCount).toBe(0);
      expect(entry?.error).toBeUndefined();
      const resolved = cm.resolved('promptsOnly');
      expect(resolved?.tools).toEqual([]);
      expect(resolved?.rawTools).toEqual([]);
    } finally {
      await cm.shutdown();
    }
  }, 20000);

  it('drains an admitted call while rejecting delayed calls from a removed generation', async () => {
    const cm = createManager();
    try {
      await cm.connect('alpha', { ...stdioConfig([slowToolStdioFixture]), env: { KIKI_TEST_MCP_TOOL_DELAY_MS: '100' } });
      const resolved = cm.resolved('alpha')!;
      const lease = await resolved.admitCall!();
      expect(lease).toBeDefined();
      const call = resolved.client.callTool('slow_echo', { text: 'complete original call' }, new AbortController().signal);
      let retired = false;
      const removal = cm.markRemoved('alpha').then(() => { retired = true; });
      expect(cm.get('alpha')?.status).toBe('removed');
      expect(await resolved.admitCall!()).toBeUndefined();
      expect(retired).toBe(false);
      const result = await call;
      expect(result.content).toEqual([{ type: 'text', text: 'complete original call' }]);
      lease!.release();
      await removal;
      expect(retired).toBe(true);
      await cm.connect('alpha', stdioConfig());
      expect(await resolved.admitCall!()).toBeUndefined();
      const current = await cm.resolved('alpha')!.admitCall!();
      expect(current).toBeDefined();
      current!.release();
    } finally { await cm.shutdown(); }
  }, 20000);

  it('checks workspace admission at execution without touching another manager', async () => {
    let enabled = true;
    const a = createManager({ allowsCall: async () => enabled });
    const b = createManager();
    try {
      await Promise.all([a.connect('alpha', stdioConfig()), b.connect('alpha', stdioConfig())]);
      const stale = a.resolved('alpha')!;
      enabled = false;
      expect(await stale.admitCall!()).toBeUndefined();
      const other = await b.resolved('alpha')!.admitCall!();
      expect(other).toBeDefined();
      other!.release();
      enabled = true;
      const restored = await stale.admitCall!();
      expect(restored).toBeDefined();
      restored!.release();
    } finally { await Promise.all([a.shutdown(), b.shutdown()]); }
  }, 20000);

  it('markRemoved tombstones the entry: client closed, entry kept, reconnect rejected, re-connect revives', async () => {
    const cm = createManager();
    try {
      await cm.connectAll({ alpha: stdioConfig() });
      expect(cm.get('alpha')?.status).toBe('connected');

      const statuses: string[] = [];
      cm.onStatusChange((entry) => statuses.push(`${entry.name}:${entry.status}`));

      expect(await cm.markRemoved('alpha')).toBe(true);
      const entry = cm.get('alpha');
      expect(entry?.status).toBe('removed');
      expect(entry?.toolCount).toBe(0);
      expect(cm.resolved('alpha')).toBeUndefined();
      expect(cm.list().map((e) => e.name)).toEqual(['alpha']);
      expect(statuses).toContain('alpha:removed');
      await expect(cm.reconnect('alpha')).rejects.toThrow('Unknown MCP server: alpha');

      expect(await cm.markRemoved('missing')).toBe(false);

      await cm.connect('alpha', stdioConfig());
      expect(cm.get('alpha')?.status).toBe('connected');
      expect(cm.resolved('alpha')).toBeDefined();
    } finally {
      await cm.shutdown();
    }
  }, 20000);

  it('connect with the identical config is a no-op for a live entry', async () => {
    const cm = createManager();
    const statuses: string[] = [];
    cm.onStatusChange((entry) => statuses.push(`${entry.name}:${entry.status}`));
    try {
      await cm.connect('alpha', stdioConfig());
      expect(cm.get('alpha')?.status).toBe('connected');
      statuses.length = 0;

      await cm.connect('alpha', stdioConfig());
      expect(cm.get('alpha')?.status).toBe('connected');
      expect(statuses).toEqual([]);

      await cm.connect('alpha', { ...stdioConfig(), startupTimeoutMs: 5_000 });
      expect(cm.get('alpha')?.status).toBe('connected');
      expect(statuses).toEqual(['alpha:removed', 'alpha:pending', 'alpha:connected']);
    } finally {
      await cm.shutdown();
    }
  }, 20000);

  it('marks HTTP servers failed when configured bearer token env var is missing', async () => {
    const cm = createManager({ envLookup: () => undefined });
    try {
      await cm.connectAll({
        remote: {
          transport: 'http',
          url: 'https://example.invalid/mcp',
          bearerTokenEnvVar: 'REMOTE_MCP_TOKEN',
        },
      });
      const entry = cm.get('remote');
      expect(entry?.status).toBe('failed');
      expect(entry?.error).toContain('"REMOTE_MCP_TOKEN" is not set or is empty');
    } finally {
      await cm.shutdown();
    }
  });

  it('marks SSE servers failed when configured bearer token env var is missing', async () => {
    const cm = createManager({ envLookup: () => undefined });
    try {
      await cm.connectAll({
        legacy: {
          transport: 'sse',
          url: 'https://example.invalid/sse',
          bearerTokenEnvVar: 'LEGACY_MCP_TOKEN',
        },
      });
      const entry = cm.get('legacy');
      expect(entry?.transport).toBe('sse');
      expect(entry?.status).toBe('failed');
      expect(entry?.error).toContain('"LEGACY_MCP_TOKEN" is not set or is empty');
    } finally {
      await cm.shutdown();
    }
  });

  it('marks disabled servers without attempting a connection', async () => {
    const cm = createManager();
    try {
      await cm.connectAll({
        off: { ...stdioConfig(), enabled: false },
      });
      const entry = cm.get('off');
      expect(entry?.status).toBe('disabled');
      expect(entry?.toolCount).toBe(0);
    } finally {
      await cm.shutdown();
    }
  });

  it('applies enabledTools / disabledTools filters to the resolved tool set', async () => {
    const cm = createManager();
    try {
      await cm.connectAll({
        filtered: { ...stdioConfig(), enabledTools: ['echo'], disabledTools: ['boom'] },
      });
      const resolved = cm.resolved('filtered');
      expect([...(resolved?.enabledNames ?? [])]).toEqual(['echo']);
      expect(cm.get('filtered')?.toolCount).toBe(1);
    } finally {
      await cm.shutdown();
    }
  }, 15000);

  it('starts stdio servers in stdioCwd when config.cwd is omitted', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'kimi-mcp-manager-cwd-'));
    const cm = createManager({ stdioCwd: cwd });
    try {
      await cm.connectAll({
        cwd: stdioConfig([cwdStdioFixture]),
      });
      const resolved = cm.resolved('cwd');
      if (resolved === undefined) throw new Error('Expected cwd MCP server to connect');
      const result = await resolved.client.callTool('get_cwd', {});
      const text = (result.content[0] as { type: 'text'; text: string }).text;
      expect(realpathSync(text)).toBe(realpathSync(cwd));
    } finally {
      await cm.shutdown();
      await rm(cwd, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 15000);

  it('announces the resolved custom identity as the MCP client name', async () => {
    const cm = createManager({ resolveClientName: () => 'acme-dev' });
    try {
      await cm.connectAll({ mock: stdioConfig() });
      const resolved = cm.resolved('mock');
      if (resolved === undefined) throw new Error('Expected mock MCP server to connect');
      const result = await resolved.client.callTool('whoami', {});
      expect((result.content[0] as { type: 'text'; text: string }).text).toBe('acme-dev');
    } finally {
      await cm.shutdown();
    }
  }, 15000);

  it('keeps the builtin MCP client name when no identity is configured', async () => {
    const cm = createManager();
    try {
      await cm.connectAll({ mock: stdioConfig() });
      const resolved = cm.resolved('mock');
      if (resolved === undefined) throw new Error('Expected mock MCP server to connect');
      const result = await resolved.client.callTool('whoami', {});
      expect((result.content[0] as { type: 'text'; text: string }).text).toBe(
        KIMI_MCP_CLIENT_NAME,
      );
    } finally {
      await cm.shutdown();
    }
  }, 15000);

  it('emits status transitions in order per server', async () => {
    const cm = createManager();
    const seen: Array<{ name: string; status: McpServerEntry['status'] }> = [];
    cm.onStatusChange((e) => seen.push({ name: e.name, status: e.status }));
    try {
      await cm.connectAll({ alpha: stdioConfig() });
      expect(seen.filter((s) => s.name === 'alpha').map((s) => s.status)).toEqual([
        'pending',
        'connected',
      ]);
    } finally {
      await cm.shutdown();
    }
  }, 15000);

  it('reconnect cycles a failed server back through pending and into connected when fixed', async () => {
    const cm = createManager();
    try {
      await cm.connectAll({
        flaky: { transport: 'stdio', command: '/no/such/binary' },
      });
      expect(cm.get('flaky')?.status).toBe('failed');

      await cm.shutdown();
      await cm.connectAll({ flaky: stdioConfig() });
      await cm.reconnect('flaky');
      expect(cm.get('flaky')?.status).toBe('connected');
    } finally {
      await cm.shutdown();
    }
  }, 20000);

  it('does not let stale in-flight startup failures overwrite a reconnect attempt', async () => {
    const cm = createManager();
    const seen: Array<{ name: string; status: McpServerEntry['status'] }> = [];
    cm.onStatusChange((entry) => {
      seen.push({ name: entry.name, status: entry.status });
    });
    const delayedMockServer = `setTimeout(() => import(${JSON.stringify(
      pathToFileURL(stdioFixture).href,
    )}), 250)`;

    const connect = cm.connectAll({
      slow: {
        transport: 'stdio',
        command: process.execPath,
        args: ['-e', delayedMockServer],
        startupTimeoutMs: 2_000,
      },
    });

    try {
      await sleep(50);
      await cm.reconnect('slow');
      await connect;

      expect(cm.get('slow')).toMatchObject({
        status: 'connected',
        toolCount: 4,
      });
      expect(seen.filter((event) => event.name === 'slow').map((event) => event.status)).toEqual([
        'pending',
        'pending',
        'connected',
      ]);
    } finally {
      await cm.shutdown();
      await Promise.race([connect.catch(() => {}), sleep(1_000)]);
    }
  }, 7000);

  it('reconnect throws a coded Error2 when the server name is unknown', async () => {
    const cm = createManager();
    try {
      await expect(cm.reconnect('nope')).rejects.toBeInstanceOf(Error2);
      await expect(cm.reconnect('nope')).rejects.toMatchObject({ code: 'mcp.server_not_found' });
    } finally {
      await cm.shutdown();
    }
  });

  it('reconnect rejects disabled servers without connecting them', async () => {
    const cm = createManager();
    try {
      await cm.connectAll({
        off: { ...stdioConfig(), enabled: false },
      });

      await expect(cm.reconnect('off')).rejects.toBeInstanceOf(Error2);
      await expect(cm.reconnect('off')).rejects.toMatchObject({ code: 'mcp.server_disabled' });
      expect(cm.get('off')).toMatchObject({
        status: 'disabled',
        toolCount: 0,
      });
    } finally {
      await cm.shutdown();
    }
  });

  it('reconnectAndJoin joins an in-flight reconnect instead of starting a second one', async () => {
    const cm = createManager();
    const seen: Array<{ name: string; status: McpServerEntry['status'] }> = [];
    cm.onStatusChange((entry) => {
      seen.push({ name: entry.name, status: entry.status });
    });
    const delayedMockServer = `setTimeout(() => import(${JSON.stringify(
      pathToFileURL(stdioFixture).href,
    )}), 250)`;

    try {
      await cm.connectAll({
        slow: {
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', delayedMockServer],
          startupTimeoutMs: 5_000,
        },
      });
      seen.length = 0;

      await Promise.all([cm.reconnectAndJoin('slow'), cm.reconnectAndJoin('slow')]);

      expect(cm.get('slow')?.status).toBe('connected');
      expect(seen.filter((event) => event.name === 'slow').map((event) => event.status)).toEqual([
        'pending',
        'connected',
      ]);
    } finally {
      await cm.shutdown();
    }
  }, 20000);

  it('reconnectAndJoin rejects for unknown servers', async () => {
    const cm = createManager();
    try {
      await expect(cm.reconnectAndJoin('nope')).rejects.toBeInstanceOf(Error2);
      await expect(cm.reconnectAndJoin('nope')).rejects.toMatchObject({
        code: 'mcp.server_not_found',
      });
    } finally {
      await cm.shutdown();
    }
  });

  it('reports failed shutdown, retains its owner for retry and joins concurrent shutdowns', async () => {
    const cm = createManager();
    await cm.connectAll({ alpha: stdioConfig() });
    const client = cm.resolved('alpha')!.client as StdioMcpClient;
    const close = vi.spyOn(client, 'close').mockRejectedValueOnce(new Error('fixture cleanup failure'));
    try {
      const first = cm.shutdown();
      expect(cm.shutdown()).toBe(first);
      await expect(first).rejects.toThrow('MCP process cleanup failed');
      expect(cm.get('alpha')?.status).toBe('failed');
      await expect(cm.connect('late', stdioConfig())).rejects.toMatchObject({ code: 'mcp.server_disabled' });
      close.mockRestore();
      await cm.shutdown();
      expect(cm.list()).toEqual([]);
    } finally { close.mockRestore(); await cm.shutdown(); }
  });

  it('shutdown clears entries and is idempotent', async () => {
    const cm = createManager();
    await cm.connectAll({ alpha: stdioConfig() });
    expect(cm.list()).toHaveLength(1);
    await cm.shutdown();
    expect(cm.list()).toEqual([]);
    await cm.shutdown();
  }, 15000);

  it('shutdown cancels in-flight startup without late status updates', async () => {
    const cm = createManager();
    const seen: Array<{ name: string; status: McpServerEntry['status'] }> = [];
    cm.onStatusChange((entry) => {
      seen.push({ name: entry.name, status: entry.status });
    });

    const connectPromise = cm.connectAll({
      slowList: {
        transport: 'stdio',
        command: process.execPath,
        args: [hangingListStdioFixture],
        startupTimeoutMs: 5_000,
      },
    });

    await sleep(50);
    await cm.shutdown();

    const result = await Promise.race([
      connectPromise.then(() => 'resolved' as const),
      sleep(1_000).then(() => 'hung' as const),
    ]);
    expect(result).toBe('resolved');
    expect(cm.list()).toEqual([]);
    expect(seen).toEqual([{ name: 'slowList', status: 'pending' }]);
  }, 2000);

  it('honors startupTimeoutMs by marking slow servers failed', async () => {
    const cm = createManager();
    try {
      await cm.connectAll({
        slow: {
          transport: 'stdio',
          command: process.execPath,
          args: [slowStdioFixture],
          startupTimeoutMs: 100,
        },
      });
      const entry = cm.get('slow');
      expect(entry?.status).toBe('failed');
      expect(entry?.error?.toLowerCase()).toContain('timed out');
    } finally {
      await cm.shutdown();
    }
  }, 15000);

  it('honors startupTimeoutMs while discovering tools', async () => {
    const cm = createManager();
    const connectPromise = cm.connectAll({
      slowList: {
        transport: 'stdio',
        command: process.execPath,
        args: [hangingListStdioFixture],
        startupTimeoutMs: 100,
      },
    });
    try {
      const result = await Promise.race([
        connectPromise.then(() => 'resolved' as const),
        sleep(1_000).then(() => 'hung' as const),
      ]);
      expect(result).toBe('resolved');

      const entry = cm.get('slowList');
      expect(entry?.status).toBe('failed');
      expect(entry?.error?.toLowerCase()).toContain('timed out');
    } finally {
      await cm.shutdown();
      await Promise.race([connectPromise.catch(() => {}), sleep(1_000)]);
    }
  }, 7000);

  it('settles the startup deadline while shutdown joins the outstanding process close', async () => {
    let releaseKill!: () => void;
    const killGate = new Promise<void>((resolve) => { releaseKill = resolve; });
    const spawnOriginal = testProcess.spawn;
    const spawn = vi.spyOn(testProcess, 'spawn').mockImplementation(async (...args) => {
      const child = await spawnOriginal.apply(testProcess, args);
      const killOriginal = child.kill;
      vi.spyOn(child, 'kill').mockImplementation(async (...killArgs) => {
        await killGate;
        await killOriginal.apply(child, killArgs);
      });
      return child;
    });
    const cm = createManager();
    const seen: McpServerEntry['status'][] = [];
    cm.onStatusChange((entry) => seen.push(entry.status));
    const connecting = cm.connectAll({
      slowList: {
        transport: 'stdio',
        command: process.execPath,
        args: [hangingListStdioFixture],
        startupTimeoutMs: 100,
      },
    });
    try {
      const result = await Promise.race([
        connecting.then(() => 'resolved' as const),
        sleep(1_000).then(() => 'hung' as const),
      ]);
      expect(result).toBe('resolved');
      expect(cm.get('slowList')).toMatchObject({
        status: 'failed',
        toolCount: 0,
        error: expect.stringContaining('Timed out'),
      });
      expect(seen).toEqual(['pending', 'failed']);
      expect(cm.resolved('slowList')).toBeUndefined();
      await cm.waitForInitialLoad();
      const child = await spawn.mock.results[0]!.value;
      expect(child.kill).toHaveBeenCalledOnce();
      let shutdownFinished = false;
      const shutdown = cm.shutdown().then(() => { shutdownFinished = true; });
      await new Promise((resolve) => setImmediate(resolve));
      expect(shutdownFinished).toBe(false);
      expect(child.exitCode).toBeNull();
      releaseKill();
      await shutdown;
      await child.wait();
      expect(child.exitCode).not.toBeNull();
      expect(child.kill).toHaveBeenCalledOnce();
    } finally {
      releaseKill();
      await cm.shutdown();
      await connecting;
      vi.restoreAllMocks();
    }
  }, 7000);

  it('applies the resolved default startup timeout when the server entry omits startupTimeoutMs', async () => {
    const cm = createManager({
      resolveDefaultTimeouts: () => ({ startupTimeoutMs: 100 }),
    });
    try {
      await cm.connectAll({
        slow: {
          transport: 'stdio',
          command: process.execPath,
          args: [slowStdioFixture],
        },
      });
      const entry = cm.get('slow');
      expect(entry?.status).toBe('failed');
      expect(entry?.error?.toLowerCase()).toContain('timed out');
    } finally {
      await cm.shutdown();
    }
  }, 15000);

  it.each([
    ['stdio', stdioConfig()],
    ['http', { transport: 'http' as const, url: 'https://example.test/mcp' }],
    ['sse', { transport: 'sse' as const, url: 'https://example.test/sse' }],
  ])(
    'forwards the resolved default startup timeout above the SDK default over %s',
    async (_transport, config) => {
      const connect = vi.spyOn(Client.prototype, 'connect').mockResolvedValue();
      const request = vi.spyOn(Client.prototype, 'request').mockResolvedValue({ tools: [] });
      const cm = createManager({
        resolveDefaultTimeouts: () => ({ startupTimeoutMs: 120_000 }),
      });
      try {
        await cm.connectAll({ server: config });
        expect(connect).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ timeout: 120_000 }),
        );
        expect(request).toHaveBeenCalledWith(
          { method: 'tools/list' },
          expect.anything(),
          expect.objectContaining({ timeout: 120_000 }),
        );
      } finally {
        await cm.shutdown();
        connect.mockRestore();
        request.mockRestore();
      }
    },
  );

  it.each([
    ['stdio', stdioConfig()],
    ['http', { transport: 'http' as const, url: 'https://example.test/mcp' }],
    ['sse', { transport: 'sse' as const, url: 'https://example.test/sse' }],
  ])(
    'forwards per-server startupTimeoutMs above the SDK default over %s',
    async (_transport, config) => {
      const connect = vi.spyOn(Client.prototype, 'connect').mockResolvedValue();
      const request = vi.spyOn(Client.prototype, 'request').mockResolvedValue({ tools: [] });
      const cm = createManager({
        resolveDefaultTimeouts: () => ({ startupTimeoutMs: 120_000 }),
      });
      try {
        await cm.connectAll({
          server: { ...config, startupTimeoutMs: 180_000 },
        });
        expect(connect).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ timeout: 180_000 }),
        );
        expect(request).toHaveBeenCalledWith(
          { method: 'tools/list' },
          expect.anything(),
          expect.objectContaining({ timeout: 180_000 }),
        );
      } finally {
        await cm.shutdown();
        connect.mockRestore();
        request.mockRestore();
      }
    },
  );

  it('applies the resolved default tool timeout when the server entry omits toolTimeoutMs', async () => {
    const cm = createManager({
      resolveDefaultTimeouts: () => ({ toolTimeoutMs: 100 }),
    });
    try {
      await cm.connectAll({
        slowTool: {
          transport: 'stdio',
          command: process.execPath,
          args: [slowToolStdioFixture],
        },
      });
      const client = cm.resolved('slowTool')?.client;
      if (client === undefined) throw new Error('expected a connected client');
      await expect(client.callTool('slow_echo', { text: 'hi' })).rejects.toThrow(/timed out/i);
    } finally {
      await cm.shutdown();
    }
  }, 15000);

  it('lets a per-server toolTimeoutMs override the resolved default tool timeout', async () => {
    const cm = createManager({
      resolveDefaultTimeouts: () => ({ toolTimeoutMs: 100 }),
    });
    try {
      await cm.connectAll({
        slowTool: {
          transport: 'stdio',
          command: process.execPath,
          args: [slowToolStdioFixture],
          toolTimeoutMs: 10_000,
        },
      });
      const client = cm.resolved('slowTool')?.client;
      if (client === undefined) throw new Error('expected a connected client');
      const result = await client.callTool('slow_echo', { text: 'hi' });
      expect(result.content).toEqual([{ type: 'text', text: 'hi' }]);
    } finally {
      await cm.shutdown();
    }
  }, 20000);

  it('flips HTTP servers into needs-auth when the server returns 401 and no static token is set', async () => {
    const server: HttpServer = createHttpServer((_req, res) => {
      res.writeHead(401, {
        'content-type': 'application/json',
        'www-authenticate':
          'Bearer realm="mcp", resource_metadata="http://x/.well-known/oauth-protected-resource"',
      });
      res.end(JSON.stringify({ error: 'unauthorized' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as HttpAddress).port;
    const oauthService = new McpOAuthService({ store: createMemoryMcpOAuthStore() });
    const cm = createManager({ oauthService });
    try {
      await cm.connectAll({
        gated: {
          transport: 'http',
          url: `http://127.0.0.1:${port}/mcp`,
          startupTimeoutMs: 5_000,
        },
      });
      const entry = cm.get('gated');
      expect(entry?.status).toBe('needs-auth');
      expect(entry?.error).toContain('run /kiki-ops help me log in to MCP gated');
      expect(entry?.toolCount).toBe(0);
    } finally {
      await cm.shutdown();
      await closeServer(server);
    }
  }, 15000);

  it('marks an explicitly OAuth HTTP server as needs-auth when non-auth headers accompany a 401', async () => {
    const server: HttpServer = createHttpServer((_req, res) => {
      res.writeHead(401, {
        'content-type': 'application/json',
        'www-authenticate':
          'Bearer realm="mcp", resource_metadata="http://x/.well-known/oauth-protected-resource"',
      });
      res.end(JSON.stringify({ error: 'unauthorized' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as HttpAddress).port;
    const oauthService = new McpOAuthService({ store: createMemoryMcpOAuthStore() });
    const cm = createManager({ oauthService });
    try {
      await cm.connectAll({
        gated: {
          transport: 'http',
          url: `http://127.0.0.1:${port}/mcp`,
          headers: { 'X-Tenant': 'example' },
          auth: 'oauth',
          startupTimeoutMs: 5_000,
        },
      });
      const entry = cm.get('gated');
      expect(entry?.status).toBe('needs-auth');
      expect(entry?.error).toContain('run /kiki-ops help me log in to MCP gated');
      expect(entry?.toolCount).toBe(0);
    } finally {
      await cm.shutdown();
      await closeServer(server);
    }
  }, 15000);

  it('keeps a headers-only HTTP server failed (not needs-auth) on 401', async () => {
    const server: HttpServer = createHttpServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as HttpAddress).port;
    const oauthService = new McpOAuthService({ store: createMemoryMcpOAuthStore() });
    const cm = createManager({ oauthService });
    try {
      await cm.connectAll({
        keyed: {
          transport: 'http',
          url: `http://127.0.0.1:${port}/mcp`,
          headers: { Authorization: 'Bearer static-key' },
          startupTimeoutMs: 5_000,
        },
      });
      const entry = cm.get('keyed');
      expect(entry?.status).toBe('failed');
    } finally {
      await cm.shutdown();
      await closeServer(server);
    }
  }, 15000);

  it.each([
    ['http', 'authorization'],
    ['http', 'AUTHORIZATION'],
    ['sse', 'authorization'],
    ['sse', 'AUTHORIZATION'],
  ] as const)(
    'uses only the explicit %s %s header with cached OAuth tokens',
    async (transport, headerName) => {
      const server = await (transport === 'http' ? startInProcessHttpMcpServer : startInProcessSseMcpServer)({ authToken: 'new-token' });
      const oauthService = new McpOAuthService({ store: createMemoryMcpOAuthStore() });
      const provider = oauthService.getProvider('remote', server.url);
      await provider.saveTokens({ access_token: 'old-oauth', token_type: 'Bearer' });
      const captured = captureRemoteRequests(server.url);
      const cm = createManager({ oauthService });
      try {
        await cm.connect('remote', {
          transport,
          url: server.url,
          auth: 'oauth',
          headers: { [headerName]: 'Bearer new-token' },
          startupTimeoutMs: 5_000,
        });
        expect(cm.get('remote')?.status).toBe('connected');
        expect(captured.requests.map((request) => request.method)).toEqual(expect.arrayContaining(['GET', 'POST']));
        expect(captured.requests.every((request) => request.authorization === 'Bearer new-token')).toBe(true);
        expect(await provider.tokens()).toMatchObject({ access_token: 'old-oauth' });
      } finally {
        await cm.shutdown();
        captured.restore();
        await server.close();
      }
    },
    15000,
  );

  it.each(['http', 'sse'] as const)(
    'uses only the bearer env token over %s despite explicit headers and cached OAuth tokens',
    async (transport) => {
      const server = await (transport === 'http' ? startInProcessHttpMcpServer : startInProcessSseMcpServer)({ authToken: 'env-token' });
      const oauthService = new McpOAuthService({ store: createMemoryMcpOAuthStore() });
      await oauthService.getProvider('remote', server.url).saveTokens({ access_token: 'old-oauth', token_type: 'Bearer' });
      const captured = captureRemoteRequests(server.url);
      const cm = createManager({ oauthService, envLookup: () => 'env-token' });
      try {
        await cm.connect('remote', {
          transport,
          url: server.url,
          auth: 'oauth',
          headers: { AUTHORIZATION: 'Bearer header-token' },
          bearerTokenEnvVar: 'EXAMPLE_TOKEN',
          startupTimeoutMs: 5_000,
        });
        expect(cm.get('remote')?.status).toBe('connected');
        expect(captured.requests.map((request) => request.method)).toEqual(expect.arrayContaining(['GET', 'POST']));
        expect(captured.requests.every((request) => request.authorization === 'Bearer env-token')).toBe(true);
      } finally {
        await cm.shutdown();
        captured.restore();
        await server.close();
      }
    },
    15000,
  );

  it.each(['http', 'sse'] as const)(
    'keeps cached OAuth working over %s with non-auth headers',
    async (transport) => {
      const server = await (transport === 'http' ? startInProcessHttpMcpServer : startInProcessSseMcpServer)({ authToken: 'old-oauth' });
      const oauthService = new McpOAuthService({ store: createMemoryMcpOAuthStore() });
      await oauthService.getProvider('remote', server.url).saveTokens({ access_token: 'old-oauth', token_type: 'Bearer' });
      const captured = captureRemoteRequests(server.url);
      const cm = createManager({ oauthService });
      try {
        await cm.connect('remote', {
          transport,
          url: server.url,
          headers: { 'X-Tenant': 'example' },
          startupTimeoutMs: 5_000,
        });
        expect(cm.get('remote')?.status).toBe('connected');
        expect(captured.requests.map((request) => request.method)).toEqual(expect.arrayContaining(['GET', 'POST']));
        expect(captured.requests.every((request) => request.authorization === 'Bearer old-oauth')).toBe(true);
      } finally {
        await cm.shutdown();
        captured.restore();
        await server.close();
      }
    },
    15000,
  );

  it.each(['http', 'sse'] as const)(
    'fails closed over %s for an unset bearer env var even with a header and cached OAuth tokens',
    async (transport) => {
      const server = await (transport === 'http' ? startInProcessHttpMcpServer : startInProcessSseMcpServer)();
      const oauthService = new McpOAuthService({ store: createMemoryMcpOAuthStore() });
      await oauthService.getProvider('remote', server.url).saveTokens({ access_token: 'old-oauth', token_type: 'Bearer' });
      const captured = captureRemoteRequests(server.url);
      const cm = createManager({ oauthService, envLookup: () => undefined });
      try {
        await cm.connect('remote', {
          transport,
          url: server.url,
          auth: 'oauth',
          headers: { authorization: 'Bearer static-token' },
          bearerTokenEnvVar: 'MISSING_TOKEN',
        });
        expect(cm.get('remote')).toMatchObject({
          status: 'failed',
          error: expect.stringContaining('"MISSING_TOKEN" is not set or is empty'),
        });
        expect(captured.requests).toEqual([]);
      } finally {
        await cm.shutdown();
        captured.restore();
        await server.close();
      }
    },
    15000,
  );

  it.each(['http', 'sse'] as const)(
    'does not suggest OAuth after a static Authorization header gets 401 over %s',
    async (transport) => {
      const server: HttpServer = createHttpServer((_req, res) => {
        res.writeHead(401, { 'content-type': 'text/plain' }).end('unauthorized');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${(server.address() as HttpAddress).port}/mcp`;
      const oauthService = new McpOAuthService({ store: createMemoryMcpOAuthStore() });
      await oauthService.getProvider('remote', url).saveTokens({ access_token: 'old-oauth', token_type: 'Bearer' });
      const captured = captureRemoteRequests(url);
      const cm = createManager({ oauthService });
      try {
        await cm.connect('remote', {
          transport,
          url,
          auth: 'oauth',
          headers: { authorization: 'Bearer wrong-token' },
          startupTimeoutMs: 5_000,
        });
        expect(cm.get('remote')?.status).toBe('failed');
        expect(captured.requests.length).toBeGreaterThan(0);
        expect(captured.requests.every((request) => request.authorization === 'Bearer wrong-token')).toBe(true);
      } finally {
        await cm.shutdown();
        captured.restore();
        await closeServer(server);
      }
    },
    15000,
  );

  it('flips SSE servers into needs-auth when the server returns 401 and no static token is set', async () => {
    const server: HttpServer = createHttpServer((_req, res) => {
      res.writeHead(401, {
        'content-type': 'text/plain',
        'www-authenticate':
          'Bearer realm="mcp", resource_metadata="http://x/.well-known/oauth-protected-resource"',
      });
      res.end('unauthorized');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as HttpAddress).port;
    const oauthService = new McpOAuthService({ store: createMemoryMcpOAuthStore() });
    const cm = createManager({ oauthService });
    try {
      await cm.connectAll({
        legacy: {
          transport: 'sse',
          url: `http://127.0.0.1:${port}/sse`,
          startupTimeoutMs: 5_000,
        },
      });
      const entry = cm.get('legacy');
      expect(entry?.transport).toBe('sse');
      expect(entry?.status).toBe('needs-auth');
      expect(entry?.error).toContain('run /kiki-ops help me log in to MCP legacy');
      expect(entry?.toolCount).toBe(0);
    } finally {
      await cm.shutdown();
      await closeServer(server);
    }
  }, 15000);

  it('flips cached OAuth credentials that require reauth into needs-auth', async () => {
    const server: HttpServer = createHttpServer((req, res) => {
      if (req.url === '/token') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      }
      res.writeHead(401, {
        'content-type': 'application/json',
        'www-authenticate': 'Bearer realm="mcp"',
      });
      res.end(JSON.stringify({ error: 'unauthorized' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as HttpAddress).port;
    const serverUrl = `http://127.0.0.1:${port}/mcp`;
    const authServerUrl = `http://127.0.0.1:${port}`;
    const oauthService = new McpOAuthService({ store: createMemoryMcpOAuthStore() });
    const provider = oauthService.getProvider('notion', serverUrl);
    await provider.saveDiscoveryState({
      authorizationServerUrl: authServerUrl,
      authorizationServerMetadata: {
        issuer: authServerUrl,
        authorization_endpoint: `${authServerUrl}/authorize`,
        token_endpoint: `${authServerUrl}/token`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'],
      },
    });
    await provider.saveClientInformation({
      client_id: 'cached-client',
      redirect_uris: ['http://127.0.0.1:45678/callback'],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    } satisfies OAuthClientInformationFull);
    await provider.saveTokens({
      access_token: 'stale-access-token',
      refresh_token: 'stale-refresh-token',
      token_type: 'Bearer',
    } satisfies OAuthTokens);

    const cm = createManager({ oauthService });
    try {
      await cm.connectAll({
        notion: {
          transport: 'http',
          url: serverUrl,
          startupTimeoutMs: 5_000,
        },
      });
      const entry = cm.get('notion');
      expect(entry).toMatchObject({
        status: 'needs-auth',
        error: expect.stringContaining('run /kiki-ops help me log in to MCP notion'),
      });
      expect(entry?.error).not.toContain('redirectUrl must be set');
    } finally {
      await cm.shutdown();
      await closeServer(server);
    }
  }, 15000);

  it('marks HTTP 401 as failed when no OAuth service is configured', async () => {
    const server: HttpServer = createHttpServer((_req, res) => {
      res.writeHead(401).end('nope');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as HttpAddress).port;
    const cm = createManager();
    try {
      await cm.connectAll({
        gated: {
          transport: 'http',
          url: `http://127.0.0.1:${port}/mcp`,
          startupTimeoutMs: 5_000,
        },
      });
      expect(cm.get('gated')?.status).toBe('failed');
    } finally {
      await cm.shutdown();
      await closeServer(server);
    }
  }, 15000);

  it('flips connected stdio servers to failed when the child exits unexpectedly', async () => {
    const cm = createManager();
    const seen: Array<{ name: string; status: McpServerEntry['status'] }> = [];
    cm.onStatusChange((e) => seen.push({ name: e.name, status: e.status }));
    try {
      await cm.connectAll({
        crashy: {
          transport: 'stdio',
          command: process.execPath,
          args: [crashAfterConnectFixture],
          env: { KIKI_TEST_MCP_EXIT_AFTER_MS: '500', KIKI_TEST_MCP_STDERR: 'fatal: out of memory' },
          startupTimeoutMs: 4_000,
        },
      });
      expect(cm.get('crashy')?.status).toBe('connected');

      for (let i = 0; i < 100; i++) {
        if (cm.get('crashy')?.status === 'failed') break;
        await sleep(50);
      }
      const entry = cm.get('crashy');
      expect(entry?.status).toBe('failed');
      expect(entry?.toolCount).toBe(0);
      expect(entry?.error?.toLowerCase()).toContain('closed');
      expect(entry?.error).toContain('fatal: out of memory');
      expect(seen.filter((s) => s.name === 'crashy').map((s) => s.status)).toEqual([
        'pending',
        'connected',
        'failed',
      ]);
    } finally {
      await cm.shutdown();
    }
  }, 10000);

  it('includes captured stderr in the error when stdio connect fails before handshake', async () => {
    const cm = createManager();
    try {
      await cm.connectAll({
        nope: {
          transport: 'stdio',
          command: process.execPath,
          args: [stderrThenExitFixture],
          env: { KIKI_TEST_MCP_STDERR: 'fatal: missing API token KIMI_X' },
          startupTimeoutMs: 4_000,
        },
      });
      const entry = cm.get('nope');
      expect(entry?.status).toBe('failed');
      expect(entry?.error).toContain('fatal: missing API token KIMI_X');
    } finally {
      await cm.shutdown();
    }
  }, 10000);

  it('does not flip to failed when the manager intentionally closes the client', async () => {
    const cm = createManager();
    const seen: Array<{ name: string; status: McpServerEntry['status'] }> = [];
    cm.onStatusChange((e) => seen.push({ name: e.name, status: e.status }));
    try {
      await cm.connectAll({ alpha: stdioConfig() });
      expect(cm.get('alpha')?.status).toBe('connected');
      await cm.shutdown();
      await sleep(100);
      expect(seen.filter((s) => s.name === 'alpha').map((s) => s.status)).toEqual([
        'pending',
        'connected',
      ]);
    } finally {
      await cm.shutdown();
    }
  }, 10000);

  it('flips connected HTTP servers to failed when the SDK reports a terminal transport error', async () => {
    const mcpServer = new McpServer({ name: 'cm-terminal', version: '0.0.1' });
    mcpServer.registerTool(
      'echo',
      { description: 'Echoes text', inputSchema: { text: z.string() } },
      ({ text }) => ({ content: [{ type: 'text', text }] }),
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
    });
    await mcpServer.connect(transport);
    const httpServer = createHttpServer((req, res) => {
      void transport.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = (httpServer.address() as HttpAddress).port;

    const cm = createManager();
    const seen: Array<{ name: string; status: McpServerEntry['status'] }> = [];
    cm.onStatusChange((e) => seen.push({ name: e.name, status: e.status }));
    try {
      await cm.connectAll({
        remote: {
          transport: 'http',
          url: `http://127.0.0.1:${port}/mcp`,
          startupTimeoutMs: 5_000,
        },
      });
      expect(cm.get('remote')?.status).toBe('connected');

      const internalClient = (cm as unknown as {
        entries: Map<string, { client?: { client: { onerror?: (e: Error) => void } } }>;
      }).entries.get('remote')?.client?.client;
      internalClient?.onerror?.(new Error('Maximum reconnection attempts (3) exceeded.'));

      for (let i = 0; i < 50; i++) {
        if (cm.get('remote')?.status === 'failed') break;
        await sleep(25);
      }
      const entry = cm.get('remote');
      expect(entry?.status).toBe('failed');
      expect(entry?.toolCount).toBe(0);
      expect(entry?.error).toContain('Maximum reconnection attempts');
      expect(seen.filter((s) => s.name === 'remote').map((s) => s.status)).toEqual([
        'pending',
        'connected',
        'failed',
      ]);
    } finally {
      await cm.shutdown();
      await closeServer(httpServer);
    }
  }, 15000);

  it('marks runtime 401 needs-auth, clears only the rejected grant, and ignores application errors', async () => {
    const server = await startAnonymousDiscoveryHttpMcpServer();
    const oauthService = new McpOAuthService({ store: createMemoryMcpOAuthStore() });
    const cm = createManager({ oauthService });
    const seen: McpServerEntry['status'][] = [];
    cm.onStatusChange((entry) => seen.push(entry.status));
    try {
      await cm.connectAll({ example: { transport: 'http', url: server.url, startupTimeoutMs: 5_000 } });
      const client = cm.resolved('example')?.client;
      if (client === undefined) throw new Error('expected anonymous discovery');
      const rejected = {
        access_token: 'revoked-example-token', token_type: 'Bearer', obtained_at: Date.now() - 60_000,
      };
      await oauthService.getProvider('example', server.url).saveTokens(rejected);
      const applicationError = new McpError(ErrorCode.InvalidRequest, 'Unauthorized to edit this project');
      await expect(cm.markNeedsAuth('example', applicationError, client)).resolves.toBe(false);
      expect(cm.get('example')?.status).toBe('connected');
      expect(await oauthService.hasTokens('example', server.url)).toBe(true);
      const error = await client.callTool('echo', { text: 'example' }).catch((error: unknown) => error);
      await expect(cm.markNeedsAuth('example', error, client)).resolves.toBe(true);
      expect(cm.get('example')).toMatchObject({ status: 'needs-auth', toolCount: 0 });
      expect(cm.resolved('example')).toBeUndefined();
      expect(await oauthService.hasTokens('example', server.url)).toBe(false);
      await expect(cm.markNeedsAuth('example', error, client)).resolves.toBe(true);
      expect(seen).toEqual(['pending', 'connected', 'needs-auth']);
    } finally {
      await cm.shutdown();
      await oauthService.dispose();
      await server.close();
    }
  }, 15000);

  it('ignores stale clients, concurrent grants, and explicit bearer authorization during runtime 401', async () => {
    const oldServer = await startInProcessHttpMcpServer();
    const server = await startInProcessHttpMcpServer();
    const staticServer = await startInProcessHttpMcpServer();
    const oauthService = new McpOAuthService({ store: createMemoryMcpOAuthStore() });
    const cm = createManager({ oauthService });
    const error = new Error('HTTP 401 Unauthorized');
    try {
      await cm.connectAll({ example: { transport: 'http', url: oldServer.url } });
      const staleClient = cm.resolved('example')?.client;
      await cm.connect('example', { transport: 'http', url: server.url });
      const client = cm.resolved('example')?.client;
      if (client === undefined) throw new Error('expected connected client');
      await expect(cm.markNeedsAuth('example', error, staleClient)).resolves.toBe(false);
      const concurrentGrant = {
        access_token: 'new-example-token', token_type: 'Bearer', obtained_at: Date.now(),
      };
      await oauthService.getProvider('example', server.url).saveTokens(concurrentGrant);
      await expect(cm.markNeedsAuth('example', error, client)).resolves.toBe(false);
      expect(await oauthService.hasTokens('example', server.url)).toBe(true);
      await cm.connect('static', { transport: 'http', url: staticServer.url, auth: 'oauth', headers: { Authorization: 'Bearer example' } });
      await expect(cm.markNeedsAuth('static', error, cm.resolved('static')?.client)).resolves.toBe(false);
      expect(cm.get('static')?.status).toBe('connected');
    } finally {
      await cm.shutdown();
      await oauthService.dispose();
      await Promise.all([oldServer.close(), server.close(), staticServer.close()]);
    }
  }, 15000);

  it('marks HTTP 401 as failed when the user pinned static headers', async () => {
    const server: HttpServer = createHttpServer((_req, res) => {
      res.writeHead(401).end('nope');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as HttpAddress).port;
    const oauthService = new McpOAuthService({ store: createMemoryMcpOAuthStore() });
    const cm = createManager({ oauthService });
    try {
      await cm.connectAll({
        keyed: {
          transport: 'http',
          url: `http://127.0.0.1:${port}/mcp`,
          headers: { 'X-API-Key': 'wrong' },
          startupTimeoutMs: 5_000,
        },
      });
      expect(cm.get('keyed')?.status).toBe('failed');
    } finally {
      await cm.shutdown();
      await closeServer(server);
    }
  }, 15000);
});
