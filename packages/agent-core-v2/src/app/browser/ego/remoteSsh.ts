import { basename, join } from 'pathe';

import { abortable } from '#/_base/utils/abort';
import type { ISshHostService } from '#/app/ssh/sshService';
import type { IHostFileSystem } from '#/os/interface/hostFileSystem';
import type { IHostProcessService } from '#/os/interface/hostProcess';
import { SshHostFileSystem, SshHostProcessService } from '#/os/backends/ssh/sshHostServices';

import { egoChildNames, egoFileExists, readEgoUninstallRecords } from './hints';
import { runEgoDetectionCommand } from './process';
import { EGO_BROWSER_EXE, type EgoCliResolution } from './resolveCli';

export const MAX_REMOTE_EGO_SHOT_FILES = 32;
export const MAX_REMOTE_EGO_SHOT_BYTES = 11 * 1024 * 1024;

export interface RemoteEgoHost {
  readonly sshHost: string;
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  readonly files: IHostFileSystem;
  readonly processes: IHostProcessService;
}

export function isCrossOsAbsolutePath(value: string): boolean {
  if (value.length === 0 || value.includes('\0')) return false;
  return value.startsWith('/') || value.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(value);
}

function encodeUrlSegments(path: string): string {
  return path.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

export function egoFileUrl(file: string, platform: NodeJS.Platform = process.platform): string {
  const isWindowsPath = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(file) || file.startsWith('\\\\');
  if (isWindowsPath) {
    const normalized = file.replaceAll('\\', '/');
    if (normalized.startsWith('//')) {
      const withoutPrefix = normalized.slice(2);
      const slash = withoutPrefix.indexOf('/');
      const host = slash === -1 ? withoutPrefix : withoutPrefix.slice(0, slash);
      const rest = slash === -1 ? '' : withoutPrefix.slice(slash + 1);
      return `file://${host}/${encodeUrlSegments(rest)}`;
    }
    if (/^[A-Za-z]:\//.test(normalized)) {
      const drive = normalized.slice(0, 2);
      const rest = normalized.slice(3);
      return `file:///${drive}/${encodeUrlSegments(rest)}`;
    }
    const trimmed = normalized.replace(/^\/+/, '');
    return `file:///${encodeUrlSegments(trimmed)}`;
  }
  const trimmed = file.replace(/^\/+/, '');
  return `file:///${encodeUrlSegments(trimmed)}`;
}

export function remoteEgoJoin(...parts: readonly string[]): string {
  return join(...parts);
}

function isSafeLeafName(name: string): boolean {
  return name.length > 0
    && name !== '.'
    && name !== '..'
    && !name.includes('/')
    && !name.includes('\\')
    && !name.includes('\0')
    && basename(name) === name;
}

export async function removeRemoteTree(files: IHostFileSystem, dir: string, depth = 0): Promise<void> {
  if (depth > 16) return;
  let rootStat;
  try {
    rootStat = await files.lstat(dir);
  } catch {
    return;
  }
  if (rootStat.isSymbolicLink === true) {
    if (depth === 0) return;
    try {
      await files.remove(dir);
    } catch {
      return;
    }
    return;
  }
  if (!rootStat.isDirectory) {
    if (depth === 0) return;
    try {
      await files.remove(dir);
    } catch {
      return;
    }
    return;
  }
  let entries: readonly { readonly name: string; readonly isDirectory: boolean; readonly isSymbolicLink?: boolean }[];
  try {
    entries = await files.readdir(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!isSafeLeafName(entry.name)) continue;
    const child = remoteEgoJoin(dir, entry.name);
    if (entry.isSymbolicLink === true) {
      try {
        await files.remove(child);
      } catch {
        continue;
      }
      continue;
    }
    if (entry.isDirectory) {
      await removeRemoteTree(files, child, depth + 1);
    } else {
      try {
        await files.remove(child);
      } catch {
        continue;
      }
    }
  }
  try {
    await files.remove(dir);
  } catch {
    return;
  }
}

function withAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  return signal === undefined ? work : abortable(work, signal);
}

export async function copyRemoteShots(
  remoteFiles: IHostFileSystem,
  remoteShotDir: string,
  localFiles: IHostFileSystem,
  localShotDir: string,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  signal?.throwIfAborted();
  let dirStat;
  try {
    dirStat = await withAbort(remoteFiles.lstat(remoteShotDir), signal);
  } catch (error) {
    if (signal?.aborted === true) throw error;
    return [];
  }
  if (!dirStat.isDirectory || dirStat.isSymbolicLink === true) return [];
  let entries: readonly { readonly name: string; readonly isFile: boolean; readonly isSymbolicLink?: boolean }[];
  try {
    entries = await withAbort(remoteFiles.readdir(remoteShotDir), signal);
  } catch (error) {
    if (signal?.aborted === true) throw error;
    return [];
  }
  const copied: string[] = [];
  let totalBytes = 0;
  for (const entry of entries) {
    signal?.throwIfAborted();
    if (copied.length >= MAX_REMOTE_EGO_SHOT_FILES) break;
    const remainingBudget = MAX_REMOTE_EGO_SHOT_BYTES - totalBytes;
    if (remainingBudget <= 0) break;
    if (!entry.isFile || entry.isSymbolicLink === true) continue;
    if (!isSafeLeafName(entry.name) || !/\.(?:png|jpe?g)$/i.test(entry.name)) continue;
    const remotePath = remoteEgoJoin(remoteShotDir, entry.name);
    let fileStat;
    try {
      fileStat = await withAbort(remoteFiles.lstat(remotePath), signal);
    } catch (error) {
      if (signal?.aborted === true) throw error;
      continue;
    }
    if (!fileStat.isFile || fileStat.isSymbolicLink === true) continue;
    if (fileStat.size <= 0 || fileStat.size > remainingBudget) {
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = await withAbort(remoteFiles.readBytes(remotePath, remainingBudget + 1), signal);
    } catch (error) {
      if (signal?.aborted === true) throw error;
      continue;
    }
    signal?.throwIfAborted();
    if (bytes.byteLength <= 0 || bytes.byteLength > remainingBudget) {
      continue;
    }
    totalBytes += bytes.byteLength;
    const localPath = join(localShotDir, entry.name);
    await localFiles.writeBytes(localPath, bytes);
    copied.push(localPath);
  }
  return copied;
}

export async function connectRemoteEgoHost(
  sshHosts: ISshHostService,
  sshHost: string,
  signal?: AbortSignal,
): Promise<RemoteEgoHost> {
  signal?.throwIfAborted();
  const connectWork = sshHosts.connect(sshHost);
  const ssh = await (signal === undefined ? connectWork : abortable(connectWork, signal));
  signal?.throwIfAborted();
  const probeWork = ssh.probeEnvironment();
  const env = await (signal === undefined ? probeWork : abortable(probeWork, signal));
  signal?.throwIfAborted();
  const platform: NodeJS.Platform = env.osKind === 'Windows' ? 'win32' : env.osKind === 'macOS' ? 'darwin' : 'linux';
  const homeDir = ssh.gethome();
  const getSsh = async () => ssh;
  return {
    sshHost,
    platform,
    homeDir,
    files: new SshHostFileSystem(getSsh),
    processes: new SshHostProcessService(getSsh),
  };
}

async function probeRemotePathCandidates(
  host: RemoteEgoHost,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  signal?.throwIfAborted();
  try {
    const result = host.platform === 'win32'
      ? await runEgoDetectionCommand(host.processes, 'where.exe', ['ego-browser'], signal)
      : await runEgoDetectionCommand(host.processes, 'sh', ['-lc', 'command -v ego-browser 2>/dev/null || true'], signal);
    if (result.code !== 0) return [];
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => isCrossOsAbsolutePath(line));
  } catch (error) {
    if (signal?.aborted === true) throw error;
    return [];
  }
}

function standardRemoteCandidates(host: RemoteEgoHost): readonly string[] {
  const home = host.homeDir;
  if (host.platform === 'darwin') {
    return [
      '/Applications/ego lite.app/Contents/MacOS/ego-browser',
      remoteEgoJoin(home, 'Applications', 'ego lite.app', 'Contents', 'MacOS', 'ego-browser'),
      remoteEgoJoin(home, '.local', 'share', 'ego', 'active_version_dir', 'ego-browser'),
      '/opt/homebrew/bin/ego-browser',
      '/usr/local/bin/ego-browser',
      remoteEgoJoin(home, '.local', 'bin', 'ego-browser'),
    ];
  }
  if (host.platform === 'win32') {
    return [
      remoteEgoJoin(home, '.local', 'share', 'ego', 'active_version_dir', EGO_BROWSER_EXE),
      remoteEgoJoin(home, 'AppData', 'Local', 'Citro Labs', 'ego lite', EGO_BROWSER_EXE),
    ];
  }
  return [
    remoteEgoJoin(home, '.local', 'share', 'ego', 'active_version_dir', 'ego-browser'),
    '/usr/local/bin/ego-browser',
    '/usr/bin/ego-browser',
    remoteEgoJoin(home, '.local', 'bin', 'ego-browser'),
  ];
}

function canonicalKey(file: string, platform: NodeJS.Platform): string {
  const normalized = file.replaceAll('\\', '/');
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export async function resolveRemoteEgoCli(
  host: RemoteEgoHost,
  cliPath: string | undefined,
  signal?: AbortSignal,
): Promise<EgoCliResolution> {
  const saved = cliPath?.trim();
  if (saved !== undefined && saved !== '' && isCrossOsAbsolutePath(saved)) {
    signal?.throwIfAborted();
    if (await egoFileExists(host.files, saved)) {
      return { kind: 'found', path: saved };
    }
  }
  const candidates: string[] = [];
  const pushCandidate = (value: string): void => {
    if (value !== '' && isCrossOsAbsolutePath(value) && !candidates.includes(value)) {
      candidates.push(value);
    }
  };
  for (const hit of await probeRemotePathCandidates(host, signal)) {
    pushCandidate(hit);
  }
  for (const standard of standardRemoteCandidates(host)) {
    pushCandidate(standard);
  }
  if (host.platform === 'win32') {
    const installDirs = [remoteEgoJoin(host.homeDir, 'AppData', 'Local', 'Citro Labs', 'ego lite')];
    try {
      const records = await readEgoUninstallRecords(host.processes, 'win32', signal);
      for (const record of records) {
        if (record.displayVersion !== undefined && record.displayVersion !== '') {
          pushCandidate(remoteEgoJoin(record.installLocation, record.displayVersion, EGO_BROWSER_EXE));
        }
        if (!installDirs.includes(record.installLocation)) {
          installDirs.push(record.installLocation);
        }
      }
    } catch (error) {
      if (signal?.aborted === true) throw error;
    }
    for (const dir of installDirs) {
      signal?.throwIfAborted();
      for (const child of await egoChildNames(host.files, dir)) {
        pushCandidate(remoteEgoJoin(dir, child, EGO_BROWSER_EXE));
      }
    }
  }
  const found: string[] = [];
  const seenCanonical = new Set<string>();
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    if (!await egoFileExists(host.files, candidate)) continue;
    let resolved = candidate;
    if (host.files.realpath !== undefined) {
      try {
        resolved = await host.files.realpath(candidate);
      } catch {
        resolved = candidate;
      }
    }
    const key = canonicalKey(resolved, host.platform);
    if (seenCanonical.has(key)) continue;
    seenCanonical.add(key);
    found.push(candidate);
  }
  if (found.length === 0) return { kind: 'missing' };
  if (found.length === 1) return { kind: 'found', path: found[0]! };
  return { kind: 'choose', paths: [...found].toSorted() };
}
