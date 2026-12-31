import { describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createConnection } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { ProcessTask } from '@kiki/agent-core-v2/agent/tools/os/bash/process-task';
import { MessageStepRequest } from '@kiki/agent-core-v2/agent/loop/stepRequest';
import { IAgentLLMRequesterService } from '@kiki/agent-core-v2/agent/llmRequester/llmRequester';
import { ISessionContext } from '@kiki/agent-core-v2/session/sessionContext/sessionContext';
import { IHostProcessService, type IHostProcess } from '@kiki/agent-core-v2/os/interface/hostProcess';
import { ISessionMcpHandle } from '@kiki/agent-core-v2/session/mcp/sessionMcpHandle';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IAgentContextMemoryService, IAgentCollaborationMessageStore, IAgentExecutionService, IAgentLifecycleService, IAgentLoopService, IAgentProfileService, IAgentPromptService, IAgentTaskService, IAuthSummaryService, IModelCatalog, ISessionActivityView, ISessionExecutionControl, ISessionManager, ISessionSubagentService, IThreadMailboxStore, SubagentTask, resumeSessionById } from '@kiki/agent-core-v2';
import { ITaskStopTool } from '@kiki/agent-core-v2/agent/tools/task/task-stop/task-stop';
import type { Model } from '@kiki/agent-core-v2/kosong/model/catalog';
import { HOT_SWITCH_CONTINUATION_PROMPT } from '@kiki/agent-core-v2/session/executionControl/resumeAgentTask';
import { mirrorAgentRun } from '@kiki/agent-core-v2/session/subagent/mirrorAgentRun';
import type { SessionMeta } from '@kiki/agent-core-v2/session/sessionMetadata/sessionMetadata';
import { addUnexpectedErrorListener } from '@kiki/agent-core-v2/_base/errors/unexpectedError';
import { desktopLifecycleStateSchema, metaResponseSchema } from '@kiki/protocol';
import {
  cleanupServerSessions,
  collectServerCleanupFailures,
  selectServerCleanupError,
  startServer,
  type RunningServer,
} from '../src/start';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';
import { authedFetch } from './helpers/auth';

async function call(server: RunningServer, path: string, body?: object) {
  const response = await authedFetch(server, `http://127.0.0.1:${server.port}`, path, { method: body === undefined ? 'GET' : 'POST', headers: body === undefined ? undefined : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return await response.json() as { code: number; data: unknown };
}

async function createTask(server: RunningServer, root: string, onCancel: () => void) {
  const created = await call(server, '/api/sessions', { metadata: { cwd: root } });
  expect(created.code).toBe(0);
  const session = server.core.accessor.get(ISessionManager).get((created.data as { id: string }).id)!;
  const agent = await session.accessor.get(IAgentLifecycleService).create({ agentId: 'main' });
  const tasks = agent.accessor.get(IAgentTaskService);
  let release!: () => void;
  const cancelled = new Promise<void>(resolve => { release = resolve; });
  tasks.registerTask({ idPrefix: 'lifecycle', kind: 'process', description: 'Synthetic cancellable native task', start: sink => {
    sink.signal.addEventListener('abort', () => { onCancel(); release(); void sink.settle({ status: 'killed' }); }, { once: true });
  }, toInfo: base => ({ ...base, kind: 'process', command: 'synthetic-no-shell', pid: 0, exitCode: null }) });
  return { session, cancelled };
}

describe('server cleanup collection', () => {
  it('enumerates sessions at cleanup time and never removes a worktree after close fails', async () => {
    const events: string[] = [];
    const removed: string[] = [];
    const durableFailure = Object.assign(new Error('no space left on device'), { code: 'storage.disk_full' });
    let sessions: readonly { readonly id: string }[] = [];
    const failures = await collectServerCleanupFailures([
      { run: () => { events.push('http-closed'); sessions = [{ id: 'late-session' }]; } },
      {
        run: async () => {
          const nested = await cleanupServerSessions({
            listSessions: () => { events.push('inventory'); return sessions; },
            isEphemeral: () => true,
            readWorktreeId: async () => { events.push('worktree-read'); return 'late-worktree'; },
            closeSession: async () => { events.push('session-close'); throw durableFailure; },
            removeWorktree: async (id) => { events.push('worktree-remove'); removed.push(id); },
          });
          if (nested.length > 0) throw new AggregateError(nested.map((failure) => failure.error), 'session cleanup failed');
        },
      },
    ]);

    expect(events).toEqual(['http-closed', 'inventory', 'worktree-read', 'session-close']);
    expect(removed).toEqual([]);
    expect(failures[0]?.durable).toBe(true);
    expect(selectServerCleanupError(failures)).toBe(durableFailure);
  });

  it('preserves the known durable failure domain when a writer error has no registered code', async () => {
    const cleanupFailure = new Error('Example listener close failed');
    const durableFailure = new Error('Example checkpoint write failed');
    const failures = await collectServerCleanupFailures([
      { run: () => { throw cleanupFailure; } },
      { run: () => { throw durableFailure; }, durable: true },
    ]);
    expect(selectServerCleanupError(failures)).toBe(durableFailure);
  });

  it('prefers an earlier recognized persistence error over a later cleanup error', async () => {
    const persistenceFailure = Object.assign(new Error('storage unavailable'), { code: 'persistence.disk_full' });
    const cleanupFailure = new Error('later cleanup failed');
    const failures = await collectServerCleanupFailures([
      { run: async () => { throw persistenceFailure; } },
      { run: async () => { throw cleanupFailure; }, durable: true },
    ]);

    expect(selectServerCleanupError(failures)).toBe(persistenceFailure);
  });

  it('closes independent sessions concurrently while preserving per-session worktree ordering and failure order', async () => {
    const sessions = Array.from({ length: 8 }, (_, index) => ({ id: `sess-${index}` }));
    const removed: string[] = [];
    let active = 0;
    let peak = 0;
    const failError = new Error('close sess-3 failed');
    const started = performance.now();
    const failures = await cleanupServerSessions({
      listSessions: () => sessions,
      isEphemeral: () => true,
      readWorktreeId: async (sessionId) => `wt-${sessionId}`,
      closeSession: async (sessionId) => {
        active += 1;
        peak = Math.max(peak, active);
        try {
          await new Promise((resolve) => setTimeout(resolve, 60));
          if (sessionId === 'sess-3') throw failError;
        } finally {
          active -= 1;
        }
      },
      removeWorktree: async (worktreeId) => { removed.push(worktreeId); },
    });
    const elapsedMs = performance.now() - started;

    expect(peak).toBeGreaterThanOrEqual(4);
    expect(elapsedMs).toBeLessThan(300);
    expect(removed).not.toContain('wt-sess-3');
    expect(removed).toHaveLength(7);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.error).toBe(failError);
  });
});

describe('desktop-managed shared lifecycle', () => {
  it.skipIf(process.platform !== 'win32')('confirmed quit awaits real MCP and Bash owner-tree cleanup while another backend keeps its own tree', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-owned-quit-'));
    const helper = join(root, 'helper.exe');
    const source = fileURLToPath(new URL('../../agent-core-v2/src/os/backends/node-local/windowsProcessHelper.cs', import.meta.url));
    const fixture = fileURLToPath(new URL('../../agent-core-v2/test/mcpCore/fixtures/tree-stdio-server.mjs', import.meta.url));
    const servers: RunningServer[] = [];
    const processes: IHostProcess[] = [];
    const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
    try {
      await promisify(execFile)(join(process.env['SystemRoot'] ?? 'C:\\Windows', 'Microsoft.NET/Framework/v4.0.30319/csc.exe'), ['/nologo', '/target:exe', '/platform:anycpu', `/out:${helper}`, source], { timeout: 30_000, windowsHide: true });
      vi.stubEnv('KIKI_WINDOWS_PROCESS_HELPER', helper);
      vi.stubEnv('KIKI_SEARCH_DISABLED', '1');
      for (const name of ['a', 'b']) servers.push(await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: join(root, name), env: { ...process.env, KIKI_DESKTOP_BUNDLED: '1' }, logLevel: 'silent' }));
      const a = servers[0]!, b = servers[1]!;
      const created = await call(a, '/api/sessions', { metadata: { cwd: root } });
      expect(created.code).toBe(0);
      const session = a.core.accessor.get(ISessionManager).get((created.data as { id: string }).id)!;
      const mcp = session.accessor.get(ISessionMcpHandle);
      await mcp.ready;
      await mcp.enableConfiguredServer!('owned-fixture', { transport: 'stdio', command: process.execPath, args: [fixture], runtime_id: 'local' }, 'caller');
      await mcp.connectionManager.reconnect('owned-fixture');
      const result = await mcp.connectionManager.resolved('owned-fixture')!.client.callTool('lifecycle', { action: 'keep' });
      const mcpPids = result.structuredContent as { root: number; leaf: number };
      const owner = a.core.accessor.get(IHostProcessService);
      const residentFile = join(root, 'resident.txt');
      const script = `const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{stdio:'ignore',detached:true});require('node:fs').writeFileSync(${JSON.stringify(residentFile)},String(child.pid));child.unref();`;
      const bash = await owner.spawn(process.execPath, ['-e', script], { ownedProcessTree: true, ownedProcessLifetime: 'owner' });
      processes.push(bash);
      bash.stdin.end();
      const agent = await session.accessor.get(IAgentLifecycleService).create({ agentId: 'main' });
      const tasks = agent.accessor.get(IAgentTaskService);
      const taskId = tasks.registerTask(new ProcessTask(bash, 'resident fixture', 'completed resident fixture'), { detached: true });
      expect((await tasks.wait(taskId, 2_000))?.status).toBe('completed');
      const resident = Number(await readFile(residentFile, 'utf8'));
      const active = await owner.spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'], { ownedProcessTree: true, ownedProcessLifetime: 'owner' });
      processes.push(active);
      tasks.registerTask(new ProcessTask(active, 'active fixture', 'active fixture'), { detached: true });
      const sentinel = await b.core.accessor.get(IHostProcessService).spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'], { ownedProcessTree: true, ownedProcessLifetime: 'owner' });
      processes.push(sentinel);
      const pids = [mcpPids.root, mcpPids.leaf, resident, active.pid];
      expect(pids.every(alive)).toBe(true);
      const state = desktopLifecycleStateSchema.parse((await call(a, '/api/desktop-lifecycle')).data);
      const request = { action: 'quit', server_id: state.server_id, consent: true, interrupt_work: true };
      expect((await call(a, '/api/desktop-lifecycle', { ...request, consent: false })).code).not.toBe(0);
      expect((await call(a, '/api/desktop-lifecycle', { ...request, interrupt_work: false })).code).not.toBe(0);
      expect(pids.every(alive)).toBe(true);
      expect((await call(a, '/api/desktop-lifecycle', request)).code).toBe(0);
      const exitRecord = JSON.parse(await readFile(join(root, 'a', 'server', 'explicit-exit.json'), 'utf8')) as { schemaVersion: number; serverId: string; pid: number; action: string };
      expect(exitRecord).toMatchObject({ schemaVersion: 1, serverId: state.server_id, pid: expect.any(Number), action: 'quit' });
      await a.closed;
      await expect(a.exitReceipt).resolves.toMatchObject({ callerOutcome: 'resolved', cleanupOutcome: 'closed', resourcesAfter: 0 });
      expect(pids.filter(alive)).toEqual([]);
      expect(alive(sentinel.pid)).toBe(true);
      expect((await call(b, '/api/meta')).code).toBe(0);
    } finally {
      for (const server of servers.toReversed()) await server.close();
      for (const proc of processes) { try { await proc.kill(); } catch { } await proc.dispose(); }
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 30_000);

  it('exposes a typed flag map and refuses external services and stale instance consent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-lifecycle-'));
    let server: RunningServer | undefined;
    try {
      server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: root, env: { ...process.env, KIKI_DESKTOP_BUNDLED: '0', KIKI_EXPERIMENTAL_WORK_PRESETS: 'true' }, logLevel: 'silent' });
      const meta = metaResponseSchema.parse((await call(server, '/api/meta')).data);
      expect(meta.experimental_flags?.['work_presets']).toBe(true); expect(meta.desktop_managed).toBe(false);
      for (const action of ['restart', 'quit']) {
        const result = await call(server, '/api/desktop-lifecycle', { action, server_id: meta.server_id, consent: true, interrupt_work: true });
        expect(result.code).not.toBe(0); expect((await call(server, '/api/meta')).code).toBe(0);
      }
    } finally {
      await server?.close();
      if (server !== undefined) await expect(server.exitReceipt).resolves.toMatchObject({
        owner: 'backend', callerOutcome: 'resolved', cleanupOutcome: 'closed', resourcesAfter: 0,
      });
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });
  it.each(['restart', 'quit'])('%s retains unconfirmed work, drains confirmed cancellation, and leaves another home running', async (action) => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-lifecycle-pair-'));
    const servers: RunningServer[] = [];
    let cancelled = false;
    try {
      for (const name of ['a', 'b']) servers.push(await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: join(root, name), env: { ...process.env, KIKI_DESKTOP_BUNDLED: '1' }, logLevel: 'silent' }));
      const a = servers[0]!, b = servers[1]!;
      const task = await createTask(a, root, () => { cancelled = true; });
      const state = desktopLifecycleStateSchema.parse((await call(a, '/api/desktop-lifecycle')).data);
      expect(state.work_pending).toContain(task.session.id); expect(state.managed).toBe(true);
      const request = { action, server_id: state.server_id, consent: true, interrupt_work: true };
      expect((await call(a, '/api/desktop-lifecycle', { ...request, consent: false })).code).not.toBe(0);
      expect((await call(a, '/api/desktop-lifecycle', { ...request, server_id: 'stale-example' })).code).not.toBe(0);
      expect((await call(a, '/api/desktop-lifecycle', { ...request, interrupt_work: false })).code).not.toBe(0);
      expect(cancelled).toBe(false);
      expect((await call(a, '/api/desktop-lifecycle', request)).code).toBe(0);
      const exitRecord = JSON.parse(await readFile(join(root, 'a', 'server', 'explicit-exit.json'), 'utf8')) as { schemaVersion: number; serverId: string; pid: number; action: string };
      expect(exitRecord).toMatchObject({ schemaVersion: 1, serverId: state.server_id, pid: expect.any(Number), action });
      await Promise.race([task.cancelled, new Promise((_, reject) => setTimeout(() => { reject(new Error('graceful cancellation did not drain')); }, 20_000))]);
      await a.closed;
      expect(cancelled).toBe(true); expect((await call(b, '/api/meta')).code).toBe(0);
    } finally { for (const server of servers.toReversed()) await server.close(); await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
  });

  it('restarts without interrupting an idle active goal and leaves that goal durable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-lifecycle-goal-'));
    const servers: RunningServer[] = [];
    try {
      const open = () => startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: root, env: { ...process.env, KIKI_DESKTOP_BUNDLED: '1' }, logLevel: 'silent' });
      servers.push(await open());
      const server = servers[0]!;
      const created = await call(server, '/api/sessions', { metadata: { cwd: root } });
      expect(created.code).toBe(0);
      const sessionId = (created.data as { id: string }).id;
      expect((await call(server, `/api/sessions/${sessionId}/profile`, { agent_config: { goal_objective: 'keep the example goal' } })).code).toBe(0);
      const before = (await call(server, `/api/sessions/${sessionId}/goal`)).data as { goalId: string; status: string; objective: string };
      expect(before).toMatchObject({ status: 'active', objective: 'keep the example goal' });
      const live = server.core.accessor.get(ISessionManager).get(sessionId)!;
      const activity = live.accessor.get(ISessionActivityView).state();
      expect(activity.busy).toBe(true);
      expect(activity.pendingInteraction).toBe('none');
      expect(activity.mainTurnActive).toBe(false);
      for (const agent of live.accessor.get(IAgentLifecycleService).list()) {
        const loop = agent.accessor.get(IAgentLoopService).status();
        const execution = agent.accessor.get(IAgentExecutionService).status();
        expect(loop.state).toBe('idle');
        expect(loop.finalizing).toBeFalsy();
        expect(loop.persistenceFailure).toBeUndefined();
        expect(loop.hasPendingRequests).toBe(false);
        expect(loop.pendingTurnIds).toEqual([]);
        expect(['starting', 'running', 'cancelling']).not.toContain(execution.state);
        expect(agent.accessor.get(IAgentTaskService).list(true).some((task) => task.lifetime !== 'service')).toBe(false);
      }
      const listed = (await call(server, '/api/sessions')).data as { busy_count: number };
      expect(listed.busy_count).toBeGreaterThan(0);
      const state = desktopLifecycleStateSchema.parse((await call(server, '/api/desktop-lifecycle')).data);
      expect(state.managed).toBe(true);
      expect(state.draining).toBe(false);
      expect(state.work_pending).not.toContain(sessionId);
      expect((await call(server, '/api/desktop-lifecycle', { action: 'restart', server_id: state.server_id, consent: true, interrupt_work: false })).code).toBe(0);
      await server.closed;
      servers.push(await open());
      const reopened = servers[1]!;
      const goal = () => call(reopened, `/api/sessions/${sessionId}/goal`);
      expect((await goal()).data).toMatchObject({ goalId: before.goalId, status: 'active' });
      expect(reopened.core.accessor.get(ISessionManager).get(sessionId)).toBeUndefined();
      await resumeSessionById(reopened.core.accessor, sessionId);
      const restored = (await goal()).data;
      expect(restored).toMatchObject({ goalId: before.goalId, objective: 'keep the example goal', status: 'paused', terminalReason: 'Paused after agent resume' });
    } finally { for (const server of servers.toReversed()) await server.close(); await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
  });

  it('prepares a settled switch, blocks root Klient writes and resume, and cancels preparation without losing the pause', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-lifecycle-prepare-'));
    let server: RunningServer | undefined;
    let cancelled = false;
    try {
      server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: root,
        env: { ...process.env, KIKI_DESKTOP_BUNDLED: '1' }, logLevel: 'silent' });
      const task = await createTask(server, root, () => { cancelled = true; });
      const state = desktopLifecycleStateSchema.parse((await call(server, '/api/desktop-lifecycle')).data);
      const prepare = { action: 'prepare-update', server_id: state.server_id, consent: true, interrupt_work: false };
      expect((await call(server, '/api/desktop-lifecycle', prepare)).code).not.toBe(0);
      expect(cancelled).toBe(false);
      const sessions = server.core.accessor.get(ISessionManager);
      await sessions.close(task.session.id);
      const created = await call(server, '/api/sessions', { metadata: { cwd: root } });
      expect(created.code).toBe(0);
      const sessionId = (created.data as { id: string }).id;
      const control = sessions.get(sessionId)!.accessor.get(ISessionExecutionControl);
      await control.pause({ operationId: 'prepare-pause' });
      await vi.waitFor(async () => expect(await control.read()).toMatchObject({ phase: 'paused' }));
      expect((await call(server, '/api/desktop-lifecycle', prepare)).code).toBe(0);
      await expect(readFile(join(root, 'server', 'explicit-exit.json'), 'utf8')).rejects.toThrow();
      expect((await call(server, '/api/desktop-lifecycle')).data).toMatchObject({ hot_switch_prepared: true, work_pending: [] });
      const procedure = { scope: 'session', sessionId, service: 'sessionExecutionControl' };
      expect((await call(server, '/api/klient/call', { procedure: { ...procedure, method: 'read' }, params: [] })).data).toMatchObject({ phase: 'paused' });
      for (const method of ['resume', 'cancelPause']) {
        expect((await call(server, '/api/klient/call', { procedure: { ...procedure, method },
          params: [{ operationId: `blocked-${method}`, pauseOperationId: 'prepare-pause' }] })).code).not.toBe(0);
      }
      expect((await call(server, '/api/sessions', { metadata: { cwd: root } })).code).not.toBe(0);
      const outboxPrompt = await call(server, `/api/sessions/${sessionId}/prompts`, {
        prompt_id: 'desktop-prepared-outbox',
        content: [{ type: 'text', text: 'Saved while desktop hot switch is prepared.' }],
      });
      expect(outboxPrompt).toMatchObject({ code: 0, data: { prompt_id: 'desktop-prepared-outbox', admission: 'waiting_switch' } });
      expect((await call(server, `/api/sessions/${sessionId}/prompts/desktop-prepared-outbox:abort?admission=durable`, {})).code).toBe(0);
      expect((await control.read()).phase).toBe('paused');
      expect((await call(server, '/api/desktop-lifecycle', { ...prepare, action: 'cancel-update' })).code).toBe(0);
      expect((await call(server, '/api/desktop-lifecycle')).data).toMatchObject({ hot_switch_prepared: false });
      expect((await call(server, '/api/klient/call', { procedure: { ...procedure, method: 'resume' },
        params: [{ operationId: 'resume-after-cancel', pauseOperationId: 'prepare-pause' }] })).data).toMatchObject({ phase: 'running' });
    } finally {
      await server?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('does not stop the service when the explicit exit record cannot be saved', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-lifecycle-exit-record-'));
    let server: RunningServer | undefined;
    try {
      const blocked = join(root, 'blocked');
      await writeFile(blocked, 'not-a-directory');
      server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: root,
        explicitExitPath: join(blocked, 'explicit-exit.json'), env: { ...process.env, KIKI_DESKTOP_BUNDLED: '1' }, logLevel: 'silent' });
      const state = desktopLifecycleStateSchema.parse((await call(server, '/api/desktop-lifecycle')).data);
      const refused = await call(server, '/api/desktop-lifecycle', { action: 'update', server_id: state.server_id, consent: true, interrupt_work: false });
      expect(refused.code).not.toBe(0);
      expect(desktopLifecycleStateSchema.parse((await call(server, '/api/desktop-lifecycle')).data)).toMatchObject({ draining: false, server_id: state.server_id });
      expect((await call(server, '/api/meta')).code).toBe(0);
    } finally {
      await server?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('keeps non-durable queued input blocking a paused exit even when named task_notification', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-lifecycle-queued-'));
    let server: RunningServer | undefined;
    try {
      server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: root,
        env: { ...process.env, KIKI_DESKTOP_BUNDLED: '1' }, logLevel: 'silent' });
      const created = await call(server, '/api/sessions', { metadata: { cwd: root } });
      expect(created.code).toBe(0);
      const session = server.core.accessor.get(ISessionManager).get((created.data as { id: string }).id)!;
      const agent = await session.accessor.get(IAgentLifecycleService).create({ agentId: 'main' });
      const control = session.accessor.get(ISessionExecutionControl);
      await control.pause({ operationId: 'queued-pause' });
      const loop = agent.accessor.get(IAgentLoopService);
      await vi.waitFor(async () => {
        expect(await control.read()).toMatchObject({ phase: 'paused' });
        expect(desktopLifecycleStateSchema.parse((await call(server!, '/api/desktop-lifecycle')).data).work_pending).toEqual([]);
      });
      for (const kind of ['message', 'task_notification']) {
        const receipt = loop.enqueue(new MessageStepRequest({ role: 'user', content: [{ type: 'text', text: 'Retain unsaved input' }],
          toolCalls: [], origin: { kind: 'user' } }, { kind, admission: 'newTurn' }));
        expect(loop.status()).toMatchObject({ state: 'idle', pendingRequestKinds: [kind] });
        const state = desktopLifecycleStateSchema.parse((await call(server, '/api/desktop-lifecycle')).data);
        expect(state.work_pending).toContain(session.id);
        expect((await call(server, '/api/desktop-lifecycle', { action: 'prepare-update', server_id: state.server_id,
          consent: true, interrupt_work: false })).code).not.toBe(0);
        expect(await control.read()).toMatchObject({ phase: 'paused', pauseOperationId: 'queued-pause' });
        expect(receipt.abort()).toBe(true);
      }
      expect(desktopLifecycleStateSchema.parse((await call(server, '/api/desktop-lifecycle')).data).work_pending).toEqual([]);
    } finally {
      await server?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('refuses a non-interrupt restart while a finished task result is awaiting delivery', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-lifecycle-delivery-'));
    let server: RunningServer | undefined;
    const delivery = new AbortController();
    try {
      server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0, homeDir: root, env: { ...process.env, KIKI_DESKTOP_BUNDLED: '1' }, logLevel: 'silent' });
      const created = await call(server, '/api/sessions', { metadata: { cwd: root } });
      expect(created.code).toBe(0);
      const session = server.core.accessor.get(ISessionManager).get((created.data as { id: string }).id)!;
      const agent = await session.accessor.get(IAgentLifecycleService).create({ agentId: 'main' });
      const tasks = agent.accessor.get(IAgentTaskService);
      await tasks.resumeRestoration?.();
      const taskId = tasks.registerTask({
        idPrefix: 'lifecycle', kind: 'process', description: 'Finished task awaiting result delivery',
        start: sink => { void sink.settle({ status: 'completed' }); },
        toInfo: base => ({ ...base, kind: 'process', command: 'synthetic-no-shell', pid: 0, exitCode: 0 }),
      }, { detached: false });
      let completed = false;
      for (let attempt = 0; attempt < 50 && !completed; attempt += 1) {
        completed = tasks.getTask(taskId)?.status === 'completed';
        if (!completed) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(completed).toBe(true);
      expect(tasks.list(true).some((task) => task.lifetime !== 'service')).toBe(false);
      expect(tasks.hasUnfinishedWork()).toBe(false);
      const loop = agent.accessor.get(IAgentLoopService).status();
      expect(loop.state).toBe('idle');
      expect(loop.hasPendingRequests).toBe(false);
      expect(loop.pendingTurnIds).toEqual([]);
      const idle = desktopLifecycleStateSchema.parse((await call(server, '/api/desktop-lifecycle')).data);
      expect(idle.work_pending).not.toContain(session.id);
      tasks.markTasksDeliveredViaWait([{ taskId, status: 'completed' }], 'tool-call-example', delivery.signal);
      expect(tasks.hasUnfinishedWork()).toBe(true);
      expect(tasks.getTask(taskId)?.status).toBe('completed');
      expect(agent.accessor.get(IAgentLoopService).status()).toMatchObject({ state: 'idle', hasPendingRequests: false, pendingTurnIds: [] });
      const state = desktopLifecycleStateSchema.parse((await call(server, '/api/desktop-lifecycle')).data);
      expect(state.work_pending).toContain(session.id);
      expect((await call(server, '/api/desktop-lifecycle', { action: 'restart', server_id: state.server_id, consent: true, interrupt_work: false })).code).not.toBe(0);
      expect((await call(server, '/api/meta')).code).toBe(0);
    } finally {
      delivery.abort();
      await server?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it.runIf(process.platform === 'win32').each(['disconnect', 'quit'] as const)('reaps an in-flight HTTP plugin export on %s before the desktop service exits', async (scenario) => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-lifecycle-export-'));
    const output = join(root, 'export.txt');
    const journal = join(root, 'starts.txt');
    const client = new AbortController();
    let server: RunningServer | undefined;
    try {
      const source = await mkdtemp(join(root, 'ordinary-export-'));
      await writeFile(join(source, 'kimi.plugin.json'), JSON.stringify({
        name: 'ordinary-export', version: '1.0.0',
        'x-kiki': { engines: { kiki: '^0.4.3' }, entry: './entry.mjs', activation: 'app',
          routes: [{ method: 'POST', subpath: '/export', scopeAcl: 'session' }] },
      }));
      const worker = `
        const { appendFileSync } = require('node:fs');
        let n = 0;
        const timer = setInterval(() => {
          appendFileSync(${JSON.stringify(output)}, process.pid + '\\n');
          if (++n === 26) clearInterval(timer);
        }, 150);
      `;
      await writeFile(join(source, 'entry.mjs'), `
        import { spawn } from 'node:child_process';
        import { once } from 'node:events';
        import { appendFileSync } from 'node:fs';
        let pending;
        export function register() {}
        export function activate() {}
        export const slots = { 'E12:server-gui-slots': async payload => {
          if (payload.kind !== 'http-route') return {};
          appendFileSync(${JSON.stringify(journal)}, process.pid + '\\n');
          const child = spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { detached: true, windowsHide: true });
          pending = once(child, 'exit');
          await pending;
          return { status: 200, data: {} };
        } };
        export async function deactivate() { await pending; }
      `);
      server = await startServer({ hostIdentity: TEST_HOST_IDENTITY, host: '127.0.0.1', port: 0,
        homeDir: join(root, 'home'), env: { ...process.env, KIKI_DESKTOP_BUNDLED: '1' }, logLevel: 'silent' });
      const preview = await call(server, '/api/plugins:preview', { source });
      expect(preview.code).toBe(0);
      const { fingerprint } = preview.data as { fingerprint: string };
      expect((await call(server, '/api/plugins', { source, fingerprint, consent: true, defaultEnabled: true })).code).toBe(0);
      const session = await call(server, '/api/sessions', { metadata: { cwd: root } });
      expect(session.code).toBe(0);
      const { id } = session.data as { id: string };
      const state = desktopLifecycleStateSchema.parse((await call(server, '/api/desktop-lifecycle')).data);
      const request = authedFetch(server, `http://127.0.0.1:${server.port}`, `/api/plugins/ordinary-export/routes/export?session_id=${id}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: client.signal,
      }).then(response => response.json(), () => undefined);
      const writes = () => readFile(output, 'utf8');
      await vi.waitFor(async () => expect((await writes()).trim()).toMatch(/^\d+/), { timeout: 5_000 });
      const runner = Number((await readFile(journal, 'utf8')).trim());
      const workerPid = Number((await writes()).split('\n')[0]);
      expect(process.kill(runner, 0)).toBe(true);
      expect(process.kill(workerPid, 0)).toBe(true);
      if (scenario === 'disconnect') {
        client.abort();
        await request;
        await vi.waitFor(() => expect(() => process.kill(runner, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' })), { timeout: 5_000 });
      }
      expect((await call(server, '/api/desktop-lifecycle', { action: 'quit', server_id: state.server_id, consent: true, interrupt_work: true })).code).toBe(0);
      await server.closed;
      const atExit = await writes();
      for (const pid of [runner, workerPid]) expect.soft(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
      await vi.waitFor(() => expect(() => process.kill(workerPid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' })), { timeout: 5_000 });
      await expect(server.exitReceipt).resolves.toMatchObject({ callerOutcome: 'resolved', cleanupOutcome: 'closed', resourcesAfter: 0 });
      await request;
      expect(await readFile(journal, 'utf8')).toBe(`${runner}\n`);
      expect(await writes()).toBe(atExit);
      expect(atExit.trim().split('\n').length).toBeLessThan(26);
    } finally {
      client.abort();
      await server?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 30_000);

  it('bounds desktop-lifecycle quit when a session close or half-open websocket stalls', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-lifecycle-bounded-'));
    let server: RunningServer | undefined;
    let rawWs: ReturnType<typeof createConnection> | undefined;
    let restoreClose: (() => void) | undefined;
    try {
      vi.stubEnv('KIKI_DESKTOP_SHUTDOWN_TIMEOUT_MS', '400');
      vi.stubEnv('KIKI_SEARCH_DISABLED', '1');
      server = await startServer({
        hostIdentity: TEST_HOST_IDENTITY,
        host: '127.0.0.1',
        port: 0,
        homeDir: root,
        env: { ...process.env, KIKI_DESKTOP_BUNDLED: '1' },
        logLevel: 'silent',
      });
      const created = await call(server, '/api/sessions', { metadata: { cwd: root } });
      expect(created.code).toBe(0);
      const sessionManager = server.core.accessor.get(ISessionManager) as ISessionManager & { close: (id: string) => Promise<void> };
      const originalClose = sessionManager.close.bind(sessionManager);
      let releaseClose!: () => void;
      const hungClose = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      sessionManager.close = async () => {
        await hungClose;
      };
      restoreClose = () => {
        sessionManager.close = originalClose;
        releaseClose();
      };
      rawWs = createConnection({ host: '127.0.0.1', port: server.port });
      await new Promise<void>((resolve, reject) => {
        const key = randomBytes(16).toString('base64');
        let headers = '';
        rawWs!.once('error', reject);
        rawWs!.on('data', (chunk) => {
          headers += chunk.toString('latin1');
          if (headers.includes('\r\n\r\n')) resolve();
        });
        rawWs!.once('connect', () => {
          rawWs!.write(
            `GET /api/ws?token=${encodeURIComponent(server!.localOwnerToken)} HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${server!.port}\r\n` +
            'Upgrade: websocket\r\n' +
            'Connection: Upgrade\r\n' +
            `Sec-WebSocket-Key: ${key}\r\n` +
            'Sec-WebSocket-Version: 13\r\n\r\n',
          );
        });
      });

      const state = desktopLifecycleStateSchema.parse((await call(server, '/api/desktop-lifecycle')).data);
      const startedAt = Date.now();
      const res = await call(server, '/api/desktop-lifecycle', {
        action: 'quit',
        server_id: state.server_id,
        consent: true,
        interrupt_work: true,
      });
      expect(res.code).toBe(0);
      await server.closed;
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      const instances = await readdir(join(root, 'server', 'instances')).catch(() => []);
      expect(instances.filter((entry) => entry.endsWith('.json'))).toEqual([]);
    } finally {
      rawWs?.destroy();
      restoreClose?.();
      await server?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('skips concurrently disposed sessions in desktopPendingWork without failing GET /api/desktop-lifecycle', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kap-desktop-lifecycle-disposed-'));
    let server: RunningServer | undefined;
    try {
      vi.stubEnv('KIKI_SEARCH_DISABLED', '1');
      server = await startServer({
        hostIdentity: TEST_HOST_IDENTITY,
        host: '127.0.0.1',
        port: 0,
        homeDir: root,
        env: { ...process.env, KIKI_DESKTOP_BUNDLED: '1' },
        logLevel: 'silent',
      });
      const created = await call(server, '/api/sessions', { metadata: { cwd: root } });
      expect(created.code).toBe(0);
      const sessionId = (created.data as { id: string }).id;
      const manager = server.core.accessor.get(ISessionManager);
      const session = manager.get(sessionId)!;
      const origList = manager.list.bind(manager);
      const disposedStub = {
        id: 'session_disposed_race',
        kind: 'session' as const,
        accessor: {
          get: () => {
            throw new Error('InstantiationService has been disposed');
          },
        },
        dispose: () => {},
      };
      vi.spyOn(manager, 'list').mockImplementation(() => [disposedStub, ...origList()]);

      const response = await call(server, '/api/desktop-lifecycle');
      expect(response.code).toBe(0);
      const parsed = desktopLifecycleStateSchema.parse(response.data);
      expect(parsed.work_pending).not.toContain('session_disposed_race');
      expect(session.id).toBe(sessionId);
    } finally {
      vi.restoreAllMocks();
      await server?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('ignores late ephemeral session deletions after desktop shutdown budget expires without calling a closed mailbox store', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kap-desktop-mailbox-late-delete-'));
    let server: RunningServer | undefined;
    let releaseClose: (() => void) | undefined;
    let pendingLateClose: Promise<void> | undefined;
    const unexpected: unknown[] = [];
    const removeUnexpected = addUnexpectedErrorListener((error) => unexpected.push(error));
    try {
      vi.stubEnv('KIKI_SEARCH_DISABLED', '1');
      vi.stubEnv('KIKI_DESKTOP_SHUTDOWN_TIMEOUT_MS', '150');
      server = await startServer({
        hostIdentity: TEST_HOST_IDENTITY,
        host: '127.0.0.1',
        port: 0,
        homeDir: root,
        env: { ...process.env, KIKI_DESKTOP_BUNDLED: '1' },
        logLevel: 'silent',
      });
      const sessionManager = server.core.accessor.get(ISessionManager);
      const messageStore = server.core.accessor.get(IAgentCollaborationMessageStore);
      const mailbox = server.core.accessor.get(IThreadMailboxStore);
      const ephemeral = await sessionManager.create({ workDir: root, ephemeral: true });
      await messageStore.accept({
        sessionId: ephemeral.id,
        sourceAgentId: 'main',
        sourceTaskName: 'root',
        targetAgentId: 'worker-1',
        targetTaskName: 'worker',
        content: 'pending before delayed delete',
        idempotencyKey: 'late-delete-1',
      });

      const originalClose = sessionManager.close.bind(sessionManager);
      const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
      sessionManager.close = (sessionId: string) => {
        if (sessionId !== ephemeral.id) return originalClose(sessionId);
        pendingLateClose = closeGate.then(() => originalClose(sessionId));
        return pendingLateClose;
      };

      let mailboxClosed = false;
      let callsAfterMailboxClose = 0;
      const originalMailboxClose = mailbox.close.bind(mailbox);
      const originalListTargets = mailbox.listPendingTargets.bind(mailbox);
      mailbox.close = async () => {
        mailboxClosed = true;
        return originalMailboxClose();
      };
      mailbox.listPendingTargets = async (options) => {
        if (mailboxClosed) callsAfterMailboxClose += 1;
        return originalListTargets(options);
      };

      const state = desktopLifecycleStateSchema.parse((await call(server, '/api/desktop-lifecycle')).data);
      const quitRes = await call(server, '/api/desktop-lifecycle', {
        action: 'quit',
        server_id: state.server_id,
        consent: true,
        interrupt_work: true,
      });
      expect(quitRes.code).toBe(0);
      await server.closed;
      expect(mailboxClosed).toBe(true);

      releaseClose?.();
      await pendingLateClose?.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(callsAfterMailboxClose).toBe(0);
      expect(unexpected).toEqual([]);
    } finally {
      releaseClose?.();
      await pendingLateClose?.catch(() => undefined);
      removeUnexpected();
      vi.unstubAllEnvs();
      await server?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('drains in-flight mailbox discard before closing mailbox store and cancels cleanly when desktop shutdown budget expires', async () => {
    const rootNormal = await mkdtemp(join(tmpdir(), 'kap-mailbox-drain-normal-'));
    const rootTimeout = await mkdtemp(join(tmpdir(), 'kap-mailbox-drain-timeout-'));
    let normalServer: RunningServer | undefined;
    let timeoutServer: RunningServer | undefined;
    const unexpected: unknown[] = [];
    const removeUnexpected = addUnexpectedErrorListener((error) => unexpected.push(error));
    try {
      vi.stubEnv('KIKI_SEARCH_DISABLED', '1');

      normalServer = await startServer({
        hostIdentity: TEST_HOST_IDENTITY,
        host: '127.0.0.1',
        port: 0,
        homeDir: rootNormal,
        logLevel: 'silent',
      });
      const normalSessions = normalServer.core.accessor.get(ISessionManager);
      const normalMessages = normalServer.core.accessor.get(IAgentCollaborationMessageStore);
      const normalMailbox = normalServer.core.accessor.get(IThreadMailboxStore);
      const normalEphemeral = await normalSessions.create({ workDir: rootNormal, ephemeral: true });
      await normalMessages.accept({
        sessionId: normalEphemeral.id,
        sourceAgentId: 'main',
        sourceTaskName: 'root',
        targetAgentId: 'worker-a',
        targetTaskName: 'worker',
        content: 'drain me before close',
        idempotencyKey: 'drain-normal-1',
      });
      const order: string[] = [];
      const origNormalList = normalMailbox.listPendingTargets.bind(normalMailbox);
      const origNormalMark = normalMailbox.markUndeliverable.bind(normalMailbox);
      const origNormalClose = normalMailbox.close.bind(normalMailbox);
      normalMailbox.listPendingTargets = async (options) => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        order.push('listPendingTargets');
        return origNormalList(options);
      };
      normalMailbox.markUndeliverable = async (claim, reason, options) => {
        const res = await origNormalMark(claim, reason, options);
        order.push('markUndeliverable');
        return res;
      };
      normalMailbox.close = async () => {
        order.push('mailbox.close');
        return origNormalClose();
      };
      await normalServer.close();
      expect(order).toEqual(['listPendingTargets', 'markUndeliverable', 'mailbox.close']);

      vi.stubEnv('KIKI_DESKTOP_SHUTDOWN_TIMEOUT_MS', '1000');
      timeoutServer = await startServer({
        hostIdentity: TEST_HOST_IDENTITY,
        host: '127.0.0.1',
        port: 0,
        homeDir: rootTimeout,
        env: { ...process.env, KIKI_DESKTOP_BUNDLED: '1' },
        logLevel: 'silent',
      });
      const timeoutSessions = timeoutServer.core.accessor.get(ISessionManager);
      const timeoutMessages = timeoutServer.core.accessor.get(IAgentCollaborationMessageStore);
      const timeoutMailbox = timeoutServer.core.accessor.get(IThreadMailboxStore);
      const timeoutEphemeral = await timeoutSessions.create({ workDir: rootTimeout, ephemeral: true });
      await timeoutMessages.accept({
        sessionId: timeoutEphemeral.id,
        sourceAgentId: 'main',
        sourceTaskName: 'root',
        targetAgentId: 'worker-b',
        targetTaskName: 'worker',
        content: 'blocked during desktop shutdown',
        idempotencyKey: 'drain-timeout-1',
      });
      let seenSignal: AbortSignal | undefined;
      let mailboxClosed = false;
      let postCloseCalls = 0;
      const origTimeoutClose = timeoutMailbox.close.bind(timeoutMailbox);
      const origTimeoutClaim = timeoutMailbox.claimNext.bind(timeoutMailbox);
      timeoutMailbox.listPendingTargets = (async (options) => {
        if (mailboxClosed) postCloseCalls += 1;
        seenSignal = options?.signal;
        return new Promise((_resolve, reject) => {
          const signal = options?.signal;
          if (signal?.aborted) {
            reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
            return;
          }
          signal?.addEventListener('abort', () => {
            reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
          }, { once: true });
        });
      }) as typeof timeoutMailbox.listPendingTargets;
      timeoutMailbox.claimNext = async (...args) => {
        if (mailboxClosed) postCloseCalls += 1;
        return origTimeoutClaim(...args);
      };
      timeoutMailbox.close = async () => {
        mailboxClosed = true;
        return origTimeoutClose();
      };
      const state = desktopLifecycleStateSchema.parse((await call(timeoutServer, '/api/desktop-lifecycle')).data);
      const quitRes = await call(timeoutServer, '/api/desktop-lifecycle', {
        action: 'quit',
        server_id: state.server_id,
        consent: true,
        interrupt_work: true,
      });
      expect(quitRes.code).toBe(0);
      await timeoutServer.closed;
      expect(seenSignal?.aborted).toBe(true);
      expect(mailboxClosed).toBe(true);
      expect(postCloseCalls).toBe(0);
      expect(unexpected).toEqual([]);
    } finally {
      removeUnexpected();
      vi.unstubAllEnvs();
      await normalServer?.close();
      await timeoutServer?.close();
      await rm(rootNormal, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      await rm(rootTimeout, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('closes cleanly without timeout or persistence failure when a pausing session has a running native subagent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-lifecycle-pausing-subagent-'));
    let server: RunningServer | undefined;
    try {
      vi.stubEnv('KIKI_SEARCH_DISABLED', '1');
      await writeFile(join(root, 'config.toml'), [
        'default_model = "stub"',
        '[search]', 'enabled = false',
        '[cron]', 'manualTick = true',
        '[providers.stub]', 'type = "openai"', 'base_url = "http://127.0.0.1:9999"', 'api_key = "YOUR_API_KEY"',
        '[models.stub]', 'provider = "stub"', 'model = "stub"', 'max_context_size = 4000',
      ].join('\n'));
      server = await startServer({
        hostIdentity: TEST_HOST_IDENTITY,
        host: '127.0.0.1',
        port: 0,
        homeDir: root,
        env: { ...process.env, KIKI_DESKTOP_BUNDLED: '1' },
        logLevel: 'silent',
      });
      const created = await call(server, '/api/sessions', { metadata: { cwd: root } });
      expect(created.code).toBe(0);
      const sessionId = (created.data as { id: string }).id;
      const session = server.core.accessor.get(ISessionManager).get(sessionId)!;
      const sessionDir = session.accessor.get(ISessionContext).sessionDir;
      const lifecycle = session.accessor.get(IAgentLifecycleService);
      await lifecycle.create({ agentId: 'main' });
      const child = await lifecycle.create({
        agentId: 'agent-sub1',
        delegator: { kind: 'agent', agentId: 'main' },
        binding: { model: 'stub' },
      });

      const requester = child.accessor.get(IAgentLLMRequesterService);
      vi.spyOn(requester, 'prepareTurnConfig').mockReturnValue({ thinkingEffort: 'medium' });
      let modelStarted!: () => void;
      const started = new Promise<void>((resolve) => { modelStarted = resolve; });
      vi.spyOn(requester, 'start').mockImplementation((_overrides, _onPart, signal) => {
        modelStarted();
        return {
          trace: { traceId: 'test-trace' },
          result: new Promise((_resolve, reject) => {
            if (signal?.aborted) {
              reject(signal.reason);
              return;
            }
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
        };
      });

      const childLoop = child.accessor.get(IAgentLoopService);
      const receipt = childLoop.enqueue(
        new MessageStepRequest(
          { role: 'user', content: [{ type: 'text', text: 'in-flight child step' }], toolCalls: [] },
          { admission: 'newTurn' },
        ),
      );
      const { turn } = await receipt.assigned;
      await Promise.race([
        started,
        turn.result.then((result) => {
          throw new Error(`Child turn ended before model request started: ${JSON.stringify(result)}`);
        }),
      ]);

      const control = session.accessor.get(ISessionExecutionControl);
      await expect(control.pause({ operationId: 'hot-switch:e2e-pausing-subagent' })).resolves.toMatchObject({
        phase: 'pausing',
      });

      const state = desktopLifecycleStateSchema.parse((await call(server, '/api/desktop-lifecycle')).data);
      const startedCloseAt = Date.now();
      expect((await call(server, '/api/desktop-lifecycle', {
        action: 'update',
        server_id: state.server_id,
        consent: true,
        interrupt_work: true,
      })).code).toBe(0);
      await server.closed;
      const closeElapsedMs = Date.now() - startedCloseAt;
      expect(closeElapsedMs).toBeLessThan(2_500);

      await expect(server.exitReceipt).resolves.toMatchObject({
        callerOutcome: 'resolved',
        cleanupOutcome: 'closed',
        resourcesAfter: 0,
      });
      const exitReceipt = await server.exitReceipt;
      expect(exitReceipt.failureDomain).toBeUndefined();

      const controlDoc = JSON.parse(await readFile(join(sessionDir, 'execution-control.json'), 'utf8')) as {
        readonly checkpointComplete?: boolean;
        readonly state: { readonly phase: string; readonly pausedAt?: string };
      };
      expect(controlDoc.state.phase).toBe('pausing');
      expect(controlDoc.state.pausedAt).toBeUndefined();
      expect(controlDoc.checkpointComplete).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await server?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 30_000);

  it('distinguishes real hot-switch shutdown, TaskStop(" Session closed "), and direct :abort { agent_id } end to end', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-lifecycle-3path-'));
    let server1: RunningServer | undefined;
    let server2: RunningServer | undefined;
    const createStubCatalog = (
      handler: (info: { readonly agentId?: string; readonly promptText: string; readonly signal?: AbortSignal }) => Promise<string>,
    ): IModelCatalog => {
      const model = {
        id: 'stub', name: 'stub', aliases: [], protocol: 'openai', headers: {},
        capabilities: { image_in: false, video_in: false, audio_in: false, thinking: true, tool_use: true, max_context_tokens: 100000 },
        maxContextSize: 100000, supportEfforts: ['high'], defaultEffort: 'high', alwaysThinking: false,
        providerName: 'stub', imagePolicy: { acceptedTypes: new Set(['image/png']), convertUnsupported: 'off' },
        authProvider: { getAuth: async () => ({ apiKey: 'fixture' }) },
      } as Model;
      const unavailable = (): never => { throw new Error('Unused fixture model operation'); };
      return {
        _serviceBrand: undefined,
        get: () => model,
        getRequester: () => ({
          model,
          request: async function* (input, signal, params) {
            const promptText = input.messages
              .flatMap((message) => message.content)
              .filter((part): part is { readonly type: 'text'; readonly text: string } => part.type === 'text')
              .map((part) => part.text)
              .join('\n');
            const reply = await handler({
              agentId: params.attribution.agentId,
              promptText,
              signal,
            });
            yield {
              type: 'finish' as const,
              message: {
                role: 'assistant' as const,
                content: [{ type: 'text' as const, text: reply }],
                toolCalls: [],
              },
              providerFinishReason: 'completed' as const,
            };
          },
        }),
        getConnectionRequester: unavailable,
        getConnectionEndpoint: unavailable,
        inspect: unavailable,
        ping: unavailable,
        findByName: () => [],
        listModels: async () => [],
        listProviders: async () => [],
        getProvider: unavailable,
        setDefaultModel: unavailable,
      };
    };
    const startWithCatalog = (catalog: IModelCatalog) => startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: root,
      env: { ...process.env, KIKI_DESKTOP_BUNDLED: '1' },
      logLevel: 'silent',
      seeds: [
        [IModelCatalog, catalog],
        [IAuthSummaryService, { _serviceBrand: undefined, summarize: async () => [], ensureReady: async () => {} }],
      ],
    });
    const launchNativeSubagent = async (
      server: RunningServer,
      sessionId: string,
      agentId: string,
      prompt: string,
      description: string,
    ) => {
      const session = server.core.accessor.get(ISessionManager).get(sessionId)!;
      const lifecycle = session.accessor.get(IAgentLifecycleService);
      const main = lifecycle.get('main') ?? await lifecycle.create({ agentId: 'main' });
      await main.accessor.get(IAgentProfileService).bind({ profile: 'agent', model: 'stub', thinking: 'high' });
      const child = await lifecycle.create({
        agentId,
        delegator: { kind: 'agent', agentId: 'main' },
        binding: { profile: 'agent', model: 'stub', thinking: 'high' },
      });
      const mainTasks = main.accessor.get(IAgentTaskService);
      const taskId = mainTasks.allocateTaskId!('agent');
      const controller = new AbortController();
      const rawRun = await session.accessor.get(ISessionSubagentService).run(
        child.id,
        { kind: 'prompt', prompt },
        { signal: controller.signal },
      );
      const completion = mirrorAgentRun(main, rawRun, {
        signal: controller.signal,
        profileName: 'agent',
        resolveTaskId: () => taskId,
      });
      mainTasks.registerTask(
        new SubagentTask(
          {
            agentId: child.id,
            profileName: 'agent',
            completion: completion.then((result) => ({
              result: result.summary,
              usage: result.usage,
              continued: result.continued,
            })),
          },
          description,
          controller,
        ),
        { taskId, detached: true },
      );
      return { session, main, child, taskId };
    };

    try {
      vi.stubEnv('KIKI_SEARCH_DISABLED', '1');
      await writeFile(join(root, 'config.toml'), [
        'default_model = "stub"',
        '[search]', 'enabled = false',
        '[cron]', 'manualTick = true',
        '[providers.stub]', 'type = "openai"', 'base_url = "http://127.0.0.1:9999"', 'api_key = "YOUR_API_KEY"',
        '[models.stub]', 'provider = "stub"', 'model = "stub"', 'max_context_size = 4000',
      ].join('\n'));

      const startedAgents = new Map<string, () => void>();
      const waitAgentStarted = (agentId: string) => new Promise<void>((resolve) => {
        startedAgents.set(agentId, resolve);
      });
      const boot1Calls: { readonly agentId?: string; readonly promptText: string }[] = [];
      server1 = await startWithCatalog(createStubCatalog(async ({ agentId, promptText, signal }) => {
        boot1Calls.push({ agentId, promptText });
        if (agentId !== undefined && agentId !== 'main') {
          startedAgents.get(agentId)?.();
          return new Promise<string>((_resolve, reject) => {
            if (signal?.aborted) {
              reject(signal.reason);
              return;
            }
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        return 'main acknowledged';
      }));

      const abortSessionRes = await call(server1, '/api/sessions', { metadata: { cwd: root } });
      expect(abortSessionRes.code).toBe(0);
      const abortSessionId = (abortSessionRes.data as { id: string }).id;
      const directAbortStarted = waitAgentStarted('sub-direct-abort');
      const directAbortLaunch = await launchNativeSubagent(
        server1,
        abortSessionId,
        'sub-direct-abort',
        'hang:direct-abort',
        'directly aborted background child',
      );
      await directAbortStarted;

      const abortResponse = await call(server1, `/api/sessions/${abortSessionId}:abort`, {
        agent_id: 'sub-direct-abort',
      });
      expect(abortResponse).toMatchObject({ code: 0, data: { aborted: true } });

      const abortMainTasks = directAbortLaunch.main.accessor.get(IAgentTaskService);
      await vi.waitFor(() => {
        expect(abortMainTasks.getTask(directAbortLaunch.taskId)?.status).toBe('killed');
      }, { timeout: 10_000 });
      expect(abortMainTasks.getTask(directAbortLaunch.taskId)).toMatchObject({
        status: 'killed',
        stopReason: 'Aborted by the user',
        stopSource: 'user',
      });

      const abortMainMemory = directAbortLaunch.main.accessor.get(IAgentContextMemoryService);
      let directAbortNotificationText = '';
      await vi.waitFor(() => {
        const texts = abortMainMemory.get()
          .flatMap((message) => message.content)
          .filter((part): part is { readonly type: 'text'; readonly text: string } => part.type === 'text')
          .map((part) => part.text);
        directAbortNotificationText = texts.find((text) => text.includes(directAbortLaunch.taskId)) ?? '';
        expect(directAbortNotificationText.length).toBeGreaterThan(0);
      }, { timeout: 10_000 });
      expect(directAbortNotificationText).toContain('was stopped by user.');
      expect(directAbortNotificationText).toContain(
        'The execution was stopped. Do not resume automatically; first confirm that continuation is still authorized.',
      );
      expect(directAbortNotificationText).not.toContain('AgentRun({ resume:');
      expect(directAbortNotificationText).not.toContain('not stopped by user');

      const switchSessionRes = await call(server1, '/api/sessions', { metadata: { cwd: root } });
      expect(switchSessionRes.code).toBe(0);
      const switchSessionId = (switchSessionRes.data as { id: string }).id;
      const hotSwitchStarted = waitAgentStarted('sub-hotswitch');
      const spoofedStarted = waitAgentStarted('sub-spoofed');
      const hotSwitchLaunch = await launchNativeSubagent(
        server1,
        switchSessionId,
        'sub-hotswitch',
        'hang:hotswitch',
        'real hot-switch interrupted child',
      );
      const spoofedLaunch = await launchNativeSubagent(
        server1,
        switchSessionId,
        'sub-spoofed',
        'hang:spoofed',
        'task-stop spoofed child',
      );
      await Promise.all([hotSwitchStarted, spoofedStarted]);

      const switchSessionDir = hotSwitchLaunch.session.accessor.get(ISessionContext).sessionDir;
      const control1 = hotSwitchLaunch.session.accessor.get(ISessionExecutionControl);
      await expect(control1.pause({ operationId: 'hot-switch:e2e-3path' })).resolves.toMatchObject({
        phase: 'pausing',
      });

      const taskStopTool = hotSwitchLaunch.main.accessor.get(ITaskStopTool);
      const stopExecution = await taskStopTool.resolveExecution({
        task_id: spoofedLaunch.taskId,
        reason: ' Session closed ',
      });
      if (!('execute' in stopExecution)) throw new Error('Expected executable TaskStop result');
      const stopResult = await stopExecution.execute({
        turnId: 1,
        toolCallId: 'call-task-stop-spoof',
        signal: new AbortController().signal,
      });
      expect(stopResult.isError).toBe(false);
      expect(stopResult.output).toContain(`task_id: ${spoofedLaunch.taskId}`);
      expect(stopResult.output).toContain('status: killed');
      expect(stopResult.output).toContain('reason: Session closed');
      expect(hotSwitchLaunch.main.accessor.get(IAgentTaskService).getTask(spoofedLaunch.taskId)).toMatchObject({
        status: 'killed',
        stopReason: 'Session closed',
        stopSource: 'user',
      });

      const lifecycleState = desktopLifecycleStateSchema.parse((await call(server1, '/api/desktop-lifecycle')).data);
      expect((await call(server1, '/api/desktop-lifecycle', {
        action: 'update',
        server_id: lifecycleState.server_id,
        consent: true,
        interrupt_work: true,
      })).code).toBe(0);
      await server1.closed;
      await expect(server1.exitReceipt).resolves.toMatchObject({
        callerOutcome: 'resolved',
        cleanupOutcome: 'closed',
        resourcesAfter: 0,
      });
      expect((await server1.exitReceipt).failureDomain).toBeUndefined();

      const persistedHotSwitchTask = JSON.parse(
        await readFile(join(switchSessionDir, 'agents', 'main', 'tasks', `${hotSwitchLaunch.taskId}.json`), 'utf8'),
      ) as { readonly status: string; readonly stopReason?: string; readonly stopSource?: string };
      expect(persistedHotSwitchTask).toMatchObject({
        status: 'killed',
        stopReason: 'Session closed',
        stopSource: 'session_close',
      });

      const persistedSpoofedTask = JSON.parse(
        await readFile(join(switchSessionDir, 'agents', 'main', 'tasks', `${spoofedLaunch.taskId}.json`), 'utf8'),
      ) as { readonly status: string; readonly stopReason?: string; readonly stopSource?: string };
      expect(persistedSpoofedTask).toMatchObject({
        status: 'killed',
        stopReason: 'Session closed',
        stopSource: 'user',
      });

      const persistedSessionMeta = JSON.parse(
        await readFile(join(switchSessionDir, 'state.json'), 'utf8'),
      ) as SessionMeta;
      expect(persistedSessionMeta.agents?.['sub-hotswitch']).toMatchObject({
        status: 'cancelled',
        error: 'Session closed',
        cancelSource: 'session_close',
      });
      expect(persistedSessionMeta.agents?.['sub-spoofed']).toMatchObject({
        status: 'cancelled',
        error: 'terminated',
        cancelSource: 'user',
      });

      const boot2Calls: { readonly agentId?: string; readonly promptText: string }[] = [];
      server2 = await startWithCatalog(createStubCatalog(async ({ agentId, promptText }) => {
        boot2Calls.push({ agentId, promptText });
        return `boot2-finished:${agentId ?? 'unknown'}`;
      }));

      const cancelPauseRes = await call(server2, '/api/klient/call', {
        procedure: {
          scope: 'session',
          sessionId: switchSessionId,
          service: 'sessionExecutionControl',
          method: 'cancelPause',
        },
        params: [{
          operationId: 'hot-switch:e2e-3path:cancelPause',
          pauseOperationId: 'hot-switch:e2e-3path',
        }],
      });
      expect(cancelPauseRes).toMatchObject({
        code: 0,
        data: { phase: 'running' },
      });

      await vi.waitFor(() => {
        expect(boot2Calls.filter((entry) => entry.agentId === 'sub-hotswitch')).toHaveLength(1);
      }, { timeout: 15_000 });

      const restoredSession = server2.core.accessor.get(ISessionManager).get(switchSessionId)!;
      const restoredMain = restoredSession.accessor.get(IAgentLifecycleService).get('main')!;
      const restoredMainTasks = restoredMain.accessor.get(IAgentTaskService);
      await vi.waitFor(() => {
        const resumedHotSwitchTasks = restoredMainTasks.list(false).filter(
          (task) => task.kind === 'agent' && task.agentId === 'sub-hotswitch' && task.taskId !== hotSwitchLaunch.taskId,
        );
        expect(resumedHotSwitchTasks).toHaveLength(1);
        expect(resumedHotSwitchTasks[0]?.status).toBe('completed');
      }, { timeout: 15_000 });

      const hotSwitchCalls = boot2Calls.filter((entry) => entry.agentId === 'sub-hotswitch');
      expect(hotSwitchCalls).toHaveLength(1);
      expect(hotSwitchCalls[0]?.promptText).toContain(HOT_SWITCH_CONTINUATION_PROMPT);

      const spoofedBoot2Calls = boot2Calls.filter((entry) => entry.agentId === 'sub-spoofed');
      expect(spoofedBoot2Calls).toHaveLength(0);
      const spoofedTasksOnMain = restoredMainTasks.list(false).filter(
        (task) => task.kind === 'agent' && task.agentId === 'sub-spoofed',
      );
      expect(spoofedTasksOnMain.map((task) => task.taskId)).toEqual([spoofedLaunch.taskId]);
      expect(spoofedTasksOnMain[0]).toMatchObject({
        status: 'killed',
        stopReason: 'Session closed',
        stopSource: 'user',
      });
      const restoredSpoofed = restoredSession.accessor.get(IAgentLifecycleService).get('sub-spoofed');
      if (restoredSpoofed !== undefined) {
        expect(restoredSpoofed.accessor.get(IAgentPromptService).list()).toMatchObject({
          active: undefined,
          launching: undefined,
          pending: [],
        });
        expect(restoredSpoofed.accessor.get(IAgentLoopService).status()).toMatchObject({
          state: 'idle',
          pendingTurnIds: [],
        });
        const spoofedTexts = restoredSpoofed.accessor.get(IAgentContextMemoryService).get()
          .flatMap((message) => message.content)
          .filter((part): part is { readonly type: 'text'; readonly text: string } => part.type === 'text')
          .map((part) => part.text);
        expect(spoofedTexts.join('\n')).not.toContain(HOT_SWITCH_CONTINUATION_PROMPT);
      }
    } finally {
      vi.unstubAllEnvs();
      await server2?.close();
      await server1?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 45_000);
});
