import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { IConfigService, ISessionManager, ISessionActivityView, ISessionContext, ISessionMetadata, ISessionInteractionService, IAgentLifecycleService, IInstantiationService, IAgentLoopService, IAgentTaskService, IAgentPromptService, IAgentActivityView, IEventBus, IAgentExecutionService, IAgentGoalService, type Scope } from '@kiki/agent-core-v2';
import { DEFAULT_NOTIFICATIONS_CONFIG, NotificationsConfigSchema } from '@kiki/agent-core-v2/app/notifications/configSection';
import type { NotificationChannel, NotificationSettings } from '@kiki/klient';
import { TestInstantiationService } from '@kiki/agent-core-v2/_base/di/test';
import { SyncDescriptor } from '@kiki/agent-core-v2/_base/di/descriptors';
import { ConfigRegistry, ConfigService } from '@kiki/agent-core-v2/app/config/configService';
import { IConfigRegistry } from '@kiki/agent-core-v2/app/config/config';
import { IBootstrapService } from '@kiki/agent-core-v2/app/bootstrap/bootstrap';
import { ILogService } from '@kiki/agent-core-v2/_base/log/log';
import { IFileSystemStorageService } from '@kiki/agent-core-v2/persistence/interface/storage';
import { IAtomicTomlDocumentStore } from '@kiki/agent-core-v2/persistence/interface/atomicDocumentStore';
import { TomlAtomicDocumentStore } from '@kiki/agent-core-v2/persistence/backends/node-fs/atomicDocumentStore';
import { FileStorageService } from '@kiki/agent-core-v2/persistence/backends/node-fs/fileStorageService';
import { stubBootstrap } from '../../agent-core-v2/test/app/bootstrap/stubs';
import { stubLog } from '../../agent-core-v2/test/_base/log/stubs';
import { startServer, type RunningServer } from '../src/start';
import { NotificationService } from '../src/services/notifications/notificationService';
import { registerNotificationRoutes } from '../src/routes/notifications';
import { ErrorCode } from '@kiki/protocol';
import { authedFetch } from './helpers/auth';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';
import { ISessionStateService } from '@kiki/agent-core-v2/session/state/sessionState';
import { SessionStateService } from '@kiki/agent-core-v2/session/state/sessionStateService';
import { SessionActivityView } from '@kiki/agent-core-v2/session/sessionActivity/sessionActivityService';
import { pendingSubagentReceiptsKey } from '@kiki/agent-core-v2/session/subagent/subagent';
import { AgentActivityUpdated, type AgentActivityState } from '@kiki/agent-core-v2/agent/activityView/activityView';
import { Event } from '@kiki/agent-core-v2/_base/event';
import type { IAgentScopeHandle } from '@kiki/agent-core-v2/_base/di/scope';

vi.mock('@nb-corp/nb-im', async (original) => {
  const donor = await original<typeof import('@nb-corp/nb-im')>();
  return { ...donor, webhookProvider: (id: Parameters<typeof donor.webhookProvider>[0]) => donor.webhookProvider(id, {
    post: async (_input, permit) => {
      const allowed = permit();
      return allowed === 'ready' ? { status: 200, body: '{}' } : { blocked: allowed };
    },
  }) };
});

type Envelope<T> = { code: number; data: T };

function emitter<T>() {
  const listeners = new Set<(value: T) => void>();
  return { on: (listener: (value: T) => void) => {
    listeners.add(listener);
    return { dispose: () => { listeners.delete(listener); } };
  }, fire: (value: T) => { for (const listener of listeners) listener(value); } };
}

describe('notification coordinator', () => {
  let home: string;
  afterEach(async () => { vi.useRealTimers(); if (home) await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });

  it('publishes one final episode through the real activity fold after child receipt and automatic continuation settle', async () => {
    home = await mkdtemp(join(tmpdir(), 'kiki-notification-receipt-fold-'));
    const ix = new TestInstantiationService();
    ix.set(ISessionStateService, new SyncDescriptor(SessionStateService));
    const states = ix.get(ISessionStateService);
    states.contributeState(pendingSubagentReceiptsKey);
    const bus = emitter<AgentActivityUpdated>();
    const work = emitter<void>();
    let activity: AgentActivityState = { lifecycle: 'ready', background: [] };
    let finiteTask = false;
    let pendingLoop = false;
    const main = { id: 'main', accessor: { get: (key: unknown) => {
      if (key === IEventBus) return { subscribe: bus.on };
      if (key === IAgentActivityView) return { state: () => activity };
      if (key === IAgentLoopService) return { status: () => ({ state: 'idle', pendingTurnIds: [], hasPendingRequests: pendingLoop }), settled: async () => {}, onDidChangeWork: work.on };
      if (key === IAgentTaskService) return { hasUnfinishedWork: () => finiteTask, list: () => [], onDidChangeWork: work.on };
      return undefined;
    } } };
    const noEvents = Event.None as Event<never>;
    const otherBus = emitter<AgentActivityUpdated>();
    const branchBus = emitter<AgentActivityUpdated>();
    const side = (id: string, events: typeof bus) => ({ id, accessor: { get: (key: unknown) => {
      if (key === IEventBus) return { subscribe: events.on };
      if (key === ISessionMetadata) return { peekAgent: () => ({ labels: id === 'branch' ? { branch: 'true', branchInitiator: 'user' } : {} }) };
      return undefined;
    } } });
    const roster = [main, side('child', otherBus), side('branch', branchBus)];
    ix.stub(IAgentLifecycleService, { list: () => roster as IAgentScopeHandle[], onDidCreate: noEvents, onDidDispose: noEvents });
    const interactions = { listPending: () => [], onDidChangePending: noEvents, onDidResolve: noEvents };
    ix.stub(ISessionInteractionService, interactions);
    ix.set(ISessionActivityView, new SyncDescriptor(SessionActivityView));
    const folded = ix.get(ISessionActivityView);
    const session = { id: 'receipt-fold', accessor: { get: (key: unknown) => {
      if (key === ISessionActivityView) return folded;
      if (key === ISessionInteractionService) return interactions;
      if (key === ISessionContext) return { ephemeral: false };
      if (key === ISessionMetadata) return { snapshot: () => ({ private: false }) };
      if (key === IInstantiationService) return { onWillDispose: Event.None };
      throw new Error('unexpected_session_service');
    } } };
    const config = { ready: Promise.resolve(), get: () => DEFAULT_NOTIFICATIONS_CONFIG };
    const core = { accessor: { get: (key: unknown) => {
      if (key === IConfigService) return config;
      if (key === ISessionManager) return { list: () => [session] };
      throw new Error('unexpected_app_service');
    } } } as unknown as Scope;
    const service = new NotificationService(core, home, () => false, () => { throw new Error('notification_error'); });
    try {
      await service.start();
      vi.useFakeTimers();
      const begin = () => { activity = { lifecycle: 'ready', background: [], turn: { turnId: 1, origin: { kind: 'user' }, phase: 'running', step: 0, ending: false, pendingApprovals: [], activeToolCalls: [], since: 0 } }; bus.fire(new AgentActivityUpdated(activity)); };
      const end = () => { activity = { lifecycle: 'ready', background: [], lastTurn: { turnId: 1, reason: 'completed', at: 0 } }; bus.fire(new AgentActivityUpdated(activity)); };
      begin(); finiteTask = true; end();
      await vi.advanceTimersByTimeAsync(5000);
      expect(service.listCompletions()).toEqual([]);
      states.set(pendingSubagentReceiptsKey, 1); finiteTask = false;
      bus.fire(new AgentActivityUpdated(activity));
      await vi.advanceTimersByTimeAsync(5000);
      expect(service.listCompletions()).toEqual([]);
      pendingLoop = true; work.fire(); states.set(pendingSubagentReceiptsKey, 0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(service.listCompletions()).toEqual([]);
      begin(); pendingLoop = false; end();
      await vi.advanceTimersByTimeAsync(5000);
      expect(service.listCompletions()).toHaveLength(1);
      const completion = service.listCompletions()[0];
      bus.fire(new AgentActivityUpdated(activity));
      await vi.advanceTimersByTimeAsync(5000);
      expect(service.listCompletions()).toEqual([completion]);
      const branchStart = new AgentActivityUpdated({ lifecycle: 'ready', background: [], turn: { turnId: 1, origin: { kind: 'user' }, phase: 'running', step: 0, ending: false, pendingApprovals: [], activeToolCalls: [], since: 0 } });
      const branchEnd = new AgentActivityUpdated({ lifecycle: 'ready', background: [], lastTurn: { turnId: 1, reason: 'completed', at: 1 } });
      otherBus.fire(branchStart);
      otherBus.fire(branchEnd);
      states.set(pendingSubagentReceiptsKey, 1);
      states.set(pendingSubagentReceiptsKey, 0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(service.listCompletions()).toEqual([completion]);
      branchBus.fire(branchStart);
      expect(folded.state().mainTurnActive).toBe(false);
      states.set(pendingSubagentReceiptsKey, 1);
      branchBus.fire(branchEnd);
      await vi.advanceTimersByTimeAsync(5000);
      expect(service.listCompletions()).toEqual([]);
      states.set(pendingSubagentReceiptsKey, 0);
      await vi.advanceTimersByTimeAsync(5000);
      expect(service.listCompletions()).toHaveLength(1);
      expect(service.listCompletions()[0]?.episode_id).not.toBe(completion?.episode_id);
      branchBus.fire(branchStart);
      branchBus.fire(new AgentActivityUpdated({ lifecycle: 'ready', background: [], lastTurn: { turnId: 1, reason: 'failed', at: 2 } }));
      await vi.advanceTimersByTimeAsync(5000);
      expect(service.listCompletions()).toEqual([]);
    } finally { vi.useRealTimers(); await service.close(); await ix.dispose(); }
  });

  it('persists switches and completes only after the whole work chain settles', async () => {
    home = await mkdtemp(join(tmpdir(), 'kiki-notifications-idle-'));
    const makeConfig = async () => {
      const ix = new TestInstantiationService();
      ix.stub(ILogService, stubLog());
      ix.stub(IBootstrapService, stubBootstrap(home));
      ix.stub(IFileSystemStorageService, new FileStorageService(home));
      ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
      ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
      ix.set(IConfigService, new SyncDescriptor(ConfigService));
      const config = ix.get(IConfigService);
      await config.ready;
      return { ix, config };
    };
    let stored = await makeConfig();
    const work = emitter<unknown>();
    const events = emitter<{ type: string }>();
    const noEvent = emitter<never>();
    const activity = { busy: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'completed' };
    const loop = { state: 'idle', finalizing: false, pendingTurnIds: [] as number[], hasPendingRequests: false };
    let unfinished = false;
    let readyPrompt = false;
    let heldPrompt = false;
    let executionState = 'idle';
    let goalActive = false;
    const roster = vi.fn(() => { throw new Error('notification_roster_scan'); });
    const activityView = { state: () => ({ ...activity, busy: activity.busy || unfinished || readyPrompt || heldPrompt ||
      loop.state === 'running' || loop.finalizing || loop.hasPendingRequests || executionState === 'running' || goalActive }), onDidChange: work.on };
    events.on(() => { work.fire({}); });
    const session = { id: 'work-chain', accessor: { get: (key: unknown) => {
      if (key === IInstantiationService) return { onWillDispose: noEvent.on };
      if (key === ISessionActivityView) return activityView;
      if (key === ISessionContext) return { ephemeral: false };
      if (key === ISessionMetadata) return { snapshot: () => ({ private: false }) };
      if (key === ISessionInteractionService) return { listPending: () => [], onDidChangePending: noEvent.on, onDidResolve: noEvent.on };
      if (key === IAgentLifecycleService) return { list: roster };
      throw new Error('unexpected_session_service');
    } } };
    const core = { accessor: { get: (key: unknown) => {
      if (key === IConfigService) return stored.config;
      if (key === ISessionManager) return { list: () => [session] };
      throw new Error('unexpected_app_service');
    } } } as unknown as Scope;
    let service = new NotificationService(core, home, () => false, () => { throw new Error('unexpected_notification_error'); });
    const app = Fastify();
    const proxy = new Proxy({} as NotificationService, { get: (_target, key) => {
      const value = service[key as keyof NotificationService];
      return typeof value === 'function' ? value.bind(service) : value;
    } });
    registerNotificationRoutes(app, proxy);
    try {
      await service.start();
      expect(service.getSettings().global).toMatchObject({ enabled: true, min_work_ms: 0 });
      const channel = { provider_instance_id: 'hook', enabled: true, revision: 'v1', target: {}, directions: ['send'] as ['send'], scenes: { work_complete: true, question_pending: false } };
      await service.upsertInstance('hook', { provider_id: 'http', enabled: true, revision: 'v1', options: { endpoint: 'https://example.test/', format: 'json' } }, {});
      await service.upsertChannel('enabled', channel);
      await service.upsertChannel('disabled', { ...channel, enabled: false });
      const global = { ...service.getSettings().global, work_stable_ms: 100 };
      const saved = await app.inject({ method: 'PUT', url: '/notifications/settings', payload: { ...global, enabled: false } });
      expect(saved.json().code).toBe(0);
      await service.close();
      await stored.ix.dispose();
      stored = await makeConfig();
      service = new NotificationService(core, home, () => false, () => { throw new Error('unexpected_notification_error'); });
      await service.start();
      expect(service.getSettings().global.enabled).toBe(false);
      expect(service.getSettings().channels['disabled']?.enabled).toBe(false);
      expect(await readFile(join(home, 'config.toml'), 'utf8')).toContain('enabled = false');
      vi.useFakeTimers();
      const begin = () => { activity.mainTurnActive = true; loop.state = 'running'; work.fire({}); };
      const end = () => { activity.mainTurnActive = false; loop.state = 'idle'; work.fire({}); };
      begin(); end();
      await vi.advanceTimersByTimeAsync(120);
      expect(service.listDeliveries()).toEqual([]);
      vi.useRealTimers();
      expect((await app.inject({ method: 'PUT', url: '/notifications/settings', payload: global })).json().code).toBe(0);
      vi.useFakeTimers();
      begin();
      unfinished = true;
      end();
      await vi.advanceTimersByTimeAsync(400);
      expect(service.listCompletions()).toEqual([]);
      expect(service.listDeliveries()).toEqual([]);
      unfinished = false;
      loop.hasPendingRequests = true;
      events.fire({ type: 'task.settlement_ready' });
      await vi.advanceTimersByTimeAsync(400);
      expect(service.listCompletions()).toEqual([]);
      loop.hasPendingRequests = false;
      readyPrompt = true;
      events.fire({ type: 'prompt.queued' });
      await vi.advanceTimersByTimeAsync(400);
      expect(service.listCompletions()).toEqual([]);
      readyPrompt = false;
      heldPrompt = true;
      events.fire({ type: 'prompt.queued' });
      await vi.advanceTimersByTimeAsync(400);
      expect(service.listCompletions()).toEqual([]);
      heldPrompt = false;
      begin(); end();
      loop.finalizing = true;
      await vi.advanceTimersByTimeAsync(400);
      expect(service.listDeliveries()).toEqual([]);
      loop.finalizing = false;
      executionState = 'running';
      events.fire({ type: 'turn.ended' });
      await vi.advanceTimersByTimeAsync(400);
      expect(service.listCompletions()).toEqual([]);
      executionState = 'idle';
      goalActive = true;
      events.fire({ type: 'turn.ended' });
      await vi.advanceTimersByTimeAsync(5000);
      expect(service.listCompletions()).toEqual([]);
      expect(service.listDeliveries()).toEqual([]);
      begin(); end();
      await vi.advanceTimersByTimeAsync(5000);
      expect(service.listCompletions()).toEqual([]);
      goalActive = false;
      events.fire({ type: 'goal.updated' });
      activity.busy = false;
      await vi.advanceTimersByTimeAsync(120);
      for (let poll = 0; poll < 100; poll++) {
        const response = await app.inject({ method: 'GET', url: '/notifications/completions' });
        expect(response.json().data).toHaveLength(1);
      }
      expect(roster).not.toHaveBeenCalled();
      expect(service.listCompletions()).toHaveLength(1);
      expect(service.listDeliveries()).toHaveLength(1);
      expect(service.listDeliveries()[0]?.channel_id).toBe('enabled');
      events.fire({ type: 'task.notified' });
      work.fire({});
      await vi.advanceTimersByTimeAsync(120);
      expect(service.listDeliveries()).toHaveLength(1);
      for (const reason of ['failed', 'cancelled']) {
        begin(); activity.lastTurnReason = reason; end();
        await vi.advanceTimersByTimeAsync(120);
        expect(service.listCompletions()).toEqual([]);
        expect(service.listDeliveries()).toHaveLength(1);
      }
      begin(); activity.lastTurnReason = 'completed'; activity.pendingInteraction = 'approval'; end();
      await vi.advanceTimersByTimeAsync(120);
      expect(service.listCompletions()).toEqual([]);
      activity.pendingInteraction = 'none';
      begin(); end();
      await vi.advanceTimersByTimeAsync(120);
      expect(service.listCompletions()).toHaveLength(1);
      vi.useRealTimers();
      await vi.waitFor(() => { expect(service.listDeliveries()[0]?.status).toBe('accepted_by_provider'); }, { timeout: 2000 });
      await service.close();
      service = new NotificationService(core, home, () => false, () => { throw new Error('unexpected_notification_error'); });
      await service.start();
      expect(service.listCompletions()).toEqual([]);
      expect(service.listDeliveries()).toHaveLength(1);
      expect(NotificationsConfigSchema.parse({ ...DEFAULT_NOTIFICATIONS_CONFIG, global: { ...global, enabled: false } }).global.enabled).toBe(false);
    } finally {
      vi.useRealTimers();
      await app.close();
      await service.close();
      await stored.ix.dispose();
    }
  });

  it('exposes global notify channels and uses the direct adapter receipt without enqueueing a notification', async () => {
    home = await mkdtemp(join(tmpdir(), 'kiki-notifications-message-channels-'));
    const config = { ready: Promise.resolve(), get: () => ({ ...DEFAULT_NOTIFICATIONS_CONFIG }), replaceSections: async () => {} };
    const core = { accessor: { get: (key: unknown) => {
      if (key === IConfigService) return config;
      if (key === ISessionManager) return { list: () => [] };
      throw new Error('unexpected_app_service');
    } } } as unknown as Scope;
    const service = new NotificationService(core, home, () => false, () => { throw new Error('unexpected_notification_error'); });
    try {
      await service.start();
      await service.upsertInstance('hook', { provider_id: 'http', enabled: true, revision: 'v1', options: { endpoint: 'https://example.test/', format: 'json' } }, {});
      await service.upsertChannel('out', { provider_instance_id: 'hook', enabled: true, revision: 'v1', target: {}, directions: ['send'], scenes: { work_complete: true, question_pending: true } });
      await service.upsertChannel('out2', { provider_instance_id: 'hook', enabled: true, revision: 'v1', target: {}, directions: ['send'], scenes: { work_complete: true, question_pending: true } });
      const channels = service.messageChannels('session-message');
      expect(channels).toHaveLength(2);
      expect(channels[0]).toMatchObject({ id: 'notify:out', kind: 'notify', bound: false, enabled: true, capabilities: [] });
      const input = { sessionId: 'session-message', toolCallId: 'message-1', text: 'Hello', attachments: [] };
      const first = await channels[0]!.send(input, []);
      const second = await channels[0]!.send(input, []);
      const otherTarget = await channels[1]!.send(input, []);
      expect(first).toEqual({ status: 'delivered' });
      expect(second).toEqual({ status: 'delivered' });
      expect(otherTarget).toEqual({ status: 'delivered' });
      expect(service.listDeliveries()).toEqual([]);
      await service.updateSettings({ ...service.getSettings().global, enabled: false });
      expect(service.messageChannels('session-message')[0]).toMatchObject({ enabled: false });
    } finally {
      await service.close();
    }
  });

  it('sends one long-work completion, cancels answered questions and waits for background work', async () => {
    home = await mkdtemp(join(tmpdir(), 'kiki-notifications-core-'));
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-29T12:00:00.000Z'));
    const work = emitter<unknown>();
    const pendingEvent = emitter<unknown>();
    const resolved = emitter<{ id: string }>();
    const created = emitter<unknown>();
    const closed = emitter<{ sessionId: string }>();
    const archived = emitter<{ sessionId: string }>();
    const activity = { busy: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'completed' };
    let pending: string[] = [];
    const activityView = { state: () => activity, onDidChange: work.on };
    const interaction = {
      listPending: (kind: string) => kind === 'question' ? pending.map((id) => ({ id, kind: 'question' })) : [],
      onDidChangePending: pendingEvent.on, onDidResolve: resolved.on,
    };
    const disposing = emitter<void>();
    let sessionDisposed = false;
    const agentEvents = emitter<{ type: string }>();
    const main = { id: 'main', accessor: { get: (key: unknown) => {
      if (key === IEventBus) return { subscribe: agentEvents.on };
      if (key === IAgentLoopService) return { status: () => ({ state: activity.mainTurnActive ? 'running' : 'idle', pendingTurnIds: [], hasPendingRequests: false }), settled: async () => {} };
      if (key === IAgentExecutionService) return { status: () => ({ state: 'idle' }), settled: async () => {} };
      if (key === IAgentPromptService) return { hasReadyPending: () => false, list: () => ({ pending: [] }) };
      if (key === IAgentTaskService) return { hasUnfinishedWork: () => activity.busy && !activity.mainTurnActive };
      if (key === IAgentGoalService) return { getGoal: () => ({ goal: null }) };
      if (key === IAgentActivityView) return { state: () => ({ background: [] }) };
      throw new Error('unexpected_agent_service');
    } } };
    const session = { id: 'session1', accessor: { get: (key: unknown) => {
      if (sessionDisposed) throw new Error('session_scope_disposed');
      if (key === IInstantiationService) return { onWillDispose: disposing.on };
      if (key === ISessionActivityView) return activityView;
      if (key === ISessionContext) return { ephemeral: false };
      if (key === ISessionMetadata) return { snapshot: () => ({ private: false }) };
      if (key === ISessionInteractionService) return interaction;
      if (key === IAgentLifecycleService) return { list: () => [main], onDidCreate: created.on, onDidDispose: disposing.on };
      throw new Error('unexpected_session_service');
    } } };
    const settings = { global: { enabled: true, suppress_viewing_session: true, min_work_ms: 1000,
      work_stable_ms: 100, question_delay_ms: 100 }, provider_instances: {
      hook: { provider_id: 'http', enabled: true, revision: 'v1', options: { endpoint: 'https://example.com/', format: 'json' } },
    }, channels: { mine: { provider_instance_id: 'hook', enabled: true, revision: 'v1', target: {}, directions: ['send'],
      scenes: { work_complete: true, question_pending: true } } }, credential_slots: {}, credential_values: {} };
    const manager = { list: () => [session], get: (id: string) => id === session.id ? session : undefined,
      onDidCreateSession: created.on, onDidCloseSession: closed.on, onDidArchiveSession: archived.on };
    const config = { ready: Promise.resolve(), get: () => settings, replaceSections: async () => {} };
    const core = { accessor: { get: (key: unknown) => {
      if (key === ISessionManager) return manager;
      if (key === IConfigService) return config;
      throw new Error('unexpected_app_service');
    } } } as unknown as Scope;
    const service = new NotificationService(core, home, () => false, () => { throw new Error('unexpected_notification_error'); });
    try {
      await service.start();
      activity.mainTurnActive = true;
      activity.busy = true;
      work.fire({});
      await vi.advanceTimersByTimeAsync(1100);
      activity.mainTurnActive = false;
      work.fire({});
      await vi.advanceTimersByTimeAsync(350);
      expect(service.listDeliveries()).toEqual([]);
      activity.busy = false;
      work.fire({});
      await vi.advanceTimersByTimeAsync(120);
      expect(service.listDeliveries().filter((item) => item.status === 'queued')).toHaveLength(1);
      work.fire({});
      await vi.advanceTimersByTimeAsync(120);
      expect(service.listDeliveries()).toHaveLength(1);
      pending = ['q1'];
      pendingEvent.fire({});
      pending = [];
      resolved.fire({ id: 'q1' });
      pendingEvent.fire({});
      await vi.advanceTimersByTimeAsync(120);
      expect(service.listDeliveries()).toHaveLength(1);
      pending = ['q2'];
      pendingEvent.fire({});
      await vi.advanceTimersByTimeAsync(120);
      expect(service.listDeliveries()).toHaveLength(2);
      pending = [];
      resolved.fire({ id: 'q2' });
      expect(service.listDeliveries().find((item) => item.status === 'cancelled')).toBeDefined();
      expect(await service.checkCredential('hook')).toMatchObject({ result: 'requires_test_send', health: 'unknown' });
      await service.updateSettings({ ...service.getSettings().global,
        quiet_hours: { start: '00:00', end: '23:59', time_zone: 'UTC' } });
      pending = ['q3'];
      pendingEvent.fire({});
      await vi.advanceTimersByTimeAsync(120);
      expect(service.listDeliveries()).toHaveLength(2);
      pending = ['q4'];
      pendingEvent.fire({});
      activity.busy = true;
      work.fire({});
      await vi.advanceTimersByTimeAsync(1100);
      activity.busy = false;
      pending = [];
      work.fire({});
      disposing.fire();
      sessionDisposed = true;
      work.fire({});
      pendingEvent.fire({});
      await vi.advanceTimersByTimeAsync(30_000);
      expect(service.listDeliveries()).toHaveLength(2);
    } finally {
      await service.close();
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});

describe('notification REST and secret boundary', () => {
  let home: string;
  let server: RunningServer | undefined;
  afterEach(async () => {
    if (server) await server.close();
    if (home) await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  it('round-trips instance/channel and stores credentials outside bulk GET and logs', async () => {
    home = await mkdtemp(join(tmpdir(), 'kiki-notifications-rest-'));
    server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: home, logLevel: 'info' });
    let base = `http://127.0.0.1:${server.port}`;
    const call = async <T>(path: string, method = 'GET', body?: unknown): Promise<Envelope<T>> => {
      const response = await authedFetch(server!, base, `/api${path}`, { method,
        headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      expect(response.status).toBe(200);
      return await response.json() as Envelope<T>;
    };
    const secret = '123456789:' + 'A'.repeat(35);
    const instance = { provider_id: 'telegram', enabled: false, revision: 'v1', options: { token_slot: 'bot_token' }, label: 'Personal bot' };
    const slots = { bot_token: { provider_id: 'telegram', provider_instance_id: 'bot', purpose: 'telegram_bot', env: 'NB_IM_BOT_TOKEN' } };
    expect((await call('/notifications/instances/bot', 'PUT', { instance, slots })).code).toBe(0);
    const channel: NotificationChannel = { provider_instance_id: 'bot', enabled: false, revision: 'v1',
      target: { chat_id: '123456789' }, directions: ['send'], scenes: { work_complete: true, question_pending: true }, label: 'My chat' };
    expect((await call('/notifications/channels/mine', 'PUT', channel)).code).toBe(0);
    expect((await call('/notifications/credentials/bot_token', 'PUT', { value: secret })).code).toBe(0);
    const settings = await call<NotificationSettings>('/notifications/settings');
    expect(settings.data.channels['mine']?.scenes.question_pending).toBe(true);
    expect(settings.data.provider_instances['bot']?.label).toBe('Personal bot');
    expect(settings.data.credential_slots['bot_token']?.configured).toBe(true);
    expect(JSON.stringify(settings)).not.toContain(secret);
    const bulk = await call('/config');
    expect(JSON.stringify(bulk)).not.toContain(secret);
    const revealed = await call<{ value: string }>('/secrets:reveal', 'POST', { ref: { kind: 'notification_credential', slot_id: 'bot_token' } });
    expect(revealed.data.value).toBe(secret);
    const config = await readFile(join(home, 'config.toml'), 'utf8');
    expect(config).not.toContain(secret);
    await server.close();
    server = undefined;
    server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: home, logLevel: 'info' });
    base = `http://127.0.0.1:${server.port}`;
    const restored = await call<NotificationSettings>('/notifications/settings');
    expect(restored.data.channels['mine']?.label).toBe('My chat');
    expect(restored.data.credential_slots['bot_token']?.configured).toBe(true);
    expect(JSON.stringify(restored)).not.toContain(secret);
    expect((await call<{ value: string }>('/secrets:reveal', 'POST', { ref: { kind: 'notification_credential', slot_id: 'bot_token' } })).data.value).toBe(secret);
    expect((await call('/notifications/instances/bot', 'PUT', { instance: { ...instance, enabled: true }, slots })).code).toBe(0);
    expect((await call('/notifications/channels/mine', 'PUT', { ...channel, enabled: true })).code).toBe(0);
    const activated = await call<NotificationSettings>('/notifications/settings');
    expect(activated.data.credential_slots['bot_token']?.configured).toBe(true);
    expect(activated.data.channels['mine']?.enabled).toBe(true);
    expect(activated.data.provider_instances['bot']?.enabled).toBe(true);
    const queued = await call<{ delivery_id: string }>('/notifications/channels/mine:test', 'POST', {});
    expect(queued.data.delivery_id).toBeTruthy();
    expect((await call('/notifications/credentials/bot_token', 'PUT', { value: 'invalid-token' })).code).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    const deliveries = await call<readonly { delivery_id: string; result: { diagnostic_code?: string } | null }[]>('/notifications/deliveries');
    expect(deliveries.data.find((item) => item.delivery_id === queued.data.delivery_id)?.result?.diagnostic_code).toBe('dispatch_stale');
    expect(JSON.stringify(deliveries)).not.toMatch(/account_epoch|channel_revision|invalid-token/u);
    expect((await call<NotificationSettings>('/notifications/settings')).data.provider_instances['bot']?.health).toBe('unknown');
    const localCheck = await call<{ result: string; error_kind: string }>('/notifications/instances/bot:check', 'POST', {});
    expect(localCheck.data).toMatchObject({ result: 'failed', error_kind: 'auth' });
    expect((await call<NotificationSettings>('/notifications/settings')).data.provider_instances['bot']?.health).toBe('unauthorized');
    const registry = await call<readonly { id: string; status: string; can_receive: boolean }[]>('/notifications/providers');
    expect(registry.data.find((provider) => provider.id === 'telegram')).toMatchObject({ status: 'unverified', can_receive: false });
    expect(registry.data.find((provider) => provider.id === 'script')).toMatchObject({ status: 'dependency_missing' });
    await server.close();
    server = undefined;
    const files = await readdir(join(home, 'logs')).catch(() => []);
    for (const file of files.filter((name) => name.endsWith('.log'))) {
      expect(await readFile(join(home, 'logs', file), 'utf8')).not.toContain(secret);
    }
  });
});

describe('notification route failures', () => {
  it('reports invalid request fields separately from storage failures', async () => {
    const app = Fastify();
    registerNotificationRoutes(app, { getSettings: () => { throw Object.assign(new Error('disk is full'), { code: 'ENOSPC' }); } } as unknown as NotificationService);
    try {
      const bad = await app.inject({ method: 'PUT', url: '/notifications/settings', payload: {} });
      const invalid = bad.json() as Envelope<null> & { msg: string };
      expect(invalid.code).toBe(ErrorCode.VALIDATION_FAILED);
      expect(invalid.msg).toContain('enabled');
      const failed = await app.inject({ method: 'GET', url: '/notifications/settings' });
      const internal = failed.json() as Envelope<null> & { msg: string };
      expect(internal.code).toBe(ErrorCode.INTERNAL_ERROR);
      expect(internal.msg).toBe('ENOSPC: disk is full');
    } finally {
      await app.close();
    }
  });
});

describe('per-session notification policy', () => {
  let home: string;
  let server: RunningServer | undefined;
  afterEach(async () => {
    vi.useRealTimers();
    if (server) {
      await server.close();
      server = undefined;
    }
    if (home) await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });

  it('enforces off and urgent session metadata in NotificationService and reacts to live metadata changes', async () => {
    home = await mkdtemp(join(tmpdir(), 'kiki-session-notify-mode-'));
    const work = emitter<void>();
    const pendingChanged = emitter<void>();
    const metaChanged = emitter<{ readonly changed: readonly string[] }>();
    const noEvent = emitter<never>();
    let activity = { busy: false, mainTurnActive: false, pendingInteraction: 'none' as 'none' | 'question', lastTurnReason: 'completed' as const };
    let questions: { id: string }[] = [];
    let custom: Record<string, unknown> = { 'kiki.notifications': 'off' };
    const session = {
      id: 'patrol-1',
      accessor: {
        get: (key: unknown) => {
          if (key === IInstantiationService) return { onWillDispose: noEvent.on };
          if (key === ISessionActivityView) return { state: () => activity, onDidChange: work.on };
          if (key === ISessionContext) return { ephemeral: false };
          if (key === ISessionMetadata) {
            return {
              snapshot: () => ({ private: false, custom }),
              onDidChangeMetadata: metaChanged.on,
            };
          }
          if (key === ISessionInteractionService) {
            return { listPending: () => questions, onDidChangePending: pendingChanged.on, onDidResolve: noEvent.on };
          }
          throw new Error('unexpected_session_service');
        },
      },
    };
    const settings = {
      ...structuredClone(DEFAULT_NOTIFICATIONS_CONFIG),
      global: { ...DEFAULT_NOTIFICATIONS_CONFIG.global, enabled: true, min_work_ms: 0, work_stable_ms: 500, question_delay_ms: 500 },
      provider_instances: { hook: { provider_id: 'http', enabled: true, revision: 'v1', options: { endpoint: 'https://example.test/', format: 'json' } } },
      channels: { ops: { provider_instance_id: 'hook', enabled: true, revision: 'v1', target: {}, directions: ['send'] as ['send'], scenes: { work_complete: true, question_pending: true } } },
    };
    const core = {
      accessor: {
        get: (key: unknown) => {
          if (key === IConfigService) return { ready: Promise.resolve(), get: () => settings };
          if (key === ISessionManager) return { list: () => [session] };
          throw new Error('unexpected_app_service');
        },
      },
    } as unknown as Scope;
    const service = new NotificationService(core, home, () => false, () => { throw new Error('notification_error'); });
    try {
      await service.start();
      vi.useFakeTimers();

      activity = { busy: true, mainTurnActive: true, pendingInteraction: 'none', lastTurnReason: 'completed' };
      work.fire();
      activity = { busy: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'completed' };
      work.fire();
      questions = [{ id: 'q-off' }];
      pendingChanged.fire();
      await vi.advanceTimersByTimeAsync(1500);
      expect(service.listCompletions()).toEqual([]);
      expect(service.listDeliveries()).toEqual([]);

      questions = [];
      pendingChanged.fire();
      custom = { 'kiki.notifications': 'urgent' };
      metaChanged.fire({ changed: ['custom'] });
      activity = { busy: true, mainTurnActive: true, pendingInteraction: 'none', lastTurnReason: 'completed' };
      work.fire();
      activity = { busy: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'completed' };
      work.fire();
      await vi.advanceTimersByTimeAsync(1500);
      expect(service.listCompletions()).toEqual([]);
      expect(service.listDeliveries()).toEqual([]);

      questions = [{ id: 'q-urgent' }];
      pendingChanged.fire();
      await vi.advanceTimersByTimeAsync(1500);
      expect(service.listDeliveries()).toHaveLength(1);
      expect(service.listDeliveries()[0]?.channel_id).toBe('ops');

      questions = [];
      pendingChanged.fire();
      custom = {};
      metaChanged.fire({ changed: ['custom'] });
      activity = { busy: true, mainTurnActive: true, pendingInteraction: 'none', lastTurnReason: 'completed' };
      work.fire();
      activity = { busy: false, mainTurnActive: false, pendingInteraction: 'none', lastTurnReason: 'completed' };
      work.fire();
      await vi.advanceTimersByTimeAsync(1500);
      expect(service.listCompletions()).toHaveLength(1);

      custom = { 'kiki.notifications': 'off' };
      metaChanged.fire({ changed: ['custom'] });
      expect(service.listCompletions()).toEqual([]);
    } finally {
      vi.useRealTimers();
      await service.close();
    }
  });

  it('persists kiki.notifications on cold sessions, projects onto sidebar rows, and publishes SessionMetaUpdated', async () => {
    home = await mkdtemp(join(tmpdir(), 'kiki-session-notify-route-'));
    const workDir = await mkdtemp(join(tmpdir(), 'kiki-session-notify-cwd-'));
    server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: home, logLevel: 'info' });
    const base = `http://127.0.0.1:${server.port}`;
    const call = async <T>(path: string, method = 'GET', body?: unknown) => {
      const response = await authedFetch(server!, base, `/api${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      return await response.json() as Envelope<T>;
    };
    try {
      const created = await call<{ id: string; metadata: Record<string, unknown> }>('/sessions', 'POST', {
        title: 'Patrol Thread',
        metadata: { cwd: workDir, local_session: true, plugin_import_job: 'job-cold-1' },
      });
      const sessionId = created.data.id;
      const manager = server.core.accessor.get(ISessionManager);
      await manager.close(sessionId);
      expect(manager.get(sessionId)).toBeUndefined();

      const { IEventService } = await import('@kiki/agent-core-v2');
      const events: string[] = [];
      const sub = server.core.accessor.get(IEventService).subscribe((event) => {
        if (event.type === 'session.meta.updated') {
          const payload = (event as { readonly payload?: { readonly sessionId?: string } }).payload;
          if (typeof payload?.sessionId === 'string') events.push(payload.sessionId);
        }
      });
      try {
        const fetched = await call<{ id: string; metadata: Record<string, unknown> }>(`/sessions/${sessionId}`);
        expect(fetched.data.metadata).toMatchObject({ cwd: workDir, local_session: true, plugin_import_job: 'job-cold-1' });
        expect(manager.get(sessionId)).toBeUndefined();

        const muted = await call<{ id: string; metadata: Record<string, unknown> }>(
          `/sessions/${sessionId}/profile`,
          'POST',
          { metadata: { ...fetched.data.metadata, 'kiki.notifications': 'off' } },
        );
        expect(muted.code).toBe(0);
        expect(muted.data.metadata).toMatchObject({
          cwd: workDir,
          local_session: true,
          plugin_import_job: 'job-cold-1',
          'kiki.notifications': 'off',
        });
        expect(manager.get(sessionId)).toBeUndefined();
        expect(events).toContain(sessionId);

        const sidebar = await call<{ units: Array<{ kind: string; row?: { id: string; notifications?: string } }> }>('/sidebar/sessions');
        const unit = sidebar.data.units.find((entry) => entry.kind === 'session' && entry.row?.id === sessionId);
        expect(unit?.row?.notifications).toBe('off');

        const { 'kiki.notifications': _dropped, ...restoredMeta } = muted.data.metadata;
        const restored = await call<{ id: string; metadata: Record<string, unknown> }>(
          `/sessions/${sessionId}/profile`,
          'POST',
          { metadata: restoredMeta },
        );
        expect(restored.code).toBe(0);
        expect(restored.data.metadata['kiki.notifications']).toBeUndefined();
        expect(restored.data.metadata).toMatchObject({
          cwd: workDir,
          local_session: true,
          plugin_import_job: 'job-cold-1',
        });

        const sidebarAfter = await call<{ units: Array<{ kind: string; row?: { id: string; notifications?: string } }> }>('/sidebar/sessions');
        const unitAfter = sidebarAfter.data.units.find((entry) => entry.kind === 'session' && entry.row?.id === sessionId);
        expect(unitAfter?.row?.notifications).toBeUndefined();
      } finally {
        await sub.dispose();
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
