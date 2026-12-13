import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  bootstrap, logSeed, resolveLoggingConfig, IAgentLifecycleService, IAgentProfileService,
  IAgentRuntimeService, IAgentScopeContext, IAppendLogStore, IConfigService, IThreadMailboxStore,
  ISessionDispatchService, ISessionManager, AGENT_WIRE_RECORD_KEY, type WireRecord,
} from '#/index';
import { IAgentModelSwitchService } from '#/agent/modelSwitch/modelSwitch';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { ISessionExecutionControl } from '#/session/executionControl/executionControl';
import { ISessionSubagentService } from '#/session/subagent/subagent';
import { SUBAGENT_RELEASE_GRACE_MS, isReleasable } from '#/session/subagent/subagentService';
import { deferred } from '../../deferred';
import { stubClientIdentity } from '../../app/bootstrap/stubs';

it('retains a branch through a queued and preparing switch alone but evicts idle branches', async () => {
  const home = await mkdtemp(join(tmpdir(), 'branch-switch-'));
  const workDir = join(home, 'project');
  try {
    await mkdir(workDir);
    await writeFile(join(home, 'config.toml'), `default_model = "old"
[providers.stub]
type = "openai"
api_key = "stub"
[models.old]
provider = "stub"
model = "old"
max_context_size = 200000
[models.new]
provider = "stub"
model = "new"
max_context_size = 200000
`);
    const { app } = bootstrap({ homeDir: home, osHomeDir: home, cwd: workDir, clientIdentity: stubClientIdentity, env: {} },
      logSeed(resolveLoggingConfig({ homeDir: home, env: {} })));
    const gate = deferred<void>();
    try {
      await app.accessor.get(IConfigService).ready;
      const sessions = app.accessor.get(ISessionManager);
      const session = await sessions.create({ workDir, mainAgentBinding: { profile: 'agent', model: 'old' } });
      const lifecycle = session.accessor.get(IAgentLifecycleService);
      const parent = await lifecycle.create({ agentId: 'main' });
      const branch = () => lifecycle.create({ delegator: { kind: 'agent', agentId: parent.id },
        labels: { branch: 'true' }, binding: { profile: 'agent', model: 'old' } });
      const switching = await branch();
      const idle = await branch();
      const control = session.accessor.get(ISessionExecutionControl);
      await control.pause({ operationId: 'pause' });
      await vi.waitFor(() => { expect(control.isDurablyPaused()).toBe(true); });
      const prompts = switching.accessor.get(IAgentPromptService);
      const operationId = 'switch-only';
      const receipt = await prompts.switchModel({ operationId, model: 'new', mode: 'fresh' });
      expect(receipt.state).toBe('pending');
      expect(prompts.list()).toMatchObject({ active: undefined, launching: undefined, pending: [] });
      const releases = session.accessor.get(ISessionSubagentService);
      const advanceGrace = (...ids: string[]) => {
        const leases = ids.map(id => releases.retain(id));
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          for (const lease of leases) lease.dispose();
          vi.advanceTimersByTime(SUBAGENT_RELEASE_GRACE_MS - 1);
          for (const id of ids) expect(lifecycle.get(id)).toBeDefined();
          vi.advanceTimersByTime(1);
        } finally {
          vi.useRealTimers();
        }
      };
      advanceGrace(switching.id, idle.id);
      expect(lifecycle.get(idle.id)).toBeUndefined();
      expect(lifecycle.get(switching.id)).toBe(switching);
      const entered = deferred<void>();
      switching.accessor.get(IAgentModelSwitchService).hooks.onDidCommitContextWindow.register('wait-for-switch', async (_, next) => {
        entered.resolve();
        await gate.promise;
        await next();
      });
      await control.resume({ operationId: 'resume', pauseOperationId: 'pause' });
      await entered.promise;
      expect(prompts.getModelSwitch(operationId)?.state).toBe('preparing');
      expect(isReleasable(switching)).toBe(false);
      advanceGrace(switching.id);
      expect(lifecycle.get(switching.id)).toBe(switching);
      gate.resolve();
      await vi.waitFor(() => { expect(isReleasable(switching)).toBe(true); });
      expect(prompts.getModelSwitch(operationId)?.state).toBe('completed');
      advanceGrace(switching.id);
      expect(lifecycle.get(switching.id)).toBeUndefined();
      await sessions.close(session.id);
    } finally {
      gate.resolve();
      await app.accessor.get(IThreadMailboxStore).close();
      await app.dispose();
    }
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
}, 60_000);

it('releases completed siblings while their parent stays live and resumes their durable conversation', async () => {
  const home = await mkdtemp(join(tmpdir(), 'child-release-'));
  const workDir = join(home, 'project');
  const requests: string[] = [];
  const provider = createServer((request, response) => {
    void text(request).then((body) => {
      requests.push(body);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify({
        id: 'chatcmpl-child',
        choices: [{ index: 0, delta: { content: 'Finished the assigned work.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })}\n\ndata: [DONE]\n\n`);
    }).catch((error: Error) => { response.destroy(error); });
  });
  try {
    await mkdir(workDir);
    await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
    await writeFile(join(home, 'config.toml'), `default_model = "stub"
[providers.stub]
type = "openai"
base_url = "http://127.0.0.1:${address.port}/v1"
api_key = "stub"
[models.stub]
provider = "stub"
model = "stub"
max_context_size = 100000
`);
    const { app } = bootstrap({ homeDir: home, osHomeDir: home, cwd: workDir, clientIdentity: stubClientIdentity,
      env: { KIKI_SUBAGENT_RELEASE_GRACE_MS: '200' } }, logSeed(resolveLoggingConfig({ homeDir: home, env: {} })));
    try {
      await app.accessor.get(IConfigService).ready;
      const sessions = app.accessor.get(ISessionManager);
      const session = await sessions.create({ workDir, mainAgentBinding: { profile: 'agent', model: 'stub' } });
      const lifecycle = session.accessor.get(IAgentLifecycleService);
      const parent = await lifecycle.create({ agentId: 'main' });
      const dispatch = session.accessor.get(ISessionDispatchService);
      const delegator = { kind: 'agent', agentId: parent.id } as const;
      const disposed = new Set<string>();
      const subscription = lifecycle.onDidDispose(id => disposed.add(id));
      const signal = new AbortController().signal;
      try {
        const children: { id: string; message: string; scope: string; turnId: number }[] = [];
        for (const message of ['Review the first sample.', 'Review the second sample.']) {
          const run = await dispatch.launch({ delegator, requesterAgentId: parent.id, profileName: 'general',
            modelAlias: 'stub', runtime: parent.accessor.get(IAgentRuntimeService).inspect(), message, workDir, signal });
          const started = await run.started;
          const scope = run.child.agent.accessor.get(IAgentScopeContext).scope();
          expect((await started.completion).summary).toContain('Finished the assigned work.');
          children.push({ id: run.child.agentId, message, scope, turnId: started.turn.id });
        }
        await vi.waitFor(() => expect([...disposed].toSorted()).toEqual(children.map(c => c.id).toSorted()), { timeout: 5000 });
        for (const child of children) {
          expect(lifecycle.get(child.id)).toBeUndefined();
          const records = [];
          for await (const record of app.accessor.get(IAppendLogStore).read<WireRecord>(child.scope, AGENT_WIRE_RECORD_KEY)) records.push(record);
          expect(records).toContainEqual(expect.objectContaining({ type: 'turn.ended', turnId: child.turnId, reason: 'completed' }));
          expect(JSON.stringify(records)).toContain(child.message);
          expect(JSON.stringify(records)).toContain('Finished the assigned work.');
        }
        const first = children[0]!;
        const restored = await dispatch.resolveOwnedChild(delegator, first.id);
        expect(restored.agent.accessor.get(IAgentProfileService).data()).toMatchObject({ profileName: 'general', modelAlias: 'stub' });
        const next = await dispatch.runOnExisting(restored, 'Continue the first review.', { requesterAgentId: parent.id, signal });
        const continuation = await next.started;
        expect(continuation.turn.id).toBe(first.turnId + 1);
        expect((await continuation.completion).summary).toContain('Finished the assigned work.');
        const resumedRequest = requests.find(body => body.includes('Continue the first review.'));
        expect(resumedRequest).toContain(first.message);
        expect(resumedRequest).toContain('Finished the assigned work.');
        expect(lifecycle.get('main')).toBe(parent);
        expect(disposed.has('main')).toBe(false);
      } finally {
        subscription.dispose();
        await sessions.close(session.id);
      }
    } finally {
      await app.accessor.get(IThreadMailboxStore).close();
      await app.dispose();
    }
  } finally {
    await new Promise<void>(resolve => provider.close(() => resolve()));
    await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
}, 60_000);
