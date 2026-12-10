import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspectWorkspaceTrustSources } from '@kiki/node-sdk';
import { Text, TuiMainScreen } from '@kiki/pi-tui';
import { VirtualTerminal } from '@kiki/pi-tui/testing';

import {
  canonicalWorkspaceRoot,
  gatedMcpServers,
  isWorkspaceTrusted,
  runWorkspaceTrustGate,
  trustWorkspace,
  workspaceTrustKey,
} from '#/tui/daemon/workspace-trust';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe('daemon workspace trust', () => {
  it.each([[120, 36], [52, 22]])('removes the trust prompt without erasing shell history at %sx%s', async (columns, rows) => {
    const homeDir = await mkdtemp(join(tmpdir(), 'tui-trust-screen-'));
    const workDir = await mkdtemp(join(tmpdir(), 'tui-work-'));
    tempDirs.push(homeDir, workDir);
    const terminal = new VirtualTerminal(columns!, rows!);
    terminal.write('Existing shell output\r\n');
    const writes = vi.spyOn(terminal, 'write');
    const choice = runWorkspaceTrustGate({ homeDir, workDir, terminal });
    await vi.waitFor(async () => {
      await terminal.flush();
      expect(terminal.getScrollBuffer().join('\n')).toContain('Trust this folder?');
    });
    terminal.sendInput('\r');
    await expect(choice).resolves.toBe(true);
    const session = new TuiMainScreen(terminal);
    session.addChild(new Text('Ready for your message', 0, 0));
    session.start();
    await vi.waitFor(async () => {
      await terminal.flush();
      expect(terminal.getScrollBuffer().join('\n')).toContain('Ready for your message');
    });
    const screen = terminal.getScrollBuffer().join('\n');
    expect(screen).toContain('Existing shell output');
    expect(screen).not.toContain('Trust this folder');
    expect(writes.mock.calls.some(([data]) => data.includes('\x1B[3J'))).toBe(false);
    session.stop();
  });

  it('restores the shell on rejection without remembering trust', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'tui-trust-reject-'));
    tempDirs.push(homeDir);
    const terminal = new VirtualTerminal(80, 24);
    terminal.write('Shell before Kiki\r\n');
    const choice = runWorkspaceTrustGate({ homeDir, workDir: homeDir, terminal });
    await vi.waitFor(async () => {
      await terminal.flush();
      expect(terminal.getScrollBuffer().join('\n')).toContain('Trust this folder?');
    });
    terminal.sendInput('\x1B');
    await expect(choice).resolves.toBe(false);
    await terminal.flush();
    expect(terminal.getScrollBuffer().join('\n')).toContain('Shell before Kiki');
    expect(terminal.getScrollBuffer().join('\n')).not.toContain('Trust this folder');
    await expect(isWorkspaceTrusted(homeDir, homeDir)).resolves.toBe(false);
  });
  it('uses the engine-compatible canonical key for Windows workspace roots', () => {
    const canonical = canonicalWorkspaceRoot('C:\\Repo\\Project\\');
    expect(canonical).toBe('c:/repo/project');
    expect(workspaceTrustKey(canonical)).toMatch(/^wd_project_[0-9a-f]{12}$/u);
  });

  it('persists trust under the daemon home before startup', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'tui-trust-'));
    tempDirs.push(homeDir);

    await expect(isWorkspaceTrusted(homeDir, 'C:\\Repo\\Project')).resolves.toBe(false);
    await trustWorkspace(homeDir, 'C:\\Repo\\Project');
    await expect(isWorkspaceTrusted(homeDir, 'c:/repo/project/')).resolves.toBe(true);

    const key = workspaceTrustKey('c:/repo/project');
    await writeFile(join(homeDir, 'workspace-trust', key), JSON.stringify({
      root: 'C:\\Repo\\Project', trustedAt: Date.now(),
    }));
    await expect(isWorkspaceTrusted(homeDir, 'c:/repo/project/')).resolves.toBe(true);
    await writeFile(join(homeDir, 'workspace-trust', key), JSON.stringify({
      root: 'c:/other/project', trustedAt: Date.now(),
    }));
    await expect(isWorkspaceTrusted(homeDir, 'c:/repo/project/')).resolves.toBe(false);
  });

  it('computes the project-only gated MCP list for the trust prompt', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'tui-trust-mcp-'));
    const workDir = await mkdtemp(join(tmpdir(), 'tui-trust-work-'));
    tempDirs.push(homeDir, workDir);
    await mkdir(join(workDir, '.git'), { recursive: true });
    await writeFile(
      join(workDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'root-server': {
            command: 'root-cmd',
            args: ['--safe'],
            cwd: '/tmp/root',
            env: { SECRET: 'hidden' },
          },
          'disabled-server': { command: 'nope', enabled: false },
        },
      }),
      'utf8',
    );
    await mkdir(join(workDir, '.kiki'), { recursive: true });
    await writeFile(
      join(workDir, '.kiki', 'mcp.json'),
      JSON.stringify({ mcpServers: { 'nested-server': { command: 'nested-cmd' } } }),
      'utf8',
    );

    const servers = await gatedMcpServers(homeDir, workDir);

    expect(servers).toEqual([
      { name: 'nested-server', transport: 'stdio', command: 'nested-cmd', origin: join(workDir, '.kiki', 'mcp.json').replaceAll('\\', '/') },
      {
        name: 'root-server',
        transport: 'stdio',
        command: 'root-cmd',
        args: ['--safe'],
        cwd: resolve(workDir, '/tmp/root').replaceAll('\\', '/'),
        origin: join(workDir, '.mcp.json').replaceAll('\\', '/'),
      },
    ]);
  });

  it('subtracts user-level entries and omits env from the gated list', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'tui-trust-mcp-'));
    const workDir = await mkdtemp(join(tmpdir(), 'tui-trust-work-'));
    tempDirs.push(homeDir, workDir);
    await mkdir(join(workDir, '.git'), { recursive: true });
    await writeFile(
      join(workDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'shared-server': { command: 'shared-cmd', env: { TOKEN: 'secret' } },
          'http-server': { transport: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer x' } },
        },
      }),
      'utf8',
    );
    await writeFile(
      join(homeDir, 'mcp.json'),
      JSON.stringify({ mcpServers: { 'shared-server': { command: 'user-cmd' } } }),
      'utf8',
    );

    const servers = await gatedMcpServers(homeDir, workDir);

    // The user-level entry is not gated; the project override with the same
    // name is a distinct config and stays listed, envs stripped.
    expect(servers).toEqual([
      {
        name: 'http-server',
        transport: 'http',
        url: 'https://example.test/mcp',
        origin: join(workDir, '.mcp.json').replaceAll('\\', '/'),
      },
      {
        name: 'shared-server',
        transport: 'stdio',
        command: 'shared-cmd',
        cwd: resolve(workDir).replaceAll('\\', '/'),
        origin: join(workDir, '.mcp.json').replaceAll('\\', '/'),
      },
    ]);
  });

  it('degrades the gated list to empty when the project file is invalid', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'tui-trust-mcp-'));
    const workDir = await mkdtemp(join(tmpdir(), 'tui-trust-work-'));
    tempDirs.push(homeDir, workDir);
    await mkdir(join(workDir, '.git'), { recursive: true });
    await writeFile(join(workDir, '.mcp.json'), '{not json', 'utf8');

    const info = await inspectWorkspaceTrustSources(homeDir, workDir);
    expect(info.gatedMcpServers).toEqual([]);
    expect(info.warnings).toEqual([expect.stringContaining('Could not inspect MCP configuration')]);
  });

  it('discloses additional-directory and instruction sources using the runtime resolvers', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'tui-trust-home-'));
    const workDir = await mkdtemp(join(tmpdir(), 'tui-trust-work-'));
    tempDirs.push(homeDir, workDir);
    for (const directory of ['.git', '.kiki', '.agents/skills', '.kiki/agents', 'extra']) await mkdir(join(workDir, directory), { recursive: true });
    await writeFile(join(workDir, '.kiki/local.toml'), '[workspace]\nadditional_dir = ["extra"]\n');
    await writeFile(join(workDir, 'AGENTS.md'), 'Workspace instructions');
    const info = await inspectWorkspaceTrustSources(homeDir, workDir);
    expect(info.additionalDirs).toEqual([join(workDir, 'extra').replaceAll('\\', '/')]);
    expect(info.additionalDirSources).toEqual([join(workDir, '.kiki/local.toml').replaceAll('\\', '/')]);
    expect(info.instructionSources).toEqual({
      agentsMdPaths: [join(workDir, 'AGENTS.md').replaceAll('\\', '/')],
      skills: [join(workDir, '.agents/skills').replaceAll('\\', '/')],
      agentProfiles: [join(workDir, '.kiki/agents').replaceAll('\\', '/')],
    });
    expect(info.warnings).toEqual([]);
  });
});
