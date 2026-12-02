import Anthropic, { APIError as AnthropicAPIError } from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';

import { IAgentProfileService } from '#/index';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { IAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { IAgentUsageService } from '#/agent/usage/usage';
import { ISessionDeliveryService } from '#/session/delivery/delivery';
import type { ChatProvider } from '#/kosong/contract/provider';
import { AnthropicChatProvider } from '#/kosong/provider/bases/anthropic/anthropic';
import { ProtocolAdapterRegistry } from '#/kosong/provider/protocolAdapterRegistry';
import { IProtocolAdapterRegistry } from '#/kosong/protocol/protocol';
import { IRequestAdmission } from '#/kosong/model/requestAdmission';

import { createControlledPromise } from '@antfu/utils';
import { appService, createTestAgent, permissionModeServices, type TestAgentContext, type TestAgentOptions } from '../../harness';

const THINKING = 'deliberate signed thought';
const SIGNATURE = 'sig-example';
const THINK_OUTPUT = 1765;
const PROMPT = 'Complete the task and report the result.';
const CONTINUE = 'Continue.';

const NO_USABLE_ANSWER = 'Upstream completed without a usable answer. Please retry the request.';

describe('thinking-only continuation', () => {
  it('continues a signed think end_turn in the same turn until visible text', async () => {
    const create = scriptedCreate([signedThinkStream('end_turn'), textStream('Visible answer')]);
    const local = anthropicAgent(create);
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed' } });
      expect(create).toHaveBeenCalledTimes(2);
      expect(signaturesOf(create.mock.calls[1]?.[0])).toEqual([SIGNATURE]);
      expect(tailRole(create.mock.calls[1]?.[0])).toBe('user');
      expect(promptCount(create.mock.calls[1]?.[0], PROMPT)).toBe(1);
      expect(promptCount(create.mock.calls[1]?.[0], CONTINUE)).toBe(1);
      expect(local.get(IAgentUsageService).status().currentTurn).toMatchObject({
        inputOther: 30189 + 4,
        output: THINK_OUTPUT + 8,
        inputCacheRead: 20677,
        inputCacheCreation: 0,
      });
      expect((await local.persistedWireRecords()).some((record) => record.type === 'turn.step.retrying')).toBe(false);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('continues a subagent signed think without loop.empty_completion', async () => {
    const create = scriptedCreate([signedThinkStream('end_turn'), textStream('Child result')]);
    const local = anthropicAgent(create, { parent: true });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed' } });
      expect(create).toHaveBeenCalledTimes(2);
      expect(signaturesOf(create.mock.calls[1]?.[0])).toEqual([SIGNATURE]);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it.each(['thrown', 'yielded'] as const)('does not continue a signed think followed by an unclassified api_error (%s)', async (delivery) => {
    const create = scriptedCreate([
      delivery === 'thrown' ? signedThinkThenThrow('api_error', 'upstream reset') : signedThinkThenYieldError('api_error', 'upstream reset'),
      textStream('should not run'),
    ]);
    const local = anthropicAgent(create);
    try {
      await (await prompt(local)).completion;
      expect(create).toHaveBeenCalledTimes(1);
      expect(storedThinking(local)).toContainEqual({ type: 'think', think: THINKING, encrypted: SIGNATURE, reasoningOrigin: expect.any(String) });
      expect(local.contextData().history.some((message) =>
        message.role === 'user' && message.content.some((part) => part.type === 'text' && part.text === CONTINUE))).toBe(false);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('continues an unsigned thinking-only end_turn to visible text without inventing a signature', async () => {
    const create = scriptedCreate([unsignedThinkStream(), textStream('Visible answer')]);
    const local = anthropicAgent(create);
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 2 } });
      expect(create).toHaveBeenCalledTimes(2);
      expect(thinkingOf(create.mock.calls[1]?.[0])).toEqual([{ thinking: 'silent completion', signature: undefined }]);
      expect(signaturesOf(create.mock.calls[1]?.[0])).toEqual([]);
      expect(tailRole(create.mock.calls[1]?.[0])).toBe('user');
      expect(promptCount(create.mock.calls[1]?.[0], PROMPT)).toBe(1);
      expect(promptCount(create.mock.calls[1]?.[0], CONTINUE)).toBe(1);
      expect((await local.persistedWireRecords()).some((record) => record.type === 'turn.step.retrying')).toBe(false);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('continues an unsigned thinking-only end_turn into one tool call', async () => {
    let toolRuns = 0;
    const create = scriptedCreate([unsignedThinkStream(), toolStream(), textStream('Work saved.')]);
    const local = anthropicAgent(create, { permission: 'yolo' });
    local.get(IAgentToolRegistryService).register({
      name: 'FinishWork',
      foregroundPolicy: 'instant',
      description: 'Complete work.',
      parameters: { type: 'object' },
      resolveExecution: () => ({
        approvalRule: 'FinishWork',
        execute: async () => {
          toolRuns += 1;
          return { output: 'work saved' };
        },
      }),
    });
    local.get(IAgentProfileService).update({ activeToolNames: ['FinishWork'] });
    try {
      const terminal = await (await prompt(local, 'Complete work.')).completion;
      expect(terminal).toMatchObject({ state: 'completed' });
      expect(toolRuns).toBe(1);
      expect(create).toHaveBeenCalledTimes(3);
      expect(thinkingOf(create.mock.calls[1]?.[0])).toEqual([{ thinking: 'silent completion', signature: undefined }]);
      expect(signaturesOf(create.mock.calls[1]?.[0])).toEqual([]);
      expect(promptCount(create.mock.calls[2]?.[0], 'Complete work.')).toBe(1);
      expect(blockTypeCount(create.mock.calls[2]?.[0], 'tool_use')).toBe(1);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it.each(['normal', 'classified'] as const)('renews the continuation budget after a successful tool step between %s thinking-only stops', async (kind) => {
    const think = kind === 'normal' ? unsignedThinkStream : gatewayNoUsableAnswerStream;
    const create = scriptedCreate([think(), toolStream(), think(), textStream('Recovered twice.')]);
    const local = anthropicAgent(create, { permission: 'yolo' });
    const run = vi.fn(async () => ({ output: 'Work saved.' }));
    local.get(IAgentToolRegistryService).register({
      name: 'FinishWork', foregroundPolicy: 'instant', description: 'Complete work.', parameters: { type: 'object' },
      resolveExecution: () => ({ approvalRule: 'FinishWork', execute: run }),
    });
    local.get(IAgentProfileService).update({ activeToolNames: ['FinishWork'] });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 4 } });
      expect(create).toHaveBeenCalledTimes(4);
      expect(run).toHaveBeenCalledTimes(1);
      expect(promptCount(create.mock.calls[3]?.[0], CONTINUE)).toBe(2);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it.each(['normal', 'classified'] as const)('preserves a %s Anthropic thinking-only response and quietly completes after SendMessage delivery', async (kind) => {
    const create = scriptedCreate([
      toolStream(undefined, 'SendMessage', { text: 'Already delivered.' }),
      kind === 'normal' ? signedThinkStream('end_turn') : gatewayNoUsableAnswerStream(),
    ]);
    const local = anthropicAgent(create, { permission: 'yolo' });
    const delivery = local.get(ISessionDeliveryService);
    await delivery.ready;
    await delivery.set('message');
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 2 } });
      expect(create).toHaveBeenCalledTimes(2);
      expect(storedThinking(local)).toContainEqual(kind === 'normal'
        ? { type: 'think', think: THINKING, encrypted: SIGNATURE, reasoningOrigin: expect.any(String) }
        : { type: 'think', think: 'plan', encrypted: 'sig-plan', reasoningOrigin: expect.any(String) });
      expect(continued(local)).toBe(false);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('drops unsigned thinking on a known Anthropic model and still continues without a fabricated signature', async () => {
    const create = scriptedCreate([unsignedThinkStream(), textStream('Visible answer')]);
    const local = anthropicAgent(create, { model: 'claude-sonnet-4-5' });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 2 } });
      expect(create).toHaveBeenCalledTimes(2);
      expect(thinkingOf(create.mock.calls[1]?.[0])).toEqual([]);
      expect(signaturesOf(create.mock.calls[1]?.[0])).toEqual([]);
      expect(promptCount(create.mock.calls[1]?.[0], PROMPT)).toBe(1);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('stops a repeated unsigned think loop after the single continuation', async () => {
    const create = scriptedCreate([unsignedThinkStream(), unsignedThinkStream(), textStream('too late')]);
    const local = anthropicAgent(create);
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({
        state: 'failed',
        result: { type: 'failed', error: {
          code: 'loop.empty_completion',
          details: { thinking_only: 'continuation_exhausted' },
        } },
      });
      expect(create).toHaveBeenCalledTimes(2);
      expect(signaturesOf(create.mock.calls[1]?.[0])).toEqual([]);
      expect(promptCount(create.mock.calls[1]?.[0], CONTINUE)).toBe(1);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('does not continue whitespace-only thinking', async () => {
    const create = scriptedCreate([unsignedThinkStream('   '), textStream('should not run')]);
    const local = anthropicAgent(create);
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 1 } });
      expect(create).toHaveBeenCalledTimes(1);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('continues the gateway no-usable-answer event after a signed plan in the same turn', async () => {
    const create = scriptedCreate([gatewayNoUsableAnswerStream(), textStream('Recovered answer')]);
    const local = anthropicAgent(create);
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 2 } });
      expect(create).toHaveBeenCalledTimes(2);
      expect(signaturesOf(create.mock.calls[1]?.[0])).toEqual(['sig-plan']);
      expect(thinkingOf(create.mock.calls[1]?.[0])).toEqual([{ thinking: 'plan', signature: 'sig-plan' }]);
      expect(tailRole(create.mock.calls[1]?.[0])).toBe('user');
      expect(promptCount(create.mock.calls[1]?.[0], PROMPT)).toBe(1);
      expect(local.get(IAgentUsageService).status().currentTurn).toMatchObject({
        output: 5 + 8,
        inputOther: 11 + 4,
      });
      expect((await local.persistedWireRecords()).some((record) => record.type === 'turn.step.retrying')).toBe(false);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('does not retry a truly empty end_turn', async () => {
    const create = scriptedCreate([emptyStream(), textStream('should not run')]);
    const local = anthropicAgent(create, { parent: true });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({
        state: 'failed',
        result: { type: 'failed', error: { code: 'loop.empty_completion' } },
      });
      expect(create).toHaveBeenCalledTimes(1);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('fails a signed think followed by invalid_request without another model call', async () => {
    const create = scriptedCreate([signedThinkThenYieldError('invalid_request_error', 'Invalid signature in thinking block')]);
    const local = anthropicAgent(create);
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal.state).toBe('failed');
      expect(create).toHaveBeenCalledTimes(1);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('does not spin when the continuation request rejects the signature', async () => {
    const create = vi.fn(async (..._args: unknown[]) => {
      if (create.mock.calls.length === 1) return signedThinkStream('end_turn')();
      throw AnthropicAPIError.generate(400, {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'Invalid signature in thinking block' },
      }, 'Bad Request', new Headers());
    });
    const local = anthropicAgent(create);
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal.state).toBe('failed');
      expect(create).toHaveBeenCalledTimes(2);
      expect(signaturesOf(create.mock.calls[1]?.[0])).toEqual([SIGNATURE]);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it.each([413, 429, 502] as const)('never retries a failed second call through projection, infinite retry, or step retry (%s)', async (status) => {
    vi.stubEnv('KIKI_INFINITE_RETRY', 'true');
    const create = vi.fn(async (..._args: unknown[]) => {
      if (create.mock.calls.length === 1) return signedThinkStream('end_turn')();
      throw AnthropicAPIError.generate(status, { type: 'error', error: { type: 'api_error', message: 'synthetic second request failure' } }, 'Failure', new Headers());
    });
    const local = anthropicAgent(create);
    try {
      const handle = await local.get(IAgentPromptService).enqueue({
        message: { role: 'user', content: [{ type: 'text', text: PROMPT }], toolCalls: [] },
        signal: AbortSignal.timeout(2_000),
      });
      const terminal = await handle.completion;
      expect(terminal).toMatchObject({ state: 'failed', result: { type: 'failed', error: { statusCode: status } } });
      expect(create).toHaveBeenCalledTimes(2);
      expect(signaturesOf(create.mock.calls[1]?.[0])).toEqual([SIGNATURE]);
      expect((await local.persistedWireRecords()).filter((record) => record.type === 'usage.record')).toHaveLength(1);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
      vi.unstubAllEnvs();
    }
  });

  it('stops on the step budget instead of continuing signed thinks forever', async () => {
    const create = scriptedCreate([signedThinkStream('end_turn'), signedThinkStream('end_turn'), textStream('too late')]);
    const local = anthropicAgent(create, { initialConfig: { loopControl: { maxStepsPerTurn: 1 } } });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({
        state: 'failed',
        result: { type: 'failed', error: { code: 'loop.max_steps_exceeded' } },
      });
      expect(create).toHaveBeenCalledTimes(1);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('cancels the continuation request instead of completing the turn', async () => {
    const create = vi.fn(async (...args: unknown[]) => {
      const options = args[1] as { signal?: AbortSignal } | undefined;
      if (create.mock.calls.length === 1) return signedThinkStream('end_turn')();
      const signal = options?.signal;
      if (signal === undefined) throw new Error('continuation request has no abort signal');
      await new Promise((_resolve, reject) => {
        if (signal.aborted) {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
          return;
        }
        signal.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        }, { once: true });
      });
    });
    const local = anthropicAgent(create);
    try {
      const handle = await prompt(local);
      await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
      expect(local.get(IAgentLoopService).cancel()).toBe(true);
      const terminal = await handle.completion;
      expect(terminal).toMatchObject({ state: 'cancelled' });
      expect(create).toHaveBeenCalledTimes(2);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('does not execute an earlier tool again while continuing a later signed think', async () => {
    let toolRuns = 0;
    const create = scriptedCreate([toolStream(), signedThinkStream('end_turn'), textStream('Work saved.')]);
    const local = anthropicAgent(create, { permission: 'yolo' });
    local.get(IAgentToolRegistryService).register({
      name: 'FinishWork',
      foregroundPolicy: 'instant',
      description: 'Complete work.',
      parameters: { type: 'object' },
      resolveExecution: () => ({
        approvalRule: 'FinishWork',
        execute: async () => {
          toolRuns += 1;
          return { output: 'work saved' };
        },
      }),
    });
    local.get(IAgentProfileService).update({ activeToolNames: ['FinishWork'] });
    try {
      const terminal = await (await prompt(local, 'Complete work.')).completion;
      expect(terminal).toMatchObject({ state: 'completed' });
      expect(toolRuns).toBe(1);
      expect(create).toHaveBeenCalledTimes(3);
      expect(signaturesOf(create.mock.calls[1]?.[0])).toEqual([]);
      expect(signaturesOf(create.mock.calls[2]?.[0])).toEqual([SIGNATURE]);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('keeps the explicit off choice and the stored signed thinking', async () => {
    const create = scriptedCreate([signedThinkStream('end_turn'), textStream('should not run')]);
    const local = anthropicAgent(create, { initialConfig: { loopControl: { thinkingOnlyContinuation: false } } });
    try {
      await (await prompt(local)).completion;
      expect(create).toHaveBeenCalledTimes(1);
      expect(storedThinking(local)).toEqual([{ type: 'think', think: THINKING, encrypted: SIGNATURE, reasoningOrigin: expect.any(String) }]);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it.each(['none', 'max_tokens', 'refusal', 'missing_stop'] as const)('does not continue thinking without a normal authoritative terminal (%s)', async (kind) => {
    const stream = kind === 'none' ? signedThinkStream('none') : async function* () {
      yield* thinkPrefix();
      if (kind !== 'missing_stop') yield { type: 'message_delta', delta: { stop_reason: kind }, usage: { output_tokens: THINK_OUTPUT } };
      if (kind === 'max_tokens' || kind === 'refusal') yield { type: 'message_stop' };
    };
    const create = scriptedCreate([stream, textStream('Recovered answer')]);
    const local = anthropicAgent(create, { initialConfig: { retry: { policies: [{ match: 'APIConnectionError', backoff: 1 }] } } });
    const interrupted = kind === 'none' || kind === 'missing_stop';
    try {
      const terminal = await (await prompt(local)).completion;
      expect(create).toHaveBeenCalledTimes(interrupted ? 2 : 1);
      expect(continued(local)).toBe(false);
      if (interrupted) {
        expect(terminal.state).toBe('completed');
        expect(signaturesOf(create.mock.calls[1]?.[0])).toEqual([]);
        expect(promptCount(create.mock.calls[1]?.[0], PROMPT)).toBe(1);
        expect(storedThinking(local)).toEqual([]);
      } else {
        expect(terminal.state).toBe('failed');
        expect(storedThinking(local)).toEqual([]);
      }
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it.each(['antigravity_empty_response', 'antigravity_max_tokens', 'antigravity_safety', 'antigravity_malformed_response', 'antigravity_upstream_terminal_error', 'antigravity_stream_read_error'])('does not continue the ineligible gateway code %s', async (code) => {
    const create = scriptedCreate([gatewayNoUsableAnswerStream(code), textStream('should not run')]);
    const local = anthropicAgent(create);
    try {
      await (await prompt(local)).completion;
      expect(create).toHaveBeenCalledTimes(1);
      expect(storedThinking(local)).toEqual([]);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('retries a missing terminal without continuing signed thinking', async () => {
    const create = scriptedCreate([gatewayNoUsableAnswerStream('antigravity_missing_terminal'), textStream('Recovered answer')]);
    const local = anthropicAgent(create, { initialConfig: { retry: { policies: [{ match: 'ChatProviderError', backoff: 1 }] } } });
    try {
      expect(await (await prompt(local)).completion).toMatchObject({ state: 'completed', result: { steps: 1 } });
      expect(create).toHaveBeenCalledTimes(2);
      expect(continued(local)).toBe(false);
      expect(signaturesOf(create.mock.calls[1]?.[0])).toEqual([]);
      expect(promptCount(create.mock.calls[1]?.[0], PROMPT)).toBe(1);
      expect(storedThinking(local)).toEqual([]);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('discards a malformed function-call attempt instead of continuing signed thinking', async () => {
    const create = scriptedCreate([gatewayNoUsableAnswerStream('antigravity_malformed_function_call'), toolStream(), textStream('Work saved.')]);
    const local = anthropicAgent(create, { permission: 'yolo', initialConfig: { retry: { policies: [{ match: 'ChatProviderError', backoff: 1 }] } } });
    let toolRuns = 0;
    local.get(IAgentToolRegistryService).register({
      name: 'FinishWork', foregroundPolicy: 'instant', description: 'Complete work.', parameters: { type: 'object' },
      resolveExecution: () => ({ approvalRule: 'FinishWork', execute: async () => {
        toolRuns++;
        return { output: 'work saved' };
      } }),
    });
    local.get(IAgentProfileService).update({ activeToolNames: ['FinishWork'] });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal.state).toBe('completed');
      expect(create).toHaveBeenCalledTimes(3);
      expect(toolRuns).toBe(1);
      expect(storedThinking(local)).toEqual([]);
      expect(continued(local)).toBe(false);
      expect(signaturesOf(create.mock.calls[1]?.[0])).toEqual([]);
      expect(promptCount(create.mock.calls[1]?.[0], PROMPT)).toBe(1);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  describe.each([true, false])('malformed tool SSE with upstream retryable=%s', (retryable) => {
    it.each(['recover', 'exhaust', 'lower-budget'] as const)('discards three uncommitted tools and respects %s', async (mode) => {
      const bodies: unknown[] = [];
      const executedAtRequest: number[] = [];
      let toolRuns = 0;
      const malformed = async function* () {
        yield { type: 'message_start', message: { id: 'malformed-tools', usage: { input_tokens: 6, output_tokens: 0 } } };
        for (let index = 0; index < 3; index++) {
          yield { type: 'content_block_start', index, content_block: {
            type: 'tool_use', id: `discarded-${index}`, name: 'FinishWork', input: {}, signature: 'discarded-signature',
          } };
          yield { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '{}' } };
          yield { type: 'content_block_stop', index };
        }
        yield { type: 'error', error: { type: 'api_error', code: 'antigravity_malformed_function_call', retryable, message: 'malformed function call' } };
      };
      const sdkFetch: typeof fetch = async (input, init) => {
        bodies.push(JSON.parse(await new Request(input, init).text()));
        executedAtRequest.push(toolRuns);
        const stream = mode !== 'recover' || bodies.length === 1 ? malformed
          : bodies.length === 2 ? toolStream('accepted-signature') : textStream('Work saved.');
        const events: string[] = [];
        for await (const event of stream()) events.push(`event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`);
        return new Response(events.join(''), { headers: { 'content-type': 'text/event-stream' } });
      };
      const local = anthropicAgent(undefined, { model: 'gemini-4-carbon', permission: 'yolo', sdkFetch,
        initialConfig: { retry: { maxAttempts: mode === 'lower-budget' ? 2 : 5, policies: [{ match: '.*', retry: true, backoff: 1 }] } },
      });
      local.get(IAgentToolRegistryService).register({ name: 'FinishWork', foregroundPolicy: 'instant', description: 'Complete work.', parameters: { type: 'object' },
        resolveExecution: () => ({ approvalRule: 'FinishWork', execute: async () => { toolRuns++; return { output: 'work saved' }; } }),
      });
      local.get(IAgentProfileService).update({ activeToolNames: ['FinishWork'] });
      try {
        const terminal = await (await prompt(local)).completion;
        expect(terminal.state).toBe(mode === 'recover' ? 'completed' : 'failed');
        expect(toolRuns).toBe(mode === 'recover' ? 1 : 0);
        const attempts = mode === 'lower-budget' ? 2 : mode === 'recover' ? 3 : 4;
        expect(bodies).toHaveLength(attempts);
        expect(executedAtRequest).toEqual(mode === 'recover' ? [0, 0, 1] : Array.from({ length: attempts }, () => 0));
        expect(JSON.stringify(bodies[0])).not.toContain('malformed tool/function call');
        expect((bodies[1] as Record<string, unknown>)['tool_choice']).toEqual({ type: 'auto' });
        expect(JSON.stringify(bodies[1])).toContain('malformed tool/function call');
        expect(JSON.stringify(local.contextData().history)).not.toContain('malformed tool/function call');
        const discarded = local.allEvents.filter(event => event.type === '[rpc]' && event.event === 'response.attempt.discarded')
          .map(event => event.args as { toolCallIds: string[] });
        expect(discarded).toHaveLength(mode === 'recover' ? 1 : attempts - 1);
        expect(discarded.every(event => event.toolCallIds.length === 3)).toBe(true);
        expect(continued(local)).toBe(false);
        if (mode === 'recover') {
          const calls = local.contextData().history.flatMap(message => message.toolCalls);
          expect(calls).toHaveLength(1);
          expect(calls[0]?.extras).toEqual({ anthropic_tool_signature: 'accepted-signature' });
        }
        await local.expectResumeMatches();
      } finally { await local.dispose(); }
    });
  });

  it('yields a clean-slate discarded retry immediately to a queued Send Now steer instead of retrying the stale prompt', async () => {
    const attempt1Started = createControlledPromise<void>();
    const releaseAttempt1Failure = createControlledPromise<void>();
    const bodies: unknown[] = [];
    const malformedAfterWait = async function* () {
      yield { type: 'message_start', message: { id: 'malformed-steer', usage: { input_tokens: 6, output_tokens: 0 } } };
      yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } };
      yield { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'stale plan' } };
      yield { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-stale' } };
      yield { type: 'content_block_stop', index: 0 };
      attempt1Started.resolve();
      await releaseAttempt1Failure;
      yield { type: 'error', error: { type: 'api_error', code: 'antigravity_malformed_function_call', retryable: true, message: 'malformed function call' } };
    };
    const create = vi.fn((body: unknown) => {
      bodies.push(body);
      return Promise.resolve(bodies.length === 1 ? malformedAfterWait() : textStream('Served Send Now immediately.')());
    });
    const local = anthropicAgent(create, {
      permission: 'yolo',
      initialConfig: { retry: { maxAttempts: 4, policies: [{ match: '.*', retry: true, backoff: 5_000 }] } },
    });
    try {
      const prompts = local.get(IAgentPromptService);
      const handle = await prompt(local);
      await attempt1Started;
      const steerPrompt = await prompts.enqueue({
        message: { role: 'user', content: [{ type: 'text', text: 'URGENT SEND NOW OVERRIDE' }], toolCalls: [], origin: { kind: 'user' } },
      });
      const steerAccepted = prompts.acceptSteer([steerPrompt.id]);
      await steerAccepted;
      const startedYieldAt = Date.now();
      releaseAttempt1Failure.resolve();
      const terminal = await handle.completion;
      const elapsedMs = Date.now() - startedYieldAt;
      await local.get(IAgentLoopService).settled();
      expect(terminal.state).toBe('completed');
      expect(elapsedMs).toBeLessThan(2_000);
      expect(create).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(bodies[1])).toContain('URGENT SEND NOW OVERRIDE');
      expect(JSON.stringify(bodies[1])).not.toContain('malformed tool/function call');
      expect(storedThinking(local)).toEqual([]);
      expect((await local.persistedWireRecords()).some((record) => record.type === 'turn.step.retrying')).toBe(false);
    } finally {
      await local.dispose();
    }
  });

  it('wakes retry backoff sleep immediately when a Send Now steer arrives mid-backoff', async () => {
    const attempt1Failed = createControlledPromise<void>();
    const bodies: unknown[] = [];
    const malformedImmediate = async function* () {
      yield { type: 'message_start', message: { id: 'malformed-backoff', usage: { input_tokens: 6, output_tokens: 0 } } };
      yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } };
      yield { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'discarded' } };
      yield { type: 'content_block_stop', index: 0 };
      attempt1Failed.resolve();
      yield { type: 'error', error: { type: 'api_error', code: 'antigravity_malformed_function_call', retryable: true, message: 'malformed function call' } };
    };
    const create = vi.fn((body: unknown) => {
      bodies.push(body);
      return Promise.resolve(bodies.length === 1 ? malformedImmediate() : textStream('Woke from backoff.')());
    });
    const local = anthropicAgent(create, {
      permission: 'yolo',
      initialConfig: { retry: { maxAttempts: 4, policies: [{ match: '.*', retry: true, backoff: 10_000 }] } },
    });
    try {
      const prompts = local.get(IAgentPromptService);
      const handle = await prompt(local);
      await attempt1Failed;
      await new Promise((resolve) => setTimeout(resolve, 40));
      const steerStartedAt = Date.now();
      const steerPrompt = await prompts.enqueue({
        message: { role: 'user', content: [{ type: 'text', text: 'MID-BACKOFF SEND NOW' }], toolCalls: [], origin: { kind: 'user' } },
      });
      await prompts.acceptSteer([steerPrompt.id]);
      const terminal = await handle.completion;
      const elapsedMs = Date.now() - steerStartedAt;
      await local.get(IAgentLoopService).settled();
      expect(terminal.state).toBe('completed');
      expect(elapsedMs).toBeLessThan(2_000);
      expect(create).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(bodies[1])).toContain('MID-BACKOFF SEND NOW');
      expect(JSON.stringify(bodies[1])).not.toContain('malformed tool/function call');
    } finally {
      await local.dispose();
    }
  });

  it('yields a clean-slate retry waiting in request admission when Send Now arrives before dispatch', async () => {
    const attempt2EnteredAdmission = createControlledPromise<void>();
    const bodies: unknown[] = [];
    const malformedImmediate = async function* () {
      yield { type: 'message_start', message: { id: 'malformed-admission', usage: { input_tokens: 6, output_tokens: 0 } } };
      yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } };
      yield { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'discarded' } };
      yield { type: 'content_block_stop', index: 0 };
      yield { type: 'error', error: { type: 'api_error', code: 'antigravity_malformed_function_call', retryable: true, message: 'malformed function call' } };
    };
    const create = vi.fn((body: unknown) => {
      bodies.push(body);
      return Promise.resolve(bodies.length === 1 ? malformedImmediate() : textStream('Served after admission yield.')());
    });
    let acquireCalls = 0;
    const local = anthropicAgent(create, {
      permission: 'yolo',
      initialConfig: { retry: { maxAttempts: 4, policies: [{ match: '.*', retry: true, backoff: 1 }] } },
    });
    const admission = local.get(IRequestAdmission);
    const originalAcquire = admission.acquire.bind(admission);
    admission.acquire = async (attribution, signal) => {
      acquireCalls += 1;
      if (acquireCalls === 2) {
        attempt2EnteredAdmission.resolve();
        await new Promise<void>((_, reject) => {
          if (signal?.aborted) {
            reject(signal.reason);
            return;
          }
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      return originalAcquire(attribution, signal);
    };
    try {
      const prompts = local.get(IAgentPromptService);
      const handle = await prompt(local);
      await attempt2EnteredAdmission;
      const steerPrompt = await prompts.enqueue({
        message: { role: 'user', content: [{ type: 'text', text: 'ADMISSION WAIT SEND NOW' }], toolCalls: [], origin: { kind: 'user' } },
      });
      await prompts.acceptSteer([steerPrompt.id]);
      const terminal = await handle.completion;
      await local.get(IAgentLoopService).settled();
      expect(terminal.state).toBe('completed');
      expect(acquireCalls).toBe(3);
      expect(create).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(bodies[1])).toContain('ADMISSION WAIT SEND NOW');
      expect(JSON.stringify(bodies[1])).not.toContain('malformed tool/function call');
    } finally {
      await local.dispose();
    }
  });

  it.each(['normal', 'classified'] as const)('does not obtain a third call after a second %s thinking-only response', async (second) => {
    const create = scriptedCreate([signedThinkStream('end_turn'), second === 'normal' ? signedThinkStream('end_turn') : gatewayNoUsableAnswerStream(), textStream('too late')]);
    const local = anthropicAgent(create);
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal.state).toBe('failed');
      expect(create).toHaveBeenCalledTimes(2);
      expect(promptCount(create.mock.calls[1]?.[0], CONTINUE)).toBe(1);
      expect(storedThinking(local)).toHaveLength(second === 'normal' ? 2 : 1);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('starts a new turn with a fresh continuation budget and keeps one usage fact per model call', async () => {
    const create = scriptedCreate([signedThinkStream('end_turn'), textStream('first result'), signedThinkStream('end_turn'), textStream('second result')]);
    const local = anthropicAgent(create);
    try {
      await (await prompt(local)).completion;
      await (await prompt(local, 'Another task.')).completion;
      expect(create).toHaveBeenCalledTimes(4);
      const facts = (await local.persistedWireRecords()).filter((record) => record.type === 'usage.record');
      expect(facts).toHaveLength(4);
      expect(local.get(IAgentUsageService).status().total?.output).toBe((THINK_OUTPUT + 8) * 2);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it.each(['normal', 'classified'] as const)('runs the real Messages SDK and requester path for %s thinking-only output', async (kind) => {
    const bodies: unknown[] = [];
    const streams = [kind === 'normal' ? signedThinkStream('end_turn') : gatewayNoUsableAnswerStream(), textStream('SDK result')];
    const sdkFetch: typeof fetch = async (_input, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected the SDK JSON request body');
      bodies.push(JSON.parse(init.body));
      const stream = streams[bodies.length - 1];
      if (stream === undefined) throw new Error('unexpected SDK HTTP attempt');
      const events: string[] = [];
      for await (const event of stream()) events.push(`event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`);
      return new Response(events.join(''), { headers: { 'Content-Type': 'text/event-stream' } });
    };
    const local = anthropicAgent(undefined, { sdkFetch });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 2 } });
      expect(bodies).toHaveLength(2);
      expect(tailRole(bodies[1])).toBe('user');
      expect(promptCount(bodies[1], CONTINUE)).toBe(1);
      expect(thinkingOf(bodies[1])).toEqual([kind === 'normal'
        ? { thinking: THINKING, signature: SIGNATURE }
        : { thinking: 'plan', signature: 'sig-plan' }]);
      const history = local.contextData().history;
      const continuation = history.findIndex((message) => message.role === 'user' &&
        message.content.some((part) => part.type === 'text' && part.text === CONTINUE));
      expect(history[continuation - 1]?.role).toBe('assistant');
      expect(history[continuation + 1]?.content).toContainEqual({ type: 'text', text: 'SDK result' });
      const facts = (await local.persistedWireRecords()).filter((record) => record.type === 'usage.record');
      expect(facts).toHaveLength(2);
      expect(local.get(IAgentUsageService).status().total?.output).toBe((kind === 'normal' ? THINK_OUTPUT : 5) + 8);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it.each(['no_thought', 'refusal'] as const)('requires real SDK generate facts, not merely the classified code (%s)', async (kind) => {
    const stream = async function* () {
      if (kind === 'refusal') {
        yield* thinkPrefix();
        yield { type: 'content_block_start', index: 1, content_block: { type: 'refusal', refusal: 'Declined' } };
        yield { type: 'content_block_stop', index: 1 };
      }
      yield { type: 'error', error: { type: 'api_error', code: 'antigravity_thinking_only', message: NO_USABLE_ANSWER } };
    };
    const sdkFetch = vi.fn<typeof fetch>(async () => {
      const events: string[] = [];
      for await (const event of stream()) events.push(`event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`);
      return new Response(events.join(''), { headers: { 'Content-Type': 'text/event-stream' } });
    });
    const local = anthropicAgent(undefined, { sdkFetch });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal.state).toBe('failed');
      expect(sdkFetch).toHaveBeenCalledTimes(1);
      expect(local.contextData().history.some((message) => message.role === 'user' &&
        message.content.some((part) => part.type === 'text' && part.text === CONTINUE))).toBe(false);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('echoes one trailing empty thinking signature on the next provider request', async () => {
    const stream = async function* () {
      yield { type: 'message_start', message: { id: 'answer-signed', usage: { input_tokens: 4, output_tokens: 0 } } };
      yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Answer' } };
      yield { type: 'content_block_stop', index: 0 };
      yield { type: 'content_block_start', index: 1, content_block: { type: 'thinking', thinking: '' } };
      yield { type: 'content_block_delta', index: 1, delta: { type: 'signature_delta', signature: SIGNATURE } };
      yield { type: 'content_block_stop', index: 1 };
      yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } };
      yield { type: 'message_stop' };
    };
    const create = scriptedCreate([stream, textStream('Next answer')]);
    const local = anthropicAgent(create);
    try {
      await (await prompt(local)).completion;
      expect(storedThinking(local)).toEqual([{ type: 'think', think: '', encrypted: SIGNATURE, reasoningOrigin: expect.any(String) }]);
      expect(local.allEvents.filter((event) => event.event === 'thinking.delta')).toEqual([]);
      await (await prompt(local, 'Next request')).completion;
      expect(thinkingOf(create.mock.calls[1]?.[0])).toEqual([{ thinking: '', signature: SIGNATURE }]);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('does not treat a signature without real thinking as a continuation candidate', async () => {
    const stream = async function* () {
      yield { type: 'message_start', message: { id: 'signature-only', usage: { input_tokens: 4, output_tokens: 0 } } };
      yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } };
      yield { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: SIGNATURE } };
      yield { type: 'content_block_stop', index: 0 };
      yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } };
      yield { type: 'message_stop' };
    };
    const create = scriptedCreate([stream, textStream('should not run')]);
    const local = anthropicAgent(create);
    try {
      await (await prompt(local)).completion;
      expect(create).toHaveBeenCalledTimes(1);
      expect(storedThinking(local)).toContainEqual({ type: 'think', think: '', encrypted: SIGNATURE, reasoningOrigin: expect.any(String) });
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('does not enqueue Continue when the initial thinking request is cancelled', async () => {
    const controller = new AbortController();
    const stream = async function* () {
      yield* thinkPrefix();
      controller.abort();
      yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: THINK_OUTPUT } };
      yield { type: 'message_stop' };
    };
    const create = scriptedCreate([stream, textStream('should not run')]);
    const local = anthropicAgent(create);
    try {
      const handle = await local.get(IAgentPromptService).enqueue({
        message: { role: 'user', content: [{ type: 'text', text: PROMPT }], toolCalls: [] },
        signal: controller.signal,
      });
      expect(await handle.completion).toMatchObject({ state: 'cancelled' });
      expect(create).toHaveBeenCalledTimes(1);
      expect(storedThinking(local)).toContainEqual({ type: 'think', think: THINKING, encrypted: SIGNATURE, reasoningOrigin: expect.any(String) });
      expect(local.contextData().history.some((message) => message.role === 'user' &&
        message.content.some((part) => part.type === 'text' && part.text === CONTINUE))).toBe(false);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });
});

describe('zero-output continuation', () => {
  it.each([undefined, false] as const)('does not continue an empty end_turn when the switch is %s', async (zeroOutputContinuation) => {
    const create = scriptedCreate([emptyStream(), textStream('should not run')]);
    const local = anthropicAgent(create, zeroOutputContinuation === undefined
      ? {}
      : { initialConfig: { loopControl: { zeroOutputContinuation } } });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 1 } });
      expect(create).toHaveBeenCalledTimes(1);
      expect(continued(local)).toBe(false);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('sends one Continue after an empty end_turn when the switch is on', async () => {
    const create = scriptedCreate([emptyStream(), textStream('Visible answer')]);
    const local = anthropicAgent(create, { initialConfig: { loopControl: { zeroOutputContinuation: true } } });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 2 } });
      expect(create).toHaveBeenCalledTimes(2);
      expect(tailRole(create.mock.calls[1]?.[0])).toBe('user');
      expect(promptCount(create.mock.calls[1]?.[0], PROMPT)).toBe(1);
      expect(promptCount(create.mock.calls[1]?.[0], CONTINUE)).toBe(1);
      expect(blockTypeCount(create.mock.calls[1]?.[0], 'tool_use')).toBe(0);
      expect((await local.persistedWireRecords()).some((record) => record.type === 'turn.step.retrying')).toBe(false);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('does not send a second Continue when the follow-up is also empty', async () => {
    const create = scriptedCreate([emptyStream(), emptyStream(), textStream('too late')]);
    const local = anthropicAgent(create, { initialConfig: { loopControl: { zeroOutputContinuation: true } } });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({
        state: 'failed',
        result: { type: 'failed', error: { code: 'loop.empty_completion', name: 'ThinkingOnlyContinuationError' } },
      });
      expect(create).toHaveBeenCalledTimes(2);
      expect(promptCount(create.mock.calls[1]?.[0], CONTINUE)).toBe(1);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('does not use the switch for signed thinking when thinking-only continuation is off', async () => {
    const create = scriptedCreate([signedThinkStream('end_turn'), textStream('should not run')]);
    const local = anthropicAgent(create, {
      initialConfig: { loopControl: { zeroOutputContinuation: true, thinkingOnlyContinuation: false } },
    });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 1 } });
      expect(create).toHaveBeenCalledTimes(1);
      expect(storedThinking(local)).toEqual([{ type: 'think', think: THINKING, encrypted: SIGNATURE, reasoningOrigin: expect.any(String) }]);
      expect(continued(local)).toBe(false);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('continues an empty thinking container as zero output when the switch is on', async () => {
    const create = scriptedCreate([emptyThinkContainerStream(), textStream('Visible answer')]);
    const local = anthropicAgent(create, { initialConfig: { loopControl: { zeroOutputContinuation: true } } });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 2 } });
      expect(create).toHaveBeenCalledTimes(2);
      expect(tailRole(create.mock.calls[1]?.[0])).toBe('user');
      expect(promptCount(create.mock.calls[1]?.[0], CONTINUE)).toBe(1);
      expect(thinkingOf(create.mock.calls[1]?.[0])).toEqual([]);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('does not use thinking-only continuation for an empty thinking container', async () => {
    const create = scriptedCreate([emptyThinkContainerStream(), textStream('should not run')]);
    const local = anthropicAgent(create);
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 1 } });
      expect(create).toHaveBeenCalledTimes(1);
      expect(continued(local)).toBe(false);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('does not continue non-empty redacted thinking when the switch is on', async () => {
    const create = scriptedCreate([redactedThinkStream(), textStream('should not run')]);
    const local = anthropicAgent(create, { initialConfig: { loopControl: { zeroOutputContinuation: true } } });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 1 } });
      expect(create).toHaveBeenCalledTimes(1);
      expect(continued(local)).toBe(false);
      expect(storedThinking(local)).toContainEqual({ type: 'think', think: '', redacted: 'redacted-example', reasoningOrigin: expect.any(String) });
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('continues a signature-only empty think as zero output when the switch is on', async () => {
    const create = scriptedCreate([signatureOnlyStream(), textStream('Visible answer')]);
    const local = anthropicAgent(create, { initialConfig: { loopControl: { zeroOutputContinuation: true } } });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 2 } });
      expect(create).toHaveBeenCalledTimes(2);
      expect(tailRole(create.mock.calls[1]?.[0])).toBe('user');
      expect(promptCount(create.mock.calls[1]?.[0], CONTINUE)).toBe(1);
      expect(storedThinking(local)).toContainEqual({ type: 'think', think: '', encrypted: SIGNATURE, reasoningOrigin: expect.any(String) });
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('does not continue a signature-only stream that never reaches a normal stop', async () => {
    const stream = async function* () {
      yield { type: 'message_start', message: { id: 'signature-eof', usage: { input_tokens: 4, output_tokens: 0 } } };
      yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } };
      yield { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: SIGNATURE } };
      yield { type: 'content_block_stop', index: 0 };
    };
    const create = scriptedCreate([stream, textStream('Recovered answer')]);
    const local = anthropicAgent(create, { initialConfig: {
      loopControl: { zeroOutputContinuation: true },
      retry: { policies: [{ match: 'APIConnectionError', backoff: 1 }] },
    } });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal.state).toBe('completed');
      expect(create).toHaveBeenCalledTimes(2);
      expect(signaturesOf(create.mock.calls[1]?.[0])).toEqual([]);
      expect(storedThinking(local)).toEqual([]);
      expect(continued(local)).toBe(false);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('does not use the switch for visible text', async () => {
    const create = scriptedCreate([textStream('Visible answer'), textStream('should not run')]);
    const local = anthropicAgent(create, { initialConfig: { loopControl: { zeroOutputContinuation: true } } });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 1 } });
      expect(create).toHaveBeenCalledTimes(1);
      expect(continued(local)).toBe(false);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('does not use the switch for a tool call', async () => {
    let toolRuns = 0;
    const create = scriptedCreate([toolStream(), textStream('Work saved.')]);
    const local = anthropicAgent(create, { permission: 'yolo', initialConfig: { loopControl: { zeroOutputContinuation: true } } });
    local.get(IAgentToolRegistryService).register({
      name: 'FinishWork',
      foregroundPolicy: 'instant',
      description: 'Complete work.',
      parameters: { type: 'object' },
      resolveExecution: () => ({
        approvalRule: 'FinishWork',
        execute: async () => {
          toolRuns += 1;
          return { output: 'work saved' };
        },
      }),
    });
    local.get(IAgentProfileService).update({ activeToolNames: ['FinishWork'] });
    try {
      const terminal = await (await prompt(local, 'Complete work.')).completion;
      expect(terminal).toMatchObject({ state: 'completed' });
      expect(toolRuns).toBe(1);
      expect(create).toHaveBeenCalledTimes(2);
      expect(promptCount(create.mock.calls[0]?.[0], CONTINUE)).toBe(0);
      expect(promptCount(create.mock.calls[1]?.[0], CONTINUE)).toBe(0);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('continues one empty child completion when the switch is on', async () => {
    const create = scriptedCreate([emptyStream(), textStream('Child receipt')]);
    const local = anthropicAgent(create, { parent: true, initialConfig: { loopControl: { zeroOutputContinuation: true } } });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({ state: 'completed', result: { type: 'completed', steps: 2 } });
      expect(create).toHaveBeenCalledTimes(2);
      expect(promptCount(create.mock.calls[1]?.[0], CONTINUE)).toBe(1);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });

  it('fails a second empty child completion after the one continuation', async () => {
    const create = scriptedCreate([emptyStream(), emptyStream(), textStream('too late')]);
    const local = anthropicAgent(create, { parent: true, initialConfig: { loopControl: { zeroOutputContinuation: true } } });
    try {
      const terminal = await (await prompt(local)).completion;
      expect(terminal).toMatchObject({
        state: 'failed',
        result: { type: 'failed', error: { code: 'loop.empty_completion' } },
      });
      expect(create).toHaveBeenCalledTimes(2);
      expect(promptCount(create.mock.calls[1]?.[0], CONTINUE)).toBe(1);
      await local.expectResumeMatches();
    } finally {
      await local.dispose();
    }
  });
});

function continued(local: TestAgentContext): boolean {
  return local.contextData().history.some((message) => message.role === 'user' &&
    message.content.some((part) => part.type === 'text' && part.text === CONTINUE));
}

function anthropicAgent(
  create: unknown,
  options: {
    readonly parent?: boolean;
    readonly permission?: 'manual' | 'yolo';
    readonly model?: string;
    readonly sdkFetch?: typeof fetch;
    readonly initialConfig?: TestAgentOptions['initialConfig'];
  } = {},
): TestAgentContext {
  const provider = new AnthropicChatProvider({
    model: options.model ?? 'example-model',
    apiKey: 'YOUR_API_KEY',
    baseUrl: 'https://api.example.test',
    clientFactory: () => options.sdkFetch === undefined
      ? ({ messages: { create } }) as unknown as Anthropic
      : new Anthropic({ apiKey: 'YOUR_API_KEY', baseURL: 'https://api.example.test', fetch: options.sdkFetch, maxRetries: 0 }),
  });
  class FixtureRegistry extends ProtocolAdapterRegistry {
    override createChatProvider(): ChatProvider {
      return provider;
    }
  }
  const local = createTestAgent(
    permissionModeServices(options.permission ?? 'manual'),
    appService(IProtocolAdapterRegistry, new FixtureRegistry()),
    { initialConfig: options.initialConfig },
  );
  if (options.parent === true) Reflect.set(local.get(IAgentScopeContext), 'parentAgentId', 'example-parent');
  return local;
}

function scriptedCreate(streams: Array<() => AsyncIterable<unknown>>): ReturnType<typeof vi.fn> {
  const create = vi.fn(async () => {
    const index = create.mock.calls.length - 1;
    const next = streams[index];
    if (next === undefined) {
      throw AnthropicAPIError.generate(400, {
        type: 'error',
        error: { type: 'invalid_request_error', message: 'unexpected model call' },
      }, 'Bad Request', new Headers());
    }
    return next();
  });
  return create;
}

async function prompt(local: TestAgentContext, text = PROMPT) {
  return local.get(IAgentPromptService).enqueue({
    message: { role: 'user', content: [{ type: 'text', text }], toolCalls: [] },
  });
}

function storedThinking(local: TestAgentContext) {
  return local.contextData().history.flatMap((message) =>
    message.role === 'assistant' ? message.content.filter((part) => part.type === 'think') : []);
}

function signaturesOf(body: unknown): string[] {
  return thinkingOf(body).flatMap((block) => block.signature === undefined ? [] : [block.signature]);
}

function thinkingOf(body: unknown): Array<{ thinking: string; signature: string | undefined }> {
  const blocks: Array<{ thinking: string; signature: string | undefined }> = [];
  for (const message of messagesOf(body)) {
    for (const block of blocksOf(message)) {
      if (block['type'] !== 'thinking' || typeof block['thinking'] !== 'string') continue;
      blocks.push({
        thinking: block['thinking'],
        signature: typeof block['signature'] === 'string' ? block['signature'] : undefined,
      });
    }
  }
  return blocks;
}

function blockTypeCount(body: unknown, type: string): number {
  let count = 0;
  for (const message of messagesOf(body)) {
    for (const block of blocksOf(message)) {
      if (block['type'] === type) count += 1;
    }
  }
  return count;
}

function tailRole(body: unknown): string | undefined {
  return messagesOf(body).at(-1)?.['role'] as string | undefined;
}

function promptCount(body: unknown, text: string): number {
  let count = 0;
  for (const message of messagesOf(body)) {
    for (const block of blocksOf(message)) {
      if (block['type'] === 'text' && block['text'] === text) count += 1;
    }
  }
  return count;
}

function messagesOf(body: unknown): Array<Record<string, unknown>> {
  const messages = (body as { messages?: unknown } | undefined)?.messages;
  return Array.isArray(messages) ? messages.filter((message): message is Record<string, unknown> => typeof message === 'object' && message !== null) : [];
}

function blocksOf(message: Record<string, unknown>): Array<Record<string, unknown>> {
  return Array.isArray(message['content'])
    ? message['content'].filter((block): block is Record<string, unknown> => typeof block === 'object' && block !== null)
    : [];
}

function signedThinkStream(stop: 'end_turn' | 'none'): () => AsyncGenerator<Record<string, unknown>> {
  return async function* signedThink() {
    yield* thinkPrefix();
    yield {
      type: 'message_delta',
      delta: stop === 'end_turn' ? { stop_reason: 'end_turn' } : {},
      usage: { output_tokens: THINK_OUTPUT },
    };
    if (stop === 'end_turn') yield { type: 'message_stop' };
  };
}

function signedThinkThenThrow(type: string, message: string): () => AsyncGenerator<Record<string, unknown>> {
  return async function* signedThinkError() {
    yield* thinkPrefix();
    yield { type: 'message_delta', delta: {}, usage: { output_tokens: THINK_OUTPUT } };
    throw new AnthropicAPIError(undefined, {
      type: 'error',
      error: { type, message },
    }, undefined, new Headers(), type as 'api_error');
  };
}

function signedThinkThenYieldError(type: string, message: string): () => AsyncGenerator<Record<string, unknown>> {
  return async function* signedThinkError() {
    yield* thinkPrefix();
    yield { type: 'message_delta', delta: {}, usage: { output_tokens: THINK_OUTPUT } };
    yield { type: 'error', error: { type, message } };
  };
}

async function* thinkPrefix(): AsyncGenerator<Record<string, unknown>> {
  yield { type: 'message_start', message: { id: 'think-1', usage: { input_tokens: 30189, output_tokens: 0, cache_read_input_tokens: 20677 } } };
  yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } };
  yield { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: THINKING } };
  yield { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: SIGNATURE } };
  yield { type: 'content_block_stop', index: 0 };
}

function unsignedThinkStream(think = 'silent completion'): () => AsyncGenerator<Record<string, unknown>> {
  return async function* unsigned() {
    yield { type: 'message_start', message: { id: 'unsigned-1', usage: { input_tokens: 10, output_tokens: 0 } } };
    yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } };
    yield { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: think } };
    yield { type: 'content_block_stop', index: 0 };
    yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } };
    yield { type: 'message_stop' };
  };
}

function gatewayNoUsableAnswerStream(code = 'antigravity_thinking_only'): () => AsyncGenerator<Record<string, unknown>> {
  return async function* noUsableAnswer() {
    yield { type: 'message_start', message: { id: 'plan-1', usage: { input_tokens: 11, output_tokens: 0 } } };
    yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } };
    yield { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'plan' } };
    yield { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-plan' } };
    yield { type: 'content_block_stop', index: 0 };
    yield { type: 'message_delta', delta: { stop_reason: null }, usage: { output_tokens: 5 } };
    yield { type: 'error', error: { type: 'api_error', code, message: NO_USABLE_ANSWER } };
  };
}

function redactedThinkStream(): () => AsyncGenerator<Record<string, unknown>> {
  return async function* redactedThink() {
    yield { type: 'message_start', message: { id: 'redacted-1', usage: { input_tokens: 4, output_tokens: 0 } } };
    yield { type: 'content_block_start', index: 0, content_block: { type: 'redacted_thinking', data: 'redacted-example' } };
    yield { type: 'content_block_stop', index: 0 };
    yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } };
    yield { type: 'message_stop' };
  };
}

function signatureOnlyStream(): () => AsyncGenerator<Record<string, unknown>> {
  return async function* signatureOnly() {
    yield { type: 'message_start', message: { id: 'signature-only', usage: { input_tokens: 4, output_tokens: 0 } } };
    yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } };
    yield { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: SIGNATURE } };
    yield { type: 'content_block_stop', index: 0 };
    yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } };
    yield { type: 'message_stop' };
  };
}

function emptyThinkContainerStream(): () => AsyncGenerator<Record<string, unknown>> {
  return async function* emptyThinkContainer() {
    yield { type: 'message_start', message: { id: 'empty-think', usage: { input_tokens: 4, output_tokens: 0 } } };
    yield { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } };
    yield { type: 'content_block_stop', index: 0 };
    yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } };
    yield { type: 'message_stop' };
  };
}

function emptyStream(): () => AsyncGenerator<Record<string, unknown>> {
  return async function* empty() {
    yield { type: 'message_start', message: { id: 'empty-1', usage: { input_tokens: 20, output_tokens: 0 } } };
    yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } };
    yield { type: 'message_stop' };
  };
}

function textStream(text: string): () => AsyncGenerator<Record<string, unknown>> {
  return async function* visibleText() {
    yield { type: 'message_start', message: { id: 'text-1', usage: { input_tokens: 4, output_tokens: 0 } } };
    yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
    yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } };
    yield { type: 'content_block_stop', index: 0 };
    yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } };
    yield { type: 'message_stop' };
  };
}

function toolStream(signature?: string, name = 'FinishWork', input: Record<string, unknown> = {}): () => AsyncGenerator<Record<string, unknown>> {
  return async function* tool() {
    yield { type: 'message_start', message: { id: 'tool-1', usage: { input_tokens: 6, output_tokens: 0 } } };
    yield { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call-work', name, signature } };
    yield { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } };
    yield { type: 'content_block_stop', index: 0 };
    yield { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } };
    yield { type: 'message_stop' };
  };
}
