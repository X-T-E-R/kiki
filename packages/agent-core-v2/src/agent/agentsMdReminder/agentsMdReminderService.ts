import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize } from 'pathe';
import { ref, type LiveRef } from '#/_base/di/instantiation';
import { Disposable } from '#/_base/di/lifecycle';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { ILogService } from '#/_base/log/log';
import { LifecycleScope } from '#/app/scopes';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { defineState } from '#/state/state';
import { IBashParserService } from '#/app/bashParser/bashParser';
import { IEventBus } from '#/app/event/eventBus';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import type { AgentsMdReminderShownEvent } from '#/app/telemetry/events';
import { IAgentRuntimeService, inspectAgentWorkspaceRoots } from '#/agent/runtimeBinding/agentRuntime';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { translateShellDrivePath } from '@kiki/kaos/exec-env';
import { profileKey } from '#/agent/profile/profileOps';
import { dynamicPromptKey } from '#/agent/profile/dynamicPrompt';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentSystemReminderService, wrapSystemReminder } from '#/agent/systemReminder/systemReminder';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import type { ToolDidExecuteContext } from '#/agent/toolExecutor/toolHooks';
import { IAgentFullCompactionService, type ContextBudgetSnapshot } from '#/agent/fullCompaction/fullCompaction';
import { isConcurrencySafeBash } from '#/agent/tools/os/bash/bashConcurrency';
import { resolveSshToolTarget } from '#/agent/tools/os/sshToolTarget';
import { estimateTokens } from '#/kosong/contract/tokens';
import { IEventDispatcher } from '#/state/eventDispatcher';
import type { RuntimeLease } from '#/runtime/runtime';
import type { HostFileStat } from '#/os/interface/hostFileSystem';
import type { ToolAccesses, ToolFileAccess, ToolResourceAccess } from '#/tool/toolContract';
import { IAgentAgentsMdReminderService, type FlushStepHeadOptions } from './agentsMdReminder';
import { IAgentsMdDiscoveryService, isAbsentFsError } from './agentsMdDiscoveryService';
import { extractBashTargetDirs } from './bashTargets';
import {
  escapePathData,
  formatAliasBlock,
  formatFullBlock,
  planExploreDisclosure,
  renderAgentsMdMessage,
  utf8Bytes,
  type ExploreChainInput,
  type RenderableInstruction,
} from './exploreBudget';
import {
  analyzeInstructionCoverage,
  classifyDiscoveredChain,
  instructionHintKey,
  instructionKey,
  instructionRuntimeVersion,
  instructionVersion,
  type AnalyzedInstructionCoverage,
  type DiscoveredChainAction,
  type InstructionAliasFile,
  type InstructionFile,
  type InstructionHint,
} from './instructionCoverage';

export const agentsMdReminderKnownKey = defineState<Set<string>>('agentsMdReminder.known', () => new Set());
export const agentsMdReminderCwdKey = defineState<string | undefined>('agentsMdReminder.cwd', () => undefined);
export const agentsMdReminderSeededKey = defineState<boolean>('agentsMdReminder.seeded', () => false);

const AFTER_TOOL_TIMEOUT_MS = 10_000;
const BASH_UNVERIFIED_WRITE_NOTE =
  'Note: shell commands can modify paths outside statically discovered directories; read target AGENTS.md files explicitly before changing other directories.';

type PendingIntent = 'explore' | 'required';

interface UnreadableInstruction {
  readonly kind: 'unreadable';
  readonly sourcePath: string;
  readonly scopeDir: string;
  readonly runtimeId: string;
  readonly pathClass: 'posix' | 'win32';
  readonly reason: string;
}

type LoadResult =
  | { readonly kind: 'loaded'; readonly item: RenderableInstruction }
  | { readonly kind: 'absent' }
  | UnreadableInstruction;

interface PendingTarget {
  readonly key: string;
  readonly host?: string;
  readonly runtimeId: string;
  readonly pathClass: 'posix' | 'win32';
  readonly targetDir: string;
  intent: PendingIntent;
  readonly reasons: Set<string>;
  readonly order: number;
  excludedDirectReadPaths: Set<string>;
  excludedDirectReadKeys: Set<string>;
  flushedAtStep?: { readonly turnId: number; readonly step: number; readonly signal?: AbortSignal };
}

interface DiscoveredTargetResult {
  readonly host?: string;
  readonly runtimeId: string;
  readonly pathClass: 'posix' | 'win32';
  readonly targetDir: string;
  readonly loaded: readonly RenderableInstruction[];
  readonly unreadable: readonly UnreadableInstruction[];
  readonly actions: readonly DiscoveredChainAction<RenderableInstruction>[];
}

interface ResolvedFlushTarget {
  readonly pending: PendingTarget;
  readonly loaded: readonly RenderableInstruction[];
  readonly unreadable: readonly UnreadableInstruction[];
}

export class AgentAgentsMdReminderService extends Disposable implements IAgentAgentsMdReminderService {
  declare readonly _serviceBrand: undefined;
  private readonly pending = new Map<string, PendingTarget>();
  private pendingOrder = 0;
  private pendingGeneration = 0;
  private lastCapacityCompactionKey: string | undefined;
  private readonly selfMutatedScopes = new Set<string>();
  private readonly telemetryFired = new Set<string>();
  private readonly loaded = new Map<
    string,
    { item: RenderableInstruction; mtimeMs: number; size: number; dirRevision: number }
  >();
  private readonly loadFlights = new Map<string, Promise<LoadResult>>();

  constructor(
    @IAgentToolExecutorService toolExecutor: IAgentToolExecutorService,
    @IEventBus _eventBus: IEventBus,
    @IAgentSystemReminderService private readonly reminders: IAgentSystemReminderService,
    @IAgentStateService private readonly states: IAgentStateService,
    @ISessionContext private readonly sessionContext: ISessionContext,
    @IAgentRuntimeService private readonly runtime: IAgentRuntimeService,
    @IAgentsMdDiscoveryService private readonly discovery: IAgentsMdDiscoveryService,
    @IBashParserService private readonly bashParser: IBashParserService,
    @ITelemetryService private readonly telemetry: ITelemetryService,
    @IEventDispatcher dispatcher: IEventDispatcher,
    @IAgentContextMemoryService private readonly context: IAgentContextMemoryService,
    @ILogService private readonly log?: ILogService,
    @ref(IAgentFullCompactionService) private readonly fullCompaction?: LiveRef<IAgentFullCompactionService>,
  ) {
    super();
    this.states.contributeState(agentsMdReminderKnownKey);
    this.states.contributeState(agentsMdReminderCwdKey);
    this.states.contributeState(agentsMdReminderSeededKey);
    this._register(dispatcher.hooks.onDidRestore.register('agentsMdReminder', async (_ctx, next) => {
      this.pendingGeneration++;
      this.pending.clear();
      this.loaded.clear();
      this.lastCapacityCompactionKey = undefined;
      this.selfMutatedScopes.clear();
      await next();
    }));
    this._register(toolExecutor.onWillExecuteTool((event) => {
      const accesses = event.execution.accesses ?? [];
      const writeAccesses = accesses.filter(isRequiredWriteFileAccess);
      if (writeAccesses.length === 0) return;
      event.waitUntil((async () => {
        const host = resolveToolHost(event.args);
        const dirs = uniqueTargetDirs(writeAccesses);
        const discovered = await this.discoverTargets(host, dirs, undefined, true);
        const unreadable = discovered.flatMap((entry) => entry.unreadable);
        if (unreadable.length > 0) {
          for (const target of discovered) {
            if (target.unreadable.length > 0 || target.actions.length > 0) {
              this.queueTarget(target, 'required', 'write_veto');
            }
          }
          const first = unreadable[0]!;
          event.veto({
            isError: true,
            output: `No files were changed. Applicable directory instructions at "${first.sourcePath}" exist but could not be read (${first.reason}). Inspect or fix readability and retry this operation.`,
          });
          return;
        }
        const actions = discovered.flatMap((entry) => entry.actions);
        const blocking = actions.some(
          (action) =>
            !this.selfMutatedScopes.has(
              instructionScopeKey(action.item.file.runtimeId, action.item.file.scope, action.item.pathClass),
            ),
        );
        if (!blocking) {
          for (const target of discovered) {
            if (target.actions.length > 0) this.queueTarget(target, 'required', 'write_followup');
          }
          await this.recordSelfMutatingScopes(writeAccesses, event.args);
          return;
        }
        for (const target of discovered) {
          if (target.actions.length > 0) this.queueTarget(target, 'required', 'write_veto');
        }
        event.veto({
          isError: true,
          output: 'No files were changed. Applicable directory instructions have not yet been disclosed in this context. The host will disclose them before the next step; review them and retry this operation.',
        });
      })());
    }));
    this._register(toolExecutor.hooks.onDidExecuteTool.register('agentsMdReminder', async (ctx, next) => {
      if (!ctx.signal.aborted) {
        try {
          await this.runAfterToolBounded(ctx);
        } catch (error) {
          onUnexpectedError(error);
        }
      }
      await next();
    }));
  }

  seedInjected(paths: readonly string[], cwd: string): void {
    this.states.set(agentsMdReminderKnownKey, new Set(paths.map(normalize)));
    this.states.set(agentsMdReminderCwdKey, cwd);
    this.states.set(agentsMdReminderSeededKey, true);
  }

  async flushStepHead(options?: FlushStepHeadOptions): Promise<void> {
    this.selfMutatedScopes.clear();
    this.pruneFlushedTargets(options);
    if (this.pending.size === 0) return;

    const generation = this.pendingGeneration;
    const snapshot = [...this.pending.values()].toSorted(comparePendingTargets);
    const resolved: ResolvedFlushTarget[] = [];

    for (const entry of snapshot) {
      const lease = this.acquire(entry.host ?? hostFromRuntimeId(entry.runtimeId));
      try {
        const discovery = await this.discoverDirDetailed(lease, entry.targetDir, undefined, entry.intent === 'required');
        if (generation !== this.pendingGeneration) return;
        const results = await Promise.all(discovery.paths.map((path) => this.load(lease, path, true)));
        if (generation !== this.pendingGeneration) return;
        const loadedRaw = sortChain(
          preferredInstructions(results.flatMap((result) => (result.kind === 'loaded' ? [result.item] : []))),
        );
        const loaded =
          entry.intent === 'explore' &&
          (entry.excludedDirectReadKeys.size > 0 || entry.excludedDirectReadPaths.size > 0)
            ? loadedRaw.filter((item) => !isExcludedDirectRead(item, entry.excludedDirectReadKeys, entry.excludedDirectReadPaths))
            : loadedRaw;
        const unreadable = [
          ...discovery.unreadable,
          ...results.flatMap((result) => (result.kind === 'unreadable' ? [result] : [])),
        ];
        resolved.push({ pending: entry, loaded, unreadable });
      } finally {
        lease.dispose();
      }
    }

    if (generation !== this.pendingGeneration) return;

    const requiredTargets = resolved.filter((entry) => entry.pending.intent === 'required');
    const exploreTargets = resolved.filter((entry) => entry.pending.intent === 'explore');

    let coverageByClass = this.buildCoverageByClass(resolved);
    let requiredPlan = planRequiredDisclosure(requiredTargets, coverageByClass);
    const extraNotes: string[] = [];
    const capacityHints: InstructionHint[] = [];

    if (requiredPlan.blocks.length > 0) {
      const bashNotes = requiredPlan.hasUnverifiedBash ? [BASH_UNVERIFIED_WRITE_NOTE] : [];
      let requiredTokens = estimateTokens(
        wrapSystemReminder(renderAgentsMdMessage(requiredPlan.blocks, '', bashNotes)),
      );
      const compaction = this.fullCompaction?.current;
      let budget = readContextBudget(compaction);
      if (
        budget !== undefined &&
        budget.effective_input_tokens !== null &&
        budget.remaining_tokens !== null &&
        requiredTokens > budget.remaining_tokens
      ) {
        const capacityKey = requiredCapacityKey(requiredPlan.items, budget);
        if (
          requiredTokens <= budget.effective_input_tokens &&
          options?.isCompactionRearm !== true &&
          this.lastCapacityCompactionKey !== capacityKey &&
          compaction !== undefined &&
          !compaction.isCompacting()
        ) {
          this.lastCapacityCompactionKey = capacityKey;
          const started = compaction.begin({ source: 'auto' });
          if (started && compaction.compacting !== null) {
            await compaction.compacting.promise.catch(() => undefined);
            if (generation !== this.pendingGeneration) return;
            coverageByClass = this.buildCoverageByClass(resolved);
            requiredPlan = planRequiredDisclosure(requiredTargets, coverageByClass);
            budget = readContextBudget(compaction);
            const refreshedBashNotes = requiredPlan.hasUnverifiedBash ? [BASH_UNVERIFIED_WRITE_NOTE] : [];
            requiredTokens =
              requiredPlan.blocks.length > 0
                ? estimateTokens(
                    wrapSystemReminder(renderAgentsMdMessage(requiredPlan.blocks, '', refreshedBashNotes)),
                  )
                : 0;
          }
        }
        if (
          requiredPlan.blocks.length > 0 &&
          budget !== undefined &&
          budget.remaining_tokens !== null &&
          requiredTokens > budget.remaining_tokens
        ) {
          const notice = buildCapacityOverflowNotice(
            requiredPlan.items,
            coverageByClass,
            requiredTokens,
            budget,
          );
          if (notice.text.length > 0) extraNotes.push(notice.text);
          capacityHints.push(...notice.hints);
          requiredPlan = emptyRequiredPlan(requiredPlan.hasUnverifiedBash);
        }
      }
    }

    if (requiredPlan.blocks.length > 0 && requiredPlan.hasUnverifiedBash) {
      extraNotes.push(BASH_UNVERIFIED_WRITE_NOTE);
    }

    const unreadableNotices = buildUnreadableNotices(requiredTargets);
    if (unreadableNotices.length > 0) extraNotes.push(unreadableNotices);

    const exploreChains: ExploreChainInput[] = [];
    for (const target of exploreTargets) {
      const coverage = coverageByClass.get(target.pending.pathClass)!;
      const actions = classifyDiscoveredChain(target.loaded, coverage);
      if (actions.length === 0) continue;
      exploreChains.push({
        targetRoot: target.pending.targetDir,
        pathClass: target.pending.pathClass,
        actions,
      });
    }

    const explorePlan = planExploreDisclosure(
      exploreChains,
      coverageByClass,
      requiredPlan.batchFullByVersion,
      requiredPlan.emittedKeys,
    );

    const allFullFiles = [...requiredPlan.fullFiles, ...explorePlan.fullFiles];
    const allAliasFiles = [...requiredPlan.aliasFiles, ...explorePlan.aliasFiles];
    const allBlocks = [...requiredPlan.blocks, ...explorePlan.blocks];
    const allHints = [...capacityHints, ...explorePlan.hints];
    const message = renderAgentsMdMessage(allBlocks, explorePlan.hintsText, extraNotes);

    if (message.length > 0) {
      this.reminders.appendSystemReminder(message, {
        kind: 'injection',
        variant: 'agents_md',
        disclosure: {
          mode: 'add',
          files: allFullFiles,
          ...(allAliasFiles.length > 0 ? { aliases: allAliasFiles } : {}),
          ...(allHints.length > 0 ? { hints: allHints } : {}),
        },
      });
    }

    this.finalizeFlushedTargets(snapshot, options);
  }

  private pruneFlushedTargets(options?: FlushStepHeadOptions): void {
    const keepSameStep = options?.isCompactionRearm === true && options.step !== undefined;
    for (const [key, entry] of this.pending) {
      if (entry.flushedAtStep === undefined) continue;
      if (
        keepSameStep &&
        entry.intent === 'required' &&
        entry.flushedAtStep.turnId === options.step!.turnId &&
        entry.flushedAtStep.step === options.step!.step &&
        entry.flushedAtStep.signal !== undefined &&
        entry.flushedAtStep.signal === options.step!.signal
      ) {
        continue;
      }
      this.pending.delete(key);
    }
  }

  private finalizeFlushedTargets(
    snapshot: readonly PendingTarget[],
    options?: FlushStepHeadOptions,
  ): void {
    for (const entry of snapshot) {
      const current = this.pending.get(entry.key);
      if (current !== entry) continue;
      if (entry.intent === 'required' && options?.step?.signal !== undefined) {
        entry.flushedAtStep = {
          turnId: options.step.turnId,
          step: options.step.step,
          signal: options.step.signal,
        };
      } else {
        this.pending.delete(entry.key);
      }
    }
  }

  private buildCoverageByClass(
    resolved: readonly ResolvedFlushTarget[],
  ): Map<'posix' | 'win32', AnalyzedInstructionCoverage> {
    const history = this.context.get();
    const byClass = new Map<'posix' | 'win32', RenderableInstruction[]>();
    for (const entry of resolved) {
      const list = byClass.get(entry.pending.pathClass) ?? [];
      list.push(...entry.loaded);
      byClass.set(entry.pending.pathClass, list);
    }
    const result = new Map<'posix' | 'win32', AnalyzedInstructionCoverage>();
    for (const [pathClass, items] of byClass) {
      result.set(pathClass, analyzeInstructionCoverage(history, pathClass, this.systemFilesFor(items, pathClass)));
    }
    return result;
  }

  private acquire(host?: string): RuntimeLease {
    return this.runtime.acquireFor === undefined || host === undefined
      ? this.runtime.acquire(['fs'])
      : this.runtime.acquireFor(host, ['fs']);
  }

  private systemFilesFor(candidates: readonly RenderableInstruction[], pathClass: 'posix' | 'win32'): InstructionFile[] {
    const profile = this.states.get(profileKey);
    const files = this.states.get(dynamicPromptKey)?.context.agentsMdFiles ?? [];
    const out: InstructionFile[] = [];
    for (const item of candidates) {
      if (item.pathClass !== pathClass) continue;
      const key = instructionKey(item.file, pathClass);
      const trusted =
        files.some((file) => instructionKey(file, pathClass) === key && file.version === item.file.version) ||
        (item.file.runtimeId === this.runtime.inspect().identity.runtimeId &&
          (profile.agentsMdPaths ?? []).some(
            (path) => instructionKey({ path, runtimeId: item.file.runtimeId, scope: item.file.scope }, pathClass) === key,
          ));
      if (trusted && profile.systemPrompt.includes(`<!-- From: ${item.sourcePath} -->\n${item.content}`)) {
        out.push(item.file);
      }
    }
    return out;
  }

  private queueTarget(
    target: Pick<DiscoveredTargetResult, 'host' | 'runtimeId' | 'pathClass' | 'targetDir'>,
    intent: PendingIntent,
    reason: string,
    directReadExclusions?: { readonly paths: ReadonlySet<string>; readonly keys: ReadonlySet<string> },
  ): void {
    const key = pendingTargetKey(target.runtimeId, target.targetDir, target.pathClass);
    const existing = this.pending.get(key);
    if (existing !== undefined) {
      if (intent === 'required') {
        existing.intent = 'required';
        existing.excludedDirectReadPaths.clear();
        existing.excludedDirectReadKeys.clear();
      } else if (existing.intent === 'explore') {
        if (directReadExclusions === undefined) {
          existing.excludedDirectReadPaths.clear();
          existing.excludedDirectReadKeys.clear();
        } else {
          existing.excludedDirectReadPaths = intersectSets(existing.excludedDirectReadPaths, directReadExclusions.paths);
          existing.excludedDirectReadKeys = intersectSets(existing.excludedDirectReadKeys, directReadExclusions.keys);
        }
      }
      existing.reasons.add(reason);
      existing.flushedAtStep = undefined;
      return;
    }
    this.pending.set(key, {
      key,
      host: target.host,
      runtimeId: target.runtimeId,
      pathClass: target.pathClass,
      targetDir: target.targetDir,
      intent,
      reasons: new Set([reason]),
      order: this.pendingOrder++,
      excludedDirectReadPaths:
        intent === 'explore' && directReadExclusions !== undefined
          ? new Set(directReadExclusions.paths)
          : new Set(),
      excludedDirectReadKeys:
        intent === 'explore' && directReadExclusions !== undefined
          ? new Set(directReadExclusions.keys)
          : new Set(),
    });
  }

  private async load(lease: RuntimeLease, path: string, freshStat = false): Promise<LoadResult> {
    const scopeDir = basename(dirname(path)).toLowerCase() === '.kiki' ? dirname(dirname(path)) : dirname(path);
    const key = `${lease.runtime.identity.runtimeId}:${lease.runtime.identity.generation}:${normalize(path)}`;
    const cacheState = this.discovery.directoryCacheState?.(lease.runtime, scopeDir);
    if (!freshStat) {
      const cached = this.loaded.get(key);
      if (cached !== undefined && cacheState !== undefined && cacheState.fresh && cacheState.revision === cached.dirRevision) {
        return { kind: 'loaded', item: cached.item };
      }
      const inflight = this.loadFlights.get(key);
      if (inflight !== undefined) return inflight;
    }
    const flight = this.loadFromDisk(lease, path, scopeDir, key, cacheState?.revision ?? 0).finally(() => {
      if (this.loadFlights.get(key) === flight) this.loadFlights.delete(key);
    });
    if (!freshStat) this.loadFlights.set(key, flight);
    return flight;
  }

  private async loadFromDisk(
    lease: RuntimeLease,
    path: string,
    scopeDir: string,
    key: string,
    dirRevision: number,
  ): Promise<LoadResult> {
    const fs = lease.runtime.fs!;
    let stat: HostFileStat;
    try {
      stat = await fs.stat(path);
    } catch (error) {
      if (isAbsentFsError(error)) return { kind: 'absent' };
      return {
        kind: 'unreadable',
        sourcePath: path,
        scopeDir,
        runtimeId: lease.runtime.identity.runtimeId,
        pathClass: lease.runtime.environment.pathClass,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    if (!stat.isFile || stat.size === 0) return { kind: 'absent' };
    const cached = this.loaded.get(key);
    if (
      stat.mtimeMs !== undefined &&
      cached !== undefined &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size &&
      cached.dirRevision === dirRevision
    ) {
      return { kind: 'loaded', item: cached.item };
    }
    try {
      const content = (await fs.readText(path, { errors: 'strict' })).trim();
      if (!content) return { kind: 'absent' };
      const canonical = await fs.realpath(path);
      const item: RenderableInstruction = {
        content,
        sourcePath: path,
        bytes: utf8Bytes(content),
        pathClass: lease.runtime.environment.pathClass,
        file: {
          path: normalize(canonical),
          version: instructionVersion(content),
          scope: scopeDir,
          runtimeId: lease.runtime.identity.runtimeId,
        },
      };
      if (stat.mtimeMs !== undefined) {
        if (this.loaded.size >= 64) this.loaded.delete(this.loaded.keys().next().value!);
        this.loaded.set(key, { item, mtimeMs: stat.mtimeMs, size: stat.size, dirRevision });
      }
      return { kind: 'loaded', item };
    } catch (error) {
      return {
        kind: 'unreadable',
        sourcePath: path,
        scopeDir,
        runtimeId: lease.runtime.identity.runtimeId,
        pathClass: lease.runtime.environment.pathClass,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async admittedRootsFor(lease: RuntimeLease): Promise<readonly string[]> {
    const mapped = lease.runtime.workspace.mapRoots(
      inspectAgentWorkspaceRoots(this.runtime, {
        workDir: this.sessionContext.cwd,
        additionalDirs: [],
      }),
    );
    const rawRoots = [mapped.workDir, ...(mapped.additionalDirs ?? [])];
    const resolved = await Promise.all(
      rawRoots.map(async (dir) => {
        const normalized = stripTrailingSlash(normalize(dir));
        try {
          const real =
            this.discovery.resolveRealPath !== undefined
              ? await this.discovery.resolveRealPath(lease, normalized)
              : normalize(await lease.runtime.fs!.realpath(normalized));
          return stripTrailingSlash(real);
        } catch {
          return normalized;
        }
      }),
    );
    return [...new Set([...rawRoots.map((dir) => stripTrailingSlash(normalize(dir))), ...resolved])];
  }

  private async isTrustedExternalPath(
    lease: RuntimeLease,
    targetPath: string,
    checkDirectory = true,
  ): Promise<boolean> {
    const pathClass = lease.runtime.environment.pathClass;
    const normalized = stripTrailingSlash(normalize(targetPath));
    if (checkDirectory && isSharedSystemDirectory(normalized, pathClass)) return false;
    const fs = lease.runtime.fs;
    if (fs === undefined) return false;
    try {
      const info = await fs.stat(normalized);
      if (!isTrustedExternalStat(info, lease.runtime.identity.runtimeId, lease.runtime.environment)) return false;
      return true;
    } catch {
      return false;
    }
  }

  private async withAbortableLease<T>(
    host: string | undefined,
    signal: AbortSignal | undefined,
    fn: (lease: RuntimeLease) => Promise<T>,
  ): Promise<T> {
    const lease = this.acquire(host);
    const onAbort = () => {
      lease.dispose();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) lease.dispose();
    try {
      return await fn(lease);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      lease.dispose();
    }
  }

  private async discoverDirDetailed(
    lease: RuntimeLease,
    directory: string,
    signal?: AbortSignal,
    fresh = false,
  ): Promise<{ readonly paths: readonly string[]; readonly unreadable: readonly UnreadableInstruction[] }> {
    if (signal?.aborted) return { paths: [], unreadable: [] };
    let target = stripTrailingSlash(normalize(directory));
    try {
      target = stripTrailingSlash(
        this.discovery.resolveRealPath !== undefined
          ? await this.discovery.resolveRealPath(lease, target)
          : normalize(await lease.runtime.fs!.realpath(target)),
      );
    } catch {}
    if (signal?.aborted) return { paths: [], unreadable: [] };
    const runtimeId = lease.runtime.identity.runtimeId;
    const pathClass = lease.runtime.environment.pathClass;
    const toUnreadable = (
      items: readonly { readonly directory: string; readonly scopeDir: string; readonly reason: string }[],
    ): UnreadableInstruction[] =>
      items.map((item) => ({
        kind: 'unreadable',
        sourcePath: item.directory,
        scopeDir: item.scopeDir,
        runtimeId,
        pathClass,
        reason: item.reason,
      }));
    const runDiscovery = async (boundary?: string) => {
      if (this.discovery.discoverDetailed !== undefined) {
        return this.discovery.discoverDetailed(lease, target, boundary, fresh);
      }
      return { paths: await this.discovery.discover(lease, target, boundary, fresh), unreadable: [] };
    };
    const admittedRoots = await this.admittedRootsFor(lease);
    if (signal?.aborted) return { paths: [], unreadable: [] };
    const matchedRoot = matchAdmittedRoot(target, admittedRoots, pathClass);
    if (matchedRoot !== undefined) {
      const result = await runDiscovery(matchedRoot);
      return { paths: result.paths, unreadable: toUnreadable(result.unreadable) };
    }
    if (!(await this.isTrustedExternalPath(lease, target, true))) return { paths: [], unreadable: [] };
    if (signal?.aborted) return { paths: [], unreadable: [] };
    const discovered = await runDiscovery(undefined);
    if (signal?.aborted) return { paths: [], unreadable: [] };
    const trusted: string[] = [];
    for (const filePath of discovered.paths) {
      if (signal?.aborted) return { paths: [], unreadable: [] };
      const parentDir = dirname(filePath);
      const scopeDir = basename(parentDir).toLowerCase() === '.kiki' ? dirname(parentDir) : parentDir;
      const scopeOk = await this.isTrustedExternalPath(lease, scopeDir, true);
      if (!scopeOk) continue;
      if (parentDir !== scopeDir && !(await this.isTrustedExternalPath(lease, parentDir, true))) continue;
      if (!(await this.isTrustedExternalPath(lease, filePath, false))) continue;
      trusted.push(filePath);
    }
    const trustedUnreadable: UnreadableInstruction[] = [];
    for (const item of discovered.unreadable) {
      if (signal?.aborted) return { paths: [], unreadable: [] };
      if (!(await this.isTrustedExternalPath(lease, item.scopeDir, true))) continue;
      trustedUnreadable.push({
        kind: 'unreadable',
        sourcePath: item.directory,
        scopeDir: item.scopeDir,
        runtimeId,
        pathClass,
        reason: item.reason,
      });
    }
    return { paths: trusted, unreadable: trustedUnreadable };
  }

  private async discoverTargets(
    host: string | undefined,
    dirs: readonly string[],
    signal: AbortSignal | undefined,
    freshStat: boolean,
  ): Promise<DiscoveredTargetResult[]> {
    if (signal?.aborted || dirs.length === 0) return [];
    return this.withAbortableLease(host, signal, async (lease) => {
      const runtimeId = lease.runtime.identity.runtimeId;
      const pathClass = lease.runtime.environment.pathClass;
      const history = this.context.get();
      const perDir = await Promise.all(
        dirs.map(async (dir) => {
          const discovery = await this.discoverDirDetailed(lease, dir, signal, freshStat);
          if (signal?.aborted) return undefined;
          const results = await Promise.all(discovery.paths.map((path) => this.load(lease, path, freshStat)));
          if (signal?.aborted) return undefined;
          const loaded = sortChain(
            preferredInstructions(results.flatMap((result) => (result.kind === 'loaded' ? [result.item] : []))),
          );
          const unreadable = [
            ...discovery.unreadable,
            ...results.flatMap((result) => (result.kind === 'unreadable' ? [result] : [])),
          ];
          return { dir, loaded, unreadable };
        }),
      );
      if (signal?.aborted) return [];
      const valid = perDir.filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
      const allLoaded = valid.flatMap((entry) => entry.loaded);
      const coverage = analyzeInstructionCoverage(history, pathClass, this.systemFilesFor(allLoaded, pathClass));
      return valid.map((entry) => ({
        host,
        runtimeId,
        pathClass,
        targetDir: entry.dir,
        loaded: entry.loaded,
        unreadable: entry.unreadable,
        actions: classifyDiscoveredChain(entry.loaded, coverage),
      }));
    });
  }

  private async recordSelfMutatingScopes(accesses: readonly ToolFileAccess[], args: unknown): Promise<void> {
    const rawScopeDirs = accesses.flatMap((access) => {
      if (basename(access.path).toLowerCase() !== 'agents.md') return [];
      const directory = dirname(access.path);
      return [basename(directory).toLowerCase() === '.kiki' ? dirname(directory) : directory];
    });
    if (rawScopeDirs.length === 0) return;
    const lease = this.acquire(resolveToolHost(args));
    try {
      const { runtimeId } = lease.runtime.identity;
      const { pathClass } = lease.runtime.environment;
      for (const rawDir of rawScopeDirs) {
        this.selfMutatedScopes.add(instructionScopeKey(runtimeId, rawDir, pathClass));
        try {
          const realDir =
            this.discovery.resolveRealPath !== undefined
              ? await this.discovery.resolveRealPath(lease, rawDir)
              : normalize(await lease.runtime.fs!.realpath(rawDir));
          this.selfMutatedScopes.add(instructionScopeKey(runtimeId, realDir, pathClass));
        } catch {}
      }
    } finally {
      lease.dispose();
    }
  }

  private async runAfterToolBounded(ctx: ToolDidExecuteContext): Promise<void> {
    const timeoutController = new AbortController();
    const boundedSignal = AbortSignal.any([ctx.signal, timeoutController.signal]);
    const work = this.afterTool(ctx, boundedSignal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let interrupted: 'aborted' | 'timeout' | undefined;
    const guard = new Promise<void>((resolve) => {
      if (ctx.signal.aborted) {
        interrupted = 'aborted';
        resolve();
        return;
      }
      timer = setTimeout(() => {
        interrupted = 'timeout';
        timeoutController.abort();
        resolve();
      }, AFTER_TOOL_TIMEOUT_MS);
      timer.unref?.();
      onAbort = () => {
        interrupted = 'aborted';
        resolve();
      };
      ctx.signal.addEventListener('abort', onAbort, { once: true });
    });
    void work.catch((error) => {
      if (interrupted !== undefined) {
        this.log?.warn('agentsMdReminder afterTool failed after interruption', {
          toolName: ctx.toolCall.name,
          toolCallId: ctx.toolCall.id,
          reason: interrupted,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
    try {
      await Promise.race([work, guard]);
      if (interrupted !== undefined) {
        this.log?.warn('agentsMdReminder afterTool interrupted', {
          toolName: ctx.toolCall.name,
          toolCallId: ctx.toolCall.id,
          reason: interrupted,
          timeoutMs: AFTER_TOOL_TIMEOUT_MS,
        });
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined) ctx.signal.removeEventListener('abort', onAbort);
    }
  }

  private async afterTool(ctx: ToolDidExecuteContext, signal: AbortSignal): Promise<void> {
    if (ctx.outcome !== 'executed' || signal.aborted) return;
    const accesses = ctx.accesses ?? [];
    const host = resolveToolHost(ctx.args);
    const mutatedAgentsMdDirs = accesses.flatMap((access) => {
      if (!isRequiredWriteFileAccess(access) || basename(access.path).toLowerCase() !== 'agents.md') return [];
      const directory = dirname(access.path);
      return [basename(directory).toLowerCase() === '.kiki' ? dirname(directory) : directory];
    });
    if (mutatedAgentsMdDirs.length > 0) {
      const lease = this.acquire(host);
      try {
        for (const directory of mutatedAgentsMdDirs) this.discovery.invalidate(lease.runtime, directory);
        this.loaded.clear();
      } finally {
        lease.dispose();
      }
    }

    const writeAccesses = accesses.filter(isRequiredWriteFileAccess);
    const exploreAccesses = accesses.filter(isExploreFileAccess);
    const telemetryCandidates: RenderableInstruction[] = [];

    if (writeAccesses.length > 0) {
      const writeTargets = await this.discoverTargets(host, uniqueTargetDirs(writeAccesses), signal, false);
      if (signal.aborted) return;
      for (const target of writeTargets) {
        if (target.actions.length === 0 && target.unreadable.length === 0) continue;
        this.queueTarget(target, 'required', `tool:${ctx.toolCall.name}`);
        for (const action of target.actions) telemetryCandidates.push(action.item);
      }
    }

    if (exploreAccesses.length > 0) {
      const directReadExclusions = await this.collectDirectReadExclusions(ctx, exploreAccesses, host, signal);
      if (signal.aborted) return;
      const exploreTargets = await this.discoverTargets(host, uniqueTargetDirs(exploreAccesses), signal, false);
      if (signal.aborted) return;
      const history = this.context.get();
      for (const target of exploreTargets) {
        const coverage = analyzeInstructionCoverage(
          history,
          target.pathClass,
          this.systemFilesFor(target.loaded, target.pathClass),
        );
        const dirKey = normalizePathForClass(target.targetDir, target.pathClass);
        const dirExclusions = directReadExclusions.get(dirKey);
        const effectiveActions = target.actions.filter((action) => {
          if (
            dirExclusions !== undefined &&
            isExcludedDirectRead(action.item, dirExclusions.keys, dirExclusions.paths)
          ) {
            return false;
          }
          const key = instructionKey(action.item.file, action.item.pathClass);
          return coverage.hintsByKey.get(key)?.version !== action.item.file.version;
        });
        if (effectiveActions.length === 0) continue;
        this.queueTarget(target, 'explore', `tool:${ctx.toolCall.name}`, dirExclusions);
        for (const action of effectiveActions) telemetryCandidates.push(action.item);
      }
    }

    if (ctx.toolCall.name === 'Bash') {
      await this.withAbortableLease(host, signal, async (lease) => {
        const env = lease.runtime.environment;
        const shellPath = (path: string) => (env.pathClass === 'win32' ? translateShellDrivePath(path) : path);
        const agentWorkDir = inspectAgentWorkspaceRoots(this.runtime, {
          workDir: this.sessionContext.cwd,
          additionalDirs: [],
        }).workDir;
        const rawCwdArg = resolveBashCwdArg(ctx.args);
        const rawCwd = shellPath(rawCwdArg ?? agentWorkDir);
        const cwd = isAbsolute(rawCwd) ? rawCwd : join(agentWorkDir, rawCwd);
        const command = stringArg(ctx.args, 'command') ?? '';
        let parsed = this.bashParser.parse(command, { timeoutMs: 500, maxNodes: 10_000 });
        if (!parsed.ok && command.length <= 512) {
          parsed = this.bashParser.parse(command, { timeoutMs: Number.POSITIVE_INFINITY, maxNodes: 10_000 });
        }
        const dirs = parsed.ok && !parsed.hasError ? extractBashTargetDirs(parsed.root, cwd, env.homeDir) : [];
        if (rawCwdArg !== undefined && !dirs.includes(cwd)) dirs.unshift(cwd);
        if (dirs.length === 0) return;
        const bashIntent: PendingIntent = isProvablyReadOnlyBash(ctx.accesses, command, env.shellName)
          ? 'explore'
          : 'required';
        const bashReason = bashIntent === 'explore' ? 'bash_readonly' : 'bash_unverified_write';
        const normalizedDirs = [...new Set(dirs.map((dir) => shellPath(dir)))];
        const history = this.context.get();
        const runtimeId = lease.runtime.identity.runtimeId;
        const pathClass = env.pathClass;
        const perDir = await Promise.all(
          normalizedDirs.map(async (dir) => {
            const discovery = await this.discoverDirDetailed(lease, dir, signal);
            if (signal.aborted) return undefined;
            const results = await Promise.all(discovery.paths.map((path) => this.load(lease, path)));
            if (signal.aborted) return undefined;
            const loaded = sortChain(
              preferredInstructions(results.flatMap((result) => (result.kind === 'loaded' ? [result.item] : []))),
            );
            const unreadable = [
              ...discovery.unreadable,
              ...results.flatMap((result) => (result.kind === 'unreadable' ? [result] : [])),
            ];
            return { dir, loaded, unreadable };
          }),
        );
        if (signal.aborted) return;
        const valid = perDir.filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
        const coverage = analyzeInstructionCoverage(
          history,
          pathClass,
          this.systemFilesFor(
            valid.flatMap((entry) => entry.loaded),
            pathClass,
          ),
        );
        for (const entry of valid) {
          const actions = classifyDiscoveredChain(entry.loaded, coverage);
          const actionable =
            bashIntent === 'explore'
              ? actions.filter(
                  (action) =>
                    coverage.hintsByKey.get(instructionKey(action.item.file, action.item.pathClass))?.version !==
                    action.item.file.version,
                )
              : actions;
          if (actionable.length === 0 && (bashIntent === 'explore' || entry.unreadable.length === 0)) continue;
          this.queueTarget(
            { host, runtimeId, pathClass, targetDir: entry.dir },
            bashIntent,
            bashReason,
          );
          for (const action of actionable) telemetryCandidates.push(action.item);
        }
      });
    }

    if (signal.aborted) return;
    const dedupedTelemetry = new Map<string, RenderableInstruction>();
    for (const item of telemetryCandidates) {
      const key = instructionKey(item.file, item.pathClass);
      if (!this.telemetryFired.has(key) && !dedupedTelemetry.has(key)) {
        dedupedTelemetry.set(key, item);
      }
    }
    if (dedupedTelemetry.size > 0) {
      const properties: AgentsMdReminderShownEvent = {
        turn_id: ctx.turnId,
        tool_name: ctx.toolCall.name,
        reminded_count: dedupedTelemetry.size,
        trace_id: ctx.trace?.traceId,
      };
      this.telemetry.track2('agents_md_reminder_shown', properties);
      for (const key of dedupedTelemetry.keys()) this.telemetryFired.add(key);
    }
  }

  private async collectDirectReadExclusions(
    ctx: ToolDidExecuteContext,
    exploreAccesses: readonly ToolFileAccess[],
    host: string | undefined,
    signal: AbortSignal,
  ): Promise<Map<string, { paths: Set<string>; keys: Set<string> }>> {
    const out = new Map<string, { paths: Set<string>; keys: Set<string> }>();
    if (ctx.toolCall.name !== 'Read') return out;
    const directReads = exploreAccesses.filter(
      (access) => access.operation === 'read' && basename(access.path).toLowerCase() === 'agents.md',
    );
    if (directReads.length === 0 && ctx.result.fileRead === undefined) return out;
    const nonDirectDirs = new Set<string>();
    await this.withAbortableLease(host, signal, async (lease) => {
      const pathClass = lease.runtime.environment.pathClass;
      for (const access of exploreAccesses) {
        if (access.operation === 'read' && basename(access.path).toLowerCase() === 'agents.md') continue;
        const dir = access.operation === 'search' || access.recursive ? access.path : dirname(access.path);
        nonDirectDirs.add(normalizePathForClass(dir, pathClass));
      }
      const addForDir = (dir: string, rawPath: string, key?: string): void => {
        const dirKey = normalizePathForClass(dir, pathClass);
        if (nonDirectDirs.has(dirKey)) return;
        let bucket = out.get(dirKey);
        if (bucket === undefined) {
          bucket = { paths: new Set(), keys: new Set() };
          out.set(dirKey, bucket);
        }
        bucket.paths.add(normalizePathForClass(rawPath, pathClass));
        if (key !== undefined) bucket.keys.add(key);
      };
      for (const access of directReads) {
        const dir = dirname(access.path);
        addForDir(dir, access.path);
        try {
          const real =
            this.discovery.resolveRealPath !== undefined
              ? await this.discovery.resolveRealPath(lease, access.path)
              : normalize(await lease.runtime.fs!.realpath(access.path));
          addForDir(dir, real);
        } catch {}
      }
      if (ctx.result.fileRead !== undefined) {
        const file = ctx.result.fileRead.file;
        const dir = dirname(file.path);
        addForDir(dir, file.path, instructionKey(file, pathClass));
      }
    });
    return out;
  }
}

interface RequiredDisclosurePlan {
  readonly fullFiles: readonly InstructionFile[];
  readonly aliasFiles: readonly InstructionAliasFile[];
  readonly blocks: readonly string[];
  readonly emittedKeys: ReadonlySet<string>;
  readonly batchFullByVersion: ReadonlyMap<string, string>;
  readonly items: readonly RenderableInstruction[];
  readonly hasUnverifiedBash: boolean;
}

function emptyRequiredPlan(hasUnverifiedBash: boolean): RequiredDisclosurePlan {
  return {
    fullFiles: [],
    aliasFiles: [],
    blocks: [],
    emittedKeys: new Set(),
    batchFullByVersion: new Map(),
    items: [],
    hasUnverifiedBash,
  };
}

function planRequiredDisclosure(
  targets: readonly ResolvedFlushTarget[],
  coverageByClass: ReadonlyMap<'posix' | 'win32', AnalyzedInstructionCoverage>,
): RequiredDisclosurePlan {
  const fullFiles: InstructionFile[] = [];
  const aliasFiles: InstructionAliasFile[] = [];
  const blocks: string[] = [];
  const emittedKeys = new Set<string>();
  const batchFullByVersion = new Map<string, string>();
  const items: RenderableInstruction[] = [];
  let hasUnverifiedBash = false;

  for (const target of targets) {
    if (target.pending.reasons.has('bash_unverified_write')) hasUnverifiedBash = true;
    const coverage = coverageByClass.get(target.pending.pathClass);
    if (coverage === undefined) continue;
    const actions = classifyDiscoveredChain(target.loaded, coverage);
    for (const action of actions) {
      const key = instructionKey(action.item.file, action.item.pathClass);
      if (emittedKeys.has(key)) continue;
      emittedKeys.add(key);
      items.push(action.item);
      const rv = instructionRuntimeVersion(action.item.file);
      if (action.kind === 'full') {
        const batchSource = batchFullByVersion.get(rv);
        if (batchSource !== undefined) {
          aliasFiles.push({ ...action.item.file, canonicalSourcePath: batchSource });
          blocks.push(formatAliasBlock(action.item, batchSource));
        } else {
          batchFullByVersion.set(rv, action.item.file.path);
          fullFiles.push(action.item.file);
          blocks.push(formatFullBlock(action.item));
        }
      } else {
        aliasFiles.push({ ...action.item.file, canonicalSourcePath: action.canonicalSourcePath });
        blocks.push(formatAliasBlock(action.item, action.canonicalSourcePath));
      }
    }
  }

  return { fullFiles, aliasFiles, blocks, emittedKeys, batchFullByVersion, items, hasUnverifiedBash };
}

function readContextBudget(
  compaction: IAgentFullCompactionService | undefined,
): ContextBudgetSnapshot | undefined {
  return typeof compaction?.getContextBudget === 'function' ? compaction.getContextBudget() : undefined;
}

function requiredCapacityKey(
  items: readonly RenderableInstruction[],
  budget: ContextBudgetSnapshot,
): string {
  const sig = items
    .map((item) => `${instructionKey(item.file, item.pathClass)}@${item.file.version}`)
    .join('|');
  return `${sig}|${budget.window_epoch}|${budget.remaining_tokens}|${budget.effective_input_tokens}`;
}

function buildCapacityOverflowNotice(
  items: readonly RenderableInstruction[],
  coverageByClass: ReadonlyMap<'posix' | 'win32', AnalyzedInstructionCoverage>,
  requiredTokens: number,
  budget: ContextBudgetSnapshot,
): { readonly text: string; readonly hints: readonly InstructionHint[] } {
  if (items.length === 0) return { text: '', hints: [] };
  const hasUnwarned = items.some((item) => {
    const key = instructionHintKey({ ...item.file, kind: 'capacity' }, item.pathClass);
    return coverageByClass.get(item.pathClass)?.hintsByKey.get(key)?.version !== item.file.version;
  });
  if (!hasUnwarned) return { text: '', hints: [] };
  const hints: InstructionHint[] = items.map((item) => ({
    kind: 'capacity',
    path: item.file.path,
    scope: item.file.scope,
    runtimeId: item.file.runtimeId,
    version: item.file.version,
    bytes: item.bytes,
  }));
  const lines = items.map(
    (item) =>
      `- Host: ${escapePathData(item.file.runtimeId)} | path: ${escapePathData(item.sourcePath)} | scope: ${escapePathData(item.file.scope)} | rev: ${item.file.version.slice(0, 12)} | size: ${item.bytes} bytes`,
  );
  const text =
    `Required directory instructions exceed available context headroom (${String(budget.remaining_tokens)} tokens remaining, ~${String(requiredTokens)} tokens required, effective window ${String(budget.effective_input_tokens)} tokens). ` +
    'Write veto remains active until full instructions fit; split the target into smaller operations or use a larger context window:\n' +
    lines.join('\n');
  return { text, hints };
}

function buildUnreadableNotices(targets: readonly ResolvedFlushTarget[]): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const target of targets) {
    for (const item of target.unreadable) {
      const key = `${item.runtimeId}:${normalizePathForClass(item.sourcePath, item.pathClass)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push(
        `- Host: ${escapePathData(item.runtimeId)} | path: ${escapePathData(item.sourcePath)} | scope: ${escapePathData(item.scopeDir)} | error: ${escapePathData(item.reason)}`,
      );
    }
  }
  if (lines.length === 0) return '';
  return `Applicable directory instructions exist on disk but could not be read (write veto remains active until readable):\n${lines.join('\n')}`;
}

function isRequiredWriteFileAccess(access: ToolResourceAccess): access is ToolFileAccess {
  return (
    access.kind === 'file' &&
    access.workspaceRoot !== true &&
    (access.operation === 'write' || access.operation === 'readwrite')
  );
}

function isExploreFileAccess(access: ToolResourceAccess): access is ToolFileAccess {
  return (
    access.kind === 'file' &&
    access.workspaceRoot !== true &&
    (access.operation === 'read' || access.operation === 'search')
  );
}

function isProvablyReadOnlyBash(
  accesses: ToolAccesses | undefined,
  command: string,
  shellName: string | undefined,
): boolean {
  if (accesses !== undefined && accesses.length > 0) {
    return accesses.every((access) => access.kind === 'all' && access.operation === 'read');
  }
  if (shellName === 'powershell') return false;
  return isConcurrencySafeBash(command);
}

function uniqueTargetDirs(accesses: readonly ToolFileAccess[]): string[] {
  return [
    ...new Set(
      accesses.map((access) =>
        access.operation === 'search' || access.recursive ? access.path : dirname(access.path),
      ),
    ),
  ];
}

function comparePendingTargets(a: PendingTarget, b: PendingTarget): number {
  const intentDiff = (a.intent === 'required' ? 0 : 1) - (b.intent === 'required' ? 0 : 1);
  if (intentDiff !== 0) return intentDiff;
  const runtimeDiff = a.runtimeId.localeCompare(b.runtimeId);
  if (runtimeDiff !== 0) return runtimeDiff;
  const orderDiff = a.order - b.order;
  if (orderDiff !== 0) return orderDiff;
  return a.targetDir.localeCompare(b.targetDir);
}

function sortChain(items: readonly RenderableInstruction[]): RenderableInstruction[] {
  return [...items].toSorted((a, b) => {
    const depthDiff = a.file.scope.length - b.file.scope.length;
    if (depthDiff !== 0) return depthDiff;
    const aDotKiki = basename(dirname(a.sourcePath)).toLowerCase() === '.kiki' ? 0 : 1;
    const bDotKiki = basename(dirname(b.sourcePath)).toLowerCase() === '.kiki' ? 0 : 1;
    if (aDotKiki !== bDotKiki) return aDotKiki - bDotKiki;
    return a.sourcePath.localeCompare(b.sourcePath);
  });
}

function isExcludedDirectRead(
  item: RenderableInstruction,
  excludedKeys: ReadonlySet<string>,
  excludedPaths: ReadonlySet<string>,
): boolean {
  if (excludedKeys.has(instructionKey(item.file, item.pathClass))) return true;
  if (excludedPaths.has(normalizePathForClass(item.sourcePath, item.pathClass))) return true;
  if (excludedPaths.has(normalizePathForClass(item.file.path, item.pathClass))) return true;
  return false;
}

function intersectSets(left: ReadonlySet<string>, right: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const value of left) {
    if (right.has(value)) out.add(value);
  }
  return out;
}

function pendingTargetKey(runtimeId: string, targetDir: string, pathClass: 'posix' | 'win32'): string {
  return `${runtimeId}:${normalizePathForClass(targetDir, pathClass)}`;
}

function hostFromRuntimeId(runtimeId: string): string | undefined {
  if (runtimeId.startsWith('ssh:')) return runtimeId.slice(4);
  if (runtimeId === 'local') return 'local';
  return undefined;
}

function normalizePathForClass(path: string, pathClass: 'posix' | 'win32'): string {
  const normalized = stripTrailingSlash(normalize(path));
  return pathClass === 'win32' ? normalized.toLowerCase() : normalized;
}

function preferredInstructions(items: readonly (RenderableInstruction | undefined)[]): RenderableInstruction[] {
  const selected = new Map<string, RenderableInstruction>();
  for (const item of items) {
    if (item === undefined) continue;
    const directory = normalize(dirname(item.sourcePath));
    const key = `${item.file.runtimeId}:${item.pathClass === 'win32' ? directory.toLowerCase() : directory}`;
    if (!selected.has(key)) selected.set(key, item);
  }
  return [...selected.values()];
}

function instructionScopeKey(runtimeId: string, scopeDir: string, pathClass: 'posix' | 'win32'): string {
  const normalized = stripTrailingSlash(normalize(scopeDir));
  return `${runtimeId}:${pathClass === 'win32' ? normalized.toLowerCase() : normalized}`;
}

function stripTrailingSlash(path: string): string {
  if (path === '/' || /^[a-zA-Z]:\/$/u.test(path)) return path;
  return path.replace(/\/+$/u, '');
}

function matchAdmittedRoot(
  target: string,
  roots: readonly string[],
  pathClass: 'posix' | 'win32',
): string | undefined {
  const normTarget = pathClass === 'win32' ? target.toLowerCase() : target;
  let best: string | undefined;
  for (const root of roots) {
    const normRoot = pathClass === 'win32' ? root.toLowerCase() : root;
    const prefix = normRoot.endsWith('/') ? normRoot : `${normRoot}/`;
    if (normTarget === normRoot || normTarget.startsWith(prefix)) {
      if (best === undefined || root.length > best.length) best = root;
    }
  }
  return best;
}

function isSharedSystemDirectory(dir: string, pathClass: 'posix' | 'win32'): boolean {
  const normalized = stripTrailingSlash(normalize(dir));
  const localTmp = stripTrailingSlash(normalize(tmpdir()));
  if (pathClass === 'win32') {
    const lower = normalized.toLowerCase();
    if (/^[a-z]:\/?$/u.test(lower)) return true;
    const sharedWin = new Set([
      localTmp.toLowerCase(),
      'c:/windows',
      'c:/windows/temp',
      'c:/temp',
      'c:/tmp',
      'c:/users/public',
    ]);
    return sharedWin.has(lower);
  }
  if (process.platform === 'win32' && normalized.toLowerCase() === localTmp.toLowerCase()) {
    return true;
  }
  const sharedPosix = new Set([
    '/',
    '/tmp',
    '/var/tmp',
    '/private/tmp',
    '/dev/shm',
    '/Users/Shared',
    '/var',
    '/usr',
    '/etc',
    localTmp,
  ]);
  return sharedPosix.has(normalized);
}

function isTrustedExternalStat(
  info: { readonly mode?: number; readonly uid?: number },
  runtimeId: string,
  environment: { readonly pathClass: 'posix' | 'win32'; readonly osKind?: string },
): boolean {
  if (environment.pathClass !== 'posix') return true;
  if (
    runtimeId === 'local' &&
    process.platform === 'win32' &&
    environment.osKind !== 'linux' &&
    environment.osKind !== 'darwin'
  ) {
    return true;
  }
  if (info.mode !== undefined && (info.mode & 0o002) !== 0) return false;
  if (runtimeId === 'local' && typeof process.getuid === 'function') {
    const currentUid = process.getuid();
    if (info.uid !== undefined && info.uid !== currentUid) return false;
  }
  return true;
}

function resolveToolHost(args: unknown): string | undefined {
  const host = stringArg(args, 'host');
  const uriCandidate = stringArg(args, 'path') ?? stringArg(args, 'file_path') ?? stringArg(args, 'cwd');
  if (uriCandidate === undefined || !uriCandidate.startsWith('ssh://')) return host;
  try {
    return resolveSshToolTarget(host, uriCandidate).host;
  } catch {
    return host;
  }
}

function resolveBashCwdArg(args: unknown): string | undefined {
  const cwd = stringArg(args, 'cwd');
  if (cwd === undefined || !cwd.startsWith('ssh://')) return cwd;
  try {
    return resolveSshToolTarget(stringArg(args, 'host'), cwd).path;
  } catch {
    return cwd;
  }
}

function stringArg(args: unknown, key: string): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined;
  const value = (args as Record<string, unknown>)[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

registerScopedService(
  LifecycleScope.Agent,
  IAgentAgentsMdReminderService,
  AgentAgentsMdReminderService,
  ScopeActivation.OnScopeCreated,
  'agentsMdReminder',
);
