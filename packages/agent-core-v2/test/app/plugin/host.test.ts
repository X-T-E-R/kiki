import { ChildProcess, spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { Jimp } from 'jimp';
import type { PluginImAdapterDefinition } from '@kiki/protocol';

import { Event } from '#/_base/event';
import { ILogService } from '#/_base/log/log';
import { _clearScopedRegistryForTests, registerScopedService, ScopeActivation } from '#/_base/di/scope';
import { PluginHost } from '#/app/plugin/host';
import { parseManifest } from '#/app/plugin/manifest';
import { DisposableStore } from '#/_base/di/lifecycle';
import { createScopedTestHost, createServices, stubPair } from '#/_base/di/test';
import { stubLog } from '../../_base/log/stubs';
import { stubBootstrap } from '../bootstrap/stubs';
import { stubProviderService } from '../provider/stubs';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IConfigService } from '#/app/config/config';
import { IEventService } from '#/app/event/event';
import type { Event2 } from '#/app/event/event2';
import { IFlagService } from '#/app/flag/flag';
import { IOAuthService } from '#/app/auth/auth';
import { IPluginExtensionPortRegistry } from '#/app/plugin/extensionSlots';
import { IPluginService } from '#/app/plugin/plugin';
import { IPluginHostService, PluginHostService } from '#/app/plugin/pluginHostService';
import { IPluginSettingsService, PluginSettingsService } from '#/app/plugin/pluginSettingsService';
import { PluginService } from '#/app/plugin/pluginService';
import { IPluginExtensionPortRegistryReader } from '#/app/pluginExtensionPorts/pluginExtensionPortRegistry';
import { PluginExtensionPortRegistryService } from '#/app/pluginExtensionPorts/pluginExtensionPortRegistryService';
import { IPluginUsageService } from '#/app/pluginUsage/pluginUsage';
import { PluginUsageService } from '#/app/pluginUsage/pluginUsageService';
import { IRequestIdentityCatalog } from '#/app/requestIdentity/requestIdentityCatalog';
import { LifecycleScope } from '#/app/scopes';
import { ISessionIndex, type SessionSummary } from '#/app/sessionIndex/sessionIndex';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { ISkillDiscovery } from '#/app/skillCatalog/skillDiscovery';
import { IModelCatalog } from '#/kosong/model/catalog';
import { IProviderService } from '#/kosong/provider/provider';
import { ScopedMediaStore } from '#/agent/media/sessionMediaStoreService';
import { parseDaemonFileUrl } from '#/agent/media/mediaRef';
import { validateImageDataUrl } from '#/agent/media/image-compress';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';

const fixture = join(import.meta.dirname, '../../fixtures/plugin-host');

function readyHost(): Promise<PluginHost> {
  return parseManifest(fixture).then((manifest) => {
    expect(manifest.diagnostics.filter((item) => item.severity === 'error')).toEqual([]);
    return new PluginHost('fixture-tool', join(fixture, 'entry.mjs'), manifest.manifest!.kiki!.tools!);
  });
}

async function historyHost() {
  const root = await mkdtemp(join(tmpdir(), 'plugin-host-history-'));
  const entry = join(root, 'entry.mjs');
  const historyDefinition: PluginImAdapterDefinition = {
    schemaVersion: 1,
    id: 'history',
    label: 'History fixture',
    inbound: true,
    outbound: true,
    listenerRealm: 'history-fixture',
    maxInboundBytes: 1024,
    supportsHistory: true,
    mediaCapabilities: [],
  };
  const legacyDefinition: PluginImAdapterDefinition = {
    schemaVersion: 1,
    id: 'legacy',
    label: 'Legacy fixture',
    inbound: true,
    outbound: true,
    listenerRealm: 'legacy-fixture',
    maxInboundBytes: 1024,
    supportsHistory: true,
    mediaCapabilities: [],
  };
  const undeclaredDefinition: PluginImAdapterDefinition = {
    schemaVersion: 1,
    id: 'undeclared',
    label: 'Undeclared fixture',
    inbound: true,
    outbound: true,
    listenerRealm: 'undeclared-fixture',
    maxInboundBytes: 1024,
    mediaCapabilities: [],
  };
  const outboundDefinition: PluginImAdapterDefinition = {
    schemaVersion: 1,
    id: 'outbound',
    label: 'Outbound fixture',
    inbound: false,
    outbound: true,
    maxInboundBytes: 1024,
    supportsHistory: true,
    mediaCapabilities: [],
  };
  const emitTool = {
    schemaVersion: 1 as const,
    name: 'fixture_emit',
    description: 'Emit an IM event',
    parameters: { type: 'object' },
    accesses: [{ kind: 'all' as const }],
    disclosure: 'deferred' as const,
  };
  const historyMessage = {
    sourceMessageId: 'history-source-1',
    identity: { chatId: 'chat-1', senderId: 'sender-1', topicId: 'topic-1', chatKind: 'group', senderName: 'Sender One', topicTitle: 'Topic One' },
    kind: 'text',
    operation: 'create',
    isSelf: true,
    timestamp: 1_700_000_000_000,
    text: 'history message',
    mentioned: true,
    mentionIds: ['sender-1'],
    replyToMessageId: 'history-source-0',
    media: [{ kind: 'file', name: 'fixture.txt', mediaType: 'text/plain' }],
  } as const;
  await writeFile(entry, `
import { register as registerEcho } from ${JSON.stringify(pathToFileURL(join(fixture, 'entry.mjs')).href)};
const historyDefinition = ${JSON.stringify(historyDefinition)};
const legacyDefinition = ${JSON.stringify(legacyDefinition)};
const undeclaredDefinition = ${JSON.stringify(undeclaredDefinition)};
const outboundDefinition = ${JSON.stringify(outboundDefinition)};
const historyMessage = ${JSON.stringify(historyMessage)};
const contexts = new Map();
export function register(api) {
  registerEcho(api);
  api.registerTool(${JSON.stringify(emitTool)}, async (args) => {
    await contexts.get(args.adapterId).emit(args.event);
    return { output: 'emitted' };
  });
  api.registerImAdapter(historyDefinition, {
    async start(context) { contexts.set('history', context); return { accountId: 'history-account' }; },
    async stop() { contexts.delete('history'); },
    async sendText() { return { status: 'delivered', messageIds: ['history-sent-1'] }; },
    async readHistory(request) {
      if (request.cursor === undefined) return { status: 'ok', messages: [historyMessage], order: 'chronological', nextCursor: 'opaque/cursor.v1', coverage: 'unknown', end: 'unknown' };
      if (request.cursor === 'opaque/cursor.v1') return { status: 'ok', messages: [], order: 'reverse_chronological', coverage: 'unknown', end: 'unknown' };
      if (request.cursor === 'out-of-scope') return { status: 'ok', messages: [{ ...historyMessage, identity: { ...historyMessage.identity, chatId: 'foreign-chat' } }], order: 'chronological', coverage: 'partial', end: 'more' };
      if (request.cursor === 'out-of-topic') return { status: 'ok', messages: [{ ...historyMessage, identity: { ...historyMessage.identity, topicId: 'foreign-topic' } }], order: 'chronological', coverage: 'partial', end: 'more' };
      if (request.cursor === 'over-limit') return { status: 'ok', messages: [historyMessage, { ...historyMessage, sourceMessageId: 'history-source-2' }], order: 'chronological', coverage: 'partial', end: 'more' };
      throw new Error('unexpected opaque cursor');
    },
  });
  api.registerImAdapter(legacyDefinition, {
    async start() { return { accountId: 'legacy-account' }; },
    async stop() {},
    async sendText() { return { status: 'delivered', messageIds: [] }; },
  });
  api.registerImAdapter(undeclaredDefinition, {
    async start() { return { accountId: 'undeclared-account' }; },
    async stop() {},
    async sendText() { return { status: 'delivered', messageIds: [] }; },
    async readHistory() { throw new Error('undeclared history runner called'); },
  });
  api.registerImAdapter(outboundDefinition, {
    async start() { return { accountId: 'outbound-account' }; },
    async stop() {},
    async sendText() { return { status: 'delivered', messageIds: [] }; },
    async readHistory() { throw new Error('outbound history runner called'); },
  });
}
`);
  const tools = (await parseManifest(fixture)).manifest!.kiki!.tools!;
  const host = new PluginHost('fixture-im-history', entry, [...tools, emitTool], [], [], undefined, undefined,
    [historyDefinition, legacyDefinition, undeclaredDefinition, outboundDefinition]);
  return { host, root, historyMessage };
}

async function attachmentStore() {
  const root = await mkdtemp(join(tmpdir(), 'plugin-output-'));
  const disposables = new DisposableStore();
  const storage = new FileStorageService(root);
  const ix = createServices(disposables, {
    strict: true,
    additionalServices: (reg) => {
      reg.defineInstance(IFileSystemStorageService, storage);
      reg.define(IAtomicDocumentStore, JsonAtomicDocumentStore);
    },
  });
  return {
    root,
    store: new ScopedMediaStore('media', storage, ix.get(IAtomicDocumentStore)),
    dispose: async () => { await disposables.dispose(); await rm(root, { recursive: true, force: true }); },
  };
}

async function streamedBytes(source: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('plugin host lifecycle', () => {
  it.each([false, true])('reclaims a host with live timers after owner EOF even when deactivate hangs=%s', async (hang) => {
    const root = await mkdtemp(join(tmpdir(), 'plugin-owner-eof-'));
    const entry = join(root, 'entry.mjs');
    await writeFile(entry, `
      export function register() { setInterval(() => {}, 100); }
      export function deactivate() { ${hang ? 'return new Promise(() => {});' : ''} }
    `);
    const child = spawn(process.execPath, [
      fileURLToPath(new URL('../../../src/app/plugin/hostRunner.mjs', import.meta.url)), entry,
    ], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, KIKI_HOME: root } });
    child.stderr.resume();
    const exited = once(child, 'exit');
    let output = '';
    child.stdout.on('data', (chunk) => { output += String(chunk); });
    try {
      child.stdin.write(`${JSON.stringify({ id: 0, method: 'handshake', params: { version: 1 } })}\n`);
      await vi.waitFor(() => expect(output).toContain('"method":"ready"'));
      child.stdin.end();
      const [code, signal] = await once(child, 'exit', { signal: AbortSignal.timeout(4_000) });
      expect({ code, signal }).toEqual({ code: 0, signal: null });
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill(); await exited; }
      await rm(root, { recursive: true, force: true });
    }
  }, 10_000);
  it('uses the same active home in the real plugin child env and RPC context', async () => {
    const tools = (await parseManifest(fixture)).manifest!.kiki!.tools!;
    const host = new PluginHost('space-home-fixture', join(fixture, 'entry.mjs'), tools, [], [], undefined, 'space-home');
    vi.stubEnv('KIKI_HOME', 'ambient-main');
    try {
      const result = await host.execute('fixture_echo', { kikiHome: true }, new AbortController().signal);
      expect(result.output).toBe(JSON.stringify({ env: 'space-home', context: 'space-home' }));
      expect(process.env['KIKI_HOME']).toBe('ambient-main');
    } finally { await host.stopAndWait(); vi.unstubAllEnvs(); }
  });
  it('routes IM history through the real child, preserves opaque cursors and typed unknown end', async () => {
    const { host, root, historyMessage } = await historyHost();
    const events: unknown[] = [];
    const identity = { chatId: 'chat-1', senderId: 'sender-1', topicId: 'topic-1', chatKind: 'group' as const, senderName: 'Sender One', topicTitle: 'Topic One' };
    type Connection = Awaited<ReturnType<PluginHost['connectImAdapter']>>;
    let history: Connection | undefined;
    let legacy: Connection | undefined;
    let undeclared: Connection | undefined;
    let outbound: Connection | undefined;
    try {
      history = await host.connectImAdapter('history', { token: 'fixture' }, 'history-instance', async (event) => { events.push(event); });
      legacy = await host.connectImAdapter('legacy', {}, 'legacy-instance', async () => undefined);
      undeclared = await host.connectImAdapter('undeclared', {}, 'undeclared-instance', async () => undefined);
      outbound = await host.connectImAdapter('outbound', {}, 'outbound-instance', async () => undefined);

      await expect(history.request('sendText', { identity, text: 'sent', code: 'fixture' })).resolves.toEqual({ status: 'delivered', messageIds: ['history-sent-1'] });
      await expect(host.execute('fixture_emit', {
        adapterId: 'history',
        event: { eventId: 'event-42', sourceMessageId: 'source-99', operation: 'edit', isSelf: true, timestamp: 1_700_000_000_001, identity, kind: 'text', text: 'edited' },
      }, new AbortController().signal)).resolves.toEqual({ output: 'emitted' });
      expect(events).toEqual([expect.objectContaining({ eventId: 'event-42', sourceMessageId: 'source-99', operation: 'edit', isSelf: true, timestamp: 1_700_000_000_001 })]);
      expect((events[0] as { eventId: string; sourceMessageId: string }).eventId).not.toBe((events[0] as { eventId: string; sourceMessageId: string }).sourceMessageId);
      for (const operation of ['edit', 'retract'] as const) {
        await expect(host.execute('fixture_emit', {
          adapterId: 'history',
          event: { eventId: `missing-target-${operation}`, operation, identity, kind: 'text', text: 'invalid' },
        }, new AbortController().signal)).rejects.toThrow('IM event was not admitted');
      }

      const request = { chatId: 'chat-1', topicId: 'topic-1', limit: 10 };
      await expect(history.readHistory!(request)).resolves.toEqual({
        status: 'ok',
        messages: [historyMessage],
        order: 'chronological',
        nextCursor: 'opaque/cursor.v1',
        coverage: 'unknown',
        end: 'unknown',
      });
      await expect(history.readHistory!({ ...request, cursor: 'opaque/cursor.v1' })).resolves.toEqual({
        status: 'ok', messages: [], order: 'reverse_chronological', coverage: 'unknown', end: 'unknown',
      });
      await expect(history.readHistory!({ ...request, cursor: 'out-of-scope' })).rejects.toThrow('outside the requested chat/topic or limit');
      await expect(history.readHistory!({ ...request, cursor: 'out-of-topic' })).rejects.toThrow('outside the requested chat/topic or limit');
      await expect(history.readHistory!({ ...request, limit: 1, cursor: 'over-limit' })).rejects.toThrow('outside the requested chat/topic or limit');
      await expect(history.readHistory!({ ...request, limit: 0 } as never)).rejects.toThrow();
      await expect(history.readHistory!({ ...request, limit: 51 } as never)).rejects.toThrow();
      await expect(legacy.readHistory!(request)).resolves.toEqual({ status: 'unsupported' });
      await expect(undeclared.readHistory!(request)).resolves.toEqual({ status: 'unsupported' });
      await expect(outbound.readHistory!(request)).resolves.toEqual({ status: 'unsupported' });
      await history.stop();
      await expect(history.readHistory!(request)).rejects.toThrow('IM adapter was withdrawn');
    } finally {
      await Promise.all([history?.stop(), legacy?.stop(), undeclared?.stop(), outbound?.stop()]);
      await host.stopAndWait();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('starts only on execute, forwards progress, and stops immediately', async () => {
    const host = await readyHost();
    const progress: unknown[] = [];
    try {
      expect(host.running).toBe(false);
      await expect(host.execute('fixture_echo', { value: 'hello' }, new AbortController().signal, (update) => progress.push(update)))
        .resolves.toEqual({ output: 'hello' });
      expect(progress).toContainEqual({ kind: 'progress', percent: 50, text: 'Halfway' });
      expect(host.running).toBe(true);
    } finally { host.stop(); }
    expect(host.running).toBe(false);
    await expect(host.execute('fixture_echo', {}, new AbortController().signal)).rejects.toThrow('unloaded');
  });

  it('passes a custom native cache path to its isolated child', async () => {
    vi.stubEnv('KIKI_CACHE_DIR', 'test-plugin-cache');
    const host = await readyHost();
    try {
      await expect(host.execute('fixture_echo', { cacheDir: true }, new AbortController().signal))
        .resolves.toEqual({ output: 'test-plugin-cache' });
    } finally { host.stop(); vi.unstubAllEnvs(); }
  });

  it('isolates a crashing child and lets another plugin keep running', async () => {
    const first = await readyHost();
    const second = await readyHost();
    try {
      await expect(first.execute('fixture_echo', { crash: true }, new AbortController().signal)).rejects.toThrow('exited');
      await expect(second.execute('fixture_echo', { value: 'alive' }, new AbortController().signal)).resolves.toEqual({ output: 'alive' });
    } finally { first.stop(); second.stop(); }
  });

  it('passes only the execution scope and accepts bounded image parts', async () => {
    const host = await readyHost();
    try {
      const result = await host.execute('fixture_echo', { context: true }, new AbortController().signal, undefined,
        { token: 'plugin-only' }, { workspaceRoot: fixture, approvedPaths: [fixture], imageIn: true });
      expect(typeof result.output).toBe('string');
      expect(JSON.parse(result.output as string)).toEqual({ workspaceRoot: fixture, approvedPaths: [fixture], imageIn: true, settings: { token: 'plugin-only' } });
      await expect(host.execute('fixture_echo', { image: true }, new AbortController().signal)).resolves.toMatchObject({ output: [
        { type: 'text', text: 'preview' }, { type: 'image_url', imageUrl: { url: 'data:image/png;base64,aGVsbG8=' } },
      ] });
      await expect(host.execute('fixture_echo', { invalidImage: true }, new AbortController().signal)).rejects.toThrow('invalid tool result');
    } finally { host.stop(); }
  });

  it('preserves medium mixed image parts independently of the text budget', async () => {
    const host = await readyHost();
    const attachment = await attachmentStore();
    const data = Buffer.alloc(160 * 160 * 4);
    let state = 0x12345678;
    for (let i = 0; i < data.length; i += 1) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      data[i] = state & 255;
    }
    const png = await new Jimp({ width: 160, height: 160, data }).getBuffer('image/png');
    const url = `data:image/png;base64,${png.toString('base64')}`;
    expect(url.length).toBeGreaterThan(100_000);
    expect(url.length).toBeLessThan(512 * 1024);
    const image = { type: 'image_url', imageUrl: { url } } as const;
    const preview = { type: 'text', text: 'Neutral image preview' } as const;
    try {
      for (const output of [[preview, image], [preview, image, image]]) {
        await expect(host.execute('fixture_echo', { output }, new AbortController().signal)).resolves.toEqual({ output });
      }
      const smallPng = await new Jimp({ width: 8, height: 8, color: 0x4078c8ff }).getBuffer('image/png');
      const smallOutput = [preview, { type: 'image_url', imageUrl: { url: `data:image/png;base64,${smallPng.toString('base64')}` } }];
      await expect(host.execute('fixture_echo', { output: smallOutput }, new AbortController().signal)).resolves.toEqual({ output: smallOutput });
      const result = await host.execute('fixture_echo', { output: [preview, image, image, image, image] }, new AbortController().signal, undefined, {}, { attachmentStore: attachment.store });
      if (typeof result.output === 'string') throw new Error('Image parts were replaced by text');
      const images = result.output.filter((part) => part.type === 'image_url');
      expect(images).toHaveLength(4);
      for (const part of images) {
        const fileId = parseDaemonFileUrl(part.imageUrl.url)!.fileId;
        const file = (await attachment.store.open(fileId))!;
        expect(file.mediaType).toBe('image/png');
        const bytes = await streamedBytes(file.stream());
        expect(createHash('sha256').update(bytes).digest('hex')).toBe(createHash('sha256').update(png).digest('hex'));
        const decoded = await Jimp.read(bytes);
        expect([decoded.width, decoded.height]).toEqual([160, 160]);
      }
      const mixed = await host.execute('fixture_echo', { output: [image, ...Array.from({ length: 3 }, () => ({ type: 'text', text: 'x'.repeat(40_000) }))] }, new AbortController().signal, undefined, {}, { attachmentStore: attachment.store });
      if (typeof mixed.output === 'string') throw new Error('Mixed image parts were replaced by text');
      expect(mixed.output.filter((part) => part.type === 'image_url')).toEqual([image]);
      const notice = mixed.output.find((part) => part.type === 'text');
      if (notice?.type !== 'text') throw new Error('Missing text attachment notice');
      const textId = parseDaemonFileUrl(/kimi-file:\/\/([^"\s]+)/.exec(notice.text)![0])!.fileId;
      const textFile = (await attachment.store.open(textId))!;
      const textParts = JSON.parse((await streamedBytes(textFile.stream())).toString()) as { text: string }[];
      expect(textParts.map((part) => part.text)).toEqual(Array.from({ length: 3 }, () => 'x'.repeat(40_000)));
    } finally { await host.stopAndWait(); await attachment.dispose(); }
  });

  it('streams a legal large output completely with a preview while a same-host small call finishes', async () => {
    const host = await readyHost();
    const attachment = await attachmentStore();
    const started = deferred();
    const release = deferred();
    const materialize = attachment.store.materialize.bind(attachment.store);
    vi.spyOn(attachment.store, 'materialize').mockImplementation(async (input) => {
      started.resolve();
      await release.promise;
      return materialize(input);
    });
    try {
      const large = host.execute('fixture_echo', { large: true }, new AbortController().signal, undefined, {}, { attachmentStore: attachment.store });
      await started.promise;
      await expect(host.execute('fixture_echo', { value: 'still alive' }, new AbortController().signal)).resolves.toEqual({ output: 'still alive' });
      release.resolve();
      const result = await large;
      expect(typeof result.output).toBe('string');
      const output = result.output as string;
      expect(output.length).toBeLessThanOrEqual(50_000);
      expect(result.truncated).toBe(true);
      const reference = /kimi-file:\/\/([^"\s]+)/.exec(output)![0];
      const fileId = parseDaemonFileUrl(reference)!.fileId;
      const file = (await attachment.store.open(fileId))!;
      expect(file.path).toBeDefined();
      expect(file.mediaType).toBe('text/plain');
      const hash = createHash('sha256');
      let size = 0;
      for await (const bytes of file.stream()) { hash.update(bytes); size += bytes.byteLength; }
      const expected = `${'x'.repeat(16 * 1024 * 1024)}😀tail`;
      expect(size).toBe(Buffer.byteLength(expected));
      expect(hash.digest('hex')).toBe(createHash('sha256').update(expected).digest('hex'));
      expect((await streamedBytes(file.stream({ start: size - 8, end: size - 1 }))).toString()).toBe('😀tail');
    } finally { release.resolve(); await host.stopAndWait(); await attachment.dispose(); }
  });

  it('preserves a legal large image as a canonical readable and decodable image while the host stays usable', async () => {
    const host = await readyHost();
    const attachment = await attachmentStore();
    try {
      const large = host.execute('fixture_echo', { largeImage: true }, new AbortController().signal, undefined, {}, { attachmentStore: attachment.store });
      await expect(host.execute('fixture_echo', { value: 'small' }, new AbortController().signal)).resolves.toEqual({ output: 'small' });
      const result = await large;
      if (typeof result.output === 'string') throw new Error('Image output was not delivered');
      const part = result.output.find((item) => item.type === 'image_url');
      if (part?.type !== 'image_url') throw new Error('Missing image output');
      const fileId = parseDaemonFileUrl(part.imageUrl.url)!.fileId;
      const file = (await attachment.store.open(fileId))!;
      const bytes = await streamedBytes(file.stream());
      const checksum = result.output.find((item) => item.type === 'text' && item.text.startsWith('original_sha256:'));
      if (checksum?.type !== 'text') throw new Error('Missing original checksum');
      expect(`data:image/png;base64,${bytes.toString('base64')}`.length).toBeGreaterThan(12 * 1024 * 1024);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(checksum.text.slice('original_sha256: '.length));
      expect(file.mediaType).toBe('image/png');
      expect(await validateImageDataUrl(`data:image/png;base64,${bytes.toString('base64')}`)).not.toBeNull();
      const decoded = await Jimp.read(bytes);
      expect([decoded.width, decoded.height]).toEqual([1536, 1536]);
    } finally { await host.stopAndWait(); await attachment.dispose(); }
  });

  it('reports a large output storage failure only to that call and closes an interrupted reception', async () => {
    const host = await readyHost();
    const attachment = await attachmentStore();
    try {
      const failed = host.execute('fixture_echo', { large: true }, new AbortController().signal);
      await expect(failed).rejects.toThrow('Session attachment storage is unavailable');
      await expect(host.execute('fixture_echo', { value: 'small' }, new AbortController().signal)).resolves.toEqual({ output: 'small' });
      const abort = new AbortController();
      const materialize = attachment.store.materialize.bind(attachment.store);
      const save = vi.spyOn(attachment.store, 'materialize').mockImplementation(async (input) => {
        input.stream().once('data', () => { abort.abort(); });
        return materialize(input);
      });
      await expect(host.execute('fixture_echo', { large: true }, abort.signal, undefined, {}, { attachmentStore: attachment.store })).rejects.toThrow('cancelled');
      await expect(host.execute('fixture_echo', { value: 'after cancel' }, new AbortController().signal)).resolves.toEqual({ output: 'after cancel' });
      save.mockImplementation(async (input) => {
        const stream = input.stream() as Readable;
        stream.once('data', () => { stream.destroy(new Error('Attachment write failed')); });
        return materialize(input);
      });
      await expect(host.execute('fixture_echo', { large: true }, new AbortController().signal, undefined, {}, { attachmentStore: attachment.store })).rejects.toThrow('Attachment write failed');
      await expect(host.execute('fixture_echo', { value: 'after failure' }, new AbortController().signal)).resolves.toEqual({ output: 'after failure' });
      await host.stopAndWait();
      const entries = await readdir(join(attachment.root, 'media')).catch(() => [] as string[]);
      expect(entries).toEqual([]);
    } finally { await host.stopAndWait(); await attachment.dispose(); }
  });

  it('delivers cancel to the child', async () => {
    const host = await readyHost();
    const abort = new AbortController();
    try {
      const execution = host.execute('fixture_echo', { wait: true }, abort.signal, () => { abort.abort(); });
      await expect(execution).rejects.toThrow('cancelled');
    } finally { host.stop(); }
  });

  it('cancels a hung panel request and aborts the plugin handler', async () => {
    const host = await readyHost();
    const abort = new AbortController();
    try {
      expect(await host.requestPanel('aborted', {}, {})).toBe(false);
      const request = host.requestPanel('wait', {}, {}, abort.signal);
      setTimeout(() => abort.abort(), 100);
      await expect(request).rejects.toMatchObject({ name: 'AbortError' });
      await expect.poll(() => host.requestPanel('aborted', {}, {})).toBe(true);
    } finally { host.stop(); }
  });
});

it('runs an async Cordis slot in the existing process host and preserves the invocation cut', async () => {
  const root = await mkdtemp(join(tmpdir(), 'plugin-host-cordis-'));
  const entry = join(root, 'entry.mjs');
  await writeFile(entry, `export const slots = {
    'E8:tool-pipeline': async (payload, { settings, attemptId }) => ({ payload, label: settings.label, attemptId, pid: process.pid }),
    'E9:subagent-dispatch': async () => undefined,
  };`);
  const host = new PluginHost('fixture-slots', entry, []);
  const invocation = { pluginId: 'fixture-slots', generation: 7, conversationRevision: 19, attemptId: 'a-19', slot: 'E8:tool-pipeline', payload: { name: 'tool' } };
  try {
    const result = await host.invokeSlot<typeof invocation.payload, { pid: number }>(invocation, { label: 'test' });
    expect(result).toMatchObject({ pluginId: 'fixture-slots', generation: 7, conversationRevision: 19, attemptId: 'a-19',
      value: { payload: { name: 'tool' }, label: 'test', attemptId: 'a-19' } });
    expect(result.value.pid).not.toBe(process.pid);
    await expect(host.invokeSlot({ ...invocation, slot: 'E9:subagent-dispatch' }, {})).resolves.toMatchObject({ value: undefined });
    await expect(host.invokeSlot({ ...invocation, slot: 'E5:prompt-context' }, {})).rejects.toThrow('did not register');
  } finally {
    await host.stopAndWait();
    await rm(root, { recursive: true, force: true });
  }
});

describe('PluginHostService extension port bridge', () => {
  async function createExtensionBridgeHarness(options: { readonly usageEnabled?: boolean } = {}) {
    _clearScopedRegistryForTests();
    registerScopedService(LifecycleScope.App, IPluginService, PluginService, ScopeActivation.OnDemand, 'plugin');
    registerScopedService(LifecycleScope.App, IPluginSettingsService, PluginSettingsService, ScopeActivation.OnDemand, 'plugin');
    registerScopedService(LifecycleScope.App, IPluginHostService, PluginHostService, ScopeActivation.OnDemand, 'plugin');
    registerScopedService(LifecycleScope.App, IPluginUsageService, PluginUsageService, ScopeActivation.OnDemand, 'plugin');
    const root = await mkdtemp(join(tmpdir(), 'plugin-ext-bridge-'));
    const docs = new Map<string, unknown>();
    const config: Record<string, unknown> = {};
    const sessions = new Map<string, SessionSummary>();
    const publishedEvents: Event2<unknown>[] = [];
    const registry = new PluginExtensionPortRegistryService({} as never);
    const eventService: IEventService = {
      _serviceBrand: undefined,
      onDidPublish: Event.None as IEventService['onDidPublish'],
      publish: (event) => {
        publishedEvents.push(event);
      },
      subscribe: () => ({ dispose: () => undefined }),
    };
    const sessionIndex = {
      _serviceBrand: undefined,
      get: async (sessionId: string) => sessions.get(sessionId),
    } as unknown as ISessionIndex;
    const host = createScopedTestHost([
      stubPair(ILogService, stubLog()),
      stubPair(IFlagService, {
        enabled: (id: string) => (id === 'plugin_workspace_usage' ? (options.usageEnabled ?? true) : true),
      } as unknown as IFlagService),
      stubPair(IBootstrapService, { ...stubBootstrap(join(root, 'home')), osHomeDir: join(root, 'user') }),
      stubPair(IProviderService, stubProviderService()),
      stubPair(IModelCatalog, { _serviceBrand: undefined, listModels: async () => [], listProviders: async () => [] } as unknown as IModelCatalog),
      stubPair(IOAuthService, {} as IOAuthService),
      stubPair(IRequestIdentityCatalog, {} as IRequestIdentityCatalog),
      stubPair(ISessionManager, { list: () => [], get: () => undefined, onDidCreateSession: Event.None, onDidCloseSession: Event.None } as unknown as ISessionManager),
      stubPair(IConfigService, {
        ready: Promise.resolve(),
        get: (key: string) => config[key] ?? {},
        replace: async (key: string, value: unknown) => { config[key] = value; },
        onDidSectionChange: Event.None,
      } as unknown as IConfigService),
      stubPair(IAtomicDocumentStore, {
        get: async (scope: string, key: string) => docs.get(`${scope}/${key}`),
        set: async (scope: string, key: string, value: unknown) => { docs.set(`${scope}/${key}`, value); },
        update: async <T>(scope: string, key: string, updater: (current: T | undefined) => T) => {
          const next = updater(docs.get(`${scope}/${key}`) as T | undefined);
          docs.set(`${scope}/${key}`, next);
          return next;
        },
      } as unknown as IAtomicDocumentStore),
      stubPair(ISkillDiscovery, { _serviceBrand: undefined, discover: async () => ({ skills: [], skipped: [], scannedRoots: [], scannedDirectories: [] }) } satisfies ISkillDiscovery),
      stubPair(IPluginExtensionPortRegistry, registry),
      stubPair(IPluginExtensionPortRegistryReader, registry),
      stubPair(ISessionIndex, sessionIndex),
      stubPair(IEventService, eventService),
    ]);
    return {
      root,
      host,
      docs,
      registry,
      sessions,
      publishedEvents,
      plugins: host.app.accessor.get(IPluginService),
      hosts: host.app.accessor.get(IPluginHostService),
      usage: host.app.accessor.get(IPluginUsageService),
      dispose: async () => {
        try { await host.app.accessor.get(IPluginHostService).stopAll(); }
        finally {
          await registry.dispose();
          try { await host.dispose(); }
          finally { await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 }); }
        }
      },
    };
  }

  it('registers synthesized sidebar-panel slots without spawning a child on cold startup and bridges manifest routes + E5 prompt context', async () => {
    const harness = await createExtensionBridgeHarness();
    try {
      await harness.hosts.ready;
      const staticSource = join(harness.root, 'panel-only');
      await mkdir(staticSource, { recursive: true });
      await writeFile(join(staticSource, 'preview.html'), '<h1>Static Preview</h1>');
      await writeFile(join(staticSource, 'entry.mjs'), 'export function register() {}');
      await writeFile(join(staticSource, 'kimi.plugin.json'), JSON.stringify({
        name: 'panel-only',
        version: '1.0.0',
        'x-kiki': {
          engines: { kiki: '^0.4.3' },
          entry: './entry.mjs',
          permissions: { uiPanel: true },
          panels: [{ schemaVersion: 1, id: 'preview', label: 'Panel Only', slot: 'sidebar', path: './preview.html' }],
        },
      }));
      const staticPlan = await harness.plugins.previewPlugin({ source: staticSource });
      await harness.plugins.installPlugin({ source: staticSource, fingerprint: staticPlan.fingerprint, consent: true });
      expect(harness.hosts.running('panel-only')).toBe(false);
      expect(harness.registry.listGuiSlots()).toEqual([
        {
          slot: 'sidebar-panel',
          pluginId: 'panel-only',
          id: 'panel:preview',
          title: { default: 'Panel Only' },
          panelId: 'preview',
          bridge: 'kiki.panel.v1',
          order: 100,
        },
      ]);

      const activeSource = join(harness.root, 'manifest-bridge');
      await mkdir(activeSource, { recursive: true });
      await writeFile(join(activeSource, 'entry.mjs'), `
        export const slots = {
          'E5:prompt-context': async (payload) => ({
            sections: [{ title: 'Connected Device', content: 'Pixel 9 ready in ' + payload.workspaceId }],
          }),
          'E12:server-gui-slots': async (payload) => {
            if (payload.kind === 'http-route' && payload.method === 'POST' && payload.subpath === '/device/ping') {
              return {
                status: 200,
                data: {
                  pong: true,
                  bodyEcho: payload.body,
                  scope: payload.scope,
                },
              };
            }
            return { status: 404, errorMessage: 'unknown route' };
          },
        };
      `);
      await writeFile(join(activeSource, 'kimi.plugin.json'), JSON.stringify({
        name: 'manifest-bridge',
        version: '1.0.0',
        'x-kiki': {
          engines: { kiki: '^0.4.3' },
          entry: './entry.mjs',
          guiSlots: [
            {
              slot: 'status-capsule',
              id: 'adb-capsule',
              label: { default: 'Phone' },
              valueText: 'Online',
              dotTone: 'ok',
            },
          ],
          routes: [
            { method: 'POST', subpath: '/device/ping', scopeAcl: 'session' },
          ],
          promptContext: true,
        },
      }));
      const activePlan = await harness.plugins.previewPlugin({ source: activeSource });
      await harness.plugins.installPlugin({ source: activeSource, fingerprint: activePlan.fingerprint, consent: true });

      expect(harness.registry.listGuiSlots().some((slot) => slot.pluginId === 'manifest-bridge' && slot.id === 'adb-capsule')).toBe(true);
      expect(harness.registry.resolveHttpRoute('manifest-bridge', 'POST', '/device/ping')).toMatchObject({
        pluginId: 'manifest-bridge',
        method: 'POST',
        subpath: '/device/ping',
        scopeAcl: 'session',
      });

      harness.sessions.set('sess-alpha', {
        id: 'sess-alpha',
        workspaceId: 'ws-alpha',
        createdAt: 1,
        updatedAt: 2,
        archived: false,
      });
      harness.sessions.set('sess-beta', {
        id: 'sess-beta',
        workspaceId: 'ws-beta',
        createdAt: 1,
        updatedAt: 2,
        archived: false,
      });

      const deniedSections = await harness.registry.renderPromptSections({
        sessionId: 'sess-alpha',
        agentId: 'main',
      });
      expect(deniedSections).toEqual({ text: '', suppressRuntimeContext: false });

      await harness.usage.set({ workspaceId: 'ws-alpha', pluginId: 'manifest-bridge', override: 'on' });
      const allowedSections = await harness.registry.renderPromptSections({
        sessionId: 'sess-alpha',
        agentId: 'main',
      });
      expect(allowedSections).toEqual({
        text: '### Connected Device\nPixel 9 ready in ws-alpha',
        suppressRuntimeContext: false,
      });

      harness.docs.set('session-plugin-usage/sess-alpha', {
        revision: 1,
        overrides: { 'manifest-bridge': false },
      });
      const sessionBlockedSections = await harness.registry.renderPromptSections({
        sessionId: 'sess-alpha',
        agentId: 'main',
      });
      expect(sessionBlockedSections).toEqual({ text: '', suppressRuntimeContext: false });

      const routeResult = await harness.registry.invokeHttpRoute({
        pluginId: 'manifest-bridge',
        method: 'POST',
        subpath: '/device/ping',
        query: { fast: '1' },
        headers: {},
        body: { x: 120, y: 340 },
        spaceId: 'main',
        sessionId: 'sess-beta',
        signal: new AbortController().signal,
      });
      expect(routeResult).toEqual({
        status: 200,
        data: {
          pong: true,
          bodyEcho: { x: 120, y: 340 },
          scope: {
            spaceId: 'main',
            sessionId: 'sess-beta',
            workspaceId: 'ws-beta',
          },
        },
        errorMessage: undefined,
      });

      await harness.plugins.setPluginEnabled({ id: 'manifest-bridge', enabled: false });
      expect(harness.registry.listGuiSlots().some((slot) => slot.pluginId === 'manifest-bridge')).toBe(false);
      expect(harness.registry.resolveHttpRoute('manifest-bridge', 'POST', '/device/ping')).toBeUndefined();
    } finally {
      await harness.dispose();
    }
  });

  it('discovers dynamic E12 guiSlots + routes and E5 promptContext from 0.4.3-compatible x-kiki.slots manifests and withdraws on removal', async () => {
    const harness = await createExtensionBridgeHarness({ usageEnabled: false });
    try {
      await harness.hosts.ready;
      const source = join(harness.root, 'kiki-phone');
      await mkdir(source, { recursive: true });
      await writeFile(join(source, 'preview.html'), '<h1>Phone Preview</h1>');
      await writeFile(join(source, 'entry.mjs'), `
        export function register() {}
        export const slots = {
          'E5:prompt-context': async () => 'Active phone: Fixture Phone (1080x2400)',
          'E12:server-gui-slots': async (payload) => {
            if (payload?.kind === 'describe' || payload?.action === 'describe') {
              return {
                guiSlots: [
                  {
                    slot: 'sidebar-panel',
                    id: 'phone-live-preview',
                    title: { default: 'Phone Live', zh: '手机投屏' },
                    panelId: 'preview',
                    order: 5,
                  },
                  {
                    slot: 'composer-toolbar',
                    id: 'phone-toggle',
                    label: { default: 'Phone', zh: '手机' },
                    tone: 'accent',
                    action: { kind: 'open_plugin_panel', panelId: 'preview' },
                  },
                ],
                routes: [
                  { method: 'GET', subpath: '/preview/frame', scopeAcl: 'space' },
                ],
                wsTopics: [
                  { topic: 'device.frame', scopeAcl: 'space' },
                ],
              };
            }
            if (payload?.kind === 'http-route' && payload.method === 'GET' && payload.subpath === '/preview/frame') {
              return { frameSeq: 42, width: 1080, height: 2400 };
            }
            return { status: 404, errorMessage: 'not found' };
          },
        };
      `);
      await writeFile(join(source, 'kimi.plugin.json'), JSON.stringify({
        name: 'kiki-phone',
        version: '0.2.0',
        'x-kiki': {
          engines: { kiki: '^0.4.3' },
          entry: './entry.mjs',
          permissions: { uiPanel: true },
          panels: [{ schemaVersion: 1, id: 'preview', label: 'Kiki Phone', slot: 'sidebar', path: './preview.html' }],
          slots: ['E5:prompt-context', 'E12:server-gui-slots'],
        },
      }));

      const plan = await harness.plugins.previewPlugin({ source });
      await harness.plugins.installPlugin({ source, fingerprint: plan.fingerprint, consent: true });
      await harness.plugins.setPluginEnabled({ id: 'kiki-phone', enabled: true, defaultEnabled: true });

      await vi.waitFor(() => {
        expect(harness.registry.resolveHttpRoute('kiki-phone', 'GET', '/preview/frame')).toBeDefined();
      });

      const guiSlots = harness.registry.listGuiSlots();
      expect(guiSlots.filter((slot) => slot.slot === 'sidebar-panel')).toEqual([
        {
          slot: 'sidebar-panel',
          pluginId: 'kiki-phone',
          id: 'phone-live-preview',
          title: { default: 'Phone Live', zh: '手机投屏' },
          panelId: 'preview',
          bridge: 'kiki.panel.v1',
          order: 5,
        },
      ]);
      expect(guiSlots.find((slot) => slot.slot === 'composer-toolbar')).toMatchObject({
        slot: 'composer-toolbar',
        pluginId: 'kiki-phone',
        id: 'phone-toggle',
      });
      expect(harness.publishedEvents.some((event) => event.type === 'event.plugin.changed')).toBe(true);
      expect(harness.registry.resolveWsTopic('kiki-phone', 'device.frame')).toEqual({
        pluginId: 'kiki-phone',
        topic: 'device.frame',
        scopeAcl: 'space',
      });

      const frameResponse = await harness.registry.invokeHttpRoute({
        pluginId: 'kiki-phone',
        method: 'GET',
        subpath: '/preview/frame',
        query: {},
        headers: {},
        body: undefined,
        spaceId: 'main',
        signal: new AbortController().signal,
      });
      expect(frameResponse).toEqual({
        status: 200,
        data: { frameSeq: 42, width: 1080, height: 2400 },
      });

      const sections = await harness.registry.renderPromptSections({
        sessionId: 'sess-1',
        agentId: 'main',
      });
      expect(sections).toEqual({
        text: 'Active phone: Fixture Phone (1080x2400)',
        suppressRuntimeContext: false,
      });

      await harness.plugins.removePlugin({ id: 'kiki-phone' });
      expect(harness.registry.listGuiSlots()).toEqual([]);
      expect(harness.registry.resolveHttpRoute('kiki-phone', 'GET', '/preview/frame')).toBeUndefined();
      expect(harness.registry.resolveWsTopic('kiki-phone', 'device.frame')).toBeUndefined();
      expect(await harness.registry.renderPromptSections({ sessionId: 'sess-1', agentId: 'main' })).toEqual({
        text: '',
        suppressRuntimeContext: false,
      });
    } finally {
      await harness.dispose();
    }
  });

  it('settles timed-out slot calls promptly when a grandchild holds inherited stdio handles and recovers cleanly', async () => {
    const root = await mkdtemp(join(tmpdir(), 'plugin-slot-grandchild-'));
    const entry = join(root, 'entry.mjs');
    const pidFile = join(root, 'grandchild.pid');
    await writeFile(entry, `
      import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      export const slots = {
        'E5:prompt-context': async (payload) => {
          if (payload?.fast === true) return 'recovered';
          const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
            stdio: 'inherit',
            detached: true,
          });
          writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
          child.unref();
          await new Promise(() => {});
        },
      };
    `);
    const slotHost = new PluginHost('grandchild-slot', entry, []);
    try {
      const startedAt = Date.now();
      await expect(slotHost.invokeSlot({
        pluginId: 'grandchild-slot',
        slot: 'E5:prompt-context',
        payload: {},
        timeoutMs: 250,
        generation: 1,
      }, {})).rejects.toThrow('Plugin slot invocation timed out');
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThan(1_800);

      const next = await slotHost.invokeSlot({
        pluginId: 'grandchild-slot',
        slot: 'E5:prompt-context',
        payload: { fast: true },
        timeoutMs: 3_000,
        generation: 2,
      }, {});
      expect(next.value).toBe('recovered');
    } finally {
      await slotHost.stopAndWait();
      const rawPid = await readFile(pidFile, 'utf8').catch(() => '');
      const pid = Number.parseInt(rawPid.trim(), 10);
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
      await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 });
    }
  });

  it('propagates explicit workspaceId through renderPromptSections without falling back to sessionIndex during session creation', async () => {
    const harness = await createExtensionBridgeHarness();
    try {
      await harness.hosts.ready;
      const source = join(harness.root, 'ws-context-plugin');
      await mkdir(source, { recursive: true });
      await writeFile(join(source, 'entry.mjs'), `
        export const slots = {
          'E5:prompt-context': async (payload) => ({
            sections: [{ title: 'Workspace Echo', content: String(payload.workspaceId) + ':' + String(payload.sessionId) + ('toolContext' in payload ? ':' + payload.toolContext : '') }],
          }),
        };
      `);
      await writeFile(join(source, 'kimi.plugin.json'), JSON.stringify({
        name: 'ws-context-plugin',
        version: '1.0.0',
        'x-kiki': {
          engines: { kiki: '^0.4.3' },
          entry: './entry.mjs',
          promptContext: true,
        },
      }));
      const plan = await harness.plugins.previewPlugin({ source });
      await harness.plugins.installPlugin({ source, fingerprint: plan.fingerprint, consent: true });

      const indexSpy = vi.spyOn(harness.host.app.accessor.get(ISessionIndex), 'get');

      const denied = await harness.registry.renderPromptSections({
        sessionId: 'sess-creating',
        agentId: 'main',
        workspaceId: 'ws-creating',
      });
      expect(denied).toEqual({ text: '', suppressRuntimeContext: false });
      expect(indexSpy).not.toHaveBeenCalled();

      await harness.usage.set({ workspaceId: 'ws-creating', pluginId: 'ws-context-plugin', override: 'on' });
      const rendered = await harness.registry.renderPromptSections({
        sessionId: 'sess-creating',
        agentId: 'main',
        workspaceId: 'ws-creating',
      });
      expect(rendered).toEqual({
        text: '### Workspace Echo\nws-creating:sess-creating',
        suppressRuntimeContext: false,
      });
      for (const toolContext of ['cold', 'active'] as const) {
        const result = await harness.registry.renderPromptSections({
          sessionId: 'sess-creating', agentId: 'main', workspaceId: 'ws-creating', toolContext,
        });
        expect(result.text).toBe(`### Workspace Echo\nws-creating:sess-creating:${toolContext}`);
      }
      expect(indexSpy).not.toHaveBeenCalled();
    } finally {
      await harness.dispose();
    }
  });

  it('skips E12 describe probes for static-route plugins and caches dynamic E12 slot discovery across reconciles', async () => {
    const harness = await createExtensionBridgeHarness();
    try {
      await harness.hosts.ready;
      const staticCounterFile = join(harness.root, 'static-e12-probe-count.txt');
      const staticSource = join(harness.root, 'static-route-plugin');
      await mkdir(staticSource, { recursive: true });
      await writeFile(join(staticSource, 'entry.mjs'), `
        import { appendFileSync } from 'node:fs';
        export const slots = {
          'E12:server-gui-slots': async (payload) => {
            if (payload?.kind === 'describe' || payload?.action === 'describe') {
              appendFileSync(${JSON.stringify(staticCounterFile)}, '1\\n');
              return { guiSlots: [] };
            }
            return { status: 200, data: { ok: true } };
          },
        };
      `);
      await writeFile(join(staticSource, 'kimi.plugin.json'), JSON.stringify({
        name: 'static-route-plugin',
        version: '1.0.0',
        'x-kiki': {
          engines: { kiki: '^0.4.3' },
          entry: './entry.mjs',
          routes: [{ method: 'GET', subpath: '/ping', scopeAcl: 'space' }],
        },
      }));
      const staticPlan = await harness.plugins.previewPlugin({ source: staticSource });
      await harness.plugins.installPlugin({ source: staticSource, fingerprint: staticPlan.fingerprint, consent: true });
      await new Promise((resolve) => setTimeout(resolve, 60));
      const staticRaw = await readFile(staticCounterFile, 'utf8').catch(() => '');
      expect(staticRaw).toBe('');
      expect(harness.registry.resolveHttpRoute('static-route-plugin', 'GET', '/ping')).toBeDefined();

      const dynamicCounterFile = join(harness.root, 'dynamic-e12-probe-count.txt');
      const dynamicSource = join(harness.root, 'dynamic-e12-plugin');
      await mkdir(dynamicSource, { recursive: true });
      await writeFile(join(dynamicSource, 'entry.mjs'), `
        import { appendFileSync } from 'node:fs';
        export const slots = {
          'E12:server-gui-slots': async () => {
            appendFileSync(${JSON.stringify(dynamicCounterFile)}, '1\\n');
            return { guiSlots: [] };
          },
        };
      `);
      await writeFile(join(dynamicSource, 'kimi.plugin.json'), JSON.stringify({
        name: 'dynamic-e12-plugin',
        version: '1.0.0',
        'x-kiki': {
          engines: { kiki: '^0.4.3' },
          entry: './entry.mjs',
          slots: ['E12:server-gui-slots'],
        },
      }));
      const dynamicPlan = await harness.plugins.previewPlugin({ source: dynamicSource });
      await harness.plugins.installPlugin({ source: dynamicSource, fingerprint: dynamicPlan.fingerprint, consent: true });

      await vi.waitFor(async () => {
        const raw = await readFile(dynamicCounterFile, 'utf8').catch(() => '');
        expect(raw.trim().split('\n').filter(Boolean)).toHaveLength(1);
      });

      await (harness.hosts as unknown as { reconcileExtensionPorts: () => Promise<void> }).reconcileExtensionPorts();
      await new Promise((resolve) => setTimeout(resolve, 60));
      const rawAfter = await readFile(dynamicCounterFile, 'utf8');
      expect(rawAfter.trim().split('\n').filter(Boolean)).toHaveLength(1);
    } finally {
      await harness.dispose();
    }
  });

  it('applies a generation-scoped timeout cooldown to E5:prompt-context and resets it on plugin reload', async () => {
    const harness = await createExtensionBridgeHarness();
    try {
      await harness.hosts.ready;
      const counterFile = join(harness.root, 'e5-timeout-calls.txt');
      const modeFile = join(harness.root, 'e5-mode.txt');
      await writeFile(modeFile, 'stall', 'utf8');
      const source = join(harness.root, 'slow-e5-plugin');
      await mkdir(source, { recursive: true });
      await writeFile(join(source, 'entry.mjs'), `
        import { appendFileSync, readFileSync } from 'node:fs';
        export const slots = {
          'E5:prompt-context': async () => {
            appendFileSync(${JSON.stringify(counterFile)}, '1\\n');
            const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
            if (mode === 'stall') {
              await new Promise(() => {});
            }
            return { sections: [{ title: 'Fast Context', content: 'ready' }] };
          },
        };
      `);
      await writeFile(join(source, 'kimi.plugin.json'), JSON.stringify({
        name: 'slow-e5-plugin',
        version: '1.0.0',
        'x-kiki': {
          engines: { kiki: '^0.4.3' },
          entry: './entry.mjs',
          promptContext: true,
        },
      }));
      const plan = await harness.plugins.previewPlugin({ source });
      await harness.plugins.installPlugin({ source, fingerprint: plan.fingerprint, consent: true });
      await harness.usage.set({ workspaceId: 'ws-e5', pluginId: 'slow-e5-plugin', override: 'on' });

      const first = await harness.registry.renderPromptSections({
        sessionId: 'sess-e5',
        agentId: 'main',
        workspaceId: 'ws-e5',
      });
      expect(first.text).toBe('');
      expect((await readFile(counterFile, 'utf8')).trim().split('\n')).toHaveLength(1);

      const startedCooldown = performance.now();
      const skipped = await harness.registry.renderPromptSections({
        sessionId: 'sess-e5',
        agentId: 'main',
        workspaceId: 'ws-e5',
      });
      expect(skipped.text).toBe('');
      expect(performance.now() - startedCooldown).toBeLessThan(200);
      expect((await readFile(counterFile, 'utf8')).trim().split('\n')).toHaveLength(1);

      await writeFile(modeFile, 'fast', 'utf8');
      await harness.plugins.reloadPlugins();
      const recovered = await harness.registry.renderPromptSections({
        sessionId: 'sess-e5',
        agentId: 'main',
        workspaceId: 'ws-e5',
      });
      expect(recovered.text).toContain('Fast Context');
      expect((await readFile(counterFile, 'utf8')).trim().split('\n')).toHaveLength(2);
    } finally {
      await harness.dispose();
    }
  }, 15_000);

  it('returns empty prompt context fast without SIGKILLing a resident plugin host while cold-boot activation is still in flight', async () => {
    const harness = await createExtensionBridgeHarness();
    try {
      await harness.hosts.ready;
      const activateMarker = join(harness.root, 'resident-activate-count.txt');
      const gateFile = join(harness.root, 'resident-release.txt');
      const source = join(harness.root, 'warming-resident-plugin');
      await mkdir(source, { recursive: true });
      await writeFile(join(source, 'entry.mjs'), `
        import { appendFileSync, existsSync } from 'node:fs';
        export async function activate() {
          appendFileSync(${JSON.stringify(activateMarker)}, String(process.pid) + '\\n');
          const deadline = Date.now() + 8_000;
          while (!existsSync(${JSON.stringify(gateFile)}) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 30));
          }
        }
        export const slots = {
          'E5:prompt-context': async () => ({
            sections: [{ title: 'Resident Ready', content: 'pid:' + String(process.pid) }],
          }),
        };
      `);
      await writeFile(join(source, 'kimi.plugin.json'), JSON.stringify({
        name: 'warming-resident-plugin',
        version: '1.0.0',
        'x-kiki': {
          engines: { kiki: '^0.4.3' },
          entry: './entry.mjs',
          activation: 'app',
          promptContext: true,
        },
      }));
      const plan = await harness.plugins.previewPlugin({ source });
      await harness.plugins.installPlugin({ source, fingerprint: plan.fingerprint, consent: true, defaultEnabled: false });
      const activatePromise = harness.usage.set({ workspaceId: 'ws-warm', pluginId: 'warming-resident-plugin', override: 'on' });

      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const marker = await readFile(activateMarker, 'utf8').catch(() => '');
        if (marker.trim().length > 0) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      expect((await readFile(activateMarker, 'utf8')).trim().length).toBeGreaterThan(0);

      const t0 = performance.now();
      const warmingResult = await harness.registry.renderPromptSections({
        sessionId: 'sess-warm',
        agentId: 'main',
        workspaceId: 'ws-warm',
      });
      const elapsed = performance.now() - t0;
      expect(warmingResult.text).toBe('');
      expect(elapsed).toBeLessThan(1_000);

      await writeFile(gateFile, 'go', 'utf8');
      await activatePromise;

      let readyText = '';
      await vi.waitFor(async () => {
        const res = await harness.registry.renderPromptSections({
          sessionId: 'sess-warm',
          agentId: 'main',
          workspaceId: 'ws-warm',
        });
        expect(res.text).toContain('Resident Ready');
        readyText = res.text;
      }, { timeout: 5_000, interval: 50 });
      expect(readyText).toContain('Resident Ready');
      const pids = (await readFile(activateMarker, 'utf8')).trim().split('\n').filter(Boolean);
      expect(pids).toHaveLength(1);
    } finally {
      await harness.dispose();
    }
  }, 15_000);

  it('restarts after first activation fails but preserves a healthy resident on failed reconfiguration', async () => {
    const root = await mkdtemp(join(tmpdir(), 'resident-activation-'));
    const entry = join(root, 'entry.mjs');
    const marker = join(root, 'attempts');
    const host = new PluginHost('resident', entry, [], [], [], { resident: true, updateSettings: async () => {} });
    try {
      await writeFile(entry, `
        import { appendFileSync } from 'node:fs';
        export function register() {}
        export function activate({ settings }) {
          appendFileSync(${JSON.stringify(marker)}, process.pid + '\\n');
          if (settings.fail) throw new Error('activation refused');
        }
      `);
      await expect(host.activate({ fail: true }, root, root)).rejects.toThrow('activation refused');
      expect(host.running).toBe(false);
      await host.activate({}, root, root);
      await expect(host.activate({ fail: true }, root, root)).rejects.toThrow('activation refused');
      expect(host.running).toBe(true);
      const [failed, healthy, reconfigured] = (await readFile(marker, 'utf8')).trim().split('\n');
      expect(healthy).not.toBe(failed);
      expect(reconfigured).toBe(healthy);
    } finally {
      await host.stopAndWait();
      await rm(root, { recursive: true, force: true });
    }
  });

  const shutdownFailure = { code: 'os.process.kill_failed', details: { phase: 'shutdown', cleanupComplete: false } };
  const shutdownFailures = { message: expect.stringContaining('Plugin process cleanup failed'), errors: [shutdownFailure] };

  it.runIf(process.platform === 'win32').each(['throw', 'late throw', 'unconfirmed', 'exit without receipt', 'slot timeout', 'blocked runner'] as const)('rejects %s during stopAndWait and reaps a live export', async scenario => {
    const root = await mkdtemp(join(tmpdir(), 'plugin-export-'));
    const entry = join(root, 'entry.mjs');
    const output = join(root, 'export.txt');
    const marker = join(root, 'shutdown');
    const host = new PluginHost('export', entry, []);
    const worker = `
      const file = ${JSON.stringify(output)};
      const timer = setInterval(() => require('node:fs').appendFileSync(file, process.pid + '\\n'), 40);
      setTimeout(() => clearInterval(timer), 8000).unref();
    `;
    try {
      await writeFile(entry, `
        import { spawn } from 'node:child_process';
        import { writeFileSync } from 'node:fs';
        import { once } from 'node:events';
        export const slots = { 'E12:server-gui-slots': async () => {
          const child = spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { stdio: 'ignore', detached: true, windowsHide: true });
          if (${scenario === 'blocked runner'}) {
            writeFileSync(${JSON.stringify(marker)}, String(process.pid));
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
          }
          await once(child, 'exit');
        } };
        export async function deactivate() {
          writeFileSync(${JSON.stringify(marker)}, String(process.pid));
          if (${scenario === 'exit without receipt'}) process.exit(0);
          if (${scenario === 'unconfirmed'}) return;
          if (${scenario === 'slot timeout'}) await new Promise(() => {});
          if (${scenario === 'late throw'}) await new Promise(resolve => setTimeout(resolve, 2010));
          throw new Error('export failed');
        }
      `);
      const task = host.invokeSlot({ pluginId: 'export', generation: 1, slot: 'E12:server-gui-slots',
        payload: { kind: 'http-route' }, timeoutMs: scenario === 'slot timeout' ? 1000 : undefined }, {});
      const result = Promise.allSettled([task]);
      await vi.waitFor(async () => expect((await readFile(output, 'utf8')).trim().split('\n').length).toBeGreaterThan(1));
      const pid = Number((await readFile(output, 'utf8')).split('\n')[0]);
      expect(process.kill(pid, 0)).toBe(true);
      if (scenario === 'slot timeout') await vi.waitFor(async () => expect(Number(await readFile(marker, 'utf8'))).toBeGreaterThan(0), { timeout: 3000 });
      await expect(host.stopAndWait()).rejects.toMatchObject(scenario === 'late throw'
        ? { code: 'os.process.kill_failed', details: { cleanupComplete: false } } : shutdownFailure);
      const runner = Number(await readFile(marker, 'utf8'));
      expect(() => process.kill(runner, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
      await verifyExportStopped(output, pid);
      expect(await result).toMatchObject([{ status: 'rejected' }]);
    } finally {
      host.stop();
      await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 });
    }
  }, 10_000);

  it.runIf(process.platform === 'win32').each(['disable', 'stopAll', 'concurrent exit during stopAll'] as const)('stops a detached export before %s returns', async (scenario) => {
    const harness = await createExtensionBridgeHarness();
    const pluginId = 'ordinary-export';
    const source = join(harness.root, pluginId);
    const output = join(harness.root, 'export.txt');
    const journal = join(harness.root, 'journal');
    const worker = `
      const { appendFileSync } = require('node:fs');
      let rows = 0;
      const write = () => {
        appendFileSync(${JSON.stringify(output)}, process.pid + '\\n');
        if (++rows === 26) clearInterval(timer);
      };
      const timer = setInterval(write, 150);
      write();
    `;
    try {
      await harness.hosts.ready;
      await mkdir(source);
      await writeFile(join(source, 'entry.mjs'), `
        import { spawn } from 'node:child_process';
        import { once } from 'node:events';
        import { appendFileSync } from 'node:fs';
        let pending, worker;
        export function activate() {}
        export function register() {}
        export const slots = { 'E12:server-gui-slots': async payload => {
          if (payload.kind !== 'http-route') return {};
          appendFileSync(${JSON.stringify(journal)}, process.pid + '\\n');
          worker = spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { windowsHide: true, detached: true });
          pending = once(worker, 'exit');
          await pending;
          return { status: 200, data: {} };
        } };
        export async function deactivate() {
          appendFileSync(${JSON.stringify(journal)}, 'deactivating\\n');
          if (${scenario === 'disable'}) worker.kill('SIGKILL');
          await pending;
        }
      `);
      await writeFile(join(source, 'kimi.plugin.json'), JSON.stringify({
        name: pluginId, version: '1.0.0',
        'x-kiki': { engines: { kiki: '^0.4.3' }, entry: './entry.mjs', activation: 'app',
          routes: [{ method: 'POST', subpath: '/export', scopeAcl: 'session' }] },
      }));
      const plan = await harness.plugins.previewPlugin({ source });
      await harness.plugins.installPlugin({ source, fingerprint: plan.fingerprint, consent: true, defaultEnabled: true });
      const task = harness.registry.invokeHttpRoute({ pluginId, method: 'POST', subpath: '/export', query: {}, headers: {},
        spaceId: 'main', sessionId: 'test-local', body: {}, signal: new AbortController().signal });
      const firstPid = async (file: string) => Number((await readFile(file, 'utf8')).split('\n')[0]);
      await vi.waitFor(async () => { expect(await firstPid(output)).toBeGreaterThan(0); }, { timeout: 3_000 });
      const runner = await firstPid(journal);
      const pid = await firstPid(output);
      expect(process.kill(runner, 0)).toBe(true);
      expect(process.kill(pid, 0)).toBe(true);
      if (scenario === 'disable') await harness.plugins.setPluginEnabled({ id: pluginId, enabled: false });
      else if (scenario === 'stopAll') await expect(harness.hosts.stopAll()).rejects.toMatchObject(shutdownFailures);
      else {
        const spawning = channel('tracing:child_process.spawn:start');
        const codes: (number | null)[] = [];
        const finishExport = (event: unknown) => {
          if (!event || typeof event !== 'object' || !('process' in event) || !(event.process instanceof ChildProcess)) return;
          const child = event.process;
          if (child.spawnfile !== 'taskkill' || child.spawnargs.at(-1) !== String(runner)) return;
          child.once('spawn', () => { process.kill(pid, 'SIGKILL'); });
          child.once('close', code => { codes.push(code); });
        };
        spawning.subscribe(finishExport);
        try { await harness.hosts.stopAll(); }
        finally { spawning.unsubscribe(finishExport); }
        expect(codes).toEqual([128]);
      }
      for (const id of [runner, pid]) {
        expect.soft(() => process.kill(id, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
      }
      const atReturn = await readFile(output, 'utf8');
      await vi.waitFor(() => {
        expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
      }, { timeout: 5_000 });
      await expect(task).resolves.toMatchObject({ status: 500 });
      expect(harness.registry.resolveHttpRoute(pluginId, 'POST', '/export')).toBeFalsy();
      if (scenario === 'disable') expect((await harness.plugins.getPluginInfo({ id: pluginId })).enabled).toBe(false);
      expect(await readFile(journal, 'utf8')).toBe(`${runner}\ndeactivating\n`);
      expect(await readFile(output, 'utf8')).toBe(atReturn);
      expect(atReturn.trim().split('\n').length).toBeLessThan(26);
    } finally {
      if (scenario === 'stopAll') await expect(harness.dispose()).rejects.toMatchObject(shutdownFailures);
      else await harness.dispose();
    }
  }, 15_000);

  async function verifyExportStopped(output: string, pid: number) {
    const atReturn = await readFile(output, 'utf8');
    let alive = false;
    try { alive = process.kill(pid, 0); }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error; }
    expect.soft(alive).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 350));
    const later = await readFile(output, 'utf8');
    if (alive && later !== atReturn) process.kill(pid, 'SIGKILL');
    expect(later).toBe(atReturn);
  }

  const mixed = process.platform === 'win32' ? ['export throw', 'export timeout', 'blocked runner'] as const : [];
  it.each(['disable', 'nonresident', 'hung', 'disconnect', 'abort-stopAll', ...mixed] as const)('reaps the runner without killing a separately leased daemon on %s shutdown', async (scenario) => {
    const harness = await createExtensionBridgeHarness();
    const pluginId = 'leased-daemon';
    const source = join(harness.root, pluginId);
    const entry = join(source, 'entry.mjs');
    const marker = join(harness.root, 'deactivated');
    const entered = join(harness.root, 'in-flight');
    const interrupt = scenario === 'disconnect' || scenario === 'abort-stopAll';
    const exporting = scenario === 'export throw' || scenario === 'export timeout' || scenario === 'blocked runner';
    const output = join(harness.root, 'export.txt');
    const worker = `
      const timer = setInterval(() => require('node:fs').appendFileSync(${JSON.stringify(output)}, process.pid + '\\n'), 50);
      setTimeout(() => clearInterval(timer), 8000).unref();
    `;
    let lease: Socket | undefined;
    let received = '';
    const server = createServer((socket) => {
      lease = socket;
      socket.setEncoding('utf8').on('data', (data: string) => { received += data; });
      socket.on('error', (error) => { received += error.message; });
    });
    let host: PluginHost | undefined;
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing lease port');
      const daemon = `
        const lease = require('node:net').connect(${address.port}, '127.0.0.1');
        lease.on('connect', () => lease.write('attached'));
        lease.resume();
        process.stdin.resume().on('end', () => lease.write(':eof'));
        setTimeout(() => process.exit(1), 12000).unref();
      `;
      await harness.hosts.ready;
      await mkdir(source);
      await writeFile(entry, `
        import { spawn } from 'node:child_process';
        import { appendFileSync } from 'node:fs';
        let child;
        export function register() {}
        export function activate() {}
        export const slots = { 'E5:prompt-context': () => {
          child = spawn(process.execPath, ['-e', ${JSON.stringify(daemon)}], {
            stdio: ['pipe', 'ignore', 'ignore'], detached: true, windowsHide: true,
          });
          return { runner: process.pid, daemon: child.pid };
        }, 'E12:server-gui-slots': async payload => {
          if (payload.kind !== 'http-route') return {};
          appendFileSync(${JSON.stringify(entered)}, String(process.pid));
          if (${exporting}) spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { stdio: 'ignore', detached: true, windowsHide: true });
          if (${scenario === 'blocked runner'}) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
          await new Promise(() => {});
        } };
        export async function deactivate() {
          const mark = text => appendFileSync(${JSON.stringify(marker)}, text);
          mark(String(process.pid));
          process.once('exit', () => mark(':exit'));
          if (${scenario === 'export throw'}) throw new Error('export cleanup failed');
          if (${scenario === 'hung' || scenario === 'export timeout'}) await new Promise(() => {});
          if (${interrupt}) await new Promise(resolve => setTimeout(resolve, 250));
          child.stdin.end();
        }
      `);
      const request = { pluginId, slot: 'E5:prompt-context', payload: {} };
      type Pids = { runner: number; daemon: number };
      let pids: Pids;
      if (scenario === 'nonresident') {
        host = new PluginHost(pluginId, entry, []);
        pids = (await host.invokeSlot<object, Pids>({ ...request, generation: 1 }, {})).value;
      } else {
        await writeFile(join(source, 'kimi.plugin.json'), JSON.stringify({
          name: pluginId, version: '1.0.0',
          'x-kiki': { engines: { kiki: '^0.4.3' }, entry: './entry.mjs', activation: 'app', slots: [request.slot],
            routes: [{ method: 'GET', subpath: '/state', scopeAcl: 'session' }] },
        }));
        const plan = await harness.plugins.previewPlugin({ source });
        await harness.plugins.installPlugin({ source, fingerprint: plan.fingerprint, consent: true, defaultEnabled: true });
        pids = (await harness.hosts.invokeSlot!<object, Pids>(request)).value;
      }
      await vi.waitFor(() => { expect(received).toBe('attached'); }, { timeout: 3_000 });
      expect(process.kill(pids.runner, 0)).toBe(true);
      const started = performance.now();
      if (exporting) {
        const task = harness.registry.invokeHttpRoute({ pluginId, method: 'GET', subpath: '/state', query: {}, headers: {},
          spaceId: 'main', sessionId: 'test-local', body: undefined, signal: new AbortController().signal });
        await vi.waitFor(async () => expect((await readFile(output, 'utf8')).trim().split('\n').length).toBeGreaterThan(1));
        expect(await readFile(entered, 'utf8')).toBe(String(pids.runner));
        const pid = Number((await readFile(output, 'utf8')).split('\n')[0]);
        expect(process.kill(pid, 0)).toBe(true);
        await expect(harness.hosts.stopAll()).rejects.toMatchObject(shutdownFailures);
        expect(process.kill(pids.daemon, 0)).toBe(true);
        await verifyExportStopped(output, pid);
        await expect(task).resolves.toMatchObject({ status: 500 });
      } else if (interrupt) {
        const client = new AbortController();
        const task = harness.registry.invokeHttpRoute({ pluginId, method: 'GET', subpath: '/state', query: {}, headers: {},
          spaceId: 'main', sessionId: 'test-local', body: undefined, signal: client.signal });
        await vi.waitFor(async () => { expect(await readFile(entered, 'utf8')).toBe(String(pids.runner)); });
        const cancelled = expect(task).rejects.toMatchObject({ name: 'AbortError' });
        client.abort();
        if (scenario === 'abort-stopAll') await harness.hosts.stopAll();
        else await vi.waitFor(() => {
          expect(() => process.kill(pids.runner, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
        }, { timeout: 3_000 });
        await cancelled;
      } else if (host) await host.stopAndWait();
      else if (scenario === 'hung') await expect(harness.hosts.stopAll()).rejects.toMatchObject(shutdownFailures);
      else await harness.plugins.setPluginEnabled({ id: pluginId, enabled: false });
      expect(performance.now() - started).toBeLessThan(6_000);
      expect(() => process.kill(pids.runner, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
      expect(process.kill(pids.daemon, 0)).toBe(true);
      if (scenario === 'blocked runner') await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      else expect(await readFile(marker, 'utf8')).toBe(scenario === 'hung' ? String(pids.runner) : `${pids.runner}:exit`);
      await vi.waitFor(() => { expect(received).toBe('attached:eof'); });
      lease!.end();
      await vi.waitFor(() => {
        expect(() => process.kill(pids.daemon, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
      });
    } finally {
      lease?.destroy();
      server.close();
      await host?.stopAndWait();
      if (scenario === 'hung' || exporting) await expect(harness.dispose()).rejects.toMatchObject(shutdownFailures);
      else await harness.dispose();
    }
  }, 15_000);
});

