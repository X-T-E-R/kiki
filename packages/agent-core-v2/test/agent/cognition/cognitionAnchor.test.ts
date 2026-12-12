import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'pathe';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Event } from '#/_base/event';
import {
  COGNITION_ANCHOR_INJECTION_VARIANT,
  IAgentCognitionAnchorService,
} from '#/agent/cognition/cognitionAnchor';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentModelSwitchService } from '#/agent/modelSwitch/modelSwitch';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { IAgentLLMRequesterService } from '#/agent/llmRequester/llmRequester';
import { IAgentProfileService } from '#/agent/profile/profile';
import {
  CognitionConfigSchema,
  cognitionFromToml,
  cognitionToToml,
} from '#/app/kosongConfig/configSection';
import { DEFAULT_AGENT_PROFILE_NAME } from '#/app/agentProfileCatalog/agentProfileCatalog';
import { IRecipeService } from '#/app/recipes/recipes';
import { createUserMessage, type ToolCall } from '#/kosong/contract/message';
import type { CognitionConfig, ModelRecord } from '#/kosong/model/model';
import { resolvedRecipeSchema } from '@kiki/protocol';

import {
  appServices,
  createTestAgent,
  homeDirServices,
  type TestAgentContext,
} from '../../harness';
import { createTestTempDir } from '../../helpers/temp';

const PARALLEL_WORKER_CONTENTION_TIMEOUT_MS = 30_000;

const MOCK_MODEL = 'mock-model';
const ANCHOR_TEXT = 'PLAN FIRST THEN ACT';
const OVERLAY_TEXT = 'FLASH OVERLAY';
const EXPLICIT_PROMPT = 'explicit-override';
const FIRST_TURN = 0;

describe('cognition first-turn anchor', () => {
  let ctx: TestAgentContext | undefined;
  let homeDir: string;

  beforeEach(async () => {
    homeDir = await createTestTempDir();
    await mkdir(join(homeDir, 'cognition'));
    await writeFile(join(homeDir, 'cognition/anchor.md'), `${ANCHOR_TEXT}\n`);
    await writeFile(join(homeDir, 'cognition/overlay.md'), `${OVERLAY_TEXT}\n`);
  });

  afterEach(async () => {
    await ctx?.dispose();
    ctx = undefined;
    await rm(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }).catch(() => undefined);
  });

  async function createBoundAgent(
    cognition?: CognitionConfig,
    extraModels?: Record<string, ModelRecord>,
  ): Promise<{
    readonly agent: TestAgentContext;
    readonly requester: IAgentLLMRequesterService;
    readonly profile: IAgentProfileService;
    readonly fullPrompt: string;
  }> {
    const agent = createTestAgent(homeDirServices(homeDir));
    ctx = agent;
    const current = agent.kimiConfig.models?.[MOCK_MODEL];
    expect(current).toBeDefined();
    agent.kimiConfig = {
      ...agent.kimiConfig,
      models: {
        ...agent.kimiConfig.models,
        [MOCK_MODEL]:
          cognition === undefined ? current! : { ...current!, cognition },
        ...extraModels,
      },
    };
    expect(agent.get(IAgentCognitionAnchorService)).toBeDefined();
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    const fullPrompt = profile.getSystemPrompt();
    return {
      agent,
      requester: agent.get(IAgentLLMRequesterService),
      profile,
      fullPrompt,
    };
  }

  async function requestTurn(
    requester: IAgentLLMRequesterService,
    agent: TestAgentContext,
    turnId: number,
    step: number,
    overrides: { readonly systemPrompt?: string } = {},
  ): Promise<string> {
    agent.mockNextResponse({ type: 'text', text: `turn-${String(turnId)}-step-${String(step)}` });
    await requester.request({
      messages: [createUserMessage('hello')],
      source: { type: 'turn', turnId, step },
      ...overrides,
    });
    const prompt = agent.llmCalls.at(-1)?.systemPrompt;
    expect(prompt).toBeDefined();
    return prompt!;
  }

  it('defaults to anchoring only the opening step of the opening turn', async () => {
    const { agent, requester, profile, fullPrompt } = await createBoundAgent({
      overlay: 'cognition/overlay.md',
      anchor: 'cognition/anchor.md',
    });
    expect(fullPrompt).toContain(OVERLAY_TEXT);
    expect(fullPrompt).not.toBe(ANCHOR_TEXT);

    expect((await profile.getPromptDiagnostics()).request).toBeUndefined();
    expect(await requestTurn(requester, agent, FIRST_TURN, 1)).toBe(ANCHOR_TEXT);
    const anchoredRequest = (await profile.getPromptDiagnostics()).request;
    expect(anchoredRequest).toMatchObject({ anchor_applied: true, anchor_steps: 1, anchor_scope: 'session', cognition_revision: profile.getCognitionSnapshot()?.revision, binding_revision: (await profile.getPromptDiagnostics()).binding_revision });
    expect(await requestTurn(requester, agent, FIRST_TURN, 2)).toBe(fullPrompt);
    const fullRequest = (await profile.getPromptDiagnostics()).request;
    expect(fullRequest?.anchor_applied).toBe(false);
    expect(fullRequest?.system_prompt_hash).not.toBe(anchoredRequest?.system_prompt_hash);
    expect(profile.getSystemPrompt()).toBe(fullPrompt);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('freezes anchor text per turn and reloads model bindings without a stale first-model cache', async () => {
    await writeFile(join(homeDir, 'cognition/second-anchor.md'), 'SECOND ANCHOR');
    const { agent, requester, profile } = await createBoundAgent({ anchor: 'cognition/anchor.md', anchorScope: 'turn', anchorSteps: 2 }, {
      second: { provider: 'test-provider', model: 'second', maxContextSize: 1_000_000, cognition: { anchor: 'cognition/second-anchor.md', anchorScope: 'turn', anchorSteps: 2 } },
    });
    expect(await requestTurn(requester, agent, 0, 1)).toBe(ANCHOR_TEXT);
    await profile.setModel('second');
    expect(await requestTurn(requester, agent, 0, 2)).toBe(ANCHOR_TEXT);
    expect(await requestTurn(requester, agent, 1, 1)).toBe('SECOND ANCHOR');
    await agent.get(ISessionMetadata).registerAgent('main', { type: 'main' });
    const binding = await profile.prepareResumeBinding({ modelAlias: MOCK_MODEL, allowModelChange: true });
    await agent.get(IAgentModelSwitchService).execute({ operationId: 'cognition-anchor-resume', model: binding.model, thinking: binding.thinking, mode: 'direct' }, { binding });
    expect(await requestTurn(requester, agent, 2, 1)).toBe(ANCHOR_TEXT);
  });

  it('does not carry ${delegation_context} injection into the anchor window', async () => {
    await writeFile(
      join(homeDir, 'cognition/anchor.md'),
      'ANCHOR BODY ${delegation_context}\n',
    );
    const { agent, requester, fullPrompt } = await createBoundAgent({
      overlay: 'cognition/overlay.md',
      anchor: 'cognition/anchor.md',
    });
    expect(fullPrompt).not.toContain('${delegation_context}');
    const anchored = await requestTurn(requester, agent, FIRST_TURN, 1);
    expect(anchored).toBe('ANCHOR BODY ${delegation_context}');
    expect(anchored).not.toContain(OVERLAY_TEXT);
  });

  it('does not carry ${profile_prompt} overlay substitution into the anchor window', async () => {
    await writeFile(
      join(homeDir, 'cognition/overlay.md'),
      `overlay around \${profile_prompt}\n`,
    );
    const { agent, requester, fullPrompt } = await createBoundAgent({
      overlay: 'cognition/overlay.md',
      overlayMode: 'wrap',
      anchor: 'cognition/anchor.md',
    });
    expect(fullPrompt).toContain('overlay around');
    expect(fullPrompt).not.toContain('${profile_prompt}');
    const anchored = await requestTurn(requester, agent, FIRST_TURN, 1);
    expect(anchored).toBe(ANCHOR_TEXT);
    expect(anchored).not.toContain('overlay around');
  });

  it('keeps the first three steps of the opening turn when anchor_steps is 3', async () => {
    const { agent, requester, fullPrompt } = await createBoundAgent({
      overlay: 'cognition/overlay.md',
      anchor: 'cognition/anchor.md',
      anchorSteps: 3,
    });

    expect(await requestTurn(requester, agent, FIRST_TURN, 1)).toBe(ANCHOR_TEXT);
    expect(await requestTurn(requester, agent, FIRST_TURN, 2)).toBe(ANCHOR_TEXT);
    expect(await requestTurn(requester, agent, FIRST_TURN, 3)).toBe(ANCHOR_TEXT);
    expect(await requestTurn(requester, agent, FIRST_TURN, 4)).toBe(fullPrompt);
  });

  it('does not re-anchor a later turn under the default session scope', async () => {
    const { agent, requester, fullPrompt } = await createBoundAgent({
      overlay: 'cognition/overlay.md',
      anchor: 'cognition/anchor.md',
      anchorScope: 'session',
    });

    expect(await requestTurn(requester, agent, FIRST_TURN, 1)).toBe(ANCHOR_TEXT);
    expect(await requestTurn(requester, agent, FIRST_TURN + 1, 1)).toBe(fullPrompt);
  });

  it('does not anchor a resumed session whose turn clock has already advanced', async () => {
    const { agent, requester, fullPrompt } = await createBoundAgent({
      overlay: 'cognition/overlay.md',
      anchor: 'cognition/anchor.md',
      anchorScope: 'session',
    });

    expect(await requestTurn(requester, agent, FIRST_TURN + 4, 1)).toBe(fullPrompt);
    expect(await requestTurn(requester, agent, FIRST_TURN + 5, 1)).toBe(fullPrompt);
  });

  it('re-anchors each turn when anchor_scope is turn', async () => {
    const { agent, requester, fullPrompt } = await createBoundAgent({
      overlay: 'cognition/overlay.md',
      anchor: 'cognition/anchor.md',
      anchorScope: 'turn',
    });

    expect(await requestTurn(requester, agent, FIRST_TURN, 1)).toBe(ANCHOR_TEXT);
    expect(await requestTurn(requester, agent, FIRST_TURN, 2)).toBe(fullPrompt);
    expect(await requestTurn(requester, agent, FIRST_TURN + 1, 1)).toBe(ANCHOR_TEXT);
    expect(await requestTurn(requester, agent, FIRST_TURN + 1, 2)).toBe(fullPrompt);
  });

  it('does not apply the anchor to operation requests or an explicit systemPrompt', async () => {
    const { agent, requester, fullPrompt } = await createBoundAgent({
      overlay: 'cognition/overlay.md',
      anchor: 'cognition/anchor.md',
    });

    agent.mockNextResponse({ type: 'text', text: 'compact' });
    await requester.request({
      messages: [createUserMessage('summarize')],
      source: { type: 'operation', turnId: FIRST_TURN, requestKind: 'full_compaction' },
    });
    expect(agent.llmCalls.at(-1)?.systemPrompt).toBe(fullPrompt);

    agent.mockNextResponse({ type: 'text', text: 'explicit' });
    await requester.request({
      messages: [createUserMessage('hello')],
      systemPrompt: EXPLICIT_PROMPT,
      source: { type: 'turn', turnId: FIRST_TURN, step: 1 },
    });
    expect(agent.llmCalls.at(-1)?.systemPrompt).toBe(EXPLICIT_PROMPT);

    expect(await requestTurn(requester, agent, FIRST_TURN, 1)).toBe(ANCHOR_TEXT);
  });

  it('leaves models without an anchor slot on the ordinary profile prompt', async () => {
    const { agent, requester, fullPrompt } = await createBoundAgent({
      overlay: 'cognition/overlay.md',
    });
    expect(fullPrompt).toContain(OVERLAY_TEXT);

    expect(await requestTurn(requester, agent, FIRST_TURN, 1)).toBe(fullPrompt);
    expect(await requestTurn(requester, agent, FIRST_TURN, 2)).toBe(fullPrompt);
  });

  it('rejects non-positive and non-integer anchor_steps at the config schema', () => {
    expect(CognitionConfigSchema.safeParse({ anchorSteps: 1 }).success).toBe(true);
    expect(CognitionConfigSchema.safeParse({ anchorSteps: 3 }).success).toBe(true);
    expect(CognitionConfigSchema.safeParse({ anchorSteps: 0 }).success).toBe(false);
    expect(CognitionConfigSchema.safeParse({ anchorSteps: -1 }).success).toBe(false);
    expect(CognitionConfigSchema.safeParse({ anchorSteps: 1.5 }).success).toBe(false);
  });

  it('validates and round-trips anchor_delivery through schema and TOML helpers', () => {
    expect(CognitionConfigSchema.safeParse({ anchorDelivery: 'replace' }).success).toBe(true);
    expect(CognitionConfigSchema.safeParse({ anchorDelivery: 'reminder' }).success).toBe(true);
    expect(CognitionConfigSchema.safeParse({ anchorDelivery: 'append' }).success).toBe(false);

    const parsed = cognitionFromToml({
      anchor: 'cognition/anchor.md',
      anchor_steps: 3,
      anchor_scope: 'turn',
      anchor_delivery: 'reminder',
    });
    expect(parsed).toEqual({
      anchor: 'cognition/anchor.md',
      anchorSteps: 3,
      anchorScope: 'turn',
      anchorDelivery: 'reminder',
    });
    expect(cognitionToToml(parsed)).toEqual({
      anchor: 'cognition/anchor.md',
      anchor_steps: 3,
      anchor_scope: 'turn',
      anchor_delivery: 'reminder',
    });
  });

  describe('soft anchor (anchor_delivery = "reminder") via real loop -> contextInjector -> requester', () => {
    function anchorMessages(agent: TestAgentContext) {
      return agent.get(IAgentContextMemoryService).get().filter(
        (message) =>
          message.origin?.kind === 'injection' &&
          message.origin.variant === COGNITION_ANCHOR_INJECTION_VARIANT,
      );
    }

    function textOf(message: { readonly content: readonly { readonly type: string; readonly text?: string }[] }): string {
      return message.content
        .filter((part): part is { readonly type: 'text'; readonly text: string } => part.type === 'text')
        .map((part) => part.text)
        .join('\n');
    }

    async function registerStepTool(agent: TestAgentContext): Promise<void> {
      await agent.rpc.setPermission({ mode: 'auto' });
      await agent.rpc.registerTool({
        name: 'Ping',
        description: 'Return pong.',
        parameters: {
          type: 'object',
          properties: { step: { type: 'number' } },
          required: ['step'],
          additionalProperties: false,
        },
      });
    }

    async function runMultiStepTurn(agent: TestAgentContext, promptText: string, totalSteps: number): Promise<void> {
      const makeCall = (step: number): ToolCall => ({
        type: 'function',
        id: `call_ping_${String(step)}`,
        name: 'Ping',
        arguments: JSON.stringify({ step }),
      });
      if (totalSteps === 1) {
        agent.mockNextResponse({ type: 'text', text: 'done-1' });
        await agent.rpc.prompt({ input: [{ type: 'text', text: promptText }] });
        await agent.untilTurnEnd();
        return;
      }
      agent.mockNextResponse({ type: 'text', text: 'step-1' }, makeCall(1));
      await agent.rpc.prompt({ input: [{ type: 'text', text: promptText }] });
      for (let step = 1; step < totalSteps; step += 1) {
        if (step + 1 < totalSteps) {
          agent.mockNextResponse({ type: 'text', text: `step-${String(step + 1)}` }, makeCall(step + 1));
        } else {
          agent.mockNextResponse({ type: 'text', text: `done-${String(totalSteps)}` });
        }
        await agent.untilToolCall({ content: `pong-${String(step)}`, output: `pong-${String(step)}` });
      }
      await agent.untilTurnEnd();
    }

    async function runStepHead(agent: TestAgentContext, turnId: number, step: number): Promise<void> {
      await agent.get(IAgentLoopService).hooks.onWillBeginStep.run({
        turnId,
        step,
        firstStepOfTurn: step === 1,
        signal: new AbortController().signal,
      });
    }

    it('keeps systemPrompt and provider-visible tools byte-identical and strictly append-only across steps 1..N+1 under session scope (3 steps)', async () => {
      const { agent, profile, fullPrompt } = await createBoundAgent({
        overlay: 'cognition/overlay.md',
        anchor: 'cognition/anchor.md',
        anchorSteps: 3,
        anchorScope: 'session',
        anchorDelivery: 'reminder',
      });
      await registerStepTool(agent);

      await runMultiStepTurn(agent, 'Execute four steps', 4);

      expect(agent.llmCalls).toHaveLength(4);
      const baselineTools = JSON.stringify(agent.llmCalls[0]!.tools);
      for (let i = 0; i < 4; i += 1) {
        const call = agent.llmCalls[i]!;
        expect(call.systemPrompt).toBe(fullPrompt);
        expect(JSON.stringify(call.tools)).toBe(baselineTools);
        if (i > 0) {
          const prev = agent.llmCalls[i - 1]!;
          expect(call.history.length).toBeGreaterThan(prev.history.length);
          expect(call.history.slice(0, prev.history.length)).toEqual(prev.history);
        }
      }

      const injections = anchorMessages(agent);
      expect(injections).toHaveLength(2);
      expect(textOf(injections[0]!)).toContain(ANCHOR_TEXT);
      expect(textOf(injections[0]!)).toContain('active for steps 1-3 of this turn (session opening)');
      expect(textOf(injections[1]!)).toContain('Cognition anchor window ended');

      const diagnostics = await profile.getPromptDiagnostics();
      expect(diagnostics.channels.find((channel) => channel.id === 'cognition.anchor')?.anchor_delivery).toBe('reminder');
      expect(diagnostics.request?.anchor_applied).toBe(false);
      expect(diagnostics.request?.anchor_steps).toBe(3);
      expect(diagnostics.request?.anchor_scope).toBe('session');

      const countBeforeSecondTurn = agent.llmCalls.length;
      await runMultiStepTurn(agent, 'Second turn should not re-anchor', 1);
      expect(agent.llmCalls).toHaveLength(countBeforeSecondTurn + 1);
      expect(agent.llmCalls.at(-1)!.systemPrompt).toBe(fullPrompt);
      expect(JSON.stringify(agent.llmCalls.at(-1)!.tools)).toBe(baselineTools);
      expect(anchorMessages(agent)).toHaveLength(2);
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it('delivers single-step session anchor without adding an expiry notice on step 2', async () => {
      const { agent, fullPrompt } = await createBoundAgent({
        overlay: 'cognition/overlay.md',
        anchor: 'cognition/anchor.md',
        anchorSteps: 1,
        anchorScope: 'session',
        anchorDelivery: 'reminder',
      });
      await registerStepTool(agent);

      await runMultiStepTurn(agent, 'Run two steps', 2);

      expect(agent.llmCalls).toHaveLength(2);
      expect(agent.llmCalls[0]!.systemPrompt).toBe(fullPrompt);
      expect(agent.llmCalls[1]!.systemPrompt).toBe(fullPrompt);
      expect(JSON.stringify(agent.llmCalls[1]!.tools)).toBe(JSON.stringify(agent.llmCalls[0]!.tools));
      const injections = anchorMessages(agent);
      expect(injections).toHaveLength(1);
      expect(textOf(injections[0]!)).toContain(ANCHOR_TEXT);
      expect(textOf(injections[0]!)).toContain('active for step 1 of this turn only (session opening)');
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it('re-delivers soft anchor per turn under turn scope for 3-step windows', async () => {
      const { agent, fullPrompt } = await createBoundAgent({
        overlay: 'cognition/overlay.md',
        anchor: 'cognition/anchor.md',
        anchorSteps: 3,
        anchorScope: 'turn',
        anchorDelivery: 'reminder',
      });
      await registerStepTool(agent);

      await runMultiStepTurn(agent, 'Turn 0 four steps', 4);
      await runMultiStepTurn(agent, 'Turn 1 two steps', 2);

      expect(agent.llmCalls).toHaveLength(6);
      const baselineTools = JSON.stringify(agent.llmCalls[0]!.tools);
      for (const call of agent.llmCalls) {
        expect(call.systemPrompt).toBe(fullPrompt);
        expect(JSON.stringify(call.tools)).toBe(baselineTools);
      }

      const injections = anchorMessages(agent);
      expect(injections).toHaveLength(3);
      expect(textOf(injections[0]!)).toContain(ANCHOR_TEXT);
      expect(textOf(injections[1]!)).toContain('Cognition anchor window ended');
      expect(textOf(injections[2]!)).toContain(ANCHOR_TEXT);
      expect(textOf(injections[2]!)).toContain('active for steps 1-3 of this turn');
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it('re-arms a one-step reminder each turn and preserves delivery on a restored binding', async () => {
      const { agent, profile, fullPrompt } = await createBoundAgent({
        anchor: 'cognition/anchor.md', anchorSteps: 1, anchorScope: 'turn', anchorDelivery: 'reminder',
      });
      await runMultiStepTurn(agent, 'first', 1);
      profile.applyBindingSnapshot(profile.data());
      await runMultiStepTurn(agent, 'second', 1);
      expect(agent.llmCalls.map(call => call.systemPrompt)).toEqual([fullPrompt, fullPrompt]);
      expect(anchorMessages(agent).map(textOf)).toEqual([expect.stringContaining(ANCHOR_TEXT), expect.stringContaining(ANCHOR_TEXT)]);
    });

    it('skips soft anchor injection when anchor file body is empty or whitespace-only', async () => {
      await writeFile(join(homeDir, 'cognition/empty.md'), '   \n\t\n');
      const { agent, fullPrompt } = await createBoundAgent({
        overlay: 'cognition/overlay.md',
        anchor: 'cognition/empty.md',
        anchorSteps: 2,
        anchorScope: 'turn',
        anchorDelivery: 'reminder',
      });

      await runMultiStepTurn(agent, 'Hello with empty anchor', 1);

      expect(agent.llmCalls).toHaveLength(1);
      expect(agent.llmCalls[0]!.systemPrompt).toBe(fullPrompt);
      expect(anchorMessages(agent)).toHaveLength(0);
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it('deduplicates step-1 retries, re-emits inside window after compaction, avoids stale expiry after compaction, and re-evaluates after undo', async () => {
      const { agent } = await createBoundAgent({
        overlay: 'cognition/overlay.md',
        anchor: 'cognition/anchor.md',
        anchorSteps: 3,
        anchorScope: 'turn',
        anchorDelivery: 'reminder',
      });
      const context = agent.get(IAgentContextMemoryService);

      agent.appendUserTurn('initial prompt');
      await runStepHead(agent, 0, 1);
      expect(anchorMessages(agent)).toHaveLength(1);

      await runStepHead(agent, 0, 1);
      expect(anchorMessages(agent)).toHaveLength(1);

      context.applyCompaction({
        summary: 'compacted summary',
        compactedCount: context.get().length,
        tokensBefore: 100,
      });
      expect(anchorMessages(agent)).toHaveLength(0);

      await runStepHead(agent, 0, 2);
      expect(anchorMessages(agent)).toHaveLength(1);
      expect(textOf(anchorMessages(agent)[0]!)).toContain('active for steps 2-3 of this turn');

      context.applyCompaction({
        summary: 'compacted again after window',
        compactedCount: context.get().length,
        tokensBefore: 100,
      });
      await runStepHead(agent, 0, 4);
      expect(anchorMessages(agent)).toHaveLength(0);

      agent.appendUserTurn('turn before undo');
      await runStepHead(agent, 1, 1);
      expect(anchorMessages(agent)).toHaveLength(1);
      await agent.undoHistory(1);
      expect(anchorMessages(agent)).toHaveLength(0);
      agent.appendUserTurn('turn after undo');
      await runStepHead(agent, 1, 1);
      expect(anchorMessages(agent)).toHaveLength(1);
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it('freezes soft anchor binding within a turn across mid-turn model switch and switches cleanly on the next turn', async () => {
      const { agent, profile } = await createBoundAgent(
        {
          overlay: 'cognition/overlay.md',
          anchor: 'cognition/anchor.md',
          anchorSteps: 3,
          anchorScope: 'turn',
          anchorDelivery: 'reminder',
        },
        {
          'plain-model': {
            provider: 'test-provider',
            model: 'plain-model',
            maxContextSize: 128_000,
          },
        },
      );

      agent.appendUserTurn('turn 0');
      await runStepHead(agent, 0, 1);
      expect(anchorMessages(agent)).toHaveLength(1);

      await profile.setModel('plain-model');
      await runStepHead(agent, 0, 2);
      expect(anchorMessages(agent)).toHaveLength(1);

      await runStepHead(agent, 1, 1);
      expect(anchorMessages(agent)).toHaveLength(2);
      expect(textOf(anchorMessages(agent)[1]!)).toContain('Cognition anchor window ended');

      await runStepHead(agent, 2, 1);
      expect(anchorMessages(agent)).toHaveLength(2);
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it('keeps recipe anchor on hard replace precedence over manual reminder delivery and projects anchorSteps/anchorScope in diagnostics', async () => {
      const selected = resolvedRecipeSchema.parse({
        revision: 'recipe-anchor-r1',
        branches: {
          main: {
            system: 'RECIPE MAIN PROMPT',
            anchor: { content: 'RECIPE HARD ANCHOR', steps: 2, scope: 'turn' },
            fields: {},
          },
          sub: { fields: {} },
          independent: { fields: {} },
        },
        dependencies: [],
        origins: [],
        model: {},
        model_origins: {},
      });
      const agent = createTestAgent(
        homeDirServices(homeDir),
        appServices((reg) =>
          reg.definePartialInstance(IRecipeService, {
            resolve: async () => selected,
            onDidChange: Event.None as Event<void>,
          }),
        ),
      );
      ctx = agent;
      const current = agent.kimiConfig.models?.[MOCK_MODEL];
      expect(current).toBeDefined();
      agent.kimiConfig = {
        ...agent.kimiConfig,
        models: {
          ...agent.kimiConfig.models,
          [MOCK_MODEL]: {
            ...current!,
            recipe: 'recipe-install',
            cognition: {
              anchor: 'cognition/anchor.md',
              anchorSteps: 2,
              anchorScope: 'turn',
              anchorDelivery: 'reminder',
            },
          },
        },
      };
      const profile = agent.get(IAgentProfileService);
      await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
      const requester = agent.get(IAgentLLMRequesterService);

      await runStepHead(agent, 0, 1);
      expect(anchorMessages(agent)).toHaveLength(0);

      const step1Prompt = await requestTurn(requester, agent, 0, 1);
      expect(step1Prompt).toContain('RECIPE HARD ANCHOR');
      expect(step1Prompt).not.toContain('RECIPE MAIN PROMPT');
      const diag1 = (await profile.getPromptDiagnostics()).request;
      expect(diag1?.anchor_applied).toBe(true);
      expect(diag1?.anchor_steps).toBe(2);
      expect(diag1?.anchor_scope).toBe('turn');

      const step2Prompt = await requestTurn(requester, agent, 0, 2);
      expect(step2Prompt).toContain('RECIPE HARD ANCHOR');
      const step3Prompt = await requestTurn(requester, agent, 0, 3);
      expect(step3Prompt).toContain('RECIPE MAIN PROMPT');
      expect(step3Prompt).not.toContain('RECIPE HARD ANCHOR');
      const diag3 = (await profile.getPromptDiagnostics()).request;
      expect(diag3?.anchor_applied).toBe(false);
      expect(diag3?.anchor_steps).toBe(2);
      expect(diag3?.anchor_scope).toBe('turn');
    }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

    it('does not activate soft anchor on operation requests or explicit systemPrompt requests', async () => {
      const { agent, requester, fullPrompt } = await createBoundAgent({
        overlay: 'cognition/overlay.md',
        anchor: 'cognition/anchor.md',
        anchorSteps: 2,
        anchorScope: 'turn',
        anchorDelivery: 'reminder',
      });

      agent.mockNextResponse({ type: 'text', text: 'compact' });
      await requester.request({
        messages: [createUserMessage('summarize')],
        source: { type: 'operation', turnId: 0, requestKind: 'full_compaction' },
      });
      expect(agent.llmCalls.at(-1)?.systemPrompt).toBe(fullPrompt);
      expect(anchorMessages(agent)).toHaveLength(0);

      agent.mockNextResponse({ type: 'text', text: 'explicit' });
      await requester.request({
        messages: [createUserMessage('hello')],
        systemPrompt: EXPLICIT_PROMPT,
        source: { type: 'turn', turnId: 0, step: 1 },
      });
      expect(agent.llmCalls.at(-1)?.systemPrompt).toBe(EXPLICIT_PROMPT);
      expect(anchorMessages(agent)).toHaveLength(0);
    });
  });
});
