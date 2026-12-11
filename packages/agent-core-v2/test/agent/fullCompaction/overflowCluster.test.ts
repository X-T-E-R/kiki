import { describe, expect, it, vi } from 'vitest';

import { APIContextOverflowError } from '#/kosong/contract/errors';
import type { ContentPart, Message } from '#/kosong/contract/message';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { IAgentFullCompactionService } from '#/index';
import { IAgentLoopService } from '#/agent/loop/loop';

import type { TestAgentOptions } from '../../harness';
import { permissionModeServices, testAgent } from '../../harness';

type GenerateFn = NonNullable<TestAgentOptions['generate']>;

const CATALOGUED_PROVIDER = {
  type: 'kimi',
  apiKey: 'test-key',
  baseUrl: 'https://api.example/v1',
  model: 'kimi-code',
} as const;

const CATALOGUED_MODEL_CAPABILITIES = {
  image_in: true,
  video_in: true,
  audio_in: false,
  thinking: true,
  tool_use: true,
  max_context_tokens: 256_000,
} as const;

const PARALLEL_WORKER_CONTENTION_TIMEOUT_MS = 30_000;

function textResult(text: string): Awaited<ReturnType<GenerateFn>> {
  return {
    id: 'mock-overflow-cluster',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      toolCalls: [],
    },
    usage: {
      inputOther: 1,
      output: 1,
      inputCacheRead: 0,
      inputCacheCreation: 0,
    },
    finishReason: 'completed',
    rawFinishReason: 'stop',
    traceId: null,
  };
}

function textMessage(role: 'user' | 'assistant', text: string): Message {
  return {
    role,
    content: [{ type: 'text', text }],
    toolCalls: [],
  };
}

function messageText(message: Message | undefined): string {
  return message?.content.map((part) => (part.type === 'text' ? part.text : '')).join('') ?? '';
}

function summaryMessage(text: string): ContextMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    toolCalls: [],
    origin: { kind: 'compaction_summary' },
  };
}

function batchAssistant(callCount: number): ContextMessage {
  return {
    role: 'assistant',
    content: [],
    toolCalls: Array.from({ length: callCount }, (_, i) => ({
      type: 'function' as const,
      id: `call_batch_${String(i)}`,
      name: 'Lookup',
      arguments: '{}',
    })),
  };
}

function batchResult(index: number, output: string): ContextMessage {
  return {
    role: 'tool',
    content: [{ type: 'text', text: output }],
    toolCalls: [],
    toolCallId: `call_batch_${String(index)}`,
  };
}

function compactionSummaryCount(ctx: ReturnType<typeof testAgent>): number {
  return ctx.context.get().filter((message) => message.origin?.kind === 'compaction_summary').length;
}

describe('overflow recovery bug cluster', () => {
  it('recovers a stacked-summary giant-batch context into exactly one summary without mutating canonical history', async () => {
    let callCount = 0;
    const inputs: string[][] = [];
    const generate: GenerateFn = async (_provider, _system, _tools, history, callbacks) => {
      callCount += 1;
      inputs.push(history.map(messageText));
      if (callCount <= 2) {
        throw new APIContextOverflowError(400, 'Context length exceeded', `req-cluster-${String(callCount)}`);
      }
      if (callCount === 3) {
        return textResult('Recovered cluster summary.');
      }
      await callbacks?.onMessagePart?.({ type: 'text', text: 'Recovered final answer.' });
      return textResult('Recovered final answer.');
    };
    const ctx = testAgent({ generate }, permissionModeServices('manual'));
    try {
      ctx.configure({
        provider: CATALOGUED_PROVIDER,
        modelCapabilities: CATALOGUED_MODEL_CAPABILITIES,
      });
      ctx.context.append({
        role: 'user',
        content: [
          { type: 'text', text: 'inspect this screenshot' },
          { type: 'image_url', imageUrl: { url: 'ms://image-1', id: 'image-1' } } as ContentPart,
        ],
        toolCalls: [],
        origin: { kind: 'user' },
      });
      ctx.context.append(textMessage('assistant', 'looking at it'));
      const bigSummaryBody = `legacy summary ${'s'.repeat(4_000)}`;
      ctx.context.append(summaryMessage(bigSummaryBody));
      ctx.context.append(summaryMessage(`stacked two ${'s'.repeat(4_000)}`));
      ctx.context.append(summaryMessage(`stacked three ${'s'.repeat(4_000)}`));
      ctx.context.append(batchAssistant(8));
      const giantOutputs: ContextMessage[] = [];
      for (let i = 0; i < 8; i++) {
        const result = batchResult(i, `batch output ${String(i)} ${'o'.repeat(40_000)}`);
        giantOutputs.push(result);
        ctx.context.append(result);
      }
      const canonicalBefore = ctx.context.get().map((message) => message);

      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'continue the work' }] });
      const events = await ctx.untilTurnEnd();

      expect(callCount).toBe(4);
      expect(inputs[1]?.some((text) => text.includes('characters omitted here during compaction input preparation'))).toBe(false);
      expect(inputs[2]?.some((text) => text.includes('characters omitted here during compaction input preparation'))).toBe(true);
      expect(compactionSummaryCount(ctx)).toBe(1);
      expect(ctx.context.get().some((message) => messageText(message).includes('inspect this screenshot'))).toBe(true);
      for (let i = 0; i < 8; i++) {
        const original = giantOutputs[i]!.content[0];
        expect(original).toMatchObject({ type: 'text', text: `batch output ${String(i)} ${'o'.repeat(40_000)}` });
      }
      expect(canonicalBefore.some((message) => messageText(message).includes('characters omitted here during compaction input preparation'))).toBe(false);
      expect(ctx.context.get().some((message) => messageText(message).includes('characters omitted here during compaction input preparation'))).toBe(false);
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'turn.ended',
          args: expect.objectContaining({ turnId: 0, reason: 'completed' }),
        }),
      );
      await ctx.expectResumeMatches();
    } finally {
      await ctx.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('collapses stacked prior summaries into one through the self-heal boundary', async () => {
    let callCount = 0;
    const generate: GenerateFn = async () => {
      callCount += 1;
      return textResult('Self-healed summary.');
    };
    const ctx = testAgent({ generate }, permissionModeServices('manual'));
    try {
      ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
      ctx.context.append(textMessage('user', 'ancient user'));
      ctx.context.append(textMessage('assistant', 'ancient assistant'));
      ctx.context.append(summaryMessage('first compacted summary'));
      ctx.context.append(summaryMessage('second compacted summary'));
      ctx.context.append(summaryMessage('third compacted summary'));
      ctx.context.append(textMessage('user', 'pending user input'));

      const service = ctx.get(IAgentFullCompactionService);
      expect(service.begin({ source: 'manual', strategy: 'summarize' })).toBe(true);
      const result = await service.compacting!.promise;

      expect(callCount).toBe(1);
      expect(result.compactedCount).toBe(5);
      expect(compactionSummaryCount(ctx)).toBe(1);
      await ctx.expectResumeMatches();
    } finally {
      await ctx.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('fails fast with context overflow when nothing compactable remains instead of looping compactions', async () => {
    let callCount = 0;
    const generate: GenerateFn = async () => {
      callCount += 1;
      throw new APIContextOverflowError(400, 'Context length exceeded', `req-uncompactable-${String(callCount)}`);
    };
    const ctx = testAgent({ generate }, permissionModeServices('manual'));
    try {
      ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
      ctx.context.append(summaryMessage(`single prior summary ${'s'.repeat(2_000)}`));

      await ctx.rpc.prompt({ input: [{ type: 'text', text: `giant pending ${'x'.repeat(8_000)}` }] });
      const events = await ctx.untilTurnEnd();

      expect(events.filter((event) => (event as { event?: string }).event === 'compaction.started')).toHaveLength(0);
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'error',
          args: expect.objectContaining({ code: 'context.overflow' }),
        }),
      );
    } finally {
      await ctx.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
});


describe('context window evidence ratchet', () => {
  it('does not lower the effective window for local preflight overflow errors', async () => {
    let callCount = 0;
    const generate: GenerateFn = async (_provider, _system, _tools, _history, callbacks) => {
      callCount += 1;
      if (callCount === 1) {
        throw new APIContextOverflowError(400, 'preflight reject', 'req-preflight', null, null, 'local_preflight');
      }
      if (callCount === 2) {
        return textResult('Preflight recovery summary.');
      }
      await callbacks?.onMessagePart?.({ type: 'text', text: 'Recovered after preflight.' });
      return textResult('Recovered after preflight.');
    };
    const ctx = testAgent({ generate }, permissionModeServices('manual'));
    try {
      ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
      ctx.appendExchange(1, 'old user one', 'old assistant one', 20);

      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'continue the work' }] });
      const events = await ctx.untilTurnEnd();

      const service = ctx.get(IAgentFullCompactionService);
      expect(events).toContainEqual(expect.objectContaining({ event: 'compaction.completed' }));
      expect(service.getAutoCompact().effectiveMaxContextTokens).toBe(CATALOGUED_MODEL_CAPABILITIES.max_context_tokens);
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'turn.ended',
          args: expect.objectContaining({ turnId: 0, reason: 'completed' }),
        }),
      );
      await ctx.expectResumeMatches();
    } finally {
      await ctx.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('floors the ratcheted window at a quarter of the nominal window for upstream overflow noise', async () => {
    let callCount = 0;
    const generate: GenerateFn = async (_provider, _system, _tools, _history, callbacks) => {
      callCount += 1;
      if (callCount === 1) {
        throw new APIContextOverflowError(400, 'Context length exceeded', 'req-floor');
      }
      if (callCount === 2) {
        return textResult('Floor recovery summary.');
      }
      await callbacks?.onMessagePart?.({ type: 'text', text: 'Recovered at the floor.' });
      return textResult('Recovered at the floor.');
    };
    const ctx = testAgent({ generate }, permissionModeServices('manual'));
    try {
      ctx.configure({
        provider: CATALOGUED_PROVIDER,
        modelCapabilities: { ...CATALOGUED_MODEL_CAPABILITIES, max_context_tokens: 20_000 },
        tools: ['EnterPlanMode'],
      });
      ctx.appendExchange(1, 'old user one', 'old assistant one', 20);

      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'tiny overflow' }] });
      const events = await ctx.untilTurnEnd();

      const service = ctx.get(IAgentFullCompactionService);
      expect(events).toContainEqual(expect.objectContaining({ event: 'compaction.completed' }));
      const effective = service.getAutoCompact().effectiveMaxContextTokens;
      expect(effective).toBeLessThan(20_000);
      expect(effective).toBeGreaterThanOrEqual(5_000);
      await ctx.expectResumeMatches();
    } finally {
      await ctx.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('recovers the ratcheted window upward after measured successes at larger sizes', async () => {
    let callCount = 0;
    const generate: GenerateFn = async (_provider, _system, _tools, _history, callbacks) => {
      callCount += 1;
      if (callCount === 1) {
        throw new APIContextOverflowError(400, 'Context length exceeded', 'req-recover');
      }
      const text = callCount === 2 ? 'Recovery summary.' : 'post recovery step';
      await callbacks?.onMessagePart?.({ type: 'text', text });
      return {
        ...textResult(text),
        usage: { inputOther: 1_000, output: 100, inputCacheRead: 0, inputCacheCreation: 0 },
      };
    };
    const ctx = testAgent({ generate }, permissionModeServices('manual'));
    try {
      ctx.configure({
        provider: CATALOGUED_PROVIDER,
        modelCapabilities: { ...CATALOGUED_MODEL_CAPABILITIES, max_context_tokens: 200_000 },
      });
      ctx.appendExchange(1, 'old user one', 'old assistant one', 20);

      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'trigger overflow' }] });
      await ctx.untilTurnEnd();

      const service = ctx.get(IAgentFullCompactionService);
      const ratcheted = service.getAutoCompact().effectiveMaxContextTokens;
      expect(ratcheted).toBeLessThan(200_000);
      expect(ratcheted).toBeLessThan(180_000);

      ctx.tokenCounting.measured(ctx.context.get(), [], {
        inputOther: 179_500,
        output: 500,
        inputCacheRead: 0,
        inputCacheCreation: 0,
      });
      await ctx.wire.flush();

      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'ordinary follow-up' }] });
      await ctx.untilTurnEnd();

      const recovered = service.getAutoCompact().effectiveMaxContextTokens;
      expect(recovered).toBeGreaterThanOrEqual(180_000);
      expect(recovered).toBeGreaterThan(ratcheted);
      expect(recovered).toBeLessThanOrEqual(200_000);
      await ctx.expectResumeMatches();
    } finally {
      await ctx.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
});

describe('pending manual compaction rearm', () => {
  it('runs a queued manual compaction after a transient quiescence acquisition failure', async () => {
    const generate: GenerateFn = async () => textResult('Manual summary.');
    const ctx = testAgent({ generate }, permissionModeServices('manual'));
    try {
      ctx.configure({ provider: CATALOGUED_PROVIDER, modelCapabilities: CATALOGUED_MODEL_CAPABILITIES });
      ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
      ctx.appendExchange(2, 'recent user two', 'recent assistant two', 20);

      const loop = ctx.get(IAgentLoopService);
      const original = loop.tryAcquireQuiescence.bind(loop);
      let refused = 0;
      const spy = vi.spyOn(loop, 'tryAcquireQuiescence').mockImplementation((options) => {
        if (refused < 2) {
          refused += 1;
          return undefined;
        }
        return original(options);
      });

      const service = ctx.get(IAgentFullCompactionService);
      expect(service.begin({ source: 'manual' })).toBe(true);
      expect(service.queuedManualCompaction).toBe(true);

      const completed = ctx.once('compaction.completed');
      await completed;
      await ctx.wire.flush();

      expect(service.queuedManualCompaction).toBe(false);
      expect(compactionSummaryCount(ctx)).toBe(1);
      expect(spy).toHaveBeenCalled();
      expect(ctx.newEvents().some((event) => (event as { event?: string }).event === 'compaction.cancelled')).toBe(false);
      await ctx.expectResumeMatches();
    } finally {
      await ctx.dispose();
    }
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);
});
