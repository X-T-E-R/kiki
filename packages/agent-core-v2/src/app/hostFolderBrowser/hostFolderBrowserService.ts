import { lstat, readdir, readlink, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import type { FsBrowseEntry, FsBrowseOptions, FsBrowseResponse, FsHomeResponse } from './hostFolderBrowser';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { IWorkspaceService } from '#/app/workspace/workspace';

import {
  HOST_FOLDER_BROWSE_LIMIT,
  HOST_FOLDER_BROWSE_SYMLINK_LIMIT,
  HostFolderNotAbsoluteError,
  HostFolderNotFoundError,
  HostFolderPermissionError,
  IHostFolderBrowser,
  RECENT_ROOTS_LIMIT,
} from './hostFolderBrowser';

export class HostFolderBrowser implements IHostFolderBrowser {
  declare readonly _serviceBrand: undefined;

  constructor(@IWorkspaceService private readonly registry: IWorkspaceService) {}

  async browse(absPath?: string, options?: FsBrowseOptions): Promise<FsBrowseResponse> {
    const rawTarget = absPath ?? homedir();
    const target = expandHomePath(rawTarget);
    if (!isAbsolute(target)) {
      throw new HostFolderNotAbsoluteError(target);
    }

    let realTarget: string;
    try {
      realTarget = await realpath(target);
    } catch (error) {
      throw mapFsError(error, target);
    }

    let dirents;
    try {
      dirents = await readdir(realTarget, { withFileTypes: true });
    } catch (error) {
      throw mapFsError(error, realTarget);
    }

    const includeFiles = options?.includeFiles === true;
    const entries: FsBrowseEntry[] = [];
    const symlinkCandidates: Array<{ readonly name: string; readonly path: string }> = [];
    for (const d of dirents) {
      const entryPath = join(realTarget, d.name);
      if (d.isDirectory()) {
        entries.push({ name: d.name, path: entryPath, is_dir: true });
      } else if (includeFiles) {
        if (d.isFile()) {
          entries.push({ name: d.name, path: entryPath, is_dir: false });
        } else if (d.isSymbolicLink()) {
          symlinkCandidates.push({ name: d.name, path: entryPath });
        }
      }
    }

    let omittedSymlinks = false;
    if (includeFiles && symlinkCandidates.length > 0) {
      let symlinksInspected = 0;
      for (const candidate of symlinkCandidates) {
        if (symlinksInspected >= HOST_FOLDER_BROWSE_SYMLINK_LIMIT) {
          omittedSymlinks = true;
          break;
        }
        symlinksInspected += 1;
        const resolvedKind = await resolveSafeSymlinkKind(candidate.path);
        if (resolvedKind === undefined) {
          omittedSymlinks = true;
          continue;
        }
        entries.push({ name: candidate.name, path: candidate.path, is_dir: resolvedKind === 'dir' });
      }
    }

    entries.sort(compareBrowseEntries);

    const truncated = includeFiles && (entries.length > HOST_FOLDER_BROWSE_LIMIT || omittedSymlinks);
    const boundedEntries = entries.length > HOST_FOLDER_BROWSE_LIMIT ? entries.slice(0, HOST_FOLDER_BROWSE_LIMIT) : entries;

    const parent = dirname(realTarget);
    const response: FsBrowseResponse = {
      path: realTarget,
      parent: parent === realTarget ? null : parent,
      entries: boundedEntries,
    };
    return truncated ? { ...response, truncated: true } : response;
  }

  async home(): Promise<FsHomeResponse> {
    const home = homedir();
    const workspaces = await this.registry.list();
    const recent_roots = workspaces.slice(0, RECENT_ROOTS_LIMIT).map((w) => w.root);
    return { home, recent_roots };
  }
}

function isNetworkLinkTarget(target: string): boolean {
  return target.startsWith('\\\\') || target.startsWith('//') || /^\\\\[?.]\\/u.test(target);
}

const SYMLINK_MAX_HOPS = 4;

async function resolveSafeSymlinkKind(linkPath: string): Promise<'dir' | 'file' | undefined> {
  let current = linkPath;
  for (let hop = 0; hop < SYMLINK_MAX_HOPS; hop += 1) {
    let rawTarget: string;
    try {
      rawTarget = await readlink(current);
    } catch {
      return undefined;
    }
    if (isNetworkLinkTarget(rawTarget)) return undefined;
    const next = isAbsolute(rawTarget) ? rawTarget : resolve(dirname(current), rawTarget);
    if (isNetworkLinkTarget(next)) return undefined;
    try {
      const info = await lstat(next);
      if (!info.isSymbolicLink()) {
        if (info.isDirectory()) return 'dir';
        if (info.isFile()) return 'file';
        return undefined;
      }
    } catch {
      return undefined;
    }
    current = next;
  }
  return undefined;
}

function expandHomePath(rawPath: string): string {
  if (rawPath === '~') return homedir();
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) return join(homedir(), rawPath.slice(2));
  return rawPath;
}

function mapFsError(err: unknown, path: string): Error {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new HostFolderNotFoundError(path);
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new HostFolderPermissionError(path);
  }
  return err instanceof Error ? err : new Error(String(err));
}

function compareBrowseEntries(a: FsBrowseEntry, b: FsBrowseEntry): number {
  if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
  const aDot = a.name.startsWith('.');
  const bDot = b.name.startsWith('.');
  if (aDot !== bDot) return aDot ? 1 : -1;
  return a.name.localeCompare(b.name);
}

registerScopedService(
  LifecycleScope.App,
  IHostFolderBrowser,
  HostFolderBrowser,
  ScopeActivation.OnScopeCreated,
  'hostFolderBrowser',
);
