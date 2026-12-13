import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootstrap, ensureMainAgent, IAgentPromptService, IConfigService, IPluginHostService, IPluginService, ISessionIndex, ISessionManager, IWorkspaceService, logSeed, resolveLoggingConfig, type Scope } from '@kiki/agent-core-v2';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { TEST_HOST_IDENTITY } from '../../helpers/hostIdentity';
import { authHeaders } from '../../helpers/auth';
import { startServer, type RunningServer } from '../../../src/start';
import { PROMPT_TOML, writeConfigToml } from '../../helpers/promptFixture';
import { createImSessionHost } from '../../../src/services/imSession/host';
import { FakeImAdapter, fakeAdapterFactory } from '../../../src/services/imSession/fakeAdapter';
import { NotificationService } from '../../../src/services/notifications/notificationService';
import { ImSessionSetup } from '../../../src/services/imSession/setup';

import { registerImSessionRoutes } from '../../../src/routes/imSessions';
import { ImIdentityAlreadyBoundError, ImSessionBridge } from '../../../src/services/imSession/bridge';
import type { ImSessionPorts } from '../../../src/services/imSession/ports';

const snapshot = { policy: { allowed: true, default_enabled: true }, instances: [], discoveries: [], bindings: [], strangers: [], voice_fallbacks: 0 };

it('keeps the id in front of the action colon', async () => {
  const seen: string[] = [];
  const legacy = { id: 'inst', provider_kind: 'telegram', listening: false, configured: true, adapter: 'stopped' };
  const instances = [legacy, { ...legacy, id: 'plugin:desk/support', provider_kind: 'plugin:desk/support', service_desk: { replies: 'off' }, service_desk_source: 'adapter' }];
  const bridge = {
    snapshot: async () => ({ ...snapshot, instances }),
    check: async (id: string) => { seen.push(`check:${id}`); return { ok: true, account_id: '7' }; },
    setListening: async (id: string, listening: boolean) => { seen.push(`listen:${id}:${String(listening)}`); return snapshot; },
    confirm: async (id: string) => { seen.push(`confirm:${id}`); return snapshot; },
    dismiss: async (id: string) => { seen.push(`dismiss:${id}`); return snapshot; },
    updateBinding: async (id: string) => { seen.push(`patch:${id}`); return snapshot; },
    removeBinding: async (id: string) => { seen.push(`delete:${id}`); return snapshot; },
    removeInstance: async (id: string) => { seen.push(`delete-instance:${id}`); return snapshot; },
    setServiceDesk: async (id: string, policy: unknown) => { seen.push(`desk:${id}:${JSON.stringify(policy)}`); return snapshot; },
  } as unknown as ImSessionBridge;
  const app = Fastify({ routerOptions: { maxParamLength: 256 } });
  registerImSessionRoutes(app, bridge);
  expect((await app.inject({ method: 'GET', url: '/im/sessions' })).json().data.instances).toStrictEqual(instances);
  expect((await app.inject({ method: 'POST', url: '/im/sessions/instances/inst/check', payload: {} })).json().code).toBe(0);
  expect((await app.inject({ method: 'POST', url: '/im/sessions/instances/inst/listen', payload: { listening: true } })).json().code).toBe(0);
  expect((await app.inject({ method: 'DELETE', url: '/im/sessions/instances/inst' })).json().code).toBe(0);
  expect((await app.inject({ method: 'DELETE', url: `/im/sessions/instances/${encodeURIComponent('plugin:kiki-qq/qq-official')}` })).json().code).toBe(0);
  expect((await app.inject({ method: 'POST', url: '/im/sessions/discoveries/d1/confirm', payload: { target: { kind: 'persona', persona_id: 'ada' } } })).json().code).toBe(0);
  expect((await app.inject({ method: 'POST', url: '/im/sessions/discoveries/d1/dismiss', payload: {} })).json().code).toBe(0);
  expect((await app.inject({ method: 'PATCH', url: '/im/sessions/bindings/b1', payload: { busy: 'steer' } })).json().code).toBe(0);
  expect((await app.inject({ method: 'DELETE', url: '/im/sessions/bindings/b1' })).json().code).toBe(0);
  expect((await app.inject({ method: 'POST', url: '/im/sessions/instances/plugin:fixture-desk%2Faccount/check', payload: {} })).json().code).toBe(0);
  expect((await app.inject({ method: 'POST', url: '/im/sessions/instances/plugin:fixture-desk%2Faccount/listen', payload: { listening: true } })).json().code).toBe(0);
  expect((await app.inject({ method: 'POST', url: '/im/sessions/instances/plugin:fixture-desk%2F..%2Fx%20y/listen', payload: { listening: true } })).json().code).toBe(40001);
  expect((await app.inject({ method: 'PUT', url: `/im/sessions/instances/${'x'.repeat(121)}/service-desk`, payload: {} })).json().code).toBe(40001);
  expect((await app.inject({ method: 'PUT', url: '/im/sessions/instances/plugin:fixture-desk%2Faccount/service-desk', payload: { commands: 'off' } })).json().code).toBe(0);
  expect((await app.inject({ method: 'DELETE', url: '/im/sessions/instances/plugin:fixture-desk%2Faccount/service-desk' })).json().code).toBe(0);
  expect(seen).toEqual(['check:inst', 'listen:inst:true', 'delete-instance:inst', 'delete-instance:plugin:kiki-qq/qq-official', 'confirm:d1', 'dismiss:d1', 'patch:b1', 'delete:b1', 'check:plugin:fixture-desk/account', 'listen:plugin:fixture-desk/account:true', 'desk:plugin:fixture-desk/account:{"commands":"off"}', 'desk:plugin:fixture-desk/account:null']);
  await app.close();
});

it('accepts persona or session targets while preserving the legacy binding patch', async () => {
  const patches: unknown[] = [];
  const bridge = { updateBinding: async (_id: string, patch: unknown) => { patches.push(patch); return snapshot; } } as unknown as ImSessionBridge;
  const app = Fastify();
  registerImSessionRoutes(app, bridge);
  try {
    for (const target of [{ kind: 'persona', persona_id: 'ada' }, { kind: 'session', session_id: 'sess' }]) {
      expect((await app.inject({ method: 'PATCH', url: '/im/sessions/bindings/b1', payload: { target } })).json().code).toBe(0);
    }
    expect((await app.inject({ method: 'PATCH', url: '/im/sessions/bindings/b1', payload: { session_id: 'legacy', rebind: true, input_enabled: false, output_enabled: true } })).json().code).toBe(0);
    expect(patches).toEqual([
      expect.objectContaining({ target: { kind: 'persona', persona_id: 'ada' } }),
      expect.objectContaining({ target: { kind: 'session', session_id: 'sess' } }),
      expect.objectContaining({ sessionId: 'legacy', rebind: true, inputEnabled: false, outputEnabled: true }),
    ]);
    expect((await app.inject({ method: 'PATCH', url: '/im/sessions/bindings/b1', payload: { target: { kind: 'session', session_id: 'a' }, session_id: 'b' } })).json().code).toBe(40001);
    expect(patches).toHaveLength(3);
  } finally {
    await app.close();
  }
});

it('maps confirm rebind and direction fields from snake case to the bridge contract', async () => {
  const requests: unknown[] = [];
  const bridge = { confirm: async (_id: string, request: unknown) => { requests.push(request); return snapshot; } } as unknown as ImSessionBridge;
  const app = Fastify();
  registerImSessionRoutes(app, bridge);
  try {
    expect((await app.inject({ method: 'POST', url: '/im/sessions/discoveries/d1/confirm', payload: { target: { kind: 'session', session_id: 'bare' }, rebind: true, input_enabled: false, output_enabled: true } })).json().code).toBe(0);
    expect(requests).toEqual([expect.objectContaining({ target: { kind: 'session', session_id: 'bare' }, rebind: true, input_enabled: false, output_enabled: true })]);
  } finally { await app.close(); }
});

it('returns structured identity rebind conflicts without hiding the target details', async () => {
  const bridge = {
    updateBinding: async () => {
      throw new ImIdentityAlreadyBoundError({ existing_binding_id: 'b1', previous_session_id: 'old', target_session_id: 'new', variant_key: { provider_instance_id: 'inst', account_id: 'account', chat_id: 'chat', topic_id: 'topic', sender_id: 'sender' } });
    },
  } as unknown as ImSessionBridge;
  const app = Fastify();
  registerImSessionRoutes(app, bridge);
  try {
    const response = await app.inject({ method: 'PATCH', url: '/im/sessions/bindings/b1', payload: { session_id: 'new' } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ code: 40949, msg: 'im_identity_already_bound', details: { previous_session_id: 'old', target_session_id: 'new', variant_key: { provider_instance_id: 'inst', account_id: 'account', chat_id: 'chat', topic_id: 'topic', sender_id: 'sender' } } });
  } finally { await app.close(); }
});

it('returns unsupported WeChat group confirmation as a validation outcome', async () => {
  const bridge = { confirm: async () => { throw new Error('unsupported_wechat_group'); } } as unknown as ImSessionBridge;
  const app = Fastify();
  registerImSessionRoutes(app, bridge);
  try {
    const response = await app.inject({ method: 'POST', url: '/im/sessions/discoveries/d1/confirm', payload: { target: { kind: 'persona', persona_id: 'ada' } } });
    expect(response.json()).toMatchObject({ code: 40001, msg: 'unsupported_wechat_group' });
  } finally { await app.close(); }
});

it('exposes package-owned setup capabilities and saves structured new-platform fields without listening', async () => {
  const saved: unknown[] = [];
  const bridge = {
    snapshot: async () => ({ ...snapshot, instances: [{ id: 'existing', provider_kind: 'matrix' }] }),
    paste: async (input: unknown) => { saved.push(input); return { provider_instance_id: 'im_new', provider_kind: 'slack', ignored_keys: [], chat_hint_ignored: false }; },
  } as unknown as ImSessionBridge;
  const app = Fastify();
  registerImSessionRoutes(app, bridge);
  try {
    const catalog = (await app.inject({ method: 'GET', url: '/im/sessions/setup' })).json().data;
    expect(catalog.platforms.map((item: { provider_kind: string }) => item.provider_kind)).toEqual(['discord', 'slack', 'matrix']);
    for (const item of catalog.platforms) {
      expect(item.capabilities).toMatchObject({ voice_rendering: 'unsupported', encrypted_rooms: false });
      expect(item.capabilities.outbound).not.toContain('voice');
    }
    const response = await app.inject({ method: 'POST', url: '/im/sessions/setup', payload: { action: 'save', provider_kind: 'slack', fields: { bot_token: 'xoxb-example', app_token: 'xapp-example' } } });
    expect(response.json()).toMatchObject({ code: 0, data: { kind: 'saved', result: { provider_instance_id: 'im_new' } } });
    expect(response.body).not.toContain('xoxb-example');
    expect(saved).toEqual([{ instanceId: undefined, text: 'platform=slack\nbot_token=xoxb-example\napp_token=xapp-example' }]);
    const invalid = await app.inject({ method: 'POST', url: '/im/sessions/setup', payload: { action: 'save', provider_kind: 'discord', instance_id: 'existing', fields: { bot_token: 'example' } } });
    expect(invalid.json()).toMatchObject({ code: 40001, msg: 'setup_instance_provider_mismatch' });
    const missing = await app.inject({ method: 'POST', url: '/im/sessions/setup', payload: { action: 'save', provider_kind: 'slack', fields: { bot_token: 'example' } } });
    expect(missing.json()).toMatchObject({ code: 40001, msg: 'setup_fields_invalid' });
    expect(saved).toHaveLength(1);
    const link = (await app.inject({ method: 'POST', url: '/im/sessions/setup', payload: { action: 'slack_manifest' } })).json().data;
    const manifest = JSON.parse(new URL(link.url).searchParams.get('manifest')!);
    expect(manifest.settings.socket_mode_enabled).toBe(true);
    const discord = (await app.inject({ method: 'POST', url: '/im/sessions/setup', payload: { action: 'discord_install', application_id: '12345' } })).json().data;
    expect(new URL(discord.url).searchParams.get('client_id')).toBe('12345');
  } finally { await app.close(); }
});

it('binds setup completion to a one-use attempt and validates the Matrix callback before exchanging a token', async () => {
  const app = Fastify();
  registerImSessionRoutes(app, {} as ImSessionBridge);
  try {
    const started = (await app.inject({ method: 'POST', url: '/im/sessions/setup', payload: { action: 'matrix_sso_begin', homeserver: 'https://matrix.example.test', redirect_uri: 'http://127.0.0.1/matrix-return' } })).json().data;
    expect(started).toMatchObject({ kind: 'link', attempt_id: expect.any(String) });
    expect(new URL(started.callback_uri).searchParams.get('kiki_im_state')).toBeTruthy();
    const complete = { action: 'matrix_sso_complete', attempt_id: started.attempt_id, callback_uri: 'http://127.0.0.1/wrong', login_token: 'not-sent' };
    expect((await app.inject({ method: 'POST', url: '/im/sessions/setup', payload: complete })).json()).toMatchObject({ code: 40001, msg: 'setup_callback_mismatch' });
    expect((await app.inject({ method: 'POST', url: '/im/sessions/setup', payload: complete })).json()).toMatchObject({ code: 40001, msg: 'setup_attempt_expired' });
    const slack = (await app.inject({ method: 'POST', url: '/im/sessions/setup', payload: { action: 'slack_oauth_begin', client_id: '123', redirect_uri: 'http://127.0.0.1/slack-return' } })).json().data;
    const callback = { action: 'slack_oauth_complete', attempt_id: slack.attempt_id, state: 'wrong-state', code: 'not-sent', client_secret: 'not-sent', app_token: 'xapp-example' };
    expect((await app.inject({ method: 'POST', url: '/im/sessions/setup', payload: callback })).json()).toMatchObject({ code: 40001, msg: 'setup_oauth_state_mismatch' });
  } finally { await app.close(); }
});

it('returns channel candidates, keeps internal permanently enabled, and manages notification bindings', async () => {
  const switches: boolean[] = [];
  const notifications: string[] = [];
  const channels = [
    { id: 'internal', kind: 'internal', enabled: true, capabilities: [{ kind: 'voice', mimeTypes: ['audio/*'], rendering: 'audio_player' }] },
    { id: 'im:b1', kind: 'im', bound: false, enabled: true, capabilities: [{ kind: 'file' }] },
    { id: 'notify:mail', kind: 'notify', bound: false, enabled: true, capabilities: [{ kind: 'text' }] },
  ];
  const bridge = {
    channelViews: async () => channels,
    internalChannelEnabled: async () => true,
    setInternalChannel: async (_id: string, enabled: boolean) => { switches.push(enabled); if (!enabled) throw new Error('unsupported_internal_channel_disable'); return true; },
    setNotificationChannel: async (_sessionId: string, channelId: string, enabled: boolean) => { notifications.push(`set:${channelId}:${String(enabled)}`); const channel = channels.find((item) => item.id === `notify:${channelId}`)!; channel.bound = true; channel.enabled = enabled; return channels; },
    removeNotificationChannel: async (_sessionId: string, channelId: string) => { notifications.push(`remove:${channelId}`); channels.find((item) => item.id === `notify:${channelId}`)!.bound = false; return channels; },
  } as unknown as ImSessionBridge;
  const app = Fastify();
  registerImSessionRoutes(app, bridge);
  try {
    expect((await app.inject({ method: 'GET', url: '/im/sessions/targets/sess/channels' })).json()).toMatchObject({ code: 0, data: { internal_enabled: true, channels: [{ id: 'internal', capabilities: [{ kind: 'voice', rendering: 'audio_player' }] }, { id: 'im:b1', bound: false }, { id: 'notify:mail', kind: 'notify', bound: false }] } });
    expect((await app.inject({ method: 'PUT', url: '/im/sessions/targets/sess/internal', payload: { enabled: false } })).json()).toMatchObject({ code: 40001, msg: 'unsupported_internal_channel_disable' });
    const added = (await app.inject({ method: 'PUT', url: '/im/sessions/targets/sess/notify/mail', payload: { enabled: true } })).json();
    expect(added.code).toBe(0);
    expect(added.data.channels).toContainEqual(expect.objectContaining({ id: 'notify:mail', bound: true, enabled: true }));
    const removed = (await app.inject({ method: 'DELETE', url: '/im/sessions/targets/sess/notify/mail' })).json();
    expect(removed.code).toBe(0);
    expect(removed.data.channels).toContainEqual(expect.objectContaining({ id: 'notify:mail', bound: false, enabled: true }));
    expect(switches).toEqual([false]);
    expect(notifications).toEqual(['set:mail:true', 'remove:mail']);
  } finally { await app.close(); }
});

it('exchanges a matching Matrix SSO callback once and stores only its returned credential', async () => {
  const saved: unknown[] = [];
  const requests: unknown[] = [];
  const save = async (provider: string, fields: Readonly<Record<string, string>>, instanceId?: string) => {
    saved.push({ provider, fields, instanceId });
    return { provider_instance_id: 'im_matrix', provider_kind: 'matrix' as const, ignored_keys: [], chat_hint_ignored: false };
  };
  const setup = new ImSessionSetup(save);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (typeof init.body !== 'string') throw new Error('Expected a JSON request body.');
    requests.push({ url, body: JSON.parse(init.body) });
    return Response.json({ access_token: 'returned-secret', user_id: '@bot:example.test', device_id: 'device' });
  });
  try {
    const begin = await setup.run({ action: 'matrix_sso_begin', homeserver: 'https://matrix.example.test', redirect_uri: 'http://127.0.0.1/return' });
    if (begin.kind !== 'link') throw new Error('Expected setup link');
    const callback = new URL(begin.callback_uri!);
    callback.searchParams.set('loginToken', 'one-use-token');
    const complete = { action: 'matrix_sso_complete' as const, attempt_id: begin.attempt_id!, callback_uri: callback.href, login_token: 'one-use-token' };
    expect(await setup.run(complete)).toMatchObject({ kind: 'saved', result: { provider_instance_id: 'im_matrix' } });
    expect(requests).toEqual([{ url: 'https://matrix.example.test/_matrix/client/v3/login', body: { type: 'm.login.token', token: 'one-use-token', initial_device_display_name: 'Kiki IM' } }]);
    expect(saved).toEqual([{ provider: 'matrix', fields: { homeserver: 'https://matrix.example.test', access_token: 'returned-secret' }, instanceId: undefined }]);
    await expect(setup.run(complete)).rejects.toThrow('setup_attempt_expired');
    expect(requests).toHaveLength(1);
  } finally { vi.unstubAllGlobals(); }
});

it('binds an existing indexed session through native routes and reopens the saved target without a model call', async () => {
  const home = await mkdtemp(join(tmpdir(), 'kiki-im-binding-route-'));
  let core: Scope | undefined;
  let notifications: NotificationService | undefined;
  let bridge: ImSessionBridge | undefined;
  let app: ReturnType<typeof Fastify> | undefined;
  const open = async () => {
    core = bootstrap({ homeDir: home, cwd: home, osHomeDir: home, userAgentProfileHomeDir: home, modelAccountHomeDir: home, env: {}, clientIdentity: TEST_HOST_IDENTITY }, logSeed(resolveLoggingConfig({ homeDir: home, env: {} }))).app;
    await core.accessor.get(IConfigService).ready;
    expect(await core.accessor.get(ISessionIndex).prepare()).toMatchObject({ source: 'read-model', state: 'ready' });
    notifications = new NotificationService(core, home, () => false, () => undefined);
    await notifications.start();
    const adapter = new FakeImAdapter('wechat_bridge', 'test-account');
    bridge = await createImSessionHost({ core, homeDir: home, notifications, logger: { info() {} }, factories: [fakeAdapterFactory(adapter)] });
    app = Fastify();
    registerImSessionRoutes(app, bridge);
    return adapter;
  };
  const close = async () => { await app?.close(); await bridge?.close(); await notifications?.close(); await core?.dispose(); };
  try {
    await writeFile(join(home, 'desktop.json'), JSON.stringify({ locale: 'en' }));
    await open();
    const manager = core!.accessor.get(ISessionManager);
    await manager.create({ sessionId: 'im-existing', workDir: home });
    await manager.create({ sessionId: 'im-replacement', workDir: home });
    const adapter = await (async () => {
      await close();
      return open();
    })();
    const pasted = await bridge!.paste({ text: 'wechat_token=example-test-token\nwechat_account=test-account' });
    await bridge!.setListening(pasted.provider_instance_id, true);
    const identity = { chatId: 'test-chat', senderId: 'test-sender', topicId: '0', chatKind: 'private' as const };
    await adapter.emit({ eventId: 'test-discovery', identity, kind: 'text', text: 'Kiki binding test' });
    const catalogResponse = await app!.inject({ method: 'GET', url: '/im/sessions/catalog' });
    expect(catalogResponse.statusCode, catalogResponse.body).toBe(200);
    const catalogEnvelope = catalogResponse.json();
    expect(catalogEnvelope, catalogResponse.body).toMatchObject({ code: 0 });
    const catalog = catalogEnvelope.data;
    expect(catalog.sessions.map((item: { id: string }) => item.id)).toEqual(expect.arrayContaining(['im-existing', 'im-replacement']));
    const discoveryId = (await bridge!.snapshot()).discoveries[0]!.id;
    const confirmed = (await app!.inject({ method: 'POST', url: `/im/sessions/discoveries/${discoveryId}/confirm`, payload: { target: { kind: 'session', session_id: 'im-existing' } } })).json();
    expect(confirmed.code).toBe(0);
    const bindingId = confirmed.data.bindings[0].id as string;
    expect(confirmed.data.bindings[0].mobile_interactions).toBe(true);
    await bridge!.syncInteractions();
    expect(core!.accessor.get(ISessionManager).get('im-existing')).toBeUndefined();
    const changed = (await app!.inject({ method: 'PATCH', url: `/im/sessions/bindings/${bindingId}`, payload: { target: { kind: 'session', session_id: 'im-replacement' }, rebind: true } })).json();
    expect(changed).toMatchObject({ code: 0, data: { bindings: [{ id: bindingId, session_id: 'im-replacement' }] } });
    const policy = (await app!.inject({ method: 'PATCH', url: '/im/sessions/policy', payload: { coalesce_window_ms: 3000, asr_mode: 'off', asr_provider: ' speech-plugin/recognize ' } })).json();
    expect(policy).toMatchObject({ code: 0, data: { policy: { allowed: true, default_enabled: true, coalesce_window_ms: 3000, asr_mode: 'off', asr_provider: 'speech-plugin/recognize' } } });
    const reset = (await app!.inject({ method: 'PATCH', url: '/im-sessions/policy', payload: { coalesce_window_ms: null, asr_provider: null } })).json();
    expect(reset.data.policy.coalesce_window_ms).toBeUndefined();
    expect(reset.data.policy).toMatchObject({ asr_mode: 'off', asr_provider: null });
    for (const invalidWindow of [-1, 30001, 1.5]) expect((await app!.inject({ method: 'PATCH', url: '/im/sessions/policy', payload: { coalesce_window_ms: invalidWindow } })).json().code).toBe(40001);
    const override = (await app!.inject({ method: 'PATCH', url: `/im/sessions/bindings/${bindingId}`, payload: { coalesce_window_ms: 0 } })).json();
    expect(override.data.bindings[0].coalesce_window_ms).toBe(0);
    const inherited = (await app!.inject({ method: 'PATCH', url: `/im/sessions/bindings/${bindingId}`, payload: { coalesce_window_ms: null } })).json();
    expect(inherited.data.bindings[0].coalesce_window_ms).toBeNull();
    const rejected = (await app!.inject({ method: 'PATCH', url: `/im/sessions/bindings/${bindingId}`, payload: { target: { kind: 'session', session_id: 'missing' }, enabled: false } })).json();
    expect(rejected).toMatchObject({ code: 40001, msg: 'unknown_session' });
    const stored = JSON.parse(await readFile(join(home, 'im-session-bridge.json'), 'utf8'));
    expect(stored.bindings).toEqual([expect.objectContaining({ id: bindingId, sessionId: 'im-replacement', enabled: true })]);
    await close();
    const reopenedAdapter = await open();
    const reread = (await app!.inject({ method: 'GET', url: '/im/sessions' })).json();
    expect(reread).toMatchObject({ code: 0, data: { policy: { asr_mode: 'off', asr_provider: null }, bindings: [{ id: bindingId, session_id: 'im-replacement', coalesce_window_ms: null, identity: { chat_id: 'test-chat', sender_id: 'test-sender' } }] } });
    expect(reread.data.policy.coalesce_window_ms).toBeUndefined();
    const test = (await app!.inject({ method: 'POST', url: `/im/sessions/bindings/${bindingId}/test`, payload: {} })).json();
    expect(test).toMatchObject({ code: 0, data: { binding_id: bindingId, status: 'delivered', message_ids: [expect.any(String)] } });
    expect(reopenedAdapter.sent).toHaveLength(1);
    expect(reopenedAdapter.sent[0]).toMatchObject({ identity, text: 'Kiki binding test: this is a test message.' });
    const invalid = (await app!.inject({ method: 'POST', url: `/im/sessions/bindings/${bindingId}/test`, payload: { text: 'arbitrary', target: 'other' } })).json();
    expect(invalid.code).toBe(40001);
    expect(reopenedAdapter.sent).toHaveLength(1);
  } finally { await close(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});

it('sets an instance service desk policy over REST and creates one private conversation per new chat', async () => {
  const home = await mkdtemp(join(tmpdir(), 'kiki-im-service-desk-'));
  const core = bootstrap({ homeDir: home, cwd: home, osHomeDir: home, userAgentProfileHomeDir: home, modelAccountHomeDir: home, env: {}, clientIdentity: TEST_HOST_IDENTITY }, logSeed(resolveLoggingConfig({ homeDir: home, env: {} }))).app;
  let notifications: NotificationService | undefined;
  let bridge: ImSessionBridge | undefined;
  const app = Fastify();
  try {
    await core.accessor.get(IConfigService).ready;
    await core.accessor.get(ISessionIndex).prepare();
    notifications = new NotificationService(core, home, () => false, () => undefined);
    await notifications.start();
    const adapter = new FakeImAdapter('telegram', '42');
    bridge = await createImSessionHost({ core, homeDir: home, notifications, logger: { info() {} }, factories: [fakeAdapterFactory(adapter)] });
    registerImSessionRoutes(app, bridge);
    await mkdir(join(home, 'desk'));
    const workspace = await core.accessor.get(IWorkspaceService).createOrTouch(join(home, 'desk'));
    const pasted = await bridge.paste({ text: '123456:abcdefghijklmnopqrstuvwxyz' });
    const instanceId = pasted.provider_instance_id;
    await bridge.setListening(instanceId, true);
    const invalid = (await app.inject({ method: 'PUT', url: `/im/sessions/instances/${instanceId}/service-desk`, payload: { auto_bind: { private: true } } })).json();
    expect(invalid.code).toBe(40001);
    const policy = { auto_bind: { workspace: workspace.id, private: true, group_policy: { wake: 'manual' } }, commands: 'off', replies: 'off', mobile_interactions: false };
    const set = (await app.inject({ method: 'PUT', url: `/im/sessions/instances/${instanceId}/service-desk`, payload: policy })).json();
    expect(set).toMatchObject({ code: 0, data: { instances: [{ id: instanceId, service_desk: policy, service_desk_source: 'instance' }] } });
    const room = { chatId: 'desk-chat', senderId: 'visitor-1', topicId: '0', chatKind: 'group' as const, chatTitle: 'Desk chat' };
    await adapter.emit({ eventId: 'desk-1', identity: room, kind: 'text', text: 'hello' });
    await adapter.emit({ eventId: 'desk-2', identity: { ...room, senderId: 'visitor-2' }, kind: 'text', text: 'me too' });
    const bound = (await app.inject({ method: 'GET', url: '/im/sessions' })).json().data;
    expect(bound.instances).toMatchObject([{ id: instanceId, service_desk: policy, service_desk_source: 'instance' }]);
    expect(bound.discoveries).toEqual([]);
    expect(bound.bindings).toEqual([expect.objectContaining({ binding_scope: 'chat', mobile_interactions: false, group_policy: { wake: 'manual' } })]);
    const summary = await core.accessor.get(ISessionIndex).get(bound.bindings[0].session_id);
    expect(summary).toMatchObject({ workspaceId: workspace.id, private: true, title: 'Desk chat' });
    const publicRoot = join(home, 'public-desk');
    const byPath = (await app.inject({ method: 'PUT', url: `/im/sessions/instances/${instanceId}/service-desk`, payload: { ...policy, auto_bind: { ...policy.auto_bind, workspace: publicRoot } } })).json();
    expect(byPath.code).toBe(0);
    await adapter.emit({ eventId: 'desk-3', identity: { ...room, chatId: 'public-chat', chatTitle: 'Public chat' }, kind: 'text', text: 'hi' });
    const publicBinding = (await bridge.snapshot()).bindings.find((item) => item.identity.chat_id === 'public-chat')!;
    const publicWorkspace = await core.accessor.get(IWorkspaceService).findRegisteredByRoot(publicRoot);
    expect(publicWorkspace).toBeDefined();
    expect(await core.accessor.get(ISessionIndex).get(publicBinding.session_id!)).toMatchObject({ workspaceId: publicWorkspace!.id, private: true, title: 'Public chat' });
    expect((await app.inject({ method: 'PUT', url: `/im/sessions/instances/${instanceId}/service-desk`, payload: { auto_bind: { workspace: 'relative/dir' } } })).json().code).toBe(0);
    await expect(adapter.emit({ eventId: 'desk-4', identity: { ...room, chatId: 'bad-chat' }, kind: 'text', text: 'hi' })).rejects.toThrow('unknown_workspace');
    const cleared = (await app.inject({ method: 'DELETE', url: `/im/sessions/instances/${instanceId}/service-desk` })).json();
    expect(cleared.code).toBe(0);
    expect(cleared.data.instances[0].service_desk).toBeUndefined();
    const reset = (await app.inject({ method: 'GET', url: '/im/sessions' })).json().data;
    expect(reset.instances).toMatchObject([{ id: instanceId, listening: true }]);
    expect(reset.instances[0]).not.toHaveProperty('service_desk_source');
    expect(reset.instances[0]).not.toHaveProperty('service_desk');
    const stored = JSON.parse(await readFile(join(home, 'im-session-bridge.json'), 'utf8'));
    expect(stored.instances.find((item: { id: string }) => item.id === instanceId).serviceDesk).toBeUndefined();
  } finally {
    await app.close(); await bridge?.close(); await notifications?.close(); await core.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

it('delivers the first customer turn and never resends an interrupted service desk receipt after restart', async () => {
  const home = await mkdtemp(join(tmpdir(), 'kiki-im-first-turn-'));
  const statePath = join(home, 'im-session-bridge.json');
  const incoming = { eventId: 'first', cursor: 17, kind: 'text' as const, text: 'Where is order 452?', identity: { chatId: 'desk-dm', senderId: 'customer', senderName: 'Customer', topicId: '0', chatKind: 'private' as const } };
  const requests: string[] = [];
  const provider = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      requests.push(body);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify({ id: 'order', choices: [{ index: 0, delta: { content: 'Order 452 ships today.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  let server: RunningServer | undefined;
  const id = 'plugin:fixture-desk/account';
  const instance = `/api/im/sessions/instances/${encodeURIComponent(id)}`;
  const sentPath = join(home, 'sent.jsonl');
  const interruptedPath = join(home, 'interrupted.json');
  const open = async () => {
    server = await startServer({ homeDir: home, host: '127.0.0.1', port: 0, hostIdentity: TEST_HOST_IDENTITY, logLevel: 'silent', userAgentProfileHomeDir: home, modelAccountHomeDir: home, env: {} });
    const { app, core } = server;
    const headers = authHeaders(server);
    const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) => {
      const response = await app.inject({ method, url, headers, payload });
      expect(response.json().code, response.body).toBe(0);
      return response.json().data;
    };
    const listen = async (listening: boolean) => {
      await call('POST', `${instance}/listen`, { listening });
      if (listening) await vi.waitFor(async () => {
        expect((await call('GET', '/api/im/sessions')).instances).toMatchObject([{ id, adapter: 'running' }]);
      }, { timeout: 5_000 });
    };
    const emit = async () => {
      const result = await core.accessor.get(IPluginHostService).execute('fixture-desk', 'Receive', {}, AbortSignal.timeout(10_000));
      expect(result.output).toBe('received');
    };
    return { core, call, emit, listen };
  };
  try {
    await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
    const address = provider.address();
    if (address === null || typeof address === 'string') throw new Error('provider did not bind');
    await writeConfigToml(home, PROMPT_TOML.replace('9999', `${address.port}/v1`).replaceAll('max_context_size = 1000', 'max_context_size = 100000'));
    const source = join(home, 'fixture-desk');
    await mkdir(source);
    const adapter = { schemaVersion: 1, id: 'account', label: 'Orders', listenerRealm: 'orders', inbound: true, outbound: true, maxInboundBytes: 1024, mediaCapabilities: [], serviceDesk: { commands: 'off' } };
    const tool = { schemaVersion: 1, name: 'Receive', description: 'Receive an order question', accesses: [{ kind: 'all' }], disclosure: 'deferred' };
    await writeFile(join(source, 'kimi.plugin.json'), JSON.stringify({ name: 'fixture-desk', version: '1.0.0', 'x-kiki': { engines: { kiki: '*' }, entry: './entry.mjs', imAdapters: [adapter], tools: [tool] } }));
    await writeFile(join(source, 'entry.mjs'), `
      import { appendFile, copyFile } from 'node:fs/promises';
      export function register(api) {
        let listener;
        api.registerImAdapter(${JSON.stringify(adapter)}, {
          async start(value) { listener = value; return { accountId: '42' }; },
          async stop() { listener = undefined; },
          async sendText(message) {
            await copyFile(${JSON.stringify(statePath)}, ${JSON.stringify(interruptedPath)});
            await appendFile(${JSON.stringify(sentPath)}, JSON.stringify(message) + '\\n');
            return { status: 'delivered', messageIds: ['reply-1'] };
          }
        });
        api.registerTool(${JSON.stringify(tool)}, async () => { await listener.emit(${JSON.stringify(incoming)}); return { output: 'received' }; });
      }
    `);
    const first = await open();
    const plugins = first.core.accessor.get(IPluginService);
    const plan = await plugins.previewPlugin({ source });
    await plugins.installPlugin({ source, fingerprint: plan.fingerprint, consent: true, defaultEnabled: true });
    await first.listen(true);
    const policy = { auto_bind: { workspace: join(home, 'support'), private: true }, replies: 'off' };
    await first.call('PUT', `${instance}/service-desk`, policy);
    await first.emit();
    const sends = async () => (await readFile(sentPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    await vi.waitFor(async () => {
      expect(await sends()).toMatchObject([{ identity: incoming.identity, code: 'send_message', text: 'Order 452 ships today.' }]);
    }, { timeout: 12_000 });
    expect(requests).toEqual([expect.stringContaining(incoming.text)]);
    const { bindings, discoveries } = await first.call('GET', '/api/im/sessions');
    expect(discoveries).toEqual([]);
    expect(bindings).toHaveLength(1);
    const binding = bindings[0];
    const sessionId = binding.session_id;
    expect(await first.core.accessor.get(ISessionIndex).get(sessionId)).toMatchObject({ private: true });
    const main = await ensureMainAgent(first.core.accessor.get(ISessionManager).get(sessionId)!);
    const turnId = main.accessor.get(IAgentPromptService).lookup(`im:${id}:${incoming.eventId}`)?.turnId;
    expect(turnId).toBeDefined();
    const key = JSON.stringify([sessionId, `service-desk:${sessionId}:turn:${turnId}`]);
    const channel = `im:${binding.id}`;
    const interrupted = JSON.parse(await readFile(interruptedPath, 'utf8'));
    expect(interrupted.messageReceipts[key].channels[channel].status).toBe('unknown');
    expect(interrupted.replies).toMatchObject([{ bindingId: binding.id, open: true }]);
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(statePath, 'utf8')).messageReceipts[key].channels[channel].status).toBe('delivered');
    });
    await server!.close();
    await writeFile(statePath, JSON.stringify(interrupted));
    const restarted = await open();
    expect((await restarted.call('GET', '/api/im/sessions')).instances).toMatchObject([{ id, service_desk: policy, service_desk_source: 'instance' }]);
    await vi.waitFor(async () => {
      expect(JSON.parse(await readFile(statePath, 'utf8')).replies[0].open).toBe(false);
    }, { timeout: 12_000 });
    await restarted.listen(false);
    await restarted.listen(true);
    await restarted.emit();
    const snapshot = await restarted.call('GET', '/api/im/sessions');
    expect(snapshot.bindings).toMatchObject([{ id: binding.id, session_id: sessionId }]);
    expect(JSON.parse(await readFile(statePath, 'utf8')).messageReceipts[key].channels[channel].status).toBe('unknown');
    expect(await sends()).toHaveLength(1);
    expect(requests).toHaveLength(1);
    await restarted.call('DELETE', `${instance}/service-desk`);
    expect((await restarted.call('GET', '/api/im/sessions')).instances).toMatchObject([{ id, service_desk: { commands: 'off' }, service_desk_source: 'adapter' }]);
  } finally {
    await server?.close();
    await new Promise<void>(resolve => provider.close(() => { resolve(); }));
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

it('keeps an open fallback receipt from resending when service desk policy is reset before listening resumes', async () => {
  const id = 'plugin:desk/account';
  const sessionId = 's-desk';
  const bindingId = 'b-desk';
  const identity = { chatId: 'desk-dm', senderId: 'customer', senderName: 'Customer', topicId: '0', chatKind: 'private' as const };
  const receiptKey = JSON.stringify([sessionId, `service-desk:${sessionId}:turn:0`]);
  const channel = `im:${bindingId}`;
  let stored = JSON.stringify({
    policy: { allowed: true, defaultEnabled: true },
    instances: [{ id, providerKind: id, listening: false, virtual: true, serviceDesk: { autoBind: { workspace: '/support', private: true }, replies: 'off' } }],
    bindings: [{ id: bindingId, providerInstanceId: id, providerKind: id, accountId: '42', identity, sessionId, enabled: true, busy: 'queue', reply: 'final', mobileInteractions: true, bindingScope: 'sender' }],
    replies: [{ bindingId, promptId: `im:${id}:first`, turnId: 0, messageIds: [], lastText: '', fileSent: false, open: true, fallback: true }],
    messageReceipts: { [receiptKey]: { sessionId, messageId: `service-desk:${sessionId}:turn:0`, createdAt: 1, channels: { [channel]: { status: 'unknown', updatedAt: 1 } } } },
  });
  const adapter = new FakeImAdapter(id, '42');
  const ports: ImSessionPorts = {
    credentials: { list: () => [{ id, providerId: id, configured: true }], read: () => 'secret', write: async () => undefined, check: async () => ({ ok: true, accountId: '42' }) },
    sessions: {
      listPersonas: async () => [], listSessions: async () => [{ id: sessionId, title: 'Support' }],
      owns: async (value) => value === sessionId, ensureHome: async () => ({ homeSessionId: sessionId }),
      activity: async () => ({ busy: false, pending: 'none', queueLength: 0 }),
      submit: async (input) => ({ duplicate: false, promptId: input.promptId, deliveryState: 'pending' }),
      steer: async () => 'steered', abort: async () => false, saveMedia: async () => [],
      readVisible: async () => ({ text: 'Order 452 ships today.', done: true, media: [], turn: { key: 'turn:0', finalText: 'Order 452 ships today.', sendMessageCalls: [] } }),
      listInteractions: async () => ({ approvals: [], questions: [] }),
      decideApproval: async () => 'decided', decideHostKey: async () => 'decided', answerQuestion: async () => 'answered',
    },
    logger: { info() {} }, load: async () => stored, save: async (json) => { stored = json; },
  };
  const bridge = new ImSessionBridge({ ports, factories: [{ ...fakeAdapterFactory(adapter), serviceDesk: { commands: 'off' } }], editIntervalMs: 0, now: () => 1_700_000_000_000, wait: async () => undefined });
  try {
    const afterReset = await bridge.setServiceDesk(id, null);
    expect(afterReset.instances).toMatchObject([{ id, listening: false, service_desk: { commands: 'off' }, service_desk_source: 'adapter' }]);
    expect(JSON.parse(stored).replies[0].open).toBe(true);
    await bridge.setListening(id, true);
    await vi.waitFor(() => { expect(JSON.parse(stored).replies[0].open).toBe(false); });
    expect(adapter.sent).toEqual([]);
    expect(JSON.parse(stored).messageReceipts[receiptKey].channels[channel].status).toBe('unknown');
  } finally {
    await bridge.close();
  }
});

it('serves group confirm and PATCH on the envelope, including scope conflicts and failed saves', async () => {
  const topic = { chatId: 'g1', senderId: 'owner', topicId: '12', chatKind: 'group' as const };
  const peer = { chatId: 'g1', senderId: 'peer', topicId: '12', chatKind: 'group' as const };
  const noTopic = { chatId: 'g2', senderId: 'owner', topicId: '0', chatKind: 'group' as const };
  const isolated = { chatId: 'g9', senderId: 'member', topicId: '12', chatKind: 'group' as const };
  const otherAccount = { chatId: 'g9', senderId: 'outsider', topicId: '12', chatKind: 'group' as const };
  const privateChat = { chatId: 'p1', senderId: 'owner', topicId: '0', chatKind: 'private' as const };
  const binding = (id: string, identity: { chatId: string; senderId: string; topicId: string; chatKind: 'private' | 'group' }, accountId: string, sessionId: string) => ({
    id, providerInstanceId: 'inst', providerKind: 'telegram' as const, accountId, identity, sessionId,
    enabled: true, busy: 'queue' as const, reply: 'final' as const, mobileInteractions: true, bindingScope: 'sender' as const,
  });
  const discovery = (id: string, identity: { chatId: string; senderId: string; topicId: string; chatKind: 'private' | 'group' }, accountId = '42') => ({
    id, providerInstanceId: 'inst', providerKind: 'telegram' as const, accountId, identity, preview: id, at: 1,
  });
  const initial = JSON.stringify({
    policy: { allowed: true, defaultEnabled: true },
    instances: [{ id: 'inst', providerKind: 'telegram', listening: false, virtual: true }],
    discoveries: [discovery('d-same', topic), discovery('d-peer', peer), discovery('d-zero', noTopic), discovery('d-private', privateChat), discovery('d-iso', isolated)],
    bindings: [binding('b1', topic, '42', 'sess'), binding('b2', { ...topic, topicId: '13', senderId: 'other' }, '42', 'home'), binding('b-iso', otherAccount, '99', 'home')],
    replies: [{ bindingId: 'b1', promptId: 'p1', messageIds: ['m1'], lastText: 'partial', fileSent: false, open: true }],
  });
  let saved = '';
  let failSave = false;
  const ports: ImSessionPorts = {
    credentials: { list: () => [{ id: 'inst', providerId: 'telegram', configured: true }], read: () => 'credential', write: async () => undefined, check: async () => ({ ok: true, accountId: '42' }) },
    sessions: {
      listPersonas: async () => [], listSessions: async () => [{ id: 'sess', title: 'Notes' }, { id: 'home', title: 'Home' }],
      owns: async (id) => id === 'sess' || id === 'home', ensureHome: async () => ({ homeSessionId: 'home' }),
      activity: async () => ({ busy: false, pending: 'none', queueLength: 0 }),
      submit: async (input) => ({ duplicate: false, promptId: input.promptId, deliveryState: 'pending' }),
      steer: async () => 'steered', abort: async () => false, saveMedia: async () => [],
      readVisible: async () => ({ text: '', done: true, media: [] }), listInteractions: async () => ({ approvals: [], questions: [] }),
      decideApproval: async () => 'decided', decideHostKey: async () => 'decided', answerQuestion: async () => 'answered',
    },
    logger: { info() {} }, load: async () => initial, save: async (value) => { if (failSave) throw new Error('scope-save-failed'); saved = value; },
  };
  const bridge = new ImSessionBridge({ ports, factories: [fakeAdapterFactory(new FakeImAdapter('telegram', '42'))], editIntervalMs: 0, now: () => 1_700_000_000_000, wait: async () => undefined });
  const app = Fastify();
  registerImSessionRoutes(app, bridge);
  const send = (method: 'POST' | 'PATCH', url: string, payload: Record<string, unknown>) => app.inject({ method, url, payload });
  try {
    const forum = await send('POST', '/im/sessions/discoveries/d-zero/confirm', { target: { kind: 'session', session_id: 'sess' }, binding_scope: 'forum' });
    expect(forum.statusCode).toBe(200);
    expect(forum.json().code).toBe(40001);
    const topicRejected = await send('POST', '/im/sessions/discoveries/d-zero/confirm', { target: { kind: 'session', session_id: 'sess' }, binding_scope: 'topic' });
    expect(topicRejected.statusCode).toBe(200);
    expect(topicRejected.json()).toMatchObject({ code: 40001, msg: 'topic_scope_unavailable', data: null });
    const privateScope = await send('POST', '/im/sessions/discoveries/d-private/confirm', { target: { kind: 'session', session_id: 'sess' }, binding_scope: 'chat' });
    expect(privateScope.statusCode).toBe(200);
    expect(privateScope.json()).toMatchObject({ code: 40001, msg: 'group_binding_scope_required', data: null });
    const overlap = await send('POST', '/im/sessions/discoveries/d-peer/confirm', { target: { kind: 'session', session_id: 'home' }, binding_scope: 'topic' });
    expect(overlap.statusCode).toBe(200);
    expect(overlap.json()).toMatchObject({ code: 40949, msg: 'im_identity_already_bound', data: null, details: { existing_binding_id: 'b1', previous_session_id: 'sess', target_session_id: 'home', variant_key: { provider_instance_id: 'inst', account_id: '42', chat_id: 'g1', topic_id: '12', sender_id: 'owner' } } });
    const transfer = await send('POST', '/im/sessions/discoveries/d-same/confirm', { target: { kind: 'session', session_id: 'home' } });
    expect(transfer.statusCode).toBe(200);
    expect(transfer.json()).toMatchObject({ code: 40949, msg: 'im_identity_already_bound', details: { existing_binding_id: 'b1', previous_session_id: 'sess', target_session_id: 'home' } });
    failSave = true;
    const failedConfirm = await send('POST', '/im/sessions/discoveries/d-peer/confirm', { target: { kind: 'session', session_id: 'home' }, binding_scope: 'topic', rebind: true });
    expect(failedConfirm.statusCode).toBe(200);
    expect(failedConfirm.json()).toMatchObject({ code: 50001, msg: 'scope-save-failed', data: null });
    const failedPatch = await send('PATCH', '/im/sessions/bindings/b1', { binding_scope: 'chat', rebind: true });
    expect(failedPatch.statusCode).toBe(200);
    expect(failedPatch.json()).toMatchObject({ code: 50001, msg: 'scope-save-failed', data: null });
    const afterFailure = (await app.inject({ method: 'GET', url: '/im/sessions' })).json();
    expect(afterFailure.data.discoveries.map((item: { id: string }) => item.id)).toEqual(expect.arrayContaining(['d-same', 'd-peer', 'd-zero', 'd-private', 'd-iso']));
    expect(afterFailure.data.bindings).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'b1', session_id: 'sess', binding_scope: 'sender' }),
      expect.objectContaining({ id: 'b2', session_id: 'home', binding_scope: 'sender' }),
      expect.objectContaining({ id: 'b-iso', account_id: '99', binding_scope: 'sender' }),
    ]));
    expect(afterFailure.data.bindings.find((item: { id: string }) => item.id === 'b1').input_enabled).toBeUndefined();
    expect(afterFailure.data.bindings.find((item: { id: string }) => item.id === 'b2').input_enabled).toBeUndefined();
    failSave = false;
    const kept = await send('PATCH', '/im/sessions/bindings/b1', { busy: 'steer' });
    expect(kept.statusCode).toBe(200);
    expect(kept.json().code).toBe(0);
    const persisted = JSON.parse(saved) as { replies: { open: boolean }[]; bindings: { id: string; sessionId: string; bindingScope?: string; inputEnabled?: boolean }[] };
    expect(persisted.replies).toEqual([expect.objectContaining({ bindingId: 'b1', open: true })]);
    expect(persisted.bindings.find((item) => item.id === 'b1')).toMatchObject({ sessionId: 'sess', bindingScope: 'sender' });
    expect(persisted.bindings.find((item) => item.id === 'b2')?.inputEnabled).toBeUndefined();
    const chat = await send('POST', '/im/sessions/discoveries/d-zero/confirm', { target: { kind: 'session', session_id: 'sess' }, binding_scope: 'chat' });
    expect(chat.statusCode).toBe(200);
    expect(chat.json().code).toBe(0);
    const chatBinding = chat.json().data.bindings.find((item: { identity: { topic_id: string } }) => item.identity.topic_id === '0');
    expect(chatBinding).toMatchObject({ session_id: 'sess', binding_scope: 'chat', group_policy: { wake: 'mention_or_reply' } });
    expect(chatBinding.persona_id).toBeUndefined();
    const stillNoTopic = await send('PATCH', `/im/sessions/bindings/${chatBinding.id}`, { binding_scope: 'topic' });
    expect(stillNoTopic.statusCode).toBe(200);
    expect(stillNoTopic.json()).toMatchObject({ code: 40001, msg: 'topic_scope_unavailable', data: null });
    const promoted = await send('PATCH', '/im/sessions/bindings/b1', { binding_scope: 'topic' });
    expect(promoted.statusCode).toBe(200);
    expect(promoted.json().code).toBe(0);
    expect(promoted.json().data.bindings.find((item: { id: string }) => item.id === 'b1')).toMatchObject({ binding_scope: 'topic', group_policy: { wake: 'mention_or_reply' }, session_id: 'sess' });
    expect(promoted.json().data.bindings.find((item: { id: string }) => item.id === 'b2').input_enabled).toBeUndefined();
    const separateAccount = await send('POST', '/im/sessions/discoveries/d-iso/confirm', { target: { kind: 'session', session_id: 'sess' }, binding_scope: 'topic' });
    expect(separateAccount.statusCode).toBe(200);
    expect(separateAccount.json().code).toBe(0);
    const isolatedBinding = separateAccount.json().data.bindings.find((item: { id: string }) => item.id === 'b-iso');
    expect(isolatedBinding).toMatchObject({ account_id: '99', binding_scope: 'sender' });
    expect(isolatedBinding.input_enabled).toBeUndefined();
    expect(separateAccount.json().data.bindings.find((item: { identity: { sender_id: string } }) => item.identity.sender_id === 'member')).toMatchObject({ binding_scope: 'topic', account_id: '42' });
  } finally { await app.close(); await bridge.close(); }
});

it('returns unsupported directions as validation envelopes and does not take input', async () => {
  const identity = { chatId: 'p1', senderId: 'owner', topicId: '0', chatKind: 'private' as const };
  const initial = JSON.stringify({
    policy: { allowed: true, defaultEnabled: true },
    instances: [{ id: 'inst', providerKind: 'telegram', listening: false, virtual: true }],
    discoveries: [{ id: 'd1', providerInstanceId: 'inst', providerKind: 'telegram', accountId: '42', identity, preview: 'hello', at: 1 }],
    bindings: [],
  });
  const ports: ImSessionPorts = {
    credentials: { list: () => [{ id: 'inst', providerId: 'telegram', configured: true }], read: () => 'credential', write: async () => undefined, check: async () => ({ ok: true, accountId: '42' }) },
    sessions: {
      listPersonas: async () => [], listSessions: async () => [{ id: 'sess', title: 'Notes' }],
      owns: async (id) => id === 'sess', ensureHome: async () => ({ homeSessionId: 'home' }),
      activity: async () => ({ busy: false, pending: 'none', queueLength: 0 }),
      submit: async (input) => ({ duplicate: false, promptId: input.promptId, deliveryState: 'pending' }),
      steer: async () => 'steered', abort: async () => false, saveMedia: async () => [],
      readVisible: async () => ({ text: '', done: true, media: [] }), listInteractions: async () => ({ approvals: [], questions: [] }),
      decideApproval: async () => 'decided', decideHostKey: async () => 'decided', answerQuestion: async () => 'answered',
    },
    logger: { info() {} }, load: async () => initial, save: async () => undefined,
  };
  const bridge = new ImSessionBridge({ ports, factories: [{ ...fakeAdapterFactory(new FakeImAdapter('telegram', '42')), inbound: false, outbound: false }], now: () => 1_700_000_000_000, wait: async () => undefined });
  const app = Fastify();
  registerImSessionRoutes(app, bridge);
  try {
    const input = await app.inject({ method: 'POST', url: '/im/sessions/discoveries/d1/confirm', payload: { target: { kind: 'session', session_id: 'sess' }, input_enabled: true } });
    expect(input.statusCode).toBe(200);
    expect(input.json()).toMatchObject({ code: 40001, msg: 'input_unsupported', data: null });
    const output = await app.inject({ method: 'POST', url: '/im/sessions/discoveries/d1/confirm', payload: { target: { kind: 'session', session_id: 'sess' }, output_enabled: true } });
    expect(output.statusCode).toBe(200);
    expect(output.json()).toMatchObject({ code: 40001, msg: 'output_unsupported', data: null });
    expect((await app.inject({ method: 'GET', url: '/im/sessions' })).json().data.bindings).toEqual([]);
    const confirmed = await app.inject({ method: 'POST', url: '/im/sessions/discoveries/d1/confirm', payload: { target: { kind: 'session', session_id: 'sess' } } });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json().code).toBe(0);
    const created = confirmed.json().data.bindings[0];
    expect(created).toMatchObject({ input_enabled: false, output_enabled: false, session_id: 'sess' });
    expect(created.persona_id).toBeUndefined();
    const patchInput = await app.inject({ method: 'PATCH', url: `/im/sessions/bindings/${created.id}`, payload: { input_enabled: true } });
    expect(patchInput.json()).toMatchObject({ code: 40001, msg: 'input_unsupported' });
    const patchOutput = await app.inject({ method: 'PATCH', url: `/im/sessions/bindings/${created.id}`, payload: { output_enabled: true } });
    expect(patchOutput.json()).toMatchObject({ code: 40001, msg: 'output_unsupported' });
    const after = (await app.inject({ method: 'GET', url: '/im/sessions' })).json().data.bindings[0];
    expect(after).toMatchObject({ input_enabled: false, output_enabled: false });
  } finally { await app.close(); await bridge.close(); }
});

it('returns reply.send from async route handlers without triggering FST_ERR_REP_ALREADY_SENT across success and error branches', async () => {
  const unexpectedErrors: unknown[] = [];
  const bridge = {
    snapshot: async () => snapshot,
    updateBinding: async () => {
      throw new ImIdentityAlreadyBoundError({
        existing_binding_id: 'b1',
        previous_session_id: 'old',
        target_session_id: 'new',
        variant_key: { provider_instance_id: 'inst', account_id: 'account', chat_id: 'chat', topic_id: 'topic', sender_id: 'sender' },
      });
    },
    dismiss: async () => {
      throw new Error('boom');
    },
  } as unknown as ImSessionBridge;
  const app = Fastify();
  let onSendCount = 0;
  app.addHook('onSend', async (_req, _reply, payload) => {
    onSendCount += 1;
    await Promise.resolve();
    return payload;
  });
  app.setErrorHandler((error, _req, reply) => {
    unexpectedErrors.push(error);
    return reply.status(500).send({ code: (error as { code?: string }).code });
  });
  registerImSessionRoutes(app, bridge);
  try {
    const okRes = await app.inject({ method: 'GET', url: '/im/sessions' });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json().code).toBe(0);

    const zodRes = await app.inject({ method: 'PATCH', url: '/im/sessions/bindings/b1', payload: { target: { kind: 'session', session_id: 'a' }, session_id: 'b' } });
    expect(zodRes.statusCode).toBe(200);
    expect(zodRes.json().code).toBe(40001);

    const conflictRes = await app.inject({ method: 'PATCH', url: '/im/sessions/bindings/b1', payload: { session_id: 'new' } });
    expect(conflictRes.statusCode).toBe(200);
    expect(conflictRes.json().code).toBe(40949);

    const internalRes = await app.inject({ method: 'POST', url: '/im/sessions/discoveries/d1/dismiss', payload: {} });
    expect(internalRes.statusCode).toBe(200);
    expect(internalRes.json()).toMatchObject({ code: 50001, msg: 'boom' });

    expect(unexpectedErrors).toEqual([]);
    expect(onSendCount).toBe(4);
  } finally {
    await app.close();
  }
});
