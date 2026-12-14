import { basename, dirname, join, normalize } from 'pathe';

import { DisposableStore } from '#/_base/di/lifecycle';
import { isPromiseLike } from '#/_base/lifecycle/disposer';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { LifecycleScope } from '#/app/scopes';
import { AGENTS_MD_PLAIN_NAMES, dotKikiAgentsMdPath, findProjectRoot, instructionDirectories } from '#/agent/profile/context';
import { HostFsError, OsFsErrors } from '#/os/interface/hostFsErrors';
import type { HostDirEntry, IHostFileSystem } from '#/os/interface/hostFileSystem';
import type { Runtime, RuntimeLease } from '#/runtime/runtime';

const DISCOVERY_CACHE_TTL_MS = 5_000;
const MAX_DIRECTORY_WATCHERS = 64;
const MAX_STABLE_SCAN_ATTEMPTS = 4;
const WATCHED_ENTRY_NAMES = new Set(['.kiki', ...AGENTS_MD_PLAIN_NAMES.map((name) => name.toLowerCase())]);

interface DirectoryEntry {
  readonly paths: readonly string[];
  readonly expiresAt: number;
}

interface ProjectRootEntry {
  readonly root: string;
  readonly expiresAt: number;
}

interface RealPathEntry {
  readonly path: string;
  readonly expiresAt: number;
}

interface WatchEntry {
  readonly owners: Set<string>;
  readonly ready: Promise<boolean>;
  readonly resources: DisposableStore;
}

interface RuntimeCache {
  readonly directories: Map<string, DirectoryEntry>;
  readonly directoryFlights: Map<string, Promise<AgentsMdDiscoveryResult>>;
  readonly existingDirectories: Map<string, number>;
  readonly projectRoots: Map<string, ProjectRootEntry>;
  readonly projectRootFlights: Map<string, Promise<string>>;
  readonly realpaths: Map<string, RealPathEntry>;
  readonly realpathFlights: Map<string, Promise<string>>;
  readonly revisions: Map<string, number>;
  readonly watchers: Map<string, WatchEntry>;
  pathIndexUnsubscribe?: () => void;
}

export interface DirectoryCacheState {
  readonly fresh: boolean;
  readonly revision: number;
}

export interface UnreadableDirectoryDiscovery {
  readonly directory: string;
  readonly scopeDir: string;
  readonly reason: string;
}

export interface AgentsMdDiscoveryResult {
  readonly paths: readonly string[];
  readonly unreadable: readonly UnreadableDirectoryDiscovery[];
}

export interface IAgentsMdDiscoveryService {
  readonly _serviceBrand: undefined;

  discover(lease: RuntimeLease, targetDir: string, boundary?: string, fresh?: boolean): Promise<readonly string[]>;
  discoverDetailed?(lease: RuntimeLease, targetDir: string, boundary?: string, fresh?: boolean): Promise<AgentsMdDiscoveryResult>;
  invalidate(runtime: Runtime, directory: string): void;
  resolveRealPath?(lease: RuntimeLease, directory: string): Promise<string>;
  directoryCacheState?(runtime: Runtime, directory: string): DirectoryCacheState;
}

export const IAgentsMdDiscoveryService: ServiceIdentifier<IAgentsMdDiscoveryService> =
  createDecorator<IAgentsMdDiscoveryService>('agentsMdDiscoveryService');

export class AgentsMdDiscoveryService implements IAgentsMdDiscoveryService {
  declare readonly _serviceBrand: undefined;

  private readonly runtimeCaches = new WeakMap<Runtime, RuntimeCache>();

  constructor(
    private readonly ttlMs = DISCOVERY_CACHE_TTL_MS,
    private readonly now: () => number = Date.now,
    private readonly maxWatchers = MAX_DIRECTORY_WATCHERS,
  ) {}

  async discover(lease: RuntimeLease, workspaceDir: string, boundary?: string, fresh = false): Promise<readonly string[]> {
    const result = await this.discoverDetailed(lease, workspaceDir, boundary, fresh);
    return result.paths;
  }

  async discoverDetailed(
    lease: RuntimeLease,
    workspaceDir: string,
    boundary?: string,
    fresh = false,
  ): Promise<AgentsMdDiscoveryResult> {
    const runtime = lease.runtime;
    const fs = runtime.fs;
    if (fs === undefined) return { paths: [], unreadable: [] };
    const cache = this.cacheFor(runtime);
    const pathClass = runtime.environment.pathClass;
    const projectRoot = boundary ?? await this.projectRoot(
      cache,
      fs,
      normalize(workspaceDir),
      pathClass,
    );
    const directories = instructionDirectories(projectRoot, workspaceDir, pathClass);
    const results = await Promise.all(directories.map((directory) => this.discoverDirectory(lease, cache, directory, fresh)));
    const paths = [...new Set(results.flatMap((entry) => entry.paths))];
    const unreadableByKey = new Map<string, UnreadableDirectoryDiscovery>();
    for (const entry of results) {
      for (const item of entry.unreadable) {
        const key = pathKey(item.directory, pathClass);
        if (!unreadableByKey.has(key)) unreadableByKey.set(key, item);
      }
    }
    return { paths, unreadable: [...unreadableByKey.values()] };
  }

  invalidate(runtime: Runtime, directory: string): void {
    const cache = this.runtimeCaches.get(runtime);
    if (cache === undefined) return;
    this.invalidateKey(cache, pathKey(directory, runtime.environment.pathClass));
  }

  async resolveRealPath(lease: RuntimeLease, directory: string): Promise<string> {
    const normalized = normalize(directory);
    const runtime = lease.runtime;
    const fs = runtime.fs;
    if (fs === undefined) return normalized;
    const cache = this.cacheFor(runtime);
    const now = this.now();
    const key = pathKey(normalized, runtime.environment.pathClass);
    const cached = cache.realpaths.get(key);
    if (cached !== undefined) {
      if (cached.expiresAt > now) return cached.path;
      cache.realpaths.delete(key);
    }
    const inflight = cache.realpathFlights.get(key);
    if (inflight !== undefined) return inflight;
    const flight = fs.realpath(normalized)
      .then((resolved) => {
        const canonical = normalize(resolved);
        if (this.ttlMs > 0) {
          const currentNow = this.now();
          for (const [entryKey, entry] of cache.realpaths) {
            if (entry.expiresAt <= currentNow) cache.realpaths.delete(entryKey);
          }
          cache.realpaths.set(key, { path: canonical, expiresAt: currentNow + this.ttlMs });
        }
        return canonical;
      })
      .finally(() => {
        if (cache.realpathFlights.get(key) === flight) cache.realpathFlights.delete(key);
      });
    cache.realpathFlights.set(key, flight);
    return flight;
  }

  directoryCacheState(runtime: Runtime, directory: string): DirectoryCacheState {
    const cache = this.runtimeCaches.get(runtime);
    if (cache === undefined) return { fresh: false, revision: 0 };
    const key = pathKey(directory, runtime.environment.pathClass);
    const cached = cache.directories.get(key);
    return {
      fresh: cached !== undefined && cached.expiresAt > this.now(),
      revision: cache.revisions.get(key) ?? 0,
    };
  }

  private cacheFor(runtime: Runtime): RuntimeCache {
    let cache = this.runtimeCaches.get(runtime);
    if (cache !== undefined) return cache;
    cache = {
      directories: new Map(),
      directoryFlights: new Map(),
      existingDirectories: new Map(),
      projectRoots: new Map(),
      projectRootFlights: new Map(),
      realpaths: new Map(),
      realpathFlights: new Map(),
      revisions: new Map(),
      watchers: new Map(),
    };
    this.runtimeCaches.set(runtime, cache);
    return cache;
  }

  private async discoverDirectory(
    lease: RuntimeLease,
    cache: RuntimeCache,
    directory: string,
    fresh = false,
  ): Promise<AgentsMdDiscoveryResult> {
    const pathClass = lease.runtime.environment.pathClass;
    const key = pathKey(directory, pathClass);
    const cached = cache.directories.get(key);
    const now = this.now();
    if (!fresh && cached !== undefined && cached.expiresAt > now) {
      return { paths: cached.paths, unreadable: [] };
    }
    if (!fresh) {
      const currentFlight = cache.directoryFlights.get(key);
      if (currentFlight !== undefined) return currentFlight;
    }
    const hadCached = cached !== undefined;
    const bumpRevision = hadCached && (fresh || cached.expiresAt <= now);
    const flight = this.scanStableDirectory(lease, cache, normalize(directory), key, bumpRevision).finally(() => {
      if (cache.directoryFlights.get(key) === flight) cache.directoryFlights.delete(key);
    });
    if (!fresh) cache.directoryFlights.set(key, flight);
    return flight;
  }

  private async scanStableDirectory(
    lease: RuntimeLease,
    cache: RuntimeCache,
    directory: string,
    key: string,
    bumpRevisionOnSet: boolean,
  ): Promise<AgentsMdDiscoveryResult> {
    let scanned: AgentsMdDiscoveryResult = { paths: [], unreadable: [] };
    for (let attempt = 0; attempt < MAX_STABLE_SCAN_ATTEMPTS; attempt += 1) {
      const revision = cache.revisions.get(key) ?? 0;
      scanned = await this.scanDirectory(lease, cache, directory, key);
      if (scanned.unreadable.length > 0) return scanned;
      if ((cache.revisions.get(key) ?? 0) === revision) {
        if (bumpRevisionOnSet) cache.revisions.set(key, revision + 1);
        cache.directories.set(key, {
          paths: scanned.paths,
          expiresAt: this.now() + this.ttlMs,
        });
        return scanned;
      }
    }
    return scanned;
  }

  private async scanDirectory(
    lease: RuntimeLease,
    cache: RuntimeCache,
    directory: string,
    ownerKey: string,
  ): Promise<AgentsMdDiscoveryResult> {
    const runtime = lease.runtime;
    const fs = runtime.fs!;
    const pathClass = runtime.environment.pathClass;
    const entriesResult = await readDirDetailed(fs, directory);
    if (entriesResult.kind === 'absent') {
      cache.existingDirectories.delete(ownerKey);
      return { paths: [], unreadable: [] };
    }
    if (entriesResult.kind === 'unreadable') {
      return {
        paths: [],
        unreadable: [{ directory: normalize(directory), scopeDir: normalize(directory), reason: entriesResult.reason }],
      };
    }
    const entries = entriesResult.entries;
    await this.ensureWatcher(lease, cache, directory, ownerKey);
    cache.existingDirectories.set(ownerKey, this.now() + this.ttlMs);
    const paths: string[] = [];
    const unreadable: UnreadableDirectoryDiscovery[] = [];
    const dotKikiEntry = namedEntry(entries, '.kiki', pathClass);
    if (dotKikiEntry !== undefined && (dotKikiEntry.isDirectory || dotKikiEntry.isSymbolicLink)) {
      const dotKikiDir = dirname(dotKikiAgentsMdPath(directory));
      const dotKikiCheck = dotKikiEntry.isDirectory ? { kind: 'directory' as const } : await statDirectoryDetailed(fs, dotKikiDir);
      if (dotKikiCheck.kind === 'unreadable') {
        unreadable.push({
          directory: normalize(dotKikiDir),
          scopeDir: normalize(directory),
          reason: dotKikiCheck.reason,
        });
      } else if (dotKikiCheck.kind === 'directory') {
        await this.ensureWatcher(lease, cache, dotKikiDir, ownerKey);
        const nestedResult = await readDirDetailed(fs, dotKikiDir);
        if (nestedResult.kind === 'unreadable') {
          unreadable.push({
            directory: normalize(dotKikiDir),
            scopeDir: normalize(directory),
            reason: nestedResult.reason,
          });
        } else if (nestedResult.kind === 'ok') {
          const entry = namedEntry(nestedResult.entries, 'AGENTS.md', pathClass);
          if (entry !== undefined) {
            const candidate = join(dotKikiDir, entry.name);
            if (await isNonEmptyFile(fs, candidate, entry)) paths.push(normalize(candidate));
          }
        }
      }
    }
    for (const name of AGENTS_MD_PLAIN_NAMES) {
      const entry = namedEntry(entries, name, pathClass);
      if (entry === undefined) continue;
      const candidate = join(directory, entry.name);
      if (!paths.includes(normalize(candidate)) && await isNonEmptyFile(fs, candidate, entry)) {
        paths.push(normalize(candidate));
      }
    }
    return { paths, unreadable };
  }

  private ensurePathIndexSubscription(runtime: Runtime, cache: RuntimeCache): boolean {
    const pathIndex = runtime.pathIndex;
    if (pathIndex === undefined || !pathIndex.isWatching) return false;
    if (cache.pathIndexUnsubscribe === undefined) {
      const pathClass = runtime.environment.pathClass;
      cache.pathIndexUnsubscribe = pathIndex.onDidMutate((changedPath) => {
        if (changedPath === undefined) {
          cache.existingDirectories.clear();
          cache.realpaths.clear();
          const keys = new Set([...cache.directories.keys(), ...cache.revisions.keys()]);
          for (const owner of keys) this.invalidateKey(cache, owner);
          return;
        }
        const name = basename(changedPath).toLowerCase();
        const parentDir = dirname(changedPath);
        const parentName = basename(parentDir).toLowerCase();
        const changedKey = pathKey(changedPath, pathClass);
        if (cache.directories.has(changedKey) || cache.revisions.has(changedKey)) {
          cache.existingDirectories.delete(changedKey);
          this.invalidateKey(cache, changedKey);
        }
        if (!WATCHED_ENTRY_NAMES.has(name) && parentName !== '.kiki') return;
        const affectedDir = parentName === '.kiki' ? dirname(parentDir) : parentDir;
        const affectedKey = pathKey(affectedDir, pathClass);
        if (cache.directories.has(affectedKey) || cache.revisions.has(affectedKey)) {
          cache.existingDirectories.delete(affectedKey);
          this.invalidateKey(cache, affectedKey);
        }
      });
    }
    return true;
  }

  private async ensureWatcher(
    lease: RuntimeLease,
    cache: RuntimeCache,
    watchPath: string,
    ownerKey: string,
  ): Promise<void> {
    const runtime = lease.runtime;
    const pathClass = runtime.environment.pathClass;
    if (
      runtime.pathIndex?.isWatching === true &&
      isPathUnderRoot(watchPath, runtime.pathIndex.root, pathClass) &&
      this.ensurePathIndexSubscription(runtime, cache)
    ) {
      return;
    }
    const watch = runtime.watch;
    if (watch === undefined || this.maxWatchers <= 0) return;
    const watchKey = pathKey(watchPath, pathClass);
    const current = cache.watchers.get(watchKey);
    if (current !== undefined) {
      current.owners.add(ownerKey);
      cache.watchers.delete(watchKey);
      cache.watchers.set(watchKey, current);
      return;
    }
    const owners = new Set([ownerKey]);
    const resources = new DisposableStore();
    let entry: WatchEntry;
    try {
      const handle = resources.add(watch.watch(watchPath, {
        recursive: false,
        signal: true,
        ignored: (changed: string) => {
          const changedKey = pathKey(changed, pathClass);
          if (changedKey === watchKey) return false;
          if (pathKey(dirname(changed), pathClass) !== watchKey) return true;
          return !WATCHED_ENTRY_NAMES.has(basename(changed).toLowerCase());
        },
      }));
      resources.add(
        handle.onDidChange((event) => {
          const changedKey = pathKey(event.path, pathClass);
          for (const owner of owners) {
            if (!affectsDirectory(owner, event.path, pathClass)) continue;
            if (changedKey === owner) cache.existingDirectories.delete(owner);
            this.invalidateKey(cache, owner);
          }
        }),
      );
      lease.track(resources);
      const ready = handle.ready.then(
        () => {
          for (const owner of owners) {
            if (cache.directories.has(owner)) this.invalidateKey(cache, owner);
          }
          return true;
        },
        () => {
          if (cache.watchers.get(watchKey) === entry) cache.watchers.delete(watchKey);
          const cleanup = resources.dispose();
          if (isPromiseLike(cleanup)) cleanup.catch(onUnexpectedError);
          return false;
        },
      );
      entry = { owners, ready, resources };
      cache.watchers.set(watchKey, entry);
      this.trimWatchers(cache);
    } catch {
      await resources.dispose();
    }
  }

  private trimWatchers(cache: RuntimeCache): void {
    while (cache.watchers.size > this.maxWatchers) {
      const oldest = cache.watchers.entries().next();
      if (oldest.done === true) return;
      cache.watchers.delete(oldest.value[0]);
      const cleanup = oldest.value[1].resources.dispose();
      if (isPromiseLike(cleanup)) cleanup.catch(onUnexpectedError);
    }
  }

  private async projectRoot(
    cache: RuntimeCache,
    fs: IHostFileSystem,
    anchor: string,
    pathClass: 'posix' | 'win32',
  ): Promise<string> {
    const key = pathKey(anchor, pathClass);
    const cached = cache.projectRoots.get(key);
    if (cached !== undefined && cached.expiresAt > this.now()) return cached.root;
    const currentFlight = cache.projectRootFlights.get(key);
    if (currentFlight !== undefined) return currentFlight;
    const flight = findProjectRoot({ fs }, anchor)
      .then((root) => {
        cache.projectRoots.set(key, { root, expiresAt: this.now() + this.ttlMs });
        return root;
      })
      .finally(() => {
        if (cache.projectRootFlights.get(key) === flight) cache.projectRootFlights.delete(key);
      });
    cache.projectRootFlights.set(key, flight);
    return flight;
  }

  private invalidateKey(cache: RuntimeCache, key: string): void {
    cache.directories.delete(key);
    cache.realpaths.delete(key);
    cache.revisions.set(key, (cache.revisions.get(key) ?? 0) + 1);
  }
}

function namedEntry(
  entries: readonly HostDirEntry[],
  name: string,
  _pathClass: 'posix' | 'win32',
): HostDirEntry | undefined {
  const expected = name.toLowerCase();
  return entries
    .filter((entry) => entry.name.toLowerCase() === expected)
    .toSorted(
      (a, b) => Number(b.name === name) - Number(a.name === name) || a.name.localeCompare(b.name),
    )[0];
}

type ReadDirResult =
  | { readonly kind: 'ok'; readonly entries: readonly HostDirEntry[] }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable'; readonly reason: string };

async function readDirDetailed(
  fs: IHostFileSystem,
  directory: string,
): Promise<ReadDirResult> {
  try {
    return { kind: 'ok', entries: await fs.readdir(directory) };
  } catch (error) {
    if (isAbsentFsError(error)) return { kind: 'absent' };
    return { kind: 'unreadable', reason: error instanceof Error ? error.message : String(error) };
  }
}

type StatDirectoryResult =
  | { readonly kind: 'directory' }
  | { readonly kind: 'not_directory' }
  | { readonly kind: 'unreadable'; readonly reason: string };

async function statDirectoryDetailed(fs: IHostFileSystem, path: string): Promise<StatDirectoryResult> {
  try {
    return (await fs.stat(path)).isDirectory ? { kind: 'directory' } : { kind: 'not_directory' };
  } catch (error) {
    if (isAbsentFsError(error)) return { kind: 'not_directory' };
    return { kind: 'unreadable', reason: error instanceof Error ? error.message : String(error) };
  }
}

async function isNonEmptyFile(
  fs: IHostFileSystem,
  path: string,
  entry: HostDirEntry,
): Promise<boolean> {
  if (!entry.isFile && !entry.isSymbolicLink) return false;
  try {
    const stat = await fs.stat(path);
    return stat.isFile && stat.size > 0;
  } catch (error) {
    return !isAbsentFsError(error);
  }
}

export function isAbsentFsError(error: unknown): boolean {
  if (error instanceof HostFsError) {
    return error.code === OsFsErrors.codes.OS_FS_NOT_FOUND || error.code === OsFsErrors.codes.OS_FS_NOT_DIRECTORY;
  }
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code: unknown }).code;
    if (
      code === 'ENOENT' ||
      code === 'ENOTDIR' ||
      code === OsFsErrors.codes.OS_FS_NOT_FOUND ||
      code === OsFsErrors.codes.OS_FS_NOT_DIRECTORY
    ) {
      return true;
    }
    if (typeof code === 'string') return false;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /\b(?:ENOENT|ENOTDIR)\b/i.test(message) || /no such file|does not exist|not found/i.test(message);
}

function pathKey(path: string, pathClass: 'posix' | 'win32'): string {
  const normalized = normalize(path);
  return pathClass === 'win32' ? normalized.toLowerCase() : normalized;
}

function isPathUnderRoot(candidate: string, root: string, pathClass: 'posix' | 'win32'): boolean {
  const normalizedCandidate = pathKey(candidate, pathClass);
  const normalizedRoot = pathKey(root, pathClass);
  if (normalizedCandidate === normalizedRoot) return true;
  const prefix = normalizedRoot.endsWith('/') ? normalizedRoot : `${normalizedRoot}/`;
  return normalizedCandidate.startsWith(prefix);
}

function affectsDirectory(
  ownerKey: string,
  changedPath: string,
  pathClass: 'posix' | 'win32',
): boolean {
  const changedKey = pathKey(changedPath, pathClass);
  if (changedKey === ownerKey) return true;
  if (changedKey === pathKey(join(ownerKey, '.kiki'), pathClass)) return true;
  return [
    dotKikiAgentsMdPath(ownerKey),
    ...AGENTS_MD_PLAIN_NAMES.map((name) => join(ownerKey, name)),
  ].some((candidate) => pathKey(candidate, pathClass) === changedKey);
}


registerScopedService(
  LifecycleScope.App,
  IAgentsMdDiscoveryService,
  AgentsMdDiscoveryService,
  ScopeActivation.OnDemand,
  'agentsMdDiscovery',
);
