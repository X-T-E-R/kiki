import { spawn, type ChildProcess } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { beforeEach, expect, it, vi } from 'vitest';
import { Event } from '#/_base/event';
import { resetUnexpectedErrorHandler, setUnexpectedErrorHandler } from '#/_base/errors/unexpectedError';
import { ILogService } from '#/_base/log/log';
import { PluginHost } from '#/app/plugin/host';
import { readInstalled, writeInstalled } from '#/app/plugin/store';
import { PluginManager } from '#/app/plugin/manager';
import { parseManifest } from '#/app/plugin/manifest';
import { createKikiComputerEntry } from '#/app/capability/entries/kikiComputer';
import { _clearScopedRegistryForTests, registerScopedService, ScopeActivation } from '#/_base/di/scope';
import { createScopedTestHost, stubPair, type ScopedTestHost } from '#/_base/di/test';
import { stubLog } from '../../_base/log/stubs';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IConfigService } from '#/app/config/config';
import { IFlagService } from '#/app/flag/flag';
import { IOAuthService } from '#/app/auth/auth';
import { IRequestIdentityCatalog } from '#/app/requestIdentity/requestIdentityCatalog';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { ISkillDiscovery } from '#/app/skillCatalog/skillDiscovery';
import { IPluginService } from '#/app/plugin/plugin';
import { PluginService } from '#/app/plugin/pluginService';
import { IPluginHostService, PluginHostService } from '#/app/plugin/pluginHostService';
import { IPluginSettingsService, PluginSettingsService } from '#/app/plugin/pluginSettingsService';
import { IPluginUsageService } from '#/app/pluginUsage/pluginUsage';
import { PluginUsageService } from '#/app/pluginUsage/pluginUsageService';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IProviderService } from '#/kosong/provider/provider';
import { IModelCatalog } from '#/kosong/model/catalog';
import { LifecycleScope } from '#/app/scopes';
import { stubBootstrap } from '../bootstrap/stubs';
import { stubProviderService } from '../provider/stubs';

let root: string;
let host: ScopedTestHost;
let logWarn: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  _clearScopedRegistryForTests();
  registerScopedService(LifecycleScope.App, IPluginService, PluginService, ScopeActivation.OnDemand, 'plugin');
  registerScopedService(LifecycleScope.App, IPluginSettingsService, PluginSettingsService, ScopeActivation.OnDemand, 'plugin');
  registerScopedService(LifecycleScope.App, IPluginHostService, PluginHostService, ScopeActivation.OnDemand, 'plugin');
  registerScopedService(LifecycleScope.App, IPluginUsageService, PluginUsageService, ScopeActivation.OnDemand, 'plugin');
  await mkdir('../../.tmp/app-lifecycle-combo', { recursive: true });
  root = await mkdtemp(resolve('../../.tmp/app-lifecycle-combo/run-'));
  const docs = new Map<string, unknown>();
  const config: Record<string, unknown> = {};
  const log = stubLog();
  logWarn = vi.spyOn(log, 'warn');
  host = createScopedTestHost([
    stubPair(ILogService, log),
    stubPair(IFlagService, { enabled: () => true } as unknown as IFlagService),
    stubPair(IBootstrapService, { ...stubBootstrap(join(root, 'home')), osHomeDir: join(root, 'user') }),
    stubPair(IProviderService, stubProviderService()),
    stubPair(IModelCatalog, { _serviceBrand: undefined, listModels: async () => [], listProviders: async () => [] } as unknown as IModelCatalog),
    stubPair(IOAuthService, {} as IOAuthService),
    stubPair(IRequestIdentityCatalog, {} as IRequestIdentityCatalog),
    stubPair(ISessionManager, { list: () => [], get: () => undefined, onDidCreateSession: Event.None, onDidCloseSession: Event.None } as unknown as ISessionManager),
    stubPair(IConfigService, { ready: Promise.resolve(), get: (key: string) => config[key] ?? {}, replace: async (key: string, value: unknown) => { config[key] = value; }, onDidSectionChange: Event.None } as unknown as IConfigService),
    stubPair(IAtomicDocumentStore, { get: async (scope: string, key: string) => docs.get(`${scope}/${key}`), set: async (scope: string, key: string, value: unknown) => { docs.set(`${scope}/${key}`, value); } } as unknown as IAtomicDocumentStore),
    stubPair(ISkillDiscovery, { _serviceBrand: undefined, discover: async () => ({ skills: [], skipped: [], scannedRoots: [], scannedDirectories: [] }) } satisfies ISkillDiscovery),
  ]);
  const owner = host;
  const directory = root;
  return async () => {
    try { await owner.dispose(); }
    finally { await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 }); }
  };
});
it('keeps a real resident App host alive when one workspace closes its contributions, and stops it through the home switch', async () => {
  const source = join(root, 'source'); await mkdir(source);
  await writeFile(join(source, 'kimi.plugin.json'), JSON.stringify({ name: 'fixture-resident', version: '1.0.0',
    'x-kiki': { engines: { kiki: '^0.4.0' }, entry: './entry.mjs', activation: 'app', permissions: { uiPanel: true },
      panels: [{ schemaVersion: 1, id: 'status', label: 'Status', slot: 'sidebar', path: './panel.html' }] } }));
  await writeFile(join(source, 'panel.html'), '<!doctype html><title>Status</title>');
  await writeFile(join(source, 'entry.mjs'), `let ticks=0;let timer;export function register(){};export function activate(){timer=setInterval(()=>ticks++,10);};export function deactivate(){clearInterval(timer);};export async function handlePanelRequest(action){if(action==='slow')await new Promise(resolve=>setTimeout(resolve,80));return {pid:process.pid,ticks};};`);
  const plugins = host.app.accessor.get(IPluginService);
  const hosts = host.app.accessor.get(IPluginHostService);
  const usage = host.app.accessor.get(IPluginUsageService);
  await hosts.ready;
  const plan = await plugins.previewPlugin({ source });
  await plugins.installPlugin({ source, fingerprint: plan.fingerprint, consent: true });
  expect((await plugins.listPlugins())[0]).toMatchObject({ enabled: true, globalEnabled: false, defaultEnabled: false });
  expect(hosts.running('fixture-resident')).toBe(false);
  expect(await usage.allows('workspace-a', 'fixture-resident')).toBe(false);
  await usage.set({ workspaceId: 'workspace-a', pluginId: 'fixture-resident', override: 'on' });
  await vi.waitFor(async () => expect((await usage.read('workspace-a')).applyState).toBe('applied'));
  const before = await hosts.requestPanel('fixture-resident', 'status', 'status', {}) as { pid: number; ticks: number };
  expect(hosts.running('fixture-resident')).toBe(true);
  const inFlight = hosts.requestPanel('fixture-resident', 'status', 'slow', {});
  await usage.set({ workspaceId: 'workspace-a', pluginId: 'fixture-resident', override: 'off' });
  await expect(inFlight).resolves.toMatchObject({ pid: before.pid });
  expect(await usage.allows('workspace-a', 'fixture-resident')).toBe(false);
  expect(await usage.allows('workspace-b', 'fixture-resident')).toBe(false);
  expect((await plugins.listPlugins())[0]?.enabled).toBe(true);
  const after = await hosts.requestPanel('fixture-resident', 'status', 'status', {}) as { pid: number; ticks: number };
  expect(after.pid).toBe(before.pid);
  expect(() => process.kill(after.pid, 0)).not.toThrow();
  await usage.set({ workspaceId: 'workspace-a', pluginId: 'fixture-resident', override: 'inherit' });
  expect(await usage.allows('workspace-a', 'fixture-resident')).toBe(false);
  await plugins.setPluginEnabled({ id: 'fixture-resident', enabled: false });
  expect(hosts.running('fixture-resident')).toBe(false);
  expect(() => process.kill(after.pid, 0)).toThrow();
  await plugins.setPluginEnabled({ id: 'fixture-resident', enabled: true });
  expect((await plugins.listPlugins())[0]).toMatchObject({ enabled: true, globalEnabled: true, defaultEnabled: true });
  await vi.waitFor(() => {
    expect(hosts.running('fixture-resident')).toBe(true);
  });
});

it('rejects a directory as a pinned preset without blocking a user-directed directory install', async () => {
  const source = join(root, 'pretend.zip');
  await mkdir(source);
  await writeFile(join(source, 'kimi.plugin.json'), JSON.stringify({ name: 'kiki-dive', version: '0.2.0' }));
  vi.stubEnv('KIKI_DIVE_PLUGIN_ARCHIVE', source);
  try {
    const plugins = host.app.accessor.get(IPluginService);
    expect(await plugins.listPlugins()).toEqual([]);
    expect(plugins.divePresetError).toContain('regular file');
    const plan = await plugins.previewPlugin({ source });
    expect((await plugins.installPlugin({ source, fingerprint: plan.fingerprint, consent: true })).globalEnabled).toBe(false);
  } finally { vi.unstubAllEnvs(); }
});

it('keeps the current drain when an earlier plugin notification finishes during it', async () => {
  const plugins = host.app.accessor.get(IPluginService);
  const source = join(root, 'source');
  await mkdir(source);
  await writeFile(join(source, 'kimi.plugin.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }));
  const { fingerprint } = await plugins.previewPlugin({ source });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const subscription = plugins.onDidReload((event) => {
    started.resolve();
    event.waitUntil(release.promise);
  });
  const install = plugins.installPlugin({ source, fingerprint, consent: true, defaultEnabled: true });
  await started.promise;
  subscription.dispose();
  plugins.onWillChange((event) => {
    release.resolve();
    event.waitUntil(install.then(() => undefined));
  });
  await plugins.setPluginEnabled({ id: 'fixture', enabled: false });
  expect((await plugins.getPluginInfo({ id: 'fixture' })).enabled).toBe(false);
});

it('filters malformed preset tombstones without losing installed plugins or a valid opt-out', async () => {
  const home = join(root, 'home');
  await mkdir(join(home, 'plugins'), { recursive: true });
  await writeFile(join(home, 'plugins', 'installed.json'), JSON.stringify({ version: 1, removedPresets: [null, 'kiki-dive', 3, ''],
    plugins: [{ id: 'custom', root, enabled: false, source: 'local-path' }] }));
  const warning = vi.fn();
  const file = await readInstalled(home, warning);
  expect(warning).toHaveBeenCalledOnce();
  expect(file.removedPresets).toEqual(['kiki-dive']);
  expect(file.plugins[0]?.id).toBe('custom');
});

it.runIf(process.env['KIKI_DIVE_TEST_RELEASE'])('installs the pinned Dive archive, owns the computer plane and remembers opt-outs', async () => {
  const home = join(root, 'home');
  const release = process.env['KIKI_DIVE_TEST_RELEASE']!;
  const id = 'kiki-dive';
  const manager = new PluginManager({ kimiHomeDir: home });
  const legacy = ['kiki-phone', 'kiki-cua', 'kiki-uu-remote'];
  try {
    for (const name of legacy) {
      const source = join(root, 'plugins', 'official', name);
      await mkdir(source, { recursive: true });
      await writeFile(join(source, 'kimi.plugin.json'), JSON.stringify({ name, version: '1.0.0', systemPrompt: name,
        mcpServers: { legacy: { command: 'node', args: ['legacy.mjs'] } },
        'x-kiki': { engines: { kiki: '^0.4.0' }, entry: './entry.mjs', activation: 'app', slots: ['E5:prompt-context', 'E12:server-gui-slots'] } }));
      await writeFile(join(source, 'entry.mjs'), 'export function register(){};export const slots={};');
      await manager.install(source, { defaultEnabled: true });
    }
    await manager.setEnabled('kiki-cua', false);
    const stored = await readInstalled(home);
    await writeInstalled(home, { version: 1, plugins: stored.plugins.map((plugin) => ({ ...plugin, source: 'zip-url',
      originalSource: `https://github.com/X-T-E-R/kiki-plugins/releases/download/fixture/${plugin.id}-1.0.0.zip` })) });
    vi.stubEnv('PATH', root);
    vi.stubEnv('USERPROFILE', root);
    vi.stubEnv('HOME', root);
    vi.stubEnv('KIKI_HOME', home);
    vi.stubEnv('KIKI_DIVE_PREREQUISITE_ASSET_DIR', release);
    vi.stubEnv('KIKI_DIVE_DEVICE_RUNTIME_FILE', join(root, 'offline.json'));
    const plugins = host.app.accessor.get(IPluginService);
    const hosts = host.app.accessor.get(IPluginHostService);
    const settings = host.app.accessor.get(IPluginSettingsService);
    await hosts.ready;
    expect(plugins.divePresetError).toBeUndefined();
    const info = await plugins.getPluginInfo({ id });
    expect(info).toMatchObject({ version: '0.2.0', globalEnabled: false, defaultEnabled: true, state: 'ok' });
    const parsed = await parseManifest(info.root);
    const tools = parsed.manifest?.kiki?.tools;
    expect(tools).toHaveLength(6);
    expect(Buffer.byteLength(JSON.stringify(tools))).toBeLessThanOrEqual(15600);
    expect(parsed.manifest?.kiki?.panels?.[0]?.id).toBe('preview');
    expect(await hosts.list()).toEqual([]);
    const active = async () => (await plugins.listPlugins()).filter((item) => item.globalEnabled).map((item) => item.id);
    expect(await active()).toEqual(['kiki-phone', 'kiki-uu-remote']);
    expect(Object.keys(await plugins.enabledMcpServers())).toHaveLength(2);
    await expect(hosts.execute(id, 'dive_run', {}, new AbortController().signal)).rejects.toThrow('not enabled');
    await expect(hosts.installPrerequisite(id, 'kikidive', false)).rejects.toThrow('consent');
    const entry = createKikiComputerEntry({ platform: process.platform, arch: process.arch, kimiHomeDir: home, plugins, pluginHost: hosts });
    const persist = settings.update.bind(settings);
    let concurrentProbe: ReturnType<NonNullable<IPluginService['refreshDiveRuntime']>> | undefined;
    vi.spyOn(settings, 'update').mockImplementationOnce((input) => {
      concurrentProbe = plugins.refreshDiveRuntime!();
      return persist(input);
    });
    await entry.install(() => {});
    expect((await concurrentProbe)?.binary).toBe(entry.plan?.destination);
    expect(await active()).toEqual([id]);
    expect((await hosts.list()).map((item) => item.definition.name)).toEqual(['dive_targets', 'dive_observe', 'dive_act', 'dive_windows']);
    await vi.waitFor(() => expect(hosts.running(id)).toBe(true));
    expect(await plugins.enabledSystemPrompts()).toEqual([]);
    expect(await plugins.enabledMcpServers()).toEqual({});
    for (const name of legacy) expect(hosts.running(name)).toBe(false);
    await plugins.setPluginEnabled({ id, enabled: true, defaultEnabled: false });
    expect(await active()).toEqual(['kiki-phone', 'kiki-uu-remote']);
    const usage = host.app.accessor.get(IPluginUsageService);
    const scoped = (session: string) => Promise.all([id, ...legacy].map((name) => usage.allows('workspace-a', name, session)));
    usage.setEphemeralSession!('one', { revision: 1, overrides: { [id]: true } });
    expect(await scoped('one')).toEqual([true, false, false, false]);
    expect(await scoped('two')).toEqual([false, true, false, true]);
    usage.clearEphemeralSession!('one');
    expect(await scoped('one')).toEqual([false, true, false, true]);
    await usage.set({ workspaceId: 'workspace-a', pluginId: id, override: 'on' });
    expect(await scoped('one')).toEqual([true, false, false, false]);
    usage.setEphemeralSession!('two', { revision: 1, overrides: { [id]: false } });
    expect(await scoped('two')).toEqual([false, true, false, true]);
    await plugins.setPluginEnabled({ id, enabled: true });
    expect(await active()).toEqual([id]);
    const binary = join(home, 'plugins', 'data', id, 'runtime', '0.6.0', 'x86_64-pc-windows-msvc', 'kikidive.exe');
    expect((await settings.forExecution(id))['managedCliBinaryPath']).toBe(binary);
    expect((await readFile(binary)).length).toBe(57474560);
    const jar = join(binary, '..', 'assets', 'scrcpy-server-v4.0.jar');
    expect((await readFile(jar)).length).toBe(732226);
    const custom = join(root, 'self-managed.exe');
    await writeFile(custom, 'user-owned');
    vi.stubEnv('KIKI_DIVE_CLI_BIN', join(root, 'absent.exe'));
    vi.stubEnv('RUSTCUA_CLI_BIN', custom);
    expect((await entry.detect()).steps[1]?.detail).toBe(custom);
    await settings.update({ pluginId: id, values: { cliBinaryPath: join(root, 'missing.exe') } });
    await expect(entry.install(() => {})).rejects.toThrow('Explicit cliBinaryPath');
    await settings.update({ pluginId: id, values: { cliBinaryPath: custom } });
    await entry.install(() => {});
    expect(await readFile(custom, 'utf8')).toBe('user-owned');
    await settings.update({ pluginId: id, values: { cliBinaryPath: null } });
    vi.stubEnv('RUSTCUA_CLI_BIN', '');
    await writeFile(binary, 'bad');
    expect((await entry.detect()).steps[1]?.state).toBe('failed');
    expect(await active()).toContain('kiki-phone');
    await entry.install(() => {});
    expect((await readFile(binary)).length).toBe(57474560);
    expect(await active()).toEqual([id]);
    await writeFile(jar, Buffer.alloc(732226));
    expect((await entry.detect()).steps[1]?.state).toBe('failed');
    await writeFile(jar, 'previous');
    vi.spyOn(settings, 'update').mockRejectedValueOnce(new Error('settings write failed'));
    await expect(hosts.installPrerequisite(id, 'kikidive', true)).rejects.toThrow('settings write failed');
    expect(await readFile(jar, 'utf8')).toBe('previous');
    await hosts.installPrerequisite(id, 'kikidive', true);
    const bad = join(root, 'corrupt');
    await mkdir(bad);
    await writeFile(join(bad, 'kikidive-neutral-x86_64-pc-windows-msvc.zip'), 'bad');
    vi.stubEnv('KIKI_DIVE_PREREQUISITE_ASSET_DIR', bad);
    await expect(hosts.installPrerequisite(id, 'kikidive', true)).rejects.toThrow('SHA-256 mismatch');
    expect((await readFile(jar)).length).toBe(732226);
    expect((await readFile(binary)).length).toBe(57474560);
    await plugins.setPluginEnabled({ id, enabled: false });
    expect(hosts.running(id)).toBe(false);
    expect((await plugins.enabledSystemPrompts()).map((item) => item.pluginId).toSorted()).toEqual(['kiki-phone', 'kiki-uu-remote']);
    expect(Object.keys(await plugins.enabledMcpServers())).toHaveLength(2);
    await manager.load();
    expect(manager.shouldPresetDive()).toBe(false);
    expect(manager.info(id)?.enabled).toBe(false);
    await plugins.removePlugin({ id });
    await manager.load();
    expect(manager.info(id)).toBeUndefined();
    expect(manager.shouldPresetDive()).toBe(false);
  } finally {
    vi.unstubAllEnvs();
    await manager.dispose();
  }
}, 180000);

const accountPluginId = 'fixture-harness-accounts';
const accountSourceId = `plugin:${accountPluginId}/accounts`;
const accountInput = { engineId: 'agy-cli', accountId: 'account-a', instanceId: 'instance-a', proxy: { mode: 'direct' as const } };

async function installAccountFixture(ignoreCancel = false) {
  const source = join(root, 'accounts');
  const audit = join(root, 'account-audit.jsonl');
  const gate = join(root, 'account-gate');
  await cp(join(import.meta.dirname, '../../fixtures/plugin-harness-accounts'), source, { recursive: true });
  await writeFile(audit, '');
  const plugins = host.app.accessor.get(IPluginService);
  const hosts = host.app.accessor.get(IPluginHostService);
  await hosts.ready;
  const plan = await plugins.previewPlugin({ source });
  expect(plan.contributions).toContain('harness-account-source:accounts');
  expect(plan.consentRequired).toBe(true);
  await plugins.installPlugin({ source, fingerprint: plan.fingerprint, consent: true });
  await host.app.accessor.get(IPluginSettingsService).update({ pluginId: accountPluginId, values: { audit, gate, ignoreCancel } });
  return {
    plugins, hosts, source, gate,
    events: async () => (await readFile(audit, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as { action: string; pid: number; home: string; aborted: boolean; input?: typeof accountInput }),
  };
}

it('discovers explicit harness sources without starting the host and prepares only the selected account', async () => {
  const { hosts, events } = await installAccountFixture();
  const signal = new AbortController().signal;
  expect(await hosts.listHarnessAccountSources()).toEqual([{ id: accountSourceId, label: 'Fixture accounts', engineIds: ['agy-cli', 'codex'] }]);
  expect(hosts.running(accountPluginId)).toBe(false);
  await expect(hosts.prepareHarnessAccount(accountSourceId, { ...accountInput, engineId: 'other' }, signal)).rejects.toThrow(`${accountSourceId}: The source does not support engine other`);
  expect(hosts.running(accountPluginId)).toBe(false);
  expect(await hosts.listHarnessAccounts(accountSourceId, 'codex', signal)).toEqual([
    { id: 'account-a', label: 'Account A', status: 'ready' },
    { id: 'signed-out', label: 'Account B', status: 'signed_out' },
    { id: 'disabled', label: 'Account C', status: 'disabled' },
  ]);
  await expect(hosts.prepareHarnessAccount(accountSourceId, { ...accountInput, accountId: 'signed-out' }, signal)).rejects.toThrow(`${accountSourceId}: Error: Selected account is signed out`);
  const input = { ...accountInput, engineId: 'codex', proxy: { mode: 'custom' as const, url: 'socks5://127.0.0.1:23456' } };
  const lease = await hosts.prepareHarnessAccount(accountSourceId, input, signal);
  expect(lease).toEqual({ connection: { protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:12345/v1', apiKey: 'short-lived-fixture-key', modelIds: ['fixture-model'] }, release: expect.any(Function) });
  await Promise.all([lease.release(), lease.release()]);
  expect(await events()).toMatchObject([
    { action: 'list', engine: 'codex', home: join(root, 'home') },
    { action: 'prepare', input: { accountId: 'signed-out' } },
    { action: 'prepare', input },
    { action: 'release', input, aborted: false },
  ]);
});

it('pins a harness lease past the idle deadline and lets the host go idle after release', async () => {
  const { hosts, events } = await installAccountFixture();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const lease = await hosts.prepareHarnessAccount(accountSourceId, accountInput, new AbortController().signal);
    vi.advanceTimersByTime(90_001);
    expect(hosts.running(accountPluginId)).toBe(true);
    await lease.release();
    expect(await events()).toMatchObject([{ action: 'prepare' }, { action: 'release' }]);
    vi.advanceTimersByTime(90_001);
    expect(hosts.running(accountPluginId)).toBe(false);
  } finally { vi.useRealTimers(); }
});

it('cancels an in-flight prepare and releases a connection returned after cancellation', async () => {
  const { hosts, events, gate } = await installAccountFixture(true);
  const abort = new AbortController();
  const reason = new Error('cancel fixture prepare');
  const input = { ...accountInput, accountId: 'slow' };
  const pending = hosts.prepareHarnessAccount(accountSourceId, input, abort.signal);
  const cancelled = expect(pending).rejects.toBe(reason);
  try {
    await vi.waitFor(async () => expect(await events()).toMatchObject([{ action: 'prepare', input }]));
    abort.abort(reason);
    await cancelled;
  } finally { await writeFile(gate, 'allow late result'); }
  await vi.waitFor(async () => expect(await events()).toMatchObject([{ action: 'prepare' }, { action: 'release', input, aborted: false }]));
  await expect(hosts.listHarnessAccounts(accountSourceId, 'agy-cli', new AbortController().signal)).resolves.toHaveLength(3);
});

it('releases invalid connections and revokes live leases on disable and removal', async () => {
  const { plugins, hosts, events } = await installAccountFixture();
  const signal = new AbortController().signal;
  await expect(hosts.prepareHarnessAccount(accountSourceId, { ...accountInput, accountId: 'invalid' }, signal)).rejects.toThrow(`${accountSourceId}: The adapter returned an invalid prepared connection`);
  const disabled = await hosts.prepareHarnessAccount(accountSourceId, accountInput, signal);
  await plugins.setPluginEnabled({ id: accountPluginId, enabled: false });
  expect(await hosts.listHarnessAccountSources()).toEqual([]);
  await expect(hosts.prepareHarnessAccount(accountSourceId, accountInput, signal)).rejects.toThrow(`${accountSourceId}: The source is not enabled`);
  await disabled.release();
  await plugins.setPluginEnabled({ id: accountPluginId, enabled: true });
  const removed = await hosts.prepareHarnessAccount(accountSourceId, accountInput, signal);
  await plugins.removePlugin({ id: accountPluginId });
  await expect(hosts.listHarnessAccounts(accountSourceId, 'agy-cli', signal)).rejects.toThrow(accountSourceId);
  await removed.release();
  expect((await events()).map(({ action }) => action)).toEqual(['prepare', 'release', 'prepare', 'release', 'prepare', 'release']);
});

it('releases outstanding harness leases before App shutdown', async () => {
  const { hosts, events } = await installAccountFixture();
  const lease = await hosts.prepareHarnessAccount(accountSourceId, accountInput, new AbortController().signal);
  await hosts.stopAll();
  await lease.release();
  expect(hosts.running(accountPluginId)).toBe(false);
  expect(await events()).toMatchObject([{ action: 'prepare' }, { action: 'release', input: accountInput }]);
});

it('drains the original harness prepare before replacing the plugin and admits later calls to the new host', async () => {
  const { plugins, hosts, events, source, gate } = await installAccountFixture();
  const signal = new AbortController().signal;
  const preparing = hosts.prepareHarnessAccount(accountSourceId, { ...accountInput, accountId: 'slow' }, signal);
  let mutation: Promise<unknown> | undefined;
  let subscription: { dispose(): void } | undefined;
  try {
    await vi.waitFor(async () => expect(await events()).toMatchObject([{ action: 'prepare' }]));
    const manifestPath = join(source, 'kimi.plugin.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.version = '2.0.0';
    manifest['x-kiki'].harnessAccountSources[0].label = 'Updated fixture';
    await writeFile(manifestPath, JSON.stringify(manifest));
    const plan = await plugins.previewPlugin({ source });
    expect(plan.changes).toContain('harness account source definitions changed');
    const changing = new Promise<void>((resolveChange) => { subscription = plugins.onWillChange(() => resolveChange()); });
    mutation = plugins.installPlugin({ source, fingerprint: plan.fingerprint });
    await changing;
    const abort = new AbortController();
    const cancelled = expect(hosts.listHarnessAccounts(accountSourceId, 'agy-cli', abort.signal)).rejects.toHaveProperty('name', 'AbortError');
    abort.abort();
    await cancelled;
    const later = hosts.listHarnessAccounts(accountSourceId, 'agy-cli', signal);
    expect(await events()).toMatchObject([{ action: 'prepare' }]);
    await writeFile(gate, 'prepare can finish');
    const lease = await preparing;
    await mutation;
    await expect(later).resolves.toHaveLength(3);
    await lease.release();
    expect(await hosts.listHarnessAccountSources()).toMatchObject([{ label: 'Updated fixture' }]);
    const [prepared, released, listed] = await events();
    expect([prepared?.action, released?.action, listed?.action]).toEqual(['prepare', 'release', 'list']);
    expect(released?.pid).toBe(prepared?.pid);
    expect(listed?.pid).not.toBe(prepared?.pid);
  } finally {
    subscription?.dispose();
    await writeFile(gate, 'allow test cleanup');
    await Promise.allSettled([preparing, mutation]);
  }
});

it('keeps release bound to the original host after an unexpected child exit and logs sanitized stderr diagnostics', async () => {
  const { hosts, events } = await installAccountFixture();
  const signal = new AbortController().signal;
  const old = await hosts.prepareHarnessAccount(accountSourceId, { ...accountInput, accountId: 'exit' }, signal);
  await vi.waitFor(() => expect(hosts.running(accountPluginId)).toBe(false));
  expect(logWarn).toHaveBeenCalledWith('Plugin host exited unexpectedly', expect.objectContaining({
    pluginId: accountPluginId,
    code: 9,
    activeHarnessLeases: 1,
    stderrTail: expect.stringContaining('Bearer [redacted]'),
  }));
  expect(JSON.stringify(logWarn.mock.calls)).not.toContain('secret-bearer-token-12345');
  const current = await hosts.prepareHarnessAccount(accountSourceId, accountInput, signal);
  await old.release();
  expect((await events()).map(({ action }) => action)).toEqual(['prepare', 'prepare']);
  await current.release();
  const [first, second, released] = await events();
  expect(released).toMatchObject({ action: 'release', pid: second?.pid, input: accountInput });
  expect(released?.pid).not.toBe(first?.pid);
});

it('backs off repeated RPC handshake timeouts and isolates background resident reload failures from onUnexpectedError', async () => {
  vi.useFakeTimers();
  const unexpected: unknown[] = [];
  setUnexpectedErrorHandler((error) => unexpected.push(error));
  let silentHost: PluginHost | undefined;
  try {
    const silentEntry = join(root, 'silent-entry.mjs');
    await writeFile(silentEntry, 'await new Promise(() => {});\n');
    silentHost = new PluginHost('fixture-silent', silentEntry, []);

    const firstAttempt = silentHost.activate({}, join(root, 'user'), join(root, 'data'));
    const firstHandled = firstAttempt.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(15_000);
    const firstError = await firstHandled;
    expect(firstError).toBeInstanceOf(Error);
    expect((firstError as Error).message).toContain('RPC handshake timed out');

    const immediateRetry = await silentHost.activate({}, join(root, 'user'), join(root, 'data')).catch((error: unknown) => error);
    expect(immediateRetry).toBe(firstError);

    await vi.advanceTimersByTimeAsync(15_000);
    const secondAttempt = silentHost.activate({}, join(root, 'user'), join(root, 'data'));
    const secondHandled = secondAttempt.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(15_000);
    const secondError = await secondHandled;
    expect(secondError).toBeInstanceOf(Error);
    expect(secondError).not.toBe(firstError);

    await vi.advanceTimersByTimeAsync(20_000);
    const stillCooling = await silentHost.activate({}, join(root, 'user'), join(root, 'data')).catch((error: unknown) => error);
    expect(stillCooling).toBe(secondError);

    vi.useRealTimers();
    silentHost.stop();
    silentHost = undefined;

    const brokenSource = join(root, 'broken-resident');
    await mkdir(brokenSource);
    await writeFile(join(brokenSource, 'kimi.plugin.json'), JSON.stringify({
      name: 'fixture-broken-resident',
      version: '1.0.0',
      'x-kiki': {
        engines: { kiki: '^0.4.0' },
        entry: './entry.mjs',
        activation: 'app',
      },
    }));
    await writeFile(join(brokenSource, 'entry.mjs'), 'export function register() {} export function activate() { throw new Error("resident boom"); }\n');
    const plugins = host.app.accessor.get(IPluginService);
    const hosts = host.app.accessor.get(IPluginHostService);
    await hosts.ready;
    const plan = await plugins.previewPlugin({ source: brokenSource });
    await plugins.installPlugin({ source: brokenSource, fingerprint: plan.fingerprint, consent: true });
    expect(unexpected).toEqual([]);
  } finally {
    vi.useRealTimers();
    silentHost?.stop();
    resetUnexpectedErrorHandler();
  }
});

it('preserves an unchanged plugin host with active harness leases across global reloadPlugins and list calls', async () => {
  const { plugins, hosts, events } = await installAccountFixture();
  const signal = new AbortController().signal;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const lease = await hosts.prepareHarnessAccount(accountSourceId, accountInput, signal);
    await hosts.listHarnessAccounts(accountSourceId, 'agy-cli', signal);
    await plugins.reloadPlugins();
    vi.advanceTimersByTime(120_000);
    expect(hosts.running(accountPluginId)).toBe(true);
    await hosts.listHarnessAccounts(accountSourceId, 'agy-cli', signal);
    const recorded = await events();
    expect(recorded.map(({ action }) => action)).toEqual(['prepare', 'list', 'list']);
    expect(new Set(recorded.map(({ pid }) => pid)).size).toBe(1);
    await lease.release();
    vi.advanceTimersByTime(90_001);
    expect(hosts.running(accountPluginId)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('updates and rolls back an active resident app plugin without EBUSY even when an external process holds cwd on managed/<id>', async () => {
  const source = join(root, 'resident-ebusy');
  await mkdir(source);
  const manifest = (version: string) => JSON.stringify({
    name: 'fixture-resident-ebusy',
    version,
    'x-kiki': {
      engines: { kiki: '^0.4.0' },
      entry: './entry.mjs',
      activation: 'app',
      permissions: { uiPanel: true },
      panels: [{ schemaVersion: 1, id: 'status', label: 'Status', slot: 'sidebar', path: './panel.html' }],
    },
  });
  const entry = (version: string) => [
    'import { spawn } from "node:child_process";',
    'let grandchild;',
    'export function register() {}',
    'export function activate() {',
    '  grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore", windowsHide: true });',
    '}',
    'export function deactivate() { grandchild?.kill(); }',
    `export async function handlePanelRequest() { return { version: ${JSON.stringify(version)}, pid: process.pid, cwd: process.cwd(), pluginRoot: process.env.KIKI_PLUGIN_ROOT, grandchildPid: grandchild?.pid }; }`,
    '',
  ].join('\n');
  await writeFile(join(source, 'kimi.plugin.json'), manifest('1.0.0'));
  await writeFile(join(source, 'panel.html'), '<!doctype html><title>v1</title>');
  await writeFile(join(source, 'obsolete-v1.txt'), 'v1-only');
  await writeFile(join(source, 'entry.mjs'), entry('1.0.0'));

  const plugins = host.app.accessor.get(IPluginService);
  const hosts = host.app.accessor.get(IPluginHostService);
  await hosts.ready;

  const planV1 = await plugins.previewPlugin({ source });
  await plugins.installPlugin({ source, fingerprint: planV1.fingerprint, consent: true, defaultEnabled: true });
  await vi.waitFor(() => expect(hosts.running('fixture-resident-ebusy')).toBe(true));

  const v1 = await hosts.requestPanel('fixture-resident-ebusy', 'status', 'info', {}) as {
    version: string;
    pid: number;
    cwd: string;
    pluginRoot: string;
    grandchildPid?: number;
  };
  expect(v1.version).toBe('1.0.0');
  const managedRoot = join(root, 'home', 'plugins', 'managed', 'fixture-resident-ebusy');
  expect(resolve(v1.pluginRoot)).toBe(resolve(managedRoot));
  if (process.platform === 'win32') {
    expect(resolve(v1.cwd).toLowerCase()).not.toBe(resolve(managedRoot).toLowerCase());
  }

  let externalCwdHolder: ChildProcess | undefined;
  try {
    externalCwdHolder = spawn(process.execPath, ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 60000);'], {
      cwd: managedRoot,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    await new Promise<void>((resolveReady, rejectReady) => {
      externalCwdHolder!.once('error', rejectReady);
      externalCwdHolder!.stdout!.once('data', () => resolveReady());
    });

    await rm(join(source, 'obsolete-v1.txt'));
    await writeFile(join(source, 'kimi.plugin.json'), manifest('2.0.0'));
    await writeFile(join(source, 'entry.mjs'), entry('2.0.0'));
    await writeFile(join(source, 'added-v2.txt'), 'v2-only');

    const planV2 = await plugins.previewPlugin({ source });
    const updated = await plugins.installPlugin({ source, fingerprint: planV2.fingerprint, consent: true });
    expect(updated.version).toBe('2.0.0');
    await vi.waitFor(() => expect(hosts.running('fixture-resident-ebusy')).toBe(true));

    const v2 = await hosts.requestPanel('fixture-resident-ebusy', 'status', 'info', {}) as {
      version: string;
      pid: number;
    };
    expect(v2.version).toBe('2.0.0');
    expect(v2.pid).not.toBe(v1.pid);
    await expect(readFile(join(managedRoot, 'added-v2.txt'), 'utf8')).resolves.toBe('v2-only');
    await expect(readFile(join(managedRoot, 'obsolete-v1.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    const rolledBack = await plugins.rollbackPlugin({ id: 'fixture-resident-ebusy' });
    expect(rolledBack.version).toBe('1.0.0');
    await vi.waitFor(() => expect(hosts.running('fixture-resident-ebusy')).toBe(true));

    const afterRollback = await hosts.requestPanel('fixture-resident-ebusy', 'status', 'info', {}) as {
      version: string;
      pid: number;
    };
    expect(afterRollback.version).toBe('1.0.0');
    expect(afterRollback.pid).not.toBe(v2.pid);
    await expect(readFile(join(managedRoot, 'obsolete-v1.txt'), 'utf8')).resolves.toBe('v1-only');
    await expect(readFile(join(managedRoot, 'added-v2.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    if (externalCwdHolder !== undefined && externalCwdHolder.exitCode === null) {
      const exited = new Promise<void>((resolveExit) => externalCwdHolder!.once('exit', () => resolveExit()));
      externalCwdHolder.kill('SIGKILL');
      await exited;
    }
  }
});
