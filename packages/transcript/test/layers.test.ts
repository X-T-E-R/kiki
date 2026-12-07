import { describe, expect, it } from 'vitest';

import { filterOpsForGrade, isAppendOnly, redactSnapshotForGrade } from '#/granularity/filterOps';
import { detachGrades, gradeFor, needsResetOnTransition } from '#/granularity/grade';
import { paginateTurns } from '#/pagination/paginate';
import { ViewRegistry } from '#/view/registry';
import {
  TranscriptFactReducer,
  type TranscriptFact,
  type TranscriptFactResult,
} from '#/facts/reducer';
import { TranscriptWireAdapter, type TranscriptWireRecord } from '#/facts/wireAdapter';
import { AgentTranscript } from '#/store/agentTranscript';
import { AgentTranscriptDraft } from '#/store/agentTranscriptDraft';
import {
  agentTranscriptSnapshotSchema,
  transcriptGradeSpecSchema,
  transcriptOperationSchema,
  transcriptOpsCatchupResponseSchema,
  transcriptOpsPayloadSchema,
  transcriptOpsQuerySchema,
  transcriptQuerySchema,
  transcriptResetPayloadSchema,
  transcriptResponseSchema,
  transcriptSubscribeV2PayloadSchema,
  transcriptTaskSchema,
} from '#/contract/schema';
import type { TranscriptItem } from '#/model/item';
import type { AgentTranscriptSnapshot, TranscriptOperation } from '#/ops/operation';

const idLabel = (i: TranscriptItem): string =>
  i.kind === 'turn' ? i.turnId : i.kind === 'marker' ? i.markerId : i.refId;

const turnOp = (n: number): TranscriptOperation => ({
  op: 'turn.upsert',
  turn: { kind: 'turn', turnId: `t${n}`, ordinal: n, state: 'running', origin: { kind: 'user' } },
});

const stepOp: TranscriptOperation = {
  op: 'step.upsert',
  turnId: 't1',
  step: { kind: 'step', stepId: 't1.1', turnId: 't1', ordinal: 1, state: 'running' },
};

const frameOp: TranscriptOperation = {
  op: 'frame.upsert',
  turnId: 't1',
  stepId: 't1.1',
  frame: { kind: 'text', frameId: 't1.1.f1', role: 'assistant', text: 'full' },
};

const appendOp: TranscriptOperation = {
  op: 'append',
  target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 't1.1.f1' },
  offset: 0,
  text: 'chunk',
};

const promptOp: TranscriptOperation = {
  op: 'prompt.upsert',
  prompt: { promptId: 'p1', status: 'queued', createdAt: '2026-07-22T00:00:00.000Z' },
};

describe('granularity', () => {
  const ops: TranscriptOperation[] = [
    turnOp(1),
    stepOp,
    frameOp,
    appendOp,
    promptOp,
    { op: 'meta.merge', meta: { activity: 'turn' } },
  ];

  it('off admits nothing', () => {
    expect(filterOpsForGrade('off', ops)).toEqual([]);
  });

  it('turn admits headers and global state only', () => {
    expect(filterOpsForGrade('turn', ops).map((op) => op.op)).toEqual([
      'turn.upsert',
      'prompt.upsert',
      'meta.merge',
    ]);
  });

  it('forwards tool count sets at turn grade', () => {
    const op = { op: 'tool.count.set', count: 7 } as const;
    expect(filterOpsForGrade('turn', [op])).toEqual([op]);
  });

  it('block admits step/frame upserts but no appends', () => {
    expect(filterOpsForGrade('block', ops).map((op) => op.op)).toEqual([
      'turn.upsert',
      'step.upsert',
      'frame.upsert',
      'prompt.upsert',
      'meta.merge',
    ]);
  });

  it('delta admits everything', () => {
    expect(filterOpsForGrade('delta', ops)).toHaveLength(ops.length);
  });

  it('gradeFor resolves agent override over wildcard default', () => {
    const spec = { '*': 'turn', main: 'delta' } as const;
    expect(gradeFor(spec, 'main')).toBe('delta');
    expect(gradeFor(spec, 'sub-1')).toBe('turn');
    expect(gradeFor(undefined, 'main')).toBe('off');
  });

  it('upgrade needs reset, downgrade does not', () => {
    expect(needsResetOnTransition('turn', 'delta')).toBe(true);
    expect(needsResetOnTransition('delta', 'turn')).toBe(false);
  });

  it('detachGrades writes explicit off so a wildcard default cannot resurrect the agent', () => {
    expect(detachGrades({ '*': 'delta' }, ['main'])).toEqual({ '*': 'delta', main: 'off' });
    expect(detachGrades({ '*': 'delta', main: 'turn' }, ['main'])).toEqual({
      '*': 'delta',
      main: 'off',
    });
  });

  it('detachGrades deletes a listed wildcard entry', () => {
    expect(detachGrades({ '*': 'delta', main: 'turn' }, ['*'])).toEqual({ main: 'turn' });
  });

  it('detachGrades collapses an all-off spec to undefined', () => {
    expect(detachGrades({ main: 'delta' }, ['main'])).toBeUndefined();
    expect(detachGrades({ '*': 'delta', main: 'off' }, ['*'])).toBeUndefined();
    expect(detachGrades(undefined, ['main'])).toBeUndefined();
  });

  it('append-only batches are volatile-safe', () => {
    expect(isAppendOnly([appendOp])).toBe(true);
    expect(isAppendOnly([appendOp, frameOp])).toBe(false);
  });

  it('redactSnapshotForGrade strips step detail below block, keeps it at block+', () => {
    const snapshot: AgentTranscriptSnapshot = {
      items: [
        {
          kind: 'turn',
          turnId: 't1',
          ordinal: 1,
          state: 'completed',
          origin: { kind: 'user' },
          prompt: 'hi',
          steps: [
            {
              kind: 'step',
              stepId: 't1.1',
              turnId: 't1',
              ordinal: 1,
              state: 'completed',
              frames: [{ kind: 'text', frameId: 't1.1.f1', role: 'assistant', text: 'body' }],
            },
          ],
        },
        { kind: 'marker', markerId: 'm1', marker: 'skill' },
      ],
      tasks: [],
      interactions: [
        {
          interactionId: 'appr-1',
          interactionKind: 'approval' as const,
          toolCallId: 'c1',
          state: 'pending' as const,
        },
      ],
      attachments: [
        { attachmentId: 'att_1', mediaType: 'image/png', source: { kind: 'url' as const, url: 'https://example.com/a.png' } },
      ],
      todos: [{ todoId: 'todo', items: [{ title: 'write tests', status: 'in_progress' as const }] }],
      prompts: [{ promptId: 'p1', status: 'running' as const, createdAt: '2026-07-22T00:00:00.000Z' }],
      toolCallCount: 3,
      meta: {},
    };
    const turnGrade = redactSnapshotForGrade('turn', snapshot);
    expect(turnGrade.interactions).toHaveLength(1);
    expect(turnGrade.attachments).toHaveLength(1);
    expect(turnGrade.todos).toHaveLength(1);
    expect(turnGrade.prompts).toHaveLength(1);
    expect(turnGrade.toolCallCount).toBe(3);
    const turn = turnGrade.items[0];
    expect(turn?.kind === 'turn' && turn.steps).toEqual([]);
    expect(turn?.kind === 'turn' && turn.prompt).toBe('hi');
    expect(turnGrade.items[1]?.kind).toBe('marker');
    expect(redactSnapshotForGrade('block', snapshot)).toBe(snapshot);
    expect(redactSnapshotForGrade('delta', snapshot)).toBe(snapshot);
  });
});

describe('paginateTurns', () => {
  const items: TranscriptItem[] = [
    { kind: 'marker', markerId: 'm0', marker: 'goal' },
    ...[1, 2, 3, 4, 5].flatMap((n): TranscriptItem[] => [
      {
        kind: 'turn',
        turnId: `t${n}`,
        ordinal: n,
        state: 'completed',
        origin: { kind: 'user' },
        steps: [],
      },
      { kind: 'marker', markerId: `m${n}`, marker: 'skill' },
    ]),
  ];

  it('default page is the newest N turns with trailing segment items', () => {
    const page = paginateTurns(items, { pageSize: 2 });
    expect(page.items.map(idLabel)).toEqual(['t4', 'm4', 't5', 'm5']);
    expect(page.hasMore).toBe(true);
  });

  it('before_turn pages toward older turns; head marker rides the oldest segment', () => {
    const page = paginateTurns(items, { beforeTurn: 't4', pageSize: 2 });
    expect(page.items.map(idLabel)).toEqual(['t2', 'm2', 't3', 'm3']);
    expect(page.hasMore).toBe(true);

    const oldest = paginateTurns(items, { beforeTurn: 't2', pageSize: 5 });
    expect(oldest.items[0]).toEqual({ kind: 'marker', markerId: 'm0', marker: 'goal' });
    expect(oldest.hasMore).toBe(false);
  });

  it('after_turn pages toward newer turns without the head unit', () => {
    const page = paginateTurns(items, { afterTurn: 't3', pageSize: 2 });
    expect(page.items.map(idLabel)).toEqual(['t4', 'm4', 't5', 'm5']);
    expect(page.hasMore).toBe(false);
  });

  it('keeps head non-turn items with the newest page when turns exactly fill it', () => {
    const page = paginateTurns(items, { pageSize: 5 });
    expect(page.items[0]).toEqual({ kind: 'marker', markerId: 'm0', marker: 'goal' });
    expect(page.items.map(idLabel)).toEqual(['m0', 't1', 'm1', 't2', 'm2', 't3', 'm3', 't4', 'm4', 't5', 'm5']);
    expect(page.hasMore).toBe(false);
  });

  it('returns a marker-only timeline as one page with nothing older', () => {
    const only = paginateTurns([{ kind: 'marker', markerId: 'm0', marker: 'goal' }], { pageSize: 3 });
    expect(only.items.map(idLabel)).toEqual(['m0']);
    expect(only.hasMore).toBe(false);
  });
});

describe('ViewRegistry', () => {
  it('dispatches on view ?? name, origin.kind and marker keys', () => {
    const registry = new ViewRegistry<string>({ fallbackTool: 'generic' });
    registry.registerTool('read', 'readRenderer');
    registry.registerTool('custom', 'customRenderer');
    registry.registerInput('cron', 'cronInput');
    registry.registerMarker('goal', 'goalMarker');

    expect(
      registry.resolveTool({ kind: 'tool', frameId: 'f', toolCallId: 'c1', name: 'Read', state: 'done' }),
    ).toBe('readRenderer');
    expect(
      registry.resolveTool({ kind: 'tool', frameId: 'f', toolCallId: 'c2', name: 'Custom', view: 'custom', state: 'running' }),
    ).toBe('customRenderer');
    expect(
      registry.resolveTool({ kind: 'tool', frameId: 'f', toolCallId: 'c3', name: 'Bash', state: 'running' }),
    ).toBe('generic');
    expect(registry.resolveInput({ kind: 'cron' })).toBe('cronInput');
    expect(registry.resolveInput({ kind: 'user' })).toBeUndefined();
    expect(registry.resolveMarker('goal')).toBe('goalMarker');
  });
});

describe('contract schemas', () => {
  it('normalizes legacy transcript cursors and emits epoch cursors with coverage', () => {
    expect(
      transcriptSubscribeV2PayloadSchema.parse({
        session_id: 's1',
        transcript: { '*': 'delta' },
        transcript_since: { main: 7, '*': { epoch: 'e1', seq: 3 } },
      }).transcript_since,
    ).toEqual({ main: { epoch: undefined, seq: 7 }, '*': { epoch: 'e1', seq: 3 } });
    expect(
      transcriptOpsQuerySchema.parse({
        agent_id: 'main',
        epoch: 'e1',
        since_seq: '7',
      }),
    ).toEqual({ agent_id: 'main', epoch: 'e1', since_seq: 7, grade: 'delta' });
    expect(
      transcriptOpsQuerySchema.safeParse({
        agent_id: '../main',
        since_seq: '0',
        grade: 'turn',
      }).success,
    ).toBe(false);
    const snapshot = {
      items: [],
      tasks: [],
      interactions: [],
      attachments: [],
      todos: [],
      prompts: [],
      meta: {},
    };
    const cursor = { epoch: 'e1', seq: 7 };
    const coverage = { kind: 'tail' as const, hasMoreOlder: false };
    expect(
      transcriptResetPayloadSchema.safeParse({
        session_id: 's1',
        agent_id: 'main',
        snapshot,
        grade: 'delta',
        coverage,
        cursor,
      }).success,
    ).toBe(true);
    expect(agentTranscriptSnapshotSchema.parse({ ...snapshot, toolCallCount: 7 }).toolCallCount).toBe(7);
    expect(
      agentTranscriptSnapshotSchema.safeParse({ ...snapshot, toolCallCount: -1 }).success,
    ).toBe(false);
    expect(
      agentTranscriptSnapshotSchema.parse({ ...snapshot, toolCallCount: undefined, toolCallCountKnown: false }).toolCallCountKnown,
    ).toBe(false);
    const invalidateCount = { op: 'tool.count.set', count: undefined } as const;
    expect(transcriptOperationSchema.safeParse(invalidateCount).success).toBe(true);
    expect(transcriptOperationSchema.safeParse({ op: 'tool.count.set', count: 0 }).success).toBe(true);
    expect(transcriptOperationSchema.safeParse({ op: 'tool.count.set', count: -1 }).success).toBe(false);
    expect(
      transcriptOpsPayloadSchema.safeParse({
        session_id: 's1',
        agent_id: 'main',
        ops: [],
        cursor,
        through_seq: 9,
      }).success,
    ).toBe(true);
    expect(
      transcriptOpsCatchupResponseSchema.safeParse({
        session_id: 's1',
        agent_id: 'main',
        epoch: 'e1',
        batches: [{ seq: 7, ops: [] }],
        through_seq: 9,
        complete: true,
      }).success,
    ).toBe(true);
  });

  it('roundtrips every op kind', () => {
    const ops: TranscriptOperation[] = [
      { op: 'reset', agentId: 'main', snapshot: { items: [], tasks: [], interactions: [], attachments: [], todos: [], prompts: [], meta: {}, hasMoreOlder: true } },
      turnOp(1),
      stepOp,
      frameOp,
      appendOp,
      { op: 'marker.upsert', item: { kind: 'marker', markerId: 'm1', marker: 'goal' } },
      { op: 'taskref.upsert', item: { kind: 'taskref', refId: 'r1', taskId: 'task1' } },
      { op: 'task.upsert', task: { taskId: 'task1', kind: 'shell', state: 'running', detached: false, outputTail: '' } },
      {
        op: 'interaction.upsert',
        interaction: { interactionId: 'appr-1', interactionKind: 'approval', toolCallId: 'c1', state: 'pending' },
      },
      {
        op: 'attachment.upsert',
        attachment: { attachmentId: 'att_1', mediaType: 'image/png', source: { kind: 'file', fileId: 'f1' } },
      },
      { op: 'todo.upsert', todo: { todoId: 'todo', items: [{ title: 'x', status: 'done' }] } },
      promptOp,
      { op: 'meta.merge', meta: { goal: { objective: 'x', status: 'active' } } },
      { op: 'items.remove', ids: ['t1'] },
    ];
    for (const op of ops) {
      expect(transcriptOperationSchema.parse(op)).toBeDefined();
    }
  });

  it('roundtrips ops carrying the extended wire detail', () => {
    const usage = { inputOther: 10, output: 5, inputCacheRead: 3, inputCacheCreation: 2 };
    const ops: TranscriptOperation[] = [
      {
        op: 'reset',
        agentId: 'main',
        snapshot: {
          items: [],
          tasks: [],
          interactions: [],
          attachments: [],
          todos: [],
          prompts: [
            {
              promptId: 'p1',
              status: 'completed',
              userMessageId: 'u1',
              content: [{ type: 'text', text: 'hi' }],
              createdAt: '2026-07-22T00:00:00.000Z',
              finishedAt: '2026-07-22T00:01:00.000Z',
              steeredAt: '2026-07-22T00:00:30.000Z',
            },
          ],
          meta: {
            agent: {
              model: 'k2',
              thinkingEffort: 'high',
              usage: { byModel: { k2: usage }, currentTurn: usage, total: usage },
              contextTokens: 1234,
              maxContextTokens: 128000,
              contextUsage: 0.01,
              permission: 'auto',
              phase: { kind: 'retrying', turnId: 1, step: 1, stepId: 't1.1', failedAttempt: 1, nextAttempt: 2, maxAttempts: 3, delayMs: 500, since: 1000 },
            },
          },
        },
      },
      {
        op: 'turn.upsert',
        turn: {
          kind: 'turn', turnId: 't1', ordinal: 1, state: 'failed', origin: { kind: 'user' },
          usage: { inputTokens: 12, outputTokens: 5, cachedTokens: 3 },
          durationMs: 1500,
          error: 'boom',
        },
      },
      {
        op: 'step.upsert',
        turnId: 't1',
        step: {
          kind: 'step', stepId: 't1.1', turnId: 't1', ordinal: 1, state: 'interrupted',
          usage,
          finishReason: 'stop',
          timing: {
            llmFirstTokenLatencyMs: 120,
            llmStreamDurationMs: 900,
            llmRequestBuildMs: 5,
            llmServerFirstTokenMs: 110,
            llmServerDecodeMs: 700,
            llmClientConsumeMs: 950,
          },
          retry: { failedAttempt: 1, nextAttempt: 2, maxAttempts: 3, delayMs: 500, errorName: 'RateLimit', errorMessage: 'slow down', statusCode: 429 },
          endReason: 'aborted',
          endMessage: 'user pressed escape',
        },
      },
      {
        op: 'frame.upsert',
        turnId: 't1',
        stepId: 't1.1',
        frame: {
          kind: 'tool', frameId: 't1.1.c1', toolCallId: 'c1', name: 'Bash', state: 'interrupted',
          inputText: '{"command":"ls',
          progress: { kind: 'progress', text: 'half', percent: 50, customKind: 'bar', customData: { x: 1 } },
          startedAt: '2026-08-31T00:00:00.000Z',
          endedAt: '2026-08-31T00:00:01.000Z',
        },
      },
      {
        op: 'task.upsert',
        task: {
          taskId: 'task1', kind: 'subagent', state: 'completed', detached: false, outputTail: '',
          resultSummary: 'scanned 12 files',
          error: 'partial failure',
          stateReason: 'waiting for input',
          usage,
        },
      },
      {
        op: 'meta.merge',
        meta: { agent: { model: 'k2', phase: { kind: 'ended', turnId: 1, reason: 'completed', durationMs: 1500, at: 2000 } } },
      },
    ];
    for (const op of ops) {
      expect(transcriptOperationSchema.parse(op)).toEqual(op);
    }
  });

  it('rejects mutually exclusive cursors and bad grades', () => {
    expect(() => transcriptGradeSpecSchema.parse({ '*': 'stream' })).toThrow();
    const ok = transcriptResponseSchema.safeParse({
      session_id: 's1',
      agent_id: 'main',
      items: [],
      has_more: false,
      tasks: [],
      interactions: [],
      attachments: [],
      todos: [],
      prompts: [],
      meta: {},
      agents: [{ agentId: 'main', type: 'main' }],
      pending_interactions: [],
      coverage: { kind: 'full', hasMoreOlder: false },
    });
    expect(ok.success).toBe(true);
    expect(transcriptResponseSchema.parse({ ...ok.data, coverage: { kind: 'unknown', hasMoreOlder: true } }).coverage).toEqual({ kind: 'unknown', hasMoreOlder: true });
    expect(transcriptResetPayloadSchema.safeParse({
      session_id: 's1', agent_id: 'main', snapshot: { items: [], tasks: [], interactions: [], attachments: [], todos: [], prompts: [], meta: {} },
      grade: 'turn', coverage: { kind: 'unknown', hasMoreOlder: true }, cursor: { seq: 0, epoch: 'e1' },
    }).success).toBe(true);
    expect(transcriptResponseSchema.safeParse({ ...ok.data, coverage: { kind: 'unknown', hasMoreOlder: false } }).success).toBe(false);
    expect(transcriptResponseSchema.parse({ ...ok.data, tool_call_count: 3 }).tool_call_count).toBe(3);
    expect(
      transcriptResponseSchema.safeParse({ ...ok.data, tool_call_count: -1 }).success,
    ).toBe(false);
    expect(
      transcriptResponseSchema.safeParse({
        ...ok.data,
        agents: [
          {
            agentId: 'external-child',
            type: 'independent',
            delegator: { kind: 'external', delegationId: 'delegation_test' },
          },
        ],
      }).success,
    ).toBe(true);
  });

  it('rejects path-hostile agent ids in the transcript query', () => {
    const base = { agent_id: 'main', before_turn: undefined, after_turn: undefined, page_size: undefined };
    expect(transcriptQuerySchema.safeParse({ ...base, agent_id: 'sub-1' }).success).toBe(true);
    expect(transcriptQuerySchema.safeParse({ ...base, agent_id: '01HF7YAT31J7SMRT1QXGJWKR8D' }).success).toBe(true);
    for (const hostile of ['../main', '..\\main', '..', 'a/b', 'a\\b', '.', 'a\0b', 'x'.repeat(200)]) {
      expect(transcriptQuerySchema.safeParse({ ...base, agent_id: hostile }).success).toBe(false);
    }
  });
});

describe('TranscriptWireAdapter', () => {
  const records: TranscriptWireRecord[] = [
    {
      type: 'turn.prompt',
      turnId: 0,
      promptId: 'prompt-1',
      input: [{ type: 'text', text: 'run it' }],
      origin: { kind: 'user' },
      time: 1_000,
    },
    {
      type: 'context.append_loop_event',
      event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
      time: 2_000,
    },
    {
      type: 'context.append_loop_event',
      event: {
        type: 'content.part',
        turnId: 0,
        stepUuid: 'step-1',
        uuid: 'part-a',
        part: { type: 'text', text: 'before' },
      },
      time: 3_000,
    },
    {
      type: 'context.append_loop_event',
      event: {
        type: 'tool.call',
        turnId: 0,
        stepUuid: 'step-1',
        uuid: 'part-tool',
        toolCallId: 'call-1',
        name: 'Bash',
        args: { command: 'pwd' },
      },
      time: 4_000,
    },
    {
      type: 'context.append_loop_event',
      event: {
        type: 'tool.result',
        toolCallId: 'call-1',
        result: { output: '/repo', isError: false },
      },
      time: 5_000,
    },
    {
      type: 'context.append_loop_event',
      event: {
        type: 'content.part',
        turnId: 0,
        stepUuid: 'step-1',
        uuid: 'part-b',
        part: { type: 'text', text: 'after' },
      },
      time: 6_000,
    },
    {
      type: 'context.append_loop_event',
      event: {
        type: 'step.end',
        turnId: 0,
        step: 1,
        uuid: 'step-1',
        usage: { inputOther: 2, output: 3, inputCacheRead: 4, inputCacheCreation: 5 },
      },
      time: 7_000,
    },
    { type: 'turn.ended', turnId: 0, reason: 'completed', time: 8_000 },
  ];

  const replay = (
    all: readonly TranscriptWireRecord[],
    agentId: string = 'main',
  ): AgentTranscript => {
    const transcript = new AgentTranscript(agentId);
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter(agentId, {
      turn: (turnId) => transcript.getTurn(turnId),
      tool: (toolCallId) => {
        for (const item of transcript.getItems()) {
          if (item.kind !== 'turn') continue;
          for (const step of item.steps) {
            const frame = step.frames.find(
              (candidate) => candidate.kind === 'tool' && candidate.toolCallId === toolCallId,
            );
            if (frame?.kind === 'tool') return { turnId: item.turnId, stepId: step.stepId, frame };
          }
        }
        return undefined;
      },
      task: (taskId) => transcript.getTask(taskId),
    });
    for (const record of all) reducer.apply(adapter.add(record));
    reducer.apply(adapter.finish());
    return transcript;
  };

  it('keeps source-addressed legacy identities stable across window extension and indexed replay', () => {
    const positioned: TranscriptWireRecord[] = [
      { type: 'turn.prompt', turnId: 7, input: [{ type: 'text', text: 'question' }] },
      { type: 'context.append_message', message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } },
    ];
    const identities = (prefix: number, indexed: boolean) => {
      const transcript = new AgentTranscript('main');
      const reducer = new TranscriptFactReducer(transcript);
      const adapter = new TranscriptWireAdapter('main');
      for (let index = 0; index < prefix; index += 1) adapter.add({ type: 'fixture.padding' });
      const factIds: string[] = [];
      for (let index = 0; index < positioned.length; index += 1) {
        const facts = adapter.add(positioned[index]!, {
          ordinal: indexed ? 100 + index : undefined, startByteOffset: 10_000 + index * 100, endByteOffset: 10_100 + index * 100,
        });
        factIds.push(...facts.map(fact => fact.factId));
        reducer.apply(facts);
      }
      const turn = transcript.getTurn('t7');
      return { factIds, messageId: turn?.message?.messageId, stepId: turn?.steps[0]?.stepId, frameId: turn?.steps[0]?.frames[0]?.frameId };
    };
    const expected = { factIds: ['wire:v2:b10000:turn.prompt', 'wire:v2:b10100:context.append_message'],
      messageId: 'legacy:v1:b10000:message', stepId: 'legacy:v1:b10100:step', frameId: 'legacy:v1:b10100:part0' };
    expect(identities(0, false)).toEqual(expected);
    expect(identities(13, false)).toEqual(expected);
    expect(identities(0, true)).toEqual(expected);
  });

  it.each([false, true])('projects truthful source coordinates with known absolute ordinal=%s', (indexed) => {
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter('main');
    const positioned: TranscriptWireRecord[] = records.map(record => record.type !== 'context.append_loop_event' ? record : {
      ...record, event: { ...(record['event'] as Record<string, unknown>), uuid: undefined },
    });
    positioned[1] = records[1]!;
    for (let index = 0; index < positioned.length; index += 1) reducer.apply(adapter.add(positioned[index]!, {
      ordinal: indexed ? 100 + index : undefined, startByteOffset: 10_000 + index * 100, endByteOffset: 10_100 + index * 100,
    }));
    reducer.apply(adapter.finish());
    const snapshot = agentTranscriptSnapshotSchema.parse(transcript.snapshot());
    const turn = snapshot.items.find(item => item.kind === 'turn');
    const tool = turn?.steps.flatMap(step => step.frames).find(frame => frame.kind === 'tool');
    expect(tool?.part?.provenance).toEqual(indexed
      ? { source: 'legacy-wire', recordOrdinal: 103 }
      : { source: 'legacy-wire', recordSpan: { startByteOffset: 10_300, endByteOffset: 10_400 } });
    expect(turn?.message?.provenance).toEqual({ source: 'engine' });
    expect(adapter.checkpoint().recordOrdinal).toBe((indexed ? 100 : 0) + positioned.length);
  });

  it('preserves user origin via metadata on turns and projected user frames', () => {
    const via = { client: 'example-client', channel: 'owner' as const };
    const transcript = replay([
      { type: 'turn.prompt', turnId: 0, promptId: 'p0', input: [{ type: 'text', text: 'prompt' }], origin: { kind: 'user', via }, time: 1_000 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-0' }, time: 1_100 },
      { type: 'context.append_message', message: { id: 'm0', role: 'user', origin: { kind: 'user', via }, content: [{ type: 'text', text: 'delivered' }] },
        delivery: { messageId: 'm0', turnId: 0, stepId: 'step-0', step: 1, origin: 'user' }, time: 1_200 },
    ]);
    expect(transcript.getTurn('t0')?.origin).toEqual({ kind: 'user', via, payload: { kind: 'user', via } });
    expect(transcript.getTurn('t0')?.steps.flatMap(step => step.frames)).toContainEqual(
      expect.objectContaining({ role: 'user', origin: { kind: 'user', via } }),
    );
  });

  it('omits hidden reasoning summaries and opaque detail records from cold frames', () => {
    const part = (uuid: string, value: Record<string, unknown>): TranscriptWireRecord => ({
      type: 'context.append_loop_event',
      event: { type: 'content.part', turnId: 0, stepUuid: 'step-1', uuid, part: value },
      time: 2_500,
    });
    const transcript = replay([
      ...records.slice(0, 3),
      part('primary', { type: 'think', think: 'Primary thinking', reasoningKey: 'reasoning_content' }),
      part('summary', { type: 'think', think: 'Duplicate summary', hidden: true, reasoningDetails: [{ type: 'reasoning.summary', summary: 'Duplicate summary' }] }),
      part('ciphertext', { type: 'think', think: '', hidden: true, reasoningDetails: [{ type: 'reasoning.encrypted', data: 'opaque' }] }),
      ...records.slice(3),
    ]);
    const thinking = transcript.getItems().flatMap((item) => item.kind === 'turn' ? item.steps.flatMap((step) => step.frames.filter((frame) => frame.kind === 'thinking')) : []);
    expect(thinking).toHaveLength(1);
    expect(thinking[0]).toMatchObject({ text: 'Primary thinking' });
    expect(JSON.stringify(transcript.snapshot())).not.toContain('Duplicate summary');
    expect(JSON.stringify(transcript.snapshot())).not.toContain('opaque');
  });

  it('retains recorded display and latest progress without fabricating missing or orphan facts', () => {
    const event = (value: Record<string, unknown>): TranscriptWireRecord => ({ type: 'context.append_loop_event', event: value });
    const call = records[3]!;
    const original = call['event'] as Record<string, unknown>;
    const enriched = { ...call, event: { ...original, display: { kind: 'diff', path: 'a.ts', before: 'a', after: 'b' } } };
    const transcript = replay([
      ...records.slice(0, 3),
      event({ type: 'tool.progress', toolCallId: 'orphan', update: { kind: 'status', text: 'ignored' } }),
      enriched,
      event({ type: 'tool.progress', toolCallId: 'call-1', update: { kind: 'progress', percent: 10 } }),
      event({ type: 'tool.progress', toolCallId: 'call-1', update: { kind: 'custom', text: 'latest', customKind: 'phase', customData: { phase: 2 } } }),
      ...records.slice(4),
      event({ type: 'tool.progress', toolCallId: 'call-1', update: { kind: 'invalid', text: 'ignored' } }),
    ]);
    expect(transcript.getToolCall('orphan')).toBeUndefined();
    expect(transcript.getToolCall('call-1')?.frame).toMatchObject({ state: 'done', output: '/repo',
      display: { kind: 'diff', path: 'a.ts', before: 'a', after: 'b' },
      progress: { kind: 'custom', text: 'latest', customKind: 'phase', customData: { phase: 2 } } });
    const legacy = { ...call, event: { ...original, display: { type: 'diff', before: 'a', after: 'b' } } };
    expect(replay([...records.slice(0, 3), legacy, ...records.slice(4)]).getToolCall('call-1')?.frame.display)
      .toEqual({ kind: 'command', command: 'pwd' });
    const absent = replay(records).getToolCall('call-1')?.frame;
    expect(absent?.display).toEqual({ kind: 'command', command: 'pwd' });
    expect(absent?.progress).toBeUndefined();
    const terminal = replay([...records, event({ type: 'tool.progress', toolCallId: 'call-1',
      update: { kind: 'status', text: 'late update' } })]).getToolCall('call-1')?.frame;
    expect(terminal).toMatchObject({ state: 'done', output: '/repo', progress: { kind: 'status', text: 'late update' } });
  });

  it('recovers an edited message appended before its managed resend turn', () => {
    const message = (text: string) => ({
      id: 'message-1', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text }],
    });
    const records: TranscriptWireRecord[] = [
      { type: 'prompt.enqueued', promptId: 'message-1', userMessageId: 'message-1', message: message('first'), time: 1_000 },
      { type: 'prompt.launch_committed', promptId: 'message-1', time: 1_100 },
      { type: 'turn.prompt', turnId: 0, promptId: 'message-1', input: [{ type: 'text', text: 'first' }], origin: { kind: 'user' }, managed: true, time: 1_200 },
      { type: 'context.append_message', message: message('first'), delivery: { messageId: 'message-1', turnId: 0, stepId: 'step-0', step: 1, origin: 'user' }, time: 1_300 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-0' }, time: 1_400 },
      { type: 'context.append_loop_event', event: { type: 'content.part', turnId: 0, stepUuid: 'step-0', uuid: 'part-0', part: { type: 'text', text: 'first reply' } }, time: 1_500 },
      { type: 'context.append_loop_event', event: { type: 'step.end', turnId: 0, step: 1, uuid: 'step-0' }, time: 1_600 },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 1_700 },
      { type: 'prompt.completed', promptId: 'message-1', time: 1_800 },
      { type: 'context.undo', count: 1, time: 2_000 },
      { type: 'context.append_message', message: message('edited'), time: 2_100 },
      { type: 'prompt.enqueued', promptId: 'message-1', userMessageId: 'message-1', message: message('edited'), alreadyMaterialized: true, time: 2_200 },
      { type: 'prompt.launch_committed', promptId: 'message-1', time: 2_300 },
      { type: 'turn.prompt', turnId: 1, promptId: 'message-1', revision: 1, lineage: { replacesMessageId: 'message-1' }, input: [{ type: 'text', text: 'edited' }], origin: { kind: 'user' }, managed: true, time: 2_400 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 1, step: 1, uuid: 'step-1' }, time: 2_500 },
      { type: 'context.append_loop_event', event: { type: 'content.part', turnId: 1, stepUuid: 'step-1', uuid: 'part-1', part: { type: 'text', text: 'edited reply' } }, time: 2_600 },
      { type: 'context.append_loop_event', event: { type: 'step.end', turnId: 1, step: 1, uuid: 'step-1' }, time: 2_700 },
      { type: 'turn.ended', turnId: 1, reason: 'completed', time: 2_800 },
      { type: 'prompt.completed', promptId: 'message-1', time: 2_900 },
    ];
    const cold = replay(records);
    expect(cold.getItems().filter((item) => item.kind === 'turn')).toHaveLength(1);
    expect(cold.getTurn('t0')).toBeUndefined();
    expect(cold.getTurn('t1')).toMatchObject({
      prompt: 'edited', state: 'completed', startedAt: new Date(2_100).toISOString(),
      message: { messageId: 'message-1', revision: 1, lineage: { replacesMessageId: 'message-1' } },
    });
    expect(cold.getTurn('t1')?.steps.flatMap((step) => step.frames)).toEqual([
      expect.objectContaining({ kind: 'text', role: 'assistant', text: 'edited reply' }),
    ]);
  });

  it('keeps the logical user message when an atomic edit launches with a new request id', () => {
    const message = (text: string) => ({ id: 'logical-message', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text }] });
    const records: TranscriptWireRecord[] = [
      { type: 'prompt.enqueued', promptId: 'request-original', userMessageId: 'logical-message', message: message('original'), time: 1_000 },
      { type: 'turn.prompt', turnId: 0, promptId: 'request-original', input: message('original').content, origin: { kind: 'user' }, managed: true, time: 1_100 },
      { type: 'context.append_message', message: message('original'), delivery: { messageId: 'logical-message', turnId: 0, stepId: 'step-0', origin: 'user' }, time: 1_200 },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 1_300 },
      { type: 'context.undo', count: 1, time: 2_000, replacementPrompt: {
        promptId: 'request-edit', userMessageId: 'logical-message', message: message('edited'), alreadyMaterialized: true,
      } },
      { type: 'prompt.launch_committed', promptId: 'request-edit', time: 2_100 },
      { type: 'turn.prompt', turnId: 1, promptId: 'request-edit', input: message('edited').content, origin: { kind: 'user' }, managed: true, time: 2_200 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 1, step: 1, uuid: 'step-1' }, time: 2_300 },
      { type: 'context.append_loop_event', event: { type: 'content.part', turnId: 1, stepUuid: 'step-1', uuid: 'reply', part: { type: 'text', text: 'edited reply' } }, time: 2_400 },
      { type: 'turn.ended', turnId: 1, reason: 'completed', time: 2_500 },
    ];
    const transcript = replay(records);
    expect(transcript.getTurn('t0')).toBeUndefined();
    expect(transcript.getTurn('t1')).toMatchObject({ prompt: 'edited', promptId: 'request-edit', message: { messageId: 'logical-message' }, state: 'completed' });
    expect(transcript.getItems().filter(item => item.kind === 'turn')).toHaveLength(1);
    expect(transcript.getTurn('t1')?.steps.flatMap(step => step.frames).filter(frame => frame.kind === 'text' && frame.role === 'user')).toEqual([]);
  });

  it('replays a durable prompt outcome without requiring a legacy completion record', () => {
    const cold = replay([
      { type: 'prompt.enqueued', promptId: 'p-outcome', userMessageId: 'm-outcome', message: { id: 'm-outcome', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }, time: 1_000 },
      { type: 'prompt.launch_committed', promptId: 'p-outcome', time: 1_100 },
      { type: 'prompt.outcome_committed', terminal: { promptId: 'p-outcome', turnId: 2, state: 'blocked' }, time: 1_200 },
    ]);
    expect(cold.getPrompt('p-outcome')).toMatchObject({ status: 'blocked', finishedAt: new Date(1_200).toISOString(), userMessageId: 'm-outcome' });
  });

  it('extracts blocked hook reason onto the prompt without polluting the previous completed turn, and drops older blocked prompts from windowed resets', () => {
    const records: TranscriptWireRecord[] = [
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'p0',
        origin: { kind: 'user', promptId: 'p0', userMessageId: 'p0' },
        input: [{ type: 'text', text: 'first turn' }],
        time: 1_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 's0' },
        time: 1_100,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'content.part', turnId: 0, stepUuid: 's0', uuid: 'f0', part: { type: 'text', text: 'first reply' } },
        time: 1_200,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.end', turnId: 0, step: 1, uuid: 's0' },
        time: 1_300,
      },
      {
        type: 'turn.ended',
        turnId: 0,
        reason: 'completed',
        time: 1_400,
      },
      {
        type: 'prompt.enqueued',
        promptId: 'p-blocked',
        userMessageId: 'm-blocked',
        createdAt: '1970-01-01T00:00:02.000Z',
        message: { id: 'm-blocked', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'blocked message' }] },
        time: 2_000,
      },
      {
        type: 'context.append_message',
        message: { id: 'm-blocked', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'blocked message' }] },
        delivery: { deliveryId: 'd-blocked', messageId: 'm-blocked', deliveredAt: '1970-01-01T00:00:02.000Z', origin: { kind: 'user' } },
        time: 2_010,
      },
      {
        type: 'prompt.completed',
        promptId: 'p-blocked',
        reason: 'blocked',
        finishedAt: '1970-01-01T00:00:02.020Z',
        time: 2_020,
      },
      {
        type: 'context.append_message',
        message: {
          role: 'assistant',
          origin: { kind: 'hook_result', event: 'UserPromptSubmit', blocked: true },
          content: [{ type: 'text', text: '<hook_result hook_event="UserPromptSubmit">\nBlocked by UserPromptSubmit hook (timed out)\n</hook_result>' }],
        },
        time: 2_030,
      },
      {
        type: 'prompt.outcome_committed',
        terminal: { promptId: 'p-blocked', state: 'blocked' },
        time: 2_040,
      },
      {
        type: 'prompt.enqueued',
        promptId: 'p1',
        userMessageId: 'p1',
        createdAt: '1970-01-01T00:00:03.000Z',
        message: { id: 'p1', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'later turn' }] },
        time: 3_000,
      },
      {
        type: 'turn.prompt',
        turnId: 1,
        promptId: 'p1',
        origin: { kind: 'user', promptId: 'p1', userMessageId: 'p1' },
        input: [{ type: 'text', text: 'later turn' }],
        time: 3_100,
      },
      {
        type: 'turn.ended',
        turnId: 1,
        reason: 'completed',
        time: 3_200,
      },
    ];
    const cold = replay(records);
    expect(cold.getTurn('t0')?.steps.flatMap((step) => step.frames)).toEqual([
      expect.objectContaining({ kind: 'text', role: 'assistant', text: 'first reply' }),
    ]);
    expect(cold.getPrompt('p-blocked')).toMatchObject({
      status: 'blocked',
      userMessageId: 'm-blocked',
      error: 'Blocked by UserPromptSubmit hook (timed out)',
    });
    const windowed = cold.snapshot({ tailTurns: 1, globalWindow: { promptLimit: 1 } });
    expect(windowed.prompts.map((prompt) => prompt.promptId)).toEqual(['p1']);
    expect(windowed.promptRefs).toContainEqual({ kind: 'prompt', promptId: 'p-blocked' });
  });

  it('attributes legacy hook_result block reasons only to the adjacent settlement batch without backfilling earlier reasonless blocked prompts', () => {
    const cold = replay([
      {
        type: 'prompt.enqueued',
        promptId: 'p-early',
        userMessageId: 'm-early',
        createdAt: '1970-01-01T00:00:01.000Z',
        message: { id: 'm-early', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'early reasonless' }] },
        time: 1_000,
      },
      {
        type: 'prompt.completed',
        promptId: 'p-early',
        reason: 'blocked',
        finishedAt: '1970-01-01T00:00:01.010Z',
        time: 1_010,
      },
      {
        type: 'prompt.outcome_committed',
        terminal: { promptId: 'p-early', state: 'blocked' },
        time: 1_020,
      },
      {
        type: 'prompt.enqueued',
        promptId: 'p-batch-1',
        userMessageId: 'm-batch-1',
        createdAt: '1970-01-01T00:00:02.000Z',
        message: { id: 'm-batch-1', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'batch 1' }] },
        time: 2_000,
      },
      {
        type: 'prompt.enqueued',
        promptId: 'p-batch-2',
        userMessageId: 'm-batch-2',
        createdAt: '1970-01-01T00:00:02.005Z',
        message: { id: 'm-batch-2', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'batch 2' }] },
        time: 2_005,
      },
      {
        type: 'prompt.completed',
        promptId: 'p-batch-1',
        reason: 'blocked',
        finishedAt: '1970-01-01T00:00:02.010Z',
        time: 2_010,
      },
      {
        type: 'prompt.completed',
        promptId: 'p-batch-2',
        reason: 'blocked',
        finishedAt: '1970-01-01T00:00:02.015Z',
        time: 2_015,
      },
      {
        type: 'context.append_message',
        message: {
          role: 'assistant',
          origin: { kind: 'hook_result', event: 'UserPromptSubmit', blocked: true },
          content: [{ type: 'text', text: '<hook_result hook_event="UserPromptSubmit">\nbatch: blocked by preflight\n</hook_result>' }],
        },
        time: 2_020,
      },
      {
        type: 'prompt.outcome_committed',
        terminal: { promptId: 'p-batch-1', state: 'blocked' },
        time: 2_025,
      },
      {
        type: 'prompt.outcome_committed',
        terminal: { promptId: 'p-batch-2', state: 'blocked' },
        time: 2_030,
      },
      {
        type: 'prompt.enqueued',
        promptId: 'p-explicit',
        userMessageId: 'm-explicit',
        createdAt: '1970-01-01T00:00:03.000Z',
        message: { id: 'm-explicit', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'explicit error' }] },
        time: 3_000,
      },
      {
        type: 'prompt.completed',
        promptId: 'p-explicit',
        reason: 'blocked',
        finishedAt: '1970-01-01T00:00:03.010Z',
        error: { code: 'request.invalid', message: 'explicit prompt error wins' },
        time: 3_010,
      },
      {
        type: 'context.append_message',
        message: {
          role: 'assistant',
          origin: { kind: 'hook_result', event: 'UserPromptSubmit', blocked: true },
          content: [{ type: 'text', text: '<hook_result hook_event="UserPromptSubmit">\nlate hook output\n</hook_result>' }],
        },
        time: 3_020,
      },
      {
        type: 'prompt.outcome_committed',
        terminal: { promptId: 'p-explicit', state: 'blocked', error: { code: 'request.invalid', message: 'explicit prompt error wins' } },
        time: 3_030,
      },
    ]);
    expect(cold.getPrompt('p-early')?.error).toBeUndefined();
    expect(cold.getPrompt('p-batch-1')?.error).toBe('batch: blocked by preflight');
    expect(cold.getPrompt('p-batch-2')?.error).toBe('batch: blocked by preflight');
    expect(cold.getPrompt('p-explicit')?.error).toBe('explicit prompt error wins');
  });

  it('commits an outcome from the canonical prompt instead of its stale wire cache', () => {
    const transcript = new AgentTranscript('main');
    const adapter = new TranscriptWireAdapter('main', { prompt: id => transcript.getPrompt(id) });
    const reducer = new TranscriptFactReducer(transcript);
    reducer.apply(adapter.add({ type: 'prompt.enqueued', promptId: 'cancel-request', userMessageId: 'original-identity',
      message: { role: 'user', content: [{ type: 'text', text: 'old body' }] }, time: 1000 }));
    const canonical = { ...transcript.getPrompt('cancel-request')!, status: 'aborted' as const, abortedBeforeStart: true,
      userMessageId: 'canonical-identity', revision: 3, runtimeControls: { model: 'example/model', thinking: 'high' as const },
      content: [{ type: 'text', text: 'edited body', presentation: { spans: [{ start: 0, end: 6, kind: 'selection', quote: 'edited' }] } }] };
    transcript.apply([{ op: 'prompt.upsert', prompt: canonical }]);
    reducer.apply(adapter.add({ type: 'prompt.outcome_committed', terminal: { promptId: 'cancel-request', state: 'cancelled' }, time: 2000 }));
    expect(transcript.getPrompt('cancel-request')).toEqual({ ...canonical, finishedAt: new Date(2000).toISOString(), queuePosition: undefined });
  });

  it('carries validated text presentation through queue replacement, delivery, steer, and cold replay', () => {
    const selection = { spans: [{ start: 0, end: 5, kind: 'selection' as const, quote: 'hello' }] };
    const replacement = { spans: [{ start: 0, end: 7, kind: 'source' as const, quote: 'replaced' }] };
    const steer = { spans: [{ start: 0, end: 5, kind: 'attachment' as const, quote: 'steer' }] };
    const records: TranscriptWireRecord[] = [
      {
        type: 'prompt.enqueued', promptId: 'p-present', userMessageId: 'u-present',
        message: { id: 'u-present', origin: { kind: 'user' }, content: [{ type: 'text', text: 'hello', presentation: selection }] }, time: 1,
      },
      {
        type: 'prompt.replaced', promptId: 'p-present',
        content: [{ type: 'text', text: 'replaced', presentation: replacement }], revision: 2, time: 2,
      },
      {
        type: 'turn.prompt', turnId: 0, promptId: 'p-present',
        input: [{ type: 'text', text: 'hello', presentation: selection }], origin: { kind: 'user' }, time: 3,
      },
      {
        type: 'context.append_message',
        message: { id: 'p-present', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'hello', presentation: selection }] },
        delivery: { messageId: 'p-present', turnId: 0, stepId: 'step-0', step: 1, origin: 'user' }, time: 4,
      },
      {
        type: 'turn.steer', turnId: 0, promptId: 'steer-present',
        input: [{ type: 'text', text: 'steer', presentation: steer }], origin: { kind: 'user' }, time: 5,
      },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 0, step: 2, uuid: 'step-1' }, time: 6 },
      {
        type: 'context.append_loop_event',
        event: { type: 'content.part', turnId: 0, stepUuid: 'step-1', uuid: 'assistant-present', part: { type: 'text', text: 'answer', presentation: replacement } },
        time: 7,
      },
    ];
    const transcript = replay(records);
    expect(transcript.getPrompt('p-present')?.content).toEqual([{ type: 'text', text: 'replaced', presentation: replacement }]);
    expect(transcript.getTurn('t0')).toMatchObject({ prompt: 'hello', presentation: selection });
    expect(transcript.getTurn('t0')?.steps.flatMap((step) => step.frames)).toEqual([
      expect.objectContaining({ frameId: 'steer-present', text: 'steer', presentation: steer }),
      expect.objectContaining({ frameId: 'assistant-present', text: 'answer', presentation: replacement }),
    ]);
    const invalid = replay([{
      type: 'turn.prompt', turnId: 0, input: [{ type: 'text', text: 'literal', presentation: { spans: [{ start: -1, end: 2, kind: 'selection' }] } }],
      origin: { kind: 'user' }, time: 1,
    }]);
    expect(invalid.getTurn('t0')).toMatchObject({ prompt: 'literal' });
    expect(invalid.getTurn('t0')?.presentation).toBeUndefined();
  });

  it('opens the replacement of a legacy steer and undoes it as its own turn', () => {
    const origin = { kind: 'peer_thread' };
    const content = [{ type: 'text', text: 'steered input' }];
    const history: TranscriptWireRecord[] = [
      { type: 'turn.prompt', turnId: 0, promptId: 'opening', origin: { kind: 'user' }, input: [{ type: 'text', text: 'opening' }] },
      { type: 'turn.steer', turnId: 0, promptId: 'steered', origin, input: content },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 0, uuid: 'steer-step' } },
      { type: 'context.append_message', message: { id: 'steered', role: 'user', origin, content } },
    ];
    const replacement: TranscriptWireRecord = { type: 'context.undo', count: 1, replacementPrompt: {
      promptId: 'new-request', userMessageId: 'steered',
      message: { id: 'steered', role: 'user', origin, content: [{ type: 'text', text: 'edited input' }] },
    } };
    const rewritten = replay([...history, replacement]);
    expect(rewritten.getTurn('t0')?.steps.flatMap(step => step.frames)).not.toContainEqual(expect.objectContaining({ frameId: 'steered' }));
    expect(rewritten.getTurn('t1')).toMatchObject({ prompt: 'edited input', message: { messageId: 'steered' } });
    const undone = replay([...history, replacement, { type: 'context.undo', count: 1 }]);
    expect(undone.getTurn('t0')?.prompt).toBe('opening');
    expect(undone.getTurn('t1')).toBeUndefined();
  });

  it('classifies unfinished turns after a restart without a user stop', () => {
    const transcript = replay([records[0]!]);
    expect(transcript.getTurn('t0')).toMatchObject({ state: 'cancelled', cancellation: 'recovery' });
  });

  it('preserves user-stop provenance through the terminal event', () => {
    const transcript = replay([
      records[0]!,
      { type: 'turn.cancel', turnId: 0, target: 'active', reason: 'user_cancelled', time: 2_000 },
      { type: 'turn.ended', turnId: 0, reason: 'cancelled', interruptReason: 'user_cancelled', time: 3_000 },
    ]);
    expect(transcript.getTurn('t0')).toMatchObject({ state: 'cancelled', cancellation: 'user' });
    expect(replay([
      records[0]!,
      { type: 'turn.cancel', turnId: 0, target: 'active', reason: 'aborted', time: 2_000 },
      { type: 'turn.ended', turnId: 0, reason: 'cancelled', time: 3_000 },
    ]).getTurn('t0')).toMatchObject({ state: 'cancelled', cancellation: 'aborted' });
  });

  it('produces identical cold and incremental snapshots with engine identities and stable order', () => {
    const cold = replay(records);
    const live = replay(records);
    expect(live.snapshot()).toEqual(cold.snapshot());
    const turn = live.getTurn('t0');
    expect(turn?.message?.messageId).toBe('prompt-1');
    expect(turn?.state).toBe('completed');
    expect(turn?.usage).toEqual({ inputTokens: 7, outputTokens: 3, cachedTokens: 4 });
    expect(turn?.steps[0]?.stepId).toBe('step-1');
    expect(turn?.steps[0]?.frames.map((frame) => frame.frameId)).toEqual([
      'part-a',
      'step-1.call-1',
      'part-b',
    ]);
    expect(turn?.steps[0]?.frames.find((frame) => frame.kind === 'tool')).toMatchObject({
      state: 'done',
      output: '/repo',
      startedAt: new Date(4_000).toISOString(),
      endedAt: new Date(5_000).toISOString(),
    });
  });

  it('carries an error code from a failed durable tool result onto the frame', () => {
    const failed = records.map((record) => record['event'] !== undefined && (record['event'] as { type?: string }).type === 'tool.result'
      ? { ...record, event: { type: 'tool.result', toolCallId: 'call-1', result: { output: 'denied', isError: true, errorCode: 'codex_mcp_approval_denied' } } }
      : record);
    const frame = replay(failed).getTurn('t0')?.steps[0]?.frames.find((candidate) => candidate.kind === 'tool');
    expect(frame).toMatchObject({ state: 'error', error: 'denied', errorCode: 'codex_mcp_approval_denied' });
    const ok = replay(records).getTurn('t0')?.steps[0]?.frames.find((candidate) => candidate.kind === 'tool');
    expect(ok && 'errorCode' in ok ? ok.errorCode : undefined).toBeUndefined();
  });

  it('preserves projected agent references when a durable tool result replaces the frame', () => {
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter('main', {
      turn: (turnId) => transcript.getTurn(turnId),
      tool: (toolCallId) => {
        for (const item of transcript.getItems()) {
          if (item.kind !== 'turn') continue;
          for (const step of item.steps) {
            const frame = step.frames.find(
              (candidate) => candidate.kind === 'tool' && candidate.toolCallId === toolCallId,
            );
            if (frame?.kind === 'tool') return { turnId: item.turnId, stepId: step.stepId, frame };
          }
        }
        return undefined;
      },
    });
    for (const record of records.slice(0, 4)) reducer.apply(adapter.add(record));
    const turn = transcript.getTurn('t0')!;
    const step = turn.steps[0]!;
    const frame = step.frames.find((candidate) => candidate.kind === 'tool');
    if (frame?.kind !== 'tool') throw new Error('tool frame not found');
    reducer.apply([
      {
        factId: 'transient:subagent-ref',
        durability: 'transient',
        operations: [
          {
            op: 'frame.upsert',
            turnId: turn.turnId,
            stepId: step.stepId,
            frame: { ...frame, agentRefs: [{ agentId: 'agent-1', role: 'child' }] },
          },
        ],
      },
    ]);
    reducer.apply(
      adapter.add({
        type: 'context.append_loop_event',
        event: {
          type: 'tool.result',
          toolCallId: 'call-1',
          result: { output: '/repo', isError: false },
        },
        time: 5_000,
      }),
    );

    expect(transcript.getTurn('t0')?.steps[0]?.frames.find((candidate) => candidate.kind === 'tool')).toMatchObject({
      state: 'done',
      output: '/repo',
      agentRefs: [{ agentId: 'agent-1', role: 'child' }],
    });
  });

  it('projects external execution metadata and plans additively', () => {
    const transcript = replay([
      ...records.slice(0, -1),
      {
        type: 'executor.plan.update',
        turnId: 0,
        plan: { entries: [{ content: 'Ship bridge', status: 'in_progress' }] },
        unstable: false,
      },
      {
        type: 'executor.turn.metadata',
        turnId: 0,
        executorId: 'example-acp',
        protocol: 'acp-v1',
        resumeMode: 'handoff',
        profileDelivery: 'first_prompt_preamble',
        fidelity: 'degraded',
        losses: ['resume_new_session_handoff'],
      },
      records.at(-1)!,
    ]);

    expect(transcript.getTurn('t0')?.execution).toEqual({
      executorId: 'example-acp',
      protocol: 'acp-v1',
      resumeMode: 'handoff',
      profileDelivery: 'first_prompt_preamble',
      fidelity: 'degraded',
      losses: ['resume_new_session_handoff'],
    });
    expect(transcript.getTodo('external-plan')?.items).toEqual([
      { title: 'Ship bridge', status: 'in_progress' },
    ]);
    expect(replay(records).getTurn('t0')?.execution).toBeUndefined();
    const override = replay([
      ...records.slice(0, -1),
      {
        type: 'executor.turn.metadata',
        turnId: 0,
        executorId: 'example-acp',
        protocol: 'acp-v1',
        resumeMode: 'new',
        profileDelivery: 'system_prompt_override',
        fidelity: 'degraded',
        losses: ['acp_no_step_boundaries'],
      },
      records.at(-1)!,
    ]);
    expect(override.getTurn('t0')?.execution?.profileDelivery).toBe('system_prompt_override');
  });

  it.each(['developer_instructions', 'base_instructions'] as const)(
    'recovers a Codex turn with %s delivery through the transcript contract',
    (profileDelivery) => {
      const transcript = replay([
        records[0]!,
        {
          type: 'executor.turn.metadata', turnId: 0, executorId: 'codex-app-server',
          protocol: 'codex-app-server', resumeMode: 'new', profileDelivery,
          fidelity: 'full', losses: [],
        },
        records.at(-1)!,
      ]);
      const snapshot = agentTranscriptSnapshotSchema.parse(transcript.snapshot());
      const recovered = new AgentTranscript('main');
      recovered.apply([{ op: 'reset', agentId: 'main', snapshot }]);
      expect(transcriptResponseSchema.parse({
        session_id: 'session', agent_id: 'main', ...recovered.snapshot(), has_more: false,
        agents: [], pending_interactions: [], coverage: { kind: 'full', hasMoreOlder: false },
      }).items).toEqual(snapshot.items);
      expect(recovered.getTurn('t0')?.execution?.profileDelivery).toBe(profileDelivery);
    },
  );

  it('projects Grok tool input snapshots through live and cold facts without reviving terminal tools', () => {
    const input = (text: string): TranscriptWireRecord => ({ type: 'executor.runtime.update', executorId: 'grok-acp', turnId: 0,
      kind: 'tool_input', value: { toolCallId: 'call-1', stepId: 'step-1', name: 'Bash', inputText: text } });
    const progress: TranscriptWireRecord = { type: 'executor.runtime.update', executorId: 'grok-acp', turnId: 0,
      kind: 'tool_progress', value: { toolCallId: 'call-1', update: { kind: 'status', text: 'Waiting for permission' } } };
    const all = [records[0]!, records[1]!, input('{"command":'), input('{"command":"pwd"}'), records[3]!, progress,
      records[4]!, input('late'), records[6]!, records[7]!];
    const cold = replay(all);
    const live = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(live);
    const adapter = new TranscriptWireAdapter('main');
    for (const record of all) reducer.apply(adapter.add(record));
    expect(live.snapshot()).toEqual(cold.snapshot());
    const frame = cold.getTurn('t0')?.steps[0]?.frames[0];
    expect(frame).toMatchObject({ kind: 'tool', name: 'Bash', state: 'done', input: { command: 'pwd' },
      inputText: '{"command":"pwd"}', output: '/repo', progress: { text: 'Waiting for permission' } });
    expect(cold.getItems().filter((item) => item.kind === 'marker')).toEqual([]);
    const interrupted = replay([records[0]!, records[1]!, input('{"command":')]);
    expect(interrupted.getTurn('t0')?.steps[0]?.frames[0]).toMatchObject({ inputText: '{"command":', state: 'interrupted' });
  });

  it('projects durable executor delivery, diff, compaction, and unknown markers through recovery', () => {
    const delivery = { type: 'executor.prompt.delivery', executorId: 'codex-app-server', turnId: 0,
      promptId: 'queued', origin: 'user', method: 'native_steer', status: 'delivered' };
    const updates = [
      { type: 'executor.runtime.update', turnId: 0, executorId: 'codex-app-server', kind: 'diff', value: 'diff --git a/x b/x' },
      { type: 'executor.runtime.update', turnId: 0, executorId: 'codex-app-server', kind: 'compaction', value: { threadId: 'thr-1' } },
      { type: 'executor.runtime.update', turnId: 0, executorId: 'codex-app-server', kind: 'unknown', value: { updateType: 'other' } },
    ];
    const snapshot = agentTranscriptSnapshotSchema.parse(replay([records[0]!, delivery, ...updates, records.at(-1)!]).snapshot());
    const recovered = new AgentTranscript('main');
    recovered.apply([{ op: 'reset', agentId: 'main', snapshot }]);
    expect(recovered.getItems().filter((item) => item.kind === 'marker')).toMatchObject([
      { marker: 'executor.prompt.delivery', payload: delivery },
      { marker: 'executor.diff', payload: updates[0] },
      { marker: 'executor.compaction', payload: updates[1] },
      { marker: 'executor.degradation', payload: updates[2] },
    ]);
  });

  it('projects engine session and context-usage updates through recovery instead of dropping them', () => {
    const updates = [
      { type: 'executor.runtime.update', turnId: 0, executorId: 'claude-acp', kind: 'session',
        value: { meta: { imageDropped: { reason: 'image exceeds the engine limit', notes: [] } } } },
      { type: 'executor.runtime.update', turnId: 0, executorId: 'claude-acp', kind: 'usage',
        value: { type: 'usage', used: 41_000, size: 200_000 } },
    ];
    const snapshot = agentTranscriptSnapshotSchema.parse(replay([records[0]!, ...updates, records.at(-1)!]).snapshot());
    const recovered = new AgentTranscript('main');
    recovered.apply([{ op: 'reset', agentId: 'main', snapshot }]);
    expect(recovered.getItems().filter((item) => item.kind === 'marker')).toMatchObject([
      { marker: 'executor.session', payload: updates[0] },
    ]);
    expect(recovered.getMeta().agent).toMatchObject({
      contextTokens: 41_000,
      maxContextTokens: 200_000,
      contextUsage: 0.205,
    });
  });

  it('normalizes bundled skill prompts and gives media and markers stable identities', () => {
    const transcript = replay([
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        revision: 2,
        lineage: { replacesMessageId: 'old-1', rewriteId: 'rewrite-1' },
        input: [
          { type: 'text', text: '<skill>review</skill>' },
          { type: 'text', text: '<skill>security</skill>' },
          { type: 'text', text: 'inspect this' },
          { type: 'image', source: { kind: 'session_media', file_id: 'file-1' } },
        ],
        origin: {
          kind: 'user',
          skillActivations: [
            { activationId: 'act-review', skillName: 'review' },
            { activationId: 'act-security', skillName: 'security' },
          ],
        },
        time: 1_000,
      },
    ]);
    expect(transcript.getTurn('t0')).toMatchObject({
      prompt: 'inspect this',
      attachmentIds: ['t0.att1'],
      message: {
        messageId: 'prompt-1',
        revision: 2,
        lineage: { replacesMessageId: 'old-1', rewriteId: 'rewrite-1' },
      },
    });
    expect(transcript.getAttachment('t0.att1')).toMatchObject({
      source: { kind: 'session_media', fileId: 'file-1' },
    });
    expect(
      transcript.getItems().filter((item) => item.kind === 'marker').map((item) => item.markerId),
    ).toEqual(['wire:v2:skill:act-review', 'wire:v2:skill:act-security']);
  });

  it('keeps hidden legacy reservations sparse and projects canonical attachment ids', () => {
    const transcript = replay([
      {
        type: 'context.append_message',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'first' }],
          origin: { kind: 'user' },
        },
      },
      {
        type: 'context.append_message',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'hidden' }],
          origin: { kind: 'system_trigger', name: 'subagent' },
        },
      },
      {
        type: 'context.append_message',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'third' },
            { type: 'image', source: { kind: 'session_media', file_id: 'file-1' } },
          ],
          origin: { kind: 'user' },
        },
      },
    ]);
    expect(
      transcript.getItems().filter((item) => item.kind === 'turn').map((item) => item.turnId),
    ).toEqual(['t0', 't2']);
    expect(transcript.getTurn('t2')?.attachmentIds).toEqual(['t2.att1']);
    expect(transcript.getAttachment('t2.att1')).toMatchObject({
      source: { kind: 'session_media', fileId: 'file-1' },
      owner: { kind: 'turn', turnId: 't2' },
    });
  });

  it('carries the original media filename through the cold wire projection', () => {
    const transcript = replay([
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        input: [
          { type: 'text', text: 'look' },
          { type: 'image', name: 'photo.png', source: { kind: 'session_media', file_id: 'file-1' } },
          { type: 'video', name: 'clip.mp4', source: { kind: 'session_media', file_id: 'file-2' } },
          { type: 'image', source: { kind: 'session_media', file_id: 'file-3' } },
        ],
        origin: { kind: 'user' },
        time: 1_000,
      },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 2_000 },
    ]);

    expect(transcript.getTurn('t0')?.attachmentIds).toEqual(['t0.att1', 't0.att2', 't0.att3']);
    expect(transcript.getAttachment('t0.att1')).toMatchObject({ name: 'photo.png', source: { kind: 'session_media', fileId: 'file-1' } });
    expect(transcript.getAttachment('t0.att2')).toMatchObject({ name: 'clip.mp4', source: { kind: 'session_media', fileId: 'file-2' } });
    expect(transcript.getAttachment('t0.att3')?.name).toBeUndefined();
    expect(transcript.getAttachment('t0.att3')?.source).toEqual({ kind: 'session_media', fileId: 'file-3' });
  });

  it('leaves an id-only provider image off the session media route', () => {
    const transcript = replay([{
      type: 'turn.prompt', turnId: 0, promptId: 'provider-only',
      input: [{ type: 'text', text: 'look' }, { type: 'image_url', imageUrl: { id: 'provider-only' } }],
      origin: { kind: 'user' }, time: 1_000,
    }]);
    expect(transcript.getTurn('t0')?.attachmentIds).toEqual(['t0.att1']);
    expect(transcript.getAttachment('t0.att1')).toMatchObject({ attachmentId: 't0.att1', owner: { kind: 'turn', turnId: 't0' } });
    expect(transcript.getAttachment('t0.att1')?.source).toBeUndefined();
  });

  it('derives inline media size while preserving explicit media metadata', () => {
    const transcript = replay([
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-inline-size',
        input: [
          { type: 'text', text: 'look' },
          { type: 'image_url', imageUrl: { url: 'data:image/png;base64,AQIDBA==', name: 'tiny.png' } },
        ],
        origin: { kind: 'user' },
      },
    ]);

    expect(transcript.getAttachment('t0.att1')).toMatchObject({
      name: 'tiny.png',
      size: 4,
      source: { kind: 'url', url: 'data:image/png;base64,AQIDBA==' },
    });
  });

  it('projects ACP assistant and tool media bodies as stable session attachments', () => {
    const transcript = replay([
      {
        type: 'turn.prompt', turnId: 0, promptId: 'acp-prompt', input: [{ type: 'text', text: 'work' }], origin: { kind: 'user' }, time: 1,
      },
      { type: 'context.append_loop_event', turnId: 0, time: 2, event: { type: 'step.begin', turnId: '0', uuid: 'acp-step', step: 1 } },
      { type: 'context.append_loop_event', turnId: 0, time: 3, event: {
        type: 'content.part', turnId: '0', stepUuid: 'acp-step', uuid: 'assistant-image', part: {
          type: 'image_url', imageUrl: { id: 'f_acp_image', url: 'kimi-file://f_acp_image', name: 'answer.png', mimeType: 'image/png', size: 3,
            attachment: { fileId: 'f_acp_image', mimeType: 'image/png', size: 3, name: 'answer.png' } },
        },
      } },
      { type: 'context.append_loop_event', turnId: 0, time: 4, event: { type: 'tool.call', stepUuid: 'acp-step', toolCallId: 'acp-tool', name: 'inspect' } },
      { type: 'context.append_loop_event', turnId: 0, time: 5, event: { type: 'tool.result', toolCallId: 'acp-tool', result: { output: [
        { type: 'text', text: '[Embedded external resource]', attachment: { fileId: 'f_acp_resource', mimeType: 'application/octet-stream', size: 3, name: 'resource.bin' } },
      ] } } },
      { type: 'context.append_loop_event', turnId: 0, time: 6, event: { type: 'step.end', turnId: '0', uuid: 'acp-step', step: 1, finishReason: 'stop' } },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 7 },
    ]);
    const step = transcript.getTurn('t0')?.steps[0];
    expect(step?.frames.find((frame) => frame.kind === 'text')).toMatchObject({ attachmentIds: ['assistant-image.att1'] });
    const tool = step?.frames.find((frame) => frame.kind === 'tool');
    expect(tool).toMatchObject({ attachmentIds: ['acp-step.acp-tool.att1'] });
    expect(transcript.getAttachment('assistant-image.att1')).toMatchObject({
      mediaType: 'image/png', source: { kind: 'session_media', fileId: 'f_acp_image' }, owner: { kind: 'frame', frameId: 'assistant-image' },
    });
    expect(transcript.getAttachment('acp-step.acp-tool.att1')).toMatchObject({
      mediaType: 'application/octet-stream', source: { kind: 'session_media', fileId: 'f_acp_resource' },
    });
  });

  it('keeps legacy mailbox deliveries inside the proven active turn without consuming turn ids', () => {
    const mailbox = (id: string, time: number): TranscriptWireRecord => ({
      type: 'context.append_message', time,
      message: {
        id, role: 'user', content: [{ type: 'text', text: 'same message' }],
        origin: { kind: 'agent_message', messageId: id, senderAgentId: 'child', senderTaskName: 'worker' },
      },
    });
    const transcript = replay([
      ...records.slice(0, 3),
      mailbox('mail-1', 3_100), mailbox('mail-2', 3_200), mailbox('mail-3', 3_300),
      { type: 'context.append_loop_event', time: 4_000, event: { type: 'step.end', turnId: 0, uuid: 'step-1', step: 1, finishReason: 'stop' } },
      { type: 'context.append_loop_event', time: 5_000, event: { type: 'step.begin', turnId: 0, uuid: 'step-2', step: 2 } },
      { type: 'context.append_loop_event', time: 6_000, event: { type: 'content.part', turnId: 0, stepUuid: 'step-2', uuid: 'after', part: { type: 'text', text: 'after' } } },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 7_000 },
      { type: 'turn.prompt', turnId: 1, promptId: 'next', input: [{ type: 'text', text: 'next prompt' }], origin: { kind: 'user' }, time: 8_000 },
      mailbox('mail-1', 3_100),
    ]);
    expect(transcript.getItems().filter((item) => item.kind === 'turn').map((item) => item.turnId)).toEqual(['t0', 't1']);
    expect(transcript.getTurn('t0')?.steps.flatMap((step) => step.frames).map((frame) => frame.frameId)).toEqual(['part-a', 'mail-1', 'mail-2', 'mail-3', 'after']);
    expect(transcript.getTurn('t0')?.steps[0]?.frames[1]).toMatchObject({
      delivery: { messageId: 'mail-1', turnId: 't0', stepId: 'step-1', deliveredAt: new Date(3_100).toISOString(), origin: 'mailbox' },
    });
    expect(transcript.getTurn('t1')?.steps).toEqual([]);
  });

  it('preserves unanchored legacy deliveries as messages without guessing an ended or missing turn', () => {
    const message = (id: string): TranscriptWireRecord => ({
      type: 'context.append_message', time: 4_000,
      message: { id, role: 'user', content: [{ type: 'text', text: id }], origin: { kind: 'agent_message', messageId: id } },
    });
    const transcript = replay([
      message('before-run'),
      ...records.slice(0, 3),
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 3_500 },
      message('idle'),
      { type: 'turn.prompt', turnId: 1, input: [{ type: 'text', text: 'next' }], origin: { kind: 'user' }, time: 5_000 },
    ]);
    expect(transcript.getItems().filter((item) => item.kind === 'turn').map((item) => item.turnId)).toEqual(['t0', 't1']);
    expect(transcript.getItems().filter((item) => item.kind === 'marker').map((item) => ({ marker: item.marker, payload: item.payload }))).toEqual([
      expect.objectContaining({ marker: 'message.delivery', payload: expect.objectContaining({ messageId: 'before-run', text: 'before-run' }) }),
      expect.objectContaining({ marker: 'message.delivery', payload: expect.objectContaining({ messageId: 'idle', text: 'idle' }) }),
    ]);
    expect(transcript.getTurn('t0')?.steps[0]?.frames).toHaveLength(1);
  });

  it('anchors an observable mailbox arrival to a proven running turn rather than the bottom', () => {
    const mailbox = (id: string, time: number): TranscriptWireRecord => ({
      type: 'context.append_message', time,
      delivery: {
        deliveryId: `delivery-${id}`, messageId: id,
        deliveredAt: new Date(time).toISOString(), origin: 'mailbox',
      },
      message: {
        id, role: 'user', content: [{ type: 'text', text: `from ${id}` }],
        origin: { kind: 'agent_message', senderAgentId: 'child' },
      },
    });
    const transcript = replay([
      mailbox('before', 500),
      ...records.slice(0, 3),
      mailbox('during', 3_500),
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 4_000 },
      mailbox('after', 4_500),
    ]);
    expect(transcript.getItems().map((item) => item.kind === 'turn' ? item.turnId : item.kind === 'marker' ? item.markerId : item.refId)).toEqual([
      'message-delivery:before', 't0', 'message-delivery:after',
    ]);
    expect(transcript.getTurn('t0')?.steps[0]?.frames.map((frame) => frame.frameId)).toEqual(['part-a', 'during']);
    expect(transcript.getTurn('t0')?.steps[0]?.frames[1]).toMatchObject({
      delivery: { messageId: 'during', turnId: 't0', stepId: 'step-1', origin: 'mailbox' },
    });
  });

  it('places an unanchored boundary injection on the step already opened by its user frames', () => {
    const user = (id: string, text: string, time: number, stepId: string, step: number): TranscriptWireRecord => ({
      type: 'context.append_message', time,
      delivery: { deliveryId: `d-${id}`, messageId: id, turnId: 0, stepId, step, origin: 'user', deliveredAt: new Date(time).toISOString() },
      message: { id, role: 'user', content: [{ type: 'text', text }], origin: { kind: 'user' } },
    });
    const injection = (id: string, text: string, variant: string, time: number): TranscriptWireRecord => ({
      type: 'context.append_message', time,
      delivery: { deliveryId: `d-${id}`, messageId: id, origin: 'injection', deliveredAt: new Date(time).toISOString() },
      message: { id, role: 'user', content: [{ type: 'text', text }], origin: { kind: 'injection', variant } },
    });
    const loop = (event: Record<string, unknown>, time: number): TranscriptWireRecord => ({
      type: 'context.append_loop_event', event, time,
    });
    const steering = injection('steer-cue', 'CLASSIFY THEN ACT', 'model_steering', 6_200);
    const records: TranscriptWireRecord[] = [
      { type: 'turn.prompt', turnId: 0, promptId: 'previous', input: [{ type: 'text', text: 'previous request' }], origin: { kind: 'user' }, time: 1_000 },
      loop({ type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' }, 2_000),
      loop({ type: 'content.part', turnId: 0, stepUuid: 'step-1', uuid: 'before', part: { type: 'text', text: 'before' } }, 2_500),
      injection('mid', '<system-reminder>still running</system-reminder>', 'goal_cancelled', 3_000),
      loop({ type: 'tool.call', turnId: 0, stepUuid: 'step-1', uuid: 'edit-1', toolCallId: 'edit-1', name: 'Edit', args: { file: 'a.ts' } }, 3_200),
      loop({ type: 'tool.call', turnId: 0, stepUuid: 'step-1', uuid: 'edit-2', toolCallId: 'edit-2', name: 'Edit', args: { file: 'b.ts' } }, 3_300),
      loop({ type: 'tool.call', turnId: 0, stepUuid: 'step-1', uuid: 'edit-3', toolCallId: 'edit-3', name: 'Edit', args: { file: 'c.ts' } }, 3_400),
      loop({ type: 'step.end', turnId: 0, step: 1, uuid: 'step-1', finishReason: 'tool_calls' }, 4_000),
      injection('idle', '<system-reminder>between steps</system-reminder>', 'goal_cancelled', 5_000),
      user('steer-a', 'this request', 6_000, 'step-2', 2),
      user('steer-b', 'quoted: see the edits', 6_100, 'step-2', 2),
      steering,
      loop({ type: 'step.begin', turnId: 0, step: 2, uuid: 'step-2' }, 6_300),
      loop({ type: 'content.part', turnId: 0, stepUuid: 'step-2', uuid: 'thought', part: { type: 'think', think: 'planning' } }, 6_400),
    ];
    const opened = records.slice(0, records.indexOf(steering) + 1);
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter('main', { turn: (turnId) => transcript.getTurn(turnId) });
    for (const record of opened) reducer.apply(adapter.add(record));
    expect(transcript.getTurn('t0')?.steps.map((step) => [step.stepId, step.frames.map((frame) => frame.frameId)])).toEqual([
      ['step-1', ['before', 'mid', 'step-1.edit-1', 'step-1.edit-2', 'step-1.edit-3', 'idle']],
      ['step-2', ['steer-a', 'steer-b', 'steer-cue']],
    ]);
    const resumed = new AgentTranscript('main');
    resumed.apply([{ op: 'reset', agentId: 'main', snapshot: transcript.snapshot() }]);
    const resumedReducer = new TranscriptFactReducer(resumed);
    resumedReducer.restore(reducer.checkpoint());
    const resumedAdapter = new TranscriptWireAdapter('main', { turn: (turnId) => resumed.getTurn(turnId) });
    resumedAdapter.restore(adapter.checkpoint());
    for (const record of records.slice(opened.length)) resumedReducer.apply(resumedAdapter.add(record));
    expect(resumed.getTurn('t0')?.steps.map((step) => [step.stepId, step.frames.map((frame) => frame.frameId)])).toEqual([
      ['step-1', ['before', 'mid', 'step-1.edit-1', 'step-1.edit-2', 'step-1.edit-3', 'idle']],
      ['step-2', ['steer-a', 'steer-b', 'steer-cue', 'thought']],
    ]);
    expect(resumed.getTurn('t0')?.steps[1]?.frames[2]).toMatchObject({
      origin: { kind: 'injection', variant: 'model_steering' },
      delivery: { messageId: 'steer-cue', turnId: 't0', stepId: 'step-2', origin: 'injection' },
    });
    const page = paginateTurns(resumed.getItems(), { pageSize: 1 });
    expect(page.items.map(idLabel)).toEqual(['t0']);
    const pagedTurn = page.items.find((item) => item.kind === 'turn');
    expect(pagedTurn?.kind === 'turn' ? pagedTurn.steps[1]?.frames.map((frame) => frame.frameId) : []).toEqual([
      'steer-a', 'steer-b', 'steer-cue', 'thought',
    ]);

    const freshUser: TranscriptWireRecord = {
      type: 'context.append_message', time: 8_200,
      delivery: { deliveryId: 'd-body', messageId: 'body', turnId: 1, stepId: 'step-3', step: 1, origin: 'user', deliveredAt: new Date(8_200).toISOString() },
      message: { id: 'body', role: 'user', content: [{ type: 'text', text: 'send now' }], origin: { kind: 'user' } },
    };
    const freshSteering = injection('fresh-cue', 'CLASSIFY THEN ACT', 'model_steering', 8_300);
    const fresh = replay([
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 7_000 },
      { type: 'context.append_message', time: 7_500, message: { id: 'orphan', role: 'user', content: [{ type: 'text', text: '<system-reminder>after the turn</system-reminder>' }], origin: { kind: 'injection', variant: 'goal_cancelled' } } },
      { type: 'turn.prompt', turnId: 1, promptId: 'header', input: [{ type: 'text', text: 'header' }], origin: { kind: 'user' }, managed: true, time: 8_000 },
      freshUser,
      freshSteering,
      loop({ type: 'step.begin', turnId: 1, step: 1, uuid: 'step-3' }, 8_400),
      loop({ type: 'content.part', turnId: 1, stepUuid: 'step-3', uuid: 'next-thought', part: { type: 'think', think: 'next' } }, 8_500),
    ]);
    expect(fresh.getItems().filter((item) => item.kind === 'marker').map((item) => item.markerId)).toContain('message-delivery:orphan');
    expect(fresh.getTurn('t1')?.steps.map((step) => step.frames.map((frame) => frame.frameId))).toEqual([
      ['body', 'fresh-cue', 'next-thought'],
    ]);
    const older = paginateTurns(fresh.getItems(), { beforeTurn: 't1', pageSize: 1 });
    expect(older.items.map(idLabel)).toEqual(['message-delivery:orphan']);
    const newest = paginateTurns(fresh.getItems(), { pageSize: 1 });
    expect(newest.items.find((item) => item.kind === 'turn' && item.turnId === 't1')?.kind).toBe('turn');
    expect(newest.items.filter((item) => item.kind === 'marker').map((item) => item.markerId)).toEqual(['message-delivery:orphan']);
  });

  it('projects canonical delivery once at its accepted step and round trips the delivery contract', () => {
    const delivery = {
      deliveryId: 'delivery-1', messageId: 'mail', turnId: 0, stepId: 'step-2', step: 2,
      deliveredAt: new Date(4_000).toISOString(), origin: 'mailbox',
    };
    const record = {
      type: 'context.append_message', time: 4_000, delivery,
      message: { id: 'mail', role: 'user', content: [{ type: 'text', text: 'delivered' }], origin: { kind: 'agent_message', messageId: 'mail' } },
    };
    const transcript = replay([
      ...records.slice(0, 3), record,
      { type: 'context.append_loop_event', time: 5_000, event: { type: 'step.begin', turnId: 0, uuid: 'step-2', step: 2 } },
      record,
    ]);
    expect(transcript.getTurn('t1')).toBeUndefined();
    const frame = transcript.getTurn('t0')?.steps[1]?.frames[0];
    expect(frame).toMatchObject({ kind: 'text', text: 'delivered', delivery: { ...delivery, turnId: 't0' } });
    const snapshot = transcript.snapshot();
    expect(agentTranscriptSnapshotSchema.parse(snapshot).items).toEqual(snapshot.items);
  });

  it('uses managed turn events only as headers and retains delivery identity across checkpoint replay', () => {
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter('main');
    reducer.apply(adapter.add({ ...records[0]!, managed: true }));
    expect(transcript.getTurn('t0')?.prompt).toBeUndefined();
    const delivery: TranscriptWireRecord = {
      type: 'context.append_message', time: 1_500,
      delivery: { deliveryId: 'd-open', messageId: 'prompt-1', turnId: 0, stepId: 'step-1', step: 1, deliveredAt: new Date(1_500).toISOString(), origin: 'user' },
      message: { id: 'prompt-1', role: 'user', content: [{ type: 'text', text: 'run it' }], origin: { kind: 'user' } },
    };
    reducer.apply(adapter.add(delivery));
    expect(adapter.add({ ...records[0]!, managed: true })).toEqual([]);
    reducer.apply(adapter.add(records[1]!));
    reducer.apply(adapter.add(records[2]!));
    const resumed = new AgentTranscript('main');
    resumed.apply([{ op: 'reset', agentId: 'main', snapshot: transcript.snapshot() }]);
    const resumedReducer = new TranscriptFactReducer(resumed);
    resumedReducer.restore(reducer.checkpoint());
    const resumedAdapter = new TranscriptWireAdapter('main');
    resumedAdapter.restore(adapter.checkpoint());
    expect(resumedReducer.apply(resumedAdapter.add(delivery)).acceptedOperations).toEqual([]);
    resumedReducer.apply(resumedAdapter.add({ type: 'turn.steer', turnId: 0, managed: true, promptId: 'queued', input: [{ type: 'text', text: 'not delivered' }], origin: { kind: 'user' } }));
    resumedReducer.apply(resumedAdapter.add({ type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 0, uuid: 'step-2', step: 2 }, time: 4_000 }));
    expect(resumed.getTurn('t0')).toMatchObject({ prompt: 'run it', delivery: { deliveryId: 'd-open', messageId: 'prompt-1', deliveredAt: new Date(1_500).toISOString() } });
    expect(resumed.getTurn('t0')?.steps.flatMap((step) => step.frames).map((frame) => frame.frameId)).toEqual(['part-a']);
    resumedReducer.apply(resumedAdapter.add({ type: 'context.undo', count: 1, time: 5_000 }));
    expect(resumed.getItems()).toEqual([]);
  });

  it('does not let an unmaterialized managed header consume a context undo anchor', () => {
    const transcript = replay([
      ...records,
      { type: 'turn.prompt', turnId: 1, promptId: 'not-materialized', managed: true, input: [{ type: 'text', text: 'not accepted' }], origin: { kind: 'user' } },
      { type: 'context.undo', count: 1 },
    ]);
    expect(transcript.getItems()).toEqual([]);
  });

  it('waits for canonical acceptance before projecting managed media and bundled skills', () => {
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter('main');
    const origin = { kind: 'user', skillActivations: [{ activationId: 'activation-1', skillName: 'review' }] };
    const input = [{ type: 'text', text: '<skill>review</skill>' }, { type: 'image', source: { kind: 'session_media', file_id: 'image-1' } }];
    reducer.apply(adapter.add({ type: 'turn.prompt', turnId: 0, promptId: 'managed-media', input, origin, managed: true }));
    expect(transcript.getTurn('t0')?.attachmentIds).toBeUndefined();
    expect(transcript.getItems().filter((item) => item.kind === 'marker')).toEqual([]);
    reducer.apply(adapter.add({
      type: 'context.append_message', time: 1_500,
      delivery: { deliveryId: 'd-media', messageId: 'managed-media', turnId: 0, stepId: 'step-1', step: 1, deliveredAt: new Date(1_500).toISOString(), origin: 'user' },
      message: { id: 'managed-media', role: 'user', content: input, origin },
    }));
    expect(transcript.getTurn('t0')?.attachmentIds).toEqual(['managed-media.att1']);
    expect(transcript.getAttachment('managed-media.att1')).toMatchObject({
      source: { kind: 'session_media', fileId: 'image-1' },
      owner: { kind: 'turn', turnId: 't0' },
    });
    expect(transcript.getTurn('t0')?.prompt).toBeUndefined();
    expect(transcript.getItems().filter((item) => item.kind === 'marker').map((item) => item.markerId)).toEqual(['wire:v2:skill:activation-1']);
  });

  it('undoes an accepted mailbox suffix without deleting the preceding prompt and response', () => {
    const input: TranscriptWireRecord[] = [
      ...records.slice(0, 3),
      { type: 'context.append_message', time: 4_000, message: { id: 'mail-undo', role: 'user', content: [{ type: 'text', text: 'mail' }], origin: { kind: 'agent_message', messageId: 'mail-undo' } } },
      { type: 'context.append_loop_event', time: 5_000, event: { type: 'step.begin', turnId: 0, step: 2, uuid: 'step-2' } },
      { type: 'context.append_loop_event', time: 6_000, event: { type: 'content.part', turnId: 0, stepUuid: 'step-2', uuid: 'after-mail', part: { type: 'text', text: 'after mail' } } },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 7_000 },
      { type: 'context.undo', count: 1, time: 8_000 },
    ];
    const transcript = replay(input);
    expect(transcript.getTurn('t0')?.prompt).toBe('run it');
    expect(transcript.getTurn('t0')?.steps.flatMap((step) => step.frames).map((frame) => frame.frameId)).toEqual(['part-a']);
    expect(replay([...input, { type: 'context.undo', count: 1, time: 9_000 }]).getItems()).toEqual([]);
  });

  it('preserves interactions on tools before an undone delivery but removes suffix interactions', () => {
    const input: TranscriptWireRecord[] = [
      ...records.slice(0, 5),
      { type: 'interaction.request', id: 'approval-before', kind: 'approval', toolCallId: 'call-1', request: {} },
      { type: 'interaction.resolved', id: 'approval-before', response: { approved: true } },
      { type: 'context.append_message', message: { id: 'mail-undo', role: 'user', content: [{ type: 'text', text: 'mail' }], origin: { kind: 'agent_message', messageId: 'mail-undo' } } },
      { type: 'context.append_loop_event', event: { type: 'tool.call', turnId: 0, stepUuid: 'step-1', uuid: 'suffix-tool', toolCallId: 'call-2', name: 'Bash', args: { command: 'pwd' } } },
      { type: 'interaction.request', id: 'approval-after', kind: 'approval', toolCallId: 'call-2', request: {} },
      { type: 'context.undo', count: 1 },
    ];
    const transcript = replay(input);
    expect(transcript.getTurn('t0')?.steps[0]?.frames.map((frame) => frame.frameId)).toEqual(['part-a', 'step-1.call-1']);
    expect(transcript.getInteraction('approval-before')).toMatchObject({ toolCallId: 'call-1' });
    expect(transcript.getInteraction('approval-after')).toBeUndefined();
    expect(replay([...input, { type: 'interaction.resolved', id: 'approval-after', response: {} }]).getInteraction('approval-after')).toBeUndefined();
  });

  it('clears unanchored deliveries and respects accepted undo of the uncompressed tail', () => {
    const message = { type: 'context.append_message', time: 1_000, message: { id: 'mail-idle', role: 'user', content: [{ type: 'text', text: 'mail' }], origin: { kind: 'agent_message', messageId: 'mail-idle' } } };
    const tail = { type: 'context.append_message', time: 1_500, message: { id: 'mail-tail', role: 'user', content: [{ type: 'text', text: 'tail' }], origin: { kind: 'agent_message', messageId: 'mail-tail' } } };
    expect(replay([message, { type: 'context.clear', time: 2_000 }]).getItems()).toEqual([
      { kind: 'marker', markerId: 'context.clear', marker: 'context.clear', at: new Date(2_000).toISOString() },
    ]);
    expect(replay([message, { type: 'context.clear', time: 2_000 }, { type: 'context.clear', time: 3_000 }]).getItems()).toEqual([
      { kind: 'marker', markerId: 'context.clear', marker: 'context.clear', at: new Date(3_000).toISOString() },
    ]);
    const compacted = replay([message, tail, { type: 'context.apply_compaction', summary: 'summary', compactedCount: 1, time: 2_000 }, { type: 'context.undo', count: 1, time: 3_000 }]);
    expect(compacted.getItems().flatMap((item) => item.kind === 'marker' && item.marker === 'message.delivery' ? [item.markerId] : [])).toEqual(['message-delivery:mail-idle']);
  });

  it('maps undo and clear records to structural removals', () => {
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter('main', {
      turn: (turnId) => transcript.getTurn(turnId),
    });
    for (const record of [
      {
        type: 'context.append_message',
        message: { role: 'user', content: [{ type: 'text', text: 'one' }] },
      },
      {
        type: 'context.append_message',
        message: { role: 'user', content: [{ type: 'text', text: 'two' }] },
      },
    ]) {
      reducer.apply(adapter.add(record));
    }
    const undo = reducer.apply(adapter.add({ type: 'context.undo', count: 1 }));
    expect(undo.acceptedOperations).toEqual([{ op: 'items.remove', ids: ['t1'] }]);
    expect(transcript.getItems().map((item) => item.kind === 'turn' && item.turnId)).toEqual(['t0']);
    const clear = reducer.apply(adapter.add({ type: 'context.clear' }));
    expect(clear.acceptedOperations).toEqual([
      { op: 'items.remove', ids: ['t0'] },
      { op: 'marker.upsert', item: { kind: 'marker', markerId: 'context.clear', marker: 'context.clear', at: undefined } },
    ]);
    expect(transcript.getItems()).toEqual([
      { kind: 'marker', markerId: 'context.clear', marker: 'context.clear', at: undefined },
    ]);
  });

  it('undoes the full suffix from the requested conversation anchor', () => {
    const transcript = replay([
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-old',
        input: [{ type: 'text', text: 'old prompt' }],
        origin: { kind: 'user' },
      },
      { type: 'turn.ended', turnId: 0, reason: 'failed' },
      {
        type: 'turn.prompt',
        turnId: 1,
        promptId: 'prompt-retry',
        input: [{ type: 'text', text: 'retry continuation' }],
        origin: { kind: 'retry' },
      },
      { type: 'turn.ended', turnId: 1, reason: 'completed' },
      { type: 'context.undo', count: 1 },
      {
        type: 'turn.prompt',
        turnId: 2,
        promptId: 'prompt-old',
        revision: 1,
        lineage: { replacesMessageId: 'prompt-old' },
        input: [{ type: 'text', text: 'replacement' }],
        origin: { kind: 'user' },
      },
    ]);
    expect(transcript.getTurn('t0')).toBeUndefined();
    expect(transcript.getTurn('t1')).toBeUndefined();
    expect(transcript.getTurn('t2')).toMatchObject({
      prompt: 'replacement',
      message: { messageId: 'prompt-old', revision: 1 },
    });
  });

  it('projects legacy origins, injected frames, and child run prompts without collapsing ordinals', () => {
    const transcript = replay([
      {
        type: 'context.append_message',
        message: { role: 'user', content: [{ type: 'text', text: 'start' }], origin: { kind: 'user' } },
      },
      {
        type: 'context.append_message',
        message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }], toolCalls: [] },
      },
      {
        type: 'context.append_message',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'mode reminder' }],
          origin: { kind: 'injection', variant: 'permission_mode' },
        },
      },
      {
        type: 'context.append_message',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'hidden parent run' }],
          origin: { kind: 'system_trigger', name: 'subagent' },
        },
      },
      {
        type: 'context.append_message',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'continue' }],
          origin: { kind: 'system_trigger', name: 'goal_continuation' },
        },
      },
      {
        type: 'context.append_message',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'run report' }],
          origin: { kind: 'cron_job', jobId: 'job-1' },
        },
      },
      {
        type: 'context.append_message',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'task output' }],
          origin: { kind: 'background_task', taskId: 'task-1' },
        },
      },
    ]);
    expect(
      transcript.getItems().filter((item) => item.kind === 'turn').map((item) => item.turnId),
    ).toEqual(['t0', 't2', 't3', 't4']);
    expect(transcript.getTurn('t0')?.steps[0]?.frames.at(-1)).toMatchObject({ role: 'assistant', text: 'answer' });
    expect(transcript.getItems().find((item) => item.kind === 'marker' && item.marker === 'message.delivery')).toMatchObject({
      payload: { text: 'mode reminder', delivery: { turnId: undefined, stepId: undefined } },
    });
    expect(transcript.getTurn('t2')).toMatchObject({ prompt: 'continue', origin: { kind: 'other' } });
    expect(transcript.getTurn('t3')?.origin).toMatchObject({ kind: 'cron', taskId: 'job-1' });
    expect(transcript.getTurn('t4')?.origin).toMatchObject({ kind: 'task', taskId: 'task-1' });

    const child = replay(
      [
        {
          type: 'context.append_message',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'scan the repo' }],
            origin: { kind: 'system_trigger', name: 'subagent' },
          },
        },
      ],
      'child-1',
    );
    expect(child.getTurn('t0')).toMatchObject({ prompt: 'scan the repo', origin: { kind: 'other' } });
  });

  it('keeps a queued canonical commit preparing through serialized checkpoint tails until completion', () => {
    const pending = { operationId: 'switch-1', fromModel: 'old', toModel: 'new', mode: 'fresh', state: 'pending' };
    const queued: TranscriptWireRecord = { type: 'prompt.model_switch_queued', entry: { receipt: pending }, time: 1 };
    const commit: TranscriptWireRecord = { type: 'agent.model_switch', operationId: 'switch-1', fromModel: 'old', toModel: 'new', mode: 'fresh', newEpoch: 1, summaryGenerated: false, time: 2 };
    const completed: TranscriptWireRecord = { type: 'prompt.model_switch_status', receipt: { ...pending, state: 'completed', windowEpoch: 1, summaryGenerated: false }, time: 3 };
    const source = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(source);
    const adapter = new TranscriptWireAdapter('main');
    reducer.apply(adapter.add(queued));
    const resumed = new AgentTranscript('main');
    resumed.apply([{ op: 'reset', agentId: 'main', snapshot: source.snapshot() }]);
    const resumedReducer = new TranscriptFactReducer(resumed);
    resumedReducer.restore(JSON.parse(JSON.stringify(reducer.checkpoint())));
    const resumedAdapter = new TranscriptWireAdapter('main');
    resumedAdapter.restore(JSON.parse(JSON.stringify(adapter.checkpoint())));
    resumedReducer.apply(resumedAdapter.add(commit));
    expect(resumed.getItems()).toEqual([expect.objectContaining({ kind: 'marker', markerId: 'model-switch:switch-1', payload: expect.objectContaining({ state: 'preparing', windowEpoch: 1 }) })]);
    expect(resumed.snapshot()).toEqual(replay([queued, commit]).snapshot());
    resumedReducer.apply(resumedAdapter.add(completed));
    expect(resumed.getItems()).toHaveLength(1);
    expect(resumed.snapshot()).toEqual(replay([queued, commit, completed]).snapshot());
    expect(resumed.getItems()[0]).toMatchObject({ payload: { state: 'completed' } });
    expect(resumedAdapter.add({ type: 'config.update', modelAlias: 'new', time: 4 })[0]?.operations).toEqual([
      { op: 'meta.merge', meta: { agent: { model: 'new' } } },
    ]);
  });

  it('accepts older adapter checkpoints without queue identities and retains standalone model markers', () => {
    const source = new TranscriptWireAdapter('main');
    source.add({ type: 'profile.bind', modelAlias: 'old', time: 1 });
    const { queuedModelSwitchIds: _queueIds, ...checkpoint } = JSON.parse(JSON.stringify(source.checkpoint()));
    const restored = new TranscriptWireAdapter('main');
    expect(() => { restored.restore(checkpoint); }).not.toThrow();
    const legacy = restored.add({ type: 'config.update', modelAlias: 'new', time: 2 });
    expect(legacy[0]?.operations).toEqual([
      { op: 'meta.merge', meta: { agent: { model: 'new' } } },
      expect.objectContaining({ op: 'marker.upsert', item: expect.objectContaining({ marker: 'model.switch', payload: { from: 'old', to: 'new' } }) }),
    ]);
    const canonical = restored.add({ type: 'agent.model_switch', operationId: 'standalone', fromModel: 'new', toModel: 'newer', mode: 'direct', time: 3 });
    expect(canonical[0]?.operations).toEqual([
      { op: 'meta.merge', meta: { agent: { model: 'newer' } } },
      expect.objectContaining({ op: 'marker.upsert', item: expect.objectContaining({
        markerId: 'model-switch:standalone', marker: 'model.switch',
        payload: expect.objectContaining({ state: 'completed', change: 'model', from: 'new', to: 'newer', mode: 'direct' }),
      }) }),
    ]);
  });

  it('upserts one compaction through queued, running and committed lifecycle, including checkpoint tails', () => {
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter('main');
    reducer.apply(adapter.add({ type: 'full_compaction.begin', source: 'manual', queued: true, time: 1000 }));
    const id = transcript.getItems()[0];
    expect(id).toMatchObject({ payload: { phase: 'queued' } });
    reducer.apply(adapter.add({ type: 'full_compaction.begin', source: 'manual', time: 2000 }));
    expect(transcript.getItems()).toEqual([expect.objectContaining({ markerId: id?.kind === 'marker' ? id.markerId : '', payload: expect.objectContaining({ phase: 'running' }) })]);
    const restored = new TranscriptWireAdapter('main');
    restored.restore(JSON.parse(JSON.stringify(adapter.checkpoint())));
    reducer.apply(restored.finish());
    expect(transcript.getItems()[0]).toMatchObject({ payload: { phase: 'interrupted' } });
    transcript.apply(restored.activeCompactionOperations());
    expect(transcript.getItems()[0]).toMatchObject({ payload: { phase: 'running' } });
    reducer.apply(restored.add({ type: 'context.apply_compaction', summary: 'committed summary', time: 3000 }));
    reducer.apply(restored.add({ type: 'full_compaction.complete', time: 3001 }));
    reducer.apply(restored.add({ type: 'compaction.completed', result: { summary: 'committed summary' }, time: 3002 }));
    expect(transcript.getItems()).toHaveLength(1);
    expect(transcript.getItems()[0]).toMatchObject({ at: new Date(3000).toISOString(), payload: { phase: 'completed', startedAt: new Date(2000).toISOString() } });
    expect(transcript.snapshot()).toEqual(replay([
      { type: 'full_compaction.begin', source: 'manual', queued: true, time: 1000 },
      { type: 'full_compaction.begin', source: 'manual', time: 2000 },
      { type: 'context.apply_compaction', summary: 'committed summary', time: 3000 },
      { type: 'full_compaction.complete', time: 3001 },
    ]).snapshot());
  });


  it('keeps queued cancellation separate from an active run, preserves failures on cold replay and never invents a commit', () => {
    const records: TranscriptWireRecord[] = [
      { type: 'full_compaction.begin', source: 'auto', time: 1000 },
      { type: 'full_compaction.begin', source: 'manual', queued: true, time: 2000 },
      { type: 'full_compaction.cancel', queued: true, time: 3000 },
      { type: 'full_compaction.cancel', reason: 'Summary request exhausted retries', time: 4000 },
      { type: 'full_compaction.begin', source: 'auto', time: 5000 },
      { type: 'full_compaction.complete', time: 6000 },
      { type: 'context.apply_compaction', summary: 'old successful record', time: 7000 },
    ];
    expect(replay(records).getItems()).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ phase: 'failed', reason: 'Summary request exhausted retries' }) }),
      expect.objectContaining({ payload: expect.objectContaining({ phase: 'cancelled' }) }),
      expect.objectContaining({ payload: expect.objectContaining({ phase: 'interrupted' }) }),
      expect.objectContaining({ payload: expect.objectContaining({ phase: 'completed', summary: 'old successful record' }) }),
    ]);
  });


  it('retracts discarded streaming frames idempotently in stores and subscriber grades', () => {
    const seed: TranscriptOperation[] = [turnOp(0), { ...stepOp, turnId: 't0', step: { ...stepOp.step, turnId: 't0', stepId: 'step-fixture' } },
      { op: 'frame.upsert', turnId: 't0', stepId: 'step-fixture', frame: { kind: 'thinking', frameId: 'failed-think', text: 'discarded' } },
      { op: 'frame.upsert', turnId: 't0', stepId: 'step-fixture', frame: { kind: 'tool', frameId: 'failed-tool', toolCallId: 'failed-call', name: 'Read', state: 'running' } },
      { op: 'frame.upsert', turnId: 't0', stepId: 'step-fixture', frame: { kind: 'thinking', frameId: 'kept-think', text: 'successful' } },
    ];
    const removes: TranscriptOperation[] = ['failed-think', 'failed-tool'].map((frameId) => ({ op: 'frame.remove', turnId: 't0', stepId: 'step-fixture', frameId }));
    expect(removes.map((op) => transcriptOperationSchema.parse(op))).toEqual(removes);
    expect(filterOpsForGrade('turn', removes)).toEqual([]);
    expect(filterOpsForGrade('block', removes)).toEqual(removes);
    expect(filterOpsForGrade('delta', removes)).toEqual(removes);
    expect(isAppendOnly(removes)).toBe(false);
    const tx = new AgentTranscript('main');
    const draft = new AgentTranscriptDraft('main');
    for (const target of [tx, draft]) {
      target.apply(seed);
      expect(target.apply(removes)).toMatchObject({ toolCallCountDelta: -1 });
      expect(target.apply(removes)).toMatchObject({ accepted: [], toolCallCountDelta: 0 });
      expect(target.getToolCall('failed-call')).toBeUndefined();
      expect(target.getTurn('t0')!.steps[0]!.frames.map((frame) => frame.frameId)).toEqual(['kept-think']);
    }
    expect(draft.snapshot()).toEqual(tx.snapshot());
  });


  it('retains response instance and provider response metadata in canonical schema round trips', () => {
    const frame = transcriptOperationSchema.parse({ op: 'frame.upsert', turnId: 't0', stepId: 'step-fixture', frame: { kind: 'thinking', frameId: 'item-fixture', text: 'fixture summary', responseInstanceId: 'attempt-fixture', recordedStepId: 'step-fixture' } });
    expect(frame).toMatchObject({ frame: { responseInstanceId: 'attempt-fixture', recordedStepId: 'step-fixture' } });
    const step = transcriptOperationSchema.parse({ op: 'step.upsert', turnId: 't0', step: { kind: 'step', stepId: 'step-fixture', turnId: 't0', ordinal: 1, state: 'completed', providerResponseId: 'response-fixture' } });
    expect(step).toMatchObject({ step: { providerResponseId: 'response-fixture' } });
  });


  it('classifies same-model resume, effort changes, context rebuilds and real model switches without changing the journal', () => {
    const adapter = new TranscriptWireAdapter('child');
    adapter.add({ type: 'profile.bind', modelAlias: 'example/model', thinkingEffort: 'high', time: 1 });
    const restored = new TranscriptWireAdapter('child');
    restored.restore(JSON.parse(JSON.stringify(adapter.checkpoint())));
    const change = (operationId: string, thinking: string, mode = 'direct', toModel = 'example/model') => {
      const facts = restored.add({ type: 'agent.model_switch', operationId, fromModel: 'example/model', toModel, thinking, mode, oldEpoch: 0, newEpoch: mode === 'direct' ? 0 : 1 });
      return facts[0]?.operations.find((op) => op.op === 'marker.upsert');
    };
    expect(change('resume:parent:1', 'high')).toMatchObject({ item: { payload: { change: 'resume', state: 'completed' } } });
    restored.add({ type: 'prompt.model_switch_queued', entry: { receipt: { operationId: 'resume:parent:2', fromModel: 'example/model', toModel: 'example/model', mode: 'direct', state: 'pending' } } });
    expect(change('resume:parent:2', 'low')).toMatchObject({ item: { payload: { change: 'effort' } } });
    expect(restored.add({ type: 'prompt.model_switch_status', receipt: { operationId: 'resume:parent:2', fromModel: 'example/model', toModel: 'example/model', mode: 'direct', state: 'completed', binding: { thinking: 'low' } } })[0]?.operations.find((op) => op.op === 'marker.upsert')).toMatchObject({ item: { payload: { change: 'effort', state: 'completed' } } });
    expect(change('resume:parent:3', 'low', 'fresh')).toMatchObject({ item: { payload: { change: 'context' } } });
    expect(change('resume:parent:4', 'low', 'direct', 'example/other')).toMatchObject({ item: { payload: { change: 'model' } } });
  });

  it('projects notes metadata alongside todos, including notes-only writes and restored checkpoints', () => {
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter('main');
    const meta = {
      rev: 2, hash: 'abc123', writtenTurn: 4, writtenStep: 't4.3',
      coveredMessageId: 'msg-4', windowEpoch: 1,
    };
    const notes = {
      goal: 'Ship', directives: 'Read only', decided: 'Reuse channel', rejected: 'New endpoint',
      evidence: 'Tests pass', files: 'example.ts', next: 'Review', open: 'None', future_section: 'Keep future text',
    };
    reducer.apply(adapter.add({ type: 'tools.update_store', key: 'todo', value: [{ title: 'keep', status: 'pending' }] }));
    reducer.apply(adapter.add({ type: 'tools.update_store', key: 'todo_notes', value: { notes, notesMeta: meta } }));
    const checkpoint = adapter.checkpoint();
    const restored = new TranscriptWireAdapter('main');
    restored.restore(checkpoint);
    reducer.apply(restored.add({ type: 'tools.update_store', key: 'todo', value: [{ title: 'next', status: 'in_progress' }] }));
    const todo = transcript.getTodo('todo');
    expect(todo).toMatchObject({ items: [{ title: 'next', status: 'in_progress' }], notes, notesMeta: meta });
    expect(transcriptOperationSchema.parse({ op: 'todo.upsert', todo })).toMatchObject({ todo: { notes, notesMeta: meta } });
    reducer.apply(restored.add({ type: 'tools.update_store', key: 'todo_notes', value: { notesMeta: { ...meta, rev: 3 } } }));
    expect(transcript.getTodo('todo')).toMatchObject({ items: [{ title: 'next', status: 'in_progress' }], notesMeta: { rev: 3 } });
    expect(transcript.getTodo('todo')?.notes).toBeUndefined();
    reducer.apply(restored.add({ type: 'tools.update_store', key: 'todo_notes', value: {} }));
    expect(transcript.getTodo('todo')).toMatchObject({ items: [{ title: 'next', status: 'in_progress' }] });
    expect(transcript.getTodo('todo')?.notesMeta).toBeUndefined();
  });

  it('keeps last readable notes with visible incompatibility diagnostics and recovers on a valid clear', () => {
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter('main');
    reducer.apply(adapter.add({ type: 'tools.update_store', key: 'todo_notes', value: { notes: { directives: 'KEEP', future: 'future text' } } }));
    for (const value of [{ notes: { future: { invalid: true } } }, { notes: { directives: 42 } }, 'bad payload']) {
      reducer.apply(adapter.add({ type: 'tools.update_store', key: 'todo_notes', value }));
      expect(transcript.getTodo('todo')?.notes).toEqual({ directives: 'KEEP', future: 'future text' });
      expect(transcript.getTodo('todo')?.notesStatus).toMatchObject({ state: 'incompatible', wireOrdinal: expect.any(Number), schemaVersion: 1 });
      const todo = transcript.getTodo('todo');
      expect(transcriptOperationSchema.parse({ op: 'todo.upsert', todo })).toMatchObject({ todo: { notesStatus: { state: 'incompatible' } } });
    }
    const restored = new TranscriptWireAdapter('main');
    restored.restore(adapter.checkpoint());
    reducer.apply(restored.add({ type: 'tools.update_store', key: 'todo', value: [] }));
    expect(transcript.getTodo('todo')?.notesStatus?.state).toBe('incompatible');
    reducer.apply(restored.add({ type: 'tools.update_store', key: 'todo_notes', value: {} }));
    expect(transcript.getTodo('todo')?.notes).toBeUndefined();
    expect(transcript.getTodo('todo')?.notesStatus).toBeUndefined();
    const unreadable = replay([{ type: 'tools.update_store', key: 'todo_notes', value: { notes: { future: 42 } } }]);
    expect(unreadable.getTodo('todo')?.notes).toBeUndefined();
    expect(unreadable.getTodo('todo')?.notesStatus?.state).toBe('incompatible');
  });

  it('restores all goal budget counters and clears limits through full replacement records', () => {
    const records = [
      { type: 'goal.create', goalId: 'goal-budget', objective: 'bounded work' },
      { type: 'goal.update', turnsUsed: 2, tokensUsed: 100, wallClockMs: 5_000,
        budgetLimits: { turnBudget: 2, tokenBudget: 100, wallClockBudgetMs: 5_000 } },
    ];
    const before = replay(records).getMeta().goal;
    expect(before).toMatchObject({ goalId: 'goal-budget', turnsUsed: 2, budgetUsed: 100, wallClockMs: 5_000,
      budgetLimit: 100, turnBudget: 2, wallClockBudgetMs: 5_000 });
    const after = replay([...records, { type: 'goal.update', budgetLimits: { turnBudget: 3 } }]).getMeta().goal;
    expect(after).toMatchObject({ turnsUsed: 2, budgetUsed: 100, wallClockMs: 5_000, turnBudget: 3 });
    expect(after?.budgetLimit).toBeUndefined();
    expect(after?.wallClockBudgetMs).toBeUndefined();
    const cleared = replay([...records, { type: 'goal.update', budgetLimits: {} }]).getMeta().goal;
    expect(cleared).toMatchObject({ turnsUsed: 2, budgetUsed: 100, wallClockMs: 5_000 });
    expect(cleared?.budgetLimit).toBeUndefined();
    expect(cleared?.turnBudget).toBeUndefined();
    expect(cleared?.wallClockBudgetMs).toBeUndefined();
  });

  it('folds todo, goal, plan, task, and interruption facts through the shared reducer', () => {
    const transcript = replay([
      { type: 'tools.update_store', key: 'todo', value: [{ title: 'old', status: 'pending' }], time: 1 },
      {
        type: 'tools.update_store',
        key: 'todo',
        value: [
          { title: 'test', status: 'in_progress' },
          { title: 'ship', status: 'pending' },
          { title: 'invalid' },
        ],
        time: 2,
      },
      { type: 'goal.create', goalId: 'goal-1', objective: 'ship', completionCriterion: 'green', time: 3 },
      { type: 'goal.update', status: 'blocked', tokensUsed: 120, budgetLimits: { tokenBudget: 500 }, time: 4 },
      { type: 'plan_mode.enter', id: 'plan-1', time: 5 },
      { type: 'plan.revision', id: 'plan-1', path: 'agents/main/plan/v2.md', version: 2, time: 6 },
      {
        type: 'task.started',
        info: { taskId: 'shell-1', kind: 'process', status: 'running', description: 'test', command: 'echo passed', ownerTurnId: 0, startedAt: 9 },
        time: 9,
      },
      {
        type: 'task.started',
        info: { taskId: 'agent-1', kind: 'agent', status: 'running', agentId: 'child-1', startedAt: 10 },
        time: 10,
      },
      {
        type: 'task.terminated',
        info: { taskId: 'shell-1', kind: 'process', status: 'completed', startedAt: 9, endedAt: 11 },
        outputTail: 'passed',
        time: 11,
      },
      { type: 'turn.cancel', turnId: 0, target: 'active', reason: 'user_cancelled', time: 12 },
    ]);
    expect(transcript.getTodos().get('todo')).toMatchObject({
      items: [
        { title: 'test', status: 'in_progress' },
        { title: 'ship', status: 'pending' },
      ],
      updatedAt: new Date(2).toISOString(),
    });
    expect(transcript.getMeta()).toMatchObject({
      goal: {
        objective: 'ship',
        status: 'blocked',
        completionCriterion: 'green',
        budgetUsed: 120,
        budgetLimit: 500,
      },
      modes: { plan: { reviewPath: 'agents/main/plan/v2.md', version: 2 } },
    });
    expect(transcript.getTasks().get('shell-1')).toMatchObject({
      kind: 'shell',
      state: 'completed',
      command: 'echo passed',
      ownerTurnId: 0,
      outputTail: 'passed',
    });
    expect(transcriptTaskSchema.parse(transcript.getTasks().get('shell-1'))).toMatchObject({ command: 'echo passed', ownerTurnId: 0 });
    expect(transcript.getTasks().has('agent-1')).toBe(false);
    expect(
      transcript.getItems().filter((item) => item.kind === 'taskref').map((item) => item.taskId),
    ).toEqual(['shell-1', 'agent-1']);
    expect(
      transcript.getItems().filter((item) => item.kind === 'marker').map((item) => item.marker),
    ).toEqual(['goal', 'goal', 'plan.enter', 'plan.revision', 'interruption']);
  });

  it('projects reviewer provenance from an approval resolution', () => {
    const transcript = replay([
      { type: 'interaction.request', id: 'review-1', kind: 'approval', toolCallId: 'call-1', request: { toolName: 'Bash' } },
      { type: 'interaction.resolved', id: 'review-1', response: {
        decision: 'approved', feedback: 'Approved by reviewer: Matches request',
        reviewer: { backend: 'model', reason: 'Matches request', confidence: 0.97 },
      } },
    ]);
    expect(transcript.getInteraction('review-1')).toMatchObject({
      state: 'approved', reviewer: { backend: 'model', reason: 'Matches request', confidence: 0.97 },
    });
  });

  it('resolves interaction outcomes and cancels pending interactions at cold replay completion', () => {
    const transcript = replay([
      {
        type: 'interaction.request',
        id: 'approval-1',
        kind: 'approval',
        toolCallId: 'call-1',
        request: { toolName: 'Bash' },
        origin: { agentId: 'main', turnId: 1 },
      },
      {
        type: 'interaction.resolved',
        id: 'approval-1',
        response: { decision: 'approved', scope: 'session' },
      },
      {
        type: 'interaction.request',
        id: 'question-1',
        kind: 'question',
        request: {
          questions: [
            { question: 'Choose?', options: [{ label: 'Alpha' }, { label: 'Beta' }] },
          ],
        },
      },
      { type: 'interaction.resolved', id: 'question-1', response: null },
      {
        type: 'interaction.request',
        id: 'pending-1',
        kind: 'approval',
        request: { toolCallId: 'call-2', toolName: 'Write' },
      },
      { type: 'interaction.request', id: 'ignored-1', kind: 'user_tool', request: {} },
    ]);
    expect([...transcript.getInteractions().values()]).toEqual([
      expect.objectContaining({
        interactionId: 'approval-1',
        state: 'approved',
        anchor: { kind: 'tool_call', toolCallId: 'call-1' },
      }),
      expect.objectContaining({
        interactionId: 'question-1',
        state: 'dismissed',
        response: null,
        request: {
          question_id: 'question-1',
          questions: [
            expect.objectContaining({
              id: 'q_0',
              options: [
                expect.objectContaining({ id: 'opt_0_0' }),
                expect.objectContaining({ id: 'opt_0_1' }),
              ],
            }),
          ],
        },
      }),
      expect.objectContaining({
        interactionId: 'pending-1',
        state: 'cancelled',
        anchor: { kind: 'tool_call', toolCallId: 'call-2' },
      }),
    ]);
  });

  it('rebuilds the latest retry and retains it as a past failure after cold recovery', () => {
    const transcript = new AgentTranscript('child');
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter('child');
    reducer.apply(adapter.add({ type: 'turn.prompt', turnId: 0, origin: { kind: 'other' }, time: 1_000 }));
    for (const failedAttempt of [1, 2]) {
      reducer.apply(adapter.add({ type: 'turn.step.retrying', turnId: 0, step: 1,
        failedAttempt, nextAttempt: failedAttempt + 1, maxAttempts: 5, delayMs: 100,
        errorName: 'APIConnectionError', errorMessage: 'Connection closed', time: 2_000 + failedAttempt }));
    }
    expect(transcript.getTurn('t0')?.steps[0]).toMatchObject({ state: 'running', retry: { failedAttempt: 2 } });
    reducer.apply(adapter.finish());
    expect(transcript.getTurn('t0')).toMatchObject({ state: 'cancelled', cancellation: 'recovery' });
    expect(transcript.getTurn('t0')?.steps[0]).toMatchObject({ state: 'interrupted', retry: { failedAttempt: 2 } });
    expect(agentTranscriptSnapshotSchema.safeParse(transcript.snapshot()).success).toBe(true);
  });

  it('restores durable step interruption reasons and clears superseded retry progress', () => {
    const records: TranscriptWireRecord[] = [
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        input: [{ type: 'text', text: 'start' }],
        origin: { kind: 'user' },
        time: 1_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
        time: 2_000,
      },
      {
        type: 'turn.step.retrying',
        turnId: 0,
        step: 1,
        stepId: 'step-1',
        failedAttempt: 1,
        nextAttempt: 2,
        maxAttempts: 3,
        delayMs: 100,
        errorName: 'Error',
        errorMessage: 'retry',
        time: 3_000,
      },
      {
        type: 'turn.step.interrupted',
        turnId: 0,
        step: 1,
        stepId: 'step-1',
        reason: 'error',
        message: 'failed permanently',
        time: 4_000,
      },
    ];
    const withoutRetry = replay(records.filter((record) => record.type !== 'turn.step.retrying'));
    const withRetry = replay(records);

    expect(withRetry.snapshot()).toEqual(withoutRetry.snapshot());
    expect(withRetry.getTurn('t0')?.steps[0]).toMatchObject({
      stepId: 'step-1',
      state: 'interrupted',
      endReason: 'error',
      endMessage: 'failed permanently',
      endedAt: new Date(4_000).toISOString(),
    });
  });

  it('creates a missing interrupted step from a durable record', () => {
    const store = replay([
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        input: [{ type: 'text', text: 'start' }],
        origin: { kind: 'user' },
        time: 1_000,
      },
      {
        type: 'turn.step.interrupted',
        turnId: 0,
        step: 1,
        reason: 'user_cancelled',
        time: 2_000,
      },
    ]);

    expect(store.getTurn('t0')?.steps).toEqual([
      {
        kind: 'step',
        stepId: 't0.1',
        turnId: 't0',
        ordinal: 1,
        state: 'interrupted',
        frames: [],
        endedAt: new Date(2_000).toISOString(),
        endReason: 'user_cancelled',
      },
    ]);
  });

  it('pairs turn.steer with the following append_message and anchors the frame on the next step', () => {
    const coldRecords: TranscriptWireRecord[] = [
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        input: [{ type: 'text', text: 'start' }],
        origin: { kind: 'user' },
        time: 1_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
        time: 2_000,
      },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'content.part',
          turnId: 0,
          stepUuid: 'step-1',
          uuid: 'part-a',
          part: { type: 'text', text: 'working' },
        },
        time: 3_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.end', turnId: 0, step: 1, uuid: 'step-1' },
        time: 4_000,
      },
      {
        type: 'turn.steer',
        turnId: 0,
        promptId: 'steer-1',
        input: [{ type: 'text', text: 'steer this' }],
        origin: { kind: 'user' },
        time: 5_000,
      },
      {
        type: 'context.append_message',
        message: {
          id: 'steer-1',
          role: 'user',
          content: [{ type: 'text', text: 'steer this' }],
          origin: { kind: 'user' },
        },
        time: 5_100,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 2, uuid: 'step-2' },
        time: 6_000,
      },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'content.part',
          turnId: 0,
          stepUuid: 'step-2',
          uuid: 'part-b',
          part: { type: 'text', text: 'after steer' },
        },
        time: 7_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.end', turnId: 0, step: 2, uuid: 'step-2' },
        time: 8_000,
      },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 9_000 },
    ];
    const liveRecords = coldRecords.filter((record) => record.type !== 'context.append_message');
    const cold = replay(coldRecords);
    const live = replay(liveRecords);
    expect(cold.snapshot()).toEqual(live.snapshot());
    expect(
      cold.getItems().filter((item) => item.kind === 'turn').map((item) => item.turnId),
    ).toEqual(['t0']);
    const turn = cold.getTurn('t0');
    expect(turn?.steps.map((step) => step.stepId)).toEqual(['step-1', 'step-2']);
    expect(turn?.steps[0]?.frames.map((frame) => frame.frameId)).toEqual(['part-a']);
    expect(turn?.steps[1]?.frames.map((frame) => ({
      frameId: frame.frameId,
      kind: frame.kind,
      role: frame.kind === 'text' ? frame.role : undefined,
      text: frame.kind === 'text' || frame.kind === 'thinking' ? frame.text : undefined,
    }))).toEqual([
      { frameId: 'steer-1', kind: 'text', role: 'user', text: 'steer this' },
      { frameId: 'part-b', kind: 'text', role: 'assistant', text: 'after steer' },
    ]);
  });

  it('preserves sanitized user provenance on a steered frame', () => {
    const transcript = replay([
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        input: [{ type: 'text', text: 'start' }],
        origin: { kind: 'user' },
        time: 1_000,
      },
      {
        type: 'turn.steer',
        turnId: 0,
        promptId: 'steer-1',
        input: [{ type: 'text', text: 'follow the skill' }],
        origin: {
          kind: 'user',
          skillActivations: [
            {
              activationId: 'activation-1',
              skillName: 'review',
              skillArgs: 'focused',
              path: 'C:/private/skill.md',
            },
          ],
        },
        time: 2_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
        time: 3_000,
      },
    ]);

    const frame = transcript.getTurn('t0')?.steps[0]?.frames[0];
    expect(frame).toMatchObject({
      kind: 'text',
      role: 'user',
      origin: {
        kind: 'user',
        skillActivations: [{ skillName: 'review', skillArgs: 'focused' }],
      },
    });
    expect(JSON.stringify(frame)).not.toContain('C:/private/skill.md');
    expect(JSON.stringify(frame)).not.toContain('activation-1');
  });

  it('does not let a marker-origin message consume a user steer credit', () => {
    const transcript = replay([
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        input: [{ type: 'text', text: 'start' }],
        origin: { kind: 'user' },
        time: 1_000,
      },
      {
        type: 'turn.steer',
        turnId: 0,
        input: [{ type: 'text', text: 'same content' }],
        origin: { kind: 'user' },
        time: 2_000,
      },
      {
        type: 'context.append_message',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'same content' }],
          toolCalls: [],
          origin: { kind: 'skill_activation', trigger: 'auto', skillName: 'review' },
        },
        time: 3_000,
      },
      {
        type: 'context.append_message',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'same content' }],
          toolCalls: [],
          origin: { kind: 'user' },
        },
        time: 4_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
        time: 5_000,
      },
    ]);

    expect(transcript.getItems().filter((item) => item.kind === 'turn')).toHaveLength(1);
    expect(transcript.getTurn('t0')?.steps[0]?.frames[0]).toMatchObject({
      kind: 'text',
      role: 'user',
      text: 'same content',
    });
  });

  it('drops a steer frame when no later step begins and still suppresses the paired append_message', () => {
    const transcript = replay([
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        input: [{ type: 'text', text: 'start' }],
        origin: { kind: 'user' },
        time: 1_000,
      },
      {
        type: 'turn.steer',
        turnId: 0,
        promptId: 'steer-1',
        input: [{ type: 'text', text: 'steer this' }],
        origin: { kind: 'user' },
        time: 2_000,
      },
      {
        type: 'context.append_message',
        message: {
          id: 'steer-1',
          role: 'user',
          content: [{ type: 'text', text: 'steer this' }],
          origin: { kind: 'user' },
        },
        time: 2_100,
      },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 3_000 },
    ]);
    expect(
      transcript.getItems().filter((item) => item.kind === 'turn').map((item) => item.turnId),
    ).toEqual(['t0']);
    expect(transcript.getTurn('t0')?.steps).toEqual([]);
  });

  it('does not create a ghost turn when the paired append_message is replayed twice', () => {
    const transcript = replay([
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        input: [{ type: 'text', text: 'start' }],
        origin: { kind: 'user' },
        time: 1_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
        time: 2_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.end', turnId: 0, step: 1, uuid: 'step-1' },
        time: 3_000,
      },
      {
        type: 'turn.steer',
        turnId: 0,
        promptId: 'steer-1',
        input: [{ type: 'text', text: 'steer this' }],
        origin: { kind: 'user' },
        time: 4_000,
      },
      {
        type: 'context.append_message',
        message: {
          id: 'steer-1',
          role: 'user',
          content: [{ type: 'text', text: 'steer this' }],
          origin: { kind: 'user' },
        },
        time: 4_100,
      },
      {
        type: 'context.append_message',
        message: {
          id: 'steer-1',
          role: 'user',
          content: [{ type: 'text', text: 'steer this' }],
          origin: { kind: 'user' },
        },
        time: 4_200,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 2, uuid: 'step-2' },
        time: 5_000,
      },
    ]);
    expect(
      transcript.getItems().filter((item) => item.kind === 'turn').map((item) => item.turnId),
    ).toEqual(['t0']);
    expect(transcript.getTurn('t0')?.steps[1]?.frames[0]).toMatchObject({
      frameId: 'steer-1',
      role: 'user',
      text: 'steer this',
    });
  });

  it('pairs a promptId-less steer with the next compatible user append without a ghost turn', () => {
    const transcript = replay([
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        input: [{ type: 'text', text: 'start' }],
        origin: { kind: 'user' },
        time: 1_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
        time: 2_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.end', turnId: 0, step: 1, uuid: 'step-1' },
        time: 3_000,
      },
      {
        type: 'turn.steer',
        turnId: 0,
        input: [{ type: 'text', text: 'legacy steer' }],
        origin: { kind: 'user' },
        time: 4_000,
      },
      {
        type: 'context.append_message',
        message: {
          id: 'steer-legacy',
          role: 'user',
          content: [{ type: 'text', text: 'legacy steer' }],
          origin: { kind: 'user' },
        },
        time: 4_100,
      },
      {
        type: 'context.append_message',
        message: {
          id: 'steer-legacy',
          role: 'user',
          content: [{ type: 'text', text: 'legacy steer' }],
          origin: { kind: 'user' },
        },
        time: 4_200,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 2, uuid: 'step-2' },
        time: 5_000,
      },
    ]);
    expect(
      transcript.getItems().filter((item) => item.kind === 'turn').map((item) => item.turnId),
    ).toEqual(['t0']);
    expect(transcript.getTurn('t0')?.steps[1]?.frames[0]).toMatchObject({
      role: 'user',
      text: 'legacy steer',
    });
  });

  it('keeps media-only steer text and attachments on the next step', () => {
    const coldRecords: TranscriptWireRecord[] = [
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        input: [{ type: 'text', text: 'start' }],
        origin: { kind: 'user' },
        time: 1_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
        time: 2_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.end', turnId: 0, step: 1, uuid: 'step-1' },
        time: 3_000,
      },
      {
        type: 'turn.steer',
        turnId: 0,
        promptId: 'steer-1',
        input: [{ type: 'image', source: { kind: 'session_media', file_id: 'file-steer' } }],
        origin: { kind: 'user' },
        time: 4_000,
      },
      {
        type: 'context.append_message',
        message: {
          id: 'steer-1',
          role: 'user',
          content: [{ type: 'image', source: { kind: 'session_media', file_id: 'file-steer' } }],
          origin: { kind: 'user' },
        },
        time: 4_100,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 2, uuid: 'step-2' },
        time: 5_000,
      },
    ];
    const liveRecords = coldRecords.filter((record) => record.type !== 'context.append_message');
    const cold = replay(coldRecords);
    const live = replay(liveRecords);
    expect(cold.snapshot()).toEqual(live.snapshot());
    expect(
      cold.getItems().filter((item) => item.kind === 'turn').map((item) => item.turnId),
    ).toEqual(['t0']);
    expect(cold.getTurn('t0')?.steps[1]?.frames[0]).toMatchObject({
      frameId: 'steer-1',
      role: 'user',
      text: '',
      attachmentIds: ['steer-1.att1'],
    });
    expect(cold.getAttachment('steer-1.att1')).toMatchObject({
      source: { kind: 'session_media', fileId: 'file-steer' },
      owner: { kind: 'frame', turnId: 't0', stepId: 'step-2', frameId: 'steer-1' },
    });
  });

  it('closes every running step and tool at turn end and closes an open tail at finish', () => {
    const ended = replay([
      {
        type: 'turn.prompt',
        turnId: 0,
        input: [{ type: 'text', text: 'run' }],
        origin: { kind: 'user' },
        time: 1_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
        time: 2_000,
      },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'tool.call',
          turnId: 0,
          stepUuid: 'step-1',
          toolCallId: 'call-1',
          name: 'Bash',
          args: { command: 'sleep 1' },
        },
        time: 3_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 2, uuid: 'step-2' },
        time: 3_500,
      },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 4_000 },
    ]);
    const endedTurn = ended.getTurn('t0');
    expect(endedTurn?.state).toBe('completed');
    expect(endedTurn?.steps.map((step) => step.state)).toEqual(['interrupted', 'interrupted']);
    expect(endedTurn?.steps[0]?.frames[0]).toMatchObject({
      kind: 'tool',
      state: 'interrupted',
      startedAt: new Date(3_000).toISOString(),
      endedAt: new Date(4_000).toISOString(),
    });
    expect(ended.getMeta()).toMatchObject({
      activity: 'idle',
      agent: {
        phase: {
          kind: 'ended',
          turnId: 0,
          reason: 'completed',
          at: 4_000,
        },
      },
    });

    const unfinished = replay([
      {
        type: 'turn.prompt',
        turnId: 0,
        input: [{ type: 'text', text: 'run' }],
        origin: { kind: 'user' },
        time: 10_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
        time: 11_000,
      },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'tool.call',
          turnId: 0,
          stepUuid: 'step-1',
          toolCallId: 'call-1',
          name: 'Read',
          args: { path: '/tmp/a' },
        },
        time: 12_000,
      },
    ]);
    expect(unfinished.getTurn('t0')).toMatchObject({
      state: 'cancelled',
      endedAt: new Date(12_000).toISOString(),
      steps: [
        expect.objectContaining({
          state: 'interrupted',
          endedAt: new Date(12_000).toISOString(),
          frames: [
            expect.objectContaining({
              state: 'interrupted',
              startedAt: new Date(12_000).toISOString(),
              endedAt: new Date(12_000).toISOString(),
            }),
          ],
        }),
      ],
    });

    const untimed = replay([
      { type: 'turn.prompt', turnId: 0, input: [], origin: { kind: 'user' } },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
      },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'tool.call',
          turnId: 0,
          stepUuid: 'step-1',
          toolCallId: 'call-1',
          name: 'Read',
        },
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'tool.result', toolCallId: 'call-1', result: { output: 'ok' } },
      },
      { type: 'turn.ended', turnId: 0, reason: 'completed' },
    ]);
    expect(untimed.getTurn('t0')?.steps[0]?.frames[0]).toMatchObject({
      state: 'done',
      startedAt: undefined,
      endedAt: undefined,
    });
  });

  it('restores running activity and phase when a new prompt follows an ended turn', () => {
    const transcript = new AgentTranscript('main');
    const adapter = new TranscriptWireAdapter('main');
    const reducer = new TranscriptFactReducer(transcript);
    for (const record of [
      { type: 'turn.prompt', turnId: 0, input: [], origin: { kind: 'user' }, time: 1_000 },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 2_000 },
      { type: 'turn.prompt', turnId: 1, input: [], origin: { kind: 'task', taskId: 'task-1' }, time: 3_000 },
    ]) reducer.apply(adapter.add(record));
    expect(transcript.getTurn('t1')?.state).toBe('running');
    expect(transcript.snapshot().meta).toMatchObject({
      activity: 'turn',
      agent: { phase: { kind: 'running', turnId: 1, since: 3_000 } },
    });
  });

  it.each(['interrupted', 'error'] as const)(
    'keeps durable step.end finishReason=%s aligned with the live interrupted state',
    (finishReason) => {
      const transcript = replay([
        { type: 'turn.prompt', turnId: 0, input: [], origin: { kind: 'user' }, time: 1_000 },
        {
          type: 'context.append_loop_event',
          event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
          time: 2_000,
        },
        {
          type: 'context.append_loop_event',
          event: { type: 'step.end', turnId: 0, step: 1, uuid: 'step-1', finishReason },
          time: 3_000,
        },
        {
          type: 'turn.ended',
          turnId: 0,
          reason: finishReason === 'error' ? 'failed' : 'cancelled',
          time: 4_000,
        },
      ]);
      expect(transcript.getTurn('t0')?.steps[0]).toMatchObject({
        state: 'interrupted',
        finishReason,
        endReason: finishReason,
      });
    },
  );

  it('keeps an unprompted turn running across step.end(error) while failure recovery continues to the next step', () => {
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter('main', {
      turn: (turnId) => transcript.getTurn(turnId),
      task: (taskId) => transcript.getTask(taskId),
      todo: (todoId) => transcript.getTodo(todoId),
      prompt: (promptId) => transcript.getPrompt(promptId),
    });

    for (const record of [
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
        time: 1_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.end', turnId: 0, step: 1, uuid: 'step-1', finishReason: 'error' },
        time: 2_000,
      },
    ] satisfies readonly TranscriptWireRecord[]) {
      reducer.apply(adapter.add(record));
    }

    expect(transcript.getTurn('t0')?.state).toBe('running');
    expect(transcript.getTurn('t0')?.endedAt).toBeUndefined();

    for (const record of [
      {
        type: 'context.append_message',
        message: {
          id: 'recovery-1',
          role: 'user',
          content: [{ type: 'text', text: '继续' }],
          origin: { kind: 'system_trigger', name: 'failure_recovery_hook' },
        },
        delivery: {
          deliveryId: 'dlv-1',
          messageId: 'recovery-1',
          turnId: 0,
          stepId: 'step-2',
          step: 2,
          deliveredAt: new Date(2_500).toISOString(),
          origin: 'system',
        },
        time: 2_500,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 2, uuid: 'step-2' },
        time: 3_000,
      },
    ] satisfies readonly TranscriptWireRecord[]) {
      reducer.apply(adapter.add(record));
    }

    expect(transcript.getTurn('t0')?.state).toBe('running');
    expect(transcript.getTurn('t0')?.endedAt).toBeUndefined();
    expect(transcript.getTurn('t0')?.error).toBeUndefined();
    expect(transcript.getTurn('t0')?.cancellation).toBeUndefined();
  });

  it.each([false, true])('deduplicates a projected task notification from its context echo (canonical=%s)', (canonical) => {
    const transcript = replay([
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        input: [{ type: 'text', text: 'Run the fixture suite in the background.' }],
        origin: { kind: 'user' },
        time: 1_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
        time: 2_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.end', turnId: 0, step: 1, uuid: 'step-1' },
        time: 3_000,
      },
      {
        type: 'task.notified',
        notificationType: 'task.completed',
        title: 'Background process completed',
        body: 'pnpm test — 42 passed',
        severity: 'info',
        sourceKind: 'background_task',
        sourceId: 'task-1',
        time: 4_000,
      },
      {
        type: 'context.append_message',
        delivery: canonical ? {
          deliveryId: 'notification-delivery', messageId: 'notification-message', turnId: 0,
          stepId: 'step-2', step: 2, deliveredAt: new Date(4_100).toISOString(), origin: 'queue',
        } : undefined,
        message: {
          id: 'notification-message',
          role: 'user',
          content: [
            {
              type: 'text',
              text: '<notification id="task:task-1:completed" category="task" type="task.completed" source_kind="background_task" source_id="task-1">\nTitle: Background process completed\npnpm test — 42 passed\n</notification>',
            },
          ],
          toolCalls: [],
          origin: {
            kind: 'task',
            taskId: 'task-1',
            status: 'completed',
            notificationId: 'task:task-1:completed',
          },
        },
        time: 4_100,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 2, uuid: 'step-2' },
        time: 5_000,
      },
    ]);

    expect(transcript.getTurn('t1')).toBeUndefined();
    expect(transcript.getTurn('t0')?.steps.flatMap((step) => step.frames)).toEqual([
      expect.objectContaining({
        frameId: 'notification-message',
        role: 'user',
        origin: expect.objectContaining({ taskId: 'task-1' }),
        text: '<notification id="task:task-1:completed" category="task" type="task.completed" source_kind="background_task" source_id="task-1">\nTitle: Background process completed\npnpm test — 42 passed\n</notification>',
      }),
    ]);
  });

  it('does not duplicate a restored task message when its notification follows the context append', () => {
    const transcript = replay([
      { type: 'turn.prompt', turnId: 0, promptId: 'opening', input: [{ type: 'text', text: 'start' }], origin: { kind: 'user' }, time: 1_000 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' }, time: 2_000 },
      {
        type: 'context.append_message', time: 3_000,
        delivery: { deliveryId: 'restored-delivery', messageId: 'restored-message', deliveredAt: new Date(3_000).toISOString(), origin: 'queue' },
        message: {
          id: 'restored-message', role: 'user', content: [{ type: 'text', text: 'task result' }],
          origin: { kind: 'task', taskId: 'task-1', status: 'completed', notificationId: 'task:task-1:completed' },
        },
      },
      {
        type: 'task.notified', time: 3_100, notificationType: 'task.completed',
        title: 'Task completed', body: 'task result', sourceId: 'task-1', sourceKind: 'background_task',
      },
    ]);
    expect(transcript.getTurn('t0')?.steps[0]?.frames.map((frame) => frame.frameId)).toEqual(['restored-message']);
  });

  it('deduplicates an inline question answer from its task notification summary', () => {
    const transcript = replay([
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        input: [{ type: 'text', text: 'Ask in the background.' }],
        origin: { kind: 'user' },
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.end', turnId: 0, step: 1, uuid: 'step-1' },
      },
      {
        type: 'task.notified',
        notificationType: 'task.completed',
        title: 'Background question answered',
        body: 'The user answered "Which database?".',
        severity: 'info',
        sourceKind: 'background_task',
        sourceId: 'question-1',
      },
      {
        type: 'context.append_message',
        message: {
          id: 'notification-message',
          role: 'user',
          content: [
            {
              type: 'text',
              text: [
                '<notification id="task:question-1:completed" category="task" type="task.completed" source_kind="background_task" source_id="question-1">',
                'Title: Background question answered',
                'Severity: info',
                'The user answered "Which database?".',
                '<answer>',
                '{"answers":{"Which database?":"Postgres"}}',
                '</answer>',
                '</notification>',
              ].join('\n'),
            },
          ],
          toolCalls: [],
          origin: {
            kind: 'task',
            taskId: 'question-1',
            status: 'completed',
            notificationId: 'task:question-1:completed',
          },
        },
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 2, uuid: 'step-2' },
      },
    ]);

    expect(transcript.getTurn('t1')).toBeUndefined();
    expect(transcript.getTurn('t0')?.steps.flatMap((step) => step.frames)).toEqual([
      expect.objectContaining({
        frameId: 'notification-message',
        origin: expect.objectContaining({ taskId: 'question-1' }),
        text: expect.stringContaining('<answer>\n{"answers":{"Which database?":"Postgres"}}\n</answer>'),
      }),
    ]);
  });

  it('projects forward-compatible task notifications and subagent lifecycle records', () => {
    const transcript = replay([
      {
        type: 'turn.prompt',
        turnId: 0,
        input: [{ type: 'text', text: 'delegate' }],
        origin: { kind: 'user' },
        time: 1_000,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' },
        time: 2_000,
      },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'tool.call',
          turnId: 0,
          stepUuid: 'step-1',
          toolCallId: 'agent-call',
          name: 'Agent',
          args: { prompt: 'scan' },
        },
        time: 3_000,
      },
      {
        type: 'task.notified',
        notificationType: 'completed',
        title: 'Task finished',
        body: 'Output is ready',
        severity: 'info',
        sourceKind: 'process',
        sourceId: 'shell-1',
        time: 3_500,
      },
      {
        type: 'task.started',
        info: {
          taskId: 'agent-task',
          kind: 'agent',
          status: 'running',
          agentId: 'child-1',
          startedAt: 4_000,
        },
        time: 4_000,
      },
      {
        type: 'subagent.spawned',
        subagentId: 'child-1',
        subagentName: 'explore',
        name: 'smoke_explore',
        parentToolCallId: 'agent-call',
        description: 'scan files',
        runInBackground: true,
        taskId: 'agent-task',
        time: 4_100,
      },
      { type: 'subagent.started', subagentId: 'child-1', time: 4_200 },
      { type: 'subagent.suspended', subagentId: 'child-1', reason: 'approval', time: 4_300 },
      {
        type: 'subagent.completed',
        subagentId: 'child-1',
        resultSummary: 'scanned 12 files',
        usage: { inputOther: 10, output: 5, inputCacheRead: 3, inputCacheCreation: 2 },
        time: 5_000,
      },
      {
        type: 'task.terminated',
        info: {
          taskId: 'agent-task',
          kind: 'agent',
          status: 'completed',
          agentId: 'child-1',
          profile: 'explore',
          collaborationTaskName: 'smoke_explore',
          description: 'scan files',
          detached: true,
          startedAt: 4_000,
          endedAt: 5_000,
          receiptVerification: 'verified',
          receipt: {
            schemaVersion: 1, path: 'tasks/agent-task/output.log',
            mediaType: 'text/plain; charset=utf-8', bytes: 16,
            sha256: 'a'.repeat(64), contentState: 'final',
            committedAt: '2026-06-04T10:01:00.000Z', sourceTurnId: 0,
          },
        },
        outputTail: 'scanned 12 files',
        time: 5_000,
      },
      {
        type: 'subagent.spawned',
        subagentId: 'child-1',
        subagentName: 'explore',
        name: 'smoke_explore',
        parentToolCallId: 'agent-call',
        description: 'scan files',
        runInBackground: true,
        taskId: 'agent-task',
        time: 4_100,
      },
      {
        type: 'subagent.spawned',
        subagentId: 'child-2',
        subagentName: 'explore',
        parentToolCallId: 'agent-call',
        runInBackground: false,
        time: 5_100,
      },
      { type: 'subagent.failed', subagentId: 'child-2', error: 'boom', time: 5_200 },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 6_000 },
      {
        type: 'task.notified',
        notificationType: 'completed',
        title: 'Later task',
        body: 'Handled by a new turn',
        severity: 'info',
        sourceKind: 'process',
        sourceId: 'shell-2',
        time: 7_000,
      },
      {
        type: 'turn.prompt',
        turnId: 1,
        input: [{ type: 'text', text: 'Handled by a new turn' }],
        origin: { kind: 'background_task', taskId: 'shell-2' },
        time: 8_000,
      },
    ]);
    const frames = transcript.getTurn('t0')?.steps.flatMap((step) => step.frames) ?? [];
    expect(frames.filter((frame) => frame.kind === 'text' && frame.role === 'user')).toEqual([
      expect.objectContaining({
        frameId: 'task-notified:shell-1',
        text: 'Task finished\nOutput is ready',
        taskId: 'shell-1',
        origin: { kind: 'task', taskId: 'shell-1' },
      }),
    ]);
    expect(frames.find((frame) => frame.kind === 'tool')).toMatchObject({
      agentRefs: [
        { agentId: 'child-1', role: 'child' },
        { agentId: 'child-2', role: 'child' },
      ],
    });
    expect(transcript.getTask('agent-task')).toMatchObject({
      receiptVerification: 'verified',
      receipt: { path: 'tasks/agent-task/output.log', bytes: 16, contentState: 'final' },
      kind: 'subagent',
      state: 'completed',
      detached: true,
      name: 'smoke_explore',
      subagentName: 'explore',
      description: 'scan files',
      agentId: 'child-1',
      resultSummary: 'scanned 12 files',
      outputTail: 'scanned 12 files',
      stateReason: 'approval',
      usage: { inputOther: 10, output: 5, inputCacheRead: 3, inputCacheCreation: 2 },
      startedAt: new Date(4_000).toISOString(),
      endedAt: new Date(5_000).toISOString(),
    });
    expect(transcript.getTask('child-2')).toMatchObject({
      kind: 'subagent',
      state: 'failed',
      detached: false,
      name: undefined,
      subagentName: 'explore',
      agentId: 'child-2',
      error: 'boom',
      startedAt: new Date(5_100).toISOString(),
      endedAt: new Date(5_200).toISOString(),
    });
    expect(transcript.getTurn('t1')?.origin).toMatchObject({ kind: 'task', taskId: 'shell-2' });
  });

  it('projects a terminated AgentRun as killed instead of failed', () => {
    const transcript = replay([
      {
        type: 'subagent.spawned',
        subagentId: 'child-terminated',
        subagentName: 'explore',
        parentToolCallId: 'agent-call',
        runInBackground: false,
        time: 1_000,
      },
      { type: 'subagent.started', subagentId: 'child-terminated', time: 1_100 },
      {
        type: 'subagent.failed',
        subagentId: 'child-terminated',
        error: 'terminated',
        time: 1_200,
      },
    ]);
    expect(transcript.getTask('child-terminated')).toMatchObject({
      state: 'killed',
      error: undefined,
      stateReason: 'terminated',
      endedAt: new Date(1_200).toISOString(),
    });
  });

  it('resets terminal fields when one agent starts a second run without a task id', () => {
    const transcript = replay([
      {
        type: 'subagent.spawned',
        subagentId: 'child-1',
        subagentName: 'worker',
        parentToolCallId: 'call-1',
        description: 'First run',
        runInBackground: true,
        time: 1_000,
      },
      { type: 'subagent.started', subagentId: 'child-1', time: 1_100 },
      { type: 'subagent.suspended', subagentId: 'child-1', reason: 'approval', time: 1_200 },
      {
        type: 'subagent.completed',
        subagentId: 'child-1',
        resultSummary: 'done',
        usage: { inputOther: 10, output: 5, inputCacheRead: 3, inputCacheCreation: 2 },
        time: 1_300,
      },
      { type: 'subagent.failed', subagentId: 'child-1', error: 'boom', time: 1_400 },
      {
        type: 'subagent.spawned',
        subagentId: 'child-1',
        subagentName: 'worker',
        parentToolCallId: 'call-2',
        description: 'Second run',
        runInBackground: false,
        time: 2_000,
      },
      { type: 'subagent.started', subagentId: 'child-1', time: 2_100 },
    ]);

    expect(transcript.getTask('child-1')).toEqual({
      taskId: 'child-1',
      kind: 'subagent',
      state: 'running',
      detached: false,
      name: undefined,
      subagentName: 'worker',
      model: undefined,
      thinkingEffort: undefined,
      thinkingEffortExplicit: undefined,
      executorId: undefined,
      executorProtocol: undefined,
      parentToolCallId: 'call-2',
      description: 'Second run',
      agentId: 'child-1',
      outputTail: '',
      startedAt: new Date(2_000).toISOString(),
    });
  });

  it('keeps the newer run of one agent running when an earlier run completes with its own task id', () => {
    const transcript = replay([
      {
        type: 'subagent.spawned',
        subagentId: 'child-1',
        subagentName: 'worker',
        name: 'worker',
        parentToolCallId: 'call-1',
        description: 'First run',
        runInBackground: false,
        taskId: 'task-1',
        time: 1_000,
      },
      { type: 'subagent.started', subagentId: 'child-1', taskId: 'task-1', time: 1_100 },
      {
        type: 'subagent.spawned',
        subagentId: 'child-1',
        subagentName: 'worker',
        name: 'worker',
        parentToolCallId: 'call-2',
        description: 'Second run',
        runInBackground: true,
        taskId: 'task-2',
        time: 2_000,
      },
      { type: 'subagent.started', subagentId: 'child-1', taskId: 'task-2', time: 2_100 },
      {
        type: 'subagent.completed',
        subagentId: 'child-1',
        resultSummary: 'first done',
        taskId: 'task-1',
        time: 3_000,
      },
    ]);

    expect(transcript.getTask('task-1')).toMatchObject({
      kind: 'subagent',
      state: 'completed',
      agentId: 'child-1',
      description: 'First run',
      resultSummary: 'first done',
      startedAt: new Date(1_000).toISOString(),
      endedAt: new Date(3_000).toISOString(),
    });
    expect(transcript.getTask('task-2')).toMatchObject({
      kind: 'subagent',
      state: 'running',
      detached: true,
      agentId: 'child-1',
      description: 'Second run',
      startedAt: new Date(2_000).toISOString(),
    });
    expect(transcript.getTask('task-2')?.endedAt).toBeUndefined();
    expect(transcript.getTask('task-2')?.resultSummary).toBeUndefined();
    expect(transcript.getTask('child-1')).toBeUndefined();
  });

  it('folds a task-less terminal event into the latest run (legacy producers)', () => {
    const transcript = replay([
      {
        type: 'subagent.spawned',
        subagentId: 'child-1',
        subagentName: 'worker',
        parentToolCallId: 'call-1',
        description: 'First run',
        runInBackground: false,
        time: 1_000,
      },
      {
        type: 'subagent.spawned',
        subagentId: 'child-1',
        subagentName: 'worker',
        parentToolCallId: 'call-2',
        description: 'Second run',
        runInBackground: true,
        taskId: 'task-2',
        time: 2_000,
      },
      {
        type: 'subagent.completed',
        subagentId: 'child-1',
        resultSummary: 'done',
        time: 3_000,
      },
    ]);

    expect(transcript.getTask('task-2')).toMatchObject({ state: 'completed', resultSummary: 'done' });
  });

  it('anchors task references after the current turn and leaves context-free references unanchored', () => {
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter('main', {
      turn: (turnId) => transcript.getTurn(turnId),
    });
    const contextFree = adapter.add({
      type: 'task.started',
      info: { taskId: 'before', kind: 'process', status: 'running', startedAt: 1 },
      time: 1,
    });
    expect(contextFree[0]?.operations[0]).toMatchObject({ op: 'taskref.upsert', beforeTurn: undefined });
    reducer.apply(contextFree);
    reducer.apply(
      adapter.add({
        type: 'turn.prompt',
        turnId: 0,
        input: [{ type: 'text', text: 'run' }],
        origin: { kind: 'user' },
        time: 2,
      }),
    );
    const anchored = adapter.add({
      type: 'task.started',
      info: { taskId: 'during', kind: 'process', status: 'running', startedAt: 3 },
      time: 3,
    });
    expect(anchored[0]?.operations[0]).toMatchObject({ op: 'taskref.upsert', beforeTurn: 1 });
    reducer.apply(anchored);
    reducer.apply(
      adapter.add({
        type: 'turn.prompt',
        turnId: 1,
        input: [{ type: 'text', text: 'next' }],
        origin: { kind: 'user' },
        time: 4,
      }),
    );
    expect(transcript.getItems().map(idLabel)).toEqual(['ref-before', 't0', 'ref-during', 't1']);
  });

  it('updates known turns from turn.ended without materializing unknown turn ids', () => {
    const transcript = replay([
      { type: 'turn.prompt', turnId: 0, input: [{ type: 'text', text: 'run' }], origin: { kind: 'user' } },
      {
        type: 'turn.ended',
        turnId: 0,
        reason: 'failed',
        durationMs: 25,
        error: { message: 'boom' },
        time: 20,
      },
      { type: 'turn.ended', turnId: 9, reason: 'cancelled', time: 30 },
    ]);
    expect(transcript.getTurn('t0')).toMatchObject({
      state: 'failed',
      durationMs: 25,
      error: 'boom',
      endedAt: new Date(20).toISOString(),
    });
    expect(transcript.getTurn('t9')).toBeUndefined();
  });

  it('projects historical provider_event turn.ended errors into readable primary cause and faithful errorDetails without fabricating HTTP status', () => {
    const transcript = replay([
      { type: 'turn.prompt', turnId: 9, input: [{ type: 'text', text: 'continue' }], origin: { kind: 'user' } },
      {
        type: 'turn.ended',
        turnId: 9,
        reason: 'failed',
        error: {
          code: 'provider.api_error',
          message: 'Anthropic error: {"error":{"code":"antigravity_missing_terminal","message":"Upstream completed without a usable answer.","retryable":false,"type":"api_error"},"type":"error"}',
          name: 'ChatProviderError',
          details: {
            errorSource: 'provider_event',
            upstreamErrorType: 'api_error',
            upstreamErrorCode: 'antigravity_missing_terminal',
            requestId: null,
            traceId: null,
            upstream_retryable: false,
            error_kind: 'unknown',
            request_delivery: 'executed',
            request_output: 'observed',
          },
          retryable: false,
        },
        durationMs: 185438,
        time: 1794229590272,
      },
    ]);
    const turn = transcript.getTurn('t9');
    expect(turn?.error).toBe(
      'Anthropic error: antigravity_missing_terminal: Upstream completed without a usable answer.',
    );
    expect(turn?.errorDetails).toContain(
      'Anthropic error: antigravity_missing_terminal: Upstream completed without a usable answer.',
    );
    expect(turn?.errorDetails).toContain('code=provider.api_error');
    expect(turn?.errorDetails).toContain('upstreamErrorCode=antigravity_missing_terminal');
    expect(turn?.errorDetails).toContain('upstreamErrorType=api_error');
    expect(turn?.errorDetails).toContain('errorSource=provider_event');
    expect(turn?.errorDetails).toContain('request_delivery=executed');
    expect(turn?.errorDetails).toContain('request_output=observed');
    expect(turn?.errorDetails).toContain('upstream_retryable=false');
    expect(turn?.errorDetails).not.toContain('statusCode=');
    expect(turn?.errorDetails).not.toContain('400');
  });

  it('projects Google HTTP 400 INVALID_ARGUMENT function-call turn ordering and unknown error codes into turn.error and turn.errorDetails', () => {
    const turnOrderingMessage =
      'Please ensure that function call turn comes immediately after a user turn or after a function response turn.';
    const transcript = replay([
      { type: 'turn.prompt', turnId: 0, input: [{ type: 'text', text: 'run' }], origin: { kind: 'user' } },
      {
        type: 'turn.ended',
        turnId: 0,
        reason: 'failed',
        error: {
          code: 'provider.api_error',
          message: `400 Bad Request — INVALID_ARGUMENT: ${turnOrderingMessage}`,
          name: 'APIStatusError',
          details: {
            statusCode: 400,
            errorSource: 'provider_http',
            upstreamErrorType: 'INVALID_ARGUMENT',
            upstreamErrorCode: 'unlisted_upstream_turn_order_error',
            requestId: '00000000-0000-4000-8000-000000000001',
            traceId: null,
            upstreamDetails: {
              client_request_id: '00000000-0000-4000-8000-000000000002',
            },
          },
          retryable: false,
        },
        durationMs: 1319,
        time: 1794230000000,
      },
    ]);
    const turn = transcript.getTurn('t0');
    expect(turn?.error).toContain(turnOrderingMessage);
    expect(turn?.error).toContain('INVALID_ARGUMENT');
    expect(turn?.errorDetails).toContain('statusCode=400');
    expect(turn?.errorDetails).toContain('upstreamErrorType=INVALID_ARGUMENT');
    expect(turn?.errorDetails).toContain('upstreamErrorCode=unlisted_upstream_turn_order_error');
    expect(turn?.errorDetails).toContain('requestId=00000000-0000-4000-8000-000000000001');
    expect(turn?.errorDetails).toContain('00000000-0000-4000-8000-000000000002');
  });

  it('keeps turn.error concise while exposing unmapped slash/space codes and untruncated upstream message in turn.errorDetails', () => {
    const fullMessage = `Please ensure that function call turn comes immediately after a user turn or after a function response turn. ${'extra-context-'.repeat(45)}[full-message-tail]`;
    const truncatedMainMessage = `400 Bad Request — vendor/quota edge: ${fullMessage.slice(0, 480)}...`;
    const transcript = replay([
      { type: 'turn.prompt', turnId: 1, input: [{ type: 'text', text: 'run' }], origin: { kind: 'user' } },
      {
        type: 'turn.ended',
        turnId: 1,
        reason: 'failed',
        error: {
          code: 'provider.api_error',
          message: truncatedMainMessage,
          name: 'APIStatusError',
          details: {
            statusCode: 400,
            errorSource: 'provider_http',
            requestId: 'req-400-full',
            traceId: 'trace-400-full',
            upstreamDetails: {
              code: 'vendor/quota edge',
              message: fullMessage,
            },
          },
          retryable: false,
        },
        durationMs: 920,
        time: 1794230001000,
      },
    ]);
    const turn = transcript.getTurn('t1');
    expect(turn?.error).toBe(truncatedMainMessage);
    expect(turn?.errorDetails).toContain('statusCode=400');
    expect(turn?.errorDetails).toContain('requestId=req-400-full');
    expect(turn?.errorDetails).toContain('traceId=trace-400-full');
    expect(turn?.errorDetails).toContain('vendor/quota edge');
    expect(turn?.errorDetails).toContain('[full-message-tail]');

    const sseGenericTranscript = replay([
      { type: 'turn.prompt', turnId: 2, input: [{ type: 'text', text: 'stream' }], origin: { kind: 'user' } },
      {
        type: 'turn.ended',
        turnId: 2,
        reason: 'failed',
        error: {
          code: 'provider.api_error',
          message: 'Error: generic transport error',
          name: 'ChatProviderError',
          details: {
            errorSource: 'provider_event',
            upstreamErrorType: 'server_error',
            upstreamErrorCode: 'upstream_stream_reset',
            upstreamDetails: {
              message: 'Upstream worker stream aborted: backend connection reset by peer.',
            },
          },
          retryable: true,
        },
        durationMs: 410,
        time: 1794230002000,
      },
    ]);
    const sseTurn = sseGenericTranscript.getTurn('t2');
    expect(sseTurn?.error).toBe(
      'upstream_stream_reset: Upstream worker stream aborted: backend connection reset by peer.',
    );
    expect(sseTurn?.errorDetails).toContain('upstreamErrorCode=upstream_stream_reset');
    expect(sseTurn?.errorDetails).toContain(
      'Upstream worker stream aborted: backend connection reset by peer.',
    );
    expect(sseTurn?.errorDetails).toContain('cause: Error: generic transport error');

    const longCode = `vendor_code_${'c'.repeat(210)}`;
    const prefixLength = 'Anthropic error: '.length + longCode.length + ': '.length;
    const fillerBefore296 = 'm'.repeat(296 - prefixLength);
    const emojiBoundaryMessage = `${fillerBefore296}🛰🚀-tail-after-emoji-boundary`;
    const emojiSseTranscript = replay([
      { type: 'turn.prompt', turnId: 3, input: [{ type: 'text', text: 'emoji-stream' }], origin: { kind: 'user' } },
      {
        type: 'turn.ended',
        turnId: 3,
        reason: 'failed',
        error: {
          code: 'provider.api_error',
          message: 'Anthropic error: generic transport error',
          name: 'ChatProviderError',
          details: {
            errorSource: 'provider_stream',
            upstreamErrorType: 'api_error',
            upstreamDetails: {
              code: longCode,
              message: emojiBoundaryMessage,
            },
          },
          retryable: true,
        },
        durationMs: 310,
        time: 1794230003000,
      },
    ]);
    const emojiTurn = emojiSseTranscript.getTurn('t3');
    expect(emojiTurn?.error).toBeDefined();
    expect(emojiTurn?.error?.length).toBeLessThanOrEqual(300);
    expect(emojiTurn?.error).toBe(`Anthropic error: ${longCode}: ${fillerBefore296}...`);
    expect(emojiTurn?.error).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u);
    expect(emojiTurn?.error).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
    expect(emojiTurn?.errorDetails).toContain(longCode);
    expect(emojiTurn?.errorDetails).toContain('🛰🚀-tail-after-emoji-boundary');
    expect(emojiTurn?.errorDetails).toContain('cause: Anthropic error: generic transport error');
  });

  it('restores adapter and reducer checkpoints before replaying a durable tail', () => {
    const prefix: TranscriptWireRecord[] = [
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-0',
        input: [{ type: 'text', text: 'run' }],
        origin: { kind: 'user' },
        time: 1,
      },
      {
        type: 'context.append_loop_event',
        event: { type: 'step.begin', uuid: 'step-0' },
        time: 2,
      },
    ];
    const tail: TranscriptWireRecord[] = [
      {
        type: 'context.append_loop_event',
        event: {
          type: 'message.delta',
          uuid: 'step-0',
          delta: { type: 'text', text: 'done' },
        },
        time: 3,
      },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 4 },
    ];
    const source = new AgentTranscriptDraft('main');
    const sourceReducer = new TranscriptFactReducer(source);
    const sourceAdapter = new TranscriptWireAdapter('main', {
      turn: (turnId) => source.getTurn(turnId),
      tool: (toolCallId) => source.getToolCall(toolCallId),
      task: (taskId) => source.getTask(taskId),
    });
    for (const record of prefix) sourceReducer.apply(sourceAdapter.add(record));

    const resumed = new AgentTranscriptDraft('main');
    resumed.seed(source.snapshot());
    const resumedReducer = new TranscriptFactReducer(resumed);
    resumedReducer.restore(sourceReducer.checkpoint());
    const resumedAdapter = new TranscriptWireAdapter('main', {
      turn: (turnId) => resumed.getTurn(turnId),
      tool: (toolCallId) => resumed.getToolCall(toolCallId),
      task: (taskId) => resumed.getTask(taskId),
    });
    resumedAdapter.restore(sourceAdapter.checkpoint());
    for (const record of tail) resumedReducer.apply(resumedAdapter.add(record));
    resumedReducer.apply(resumedAdapter.finish());

    const full = replay([...prefix, ...tail]);
    expect(resumed.snapshot()).toEqual(full.snapshot());
  });

  it('deduplicates durable facts and reports changed ids from accepted operations', () => {
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    const fact = {
      factId: 'fact-1',
      durability: 'durable' as const,
      operations: [turnOp(0)],
    };
    const first = reducer.apply([fact]);
    const duplicate = reducer.apply([fact]);
    expect(reducer.residentBytes()).toBe(64 + fact.factId.length * 2);
    expect(first.acceptedOperations).toHaveLength(1);
    expect(first.changedIds).toEqual(new Set(['t0']));
    expect(duplicate.acceptedFacts).toHaveLength(0);
    expect(duplicate.acceptedOperations).toHaveLength(0);

    const countResult = reducer.apply([
      {
        factId: 'fact-count',
        durability: 'durable',
        operations: [{ op: 'tool.count.set', count: 7 }],
      },
    ]);
    expect(countResult.changedIds).toEqual(new Set(['toolCallCount']));
    expect(reducer.residentBytes()).toBe(128 + (fact.factId.length + 'fact-count'.length) * 2);
    reducer.restore([fact.factId, fact.factId]);
    expect(reducer.residentBytes()).toBe(64 + fact.factId.length * 2);
    expect(reducer.apply([fact]).acceptedFacts).toHaveLength(0);
    reducer.restore([]);
    expect(reducer.residentBytes()).toBe(0);
  });

  it('retains prompt-bound controls on the same message through queue moves and cold replay', () => {
    const runtimeControls = { model: 'example/new', thinking: 'max', profile: 'example-profile', execution: { executor: 'native', profile: 'example-profile' }, planMode: false };
    const transcript = replay([
      { type: 'prompt.enqueued', promptId: 'bound-message', userMessageId: 'bound-message', message: { id: 'bound-message', origin: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] }, execution: { ...runtimeControls, goalObjective: 'not a public binding field' }, queueIndex: 0, time: 1000 },
      { type: 'prompt.moved', queuedPromptIds: ['bound-message'], time: 1001 },
      { type: 'prompt.launch_committed', promptId: 'bound-message', time: 1002 },
    ]);
    expect(transcript.getPrompts()).toHaveLength(1);
    expect(transcript.getPrompt('bound-message')).toMatchObject({ runtimeControls, status: 'running' });
    expect(transcript.getPrompt('bound-message')?.runtimeControls).not.toHaveProperty('goalObjective');
    expect(transcript.getItems()).toEqual([]);
  });

  it('keeps producer profile_file through cold replay and the wire adapter checkpoint', () => {
    const runtimeControls = {
      model: 'example/new',
      execution: { executor: 'claude-acp', profile_file: 'C:/profiles/example.md', overrides: { permission_mode: 'manual' as const } },
    };
    const transcript = new AgentTranscript('main');
    const adapter = new TranscriptWireAdapter('main');
    new TranscriptFactReducer(transcript).apply(adapter.add({
      type: 'prompt.enqueued', promptId: 'profile-file', userMessageId: 'profile-file',
      message: { id: 'profile-file', origin: { kind: 'user' }, content: [{ type: 'text', text: 'continue' }] },
      execution: { ...runtimeControls, goalObjective: 'not a public binding field' }, queueIndex: 0, time: 1000,
    }));
    expect(transcript.getPrompt('profile-file')?.runtimeControls).toEqual(runtimeControls);
    const checkpoint = JSON.parse(JSON.stringify(adapter.checkpoint()));
    expect(checkpoint.prompts).toContainEqual(['profile-file', expect.objectContaining({ runtimeControls })]);
    const restored = new TranscriptWireAdapter('main');
    restored.restore(checkpoint);
    expect(restored.checkpoint().prompts).toContainEqual(['profile-file', expect.objectContaining({ runtimeControls })]);
  });

  it('keeps message-bound controls with separate request identity and presentation across replacement', () => {
    const runtimeControls = { model: 'example/new', thinking: 'max', execution: { executor: 'native' } };
    const presentation = { spans: [{ start: 0, end: 8, kind: 'selection' as const, quote: 'continue' }] };
    const content = [{ type: 'text' as const, text: 'continue', presentation }];
    const transcript = replay([
      { type: 'prompt.enqueued', promptId: 'retry-request', userMessageId: 'logical-message', message: { id: 'logical-message', origin: { kind: 'user' }, content }, execution: runtimeControls, queueIndex: 0, revision: 0, time: 1000 },
      { type: 'prompt.replaced', promptId: 'retry-request', content, revision: 1, time: 1001 },
      { type: 'prompt.launch_committed', promptId: 'retry-request', userMessageId: 'logical-message', time: 1002 },
    ]);
    expect(transcript.getPrompts()).toHaveLength(1);
    expect(transcript.getPrompt('retry-request')).toMatchObject({
      userMessageId: 'logical-message', content, runtimeControls, revision: 1, status: 'running',
    });
    expect(transcript.getPrompt('logical-message')).toBeUndefined();
  });

  it('recovers the prompt queue content, timing and order from durable wire facts', () => {
    const transcript = replay([
      {
        type: 'prompt.enqueued',
        schemaVersion: 1,
        promptId: 'p1',
        userMessageId: 'm1',
        createdAt: '2026-06-09T00:00:00.000Z',
        message: { id: 'm1', content: [{ type: 'text', text: 'first' }] },
        alreadyMaterialized: false,
        appendTiming: 'agent_idle',
        revision: 1,
        queueIndex: 0,
        time: 1_000,
      },
      {
        type: 'prompt.enqueued',
        schemaVersion: 1,
        promptId: 'p2',
        userMessageId: 'm2',
        createdAt: '2026-06-09T00:00:01.000Z',
        message: { id: 'm2', content: [{ type: 'text', text: 'second' }] },
        alreadyMaterialized: false,
        appendTiming: 'tasks_done',
        revision: 1,
        queueIndex: 1,
        time: 1_001,
      },
      {
        type: 'prompt.timing_changed',
        promptId: 'p2',
        appendTiming: 'subagents_done',
        revision: 2,
        changedAt: '2026-06-09T00:00:02.000Z',
        time: 1_002,
      },
      {
        type: 'prompt.moved',
        promptId: 'p1',
        targetIndex: 1,
        queuedPromptIds: ['p2', 'p1'],
        movedAt: '2026-06-09T00:00:03.000Z',
        time: 1_003,
      },
      {
        type: 'prompt.launch_committed',
        launchId: 'launch-p2',
        promptId: 'p2',
        revision: 3,
        committedAt: '2026-06-09T00:00:04.000Z',
        time: 1_004,
      },
      {
        type: 'prompt.replaced',
        promptId: 'p1',
        content: [{ type: 'text', text: 'edited' }],
        replacedAt: '2026-06-09T00:00:05.000Z',
        revision: 2,
        time: 1_005,
      },
      {
        type: 'prompt.completed',
        promptId: 'p1',
        finishedAt: '2026-06-09T00:00:06.000Z',
        reason: 'completed',
        time: 1_006,
      },
      {
        type: 'prompt.steered',
        activePromptId: 'p2',
        promptIds: ['p4'],
        content: [{ type: 'text', text: 'merged' }],
        steeredAt: '2026-06-09T00:00:07.000Z',
        time: 1_007,
      },
      {
        type: 'prompt.aborted',
        promptId: 'p3',
        abortedAt: '2026-06-09T00:00:08.000Z',
        beforeStart: true,
        time: 1_008,
      },
    ]);

    const prompts = new Map(transcript.snapshot().prompts.map((entry) => [entry.promptId, entry]));
    expect(prompts.get('p1')).toMatchObject({
      status: 'completed',
      content: [{ type: 'text', text: 'edited' }],
      revision: 2,
      finishedAt: '2026-06-09T00:00:06.000Z',
    });
    expect(prompts.get('p2')).toMatchObject({
      status: 'running',
      queuePosition: undefined,
      appendTiming: 'subagents_done',
      revision: 3,
    });
    expect(prompts.get('p2')?.content).toEqual([{ type: 'text', text: 'merged' }]);
    expect(prompts.get('p4')).toMatchObject({
      status: 'completed',
      steeredAt: '2026-06-09T00:00:07.000Z',
    });
    expect(prompts.get('p3')).toMatchObject({ status: 'aborted', abortedBeforeStart: true });
  });

  it('restores the prompt queue through an adapter checkpoint', () => {
    const prefix: TranscriptWireRecord[] = [
      {
        type: 'prompt.enqueued',
        schemaVersion: 1,
        promptId: 'p1',
        userMessageId: 'm1',
        createdAt: '2026-06-09T00:00:00.000Z',
        message: { id: 'm1', content: [{ type: 'text', text: 'first' }] },
        alreadyMaterialized: false,
        appendTiming: 'agent_idle',
        revision: 1,
        queueIndex: 0,
        time: 1_000,
      },
      {
        type: 'prompt.timing_changed',
        promptId: 'p1',
        appendTiming: 'tasks_done',
        revision: 2,
        changedAt: '2026-06-09T00:00:01.000Z',
        time: 1_001,
      },
    ];
    const tail: TranscriptWireRecord[] = [
      {
        type: 'prompt.launch_committed',
        launchId: 'launch-p1',
        promptId: 'p1',
        revision: 3,
        committedAt: '2026-06-09T00:00:02.000Z',
        time: 1_002,
      },
    ];
    const source = new AgentTranscriptDraft('main');
    const sourceReducer = new TranscriptFactReducer(source);
    const sourceAdapter = new TranscriptWireAdapter('main');
    for (const record of prefix) sourceReducer.apply(sourceAdapter.add(record));

    const resumed = new AgentTranscriptDraft('main');
    resumed.seed(source.snapshot());
    const resumedReducer = new TranscriptFactReducer(resumed);
    const resumedAdapter = new TranscriptWireAdapter('main');
    resumedAdapter.restore(sourceAdapter.checkpoint());
    for (const record of tail) resumedReducer.apply(resumedAdapter.add(record));

    const full = replay([...prefix, ...tail]);
    expect(resumed.snapshot().prompts).toEqual(full.snapshot().prompts);
  });

  it('restores a hidden inbound prompt’s logical user identity across a checkpoint', () => {
    const adapter = new TranscriptWireAdapter('main');
    const origin = { kind: 'system_trigger', name: 'thread_create' };
    const input = [{ type: 'text', text: 'Edited thread task' }];
    expect(adapter.add({ type: 'prompt.enqueued', promptId: 'run-new', userMessageId: 'input-stable',
      message: { id: 'input-stable', role: 'user', origin, content: input }, queueIndex: 0 })).toEqual([]);
    const restored = new TranscriptWireAdapter('main');
    restored.restore(JSON.parse(JSON.stringify(adapter.checkpoint())));
    const operations = restored.add({ type: 'turn.prompt', turnId: 0, promptId: 'run-new', origin, input }).flatMap((fact) => fact.operations);
    expect(operations.find((op) => op.op === 'turn.upsert')).toMatchObject({ turn: { message: { messageId: 'input-stable' } } });
  });

  it('preserves scheduled queue content and origin across moves and checkpoint restore', () => {
    const content = [{ type: 'text', text: '<cron-fire jobId="job-1"><prompt>Controller self-check</prompt></cron-fire>' }];
    const adapter = new TranscriptWireAdapter('main');
    const transcript = new AgentTranscriptDraft('main');
    const reducer = new TranscriptFactReducer(transcript);
    reducer.apply(adapter.add({ type: 'prompt.enqueued', promptId: 'scheduled-1', userMessageId: 'scheduled-1', message: { origin: { kind: 'cron_job' }, content }, createdAt: '2026-01-01T00:00:00.000Z', queueIndex: 0 }));
    reducer.apply(adapter.add({ type: 'prompt.moved', promptId: 'scheduled-1', queuedPromptIds: ['user-1', 'scheduled-1'] }));
    expect(transcript.snapshot().prompts.find((p) => p.promptId === 'scheduled-1')).toMatchObject({ originKind: 'cron_job', content, status: 'queued', queuePosition: 1 });
    const resumedAdapter = new TranscriptWireAdapter('main');
    resumedAdapter.restore(adapter.checkpoint());
    const resumed = new AgentTranscriptDraft('main');
    resumed.seed(transcript.snapshot());
    const resumedReducer = new TranscriptFactReducer(resumed);
    resumedReducer.apply(resumedAdapter.add({ type: 'prompt.launch_committed', promptId: 'scheduled-1' }));
    resumedReducer.apply(resumedAdapter.add({ type: 'prompt.completed', promptId: 'scheduled-1', reason: 'completed' }));
    expect(resumed.snapshot().prompts.find((p) => p.promptId === 'scheduled-1')).toMatchObject({ originKind: 'cron_job', content, status: 'completed' });
  });

  it('preserves scheduled prompt content on steer and keeps older queued scheduled items ahead of newer enqueues', () => {
    const cronContent = [{ type: 'text', text: '<cron-fire jobId="job-1"><prompt>Daily scheduled report</prompt></cron-fire>' }];
    const steerContent = [{ type: 'text', text: 'Immediate steer text' }];
    const transcript = replay([
      { type: 'prompt.enqueued', promptId: 'u0', userMessageId: 'u0', message: { content: [{ type: 'text', text: 'first' }] }, queueIndex: 0, time: 1_000 },
      { type: 'prompt.enqueued', promptId: 'u1', userMessageId: 'u1', message: { content: [{ type: 'text', text: 'second' }] }, queueIndex: 1, time: 1_001 },
      { type: 'prompt.enqueued', promptId: 'cron-queued', userMessageId: 'cron-queued', message: { origin: { kind: 'cron_job', deliveryMode: 'queue' }, content: cronContent }, queueIndex: 2, time: 1_002 },
      { type: 'prompt.launch_committed', promptId: 'u0', time: 1_003 },
      { type: 'prompt.completed', promptId: 'u0', reason: 'completed', time: 1_004 },
      { type: 'prompt.launch_committed', promptId: 'u1', time: 1_005 },
      { type: 'prompt.completed', promptId: 'u1', reason: 'completed', time: 1_006 },
      { type: 'prompt.enqueued', promptId: 'cron-active', userMessageId: 'cron-active', message: { origin: { kind: 'cron_job', deliveryMode: 'idle' }, content: cronContent }, queueIndex: 1, time: 1_007 },
      { type: 'prompt.launch_committed', promptId: 'cron-active', time: 1_008 },
      { type: 'prompt.enqueued', promptId: 'steer-1', userMessageId: 'steer-1', message: { content: steerContent }, queueIndex: 1, time: 1_009 },
      { type: 'prompt.steered', activePromptId: 'cron-active', promptIds: ['steer-1'], content: steerContent, steeredAt: '2026-06-09T00:00:10.000Z', time: 1_010 },
      { type: 'prompt.enqueued', promptId: 'u-later', userMessageId: 'u-later', message: { content: [{ type: 'text', text: 'deferred send now' }] }, queueIndex: 1, time: 1_011 },
    ]);
    const prompts = new Map(transcript.snapshot().prompts.map((entry) => [entry.promptId, entry]));
    expect(prompts.get('cron-active')).toMatchObject({
      originKind: 'cron_job',
      status: 'running',
      queuePosition: undefined,
      content: cronContent,
    });
    expect(prompts.get('cron-queued')?.queuePosition).toBe(0);
    expect(prompts.get('u-later')?.queuePosition).toBe(1);
  });

  it('compacts remaining queuePositions on prompt exit so new prompts and model switches share 0..N-1 order', () => {
    const adapter = new TranscriptWireAdapter('main');
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    const applyRecord = (record: TranscriptWireRecord) => {
      reducer.apply(adapter.add(record));
    };
    applyRecord({ type: 'prompt.enqueued', promptId: 'A', userMessageId: 'A', message: { content: [{ type: 'text', text: 'A' }] }, queueIndex: 0, time: 1_000 });
    applyRecord({ type: 'prompt.enqueued', promptId: 'B', userMessageId: 'B', message: { content: [{ type: 'text', text: 'B' }] }, queueIndex: 1, time: 1_001 });
    applyRecord({ type: 'prompt.enqueued', promptId: 'C', userMessageId: 'C', message: { content: [{ type: 'text', text: 'C' }] }, queueIndex: 2, time: 1_002 });
    applyRecord({ type: 'prompt.launch_committed', promptId: 'A', time: 1_003 });
    applyRecord({ type: 'prompt.completed', promptId: 'A', reason: 'completed', time: 1_004 });
    applyRecord({ type: 'prompt.launch_committed', promptId: 'B', time: 1_005 });
    applyRecord({ type: 'prompt.completed', promptId: 'B', reason: 'completed', time: 1_006 });
    expect(transcript.getPrompt('C')?.queuePosition).toBe(0);

    applyRecord({ type: 'prompt.enqueued', promptId: 'D', userMessageId: 'D', message: { content: [{ type: 'text', text: 'D' }] }, queueIndex: 1, time: 1_007 });
    applyRecord({
      type: 'prompt.model_switch_queued',
      operationId: 'sw-1',
      queueIndex: 2,
      entry: { placement: 'queued' },
      receipt: { operationId: 'sw-1', state: 'pending', fromModel: 'm1', toModel: 'm2', mode: 'direct' },
      time: 1_008,
    });

    expect(transcript.getPrompt('C')?.queuePosition).toBe(0);
    expect(transcript.getPrompt('D')?.queuePosition).toBe(1);
    expect(adapter.queueOrder()).toEqual(['C', 'D', '\u0000model-switch:sw-1']);

    const resumedAdapter = new TranscriptWireAdapter('main');
    resumedAdapter.restore(adapter.checkpoint());
    const resumed = new AgentTranscriptDraft('main');
    resumed.seed(transcript.snapshot());
    const resumedReducer = new TranscriptFactReducer(resumed);
    resumedReducer.apply(resumedAdapter.add({
      type: 'prompt.enqueued',
      promptId: 'E',
      userMessageId: 'E',
      message: { content: [{ type: 'text', text: 'E' }] },
      queueIndex: 3,
      time: 1_009,
    }));
    resumedReducer.apply(resumedAdapter.add({
      type: 'prompt.model_switch_status',
      operationId: 'sw-1',
      receipt: { operationId: 'sw-1', state: 'cancelled', fromModel: 'm1', toModel: 'm2', mode: 'direct' },
      time: 1_010,
    }));
    expect(resumedAdapter.queueOrder()).toEqual(['C', 'D', 'E']);
    expect(resumed.snapshot().prompts.find((p) => p.promptId === 'E')?.queuePosition).toBe(2);
  });

  it('projects compact modelSwitchQueuePositions synchronously across prompt removal and prompt.moved', () => {
    const adapter = new TranscriptWireAdapter('main');
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    const applyRecord = (record: TranscriptWireRecord) => {
      reducer.apply(adapter.add(record));
    };
    applyRecord({ type: 'prompt.enqueued', promptId: 'A', userMessageId: 'A', message: { content: [{ type: 'text', text: 'A' }] }, queueIndex: 0, time: 1_000 });
    applyRecord({
      type: 'prompt.model_switch_queued',
      operationId: 'M',
      queueIndex: 1,
      entry: { placement: 'queued' },
      receipt: { operationId: 'M', state: 'pending', fromModel: 'm1', toModel: 'm2', mode: 'direct' },
      time: 1_001,
    });
    applyRecord({ type: 'prompt.enqueued', promptId: 'B', userMessageId: 'B', message: { content: [{ type: 'text', text: 'B' }] }, queueIndex: 2, time: 1_002 });
    expect(transcript.getMeta().modelSwitchQueuePositions).toEqual({ M: 1 });
    expect(transcript.getPrompt('A')?.queuePosition).toBe(0);
    expect(transcript.getPrompt('B')?.queuePosition).toBe(2);

    applyRecord({ type: 'prompt.aborted', promptId: 'A', abortedAt: '2026-06-09T00:00:03.000Z', beforeStart: true, time: 1_003 });
    expect(transcript.getMeta().modelSwitchQueuePositions).toEqual({ M: 0 });
    expect(transcript.getPrompt('B')?.queuePosition).toBe(1);

    applyRecord({
      type: 'prompt.moved',
      promptId: 'B',
      targetIndex: 0,
      queuedPromptIds: ['B', '\u0000model-switch:M'],
      movedAt: '2026-06-09T00:00:04.000Z',
      time: 1_004,
    });
    expect(transcript.getMeta().modelSwitchQueuePositions).toEqual({ M: 1 });
    expect(transcript.getPrompt('B')?.queuePosition).toBe(0);
    expect(transcript.getPrompts().has('\u0000model-switch:M')).toBe(false);

    applyRecord({
      type: 'prompt.model_switch_status',
      operationId: 'M',
      receipt: { operationId: 'M', state: 'cancelled', fromModel: 'm1', toModel: 'm2', mode: 'direct' },
      time: 1_005,
    });
    expect(transcript.getMeta().modelSwitchQueuePositions).toBeUndefined();
  });

  it.each(['queue', 'steer', 'idle'] as const)('carries a %s delivery mode off the enqueue record and keeps it through moves', (deliveryMode) => {
    const content = [{ type: 'text', text: '<cron-fire jobId="job-1"><prompt>Controller self-check</prompt></cron-fire>' }];
    const adapter = new TranscriptWireAdapter('main');
    const transcript = new AgentTranscriptDraft('main');
    const reducer = new TranscriptFactReducer(transcript);
    reducer.apply(adapter.add({
      type: 'prompt.enqueued',
      promptId: 'scheduled-1',
      userMessageId: 'scheduled-1',
      message: { origin: { kind: 'cron_job', deliveryMode }, content },
      createdAt: '2026-01-01T00:00:00.000Z',
      queueIndex: 0,
    }));
    reducer.apply(adapter.add({ type: 'prompt.moved', promptId: 'scheduled-1', queuedPromptIds: ['user-1', 'scheduled-1'] }));
    expect(transcript.snapshot().prompts.find((p) => p.promptId === 'scheduled-1')).toMatchObject({
      originKind: 'cron_job',
      originDeliveryMode: deliveryMode,
      status: 'queued',
      queuePosition: 1,
    });
  });

  it('leaves a scheduled record with no delivery mode undefined rather than defaulting it', () => {
    const content = [{ type: 'text', text: '<cron-fire jobId="job-1"><prompt>Controller self-check</prompt></cron-fire>' }];
    const adapter = new TranscriptWireAdapter('main');
    const transcript = new AgentTranscriptDraft('main');
    new TranscriptFactReducer(transcript).apply(adapter.add({
      type: 'prompt.enqueued',
      promptId: 'scheduled-legacy',
      userMessageId: 'scheduled-legacy',
      message: { origin: { kind: 'cron_job' }, content },
      createdAt: '2026-01-01T00:00:00.000Z',
      queueIndex: 0,
    }));
    const prompt = transcript.snapshot().prompts.find((p) => p.promptId === 'scheduled-legacy');
    expect(prompt?.originKind).toBe('cron_job');
    expect(prompt?.originDeliveryMode).toBeUndefined();
  });

  it('hides other non-user-origin prompts from replay, tail records and checkpoint restore', () => {
    const records: TranscriptWireRecord[] = [
      {
        type: 'prompt.enqueued',
        schemaVersion: 1,
        promptId: 'cron1',
        userMessageId: 'mc1',
        createdAt: '2026-06-09T00:00:00.000Z',
        message: {
          id: 'mc1',
          origin: { kind: 'system_trigger', name: 'internal' },
          content: [{ type: 'text', text: 'internal prompt' }],
        },
        alreadyMaterialized: false,
        appendTiming: 'agent_idle',
        revision: 1,
        queueIndex: 0,
        time: 1_000,
      },
      {
        type: 'prompt.launch_committed',
        launchId: 'launch-cron1',
        promptId: 'cron1',
        revision: 2,
        committedAt: '2026-06-09T00:00:01.000Z',
        time: 1_001,
      },
      {
        type: 'prompt.enqueued',
        schemaVersion: 1,
        promptId: 'u1',
        userMessageId: 'mu1',
        createdAt: '2026-06-09T00:00:02.000Z',
        message: { id: 'mu1', content: [{ type: 'text', text: 'visible' }] },
        alreadyMaterialized: false,
        appendTiming: 'agent_idle',
        revision: 1,
        queueIndex: 1,
        time: 1_002,
      },
      {
        type: 'prompt.moved',
        promptId: 'u1',
        targetIndex: 0,
        queuedPromptIds: ['cron1', 'u1'],
        movedAt: '2026-06-09T00:00:03.000Z',
        time: 1_003,
      },
      {
        type: 'prompt.completed',
        promptId: 'cron1',
        finishedAt: '2026-06-09T00:00:04.000Z',
        reason: 'completed',
        time: 1_004,
      },
    ];
    const transcript = replay(records);
    const prompts = new Map(transcript.snapshot().prompts.map((entry) => [entry.promptId, entry]));
    expect(prompts.has('cron1')).toBe(false);
    expect(prompts.get('u1')).toMatchObject({ status: 'queued', queuePosition: 0 });

    const sourceAdapter = new TranscriptWireAdapter('main');
    const source = new AgentTranscriptDraft('main');
    const sourceReducer = new TranscriptFactReducer(source);
    for (const record of records) sourceReducer.apply(sourceAdapter.add(record));

    const resumedAdapter = new TranscriptWireAdapter('main');
    resumedAdapter.restore(sourceAdapter.checkpoint());
    const resumed = new AgentTranscriptDraft('main');
    resumed.seed(source.snapshot());
    const resumedReducer = new TranscriptFactReducer(resumed);
    resumedReducer.apply(
      resumedAdapter.add({
        type: 'prompt.aborted',
        promptId: 'cron1',
        abortedAt: '2026-06-09T00:00:05.000Z',
        beforeStart: false,
        time: 1_005,
      }),
    );
    const resumedPrompts = new Map(resumed.snapshot().prompts.map((entry) => [entry.promptId, entry]));
    expect(resumedPrompts.has('cron1')).toBe(false);
  });

  it('settles visible steered prompts while the active non-user prompt stays hidden', () => {
    const prefix: TranscriptWireRecord[] = [
      {
        type: 'prompt.enqueued',
        schemaVersion: 1,
        promptId: 'agent-call',
        userMessageId: 'agent-message',
        createdAt: '2026-06-09T00:00:00.000Z',
        message: {
          id: 'agent-message',
          origin: { kind: 'agent_message', senderAgentId: 'child' },
          content: [{ type: 'text', text: 'internal child report' }],
        },
        alreadyMaterialized: false,
        appendTiming: 'agent_idle',
        revision: 1,
        queueIndex: 0,
        time: 1_000,
      },
      {
        type: 'prompt.enqueued',
        schemaVersion: 1,
        promptId: 'user-steered',
        userMessageId: 'user-message',
        createdAt: '2026-06-09T00:00:01.000Z',
        message: { id: 'user-message', content: [{ type: 'text', text: 'queued by the user' }] },
        alreadyMaterialized: false,
        appendTiming: 'agent_idle',
        revision: 1,
        queueIndex: 1,
        time: 1_001,
      },
      {
        type: 'prompt.launch_committed',
        launchId: 'launch-agent-call',
        promptId: 'agent-call',
        revision: 2,
        committedAt: '2026-06-09T00:00:02.000Z',
        time: 1_002,
      },
    ];
    const tail: TranscriptWireRecord[] = [
      {
        type: 'prompt.steered',
        activePromptId: 'agent-call',
        promptIds: ['user-steered'],
        content: [{ type: 'text', text: 'internal child reportqueued by the user' }],
        steeredAt: '2026-06-09T00:00:03.000Z',
        time: 1_003,
      },
    ];

    const transcript = replay([...prefix, ...tail]);
    const prompts = new Map(transcript.snapshot().prompts.map((entry) => [entry.promptId, entry]));
    expect(prompts.has('agent-call')).toBe(false);
    expect(prompts.get('user-steered')).toMatchObject({
      status: 'completed',
      steeredAt: '2026-06-09T00:00:03.000Z',
      finishedAt: '2026-06-09T00:00:03.000Z',
    });
    expect(prompts.get('user-steered')?.content).toEqual([
      { type: 'text', text: 'queued by the user' },
    ]);

    const source = new AgentTranscriptDraft('main');
    const sourceReducer = new TranscriptFactReducer(source);
    const sourceAdapter = new TranscriptWireAdapter('main');
    for (const record of prefix) sourceReducer.apply(sourceAdapter.add(record));

    const resumed = new AgentTranscriptDraft('main');
    resumed.seed(source.snapshot());
    const resumedReducer = new TranscriptFactReducer(resumed);
    const resumedAdapter = new TranscriptWireAdapter('main');
    resumedAdapter.restore(sourceAdapter.checkpoint());
    for (const record of tail) resumedReducer.apply(resumedAdapter.add(record));

    expect(resumed.snapshot().prompts).toEqual(transcript.snapshot().prompts);
  });

  it.each([
    { origin: { kind: 'cron_job', jobId: 'j1' }, promptId: 'p-cron' },
    { origin: { kind: 'agent_message', senderAgentId: 'peer' }, promptId: 'p-mailbox' },
  ])('retains the $origin.kind turn id for abort without revealing internal turn text', ({ origin, promptId }) => {
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter('main', { turn: (turnId) => transcript.getTurn(turnId) });
    reducer.apply(adapter.add({
      type: 'prompt.enqueued', schemaVersion: 1, promptId, userMessageId: `m-${promptId}`,
      createdAt: '2026-06-09T00:00:00.000Z',
      message: { id: `m-${promptId}`, origin, content: [{ type: 'text', text: 'internal trigger' }] },
      alreadyMaterialized: false, appendTiming: 'agent_idle', revision: 1, queueIndex: 0,
      time: 1_000,
    }));
    reducer.apply(adapter.add({
      type: 'turn.prompt', turnId: 0, promptId, managed: true, origin,
      input: [{ type: 'text', text: 'internal trigger' }], time: 2_000,
    }));
    const running = agentTranscriptSnapshotSchema.parse(transcript.snapshot());
    const expectedPrompts = origin.kind === 'cron_job' ? [expect.objectContaining({ promptId, originKind: 'cron_job', content: [{ type: 'text', text: 'internal trigger' }] })] : [];
    expect(running.prompts).toEqual(expectedPrompts);
    expect(transcript.getTurn('t0')).toMatchObject({ state: 'running', promptId });
    expect(transcript.getTurn('t0')?.prompt).toBeUndefined();

    reducer.apply(adapter.add({ type: 'turn.ended', turnId: 0, reason: 'cancelled', time: 3_000 }));
    expect(transcript.getTurn('t0')).toMatchObject({ state: 'cancelled', promptId });
    expect(transcript.snapshot().prompts).toEqual(expectedPrompts);
  });
});

type DifferentialCommand =
  | { readonly kind: 'record'; readonly record: TranscriptWireRecord }
  | { readonly kind: 'fact'; readonly fact: TranscriptFact }
  | { readonly kind: 'finish' };

type DifferentialStore = AgentTranscript | AgentTranscriptDraft;

function normalizeFactResult(result: TranscriptFactResult): unknown {
  return {
    acceptedFacts: result.acceptedFacts,
    acceptedOperations: result.acceptedOperations,
    changedIds: [...result.changedIds],
    gap: result.gap,
  };
}

function differentialReplay(
  mode: 'immutable' | 'draft',
  commands: readonly DifferentialCommand[],
): { readonly snapshot: AgentTranscriptSnapshot; readonly trace: readonly unknown[] } {
  const transcript: DifferentialStore = mode === 'immutable'
    ? new AgentTranscript('main')
    : new AgentTranscriptDraft('main');
  const reducer = new TranscriptFactReducer(transcript);
  const adapter = new TranscriptWireAdapter('main', {
    turn: (turnId) => transcript.getTurn(turnId),
    tool: (toolCallId) => transcript.getToolCall(toolCallId),
    task: (taskId) => transcript.getTask(taskId),
  });
  const trace: unknown[] = [];
  for (const command of commands) {
    const facts = command.kind === 'record'
      ? adapter.add(command.record)
      : command.kind === 'finish'
        ? adapter.finish()
        : [command.fact];
    trace.push({ facts, result: normalizeFactResult(reducer.apply(facts)) });
  }
  return { snapshot: transcript.snapshot(), trace };
}

function expectDifferential(commands: readonly DifferentialCommand[]) {
  const immutable = differentialReplay('immutable', commands);
  const draft = differentialReplay('draft', commands);
  expect(draft).toEqual(immutable);
  return draft;
}

describe('AgentTranscriptDraft differential replay', () => {
  it('matches ordinal holes, out-of-order turns, and stable marker/taskref anchors', () => {
    const result = expectDifferential([
      {
        kind: 'record',
        record: {
          type: 'turn.prompt',
          turnId: 4,
          promptId: 'p4',
          input: [{ type: 'text', text: 'four' }],
          origin: { kind: 'user' },
        },
      },
      {
        kind: 'record',
        record: {
          type: 'turn.prompt',
          turnId: 2,
          promptId: 'p2',
          input: [{ type: 'text', text: 'two' }],
          origin: { kind: 'user' },
        },
      },
      {
        kind: 'fact',
        fact: {
          factId: 'marker-insert',
          durability: 'transient',
          operations: [
            {
              op: 'marker.upsert',
              item: { kind: 'marker', markerId: 'm3', marker: 'goal', payload: { revision: 1 } },
              beforeTurn: 3,
            },
          ],
        },
      },
      {
        kind: 'fact',
        fact: {
          factId: 'taskref-insert',
          durability: 'transient',
          operations: [
            {
              op: 'taskref.upsert',
              item: { kind: 'taskref', refId: 'r4', taskId: 'task-4' },
              beforeTurn: 4,
            },
          ],
        },
      },
      {
        kind: 'fact',
        fact: {
          factId: 'marker-update',
          durability: 'transient',
          operations: [
            {
              op: 'marker.upsert',
              item: { kind: 'marker', markerId: 'm3', marker: 'goal', payload: { revision: 2 } },
              beforeTurn: 0,
            },
          ],
        },
      },
      {
        kind: 'record',
        record: {
          type: 'context.append_message',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'hidden' }],
            origin: { kind: 'system_trigger', name: 'subagent' },
          },
        },
      },
      {
        kind: 'record',
        record: {
          type: 'context.append_message',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'visible' }],
            origin: { kind: 'user' },
          },
        },
      },
      { kind: 'finish' },
    ]);

    expect(result.snapshot.items.map(idLabel)).toEqual(['t2', 'm3', 'r4', 't4']);
    expect(result.snapshot.items[1]).toMatchObject({ payload: { revision: 2 } });
    const turn = result.snapshot.items.find((item) => item.kind === 'turn' && item.turnId === 't2');
    expect(turn?.kind === 'turn' && turn.steps.flatMap((step) => step.frames).some((frame) => frame.kind === 'text' && frame.text === 'visible')).toBe(true);
  });

  it('isolates turn.ended cleanup from running steps and tools in other turns', () => {
    const result = expectDifferential([
      {
        kind: 'record',
        record: {
          type: 'turn.prompt',
          turnId: 0,
          promptId: 'p0',
          input: [{ type: 'text', text: 'zero' }],
          origin: { kind: 'user' },
          time: 1,
        },
      },
      {
        kind: 'record',
        record: {
          type: 'context.append_loop_event',
          event: { type: 'step.begin', turnId: 0, step: 1, uuid: 's0' },
          time: 2,
        },
      },
      {
        kind: 'record',
        record: {
          type: 'context.append_loop_event',
          event: {
            type: 'tool.call',
            turnId: 0,
            stepUuid: 's0',
            toolCallId: 'call-0',
            name: 'Read',
          },
          time: 3,
        },
      },
      {
        kind: 'record',
        record: {
          type: 'turn.prompt',
          turnId: 1,
          promptId: 'p1',
          input: [{ type: 'text', text: 'one' }],
          origin: { kind: 'user' },
          time: 4,
        },
      },
      {
        kind: 'record',
        record: {
          type: 'context.append_loop_event',
          event: { type: 'step.begin', turnId: 1, step: 1, uuid: 's1' },
          time: 5,
        },
      },
      {
        kind: 'record',
        record: {
          type: 'context.append_loop_event',
          event: {
            type: 'tool.call',
            turnId: 1,
            stepUuid: 's1',
            toolCallId: 'call-1',
            name: 'Bash',
          },
          time: 6,
        },
      },
      {
        kind: 'record',
        record: { type: 'turn.ended', turnId: 0, reason: 'completed', time: 7 },
      },
    ]);

    const turn0 = result.snapshot.items.find((item) => item.kind === 'turn' && item.turnId === 't0');
    const turn1 = result.snapshot.items.find((item) => item.kind === 'turn' && item.turnId === 't1');
    expect(turn0).toMatchObject({
      state: 'completed',
      steps: [{ stepId: 's0', state: 'interrupted', frames: [{ toolCallId: 'call-0', state: 'interrupted' }] }],
    });
    expect(turn1).toMatchObject({
      state: 'running',
      steps: [{ stepId: 's1', state: 'running', frames: [{ toolCallId: 'call-1', state: 'running' }] }],
    });
    const terminal = result.trace.at(-1) as {
      result: { acceptedOperations: TranscriptOperation[] };
    };
    expect(terminal.result.acceptedOperations.map((operation) => {
      if (operation.op === 'frame.upsert') return operation.frame.frameId;
      if (operation.op === 'step.upsert') return operation.step.stepId;
      if (operation.op === 'turn.upsert') return operation.turn.turnId;
      return operation.op;
    })).toEqual(['s0.call-0', 's0', 't0', 'meta.merge']);
  });

  it('matches durable deduplication, undo suffixes, and clear index cleanup', () => {
    const prompt0: TranscriptWireRecord = {
      type: 'turn.prompt',
      id: 'durable-prompt-0',
      turnId: 0,
      promptId: 'p0',
      input: [{ type: 'text', text: 'zero' }],
      origin: { kind: 'user' },
    };
    const result = expectDifferential([
      { kind: 'record', record: prompt0 },
      { kind: 'record', record: prompt0 },
      {
        kind: 'record',
        record: {
          type: 'turn.prompt',
          turnId: 1,
          promptId: 'p1',
          input: [{ type: 'text', text: 'one' }],
          origin: { kind: 'user' },
        },
      },
      { kind: 'record', record: { type: 'context.undo', count: 1 } },
      {
        kind: 'record',
        record: {
          type: 'turn.prompt',
          turnId: 2,
          promptId: 'p2',
          input: [{ type: 'text', text: 'two' }],
          origin: { kind: 'user' },
        },
      },
      {
        kind: 'record',
        record: {
          type: 'context.append_loop_event',
          event: { type: 'step.begin', turnId: 2, step: 1, uuid: 'removed-step' },
        },
      },
      {
        kind: 'record',
        record: {
          type: 'context.append_loop_event',
          event: {
            type: 'tool.call',
            turnId: 2,
            stepUuid: 'removed-step',
            toolCallId: 'removed-tool',
            name: 'Read',
          },
        },
      },
      { kind: 'record', record: { type: 'context.clear' } },
      {
        kind: 'record',
        record: {
          type: 'context.append_loop_event',
          event: {
            type: 'content.part',
            stepUuid: 'removed-step',
            part: { type: 'text', text: 'stale' },
          },
        },
      },
      {
        kind: 'record',
        record: {
          type: 'context.append_loop_event',
          event: { type: 'tool.result', toolCallId: 'removed-tool', result: { output: 'stale' } },
        },
      },
      { kind: 'finish' },
    ]);

    expect(result.snapshot.items).toEqual([
      { kind: 'marker', markerId: 'context.clear', marker: 'context.clear', at: undefined },
    ]);
    const removals = result.trace.flatMap((entry) => {
      const normalized = entry as { result: { acceptedOperations: TranscriptOperation[] } };
      return normalized.result.acceptedOperations.filter((operation) => operation.op === 'items.remove');
    });
    expect(removals).toEqual([
      { op: 'items.remove', ids: ['t1'] },
      { op: 'items.remove', ids: ['t0', 't2'] },
    ]);
    expect(
      result.trace.filter((entry) => {
        const normalized = entry as { result: { acceptedFacts: TranscriptFact[] } };
        return normalized.result.acceptedFacts.some((fact) => fact.factId === 'durable-prompt-0');
      }),
    ).toHaveLength(1);
  });

  it('removes interactions anchored to tools owned by removed turns', () => {
    const result = expectDifferential([
      {
        kind: 'fact',
        fact: {
          factId: 'seed-anchored-interaction',
          durability: 'transient',
          operations: [
            {
              op: 'turn.upsert',
              turn: {
                kind: 'turn',
                turnId: 't0',
                ordinal: 0,
                state: 'completed',
                origin: { kind: 'user' },
              },
            },
            {
              op: 'step.upsert',
              turnId: 't0',
              step: {
                kind: 'step',
                stepId: 's0',
                turnId: 't0',
                ordinal: 1,
                state: 'completed',
              },
            },
            {
              op: 'frame.upsert',
              turnId: 't0',
              stepId: 's0',
              frame: {
                kind: 'tool',
                frameId: 's0.call-0',
                toolCallId: 'call-0',
                name: 'Read',
                state: 'done',
              },
            },
            {
              op: 'interaction.upsert',
              interaction: {
                interactionId: 'anchored',
                interactionKind: 'approval',
                toolCallId: 'call-0',
                state: 'pending',
              },
            },
            {
              op: 'interaction.upsert',
              interaction: {
                interactionId: 'unanchored',
                interactionKind: 'question',
                state: 'pending',
              },
            },
          ],
        },
      },
      {
        kind: 'fact',
        fact: {
          factId: 'remove-anchored-turn',
          durability: 'transient',
          operations: [{ op: 'items.remove', ids: ['t0'] }],
        },
      },
    ]);

    expect(result.snapshot.items).toEqual([]);
    expect(result.snapshot.interactions).toEqual([
      {
        interactionId: 'unanchored',
        interactionKind: 'question',
        state: 'pending',
      },
    ]);
    expect(result.snapshot.toolCallCount).toBe(0);
    const removal = result.trace.at(-1) as {
      result: { acceptedOperations: TranscriptOperation[]; changedIds: string[] };
    };
    expect(removal.result.acceptedOperations).toEqual([{ op: 'items.remove', ids: ['t0'] }]);
    expect(removal.result.changedIds).toEqual(['t0']);
  });

  it('loads reset snapshots into draft indexes before applying later facts', () => {
    const resetSnapshot: AgentTranscriptSnapshot = {
      items: [
        { kind: 'marker', markerId: 'head', marker: 'goal' },
        {
          kind: 'turn',
          turnId: 't3',
          ordinal: 3,
          state: 'running',
          origin: { kind: 'user' },
          steps: [
            {
              kind: 'step',
              stepId: 's3',
              turnId: 't3',
              ordinal: 1,
              state: 'running',
              frames: [
                {
                  kind: 'tool',
                  frameId: 's3.call-3',
                  toolCallId: 'call-3',
                  name: 'Read',
                  state: 'running',
                },
              ],
            },
          ],
        },
        { kind: 'taskref', refId: 'tail', taskId: 'task-3' },
      ],
      tasks: [
        {
          taskId: 'task-3',
          kind: 'shell',
          state: 'running',
          detached: false,
          outputTail: 'ready',
        },
      ],
      interactions: [
        {
          interactionId: 'reset-interaction',
          interactionKind: 'approval',
          toolCallId: 'call-3',
          state: 'pending',
        },
      ],
      attachments: [
        {
          attachmentId: 'reset-attachment',
          mediaType: 'image/png',
          source: { kind: 'file', fileId: 'file-3' },
        },
      ],
      todos: [{ todoId: 'reset-todo', items: [{ title: 'continue', status: 'pending' }] }],
      prompts: [
        {
          promptId: 'reset-prompt',
          status: 'queued',
          createdAt: '2026-09-15T00:00:00.000Z',
        },
      ],
      toolCallCount: 1,
      toolCallCountKnown: true,
      meta: { activity: 'turn' },
      hasMoreOlder: false,
    };
    const result = expectDifferential([
      {
        kind: 'fact',
        fact: {
          factId: 'reset-draft',
          durability: 'transient',
          operations: [{ op: 'reset', agentId: 'main', snapshot: resetSnapshot }],
        },
      },
      {
        kind: 'fact',
        fact: {
          factId: 'after-reset',
          durability: 'transient',
          operations: [
            {
              op: 'task.upsert',
              task: {
                taskId: 'task-3',
                kind: 'shell',
                state: 'running',
                detached: false,
                outputTail: 'ready',
              },
            },
            {
              op: 'turn.upsert',
              turn: {
                kind: 'turn',
                turnId: 't1',
                ordinal: 1,
                state: 'completed',
                origin: { kind: 'user' },
              },
            },
            {
              op: 'marker.upsert',
              item: { kind: 'marker', markerId: 'before-t3', marker: 'goal' },
              beforeTurn: 3,
            },
            {
              op: 'frame.upsert',
              turnId: 't3',
              stepId: 's3',
              frame: {
                kind: 'tool',
                frameId: 's3.call-3',
                toolCallId: 'call-3',
                name: 'Read',
                state: 'done',
                output: 'loaded',
              },
            },
          ],
        },
      },
    ]);

    expect(result.snapshot.items.map(idLabel)).toEqual(['head', 't1', 'before-t3', 't3', 'tail']);
    expect(result.snapshot.tasks).toEqual(resetSnapshot.tasks);
    expect(result.snapshot.interactions).toEqual(resetSnapshot.interactions);
    expect(result.snapshot.attachments).toEqual(resetSnapshot.attachments);
    expect(result.snapshot.todos).toEqual(resetSnapshot.todos);
    expect(result.snapshot.prompts).toEqual(resetSnapshot.prompts);
    const turn3 = result.snapshot.items.find((item) => item.kind === 'turn' && item.turnId === 't3');
    expect(turn3?.kind === 'turn' && turn3.steps[0]?.frames[0]).toMatchObject({
      toolCallId: 'call-3',
      state: 'done',
      output: 'loaded',
    });
    const afterReset = result.trace.at(-1) as {
      result: { acceptedOperations: TranscriptOperation[] };
    };
    expect(afterReset.result.acceptedOperations.map((operation) => operation.op)).toEqual([
      'turn.upsert',
      'marker.upsert',
      'frame.upsert',
    ]);
  });

  it('matches projected tool metadata, active-set termination, and open-tail finish', () => {
    const result = expectDifferential([
      {
        kind: 'record',
        record: {
          type: 'turn.prompt',
          turnId: 0,
          promptId: 'p0',
          input: [{ type: 'text', text: 'run' }],
          origin: { kind: 'user' },
          time: 1,
        },
      },
      {
        kind: 'record',
        record: {
          type: 'context.append_loop_event',
          event: { type: 'step.begin', turnId: 0, step: 1, uuid: 's1' },
          time: 2,
        },
      },
      {
        kind: 'record',
        record: {
          type: 'context.append_loop_event',
          event: {
            type: 'tool.call',
            turnId: 0,
            stepUuid: 's1',
            toolCallId: 'call-1',
            name: 'Agent',
            args: {},
          },
          time: 3,
        },
      },
      {
        kind: 'record',
        record: {
          type: 'context.append_loop_event',
          event: { type: 'step.begin', turnId: 0, step: 2, uuid: 's2' },
          time: 4,
        },
      },
      {
        kind: 'record',
        record: {
          type: 'context.append_loop_event',
          event: {
            type: 'tool.call',
            turnId: 0,
            stepUuid: 's2',
            toolCallId: 'call-2',
            name: 'Bash',
            args: {},
          },
          time: 5,
        },
      },
      {
        kind: 'fact',
        fact: {
          factId: 'project-agent-ref',
          durability: 'transient',
          operations: [
            {
              op: 'frame.upsert',
              turnId: 't0',
              stepId: 's1',
              frame: {
                kind: 'tool',
                frameId: 's1.call-1',
                toolCallId: 'call-1',
                name: 'Agent',
                state: 'running',
                agentRefs: [{ agentId: 'child-1', role: 'child' }],
              },
            },
          ],
        },
      },
      {
        kind: 'record',
        record: {
          type: 'context.append_loop_event',
          event: {
            type: 'tool.result',
            toolCallId: 'call-1',
            result: { output: 'done', isError: false },
          },
          time: 6,
        },
      },
      {
        kind: 'record',
        record: {
          type: 'interaction.request',
          id: 'question-1',
          kind: 'question',
          request: { question: 'continue?' },
          time: 7,
        },
      },
      { kind: 'finish' },
    ]);

    const turn = result.snapshot.items.find((item) => item.kind === 'turn');
    expect(turn).toMatchObject({ state: 'cancelled' });
    if (turn?.kind !== 'turn') throw new Error('turn not found');
    expect(turn.steps.map((step) => step.state)).toEqual(['interrupted', 'interrupted']);
    expect(turn.steps[0]?.frames[0]).toMatchObject({
      state: 'done',
      output: 'done',
      agentRefs: [{ agentId: 'child-1', role: 'child' }],
    });
    expect(turn.steps[1]?.frames[0]).toMatchObject({ state: 'interrupted' });
    expect(result.snapshot.interactions).toMatchObject([{ interactionId: 'question-1', state: 'cancelled' }]);
  });

  it('matches append coalescing, duplicate and partial overlap, gaps, and fact boundaries', () => {
    const frameTarget = { type: 'frame' as const, turnId: 't1', stepId: 't1.1', frameId: 'f1' };
    const result = expectDifferential([
      {
        kind: 'fact',
        fact: {
          factId: 'seed',
          durability: 'transient',
          operations: [
            {
              op: 'frame.upsert',
              turnId: 't1',
              stepId: 't1.1',
              frame: { kind: 'text', frameId: 'f1', role: 'assistant', text: '' },
            },
          ],
        },
      },
      {
        kind: 'fact',
        fact: {
          factId: 'append-run',
          durability: 'transient',
          operations: [
            { op: 'append', target: frameTarget, offset: 0, text: 'hello' },
            { op: 'append', target: frameTarget, offset: 5, text: ' world' },
          ],
        },
      },
      {
        kind: 'fact',
        fact: {
          factId: 'append-run',
          durability: 'transient',
          operations: [
            { op: 'append', target: frameTarget, offset: 0, text: 'hello' },
            { op: 'append', target: frameTarget, offset: 5, text: ' world' },
          ],
        },
      },
      {
        kind: 'fact',
        fact: {
          factId: 'append-overlap',
          durability: 'transient',
          operations: [{ op: 'append', target: frameTarget, offset: 6, text: 'world!' }],
        },
      },
      {
        kind: 'fact',
        fact: {
          factId: 'durable-boundary',
          durability: 'durable',
          operations: [{ op: 'append', target: frameTarget, offset: 40, text: 'gap' }],
        },
      },
      {
        kind: 'fact',
        fact: {
          factId: 'durable-boundary',
          durability: 'durable',
          operations: [{ op: 'meta.merge', meta: { activity: 'turn' } }],
        },
      },
      {
        kind: 'fact',
        fact: {
          factId: 'transient-boundary',
          durability: 'transient',
          operations: [{ op: 'append', target: frameTarget, offset: 50, text: 'gap' }],
        },
      },
      {
        kind: 'fact',
        fact: {
          factId: 'transient-boundary',
          durability: 'transient',
          operations: [{ op: 'meta.merge', meta: { activity: 'turn' } }],
        },
      },
    ]);

    const turn = result.snapshot.items[0];
    expect(turn?.kind === 'turn' && turn.steps[0]?.frames[0]).toMatchObject({ text: 'hello world!' });
    expect(result.snapshot.meta.activity).toBe('turn');
    const gaps = result.trace.flatMap((entry) => {
      const normalized = entry as { result: { gap?: unknown } };
      return normalized.result.gap === undefined ? [] : [normalized.result.gap];
    });
    expect(gaps).toHaveLength(2);
  });
});

describe('wire model binding facts', () => {
  it.each(['example/old', 'example/new'])('projects direct settings without pending notices and retains committed model dividers from %s', from => {
    const adapter = new TranscriptWireAdapter('main');
    const pending = { operationId: 'setting', fromModel: from, toModel: 'example/new', state: 'pending', mode: 'direct' };
    expect(adapter.add({ type: 'prompt.model_switch_queued', entry: { placement: 'setting', receipt: pending } })).toEqual([]);
    const restored = new TranscriptWireAdapter('main');
    restored.restore(JSON.parse(JSON.stringify(adapter.checkpoint())));
    const commit = restored.add({ type: 'agent.model_switch', operationId: 'setting', fromModel: from, toModel: 'example/new', thinking: 'max', mode: 'direct' });
    const operations = commit.flatMap(fact => fact.operations);
    expect(operations[0]).toEqual({ op: 'meta.merge', meta: { agent: { model: 'example/new', thinkingEffort: 'max' } } });
    expect(operations).toHaveLength(from === 'example/new' ? 1 : 2);
    if (from !== 'example/new') expect(operations[1]).toMatchObject({ op: 'marker.upsert', item: { marker: 'model.switch', payload: { state: 'completed', change: 'model' } } });
    const completed = restored.add({ type: 'prompt.model_switch_status', operationId: 'setting', receipt: { ...pending, state: 'completed', binding: { model: 'example/new', thinking: 'max' } } });
    expect(completed.flatMap(fact => fact.operations)).toEqual([{ op: 'meta.merge', meta: { agent: { model: 'example/new', thinkingEffort: 'max' } } }]);
    const reordered = restored.add({ type: 'prompt.model_switch_queued', entry: { receipt: { ...pending, mode: 'compact' } } });
    expect(reordered.flatMap(fact => fact.operations)).toMatchObject([{ op: 'marker.upsert', item: { payload: { state: 'pending', mode: 'compact' } } }]);
  });
  it('projects a canonical committed binding immediately without reviving a pending selection', () => {
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    const adapter = new TranscriptWireAdapter('main');
    reducer.apply(adapter.add({ type: 'profile.bind', modelAlias: 'example/old', thinkingEffort: 'high' }));
    reducer.apply(adapter.add({ type: 'prompt.model_switch_queued', entry: { receipt: { operationId: 'switch-binding', fromModel: 'example/old', toModel: 'example/new', state: 'pending', mode: 'direct' } } }));
    expect(transcript.getMeta().agent).toEqual({ model: 'example/old', thinkingEffort: 'high' });
    reducer.apply(adapter.add({ type: 'agent.model_switch', operationId: 'switch-binding', fromModel: 'example/old', toModel: 'example/new', thinking: 'max', mode: 'direct' }));
    expect(transcript.getMeta().agent).toEqual({ model: 'example/new', thinkingEffort: 'max' });
    expect(transcript.getItems()[0]).toMatchObject({ marker: 'model.switch', payload: { state: 'preparing' } });
  });
  it('restores model and effort metadata while marking only alias changes and never copying configuration prompts', () => {
    const adapter = new TranscriptWireAdapter('main');
    const transcript = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(transcript);
    reducer.apply(adapter.add({ type: 'profile.bind', modelAlias: 'example/old', thinkingEffort: 'high' }));
    expect(transcript.getMeta().agent).toEqual({ model: 'example/old', thinkingEffort: 'high' });
    reducer.apply(adapter.add({ type: 'config.update', thinkingLevel: 'low' }));
    expect(transcript.getMeta().agent).toEqual({ model: 'example/old', thinkingEffort: 'low' });
    reducer.apply(adapter.add({ type: 'config.update', thinkingLevel: 'low', thinkingEffort: 'high' }));
    expect(transcript.getMeta().agent).toEqual({ model: 'example/old', thinkingEffort: 'high' });
    const facts = adapter.add({ type: 'config.update', modelAlias: 'example/new', systemPrompt: 'private prompt'.repeat(1000), time: 1000 });
    expect(facts).toHaveLength(1);
    expect(facts[0]?.durability).toBe('durable');
    expect(facts[0]?.operations).toEqual([
      { op: 'meta.merge', meta: { agent: { model: 'example/new' } } },
      { op: 'marker.upsert', item: {
        kind: 'marker', markerId: expect.any(String), marker: 'model.switch',
        payload: { from: 'example/old', to: 'example/new' }, at: new Date(1000).toISOString(),
      } },
    ]);
    reducer.apply(facts);
    reducer.apply(adapter.add({ type: 'config.update', modelAlias: 'example/new' }));
    expect(transcript.getItems()).toHaveLength(1);
    expect(transcript.getMeta().agent).toEqual({ model: 'example/new', thinkingEffort: 'high' });
    expect(adapter.add({ type: 'config.update', modelAlias: '' })).toEqual([]);
  });

  it('covers subsequent profile binds and restores the effective alias across checkpoint tails', () => {
    const adapter = new TranscriptWireAdapter('main');
    adapter.add({ type: 'profile.bind', modelAlias: 'example/old' });
    const restored = new TranscriptWireAdapter('main');
    restored.restore(adapter.checkpoint());
    expect(restored.add({ type: 'profile.bind', modelAlias: 'example/old' })[0]?.operations).toEqual([
      { op: 'meta.merge', meta: { agent: { model: 'example/old' } } },
    ]);
    const ops = restored.add({ type: 'profile.bind', modelAlias: 'example/new' }).flatMap((fact) => fact.operations);
    expect(ops).toEqual([
      { op: 'meta.merge', meta: { agent: { model: 'example/new' } } },
      expect.objectContaining({ op: 'marker.upsert', item: expect.objectContaining({
        marker: 'model.switch', payload: { from: 'example/old', to: 'example/new' },
      }) }),
    ]);
  });

  it('preserves the dispatch model through task updates and schema validation', () => {
    const adapter = new TranscriptWireAdapter('main');
    adapter.add({ type: 'task.started', info: { taskId: 'task-a', kind: 'subagent', agentId: 'child', status: 'running', model: 'example/old' } });
    const spawn = adapter.add({ type: 'subagent.spawned', subagentId: 'child', taskId: 'task-a', parentToolCallId: 'tool-a', runInBackground: true });
    const update = spawn.flatMap((fact) => fact.operations).find((op) => op.op === 'task.upsert');
    expect(update?.op === 'task.upsert' && update.task.model).toBe('example/old');
    expect(transcriptOperationSchema.parse(update)).toMatchObject({ task: { model: 'example/old' } });
    const resume = adapter.add({ type: 'subagent.spawned', subagentId: 'child', taskId: 'task-b', parentToolCallId: 'tool-b', runInBackground: true, model: 'example/new' });
    expect(resume.flatMap((fact) => fact.operations)).toContainEqual(expect.objectContaining({ task: expect.objectContaining({ model: 'example/new' }) }));
  });
});


it('windows a resident tail independently of historical standalone headers without deleting them', () => {
  const transcript = new AgentTranscript('main');
  transcript.apply([
    turnOp(0),
    { op: 'marker.upsert', item: { kind: 'marker', markerId: 'old-marker', marker: 'compaction' } },
    turnOp(1),
    { op: 'taskref.upsert', item: { kind: 'taskref', refId: 'old-taskref', taskId: 'task-example' } },
    turnOp(2),
    { op: 'marker.upsert', item: { kind: 'marker', markerId: 'tail-marker', marker: 'compaction' } },
  ]);
  expect(transcript.snapshot({ tailTurns: 20 }).items.map(idLabel)).toEqual(['t0', 'old-marker', 't1', 'old-taskref', 't2', 'tail-marker']);
  const durable = transcript.snapshot();
  transcript.apply([{ op: 'turn.upsert', turn: { kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' } } },
    { op: 'turn.upsert', turn: { kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' } } }]);
  const complete = transcript.snapshot();
  transcript.releaseDurableHistory(complete, { tailTurns: 1, maxBytes: Number.MAX_SAFE_INTEGER });
  expect(transcript.snapshot({ tailTurns: 20 }).items.map(idLabel)).toEqual(['t2', 'tail-marker']);
  expect(transcript.snapshot({ tailTurns: 20 }).hasMoreOlder).toBe(true);
  expect(transcript.snapshot().items.map(idLabel)).toEqual(['old-marker', 'old-taskref', 't2', 'tail-marker']);
  expect(durable.items.map(idLabel)).toEqual(['t0', 'old-marker', 't1', 'old-taskref', 't2', 'tail-marker']);
});

it('releases equal resident history regardless of object key order while preserving changed content and frame order', () => {
  const transcript = new AgentTranscript('main');
  transcript.apply([turnOp(1), stepOp, frameOp,
    { op: 'frame.upsert', turnId: 't1', stepId: 't1.1', frame: { kind: 'text', frameId: 'second', role: 'assistant', text: 'second' } },
    { op: 'turn.upsert', turn: { kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, error: undefined } }]);
  const snapshot = transcript.snapshot();
  const turn = snapshot.items[0];
  if (turn?.kind !== 'turn') throw new Error('missing turn');
  const durable = { ...snapshot, items: [{ ...turn, steps: turn.steps.map(step => ({ ...step, frames: [...step.frames].toReversed() })) }] };
  expect(transcript.releaseDurableHistory(durable, { tailTurns: 0, maxBytes: 1 })).toEqual([]);
  const changed = { ...snapshot, items: [{ ...turn, prompt: 'different' }] };
  expect(transcript.releaseDurableHistory(changed, { tailTurns: 0, maxBytes: 1 })).toEqual([]);
  const reordered = JSON.parse(JSON.stringify(snapshot), (_key, value) => value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).toReversed()) : value) as AgentTranscriptSnapshot;
  expect(JSON.stringify(reordered.items[0])).not.toBe(JSON.stringify(turn));
  expect(transcript.releaseDurableHistory(reordered, { tailTurns: 0, maxBytes: 1 })).toEqual(['t1']);
});

it('preserves subagent task effort and provenance through wire and schema projection', () => {
  const adapter = new TranscriptWireAdapter('main');
  const records: TranscriptWireRecord[] = [
    { type: 'subagent.spawned', time: 1, subagentId: 'child', subagentName: 'worker', parentToolCallId: 'call', runInBackground: true, taskId: 'task', model: 'vendor-model', thinkingEffort: 'high', thinkingEffortExplicit: true, executorId: 'example-acp', executorProtocol: 'acp-v1' },
    { type: 'task.terminated', time: 2, info: { kind: 'agent', taskId: 'task', agentId: 'child', status: 'completed', description: 'work', startedAt: 1, endedAt: 2, model: 'vendor-model', thinkingEffort: 'high', thinkingEffortExplicit: true, executorId: 'example-acp', executorProtocol: 'acp-v1' } },
  ];
  for (const record of records) {
    const ops = adapter.add(record).flatMap(fact => fact.operations);
    const task = ops.find(op => op.op === 'task.upsert');
    expect(task?.op).toBe('task.upsert');
    expect(transcriptOperationSchema.parse(task)).toMatchObject({ task: { thinkingEffort: 'high', thinkingEffortExplicit: true, executorId: 'example-acp' } });
  }
  const legacy = new TranscriptWireAdapter('main').add({ type: 'subagent.spawned', time: 1, subagentId: 'legacy', subagentName: 'worker', parentToolCallId: 'call', runInBackground: true }).flatMap(fact => fact.operations).find(op => op.op === 'task.upsert');
  expect(legacy?.op === 'task.upsert' ? legacy.task.thinkingEffort : 'missing').toBeUndefined();
});

it('anchors re-emitted task.started records to ownerTurnId and preserves original startedAt and parentToolCallId', () => {
  const transcript = new AgentTranscript('main');
  const adapter = new TranscriptWireAdapter('main', {
    turn: (turnId) => transcript.getTurn(turnId),
    task: (taskId) => transcript.getTask(taskId),
  });
  const reducer = new TranscriptFactReducer(transcript);
  const feed = (record: TranscriptWireRecord) => reducer.apply(adapter.add(record));

  feed({ type: 'turn.prompt', turnId: 10, promptId: 'p10', input: [{ type: 'text', text: 'turn 10' }], origin: { kind: 'user' }, time: 10_000 });
  feed({ type: 'turn.started', turnId: 10, promptId: 'p10', prompt: 'turn 10', origin: { kind: 'user' }, time: 10_000 });
  feed({
    type: 'task.started',
    time: 11_000,
    info: {
      taskId: 'agent-early',
      kind: 'agent',
      agentId: 'agent-10',
      ownerTurnId: 10,
      parentToolCallId: 'call_early',
      status: 'running',
      description: 'early worker',
      startedAt: 11_000,
      endedAt: null,
    },
  });
  feed({ type: 'turn.ended', turnId: 10, reason: 'completed', time: 12_000 });
  feed({ type: 'turn.prompt', turnId: 11, promptId: 'p11', input: [{ type: 'text', text: 'turn 11' }], origin: { kind: 'user' }, time: 20_000 });
  feed({ type: 'turn.started', turnId: 11, promptId: 'p11', prompt: 'turn 11', origin: { kind: 'user' }, time: 20_000 });
  feed({ type: 'turn.ended', turnId: 11, reason: 'completed', time: 22_000 });
  feed({ type: 'turn.prompt', turnId: 12, promptId: 'p12', input: [{ type: 'text', text: 'turn 12' }], origin: { kind: 'user' }, time: 30_000 });
  feed({ type: 'turn.started', turnId: 12, promptId: 'p12', prompt: 'turn 12', origin: { kind: 'user' }, time: 30_000 });
  feed({
    type: 'task.started',
    time: 35_000,
    info: {
      taskId: 'agent-early',
      kind: 'agent',
      agentId: 'agent-10',
      ownerTurnId: 10,
      parentToolCallId: 'call_early',
      status: 'running',
      description: 'early worker',
      startedAt: 11_000,
      endedAt: null,
    },
  });

  const snapshot = transcript.snapshot();
  expect(snapshot.items.map((item) => (item.kind === 'turn' ? item.turnId : item.kind === 'taskref' ? item.refId : item.markerId))).toEqual([
    't10',
    'ref-agent-early',
    't11',
    't12',
  ]);
  const ref = snapshot.items.find((item) => item.kind === 'taskref' && item.refId === 'ref-agent-early');
  expect(ref).toMatchObject({ kind: 'taskref', refId: 'ref-agent-early', at: new Date(11_000).toISOString() });

  const tailTranscript = new AgentTranscript('main');
  const tailAdapter = new TranscriptWireAdapter('main', {
    turn: (turnId) => tailTranscript.getTurn(turnId),
    task: (taskId) => tailTranscript.getTask(taskId),
  });
  const tailReducer = new TranscriptFactReducer(tailTranscript);
  const feedTail = (record: TranscriptWireRecord) => tailReducer.apply(tailAdapter.add(record));
  feedTail({ type: 'turn.prompt', turnId: 11, promptId: 'p11', input: [{ type: 'text', text: 'turn 11' }], origin: { kind: 'user' }, time: 20_000 });
  feedTail({ type: 'turn.started', turnId: 11, promptId: 'p11', prompt: 'turn 11', origin: { kind: 'user' }, time: 20_000 });
  feedTail({ type: 'turn.ended', turnId: 11, reason: 'completed', time: 22_000 });
  feedTail({ type: 'turn.prompt', turnId: 12, promptId: 'p12', input: [{ type: 'text', text: 'turn 12' }], origin: { kind: 'user' }, time: 30_000 });
  feedTail({ type: 'turn.started', turnId: 12, promptId: 'p12', prompt: 'turn 12', origin: { kind: 'user' }, time: 30_000 });
  feedTail({
    type: 'task.started',
    time: 35_000,
    info: {
      taskId: 'agent-early',
      kind: 'agent',
      agentId: 'agent-10',
      ownerTurnId: 10,
      parentToolCallId: 'call_early',
      status: 'running',
      description: 'early worker',
      startedAt: 11_000,
      endedAt: null,
    },
  });
  feedTail({
    type: 'task.terminated',
    time: 36_000,
    info: {
      taskId: 'agent-early',
      kind: 'agent',
      agentId: 'agent-10',
      ownerTurnId: 10,
      parentToolCallId: 'call_early',
      status: 'completed',
      description: 'early worker',
      startedAt: 11_000,
      endedAt: 36_000,
    },
  });
  const tailSnapshot = tailTranscript.snapshot();
  expect(tailSnapshot.items.map((item) => (item.kind === 'turn' ? item.turnId : item.kind === 'taskref' ? item.refId : item.markerId))).toEqual([
    'ref-agent-early',
    't11',
    't12',
  ]);
  expect(tailSnapshot.tasks.find((task) => task.taskId === 'agent-early')).toMatchObject({
    taskId: 'agent-early',
    ownerTurnId: 10,
    parentToolCallId: 'call_early',
    startedAt: new Date(11_000).toISOString(),
  });
});

it('backfills ownerTurnId on subagent.spawned from the parent tool call or active turn when task.started has not arrived', () => {
  const transcript = new AgentTranscript('main');
  const adapter = new TranscriptWireAdapter('main', {
    turn: (turnId) => transcript.getTurn(turnId),
    task: (taskId) => transcript.getTask(taskId),
  });
  const reducer = new TranscriptFactReducer(transcript);
  const feed = (record: TranscriptWireRecord) => reducer.apply(adapter.add(record));
  feed({ type: 'turn.prompt', turnId: 7, origin: { kind: 'user' }, input: [{ type: 'text', text: 'delegate' }], time: 1_000 });
  feed({
    type: 'context.append_loop_event',
    time: 1_100,
    event: { type: 'step.begin', turnId: 7, step: 1, uuid: 'step-7-1' },
  });
  feed({
    type: 'context.append_loop_event',
    time: 1_200,
    event: {
      type: 'content.part',
      turnId: 7,
      stepUuid: 'step-7-1',
      uuid: 'part-call-7',
      part: { type: 'tool_call', id: 'call_spawn_7', name: 'AgentRun', arguments: '{"description":"batch worker","prompt":"go"}' },
    },
  });
  feed({
    type: 'subagent.spawned',
    subagentId: 'agent-child-7',
    subagentName: 'batch_worker',
    parentToolCallId: 'call_spawn_7',
    runInBackground: true,
    time: 1_300,
  });
  feed({ type: 'turn.ended', turnId: 7, reason: 'completed', time: 1_500 });
  const spawned = transcript.snapshot().tasks.find((task) => task.agentId === 'agent-child-7');
  expect(spawned).toMatchObject({
    agentId: 'agent-child-7',
    parentToolCallId: 'call_spawn_7',
    ownerTurnId: 7,
  });
});

it('projects tool.result side-channel notes onto ToolCallFrame without mutating output', () => {
  const transcript = new AgentTranscript('main');
  const adapter = new TranscriptWireAdapter('main', {
    turn: (turnId) => transcript.getTurn(turnId),
    tool: (toolCallId) => transcript.getToolCall(toolCallId),
  });
  const reducer = new TranscriptFactReducer(transcript);
  const feed = (record: TranscriptWireRecord) => reducer.apply(adapter.add(record));
  feed({ type: 'turn.prompt', turnId: 1, origin: { kind: 'user' }, input: [{ type: 'text', text: 'edit file' }], time: 100 });
  feed({ type: 'context.append_loop_event', time: 110, event: { type: 'step.begin', turnId: 1, step: 1, uuid: 's1' } });
  feed({
    type: 'context.append_loop_event',
    time: 120,
    event: { type: 'tool.call', turnId: 1, step: 1, stepUuid: 's1', toolCallId: 'call_stale_1', name: 'Edit', args: { path: 'stale.txt' } },
  });
  feed({
    type: 'context.append_loop_event',
    time: 130,
    event: {
      type: 'tool.result',
      turnId: 1,
      step: 1,
      stepUuid: 's1',
      toolCallId: 'call_stale_1',
      result: {
        output: 'File successfully updated: stale.txt',
        isError: false,
        note: 'Note: stale.txt changed on disk since you last read it; the edit was applied because the text it replaced still matched exactly.',
      },
    },
  });
  feed({ type: 'turn.ended', turnId: 1, reason: 'completed', time: 140 });
  const lookup = transcript.getToolCall('call_stale_1');
  expect(lookup?.frame).toMatchObject({
    toolCallId: 'call_stale_1',
    state: 'done',
    output: 'File successfully updated: stale.txt',
    note: 'Note: stale.txt changed on disk since you last read it; the edit was applied because the text it replaced still matched exactly.',
  });
});

it('projects durable permission.set_mode wire records onto meta.agent.permission', () => {
  const transcript = new AgentTranscript('branch-1');
  const adapter = new TranscriptWireAdapter('branch-1', {
    turn: (turnId) => transcript.getTurn(turnId),
    tool: (toolCallId) => transcript.getToolCall(toolCallId),
  });
  const reducer = new TranscriptFactReducer(transcript);
  const feed = (record: TranscriptWireRecord) => reducer.apply(adapter.add(record));
  feed({ type: 'profile.bind', profileName: 'agent', modelAlias: 'fixture/pro', thinkingEffort: 'high', time: 10 });
  feed({ type: 'permission.set_mode', mode: 'yolo', source: 'binding', time: 20 });
  expect(transcript.getMeta().agent).toMatchObject({
    model: 'fixture/pro',
    thinkingEffort: 'high',
    permission: 'yolo',
  });
  feed({ type: 'permission.set_mode', mode: 'review', source: 'user', time: 30 });
  expect(transcript.getMeta().agent?.permission).toBe('review');
});

it('projects durable token_counting and model_switch records onto meta.agent.contextTokens', () => {
  const transcript = new AgentTranscript('main');
  const adapter = new TranscriptWireAdapter('main', {
    turn: (turnId) => transcript.getTurn(turnId),
    tool: (toolCallId) => transcript.getToolCall(toolCallId),
  });
  const reducer = new TranscriptFactReducer(transcript);
  const feed = (record: TranscriptWireRecord) => reducer.apply(adapter.add(record));
  feed({ type: 'profile.bind', profileName: 'agent', modelAlias: 'fixture/pro', time: 10 });
  feed({ type: 'token_counting.measured', tokens: 12_345, time: 20 });
  expect(transcript.getMeta().agent?.contextTokens).toBe(12_345);
  feed({ type: 'token_counting.truncated', tokens: 8_000, time: 30 });
  expect(transcript.getMeta().agent?.contextTokens).toBe(8_000);
  feed({ type: 'token_counting.rebased', tokens: 9_500, time: 40 });
  expect(transcript.getMeta().agent?.contextTokens).toBe(9_500);
  feed({
    type: 'agent.model_switch',
    operationId: 'op-switch-1',
    fromModel: 'fixture/pro',
    toModel: 'fixture/large',
    mode: 'direct',
    contextTokens: 4_200,
    time: 50,
  });
  expect(transcript.getMeta().agent?.contextTokens).toBe(4_200);
  feed({ type: 'token_counting.rebased', tokens: 0, time: 60 });
  expect(transcript.getMeta().agent?.contextTokens).toBe(0);
});

it('normalizes empty parentToolCallId on subagent.spawned and keeps active subagentTaskIds across terminal phase tasks', () => {
  const transcript = new AgentTranscript('main');
  const adapter = new TranscriptWireAdapter('main', {
    turn: (turnId) => transcript.getTurn(turnId),
    tool: (toolCallId) => transcript.getToolCall(toolCallId),
    task: (taskId) => transcript.getTask(taskId),
  });
  const reducer = new TranscriptFactReducer(transcript);
  const feed = (record: TranscriptWireRecord) => reducer.apply(adapter.add(record));
  feed({
    type: 'task.started',
    time: 100,
    info: {
      taskId: 'task-live-1',
      kind: 'agent',
      agentId: 'agent-1',
      profile: 'implementer',
      collaborationTaskName: 'alice',
      description: 'Audit auth',
      status: 'running',
      detached: true,
      startedAt: 100,
      endedAt: null,
    },
  });
  feed({
    type: 'subagent.spawned',
    time: 101,
    subagentId: 'agent-1',
    subagentName: 'implementer',
    name: 'alice',
    parentToolCallId: '',
    runInBackground: true,
    taskId: 'task-live-1',
  });
  expect(transcript.getTask('task-live-1')?.parentToolCallId).toBeUndefined();
  feed({
    type: 'task.terminated',
    time: 200,
    info: {
      taskId: 'agent-phase-0001-deadbeef',
      kind: 'agent',
      agentId: 'agent-1',
      profile: 'implementer',
      description: 'Audit auth — phase completed',
      status: 'completed',
      detached: true,
      startedAt: 100,
      endedAt: 200,
    },
  });
  feed({
    type: 'subagent.completed',
    time: 300,
    subagentId: 'agent-1',
    resultSummary: 'Final result',
  });
  expect(transcript.getTask('task-live-1')).toMatchObject({
    state: 'completed',
    resultSummary: 'Final result',
  });
});

it('deduplicates toolCallId across stepUuid and synthetic stepId without regressing settled state or inflating toolCallCount', () => {
  const transcript = new AgentTranscript('main');
  transcript.apply([
    {
      op: 'turn.upsert',
      turn: { kind: 'turn', turnId: 't1', ordinal: 1, state: 'running', origin: { kind: 'user' }, startedAt: '2026-01-01T00:00:00.000Z' },
    },
    {
      op: 'step.upsert',
      turnId: 't1',
      step: { kind: 'step', stepId: 'step-uuid-1', turnId: 't1', ordinal: 1, state: 'running', startedAt: '2026-01-01T00:00:01.000Z' },
    },
    {
      op: 'frame.upsert',
      turnId: 't1',
      stepId: 'step-uuid-1',
      frame: {
        kind: 'tool',
        frameId: 'step-uuid-1.call-1',
        toolCallId: 'call-1',
        name: 'Read',
        state: 'done',
        input: { path: 'a.json' },
        output: 'ok',
      },
    },
  ]);
  const dupResult = transcript.apply([
    {
      op: 'step.upsert',
      turnId: 't1',
      step: { kind: 'step', stepId: 't1.1', turnId: 't1', ordinal: 1, state: 'running', startedAt: '2026-01-01T00:00:02.000Z' },
    },
    {
      op: 'frame.upsert',
      turnId: 't1',
      stepId: 't1.1',
      frame: {
        kind: 'tool',
        frameId: 't1.1.call-1',
        toolCallId: 'call-1',
        name: 'Read',
        state: 'running',
        input: { path: 'a.json' },
      },
    },
  ]);
  expect(dupResult.toolCallCountDelta).toBe(0);
  const snap = transcript.snapshot();
  const turn = snap.items.find((item) => item.kind === 'turn' && item.turnId === 't1');
  expect(turn?.kind).toBe('turn');
  const toolFrames = turn?.kind === 'turn'
    ? turn.steps.flatMap((step) => step.frames.filter((frame) => frame.kind === 'tool'))
    : [];
  expect(toolFrames).toHaveLength(1);
  expect(toolFrames[0]).toMatchObject({ toolCallId: 'call-1', state: 'done', output: 'ok' });
  expect(snap.toolCallCount).toBe(1);
});

it('reuses an uncompleted compaction marker on repeated full_compaction.begin instead of stranding an orphan running marker', () => {
  const transcript = new AgentTranscript('main');
  const reducer = new TranscriptFactReducer(transcript);
  const adapter = new TranscriptWireAdapter('main');
  reducer.apply(adapter.add({ type: 'full_compaction.begin', source: 'auto', time: 1000 }));
  reducer.apply(adapter.add({ type: 'full_compaction.begin', source: 'auto', time: 2000 }));
  reducer.apply(adapter.add({ type: 'context.apply_compaction', summary: 'compact ok', time: 3000 }));
  reducer.apply(adapter.add({ type: 'full_compaction.complete', time: 3001 }));
  const compactionMarkers = transcript.getItems().filter((item) => item.kind === 'marker' && item.marker === 'compaction');
  expect(compactionMarkers).toHaveLength(1);
  expect(compactionMarkers[0]).toMatchObject({ payload: { phase: 'completed', summary: 'compact ok' } });
});

it('settles superseded running prompts when a distinct turn.prompt opens (including hidden peer_thread) without aborting mid-turn skill injects, merged batch launches, or tail running prompts on finish', () => {
  const transcript = new AgentTranscript('main');
  const reducer = new TranscriptFactReducer(transcript);
  const adapter = new TranscriptWireAdapter('main');
  reducer.apply(adapter.add({
    type: 'prompt.enqueued',
    promptId: 'p-crashed',
    userMessageId: 'p-crashed',
    createdAt: '2026-01-01T00:00:01.000Z',
    message: { role: 'user', id: 'p-crashed', origin: { kind: 'user' }, content: [{ type: 'text', text: 'day-old prompt' }] },
    time: 1000,
  }));
  reducer.apply(adapter.add({
    type: 'prompt.launch_committed',
    promptId: 'p-crashed',
    committedAt: '2026-01-01T00:00:02.000Z',
    time: 2000,
  }));
  reducer.apply(adapter.add({
    type: 'turn.prompt',
    turnId: 13,
    promptId: 'p-crashed',
    input: [{ type: 'text', text: 'day-old prompt' }],
    origin: { kind: 'user' },
    managed: true,
    time: 2100,
  }));
  reducer.apply(adapter.add({
    type: 'prompt.enqueued',
    promptId: 'p-skill-inject',
    userMessageId: 'p-skill-inject',
    createdAt: '2026-01-01T00:00:03.000Z',
    message: { role: 'user', id: 'p-skill-inject', origin: { kind: 'skill_activation', trigger: 'user-slash' }, content: [{ type: 'text', text: '/review' }] },
    time: 3000,
  }));
  reducer.apply(adapter.add({
    type: 'prompt.launch_committed',
    promptId: 'p-skill-inject',
    committedAt: '2026-01-01T00:00:03.100Z',
    time: 3100,
  }));
  expect(transcript.getPrompts().get('p-crashed')).toMatchObject({ status: 'running' });

  reducer.apply(adapter.add({
    type: 'prompt.enqueued',
    promptId: 'p-peer-wake',
    userMessageId: 'p-peer-wake',
    createdAt: '2026-01-01T02:00:00.000Z',
    message: { role: 'user', id: 'p-peer-wake', origin: { kind: 'peer_thread' }, content: [{ type: 'text', text: 'wake after restart' }] },
    time: 7_200_000,
  }));
  reducer.apply(adapter.add({
    type: 'prompt.launch_committed',
    promptId: 'p-peer-wake',
    committedAt: '2026-01-01T02:00:01.000Z',
    time: 7_201_000,
  }));
  reducer.apply(adapter.add({
    type: 'turn.prompt',
    turnId: 14,
    promptId: 'p-peer-wake',
    input: [{ type: 'text', text: 'wake after restart' }],
    origin: { kind: 'peer_thread' },
    managed: true,
    time: 7_201_100,
  }));
  expect(transcript.getTurn('t13')?.state).toBe('running');
  expect(transcript.getPrompts().get('p-crashed')).toMatchObject({
    status: 'aborted',
    finishedAt: '1970-01-01T02:00:01.000Z',
  });

  reducer.apply(adapter.add({
    type: 'prompt.enqueued',
    promptId: 'p-completed-no-receipt',
    userMessageId: 'p-completed-no-receipt',
    createdAt: '2026-01-01T02:30:00.000Z',
    message: { role: 'user', id: 'p-completed-no-receipt', origin: { kind: 'user' }, content: [{ type: 'text', text: 'completed turn' }] },
    time: 9_000_000,
  }));
  reducer.apply(adapter.add({
    type: 'prompt.launch_committed',
    promptId: 'p-completed-no-receipt',
    committedAt: '2026-01-01T02:30:01.000Z',
    time: 9_001_000,
  }));
  reducer.apply(adapter.add({
    type: 'turn.prompt',
    turnId: 15,
    promptId: 'p-completed-no-receipt',
    input: [{ type: 'text', text: 'completed turn' }],
    origin: { kind: 'user' },
    managed: true,
    time: 9_001_100,
  }));
  reducer.apply(adapter.add({
    type: 'turn.ended',
    turnId: 15,
    reason: 'completed',
    time: 9_005_000,
  }));
  reducer.apply(adapter.add({
    type: 'prompt.enqueued',
    promptId: 'p-batch-head',
    userMessageId: 'p-batch-head',
    createdAt: '2026-01-01T03:00:00.000Z',
    message: { role: 'user', id: 'p-batch-head', origin: { kind: 'user' }, content: [{ type: 'text', text: 'batch head' }] },
    time: 10_800_000,
  }));
  reducer.apply(adapter.add({
    type: 'prompt.enqueued',
    promptId: 'p-batch-tail',
    userMessageId: 'p-batch-tail',
    createdAt: '2026-01-01T03:00:00.500Z',
    message: { role: 'user', id: 'p-batch-tail', origin: { kind: 'user' }, content: [{ type: 'text', text: 'batch tail' }] },
    time: 10_800_500,
  }));
  reducer.apply(adapter.add({
    type: 'prompt.launch_committed',
    promptId: 'p-batch-head',
    committedAt: '2026-01-01T03:00:01.000Z',
    time: 10_801_000,
  }));
  reducer.apply(adapter.add({
    type: 'prompt.launch_committed',
    promptId: 'p-batch-tail',
    committedAt: '2026-01-01T03:00:01.001Z',
    time: 10_801_001,
  }));
  expect(transcript.getPrompts().get('p-batch-head')).toMatchObject({ status: 'running' });
  reducer.apply(adapter.add({
    type: 'turn.prompt',
    turnId: 16,
    promptId: 'p-batch-head',
    input: [{ type: 'text', text: 'batch head' }],
    origin: { kind: 'user' },
    managed: true,
    time: 10_801_100,
  }));
  reducer.apply(adapter.add({
    type: 'prompt.steered',
    activePromptId: 'p-batch-head',
    promptIds: ['p-batch-tail'],
    content: [{ type: 'text', text: 'batch tail' }],
    steeredAt: '2026-01-01T03:00:01.200Z',
    time: 10_801_200,
  }));
  expect(transcript.getPrompts().get('p-completed-no-receipt')).toMatchObject({
    status: 'completed',
    finishedAt: '1970-01-01T02:30:05.000Z',
  });
  expect(transcript.getPrompts().get('p-batch-head')).toMatchObject({ status: 'running' });
  expect(transcript.getPrompts().get('p-batch-tail')).toMatchObject({ status: 'completed' });

  reducer.apply(adapter.finish());
  expect(transcript.getTurn('t13')).toMatchObject({ state: 'cancelled', cancellation: 'recovery' });
  expect(transcript.getPrompts().get('p-batch-head')).toMatchObject({ status: 'running' });
});

it('preserves active live compaction on finish while interrupting unfinished compaction on cold replay', () => {
  const liveTranscript = new AgentTranscript('main');
  const liveReducer = new TranscriptFactReducer(liveTranscript);
  const liveAdapter = new TranscriptWireAdapter('main');
  liveReducer.apply(liveAdapter.add({ type: 'full_compaction.begin', source: 'auto', time: 1000 }));
  liveReducer.apply(liveAdapter.add({ type: 'full_compaction.begin', source: 'manual', queued: true, time: 2000 }));
  liveReducer.apply(liveAdapter.finish(undefined, { runningCompaction: true, queuedCompaction: false }));
  expect(liveTranscript.getItems()).toEqual([
    expect.objectContaining({ markerId: 'wire:v2:compaction:t1000', payload: expect.objectContaining({ phase: 'running', source: 'auto' }) }),
    expect.objectContaining({ markerId: 'wire:v2:compaction:t2000', payload: expect.objectContaining({ phase: 'interrupted', source: 'manual' }) }),
  ]);
  liveReducer.apply(liveAdapter.add({ type: 'context.apply_compaction', strategy: 'summarize', summary: 'done', time: 3000 }));
  liveReducer.apply(liveAdapter.add({ type: 'full_compaction.complete', time: 3001 }));
  expect(liveTranscript.getItems()[0]).toMatchObject({
    markerId: 'wire:v2:compaction:t1000',
    payload: { phase: 'completed', summary: 'done', source: 'auto' },
  });

  const queuedTranscript = new AgentTranscript('main');
  const queuedReducer = new TranscriptFactReducer(queuedTranscript);
  const queuedAdapter = new TranscriptWireAdapter('main');
  queuedReducer.apply(queuedAdapter.add({ type: 'full_compaction.begin', source: 'auto', time: 4000 }));
  queuedReducer.apply(queuedAdapter.add({ type: 'full_compaction.begin', source: 'manual', queued: true, time: 5000 }));
  queuedReducer.apply(queuedAdapter.finish(undefined, { runningCompaction: false, queuedCompaction: true }));
  expect(queuedTranscript.getItems()).toEqual([
    expect.objectContaining({ markerId: 'wire:v2:compaction:t4000', payload: expect.objectContaining({ phase: 'interrupted' }) }),
    expect.objectContaining({ markerId: 'wire:v2:compaction:t5000', payload: expect.objectContaining({ phase: 'queued' }) }),
  ]);

  const coldTranscript = new AgentTranscript('main');
  const coldReducer = new TranscriptFactReducer(coldTranscript);
  const coldAdapter = new TranscriptWireAdapter('main');
  coldReducer.apply(coldAdapter.add({ type: 'full_compaction.begin', source: 'auto', time: 6000 }));
  coldReducer.apply(coldAdapter.finish());
  expect(coldTranscript.getItems()).toEqual([
    expect.objectContaining({ markerId: 'wire:v2:compaction:t6000', payload: expect.objectContaining({ phase: 'interrupted' }) }),
  ]);

  const mismatchedTranscript = new AgentTranscript('main');
  const mismatchedReducer = new TranscriptFactReducer(mismatchedTranscript);
  const mismatchedAdapter = new TranscriptWireAdapter('main');
  mismatchedReducer.apply(mismatchedAdapter.add({ type: 'full_compaction.begin', source: 'auto', time: 7000 }));
  mismatchedReducer.apply(mismatchedAdapter.add({ type: 'full_compaction.begin', source: 'manual', queued: true, time: 7500 }));
  mismatchedReducer.apply(mismatchedAdapter.finish(undefined, {
    runningCompaction: true,
    runningBeginTimes: [9000],
    queuedCompaction: true,
    queuedBeginTimes: [9500],
  }));
  expect(mismatchedTranscript.getItems()).toEqual([
    expect.objectContaining({ markerId: 'wire:v2:compaction:t7000', payload: expect.objectContaining({ phase: 'interrupted' }) }),
    expect.objectContaining({ markerId: 'wire:v2:compaction:t7500', payload: expect.objectContaining({ phase: 'interrupted' }) }),
  ]);

  const matchedTranscript = new AgentTranscript('main');
  const matchedReducer = new TranscriptFactReducer(matchedTranscript);
  const matchedAdapter = new TranscriptWireAdapter('main');
  matchedReducer.apply(matchedAdapter.add({ type: 'full_compaction.begin', source: 'auto', time: 9000 }));
  matchedReducer.apply(matchedAdapter.add({ type: 'full_compaction.begin', source: 'manual', queued: true, time: 9500 }));
  matchedReducer.apply(matchedAdapter.finish(undefined, {
    runningCompaction: true,
    runningBeginTimes: [9000, 12000],
    queuedCompaction: true,
    queuedBeginTimes: [9500, 12500],
  }));
  expect(matchedTranscript.getItems()).toEqual([
    expect.objectContaining({ markerId: 'wire:v2:compaction:t9000', payload: expect.objectContaining({ phase: 'running' }) }),
    expect.objectContaining({ markerId: 'wire:v2:compaction:t9500', payload: expect.objectContaining({ phase: 'queued' }) }),
  ]);
});

it('limits cold interrupted_turn stamps to the unresolved pre-crash cohort and closes earlier open turns on completed recovery (F3)', () => {
  const unresolvedTranscript = new AgentTranscript('main');
  const unresolvedReducer = new TranscriptFactReducer(unresolvedTranscript);
  const unresolvedAdapter = new TranscriptWireAdapter('main');
  unresolvedReducer.apply(unresolvedAdapter.add({ type: 'turn.prompt', turnId: 0, input: [{ type: 'text', text: 'crashed' }], origin: { kind: 'user' }, time: 1000 }));
  unresolvedReducer.apply(unresolvedAdapter.add({
    type: 'prompt.enqueued',
    promptId: 'pre-crash',
    message: { role: 'user', content: [{ type: 'text', text: 'queued during crash' }], origin: { kind: 'user' } },
    queueIndex: 0,
    time: 1001,
  }));
  unresolvedReducer.apply(unresolvedAdapter.add({ type: 'turn.prompt', turnId: 1, input: [{ type: 'text', text: 'later completed' }], origin: { kind: 'user' }, time: 2000 }));
  unresolvedReducer.apply(unresolvedAdapter.add({ type: 'turn.ended', turnId: 1, reason: 'completed', time: 2001 }));
  unresolvedReducer.apply(unresolvedAdapter.add({
    type: 'prompt.enqueued',
    promptId: 'fresh-post-crash',
    message: { role: 'user', content: [{ type: 'text', text: 'fresh while idle' }], origin: { kind: 'user' } },
    queueIndex: 1,
    time: 2002,
  }));
  unresolvedReducer.apply(unresolvedAdapter.finish());

  expect(unresolvedTranscript.getPrompts().get('pre-crash')?.deliveryReason).toBe('interrupted_turn');
  expect(unresolvedTranscript.getPrompts().get('fresh-post-crash')?.deliveryReason).toBeUndefined();

  const recoveredTranscript = new AgentTranscript('main');
  const recoveredReducer = new TranscriptFactReducer(recoveredTranscript);
  const sourceAdapter = new TranscriptWireAdapter('main');
  recoveredReducer.apply(sourceAdapter.add({ type: 'turn.prompt', turnId: 0, input: [{ type: 'text', text: 'crashed' }], origin: { kind: 'user' }, time: 3000 }));
  recoveredReducer.apply(sourceAdapter.add({
    type: 'prompt.enqueued',
    promptId: 'released-by-recovery',
    message: { role: 'user', content: [{ type: 'text', text: 'waiting on recovery' }], origin: { kind: 'user' } },
    queueIndex: 0,
    time: 3001,
  }));
  const checkpoint = sourceAdapter.checkpoint();
  const resumedAdapter = new TranscriptWireAdapter('main');
  resumedAdapter.restore(checkpoint);
  recoveredReducer.apply(resumedAdapter.add({
    type: 'turn.prompt',
    turnId: 1,
    input: [{ type: 'text', text: 'recover interrupted turn' }],
    origin: { kind: 'system_trigger', name: 'interruption_recovery' },
    time: 4000,
  }));
  recoveredReducer.apply(resumedAdapter.add({ type: 'turn.ended', turnId: 1, reason: 'completed', time: 4001 }));
  recoveredReducer.apply(resumedAdapter.add({
    type: 'prompt.enqueued',
    promptId: 'after-recovery',
    message: { role: 'user', content: [{ type: 'text', text: 'queued after recovery' }], origin: { kind: 'user' } },
    queueIndex: 1,
    time: 4002,
  }));
  recoveredReducer.apply(resumedAdapter.finish());

  expect(recoveredTranscript.getTurn('t0')?.state).toBe('cancelled');
  expect(recoveredTranscript.getPrompts().get('released-by-recovery')?.deliveryReason).toBeUndefined();
  expect(recoveredTranscript.getPrompts().get('after-recovery')?.deliveryReason).toBeUndefined();
});

it('projects a late external steer delivery with explicit original turnId onto that earlier turn instead of the currently active turn', () => {
  const transcript = new AgentTranscript('main');
  const reducer = new TranscriptFactReducer(transcript);
  const adapter = new TranscriptWireAdapter('main');

  reducer.apply(adapter.add({
    type: 'turn.prompt',
    turnId: 10,
    promptId: 'p-turn-10',
    input: [{ type: 'text', text: 'turn ten prompt' }],
    origin: { kind: 'user' },
    time: 1000,
  }));
  reducer.apply(adapter.add({ type: 'turn.ended', turnId: 10, reason: 'completed', time: 1100 }));
  reducer.apply(adapter.add({
    type: 'turn.prompt',
    turnId: 11,
    promptId: 'p-turn-11',
    input: [{ type: 'text', text: 'turn eleven prompt' }],
    origin: { kind: 'user' },
    time: 1200,
  }));
  reducer.apply(adapter.add({
    type: 'context.append_message',
    message: {
      id: 'late-steer-msg-10',
      role: 'user',
      content: [{ type: 'text', text: 'late steer for turn 10' }],
      toolCalls: [],
      origin: { kind: 'user' },
    },
    delivery: {
      deliveryId: 'dlv_late_10',
      messageId: 'late-steer-msg-10',
      turnId: 10,
      deliveredAt: '2026-01-01T00:00:02.000Z',
      origin: 'user',
    },
    time: 1300,
  }));
  reducer.apply(adapter.finish());

  const turn10Frames = transcript.getTurn('t10')?.steps.flatMap(step => step.frames) ?? [];
  const turn11Frames = transcript.getTurn('t11')?.steps.flatMap(step => step.frames) ?? [];
  expect(turn10Frames).toContainEqual(expect.objectContaining({
    kind: 'text',
    role: 'user',
    frameId: 'late-steer-msg-10',
    text: 'late steer for turn 10',
  }));
  expect(turn11Frames.some(frame => frame.frameId === 'late-steer-msg-10')).toBe(false);
  expect(transcript.getItems().some(item => item.kind === 'marker' && item.marker === 'message.delivery')).toBe(false);
});

