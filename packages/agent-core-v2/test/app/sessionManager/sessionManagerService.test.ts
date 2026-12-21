import { createControlledPromise } from '@antfu/utils';
import { describe, expect, it, vi } from 'vitest';

import { Emitter, Event } from '#/_base/event';
import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices } from '#/_base/di/test';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentTaskService } from '#/agent/task/task';
import { SubagentTask } from '#/agent/tools/agent/subagent-task';
import { ISessionManager } from '#/app/sessionManager/sessionManager';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { observeRestore, withRestorePriority, type RestoreProgress } from '#/session/agentLifecycle/restoreTiming';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionActivityView } from '#/session/sessionActivity/sessionActivity';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { IConfigService } from '#/app/config/config';
import { IFlagService } from '#/app/flag/flag';
import type { IAgentScopeHandle, ISessionScopeHandle } from '#/_base/di/scope';
import { ISessionIndex } from '#/app/sessionIndex/sessionIndex';
import { SessionManager } from '#/app/sessionManager/sessionManagerService';
import { Error2, ErrorCodes } from '#/errors';
import { Program } from '#/program/program';
import type { ProgramSessionControllerInput } from '#/program/programDependencies';
import { FakeRuntime } from '#/runtime/fakeRuntime';
import { RuntimeRegistry } from '#/runtime/runtimeRegistry';
import type {
  SessionArchivedEvent,
  SessionClosedEvent,
  SessionCreatedEvent,
  SessionWillCreateEvent,
} from '#/workspace/sessionLifecycle/sessionLifecycle';
import type { SessionLifecycleService } from '#/workspace/sessionLifecycle/sessionLifecycleService';
import type { WorkspaceInstance } from '#/workspace/workspaceInstance/workspaceInstance';
import { IWorkspaceInstanceManager } from '#/workspace/workspaceInstance/workspaceInstanceManager';
import { createTestAgent, sessionService, taskServices } from '../../harness';

function controller(sessionId = 'session-1'): {
  readonly service: SessionLifecycleService;
  readonly handle: ISessionScopeHandle;
  readonly dispose: ReturnType<typeof vi.fn>;
} {
  const handle = { id: sessionId } as unknown as ISessionScopeHandle;
  const dispose = vi.fn();
  const willCreate = new Emitter<SessionWillCreateEvent>();
  const didCreate = new Emitter<SessionCreatedEvent>();
  const didClose = new Emitter<SessionClosedEvent>();
  const service = {
    onWillCreateSession: willCreate.event,
    onDidCreateSession: didCreate.event,
    onWillCloseSession: Event.None,
    onDidCloseSession: didClose.event,
    onDidArchiveSession: Event.None,
    onDidForkSession: Event.None,
    onDidReadyPendingEphemeralSave: Event.None,
    create: async () => {
      didCreate.fire({ sessionId, handle, source: 'startup' });
      return handle;
    },
    get: (id: string) => id === sessionId ? handle : undefined,
    list: () => [handle],
    resume: async () => handle,
    close: async (sessionId: string) => { didClose.fire({ sessionId }); },
    unload: async (sessionId: string, canCommit?: () => boolean) => {
      if (canCommit?.() === false) return false;
      didClose.fire({ sessionId, reason: 'evict' });
      return true;
    },
    archive: async () => {},
    restore: async () => handle,
    delete: async () => {},
    fork: async () => handle,
    createChild: async () => handle,
    dispose,
  } as unknown as SessionLifecycleService;
  return { service, handle, dispose };
}

async function drainMicrotasks(ticks = 50): Promise<void> {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

describe('SessionManager', () => {
  it.each([false, true].flatMap(strict => ['bootstrap', 'documents', 'storage'].map(dependency => ({ strict, dependency }))))('uses restore slots when $dependency is unavailable (strict: $strict)', async ({ strict, dependency }) => {
    const didCreate = new Emitter<SessionCreatedEvent>();
    const entered: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const failure = new Error('Example restore failed');
    const fake = controller();
    const service = Object.assign(fake.service, {
      onDidCreateSession: didCreate.event,
      resume: async (id: string) => {
        entered.push(id);
        if (id === 'first') { await gate; throw failure; }
        const handle = { id } as ISessionScopeHandle;
        didCreate.fire({ sessionId: id, handle, source: 'resume' });
        return handle;
      },
    });
    const workspace = { id: 'workspace-1', program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service } } as unknown as WorkspaceInstance;
    const disposables = new DisposableStore();
    const readMetadata = vi.fn(async () => ({ agents: {} }));
    const wireSize = vi.fn(async () => undefined);
    const services = createServices(disposables, { strict, additionalServices: reg => {
      reg.definePartialInstance(IWorkspaceInstanceManager, { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace });
      reg.definePartialInstance(ISessionIndex, { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) as Awaited<ReturnType<ISessionIndex['get']>> });
      reg.definePartialInstance(IConfigService, { ready: Promise.resolve(), get: (() => ({ maxConcurrentRestores: 1 })) as IConfigService['get'] });
      reg.definePartialInstance(IFlagService, { enabled: () => false });
      if (dependency !== 'bootstrap') reg.definePartialInstance(IBootstrapService, { scope: name => name });
      if (dependency !== 'documents') reg.definePartialInstance(IAtomicDocumentStore, { get: readMetadata as IAtomicDocumentStore['get'] });
      if (dependency !== 'storage') reg.definePartialInstance(IFileSystemStorageService, { size: wireSize });
      reg.define(ISessionManager, SessionManager);
    } });
    const manager = services.get(ISessionManager);
    const attempts: Promise<unknown>[] = [];
    const progress: RestoreProgress[] = [];
    try {
      const first = manager.resume('first').catch(error => error);
      attempts.push(first);
      await drainMicrotasks();
      expect(entered).toEqual(['first']);
      const second = observeRestore(value => progress.push(value), () => manager.resume('second'));
      attempts.push(second);
      await drainMicrotasks();
      expect(entered).toEqual(['first']);
      expect(progress).toContainEqual(expect.objectContaining({ phase: 'restore_queue', queuePosition: 1 }));
      expect(readMetadata).not.toHaveBeenCalled();
      expect(wireSize).not.toHaveBeenCalled();
      release();
      await expect(first).resolves.toBe(failure);
      await expect(second).resolves.toMatchObject({ id: 'second' });
      expect(entered).toEqual(['first', 'second']);
    } finally {
      release();
      await Promise.allSettled(attempts);
      await disposables.dispose();
      didCreate.dispose();
    }
  });

  it.each(['deadline', 'hot-config', 'default-four', 'fresh-bypass'] as const)('does not let one stalled cold restore starve later sessions: %s', async (mode) => {
    vi.useFakeTimers();
    const changed = new Emitter<import('#/app/config/config').ConfigSectionChangedEvent>();
    const didCreate = new Emitter<SessionCreatedEvent>();
    let limit = mode === 'default-four' ? undefined : 1;
    const entered: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fake = controller();
    const service = Object.assign(fake.service, { onDidCreateSession: didCreate.event, resume: async (id: string) => {
      entered.push(id);
      if (id === 'stalled') await gate;
      const handle = { id } as ISessionScopeHandle;
      didCreate.fire({ sessionId: id, handle, source: 'resume' });
      return handle;
    } });
    const workspace = { id: 'workspace-1', program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service } } as unknown as WorkspaceInstance;
    const disposables = new DisposableStore();
    const services = createServices(disposables, { additionalServices: reg => {
      reg.definePartialInstance(IWorkspaceInstanceManager, { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace });
      reg.definePartialInstance(ISessionIndex, { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) as Awaited<ReturnType<ISessionIndex['get']>> });
      reg.definePartialInstance(IConfigService, { ready: Promise.resolve(), get: (() => limit === undefined ? {} : { maxConcurrentRestores: limit }) as IConfigService['get'], onDidSectionChange: changed.event });
      reg.definePartialInstance(IFlagService, { enabled: () => false });
      reg.definePartialInstance(IBootstrapService, { scope: name => name });
      reg.definePartialInstance(IAtomicDocumentStore, { get: (async (scope: string) => ({ agents: mode === 'fresh-bypass' && scope.endsWith('/empty-later') ? {} : { main: {} } })) as IAtomicDocumentStore['get'] });
      reg.definePartialInstance(IFileSystemStorageService, { size: async () => undefined });
      reg.define(ISessionManager, SessionManager);
    } });
    const manager = services.get(ISessionManager);
    let firstResult: unknown;
    const first = manager.resume('stalled').then(() => { firstResult = 'completed'; }, error => { firstResult = error; });
    try {
      await drainMicrotasks();
      expect(entered).toEqual(['stalled']);
      await vi.advanceTimersByTimeAsync(10_000);
      const progress: RestoreProgress[] = [];
      const second = observeRestore(value => progress.push(value), () => manager.resume('empty-later'));
      await drainMicrotasks();
      if (mode === 'default-four' || mode === 'fresh-bypass') {
        expect(entered).toEqual(['stalled', 'empty-later']);
        expect(progress.some(value => value.queuePosition !== undefined)).toBe(false);
      } else {
        expect(entered).toEqual(['stalled']);
        if (mode === 'hot-config') {
          limit = 4;
          changed.fire({ domain: 'sessionResidency', source: 'reload', value: { maxConcurrentRestores: 4 }, previousValue: { maxConcurrentRestores: 1 } });
          await drainMicrotasks();
        } else {
          await vi.advanceTimersByTimeAsync(50_000);
          expect(firstResult).toMatchObject({ code: ErrorCodes.SESSION_BUSY, details: { phase: 'session_resume' } });
        }
        expect(entered).toEqual(['stalled', 'empty-later']);
        expect(progress).toContainEqual(expect.objectContaining({ phase: 'restore_queue', queuePosition: 1 }));
      }
      await expect(second).resolves.toMatchObject({ id: 'empty-later' });
    } finally {
      release();
      await first;
      await disposables.dispose();
      changed.dispose();
      didCreate.dispose();
      vi.useRealTimers();
    }
  });

  it('reserves one restore slot for interactive callers and promotes queued background restores in place', async () => {
    const didCreate = new Emitter<SessionCreatedEvent>();
    const entered: string[] = [];
    const gates = new Map<string, () => void>();
    const fake = controller();
    const service = Object.assign(fake.service, { onDidCreateSession: didCreate.event, resume: async (id: string) => {
      entered.push(id);
      await new Promise<void>(resolve => { gates.set(id, resolve); });
      const handle = { id } as ISessionScopeHandle;
      didCreate.fire({ sessionId: id, handle, source: 'resume' });
      return handle;
    } });
    const workspace = { id: 'workspace-1', program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service } } as unknown as WorkspaceInstance;
    const disposables = new DisposableStore();
    const services = createServices(disposables, { additionalServices: reg => {
      reg.definePartialInstance(IWorkspaceInstanceManager, { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace });
      reg.definePartialInstance(ISessionIndex, { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) as Awaited<ReturnType<ISessionIndex['get']>> });
      reg.definePartialInstance(IConfigService, { ready: Promise.resolve(), get: (() => ({ maxConcurrentRestores: 2 })) as IConfigService['get'] });
      reg.definePartialInstance(IFlagService, { enabled: () => false });
      reg.definePartialInstance(IBootstrapService, { scope: name => name });
      reg.definePartialInstance(IAtomicDocumentStore, { get: (async () => ({ agents: { main: {} } })) as IAtomicDocumentStore['get'] });
      reg.definePartialInstance(IFileSystemStorageService, { size: async () => undefined });
      reg.define(ISessionManager, SessionManager);
    } });
    const manager = services.get(ISessionManager);
    const bg2Progress: RestoreProgress[] = [];
    const interactiveProgress: RestoreProgress[] = [];
    const bg1 = manager.resume('bg-1', { priority: 'background' });
    const bg2 = observeRestore(value => bg2Progress.push(value), () => manager.resume('bg-2', { priority: 'background' }));
    try {
      await drainMicrotasks();
      expect(entered).toEqual(['bg-1']);
      expect(bg2Progress).toContainEqual(expect.objectContaining({ phase: 'restore_queue', queuePosition: 1 }));

      const interactive = observeRestore(
        value => interactiveProgress.push(value),
        () => withRestorePriority('interactive', () => manager.resume('interactive-1')),
      );
      await drainMicrotasks();
      expect(entered).toEqual(['bg-1', 'interactive-1']);
      expect(interactiveProgress.some(value => value.queuePosition !== undefined)).toBe(false);

      gates.get('interactive-1')?.();
      await expect(interactive).resolves.toMatchObject({ id: 'interactive-1' });
      await drainMicrotasks();
      expect(entered).toEqual(['bg-1', 'interactive-1']);

      const promoted = manager.resume('bg-2', { priority: 'interactive' });
      expect(promoted).toBe(bg2);
      await drainMicrotasks();
      expect(entered).toEqual(['bg-1', 'interactive-1', 'bg-2']);

      gates.get('bg-1')?.();
      gates.get('bg-2')?.();
      await expect(Promise.all([bg1, bg2])).resolves.toHaveLength(2);
    } finally {
      for (const release of gates.values()) release();
      await Promise.allSettled([bg1, bg2]);
      await disposables.dispose();
      didCreate.dispose();
    }
  });

  it('queues interactive restores ahead of background restores when concurrency is 1 and updates queue positions', async () => {
    const didCreate = new Emitter<SessionCreatedEvent>();
    const entered: string[] = [];
    const gates = new Map<string, () => void>();
    const fake = controller();
    const service = Object.assign(fake.service, { onDidCreateSession: didCreate.event, resume: async (id: string) => {
      entered.push(id);
      await new Promise<void>(resolve => { gates.set(id, resolve); });
      const handle = { id } as ISessionScopeHandle;
      didCreate.fire({ sessionId: id, handle, source: 'resume' });
      return handle;
    } });
    const workspace = { id: 'workspace-1', program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service } } as unknown as WorkspaceInstance;
    const disposables = new DisposableStore();
    const services = createServices(disposables, { additionalServices: reg => {
      reg.definePartialInstance(IWorkspaceInstanceManager, { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace });
      reg.definePartialInstance(ISessionIndex, { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) as Awaited<ReturnType<ISessionIndex['get']>> });
      reg.definePartialInstance(IConfigService, { ready: Promise.resolve(), get: (() => ({ maxConcurrentRestores: 1 })) as IConfigService['get'] });
      reg.definePartialInstance(IFlagService, { enabled: () => false });
      reg.definePartialInstance(IBootstrapService, { scope: name => name });
      reg.definePartialInstance(IAtomicDocumentStore, { get: (async () => ({ agents: { main: {} } })) as IAtomicDocumentStore['get'] });
      reg.definePartialInstance(IFileSystemStorageService, { size: async () => undefined });
      reg.define(ISessionManager, SessionManager);
    } });
    const manager = services.get(ISessionManager);
    const bg2Positions: number[] = [];
    const bg3Positions: number[] = [];
    const interactivePositions: number[] = [];
    const active = manager.resume('bg-active', { priority: 'background' });
    const bg2 = observeRestore(v => { if (v.queuePosition !== undefined) bg2Positions.push(v.queuePosition); }, () => manager.resume('bg-2', { priority: 'background' }));
    const bg3 = observeRestore(v => { if (v.queuePosition !== undefined) bg3Positions.push(v.queuePosition); }, () => manager.resume('bg-3', { priority: 'background' }));
    try {
      await drainMicrotasks();
      expect(entered).toEqual(['bg-active']);
      expect(bg2Positions.at(-1)).toBe(1);
      expect(bg3Positions.at(-1)).toBe(2);

      const interactive = observeRestore(
        v => { if (v.queuePosition !== undefined) interactivePositions.push(v.queuePosition); },
        () => manager.resume('interactive-1', { priority: 'interactive' }),
      );
      await drainMicrotasks();
      expect(interactivePositions.at(-1)).toBe(1);
      expect(bg2Positions.at(-1)).toBe(2);
      expect(bg3Positions.at(-1)).toBe(3);

      const promotedBg3 = manager.resume('bg-3', { priority: 'interactive' });
      expect(promotedBg3).toBe(bg3);
      await drainMicrotasks();
      expect(interactivePositions.at(-1)).toBe(1);
      expect(bg3Positions.at(-1)).toBe(2);
      expect(bg2Positions.at(-1)).toBe(3);

      gates.get('bg-active')?.();
      await expect(active).resolves.toMatchObject({ id: 'bg-active' });
      await drainMicrotasks();
      expect(entered).toEqual(['bg-active', 'interactive-1']);

      gates.get('interactive-1')?.();
      await expect(interactive).resolves.toMatchObject({ id: 'interactive-1' });
      await drainMicrotasks();
      expect(entered).toEqual(['bg-active', 'interactive-1', 'bg-3']);

      gates.get('bg-3')?.();
      await expect(bg3).resolves.toMatchObject({ id: 'bg-3' });
      await drainMicrotasks();
      expect(entered).toEqual(['bg-active', 'interactive-1', 'bg-3', 'bg-2']);

      gates.get('bg-2')?.();
      await expect(bg2).resolves.toMatchObject({ id: 'bg-2' });
    } finally {
      for (const release of gates.values()) release();
      await Promise.allSettled([active, bg2, bg3]);
      await disposables.dispose();
      didCreate.dispose();
    }
  });

  it('bounds background restores to half of concurrency and queue capacity so concurrent foreground prompts never starve or hit SESSION_BUSY', async () => {
    const didCreate = new Emitter<SessionCreatedEvent>();
    const entered: string[] = [];
    const gates = new Map<string, () => void>();
    const fake = controller();
    const service = Object.assign(fake.service, { onDidCreateSession: didCreate.event, resume: async (id: string) => {
      entered.push(id);
      await new Promise<void>(resolve => { gates.set(id, resolve); });
      const handle = { id } as ISessionScopeHandle;
      didCreate.fire({ sessionId: id, handle, source: 'resume' });
      return handle;
    } });
    const workspace = { id: 'workspace-1', program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service } } as unknown as WorkspaceInstance;
    const disposables = new DisposableStore();
    const services = createServices(disposables, { additionalServices: reg => {
      reg.definePartialInstance(IWorkspaceInstanceManager, { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace });
      reg.definePartialInstance(ISessionIndex, { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) as Awaited<ReturnType<ISessionIndex['get']>> });
      reg.definePartialInstance(IConfigService, { ready: Promise.resolve(), get: (() => ({ maxConcurrentRestores: 8, maxQueuedRestores: 4 })) as IConfigService['get'] });
      reg.definePartialInstance(IFlagService, { enabled: () => false });
      reg.definePartialInstance(IBootstrapService, { scope: name => name });
      reg.definePartialInstance(IAtomicDocumentStore, { get: (async () => ({ agents: { main: {} } })) as IAtomicDocumentStore['get'] });
      reg.definePartialInstance(IFileSystemStorageService, { size: async () => undefined });
      reg.define(ISessionManager, SessionManager);
    } });
    const manager = services.get(ISessionManager);
    const bgPromises: Array<Promise<ISessionScopeHandle | undefined>> = [];
    const fgImmediatePromises: Array<Promise<ISessionScopeHandle | undefined>> = [];
    const fgQueuedPromises: Array<Promise<ISessionScopeHandle | undefined>> = [];
    const fgImmediateQueuedEvents: RestoreProgress[] = [];
    try {
      for (let i = 0; i < 12; i += 1) {
        const p = manager.resume(`bg-${i}`, { priority: 'background' });
        p.catch(() => undefined);
        bgPromises.push(p);
      }
      await drainMicrotasks();
      expect(entered).toEqual(['bg-0', 'bg-1', 'bg-2', 'bg-3']);
      const bgOverflow = await Promise.allSettled(bgPromises.slice(6));
      for (const settled of bgOverflow) {
        expect(settled.status).toBe('rejected');
        if (settled.status === 'rejected') expect(settled.reason).toMatchObject({ code: ErrorCodes.SESSION_BUSY });
      }

      for (let i = 0; i < 4; i += 1) {
        fgImmediatePromises.push(
          observeRestore(v => { if (v.queuePosition !== undefined) fgImmediateQueuedEvents.push(v); },
            () => manager.resume(`fg-now-${i}`, { priority: 'interactive' })),
        );
      }
      await drainMicrotasks();
      expect(entered).toEqual(['bg-0', 'bg-1', 'bg-2', 'bg-3', 'fg-now-0', 'fg-now-1', 'fg-now-2', 'fg-now-3']);
      expect(fgImmediateQueuedEvents).toEqual([]);

      for (let i = 0; i < 4; i += 1) {
        fgQueuedPromises.push(manager.resume(`fg-queued-${i}`, { priority: 'interactive' }));
      }
      await drainMicrotasks();
      const evictedBackground = await Promise.allSettled(bgPromises.slice(4, 6));
      for (const settled of evictedBackground) {
        expect(settled.status).toBe('rejected');
        if (settled.status === 'rejected') expect(settled.reason).toMatchObject({ code: ErrorCodes.SESSION_BUSY });
      }

      for (let i = 0; i < 4; i += 1) gates.get(`fg-now-${i}`)?.();
      await expect(Promise.all(fgImmediatePromises)).resolves.toHaveLength(4);
      await drainMicrotasks();
      expect(entered.slice(8)).toEqual(['fg-queued-0', 'fg-queued-1', 'fg-queued-2', 'fg-queued-3']);

      for (let i = 0; i < 4; i += 1) gates.get(`fg-queued-${i}`)?.();
      await expect(Promise.all(fgQueuedPromises)).resolves.toHaveLength(4);

      for (const release of gates.values()) release();
      await expect(Promise.all(bgPromises.slice(0, 4))).resolves.toHaveLength(4);
    } finally {
      for (const release of gates.values()) release();
      await Promise.allSettled([...bgPromises, ...fgImmediatePromises, ...fgQueuedPromises]);
      await disposables.dispose();
      didCreate.dispose();
    }
  });

  it.each(['explicit', 'promoted', 'disconnected', 'shutdown'] as const)('keeps one owned execution-control restoration beyond the prompt deadline: %s', async (mode) => {
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fake = controller();
    const restore = vi.fn(async () => { await gate; return fake.handle; });
    Object.assign(fake.service, { resume: restore });
    const workspace = { id: 'workspace-1', program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service } } as unknown as WorkspaceInstance;
    const disposables = new DisposableStore();
    const services = createServices(disposables, { additionalServices: reg => {
      reg.definePartialInstance(IWorkspaceInstanceManager, { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace });
      reg.definePartialInstance(ISessionIndex, { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) as Awaited<ReturnType<ISessionIndex['get']>> });
      reg.definePartialInstance(IConfigService, { ready: Promise.resolve(), get: (() => ({ maxConcurrentRestores: 1 })) as IConfigService['get'] });
      reg.definePartialInstance(IFlagService, { enabled: () => false });
      reg.define(ISessionManager, SessionManager);
    } });
    const manager = services.get(ISessionManager);
    let outcome: unknown;
    const first = manager.resume('session-1', mode === 'explicit' || mode === 'shutdown' ? { forExecutionControl: true } : undefined);
    void first.then(value => { outcome = value; }, error => { outcome = error; });
    try {
      await drainMicrotasks();
      expect(restore).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(30_000);
      if (mode === 'promoted') expect(manager.resume('session-1', { forExecutionControl: true })).toBe(first);
      if (mode === 'disconnected') {
        const waiter = new AbortController();
        const lease = manager.acquire!('session-1', 'execution-control', { forExecutionControl: true }, waiter.signal);
        waiter.abort(new Error('Disconnected waiter'));
        await expect(lease).rejects.toThrow('Disconnected waiter');
        expect(manager.residencyReport!().pinsByReason).toEqual({});
      }
      await vi.advanceTimersByTimeAsync(613_145);
      expect(outcome).toBeUndefined();
      expect(manager.resume('session-1', { forExecutionControl: true })).toBe(first);
      if (mode === 'shutdown') {
        let closed = false;
        const disposal = (manager as SessionManager).dispose().then(() => { closed = true; });
        await drainMicrotasks();
        expect(closed).toBe(false);
        release();
        await disposal;
        expect(outcome).toMatchObject({ name: 'AbortError' });
        expect(fake.dispose).toHaveBeenCalledTimes(1);
        return;
      }
      release();
      await expect(first).resolves.toBe(fake.handle);
      expect(restore).toHaveBeenCalledTimes(1);
      await expect(manager.whenResumeSettled('session-1')).resolves.toBeUndefined();
    } finally {
      release();
      await first.catch(() => {});
      await disposables.dispose();
      vi.useRealTimers();
    }
  });

  it('finishes the same promoted restore while unrelated idle-session unload remains stalled', async () => {
    const didCreate = new Emitter<SessionCreatedEvent>();
    const didClose = new Emitter<SessionClosedEvent>();
    let heapPressure = true;
    let unloading = false;
    let releaseUnload!: () => void;
    const unloadGate = new Promise<void>(resolve => { releaseUnload = resolve; });
    let releaseRestore!: () => void;
    const restoreGate = new Promise<void>(resolve => { releaseRestore = resolve; });
    const entered: string[] = [];
    const fake = controller('warm');
    const service = Object.assign(fake.service, {
      onDidCreateSession: didCreate.event,
      onDidCloseSession: didClose.event,
      create: async () => { didCreate.fire({ sessionId: 'warm', handle: fake.handle, source: 'startup' }); return fake.handle; },
      resume: async (sessionId: string) => {
        entered.push(sessionId);
        if (sessionId === 'cold-a') await restoreGate;
        const handle = { id: sessionId } as ISessionScopeHandle;
        didCreate.fire({ sessionId, handle, source: 'resume' });
        return handle;
      },
      unload: async (sessionId: string) => {
        unloading = true;
        await unloadGate;
        didClose.fire({ sessionId, reason: 'evict' });
        return true;
      },
    });
    const workspace = { id: 'workspace-1', program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service } } as unknown as WorkspaceInstance;
    const disposables = new DisposableStore();
    const services = createServices(disposables, { additionalServices: reg => {
      reg.definePartialInstance(IWorkspaceInstanceManager, { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace });
      reg.definePartialInstance(ISessionIndex, { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) as Awaited<ReturnType<ISessionIndex['get']>> });
      reg.definePartialInstance(IConfigService, { ready: Promise.resolve(), get: (() => ({ maxConcurrentRestores: 1, minIdleMs: 0, maxResidentHeapBytes: heapPressure ? 1 : 0 })) as IConfigService['get'] });
      reg.definePartialInstance(IFlagService, { enabled: () => true });
      reg.definePartialInstance(IBootstrapService, { scope: name => name });
      reg.definePartialInstance(IAtomicDocumentStore, { get: (async () => ({ agents: { main: {} } })) as IAtomicDocumentStore['get'] });
      reg.definePartialInstance(IFileSystemStorageService, { size: async () => undefined });
      reg.define(ISessionManager, SessionManager);
    } });
    const manager = services.get(ISessionManager);
    const progress: RestoreProgress[] = [];
    const attempts: Promise<unknown>[] = [];
    try {
      await manager.create({ workDir: '/workspace' });
      const first = observeRestore(value => progress.push(value), () => manager.resume('cold-a'));
      attempts.push(first);
      await drainMicrotasks();
      expect(unloading).toBe(true);
      expect(manager.resume('cold-a', { forExecutionControl: true })).toBe(first);
      releaseRestore();
      heapPressure = false;
      attempts.push(manager.resume('cold-b'));
      await Promise.all(attempts);
      expect(entered).toEqual(['cold-a', 'cold-b']);
      expect(progress.some(value => value.phase === 'restore_residency')).toBe(false);
      releaseUnload();
    } finally {
      releaseRestore();
      releaseUnload();
      await Promise.allSettled(attempts);
      await disposables.dispose();
      didCreate.dispose();
      didClose.dispose();
    }
  });

  it('serializes resume, close, and lifecycle critical sections per session', async () => {
    const didCreate = new Emitter<SessionCreatedEvent>();
    const didClose = new Emitter<SessionClosedEvent>();
    const handle = { id: 'session-1' } as unknown as ISessionScopeHandle;
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });
    const order: string[] = [];
    const service = {
      onWillCreateSession: Event.None,
      onDidCreateSession: didCreate.event,
      onWillCloseSession: Event.None,
      onDidCloseSession: didClose.event,
      onDidArchiveSession: Event.None,
      onDidForkSession: Event.None,
    onDidReadyPendingEphemeralSave: Event.None,
      create: async () => handle,
      get: () => undefined,
      list: () => [],
      resume: async () => {
        order.push('resume:start');
        await resumeGate;
        didCreate.fire({ sessionId: 'session-1', handle, source: 'startup' });
        order.push('resume:end');
        return handle;
      },
      close: async () => {
        order.push('close');
        didClose.fire({ sessionId: 'session-1' });
      },
      archive: async () => {},
      restore: async () => handle,
      delete: async () => {},
      fork: async () => handle,
      createChild: async () => handle,
      dispose: () => {},
    } as unknown as SessionLifecycleService;
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service },
    } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: () => workspace,
    } as unknown as IWorkspaceInstanceManager;
    const index = {
      get: async () => ({ workspaceId: 'workspace-1', cwd: '/workspace' }),
    } as unknown as ISessionIndex;
    const manager = new SessionManager(workspaces, index);

    const resumePromise = manager.resume('session-1');
    const section = manager.withLifecycleSerialization('session-1', async () => {
      order.push('section');
    });
    const closePromise = manager.close('session-1');
    await drainMicrotasks();
    expect(order).toEqual(['resume:start']);
    releaseResume();
    await Promise.all([resumePromise, section, closePromise]);
    expect(order).toEqual(['resume:start', 'resume:end', 'section', 'close']);
    await manager.dispose();
  });

  it('holds a resume started during a lifecycle critical section', async () => {
    const fake = controller();
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
    } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: () => workspace,
    } as unknown as IWorkspaceInstanceManager;
    const index = {
      get: async () => ({ workspaceId: 'workspace-1', cwd: '/workspace' }),
    } as unknown as ISessionIndex;
    const manager = new SessionManager(workspaces, index);

    let releaseSection!: () => void;
    const sectionGate = new Promise<void>((resolve) => {
      releaseSection = resolve;
    });
    const order: string[] = [];
    const section = manager.withLifecycleSerialization('session-1', async () => {
      order.push('section:start');
      await sectionGate;
      order.push('section:end');
    });
    const resumePromise = manager.resume('session-1').then((handle) => {
      order.push('resume');
      return handle;
    });
    await drainMicrotasks();
    expect(order).toEqual(['section:start']);
    releaseSection();
    await Promise.all([section, resumePromise]);
    expect(order).toEqual(['section:start', 'section:end', 'resume']);
    await manager.dispose();
  });

  it('serializes delete with the per-session lifecycle chain', async () => {
    const order: string[] = [];
    const fake = controller();
    (fake.service as unknown as { delete: () => Promise<void> }).delete = async () => {
      order.push('delete');
    };
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
    } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: () => workspace,
    } as unknown as IWorkspaceInstanceManager;
    const index = {
      get: async () => ({ workspaceId: 'workspace-1', cwd: '/workspace' }),
    } as unknown as ISessionIndex;
    const manager = new SessionManager(workspaces, index);

    let releaseSection!: () => void;
    const sectionGate = new Promise<void>((resolve) => {
      releaseSection = resolve;
    });
    const section = manager.withLifecycleSerialization('session-1', async () => {
      order.push('section:start');
      await sectionGate;
      order.push('section:end');
    });
    const deletePromise = manager.delete('session-1');
    await drainMicrotasks();
    expect(order).toEqual(['section:start']);
    releaseSection();
    await Promise.all([section, deletePromise]);
    expect(order).toEqual(['section:start', 'section:end', 'delete']);
    await manager.withLifecycleSerialization('session-1', (lifecycle) => lifecycle.delete());
    expect(order).toEqual(['section:start', 'section:end', 'delete', 'delete']);
    await manager.dispose();
  });

  it('fires onDidDeleteSession when the controller reports removal before failing', async () => {
    const fake = controller();
    (fake.service as unknown as {
      delete: (sessionId: string, onRemoved?: () => void) => Promise<void>;
    }).delete = async (_sessionId, onRemoved) => {
      onRemoved?.();
      throw new Error('index removal failed');
    };
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
    } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: () => workspace,
    } as unknown as IWorkspaceInstanceManager;
    const index = {
      get: async () => ({ workspaceId: 'workspace-1', cwd: '/workspace' }),
    } as unknown as ISessionIndex;
    const manager = new SessionManager(workspaces, index);
    const deleted: string[] = [];
    manager.onDidDeleteSession?.((event) => deleted.push(event.sessionId));

    await expect(manager.delete('session-1')).rejects.toThrow('index removal failed');

    expect(deleted).toEqual(['session-1']);
    await manager.dispose();
  });

  it('does not fire onDidDeleteSession when the controller fails before reporting removal', async () => {
    const fake = controller();
    (fake.service as unknown as {
      delete: (sessionId: string, onRemoved?: () => void) => Promise<void>;
    }).delete = async () => {
      throw new Error('session directory removal failed');
    };
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
    } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: () => workspace,
    } as unknown as IWorkspaceInstanceManager;
    const index = {
      get: async () => ({ workspaceId: 'workspace-1', cwd: '/workspace' }),
    } as unknown as ISessionIndex;
    const manager = new SessionManager(workspaces, index);
    const deleted: string[] = [];
    manager.onDidDeleteSession?.((event) => deleted.push(event.sessionId));

    await expect(manager.delete('session-1')).rejects.toThrow('session directory removal failed');

    expect(deleted).toEqual([]);
    await manager.dispose();
  });

  it('serializes fork of the source session with the lifecycle chain', async () => {
    const order: string[] = [];
    const fake = controller();
    (fake.service as unknown as { fork: () => Promise<unknown> }).fork = async () => {
      order.push('fork');
      return fake.handle;
    };
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
    } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: () => workspace,
    } as unknown as IWorkspaceInstanceManager;
    const index = {
      get: async () => ({ workspaceId: 'workspace-1', cwd: '/workspace' }),
    } as unknown as ISessionIndex;
    const manager = new SessionManager(workspaces, index);

    let releaseSection!: () => void;
    const sectionGate = new Promise<void>((resolve) => {
      releaseSection = resolve;
    });
    const section = manager.withLifecycleSerialization('session-1', async () => {
      order.push('section:start');
      await sectionGate;
      order.push('section:end');
    });
    const forkPromise = manager.fork({ sourceSessionId: 'session-1' } as never);
    await drainMicrotasks();
    expect(order).toEqual(['section:start']);
    releaseSection();
    await Promise.all([section, forkPromise]);
    expect(order).toEqual(['section:start', 'section:end', 'fork']);
    await manager.dispose();
  });

  it('serializes fork of an explicit target id with the lifecycle chain', async () => {
    const order: string[] = [];
    const fake = controller();
    (fake.service as unknown as { fork: () => Promise<unknown> }).fork = async () => {
      order.push('fork');
      return fake.handle;
    };
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
    } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: () => workspace,
    } as unknown as IWorkspaceInstanceManager;
    const index = {
      get: async () => ({ workspaceId: 'workspace-1', cwd: '/workspace' }),
    } as unknown as ISessionIndex;
    const manager = new SessionManager(workspaces, index);

    let releaseSection!: () => void;
    const sectionGate = new Promise<void>((resolve) => {
      releaseSection = resolve;
    });
    const section = manager.withLifecycleSerialization('session-2', async () => {
      order.push('section:start');
      await sectionGate;
      order.push('section:end');
    });
    const forkPromise = manager.fork({ sourceSessionId: 'session-1', newSessionId: 'session-2' } as never);
    await drainMicrotasks();
    expect(order).toEqual(['section:start']);
    releaseSection();
    await Promise.all([section, forkPromise]);
    expect(order).toEqual(['section:start', 'section:end', 'fork']);
    await manager.dispose();
  });

  it('serializes createChild of an explicit target id with the lifecycle chain', async () => {
    const order: string[] = [];
    const fake = controller();
    (fake.service as unknown as { createChild: () => Promise<unknown> }).createChild = async () => {
      order.push('createChild');
      return fake.handle;
    };
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
    } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: () => workspace,
    } as unknown as IWorkspaceInstanceManager;
    const index = {
      get: async () => ({ workspaceId: 'workspace-1', cwd: '/workspace' }),
    } as unknown as ISessionIndex;
    const manager = new SessionManager(workspaces, index);

    let releaseSection!: () => void;
    const sectionGate = new Promise<void>((resolve) => {
      releaseSection = resolve;
    });
    const section = manager.withLifecycleSerialization('session-2', async () => {
      order.push('section:start');
      await sectionGate;
      order.push('section:end');
    });
    const childPromise = manager.createChild({ sourceSessionId: 'session-1', newSessionId: 'session-2' } as never);
    await drainMicrotasks();
    expect(order).toEqual(['section:start']);
    releaseSection();
    await Promise.all([section, childPromise]);
    expect(order).toEqual(['section:start', 'section:end', 'createChild']);
    await manager.dispose();
  });

  it('serializes create with an explicit session id with the lifecycle chain', async () => {
    const order: string[] = [];
    const fake = controller();
    (fake.service as unknown as { create: () => Promise<unknown> }).create = async () => {
      order.push('create');
      return fake.handle;
    };
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
    } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: () => workspace,
    } as unknown as IWorkspaceInstanceManager;
    const index = {
      get: async () => ({ workspaceId: 'workspace-1', cwd: '/workspace' }),
    } as unknown as ISessionIndex;
    const manager = new SessionManager(workspaces, index);

    let releaseSection!: () => void;
    const sectionGate = new Promise<void>((resolve) => {
      releaseSection = resolve;
    });
    const section = manager.withLifecycleSerialization('session-1', async () => {
      order.push('section:start');
      await sectionGate;
      order.push('section:end');
    });
    const createPromise = manager.create({ sessionId: 'session-1', workDir: '/workspace' } as never);
    await drainMicrotasks();
    expect(order).toEqual(['section:start']);
    releaseSection();
    await Promise.all([section, createPromise]);
    expect(order).toEqual(['section:start', 'section:end', 'create']);
    await manager.dispose();
  });

  it('serializes archive with the per-session lifecycle chain', async () => {
    const order: string[] = [];
    const fake = controller();
    (fake.service as unknown as { archive: () => Promise<void> }).archive = async () => {
      order.push('archive');
    };
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
    } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: () => workspace,
    } as unknown as IWorkspaceInstanceManager;
    const index = {
      get: async () => ({ workspaceId: 'workspace-1', cwd: '/workspace' }),
    } as unknown as ISessionIndex;
    const disposables = new DisposableStore();
    const services = createServices(disposables, {
      additionalServices: (reg) => {
        reg.defineInstance(IWorkspaceInstanceManager, workspaces);
        reg.defineInstance(ISessionIndex, index);
        reg.definePartialInstance(IConfigService, { ready: Promise.resolve() });
        reg.definePartialInstance(IFlagService, { enabled: () => false });
        reg.define(ISessionManager, SessionManager);
      },
    });
    const manager = services.get(ISessionManager);
    try {
      await manager.create({ sessionId: 'session-1', workDir: '/workspace' });
      let releaseSection!: () => void;
      const sectionGate = new Promise<void>((resolve) => {
        releaseSection = resolve;
      });
      const section = manager.withLifecycleSerialization('session-1', async () => {
        order.push('section:start');
        await sectionGate;
        order.push('section:end');
      });
      const archivePromise = manager.archive('session-1');
      await drainMicrotasks();
      expect(order).toEqual(['section:start']);
      releaseSection();
      await Promise.all([section, archivePromise]);
      expect(order).toEqual(['section:start', 'section:end', 'archive']);
    } finally {
      await disposables.dispose();
    }
  });

  it('propagates a failed resume to the next settle until a fresh attempt supersedes', async () => {
    let fail = true;
    const fake = controller();
    (fake.service as unknown as { resume: () => Promise<unknown> }).resume = async () => {
      if (fail) throw new Error('boom');
      return fake.handle;
    };
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
    } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: () => workspace,
    } as unknown as IWorkspaceInstanceManager;
    const index = {
      get: async () => ({ workspaceId: 'workspace-1', cwd: '/workspace' }),
    } as unknown as ISessionIndex;
    const manager = new SessionManager(workspaces, index);

    await expect(manager.resume('session-1')).rejects.toThrow('boom');
    await expect(manager.whenResumeSettled('session-1')).rejects.toThrow('boom');

    fail = false;
    await manager.resume('session-1');
    await expect(manager.whenResumeSettled('session-1')).resolves.toBeUndefined();
    await manager.dispose();
  });

  it('owns one global live-session registry across workspace controllers', async () => {
    const fake = controller();
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
    } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: (workspaceId: string) => workspaceId === workspace.id ? workspace : undefined,
    } as unknown as IWorkspaceInstanceManager;
    const index = { get: async () => undefined } as unknown as ISessionIndex;
    const manager = new SessionManager(workspaces, index);
    const created = await manager.create({ workDir: '/workspace' });
    expect(created).toBe(fake.handle);
    expect(manager.get('session-1')).toBe(fake.handle);
    expect(manager.list()).toEqual([fake.handle]);
    await manager.close('session-1');
    expect(manager.get('session-1')).toBeUndefined();
    expect(manager.list()).toEqual([]);
    await manager.dispose();
  });

  it('closes every live session and retires its controller for a forced workspace close', async () => {
    const fake = controller();
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
    } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: () => workspace,
    } as unknown as IWorkspaceInstanceManager;
    const manager = new SessionManager(
      workspaces,
      { get: async () => undefined } as unknown as ISessionIndex,
    );

    await manager.create({ workDir: '/workspace' });
    await manager.closeWorkspace(workspace.id);

    expect(manager.get(fake.handle.id)).toBeUndefined();
    expect(fake.dispose).toHaveBeenCalledTimes(1);
    await manager.dispose();
    expect(fake.dispose).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent same-process resumes before the workspace controller resolves', async () => {
    const fake = controller('session-1');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const resume = vi.fn(async () => {
      await gate;
      return fake.handle;
    });
    (fake.service as unknown as { resume: typeof resume }).resume = resume;
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
    } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: () => workspace,
    } as unknown as IWorkspaceInstanceManager;
    const index = {
      get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }),
    } as unknown as ISessionIndex;
    const manager = new SessionManager(workspaces, index);

    const first = manager.resume('session-1');
    const second = manager.resume('session-1');
    expect(first).toBe(second);
    const controllers = Array.from({ length: 220 }, () => new AbortController());
    const cancelled = controllers.map(controller => manager.acquire('session-1', 'cancelled-view', undefined, controller.signal).catch(error => error));
    const retained = manager.acquire('session-1', 'active-view');
    for (const controller of controllers) controller.abort();
    await Promise.all(cancelled);
    expect(manager.residencyReport().pinnedSessions).toBe(1);
    expect(manager.residencyReport().pinsByReason).toEqual({ 'active-view': 1 });
    release();
    await expect(first).resolves.toBe(fake.handle);
    const lease = await retained;
    expect(lease?.handle).toBe(fake.handle);
    expect(resume).toHaveBeenCalledTimes(1);
    await lease?.dispose();
    expect(manager.residencyReport().pinnedSessions).toBe(0);
    expect(manager.residencyReport().pinsByReason).toEqual({});
    await manager.dispose();
  });

  it('counts eviction skips and unload refusals by reason', async () => {
    const fake = controller();
    let resident = true;
    vi.spyOn(fake.service, 'unload').mockImplementation(async (_id, _commit, refused) => {
      if (!resident) return true;
      refused?.('checkpoint_incomplete');
      return false;
    });
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
    } as unknown as WorkspaceInstance;
    const manager = new SessionManager(
      { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      { ready: Promise.resolve(), get: () => ({ idleTtlMs: 0, minIdleMs: 0, maxLiveSessions: 8, sweepIntervalMs: 300_000 }) } as never,
      { enabled: () => true } as never,
    );

    await manager.create({ workDir: '/workspace' });
    const lease = await manager.acquire('session-1', 'ws-subscription');
    await expect(manager.evictIfIdle('session-1')).resolves.toBe(false);
    await lease?.dispose();
    await expect(manager.evictIfIdle('session-1')).resolves.toBe(false);
    await expect(manager.evictIfIdle('unknown')).resolves.toBe(false);
    resident = false;
    await expect(manager.evictIfIdle('session-1')).resolves.toBe(true);

    expect(manager.residencyReport()).toMatchObject({
      evictionAttempts: 2,
      evictionSuccesses: 1,
      evictionSkips: { pinned: 1, not_live: 1 },
      unloadRefusals: { checkpoint_incomplete: 1 },
      pinsByReason: {},
    });
    await manager.dispose();
  });

  it('uses the replacement Program generation for new sessions while retaining live owners', async () => {
    const first = controller('session-1');
    const second = controller('session-2');
    let generation = 'generation-1';
    const workspace = {
      id: 'workspace-1',
      program: {
        get sessionControllerGeneration() { return generation; },
        createSessionController: () => generation === 'generation-1' ? first.service : second.service,
      },
    } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: () => workspace,
    } as unknown as IWorkspaceInstanceManager;
    const manager = new SessionManager(
      workspaces,
      { get: async () => undefined } as unknown as ISessionIndex,
    );

    expect(await manager.create({ workDir: '/workspace' })).toBe(first.handle);
    generation = 'generation-2';
    expect(await manager.create({ workDir: '/workspace' })).toBe(second.handle);
    expect(manager.list()).toEqual([first.handle, second.handle]);

    await manager.close('session-1');
    expect(manager.get('session-1')).toBeUndefined();
    expect(manager.get('session-2')).toBe(second.handle);
    await manager.dispose();
  });

  it('retires a superseded controller that never came to own a session', async () => {
    const first = controller('session-1');
    const second = controller('session-2');
    (first.service as { create: unknown }).create = async () => {
      throw new Error('boom');
    };
    const disposeFirst = vi.fn();
    (first.service as { dispose: unknown }).dispose = disposeFirst;
    let generation = 'generation-1';
    const workspace = {
      id: 'workspace-1',
      program: {
        get sessionControllerGeneration() { return generation; },
        createSessionController: () => generation === 'generation-1' ? first.service : second.service,
      },
    } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: () => workspace,
    } as unknown as IWorkspaceInstanceManager;
    const manager = new SessionManager(
      workspaces,
      { get: async () => undefined } as unknown as ISessionIndex,
    );

    await expect(manager.create({ workDir: '/workspace' })).rejects.toThrow('boom');
    expect(disposeFirst).not.toHaveBeenCalled();
    generation = 'generation-2';
    expect(await manager.create({ workDir: '/workspace' })).toBe(second.handle);
    expect(disposeFirst).toHaveBeenCalledTimes(1);
    expect(manager.get('session-2')).toBe(second.handle);
    await manager.dispose();
    expect(disposeFirst).toHaveBeenCalledTimes(1);
  });

  it('propagates an external-delegation fork guard without polluting live state', async () => {
    const fake = controller('source-session');
    const fork = vi.fn(async () => {
      throw new Error2(
        ErrorCodes.SESSION_FORK_EXTERNAL_DELEGATION,
        'A Session with an external delegation root cannot be forked.',
      );
    });
    (fake.service as unknown as { fork: typeof fork }).fork = fork;
    const workspace = {
      id: 'workspace-1',
      program: {
        sessionControllerGeneration: 'generation-1',
        createSessionController: () => fake.service,
      },
    } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: (workspaceId: string) => workspaceId === workspace.id ? workspace : undefined,
    } as unknown as IWorkspaceInstanceManager;
    const index = {
      get: async (sessionId: string) => sessionId === 'source-session'
        ? { workspaceId: workspace.id, cwd: '/workspace' }
        : undefined,
    } as unknown as ISessionIndex;
    const manager = new SessionManager(workspaces, index);
    const didCreate = vi.fn();
    const didFork = vi.fn();
    const createSubscription = manager.onDidCreateSession(didCreate);
    const forkSubscription = manager.onDidForkSession(didFork);

    await expect(manager.fork({
      sourceSessionId: 'source-session',
      newSessionId: 'target-session',
    })).rejects.toMatchObject({ code: ErrorCodes.SESSION_FORK_EXTERNAL_DELEGATION });

    expect(fork).toHaveBeenCalledTimes(1);
    expect(manager.get('source-session')).toBeUndefined();
    expect(manager.get('target-session')).toBeUndefined();
    expect(manager.list()).toEqual([]);
    expect(didCreate).not.toHaveBeenCalled();
    expect(didFork).not.toHaveBeenCalled();

    createSubscription.dispose();
    forkSubscription.dispose();
    await manager.dispose();
  });

  it('evicts an eligible idle session through the unload path', async () => {
    const fake = controller();
    const unload = vi.spyOn(fake.service, 'unload');
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
    } as unknown as WorkspaceInstance;
    const manager = new SessionManager(
      {
        acquire: async () => ({ instance: workspace, dispose: () => {} }),
        get: () => workspace,
      } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({ idleTtlMs: 0, minIdleMs: 0, maxLiveSessions: 8, sweepIntervalMs: 300_000 }),
      } as never,
      { enabled: () => true } as never,
    );

    await manager.create({ workDir: '/workspace' });
    await expect(manager.evictIfIdle('session-1')).resolves.toBe(true);

    expect(unload).toHaveBeenCalledTimes(1);
    expect(manager.get('session-1')).toBeUndefined();
    expect(manager.residencyReport()).toMatchObject({
      liveSessions: 0,
      evictionAttempts: 1,
      evictionSuccesses: 1,
      evictionFailures: 0,
    });
    await manager.dispose();
  });

  it.each([false, true])('waits for committed eviction and recovers after a post-commit failure: %s', async (failAfterCommit) => {
    const fake = controller();
    let releaseDrain!: () => void;
    const drain = new Promise<void>(resolve => { releaseDrain = resolve; });
    const unloadOriginal = fake.service.unload!.bind(fake.service);
    const events: string[] = [];
    vi.spyOn(fake.service, 'unload').mockImplementation(async (id, commit) => {
      if (commit?.() === false) return false;
      events.push('drain-start');
      await drain;
      events.push('drain-end');
      if (failAfterCommit) throw new Error('final flush failed');
      return unloadOriginal(id);
    });
    const closeOriginal = fake.service.close.bind(fake.service);
    vi.spyOn(fake.service, 'close').mockImplementation(async (id) => {
      events.push('close-recovery');
      await closeOriginal(id);
    });
    const resume = vi.spyOn(fake.service, 'resume').mockImplementation(async () => {
      events.push('restore');
      return fake.service.create({ sessionId: fake.handle.id, workDir: '/workspace' });
    });
    const workspace = { id: 'workspace-1', program: {
      sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service,
    } } as unknown as WorkspaceInstance;
    const disposables = new DisposableStore();
    const services = createServices(disposables, { strict: true, additionalServices: reg => {
      reg.definePartialInstance(IWorkspaceInstanceManager, { acquire: async () => ({ instance: workspace, dispose() {} }), get: () => workspace });
      reg.definePartialInstance(ISessionIndex, { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) as Awaited<ReturnType<ISessionIndex['get']>> });
      reg.definePartialInstance(IConfigService, { ready: Promise.resolve(), get: (() => ({ idleTtlMs: 0, minIdleMs: 0, maxLiveSessions: 8, sweepIntervalMs: 300_000 })) as IConfigService['get'] });
      reg.definePartialInstance(IFlagService, { enabled: () => true });
      reg.define(ISessionManager, SessionManager);
    } });
    const manager = services.get(ISessionManager);
    try {
      await manager.create({ workDir: '/workspace' });
      const eviction = manager.evictIfIdle!('session-1');
      await drainMicrotasks();
      expect(events).toEqual(['drain-start']);
      expect(manager.get('session-1')).toBeUndefined();
      const waiting = manager.acquire!('session-1', 'late-acquire');
      await drainMicrotasks();
      expect(resume).not.toHaveBeenCalled();
      expect(manager.residencyReport!().pinsByReason).toEqual({});
      const settled = waiting.then(lease => ({ lease }), error => ({ error }));
      releaseDrain();
      let lease;
      if (failAfterCommit) {
        await expect(eviction).rejects.toThrow('final flush failed');
        expect(await settled).toMatchObject({ error: { message: 'final flush failed' } });
        lease = await manager.acquire!('session-1', 'recovery-acquire');
        expect(events).toEqual(['drain-start', 'drain-end', 'close-recovery', 'restore']);
      } else {
        await expect(eviction).resolves.toBe(true);
        lease = await waiting;
        expect(events).toEqual(['drain-start', 'drain-end', 'restore']);
      }
      expect(lease?.handle).toBe(fake.handle);
      await lease?.dispose();
    } finally {
      releaseDrain();
      await disposables.dispose();
    }
  });

  it('ages an idle session out even while read-only lookups keep reaching it', async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ['Date'] });
    try {
      const fake = controller();
      const workspace = {
        id: 'workspace-1',
        program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
      } as unknown as WorkspaceInstance;
      const manager = new SessionManager(
        {
          acquire: async () => ({ instance: workspace, dispose: () => {} }),
          get: () => workspace,
        } as unknown as IWorkspaceInstanceManager,
        { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
        {
          ready: Promise.resolve(),
          get: () => ({ idleTtlMs: 60_000, minIdleMs: 10_000, maxLiveSessions: 8, sweepIntervalMs: 300_000 }),
        } as never,
        { enabled: () => true } as never,
      );
      await manager.create({ workDir: '/workspace' });
      for (let second = 0; second < 70; second += 1) {
        vi.setSystemTime(1_000_000 + second * 1000);
        expect(manager.get('session-1')).toBeDefined();
      }
      await expect(manager.evictIfIdle('session-1')).resolves.toBe(true);
      expect(manager.get('session-1')).toBeUndefined();
      await manager.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['acquire', 'acquireLive'] as const)('keeps a session pinned by %s until its lease is released', async (acquire) => {
    const fake = controller();
    const unload = vi.spyOn(fake.service, 'unload');
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
    } as unknown as WorkspaceInstance;
    const manager = new SessionManager(
      {
        acquire: async () => ({ instance: workspace, dispose: () => {} }),
        get: () => workspace,
      } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({ idleTtlMs: 0, minIdleMs: 0, maxLiveSessions: 8, sweepIntervalMs: 300_000 }),
      } as never,
      { enabled: () => true } as never,
    );

    await manager.create({ workDir: '/workspace' });
    const lease = await manager[acquire]('session-1', 'test');
    await expect(manager.evictIfIdle('session-1')).resolves.toBe(false);
    expect(unload).not.toHaveBeenCalled();
    expect(manager.residencyReport().pinnedSessions).toBe(1);

    await lease?.dispose();
    await expect(manager.evictIfIdle('session-1')).resolves.toBe(true);
    await manager.dispose();
  });

  it('keeps idle sessions when a third resume is inside maxLiveSessions and under the heap budget', async () => {
    const didCreate = new Emitter<SessionCreatedEvent>();
    const didClose = new Emitter<SessionClosedEvent>();
    const unloaded: string[] = [];
    let next = 0;
    const service = {
      onWillCreateSession: Event.None,
      onDidCreateSession: didCreate.event,
      onWillCloseSession: Event.None,
      onDidCloseSession: didClose.event,
      onDidArchiveSession: Event.None,
      onDidForkSession: Event.None,
    onDidReadyPendingEphemeralSave: Event.None,
      create: async () => {
        next += 1;
        const sessionId = `session-${next}`;
        const handle = { id: sessionId } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId, handle, source: 'startup' });
        return handle;
      },
      resume: async (sessionId: string) => {
        const handle = { id: sessionId } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId, handle, source: 'startup' });
        return handle;
      },
      unload: async (sessionId: string, canCommit?: () => boolean) => {
        if (canCommit?.() === false) return false;
        unloaded.push(sessionId);
        didClose.fire({ sessionId, reason: 'evict' });
        return true;
      },
      get: () => undefined,
      list: () => [],
      close: async () => {},
      archive: async () => {},
      restore: async () => undefined,
      delete: async () => {},
      fork: async () => undefined,
      createChild: async () => undefined,
      dispose: () => {},
    } as unknown as SessionLifecycleService;
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service },
    } as unknown as WorkspaceInstance;
    const manager = new SessionManager(
      {
        acquire: async () => ({ instance: workspace, dispose: () => {} }),
        get: () => workspace,
      } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({ idleTtlMs: 600_000, minIdleMs: 60_000, maxLiveSessions: 8, maxResidentHeapBytes: Number.MAX_SAFE_INTEGER }),
      } as never,
      { enabled: () => true } as never,
    );

    await manager.create({ workDir: '/workspace' });
    await manager.create({ workDir: '/workspace' });
    await manager.resume('old-session');

    expect(unloaded).toEqual([]);
    expect(manager.get('session-1')).toBeDefined();
    expect(manager.get('session-2')).toBeDefined();
    expect(manager.get('old-session')).toBeDefined();
    expect(manager.residencyReport().liveSessions).toBe(3);
    await manager.dispose();
  });

  it('evicts oldest idle sessions past maxLiveSessions even before minIdleMs once aged candidates are exhausted, while keeping pinned/active sessions', async () => {
    const didCreate = new Emitter<SessionCreatedEvent>();
    const didClose = new Emitter<SessionClosedEvent>();
    const unloaded: string[] = [];
    let next = 0;
    const service = {
      onWillCreateSession: Event.None,
      onDidCreateSession: didCreate.event,
      onWillCloseSession: Event.None,
      onDidCloseSession: didClose.event,
      onDidArchiveSession: Event.None,
      onDidForkSession: Event.None,
    onDidReadyPendingEphemeralSave: Event.None,
      create: async () => {
        next += 1;
        const sessionId = `session-${next}`;
        const handle = { id: sessionId } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId, handle, source: 'startup' });
        return handle;
      },
      resume: async (sessionId: string) => {
        const handle = { id: sessionId } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId, handle, source: 'startup' });
        return handle;
      },
      unload: async (sessionId: string, canCommit?: () => boolean) => {
        if (canCommit?.() === false) return false;
        unloaded.push(sessionId);
        didClose.fire({ sessionId, reason: 'evict' });
        return true;
      },
      dispose: () => {},
    } as unknown as SessionLifecycleService;
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service },
    } as unknown as WorkspaceInstance;
    const burst = new SessionManager(
      {
        acquire: async () => ({ instance: workspace, dispose: () => {} }),
        get: () => workspace,
      } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({ idleTtlMs: 600_000, minIdleMs: 60_000, maxLiveSessions: 2, maxResidentHeapBytes: 0 }),
      } as never,
      { enabled: () => true } as never,
    );
    await burst.create({ workDir: '/workspace' });
    const pinnedLease = await burst.acquireLive('session-1', 'active-work');
    expect(pinnedLease).toBeDefined();
    await burst.create({ workDir: '/workspace' });
    await burst.create({ workDir: '/workspace' });
    expect(unloaded).toEqual(['session-2']);
    expect(burst.get('session-1')).toBeDefined();
    expect(burst.get('session-3')).toBeDefined();
    expect(burst.residencyReport().liveSessions).toBe(2);
    await pinnedLease?.dispose();
    await burst.dispose();

    unloaded.length = 0;
    next = 0;
    const aged = new SessionManager(
      {
        acquire: async () => ({ instance: workspace, dispose: () => {} }),
        get: () => workspace,
      } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({ idleTtlMs: 600_000, minIdleMs: 0, maxLiveSessions: 1, maxResidentHeapBytes: 0 }),
      } as never,
      { enabled: () => true } as never,
    );
    await aged.create({ workDir: '/workspace' });
    await aged.create({ workDir: '/workspace' });
    await aged.resume('next');
    expect(unloaded).toEqual(['session-1', 'session-2']);
    expect(aged.get('next')).toBeDefined();
    expect(aged.residencyReport().liveSessions).toBe(1);
    await aged.dispose();
  });

  it('reclaims only one idle session per admission under sustained heap pressure and keeps pinned sessions', async () => {
    const didCreate = new Emitter<SessionCreatedEvent>();
    const didClose = new Emitter<SessionClosedEvent>();
    const unloaded: string[] = [];
    const service = {
      onWillCreateSession: Event.None,
      onDidCreateSession: didCreate.event,
      onWillCloseSession: Event.None,
      onDidCloseSession: didClose.event,
      onDidArchiveSession: Event.None,
      onDidForkSession: Event.None,
    onDidReadyPendingEphemeralSave: Event.None,
      create: async ({ sessionId = 'warm' }: { sessionId?: string }) => {
        const handle = { id: sessionId } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId, handle, source: 'startup' });
        return handle;
      },
      resume: async (sessionId: string) => {
        const handle = { id: sessionId } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId, handle, source: 'startup' });
        return handle;
      },
      unload: async (sessionId: string, canCommit?: () => boolean) => {
        if (canCommit?.() === false) return false;
        unloaded.push(sessionId);
        didClose.fire({ sessionId, reason: 'evict' });
        return true;
      },
      dispose: () => {},
    } as unknown as SessionLifecycleService;
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service },
    } as unknown as WorkspaceInstance;
    const manager = new SessionManager(
      {
        acquire: async () => ({ instance: workspace, dispose: () => {} }),
        get: () => workspace,
      } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({ idleTtlMs: 600_000, minIdleMs: 0, maxLiveSessions: 8, maxResidentHeapBytes: 1 }),
      } as never,
      { enabled: () => true } as never,
    );

    await manager.create({ workDir: '/workspace' });
    const pin = await manager.acquire('warm', 'open');
    await manager.resume('old-session');
    expect(unloaded).toEqual([]);
    expect(manager.get('warm')).toBeDefined();
    await pin?.dispose();
    expect(manager.get('old-session')).toBeDefined();
    await manager.create({ workDir: '/workspace', sessionId: 'older-session' });
    expect(unloaded).toEqual(['warm']);
    expect(manager.get('old-session')).toBeDefined();
    expect(manager.get('warm')).toBeUndefined();
    expect(manager.get('older-session')).toBeDefined();
    await manager.dispose();
  });

  it('finishes two cold resumes together when four restores may run', async () => {
    const didCreate = new Emitter<SessionCreatedEvent>();
    const didClose = new Emitter<SessionClosedEvent>();
    const unloaded: string[] = [];
    let entered = 0;
    let releaseBoth!: () => void;
    const bothEntered = new Promise<void>((resolve) => { releaseBoth = resolve; });
    const service = {
      onWillCreateSession: Event.None,
      onDidCreateSession: didCreate.event,
      onWillCloseSession: Event.None,
      onDidCloseSession: didClose.event,
      onDidArchiveSession: Event.None,
      onDidForkSession: Event.None,
    onDidReadyPendingEphemeralSave: Event.None,
      create: async () => {
        const handle = { id: 'warm' } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId: 'warm', handle, source: 'startup' });
        return handle;
      },
      resume: async (sessionId: string) => {
        entered += 1;
        if (entered === 2) releaseBoth();
        await bothEntered;
        const handle = { id: sessionId } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId, handle, source: 'startup' });
        return handle;
      },
      unload: async (sessionId: string, canCommit?: () => boolean) => {
        if (canCommit?.() === false) return false;
        unloaded.push(sessionId);
        didClose.fire({ sessionId, reason: 'evict' });
        return true;
      },
      dispose: () => {},
    } as unknown as SessionLifecycleService;
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service },
    } as unknown as WorkspaceInstance;
    const manager = new SessionManager(
      {
        acquire: async () => ({ instance: workspace, dispose: () => {} }),
        get: () => workspace,
      } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({
          idleTtlMs: 600_000, minIdleMs: 0, maxLiveSessions: 8,
          maxConcurrentRestores: 4, maxResidentHeapBytes: 1,
        }),
      } as never,
      { enabled: () => true } as never,
    );
    await manager.create({ workDir: '/workspace' });
    const finished = Promise.all([manager.resume('cold-a'), manager.resume('cold-b')]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('concurrent resumes did not finish')), 1_000);
    });
    await expect(Promise.race([finished, timeout])).resolves.toHaveLength(2);
    clearTimeout(timer);
    expect(unloaded).toEqual(['warm']);
    expect(unloaded).not.toContain('cold-a');
    expect(unloaded).not.toContain('cold-b');
    expect(manager.get('cold-a')).toBeDefined();
    expect(manager.get('cold-b')).toBeDefined();
    await manager.dispose();
  });

  it('keeps an unpinned session active against idle eviction and resume touches while detached subagents run and drain', async () => {
    const created = new Emitter<IAgentScopeHandle>();
    const handles = new Map<string, IAgentScopeHandle>();
    const agent = createTestAgent(
      taskServices(),
      sessionService(IAgentLifecycleService, {
        _serviceBrand: undefined,
        onWillCreate: Event.None as Event<IAgentScopeHandle>,
        onDidCreate: created.event,
        onDidDispose: Event.None as Event<string>,
        get: (id: string) => handles.get(id),
        list: () => [...handles.values()],
        create: async () => { throw new Error('unused'); },
        commitCreate: () => {},
        discard: async () => {},
        fork: async () => { throw new Error('unused'); },
        broadcastPermissionMode: () => {},
        countPendingBackgroundTasks: () => agent.get(IAgentTaskService).list(true).length,
        drainBackgroundTasks: async () => {},
        remove: async () => {},
      }),
    );
    const mainHandle: IAgentScopeHandle = {
      kind: 'agent',
      id: 'main',
      accessor: { get: (id) => agent.get(id) },
      dispose: () => {},
    };
    await agent.get(ISessionMetadata).read();
    handles.set('main', mainHandle);
    created.fire(mainHandle);
    const fake = controller();
    (fake.handle as { accessor: ISessionScopeHandle['accessor'] }).accessor = {
      get: (id) => agent.get(id),
    };
    const unload = vi.spyOn(fake.service, 'unload');
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => fake.service },
    } as unknown as WorkspaceInstance;
    const manager = new SessionManager(
      {
        acquire: async () => ({ instance: workspace, dispose: () => {} }),
        get: () => workspace,
      } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({ idleTtlMs: 0, minIdleMs: 0, maxLiveSessions: 8, sweepIntervalMs: 300_000 }),
      } as never,
      { enabled: () => true } as never,
    );
    const completion = createControlledPromise<{ result: string }>();
    try {
      await manager.create({ workDir: '/workspace' });
      expect(agent.get(ISessionActivityView).state().busy).toBe(false);
      expect(manager.residencyReport().idleSessions).toBe(1);

      const taskId = agent.get(IAgentTaskService).registerTask(
        new SubagentTask(
          { agentId: 'agent-bg', profileName: 'worker', completion },
          'detached background subagent',
          new AbortController(),
        ),
        { detached: true },
      );
      expect(agent.get(ISessionActivityView).state().busy).toBe(true);
      expect(manager.residencyReport().idleSessions).toBe(0);

      await manager.resume('session-1');
      expect(manager.residencyReport().idleSessions).toBe(0);
      await expect(manager.evictIfIdle('session-1', { ignoreIdleTtl: true })).resolves.toBe(false);
      expect(unload).not.toHaveBeenCalled();
      expect(manager.residencyReport().evictionSkips).toEqual({ active: 1 });

      agent.mockNextResponse({ type: 'text', text: 'acknowledged detached subagent' });
      const turnEnd = agent.untilTurnEnd();
      completion.resolve({ result: 'detached subagent completed' });
      await agent.get(IAgentTaskService).wait(taskId);
      await turnEnd;
      await agent.get(IAgentLoopService).settled();
      await vi.waitFor(() => {
        expect(agent.get(ISessionActivityView).state().busy).toBe(false);
      });
      expect(manager.residencyReport().idleSessions).toBe(1);
      await expect(manager.evictIfIdle('session-1', { ignoreIdleTtl: true })).resolves.toBe(true);
      expect(unload).toHaveBeenCalledTimes(1);
    } finally {
      completion.resolve({ result: 'cleanup' });
      created.dispose();
      handles.clear();
      await manager.dispose();
      await agent.dispose();
    }
  });
});

describe('SessionManager controller retirement', () => {
  function runtime(generation: string): FakeRuntime {
    return Object.assign(
      new FakeRuntime(
        { workspaceId: 'workspace', runtimeId: 'local', generation },
        { capabilities: ['fs', 'process', 'watch'] },
      ),
      { fs: {}, process: {}, watch: {} },
    ) as FakeRuntime;
  }

  function liveProgram(drainTimeoutMs: number): {
    readonly registry: RuntimeRegistry;
    readonly program: Program;
    readonly controllers: { readonly service: SessionLifecycleService; readonly dispose: ReturnType<typeof vi.fn> }[];
  } {
    const registry = new RuntimeRegistry('workspace', drainTimeoutMs);
    const controllers: { readonly service: SessionLifecycleService; readonly dispose: ReturnType<typeof vi.fn> }[] = [];
    let nextSession = 0;
    const program = new Program(
      'workspace',
      registry,
      {
        _serviceBrand: undefined,
        workspaceId: 'workspace',
        cwd: '/workspace',
        source: 'local',
        meta: {
          id: 'workspace',
          name: 'workspace',
          root: '/workspace',
          createdAt: 0,
          lastOpenedAt: 0,
        },
        persistenceScope: 'sessions/workspace',
      },
      {
        agentProfiles: { entries: () => [] },
        createSessionController: (input: ProgramSessionControllerInput) => {
          const didCreate = new Emitter<SessionCreatedEvent>();
          const didClose = new Emitter<SessionClosedEvent>();
          const didArchive = new Emitter<SessionArchivedEvent>();
          const live = new Map<string, ISessionScopeHandle>();
          const dispose = vi.fn(() => {
            input.onDispose();
            didCreate.dispose();
            didClose.dispose();
            didArchive.dispose();
          });
          const service = {
            onWillCreateSession: Event.None,
            onDidCreateSession: didCreate.event,
            onWillCloseSession: Event.None,
            onDidCloseSession: didClose.event,
            onDidArchiveSession: didArchive.event,
            onDidForkSession: Event.None,
    onDidReadyPendingEphemeralSave: Event.None,
            create: async () => {
              nextSession += 1;
              const sessionId = `session-${nextSession}`;
              const handle = { id: sessionId } as unknown as ISessionScopeHandle;
              live.set(sessionId, handle);
              didCreate.fire({ sessionId, handle, source: 'startup' });
              return handle;
            },
            get: (sessionId: string) => live.get(sessionId),
            list: () => [...live.values()],
            resume: async () => undefined,
            close: async (sessionId: string) => {
              if (live.delete(sessionId)) didClose.fire({ sessionId });
            },
            archive: async (sessionId: string) => {
              if (live.delete(sessionId)) didArchive.fire({ sessionId });
            },
            restore: async () => undefined,
            delete: async () => {},
            fork: async () => {
              throw new Error('fork not supported');
            },
            createChild: async () => {
              throw new Error('createChild not supported');
            },
            dispose,
          } as unknown as SessionLifecycleService;
          controllers.push({ service, dispose });
          return service;
        },
      } as never,
    );
    const createGeneration = vi.fn(() => {
      const lease = registry.acquire(program.binding, ['fs', 'process', 'watch']);
      const id = lease.runtime.identity.generation;
      const behavior = {
        ready: Promise.resolve(),
        dispose: () => {},
      };
      const catalog = {
        listSkills: () => [],
        listInvocableSkills: () => [],
        getSkippedByPolicy: () => [],
        getSkillRoots: () => [],
      };
      return {
        id,
        lease,
        state: behavior,
        dirs: behavior,
        fs: behavior,
        watch: behavior,
        git: behavior,
        instructions: { ...behavior, snapshot: {} },
        mcpConfig: { ...behavior, servers: () => ({}) },
        mcp: behavior,
        trust: { ...behavior, isTrusted: () => false },
        skills: { ...behavior, catalog },
        agentProfiles: behavior,
        userAgentProfiles: behavior,
        pluginAgentProfiles: behavior,
        explicitAgentProfiles: behavior,
        extraAgentProfiles: behavior,
        disposables: [behavior],
        ready: false,
        failed: false,
        references: 1,
        retired: false,
      };
    });
    (program as unknown as { createGeneration: typeof createGeneration }).createGeneration = createGeneration;
    return { registry, program, controllers };
  }

  function managerFor(program: Program): SessionManager {
    const workspace = { id: 'workspace', program } as unknown as WorkspaceInstance;
    const workspaces = {
      acquire: async () => ({ instance: workspace, dispose: () => {} }),
      get: (workspaceId: string) => workspaceId === workspace.id ? workspace : undefined,
    } as unknown as IWorkspaceInstanceManager;
    return new SessionManager(
      workspaces,
      { get: async () => undefined } as unknown as ISessionIndex,
    );
  }

  it('releases the superseded program generation once its last session closes, before the drain timeout', async () => {
    const { registry, program, controllers } = liveProgram(60_000);
    const first = runtime('one');
    const registration = registry.register(first);
    await program.ready;
    const manager = managerFor(program);

    const handleOne = await manager.create({ workDir: '/workspace' });
    const replacement = registration.replace(runtime('two'));
    await Promise.resolve();
    const handleTwo = await manager.create({ workDir: '/workspace' });
    expect(manager.list()).toEqual([handleOne, handleTwo]);
    expect(first.disposed).toBe(false);

    await manager.close(handleOne.id);
    expect(controllers[0]!.dispose).toHaveBeenCalledTimes(1);
    expect(controllers[1]!.dispose).not.toHaveBeenCalled();
    await replacement;
    expect(first.disposed).toBe(true);
    expect(manager.get(handleTwo.id)).toBe(handleTwo);

    await manager.dispose();
    expect(controllers[0]!.dispose).toHaveBeenCalledTimes(1);
    expect(controllers[1]!.dispose).toHaveBeenCalledTimes(1);
    program.dispose();
    await registry.dispose();
  });

  it('retires an idle current-generation controller and rebuilds it for the next session', async () => {
    const { registry, program, controllers } = liveProgram(50);
    registry.register(runtime('one'));
    await program.ready;
    const manager = managerFor(program);

    const first = await manager.create({ workDir: '/workspace' });
    expect(controllers).toHaveLength(1);
    await manager.close(first.id);
    expect(controllers[0]!.dispose).toHaveBeenCalledTimes(1);

    const second = await manager.create({ workDir: '/workspace' });
    expect(controllers).toHaveLength(2);
    expect(manager.get(second.id)).toBe(second);

    await manager.dispose();
    expect(controllers[1]!.dispose).toHaveBeenCalledTimes(1);
    program.dispose();
    await registry.dispose();
  });

  it('keeps idle sessions when committed heapTotal and RSS exceed the budget but heapUsed plus external does not', async () => {
    const didCreate = new Emitter<SessionCreatedEvent>();
    const didClose = new Emitter<SessionClosedEvent>();
    const unloaded: string[] = [];
    const service = {
      onWillCreateSession: Event.None,
      onDidCreateSession: didCreate.event,
      onWillCloseSession: Event.None,
      onDidCloseSession: didClose.event,
      onDidArchiveSession: Event.None,
      onDidForkSession: Event.None,
    onDidReadyPendingEphemeralSave: Event.None,
      create: async () => {
        const handle = { id: 'idle-warm' } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId: 'idle-warm', handle, source: 'startup' });
        return handle;
      },
      resume: async (sessionId: string) => {
        const handle = { id: sessionId } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId, handle, source: 'resume' });
        return handle;
      },
      unload: async (sessionId: string, canCommit?: () => boolean) => {
        if (canCommit?.() === false) return false;
        unloaded.push(sessionId);
        didClose.fire({ sessionId, reason: 'evict' });
        return true;
      },
      dispose: () => {},
    } as unknown as SessionLifecycleService;
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service },
    } as unknown as WorkspaceInstance;
    const budget = 512 * 1024 * 1024;
    const memSpy = vi.spyOn(process, 'memoryUsage').mockReturnValue({
      rss: 900 * 1024 * 1024,
      heapTotal: 640 * 1024 * 1024,
      heapUsed: 256 * 1024 * 1024,
      external: 0,
      arrayBuffers: 0,
    });
    const manager = new SessionManager(
      { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({ idleTtlMs: 600_000, minIdleMs: 0, maxLiveSessions: 24, maxResidentHeapBytes: budget, sweepIntervalMs: 300_000 }),
      } as never,
      { enabled: () => true } as never,
    );
    try {
      await manager.create({ workDir: '/workspace' });
      await manager.resume('incoming');
      expect(unloaded).toEqual([]);
      expect(manager.get('idle-warm')).toBeDefined();
      expect(manager.get('incoming')).toBeDefined();

      await (manager as unknown as { evictOne(): Promise<void> }).evictOne();
      expect(unloaded).toEqual([]);
      expect(manager.get('incoming')).toBeDefined();
    } finally {
      memSpy.mockRestore();
      await manager.dispose();
    }
  });

  it('evicts idle sessions when heapUsed plus external memory crosses maxResidentHeapBytes even if heapTotal is lower', async () => {
    const didCreate = new Emitter<SessionCreatedEvent>();
    const didClose = new Emitter<SessionClosedEvent>();
    const unloaded: string[] = [];
    const service = {
      onWillCreateSession: Event.None,
      onDidCreateSession: didCreate.event,
      onWillCloseSession: Event.None,
      onDidCloseSession: didClose.event,
      onDidArchiveSession: Event.None,
      onDidForkSession: Event.None,
    onDidReadyPendingEphemeralSave: Event.None,
      create: async () => {
        const handle = { id: 'idle-ext' } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId: 'idle-ext', handle, source: 'startup' });
        return handle;
      },
      resume: async (sessionId: string) => {
        const handle = { id: sessionId } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId, handle, source: 'resume' });
        return handle;
      },
      unload: async (sessionId: string, canCommit?: () => boolean) => {
        if (canCommit?.() === false) return false;
        unloaded.push(sessionId);
        didClose.fire({ sessionId, reason: 'evict' });
        return true;
      },
      dispose: () => {},
    } as unknown as SessionLifecycleService;
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service },
    } as unknown as WorkspaceInstance;
    const budget = 512 * 1024 * 1024;
    const memSpy = vi.spyOn(process, 'memoryUsage').mockReturnValue({
      rss: 1024 * 1024 * 1024,
      heapTotal: 320 * 1024 * 1024,
      heapUsed: 200 * 1024 * 1024,
      external: 400 * 1024 * 1024,
      arrayBuffers: 380 * 1024 * 1024,
    });
    const manager = new SessionManager(
      { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({ idleTtlMs: 600_000, minIdleMs: 0, maxLiveSessions: 24, maxResidentHeapBytes: budget, sweepIntervalMs: 300_000 }),
      } as never,
      { enabled: () => true } as never,
    );
    try {
      await manager.create({ workDir: '/workspace' });
      await manager.resume('incoming-ext');
      expect(unloaded).toEqual(['idle-ext']);
      expect(manager.get('idle-ext')).toBeUndefined();
      expect(manager.get('incoming-ext')).toBeDefined();

      await (manager as unknown as { evictOne(): Promise<void> }).evictOne();
      expect(unloaded).toEqual(['idle-ext', 'incoming-ext']);
      expect(manager.get('incoming-ext')).toBeUndefined();
    } finally {
      memSpy.mockRestore();
      await manager.dispose();
    }
  });

  it('reclaims aged idle sessions under process pressure but keeps young ones while host memory is ample', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-04T00:00:00Z'));
    const didCreate = new Emitter<SessionCreatedEvent>();
    const didClose = new Emitter<SessionClosedEvent>();
    const freshActivityEmitter = new Emitter<void>();
    let freshBusy = true;
    const unloaded: string[] = [];

    const makeHandle = (id: string, isBusy: () => boolean, emitter?: Emitter<void>): ISessionScopeHandle => ({
      id,
      accessor: {
        get: (token: unknown) => {
          if (token === ISessionContext) return { ephemeral: false };
          if (token === ISessionActivityView) {
            return {
              state: () => ({ busy: isBusy(), pendingInteraction: 'none' }),
              onDidChange: emitter === undefined ? Event.None : emitter.event,
            };
          }
          throw new Error('unexpected_service');
        },
      },
    }) as unknown as ISessionScopeHandle;

    let createdCount = 0;
    const service = {
      onWillCreateSession: Event.None,
      onDidCreateSession: didCreate.event,
      onWillCloseSession: Event.None,
      onDidCloseSession: didClose.event,
      onDidArchiveSession: Event.None,
      onDidForkSession: Event.None,
    onDidReadyPendingEphemeralSave: Event.None,
      create: async () => {
        createdCount += 1;
        const id = createdCount === 1 ? 'fresh-idle' : 'aged-idle';
        const handle = id === 'fresh-idle'
          ? makeHandle(id, () => freshBusy, freshActivityEmitter)
          : makeHandle(id, () => false);
        didCreate.fire({ sessionId: id, handle, source: 'startup' });
        return handle;
      },
      resume: async (sessionId: string) => {
        const handle = makeHandle(sessionId, () => false);
        didCreate.fire({ sessionId, handle, source: 'resume' });
        return handle;
      },
      unload: async (sessionId: string, canCommit?: () => boolean) => {
        if (canCommit?.() === false) return false;
        unloaded.push(sessionId);
        overHeapBudget = false;
        didClose.fire({ sessionId, reason: 'evict' });
        return true;
      },
      dispose: () => {},
    } as unknown as SessionLifecycleService;

    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service },
    } as unknown as WorkspaceInstance;
    const budget = 512 * 1024 * 1024;
    let overHeapBudget = false;
    const memSpy = vi.spyOn(process, 'memoryUsage').mockImplementation(() => ({
      rss: overHeapBudget ? 900 * 1024 * 1024 : 256 * 1024 * 1024,
      heapTotal: overHeapBudget ? 640 * 1024 * 1024 : 200 * 1024 * 1024,
      heapUsed: overHeapBudget ? 600 * 1024 * 1024 : 180 * 1024 * 1024,
      external: 0,
      arrayBuffers: 0,
    }));
    const manager = new SessionManager(
      { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({ idleTtlMs: 600_000, minIdleMs: 60_000, maxLiveSessions: 24, maxResidentHeapBytes: budget, sweepIntervalMs: 300_000 }),
      } as never,
      { enabled: () => true } as never,
      undefined,
      { freeBytes: () => 12 * 1024 ** 3, totalBytes: () => 32 * 1024 ** 3 },
    );

    try {
      await manager.create({ workDir: '/workspace' });
      vi.advanceTimersByTime(1_000);
      await manager.create({ workDir: '/workspace' });
      vi.advanceTimersByTime(65_000);
      freshBusy = false;
      freshActivityEmitter.fire();

      overHeapBudget = true;
      await (manager as unknown as { evictOne(): Promise<void> }).evictOne();
      expect(unloaded).toEqual(['aged-idle']);
      expect(manager.get('aged-idle')).toBeUndefined();
      expect(manager.get('fresh-idle')).toBeDefined();

      overHeapBudget = true;
      await manager.resume('incoming');
      await (manager as unknown as { evictOne(): Promise<void> }).evictOne();
      expect(await manager.evictIfIdle('fresh-idle')).toBe(false);
      expect(unloaded).toEqual(['aged-idle']);
      vi.advanceTimersByTime(60_000);
      await (manager as unknown as { evictOne(): Promise<void> }).evictOne();
      expect(unloaded).toEqual(['aged-idle', 'fresh-idle']);
      expect(manager.get('fresh-idle')).toBeUndefined();
    } finally {
      memSpy.mockRestore();
      vi.useRealTimers();
      await manager.dispose();
    }
  });

  it('preserves idleSince and lastAccess across repeated acquireLive({ preserveIdle: true }) polls while resetting when genuinely active', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-04T00:00:00Z'));
    const didCreate = new Emitter<SessionCreatedEvent>();
    const didClose = new Emitter<SessionClosedEvent>();
    const polledEmitter = new Emitter<void>();
    const activeEmitter = new Emitter<void>();
    let polledBusy = false;
    let activeBusy = false;
    const unloaded: string[] = [];

    const makeHandle = (id: string, isBusy: () => boolean, emitter: Emitter<void>): ISessionScopeHandle => ({
      id,
      accessor: {
        get: (token: unknown) => {
          if (token === ISessionContext) return { ephemeral: false };
          if (token === ISessionActivityView) {
            return {
              state: () => ({ busy: isBusy(), pendingInteraction: 'none' }),
              onDidChange: emitter.event,
            };
          }
          throw new Error('unexpected_service');
        },
      },
    }) as unknown as ISessionScopeHandle;

    let created = 0;
    const service = {
      onWillCreateSession: Event.None,
      onDidCreateSession: didCreate.event,
      onWillCloseSession: Event.None,
      onDidCloseSession: didClose.event,
      onDidArchiveSession: Event.None,
      onDidForkSession: Event.None,
    onDidReadyPendingEphemeralSave: Event.None,
      create: async () => {
        created += 1;
        const id = created === 1 ? 'polled-idle' : created === 2 ? 'untouched-idle' : 'active-during-poll';
        const handle = id === 'polled-idle'
          ? makeHandle(id, () => polledBusy, polledEmitter)
          : id === 'untouched-idle'
            ? makeHandle(id, () => false, new Emitter<void>())
            : makeHandle(id, () => activeBusy, activeEmitter);
        didCreate.fire({ sessionId: id, handle, source: 'startup' });
        return handle;
      },
      resume: async () => undefined,
      unload: async (sessionId: string, canCommit?: () => boolean) => {
        if (canCommit?.() === false) return false;
        unloaded.push(sessionId);
        didClose.fire({ sessionId, reason: 'evict' });
        return true;
      },
      dispose: () => {},
    } as unknown as SessionLifecycleService;

    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service },
    } as unknown as WorkspaceInstance;
    const manager = new SessionManager(
      { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({ idleTtlMs: 600_000, minIdleMs: 60_000, maxLiveSessions: 24, maxResidentHeapBytes: 0, sweepIntervalMs: 3_600_000 }),
      } as never,
      { enabled: () => true } as never,
    );

    try {
      await manager.create({ workDir: '/workspace' });
      vi.advanceTimersByTime(500);
      await manager.create({ workDir: '/workspace' });
      vi.advanceTimersByTime(500);
      await manager.create({ workDir: '/workspace' });

      for (let i = 0; i < 35; i += 1) {
        vi.advanceTimersByTime(2_000);
        const lease = await manager.acquireLive('polled-idle', 'im:list_interactions', { preserveIdle: true });
        expect(lease?.handle.id).toBe('polled-idle');
        await lease?.dispose();
      }

      const activeLease = await manager.acquireLive('active-during-poll', 'im:list_interactions', { preserveIdle: true });
      activeBusy = true;
      activeEmitter.fire();
      activeBusy = false;
      activeEmitter.fire();
      await activeLease?.dispose();

      vi.advanceTimersByTime(530_000);
      for (let i = 0; i < 5; i += 1) {
        vi.advanceTimersByTime(2_000);
        const lease = await manager.acquireLive('polled-idle', 'im:list_interactions', { preserveIdle: true });
        await lease?.dispose();
      }

      await (manager as unknown as { evictOne(): Promise<void> }).evictOne();
      expect(unloaded).toEqual(['polled-idle', 'untouched-idle']);
      expect(manager.get('polled-idle')).toBeUndefined();
      expect(manager.get('untouched-idle')).toBeUndefined();
      expect(manager.get('active-during-poll')).toBeDefined();

      await (manager as unknown as { evictOne(): Promise<void> }).evictOne();
      expect(unloaded).toEqual(['polled-idle', 'untouched-idle']);
      expect(manager.get('active-during-poll')).toBeDefined();
    } finally {
      vi.useRealTimers();
      await manager.dispose();
    }
  });

  it('keeps idle sessions when only RSS exceeds the resident budget', async () => {
    const didCreate = new Emitter<SessionCreatedEvent>();
    const didClose = new Emitter<SessionClosedEvent>();
    const unloaded: string[] = [];
    const service = {
      onWillCreateSession: Event.None,
      onDidCreateSession: didCreate.event,
      onWillCloseSession: Event.None,
      onDidCloseSession: didClose.event,
      onDidArchiveSession: Event.None,
      onDidForkSession: Event.None,
    onDidReadyPendingEphemeralSave: Event.None,
      create: async () => {
        const handle = { id: 'idle-rss' } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId: 'idle-rss', handle, source: 'startup' });
        return handle;
      },
      resume: async (sessionId: string) => {
        const handle = { id: sessionId } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId, handle, source: 'resume' });
        return handle;
      },
      unload: async (sessionId: string, canCommit?: () => boolean) => {
        if (canCommit?.() === false) return false;
        unloaded.push(sessionId);
        didClose.fire({ sessionId, reason: 'evict' });
        return true;
      },
      dispose: () => {},
    } as unknown as SessionLifecycleService;
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service },
    } as unknown as WorkspaceInstance;
    const budget = 512 * 1024 * 1024;
    const memSpy = vi.spyOn(process, 'memoryUsage').mockReturnValue({
      rss: 768 * 1024 * 1024,
      heapTotal: 256 * 1024 * 1024,
      heapUsed: 180 * 1024 * 1024,
      external: 120 * 1024 * 1024,
      arrayBuffers: 64 * 1024 * 1024,
    });
    const manager = new SessionManager(
      { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({ idleTtlMs: 600_000, minIdleMs: 0, maxLiveSessions: 24, maxResidentHeapBytes: budget, sweepIntervalMs: 300_000 }),
      } as never,
      { enabled: () => true } as never,
    );
    try {
      await manager.create({ workDir: '/workspace' });
      await manager.resume('incoming-rss');
      expect(unloaded).toEqual([]);
      expect(manager.get('idle-rss')).toBeDefined();
      expect(manager.get('incoming-rss')).toBeDefined();

      await (manager as unknown as { evictOne(): Promise<void> }).evictOne();
      expect(unloaded).toEqual([]);
      expect(manager.get('incoming-rss')).toBeDefined();
    } finally {
      memSpy.mockRestore();
      await manager.dispose();
    }
  });

  it('reclaims idle unpinned sessions when host physical memory pressure drops below threshold even if process memory is below budget', async () => {
    const GiB = 1024 ** 3;
    const didCreate = new Emitter<SessionCreatedEvent>();
    const didClose = new Emitter<SessionClosedEvent>();
    const unloaded: string[] = [];
    let created = 0;
    let hostFreeBytes = 12 * GiB;
    const service = {
      onWillCreateSession: Event.None,
      onDidCreateSession: didCreate.event,
      onWillCloseSession: Event.None,
      onDidCloseSession: didClose.event,
      onDidArchiveSession: Event.None,
      onDidForkSession: Event.None,
    onDidReadyPendingEphemeralSave: Event.None,
      create: async () => {
        created += 1;
        const id = created === 1 ? 'idle-host-a' : 'idle-host-b';
        const handle = { id } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId: id, handle, source: 'startup' });
        return handle;
      },
      resume: async (sessionId: string) => {
        const handle = { id: sessionId } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId, handle, source: 'resume' });
        return handle;
      },
      unload: async (sessionId: string, canCommit?: () => boolean) => {
        if (canCommit?.() === false) return false;
        unloaded.push(sessionId);
        hostFreeBytes = 12 * GiB;
        didClose.fire({ sessionId, reason: 'evict' });
        return true;
      },
      dispose: () => {},
    } as unknown as SessionLifecycleService;
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service },
    } as unknown as WorkspaceInstance;
    const memSpy = vi.spyOn(process, 'memoryUsage').mockReturnValue({
      rss: 256 * 1024 * 1024,
      heapTotal: 200 * 1024 * 1024,
      heapUsed: 150 * 1024 * 1024,
      external: 16 * 1024 * 1024,
      arrayBuffers: 8 * 1024 * 1024,
    });
    const manager = new SessionManager(
      { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({ idleTtlMs: 600_000, minIdleMs: 60_000, maxLiveSessions: 24, maxResidentHeapBytes: 4 * GiB, sweepIntervalMs: 300_000 }),
      } as never,
      { enabled: () => true } as never,
      undefined,
      { freeBytes: () => hostFreeBytes, totalBytes: () => 32 * GiB },
    );
    try {
      await manager.create({ workDir: '/workspace' });
      await manager.create({ workDir: '/workspace' });
      const pin = await manager.acquireLive('idle-host-a', 'active-call');
      expect(pin).toBeDefined();

      await (manager as unknown as { evictOne(): Promise<void> }).evictOne();
      expect(unloaded).toEqual([]);

      hostFreeBytes = 3 * GiB;
      await (manager as unknown as { evictOne(): Promise<void> }).evictOne();
      expect(unloaded).toEqual(['idle-host-b']);
      expect(manager.get('idle-host-b')).toBeUndefined();
      expect(manager.get('idle-host-a')).toBeDefined();

      await pin?.dispose();
    } finally {
      memSpy.mockRestore();
      await manager.dispose();
    }
  });

  it('drains all eligible TTL-expired idle sessions in one sweep while preserving pinned, busy, pending-interaction, unexpired, and checkpoint-failed sessions', async () => {
    vi.useFakeTimers();
    const GiB = 1024 ** 3;
    const didCreate = new Emitter<SessionCreatedEvent>();
    const didClose = new Emitter<SessionClosedEvent>();
    const unloaded: string[] = [];
    const ids = [
      'exp-1',
      'exp-2',
      'exp-pinned',
      'exp-busy',
      'exp-pending',
      'exp-ckpt-fail',
      'exp-3',
      'exp-4',
      'exp-5',
      'fresh-idle',
    ];
    let index = 0;
    const service = {
      onWillCreateSession: Event.None,
      onDidCreateSession: didCreate.event,
      onWillCloseSession: Event.None,
      onDidCloseSession: didClose.event,
      onDidArchiveSession: Event.None,
      onDidForkSession: Event.None,
    onDidReadyPendingEphemeralSave: Event.None,
      create: async () => {
        const id = ids[index++]!;
        const emitter = new Emitter<void>();
        const handle = {
          id,
          accessor: {
            get: () => ({
              onDidChange: emitter.event,
              state: () => ({
                busy: id === 'exp-busy',
                pendingInteraction: id === 'exp-pending' ? 'question' : 'none',
              }),
            }),
          },
        } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId: id, handle, source: 'startup' });
        return handle;
      },
      resume: async (sessionId: string) => {
        const handle = { id: sessionId } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId, handle, source: 'resume' });
        return handle;
      },
      unload: async (sessionId: string, canCommit?: () => boolean) => {
        if (sessionId === 'exp-ckpt-fail') return false;
        if (canCommit?.() === false) return false;
        unloaded.push(sessionId);
        didClose.fire({ sessionId, reason: 'evict' });
        return true;
      },
      dispose: () => {},
    } as unknown as SessionLifecycleService;
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service },
    } as unknown as WorkspaceInstance;
    const manager = new SessionManager(
      { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({ idleTtlMs: 600_000, minIdleMs: 60_000, maxLiveSessions: 24, maxResidentHeapBytes: 4 * GiB, sweepIntervalMs: 3_600_000 }),
      } as never,
      { enabled: () => true } as never,
    );
    try {
      for (let i = 0; i < ids.length - 1; i += 1) {
        await manager.create({ workDir: '/workspace' });
        vi.advanceTimersByTime(1_000);
      }
      const pin = await manager.acquireLive('exp-pinned', 'pinned-call');
      expect(pin).toBeDefined();

      vi.advanceTimersByTime(550_000);
      await manager.create({ workDir: '/workspace' });
      vi.advanceTimersByTime(60_000);

      await (manager as unknown as { evictOne(): Promise<void> }).evictOne();

      expect(unloaded).toEqual(['exp-1', 'exp-2', 'exp-3', 'exp-4', 'exp-5']);
      expect(manager.get('exp-1')).toBeUndefined();
      expect(manager.get('exp-5')).toBeUndefined();
      expect(manager.get('exp-pinned')).toBeDefined();
      expect(manager.get('exp-busy')).toBeDefined();
      expect(manager.get('exp-pending')).toBeDefined();
      expect(manager.get('exp-ckpt-fail')).toBeDefined();
      expect(manager.get('fresh-idle')).toBeDefined();

      await pin?.dispose();
    } finally {
      vi.useRealTimers();
      await manager.dispose();
    }
  });

  it('bounds single-pass idle TTL draining by the per-sweep time budget and resumes remaining sessions on the next sweep', async () => {
    vi.useFakeTimers();
    const GiB = 1024 ** 3;
    const didCreate = new Emitter<SessionCreatedEvent>();
    const didClose = new Emitter<SessionClosedEvent>();
    const unloaded: string[] = [];
    const ids = ['budget-1', 'budget-2', 'budget-3', 'budget-4'];
    let index = 0;
    let fakePerfNow = 10_000;
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakePerfNow);
    const service = {
      onWillCreateSession: Event.None,
      onDidCreateSession: didCreate.event,
      onWillCloseSession: Event.None,
      onDidCloseSession: didClose.event,
      onDidArchiveSession: Event.None,
      onDidForkSession: Event.None,
    onDidReadyPendingEphemeralSave: Event.None,
      create: async () => {
        const id = ids[index++]!;
        const handle = { id } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId: id, handle, source: 'startup' });
        return handle;
      },
      resume: async (sessionId: string) => {
        const handle = { id: sessionId } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId, handle, source: 'resume' });
        return handle;
      },
      unload: async (sessionId: string, canCommit?: () => boolean) => {
        if (canCommit?.() === false) return false;
        fakePerfNow += 1_100;
        unloaded.push(sessionId);
        didClose.fire({ sessionId, reason: 'evict' });
        return true;
      },
      dispose: () => {},
    } as unknown as SessionLifecycleService;
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service },
    } as unknown as WorkspaceInstance;
    const manager = new SessionManager(
      { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({ idleTtlMs: 600_000, minIdleMs: 60_000, maxLiveSessions: 24, maxResidentHeapBytes: 4 * GiB, sweepIntervalMs: 3_600_000 }),
      } as never,
      { enabled: () => true } as never,
    );
    try {
      for (let i = 0; i < ids.length; i += 1) {
        await manager.create({ workDir: '/workspace' });
        vi.advanceTimersByTime(1_000);
      }
      vi.advanceTimersByTime(610_000);

      await (manager as unknown as { evictOne(): Promise<void> }).evictOne();
      expect(unloaded).toEqual(['budget-1', 'budget-2']);
      expect(manager.get('budget-3')).toBeDefined();
      expect(manager.get('budget-4')).toBeDefined();

      await (manager as unknown as { evictOne(): Promise<void> }).evictOne();
      expect(unloaded).toEqual(['budget-1', 'budget-2', 'budget-3', 'budget-4']);
      expect(manager.get('budget-3')).toBeUndefined();
      expect(manager.get('budget-4')).toBeUndefined();
    } finally {
      perfSpy.mockRestore();
      vi.useRealTimers();
      await manager.dispose();
    }
  });

  it('enforces the per-sweep time budget and yields between consecutive failed eviction attempts', async () => {
    vi.useFakeTimers();
    const GiB = 1024 ** 3;
    const didCreate = new Emitter<SessionCreatedEvent>();
    const didClose = new Emitter<SessionClosedEvent>();
    const attempts: string[] = [];
    const ids = ['fail-1', 'fail-2', 'fail-3', 'fail-4'];
    let index = 0;
    let fakePerfNow = 20_000;
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakePerfNow);
    const service = {
      onWillCreateSession: Event.None,
      onDidCreateSession: didCreate.event,
      onWillCloseSession: Event.None,
      onDidCloseSession: didClose.event,
      onDidArchiveSession: Event.None,
      onDidForkSession: Event.None,
    onDidReadyPendingEphemeralSave: Event.None,
      create: async () => {
        const id = ids[index++]!;
        const handle = { id } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId: id, handle, source: 'startup' });
        return handle;
      },
      resume: async (sessionId: string) => {
        const handle = { id: sessionId } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId, handle, source: 'resume' });
        return handle;
      },
      unload: async (sessionId: string) => {
        attempts.push(sessionId);
        fakePerfNow += 1_100;
        return false;
      },
      dispose: () => {},
    } as unknown as SessionLifecycleService;
    const workspace = {
      id: 'workspace-1',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service },
    } as unknown as WorkspaceInstance;
    const manager = new SessionManager(
      { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({ idleTtlMs: 600_000, minIdleMs: 60_000, maxLiveSessions: 24, maxResidentHeapBytes: 4 * GiB, sweepIntervalMs: 3_600_000 }),
      } as never,
      { enabled: () => true } as never,
    );
    try {
      for (let i = 0; i < ids.length; i += 1) {
        await manager.create({ workDir: '/workspace' });
        vi.advanceTimersByTime(1_000);
      }
      vi.advanceTimersByTime(610_000);

      await (manager as unknown as { evictOne(): Promise<void> }).evictOne();
      expect(attempts).toEqual(['fail-1', 'fail-2']);
      for (const id of ids) {
        expect(manager.get(id)).toBeDefined();
      }
    } finally {
      perfSpy.mockRestore();
      vi.useRealTimers();
      await manager.dispose();
    }
  });

  it('disables periodic eviction timer when sweepIntervalMs is 0 while keeping schema and active pins valid', async () => {
    vi.useFakeTimers();
    const { SessionResidencyConfigSchema } = await import('#/app/sessionManager/configSection');
    expect(SessionResidencyConfigSchema.parse({ sweepIntervalMs: 0 })).toMatchObject({ sweepIntervalMs: 0 });
    const didCreate = new Emitter<SessionCreatedEvent>();
    const didClose = new Emitter<SessionClosedEvent>();
    const unload = vi.fn(async () => true);
    const service = {
      onWillCreateSession: Event.None,
      onDidCreateSession: didCreate.event,
      onWillCloseSession: Event.None,
      onDidCloseSession: didClose.event,
      onDidArchiveSession: Event.None,
      onDidForkSession: Event.None,
      onDidReadyPendingEphemeralSave: Event.None,
      create: async () => {
        const handle = { id: 'session-no-sweep' } as unknown as ISessionScopeHandle;
        didCreate.fire({ sessionId: 'session-no-sweep', handle, source: 'startup' });
        return handle;
      },
      unload,
      dispose: () => {},
    } as unknown as SessionLifecycleService;
    const workspace = {
      id: 'workspace-no-sweep',
      program: { sessionControllerGeneration: 'generation-1', createSessionController: () => service },
    } as unknown as WorkspaceInstance;
    const manager = new SessionManager(
      { acquire: async () => ({ instance: workspace, dispose: () => {} }), get: () => workspace } as unknown as IWorkspaceInstanceManager,
      { get: async () => ({ workspaceId: workspace.id, cwd: '/workspace' }) } as unknown as ISessionIndex,
      {
        ready: Promise.resolve(),
        get: () => ({ idleTtlMs: 1_000, minIdleMs: 0, maxLiveSessions: 8, sweepIntervalMs: 0 }),
      } as never,
      { enabled: () => true } as never,
    );
    try {
      await Promise.resolve();
      await manager.create({ workDir: '/workspace' });
      const lease = await manager.acquire('session-no-sweep', 'active-client');
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(unload).not.toHaveBeenCalled();
      expect(lease).toBeDefined();
      await lease?.dispose();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(unload).not.toHaveBeenCalled();
      expect(manager.get('session-no-sweep')).toBeDefined();
    } finally {
      vi.useRealTimers();
      await manager.dispose();
    }
  });
});
