import { hostname } from 'node:os';

import { IInstantiationService, ref, type LiveRef } from '#/_base/di/instantiation';
import { ILogService } from '#/_base/log/log';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { sliceUtf16 } from '#/_base/text/utf16';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { LifecycleScope } from '#/app/scopes';
import { ISshHostService } from '#/app/ssh/sshService';
import type { MCPToolDefinition, MCPToolResult } from '#/mcpCore/types';

import { IBrowserControlService, type BrowserCaller, type BrowserInvocation, type BrowserInvocationResult, type BrowserProfileEntry, type BrowserProfilesDiscovery, type BrowserProfilesResult, type BrowserResolvedEgoTarget, type BrowserStatus, type BrowserTab } from './browser';
import { IBrowserBackendFactory, type BrowserBackend } from './browserBackend';
import { IBrowserConnectionStore } from './browserConnectionStore';
import { browserOperationAllowed, browserSourceOfConnection, KIMI_WEBBRIDGE_PRESET_ID, webbridgePresetRouted, type BrowserConnectionInput, type BrowserResolvedConnection } from './browserConfig';
import { cdpPublicError, commandSnapshotData, commandTabIdFromToken, commandTabsFromData, commandTabTokenFromWire, commandUsesBoundTab, postWebbridgeCommand, readWebbridgeStatus, sendWebbridgeCommand, webbridgeCommandCatalog, webbridgeCommandForTool, webbridgeCommandSession, WebbridgeCommandError, webbridgeCommandTabId, webbridgeExecutionSession, webbridgeRefs, webbridgeTabs, webbridgeTransportUnconfirmed } from './browserWebbridge';
import { BrowserError } from './errors';
import { IFlagService } from '#/app/flag/flag';
import { NATIVE_BROWSER_FLAG_ID } from './flag';
import type { BrowserRequestContext } from './codexBrowser';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { IHostProcessService } from '#/os/interface/hostProcess';
import { EgoBrowserRuntime, egoExecutionHost, egoTabBody, egoUserOutput } from './ego/runtime';
import { connectRemoteEgoHost } from './ego/remoteSsh';
import { EGO_LITE_CONNECTION_ID, egoNotReadyMessage, type EgoCliResolution } from './ego/resolveCli';

interface LiveBrowser {
  connection: BrowserResolvedConnection;
  status: BrowserStatus;
  backend?: BrowserBackend;
  tools?: readonly MCPToolDefinition[];
  tail: Promise<unknown>;
  admitting: boolean;
  oldPid?: number;
  observation?: { binding: string; refs: Set<string> };
  commandTabs?: Map<string, string>;
  commandObservations?: Map<string, Set<string>>;
  target?: { tab: string; frame: string };
  captures?: Map<string, string>;
  webbridge?: { session: string; version: string; tabs: readonly BrowserTab[]; currentTabId?: string };
  egoActive?: Map<symbol, NonNullable<BrowserStatus['currentCall']>>;
}

function textArg(args: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function sameBrowserTarget(left: BrowserResolvedConnection, right: BrowserResolvedConnection): boolean {
  const { name: _leftName, enabled: _leftEnabled, ...leftTarget } = left;
  const { name: _rightName, enabled: _rightEnabled, ...rightTarget } = right;
  return JSON.stringify(leftTarget) === JSON.stringify(rightTarget);
}

function elementRefs(value: unknown): string[] {
  if (typeof value === 'string') return /^@?e\d+$/.test(value) ? [value.replace(/^@/, '')] : [];
  if (Array.isArray(value)) return value.flatMap(elementRefs);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(elementRefs);
  return [];
}

const CDP_HANDSHAKE_REJECTED = 'The CDP handshake was rejected. Endpoint details are withheld. Reveal or edit the endpoint in settings, then connect again.';
const WEBBRIDGE_TOOLS: readonly MCPToolDefinition[] = [
  { name: 'agent_browser_snapshot', description: 'Read the selected Kimi WebBridge tab as an accessibility tree', inputSchema: { type: 'object', properties: {} } },
  { name: 'agent_browser_click', description: 'Click an element in the selected Kimi WebBridge tab', inputSchema: { type: 'object', properties: { selector: { type: 'string' } } } },
  { name: 'agent_browser_fill', description: 'Fill an element in the selected Kimi WebBridge tab', inputSchema: { type: 'object', properties: { selector: { type: 'string' }, value: { type: 'string' } } } },
];
const WEBBRIDGE_UNCONFIRMED = 'The WebBridge command was sent but its result was not confirmed. It was not replayed.';

function webbridgeResult(data: Record<string, unknown>): MCPToolResult {
  return { isError: false, content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: { response: { success: true, data } } };
}

function webbridgeFailureText(error: unknown): string {
  const message = error instanceof Error ? error.message : 'Kimi WebBridge request failed';
  return sliceUtf16(message.replaceAll(/https?:\/\/\S+/gi, '').replaceAll(/\s+/g, ' ').trim(), 0, 240);
}

function assertWebbridgeAvailable(status: Awaited<ReturnType<typeof readWebbridgeStatus>>): asserts status is NonNullable<typeof status> {
  if (status === undefined) throw new BrowserError('browser.disconnected', 'Kimi WebBridge HTTP status is unavailable on the Kiki host (127.0.0.1:10086). Check the local bridge service.');
  if (!status.running) throw new BrowserError('browser.disconnected', 'The Kimi WebBridge daemon is not running on the Kiki host. Start it, then check again.');
  if (!status.extensionConnected) throw new BrowserError('browser.disconnected', 'The Kimi WebBridge extension is not connected to the local daemon. Reconnect the extension, then check again.');
}

function browserOutcomeUnconfirmed(error: unknown): boolean {
  if (!(error instanceof BrowserError) || error.code !== 'browser.execution_failed') return !(error instanceof BrowserError);
  return /timed out|outcome_unknown|outcome is unknown|not replayed/i.test(error.message);
}

function rejectedCdpError(message: string, endpoint: string): string {
  let host = '';
  try { host = new URL(endpoint).host; } catch { host = ''; }
  let detail = endpoint === '' ? message : message.split(endpoint).join('');
  if (host !== '') detail = detail.split(host).join('');
  detail = detail.replaceAll(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '').replaceAll(/\s+/g, ' ').trim();
  if (detail.length < 12 || detail.length > 180) return CDP_HANDSHAKE_REJECTED;
  return `${CDP_HANDSHAKE_REJECTED} ${detail}`;
}

export function browserResponse(result: MCPToolResult): { success?: boolean; data?: Record<string, unknown>; code?: string; error?: string } {
  const structured = result.structuredContent;
  if (typeof structured !== 'object' || structured === null) return {};
  const response = (structured as Record<string, unknown>)['response'];
  return typeof response === 'object' && response !== null && !Array.isArray(response)
    ? response as { success?: boolean; data?: Record<string, unknown>; code?: string; error?: string } : {};
}

export const BROWSER_OWNED_FIELDS = new Set(['session', 'namespace', 'extraArgs', 'restore', 'restoreSave', 'restoreCheckUrl',
  'restoreCheckText', 'restoreCheckFn', 'profile', 'cdp', 'pinTab', 'allowedDomains', 'caCert', 'clearCaCert', 'idleTimeout', 'timeoutMs', 'screenshotDir']);
export function browserManagedLifecycle(name: string): boolean {
  return /^agent_browser_(?:connect|close|tab_|frame_|window_)/.test(name) || /^(?:codex_list_tabs|codex_create_tab|codex_close_tab|codex_finalize)$/.test(name);
}
export function isBrowserOperation(name: string): boolean {
  if (name === 'codex_browser_js' || name === 'codex_browser_js_reset') return true;
  if (name.startsWith('codex_')) return !browserManagedLifecycle(name);
  return name.startsWith('agent_browser_') && !/^agent_browser_(?:tools_profiles|connect|close|tab_|frame_|window_|session(?:_|$)|profiles(?:_|$)|skills(?:_|$)|install$|upgrade$|doctor$|dashboard_|plugin(?:_|$)|plugins(?:_|$)|chat$|batch$|confirm$|deny$|auth(?:_|$)|state_(?:list|show|rename|clear|clean))/.test(name);
}
export async function admitEgoAfterAllow(
  control: IBrowserControlService,
  before: readonly string[] | undefined,
  after: readonly string[] | undefined,
): Promise<void> {
  if (before === undefined || after === undefined) return;
  const prior = new Set(before);
  for (const id of after) {
    if (prior.has(id) || id !== EGO_LITE_CONNECTION_ID) continue;
    try {
      await control.connect(id);
    } catch (error) {
      const reason = error instanceof BrowserError ? error.details?.['reason'] : undefined;
      if (error instanceof BrowserError && error.code === 'browser.disabled' && (reason === 'feature_disabled' || reason === 'connection_disabled')) continue;
      throw error;
    }
  }
}

const UNCONFIRMED_RECHECK_MS = 10_000;

export function browserToolGroup(name: string): string {
  if (/network|har|headers|credentials|offline/.test(name)) return 'network';
  if (/cookies|storage|state_/.test(name)) return 'state';
  if (/react|vitals|pushstate/.test(name)) return 'react';
  if (/console|errors|trace|profiler|record|diff|a11y|inspect|highlight/.test(name)) return 'debug';
  if (/mouse|touch|swipe|viewport|device|geo|media|cua_/.test(name)) return 'input';
  return 'page';
}

export class BrowserControlService implements IBrowserControlService {
  declare readonly _serviceBrand: undefined;
  private readonly connections = new Map<string, LiveBrowser>();
  private readonly ego: EgoBrowserRuntime;
  private egoFound: Promise<EgoCliResolution> | undefined;
  private egoFoundAt = 0;
  constructor(
    @IBrowserConnectionStore private readonly store: IBrowserConnectionStore,
    @IBrowserBackendFactory private readonly factory: IBrowserBackendFactory,
    @IFlagService private readonly flags: IFlagService,
    @IHostProcessService processes: IHostProcessService,
    @IHostFileSystem files: IHostFileSystem,
    @IInstantiationService private readonly instantiation?: IInstantiationService,
    @ref(ISshHostService) private readonly sshHostsRef?: LiveRef<ISshHostService>,
  ) {
    this.ego = new EgoBrowserRuntime(
      processes,
      files,
      process.env,
      process.platform,
      { warn: (message, payload) => this.warn(message, payload) },
      async (sshHost, signal) => {
        const sshHosts = this.sshHosts();
        if (sshHosts === undefined) {
          throw new BrowserError('browser.unsupported', 'Remote SSH Ego Lite requires the SSH host service');
        }
        return connectRemoteEgoHost(sshHosts, sshHost, signal);
      },
    );
  }

  private sshHosts(): ISshHostService | undefined {
    const existing = this.sshHostsRef?.current;
    if (existing !== undefined) return existing;
    try {
      return this.instantiation?.invokeFunction((accessor) => accessor.get(ISshHostService));
    } catch {
      return undefined;
    }
  }

  private placeIdentity(): string | undefined {
    try {
      const bootstrap = this.instantiation?.invokeFunction((accessor) => accessor.get(IBootstrapService));
      if (bootstrap === undefined) return undefined;
      const spaceId = bootstrap.spaceId?.trim() ?? '';
      const homeDir = bootstrap.homeDir?.trim() ?? '';
      if (spaceId === '' && homeDir === '') return undefined;
      return `${spaceId}\0${homeDir}`;
    } catch {
      return undefined;
    }
  }

  private warn(message: string, payload: unknown): void {
    try {
      this.instantiation?.invokeFunction((accessor) => accessor.get(ILogService)).warn(message, payload);
    } catch {
      return;
    }
  }

  private featureEnabled(): boolean {
    if (this.flags.enabled(NATIVE_BROWSER_FLAG_ID)) return true;
    if (this.flags.explain?.(NATIVE_BROWSER_FLAG_ID)?.source !== 'default') return false;
    try {
      return this.instantiation?.invokeFunction((accessor) => accessor.get(IOptionalCapabilityPolicy))?.anyMayUse('browser') === true;
    } catch {
      return false;
    }
  }

  async list() {
    const configured = await this.store.list();
    return { connections: await Promise.all(configured.connections.map(async (entry) => ({ ...entry, status: await this.status(entry.id) }))),
      defaultBrowser: configured.defaultBrowser,
      ...(configured.allowedBrowsers !== undefined ? { allowedBrowsers: configured.allowedBrowsers } : {}),
      ...(configured.disabledSources !== undefined ? { disabledSources: configured.disabledSources } : {}) };
  }

  async discover() {
    const listed = await this.store.list();
    if (listed.disabledSources?.includes('ego-lite') === true) return [];
    if (listed.connections.some((item) => item.id === EGO_LITE_CONNECTION_ID || item.type === 'ego-lite')) return [];
    const resolution = await this.egoResolution();
    if (resolution.kind !== 'found') return [];
    const status: BrowserStatus = { browser: EGO_LITE_CONNECTION_ID, state: 'idle', executionHost: hostname(), generation: 0, ownership: 'external-browser' };
    return [{ id: EGO_LITE_CONNECTION_ID, type: 'ego-lite' as const, name: 'Ego Lite', enabled: true, cliPath: resolution.path, status }];
  }

  async probeDiscovered(connect: boolean, signal?: AbortSignal): Promise<BrowserStatus> {
    const listed = await this.store.list();
    if (listed.disabledSources?.includes('ego-lite') === true) {
      throw new BrowserError('browser.disabled', 'This browser source is disabled', { details: { reason: 'connection_disabled' } });
    }
    if (!this.featureEnabled()) {
      throw new BrowserError('browser.disabled', 'Browser control is disabled', { details: { reason: 'feature_disabled' } });
    }
    const saved = listed.connections.find((item) => item.id === EGO_LITE_CONNECTION_ID && item.type === 'ego-lite');
    if (saved !== undefined) return connect ? this.connect(EGO_LITE_CONNECTION_ID, signal) : this.check(EGO_LITE_CONNECTION_ID, signal);
    signal?.throwIfAborted();
    await this.assertAllowed(EGO_LITE_CONNECTION_ID);
    const resolution = await this.egoResolution(true);
    const checkedAt = new Date().toISOString();
    if (resolution.kind !== 'found') {
      return { browser: EGO_LITE_CONNECTION_ID, state: 'requires_action', executionHost: hostname(), generation: 0, ownership: 'external-browser', checkedAt,
        failure: { code: 'browser.requires_action' }, error: resolution.kind === 'choose' ? 'Choose one Ego Lite CLI path' : 'Ego Lite is not installed' };
    }
    const draft = { id: EGO_LITE_CONNECTION_ID, type: 'ego-lite' as const, name: 'Ego Lite', enabled: true, cliPath: resolution.path };
    let probed: Awaited<ReturnType<EgoBrowserRuntime['probe']>>;
    try {
      probed = await this.ego.probe(draft, signal);
    } catch (error) {
      if (signal?.aborted && error === signal.reason) throw error;
      return { browser: EGO_LITE_CONNECTION_ID, state: 'failed', executionHost: hostname(), generation: 0, ownership: 'external-browser', checkedAt: new Date().toISOString(),
        failure: { code: 'browser.execution_failed' }, error: error instanceof Error ? error.message : 'Ego Lite check failed' };
    }
    if (probed.kind !== 'ready') {
      const onboarding = probed.kind === 'onboarding';
      return { browser: EGO_LITE_CONNECTION_ID, state: 'requires_action', executionHost: hostname(), generation: 0, ownership: 'external-browser', checkedAt: new Date().toISOString(),
        failure: { code: 'browser.requires_action' }, error: onboarding ? 'Please complete the onboarding process first' : egoNotReadyMessage(probed.output) };
    }
    if (!connect) {
      return { browser: EGO_LITE_CONNECTION_ID, state: 'idle', executionHost: hostname(), generation: 0, ownership: 'external-browser', checkedAt: new Date().toISOString() };
    }
    await this.upsert(EGO_LITE_CONNECTION_ID, { type: 'ego-lite', name: 'Ego Lite', enabled: true, cliPath: resolution.path });
    this.egoFound = undefined;
    return this.egoProbe(EGO_LITE_CONNECTION_ID, signal, true);
  }

  async probeDiscoveredProfiles(signal?: AbortSignal): Promise<BrowserProfilesResult> {
    const listed = await this.store.list();
    if (listed.disabledSources?.includes('ego-lite') === true) {
      throw new BrowserError('browser.disabled', 'This browser source is disabled', { details: { reason: 'connection_disabled' } });
    }
    if (!this.featureEnabled()) {
      throw new BrowserError('browser.disabled', 'Browser control is disabled', { details: { reason: 'feature_disabled' } });
    }
    const saved = listed.connections.find((item) => item.id === EGO_LITE_CONNECTION_ID && item.type === 'ego-lite');
    if (saved !== undefined) return this.profiles(EGO_LITE_CONNECTION_ID, signal);
    signal?.throwIfAborted();
    const resolution = await this.egoResolution(true);
    if (resolution.kind !== 'found') {
      throw new BrowserError('browser.requires_action', resolution.kind === 'choose' ? 'Choose one Ego Lite CLI path' : 'Ego Lite is not installed');
    }
    const draft = { id: EGO_LITE_CONNECTION_ID, type: 'ego-lite' as const, name: 'Ego Lite', enabled: true, cliPath: resolution.path };
    const discovered = await this.ego.listProfiles(draft, signal);
    return {
      browser: EGO_LITE_CONNECTION_ID,
      executionHost: hostname(),
      profiles: discovered.profiles,
      ...(discovered.foregroundProfileId !== undefined ? { foregroundProfileId: discovered.foregroundProfileId } : {}),
      discovery: discovered.discovery,
    };
  }

  private async assertEgoDiscoverable(connection: BrowserResolvedConnection): Promise<void> {
    if (!this.featureEnabled()) throw new BrowserError('browser.disabled', 'Browser control is disabled', { details: { reason: 'feature_disabled' } });
    if (!connection.enabled) throw new BrowserError('browser.disabled', 'This browser connection is disabled', { details: { reason: 'connection_disabled' } });
    const listed = await this.store.list();
    if (listed.disabledSources?.includes(browserSourceOfConnection(connection)) === true) {
      throw new BrowserError('browser.disabled', 'This browser source is disabled', { details: { reason: 'connection_disabled' } });
    }
  }

  async profiles(id: string, signal?: AbortSignal, context?: BrowserRequestContext): Promise<BrowserProfilesResult> {
    signal?.throwIfAborted();
    const connection = await this.store.resolve(id);
    const executionHost = egoExecutionHost(connection);
    if (connection.type !== 'ego-lite') {
      return {
        browser: id,
        executionHost,
        profiles: [],
        discovery: 'unsupported',
      };
    }
    await this.assertEgoDiscoverable(connection);
    const discovered = await this.ego.listProfiles(connection, signal);
    let boundProfileId: string | undefined;
    if (context?.sessionDir !== undefined && context.caller.agentId !== '') {
      const serverName = connection.serverName?.trim() || undefined;
      const entries = (await this.ego.readBindingsForAgent(context.sessionDir, context.caller.agentId))
        .map((entry) => entry.binding)
        .filter((binding) => binding.connectionId === connection.id
          && binding.profileId !== undefined
          && (binding.executionHost === undefined || binding.executionHost === executionHost)
          && ((binding.serverName?.trim() || undefined) === serverName));
      const preferred = context.selectedProfileId?.trim() || connection.profileId?.trim() || undefined;
      if (preferred !== undefined && entries.some((binding) => binding.profileId === preferred)) {
        boundProfileId = preferred;
      } else {
        const uniqueProfiles = [...new Set(entries.map((binding) => binding.profileId).filter((pid): pid is string => pid !== undefined))];
        if (uniqueProfiles.length === 1) boundProfileId = uniqueProfiles[0];
      }
    }
    return {
      browser: id,
      executionHost,
      profiles: discovered.profiles,
      ...(connection.profileId !== undefined ? { configuredProfileId: connection.profileId } : {}),
      ...(boundProfileId !== undefined ? { boundProfileId } : {}),
      ...(discovered.foregroundProfileId !== undefined ? { foregroundProfileId: discovered.foregroundProfileId } : {}),
      discovery: discovered.discovery,
    };
  }

  async resolveEgoTarget(
    id: string,
    context?: Pick<BrowserRequestContext, 'caller' | 'sessionDir' | 'profileId' | 'selectedProfileId' | 'resolvedProfileId'>,
    signal?: AbortSignal,
    options?: { readonly skipProfileProbe?: boolean },
  ): Promise<BrowserResolvedEgoTarget> {
    const liveBefore = this.connections.get(id);
    const startedGeneration = liveBefore?.status.generation ?? 0;
    const stopSignal = liveBefore?.admitting ? this.ego.currentStopSignal(id) : undefined;
    signal?.throwIfAborted();
    const connection = await this.store.resolve(id);
    if (connection.type !== 'ego-lite') {
      throw new BrowserError('browser.unsupported', `Browser connection "${id}" (${connection.type}) is not an Ego Lite connection`);
    }
    await this.assertEgoDiscoverable(connection);
    const assertStillSameGeneration = () => {
      if (stopSignal?.aborted || (liveBefore !== undefined && liveBefore.status.generation !== startedGeneration)) {
        throw new BrowserError('browser.disconnected', 'Ego Lite connection was disconnected');
      }
    };
    assertStillSameGeneration();
    const executionHost = egoExecutionHost(connection);
    const sshHost = connection.sshHost?.trim() || undefined;
    const serverName = connection.serverName?.trim() || undefined;
    const configuredProfileId = connection.profileId?.trim() || undefined;
    const explicitProfileId = context?.profileId?.trim() || undefined;
    const selectedProfileId = context?.selectedProfileId?.trim() || undefined;
    const resolvedHint = context?.resolvedProfileId?.trim() || undefined;
    let effectiveProfileId = explicitProfileId ?? selectedProfileId ?? configuredProfileId ?? resolvedHint;
    let profileDiscovery: BrowserProfilesDiscovery = 'unsupported';
    let profiles: readonly BrowserProfileEntry[] = [];
    if (effectiveProfileId === undefined && options?.skipProfileProbe !== true) {
      const probeSignal = stopSignal === undefined
        ? signal
        : (signal === undefined ? stopSignal : AbortSignal.any([signal, stopSignal]));
      const discovered = await this.ego.listProfiles(connection, probeSignal);
      assertStillSameGeneration();
      profileDiscovery = discovered.discovery;
      profiles = discovered.profiles;
      if (discovered.discovery === 'supported') {
        if (discovered.profiles.length === 1) {
          effectiveProfileId = discovered.profiles[0]!.profileId;
        } else {
          const defaults = discovered.profiles.filter((item) => item.isDefault === true);
          if (defaults.length === 1) {
            effectiveProfileId = defaults[0]!.profileId;
          } else if (discovered.profiles.length > 1) {
            throw new BrowserError('browser.requires_action', 'Multiple Ego Lite profiles are available and no unique default is set; choose a profileId explicitly', {
              details: { reason: 'profile_ambiguous', profiles: discovered.profiles },
            });
          }
        }
      }
    }
    const isImplicit = explicitProfileId === undefined && selectedProfileId === undefined && configuredProfileId === undefined;
    let boundSpaceId: string | undefined;
    let boundSpaceName: string | undefined;
    if (context?.sessionDir !== undefined && context.caller.agentId !== '') {
      const existing = await this.ego.findExistingSpace({
        sessionDir: context.sessionDir,
        sessionId: context.caller.sessionId,
        agentId: context.caller.agentId,
        connection,
        place: this.placeIdentity(),
        executionHost,
        effectiveProfileId,
        profileDiscovery,
        implicit: isImplicit,
      });
      assertStillSameGeneration();
      effectiveProfileId = existing.effectiveProfileId ?? effectiveProfileId;
      boundSpaceId = existing.spaceId;
      boundSpaceName = existing.name;
    }
    return {
      browser: id,
      executionHost,
      ...(sshHost !== undefined ? { sshHost } : {}),
      ...(serverName !== undefined ? { serverName } : {}),
      ...(configuredProfileId !== undefined ? { configuredProfileId } : {}),
      ...(effectiveProfileId !== undefined ? { effectiveProfileId } : {}),
      profileDiscovery,
      profiles,
      generation: startedGeneration,
      ...(boundSpaceId !== undefined ? { boundSpaceId } : {}),
      ...(boundSpaceName !== undefined ? { boundSpaceName } : {}),
    };
  }

  private egoResolution(refresh = false): Promise<EgoCliResolution> {
    if (refresh || this.egoFound === undefined || Date.now() - this.egoFoundAt > 30_000) {
      this.egoFoundAt = Date.now();
      this.egoFound = this.ego.resolve(undefined).then((value) => value, () => ({ kind: 'missing' as const }));
    }
    return this.egoFound;
  }

  async upsert(id: string, input: BrowserConnectionInput) {
    if (this.connections.has(id)) {
      const status = await this.disconnect(id);
      if (status.state === 'unconfirmed') throw new BrowserError('browser.busy', 'The old browser execution session has not ended; configuration was not changed');
    }
    const record = await this.store.upsert(id, input);
    return record;
  }

  async remove(id: string): Promise<void> {
    if (this.connections.has(id) && (await this.disconnect(id)).state === 'unconfirmed') {
      throw new BrowserError('browser.busy', 'Browser execution is not confirmed stopped; the connection and profile were retained');
    }
    await this.store.remove(id);
  }

  async status(id: string): Promise<BrowserStatus> {
    const connection = await this.store.resolve(id);
    const live = this.connections.get(id);
    return live === undefined ? { browser: id, state: 'idle', executionHost: egoExecutionHost(connection), generation: 0,
      ownership: connection.type === 'agent-browser-profile' ? 'managed-profile' : 'external-browser' } : { ...live.status };
  }

  async check(id: string, signal?: AbortSignal, context?: BrowserRequestContext): Promise<BrowserStatus> {
    const startedGeneration = this.connections.get(id)?.status.generation ?? 0;
    const type = (await this.store.resolve(id)).type;
    if (type === 'ego-lite') return this.egoProbe(id, signal, false, startedGeneration);
    if (type === 'webbridge-command') return this.commandCheck(id, signal);
    const live = await this.live(id);
    return this.enqueue(live, async () => {
      const webbridgeCandidate = live.connection.type === 'kimi-webbridge' || live.connection.id === KIMI_WEBBRIDGE_PRESET_ID;
      if (live.status.state === 'unconfirmed') {
        if (webbridgeCandidate && await this.usesWebbridge(live.connection)) return this.recheckWebbridge(live, signal);
        return this.recheckUnconfirmed(live, signal);
      }
      if (webbridgeCandidate && await this.usesWebbridge(live.connection)) return this.checkWebbridge(live, signal);
      await this.assertAdmission(live);
      try {
        const backend = await this.backend(live);
        await this.assertAdmission(live);
        signal?.throwIfAborted();
        if (backend.official !== undefined) {
          await backend.official.connect(context, signal);
          live.status = { ...live.status, state: live.admitting ? 'ready' : 'idle', checkedAt: new Date().toISOString(), error: undefined, failure: undefined };
          return { ...live.status };
        }
        const result = await this.call(live, 'agent_browser_session_info', {});
        this.assertSuccess(result);
        const info = browserResponse(result);
        live.oldPid = typeof info.data?.['pid'] === 'number' ? info.data['pid'] : undefined;
        if (info.data?.['active'] === false && live.status.state === 'ready') {
          live.admitting = false;
          live.status = { ...live.status, state: 'disconnected', generation: live.status.generation + 1 };
        }
        if (live.status.state === 'ready') await this.readTabs(live);
        live.status = { ...live.status, state: live.status.state === 'failed' ? 'idle' : live.status.state,
          checkedAt: new Date().toISOString(), driverVersion: backend.version, error: undefined, failure: undefined };
      } catch (error) {
        if (signal?.aborted && error === signal.reason) throw error;
        this.fail(live, error, false);
      }
      return { ...live.status };
    }, signal);
  }

  async catalog(id: string, signal?: AbortSignal): Promise<readonly MCPToolDefinition[]> {
    if (await this.usesWebbridge(await this.store.resolve(id))) return WEBBRIDGE_TOOLS;
    const type = (await this.store.resolve(id)).type;
    if (type === 'ego-lite') return [];
    if (type === 'webbridge-command') return webbridgeCommandCatalog();
    const live = await this.live(id);
    return this.enqueue(live, async () => {
      if (live.tools !== undefined) return live.tools;
      const backend = await this.backend(live);
      signal?.throwIfAborted();
      live.tools = await backend.client.listTools();
      return live.tools;
    }, signal);
  }

  async connect(id: string, signal?: AbortSignal, context?: BrowserRequestContext): Promise<BrowserStatus> {
    const startedGeneration = this.connections.get(id)?.status.generation ?? 0;
    const type = (await this.store.resolve(id)).type;
    if (type === 'ego-lite') return this.egoProbe(id, signal, true, startedGeneration);
    if (type === 'webbridge-command') return this.commandConnect(id, signal);
    const live = await this.live(id);
    await this.assertAdmission(live);
    return this.enqueue(live, async () => {
      await this.assertAdmission(live);
      if (live.status.state === 'unconfirmed' || live.status.state === 'stopping') {
        throw new BrowserError('browser.busy', 'The old daemon has not been confirmed stopped; check or disconnect it before reconnecting');
      }
      if (live.status.state === 'ready') return { ...live.status };
      const resumed = await this.resumeLiveDaemon(live, signal);
      if (resumed !== undefined) return resumed;
      const previous = live.status;
      live.status = { ...live.status, state: 'connecting' };
      try {
        for (const other of this.connections.values()) {
          if (other === live || other.backend?.profilePath === undefined || other.status.state === 'disconnected') continue;
          const requested = live.connection.type === 'agent-browser-profile' ? live.connection.profilePath : undefined;
          if (requested !== undefined && requested === other.backend.profilePath) {
            throw new BrowserError('browser.busy', `Profile is already held by browser connection "${other.connection.id}"`);
          }
        }
        if (await this.usesWebbridge(live.connection)) {
          try { return await this.connectWebbridge(live, signal); }
          catch (error) {
            if (signal?.aborted && error === signal.reason) throw error;
            return this.failWebbridge(live, error);
          }
        }
        const backend = await this.backend(live);
        await this.assertAdmission(live);
        if (backend.official !== undefined) {
          await backend.official.connect(context, signal);
          await backend.official.tabs(context, signal);
        } else {
          const result = live.connection.type === 'agent-browser-cdp'
            ? await this.call(live, 'agent_browser_connect', { target: live.connection.endpointSecret, pinTab: true }, signal)
            : await this.call(live, 'agent_browser_open', {}, signal);
          this.assertSuccess(result);
          await this.readTabs(live);
          const info = browserResponse(await this.call(live, 'agent_browser_session_info', {}));
          live.oldPid = typeof info.data?.['pid'] === 'number' ? info.data['pid'] : undefined;
        }
        live.admitting = true;
        live.status = { ...live.status, state: 'ready', generation: live.status.generation + 1,
          checkedAt: new Date().toISOString(), error: undefined, failure: undefined };
      } catch (error) {
        if (signal?.aborted && error === signal.reason) {
          if (live.backend?.official !== undefined) this.fail(live, error, true);
          else live.status = { ...live.status, state: previous.state };
          throw error;
        }
        this.fail(live, error, browserOutcomeUnconfirmed(error));
      }
      return { ...live.status };
    }, signal);
  }

  async disconnect(id: string, signal?: AbortSignal): Promise<BrowserStatus> {
    const type = (await this.store.resolve(id)).type;
    if (type === 'webbridge-command') return this.commandDisconnect(id, signal);
    if (type === 'ego-lite') {
      signal?.throwIfAborted();
      const live = await this.live(id);
      live.admitting = false;
      live.egoActive?.clear();
      live.status = { ...live.status, state: 'disconnected', generation: live.status.generation + 1, currentCall: undefined, checkedAt: new Date().toISOString(), error: undefined, failure: undefined };
      this.ego.abort(id);
      return { ...live.status };
    }
    const live = this.connections.get(id) ?? await this.live(id);
    signal?.throwIfAborted();
    if (signal === undefined) {
      live.admitting = false;
      live.status = { ...live.status, state: 'stopping' };
    }
    return this.enqueue(live, async () => {
      const previous = live.status;
      const admitting = live.admitting;
      live.admitting = false;
      live.status = { ...live.status, state: 'stopping' };
      if (live.backend === undefined) {
        live.tools = undefined;
        live.status = { ...live.status, state: 'disconnected', generation: live.status.generation + 1 };
        return { ...live.status };
      }
      try {
        if (live.backend.official !== undefined) return await this.closeOfficial(live);
        const info = browserResponse(await this.call(live, 'agent_browser_session_info', {}));
        live.oldPid = typeof info.data?.['pid'] === 'number' ? info.data['pid'] : live.oldPid;
        if (info.success === true && info.data?.['active'] === false && (await this.confirmStopped(live)).state === 'disconnected') return { ...live.status };
        const response = browserResponse(await this.call(live, 'agent_browser_close', { all: false }, signal));
        if (response.success !== true || response.data?.['closed'] !== true) throw new BrowserError('browser.execution_failed', 'Browser close was not acknowledged');
        for (let attempt = 0; attempt < 10; attempt++) {
          if ((await this.confirmStopped(live)).state === 'disconnected') return { ...live.status };
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        live.status = { ...live.status, state: 'unconfirmed', failure: { code: 'browser.execution_failed', reason: 'outcome_unknown' }, error: 'Close acknowledged, but daemon termination is not confirmed. Check again before reconnecting.' };
      } catch (error) {
        if (signal?.aborted && error === signal.reason) { live.admitting = admitting; live.status = previous; throw error; }
        this.fail(live, error, true);
      }
      return { ...live.status };
    }, signal);
  }

  private async assertAdmission(live: LiveBrowser): Promise<void> {
    const current = await this.store.resolve(live.connection.id);
    if (!this.featureEnabled()) throw new BrowserError('browser.disabled', 'Browser control is disabled', { details: { reason: 'feature_disabled' } });
    if (!current.enabled) throw new BrowserError('browser.disabled', 'This browser connection is disabled', { details: { reason: 'connection_disabled' } });
    const listed = await this.store.list();
    if (listed.disabledSources?.includes(browserSourceOfConnection(current)) === true) {
      throw new BrowserError('browser.disabled', 'This browser source is disabled', { details: { reason: 'connection_disabled' } });
    }
    if (!sameBrowserTarget(current, live.connection)) throw new BrowserError('browser.busy', 'Browser configuration changed; disconnect the old session before using the new endpoint');
    live.connection = current;
    await this.assertAllowed(current.id);
  }

  private async assertAllowed(id: string): Promise<void> {
    const listed = await this.store.list();
    if (browserOperationAllowed(listed.allowedBrowsers, id)) return;
    const visible = listed.connections.map((connection) => ({ id: connection.id, type: connection.type, enabled: connection.enabled, allowed: browserOperationAllowed(listed.allowedBrowsers, connection.id) }));
    throw new BrowserError('browser.disabled', `Browser "${id}" is not in the allowed set. List and discover stay available. Connections: ${JSON.stringify(visible)}`, { details: { reason: 'not_allowed' } });
  }

  async tabs(id: string, signal?: AbortSignal, context?: BrowserRequestContext): Promise<readonly BrowserTab[]> {
    const connection = await this.store.resolve(id);
    if (connection.type === 'ego-lite') return this.egoTabs(id, signal, context);
    if (context?.profileId !== undefined || context?.selectedProfileId !== undefined) {
      throw new BrowserError('browser.unsupported', `Browser connection "${id}" (${connection.type}) does not support Ego Lite profileId selection`);
    }
    if (connection.type === 'webbridge-command') return this.commandListTabs(id, signal, context?.caller);
    const live = await this.live(id);
    return this.enqueue(live, async () => {
      if (await this.usesWebbridge(live.connection)) return this.tabsWebbridge(live, signal);
      await this.assertAdmission(live);
      this.assertReady(live);
      return live.backend?.official?.tabs(context, signal) ?? this.readTabs(live, signal);
    }, signal);
  }

  async invoke(input: BrowserInvocation, signal?: AbortSignal): Promise<BrowserInvocationResult> {
    const connection = await this.store.resolve(input.browser);
    if (connection.type === 'ego-lite') return this.egoInvoke(input, signal);
    if (
      input.profileId !== undefined
      || input.selectedProfileId !== undefined
      || input.requestContext?.profileId !== undefined
      || input.requestContext?.selectedProfileId !== undefined
    ) {
      throw new BrowserError('browser.unsupported', `Browser connection "${input.browser}" (${connection.type}) does not support Ego Lite profileId selection`);
    }
    if (connection.type === 'webbridge-command') return this.commandInvoke(input, signal);
    const live = await this.live(input.browser);
    await this.assertAdmission(live);
    return this.enqueue(live, async () => {
      await this.assertAdmission(live);
      input.assertToolAllowed?.();
      this.assertReady(live);
      if (input.generation !== undefined && input.generation !== live.status.generation) {
        throw new BrowserError('browser.target', 'Browser connection was reconnected; select a tab and observe it again');
      }
      if (await this.usesWebbridge(live.connection)) return this.invokeWebbridge(live, input, signal);
      if (live.backend?.official !== undefined) {
        if (input.frame !== undefined && input.frame !== 'main') throw new BrowserError('browser.unsupported', 'Use the official runtime documentation for frame operations');
        if (input.tool !== 'codex_browser_js_reset' && input.tab !== undefined && !(await live.backend.official.tabs(input.requestContext, signal)).some((tab) => tab.targetId === input.tab)) throw new BrowserError('browser.target', 'The selected official tab is no longer available');
        await this.assertAdmission(live);
        input.assertToolAllowed?.();
        signal?.throwIfAborted();
        live.status = { ...live.status, state: 'running', currentCall: { ...input.caller, tool: input.tool, tab: input.tab } };
        try {
          const result = await live.backend.official.invoke(input.tool, input.args, input.tab, input.requestContext, signal);
          live.status = { ...live.status, state: live.admitting ? 'ready' : 'stopping', currentCall: undefined, checkedAt: new Date().toISOString() };
          const target = browserResponse(result).data?.['targetId'];
          return { browser: input.browser, generation: live.status.generation, executionHost: live.status.executionHost,
            runtimeSession: live.backend.session, tab: typeof target === 'string' ? target : input.tab, frame: input.frame, result };
        } catch (error) { this.fail(live, error, true); throw error; }
      }
      const binding = JSON.stringify([input.caller.sessionId, input.caller.agentId, input.tab, input.frame ?? 'main', live.status.generation]);
      const capture = /^agent_browser_(network_har|trace|profiler|record)_(start|stop|restart)$/.exec(input.tool);
      if (capture !== null) {
        const owner = live.captures?.get(capture[1]!);
        if (owner !== undefined && owner !== binding) throw new BrowserError('browser.busy', 'This capture belongs to another agent/tab/frame; its owner must finish it or disconnect the connection');
      }
      const refs = elementRefs(input.args);
      if (refs.length > 0 && (live.observation?.binding !== binding || refs.some((ref) => !live.observation?.refs.has(ref)))) {
        throw new BrowserError('browser.target', 'Element references no longer belong to this agent/tab/frame observation; take a fresh snapshot');
      }
      if (live.observation?.binding !== binding) live.observation = undefined;
      if (input.tab !== undefined) {
        const tabs = await this.readTabs(live, signal);
        await this.assertAdmission(live);
        input.assertToolAllowed?.();
        signal?.throwIfAborted();
        const selected = tabs.find((tab) => tab.targetId === input.tab);
        if (selected === undefined) throw new BrowserError('browser.target', `Browser tab "${input.tab}" is gone; select a current targetId`);
        const frame = input.frame ?? 'main';
        if (live.target?.tab !== input.tab || selected.active === false || live.target.frame !== frame) {
          live.observation = undefined;
          if (refs.length > 0) throw new BrowserError('browser.target', 'The donor target/frame changed; take a fresh snapshot before using references');
          try {
            this.assertSuccess(await this.call(live, 'agent_browser_tab_switch', { tab: input.tab }, signal));
            this.assertSuccess(await this.call(live, 'agent_browser_frame_main', {}, signal));
            if (frame !== 'main') this.assertSuccess(await this.call(live, 'agent_browser_frame_switch', { frame }, signal));
            live.target = { tab: input.tab, frame };
          } catch (error) {
            if (signal?.aborted && error === signal.reason) { live.target = undefined; throw error; }
            this.fail(live, error, true); throw error;
          }
        }
      }
      await this.assertAdmission(live);
      input.assertToolAllowed?.();
      signal?.throwIfAborted();
      live.status = { ...live.status, state: 'running', currentCall: { ...input.caller, tool: input.tool, tab: input.tab } };
      try {
        const result = await this.call(live, input.tool, input.args);
        const structured = result.structuredContent as { exitCode?: number | null; stderr?: string } | undefined;
        if (structured?.exitCode === null || /timed out/i.test(structured?.stderr ?? '') || /outcome_unknown/.test(browserResponse(result).error ?? '')) {
          throw new BrowserError('browser.execution_failed', 'The browser command timed out; its outcome is unknown and it was not replayed by Kiki');
        }
        const response = browserResponse(result);
        if (capture !== null && response.success === true) {
          live.captures ??= new Map();
          if (capture[2] === 'stop') live.captures.delete(capture[1]!);
          else live.captures.set(capture[1]!, binding);
        }
        if (input.tool === 'agent_browser_snapshot' && response.success === true) {
          const returnedRefs = response.data?.['refs'];
          live.observation = { binding, refs: new Set(returnedRefs !== null && typeof returnedRefs === 'object' ? Object.keys(returnedRefs).map((ref) => ref.replace(/^@/, '')) : []) };
        } else if (refs.length > 0 || /agent_browser_(?:open|reload|back|forward|eval|tab_|frame_|window_)/.test(input.tool)) live.observation = undefined;
        let target = input.tab;
        if (response.success === true && /agent_browser_(?:tab_new|window_new)$/.test(input.tool)) {
          const tabs = await this.readTabs(live);
          target = tabs.find((tab) => tab.tabId === response.data?.['tabId'] || tab.targetId === response.data?.['targetId'])?.targetId;
        }
        if (/agent_browser_(?:tab_|frame_|window_)/.test(input.tool)) live.target = undefined;
        live.status = { ...live.status, state: live.admitting ? 'ready' : 'stopping', currentCall: undefined, checkedAt: new Date().toISOString() };
        const backend = live.backend!;
        return { browser: input.browser, generation: live.status.generation, executionHost: live.status.executionHost,
          runtimeSession: backend.session, tab: target, frame: input.frame, result };
      } catch (error) { this.fail(live, error, true); throw error; }
    }, signal);
  }

  private async live(id: string): Promise<LiveBrowser> {
    const connection = await this.store.resolve(id);
    let live = this.connections.get(id);
    if (live !== undefined) {
      if (!sameBrowserTarget(live.connection, connection)) {
        live.admitting = false;
        if (live.backend !== undefined || !['idle', 'disconnected', 'failed'].includes(live.status.state)) {
          throw new BrowserError('browser.busy', 'Browser configuration changed outside this control service; disconnect the old session before using the new endpoint');
        }
        live.status = { browser: id, state: 'idle', executionHost: egoExecutionHost(connection), generation: live.status.generation,
          ownership: connection.type === 'agent-browser-profile' ? 'managed-profile' : 'external-browser' };
      }
      live.connection = connection;
    }
    if (live === undefined) {
      live = { connection, status: { browser: id, state: 'idle', executionHost: egoExecutionHost(connection), generation: 0,
        ownership: connection.type === 'agent-browser-profile' ? 'managed-profile' : 'external-browser' }, tail: Promise.resolve(), admitting: false };
      this.connections.set(id, live);
    }
    return live;
  }

  private enqueue<T>(live: LiveBrowser, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const work = live.tail.then(() => { signal?.throwIfAborted(); return operation(); });
    live.tail = work.catch(() => undefined);
    return work;
  }

  private async usesWebbridge(connection: BrowserResolvedConnection): Promise<boolean> {
    const listed = await this.store.list();
    return webbridgePresetRouted(connection, listed.webbridgePresetRoute !== false);
  }

  private raiseWebbridge(live: LiveBrowser, error: unknown, signal?: AbortSignal): never {
    if (error instanceof BrowserError && (error.code === 'browser.invalid' || error.code === 'browser.target' || error.code === 'browser.unsupported')) {
      live.status = { ...live.status, state: live.admitting ? 'ready' : 'failed', currentCall: undefined };
      throw error;
    }
    if (webbridgeTransportUnconfirmed(error)) {
      this.failWebbridge(live, error, true);
      throw error instanceof BrowserError ? error : new BrowserError('browser.execution_failed', WEBBRIDGE_UNCONFIRMED);
    }
    if (signal?.aborted === true && (error === signal.reason || (error instanceof Error && error.name === 'AbortError'))) {
      live.status = { ...live.status, state: live.admitting ? 'ready' : 'failed', currentCall: undefined };
      throw error;
    }
    this.failWebbridge(live, error);
    throw error instanceof BrowserError ? error : new BrowserError('browser.execution_failed', webbridgeFailureText(error));
  }

  private failWebbridge(live: LiveBrowser, error: unknown, unconfirmed = false): BrowserStatus {
    const disconnected = error instanceof BrowserError && error.code === 'browser.disconnected' && !unconfirmed;
    const wasReady = live.admitting && live.status.state === 'ready';
    live.admitting = false;
    live.observation = undefined;
    if (live.webbridge !== undefined) {
      const { currentTabId: _omit, ...bridge } = live.webbridge;
      live.webbridge = unconfirmed ? bridge : undefined;
    }
    live.status = { ...live.status, state: unconfirmed ? 'unconfirmed' : disconnected ? 'disconnected' : 'failed',
      generation: wasReady && disconnected ? live.status.generation + 1 : live.status.generation,
      currentCall: undefined, checkedAt: new Date().toISOString(),
      failure: { code: disconnected ? 'browser.disconnected' : 'browser.execution_failed', ...(unconfirmed ? { reason: 'outcome_unknown' as const } : {}) },
      error: unconfirmed ? WEBBRIDGE_UNCONFIRMED : webbridgeFailureText(error) };
    return { ...live.status };
  }

  private async connectWebbridge(live: LiveBrowser, signal?: AbortSignal): Promise<BrowserStatus> {
    signal?.throwIfAborted();
    const status = await readWebbridgeStatus();
    assertWebbridgeAvailable(status);
    const session = webbridgeExecutionSession(live.connection.id);
    live.webbridge = { session, version: status.version, tabs: [] };
    live.admitting = true;
    live.status = { ...live.status, state: 'ready', generation: live.status.generation + 1, runtimeSession: session, driverVersion: status.version,
      checkedAt: new Date().toISOString(), error: undefined, failure: undefined };
    return { ...live.status };
  }

  private async checkWebbridge(live: LiveBrowser, signal?: AbortSignal): Promise<BrowserStatus> {
    await this.assertAdmission(live);
    try {
      signal?.throwIfAborted();
      const status = await readWebbridgeStatus();
      assertWebbridgeAvailable(status);
      const session = webbridgeExecutionSession(live.connection.id);
      const currentTabId = live.webbridge?.currentTabId;
      live.webbridge = { session, version: status.version, tabs: live.webbridge?.tabs ?? [], ...(currentTabId !== undefined ? { currentTabId } : {}) };
      const state = live.admitting && live.status.state === 'ready' ? 'ready' : 'idle';
      live.status = { ...live.status, state, checkedAt: new Date().toISOString(), driverVersion: status.version, runtimeSession: session, error: undefined, failure: undefined };
    } catch (error) {
      if (signal?.aborted && error === signal.reason) throw error;
      return this.failWebbridge(live, error);
    }
    return { ...live.status };
  }

  private async recheckWebbridge(live: LiveBrowser, signal?: AbortSignal): Promise<BrowserStatus> {
    signal?.throwIfAborted();
    const status = await readWebbridgeStatus();
    if (status?.running !== true || status.extensionConnected !== true) {
      live.status = { ...live.status, state: 'unconfirmed', currentCall: undefined, checkedAt: new Date().toISOString(),
        failure: { code: 'browser.execution_failed', reason: 'outcome_unknown' },
        error: 'The WebBridge check did not confirm the execution state. The previous command was not replayed.' };
      return { ...live.status };
    }
    const session = webbridgeExecutionSession(live.connection.id);
    live.admitting = false;
    live.observation = undefined;
    if (live.webbridge !== undefined) {
      const { currentTabId: _omit, ...bridge } = live.webbridge;
      live.webbridge = { ...bridge, version: status.version };
    }
    live.status = { ...live.status, state: 'idle', generation: live.status.generation + 1, runtimeSession: session, driverVersion: status.version,
      currentCall: undefined, checkedAt: new Date().toISOString(), failure: { code: 'browser.execution_failed', reason: 'outcome_unknown' },
      error: 'The WebBridge daemon is still running. The unconfirmed command was not replayed. Connect again and select the tab before the next action.' };
    return { ...live.status };
  }

  private rememberWebbridgeTabs(live: LiveBrowser, session: string, tabs: readonly BrowserTab[]): void {
    const active = tabs.filter((tab) => tab.active === true);
    const currentTabId = active.length === 1 ? active[0]!.targetId : live.webbridge?.currentTabId;
    live.webbridge = { session, version: live.webbridge?.version ?? live.status.driverVersion ?? '', tabs, ...(currentTabId !== undefined ? { currentTabId } : {}) };
  }

  private async tabsWebbridge(live: LiveBrowser, signal?: AbortSignal): Promise<readonly BrowserTab[]> {
    await this.assertAdmission(live);
    this.assertReady(live);
    const session = live.webbridge?.session ?? webbridgeExecutionSession(live.connection.id);
    try {
      const data = await postWebbridgeCommand('list_tabs', {}, session, fetch, signal);
      const tabs = webbridgeTabs(data).map((tab) => ({ tabId: tab.tabId, targetId: tab.tabId, title: tab.title, url: tab.url, active: tab.active, label: tab.groupTitle }));
      this.rememberWebbridgeTabs(live, session, tabs);
      return tabs;
    } catch (error) { this.raiseWebbridge(live, error, signal); }
  }

  private async focusWebbridgeTab(live: LiveBrowser, target: string, signal?: AbortSignal): Promise<void> {
    const session = live.webbridge?.session ?? webbridgeExecutionSession(live.connection.id);
    const listed = await postWebbridgeCommand('list_tabs', {}, session, fetch, signal);
    const tabs = webbridgeTabs(listed).map((tab) => ({ tabId: tab.tabId, targetId: tab.tabId, title: tab.title, url: tab.url, active: tab.active, label: tab.groupTitle }));
    this.rememberWebbridgeTabs(live, session, tabs);
    const known = tabs.find((tab) => tab.targetId === target);
    if (known === undefined) throw new BrowserError('browser.target', 'Use a current WebBridge tab id');
    if (known.url === undefined) throw new BrowserError('browser.target', 'WebBridge can only select a tab by its exact URL, and this tab has no URL');
    if (tabs.filter((tab) => tab.url === known.url).length !== 1) throw new BrowserError('browser.target', 'WebBridge can only select a tab by URL, and this URL is open more than once');
    const selected = await postWebbridgeCommand('find_tab', { url: known.url }, session, fetch, signal);
    const tabId = selected['tabId'];
    const selectedId = typeof tabId === 'number' || typeof tabId === 'string' ? String(tabId) : undefined;
    if (selectedId !== target) {
      if (selectedId !== undefined && live.webbridge !== undefined) live.webbridge = { ...live.webbridge, currentTabId: selectedId };
      throw new BrowserError('browser.target', 'WebBridge selected a different tab than the requested id');
    }
    live.webbridge = { ...(live.webbridge ?? { session, version: live.status.driverVersion ?? '', tabs }), currentTabId: target };
  }

  private async invokeWebbridge(live: LiveBrowser, input: BrowserInvocation, signal?: AbortSignal): Promise<BrowserInvocationResult> {
    if (input.frame !== undefined && input.frame !== 'main') throw new BrowserError('browser.unsupported', 'Kimi WebBridge operates on the main frame only');
    const session = live.webbridge?.session ?? webbridgeExecutionSession(live.connection.id);
    const binding = JSON.stringify([input.caller.sessionId, input.caller.agentId, input.tab, input.frame ?? 'main', live.status.generation]);
    const refs = elementRefs(input.args);
    if (refs.length > 0 && (live.observation?.binding !== binding || refs.some((ref) => !live.observation?.refs.has(ref)))) {
      throw new BrowserError('browser.target', 'Element references no longer belong to this agent/tab/frame observation; take a fresh snapshot');
    }
    signal?.throwIfAborted();
    live.status = { ...live.status, state: 'running', currentCall: { ...input.caller, tool: input.tool, tab: input.tab } };
    try {
      let data: Record<string, unknown>;
      let tab = input.tab;
      if (input.tool === 'agent_browser_tab_new' || input.tool === 'agent_browser_open') {
        const url = textArg(input.args, 'url');
        if (url === undefined) throw new BrowserError('browser.invalid', 'A URL is required');
        const label = textArg(input.args, 'label');
        data = await postWebbridgeCommand('navigate', { url, newTab: true, ...(label !== undefined ? { group_title: label } : {}) }, session, fetch, signal);
        tab = webbridgeCommandTabId(data);
        live.observation = undefined;
        live.webbridge = { session, version: live.webbridge?.version ?? live.status.driverVersion ?? '', tabs: live.webbridge?.tabs ?? [], currentTabId: tab };
      } else if (input.tool === 'agent_browser_snapshot' || input.tool === 'agent_browser_click' || input.tool === 'agent_browser_fill' || input.tool === 'agent_browser_frame_main') {
        if (input.tab === undefined) throw new BrowserError('browser.target', 'Select or open a WebBridge tab before reading or operating');
        await this.focusWebbridgeTab(live, input.tab, signal);
        if (input.tool === 'agent_browser_snapshot') {
          data = await postWebbridgeCommand('snapshot', {}, session, fetch, signal);
          live.observation = { binding, refs: new Set(webbridgeRefs(data['tree'])) };
        } else if (input.tool === 'agent_browser_click') {
          const selector = textArg(input.args, 'selector') ?? textArg(input.args, 'ref');
          if (selector === undefined) throw new BrowserError('browser.invalid', 'A selector is required');
          data = await postWebbridgeCommand('click', { selector }, session, fetch, signal);
        } else if (input.tool === 'agent_browser_fill') {
          const selector = textArg(input.args, 'selector');
          const value = textArg(input.args, 'value') ?? textArg(input.args, 'text');
          if (selector === undefined || value === undefined) throw new BrowserError('browser.invalid', 'A selector and value are required');
          data = await postWebbridgeCommand('fill', { selector, value }, session, fetch, signal);
        } else data = { success: true };
      } else if (input.tool === 'agent_browser_tab_switch') {
        const target = textArg(input.args, 'tab') ?? input.tab;
        if (target === undefined) throw new BrowserError('browser.target', 'Select a current WebBridge tab id');
        await this.focusWebbridgeTab(live, target, signal);
        data = { success: true };
        tab = target;
        live.observation = undefined;
      } else if (input.tool === 'agent_browser_tab_close') {
        const target = textArg(input.args, 'tab') ?? input.tab;
        if (target === undefined) throw new BrowserError('browser.target', 'Close a current WebBridge tab id');
        await this.focusWebbridgeTab(live, target, signal);
        data = await postWebbridgeCommand('close_tab', {}, session, fetch, signal);
        if (data['closed'] !== true) throw new Error('WebBridge close_tab did not close the current tab');
        if (live.webbridge?.currentTabId === target) {
          const { currentTabId: _omit, ...bridge } = live.webbridge;
          live.webbridge = bridge;
        }
        live.observation = undefined;
        tab = target;
      } else if (input.tool === 'agent_browser_window_new' || input.tool === 'agent_browser_frame_switch') {
        throw new BrowserError('browser.unsupported', 'Kimi WebBridge operates on the main frame only');
      } else throw new BrowserError('browser.unsupported', `Kimi WebBridge has no mapping for ${input.tool}`);
      live.status = { ...live.status, state: live.admitting ? 'ready' : 'stopping', currentCall: undefined, checkedAt: new Date().toISOString() };
      return { browser: input.browser, generation: live.status.generation, executionHost: live.status.executionHost,
        runtimeSession: session, tab, frame: input.frame ?? 'main', result: webbridgeResult(data) };
    } catch (error) { this.raiseWebbridge(live, error, signal); }
  }

  private async backend(live: LiveBrowser): Promise<BrowserBackend> {
    if (live.backend === undefined) {
      live.backend = await this.factory.open(live.connection);
      live.status = { ...live.status, runtimeSession: live.backend.session, driverVersion: live.backend.version, profilePath: live.backend.profilePath };
    }
    return live.backend;
  }

  private call(live: LiveBrowser, tool: string, args: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<MCPToolResult> {
    const backend = live.backend;
    if (backend === undefined) throw new BrowserError('browser.disconnected', 'Browser backend is not connected');
    const extraArgs = ['--pin-tab'];
    if (live.connection.type === 'agent-browser-profile') {
      extraArgs.push('--profile', backend.profilePath!);
      if (live.connection.executablePath !== undefined) extraArgs.push('--executable-path', live.connection.executablePath);
    } else if (live.connection.type === 'agent-browser-cdp') extraArgs.push('--cdp', live.connection.endpointSecret);
    else throw new BrowserError('browser.unsupported', 'The official extension does not use agent-browser commands');
    signal?.throwIfAborted();
    return backend.client.callTool(tool, { ...args, session: backend.session, namespace: backend.namespace, extraArgs, timeoutMs: 120_000 });
  }

  private async readTabs(live: LiveBrowser, signal?: AbortSignal): Promise<readonly BrowserTab[]> {
    const result = await this.call(live, 'agent_browser_tab_list', {}, signal);
    this.assertSuccess(result);
    const tabs = browserResponse(result).data?.['tabs'];
    if (!Array.isArray(tabs) || tabs.some((tab) => typeof tab?.targetId !== 'string' || typeof tab?.tabId !== 'string')) {
      throw new BrowserError('browser.execution_failed', 'Browser driver returned invalid tab identities');
    }
    return tabs.map((tab) => ({ tabId: tab.tabId, targetId: tab.targetId,
      title: typeof tab.title === 'string' ? tab.title : undefined, url: typeof tab.url === 'string' ? tab.url : undefined,
      active: typeof tab.active === 'boolean' ? tab.active : undefined, label: typeof tab.label === 'string' ? tab.label : undefined }));
  }

  private assertReady(live: LiveBrowser): void {
    if (!live.connection.enabled) throw new BrowserError('browser.disabled', 'This browser connection is disabled', { details: { reason: 'connection_disabled' } });
    if (!live.admitting || live.status.state !== 'ready') throw new BrowserError('browser.disconnected', `Browser connection is ${live.status.state}; explicitly connect it before operating`);
  }

  private assertSuccess(result: MCPToolResult): void {
    const response = browserResponse(result);
    if (result.isError || response.success !== true) throw new BrowserError('browser.execution_failed', response.error ?? 'Browser driver did not confirm the operation');
  }

  private fail(live: LiveBrowser, error: unknown, unconfirmed: boolean): void {
    live.admitting = false;
    live.egoActive?.clear();
    const message = error instanceof Error ? error.message : String(error);
    const endpoint = live.connection.type === 'agent-browser-cdp' ? live.connection.endpointSecret : undefined;
    live.observation = undefined;
    live.target = undefined;
    const recovery = error instanceof BrowserError && error.code === 'browser.requires_action' ? 'requires_action'
      : error instanceof BrowserError && error.code === 'browser.unsupported' ? 'unsupported' : undefined;
    const concealEndpoint = endpoint !== undefined && !(error instanceof BrowserError && error.code === 'browser.version');
    live.status = { ...live.status, state: recovery ?? (unconfirmed && live.backend !== undefined ? 'unconfirmed' : 'failed'), currentCall: undefined,
      failure: { code: error instanceof BrowserError ? error.code : 'browser.execution_failed', reason: recovery === undefined && unconfirmed && live.backend !== undefined ? 'outcome_unknown' : undefined },
      error: !concealEndpoint || endpoint === undefined ? message : cdpPublicError(endpoint, unconfirmed ? 'The CDP operation failed; endpoint details are withheld. Check the driver and explicitly reveal/edit the endpoint in settings.' : rejectedCdpError(message, endpoint)), checkedAt: new Date().toISOString() };
  }

  private async closeOfficial(live: LiveBrowser): Promise<BrowserStatus> {
    await live.backend!.close();
    live.backend = undefined;
    live.tools = undefined;
    live.observation = undefined;
    live.target = undefined;
    live.status = { ...live.status, state: 'disconnected', generation: live.status.generation + 1, error: undefined, failure: undefined, checkedAt: new Date().toISOString() };
    return { ...live.status };
  }

  private daemonStopped(info: { readonly success?: boolean; readonly data?: Record<string, unknown> }, oldPid: number | undefined): boolean {
    const data = info.data;
    let oldPidAlive = oldPid !== undefined;
    if (oldPid !== undefined) {
      try { process.kill(oldPid, 0); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') oldPidAlive = false; }
    }
    return info.success === true && data?.['active'] === false && data['pid'] === null && data['runtime'] === null && !oldPidAlive;
  }

  private async confirmStopped(live: LiveBrowser): Promise<BrowserStatus> {
    const backend = live.backend;
    if (backend === undefined) return { ...live.status };
    if (backend.official !== undefined) return this.closeOfficial(live);
    const generation = live.status.generation;
    const info = browserResponse(await this.call(live, 'agent_browser_session_info', {}));
    if (this.daemonStopped(info, live.oldPid)) await this.markDaemonStopped(live, backend, generation);
    return { ...live.status };
  }

  private async markDaemonStopped(
    live: LiveBrowser,
    backend: BrowserBackend,
    generation: number,
    gate?: { readonly open: boolean },
  ): Promise<void> {
    await backend.close();
    if (gate?.open === false || live.backend !== backend || live.status.generation !== generation) return;
    live.backend = undefined;
    live.tools = undefined;
    live.captures = undefined;
    live.target = undefined;
    live.observation = undefined;
    live.status = { ...live.status, state: 'disconnected', generation: generation + 1, error: undefined, failure: undefined, checkedAt: new Date().toISOString() };
  }

  private limit<T>(work: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | 'timeout'> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const onAbort = (): void => finish(() => reject(signal?.reason ?? new Error('The browser check was cancelled')));
      const finish = (settle: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        settle();
      };
      timer = setTimeout(() => finish(() => resolve('timeout')), ms);
      timer.unref?.();
      if (signal?.aborted === true) { onAbort(); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      work.then((value) => finish(() => resolve(value)), (error: unknown) => finish(() => reject(error)));
    });
  }

  private async executionVerdict(live: LiveBrowser, signal: AbortSignal | undefined, gate: { open: boolean }): Promise<'stopped' | 'alive'> {
    const backend = live.backend;
    const generation = live.status.generation;
    if (backend === undefined) {
      if (gate.open) live.status = { ...live.status, state: 'disconnected', generation: generation + 1, error: undefined, failure: undefined, checkedAt: new Date().toISOString() };
      return 'stopped';
    }
    if (backend.official !== undefined) {
      await backend.official.tabs(undefined, signal);
      return 'alive';
    }
    const info = browserResponse(await this.call(live, 'agent_browser_session_info', {}, signal));
    if (this.daemonStopped(info, live.oldPid)) {
      await this.markDaemonStopped(live, backend, generation, gate);
      return 'stopped';
    }
    if (info.success === true && info.data?.['active'] === true) return 'alive';
    throw new BrowserError('browser.execution_failed', 'Browser check did not confirm the execution state');
  }

  private async resumeLiveDaemon(live: LiveBrowser, signal?: AbortSignal): Promise<BrowserStatus | undefined> {
    if (live.backend === undefined || live.backend.official !== undefined) return undefined;
    if (live.status.failure?.reason !== 'outcome_unknown') return undefined;
    if (await this.usesWebbridge(live.connection)) return undefined;
    try {
      const info = browserResponse(await this.call(live, 'agent_browser_session_info', {}, signal));
      if (info.success !== true || info.data?.['active'] !== true) return undefined;
      await this.readTabs(live, signal);
    } catch (error) {
      if (signal?.aborted === true && error === signal.reason) throw error;
      this.fail(live, error, true);
      return { ...live.status };
    }
    live.target = undefined;
    live.observation = undefined;
    live.admitting = true;
    live.status = { ...live.status, state: 'ready', generation: live.status.generation + 1, currentCall: undefined,
      checkedAt: new Date().toISOString(), error: undefined, failure: undefined };
    return { ...live.status };
  }

  private async recheckUnconfirmed(live: LiveBrowser, signal?: AbortSignal): Promise<BrowserStatus> {
    signal?.throwIfAborted();
    const gate = { open: true };
    try {
      const verdict = await this.limit(this.executionVerdict(live, signal, gate), UNCONFIRMED_RECHECK_MS, signal);
      gate.open = false;
      if (verdict === 'timeout') {
        live.status = { ...live.status, state: 'unconfirmed', currentCall: undefined, checkedAt: new Date().toISOString(),
          failure: { code: 'browser.execution_failed', reason: 'outcome_unknown' },
          error: 'The browser check timed out. The previous command was not replayed and the browser was left running.' };
        return { ...live.status };
      }
      if (verdict === 'stopped') return { ...live.status };
      live.observation = undefined;
      live.target = undefined;
      live.admitting = false;
      live.status = { ...live.status, state: 'idle', generation: live.status.generation + 1, currentCall: undefined, checkedAt: new Date().toISOString(),
        failure: { code: 'browser.execution_failed', reason: 'outcome_unknown' },
        error: 'The browser is still running. The timed-out command was not replayed. Connect again and select the tab before the next action.' };
      return { ...live.status };
    } catch (error) {
      gate.open = false;
      if (signal?.aborted === true) throw error;
      live.status = { ...live.status, state: 'unconfirmed', currentCall: undefined, checkedAt: new Date().toISOString(),
        failure: { code: 'browser.execution_failed', reason: 'outcome_unknown' },
        error: 'The browser check did not confirm the execution state. The previous command was not replayed and the browser was left running.' };
      return { ...live.status };
    }
  }

  private egoOperational(live: LiveBrowser): boolean {
    return live.admitting && (live.status.state === 'ready' || live.status.state === 'running');
  }

  private assertEgoReady(live: LiveBrowser): void {
    if (!live.connection.enabled) throw new BrowserError('browser.disabled', 'This browser connection is disabled', { details: { reason: 'connection_disabled' } });
    if (!this.egoOperational(live)) throw new BrowserError('browser.disconnected', `Browser connection is ${live.status.state}; explicitly connect it before operating`);
  }

  private egoActiveCalls(live: LiveBrowser): Map<symbol, NonNullable<BrowserStatus['currentCall']>> {
    live.egoActive ??= new Map();
    return live.egoActive;
  }

  private egoNextActive(live: LiveBrowser): NonNullable<BrowserStatus['currentCall']> | undefined {
    return live.egoActive?.values().next().value;
  }

  private async egoProbe(
    id: string,
    signal: AbortSignal | undefined,
    connect: boolean,
    startedGeneration = this.connections.get(id)?.status.generation ?? 0,
  ): Promise<BrowserStatus> {
    const live = await this.live(id);
    await this.assertAdmission(live);
    signal?.throwIfAborted();
    if (live.status.generation !== startedGeneration) return { ...live.status };
    if (connect && this.egoOperational(live)) return { ...live.status };
    try {
      const probed = await this.ego.probe(live.connection, signal);
      if (live.status.generation !== startedGeneration) return { ...live.status };
      const checkedAt = new Date().toISOString();
      if (probed.kind === 'ready') {
        if (connect) {
          if (this.egoOperational(live)) return { ...live.status };
          live.admitting = true;
          live.egoActive?.clear();
          this.ego.arm(id);
          live.status = {
            ...live.status,
            state: 'ready',
            generation: live.status.generation + 1,
            currentCall: undefined,
            checkedAt,
            error: undefined,
            failure: undefined,
          };
          return { ...live.status };
        }
        const activeCall = this.egoNextActive(live);
        const running = live.admitting && activeCall !== undefined;
        live.status = {
          ...live.status,
          state: running ? 'running' : live.admitting ? 'ready' : live.status.state === 'failed' ? 'idle' : live.status.state,
          currentCall: running ? live.status.currentCall ?? activeCall : undefined,
          checkedAt,
          error: undefined,
          failure: undefined,
        };
        return { ...live.status };
      }
      live.admitting = false;
      live.egoActive?.clear();
      const onboarding = probed.kind === 'onboarding';
      const choose = probed.kind === 'choose' || probed.kind === 'missing';
      live.status = { ...live.status, state: onboarding || choose ? 'requires_action' : 'failed', currentCall: undefined, checkedAt,
        failure: { code: onboarding || choose ? 'browser.requires_action' : 'browser.execution_failed' },
        error: onboarding ? 'Please complete the onboarding process first' : choose ? probed.kind === 'missing' ? 'Ego Lite is not installed' : 'Choose one Ego Lite CLI path' : egoNotReadyMessage(probed.output) };
      return { ...live.status };
    } catch (error) {
      if (signal?.aborted && error === signal.reason) throw error;
      if (live.status.generation !== startedGeneration) return { ...live.status };
      this.fail(live, error, false);
      return { ...live.status };
    }
  }

  private async egoTabs(id: string, signal: AbortSignal | undefined, context?: BrowserRequestContext): Promise<readonly BrowserTab[]> {
    const liveBefore = this.connections.get(id);
    const stopBefore = liveBefore?.admitting ? this.ego.currentStopSignal(id) : undefined;
    const genBefore = liveBefore?.status.generation;
    const live = await this.live(id);
    await this.assertAdmission(live);
    if (stopBefore?.aborted || (genBefore !== undefined && live.status.generation !== genBefore)) {
      throw new BrowserError('browser.disconnected', 'Ego Lite connection was disconnected');
    }
    if (context?.expectedGeneration !== undefined && live.status.generation !== context.expectedGeneration) {
      throw new BrowserError('browser.disconnected', 'Ego Lite connection was disconnected');
    }
    this.assertEgoReady(live);
    if (context?.sessionDir === undefined) throw new BrowserError('browser.invalid', 'Ego Lite tabs need the agent session directory');
    const started = live.status;
    const stopSignal = stopBefore ?? this.ego.currentStopSignal(live.connection.id);
    const ran = await this.ego.runAgent({
      connection: live.connection,
      sessionDir: context.sessionDir,
      sessionId: context.caller.sessionId,
      agentId: context.caller.agentId,
      place: this.placeIdentity(),
      executionHost: live.status.executionHost,
      explicitProfileId: context.profileId,
      selectedProfileId: context.selectedProfileId,
      resolvedProfileId: context.resolvedProfileId,
      body: egoTabBody('list'),
      signal,
      stopSignal,
    });
    if (live.status.generation !== started.generation) throw new BrowserError('browser.disconnected', 'Ego Lite connection was disconnected');
    if (ran.result.code !== 0 || ran.tabs === undefined) throw new BrowserError('browser.execution_failed', 'Ego Lite did not return tabs');
    if (live.admitting && live.status.error === started.error && live.status.failure === started.failure) live.status = { ...live.status, error: undefined, failure: undefined };
    return ran.tabs;
  }

  private async egoInvoke(input: BrowserInvocation, signal?: AbortSignal): Promise<BrowserInvocationResult> {
    const liveBefore = this.connections.get(input.browser);
    const stopBefore = liveBefore?.admitting ? this.ego.currentStopSignal(input.browser) : undefined;
    const genBefore = liveBefore?.status.generation;
    const live = await this.live(input.browser);
    await this.assertAdmission(live);
    if (stopBefore?.aborted || (genBefore !== undefined && live.status.generation !== genBefore)) {
      throw new BrowserError('browser.disconnected', 'Ego Lite connection was disconnected');
    }
    input.assertToolAllowed?.();
    signal?.throwIfAborted();
    const explicitProfileId = input.profileId ?? input.requestContext?.profileId;
    const selectedProfileId = input.selectedProfileId ?? input.requestContext?.selectedProfileId;
    const resolvedProfileId = input.resolvedProfileId ?? input.requestContext?.resolvedProfileId;
    const actualConfiguredProfileId = live.connection.type === 'ego-lite' ? (live.connection.profileId?.trim() || undefined) : undefined;
    if (input.expectedTarget !== undefined) {
      const actualSshHost = live.connection.type === 'ego-lite' ? (live.connection.sshHost?.trim() || undefined) : undefined;
      const actualServerName = live.connection.type === 'ego-lite' ? (live.connection.serverName?.trim() || undefined) : undefined;
      const expectedSshHost = input.expectedTarget.sshHost?.trim() || undefined;
      const expectedServerName = input.expectedTarget.serverName?.trim() || undefined;
      const effectiveProfileId = explicitProfileId?.trim() || selectedProfileId?.trim() || actualConfiguredProfileId || resolvedProfileId?.trim() || undefined;
      const expectedConfigured = input.expectedTarget.configuredProfileId;
      const expectedProfile = input.expectedTarget.profileId;
      const expectedTab = input.expectedTarget.tab;
      const expectedPageInstance = input.expectedTarget.pageInstance;
      if (
        actualSshHost !== expectedSshHost
        || actualServerName !== expectedServerName
        || (expectedConfigured !== undefined && (actualConfiguredProfileId ?? null) !== (expectedConfigured === null ? null : (expectedConfigured.trim() || null)))
        || (expectedProfile !== undefined && (effectiveProfileId ?? null) !== (expectedProfile === null ? null : (expectedProfile.trim() || null)))
        || (input.expectedTarget.generation !== undefined && live.status.generation !== input.expectedTarget.generation)
        || (expectedTab !== undefined && (input.tab ?? null) !== expectedTab)
        || (expectedPageInstance !== undefined && (input.pageInstance ?? null) !== expectedPageInstance)
      ) {
        throw new BrowserError('browser.requires_action', 'Ego Lite connection target changed after approval; retry the call to re-approve against the updated target.');
      }
    }
    if (input.tool === 'agent_browser_window_new' || /^agent_browser_(?:window_|frame_)/.test(input.tool)) {
      throw new BrowserError('browser.unsupported', 'The Ego Lite Page API has no window or frame method');
    }
    this.assertEgoReady(live);
    if (input.generation !== undefined && input.generation !== live.status.generation) {
      throw new BrowserError('browser.target', 'Browser connection was reconnected; select a tab and observe it again');
    }
    const sessionDir = input.requestContext?.sessionDir;
    if (sessionDir === undefined) throw new BrowserError('browser.invalid', 'Ego Lite scripts need the session directory');
    const action = input.tool === 'agent_browser_tab_new' ? 'open' : input.tool === 'agent_browser_tab_switch' ? 'select' : input.tool === 'agent_browser_tab_close' ? 'close' : input.tool === 'browser__ego_run' ? 'script' : undefined;
    if (action === undefined) throw new BrowserError('browser.unsupported', `Ego Lite does not run ${input.tool}`);
    const label = action === 'open' || action === 'script' ? input.tab : textArg(input.args, 'tab') ?? input.tab;
    const body = action === 'script' ? textArg(input.args, 'script') : egoTabBody(action);
    if (body === undefined || body === '') throw new BrowserError('browser.invalid', 'Ego Lite script is required');
    const timeoutArg = input.args['timeoutMs'];
    const timeoutMs = typeof timeoutArg === 'number' && Number.isFinite(timeoutArg) && timeoutArg > 0 ? timeoutArg : undefined;
    const started = live.status;
    const startedGeneration = started.generation;
    const stopSignal = stopBefore ?? this.ego.currentStopSignal(live.connection.id);
    const callToken = Symbol('ego-call');
    const activeCall = { ...input.caller, tool: input.tool, tab: label };
    this.egoActiveCalls(live).set(callToken, activeCall);
    live.status = { ...live.status, state: 'running', currentCall: activeCall };
    const expectedSpaceId: string | null | undefined = input.expectedTarget?.spaceId === null
      ? null
      : (typeof input.expectedTarget?.spaceId === 'string' ? input.expectedTarget.spaceId : input.spaceId);
    if (expectedSpaceId === null && input.spaceId !== undefined) {
      throw new BrowserError('browser.requires_action', 'Ego Lite space appeared after approval; retry the call to re-approve against the updated target.', {
        details: { reason: 'space_changed', expectedSpaceId: null, actualSpaceId: input.spaceId },
      });
    }
    const expectedProfileId = explicitProfileId === undefined
      && selectedProfileId === undefined
      && actualConfiguredProfileId === undefined
      && typeof input.expectedTarget?.profileId === 'string'
      ? input.expectedTarget.profileId
      : undefined;
    const expectedPageInstance = typeof input.expectedTarget?.pageInstance === 'string'
      ? input.expectedTarget.pageInstance
      : input.pageInstance;
    try {
      const ran = await this.ego.runAgent({
        connection: live.connection,
        sessionDir,
        sessionId: input.caller.sessionId,
        agentId: input.caller.agentId,
        place: this.placeIdentity(),
        executionHost: live.status.executionHost,
        explicitProfileId,
        selectedProfileId,
        resolvedProfileId,
        expectedProfileId,
        expectedSpaceId,
        pageInstance: action !== 'open' ? expectedPageInstance : undefined,
        label: action !== 'open' ? label : undefined,
        url: action === 'open' ? textArg(input.args, 'url') : undefined,
        body,
        signal,
        stopSignal,
        timeoutMs,
      });
      if (live.status.generation !== startedGeneration) throw new BrowserError('browser.disconnected', 'Ego Lite connection was disconnected');
      if (ran.refused) throw new BrowserError('browser.target', 'Only an agent-opened labeled Ego Lite tab can be closed');
      if (ran.result.code !== 0) throw new BrowserError('browser.execution_failed', ran.result.stderr.trim() || ran.result.stdout.trim() || 'Ego Lite script failed');
      live.egoActive?.delete(callToken);
      const nextCall = this.egoNextActive(live);
      if (live.admitting) {
        const sameFailure = live.status.error === started.error && live.status.failure === started.failure;
        live.status = {
          ...live.status,
          state: nextCall !== undefined ? 'running' : 'ready',
          currentCall: nextCall,
          checkedAt: new Date().toISOString(),
          ...(sameFailure ? { error: undefined, failure: undefined } : {}),
        };
      } else if (live.status.state === 'running') {
        live.status = {
          ...live.status,
          state: nextCall !== undefined ? 'running' : 'stopping',
          currentCall: nextCall,
        };
      }
      return {
        browser: input.browser,
        generation: live.status.generation,
        executionHost: live.status.executionHost,
        runtimeSession: ran.binding.spaceId ?? ran.binding.name,
        tab: ran.pageLabel ?? label,
        ...(ran.profileId !== undefined ? { profileId: ran.profileId } : {}),
        ...(ran.binding.spaceId !== undefined ? { spaceId: ran.binding.spaceId } : {}),
        ...(ran.pageInstance !== undefined ? { pageInstance: ran.pageInstance } : {}),
        result: {
          isError: false,
          content: [{ type: 'text', text: egoUserOutput(ran.result) }],
          structuredContent: {
            response: {
              success: true,
              data: {
                label: ran.pageLabel,
                spaceId: ran.binding.spaceId,
                ...(ran.profileId !== undefined ? { profileId: ran.profileId } : {}),
                ...(ran.pageInstance !== undefined ? { pageInstance: ran.pageInstance } : {}),
                shots: ran.shots,
              },
            },
          },
        },
      };
    } catch (error) {
      live.egoActive?.delete(callToken);
      if (live.status.generation !== startedGeneration) throw error;
      const nextCall = this.egoNextActive(live);
      if (signal?.aborted && error === signal.reason) {
        if (live.admitting) {
          live.status = { ...live.status, state: nextCall !== undefined ? 'running' : 'ready', currentCall: nextCall };
        } else if (live.status.state === 'running') {
          live.status = { ...live.status, state: nextCall !== undefined ? 'running' : 'stopping', currentCall: nextCall };
        }
        throw error;
      }
      if (error instanceof BrowserError && error.code !== 'browser.disabled') {
        live.status = {
          ...live.status,
          state: live.admitting ? nextCall !== undefined ? 'running' : 'ready' : 'failed',
          currentCall: live.admitting ? nextCall : undefined,
          error: error.message,
          failure: { code: error.code },
        };
        throw error;
      }
      this.fail(live, error, false);
      throw error;
    }
  }

  private async commandCheck(id: string, signal?: AbortSignal): Promise<BrowserStatus> {
    const live = await this.live(id);
    return this.enqueue(live, async () => {
      await this.assertAdmission(live);
      signal?.throwIfAborted();
      if (live.status.state === 'unconfirmed') return this.commandRecheck(live);
      const bridge = await readWebbridgeStatus();
      const checkedAt = new Date().toISOString();
      try { assertWebbridgeAvailable(bridge); }
      catch (error) {
        const wasReady = live.admitting && live.status.state === 'ready';
        live.admitting = false;
        this.clearCommandTargets(live);
        live.status = { ...live.status, state: 'disconnected', generation: wasReady ? live.status.generation + 1 : live.status.generation,
          checkedAt, currentCall: undefined, error: webbridgeFailureText(error), failure: { code: 'browser.disconnected' } };
        return { ...live.status };
      }
      if (live.status.state === 'ready' || live.status.state === 'failed' || live.status.state === 'disconnected') {
        live.status = { ...live.status, state: live.admitting ? 'ready' : 'idle', checkedAt, currentCall: undefined,
          error: undefined, failure: undefined, driverVersion: bridge.version };
        return { ...live.status };
      }
      live.status = { ...live.status, checkedAt, driverVersion: bridge.version };
      return { ...live.status };
    }, signal);
  }

  private async commandRecheck(live: LiveBrowser): Promise<BrowserStatus> {
    const bridge = await readWebbridgeStatus();
    const checkedAt = new Date().toISOString();
    this.clearCommandTargets(live);
    live.admitting = false;
    if (bridge?.running !== true) {
      live.status = { ...live.status, state: 'unconfirmed', checkedAt, currentCall: undefined,
        failure: { code: 'browser.execution_failed', reason: 'outcome_unknown' },
        error: 'WebBridge did not confirm the execution state. The previous command was not replayed.' };
      return { ...live.status };
    }
    live.status = { ...live.status, state: 'idle', generation: live.status.generation + 1, checkedAt, currentCall: undefined,
      failure: { code: 'browser.execution_failed', reason: 'outcome_unknown' },
      error: 'The previous command was not replayed. Connect again before the next action.' };
    return { ...live.status };
  }

  private async commandConnect(id: string, signal?: AbortSignal): Promise<BrowserStatus> {
    const live = await this.live(id);
    await this.assertAdmission(live);
    return this.enqueue(live, async () => {
      await this.assertAdmission(live);
      if (live.status.state === 'unconfirmed' || live.status.state === 'stopping') {
        throw new BrowserError('browser.busy', 'The previous command outcome is unconfirmed; check or disconnect before reconnecting');
      }
      if (live.status.state === 'ready') return { ...live.status };
      live.status = { ...live.status, state: 'connecting' };
      try {
        signal?.throwIfAborted();
        const session = webbridgeCommandSession(id);
        const data = await sendWebbridgeCommand({ action: 'list_tabs', args: {}, session, signal });
        commandTabsFromData(data);
        live.admitting = true;
        live.tools = webbridgeCommandCatalog();
        live.status = { ...live.status, state: 'ready', generation: live.status.generation + 1, runtimeSession: session,
          checkedAt: new Date().toISOString(), error: undefined, failure: undefined };
      } catch (error) {
        if (signal?.aborted === true && !(error instanceof WebbridgeCommandError)) {
          live.status = { ...live.status, state: 'idle', currentCall: undefined };
          throw error;
        }
        this.commandFail(live, error);
      }
      return { ...live.status };
    }, signal);
  }

  private async commandDisconnect(id: string, signal?: AbortSignal): Promise<BrowserStatus> {
    const live = await this.live(id);
    signal?.throwIfAborted();
    live.admitting = false;
    return this.enqueue(live, async () => {
      live.tools = undefined;
      this.clearCommandTargets(live);
      live.status = { ...live.status, state: 'disconnected', generation: live.status.generation + 1, currentCall: undefined,
        checkedAt: new Date().toISOString(), error: undefined, failure: undefined };
      return { ...live.status };
    }, signal);
  }

  private async commandListTabs(id: string, signal?: AbortSignal, caller?: BrowserCaller): Promise<readonly BrowserTab[]> {
    const live = await this.live(id);
    return this.enqueue(live, async () => {
      await this.assertAdmission(live);
      this.assertReady(live);
      try {
        const data = await sendWebbridgeCommand({ action: 'list_tabs', args: {}, session: webbridgeCommandSession(id, caller), signal });
        return commandTabsFromData(data);
      } catch (error) {
        this.commandFail(live, error);
        throw this.commandError(error);
      }
    }, signal);
  }

  private commandResult(live: LiveBrowser, session: string, input: BrowserInvocation, data: Record<string, unknown>, tab: string | undefined): BrowserInvocationResult {
    return { browser: input.browser, generation: live.status.generation, executionHost: live.status.executionHost,
      runtimeSession: session, tab, frame: input.frame,
      result: { isError: false, content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: { response: { success: true, data } } } };
  }

  private async commandInvoke(input: BrowserInvocation, signal?: AbortSignal): Promise<BrowserInvocationResult> {
    const live = await this.live(input.browser);
    await this.assertAdmission(live);
    input.assertToolAllowed?.();
    return this.enqueue(live, async () => {
      await this.assertAdmission(live);
      input.assertToolAllowed?.();
      this.assertReady(live);
      if (input.generation !== undefined && input.generation !== live.status.generation) {
        throw new BrowserError('browser.target', 'Browser connection was reconnected; select a tab and observe it again');
      }
      if ((input.frame !== undefined && input.frame !== 'main') || /^agent_browser_(?:window_|frame_)/.test(input.tool)) {
        throw new BrowserError('browser.unsupported', 'The WebBridge command connection has no window or frame method');
      }
      const binding = JSON.stringify([input.caller.sessionId, input.caller.agentId, input.tab, input.frame ?? 'main', live.status.generation]);
      const refs = elementRefs(input.args);
      const knownRefs = live.commandObservations?.get(binding);
      if (refs.length > 0 && (knownRefs === undefined || refs.some((ref) => !knownRefs.has(ref)))) {
        throw new BrowserError('browser.target', 'Element references no longer belong to this agent/tab/frame observation; take a fresh snapshot');
      }
      const session = webbridgeCommandSession(live.connection.id, input.caller);
      const bound = this.commandTabOf(live, input.caller);
      live.status = { ...live.status, state: 'running', currentCall: { ...input.caller, tool: input.tool, tab: input.tab } };
      try {
        signal?.throwIfAborted();
        let data: Record<string, unknown>;
        let target = input.tab;
        if (input.tool === 'agent_browser_tab_switch' || input.tool === 'agent_browser_tab_close') {
          const requested = textArg(input.args, 'tab') ?? input.tab;
          const numeric = requested === undefined ? undefined : commandTabIdFromToken(requested);
          if (numeric === undefined || requested !== bound) {
            throw new BrowserError('browser.unsupported', input.tool === 'agent_browser_tab_close'
              ? 'The WebBridge command protocol closes this caller\'s current tab only. This tab id is not that tab, and it was not closed.'
              : 'The WebBridge command protocol cannot select a tab by id. find_tab matches a URL and can hit a different tab, so this tab was not selected.');
          }
          if (input.tool === 'agent_browser_tab_close') {
            data = await sendWebbridgeCommand({ action: 'close_tab', args: {}, session, signal });
            this.dropCallerCommand(live, input.caller);
          } else data = { tabId: numeric };
          target = requested;
        } else {
          const mapped = webbridgeCommandForTool(input.tool, input.args);
          if (mapped.kind === 'unsupported') throw new BrowserError('browser.unsupported', `WebBridge command does not run ${input.tool}`);
          if (mapped.kind === 'invalid') throw new BrowserError('browser.invalid', mapped.message);
          const reusesCurrentTab = mapped.action === 'navigate' && mapped.args['newTab'] !== true;
          if (commandUsesBoundTab(input.tool) || reusesCurrentTab) {
            if (bound === undefined) throw new BrowserError('browser.target', 'Open a WebBridge tab with navigate before this action. The command bridge uses that caller\'s tab and does not take a tab id on the action.');
            if (input.tab !== bound) throw new BrowserError('browser.target', 'This action stays on the WebBridge command tab this caller opened. Pass that same tab id.');
          }
          data = await sendWebbridgeCommand({ action: mapped.action, args: mapped.args, session, signal });
          if (mapped.action === 'snapshot') data = commandSnapshotData(data);
          if (mapped.action === 'navigate') {
            this.dropCallerCommand(live, input.caller);
            try { target = commandTabTokenFromWire(data['tabId']); }
            catch (error) {
              if (!(error instanceof WebbridgeCommandError)) throw error;
              throw new BrowserError('browser.target', 'WebBridge navigate did not return a command tab id');
            }
            live.commandTabs ??= new Map();
            const callerKey = this.commandCallerKey(input.caller);
            live.commandTabs.delete(callerKey);
            live.commandTabs.set(callerKey, target);
            while (live.commandTabs.size > 256) {
              const oldest = live.commandTabs.keys().next().value;
              if (oldest === undefined) break;
              live.commandTabs.delete(oldest);
            }
          } else if (mapped.action === 'close_session') {
            this.dropCallerCommand(live, input.caller);
          }
        }
        if (input.tool === 'agent_browser_snapshot') {
          const returned = data['refs'];
          live.commandObservations ??= new Map();
          live.commandObservations.delete(binding);
          live.commandObservations.set(binding, new Set(returned !== null && typeof returned === 'object' ? Object.keys(returned).map((ref) => ref.replace(/^@/, '')) : []));
          while (live.commandObservations.size > 256) {
            const oldest = live.commandObservations.keys().next().value;
            if (oldest === undefined) break;
            live.commandObservations.delete(oldest);
          }
        } else if (refs.length > 0 || /agent_browser_(?:open|eval|tab_|end_session)/.test(input.tool)) live.commandObservations?.delete(binding);
        live.status = { ...live.status, state: live.admitting ? 'ready' : 'stopping', currentCall: undefined, checkedAt: new Date().toISOString() };
        return this.commandResult(live, session, input, data, target);
      } catch (error) {
        if (signal?.aborted === true && !(error instanceof WebbridgeCommandError) && !(error instanceof BrowserError)) {
          live.status = { ...live.status, state: live.admitting ? 'ready' : live.status.state, currentCall: undefined };
          throw error;
        }
        if (error instanceof BrowserError && (error.code === 'browser.unsupported' || error.code === 'browser.target' || error.code === 'browser.invalid')) {
          live.status = { ...live.status, state: live.admitting ? 'ready' : live.status.state, currentCall: undefined };
          throw error;
        }
        this.commandFail(live, error);
        throw this.commandError(error);
      }
    }, signal);
  }

  private commandError(error: unknown): BrowserError {
    if (error instanceof BrowserError) return error;
    const lost = error instanceof WebbridgeCommandError && error.kind === 'lost';
    return new BrowserError('browser.execution_failed', error instanceof Error ? error.message : String(error), lost ? { details: { reason: 'outcome_unknown' } } : undefined);
  }

  private commandCallerKey(caller: BrowserCaller): string {
    return `${caller.sessionId}\0${caller.agentId}`;
  }

  private commandTabOf(live: LiveBrowser, caller: BrowserCaller): string | undefined {
    return live.commandTabs?.get(this.commandCallerKey(caller));
  }

  private clearCommandTargets(live: LiveBrowser): void {
    live.observation = undefined;
    live.target = undefined;
    live.commandTabs = undefined;
    live.commandObservations = undefined;
  }

  private dropCallerCommand(live: LiveBrowser, caller: BrowserCaller): void {
    live.commandTabs?.delete(this.commandCallerKey(caller));
    if (live.commandObservations === undefined) return;
    const prefix = `${JSON.stringify([caller.sessionId, caller.agentId]).slice(0, -1)},`;
    for (const key of live.commandObservations.keys()) {
      if (key.startsWith(prefix)) live.commandObservations.delete(key);
    }
  }

  private commandFail(live: LiveBrowser, error: unknown): void {
    live.admitting = false;
    this.clearCommandTargets(live);
    const lost = error instanceof WebbridgeCommandError && error.kind === 'lost';
    live.status = { ...live.status, state: lost ? 'unconfirmed' : 'failed', currentCall: undefined,
      failure: { code: error instanceof BrowserError ? error.code : 'browser.execution_failed', reason: lost ? 'outcome_unknown' : undefined },
      error: error instanceof Error ? error.message : String(error), checkedAt: new Date().toISOString() };
  }

  async endTurn(caller: BrowserCaller, turnId?: number): Promise<void> {
    for (const live of this.connections.values()) {
      await this.enqueue(live, async () => {
        if (live.backend?.official === undefined) return;
        try { await live.backend.official.endTurn(caller, turnId); }
        catch (error) { this.fail(live, error, true); }
      });
    }
  }

  async releaseAgent(caller: BrowserCaller, sessionDir?: string): Promise<void> {
    for (const live of this.connections.values()) {
      if (live.connection.type === 'webbridge-command') {
        this.dropCallerCommand(live, caller);
      }
    }
    if (caller.agentId === 'main' || caller.agentId === '' || sessionDir === undefined || sessionDir === '') return;
    if (!this.featureEnabled()) return;
    let bindings: Awaited<ReturnType<EgoBrowserRuntime['readBindingsForAgent']>>;
    try {
      bindings = await this.ego.readBindingsForAgent(sessionDir, caller.agentId, { throwOnError: true });
    } catch (error) {
      this.warn('Failed to read Ego Lite space bindings while releasing subagent', {
        agentId: caller.agentId,
        sessionDir,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const verified = bindings.filter((entry) => entry.binding.bindingKey !== undefined && entry.binding.agentId === caller.agentId);
    if (verified.length === 0) return;
    const listed = await this.store.list();
    if (listed.disabledSources?.includes('ego-lite') === true) return;
    const connectionIds = [...new Set(verified.map((entry) => entry.binding.connectionId))];
    for (const connectionId of connectionIds) {
      let connection: BrowserResolvedConnection;
      try {
        connection = await this.store.resolve(connectionId);
      } catch {
        continue;
      }
      if (connection.type !== 'ego-lite' || !connection.enabled) continue;
      if (!browserOperationAllowed(listed.allowedBrowsers, connection.id)) continue;
      try {
        await this.ego.cleanupAgent({ connection, sessionDir, agentId: caller.agentId });
      } catch (error) {
        this.warn('Failed to clean up Ego Lite spaces for released subagent', {
          connectionId,
          agentId: caller.agentId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.connections].map(async ([id, live]) => {
      live.admitting = false;
      try { await this.disconnect(id); }
      finally { await live.backend?.close(); }
    }));
  }
}

registerScopedService(LifecycleScope.App, IBrowserControlService, BrowserControlService, ScopeActivation.OnDemand, 'browser');
