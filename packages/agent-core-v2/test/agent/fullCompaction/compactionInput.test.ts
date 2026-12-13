import { describe, expect, it } from 'vitest';

import type { ContextMessage } from '#/agent/contextMemory/types';
import { estimateTokens, estimateTokensForMessage } from '#/kosong/contract/tokens';
import {
  condenseOversizedBodies,
  dropLeadingExchange,
  planLeadingDrop,
  reduceCompactionInput,
} from '#/agent/fullCompaction/compactionInput';

function userMessage(text: string): ContextMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    toolCalls: [],
    origin: { kind: 'user' },
  };
}

function assistantMessage(text: string): ContextMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    toolCalls: [],
  };
}

function toolMessage(text: string, toolCallId = 'call_a'): ContextMessage {
  return {
    role: 'tool',
    content: [{ type: 'text', text }],
    toolCalls: [],
    toolCallId,
  };
}

function summaryMessage(text: string): ContextMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    toolCalls: [],
    origin: { kind: 'compaction_summary' },
  };
}

function textOf(message: ContextMessage | undefined): string {
  return message?.content.map((part) => (part.type === 'text' ? part.text : '')).join('') ?? '';
}

describe('condenseOversizedBodies', () => {
  it('shrinks oversized tool output with head, omission marker, and tail', () => {
    const body = `HEAD-${'x'.repeat(20_000)}-TAIL`;
    const messages = [userMessage('short prompt'), toolMessage(body)];

    const result = condenseOversizedBodies(messages, 400, estimateTokensForMessage, estimateTokens);

    expect(result.changed).toBe(true);
    const condensed = textOf(result.messages[1]);
    expect(condensed.startsWith('HEAD-')).toBe(true);
    expect(condensed.endsWith('-TAIL')).toBe(true);
    expect(condensed).toContain('characters omitted here during compaction input preparation');
    expect(condensed).toContain('the full output remains in session history');
    expect(condensed.length).toBeLessThan(body.length / 2);
  });

  it('counts complete Unicode scalars at head and tail cuts including the omission marker in the budget', () => {
    for (const trailing of [79, 67]) {
      const body = `${'🔍'.repeat(500)}${'尾'.repeat(trailing)}`;
      const result = reduceCompactionInput([toolMessage(body)], 200, estimateTokensForMessage, estimateTokens);
      expect(result.kind).toBe('condense');
      const condensed = textOf(result.messages[0]);
      expect(condensed.isWellFormed()).toBe(true);
      expect(condensed.startsWith('🔍')).toBe(true);
      expect(condensed.endsWith('尾')).toBe(true);
      expect(condensed).toContain('characters omitted');
      expect(estimateTokensForMessage(result.messages[0]!)).toBeLessThanOrEqual(200);
    }
  });

  it('never mutates the input messages or their parts', () => {
    const body = `start ${'y'.repeat(10_000)} end`;
    const original = toolMessage(body);
    const messages = [original];

    const result = condenseOversizedBodies(messages, 300, estimateTokensForMessage, estimateTokens);

    expect(result.changed).toBe(true);
    expect(original.content[0]).toMatchObject({ type: 'text', text: body });
    expect(result.messages[0]).not.toBe(original);
    expect(result.messages[0]!.content[0]).not.toBe(original.content[0]);
  });

  it('leaves user-origin input messages untouched even when oversized', () => {
    const body = `user paste ${'z'.repeat(20_000)}`;
    const messages = [userMessage(body), toolMessage('small result')];

    const result = condenseOversizedBodies(messages, 400, estimateTokensForMessage, estimateTokens);

    expect(textOf(result.messages[0])).toBe(body);
  });

  it('condenses prior compaction summaries together with tool output', () => {
    const summaryBody = `SUMMARY-HEAD ${'s'.repeat(8_000)} SUMMARY-TAIL`;
    const messages = [summaryMessage(summaryBody)];

    const result = condenseOversizedBodies(messages, 300, estimateTokensForMessage, estimateTokens);

    expect(result.changed).toBe(true);
    expect(textOf(result.messages[0])).toContain('characters omitted');
    expect(textOf(result.messages[0]).startsWith('SUMMARY-HEAD')).toBe(true);
  });

  it('shrinks the largest bodies first', () => {
    const large = `L${'a'.repeat(8_000)}`;
    const medium = `M${'b'.repeat(2_000)}`;
    const messages = [toolMessage(medium, 'call_m'), toolMessage(large, 'call_l')];
    const target = Math.ceil(estimateTokensForMessage(toolMessage(large, 'call_l')) / 2);

    const result = condenseOversizedBodies(messages, target, estimateTokensForMessage, estimateTokens);

    expect(textOf(result.messages[1])).toContain('characters omitted');
  });

  it('reports no change when everything already fits', () => {
    const messages = [userMessage('short'), toolMessage('also short')];

    const result = condenseOversizedBodies(messages, 100_000, estimateTokensForMessage, estimateTokens);

    expect(result.changed).toBe(false);
    expect(result.messages).toBe(messages);
  });
});

describe('planLeadingDrop', () => {
  it('drops exactly one leading exchange for small inputs', () => {
    const messages = [
      userMessage('first'),
      assistantMessage('second'),
      userMessage('third'),
    ];

    const result = planLeadingDrop(messages, 1, estimateTokensForMessage, estimateTokens);

    expect(result.droppedCount).toBe(1);
    expect(textOf(result.messages[0])).toBe('second');
  });

  it('drops leading orphaned tool results with the first message', () => {
    const messages = [
      assistantMessage('batch header'),
      toolMessage('result one', 'call_one'),
      toolMessage('result two', 'call_two'),
      userMessage('next'),
    ];

    const reduced = dropLeadingExchange(messages);

    expect(reduced).toHaveLength(1);
    expect(textOf(reduced[0])).toBe('next');
  });

  it.each([1, 8])('retains the last indivisible tool exchange with %i results', (count) => {
    const messages = [assistantMessage('calls'), ...Array.from({ length: count }, (_, i) => toolMessage('result', `call_${i}`))];
    const result = reduceCompactionInput(messages, 1, estimateTokensForMessage, estimateTokens);
    expect(result.kind).toBe('none');
    expect(result.messages).toEqual(messages);
  });

  it('sheds toward the target for larger inputs instead of a single exchange', () => {
    const messages = Array.from({ length: 20 }, (_, i) => assistantMessage(`bulk ${i} ${'x'.repeat(400)}`));
    const total = messages.reduce((sum, message) => sum + estimateTokensForMessage(message), 0);
    const target = Math.floor(total / 4);

    const result = planLeadingDrop(messages, target, estimateTokensForMessage, estimateTokens);

    expect(result.droppedCount).toBeGreaterThan(1);
    const remaining = result.messages.reduce((sum, message) => sum + estimateTokensForMessage(message), 0);
    expect(remaining).toBeLessThan(total);
  });

  it('refuses to destroy a leading unit that condensation can still shrink', () => {
    const hugeBody = `HUGE ${'h'.repeat(40_000)}`;
    const messages = [
      toolMessage(hugeBody, 'call_big'),
      ...Array.from({ length: 15 }, (_, i) => assistantMessage(`small ${i}`)),
    ];

    const result = planLeadingDrop(messages, 1, estimateTokensForMessage, estimateTokens);

    expect(result.droppedCount).toBe(0);
  });
});

describe('reduceCompactionInput', () => {
  it('condenses before dropping so information survives', () => {
    const body = `KEEP-HEAD ${'k'.repeat(20_000)} KEEP-TAIL`;
    const messages = [
      userMessage('first'),
      toolMessage(body, 'call_big'),
      ...Array.from({ length: 12 }, (_, i) => assistantMessage(`small ${i}`)),
    ];

    const result = reduceCompactionInput(messages, 500, estimateTokensForMessage, estimateTokens);

    expect(result.kind).toBe('condense');
    expect(result.droppedCount).toBe(0);
    expect(textOf(result.messages[1])).toContain('KEEP-HEAD');
    expect(textOf(result.messages[1])).toContain('characters omitted');
  });

  it('falls back to dropping when nothing is condensable', () => {
    const messages = [
      userMessage('first'),
      userMessage('second'),
      userMessage('third'),
    ];

    const result = reduceCompactionInput(messages, 1, estimateTokensForMessage, estimateTokens);

    expect(result.kind).toBe('drop');
    expect(result.droppedCount).toBe(1);
  });

  it('reports none when neither lever can change the input', () => {
    const messages = [userMessage('only message left')];

    const result = reduceCompactionInput(messages, 1, estimateTokensForMessage, estimateTokens);

    expect(result.kind).toBe('none');
    expect(result.messages).toBe(messages);
  });
});
