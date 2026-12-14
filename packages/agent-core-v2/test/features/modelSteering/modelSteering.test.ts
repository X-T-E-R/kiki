import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'pathe';

import { createTestTempDir } from '../../helpers/temp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IAgentTaskService } from '#/agent/task/task';
import { SubagentTask } from '#/agent/tools/agent/subagent-task';

import { createControlledPromise } from '@antfu/utils';
import { IAgentContextInjectorService } from '#/agent/contextInjector/contextInjector';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { IAgentLoopService } from '#/agent/loop/loop';
import { TurnStarted } from '#/agent/loop/turnEvents';
import { IEventBus } from '#/app/event/eventBus';
import { ContextSpliced } from '#/agent/contextMemory/contextEvents';
import { ContinuationStepRequest } from '#/agent/loop/stepRequest';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { IAgentProfileService } from '#/agent/profile/profile';
import { DEFAULT_AGENT_PROFILE_NAME } from '#/app/agentProfileCatalog/agentProfileCatalog';
import {
  DEFAULT_SAME_SOURCE_STEER_STEPS,
  countCoalescedSteps,
} from '#/features/modelSteering/modelSteeringService';
import { IAgentModelSteeringService } from '#/features/modelSteering/modelSteering';
import { wrapSystemReminder } from '#/agent/systemReminder/systemReminder';
import type { CognitionContent } from '#/kosong/model/model';
import '#/features/modelSteering/modelSteeringFeature';

import { IAgentCollaborationMessageStore } from '#/session/agentCollaboration/messageMailbox';
import { CREATED_BY_SESSION_ID_KEY } from '#/app/sessionIndex/sessionIndex';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import {
  createTestAgent,
  appServices,
  homeDirServices,
  permissionModeServices,
  type TestAgentContext,
} from '../../harness';
import { createScriptedGenerate } from '../../harness/scripted-generate';
import { runWillBeginStepHooks } from '../../agent/loop/stubs';
import { createAgentTaskPersistence, type TaskServiceTestManager } from '../../agent/task/stubs';

const MOCK_MODEL = 'mock-model';
const DISPATCH_CAPABILITY = 'AgentRun dispatch directory for this caller (replaces any earlier AgentRun directory snapshot):';
const SEARCH_CAPABILITY = 'WebSearch capabilities (replaces any earlier WebSearch capability snapshot):';

function steeringMessages(context: IAgentContextMemoryService): readonly ContextMessage[] {
  return context.get().filter((message) => {
    return message.origin?.kind === 'injection' && message.origin.variant === 'model_steering';
  });
}

function appendCompletedSteps(context: IAgentContextMemoryService, count: number): void {
  for (let i = 0; i < count; i++) {
    context.append({
      role: 'assistant',
      content: [{ type: 'text', text: `completed step ${i}` }],
      toolCalls: [],
    });
  }
}

describe('AgentModelSteeringService', () => {
  let ctx: TestAgentContext | undefined;
  let homeDir: string;

  beforeEach(async () => {
    homeDir = await createTestTempDir();
    await mkdir(join(homeDir, 'cognition'));
    await writeFile(join(homeDir, 'cognition/steering.md'), 'CLASSIFY THEN ACT');
  });

  afterEach(async () => {
    await ctx?.dispose();
    ctx = undefined;
    await rm(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }).catch(() => undefined);
  });

  async function bindModel(steering = true, policy: CognitionContent = {}): Promise<void> {
    const agent = ctx!;
    if (steering) {
      const current = agent.kimiConfig.models![MOCK_MODEL]!;
      agent.kimiConfig = {
        ...agent.kimiConfig,
        models: {
          ...agent.kimiConfig.models,
          [MOCK_MODEL]: { ...current, cognition: { steering: 'cognition/steering.md', ...policy } },
        },
      };
    }
    await agent.get(IAgentProfileService).bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
  }

  it.each([
    { mode: 'default', outcome: 'completed', inject: true },
    { mode: 'off', outcome: 'completed', inject: false },
    { mode: 'default', outcome: 'failed', inject: false },
    { mode: 'inherit', outcome: 'failed', inject: true },
  ] as const)('consumes a real child $outcome with Recipe task source $mode at the next model request', async ({ mode, outcome, inject }) => {
    const recipe = join(homeDir, 'recipe.toml');
    await writeFile(recipe, `schema_version = 1\nid = "example"\nname = "Example"\nversion = "1.0.0"\n[prompts]\nsteering = { text = "RECIPE COMPLETION CUE" }\n${mode === 'default' ? '' : `[prompts.steering_sources.task]\nmode = "${mode}"\n`}`);
    ctx = createTestAgent(homeDirServices(homeDir), appServices((reg) => {
      reg.definePartialInstance(IAgentCollaborationMessageStore, { listPendingAgents: async () => [], nextQueued: async () => undefined });
    }));
    ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models, [MOCK_MODEL]: { ...ctx.kimiConfig.models![MOCK_MODEL]!, recipe } } };
    await ctx.get(IAgentProfileService).bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    expect((await ctx.get(IAgentProfileService).getCognitionBinding()).slots?.steering).toBe('RECIPE COMPLETION CUE');
    const tasks = ctx.get(IAgentTaskService);
    const completion = createControlledPromise<{ result: string }>();
    const id = tasks.registerTask(new SubagentTask({ agentId: 'example-child', profileName: 'worker', completion }, 'neutral child', new AbortController()));
    expect(steeringMessages(ctx.context)).toHaveLength(0);
    ctx.mockNextResponse({ type: 'text', text: 'Consumed the receipt' });
    const ended = ctx.untilTurnEnd();
    if (outcome === 'completed') completion.resolve({ result: 'VERIFIED CHILD RESULT' });
    else completion.reject(new Error('child failed before producing a result'));
    await ended;
    await ctx.get(IAgentLoopService).settled();
    expect(tasks.getTask(id)).toMatchObject({ kind: 'agent', status: outcome, receiptVerification: 'verified' });
    expect(ctx.llmCalls).toHaveLength(1);
    const request = ctx.llmCalls[0]!.history;
    const text = JSON.stringify(request);
    expect(text).toContain(id);
    expect(text.includes('RECIPE COMPLETION CUE')).toBe(inject);
    if (inject) expect(request.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'text', text: wrapSystemReminder('RECIPE COMPLETION CUE') }] });
    expect(ctx.context.get().filter((message) => message.origin?.kind === 'task')).toHaveLength(1);
    expect(steeringMessages(ctx.context)).toHaveLength(inject ? 1 : 0);
    await ctx.expectResumeMatches();
    expect(ctx.llmCalls).toHaveLength(1);
  });

  it.each([
    { policy: {}, counts: [1, 1, 1, 1] },
    { policy: { steeringIntervalSteps: 0 }, counts: [1, 1, 1, 1] },
    { policy: { steeringIntervalSteps: 2 }, counts: [1, 1, 2, 2] },
    { policy: { steeringIntervalSteps: 4 }, counts: [1, 1, 1, 1] },
    { policy: { steeringOnTurn: true }, counts: [1, 1, 1, 1] },
    { policy: { steeringOnInput: true }, counts: [1, 1, 1, 1] },
    { policy: { steeringSameSourceCooldownSteps: 0 }, counts: [1, 2, 3, 4] },
    { policy: { steeringSources: { task: { mode: 'inherit' as const } } }, counts: [1, 1, 1, 1] },
  ])('retains all verified results and applies same-text cooldown across rapid receipt turns: $policy', async ({ policy, counts }) => {
    ctx = createTestAgent(homeDirServices(homeDir), appServices((reg) => {
      reg.definePartialInstance(IAgentCollaborationMessageStore, { listPendingAgents: async () => [], nextQueued: async () => undefined });
    }));
    await bindModel(true, policy);
    const tasks = ctx.get(IAgentTaskService);
    for (const [index, count] of counts.entries()) {
      const completion = createControlledPromise<{ result: string }>();
      const id = tasks.registerTask(new SubagentTask({ agentId: `child-${index}`, profileName: 'worker', completion }, 'child', new AbortController()));
      ctx.mockNextResponse({ type: 'text', text: 'Receipt consumed' });
      const ended = ctx.untilTurnEnd();
      completion.resolve({ result: `Result ${index}` });
      await ended;
      await ctx.get(IAgentLoopService).settled();
      expect(tasks.getTask(id)?.receiptVerification).toBe('verified');
      expect(JSON.stringify(ctx.llmCalls[index]?.history)).toContain(`Result ${index}`);
      expect(steeringMessages(ctx.context)).toHaveLength(count);
    }
  });

  it.each(['agent', 'process'] as const)('restores a verified %s receipt without replay and inherits steering only for the child', async (kind) => {
    const persistence = createAgentTaskPersistence(homeDir);
    const taskId = 'agent-example1';
    await persistence.commitTerminalTask(kind === 'agent' ? {
      taskId, kind, agentId: 'example-child', description: 'completed work', status: 'completed', detached: true, startedAt: 1, endedAt: 2,
    } : {
      taskId, kind, command: 'example', pid: 1, exitCode: 0, description: 'completed work', status: 'completed', detached: true, startedAt: 1, endedAt: 2,
    }, 'RESTORED OUTPUT');
    ctx = createTestAgent(homeDirServices(homeDir), appServices((reg) => {
      reg.definePartialInstance(IAgentCollaborationMessageStore, { listPendingAgents: async () => [], nextQueued: async () => undefined });
    }));
    await bindModel();
    const tasks = ctx.get(IAgentTaskService) as TaskServiceTestManager;
    await tasks.loadFromDisk();
    expect(tasks.getTask(taskId)).toMatchObject({ kind, receiptVerification: 'verified' });
    expect(ctx.llmCalls).toHaveLength(0);
    ctx.mockNextResponse({ type: 'text', text: 'Read restored result' });
    const prompt = await ctx.get(IAgentPromptService).enqueue({ message: {
      role: 'user', toolCalls: [], content: [{ type: 'text', text: 'Inspect pending receipts' }], origin: { kind: 'external_thread', messageId: 'example-input', acceptedAt: 1 },
    } });
    await prompt.completion;
    await ctx.get(IAgentLoopService).settled();
    expect(ctx.llmCalls).toHaveLength(1);
    const text = JSON.stringify(ctx.llmCalls[0]!.history);
    expect(text).toContain('RESTORED OUTPUT');
    expect(text.includes('CLASSIFY THEN ACT')).toBe(kind === 'agent');
    await tasks.reconcile();
    await ctx.expectResumeMatches();
    expect(ctx.context.get().filter((message) => message.origin?.kind === 'task')).toHaveLength(1);
    expect(steeringMessages(ctx.context)).toHaveLength(kind === 'agent' ? 1 : 0);
  });

  it('preserves interval-only cadence when a legacy binding reads a native multiline body', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    const text = 'CLASSIFY\n完整正文\n';
    await bindModel(true, { steering: { text }, steeringOnTurn: false, steeringOnInput: false, steeringIntervalSteps: 2 });
    const profile = ctx.get(IAgentProfileService);
    const binding = await profile.getCognitionBinding();
    profile.getCognitionBinding = async () => ({ ...binding, slots: undefined });
    ctx.get(IAgentModelSteeringService);
    const loop = ctx.get(IAgentLoopService);
    const memory = ctx.get(IAgentContextMemoryService);
    memory.append({ role: 'user', content: [{ type: 'text', text: 'Initial user request' }], toolCalls: [], origin: { kind: 'user' } });
    for (let step = 1; step <= 4; step++) {
      await runWillBeginStepHooks(loop, step === 1);
      expect(steeringMessages(memory)).toHaveLength(Math.floor(step / 2));
    }
    expect(steeringMessages(memory).map(message => message.content)).toEqual([
      [{ type: 'text', text: wrapSystemReminder(text) }], [{ type: 'text', text: wrapSystemReminder(text) }],
    ]);
  });

  it.each([true, false])('consumes accepted Send now inputs once at the next request (steering=%s)', async (configured) => {
    const scripted = createScriptedGenerate();
    const started = createControlledPromise<void>();
    const release = createControlledPromise<void>();
    ctx = createTestAgent(homeDirServices(homeDir), permissionModeServices('manual'), {
      generate: async (...args) => {
        const result = await scripted.generate(...args);
        if (scripted.calls.length === 1) {
          started.resolve();
          await release;
        }
        return result;
      },
    });
    await bindModel(configured);
    const agent = ctx;
    const loop = agent.get(IAgentLoopService);
    const prompts = agent.get(IAgentPromptService);
    const memory = agent.get(IAgentContextMemoryService);
    const turnBoundaries: boolean[] = [];
    agent.get(IAgentContextInjectorService).register('cadence_test', ({ isNewTurn }) => {
      turnBoundaries.push(isNewTurn);
      return undefined;
    });
    for (const text of ['initial answer', 'corrected answer', 'continued answer']) {
      scripted.mockNextResponse({ type: 'text', text });
    }
    const steerings: Array<ReturnType<typeof prompts.steer>> = [];
    try {
      await agent.rpc.prompt({ input: [{ type: 'text', text: 'Initial request' }] });
      await started;
      expect(scripted.calls).toHaveLength(1);
      const snapshots = memory.get().filter((message) => message.origin?.kind === 'injection' && message.origin.variant === 'runtime_snapshot');
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]!.content).toEqual([{ type: 'text', text: expect.stringContaining('## Space') }]);
      const capabilityDeltas = memory.get().filter((message) => message.origin?.kind === 'injection' && message.origin.variant === 'capability_delta');
      expect(capabilityDeltas).toHaveLength(1);
      const deltaContent = [{ type: 'text', text: expect.stringContaining(DISPATCH_CAPABILITY) }];
      expect(capabilityDeltas[0]!.content).toEqual(deltaContent);
      const initialTail = [
        expect.objectContaining({ role: 'user', content: [{ type: 'text', text: 'Initial request' }] }),
        expect.objectContaining({ role: 'user', content: snapshots[0]!.content }),
        expect.objectContaining({ role: 'user', content: deltaContent }),
      ];
      if (configured) initialTail.push(expect.objectContaining({ role: 'user', content: [{ type: 'text', text: wrapSystemReminder('CLASSIFY THEN ACT') }] }));
      expect(scripted.calls[0]!.history.slice(-initialTail.length)).toEqual(initialTail);
      const initialText = scripted.calls[0]!.history.flatMap(({ content }) => content)
        .filter((part) => part.type === 'text').map((part) => part.text).join('\n');
      for (const block of [DISPATCH_CAPABILITY, SEARCH_CAPABILITY]) {
        expect(initialText.split(block)).toHaveLength(2);
      }
      const cancelled = await prompts.enqueue({ message: {
        role: 'user', content: [{ type: 'text', text: 'Cancelled correction' }], toolCalls: [], origin: { kind: 'user' },
      } });
      prompts.abort(cancelled.id);
      await expect(prompts.steer([cancelled.id])).rejects.toMatchObject({ code: 'prompt.not_found' });
      const first = await prompts.enqueue({ message: {
        role: 'user', content: [{ type: 'text', text: 'Superseded correction' }], toolCalls: [], origin: { kind: 'user' },
      } });
      expect(prompts.replace(first.id, [{ type: 'text', text: 'Understand the complete intent first.' }]).revision).toBe(1);
      steerings.push(prompts.steer([first.id]));
      const second = await prompts.enqueue({ message: {
        role: 'user', content: [{ type: 'text', text: 'Then prioritize the intended use.' }], toolCalls: [], origin: { kind: 'user' },
      } });
      steerings.push(prompts.steer([second.id]));
      expect(steeringMessages(memory)).toHaveLength(configured ? 1 : 0);
      expect(memory.get().flatMap((message) => message.content)).not.toContainEqual({ type: 'text', text: 'Understand the complete intent first.' });
      loop.enqueue(new ContinuationStepRequest());
      loop.enqueue(new ContinuationStepRequest());
    } finally {
      release.resolve();
    }
    await Promise.all(steerings);
    await loop.settled();
    expect(scripted.calls).toHaveLength(3);
    expect(turnBoundaries).toEqual([true, false, false]);
    expect(memory.get().filter((message) => message.origin?.kind === 'user').map((message) => message.content)).toEqual([
      [{ type: 'text', text: 'Initial request' }],
      [{ type: 'text', text: 'Understand the complete intent first.' }],
      [{ type: 'text', text: 'Then prioritize the intended use.' }],
    ]);
    const correctionTail = [
      expect.objectContaining({ role: 'user', content: [{ type: 'text', text: 'Understand the complete intent first.\n\nThen prioritize the intended use.' }] }),
    ];
    expect(scripted.calls[1]!.history.slice(-correctionTail.length)).toEqual(correctionTail);
    for (const call of scripted.calls) {
      const texts = call.history.flatMap((message) => message.content).filter((part) => part.type === 'text').map((part) => part.text);
      expect(texts).not.toContain('Cancelled correction');
      expect(texts).not.toContain('Superseded correction');
      expect(texts.filter((text) => text === wrapSystemReminder('CLASSIFY THEN ACT'))).toHaveLength(configured ? 1 : 0);
      expect(texts.filter((text) => text.includes(DISPATCH_CAPABILITY))).toHaveLength(1);
      expect(texts.filter((text) => text.includes(SEARCH_CAPABILITY))).toHaveLength(1);
    }
    expect(steeringMessages(memory)).toHaveLength(configured ? 1 : 0);
  });

  it('injects steering on first turn, suppresses rapid same-source turns within cooldown, and re-injects after coalesced steps', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    const current = ctx.kimiConfig.models?.[MOCK_MODEL];
    expect(current).toBeDefined();
    ctx.kimiConfig = {
      ...ctx.kimiConfig,
      models: {
        ...ctx.kimiConfig.models,
        [MOCK_MODEL]: { ...current!, cognition: { steering: 'cognition/steering.md' } },
      },
    };
    expect(ctx.get(IAgentModelSteeringService)).toBeDefined();
    const profile = ctx.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    expect(profile.getSystemPrompt()).not.toContain('CLASSIFY THEN ACT');

    const loop = ctx.get(IAgentLoopService);
    const memory = ctx.get(IAgentContextMemoryService);
    memory.append({ role: 'user', content: [{ type: 'text', text: 'Initial user request' }], toolCalls: [], origin: { kind: 'user' } });

    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(1);
    expect(steeringMessages(memory)[0]?.role).toBe('user');
    expect(steeringMessages(memory)[0]?.content[0]).toMatchObject({
      type: 'text',
      text: wrapSystemReminder('CLASSIFY THEN ACT'),
    });

    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(1);

    appendCompletedSteps(memory, DEFAULT_SAME_SOURCE_STEER_STEPS - 1);
    memory.append({ role: 'user', content: [{ type: 'text', text: 'Rapid follow-up' }], toolCalls: [], origin: { kind: 'user' } });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(1);

    appendCompletedSteps(memory, 1);
    memory.append({ role: 'user', content: [{ type: 'text', text: 'Follow-up after work' }], toolCalls: [], origin: { kind: 'user' } });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(2);
  });

  it('allows consecutive user corrections with a zero cooldown without periodic replay', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true, { steeringSameSourceCooldownSteps: 0, steeringIntervalSteps: 0 });
    const loop = ctx.get(IAgentLoopService);
    const memory = ctx.get(IAgentContextMemoryService);
    for (const text of ['Start', 'Correction']) {
      memory.append({ role: 'user', content: [{ type: 'text', text }], toolCalls: [], origin: { kind: 'user' } });
      await runWillBeginStepHooks(loop, false);
    }
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(2);
  });

  it('does not replay the other active source before its interval expires', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true, { steeringIntervalSteps: 3, steeringSources: {
      task: { mode: 'custom', custom: { steering: { text: 'TASK CUE' }, steering_interval_steps: 6 } },
    } });
    const loop = ctx.get(IAgentLoopService);
    const memory = ctx.get(IAgentContextMemoryService);
    memory.append({ role: 'user', content: [{ type: 'text', text: 'Start' }], toolCalls: [], origin: { kind: 'user' } });
    memory.append({ role: 'user', content: [{ type: 'text', text: 'Done' }], toolCalls: [],
      origin: { kind: 'task', taskId: 'task', notificationId: 'notice', status: 'completed' } });
    await runWillBeginStepHooks(loop, true);
    appendCompletedSteps(memory, 3);
    await runWillBeginStepHooks(loop, false);
    appendCompletedSteps(memory, 1);
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(2);
    expect(steeringMessages(memory).at(-1)!.content).toEqual([{ type: 'text', text: wrapSystemReminder('CLASSIFY THEN ACT') }]);
  });

  it('uses explicit human origins without treating peer or background user-shaped messages as human input', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel();
    const loop = ctx.get(IAgentLoopService);
    const memory = ctx.get(IAgentContextMemoryService);
    memory.append({ role: 'user', content: [{ type: 'text', text: 'Initial user request' }], toolCalls: [], origin: { kind: 'user' } });
    await runWillBeginStepHooks(loop, true);
    appendCompletedSteps(memory, DEFAULT_SAME_SOURCE_STEER_STEPS);
    const nonHumanOrigins: ContextMessage['origin'][] = [
      undefined,
      { kind: 'injection', variant: 'background_notice' },
      { kind: 'task', taskId: 'example-task', status: 'completed', notificationId: 'example-notice' },
      { kind: 'agent_message', messageId: 'example-message', senderAgentId: 'example-child', senderTaskName: 'example' },
      { kind: 'peer_thread', source: { hostId: 'example-host', workspaceId: 'example-workspace', sessionId: 'example-session' }, messageId: 'example-peer', acceptedAt: 1 },
      { kind: 'skill_activation', activationId: 'example-tool-skill', skillName: 'example', trigger: 'model-tool' },
    ];
    for (const origin of nonHumanOrigins) {
      memory.append({ role: 'user', content: [{ type: 'text', text: 'Non-human delivery' }], toolCalls: [], origin });
      await runWillBeginStepHooks(loop, false);
      expect(steeringMessages(memory)).toHaveLength(1);
    }
    const humanOrigins: ContextMessage['origin'][] = [
      { kind: 'user' },
      { kind: 'plugin_command', activationId: 'example-command', pluginId: 'example', commandName: 'example', trigger: 'user-slash' },
      { kind: 'skill_activation', activationId: 'example-slash-skill', skillName: 'example', trigger: 'user-slash' },
    ];
    for (const [index, origin] of humanOrigins.entries()) {
      appendCompletedSteps(memory, DEFAULT_SAME_SOURCE_STEER_STEPS);
      const input: ContextMessage = {
        role: 'user', content: [{ type: 'text', text: 'Human correction' }, { type: 'image_url', imageUrl: { url: 'https://example.com/image.png' } }], toolCalls: [], origin,
      };
      memory.append(input);
      await runWillBeginStepHooks(loop, false);
      expect(steeringMessages(memory)).toHaveLength(index + 2);
      expect(memory.get().at(-2)).toEqual(input);
      await runWillBeginStepHooks(loop, false);
      expect(steeringMessages(memory)).toHaveLength(index + 2);
    }
  });

  it('retains the bound text snapshot for new input and compaction re-arm', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel();
    const profile = ctx.get(IAgentProfileService);
    const binding = await profile.getCognitionBinding();
    expect(binding.slots?.steering).toBe('CLASSIFY THEN ACT');
    const loop = ctx.get(IAgentLoopService);
    const memory = ctx.get(IAgentContextMemoryService);
    memory.append({ role: 'user', content: [{ type: 'text', text: 'Initial input' }], toolCalls: [], origin: { kind: 'user' } });
    await runWillBeginStepHooks(loop, true);
    await writeFile(join(homeDir, 'cognition/steering.md'), 'CHANGED ON DISK');
    appendCompletedSteps(memory, DEFAULT_SAME_SOURCE_STEER_STEPS);
    memory.append({ role: 'user', content: [{ type: 'text', text: 'Correction' }], toolCalls: [], origin: { kind: 'user' } });
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(2);
    memory.applyCompaction({ summary: 'Compacted conversation', compactedCount: memory.get().length, tokensBefore: 100 });
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(1);
    expect(steeringMessages(memory)[0]!.content).toEqual([{ type: 'text', text: wrapSystemReminder('CLASSIFY THEN ACT') }]);
    expect(await profile.getCognitionBinding()).toEqual(binding);
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(1);
  });

  it.each([true, false])('steering cadence combines actual model steps and Send now input (onInput=%s)', async (onInput) => {
    ctx = createTestAgent(homeDirServices(homeDir), permissionModeServices('manual'));
    await bindModel(true, { steeringOnInput: onInput });
    const agent = ctx;
    const loop = agent.get(IAgentLoopService);
    const prompts = agent.get(IAgentPromptService);
    const memory = agent.get(IAgentContextMemoryService);
    const steerings: Array<ReturnType<typeof prompts.steer>> = [];
    const subscription = loop.hooks.onDidFinishStep.register('test.steer-and-continue', async ({ step }, next) => {
      if (step === 1) {
        const early = await prompts.enqueue({ message: { role: 'user', content: [{ type: 'text', text: 'Rapid correction' }], toolCalls: [], origin: { kind: 'user' } } });
        steerings.push(prompts.steer([early.id]));
        loop.enqueue(new ContinuationStepRequest());
      } else if (step === 2) {
        appendCompletedSteps(memory, DEFAULT_SAME_SOURCE_STEER_STEPS - 2);
        const mature = await prompts.enqueue({ message: { role: 'user', content: [{ type: 'text', text: 'Accepted correction' }], toolCalls: [], origin: { kind: 'user' } } });
        steerings.push(prompts.steer([mature.id]));
        loop.enqueue(new ContinuationStepRequest());
      }
      await next();
    });
    for (let index = 0; index < 3; index++) agent.mockNextResponse({ type: 'text', text: `answer ${index}` });
    try {
      await agent.rpc.prompt({ input: [{ type: 'text', text: 'Initial request' }] });
      await loop.settled();
      await Promise.all(steerings);
    } finally {
      await subscription.dispose();
    }
    expect(agent.llmCalls).toHaveLength(3);
    const counts = agent.llmCalls.map((call) => call.history.flatMap((message) => message.content)
      .filter((part) => part.type === 'text' && part.text === wrapSystemReminder('CLASSIFY THEN ACT')).length);
    expect(counts).toEqual(onInput ? [1, 1, 2] : [1, 1, 1]);
    expect(agent.llmCalls[2]!.history.at(onInput ? -2 : -1)).toMatchObject({ role: 'user', content: [{ type: 'text', text: 'Accepted correction' }] });
    if (onInput) expect(agent.llmCalls[2]!.history.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'text', text: wrapSystemReminder('CLASSIFY THEN ACT') }] });
  });

  it('steering cadence can disable all triggers, including new turns and compaction re-arm', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true, { steeringOnTurn: false, steeringOnInput: false, steeringIntervalSteps: 0 });
    const loop = ctx.get(IAgentLoopService);
    const memory = ctx.get(IAgentContextMemoryService);
    memory.append({ role: 'user', content: [{ type: 'text', text: 'Human input' }], toolCalls: [], origin: { kind: 'user' } });
    await runWillBeginStepHooks(loop, true);
    await runWillBeginStepHooks(loop, false);
    memory.applyCompaction({ summary: 'Compacted input', compactedCount: memory.get().length, tokensBefore: 100 });
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(0);
  });

  it('steering cadence interval-only counts unique agent step heads across turns, not idle reconciliation or tool events', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true, { steeringOnTurn: false, steeringOnInput: false, steeringIntervalSteps: 2 });
    const loop = ctx.get(IAgentLoopService);
    const memory = ctx.get(IAgentContextMemoryService);
    memory.append({ role: 'user', content: [{ type: 'text', text: 'Initial user request' }], toolCalls: [], origin: { kind: 'user' } });
    const step = (turnId: number, stepId: string) => loop.hooks.onWillBeginStep.run({
      turnId, step: 1, stepId, firstStepOfTurn: true, signal: new AbortController().signal,
    });
    await step(0, 'first-step');
    await loop.hooks.onDidAppendToolResult.run({ toolCallId: 'first-tool' });
    await loop.hooks.onDidAppendToolResult.run({ toolCallId: 'second-tool' });
    await ctx.get(IAgentContextInjectorService).reconcileAllAtSafeBoundary();
    await step(0, 'first-step');
    expect(steeringMessages(memory)).toHaveLength(0);
    await step(1, 'second-step');
    expect(steeringMessages(memory)).toHaveLength(1);
    await step(1, 'second-step');
    expect(steeringMessages(memory)).toHaveLength(1);
    await step(2, 'third-step');
    expect(steeringMessages(memory)).toHaveLength(1);
    await step(3, 'fourth-step');
    expect(steeringMessages(memory)).toHaveLength(2);
  });

  it.each([false, true])('retains all mixed Send now sources in actual requests without inheriting user cadence (enabled=%s)', async (enabled) => {
    ctx = createTestAgent(homeDirServices(homeDir), permissionModeServices('manual'));
    await bindModel(true, { steeringIntervalSteps: 1, steeringSources: enabled ? { agent: { mode: 'custom', custom: { steering: { text: 'AGENT CUE' } } }, task: { mode: 'inherit' } } : undefined });
    const agent = ctx; const loop = agent.get(IAgentLoopService); const prompts = agent.get(IAgentPromptService);
    const steerings: Array<ReturnType<typeof prompts.steer>> = [];
    const hook = loop.hooks.onDidFinishStep.register('test.mixed-sources', async ({ step }, next) => {
      if (step === 1) {
        const handles = [];
        for (const origin of [{ kind: 'agent_message', messageId: 'example-agent', senderAgentId: 'example-child', senderTaskName: 'example' }, { kind: 'task', taskId: 'example-task', notificationId: 'example-notice', status: 'completed' }] satisfies ContextMessage['origin'][]) handles.push(await prompts.enqueue({ message: { role: 'user', toolCalls: [], content: [{ type: 'text', text: `Input ${origin.kind}` }], origin } }));
        steerings.push(prompts.steer(handles.map((handle) => handle.id)));
      }
      if (step === 2) loop.enqueue(new ContinuationStepRequest());
      await next();
    });
    for (let index = 0; index < 3; index++) agent.mockNextResponse({ type: 'text', text: `Answer ${index}` });
    try { await agent.rpc.prompt({ input: [{ type: 'text', text: 'Initial human' }] }); await loop.settled(); await Promise.all(steerings); }
    finally { await hook.dispose(); }
    expect(agent.llmCalls).toHaveLength(3);
    const cues = agent.llmCalls.map((call) => call.history.flatMap((message) => message.content).filter((part) => part.type === 'text' && part.text === wrapSystemReminder('CLASSIFY THEN ACT')).length);
    expect(cues).toEqual(enabled ? [1, 2, 3] : [1, 1, 1]);
    const second = agent.llmCalls[1]!.history.flatMap((message) => message.content).filter((part) => part.type === 'text').map((part) => part.text);
    expect(second).toContain('Input agent_message\n\nInput task');
    expect(second.filter((text) => text === wrapSystemReminder('AGENT CUE'))).toHaveLength(enabled ? 1 : 0);
    expect(agent.get(IAgentContextMemoryService).get().filter((message) => message.origin?.kind === 'agent_message' || message.origin?.kind === 'task').map((message) => message.origin)).toMatchObject([{ kind: 'agent_message', senderAgentId: 'example-child' }, { kind: 'task', taskId: 'example-task' }]);
  });

  it.each(['off', 'inherit', 'custom'] as const)('gates real peer turns and interval/compaction by source mode %s', async (mode) => {
    ctx = createTestAgent(homeDirServices(homeDir), permissionModeServices('manual'));
    await bindModel(true, { steeringIntervalSteps: 1, steeringSources: { thread: { mode, custom: { steering: { text: 'PEER CUE' }, steering_interval_steps: 1 } } } });
    const agent = ctx;
    const loop = agent.get(IAgentLoopService);
    const memory = agent.get(IAgentContextMemoryService);
    const prompts = agent.get(IAgentPromptService);
    agent.mockNextResponse({ type: 'text', text: 'peer answer' });
    agent.mockNextResponse({ type: 'text', text: 'peer continuation' });
    const continuePeer = loop.hooks.onDidFinishStep.register('test.peer-continue', async ({ step }, next) => {
      if (step === 1) loop.enqueue(new ContinuationStepRequest());
      await next();
    });
    try {
      const handle = await prompts.enqueue({ message: { role: 'user', toolCalls: [], content: [{ type: 'text', text: 'Peer request' }], origin: { kind: 'peer_thread', source: { hostId: 'example-host', workspaceId: 'example-workspace', sessionId: 'example-session' }, messageId: 'example-peer', acceptedAt: 1 } } });
      await handle.completion;
      await loop.settled();
    } finally { await continuePeer.dispose(); }
    expect(agent.llmCalls).toHaveLength(2);
    const cue = wrapSystemReminder(mode === 'custom' ? 'PEER CUE' : 'CLASSIFY THEN ACT');
    expect(agent.llmCalls.map((call) => call.history.flatMap((message) => message.content).filter((part) => part.type === 'text' && part.text === cue).length)).toEqual(mode === 'off' ? [0, 0] : [1, 2]);
    memory.applyCompaction({ summary: 'Peer compacted', compactedCount: memory.get().length, tokensBefore: 100 });
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(mode === 'off' ? 0 : 1);
  });

  it.each([
    undefined,
    { kind: 'agent_message', messageId: 'example-agent', senderAgentId: 'example-child', senderTaskName: 'example' },
    { kind: 'task', taskId: 'example-task', notificationId: 'example-task-notice', status: 'completed' },
    { kind: 'cron_job', jobId: 'example-cron', cron: '* * * * *', recurring: true, coalescedCount: 1, stale: false },
    { kind: 'system_trigger', name: 'unrecognized-future-source' },
    { kind: 'system_trigger', name: 'subagent' },
    { kind: 'peer_thread', source: { hostId: 'example-host', workspaceId: 'example-workspace', sessionId: 'example-session' }, messageId: 'example-peer', acceptedAt: 1 },
  ] satisfies ContextMessage['origin'][])('does not inherit user cadence on an unconfigured input %j', async (origin) => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true, { steeringIntervalSteps: 1 });
    const memory = ctx.get(IAgentContextMemoryService);
    const loop = ctx.get(IAgentLoopService);
    memory.append({ role: 'user', toolCalls: [], content: [{ type: 'text', text: 'Unconfigured input' }], origin });
    await runWillBeginStepHooks(loop, true);
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(0);
  });

  it.each(['user', 'external_thread'] as const)('recovers the last real %s input for a cold retry without adopting user provenance', async (kind) => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true);
    const memory = ctx.get(IAgentContextMemoryService);
    const loop = ctx.get(IAgentLoopService);
    memory.append({ role: 'user', toolCalls: [], content: [{ type: 'text', text: 'Original input' }], origin: kind === 'user' ? { kind } : { kind, messageId: 'example-external', acceptedAt: 1 }, source: { turnId: 0, step: 1 } });
    memory.append({ role: 'assistant', toolCalls: [], content: [{ type: 'text', text: 'Previous answer' }] });
    ctx.get(IEventBus).publish(new TurnStarted({ turnId: 1, origin: { kind: 'retry' } }));
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(kind === 'user' ? 1 : 0);
  });

  it('deduplicates inherited mixed-source cues and freezes source custom text across file changes', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true, { steeringSources: { agent: { mode: 'inherit' }, task: { mode: 'custom', custom: { steering: 'cognition/steering.md' } } } });
    const memory = ctx.get(IAgentContextMemoryService);
    const loop = ctx.get(IAgentLoopService);
    for (const origin of [{ kind: 'user' }, { kind: 'agent_message', messageId: 'example-agent', senderAgentId: 'example-child', senderTaskName: 'example' }, { kind: 'task', taskId: 'example-task', notificationId: 'example-notice', status: 'completed' }] satisfies ContextMessage['origin'][]) memory.append({ role: 'user', toolCalls: [], content: [{ type: 'text', text: 'Mixed input' }], origin });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)[0]!.content).toEqual([{ type: 'text', text: wrapSystemReminder('CLASSIFY THEN ACT') }]);
    await writeFile(join(homeDir, 'cognition/steering.md'), 'CHANGED SOURCE FILE');
    memory.append({ role: 'user', toolCalls: [], content: [{ type: 'text', text: 'Task update' }], origin: { kind: 'task', taskId: 'example-task', notificationId: 'example-new-notice', status: 'completed' } });
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory).at(-1)!.content).toEqual([{ type: 'text', text: wrapSystemReminder('CLASSIFY THEN ACT') }]);
  });

  it.each([
    { label: 'unset', sources: undefined, cue: 'CLASSIFY THEN ACT', count: 1 },
    { label: 'off', sources: { thread: { mode: 'off' as const, custom: { steering: { text: 'PEER CUE' }, steering_interval_steps: 1 } } }, cue: 'CLASSIFY THEN ACT', count: 0 },
    { label: 'inherit', sources: { thread: { mode: 'inherit' as const } }, cue: 'CLASSIFY THEN ACT', count: 1 },
    { label: 'custom', sources: { thread: { mode: 'custom' as const, custom: { steering: { text: 'PEER CUE' }, steering_interval_steps: 1 } } }, cue: 'PEER CUE', count: 1 },
  ])('puts thread source $label on the first thread_create request without relabeling it', async ({ label, sources, cue, count }) => {
    ctx = createTestAgent(homeDirServices(homeDir), permissionModeServices('manual'));
    await bindModel(true, { steeringSources: sources });
    const agent = ctx;
    agent.mockNextResponse({ type: 'text', text: 'thread answer' });
    const handle = await agent.get(IAgentPromptService).enqueue({ message: {
      role: 'user', toolCalls: [], content: [{ type: 'text', text: 'Open the new thread' }],
      origin: { kind: 'system_trigger', name: 'thread_create' },
    } });
    await handle.completion;
    await agent.get(IAgentLoopService).settled();
    const history = agent.llmCalls[0]!.history;
    const texts = history.flatMap((message) => message.content).flatMap((part) => part.type === 'text' ? [part.text] : []);
    const wrappedCue = wrapSystemReminder(cue);
    expect(texts).toContain('Open the new thread');
    expect(texts.filter((text) => text === wrappedCue)).toHaveLength(count);
    expect(texts.filter((text) => text === wrapSystemReminder('CLASSIFY THEN ACT'))).toHaveLength(label === 'custom' ? 0 : count);
    expect(texts.filter((text) => text === wrapSystemReminder('PEER CUE'))).toHaveLength(label === 'custom' ? 1 : 0);
    if (count === 1) expect(history.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'text', text: wrappedCue }] });
    expect(agent.get(IAgentContextMemoryService).get().find((message) => message.content.some((part) => part.type === 'text' && part.text === 'Open the new thread'))?.origin)
      .toEqual({ kind: 'system_trigger', name: 'thread_create' });
  });

  it('keeps a later unconfigured peer off after the first thread instruction inherited steering', async () => {
    ctx = createTestAgent(homeDirServices(homeDir), permissionModeServices('manual'));
    await bindModel(true);
    const agent = ctx;
    const loop = agent.get(IAgentLoopService);
    const prompts = agent.get(IAgentPromptService);
    agent.mockNextResponse({ type: 'text', text: 'thread answer' });
    agent.mockNextResponse({ type: 'text', text: 'peer answer' });
    const created = await prompts.enqueue({ message: {
      role: 'user', toolCalls: [], content: [{ type: 'text', text: 'Open the new thread' }],
      origin: { kind: 'system_trigger', name: 'thread_create' },
    } });
    await created.completion;
    const peer = await prompts.enqueue({ message: {
      role: 'user', toolCalls: [], content: [{ type: 'text', text: 'Later peer' }],
      origin: { kind: 'peer_thread', source: { hostId: 'example-host', workspaceId: 'example-workspace', sessionId: 'example-session' }, messageId: 'example-peer', acceptedAt: 2 },
    } });
    await peer.completion;
    await loop.settled();
    expect(agent.llmCalls).toHaveLength(2);
    const cues = agent.llmCalls.map((call) => call.history.flatMap((message) => message.content).filter((part) => part.type === 'text' && part.text === wrapSystemReminder('CLASSIFY THEN ACT')).length);
    expect(cues).toEqual([1, 1]);
    const second = agent.llmCalls[1]!.history.flatMap((message) => message.content).flatMap((part) => part.type === 'text' ? [part.text] : []);
    expect(second).toContain('Later peer');
    expect(second.filter((text) => text === wrapSystemReminder('CLASSIFY THEN ACT'))).toHaveLength(1);
    expect(agent.context.get().filter((message) => message.origin?.kind === 'peer_thread' || (message.origin?.kind === 'system_trigger' && message.origin.name === 'thread_create')).map((message) => message.origin))
      .toEqual([
        { kind: 'system_trigger', name: 'thread_create' },
        { kind: 'peer_thread', source: { hostId: 'example-host', workspaceId: 'example-workspace', sessionId: 'example-session' }, messageId: 'example-peer', acceptedAt: 2 },
      ]);
  });

  it.each([
    { label: 'local creator', creator: 'example-creator', origin: { kind: 'peer_thread', source: { hostId: 'example-host', workspaceId: 'example-workspace', sessionId: 'example-creator' }, messageId: 'example-follow-up', acceptedAt: 2 } },
    { label: 'cross-space creator', creator: 'example-remote-host:example-creator', origin: {
      kind: 'bridged_peer', source: { hostId: 'example-remote-host', workspaceId: 'example-workspace', sessionId: 'example-creator' },
      sourceHomeId: 'example-remote-home', targetHomeId: 'example-home', bridgeId: 'example-bridge', revision: 1, location: 'network',
      createdAt: 1, expiresAt: 10, sourceSeq: 1, causeId: 'example-cause', hop: 1, messageId: 'example-follow-up', acceptedAt: 2,
    } },
  ] satisfies { label: string; creator: string; origin: ContextMessage['origin'] }[])('inherits steering for each later message from the $label while other peers stay off', async ({ creator, origin }) => {
    ctx = createTestAgent(homeDirServices(homeDir), permissionModeServices('manual'));
    await bindModel(true, { steeringIntervalSteps: 1 });
    const agent = ctx;
    const metadata = agent.get(ISessionMetadata);
    await metadata.update({ custom: { ...(await metadata.read()).custom, [CREATED_BY_SESSION_ID_KEY]: creator } });
    const prompts = agent.get(IAgentPromptService);
    const send = async (text: string, messageOrigin: ContextMessage['origin']) => {
      agent.mockNextResponse({ type: 'text', text: `${text} answer` });
      const handle = await prompts.enqueue({ message: { role: 'user', toolCalls: [], content: [{ type: 'text', text }], origin: messageOrigin } });
      await handle.completion;
    };
    await send('Open the new thread', { kind: 'system_trigger', name: 'thread_create' });
    await send('Creator follow-up', origin);
    await send('Creator second follow-up', { ...origin, messageId: 'example-second-follow-up' });
    await send('Unrelated peer', { kind: 'peer_thread', source: { hostId: 'example-host', workspaceId: 'example-workspace', sessionId: 'example-other' }, messageId: 'example-other-peer', acceptedAt: 3 });
    await agent.get(IAgentLoopService).settled();
    expect(agent.llmCalls).toHaveLength(4);
    const cues = agent.llmCalls.map((call) => call.history.flatMap((message) => message.content).filter((part) => part.type === 'text' && part.text === wrapSystemReminder('CLASSIFY THEN ACT')).length);
    expect(cues).toEqual([1, 2, 3, 3]);
    for (const call of agent.llmCalls.slice(0, 3)) {
      expect(call.history.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'text', text: wrapSystemReminder('CLASSIFY THEN ACT') }] });
    }
  });

  it('rearms one inherited cue after compaction and a cold retry without dropping the original thread instruction', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true);
    const memory = ctx.get(IAgentContextMemoryService);
    const loop = ctx.get(IAgentLoopService);
    const origin: ContextMessage['origin'] = { kind: 'system_trigger', name: 'thread_create' };
    memory.append({ role: 'user', toolCalls: [], content: [{ type: 'text', text: 'Open the new thread' }], origin, source: { turnId: 0, step: 1 } });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(1);
    memory.applyCompaction({ summary: 'Thread compacted', compactedCount: memory.get().length, tokensBefore: 100 });
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(1);
    expect(memory.get().find((message) => message.content.some((part) => part.type === 'text' && part.text === 'Open the new thread'))?.origin).toEqual(origin);
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(1);
  });

  it('recovers an unconfigured thread_create input on a cold retry', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true);
    const memory = ctx.get(IAgentContextMemoryService);
    const loop = ctx.get(IAgentLoopService);
    memory.append({ role: 'user', toolCalls: [], content: [{ type: 'text', text: 'Open the new thread' }], origin: { kind: 'system_trigger', name: 'thread_create' }, source: { turnId: 0, step: 1 } });
    memory.append({ role: 'assistant', toolCalls: [], content: [{ type: 'text', text: 'Previous answer' }] });
    ctx.get(IEventBus).publish(new TurnStarted({ turnId: 1, origin: { kind: 'retry' } }));
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(1);
    expect(memory.get()[0]?.origin).toEqual({ kind: 'system_trigger', name: 'thread_create' });
  });

  it('does not inject when the bound model has no steering slot', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    const profile = ctx.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    await runWillBeginStepHooks(ctx.get(IAgentLoopService), true);
    expect(steeringMessages(ctx.get(IAgentContextMemoryService))).toHaveLength(0);
  });

  it('does not double-wrap pre-wrapped steering text and deduplicates equivalent wrapped and bare sources', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true, {
      steering: { text: '<system-reminder>\nPREWRAPPED STEERING\n</system-reminder>' },
      steeringSources: {
        task: { mode: 'custom', custom: { steering: { text: 'PREWRAPPED STEERING' } } },
      },
    });
    const memory = ctx.get(IAgentContextMemoryService);
    const loop = ctx.get(IAgentLoopService);
    memory.append({ role: 'user', content: [{ type: 'text', text: 'Human request' }], toolCalls: [], origin: { kind: 'user' } });
    memory.append({ role: 'user', content: [{ type: 'text', text: 'Task update' }], toolCalls: [], origin: { kind: 'task', taskId: 'example-task', notificationId: 'example-notice', status: 'completed' } });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(1);
    expect(steeringMessages(memory)[0]!.content).toEqual([
      { type: 'text', text: '<system-reminder>\nPREWRAPPED STEERING\n</system-reminder>' },
    ]);
  });

  it('coalesces passive meta tools as 0 steps, consecutive read runs as 1 step, and preserves per-text cooldown across interleaved sources', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true, {
      steeringIntervalSteps: 3,
      steeringSources: {
        task: { mode: 'custom', custom: { steering: { text: 'TASK CUE' } } },
      },
    });
    const memory = ctx.get(IAgentContextMemoryService);
    const loop = ctx.get(IAgentLoopService);

    memory.append({ role: 'user', content: [{ type: 'text', text: 'Start work' }], toolCalls: [], origin: { kind: 'user' } });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(1);

    for (const [idx, toolName] of ['TodoList', 'SelectTools', 'MemorySearch'].entries()) {
      const id = `passive-${idx}`;
      memory.append({
        role: 'assistant',
        content: [{ type: 'text', text: 'updating tracker' }],
        toolCalls: [{ id, type: 'function', name: toolName, arguments: '{}' }],
      });
      memory.append({ role: 'tool', toolCallId: id, content: [{ type: 'text', text: 'ok' }], toolCalls: [] });
    }
    expect(countCoalescedSteps(memory.get(), 2)).toBe(0);
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(1);

    for (const [idx, toolName] of ['Glob', 'Grep', 'Read', 'ReadMediaFile'].entries()) {
      const id = `read-${idx}`;
      memory.append({
        role: 'assistant',
        content: [],
        toolCalls: [{ id, type: 'function', name: toolName, arguments: '{}' }],
      });
      memory.append({ role: 'tool', toolCallId: id, content: [{ type: 'text', text: 'content' }], toolCalls: [] });
    }
    expect(countCoalescedSteps(memory.get(), 2)).toBe(1);
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(1);

    memory.append({
      role: 'assistant',
      content: [],
      toolCalls: [{ id: 'edit-1', type: 'function', name: 'Edit', arguments: '{}' }],
    });
    memory.append({ role: 'tool', toolCallId: 'edit-1', content: [{ type: 'text', text: 'edited' }], toolCalls: [] });
    expect(countCoalescedSteps(memory.get(), 2)).toBe(2);

    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'Child completed' }],
      toolCalls: [],
      origin: { kind: 'task', taskId: 'example-task', notificationId: 'n1', status: 'completed' },
    });
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(2);
    expect(steeringMessages(memory).at(-1)!.content).toEqual([{ type: 'text', text: wrapSystemReminder('TASK CUE') }]);

    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'Immediate user Send now after task' }],
      toolCalls: [],
      origin: { kind: 'user' },
    });
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(2);

    appendCompletedSteps(memory, 1);
    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'User follow-up once cooldown expires' }],
      toolCalls: [],
      origin: { kind: 'user' },
    });
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(3);
    expect(steeringMessages(memory).at(-1)!.content).toEqual([{ type: 'text', text: wrapSystemReminder('CLASSIFY THEN ACT') }]);
  });

  it('applies per-text cooldown across consecutive receipt turns and shared agent/task cues while injecting new distinct cues immediately', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true, {
      steeringIntervalSteps: 0,
      steeringSources: {
        task: { mode: 'custom', custom: { steering: { text: 'SHARED RECEIPT CUE' }, steering_interval_steps: 0 } },
        agent: { mode: 'custom', custom: { steering: { text: 'SHARED RECEIPT CUE' }, steering_interval_steps: 0 } },
        thread: { mode: 'custom', custom: { steering: { text: 'THREAD RECEIPT CUE' }, steering_interval_steps: 0 } },
      },
    });
    const memory = ctx.get(IAgentContextMemoryService);
    const loop = ctx.get(IAgentLoopService);

    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'First child receipt' }],
      toolCalls: [],
      origin: { kind: 'task', taskId: 'task-1', notificationId: 'n-1', status: 'completed' },
    });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(1);
    expect(steeringMessages(memory)[0]!.content).toEqual([{ type: 'text', text: wrapSystemReminder('SHARED RECEIPT CUE') }]);

    appendCompletedSteps(memory, 2);
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(1);

    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'Second child receipt within cooldown' }],
      toolCalls: [],
      origin: { kind: 'task', taskId: 'task-2', notificationId: 'n-2', status: 'completed' },
    });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(1);

    appendCompletedSteps(memory, 1);
    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'Agent message sharing identical cue within cooldown' }],
      toolCalls: [],
      origin: { kind: 'agent_message', messageId: 'm-1', senderAgentId: 'child-1', senderTaskName: 'c1' },
    });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(1);

    appendCompletedSteps(memory, 1);
    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'Peer thread 1 with distinct cue' }],
      toolCalls: [],
      origin: { kind: 'peer_thread', source: { hostId: 'example-host', workspaceId: 'example-workspace', sessionId: 's-1' }, messageId: 'p-1', acceptedAt: 1 },
    });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(2);
    expect(steeringMessages(memory)[1]!.content).toEqual([{ type: 'text', text: wrapSystemReminder('THREAD RECEIPT CUE') }]);

    appendCompletedSteps(memory, 1);
    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'Task receipt ping-pong right after peer thread' }],
      toolCalls: [],
      origin: { kind: 'task', taskId: 'task-3', notificationId: 'n-3', status: 'completed' },
    });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(2);

    appendCompletedSteps(memory, 5);
    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'Task receipt after 10 coalesced steps since SHARED RECEIPT CUE' }],
      toolCalls: [],
      origin: { kind: 'task', taskId: 'task-4', notificationId: 'n-4', status: 'completed' },
    });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(3);
    expect(steeringMessages(memory)[2]!.content).toEqual([{ type: 'text', text: wrapSystemReminder('SHARED RECEIPT CUE') }]);

    appendCompletedSteps(memory, 1);
    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'Peer thread 2 within cooldown' }],
      toolCalls: [],
      origin: { kind: 'peer_thread', source: { hostId: 'example-host', workspaceId: 'example-workspace', sessionId: 's-1' }, messageId: 'p-2', acceptedAt: 2 },
    });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(3);
  });

  it('decouples large steeringIntervalSteps from the default 10-step new-input cooldown', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true, { steeringIntervalSteps: 25 });
    const memory = ctx.get(IAgentContextMemoryService);
    const loop = ctx.get(IAgentLoopService);

    memory.append({ role: 'user', content: [{ type: 'text', text: 'Human 1' }], toolCalls: [], origin: { kind: 'user' } });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(1);

    appendCompletedSteps(memory, DEFAULT_SAME_SOURCE_STEER_STEPS);
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(1);

    memory.append({ role: 'user', content: [{ type: 'text', text: 'Human 2 after 10 steps' }], toolCalls: [], origin: { kind: 'user' } });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(2);
  });

  it('keeps rapid user->user, cron_job/cron_missed patrols, and post-compaction recovery replay within cooldown', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true, {
      steeringIntervalSteps: 0,
      steeringSources: {
        task: { mode: 'inherit' },
        cron: { mode: 'custom', custom: { steering: { text: 'CRON CUE' }, steering_interval_steps: 0 } },
      },
    });
    const memory = ctx.get(IAgentContextMemoryService);
    const loop = ctx.get(IAgentLoopService);

    memory.append({ role: 'user', content: [{ type: 'text', text: 'Human 1' }], toolCalls: [], origin: { kind: 'user' } });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(1);
    appendCompletedSteps(memory, 2);
    memory.append({ role: 'user', content: [{ type: 'text', text: 'Human 2 rapid' }], toolCalls: [], origin: { kind: 'user' } });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(1);

    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'Cron patrol 1' }],
      toolCalls: [],
      origin: { kind: 'cron_job', jobId: 'patrol', cron: '*/5 * * * *', recurring: true, coalescedCount: 1, stale: false },
    });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(2);
    appendCompletedSteps(memory, 2);
    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'Cron missed patrol 2' }],
      toolCalls: [],
      origin: { kind: 'cron_missed', count: 1 },
    });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(2);

    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'Task receipt 1 inheriting user cue within cooldown' }],
      toolCalls: [],
      origin: { kind: 'task', taskId: 'task-c1', notificationId: 'nc-1', status: 'completed' },
    });
    await runWillBeginStepHooks(loop, true);
    expect(steeringMessages(memory)).toHaveLength(2);

    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'Same-turn task receipt 2' }],
      toolCalls: [],
      origin: { kind: 'task', taskId: 'task-c2', notificationId: 'nc-2', status: 'completed' },
    });
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(2);

    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'Retained task receipt before compaction replay' }],
      toolCalls: [],
      origin: { kind: 'task', taskId: 'task-c3', notificationId: 'nc-3', status: 'completed' },
    });
    ctx.get(IEventBus).publish(new ContextSpliced({
      start: 0,
      deleteCount: 1,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Compaction summary' }], toolCalls: [], origin: { kind: 'compaction_summary' } }],
    }));
    await runWillBeginStepHooks(loop, false);
    expect(steeringMessages(memory)).toHaveLength(2);
  });

  it('honors custom source steering_same_source_cooldown_steps (0 and positive) without inheriting user cooldown, and honors non-main branch explicit zero cooldown', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true, {
      steeringIntervalSteps: 0,
      steeringSameSourceCooldownSteps: 10,
      steeringSources: {
        task: {
          mode: 'custom',
          custom: {
            steering: { text: 'TASK ZERO CUE' },
            steering_interval_steps: 0,
            steering_same_source_cooldown_steps: 0,
          },
        },
        cron: {
          mode: 'custom',
          custom: {
            steering: { text: 'CRON POSITIVE CUE' },
            steering_interval_steps: 0,
            steering_same_source_cooldown_steps: 2,
          },
        },
        agent: {
          mode: 'custom',
          custom: {
            steering: { text: 'AGENT DEFAULT CUE' },
            steering_interval_steps: 0,
          },
        },
      },
    });
    const memory = ctx.get(IAgentContextMemoryService);
    const loop = ctx.get(IAgentLoopService);

    for (let i = 1; i <= 3; i++) {
      memory.append({
        role: 'user',
        content: [{ type: 'text', text: `Task turn ${i}` }],
        toolCalls: [],
        origin: { kind: 'task', taskId: `t-${i}`, notificationId: `n-${i}`, status: 'completed' },
      });
      await runWillBeginStepHooks(loop, true);
      appendCompletedSteps(memory, 1);
    }
    const taskCues = steeringMessages(memory).filter((msg) =>
      msg.content.some((part) => part.type === 'text' && part.text === wrapSystemReminder('TASK ZERO CUE')),
    );
    expect(taskCues).toHaveLength(3);

    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'Cron turn 1' }],
      toolCalls: [],
      origin: { kind: 'cron_job', jobId: 'c1', cron: '*/5 * * * *', recurring: true, coalescedCount: 1, stale: false },
    });
    await runWillBeginStepHooks(loop, true);
    appendCompletedSteps(memory, 1);
    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'Cron turn 2 suppressed' }],
      toolCalls: [],
      origin: { kind: 'cron_job', jobId: 'c1', cron: '*/5 * * * *', recurring: true, coalescedCount: 1, stale: false },
    });
    await runWillBeginStepHooks(loop, true);
    appendCompletedSteps(memory, 1);
    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'Cron turn 3 allowed' }],
      toolCalls: [],
      origin: { kind: 'cron_job', jobId: 'c1', cron: '*/5 * * * *', recurring: true, coalescedCount: 1, stale: false },
    });
    await runWillBeginStepHooks(loop, true);
    const cronCues = steeringMessages(memory).filter((msg) =>
      msg.content.some((part) => part.type === 'text' && part.text === wrapSystemReminder('CRON POSITIVE CUE')),
    );
    expect(cronCues).toHaveLength(2);

    await ctx.dispose();
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true, {
      steeringIntervalSteps: 0,
      steeringSameSourceCooldownSteps: 0,
      steeringSources: {
        agent: {
          mode: 'custom',
          custom: {
            steering: { text: 'INDEPENDENT CUSTOM CUE' },
            steering_interval_steps: 0,
          },
        },
      },
    });
    const profile = ctx.get(IAgentProfileService);
    const originalBinding = await profile.getCognitionBinding();
    profile.getCognitionBinding = async () => ({
      ...originalBinding,
      position: 'independent',
    });
    const indMemory = ctx.get(IAgentContextMemoryService);
    const indLoop = ctx.get(IAgentLoopService);
    for (let i = 1; i <= 3; i++) {
      indMemory.append({ role: 'user', content: [{ type: 'text', text: `Ind user ${i}` }], toolCalls: [], origin: { kind: 'user' } });
      await runWillBeginStepHooks(indLoop, true);
      appendCompletedSteps(indMemory, 1);
    }
    const indUserCues = steeringMessages(indMemory).filter((msg) =>
      msg.content.some((part) => part.type === 'text' && part.text === wrapSystemReminder('CLASSIFY THEN ACT')),
    );
    expect(indUserCues).toHaveLength(3);

    for (let i = 1; i <= 2; i++) {
      indMemory.append({
        role: 'user',
        content: [{ type: 'text', text: `Custom agent ${i}` }],
        toolCalls: [],
        origin: { kind: 'agent_message', messageId: `m-${i}`, senderAgentId: 'child', senderTaskName: 'child' },
      });
      await runWillBeginStepHooks(indLoop, true);
      appendCompletedSteps(indMemory, 1);
    }
    const customAgentCues = steeringMessages(indMemory).filter((msg) =>
      msg.content.some((part) => part.type === 'text' && part.text === wrapSystemReminder('INDEPENDENT CUSTOM CUE')),
    );
    expect(customAgentCues).toHaveLength(1);
  });

  it('counts intervalOnly steps independently per wrapped text so a fast source never starves a slower source across 12 steps', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true, {
      steeringOnTurn: false,
      steeringOnInput: false,
      steeringIntervalSteps: 2,
      steeringSources: {
        task: {
          mode: 'custom',
          custom: {
            steering: { text: 'SLOW TASK CUE' },
            steering_on_turn: false,
            steering_on_input: false,
            steering_interval_steps: 4,
          },
        },
      },
    });
    const memory = ctx.get(IAgentContextMemoryService);
    const loop = ctx.get(IAgentLoopService);
    memory.append({
      role: 'user',
      content: [{ type: 'text', text: 'Merged user and task input' }],
      toolCalls: [],
      origin: {
        kind: 'merged',
        origins: [
          { kind: 'user' },
          { kind: 'task', taskId: 'task-s2', notificationId: 'notice-s2', status: 'completed' },
        ],
      },
    });

    const userCue = wrapSystemReminder('CLASSIFY THEN ACT');
    const taskCue = wrapSystemReminder('SLOW TASK CUE');
    const perStep: string[] = [];
    for (let stepNum = 1; stepNum <= 12; stepNum++) {
      const before = steeringMessages(memory).length;
      await loop.hooks.onWillBeginStep.run({
        turnId: 0,
        step: stepNum,
        stepId: `s2-step-${stepNum}`,
        firstStepOfTurn: stepNum === 1,
        signal: new AbortController().signal,
      });
      const added = new Set(steeringMessages(memory).slice(before).flatMap((msg) =>
        msg.content.filter((part) => part.type === 'text').map((part) => part.text),
      ));
      const label = `${added.has(userCue) ? 'U' : ''}${added.has(taskCue) ? 'T' : ''}` || '-';
      perStep.push(label);
      if (stepNum === 1) {
        await ctx.get(IAgentContextInjectorService).reconcileAllAtSafeBoundary();
        await loop.hooks.onWillBeginStep.run({
          turnId: 0,
          step: stepNum,
          stepId: `s2-step-${stepNum}`,
          firstStepOfTurn: true,
          signal: new AbortController().signal,
        });
      }
      appendCompletedSteps(memory, 1);
    }

    expect(perStep).toEqual(['-', 'U', '-', 'UT', '-', 'U', '-', 'UT', '-', 'U', '-', 'UT']);
  });

  it('keeps inStep active across real OrderedHookSlot untimed and timed runs while blocking nested stepless safe-boundary reconciliation from firing interval', async () => {
    for (const timed of [false, true]) {
      ctx = createTestAgent(homeDirServices(homeDir));
      await bindModel(true, {
        steeringOnTurn: false,
        steeringOnInput: false,
        steeringIntervalSteps: 2,
      });
      const memory = ctx.get(IAgentContextMemoryService);
      const loop = ctx.get(IAgentLoopService);
      const injector = ctx.get(IAgentContextInjectorService);
      memory.append({
        id: 'u-interval-1',
        role: 'user',
        content: [{ type: 'text', text: 'Run timed and untimed OrderedHookSlot check' }],
        toolCalls: [],
        origin: { kind: 'user' },
      });

      const observedHooks: string[] = [];
      const onDidRun = timed ? (id: string) => { observedHooks.push(id); } : undefined;
      const runStep = (step: number, logicalStepId: string, stepId: string) =>
        loop.hooks.onWillBeginStep.run(
          {
            turnId: 1,
            step,
            stepId,
            logicalStepId,
            firstStepOfTurn: step === 1,
            signal: new AbortController().signal,
          },
          undefined,
          onDidRun,
        );

      await runStep(1, '1/req-1', 'uuid-1');
      expect(steeringMessages(memory)).toHaveLength(0);
      appendCompletedSteps(memory, 1);

      let nestedChecked = false;
      const nestedDisposer = loop.hooks.onWillBeginStep.register(
        'nested-safe-boundary',
        async (_ctx, next) => {
          nestedChecked = true;
          await injector.reconcileAllAtSafeBoundary();
          expect(steeringMessages(memory)).toHaveLength(0);
          await next();
        },
        { after: 'model-steering.cadence' },
      );

      await runStep(2, '1/req-2', 'uuid-2');
      await nestedDisposer.dispose();
      expect(nestedChecked).toBe(true);
      expect(steeringMessages(memory)).toHaveLength(1);
      if (timed) {
        expect(observedHooks).toContain('model-steering.cadence');
        expect(observedHooks).toContain('context-injector');
      }

      await runStep(2, '1/req-2', 'uuid-2-retry');
      expect(steeringMessages(memory)).toHaveLength(1);

      await ctx.dispose();
    }
  });

  it('suppresses duplicate cooldown=0 steering for the same logicalStepId and input on retry or tail-preserving compaction without swallowing new corrections, distinct identical-text inputs, compaction loss, or undelivered retries', async () => {
    ctx = createTestAgent(homeDirServices(homeDir));
    await bindModel(true, {
      steeringIntervalSteps: 0,
      steeringSameSourceCooldownSteps: 0,
    });
    const memory = ctx.get(IAgentContextMemoryService);
    const loop = ctx.get(IAgentLoopService);
    const events = ctx.get(IEventBus);

    const runStep = (step: number, logicalStepId: string, stepId: string, firstStepOfTurn: boolean) =>
      loop.hooks.onWillBeginStep.run({
        turnId: 1,
        step,
        stepId,
        logicalStepId,
        firstStepOfTurn,
        signal: new AbortController().signal,
      });

    memory.append({
      id: 'user-msg-1',
      role: 'user',
      content: [{ type: 'text', text: 'Same instruction' }],
      toolCalls: [],
      origin: { kind: 'user' },
    });

    const originalAppendObservable = memory.appendObservable.bind(memory);
    let failedOnce = false;
    const appendSpy = vi.spyOn(memory, 'appendObservable').mockImplementation((message) => {
      if (
        !failedOnce &&
        message.origin?.kind === 'injection' &&
        message.origin.variant === 'model_steering'
      ) {
        failedOnce = true;
        throw new Error('simulated append failure');
      }
      originalAppendObservable(message);
    });
    await runStep(1, '1/driver-1', 'attempt-1', true);
    appendSpy.mockRestore();
    expect(failedOnce).toBe(true);
    expect(steeringMessages(memory)).toHaveLength(0);

    await runStep(1, '1/driver-1', 'attempt-2', true);
    expect(steeringMessages(memory)).toHaveLength(1);

    await runStep(1, '1/driver-1', 'attempt-3', true);
    expect(steeringMessages(memory)).toHaveLength(1);

    const preserved = [...memory.get()];
    const compactionSummary: ContextMessage = {
      role: 'user',
      content: [{ type: 'text', text: 'Compacted earlier prefix, kept tail.' }],
      toolCalls: [],
      origin: { kind: 'compaction_summary' },
    };
    const tailCompactionDisposer = loop.hooks.onWillBeginStep.register(
      'tail-preserving-compaction',
      async (_ctx, next) => {
        await next();
        events.publish(new ContextSpliced({
          start: 0,
          deleteCount: 1,
          messages: [compactionSummary, ...preserved],
        }));
      },
      { after: 'context-injector' },
    );
    await runStep(1, '1/driver-1', 'attempt-4', true);
    await tailCompactionDisposer.dispose();
    expect(steeringMessages(memory)).toHaveLength(1);

    memory.append({
      id: 'user-msg-2',
      role: 'user',
      content: [{ type: 'text', text: 'Same instruction' }],
      toolCalls: [],
      origin: { kind: 'user' },
    });
    await runStep(1, '1/driver-1', 'attempt-5', true);
    expect(steeringMessages(memory)).toHaveLength(2);

    memory.append({
      id: 'user-msg-3',
      role: 'user',
      content: [{ type: 'text', text: 'Correction: change approach' }],
      toolCalls: [],
      origin: { kind: 'user' },
    });
    await runStep(1, '1/driver-1', 'attempt-6', false);
    expect(steeringMessages(memory)).toHaveLength(3);

    memory.applyCompaction({
      summary: 'Compacted away prior steering.',
      compactedCount: memory.get().length,
      tokensBefore: 1000,
    });
    expect(steeringMessages(memory)).toHaveLength(0);
    await runStep(1, '1/driver-1', 'attempt-7', true);
    expect(steeringMessages(memory)).toHaveLength(1);
  });
});
