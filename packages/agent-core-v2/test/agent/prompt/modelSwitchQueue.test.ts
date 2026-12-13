import { afterEach, describe, expect, it, vi } from 'vitest';
import { testAgent, agentServices, createScriptedGenerate, type TestAgentContext, type TestAgentOptions } from '../../harness';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { AgentPromptService, promptIdentityKey, promptQueueKey } from '#/agent/prompt/promptService';
import { IAgentModelSwitchService } from '#/agent/modelSwitch/modelSwitch';
import { AgentModelSwitchService } from '#/agent/modelSwitch/modelSwitchService';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import type { ExecutableTool } from '#/tool/toolContract';
import { IAgentFullCompactionService } from '#/agent/fullCompaction/fullCompaction';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentTaskService } from '#/agent/task/task';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { IWireService } from '#/wire/wire';
import type { WireRecord } from '#/wire/record';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { contextWindowEpochKey } from '#/agent/fullCompaction/windowEpoch';
import { deferred } from '../../deferred';
import { IAgentLoopService } from '#/agent/loop/loop';
import { ContinuationStepRequest, MessageStepRequest } from '#/agent/loop/stepRequest';

const OLD = 'example/old-model';
const NEW = 'example/new-model';
const hosts: TestAgentContext[] = [];
async function host(generate?: TestAgentOptions['generate'], thinking = false) {
  const ctx = testAgent({ autoConfigure: false, generate, initialConfig: {
    providers: { example: { type: 'kimi', apiKey: 'test-key', baseUrl: 'https://api.example.test/v1' } },
    models: { [OLD]: { provider: 'example', model: 'old-model', maxContextSize: 200_000,
      capabilities: thinking ? ['thinking'] : undefined, supportEfforts: thinking ? ['high', 'max'] : undefined, defaultEffort: thinking ? 'high' : undefined },
      [NEW]: { provider: 'example', model: 'new-model', maxContextSize: 100_000 } },
  } }, agentServices((reg) => {
    reg.define(IAgentPromptService, AgentPromptService);
    reg.define(IAgentModelSwitchService, AgentModelSwitchService);
  }));
  hosts.push(ctx);
  await ctx.ready;
  ctx.get(IAgentProfileService).update({ modelAlias: OLD, thinkingLevel: 'off', systemPrompt: 'Test system.' });
  ctx.get(IAgentPromptService);
  await ctx.get(ISessionMetadata).registerAgent('main', { model: OLD, thinkingEffort: 'off', executor: 'native' });
  return ctx;
}
async function records(ctx: TestAgentContext) {
  const out: WireRecord[] = [];
  for await (const record of ctx.get(IWireService).readJournal()) out.push(record);
  return out;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(hosts.splice(0).map((ctx) => ctx.dispose()));
});

describe('model switch control queue with real engine', () => {
  it('applies idle direct settings without a queue slot and restores the same operation receipt', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const input = { operationId: 'idle-setting', model: NEW, mode: 'direct' as const, intent: 'setting' as const };
    expect(await svc.switchModel(input)).toMatchObject({ state: 'completed', binding: { model: NEW } });
    expect(ctx.get(IAgentStateService).get(promptQueueKey).order).toEqual([]);
    expect(svc.listModelSwitches()).toMatchObject([{ placement: 'setting', queueIndex: -1 }]);
    const cold = await host();
    await cold.restore(await records(ctx));
    expect(await cold.get(IAgentPromptService).switchModel(input)).toMatchObject({ state: 'completed' });
    expect((await records(cold)).filter(record => record.type === 'agent.model_switch')).toHaveLength(1);
    await expect(svc.switchModel({ ...input, intent: undefined })).rejects.toMatchObject({ code: 'request.invalid' });
  });

  it('recovers an uncertain setting without a queue slot or a repeated binding commit', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    vi.spyOn(ctx.get(ISessionMetadata), 'updateAgent').mockRejectedValueOnce(new Error('metadata unavailable'));
    const input = { operationId: 'uncertain-setting', model: NEW, mode: 'direct' as const, intent: 'setting' as const };
    expect(await svc.switchModel(input)).toMatchObject({ state: 'preparing', error: { message: 'metadata unavailable' } });
    const cold = await host();
    await cold.restore(await records(ctx));
    const restored = cold.get(IAgentPromptService);
    expect(cold.get(IAgentStateService).get(promptQueueKey).order).toEqual([]);
    expect(restored.list().hold).toEqual({ reason: 'recovery', count: 1 });
    expect(restored.listModelSwitches()).toMatchObject([{ placement: 'setting', queueIndex: -1, receipt: { state: 'preparing' } }]);
    expect(await restored.recoverModelSwitch(input.operationId, 'retry')).toMatchObject({ state: 'completed', binding: { model: NEW } });
    expect(await restored.switchModel(input)).toMatchObject({ state: 'completed' });
    expect(restored.list().hold).toBeUndefined();
    expect((await records(cold)).filter(record => record.type === 'agent.model_switch')).toHaveLength(1);
  });

  it('coalesces running direct settings and applies the latest at the next LLM step before the turn ends', async () => {
    const scripted = createScriptedGenerate();
    const entered = deferred<void>();
    const release = deferred<void>();
    let calls = 0;
    const ctx = await host(async (...args) => {
      if (++calls === 1) { entered.resolve(); await release.promise; }
      return scripted.generate(...args);
    }, true);
    const svc = ctx.get(IAgentPromptService);
    scripted.mockNextResponse({ type: 'text', text: 'First request intact.' });
    scripted.mockNextResponse({ type: 'text', text: 'Second request uses latest effort.' });
    try {
      const active = await svc.enqueue({ id: 'setting-active', message: { role: 'user', content: [{ type: 'text', text: 'Long task.' }], toolCalls: [] } });
      await entered.promise;
      ctx.get(IAgentLoopService).enqueue(new ContinuationStepRequest());
      await svc.switchModel({ operationId: 'effort-first', model: OLD, thinking: 'high', mode: 'direct', intent: 'setting' });
      await svc.switchModel({ operationId: 'effort-last', model: OLD, thinking: 'max', mode: 'direct', intent: 'setting' });
      expect(svc.getModelSwitch('effort-first')).toMatchObject({ state: 'cancelled' });
      expect(ctx.get(IAgentStateService).get(promptQueueKey).order).toEqual([]);
      expect(ctx.llmCalls).toHaveLength(0);
      release.resolve();
      await active.completion;
      const journal = await records(ctx);
      const requests = journal.filter(record => record.type === 'llm.request');
      expect(svc.getModelSwitch('effort-last')).toMatchObject({ state: 'completed', binding: { thinking: 'max' } });
      expect(requests).toMatchObject([{ modelAlias: OLD }, { modelAlias: OLD, thinkingEffort: 'max' }]);
      expect(journal.filter(record => record.type === 'agent.model_switch')).toMatchObject([{ operationId: 'effort-last', thinking: 'max' }]);
      expect(journal.indexOf(requests[1]!)).toBeLessThan(journal.findIndex(record => record.type === 'turn.ended'));
    } finally { release.resolve(); }
  });

  it('keeps a setting ordered when a queued message already captured a previous setting', async () => {
    const entered = deferred<void>();
    const release = deferred<void>();
    const scripted = createScriptedGenerate();
    const ctx = await host(async (...args) => { if (scripted.calls.length === 0) { entered.resolve(); await release.promise; } return scripted.generate(...args); });
    const svc = ctx.get(IAgentPromptService);
    scripted.mockNextResponse({ type: 'text', text: 'Active reply.' });
    scripted.mockNextResponse({ type: 'text', text: 'Captured answer.' });
    try {
      const active = await svc.enqueue({ id: 'ordered-setting-active', message: { role: 'user', content: [{ type: 'text', text: 'Existing task.' }], toolCalls: [] } });
      await entered.promise;
      await svc.switchModel({ operationId: 'captured-setting', model: NEW, mode: 'direct', intent: 'setting' });
      const message = await svc.enqueue({ id: 'captured-message', message: { role: 'user', content: [{ type: 'text', text: 'Question bound to first choice.' }], toolCalls: [] }, execution: { afterModelSwitch: 'captured-setting' } });
      await svc.switchModel({ operationId: 'ordered-setting', model: OLD, mode: 'direct', intent: 'setting' });
      expect(svc.getModelSwitch('captured-setting')).toMatchObject({ state: 'pending' });
      expect(svc.listModelSwitches().find(entry => entry.input.operationId === 'ordered-setting')).toMatchObject({ placement: undefined, queueIndex: 1 });
      release.resolve();
      await Promise.all([active.completion, message.completion]);
      expect((await records(ctx)).filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: NEW }]);
    } finally { release.resolve(); }
  });

  it('delivers simultaneous native steers as one model user batch and restores each distinct request receipt', async () => {
    const scripted = createScriptedGenerate();
    const entered = deferred<void>();
    const release = deferred<void>();
    const batchEntered = deferred<void>();
    const releaseBatch = deferred<void>();
    let calls = 0;
    const ctx = await host(async (...args) => {
      if (++calls === 1) { entered.resolve(); await release.promise; }
      else { batchEntered.resolve(); await releaseBatch.promise; }
      return scripted.generate(...args);
    });
    scripted.mockNextResponse({ type: 'text', text: 'First response.' });
    scripted.mockNextResponse({ type: 'text', text: 'Batch response.' });
    const svc = ctx.get(IAgentPromptService);
    const makeInput = (id: string) => ({ id: `request-${id}`, userMessageId: `message-${id}`,
      message: { role: 'user' as const, content: [{ type: 'text' as const, text: `correction ${id}` }], toolCalls: [], origin: { kind: 'user' as const } } });
    try {
      const active = await svc.enqueue(makeInput('active'));
      await entered.promise;
      const inputs = [makeInput('one'), makeInput('two')];
      const handles = await Promise.all(inputs.map(input => svc.enqueue(input)));
      const hooks: string[] = [];
      svc.hooks.onBeforeSubmitPrompt.register('batch-count', async (event, next) => { hooks.push(event.promptMessage.id!); await next(); });
      const sending = Promise.all(handles.map(handle => svc.steer([handle.id])));
      release.resolve();
      await sending;
      await batchEntered.promise;
      expect(hooks).toHaveLength(1);
      const unknown = await host();
      await unknown.restore(await records(ctx));
      for (const input of inputs) expect(unknown.get(IAgentPromptService).lookup(input.id)).toMatchObject({ phase: 'launched', turnId: 0 });
      expect(unknown.get(IAgentPromptService).list().pending).toEqual([]);
      expect(unknown.llmCalls).toEqual([]);
      const laterInput = makeInput('later');
      const later = await svc.enqueue(laterInput);
      scripted.mockNextResponse({ type: 'text', text: 'Later correction response.' });
      const laterSending = svc.steer([later.id]);
      releaseBatch.resolve();
      await laterSending;
      await Promise.all([active.completion, later.completion, ...handles.map(handle => handle.completion)]);
      expect(hooks).toHaveLength(2);
      expect(scripted.calls).toHaveLength(3);
      const corrections = scripted.calls[1]!.history.filter(message => message.role === 'user' && JSON.stringify(message.content).includes('correction one'));
      expect(corrections).toHaveLength(1);
      expect(JSON.stringify(corrections[0]!.content)).toContain('correction two');
      const originals = ctx.get(IAgentContextMemoryService).get().filter(message => handles.some(handle => handle.userMessageId === message.id));
      expect(originals.map(message => message.id)).toEqual(['message-one', 'message-two']);
      expect(originals[0]!.source?.stepId).toBe(originals[1]!.source?.stepId);
      const laterMessage = ctx.get(IAgentContextMemoryService).get().find(message => message.id === laterInput.userMessageId)!;
      expect(laterMessage.source?.turnId).toBe(originals[0]!.source?.turnId);
      expect(laterMessage.source?.stepId).not.toBe(originals[0]!.source?.stepId);
      expect(JSON.stringify(corrections[0]!.content)).not.toContain('correction later');
      const laterCorrections = scripted.calls[2]!.history.filter(message => message.role === 'user' && /correction (one|later)/.test(JSON.stringify(message.content)));
      expect(laterCorrections).toHaveLength(2);
      const journal = await records(ctx);
      expect(journal.filter(record => record.type === 'turn.steer')).toHaveLength(2);
      expect(journal.filter(record => record.type === 'prompt.steered')).toMatchObject([
        { promptIds: handles.map(handle => handle.id) }, { promptIds: [later.id] },
      ]);
      const cold = await host();
      await cold.restore(journal);
      for (const input of [...inputs, laterInput]) {
        expect(cold.get(IAgentPromptService).lookup(input.id)).toMatchObject({ phase: 'terminal', turnId: 0, terminal: { state: 'completed' } });
        const retry = await cold.get(IAgentPromptService).enqueue(input);
        expect(retry.userMessageId).toBe(input.userMessageId);
        expect((await retry.completion).state).toBe('completed');
      }
      expect(cold.llmCalls).toEqual([]);
    } finally { release.resolve(); releaseBatch.resolve(); }
  });

  it('recovers queued messages into separate turns and preserves their individual receipts', async () => {
    const source = await host();
    vi.spyOn(source.get(IAgentTaskService), 'list').mockReturnValue([{ kind: 'agent', taskId: 'child', status: 'running' } as never]);
    const makeInput = (id: string) => ({ id: `queued-${id}`, userMessageId: `logical-${id}`, appendTiming: 'subagents_done' as const,
      message: { role: 'user' as const, content: [{ type: 'text' as const, text: `queued ${id}` }], toolCalls: [], origin: { kind: 'user' as const } } });
    const inputs = [makeInput('one'), makeInput('cancelled'), makeInput('two')];
    for (const input of inputs) await source.get(IAgentPromptService).enqueue(input);
    source.get(IAgentPromptService).abort(inputs[1]!.id);
    const cold = await host();
    await cold.restore(await records(source));
    const svc = cold.get(IAgentPromptService);
    const one = await svc.enqueue(inputs[0]!);
    const two = await svc.enqueue(inputs[2]!);
    expect(svc.list().hold).toEqual({ reason: 'recovery', count: 2 });
    cold.mockNextResponse({ type: 'text', text: 'Recovered first reply.' });
    cold.mockNextResponse({ type: 'text', text: 'Recovered second reply.' });
    const hooks: string[] = [];
    svc.hooks.onBeforeSubmitPrompt.register('queue-count', async (event, next) => { hooks.push(event.promptMessage.id!); await next(); });
    svc.resumeRecoveredQueue();
    await Promise.all([one.completion, two.completion]);
    expect(await one.launched).not.toBe(await two.launched);
    expect(hooks).toEqual(inputs.filter((_, index) => index !== 1).map((input) => input.userMessageId));
    expect(cold.llmCalls).toHaveLength(2);
    const projected = cold.llmCalls[0]!.history.filter(message => message.role === 'user' && JSON.stringify(message.content).includes('queued one'));
    expect(projected).toHaveLength(1);
    expect(JSON.stringify(cold.llmCalls[0]!.history)).not.toContain('queued two');
    expect(JSON.stringify(cold.llmCalls[1]!.history)).toContain('Recovered first reply.');
    expect(JSON.stringify(cold.llmCalls)).not.toContain('queued cancelled');
    cold.mockNextResponse({ type: 'text', text: 'Later reply.' });
    const later = await svc.enqueue(makeInput('later'));
    await later.completion;
    expect(hooks).toHaveLength(3);
    expect((await later.launched)?.id).not.toBe((await one.launched)?.id);
    const restored = await host();
    await restored.restore(await records(cold));
    for (const input of [inputs[0]!, inputs[2]!, makeInput('later')]) {
      expect((await (await restored.get(IAgentPromptService).enqueue(input)).completion).state).toBe('completed');
    }
    expect(restored.llmCalls).toEqual([]);
    await source.get(IAgentPromptService).drain(new Error('Fixture closed'), 'preserve-pending');
  });

  it('prompt-bound fresh survives reopen and retries without a control-only queue row', async () => {
    const ctx = await host();
    vi.spyOn(ctx.get(IAgentTaskService), 'list').mockReturnValue([{ kind: 'agent', taskId: 'child', status: 'running' } as never]);
    const input = { id: 'attached-fresh', message: { role: 'user' as const, content: [{ type: 'text' as const, text: 'Use a fresh window for this real question.' }], toolCalls: [] }, appendTiming: 'subagents_done' as const, execution: { model: NEW, modelSwitchMode: 'fresh' as const } };
    const svc = ctx.get(IAgentPromptService);
    const queued = await svc.enqueue(input);
    expect(svc.list().pending).toMatchObject([{ id: input.id, execution: input.execution }]);
    expect(svc.listModelSwitches()).toEqual([]);
    expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
    const cold = await host();
    await cold.restore(await records(ctx));
    cold.mockNextResponse({ type: 'text', text: 'The real question uses the fresh selected window.' });
    const restored = cold.get(IAgentPromptService);
    expect(restored.list().pending).toMatchObject([{ id: input.id, execution: input.execution }]);
    const selected = await restored.enqueue(input);
    await restored.steer([selected.id]);
    expect((await selected.completion).state).toBe('completed');
    const journal = await records(cold);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: NEW }]);
    expect(journal.filter(record => record.type === 'agent.model_switch')).toMatchObject([{ mode: 'fresh', newEpoch: 1 }]);
    expect(journal.filter(record => record.type === 'prompt.model_switch_queued')).toEqual([]);
    expect(JSON.stringify(cold.llmCalls[0])).toContain('Use a fresh window for this real question.');
    expect(await restored.enqueue(input)).toBe(selected);
    await expect(restored.enqueue({ ...input, execution: { ...input.execution, modelSwitchMode: 'compact' } })).rejects.toMatchObject({ code: 'prompt.id_conflict' });
    expect(cold.llmCalls).toHaveLength(1);
    await svc.drain(new Error('Fixture closed'), 'preserve-pending');
    await queued.completion;
  });

  it('prompt-bound compact Send now preserves the in-flight request and freezes model plus effort', async () => {
    const scripted = createScriptedGenerate();
    const entered = deferred<void>();
    const release = deferred<void>();
    let calls = 0;
    const ctx = await host(async (...args) => {
      if (++calls === 1) { entered.resolve(); await release.promise; }
      return scripted.generate(...args);
    });
    ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models, [NEW]: { ...ctx.kimiConfig.models![NEW]!, capabilities: ['thinking'], supportEfforts: ['high', 'max'], defaultEffort: 'high' } } };
    scripted.mockNextResponse({ type: 'text', text: 'Original work completed intact.' });
    scripted.mockNextResponse({ type: 'text', text: 'Summary of original completed work.' });
    scripted.mockNextResponse({ type: 'text', text: 'Selected binding receives the real question.' });
    const svc = ctx.get(IAgentPromptService);
    try {
      const active = await svc.enqueue({ id: 'attached-active', message: { role: 'user', content: [{ type: 'text', text: 'Original work.' }], toolCalls: [] } });
      await entered.promise;
      const input = { id: 'attached-compact', message: { role: 'user' as const, content: [{ type: 'text' as const, text: 'Continue my real question after compaction.' }], toolCalls: [] }, execution: { model: NEW, thinking: 'max', modelSwitchMode: 'compact' as const } };
      const selected = await svc.enqueue(input);
      expect(await svc.steer([selected.id])).toEqual([selected]);
      expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
      expect(calls).toBe(1);
      release.resolve();
      expect((await selected.completion).state).toBe('completed');
      await active.completion;
      const journal = await records(ctx);
      expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: OLD }, { modelAlias: NEW, thinkingEffort: 'max' }]);
      expect(journal.filter(record => record.type === 'agent.model_switch')).toMatchObject([{ mode: 'compact', summaryGenerated: true, thinking: 'max' }]);
      expect(journal.filter(record => record.type === 'prompt.enqueued' && record['promptId'] === selected.id)).toMatchObject([{ execution: input.execution }]);
      expect(journal.filter(record => record.type === 'prompt.model_switch_queued')).toEqual([]);
      expect(journal.filter(record => record.type === 'full_compaction.begin')).toEqual([]);
      expect(JSON.stringify(scripted.calls[2])).toContain('Continue my real question after compaction.');
    } finally { release.resolve(); }
  });


  it('prompt-bound selection rejects mixed legacy controls and unsupported context rebuilds', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const message = { role: 'user' as const, content: [{ type: 'text' as const, text: 'The intended binding must not be silently replaced.' }], toolCalls: [] };
    await expect(svc.enqueue({ id: 'mixed-selection', message, execution: { afterModelSwitch: 'legacy', model: NEW } })).rejects.toMatchObject({ code: 'request.invalid' });
    const profile = ctx.get(IAgentProfileService);
    vi.spyOn(profile, 'data').mockReturnValue({ ...profile.data(), executorId: 'codex', driver: 'external' });
    const selected = await svc.enqueue({ id: 'external-rebuild', message, execution: { model: 'codex/default', modelSwitchMode: 'fresh' } });
    expect((await selected.completion).state).toBe('failed');
    expect(svc.lookup(selected.id)).toMatchObject({ phase: 'terminal', terminal: { state: 'failed' } });
    expect(ctx.llmCalls).toEqual([]);
    expect((await records(ctx)).filter(record => record.type === 'agent.model_switch')).toEqual([]);
  });


  it.each(['cancel', 'summary-failure'] as const)('prompt-bound compact does not launch or commit after %s', async outcome => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    ctx.mockNextResponse({ type: 'text', text: 'Original work remains recoverable.' });
    await (await svc.enqueue({ id: 'before-summary', message: { role: 'user', content: [{ type: 'text', text: 'Original work.' }], toolCalls: [] } })).completion;
    const history = ctx.get(IAgentContextMemoryService).get();
    const entered = deferred<void>();
    const release = deferred<void>();
    vi.spyOn(ctx.get(IAgentFullCompactionService), 'prepareSummary').mockImplementation(async (_input, signal) => {
      entered.resolve(); await release.promise; signal.throwIfAborted();
      throw new Error('Example summary failed');
    });
    try {
      const admission = svc.enqueue({ id: 'summary-selected', message: { role: 'user', content: [{ type: 'text', text: 'Do not send this on the old binding.' }], toolCalls: [] }, execution: { model: NEW, modelSwitchMode: 'compact' } });
      await entered.promise;
      if (outcome === 'cancel') expect(svc.abort('summary-selected')).toBe(true);
      release.resolve();
      const selected = await admission;
      expect((await selected.completion).state).toBe(outcome === 'cancel' ? 'cancelled' : 'failed');
      expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
      expect(ctx.get(IAgentContextMemoryService).get()).toBe(history);
      const journal = await records(ctx);
      expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }]);
      expect(journal.filter(record => record.type === 'agent.model_switch')).toEqual([]);
      expect(journal.filter(record => record.type === 'turn.prompt' && record['promptId'] === selected.id)).toEqual([]);
    } finally { release.resolve(); }
  });


  it('safe Send now retains a failed original delivery until an explicit normal retry', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const entered = deferred<void>();
    const release = deferred<void>();
    ctx.get(IAgentLoopService).hooks.onDidFinishStep.register('failed-switch-boundary', async (step, next) => {
      if (step.step === 1) { entered.resolve(); await release.promise; }
      await next();
    });
    ctx.mockNextResponse({ type: 'text', text: 'Current work finished.' });
    const active = await svc.enqueue({ id: 'failed-active', message: { role: 'user', content: [{ type: 'text', text: 'Current work.' }], toolCalls: [] } });
    await entered.promise;
    await svc.switchModel({ operationId: 'failed-safe-choice', model: NEW, mode: 'direct' });
    const original = await svc.enqueue({ id: 'failed-safe-original', message: { role: 'user', content: [{ type: 'text', text: 'Preserve this exact question if switching fails.' }], toolCalls: [] }, execution: { afterModelSwitch: 'failed-safe-choice' } });
    const prepare = vi.spyOn(ctx.get(IAgentProfileService), 'prepareModelSwitchBinding').mockRejectedValueOnce(new Error('target unavailable'));
    expect(await svc.steer([original.id])).toEqual([original]);
    release.resolve();
    await active.completion;
    expect(svc.getModelSwitch('failed-safe-choice')).toMatchObject({ state: 'failed', error: { message: 'target unavailable' } });
    expect(original.state).toBe('pending');
    expect(svc.list().pending[0]?.message.content).toEqual(original.message.content);
    expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
    expect(ctx.llmCalls).toHaveLength(1);
    expect(prepare).toHaveBeenCalledTimes(1);
    ctx.mockNextResponse({ type: 'text', text: 'Original recovered question answered.' });
    expect(await svc.recoverModelSwitch('failed-safe-choice', 'retry')).toMatchObject({ state: 'completed' });
    expect((await original.completion).state).toBe('completed');
    const journal = await records(ctx);
    expect(journal.filter(record => record.type === 'turn.prompt' && record['promptId'] === original.id)).toHaveLength(1);
    expect(journal.filter(record => record.type === 'agent.model_switch')).toHaveLength(1);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: NEW }]);
  });


  it('safe model delivery retains an unrelated permission change for its own turn', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const entered = deferred<void>();
    const release = deferred<void>();
    const resumed = deferred<void>();
    const finish = deferred<void>();
    ctx.get(IAgentLoopService).hooks.onDidFinishStep.register('unrelated-settings-boundary', async (step, next) => {
      if (step.step === 1) { entered.resolve(); await release.promise; }
      if (step.step === 2 && step.turnId === 0) { resumed.resolve(); await finish.promise; }
      await next();
    });
    for (const text of ['Initial response.', 'Existing continuation.', 'Own-turn answer.']) ctx.mockNextResponse({ type: 'text', text });
    const active = await svc.enqueue({ id: 'permission-active', message: { role: 'user', content: [{ type: 'text', text: 'Existing work.' }], toolCalls: [] } });
    await entered.promise;
    ctx.get(IAgentLoopService).enqueue(new ContinuationStepRequest());
    await svc.switchModel({ operationId: 'permission-model-choice', model: NEW, mode: 'direct' });
    const dependent = await svc.enqueue({ id: 'permission-original', message: { role: 'user', content: [{ type: 'text', text: 'Use the selected model in my changed permission mode.' }], toolCalls: [] }, execution: { afterModelSwitch: 'permission-model-choice', permissionMode: 'yolo' } });
    await svc.steer([dependent.id]);
    release.resolve();
    await resumed.promise;
    expect(ctx.get(IAgentPermissionModeService).mode).not.toBe('yolo');
    expect(dependent.state).toBe('pending');
    finish.resolve();
    await active.completion;
    expect((await dependent.completion).state).toBe('completed');
    expect(ctx.get(IAgentPermissionModeService).mode).toBe('yolo');
    const journal = await records(ctx);
    expect(journal.filter(record => record.type === 'turn.prompt' && record['promptId'] === dependent.id)).toHaveLength(1);
    expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === dependent.id)).toHaveLength(0);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: NEW }, { modelAlias: NEW }]);
  });


  it('safe Send now restores a historical completed dependency binding without replaying its context operation', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    await svc.switchModel({ operationId: 'historical-binding', model: NEW, mode: 'fresh' });
    await svc.switchModel({ operationId: 'later-current-binding', model: OLD, mode: 'direct' });
    const entered = deferred<void>();
    const release = deferred<void>();
    ctx.get(IAgentLoopService).hooks.onDidFinishStep.register('historical-boundary', async (step, next) => {
      if (step.step === 1) { entered.resolve(); await release.promise; }
      await next();
    });
    ctx.mockNextResponse({ type: 'text', text: 'Current model response.' });
    ctx.mockNextResponse({ type: 'text', text: 'Captured model answer.' });
    const active = await svc.enqueue({ id: 'historical-active', message: { role: 'user', content: [{ type: 'text', text: 'Continue current work.' }], toolCalls: [] } });
    await entered.promise;
    const dependent = await svc.enqueue({ id: 'historical-original', message: { role: 'user', content: [{ type: 'text', text: 'Use the binding captured for this message.' }], toolCalls: [] }, execution: { afterModelSwitch: 'historical-binding' } });
    await svc.steer([dependent.id]);
    release.resolve();
    expect((await dependent.completion).state).toBe('completed');
    await active.completion;
    const journal = await records(ctx);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: NEW }]);
    expect(journal.filter(record => record.type === 'agent.model_switch' && record['operationId'] === 'historical-binding')).toHaveLength(1);
    expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === dependent.id)).toHaveLength(1);
  });


  it('safe Send now consumes different captured switch bindings at separate request boundaries', async () => {
    const scripted = createScriptedGenerate();
    const entered = deferred<void>();
    const release = deferred<void>();
    const ctx = await host(async (...args) => {
      if (scripted.calls.length === 0) { entered.resolve(); await release.promise; }
      return scripted.generate(...args);
    });
    const svc = ctx.get(IAgentPromptService);
    for (const text of ['Initial response.', 'First selected answer.', 'Second selected answer.']) scripted.mockNextResponse({ type: 'text', text });
    const active = await svc.enqueue({ id: 'multi-active', message: { role: 'user', content: [{ type: 'text', text: 'Existing work.' }], toolCalls: [] } });
    await entered.promise;
    await svc.switchModel({ operationId: 'multi-first', model: NEW, mode: 'direct' });
    const first = await svc.enqueue({ id: 'multi-question-first', message: { role: 'user', content: [{ type: 'text', text: 'Question for the first selected binding.' }], toolCalls: [] }, execution: { afterModelSwitch: 'multi-first' } });
    await svc.switchModel({ operationId: 'multi-second', model: OLD, mode: 'direct' });
    const second = await svc.enqueue({ id: 'multi-question-second', message: { role: 'user', content: [{ type: 'text', text: 'Question for the second selected binding.' }], toolCalls: [] }, execution: { afterModelSwitch: 'multi-second' } });
    expect(await svc.steer([first.id, second.id])).toEqual([first, second]);
    release.resolve();
    expect((await first.completion).state).toBe('completed');
    expect((await second.completion).state).toBe('completed');
    await active.completion;
    const journal = await records(ctx);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: NEW }, { modelAlias: OLD }]);
    expect(JSON.stringify(scripted.calls[1])).toContain('Question for the first selected binding.');
    expect(JSON.stringify(scripted.calls[1])).not.toContain('Question for the second selected binding.');
    expect(JSON.stringify(scripted.calls[2])).toContain('Question for the second selected binding.');
    for (const item of [first, second]) expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === item.id)).toHaveLength(1);
  });


  it('safe Send now holds the boundary on uncertain completion and normal retry consumes the accepted message once', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const loop = ctx.get(IAgentLoopService);
    const entered = deferred<void>();
    const release = deferred<void>();
    loop.hooks.onDidFinishStep.register('uncertain-boundary', async (step, next) => {
      if (step.step === 1) { entered.resolve(); await release.promise; }
      await next();
    });
    ctx.mockNextResponse({ type: 'text', text: 'Current request finished.' });
    ctx.mockNextResponse({ type: 'text', text: 'Recovered original message.' });
    const active = await svc.enqueue({ id: 'uncertain-active', message: { role: 'user', content: [{ type: 'text', text: 'Existing work.' }], toolCalls: [] } });
    await entered.promise;
    loop.enqueue(new ContinuationStepRequest());
    await svc.switchModel({ operationId: 'uncertain-safe-switch', model: NEW, mode: 'fresh' });
    const dependent = await svc.enqueue({ id: 'uncertain-original', message: { role: 'user', content: [{ type: 'text', text: 'My original recoverable question.' }], toolCalls: [] }, execution: { afterModelSwitch: 'uncertain-safe-switch' } });
    vi.spyOn(ctx.get(ISessionMetadata), 'updateAgent').mockRejectedValueOnce(new Error('metadata unavailable'));
    await svc.steer([dependent.id]);
    release.resolve();
    await vi.waitFor(() => expect(svc.getModelSwitch('uncertain-safe-switch')).toMatchObject({ state: 'preparing', error: { message: 'metadata unavailable' } }));
    expect(ctx.llmCalls).toHaveLength(1);
    expect(dependent.state).toBe('pending');
    expect(await svc.recoverModelSwitch('uncertain-safe-switch', 'retry')).toMatchObject({ state: 'completed' });
    expect((await dependent.completion).state).toBe('completed');
    await active.completion;
    const journal = await records(ctx);
    expect(journal.filter(record => record.type === 'agent.model_switch')).toHaveLength(1);
    expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === dependent.id)).toHaveLength(1);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: NEW }]);
    expect(JSON.stringify(ctx.llmCalls[1])).toContain('My original recoverable question.');
  });


  it('safe Send now waits for the tool result and preserves it in the next request', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const entered = deferred<void>();
    const release = deferred<void>();
    const tool: ExecutableTool<{ query: string }> = {
      name: 'Lookup', foregroundPolicy: 'instant', description: 'Look up a test value.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      resolveExecution: () => ({ approvalRule: 'Lookup', execute: async () => {
        entered.resolve(); await release.promise; return { output: 'complete-original-tool-result' };
      } }),
    };
    ctx.get(IAgentPermissionModeService).setMode('yolo');
    ctx.get(IAgentProfileService).update({ activeToolNames: ['Lookup'] });
    ctx.get(IAgentToolRegistryService).register(tool);
    ctx.mockNextResponse({ type: 'text', text: 'Look up the original value.' }, { type: 'function', id: 'original-lookup', name: 'Lookup', arguments: '{"query":"moon"}' });
    ctx.mockNextResponse({ type: 'text', text: 'Selected model received the complete result.' });
    const active = await svc.enqueue({ id: 'tool-active', message: { role: 'user', content: [{ type: 'text', text: 'Start the lookup.' }], toolCalls: [] } });
    await entered.promise;
    expect(await svc.switchModel({ operationId: 'tool-pending', model: NEW, mode: 'direct' })).toMatchObject({ state: 'pending' });
    const dependent = await svc.enqueue({ id: 'tool-dependent', message: { role: 'user', content: [{ type: 'text', text: 'Use the complete lookup result on my selected model.' }], toolCalls: [] }, execution: { afterModelSwitch: 'tool-pending' } });
    await svc.steer([dependent.id]);
    expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
    expect(ctx.llmCalls).toHaveLength(1);
    release.resolve();
    expect((await dependent.completion).state).toBe('completed');
    await active.completion;
    const journal = await records(ctx);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: NEW }]);
    const switched = journal.findIndex(record => record.type === 'agent.model_switch');
    const result = journal.findIndex(record => record.type === 'context.append_loop_event' && JSON.stringify(record).includes('complete-original-tool-result'));
    expect(result).toBeGreaterThan(-1);
    expect(switched).toBeGreaterThan(result);
    expect(JSON.stringify(ctx.llmCalls[1])).toContain('complete-original-tool-result');
    expect(JSON.stringify(ctx.llmCalls[1])).toContain('Use the complete lookup result on my selected model.');
    expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === dependent.id)).toHaveLength(1);
  });


  it.each(['direct', 'fresh', 'compact'] as const)('safe Send now preserves an in-flight provider request and applies %s before the next request', async mode => {
    const scripted = createScriptedGenerate();
    const streaming = deferred<void>();
    const release = deferred<void>();
    let calls = 0;
    const ctx = await host(async (...args) => {
      if (++calls === 1) { streaming.resolve(); await release.promise; }
      return scripted.generate(...args);
    });
    const svc = ctx.get(IAgentPromptService);
    const loop = ctx.get(IAgentLoopService);
    scripted.mockNextResponse({ type: 'text', text: 'Old request finished intact.' });
    if (mode === 'compact') scripted.mockNextResponse({ type: 'text', text: 'Portable summary of the completed original work.' });
    scripted.mockNextResponse({ type: 'text', text: 'New request sees the original question.' });
    const active = await svc.enqueue({ id: 'streaming-before-switch', message: { role: 'user', content: [{ type: 'text', text: 'Work already underway.' }], toolCalls: [] } });
    await streaming.promise;
    loop.enqueue(new ContinuationStepRequest());
    expect(await svc.switchModel({ operationId: 'streaming-pending', model: NEW, mode })).toMatchObject({ state: 'pending' });
    const input = { id: 'streaming-selected', message: { role: 'user' as const, content: [{ type: 'text' as const, text: 'Unique original question after model selection.' }], toolCalls: [] }, execution: { afterModelSwitch: 'streaming-pending' } };
    const dependent = await svc.enqueue(input);
    expect(await svc.steer([dependent.id])).toEqual([dependent]);
    expect(await svc.steer([dependent.id])).toEqual([dependent]);
    expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
    expect(calls).toBe(1);
    release.resolve();
    expect((await dependent.completion).state).toBe('completed');
    expect((await active.completion).state).toBe('completed');
    const journal = await records(ctx);
    const selectedRequest = mode === 'compact' ? 2 : 1;
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject(mode === 'compact' ? [{ modelAlias: OLD }, { modelAlias: OLD }, { modelAlias: NEW }] : [{ modelAlias: OLD }, { modelAlias: NEW }]);
    expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === input.id)).toHaveLength(1);
    expect(scripted.calls).toHaveLength(selectedRequest + 1);
    expect(JSON.stringify(scripted.calls[selectedRequest])).toContain('Unique original question after model selection.');
    expect(svc.getModelSwitch('streaming-pending')).toMatchObject({ state: 'completed', mode });
  });


  it('safe Send now accepts a pending switch and consumes the original message before an old-binding continuation', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const loop = ctx.get(IAgentLoopService);
    const entered = deferred<void>();
    const release = deferred<void>();
    const hook = loop.hooks.onDidFinishStep.register('hold-first-safe-boundary', async (step, next) => {
      if (step.step === 1) { entered.resolve(); await release.promise; }
      await next();
    });
    ctx.mockNextResponse({ type: 'text', text: 'Current request completed safely.' });
    ctx.mockNextResponse({ type: 'text', text: 'Original message answered on the selected model.' });
    const active = await svc.enqueue({ id: 'active-before-switch', message: { role: 'user', content: [{ type: 'text', text: 'Continue existing work.' }], toolCalls: [] } });
    await entered.promise;
    loop.enqueue(new ContinuationStepRequest());
    expect(await svc.switchModel({ operationId: 'pending-at-boundary', model: NEW, mode: 'direct' })).toMatchObject({ state: 'pending' });
    const input = { id: 'send-pending-switch', message: { role: 'user' as const, content: [{ type: 'text' as const, text: 'Apply my selected model and answer this original message.' }], toolCalls: [] }, execution: { afterModelSwitch: 'pending-at-boundary' } };
    const dependent = await svc.enqueue(input);
    try {
      const [accepted] = await svc.steer([dependent.id]);
      expect(accepted).toBe(dependent);
      expect(svc.getModelSwitch('pending-at-boundary')?.state).toBe('pending');
      expect(ctx.llmCalls).toHaveLength(1);
      expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
    } finally { release.resolve(); await hook.dispose(); }
    expect((await dependent.completion).state).toBe('completed');
    await active.completion;
    const journal = await records(ctx);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: NEW }]);
    expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === input.id)).toHaveLength(1);
    expect(svc.getModelSwitch('pending-at-boundary')?.state).toBe('completed');
    expect(svc.list().pending).toEqual([]);
    expect((await svc.enqueue(input)).state).toBe('completed');
    expect(ctx.llmCalls).toHaveLength(2);
  });


  it('invalidates an old identity checkpoint so authorized request hashes rebuild from the journal', async () => {
    const ctx = await host();
    vi.spyOn(ctx.get(IAgentTaskService), 'list').mockReturnValue([{ kind: 'agent', taskId: 'child', status: 'running' } as never]);
    const svc = ctx.get(IAgentPromptService);
    await svc.enqueue({ id: 'checkpoint-prompt', message: { role: 'user', content: [{ type: 'text', text: 'Original.' }], toolCalls: [] }, appendTiming: 'subagents_done' });
    expect(svc.replace('checkpoint-prompt', [{ type: 'text', text: 'Edited.' }]).revision).toBe(1);
    const current = ctx.get(IAgentStateService).get(promptIdentityKey);
    expect(promptIdentityKey.replayable.schema.safeParse(current).success).toBe(true);
    const legacy = new Map([...current].map(([id, value]) => [id, { ...value, currentRequest: undefined }]));
    expect(promptIdentityKey.replayable.schema.safeParse(legacy).success).toBe(false);
    const cold = await host();
    await cold.restore(await records(ctx));
    expect(cold.get(IAgentStateService).get(promptIdentityKey)).toEqual(current);
    expect(cold.llmCalls).toHaveLength(0);
  });

  it.each(['direct', 'fresh', 'compact'] as const)('runs %s without a chat turn and replays one operation', async (mode) => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const input = { operationId: `switch-${mode}`, model: NEW, mode };
    const receipt = await svc.switchModel(input);
    expect(receipt).toMatchObject({ state: 'completed', toModel: NEW });
    expect(ctx.get(IAgentProfileService).getModel()).toBe(NEW);
    expect(ctx.llmCalls).toHaveLength(0);
    expect(await svc.switchModel(input)).toEqual(receipt);
    const journal = await records(ctx);
    expect(journal.filter((record) => record.type === 'agent.model_switch')).toHaveLength(1);
    expect(journal.some((record) => record.type === 'turn.started')).toBe(false);
    const cold = await host();
    await cold.restore(journal);
    expect(cold.get(IAgentPromptService).getModelSwitch(input.operationId)).toEqual(receipt);
    expect(cold.get(IAgentPromptService).listModelSwitches()).toMatchObject([{ receipt, queueIndex: -1 }]);
    expect(cold.get(IAgentPromptService).list().hold).toBeUndefined();
    expect(await cold.get(IAgentPromptService).switchModel(input)).toEqual(receipt);
    expect(cold.get(IAgentProfileService).getModel()).toBe(NEW);
  });

  it('keeps completed recovery terminal during autonomous and peer requests without reverting a later effort', async () => {
    const ctx = await host();
    const cold = await host();
    for (const current of [ctx, cold]) {
      current.kimiConfig = { ...current.kimiConfig, models: { ...current.kimiConfig.models,
        [NEW]: { ...current.kimiConfig.models![NEW]!, capabilities: ['thinking'], supportEfforts: ['high', 'max'], defaultEffort: 'high' },
      } };
    }
    const input = { operationId: 'completed-before-restart', model: NEW, thinking: 'high', mode: 'direct' as const };
    const receipt = await ctx.get(IAgentPromptService).switchModel(input);
    expect(receipt).toMatchObject({ state: 'completed', binding: { model: NEW, thinking: 'high' } });
    ctx.get(IAgentProfileService).setThinking('max');
    await cold.restore(await records(ctx));
    const svc = cold.get(IAgentPromptService);
    const loop = cold.get(IAgentLoopService);
    const entered = deferred<void>();
    const release = deferred<void>();
    const hook = loop.hooks.onWillBeginStep.register('completed-switch-recovery', async (_step, next) => {
      entered.resolve();
      await release.promise;
      await next();
    });
    for (let index = 0; index < 3; index++) cold.mockNextResponse({ type: 'text', text: 'Continue saved work.' });
    const autonomous = loop.enqueue(new MessageStepRequest({ role: 'user', content: [{ type: 'text', text: 'Resume the saved goal.' }], toolCalls: [],
      origin: { kind: 'system_trigger', name: 'goal_continuation' } }, { admission: 'newTurn' }));
    await entered.promise;
    try {
      expect(loop.status().state).toBe('running');
      expect(loop.tryAcquireQuiescence()).toBeUndefined();
      expect(svc.getModelSwitch(input.operationId)).toEqual(receipt);
      expect(svc.listModelSwitches()).toMatchObject([{ receipt, queueIndex: -1 }]);
      expect(await svc.recoverModelSwitch(input.operationId, 'retry')).toEqual(receipt);
      expect(await svc.switchModel(input)).toEqual(receipt);
      expect(svc.hasReadyPending()).toBe(false);
      loop.enqueue(new MessageStepRequest({ role: 'user', content: [{ type: 'text', text: 'Peer result is ready.' }], toolCalls: [],
        origin: { kind: 'agent_message', messageId: 'peer-result', senderAgentId: 'peer', senderTaskName: 'example' } }, { admission: 'activeOrNewTurn' }));
      loop.enqueue(new ContinuationStepRequest());
    } finally {
      release.resolve();
      await hook.dispose();
    }
    const turn = (await autonomous.assigned).turn;
    expect(await turn!.result).toMatchObject({ type: 'completed' });
    const journal = await records(cold);
    const requests = journal.filter((record) => record.type === 'llm.request');
    expect(requests).toHaveLength(3);
    for (const request of requests) expect(request).toMatchObject({ modelAlias: NEW, thinkingEffort: 'max' });
    expect(cold.get(IAgentProfileService).data()).toMatchObject({ modelAlias: NEW, thinkingLevel: 'max' });
    expect(svc.getModelSwitch(input.operationId)).toEqual(receipt);
    expect(svc.list().hold).toBeUndefined();
    expect(journal.filter((record) => record.type === 'agent.model_switch')).toHaveLength(1);
    expect(journal.filter((record) => record.type === 'prompt.model_switch_queued')).toHaveLength(2);
  });

  it('keeps control items behind edit holds, edits and cancels pending choices, and preserves recovery holds', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    vi.spyOn(ctx.get(IAgentTaskService), 'list').mockReturnValue([{ kind: 'agent', taskId: 'child', status: 'running' } as never]);
    await svc.enqueue({ id: 'prior', message: { role: 'user', content: [{ type: 'text', text: 'Wait for child.' }], toolCalls: [] }, appendTiming: 'subagents_done', execution: { model: OLD } });
    svc.setEditHold('prior', true);
    expect(await svc.switchModel({ operationId: 'pending', model: NEW, mode: 'fresh' })).toMatchObject({ state: 'pending' });
    await svc.updateModelSwitch({ operationId: 'pending', model: NEW, mode: 'direct' }, 0);
    expect(svc.listModelSwitches()[0]).toMatchObject({ revision: 1, queueIndex: 1, input: { mode: 'direct' } });
    const cold = await host();
    await cold.restore(await records(ctx));
    const restored = cold.get(IAgentPromptService);
    expect(restored.list().hold).toEqual({ reason: 'recovery', count: 2 });
    expect(restored.abort('prior')).toBe(true);
    expect(restored.list().pending).toEqual([]);
    expect(restored.list().hold).toEqual({ reason: 'recovery', count: 1 });
    expect(cold.llmCalls).toHaveLength(0);
    expect(await restored.cancelModelSwitch('pending')).toMatchObject({ state: 'cancelled' });
    expect(restored.list().hold).toBeUndefined();
    expect(await svc.cancelModelSwitch('pending')).toMatchObject({ state: 'cancelled' });
    expect(svc.list().pending[0]).toMatchObject({ id: 'prior', revision: 0, appendTiming: 'subagents_done', execution: { model: OLD } });
    expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
  });

  describe('queued control dependencies', () => {
  it('safe Send now retains a failed original delivery until an explicit normal retry', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const entered = deferred<void>();
    const release = deferred<void>();
    ctx.get(IAgentLoopService).hooks.onDidFinishStep.register('failed-switch-boundary', async (step, next) => {
      if (step.step === 1) { entered.resolve(); await release.promise; }
      await next();
    });
    ctx.mockNextResponse({ type: 'text', text: 'Current work finished.' });
    const active = await svc.enqueue({ id: 'failed-active', message: { role: 'user', content: [{ type: 'text', text: 'Current work.' }], toolCalls: [] } });
    await entered.promise;
    await svc.switchModel({ operationId: 'failed-safe-choice', model: NEW, mode: 'direct' });
    const original = await svc.enqueue({ id: 'failed-safe-original', message: { role: 'user', content: [{ type: 'text', text: 'Preserve this exact question if switching fails.' }], toolCalls: [] }, execution: { afterModelSwitch: 'failed-safe-choice' } });
    const prepare = vi.spyOn(ctx.get(IAgentProfileService), 'prepareModelSwitchBinding').mockRejectedValueOnce(new Error('target unavailable'));
    expect(await svc.steer([original.id])).toEqual([original]);
    release.resolve();
    await active.completion;
    expect(svc.getModelSwitch('failed-safe-choice')).toMatchObject({ state: 'failed', error: { message: 'target unavailable' } });
    expect(original.state).toBe('pending');
    expect(svc.list().pending[0]?.message.content).toEqual(original.message.content);
    expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
    expect(ctx.llmCalls).toHaveLength(1);
    expect(prepare).toHaveBeenCalledTimes(1);
    ctx.mockNextResponse({ type: 'text', text: 'Original recovered question answered.' });
    expect(await svc.recoverModelSwitch('failed-safe-choice', 'retry')).toMatchObject({ state: 'completed' });
    expect((await original.completion).state).toBe('completed');
    const journal = await records(ctx);
    expect(journal.filter(record => record.type === 'turn.prompt' && record['promptId'] === original.id)).toHaveLength(1);
    expect(journal.filter(record => record.type === 'agent.model_switch')).toHaveLength(1);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: NEW }]);
  });

  it('safe model delivery retains an unrelated permission change for its own turn', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const entered = deferred<void>();
    const release = deferred<void>();
    const resumed = deferred<void>();
    const finish = deferred<void>();
    ctx.get(IAgentLoopService).hooks.onDidFinishStep.register('unrelated-settings-boundary', async (step, next) => {
      if (step.step === 1) { entered.resolve(); await release.promise; }
      if (step.step === 2 && step.turnId === 0) { resumed.resolve(); await finish.promise; }
      await next();
    });
    for (const text of ['Initial response.', 'Existing continuation.', 'Own-turn answer.']) ctx.mockNextResponse({ type: 'text', text });
    const active = await svc.enqueue({ id: 'permission-active', message: { role: 'user', content: [{ type: 'text', text: 'Existing work.' }], toolCalls: [] } });
    await entered.promise;
    ctx.get(IAgentLoopService).enqueue(new ContinuationStepRequest());
    await svc.switchModel({ operationId: 'permission-model-choice', model: NEW, mode: 'direct' });
    const dependent = await svc.enqueue({ id: 'permission-original', message: { role: 'user', content: [{ type: 'text', text: 'Use the selected model in my changed permission mode.' }], toolCalls: [] }, execution: { afterModelSwitch: 'permission-model-choice', permissionMode: 'yolo' } });
    await svc.steer([dependent.id]);
    release.resolve();
    await resumed.promise;
    expect(ctx.get(IAgentPermissionModeService).mode).not.toBe('yolo');
    expect(dependent.state).toBe('pending');
    finish.resolve();
    await active.completion;
    expect((await dependent.completion).state).toBe('completed');
    expect(ctx.get(IAgentPermissionModeService).mode).toBe('yolo');
    const journal = await records(ctx);
    expect(journal.filter(record => record.type === 'turn.prompt' && record['promptId'] === dependent.id)).toHaveLength(1);
    expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === dependent.id)).toHaveLength(0);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: NEW }, { modelAlias: NEW }]);
  });

  it('safe Send now restores a historical completed dependency binding without replaying its context operation', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    await svc.switchModel({ operationId: 'historical-binding', model: NEW, mode: 'fresh' });
    await svc.switchModel({ operationId: 'later-current-binding', model: OLD, mode: 'direct' });
    const entered = deferred<void>();
    const release = deferred<void>();
    ctx.get(IAgentLoopService).hooks.onDidFinishStep.register('historical-boundary', async (step, next) => {
      if (step.step === 1) { entered.resolve(); await release.promise; }
      await next();
    });
    ctx.mockNextResponse({ type: 'text', text: 'Current model response.' });
    ctx.mockNextResponse({ type: 'text', text: 'Captured model answer.' });
    const active = await svc.enqueue({ id: 'historical-active', message: { role: 'user', content: [{ type: 'text', text: 'Continue current work.' }], toolCalls: [] } });
    await entered.promise;
    const dependent = await svc.enqueue({ id: 'historical-original', message: { role: 'user', content: [{ type: 'text', text: 'Use the binding captured for this message.' }], toolCalls: [] }, execution: { afterModelSwitch: 'historical-binding' } });
    await svc.steer([dependent.id]);
    release.resolve();
    expect((await dependent.completion).state).toBe('completed');
    await active.completion;
    const journal = await records(ctx);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: NEW }]);
    expect(journal.filter(record => record.type === 'agent.model_switch' && record['operationId'] === 'historical-binding')).toHaveLength(1);
    expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === dependent.id)).toHaveLength(1);
  });

  it('safe Send now consumes different captured switch bindings at separate request boundaries', async () => {
    const scripted = createScriptedGenerate();
    const entered = deferred<void>();
    const release = deferred<void>();
    const ctx = await host(async (...args) => {
      if (scripted.calls.length === 0) { entered.resolve(); await release.promise; }
      return scripted.generate(...args);
    });
    const svc = ctx.get(IAgentPromptService);
    for (const text of ['Initial response.', 'First selected answer.', 'Second selected answer.']) scripted.mockNextResponse({ type: 'text', text });
    const active = await svc.enqueue({ id: 'multi-active', message: { role: 'user', content: [{ type: 'text', text: 'Existing work.' }], toolCalls: [] } });
    await entered.promise;
    await svc.switchModel({ operationId: 'multi-first', model: NEW, mode: 'direct' });
    const first = await svc.enqueue({ id: 'multi-question-first', message: { role: 'user', content: [{ type: 'text', text: 'Question for the first selected binding.' }], toolCalls: [] }, execution: { afterModelSwitch: 'multi-first' } });
    await svc.switchModel({ operationId: 'multi-second', model: OLD, mode: 'direct' });
    const second = await svc.enqueue({ id: 'multi-question-second', message: { role: 'user', content: [{ type: 'text', text: 'Question for the second selected binding.' }], toolCalls: [] }, execution: { afterModelSwitch: 'multi-second' } });
    expect(await svc.steer([first.id, second.id])).toEqual([first, second]);
    release.resolve();
    expect((await first.completion).state).toBe('completed');
    expect((await second.completion).state).toBe('completed');
    await active.completion;
    const journal = await records(ctx);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: NEW }, { modelAlias: OLD }]);
    expect(JSON.stringify(scripted.calls[1])).toContain('Question for the first selected binding.');
    expect(JSON.stringify(scripted.calls[1])).not.toContain('Question for the second selected binding.');
    expect(JSON.stringify(scripted.calls[2])).toContain('Question for the second selected binding.');
    for (const item of [first, second]) expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === item.id)).toHaveLength(1);
  });

  it('safe Send now holds the boundary on uncertain completion and normal retry consumes the accepted message once', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const loop = ctx.get(IAgentLoopService);
    const entered = deferred<void>();
    const release = deferred<void>();
    loop.hooks.onDidFinishStep.register('uncertain-boundary', async (step, next) => {
      if (step.step === 1) { entered.resolve(); await release.promise; }
      await next();
    });
    ctx.mockNextResponse({ type: 'text', text: 'Current request finished.' });
    ctx.mockNextResponse({ type: 'text', text: 'Recovered original message.' });
    const active = await svc.enqueue({ id: 'uncertain-active', message: { role: 'user', content: [{ type: 'text', text: 'Existing work.' }], toolCalls: [] } });
    await entered.promise;
    loop.enqueue(new ContinuationStepRequest());
    await svc.switchModel({ operationId: 'uncertain-safe-switch', model: NEW, mode: 'fresh' });
    const dependent = await svc.enqueue({ id: 'uncertain-original', message: { role: 'user', content: [{ type: 'text', text: 'My original recoverable question.' }], toolCalls: [] }, execution: { afterModelSwitch: 'uncertain-safe-switch' } });
    vi.spyOn(ctx.get(ISessionMetadata), 'updateAgent').mockRejectedValueOnce(new Error('metadata unavailable'));
    await svc.steer([dependent.id]);
    release.resolve();
    await vi.waitFor(() => expect(svc.getModelSwitch('uncertain-safe-switch')).toMatchObject({ state: 'preparing', error: { message: 'metadata unavailable' } }));
    expect(ctx.llmCalls).toHaveLength(1);
    expect(dependent.state).toBe('pending');
    expect(await svc.recoverModelSwitch('uncertain-safe-switch', 'retry')).toMatchObject({ state: 'completed' });
    expect((await dependent.completion).state).toBe('completed');
    await active.completion;
    const journal = await records(ctx);
    expect(journal.filter(record => record.type === 'agent.model_switch')).toHaveLength(1);
    expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === dependent.id)).toHaveLength(1);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: NEW }]);
    expect(JSON.stringify(ctx.llmCalls[1])).toContain('My original recoverable question.');
  });

  it('safe Send now waits for the tool result and preserves it in the next request', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const entered = deferred<void>();
    const release = deferred<void>();
    const tool: ExecutableTool<{ query: string }> = {
      name: 'Lookup', foregroundPolicy: 'instant', description: 'Look up a test value.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      resolveExecution: () => ({ approvalRule: 'Lookup', execute: async () => {
        entered.resolve(); await release.promise; return { output: 'complete-original-tool-result' };
      } }),
    };
    ctx.get(IAgentPermissionModeService).setMode('yolo');
    ctx.get(IAgentProfileService).update({ activeToolNames: ['Lookup'] });
    ctx.get(IAgentToolRegistryService).register(tool);
    ctx.mockNextResponse({ type: 'text', text: 'Look up the original value.' }, { type: 'function', id: 'original-lookup', name: 'Lookup', arguments: '{"query":"moon"}' });
    ctx.mockNextResponse({ type: 'text', text: 'Selected model received the complete result.' });
    const active = await svc.enqueue({ id: 'tool-active', message: { role: 'user', content: [{ type: 'text', text: 'Start the lookup.' }], toolCalls: [] } });
    await entered.promise;
    expect(await svc.switchModel({ operationId: 'tool-pending', model: NEW, mode: 'direct' })).toMatchObject({ state: 'pending' });
    const dependent = await svc.enqueue({ id: 'tool-dependent', message: { role: 'user', content: [{ type: 'text', text: 'Use the complete lookup result on my selected model.' }], toolCalls: [] }, execution: { afterModelSwitch: 'tool-pending' } });
    await svc.steer([dependent.id]);
    expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
    expect(ctx.llmCalls).toHaveLength(1);
    release.resolve();
    expect((await dependent.completion).state).toBe('completed');
    await active.completion;
    const journal = await records(ctx);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: NEW }]);
    const switched = journal.findIndex(record => record.type === 'agent.model_switch');
    const result = journal.findIndex(record => record.type === 'context.append_loop_event' && JSON.stringify(record).includes('complete-original-tool-result'));
    expect(result).toBeGreaterThan(-1);
    expect(switched).toBeGreaterThan(result);
    expect(JSON.stringify(ctx.llmCalls[1])).toContain('complete-original-tool-result');
    expect(JSON.stringify(ctx.llmCalls[1])).toContain('Use the complete lookup result on my selected model.');
    expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === dependent.id)).toHaveLength(1);
  });

  });

  it.each([false, true])('safe Send now binds controls to its message without a switch queue item; cancel=%s', async cancel => {
    const scripted = createScriptedGenerate();
    const streaming = deferred<void>();
    const release = deferred<void>();
    let calls = 0;
    const ctx = await host(async (...args) => {
      if (++calls === 1) { streaming.resolve(); await release.promise; }
      return scripted.generate(...args);
    });
    ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models,
      [NEW]: { ...ctx.kimiConfig.models![NEW]!, capabilities: ['thinking'], supportEfforts: ['high', 'max'], defaultEffort: 'high' },
    } };
    const svc = ctx.get(IAgentPromptService);
    scripted.mockNextResponse({ type: 'text', text: 'Old request completed intact.' });
    scripted.mockNextResponse({ type: 'text', text: 'New request consumes the original message.' });
    const active = await svc.enqueue({ id: 'active-binding', message: { role: 'user', content: [{ type: 'text', text: 'Existing work.' }], toolCalls: [] } });
    await streaming.promise;
    const selected = await svc.enqueue({ id: 'bound-message', message: { role: 'user', content: [{ type: 'text', text: 'Continue on the selected binding.' }], toolCalls: [] }, execution: { model: NEW, thinking: 'max' } });
    await expect(svc.steer([selected.id])).resolves.toEqual([selected]);
    expect(svc.listModelSwitches()).toEqual([]);
    expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
    expect(calls).toBe(1);
    if (cancel) svc.abort(selected.id);
    release.resolve();
    expect((await active.completion).state).toBe('completed');
    expect((await selected.completion).state).toBe(cancel ? 'cancelled' : 'completed');
    const journal = await records(ctx);
    expect(journal.filter(record => record.type === 'prompt.model_switch_queued')).toEqual([]);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject(cancel
      ? [{ modelAlias: OLD }]
      : [{ modelAlias: OLD }, { modelAlias: NEW, thinkingEffort: 'max' }]);
    expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === selected.id)).toHaveLength(cancel ? 0 : 1);
    if (cancel) expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
    else expect(JSON.stringify(scripted.calls[1])).toContain('Continue on the selected binding.');
  });

  it.each([false, true])('ordinary launch guards the prepared binding commit; cancel during preparation=%s', async cancel => {
    const scripted = createScriptedGenerate();
    const prepared = deferred<void>();
    const releasePrepare = deferred<void>();
    const ctx = await host(scripted.generate);
    ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models,
      [NEW]: { ...ctx.kimiConfig.models![NEW]!, capabilities: ['thinking'], supportEfforts: ['high', 'max'], defaultEffort: 'high' },
    } };
    const profile = ctx.get(IAgentProfileService);
    profile.update({ profileName: 'example-profile' });
    const prepare = profile.prepareModelSwitchBinding.bind(profile);
    vi.spyOn(profile, 'prepareModelSwitchBinding').mockImplementation(async (...args) => {
      const binding = await prepare(...args);
      prepared.resolve();
      await releasePrepare.promise;
      return binding;
    });
    const svc = ctx.get(IAgentPromptService);
    scripted.mockNextResponse({ type: 'text', text: 'Selected message completed.' });
    try {
      const admission = svc.enqueue({ id: 'ordinary-prepare-selected', message: { role: 'user', content: [{ type: 'text', text: 'Original selected message.' }], toolCalls: [] }, execution: { model: NEW, thinking: 'max' } });
      await prepared.promise;
      expect(profile.data()).toMatchObject({ modelAlias: OLD, thinkingLevel: 'off' });
      if (cancel) expect(svc.abort('ordinary-prepare-selected')).toBe(true);
      releasePrepare.resolve();
      const selected = await admission;
      expect((await selected.completion).state).toBe(cancel ? 'cancelled' : 'completed');
      await ctx.get(IAgentLoopService).settled();
      expect(profile.data()).toMatchObject(cancel ? { modelAlias: OLD, thinkingLevel: 'off' } : { modelAlias: NEW, thinkingLevel: 'max' });
      expect((await ctx.get(ISessionMetadata).read()).agents?.['main']).toMatchObject(cancel ? { model: OLD, thinkingEffort: 'off' } : { model: NEW, thinkingEffort: 'max' });
      const journal = await records(ctx);
      expect(journal.filter(record => record.type === 'llm.request')).toMatchObject(cancel ? [] : [{ modelAlias: NEW, thinkingEffort: 'max' }]);
      expect(journal.filter(record => record.type === 'turn.prompt' && record['promptId'] === selected.id)).toHaveLength(cancel ? 0 : 1);
      expect(journal.filter(record => record.type === 'prompt.model_switch_queued')).toEqual([]);
      expect(scripted.calls).toHaveLength(cancel ? 0 : 1);
    } finally { releasePrepare.resolve(); }
  });

  it.each(['stop', 'provider-failure'] as const)('accepted Send now survives %s before its binding boundary', async interruption => {
    const scripted = createScriptedGenerate();
    const entered = deferred<void>();
    const release = deferred<void>();
    let calls = 0;
    const ctx = await host(async (...args) => {
      if (++calls === 1) {
        entered.resolve();
        await release.promise;
        if (interruption === 'provider-failure') throw new Error('Example provider failed');
      }
      return scripted.generate(...args);
    });
    ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models,
      [NEW]: { ...ctx.kimiConfig.models![NEW]!, capabilities: ['image_in', 'thinking'], supportEfforts: ['high', 'max'], defaultEffort: 'high' },
    } };
    const svc = ctx.get(IAgentPromptService);
    scripted.mockNextResponse({ type: 'text', text: 'Selected request completed.' });
    try {
      const active = await svc.enqueue({ id: 'interrupted-active', message: { role: 'user', content: [{ type: 'text', text: 'Existing request.' }], toolCalls: [] } });
      await entered.promise;
      const input = { id: 'interrupted-selected', userMessageId: 'interrupted-logical', message: { role: 'user' as const, content: [{ type: 'text' as const, text: 'Preserve the original immediate request.', presentation: { title: 'Original attachment' } }, { type: 'image_url' as const, imageUrl: { url: 'https://example.test/original.png', id: 'original-image', name: 'original.png' } }], toolCalls: [] }, execution: { model: NEW, thinking: 'max' } };
      const selected = await svc.enqueue(input);
      await svc.steer([selected.id]);
      if (interruption === 'stop') expect(svc.abort(active.id)).toBe(true);
      release.resolve();
      expect((await active.completion).state).toBe(interruption === 'stop' ? 'cancelled' : 'failed');
      expect((await selected.completion).state).toBe('completed');
      expect(selected).toMatchObject({ id: input.id, userMessageId: input.userMessageId, execution: input.execution, message: { content: input.message.content } });
      expect(ctx.get(IAgentProfileService).data()).toMatchObject({ modelAlias: NEW, thinkingLevel: 'max' });
      const journal = await records(ctx);
      expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: NEW, thinkingEffort: 'max' }]);
      expect(journal.filter(record => (record.type === 'turn.steer' || record.type === 'turn.prompt') && record['promptId'] === input.id)).toHaveLength(1);
      expect(journal.filter(record => record.type === 'prompt.enqueued' && record['promptId'] === input.id)).toMatchObject([{ userMessageId: input.userMessageId, message: { content: input.message.content }, execution: input.execution }]);
      expect(JSON.stringify(scripted.calls)).toContain('https://example.test/original.png');
      const cold = await host();
      await cold.restore(journal);
      expect(cold.get(IAgentPromptService).list().pending).toEqual([]);
      await expect((await cold.get(IAgentPromptService).enqueue(input)).completion).resolves.toMatchObject({ state: 'completed' });
      expect(cold.llmCalls).toEqual([]);
    } finally { release.resolve(); }
  });

  it.each(['stop', 'provider-failure'] as const)('launched Send now records %s and cold recovery does not replay an unknown launch', async interruption => {
    const scripted = createScriptedGenerate();
    const firstEntered = deferred<void>();
    const releaseFirst = deferred<void>();
    const secondEntered = deferred<void>();
    const releaseSecond = deferred<void>();
    let calls = 0;
    const ctx = await host(async (...args) => {
      if (++calls === 1) { firstEntered.resolve(); await releaseFirst.promise; }
      else {
        args[5]?.onRequestStart?.();
        secondEntered.resolve();
        await releaseSecond.promise;
        if (interruption === 'provider-failure') throw new Error('Example provider failed');
      }
      return scripted.generate(...args);
    });
    ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models,
      [NEW]: { ...ctx.kimiConfig.models![NEW]!, capabilities: ['thinking'], supportEfforts: ['high', 'max'], defaultEffort: 'high' },
    } };
    const svc = ctx.get(IAgentPromptService);
    scripted.mockNextResponse({ type: 'text', text: 'Existing request completed.' });
    scripted.mockNextResponse({ type: 'text', text: 'Selected request completed.' });
    try {
      const active = await svc.enqueue({ id: 'launched-active', message: { role: 'user', content: [{ type: 'text', text: 'Existing request.' }], toolCalls: [] } });
      await firstEntered.promise;
      const input = { id: 'launched-selected', userMessageId: 'launched-logical', message: { role: 'user' as const, content: [{ type: 'text' as const, text: 'Keep my selected request identity.' }], toolCalls: [] }, execution: { model: NEW, thinking: 'max' } };
      const selected = await svc.enqueue(input);
      await svc.steer([selected.id]);
      releaseFirst.resolve();
      await secondEntered.promise;
      const interruptedJournal = await records(ctx);
      const coldUnknown = await host();
      await coldUnknown.restore(interruptedJournal);
      expect(coldUnknown.get(IAgentPromptService).list().pending).toEqual([]);
      await expect(coldUnknown.get(IAgentPromptService).enqueue(input)).rejects.toMatchObject({ code: 'prompt.id_conflict' });
      expect(coldUnknown.llmCalls).toEqual([]);
      if (interruption === 'stop') expect(svc.abort(selected.id)).toBe(true);
      releaseSecond.resolve();
      await active.completion;
      expect((await selected.completion).state).toBe(interruption === 'stop' ? 'cancelled' : 'failed');
      const journal = await records(ctx);
      expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: NEW, thinkingEffort: 'max' }]);
      expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === input.id)).toHaveLength(1);
      expect(journal.filter(record => record.type === 'prompt.steered')).toMatchObject([{ promptIds: [input.id] }]);
      const coldTerminal = await host();
      await coldTerminal.restore(journal);
      await expect((await coldTerminal.get(IAgentPromptService).enqueue(input)).completion).resolves.toMatchObject({ state: interruption === 'stop' ? 'cancelled' : 'failed' });
      expect(coldTerminal.llmCalls).toEqual([]);
    } finally { releaseFirst.resolve(); releaseSecond.resolve(); }
  });

  it.each(['cancel', 'preserve-pending'] as const)('ordinary launch settles owned preparation before %s close', async mode => {
    const scripted = createScriptedGenerate();
    const prepared = deferred<void>();
    const releasePrepare = deferred<void>();
    const ctx = await host(scripted.generate);
    const profile = ctx.get(IAgentProfileService);
    profile.update({ profileName: 'example-profile' });
    const prepare = profile.prepareModelSwitchBinding.bind(profile);
    vi.spyOn(profile, 'prepareModelSwitchBinding').mockImplementation(async (...args) => {
      const binding = await prepare(...args);
      prepared.resolve();
      await releasePrepare.promise;
      return binding;
    });
    const svc = ctx.get(IAgentPromptService);
    const input = { id: 'ordinary-close-selected', userMessageId: 'ordinary-close-logical', message: { role: 'user' as const, content: [{ type: 'text' as const, text: 'Original message survives a normal close.' }], toolCalls: [] }, execution: { model: NEW } };
    try {
      const admission = svc.enqueue(input);
      await prepared.promise;
      let drained = false;
      const closing = svc.drain(new Error('Example owner closed'), mode).then(() => { drained = true; });
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(drained).toBe(false);
      releasePrepare.resolve();
      await closing;
      const selected = await admission;
      expect((await selected.completion).state).toBe('cancelled');
      expect(profile.getModel()).toBe(OLD);
      await ctx.get(IWireService).flush();
      const identity = ctx.get(IAgentStateService).get(promptIdentityKey).get(input.id);
      expect(identity).toMatchObject(mode === 'cancel' ? { phase: 'terminal', terminal: { state: 'cancelled' } } : { phase: 'pending' });
      const cold = await host();
      await cold.restore(await records(ctx));
      expect(cold.get(IAgentPromptService).list().pending).toMatchObject(mode === 'cancel' ? [] : [{ id: input.id, userMessageId: input.userMessageId, execution: input.execution, message: { content: input.message.content } }]);
      expect(cold.llmCalls).toEqual([]);
    } finally { releasePrepare.resolve(); }
  });

  it('ordinary launch retains a binding committed before cancellation without launching its message', async () => {
    const scripted = createScriptedGenerate();
    const committed = deferred<void>();
    const releaseMetadata = deferred<void>();
    const ctx = await host(scripted.generate);
    ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models,
      [NEW]: { ...ctx.kimiConfig.models![NEW]!, capabilities: ['thinking'], supportEfforts: ['high', 'max'], defaultEffort: 'high' },
    } };
    const profile = ctx.get(IAgentProfileService);
    profile.update({ profileName: 'example-profile' });
    const prepare = profile.prepareModelSwitchBinding.bind(profile);
    vi.spyOn(profile, 'prepareModelSwitchBinding').mockImplementation(async (...args) => {
      const binding = await prepare(...args);
      return { ...binding, syncMetadata: async () => {
        committed.resolve();
        await releaseMetadata.promise;
        await binding.syncMetadata();
      } };
    });
    const svc = ctx.get(IAgentPromptService);
    try {
      const admission = svc.enqueue({ id: 'ordinary-commit-selected', message: { role: 'user', content: [{ type: 'text', text: 'Original committed message.' }], toolCalls: [] }, execution: { model: NEW, thinking: 'max' } });
      await committed.promise;
      expect(profile.getModel()).toBe(NEW);
      expect(svc.abort('ordinary-commit-selected')).toBe(true);
      releaseMetadata.resolve();
      const selected = await admission;
      expect((await selected.completion).state).toBe('cancelled');
      await ctx.get(IAgentLoopService).settled();
      expect(profile.data()).toMatchObject({ modelAlias: NEW, thinkingLevel: 'max' });
      expect((await ctx.get(ISessionMetadata).read()).agents?.['main']).toMatchObject({ model: NEW, thinkingEffort: 'max' });
      const journal = await records(ctx);
      expect(journal.filter(record => record.type === 'llm.request' || record.type === 'turn.prompt')).toEqual([]);
      expect(scripted.calls).toEqual([]);
    } finally { releaseMetadata.resolve(); }
  });

  it.each([false, true])('safe Send now guards the real prepared binding commit; cancel during preparation=%s', async cancel => {
    const scripted = createScriptedGenerate();
    const streaming = deferred<void>();
    const releaseRequest = deferred<void>();
    const prepared = deferred<void>();
    const releasePrepare = deferred<void>();
    let calls = 0;
    const ctx = await host(async (...args) => {
      if (++calls === 1) { streaming.resolve(); await releaseRequest.promise; }
      return scripted.generate(...args);
    });
    ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models,
      [NEW]: { ...ctx.kimiConfig.models![NEW]!, capabilities: ['thinking'], supportEfforts: ['high', 'max'], defaultEffort: 'high' },
    } };
    const profile = ctx.get(IAgentProfileService);
    profile.update({ profileName: 'example-profile' });
    const prepare = profile.prepareModelSwitchBinding.bind(profile);
    vi.spyOn(profile, 'prepareModelSwitchBinding').mockImplementation(async (...args) => {
      const binding = await prepare(...args);
      prepared.resolve();
      await releasePrepare.promise;
      return binding;
    });
    const svc = ctx.get(IAgentPromptService);
    scripted.mockNextResponse({ type: 'text', text: 'Old request completed intact.' });
    scripted.mockNextResponse({ type: 'text', text: 'Prepared binding consumes the original message.' });
    try {
      const active = await svc.enqueue({ id: 'prepare-active', message: { role: 'user', content: [{ type: 'text', text: 'Existing work.' }], toolCalls: [] } });
      await streaming.promise;
      const selected = await svc.enqueue({ id: 'prepare-selected', message: { role: 'user', content: [{ type: 'text', text: 'Continue on the selected prepared binding.' }], toolCalls: [] }, execution: { model: NEW, thinking: 'max' } });
      await expect(svc.steer([selected.id])).resolves.toEqual([selected]);
      releaseRequest.resolve();
      await prepared.promise;
      expect(profile.data()).toMatchObject({ modelAlias: OLD, thinkingLevel: 'off' });
      if (cancel) expect(svc.abort(selected.id)).toBe(true);
      releasePrepare.resolve();
      expect((await active.completion).state).toBe('completed');
      expect((await selected.completion).state).toBe(cancel ? 'cancelled' : 'completed');
      expect(profile.data()).toMatchObject(cancel ? { modelAlias: OLD, thinkingLevel: 'off' } : { modelAlias: NEW, thinkingLevel: 'max' });
      expect((await ctx.get(ISessionMetadata).read()).agents?.['main']).toMatchObject(cancel ? { model: OLD, thinkingEffort: 'off' } : { model: NEW, thinkingEffort: 'max' });
      const journal = await records(ctx);
      expect(journal.filter(record => record.type === 'llm.request')).toMatchObject(cancel
        ? [{ modelAlias: OLD, thinkingEffort: 'off' }]
        : [{ modelAlias: OLD, thinkingEffort: 'off' }, { modelAlias: NEW, thinkingEffort: 'max' }]);
      expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === selected.id)).toHaveLength(cancel ? 0 : 1);
      expect(journal.filter(record => record.type === 'turn.prompt' && record['promptId'] === selected.id)).toHaveLength(0);
      expect(journal.filter(record => record.type === 'prompt.model_switch_queued')).toEqual([]);
      expect(svc.list().pending).toEqual([]);
      expect(calls).toBe(cancel ? 1 : 2);
    } finally { releaseRequest.resolve(); releasePrepare.resolve(); }
  });

  it('safe Send now does not consume effort after cancellation during an unchanged model selection', async () => {
    const scripted = createScriptedGenerate();
    const streaming = deferred<void>();
    const releaseRequest = deferred<void>();
    const selectedModel = deferred<void>();
    const releaseSelection = deferred<void>();
    const ctx = await host(async (...args) => { streaming.resolve(); await releaseRequest.promise; return scripted.generate(...args); });
    ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models,
      [OLD]: { ...ctx.kimiConfig.models![OLD]!, capabilities: ['thinking'], supportEfforts: ['high', 'max'], defaultEffort: 'high' },
    } };
    const profile = ctx.get(IAgentProfileService);
    profile.update({ profileName: 'example-profile' });
    const setModel = profile.setModel.bind(profile);
    vi.spyOn(profile, 'setModel').mockImplementation(async (...args) => {
      const result = await setModel(...args);
      selectedModel.resolve();
      await releaseSelection.promise;
      return result;
    });
    const svc = ctx.get(IAgentPromptService);
    scripted.mockNextResponse({ type: 'text', text: 'Old request completed intact.' });
    try {
      const active = await svc.enqueue({ id: 'effort-active', message: { role: 'user', content: [{ type: 'text', text: 'Existing work.' }], toolCalls: [] } });
      await streaming.promise;
      const selected = await svc.enqueue({ id: 'effort-selected', message: { role: 'user', content: [{ type: 'text', text: 'Use the selected effort.' }], toolCalls: [] }, execution: { model: OLD, thinking: 'max' } });
      await svc.steer([selected.id]);
      releaseRequest.resolve();
      await selectedModel.promise;
      expect(profile.data()).toMatchObject({ modelAlias: OLD, thinkingLevel: 'off' });
      expect(svc.abort(selected.id)).toBe(true);
      releaseSelection.resolve();
      await active.completion;
      expect((await selected.completion).state).toBe('cancelled');
      expect(profile.data()).toMatchObject({ modelAlias: OLD, thinkingLevel: 'off' });
      expect((await ctx.get(ISessionMetadata).read()).agents?.['main']).toMatchObject({ model: OLD, thinkingEffort: 'off' });
      const journal = await records(ctx);
      expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD, thinkingEffort: 'off' }]);
      expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === selected.id)).toEqual([]);
      expect(journal.filter(record => record.type === 'turn.prompt' && record['promptId'] === selected.id)).toEqual([]);
      expect(journal.filter(record => record.type === 'prompt.model_switch_queued')).toEqual([]);
    } finally { releaseRequest.resolve(); releaseSelection.resolve(); }
  });

  it('safe Send now does not roll back a binding committed before message cancellation', async () => {
    const scripted = createScriptedGenerate();
    const streaming = deferred<void>();
    const releaseRequest = deferred<void>();
    const committed = deferred<void>();
    const releaseMetadata = deferred<void>();
    let calls = 0;
    const ctx = await host(async (...args) => {
      if (++calls === 1) { streaming.resolve(); await releaseRequest.promise; }
      return scripted.generate(...args);
    });
    ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models,
      [NEW]: { ...ctx.kimiConfig.models![NEW]!, capabilities: ['thinking'], supportEfforts: ['high', 'max'], defaultEffort: 'high' },
    } };
    const profile = ctx.get(IAgentProfileService);
    profile.update({ profileName: 'example-profile' });
    const prepare = profile.prepareModelSwitchBinding.bind(profile);
    vi.spyOn(profile, 'prepareModelSwitchBinding').mockImplementation(async (...args) => {
      const binding = await prepare(...args);
      return { ...binding, syncMetadata: async () => {
        committed.resolve();
        await releaseMetadata.promise;
        await binding.syncMetadata();
      } };
    });
    const svc = ctx.get(IAgentPromptService);
    scripted.mockNextResponse({ type: 'text', text: 'Old request completed intact.' });
    try {
      const active = await svc.enqueue({ id: 'commit-active', message: { role: 'user', content: [{ type: 'text', text: 'Existing work.' }], toolCalls: [] } });
      await streaming.promise;
      const selected = await svc.enqueue({ id: 'commit-selected', message: { role: 'user', content: [{ type: 'text', text: 'Continue on the selected binding.' }], toolCalls: [] }, execution: { model: NEW, thinking: 'max' } });
      await svc.steer([selected.id]);
      releaseRequest.resolve();
      await committed.promise;
      expect(profile.getModel()).toBe(NEW);
      expect(svc.abort(selected.id)).toBe(true);
      releaseMetadata.resolve();
      await active.completion;
      expect((await selected.completion).state).toBe('cancelled');
      expect(profile.data()).toMatchObject({ modelAlias: NEW, thinkingLevel: 'max' });
      expect((await ctx.get(ISessionMetadata).read()).agents?.['main']).toMatchObject({ model: NEW, thinkingEffort: 'max' });
      const journal = await records(ctx);
      expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }]);
      expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === selected.id)).toEqual([]);
      expect(journal.filter(record => record.type === 'turn.prompt' && record['promptId'] === selected.id)).toEqual([]);
      expect(journal.filter(record => record.type === 'prompt.model_switch_queued')).toEqual([]);
      expect(calls).toBe(1);
    } finally { releaseRequest.resolve(); releaseMetadata.resolve(); }
  });

  it.each(['direct', 'fresh', 'compact'] as const)('retains the streaming request while a legacy queued %s control waits for the next boundary', async mode => {
    const scripted = createScriptedGenerate();
    const streaming = deferred<void>();
    const release = deferred<void>();
    let calls = 0;
    const ctx = await host(async (...args) => {
      if (++calls === 1) { streaming.resolve(); await release.promise; }
      return scripted.generate(...args);
    });
    const svc = ctx.get(IAgentPromptService);
    const loop = ctx.get(IAgentLoopService);
    scripted.mockNextResponse({ type: 'text', text: 'Old request finished intact.' });
    if (mode === 'compact') scripted.mockNextResponse({ type: 'text', text: 'Portable summary of the completed original work.' });
    scripted.mockNextResponse({ type: 'text', text: 'New request sees the original question.' });
    const active = await svc.enqueue({ id: 'streaming-before-switch', message: { role: 'user', content: [{ type: 'text', text: 'Work already underway.' }], toolCalls: [] } });
    await streaming.promise;
    loop.enqueue(new ContinuationStepRequest());
    expect(await svc.switchModel({ operationId: 'streaming-pending', model: NEW, mode })).toMatchObject({ state: 'pending' });
    const input = { id: 'streaming-selected', message: { role: 'user' as const, content: [{ type: 'text' as const, text: 'Unique original question after model selection.' }], toolCalls: [] }, execution: { afterModelSwitch: 'streaming-pending' } };
    const dependent = await svc.enqueue(input);
    expect(await svc.steer([dependent.id])).toEqual([dependent]);
    expect(await svc.steer([dependent.id])).toEqual([dependent]);
    expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
    expect(calls).toBe(1);
    release.resolve();
    expect((await dependent.completion).state).toBe('completed');
    expect((await active.completion).state).toBe('completed');
    const journal = await records(ctx);
    const selectedRequest = mode === 'compact' ? 2 : 1;
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject(mode === 'compact' ? [{ modelAlias: OLD }, { modelAlias: OLD }, { modelAlias: NEW }] : [{ modelAlias: OLD }, { modelAlias: NEW }]);
    expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === input.id)).toHaveLength(1);
    expect(scripted.calls).toHaveLength(selectedRequest + 1);
    expect(JSON.stringify(scripted.calls[selectedRequest])).toContain('Unique original question after model selection.');
    expect(svc.getModelSwitch('streaming-pending')).toMatchObject({ state: 'completed', mode });
  });

  it('consumes a pending switch at the held first-step boundary before an old-binding continuation', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const loop = ctx.get(IAgentLoopService);
    const entered = deferred<void>();
    const release = deferred<void>();
    const hook = loop.hooks.onDidFinishStep.register('hold-first-safe-boundary', async (step, next) => {
      if (step.step === 1) { entered.resolve(); await release.promise; }
      await next();
    });
    ctx.mockNextResponse({ type: 'text', text: 'Current request completed safely.' });
    ctx.mockNextResponse({ type: 'text', text: 'Original message answered on the selected model.' });
    const active = await svc.enqueue({ id: 'active-before-switch', message: { role: 'user', content: [{ type: 'text', text: 'Continue existing work.' }], toolCalls: [] } });
    await entered.promise;
    loop.enqueue(new ContinuationStepRequest());
    expect(await svc.switchModel({ operationId: 'pending-at-boundary', model: NEW, mode: 'direct' })).toMatchObject({ state: 'pending' });
    const input = { id: 'send-pending-switch', message: { role: 'user' as const, content: [{ type: 'text' as const, text: 'Apply my selected model and answer this original message.' }], toolCalls: [] }, execution: { afterModelSwitch: 'pending-at-boundary' } };
    const dependent = await svc.enqueue(input);
    try {
      const [accepted] = await svc.steer([dependent.id]);
      expect(accepted).toBe(dependent);
      expect(svc.getModelSwitch('pending-at-boundary')?.state).toBe('pending');
      expect(ctx.llmCalls).toHaveLength(1);
      expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
    } finally { release.resolve(); await hook.dispose(); }
    expect((await dependent.completion).state).toBe('completed');
    await active.completion;
    const journal = await records(ctx);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: OLD }, { modelAlias: NEW }]);
    expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === input.id)).toHaveLength(1);
    expect(svc.getModelSwitch('pending-at-boundary')?.state).toBe('completed');
    expect(svc.list().pending).toEqual([]);
    expect((await svc.enqueue(input)).state).toBe('completed');
    expect(ctx.llmCalls).toHaveLength(2);
  });

  it('Send now releases a restored completed dependency as one own turn with the original identity and content', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    await svc.switchModel({ operationId: 'send-now-completed', model: NEW, mode: 'direct' });
    vi.spyOn(ctx.get(IAgentTaskService), 'list').mockReturnValue([{ kind: 'agent', taskId: 'child', status: 'running' } as never]);
    const input = { id: 'saved-dependent', message: { role: 'user' as const, content: [{ type: 'text' as const, text: 'Original saved question.' }], toolCalls: [] },
      execution: { afterModelSwitch: 'send-now-completed' }, appendTiming: 'subagents_done' as const };
    await svc.enqueue(input);
    const cold = await host();
    await cold.restore(await records(ctx));
    const restored = cold.get(IAgentPromptService);
    expect(restored.list().hold).toEqual({ reason: 'recovery', count: 1 });
    const before = restored.list().pending[0];
    cold.mockNextResponse({ type: 'text', text: 'Saved question answered.' });
    const [sent] = await restored.steer([input.id]);
    expect((await sent!.completion).state).toBe('completed');
    const journal = await records(cold);
    expect(journal.filter(record => record.type === 'prompt.launch_committed' && record['promptId'] === input.id)).toHaveLength(1);
    expect(await sent!.launched).toBeDefined();
    expect(journal.filter(record => record.type === 'turn.prompt')).toMatchObject([{ promptId: input.id }]);
    expect(journal.some(record => record.type === 'turn.steer')).toBe(false);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: NEW }]);
    expect(sent).toMatchObject({ id: input.id, userMessageId: before!.userMessageId, revision: before!.revision, message: before!.message });
    expect(restored.list().pending).toEqual([]);
    expect(restored.list().hold).toBeUndefined();
    expect((await restored.enqueue(input)).state).toBe('completed');
    expect(cold.llmCalls).toHaveLength(1);
  });

  it('Send now admits a completed dependency at the first autonomous safe boundary', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    await svc.switchModel({ operationId: 'completed-for-own-turn', model: NEW, mode: 'direct' });
    const loop = ctx.get(IAgentLoopService);
    const entered = deferred<void>();
    const release = deferred<void>();
    const hook = loop.hooks.onWillBeginStep.register('hold-autonomous-turn', async (_step, next) => {
      entered.resolve();
      await release.promise;
      await next();
    });
    ctx.mockNextResponse({ type: 'text', text: 'Autonomous work finished.' });
    ctx.mockNextResponse({ type: 'text', text: 'Dependent question answered.' });
    const autonomous = loop.enqueue(new MessageStepRequest({ role: 'user', content: [{ type: 'text', text: 'Autonomous work.' }], toolCalls: [],
      origin: { kind: 'system_trigger', name: 'goal_continuation' } }, { admission: 'newTurn' }));
    await entered.promise;
    const input = { id: 'dependent-own-turn', message: { role: 'user' as const, content: [{ type: 'text' as const, text: 'Use the committed model in my own turn.' }], toolCalls: [] },
      execution: { afterModelSwitch: 'completed-for-own-turn' } };
    const dependent = await svc.enqueue(input);
    try {
      const [sent] = await svc.steer([dependent.id]);
      expect(sent).toBe(dependent);
      expect(dependent.state).toBe('pending');
      expect(ctx.llmCalls).toHaveLength(0);
      expect(svc.list().pending[0]).toMatchObject({ id: input.id, execution: input.execution });
    } finally {
      release.resolve();
      await hook.dispose();
    }
    const first = (await autonomous.assigned).turn;
    const second = await dependent.launched;
    expect(second?.id).toBe(first?.id);
    expect((await dependent.completion).state).toBe('completed');
    const journal = await records(ctx);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(journal.filter(record => record.type === 'turn.prompt' && record['promptId'] === input.id)).toHaveLength(0);
    expect(journal.filter(record => record.type === 'turn.steer' && record['promptId'] === input.id)).toHaveLength(1);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([{ modelAlias: NEW }, { modelAlias: NEW }]);
  });

  it.each(['pending', 'preparing', 'failed', 'cancelled'] as const)('Send now accepts %s recovery intent without reviving cancellation', async (state) => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const input = { operationId: 'unresolved-switch', model: NEW, mode: 'direct' as const };
    if (state === 'pending' || state === 'cancelled') {
      vi.spyOn(ctx.get(IAgentTaskService), 'list').mockReturnValue([{ kind: 'agent', taskId: 'child', status: 'running' } as never]);
      await svc.enqueue({ id: 'edit-held', message: { role: 'user', content: [{ type: 'text', text: 'Existing queued work.' }], toolCalls: [] }, appendTiming: 'subagents_done' });
      svc.setEditHold('edit-held', true);
    } else if (state === 'preparing') {
      vi.spyOn(ctx.get(IEventDispatcher), 'flush').mockRejectedValueOnce(new Error('flush unavailable'));
    } else {
      vi.spyOn(ctx.get(IAgentProfileService), 'prepareModelSwitchBinding').mockRejectedValueOnce(new Error('binding unavailable'));
    }
    await svc.switchModel(input);
    if (state === 'cancelled') await svc.cancelModelSwitch(input.operationId);
    expect(svc.getModelSwitch(input.operationId)?.state).toBe(state);
    const dependent = await svc.enqueue({ id: 'unresolved-dependent', message: { role: 'user', content: [{ type: 'text', text: 'Wait for my selected switch.' }], toolCalls: [] }, execution: { afterModelSwitch: input.operationId } });
    const before = svc.list().pending.find(item => item.id === dependent.id);
    ctx.mockNextResponse({ type: 'text', text: 'Original question consumed once.' });
    expect(await svc.steer([dependent.id])).toEqual([dependent]);
    if (state === 'cancelled') {
      await ctx.get(IAgentLoopService).atStepBoundary(async () => {});
      expect(svc.list().pending.find(item => item.id === dependent.id)).toEqual(before);
      expect(dependent.state).toBe('pending');
      expect(ctx.llmCalls).toHaveLength(0);
      expect(svc.getModelSwitch(input.operationId)?.state).toBe('cancelled');
    } else {
      expect((await dependent.completion).state).toBe('completed');
      expect(ctx.get(IAgentProfileService).getModel()).toBe(NEW);
      expect(ctx.llmCalls).toHaveLength(1);
      expect(svc.getModelSwitch(input.operationId)?.state).toBe('completed');
      expect((await records(ctx)).filter(record => record.type === 'agent.model_switch')).toHaveLength(1);
    }
  });

  it('skips an earlier not-ready message and runs a successful dependency exactly once on its committed binding', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    vi.spyOn(ctx.get(IAgentTaskService), 'list').mockReturnValue([{ kind: 'agent', taskId: 'child', status: 'running' } as never]);
    await svc.enqueue({ id: 'delayed', message: { role: 'user', content: [{ type: 'text', text: 'Old delayed message.' }, { type: 'image_url', imageUrl: { url: 'https://example.test/attachment.png', id: 'original-attachment', name: 'attachment.png' } }], toolCalls: [] }, appendTiming: 'subagents_done', execution: { model: OLD } });
    const previous = svc.list().pending[0];
    const receipt = await svc.switchModel({ operationId: 'ready-control', model: NEW, mode: 'fresh' });
    expect(receipt.state).toBe('completed');
    ctx.mockNextResponse({ type: 'text', text: 'Done.' });
    const dependency = await svc.enqueue({ id: 'dependent', message: { role: 'user', content: [{ type: 'text', text: 'Continue on new model.' }], toolCalls: [] }, execution: { afterModelSwitch: 'ready-control' } });
    await dependency.completion;
    expect(ctx.get(IAgentProfileService).getModel()).toBe(NEW);
    expect(ctx.llmCalls).toHaveLength(1);
    expect(svc.list().pending.map((item) => item.id)).toEqual(['delayed']);
    expect(svc.list().pending[0]).toEqual(previous);
    expect((await records(ctx)).filter((record) => record.type === 'prompt.launch_committed' && record['promptId'] === 'dependent')).toHaveLength(1);
  });

  it.each(['keep_original', 'retry'] as const)('preserves failed switch recovery for %s live and on replay under retirement pressure', async action => {
    const failure = deferred<void>();
    const scripted = createScriptedGenerate();
    let offline = true;
    const ctx = await host(async (...args) => {
      if (offline) {
        await failure.promise;
        throw new Error('offline');
      }
      return scripted.generate(...args);
    });
    const svc = ctx.get(IAgentPromptService);
    for (let i = 0; i < 64; i++) {
      expect((await svc.switchModel({ operationId: `setting-${i}`, model: OLD, mode: 'direct', intent: 'setting' })).state).toBe('completed');
    }
    ctx.appendExchange(1, 'Existing task.', 'Previous result.', 20);
    const input = { id: 'P', message: { role: 'user' as const, content: [{ type: 'text' as const, text: 'Wait for X.' }], toolCalls: [] }, execution: { afterModelSwitch: 'X' } };
    expect((await svc.switchModel({ operationId: 'X', model: NEW, mode: 'compact' })).state).toBe('preparing');
    const pending = await svc.enqueue(input);
    expect(pending.state).toBe('pending');
    failure.resolve();
    await vi.waitFor(() => expect(svc.getModelSwitch('X')?.state).toBe('failed'));
    offline = false;
    const fail = vi.spyOn(ctx.get(IAgentFullCompactionService), 'prepareSummary').mockRejectedValue(new Error('offline'));
    for (let i = 0; i < 65; i++) {
      expect((await svc.switchModel({ operationId: `retired-${i}`, model: NEW, mode: 'compact' })).state).toBe('failed');
    }
    fail.mockRestore();
    const cold = await host();
    await cold.restore(await records(ctx));
    for (const current of [ctx, cold]) {
      const prompts = current.get(IAgentPromptService);
      expect(prompts.getModelSwitch('retired-0')).toBeUndefined();
      expect(prompts.getModelSwitch('retired-64')?.state).toBe('failed');
      expect(prompts.getModelSwitch('X')?.state).toBe('failed');
      const handle = await prompts.enqueue(input);
      expect(handle.state).toBe('pending');
      const replies = current === ctx ? scripted : current;
      replies.mockNextResponse({ type: 'text', text: 'Delivered P.' });
      const result = await prompts.recoverModelSwitch('X', action, action === 'retry' ? 'direct' : undefined);
      expect(result.state).toBe(action === 'retry' ? 'completed' : 'cancelled');
      prompts.resumeRecoveredQueue();
      expect((await handle.completion).state).toBe('completed');
      expect(prompts.getModelSwitch('X')?.state).toBe(result.state);
      if (action === 'keep_original') expect(prompts.getModelSwitch('retired-1')).toBeUndefined();
      expect(current.get(IAgentProfileService).getModel()).toBe(action === 'retry' ? NEW : OLD);
      expect((await records(current)).filter(record => record.type === 'prompt.launch_committed' && record['promptId'] === 'P')).toHaveLength(1);
    }
  });

  it('holds failed dependencies without blocking independent messages and supports retry', async () => {
    const ctx = await host();
    ctx.get(IAgentContextMemoryService).append({ role: 'user', content: [{ type: 'text', text: 'Existing task.' }], toolCalls: [] });
    const svc = ctx.get(IAgentPromptService);
    const summary = vi.spyOn(ctx.get(IAgentFullCompactionService), 'prepareSummary').mockRejectedValueOnce(new Error('offline'));
    expect(await svc.switchModel({ operationId: 'failed', model: NEW, mode: 'compact' })).toMatchObject({ state: 'failed' });
    const dependent = await svc.enqueue({ id: 'dependent', message: { role: 'user', content: [{ type: 'text', text: 'Wait for successful switch.' }], toolCalls: [] }, execution: { afterModelSwitch: 'failed' } });
    expect(dependent.state).toBe('pending');
    expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
    ctx.mockNextResponse({ type: 'text', text: 'Independent result.' });
    const independent = await svc.enqueue({ id: 'independent', message: { role: 'user', content: [{ type: 'text', text: 'Use the original model.' }], toolCalls: [] } });
    await independent.completion;
    expect(svc.list().pending.map((item) => item.id)).toEqual(['dependent']);
    summary.mockRestore();
    ctx.mockNextResponse({ type: 'text', text: 'Portable summary.' });
    ctx.mockNextResponse({ type: 'text', text: 'Dependent result.' });
    expect(await svc.recoverModelSwitch('failed', 'retry')).toMatchObject({ state: 'preparing' });
    await dependent.completion;
    expect(svc.getModelSwitch('failed')).toMatchObject({ state: 'completed' });
    expect(ctx.get(IAgentProfileService).getModel()).toBe(NEW);
    expect(ctx.llmCalls).toHaveLength(3);
  });

  it('retains preparing on uncertain flush; retry only finishes M1 and never advances the window twice', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const dispatcher = ctx.get(IEventDispatcher);
    const flush = vi.spyOn(dispatcher, 'flush').mockRejectedValueOnce(new Error('disk unavailable'));
    const input = { operationId: 'flush', model: NEW, mode: 'fresh' as const };
    expect(await svc.switchModel(input)).toMatchObject({ state: 'preparing' });
    expect(svc.hasReadyPending()).toBe(true);
    expect(await svc.recoverModelSwitch('flush', 'retry')).toMatchObject({ state: 'completed' });
    expect(flush).toHaveBeenCalledTimes(2);
    expect((await records(ctx)).filter((record) => record.type === 'agent.model_switch')).toHaveLength(1);
    expect(ctx.get(IAgentStateService).get(promptQueueKey).order).toHaveLength(0);
  });

  it('rejects an unknown model at admission without persisting or executing', async () => {
    const ctx = await host();
    ctx.get(IAgentContextMemoryService).append({ role: 'user', content: [{ type: 'text', text: 'Existing task.' }], toolCalls: [] });
    const svc = ctx.get(IAgentPromptService);
    await expect(svc.switchModel({ operationId: 'bogus', model: 'missing/model', mode: 'compact' }))
      .rejects.toMatchObject({ code: 'config.invalid' });
    expect(svc.getModelSwitch('bogus')).toBeUndefined();
    expect(svc.listModelSwitches()).toHaveLength(0);
    await expect(svc.recoverModelSwitch('bogus', 'retry')).rejects.toMatchObject({ code: 'request.invalid' });
    expect((await records(ctx)).filter((record) => record.type === 'prompt.model_switch_queued' || record.type === 'prompt.model_switch_status')).toHaveLength(0);
    expect(ctx.llmCalls).toHaveLength(0);
  });

  it('retires a failed switch durably as cancelled when keeping the original binding', async () => {
    const ctx = await host();
    ctx.get(IAgentContextMemoryService).append({ role: 'user', content: [{ type: 'text', text: 'Existing task.' }], toolCalls: [] });
    const svc = ctx.get(IAgentPromptService);
    vi.spyOn(ctx.get(IAgentFullCompactionService), 'prepareSummary').mockRejectedValueOnce(new Error('offline'));
    expect(await svc.switchModel({ operationId: 'dismissed', model: NEW, mode: 'compact' })).toMatchObject({ state: 'failed' });
    expect(await svc.recoverModelSwitch('dismissed', 'keep_original')).toMatchObject({ state: 'cancelled' });
    expect(svc.getModelSwitch('dismissed')).toMatchObject({ state: 'cancelled' });
    const journal = await records(ctx);
    const cold = await host();
    await cold.restore(journal);
    const restored = cold.get(IAgentPromptService);
    expect(restored.getModelSwitch('dismissed')).toMatchObject({ state: 'cancelled' });
    await expect(restored.recoverModelSwitch('dismissed', 'retry')).rejects.toMatchObject({ code: 'request.invalid' });
    expect(cold.llmCalls).toHaveLength(0);
  });
});

describe('prompt identity and recovery boundaries', () => {
  it('reuses a stable prompt ID live and cold for all origins and rejects conflicting input', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const input = { id: 'stable-run-prompt', message: { role: 'user' as const, content: [{ type: 'text' as const, text: 'Continue exactly once.' }], toolCalls: [], origin: { kind: 'system_trigger' as const, name: 'subagent' } } };
    ctx.mockNextResponse({ type: 'text', text: 'Completed once.' });
    const [first, retry] = await Promise.all([svc.enqueue(input), svc.enqueue(input)]);
    expect(retry).toBe(first);
    await first.completion;
    await ctx.get(IEventDispatcher).flush();
    expect(await svc.enqueue(input)).toBe(first);
    expect(svc.lookup(input.id)).toMatchObject({ phase: 'terminal', terminal: { promptId: input.id, state: 'completed' } });
    await expect(svc.enqueue({ ...input, message: { ...input.message, content: [{ type: 'text', text: 'Different request.' }] } })).rejects.toMatchObject({ code: 'prompt.id_conflict' });
    const journal = await records(ctx);
    const cold = await host();
    await cold.restore(journal);
    const restored = cold.get(IAgentPromptService);
    expect(restored.lookup(input.id)).toMatchObject({ phase: 'terminal', terminal: { state: 'completed' } });
    expect((await restored.enqueue(input)).state).toBe('completed');
    expect(cold.llmCalls).toHaveLength(0);
    expect(restored.list().pending).toHaveLength(0);
    const uncertain = await host();
    const committed = journal.findIndex((record) => record.type === 'prompt.launch_committed');
    await uncertain.restore(journal.slice(0, committed + 1));
    expect(uncertain.get(IAgentPromptService).lookup(input.id)?.phase).toBe('launched');
    await expect(uncertain.get(IAgentPromptService).enqueue(input)).rejects.toMatchObject({ code: 'prompt.id_conflict' });
    expect(uncertain.llmCalls).toHaveLength(0);
  });

  it.each(['replace', 'timing', 'both'] as const)('replays original and authorized current %s requests warm and cold without another execution', async (edit) => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const entered = deferred<void>();
    const gate = deferred<void>();
    ctx.get(IAgentLoopService).hooks.onWillBeginStep.register('hold-before-edit', async (_context, next) => {
      entered.resolve();
      await gate.promise;
      await next();
    });
    ctx.mockNextResponse({ type: 'text', text: 'Active turn completed.' });
    const active = await svc.enqueue({ id: 'active-before-edit', message: { role: 'user', content: [{ type: 'text', text: 'First.' }], toolCalls: [] } });
    await entered.promise;
    const original = { id: 'authorized-edit', message: { role: 'user' as const,
      content: [{ type: 'text' as const, text: 'Original request.' }], toolCalls: [], origin: { kind: 'user' as const } } };
    const queued = await svc.enqueue(original);
    if (edit !== 'timing') svc.replace(original.id, [{ type: 'text', text: 'Authorized replacement.' }]);
    if (edit !== 'replace') svc.changeTiming(original.id, 'tasks_done');
    const current = { ...original, message: { ...original.message,
      content: [{ type: 'text' as const, text: edit === 'timing' ? 'Original request.' : 'Authorized replacement.' }] },
      appendTiming: edit === 'replace' ? 'agent_idle' as const : 'tasks_done' as const };
    expect(await svc.enqueue(original)).toBe(queued);
    expect(await svc.enqueue(current)).toBe(queued);
    expect(svc.lookup(original.id, original)).toMatchObject({ phase: 'pending' });
    expect(svc.lookup(original.id, current)).toMatchObject({ phase: 'pending' });
    expect(queued.message.content).toEqual(current.message.content);
    await expect(svc.enqueue({ ...current, message: { ...current.message, content: [{ type: 'text', text: 'Unauthorized replacement.' }] } })).rejects.toMatchObject({ code: 'prompt.id_conflict' });
    await expect(svc.enqueue({ ...current, execution: { model: NEW } })).rejects.toMatchObject({ code: 'prompt.id_conflict' });
    const pendingJournal = await records(ctx);
    const cold = await host();
    await cold.restore(pendingJournal);
    const restored = cold.get(IAgentPromptService);
    const restoredOriginal = await restored.enqueue(original);
    expect(await restored.enqueue(current)).toBe(restoredOriginal);
    expect(restoredOriginal.message.content).toEqual(current.message.content);
    expect(restoredOriginal.appendTiming).toBe(current.appendTiming);
    await expect(restored.enqueue({ ...current, message: { ...current.message, origin: { kind: 'system_trigger', name: 'subagent' } } })).rejects.toMatchObject({ code: 'prompt.id_conflict' });
    cold.mockNextResponse({ type: 'text', text: 'Edited task completed once.' });
    restored.resumeRecoveredQueue();
    expect((await restoredOriginal.completion).state).toBe('completed');
    expect(cold.llmCalls).toHaveLength(1);
    ctx.mockNextResponse({ type: 'text', text: 'Warm edited task completed once.' });
    gate.resolve();
    await active.completion;
    await queued.completion;
    expect(ctx.llmCalls).toHaveLength(2);
    const terminal = await host();
    await terminal.restore(await records(cold));
    const replay = terminal.get(IAgentPromptService);
    expect((await replay.enqueue(original)).state).toBe('completed');
    expect((await replay.enqueue(current)).state).toBe('completed');
    expect(replay.lookup(original.id, current)?.phase).toBe('terminal');
    expect(terminal.llmCalls).toHaveLength(0);
  });

  it('recovers a committed switch with failed metadata without redoing context or losing the dependent prompt', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    vi.spyOn(ctx.get(ISessionMetadata), 'updateAgent').mockRejectedValueOnce(new Error('metadata unavailable'));
    const input = { operationId: 'metadata-gap', model: NEW, mode: 'fresh' as const };
    expect(await svc.switchModel(input)).toMatchObject({ state: 'preparing' });
    await svc.enqueue({ id: 'after-metadata', message: { role: 'user', content: [{ type: 'text', text: 'Continue once after confirmation.' }], toolCalls: [] }, execution: { afterModelSwitch: input.operationId } });
    const cold = await host();
    await cold.restore(await records(ctx));
    const restored = cold.get(IAgentPromptService);
    expect(restored.getModelSwitch(input.operationId)?.state).toBe('preparing');
    expect(restored.list().pending[0]).toMatchObject({ id: 'after-metadata', revision: 0, execution: { afterModelSwitch: input.operationId } });
    await expect(restored.cancelModelSwitch(input.operationId)).rejects.toThrow('Recover this switch');
    expect(await restored.recoverModelSwitch(input.operationId, 'retry')).toMatchObject({ state: 'completed', windowEpoch: 1 });
    expect(cold.get(IAgentStateService).get(contextWindowEpochKey)).toBe(1);
    expect(cold.llmCalls).toHaveLength(0);
    cold.mockNextResponse({ type: 'text', text: 'Recovered completion.' });
    const handle = await restored.enqueue({ id: 'after-metadata', message: { role: 'user', content: [{ type: 'text', text: 'Continue once after confirmation.' }], toolCalls: [] }, execution: { afterModelSwitch: input.operationId } });
    restored.resumeRecoveredQueue();
    await handle.completion;
    expect(cold.llmCalls).toHaveLength(1);
    expect((await records(cold)).filter((record) => record.type === 'agent.model_switch')).toHaveLength(1);
  });

  it('lets the current turn finish naturally before the control item and leaves children running', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const gate = deferred<void>();
    const entered = deferred<void>();
    ctx.get(IAgentLoopService).hooks.onWillBeginStep.register('hold-current-turn', async () => { entered.resolve(); await gate.promise; });
    ctx.mockNextResponse({ type: 'text', text: 'Current turn completed normally.' });
    const active = await svc.enqueue({ id: 'current-turn', message: { role: 'user', content: [{ type: 'text', text: 'Finish this turn.' }], toolCalls: [] } });
    await entered.promise;
    const tasks = vi.spyOn(ctx.get(IAgentTaskService), 'list').mockReturnValue([{ kind: 'agent', taskId: 'still-running-child', status: 'running' } as never]);
    expect(await svc.switchModel({ operationId: 'busy-control', model: NEW, mode: 'direct' })).toMatchObject({ state: 'pending' });
    expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
    gate.resolve();
    expect((await active.completion).state).toBe('completed');
    await ctx.get(IAgentLoopService).settled();
    await vi.waitFor(() => { expect(svc.getModelSwitch('busy-control')?.state).toBe('completed'); });
    expect(tasks()).toMatchObject([{ taskId: 'still-running-child', status: 'running' }]);
    expect(ctx.llmCalls).toHaveLength(1);
  });
});

describe('model switch recovery actions', () => {
  it('keeps queue projection flush uncertainty preparing and retries completion without another commit', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const wire = ctx.get(IWireService);
    const realFlush = wire.flush.bind(wire);
    let calls = 0;
    vi.spyOn(wire, 'flush').mockImplementation(async () => {
      calls++;
      if (calls === 3) throw new Error('queue status flush uncertain');
      await realFlush();
    });
    const input = { operationId: 'queue-flush', model: NEW, mode: 'fresh' as const };
    expect(await svc.switchModel(input)).toMatchObject({ state: 'preparing' });
    expect(svc.getModelSwitch(input.operationId)?.state).toBe('preparing');
    expect(ctx.get(IAgentProfileService).getModel()).toBe(NEW);
    expect(await svc.recoverModelSwitch(input.operationId, 'retry')).toMatchObject({ state: 'completed' });
    expect((await records(ctx)).filter((record) => record.type === 'agent.model_switch')).toHaveLength(1);
    expect(ctx.get(IAgentStateService).get(contextWindowEpochKey)).toBe(1);
  });

  it('cancels preparation at its signal boundary and retains the old binding for a dependent message', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const entered = deferred<void>();
    vi.spyOn(ctx.get(IAgentFullCompactionService), 'prepareSummary').mockImplementation(async (_input, signal) => {
      entered.resolve();
      await new Promise<void>((_resolve, reject) => { signal.addEventListener('abort', () => { reject(signal.reason); }, { once: true }); });
      return undefined;
    });
    const request = svc.switchModel({ operationId: 'cancel-preparation', model: NEW, mode: 'compact' });
    await entered.promise;
    const dependent = await svc.enqueue({ id: 'retain-old', message: { role: 'user', content: [{ type: 'text', text: 'Continue on a working binding.' }], toolCalls: [] }, execution: { afterModelSwitch: 'cancel-preparation' } });
    expect(await svc.cancelModelSwitch('cancel-preparation')).toMatchObject({ state: 'cancelled' });
    expect(await request).toMatchObject({ state: 'cancelled' });
    expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
    ctx.mockNextResponse({ type: 'text', text: 'Continued with original binding.' });
    expect(await svc.recoverModelSwitch('cancel-preparation', 'keep_original')).toMatchObject({ state: 'cancelled' });
    await dependent.completion;
    expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
    expect(ctx.llmCalls).toHaveLength(1);
    expect(dependent.revision).toBe(0);
    expect(dependent.userMessageId).toBe('retain-old');
    expect((await records(ctx)).filter((record) => record.type === 'agent.model_switch')).toHaveLength(0);
  });

  it('returns preparing immediately on slow compact switch and retry while sequencing dependent messages', async () => {
    const scripted = createScriptedGenerate();
    const summaryEntered = deferred<void>();
    const releaseSummary = deferred<void>();
    const retryEntered = deferred<void>();
    const releaseRetry = deferred<void>();
    let generateCalls = 0;
    let summaryCalls = 0;
    const ctx = await host(async (...args) => {
      const current = ++generateCalls;
      if (current === 2) {
        summaryCalls++;
        summaryEntered.resolve();
        await releaseSummary.promise;
        throw new Error('upstream summary failed');
      }
      if (current === 3) {
        summaryCalls++;
        retryEntered.resolve();
        await releaseRetry.promise;
      }
      return scripted.generate(...args);
    });
    const svc = ctx.get(IAgentPromptService);
    scripted.mockNextResponse({ type: 'text', text: 'Initial assistant output.' });
    await (await svc.enqueue({ id: 'seed-turn', message: { role: 'user', content: [{ type: 'text', text: 'Start conversation.' }], toolCalls: [] } })).completion;
    await expect(svc.switchModel({ operationId: 'invalid-compact', model: 'missing/model', mode: 'compact' }))
      .rejects.toMatchObject({ code: 'config.invalid' });
    expect(svc.getModelSwitch('invalid-compact')).toBeUndefined();
    expect(summaryCalls).toBe(0);
    const input = { operationId: 'slow-compact', model: NEW, mode: 'compact' as const };
    try {
      const submitted = await svc.switchModel(input);
      expect(submitted).toMatchObject({ operationId: 'slow-compact', state: 'preparing', fromModel: OLD, toModel: NEW, mode: 'compact' });
      await summaryEntered.promise;
      expect(await svc.switchModel(input)).toMatchObject({ operationId: 'slow-compact', state: 'preparing' });
      expect(await svc.recoverModelSwitch('slow-compact', 'retry')).toMatchObject({ operationId: 'slow-compact', state: 'preparing' });
      expect(summaryCalls).toBe(1);
      const dependent = await svc.enqueue({ id: 'after-slow-compact', message: { role: 'user', content: [{ type: 'text', text: 'Run after compact finishes.' }], toolCalls: [] }, execution: { afterModelSwitch: 'slow-compact' } });
      expect(dependent.state).toBe('pending');
      expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
      releaseSummary.resolve();
      await vi.waitFor(() => expect(svc.getModelSwitch('slow-compact')).toMatchObject({ state: 'failed', error: { message: expect.stringContaining('upstream summary failed') } }));
      expect(dependent.state).toBe('pending');
      scripted.mockNextResponse({ type: 'text', text: 'Compacted handoff summary.' });
      scripted.mockNextResponse({ type: 'text', text: 'Answered on the target model.' });
      const retried = await svc.recoverModelSwitch('slow-compact', 'retry');
      expect(retried).toMatchObject({ operationId: 'slow-compact', state: 'preparing', mode: 'compact' });
      await retryEntered.promise;
      expect(dependent.state).toBe('pending');
      expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
      releaseRetry.resolve();
      expect((await dependent.completion).state).toBe('completed');
      expect(svc.getModelSwitch('slow-compact')).toMatchObject({ state: 'completed', binding: { model: NEW }, summaryGenerated: true });
      expect(ctx.get(IAgentProfileService).getModel()).toBe(NEW);
      const journal = await records(ctx);
      expect(journal.filter(record => record.type === 'agent.model_switch')).toHaveLength(1);
      expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([
        { modelAlias: OLD }, { modelAlias: OLD }, { modelAlias: OLD }, { modelAlias: NEW },
      ]);
      expect(JSON.stringify(scripted.calls.at(-1))).toContain('Compacted handoff summary.');
      expect(JSON.stringify(scripted.calls.at(-1))).toContain('Run after compact finishes.');
    } finally {
      releaseSummary.resolve();
      releaseRetry.resolve();
    }
  });

  it('reports unsupported external execution honestly without mutating a shadow context', async () => {
    const ctx = await host();
    const profile = ctx.get(IAgentProfileService);
    const binding = profile.data();
    vi.spyOn(profile, 'data').mockReturnValue({ ...binding, executorId: 'example-external' });
    const before = ctx.get(IAgentContextMemoryService).get();
    expect(await ctx.get(IAgentPromptService).switchModel({ operationId: 'external', model: NEW, mode: 'fresh' })).toMatchObject({ state: 'failed', error: { code: 'request.invalid' } });
    expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
    expect(ctx.get(IAgentContextMemoryService).get()).toBe(before);
    expect((await records(ctx)).filter((record) => record.type === 'agent.model_switch')).toHaveLength(0);
  });
});

describe('missing metadata ownership', () => {
  it('retains the committed preparing fact until lifecycle restores the missing agent entry', async () => {
    const ctx = await host();
    const svc = ctx.get(IAgentPromptService);
    const meta = ctx.get(ISessionMetadata);
    await meta.update({ agents: {} });
    const input = { operationId: 'missing-entry', model: NEW, mode: 'fresh' as const };
    expect(await svc.switchModel(input)).toMatchObject({ state: 'preparing', error: { code: 'agent_metadata_missing' } });
    const prompt = await svc.enqueue({ id: 'held-after-missing-entry', message: { role: 'user', content: [{ type: 'text', text: 'Wait for lifecycle recovery.' }], toolCalls: [] }, execution: { afterModelSwitch: input.operationId } });
    expect(prompt.state).toBe('pending');
    expect((await meta.read()).agents?.['main']).toBeUndefined();
    expect(await svc.recoverModelSwitch(input.operationId, 'retry')).toMatchObject({ state: 'preparing', error: { code: 'agent_metadata_missing' } });
    expect(ctx.get(IAgentStateService).get(contextWindowEpochKey)).toBe(1);
    const cold = await host();
    const coldMeta = cold.get(ISessionMetadata);
    await coldMeta.update({ agents: {} });
    await cold.restore(await records(ctx));
    const restored = cold.get(IAgentPromptService);
    expect(restored.getModelSwitch(input.operationId)).toMatchObject({ state: 'preparing', error: { code: 'agent_metadata_missing' } });
    expect(await restored.recoverModelSwitch(input.operationId, 'retry')).toMatchObject({ state: 'preparing', error: { code: 'agent_metadata_missing' } });
    expect((await coldMeta.read()).agents?.['main']).toBeUndefined();
    expect(restored.list().pending[0]).toMatchObject({ id: prompt.id, execution: { afterModelSwitch: input.operationId } });
    expect(cold.llmCalls).toHaveLength(0);
    await coldMeta.registerAgent('main', { model: OLD, executor: 'native', labels: { lifecycleRestored: 'true' } });
    cold.mockNextResponse({ type: 'text', text: 'Recovered by lifecycle.' });
    expect(await restored.recoverModelSwitch(input.operationId, 'retry')).toMatchObject({ state: 'completed', windowEpoch: 1 });
    const handle = await restored.enqueue({ id: prompt.id, message: { role: 'user', content: [{ type: 'text', text: 'Wait for lifecycle recovery.' }], toolCalls: [] }, execution: { afterModelSwitch: input.operationId } });
    restored.resumeRecoveredQueue();
    await handle.completion;
    expect((await coldMeta.read()).agents?.['main']?.labels).toMatchObject({ lifecycleRestored: 'true', contextWindowEpoch: '1' });
    expect(cold.get(IAgentStateService).get(contextWindowEpochKey)).toBe(1);
    expect((await records(cold)).filter((record) => record.type === 'agent.model_switch')).toHaveLength(1);
  });
});

it.each([false, true])('applies a standalone live binding before the next request; effortOnly=%s', async effortOnly => {
  const scripted = createScriptedGenerate();
  const entered = deferred<void>();
  const release = deferred<void>();
  let calls = 0;
  const ctx = await host(async (...args) => {
    if (++calls === 1) { entered.resolve(); await release.promise; }
    return scripted.generate(...args);
  });
  ctx.kimiConfig = { ...ctx.kimiConfig, models: Object.fromEntries(Object.entries(ctx.kimiConfig.models!).map(([id, model]) => [id, {
    ...model, capabilities: ['thinking'], supportEfforts: ['off', 'high'], defaultEffort: 'off',
  }])) };
  ctx.get(IAgentPermissionModeService).setMode('yolo');
  ctx.get(IAgentProfileService).update({ activeToolNames: ['Lookup'] });
  ctx.get(IAgentToolRegistryService).register({ name: 'Lookup', foregroundPolicy: 'instant', description: 'Read a value.', parameters: { type: 'object', properties: {} },
    resolveExecution: () => ({ approvalRule: 'Lookup', execute: async () => ({ output: 'original-tool-result' }) }),
  });
  scripted.mockNextResponse({ type: 'function', id: 'live-lookup', name: 'Lookup', arguments: '{}' });
  scripted.mockNextResponse({ type: 'text', text: 'Done.' });
  const prompt = ctx.get(IAgentPromptService);
  const active = await prompt.enqueue({ id: 'live-binding-turn', message: { role: 'user', content: [{ type: 'text', text: 'Look up the value.' }], toolCalls: [] } });
  try {
    await entered.promise;
    const target = effortOnly ? OLD : NEW;
    expect(await prompt.switchModel({ operationId: 'live-binding', model: target, thinking: 'high', mode: 'direct' })).toMatchObject({ state: 'pending' });
    expect(ctx.get(IAgentProfileService).getModel()).toBe(OLD);
    expect(calls).toBe(1);
    release.resolve();
    await active.completion;
    const journal = await records(ctx);
    expect(journal.filter(record => record.type === 'llm.request')).toMatchObject([
      { modelAlias: OLD, thinkingEffort: 'off', turnStep: '0.1' }, { modelAlias: target, thinkingEffort: 'high', turnStep: '0.2' },
    ]);
    expect(JSON.stringify(scripted.calls[1])).toContain('original-tool-result');
  } finally { release.resolve(); ctx.get(IAgentLoopService).cancel(); await ctx.get(IAgentLoopService).settled(); }
});
