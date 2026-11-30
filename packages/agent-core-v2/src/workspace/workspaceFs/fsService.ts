import {
  type FsDiffRequest,
  type FsDiffResponse,
  type FsEntry,
  type FsGitStatusRequest,
  type FsGitStatusResponse,
  type FsGrepFileHit,
  type FsGrepMatch,
  type FsGrepRequest,
  type FsGrepResponse,
  type FsListManyRequest,
  type FsListManyResponse,
  type FsListRequest,
  type FsListResponse,
  type FsMkdirRequest,
  type FsMkdirResponse,
  type FsReadRequest,
  type FsReadResponse,
  type FsSearchHit,
  type FsSearchRequest,
  type FsSearchResponse,
  type FsStatManyRequest,
  type FsStatManyResponse,
  type FsStatRequest,
  type FsStatResponse,
  type FsSuggestRequest,
  type FsSuggestResponse,
} from './fs';

const FsWireErrorCode = {
  FS_PATH_NOT_FOUND: 40409,
  FS_IS_DIRECTORY: 40906,
  FS_IS_BINARY: 40907,
  FS_TOO_LARGE: 41302,
  FS_TOO_MANY_RESULTS: 41303,
  INTERNAL_ERROR: 50001,
} as const;
import ignore, { type Ignore } from 'ignore';
import type { WorkspacePathIndex } from '#/os/backends/node-local/workspacePathIndex';

import { isSensitiveFile } from '#/_base/security/sensitiveFile';
import { classifyTextSample, decodeUtfText } from '#/_base/text/encoding';
import {
  buildEtag,
  countLines,
  FS_BINARY_SAMPLE_BYTES,
  guessLanguageId,
  guessMime,
} from '#/_base/utils/fileMeta';
import { ErrorCodes, Error2, isError2, unwrapErrorCause } from '#/errors';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { resolveSpaceInheritance } from '#/app/bootstrap/spaceInheritance';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { IHostFileSystem, type HostDirEntry, type HostFileStat } from '#/os/interface/hostFileSystem';
import type { RuntimePath } from '#/runtime/runtime';
import { IRuntimeResolver } from '#/workspace/workspaceInstance/workspaceInstanceManager';
import { IWorkspaceContext } from '#/workspace/workspaceContext/workspaceContext';
import { IWorkspaceDirs } from '#/workspace/workspaceDirs/workspaceDirs';
import { IWorkspaceGitService } from '#/workspace/workspaceGit/workspaceGit';

import { type FsDownloadResolved, type FsPathResolved, IWorkspaceFsService } from './fs';
import { readStream, runCommand } from './internal/fsProcess';
import { guiWorkspacePathError } from './internal/errors';
import { ensureRgPath, type RgProbe, type RgResolution } from './internal/rgLocator';
import { invalidSearchCursor, readSearchCursor, writeSearchCursor } from './internal/searchCursor';
import {
  compileGrepPattern,
  computeFuzzyScore,
  computeMatchPositions,
  evaluateSuggestCandidate,
  matchesAnyGlob,
  type RgJsonRecord,
  rgPath,
  rgText,
  stripTrailingNewline,
  SuggestTopHeap,
  type SuggestQuery,
  VCS_METADATA_DIRS,
} from './internal/fsSearch';

const SEARCH_HARD_CAP = 500;
const GREP_TIMEOUT_MS = 30_000;
const SUGGEST_TIMEOUT_MS = 10_000;
const SUGGEST_WALK_ABORTED = new Error('suggest walk aborted');
const GREP_WALK_ABORTED = new Error('grep walk aborted');
const WALK_MAX_DEPTH = 64;

const FS_READ_MAX_BYTES = 10 * 1024 * 1024;

const HIDDEN_NAME_RE = /^\./;
const MACOS_NOISE = new Set(['.DS_Store', '.AppleDouble', '.LSOverride']);

export class WorkspaceFsService implements IWorkspaceFsService {
  declare readonly _serviceBrand: undefined;

  private readonly gitignoreCache = new Map<string, Ignore>();
  private readonly indexedSuggestCache = new Map<string, { readonly revision: number; readonly response: FsSuggestResponse }>();
  private rgResolution: RgResolution | null | undefined = undefined;
  private realRootsCache: { readonly key: string; readonly roots: readonly string[] } | undefined =
    undefined;
  private readonly workDir: string;
  private readonly workspaceId: string;
  private readonly path: RuntimePath;

  constructor(
    @IWorkspaceContext workspace: IWorkspaceContext,
    @IWorkspaceDirs private readonly workspaceDirs: IWorkspaceDirs,
    @IHostFileSystem private readonly hostFs: IHostFileSystem,
    @IRuntimeResolver private readonly resolver: IRuntimeResolver,
    @ITelemetryService private readonly telemetry: ITelemetryService,
    @IWorkspaceGitService private readonly git: IWorkspaceGitService,
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    private readonly runtimeId = 'local',
  ) {
    this.workspaceId = workspace.workspaceId;
    this.path = resolver.inspect({ workspaceId: workspace.workspaceId, runtimeId }).path;
    this.workDir = this.path.resolve(workspace.cwd);
  }

  private resolvePathInput(rel: string): string {
    return this.path.isAbsolute(rel) ? this.path.resolve(rel) : this.path.resolve(this.workDir, rel);
  }

  private isWithinWorkspace(absPath: string): boolean {
    const target = this.path.resolve(absPath);
    if (target === this.workDir) return true;
    const rel = this.path.relative(this.workDir, target);
    if (rel !== '' && !rel.startsWith('..') && !this.path.isAbsolute(rel)) return true;
    return this.workspaceDirs.additionalDirs.some((dir) => {
      const r = this.path.relative(this.path.resolve(dir), target);
      return r === '' || (!r.startsWith('..') && !this.path.isAbsolute(r));
    });
  }

  private absOf(rel: string): string {
    return rel === '' || rel === '.' ? this.workDir : this.path.join(this.workDir, rel);
  }

  async list(req: FsListRequest): Promise<FsListResponse> {
    const abs = await this.resolveWithin(req.path);
    const rel = this.toRel(abs);

    let topStat: HostFileStat;
    try {
      topStat = await this.hostFs.stat(abs);
    } catch (error) {
      throw mapFsError(error, req.path);
    }
    if (!topStat.isDirectory) {
      throw new Error2(ErrorCodes.FS_PATH_NOT_FOUND, `path not found: ${req.path}`, {
        details: { path: req.path },
      });
    }

    const gitignore = req.follow_gitignore ? await this.matcher() : undefined;

    const items: FsEntry[] = [];
    const childrenByPath: Record<string, FsEntry[]> = {};
    let truncated = false;

    interface QueueEntry {
      readonly relPath: string;
      readonly depthRemaining: number;
    }
    const queue: QueueEntry[] = [
      { relPath: rel === '.' ? '' : rel, depthRemaining: req.depth },
    ];

    interface Child {
      readonly name: string;
      readonly relPath: string;
      readonly stat: HostFileStat;
    }

    while (queue.length > 0) {
      const entry = queue.shift()!;
      let names: readonly string[];
      try {
        names = (await this.hostFs.readdir(this.absOf(entry.relPath))).map((e) => e.name);
      } catch (error) {
        if (entry.relPath === (rel === '.' ? '' : rel)) {
          throw mapFsError(error, req.path);
        }
        continue;
      }

      const visible: Child[] = [];
      for (const name of names) {
        if (!req.show_hidden && isHidden(name)) continue;
        const childRel = entry.relPath === '' ? name : `${entry.relPath}/${name}`;
        if (gitignore && (gitignore.ignores(childRel) || gitignore.ignores(`${childRel}/`))) {
          continue;
        }
        if (req.exclude_globs && matchesAnyGlob(childRel, req.exclude_globs)) continue;
        const st = await this.hostFs.lstat(this.absOf(childRel)).catch(() => undefined);
        if (st === undefined) continue;
        visible.push({ name, relPath: childRel, stat: st });
      }

      sortChildren(visible, req.sort);

      const parentKey = entry.relPath === '' ? '.' : entry.relPath;
      const bucket: FsEntry[] = [];
      for (const child of visible) {
        if (items.length >= req.limit && entry.depthRemaining === req.depth) {
          truncated = true;
          break;
        }
        const fsEntry = buildFsEntry(child.relPath, child.name, child.stat, false);
        if (entry.depthRemaining === req.depth) {
          items.push(fsEntry);
        }
        bucket.push(fsEntry);
        if (child.stat.isDirectory && entry.depthRemaining > 1) {
          queue.push({ relPath: child.relPath, depthRemaining: entry.depthRemaining - 1 });
        }
      }

      if (entry.depthRemaining < req.depth) {
        childrenByPath[parentKey] = bucket;
      }
    }

    const response: FsListResponse = { items, truncated };
    if (Object.keys(childrenByPath).length > 0) {
      response.children_by_path = childrenByPath;
    }
    return response;
  }

  async read(req: FsReadRequest): Promise<FsReadResponse> {
    const abs = await this.resolveWithin(req.path);
    const rel = this.toRel(abs);

    let st: HostFileStat;
    try {
      st = await this.hostFs.stat(abs);
    } catch (error) {
      throw mapFsError(error, req.path);
    }
    if (st.isDirectory) {
      throw new Error2(ErrorCodes.FS_IS_DIRECTORY, `path is a directory: ${req.path}`, {
        details: { path: req.path },
      });
    }
    if (st.size > FS_READ_MAX_BYTES) {
      throw new Error2(
        ErrorCodes.FS_TOO_LARGE,
        `file too large: ${req.path} (${st.size} bytes > ${FS_READ_MAX_BYTES})`,
        { details: { path: req.path, size: st.size } },
      );
    }

    const sampleSize = Math.min(FS_BINARY_SAMPLE_BYTES, st.size);
    const sample =
      sampleSize === 0 ? new Uint8Array() : await this.hostFs.readBytes(abs, sampleSize);
    const classification = classifyTextSample(sample);
    const transcodeEncoding =
      !classification.isBinary && classification.encoding !== 'utf-8' && req.encoding !== 'base64'
        ? classification.encoding
        : undefined;
    const isBinary =
      classification.isBinary ||
      (classification.encoding !== 'utf-8' && transcodeEncoding === undefined);

    if (isBinary && req.encoding === 'utf-8') {
      throw new Error2(ErrorCodes.FS_IS_BINARY, `file is binary: ${req.path}`, {
        details: { path: req.path },
      });
    }

    let totalLength = st.size;
    let decodedBytes: Uint8Array | undefined;
    if (transcodeEncoding !== undefined) {
      decodedBytes = Buffer.from(
        decodeUtfText(await this.hostFs.readBytes(abs), transcodeEncoding),
        'utf-8',
      );
      totalLength = decodedBytes.length;
    }

    const effectiveLength = Math.min(req.length, totalLength - req.offset);
    let bytes: Uint8Array;
    if (effectiveLength <= 0) {
      bytes = new Uint8Array();
    } else if (decodedBytes !== undefined) {
      bytes = decodedBytes.subarray(req.offset, req.offset + effectiveLength);
    } else {
      const window = await this.hostFs.readBytes(abs, req.offset + effectiveLength);
      bytes = window.subarray(req.offset, req.offset + effectiveLength);
    }

    const encoding: 'utf-8' | 'base64' =
      req.encoding === 'base64' || (req.encoding === 'auto' && isBinary) ? 'base64' : 'utf-8';
    const truncated = req.offset + effectiveLength < totalLength;
    const content =
      encoding === 'utf-8'
        ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes, { stream: truncated })
        : Buffer.from(bytes).toString('base64');

    const out: FsReadResponse = {
      path: rel,
      content,
      encoding,
      size: st.size,
      truncated,
      etag: buildEtag(st),
      mime: guessMime(rel, isBinary),
      is_binary: isBinary,
    };
    const languageId = encoding === 'utf-8' ? guessLanguageId(rel) : undefined;
    if (languageId !== undefined) out.language_id = languageId;
    if (encoding === 'utf-8') out.line_count = countLines(content);
    return out;
  }

  async listMany(req: FsListManyRequest): Promise<FsListManyResponse> {
    const results: Record<string, FsEntry[]> = {};
    const partialErrors: Record<string, { code: number; msg: string }> = {};
    const truncatedPaths: string[] = [];

    await Promise.all(
      req.paths.map(async (p) => {
        try {
          const sub = await this.list({
            path: p,
            depth: req.depth,
            limit: req.limit,
            show_hidden: req.show_hidden,
            follow_gitignore: req.follow_gitignore,
            exclude_globs: req.exclude_globs,
            sort: req.sort,
            include_git_status: req.include_git_status,
          });
          results[p] = sub.items;
          if (sub.truncated) truncatedPaths.push(p);
        } catch (error) {
          if (error instanceof Error2 && error.code === ErrorCodes.FS_PATH_ESCAPES) throw error;
          partialErrors[p] = toWireError(error);
        }
      }),
    );

    const out: FsListManyResponse = { results };
    if (truncatedPaths.length > 0) out.truncated_paths = truncatedPaths;
    if (Object.keys(partialErrors).length > 0) out.partial_errors = partialErrors;
    return out;
  }

  async stat(req: FsStatRequest): Promise<FsStatResponse> {
    const abs = await this.resolveWithin(req.path);
    const rel = this.toRel(abs);
    let st: HostFileStat;
    try {
      st = await this.hostFs.lstat(abs);
    } catch (error) {
      throw mapFsError(error, req.path);
    }
    const name = rel === '.' ? this.path.basename(this.workDir) : this.path.basename(abs);
    return buildFsEntry(rel, name, st, true);
  }

  async statMany(req: FsStatManyRequest): Promise<FsStatManyResponse> {
    const resolved = await Promise.all(
      req.paths.map(async (p) => {
        const abs = await this.resolveWithin(p);
        return { raw: p, rel: this.toRel(abs), abs };
      }),
    );

    const entries: Record<string, FsEntry | null> = {};
    await Promise.all(
      resolved.map(async ({ raw, rel, abs }) => {
        try {
          const st = await this.hostFs.lstat(abs);
          const name = rel === '.' ? this.path.basename(this.workDir) : this.path.basename(abs);
          entries[raw] = buildFsEntry(rel, name, st, false);
        } catch {
          entries[raw] = null;
        }
      }),
    );
    return { entries };
  }

  async mkdir(req: FsMkdirRequest): Promise<FsMkdirResponse> {
    const abs = await this.resolveWithin(req.path);
    const rel = this.toRel(abs);
    try {
      await this.hostFs.mkdir(abs, { recursive: req.recursive });
    } catch (error) {
      const code = errnoCode(error);
      if (code === 'EEXIST') {
        throw new Error2(ErrorCodes.FS_ALREADY_EXISTS, `path already exists: ${req.path}`, {
          details: { path: req.path },
        });
      }
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new Error2(ErrorCodes.FS_PATH_NOT_FOUND, `parent not found: ${req.path}`, {
          details: { path: req.path },
        });
      }
      throw error;
    }
    const st = await this.hostFs.lstat(abs);
    return buildFsEntry(rel, this.path.basename(abs), st, false);
  }

  async resolvePath(relPath: string): Promise<FsPathResolved> {
    const abs = await this.resolveWithin(relPath);
    const rel = this.toRel(abs);
    let st: HostFileStat;
    try {
      st = await this.hostFs.lstat(abs);
    } catch (error) {
      throw mapFsError(error, relPath);
    }
    return { absolute: abs, relative: rel, isDirectory: st.isDirectory };
  }

  async resolveDownload(relPath: string): Promise<FsDownloadResolved> {
    const abs = await this.resolveWithin(relPath);
    const rel = this.toRel(abs);
    let st: HostFileStat;
    try {
      st = await this.hostFs.stat(abs);
    } catch (error) {
      throw mapFsError(error, relPath);
    }
    if (st.isDirectory) {
      throw new Error2(ErrorCodes.FS_IS_DIRECTORY, `path is a directory: ${relPath}`, {
        details: { path: relPath },
      });
    }
    const sampleSize = Math.min(FS_BINARY_SAMPLE_BYTES, st.size);
    const sample =
      sampleSize === 0 ? new Uint8Array() : await this.hostFs.readBytes(abs, sampleSize);
    const classification = classifyTextSample(sample);
    const isBinary = classification.isBinary || classification.encoding !== 'utf-8';
    return {
      absolute: abs,
      relative: rel,
      size: st.size,
      etag: buildEtag(st),
      mime: guessMime(rel, isBinary),
      modifiedAt: new Date(st.mtimeMs ?? 0),
    };
  }

  private pathIndex(): WorkspacePathIndex | undefined {
    return this.resolver.inspect({ workspaceId: this.workspaceId, runtimeId: this.runtimeId }).pathIndex;
  }

  private async indexedSearch(req: FsSearchRequest, signal?: AbortSignal): Promise<FsSearchResponse | undefined> {
    if (!req.follow_gitignore || req.query === '' || req.cursor !== undefined && !req.cursor.startsWith('pi1_')) return undefined;
    await this.searchDirectory('', req.cursor !== undefined, signal);
    const index = this.pathIndex();
    await index?.whenSettled();
    const snapshot = index?.snapshot();
    if (index === undefined || snapshot === undefined) {
      if (req.cursor?.startsWith('pi1_')) throw invalidSearchCursor();
      return undefined;
    }
    const binding = JSON.stringify([this.workDir, req.query, req.limit, req.include_globs, req.exclude_globs]);
    let offset = 0;
    if (req.cursor !== undefined) {
      let cursor: { revision: number; binding: string; offset: number };
      try { cursor = JSON.parse(Buffer.from(req.cursor.slice(4), 'base64url').toString('utf8')) as typeof cursor; }
      catch { throw invalidSearchCursor(); }
      if (cursor.revision !== snapshot.revision || cursor.binding !== binding || !Number.isSafeInteger(cursor.offset) || cursor.offset < 0) throw invalidSearchCursor();
      offset = cursor.offset;
    }
    const normalizedQuery = req.query.replaceAll('\\', '/');
    const queryLower = normalizedQuery.toLowerCase();
    const pathMode = normalizedQuery.includes('/');
    const candidates = index.fuzzy(normalizedQuery, pathMode)!.filter(entry =>
      !entry.sensitive &&
      (req.include_globs === undefined || matchesAnyGlob(entry.path, req.include_globs)) &&
      (req.exclude_globs === undefined || !matchesAnyGlob(entry.path, req.exclude_globs)));
    const items = candidates.slice(offset, offset + req.limit).map(entry => ({ path: entry.path, name: entry.name,
      kind: entry.kind, score: computeFuzzyScore(pathMode ? entry.path : entry.name, queryLower),
      match_positions: computeMatchPositions(entry.path, queryLower) }));
    const next = offset + items.length;
    const next_cursor = next < candidates.length ? `pi1_${Buffer.from(JSON.stringify({ revision: snapshot.revision, binding, offset: next })).toString('base64url')}` : undefined;
    signal?.throwIfAborted();
    return { items, truncated: next_cursor !== undefined, next_cursor, sort_scope: 'page' };
  }

  async search(req: FsSearchRequest, signal?: AbortSignal): Promise<FsSearchResponse> {
    signal?.throwIfAborted();
    const indexed = await this.indexedSearch(req, signal);
    if (indexed !== undefined) return indexed;
    const query = req.query.replaceAll('\\', '/').toLowerCase();
    const pathMode = query.includes('/');
    const rules = req.follow_gitignore ? (await this.readRootGitignore()) ?? '' : '';
    signal?.throwIfAborted();
    const matcher = req.follow_gitignore ? ignore().add('.git/').add(rules) : undefined;
    const binding = JSON.stringify([this.workDir, this.runtimeId, query, req.limit, req.follow_gitignore, req.include_globs ?? null, req.exclude_globs ?? null, rules]);
    const stack = readSearchCursor(req.cursor, binding, this.path.separator);
    if (query === '' && stack.length !== 1) throw invalidSearchCursor();
    for (const frame of stack.slice(0, -1)) {
      signal?.throwIfAborted();
      const { stat } = await this.searchDirectory(frame.path, req.cursor !== undefined, signal);
      signal?.throwIfAborted();
      if (!stat.isDirectory || stat.isSymbolicLink || (matcher && frame.path !== '' && matcher.ignores(`${frame.path}/`))) throw invalidSearchCursor();
      if (frame.mtime !== undefined && (frame.mtime !== stat.mtimeMs || frame.ino !== stat.ino)) throw invalidSearchCursor();
    }
    const items: FsSearchHit[] = [];
    let visited = 0;
    let directories = 0;
    const loaded = new Map<string, readonly HostDirEntry[]>();
    while (stack.length > 0 && visited < 256 && directories < 32 && items.length < req.limit) {
      signal?.throwIfAborted();
      const frame = stack.at(-1)!;
      let entries = loaded.get(frame.path);
      if (entries === undefined) {
        const { abs, stat } = await this.searchDirectory(frame.path, req.cursor !== undefined, signal);
        signal?.throwIfAborted();
        if (!stat.isDirectory || stat.isSymbolicLink || (matcher && frame.path !== '' && matcher.ignores(`${frame.path}/`))) throw invalidSearchCursor();
        if (frame.mtime !== undefined && (frame.mtime !== stat.mtimeMs || frame.ino !== stat.ino)) throw invalidSearchCursor();
        frame.mtime = stat.mtimeMs;
        frame.ino = stat.ino;
        try {
          entries = await this.hostFs.readdir(abs);
        } catch (error) {
          signal?.throwIfAborted();
          if (req.cursor !== undefined && isMissingPathError(error)) throw invalidSearchCursor();
          if (frame.path === '') throw mapFsError(error, '.');
          stack.pop();
          directories += 1;
          continue;
        }
        signal?.throwIfAborted();
        entries = [...entries].toSorted((a, b) => a.name.localeCompare(b.name));
        loaded.set(frame.path, entries);
        directories += 1;
      }
      if (frame.offset >= entries.length) {
        stack.pop();
        continue;
      }
      const entry = entries[frame.offset++]!;
      visited += 1;
      const relPath = frame.path === '' ? entry.name : `${frame.path}/${entry.name}`;
      const isDir = entry.isDirectory && !entry.isSymbolicLink;
      if (VCS_METADATA_DIRS.has(entry.name.toLowerCase()) || (query === '' && isHidden(entry.name)) || (!isDir && isSensitiveFile(relPath))) continue;
      if (matcher?.ignores(isDir ? `${relPath}/` : relPath)) continue;
      if (isDir && query !== '') stack.push({ path: relPath, offset: 0 });
      if (req.include_globs && !matchesAnyGlob(relPath, req.include_globs)) continue;
      if (req.exclude_globs && matchesAnyGlob(relPath, req.exclude_globs)) continue;
      const score = query === '' ? 1 : computeFuzzyScore(pathMode ? relPath : entry.name, query);
      if (score <= 0) continue;
      items.push({
        path: relPath,
        name: entry.name,
        kind: entry.isSymbolicLink ? 'symlink' : isDir ? 'directory' : 'file',
        score,
        match_positions: query === '' ? [] : computeMatchPositions(relPath, query),
      });
    }
    while (stack.length > 0) {
      const frame = stack.at(-1)!;
      const entries = loaded.get(frame.path);
      if (entries === undefined || frame.offset < entries.length) break;
      stack.pop();
    }
    items.sort((a, b) => {
      if (query === '' && (a.kind === 'directory') !== (b.kind === 'directory')) return a.kind === 'directory' ? -1 : 1;
      return b.score - a.score || a.path.localeCompare(b.path);
    });
    signal?.throwIfAborted();
    const next_cursor = writeSearchCursor(stack, binding);
    return { items, truncated: next_cursor !== undefined, next_cursor, sort_scope: 'page' };
  }

  private async searchDirectory(rel: string, continued: boolean, signal?: AbortSignal): Promise<{ abs: string; stat: HostFileStat }> {
    signal?.throwIfAborted();
    const abs = this.absOf(rel);
    try {
      const real = await this.hostFs.realpath(abs);
      signal?.throwIfAborted();
      const roots = await this.realRoots(signal);
      if (!roots.some((root) => {
        const relative = this.path.relative(root, real);
        return relative === '' || (relative !== '..' && !relative.startsWith(`..${this.path.separator}`) && !this.path.isAbsolute(relative));
      })) throw invalidSearchCursor();
      signal?.throwIfAborted();
      const stat = rel === '' ? await this.hostFs.stat(abs) : await this.hostFs.lstat(abs);
      signal?.throwIfAborted();
      return { abs, stat };
    } catch (error) {
      signal?.throwIfAborted();
      if (continued && isMissingPathError(error)) throw invalidSearchCursor();
      throw mapFsError(error, rel || '.');
    }
  }

  async suggest(req: FsSuggestRequest, signal?: AbortSignal): Promise<FsSuggestResponse> {
    signal?.throwIfAborted();
    if (req.query === '') {
      const listed = await this.list({
        path: '.',
        depth: 1,
        limit: SEARCH_HARD_CAP,
        show_hidden: req.show_hidden,
        follow_gitignore: req.follow_gitignore,
        exclude_globs: req.exclude_globs,
        sort: 'type_first',
        include_git_status: false,
      });
      signal?.throwIfAborted();
      const filtered = listed.items
        .filter((entry) => !VCS_METADATA_DIRS.has(entry.name) && (entry.kind === 'directory' || !isSensitiveFile(entry.path)))
        .filter(
          (entry) =>
            req.include_globs === undefined || matchesAnyGlob(entry.path, req.include_globs),
        );
      const items = filtered.slice(0, req.limit).map((entry) => ({
        path: entry.path,
        name: entry.name,
        kind: entry.kind,
        score: 1,
        match_positions: [],
      }));
      return { items, truncated: listed.truncated || filtered.length > req.limit };
    }

    const queryLower = req.query.replaceAll('\\', '/').toLowerCase();
    const pathSegments = queryLower.includes('/')
      ? queryLower.split('/').filter((seg) => seg.length > 0)
      : [];
    if (queryLower.includes('/') && pathSegments.length === 0) {
      return { items: [], truncated: false };
    }
    const query: SuggestQuery = {
      nameQuery: queryLower,
      pathSegments,
      showHidden: req.show_hidden,
      followGitignore: req.follow_gitignore,
      includeGlobs: req.include_globs,
      excludeGlobs: req.exclude_globs,
    };
    const cap = req.limit;
    const index = req.follow_gitignore ? this.pathIndex() : undefined;
    await index?.whenSettled();
    signal?.throwIfAborted();
    const revision = index?.snapshot()?.revision;
    const cacheKey = JSON.stringify(req);
    const cached = this.indexedSuggestCache.get(cacheKey);
    if (revision !== undefined && cached?.revision === revision) return cached.response;
    const candidates = index?.fuzzy(pathSegments.length > 0 ? pathSegments.join('/') : queryLower, pathSegments.length > 0);
    if (candidates !== undefined) {
      const top = new SuggestTopHeap(cap);
      let matched = 0;
      for (const entry of candidates) {
        const candidate = evaluateSuggestCandidate(entry.path, entry.kind, query);
        if (candidate === null) continue;
        matched++;
        top.push(candidate);
      }
      const response = { items: top.drain().map(candidate => ({ path: candidate.path, name: candidate.name,
        kind: candidate.kind, score: candidate.score, match_positions: [...candidate.positions] })), truncated: matched > cap };
      if (this.indexedSuggestCache.size >= 32) this.indexedSuggestCache.delete(this.indexedSuggestCache.keys().next().value!);
      this.indexedSuggestCache.set(cacheKey, { revision: revision!, response });
      return response;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SUGGEST_TIMEOUT_MS);
    timer.unref?.();
    const combined = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
    try {
      let resolution: RgResolution | null = null;
      try {
        resolution = await this.resolveRg();
      } catch {
        resolution = null;
      }
      signal?.throwIfAborted();
      let response: FsSuggestResponse;
      if (resolution !== null) {
        try {
          response = await this.suggestWithRg(query, cap, combined, resolution.path);
        } catch (error) {
          signal?.throwIfAborted();
          if (combined.aborted) throw error;
          this.telemetry.track2('fs_suggest_node_fallback', { reason: 'rg_error' });
          response = await this.suggestWithNode(query, cap, combined);
        }
      } else {
        this.telemetry.track2('fs_suggest_node_fallback', { reason: 'rg_missing' });
        response = await this.suggestWithNode(query, cap, combined);
      }
      signal?.throwIfAborted();
      return response;
    } finally {
      clearTimeout(timer);
    }
  }

  private async suggestWithRg(
    query: SuggestQuery,
    cap: number,
    signal: AbortSignal,
    rgBinary: string,
  ): Promise<FsSuggestResponse> {
    const args = ['--files'];
    if (query.followGitignore) {
      args.push('--no-require-git');
    } else {
      args.push('--no-ignore');
    }
    if (query.showHidden) args.push('--hidden');
    for (const dir of VCS_METADATA_DIRS) args.push('-g', `!${dir}`, '-g', `!${dir}/**`);

    const lease = this.resolver.acquire(
      { workspaceId: this.workspaceId, runtimeId: this.runtimeId },
      ['process'],
    );
    const proc = await lease.runtime.process!.spawn(rgBinary, args, { cwd: this.workDir }).catch((error: unknown) => {
      lease.dispose();
      throw error;
    });

    const top = new SuggestTopHeap(cap);
    const seenDirs = new Set<string>();
    let matched = 0;
    let killed = false;
    const kill = (): void => {
      if (killed) return;
      killed = true;
      proc.kill('SIGKILL').catch(() => undefined);
    };
    const onAbort = (): void => kill();
    if (signal.aborted) kill();
    else signal.addEventListener('abort', onAbort, { once: true });

    const handleLine = (raw: string): void => {
      let line = raw;
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (this.path.separator === '\\') line = line.replaceAll('\\', '/');
      if (line.startsWith('./')) line = line.slice(2);
      if (line.length === 0) return;
      const file = evaluateSuggestCandidate(line, 'file', query);
      if (file !== null) {
        matched += 1;
        top.push(file);
      }
      let slash = line.lastIndexOf('/');
      while (slash > 0) {
        const dir = line.slice(0, slash);
        if (!seenDirs.has(dir)) {
          seenDirs.add(dir);
          const candidate = evaluateSuggestCandidate(dir, 'directory', query);
          if (candidate !== null) {
            matched += 1;
            top.push(candidate);
          }
        }
        slash = line.lastIndexOf('/', slash - 1);
      }
    };

    let stdoutBuf = '';
    const drainStdout = async (): Promise<void> => {
      proc.stdout.setEncoding('utf-8');
      try {
        for await (const chunk of proc.stdout) {
          stdoutBuf += chunk as string;
          let nl = stdoutBuf.indexOf('\n');
          while (nl >= 0) {
            handleLine(stdoutBuf.slice(0, nl));
            stdoutBuf = stdoutBuf.slice(nl + 1);
            nl = stdoutBuf.indexOf('\n');
          }
        }
        if (stdoutBuf.length > 0) handleLine(stdoutBuf);
      } catch (error) {
        if (!(killed && isPrematureCloseError(error))) throw error;
      }
    };

    let exitCode: number;
    try {
      [, , exitCode] = await Promise.all([
        drainStdout(),
        readStream(proc.stderr),
        proc.wait().catch(() => -1),
      ]);
    } finally {
      signal.removeEventListener('abort', onAbort);
      try {
        void proc.dispose();
      } catch {
      }
      lease.dispose();
    }

    if (!killed && exitCode !== 0 && exitCode !== 1) {
      throw new Error(`rg --files exited with code ${exitCode}`);
    }

    const items = top.drain().map((candidate) => ({
      path: candidate.path,
      name: candidate.name,
      kind: candidate.kind,
      score: candidate.score,
      match_positions: [...candidate.positions],
    }));
    return { items, truncated: matched > cap || signal.aborted };
  }

  private async suggestWithNode(
    query: SuggestQuery,
    cap: number,
    signal: AbortSignal,
  ): Promise<FsSuggestResponse> {
    const matcher = query.followGitignore ? await this.matcher() : undefined;
    const top = new SuggestTopHeap(cap);
    let matched = 0;
    try {
      await this.walk('', matcher, async (relPath, _name, kind) => {
        if (signal.aborted) throw SUGGEST_WALK_ABORTED;
        const candidate = evaluateSuggestCandidate(relPath, kind, query);
        if (candidate === null) return;
        matched += 1;
        top.push(candidate);
      });
    } catch (error) {
      if (error !== SUGGEST_WALK_ABORTED) throw error;
    }
    const items = top.drain().map((candidate) => ({
      path: candidate.path,
      name: candidate.name,
      kind: candidate.kind,
      score: candidate.score,
      match_positions: [...candidate.positions],
    }));
    return { items, truncated: matched > cap || signal.aborted };
  }

  async grep(req: FsGrepRequest, signal?: AbortSignal): Promise<FsGrepResponse> {
    signal?.throwIfAborted();
    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GREP_TIMEOUT_MS);
    timer.unref?.();
    const combined = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal]);
    try {
      const resolution = await this.resolveRg();
      signal?.throwIfAborted();
      let response: FsGrepResponse;
      if (resolution !== null) {
        response = await this.grepWithRg(req, combined, startedAt, resolution.path, signal);
      } else {
        this.telemetry.track2('fs_grep_node_fallback', { reason: 'rg_missing' });
        response = await this.grepWithNode(req, combined, startedAt);
      }
      signal?.throwIfAborted();
      return response;
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async gitStatus(req: FsGitStatusRequest): Promise<FsGitStatusResponse> {
    let filter: Set<string> | undefined;
    if (req.paths !== undefined && req.paths.length > 0) {
      filter = new Set();
      for (const p of req.paths) {
        filter.add(this.toRel(await this.resolveWithin(p)));
      }
    }

    return this.git.status(filter);
  }

  async diff(req: FsDiffRequest): Promise<FsDiffResponse> {
    const abs = await this.resolveWithin(req.path);
    return this.git.diff(this.toRel(abs), abs);
  }

  private async grepWithRg(
    req: FsGrepRequest,
    signal: AbortSignal,
    startedAt: number,
    rgPath: string,
    cancel?: AbortSignal,
  ): Promise<FsGrepResponse> {
    const args = ['--json'];
    if (req.context_lines > 0) {
      args.push('--context', String(req.context_lines));
    }
    if (!req.case_sensitive) args.push('--ignore-case');
    if (!req.regex) args.push('--fixed-strings');
    if (req.follow_gitignore) {
      args.push('--no-require-git');
    } else {
      args.push('--no-ignore');
    }
    if (req.include_globs) {
      for (const g of req.include_globs) args.push('--glob', g);
    }
    if (req.exclude_globs) {
      for (const g of req.exclude_globs) args.push('--glob', `!${g}`);
    }
    args.push('--max-count', String(req.max_matches_per_file));
    const index = this.pathIndex();
    await index?.whenSettled();
    cancel?.throwIfAborted();
    const snapshot = index?.snapshot();
    let candidates = req.follow_gitignore && req.include_globs === undefined && req.exclude_globs === undefined && snapshot !== undefined
      ? await index?.trigram?.candidates(snapshot, req.pattern, !req.regex, !req.case_sensitive) : undefined;
    cancel?.throwIfAborted();
    candidates = candidates?.filter(path => !path.split('/').some(segment => segment.startsWith('.')));
    if (candidates !== undefined && candidates.reduce((length, path) => length + path.length + 3, 0) > 16_000) candidates = undefined;
    if (candidates?.length === 0) return { files: [], files_scanned: 0, truncated: false, elapsed_ms: Date.now() - startedAt };
    args.push('--', req.pattern, ...(candidates ?? ['.']));

    const lease = this.resolver.acquire({ workspaceId: this.workspaceId, runtimeId: this.runtimeId }, ['process']);
    const proc = await lease.runtime.process!.spawn(rgPath, args, { cwd: this.workDir }).catch((error: unknown) => {
      lease.dispose();
      throw error;
    });

    const acc = new RgJsonAccumulator(req);
    let killed = false;
    const kill = (): void => {
      if (killed) return;
      killed = true;
      proc.kill('SIGKILL').catch(() => undefined);
    };
    const onAbort = (): void => kill();
    if (signal.aborted) kill();
    else signal.addEventListener('abort', onAbort, { once: true });

    let stdoutBuf = '';
    const drainStdout = async (): Promise<void> => {
      proc.stdout.setEncoding('utf-8');
      try {
        for await (const chunk of proc.stdout) {
          stdoutBuf += chunk as string;
          let nl = stdoutBuf.indexOf('\n');
          while (nl >= 0) {
            const line = stdoutBuf.slice(0, nl);
            stdoutBuf = stdoutBuf.slice(nl + 1);
            if (line.length > 0) {
              acc.feed(line);
              if (acc.capped) kill();
            }
            nl = stdoutBuf.indexOf('\n');
          }
        }
        if (stdoutBuf.length > 0) acc.feed(stdoutBuf);
      } catch (error) {
        if (!(killed && isPrematureCloseError(error))) throw error;
      }
    };

    try {
      await Promise.all([drainStdout(), readStream(proc.stderr), proc.wait().catch(() => -1)]);
    } finally {
      signal.removeEventListener('abort', onAbort);
      try {
        void proc.dispose();
      } catch {
      }
      lease.dispose();
    }

    return acc.finish(signal.aborted, Date.now() - startedAt);
  }

  private async grepWithNode(
    req: FsGrepRequest,
    signal: AbortSignal,
    startedAt: number,
  ): Promise<FsGrepResponse> {
    const matcher = req.follow_gitignore ? await this.matcher() : undefined;
    const re = compileGrepPattern(req);

    const files: FsGrepFileHit[] = [];
    let filesScanned = 0;
    let totalMatches = 0;
    let truncated = false;

    const filePaths: string[] = [];
    try {
      await this.walk('', matcher, async (rel, _name, kind) => {
        if (signal.aborted) throw GREP_WALK_ABORTED;
        if (kind !== 'file') return;
        if (req.include_globs && !matchesAnyGlob(rel, req.include_globs)) return;
        if (req.exclude_globs && matchesAnyGlob(rel, req.exclude_globs)) return;
        filePaths.push(rel);
      });
    } catch (error) {
      if (error !== GREP_WALK_ABORTED) throw error;
      if (filePaths.length === 0) {
        throw new Error2(ErrorCodes.FS_GREP_TIMEOUT, `grep timed out after ${Date.now() - startedAt}ms`);
      }
    }

    for (const rel of filePaths) {
      if (signal.aborted) {
        if (totalMatches === 0 && filesScanned === 0) {
          throw new Error2(ErrorCodes.FS_GREP_TIMEOUT, `grep timed out after ${Date.now() - startedAt}ms`);
        }
        truncated = true;
        break;
      }
      if (filesScanned >= req.max_files) {
        truncated = true;
        break;
      }
      filesScanned += 1;
      let content: string;
      try {
        content = await this.hostFs.readText(this.absOf(rel));
      } catch {
        continue;
      }
      const lines = content.split(/\r?\n/);
      const matches: FsGrepMatch[] = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        re.lastIndex = 0;
        const m = re.exec(line);
        if (m === null) continue;
        if (matches.length >= req.max_matches_per_file) break;
        const before: string[] = [];
        for (let k = Math.max(0, i - req.context_lines); k < i; k++) {
          before.push(lines[k] ?? '');
        }
        const after: string[] = [];
        for (let k = i + 1; k < Math.min(lines.length, i + 1 + req.context_lines); k++) {
          after.push(lines[k] ?? '');
        }
        matches.push({ line: i + 1, col: m.index + 1, text: line, before, after });
        totalMatches += 1;
        if (totalMatches >= req.max_total_matches) {
          truncated = true;
          break;
        }
      }
      if (matches.length > 0) {
        files.push({ path: rel, matches });
      }
      if (totalMatches >= req.max_total_matches) break;
    }

    return { files, files_scanned: filesScanned, truncated, elapsed_ms: Date.now() - startedAt };
  }

  private async walk(
    rootRel: string,
    matcher: Ignore | undefined,
    visit: (
      relPath: string,
      name: string,
      kind: 'file' | 'directory' | 'symlink',
    ) => Promise<void>,
    depth = 0,
  ): Promise<void> {
    if (depth > WALK_MAX_DEPTH) return;
    let entries: readonly HostDirEntry[];
    try {
      entries = await this.hostFs.readdir(this.absOf(rootRel));
    } catch {
      return;
    }
    for (const entry of entries) {
      const { name } = entry;
      if (VCS_METADATA_DIRS.has(name.toLowerCase())) continue;
      const childRel = rootRel === '' ? name : `${rootRel}/${name}`;
      const isDir = entry.isDirectory && entry.isSymbolicLink !== true;
      if (matcher) {
        const probe = isDir ? `${childRel}/` : childRel;
        if (matcher.ignores(probe)) continue;
      }
      const kind: 'file' | 'directory' | 'symlink' = entry.isSymbolicLink
        ? 'symlink'
        : isDir
          ? 'directory'
          : 'file';
      await visit(childRel, name, kind);
      if (isDir) {
        await this.walk(childRel, matcher, visit, depth + 1);
      }
    }
  }

  private async readRootGitignore(): Promise<string | undefined> {
    try {
      return await this.hostFs.readText(this.path.join(this.workDir, '.gitignore'));
    } catch {
      const entries = await this.hostFs.readdir(this.workDir).catch(() => []);
      const match = entries.find((entry) => entry.isFile && entry.name.toLowerCase() === '.gitignore');
      if (match === undefined || match.name === '.gitignore') return undefined;
      return this.hostFs.readText(this.path.join(this.workDir, match.name)).catch(() => undefined);
    }
  }

  private async matcher(): Promise<Ignore | undefined> {
    const cwd = this.workDir;
    const cached = this.gitignoreCache.get(cwd);
    if (cached !== undefined) return cached;
    const ig = ignore();
    ig.add('.git/');
    const contents = await this.readRootGitignore();
    if (contents !== undefined) {
      ig.add(contents);
    }
    this.gitignoreCache.set(cwd, ig);
    return ig;
  }

  private async resolveRg(): Promise<RgResolution | null> {
    if (this.rgResolution !== undefined) return this.rgResolution;
    const lease = this.resolver.acquire({ workspaceId: this.workspaceId, runtimeId: this.runtimeId }, ['process']);
    const probe: RgProbe = {
      exec: (args) => runCommand(lease.runtime.process!, args, { cwd: this.workDir }),
    };
    const inherited = resolveSpaceInheritance(this.bootstrap).baseHomeDir;
    try {
      this.rgResolution = await ensureRgPath(
        probe,
        this.runtimeId === 'local'
          ? {
              allowCachedFallback: true,
              fallbackShareDirs: inherited === undefined ? undefined : [inherited],
            }
          : {},
      );
    } catch {
      this.rgResolution = null;
    } finally {
      lease.dispose();
    }
    return this.rgResolution;
  }

  private async realRoots(signal?: AbortSignal): Promise<readonly string[]> {
    const dirs = [this.workDir, ...this.workspaceDirs.additionalDirs.map((d) => this.path.resolve(d))];
    const key = dirs.join('\n');
    if (this.realRootsCache?.key === key) return this.realRootsCache.roots;
    const roots: string[] = [];
    for (const dir of dirs) {
      signal?.throwIfAborted();
      try {
        roots.push(await this.hostFs.realpath(dir));
      } catch {
        roots.push(dir);
      }
      signal?.throwIfAborted();
    }
    this.realRootsCache = { key, roots };
    return roots;
  }

  private async realpathExistingPrefix(abs: string): Promise<string> {
    const tail: string[] = [];
    let current = abs;
    for (let i = 0; i < 256; i++) {
      try {
        const real = await this.hostFs.realpath(current);
        return tail.length === 0 ? real : this.path.join(real, ...tail.toReversed());
      } catch (error) {
        if (!isMissingPathError(error)) throw error;
        const parent = this.path.dirname(current);
        if (parent === current) return abs;
        tail.push(this.path.basename(current));
        current = parent;
      }
    }
    return abs;
  }

  private async resolveWithin(inputPath: string): Promise<string> {
    if (inputPath === '' || inputPath === '/') {
      throw guiWorkspacePathError(inputPath, this.workDir, 'empty');
    }
    if (this.path.isAbsolute(inputPath)) {
      throw guiWorkspacePathError(inputPath, this.path.resolve(inputPath), 'absolute');
    }
    const segments = inputPath.split(/[/\\]+/);
    if (segments.some((s) => s === '..')) {
      throw guiWorkspacePathError(inputPath, this.resolvePathInput(inputPath), 'dotdot_segment');
    }
    const abs = this.resolvePathInput(inputPath);
    if (!this.isWithinWorkspace(abs)) {
      throw guiWorkspacePathError(inputPath, abs, 'resolved_outside');
    }
    const resolved = await this.realpathExistingPrefix(abs);
    const roots = await this.realRoots();
    if (!roots.some((root) => isInsideOrEqual(this.path, resolved, root))) {
      throw guiWorkspacePathError(inputPath, resolved, 'symlink_outside');
    }
    return abs;
  }

  private toRel(abs: string): string {
    const cwd = this.workDir;
    if (abs === cwd) return '.';
    const rel = this.path.relative(cwd, abs);
    if (rel === '') return '.';
    return rel.split(this.path.separator).join('/');
  }
}

class RgJsonAccumulator {
  private readonly fileBuf = new Map<
    string,
    { matches: FsGrepMatch[]; pending: string[]; lastMatchLine: number }
  >();
  private readonly files: FsGrepFileHit[] = [];
  private totalMatches = 0;
  private filesScanned = 0;
  private truncated = false;

  constructor(private readonly req: FsGrepRequest) {}

  get capped(): boolean {
    return (
      this.totalMatches >= this.req.max_total_matches || this.filesScanned >= this.req.max_files
    );
  }

  feed(line: string): void {
    let rec: RgJsonRecord;
    try {
      rec = JSON.parse(line) as RgJsonRecord;
    } catch {
      return;
    }
    const t = rec.type;
    if (t === 'begin') {
      const p = rgPath(rec.data?.path);
      if (p === undefined) return;
      if (this.filesScanned >= this.req.max_files) {
        this.truncated = true;
        return;
      }
      this.fileBuf.set(p, { matches: [], pending: [], lastMatchLine: -1 });
      this.filesScanned += 1;
    } else if (t === 'context') {
      const p = rgPath(rec.data?.path);
      if (p === undefined) return;
      const buf = this.fileBuf.get(p);
      if (buf === undefined) return;
      buf.pending.push(stripTrailingNewline(rgText(rec.data?.lines)));
      if (buf.pending.length > this.req.context_lines * 2) {
        buf.pending.shift();
      }
    } else if (t === 'match') {
      const p = rgPath(rec.data?.path);
      if (p === undefined) return;
      const buf = this.fileBuf.get(p);
      if (buf === undefined) return;
      if (this.totalMatches >= this.req.max_total_matches) {
        this.truncated = true;
        return;
      }
      if (buf.matches.length >= this.req.max_matches_per_file) return;
      const text = stripTrailingNewline(rgText(rec.data?.lines));
      const lineNo = rec.data?.line_number ?? 0;
      const col = (rec.data?.submatches?.[0]?.start ?? 0) + 1;
      const before = buf.pending.slice(-this.req.context_lines);
      buf.pending.length = 0;
      buf.matches.push({ line: lineNo, col, text, before, after: [] });
      buf.lastMatchLine = lineNo;
      this.totalMatches += 1;
      if (this.totalMatches >= this.req.max_total_matches) this.truncated = true;
    } else if (t === 'end') {
      const p = rgPath(rec.data?.path);
      if (p === undefined) return;
      this.finalize(p);
    }
  }

  finish(aborted: boolean, elapsedMs: number): FsGrepResponse {
    for (const p of this.fileBuf.keys()) {
      this.finalize(p);
    }
    let truncated = this.truncated;
    if (aborted) {
      if (this.totalMatches === 0 && this.filesScanned === 0) {
        throw new Error2(ErrorCodes.FS_GREP_TIMEOUT, `grep timed out after ${elapsedMs}ms`);
      }
      truncated = true;
    }
    return {
      files: this.files,
      files_scanned: this.filesScanned,
      truncated,
      elapsed_ms: elapsedMs,
    };
  }

  private finalize(p: string): void {
    const buf = this.fileBuf.get(p);
    if (buf === undefined) return;
    if (buf.matches.length > 0 && buf.pending.length > 0) {
      const last = buf.matches.at(-1)!;
      last.after = buf.pending.slice(0, this.req.context_lines);
    }
    if (buf.matches.length > 0) {
      this.files.push({ path: p, matches: buf.matches });
    }
    this.fileBuf.delete(p);
  }
}

function isHidden(name: string): boolean {
  return HIDDEN_NAME_RE.test(name) || MACOS_NOISE.has(name);
}

function isPrematureCloseError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE'
  );
}

function sortChildren(
  children: { name: string; stat: HostFileStat }[],
  sort: FsListRequest['sort'],
): void {
  const cmp = {
    type_first: (a: { name: string; stat: HostFileStat }, b: { name: string; stat: HostFileStat }) => {
      const ad = a.stat.isDirectory ? 0 : 1;
      const bd = b.stat.isDirectory ? 0 : 1;
      if (ad !== bd) return ad - bd;
      return a.name.localeCompare(b.name);
    },
    name_asc: (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name),
    name_desc: (a: { name: string }, b: { name: string }) => b.name.localeCompare(a.name),
    mtime_desc: (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name),
    size_desc: (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name),
  }[sort];
  children.sort(cmp);
}

function buildFsEntry(
  relPath: string,
  name: string,
  st: HostFileStat,
  withMime: boolean,
): FsEntry {
  const kind: FsEntry['kind'] = st.isSymbolicLink
    ? 'symlink'
    : st.isDirectory
      ? 'directory'
      : 'file';
  const entry: FsEntry = {
    path: relPath,
    name,
    kind,
    modified_at: new Date(st.mtimeMs ?? 0).toISOString(),
    etag: buildEtag(st),
  };
  if (kind === 'file') {
    entry.size = st.size;
  }
  if (withMime && kind === 'file') {
    entry.mime = guessMime(relPath, false);
    const lang = guessLanguageId(relPath);
    if (lang !== undefined) entry.language_id = lang;
  }
  return entry;
}

function errnoCode(err: unknown): string | undefined {
  const unwrapped = unwrapErrorCause(err);
  if (typeof unwrapped === 'object' && unwrapped !== null && 'code' in unwrapped) {
    const c = (unwrapped as { code: unknown }).code;
    return typeof c === 'string' ? c : undefined;
  }
  return undefined;
}

function isMissingPathError(err: unknown): boolean {
  if (isError2(err)) {
    return (
      err.code === ErrorCodes.OS_FS_NOT_FOUND || err.code === ErrorCodes.OS_FS_NOT_DIRECTORY
    );
  }
  const code = errnoCode(err);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isInsideOrEqual(path: RuntimePath, child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  if (rel === '') return true;
  if (rel.startsWith('..')) return false;
  if (path.isAbsolute(rel)) return false;
  return true;
}

function mapFsError(err: unknown, inputPath: string): Error {
  const code = errnoCode(err);
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new Error2(ErrorCodes.FS_PATH_NOT_FOUND, `path not found: ${inputPath}`, {
      details: { path: inputPath },
    });
  }
  return err instanceof Error ? err : new Error(String(err));
}

function toWireError(err: unknown): { code: number; msg: string } {
  if (err instanceof Error2) {
    switch (err.code) {
      case ErrorCodes.FS_PATH_NOT_FOUND:
        return { code: FsWireErrorCode.FS_PATH_NOT_FOUND, msg: err.message };
      case ErrorCodes.FS_IS_DIRECTORY:
        return { code: FsWireErrorCode.FS_IS_DIRECTORY, msg: err.message };
      case ErrorCodes.FS_IS_BINARY:
        return { code: FsWireErrorCode.FS_IS_BINARY, msg: err.message };
      case ErrorCodes.FS_TOO_LARGE:
        return { code: FsWireErrorCode.FS_TOO_LARGE, msg: err.message };
      case ErrorCodes.FS_TOO_MANY_RESULTS:
        return { code: FsWireErrorCode.FS_TOO_MANY_RESULTS, msg: err.message };
    }
  }
  return {
    code: FsWireErrorCode.INTERNAL_ERROR,
    msg: err instanceof Error ? err.message : 'internal error',
  };
}

