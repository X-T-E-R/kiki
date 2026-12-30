import path from 'node:path';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import metadata from './officialPlugins.metadata.json' with { type: 'json' };
import { lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import release from './diveRelease.json' with { type: 'json' };
import type { PluginRecord, PluginSummary } from './types';

export { release as diveRelease };

export function diveTarget(platform = process.platform, arch: string = process.arch) {
  return release.runtime.targets.find((item) => item.platform === platform && item.arch === arch);
}

export function diveDestination(home: string, target: typeof release.runtime.targets[number]): string {
  return path.join(home, 'plugins', 'data', release.id, 'runtime', release.runtime.version, target.target, target.binary);
}

export function diveArchive(): string | undefined {
  const bundled = process.env['KIKI_DIVE_PLUGIN_ARCHIVE']?.trim();
  const offline = process.env['KIKI_DIVE_PREREQUISITE_ASSET_DIR']?.trim();
  if (bundled) return bundled;
  return offline ? path.resolve(offline, release.archive) : undefined;
}

export function isManagedDive(plugin: Pick<PluginSummary, 'id' | 'zipSha256'>): boolean {
  return plugin.id === release.id && plugin.zipSha256 === release.sha256;
}

export function diveAffected(ids: readonly string[] | undefined): readonly string[] | undefined {
  return ids?.some((id) => id.toLowerCase() === release.id)
    ? [...new Set([...ids, ...release.supersedes])] : ids;
}

export function officialLegacyProvider(record: PluginRecord): boolean {
  if (!release.supersedes.includes(record.id)) return false;
  if (record.source === 'github') return record.github?.owner.toLowerCase() === 'x-t-e-r' && record.github.repo.toLowerCase() === 'kiki-plugins';
  if (metadata.official.some((entry) => entry.id === record.id && entry.sha256 === record.zipSha256)) return true;
  if (record.source !== 'zip-url' || !record.originalSource) return false;
  const url = URL.parse(record.originalSource);
  return url?.origin === 'https://github.com' && url.pathname.startsWith('/X-T-E-R/kiki-plugins/releases/download/') &&
    path.posix.basename(url.pathname).startsWith(`${record.id}-`);
}

export async function verifyDiveBundle(binary: string): Promise<boolean> {
  const target = diveTarget();
  if (!target) return false;
  for (const expected of target.files) {
    const file = expected.path === target.binary ? binary : path.join(path.dirname(binary), expected.path);
    try {
      const entry = await lstat(file);
      if (!entry.isFile() || entry.size !== expected.bytes) return false;
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      if (hash.digest('hex') !== expected.sha256) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  return true;
}

export async function installDiveBundle(destination: string, install: (file: string) => Promise<string>, persist: () => Promise<void>): Promise<void> {
  const bundle = path.dirname(destination);
  const parent = path.dirname(bundle);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(path.join(parent, '.install-'));
  const next = path.join(staging, path.basename(bundle));
  const executable = path.join(next, path.basename(destination));
  const previous = path.join(staging, 'previous');
  let restore = false;
  try {
    if (await install(executable) !== executable || !await verifyDiveBundle(executable)) throw new Error('Incomplete Kiki Dive runtime');
    try {
      await rename(bundle, previous);
      restore = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    try {
      await rename(next, bundle);
      try { await persist(); }
      catch (error) {
        await rename(bundle, next);
        throw error;
      }
    } catch (error) {
      if (restore) await rename(previous, bundle);
      restore = false;
      throw error;
    }
    restore = false;
  } finally {
    if (!restore) await rm(staging, { recursive: true, force: true });
  }
}
