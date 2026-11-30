import { describe, expect, it, vi } from 'vitest';

import {
  applyContextCompactionRecord,
  computeUndoCut,
  isFullyUndoable,
} from '#/agent/contextMemory/contextOps';
import {
  createContextTranscriptReducer,
  reduceContextTranscript,
  type ContextTranscript,
} from '#/agent/contextMemory/contextTranscript';
import {
  foldAppendMessage,
  foldLoopEvent,
  resetFold,
  type LoopRecordedEvent,
} from '#/agent/contextMemory/loopEventFold';
import type { ContextMessage, PromptOrigin } from '#/agent/contextMemory/types';
import { createWireContextProjection } from '#/agent/contextMemory/wireContextProjection';
import { estimateTokensForMessages } from '#/kosong/contract/tokens';
import type { WireRecord } from '#/wire/record';

function userMessage(text: string, origin?: PromptOrigin): ContextMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    toolCalls: [],
    ...(origin === undefined ? {} : { origin }),
  };
}

function assistantMessage(text: string): ContextMessage {
  return { role: 'assistant', content: [{ type: 'text', text }], toolCalls: [] };
}

function appendMessage(message: ContextMessage): WireRecord {
  return { type: 'context.append_message', message };
}

function loopEvent(event: LoopRecordedEvent): WireRecord {
  return { type: 'context.append_loop_event', event };
}

function assistantStep(uuid: string, text: string): WireRecord[] {
  return [
    loopEvent({ type: 'step.begin', uuid }),
    loopEvent({ type: 'content.part', stepUuid: uuid, part: { type: 'text', text } }),
    loopEvent({ type: 'step.end', uuid }),
  ];
}

function compaction(
  summary: string,
  compactedCount: number,
  keptUserMessageCount?: number,
  keptHeadUserMessageCount?: number,
  appendedInjectionCount?: number,
): WireRecord {
  return {
    type: 'context.apply_compaction',
    summary,
    contextSummary: `prefixed ${summary}`,
    compactedCount,
    tokensBefore: 1000,
    tokensAfter: 100,
    ...(keptUserMessageCount === undefined ? {} : { keptUserMessageCount }),
    ...(keptHeadUserMessageCount === undefined ? {} : { keptHeadUserMessageCount }),
    ...(appendedInjectionCount === undefined ? {} : { appendedInjectionCount }),
  };
}

function undo(count: number): WireRecord {
  return { type: 'context.undo', count };
}

function texts(result: ContextTranscript): string[] {
  return result.entries.map((m) =>
    m.content.map((p) => (p.type === 'text' ? p.text : `[${p.type}]`)).join(''),
  );
}

describe('reduceContextTranscript', () => {
  it('builds the transcript from append_message and loop events', () => {
    const result = reduceContextTranscript([
      appendMessage(userMessage('u1')),
      ...assistantStep('s1', 'a1'),
    ]);
    expect(texts(result)).toEqual(['u1', 'a1']);
    expect(result.entries.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(result.entries[1]?.source?.stepId).toBe('s1');
    expect(result.foldedLength).toBe(2);
  });

  it('appends native history without projecting or scanning accumulated messages', () => {
    const reducer = createContextTranscriptReducer();
    reducer.add(appendMessage({ ...userMessage('seed'), id: 'seed', providerMessageId: 'seed' }));
    let historyReads = 0;
    Object.defineProperty(reducer.result().logicalEntries[0]!, 'role', {
      get: () => { historyReads++; return 'user'; },
    });
    const native = Array.from({ length: 512 }, (_, index) => [
      appendMessage({ ...userMessage(`user ${index}`), id: `native-${index}` }),
      appendMessage(assistantMessage(`answer ${index}`)),
    ]).flat();
    const providers = Array.from({ length: 16 }, (_, index) => appendMessage({
      ...userMessage(`remote ${index}`), id: `remote-${index}`, providerMessageId: `remote-${index}`,
    }));
    const map = vi.spyOn(Array.prototype, 'map');
    let nativeReads = -1;
    let providerReads = -1;
    let projections = -1;
    try {
      for (const record of native) reducer.add(record);
      nativeReads = historyReads;
      for (const record of providers) reducer.add(record);
      providerReads = historyReads;
      projections = map.mock.calls.length;
    } finally {
      map.mockRestore();
    }
    expect(nativeReads).toBe(0);
    expect(providerReads).toBe(16);
    expect(projections).toBe(0);
    expect(reducer.result().foldedLength).toBe(1041);
  });

  it('compaction keeps the transcript and tracks the collapsed logical view', () => {
    const result = reduceContextTranscript([
      appendMessage(userMessage('u1')),
      ...assistantStep('s1', 'a1'),
      appendMessage(userMessage('u2')),
      ...assistantStep('s2', 'a2'),
      compaction('SUM', 4),
      appendMessage(userMessage('u3')),
    ]);
    expect(texts(result)).toEqual(['u1', 'a1', 'u2', 'a2', 'prefixed SUM', 'u3']);
    expect(result.entries[4]!.origin).toEqual({ kind: 'compaction_summary' });
    expect(result.entries[4]!.role).toBe('user');
    expect(result.foldedLength).toBe(2);
  });

  it('derives foldedLength through the live compaction projection', () => {
    const result = reduceContextTranscript([
      appendMessage(userMessage('u1')),
      appendMessage(userMessage('u2')),
      appendMessage(userMessage('u3')),
      compaction('SUM', 3, 1),
      appendMessage(userMessage('u4')),
    ]);
    expect(result.foldedLength).toBe(5);
  });

  it('does not synthesize an elision marker for a small compacted prefix', () => {
    const result = reduceContextTranscript([
      appendMessage(userMessage('u1')),
      appendMessage(userMessage('u2')),
      ...assistantStep('s1', 'a1'),
      compaction('SUM', 3, 2, 1),
    ]);
    expect(result.foldedLength).toBe(3);
  });

  it('includes an elision marker in the logical length for an oversized prefix', () => {
    const result = reduceContextTranscript([
      appendMessage(userMessage(`u1 ${'x'.repeat(40_000)}`)),
      appendMessage(userMessage(`u2 ${'x'.repeat(40_000)}`)),
      appendMessage(userMessage(`u3 ${'x'.repeat(40_000)}`)),
      compaction('SUM', 3, 2, 1),
    ]);

    expect(result.foldedLength).toBe(5);
    expect(result.entries.some((message) => message.origin?.kind === 'injection')).toBe(true);
  });

  it('carries the originating wire record time per entry', () => {
    const result = reduceContextTranscript([
      { type: 'context.append_message', message: userMessage('u1'), time: 100 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', uuid: 'st1' }, time: 200 },
      {
        type: 'context.append_loop_event',
        event: { type: 'tool.call', stepUuid: 'st1', toolCallId: 'c1', name: 'Bash' },
        time: 210,
      },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'tool.result',
          toolCallId: 'c1',
          result: { output: 'ok', isError: false },
        },
        time: 220,
      },
      { type: 'context.append_loop_event', event: { type: 'step.end', uuid: 'st1' }, time: 230 },
      { type: 'context.append_message', message: userMessage('u2') },
    ]);

    expect(result.entries.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(result.times).toEqual([100, 200, 220, undefined]);
  });

  it('preserves the pre-compaction assistant reply after a later undo', () => {
    const result = reduceContextTranscript([
      appendMessage(userMessage('message A')),
      appendMessage(assistantMessage('reply A')),
      compaction('summary text', 2, 1),
      appendMessage(userMessage('message B')),
      appendMessage(assistantMessage('reply B')),
      undo(1),
    ]);
    expect(texts(result)).toEqual(['message A', 'reply A', 'prefixed summary text']);
    expect(result.entries.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(result.foldedLength).toBe(2);
  });

  it('undo without compaction keeps the earlier exchange intact', () => {
    const result = reduceContextTranscript([
      appendMessage(userMessage('message A')),
      appendMessage(assistantMessage('reply A')),
      appendMessage(userMessage('message B')),
      appendMessage(assistantMessage('reply B')),
      undo(1),
    ]);
    expect(texts(result)).toEqual(['message A', 'reply A']);
  });

  it('removes a pre-anchor image compression reminder owned by the undone prompt', () => {
    const result = reduceContextTranscript([
      appendMessage(
        userMessage('compressed image', {
          kind: 'injection',
          variant: 'image_compression',
          ownerPromptId: 'prompt-1',
        }),
      ),
      appendMessage({ ...userMessage('undo me', { kind: 'user' }), id: 'prompt-1' }),
      appendMessage(assistantMessage('undone answer')),
      undo(1),
      appendMessage(userMessage('keep me', { kind: 'user' })),
      appendMessage(assistantMessage('kept answer')),
    ]);

    expect(texts(result)).toEqual(['keep me', 'kept answer']);
  });

  it('undo removes the logical tail without crossing a compaction summary', () => {
    const result = reduceContextTranscript([
      appendMessage(userMessage('old')),
      compaction('SUM', 1, 1),
      appendMessage(userMessage('recent')),
      appendMessage(assistantMessage('answer')),
      undo(1),
    ]);
    expect(texts(result)).toEqual(['old', 'prefixed SUM']);
    expect(result.foldedLength).toBe(2);
  });

  it('clear keeps prior transcript entries but resets the folded view', () => {
    const result = reduceContextTranscript([
      appendMessage(userMessage('u1')),
      appendMessage(userMessage('u2')),
      { type: 'context.clear' },
      appendMessage(userMessage('u3')),
    ]);
    expect(texts(result)).toEqual(['u1', 'u2', 'u3']);
    expect(result.foldedLength).toBe(1);
  });

  it('undo does not cross a clear floor', () => {
    const result = reduceContextTranscript([
      appendMessage(userMessage('u1')),
      { type: 'context.clear' },
      appendMessage(userMessage('u2')),
      appendMessage(assistantMessage('a2')),
      undo(1),
    ]);
    expect(texts(result)).toEqual(['u1']);
    expect(result.foldedLength).toBe(0);
  });

  it('folds tool calls and results from loop events', () => {
    const result = reduceContextTranscript([
      appendMessage(userMessage('q')),
      loopEvent({ type: 'step.begin', uuid: 's1' }),
      loopEvent({ type: 'content.part', stepUuid: 's1', part: { type: 'text', text: 'hi' } }),
      loopEvent({
        type: 'tool.call',
        stepUuid: 's1',
        toolCallId: 'call_1',
        name: 'Bash',
        args: { command: 'echo hi' },
      }),
      loopEvent({ type: 'tool.result', toolCallId: 'call_1', result: { output: 'hi' } }),
      loopEvent({ type: 'step.end', uuid: 's1' }),
    ]);
    expect(result.entries.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    expect(result.entries[1]!.toolCalls).toHaveLength(1);
    expect(result.entries[1]!.toolCalls[0]!.id).toBe('call_1');
    expect(result.entries[2]!.toolCallId).toBe('call_1');
    expect(result.foldedLength).toBe(3);
  });

  it('drops an output-free assistant at step.end, mirroring the live fold', () => {
    const result = reduceContextTranscript([
      appendMessage(userMessage('q')),
      loopEvent({ type: 'step.begin', uuid: 's1' }),
      loopEvent({ type: 'content.part', stepUuid: 's1', part: { type: 'think', think: '' } }),
      loopEvent({ type: 'step.end', uuid: 's1' }),
    ]);
    expect(result.entries.map((m) => m.role)).toEqual(['user']);
    expect(result.foldedLength).toBe(1);
  });

  it('drops a failed signed-thinking shell before retry while preserving intentional and user-interrupted thinking', () => {
    const reducer = createContextTranscriptReducer();
    reducer.add(appendMessage(userMessage('q')));
    for (const record of [
      loopEvent({ type: 'step.begin', uuid: 'failed' }),
      loopEvent({ type: 'content.part', stepUuid: 'failed', part: { type: 'think', think: '', encrypted: 'failed-signature' } }),
      loopEvent({ type: 'step.end', uuid: 'failed', finishReason: 'error' }),
    ]) reducer.add(record);
    expect(reducer.result().entries.map((message) => message.role)).toEqual(['user']);
    expect(reducer.result().logicalEntries.map((message) => message.role)).toEqual(['user']);
    for (const finishReason of ['other', 'interrupted']) {
      reducer.add(loopEvent({ type: 'step.begin', uuid: finishReason }));
      reducer.add(loopEvent({ type: 'content.part', stepUuid: finishReason, part: { type: 'think', think: 'plan', encrypted: finishReason } }));
      reducer.add(loopEvent({ type: 'step.end', uuid: finishReason, finishReason }));
    }
    expect(reducer.result().entries).toMatchObject([
      { role: 'user' },
      { role: 'assistant', content: [{ encrypted: 'other' }] },
      { role: 'assistant', partial: true, content: [{ encrypted: 'interrupted' }] },
    ]);
  });

  it('drops a failed attempt left open when the retry begins', () => {
    const result = reduceContextTranscript([
      appendMessage(userMessage('q')),
      loopEvent({ type: 'step.begin', uuid: 's1' }),
      loopEvent({ type: 'step.begin', uuid: 's2' }),
      loopEvent({ type: 'content.part', stepUuid: 's2', part: { type: 'text', text: 'recovered' } }),
      loopEvent({ type: 'step.end', uuid: 's2' }),
    ]);
    expect(result.entries.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(texts(result)).toEqual(['q', 'recovered']);
    expect(result.foldedLength).toBe(2);
  });

  it('keeps settled steps that carry any sendable output', () => {
    const result = reduceContextTranscript([
      appendMessage(userMessage('q')),
      loopEvent({ type: 'step.begin', uuid: 's1' }),
      loopEvent({ type: 'content.part', stepUuid: 's1', part: { type: 'think', think: 'real' } }),
      loopEvent({ type: 'step.end', uuid: 's1' }),
      loopEvent({ type: 'step.begin', uuid: 's2' }),
      loopEvent({
        type: 'content.part',
        stepUuid: 's2',
        part: { type: 'think', think: '', encrypted: 'sig' },
      }),
      loopEvent({ type: 'step.end', uuid: 's2' }),
      loopEvent({ type: 'step.begin', uuid: 's3' }),
      loopEvent({ type: 'content.part', stepUuid: 's3', part: { type: 'think', think: '' } }),
      loopEvent({ type: 'content.part', stepUuid: 's3', part: { type: 'text', text: 'answer' } }),
      loopEvent({ type: 'step.end', uuid: 's3' }),
    ]);
    expect(result.entries.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant', 'assistant']);
    expect(result.foldedLength).toBe(4);
  });
});

describe('live fold parity', () => {
  function foldLive(records: WireRecord[]): readonly ContextMessage[] {
    let state: readonly ContextMessage[] = [];
    for (const record of records) {
      switch (record.type) {
        case 'context.append_message':
          state = foldAppendMessage(state, record['message'] as ContextMessage);
          break;
        case 'context.append_loop_event':
          state = foldLoopEvent(state, record['event'] as LoopRecordedEvent);
          break;
        case 'context.apply_compaction':
          state = applyContextCompactionRecord(state, record);
          break;
        case 'context.undo': {
          const count = record['count'] as number;
          const cut = computeUndoCut(state, count);
          if (isFullyUndoable(cut, count)) state = resetFold(state.slice(0, cut.cutIndex));
          break;
        }
        case 'context.clear':
          state = state.length === 0 ? state : resetFold([]);
          break;
      }
    }
    return state;
  }

  function comparable(messages: readonly ContextMessage[]): unknown {
    return messages.map((m) => ({
      role: m.role,
      content: m.content,
      toolCalls: m.toolCalls,
      toolCallId: m.toolCallId,
      isError: m.isError,
      note: m.note,
    }));
  }

  it('matches the live folded view message-for-message on a plain stream', () => {
    const records: WireRecord[] = [
      appendMessage(userMessage('u1')),
      loopEvent({ type: 'step.begin', uuid: 's1' }),
      loopEvent({ type: 'content.part', stepUuid: 's1', part: { type: 'text', text: 'a1' } }),
      loopEvent({
        type: 'tool.call',
        stepUuid: 's1',
        toolCallId: 'c1',
        name: 'Bash',
        args: { command: 'echo hi' },
      }),
      appendMessage(userMessage('inj', { kind: 'injection', variant: 'test' })),
      loopEvent({
        type: 'tool.result',
        toolCallId: 'c1',
        result: { output: 'hi', isError: false, note: '<system>note</system>' },
      }),
      loopEvent({ type: 'step.end', uuid: 's1' }),
      loopEvent({ type: 'step.begin', uuid: 's2' }),
      loopEvent({ type: 'content.part', stepUuid: 's2', part: { type: 'think', think: '' } }),
      loopEvent({ type: 'step.end', uuid: 's2' }),
      loopEvent({ type: 'step.begin', uuid: 's3' }),
      loopEvent({ type: 'step.begin', uuid: 's4' }),
      loopEvent({ type: 'content.part', stepUuid: 's4', part: { type: 'text', text: 'recovered' } }),
      loopEvent({ type: 'step.end', uuid: 's4' }),
      appendMessage(userMessage('u2')),
    ];
    const live = foldLive(records);
    const transcript = reduceContextTranscript(records);
    expect(comparable(transcript.entries)).toEqual(comparable(live));
    expect(transcript.entries.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'user',
      'assistant',
      'user',
    ]);
    expect(transcript.foldedLength).toBe(live.length);
  });

  it('tracks the live context length across compaction', () => {
    const records: WireRecord[] = [
      appendMessage(userMessage('u1')),
      ...assistantStep('s1', 'a1'),
      appendMessage(userMessage('u2')),
      ...assistantStep('s2', 'a2'),
      compaction('SUM', 4, 2),
      appendMessage(userMessage('u3')),
      ...assistantStep('s3', 'a3'),
    ];
    const live = foldLive(records);
    const transcript = reduceContextTranscript(records);
    expect(live).toHaveLength(5);
    expect(transcript.foldedLength).toBe(live.length);
    expect(transcript.logicalEntries).toHaveLength(transcript.foldedLength);
    expect(comparable(transcript.logicalEntries)).toEqual(comparable(live));
    expect(transcript.logicalEntries[2]!.origin).toEqual(live[2]!.origin);
    expect(live[2]!.origin).toEqual({ kind: 'compaction_summary' });
  });

  it('tracks a modern partial compaction with an assistant and tool tail', () => {
    const records: WireRecord[] = [
      appendMessage(userMessage('old user')),
      appendMessage(assistantMessage('old assistant')),
      appendMessage(userMessage('recent user')),
      loopEvent({ type: 'step.begin', uuid: 's2' }),
      loopEvent({ type: 'tool.call', stepUuid: 's2', toolCallId: 'c1', name: 'Bash' }),
      loopEvent({ type: 'tool.result', toolCallId: 'c1', result: { output: 'done' } }),
      loopEvent({ type: 'step.end', uuid: 's2' }),
      appendMessage(userMessage('stale injection', { kind: 'injection', variant: 'test' })),
      compaction('SUM', 2, 1),
    ];
    const live = foldLive(records);
    const transcript = reduceContextTranscript(records);

    expect(live.map((message) => message.role)).toEqual([
      'user',
      'user',
      'user',
      'assistant',
      'tool',
    ]);
    expect(texts(transcript)).toEqual([
      'old user',
      'old assistant',
      'recent user',
      '',
      'done',
      'prefixed SUM',
    ]);
    expect(transcript.foldedLength).toBe(live.length);
  });

  it('undo removes a modern partial tail recorded before the summary', () => {
    const records: WireRecord[] = [
      appendMessage(userMessage('old user')),
      appendMessage(assistantMessage('old assistant')),
      appendMessage(userMessage('recent user')),
      loopEvent({ type: 'step.begin', uuid: 's2' }),
      loopEvent({ type: 'tool.call', stepUuid: 's2', toolCallId: 'c1', name: 'Bash' }),
      loopEvent({ type: 'tool.result', toolCallId: 'c1', result: { output: 'done' } }),
      loopEvent({ type: 'step.end', uuid: 's2' }),
      compaction('SUM', 2, 1),
      undo(1),
    ];
    const live = foldLive(records);
    const transcript = reduceContextTranscript(records);

    expect(texts(transcript)).toEqual(['old user', 'old assistant', 'prefixed SUM']);
    expect(transcript.foldedLength).toBe(live.length);
    expect(live.map((message) => message.role)).toEqual(['user', 'user']);
    expect(live[1]?.origin?.kind).toBe('compaction_summary');
  });

  it('keeps a raw open frame while matching the compacted logical view', () => {
    const records: WireRecord[] = [
      appendMessage(userMessage('u1')),
      ...assistantStep('s1', 'a1'),
      loopEvent({ type: 'step.begin', uuid: 's2' }),
      compaction('SUM', 3, 1),
      ...assistantStep('s3', 'a3'),
    ];
    const live = foldLive(records);
    const transcript = reduceContextTranscript(records);
    expect(live.map((m) => m.role)).toEqual(['user', 'user', 'assistant']);
    expect(texts(transcript)).toEqual(['u1', 'a1', '', 'prefixed SUM', 'a3']);
    expect(transcript.foldedLength).toBe(live.length);
  });

  it('keeps a raw pending tool exchange while matching the compacted logical view', () => {
    const records: WireRecord[] = [
      appendMessage(userMessage('u1')),
      loopEvent({ type: 'step.begin', uuid: 's2' }),
      loopEvent({ type: 'tool.call', stepUuid: 's2', toolCallId: 'c1', name: 'Bash' }),
      compaction('SUM', 2, 1),
      ...assistantStep('s3', 'a3'),
    ];
    const live = foldLive(records);
    const transcript = reduceContextTranscript(records);
    expect(transcript.entries.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
    expect(transcript.entries[1]!.toolCalls[0]?.id).toBe('c1');
    expect(transcript.foldedLength).toBe(live.length);
  });

  it('keeps legacy compaction recovery on the pre-settlement count', () => {
    const records: WireRecord[] = [
      appendMessage(userMessage('u1')),
      ...assistantStep('s1', 'a1'),
      loopEvent({ type: 'step.begin', uuid: 's2' }),
      compaction('SUM', 1),
      ...assistantStep('s3', 'a3'),
    ];
    const live = foldLive(records);
    const transcript = reduceContextTranscript(records);
    expect(live.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant', 'assistant']);
    expect(live[2]!.partial).toBe(true);
    expect(transcript.entries.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'assistant',
      'user',
      'assistant',
    ]);
    expect(transcript.foldedLength).toBe(live.length);
  });

  it('tracks live context length and transcript entries across compaction with appended injections', () => {
    const records: WireRecord[] = [
      appendMessage(userMessage('u1')),
      ...assistantStep('s1', 'a1'),
      appendMessage(userMessage('reminder', { kind: 'injection', variant: 'tool_update_pending' })),
      compaction('SUM', 2, 1, undefined, 1),
    ];
    const live = foldLive(records);
    const transcript = reduceContextTranscript(records);
    expect(live).toHaveLength(3);
    expect(live[2]!.origin).toEqual({ kind: 'injection', variant: 'tool_update_pending' });
    expect(transcript.entries.some((entry) => entry.origin?.kind === 'injection' && entry.origin.variant === 'tool_update_pending')).toBe(true);
    expect(transcript.foldedLength).toBe(live.length);
  });

  it('tracks the live context length across clear and undo', () => {
    const records: WireRecord[] = [
      appendMessage(userMessage('u1')),
      ...assistantStep('s1', 'a1'),
      { type: 'context.clear' },
      appendMessage(userMessage('u2')),
      ...assistantStep('s2', 'a2'),
      appendMessage(userMessage('u3')),
      ...assistantStep('s3', 'a3'),
      undo(1),
    ];
    const live = foldLive(records);
    const transcript = reduceContextTranscript(records);
    expect(comparable(live)).toEqual(comparable(transcript.entries.slice(-2)));
    expect(transcript.foldedLength).toBe(live.length);
  });

  it('removes injections owned by every removed prompt on multi-turn undo, matching the live view', () => {
    const records: WireRecord[] = [
      appendMessage(
        userMessage('injA', {
          kind: 'injection',
          variant: 'image_compression',
          ownerPromptId: 'p1',
        }),
      ),
      appendMessage({ ...userMessage('u1', { kind: 'user' }), id: 'p1' }),
      ...assistantStep('s1', 'a1'),
      appendMessage(
        userMessage('injB', {
          kind: 'injection',
          variant: 'image_compression',
          ownerPromptId: 'p2',
        }),
      ),
      appendMessage({ ...userMessage('u2', { kind: 'user' }), id: 'p2' }),
      ...assistantStep('s2', 'a2'),
      undo(2),
    ];
    const live = foldLive(records);
    const transcript = reduceContextTranscript(records);
    expect(comparable(transcript.entries)).toEqual(comparable(live));
    expect(transcript.entries).toHaveLength(0);
    expect(transcript.foldedLength).toBe(live.length);
  });

  it('keeps the older prompt injection when the removed prompt reuses its id', () => {
    const records: WireRecord[] = [
      appendMessage(
        userMessage('injA', {
          kind: 'injection',
          variant: 'image_compression',
          ownerPromptId: 'shared',
        }),
      ),
      appendMessage({ ...userMessage('u1', { kind: 'user' }), id: 'shared' }),
      ...assistantStep('s1', 'a1'),
      appendMessage(
        userMessage('injB', {
          kind: 'injection',
          variant: 'image_compression',
          ownerPromptId: 'shared',
        }),
      ),
      appendMessage({ ...userMessage('u2', { kind: 'user' }), id: 'shared' }),
      ...assistantStep('s2', 'a2'),
      undo(1),
    ];
    const live = foldLive(records);
    const transcript = reduceContextTranscript(records);
    expect(texts(transcript)).toEqual(['injA', 'u1', 'a1']);
    expect(comparable(transcript.entries)).toEqual(comparable(live));
    expect(transcript.foldedLength).toBe(3);
  });

  it('revises split provider user text in both live and replayed context', () => {
    const first = { ...userMessage('hello ', { kind: 'unknown' }), id: 'remote-user', providerMessageId: 'remote-user' };
    const records = [appendMessage(first), ...assistantStep('s1', 'answer'), appendMessage({ ...first, content: [{ type: 'text' as const, text: 'hello world' }] })];
    const live = foldLive(records);
    const transcript = reduceContextTranscript(records);
    expect(texts(transcript)).toEqual(['hello world', 'answer']);
    expect(comparable(transcript.entries)).toEqual(comparable(live));
    expect(transcript.foldedLength).toBe(2);
  });

  it.each(['context.clear', 'context.undo'] as const)('does not revise removed provider history after %s', (type) => {
    const first = { ...userMessage('old ', { kind: 'unknown' }), id: 'remote-user', providerMessageId: 'remote-user' };
    const records: WireRecord[] = [appendMessage(first), ...assistantStep('s1', 'old answer'),
      type === 'context.undo' ? undo(1) : { type },
      appendMessage({ ...first, content: [{ type: 'text', text: 'fresh ' }] }),
      appendMessage({ ...first, content: [{ type: 'text', text: 'suffix' }] }),
    ];
    const live = foldLive(records);
    const transcript = reduceContextTranscript(records);
    expect(comparable(transcript.logicalEntries)).toEqual(comparable(live));
    expect(transcript.logicalEntries).toHaveLength(1);
    expect(transcript.logicalEntries[0]?.content).toEqual([{ type: 'text', text: 'fresh ' }, { type: 'text', text: 'suffix' }]);
    expect(texts(transcript)).toEqual(type === 'context.clear' ? ['old ', 'old answer', 'fresh suffix'] : ['fresh suffix']);
  });

  it('folds external.text into logical context and replaces that context on model switch', () => {
    const source = { connectionId: 'c1', clientName: 'kiki', sessionRef: 's', driver: 'external' as const };
    const result = reduceContextTranscript([
      appendMessage(userMessage('first user body')),
      {
        type: 'external.text',
        recordId: 'rec-2',
        turnId: 1,
        text: 'second user body',
        kind: 'user_excerpt',
        title: 'note',
        source,
      },
      { type: 'agent.model_switch', mode: 'direct', operationId: 'direct' },
    ]);
    expect(result.logicalEntries.map((message) => message.content)).toEqual([
      [{ type: 'text', text: 'first user body' }],
      [{ type: 'text', text: 'second user body' }],
    ]);
    expect(result.logicalEntries[1]).toMatchObject({
      role: 'user',
      toolCalls: [],
      origin: {
        kind: 'external_record',
        recordId: 'rec-2',
        recordKind: 'user_excerpt',
        title: 'note',
        ...source,
      },
      source: { ref: 'external.text:rec-2' },
    });
    const replaced = reduceContextTranscript([
      appendMessage(userMessage('first user body')),
      { type: 'agent.model_switch', mode: 'fresh', context: [userMessage('replacement body')] },
    ]);
    expect(replaced.logicalEntries.map((message) => message.content)).toEqual([[{ type: 'text', text: 'replacement body' }]]);
    expect(texts(replaced)).toEqual(['first user body']);
  });

  it('projects persisted runtime, permission, plan, and measured-plus-estimated status sizes', () => {
    const projection = createWireContextProjection();
    expect(projection.result()).toMatchObject({ permissionConfigured: false, contextTokens: { measured: 0, estimated: 0, 'measured+estimated': 0 } });
    const response = assistantMessage('Saved response');
    for (const record of [
      { type: 'runtime.set_binding', workspaceId: 'workspace-example', runtimeId: 'local' },
      { type: 'runtime.set_binding', workspaceId: 'workspace-example', runtimeId: 'remote-example' },
      { type: 'permission.set_mode', mode: 'manual' },
      { type: 'plan_mode.enter', id: 'plan-example' },
      appendMessage(userMessage('Saved user message')),
      { type: 'token_counting.measured', length: 1, tokens: 60 },
      appendMessage(response),
    ]) projection.add(record);
    const result = projection.result();
    expect(result).toMatchObject({
      runtimeBinding: { workspaceId: 'workspace-example', runtimeId: 'remote-example' },
      permissionMode: 'manual', permissionConfigured: true, planActive: true,
      contextTokens: {
        measured: 60,
        estimated: estimateTokensForMessages(result.transcript.logicalEntries),
        'measured+estimated': 60 + estimateTokensForMessages([response]),
      },
    });
    projection.add({ type: 'token_counting.rebased', length: 2, tokens: 12, measured: false });
    expect(projection.result().contextTokens).toMatchObject({ measured: 0, 'measured+estimated': 12 });
    projection.add({ type: 'plan_mode.exit', id: 'plan-example' });
    expect(projection.result().planActive).toBe(false);
  });

  it('retains the replacement-message plan checkpoint through edit and undo', () => {
    const projection = createWireContextProjection();
    projection.add(appendMessage(userMessage('Undo this turn')));
    projection.add({ type: 'plan_mode.enter', id: 'plan-example' });
    expect(projection.result().planActive).toBe(true);
    projection.add({ ...undo(1), replacementPrompt: {
      schemaVersion: 1, promptId: 'replacement', userMessageId: 'user-example', createdAt: '2026-01-01T00:00:00.000Z',
      message: userMessage('Replacement turn'), alreadyMaterialized: true, appendTiming: 'head', revision: 1, queueIndex: 0,
    } });
    expect(projection.result().planActive).toBe(false);
    projection.add({ type: 'plan_mode.enter', id: 'replacement-plan' });
    projection.add(undo(1));
    expect(projection.result().planActive).toBe(false);
  });

  it('keeps injections not owned by any removed prompt across undo', () => {
    const result = reduceContextTranscript([
      appendMessage(userMessage('note', { kind: 'injection', variant: 'test' })),
      appendMessage(userMessage('u1')),
      appendMessage(assistantMessage('a1')),
      undo(1),
    ]);
    expect(texts(result)).toEqual(['note']);
    expect(result.foldedLength).toBe(1);
  });

  it('rejects non-object and malformed wire records with storage.corrupted and ignores invalid undo counts', () => {
    expect(() => reduceContextTranscript([null as unknown as WireRecord])).toThrow(/Invalid wire record/);
    expect(() => reduceContextTranscript([42 as unknown as WireRecord])).toThrow(/Invalid wire record/);
    expect(() => reduceContextTranscript([{} as unknown as WireRecord])).toThrow(/Invalid wire record/);
    expect(() => reduceContextTranscript([{ type: 'context.append_message', message: null } as unknown as WireRecord])).toThrow(/malformed message/);
    expect(() => reduceContextTranscript([{ type: 'context.append_loop_event', event: null } as unknown as WireRecord])).toThrow(/malformed event/);
    expect(() => reduceContextTranscript([{ type: 'context.undo', count: 1, replacementPrompt: { promptId: 'p1' } } as unknown as WireRecord])).toThrow(/malformed replacementPrompt/);

    const preserved = reduceContextTranscript([
      appendMessage(userMessage('u1')),
      appendMessage(assistantMessage('a1')),
      { type: 'context.undo' } as unknown as WireRecord,
      { type: 'context.undo', count: 0 } as unknown as WireRecord,
      { type: 'context.undo', count: -1 } as unknown as WireRecord,
    ]);
    expect(texts(preserved)).toEqual(['u1', 'a1']);
  });
});
