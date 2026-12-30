import { AsyncLocalStorage } from 'node:async_hooks';
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';

import { KIMI_CODE_PROVIDER_NAME } from '@kiki/oauth';

import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { Service } from '#/_base/di/service';
import { ref, type LiveRef } from '#/_base/di/instantiation';
import { ILogService } from '#/_base/log/log';
import { COMPUTER_CONFIG_SECTION, type ComputerConfig } from '#/app/computer/configSection';
import { IComputerAdmissionService } from '#/mcpCore/computer';
import { diveAffected, diveArchive, diveRelease, isManagedDive, verifyDiveBundle } from './divePreset';
import { PluginHost } from './host';
import { PERMISSION_SECTION, type PermissionConfig } from '#/agent/permissionRules/configSection';
import { TOOLS_SECTION, type ToolsConfig } from '#/agent/toolPolicy/configSection';
import { legacyComputerActions } from '#/agent/toolPolicy/computerActions';
import { AsyncEmitter, Emitter, type Event } from '#/_base/event';
import { abortable } from '#/_base/utils/abort';
import type { HookDef } from '#/features/externalHooks/internal/types';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { resolveSpaceInheritance } from '#/app/bootstrap/spaceInheritance';
import { IConfigService } from '#/app/config/config';
import { IPluginUsageService } from '#/app/pluginUsage/pluginUsage';
import { PLUGIN_SETTINGS_SECTION, readSanitizedPluginSettings } from './settingsConfigSection';
import { LifecycleScope } from '#/app/scopes';
import { ISkillDiscovery } from '#/app/skillCatalog/skillDiscovery';
import type { SkillRoot } from '#/app/skillCatalog/types';
import { BugIndicatingError, Error2, PluginErrors } from '#/errors';
import { IProviderService } from '#/kosong/provider/provider';
import type { McpServerConfig } from '#/mcpCore/config-schema';

import { readBundledPluginCatalog } from './defaultCatalog';
import { catalogSha256ForSource } from './marketplace';
import { PluginManager } from './manager';
import { resolveInstallSource } from './source';
import {
  type PluginChangeEvent,
  type PluginHookSnapshot,
  type GetPluginInfoInput,
  type InstallPluginInput,
  IPluginService,
  type RemovePluginInput,
  type SetPluginEnabledInput,
  type SetPluginMcpServerEnabledInput,
} from './plugin';
import {
  normalizePluginId,
  type EnabledPluginRequestProjection,
  type EnabledPluginSessionStart,
  type EnabledPluginSystemPrompt,
  type PluginCommandDef,
  type PluginInfo,
  type PluginAgentRoot,
  type PluginMcpServerEntry,
  type PluginMutation,
  type PluginMutationSummary,
  type PluginReloadEvent,
  type PluginSummary,
  type PluginUpdateStatus,
  type ReloadSummary,
  type RequestProjectionDecision,
  type RequestProjectionMetrics,
} from './types';
import { requestProjectionStrategySchema } from './contributions';

const KIKI_CODE_BASE_URL_ENV = 'KIKI_CODE_BASE_URL';
const KIKI_CODE_OAUTH_HOST_ENV = 'KIKI_CODE_OAUTH_HOST';
const KIKI_OAUTH_HOST_ENV = 'KIKI_OAUTH_HOST';
const NO_ABORT = new AbortController().signal;

interface PluginReloadNotification {
  readonly summary: ReloadSummary;
  readonly delivery: Promise<void>;
}

interface PluginMutationOutcome<T> {
  readonly result: T;
  readonly notification: PluginReloadNotification;
}

interface MutableRequestProjectionMetrics {
  evaluatedRequests: number;
  matchedRequests: number;
  passthroughRequests: number;
  projectedRequests: number;
  projectedBatches: number;
  projectedMessages: number;
}

function emptyRequestProjectionMetrics(): MutableRequestProjectionMetrics {
  return {
    evaluatedRequests: 0,
    matchedRequests: 0,
    passthroughRequests: 0,
    projectedRequests: 0,
    projectedBatches: 0,
    projectedMessages: 0,
  };
}

export class PluginService extends Service implements IPluginService {
  declare readonly _serviceBrand: undefined;

  private readonly homeDir: string;
  private readonly envBaseUrl: string | undefined;
  private readonly envOAuthHost: string | undefined;
  private readonly manager: PluginManager;
  private initialLoadPromise: Promise<void> | undefined;
  private activeReloadPromise: Promise<ReloadSummary> | undefined;
  private snapshotLoaded = false;
  private diveSelected = true;
  diveReady = false;
  get diveDefault(): boolean {
    const dive = this.manager.get(diveRelease.id);
    return this.diveSelected && dive?.enabled === true && dive.defaultEnabled === true && dive.state === 'ok' && isManagedDive(dive);
  }
  divePresetError?: string;
  private loadError: Error | undefined;
  private pendingMutations = 0;
  private mutationQueue: Promise<void> = Promise.resolve();
  private readonly previewController = new AbortController();
  private readonly previews = new Set<Promise<unknown>>();
  private readonly ignorePluginErrorStateInUsage = new AsyncLocalStorage<boolean>();
  private changing: { readonly affected?: readonly string[]; draining: boolean } | undefined;
  private readonly projectionTotals = emptyRequestProjectionMetrics();
  private readonly projectionByPlugin = new Map<string, MutableRequestProjectionMetrics>();
  private readonly onWillChangeEmitter = this._register(new AsyncEmitter<PluginChangeEvent>());
  readonly onWillChange: Event<PluginChangeEvent> = this.onWillChangeEmitter.event;
  private readonly onDidReloadEmitter = this._register(new AsyncEmitter<PluginReloadEvent>());
  private readonly onDidMutateEmitter = this._register(new Emitter<PluginMutationSummary>());

  readonly onDidReload: Event<PluginReloadEvent> = this.onDidReloadEmitter.event;
  readonly onDidMutate: Event<PluginMutationSummary> = this.onDidMutateEmitter.event;

  constructor(
    @IBootstrapService bootstrap: IBootstrapService,
    @ISkillDiscovery discovery: ISkillDiscovery,
    @IProviderService private readonly providers: IProviderService,
    @IConfigService private readonly configService: IConfigService,
    @IPluginUsageService private readonly usage?: IPluginUsageService,
    @ref(IComputerAdmissionService) private readonly computer?: LiveRef<IComputerAdmissionService>,
    @ref(ILogService) private readonly logger?: LiveRef<ILogService>,
  ) {
    super();
    this.homeDir = bootstrap.homeDir;
    this.envBaseUrl = bootstrap.getEnv(KIKI_CODE_BASE_URL_ENV);
    this.envOAuthHost =
      bootstrap.getEnv(KIKI_CODE_OAUTH_HOST_ENV) ?? bootstrap.getEnv(KIKI_OAUTH_HOST_ENV);
    const inheritance = resolveSpaceInheritance(bootstrap);
    this.manager = new PluginManager({
      kimiHomeDir: this.homeDir,
      inheritedHomeDir: inheritance.plugins ? inheritance.baseHomeDir : undefined,
      discoverSkills: (roots) => discovery.discover(roots),
      warn: (message) => this.logger?.current?.warn(message),
    });
    if (configService.onDidSectionChange !== undefined) this._register(configService.onDidSectionChange((event) => {
      if (!this.snapshotLoaded || !this.manager.diveRecord()) return;
      if (event.domain === PLUGIN_SETTINGS_SECTION) {
        const path = (settings: unknown) => readSanitizedPluginSettings(settings)[diveRelease.id]?.['cliBinaryPath'];
        if (path(event.previousValue) === path(event.value)) return;
      } else if (![COMPUTER_CONFIG_SECTION, PERMISSION_SECTION, TOOLS_SECTION].includes(event.domain) ||
        ((this.diveCompatibilityReason === undefined) === this.diveSelected && this.pendingMutations === 0)) return;
      void this.reconcileDive().catch((error) => this.logger?.current?.warn('Computer provider switch failed', error));
    }));
    if (usage !== undefined && typeof usage.registerPluginStateReader === 'function') {
      this._register(usage.registerPluginStateReader((id) => {
        const plugin = this.manager.get(id);
        if (plugin === undefined) return { allowed: false, globalEnabled: false };
        const allowErrorState = this.ignorePluginErrorStateInUsage.getStore() === true;
        return {
          allowed: plugin.enabled && (allowErrorState || plugin.state === 'ok'),
          globalEnabled: plugin.enabled && plugin.defaultEnabled === true,
          supersededBy: this.manager.supersededBy(plugin),
        };
      }));
    }
    this._register({ dispose: async () => {
      this.previewController.abort();
      await Promise.allSettled(this.previews);
      await this.manager.dispose();
    } });
  }

  listPlugins(): Promise<readonly PluginSummary[]> {
    return this.runManagementRead(async () => this.manager.summaries());
  }

  async previewPlugin(input: Pick<InstallPluginInput, 'source' | 'sha256'>, signal?: AbortSignal) {
    const previewSignal = signal === undefined ? this.previewController.signal : AbortSignal.any([signal, this.previewController.signal]);
    previewSignal.throwIfAborted();
    const preview = (async () => {
      await abortable(this.waitForPendingMutations(), previewSignal);
      previewSignal.throwIfAborted();
      this.assertLoaded();
      return this.manager.preview(input.source, this.installSha256(input.source, input.sha256), previewSignal);
    })();
    this.previews.add(preview);
    try {
      return await preview;
    } finally {
      this.previews.delete(preview);
    }
  }

  private installSha256(source: string, sha256: string | undefined): string | undefined {
    const supplied = sha256?.trim();
    if (supplied !== undefined && supplied.length > 0) return supplied;
    let resolved: ReturnType<typeof resolveInstallSource>;
    try {
      resolved = resolveInstallSource(source);
    } catch {
      return undefined;
    }
    if (resolved.kind !== 'zip-url') return undefined;
    return catalogSha256ForSource(readBundledPluginCatalog().marketplace.plugins, resolved.path);
  }

  installPlugin(input: InstallPluginInput): Promise<PluginSummary> {
    return this.awaitReloadDelivery(this.runSerializedOperation(async () => {
      if (input.fingerprint === undefined) {
        throw new Error2(PluginErrors.codes.PLUGIN_LOAD_FAILED, 'Preview this plugin before installing');
      }
      let finish: (() => void) | undefined;
      try {
        const record = await this.manager.install(input.source, { ...input, sha256: this.installSha256(input.source, input.sha256) }, async (id) => {
          finish = await this.beginPluginChange([id]);
        });
        const info = this.manager.info(record.id);
        if (info === undefined)
          throw new BugIndicatingError(`Plugin "${record.id}" missing right after install`);
        const notification = await this.reloadAndNotify({
          mutation: { kind: 'install', id: record.id },
        });
        const release = finish;
        finish = undefined;
        void notification.delivery.then(() => release?.(), () => release?.());
        return { result: info, notification };
      } finally { finish?.(); }
    }));
  }

  async repairDivePreset(): Promise<void> {
    await this.runNotifiedMutation(async () => {
      await this.installDivePreset();
      const notification = await this.reloadAndNotify({ mutation: { kind: 'install', id: diveRelease.id } });
      return { result: undefined, notification };
    }, [diveRelease.id]);
  }

  private async installDivePreset(): Promise<void> {
    const source = diveArchive();
    if (!source || !isAbsolute(source) || !source.toLowerCase().endsWith('.zip')) throw new Error('Bundled Kiki Dive ZIP is missing');
    const existing = this.manager.get(diveRelease.id);
    if (existing && (existing.inherited || !isManagedDive(existing))) throw new Error('Kiki Dive is managed outside this home');
    const plan = await this.manager.preview(source, diveRelease.sha256);
    if (plan.id !== diveRelease.id || plan.version !== diveRelease.version) throw new Error('Kiki Dive release identity mismatch');
    await this.manager.install(source, { sha256: diveRelease.sha256, fingerprint: plan.fingerprint, consent: true, defaultEnabled: true });
    this.divePresetError = undefined;
  }

  rollbackPlugin(input: { readonly id: string }): Promise<PluginSummary> {
    return this.runNotifiedMutation(async () => {
      const record = await this.manager.rollback(input.id);
      const notification = await this.reloadAndNotify({ mutation: { kind: 'rollback', id: record.id } });
      return { result: this.manager.info(record.id)!, notification };
    }, [input.id]);
  }

  setPluginEnabled(input: SetPluginEnabledInput): Promise<void> {
    return this.runNotifiedMutation(async () => {
      await this.manager.setEnabled(input.id, input.enabled, input.defaultEnabled);
      const notification = await this.reloadAndNotify({
        mutation: { kind: input.enabled ? 'enable' : 'disable', id: input.id },
      });
      return { result: undefined, notification };
    }, [input.id]);
  }

  setPluginMcpServerEnabled(input: SetPluginMcpServerEnabledInput): Promise<void> {
    return this.runNotifiedMutation(async () => {
      await this.manager.setMcpServerEnabled(input.id, input.server, input.enabled);
      const notification = await this.reloadAndNotify({
        mutation: { kind: 'mcp-server', id: input.id },
      });
      return { result: undefined, notification };
    }, []);
  }

  removePlugin(input: RemovePluginInput): Promise<void> {
    return this.runNotifiedMutation(async () => {
      if (this.manager.get(input.id) === undefined) {
        throw new Error2(PluginErrors.codes.PLUGIN_NOT_FOUND, `Plugin ${input.id} is not installed`);
      }
      await this.configService.ready;
      const all = readSanitizedPluginSettings(this.configService.get(PLUGIN_SETTINGS_SECTION));
      if (input.id in all) {
        const { [input.id]: _removed, ...rest } = all;
        await this.configService.replace(PLUGIN_SETTINGS_SECTION, rest);
      }
      await this.manager.remove(input.id, input.deleteData);
      const notification = await this.reloadAndNotify({
        mutation: { kind: 'remove', id: input.id },
      });
      return { result: undefined, notification };
    }, [input.id]);
  }

  reloadPlugins(): Promise<ReloadSummary> {
    if (this.activeReloadPromise !== undefined) return this.activeReloadPromise;
    const reload = this.awaitReloadDelivery(
      this.enqueueMutation(() => this.withPluginChange(undefined, async () => {
        try {
          const notification = await this.reloadAndNotify();
          return { result: notification.summary, notification };
        } catch (error) {
          this.loadError = error instanceof Error ? error : new Error(String(error));
          throw new Error2(
            PluginErrors.codes.PLUGIN_LOAD_FAILED,
            `Failed to reload plugins: ${this.loadError.message}`,
            { cause: this.loadError, details: { kimiHomeDir: this.homeDir } },
          );
        }
      })),
    ).finally(() => {
      if (this.activeReloadPromise === reload) this.activeReloadPromise = undefined;
    });
    this.activeReloadPromise = reload;
    this.initialLoadPromise ??= reload.then(
      () => undefined,
      () => undefined,
    );
    return reload;
  }

  private async reloadAndNotify(options?: {
    readonly mutation?: PluginMutation;
  }): Promise<PluginReloadNotification> {
    const summary = await this.manager.reload();
    if (!options?.mutation || options.mutation.id === diveRelease.id) await this.projectDive();
    this.snapshotLoaded = true;
    this.loadError = undefined;
    const affected = diveAffected(options?.mutation === undefined ? undefined : options.mutation.kind === 'mcp-server' ? [] : [options.mutation.id]);
    const delivery = this.onDidReloadEmitter.fireAsyncConcurrent({ ...summary, affected }, NO_ABORT);
    if (options?.mutation !== undefined)
      this.onDidMutateEmitter.fire({ ...summary, mutation: options.mutation });
    return { summary, delivery };
  }

  private runNotifiedMutation<T>(
    operation: () => Promise<PluginMutationOutcome<T>>,
    affected: readonly string[],
  ): Promise<T> {
    return this.awaitReloadDelivery(this.runSerializedOperation(() => this.withPluginChange(affected, operation)));
  }

  private async beginPluginChange(affected: readonly string[] | undefined): Promise<() => void> {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const change = { affected: diveAffected(affected?.map((id) => id.toLowerCase())), draining: true };
    this.changing = change;
    const failures: unknown[] = [];
    await this.onWillChangeEmitter.fireAsyncConcurrent({ affected: change.affected, finished, reportFailure: (error) => { failures.push(error); } }, NO_ABORT);
    if (failures.length > 0) {
      this.changing = undefined;
      finish();
      throw new AggregateError(failures, 'Plugin process cleanup failed');
    }
    change.draining = false;
    return () => {
      if (this.changing === change) this.changing = undefined;
      finish();
    };
  }

  private async withPluginChange<T>(
    affected: readonly string[] | undefined,
    operation: () => Promise<PluginMutationOutcome<T>>,
  ): Promise<PluginMutationOutcome<T>> {
    const finish = await this.beginPluginChange(affected);
    let releaseAfterDelivery = false;
    try {
      const outcome = await operation();
      releaseAfterDelivery = true;
      void outcome.notification.delivery.then(finish, finish);
      return outcome;
    } finally {
      if (!releaseAfterDelivery) finish();
    }
  }

  private async awaitReloadDelivery<T>(operation: Promise<PluginMutationOutcome<T>>): Promise<T> {
    const { result, notification } = await operation;
    await notification.delivery;
    return result;
  }

  getPluginInfo(input: GetPluginInfoInput): Promise<PluginInfo> {
    const read = async () => {
      this.assertLoaded();
      const info = this.manager.info(input.id);
      if (info === undefined) {
        throw new Error2(
          PluginErrors.codes.PLUGIN_NOT_FOUND,
          `Plugin "${input.id}" is not installed`,
          { details: { id: input.id } },
        );
      }
      return this.withRuntimeDiagnostics(info);
    };
    if (this.snapshotLoaded && (this.changing?.draining === true ||
      (this.changing?.affected !== undefined && !this.changing.affected.includes(input.id.toLowerCase())))) {
      return read();
    }
    return this.runManagementRead(read);
  }

  private withRuntimeDiagnostics(info: PluginInfo): PluginInfo {
    if (info.manifest?.kiki?.requestProjection === undefined) return info;
    const metrics = this.requestProjectionMetrics(info.id);
    const summary =
      `request_projection: evaluated=${metrics.evaluatedRequests}, ` +
      `matched=${metrics.matchedRequests}, passthrough=${metrics.passthroughRequests}, ` +
      `projected_requests=${metrics.projectedRequests}, projected_batches=${metrics.projectedBatches}, ` +
      `projected_messages=${metrics.projectedMessages}`;
    return {
      ...info,
      diagnostics: [...info.diagnostics, { severity: 'info', message: summary }],
    };
  }

  listPluginCommands(workspaceId?: string, sessionId?: string): Promise<readonly PluginCommandDef[]> {
    return this.runManagementRead(async () => this.filterUsage(await this.manager.enabledCommands(), workspaceId, (entry) => entry.pluginId, sessionId));
  }

  checkUpdates(): Promise<readonly PluginUpdateStatus[]> {
    return this.runManagementRead(async () => this.manager.checkUpdates());
  }

  pluginSkillRoots(workspaceId?: string, sessionId?: string): Promise<readonly SkillRoot[]> {
    return this.runConsumptionRead([], async () => this.filterUsage(this.manager.pluginSkillRoots(), workspaceId, (entry) => entry.plugin?.id, sessionId));
  }

  pluginSkillOwner(candidatePath: string): Promise<string | undefined> {
    return this.runConsumptionRead(undefined, async () => {
      const normalize = (value: string) => {
        const normalized = value.replaceAll('\\', '/').replace(/\/$/, '');
        return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
      };
      const target = normalize(await realpath(candidatePath).catch(() => candidatePath));
      for (const record of this.manager.list()) {
        for (const root of record.manifest?.skills ?? []) {
          const directory = normalize(await realpath(root).catch(() => root));
          const remainder = relative(directory, target);
          if (remainder === '' || (!remainder.startsWith('..') && !isAbsolute(remainder))) return record.id;
        }
      }
      return undefined;
    });
  }

  pluginAgentRoots(workspaceId?: string, sessionId?: string): Promise<readonly PluginAgentRoot[]> {
    return this.runConsumptionRead([], async () => this.filterUsage(this.manager.pluginAgentRoots(), workspaceId, (entry) => entry.pluginId, sessionId));
  }

  enabledSessionStarts(workspaceId?: string, sessionId?: string): Promise<readonly EnabledPluginSessionStart[]> {
    return this.runConsumptionRead([], async () => this.filterUsage(this.manager.enabledSessionStarts(), workspaceId, (entry) => entry.pluginId, sessionId));
  }

  enabledSystemPrompts(workspaceId?: string, sessionId?: string): Promise<readonly EnabledPluginSystemPrompt[]> {
    return this.runConsumptionRead([], async () => this.filterUsage(this.manager.enabledSystemPrompts(), workspaceId, (entry) => entry.pluginId, sessionId));
  }

  enabledMcpServers(workspaceId?: string, sessionId?: string): Promise<Record<string, McpServerConfig>> {
    return this.runConsumptionRead({}, async () => {
      const pluginServers = this.manager.enabledMcpServers();
      const owners = new Map(this.manager.mcpServerEntries().map((entry) => [entry.name, entry.pluginId]));
      const entries = await this.filterUsage(Object.entries(pluginServers), workspaceId, ([name]) => owners.get(name), sessionId);
      const selected = Object.fromEntries(entries);
      if (!Object.values(selected).some((server) => server.transport === 'stdio')) return selected;
      const managedEnv = await this.managedKimiCodeEnvForPlugins();
      return withManagedKimiPluginEnv(selected, managedEnv);
    });
  }

  mcpServerEntries(): Promise<readonly PluginMcpServerEntry[]> {
    return this.runManagementRead(async () => {
      const entries = this.manager.mcpServerEntries();
      if (!entries.some((entry) => entry.config.transport === 'stdio')) {
        return entries;
      }
      const managedEnv = await this.managedKimiCodeEnvForPlugins();
      return withManagedKimiPluginEnvOnEntries(entries, managedEnv);
    });
  }

  inspectHooks(workspaceId?: string, sessionId?: string): Promise<PluginHookSnapshot> {
    return this.runSecurityConsumptionRead(async () => {
      const [hooks, failures] = await Promise.all([
        this.filterUsage(this.manager.healthyEnabledHooks(), workspaceId, (entry) => entry.pluginId, sessionId),
        this.ignorePluginErrorStateInUsage.run(
          true,
          () => this.filterUsage(this.manager.brokenHookPlugins(), workspaceId, (entry) => entry.pluginId, sessionId),
        ),
      ]);
      return { hooks, failures };
    });
  }

  async enabledHooks(workspaceId?: string, sessionId?: string): Promise<readonly HookDef[]> {
    const snapshot = await this.inspectHooks(workspaceId, sessionId);
    const failure = snapshot.failures[0];
    if (failure !== undefined) {
      throw new Error2(
        PluginErrors.codes.PLUGIN_LOAD_FAILED,
        `Failed to load hooks from plugin "${failure.pluginId}": ${failure.message}`,
        { details: { id: failure.pluginId } },
      );
    }
    return snapshot.hooks;
  }

  enabledHookRules(workspaceId?: string, sessionId?: string): Promise<readonly import('#/features/externalHooks/internal/loadRules').HookRuleSource[]> {
    return this.runSecurityConsumptionRead(async () => this.filterUsage(this.manager.enabledHookRules(), workspaceId, (entry) => entry.namespace.startsWith('plugin/') ? entry.namespace.slice(7) : undefined, sessionId));
  }

  enabledRequestProjections(workspaceId?: string, sessionId?: string): Promise<readonly EnabledPluginRequestProjection[]> {
    return this.runConsumptionRead([], async () => this.filterUsage(this.manager.enabledRequestProjections(), workspaceId, (entry) => entry.pluginId, sessionId));
  }

  async resolveRequestProjection(input: {
    readonly modelAlias: string;
    readonly modelId?: string;
    readonly modelName?: string;
    readonly workspaceId?: string;
    readonly sessionId?: string;
  }): Promise<RequestProjectionDecision> {
    if (!this.snapshotLoaded) return { strategy: 'passthrough' };
    const installed = this.manager.enabledRequestProjections();
    if (installed.length === 0) return { strategy: 'passthrough' };
    const settingsByPlugin = readSanitizedPluginSettings(this.configService.get(PLUGIN_SETTINGS_SECTION));
    const candidates = new Set(
      [input.modelAlias, input.modelId, input.modelName]
        .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
        .map((value) => value.trim()),
    );
    const activeEntries: Array<{
      readonly pluginId: string;
      readonly strategy: import('./contributions').PluginRequestProjectionStrategy;
      readonly targetModels: readonly string[];
    }> = [];
    for (const entry of installed) {
      const saved = settingsByPlugin[entry.pluginId];
      const rawStrategy = saved?.[entry.config.strategySetting];
      const parsedStrategy = requestProjectionStrategySchema.safeParse(rawStrategy);
      const strategy = parsedStrategy.success ? parsedStrategy.data : entry.config.defaultStrategy;
      const rawModels = saved?.[entry.config.modelsSetting];
      const targetModels = typeof rawModels === 'string'
        ? parseTargetModelList(rawModels)
        : entry.config.defaultModels.map((item) => item.trim()).filter((item) => item.length > 0);
      activeEntries.push({ pluginId: entry.pluginId, strategy, targetModels });
    }
    for (const entry of activeEntries) {
      if (entry.strategy === 'passthrough') continue;
      if (!entry.targetModels.some((target) => candidates.has(target))) continue;
      const allowed = await this.isProjectionPluginAllowed(
        entry.pluginId,
        input.workspaceId,
        input.sessionId,
      );
      if (allowed) {
        return { strategy: entry.strategy, pluginId: entry.pluginId };
      }
    }
    return { strategy: 'passthrough', pluginId: activeEntries[0]?.pluginId };
  }

  private async isProjectionPluginAllowed(
    pluginId: string,
    workspaceId: string | undefined,
    sessionId: string | undefined,
  ): Promise<boolean> {
    if (workspaceId === '*') return true;
    if (this.usage === undefined || !this.usage.enabled()) {
      return this.manager.info(pluginId)?.globalEnabled === true;
    }
    return this.usage.allows(workspaceId, pluginId, sessionId);
  }

  recordRequestProjectionOutcome(input: {
    readonly pluginId?: string;
    readonly matched: boolean;
    readonly projectedBatches: number;
    readonly projectedMessages: number;
  }): void {
    applyProjectionOutcome(this.projectionTotals, input);
    if (input.pluginId !== undefined) {
      const key = normalizePluginId(input.pluginId);
      let bucket = this.projectionByPlugin.get(key);
      if (bucket === undefined) {
        bucket = emptyRequestProjectionMetrics();
        this.projectionByPlugin.set(key, bucket);
      }
      applyProjectionOutcome(bucket, input);
    }
  }

  requestProjectionMetrics(pluginId?: string): RequestProjectionMetrics {
    if (pluginId === undefined) {
      return { ...this.projectionTotals };
    }
    const bucket = this.projectionByPlugin.get(normalizePluginId(pluginId));
    return bucket === undefined ? emptyRequestProjectionMetrics() : { ...bucket };
  }

  private async filterUsage<T>(entries: readonly T[], workspaceId: string | undefined, owner: (entry: T) => string | undefined, sessionId?: string): Promise<readonly T[]> {
    if (workspaceId === '*' || entries.length === 0) return entries;
    const allowErrorState = this.ignorePluginErrorStateInUsage.getStore() === true;
    const useUsageService = this.usage !== undefined && this.usage.enabled();
    const decisions = new Map<string, Promise<boolean>>();
    const checkId = (id: string): Promise<boolean> => {
      let cached = decisions.get(id);
      if (cached === undefined) {
        if (!useUsageService) {
          const info = this.manager.info(id);
          const ok = info !== undefined && info.enabled && (allowErrorState || info.state === 'ok') && info.globalEnabled;
          cached = Promise.resolve(ok);
        } else {
          cached = this.usage!.allows(workspaceId, id, sessionId);
        }
        decisions.set(id, cached);
      }
      return cached;
    };
    const allowed = await Promise.all(entries.map((entry) => {
      const id = owner(entry);
      return id === undefined ? Promise.resolve(true) : checkId(id);
    }));
    return entries.filter((_, index) => allowed[index]);
  }

  hasLoadedSnapshot(): boolean {
    return this.snapshotLoaded;
  }

  private runSerializedOperation<T>(operation: () => Promise<T>): Promise<T> {
    void this.startInitialLoad();
    return this.enqueueMutation(async () => {
      this.assertLoaded();
      return operation();
    });
  }

  private async runManagementRead<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.snapshotLoaded || this.pendingMutations > 0) {
      await this.waitForPendingMutations();
    }
    this.assertLoaded();
    return operation();
  }

  private async runConsumptionRead<T>(fallback: T, operation: () => Promise<T>): Promise<T> {
    if (this.snapshotLoaded) return operation();
    await this.startInitialLoad();
    if (!this.snapshotLoaded) return fallback;
    return operation();
  }

  private async runSecurityConsumptionRead<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.snapshotLoaded || this.pendingMutations > 0) {
      await this.waitForPendingMutations();
    }
    if (!this.snapshotLoaded) this.assertLoaded();
    return operation();
  }

  private async waitForPendingMutations(): Promise<void> {
    void this.startInitialLoad();
    await this.mutationQueue;
  }

  private startInitialLoad(): Promise<void> {
    this.initialLoadPromise ??= this.enqueueMutation(async () => {
      await this.loadOnce();
    });
    return this.initialLoadPromise;
  }

  get diveCompatibilityReason(): string | undefined {
    const connection = this.configService.get<ComputerConfig>(COMPUTER_CONFIG_SECTION)?.connection;
    if (connection !== undefined && connection !== 'plugin:kiki-dive') return `Using the selected legacy computer connection: ${connection}.`;
    const unknown = (pattern: string) => legacyComputerActions(pattern)?.length === 0;
    const disabled = this.configService.get<ToolsConfig>(TOOLS_SECTION)?.disabled;
    const rules = this.configService.get<PermissionConfig>(PERMISSION_SECTION)?.rules;
    const restriction = disabled?.find(unknown) ?? rules?.find((rule) => rule.decision === 'deny' && unknown(rule.pattern))?.pattern;
    return restriction ? `Using legacy computer control to preserve the restriction on ${restriction}.` : undefined;
  }

  private async projectDive(): Promise<void> {
    if (!this.snapshotLoaded && this.manager.shouldPresetDive() && diveArchive()) {
      try { await this.installDivePreset(); }
      catch (error) {
        this.divePresetError = error instanceof Error ? error.message : String(error);
        this.logger?.current?.warn('Kiki Dive preset installation failed', error);
      }
    }
    const runtime = await this.inspectRuntime();
    await this.publishDive(runtime);
  }

  private async inspectRuntime(): Promise<{ binary?: string; error?: string; repairable?: boolean }> {
    const dive = this.manager.diveRecord();
    if (!dive || !isManagedDive(dive) || dive.state !== 'ok') return {};
    await this.configService.ready;
    if (!dive.enabled || this.diveCompatibilityReason !== undefined) return {};
    const extension = dive.manifest?.kiki;
    if (!extension?.entry) return { error: 'Missing Dive entry' };
    const settings = readSanitizedPluginSettings(this.configService.get(PLUGIN_SETTINGS_SECTION))[dive.id] ?? {};
    const host = new PluginHost(dive.id, extension.entry, extension.tools ?? [], undefined, undefined, undefined, this.homeDir);
    try {
      const probe = await host.probeDiveRuntime(settings);
      if (probe.error) return { error: probe.error };
      if (!probe.path) return { repairable: true };
      if ((probe.source === 'managed' || probe.source === 'bundled') && !await verifyDiveBundle(probe.path)) {
        return { error: `Damaged ${probe.source} Dive runtime: ${probe.path}`, repairable: probe.source === 'managed' };
      }
      return { binary: probe.path };
    } catch (error) {
      this.logger?.current?.warn('Kiki Dive probe failed', error);
      return { error: error instanceof Error ? error.message : String(error) };
    } finally { await host.stopAndWait(); }
  }

  private async publishDive(runtime: { binary?: string; error?: string }): Promise<void> {
    const dive = this.manager.diveRecord();
    const selected = !dive || !isManagedDive(dive) || this.diveCompatibilityReason === undefined;
    const ready = selected && runtime.binary !== undefined;
    const active = ready && dive?.enabled === true && dive.defaultEnabled === true;
    try {
      await this.computer?.current?.setDiveActive(active);
      this.diveSelected = selected;
      this.diveReady = ready;
      this.manager.projectDive(selected, ready);
    } catch (error) {
      this.diveReady = this.diveSelected = false;
      this.manager.projectDive(false, false);
      runtime.binary = undefined;
      runtime.error = error instanceof Error ? error.message : String(error);
      this.logger?.current?.warn('Kiki Dive handoff failed', error);
    }
  }

  async refreshDiveRuntime() {
    const probe = await this.runManagementRead(() => this.inspectRuntime());
    if (this.diveSelected === (this.diveCompatibilityReason === undefined) && this.diveReady === Boolean(probe.binary)) return probe;
    return this.reconcileDive();
  }

  private reconcileDive() {
    return this.runNotifiedMutation(async () => {
      const runtime = await this.inspectRuntime();
      await this.publishDive(runtime);
      const summary: ReloadSummary = { added: [], removed: [], errors: [] };
      const delivery = this.onDidReloadEmitter.fireAsyncConcurrent({ ...summary, affected: diveAffected([diveRelease.id]) }, NO_ABORT);
      return { result: runtime, notification: { summary, delivery } };
    }, [diveRelease.id]);
  }

  private async loadOnce(): Promise<void> {
    try {
      await this.manager.load();
      await this.projectDive();
      this.snapshotLoaded = true;
      this.loadError = undefined;
    } catch (error) {
      this.loadError = error instanceof Error ? error : new Error(String(error));
    }
  }

  private enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
    this.pendingMutations += 1;
    const result = this.mutationQueue.then(operation).finally(() => {
      this.pendingMutations -= 1;
    });
    this.mutationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private assertLoaded(): void {
    if (this.loadError === undefined) return;
    throw new Error2(
      PluginErrors.codes.PLUGIN_LOAD_FAILED,
      `Plugin state failed to load: ${this.loadError.message}. ` +
        `Fix the file at ${this.homeDir}/plugins/installed.json and run /plugins reload.`,
      { cause: this.loadError, details: { kimiHomeDir: this.homeDir } },
    );
  }

  private async managedKimiCodeEnvForPlugins(): Promise<Record<string, string>> {
    await this.providers.ready;
    const provider = this.providers.get(KIMI_CODE_PROVIDER_NAME);
    const envBaseUrl = this.envBaseUrl;
    const envOAuthHost = this.envOAuthHost;
    const hasEnvOverride = envBaseUrl !== undefined || envOAuthHost !== undefined;
    const baseUrl = envBaseUrl !== undefined ? envBaseUrl.replace(/\/+$/, '') : provider?.baseUrl;
    const oauthHost = hasEnvOverride ? envOAuthHost : provider?.oauth?.oauthHost;
    const env: Record<string, string> = {};
    if (baseUrl !== undefined) env[KIKI_CODE_BASE_URL_ENV] = baseUrl;
    if (oauthHost !== undefined) env[KIKI_CODE_OAUTH_HOST_ENV] = oauthHost;
    return env;
  }
}

function parseTargetModelList(value: string): readonly string[] {
  return value
    .split(/[\n,;]+/u)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function applyProjectionOutcome(
  target: MutableRequestProjectionMetrics,
  input: {
    readonly matched: boolean;
    readonly projectedBatches: number;
    readonly projectedMessages: number;
  },
): void {
  target.evaluatedRequests += 1;
  if (input.matched) {
    target.matchedRequests += 1;
  } else {
    target.passthroughRequests += 1;
  }
  if (input.projectedBatches > 0 && input.projectedMessages > 0) {
    target.projectedRequests += 1;
    target.projectedBatches += input.projectedBatches;
    target.projectedMessages += input.projectedMessages;
  }
}

function withManagedKimiPluginEnv(
  pluginServers: Record<string, McpServerConfig>,
  managedEnv: Record<string, string>,
): Record<string, McpServerConfig> {
  if (Object.keys(managedEnv).length === 0) return pluginServers;
  const out: Record<string, McpServerConfig> = {};
  for (const [name, server] of Object.entries(pluginServers)) {
    out[name] =
      server.transport === 'stdio' ? { ...server, env: { ...server.env, ...managedEnv } } : server;
  }
  return out;
}

function withManagedKimiPluginEnvOnEntries(
  entries: readonly PluginMcpServerEntry[],
  managedEnv: Record<string, string>,
): readonly PluginMcpServerEntry[] {
  if (Object.keys(managedEnv).length === 0) return entries;
  return entries.map((entry) =>
    entry.config.transport === 'stdio'
      ? { ...entry, config: { ...entry.config, env: { ...entry.config.env, ...managedEnv } } }
      : entry,
  );
}

registerScopedService(
  LifecycleScope.App,
  IPluginService,
  PluginService,
  ScopeActivation.OnScopeCreated,
  'plugin',
);
