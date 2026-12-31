import path from 'node:path';
import { diveAffected, diveDestination, diveRelease, diveTarget, installDiveBundle, isManagedDive } from './divePreset';
import { COMPUTER_CONFIG_SECTION, type ComputerConfig } from '#/app/computer/configSection';
import { computerToolDescription } from '#/mcpCore/computer';
import { createHash } from 'node:crypto';
import {
  decodeLlmBinding, type PluginLlmBinding,
  asrTranscribeInputSchema, asrTranscribeResultSchema, harnessAccountListInputSchema, harnessAccountPrepareInputSchema, pluginGuiSlotDeclarationSchema, pluginHttpRouteDeclarationSchema, pluginWsTopicDeclarationSchema,
  type AsrProviderDefinition, type AsrProviderRegistration, type AsrTranscribeInput, type AsrTranscribeResult,
  type HarnessAccount, type HarnessAccountConnection, type HarnessAccountPrepareInput,
  type MediaConnection, type MediaProviderDefinition, type PluginGuiSlotContribution, type PluginHttpRouteDescriptor, type PluginMediaApi, type PluginMessagesApi, type PluginWsTopicDescriptor,
} from '@kiki/protocol';
import { satisfies, valid } from 'semver';
import type { PluginImAdapterRegistration, PluginImAdapterSink } from './imAdapter';
export type { PluginImAdapterRegistration, PluginImAdapterSink, PluginImConnection } from './imAdapter';
import { IProviderService } from '#/kosong/provider/provider';
import { IModelCatalog } from '#/kosong/model/catalog';
import { pluginModelCatalog } from './pluginModelCatalog';
import { IOAuthService } from '#/app/auth/auth';
import { oauthRequestAuth } from '#/kosong/model/modelOAuth';
import { resolveConfiguredModelBaseUrl } from '#/kosong/model/modelAuth';
import { mergeProviderRequestAuth, finalizeProviderRequestHeaders } from '#/kosong/provider/bases/request-auth';
import type { ProviderRequestAuth } from '#/kosong/contract/provider';
import { getProviderDefinition } from '#/kosong/provider/providerDefinition';
import { IRequestIdentityCatalog } from '#/app/requestIdentity/requestIdentityCatalog';
import { IConfigService } from '#/app/config/config';
import { IFlagService } from '#/app/flag/flag';
import { ICordisRuntimeService, IPluginIsolationPoolService, type IsolatedPluginInvocation, type IsolatedPluginResult } from '#/app/cordisRuntime/cordisRuntime';
import { IPluginExtensionPortRegistry, type ExtensionSlotId, type PromptSectionContribution, type PluginHttpRouteHandlerContext, type PluginHttpRouteResult } from './extensionSlots';
import { pluginAppLifecycleFlag } from './flag';
import { REQUEST_IDENTITY_SECTION } from '#/app/kosongConfig/configSection';
import { defaultOAuthRequestIdentity, type RequestIdentityPolicy } from '#/kosong/requestIdentity/requestIdentityPolicy';
import { projectRequestIdentity } from '#/kosong/requestIdentity/requestIdentityProjector';
import { IProtocolAdapterRegistry, ProtocolSchema } from '#/kosong/protocol/protocol';

import { createDecorator, ref, type LiveRef } from '#/_base/di/instantiation';
import { abortable } from '#/_base/utils/abort';
import { ILogService } from '#/_base/log/log';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { DisposableStore, type IDisposable, type ISyncDisposable, toDisposable } from '#/_base/di/lifecycle';
import { Service } from '#/_base/di/service';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { LifecycleScope } from '#/app/scopes';
import { IEventService } from '#/app/event/event';
import { ISessionIndex } from '#/app/sessionIndex/sessionIndex';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { Error2, PluginErrors } from '#/errors';
import type { ExecutableToolResult, ToolUpdate } from '#/tool/toolContract';
import type { ISessionMediaStore } from '#/agent/media/sessionMediaStore';

import { PluginHost, type PluginContributionInvalidationEvent } from './host';
import { IPluginLlmDirectoryService, type NativePluginLlmProviderDescription } from './pluginLlmDirectory';
import { ModelCatalogChanged } from '#/app/kosongConfig/discovery';
import type { PluginPanelStream } from './panelStream';
import { parsePositiveIntEnv } from '#/_base/utils/env';
import { PanelAccess, type PanelInvocation } from './panelAccess';
export type { PluginPanelStream } from './panelStream';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { IPluginUsageService } from '#/app/pluginUsage/pluginUsage';
import { observePluginActivity } from './pluginActivity';
import { builtinHistory, builtinHistoryEntry } from '#/app/pluginImport/builtinHistory';
import { IPluginService } from './plugin';
import { PluginChanged } from './pluginEvents';
import { IPluginSettingsService } from './pluginSettingsService';
import { IHostProcessService } from '#/os/interface/hostProcess';
import { ManagedProcesses } from './managedProcesses';
import { normalizePluginRouteSubpath, type PluginTool } from './contributions';
import type { PluginInfo } from './types';
import { sourceSchema, sourceValues, sourceActive, sourceDefaults, scriptSources, scriptDefinition, scriptEnvironmentKey, type MediaSettingValues } from './mediaSourceSettings';
import type { PluginImBridge } from './pluginImBridge';
export {
  parsePluginImRequest, pluginImCaller, pluginImReceipt, sanitizePluginImCapabilities, sanitizePluginImReceipt, sanitizePluginImRoutes,
  PLUGIN_IM_DIGEST_MAX_UTF8_BYTES,
  type PluginImBridge, type PluginImCaller, type PluginImCapabilities, type PluginImErrorKind, type PluginImRoute, type PluginImSendReceipt, type PluginImSendRequest, type PluginImSendStatus,
} from './pluginImBridge';

export interface PluginToolRegistration {
  readonly managedComputer?: boolean;
  readonly pluginId: string;
  readonly definition: PluginTool;
}

export interface PluginMediaProviderRegistration {
  readonly provider: string;
  readonly definition: MediaProviderDefinition;
  readonly source: string;
  readonly version?: string;
  readonly configuration: string;
  readonly aliases?: readonly string[];
}

export interface PluginMediaCallContext {
  readonly jobId: string;
  readonly stagingDir: string;
  readonly onProgress?: (update: ToolUpdate) => void;
  readonly model?: string;
  readonly owner?: import('#/app/pluginMedia/pluginMedia').MediaJobOwner;
}

export interface PluginExecutionScope {
  readonly chatId?: string;
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly cancelTurn?: (reason: Error) => void;
  readonly workspaceRoot?: string;
  readonly approvedPaths?: readonly string[];
  readonly imageIn?: boolean;
  readonly workspaceId?: string;
  readonly media?: PluginMediaApi;
  readonly messages?: PluginMessagesApi;
  readonly models?: import('@kiki/protocol').PluginModelsApi;
  readonly attachmentStore?: ISessionMediaStore;
}

export interface PluginHarnessAccountSource {
  readonly id: string;
  readonly label: string;
  readonly engineIds: readonly string[];
}

export interface PluginHarnessQuotaSource {
  readonly id: string;
  readonly label: string;
  readonly engineIds: readonly string[];
  readonly minRefreshIntervalMs: number;
  readonly actions?: readonly import('@kiki/protocol').HarnessQuotaActionDeclaration[];
}

export interface PluginHarnessAccountLease {
  readonly connection: HarnessAccountConnection;
  release(): Promise<void>;
}

export interface IPluginHostService {
  readonly _serviceBrand: undefined;
  readonly ready: Promise<void>;
  stopAll(): Promise<void>;
  list(): Promise<readonly PluginToolRegistration[]>;
  listMediaProviders(): Promise<readonly PluginMediaProviderRegistration[]>;
  listAsrProviders(): Promise<readonly AsrProviderRegistration[]>;
  transcribeAudio(providerRef: string, input: AsrTranscribeInput, signal: AbortSignal): Promise<AsrTranscribeResult>;
  listHarnessAccountSources(): Promise<readonly PluginHarnessAccountSource[]>;
  listHarnessQuotaSources(): Promise<readonly PluginHarnessQuotaSource[]>;
  readHarnessQuota(source: string, signal: AbortSignal): Promise<readonly import('@kiki/protocol').HarnessQuotaReading[]>;
  performHarnessQuotaAction?(
    source: string,
    action: import('@kiki/protocol').HarnessQuotaActionId,
    accountId: string | undefined,
    signal: AbortSignal,
  ): Promise<import('@kiki/protocol').HarnessQuotaActionResponse>;
  cachedHarnessQuota(): Promise<{ readonly sources: readonly import('@kiki/protocol').PluginHarnessQuotaSnapshot[] }>;
  attachQuotaCache(reader: () => Promise<{ readonly sources: readonly import('@kiki/protocol').PluginHarnessQuotaSnapshot[] }>): void;
  listHarnessAccounts(source: string, engineId: string, signal: AbortSignal): Promise<readonly HarnessAccount[]>;
  prepareHarnessAccount(source: string, input: HarnessAccountPrepareInput, signal: AbortSignal): Promise<PluginHarnessAccountLease>;
  requestMediaProvider(provider: string, action: 'describe' | 'submit' | 'poll' | 'cancel' | 'voices', input: unknown, signal: AbortSignal, context: PluginMediaCallContext, expected?: PluginMediaProviderRegistration): Promise<unknown>;
  execute(pluginId: string, tool: string, args: unknown, signal: AbortSignal, onProgress?: (update: ToolUpdate) => void, scope?: PluginExecutionScope, expectedDefinition?: PluginTool): Promise<ExecutableToolResult>;
  installPrerequisite(pluginId: string, prerequisiteId: string, consent: boolean): Promise<string>;
  readonly panelAccess: PanelAccess;
  requestPanel(pluginId: string, panelId: string, action: string, args: unknown, signal?: AbortSignal, context?: PanelInvocation): Promise<unknown>;
  openPanelStream(pluginId: string, panelId: string, stream: string, args: unknown, context: PanelInvocation): Promise<PluginPanelStream>;
  requestSource(pluginId: string, sourceId: string, action: 'discover' | 'probe' | 'parse', args: unknown, signal: AbortSignal): Promise<unknown>;
  running(pluginId: string): boolean;
  navigation(): { readonly id: number; readonly pluginId: string; readonly sessionId: string; readonly at: number } | undefined;
  attachOutboundIm(bridge: PluginImBridge | undefined): void;
  attachImAdapters(sink: PluginImAdapterSink): Promise<void>;
  invokeSlot?<TPayload, TResult>(invocation: Omit<IsolatedPluginInvocation<TPayload>, 'generation'>): Promise<IsolatedPluginResult<TResult>>;
}

export const IPluginHostService = createDecorator<IPluginHostService>('pluginHostService');

export class PluginHostService extends Service implements IPluginHostService {
  declare readonly _serviceBrand: undefined;
  readonly panelAccess = new PanelAccess({
    maxTickets: parsePositiveIntEnv(process.env['KIKI_PANEL_MAX_TICKETS']),
    ticketTtlMs: parsePositiveIntEnv(process.env['KIKI_PANEL_TICKET_TTL_MS']),
    pendingChange: id => this.globalGate ?? this.gates.get(id),
  });
  private readonly hosts = new Map<string, PluginHost>();
  private readonly hostSignatures = new Map<string, string>();
  private readonly slotRegistrations = new Map<string, { readonly signature: string; readonly registration: Promise<{ readonly generation: number; dispose(): Promise<void> }> }>();
  private slotGeneration = 0;
  private readonly active = new Map<string, Set<Promise<unknown>>>();
  private readonly gates = new Map<string, Promise<void>>();
  private globalGate: Promise<void> | undefined;
  readonly ready: Promise<void>;
  private closing = false;
  private shutdown: Promise<void> | undefined;
  private readonly ownSettingsWrites = new Set<string>();
  private readonly bindingWrites = new Set<string>();
  private readonly managed = new Map<string, ManagedProcesses>();
  private readonly nativePlugins = new Map<string, readonly string[]>();
  private readonly llmLifetimes = new Map<string, AbortController>();
  private readonly prerequisiteInstalls = new Map<string, Promise<string>>();
  private readonly residentWork = new Set<Promise<void>>();
  private readonly residentLifecycle = new Set<Promise<void>>();
  private readonly residentChains = new Map<string, Promise<void>>();
  private navigationRequest?: { readonly id: number; readonly pluginId: string; readonly sessionId: string; readonly at: number };
  private nextNavigationId = 0;
  private outboundIm: PluginImBridge | undefined;
  private imAdaptersSink?: PluginImAdapterSink;
  private readonly knownDependencies = new Map<string, readonly string[]>();
  private readonly extensionRegistrations = new Map<string, DisposableStore>();
  private readonly extensionGenerations = new Map<string, number>();
  private readonly llmPluginGenerations = new Map<string, number>();
  private readonly llmActiveControllers = new Map<string, Set<AbortController>>();
  private readonly extensionDiscoveries = new Set<Promise<void>>();
  private readonly dynamicE12Cache = new Map<string, { readonly signature: string; readonly payload: Record<string, unknown> | null }>();
  private readonly e5TimeoutCooldowns = new Map<string, { readonly extensionGeneration: number; readonly slotSignature: string | undefined; readonly until: number; probing: boolean }>();
  private activeE12Probes = 0;
  private readonly waitingE12Probes: Array<() => void> = [];

  attachOutboundIm(bridge: PluginImBridge | undefined): void {
    this.outboundIm = bridge;
  }

  async attachImAdapters(sink: PluginImAdapterSink): Promise<void> {
    this.imAdaptersSink = sink;
    await this.reconcileImAdapters();
  }

  private async checkDependencies(info: PluginInfo, visiting = new Set<string>()): Promise<void> {
    this.knownDependencies.set(info.id, Object.keys(info.manifest?.kiki?.dependencies ?? {}));
    if (visiting.has(info.id)) throw new Error(`Plugin dependency cycle: ${info.id}`);
    visiting.add(info.id);
    for (const [id, range] of Object.entries(info.manifest?.kiki?.dependencies ?? {})) {
      const dependency = await this.plugins.getPluginInfo({ id }).catch((error) => {
        this.logger?.current?.warn('plugin dependency lookup failed', { pluginId: info.id, dependencyId: id, error });
        return undefined;
      });
      if (dependency === undefined || !dependency.enabled || dependency.state !== 'ok') throw new Error(`Plugin ${info.id} requires enabled plugin ${id} ${range}`);
      if (dependency.version === undefined || valid(dependency.version) === null || !satisfies(dependency.version, range)) throw new Error(`Plugin ${info.id} requires ${id} ${range}; installed version is ${dependency.version ?? 'unknown'}`);
      await this.checkDependencies(dependency, visiting);
    }
    visiting.delete(info.id);
  }

  private async reconcileImAdapters(): Promise<void> {
    const sink = this.imAdaptersSink;
    if (sink === undefined || this.closing) return;
    const installed = await this.plugins.listPlugins();
    const registrations: PluginImAdapterRegistration[] = [];
    for (const summary of installed.filter((item) => item.enabled && item.state === 'ok')) {
      const info = await this.plugins.getPluginInfo({ id: summary.id }).catch((error) => {
        this.logger?.current?.warn('plugin info lookup failed during IM adapter reconciliation', { pluginId: summary.id, error });
        return undefined;
      });
      if (!info?.enabled || info.state !== 'ok' || !info.manifest?.kiki?.imAdapters?.length) continue;
      try {
        await this.checkDependencies(info);
      } catch (error) {
        this.logger?.current?.warn('plugin dependency check failed during IM adapter reconciliation', { pluginId: info.id, error });
        continue;
      }
      let settings: Record<string, string | number | boolean>;
      try {
        settings = await this.settings.forExecution(info.id);
      } catch (error) {
        this.logger?.current?.warn('plugin IM adapter settings load failed', {
          pluginId: info.id,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      for (const definition of info.manifest.kiki.imAdapters) {
        const providerKind = `plugin:${info.id}/${definition.id}` as const;
        registrations.push({ pluginId: info.id, definition, providerKind, instanceId: providerKind,
          revision: JSON.stringify([info.version, info.root, definition, settings]),
          connect: (listener, offset) => {
            if (this.closing) return Promise.reject(new Error('Plugin Host is shutting down'));
            return this.getHost(info).connectImAdapter(definition.id, settings, providerKind, listener, offset);
          },
        });
      }
    }
    await sink.replace(registrations);
  }

  private affectedPlugins(ids?: readonly string[]): readonly string[] | undefined {
    if (ids === undefined) return undefined;
    const affected = new Set(ids);
    for (let changed = true; changed;) {
      changed = false;
      for (const [id, dependencies] of this.knownDependencies) if (!affected.has(id) && dependencies.some((dependency) => affected.has(dependency))) { affected.add(id); changed = true; }
    }
    return [...affected];
  }

  constructor(
    @IPluginService private readonly plugins: IPluginService,
    @IPluginSettingsService private readonly settings: IPluginSettingsService,
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @IModelCatalog private readonly modelCatalog: IModelCatalog,
    @IProviderService private readonly connections?: IProviderService,
    @IOAuthService private readonly oauth?: IOAuthService,
    @IRequestIdentityCatalog private readonly identityCatalog?: IRequestIdentityCatalog,
    @IConfigService private readonly configService?: IConfigService,
    @IFlagService private readonly flags?: IFlagService,
    @ISessionManager private readonly sessions?: ISessionManager,
    @IPluginUsageService private readonly usage?: IPluginUsageService,
    @ref(ILogService) private readonly logger?: LiveRef<ILogService>,
    @ref(IPluginIsolationPoolService) private readonly isolates?: LiveRef<IPluginIsolationPoolService>,
    @ref(ICordisRuntimeService) private readonly cordis?: LiveRef<ICordisRuntimeService>,
    @ref(IProtocolAdapterRegistry) private readonly protocolAdapters?: LiveRef<IProtocolAdapterRegistry>,
    @ref(IPluginExtensionPortRegistry) private readonly extensionPorts?: LiveRef<IPluginExtensionPortRegistry>,
    @ref(ISessionIndex) private readonly sessionIndex?: LiveRef<ISessionIndex>,
    @ref(IEventService) private readonly eventService?: LiveRef<IEventService>,
    @ref(IPluginLlmDirectoryService) private readonly llmDirectory?: LiveRef<IPluginLlmDirectoryService>,
    @ref(IHostProcessService) private readonly hostProcesses?: LiveRef<IHostProcessService>,
  ) {
    super();
    if (settings.bindNativeUpdates) this._register(settings.bindNativeUpdates((id, candidate, persist) =>
      this.updateNativeBinding(id, candidate, persist)));
    if (this.sessions?.onWillCloseSession) this._register(this.sessions.onWillCloseSession(({ sessionId }) => {
      this.panelAccess.revoke(target => target.sessionId === sessionId, 'Panel session closed');
    }));
    if (usage !== undefined) this._register(usage.onDidChange((event) => {
      for (const pluginId of diveAffected([event.pluginId])!) {
        event.waitUntil(this.panelAccess.revokeUsage({ ...event, pluginId }, usage));
      }
      event.waitUntil((async () => {
        try {
          if (!await usage.allows(event.workspaceId, event.pluginId, event.sessionId)) return;
          const info = await this.plugins.getPluginInfo({ id: event.pluginId });
          if (info.manifest?.kiki?.activation !== 'app') return;
          await this.runRequest(event.pluginId, async () => undefined);
        } catch (error) {
          this.logger?.current?.warn('plugin resident usage activation failed', {
            pluginId: event.pluginId,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
      })());
    }));
    if (this.llmDirectory !== undefined) {
      let directorySub: ISyncDisposable | undefined;
      const bindDirectoryEvents = () => {
        directorySub?.dispose();
        directorySub = this.llmDirectory?.current?.onDidChange(() => {
          this.eventService?.current?.publish(new ModelCatalogChanged({
            payload: { changed: [], unchanged: [], failed: [] },
          }));
        });
      };
      bindDirectoryEvents();
      this._register(this.llmDirectory.onDidChange(bindDirectoryEvents));
      this._register(toDisposable(() => { directorySub?.dispose(); directorySub = undefined; }));
    }
    if (this.extensionPorts !== undefined) {
      this._register(this.extensionPorts.onDidChange((registry) => {
        if (registry === undefined) {
          this.withdrawExtensionPorts();
          return;
        }
        if (this.closing) return;
        void this.reconcileExtensionPorts().catch((error: unknown) => {
          this.logger?.current?.warn('plugin extension port reconciliation failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }));
    }
    this._register(this.plugins.onWillChange((event) => {
      const gatedIds = new Set(this.affectedPlugins(event.affected) ?? []);
      if (event.affected === undefined) this.globalGate = event.finished;
      else for (const id of gatedIds) this.gates.set(id, event.finished);
      this.revokePanels(event.affected);
      const retiredResidents = new Set<string>();
      let reloaded = false;
      const reloadedSubscription = this.plugins.onDidReload(() => { reloaded = true; });
      void event.finished.then(() => {
        reloadedSubscription.dispose();
        if (this.globalGate === event.finished) this.globalGate = undefined;
        for (const id of gatedIds) {
          if (this.gates.get(id) === event.finished) this.gates.delete(id);
        }
        if (reloaded || this.closing) return;
        const affected = this.affectedPlugins(event.affected);
        void Promise.all([
          this.reconcileLlmProviders(affected),
          this.reconcileExtensionPorts(affected),
          this.reconcileResidents(affected, false, retiredResidents),
        ]).catch((error: unknown) => {
          this.logger?.current?.warn('plugin resident restore failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      });
      event.waitUntil((async () => {
        await Promise.allSettled(this.residentLifecycle);
        const affected = this.affectedPlugins(event.affected);
        if (affected !== undefined) {
          for (const id of affected) {
            const key = id.toLowerCase();
            gatedIds.add(key);
            this.gates.set(key, event.finished);
          }
        }
        this.withdrawExtensionPorts(affected);
        this.withdrawLlmProviders(affected);
        const ids = affected ?? [...new Set([...this.hosts.keys(), ...this.active.keys(), ...this.slotRegistrations.keys(), ...this.extensionGenerations.keys(), ...this.llmPluginGenerations.keys()])];
        for (const id of ids) {
          this.dynamicE12Cache.delete(id.toLowerCase());
          this.e5TimeoutCooldowns.delete(id.toLowerCase());
        }
        const failures = new Set<unknown>();
        const recordFailure = (error: unknown) => { failures.add(error); };
        await Promise.all(ids.map(async (id) => {
          await this.withdrawSlot(id).catch(recordFailure);
          await this.isolates?.current?.terminatePlugin(id, 'Plugin changing');
        }));
        await Promise.allSettled(this.extensionDiscoveries);
        await Promise.all(ids.map((id) => Promise.allSettled(this.active.get(id) ?? new Set<Promise<unknown>>())));
        const preserved = affected === undefined
          ? new Set([...this.hosts].filter(([, host]) => host.running && host.hasActiveLeases).map(([id]) => id))
          : new Set<string>();
        if (affected !== undefined || preserved.size === 0) {
          await this.imAdaptersSink?.withdraw(affected);
        } else {
          const withdrawIds = ids.filter((id) => !preserved.has(id));
          if (withdrawIds.length > 0) await this.imAdaptersSink?.withdraw(withdrawIds);
        }
        await Promise.all(ids.map(async (id) => {
          if (preserved.has(id)) return;
          const host = this.hosts.get(id);
          if (host !== undefined && host.running && host.activeSettings !== undefined) retiredResidents.add(id);
          this.hosts.delete(id);
          this.hostSignatures.delete(id);
          await host?.stopAndWait().catch(recordFailure);
          await this.managed.get(id)?.stopAll().then(() => this.managed.delete(id), recordFailure);
        }));
        for (const error of failures) event.reportFailure?.(error);
      })().catch((error: unknown) => {
        event.reportFailure?.(error);
      }));
    }));
    this._register(this.plugins.onDidReload((event) => {
      this.revokePanels(event.affected);
      event.waitUntil((async () => {
        try {
          await this.reconcilePreservedHosts();
        } catch (error) {
          this.logger?.current?.warn('plugin preserved host reconciliation failed after reload', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        const affected = this.affectedPlugins(event.affected);
        try {
          await this.reconcileLlmProviders(affected);
        } catch (error) {
          this.logger?.current?.warn('plugin LLM provider reconciliation failed after reload', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        try {
          await this.reconcileExtensionPorts(affected);
        } catch (error) {
          this.logger?.current?.warn('plugin extension port reconciliation failed after reload', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        try {
          await this.reconcileResidents(affected, false, undefined, true);
        } catch (error) {
          this.logger?.current?.warn('plugin resident activation failed after reload', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        try {
          await this.reconcileImAdapters();
        } catch (error) {
          this.logger?.current?.warn('plugin IM adapter reconciliation failed after reload', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })());
    }));
    if (this.configService !== undefined) this._register(this.configService.onDidSectionChange((event) => {
      if (this.closing) return;
      if (event.domain === 'providers') {
        const changed = [...this.nativePlugins].filter(([, providers]) => providers.some((id) =>
          Object.hasOwn(event.value ?? {}, id) !== Object.hasOwn(event.previousValue ?? {}, id))).map(([id]) => id);
        if (changed.length > 0) {
          this.withdrawLlmProviders(changed);
          void this.reconcileLlmProviders(changed).catch(onUnexpectedError);
        }
      }
      if (event.domain !== 'pluginSettings') return;
      const current = event.value as Record<string, unknown> | undefined;
      const previous = event.previousValue as Record<string, unknown> | undefined;
      const changed = [...new Set([...Object.keys(current ?? {}), ...Object.keys(previous ?? {})])]
        .filter((id) => JSON.stringify(current?.[id]) !== JSON.stringify(previous?.[id]));
      const ids = changed.filter((id) => !this.ownSettingsWrites.has(id));
      const rebind = changed.filter((id) => !this.bindingWrites.has(id) && (this.nativePlugins.has(id) || ids.includes(id)));
      if (rebind.length > 0) {
        this.withdrawLlmProviders(rebind.filter((id) => this.nativePlugins.has(id)));
        void this.reconcileLlmProviders(rebind).catch(onUnexpectedError);
      }
      if (ids.length === 0) return;
      void Promise.allSettled([
        this.reconcileExtensionPorts(ids),
        this.reconcileResidents(ids, true),
      ]).then((results) => {
        for (const result of results) {
          if (result.status === 'rejected') {
            this.logger?.current?.warn('plugin resident settings reconciliation failed', {
              error: result.reason instanceof Error ? result.reason.message : String(result.reason),
            });
          }
        }
        return this.reconcileImAdapters();
      }).catch((error: unknown) => {
        this.logger?.current?.warn('plugin IM adapter settings reconciliation failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }));
    this.ready = Promise.resolve().then(() => Promise.allSettled([
      this.reconcileLlmProviders(),
      this.reconcileExtensionPorts(),
      this.reconcileResidents(),
    ]).then((results) => {
      for (const result of results) {
        if (result.status === 'rejected') {
          this.logger?.current?.warn('plugin initial resident activation failed', {
            error: result.reason instanceof Error ? result.reason.message : String(result.reason),
          });
        }
      }
    }));
    this._register(toDisposable(() => this.stopAll()));
  }

  private revokePanels(ids?: readonly string[]): void {
    const affected = this.affectedPlugins(ids);
    this.panelAccess.revoke(target => affected === undefined || affected.includes(target.pluginId), 'Plugin changed');
  }

  stopAll(): Promise<void> {
    this.closing = true;
    this.revokePanels();
    return this.shutdown ??= this.shutdownHosts();
  }

  private async shutdownHosts(): Promise<void> {
    this.withdrawExtensionPorts();
    this.withdrawLlmProviders();
    const failures = new Set<unknown>();
    const recordFailure = (error: unknown) => { failures.add(error); };
    await Promise.all([...this.slotRegistrations.keys()].map(id => this.withdrawSlot(id).catch(recordFailure)));
    await this.imAdaptersSink?.withdraw();
    await Promise.allSettled(this.residentWork);
    await Promise.allSettled(this.extensionDiscoveries);
    await Promise.allSettled([...this.active.values()].flatMap((requests) => [...requests]));
    const hosts = [...this.hosts.values()];
    this.hosts.clear();
    this.hostSignatures.clear();
    this.dynamicE12Cache.clear();
    this.e5TimeoutCooldowns.clear();
    await Promise.all(hosts.map((host) => host.stopAndWait().catch(recordFailure)));
    await Promise.all([...this.managed.values()].map((owner) => owner.stopAll().catch(recordFailure)));
    if (failures.size > 0) throw new AggregateError(failures, 'Plugin process cleanup failed');
  }

  private withdrawLlmProviders(affected?: readonly string[]): void {
    const directory = this.llmDirectory?.current;
    const ids = affected === undefined
      ? [...new Set([...this.llmPluginGenerations.keys(), ...this.llmActiveControllers.keys()])]
      : affected.map((id) => id.toLowerCase());
    for (const id of ids) {
      this.llmPluginGenerations.set(id, (this.llmPluginGenerations.get(id) ?? 0) + 1);
      this.llmLifetimes.get(id)?.abort();
      this.llmLifetimes.delete(id);
      const controllers = this.llmActiveControllers.get(id);
      if (controllers !== undefined) {
        this.llmActiveControllers.delete(id);
        for (const controller of controllers) controller.abort(new Error(`Plugin ${id} was withdrawn`));
      }
      directory?.withdrawPlugin(id);
    }
  }

  private trackLlmController(pluginKey: string, signal?: AbortSignal): { readonly controller: AbortController; readonly release: () => void } {
    const controller = new AbortController();
    let set = this.llmActiveControllers.get(pluginKey);
    if (set === undefined) {
      set = new Set();
      this.llmActiveControllers.set(pluginKey, set);
    }
    set.add(controller);
    const onAbort = () => controller.abort(signal?.reason);
    if (signal !== undefined) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    return {
      controller,
      release: () => {
        signal?.removeEventListener('abort', onAbort);
        const current = this.llmActiveControllers.get(pluginKey);
        current?.delete(controller);
        if (current?.size === 0) this.llmActiveControllers.delete(pluginKey);
      },
    };
  }

  private async updateNativeBinding(id: string, settings: Record<string, string | number | boolean>, persist: () => Promise<void>): Promise<void> {
    if (this.closing || this.globalGate || this.gates.has(id)) throw new Error('Plugin unavailable');
    const info = await this.plugins.getPluginInfo({ id });
    const prepared = new Map<string, NativePluginLlmProviderDescription>();
    const generation = this.llmPluginGenerations.get(id);
    const dataDir = path.join(this.bootstrap.homeDir, 'plugins', 'data', info.id);
    for (const definition of info.manifest?.kiki?.llmProviders ?? []) {
      if (definition.schemaVersion !== 2 || settings[definition.bindingSetting] === undefined) continue;
      if (!info.enabled || info.state !== 'ok') throw new Error('Plugin unavailable');
      const tracked = this.trackLlmController(id);
      try {
        const { description } = await this.getHost(info).describeLlmProvider(definition.id, settings, dataDir, tracked.controller.signal);
        if (!('target' in description) || description.readiness !== 'ready') throw new Error('Gateway not ready');
        prepared.set(definition.id, description);
      } catch {
        throw new Error(`Could not verify gateway binding for ${definition.id}`);
      } finally { tracked.release(); }
    }
    if (this.closing || this.globalGate || this.gates.has(id) || this.llmPluginGenerations.get(id) !== generation || this.bindingWrites.has(id)) {
      throw new Error('Plugin binding changed; retry');
    }
    this.bindingWrites.add(id);
    try {
      await persist();
      this.withdrawLlmProviders([id]);
      if (prepared.size === 0) await this.managed.get(id)?.stopAll();
      await this.reconcileLlmProviders([id], { descriptions: prepared, settings });
    } finally { this.bindingWrites.delete(id); }
  }

  private async reconcileLlmProviders(affected?: readonly string[], prepared?: {
    readonly descriptions: ReadonlyMap<string, NativePluginLlmProviderDescription>;
    readonly settings: Record<string, string | number | boolean>;
  }): Promise<void> {
    const directory = this.llmDirectory?.current;
    if (directory === undefined || this.closing) return;
    const before = new Map(this.llmPluginGenerations);
    const installed = await this.plugins.listPlugins();
    if (this.llmDirectory?.current !== directory || this.closing) return;
    const targetFilter = affected === undefined ? undefined : new Set(affected.map((id) => id.toLowerCase()));
    const installedById = new Map(installed.map((item) => [item.id.toLowerCase(), item]));
    const existingIds = directory.listProviders().map((entry) => entry.pluginId.toLowerCase())
      .concat(directory.listQuotaSources().map((entry) => entry.pluginId.toLowerCase()));
    const candidateIds = targetFilter !== undefined
      ? [...targetFilter]
      : [...new Set([...installedById.keys(), ...existingIds])];
    const infos = await Promise.all(candidateIds.map(async (id) => {
      const summary = installedById.get(id);
      if (summary === undefined || !summary.enabled || summary.state !== 'ok') return { id, info: undefined };
      const info = await this.plugins.getPluginInfo({ id: summary.id }).catch(() => undefined);
      if (info === undefined || !info.enabled || info.state !== 'ok') return { id, info: undefined };
      try {
        await this.checkDependencies(info);
        const settings = info.manifest?.kiki?.llmProviders?.some((item) => item.schemaVersion === 2)
          ? await this.settings.forExecution(info.id) : undefined;
        return { id, info, settings };
      } catch {
        return { id, info: undefined };
      }
    }));
    if (this.llmDirectory?.current !== directory || this.closing) return;

    const describeTasks: Array<() => Promise<void>> = [];
    for (const { id, info, settings: snapshot } of infos) {
      if (before.get(id) !== this.llmPluginGenerations.get(id)) continue;
      const kiki = info?.manifest?.kiki;
      const bindings = new Map<string, PluginLlmBinding>();
      const nativeIds = kiki?.llmProviders?.filter((item) => item.schemaVersion === 2).map((item) => item.id) ?? [];
      if (nativeIds.length > 0) this.nativePlugins.set(id, nativeIds);
      else this.nativePlugins.delete(id);
      const llmDefs = (kiki?.llmProviders ?? []).filter((definition) => {
        if (definition.schemaVersion === 1) return true;
        const value = snapshot?.[definition.bindingSetting];
        if (value === undefined) return false;
        if (this.connections?.get(definition.id)) {
          this.logger?.current?.warn('Native plugin provider conflicts with configured provider', { providerId: definition.id });
          return false;
        }
        try { bindings.set(definition.id, decodeLlmBinding(value)); }
        catch { this.logger?.current?.warn('Invalid native gateway binding', { providerId: definition.id }); return false; }
        return true;
      });
      const quotaDefs = (kiki?.providerQuotaSources ?? []).filter((item) => !nativeIds.includes(item.providerId) || bindings.has(item.providerId));
      if (info === undefined || kiki?.entry === undefined || (llmDefs.length === 0 && quotaDefs.length === 0)) {
        this.withdrawLlmProviders([id]);
        continue;
      }
      const pluginKey = info.id.toLowerCase();
      const generation = (this.llmPluginGenerations.get(pluginKey) ?? 0) + 1;
      this.llmPluginGenerations.set(pluginKey, generation);
      const dataDir = path.join(this.bootstrap.homeDir, 'plugins', 'data', info.id);
      const lifetime = new AbortController();
      this.llmLifetimes.get(pluginKey)?.abort();
      this.llmLifetimes.set(pluginKey, lifetime);
      const llmProviders = llmDefs.map((definition) => ({
        definition,
        runtime: {
          lifetime: definition.schemaVersion === 2 ? lifetime.signal : undefined,
          localGateway: bindings.get(definition.id)?.baseUrl.startsWith('http:'),
          credential: () => {
            const binding = bindings.get(definition.id);
            return binding?.auth === 'anonymous' ? undefined : binding?.key;
          },
          describe: async (signal?: AbortSignal) => {
            const tracked = this.trackLlmController(pluginKey, signal);
            try {
              const settings = snapshot ?? await this.settings.forExecution(info.id);
              tracked.controller.signal.throwIfAborted();
              return await this.getHost(info).describeLlmProvider(definition.id, settings, dataDir, tracked.controller.signal);
            } finally {
              tracked.release();
            }
          },
          stream: (async function* (this: PluginHostService, request: import('@kiki/protocol').PluginLlmStreamRequest, signal?: AbortSignal) {
            const tracked = this.trackLlmController(pluginKey, signal);
            try {
              const settings = await this.settings.forExecution(info.id);
              tracked.controller.signal.throwIfAborted();
              yield* this.getHost(info).streamLlmProvider(definition.id, request, settings, dataDir, tracked.controller.signal);
            } finally {
              tracked.release();
            }
          }).bind(this),
          forceRefreshAuth: async (signal?: AbortSignal) => {
            const tracked = this.trackLlmController(pluginKey, signal);
            try {
              const settings = await this.settings.forExecution(info.id);
              tracked.controller.signal.throwIfAborted();
              return await this.getHost(info).forceRefreshLlmProviderAuth(definition.id, settings, dataDir, tracked.controller.signal);
            } finally {
              tracked.release();
            }
          },
        },
      }));
      const quotaSources = quotaDefs.map((definition) => ({
        definition,
        runtime: {
          listTargets: async (signal?: AbortSignal) => {
            const tracked = this.trackLlmController(pluginKey, signal);
            try {
              const settings = snapshot ?? await this.settings.forExecution(info.id);
              lifetime.signal.throwIfAborted();
              tracked.controller.signal.throwIfAborted();
              return await this.getHost(info).listProviderQuotaTargets(definition.id, settings, dataDir, tracked.controller.signal);
            } finally {
              tracked.release();
            }
          },
          read: async (targetId: string, signal?: AbortSignal) => {
            const tracked = this.trackLlmController(pluginKey, signal);
            try {
              const settings = snapshot ?? await this.settings.forExecution(info.id);
              lifetime.signal.throwIfAborted();
              tracked.controller.signal.throwIfAborted();
              return await this.getHost(info).readProviderQuota(definition.id, targetId, settings, dataDir, tracked.controller.signal);
            } finally {
              tracked.release();
            }
          },
        },
      }));
      const { acceptedProviders, rejectedProviders } = directory.publishPlugin({
        pluginId: info.id,
        generation,
        llmProviders,
        quotaSources,
      });
      for (const rejected of rejectedProviders) {
        this.logger?.current?.warn('plugin LLM provider rejected', {
          pluginId: info.id,
          providerId: rejected.id,
          reason: rejected.reason,
        });
      }
      for (const providerId of acceptedProviders) {
        const definition = llmDefs.find((item) => item.id === providerId);
        const verified = definition?.schemaVersion === 2 && prepared && snapshot?.[definition.bindingSetting] === prepared.settings[definition.bindingSetting]
          ? prepared.descriptions.get(providerId) : undefined;
        if (verified) {
          directory.commitProviderDescription(info.id, generation, providerId, verified, false);
          continue;
        }
        describeTasks.push(async () => {
          await directory.ensureProviderDescribed(providerId);
        });
      }
    }
    directory.markIndexReady();
    for (const task of describeTasks) {
      const work = task().catch((error: unknown) => {
        this.logger?.current?.warn('plugin LLM provider describe failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      this.extensionDiscoveries.add(work);
      void work.finally(() => {
        this.extensionDiscoveries.delete(work);
      });
    }
  }

  private handleContributionInvalidated(pluginId: string, event: PluginContributionInvalidationEvent): void {
    const directory = this.llmDirectory?.current;
    if (directory === undefined || this.closing) return;
    const pluginKey = pluginId.toLowerCase();
    if (event.kind === 'provider_quota') {
      directory.notifyQuotaChanged(pluginId);
      return;
    }
    const entry = directory.getProvider(event.id);
    if (entry === undefined || entry.pluginId.toLowerCase() !== pluginKey) return;
    const work = directory.ensureProviderDescribed(event.id, undefined, true).then(() => undefined);
    this.extensionDiscoveries.add(work);
    void work.finally(() => {
      this.extensionDiscoveries.delete(work);
    });
  }

  private withdrawExtensionPorts(affected?: readonly string[]): void {
    const ids = affected === undefined
      ? [...new Set([...this.extensionRegistrations.keys(), ...this.extensionGenerations.keys()])]
      : affected.map((id) => id.toLowerCase());
    for (const id of ids) {
      this.extensionGenerations.set(id, (this.extensionGenerations.get(id) ?? 0) + 1);
      this.e5TimeoutCooldowns.delete(id);
      const store = this.extensionRegistrations.get(id);
      this.extensionRegistrations.delete(id);
      store?.dispose()?.catch(onUnexpectedError);
    }
  }

  private async reconcileExtensionPorts(affected?: readonly string[]): Promise<void> {
    const registry = this.extensionPorts?.current;
    if (registry === undefined || this.closing) return;
    await this.configService?.ready;
    if (this.extensionPorts?.current !== registry || this.closing) return;
    const installed = await this.plugins.listPlugins();
    if (this.extensionPorts?.current !== registry || this.closing) return;
    const targetFilter = affected === undefined ? undefined : new Set(affected.map((id) => id.toLowerCase()));
    const installedById = new Map(installed.map((item) => [item.id.toLowerCase(), item]));
    const candidateIds = targetFilter !== undefined
      ? [...targetFilter]
      : [...new Set([...installedById.keys(), ...this.extensionRegistrations.keys()])];
    const infos = await Promise.all(candidateIds.map(async (id) => {
      const summary = installedById.get(id);
      if (summary === undefined || !summary.enabled || summary.state !== 'ok') return { id, info: undefined };
      const info = await this.plugins.getPluginInfo({ id: summary.id }).catch(() => undefined);
      if (info === undefined || !info.enabled || info.state !== 'ok') return { id, info: undefined };
      try {
        await this.checkDependencies(info);
        return { id, info };
      } catch {
        return { id, info: undefined };
      }
    }));
    if (this.extensionPorts?.current !== registry || this.closing) return;
    for (const { id, info } of infos) {
      const generation = (this.extensionGenerations.get(id) ?? 0) + 1;
      this.extensionGenerations.set(id, generation);
      this.e5TimeoutCooldowns.delete(id);
      const previous = this.extensionRegistrations.get(id);
      this.extensionRegistrations.delete(id);
      previous?.dispose()?.catch(onUnexpectedError);
      if (info === undefined) continue;
      const kiki = info.manifest?.kiki;
      if (kiki === undefined || kiki.tier === 'in-process') continue;
      const hasGuiSlots = (kiki.guiSlots?.length ?? 0) > 0;
      const hasManifestRoutes = (kiki.routes?.length ?? 0) > 0;
      const hasE12Slot = kiki.dynamicE12 !== false && kiki.slots?.includes('E12:server-gui-slots') === true && kiki.entry !== undefined;
      const hasE5Slot = (kiki.promptContext === true || kiki.slots?.includes('E5:prompt-context') === true) && kiki.entry !== undefined;
      if (!hasGuiSlots && !hasManifestRoutes && !hasE12Slot && !hasE5Slot) continue;

      const store = new DisposableStore();
      const guiSlotDisposables = new Map<string, IDisposable>();
      const synthesizedPanelSlotKeys = new Map<string, string>();
      const routeDisposables = new Map<string, IDisposable>();
      const wsTopicDisposables = new Map<string, IDisposable>();

      for (const slot of kiki.guiSlots ?? []) {
        const key = `${slot.slot}:${slot.id}`;
        const disposable = registry.registerGuiSlot(slot);
        store.add(disposable);
        guiSlotDisposables.set(key, disposable);
        if (slot.slot === 'sidebar-panel' && slot.id === `panel:${slot.panelId}`) {
          synthesizedPanelSlotKeys.set(`sidebar-panel:${slot.panelId}`, key);
        } else if (slot.slot === 'rail-item' && slot.panelId !== undefined && slot.id === `panel:${slot.panelId}`) {
          synthesizedPanelSlotKeys.set(`rail-item:${slot.panelId}`, key);
        }
      }

      for (const route of kiki.routes ?? []) {
        const key = `${route.method} ${route.subpath}`;
        const disposable = registry.registerHttpRoute(route, (ctx) => this.invokePluginHttpRoute(info.id, ctx));
        store.add(disposable);
        routeDisposables.set(key, disposable);
      }

      if (hasE5Slot) {
        store.add(registry.registerPromptSection({
          pluginId: info.id,
          sectionId: 'dynamic-context',
          requiresActiveTool: isManagedDive(info),
          order: 100,
          render: (context) => this.renderPluginPromptSection(info.id, context),
        }));
      }

      this.extensionRegistrations.set(id, store);

      if (hasE12Slot) {
        const controller = new AbortController();
        store.add(toDisposable(() => controller.abort()));
        const discovery = this.discoverDynamicE12Contributions({
          info,
          signal: controller.signal,
          generation,
          registry,
          store,
          guiSlotDisposables,
          synthesizedPanelSlotKeys,
          routeDisposables,
          wsTopicDisposables,
        });
        this.extensionDiscoveries.add(discovery);
        void discovery.finally(() => {
          this.extensionDiscoveries.delete(discovery);
        });
      }
    }
  }

  private async runBoundedE12Probe<T>(signal: AbortSignal, probe: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    if (this.activeE12Probes >= 2) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const index = this.waitingE12Probes.indexOf(enter);
          if (index >= 0) this.waitingE12Probes.splice(index, 1);
          signal.removeEventListener('abort', onAbort);
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        const enter = () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        this.waitingE12Probes.push(enter);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    } else {
      this.activeE12Probes += 1;
    }
    try {
      signal.throwIfAborted();
      return await probe();
    } finally {
      const next = this.waitingE12Probes.shift();
      if (next !== undefined) next();
      else this.activeE12Probes -= 1;
    }
  }

  private async discoverDynamicE12Contributions(input: {
    readonly info: PluginInfo;
    readonly signal: AbortSignal;
    readonly generation: number;
    readonly registry: IPluginExtensionPortRegistry;
    readonly store: DisposableStore;
    readonly guiSlotDisposables: Map<string, IDisposable>;
    readonly synthesizedPanelSlotKeys: Map<string, string>;
    readonly routeDisposables: Map<string, IDisposable>;
    readonly wsTopicDisposables: Map<string, IDisposable>;
  }): Promise<void> {
    const { info, generation, registry, store, guiSlotDisposables, synthesizedPanelSlotKeys, routeDisposables, wsTopicDisposables } = input;
    const id = info.id.toLowerCase();
    const settings = await this.settings.forExecution(info.id).catch(() => ({}));
    const signature = JSON.stringify([hostSignature(info), (info as { updatedAt?: unknown }).updatedAt ?? '', settings]);
    const cached = this.dynamicE12Cache.get(id);
    let payload: Record<string, unknown> | null;
    if (cached?.signature === signature) {
      payload = cached.payload;
    } else {
      let result: IsolatedPluginResult<unknown>;
      try {
        result = await this.runBoundedE12Probe(input.signal, () => this.invokeSlot({
          pluginId: info.id,
          slot: 'E12:server-gui-slots',
          payload: { kind: 'describe', action: 'describe' },
          signal: input.signal,
          timeoutMs: 10_000,
        }));
      } catch (error) {
        if (input.signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('Plugin did not register the requested slot')) {
          this.dynamicE12Cache.set(id, { signature, payload: null });
        } else {
          this.logger?.current?.warn('plugin E12 slot discovery failed', {
            pluginId: info.id,
            error: message,
          });
        }
        return;
      }
      payload = typeof result.value === 'object' && result.value !== null && !Array.isArray(result.value)
        ? (result.value as Record<string, unknown>)
        : null;
      this.dynamicE12Cache.set(id, { signature, payload });
    }
    if (this.closing || this.extensionPorts?.current !== registry || this.extensionGenerations.get(id) !== generation || this.extensionRegistrations.get(id) !== store) {
      return;
    }
    if (payload === null) return;
    const declaredPanels = info.manifest?.kiki?.panels ?? [];
    let changed = false;

    if (Array.isArray(payload['guiSlots'])) {
      for (const rawItem of payload['guiSlots']) {
        const parsed = pluginGuiSlotDeclarationSchema.safeParse(rawItem);
        if (!parsed.success) {
          this.logger?.current?.warn('plugin E12 dynamic GUI slot failed validation', {
            pluginId: info.id,
            error: parsed.error.message,
          });
          continue;
        }
        const slotDecl = parsed.data;
        if (slotDecl.pluginId !== undefined && slotDecl.pluginId.toLowerCase() !== id) continue;
        if ((slotDecl.slot === 'sidebar-panel' || slotDecl.slot === 'inspector-tab') && !declaredPanels.some((panel) => panel.id === slotDecl.panelId)) {
          this.logger?.current?.warn('plugin E12 dynamic panel slot references undeclared panel', {
            pluginId: info.id,
            panelId: slotDecl.panelId,
          });
          continue;
        }
        if (slotDecl.slot === 'rail-item' && slotDecl.panelId !== undefined && !declaredPanels.some((panel) => panel.id === slotDecl.panelId)) {
          this.logger?.current?.warn('plugin E12 dynamic panel slot references undeclared panel', {
            pluginId: info.id,
            panelId: slotDecl.panelId,
          });
          continue;
        }
        const contribution = { ...slotDecl, pluginId: info.id } as PluginGuiSlotContribution;
        if (contribution.slot === 'sidebar-panel' || (contribution.slot === 'rail-item' && contribution.panelId !== undefined)) {
          const synthMapKey = `${contribution.slot}:${contribution.panelId}`;
          const synthesizedKey = synthesizedPanelSlotKeys.get(synthMapKey);
          if (synthesizedKey !== undefined) {
            synthesizedPanelSlotKeys.delete(synthMapKey);
            const synthesizedDisposable = guiSlotDisposables.get(synthesizedKey);
            guiSlotDisposables.delete(synthesizedKey);
            synthesizedDisposable?.dispose()?.catch(onUnexpectedError);
          }
        }
        const key = `${contribution.slot}:${contribution.id}`;
        const existing = guiSlotDisposables.get(key);
        existing?.dispose()?.catch(onUnexpectedError);
        const disposable = registry.registerGuiSlot(contribution);
        store.add(disposable);
        guiSlotDisposables.set(key, disposable);
        changed = true;
      }
    }

    if (Array.isArray(payload['routes'])) {
      for (const rawRoute of payload['routes']) {
        const parsed = pluginHttpRouteDeclarationSchema.safeParse(rawRoute);
        if (!parsed.success) {
          this.logger?.current?.warn('plugin E12 dynamic HTTP route failed validation', {
            pluginId: info.id,
            error: parsed.error.message,
          });
          continue;
        }
        const routeDecl = parsed.data;
        if (routeDecl.pluginId !== undefined && routeDecl.pluginId.toLowerCase() !== id) continue;
        const normalizedSubpath = normalizePluginRouteSubpath(routeDecl.subpath);
        if (normalizedSubpath === undefined) {
          this.logger?.current?.warn('plugin E12 dynamic HTTP route uses invalid or reserved subpath', {
            pluginId: info.id,
            subpath: routeDecl.subpath,
          });
          continue;
        }
        const descriptor: PluginHttpRouteDescriptor = {
          ...routeDecl,
          pluginId: info.id,
          subpath: normalizedSubpath,
        };
        const key = `${descriptor.method} ${descriptor.subpath}`;
        const existing = routeDisposables.get(key);
        existing?.dispose()?.catch(onUnexpectedError);
        const disposable = registry.registerHttpRoute(descriptor, (ctx) => this.invokePluginHttpRoute(info.id, ctx));
        store.add(disposable);
        routeDisposables.set(key, disposable);
        changed = true;
      }
    }

    if (Array.isArray(payload['wsTopics'])) {
      for (const rawTopic of payload['wsTopics']) {
        const parsed = pluginWsTopicDeclarationSchema.safeParse(rawTopic);
        if (!parsed.success) continue;
        const topicDecl = parsed.data;
        if (topicDecl.pluginId !== undefined && topicDecl.pluginId.toLowerCase() !== id) continue;
        const descriptor: PluginWsTopicDescriptor = { ...topicDecl, pluginId: info.id };
        const existing = wsTopicDisposables.get(descriptor.topic);
        existing?.dispose()?.catch(onUnexpectedError);
        const disposable = registry.registerWsTopic(descriptor);
        store.add(disposable);
        wsTopicDisposables.set(descriptor.topic, disposable);
        changed = true;
      }
    }

    if (changed) {
      this.eventService?.current?.publish(new PluginChanged({ payload: {} }));
    }
  }

  private async resolvePluginSessionWorkspaceId(sessionId: string | undefined): Promise<string | undefined> {
    if (sessionId === undefined) return undefined;
    const live = this.sessions?.get(sessionId);
    if (live !== undefined) {
      try {
        const context = live.accessor.get(ISessionContext);
        if (context?.workspaceId !== undefined) return context.workspaceId;
      } catch {
      }
    }
    const indexed = await this.sessionIndex?.current?.get(sessionId).catch(() => undefined);
    return indexed?.workspaceId;
  }

  private async invokePluginHttpRoute(
    pluginId: string,
    ctx: PluginHttpRouteHandlerContext,
  ): Promise<PluginHttpRouteResult> {
    const workspaceId = ctx.workspaceId ?? await this.resolvePluginSessionWorkspaceId(ctx.sessionId);
    let result: IsolatedPluginResult<unknown>;
    try {
      result = await this.invokeSlot({
        pluginId,
        slot: 'E12:server-gui-slots',
        payload: {
          kind: 'http-route',
          action: 'http-route',
          method: ctx.method,
          subpath: ctx.subpath,
          query: ctx.query,
          headers: ctx.headers,
          body: ctx.body,
          scope: {
            spaceId: ctx.spaceId,
            sessionId: ctx.sessionId,
            workspaceId,
          },
        },
        timeoutMs: 15_000,
        signal: ctx.signal,
      });
    } catch (error) {
      return {
        status: 500,
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
    return normalizePluginHttpRouteResponse(result.value);
  }

  private async renderPluginPromptSection(
    pluginId: string,
    context: Parameters<PromptSectionContribution['render']>[0],
  ): Promise<string | undefined> {
    const workspaceId = context.workspaceId ?? await this.resolvePluginSessionWorkspaceId(context.sessionId);
    if (this.usage !== undefined) {
      const allowed = await this.usage.allows(workspaceId, pluginId, context.sessionId);
      if (!allowed) return '';
    }
    const runtime = this.cordis?.current;
    const gate = runtime === undefined
      ? undefined
      : runtime.admissionGateForAgent(context.sessionId, context.agentId)
        ?? runtime.admissionGateForSession(context.sessionId);
    if (gate?.revoked === true) return '';

    const cooldownKey = pluginId.toLowerCase();
    const extGeneration = this.extensionGenerations.get(cooldownKey) ?? 0;
    const currentSignature = this.slotRegistrations.get(cooldownKey)?.signature ?? this.slotRegistrations.get(pluginId)?.signature;
    const existingCooldown = this.e5TimeoutCooldowns.get(cooldownKey);
    if (existingCooldown !== undefined) {
      if (
        existingCooldown.extensionGeneration !== extGeneration ||
        (existingCooldown.slotSignature !== undefined && currentSignature !== undefined && existingCooldown.slotSignature !== currentSignature)
      ) {
        this.e5TimeoutCooldowns.delete(cooldownKey);
      } else if (Date.now() < existingCooldown.until || existingCooldown.probing) {
        return undefined;
      } else {
        existingCooldown.probing = true;
      }
    }

    const info = await this.plugins.getPluginInfo({ id: pluginId }).catch(() => undefined);
    if (info && isManagedDive(info)) {
      if (!info.enabled || info.state !== 'ok') return '';
      return computerToolDescription('dive_targets', 'Use dive_targets for device discovery. Load dive_observe, dive_act or dive_windows by exact plugin__kiki_dive__ name. Stop on human takeover; verify uncertain input before retrying.',
        this.configService?.get<ComputerConfig>(COMPUTER_CONFIG_SECTION)?.usagePreference);
    }
    const kikiExt = info?.manifest?.kiki;
    if (kikiExt !== undefined && kikiExt.tier !== 'worker-isolate' && kikiExt.tier !== 'in-process') {
      const existingHost = this.hosts.get(info!.id) ?? this.hosts.get(cooldownKey);
      if (kikiExt.activation === 'app') {
        if (existingHost === undefined || !existingHost.isReady || existingHost.isWarming || existingHost.activeSettings === undefined) {
          if (!existingHost?.running && !this.closing) {
            void this.reconcileResidents([info!.id]).catch(() => undefined);
          }
          return undefined;
        }
      } else if (existingHost !== undefined && existingHost.isWarming) {
        return undefined;
      }
    }

    let result: IsolatedPluginResult<unknown>;
    try {
      result = await this.invokeSlot({
        pluginId,
        slot: 'E5:prompt-context',
        sessionId: gate !== undefined ? context.sessionId : undefined,
        agentId: gate !== undefined && runtime?.admissionGateForAgent(context.sessionId, context.agentId) !== undefined
          ? context.agentId
          : undefined,
        payload: {
          kind: 'prompt-context',
          action: 'provide',
          sessionId: context.sessionId,
          agentId: context.agentId,
          workspaceId,
          workspaceRoot: context.workspaceRoot,
          profileName: context.profileName,
          modelAlias: context.modelAlias,
          ...(context.toolContext === undefined ? {} : { toolContext: context.toolContext }),
        },
        timeoutMs: 3_000,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isTimeout =
        (error !== null && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'timeout') ||
        (error instanceof Error && error.name === 'TimeoutError') ||
        /timed?\s*out/i.test(message);
      if (isTimeout && (this.extensionGenerations.get(cooldownKey) ?? 0) === extGeneration) {
        const latestSignature = this.slotRegistrations.get(cooldownKey)?.signature ?? this.slotRegistrations.get(pluginId)?.signature;
        this.e5TimeoutCooldowns.set(cooldownKey, {
          extensionGeneration: extGeneration,
          slotSignature: latestSignature,
          until: Date.now() + 30_000,
          probing: false,
        });
      } else if (existingCooldown !== undefined && this.e5TimeoutCooldowns.get(cooldownKey) === existingCooldown) {
        this.e5TimeoutCooldowns.delete(cooldownKey);
      }
      this.logger?.current?.warn('plugin E5 prompt context invocation failed', {
        pluginId,
        error: message,
      });
      return undefined;
    }
    if ((this.extensionGenerations.get(cooldownKey) ?? 0) === extGeneration) {
      this.e5TimeoutCooldowns.delete(cooldownKey);
    }
    return formatPluginPromptContextValue(result.value) ?? '';
  }

  private async reconcilePreservedHosts(): Promise<void> {
    if (this.closing || this.hosts.size === 0) return;
    const installed = new Map((await this.plugins.listPlugins()).map((item) => [item.id, item]));
    await Promise.all([...this.hosts.entries()].map(async ([id, host]) => {
      if (id === builtinHistory.id) return;
      const summary = installed.get(id);
      const info = summary !== undefined && summary.enabled && summary.state === 'ok'
        ? await this.plugins.getPluginInfo({ id }).catch(() => undefined)
        : undefined;
      if (info !== undefined && info.enabled && info.state === 'ok' &&
          this.hostSignatures.get(id) === hostSignature(info)) return;
      await this.imAdaptersSink?.withdraw([id]);
      if (this.hosts.get(id) === host) {
        this.hosts.delete(id);
        this.hostSignatures.delete(id);
        this.e5TimeoutCooldowns.delete(id.toLowerCase());
      }
      await host.stopAndWait();
    }));
  }

  private reconcileResidents(affected?: readonly string[], reconfigure = false, restoreIds?: ReadonlySet<string>, allowDuringChange = false): Promise<void> {
    const work = this.applyResidents(affected, reconfigure, restoreIds, allowDuringChange);
    this.residentWork.add(work);
    void work.then(() => this.residentWork.delete(work), () => this.residentWork.delete(work));
    return work;
  }

  private async applyResidents(affected?: readonly string[], reconfigure = false, restoreIds?: ReadonlySet<string>, allowDuringChange = false): Promise<void> {
    await this.configService?.ready;
    if (this.closing) return;
    const installed = await this.plugins.listPlugins();
    if (this.closing || this.flags?.enabled(pluginAppLifecycleFlag.id) !== true) return;
    const matched = installed.filter((plugin) => plugin.enabled && (plugin.globalEnabled || this.hosts.has(plugin.id) || restoreIds?.has(plugin.id) === true) &&
      plugin.state === 'ok' && (affected === undefined || affected.includes(plugin.id)));
    const prepared = (await Promise.all(matched.map(async (plugin) => {
      if (this.closing) return undefined;
      try {
        const info = await this.plugins.getPluginInfo({ id: plugin.id });
        if (!info.enabled || info.state !== 'ok' || info.manifest?.kiki?.activation !== 'app' || this.closing) return undefined;
        await this.checkDependencies(info);
        const settings = await this.settings.forExecution(info.id);
        return { info, settings };
      } catch (error) {
        this.logger?.current?.warn('plugin resident preparation failed', {
          pluginId: plugin.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      }
    }))).filter((item): item is { info: PluginInfo; settings: Record<string, string | number | boolean> } => item !== undefined);
    if (this.closing || prepared.length === 0) return;
    const lifecycle = this.activatePrepared(prepared, reconfigure, allowDuringChange);
    this.residentLifecycle.add(lifecycle);
    try { await lifecycle; }
    finally { this.residentLifecycle.delete(lifecycle); }
  }

  private async activatePrepared(prepared: readonly { readonly info: PluginInfo; readonly settings: Record<string, string | number | boolean> }[], reconfigure: boolean, allowDuringChange: boolean): Promise<void> {
    const results = await Promise.allSettled(prepared.map((item) => this.chainResident(item.info.id, async () => {
      if (this.closing || (!allowDuringChange && (this.globalGate !== undefined || this.gates.has(item.info.id.toLowerCase())))) return;
      const host = this.getHost(item.info);
      if (!reconfigure && host.activeSettings !== undefined && host.running) return;
      if (this.closing || this.hosts.get(item.info.id) !== host) return;
      await host.activate(item.settings, this.bootstrap.osHomeDir, path.join(this.bootstrap.homeDir, 'plugins', 'data', item.info.id));
    })));
    const rejected = results.find((result) => result.status === 'rejected');
    if (rejected?.status === 'rejected') throw rejected.reason;
  }

  private chainResident(id: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.residentChains.get(id) ?? Promise.resolve();
    const run = previous.then(operation, operation);
    this.residentChains.set(id, run.then(() => undefined, () => undefined));
    return run;
  }

  async list(): Promise<readonly PluginToolRegistration[]> {
    const installed = await this.plugins.listPlugins();
    const enabled = installed.filter((plugin) => plugin.enabled && plugin.state === 'ok');
    const infos = await Promise.all(enabled.map((plugin) => this.plugins.getPluginInfo({ id: plugin.id }).catch(() => undefined)));
    return infos
      .filter((plugin): plugin is PluginInfo => plugin !== undefined && plugin.enabled && plugin.state === 'ok')
      .flatMap((plugin) => (plugin.manifest?.kiki?.tools ?? [])
        .filter((tool) => !isManagedDive(plugin) || diveRelease.tools.includes(tool.name))
        .map((definition) => ({ pluginId: plugin.id, definition, managedComputer: isManagedDive(plugin) })));
  }

  private quotaCache: (() => Promise<{ readonly sources: readonly import('@kiki/protocol').PluginHarnessQuotaSnapshot[] }>) | undefined;

  attachQuotaCache(reader: () => Promise<{ readonly sources: readonly import('@kiki/protocol').PluginHarnessQuotaSnapshot[] }>): void {
    this.quotaCache = reader;
  }

  async cachedHarnessQuota(): Promise<{ readonly sources: readonly import('@kiki/protocol').PluginHarnessQuotaSnapshot[] }> {
    const sources = await this.listHarnessQuotaSources();
    const cached = await this.quotaCache?.() ?? { sources: [] };
    const byId = new Map(cached.sources.map((source) => [source.id, source]));
    return { sources: sources.map((source) => {
      const hit = byId.get(source.id);
      return {
        ...source,
        engineIds: [...source.engineIds],
        actions: source.actions === undefined ? undefined : source.actions.map((item) => ({ ...item })),
        readAt: hit?.readAt,
        readings: hit?.readings === undefined ? undefined : [...hit.readings],
        error: hit?.error,
      };
    }) };
  }

  async listHarnessQuotaSources(): Promise<readonly PluginHarnessQuotaSource[]> {
    const installed = await this.plugins.listPlugins();
    const infos = await Promise.all(installed.filter((plugin) => plugin.enabled && plugin.state === 'ok').map((plugin) => this.plugins.getPluginInfo({ id: plugin.id }).catch(() => undefined)));
    return infos.filter((info): info is PluginInfo => info !== undefined && info.enabled && info.state === 'ok').flatMap((info) =>
      (info.manifest?.kiki?.harnessQuotaSources ?? []).map(({ id, label, engineIds, minRefreshIntervalMs, actions }) => ({
        id: `plugin:${info.id}/${id}`,
        label,
        engineIds: [...engineIds],
        minRefreshIntervalMs: Math.max(300_000, minRefreshIntervalMs ?? 300_000),
        actions: actions === undefined ? undefined : actions.map((item) => ({ ...item })),
      })));
  }

  async readHarnessQuota(source: string, signal: AbortSignal): Promise<readonly import('@kiki/protocol').HarnessQuotaReading[]> {
    signal.throwIfAborted();
    const [, pluginId, sourceId] = /^plugin:([a-z0-9][a-z0-9_-]{0,63})\/([a-z0-9][a-z0-9-]{0,63})$/.exec(source) ?? [];
    if (pluginId === undefined || sourceId === undefined) throw new Error2(PluginErrors.codes.PLUGIN_LOAD_FAILED, 'Invalid plugin harness quota source id');
    return this.runRequest(pluginId, (info, settings) => {
      signal.throwIfAborted();
      const extension = info.manifest?.kiki;
      const definition = extension?.harnessQuotaSources?.find(({ id }) => id === sourceId);
      if (!info.enabled || info.state !== 'ok' || extension?.entry === undefined || definition === undefined) throw new Error('The quota source is not enabled or is no longer available');
      return this.getHost(info).readHarnessQuota(sourceId, signal, settings);
    }, signal);
  }

  async performHarnessQuotaAction(
    source: string,
    action: import('@kiki/protocol').HarnessQuotaActionId,
    accountId: string | undefined,
    signal: AbortSignal,
  ): Promise<import('@kiki/protocol').HarnessQuotaActionResponse> {
    signal.throwIfAborted();
    const [, pluginId, sourceId] = /^plugin:([a-z0-9][a-z0-9_-]{0,63})\/([a-z0-9][a-z0-9-]{0,63})$/.exec(source) ?? [];
    if (pluginId === undefined || sourceId === undefined) throw new Error2(PluginErrors.codes.PLUGIN_LOAD_FAILED, 'Invalid plugin harness quota source id');
    return this.runRequest(pluginId, (info, settings) => {
      signal.throwIfAborted();
      const extension = info.manifest?.kiki;
      const definition = extension?.harnessQuotaSources?.find(({ id }) => id === sourceId);
      if (!info.enabled || info.state !== 'ok' || extension?.entry === undefined || definition === undefined) {
        throw new Error('The quota source is not enabled or is no longer available');
      }
      const declared = definition.actions?.find((item) => item.id === action);
      if (declared === undefined) {
        throw new Error(`Action ${action} is not declared for harness quota source ${source}`);
      }
      if (declared.scope === 'account' && !accountId) {
        throw new Error(`Action ${action} requires account_id`);
      }
      return this.getHost(info).performHarnessQuotaAction(sourceId, action, accountId, signal, settings);
    }, signal);
  }

  async listHarnessAccountSources(): Promise<readonly PluginHarnessAccountSource[]> {
    const installed = await this.plugins.listPlugins();
    const infos = await Promise.all(installed.filter((plugin) => plugin.enabled && plugin.state === 'ok').map((plugin) => this.plugins.getPluginInfo({ id: plugin.id }).catch(() => undefined)));
    return infos.filter((info): info is PluginInfo => info !== undefined && info.enabled && info.state === 'ok').flatMap((info) =>
      (info.manifest?.kiki?.harnessAccountSources ?? []).map(({ id, label, engineIds }) => ({
        id: `plugin:${info.id}/${id}`, label, engineIds: [...engineIds],
      })));
  }

  async listHarnessAccounts(source: string, engineId: string, signal: AbortSignal): Promise<readonly HarnessAccount[]> {
    if (!harnessAccountListInputSchema.safeParse({ engineId }).success) throw new Error2(PluginErrors.codes.PLUGIN_LOAD_FAILED, 'Invalid harness engine id');
    return this.runHarnessAccountRequest(source, engineId, signal, (host, sourceId, settings) => host.listHarnessAccounts(sourceId, engineId, signal, settings));
  }

  async prepareHarnessAccount(source: string, input: HarnessAccountPrepareInput, signal: AbortSignal): Promise<PluginHarnessAccountLease> {
    const parsed = harnessAccountPrepareInputSchema.safeParse(input);
    if (!parsed.success) throw new Error2(PluginErrors.codes.PLUGIN_LOAD_FAILED, 'Invalid harness account preparation input');
    return this.runHarnessAccountRequest(source, parsed.data.engineId, signal, async (host, sourceId, settings) => {
      const lease = await host.prepareHarnessAccount(sourceId, parsed.data, signal, settings);
      return { connection: lease.connection, release: () => lease.release().catch((error: unknown) => { throw harnessAccountSourceError(source, error); }) };
    });
  }

  private async runHarnessAccountRequest<T>(source: string, engineId: string, signal: AbortSignal, action: (host: PluginHost, sourceId: string, settings: Record<string, unknown>) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const [, pluginId, sourceId] = /^plugin:([a-z0-9][a-z0-9_-]{0,63})\/([a-z0-9][a-z0-9-]{0,63})$/.exec(source) ?? [];
    if (pluginId === undefined || sourceId === undefined) throw new Error2(PluginErrors.codes.PLUGIN_LOAD_FAILED, 'Invalid plugin harness account source id');
    try {
      return await this.runRequest(pluginId, (info, settings) => {
        signal.throwIfAborted();
        const extension = info.manifest?.kiki;
        const definition = extension?.harnessAccountSources?.find(({ id }) => id === sourceId);
        if (!info.enabled || info.state !== 'ok' || extension?.entry === undefined || definition === undefined) throw new Error('The source is not enabled or is no longer available');
        if (!definition.engineIds.includes(engineId)) throw new Error(`The source does not support engine ${engineId}`);
        return action(this.getHost(info), sourceId, settings);
      }, signal);
    } catch (error) {
      signal.throwIfAborted();
      throw harnessAccountSourceError(source, error);
    }
  }

  async listMediaProviders(): Promise<readonly PluginMediaProviderRegistration[]> {
    await this.connections?.ready;
    const installed = await this.plugins.listPlugins();
    const loadedInfos = await Promise.all(installed.filter((plugin) => plugin.enabled && plugin.state === 'ok').map((plugin) => this.plugins.getPluginInfo({ id: plugin.id }).catch(() => undefined)));
    const infos = loadedInfos.filter((info): info is PluginInfo => info !== undefined && info.enabled && info.state === 'ok');
    const replaced = new Set(infos.flatMap((info) => (info.manifest?.kiki?.mediaSources ?? []).flatMap((group) => group.legacyPluginId === undefined ? [] : [group.legacyPluginId])));
    const items = await Promise.all(infos.filter((info) => !replaced.has(info.id)).map(async (info) => {
      try {
        const settings = await this.settings.forExecution(info.id);
        const definitions = info.manifest?.kiki?.mediaProviders ?? [];
        const scriptId = info.manifest?.kiki?.mediaScriptProvider;
        const expanded = definitions.filter((definition) => definition.id !== scriptId);
        if (scriptId !== undefined) {
          const script = definitions.find((definition) => definition.id === scriptId);
          if (script !== undefined) {
            expanded.push(...scriptSources(settings).filter((source) => source.enabled && !source.removed).map((source) => scriptDefinition(source, script.resumeVersion)));
          }
        }
        const entries = await Promise.all(expanded.map((definition) => this.mediaEntry(info, settings, definition.id)));
        return entries.filter((entry) => entry !== undefined).map((entry) => entry.registration);
      } catch (error) {
        this.logger?.current?.warn('media provider discovery failed for plugin', { pluginId: info.id, error });
        return [];
      }
    }));
    return items.flat();
  }

  async listAsrProviders(): Promise<readonly AsrProviderRegistration[]> {
    const installed = await this.plugins.listPlugins();
    const registrations = await Promise.all(installed.filter((plugin) => plugin.enabled && plugin.state === 'ok')
      .map(async (plugin) => {
        try {
          return await this.runRequest(plugin.id, async (info) => {
            if (!info.enabled || info.state !== 'ok' || info.manifest?.kiki?.entry === undefined) return [];
            const definitions = await this.getHost(info).listAsrProviders();
            return definitions.map((definition) => ({ pluginId: info.id, definition }));
          });
        } catch (error) {
          this.logger?.current?.warn('ASR provider discovery failed for plugin', { pluginId: plugin.id, error });
          return [];
        }
      }));
    return registrations.flat();
  }

  private async mediaEntry(info: PluginInfo, settings: MediaSettingValues, id: string) {
    const extension = info.manifest?.kiki;
    let definition = extension?.mediaProviders?.find((item) => item.id === id);
    let execution: Record<string, unknown> = settings;
    let configuration: Record<string, unknown> = settings;
    let connectionDefinition = definition;
    let aliases: string[] = [];
    const group = extension?.mediaSources?.find((item) => item.providerIds.includes(id));
    if (group !== undefined) {
      const legacySummary = (await this.plugins.listPlugins()).find((plugin) => plugin.id === group.legacyPluginId);
      const legacyInfo = legacySummary === undefined ? undefined : await this.plugins.getPluginInfo({ id: legacySummary.id });
      const legacyInstalled = legacyInfo?.manifest !== undefined;
      if (!sourceActive(settings, group) || (settings[group.settingsPrefix + 'enabled'] === undefined && legacyInstalled && !legacyInfo.enabled)) return undefined;
      const legacy = legacyInstalled ? await this.settings.forExecution(group.legacyPluginId!) : {};
      configuration = sourceValues(settings, group, legacy);
      const schema = sourceSchema(extension!, group);
      execution = sourceDefaults(schema, configuration as MediaSettingValues);
      connectionDefinition = definition === undefined ? undefined : { ...definition, connectionSetting: 'connectionId' };
      aliases = group.legacyPluginId === undefined ? [] : [`${group.legacyPluginId}/${id.slice(group.id.length + 1)}`];
    } else if (extension?.mediaScriptProvider !== undefined && id.startsWith('script-')) {
      const source = scriptSources(settings).find((item) => `script-${item.id}` === id);
      const runtime = extension.mediaProviders?.find((item) => item.id === extension.mediaScriptProvider);
      if (source === undefined || !source.enabled || source.removed || runtime === undefined) return undefined;
      definition = scriptDefinition(source, runtime.resumeVersion);
      execution = { scriptSource: source, environment: settings[scriptEnvironmentKey(source.id)] };
      configuration = { scriptSource: { ...source, enabled: undefined, removed: undefined }, environment: execution['environment'] };
      connectionDefinition = undefined;
    }
    if (definition === undefined) return undefined;
    const registration = { ...this.mediaRegistration(info, configuration, connectionDefinition ?? definition), provider: `${info.id}/${definition.id}`, definition, aliases };
    return { registration, execution, runtimeId: group !== undefined ? definition.id : id.startsWith('script-') && extension?.mediaScriptProvider !== undefined ? extension.mediaScriptProvider : definition.id, connectionDefinition };
  }

  transcribeAudio(providerRef: string, input: AsrTranscribeInput, signal: AbortSignal): Promise<AsrTranscribeResult> {
    const parsed = asrTranscribeInputSchema.safeParse(input);
    if (!parsed.success) return Promise.reject(new Error('Invalid ASR input'));
    const [pluginId, providerId, extra] = providerRef.split('/');
    if (!pluginId || extra !== undefined || (providerRef.includes('/') && !providerId)) return Promise.reject(new Error('Invalid ASR provider reference'));
    return this.runRequest(pluginId, async (info, settings) => {
      signal.throwIfAborted();
      const extension = info.manifest?.kiki;
      if (!info.enabled || info.state !== 'ok' || extension?.entry === undefined) throw new Error('ASR provider is not enabled');
      const host = this.getHost(info);
      const definitions = await host.listAsrProviders();
      const definition = definitions.find((item) => providerId === undefined || item.id === providerId);
      if (definition === undefined) throw new Error('ASR provider is not enabled');
      const result = await host.transcribeAudio(definition.id, parsed.data, signal, settings, () => this.resolveAsrConnection(info, settings, definition));
      const validated = asrTranscribeResultSchema.safeParse(result);
      if (!validated.success) throw new Error('ASR provider returned an invalid result');
      return validated.data;
    }, signal);
  }

  requestMediaProvider(provider: string, action: 'describe' | 'submit' | 'poll' | 'cancel' | 'voices', input: unknown, signal: AbortSignal, context: PluginMediaCallContext, expected?: PluginMediaProviderRegistration): Promise<unknown> {
    const [pluginId, providerId, extra] = provider.split('/');
    if (!pluginId || !providerId || extra !== undefined) return Promise.reject(new Error('Invalid media provider id'));
    return this.runRequest(pluginId, async (info, settings) => {
      await this.connections?.ready;
      signal.throwIfAborted();
      const entry = await this.mediaEntry(info, settings, providerId);
      if (!info.enabled || info.state !== 'ok' || info.manifest?.kiki?.entry === undefined || entry === undefined) throw new Error('Media provider is not enabled');
      const current = entry.registration;
      if (expected !== undefined && (expected.source !== current.source || expected.configuration !== current.configuration || expected.definition.resumeVersion !== current.definition.resumeVersion)) throw new Error('Media provider source, endpoint, credential or resume version changed; restore the original provider configuration');
      return this.getHost(info).requestMediaProvider(entry.runtimeId, action, input, signal, entry.execution, {
        ...context, connection: () => entry.connectionDefinition === undefined ? Promise.resolve(undefined) : this.resolveMediaConnection(info, entry.execution, entry.connectionDefinition, context),
      }, context.onProgress);
    });
  }

  private mediaRegistration(info: PluginInfo, settings: Record<string, unknown>, definition: MediaProviderDefinition): PluginMediaProviderRegistration {
    const connectionId = definition.connectionSetting === undefined ? undefined : settings[definition.connectionSetting];
    const connection = typeof connectionId === 'string' && connectionId ? this.connections?.get(connectionId) : undefined;
    return { provider: `${info.id}/${definition.id}`, definition, source: info.originalSource ?? info.root, version: info.version,
      configuration: createHash('sha256').update(JSON.stringify([Object.entries(settings).toSorted(([a], [b]) => a.localeCompare(b)), connection === undefined ? undefined : { baseUrl: connection.baseUrl, oauth: connection.oauth, apiKey: connection.apiKey, customHeaders: connection.customHeaders }])).digest('hex') };
  }

  private async resolveMediaConnection(info: PluginInfo, settings: Record<string, unknown>, definition: Pick<MediaProviderDefinition, 'id' | 'connectionSetting'>, context: PluginMediaCallContext): Promise<MediaConnection | undefined> {
    const setting = definition.connectionSetting;
    if (setting === undefined) return undefined;
    const group = info.manifest?.kiki?.mediaSources?.find((source) => source.providerIds.includes(definition.id));
    if (info.manifest?.kiki?.settings?.schema.properties[(group?.settingsPrefix ?? '') + setting]?.type !== 'string') throw new Error('Media connectionSetting must name a declared string setting');
    return this.resolveConfiguredConnection(settings, setting, context);
  }

  private async resolveAsrConnection(info: PluginInfo, settings: Record<string, unknown>, definition: AsrProviderDefinition): Promise<MediaConnection | undefined> {
    const setting = definition.connectionSetting;
    if (setting === undefined) return undefined;
    if (info.manifest?.kiki?.settings?.schema.properties[setting]?.type !== 'string') throw new Error('ASR connectionSetting must name a declared string setting');
    return this.resolveConfiguredConnection(settings, setting);
  }

  private async resolveConfiguredConnection(settings: Record<string, unknown>, setting: string, context?: PluginMediaCallContext): Promise<MediaConnection | undefined> {
    const id = settings[setting];
    if (id === undefined || id === '') return undefined;
    if (typeof id !== 'string' || this.connections === undefined) throw new Error('Configured Kiki connection is unavailable');
    await this.connections.ready;
    const connection = this.connections.get(id);
    if (connection === undefined) throw new Error('Selected Kiki connection does not exist');
    const headers = { ...connection.customHeaders };
    const resolvedDef = connection.type === undefined ? undefined : (this.protocolAdapters?.current?.providerDefinition?.(connection.type) ?? getProviderDefinition(connection.type));
    const protocolValue = connection.type === undefined ? undefined : resolvedDef?.baseProtocol ?? connection.type;
    const protocol = ProtocolSchema.safeParse(protocolValue);
    if (context?.owner?.identity !== undefined && this.identityCatalog !== undefined && protocol.success) {
      await this.identityCatalog.ready;
      const policy = this.identityCatalog.resolveLayers(defaultOAuthRequestIdentity(connection), this.configService?.get<RequestIdentityPolicy | undefined>(REQUEST_IDENTITY_SECTION), connection.requestIdentity);
      const projected = projectRequestIdentity({ policy, protocol: protocol.data, model: context.model ?? '', rawSessionId: context.owner.sessionId, rawAgentId: context.owner.agentId, parentAgentId: context.owner.parentAgentId,
        subagentKind: context.owner.parentAgentId === undefined ? undefined : 'thread_spawn',
        threadSource: context.owner.parentAgentId === undefined ? 'system' : 'subagent',
        turnTrigger: 'user',
        isKimiProvider: resolvedDef?.requestIdentityDeviceHeaders === true, snapshot: { ...context.owner.identity, setTurnState() {} }, runtimeVersion: this.bootstrap.clientIdentity.version, platform: this.bootstrap.platform, arch: this.bootstrap.arch,
        hostRequestHeaders: this.bootstrap.args.requestHeaders, profile: this.identityCatalog.render(policy, context.model ?? '') });
      Object.assign(headers, projected.headers);
    }
    let authentication: MediaConnection['authentication'] = 'none';
    let auth: ProviderRequestAuth | undefined;
    if (connection.oauth !== undefined) {
      const provider = this.oauth?.resolveTokenProvider(id, connection.oauth);
      if (provider === undefined) throw new Error('Selected Kiki OAuth connection cannot supply authentication');
      const token = await provider.getAccessToken();
      auth = mergeProviderRequestAuth(oauthRequestAuth(id, connection.oauth, token), headers);
      Object.assign(headers, auth?.headers, { Authorization: `Bearer ${token}` });
      authentication = 'oauth';
    } else if (connection.apiKey) {
      const protocol = protocolValue;
      headers[protocol === 'google_genai' ? 'x-goog-api-key' : protocol === 'anthropic' ? 'x-api-key' : 'Authorization'] = protocol === 'google_genai' || protocol === 'anthropic' ? connection.apiKey : `Bearer ${connection.apiKey}`;
      authentication = 'api-key';
    }
    const finalHeaders: Record<string, string> = {};
    finalizeProviderRequestHeaders(headers, auth).forEach((value, name) => { finalHeaders[name] = value; });
    return { id, type: connection.type, baseUrl: resolveConfiguredModelBaseUrl({}, connection), headers: finalHeaders, authentication };
  }

  execute(pluginId: string, tool: string, args: unknown, signal: AbortSignal, onProgress?: (update: ToolUpdate) => void, scope: PluginExecutionScope = {}, expectedDefinition?: PluginTool): Promise<ExecutableToolResult> {
    return this.runRequest(pluginId, async (info, settings) => {
      signal.throwIfAborted();
      const definition = info.manifest?.kiki?.tools?.find((item) => item.name === tool);
      if (!info.enabled || info.state !== 'ok' || info.manifest?.kiki?.entry === undefined || definition === undefined ||
        (isManagedDive(info) && (!diveRelease.tools.includes(tool) || !this.plugins.diveReady)) ||
        (scope.workspaceId !== undefined && this.usage && !await this.usage.allows(scope.workspaceId, pluginId, scope.sessionId))) {
        throw new Error(`Plugin ${pluginId} tool ${tool} is not enabled`);
      }
      if (expectedDefinition !== undefined && JSON.stringify(definition) !== JSON.stringify(expectedDefinition)) {
        throw new Error(`Plugin ${pluginId} tool ${tool} definition changed before execution. Retry with the current tool schema.`);
      }
      return this.getHost(info).execute(tool, args, signal, onProgress, settings, scope);
    });
  }

  installPrerequisite(pluginId: string, prerequisiteId: string, consent: boolean): Promise<string> {
    if (consent !== true) return Promise.reject(new Error('Installing a plugin prerequisite requires explicit consent'));
    const key = `${pluginId.toLowerCase()}/${prerequisiteId}`;
    const pending = this.prerequisiteInstalls.get(key);
    if (pending) return pending;
    const install = this.runRequest(pluginId, async (info) => {
      const prereq = info.manifest?.prerequisites?.items.find((item) => item.id === prerequisiteId);
      const entry = info.manifest?.kiki?.entry;
      const setting = prereq?.setting;
      const property = setting === undefined ? undefined : info.manifest?.kiki?.settings?.schema.properties[setting];
      if (info.state !== 'ok' || entry === undefined || prereq?.kind !== 'executable' ||
        prereq.executionHost !== 'plugin-runtime' || prereq.version === undefined ||
        setting === undefined || property?.type !== 'string') {
        throw new Error(`Plugin ${pluginId} has no supported installer for prerequisite ${prerequisiteId}`);
      }
      const filename = `${prerequisiteId}-${prereq.version}${process.platform === 'win32' ? '.exe' : ''}`;
      const target = isManagedDive(info) && prereq.id === diveRelease.runtime.id ? diveTarget() : undefined;
      if (isManagedDive(info) && (!target || prereq.version !== diveRelease.runtime.version)) {
        throw new Error(`No matching Kiki Dive runtime for ${process.platform}/${process.arch}`);
      }
      const destination = target ? diveDestination(this.bootstrap.homeDir, target)
        : path.join(this.bootstrap.homeDir, 'plugins', 'data', info.id, filename);
      const host = new PluginHost(info.id, entry, info.manifest!.kiki!.tools ?? [], info.manifest?.kiki?.sessionSources, info.manifest?.kiki?.mediaProviders, undefined, this.bootstrap.homeDir, info.manifest?.kiki?.imAdapters, info.manifest?.kiki?.harnessAccountSources, undefined, info.manifest?.kiki?.harnessQuotaSources, undefined, undefined, info.manifest?.kiki?.asrProviders, asrStringSettings(info));
      try {
        const persist = async () => {
          const updated = await this.settings.update({ pluginId: info.id, values: { [setting]: destination } });
          if (updated.values[setting] !== destination) throw new Error(`Failed to persist ${setting}`);
        };
        if (target) {
          const manifest = { version: prereq.version, targets: { [target.target]: { ...target, requiredAssets: diveRelease.runtime.requiredAssets } } };
          await installDiveBundle(destination, (file) => host.installPrerequisite(file, prereq.id, diveRelease.runtime.version, manifest), persist);
        } else {
          await host.installPrerequisite(destination, prereq.id, prereq.version);
          await persist();
        }
        return destination;
      } finally { await host.stopAndWait(); }
    }).then(async (destination) => {
      if (pluginId === diveRelease.id) await this.plugins.refreshDiveRuntime?.();
      return destination;
    }).finally(() => this.prerequisiteInstalls.delete(key));
    this.prerequisiteInstalls.set(key, install);
    return install;
  }

  openPanelStream(pluginId: string, panelId: string, stream: string, args: unknown, context: PanelInvocation): Promise<PluginPanelStream> {
    return this.runRequest(pluginId, (info, settings) => {
      if (!info.enabled || info.state !== 'ok' || info.manifest?.kiki?.entry === undefined ||
        !info.manifest.kiki.panels?.some((panel) => panel.id === panelId)) {
        throw new Error2(PluginErrors.codes.PLUGIN_LOAD_FAILED, `Plugin ${pluginId} panel ${panelId} has no enabled backend`);
      }
      return this.getHost(info).openPanelStream(panelId, stream, args, settings, context);
    }, context.signal);
  }

  requestPanel(pluginId: string, panelId: string, action: string, args: unknown, signal?: AbortSignal, context: PanelInvocation = {}): Promise<unknown> {
    return this.runRequest(pluginId, (info, settings) => {
      if (!info.enabled || info.state !== 'ok' || info.manifest?.kiki?.entry === undefined ||
        !info.manifest?.kiki?.panels?.some((panel) => panel.id === panelId)) {
        throw new Error2(PluginErrors.codes.PLUGIN_LOAD_FAILED, `Plugin ${pluginId} panel ${panelId} has no enabled backend`);
      }
      return this.getHost(info).requestPanel(action, args, settings, signal, { ...context, panelId });
    }, signal);
  }

  requestSource(pluginId: string, sourceId: string, action: 'discover' | 'probe' | 'parse', args: unknown, signal: AbortSignal): Promise<unknown> {
    if (pluginId === builtinHistory.id) {
      return this.runTracked(pluginId, async () => {
        const settings = await this.settings.forExecution(pluginId);
        return () => {
          signal.throwIfAborted();
          if (!builtinHistory.sessionSources.some((item) => item.id === sourceId)) throw new Error('Unknown built-in history source');
          const info = { id: pluginId, manifest: { name: pluginId, kiki: { entry: builtinHistoryEntry(this.bootstrap), sessionSources: builtinHistory.sessionSources } } };
          return this.getHost(info).requestSource(sourceId, action, args, signal, settings);
        };
      });
    }
    return this.runRequest(pluginId, (info, settings) => {
      signal.throwIfAborted();
      const extension = info.manifest?.kiki;
      if (!info.enabled || info.state !== 'ok' || extension?.entry === undefined || !extension.sessionSources?.some((item) => item.id === sourceId)) throw new Error('Session source is not enabled');
      return this.getHost(info).requestSource(sourceId, action, args, signal, settings);
    });
  }

  private getHost(info: Pick<PluginInfo, 'id' | 'manifest'> & Partial<Pick<PluginInfo, 'root' | 'version'>>): PluginHost {
    let host = this.hosts.get(info.id);
    if (host === undefined) {
      const updateSettings = async (values: Record<string, string | number | boolean | null>) => {
        this.ownSettingsWrites.add(info.id);
        try { return await this.settings.update({ pluginId: info.id, values }); }
        finally { this.ownSettingsWrites.delete(info.id); }
      };
      host = new PluginHost(info.id, info.manifest!.kiki!.entry!, info.manifest!.kiki!.tools ?? [], info.manifest?.kiki?.sessionSources, info.manifest?.kiki?.mediaProviders,
        { homeId: this.bootstrap.spaceId ?? 'main', resident: info.manifest?.kiki?.activation === 'app', updateSettings, observeActivity: this.sessions === undefined ? undefined : (listener) => observePluginActivity(this.sessions!, listener),
        focusSession: (sessionId) => {
          if (this.sessions?.get(sessionId) === undefined) throw new Error('Session is not live');
          this.navigationRequest = { id: ++this.nextNavigationId, pluginId: info.id, sessionId, at: Date.now() };
        }, im: () => this.outboundIm }, this.bootstrap.homeDir, info.manifest?.kiki?.imAdapters, info.manifest?.kiki?.harnessAccountSources, {
        models: { list: (options) => pluginModelCatalog(this.modelCatalog, options?.candidates) },
        managedProcess: (request) => {
          const definition = info.manifest?.kiki?.managedProcesses?.find((item) => item.id === request.id);
          const processes = this.hostProcesses?.current;
          if (!definition || !processes || this.closing || this.globalGate || this.gates.has(info.id) || this.hosts.get(info.id) !== host) {
            throw new Error('Managed process unavailable');
          }
          let owner = this.managed.get(info.id);
          if (!owner) {
            owner = new ManagedProcesses(processes, onUnexpectedError);
            this.managed.set(info.id, owner);
          }
          return owner.run(definition, request.operation);
        },
        credentials: {
          status: async (setting) => credentialStatus(await this.settings.inspect(info.id), setting),
          set: async (setting, value) => {
            credentialStatus(await this.settings.inspect(info.id), setting);
            return credentialStatus(await updateSettings({ [setting]: value }), setting);
          },
        },
      }, info.manifest?.kiki?.harnessQuotaSources, () => this.cachedHarnessQuota(), (exit) => {
        if (!this.closing) {
          this.revokePanels([info.id]);
          void this.managed.get(info.id)?.stopAll().catch(onUnexpectedError);
          this.logger?.current?.warn('Plugin host exited unexpectedly', exit);
        }
      }, info.manifest?.kiki?.asrProviders, asrStringSettings(info), info.manifest?.kiki?.llmProviders, info.manifest?.kiki?.providerQuotaSources, (event) => {
        this.handleContributionInvalidated(info.id, event);
      });
      this.hosts.set(info.id, host);
      this.hostSignatures.set(info.id, hostSignature(info));
    }
    return host;
  }

  private runRequest<T>(pluginId: string, action: (info: PluginInfo, settings: Record<string, string | number | boolean>) => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.runTracked(pluginId, async () => {
      signal?.throwIfAborted();
      const info = await this.plugins.getPluginInfo({ id: pluginId.toLowerCase() });
      await this.checkDependencies(info);
      const settings = await this.settings.forExecution(info.id);
      return async () => {
        signal?.throwIfAborted();
        if (this.closing) throw new Error('Plugin Host is shutting down');
        if (info.enabled && info.state === 'ok' && info.manifest?.kiki?.activation === 'app') {
          if (this.flags?.enabled(pluginAppLifecycleFlag.id) !== true) throw new Error('App plugin lifecycle is not enabled in this Kiki build');
          const host = this.getHost(info);
          if (host.activeSettings !== JSON.stringify(settings) || !host.running) {
            const activation = host.activate(settings, this.bootstrap.osHomeDir, path.join(this.bootstrap.homeDir, 'plugins', 'data', info.id));
            if (signal === undefined) await activation;
            else await abortable(activation, signal);
          }
        }
        return action(info, settings);
      };
    }, signal);
  }

  private async runTracked<T>(pluginId: string, prepare: () => Promise<() => Promise<T>>, signal?: AbortSignal): Promise<T> {
    const id = pluginId.toLowerCase();
    for (;;) {
      const globalGate = this.globalGate;
      const gate = this.gates.get(id);
      if (signal === undefined) {
        await globalGate;
        await gate;
      } else {
        await abortable(Promise.all([globalGate, gate]), signal);
        signal.throwIfAborted();
      }
      const action = await prepare();
      signal?.throwIfAborted();
      if (globalGate !== this.globalGate || gate !== this.gates.get(id)) continue;
      const requests = this.active.get(id) ?? new Set<Promise<unknown>>();
      this.active.set(id, requests);
      const request = Promise.resolve().then(action);
      requests.add(request);
      try { return await request; }
      finally {
        requests.delete(request);
        if (requests.size === 0) this.active.delete(id);
      }
    }
  }

  invokeSlot<TPayload, TResult>(invocation: Omit<IsolatedPluginInvocation<TPayload>, 'generation'>): Promise<IsolatedPluginResult<TResult>> {
    const timeoutMs = invocation.timeoutMs;
    const validTimeout = timeoutMs !== undefined && Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 2147483647;
    return this.runRequest(invocation.pluginId, async (info, settings) => {
      const plugin = info.manifest?.kiki;
      if (!info.enabled || info.state !== 'ok' || !plugin?.entry || !plugin.slots?.includes(invocation.slot as ExtensionSlotId)) {
        throw new Error(`Plugin ${info.id} does not expose slot ${invocation.slot}`);
      }
      if (plugin.tier === 'in-process') throw new Error('In-process plugin slots use the Cordis runtime');
      if (invocation.agentId && !invocation.sessionId) throw new Error('Agent plugin invocation requires a session');
      const runtime = this.cordis?.current;
      const gate = invocation.sessionId
        ? invocation.agentId ? runtime?.admissionGateForAgent(invocation.sessionId, invocation.agentId)
          : runtime?.admissionGateForSession(invocation.sessionId)
        : undefined;
      if (invocation.sessionId && (!gate || gate.revoked)) throw new Error('Plugin invocation scope is unavailable');
      const signature = JSON.stringify([hostSignature(info), settings]);
      const prior = this.slotRegistrations.get(info.id);
      const pool = plugin.tier === 'worker-isolate' ? this.isolates?.current : undefined;
      if (plugin.tier === 'worker-isolate' && !pool) throw new Error('Plugin isolate pool is unavailable');
      const record = prior?.signature === signature ? prior : {
        signature,
        registration: pool
          ? pool.registerWorkerPlugin({ pluginId: info.id, entryPath: plugin.entry, settings })
          : Promise.resolve({ generation: ++this.slotGeneration, dispose: async () => { await this.hosts.get(info.id)?.stopAndWait(); } }),
      };
      if (prior?.signature !== signature) {
        this.e5TimeoutCooldowns.delete(info.id.toLowerCase());
      }
      this.slotRegistrations.set(info.id, record);
      const { generation } = await record.registration;
      const assertAdmitted = () => {
        if (gate?.revoked || this.closing || this.slotRegistrations.get(info.id) !== record) throw new Error('Plugin invocation was withdrawn');
      };
      assertAdmitted();
      const request = { ...invocation, pluginId: info.id, generation, timeoutMs: validTimeout ? timeoutMs : invocation.timeoutMs };
      const result = pool
        ? await pool.invoke<TPayload, TResult>(request)
        : await this.getHost(info).invokeSlot<TPayload, TResult>(request, settings);
      assertAdmitted();
      return result;
    }, invocation.signal);
  }

  private async withdrawSlot(pluginId: string): Promise<void> {
    this.e5TimeoutCooldowns.delete(pluginId.toLowerCase());
    const record = this.slotRegistrations.get(pluginId);
    this.slotRegistrations.delete(pluginId);
    if (record) await (await record.registration).dispose();
  }

  running(pluginId: string): boolean {
    return this.hosts.get(pluginId.toLowerCase())?.running ?? false;
  }

  navigation(): { readonly id: number; readonly pluginId: string; readonly sessionId: string; readonly at: number } | undefined {
    return this.navigationRequest !== undefined && Date.now() - this.navigationRequest.at < 10000 ? this.navigationRequest : undefined;
  }
}

function asrStringSettings(info: Pick<PluginInfo, 'manifest'>): readonly string[] {
  return Object.entries(info.manifest?.kiki?.settings?.schema.properties ?? {})
    .filter(([, setting]) => setting.type === 'string')
    .map(([name]) => name);
}

function hostSignature(info: Pick<PluginInfo, 'id' | 'manifest'> & Partial<Pick<PluginInfo, 'root' | 'version'>>): string {
  return JSON.stringify([info.id, info.root ?? '', info.version ?? '', info.manifest]);
}

function credentialStatus(view: import('./pluginSettingsService').SettingsView, setting: string): import('@kiki/protocol').PluginCredentialStatus {
  if (view.schema?.schema.properties[setting]?.secret !== true) throw new Error('Plugin credential is not declared');
  return { reference: { kind: 'plugin-setting', setting }, configured: view.secretsConfigured.includes(setting) };
}

function harnessAccountSourceError(source: string, error: unknown): Error2 {
  return new Error2(PluginErrors.codes.PLUGIN_LOAD_FAILED, `Harness account source ${source}: ${error instanceof Error ? error.message : String(error)}`, { cause: error, details: { source } });
}

const VALID_PLUGIN_ROUTE_STATUSES: ReadonlySet<number> = new Set([200, 201, 400, 403, 404, 409, 429, 500]);

function normalizePluginHttpRouteResponse(raw: unknown): PluginHttpRouteResult {
  if (raw === undefined || raw === null) {
    return { status: 200, data: null };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 200, data: raw };
  }
  const obj = raw as Record<string, unknown>;
  const rawStatus = obj['status'];
  const hasEnvelopeShape =
    typeof rawStatus === 'number' ||
    Object.hasOwn(obj, 'data') ||
    typeof obj['errorMessage'] === 'string' ||
    typeof obj['error'] === 'string';
  if (!hasEnvelopeShape) {
    return { status: 200, data: raw };
  }
  const status = typeof rawStatus === 'number' && VALID_PLUGIN_ROUTE_STATUSES.has(rawStatus)
    ? (rawStatus as NonNullable<PluginHttpRouteResult['status']>)
    : undefined;
  const errorMessage = typeof obj['errorMessage'] === 'string'
    ? obj['errorMessage']
    : typeof obj['error'] === 'string'
      ? obj['error']
      : undefined;
  const data = Object.hasOwn(obj, 'data')
    ? obj['data']
    : status === undefined || status === 200 || status === 201
      ? raw
      : undefined;
  return { status, data, errorMessage };
}

function formatPluginPromptContextEntry(item: unknown): string | undefined {
  if (typeof item === 'string') {
    const trimmed = item.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined;
  const record = item as Record<string, unknown>;
  const bodyCandidate = typeof record['content'] === 'string'
    ? record['content']
    : typeof record['text'] === 'string'
      ? record['text']
      : typeof record['markdown'] === 'string'
        ? record['markdown']
        : undefined;
  const body = bodyCandidate?.trim();
  if (body === undefined || body.length === 0) return undefined;
  const title = typeof record['title'] === 'string' ? record['title'].trim() : '';
  return title.length > 0 ? `### ${title}\n${body}` : body;
}

function formatPluginPromptContextValue(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(raw)) {
    const parts = raw
      .map(formatPluginPromptContextEntry)
      .filter((entry): entry is string => entry !== undefined);
    return parts.length > 0 ? parts.join('\n\n') : undefined;
  }
  if (typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    if (Array.isArray(record['sections'])) {
      const parts = record['sections']
        .map(formatPluginPromptContextEntry)
        .filter((entry): entry is string => entry !== undefined);
      return parts.length > 0 ? parts.join('\n\n') : undefined;
    }
    return formatPluginPromptContextEntry(record);
  }
  return undefined;
}

registerScopedService(LifecycleScope.App, IPluginHostService, PluginHostService, ScopeActivation.OnScopeCreated, 'plugin');
