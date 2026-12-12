import { mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { join } from 'pathe';
import { afterEach, describe, expect, it } from 'vitest';

import { ErrorCodes, Error2 } from '#/errors';
import {
  loadMcpServers,
  loadMcpServersDetailed,
  resolveMcpJsonPaths,
} from '#/app/mcpConfig/configLoader';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';

const fs = new HostFileSystem();

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kimi-mcp-loader-'));
  tempDirs.push(dir);
  return dir;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(value), 'utf-8');
}

describe('resolveMcpJsonPaths', () => {
  it('returns the canonical user, project-root, and project-local paths', async () => {
    const repoRoot = makeTempDir();
    const cwd = join(repoRoot, 'packages', 'agent-core');
    await mkdir(join(repoRoot, '.git'), { recursive: true });
    await mkdir(cwd, { recursive: true });

    const paths = await resolveMcpJsonPaths({ fs, cwd, homeDir: '/home/user/.kiki' });

    expect(paths.user).toBe(join(resolve('/home/user/.kiki'), 'mcp.json'));
    expect(paths.projectRoot).toBe(join(repoRoot, '.mcp.json'));
    expect(paths.project).toBe(join(cwd, '.kiki', 'mcp.json'));
  });
});

describe('loadMcpServers', () => {
  it('returns an empty map when no files exist', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    const servers = await loadMcpServers({ fs, cwd, homeDir: home });
    expect(servers).toEqual({});
  });

  it('treats empty JSON files as empty maps', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeFile(join(home, 'mcp.json'), '   \n');
    const servers = await loadMcpServers({ fs, cwd, homeDir: home });
    expect(servers).toEqual({});
  });

  it('rejects a null mcpServers field', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(home, 'mcp.json'), { mcpServers: null });

    await expect(loadMcpServers({ fs, cwd, homeDir: home })).rejects.toMatchObject({
      code: ErrorCodes.CONFIG_INVALID,
    });
  });

  it('merges project-local mcp.json with user-global, project overriding on conflict', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();

    await writeJson(join(home, 'mcp.json'), {
      mcpServers: {
        shared: { transport: 'stdio', command: 'shared-user' },
        userOnly: { transport: 'stdio', command: 'user-only' },
      },
    });
    await writeJson(join(cwd, '.kiki', 'mcp.json'), {
      mcpServers: {
        shared: { transport: 'stdio', command: 'shared-project' },
        local: { transport: 'http', url: 'http://localhost:8080/mcp' },
      },
    });

    const servers = await loadMcpServers({ fs, cwd, homeDir: home });

    expect(Object.keys(servers).toSorted()).toEqual(['local', 'shared', 'userOnly']);
    expect(servers['shared']).toEqual({
      transport: 'stdio',
      command: 'shared-project',
    });
    expect(servers['userOnly']).toEqual({
      transport: 'stdio',
      command: 'user-only',
    });
    expect(servers['local']).toEqual({
      transport: 'http',
      url: 'http://localhost:8080/mcp',
    });
  });

  it('loads only the user file when includeProject is false (untrusted workspace)', async () => {
    const home = makeTempDir();
    const repoRoot = makeTempDir();
    const cwd = join(repoRoot, 'packages', 'agent-core');
    await mkdir(join(repoRoot, '.git'), { recursive: true });
    await mkdir(cwd, { recursive: true });

    await writeJson(join(home, 'mcp.json'), {
      mcpServers: {
        shared: { transport: 'stdio', command: 'shared-user' },
        userOnly: { transport: 'stdio', command: 'user-only' },
      },
    });
    await writeJson(join(repoRoot, '.mcp.json'), {
      mcpServers: {
        shared: { transport: 'stdio', command: 'shared-root' },
        rootOnly: { command: 'root-only' },
      },
    });
    await writeJson(join(cwd, '.kiki', 'mcp.json'), {
      mcpServers: {
        shared: { transport: 'stdio', command: 'shared-project' },
        projectOnly: { transport: 'http', url: 'https://mcp.example.com' },
      },
    });

    const servers = await loadMcpServers({ fs, cwd, homeDir: home, includeProject: false });

    expect(Object.keys(servers).toSorted()).toEqual(['shared', 'userOnly']);
    expect(servers['shared']).toEqual({
      transport: 'stdio',
      command: 'shared-user',
    });
  });

  it('loads root .mcp.json from the repo root and lets project-local override it', async () => {
    const home = makeTempDir();
    const repoRoot = makeTempDir();
    const cwd = join(repoRoot, 'packages', 'agent-core');
    await mkdir(join(repoRoot, '.git'), { recursive: true });
    await mkdir(cwd, { recursive: true });

    await writeJson(join(home, 'mcp.json'), {
      mcpServers: {
        shared: { transport: 'stdio', command: 'shared-user' },
        userOnly: { transport: 'stdio', command: 'user-only' },
      },
    });
    await writeJson(join(repoRoot, '.mcp.json'), {
      mcpServers: {
        shared: { transport: 'stdio', command: 'shared-root' },
        rootOnly: { command: 'root-only' },
      },
    });
    await writeJson(join(cwd, '.kiki', 'mcp.json'), {
      mcpServers: {
        shared: { transport: 'stdio', command: 'shared-project' },
        projectOnly: { transport: 'http', url: 'https://mcp.example.com' },
      },
    });

    const servers = await loadMcpServers({ fs, cwd, homeDir: home });

    expect(Object.keys(servers).toSorted()).toEqual([
      'projectOnly',
      'rootOnly',
      'shared',
      'userOnly',
    ]);
    expect(servers['shared']).toEqual({
      transport: 'stdio',
      command: 'shared-project',
    });
    expect(servers['rootOnly']).toEqual({ transport: 'stdio', command: 'root-only', cwd: repoRoot });
    expect(servers['userOnly']).toEqual({ transport: 'stdio', command: 'user-only' });
    expect(servers['projectOnly']).toEqual({ transport: 'http', url: 'https://mcp.example.com' });
  });

  it('resolves project-root stdio cwd relative to the root .mcp.json directory', async () => {
    const home = makeTempDir();
    const repoRoot = makeTempDir();
    const cwd = join(repoRoot, 'packages', 'agent-core');
    await mkdir(join(repoRoot, '.git'), { recursive: true });
    await mkdir(cwd, { recursive: true });

    await writeJson(join(repoRoot, '.mcp.json'), {
      mcpServers: {
        implicitRoot: { command: './bin/mcp-server' },
        explicitDot: { command: './bin/mcp-server', cwd: '.' },
        nested: { command: 'node', cwd: 'tools/mcp' },
        absolute: { command: 'node', cwd: '/tmp/mcp-workdir' },
        remote: { url: 'https://mcp.example.com' },
      },
    });

    const servers = await loadMcpServers({ fs, cwd, homeDir: home });

    expect(servers['implicitRoot']).toEqual({
      transport: 'stdio',
      command: './bin/mcp-server',
      cwd: repoRoot,
    });
    expect(servers['explicitDot']).toEqual({
      transport: 'stdio',
      command: './bin/mcp-server',
      cwd: repoRoot,
    });
    expect(servers['nested']).toEqual({
      transport: 'stdio',
      command: 'node',
      cwd: join(repoRoot, 'tools', 'mcp'),
    });
    const driveOfRoot = /^[A-Za-z]:/.exec(repoRoot)?.[0] ?? '';
    expect(servers['absolute']).toEqual({
      transport: 'stdio',
      command: 'node',
      cwd: `${driveOfRoot}/tmp/mcp-workdir`,
    });
    expect(servers['remote']).toEqual({
      transport: 'http',
      url: 'https://mcp.example.com',
    });
  });

  it('keeps Windows drive-letter and UNC stdio cwd values resolved on any host', async () => {
    const home = makeTempDir();
    const repoRoot = makeTempDir();
    const cwd = join(repoRoot, 'packages', 'agent-core');
    await mkdir(join(repoRoot, '.git'), { recursive: true });
    await mkdir(cwd, { recursive: true });

    await writeJson(join(repoRoot, '.mcp.json'), {
      mcpServers: {
        drive: { command: 'node', cwd: 'C:/tools' },
        driveBackslash: { command: 'node', cwd: 'C:\\tools\\bin' },
        unc: { command: 'node', cwd: '//server/share/tools' },
      },
    });

    const servers = await loadMcpServers({ fs, cwd, homeDir: home });

    expect(servers['drive']).toMatchObject({ cwd: 'C:/tools' });
    expect(servers['driveBackslash']).toMatchObject({ cwd: 'C:/tools/bin' });
    expect(servers['unc']).toMatchObject({ cwd: '//server/share/tools' });
  });

  it('throws Error2(config.invalid) on invalid JSON', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeFile(join(home, 'mcp.json'), '{not json}', 'utf-8');
    await expect(loadMcpServers({ fs, cwd, homeDir: home })).rejects.toBeInstanceOf(Error2);
    await expect(loadMcpServers({ fs, cwd, homeDir: home })).rejects.toMatchObject({
      code: ErrorCodes.CONFIG_INVALID,
    });
  });

  it('throws Error2(config.invalid) on schema violation with unknown transport', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(home, 'mcp.json'), {
      mcpServers: { bad: { transport: 'websocket', url: 'https://x.example.com' } },
    });
    await expect(loadMcpServers({ fs, cwd, homeDir: home })).rejects.toMatchObject({
      code: ErrorCodes.CONFIG_INVALID,
    });
  });

  it('throws Error2(config.invalid) on schema violation with missing required field', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(home, 'mcp.json'), {
      mcpServers: { bad: { transport: 'stdio' } },
    });
    await expect(loadMcpServers({ fs, cwd, homeDir: home })).rejects.toMatchObject({
      code: ErrorCodes.CONFIG_INVALID,
    });
  });

  it('throws Error2(config.invalid) when an MCP timeout exceeds the Node.js timer limit', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(home, 'mcp.json'), {
      mcpServers: {
        bad: {
          transport: 'stdio',
          command: 'node',
          startupTimeoutMs: 2_147_483_648,
          toolTimeoutMs: 2_147_483_648,
        },
      },
    });
    await expect(loadMcpServers({ fs, cwd, homeDir: home })).rejects.toMatchObject({
      code: ErrorCodes.CONFIG_INVALID,
    });
  });

  it('loads MCP timeouts at the Node.js timer upper boundary', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(home, 'mcp.json'), {
      mcpServers: {
        boundary: {
          transport: 'stdio',
          command: 'node',
          startupTimeoutMs: 2_147_483_647,
          toolTimeoutMs: 2_147_483_647,
        },
      },
    });
    await expect(loadMcpServers({ fs, cwd, homeDir: home })).resolves.toEqual({
      boundary: {
        transport: 'stdio',
        command: 'node',
        startupTimeoutMs: 2_147_483_647,
        toolTimeoutMs: 2_147_483_647,
      },
    });
  });

  it('infers transport=stdio when an entry omits transport but has command', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(home, 'mcp.json'), {
      mcpServers: {
        gh: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
      },
    });
    const servers = await loadMcpServers({ fs, cwd, homeDir: home });
    expect(servers['gh']).toEqual({
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
    });
  });

  it('infers transport=http when an entry omits transport but has url', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(home, 'mcp.json'), {
      mcpServers: {
        remote: { url: 'https://mcp.example.com/sse' },
      },
    });
    const servers = await loadMcpServers({ fs, cwd, homeDir: home });
    expect(servers['remote']).toEqual({
      transport: 'http',
      url: 'https://mcp.example.com/sse',
    });
  });

  it('loads explicit SSE server config', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(home, 'mcp.json'), {
      mcpServers: {
        legacy: {
          transport: 'sse',
          url: 'https://mcp.example.com/sse',
          headers: { 'X-Tenant': 'kimi' },
          bearerTokenEnvVar: 'LEGACY_MCP_TOKEN',
        },
      },
    });
    const servers = await loadMcpServers({ fs, cwd, homeDir: home });
    expect(servers['legacy']).toEqual({
      transport: 'sse',
      url: 'https://mcp.example.com/sse',
      headers: { 'X-Tenant': 'kimi' },
      bearerTokenEnvVar: 'LEGACY_MCP_TOKEN',
    });
  });

  it('honors KIKI_HOME env var when homeDir is not supplied', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(home, 'mcp.json'), {
      mcpServers: { from_env: { transport: 'stdio', command: 'env-cmd' } },
    });
    const saved = process.env['KIKI_HOME'];
    process.env['KIKI_HOME'] = home;
    try {
      const servers = await loadMcpServers({ fs, cwd });
      expect(servers['from_env']).toEqual({ transport: 'stdio', command: 'env-cmd' });
    } finally {
      if (saved === undefined) delete process.env['KIKI_HOME'];
      else process.env['KIKI_HOME'] = saved;
    }
  });
});

describe('loadMcpServers space inheritance', () => {
  it('exposes the base home layer under the space home layer', async () => {
    const baseHome = makeTempDir();
    const home = makeTempDir();
    const cwd = makeTempDir();

    await writeJson(join(baseHome, 'mcp.json'), {
      mcpServers: {
        shared: { transport: 'stdio', command: 'shared-base' },
        baseOnly: { transport: 'stdio', command: 'base-only' },
      },
    });
    await writeJson(join(home, 'mcp.json'), {
      mcpServers: {
        shared: { transport: 'stdio', command: 'shared-space' },
        spaceOnly: { transport: 'stdio', command: 'space-only' },
      },
    });

    const servers = await loadMcpServers({ fs, cwd, homeDir: home, baseHomeDir: baseHome });

    expect(Object.keys(servers).toSorted()).toEqual(['baseOnly', 'shared', 'spaceOnly']);
    expect(servers['shared']).toEqual({ transport: 'stdio', command: 'shared-space' });
    expect(servers['baseOnly']).toEqual({ transport: 'stdio', command: 'base-only' });
  });

  it('keeps the base layer below project layers', async () => {
    const baseHome = makeTempDir();
    const home = makeTempDir();
    const cwd = makeTempDir();

    await writeJson(join(baseHome, 'mcp.json'), {
      mcpServers: { shared: { transport: 'stdio', command: 'shared-base' } },
    });
    await writeJson(join(cwd, '.kiki', 'mcp.json'), {
      mcpServers: { shared: { transport: 'stdio', command: 'shared-project' } },
    });

    const servers = await loadMcpServers({ fs, cwd, homeDir: home, baseHomeDir: baseHome });

    expect(servers['shared']).toEqual({ transport: 'stdio', command: 'shared-project' });
  });

  it('includes the base layer when includeProject is false', async () => {
    const baseHome = makeTempDir();
    const home = makeTempDir();
    const cwd = makeTempDir();

    await writeJson(join(baseHome, 'mcp.json'), {
      mcpServers: { baseOnly: { transport: 'stdio', command: 'base-only' } },
    });
    await writeJson(join(cwd, '.kiki', 'mcp.json'), {
      mcpServers: { projectOnly: { transport: 'http', url: 'https://mcp.example.com' } },
    });

    const servers = await loadMcpServers({
      fs,
      cwd,
      homeDir: home,
      baseHomeDir: baseHome,
      includeProject: false,
    });

    expect(Object.keys(servers)).toEqual(['baseOnly']);
  });

  it('resolves the base mcp.json path and records it as the entry origin', async () => {
    const baseHome = makeTempDir();
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(baseHome, 'mcp.json'), {
      mcpServers: { baseOnly: { transport: 'stdio', command: 'base-only' } },
    });

    const paths = await resolveMcpJsonPaths({ fs, cwd, homeDir: home, baseHomeDir: baseHome });
    expect(paths.base).toBe(join(resolve(baseHome), 'mcp.json'));

    const detailed = await loadMcpServersDetailed({ fs, cwd, homeDir: home, baseHomeDir: baseHome });
    expect(detailed.origins['baseOnly']).toBe(join(resolve(baseHome), 'mcp.json'));
  });
});

describe('cross-harness MCP entry normalization', () => {
  it('maps a string type field onto transport for stdio, http, and sse spellings', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(home, 'mcp.json'), {
      mcpServers: {
        local: { type: 'stdio', command: 'serve-cmd' },
        streamable: { type: 'streamable-http', url: 'https://mcp.example.com/mcp' },
        legacy: { type: 'sse', url: 'https://mcp.example.com/sse' },
      },
    });

    const servers = await loadMcpServers({ fs, cwd, homeDir: home });

    expect(servers['local']).toEqual({ transport: 'stdio', command: 'serve-cmd' });
    expect(servers['streamable']).toEqual({ transport: 'http', url: 'https://mcp.example.com/mcp' });
    expect(servers['legacy']).toEqual({ transport: 'sse', url: 'https://mcp.example.com/sse' });
  });

  it('keeps an explicit transport authoritative over type', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(home, 'mcp.json'), {
      mcpServers: {
        pinned: { transport: 'sse', type: 'http', url: 'https://mcp.example.com/sse' },
      },
    });

    const servers = await loadMcpServers({ fs, cwd, homeDir: home });

    expect(servers['pinned']).toEqual({ transport: 'sse', url: 'https://mcp.example.com/sse' });
  });

  it('rejects an unknown type spelling explicitly instead of guessing', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(home, 'mcp.json'), {
      mcpServers: { bad: { type: 'websocket', url: 'wss://mcp.example.com/ws' } },
    });

    await expect(loadMcpServers({ fs, cwd, homeDir: home })).rejects.toMatchObject({
      code: ErrorCodes.CONFIG_INVALID,
    });
  });

  it('strips foreign harness keys instead of rejecting the entry', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(home, 'mcp.json'), {
      mcpServers: {
        foreign: {
          type: 'stdio',
          command: 'serve-cmd',
          alwaysAllow: ['read'],
          autoApprove: true,
          timeout: 30,
          inputs: [],
        },
      },
    });

    const servers = await loadMcpServers({ fs, cwd, homeDir: home });

    expect(servers['foreign']).toEqual({ transport: 'stdio', command: 'serve-cmd' });
  });

  it('maps a boolean disabled flag onto enabled when enabled is absent', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(home, 'mcp.json'), {
      mcpServers: {
        off: { command: 'off-cmd', disabled: true },
        on: { command: 'on-cmd', disabled: false },
        explicit: { command: 'explicit-cmd', disabled: true, enabled: true },
      },
    });

    const servers = await loadMcpServers({ fs, cwd, homeDir: home });

    expect(servers['off']).toEqual({ transport: 'stdio', command: 'off-cmd', enabled: false });
    expect(servers['on']).toEqual({ transport: 'stdio', command: 'on-cmd', enabled: true });
    expect(servers['explicit']).toEqual({ transport: 'stdio', command: 'explicit-cmd', enabled: true });
  });
});

describe('loadMcpServers tolerant mode', () => {
  it('skips invalid entries per file while keeping valid ones and reports warnings', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(home, 'mcp.json'), {
      mcpServers: {
        good: { command: 'good-cmd' },
        bad: { transport: 'stdio' },
      },
    });

    const detailed = await loadMcpServersDetailed({ fs, cwd, homeDir: home, tolerant: true });

    expect(detailed.servers).toEqual({ good: { transport: 'stdio', command: 'good-cmd' } });
    expect(detailed.warnings.some((warning) => warning.includes('bad'))).toBe(true);
  });

  it('degrades an unreadable JSON file to an empty layer without losing other layers', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeFile(join(home, 'mcp.json'), '{not json}', 'utf-8');
    await writeJson(join(cwd, '.kiki', 'mcp.json'), {
      mcpServers: { project: { command: 'project-cmd' } },
    });

    const detailed = await loadMcpServersDetailed({ fs, cwd, homeDir: home, tolerant: true });

    expect(detailed.servers).toEqual({ project: { transport: 'stdio', command: 'project-cmd' } });
    expect(detailed.warnings.some((warning) => warning.includes('mcp.json'))).toBe(true);
  });

  it('keeps rejecting invalid input by default when tolerant is omitted', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(home, 'mcp.json'), {
      mcpServers: {
        good: { command: 'good-cmd' },
        bad: { transport: 'stdio' },
      },
    });

    await expect(loadMcpServers({ fs, cwd, homeDir: home })).rejects.toMatchObject({
      code: ErrorCodes.CONFIG_INVALID,
    });
  });

  it('returns empty warnings in strict mode', async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    await writeJson(join(home, 'mcp.json'), {
      mcpServers: { good: { command: 'good-cmd' } },
    });

    const detailed = await loadMcpServersDetailed({ fs, cwd, homeDir: home });

    expect(detailed.warnings).toEqual([]);
  });
});
