import { createHash } from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { dirname, isAbsolute, join, normalize, posix, relative, resolve, win32 } from 'node:path';
import { normalizeLiteral, tokenize } from '@kiki/lexical';
import {
  memoryGardenerProposalItemSchema,
  memoryGardenerProposeRequestSchema,
  memoryGardenerScanRequestSchema,
  type MemoryGardenerEvidence,
  type MemoryGardenerFinding,
  type MemoryGardenerFindingKind,
  type MemoryGardenerProposalItem,
  type MemoryGardenerProposalOutcome,
  type MemoryGardenerProposeRequest,
  type MemoryGardenerProposeResponse,
  type MemoryGardenerScanRequest,
  type MemoryGardenerScanResponse,
  type MemoryGardenerScopeSummary,
} from '@kiki/protocol';
import { createDecorator } from '#/_base/di/instantiation';
import { Disposable } from '#/_base/di/lifecycle';
import { registerScopedService, ScopeActivation } from '#/_base/di/scope';
import { isWorkDirKeyForRoot, workDirKeyAliases } from '#/_base/utils/workdir-slug';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IConfigService } from '#/app/config/config';
import { LifecycleScope } from '#/app/scopes';
import { ILogService } from '#/_base/log/log';
import { IWorkspacePersistence, type WorkspaceCatalog } from '#/app/workspace/workspacePersistence';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { MEMORY_SECTION, memoryEnabled, type MemoryConfig } from './configSection';
import { MemoryDomainError, memoryApplicability } from './memoryMetadata';
import { IMemoryScopes, type MemoryScope } from './memoryScopes';
import { IMemoryStore, type MemoryEntry } from './memoryStore';
import { isMemoryPortableForSync, isMemoryVisibleOnHost, resolveMemoryHostId, type ProjectBindingRecord } from './projectIdentityBindings';

/** Reserved Stage-2 read-only semantic finding contract. */
export interface MemoryGardenerSemanticFinding {
  readonly findingKind: MemoryGardenerFindingKind | 'conflict_flag';
  readonly targetId: string;
  readonly targetRevision: string;
  readonly survivorId?: string;
  readonly evidence: readonly MemoryGardenerEvidence[];
  readonly rationale: string;
}

/** Reserved Stage-2 read-only semantic analyzer interface with no write capabilities. */
export interface MemoryGardenerSemanticAnalyzer {
  analyze(input: {
    readonly scope: MemoryScope;
    readonly candidates: readonly Pick<
      MemoryEntry,
      'id' | 'type' | 'title' | 'body' | 'revision' | 'updated' | 'applicability' | 'validity' | 'basis'
    >[];
    readonly signal?: AbortSignal;
  }): Promise<readonly MemoryGardenerSemanticFinding[]>;
}

/** App-scoped deterministic memory audit and staged proposal service. */
export interface IMemoryGardenerService {
  readonly _serviceBrand: undefined;
  scan(input?: MemoryGardenerScanRequest, signal?: AbortSignal): Promise<MemoryGardenerScanResponse>;
  propose(input: MemoryGardenerProposeRequest, signal?: AbortSignal): Promise<MemoryGardenerProposeResponse>;
  lastScheduledScan(): MemoryGardenerScanResponse | undefined;
}

export const IMemoryGardenerService = createDecorator<IMemoryGardenerService>('memoryGardenerService');

interface TrackedGardenerProposal {
  readonly scopeKey: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly evidenceHash: string;
  readonly proposalId: string;
  readonly submittedAt: string;
}

interface DismissedGardenerTuple {
  readonly scopeKey: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly evidenceHash: string;
  readonly dismissedAt: string;
}

interface GardenerPersistedState {
  readonly version: 1;
  readonly lastScheduledScanAt?: string;
  readonly submitted: readonly TrackedGardenerProposal[];
  readonly dismissed: readonly DismissedGardenerTuple[];
}

interface AuthoritativeParagraph {
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly normalized: string;
  readonly tokens: ReadonlySet<string>;
}

interface ScopedActiveEntry {
  readonly scope: MemoryScope;
  readonly scopeKey: string;
  readonly entry: MemoryEntry;
}

interface AdmittedRoot {
  readonly rawPath: string;
  readonly rawKey: string;
  readonly realPath?: string;
  readonly realKey?: string;
  readonly rootErrorCode?: string;
}

type LocalContainmentResult =
  | { readonly kind: 'contained'; readonly resolvedPath: string }
  | { readonly kind: 'excluded' }
  | { readonly kind: 'outside_admitted_roots' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unverified' };

const GARDENER_STATE_SCOPE = 'memory/gardener';
const GARDENER_STATE_KEY = 'state.json';
const MAX_TRACKED_ITEMS = 2_000;
const MAX_AUTHORITATIVE_BYTES = 512 * 1024;
const MAX_TIMER_MS = 2_147_483_647;
const FAILED_SCAN_RETRY_MS = 3_600_000;
const DEFAULT_SOFT_CAPS: Readonly<Record<MemoryScope['kind'], number>> = {
  global: 30,
  workspace: 40,
  persona: 25,
  persona_workspace: 25,
};
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is', 'it', 'of', 'on', 'or',
  'that', 'the', 'this', 'to', 'was', 'with',
]);
const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;
const SESSION_REF_PATTERN = /^session_[a-z0-9-]+(?:\/[^\s]+)?$/i;
const UNC_OR_REMOTE_PATTERN = /^(?:\\\\|\/\/)/;
const WINDOWS_PATH_PATTERN = /\b([A-Za-z]:[\\/][^\s`'"()[\]{}<>,;]+)/g;
const POSIX_LOCAL_PATH_PATTERN = /(?:^|[\s`'"([<{])((?:\/Users|\/home|\/opt|\/etc|\/var)\/[^\s`'"()[\]{}<>,;]+)/g;
const HOST_LOCAL_ENDPOINT_PATTERN =
  /\b(?:(?:127\.0\.0\.1|localhost):\d{2,5}|(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?::\d{2,5})?)\b/gi;

const MAX_SYMLINK_HOPS = 16;
const REDACTED_OUTSIDE_ROOT_REF = '<redacted:outside_admitted_roots>';

function hashEvidence(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
}

function stripWinExtendedPrefix(value: string): string {
  return /^\\\\\?\\[A-Za-z]:[\\/]/.test(value) ? value.slice(4) : value;
}

function normalizePathPrefix(rawPath: string): string | undefined {
  const trimmed = stripWinExtendedPrefix(rawPath.trim());
  if (trimmed.length === 0) return undefined;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    let slashed = win32.normalize(trimmed).replaceAll('\\', '/').toLowerCase();
    if (!/^[a-z]:\/$/.test(slashed)) {
      slashed = slashed.replace(/\/+$/, '');
    }
    return slashed;
  }
  if (trimmed.startsWith('/')) {
    let normalized = posix.normalize(trimmed);
    if (normalized.length > 1) {
      normalized = normalized.replace(/\/+$/, '');
    }
    return normalized;
  }
  const resolved = normalize(resolve(trimmed));
  let slashed = resolved.replaceAll('\\', '/');
  if (process.platform === 'win32') {
    slashed = slashed.toLowerCase();
  }
  if (slashed.length > 1 && !/^[a-z]:\/$/i.test(slashed)) {
    slashed = slashed.replace(/\/+$/, '');
  }
  return slashed;
}

function isKeyWithinPrefix(candidateKey: string, prefixKey: string): boolean {
  if (prefixKey.length === 0) return false;
  if (candidateKey === prefixKey) return true;
  if (prefixKey.endsWith('/')) return candidateKey.startsWith(prefixKey);
  return candidateKey.startsWith(`${prefixKey}/`);
}

function isKeyWithinAnyPrefix(candidateKey: string, prefixes: ReadonlySet<string>): boolean {
  for (const prefix of prefixes) {
    if (isKeyWithinPrefix(candidateKey, prefix)) return true;
  }
  return false;
}

function isPathWithinAnyPrefix(candidatePath: string, prefixes: ReadonlySet<string>): boolean {
  const key = normalizePathPrefix(candidatePath);
  return key !== undefined && isKeyWithinAnyPrefix(key, prefixes);
}

function mapExcludedPrefixForRealRoot(excludedKey: string, rawRootKey: string, realRootKey: string): string | undefined {
  if (!isKeyWithinPrefix(excludedKey, rawRootKey)) return undefined;
  if (excludedKey === rawRootKey) return realRootKey;
  const suffix = rawRootKey.endsWith('/') ? excludedKey.slice(rawRootKey.length) : excludedKey.slice(rawRootKey.length + 1);
  return realRootKey.endsWith('/') ? `${realRootKey}${suffix}` : `${realRootKey}/${suffix}`;
}

function findMatchingAdmittedRoot(
  candidateKey: string,
  admittedRoots: readonly AdmittedRoot[],
): { readonly root: AdmittedRoot; readonly matchMode: 'raw' | 'real'; readonly matchedLength: number } | undefined {
  let best: { readonly root: AdmittedRoot; readonly matchMode: 'raw' | 'real'; readonly matchedLength: number } | undefined;
  for (const root of admittedRoots) {
    if (isKeyWithinPrefix(candidateKey, root.rawKey)) {
      if (best === undefined || root.rawKey.length > best.matchedLength) {
        best = { root, matchMode: 'raw', matchedLength: root.rawKey.length };
      }
    }
    if (root.realKey !== undefined && isKeyWithinPrefix(candidateKey, root.realKey)) {
      if (best === undefined || root.realKey.length > best.matchedLength) {
        best = { root, matchMode: 'real', matchedLength: root.realKey.length };
      }
    }
  }
  return best;
}

async function resolveContainedLocalPath(
  targetPath: string,
  admittedRoots: readonly AdmittedRoot[],
  excludedPrefixes: ReadonlySet<string>,
  remainingHops = MAX_SYMLINK_HOPS,
): Promise<LocalContainmentResult> {
  const cleanedTarget = stripWinExtendedPrefix(targetPath.trim());
  const candidateKey = normalizePathPrefix(cleanedTarget);
  if (candidateKey === undefined) return { kind: 'outside_admitted_roots' };
  if (isKeyWithinAnyPrefix(candidateKey, excludedPrefixes)) return { kind: 'excluded' };

  const matched = findMatchingAdmittedRoot(candidateKey, admittedRoots);
  if (matched === undefined) return { kind: 'outside_admitted_roots' };

  const { root, matchMode } = matched;
  if (root.realPath === undefined) {
    return root.rootErrorCode === 'ENOENT' || root.rootErrorCode === 'ENOTDIR'
      ? { kind: 'missing' }
      : { kind: 'unverified' };
  }

  const matchBase = matchMode === 'real' ? root.realPath : root.rawPath;
  const rel = relative(matchBase, normalize(cleanedTarget));
  if (rel.startsWith('..') || isAbsolute(rel)) return { kind: 'outside_admitted_roots' };
  const segments = rel.length === 0 ? [] : rel.split(/[\\/]+/).filter((seg) => seg.length > 0 && seg !== '.');
  if (segments.some((seg) => seg === '..')) return { kind: 'outside_admitted_roots' };

  let current = root.realPath;
  for (const segment of segments) {
    current = join(current, segment);
    const currentKey = normalizePathPrefix(current);
    if (currentKey !== undefined && isKeyWithinAnyPrefix(currentKey, excludedPrefixes)) {
      return { kind: 'excluded' };
    }
    let info: Awaited<ReturnType<typeof fsPromises.lstat>>;
    try {
      info = await fsPromises.lstat(current);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'unverified' };
    }
    if (info.isSymbolicLink()) {
      if (remainingHops <= 0) return { kind: 'unverified' };
      let rawLink: string;
      try {
        rawLink = await fsPromises.readlink(current);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'unverified' };
      }
      const cleanedLink = stripWinExtendedPrefix(rawLink.trim());
      if (UNC_OR_REMOTE_PATTERN.test(cleanedLink)) return { kind: 'outside_admitted_roots' };
      const resolvedLink = isAbsolute(cleanedLink) ? normalize(cleanedLink) : resolve(dirname(current), cleanedLink);
      const hop = await resolveContainedLocalPath(resolvedLink, admittedRoots, excludedPrefixes, remainingHops - 1);
      if (hop.kind !== 'contained') return hop;
      current = hop.resolvedPath;
    } else {
      let resolvedSegment: string;
      try {
        resolvedSegment = normalize(stripWinExtendedPrefix(await fsPromises.realpath(current)));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'unverified' };
      }
      const resolvedKey = normalizePathPrefix(resolvedSegment);
      if (resolvedKey === undefined) return { kind: 'outside_admitted_roots' };
      if (isKeyWithinAnyPrefix(resolvedKey, excludedPrefixes)) return { kind: 'excluded' };
      if (findMatchingAdmittedRoot(resolvedKey, admittedRoots) === undefined) {
        return { kind: 'outside_admitted_roots' };
      }
      current = resolvedSegment;
    }
  }

  const finalKey = normalizePathPrefix(current);
  if (finalKey === undefined) return { kind: 'outside_admitted_roots' };
  if (isKeyWithinAnyPrefix(finalKey, excludedPrefixes)) return { kind: 'excluded' };
  if (findMatchingAdmittedRoot(finalKey, admittedRoots) === undefined) return { kind: 'outside_admitted_roots' };
  return { kind: 'contained', resolvedPath: current };
}

function contentTokenSet(text: string): ReadonlySet<string> {
  const tokens = tokenize(normalizeLiteral(text));
  const out = new Set<string>();
  for (const token of tokens) {
    if (!STOP_WORDS.has(token)) out.add(token);
  }
  return out;
}

function jaccardSimilarity(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  let overlap = 0;
  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
  for (const token of smaller) {
    if (larger.has(token)) overlap += 1;
  }
  const union = left.size + right.size - overlap;
  return union === 0 ? 0 : overlap / union;
}

function containmentRatio(entryTokens: ReadonlySet<string>, referenceTokens: ReadonlySet<string>): number {
  if (entryTokens.size === 0 || referenceTokens.size === 0) return 0;
  let overlap = 0;
  for (const token of entryTokens) {
    if (referenceTokens.has(token)) overlap += 1;
  }
  return overlap / entryTokens.size;
}

function isLosslesslyCovered(target: MemoryEntry, survivor: MemoryEntry): boolean {
  if (target.type !== survivor.type) return false;
  const normTarget = normalizeLiteral(target.body).trim().replaceAll(/\s+/g, ' ');
  const normSurvivor = normalizeLiteral(survivor.body).trim().replaceAll(/\s+/g, ' ');
  return normTarget.length > 0 && normTarget === normSurvivor;
}

function stripLineSuffix(raw: string): string {
  return raw.replace(/:\d+(?:[-–]\d+)?$/, '').replace(/[.,;:!?)'"`]+$/, '');
}

function classifyLocalRef(rawRef: string): { readonly kind: 'local'; readonly path: string } | { readonly kind: 'unverified'; readonly reason: string } | { readonly kind: 'ignore' } {
  const trimmed = rawRef.trim();
  if (trimmed.length === 0) return { kind: 'ignore' };
  if (URL_SCHEME_PATTERN.test(trimmed)) return { kind: 'unverified', reason: 'url_not_probed' };
  if (SESSION_REF_PATTERN.test(trimmed)) return { kind: 'ignore' };
  if (UNC_OR_REMOTE_PATTERN.test(trimmed)) return { kind: 'unverified', reason: 'remote_path_not_probed' };
  if (/^[a-z0-9._-]+:/i.test(trimmed) && !/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return { kind: 'unverified', reason: 'non_local_ref' };
  }
  const candidate = stripLineSuffix(trimmed);
  if (/^[A-Za-z]:[\\/]/.test(candidate)) {
    if (process.platform !== 'win32') return { kind: 'unverified', reason: 'foreign_os_path' };
    return { kind: 'local', path: normalize(candidate) };
  }
  if (candidate.startsWith('/')) {
    if (process.platform === 'win32') return { kind: 'unverified', reason: 'foreign_os_path' };
    return { kind: 'local', path: normalize(candidate) };
  }
  return { kind: 'ignore' };
}

function extractBodyLocalPaths(body: string): readonly string[] {
  const found = new Set<string>();
  for (const match of body.matchAll(WINDOWS_PATH_PATTERN)) {
    const value = stripLineSuffix(match[1]!);
    if (value.length >= 4) found.add(value);
  }
  for (const match of body.matchAll(POSIX_LOCAL_PATH_PATTERN)) {
    const value = stripLineSuffix(match[1]!);
    if (value.length >= 6) found.add(value);
  }
  return [...found];
}

function extractHostSignals(title: string, body: string): readonly string[] {
  const combined = `${title}\n${body}`;
  const signals = new Set<string>();
  for (const match of combined.matchAll(WINDOWS_PATH_PATTERN)) {
    const value = stripLineSuffix(match[1]!);
    if (value.length >= 4) signals.add(value);
  }
  for (const match of combined.matchAll(POSIX_LOCAL_PATH_PATTERN)) {
    const value = stripLineSuffix(match[1]!);
    if (value.length >= 6) signals.add(value);
  }
  for (const match of combined.matchAll(HOST_LOCAL_ENDPOINT_PATTERN)) {
    signals.add(match[0]);
  }
  return [...signals];
}

function parseAuthoritativeParagraphs(filePath: string, content: string): readonly AuthoritativeParagraph[] {
  const lines = content.split(/\r?\n/);
  const paragraphs: AuthoritativeParagraph[] = [];
  let start = -1;
  let buffer: string[] = [];
  const flush = (endLine: number): void => {
    if (start < 0 || buffer.length === 0) {
      start = -1;
      buffer = [];
      return;
    }
    const text = buffer.join('\n').trim();
    const normalized = normalizeLiteral(text);
    const tokens = contentTokenSet(text);
    if (tokens.size >= 6) {
      paragraphs.push({ filePath, startLine: start, endLine, normalized, tokens });
    }
    start = -1;
    buffer = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.trim().length === 0) {
      flush(index);
      continue;
    }
    if (start < 0) start = index + 1;
    buffer.push(line);
  }
  flush(lines.length);
  return paragraphs;
}

function emptyState(): GardenerPersistedState {
  return { version: 1, submitted: [], dismissed: [] };
}

function isDismissedMatch(
  tuple: DismissedGardenerTuple,
  scopeKey: string,
  targetId: string,
  targetRevision: string,
  evidenceHash: string,
): boolean {
  return (
    tuple.scopeKey === scopeKey &&
    tuple.targetId === targetId &&
    tuple.targetRevision === targetRevision &&
    tuple.evidenceHash === evidenceHash
  );
}

/** Deterministic read-only memory auditor and staged proposal coordinator. */
export class MemoryGardenerService extends Disposable implements IMemoryGardenerService {
  declare readonly _serviceBrand: undefined;
  private scheduleTimer?: ReturnType<typeof setTimeout>;
  private scheduledFlight?: Promise<MemoryGardenerScanResponse | undefined>;
  private latestScheduled?: MemoryGardenerScanResponse;
  private lastScheduledFailureAt?: number;
  private stateQueue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(
    @IMemoryStore private readonly store: IMemoryStore,
    @IMemoryScopes private readonly scopes: IMemoryScopes,
    @IAtomicDocumentStore private readonly documents: IAtomicDocumentStore,
    @IConfigService private readonly config: IConfigService,
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @IWorkspacePersistence private readonly workspaces: IWorkspacePersistence,
    @ILogService private readonly log: ILogService,
  ) {
    super();
    this._register(
      this.config.onDidChangeConfiguration((event) => {
        if (event.domain === MEMORY_SECTION) {
          void this.reconcileSchedule();
        }
      }),
    );
    this._register(
      this.store.onDidChange((event) => {
        if (event.beforeStatus === 'pending' && event.afterStatus === undefined) {
          this.enqueueDismissalRecord(event.scope, event.id);
        }
      }),
    );
    void this.reconcileSchedule();
  }

  override dispose(): void | Promise<void> {
    this.disposed = true;
    if (this.scheduleTimer !== undefined) {
      clearTimeout(this.scheduleTimer);
      this.scheduleTimer = undefined;
    }
    return super.dispose();
  }

  lastScheduledScan(): MemoryGardenerScanResponse | undefined {
    return this.latestScheduled;
  }

  private resolveHostId(): string {
    return resolveMemoryHostId((name) => this.bootstrap.getEnv(name), this.bootstrap.homeDir);
  }

  private async loadState(): Promise<GardenerPersistedState> {
    const saved = await this.documents.get<Partial<GardenerPersistedState>>(GARDENER_STATE_SCOPE, GARDENER_STATE_KEY);
    if (saved === undefined || saved.version !== 1) return emptyState();
    return {
      version: 1,
      lastScheduledScanAt: typeof saved.lastScheduledScanAt === 'string' ? saved.lastScheduledScanAt : undefined,
      submitted: Array.isArray(saved.submitted) ? saved.submitted : [],
      dismissed: Array.isArray(saved.dismissed) ? saved.dismissed : [],
    };
  }

  private async saveState(state: GardenerPersistedState): Promise<void> {
    await this.documents.set(GARDENER_STATE_SCOPE, GARDENER_STATE_KEY, {
      version: 1,
      lastScheduledScanAt: state.lastScheduledScanAt,
      submitted: state.submitted.slice(-MAX_TRACKED_ITEMS),
      dismissed: state.dismissed.slice(-MAX_TRACKED_ITEMS),
    });
  }

  private async canonicalScopeKey(scope: MemoryScope, readOnly = false): Promise<string> {
    return this.scopes.resolve(scope, readOnly);
  }

  private withStateLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.stateQueue;
    let release!: () => void;
    this.stateQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    return previous.then(async () => {
      try {
        return await fn();
      } finally {
        release();
      }
    });
  }

  private enqueueDismissalRecord(scope: MemoryScope, proposalId: string): void {
    void this.withStateLock(async () => {
      if (this.disposed) return;
      const state = await this.loadState();
      const scopeKey = await this.canonicalScopeKey(scope, true);
      const matched = state.submitted.filter(
        (tracked) => tracked.proposalId === proposalId && tracked.scopeKey === scopeKey,
      );
      if (matched.length === 0) return;
      const remaining = state.submitted.filter(
        (tracked) => !(tracked.proposalId === proposalId && tracked.scopeKey === scopeKey),
      );
      const nextDismissed = [...state.dismissed];
      const now = new Date().toISOString();
      for (const tracked of matched) {
        const currentTarget = await this.store.get(scope, tracked.targetId);
        if (currentTarget?.status === 'active' && currentTarget.revision === tracked.targetRevision) {
          const already = nextDismissed.some((item) =>
            isDismissedMatch(item, tracked.scopeKey, tracked.targetId, tracked.targetRevision, tracked.evidenceHash),
          );
          if (!already) {
            nextDismissed.push({
              scopeKey: tracked.scopeKey,
              targetId: tracked.targetId,
              targetRevision: tracked.targetRevision,
              evidenceHash: tracked.evidenceHash,
              dismissedAt: now,
            });
          }
        }
      }
      await this.saveState({ ...state, submitted: remaining, dismissed: nextDismissed });
    }).catch(() => undefined);
  }

  private async reconcileDismissals(
    state: GardenerPersistedState,
    activeByScope: ReadonlyMap<string, { readonly scope: MemoryScope; readonly entries: readonly MemoryEntry[] }>,
    pendingByScope: ReadonlyMap<string, ReadonlySet<string>>,
    persist: boolean,
  ): Promise<GardenerPersistedState> {
    if (state.submitted.length === 0) return state;
    const activeRevByScope = new Map<string, ReadonlyMap<string, string>>();
    for (const [scopeKey, bucket] of activeByScope) {
      activeRevByScope.set(scopeKey, new Map(bucket.entries.map((entry) => [entry.id, entry.revision])));
    }
    const remainingSubmitted: TrackedGardenerProposal[] = [];
    const nextDismissed = [...state.dismissed];
    let changed = false;
    const now = new Date().toISOString();
    for (const tracked of state.submitted) {
      const pendingIds = pendingByScope.get(tracked.scopeKey);
      const activeRevs = activeRevByScope.get(tracked.scopeKey);
      if (pendingIds === undefined || activeRevs === undefined) {
        remainingSubmitted.push(tracked);
        continue;
      }
      if (pendingIds.has(tracked.proposalId)) {
        remainingSubmitted.push(tracked);
        continue;
      }
      changed = true;
      if (activeRevs.get(tracked.targetId) === tracked.targetRevision) {
        const already = nextDismissed.some((item) =>
          isDismissedMatch(item, tracked.scopeKey, tracked.targetId, tracked.targetRevision, tracked.evidenceHash),
        );
        if (!already) {
          nextDismissed.push({
            scopeKey: tracked.scopeKey,
            targetId: tracked.targetId,
            targetRevision: tracked.targetRevision,
            evidenceHash: tracked.evidenceHash,
            dismissedAt: now,
          });
        }
      }
    }
    if (!changed) return state;
    const updated: GardenerPersistedState = {
      ...state,
      submitted: remainingSubmitted,
      dismissed: nextDismissed,
    };
    if (persist) {
      await this.saveState(updated);
    }
    return updated;
  }

  private readMemoryConfig(): MemoryConfig | undefined {
    try {
      return this.config.get<MemoryConfig>(MEMORY_SECTION);
    } catch {
      return undefined;
    }
  }

  private async isWorkspaceMemoryEnabled(
    workspaceId: string,
    memoryConfig: MemoryConfig | undefined,
    catalog: WorkspaceCatalog | undefined,
    bindings: readonly ProjectBindingRecord[],
  ): Promise<boolean> {
    if (memoryConfig === undefined) return true;
    if (!memoryEnabled(memoryConfig, workspaceId)) return false;
    const candidateIds = new Set<string>([workspaceId]);
    if (this.scopes.resolveCanonicalWorkspaceId !== undefined) {
      try {
        const canonical = await this.scopes.resolveCanonicalWorkspaceId(workspaceId, true, true);
        candidateIds.add(canonical);
      } catch {
      }
    }
    if (this.scopes.resolveReadBases !== undefined) {
      try {
        const bases = await this.scopes.resolveReadBases({ kind: 'workspace', workspaceId }, true);
        for (const base of bases) {
          const match = /^memory\/workspaces\/([^/]+)/.exec(base);
          if (match !== null) candidateIds.add(match[1]!);
        }
      } catch {
      }
    }
    for (const binding of bindings) {
      const aliases = binding.rootPath.trim().length > 0 ? workDirKeyAliases(binding.rootPath) : [];
      if (
        candidateIds.has(binding.projectId) ||
        candidateIds.has(binding.workDirKey) ||
        aliases.some((alias) => candidateIds.has(alias))
      ) {
        candidateIds.add(binding.projectId);
        candidateIds.add(binding.workDirKey);
        for (const alias of aliases) candidateIds.add(alias);
      }
    }
    for (const ws of catalog?.workspaces ?? []) {
      const rootTrimmed = ws.root.trim();
      const aliases = rootTrimmed.length > 0 ? workDirKeyAliases(rootTrimmed) : [];
      const matches =
        candidateIds.has(ws.id) ||
        aliases.some((alias) => candidateIds.has(alias));
      if (matches) {
        candidateIds.add(ws.id);
        for (const alias of aliases) candidateIds.add(alias);
      }
    }
    for (const id of candidateIds) {
      if (!memoryEnabled(memoryConfig, id)) return false;
    }
    return true;
  }

  private isCatalogWorkspaceMemoryEnabled(
    ws: { readonly id: string; readonly root: string },
    memoryConfig: MemoryConfig | undefined,
    bindings: readonly ProjectBindingRecord[],
  ): boolean {
    if (memoryConfig === undefined) return true;
    if (!memoryEnabled(memoryConfig, ws.id)) return false;
    const rootTrimmed = ws.root.trim();
    const aliases = rootTrimmed.length > 0 ? workDirKeyAliases(rootTrimmed) : [];
    for (const alias of aliases) {
      if (!memoryEnabled(memoryConfig, alias)) return false;
    }
    for (const binding of bindings) {
      const bindingAliases = binding.rootPath.trim().length > 0 ? workDirKeyAliases(binding.rootPath) : [];
      const matches =
        binding.workDirKey === ws.id ||
        binding.projectId === ws.id ||
        aliases.includes(binding.workDirKey) ||
        aliases.includes(binding.projectId) ||
        bindingAliases.includes(ws.id) ||
        bindingAliases.some((alias) => aliases.includes(alias));
      if (matches) {
        if (
          !memoryEnabled(memoryConfig, binding.projectId) ||
          !memoryEnabled(memoryConfig, binding.workDirKey) ||
          bindingAliases.some((alias) => !memoryEnabled(memoryConfig, alias))
        ) {
          return false;
        }
      }
    }
    return true;
  }

  private async resolveScanScopes(
    input: MemoryGardenerScanRequest,
    memoryConfig: MemoryConfig | undefined,
    catalog: WorkspaceCatalog | undefined,
    bindings: readonly ProjectBindingRecord[],
  ): Promise<readonly { readonly scope: MemoryScope; readonly scopeKey: string }[]> {
    const rawScopes: MemoryScope[] = [];
    if (input.scopes !== undefined && input.scopes.length > 0) {
      rawScopes.push(...input.scopes);
    } else {
      rawScopes.push({ kind: 'global' });
      if (input.workspace_id !== undefined) {
        rawScopes.push({ kind: 'workspace', workspaceId: input.workspace_id });
      }
      if (input.persona_id !== undefined) {
        rawScopes.push({ kind: 'persona', personaId: input.persona_id });
        if (input.workspace_id !== undefined) {
          rawScopes.push({ kind: 'persona_workspace', workspaceId: input.workspace_id, personaId: input.persona_id });
        }
      }
    }
    const deduped = new Map<string, { readonly scope: MemoryScope; readonly scopeKey: string }>();
    for (const scope of rawScopes) {
      if (
        (scope.kind === 'workspace' || scope.kind === 'persona_workspace') &&
        !(await this.isWorkspaceMemoryEnabled(scope.workspaceId, memoryConfig, catalog, bindings))
      ) {
        continue;
      }
      const scopeKey = await this.canonicalScopeKey(scope, true);
      if (!deduped.has(scopeKey)) {
        deduped.set(scopeKey, { scope, scopeKey });
      }
    }
    return [...deduped.values()];
  }

  private async readAuthoritativeFile(
    filePath: string,
    allowedRoot: string,
    excludedPrefixes: ReadonlySet<string>,
    fileCache: Map<string, readonly AuthoritativeParagraph[]>,
  ): Promise<readonly AuthoritativeParagraph[]> {
    const normalized = normalize(filePath);
    const cacheKey = `${normalize(allowedRoot)}\0${normalized}`;
    const cached = fileCache.get(cacheKey);
    if (cached !== undefined) return cached;
    if (isPathWithinAnyPrefix(normalized, excludedPrefixes) || isPathWithinAnyPrefix(allowedRoot, excludedPrefixes)) {
      fileCache.set(cacheKey, []);
      return [];
    }
    try {
      const [resolvedRoot, resolvedFile] = await Promise.all([
        fsPromises.realpath(allowedRoot),
        fsPromises.realpath(normalized),
      ]);
      if (
        isPathWithinAnyPrefix(resolvedRoot, excludedPrefixes) ||
        isPathWithinAnyPrefix(resolvedFile, excludedPrefixes)
      ) {
        fileCache.set(cacheKey, []);
        return [];
      }
      const rel = relative(resolvedRoot, resolvedFile);
      if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) {
        fileCache.set(cacheKey, []);
        return [];
      }
      const info = await fsPromises.stat(resolvedFile);
      if (!info.isFile() || info.size === 0 || info.size > MAX_AUTHORITATIVE_BYTES) {
        fileCache.set(cacheKey, []);
        return [];
      }
      const content = await fsPromises.readFile(resolvedFile, 'utf8');
      const parsed = parseAuthoritativeParagraphs(normalized, content);
      fileCache.set(cacheKey, parsed);
      return parsed;
    } catch {
      fileCache.set(cacheKey, []);
      return [];
    }
  }

  private async collectWorkspaceRootsForScope(
    scope: MemoryScope,
    catalog: WorkspaceCatalog | undefined,
    memoryConfig: MemoryConfig | undefined,
    bindings: readonly ProjectBindingRecord[],
  ): Promise<readonly string[]> {
    if (scope.kind !== 'workspace' && scope.kind !== 'persona_workspace') return [];
    const readBases = this.scopes.resolveReadBases !== undefined
      ? await this.scopes.resolveReadBases(scope, true)
      : [await this.scopes.resolve(scope, true)];
    const workspaceIds = new Set<string>([scope.workspaceId]);
    for (const base of readBases) {
      const match = /^memory\/workspaces\/([^/]+)/.exec(base);
      if (match !== null) workspaceIds.add(match[1]!);
    }
    const roots: string[] = [];
    for (const ws of catalog?.workspaces ?? []) {
      if (ws.root.trim().length === 0) continue;
      if (!this.isCatalogWorkspaceMemoryEnabled(ws, memoryConfig, bindings)) continue;
      const matches =
        workspaceIds.has(ws.id) ||
        [...workspaceIds].some((id) => isWorkDirKeyForRoot(id, ws.root));
      if (matches) {
        roots.push(ws.root);
      }
    }
    return roots;
  }

  private async loadAuthoritativeParagraphsForScope(
    scope: MemoryScope,
    catalog: WorkspaceCatalog | undefined,
    memoryConfig: MemoryConfig | undefined,
    bindings: readonly ProjectBindingRecord[],
    excludedPrefixes: ReadonlySet<string>,
    fileCache: Map<string, readonly AuthoritativeParagraph[]>,
  ): Promise<readonly AuthoritativeParagraph[]> {
    const candidates = new Map<string, { readonly filePath: string; readonly allowedRoot: string }>();
    const homeAgents = normalize(join(this.bootstrap.homeDir, 'AGENTS.md'));
    candidates.set(`${normalize(this.bootstrap.homeDir)}\0${homeAgents}`, {
      filePath: homeAgents,
      allowedRoot: this.bootstrap.homeDir,
    });
    const matchedRoots = await this.collectWorkspaceRootsForScope(scope, catalog, memoryConfig, bindings);
    for (const root of matchedRoots) {
      const wsAgents = normalize(join(root, 'AGENTS.md'));
      candidates.set(`${normalize(root)}\0${wsAgents}`, {
        filePath: wsAgents,
        allowedRoot: root,
      });
    }
    const paragraphs: AuthoritativeParagraph[] = [];
    for (const candidate of candidates.values()) {
      paragraphs.push(
        ...(await this.readAuthoritativeFile(candidate.filePath, candidate.allowedRoot, excludedPrefixes, fileCache)),
      );
    }
    return paragraphs;
  }

  private async buildAdmittedRoots(
    rawRoots: readonly string[],
    excludedPrefixes: Set<string>,
    admittedRootCache: Map<string, AdmittedRoot | null>,
  ): Promise<readonly AdmittedRoot[]> {
    const deduped = new Map<string, AdmittedRoot>();
    for (const rawRoot of rawRoots) {
      const trimmed = rawRoot.trim();
      if (trimmed.length === 0) continue;
      const normalized = normalize(trimmed);
      const rawKey = normalizePathPrefix(normalized);
      if (rawKey === undefined || isKeyWithinAnyPrefix(rawKey, excludedPrefixes)) continue;
      let resolved = admittedRootCache.get(rawKey);
      if (resolved === undefined) {
        let realPath: string | undefined;
        let realKey: string | undefined;
        let rootErrorCode: string | undefined;
        try {
          const rp = await fsPromises.realpath(normalized);
          realPath = normalize(stripWinExtendedPrefix(rp));
          realKey = normalizePathPrefix(realPath);
        } catch (error) {
          rootErrorCode = (error as NodeJS.ErrnoException).code;
        }
        if (realKey !== undefined && isKeyWithinAnyPrefix(realKey, excludedPrefixes)) {
          admittedRootCache.set(rawKey, null);
          continue;
        }
        if (realKey !== undefined && realKey !== rawKey) {
          const mappedPrefixes: string[] = [];
          for (const existing of excludedPrefixes) {
            const mapped = mapExcludedPrefixForRealRoot(existing, rawKey, realKey);
            if (mapped !== undefined) mappedPrefixes.push(mapped);
          }
          for (const mapped of mappedPrefixes) excludedPrefixes.add(mapped);
        }
        resolved = { rawPath: normalized, rawKey, realPath, realKey, rootErrorCode };
        admittedRootCache.set(rawKey, resolved);
      }
      if (resolved === null) continue;
      if (!deduped.has(resolved.rawKey)) {
        deduped.set(resolved.rawKey, resolved);
      }
    }
    return [...deduped.values()];
  }

  private async readScanScopes(
    targetScopes: readonly { readonly scope: MemoryScope; readonly scopeKey: string }[],
    hostId: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly generation: string;
    readonly activeByScope: Map<string, { readonly scope: MemoryScope; readonly entries: MemoryEntry[] }>;
    readonly pendingByScope: Map<string, Set<string>>;
  }> {
    await this.store.prepare?.();
    signal?.throwIfAborted();
    const activeByScope = new Map<string, { readonly scope: MemoryScope; readonly entries: MemoryEntry[] }>();
    const pendingByScope = new Map<string, Set<string>>();
    if (targetScopes.length === 0) {
      const generation = (await this.store.checkpoint?.()) ?? '0';
      return { generation, activeByScope, pendingByScope };
    }
    const scopeKeyBySerialized = new Map<string, string>();
    for (const { scope, scopeKey } of targetScopes) {
      activeByScope.set(scopeKey, { scope, entries: [] });
      pendingByScope.set(scopeKey, new Set());
      scopeKeyBySerialized.set(JSON.stringify(scope), scopeKey);
    }
    if (this.store.snapshot !== undefined) {
      const snapshot = await this.store.snapshot(
        targetScopes.map((item) => item.scope),
        { statuses: ['active', 'pending'], hostId, readOnly: true },
      );
      for (const entry of snapshot.entries) {
        const scopeKey = scopeKeyBySerialized.get(JSON.stringify(entry.scope));
        if (scopeKey === undefined) continue;
        if (entry.status === 'pending') {
          pendingByScope.get(scopeKey)!.add(entry.id);
        } else if (entry.status === 'active' && isMemoryVisibleOnHost(entry, hostId)) {
          activeByScope.get(scopeKey)!.entries.push(entry);
        }
      }
      return { generation: snapshot.generation, activeByScope, pendingByScope };
    }
    for (const { scope, scopeKey } of targetScopes) {
      signal?.throwIfAborted();
      const entries = await this.store.list(scope, false);
      const activeBucket = activeByScope.get(scopeKey)!.entries;
      const pendingBucket = pendingByScope.get(scopeKey)!;
      for (const entry of entries) {
        if (entry.status === 'pending') {
          pendingBucket.add(entry.id);
        } else if (entry.status === 'active' && isMemoryVisibleOnHost(entry, hostId)) {
          activeBucket.push(entry);
        }
      }
    }
    const generation = (await this.store.checkpoint?.()) ?? '0';
    return { generation, activeByScope, pendingByScope };
  }

  async scan(rawInput: MemoryGardenerScanRequest = {}, signal?: AbortSignal): Promise<MemoryGardenerScanResponse> {
    signal?.throwIfAborted();
    const input = memoryGardenerScanRequestSchema.parse(rawInput);
    const hostId = this.resolveHostId();
    const memoryConfig = this.readMemoryConfig();
    const catalog = await this.workspaces.load();
    const bindings = (await this.scopes.listProjectBindings?.()) ?? [];
    const targetScopes = await this.resolveScanScopes(input, memoryConfig, catalog, bindings);
    const { generation, activeByScope, pendingByScope } = await this.readScanScopes(targetScopes, hostId, signal);

    signal?.throwIfAborted();
    const state = await this.withStateLock(async () =>
      this.reconcileDismissals(await this.loadState(), activeByScope, pendingByScope, false),
    );
    const rawExcludedPaths: string[] = [
      ...(memoryConfig?.gardener?.exclude_paths ?? []),
      ...(input.exclude_paths ?? []),
    ];
    const excludedPrefixes = new Set<string>();
    const enabledCatalogWorkspaceRoots: string[] = [];
    for (const ws of catalog?.workspaces ?? []) {
      const rootTrimmed = ws.root.trim();
      if (rootTrimmed.length === 0) continue;
      if (this.isCatalogWorkspaceMemoryEnabled(ws, memoryConfig, bindings)) {
        enabledCatalogWorkspaceRoots.push(rootTrimmed);
      } else {
        rawExcludedPaths.push(rootTrimmed);
      }
    }
    for (const rawExcluded of rawExcludedPaths) {
      const normalized = normalizePathPrefix(rawExcluded);
      if (normalized === undefined) continue;
      excludedPrefixes.add(normalized);
      const trimmed = stripWinExtendedPrefix(rawExcluded.trim());
      const isForeignOsPath =
        (process.platform === 'win32' && trimmed.startsWith('/')) ||
        (process.platform !== 'win32' && /^[A-Za-z]:[\\/]/.test(trimmed));
      if (isForeignOsPath) continue;
      try {
        const localExcluded = isAbsolute(trimmed) ? normalize(trimmed) : normalize(resolve(trimmed));
        const realExcluded = normalize(stripWinExtendedPrefix(await fsPromises.realpath(localExcluded)));
        const realExcludedKey = normalizePathPrefix(realExcluded);
        if (realExcludedKey !== undefined) {
          excludedPrefixes.add(realExcludedKey);
        }
      } catch {
      }
    }
    const admittedRootCache = new Map<string, AdmittedRoot | null>();
    const globalAdmittedRoots = await this.buildAdmittedRoots(
      [this.bootstrap.homeDir, ...enabledCatalogWorkspaceRoots],
      excludedPrefixes,
      admittedRootCache,
    );
    const authoritativeFileCache = new Map<string, readonly AuthoritativeParagraph[]>();
    signal?.throwIfAborted();

    const nowMs = Date.now();
    const scannedAt = new Date(nowMs).toISOString();
    const findings: MemoryGardenerFinding[] = [];
    const unverifiedRefs: Array<{
      readonly scope: MemoryScope;
      readonly entry_id: string;
      readonly ref: string;
      readonly reason: string;
    }> = [];
    const scopeSummaries: MemoryGardenerScopeSummary[] = [];
    const allActive: ScopedActiveEntry[] = [];
    const pathStatCache = new Map<string, 'exists' | 'missing' | 'unverified' | 'excluded' | 'outside_admitted_roots'>();

    const probeLocalPath = async (
      localPath: string,
      admittedRoots: readonly AdmittedRoot[],
    ): Promise<'exists' | 'missing' | 'unverified' | 'excluded' | 'outside_admitted_roots'> => {
      const rootFingerprint = admittedRoots.map((root) => root.rawKey).join('\0');
      const cacheKey = `${rootFingerprint}\u0001${localPath}`;
      const cached = pathStatCache.get(cacheKey);
      if (cached !== undefined) return cached;
      const containment = await resolveContainedLocalPath(localPath, admittedRoots, excludedPrefixes);
      if (containment.kind !== 'contained') {
        pathStatCache.set(cacheKey, containment.kind);
        return containment.kind;
      }
      try {
        await fsPromises.stat(containment.resolvedPath);
        pathStatCache.set(cacheKey, 'exists');
        return 'exists';
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const verdict = code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unverified';
        pathStatCache.set(cacheKey, verdict);
        return verdict;
      }
    };

    const freezeInfo = (
      scopeKey: string,
      entry: MemoryEntry,
      evidenceHash: string,
    ): { readonly frozen: boolean; readonly frozen_reason?: 'pinned' | 'user_written' | 'dismissed' } => {
      if (entry.pinned) return { frozen: true, frozen_reason: 'pinned' };
      if (entry.source.writer === 'user') return { frozen: true, frozen_reason: 'user_written' };
      const dismissed = state.dismissed.some((item) =>
        isDismissedMatch(item, scopeKey, entry.id, entry.revision, evidenceHash),
      );
      if (dismissed) return { frozen: true, frozen_reason: 'dismissed' };
      return { frozen: false };
    };

    for (const [scopeKey, { scope, entries }] of activeByScope) {
      const authoritativeParagraphs = await this.loadAuthoritativeParagraphsForScope(
        scope,
        catalog,
        memoryConfig,
        bindings,
        excludedPrefixes,
        authoritativeFileCache,
      );
      const scopeAdmittedRoots =
        scope.kind === 'workspace' || scope.kind === 'persona_workspace'
          ? await this.buildAdmittedRoots(
              [
                this.bootstrap.homeDir,
                ...(await this.collectWorkspaceRootsForScope(scope, catalog, memoryConfig, bindings)),
              ],
              excludedPrefixes,
              admittedRootCache,
            )
          : globalAdmittedRoots;
      const sortedEntries = [...entries].toSorted((a, b) => a.id.localeCompare(b.id));
      const softCap = input.soft_caps?.[scope.kind] ?? DEFAULT_SOFT_CAPS[scope.kind];
      const frozenCount = sortedEntries.filter((entry) => entry.pinned || entry.source.writer === 'user').length;
      const overSoftCap = sortedEntries.length > softCap;
      scopeSummaries.push({
        scope,
        active_count: sortedEntries.length,
        soft_cap: softCap,
        over_soft_cap: overSoftCap,
        frozen_count: frozenCount,
      });

      if (overSoftCap) {
        const evidence: MemoryGardenerEvidence[] = [
          {
            kind: 'scope_count',
            summary: `Active entries (${sortedEntries.length}) exceed soft health threshold (${softCap}).`,
          },
        ];
        const evidenceHash = hashEvidence(['scope_soft_cap', scopeKey, sortedEntries.length, softCap]);
        findings.push({
          id: `f_${evidenceHash}`,
          kind: 'scope_soft_cap',
          severity: 'warning',
          scope,
          related_ids: [],
          summary: `Scope has ${sortedEntries.length} active entries (soft threshold: ${softCap}).`,
          evidence,
          evidence_hash: evidenceHash,
          frozen: false,
        });
      }

      const tokenSets = new Map<string, ReadonlySet<string>>();
      for (const entry of sortedEntries) {
        signal?.throwIfAborted();
        allActive.push({ scope, scopeKey, entry });
        tokenSets.set(entry.id, contentTokenSet(`${entry.title}\n${entry.body}`));

        if (memoryApplicability(entry, nowMs) === 'expired' && entry.validity?.until !== undefined) {
          const evidence: MemoryGardenerEvidence[] = [
            {
              kind: 'timestamp',
              summary: `validity.until (${entry.validity.until}) has passed while entry remains active.`,
              locator: entry.validity.until,
            },
          ];
          const evidenceHash = hashEvidence(['expired_until', scopeKey, entry.id, entry.revision, entry.validity.until]);
          const freeze = freezeInfo(scopeKey, entry, evidenceHash);
          findings.push({
            id: `f_${evidenceHash}`,
            kind: 'expired_until',
            severity: 'high',
            scope,
            target_id: entry.id,
            target_title: entry.title,
            target_revision: entry.revision,
            target_basis_kind: entry.basis?.kind,
            related_ids: [],
            summary: `Expired entry (${entry.validity.until}) is still active.`,
            evidence,
            evidence_hash: evidenceHash,
            frozen: freeze.frozen,
            frozen_reason: freeze.frozen_reason,
            suggested_proposal: freeze.frozen
              ? undefined
              : {
                  action: 'prune',
                  reason: `Validity deadline ${entry.validity.until} has passed.`,
                },
          });
        }

        const rawRefs = [...new Set([...(entry.basis?.refs ?? []), ...extractBodyLocalPaths(entry.body)])];
        const brokenRefs: MemoryGardenerEvidence[] = [];
        for (const rawRef of rawRefs) {
          const classified = classifyLocalRef(rawRef);
          if (classified.kind === 'ignore') continue;
          if (classified.kind === 'unverified') {
            if (
              classified.reason === 'foreign_os_path' &&
              isPathWithinAnyPrefix(stripLineSuffix(rawRef.trim()), excludedPrefixes)
            ) {
              continue;
            }
            unverifiedRefs.push({ scope, entry_id: entry.id, ref: rawRef, reason: classified.reason });
            continue;
          }
          const verdict = await probeLocalPath(classified.path, scopeAdmittedRoots);
          if (verdict === 'excluded') {
            continue;
          }
          if (verdict === 'outside_admitted_roots') {
            unverifiedRefs.push({
              scope,
              entry_id: entry.id,
              ref: REDACTED_OUTSIDE_ROOT_REF,
              reason: 'outside_admitted_roots',
            });
            continue;
          }
          if (verdict === 'missing') {
            brokenRefs.push({
              kind: 'path',
              summary: `Referenced local path does not exist: ${classified.path}`,
              locator: classified.path,
            });
          } else if (verdict === 'unverified') {
            unverifiedRefs.push({ scope, entry_id: entry.id, ref: rawRef, reason: 'access_denied_or_unreadable' });
          }
        }
        if (brokenRefs.length > 0) {
          const evidenceHash = hashEvidence([
            'broken_local_ref',
            scopeKey,
            entry.id,
            entry.revision,
            brokenRefs.map((item) => item.locator),
          ]);
          const freeze = freezeInfo(scopeKey, entry, evidenceHash);
          findings.push({
            id: `f_${evidenceHash}`,
            kind: 'broken_local_ref',
            severity: 'warning',
            scope,
            target_id: entry.id,
            target_title: entry.title,
            target_revision: entry.revision,
            target_basis_kind: entry.basis?.kind,
            related_ids: [],
            summary: `${brokenRefs.length} referenced local path(s) no longer exist on this host.`,
            evidence: brokenRefs,
            evidence_hash: evidenceHash,
            frozen: freeze.frozen,
            frozen_reason: freeze.frozen_reason,
            suggested_proposal: freeze.frozen
              ? undefined
              : {
                  action: 'prune',
                  reason: `Referenced local path missing: ${brokenRefs[0]!.locator}`,
                },
          });
        }

        if (authoritativeParagraphs.length > 0) {
          const bodyNorm = normalizeLiteral(entry.body).trim();
          const bodyTokens = contentTokenSet(entry.body);
          let bestMatch: { readonly para: AuthoritativeParagraph; readonly score: number } | undefined;
          if (bodyTokens.size >= 8) {
            for (const para of authoritativeParagraphs) {
              const ratio = bodyNorm.length >= 40 && para.normalized.includes(bodyNorm)
                ? 1
                : containmentRatio(bodyTokens, para.tokens);
              if (ratio >= 0.72 && (bestMatch === undefined || ratio > bestMatch.score)) {
                bestMatch = { para, score: Number(ratio.toFixed(3)) };
              }
            }
          }
          if (bestMatch !== undefined) {
            const locator = `${bestMatch.para.filePath}:${bestMatch.para.startLine}-${bestMatch.para.endLine}`;
            const evidence: MemoryGardenerEvidence[] = [
              {
                kind: 'agents_md',
                summary: `High overlap (${Math.round(bestMatch.score * 100)}%) with authoritative file section.`,
                locator,
                score: bestMatch.score,
              },
            ];
            const evidenceHash = hashEvidence(['agents_md_echo', scopeKey, entry.id, entry.revision, locator]);
            const freeze = freezeInfo(scopeKey, entry, evidenceHash);
            findings.push({
              id: `f_${evidenceHash}`,
              kind: 'agents_md_echo',
              severity: 'warning',
              scope,
              target_id: entry.id,
              target_title: entry.title,
              target_revision: entry.revision,
              target_basis_kind: entry.basis?.kind,
              related_ids: [],
              summary: `Entry substantially overlaps authoritative instructions at ${locator}.`,
              evidence,
              evidence_hash: evidenceHash,
              frozen: freeze.frozen,
              frozen_reason: freeze.frozen_reason,
              suggested_proposal: freeze.frozen
                ? undefined
                : {
                    action: 'prune',
                    reason: `Already governed by authoritative file ${locator}.`,
                  },
            });
          }
        }

        if (isMemoryPortableForSync(entry)) {
          const sanitizedSignals = new Set<string>();
          for (const signalText of extractHostSignals(entry.title, entry.body)) {
            const classified = classifyLocalRef(signalText);
            if (classified.kind === 'local') {
              const verdict = await probeLocalPath(classified.path, scopeAdmittedRoots);
              if (verdict === 'excluded') continue;
              if (verdict === 'outside_admitted_roots') {
                sanitizedSignals.add(REDACTED_OUTSIDE_ROOT_REF);
                continue;
              }
            } else if (
              classified.kind === 'unverified' &&
              classified.reason === 'foreign_os_path' &&
              isPathWithinAnyPrefix(stripLineSuffix(signalText.trim()), excludedPrefixes)
            ) {
              continue;
            }
            sanitizedSignals.add(signalText);
          }
          const signals = [...sanitizedSignals];
          if (signals.length > 0) {
            const evidence: MemoryGardenerEvidence[] = signals.slice(0, 5).map((signalText) => ({
              kind: 'host_signal',
              summary: `Portable entry contains host-specific path or local endpoint: ${signalText}`,
              locator: signalText,
            }));
            const evidenceHash = hashEvidence(['suspicious_host_binding', scopeKey, entry.id, entry.revision, signals]);
            const freeze = freezeInfo(scopeKey, entry, evidenceHash);
            findings.push({
              id: `f_${evidenceHash}`,
              kind: 'suspicious_host_binding',
              severity: 'warning',
              scope,
              target_id: entry.id,
              target_title: entry.title,
              target_revision: entry.revision,
              target_basis_kind: entry.basis?.kind,
              related_ids: [],
              summary: 'Portable entry mentions local paths or loopback/LAN endpoints; verify host applicability.',
              evidence,
              evidence_hash: evidenceHash,
              frozen: freeze.frozen,
              frozen_reason: freeze.frozen_reason,
            });
          }
        }
      }

      const adjacency = new Map<string, Set<string>>();
      const pairScores = new Map<string, number>();
      for (let i = 0; i < sortedEntries.length; i += 1) {
        const left = sortedEntries[i]!;
        const leftTokens = tokenSets.get(left.id)!;
        if (leftTokens.size < 4) continue;
        for (let j = i + 1; j < sortedEntries.length; j += 1) {
          const right = sortedEntries[j]!;
          const rightTokens = tokenSets.get(right.id)!;
          if (rightTokens.size < 4) continue;
          const score = jaccardSimilarity(leftTokens, rightTokens);
          if (score >= 0.55) {
            if (!adjacency.has(left.id)) adjacency.set(left.id, new Set());
            if (!adjacency.has(right.id)) adjacency.set(right.id, new Set());
            adjacency.get(left.id)!.add(right.id);
            adjacency.get(right.id)!.add(left.id);
            pairScores.set(`${left.id}\0${right.id}`, Number(score.toFixed(3)));
          }
        }
      }
      const entryById = new Map(sortedEntries.map((entry) => [entry.id, entry]));
      const visited = new Set<string>();
      for (const entry of sortedEntries) {
        if (visited.has(entry.id) || !adjacency.has(entry.id)) continue;
        const component: string[] = [];
        const queue = [entry.id];
        visited.add(entry.id);
        while (queue.length > 0) {
          const current = queue.shift()!;
          component.push(current);
          for (const neighbor of adjacency.get(current) ?? []) {
            if (!visited.has(neighbor)) {
              visited.add(neighbor);
              queue.push(neighbor);
            }
          }
        }
        if (component.length < 2) continue;
        component.sort();
        const lead = entryById.get(component[0]!)!;
        const relatedIds = component.slice(1);
        let maxScore = 0;
        for (let a = 0; a < component.length; a += 1) {
          for (let b = a + 1; b < component.length; b += 1) {
            const pairScore = pairScores.get(`${component[a]!}\0${component[b]!}`) ?? 0;
            if (pairScore > maxScore) maxScore = pairScore;
          }
        }
        const evidence: MemoryGardenerEvidence[] = [
          {
            kind: 'lexical',
            summary: `${component.length} entries share high lexical overlap (max Jaccard ${maxScore.toFixed(2)}); diagnostic only.`,
            score: maxScore,
          },
        ];
        const evidenceHash = hashEvidence([
          'lexical_cluster',
          scopeKey,
          component.map((id) => `${id}@${entryById.get(id)!.revision}`),
        ]);
        findings.push({
          id: `f_${evidenceHash}`,
          kind: 'lexical_cluster',
          severity: 'info',
          scope,
          target_id: lead.id,
          target_title: lead.title,
          target_revision: lead.revision,
          target_basis_kind: lead.basis?.kind,
          related_ids: relatedIds,
          summary: `Lexically similar cluster of ${component.length} entries in this scope (review manually).`,
          evidence,
          evidence_hash: evidenceHash,
          frozen: false,
        });
      }
    }

    const byNormalizedTitle = new Map<string, ScopedActiveEntry[]>();
    for (const item of allActive) {
      const titleKey = normalizeLiteral(item.entry.title).trim();
      if (titleKey.length === 0) continue;
      const group = byNormalizedTitle.get(titleKey);
      if (group === undefined) byNormalizedTitle.set(titleKey, [item]);
      else group.push(item);
    }
    for (const [, group] of [...byNormalizedTitle.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
      const distinctScopes = new Set(group.map((item) => item.scopeKey));
      if (distinctScopes.size < 2) continue;
      const ordered = [...group].toSorted((a, b) => a.scopeKey.localeCompare(b.scopeKey) || a.entry.id.localeCompare(b.entry.id));
      const lead = ordered[0]!;
      const relatedIds = ordered.slice(1).map((item) => item.entry.id);
      const evidence: MemoryGardenerEvidence[] = ordered.map((item) => ({
        kind: 'duplicate_title',
        summary: `Scope ${item.scopeKey} contains active entry ${item.entry.id} with identical title.`,
        locator: `${item.scopeKey}/${item.entry.id}`,
      }));
      const evidenceHash = hashEvidence([
        'cross_scope_duplicate_title',
        ordered.map((item) => `${item.scopeKey}/${item.entry.id}@${item.entry.revision}`),
      ]);
      findings.push({
        id: `f_${evidenceHash}`,
        kind: 'cross_scope_duplicate_title',
        severity: 'info',
        scope: lead.scope,
        target_id: lead.entry.id,
        target_title: lead.entry.title,
        target_revision: lead.entry.revision,
        target_basis_kind: lead.entry.basis?.kind,
        related_ids: relatedIds,
        summary: `Title "${lead.entry.title}" appears in ${distinctScopes.size} visible scopes.`,
        evidence,
        evidence_hash: evidenceHash,
        frozen: false,
      });
    }

    const byKind: Record<string, number> = {};
    let proposableFindings = 0;
    for (const finding of findings) {
      byKind[finding.kind] = (byKind[finding.kind] ?? 0) + 1;
      if (finding.suggested_proposal !== undefined && !finding.frozen) proposableFindings += 1;
    }

    return {
      generation,
      scanned_at: scannedAt,
      host_id: hostId,
      scopes: scopeSummaries,
      findings,
      unverified_refs: unverifiedRefs,
      summary: {
        total_active: allActive.length,
        total_findings: findings.length,
        proposable_findings: proposableFindings,
        by_kind: byKind,
      },
    };
  }

  async propose(rawInput: MemoryGardenerProposeRequest, signal?: AbortSignal): Promise<MemoryGardenerProposeResponse> {
    signal?.throwIfAborted();
    const input = memoryGardenerProposeRequestSchema.parse(rawInput);
    const hostId = this.resolveHostId();
    await this.store.prepare?.();

    const protection = {
      protectHumanBasis: input.protect_human_basis === true,
      protectPersonaScope: input.protect_persona_scope === true,
    };

    const activeByScope = new Map<string, { readonly scope: MemoryScope; readonly entries: MemoryEntry[] }>();
    const pendingByScope = new Map<string, ReadonlySet<string>>();
    const canonicalKeys = new Map<MemoryGardenerProposalItem, string>();
    for (const proposal of input.proposals) {
      if (
        protection.protectPersonaScope &&
        (proposal.scope.kind === 'persona' || proposal.scope.kind === 'persona_workspace')
      ) {
        continue;
      }
      const key = await this.canonicalScopeKey(proposal.scope, true);
      canonicalKeys.set(proposal, key);
      if (activeByScope.has(key)) continue;
      const list = await this.store.list(proposal.scope, false);
      activeByScope.set(key, {
        scope: proposal.scope,
        entries: list.filter((entry) => entry.status === 'active' && isMemoryVisibleOnHost(entry, hostId)),
      });
      pendingByScope.set(
        key,
        new Set(list.filter((entry) => entry.status === 'pending').map((entry) => entry.id)),
      );
    }

    const state = await this.withStateLock(async () =>
      this.reconcileDismissals(await this.loadState(), activeByScope, pendingByScope, true),
    );
    const results: MemoryGardenerProposalOutcome[] = [];
    const newTracked: TrackedGardenerProposal[] = [];
    const submittedAt = new Date().toISOString();

    for (const item of input.proposals) {
      signal?.throwIfAborted();
      const scopeKey = canonicalKeys.get(item) ?? (await this.canonicalScopeKey(item.scope, true));
      const outcome = await this.submitSingleProposal(item, scopeKey, hostId, state, protection, signal);
      results.push(outcome);
      if (outcome.status === 'proposed' && outcome.proposal_id !== undefined && item.evidence_hash !== undefined) {
        newTracked.push({
          scopeKey,
          targetId: item.target_id,
          targetRevision: item.expected_revision,
          evidenceHash: item.evidence_hash,
          proposalId: outcome.proposal_id,
          submittedAt,
        });
      }
    }

    if (newTracked.length > 0) {
      await this.withStateLock(async () => {
        const latest = await this.loadState();
        await this.saveState({
          ...latest,
          submitted: [...latest.submitted, ...newTracked],
        });
      });
    }

    return {
      submitted_at: submittedAt,
      proposed: results.filter((item) => item.status === 'proposed').length,
      skipped: results.filter((item) => item.status === 'skipped').length,
      rejected: results.filter((item) => item.status === 'rejected').length,
      results,
    };
  }

  private async submitSingleProposal(
    rawItem: MemoryGardenerProposalItem,
    scopeKey: string,
    hostId: string,
    state: GardenerPersistedState,
    protection: { readonly protectHumanBasis: boolean; readonly protectPersonaScope: boolean },
    signal?: AbortSignal,
  ): Promise<MemoryGardenerProposalOutcome> {
    const item = memoryGardenerProposalItemSchema.parse(rawItem);
    const baseOutcome = {
      finding_id: item.finding_id,
      action: item.action,
      scope: item.scope,
      target_id: item.target_id,
    } as const;

    if (
      protection.protectPersonaScope &&
      (item.scope.kind === 'persona' || item.scope.kind === 'persona_workspace')
    ) {
      return {
        ...baseOutcome,
        status: 'skipped',
        code: 'frozen_persona_scope',
        reason: 'Persona scopes are protected from automated gardener proposals.',
      };
    }

    const target = await this.store.get(item.scope, item.target_id);
    if (target === undefined || !isMemoryVisibleOnHost(target, hostId)) {
      return { ...baseOutcome, status: 'rejected', code: 'not_found', reason: 'Target memory was not found on this host.' };
    }
    if (target.status !== 'active') {
      return { ...baseOutcome, status: 'rejected', code: 'inactive_target', reason: 'Only active memories can receive gardener proposals.' };
    }
    if (target.revision !== item.expected_revision) {
      return { ...baseOutcome, status: 'rejected', code: 'revision_conflict', reason: 'Target memory revision changed since scan.' };
    }
    if (target.pinned) {
      return { ...baseOutcome, status: 'skipped', code: 'frozen_pinned', reason: 'Pinned entries are frozen for gardener proposals.' };
    }
    if (target.source.writer === 'user') {
      return { ...baseOutcome, status: 'skipped', code: 'frozen_user_written', reason: 'User-authored entries are frozen for gardener proposals.' };
    }
    if (protection.protectHumanBasis && target.basis?.kind === 'human') {
      return {
        ...baseOutcome,
        status: 'skipped',
        code: 'frozen_human_basis',
        reason: 'Entries with human basis are protected from automated gardener proposals.',
      };
    }
    if (
      item.evidence_hash !== undefined &&
      state.dismissed.some((tuple) =>
        isDismissedMatch(tuple, scopeKey, target.id, target.revision, item.evidence_hash!),
      )
    ) {
      return {
        ...baseOutcome,
        status: 'skipped',
        code: 'previously_dismissed',
        reason: 'Proposal was previously dismissed for this unchanged target revision and evidence.',
      };
    }

    try {
      if (item.action === 'prune') {
        const result = await this.store.put({
          action: 'archive',
          scope: item.scope,
          id: target.id,
          expectedRevision: target.revision,
          reason: item.reason,
          source: { writer: 'consolidator' },
          pending: true,
          signal,
        });
        return {
          ...baseOutcome,
          status: 'proposed',
          proposal_id: result.entry.id,
          proposal_revision: result.entry.revision,
          operation_id: result.operationId,
        };
      }

      if (item.action === 'dedup-merge') {
        if (item.survivor_id === undefined || item.survivor_revision === undefined || item.survivor_id === target.id) {
          return {
            ...baseOutcome,
            status: 'rejected',
            code: 'invalid_survivor',
            reason: 'dedup-merge requires a distinct existing survivor_id and survivor_revision.',
          };
        }
        const survivor = await this.store.get(item.scope, item.survivor_id);
        if (survivor === undefined || !isMemoryVisibleOnHost(survivor, hostId)) {
          return { ...baseOutcome, status: 'rejected', code: 'survivor_not_found', reason: 'Survivor memory was not found on this host.' };
        }
        if (survivor.status !== 'active' || survivor.revision !== item.survivor_revision) {
          return { ...baseOutcome, status: 'rejected', code: 'covered_target_changed', reason: 'Survivor must be active at the exact expected revision.' };
        }
        if (memoryApplicability(survivor) === 'expired') {
          return { ...baseOutcome, status: 'rejected', code: 'survivor_expired', reason: 'Survivor memory is expired and cannot cover another entry.' };
        }
        const targetPortable = isMemoryPortableForSync(target);
        const survivorPortable = isMemoryPortableForSync(survivor);
        if (targetPortable && !survivorPortable) {
          return {
            ...baseOutcome,
            status: 'rejected',
            code: 'applicability_narrowed',
            reason: 'Cannot merge a portable entry into a machine-local survivor.',
          };
        }
        if (!targetPortable && !survivorPortable && target.origin_host_id !== survivor.origin_host_id) {
          return {
            ...baseOutcome,
            status: 'rejected',
            code: 'applicability_narrowed',
            reason: 'Machine-local survivor host does not match target host.',
          };
        }
        if (!isLosslesslyCovered(target, survivor)) {
          return {
            ...baseOutcome,
            status: 'rejected',
            code: 'uncovered_target',
            reason: 'Survivor does not deterministically cover target content; review lexical overlap manually.',
          };
        }
        const result = await this.store.put({
          action: 'archive',
          scope: item.scope,
          id: target.id,
          expectedRevision: target.revision,
          covered_by: { id: survivor.id, expected_revision: survivor.revision },
          reason: item.reason,
          source: { writer: 'consolidator' },
          pending: true,
          signal,
        });
        return {
          ...baseOutcome,
          status: 'proposed',
          proposal_id: result.entry.id,
          proposal_revision: result.entry.revision,
          operation_id: result.operationId,
        };
      }

      const patch = item.metadata_patch;
      if (
        patch === undefined ||
        (patch.applicability === undefined && patch.validity === undefined && patch.basis === undefined)
      ) {
        return {
          ...baseOutcome,
          status: 'rejected',
          code: 'invalid_metadata_patch',
          reason: 'metadata-fix requires at least one whitelisted metadata field.',
        };
      }
      const nextApplicability = patch.applicability ?? target.applicability;
      const nextOriginHostId =
        nextApplicability === 'machine-local'
          ? target.origin_host_id ?? hostId
          : nextApplicability === 'portable'
            ? undefined
            : target.origin_host_id;
      const result = await this.store.put({
        action: 'update',
        scope: item.scope,
        id: target.id,
        expectedRevision: target.revision,
        type: target.type,
        title: target.title,
        body: target.body,
        pinned: target.pinned,
        applicability: nextApplicability,
        origin_host_id: nextOriginHostId,
        validity: patch.validity === undefined ? target.validity : patch.validity,
        basis: patch.basis ?? target.basis,
        reason: item.reason,
        source: { writer: 'consolidator' },
        pending: true,
        signal,
      });
      if (result.outcome === 'unchanged') {
        return {
          ...baseOutcome,
          status: 'skipped',
          code: 'unchanged',
          reason: 'Metadata already matches the requested patch.',
        };
      }
      return {
        ...baseOutcome,
        status: 'proposed',
        proposal_id: result.entry.id,
        proposal_revision: result.entry.revision,
        operation_id: result.operationId,
      };
    } catch (error) {
      if (error instanceof MemoryDomainError) {
        return { ...baseOutcome, status: 'rejected', code: error.code, reason: error.message };
      }
      throw error;
    }
  }

  private async reconcileSchedule(): Promise<void> {
    if (this.disposed) return;
    if (this.scheduleTimer !== undefined) {
      clearTimeout(this.scheduleTimer);
      this.scheduleTimer = undefined;
    }
    let settings: MemoryConfig | undefined;
    try {
      settings = this.config.get<MemoryConfig>(MEMORY_SECTION);
    } catch {
      return;
    }
    if (!memoryEnabled(settings) || settings.gardener?.enabled !== true) return;
    const intervalMs = Math.max(1, settings.gardener.interval_hours ?? 168) * 3_600_000;
    let state: GardenerPersistedState;
    try {
      state = await this.loadState();
    } catch (error) {
      if (!this.disposed) {
        this.log.warn('Failed to read memory gardener schedule', error);
        this.scheduleTimer = setTimeout(() => void this.reconcileSchedule(), Math.min(intervalMs, FAILED_SCAN_RETRY_MS));
        this.scheduleTimer.unref?.();
      }
      return;
    }
    if (this.disposed) return;
    const now = Date.now();
    const lastScan = Date.parse(state.lastScheduledScanAt ?? '');
    const start = this.lastScheduledFailureAt ?? (lastScan > 0 ? lastScan : now);
    const interval = this.lastScheduledFailureAt === undefined ? intervalMs : Math.min(intervalMs, FAILED_SCAN_RETRY_MS);
    const deadline = Math.max(now + 1_000, Math.min(now, start) + interval);
    const wake = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        this.scheduleTimer = undefined;
        void this.runScheduledScan();
      } else {
        this.scheduleTimer = setTimeout(wake, Math.min(MAX_TIMER_MS, remaining));
        this.scheduleTimer.unref?.();
      }
    };
    wake();
  }

  private async runScheduledScan(): Promise<MemoryGardenerScanResponse | undefined> {
    if (this.disposed) return undefined;
    if (this.scheduledFlight !== undefined) return this.scheduledFlight;
    const flight = (async () => {
      try {
        const scopes: MemoryScope[] = [{ kind: 'global' }];
        const memoryConfig = this.readMemoryConfig();
        const catalog = await this.workspaces.load();
        const bindings = (await this.scopes.listProjectBindings?.()) ?? [];
        const workspaceIds = (await this.scopes.listWorkspaceIds?.()) ?? [];
        for (const workspaceId of workspaceIds) {
          if (scopes.length >= 32) break;
          if (!(await this.isWorkspaceMemoryEnabled(workspaceId, memoryConfig, catalog, bindings))) continue;
          scopes.push({ kind: 'workspace', workspaceId });
        }
        const report = await this.scan({ scopes });
        this.latestScheduled = report;
        this.lastScheduledFailureAt = undefined;
        await this.withStateLock(async () => {
          const current = await this.loadState();
          await this.saveState({ ...current, lastScheduledScanAt: report.scanned_at });
        });
        return report;
      } catch (error) {
        this.log.warn('Memory gardener scheduled scan failed', error);
        this.lastScheduledFailureAt = Date.now();
        return undefined;
      } finally {
        this.scheduledFlight = undefined;
        void this.reconcileSchedule();
      }
    })();
    this.scheduledFlight = flight;
    return flight;
  }
}

registerScopedService(LifecycleScope.App, IMemoryGardenerService, MemoryGardenerService, ScopeActivation.OnDemand, 'memory');
