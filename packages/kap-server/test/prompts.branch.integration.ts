import {
  IAgentContextMemoryService, IAgentLifecycleService, IAgentLLMRequesterService, IAgentLoopService,
  IAgentProfileService, IAgentPromptService, IModelCatalogMutationService, getLiveSessionById,
} from '@kiki/agent-core-v2';
import { ErrorCode } from '@kiki/protocol';
import { describe, expect, it, vi } from 'vitest';
import { promiseGate, usePromptFixture } from './helpers/promptFixture';
import { solidPng } from './helpers/png';

describe('branch prompt queue', () => {
  const fixture = usePromptFixture();
  const { call } = fixture;

  it('keeps same-ID queues independent and moves a prompt across a reserved model-switch slot in drain order', async () => {
    const models = fixture.server!.core.accessor.get(IModelCatalogMutationService);
    await models.updateModel('stub', { max_context_size: 100000 });
    await models.updateModel('stub-alt', { max_context_size: 100000 });
    const id = await fixture.createSession(fixture.home!);
    const root = `/api/sessions/${id}`;
    await fixture.createHeldMainAgent(id);
    const lifecycle = getLiveSessionById(fixture.server!.core.accessor, id)!.accessor.get(IAgentLifecycleService);
    const main = lifecycle.get('main')!;
    const created = await call<{ agent_id: string }>('POST', `${root}:branch`, { seed: 'verbatim' });
    expect(created.body.code, created.body.msg).toBe(0);
    const branch = lifecycle.get(created.body.data.agent_id)!;
    const queue = branch.accessor.get(IAgentPromptService);
    const profile = branch.accessor.get(IAgentProfileService);
    const gate = promiseGate<void>();
    const drained: string[] = [];
    branch.accessor.get(IAgentLoopService).hooks.onWillBeginStep.register('observe-branch-turn', async () => {
      await gate.promise;
      drained.push(`${queue.list().active?.id}:${profile.getModel()}`);
    });
    vi.spyOn(branch.accessor.get(IAgentLLMRequesterService), 'start').mockReturnValue({
      trace: { traceId: 'branch-queue' },
      result: Promise.resolve({ message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], toolCalls: [] },
        usage: { inputOther: 1, output: 1, inputCacheRead: 0, inputCacheCreation: 0 }, providerFinishReason: 'completed' }),
    });
    const submit = async (agent_id: string, prompt_id: string) => {
      const result = await call('POST', `${root}/prompts`, { agent_id, prompt_id, delivery_mode: 'queue', content: [{ type: 'text', text: `${agent_id}-${prompt_id}` }] });
      expect(result.body.code, result.body.msg).toBe(0);
    };
    const action = (name: string, body: unknown) => call('POST', `${root}/prompts/p1:${name}?agent_id=${branch.id}`, body);
    try {
      for (const agent of [main, branch]) {
        await submit(agent.id, 'active');
        await submit(agent.id, 'p1');
        const switched = await call('POST', `${root}/agents/${agent.id}/model-switches`, { operationId: 'switch', model: 'stub-alt', mode: 'direct' });
        expect(switched.body.data).toMatchObject({ state: 'pending' });
        await submit(agent.id, 'p2');
      }
      const mainQueue = main.accessor.get(IAgentPromptService);
      const before = mainQueue.list();
      expect((await action('hold', { held: true })).body.data).toEqual({ prompt_id: 'p1', held: true });
      const uploaded = await fixture.uploadFile(solidPng(8, 8), 'image/png', 'test.png');
      const replacement = await action('replace', { content: [
        { type: 'text', text: 'edited' }, { type: 'image', source: { kind: 'file', file_id: uploaded.id } },
      ], replace_attachments: true });
      expect(replacement.body.code, replacement.body.msg).toBe(0);
      expect(replacement.body.data).toMatchObject({ agent_id: branch.id, revision: 1, content: [{ type: 'text', text: 'edited' }, { type: 'text', text: expect.stringContaining('test.png') }, { type: 'image', source: { kind: 'session_media', file_id: uploaded.id } }] });
      expect((await action('timing', { append_timing: 'tasks_done', expected_revision: 1 })).body.data)
        .toMatchObject({ agent_id: branch.id, append_timing: 'tasks_done', revision: 2 });
      expect((await action('timing', { append_timing: 'agent_idle', expected_revision: 1 })).body.code).toBe(ErrorCode.VALIDATION_FAILED);
      const order = ['\u0000model-switch:switch', 'p1', 'p2'];
      expect((await action('move', { target_index: 1 })).body.data).toMatchObject({ queued_prompt_ids: order });
      expect(queue.list().pending.map((item) => item.queueIndex)).toEqual([1, 2]);
      expect(mainQueue.list()).toEqual(before);
      gate.resolve();
      await vi.waitFor(() => { expect(queue.getModelSwitch('switch')?.state).toBe('completed'); }, { timeout: 5000 });
      expect(queue.list().pending.map((item) => item.id)).toEqual(['p1', 'p2']);
      expect((await action('hold', { held: false })).body.code).toBe(0);
      await vi.waitFor(() => { expect(queue.lookup('p2')?.phase).toBe('terminal'); }, { timeout: 5000 });
      expect(drained[0]).toBe('active:stub');
      expect(drained[1]).toBe('p1:stub-alt');
      expect(branch.accessor.get(IAgentContextMemoryService).get().filter((item) => item.role === 'user' && item.origin?.kind === 'user').map((item) => item.id))
        .toEqual(['active', 'p1', 'p2']);
      expect(mainQueue.list()).toEqual(before);
      expect((await call('POST', `${root}/prompts/p1:move`, { target_index: 1 })).body.data).toMatchObject({ queued_prompt_ids: order });
    } finally {
      gate.resolve();
    }
  });

  it('denies worker queue edits, restricted tokens and contradictory targeting or delivery selectors', async () => {
    const id = await fixture.createSession(fixture.home!);
    const root = `/api/sessions/${id}`;
    await fixture.createHeldMainAgent(id);
    const lifecycle = getLiveSessionById(fixture.server!.core.accessor, id)!.accessor.get(IAgentLifecycleService);
    const worker = await lifecycle.fork('main');
    const { body: created } = await call<{ agent_id: string }>('POST', `${root}:branch`, { seed: 'fresh' });
    const branchId = created.data.agent_id;
    const issued = await call<{ token: string }>('POST', '/api/session-access/tokens', {
      session_id: id, scopes: ['prompt', 'control'], client: { name: 'queue-test' },
    });
    expect(issued.body.code, issued.body.msg).toBe(0);
    const content = [{ type: 'text', text: 'unchanged' }];
    for (const [name, body] of Object.entries({ replace: { content }, timing: { append_timing: 'agent_idle' }, hold: { held: true }, move: { target_index: 0 } })) {
      const path = `${root}/prompts/p:${name}`;
      expect((await call('POST', `${path}?agent_id=${worker.id}`, body)).body.code).toBe(ErrorCode.VALIDATION_FAILED);
      const restricted = await fetch(`${fixture.base}${path}?agent_id=${branchId}`, { method: 'POST', body: JSON.stringify(body),
        headers: { authorization: `Bearer ${issued.body.data.token}`, 'content-type': 'application/json' } });
      expect(restricted.status).toBe(403);
      expect(await restricted.json()).toMatchObject({ msg: 'session_access_scope' });
    }
    for (const [suffix, fields] of [
      ['?agent_id=main', { agent_id: branchId }], [':steer', { delivery_mode: 'queue' }],
      [':steer', { prompt_ids: ['p'] }], ['', { delivery_mode: 'queue', preempt_foreground: true }],
      ['', { admission: 'durable', after_model_switch: 'dependency', model: 'stub' }],
    ] as const) {
      expect((await call('POST', `${root}/prompts${suffix}`, { content, ...fields })).body.code).toBe(ErrorCode.VALIDATION_FAILED);
    }
    expect(lifecycle.get('main')!.accessor.get(IAgentPromptService).hasQueuedWork()).toBe(false);
  });
});
