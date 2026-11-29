import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IBootstrapService, IPluginSettingsService, type Scope } from '@kiki/agent-core-v2';
import { afterEach, describe, expect, it } from 'vitest';

import { resolveOfficeBinary } from '../src/routes/documentPreview';

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

function makeCore(opts: { readonly configuredPath?: string; readonly homeDir?: string }): Scope {
  return {
    accessor: {
      get: (service: unknown) => {
        if (service === IPluginSettingsService) {
          return {
            forExecution: async () => (opts.configuredPath === undefined ? {} : { officecliPath: opts.configuredPath }),
          };
        }
        if (service === IBootstrapService && opts.homeDir !== undefined) {
          return { homeDir: opts.homeDir };
        }
        throw new Error('service unavailable');
      },
    },
  } as unknown as Scope;
}

describe('resolveOfficeBinary', () => {
  it('prefers explicit officecliPath setting over managed directories', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'kiki-office-bin-'));
    dirs.push(homeDir);
    const managedDir = join(homeDir, 'plugins', 'data', 'kiki-office');
    await mkdir(managedDir, { recursive: true });
    const managedExe = join(managedDir, process.platform === 'win32' ? 'officecli-1.0.exe' : 'officecli-1.0');
    await writeFile(managedExe, 'bin');
    if (process.platform !== 'win32') await chmod(managedExe, 0o755);

    const resolved = await resolveOfficeBinary(makeCore({ configuredPath: '/custom/officecli', homeDir }));
    expect(resolved).toBe('/custom/officecli');
  });

  it('discovers Kiki-managed prerequisite binary under <homeDir>/plugins/data/kiki-office', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'kiki-office-managed-'));
    dirs.push(homeDir);
    const managedDir = join(homeDir, 'plugins', 'data', 'kiki-office');
    await mkdir(managedDir, { recursive: true });
    const older = join(managedDir, process.platform === 'win32' ? 'officecli-0.9.exe' : 'officecli-0.9');
    const newer = join(managedDir, process.platform === 'win32' ? 'officecli-1.2.exe' : 'officecli-1.2');
    await writeFile(older, 'old');
    await writeFile(newer, 'new');
    if (process.platform !== 'win32') {
      await chmod(older, 0o755);
      await chmod(newer, 0o755);
    }

    const resolved = await resolveOfficeBinary(makeCore({ homeDir }));
    expect(resolved).toBe(newer);
  });

  it('falls back to <homeDir>/bin/officecli when plugin data directory has no binary', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'kiki-office-homebin-'));
    dirs.push(homeDir);
    const binDir = join(homeDir, 'bin');
    await mkdir(binDir, { recursive: true });
    const binPath = join(binDir, process.platform === 'win32' ? 'officecli.exe' : 'officecli');
    await writeFile(binPath, 'bin');
    if (process.platform !== 'win32') await chmod(binPath, 0o755);

    const resolved = await resolveOfficeBinary(makeCore({ homeDir }));
    expect(resolved).toBe(binPath);
  });
});
