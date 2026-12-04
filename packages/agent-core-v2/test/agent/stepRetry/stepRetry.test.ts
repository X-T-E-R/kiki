import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { WebSocketServer } from 'ws';
import type { IAgentScopeHandle } from '#/_base/di/scope';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { mirrorAgentRun } from '#/session/subagent/mirrorAgentRun';
import { toErrorPayload } from '#/_base/errors/serialize';
import { ProtocolAdapterRegistry } from '#/kosong/provider/protocolAdapterRegistry';
import { IProtocolAdapterRegistry } from '#/kosong/protocol/protocol';

import { attachErrorDetails, toErrorDisplayMessage, unwrapErrorCause } from '#/errors';
import {
  APIConnectionError,
  APIProviderOverloadedError,
  APIProviderRateLimitError,
  APIStatusError,
  ChatProviderError,
  requestDeliveryProvenance,
} from '#/kosong/contract/errors';
import { AnthropicChatProvider } from '#/kosong/provider/bases/anthropic/anthropic';
import { GoogleGenAIChatProvider } from '#/kosong/provider/bases/google-genai/google-genai';
import { guardRequestDelivery } from '#/kosong/provider/bases/request-delivery';
import { OpenAIResponsesChatProvider, OpenAIResponsesStreamedMessage } from '#/kosong/provider/bases/openai/openai-responses';
import type { StreamedMessage } from '#/kosong/contract/provider';
import { emptyUsage } from '#/kosong/contract/usage';
import { IEventBus } from '#/app/event/eventBus';
import { MAX_RETRY_AFTER_MS, readRetryAfterMs, retryBackoffDelays } from '#/_base/utils/retry';
import { IAgentLoopService } from '#/agent/loop/loop';
import { ContinuationStepRequest, MessageStepRequest } from '#/agent/loop/stepRequest';
import { TurnStarted } from '#/agent/loop/turnEvents';
import { AgentStepRetryService, TurnStepRetrying } from '#/agent/stepRetry/stepRetryService';
import { IAgentStepRetryService } from '#/agent/stepRetry/stepRetry';
import { RETRY_SECTION, type RetryConfig } from '#/agent/stepRetry/configSection';
import { resolveRetryDelay, resolveRetryPolicy } from '#/agent/stepRetry/retryPolicy';
import { requestModelWithRetry } from '#/agent/stepRetry/modelRequestRetry';
import type { Model } from '#/kosong/model/catalog';
import { UNKNOWN_CAPABILITY } from '#/kosong/contract/capability';
import { ILogService } from '#/_base/log/log';
import { DisposableStore, toDisposable } from '#/_base/di/lifecycle';
import { createServices } from '#/_base/di/test';
import { IConfigService } from '#/app/config/config';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { runAgentTurn } from '#/session/subagent/runAgentTurn';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { IAgentExecutionService } from '#/agent/execution/execution';
import { IAgentTaskService } from '#/agent/task/task';
import { SubagentTask } from '#/agent/tools/agent/subagent-task';
import type { LoopErrorContext, LoopErrorHandler } from '#/agent/loop/loop';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { registerLogServices } from '../../_base/log/stubs';
import { registerStateServices } from '../../state/stubs';
import { StubConfigService } from '../../kosong/stubs';
import { stubLoopWithHooks } from '../loop/stubs';

import {
  appService,
  createTestAgent,
  llmGenerateServices,
  permissionModeServices,
  type TestAgentContext,
  type TestAgentOptions,
  type TestAgentServiceOverride,
} from '../../harness';

const PARALLEL_WORKER_CONTENTION_TIMEOUT_MS = 30_000;

const realSetTimeout = globalThis.setTimeout;

type RetryTestAgentInput = TestAgentOptions | TestAgentServiceOverride;

function createRetryTestAgent(...inputs: readonly RetryTestAgentInput[]): TestAgentContext {
  return createTestAgent(...inputs, permissionModeServices('manual'));
}

describe('stepRetry plugin', () => {
  let ctx: TestAgentContext;

  afterEach(async () => {
    vi.useRealTimers();
    try {
      await ctx.expectResumeMatches();
    } finally {
      await ctx.dispose();
      vi.unstubAllEnvs();
    }
  });

  function rpcEvents(name: string) {
    return ctx.allEvents.filter((event) => event.type === '[rpc]' && event.event === name);
  }

  function wireLoopEvents(eventType: string): Array<Record<string, unknown>> {
    return ctx.allEvents
      .filter(
        (entry) =>
          entry.type === '[wire]' &&
          entry.event === 'context.append_loop_event' &&
          (entry.args as { event?: { type?: string } }).event?.type === eventType,
      )
      .map((entry) => (entry.args as { event: Record<string, unknown> }).event);
  }

  async function runTurn(turnId: number, signal?: AbortSignal) {
    void ctx.dispatcher.dispatch(new TurnStarted({ turnId, origin: { kind: 'user' } }));
    const loop = ctx.get(IAgentLoopService);
    loop.enqueue(new ContinuationStepRequest());
    const resultPromise = loop.run({ turnId, signal });
    let settled = false;
    void resultPromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    const maxTimerRounds = 100;
    for (let i = 0; i < maxTimerRounds; i += 1) {
      if (settled) break;
      await vi.runOnlyPendingTimersAsync();
      if (!settled) {
        await new Promise((resolve) => realSetTimeout(resolve, 1));
      }
    }
    if (!settled) {
      throw new Error(
        `stepRetry turn ${turnId} did not settle after ${maxTimerRounds} fake-timer rounds (pending timers: ${vi.getTimerCount()})`,
      );
    }
    return resultPromise;
  }

  it('retries a body-less 520 and resumes the same step number', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        if (calls === 1) throw new APIStatusError(520, '520 status code (no body)');
        return {
          id: 'retry-response',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'recovered' }],
            toolCalls: [],
          },
          usage: emptyUsage(),
          finishReason: 'completed',
          rawFinishReason: 'stop',
        };
      }),
    );

    const result = await runTurn(1);

    expect(result).toEqual({ type: 'completed', steps: 2, truncated: false });
    expect(calls).toBe(2);
    expect(rpcEvents('turn.step.retrying')).toEqual([
      expect.objectContaining({
        args: expect.objectContaining({
          turnId: 1,
          step: 1,
          failedAttempt: 1,
          nextAttempt: 2,
          maxAttempts: 5,
          delayMs: expect.any(Number),
          errorName: 'APIStatusError',
          errorMessage: '520 status code (no body)',
          statusCode: 520,
        }),
      }),
    ]);
    const retryArgs = rpcEvents('turn.step.retrying')[0]?.args as { delayMs: number };
    expect(retryArgs.delayMs).toBeGreaterThanOrEqual(2_000);
    expect(retryArgs.delayMs).toBeLessThanOrEqual(2_500);
    expect(
      rpcEvents('turn.step.started').map((event) => (event.args as { step: number }).step),
    ).toEqual([1, 2]);
    expect(rpcEvents('turn.step.interrupted')).toEqual([]);
    expect(ctx.contextData().history).toEqual([
      expect.objectContaining({
        role: 'assistant',
        content: [{ type: 'text', text: 'recovered' }],
      }),
    ]);
  });

  it('pairs every retried step.begin with a step.end in the wire', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        if (calls === 1) throw new APIStatusError(503, 'temporary');
        return {
          id: 'retry-response',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'recovered' }],
            toolCalls: [],
          },
          usage: emptyUsage(),
          finishReason: 'completed',
          rawFinishReason: 'stop',
        };
      }),
    );

    const result = await runTurn(1);

    expect(result).toEqual({ type: 'completed', steps: 2, truncated: false });
    const begins = wireLoopEvents('step.begin');
    const ends = wireLoopEvents('step.end');
    expect(begins).toHaveLength(2);
    expect(ends.map((event) => event['finishReason'])).toEqual(['error', 'end_turn']);
    expect(ends.map((event) => event['uuid'])).toEqual(begins.map((event) => event['uuid']));
  });

  it('surfaces a classified 520 after the default attempt budget is exhausted', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        throw new APIStatusError(520, '520 status code (no body)');
      }),
    );

    const result = await runTurn(1);

    expect(result.type).toBe('failed');
    if (result.type !== 'failed') throw new Error('Expected the turn to fail');
    expect(result.error).toBeInstanceOf(APIStatusError);
    expect(result.error).toMatchObject({
      name: 'APIStatusError',
      code: 'provider.api_error',
      statusCode: 520,
      message: '520 status code (no body)',
    });
    expect(calls).toBe(5);
    expect(rpcEvents('turn.step.retrying')).toHaveLength(4);
    expect(rpcEvents('turn.step.interrupted')).toEqual([
      expect.objectContaining({
        args: expect.objectContaining({
          reason: 'error',
          step: 5,
          message: '[provider.api_error] 520 status code (no body)',
        }),
      }),
    ]);
  });

  it('honors the provider retry-after delay before retrying', async () => {
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        if (calls === 1) throw new APIProviderRateLimitError('slow down', null, 1);
        return {
          id: 'retry-after-response',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'recovered' }],
            toolCalls: [],
          },
          usage: emptyUsage(),
          finishReason: 'completed',
          rawFinishReason: 'stop',
        };
      }),
    );

    void ctx.dispatcher.dispatch(new TurnStarted({ turnId: 1, origin: { kind: 'user' } }));
    const loop = ctx.get(IAgentLoopService);
    loop.enqueue(new ContinuationStepRequest());
    const result = await loop.run({ turnId: 1 });

    expect(result.type).toBe('completed');
    expect(rpcEvents('turn.step.retrying')).toEqual([
      expect.objectContaining({
        args: expect.objectContaining({ delayMs: 1 }),
      }),
    ]);
  });

  it.each([1_000, null])('keeps five server-draining attempts spread over at least 30 seconds with Retry-After=%s', async retryAfterMs => {
    vi.useFakeTimers();
    const attemptedAt: number[] = [];
    ctx = createRetryTestAgent(llmGenerateServices(async () => {
      attemptedAt.push(Date.now());
      throw new APIStatusError(503, '{"error":"server_draining"}', null, retryAfterMs);
    }));

    expect((await runTurn(1)).type).toBe('failed');
    expect(attemptedAt).toHaveLength(5);
    const delays = rpcEvents('turn.step.retrying').map(event => (event.args as { delayMs: number }).delayMs);
    expect(delays).toHaveLength(4);
    for (const [index, delay] of delays.entries()) {
      expect(delay).toBeGreaterThanOrEqual(2_000 * 2 ** index);
      expect(delay).toBeLessThanOrEqual(2_500 * 2 ** index);
      expect(attemptedAt[index + 1]! - attemptedAt[index]!).toBeGreaterThanOrEqual(Math.floor(delay));
    }
    expect(attemptedAt[4]! - attemptedAt[0]!).toBeGreaterThanOrEqual(30_000);
  });

  it('clamps an excessive relay retry-after to the 60s cap', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        if (calls === 1) throw new APIProviderOverloadedError(503, 'relay overloaded', null, 120_000);
        return {
          id: 'clamped-retry-after-response',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'recovered' }],
            toolCalls: [],
          },
          usage: emptyUsage(),
          finishReason: 'completed',
          rawFinishReason: 'stop',
        };
      }),
    );

    const result = await runTurn(1);

    expect(result.type).toBe('completed');
    expect(rpcEvents('turn.step.retrying')).toEqual([
      expect.objectContaining({
        args: expect.objectContaining({ delayMs: MAX_RETRY_AFTER_MS }),
      }),
    ]);
  });

  it('fails fast with zero retries on 429 Retry-After 44083s under default config and outputs readable duration', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        throw new APIProviderRateLimitError('429 weekly usage quota exhausted', 'req-429', 44_083_000, 'trace-429');
      }),
    );

    const result = await runTurn(1);

    expect(result.type).toBe('failed');
    if (result.type !== 'failed') throw new Error('Expected fail-fast failure');
    expect(calls).toBe(1);
    expect(rpcEvents('turn.step.retrying')).toEqual([]);
    const display = toErrorDisplayMessage(result.error);
    expect(display).toContain('12h 14m 43s (44083s)');
    expect(display).toContain('exceeds max_retry_after_ms');
    expect(display).toContain('failing fast');
    expect(display).toContain('429 weekly usage quota exhausted');
  });

  it('fails fast on 429 Retry-After 44083s even when a matching policy sets retry=true, backoff=15000, max_attempts=20', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        throw new APIProviderRateLimitError('429 weekly usage quota exhausted', null, 44_083_000);
      }),
      {
        initialConfig: {
          retry: {
            policies: [{
              match: '^provider\\.rate_limit$',
              retry: true,
              backoff: 15_000,
              maxAttempts: 20,
            }],
          },
        },
      },
    );

    const result = await runTurn(1);

    expect(result.type).toBe('failed');
    expect(calls).toBe(1);
    expect(rpcEvents('turn.step.retrying')).toEqual([]);
  });

  it('retries 429 Retry-After 90s when max_retry_after_ms is explicitly raised to 120000', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        if (calls === 1) throw new APIProviderRateLimitError('temporary rate limit', null, 90_000);
        return {
          id: 'raised-cap-recovered',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'recovered' }],
            toolCalls: [],
          },
          usage: emptyUsage(),
          finishReason: 'completed',
          rawFinishReason: 'stop',
        };
      }),
      {
        initialConfig: {
          retry: {
            maxRetryAfterMs: 120_000,
          },
        },
      },
    );

    const result = await runTurn(1);

    expect(result.type).toBe('completed');
    expect(calls).toBe(2);
    expect(rpcEvents('turn.step.retrying')).toEqual([
      expect.objectContaining({
        args: expect.objectContaining({ delayMs: 90_000 }),
      }),
    ]);
  });

  it('fails fast on 429 Retry-After 44083s even under KIKI_INFINITE_RETRY and uncommitted stream overload', async () => {
    vi.useFakeTimers();
    vi.stubEnv('KIKI_INFINITE_RETRY', '1');
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        throw attachErrorDetails(
          new APIProviderRateLimitError('429 stream overload', null, 44_083_000),
          { errorSource: 'provider_event' },
        );
      }),
    );

    const result = await runTurn(1);

    expect(result.type).toBe('failed');
    if (result.type !== 'failed') throw new Error('Expected fail-fast failure');
    expect(calls).toBe(1);
    expect(rpcEvents('turn.step.retrying')).toEqual([]);
    expect(toErrorDisplayMessage(result.error)).toContain('12h 14m 43s (44083s)');
  });

  it('does not retry a non-retryable error', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        throw new APIStatusError(401, 'unauthorized');
      }),
    );

    const result = await runTurn(1);

    expect(result.type).toBe('failed');
    expect(calls).toBe(1);
    expect(rpcEvents('turn.step.retrying')).toEqual([]);
  });

  it('cancels the turn when aborted during the backoff wait', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        throw new APIConnectionError('terminated');
      }),
    );
    ctx.get(IEventBus).subscribe(TurnStepRetrying, () => {
      controller.abort(new Error('stop'));
    });

    const result = await runTurn(1, controller.signal);

    expect(result.type).toBe('cancelled');
  });

  it('honors loop_control.max_attempts_per_step', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(llmGenerateServices(async () => {
      calls += 1;
      throw new APIConnectionError('terminated');
    }), {
      initialConfig: { loopControl: { maxAttemptsPerStep: 1 } },
    });

    const result = await runTurn(1);

    expect(result.type).toBe('failed');
    expect(calls).toBe(1);
    expect(rpcEvents('turn.step.retrying')).toEqual([]);
  });

  it('starts a fresh attempt budget on the next turn', async () => {
    vi.useFakeTimers();
    let calls = 0;
    let failing = true;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        if (failing) {
          calls += 1;
          throw new APIConnectionError('terminated');
        }
        return {
          id: 'ok-response',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'ok' }],
            toolCalls: [],
          },
          usage: emptyUsage(),
          finishReason: 'completed',
          rawFinishReason: 'stop',
        };
      }),
    );

    const first = await runTurn(1);
    expect(first.type).toBe('failed');
    expect(calls).toBe(5);

    failing = false;
    const second = await runTurn(2);
    expect(second).toEqual({ type: 'completed', steps: 1, truncated: false });
  });

  it('retries any request error inside the request when KIKI_INFINITE_RETRY is set', async () => {
    vi.useFakeTimers();
    vi.stubEnv('KIKI_INFINITE_RETRY', '1');
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        if (calls === 1) throw new APIStatusError(400, 'endpoint broken');
        if (calls === 2) throw new APIStatusError(404, 'model not found');
        if (calls === 3) throw new APIStatusError(429, 'slow down');
        return {
          id: 'infinite-retry-response',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'recovered' }],
            toolCalls: [],
          },
          usage: emptyUsage(),
          finishReason: 'completed',
          rawFinishReason: 'stop',
        };
      }),
    );

    const result = await runTurn(1);

    expect(result).toEqual({ type: 'completed', steps: 1, truncated: false });
    expect(calls).toBe(4);
    expect(rpcEvents('turn.step.retrying')).toEqual([]);
    expect(rpcEvents('turn.step.interrupted')).toEqual([]);
  });

  it('keeps retrying past the per-step attempt budget when KIKI_INFINITE_RETRY is set', async () => {
    vi.useFakeTimers();
    vi.stubEnv('KIKI_INFINITE_RETRY', '1');
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        if (calls <= 12) throw new APIStatusError(429, 'slow down');
        return {
          id: 'infinite-retry-response',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'recovered' }],
            toolCalls: [],
          },
          usage: emptyUsage(),
          finishReason: 'completed',
          rawFinishReason: 'stop',
        };
      }),
    );

    const result = await runTurn(1);

    expect(result).toEqual({ type: 'completed', steps: 1, truncated: false });
    expect(calls).toBe(13);
    expect(rpcEvents('turn.step.retrying')).toEqual([]);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('cancels the turn when aborted during an infinite retry backoff', async () => {
    vi.useFakeTimers();
    vi.stubEnv('KIKI_INFINITE_RETRY', '1');
    const controller = new AbortController();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        setTimeout(() => {
          controller.abort(new Error('stop'));
        }, 100);
        throw new APIStatusError(400, 'endpoint broken');
      }),
    );

    const result = await runTurn(1, controller.signal);

    expect(result.type).toBe('cancelled');
    expect(calls).toBe(1);
  });

  it('keeps the default attempt budget when no retry policy matches the error', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        throw new APIConnectionError('terminated');
      }),
      { initialConfig: { retry: { policies: [{ match: 'SomeOtherError' }] } } },
    );

    const result = await runTurn(1);

    expect(result.type).toBe('failed');
    expect(calls).toBe(5);
    expect(rpcEvents('turn.step.retrying')).toHaveLength(4);
    expect(rpcEvents('turn.step.retrying')[0]).toEqual(
      expect.objectContaining({
        args: expect.objectContaining({ failedAttempt: 1, maxAttempts: 5 }),
      }),
    );
  });

  it('applies a matched policy attempt budget and flat backoff', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        if (calls === 1) throw new APIConnectionError('terminated');
        return {
          id: 'policy-retry-response',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'recovered' }],
            toolCalls: [],
          },
          usage: emptyUsage(),
          finishReason: 'completed',
          rawFinishReason: 'stop',
        };
      }),
      {
        initialConfig: {
          retry: {
            policies: [{ match: 'APIConnectionError', maxAttempts: 2, backoff: 1_234 }],
          },
        },
      },
    );

    const result = await runTurn(1);

    expect(result).toEqual({ type: 'completed', steps: 1, truncated: false });
    expect(calls).toBe(2);
    expect(wireLoopEvents('step.begin')).toHaveLength(1);
    expect(rpcEvents('turn.step.retrying')).toEqual([
      expect.objectContaining({
        args: expect.objectContaining({
          failedAttempt: 1,
          nextAttempt: 2,
          maxAttempts: 2,
          delayMs: 1_234,
          errorName: 'APIConnectionError',
        }),
      }),
    ]);
  });

  it('applies a policy only when both model and provider selectors match the bound request', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        throw new APIProviderRateLimitError('slow down');
      }),
      {
        initialConfig: {
          retry: {
            policies: [{
              match: '^provider\\.rate_limit$',
              models: ['mock-model'],
              providers: ['test-provider'],
              maxAttempts: 2,
              backoff: 0,
            }],
          },
        },
      },
    );

    const result = await runTurn(1);

    expect(result.type).toBe('failed');
    expect(calls).toBe(2);
    expect(rpcEvents('turn.step.retrying')).toEqual([
      expect.objectContaining({ args: expect.objectContaining({ maxAttempts: 2, delayMs: 0 }) }),
    ]);
  });

  it('skips selector-mismatched policies without changing the default retry budget', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        throw new APIProviderRateLimitError('slow down');
      }),
      {
        initialConfig: {
          retry: {
            policies: [{
              match: '^provider\\.rate_limit$',
              models: ['other-model'],
              providers: ['other-provider'],
              maxAttempts: 1,
              backoff: 0,
            }],
          },
        },
      },
    );

    const result = await runTurn(1);

    expect(result.type).toBe('failed');
    expect(calls).toBe(5);
    expect(rpcEvents('turn.step.retrying')).toHaveLength(4);
    expect(rpcEvents('turn.step.retrying')[0]).toEqual(
      expect.objectContaining({ args: expect.objectContaining({ maxAttempts: 5 }) }),
    );
  });

  it('keeps first-match order among policies whose selectors match', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        throw new APIProviderRateLimitError('slow down');
      }),
      {
        initialConfig: {
          retry: {
            policies: [
              { match: '^provider\\.rate_limit$', models: ['other-model'], maxAttempts: 1 },
              { match: '^provider\\.rate_limit$', providers: ['test-provider'], maxAttempts: 3, backoff: 0 },
              { match: '^provider\\.rate_limit$', maxAttempts: 4 },
            ],
          },
        },
      },
    );

    const result = await runTurn(1);

    expect(result.type).toBe('failed');
    expect(calls).toBe(3);
    expect(rpcEvents('turn.step.retrying')).toHaveLength(2);
    expect(rpcEvents('turn.step.retrying')[0]).toEqual(
      expect.objectContaining({ args: expect.objectContaining({ maxAttempts: 3, delayMs: 0 }) }),
    );
  });

  it.each([
    ['HTTP 400', () => new APIStatusError(400, 'invalid request')],
    ['unknown delivery', () => Object.assign(new Error('delivery outcome unknown'), { name: 'UnknownDeliveryError' })],
    ['partial output', () => Object.assign(new Error('partial output retained'), { name: 'PartialOutputError' })],
    ['already executed', () => Object.assign(new Error('request already executed'), { name: 'AlreadyExecutedError' })],
  ])('does not let retry = true force a non-retryable %s failure', async (_case, makeError) => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        throw makeError();
      }),
      {
        initialConfig: {
          retry: {
            policies: [{
              match: '.*',
              models: ['mock-model'],
              providers: ['test-provider'],
              maxAttempts: 10,
              retry: true,
            }],
          },
        },
      },
    );

    const result = await runTurn(1);

    expect(result.type).toBe('failed');
    expect(calls).toBe(1);
    expect(rpcEvents('turn.step.retrying')).toEqual([]);
  });

  it.each([
    { mode: 400, expectedStatus: 400, attempts: 1 },
    { mode: 401, expectedStatus: 401, attempts: 1 },
    { mode: 403, expectedStatus: 403, attempts: 1 },
    { mode: 404, expectedStatus: 404, attempts: 1 },
    { mode: 422, expectedStatus: 422, attempts: 1 },
    { mode: 'invalid_encrypted_content', expectedStatus: 400, attempts: 1 },
    { mode: 'invalid_request_error', expectedStatus: 400, attempts: 1 },
    { mode: 429, expectedStatus: 429, attempts: 3 },
    { mode: 503, expectedStatus: 503, attempts: 3 },
    { mode: 'network', expectedStatus: undefined, attempts: 3 },
  ])('applies the configured retry boundary to SDK Responses failure $mode', async ({ mode, expectedStatus, attempts }) => {
    let calls = 0;
    const server = createServer((request, response) => {
      calls += 1;
      if (mode === 'network') {
        request.socket.destroy();
      } else if (typeof mode === 'number') {
        response.writeHead(mode, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Fixture request rejected' } }));
      } else {
        const error = mode === 'invalid_encrypted_content'
          ? { code: mode, message: 'Fixture request rejected' }
          : { code: 'invalid_parameter', type: mode, message: 'Fixture request rejected' };
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(`event: error
data: ${JSON.stringify({ error })}

`);
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('Missing fixture address');
      const provider = new OpenAIResponsesChatProvider({
        model: 'fixture', apiKey: 'YOUR_API_KEY', baseUrl: `http://127.0.0.1:${address.port}/v1`,
      });
      class FixtureRegistry extends ProtocolAdapterRegistry {
        override createChatProvider() { return provider; }
      }
      ctx = createRetryTestAgent(appService(IProtocolAdapterRegistry, new FixtureRegistry()), {
        initialConfig: {
          retry: { policies: [{ match: '.*', retry: true, maxAttempts: 3, backoff: 0 }] },
          responses_web_socket: { targets: [] },
        },
      });
      void ctx.dispatcher.dispatch(new TurnStarted({ turnId: 1, origin: { kind: 'user' } }));
      const loop = ctx.get(IAgentLoopService);
      loop.enqueue(new ContinuationStepRequest());
      const result = await loop.run({ turnId: 1 });

      expect(result.type).toBe('failed');
      if (result.type !== 'failed') throw new Error('Expected the turn to fail');
      if (expectedStatus === undefined) expect(result.error).toBeInstanceOf(APIConnectionError);
      else expect(result.error).toMatchObject({ statusCode: expectedStatus });
      expect(calls).toBe(attempts);
      expect(rpcEvents('turn.step.retrying')).toHaveLength(attempts - 1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('honors the retry section attempt budget when no policy matches', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        throw new APIConnectionError('terminated');
      }),
      { initialConfig: { retry: { maxAttempts: 3 } } },
    );

    const result = await runTurn(1);

    expect(result.type).toBe('failed');
    expect(calls).toBe(3);
    expect(rpcEvents('turn.step.retrying')).toHaveLength(2);
    expect(rpcEvents('turn.step.retrying')[1]).toEqual(
      expect.objectContaining({
        args: expect.objectContaining({ failedAttempt: 2, maxAttempts: 3 }),
      }),
    );
  });

  it('lets a matched policy override the retry section attempt budget', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        throw new APIConnectionError('terminated');
      }),
      {
        initialConfig: {
          retry: {
            maxAttempts: 4,
            policies: [{ match: 'APIConnectionError', maxAttempts: 2, backoff: 10 }],
          },
        },
      },
    );

    const result = await runTurn(1);

    expect(result.type).toBe('failed');
    expect(calls).toBe(2);
    expect(rpcEvents('turn.step.retrying')).toEqual([
      expect.objectContaining({ args: expect.objectContaining({ maxAttempts: 2, delayMs: 10 }) }),
    ]);
  });

  it('does not retry when a policy matches the error code with retry = false', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        throw new APIStatusError(429, 'slow down');
      }),
      { initialConfig: { retry: { policies: [{ match: 'provider\\.rate_limit', retry: false }] } } },
    );

    const result = await runTurn(1);

    expect(result.type).toBe('failed');
    expect(calls).toBe(1);
    expect(rpcEvents('turn.step.retrying')).toEqual([]);
  }, PARALLEL_WORKER_CONTENTION_TIMEOUT_MS);

  it('does not retry when a policy matches the error name with retry = false', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        throw new APIConnectionError('terminated');
      }),
      { initialConfig: { retry: { policies: [{ match: 'APIConnectionError', retry: false }] } } },
    );

    const result = await runTurn(1);

    expect(result.type).toBe('failed');
    expect(calls).toBe(1);
    expect(rpcEvents('turn.step.retrying')).toEqual([]);
  });

  it('keeps the provider retry-after delay ahead of a policy backoff', async () => {
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        if (calls === 1) throw new APIProviderRateLimitError('slow down', null, 1);
        return {
          id: 'policy-retry-after-response',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'recovered' }],
            toolCalls: [],
          },
          usage: emptyUsage(),
          finishReason: 'completed',
          rawFinishReason: 'stop',
        };
      }),
      {
        initialConfig: {
          retry: {
            policies: [{ match: 'provider\\.rate_limit', maxAttempts: 2, backoff: 250 }],
          },
        },
      },
    );

    void ctx.dispatcher.dispatch(new TurnStarted({ turnId: 1, origin: { kind: 'user' } }));
    const loop = ctx.get(IAgentLoopService);
    loop.enqueue(new ContinuationStepRequest());
    const result = await loop.run({ turnId: 1 });

    expect(result.type).toBe('completed');
    expect(rpcEvents('turn.step.retrying')).toEqual([
      expect.objectContaining({
        args: expect.objectContaining({ maxAttempts: 2, delayMs: 1 }),
      }),
    ]);
  });

  it('skips a policy whose match is not a valid regular expression', async () => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        if (calls === 1) throw new APIConnectionError('terminated');
        return {
          id: 'invalid-pattern-response',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'recovered' }],
            toolCalls: [],
          },
          usage: emptyUsage(),
          finishReason: 'completed',
          rawFinishReason: 'stop',
        };
      }),
      {
        initialConfig: {
          retry: {
            policies: [
              { match: '(', retry: false },
              { match: 'APIConnectionError', maxAttempts: 2 },
            ],
          },
        },
      },
    );

    const result = await runTurn(1);

    expect(result).toEqual({ type: 'completed', steps: 1, truncated: false });
    expect(calls).toBe(2);
    expect(rpcEvents('turn.step.retrying')).toEqual([
      expect.objectContaining({ args: expect.objectContaining({ maxAttempts: 2 }) }),
    ]);
  });

  it('bounds retries for an unknown connection drop with no observed output', async () => {
    vi.useFakeTimers();
    const failure = await caughtDelivery(deliveryStream(new APIConnectionError('terminated')));
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        throw failure;
      }),
      { initialConfig: { retry: { policies: [{ match: 'APIConnectionError', maxAttempts: 2 }] } } },
    );

    const result = await runTurn(1);

    expect(result.type).toBe('failed');
    if (result.type !== 'failed') throw new Error('Expected the turn to fail');
    expect(calls).toBe(2);
    expect(rpcEvents('turn.step.retrying')).toHaveLength(1);
    expect(requestDeliveryProvenance(result.error)).toBe('unknown');
    expect(requestDeliveryProvenance(unwrapErrorCause(result.error))).toBe('unknown');
    expect(unwrapErrorCause(result.error)).toMatchObject({ name: 'APIConnectionError', message: 'terminated' });
  });

  it('recovers an unobserved WebSocket 1012 through the bounded turn policy', async () => {
    vi.useFakeTimers();
    const connection = attachErrorDetails(new APIConnectionError('Responses WebSocket closed before a terminal response event.'), {
      nativeCode: 'responses_websocket_closed_before_terminal', websocketCloseCode: 1012, retry: true,
    });
    const failure = await caughtDelivery(deliveryStream(connection));
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        if (calls === 1) throw failure;
        return { id: 'recovered', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], toolCalls: [] }, usage: emptyUsage(), finishReason: 'completed', rawFinishReason: 'stop' };
      }),
      { initialConfig: { retry: { policies: [{ match: 'APIConnectionError', maxAttempts: 2, backoff: 1 }] } } },
    );

    const result = await runTurn(1);
    expect(result).toEqual({ type: 'completed', steps: 1, truncated: false });
    expect(calls).toBe(2);
    expect(rpcEvents('turn.step.retrying')).toEqual([
      expect.objectContaining({ args: expect.objectContaining({ delayMs: 1, maxAttempts: 2, errorName: 'APIConnectionError' }) }),
    ]);
  });

  it('retracts interrupted text and tool deltas before executing the completed tool exactly once', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const action = vi.fn(async () => ({ output: 'saved once' }));
    ctx = createRetryTestAgent(llmGenerateServices(async (_provider, _system, _tools, _history, callbacks) => {
      calls++;
      if (calls === 1) {
        await callbacks?.onMessagePart?.({ type: 'text', text: 'discarded answer' });
        await callbacks?.onMessagePart?.({ type: 'function', id: 'save-work', name: 'SaveWork', arguments: '{}' });
        throw new APIConnectionError('websocket closed before terminal event (code 1012)');
      }
      if (calls === 2) return { id: 'complete-tool', message: { role: 'assistant', content: [],
        toolCalls: [{ type: 'function', id: 'save-work', name: 'SaveWork', arguments: '{}' }] },
        usage: emptyUsage(), finishReason: 'tool_calls', rawFinishReason: 'tool_calls' };
      return { id: 'complete-text', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], toolCalls: [] },
        usage: emptyUsage(), finishReason: 'completed', rawFinishReason: 'stop' };
    }), { initialConfig: { retry: { policies: [{ match: 'APIConnectionError', backoff: 1 }] } } });
    ctx.get(IAgentPermissionModeService).setMode('yolo', 'ambient');
    ctx.get(IAgentToolRegistryService).register({ name: 'SaveWork', foregroundPolicy: 'instant', description: 'Save fixture work.', parameters: { type: 'object' },
      resolveExecution: () => ({ approvalRule: 'SaveWork', execute: action }) });
    ctx.get(IAgentProfileService).update({ activeToolNames: ['SaveWork'] });
    expect((await runTurn(1)).type).toBe('completed');
    expect(calls).toBe(3);
    expect(action).toHaveBeenCalledTimes(1);
    expect(rpcEvents('response.attempt.discarded')).toEqual([expect.objectContaining({ args: expect.objectContaining({
      partIds: [expect.any(String)], toolCallIds: ['save-work'],
    }) })]);
    expect(JSON.stringify(ctx.contextData().history)).not.toContain('discarded answer');
    expect(wireLoopEvents('tool.call')).toHaveLength(1);
    expect(wireLoopEvents('tool.call')[0]).toMatchObject({ toolCallId: 'save-work' });
  });

  it('settles exhausted interrupted child work as failed and resumes the same execution', async () => {
    let interrupted = true;
    let calls = 0;
    ctx = createRetryTestAgent(llmGenerateServices(async (_provider, _system, _tools, _history, callbacks) => {
      calls++;
      if (interrupted) {
        await callbacks?.onMessagePart?.({ type: 'text', text: 'uncommitted answer' });
        throw new APIConnectionError('websocket closed before terminal event (code 1012)');
      }
      return { id: 'resumed', message: { role: 'assistant', content: [{ type: 'text', text: 'resumed result' }], toolCalls: [] },
        usage: emptyUsage(), finishReason: 'completed', rawFinishReason: 'stop' };
    }), { initialConfig: { retry: { policies: [{ match: 'APIConnectionError', backoff: 1 }] } } });
    const tasks = ctx.get(IAgentTaskService);
    const executor = ctx.get(IAgentExecutionService);
    const controller = new AbortController();
    const run = await executor.run({ kind: 'prompt', prompt: 'Continue existing work.' }, { signal: controller.signal });
    const taskId = tasks.registerTask(new SubagentTask({ agentId: 'existing-child', profileName: 'example-worker',
      completion: run.completion.then(result => ({ result: result.summary })) }, 'Interrupted work', controller));
    await tasks.suppressTerminalNotification(taskId);
    const outcome = run.completion.catch((error: unknown) => error);
    expect(await outcome).toMatchObject({ code: 'provider.connection_error' });
    expect(await tasks.wait(taskId)).toMatchObject({ status: 'failed', stopReason: expect.stringContaining('1012') });
    expect(calls).toBe(5);
    expect(ctx.get(IAgentLoopService).status()).toMatchObject({ state: 'idle', finalizing: false });
    expect(executor.status().state).toBe('idle');
    expect(rpcEvents('turn.step.retrying')).toHaveLength(4);
    expect(ctx.contextData().history.filter((message) => message.partial === true)).toEqual([
      expect.objectContaining({ role: 'assistant', content: [{ type: 'text', text: 'uncommitted answer' }] }),
    ]);
    interrupted = false;
    const resumed = await executor.run({ kind: 'prompt', prompt: 'Resume and finish.' }, { signal: new AbortController().signal });
    expect(await resumed.completion).toMatchObject({ summary: 'resumed result' });
    expect(calls).toBe(6);
  });

  it.each([
    { code: 'generation_failed', status: 500, mode: 'exhaust' },
    { code: 'generation_failed', status: 500, mode: 'executed' },
    { code: 'incomplete_stream', status: 502, mode: 'exhaust' },
    { code: 'incomplete_stream', status: 502, mode: 'partial' },
    { code: 'generation_failed', status: 500, mode: 'deny' },
    { code: 'authentication_error', status: 401, mode: 'nonretryable' },
  ] as const)('preserves the native WS failure and terminal retry facts: $code/$mode', async ({ code, status, mode }) => {
    const server = createServer();
    const sockets = new WebSocketServer({ server });
    const capabilities = readFileSync(new URL('../../kosong/provider/fixtures/responses-ws-capabilities.json', import.meta.url), 'utf8').trim();
    sockets.on('headers', headers => headers.push(`X-Responses-WebSocket-Capabilities: ${capabilities}`));
    let frames = 0;
    let httpRequests = 0;
    server.on('request', (_request, response) => { httpRequests++; response.writeHead(500).end(); });
    sockets.on('connection', socket => socket.on('message', () => {
      frames++;
      if (mode === 'partial') socket.send(JSON.stringify({ type: 'response.output_text.delta', delta: 'retained partial' }));
      socket.send(JSON.stringify({ type: 'error', status, execution: mode === 'executed' ? 'executed' : undefined,
        error: { type: 'server_error', code,
          message: 'Generation failed. Delivery may be unknown; do not automatically replay.', param: '' } }));
    }));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Missing fixture address');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture', baseUrl, apiKey: 'YOUR_API_KEY', responsesWebSocket: { targets: [baseUrl] } });
    class FixtureRegistry extends ProtocolAdapterRegistry {
      override createChatProvider() { return provider; }
    }
    ctx = createRetryTestAgent(appService(IProtocolAdapterRegistry, new FixtureRegistry()), { initialConfig: {
      responsesWebSocket: { targets: [baseUrl] }, retry: { policies: [{ match: '.*', retry: mode !== 'deny', backoff: 1 }] },
    } });
    ctx.configure({ provider: { type: 'openai_responses', model: 'fixture', baseUrl, apiKey: 'YOUR_API_KEY' } });
    try {
      const controller = new AbortController();
      const run = await ctx.get(IAgentExecutionService).run({ kind: 'prompt', prompt: 'Continue existing work.' }, { signal: controller.signal });
      const tasks = ctx.get(IAgentTaskService);
      const taskId = tasks.registerTask(new SubagentTask({ agentId: 'fixture-child', profileName: 'example-worker',
        completion: run.completion.then(result => ({ result: result.summary })) }, 'Synthetic failure', controller), { deferVisibility: true });
      const failure: unknown = await run.completion.catch((error: unknown) => error);
      const attempts = mode === 'exhaust' ? 5 : 1;
      const rawMessage = `${code}: Generation failed. Delivery may be unknown; do not automatically replay.`;
      const display = mode === 'exhaust' ? `Retry attempts exhausted (5/5). ${rawMessage}` : rawMessage;
      const expectedCode = status === 401 ? 'provider.auth_error' : 'provider.api_error';
      expect(failure).toMatchObject({ name: 'APIStatusError', statusCode: status, message: rawMessage });
      expect(toErrorPayload(failure)).toMatchObject({ code: expectedCode, details: {
        statusCode: status, upstreamErrorCode: code, errorSource: 'provider_event', responsesTransport: { transport: 'ws' },
      } });
      if (mode === 'exhaust') expect(toErrorPayload(failure).details).toMatchObject({
        retry: false, retry_exhausted: true, retry_attempts: 5, retry_max_attempts: 5,
      });
      else expect(toErrorPayload(failure).details).not.toHaveProperty('retry_exhausted');
      expect(frames).toBe(attempts);
      expect(httpRequests).toBe(0);
      if (mode === 'executed') {
        expect(requestDeliveryProvenance(failure)).toBe('executed');
        expect(toErrorPayload(failure).details).toMatchObject({ execution: 'executed', retry: false });
        expect(toErrorPayload(failure).details).not.toHaveProperty('request_output');
      }
      expect(rpcEvents('turn.step.retrying')).toHaveLength(attempts - 1);
      expect(rpcEvents('turn.ended')).toContainEqual(expect.objectContaining({ args: expect.objectContaining({
        reason: 'failed', error: expect.objectContaining({ code: expectedCode, message: display }),
      }) }));
      expect(await tasks.wait(taskId)).toMatchObject({ status: 'failed', stopReason: display });
      const requester: IAgentScopeHandle = { kind: 'agent', id: 'main', accessor: { get: id => ctx.get(id) }, dispose: () => {} };
      await ctx.get(ISessionMetadata).registerAgent('fixture-child', { type: 'sub', model: 'fixture' });
      await expect(mirrorAgentRun(requester, { agentId: 'fixture-child', completion: Promise.reject(failure) }, {
        profileName: 'example-worker', signal: new AbortController().signal, resolveTaskId: () => Promise.resolve(taskId),
      })).rejects.toBe(failure);
      expect(rpcEvents('subagent.failed')).toContainEqual(expect.objectContaining({ args: expect.objectContaining({ error: display }) }));
      expect((await ctx.get(ISessionMetadata).read()).agents?.['fixture-child']?.error).toBe(display);
      expect(JSON.stringify(ctx.contextData().history).includes('retained partial')).toBe(mode === 'partial');
    } finally {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>(resolve => sockets.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it.each([['terminal gateway code', 'gateway_stream_terminal_error', 1], ['unmarked rate limit', undefined, 2]] as const)(
    'handles a Messages rate limit after an SSE ping: %s', async (_label, code, attempts) => {
      let requests = 0;
      const server = createServer((request, response) => {
        request.resume();
        request.on('end', () => {
          requests++;
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.write('event: ping\ndata: {"type":"ping"}\n\n');
          const event = { type: 'error', error: { type: 'rate_limit_error', code, message: 'Fixture rate limit' } };
          response.end(`event: error\ndata: ${JSON.stringify(event)}\n\n`);
        });
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      try {
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('Missing fixture address');
        const provider = new AnthropicChatProvider({ model: 'fixture', apiKey: 'YOUR_API_KEY', baseUrl: `http://127.0.0.1:${address.port}` });
        class FixtureRegistry extends ProtocolAdapterRegistry {
          override createChatProvider() { return provider; }
        }
        ctx = createRetryTestAgent(appService(IProtocolAdapterRegistry, new FixtureRegistry()), { initialConfig: { retry: {
          policies: [{ match: '.*', retry: true, maxAttempts: 2, backoff: 1 }],
        } } });
        void ctx.dispatcher.dispatch(new TurnStarted({ turnId: 1, origin: { kind: 'user' } }));
        const loop = ctx.get(IAgentLoopService);
        loop.enqueue(new ContinuationStepRequest());
        const result = await loop.run({ turnId: 1 });

        expect(result.type).toBe('failed');
        if (result.type !== 'failed') throw new Error('Expected the turn to fail');
        expect(toErrorPayload(result.error).details).toMatchObject({ upstreamErrorType: 'rate_limit_error' });
        if (code !== undefined) expect(toErrorPayload(result.error).details).toMatchObject({ upstreamErrorCode: code });
        expect(requestDeliveryProvenance(result.error)).toBeUndefined();
        expect(requests).toBe(attempts);
        expect(rpcEvents('turn.step.retrying')).toHaveLength(attempts - 1);
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    },
  );

  it.each(['terminal', 'bare', 'other-domain', 'other-reason', 'other-type', 'legacy', 'http-terminal'] as const)(
    'handles a native Google gateway failure through the real SDK: %s', async mode => {
      const legacyCode = 'antigravity_upstream_terminal_error';
      const info = {
        '@type': mode === 'other-type' ? 'example.test/google.rpc.ErrorInfo' : 'type.googleapis.com/google.rpc.ErrorInfo',
        domain: mode === 'other-domain' ? 'example.gateway' : mode === 'legacy' ? 'sub2api.antigravity' : 'sub2api.gateway',
        reason: mode === 'other-reason' ? 'gateway_stream_terminal_error' : mode === 'legacy' ? legacyCode : 'GATEWAY_STREAM_TERMINAL_ERROR',
      };
      const body = JSON.stringify({ error: {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        message: 'Fixture rate limit',
        details: [
          ...(mode === 'bare' ? [] : [info]),
          { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '0.001s' },
        ],
      } });
      let requests = 0;
      const server = createServer((request, response) => {
        request.resume();
        request.on('end', () => {
          requests++;
          if (mode === 'http-terminal') {
            response.writeHead(429, { 'content-type': 'application/json' });
            response.end(body);
          } else {
            response.writeHead(200, { 'content-type': 'text/event-stream' });
            response.end(`: keep-alive\n\ndata: ${body}\n\n`);
          }
        });
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      try {
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('Missing fixture address');
        const provider = new GoogleGenAIChatProvider({ model: 'gemini-fixture', apiKey: 'YOUR_API_KEY', baseUrl: `http://127.0.0.1:${address.port}` });
        class FixtureRegistry extends ProtocolAdapterRegistry {
          override createChatProvider() { return provider; }
        }
        ctx = createRetryTestAgent(appService(IProtocolAdapterRegistry, new FixtureRegistry()), { initialConfig: { retry: {
          policies: [{ match: '.*', retry: true, maxAttempts: 2, backoff: 1 }],
        } } });
        void ctx.dispatcher.dispatch(new TurnStarted({ turnId: 1, origin: { kind: 'user' } }));
        const loop = ctx.get(IAgentLoopService);
        loop.enqueue(new MessageStepRequest({ role: 'user', content: [{ type: 'text', text: 'Fixture prompt' }], toolCalls: [] }));
        const result = await loop.run({ turnId: 1 });

        expect(result.type).toBe('failed');
        if (result.type !== 'failed') throw new Error('Expected the turn to fail');
        expect(result.error).toMatchObject({ statusCode: 429, retryAfterMs: 1 });
        expect(requestDeliveryProvenance(result.error)).toBeUndefined();
        const upstreamCode = mode === 'terminal' ? 'gateway_stream_terminal_error' : mode === 'legacy' ? legacyCode : undefined;
        const details = toErrorPayload(result.error).details;
        expect(details?.['execution']).toBeUndefined();
        expect(details?.['upstreamErrorCode']).toBe(upstreamCode);
        if (upstreamCode === undefined) {
          expect(details).toMatchObject({ retry_exhausted: true, retry_attempts: 2 });
        } else {
          expect(details).toMatchObject({ errorSource: 'provider_event' });
          expect(details).not.toHaveProperty('retry');
          expect(details?.['retry_exhausted']).toBeUndefined();
        }
        const attempts = upstreamCode === undefined ? 2 : 1;
        expect(requests).toBe(attempts);
        expect(rpcEvents('turn.step.retrying')).toHaveLength(attempts - 1);
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => { resolve(); }));
      }
    },
  );

  it.each(['before-output', 'partial-tool', 'exhaust', 'partial-off', 'deny', 'cancel'] as const)('handles a forwarded SSE WebSocket 1012 through the native turn: %s', async mode => {
    const bodies: string[] = [];
    const partialAnswer = (attempt: number) => `partial answer attempt ${attempt}`;
    const controller = new AbortController();
    const tool = { type: 'function_call', id: 'fc_save', call_id: 'call_save', name: 'SaveWork', arguments: '{}', status: 'completed' };
    const server = createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += String(chunk); });
      request.on('end', () => {
        bodies.push(body);
        const first = bodies.length === 1 || mode === 'exhaust';
        const events: Record<string, unknown>[] = [];
        if (first) {
          if (mode !== 'before-output') events.push({ type: 'response.output_text.delta', delta: partialAnswer(bodies.length) },
            { type: 'response.output_item.added', output_index: 0, item: tool });
          events.push({ type: 'error', error: { type: 'websocket_close_error', code: '1012', message: 'websocket closed before terminal event (code 1012)' } });
        } else if (bodies.length === 2) events.push({ type: 'response.output_item.added', output_index: 0, item: tool },
          { type: 'response.completed', response: { id: 'tool_done', status: 'completed', output: [tool] } });
        else events.push({ type: 'response.completed', response: { id: 'done', status: 'completed', output: [{ type: 'message', role: 'assistant',
          content: [{ type: 'output_text', text: 'saved once', annotations: [] }] }] } });
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(events.map(event => `event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Missing fixture address');
    const provider = new OpenAIResponsesChatProvider({ model: 'fixture', apiKey: 'YOUR_API_KEY', baseUrl: `http://127.0.0.1:${address.port}/v1` });
    class FixtureRegistry extends ProtocolAdapterRegistry {
      override createChatProvider() { return provider; }
    }
    ctx = createRetryTestAgent(appService(IProtocolAdapterRegistry, new FixtureRegistry()), { initialConfig: { retry: {
      retryPartialResponses: mode !== 'partial-off', policies: [{ match: 'APIConnectionError', retry: mode !== 'deny', backoff: 1 }],
    }, responses_web_socket: { targets: [] } } });
    const execute = vi.fn(async () => ({ output: 'fixture saved' }));
    ctx.get(IAgentPermissionModeService).setMode('yolo', 'ambient');
    ctx.get(IAgentToolRegistryService).register({ name: 'SaveWork', foregroundPolicy: 'instant', description: 'Save fixture work.', parameters: { type: 'object' },
      resolveExecution: () => ({ approvalRule: 'SaveWork', execute }) });
    ctx.get(IAgentProfileService).update({ activeToolNames: ['SaveWork'] });
    const cancel = ctx.get(IEventBus).subscribe(TurnStepRetrying, () => { if (mode === 'cancel') controller.abort(); });
    try {
      void ctx.dispatcher.dispatch(new TurnStarted({ turnId: 1, origin: { kind: 'user' } }));
      ctx.get(IAgentLoopService).enqueue(new ContinuationStepRequest());
      const result = await ctx.get(IAgentLoopService).run({ turnId: 1, signal: controller.signal });
      const recovered = mode === 'before-output' || mode === 'partial-tool';
      const retainsPartial = mode === 'exhaust' || mode === 'partial-off' || mode === 'deny';
      const history = ctx.contextData().history;
      expect(result.type).toBe(recovered ? 'completed' : mode === 'cancel' ? 'cancelled' : 'failed');
      expect(bodies).toHaveLength(recovered ? 3 : mode === 'exhaust' ? 5 : 1);
      expect(execute).toHaveBeenCalledTimes(recovered ? 1 : 0);
      expect(rpcEvents('turn.step.retrying')).toHaveLength(recovered || mode === 'cancel' ? 1 : mode === 'exhaust' ? 4 : 0);
      if (retainsPartial) {
        expect(history).toEqual(expect.arrayContaining([
          expect.objectContaining({
            role: 'assistant',
            content: [{ type: 'text', text: partialAnswer(bodies.length) }],
            toolCalls: [],
            partial: true,
          }),
        ]));
        expect(wireLoopEvents('tool.call')).toHaveLength(0);
      } else {
        expect(JSON.stringify(history)).not.toContain('partial answer attempt');
      }
      if (mode === 'exhaust') {
        const serializedHistory = JSON.stringify(history);
        expect(serializedHistory.split(partialAnswer(bodies.length))).toHaveLength(2);
        for (let attempt = 1; attempt < bodies.length; attempt++) {
          expect(serializedHistory).not.toContain(partialAnswer(attempt));
        }
      }
      if (recovered) {
        expect(bodies[1]).toBe(bodies[0]);
        expect(wireLoopEvents('tool.call')).toHaveLength(1);
        expect(rpcEvents('response.attempt.discarded')).toHaveLength(mode === 'partial-tool' ? 1 : 0);
      }
    } finally {
      await cancel.dispose();
      server.closeAllConnections();
      await new Promise<void>(resolve => { server.close(() => { resolve(); }); });
    }
  });

  it.each(['recover', 'exhaust', 'disabled'] as const)('applies the bounded turn policy to a WebSocket connection-limit event: %s', async mode => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        if (calls === 1 || mode !== 'recover') {
          const failure = await caughtDelivery(new OpenAIResponsesStreamedMessage((async function* () {
            yield { type: 'response.failed', response: { id: 'resp_limit', status: 'failed', output: [], error: {
              code: 'websocket_connection_limit_reached', message: 'Create a new websocket connection to continue.',
            } } };
          })(), true));
          throw failure;
        }
        return { id: 'recovered', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], toolCalls: [] }, usage: emptyUsage(), finishReason: 'completed', rawFinishReason: 'stop' };
      }),
      { initialConfig: { retry: { policies: [{ match: 'APIConnectionError', retry: mode !== 'disabled', backoff: 1 }] } } },
    );
    const result = await runTurn(1);
    expect(result.type).toBe(mode === 'recover' ? 'completed' : 'failed');
    expect(calls).toBe(mode === 'recover' ? 2 : mode === 'exhaust' ? 5 : 1);
    expect(rpcEvents('turn.step.retrying')).toHaveLength(calls - 1);
    for (const event of rpcEvents('turn.step.retrying')) {
      expect(event.args).toMatchObject({ delayMs: 1, maxAttempts: 5, errorName: 'APIConnectionError' });
    }
    if (result.type === 'failed') expect(result.error).toMatchObject({ code: 'provider.connection_error' });
  });

  it('retries a parsed temporary provider event with no output using the shared classification', async () => {
    vi.useFakeTimers();
    const parsed = attachErrorDetails(new APIStatusError(429, 'slow down', 'req-temporary'), {
      errorSource: 'provider_event', upstreamErrorCode: 'rate_limit_exceeded',
    });
    const failure = await caughtDelivery(deliveryStream(parsed));
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        if (calls === 1) throw failure;
        return { id: 'recovered', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], toolCalls: [] }, usage: emptyUsage(), finishReason: 'completed', rawFinishReason: 'stop' };
      }),
    );
    const result = await runTurn(1);
    expect(result.type).toBe('completed');
    expect(calls).toBe(2);
    expect(rpcEvents('turn.step.retrying')).toHaveLength(1);
  });

  it.each([
    { label: 'uncommitted stream overload after thinking', retryable: undefined, expectedCalls: 2, expectedOutcome: 'completed' as const },
    { label: 'explicitly non-retryable stream overload', retryable: false, expectedCalls: 1, expectedOutcome: 'failed' as const },
  ])('handles mid-stream overload event ($label) without replaying committed output', async ({ retryable, expectedCalls, expectedOutcome }) => {
    vi.useFakeTimers();
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async (_provider, _system, _tools, _history, callbacks) => {
        calls += 1;
        if (calls === 1) {
          await callbacks?.onMessagePart?.({ type: 'think', think: 'uncommitted reasoning', encrypted: 'sig-overload' });
          const overload = attachErrorDetails(new APIProviderOverloadedError(503, 'stream overloaded'), {
            errorSource: 'provider_event',
            upstreamErrorCode: 'overloaded_error',
            upstream_retryable: retryable,
          });
          throw overload;
        }
        return {
          id: 'overload-recovered',
          message: { role: 'assistant', content: [{ type: 'text', text: 'recovered from stream overload' }], toolCalls: [] },
          usage: emptyUsage(),
          finishReason: 'completed',
          rawFinishReason: 'stop',
        };
      }),
      { initialConfig: { retry: { policies: [{ match: '.*', backoff: 1 }] } } },
    );

    const result = await runTurn(1);

    expect(result.type).toBe(expectedOutcome);
    expect(calls).toBe(expectedCalls);
    expect(rpcEvents('turn.step.retrying')).toHaveLength(expectedCalls - 1);
    if (expectedOutcome === 'completed') {
      expect(result).toEqual({ type: 'completed', steps: 1, truncated: false });
      expect(JSON.stringify(ctx.contextData().history)).not.toContain('sig-overload');
    }
  });

  it('does not replay a parsed 429 after output, and keeps the provider status', async () => {
    vi.useFakeTimers();
    const parsed = attachErrorDetails(new APIStatusError(429, 'slow down', 'req-429'), {
      errorSource: 'provider_event',
    });
    const failure = await caughtDelivery(deliveryStream(parsed, { parts: [{ type: 'text', text: 'partial' }] }));
    let calls = 0;
    ctx = createRetryTestAgent(
      llmGenerateServices(async () => {
        calls += 1;
        throw failure;
      }),
    );

    const result = await runTurn(1);

    expect(result.type).toBe('failed');
    if (result.type !== 'failed') throw new Error('Expected the turn to fail');
    expect(calls).toBe(1);
    expect(rpcEvents('turn.step.retrying')).toEqual([]);
    expect(result.error).toBe(parsed);
    expect(result.error).toMatchObject({ statusCode: 429, message: 'slow down', requestId: 'req-429' });
    expect(requestDeliveryProvenance(result.error)).toBe('executed');
  });

  it.each([
    ['provider_stream', false],
    ['provider_stream', undefined],
    ['provider_event', false],
    ['provider_http', false],
  ] as const)(
    'does not retry antigravity_malformed_response on %s (upstream_retryable=%s) even under infinite retry',
    async (errorSource, upstreamRetryable) => {
      vi.stubEnv('KIKI_INFINITE_RETRY', 'true');
      vi.useFakeTimers();
      let calls = 0;
      ctx = createRetryTestAgent(
        llmGenerateServices(async () => {
          calls += 1;
          throw new ChatProviderError('The upstream returned a malformed response.', undefined, {
            details: {
              errorSource,
              upstreamErrorType: 'api_error',
              upstreamErrorCode: 'antigravity_malformed_response',
              ...(upstreamRetryable === undefined ? {} : { upstream_retryable: upstreamRetryable }),
            },
          });
        }),
        { initialConfig: { retry: { policies: [{ match: '.*', retry: true, maxAttempts: 3, backoff: 1 }] } } },
      );

      const result = await runTurn(1);

      expect(result.type).toBe('failed');
      expect(calls).toBe(1);
      expect(rpcEvents('turn.step.retrying')).toEqual([]);
    },
  );
});

function deliveryStream(
  error: unknown,
  options?: { readonly id?: string | null; readonly parts?: ReadonlyArray<{ readonly type: 'text'; readonly text: string }> },
): StreamedMessage {
  const parts = options?.parts ?? [];
  return {
    id: options?.id ?? null,
    usage: null,
    finishReason: null,
    rawFinishReason: null,
    async *[Symbol.asyncIterator]() {
      for (const part of parts) yield part;
      throw error;
    },
  };
}

async function caughtDelivery(stream: StreamedMessage): Promise<unknown> {
  const guarded = guardRequestDelivery(stream, true);
  try {
    for await (const _part of guarded) {
    }
  } catch (error) {
    return error;
  }
  throw new Error('expected the guarded stream to fail');
}

describe('retryBackoffDelays', () => {
  it('starts at 500 milliseconds and doubles with up to 25 percent jitter', () => {
    const delays = retryBackoffDelays(3);

    expect(delays[0]).toBeGreaterThanOrEqual(500);
    expect(delays[0]).toBeLessThanOrEqual(625);
    expect(delays[1]).toBeGreaterThanOrEqual(1_000);
    expect(delays[1]).toBeLessThanOrEqual(1_250);
  });

  it('caps high-attempt backoff at 32 seconds plus up to 25 percent jitter', () => {
    const delays = retryBackoffDelays(10);

    expect(delays).toHaveLength(9);
    expect(delays[6]).toBeGreaterThanOrEqual(32_000);
    expect(delays[6]).toBeLessThanOrEqual(40_000);
    expect(delays[8]).toBeGreaterThanOrEqual(32_000);
    expect(delays[8]).toBeLessThanOrEqual(40_000);
  });
});

describe('resolveRetryDelay', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([502, 503, 504])('uses the larger gateway hint or exponential backoff for %s', status => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const failure = new APIStatusError(status, 'temporary gateway failure', null, 1_000);
    expect([0, 1, 2, 3].map(attempt => resolveRetryDelay(failure, attempt))).toEqual([2_000, 4_000, 8_000, 16_000]);
    expect(resolveRetryDelay(new APIStatusError(status, 'maintenance', null, 10_000), 1)).toBe(10_000);
    expect(resolveRetryDelay(new APIStatusError(status, 'maintenance'), 2)).toBe(8_000);
  });

  it('preserves explicit short backoffs, rate-limit hints, and executed-response timing', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    expect(resolveRetryDelay(new APIStatusError(503, 'maintenance'), 3, 1)).toBe(1);
    expect(resolveRetryDelay(new APIStatusError(503, 'maintenance', null, 1), 3, 2)).toBe(1);
    expect(resolveRetryDelay(new APIProviderRateLimitError('slow down', null, 1), 3)).toBe(1);
    const executed = attachErrorDetails(new APIStatusError(503, 'after execution', null, 1), { request_delivery: 'executed' });
    expect(resolveRetryDelay(executed, 3)).toBe(1);
  });
});

describe('readRetryAfterMs', () => {
  it('passes small provider retry-after values through unchanged', () => {
    expect(readRetryAfterMs({ retryAfterMs: 1_500 })).toBe(1_500);
  });

  it('clamps values beyond the cap and ignores non-positive ones', () => {
    expect(readRetryAfterMs({ retryAfterMs: 120_000 })).toBe(MAX_RETRY_AFTER_MS);
    expect(readRetryAfterMs({ retryAfterMs: 0 })).toBeNull();
    expect(readRetryAfterMs(undefined)).toBeNull();
  });

  it('honors a real 429 retry-after verbatim instead of clamping', () => {
    expect(readRetryAfterMs({ retryAfterMs: 600_000, statusCode: 429 })).toBe(600_000);
    expect(readRetryAfterMs({ retryAfterMs: 120_000, statusCode: 502 })).toBe(MAX_RETRY_AFTER_MS);
    expect(readRetryAfterMs({ retryAfterMs: 120_000, details: { statusCode: 429 } })).toBe(120_000);
  });
});

describe('stepRetry binding lookup', () => {
  let disposables: DisposableStore;
  let config: StubConfigService;
  let handler: LoopErrorHandler;
  let context: LoopErrorContext;
  let getRuntimeModel: ReturnType<typeof vi.fn<IAgentProfileService['getRuntimeModel']>>;
  let logError: ReturnType<typeof vi.fn<ILogService['error']>>;
  let dispatch: ReturnType<typeof vi.fn<IEventDispatcher['dispatch']>>;
  const lookupFailure = new Error('catalog unavailable');

  beforeEach(() => {
    vi.useFakeTimers();
    disposables = new DisposableStore();
    config = new StubConfigService();
    const loop = stubLoopWithHooks();
    const register = vi.spyOn(loop, 'registerLoopErrorHandler');
    getRuntimeModel = vi.fn<IAgentProfileService['getRuntimeModel']>(() => {
      throw lookupFailure;
    });
    logError = vi.fn<ILogService['error']>();
    dispatch = vi.fn(async () => {});
    const ix = createServices(disposables, {
      base: [registerLogServices, registerStateServices],
      additionalServices: (reg) => {
        reg.defineInstance(IConfigService, config);
        reg.defineInstance(IAgentLoopService, loop);
        reg.definePartialInstance(IEventBus, { subscribe: () => toDisposable(() => {}) });
        reg.definePartialInstance(IEventDispatcher, { dispatch });
        reg.definePartialInstance(IAgentProfileService, {
          data: () => ({
            modelAlias: 'model-alias', modelCapabilities: UNKNOWN_CAPABILITY,
            thinkingLevel: 'off', systemPrompt: '',
          }),
          getRecipeModelSettings: () => undefined,
          getRuntimeModel,
        });
        reg.define(IAgentStepRetryService, AgentStepRetryService);
      },
    });
    ix.get(ILogService).error = logError;
    ix.get(IAgentStepRetryService);
    const registered = register.mock.calls[0]?.[0];
    if (registered === undefined) throw new Error('Expected the step-retry handler to register');
    handler = registered;
    context = {
      error: new APIProviderRateLimitError('slow down'),
      turnId: 1,
      step: 1,
      signal: new AbortController().signal,
      failedDriver: new ContinuationStepRequest(),
      retry: vi.fn<LoopErrorContext['retry']>(),
    };
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await disposables.dispose();
  });

  async function exhaustAttempts(): Promise<number> {
    let attempts = 1;
    while (handler.match(context) === true) {
      const recovery = handler.handle(context);
      await vi.runAllTimersAsync();
      if (!(await recovery)) break;
      attempts += 1;
      if (attempts > 10) throw new Error('Retry budget did not stop recovery');
    }
    return attempts;
  }

  it.each<{ label: string; retry?: RetryConfig; attempts: number }>([
    { label: 'no retry section', attempts: 5 },
    { label: 'empty policies', retry: { policies: [] }, attempts: 5 },
    { label: 'section budget only', retry: { maxAttempts: 3 }, attempts: 3 },
    {
      label: 'selector-free policy', attempts: 2,
      retry: { policies: [{ match: 'provider.rate_limit', maxAttempts: 2, backoff: 0, retry: true }] },
    },
    {
      label: 'selector-free off policy', attempts: 1,
      retry: { policies: [{ match: 'provider.rate_limit', retry: false }] },
    },
    {
      label: 'unmatched selector policy', attempts: 5,
      retry: { policies: [{ match: 'SomeOtherError', models: ['model-alias'], retry: false }] },
    },
    {
      label: 'earlier selector-free policy', attempts: 1,
      retry: { policies: [
        { match: 'provider.rate_limit', retry: false },
        { match: 'provider.rate_limit', models: ['model-alias'], retry: true },
      ] },
    },
  ])('avoids retry binding lookup for $label', async ({ retry, attempts }) => {
    config.setSilent(RETRY_SECTION, retry);

    expect(await exhaustAttempts()).toBe(attempts);
    expect(dispatch).toHaveBeenCalledTimes(attempts - 1);
    expect(getRuntimeModel).not.toHaveBeenCalled();
    expect(logError).not.toHaveBeenCalled();
  });

  it.each(['model', 'provider', 'both'] as const)(
    'reports retry binding resolution failure for %s selectors without replacing the provider failure',
    async (selector) => {
      const failure = context.error;
      config.setSilent(RETRY_SECTION, { policies: [{
        match: '^provider\\.rate_limit$',
        models: selector === 'provider' ? undefined : ['model-alias'],
        providers: selector === 'model' ? undefined : ['test-provider'],
        retry: false,
      }] });

      expect(await exhaustAttempts()).toBe(5);
      expect(context.error).toBe(failure);
      expect(dispatch).toHaveBeenCalledTimes(4);
      expect(getRuntimeModel).toHaveBeenCalled();
      expect(logError).toHaveBeenCalledWith(
        'failed to resolve model identity for retry policy selectors; selector policies are skipped',
        { modelAlias: 'model-alias', error: lookupFailure },
      );
    },
  );

  it('keeps selector-free rules and section budget after retry binding resolution fails', async () => {
    config.setSilent(RETRY_SECTION, { maxAttempts: 3, policies: [
      { match: '^provider\\.rate_limit$', models: ['model-alias'], retry: false },
      { match: '^provider\\.rate_limit$', providers: ['test-provider'], retry: false },
      { match: '^provider\\.rate_limit$', backoff: 17, retry: true },
    ] });

    expect(await exhaustAttempts()).toBe(3);
    expect(getRuntimeModel).toHaveBeenCalledTimes(6);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ maxAttempts: 3, delayMs: 17 }));
  });

  it('resolves the canonical model and provider for a matching 429 policy', async () => {
    const model: Model = {
      id: 'canonical-model', name: 'remote-model', aliases: ['model-alias'],
      protocol: 'openai', headers: {}, capabilities: UNKNOWN_CAPABILITY,
      maxContextSize: 10_000, alwaysThinking: false, providerName: 'test-provider',
      authProvider: { getAuth: async () => undefined },
      imagePolicy: { acceptedTypes: new Set(), convertUnsupported: 'off' },
    };
    getRuntimeModel.mockReturnValue(model);
    config.setSilent(RETRY_SECTION, { policies: [{
      match: '^provider\\.rate_limit$', models: ['canonical-model'], providers: ['test-provider'],
      maxAttempts: 2, backoff: 23, retry: true,
    }] });

    expect(await exhaustAttempts()).toBe(2);
    expect(getRuntimeModel).toHaveBeenCalledWith('model-alias', undefined);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ maxAttempts: 2, delayMs: 23 }));
    expect(logError).not.toHaveBeenCalled();
  });

  it('does not resolve selectors or retry after observed partial output', async () => {
    const failure = await caughtDelivery(deliveryStream(new APIConnectionError('terminated'), { parts: [{ type: 'text', text: 'partial' }] }));
    context = { ...context, error: failure };
    config.setSilent(RETRY_SECTION, { policies: [{
      match: 'APIConnectionError', models: ['model-alias'], providers: ['test-provider'], retry: true,
    }] });

    expect(handler.match(context)).toBe(false);
    expect(await handler.handle(context)).toBe(false);
    expect(requestDeliveryProvenance(context.error)).toBe('executed');
    expect(getRuntimeModel).not.toHaveBeenCalled();
    expect(context.retry).not.toHaveBeenCalled();
  });

  it('keeps an explicit retry false on the wrapper when matching its unwrapped cause', () => {
    const failure = attachErrorDetails(new Error('wrapper', {
      cause: new APIProviderRateLimitError('slow down'),
    }), { retry: false });
    expect(resolveRetryPolicy({ policies: [{ match: 'provider.rate_limit', retry: true }] }, failure))
      .toEqual({ retry: false });
  });

  it('preserves selector-free policy calls without a binding argument', () => {
    expect(resolveRetryPolicy({ policies: [{ match: 'provider.rate_limit', maxAttempts: 7, retry: true }] }, context.error))
      .toEqual({ retry: true, maxAttempts: 7, backoffMs: undefined });
  });

  it('never marks 503 with Retry-After 120s as retryAfterExceeded while honoring policy maxRetryAfterMs for 429', () => {
    expect(resolveRetryPolicy(undefined, new APIStatusError(503, 'overloaded', null, 120_000))).toEqual({
      retry: true,
      maxAttempts: undefined,
      backoffMs: undefined,
    });
    expect(resolveRetryPolicy(
      { policies: [{ match: '^provider\\.rate_limit$', maxRetryAfterMs: 120_000, retry: true }] },
      new APIProviderRateLimitError('429', null, 90_000),
    )).toEqual({ retry: true, maxAttempts: undefined, backoffMs: undefined });
    expect(resolveRetryPolicy(
      { policies: [{ match: '^provider\\.rate_limit$', maxRetryAfterMs: 120_000, retry: true }] },
      new APIProviderRateLimitError('429', null, 121_000),
    )).toEqual({ retry: false, retryAfterExceeded: { retryAfterMs: 121_000, maxRetryAfterMs: 120_000 } });
  });

  it('fails fast in requestModelWithRetry on 429 Retry-After exceeding max_retry_after_ms', async () => {
    let attempts = 0;
    const requester = {
      model: { id: 'test-model', providerName: 'test-provider' },
      request() {
        attempts += 1;
        return {
          [Symbol.asyncIterator]() {
            return {
              next: async () => {
                throw new APIProviderRateLimitError('429 long wait', null, 44_083_000);
              },
            };
          },
        };
      },
    } as unknown as Parameters<typeof requestModelWithRetry>[0];

    let caught: unknown;
    try {
      for await (const _event of requestModelWithRetry(
        requester,
        { systemPrompt: '', tools: [], messages: [] },
        new AbortController().signal,
        { attribution: { logicalRequestId: 'req-1', waitBudget: { waitedMs: 0 }, purpose: 'connectivity_probe' } },
        () => undefined,
      )) {
        void _event;
      }
    } catch (error) {
      caught = error;
    }

    expect(attempts).toBe(1);
    expect(toErrorPayload(caught).details).toMatchObject({
      retry_after_exceeded: true,
      retry_after_ms: 44_083_000,
      max_retry_after_ms: MAX_RETRY_AFTER_MS,
    });
    expect(toErrorDisplayMessage(caught)).toContain('12h 14m 43s (44083s)');
  });

  it('attaches HTTP response headers to Google GenAI ApiError via vendor patch', async () => {
    vi.useRealTimers();
    const server = createServer((_req, res) => {
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '44083',
        'x-should-retry': 'false',
        'x-trace-id': 'trace-loopback-google',
      });
      res.end(JSON.stringify({
        error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exhausted on upstream' },
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
    try {
      const provider = new GoogleGenAIChatProvider({
        model: 'gemini-2.5-flash',
        apiKey: 'YOUR_API_KEY',
        baseUrl: `http://127.0.0.1:${address.port}`,
      });
      const caught = await provider.generate('', [], [{ role: 'user', content: [{ type: 'text', text: 'hi' }], toolCalls: [] }]).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(caught).toBeInstanceOf(APIProviderRateLimitError);
      expect((caught as APIProviderRateLimitError).retryAfterMs).toBe(44_083_000);
      expect((caught as APIProviderRateLimitError).traceId).toBe('trace-loopback-google');
      expect(toErrorPayload(caught).details).toMatchObject({
        upstream_retryable: false,
        retryAfterMs: 44_083_000,
        traceId: 'trace-loopback-google',
      });
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });

  it('preserves retryAfterMs, traceId, and details when runAgentTurn reconstructs a provider.rate_limit failure', async () => {
    const payload = {
      code: 'provider.rate_limit',
      name: 'Error2',
      message: 'weekly usage quota exhausted',
      details: {
        requestId: 'req-sub-429',
        retryAfterMs: 44_083_000,
        traceId: 'trace-sub-429',
        retry_after_exceeded: true,
        retry_after_ms: 44_083_000,
        max_retry_after_ms: MAX_RETRY_AFTER_MS,
      },
    };
    const target = {
      id: 'subagent-1',
      accessor: {
        get: (token: unknown) => {
          if (token === IAgentPromptService) {
            return {
              lookup: () => ({
                phase: 'terminal',
                terminal: {
                  turnId: 1,
                  state: 'failed',
                  result: { type: 'failed', steps: 1, error: payload },
                },
              }),
            };
          }
          throw new Error('Unexpected service lookup');
        },
      },
    } as unknown as Parameters<typeof runAgentTurn>[0];

    const handle = await runAgentTurn(
      target,
      { kind: 'prompt', promptId: 'prompt-sub-429', prompt: 'run check' },
      { signal: new AbortController().signal },
    );
    const caught = await handle.completion.then(() => undefined, (error: unknown) => error);
    expect(caught).toBeInstanceOf(APIProviderRateLimitError);
    expect((caught as APIProviderRateLimitError).requestId).toBe('req-sub-429');
    expect((caught as APIProviderRateLimitError).retryAfterMs).toBe(44_083_000);
    expect((caught as APIProviderRateLimitError).traceId).toBe('trace-sub-429');
    expect(toErrorPayload(caught).details).toMatchObject({
      retryAfterMs: 44_083_000,
      traceId: 'trace-sub-429',
      retry_after_exceeded: true,
      retry_after_ms: 44_083_000,
      max_retry_after_ms: MAX_RETRY_AFTER_MS,
    });
    expect(toErrorDisplayMessage(caught)).toContain('12h 14m 43s (44083s)');
  });

  it('surfaces readable Retry-After duration in SubagentTask stopReason and parent subagent.failed receipt after 1 attempt', async () => {
    vi.useRealTimers();
    let requests = 0;
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        requests += 1;
        response.writeHead(429, {
          'content-type': 'application/json',
          'retry-after': '44083',
          'x-trace-id': 'trace-subagent-429',
        });
        response.end(JSON.stringify({
          type: 'error',
          error: { type: 'rate_limit_error', message: 'weekly usage quota exhausted' },
        }));
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('Expected TCP address');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const provider = new AnthropicChatProvider({ model: 'claude-sonnet-4-5', apiKey: 'YOUR_API_KEY', baseUrl });
    class FixtureRegistry extends ProtocolAdapterRegistry {
      override createChatProvider() { return provider; }
    }
    const ctx = createRetryTestAgent(appService(IProtocolAdapterRegistry, new FixtureRegistry()));
    ctx.configure({
      provider: { type: 'anthropic', model: 'claude-sonnet-4-5', baseUrl, apiKey: 'YOUR_API_KEY' },
    });
    const rpcEvents = (name: string) =>
      ctx.allEvents.filter(event => event.type === '[rpc]' && event.event === name);
    try {
      const controller = new AbortController();
      const run = await ctx.get(IAgentExecutionService).run(
        { kind: 'prompt', prompt: 'Inspect failing subagent.' },
        { signal: controller.signal },
      );
      const tasks = ctx.get(IAgentTaskService);
      const taskId = tasks.registerTask(
        new SubagentTask(
          {
            agentId: 'subagent-429-child',
            profileName: 'example-worker',
            completion: run.completion.then(result => ({ result: result.summary })),
          },
          'Long 429 subagent receipt',
          controller,
        ),
        { deferVisibility: true },
      );
      const failure: unknown = await run.completion.catch((error: unknown) => error);
      expect(requests).toBe(1);
      expect(failure).toBeInstanceOf(APIProviderRateLimitError);
      expect(rpcEvents('turn.step.retrying')).toEqual([]);
      const taskReceipt = await tasks.wait(taskId);
      expect(taskReceipt).toMatchObject({
        status: 'failed',
        stopReason: expect.stringContaining('12h 14m 43s (44083s)'),
      });

      const requester: IAgentScopeHandle = {
        kind: 'agent',
        id: 'main',
        accessor: { get: id => ctx.get(id) },
        dispose: () => {},
      };
      await ctx.get(ISessionMetadata).registerAgent('subagent-429-child', { type: 'sub', model: 'claude-sonnet-4-5' });
      await expect(
        mirrorAgentRun(
          requester,
          { agentId: 'subagent-429-child', completion: Promise.reject(failure) },
          {
            profileName: 'example-worker',
            signal: new AbortController().signal,
            resolveTaskId: () => Promise.resolve(taskId),
          },
        ),
      ).rejects.toBe(failure);
      expect(rpcEvents('subagent.failed')).toContainEqual(
        expect.objectContaining({
          args: expect.objectContaining({ error: expect.stringContaining('12h 14m 43s (44083s)') }),
        }),
      );
      expect((await ctx.get(ISessionMetadata).read()).agents?.['subagent-429-child']?.error).toContain('12h 14m 43s (44083s)');
    } finally {
      await ctx.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  });
});
