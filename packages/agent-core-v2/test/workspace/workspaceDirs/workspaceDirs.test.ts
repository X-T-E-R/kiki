import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices } from '#/_base/di/test';
import { Emitter } from '#/_base/event';
import { ILogService } from '#/_base/log/log';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IProjectLocalConfigService } from '#/app/projectLocalConfig/projectLocalConfig';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { IHostFsWatchService } from '#/os/interface/hostFsWatch';
import { HostFsWatchService } from '#/os/backends/node-local/hostFsWatchService';
import { FileProjectLocalConfigService } from '#/persistence/backends/node-fs/projectLocalConfigService';
import { IWorkspaceContext } from '#/workspace/workspaceContext/workspaceContext';
import { IWorkspaceDirs } from '#/workspace/workspaceDirs/workspaceDirs';
import { WorkspaceDirsService } from '#/workspace/workspaceDirs/workspaceDirsService';
import { IWorkspaceTrust, type WorkspaceTrustChange } from '#/workspace/workspaceTrust/workspaceTrust';

import { registerStateServices } from '../../state/stubs';

describe('WorkspaceDirsService project-local trust', () => {
  let root: string;
  let workDir: string;
  let homeDir: string;
  let disposables: DisposableStore;

  beforeEach(async () => {
    disposables = new DisposableStore();
    root = await mkdtemp(join(tmpdir(), 'kiki-local-dirs-'));
    workDir = join(root, 'repo');
    homeDir = join(root, 'home');
    await Promise.all([join(workDir, '.git'), join(workDir, '.kiki'), homeDir].map((dir) => mkdir(dir, { recursive: true })));
    await writeFile(join(workDir, '.kiki', 'local.toml'), '[workspace]\nadditional_dir = ["~"]\n');
  });

  afterEach(async () => {
    await disposables.dispose();
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  function createService(initiallyTrusted: boolean, cwd = workDir) {
    let trusted = initiallyTrusted;
    const warnings: string[] = [];
    const emitter = new Emitter<WorkspaceTrustChange>();
    disposables.add(emitter);
    const trust: IWorkspaceTrust = {
      _serviceBrand: undefined,
      ready: Promise.resolve(),
      get: async () => trusted,
      isTrusted: () => trusted,
      trust: async () => {
        trusted = true;
        emitter.fire({ trusted: true });
      },
      untrust: async () => {
        trusted = false;
        emitter.fire({ trusted: false });
      },
      onDidChange: emitter.event,
    };
    const fs = new HostFileSystem();
    const readText = vi.spyOn(fs, 'readText');
    const ix = createServices(disposables, {
      strict: true,
      additionalServices: (reg) => {
        registerStateServices(reg);
        reg.definePartialInstance(IWorkspaceContext, { cwd });
        reg.definePartialInstance(IBootstrapService, { osHomeDir: homeDir });
        reg.defineInstance(IWorkspaceTrust, trust);
        reg.defineInstance(IHostFileSystem, fs);
        reg.define(IProjectLocalConfigService, FileProjectLocalConfigService);
        reg.definePartialInstance(ILogService, {
          warn: (message: string) => {
            warnings.push(message);
          },
        });
        reg.define(IHostFsWatchService, HostFsWatchService);
        reg.define(IWorkspaceDirs, WorkspaceDirsService);
      },
    });
    const watch = vi.spyOn(ix.get(IHostFsWatchService), 'watch');
    return { dirs: ix.get(IWorkspaceDirs), trust, readText, warnings, watch };
  }

  it('preserves TOML dates and workspace fields when persisting another directory', async () => {
    const config = join(workDir, '.kiki', 'local.toml');
    await writeFile(config, 'created = 2026-01-02\n[workspace]\nadditional_dir = []\nstart = 13:45:00\n');
    const { dirs } = createService(true);
    await dirs.ready;
    await dirs.addDir({ path: homeDir, persist: true });
    expect(dirs.additionalDirs).toEqual([homeDir.replaceAll('\\', '/')]);
    const saved = await readFile(config, 'utf8');
    expect(saved).toMatch(/^created = 2026-01-02$/m);
    expect(saved).toMatch(/^start = 13:45:00/m);
  });

  it('does not load untrusted additional_dir or expand ~ on open', async () => {
    const { dirs, readText } = createService(false);
    await dirs.ready;
    expect(dirs.additionalDirs).toEqual([]);
    expect(dirs.sessionInfo().additionalDirs).toEqual([]);
    expect(readText).not.toHaveBeenCalled();
    await expect(dirs.addDir({ path: homeDir })).rejects.toThrow('Trust the workspace');
    expect(readText).not.toHaveBeenCalled();
  });

  it('loads a trusted additional_dir and withdraws it when trust is revoked', async () => {
    const { dirs, trust } = createService(true);
    await dirs.ready;
    expect(dirs.additionalDirs).toEqual([homeDir.replaceAll('\\', '/')]);
    await trust.untrust();
    expect(dirs.additionalDirs).toEqual([]);
    expect(dirs.sessionInfo().additionalDirs).toEqual([]);
  });

  it('loads disk directories on trust while keeping explicit ephemeral dirs separate', async () => {
    const { dirs, trust } = createService(false);
    await dirs.ready;
    await dirs.addDir({ path: workDir, persist: false });
    expect(dirs.additionalDirs).toEqual([workDir.replaceAll('\\', '/')]);
    const loaded = new Promise<void>((resolve) => {
      const listener = dirs.onDidChange(() => {
        if (!dirs.additionalDirs.includes(homeDir.replaceAll('\\', '/'))) return;
        listener.dispose();
        resolve();
      });
    });
    await trust.trust();
    await loaded;
    expect(dirs.sessionInfo().additionalDirs).toEqual([homeDir, workDir].map((path) => path.replaceAll('\\', '/')));
    await trust.untrust();
    expect(dirs.additionalDirs).toEqual([workDir.replaceAll('\\', '/')]);
  });

  it('resolves ready and keeps sessions alive when local.toml is invalid TOML', async () => {
    await writeFile(join(workDir, '.kiki', 'local.toml'), '[workspace\nnot valid toml = [');
    const { dirs, warnings } = createService(true);

    await dirs.ready;
    await dirs.sessionInfo().ready;

    expect(dirs.additionalDirs).toEqual([]);
    expect(warnings.some((message) => message.includes('initial load degraded'))).toBe(true);
  });

  it.each(['.', 'nested'])('notices repairs to a malformed project config from %s without restarting', async (subdir) => {
    const cwd = join(workDir, subdir);
    await mkdir(cwd, { recursive: true });
    const config = join(workDir, '.kiki', 'local.toml');
    await writeFile(config, '[workspace\n');
    const { dirs, watch, trust, readText } = createService(true, cwd);
    await dirs.ready;
    expect(dirs.additionalDirs).toEqual([]);
    expect(watch.mock.calls[0]?.[0].replaceAll('\\', '/')).toBe(workDir.replaceAll('\\', '/'));
    const changed = vi.fn();
    disposables.add(dirs.onDidChange(changed));
    await writeFile(config, '[workspace]\nadditional_dir = ["~"]\n');
    await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(dirs.additionalDirs).toEqual([homeDir.replaceAll('\\', '/')]);
    await trust.untrust();
    readText.mockClear();
    await writeFile(config, '[workspace]\nadditional_dir = ["."]\n');
    await dirs.addDir({ path: homeDir, persist: false });
    expect(readText).not.toHaveBeenCalled();
    expect(dirs.additionalDirs).toEqual([homeDir.replaceAll('\\', '/')]);
  });

  it('skips additional_dir entries that no longer exist while keeping valid ones', async () => {
    const missing = join(workDir, 'does-not-exist');
    await writeFile(
      join(workDir, '.kiki', 'local.toml'),
      `[workspace]\nadditional_dir = ["${missing.replaceAll('\\', '/')}", "~"]\n`,
    );
    const { dirs, warnings } = createService(true);

    await dirs.ready;

    expect(dirs.additionalDirs).toEqual([homeDir.replaceAll('\\', '/')]);
    expect(warnings.some((message) => message.includes('Skipping additional_dir') && message.includes('does-not-exist'))).toBe(true);
  });
});
