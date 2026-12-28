import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  Error2, ErrorCodes, IAgentLifecycleService, IAtomicDocumentStore, IBootstrapService, IFileService, IFileSystemStorageService,
  IBlobStore, ILogService, ISessionContext, ISessionIndex, ISessionManager, ISessionMetadata, IWorkAdmissionService, isError2,
  isStorageError, legacySessionMetaScopeOf, promptIngressLockKey, SESSION_LOCK_SCOPE, SESSION_MOVE_INTENT_SCOPE, StorageErrors,
  sessionScopeOf, workspacePersistenceScope, type IStorageLock, type Scope,
} from '@kiki/agent-core-v2';
import { ScopedMediaStore } from '@kiki/agent-core-v2/agent/media/sessionMediaStoreService';
import { AGENT_META_OVERLAY_INDEX_KEY, mergeOverlayAgentIds } from '@kiki/agent-core-v2/session/sessionMetadata/agentMetaOverlay';
import { fileNotFoundError } from '@kiki/agent-core-v2/app/file/fileService';
import type { PromptItem, PromptSubmission, PromptSubmitResult, PromptSubmitReceipt } from '@kiki/protocol';
import { assertPromptFileRefs, sessionPromptFiles } from '../lib/promptMedia';
import { detachSlicedString } from '../lib/detachString';
import { mapError } from '../transport/errors';
import { withRestorePriority, type RestoreProgress } from '@kiki/agent-core-v2/session/agentLifecycle/restoreTiming';
import { abortable } from '@kiki/agent-core-v2/_base/utils/abort';

export type PromptIngressResult = PromptSubmitResult & Pick<PromptSubmitReceipt, 'resolved_parts'>;
export type PromptIngressItem = PromptItem & { readonly agent_id?: string };

const PAGE_SIZE = 64;
const INDEX_KEY = 'index.json';
const STATE_META_CACHE_MAX_ENTRIES = 256;
const PAYLOAD_CACHE_MAX_ENTRIES = 128;
const DEFAULT_SUBMIT_SETTLE_TIMEOUT_MS = 5_000;
const ADMISSION_ERROR_TEXT_MAX_CHARS = 300;
const ADMISSION_ERROR_CAUSE_MAX_CHARS = 500;
const ADMISSION_ERROR_CAUSE_MAX_DEPTH = 4;
const ADMISSION_DETAIL_NUMBER_KEYS = [
  'statusCode', 'upstreamStatus', 'status', 'retryAfterMs', 'retry_attempts', 'retry_max_attempts', 'limit', 'current',
] as const;
const ADMISSION_DETAIL_BOOLEAN_KEYS = ['upstream_retryable', 'retryable'] as const;
const ADMISSION_DETAIL_STRING_KEYS = [
  'upstreamErrorCode', 'upstreamErrorType', 'networkErrorCode', 'errorSource', 'requestId', 'traceId',
  'finishReason', 'rawFinishReason', 'request_delivery', 'request_output', 'error_kind', 'phase', 'reason', 'operationId',
  'alias', 'fromModel', 'toModel', 'mode', 'overflowMode', 'effortMismatch', 'matchedRuleId',
] as const;

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function clipSingleLine(text: string, maxChars: number): string {
  const normalized = text.replaceAll(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return maxChars <= 3 ? normalized.slice(0, maxChars) : `${normalized.slice(0, maxChars - 3)}...`;
}

function readSafeCodeScalar(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const clipped = clipSingleLine(value, 120);
    return clipped.length > 0 ? clipped : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function projectSafeUpstreamDetails(value: unknown): Record<string, unknown> | undefined {
  const record = asPlainRecord(value);
  if (record === undefined) return undefined;
  const projected: Record<string, unknown> = {};
  const code = readSafeCodeScalar(record['code']);
  if (code !== undefined) projected['code'] = code;
  if (typeof record['type'] === 'string') {
    const type = clipSingleLine(record['type'], 120);
    if (type.length > 0) projected['type'] = type;
  }
  if (typeof record['status'] === 'string') {
    const status = clipSingleLine(record['status'], 120);
    if (status.length > 0) projected['status'] = status;
  }
  if (typeof record['message'] === 'string') {
    const message = clipSingleLine(record['message'], ADMISSION_ERROR_TEXT_MAX_CHARS);
    if (message.length > 0) projected['message'] = message;
  }
  return Object.keys(projected).length > 0 ? projected : undefined;
}

function mergeSafeAdmissionDetails(target: Record<string, unknown>, source: unknown): void {
  const record = asPlainRecord(source);
  if (record === undefined) return;
  for (const key of ADMISSION_DETAIL_NUMBER_KEYS) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) target[key] = value;
  }
  for (const key of ADMISSION_DETAIL_BOOLEAN_KEYS) {
    const value = record[key];
    if (typeof value === 'boolean') target[key] = value;
  }
  for (const key of ADMISSION_DETAIL_STRING_KEYS) {
    const value = record[key];
    if (key === 'upstreamErrorCode' || key === 'networkErrorCode') {
      const scalar = readSafeCodeScalar(value);
      if (scalar !== undefined) target[key] = scalar;
      continue;
    }
    if (typeof value === 'string') {
      const clipped = clipSingleLine(value, ADMISSION_ERROR_TEXT_MAX_CHARS);
      if (clipped.length > 0) target[key] = clipped;
    }
  }
  const upstreamDetails = projectSafeUpstreamDetails(record['upstreamDetails']);
  if (upstreamDetails !== undefined) target['upstreamDetails'] = upstreamDetails;
}

function summarizeErrorCause(error: unknown, outerMessage: string): string | undefined {
  const root = asPlainRecord(error);
  if (root === undefined) return undefined;
  const parts: string[] = [];
  const seen = new Set<unknown>([error]);
  let current: unknown = root['cause'];
  while (current !== undefined && current !== null && parts.length < ADMISSION_ERROR_CAUSE_MAX_DEPTH && !seen.has(current)) {
    seen.add(current);
    if (typeof current === 'string') {
      const clipped = clipSingleLine(current, ADMISSION_ERROR_TEXT_MAX_CHARS);
      if (clipped.length > 0 && !parts.some((part) => part.includes(clipped))) parts.push(clipped);
      break;
    }
    const record = asPlainRecord(current);
    if (record === undefined) break;
    const message = typeof record['message'] === 'string'
      ? clipSingleLine(record['message'], ADMISSION_ERROR_TEXT_MAX_CHARS)
      : '';
    const statusCandidate = record['statusCode'] ?? record['status'] ?? record['upstreamStatus'];
    const status = typeof statusCandidate === 'number' && Number.isFinite(statusCandidate) ? statusCandidate : undefined;
    const code = readSafeCodeScalar(record['code']);
    const meta: string[] = [];
    if (status !== undefined && !message.includes(String(status))) meta.push(`status=${String(status)}`);
    if (code !== undefined && !message.includes(code)) meta.push(`code=${code}`);
    const label = message.length > 0
      ? (meta.length > 0 ? `${message} (${meta.join(', ')})` : message)
      : meta.join(', ');
    if (label.length > 0 && !parts.some((part) => part.includes(label))) parts.push(label);
    current = record['cause'];
  }
  if (parts.length === 0) return undefined;
  const joined = clipSingleLine(parts.join(' → '), ADMISSION_ERROR_CAUSE_MAX_CHARS);
  const normalizedOuter = outerMessage.replaceAll(/\s+/g, ' ').trim();
  if (joined.length === 0 || (normalizedOuter.length > 0 && normalizedOuter.includes(joined))) return undefined;
  return joined;
}

function toAdmissionError(error: unknown, requestId: string): NonNullable<PromptItem['admission_error']> {
  const mapped = mapError(error, requestId);
  const chain: Record<string, unknown>[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && chain.length <= ADMISSION_ERROR_CAUSE_MAX_DEPTH && !seen.has(current)) {
    seen.add(current);
    const record = asPlainRecord(current);
    if (record === undefined) break;
    chain.push(record);
    current = record['cause'];
  }
  const details: Record<string, unknown> = {};
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const entry = chain[i]!;
    mergeSafeAdmissionDetails(details, entry['details']);
    const statusCandidate = entry['statusCode'] ?? entry['status'] ?? entry['upstreamStatus'];
    if (typeof statusCandidate === 'number' && Number.isFinite(statusCandidate) && details['statusCode'] === undefined) {
      details['statusCode'] = statusCandidate;
    }
  }
  if ('details' in mapped) mergeSafeAdmissionDetails(details, mapped.details);
  const cause = summarizeErrorCause(error, mapped.msg);
  const result: { code: number; message: string; details?: Record<string, unknown>; cause?: string } = {
    code: mapped.code,
    message: mapped.msg,
  };
  if (Object.keys(details).length > 0) result.details = details;
  if (cause !== undefined) result.cause = cause;
  return result;
}

export interface PromptIngressOptions {
  readonly submitSettleTimeoutMs?: number;
}

interface CachedSessionStateMeta {
  readonly fingerprint: string;
  readonly private: boolean;
  readonly agentIds: ReadonlySet<string>;
}

type Admission = NonNullable<PromptItem['admission']>;
interface Target { readonly sessionId: string; readonly scope: string }
interface Entry {
  readonly version: 1;
  readonly key: string;
  readonly ordinal: number;
  readonly agentId: string;
  readonly fingerprint: string;
  readonly body: PromptSubmission;
  readonly createdAt: string;
  readonly owner: string;
  readonly admission: Admission;
  readonly stage: 'restoring' | 'submitting';
  readonly steerTarget?: { readonly turnId?: number; readonly promptId?: string };
  readonly cancelRequested?: boolean;
  readonly cancelQueuedOnly?: boolean;
  readonly error?: PromptItem['admission_error'];
  readonly result?: PromptIngressResult;
  readonly restoreProgress?: PromptItem['restore_progress'];
  readonly duplicateOf?: string;
  readonly contentIdentity?: string;
  readonly externalUncertaintyHold?: { readonly promptId: string };
}
interface Index { readonly next: number }
interface IndexPage { readonly keys: readonly (string | null)[] }
export type ExternalUncertaintySettlement =
  | { readonly kind: 'steered' }
  | { readonly kind: 'queued'; readonly deliveryReason: 'executor_deferred' | 'no_active_turn' };
export interface PromptBeforeSubmitOptions {
  readonly liveSessionPinned?: boolean;
  readonly onSubphase?: (name: string, elapsedMs: number) => void;
}
export interface PromptIngressExecution {
  readonly body: PromptSubmission;
  readonly fingerprint: string;
  readonly files: IFileService;
  readonly signal: AbortSignal;
  readonly steerTarget?: { readonly turnId?: number; readonly promptId?: string };
  onRestoreProgress(progress: RestoreProgress): void;
  beforeSubmit(options?: PromptBeforeSubmitOptions): Promise<void>;
  onSteerHandedOff?(): void;
  onExternalUncertainty?(baseReceipt: PromptIngressResult): void;
}
interface Consumer {
  submit(sessionId: string, execution: PromptIngressExecution): Promise<PromptIngressResult>;
  cancel(sessionId: string, agentId: string, promptId: string, signal: AbortSignal, queuedOnly?: boolean): Promise<void>;
  projectDelivery?(sessionId: string, agentId: string, result: PromptItem): PromptItem;
  resolveExternalSettlement?(sessionId: string, agentId: string, promptId: string): ExternalUncertaintySettlement | undefined;
}

const WORKER_LOCK_RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000] as const;
const SWITCH_OUTBOX_RETRY_DELAYS_MS = [1_000, 2_000, 5_000] as const;

export class PromptIngress {
  private readonly owner = randomUUID();
  private readonly workers = new Map<string, { controller: AbortController; promise: Promise<void>; cancelAttempted: boolean; cancelHandled: boolean }>();
  private readonly lockRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly unsettledSubmits = new Map<string, Promise<PromptIngressResult>>();
  private readonly cancelControllers = new Set<AbortController>();
  private readonly closeController = new AbortController();
  private readonly submitSettleTimeoutMs: number;
  private readonly targetTails = new Map<string, Promise<void>>();
  private readonly progress = new Map<string, NonNullable<PromptItem['restore_progress']>>();
  private readonly pendingContent = new Map<string, { readonly key: string; readonly promptId: string }>();
  private readonly stateMetaCache = new Map<string, CachedSessionStateMeta>();
  private readonly stateMetaFlights = new Map<string, Promise<CachedSessionStateMeta | undefined>>();
  private readonly payloadCache = new Map<string, PromptSubmission>();
  private readonly mutexes = new Map<string, Promise<void>>();
  private readonly sessionIngressLocks = new Map<string, { refs: number; readonly ready: Promise<IStorageLock> }>();
  private readonly publishedPageKeys = new Set<string>();
  private readonly preemptReleases = new Map<string, () => void>();
  private readonly inFlightDurableSteers = new Map<string, { readonly target: Target; readonly key: string; readonly progressKey: string }>();
  private readonly heldExternalUncertainties = new Map<string, { readonly target: Target; readonly key: string; readonly progressKey: string }>();
  private readonly pendingExternalReconciliations = new Map<string, ExternalUncertaintySettlement>();
  private readonly externalReconcileRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;
  private outboxFlight?: Promise<void>;
  private rerunOutbox = false;
  private outboxRetryTimer?: ReturnType<typeof setTimeout>;
  private outboxRetryAttempt = 0;
  private readonly admissionListener: { dispose(): void };

  constructor(private readonly core: Scope, private readonly consumer: Consumer, options?: PromptIngressOptions) {
    this.submitSettleTimeoutMs = Math.max(1, options?.submitSettleTimeoutMs ?? DEFAULT_SUBMIT_SETTLE_TIMEOUT_MS);
    const admission = core.accessor.get(IWorkAdmissionService);
    let previous = admission.state().operationId;
    this.admissionListener = admission.onDidChange(() => {
      const current = admission.state().operationId;
      const reopened = previous !== undefined && current === undefined;
      previous = current;
      if (!this.closed && reopened) this.start();
    });
  }

  private isSwitchOutboxEnabled(): boolean {
    const bootstrap = this.core.accessor.get(IBootstrapService);
    return bootstrap.getEnv('KIKI_RUNTIME_MANAGED') === '1' || bootstrap.getEnv('KIKI_DESKTOP_BUNDLED') === '1';
  }

  private clearOutboxRetry(): void {
    if (this.outboxRetryTimer === undefined) return;
    clearTimeout(this.outboxRetryTimer);
    this.outboxRetryTimer = undefined;
  }

  private scheduleOutboxRetry(): void {
    if (this.closed || this.outboxRetryTimer !== undefined) return;
    const delayMs = SWITCH_OUTBOX_RETRY_DELAYS_MS[this.outboxRetryAttempt];
    if (delayMs === undefined) return;
    this.outboxRetryAttempt += 1;
    const timer = setTimeout(() => {
      this.outboxRetryTimer = undefined;
      if (!this.closed && this.core.accessor.get(IWorkAdmissionService).state().operationId === undefined) {
        this.start();
      }
    }, delayMs);
    timer.unref?.();
    this.outboxRetryTimer = timer;
  }

  private kickSwitchOutbox(): void {
    this.outboxRetryAttempt = 0;
    this.clearOutboxRetry();
    this.start();
  }

  start(): void {
    if (this.closed || !this.isSwitchOutboxEnabled()) return;
    this.clearOutboxRetry();
    if (this.outboxFlight !== undefined) {
      this.rerunOutbox = true;
      return;
    }
    const runPass = async (): Promise<void> => {
      do {
        this.rerunOutbox = false;
        await this.drainSwitchOutbox();
      } while (this.rerunOutbox && !this.closed && this.core.accessor.get(IWorkAdmissionService).state().operationId === undefined);
    };
    this.outboxFlight = runPass().catch(error => {
      this.core.accessor.get(ILogService).warn('switch outbox recovery failed; saved messages remain available', { error: error instanceof Error ? error.message : String(error) });
    }).finally(() => {
      this.outboxFlight = undefined;
      if (this.rerunOutbox && !this.closed && this.core.accessor.get(IWorkAdmissionService).state().operationId === undefined) {
        this.start();
      }
    });
  }

  private async registerSwitchEntry(target: Target, key: string): Promise<void> {
    const scope = 'runtime/switch-outbox';
    const lock = await this.core.accessor.get(IFileSystemStorageService).acquireLock(scope, 'mutation.lock', { waitForMs: 5000 });
    try {
      const index = await this.documents().get<Index>(scope, INDEX_KEY);
      const ordinal = index?.next ?? 0;
      await this.documents().update<{ entries: { target: Target; key: string }[] }>(scope, `${Math.floor(ordinal / PAGE_SIZE)}.json`, page =>
        ({ entries: [...(page?.entries ?? []), { target, key }] }));
      await this.documents().set(scope, INDEX_KEY, { next: ordinal + 1 });
    } finally { await lock.release(); }
  }

  private async readSwitchOutboxEntryReadOnly(target: Target, key: string): Promise<Entry | undefined> {
    const scope = `${target.scope}/prompt-ingress/requests`;
    const file = `${key}.json`;
    const storage = this.core.accessor.get(IFileSystemStorageService);
    if (typeof storage.read === 'function') {
      const bytes = await storage.read(scope, file, { recoverMissing: false });
      if (bytes === undefined) return undefined;
      const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (!this.isValidEntry(parsed)) {
        throw new Error(`Invalid switch-outbox request document for ${target.sessionId}/${key}`);
      }
      return parsed;
    }
    const parsed = await this.documents().get<unknown>(scope, file, { recoverMissing: false });
    if (parsed === undefined) return undefined;
    if (!this.isValidEntry(parsed)) {
      throw new Error(`Invalid switch-outbox request document for ${target.sessionId}/${key}`);
    }
    return parsed;
  }

  private async drainSwitchOutbox(): Promise<void> {
    const scope = 'runtime/switch-outbox';
    const index = await this.documents().get<Index>(scope, INDEX_KEY, { recoverMissing: false });
    let hadRetryableFailure = false;
    for (let page = 0; page * PAGE_SIZE < (index?.next ?? 0); page++) {
      const entries = await this.documents().get<{ entries: { target: Target; key: string }[] }>(scope, `${page}.json`, {
        recoverMissing: false,
      });
      for (const { target, key } of entries?.entries ?? []) {
        if (this.closed || this.core.accessor.get(IWorkAdmissionService).state().operationId !== undefined) return;
        try {
          const snapshot = await this.readSwitchOutboxEntryReadOnly(target, key);
          if (snapshot?.admission !== 'waiting_switch') continue;
          await this.core.accessor.get(IWorkAdmissionService).run('switch-outbox-prepare', async () => {
            const entry = await this.lockedKey(target, key, async () => {
              const current = await this.read(target, key);
              if (current?.admission !== 'waiting_switch') return undefined;
              const next: Entry = { ...current, admission: 'restoring', owner: this.owner };
              await this.publish(target, next);
              return next;
            });
            if (entry !== undefined) this.schedule(target, entry);
          });
        } catch (error) {
          if (this.closed || (isError2(error) && error.code === ErrorCodes.WORK_ADMISSION_FENCED)) return;
          this.core.accessor.get(ILogService).warn('switch outbox skipped unavailable entry', {
            sessionId: target.sessionId,
            key,
            error: error instanceof Error ? error.message : String(error),
          });
          if (!(isError2(error) && (error.code === ErrorCodes.SESSION_NOT_FOUND || error.code === ErrorCodes.WORKSPACE_NOT_FOUND))) {
            hadRetryableFailure = true;
          }
        }
      }
    }
    if (hadRetryableFailure && !this.closed && this.core.accessor.get(IWorkAdmissionService).state().operationId === undefined) {
      this.scheduleOutboxRetry();
    } else if (!hadRetryableFailure) {
      this.outboxRetryAttempt = 0;
    }
  }

  submitWaitingSwitch(sessionId: string, body: PromptSubmission, fingerprint: string, steerTarget?: PromptIngressExecution['steerTarget']): Promise<PromptItem> {
    if (!this.isSwitchOutboxEnabled()) throw new Error2(ErrorCodes.WORK_ADMISSION_FENCED, 'Waiting to send after the server switch.');
    return this.submitAdmitted(sessionId, body, fingerprint, steerTarget, true);
  }

  private async stateFingerprint(scope: string): Promise<string | undefined> {
    const storage = this.core.accessor.get(IFileSystemStorageService);
    if (storage.stat !== undefined) {
      const [info, overlayInfo] = await Promise.all([
        storage.stat(scope, 'state.json'),
        storage.stat(scope, AGENT_META_OVERLAY_INDEX_KEY),
      ]);
      if (info === undefined) return undefined;
      const overlayPart = overlayInfo === undefined ? '' : `|${overlayInfo.size}:${overlayInfo.revision}:${overlayInfo.identity ?? ''}`;
      return `${info.size}:${info.revision}:${info.identity ?? ''}${overlayPart}`;
    }
    const [size, mtime, overlaySize, overlayMtime] = await Promise.all([
      storage.size(scope, 'state.json'),
      storage.mtime(scope, 'state.json'),
      storage.size(scope, AGENT_META_OVERLAY_INDEX_KEY),
      storage.mtime(scope, AGENT_META_OVERLAY_INDEX_KEY),
    ]);
    if (size === undefined && mtime === undefined) return undefined;
    const overlayPart = overlaySize === undefined && overlayMtime === undefined ? '' : `|${overlaySize ?? -1}:${overlayMtime ?? -1}`;
    return `${size ?? -1}:${mtime ?? -1}${overlayPart}`;
  }

  private async readColdStateMeta(scope: string): Promise<CachedSessionStateMeta | undefined> {
    const fingerprint = await this.stateFingerprint(scope);
    if (fingerprint === undefined) {
      this.stateMetaCache.delete(scope);
      return undefined;
    }
    const cached = this.stateMetaCache.get(scope);
    if (cached?.fingerprint === fingerprint) {
      this.stateMetaCache.delete(scope);
      this.stateMetaCache.set(scope, cached);
      return cached;
    }
    const flightKey = `${scope}\0${fingerprint}`;
    let flight = this.stateMetaFlights.get(flightKey);
    if (flight === undefined) {
      flight = (async (): Promise<CachedSessionStateMeta | undefined> => {
        const metadata = await this.documents().get<{ private?: boolean; agents?: Record<string, unknown>; agentOverlayCompactedRevision?: unknown }>(scope, 'state.json');
        if (metadata === undefined) return undefined;
        const agentIds = await mergeOverlayAgentIds(this.documents(), scope, metadata);
        const entry: CachedSessionStateMeta = {
          fingerprint,
          private: metadata.private === true,
          agentIds,
        };
        const after = await this.stateFingerprint(scope);
        if (after === fingerprint) {
          this.stateMetaCache.delete(scope);
          this.stateMetaCache.set(scope, entry);
          if (this.stateMetaCache.size > STATE_META_CACHE_MAX_ENTRIES) {
            this.stateMetaCache.delete(this.stateMetaCache.keys().next().value!);
          }
        }
        return entry;
      })().finally(() => {
        if (this.stateMetaFlights.get(flightKey) === flight) this.stateMetaFlights.delete(flightKey);
      });
      this.stateMetaFlights.set(flightKey, flight);
    }
    return flight;
  }

  private async target(sessionId: string, agentId: string): Promise<Target> {
    const live = this.core.accessor.get(ISessionManager).get(sessionId);
    if (live !== undefined) {
      const ctx = live.accessor.get(ISessionContext);
      if (ctx.ephemeral) throw new Error2(ErrorCodes.REQUEST_INVALID, 'Save this temporary session before using durable admission.');
      const scope = sessionScopeOf(workspacePersistenceScope(this.core.accessor.get(IBootstrapService).scope('sessions'), ctx.workspaceId), sessionId);
      if (agentId !== 'main') {
        const present = live.accessor.get(IAgentLifecycleService).get(agentId) !== undefined ||
          (await live.accessor.get(ISessionMetadata).read()).agents?.[agentId] !== undefined;
        if (!present) throw new Error2(ErrorCodes.AGENT_NOT_FOUND, `agent ${agentId} does not exist`);
      }
      return { sessionId, scope };
    }
    const summary = await this.core.accessor.get(ISessionIndex).get(sessionId);
    if (summary === undefined) throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${sessionId} does not exist`);
    const scope = sessionScopeOf(workspacePersistenceScope(this.core.accessor.get(IBootstrapService).scope('sessions'), summary.workspaceId), sessionId);
    if (agentId !== 'main') {
      const metadata = await this.readColdStateMeta(scope);
      if (metadata?.agentIds.has(agentId) !== true) throw new Error2(ErrorCodes.AGENT_NOT_FOUND, `agent ${agentId} does not exist`);
    }
    return { sessionId, scope };
  }

  private key(agentId: string, promptId: string): string {
    return createHash('sha256').update(JSON.stringify([agentId, promptId])).digest('hex');
  }

  private documents() { return this.core.accessor.get(IAtomicDocumentStore); }
  private media(target: Target): ScopedMediaStore {
    return new ScopedMediaStore(`${target.scope}/media`, this.core.accessor.get(IFileSystemStorageService), this.documents(),
      this.core.accessor.get(IBlobStore), target.scope);
  }
  private async withMutex<T>(mutexKey: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.mutexes.get(mutexKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    this.mutexes.set(mutexKey, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.mutexes.get(mutexKey) === tail) this.mutexes.delete(mutexKey);
    }
  }
  private async verifySessionIngressOwnership(target: Target): Promise<void> {
    const pendingMove = await this.documents().get<unknown>(SESSION_MOVE_INTENT_SCOPE, `${target.sessionId}.json`, {
      recoverMissing: false,
    });
    if (pendingMove !== undefined) {
      throw new Error2(ErrorCodes.SESSION_BUSY, `session ${target.sessionId} is being moved to another workspace`);
    }
    const sessionsScope = this.core.accessor.get(IBootstrapService).scope('sessions');
    const live = this.core.accessor.get(ISessionManager).get(target.sessionId);
    if (live !== undefined) {
      const ctx = live.accessor.get(ISessionContext);
      const liveScope = sessionScopeOf(workspacePersistenceScope(sessionsScope, ctx.workspaceId), target.sessionId);
      if (liveScope !== target.scope) {
        throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${target.sessionId} moved to another workspace`);
      }
      return;
    }
    const latestSummary = await this.core.accessor.get(ISessionIndex).get(target.sessionId);
    if (latestSummary === undefined) {
      throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${target.sessionId} does not exist`);
    }
    const expectedScope = sessionScopeOf(workspacePersistenceScope(sessionsScope, latestSummary.workspaceId), target.sessionId);
    if (expectedScope !== target.scope) {
      throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${target.sessionId} moved to another workspace`);
    }
    const storage = this.core.accessor.get(IFileSystemStorageService);
    if (typeof storage.size === 'function') {
      const hasState =
        (await storage.size(target.scope, 'state.json')) !== undefined ||
        (await storage.size(legacySessionMetaScopeOf(target.scope), 'state.json')) !== undefined;
      if (!hasState) {
        throw new Error2(ErrorCodes.SESSION_NOT_FOUND, `session ${target.sessionId} has no saved state in workspace`);
      }
    }
  }
  private hasPinnedLiveSessionScope(target: Target): boolean {
    const live = this.core.accessor.get(ISessionManager).get(target.sessionId);
    if (live === undefined) return false;
    const ctx = live.accessor.get(ISessionContext);
    if (ctx.ephemeral) return false;
    const sessionsScope = this.core.accessor.get(IBootstrapService).scope('sessions');
    return sessionScopeOf(workspacePersistenceScope(sessionsScope, ctx.workspaceId), target.sessionId) === target.scope;
  }
  private cachePayload(progressKey: string, payload: PromptSubmission): void {
    if (this.payloadCache.has(progressKey)) this.payloadCache.delete(progressKey);
    else if (this.payloadCache.size >= PAYLOAD_CACHE_MAX_ENTRIES) {
      const oldest = this.payloadCache.keys().next().value;
      if (oldest !== undefined) this.payloadCache.delete(oldest);
    }
    this.payloadCache.set(progressKey, payload);
  }
  private takeCachedPayload(progressKey: string): PromptSubmission | undefined {
    const cached = this.payloadCache.get(progressKey);
    if (cached !== undefined) this.payloadCache.delete(progressKey);
    return cached;
  }
  private async withSessionIngressLock<T>(target: Target, operation: () => Promise<T>, onReleaseMs?: (elapsedMs: number) => void): Promise<T> {
    const storage = this.core.accessor.get(IFileSystemStorageService);
    const lockKey = promptIngressLockKey(target.scope);
    let entry = this.sessionIngressLocks.get(target.scope);
    if (entry === undefined) {
      let created!: { refs: number; readonly ready: Promise<IStorageLock> };
      const ready = (async (): Promise<IStorageLock> => {
        let lock: IStorageLock | undefined;
        try {
          lock = await storage.acquireLock(SESSION_LOCK_SCOPE, lockKey, { waitForMs: 5000 });
          await this.verifySessionIngressOwnership(target);
          return lock;
        } catch (error) {
          if (this.sessionIngressLocks.get(target.scope) === created) {
            this.sessionIngressLocks.delete(target.scope);
          }
          if (lock !== undefined) {
            await lock.release().catch(() => undefined);
          }
          throw error;
        }
      })();
      created = { refs: 1, ready };
      entry = created;
      this.sessionIngressLocks.set(target.scope, entry);
    } else {
      entry.refs += 1;
    }
    let lock: IStorageLock;
    try {
      lock = await entry.ready;
    } catch (error) {
      entry.refs -= 1;
      if (entry.refs === 0 && this.sessionIngressLocks.get(target.scope) === entry) {
        this.sessionIngressLocks.delete(target.scope);
      }
      throw error;
    }
    try {
      return await operation();
    } finally {
      entry.refs -= 1;
      if (entry.refs === 0) {
        if (this.sessionIngressLocks.get(target.scope) === entry) {
          this.sessionIngressLocks.delete(target.scope);
        }
        const releaseStarted = onReleaseMs === undefined ? 0 : performance.now();
        await lock.release().catch(() => undefined);
        if (onReleaseMs !== undefined) onReleaseMs(Number((performance.now() - releaseStarted).toFixed(2)));
      }
    }
  }
  private lockedIndex<T>(target: Target, operation: () => Promise<T>): Promise<T> {
    return this.withSessionIngressLock(target, () => this.withMutex(`${target.scope}\0index`, async () => {
      const lock = await this.core.accessor.get(IFileSystemStorageService).acquireLock(`${target.scope}/prompt-ingress`, 'mutation.lock', { waitForMs: 5000 });
      try { return await operation(); } finally { await lock.release(); }
    }));
  }
  private async lockedKey<T>(
    target: Target,
    key: string,
    operation: () => Promise<T>,
    options?: PromptBeforeSubmitOptions,
  ): Promise<T> {
    const onSubphase = options?.onSubphase;
    let releaseTotalMs = 0;
    let lockReleased = false;
    const runKeyLock = (): Promise<T> => this.withMutex(`${target.scope}\0key:${key}`, async () => {
      const lock = await this.core.accessor.get(IFileSystemStorageService).acquireLock(`${target.scope}/prompt-ingress`, `${key}.lock`, { waitForMs: 5000 });
      try {
        return await operation();
      } finally {
        const releaseStarted = onSubphase === undefined ? 0 : performance.now();
        await lock.release();
        if (onSubphase !== undefined) {
          releaseTotalMs += performance.now() - releaseStarted;
          lockReleased = true;
        }
      }
    });
    const usePinnedFastPath = options?.liveSessionPinned === true && this.hasPinnedLiveSessionScope(target);
    try {
      if (usePinnedFastPath) {
        return await runKeyLock();
      }
      return await this.withSessionIngressLock(target, runKeyLock, onSubphase === undefined ? undefined : (ms) => {
        releaseTotalMs += ms;
        lockReleased = true;
      });
    } finally {
      if (onSubphase !== undefined && lockReleased) {
        onSubphase('before_submit_release', Number(releaseTotalMs.toFixed(2)));
      }
    }
  }
  private async backUpCorruptDoc(scope: string, key: string): Promise<void> {
    const storage = this.core.accessor.get(IFileSystemStorageService);
    const bytes = await storage.read(scope, key);
    if (bytes !== undefined) await storage.write(scope, `${key}.corrupt-${Date.now()}`, bytes);
  }
  private isValidEntry(value: unknown): value is Entry {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const candidate = value as Partial<Entry>;
    return (
      candidate.version === 1 &&
      typeof candidate.key === 'string' &&
      candidate.key.length > 0 &&
      typeof candidate.ordinal === 'number' &&
      Number.isSafeInteger(candidate.ordinal) &&
      candidate.ordinal >= 0 &&
      typeof candidate.agentId === 'string' &&
      typeof candidate.fingerprint === 'string' &&
      typeof candidate.body === 'object' &&
      candidate.body !== null &&
      typeof candidate.createdAt === 'string' &&
      typeof candidate.owner === 'string' &&
      typeof candidate.admission === 'string' &&
      typeof candidate.stage === 'string'
    );
  }
  private isValidIndex(value: unknown): value is Index {
    return (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      typeof (value as Partial<Index>).next === 'number' &&
      Number.isSafeInteger((value as Partial<Index>).next) &&
      (value as Partial<Index>).next! >= 0
    );
  }
  private isValidIndexPage(value: unknown): value is IndexPage {
    return (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      Array.isArray((value as Partial<IndexPage>).keys)
    );
  }
  private async quarantineRequestAsHeld(target: Target, key: string, ordinal: number): Promise<Entry> {
    const scope = `${target.scope}/prompt-ingress/requests`;
    const fileKey = `${key}.json`;
    await this.backUpCorruptDoc(scope, fileKey);
    let recoveredPayload: PromptSubmission | undefined;
    try {
      const rawPayload = await this.documents().get<unknown>(`${target.scope}/prompt-ingress/payloads`, fileKey);
      if (
        rawPayload !== null &&
        typeof rawPayload === 'object' &&
        !Array.isArray(rawPayload) &&
        Array.isArray((rawPayload as Partial<PromptSubmission>).content)
      ) {
        recoveredPayload = rawPayload as PromptSubmission;
      }
    } catch (error) {
      if (!isStorageError(error, StorageErrors.codes.STORAGE_DECODE_FAILED)) throw error;
    }
    const promptId = typeof recoveredPayload?.prompt_id === 'string' && recoveredPayload.prompt_id.length > 0
      ? recoveredPayload.prompt_id
      : key;
    const heldEntry: Entry = {
      version: 1,
      key,
      ordinal,
      agentId: 'main',
      fingerprint: '',
      body: {
        prompt_id: promptId,
        append_timing: recoveredPayload?.append_timing,
        content: recoveredPayload !== undefined
          ? this.preview(recoveredPayload.content)
          : [{ type: 'text', text: '[Corrupt durable prompt quarantined]' }],
      },
      createdAt: new Date().toISOString(),
      owner: this.owner,
      admission: 'held',
      stage: 'restoring',
      error: {
        code: 50001,
        message: 'Corrupt durable prompt request metadata was quarantined; cancel or resubmit this prompt.',
      },
    };
    await this.save(target, heldEntry);
    return heldEntry;
  }
  private async read(target: Target, key: string, fallbackOrdinal?: number): Promise<Entry | undefined> {
    const scope = `${target.scope}/prompt-ingress/requests`;
    const fileKey = `${key}.json`;
    try {
      const value = await this.documents().get<unknown>(scope, fileKey);
      if (value === undefined) return undefined;
      if (this.isValidEntry(value)) return value;
    } catch (error) {
      if (!isStorageError(error, StorageErrors.codes.STORAGE_DECODE_FAILED)) throw error;
    }
    this.core.accessor.get(ILogService).warn('prompt ingress quarantining corrupt request document as held', { scope, key: fileKey });
    if (fallbackOrdinal !== undefined) return this.quarantineRequestAsHeld(target, key, fallbackOrdinal);
    await this.rebuildIndexAndPages(target);
    return this.documents().get<Entry>(scope, fileKey);
  }
  private async readIndexOrRebuild(target: Target): Promise<Index> {
    const scope = `${target.scope}/prompt-ingress`;
    try {
      const value = await this.documents().get<unknown>(scope, INDEX_KEY);
      if (value === undefined) return { next: 0 };
      if (this.isValidIndex(value)) return value;
    } catch (error) {
      if (!isStorageError(error, StorageErrors.codes.STORAGE_DECODE_FAILED)) throw error;
    }
    this.core.accessor.get(ILogService).warn('prompt ingress quarantining corrupt index document', { scope, key: INDEX_KEY });
    await this.backUpCorruptDoc(scope, INDEX_KEY);
    return this.rebuildIndexAndPages(target);
  }
  private async readPageOrRebuild(target: Target, pageNumber: number): Promise<IndexPage | undefined> {
    const scope = `${target.scope}/prompt-ingress/pages`;
    const fileKey = `${pageNumber}.json`;
    try {
      const value = await this.documents().get<unknown>(scope, fileKey);
      if (value === undefined) return undefined;
      if (this.isValidIndexPage(value)) return value;
    } catch (error) {
      if (!isStorageError(error, StorageErrors.codes.STORAGE_DECODE_FAILED)) throw error;
    }
    this.core.accessor.get(ILogService).warn('prompt ingress quarantining corrupt page document', { scope, key: fileKey });
    await this.backUpCorruptDoc(scope, fileKey);
    await this.rebuildIndexAndPages(target);
    return this.documents().get<IndexPage>(scope, fileKey);
  }
  private async rebuildIndexAndPages(target: Target): Promise<Index> {
    const storage = this.core.accessor.get(IFileSystemStorageService);
    const requestsScope = `${target.scope}/prompt-ingress/requests`;
    const pagesScope = `${target.scope}/prompt-ingress/pages`;
    const files = await storage.list(requestsScope);
    const pageMap = new Map<number, (string | null)[]>();
    const corruptKeys: string[] = [];
    let maxOrdinal = -1;
    const placeEntry = (entry: Entry): void => {
      if (entry.ordinal > maxOrdinal) maxOrdinal = entry.ordinal;
      const pageNum = Math.floor(entry.ordinal / PAGE_SIZE);
      const slot = entry.ordinal % PAGE_SIZE;
      let keys = pageMap.get(pageNum);
      if (keys === undefined) {
        keys = [];
        pageMap.set(pageNum, keys);
      }
      while (keys.length <= slot) keys.push(null);
      keys[slot] = entry.key;
    };
    for (const filename of files) {
      if (!filename.endsWith('.json') || filename.includes('.corrupt-')) continue;
      const key = filename.slice(0, -'.json'.length);
      let decoded: unknown;
      let corrupt = false;
      try {
        decoded = await this.documents().get<unknown>(requestsScope, filename);
      } catch (error) {
        if (!isStorageError(error, StorageErrors.codes.STORAGE_DECODE_FAILED)) throw error;
        corrupt = true;
      }
      if (!corrupt && this.isValidEntry(decoded)) {
        placeEntry(decoded);
      } else if (corrupt || decoded !== undefined) {
        corruptKeys.push(key);
      }
    }
    for (const key of corruptKeys) {
      const heldEntry = await this.quarantineRequestAsHeld(target, key, maxOrdinal + 1);
      placeEntry(heldEntry);
    }
    const existingPages = await storage.list(pagesScope);
    for (const filename of existingPages) {
      if (!filename.endsWith('.json') || filename.includes('.corrupt-')) continue;
      const num = Number(filename.slice(0, -'.json'.length));
      if (!pageMap.has(num)) {
        await storage.delete(pagesScope, filename);
      }
    }
    for (const [pageNum, keys] of pageMap) {
      await this.documents().set<IndexPage>(pagesScope, `${pageNum}.json`, { keys });
    }
    const rebuilt: Index = { next: maxOrdinal + 1 };
    await this.documents().set<Index>(`${target.scope}/prompt-ingress`, INDEX_KEY, rebuilt);
    return rebuilt;
  }
  private async payload(target: Target, key: string): Promise<PromptSubmission> {
    const body = await this.documents().get<PromptSubmission>(`${target.scope}/prompt-ingress/payloads`, `${key}.json`);
    if (body === undefined) throw new Error2(ErrorCodes.INTERNAL, 'The saved prompt payload is unavailable.');
    return body;
  }
  private async save(target: Target, entry: Entry): Promise<void> {
    await this.documents().set(`${target.scope}/prompt-ingress/requests`, `${entry.key}.json`, entry);
  }
  private pageKeyToken(target: Target, entry: Entry): string {
    return `${target.scope}\0${entry.ordinal}\0${entry.key}`;
  }
  private async ensureIndexNext(target: Target, minNext: number): Promise<void> {
    const index = await this.readIndexOrRebuild(target);
    if (index.next >= minNext) return;
    await this.documents().set<Index>(`${target.scope}/prompt-ingress`, INDEX_KEY, { next: minNext });
  }
  private async publish(target: Target, entry: Entry, holdsIndexLock = false): Promise<void> {
    const token = this.pageKeyToken(target, entry);
    if (this.publishedPageKeys.has(token)) {
      await this.save(target, entry);
      return;
    }
    const ensureIndexAndPage = async (): Promise<void> => {
      const settledMetadata = await Promise.allSettled([
        this.ensureIndexNext(target, entry.ordinal + 1),
        this.ensurePageKey(target, entry),
      ]);
      for (const outcome of settledMetadata) {
        if (outcome.status === 'rejected') throw outcome.reason;
      }
    };
    const ensureMetadata = holdsIndexLock
      ? ensureIndexAndPage()
      : this.lockedIndex(target, ensureIndexAndPage);
    const settled = await Promise.allSettled([
      this.save(target, entry),
      ensureMetadata,
    ]);
    for (const outcome of settled) {
      if (outcome.status === 'rejected') throw outcome.reason;
    }
    this.publishedPageKeys.add(token);
  }
  private async ensurePageKey(target: Target, entry: Entry): Promise<void> {
    const pageNum = Math.floor(entry.ordinal / PAGE_SIZE);
    const scope = `${target.scope}/prompt-ingress/pages`;
    const fileKey = `${pageNum}.json`;
    const updatePage = () => this.documents().update<IndexPage>(scope, fileKey, current => {
      const slot = entry.ordinal % PAGE_SIZE;
      const validCurrent = this.isValidIndexPage(current) ? current : undefined;
      if (validCurrent?.keys[slot] === entry.key) return validCurrent;
      const keys = [...(validCurrent?.keys ?? [])];
      keys[slot] = entry.key;
      return { keys };
    });
    try {
      await updatePage();
    } catch (error) {
      if (!isStorageError(error, StorageErrors.codes.STORAGE_DECODE_FAILED)) throw error;
      await this.backUpCorruptDoc(scope, fileKey);
      await this.rebuildIndexAndPages(target);
      await updatePage();
    }
  }
  private preview(content: PromptSubmission['content']): PromptSubmission['content'] {
    let text = '';
    for (const part of content) {
      if (part.type === 'text') text += (text ? '\n' : '') + part.text.slice(0, 1024 - text.length);
      if (text.length >= 1024) break;
    }
    return [{ type: 'text', text: detachSlicedString(text || '[Attachment]') }];
  }
  private progressSnapshot(key: string): PromptItem['restore_progress'] {
    const progress = this.progress.get(key);
    return progress === undefined ? undefined : { ...progress, elapsed_ms: Math.max(progress.elapsed_ms, Date.now() - Date.parse(progress.started_at)) };
  }

  private async item(target: Target, entry: Entry, full = true, knownBody?: PromptSubmission): Promise<PromptIngressItem> {
    const result = entry.result === undefined ? undefined : full
      ? await this.documents().get<PromptSubmitResult>(`${target.scope}/prompt-ingress/results`, `${entry.key}.json`) : entry.result;
    const body = full && result === undefined ? (knownBody ?? await this.payload(target, entry.key)) : entry.body;
    const progress = entry.admission === 'restoring' ? this.progress.get(`${target.scope}/${entry.key}`) ?? entry.restoreProgress : entry.restoreProgress;
    const item: PromptIngressItem = { ...result, restore_progress: progress === undefined ? undefined : { ...progress, elapsed_ms: entry.admission === 'restoring' ? Math.max(progress.elapsed_ms, Date.now() - Date.parse(progress.started_at)) : progress.elapsed_ms },
      admission_duplicate_of: entry.duplicateOf, prompt_id: entry.body.prompt_id!, user_message_id: result?.user_message_id ?? entry.body.prompt_id!,
      status: result?.status ?? 'queued', content: result?.content ?? body.content,
      created_at: result?.created_at ?? entry.createdAt, append_timing: result?.append_timing ?? entry.body.append_timing ?? 'agent_idle',
      revision: result?.revision ?? 0, admission: entry.admission, admission_error: entry.error,
      admission_content_truncated: full ? undefined : true,
      agent_id: entry.agentId === 'main' ? undefined : entry.agentId };
    const projected = entry.admission === 'admitted' ? this.consumer.projectDelivery?.(target.sessionId, entry.agentId, item) ?? item : item;
    return entry.agentId === 'main' ? projected : { ...projected, agent_id: entry.agentId };
  }

  private registerPreemptRelease(progressKey: string, release: () => void): void {
    const existing = this.preemptReleases.get(progressKey);
    if (existing === undefined) {
      this.preemptReleases.set(progressKey, release);
      return;
    }
    this.preemptReleases.set(progressKey, () => {
      existing();
      release();
    });
  }

  private releasePreempt(progressKey: string): void {
    const release = this.preemptReleases.get(progressKey);
    if (release === undefined) return;
    this.preemptReleases.delete(progressKey);
    release();
  }

  submit(sessionId: string, body: PromptSubmission, fingerprint: string, steerTarget?: PromptIngressExecution['steerTarget'], onPreemptSettled?: () => void): Promise<PromptIngressItem> {
    return this.core.accessor.get(IWorkAdmissionService).run('durable-prompt', () => this.submitAdmitted(sessionId, body, fingerprint, steerTarget, false, onPreemptSettled));
  }

  private async submitAdmitted(sessionId: string, body: PromptSubmission, fingerprint: string, steerTarget?: PromptIngressExecution['steerTarget'], waitingSwitch = false, onPreemptSettled?: () => void): Promise<PromptIngressItem> {
    let preemptRegistered = false;
    try {
    if (this.closed) throw new Error2(ErrorCodes.REQUEST_INVALID, 'The server is stopping. Retry this request after reconnecting.');
    if (body.prompt_id === undefined || body.prompt_id.length > 256) throw new Error2(ErrorCodes.REQUEST_INVALID, 'Durable admission requires a prompt_id of 1–256 characters.');
    if (body.content.every(part => part.type === 'text' && part.text.trim() === '')) throw new Error2(ErrorCodes.REQUEST_INVALID, 'A prompt must contain text or an attachment.');
    const agentId = body.agent_id ?? 'main';
    const target = await this.target(sessionId, agentId);
    const key = this.key(agentId, body.prompt_id);
    const progressKey = `${target.scope}/${key}`;
    const existing = await this.read(target, key);
    if (existing !== undefined) {
      if (existing.fingerprint !== fingerprint) throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, 'This prompt_id already belongs to another request.');
      await this.recover(target, existing);
      const recovered = await this.lockedKey(target, key, async () => {
        const current = (await this.read(target, key))!;
        if (current.result === undefined && await this.documents().get(`${target.scope}/prompt-ingress/payloads`, `${key}.json`) === undefined) {
          const repairedContent = await this.retainMedia(target, body.content);
          await this.documents().set(`${target.scope}/prompt-ingress/payloads`, `${key}.json`, { ...body, content: repairedContent, admission: undefined });
        }
        if (current.admission === 'held' && current.cancelRequested !== true && current.externalUncertaintyHold !== undefined) {
          const settled = this.consumer.resolveExternalSettlement?.(sessionId, agentId, current.externalUncertaintyHold.promptId);
          if (settled !== undefined) {
            return this.applyHeldExternalSettlementLocked(target, key, current, settled);
          }
        }
        await this.publish(target, current);
        if (waitingSwitch && current.admission === 'waiting_switch') await this.registerSwitchEntry(target, key);
        return current;
      });
      if (recovered.owner === this.owner && recovered.admission === 'restoring' && !waitingSwitch) {
        if (onPreemptSettled !== undefined) {
          this.registerPreemptRelease(progressKey, onPreemptSettled);
          preemptRegistered = true;
        }
        this.schedule(target, recovered);
      }
      if (recovered.admission === 'waiting_switch' && this.core.accessor.get(IWorkAdmissionService).state().operationId === undefined) this.start();
      return await this.item(target, recovered);
    }
    let savedPayload: PromptSubmission | undefined;
    const entry = await this.withSessionIngressLock(target, () => this.withMutex(`${target.scope}\0key:${key}`, async () => {
      const preExisting = await this.read(target, key);
      if (preExisting !== undefined) {
        if (preExisting.fingerprint !== fingerprint) throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, 'This prompt_id already belongs to another request.');
        if (preExisting.result === undefined && await this.documents().get(`${target.scope}/prompt-ingress/payloads`, `${key}.json`) === undefined) {
          const content = await this.retainMedia(target, body.content);
          savedPayload = { ...body, content, admission: undefined };
          await this.documents().set(`${target.scope}/prompt-ingress/payloads`, `${key}.json`, savedPayload);
        }
        await this.publish(target, preExisting);
        return preExisting;
      }
      const content = await this.retainMedia(target, body.content);
      const createdPayload = { ...body, content, admission: undefined };
      savedPayload = createdPayload;
      return this.lockedIndex(target, async () => {
        const [raced, index] = await Promise.all([
          this.read(target, key),
          this.readIndexOrRebuild(target),
        ]);
        if (raced !== undefined) {
          if (raced.fingerprint !== fingerprint) throw new Error2(ErrorCodes.PROMPT_ID_CONFLICT, 'This prompt_id already belongs to another request.');
          if (raced.result === undefined && await this.documents().get(`${target.scope}/prompt-ingress/payloads`, `${key}.json`) === undefined) {
            await this.documents().set(`${target.scope}/prompt-ingress/payloads`, `${key}.json`, createdPayload);
          }
          await this.publish(target, raced, true);
          return raced;
        }
        const ordinal = index?.next ?? 0;
        const contentIdentity = `${target.scope}/${agentId}/${createHash('sha256').update(JSON.stringify({ ...body, prompt_id: undefined, admission: undefined, delivery_mode: body.delivery_mode === 'queue' ? undefined : body.delivery_mode })).digest('hex')}`;
        const duplicate = this.pendingContent.get(contentIdentity);
        const created: Entry = { version: 1, key, ordinal, agentId, body: { prompt_id: body.prompt_id, append_timing: body.append_timing, content: this.preview(content) }, fingerprint,
          createdAt: new Date().toISOString(), owner: this.owner, admission: duplicate !== undefined ? 'held' : waitingSwitch ? 'waiting_switch' : 'restoring', stage: 'restoring',
          contentIdentity, duplicateOf: duplicate?.promptId,
          error: duplicate === undefined ? undefined : { code: 40903, message: 'An identical message is already waiting for restoration. This copy is held. Cancel it or explicitly resume it to send it separately.' },
          steerTarget: body.delivery_mode === 'steer' ? steerTarget : undefined };
        const settledWrites = await Promise.allSettled([
          this.documents().set(`${target.scope}/prompt-ingress/payloads`, `${key}.json`, createdPayload),
          this.documents().set<Index>(`${target.scope}/prompt-ingress`, INDEX_KEY, { next: ordinal + 1 }),
          this.ensurePageKey(target, created),
        ]);
        for (const outcome of settledWrites) {
          if (outcome.status === 'rejected') throw outcome.reason;
        }
        await this.save(target, created);
        this.cachePayload(progressKey, createdPayload);
        this.publishedPageKeys.add(this.pageKeyToken(target, created));
        if (created.admission === 'waiting_switch') await this.registerSwitchEntry(target, key);
        if (duplicate === undefined) this.pendingContent.set(contentIdentity, { key, promptId: body.prompt_id! });
        return created;
      });
    }));
    if (entry.owner === this.owner && entry.admission === 'restoring') {
      if (onPreemptSettled !== undefined) {
        this.registerPreemptRelease(progressKey, onPreemptSettled);
        preemptRegistered = true;
      }
      this.schedule(target, entry);
    }
    if (entry.admission === 'waiting_switch' && this.core.accessor.get(IWorkAdmissionService).state().operationId === undefined) this.start();
    return await this.item(target, entry, true, entry.owner === this.owner && entry.result === undefined ? savedPayload : undefined);
    } finally {
      if (!preemptRegistered) onPreemptSettled?.();
    }
  }

  async lookup(sessionId: string, agentId: string, promptId: string): Promise<PromptIngressItem | undefined> {
    const target = await this.target(sessionId, agentId);
    const entry = await this.read(target, this.key(agentId, promptId));
    return entry === undefined ? undefined : this.item(target, await this.recover(target, entry));
  }

  async list(sessionId: string, agentId?: string, cursor?: string): Promise<{ items: PromptIngressItem[]; nextCursor?: string }> {
    const allAgents = agentId === undefined || agentId === '*';
    const target = await this.target(sessionId, allAgents ? 'main' : agentId);
    const pageNumber = cursor === undefined ? 0 : Number(cursor);
    if (!Number.isSafeInteger(pageNumber) || pageNumber < 0 || (cursor !== undefined && String(pageNumber) !== cursor)) {
      throw new Error2(ErrorCodes.REQUEST_INVALID, 'Invalid durable prompt cursor.');
    }
    const index = await this.readIndexOrRebuild(target);
    const page = await this.readPageOrRebuild(target, pageNumber);
    const items: PromptIngressItem[] = [];
    for (const [slot, key] of (page?.keys ?? []).entries()) {
      if (key === null || key === undefined) continue;
      const entry = await this.read(target, key, pageNumber * PAGE_SIZE + slot);
      if (entry !== undefined && (allAgents || entry.agentId === agentId)) {
        items.push(await this.item(target, await this.recover(target, entry), false));
      }
    }
    return { items, nextCursor: (pageNumber + 1) * PAGE_SIZE < (index?.next ?? 0) ? String(pageNumber + 1) : undefined };
  }

  resume(sessionId: string, agentId: string, promptId: string): Promise<PromptIngressItem | undefined> {
    return this.core.accessor.get(IWorkAdmissionService).run('durable-prompt-resume', () => this.resumeAdmitted(sessionId, agentId, promptId));
  }

  private async resumeAdmitted(sessionId: string, agentId: string, promptId: string): Promise<PromptIngressItem | undefined> {
    const target = await this.target(sessionId, agentId);
    const key = this.key(agentId, promptId);
    const progressKey = `${target.scope}/${key}`;
    let entry = await this.read(target, key);
    if (entry === undefined) return undefined;
    entry = await this.recover(target, entry);
    if (entry.admission === 'waiting_switch' && this.core.accessor.get(IWorkAdmissionService).state().operationId === undefined) {
      this.kickSwitchOutbox();
      return this.item(target, entry);
    }
    if ((entry.admission !== 'held' && entry.admission !== 'failed') || this.unsettledSubmits.has(progressKey)) {
      return this.item(target, entry);
    }
    const resumed = await this.lockedKey(target, key, async () => {
      const current = (await this.read(target, key))!;
      if ((current.admission !== 'held' && current.admission !== 'failed') || this.unsettledSubmits.has(progressKey)) {
        return current;
      }
      if (current.admission === 'held' && current.cancelRequested !== true && current.externalUncertaintyHold !== undefined) {
        const settled = this.consumer.resolveExternalSettlement?.(sessionId, agentId, current.externalUncertaintyHold.promptId);
        if (settled !== undefined) {
          return this.applyHeldExternalSettlementLocked(target, key, current, settled);
        }
      }
      const next: Entry = { ...current, owner: this.owner, admission: 'restoring', error: undefined, duplicateOf: undefined, externalUncertaintyHold: undefined, restoreProgress: undefined };
      await this.publish(target, next);
      return next;
    });
    const uncertaintyToken = this.externalUncertaintyToken(sessionId, agentId, promptId);
    this.clearExternalReconcileRetry(uncertaintyToken);
    this.heldExternalUncertainties.delete(uncertaintyToken);
    this.pendingExternalReconciliations.delete(uncertaintyToken);
    if (resumed.owner === this.owner && resumed.admission === 'restoring') this.schedule(target, resumed);
    return this.item(target, resumed);
  }

  async abort(sessionId: string, agentId: string, promptId: string, queuedOnly = false): Promise<boolean | undefined> {
    const live = this.core.accessor.get(ISessionManager).get(sessionId);
    if (live !== undefined && live.accessor.get(ISessionContext).ephemeral) return undefined;
    if (live === undefined && await this.core.accessor.get(ISessionIndex).get(sessionId) === undefined) return undefined;
    const target = await this.target(sessionId, agentId);
    const key = this.key(agentId, promptId);
    const entry = await this.lockedKey(target, key, async () => {
      const current = await this.read(target, key);
      if (current === undefined || current.admission === 'admitted' || current.admission === 'cancelled') return current;
      const cancelQueuedOnly = current.cancelRequested === true && current.cancelQueuedOnly === false ? false : queuedOnly;
      const next: Entry = { ...current, owner: this.owner, cancelRequested: true, cancelQueuedOnly, admission: current.stage === 'restoring' ? 'cancelled' : 'held',
        externalUncertaintyHold: undefined,
        error: current.stage === 'restoring' ? undefined : { code: 40903, message: 'Cancellation is waiting for the saved request to be reconciled with the agent.' } };
      await this.publish(target, next);
      return next;
    });
    const uncertaintyToken = this.externalUncertaintyToken(sessionId, agentId, promptId);
    this.clearExternalReconcileRetry(uncertaintyToken);
    this.heldExternalUncertainties.delete(uncertaintyToken);
    this.pendingExternalReconciliations.delete(uncertaintyToken);
    if (entry === undefined || entry.admission === 'admitted') return undefined;
    this.payloadCache.delete(`${target.scope}/${key}`);
    this.workers.get(`${target.scope}/${key}`)?.controller.abort(new Error('Prompt cancelled'));
    if (entry.admission !== 'cancelled') this.schedule(target, entry);
    return entry.admission === 'cancelled';
  }

  private async recover(target: Target, entry: Entry): Promise<Entry> {
    if (entry.owner === this.owner || entry.admission !== 'restoring') return entry;
    return this.withSessionIngressLock(target, async () => {
      let worker;
      try { worker = await this.core.accessor.get(IFileSystemStorageService).acquireLock(`${target.scope}/prompt-ingress`, `${entry.key}.worker.lock`, { waitForMs: 0 }); }
      catch (error) { if (isError2(error) && error.code === 'storage.locked') return entry; throw error; }
      try {
        return await this.lockedKey(target, entry.key, async () => {
          const current = (await this.read(target, entry.key))!;
          if (current.owner === this.owner || current.admission !== 'restoring') return current;
          const held: Entry = { ...current, admission: 'held', error: undefined };
          await this.publish(target, held);
          return held;
        });
      } finally { await worker.release(); }
    });
  }

  private clearLockRetry(progressKey: string): void {
    const timer = this.lockRetryTimers.get(progressKey);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.lockRetryTimers.delete(progressKey);
  }

  private scheduleLockRetry(target: Target, entryKey: string, progressKey: string, delayMs: number, nextAttempt: number): void {
    this.clearLockRetry(progressKey);
    if (this.closed) return;
    const timer = setTimeout(() => {
      this.lockRetryTimers.delete(progressKey);
      if (this.closed || this.workers.has(progressKey)) return;
      void this.read(target, entryKey).then((current) => {
        if (this.closed || this.workers.has(progressKey) || current === undefined || current.owner !== this.owner) return;
        if (
          current.admission === 'restoring' ||
          (current.cancelRequested === true && current.admission !== 'cancelled' && current.admission !== 'admitted')
        ) {
          this.schedule(target, current, nextAttempt);
        }
      }, () => undefined);
    }, delayMs);
    timer.unref?.();
    this.lockRetryTimers.set(progressKey, timer);
  }

  private async holdAfterWorkerLockFailure(target: Target, key: string, progressKey: string, error: unknown): Promise<void> {
    try {
      await this.lockedKey(target, key, async () => {
        const current = await this.read(target, key);
        if (current === undefined || current.owner !== this.owner || current.admission !== 'restoring') return;
        await this.publish(target, {
          ...current,
          admission: 'held',
          restoreProgress: this.progressSnapshot(progressKey),
          error: toAdmissionError(error, current.body.prompt_id!),
        });
      });
    } catch (holdError) {
      this.core.accessor.get(ILogService).warn('failed to mark prompt held after worker lock contention', {
        sessionId: target.sessionId,
        key,
        error: holdError instanceof Error ? holdError.message : String(holdError),
      });
    }
  }

  private schedule(target: Target, entry: Entry, lockAttempt = 0): void {
    const key = `${target.scope}/${entry.key}`;
    if (this.closed) return;
    this.clearLockRetry(key);
    const running = this.workers.get(key);
    if (running !== undefined) {
      void running.promise.then(async () => {
        if (this.closed || this.workers.has(key)) return;
        const current = await this.read(target, entry.key).catch(() => undefined);
        if (current === undefined || current.owner !== this.owner) return;
        if (
          current.admission === 'restoring' ||
          (!running.cancelAttempted && !running.cancelHandled && current.cancelRequested === true && current.admission !== 'cancelled' && current.admission !== 'admitted')
        ) {
          this.schedule(target, current);
        }
      });
      return;
    }
    const admission = entry.cancelRequested ? undefined : this.core.accessor.get(IWorkAdmissionService).acquire('durable-prompt-prepare');
    if (entry.contentIdentity !== undefined && !this.pendingContent.has(entry.contentIdentity)) {
      this.pendingContent.set(entry.contentIdentity, { key: entry.key, promptId: entry.body.prompt_id! });
    }
    const controller = new AbortController();
    const lane = `${target.scope}/${entry.agentId}`;
    const previous = this.targetTails.get(lane) ?? Promise.resolve();
    this.progress.set(key, { phase: this.targetTails.has(lane) ? 'prompt_queue' : 'prompt_acquire', started_at: new Date().toISOString(), elapsed_ms: 0 });
    const timeout = setTimeout(() => {
      const phase = this.progress.get(key)?.phase ?? 'prompt_acquire';
      controller.abort(new Error2(ErrorCodes.SESSION_BUSY, `Message restoration timed out after 120s during ${phase}. Retry this saved message or cancel it.`));
    }, 120_000);
    timeout.unref?.();
    const workerEntry = { controller, promise: Promise.resolve(), cancelAttempted: false, cancelHandled: false };
    let retryLockDelayMs: number | undefined;
    const run = async (): Promise<void> => {
      retryLockDelayMs = await this.run(target, entry.key, controller, timeout, previous, workerEntry, lockAttempt);
    };
    const promise = (admission === undefined ? run() : admission.run(run)).catch(error => {
      this.core.accessor.get(ILogService).warn('durable prompt admission stopped', { error: error instanceof Error ? error.message : String(error) });
    }).finally(() => {
      admission?.dispose();
      clearTimeout(timeout);
      this.workers.delete(key);
      this.progress.delete(key);
      if (entry.contentIdentity !== undefined && this.pendingContent.get(entry.contentIdentity)?.key === entry.key) this.pendingContent.delete(entry.contentIdentity);
      if (this.targetTails.get(lane) === promise) this.targetTails.delete(lane);
      if (retryLockDelayMs !== undefined && !this.closed) {
        this.scheduleLockRetry(target, entry.key, key, retryLockDelayMs, lockAttempt + 1);
      }
    });
    workerEntry.promise = promise;
    this.workers.set(key, workerEntry);
    this.targetTails.set(lane, promise);
  }

  private awaitSubmitSettlement(
    submitFlight: Promise<PromptIngressResult>,
  ): Promise<
    | { readonly kind: 'resolved'; readonly result: PromptIngressResult }
    | { readonly kind: 'rejected'; readonly error: unknown }
    | { readonly kind: 'uncertain'; readonly error: Error }
  > {
    if (this.closed || this.closeController.signal.aborted) {
      return Promise.resolve({ kind: 'uncertain', error: new Error('Server stopped during prompt admission') });
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (
        value:
          | { readonly kind: 'resolved'; readonly result: PromptIngressResult }
          | { readonly kind: 'rejected'; readonly error: unknown }
          | { readonly kind: 'uncertain'; readonly error: Error },
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.closeController.signal.removeEventListener('abort', onClose);
        resolve(value);
      };
      const onClose = () => {
        finish({ kind: 'uncertain', error: new Error('Server stopped during prompt admission') });
      };
      const timer = setTimeout(() => {
        finish({
          kind: 'uncertain',
          error: new Error2(
            ErrorCodes.SESSION_BUSY,
            'Prompt submission is still settling with the agent. Inspect or retry once the agent settles.',
          ),
        });
      }, this.submitSettleTimeoutMs);
      timer.unref?.();
      this.closeController.signal.addEventListener('abort', onClose, { once: true });
      void submitFlight.then(
        (result) => finish({ kind: 'resolved', result }),
        (error: unknown) => finish({ kind: 'rejected', error }),
      );
    });
  }

  private externalUncertaintyToken(sessionId: string, agentId: string, promptId: string): string {
    return `${sessionId}\0${agentId}\0${promptId}`;
  }

  private buildResolvedExternalReceipt(base: PromptIngressResult, settlement: ExternalUncertaintySettlement): PromptIngressResult {
    return settlement.kind === 'steered'
      ? { ...base, delivery_state: 'steered', delivery_reason: undefined }
      : { ...base, delivery_state: 'queued', delivery_reason: settlement.deliveryReason };
  }

  private clearExternalReconcileRetry(token: string): void {
    const timer = this.externalReconcileRetryTimers.get(token);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.externalReconcileRetryTimers.delete(token);
  }

  private async applyHeldExternalSettlementLocked(
    target: Target,
    key: string,
    current: Entry,
    settlement: ExternalUncertaintySettlement,
  ): Promise<Entry> {
    const promptId = current.externalUncertaintyHold?.promptId ?? current.body.prompt_id!;
    const storedBase = await this.documents().get<PromptIngressResult>(`${target.scope}/prompt-ingress/results`, `${key}.json`);
    const baseReceipt: PromptIngressResult = storedBase ?? {
      prompt_id: promptId,
      user_message_id: promptId,
      status: 'queued',
      content: (await this.payload(target, key)).content,
      created_at: current.createdAt,
      append_timing: current.body.append_timing ?? 'agent_idle',
      revision: 0,
    };
    const resolved = this.buildResolvedExternalReceipt(baseReceipt, settlement);
    await this.documents().set(`${target.scope}/prompt-ingress/results`, `${key}.json`, resolved);
    const compact: PromptIngressResult = { ...resolved, content: this.preview(resolved.content), resolved_parts: undefined };
    const admitted: Entry = {
      ...current,
      owner: this.owner,
      result: compact,
      admission: 'admitted',
      error: undefined,
      externalUncertaintyHold: undefined,
    };
    await this.publish(target, admitted);
    const token = this.externalUncertaintyToken(target.sessionId, current.agentId, promptId);
    this.clearExternalReconcileRetry(token);
    this.pendingExternalReconciliations.delete(token);
    this.heldExternalUncertainties.delete(token);
    return admitted;
  }

  async reconcilePersistedExternalHolds(
    sessionId: string,
    agentId: string,
    resolveSettlement: (promptId: string) => ExternalUncertaintySettlement | undefined,
    signal?: AbortSignal,
  ): Promise<void> {
    const isCancelled = (): boolean => this.closed || signal?.aborted === true;
    if (isCancelled()) return;
    let target: Target;
    try {
      target = await this.target(sessionId, agentId);
    } catch (error) {
      if (isCancelled() || (isError2(error) && (error.code === ErrorCodes.REQUEST_INVALID ||
        error.code === ErrorCodes.SESSION_NOT_FOUND || error.code === ErrorCodes.AGENT_NOT_FOUND))) return;
      throw error;
    }
    if (isCancelled()) return;
    const index = await this.readIndexOrRebuild(target);
    if (isCancelled() || index.next <= 0) return;
    const totalPages = Math.ceil(index.next / PAGE_SIZE);
    for (let pageNumber = 0; pageNumber < totalPages; pageNumber += 1) {
      if (isCancelled()) return;
      const page = await this.readPageOrRebuild(target, pageNumber);
      if (isCancelled()) return;
      for (const [slot, key] of (page?.keys ?? []).entries()) {
        if (isCancelled()) return;
        if (key === null || key === undefined) continue;
        const entry = await this.read(target, key, pageNumber * PAGE_SIZE + slot);
        if (isCancelled()) return;
        if (
          entry === undefined ||
          entry.agentId !== agentId ||
          entry.admission !== 'held' ||
          entry.cancelRequested === true ||
          entry.externalUncertaintyHold === undefined
        ) {
          continue;
        }
        const promptId = entry.externalUncertaintyHold.promptId;
        const token = this.externalUncertaintyToken(sessionId, agentId, promptId);
        const progressKey = `${target.scope}/${key}`;
        this.heldExternalUncertainties.set(token, { target, key, progressKey });
        if (isCancelled()) return;
        const settlement = resolveSettlement(promptId);
        if (settlement !== undefined && !isCancelled()) {
          await this.reconcileExternalUncertainty(sessionId, agentId, promptId, settlement);
        }
      }
    }
  }

  async reconcileExternalUncertainty(
    sessionId: string,
    agentId: string,
    promptId: string,
    settlement: ExternalUncertaintySettlement,
    attempt = 0,
  ): Promise<void> {
    if (this.closed) return;
    const token = this.externalUncertaintyToken(sessionId, agentId, promptId);
    this.clearExternalReconcileRetry(token);
    const tracked = this.inFlightDurableSteers.get(token) ?? this.heldExternalUncertainties.get(token);
    if (tracked === undefined) return;
    this.pendingExternalReconciliations.set(token, settlement);
    const activeWorker = this.workers.get(tracked.progressKey);
    if (activeWorker !== undefined) {
      await activeWorker.promise.catch(() => {});
    }
    if (this.closed) return;
    const pending = this.pendingExternalReconciliations.get(token);
    if (pending === undefined) return;
    try {
      await this.lockedKey(tracked.target, tracked.key, async () => {
        const latest = this.pendingExternalReconciliations.get(token);
        if (latest === undefined) return;
        const current = await this.read(tracked.target, tracked.key);
        if (
          current === undefined ||
          current.admission !== 'held' ||
          current.cancelRequested === true ||
          current.externalUncertaintyHold?.promptId !== promptId
        ) {
          this.pendingExternalReconciliations.delete(token);
          this.heldExternalUncertainties.delete(token);
          return;
        }
        await this.applyHeldExternalSettlementLocked(tracked.target, tracked.key, current, latest);
      });
    } catch (error) {
      this.core.accessor.get(ILogService).warn('failed to reconcile held external prompt uncertainty', {
        sessionId,
        agentId,
        promptId,
        attempt,
        error: error instanceof Error ? error.message : String(error),
      });
      const retryDelaysMs = [500, 2_000, 5_000];
      const delayMs = retryDelaysMs[attempt];
      if (delayMs !== undefined && !this.closed) {
        const timer = setTimeout(() => {
          this.externalReconcileRetryTimers.delete(token);
          if (!this.closed) {
            const latest = this.pendingExternalReconciliations.get(token);
            if (latest !== undefined) {
              void this.reconcileExternalUncertainty(sessionId, agentId, promptId, latest, attempt + 1);
            }
          }
        }, delayMs);
        timer.unref?.();
        this.externalReconcileRetryTimers.set(token, timer);
      }
    }
  }

  private async reconcileLateSubmitSettlement(
    target: Target,
    key: string,
    progressKey: string,
    settled?: PromptIngressResult,
    attempt = 0,
  ): Promise<void> {
    const activeWorker = this.workers.get(progressKey);
    if (activeWorker !== undefined) {
      await activeWorker.promise.catch(() => {});
    }
    if (this.closed) return;
    let shouldSchedule: Entry | undefined;
    try {
      await this.lockedKey(target, key, async () => {
        const current = await this.read(target, key);
        if (current === undefined || current.owner !== this.owner || current.admission === 'cancelled') return;
        const compact = settled === undefined
          ? current.result
          : { ...settled, content: this.preview(settled.content), resolved_parts: undefined };
        if (current.cancelRequested === true) {
          const next: Entry = compact === current.result ? current : { ...current, result: compact };
          if (next !== current) await this.publish(target, next);
          if (!this.workers.has(progressKey)) shouldSchedule = next;
          return;
        }
        if (settled !== undefined && current.admission === 'held') {
          await this.publish(target, { ...current, result: compact, admission: 'admitted', error: undefined });
        }
      });
    } catch (error) {
      if (this.closed) return;
      this.core.accessor.get(ILogService).warn('failed to persist late prompt settlement', {
        sessionId: target.sessionId,
        key,
        attempt,
        error: error instanceof Error ? error.message : String(error),
      });
      const retryDelaysMs = [500, 2_000, 5_000];
      const delayMs = retryDelaysMs[attempt];
      if (delayMs !== undefined && !this.closed) {
        const timer = setTimeout(() => {
          if (!this.closed) void this.reconcileLateSubmitSettlement(target, key, progressKey, settled, attempt + 1);
        }, delayMs);
        timer.unref?.();
      }
      return;
    }
    if (shouldSchedule !== undefined && !this.closed) {
      this.schedule(target, shouldSchedule);
    }
  }

  private async runCancelReconciliation(sessionId: string, agentId: string, promptId: string, queuedOnly?: boolean): Promise<void> {
    if (this.closed) throw new Error('Server stopped during prompt admission');
    const cancelController = new AbortController();
    this.cancelControllers.add(cancelController);
    const timer = setTimeout(() => {
      cancelController.abort(new Error2(ErrorCodes.SESSION_BUSY, 'Prompt cancellation timed out while reconciling with the agent.'));
    }, 30_000);
    timer.unref?.();
    try {
      await withRestorePriority('interactive', () => this.consumer.cancel(sessionId, agentId, promptId, cancelController.signal, queuedOnly));
    } finally {
      clearTimeout(timer);
      this.cancelControllers.delete(cancelController);
    }
  }

  private async run(
    target: Target,
    key: string,
    controller: AbortController,
    timeout: ReturnType<typeof setTimeout>,
    previous: Promise<void>,
    workerEntry: { cancelAttempted: boolean; cancelHandled: boolean },
    lockAttempt = 0,
  ): Promise<number | undefined> {
    const progressKey = `${target.scope}/${key}`;
    let lease: { release(): Promise<void> } | undefined;
    let uncertaintyToken: string | undefined;
    try {
      if (this.closed) return undefined;
      try {
        lease = await this.core.accessor.get(IFileSystemStorageService).acquireLock(`${target.scope}/prompt-ingress`, `${key}.worker.lock`, { waitForMs: 0 });
      } catch (error) {
        if (isError2(error) && error.code === 'storage.locked') {
          const retryDelayMs = WORKER_LOCK_RETRY_DELAYS_MS[lockAttempt];
          if (retryDelayMs !== undefined && !this.closed && !controller.signal.aborted) {
            return retryDelayMs;
          }
          await this.holdAfterWorkerLockFailure(target, key, progressKey, error);
          return undefined;
        }
        throw error;
      }
      let entry = (await this.read(target, key))!;
      if (entry.owner !== this.owner || (entry.admission !== 'restoring' && !entry.cancelRequested) || entry.admission === 'cancelled') return undefined;
      let submittingStarted = false;
      let submitSettled = false;
      let settledResult: PromptIngressResult | undefined;
      let submitFlight: Promise<PromptIngressResult> | undefined;
      let externalUncertaintyReceipt: PromptIngressResult | undefined;
      const token = this.externalUncertaintyToken(target.sessionId, entry.agentId, entry.body.prompt_id!);
      uncertaintyToken = token;
      try {
        await abortable(previous.catch(() => {}), controller.signal);
        if (entry.cancelRequested) {
          workerEntry.cancelAttempted = true;
          const pendingSubmit = this.unsettledSubmits.get(progressKey);
          if (pendingSubmit !== undefined) {
            const outcome = await this.awaitSubmitSettlement(pendingSubmit);
            if (outcome.kind === 'uncertain') {
              await this.lockedKey(target, key, async () => {
                const current = (await this.read(target, key))!;
                if (current.admission === 'cancelled') {
                  workerEntry.cancelHandled = true;
                  return;
                }
                await this.publish(target, {
                  ...current,
                  admission: 'held',
                  restoreProgress: this.progressSnapshot(progressKey),
                  error: toAdmissionError(outcome.error, entry.body.prompt_id!),
                });
              });
              return;
            }
            if (outcome.kind === 'resolved') {
              settledResult = outcome.result;
            }
          }
          await this.runCancelReconciliation(target.sessionId, entry.agentId, entry.body.prompt_id!, entry.cancelQueuedOnly);
          await this.lockedKey(target, key, async () => {
            const current = (await this.read(target, key))!;
            workerEntry.cancelHandled = true;
            const compact = settledResult === undefined
              ? current.result
              : { ...settledResult, content: this.preview(settledResult.content), resolved_parts: undefined };
            await this.publish(target, { ...current, result: compact, admission: 'cancelled', error: undefined });
          });
          return;
        }
        if (this.unsettledSubmits.has(progressKey)) return;
        controller.signal.throwIfAborted();
        const payload = this.takeCachedPayload(progressKey) ?? await this.payload(target, key);
        controller.signal.throwIfAborted();
        if (payload.delivery_mode === 'steer') {
          this.inFlightDurableSteers.set(token, { target, key, progressKey });
        }
        let registerUnsettledSubmit: (() => void) | undefined;
        const rawSubmitFlight = withRestorePriority('interactive', () => this.consumer.submit(target.sessionId, { body: payload, fingerprint: entry.fingerprint, files: this.files(target), signal: controller.signal,
          steerTarget: entry.steerTarget,
          onSteerHandedOff: () => this.releasePreempt(progressKey),
          onExternalUncertainty: (baseReceipt) => { externalUncertaintyReceipt = baseReceipt; },
          onRestoreProgress: progress => {
            if (controller.signal.aborted) return;
            const previous = this.progress.get(progressKey);
            this.progress.set(progressKey, { phase: progress.phase, started_at: previous?.started_at ?? progress.startedAt,
              elapsed_ms: previous === undefined ? progress.elapsedMs : Date.now() - Date.parse(previous.started_at), queue_position: progress.queuePosition });
          },
          beforeSubmit: async (beforeSubmitOptions) => {
            const onSubphase = beforeSubmitOptions?.onSubphase;
            const lockWaitStart = onSubphase === undefined ? 0 : performance.now();
            await this.lockedKey(target, key, async () => {
              if (onSubphase !== undefined) {
                onSubphase('before_submit_lock_wait', Number((performance.now() - lockWaitStart).toFixed(2)));
              }
              const readStart = onSubphase === undefined ? 0 : performance.now();
              entry = (await this.read(target, key))!;
              if (onSubphase !== undefined) {
                onSubphase('before_submit_read', Number((performance.now() - readStart).toFixed(2)));
              }
              if (entry.cancelRequested || controller.signal.aborted || this.closed) throw new Error('Prompt admission cancelled');
              submittingStarted = true;
              registerUnsettledSubmit?.();
              entry = { ...entry, stage: 'submitting', restoreProgress: this.progressSnapshot(progressKey) };
              const writeStart = onSubphase === undefined ? 0 : performance.now();
              await this.save(target, entry);
              if (onSubphase !== undefined) {
                onSubphase('before_submit_write', Number((performance.now() - writeStart).toFixed(2)));
              }
              clearTimeout(timeout);
              if (entry.contentIdentity !== undefined && this.pendingContent.get(entry.contentIdentity)?.key === entry.key) this.pendingContent.delete(entry.contentIdentity);
            }, beforeSubmitOptions);
          } }));
        const trackedFlight = rawSubmitFlight.then(async (resolved) => {
          if (!this.closed) {
            await this.documents().set(`${target.scope}/prompt-ingress/results`, `${key}.json`, resolved);
          }
          return resolved;
        });
        registerUnsettledSubmit = () => {
          this.unsettledSubmits.set(progressKey, trackedFlight);
          void trackedFlight.then(
            (resolved) => {
              if (this.unsettledSubmits.get(progressKey) === trackedFlight) {
                this.unsettledSubmits.delete(progressKey);
              }
              return this.reconcileLateSubmitSettlement(target, key, progressKey, resolved);
            },
            () => {
              if (this.unsettledSubmits.get(progressKey) === trackedFlight) {
                this.unsettledSubmits.delete(progressKey);
              }
              return this.reconcileLateSubmitSettlement(target, key, progressKey);
            },
          );
        };
        if (submittingStarted) registerUnsettledSubmit();
        void trackedFlight.catch(() => {});
        submitFlight = trackedFlight;
        const result = await abortable(submitFlight, controller.signal);
        submitSettled = true;
        settledResult = result;
        await this.lockedKey(target, key, async () => {
          const current = (await this.read(target, key))!;
          if (current.cancelRequested) workerEntry.cancelAttempted = true;
          entry = { ...current, result: { ...result, content: this.preview(result.content), resolved_parts: undefined }, admission: current.cancelRequested ? 'held' : 'admitted', error: undefined, externalUncertaintyHold: undefined };
          await this.publish(target, entry);
        });
        this.heldExternalUncertainties.delete(token);
        this.pendingExternalReconciliations.delete(token);
        if (entry.cancelRequested) {
          await this.runCancelReconciliation(target.sessionId, entry.agentId, entry.body.prompt_id!, entry.cancelQueuedOnly);
          await this.lockedKey(target, key, async () => {
            const current = (await this.read(target, key))!;
            workerEntry.cancelHandled = true;
            await this.publish(target, { ...current, admission: 'cancelled', error: undefined });
          });
        }
      } catch (error) {
        let submitError: unknown = error;
        let uncertainSettlement = false;
        for (;;) {
          const decision = await this.lockedKey(target, key, async () => {
            const current = (await this.read(target, key))!;
            if (current.admission === 'cancelled') {
              workerEntry.cancelHandled = true;
              return { action: 'done' as const };
            }
            if (!this.closed && current.cancelRequested === true && !workerEntry.cancelAttempted) {
              workerEntry.cancelAttempted = true;
              return { action: submittingStarted ? 'settle_then_cancel' as const : 'reconcile_cancel' as const };
            }
            const holdForDeletedWorkspace = isError2(submitError) && submitError.code === ErrorCodes.WORKSPACE_NOT_FOUND;
            if (!this.closed && !current.cancelRequested && externalUncertaintyReceipt !== undefined) {
              const earlySettlement = this.pendingExternalReconciliations.get(token);
              if (earlySettlement !== undefined) {
                const resolved = this.buildResolvedExternalReceipt(externalUncertaintyReceipt, earlySettlement);
                await this.documents().set(`${target.scope}/prompt-ingress/results`, `${key}.json`, resolved);
                const resolvedCompact: PromptIngressResult = { ...resolved, content: this.preview(resolved.content), resolved_parts: undefined };
                await this.publish(target, {
                  ...current,
                  result: resolvedCompact,
                  admission: 'admitted',
                  restoreProgress: this.progressSnapshot(`${target.scope}/${key}`),
                  error: undefined,
                  externalUncertaintyHold: undefined,
                });
                this.pendingExternalReconciliations.delete(token);
                this.heldExternalUncertainties.delete(token);
                return { action: 'done' as const };
              }
              await this.documents().set(`${target.scope}/prompt-ingress/results`, `${key}.json`, externalUncertaintyReceipt);
              this.heldExternalUncertainties.set(token, { target, key, progressKey });
              await this.publish(target, {
                ...current,
                result: undefined,
                admission: 'held',
                restoreProgress: this.progressSnapshot(`${target.scope}/${key}`),
                error: toAdmissionError(submitError, entry.body.prompt_id!),
                externalUncertaintyHold: { promptId: externalUncertaintyReceipt.prompt_id },
              });
              return { action: 'done' as const };
            }
            const compact = settledResult === undefined
              ? current.result
              : { ...settledResult, content: this.preview(settledResult.content), resolved_parts: undefined };
            await this.publish(target, {
              ...current,
              result: compact,
              admission: this.closed || current.cancelRequested || current.stage === 'submitting' || holdForDeletedWorkspace || uncertainSettlement ? 'held' : 'failed',
              restoreProgress: this.progressSnapshot(`${target.scope}/${key}`),
              error: toAdmissionError(submitError, entry.body.prompt_id!),
            });
            return { action: 'done' as const };
          });
          if (decision.action === 'done') return;
          if (decision.action === 'settle_then_cancel' && !submitSettled && submitFlight !== undefined) {
            const outcome = await this.awaitSubmitSettlement(submitFlight);
            if (outcome.kind === 'uncertain') {
              uncertainSettlement = true;
              submitError = outcome.error;
              continue;
            }
            submitSettled = true;
            if (outcome.kind === 'resolved') {
              settledResult = outcome.result;
            } else {
              submitError = outcome.error;
            }
          }
          try {
            await this.runCancelReconciliation(target.sessionId, entry.agentId, entry.body.prompt_id!, entry.cancelQueuedOnly);
            await this.lockedKey(target, key, async () => {
              const current = (await this.read(target, key))!;
              workerEntry.cancelHandled = true;
              const compact = settledResult === undefined
                ? current.result
                : { ...settledResult, content: this.preview(settledResult.content), resolved_parts: undefined };
              await this.publish(target, { ...current, result: compact, admission: 'cancelled', error: undefined });
            });
            return;
          } catch (cancelError) {
            submitError = cancelError;
          }
        }
      }
    } finally {
      if (uncertaintyToken !== undefined) this.inFlightDurableSteers.delete(uncertaintyToken);
      this.releasePreempt(progressKey);
      if (lease !== undefined) await lease.release();
    }
    return undefined;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.payloadCache.clear();
    this.clearOutboxRetry();
    for (const timer of this.externalReconcileRetryTimers.values()) clearTimeout(timer);
    this.externalReconcileRetryTimers.clear();
    this.inFlightDurableSteers.clear();
    this.heldExternalUncertainties.clear();
    this.pendingExternalReconciliations.clear();
    for (const timer of this.lockRetryTimers.values()) clearTimeout(timer);
    this.lockRetryTimers.clear();
    const releases = Array.from(this.preemptReleases.values());
    this.preemptReleases.clear();
    for (const release of releases) release();
    this.closeController.abort(new Error('Server stopped during prompt admission'));
    this.admissionListener.dispose();
    await this.outboxFlight;
    for (const worker of this.workers.values()) worker.controller.abort(new Error('Server stopped during prompt admission'));
    for (const cancelController of this.cancelControllers) cancelController.abort(new Error('Server stopped during prompt admission'));
    await Promise.all([...this.workers.values()].map(worker => worker.promise));
  }

  private files(target: Target): IFileService {
    return sessionPromptFiles(this.core.accessor.get(IFileService), this.media(target));
  }

  private async retainMedia(target: Target, content: PromptSubmission['content']): Promise<PromptSubmission['content']> {
    if (content.every((part) => part.type === 'text')) return content;
    const media = this.media(target);
    const files = this.files(target);
    await assertPromptFileRefs(content, files);
    const retained: PromptSubmission['content'] = [];
    for (const part of content) {
      const uploadId = part.type === 'file' ? part.file_id : (part.type === 'image' || part.type === 'video' || part.type === 'audio') && part.source.kind === 'file' ? part.source.file_id : undefined;
      if (uploadId !== undefined) {
        const file = await files.get(uploadId);
        await media.materialize({ fileId: uploadId, size: file.meta.size, name: file.meta.name, mimeType: file.meta.media_type, stream: () => file.stream() });
        retained.push(part);
      } else if ((part.type === 'image' || part.type === 'video' || part.type === 'audio') && part.source.kind === 'base64') {
        const bytes = Buffer.from(part.source.data, 'base64');
        const id = `f_${randomUUID()}`;
        const extension = part.source.media_type.split('/')[1]?.replaceAll(/[^a-z0-9]/gi, '') || 'bin';
        await media.materialize({ fileId: id, size: bytes.length, name: part.name ?? `${part.type}.${extension}`, mimeType: part.source.media_type, stream: () => Readable.from(bytes) });
        retained.push({ ...part, source: { kind: 'file', file_id: id } });
      } else {
        if ((part.type === 'image' || part.type === 'video' || part.type === 'audio') && part.source.kind === 'session_media' && !part.source.file_id.startsWith('inline')
          && await media.open(part.source.file_id) === undefined) {
          const file = await this.core.accessor.get(IFileService).get(part.source.file_id);
          await media.materialize({ fileId: file.meta.id, size: file.meta.size, name: file.meta.name, mimeType: file.meta.media_type, stream: () => file.stream() });
          if (await media.open(part.source.file_id) === undefined) throw fileNotFoundError(part.source.file_id);
        }
        retained.push(part);
      }
    }
    return retained;
  }
}
