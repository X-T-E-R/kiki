import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IAgentToolRegistryService, IPluginService, ISessionManager, ensureMainAgent } from '@kiki/agent-core-v2';
import { expect, it } from 'vitest';
import { FakeImAdapter, fakeAdapterFactory } from '../src/services/imSession/fakeAdapter';
import { createImSessionHost } from '../src/services/imSession/host';
import { NotificationService } from '../src/services/notifications/notificationService';
import { startServer, type RunningServer } from '../src/start';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';

it('passes only the unique active session binding as the plugin tool chat ID', async () => {
  const home = await mkdtemp(join(tmpdir(), 'plugin-im-chat-'));
  let server: RunningServer | undefined;
  let notifications: NotificationService | undefined;
  let bridge: Awaited<ReturnType<typeof createImSessionHost>> | undefined;
  try {
    await writeFile(join(home, 'config.toml'), `default_model = "fixture"
[search]
enabled = false
[providers.fixture]
type = "openai"
base_url = "http://127.0.0.1:1/v1"
api_key = "fixture"
[models.fixture]
provider = "fixture"
model = "fixture"
max_context_size = 32768
`);
    server = await startServer({ homeDir: home, port: 0, hostIdentity: TEST_HOST_IDENTITY, logLevel: 'silent' });
    const { core } = server;
    const plugins = core.accessor.get(IPluginService);
    const source = join(import.meta.dirname, 'fixtures/im-chat-context');
    const plan = await plugins.previewPlugin({ source });
    await plugins.installPlugin({ source, fingerprint: plan.fingerprint, consent: true, defaultEnabled: true });

    notifications = new NotificationService(core, home, () => false, () => undefined);
    await notifications.start();
    const adapter = new FakeImAdapter('wechat_bridge', 'example-account');
    bridge = await createImSessionHost({ core, homeDir: home, notifications, logger: { info() {} }, factories: [fakeAdapterFactory(adapter)] });
    const host = bridge;
    const instance = await host.paste({ text: 'wechat_token=example-token\nwechat_account=example-account' });
    await host.setListening(instance.provider_instance_id, true);
    const bind = async (chatId: string, sessionId: string) => {
      const identity = { chatId, senderId: 'example-sender', topicId: '0', chatKind: 'private' as const };
      await adapter.emit({ eventId: `discover-${chatId}`, identity, kind: 'text', text: 'Discover this chat' });
      const discovery = (await host.snapshot()).discoveries.find(item => item.identity.chat_id === chatId);
      if (!discovery) throw new Error(`Missing discovery for ${chatId}`);
      const snapshot = await host.confirm(discovery.id, { target: { kind: 'session', session_id: sessionId } });
      return snapshot.bindings.find(item => item.identity.chat_id === chatId)!.id;
    };

    const manager = core.accessor.get(ISessionManager);
    const session = await manager.create({ workDir: home, mainAgentBinding: { profile: 'agent', model: 'fixture' } });
    const other = await manager.create({ workDir: home });
    await bind('unrelated-chat', other.id);
    const agent = await ensureMainAgent(session);
    const registry = agent.accessor.get(IAgentToolRegistryService);
    await registry.prepare();
    const tool = registry.resolve('plugin__fixture_im_chat__ReadChat');
    if (!tool) throw new Error('ReadChat was not registered');
    const observe = async () => {
      const execution = await tool.resolveExecution({ chatId: 'model-supplied-chat' });
      if (!('execute' in execution)) throw new Error(JSON.stringify(execution.output));
      const result = await execution.execute({ signal: AbortSignal.timeout(10_000), toolCallId: crypto.randomUUID(), turnId: 1 });
      const seen = JSON.parse(result.output as string);
      expect(seen.pid).toEqual(expect.any(Number));
      expect(seen.pid).not.toBe(process.pid);
      expect(seen.supplied).toBe('model-supplied-chat');
      return seen;
    };

    expect((await observe()).isUndefined).toBe(true);
    const first = await bind('first-chat', session.id);
    await host.updateBinding(first, { outputEnabled: false });
    expect((await observe()).chatId).toBe('first-chat');
    const second = await bind('second-chat', session.id);
    expect((await observe()).isUndefined).toBe(true);
    await host.updateBinding(second, { enabled: false });
    expect((await observe()).chatId).toBe('first-chat');
  } finally {
    await bridge?.close();
    await notifications?.close();
    await server?.close();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});
