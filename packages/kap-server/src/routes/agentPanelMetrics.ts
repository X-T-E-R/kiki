import { LRUCache } from 'lru-cache';
import pLimit from 'p-limit';
import {
  IAgentStateService,
  IAgentProfileService,
  IAgentUsageService,
  IAgentTokenCountingService,
  IInstantiationService,
  IFileSystemStorageService,
  ILogService,
  sessionScopeOf,
  workspacePersistenceScope,
  type IAgentScopeHandle,
  type Scope,
  type TokenUsage,
} from '@kiki/agent-core-v2';
import { materializeAdhocModel } from '@kiki/agent-core-v2/session/adhocEndpoint/adhocEndpointRuntime';
import { logicalByteSize } from '@kiki/agent-core-v2/persistence/coldSegmentLog';
import { readPersistedAgentRuntimeFacts, type PersistedAgentRuntimeFacts } from '@kiki/agent-core-v2/session/agentRuntimeFacts';
import { readColdSessionMeta } from '../services/snapshot/coldSessionMeta';
import { isExternalClientMain, type AgentMeta, type SessionMeta } from '@kiki/agent-core-v2/session/sessionMetadata/sessionMetadata';
import { readPersistedAgentProfileSnapshot, PERSISTED_AGENT_PROFILE_INLINE_BYTE_BUDGET } from './agentProfileSnapshot';
import { persistedAgentContextLimit } from './persistedAgentContext';
import { panelAccountingKey } from '@kiki/agent-core-v2/agent/usage/panelAccounting';
import { summarizeUsageFacts } from '@kiki/agent-core-v2/agent/usage/usageFact';
import type { AgentPanelMetrics } from '@kiki/protocol';
import type { IModelPricingService } from '../pricing/modelPricingService';
import { usageRuntime } from '../usage/usageRuntime';

const EMPTY_USAGE: TokenUsage = {
  inputOther: 0, output: 0, inputCacheRead: 0, inputCacheCreation: 0,
};

type PersistedUsage = {
  usage: TokenUsage;
  byModel: Record<string, TokenUsage>;
  byModelMask?: Readonly<Record<string, Readonly<Record<string, TokenUsage>>>>;
  records: number;
  knownUsageRecords: number;
  partial: boolean;
  complete: boolean;
};

type PersistedAgentContext = {
  readonly contextTokens: number | null;
  readonly contextLimit: number | null;
  readonly compactionCount: number | null;
};

const EMPTY_PERSISTED_CONTEXT: PersistedAgentContext = {
  contextTokens: null,
  contextLimit: null,
  compactionCount: null,
};

interface PersistedMetricsCacheEntry {
  readonly liveRecords?: number;
  readonly usage: PersistedUsage;
  readonly context: PersistedAgentContext;
}

interface PersistedMetricsScanResult {
  readonly usages: Readonly<Record<string, PersistedUsage>>;
  readonly budgetCapped: boolean;
}

interface PersistedMetricsFlight {
  readonly controller: AbortController;
  readonly promise: Promise<PersistedMetricsScanResult>;
  readonly valid: Set<string>;
  readonly completed: Map<string, PersistedUsage>;
  waiters: number;
  sharedWaiters: number;
  settled: boolean;
  detach: boolean;
}

interface PersistedMetricsState {
  readonly cache: LRUCache<string, PersistedMetricsCacheEntry>;
  readonly flights: Map<string, PersistedMetricsFlight>;
  readonly activeFlights: Set<PersistedMetricsFlight>;
  readonly reads: Set<Set<string>>;
  readonly liveSeen: Map<string, Set<string>>;
}

export interface PersistedAgentPanelMetricsLimits {
  readonly maxRecords: number;
  readonly maxBytes: number;
  readonly wallTimeMs: number;
}

export interface PersistedAgentPanelMetricsOptions {
  readonly signal?: AbortSignal;
  readonly agentIds?: readonly string[];
  readonly skipAgentIds?: readonly string[];
  readonly mutableAgentIds?: readonly string[];
  readonly mutableUsageRecords?: Readonly<Record<string, number>>;
  readonly limits?: Partial<PersistedAgentPanelMetricsLimits>;
  readonly settle?: boolean;
  readonly complete?: boolean;
  readonly sessionScope?: string;
  readonly ephemeral?: boolean;
  readonly sessionMetadata?: SessionMeta;
}

const PERSISTED_METRICS_MUTABLE_CACHE_TTL_MS = 30_000;
const PERSISTED_METRICS_IMMUTABLE_CACHE_TTL_MS = 600_000;
const OVERSIZED_DETACHED_CATCHUP_DELAY_MS = 1_500;
const PERSISTED_METRICS_SCAN_MAX_RECORDS = 100_000;
const PERSISTED_METRICS_SCAN_MAX_BYTES = 128 * 1024 * 1024;
const PERSISTED_METRICS_SCAN_WALL_TIME_MS = 5_000;
export const PERSISTED_METRICS_CACHE_MAX_ENTRIES = 8192;
const PERSISTED_METRICS_RUNTIME_CONCURRENCY = 8;
const persistedMetricsStates = new WeakMap<Scope, PersistedMetricsState>();

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limiter = pLimit(Math.max(1, limit));
  return limiter.map(items, (item, index) => worker(item, index));
}

export function readAgentPanelMetrics(agent: IAgentScopeHandle, pricing: IModelPricingService, isPrivate = false): AgentPanelMetrics {
  const usage = agent.accessor.get(IAgentUsageService).status();
  const accounting = agent.accessor.get(IAgentStateService).get(panelAccountingKey);
  const profileService = agent.accessor.get(IAgentProfileService);
  const profile = profileService.data();
  const native = profile.executorId === undefined || profile.executorId === 'native';
  const runtimeModel = native ? (() => {
    try {
      return profileService.getRuntimeModel(profile.modelAlias);
    } catch {
      return profile.endpoint === undefined ? undefined : materializeAdhocModel(profile.endpoint);
    }
  })() : undefined;
  const contextLimit = runtimeModel?.capabilities.max_input_tokens
    ?? runtimeModel?.capabilities.max_context_tokens
    ?? runtimeModel?.maxContextSize
    ?? profile.modelCapabilities.max_input_tokens
    ?? profile.modelCapabilities.max_context_tokens
    ?? null;
  const context = {
    contextTokens: native ? agent.accessor.get(IAgentTokenCountingService).statusSize() : null,
    contextLimit,
  };
  if (isPrivate) {
    return { ...toPersistedMetrics(emptyPersistedUsage(false), pricing), ...context, usageSource: 'live' };
  }
  const hasKnownProvenance = accounting.knownRecords !== undefined &&
    accounting.knownByModel !== undefined;
  const knownRecords = hasKnownProvenance
    ? accounting.knownRecords
    : accounting.incomplete ? 0 : accounting.records;
  const knownByModel = hasKnownProvenance
    ? accounting.knownByModel
    : accounting.incomplete ? {} : usage.byModel ?? {};
  const total = knownRecords > 0 ? sumUsage(Object.values(knownByModel)) : undefined;
  const hasKnownUsage = total !== undefined;
  const costSummary = summarizeCosts(
    Object.entries(accounting.knownByModelMask ?? Object.fromEntries(Object.entries(knownByModel).map(([model, value]) => [model, { legacy: value }]))).flatMap(([model, masks]) => Object.values(masks).map((value) => pricing.calculate(model, value))),
  );
  const cost = hasKnownUsage ? costSummary.total : null;
  const input = total === undefined ? null : total.inputOther + total.inputCacheRead + total.inputCacheCreation;
  return {
    inputTokens: input,
    outputTokens: total?.output ?? null,
    cacheReadTokens: total?.inputCacheRead ?? null,
    cacheWriteTokens: total?.inputCacheCreation ?? null,
    totalTokens: input === null || total === undefined ? null : input + total.output,
    totalCostUsd: cost,
    ...context,
    compactionCount: native ? accounting.successfulCompactions : null,
    usagePartial: accounting.incomplete,
    usageComplete: hasKnownProvenance || !accounting.incomplete,
    costPartial: accounting.incomplete || !hasKnownUsage || costSummary.partial,
    usageSource: 'live',
  };
}

export async function readPersistedAgentPanelMetrics(
  core: Scope,
  workspaceId: string,
  sessionId: string,
  pricing: IModelPricingService,
  options: PersistedAgentPanelMetricsOptions = {},
): Promise<Readonly<Record<string, AgentPanelMetrics>>> {
  options.signal?.throwIfAborted();
  const log = core.accessor.get(ILogService);
  const sessionScope = options.sessionScope ?? sessionScopeOf(workspacePersistenceScope('sessions', workspaceId), sessionId);
  const skip = new Set(options.skipAgentIds ?? []);
  const requested = options.agentIds === undefined
    ? await core.accessor.get(IFileSystemStorageService).list(`${sessionScope}/agents`)
    : [...new Set(options.agentIds)];
  const wanted = requested.filter((agentId) => !skip.has(agentId));
  if (options.ephemeral === true) {
    return readEphemeralAgentPanelMetrics(
      core,
      workspaceId,
      sessionId,
      sessionScope,
      wanted,
      pricing,
      options,
      log,
    );
  }
  const state = persistedMetricsState(core);
  const mutable = new Set(options.mutableAgentIds ?? []);
  const sourceFor = (agentId: string) => agentMetricsCacheKey(workspaceId, sessionId, agentId);
  const keyFor = (agentId: string) => {
    const records = options.mutableUsageRecords?.[agentId];
    const key = sourceFor(agentId);
    return records === undefined ? key : `${key}\0usage:${records}`;
  };
  const liveSeenKey = `${workspaceId}\0${sessionId}`;
  const liveSeen = state.liveSeen.get(liveSeenKey) ?? new Set<string>();
  const liveNow = new Set([...skip, ...mutable]);
  for (const agentId of liveNow) {
    if (!liveSeen.has(agentId)) {
      liveSeen.add(agentId);
      invalidatePersistedMetrics(state, sourceFor(agentId));
    }
  }
  for (const agentId of liveSeen) {
    if (!liveNow.has(agentId)) {
      liveSeen.delete(agentId);
      invalidatePersistedMetrics(state, sourceFor(agentId));
    }
  }
  if (liveSeen.size === 0) state.liveSeen.delete(liveSeenKey);
  else state.liveSeen.set(liveSeenKey, liveSeen);
  const valid = new Set(wanted.map(sourceFor));
  state.reads.add(valid);
  const result = new Map<string, AgentPanelMetrics>();
  const contexts = new Map<string, PersistedAgentContext>();
  const finish = () => Object.freeze(Object.fromEntries([...result].map(([id, metrics]) => {
    const ctx = contexts.get(id) ?? EMPTY_PERSISTED_CONTEXT;
    return [id, valid.has(sourceFor(id))
      ? { ...metrics, ...ctx }
      : { ...metrics, ...ctx, usageComplete: false, usagePartial: true, costPartial: true }];
  })));
  try {
    const missing: string[] = [];
    for (const agentId of wanted) {
      const sourceKey = sourceFor(agentId);
      const cached = state.cache.get(sourceKey);
      if (cached !== undefined && cached.liveRecords === options.mutableUsageRecords?.[agentId]) {
        result.set(agentId, toPersistedMetrics(cached.usage, pricing));
        contexts.set(agentId, cached.context);
      } else {
        missing.push(agentId);
      }
    }
    if (missing.length === 0) return finish();
    const foregroundDeadlineAt = options.complete === true ? Date.now() + 650 : undefined;
    const runtimeBudgetDeadlineAt = foregroundDeadlineAt !== undefined
      ? foregroundDeadlineAt - 200
      : options.settle === false
        ? Date.now() + 250
        : undefined;
    const primaryTarget = options.agentIds?.[0];
    missing.sort((left, right) => {
      const rank = (id: string) => id === 'main' ? 0 : id === primaryTarget ? 1 : 2;
      return rank(left) - rank(right);
    });
    const storage = core.accessor.get(IFileSystemStorageService);
    const metadata = await readColdSessionMeta(core, workspaceId, sessionId);
    type RuntimePrepassEntry = {
      readonly facts: PersistedAgentRuntimeFacts;
      readonly checkpointReady: boolean;
      readonly oversizedUncheckpointed: boolean;
      readonly context: PersistedAgentContext;
      readonly contextComplete: boolean;
    };
    const fallbackFacts = (contextTokens: number | undefined): PersistedAgentRuntimeFacts =>
      contextTokens === undefined ? { complete: false } : { contextTokens, complete: false };
    const deadlineFallbackEntry = (agentId: string, meta: AgentMeta | undefined, contextComplete: boolean): readonly [string, RuntimePrepassEntry] => {
      const native = !(metadata !== undefined && isExternalClientMain(metadata, agentId)) && (meta?.executor ?? 'native') === 'native';
      const context: PersistedAgentContext = {
        contextTokens: meta?.contextTokens ?? null,
        contextLimit: native ? persistedAgentContextLimit(core, undefined, meta?.model, agentId === 'main' ? 'main' : 'sub') ?? null : null,
        compactionCount: null,
      };
      return [agentId, {
        facts: fallbackFacts(meta?.contextTokens),
        checkpointReady: false,
        oversizedUncheckpointed: false,
        context,
        contextComplete,
      }] as const;
    };
    const runtime = new Map(await mapBounded(missing, PERSISTED_METRICS_RUNTIME_CONCURRENCY, async (agentId): Promise<readonly [string, RuntimePrepassEntry]> => {
      options.signal?.throwIfAborted();
      const meta = metadata?.agents?.[agentId];
      const budgetApplies = options.complete === true || (agentId !== 'main' && agentId !== primaryTarget);
      if (budgetApplies && runtimeBudgetDeadlineAt !== undefined && Date.now() >= runtimeBudgetDeadlineAt) {
        return deadlineFallbackEntry(agentId, meta, false);
      }
      try {
        const size = await logicalByteSize(storage, `${sessionScope}/agents/${agentId}`, 'wire.jsonl');
        options.signal?.throwIfAborted();
        if (size === undefined || size === 0) {
          return deadlineFallbackEntry(agentId, meta, size === 0);
        }
        if (budgetApplies && runtimeBudgetDeadlineAt !== undefined && Date.now() >= runtimeBudgetDeadlineAt) {
          return deadlineFallbackEntry(agentId, meta, false);
        }
        const [facts, profile] = await Promise.all([
          readPersistedAgentRuntimeFacts(core, workspaceId, sessionId, agentId, meta, options.signal, { sessionScope }),
          readPersistedAgentProfileSnapshot(core, workspaceId, sessionId, agentId, meta, options.signal,
            { inlineByteBudget: PERSISTED_AGENT_PROFILE_INLINE_BYTE_BUDGET, skipRequestAndMcp: true, sessionScope }),
        ]);
        const native = profile?.driver !== 'external' && !(metadata !== undefined && isExternalClientMain(metadata, agentId))
          && (profile?.executorId ?? meta?.executor ?? 'native') === 'native';
        const context: PersistedAgentContext = {
          contextTokens: facts.contextTokens ?? null,
          contextLimit: native ? persistedAgentContextLimit(core, profile, profile?.modelAlias ?? meta?.model, agentId === 'main' ? 'main' : 'sub') ?? null : null,
          compactionCount: native ? facts.panelAccounting?.successfulCompactions ?? null : null,
        };
        return [agentId, {
          facts,
          checkpointReady: facts.complete && (facts.fromCheckpoint === true || size > PERSISTED_AGENT_PROFILE_INLINE_BYTE_BUDGET),
          oversizedUncheckpointed: !facts.complete && size > PERSISTED_AGENT_PROFILE_INLINE_BYTE_BUDGET,
          context,
          contextComplete: true,
        }] as const;
      } catch (error) {
        options.signal?.throwIfAborted();
        log.warn('agent panel runtime prepass skipped unreadable wire', {
          workspace_id: workspaceId,
          session_id: sessionId,
          agent_id: agentId,
          err: error,
        });
        return deadlineFallbackEntry(agentId, meta, false);
      }
    }));
    for (const [agentId, entry] of runtime) contexts.set(agentId, entry.context);
    const resolvedUsage = (agentId: string, canonical: PersistedUsage): PersistedUsage => {
      const facts = runtime.get(agentId)?.facts;
      const accounting = facts?.panelAccounting;
      if (canonical.complete || runtime.get(agentId)?.checkpointReady !== true || accounting === undefined) return canonical;
      return {
        usage: sumUsage(Object.values(accounting.knownByModel)) ?? { ...EMPTY_USAGE },
        byModel: accounting.knownByModel, byModelMask: accounting.knownByModelMask,
        records: accounting.records, knownUsageRecords: accounting.knownRecords,
        partial: accounting.incomplete, complete: true,
      };
    };
    if (options.settle === false) {
      const rows = await usageRuntime(core).service.readPublishedAgentUsage(workspaceId, sessionId, missing, options.signal);
      for (const agentId of missing) result.set(agentId, toPersistedMetrics(resolvedUsage(agentId, persistedUsageOf(rows[agentId])), pricing));
      return finish();
    }
    const checkpointReady = missing.filter(id => runtime.get(id)?.checkpointReady === true && runtime.get(id)?.facts.panelAccounting !== undefined);
    if (checkpointReady.length > 0) {
      const rows = await usageRuntime(core).service.readPublishedAgentUsage(workspaceId, sessionId, checkpointReady, options.signal);
      for (const id of checkpointReady) {
        const usage = resolvedUsage(id, persistedUsageOf(rows[id]));
        result.set(id, toPersistedMetrics(usage, pricing));
        const sourceKey = sourceFor(id);
        if (usage.complete && !options.signal?.aborted && valid.has(sourceKey)) {
          const ttl = mutable.has(id)
            ? PERSISTED_METRICS_MUTABLE_CACHE_TTL_MS
            : PERSISTED_METRICS_IMMUTABLE_CACHE_TTL_MS;
          state.cache.set(sourceKey, {
            liveRecords: options.mutableUsageRecords?.[id],
            usage,
            context: runtime.get(id)?.context ?? EMPTY_PERSISTED_CONTEXT,
          }, { ttl });
        }
      }
      for (let index = missing.length - 1; index >= 0; index--) if (result.has(missing[index]!)) missing.splice(index, 1);
      if (missing.length === 0) return finish();
    }
    const limitsKey = [
      options.limits?.maxRecords ?? PERSISTED_METRICS_SCAN_MAX_RECORDS,
      options.limits?.maxBytes ?? PERSISTED_METRICS_SCAN_MAX_BYTES,
      options.limits?.wallTimeMs ?? PERSISTED_METRICS_SCAN_WALL_TIME_MS,
    ].join(':');
    const oversizedUncheckpointed = missing.filter(id => runtime.get(id)?.oversizedUncheckpointed === true);
    if (oversizedUncheckpointed.length > 0) {
      const rows = await usageRuntime(core).service.readPublishedAgentUsage(workspaceId, sessionId, oversizedUncheckpointed, options.signal);
      const pendingOversized: string[] = [];
      for (const id of oversizedUncheckpointed) {
        const usage = resolvedUsage(id, persistedUsageOf(rows[id]));
        result.set(id, toPersistedMetrics(usage, pricing));
        if (!usage.complete) pendingOversized.push(id);
      }
      if (options.complete === true && pendingOversized.length > 0) {
        const detachedKey = `oversized\0${pendingOversized.toSorted().map(keyFor).join('\0')}\0${limitsKey}`;
        const existingDetached = state.flights.get(detachedKey);
        if (existingDetached === undefined || existingDetached.valid.size !== pendingOversized.length || existingDetached.controller.signal.aborted) {
          const controller = new AbortController();
          const flightValid = new Set(pendingOversized.map(sourceFor));
          state.reads.add(flightValid);
          let created!: PersistedMetricsFlight;
          const promise = new Promise<void>((resolve, reject) => {
            if (controller.signal.aborted) {
              reject(controller.signal.reason);
              return;
            }
            const delayTimer = setTimeout(() => {
              controller.signal.removeEventListener('abort', onAbort);
              resolve();
            }, OVERSIZED_DETACHED_CATCHUP_DELAY_MS);
            delayTimer.unref();
            const onAbort = (): void => {
              clearTimeout(delayTimer);
              reject(controller.signal.reason);
            };
            controller.signal.addEventListener('abort', onAbort, { once: true });
          }).then(() => scanPersistedAgentPanelMetrics(
            core, workspaceId, sessionId, pendingOversized, options.agentIds !== undefined,
            options.limits,
            controller.signal, () => created.sharedWaiters,
            (id, usage) => { created.completed.set(id, usage); },
          )).then((scanResult) => {
            const usages = { ...scanResult.usages };
            for (const [agentId, usage] of Object.entries(usages)) {
              if (!flightValid.has(sourceFor(agentId))) {
                usages[agentId] = { ...usage, complete: false, partial: true };
                continue;
              }
              if (!usage.complete || controller.signal.aborted || runtime.get(agentId)?.contextComplete !== true) continue;
              const ttl = mutable.has(agentId)
                ? PERSISTED_METRICS_MUTABLE_CACHE_TTL_MS
                : PERSISTED_METRICS_IMMUTABLE_CACHE_TTL_MS;
              state.cache.set(sourceFor(agentId), {
                liveRecords: options.mutableUsageRecords?.[agentId],
                usage,
                context: runtime.get(agentId)?.context ?? EMPTY_PERSISTED_CONTEXT,
              }, { ttl });
            }
            return { usages, budgetCapped: Object.values(usages).some((usage) => !usage.complete) };
          }).finally(() => {
            created.settled = true;
            state.reads.delete(flightValid);
            state.activeFlights.delete(created);
            if (state.flights.get(detachedKey) === created) state.flights.delete(detachedKey);
          });
          created = { controller, promise, valid: flightValid, completed: new Map(), waiters: 0, sharedWaiters: 0, settled: false, detach: true };
          void promise.catch(() => undefined);
          state.flights.set(detachedKey, created);
          state.activeFlights.add(created);
        }
      }
      for (let index = missing.length - 1; index >= 0; index--) if (result.has(missing[index]!)) missing.splice(index, 1);
      if (missing.length === 0) return finish();
    }
    const flightKey = `${missing.toSorted().map(keyFor).join('\0')}\0${limitsKey}`;
    let flight = state.flights.get(flightKey);
    if (flight !== undefined && (flight.valid.size !== missing.length || flight.controller.signal.aborted)) flight = undefined;
    if (flight !== undefined) {
      flight.detach ||= options.complete === true;
      flight.sharedWaiters += 1;
      log.info('agent panel persisted metrics scan shared', {
        workspace_id: workspaceId, session_id: sessionId, cache_state: 'shared',
        targeted: options.agentIds !== undefined,
      });
    } else {
      log.info('agent panel persisted metrics cache miss', {
        workspace_id: workspaceId, session_id: sessionId, cache_state: 'miss',
        targeted: options.agentIds !== undefined,
      });
      const controller = new AbortController();
      const flightValid = new Set(missing.map(sourceFor));
      state.reads.add(flightValid);
      let created!: PersistedMetricsFlight;
      const promise = Promise.resolve().then(() => scanPersistedAgentPanelMetrics(
        core, workspaceId, sessionId, missing, options.agentIds !== undefined,
        options.limits,
        controller.signal, () => created.sharedWaiters,
        (id, usage) => { created.completed.set(id, usage); },
      )).then((scanResult) => {
        const usages = { ...scanResult.usages };
        for (const [agentId, usage] of Object.entries(usages)) {
          if (!flightValid.has(sourceFor(agentId))) {
            usages[agentId] = { ...usage, complete: false, partial: true };
            continue;
          }
          if (!usage.complete || controller.signal.aborted || runtime.get(agentId)?.contextComplete !== true) continue;
          const ttl = mutable.has(agentId)
            ? PERSISTED_METRICS_MUTABLE_CACHE_TTL_MS
            : PERSISTED_METRICS_IMMUTABLE_CACHE_TTL_MS;
          state.cache.set(sourceFor(agentId), {
            liveRecords: options.mutableUsageRecords?.[agentId],
            usage,
            context: runtime.get(agentId)?.context ?? EMPTY_PERSISTED_CONTEXT,
          }, { ttl });
        }
        return { usages, budgetCapped: Object.values(usages).some((usage) => !usage.complete) };
      }).finally(() => {
        created.settled = true;
        state.reads.delete(flightValid);
        state.activeFlights.delete(created);
        if (state.flights.get(flightKey) === created) state.flights.delete(flightKey);
      });
      created = { controller, promise, valid: flightValid, completed: new Map(), waiters: 0, sharedWaiters: 0, settled: false, detach: options.complete === true };
      void promise.catch(() => undefined);
      flight = created;
      state.flights.set(flightKey, flight);
      state.activeFlights.add(flight);
    }
    const slice = new AbortController();
    const remainingSliceMs = foregroundDeadlineAt === undefined ? undefined : Math.max(250, foregroundDeadlineAt - Date.now());
    const timer = remainingSliceMs !== undefined ? setTimeout(() => { slice.abort(new DOMException('Panel preparation continues in background', 'TimeoutError')); }, remainingSliceMs) : undefined;
    timer?.unref();
    let scanned: PersistedMetricsScanResult;
    try {
      scanned = await waitForPersistedMetricsFlight(flight, options.signal === undefined ? slice.signal : AbortSignal.any([options.signal, slice.signal]));
    } catch (error) {
      options.signal?.throwIfAborted();
      if (!slice.signal.aborted) throw error;
      const completed = flight.completed;
      const pending = missing.filter((id) => !completed.has(id) || !flight.valid.has(sourceFor(id)));
      const rows = pending.length === 0 ? {} : await usageRuntime(core).service.readPublishedAgentUsage(workspaceId, sessionId, pending, options.signal);
      scanned = { usages: Object.fromEntries(missing.map((id) => [id,
        (flight.valid.has(sourceFor(id)) ? completed.get(id) : undefined) ?? persistedUsageOf(rows[id]),
      ])), budgetCapped: pending.length > 0 };
    } finally { if (timer !== undefined) clearTimeout(timer); }
    for (const agentId of missing) {
      const usage = scanned.usages[agentId] ?? emptyPersistedUsage(true);
      result.set(agentId, toPersistedMetrics(resolvedUsage(agentId, usage), pricing));
    }
    return finish();
  } finally { state.reads.delete(valid); }
}

async function readEphemeralAgentPanelMetrics(
  core: Scope,
  workspaceId: string,
  sessionId: string,
  sessionScope: string,
  wanted: readonly string[],
  pricing: IModelPricingService,
  options: PersistedAgentPanelMetricsOptions,
  log: ILogService,
): Promise<Readonly<Record<string, AgentPanelMetrics>>> {
  if (wanted.length === 0) return Object.freeze({});
  const storage = core.accessor.get(IFileSystemStorageService);
  const metadata = options.sessionMetadata;
  const entries = await mapBounded(wanted, PERSISTED_METRICS_RUNTIME_CONCURRENCY, async (agentId) => {
    options.signal?.throwIfAborted();
    const meta = metadata?.agents?.[agentId];
    const nativeFallback = !(metadata !== undefined && isExternalClientMain(metadata, agentId))
      && (meta?.executor ?? 'native') === 'native';
    const fallbackContext = (): PersistedAgentContext => ({
      contextTokens: meta?.contextTokens ?? null,
      contextLimit: nativeFallback ? persistedAgentContextLimit(core, undefined, meta?.model, agentId === 'main' ? 'main' : 'sub') ?? null : null,
      compactionCount: null,
    });
    try {
      const size = await logicalByteSize(storage, `${sessionScope}/agents/${agentId}`, 'wire.jsonl');
      options.signal?.throwIfAborted();
      if (size === undefined || size === 0) {
        return [agentId, { ...toPersistedMetrics(emptyPersistedUsage(size === undefined), pricing), ...fallbackContext() }] as const;
      }
      const [facts, profile] = await Promise.all([
        readPersistedAgentRuntimeFacts(core, workspaceId, sessionId, agentId, meta, options.signal, { sessionScope }),
        readPersistedAgentProfileSnapshot(core, workspaceId, sessionId, agentId, meta, options.signal, {
          inlineByteBudget: PERSISTED_AGENT_PROFILE_INLINE_BYTE_BUDGET,
          skipRequestAndMcp: true,
          sessionScope,
        }),
      ]);
      const native = profile?.driver !== 'external' && !(metadata !== undefined && isExternalClientMain(metadata, agentId))
        && (profile?.executorId ?? meta?.executor ?? 'native') === 'native';
      const context: PersistedAgentContext = {
        contextTokens: facts.contextTokens ?? null,
        contextLimit: native ? persistedAgentContextLimit(core, profile, profile?.modelAlias ?? meta?.model, agentId === 'main' ? 'main' : 'sub') ?? null : null,
        compactionCount: native ? facts.panelAccounting?.successfulCompactions ?? null : null,
      };
      const accounting = facts.panelAccounting;
      const usage: PersistedUsage = accounting === undefined
        ? emptyPersistedUsage(!facts.complete)
        : {
            usage: sumUsage(Object.values(accounting.knownByModel)) ?? { ...EMPTY_USAGE },
            byModel: accounting.knownByModel,
            byModelMask: accounting.knownByModelMask,
            records: accounting.records,
            knownUsageRecords: accounting.knownRecords,
            partial: accounting.incomplete || !facts.complete,
            complete: facts.complete,
          };
      return [agentId, { ...toPersistedMetrics(usage, pricing), ...context }] as const;
    } catch (error) {
      options.signal?.throwIfAborted();
      log.warn('ephemeral agent panel runtime prepass skipped unreadable wire', {
        workspace_id: workspaceId,
        session_id: sessionId,
        agent_id: agentId,
        err: error,
      });
      return [agentId, { ...toPersistedMetrics(emptyPersistedUsage(true), pricing), ...fallbackContext() }] as const;
    }
  });
  return Object.freeze(Object.fromEntries(entries));
}

function agentMetricsCacheKey(workspaceId: string, sessionId: string, agentId: string): string {
  return `${workspaceId}\0${sessionId}\0${agentId}`;
}

function invalidatePersistedMetrics(state: PersistedMetricsState, sourceKey?: string, sessionKey?: string): void {
  if (sourceKey !== undefined) {
    state.cache.delete(sourceKey);
    for (const read of state.reads) read.delete(sourceKey);
  } else if (sessionKey !== undefined) {
    const prefix = `${sessionKey}\0`;
    for (const key of Array.from(state.cache.keys())) if (key.startsWith(prefix)) state.cache.delete(key);
    for (const read of state.reads) for (const key of read) if (key.startsWith(prefix)) read.delete(key);
  } else {
    state.cache.clear();
    for (const read of state.reads) read.clear();
  }
}

const PERSISTED_METRICS_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const PERSISTED_METRICS_CACHE_MAX_ENTRY_BYTES = 256 * 1024;

function estimatePersistedMetricsEntryBytes(entry: PersistedMetricsCacheEntry): number {
  let bytes = 256;
  for (const model of Object.keys(entry.usage.byModel)) {
    bytes += model.length * 2 + 128;
  }
  if (entry.usage.byModelMask !== undefined) {
    for (const [model, masks] of Object.entries(entry.usage.byModelMask)) {
      bytes += model.length * 2 + 64 + Object.keys(masks).length * 96;
    }
  }
  return bytes;
}

function persistedMetricsState(core: Scope): PersistedMetricsState {
  let state = persistedMetricsStates.get(core);
  if (state === undefined) {
    state = {
      cache: new LRUCache<string, PersistedMetricsCacheEntry>({
        max: PERSISTED_METRICS_CACHE_MAX_ENTRIES,
        maxSize: PERSISTED_METRICS_CACHE_MAX_BYTES,
        maxEntrySize: PERSISTED_METRICS_CACHE_MAX_ENTRY_BYTES,
        sizeCalculation: (entry) => estimatePersistedMetricsEntryBytes(entry),
        ttl: PERSISTED_METRICS_IMMUTABLE_CACHE_TTL_MS,
        ttlResolution: 0,
        perf: { now: () => Date.now() + 1 },
      }),
      flights: new Map(),
      activeFlights: new Set(),
      reads: new Set(),
      liveSeen: new Map(),
    };
    persistedMetricsStates.set(core, state);
    const captured = state;
    const { sources } = usageRuntime(core);
    const subscription = sources.onDidChange((change) => {
      if (typeof change === 'object') {
        if (change.kind === 'agent') invalidatePersistedMetrics(captured, `${change.sessionKey}\0${change.agentId}`);
      } else invalidatePersistedMetrics(captured, undefined, change);
    });
    void sources.ready;
    core.accessor.get(IInstantiationService).onWillDispose(() => {
      subscription.dispose();
      for (const flight of captured.activeFlights) flight.controller.abort();
      captured.cache.clear();
      persistedMetricsStates.delete(core);
    });
  }
  return state;
}

async function waitForPersistedMetricsFlight(
  flight: PersistedMetricsFlight,
  signal?: AbortSignal,
): Promise<PersistedMetricsScanResult> {
  signal?.throwIfAborted();
  flight.waiters += 1;
  let onAbort: (() => void) | undefined;
  try {
    if (signal === undefined) return await flight.promise;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        reject(signal.reason ?? new DOMException('The request was aborted', 'AbortError'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return await Promise.race([flight.promise, aborted]);
  } finally {
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
    flight.waiters -= 1;
    if (flight.waiters === 0 && !flight.settled && !flight.detach) {
      flight.controller.abort(new DOMException('No agent panel metrics waiters remain', 'AbortError'));
    }
  }
}

async function scanPersistedAgentPanelMetrics(
  core: Scope,
  workspaceId: string,
  sessionId: string,
  agentIds: readonly string[],
  targeted: boolean,
  requestedLimits: Partial<PersistedAgentPanelMetricsLimits> | undefined,
  signal: AbortSignal,
  sharedWaiters: () => number,
  onComplete: (agentId: string, usage: PersistedUsage) => void,
): Promise<PersistedMetricsScanResult> {
  const startedAt = Date.now();
  const rows = await usageRuntime(core).service.readAgentUsage(workspaceId, sessionId, agentIds, {
    signal,
    summaryOnly: true,
    maxRecords: requestedLimits?.maxRecords ?? PERSISTED_METRICS_SCAN_MAX_RECORDS,
    maxBytes: requestedLimits?.maxBytes ?? PERSISTED_METRICS_SCAN_MAX_BYTES,
    deadlineAt: startedAt + (requestedLimits?.wallTimeMs ?? PERSISTED_METRICS_SCAN_WALL_TIME_MS),
    onCompleteSummary: (id, row) => { onComplete(id, persistedUsageOf(row)); },
  });
  const usages: Record<string, PersistedUsage> = {};
  let partial = false;
  for (const id of agentIds) {
    const row = rows[id];
    usages[id] = persistedUsageOf(row);
    partial ||= row?.complete !== true;
  }
  core.accessor.get(ILogService).info('agent panel usage projection read', {
    workspace_id: workspaceId, session_id: sessionId, targeted,
    agents_count: agentIds.length, duration_ms: Date.now() - startedAt,
    shared_waiters_count: sharedWaiters(), partial,
  });
  return { usages, budgetCapped: partial };
}

function persistedUsageOf(row: import('../usage/usageAggregationService').AgentUsageProjection | undefined): PersistedUsage {
  const state: PersistedUsage = row?.totals === undefined
    ? emptyPersistedUsage(row?.complete !== true)
    : { ...row.totals, usage: { ...row.totals.usage }, byModel: { ...row.totals.byModel }, partial: row.totals.partial || !row.complete, complete: row.complete };
  if (row?.totals === undefined) Object.assign(state, summarizeUsageFacts(row?.records ?? [], state));
  return state;
}

function emptyPersistedUsage(partial = false): PersistedUsage {
  return {
    usage: { ...EMPTY_USAGE }, byModel: {}, records: 0, knownUsageRecords: 0,
    partial, complete: !partial,
  };
}

function toPersistedMetrics(state: PersistedUsage, pricing?: IModelPricingService): AgentPanelMetrics {
  if (state.records === 0) {
    return {
      inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
      totalTokens: null, totalCostUsd: null, contextTokens: null, contextLimit: null,
      compactionCount: null, usagePartial: state.partial || !state.complete, usageComplete: state.complete, costPartial: true,
      usageSource: 'persisted',
    };
  }
  const hasKnownUsage = state.knownUsageRecords > 0;
  const input = hasKnownUsage
    ? state.usage.inputOther + state.usage.inputCacheRead + state.usage.inputCacheCreation
    : null;
  const output = hasKnownUsage ? state.usage.output : null;
  const usagePartial = state.partial || !state.complete || !hasKnownUsage || state.knownUsageRecords < state.records;
  const costs = summarizeCosts(Object.entries(state.byModelMask ?? Object.fromEntries(Object.entries(state.byModel).map(([model, usage]) => [model, { legacy: usage }]))).flatMap(([model, masks]) => Object.values(masks).map((usage) => pricing?.calculate(model, usage))));
  return {
    inputTokens: input, outputTokens: output,
    cacheReadTokens: hasKnownUsage ? state.usage.inputCacheRead : null,
    cacheWriteTokens: hasKnownUsage ? state.usage.inputCacheCreation : null,
    totalTokens: input === null || output === null ? null : input + output,
    totalCostUsd: costs.total,
    contextTokens: null, contextLimit: null, compactionCount: null,
    usagePartial, usageComplete: state.complete, costPartial: usagePartial || costs.partial,
    usageSource: 'persisted',
  };
}

function sumUsage(values: Iterable<TokenUsage>): TokenUsage | undefined {
  let total: TokenUsage | undefined;
  for (const value of values) {
    if (total === undefined) total = { ...value };
    else addUsage(total, value);
  }
  return total;
}

function summarizeCosts(costs: Iterable<number | undefined>): { total: number | null; partial: boolean } {
  let total = 0;
  let known = false;
  let unknown = false;
  for (const cost of costs) {
    if (cost === undefined || !Number.isFinite(total + cost)) {
      unknown = true;
      continue;
    }
    known = true;
    total += cost;
  }
  return { total: known ? total : null, partial: unknown || !known };
}

function addUsage(target: TokenUsage, value: TokenUsage): void {
  target.inputOther += value.inputOther;
  target.output += value.output;
  target.inputCacheRead += value.inputCacheRead;
  target.inputCacheCreation += value.inputCacheCreation;
}
