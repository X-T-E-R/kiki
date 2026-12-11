import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServices } from '#/_base/di/test';
import { DisposableStore } from '#/_base/di/lifecycle';
import { Event } from '#/_base/event';
import { IHostProcessService } from '#/os/interface/hostProcess';
import { registerLogServices } from '../../_base/log/stubs';
import { IConfigService } from '#/app/config/config';
import { ICronTaskPersistence } from '#/app/cron/cronTaskPersistence';
import type { CronTask } from '#/app/cron/cronTask';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionStateService } from '#/session/state/sessionState';
import { SessionStateService } from '#/session/state/sessionStateService';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionCronService } from '#/session/cron/sessionCronService';
import { SessionCronServiceImpl } from '#/session/cron/sessionCronServiceImpl';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { IAgentStateService } from '#/agent/state/agentState';
import { AgentStateService } from '#/agent/state/agentStateService';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { LifecycleScope } from '#/app/scopes';
import type { ServiceIdentifier } from '#/_base/di/instantiation';
import { IAgentScopeContext, makeAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { ICronCreateTool } from '#/agent/tools/cron/cron-create/cron-create';
import { CronCreateTool } from '#/agent/tools/cron/cron-create/cronCreateTool';
import { ICronDeleteTool } from '#/agent/tools/cron/cron-delete/cron-delete';
import { CronDeleteTool } from '#/agent/tools/cron/cron-delete/cronDeleteTool';

function fixture(options: { cronConfig?: Record<string, unknown>; enqueueCron?: (input: unknown) => Promise<unknown> } = {}) {
  const disposables = new DisposableStore();
  const tasks = new Map<string, CronTask>();
  const save = vi.fn(async (_workspace: string, task: CronTask) => { tasks.set(task.id, task); });
  const remove = vi.fn(async (_workspace: string, id: string) => { tasks.delete(id); });
  let mainHandle: { kind: LifecycleScope; id: string; dispose: () => void; accessor: { get: <T,>(id: ServiceIdentifier<T>) => T } } | undefined;
  const restoreHooks: Array<(ctx: unknown, next: () => Promise<void>) => Promise<void>> = [];
  const fireRestore = async (): Promise<void> => {
    for (const hook of restoreHooks.splice(0)) await hook({}, async () => {});
  };
  const services = createServices(disposables, { base: [registerLogServices], additionalServices: (reg) => {
    reg.definePartialInstance(IHostProcessService, { spawn: async () => { throw new Error('no script expected'); } });
    reg.define(ISessionCronService, SessionCronServiceImpl);
    reg.define(IAgentStateService, AgentStateService);
    reg.define(ISessionStateService, SessionStateService);
    reg.define(ICronCreateTool, CronCreateTool);
    reg.define(ICronDeleteTool, CronDeleteTool);
    reg.defineInstance(IAgentScopeContext, makeAgentScopeContext({ agentId: 'main', agentScope: 'fixture' }));
    reg.definePartialInstance(ISessionContext, { sessionId: 'fixture', workspaceId: 'fixture' });
    reg.definePartialInstance(IAgentLifecycleService, { onWillCreate: Event.None as IAgentLifecycleService['onWillCreate'], list: () => mainHandle === undefined ? [] : [mainHandle as never], get: (id: string) => id === 'main' ? mainHandle as never : undefined });
    reg.definePartialInstance(ITelemetryService, { track2: () => {} });
    reg.definePartialInstance(IConfigService, { ready: Promise.resolve(), onDidSectionChange: Event.None as IConfigService['onDidSectionChange'], get: <T,>() => ({ disabled: false, noJitter: true, manualTick: true, ...options.cronConfig }) as T });
    reg.defineInstance(ICronTaskPersistence, { _serviceBrand: undefined, save, delete: remove, get: async (_workspace, id) => tasks.get(id), list: async () => [...tasks.values()], listWorkspaceIds: async () => ['fixture'] });
  } });
  if (options.enqueueCron !== undefined) {
    mainHandle = {
      kind: LifecycleScope.Agent, id: 'main', dispose: () => {},
      accessor: { get: <T,>(id: ServiceIdentifier<T>): T => {
        if (id === IAgentPromptService as ServiceIdentifier<T>) return { enqueueCron: options.enqueueCron } as T;
        if ((id as unknown as { serviceName?: string }) === IEventDispatcher as unknown as { serviceName?: string }) return {
          dispatch: async () => {},
          hooks: { onDidRestore: { register: (_name: string, hook: (ctx: unknown, next: () => Promise<void>) => Promise<void>) => { restoreHooks.push(hook); return { dispose: () => {} }; } } },
        } as T;
        return services.get(id);
      } },
    };
  }
  return { disposables, services, cron: services.get(ISessionCronService), tasks, save, remove, fireRestore };
}

const context = { turnId: 1, toolCallId: 'fixture', signal: new AbortController().signal };

describe('Cron durable mutation acknowledgements', () => {
  it('does not acknowledge or project create before persistence and reports the tool save error', async () => {
    const f = fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      f.save.mockImplementationOnce(async () => { await gate; throw new Error('ENOSPC fixture'); });
      const execution = f.services.get(ICronCreateTool).resolveExecution({ cron: '* * * * *', prompt: 'fixture reminder', recurring: true });
      if (!('execute' in execution)) throw new Error('Expected create execution');
      const work = execution.execute(context);
      const rejection = expect(work).rejects.toThrow('ENOSPC fixture');
      await vi.waitFor(() => expect(f.save).toHaveBeenCalledOnce());
      expect(f.cron.list()).toEqual([]);
      expect(f.tasks.size).toBe(0);
      release();
      await rejection;
      expect(f.cron.list()).toEqual([]);
      const task = await f.cron.addTask({ cron: '* * * * *', prompt: 'saved reminder' });
      expect(f.tasks.get(task.id)).toEqual(task);
      expect(f.cron.getTask(task.id)).toEqual(task);
    } finally { release(); await f.disposables.dispose(); }
  });

  it('preserves the saved state on pause/delete failure and lets later writes on the ID proceed in order', async () => {
    const f = fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      const task = await f.cron.addTask({ cron: '* * * * *', prompt: 'saved reminder' });
      f.save.mockImplementationOnce(async () => { await gate; throw new Error('EIO pause fixture'); });
      const pause = f.cron.setTaskPaused(task.id, true);
      const pauseFailure = expect(pause).rejects.toThrow('EIO pause fixture');
      await vi.waitFor(() => expect(f.save).toHaveBeenCalledTimes(2));
      const resume = f.cron.setTaskPaused(task.id, false);
      expect(f.cron.getTask(task.id)).toEqual(task);
      release();
      await pauseFailure;
      const resumed = await resume;
      expect(f.cron.getTask(task.id)).toEqual(resumed);
      expect(f.tasks.get(task.id)).toEqual(resumed);
      f.remove.mockRejectedValueOnce(new Error('EIO delete fixture'));
      const execution = f.services.get(ICronDeleteTool).resolveExecution({ id: task.id });
      if (!('execute' in execution)) throw new Error('Expected delete execution');
      await expect(execution.execute(context)).rejects.toThrow('EIO delete fixture');
      expect(f.cron.getTask(task.id)).toEqual(resumed);
      expect(f.tasks.get(task.id)).toEqual(resumed);
      expect(await f.cron.removeTasks([task.id])).toEqual([task.id]);
      expect(f.cron.getTask(task.id)).toBeUndefined();
      expect(f.tasks.get(task.id)).toBeUndefined();
    } finally { release?.(); await f.disposables.dispose(); }
  });
});
describe('Cron delivery backoff', () => {
  it('defers repeated admission rejections with exponential backoff, keeps the fire pending and resets on success', async () => {
    const clockDir = mkdtempSync(join(tmpdir(), 'cron-clock-'));
    const clockFile = join(clockDir, 'wall');
    const minute = 60_000;
    const base = Math.ceil((Date.UTC(2026, 5, 15, 12, 0, 0)) / minute) * minute;
    const setClock = (time: number) => writeFileSync(clockFile, String(time));
    const enqueueCron = vi.fn(async (): Promise<unknown> => { throw new Error('admission refused'); });
    const f = fixture({ cronConfig: { clock: `file:${clockFile}` }, enqueueCron: enqueueCron as never });
    try {
      setClock(base);
      await f.fireRestore();
      const task = await f.cron.addTask({ cron: '* * * * *', prompt: 'deferred fire', recurring: true });
      setClock(base + 2 * minute);
      await f.cron.tick();
      await f.cron.flushPersist();
      expect(enqueueCron).toHaveBeenCalledTimes(1);
      expect(f.cron.getTask(task.id)?.lastFiredAt).toBeUndefined();
      setClock(base + 2 * minute + 30_000);
      await f.cron.tick();
      await f.cron.flushPersist();
      expect(enqueueCron).toHaveBeenCalledTimes(1);
      setClock(base + 3 * minute);
      await f.cron.tick();
      await f.cron.flushPersist();
      expect(enqueueCron).toHaveBeenCalledTimes(2);
      setClock(base + 3 * minute + 119_000);
      await f.cron.tick();
      await f.cron.flushPersist();
      expect(enqueueCron).toHaveBeenCalledTimes(2);
      setClock(base + 5 * minute);
      await f.cron.tick();
      await f.cron.flushPersist();
      expect(enqueueCron).toHaveBeenCalledTimes(3);
      enqueueCron.mockImplementation(async (): Promise<unknown> => ({ state: 'pending' }));
      setClock(base + 9 * minute);
      await f.cron.tick();
      await f.cron.flushPersist();
      expect(enqueueCron).toHaveBeenCalledTimes(4);
      const firedAt = f.cron.getTask(task.id)?.lastFiredAt;
      expect(firedAt).toBeDefined();
      setClock(base + 10 * minute);
      await f.cron.tick();
      await f.cron.flushPersist();
      expect(enqueueCron).toHaveBeenCalledTimes(5);
    } finally { rmSync(clockDir, { recursive: true, force: true }); await f.disposables.dispose(); }
  });
});
