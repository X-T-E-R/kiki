import { Disposable } from '#/_base/di/lifecycle';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import path from 'node:path';
import { join } from 'pathe';
import { ScopeActivation, registerScopedService } from '#/_base/di/scope';
import { ILogService } from '#/_base/log/log';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { ICapabilityService } from '#/app/capability/capability';
import type { CapabilityStatus } from '#/app/capability/types';
import { runCommand } from '#/app/capability/host';
import { windowsPowerShellPath } from '#/app/capability/entries/kimiCu';
import { codexBridgeInstallState, codexBridgeResourcePaths, installCodexBridge, installedBrowserChrome } from '#/app/capability/entries/browserResourceStore';
import { ConfigTarget, IConfigService } from '#/app/config/config';
import { EXPERIMENTAL_SECTION, IFlagService } from '#/app/flag/flag';
import { IPluginService } from '#/app/plugin/plugin';
import { readDefaultPluginCatalog } from '#/app/plugin/defaultCatalog';
import { isRecognizedWebbridgePluginSource } from '#/app/plugin/prerequisites';
import { LifecycleScope } from '#/app/scopes';
import { IHostFileSystem } from '#/os/interface/hostFileSystem';
import { IHostProcessService } from '#/os/interface/hostProcess';
import { IBrowserControlService, type BrowserStatus } from './browser';
import { browserResponse } from './browserControlService';
import { IBrowserConnectionStore } from './browserConnectionStore';
import { BrowserIdSchema, type BrowserResolvedConnection } from './browserConfig';
import { BrowserError } from './errors';
import { IBrowserSetupService, type BrowserPresetId, type BrowserSetupConnectInput, type BrowserSetupOpenInput, type BrowserSetupUpdateInput, type BrowserSetupShortcutInput, type BrowserSetupStatus, type BrowserSetupStep } from './browserSetup';
import { readWebbridgeStatus, probeWebbridgeConnection, WEBBRIDGE_COMMAND_ID } from './browserWebbridge';
import { CODEX_BRIDGE_ADOPTION, codexBridgePipeName, codexBridgeSelection } from './codexBrowser';
import { EgoBrowserRuntime, EgoProbeTimeoutError } from './ego/runtime';
import { EGO_LITE_CONNECTION_ID, EGO_LITE_DOWNLOAD_URL, EGO_ONBOARDING_SENTENCE, egoNotReadyMessage, extractEgoDiagnostic } from './ego/resolveCli';

const KIMI_HELP = 'https://www.kimi.com/en/help/kimi-webbridge/kimi-webbridge-introduction';
const CODEX_HELP = 'https://developers.openai.com/codex/app/chrome-extension';
const CHROME_STORE = 'https://chromewebstore.google.com/detail/kimi-webbridge/fldmhceldgbpfpkbgopacenieobmligc';
const EDGE_STORE = 'https://microsoftedge.microsoft.com/addons/detail/kimi-webbridge/bnlffdbcfnanfbknnlaflhlhkocccckg';
const INDEPENDENT_ID = 'independent-browser';

function sameCliPath(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined || left === '' || right === '') return false;
  return left.replaceAll('\\', '/').toLowerCase() === right.replaceAll('\\', '/').toLowerCase();
}
const SHORTCUT_DESKTOP_FIXTURE = 'KIKI_BROWSER_SHORTCUT_DESKTOP';
const SHORTCUT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'if ($args.Count -ne 1) { throw "Shortcut payload path is required" }',
  '$json = Get-Content -LiteralPath $args[0] -Raw -Encoding UTF8',
  'if ($json.Length -gt 0 -and $json[0] -eq [char]0xFEFF) { $json = $json.Substring(1) }',
  '$payload = $json | ConvertFrom-Json',
  '$desktop = [string]$payload.desktop',
  '$name = [string]$payload.name',
  '$target = [string]$payload.target',
  '$arguments = [string]$payload.arguments',
  "if ([string]::IsNullOrWhiteSpace($desktop) -or -not (Test-Path -LiteralPath $desktop -PathType Container)) { throw 'Desktop folder not found' }",
  "if ([string]::IsNullOrWhiteSpace($name) -or $name -match '[\\\\/:]' -or $name -eq '..' -or $name -eq '.') { throw 'Invalid shortcut name' }",
  "$shortcutName = $name + '.lnk'",
  "if ([System.IO.Path]::GetFileName($shortcutName) -ne $shortcutName) { throw 'Invalid shortcut name' }",
  '$shortcutPath = Join-Path -Path $desktop -ChildPath $shortcutName',
  "$desktopFull = [System.IO.Path]::GetFullPath($desktop).TrimEnd('\\')",
  "$shortcutFull = [System.IO.Path]::GetFullPath($shortcutPath)",
  "if (-not $shortcutFull.StartsWith($desktopFull + '\\', [System.StringComparison]::OrdinalIgnoreCase)) { throw 'Shortcut path escaped the desktop' }",
  '$shell = New-Object -ComObject WScript.Shell',
  'if (Test-Path -LiteralPath $shortcutPath) {',
  '  $existing = $shell.CreateShortcut($shortcutPath)',
  "  $existingTarget = ''",
  '  if ($existing.TargetPath) { $existingTarget = [System.IO.Path]::GetFullPath([string]$existing.TargetPath) }',
  '  $wantedTarget = [System.IO.Path]::GetFullPath($target)',
  '  if ($existingTarget -ne $wantedTarget -or [string]$existing.Arguments -ne $arguments) {',
  '    throw "Existing unrelated shortcut found at $shortcutPath"',
  '  }',
  '}',
  '$created = $shell.CreateShortcut($shortcutPath)',
  '$created.TargetPath = $target',
  '$created.Arguments = $arguments',
  '$created.Save()',
].join('\r\n');

function shortcutStem(name: string): string {
  const stem = name.trim();
  if (stem.length === 0 || stem.length > 240 || stem === '.' || stem === '..' || path.win32.basename(stem) !== stem) {
    throw new BrowserError('browser.invalid', 'Shortcut name must be a single file name on the desktop');
  }
  if (/[<>:"|?*\\/\u0000-\u001F]/.test(stem) || stem.endsWith('.') || stem.endsWith(' ')) {
    throw new BrowserError('browser.invalid', 'Shortcut name must be a single file name on the desktop');
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(stem)) {
    throw new BrowserError('browser.invalid', 'Shortcut name must be a single file name on the desktop');
  }
  return stem;
}

function profileShortcutArguments(profilePath: string): string {
  if (profilePath.length === 0 || /[\0\r\n"]/.test(profilePath)) {
    throw new BrowserError('browser.invalid', 'Browser profile path cannot be stored in a shortcut');
  }
  return `--user-data-dir="${profilePath}"`;
}

function diskUpdateFact(note: string | undefined): { reason: string; detail: string } | undefined {
  if (note === 'webbridge-disk-updated' || note === 'browser-components-updated-on-disk') {
    return { reason: 'disk_updated', detail: 'Files on disk were replaced. A browser or daemon that is already running was not switched.' };
  }
  if (note === 'webbridge-disk-updated-running-daemon-unchanged') {
    return { reason: 'disk_updated_running_unchanged', detail: 'Files on disk were replaced. The running WebBridge daemon was not stopped or switched.' };
  }
  return undefined;
}

const EGO_DETECTION_TIMEOUT_MS = 5_000;
const EGO_DETECTION_FRESH_MS = 30_000;

export class BrowserSetupService extends Disposable implements IBrowserSetupService {
  declare readonly _serviceBrand: undefined;
  private readonly preparing = new Map<BrowserPresetId, Promise<void>>();
  private readonly errors = new Map<BrowserPresetId, string>();
  private readonly checked = new Map<BrowserPresetId, string>();
  private readonly egoRuntime: EgoBrowserRuntime;
  private egoLast: { kind: 'ready' | 'onboarding' | 'not_ready'; cliPath: string; checkedAt: string; diagnostic?: string } | undefined;
  private egoFlight: { key: string; controller: AbortController; work: Promise<void> } | undefined;
  private egoSnapshot: { key: string; status: BrowserSetupStatus; completedAt: number } | undefined;
  private independentConnectionId = INDEPENDENT_ID;

  constructor(
    @ICapabilityService private readonly capabilities: ICapabilityService,
    @IPluginService private readonly plugins: IPluginService,
    @IBrowserControlService private readonly control: IBrowserControlService,
    @IBrowserConnectionStore private readonly connections: IBrowserConnectionStore,
    @IFlagService private readonly flags: IFlagService,
    @IConfigService private readonly config: IConfigService,
    @ILogService private readonly log: ILogService,
    @IBootstrapService private readonly bootstrap: IBootstrapService,
    @IHostProcessService private readonly hostProcess: IHostProcessService,
    @IHostFileSystem private readonly hostFs: IHostFileSystem,
  ) {
    super();
    this.egoRuntime = new EgoBrowserRuntime(hostProcess, hostFs, process.env, process.platform, log);
    this._register({ dispose: async () => {
      const flight = this.egoFlight;
      flight?.controller.abort(new BrowserError('browser.execution_failed', 'Ego Lite detection cancelled'));
      await flight?.work;
    } });
  }

  private disabledSourceStatus(preset: 'kimi-webbridge' | 'independent-browser'): BrowserSetupStatus {
    if (preset === 'kimi-webbridge') {
      return {
        preset, displayName: 'Kimi Browser Extension', controlSurface: 'plugin-skill', pluginId: preset, skill: preset,
        capabilityId: preset, supported: true, executionHost: hostname(), sourceUrl: KIMI_HELP,
        state: 'needs_user_action', reason: 'source_disabled', steps: [], actions: [],
      };
    }
    return {
      preset, displayName: 'Independent browser', controlSurface: 'browser-connection', capabilityId: 'kiki-browser',
      supported: true, executionHost: hostname(), sourceUrl: 'https://github.com/vercel-labs/agent-browser',
      state: 'needs_user_action', reason: 'source_disabled', steps: [], actions: [],
    };
  }

  list(): Promise<{ readonly presets: readonly BrowserSetupStatus[] }> {
    return Promise.all((['kimi-webbridge', 'independent-browser', 'codex-browser', 'ego-lite'] as const).map((preset) => this.status(preset))).then((presets) => ({ presets }));
  }

  async status(preset: BrowserPresetId): Promise<BrowserSetupStatus> {
    if (preset === 'ego-lite') return this.egoStatus();
    if (preset === 'codex-browser') return this.codexStatus();
    if (preset !== 'kimi-webbridge' && preset !== 'independent-browser') throw new BrowserError('browser.invalid', 'Unknown browser setup preset');
    if ((await this.connections.list()).disabledSources?.includes(preset) === true) return this.disabledSourceStatus(preset);
    const capability = await this.capabilities.getCapability(preset === 'kimi-webbridge' ? preset : 'kiki-browser');
    const installing = this.preparing.has(preset) || capability.install.running;
    const error = this.errors.get(preset) ?? capability.install.error;
    if (preset === 'kimi-webbridge') {
      const bridge = await readWebbridgeStatus();
      const steps = this.capabilitySteps(capability);
      if (this.preparing.has(preset)) steps.push({ id: 'plugin', state: 'running', reason: 'preparing_plugin' });
      if (bridge?.versionMismatch === true) steps.push({ id: 'compatibility', state: 'warning', reason: 'version_mismatch' });
      const ready = capability.steps.filter((step) => !step.optional).every((step) => step.state === 'ok') && bridge?.extensionConnected === true;
      const listed = await this.connections.list();
      const command = listed.connections.find((item) => item.id === WEBBRIDGE_COMMAND_ID && item.type === 'webbridge-command')
        ?? listed.connections.find((item) => item.type === 'webbridge-command');
      const commandStatus = command === undefined ? undefined : await this.control.status(command.id);
      const toolConnected = commandStatus?.state === 'ready' || commandStatus?.state === 'running';
      return {
        preset, displayName: 'Kimi Browser Extension', controlSurface: 'plugin-skill', pluginId: preset, skill: preset,
        capabilityId: preset, supported: capability.supported, executionHost: hostname(), sourceUrl: KIMI_HELP,
        state: installing ? 'preparing' : error !== undefined ? 'failed' : !capability.supported ? 'unsupported'
          : ready ? (command === undefined ? this.checked.has(preset) : toolConnected) ? 'connected' : 'ready' : bridge?.running === true ? 'needs_user_action' : 'not_prepared',
        steps, error, checkedAt: ready ? this.checked.get(preset) ?? commandStatus?.checkedAt : undefined,
        connectionId: command?.id, connection: commandStatus,
        actions: installing ? [] : [
          { id: 'prepare' },
          ...(ready ? [{ id: 'open' as const }] : []),
          { id: 'connect' },
          { id: 'update' },
          { id: 'install_extension', url: CHROME_STORE, target: 'chrome' }, { id: 'install_extension', url: EDGE_STORE, target: 'edge' },
          { id: 'open_instructions', url: KIMI_HELP, target: 'documentation' },
        ],
      };
    }
    const connection = (await this.connections.list()).connections.find((item) => item.id === this.independentConnectionId);
    const status = connection === undefined ? undefined : await this.control.status(connection.id);
    const feature = this.flags.enabled('native_browser');
    const blocked = feature ? undefined : this.featureBlock();
    const steps = this.capabilitySteps(capability);
    const prepared = capability.state === 'ready' || connection?.executablePath !== undefined && steps.find((step) => step.id === 'driver')?.state === 'ready';
    if (blocked !== undefined) steps.push({ id: 'feature', state: 'user_action', ...blocked });
    return {
      preset, displayName: 'Independent browser', controlSurface: 'browser-connection', capabilityId: 'kiki-browser',
      supported: capability.supported, executionHost: hostname(), sourceUrl: 'https://github.com/vercel-labs/agent-browser',
      state: installing ? 'preparing' : error !== undefined ? 'failed' : !capability.supported ? 'unsupported'
        : blocked?.reason === 'feature_forced_off' ? 'needs_user_action' : !prepared ? 'not_prepared' : !feature ? 'needs_user_action' : status?.state === 'failed' || status?.state === 'unconfirmed' ? 'failed' : status?.state === 'ready' || status?.state === 'running' ? 'connected' : 'ready',
      steps, error: error ?? status?.error, reason: blocked?.reason, connectionId: connection?.id, connection: status,
      actions: installing ? [{ id: 'cancel' }] : blocked?.reason === 'feature_forced_off' ? [] : [
        { id: 'prepare' },
        ...(prepared ? [
          { id: 'open' as const },
          { id: 'connect' as const },
          { id: 'update' as const },
          ...(process.platform === 'win32' ? [{ id: 'shortcut' as const }] : []),
        ] : [{ id: 'connect' as const }]),
      ],
    };
  }

  async prepare(preset: BrowserPresetId, input: { readonly consent: true }): Promise<BrowserSetupStatus> {
    if (preset === 'ego-lite') throw new BrowserError('browser.unsupported', 'Install Ego Lite from its own site. Kiki does not install it.');
    if ((await this.connections.list()).disabledSources?.includes(preset) === true) return this.status(preset);
    if (input.consent !== true) throw new BrowserError('browser.invalid', 'Confirm installation and plugin enablement before preparing browser access');
    if (preset === 'codex-browser') {
      if (this.preparing.has(preset)) return this.status(preset);
      if (!this.flags.enabled('native_browser') && this.featureBlock().reason !== 'feature_forced_off') {
        await this.config.set(EXPERIMENTAL_SECTION, { native_browser: true }, ConfigTarget.User);
      }
      if (!this.flags.enabled('native_browser')) return this.status(preset);
      this.errors.delete(preset);
      const work = installCodexBridge(this.bootstrap.homeDir, () => {}).catch((error: unknown) => {
        this.errors.set(preset, error instanceof Error ? error.message : 'Codex bridge preparation failed; retry');
        this.log.warn('browser setup preparation failed', { preset, error });
      }).finally(() => { this.preparing.delete(preset); });
      this.preparing.set(preset, work);
      return this.status(preset);
    }
    if (preset !== 'kimi-webbridge' && preset !== 'independent-browser') throw new BrowserError('browser.invalid', 'Unknown browser setup preset');
    if (this.preparing.has(preset)) return this.status(preset);
    this.errors.delete(preset);
    this.checked.delete(preset);
    const work = Promise.resolve().then(async () => {
      if (preset === 'kimi-webbridge') {
        const existing = (await this.plugins.listPlugins()).find((plugin) => plugin.id === preset);
        if (existing === undefined) {
          const catalog = await readDefaultPluginCatalog();
          const entry = catalog.marketplace.plugins.find((plugin) => plugin.id === preset && isRecognizedWebbridgePluginSource(preset, plugin.source));
          if (entry?.sha256 === undefined) throw new Error('The official Kimi browser plugin has no verified install source; refresh the plugin catalog and retry');
          const plan = await this.plugins.previewPlugin({ source: entry.source, sha256: entry.sha256 });
          if (plan.id !== preset || plan.unsupported.length > 0) throw new Error('The Kimi browser plugin package is incompatible; update Kiki or use the official instructions');
          await this.plugins.installPlugin({ source: entry.source, sha256: entry.sha256, fingerprint: plan.fingerprint, consent: true });
        }
        await this.plugins.setPluginEnabled({ id: preset, enabled: true });
      }
      const id = preset === 'kimi-webbridge' ? preset : 'kiki-browser';
      const capability = await this.capabilities.getCapability(id);
      if (preset === 'independent-browser' && (!capability.supported || !this.flags.enabled('native_browser') && this.featureBlock().reason === 'feature_forced_off')) return;
      if (!capability.install.running && capability.state !== 'ready') await this.capabilities.installCapability(id, capability.plan?.artifact.sha256, preset === 'independent-browser' ? 'managed-browser' : undefined);
      if (preset === 'independent-browser' && !this.flags.enabled('native_browser')) await this.config.set(EXPERIMENTAL_SECTION, { native_browser: true }, ConfigTarget.User);
    }).catch((error: unknown) => {
      this.errors.set(preset, error instanceof Error ? error.message : 'Browser preparation failed; retry');
      this.log.warn('browser setup preparation failed', { preset, error });
    }).finally(() => { this.preparing.delete(preset); });
    this.preparing.set(preset, work);
    return this.status(preset);
  }

  async connect(preset: BrowserPresetId, input: BrowserSetupConnectInput): Promise<BrowserSetupStatus> {
    if ((await this.connections.list()).disabledSources?.includes(preset) === true) return this.status(preset);
    if (preset === 'codex-browser') return this.connectCodex(input);
    if (preset === 'ego-lite') return this.connectEgo(input);
    this.errors.delete(preset);
    const ready = await this.status(preset);
    if (ready.state === 'preparing' || ready.state === 'unsupported') return ready;
    if (preset === 'kimi-webbridge') {
      if (ready.state !== 'ready' && ready.state !== 'connected') return ready;
      try {
        await probeWebbridgeConnection();
      } catch (error) {
        this.checked.delete(preset);
        this.errors.set(preset, error instanceof Error ? error.message : 'WebBridge connection failed');
        return this.status(preset);
      }
      const listed = await this.connections.list();
      const occupant = listed.connections.find((item) => item.id === WEBBRIDGE_COMMAND_ID);
      if (occupant !== undefined && occupant.type !== 'webbridge-command') {
        return { ...await this.status(preset), state: 'needs_user_action', reason: 'connection_conflict', connectionId: WEBBRIDGE_COMMAND_ID, actions: [{ id: 'choose_connection' }] };
      }
      if (occupant === undefined) {
        await this.control.upsert(WEBBRIDGE_COMMAND_ID, { type: 'webbridge-command', name: input.name ?? 'Kimi browser extension', enabled: true });
      }
      const connected = await this.control.connect(WEBBRIDGE_COMMAND_ID);
      if (connected.state === 'ready') this.checked.set(preset, new Date().toISOString());
      else {
        this.checked.delete(preset);
        this.errors.set(preset, connected.error ?? 'WebBridge connection failed');
      }
      return { ...await this.status(preset), connectionId: WEBBRIDGE_COMMAND_ID, connection: connected,
        state: connected.state === 'ready' ? 'connected' : 'failed', error: connected.error };
    }
    if (preset !== 'independent-browser') throw new BrowserError('browser.invalid', 'Unknown browser setup preset');
    const id = input.connectionId ?? INDEPENDENT_ID;
    if (!BrowserIdSchema.safeParse(id).success) throw new BrowserError('browser.invalid', 'Invalid browser connection id');
    const existing = (await this.connections.list()).connections.find((connection) => connection.id === id);
    if (existing !== undefined && existing.type !== 'agent-browser-profile') return { ...ready, state: 'needs_user_action', reason: 'connection_conflict', actions: [{ id: 'choose_connection' }] };
    const componentsReady = this.flags.enabled('native_browser') && ready.steps.find((step) => step.id === 'driver')?.state === 'ready'
      && (existing?.executablePath !== undefined || ready.steps.find((step) => step.id === 'chrome')?.state === 'ready');
    if (!componentsReady) return ready;
    if (existing === undefined) await this.control.upsert(id, { type: 'agent-browser-profile', name: input.name ?? 'Independent browser', enabled: true, headed: true });
    this.independentConnectionId = id;
    const status = await this.control.connect(id);
    if (status.state === 'ready' && input.setDefault === true) await this.connections.setDefault(id);
    return { ...await this.status(preset), connectionId: id, connection: status,
      state: status.state === 'ready' ? 'connected' : 'failed', error: status.error, reason: status.failure?.reason };
  }

  async cancel(preset: BrowserPresetId): Promise<BrowserSetupStatus> {
    if (preset === 'ego-lite') {
      const flight = this.egoFlight;
      const previousSnapshot = this.egoSnapshot;
      flight?.controller.abort(new DOMException('Ego Lite detection cancelled', 'AbortError'));
      await flight?.work;
      if (this.egoSnapshot !== previousSnapshot && this.egoSnapshot?.key === flight?.key && this.egoSnapshot?.status.state === 'failed') return this.egoSnapshot.status;
      const status = { ...this.egoDetectionStatus('failed', 'Ego Lite detection cancelled'), reason: 'cancelled' };
      if (flight !== undefined) this.egoSnapshot = { key: flight.key, status, completedAt: Date.now() };
      return status;
    }
    if (preset !== 'independent-browser') throw new BrowserError('browser.invalid', 'This preset has no cancellable component installation');
    await this.preparing.get(preset);
    await this.capabilities.cancelCapability('kiki-browser');
    this.errors.delete(preset);
    return { ...await this.status(preset), reason: 'cancelled' };
  }

  async open(preset: BrowserPresetId, input: BrowserSetupOpenInput = {}): Promise<BrowserSetupStatus> {
    if ((await this.connections.list()).disabledSources?.includes(preset) === true) return this.status(preset);
    if (preset === 'codex-browser') return this.status(preset);
    if (preset === 'kimi-webbridge') return this.connect(preset, input);
    if (preset !== 'independent-browser') throw new BrowserError('browser.invalid', 'Unknown browser setup preset');
    this.errors.delete(preset);
    const id = input.connectionId ?? this.independentConnectionId;
    if (!BrowserIdSchema.safeParse(id).success) throw new BrowserError('browser.invalid', 'Invalid browser connection id');
    const existing = (await this.connections.list()).connections.find((c) => c.id === id);
    if (existing !== undefined && existing.type !== 'agent-browser-profile') {
      return { ...await this.status(preset), connectionId: id, connection: undefined, state: 'needs_user_action', reason: 'connection_conflict', actions: [{ id: 'choose_connection' }] };
    }
    if (existing?.enabled === false) {
      return { ...await this.status(preset), connectionId: id, connection: undefined, state: 'needs_user_action', reason: 'connection_disabled', error: 'This browser connection is disabled', actions: [{ id: 'choose_connection' }] };
    }
    if (!this.flags.enabled('native_browser')) return this.status(preset);
    const prepared = await this.status(preset);
    if (prepared.state === 'preparing' || prepared.state === 'unsupported' || prepared.state === 'not_prepared') return prepared;
    try {
      if (existing === undefined) {
        await this.control.upsert(id, { type: 'agent-browser-profile', name: 'Independent browser', enabled: true, headed: true });
      } else if (existing.headed !== true) {
        await this.control.upsert(id, { type: 'agent-browser-profile', name: existing.name, enabled: existing.enabled, headed: true, profilePath: existing.profilePath, executablePath: existing.executablePath, driverPath: existing.driverPath });
      }
      this.independentConnectionId = id;
      const current = await this.control.status(id);
      if (current.state !== 'ready') {
        const status = await this.control.connect(id);
        return await this.openResult(preset, id, status);
      }
      const invoked = await this.control.invoke({
        browser: id, caller: { sessionId: 'browser-setup', agentId: 'main' }, tool: 'agent_browser_open', args: {},
      });
      const body = browserResponse(invoked.result);
      if (invoked.result.isError === true || body.success !== true) {
        const message = body.error ?? 'Browser open was not confirmed';
        this.errors.set(preset, message);
        const status = await this.control.status(id);
        return { ...await this.status(preset), connectionId: id, connection: status, state: 'failed', error: message };
      }
      return await this.openResult(preset, id, await this.control.status(id));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Browser open failed';
      this.errors.set(preset, message);
      this.log.warn('browser setup open failed', { preset, connectionId: id, error });
      return { ...await this.status(preset), connectionId: id, state: 'failed', error: message };
    }
  }

  async update(preset: BrowserPresetId, _input: BrowserSetupUpdateInput = {}): Promise<BrowserSetupStatus> {
    if (preset === 'codex-browser') return this.status(preset);
    if (preset !== 'kimi-webbridge' && preset !== 'independent-browser') throw new BrowserError('browser.invalid', 'Unknown browser setup preset');
    this.errors.delete(preset);
    const id = preset === 'kimi-webbridge' ? preset : 'kiki-browser';
    try {
      await this.capabilities.updateCapability(id);
    } catch (error) {
      this.errors.set(preset, error instanceof Error ? error.message : 'Browser update failed; retry');
      this.log.warn('browser setup update failed', { preset, error });
      return this.status(preset);
    }
    const capability = await this.capabilities.getCapability(id);
    const status = await this.status(preset);
    if (capability.install.error !== undefined || status.state === 'failed') return status;
    const disk = diskUpdateFact(capability.install.note);
    if (disk === undefined) return status;
    return { ...status, reason: disk.reason, steps: [...status.steps, { id: 'update', state: 'ready', reason: disk.reason, detail: disk.detail }] };
  }

  async createShortcut(preset: BrowserPresetId, input: BrowserSetupShortcutInput = {}): Promise<BrowserSetupStatus> {
    if (preset !== 'independent-browser') throw new BrowserError('browser.invalid', 'Desktop shortcut is only available for independent browser');
    const shortcutName = shortcutStem(input.name ?? 'Kiki Independent Browser');
    if (process.platform !== 'win32') throw new BrowserError('browser.unsupported', 'Desktop shortcut creation is supported on Windows execution hosts only');
    if (!this.flags.enabled('native_browser') && this.featureBlock().reason === 'feature_forced_off') {
      throw new BrowserError('browser.disabled', this.featureBlock().detail);
    }
    const id = input.connectionId ?? this.independentConnectionId;
    const resolved = await this.connections.resolve(id);
    if (resolved.type !== 'agent-browser-profile') throw new BrowserError('browser.invalid', 'Desktop shortcut requires a profile-based browser connection');
    if (resolved.enabled === false) throw new BrowserError('browser.disabled', 'This browser connection is disabled');
    const executable = resolved.executablePath ?? (await installedBrowserChrome(this.bootstrap.homeDir))?.executable;
    if (executable === undefined) throw new BrowserError('browser.not_found', 'No browser executable found to create shortcut');
    const profilePath = resolved.profilePath ?? join(this.bootstrap.homeDir, 'browser', 'profiles', resolved.id);
    const desktop = path.win32.resolve(await this.shortcutDesktop());
    const shortcutPath = path.win32.join(desktop, `${shortcutName}.lnk`);
    if (path.win32.resolve(path.win32.dirname(shortcutPath)) !== desktop) {
      throw new BrowserError('browser.invalid', 'Shortcut name must be a single file name on the desktop');
    }
    const requestDir = join(this.bootstrap.homeDir, 'browser', 'shortcut-requests', randomUUID());
    const scriptPath = join(requestDir, 'create-shortcut.ps1');
    const payloadPath = join(requestDir, 'payload.json');
    await this.hostFs.mkdir(requestDir, { recursive: true });
    try {
      await this.hostFs.writeText(scriptPath, SHORTCUT_SCRIPT);
      await this.hostFs.writeText(payloadPath, `\uFEFF${JSON.stringify({
        desktop, name: shortcutName, target: executable, arguments: profileShortcutArguments(profilePath),
      })}`);
      const res = await runCommand(this.hostProcess, windowsPowerShellPath(), [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, payloadPath,
      ], { timeout: 15_000 });
      if (res.code !== 0) {
        const msg = (res.stderr || res.stdout || 'Failed to create desktop shortcut').trim();
        throw new BrowserError('browser.execution_failed', msg);
      }
    } finally {
      await this.hostFs.remove(requestDir);
    }
    return this.status(preset);
  }

  private egoDetectionStatus(state: 'preparing' | 'failed' | 'needs_user_action', error?: string): BrowserSetupStatus {
    return {
      preset: 'ego-lite', displayName: 'Ego Lite', controlSurface: 'external-app', state, supported: true,
      executionHost: hostname(), sourceUrl: EGO_LITE_DOWNLOAD_URL,
      reason: state === 'preparing' ? 'ego_detecting' : state === 'failed' ? 'ego_detection_failed' : 'source_disabled',
      steps: state === 'needs_user_action' ? [] : [{ id: 'detect', state: state === 'preparing' ? 'running' : 'failed', detail: error }],
      actions: state === 'preparing' ? [{ id: 'cancel' }] : state === 'failed' ? [{ id: 'connect' }] : [], error,
    };
  }

  private async egoStatus(): Promise<BrowserSetupStatus> {
    const listed = await this.connections.list();
    if (listed.disabledSources?.includes('ego-lite') === true) {
      this.egoFlight?.controller.abort(new DOMException('Ego Lite detection cancelled', 'AbortError'));
      this.egoSnapshot = undefined;
      return this.egoDetectionStatus('needs_user_action');
    }
    const saved = listed.connections.find((item) => item.id === EGO_LITE_CONNECTION_ID && item.type === 'ego-lite');
    const resolved = saved === undefined ? undefined : await this.connections.resolve(saved.id);
    if (resolved?.type === 'ego-lite' && resolved.sshHost !== undefined) {
      const live = await this.control.status(resolved.id);
      const state: BrowserSetupStatus['state'] = live.state === 'ready' || live.state === 'running'
        ? 'connected'
        : live.state === 'failed'
          ? 'failed'
          : 'needs_user_action';
      return {
        preset: 'ego-lite',
        displayName: 'Ego Lite',
        controlSurface: 'external-app',
        state,
        supported: true,
        executionHost: live.executionHost ?? `ssh:${resolved.sshHost}`,
        steps: [],
        actions: [{ id: 'connect' }],
        sourceUrl: EGO_LITE_DOWNLOAD_URL,
        connectionId: resolved.id,
        error: live.state === 'failed' ? live.error : undefined,
      };
    }
    const recent = this.egoLast !== undefined && Date.now() - Date.parse(this.egoLast.checkedAt) < EGO_DETECTION_FRESH_MS ? this.egoLast : undefined;
    const key = JSON.stringify([resolved, recent]);
    const snapshot = this.egoSnapshot;
    if (snapshot?.key !== key || Date.now() - snapshot.completedAt >= EGO_DETECTION_FRESH_MS) {
      if (this.egoFlight?.key !== key) {
        const previous = this.egoFlight;
        previous?.controller.abort(new DOMException('Ego Lite detection superseded', 'AbortError'));
        const controller = new AbortController();
        const flight = { key, controller, work: Promise.resolve() };
        this.egoFlight = flight;
        flight.work = (async () => {
          const timer = setTimeout(() => {
            const error = new EgoProbeTimeoutError('Ego Lite detection timed out after 5000ms');
            controller.abort(error);
          }, EGO_DETECTION_TIMEOUT_MS);
          timer.unref?.();
          try {
            await previous?.work;
            controller.signal.throwIfAborted();
            const status = await this.detectEgo(resolved, controller.signal, recent);
            controller.signal.throwIfAborted();
            if (this.egoFlight === flight) this.egoSnapshot = { key, status, completedAt: Date.now() };
          } catch (error) {
            if (this.egoFlight === flight && !this._store.isDisposed && !(error instanceof Error && error.name === 'AbortError')) {
              const message = error instanceof Error ? error.message : 'Ego Lite detection failed';
              this.egoSnapshot = { key, status: this.egoDetectionStatus('failed', message), completedAt: Date.now() };
              this.log.warn('Ego Lite setup detection failed', { error_type: error instanceof Error ? error.name : 'unknown' });
            }
          } finally {
            clearTimeout(timer);
            if (this.egoFlight === flight) this.egoFlight = undefined;
          }
        })();
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([this.egoFlight?.work, new Promise<void>((resolve) => { timer = setTimeout(resolve, 50); })]);
      } finally { clearTimeout(timer); }
    }
    const result = this.egoSnapshot?.key === key && Date.now() - this.egoSnapshot.completedAt < EGO_DETECTION_FRESH_MS
      ? this.egoSnapshot.status : this.egoDetectionStatus('preparing');
    if (result.state !== 'ready' || saved === undefined) return result;
    const admission = await this.control.status(saved.id);
    return admission.state === 'ready' || admission.state === 'running' ? { ...result, state: 'connected', reason: undefined } : result;
  }

  private async detectEgo(resolved: BrowserResolvedConnection | undefined, signal: AbortSignal, recent: typeof this.egoLast): Promise<BrowserSetupStatus> {
    const resolution = await this.egoRuntime.resolve(resolved, signal);
    let probe = recent !== undefined && resolution.kind === 'found' && recent.cliPath === resolution.path ? recent : undefined;
    if (probe === undefined && resolution.kind === 'found' && (resolved !== undefined || /citro|active_version_dir/i.test(resolution.path))) {
      const target = resolved?.type === 'ego-lite' ? { ...resolved, cliPath: resolution.path }
        : { id: EGO_LITE_CONNECTION_ID, type: 'ego-lite' as const, name: 'Ego Lite', enabled: true, cliPath: resolution.path };
      const probed = await this.egoRuntime.probe(target, signal);
      if (probed.resolution.kind === 'found') {
        const kind = probed.kind === 'ready' || probed.kind === 'onboarding' ? probed.kind : 'not_ready';
        probe = { kind, cliPath: probed.resolution.path, checkedAt: new Date().toISOString(), diagnostic: extractEgoDiagnostic(probed.output) };
      }
    }
    const download = { id: 'open_instructions' as const, url: EGO_LITE_DOWNLOAD_URL, target: 'documentation' as const };
    const connect = { id: 'connect' as const };
    let state: BrowserSetupStatus['state'] = 'not_prepared';
    let reason: string | undefined;
    let error: string | undefined;
    let steps: BrowserSetupStatus['steps'] = [];
    let actions: BrowserSetupStatus['actions'] = [download];
    if (resolution.kind === 'missing') {
      state = 'not_prepared';
    } else if (resolution.kind === 'choose') {
      state = 'needs_user_action';
      reason = 'ego_choose_cli';
      actions = [connect, download];
    } else if (probe?.kind === 'onboarding') {
      state = 'needs_user_action';
      reason = 'ego_onboarding';
      steps = [{ id: 'detect', state: 'user_action', detail: EGO_ONBOARDING_SENTENCE }];
      actions = [connect, download];
    } else if (probe?.kind === 'ready') {
      state = 'ready';
      reason = 'ego_ready';
      actions = [connect, download];
    } else if (probe?.kind === 'not_ready') {
      state = 'failed';
      error = egoNotReadyMessage(probe.diagnostic ?? '');
      actions = [connect, download];
    } else {
      state = 'needs_user_action';
      reason = 'ego_installed';
      actions = [connect, download];
    }
    return {
      preset: 'ego-lite', displayName: 'Ego Lite', controlSurface: 'external-app', state, supported: true,
      executionHost: hostname(), steps, actions, sourceUrl: EGO_LITE_DOWNLOAD_URL,
      connectionId: resolved?.id, reason, error,
      cliPaths: resolution.kind === 'choose' ? resolution.paths.slice(0, 32) : undefined,
      checkedAt: probe?.kind === 'ready' ? probe.checkedAt : undefined,
    };
  }

  private async connectEgo(input: BrowserSetupConnectInput): Promise<BrowserSetupStatus> {
    const listed = await this.connections.list();
    const existing = listed.connections.find((item) => item.id === EGO_LITE_CONNECTION_ID);
    const resolved = existing?.type === 'ego-lite' ? await this.connections.resolve(EGO_LITE_CONNECTION_ID) : undefined;
    const saved = resolved?.type === 'ego-lite' ? resolved : undefined;
    if (saved?.sshHost !== undefined) {
      try {
        const connected = await this.control.connect(saved.id);
        return {
          preset: 'ego-lite',
          displayName: 'Ego Lite',
          controlSurface: 'external-app',
          state: connected.state === 'ready' || connected.state === 'running' ? 'connected' : 'failed',
          supported: true,
          executionHost: connected.executionHost ?? `ssh:${saved.sshHost}`,
          steps: [],
          actions: [{ id: 'connect' }],
          sourceUrl: EGO_LITE_DOWNLOAD_URL,
          connectionId: saved.id,
          error: connected.state === 'failed' ? connected.error : undefined,
        };
      } catch (error) {
        return {
          preset: 'ego-lite',
          displayName: 'Ego Lite',
          controlSurface: 'external-app',
          state: 'failed',
          supported: true,
          executionHost: `ssh:${saved.sshHost}`,
          steps: [],
          actions: [{ id: 'connect' }],
          sourceUrl: EGO_LITE_DOWNLOAD_URL,
          connectionId: saved.id,
          error: error instanceof Error ? error.message : 'Ego Lite check failed',
        };
      }
    }
    const base = saved ?? { id: EGO_LITE_CONNECTION_ID, type: 'ego-lite' as const, name: input.name ?? 'Ego Lite', enabled: true };
    const requested = input.cliPath?.trim();
    let probed: Awaited<ReturnType<EgoBrowserRuntime['probe']>>;
    try {
      probed = await this.egoRuntime.probe(requested !== undefined && requested !== '' ? { ...base, cliPath: requested } : base);
    } catch (error) {
      const flight = this.egoFlight;
      flight?.controller.abort(new DOMException('Ego Lite detection superseded', 'AbortError'));
      await flight?.work;
      this.egoLast = undefined;
      const status = this.egoDetectionStatus('failed', error instanceof Error ? error.message : 'Ego Lite check failed');
      this.egoSnapshot = { key: JSON.stringify([resolved, undefined]), status, completedAt: Date.now() };
      return status;
    }
    if (probed.resolution.kind === 'found') {
      const kind = probed.kind === 'ready' || probed.kind === 'onboarding' ? probed.kind : 'not_ready';
      this.egoLast = { kind, cliPath: probed.resolution.path, checkedAt: new Date().toISOString(), diagnostic: extractEgoDiagnostic(probed.output) };
    } else this.egoLast = undefined;
    const found = probed.resolution.kind === 'found' ? probed.resolution.path : undefined;
    const selected = found !== undefined && requested !== undefined && requested !== '' && sameCliPath(found, requested);
    const firstReady = existing === undefined && probed.kind === 'ready' && found !== undefined;
    if (found !== undefined && (selected || firstReady) && !sameCliPath(saved?.cliPath, found)) {
      await this.control.upsert(EGO_LITE_CONNECTION_ID, {
        type: 'ego-lite',
        name: input.name ?? saved?.name ?? 'Ego Lite',
        enabled: saved?.enabled ?? true,
        cliPath: found,
        ...(saved?.profileId !== undefined && saved.profileId !== '' ? { profileId: saved.profileId } : {}),
        ...(saved?.serverName !== undefined && saved.serverName !== '' ? { serverName: saved.serverName } : {}),
        ...(saved?.sshHost !== undefined && saved.sshHost !== '' ? { sshHost: saved.sshHost } : {}),
      });
    }
    if (probed.kind === 'ready' && found !== undefined) {
      try {
        await this.control.connect(EGO_LITE_CONNECTION_ID);
      } catch (error) {
        if (!(error instanceof BrowserError) || error.code !== 'browser.disabled' || error.details?.['reason'] !== 'not_allowed') throw error;
      }
    }
    return this.egoStatus();
  }

  private async savedCodex(binary: string | undefined, names: readonly string[]): Promise<{ id?: string; browserId?: string; count: number }> {
    if (binary === undefined) return { count: 0 };
    const saved = (await this.connections.list()).connections.filter((item) => item.type === 'codex-extension' && item.runtimeRoot === binary && item.browserId !== undefined && names.includes(item.browserId));
    const chosen = saved.length === 1 ? saved[0] : undefined;
    return { count: saved.length, ...(chosen?.browserId !== undefined ? { id: chosen.id, browserId: chosen.browserId } : {}) };
  }

  private async codexStatus(): Promise<BrowserSetupStatus> {
    const paths = codexBridgeResourcePaths(this.bootstrap.homeDir);
    const sourceDisabled = (await this.connections.list()).disabledSources?.includes('codex-browser') === true;
    const pipes = sourceDisabled ? { names: [] } : await this.discoverCodexPipes();
    const install = await codexBridgeInstallState(this.bootstrap.homeDir);
    const pathsPresent = install !== 'missing' && await this.regularFile(paths.binary);
    const installed = install === 'installed' || pathsPresent;
    const installing = this.preparing.has('codex-browser');
    const saved = await this.savedCodex(installed ? paths.binary : undefined, pipes.names);
    const feature = this.flags.enabled('native_browser');
    const blocked = feature ? undefined : this.featureBlock();
    const connection = saved.id === undefined ? undefined : await this.control.status(saved.id);
    const error = this.errors.get('codex-browser') ?? connection?.error;
    const failed = connection?.state === 'failed';
    const connected = connection?.state === 'ready' || connection?.state === 'running';
    const verified = install === 'installed';
    const steps: BrowserSetupStep[] = [{
      id: 'driver', state: verified ? 'ready' : installed ? 'warning' : 'missing', reason: verified ? undefined : install === 'mismatch' ? 'artifact_unverified' : 'artifact_missing',
      detail: verified
        ? `${CODEX_BRIDGE_ADOPTION.version} ${CODEX_BRIDGE_ADOPTION.marker} matches the pinned release. Starting the program is a separate check.`
        : installed
          ? `A bridge executable is present at ${paths.binary} but does not match the pinned ${CODEX_BRIDGE_ADOPTION.marker} bytes. Kiki will use it only if it identifies itself as codex-browser-bridge. Prepare still replaces bytes only after a verified download.`
          : `codex-browser-bridge ${CODEX_BRIDGE_ADOPTION.version} ${CODEX_BRIDGE_ADOPTION.license} is not installed at ${paths.binary}. Prepare downloads the pinned ${CODEX_BRIDGE_ADOPTION.marker} release and checks SHA-256. The pin is ${CODEX_BRIDGE_ADOPTION.pinConsumer}. A local source build is not this component.`,
    }, {
      id: 'desktop-app', state: 'warning', reason: 'external_pipe',
      detail: 'The codex-browser-use name prefix is shared by browser and desktop app-tool endpoints. A candidate is not a verified extension connection. Saving it does not open a pipe or approve browser access.',
    }];
    if (blocked !== undefined) steps.push({ id: 'feature', state: 'user_action', ...blocked });
    if (pipes.error !== undefined) steps.push({ id: 'detect', state: 'warning', reason: 'pipe_discovery_failed', detail: 'Pipe name discovery failed. No pipe was opened.' });
    else if (pipes.names.length === 0) steps.push({ id: 'detect', state: 'user_action', reason: 'choose_connection', detail: 'No matching endpoint name is listed. Discovery reads names only; it does not establish the extension connection state.' });
    else steps.push({ id: 'detect', state: connected ? 'ready' : saved.count > 0 ? 'warning' : 'user_action', reason: connected ? undefined : saved.count > 0 ? 'approval_unproven' : 'choose_connection', detail: connected ? 'The selected connection completed the browser handshake.' : `${pipes.names.length} unverified endpoint candidates are listed. A saved selection still needs a browser handshake through the current permission consumer.` });
    const state = installing ? 'preparing' : error !== undefined || failed ? 'failed' : !installed ? 'not_prepared' : !feature ? 'needs_user_action' : connected ? 'connected' : 'needs_user_action';
    return {
      preset: 'codex-browser', displayName: 'Codex / ChatGPT browser extension', controlSurface: 'browser-connection', supported: true,
      state, executionHost: hostname(), sourceUrl: CODEX_BRIDGE_ADOPTION.repository,
      reason: !installed ? install === 'mismatch' ? 'artifact_mismatch' : 'artifact_missing' : !feature ? blocked?.reason : failed ? connection.failure?.reason : saved.count === 0 ? 'choose_connection' : connected ? undefined : 'approval_unproven',
      connection, error,
      steps, candidates: pipes.names.map((browserId) => ({ browserId })),
      ...(saved.id !== undefined && saved.browserId !== undefined ? { connectionId: saved.id, browserId: saved.browserId } : {}),
      actions: [
        { id: 'prepare' }, { id: 'choose_connection' },
        ...(installed && feature ? [{ id: 'connect' as const }] : []),
        { id: 'open_instructions', url: CODEX_HELP, target: 'documentation' as const },
      ],
    };
  }

  private async connectCodex(input: BrowserSetupConnectInput): Promise<BrowserSetupStatus> {
    const current = await this.codexStatus();
    const driver = current.steps.find((step) => step.id === 'driver');
    if (current.state === 'preparing' || (driver?.state !== 'ready' && driver?.state !== 'warning')) return current;
    if (!this.flags.enabled('native_browser')) return current;
    const names = (current.candidates ?? []).map((item) => item.browserId);
    const id = input.connectionId ?? 'codex-browser';
    if (!BrowserIdSchema.safeParse(id).success) throw new BrowserError('browser.invalid', 'Invalid browser connection id');
    const occupant = (await this.connections.list()).connections.find((item) => item.id === id);
    if (occupant !== undefined && occupant.type !== 'codex-extension') return { ...current, state: 'needs_user_action', reason: 'connection_conflict', actions: [{ id: 'choose_connection' }] };
    const pipe = input.browserId !== undefined ? codexBridgeSelection(input.browserId, names) : occupant?.type === 'codex-extension' ? codexBridgeSelection(occupant.browserId, names) : undefined;
    if (pipe === undefined) return { ...current, state: 'needs_user_action', reason: 'choose_connection' };
    if (occupant?.enabled === false) return { ...current, state: 'needs_user_action', reason: 'connection_disabled' };
    await this.control.upsert(id, { type: 'codex-extension', name: input.name ?? occupant?.name ?? 'Codex browser extension', enabled: true, runtimeRoot: codexBridgeResourcePaths(this.bootstrap.homeDir).binary, browserId: pipe });
    if (input.setDefault === true) await this.connections.setDefault(id);
    this.errors.delete('codex-browser');
    const next = await this.codexStatus();
    return { ...next, connectionId: id, browserId: pipe };
  }

  private async discoverCodexPipes(): Promise<{ names: string[]; error?: string }> {
    if (process.platform !== 'win32') return { names: [] };
    const script = "$d='\\\\.\\pipe\\'; [System.IO.Directory]::GetFileSystemEntries($d) | Where-Object { $_ -like '*codex-browser*' } | ForEach-Object { $_.Substring($d.Length) }";
    const result = await runCommand(this.hostProcess, windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 15_000 });
    if (result.code !== 0) return { names: [], error: 'Pipe name discovery failed. No pipe was opened.' };
    const names = [...new Set(result.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => codexBridgePipeName(line)))].slice(0, 20);
    return { names };
  }

  private async regularFile(file: string): Promise<boolean> {
    try {
      const stat = await this.hostFs.stat(file);
      return stat.isFile === true && stat.isSymbolicLink !== true;
    } catch { return false; }
  }

  private async shortcutDesktop(): Promise<string> {
    const fixture = process.env[SHORTCUT_DESKTOP_FIXTURE];
    const candidate = fixture !== undefined && fixture.trim().length > 0 ? fixture.trim() : await this.queryDesktop();
    if (!path.win32.isAbsolute(candidate)) throw new BrowserError('browser.execution_failed', 'Desktop folder not found');
    const stat = await this.hostFs.stat(candidate);
    if (!stat.isDirectory) throw new BrowserError('browser.execution_failed', 'Desktop folder not found');
    return candidate;
  }

  private async queryDesktop(): Promise<string> {
    const res = await runCommand(this.hostProcess, windowsPowerShellPath(), [
      '-NoProfile', '-NonInteractive', '-Command', "[Environment]::GetFolderPath('Desktop')",
    ], { timeout: 15_000 });
    if (res.code !== 0) throw new BrowserError('browser.execution_failed', (res.stderr || res.stdout || 'Desktop folder not found').trim());
    return res.stdout.trim();
  }

  private async openResult(preset: BrowserPresetId, id: string, status: BrowserStatus): Promise<BrowserSetupStatus> {
    return { ...await this.status(preset), connectionId: id, connection: status,
      state: status.state === 'ready' ? 'connected' : 'failed', error: status.error, reason: status.failure?.reason };
  }

  private featureBlock(): { reason: string; detail: string } {
    const flag = this.flags.explain('native_browser');
    if (flag?.source === 'env' && !flag.enabled) return { reason: 'feature_forced_off', detail: `${flag.env} disables browser control on this execution host; preparation cannot override the environment` };
    if (this.config.inspect<Record<string, boolean>>(EXPERIMENTAL_SECTION).memoryValue?.['native_browser'] === false) return { reason: 'feature_forced_off', detail: 'A runtime configuration override disables browser control on this execution host; preparation cannot override it' };
    return { reason: 'feature_disabled', detail: 'Prepare installs the required components and enables browser control with your confirmation' };
  }

  private capabilitySteps(capability: CapabilityStatus): BrowserSetupStep[] {
    const steps: BrowserSetupStep[] = capability.steps.filter((step) => !step.optional).map((step) => ({
      id: step.id, state: step.state === 'ok' ? 'ready' : step.state === 'failed' ? 'failed' : step.id === 'extension' ? 'user_action' : 'missing',
      reason: step.reason, detail: step.detail,
    }));
    if (capability.install.running) steps.push({ id: capability.install.step ?? 'install', state: 'running', percent: capability.install.percent });
    return steps;
  }
}

registerScopedService(LifecycleScope.App, IBrowserSetupService, BrowserSetupService, ScopeActivation.OnDemand, 'browser');
