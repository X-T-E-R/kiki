import type { CancellationSource } from '#/_base/utils/abort';
import type { NegotiatedExecutorCapabilities } from '#/app/agentExecutor/capabilities';
import type { Event } from '#/_base/event';
import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { SessionUsageSummary } from '#/app/sessionIndex/sessionIndex';
import type { SessionWorktree } from '#/app/git/worktreeModel';
import type { TokenUsage } from '#/kosong/contract/usage';

export interface AgentMeta {
  readonly endpoint?: import('@kiki/protocol').BoundEndpoint;
  /** Immutable entity creation time in epoch milliseconds; absent for legacy identities. */
  readonly createdAt?: number;
  readonly execution?: import('@kiki/protocol').ExecutionBinding;
  readonly personaId?: string;
  readonly homedir?: string;
  readonly type?: 'main' | 'sub' | 'independent';
  readonly parentAgentId?: string | null;
  readonly delegator?: DelegatorRef;
  readonly forkedFrom?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly displayName?: string;
  readonly userLabel?: string;
  readonly model?: string;
  readonly modelName?: string;
  readonly modelBinding?: import('#/agent/profile/profileOps').ProfileModelBinding;
  readonly thinkingEffort?: string;
  readonly thinkingEffortExplicit?: boolean;
  readonly parentSteering?: string | null;
  readonly executor?: string;
  readonly executorProtocol?: string;
  readonly negotiated?: NegotiatedExecutorCapabilities;
  readonly executorAuth?: import('@kiki/protocol').ExecutorAuthObservation;
  readonly allowKikiSubagents?: boolean;
  readonly status?: 'completed' | 'failed' | 'cancelled';
  readonly completedAt?: number;
  readonly branchTurn?: { readonly startedAt: number; readonly endedAt: number; readonly outcome: 'completed' | 'failed' | 'cancelled' };
  readonly resultSummary?: string;
  readonly error?: string;
  readonly cancelSource?: CancellationSource;
  readonly taskId?: string;
  readonly runSources?: Readonly<Record<string, import('@kiki/protocol').AgentRunSource>>;
  readonly usage?: TokenUsage;
  readonly contextTokens?: number;
  readonly toolCallCount?: number;
}

export type DelegatorRef =
  | { readonly kind: 'agent'; readonly agentId: string }
  | { readonly kind: 'external'; readonly delegationId: string };

/** Origin of a thread created by promoting a subagent: the source session and agent it was copied from. */
export interface SessionPromotedFrom {
  readonly sessionId: string;
  readonly agentId: string;
  readonly agentName?: string;
  readonly profile?: string;
  readonly promotedAt?: number;
}

/** `custom` key mirroring `SessionMeta.promotedFrom`, so cold index summaries carry the provenance too. */
export const PROMOTED_FROM_KEY = 'promoted_from';

/** Reads promotion provenance from the typed field, falling back to the `custom` mirror of index summaries. */
export function promotedFromOf(meta: {
  readonly promotedFrom?: SessionPromotedFrom;
  readonly custom?: Record<string, unknown>;
}): SessionPromotedFrom | undefined {
  if (meta.promotedFrom !== undefined) return meta.promotedFrom;
  const value = meta.custom?.[PROMOTED_FROM_KEY];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate['sessionId'] !== 'string' || typeof candidate['agentId'] !== 'string') return undefined;
  return {
    sessionId: candidate['sessionId'],
    agentId: candidate['agentId'],
    agentName: typeof candidate['agentName'] === 'string' ? candidate['agentName'] : undefined,
    profile: typeof candidate['profile'] === 'string' ? candidate['profile'] : undefined,
    promotedAt: typeof candidate['promotedAt'] === 'number' ? candidate['promotedAt'] : undefined,
  };
}

/** Origin of a session forked from another session, including optional turn/message boundary and seed mode. */
export interface SessionForkedFrom {
  readonly sessionId: string;
  readonly title?: string;
  readonly throughMessageId?: string;
  readonly turnIndex?: number;
  readonly throughUserMessage?: boolean;
  readonly seed?: 'fresh' | 'compact' | 'verbatim';
  readonly forkedAt?: number;
}

/** `custom` key mirroring fork provenance so cold index summaries carry full lineage metadata. */
export const FORKED_FROM_KEY = 'forked_from';

/** Reads fork provenance from `custom`, falling back to legacy `SessionMeta.forkedFrom`. */
export function forkedFromOf(meta: {
  readonly forkedFrom?: string;
  readonly custom?: Record<string, unknown>;
}): SessionForkedFrom | undefined {
  const value = meta.custom?.[FORKED_FROM_KEY];
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const candidate = value as Record<string, unknown>;
    if (typeof candidate['sessionId'] === 'string' && candidate['sessionId'].length > 0) {
      const rawSeed = candidate['seed'];
      const seed = rawSeed === 'fresh' || rawSeed === 'compact' || rawSeed === 'verbatim' ? rawSeed : undefined;
      return {
        sessionId: candidate['sessionId'],
        title: typeof candidate['title'] === 'string' && candidate['title'].length > 0 ? candidate['title'] : undefined,
        throughMessageId:
          typeof candidate['throughMessageId'] === 'string' && candidate['throughMessageId'].length > 0
            ? candidate['throughMessageId']
            : undefined,
        turnIndex:
          typeof candidate['turnIndex'] === 'number' && Number.isInteger(candidate['turnIndex']) && candidate['turnIndex'] >= 0
            ? candidate['turnIndex']
            : undefined,
        throughUserMessage:
          typeof candidate['throughUserMessage'] === 'boolean' ? candidate['throughUserMessage'] : undefined,
        seed,
        forkedAt: typeof candidate['forkedAt'] === 'number' ? candidate['forkedAt'] : undefined,
      };
    }
  }
  if (typeof meta.forkedFrom === 'string' && meta.forkedFrom.length > 0) {
    return { sessionId: meta.forkedFrom };
  }
  return undefined;
}

export const SESSION_META_VERSION = 2;

export type SessionTitleKind = 'replaceable' | 'generated' | 'custom';
export type SessionExecutionPhase = 'running' | 'pausing' | 'paused' | 'resuming' | 'failed';

export interface SessionInterruptedTarget {
  readonly agentId: string;
  readonly label?: string;
  readonly kind: 'main' | 'branch' | 'subagent';
  readonly reason: 'recovery' | 'lost_task' | 'branch_interrupted';
  readonly lostTasks?: number;
}

export interface SessionInterruptedWork {
  readonly interruptedAt: number;
  readonly mainInterrupted?: boolean;
  readonly lostTasks?: number;
  readonly interruptedBranches?: number;
  readonly targets?: readonly SessionInterruptedTarget[];
}

export function parseSessionInterruptedWork(value: unknown): SessionInterruptedWork | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const interruptedAt = record['interruptedAt'];
  if (typeof interruptedAt !== 'number' || !Number.isFinite(interruptedAt) || interruptedAt < 0) return undefined;
  const mainInterrupted = record['mainInterrupted'] === true ? true : undefined;
  const lostTasks =
    typeof record['lostTasks'] === 'number' && Number.isInteger(record['lostTasks']) && record['lostTasks'] > 0
      ? record['lostTasks']
      : undefined;
  const interruptedBranches =
    typeof record['interruptedBranches'] === 'number' &&
    Number.isInteger(record['interruptedBranches']) &&
    record['interruptedBranches'] > 0
      ? record['interruptedBranches']
      : undefined;
  let targets: SessionInterruptedTarget[] | undefined;
  if (Array.isArray(record['targets'])) {
    const parsedTargets: SessionInterruptedTarget[] = [];
    for (const item of record['targets']) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const agentId = typeof entry['agentId'] === 'string' && entry['agentId'].length > 0 ? entry['agentId'] : undefined;
      const kind = entry['kind'] === 'main' || entry['kind'] === 'branch' || entry['kind'] === 'subagent' ? entry['kind'] : undefined;
      const reason =
        entry['reason'] === 'recovery' || entry['reason'] === 'lost_task' || entry['reason'] === 'branch_interrupted'
          ? entry['reason']
          : undefined;
      if (agentId === undefined || kind === undefined || reason === undefined) continue;
      parsedTargets.push({
        agentId,
        label: typeof entry['label'] === 'string' && entry['label'].length > 0 ? entry['label'] : undefined,
        kind,
        reason,
        lostTasks:
          typeof entry['lostTasks'] === 'number' && Number.isInteger(entry['lostTasks']) && entry['lostTasks'] > 0
            ? entry['lostTasks']
            : undefined,
      });
    }
    if (parsedTargets.length > 0) targets = parsedTargets;
  }
  if (mainInterrupted === undefined && lostTasks === undefined && interruptedBranches === undefined && targets === undefined) {
    return undefined;
  }
  return { interruptedAt, mainInterrupted, lostTasks, interruptedBranches, targets };
}

export function parseSessionExecutionPhase(value: unknown): SessionExecutionPhase | undefined {
  return value === 'running' || value === 'pausing' || value === 'paused' || value === 'resuming' || value === 'failed'
    ? value
    : undefined;
}

export interface SessionMeta {
  readonly id: string;
  readonly version?: number;
  readonly title?: string;
  readonly titleKind?: SessionTitleKind;
  readonly lastPrompt?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly activityUpdatedAt?: number;
  readonly executionPhase?: SessionExecutionPhase;
  readonly archived: boolean;
  readonly private?: boolean;
  readonly archivedAt?: number;
  readonly cwd?: string;
  readonly delivery?: 'reply' | 'message';
  readonly worktree?: SessionWorktree;
  readonly forkedFrom?: string;
  readonly promotedFrom?: SessionPromotedFrom;
  readonly agents?: Readonly<Record<string, AgentMeta>>;
  readonly declaredUserTools?: readonly import('#/agent/userTool/userTool').UserToolRegistration[];
  readonly custom?: Record<string, unknown>;
  readonly sshHosts?: Readonly<Record<string, string>>;
  readonly lastTurnReason?: 'completed' | 'cancelled' | 'failed';
  readonly interruptedWork?: SessionInterruptedWork;
  readonly activeRunBootId?: string;
  readonly activeRunAgentIds?: readonly string[];
  readonly lastRecoveredAt?: number;
  readonly recoveredLostTaskIds?: readonly string[];
  readonly usage?: SessionUsageSummary;
}

export interface ExternalClientSessionMeta {
  readonly connectionId: string;
  readonly clientName: string;
  readonly sessionRef: string;
  readonly driver: 'external';
}

export function externalClientMetaOf(meta: Pick<SessionMeta, 'custom'>): ExternalClientSessionMeta | undefined {
  const value = meta.custom?.['externalClient'];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate['connectionId'] !== 'string' ||
    typeof candidate['clientName'] !== 'string' ||
    typeof candidate['sessionRef'] !== 'string' ||
    candidate['driver'] !== 'external'
  ) return undefined;
  return {
    connectionId: candidate['connectionId'],
    clientName: candidate['clientName'],
    sessionRef: candidate['sessionRef'],
    driver: 'external',
  };
}

export function isExternalClientMain(meta: Pick<SessionMeta, 'custom'>, agentId: string): boolean {
  return agentId === 'main' && externalClientMetaOf(meta) !== undefined;
}

export interface DelegationSeatSessionMeta {
  readonly principal: string;
}

/** `custom` key stamped on dedicated external-delegation seat sessions. */
export const DELEGATION_SEAT_METADATA_KEY = 'kiki.delegationSeat';

/** Server-minted id prefix shared by every seat session, including seats predating the metadata stamp. */
export const DELEGATION_SEAT_SESSION_ID_PREFIX = 'session_seat_';

export function delegationSeatMetaOf(meta: Pick<SessionMeta, 'custom'>): DelegationSeatSessionMeta | undefined {
  const value = meta.custom?.[DELEGATION_SEAT_METADATA_KEY];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate['principal'] !== 'string') return undefined;
  return { principal: candidate['principal'] };
}

/** True for dedicated external-delegation seat sessions, whether detected via the stamped metadata or the legacy id prefix. */
export function isDelegationSeatSession(meta: {
  readonly id: string;
  readonly custom?: Record<string, unknown>;
}): boolean {
  return meta.id.startsWith(DELEGATION_SEAT_SESSION_ID_PREFIX) || delegationSeatMetaOf(meta) !== undefined;
}

export type SessionMetaPatch = Partial<Omit<SessionMeta, 'id' | 'createdAt' | 'executionPhase'>>;

export type SessionMetadataWrite = SessionMetaPatch & Pick<SessionMeta, 'executionPhase'>;

export interface SessionMetadataChangedEvent {
  readonly changed: readonly (keyof SessionMeta)[];
}

export interface ISessionMetadata {
  readonly _serviceBrand: undefined;

  readonly ready: Promise<void>;
  readonly onDidChangeMetadata: Event<SessionMetadataChangedEvent>;
  read(): Promise<SessionMeta>;
  /**
   * Commits this session's accepted writes and deferred metadata without waiting for other sessions or derived mirrors.
   * Waits for initialization to settle; initialization errors belong to `ready` and are not reported again during cleanup.
   */
  drain(): Promise<void>;
  /**
   * Returns a detached metadata value synchronously after `ready` resolves.
   * Calls share one copy until the metadata changes, so callers must not mutate it.
   */
  snapshot(): SessionMeta;
  isPrivate?(): boolean;
  isArchived?(): boolean;
  peekAgent?(agentId: string): AgentMeta | undefined;
  readAgentWithOutcome?(agentId: string): Promise<AgentMeta | undefined>;
  readHydrated?(): Promise<SessionMeta>;
  /** Monotonic counter incremented whenever `agents` changes, paired with `getChangedAgentIdsSince`. */
  agentsRevision?(): number;
  /** Returns the set of agent IDs mutated since `sinceRevision`, or `undefined` if a full rescan is required. */
  getChangedAgentIdsSince?(sinceRevision: number): readonly string[] | undefined;
  /** Atomically writes an externalized dispatch-resume request document before publishing its metadata reference. */
  writeDispatchResumePayload?(
    agentId: string,
    operationId: string,
    fingerprint: string,
    request: import('#/session/subagent/subagent').AgentRunRequest,
  ): Promise<{ readonly payloadRef: string; readonly payloadSha256: string }>;
  /** Reads and verifies an externalized dispatch-resume request document, returning `undefined` if missing or invalid. */
  readDispatchResumePayload?(
    payloadRef: string,
    operationId: string,
    fingerprint: string,
    expectedSha256?: string,
  ): Promise<import('#/session/subagent/subagent').AgentRunRequest | undefined>;
  getAgentExecutor(agentId: string): Promise<string | undefined>;
  usage(): SessionUsageSummary | undefined;
  recordUsage(model: string, usage: TokenUsage, usageKnown?: boolean): void;
  /** Deferred writes update live metadata immediately and share the usage flush window; drain and disposal persist them. */
  update(
    patch: SessionMetadataWrite,
    opts?: {
      readonly touchUpdatedAt?: boolean;
      readonly deferPersistence?: boolean;
      readonly allowReservedGroupWrite?: boolean;
    },
  ): Promise<void>;
  /** Serialized read-modify-write on `custom` inside the metadata write queue. */
  updateCustom?(
    updater: (current: Record<string, unknown>) => Record<string, unknown>,
    opts?: {
      readonly touchUpdatedAt?: boolean;
      readonly allowReservedGroupWrite?: boolean;
    },
  ): Promise<SessionMeta>;
  setTitle(title: string): Promise<void>;
  /**
   * Checks title conditions inside the serialized update. `force` permits replacing
   * an existing custom title. `expected`, when supplied, requires both title and
   * kind to still match the request's starting state, including when forced.
   * Callers that omit `expected` retain the unconditional force behavior.
   */
  setGeneratedTitleIfUncustomized(
    title: string,
    opts?: { force?: boolean; expected?: Pick<SessionMeta, 'title' | 'titleKind'> },
  ): Promise<boolean>;
  setArchived(archived: boolean): Promise<void>;
  registerAgent(agentId: string, meta: AgentMeta): Promise<void>;
  /** Applies a synchronous update to the latest registered agent inside the serialized write queue. Missing agents are not recreated. */
  updateAgent(agentId: string, updater: (current: AgentMeta) => AgentMeta): Promise<void>;
  unregisterAgent?(agentId: string): Promise<void>;
  /**
   * True when the on-disk document could not vouch for its agent registry: either this instance
   * created the document because the session had none, or the stored document predates the
   * registry field. The registry is then empty by construction rather than because its agents
   * are gone, so consumers that read an empty registry as "the agent no longer exists" must not
   * act on it. Implementations without this method are treated as undecidable.
   */
  createdByLoad?(): boolean;
}

export const ISessionMetadata: ServiceIdentifier<ISessionMetadata> =
  createDecorator<ISessionMetadata>('sessionMetadata');
