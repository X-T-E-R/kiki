import { describe, expect, it } from 'vitest';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { TestInstantiationService } from '#/_base/di/test';
import { resolveAuthoredRequestIdentity } from '#/kosong/requestIdentity/requestIdentityPolicy';
import { projectRequestIdentity } from '#/kosong/requestIdentity/requestIdentityProjector';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import {
  IRequestIdentityInstallation,
  IRequestIdentityRegistry,
  RequestIdentityInstallation,
  RequestIdentityRegistry,
  operationRequestIdentity,
} from '#/session/requestIdentity/requestIdentityRegistry';

interface RegistryStore {
  value?: unknown;
  reads?: number;
  writes?: number;
  installationGets?: number;
}

function createInstallation(store: RegistryStore): RequestIdentityInstallation {
  const ix = new TestInstantiationService();
  ix.stub(IBootstrapService, { scope: (name: string) => `bootstrap/${name}` });
  ix.stub(IAtomicDocumentStore, {
    get: async <T>() => {
      store.reads = (store.reads ?? 0) + 1;
      return structuredClone(store.value) as T | undefined;
    },
    set: async (_scope, _key, value) => {
      store.writes = (store.writes ?? 0) + 1;
      store.value = structuredClone(value);
    },
  });
  return ix.createInstance(RequestIdentityInstallation);
}

function createRegistry(
  store: RegistryStore = {},
  options: { sessionId?: string; installationId?: string } = {},
): IRequestIdentityRegistry {
  const sessionId = options.sessionId ?? 'session-internal-key';
  const ix = new TestInstantiationService();
  ix.stub(ISessionContext, {
    sessionId,
    scope: (key?: string) => `sessions/${sessionId}/${key ?? ''}`,
  });
  ix.stub(ISessionMetadata, {
    read: async () => ({
      id: sessionId,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      archived: false,
    }),
    getAgentExecutor: async () => undefined,
  });
  ix.stub(IRequestIdentityInstallation, {
    get: async () => {
      store.installationGets = (store.installationGets ?? 0) + 1;
      return options.installationId ?? '00000000-0000-4000-8000-000000000001';
    },
  });
  ix.stub(IAtomicDocumentStore, {
    get: async <T>() => {
      store.reads = (store.reads ?? 0) + 1;
      return structuredClone(store.value) as T | undefined;
    },
    set: async (_scope, _key, value) => {
      store.writes = (store.writes ?? 0) + 1;
      store.value = structuredClone(value);
    },
  });
  ix.set(IRequestIdentityRegistry, new SyncDescriptor(RequestIdentityRegistry));
  return ix.get(IRequestIdentityRegistry);
}

describe('request identity registry', () => {
  it('preserves conversation lineage for standalone requests without advancing a conversation turn', async () => {
    const store: RegistryStore = {};
    const installationId = '00000000-0000-4000-8000-000000000001';
    const sessionId = 'session-a';
    const registry = createRegistry(store, { sessionId, installationId });
    const conversation = await registry.snapshot({ agentId: 'main', turnKey: 'turn:0', compactionWindow: 0, logicalIdKind: 'uuidv7' });
    const input = { installationId, sessionId, agentId: 'main', turnKey: 'output_layer:one', logicalIdKind: 'uuidv7' as const, turnIndex: false, sessionCreatedAt: 1_700_000_000_000 };
    const operation = operationRequestIdentity(input);
    expect(operation).toMatchObject({ sharedSessionId: conversation.sharedSessionId, threadId: conversation.threadId, agentSessionId: conversation.agentSessionId, windowId: conversation.windowId });
    expect(operation.logicalId).toMatch(/^[a-f0-9-]{14}7[a-f0-9-]{21}$/);
    expect(operation.logicalId).not.toBe(conversation.logicalId);
    const indexed = operationRequestIdentity({ ...input, turnIndex: true });
    const next = operationRequestIdentity({ ...input, turnKey: 'output_layer:two', turnIndex: true });
    expect(indexed.turnIndex).toBe(1);
    expect(indexed.agentSessionId).not.toBe(conversation.agentSessionId);
    expect(next.agentSessionId).not.toBe(indexed.agentSessionId);
    expect(next.sharedSessionId).toBe(conversation.sharedSessionId);
    expect((await registry.snapshot({ agentId: 'main', turnKey: 'turn:1', compactionWindow: 0, logicalIdKind: 'uuidv7' })).turnIndex).toBe(2);
  });

  it('isolates Codex parent and sibling threads while preserving session lineage across retries and resume', async () => {
    const store: RegistryStore = {};
    const registry = createRegistry(store);
    const policy = resolveAuthoredRequestIdentity({ preset: 'codex_compatible' });
    const dimensions = {
      installationIdentity: true,
      sharedSessionIdentity: true,
      agentSessionIdentity: false,
      threadIdentity: true,
      logicalRequestIdentity: true,
      turnIndex: false,
      turnState: true,
    } as const;
    const project = async (
      identities: IRequestIdentityRegistry,
      agentId: string,
      parentAgentId?: string,
      turnKey = 'turn:0',
    ) => projectRequestIdentity({
      policy,
      protocol: 'openai_responses',
      model: 'example-model',
      rawSessionId: 'session-internal-key',
      rawAgentId: agentId,
      parentAgentId,
      subagentKind: parentAgentId === undefined || agentId === 'branch' ? undefined : 'agent',
      isBranch: agentId === 'branch',
      isKimiProvider: false,
      snapshot: await identities.snapshot({
        agentId, parentAgentId, turnKey, compactionWindow: 0, logicalIdKind: 'uuidv7', dimensions,
      }),
      runtimeVersion: '1.0.0',
      platform: 'linux',
      arch: 'x64',
    });
    const root = await project(registry, 'main');
    const child = await project(registry, 'agent-0', 'main');
    const sibling = await project(registry, 'agent-1', 'main');
    const branch = await project(registry, 'branch', 'main');
    const retry = await project(registry, 'agent-0', 'main');
    const next = await project(registry, 'agent-0', 'main', 'turn:1');
    const resumed = await project(createRegistry(store), 'agent-0', 'main');
    const sessionId = root.wire?.responsesClientMetadata?.['session_id'];
    const threadIds = [root, child, sibling, branch].map((projection) => projection.headers?.['thread-id']);

    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(new Set(threadIds).size).toBe(4);
    expect(new Set([root, child, sibling, branch].map((projection) => projection.cacheKey)).size).toBe(4);
    for (const projection of [root, child, sibling, branch, retry, next, resumed]) {
      const metadata = projection.wire?.responsesClientMetadata;
      const canonical = JSON.parse(metadata?.['x-codex-turn-metadata'] ?? '{}') as Record<string, string>;
      expect(projection.headers?.['session-id']).toBe(sessionId);
      expect(projection.cacheKey).toBe(projection.headers?.['thread-id']);
      expect(metadata?.['session_id']).toBe(sessionId);
      expect(metadata?.['thread_id']).toBe(projection.headers?.['thread-id']);
      expect(projection.headers?.['x-client-request-id']).toBe(metadata?.['thread_id']);
      expect(canonical['session_id']).toBe(sessionId);
      expect(canonical['thread_id']).toBe(metadata?.['thread_id']);
    }
    expect(root.headers?.['thread-id']).toBe(sessionId);
    expect(root.cacheKey).toBe(sessionId);
    expect(child.headers?.['x-codex-parent-thread-id']).toBe(root.headers?.['thread-id']);
    expect(sibling.headers?.['x-codex-parent-thread-id']).toBe(root.headers?.['thread-id']);
    for (const projection of [retry, next, resumed]) {
      expect(projection.headers?.['thread-id']).toBe(child.headers?.['thread-id']);
      expect(projection.cacheKey).toBe(child.cacheKey);
    }
    expect(retry.wire?.responsesClientMetadata?.['turn_id']).toBe(child.wire?.responsesClientMetadata?.['turn_id']);
    expect(resumed.wire?.responsesClientMetadata?.['turn_id']).toBe(child.wire?.responsesClientMetadata?.['turn_id']);
    expect(next.wire?.responsesClientMetadata?.['turn_id']).not.toBe(child.wire?.responsesClientMetadata?.['turn_id']);
  });

  it('keeps independent agents without a local parent distinct from main and each other', async () => {
    const registry = createRegistry();
    const snapshot = (identities: IRequestIdentityRegistry, agentId: string, parentAgentId?: string) =>
      identities.snapshot({ agentId, parentAgentId, turnKey: 'turn:0', compactionWindow: 0, logicalIdKind: 'uuidv7' });
    const root = await snapshot(registry, 'main');
    const first = await snapshot(registry, 'agent-0');
    const second = await snapshot(registry, 'agent-1');
    const retry = await snapshot(registry, 'agent-0');
    const resumed = await snapshot(createRegistry(), 'agent-0');
    const attached = await snapshot(registry, 'agent-0', 'main');

    expect(first.sharedSessionId).toBe(root.sharedSessionId);
    expect(second.sharedSessionId).toBe(root.sharedSessionId);
    expect(new Set([root.threadId, first.threadId, second.threadId]).size).toBe(3);
    expect(first.parentThreadId).toBeUndefined();
    expect(retry.threadId).toBe(first.threadId);
    expect(resumed.threadId).toBe(first.threadId);
    expect(attached.threadId).toBe(first.threadId);
  });

  it.each([false, true])('keeps Kimi agent-session IDs stable without turn storage when installation identity=%s', async (installationIdentity) => {
    const store: RegistryStore = {};
    const registry = createRegistry(store);
    const snapshot = (identities: IRequestIdentityRegistry, agentId: string, turnKey = 'turn:0', compactionWindow = 0) =>
      identities.snapshot({
        agentId, turnKey, compactionWindow, logicalIdKind: 'uuidv4',
        dimensions: {
          installationIdentity,
          sharedSessionIdentity: false,
          agentSessionIdentity: true,
          threadIdentity: false,
          logicalRequestIdentity: false,
          turnIndex: false,
          turnState: false,
        },
      });
    const main = await snapshot(registry, 'main');
    const child = await snapshot(registry, 'agent-0');
    const sibling = await snapshot(registry, 'agent-1');
    const otherSession = await snapshot(createRegistry({}, { sessionId: 'session-other' }), 'agent-0');
    const keys = [main, child, sibling, otherSession].map((entry) => entry.agentSessionId);
    for (const key of keys) expect(key).toMatch(/^[0-9a-f-]{36}$/u);
    expect(new Set(keys).size).toBe(4);
    const retry = await snapshot(registry, 'agent-0');
    const next = await snapshot(registry, 'agent-0', 'turn:1');
    const compacted = await snapshot(registry, 'agent-0', 'turn:1', 1);
    const resumed = await snapshot(createRegistry(store), 'agent-0', 'turn:1', 1);
    for (const entry of [retry, next, compacted, resumed]) {
      expect(entry.agentSessionId).toBe(child.agentSessionId);
      expect(entry.logicalId).toBeUndefined();
      expect(entry.turnIndex).toBeUndefined();
    }
    expect(store.reads).toBeUndefined();
    expect(store.writes).toBeUndefined();
  });

  it('performs no identity or document allocation when every dimension is disabled', async () => {
    const store: RegistryStore = {};
    const snapshot = await createRegistry(store).snapshot({
      agentId: 'main',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv4',
      dimensions: {
        installationIdentity: false,
        sharedSessionIdentity: false,
        agentSessionIdentity: false,
        threadIdentity: false,
        logicalRequestIdentity: false,
        turnIndex: false,
        turnState: false,
      },
    });

    expect(snapshot).toEqual({
      installationId: undefined,
      sharedSessionId: undefined,
      threadId: undefined,
      agentSessionId: undefined,
      logicalId: undefined,
      turnIndex: undefined,
      parentTurnId: undefined,
      rootTurnId: undefined,
      parentThreadId: undefined,
      windowId: undefined,
      windowNumber: undefined,
      contextWindowId: undefined,
      turnStartedAtUnixMs: undefined,
      turnTrigger: undefined,
      turnState: undefined,
      setTurnState: expect.any(Function),
    });
    expect(store).toEqual({});
  });

  it('derives logical IDs without persisting an unused accepted-turn ordinal', async () => {
    const store: RegistryStore = {};
    const registry = createRegistry(store);
    const dimensions = {
      installationIdentity: false,
      sharedSessionIdentity: false,
      agentSessionIdentity: false,
      threadIdentity: false,
      logicalRequestIdentity: true,
      turnIndex: false,
      turnState: false,
    } as const;
    const first = await registry.snapshot({
      agentId: 'main',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv4',
      dimensions,
    });
    const retry = await registry.snapshot({
      agentId: 'main',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv4',
      dimensions,
    });

    expect(retry.logicalId).toBe(first.logicalId);
    expect(first.turnIndex).toBeUndefined();
    expect(store.installationGets).toBeUndefined();
    expect(store.reads).toBeUndefined();
    expect(store.writes).toBeUndefined();
  });

  it('persists one installation identity across app/process reconstruction', async () => {
    const store: RegistryStore = {};
    const first = await createInstallation(store).get();
    const reconstructed = await createInstallation(store).get();

    expect(first).toMatch(/^[0-9a-f-]{36}$/u);
    expect(reconstructed).toBe(first);
  });

  it('keeps Grok installation, agent-session, logical-request, and accepted-turn scopes distinct', async () => {
    const installationId = '00000000-0000-4000-8000-000000000001';
    const firstSessionStore: RegistryStore = {};
    const firstRegistry = createRegistry(firstSessionStore, {
      sessionId: 'session-a',
      installationId,
    });
    const first = await firstRegistry.snapshot({
      agentId: 'main',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv4',
    });
    const retry = await firstRegistry.snapshot({
      agentId: 'main',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv4',
    });
    const next = await firstRegistry.snapshot({
      agentId: 'main',
      turnKey: 'turn:9',
      compactionWindow: 0,
      logicalIdKind: 'uuidv4',
    });
    const child = await firstRegistry.snapshot({
      agentId: 'child',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv4',
    });
    const reloaded = await createRegistry(firstSessionStore, {
      sessionId: 'session-a',
      installationId,
    }).snapshot({
      agentId: 'main',
      turnKey: 'turn:9',
      compactionWindow: 0,
      logicalIdKind: 'uuidv4',
    });
    const otherSession = await createRegistry({}, {
      sessionId: 'session-b',
      installationId,
    }).snapshot({
      agentId: 'main',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv4',
    });

    expect(first.installationId).toBe(installationId);
    expect(otherSession.installationId).toBe(installationId);
    expect(retry.agentSessionId).toBe(first.agentSessionId);
    expect(child.agentSessionId).not.toBe(first.agentSessionId);
    expect(otherSession.agentSessionId).not.toBe(first.agentSessionId);
    expect(retry.logicalId).toBe(first.logicalId);
    expect(next.logicalId).not.toBe(first.logicalId);
    expect(retry.turnIndex).toBe(1);
    expect(next.turnIndex).toBe(2);
    expect(reloaded.logicalId).toBe(next.logicalId);
    expect(reloaded.turnIndex).toBe(2);
  });

  it('keeps session, turn, index, lineage, and retry lifetimes distinct', async () => {
    const registry = createRegistry();
    const root = await registry.snapshot({
      agentId: 'main',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv7',
    });
    const retry = await registry.snapshot({
      agentId: 'main',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv7',
    });
    const next = await registry.snapshot({
      agentId: 'main',
      turnKey: 'turn:2',
      compactionWindow: 1,
      logicalIdKind: 'uuidv7',
    });
    const child = await registry.snapshot({
      agentId: 'child',
      parentAgentId: 'main',
      parentTurnKey: 'turn:0',
      rootAgentId: 'main',
      rootTurnKey: 'turn:0',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv7',
    });

    expect(root.sharedSessionId).toBe(root.threadId);
    expect(retry.logicalId).toBe(root.logicalId);
    root.setTurnState('sticky-state');
    const continued = await registry.snapshot({
      agentId: 'main',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv7',
    });
    expect(continued.turnState).toBe('sticky-state');
    expect(next.logicalId).not.toBe(root.logicalId);
    expect(next.turnIndex).toBe(2);
    expect(next.windowId).toBe(`${root.threadId}:1`);
    expect(root.windowId).toBe(`${root.threadId}:0`);
    expect(root.windowNumber).toBe(0);
    expect(next.windowNumber).toBe(1);
    expect(child.sharedSessionId).toBe(root.sharedSessionId);
    expect(child.threadId).not.toBe(root.threadId);
    expect(child.parentThreadId).toBe(root.threadId);
    expect(child.parentTurnId).toBe(root.logicalId);
    expect(child.rootTurnId).toBe(root.logicalId);
  });

  it('keeps the first captured turn state for the turn and isolates it per agent and turn', async () => {
    const registry = createRegistry();
    const first = await registry.snapshot({
      agentId: 'main',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv7',
    });
    expect(first.turnState).toBeUndefined();
    first.setTurnState('sticky-state');
    first.setTurnState('rotated-state');
    const continued = await registry.snapshot({
      agentId: 'main',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv7',
    });
    const next = await registry.snapshot({
      agentId: 'main',
      turnKey: 'turn:1',
      compactionWindow: 0,
      logicalIdKind: 'uuidv7',
    });
    const child = await registry.snapshot({
      agentId: 'child',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv7',
    });

    expect(continued.turnState).toBe('sticky-state');
    expect(next.turnState).toBeUndefined();
    expect(child.turnState).toBeUndefined();
  });

  it('reconstructs stable session and accepted-turn IDs after resume', async () => {
    const store: RegistryStore = {};
    const first = await createRegistry(store).snapshot({
      agentId: 'main',
      turnKey: 'turn:4',
      compactionWindow: 0,
      logicalIdKind: 'uuidv4',
    });
    const resumedRegistry = createRegistry(store);
    const resumed = await resumedRegistry.snapshot({
      agentId: 'main',
      turnKey: 'turn:4',
      compactionWindow: 0,
      logicalIdKind: 'uuidv4',
    });
    expect(resumed.sharedSessionId).toBe(first.sharedSessionId);
    expect(resumed.agentSessionId).toBe(first.agentSessionId);
    expect(resumed.logicalId).toBe(first.logicalId);
    const next = await resumedRegistry.snapshot({
      agentId: 'main',
      turnKey: 'turn:9',
      compactionWindow: 0,
      logicalIdKind: 'uuidv4',
    });
    expect(resumed.turnIndex).toBe(1);
    expect(next.turnIndex).toBe(2);
  });

  it('derives deterministic UUIDv7 agent-session window identities aligned across header, cache key and nested metadata', async () => {
    const v7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
    const projectAtWindow = (snapshot: Awaited<ReturnType<IRequestIdentityRegistry['snapshot']>>, compactionWindow: number) =>
      projectRequestIdentity({
        policy: resolveAuthoredRequestIdentity({
          preset: 'codex_compatible',
          overrides: { lineage: { sessionScope: 'agent_session' } },
        }),
        protocol: 'openai_responses',
        model: 'gpt-example',
        rawSessionId: 'session-internal-key',
        rawAgentId: 'main',
        isKimiProvider: false,
        compactionWindow,
        snapshot,
        runtimeVersion: '1.0.0',
        platform: 'linux',
        arch: 'x64',
      });

    const store: RegistryStore = {};
    const snapshot = await createRegistry(store).snapshot({
      agentId: 'main',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv7',
    });
    const first = projectAtWindow(snapshot, 0);
    expect(first.cacheKey).toBe(snapshot.agentSessionId);
    expect(first.headers?.['session-id']).toBe(snapshot.agentSessionId);

    const rotated = [1, 2].map((window) => projectAtWindow(snapshot, window));
    const [window1, window2] = rotated as [ReturnType<typeof projectAtWindow>, ReturnType<typeof projectAtWindow>];
    expect(window1.cacheKey).not.toBe(snapshot.agentSessionId);
    expect(window1.cacheKey).not.toBe(window2.cacheKey);
    for (const projection of rotated) {
      expect(projection.cacheKey).toMatch(v7);
      expect(projection.headers?.['session-id']).toBe(projection.cacheKey);
      expect(projection.wire?.responsesClientMetadata?.['session_id']).toBe(projection.cacheKey);
    }
    const timestampOf = (id: string) => Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16);
    expect(timestampOf(window2.cacheKey!)).toBeGreaterThan(timestampOf(window1.cacheKey!));

    const rebuilt = await createRegistry(store).snapshot({
      agentId: 'main',
      turnKey: 'turn:0',
      compactionWindow: 0,
      logicalIdKind: 'uuidv7',
    });
    expect(rebuilt.agentSessionId).toBe(snapshot.agentSessionId);
    expect(projectAtWindow(rebuilt, 1).cacheKey).toBe(window1.cacheKey);
    expect(projectAtWindow(rebuilt, 2).cacheKey).toBe(window2.cacheKey);
  });
});
