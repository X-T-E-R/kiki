import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { TestInstantiationService } from '#/_base/di/test';
import { IConfigService } from '#/app/config/config';
import { PluginManager } from '#/app/plugin/manager';
import { parseManifest } from '#/app/plugin/manifest';
import { PluginHost } from '#/app/plugin/host';
import { IPluginService } from '#/app/plugin/plugin';
import { IPluginSettingsService, PluginSettingsService } from '#/app/plugin/pluginSettingsService';
import { StubConfigService } from '../../kosong/stubs';

const homes: string[] = [];
async function temp(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'kiki-plugin-contribution-'));
  homes.push(root);
  return root;
}
afterEach(async () => {
  for (const root of homes.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function manifest(description = 'Echo value', permission = 'workspace') {
  return {
    name: 'example',
    'x-kiki': {
      engines: { kiki: '^0.4.0' },
      permissions: { fs: permission },
      entry: './entry.mjs',
      tools: [{ schemaVersion: 1, name: 'echo', description, accesses: [{ kind: 'all' }] }],
      providerPresets: [{ schemaVersion: 1, id: 'demo', label: 'Demo', protocol: 'openai', baseUrl: 'https://example.com/v1', models: ['model'] }],
    },
  };
}

async function makeSource(dir: string, data: unknown = manifest()): Promise<void> {
  await writeFile(path.join(dir, 'kimi.plugin.json'), JSON.stringify(data));
  await writeFile(path.join(dir, 'entry.mjs'), 'export function register() {}');
}

describe('plugin extension compatibility and consent', () => {
  it.each([undefined, false, true])('preserves concurrencySafe=%s through manifest parsing and runner registration', async (concurrencySafe) => {
    const root = await temp();
    const data = manifest();
    const definition = { ...data['x-kiki'].tools[0]!, concurrencySafe };
    data['x-kiki'].tools = [definition];
    await makeSource(root, data);
    await writeFile(path.join(root, 'entry.mjs'), `export function register(api) { api.registerTool(${JSON.stringify(definition)}, async () => ({ output: 'registered' })); }`);
    const parsed = await parseManifest(root);
    expect(parsed.diagnostics).toEqual([]);
    const tools = parsed.manifest!.kiki!.tools!;
    expect(tools[0]?.concurrencySafe).toBe(concurrencySafe);
    expect(tools[0]?.accesses).toEqual([{ kind: 'all' }]);
    const host = new PluginHost('example', path.join(root, 'entry.mjs'), tools);
    try {
      await expect(host.execute('echo', {}, new AbortController().signal)).resolves.toMatchObject({ output: 'registered' });
    } finally { host.stop(); }
  });

  it('rejects non-boolean concurrency declarations and registration drift', async () => {
    const root = await temp();
    const data = manifest();
    await makeSource(root, { ...data, 'x-kiki': { ...data['x-kiki'], tools: [{ ...data['x-kiki'].tools[0]!, concurrencySafe: 'true' }] } });
    expect((await parseManifest(root)).diagnostics.some((item) => item.severity === 'error')).toBe(true);
    await makeSource(root, data);
    await writeFile(path.join(root, 'entry.mjs'), `export function register(api) { api.registerTool(${JSON.stringify({ ...data['x-kiki'].tools[0]!, concurrencySafe: true })}, async () => ({ output: 'must not run' })); }`);
    const parsed = await parseManifest(root);
    const host = new PluginHost('example', path.join(root, 'entry.mjs'), parsed.manifest!.kiki!.tools!);
    try {
      await expect(host.execute('echo', {}, new AbortController().signal)).rejects.toThrow('changed tool definition');
    } finally { host.stop(); }
  });

  it('accepts each plugin tier and all canonical extension slots', async () => {
    const root = await temp();
    const data = manifest();
    const slots = [
      'E1:llm-adapter', 'E2:llm-request', 'E3:llm-stream', 'E4:llm-error-recovery',
      'E5:prompt-context', 'E6:context-compaction', 'E7:agent-loop', 'E8:tool-pipeline',
      'E9:subagent-dispatch', 'E10:executor-registry', 'E11:session-state', 'E12:server-gui-slots',
    ];
    for (const tier of ['in-process', 'worker-isolate', 'process-isolated']) {
      await makeSource(root, { ...data, 'x-kiki': { ...data['x-kiki'], tier, slots } });
      const parsed = await parseManifest(root);
      expect(parsed.diagnostics).toEqual([]);
      expect(parsed.manifest?.kiki).toMatchObject({ tier, slots });
    }
  });

  it('keeps tier and slots optional for existing Kiki manifests', async () => {
    const root = await temp();
    await makeSource(root, manifest());
    const parsed = await parseManifest(root);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.manifest?.kiki?.tier).toBeUndefined();
    expect(parsed.manifest?.kiki?.slots).toBeUndefined();
    expect(parsed.manifest?.kiki?.entry).toBe(path.join(await realpath(root), 'entry.mjs'));
  });

  it('rejects unknown tiers and extension slots', async () => {
    const root = await temp();
    const data = manifest();
    for (const extension of [
      { ...data['x-kiki'], tier: 'sandboxed' },
      { ...data['x-kiki'], slots: ['E13:unknown'] },
    ]) {
      await makeSource(root, { ...data, 'x-kiki': extension });
      const parsed = await parseManifest(root);
      expect(parsed.diagnostics.map((item) => item.message).join(' ')).toContain('Invalid x-kiki extension');
    }
  });

  it('requires engines.kiki and an executable entry for declared slots', async () => {
    const root = await temp();
    const data = manifest();
    await makeSource(root, { ...data, 'x-kiki': { ...data['x-kiki'], engines: undefined, entry: undefined, slots: ['E1:llm-adapter'] } });
    const parsed = await parseManifest(root);
    const message = parsed.diagnostics.map((item) => item.message).join(' ');
    expect(message).toContain('x-kiki.engines.kiki is required for Kiki contributions');
    expect(message).toContain('x-kiki.entry is required for executable contributions');
  });

  it('validates harness account source declarations, including required engine and entry', async () => {
    const root = await temp();
    const source = { schemaVersion: 1, id: 'accounts', label: 'Accounts', engineIds: ['agy-cli', 'codex'] };
    const extension = { engines: { kiki: '>=0.4.2' }, entry: './entry.mjs', harnessAccountSources: [source] };
    for (const [changes, expected] of [
      [{ engines: undefined }, 'x-kiki.engines.kiki is required'],
      [{ entry: undefined }, 'x-kiki.entry is required'],
      [{ harnessAccountSources: [source, source] }, 'Duplicate executable contribution id'],
      [{ harnessAccountSources: [{ ...source, engineIds: [] }] }, 'Invalid x-kiki extension'],
      [{ harnessAccountSources: [{ ...source, engineIds: ['codex', 'codex'] }] }, 'Duplicate engine id'],
    ] as const) {
      await makeSource(root, { name: 'example', 'x-kiki': { ...extension, ...changes } });
      expect((await parseManifest(root)).diagnostics.map(({ message }) => message).join(' ')).toContain(expected);
    }
    await makeSource(root, { name: 'example', 'x-kiki': extension });
    expect((await parseManifest(root)).manifest?.kiki?.harnessAccountSources).toEqual([source]);
  });

  it.each([
    ['missing', 'incomplete contributions'],
    ['changed', 'harness account source definition mismatch'],
    ['undeclared', 'harness account source definition mismatch'],
    ['duplicate', 'Invalid or duplicate harness account source'],
  ] as const)('rejects %s harness account registration at the real runner handshake', async (kind, expected) => {
    const root = await temp();
    const source = { schemaVersion: 1 as const, id: 'accounts', label: 'Accounts', engineIds: ['agy-cli'] };
    const registered = kind === 'changed' ? { ...source, engineIds: ['codex'] } : kind === 'undeclared' ? { ...source, id: 'undeclared' } : source;
    const code = `api.registerHarnessAccountSource(${JSON.stringify(registered)}, { list() {}, prepare() {}, release() {} });`;
    const entry = path.join(root, 'entry.mjs');
    await writeFile(entry, `export function register(api) { ${kind === 'missing' ? '' : kind === 'duplicate' ? code.repeat(2) : code} }`);
    const host = new PluginHost('example', entry, [], [], [], undefined, root, [], [source]);
    try {
      await expect(host.listHarnessAccounts('accounts', 'agy-cli', new AbortController().signal, {})).rejects.toThrow(expected);
    } finally { await host.stopAndWait(); }
  });

  it('validates harness quota source declarations, including the five-minute minimum', async () => {
    const root = await temp();
    const source = { schemaVersion: 1, id: 'example', label: 'Example', engineIds: ['agy-cli'], minRefreshIntervalMs: 300_000 };
    const extension = { engines: { kiki: '>=0.4.2' }, entry: './entry.mjs', harnessQuotaSources: [source] };
    for (const [changes, expected] of [
      [{ entry: undefined }, 'x-kiki.entry is required'],
      [{ harnessQuotaSources: [source, source] }, 'Duplicate executable contribution id'],
      [{ harnessQuotaSources: [{ ...source, minRefreshIntervalMs: 1_000 }] }, 'Invalid x-kiki extension'],
    ] as const) {
      await makeSource(root, { name: 'example', 'x-kiki': { ...extension, ...changes } });
      expect((await parseManifest(root)).diagnostics.map(({ message }) => message).join(' ')).toContain(expected);
    }
    await makeSource(root, { name: 'example', 'x-kiki': extension });
    expect((await parseManifest(root)).manifest?.kiki?.harnessQuotaSources).toEqual([source]);
  });

  it.each([
    ['missing', 'incomplete contributions'],
    ['changed', 'harness quota source definition mismatch'],
    ['undeclared', 'harness quota source definition mismatch'],
    ['duplicate', 'Invalid or duplicate harness quota source'],
  ] as const)('rejects %s harness quota registration at the real runner handshake', async (kind, expected) => {
    const root = await temp();
    const source = { schemaVersion: 1 as const, id: 'example', label: 'Example', engineIds: ['agy-cli'] };
    const registered = kind === 'changed' ? { ...source, engineIds: ['codex'] } : kind === 'undeclared' ? { ...source, id: 'other' } : source;
    const code = `api.registerHarnessQuotaSource(${JSON.stringify(registered)}, { async read() { return { readings: [] }; } });`;
    const entry = path.join(root, 'entry.mjs');
    await writeFile(entry, `export function register(api) { ${kind === 'missing' ? '' : kind === 'duplicate' ? code.repeat(2) : code} }`);
    const host = new PluginHost('example', entry, [], [], [], undefined, root, [], [], undefined, [source]);
    try {
      await expect(host.readHarnessQuota('example', new AbortController().signal, {})).rejects.toThrow(expected);
    } finally { await host.stopAndWait(); }
  });

  it('returns one quota batch from a custom plugin host', async () => {
    const root = await temp();
    const source = { schemaVersion: 1 as const, id: 'example', label: 'Example', engineIds: ['fixture-acp'] };
    const entry = path.join(root, 'entry.mjs');
    await writeFile(entry, `export function register(api) { api.registerHarnessQuotaSource(${JSON.stringify(source)}, { async read() { return { readings: [{ accountId: 'work', modelIds: ['fixture-model'], unit: 'percent', remaining: 80 }] }; } }); }`);
    const host = new PluginHost('example', entry, [], [], [], undefined, root, [], [], undefined, [source]);
    try {
      await expect(host.readHarnessQuota('example', new AbortController().signal, {})).resolves.toEqual([
        { accountId: 'work', modelIds: ['fixture-model'], unit: 'percent', remaining: 80 },
      ]);
    } finally { await host.stopAndWait(); }
  });

  it('reads quota again after the plugin child retires on idle', async () => {
    const root = await temp();
    const source = { schemaVersion: 1 as const, id: 'example', label: 'Example', engineIds: ['agy-cli'] };
    const entry = path.join(root, 'entry.mjs');
    await writeFile(entry, `export function register(api) { api.registerHarnessQuotaSource(${JSON.stringify(source)}, { async read() { return { readings: [{ accountId: 'work', unit: 'percent', remaining: 80 }] }; } }); }`);
    const host = new PluginHost('example', entry, [], [], [], undefined, root, [], [], undefined, [source]);
    const signal = new AbortController().signal;
    const readings = [{ accountId: 'work', unit: 'percent', remaining: 80 }];
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await expect(host.readHarnessQuota('example', signal, {})).resolves.toEqual(readings);
      await vi.advanceTimersByTimeAsync(90_000);
      vi.useRealTimers();
      await expect(host.readHarnessQuota('example', signal, {})).resolves.toEqual(readings);
    } finally {
      vi.useRealTimers();
      await host.stopAndWait();
    }
  });

  it('accepts a plugin that requires the 0.4.1 home bridge', async () => {
    const root = await temp();
    const data = manifest();
    data['x-kiki'].engines.kiki = '>=0.4.1';
    await makeSource(root, data);
    const parsed = await parseManifest(root);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.manifest?.kiki?.engines).toEqual({ kiki: '>=0.4.1' });
  });

  it('refuses unsupported engine or extension versions, and an unknown wire protocol', async () => {
    const root = await temp();
    await makeSource(root);
    for (const [change, expected] of [
      [(value: ReturnType<typeof manifest>) => { value['x-kiki'].engines.kiki = '^9.0.0'; }, 'requires Kiki'],
      [(value: ReturnType<typeof manifest>) => { value['x-kiki'].tools[0]!.schemaVersion = 2; }, 'Invalid x-kiki'],
      [(value: ReturnType<typeof manifest>) => { value['x-kiki'].providerPresets[0]!.protocol = 'other'; }, 'Invalid x-kiki'],
    ] as const) {
      const data = manifest();
      change(data);
      await writeFile(path.join(root, 'kimi.plugin.json'), JSON.stringify(data));
      const parsed = await parseManifest(root);
      expect(parsed.diagnostics.map((entry) => entry.message).join(' ')).toContain(expected);
      const manager = new PluginManager({ kimiHomeDir: await temp() });
      await expect(manager.install(root)).rejects.toThrow();
    }
  });

  it('keeps one-time source consent when declarations change and requires consent for another source', async () => {
    const home = await temp();
    const root = await temp();
    const manager = new PluginManager({ kimiHomeDir: home });
    await makeSource(root);
    const initial = await manager.preview(root);
    expect(initial.consentRequired).toBe(true);
    await manager.install(root, { fingerprint: initial.fingerprint, consent: true });
    await makeSource(root, manifest('Changed description', 'outside'));
    const update = await manager.preview(root);
    expect(update.changes).toContain('permissions changed');
    expect(update.changes).toContain('tool definitions changed');
    expect(update.consentRequired).toBe(false);
    await manager.install(root, { fingerprint: update.fingerprint });
    expect(manager.info('example')?.manifest?.kiki?.tools?.[0]?.description).toBe('Changed description');
    expect(manager.info('example')?.rollback?.source).toBe('local-path');
    await manager.rollback('example');
    expect(manager.info('example')?.manifest?.kiki?.tools?.[0]?.description).toBe('Echo value');
    expect(manager.info('example')?.rollback?.version).toBeUndefined();
    const reloaded = new PluginManager({ kimiHomeDir: home });
    await reloaded.load();
    expect(reloaded.info('example')?.manifest?.kiki?.tools?.[0]?.description).toBe('Echo value');
    const replacement = await temp();
    await makeSource(replacement);
    const replacementPlan = await reloaded.preview(replacement);
    expect(replacementPlan.consentRequired).toBe(true);
    await expect(reloaded.install(replacement, { fingerprint: replacementPlan.fingerprint })).rejects.toThrow('consent required');
    await reloaded.install(replacement, { fingerprint: replacementPlan.fingerprint, consent: true });
  });

  it('rejects files changed since preview', async () => {
    const root = await temp();
    const manager = new PluginManager({ kimiHomeDir: await temp() });
    await makeSource(root);
    const plan = await manager.preview(root);
    await writeFile(path.join(root, 'entry.mjs'), 'export function register() { throw Error("changed") }');
    await expect(manager.install(root, { fingerprint: plan.fingerprint, consent: true })).rejects.toThrow('changed since');
    expect(manager.get('example')).toBeUndefined();
  });

  it('accepts versioned sandbox panels and declarative commands, rejecting undeclared panel permission', async () => {
    const root = await temp();
    const data = { name: 'writer', 'x-kiki': {
      engines: { kiki: '^0.4.0' }, permissions: { uiPanel: true },
      panels: [{ schemaVersion: 1, id: 'editor', label: 'Editor', slot: 'workspace', path: './editor.html' }],
      commands: [{ schemaVersion: 1, name: 'draft', description: 'Draft a passage', prompt: 'Draft the next passage' }],
    } };
    await writeFile(path.join(root, 'kimi.plugin.json'), JSON.stringify(data));
    await writeFile(path.join(root, 'editor.html'), '<h1>Editor</h1>');
    const parsed = await parseManifest(root);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.manifest?.kiki?.panels?.[0]?.id).toBe('editor');
    const manager = new PluginManager({ kimiHomeDir: await temp() });
    const plan = await manager.preview(root);
    expect(plan.contributions).toEqual(['panel:editor', 'command:draft']);
    delete (data['x-kiki'] as { permissions?: unknown }).permissions;
    await writeFile(path.join(root, 'kimi.plugin.json'), JSON.stringify(data));
    expect((await parseManifest(root)).diagnostics.map((item) => item.message).join(' ')).toContain('uiPanel');
  });

  it('accepts a settings panel and grouped settings properties', async () => {
    const root = await temp();
    const data = { name: 'writer', 'x-kiki': {
      engines: { kiki: '^0.4.0' }, permissions: { uiPanel: true },
      panels: [{ schemaVersion: 1, id: 'settings', label: 'Settings', slot: 'settings', path: './settings.html' }],
      settings: { schemaVersion: 1, schema: { type: 'object', properties: {
        defaultImageProvider: { type: 'string', title: 'Default image', enum: ['openai-image'] },
        openai__removed: { type: 'boolean', hidden: true, group: 'openai', groupTitle: 'OpenAI' },
        openai__note: { type: 'string', title: 'Note', multiline: true, advanced: true, group: 'openai', groupTitle: 'OpenAI' },
      } } },
    } };
    await writeFile(path.join(root, 'kimi.plugin.json'), JSON.stringify(data));
    await writeFile(path.join(root, 'settings.html'), '<h1>Settings</h1>');
    const parsed = await parseManifest(root);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.manifest?.kiki?.panels?.[0]?.slot).toBe('settings');
    expect(parsed.manifest?.kiki?.settings?.schema.properties['openai__removed']?.hidden).toBe(true);
  });

  it('accepts per-language settings text beside the untranslated string, and still rejects unknown keys', async () => {
    const root = await temp();
    const settings = { schemaVersion: 1, schema: { type: 'object', properties: {
      openai__apiKey: { type: 'string', title: 'API key', secret: true, group: 'openai', groupTitle: 'OpenAI Media',
        localizations: { zh: { title: 'API 密钥', groupTitle: 'OpenAI 媒体' }, 'zh-Hans': { description: '用于替换的密钥' } } },
    } } };
    const data = { name: 'writer', 'x-kiki': { engines: { kiki: '^0.4.0' }, permissions: { secrets: true }, settings } };
    await writeFile(path.join(root, 'kimi.plugin.json'), JSON.stringify(data));
    const parsed = await parseManifest(root);
    expect(parsed.diagnostics).toEqual([]);
    const property = parsed.manifest?.kiki?.settings?.schema.properties['openai__apiKey'];
    expect(property?.title).toBe('API key');
    expect(property?.localizations?.['zh']?.title).toBe('API 密钥');
    expect(property?.localizations?.['zh-Hans']?.description).toBe('用于替换的密钥');

    settings.schema.properties.openai__apiKey.localizations.zh = { title: 'API 密钥', help: 'not a settings field' } as never;
    await writeFile(path.join(root, 'kimi.plugin.json'), JSON.stringify(data));
    expect((await parseManifest(root)).diagnostics.some((item) => item.severity === 'error')).toBe(true);
  });

  it('validates ASR provider declarations and selected connection settings', async () => {
    const root = await temp();
    const definition = { id: 'speech', label: 'Speech', description: 'Fixture speech recognition', connectionSetting: 'connectionId' };
    const settings = { schemaVersion: 1, schema: { type: 'object', properties: { connectionId: { type: 'string' } } } };
    const data = { name: 'asr', 'x-kiki': { engines: { kiki: '^0.4.0' }, entry: './entry.mjs', asrProviders: [definition], settings } };
    await makeSource(root, data);
    const parsed = await parseManifest(root);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.manifest?.kiki?.asrProviders).toEqual([definition]);

    for (const [extension, expected] of [
      [{ ...data['x-kiki'], entry: undefined }, 'x-kiki.entry is required'],
      [{ ...data['x-kiki'], settings: undefined }, 'connectionSetting must name a declared string setting'],
      [{ ...data['x-kiki'], asrProviders: [definition, definition] }, 'Duplicate executable contribution id'],
      [{ ...data['x-kiki'], asrProviders: [{ ...definition, unexpected: true }] }, 'Invalid x-kiki extension'],
    ] as const) {
      await makeSource(root, { name: 'asr', 'x-kiki': extension });
      expect((await parseManifest(root)).diagnostics.map((item) => item.message).join(' ')).toContain(expected);
    }
  });

  it('discovers inline ASR registrations from a real child and still requires manifest providers', async () => {
    const root = await temp();
    const entry = path.join(root, 'entry.mjs');
    const inline = { id: 'inline-speech', label: 'Inline speech', connectionSetting: 'connectionId' };
    await writeFile(entry, `export function register(api) { api.registerAsrProvider(${JSON.stringify(inline)}, { transcribe: async (input) => ({ text: input.wavPath }) }); }`);
    const host = new PluginHost('example', entry, [], [], [], undefined, root, [], [], undefined, [], undefined, undefined, [], ['connectionId']);
    try {
      await expect(host.listAsrProviders()).resolves.toEqual([inline]);
    } finally { await host.stopAndWait(); }

    const invalid = { id: 'invalid-speech', label: 'Invalid speech', connectionSetting: 'missingSetting' };
    await writeFile(entry, `export function register(api) { api.registerAsrProvider(${JSON.stringify(invalid)}, { transcribe: async () => ({ text: 'invalid' }) }); }`);
    const invalidHost = new PluginHost('example', entry, [], [], [], undefined, root, [], [], undefined, [], undefined, undefined, [], ['connectionId']);
    try {
      await expect(invalidHost.listAsrProviders()).rejects.toThrow('Plugin ASR provider definition mismatch');
    } finally { await invalidHost.stopAndWait(); }

    await writeFile(entry, 'export function register() {}');
    const missing = new PluginHost('example', entry, [], [], [], undefined, root, [], [], undefined, [], undefined, undefined, [inline], ['connectionId']);
    try {
      await expect(missing.listAsrProviders()).rejects.toThrow('Plugin registered incomplete contributions');
    } finally { await missing.stopAndWait(); }
  });

  it('parses the sibling Kiki Media package when that checkout is present', async () => {
    const root = 'C:/Programs/AI/EasyAgent/systems/kiki-plugins/plugins/official/kiki-media';
    if (!existsSync(root)) return;
    const parsed = await parseManifest(root);
    expect(parsed.diagnostics.filter((item) => item.severity === 'error')).toEqual([]);
    expect(parsed.manifest?.kiki?.panels?.some((panel) => panel.slot === 'settings' && panel.id === 'settings')).toBe(true);
  });

  it('accepts strictly declarative skin tokens but rejects CSS injection', async () => {
    const root = await temp();
    const data = {
      name: 'skin', 'x-kiki': { engines: { kiki: '^0.4.0' }, themes: [{ schemaVersion: 1, id: 'paper', label: 'Paper', base: 'light', path: './skin.json' }] },
    };
    await writeFile(path.join(root, 'kimi.plugin.json'), JSON.stringify(data));
    await writeFile(path.join(root, 'skin.json'), JSON.stringify({ kind: 'kiki-skin', version: 1, name: 'Paper', variants: { light: { colors: { accent: '#123' } } } }));
    expect((await parseManifest(root)).manifest?.kiki?.themes?.[0]?.file.variants.light?.colors?.accent).toBe('#123');
    await writeFile(path.join(root, 'skin.json'), JSON.stringify({ kind: 'kiki-skin', version: 1, name: 'Paper', css: 'body{display:none}', variants: { light: {} } }));
    expect((await parseManifest(root)).diagnostics.some((item) => item.severity === 'error')).toBe(true);
  });

  it('parses declarative requestProjection contributions and tracks them in install plans', async () => {
    const root = await temp();
    const data = {
      name: 'argon-tool-result-appendix',
      'x-kiki': {
        engines: { kiki: '^0.4.3' },
        requestProjection: {
          schemaVersion: 1,
          strategySetting: 'strategy',
          modelsSetting: 'targetModels',
          defaultStrategy: 'tool_result_appendix',
          defaultModels: ['axon-message/gemini-4-argon'],
        },
        settings: {
          schemaVersion: 1,
          schema: {
            type: 'object',
            properties: {
              strategy: {
                type: 'string',
                enum: ['passthrough', 'tool_result_appendix'],
                default: 'tool_result_appendix',
              },
              targetModels: {
                type: 'string',
                default: 'axon-message/gemini-4-argon',
                multiline: true,
              },
            },
          },
        },
      },
    };
    await writeFile(path.join(root, 'kimi.plugin.json'), JSON.stringify(data));
    const parsed = await parseManifest(root);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.manifest?.kiki?.requestProjection).toEqual({
      schemaVersion: 1,
      strategySetting: 'strategy',
      modelsSetting: 'targetModels',
      defaultStrategy: 'tool_result_appendix',
      defaultModels: ['axon-message/gemini-4-argon'],
    });
    const manager = new PluginManager({ kimiHomeDir: await temp() });
    const plan = await manager.preview(root);
    expect(plan.contributions).toContain('request-projection');
    expect(plan.contributions).toContain('settings');
  });

  it('synthesizes sidebar-panel GUI slots from sidebar panels without duplicating explicit panel slots', async () => {
    const root = await temp();
    await writeFile(path.join(root, 'preview.html'), '<h1>Phone Preview</h1>');
    await writeFile(path.join(root, 'settings.html'), '<h1>Settings</h1>');
    const data = {
      name: 'kiki-phone',
      'x-kiki': {
        engines: { kiki: '^0.4.3' },
        permissions: { uiPanel: true },
        panels: [
          { schemaVersion: 1, id: 'preview', label: 'Phone Preview', slot: 'sidebar', path: './preview.html' },
          { schemaVersion: 1, id: 'settings', label: 'Phone Settings', slot: 'settings', path: './settings.html' },
        ],
      },
    };
    await writeFile(path.join(root, 'kimi.plugin.json'), JSON.stringify(data));
    const parsed = await parseManifest(root);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.manifest?.kiki?.guiSlots).toEqual([
      {
        slot: 'sidebar-panel',
        pluginId: 'kiki-phone',
        id: 'panel:preview',
        title: { default: 'Phone Preview' },
        panelId: 'preview',
        bridge: 'kiki.panel.v1',
        order: 100,
      },
    ]);
    const manager = new PluginManager({ kimiHomeDir: await temp() });
    const plan = await manager.preview(root);
    expect(plan.contributions).toEqual(['panel:preview', 'panel:settings']);

    const explicitData = {
      name: 'kiki-phone',
      'x-kiki': {
        ...data['x-kiki'],
        guiSlots: [
          {
            slot: 'sidebar-panel',
            id: 'phone-sidebar',
            title: { default: 'Custom Phone', zh: '手机预览' },
            panelId: 'preview',
            order: 10,
          },
        ],
      },
    };
    await writeFile(path.join(root, 'kimi.plugin.json'), JSON.stringify(explicitData));
    const explicitParsed = await parseManifest(root);
    expect(explicitParsed.diagnostics).toEqual([]);
    expect(explicitParsed.manifest?.kiki?.guiSlots).toEqual([
      {
        slot: 'sidebar-panel',
        pluginId: 'kiki-phone',
        id: 'phone-sidebar',
        title: { default: 'Custom Phone', zh: '手机预览' },
        panelId: 'preview',
        bridge: 'kiki.panel.v1',
        order: 10,
      },
    ]);
    const explicitPlan = await manager.preview(root);
    expect(explicitPlan.contributions).toContain('gui-slot:sidebar-panel:phone-sidebar');

    await writeFile(path.join(root, 'relay.html'), '<h1>Encrypted Relay</h1>');
    const railData = {
      name: 'kiki-relay',
      'x-kiki': {
        engines: { kiki: '^0.4.3' },
        permissions: { uiPanel: true },
        panels: [
          {
            schemaVersion: 1,
            id: 'relay',
            label: 'Encrypted Relay',
            slot: 'rail',
            path: './relay.html',
            rail: { defaultPinned: true, order: 20, icon: 'globe', openMode: 'page' },
          },
        ],
      },
    };
    await writeFile(path.join(root, 'kimi.plugin.json'), JSON.stringify(railData));
    const railParsed = await parseManifest(root);
    expect(railParsed.diagnostics).toEqual([]);
    expect(railParsed.manifest?.kiki?.guiSlots).toEqual([
      {
        slot: 'rail-item',
        pluginId: 'kiki-relay',
        id: 'panel:relay',
        icon: 'globe',
        title: { default: 'Encrypted Relay' },
        panelId: 'relay',
        openMode: 'page',
        defaultPinned: true,
        dotTone: 'none',
        bridge: 'kiki.panel.v1',
        order: 20,
      },
    ]);
    const railPlan = await manager.preview(root);
    expect(railPlan.contributions).toEqual(['panel:relay']);
  });

  it('validates manifest guiSlots, routes, and promptContext declarations and rejects invalid subpaths or missing entry', async () => {
    const root = await temp();
    await writeFile(path.join(root, 'entry.mjs'), 'export const slots = {};');
    await writeFile(path.join(root, 'preview.html'), '<h1>Preview</h1>');
    const validManifest = {
      name: 'phone-bridge',
      'x-kiki': {
        engines: { kiki: '^0.4.3' },
        entry: './entry.mjs',
        permissions: { uiPanel: true },
        panels: [{ schemaVersion: 1, id: 'preview', label: 'Preview', slot: 'sidebar', path: './preview.html' }],
        guiSlots: [
          {
            slot: 'composer-toolbar',
            id: 'open-phone',
            label: { default: 'Phone', zh: '手机' },
            tone: 'accent',
            action: { kind: 'open_plugin_panel', panelId: 'preview' },
          },
          {
            slot: 'status-capsule',
            id: 'device-status',
            label: { default: 'ADB' },
            dotTone: 'ok',
          },
        ],
        routes: [
          { method: 'GET', subpath: '/device/status', scopeAcl: 'space' },
          { method: 'POST', subpath: '/device/tap' },
        ],
        promptContext: true,
      },
    };
    await writeFile(path.join(root, 'kimi.plugin.json'), JSON.stringify(validManifest));
    const parsed = await parseManifest(root);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.manifest?.kiki?.slots).toEqual(['E12:server-gui-slots', 'E5:prompt-context']);
    expect(parsed.manifest?.kiki?.guiSlots?.map((slot) => `${slot.slot}:${slot.id}`)).toEqual([
      'composer-toolbar:open-phone',
      'status-capsule:device-status',
      'sidebar-panel:panel:preview',
    ]);
    expect(parsed.manifest?.kiki?.routes).toEqual([
      {
        pluginId: 'phone-bridge',
        method: 'GET',
        subpath: '/device/status',
        scopeAcl: 'space',
        maxBodyBytes: 262_144,
      },
      {
        pluginId: 'phone-bridge',
        method: 'POST',
        subpath: '/device/tap',
        scopeAcl: 'session',
        maxBodyBytes: 262_144,
      },
    ]);
    const manager = new PluginManager({ kimiHomeDir: await temp() });
    const plan = await manager.preview(root);
    expect(plan.contributions).toEqual([
      'panel:preview',
      'gui-slot:composer-toolbar:open-phone',
      'gui-slot:status-capsule:device-status',
      'route:GET:/device/status',
      'route:POST:/device/tap',
      'prompt-context',
    ]);

    await writeFile(path.join(root, 'kimi.plugin.json'), JSON.stringify({
      name: 'phone-bridge',
      'x-kiki': {
        engines: { kiki: '^0.4.3' },
        routes: [{ method: 'GET', subpath: '/device/status' }],
      },
    }));
    expect((await parseManifest(root)).diagnostics.map((item) => item.message).join(' ')).toContain('x-kiki.entry is required');

    await writeFile(path.join(root, 'kimi.plugin.json'), JSON.stringify({
      name: 'phone-bridge',
      'x-kiki': {
        engines: { kiki: '^0.4.3' },
        entry: './entry.mjs',
        routes: [{ method: 'GET', subpath: '/settings/secret' }],
      },
    }));
    expect((await parseManifest(root)).diagnostics.map((item) => item.message).join(' ')).toContain('invalid or reserved subpath');

    await writeFile(path.join(root, 'kimi.plugin.json'), JSON.stringify({
      name: 'phone-bridge',
      'x-kiki': {
        engines: { kiki: '^0.4.3' },
        guiSlots: [{
          slot: 'sidebar-panel',
          id: 'missing-panel',
          title: { default: 'Missing' },
          panelId: 'nonexistent',
        }],
      },
    }));
    expect((await parseManifest(root)).diagnostics.map((item) => item.message).join(' ')).toContain('unknown panel');
  });

  it('supports integer, minimum, maximum, placeholder, and enum in x-kiki.settings and locally degrades invalid settings when other contributions are valid', async () => {
    const root = await temp();
    await writeFile(path.join(root, 'entry.mjs'), 'export function register() {}');
    await writeFile(path.join(root, 'panel.html'), '<h1>Panel</h1>');
    const validWithInteger = {
      name: 'remote-bridge',
      'x-kiki': {
        engines: { kiki: '^0.4.3' },
        entry: './entry.mjs',
        permissions: { uiPanel: true },
        tools: [{
          schemaVersion: 1,
          name: 'ping_remote',
          description: 'Ping remote host',
        }],
        panels: [{ schemaVersion: 1, id: 'status', label: 'Status', slot: 'sidebar', path: './panel.html' }],
        settings: {
          schemaVersion: 1,
          schema: {
            type: 'object',
            properties: {
              pollSeconds: {
                type: 'integer',
                minimum: 8,
                maximum: 1000,
                default: 30,
                placeholder: '8-1000',
                localizations: { zh: { title: '轮询间隔', placeholder: '8 到 1000 秒' } },
              },
              mode: {
                type: 'string',
                enum: ['auto', 'manual'],
                default: 'auto',
              },
            },
          },
        },
      },
    };
    await writeFile(path.join(root, 'kimi.plugin.json'), JSON.stringify(validWithInteger));
    const parsedValid = await parseManifest(root);
    expect(parsedValid.diagnostics).toEqual([]);
    expect(parsedValid.manifest?.kiki?.settings?.schema.properties['pollSeconds']).toMatchObject({
      type: 'number',
      integer: true,
      minimum: 8,
      maximum: 1000,
      default: 30,
      placeholder: '8-1000',
    });

    const degradedSettingsManifest = {
      ...validWithInteger,
      hooks: [{ event: 'PreToolUse', command: 'echo ok' }],
      'x-kiki': {
        ...validWithInteger['x-kiki'],
        settings: {
          schemaVersion: 1,
          schema: {
            type: 'object',
            properties: {
              pollSeconds: {
                type: 'integer',
                minimum: 100,
                maximum: 10,
                typoField: true,
              },
            },
          },
        },
      },
    };
    await writeFile(path.join(root, 'kimi.plugin.json'), JSON.stringify(degradedSettingsManifest));
    const parsedDegraded = await parseManifest(root);
    expect(parsedDegraded.diagnostics.filter((item) => item.severity === 'error')).toEqual([]);
    expect(parsedDegraded.diagnostics).toEqual([
      expect.objectContaining({
        severity: 'warn',
        message: expect.stringContaining('Invalid x-kiki.settings (settings form disabled)'),
      }),
    ]);
    expect(parsedDegraded.manifest?.kiki?.settings).toBeUndefined();
    expect(parsedDegraded.manifest?.kiki?.tools?.map((tool) => tool.name)).toEqual(['ping_remote']);
    expect(parsedDegraded.manifest?.kiki?.panels?.map((panel) => panel.id)).toEqual(['status']);
    expect(parsedDegraded.manifest?.hooks).toHaveLength(1);

    const ix = new TestInstantiationService();
    const config = new StubConfigService({
      pluginSettings: {
        'INVALID_UPPERCASE_KEY!': { bad: true },
        'remote-bridge': { pollSeconds: 20, mode: 'manual' },
      },
    });
    ix.stub(IConfigService, config);
    ix.stub(IPluginService, {
      getPluginInfo: async () => ({ id: 'remote-bridge', manifest: parsedValid.manifest }),
    } as unknown as IPluginService);
    ix.set(IPluginSettingsService, new SyncDescriptor(PluginSettingsService));
    try {
      const settings = ix.get(IPluginSettingsService);
      await expect(settings.forExecution('remote-bridge')).resolves.toEqual({ pollSeconds: 20, mode: 'manual' });
      await expect(settings.update({ pluginId: 'remote-bridge', values: { pollSeconds: 12.5 } })).rejects.toThrow('Expected integer');
      await expect(settings.update({ pluginId: 'remote-bridge', values: { pollSeconds: 4 } })).rejects.toThrow('at least 8');
      await expect(settings.update({ pluginId: 'remote-bridge', values: { pollSeconds: 1001 } })).rejects.toThrow('at most 1000');
      await settings.update({ pluginId: 'remote-bridge', values: { pollSeconds: 64 } });
      await expect(settings.forExecution('remote-bridge')).resolves.toEqual({ pollSeconds: 64, mode: 'manual' });
    } finally {
      await ix.dispose();
    }
  });
});
