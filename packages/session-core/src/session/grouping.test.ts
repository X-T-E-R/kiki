import { describe, expect, it } from 'vitest';

import { buildAgentForest } from './agentTree';
import {
  effectiveSubagentStatus,
  foldHistory,
  groupBlocks,
  groupHasError,
  groupHasRunning,
  groupSummary,
  isMemoryToolName,
  isReadStep,
  latestTurnId,
  readSubagentEndings,
  stepObject,
  subagentLive,
  type HistoryFold,
  type MediaRun,
  type SubagentEnding,
  type SubagentGroup,
  type ToolGroup,
} from './grouping';
import { projectSendMessage } from './messageView';
import { originFromRecord } from './transcript/classify';
import { splitSystemReminders, type AssistantBlock, type Block, type QuestionBlock, type ShellBlock, type SubagentBlock, type SystemBlock, type ThinkingBlock, type ToolBlock, type UserBlock } from './transcript';

let counter = 0;
function tool(
  name: string,
  status: ToolBlock['status'] = 'done',
  extra: Partial<ToolBlock> = {},
): ToolBlock {
  counter += 1;
  return {
    kind: 'tool',
    id: `tool-t${counter}`,
    toolCallId: `t${counter}`,
    name,
    argsText: '',
    args: undefined,
    display: undefined,
    description: undefined,
    status,
    output: undefined,
    isError: status === 'error' ? true : undefined,
    startedAt: 0,
    durationMs: 12,
    durationSource: 'frame',
    progressText: undefined,
    ...extra,
  };
}

const read = (path = 'C:/w/plan.ts', status: ToolBlock['status'] = 'done') =>
  tool('Read', status, { args: { file_path: path } });

function shell(): ShellBlock {
  counter += 1;
  return {
    kind: 'shell',
    id: `shell-t${counter}`,
    commandId: `c${counter}`,
    command: 'echo hi',
    output: '',
    done: true,
    isError: undefined,
    startedAt: 0,
  };
}

function thinking(): ThinkingBlock {
  counter += 1;
  return { kind: 'thinking', id: `think-t${counter}`, text: 'pondering', streaming: false, createdAt: undefined };
}

function text(kind: 'user' | 'assistant'): UserBlock | AssistantBlock {
  counter += 1;
  return kind === 'user'
    ? { kind, id: `u${counter}`, text: 'hi', createdAt: '2026-01-01T00:00:00.000Z' }
    : { kind, id: `a${counter}`, text: 'hello', streaming: false, createdAt: undefined };
}

describe('stepObject', () => {
  it('names the verb and the object from the display payload first', () => {
    expect(stepObject(tool('Read', 'done', {
      display: { kind: 'file_io', operation: 'read', path: 'C:/fixture/workshop/plan.ts' },
    }))).toEqual({ verb: 'read', target: 'plan.ts' });
    expect(stepObject(tool('Write', 'done', {
      display: { kind: 'file_io', operation: 'write', path: '/w/notes.md', content: 'x' },
    }))).toEqual({ verb: 'create', target: 'notes.md' });
    expect(stepObject(tool('Glob', 'done', {
      display: { kind: 'file_io', operation: 'glob', path: 'C:/w/src' },
    }))).toEqual({ verb: 'list', target: 'src' });
  });

  it('falls back to the tool name and args', () => {
    expect(stepObject(tool('Edit', 'done', { args: { file_path: '/w/a.ts' } }))).toEqual({ verb: 'edit', target: 'a.ts' });
    expect(stepObject(tool('Grep', 'done', { args: { pattern: 'TODO' } }))).toEqual({ verb: 'search', target: 'TODO' });
    expect(stepObject(tool('Glob', 'done', { args: { pattern: 'src/**/*.ts' } }))).toEqual({ verb: 'list', target: 'src/**/*.ts' });
    expect(stepObject(tool('WebFetch', 'done', { args: { url: 'https://example.com/spec' } }))).toEqual({ verb: 'fetch', target: 'example.com/spec' });
    expect(stepObject(tool('Bash', 'done', { args: { command: 'pnpm test' } }))).toEqual({ verb: 'run', target: 'pnpm test' });
    expect(stepObject(tool('Mystery'))).toEqual({ verb: 'other', target: undefined });
  });
});

describe('groupBlocks', () => {
  it('folds a run of three or more pure reads into one group', () => {
    const nodes = groupBlocks([read(), tool('Grep', 'done', { args: { pattern: 'x' } }), tool('Glob')]);
    expect(nodes).toHaveLength(1);
    const group = nodes[0] as ToolGroup;
    expect(group.kind).toBe('tool-group');
    expect(group.count).toBe(3);
  });

  it('leaves a run of two reads in place', () => {
    const a = read();
    const b = read('/w/b.ts');
    expect(groupBlocks([a, b])).toEqual([a, b]);
  });

  it('keeps read groups inside their owning turn without moving old work into the live group', () => {
    const old = [tool('MemoryRead', 'done', { turnId: 't1' }), tool('MemorySearch', 'done', { turnId: '1' })];
    const current = [read(), read(), read('/w/live', 'running')].map((block) => ({ ...block, turnId: 't2' }));
    const nodes = groupBlocks([...old, ...current]);
    expect(nodes.map((node) => node.kind)).toEqual(['tool', 'tool', 'tool-group']);
    expect(nodes.slice(0, 2)).toEqual(old);
    expect(nodes[2]).toMatchObject({ members: current, count: 3 });
    const folded = foldHistory(nodes, 't2');
    expect(folded.map((node) => node.kind)).toEqual(['history-fold', 'tool-group']);
    expect(folded[0]).toMatchObject({ turnId: 't1', members: old });
    expect(folded[1]).toBe(nodes[2]);
    expect(groupHasRunning(folded[1] as ToolGroup)).toBe(true);
  });

  it('normalizes a known turn for grouping and keeps unowned reads separate', () => {
    const known = [read(), read(), read()].map((block, index) => ({ ...block, turnId: index === 1 ? '3' : 't3' }));
    const unowned = read();
    const nodes = groupBlocks([...known, unowned]);
    expect(nodes.map((node) => node.kind)).toEqual(['tool-group', 'tool']);
    expect(nodes[0]).toMatchObject({ members: known, count: 3 });
    expect(nodes[1]).toBe(unowned);
  });

  it('never folds edits, writes, commands, shells or thinking — they break the run', () => {
    const r1 = read();
    const r2 = read('/w/b.ts');
    const edit = tool('Edit', 'done', { args: { file_path: '/w/a.ts' } });
    const r3 = read('/w/c.ts');
    expect(groupBlocks([r1, r2, edit, r3])).toEqual([r1, r2, edit, r3]);
    const blocks = [read(), shell(), read(), thinking(), read(), tool('Bash'), read()];
    expect(groupBlocks(blocks)).toEqual(blocks);
  });

  it('breaks runs at conversation blocks and preserves identity around groups', () => {
    const first = text('user') as UserBlock;
    const reads = [read('/w/a.ts'), read('/w/b.ts'), read('/w/c.ts')];
    const answer = text('assistant') as AssistantBlock;
    const nodes = groupBlocks([first, ...reads, answer]);
    expect(nodes[0]).toBe(first);
    expect(nodes[2]).toBe(answer);
    const group = nodes[1] as ToolGroup;
    expect(group.id).toBe(`group-${reads[0]!.id}`);
    expect(group.members).toEqual(reads);
    expect(group.members[0]).toBe(reads[0]);
  });

  it('exposes running/error aggregation for the summary row', () => {
    const group = groupBlocks([read(), read('/w/b', 'error'), read('/w/c', 'running')])[0] as ToolGroup;
    expect(groupHasError(group)).toBe(true);
    expect(groupHasRunning(group)).toBe(true);
    const calm = groupBlocks([read(), read(), read()])[0] as ToolGroup;
    expect(groupHasError(calm)).toBe(false);
    expect(groupHasRunning(calm)).toBe(false);
  });

  it('sums only real frame durations — turn fallbacks never fabricate a total', () => {
    const framed = groupBlocks([read(), read(), read()])[0] as ToolGroup;
    expect(framed.durationMs).toBe(36);
    const fallback = { ...read(), durationSource: 'turn' as const, durationMs: 5000 };
    const unknown = { ...read(), startedAt: undefined, durationMs: undefined };
    const mixed = groupBlocks([read(), fallback, unknown])[0] as ToolGroup;
    expect(mixed.durationMs).toBe(12);
    expect(mixed.startedAt).toBe(0);
  });

  it('folds ordinary memory reads with the read run and keeps the row', () => {
    const memory = tool('MemoryRead');
    const reads = [read(), read(), memory];
    const nodes = groupBlocks(reads);
    expect(nodes).toHaveLength(1);
    const group = nodes[0] as ToolGroup;
    expect(group.members[2]).toBe(memory);
    expect(isReadStep(memory)).toBe(true);
    expect(isReadStep(tool('MemorySearch', 'done', { args: { query: 'notes' } }))).toBe(true);
  });

  it('keeps a memory write out of a pure read run', () => {
    const before = [read(), read()];
    const memory = tool('MemoryWrite');
    const after = read();
    expect(isReadStep(memory)).toBe(false);
    expect(groupBlocks([...before, memory, after])).toEqual([...before, memory, after]);
  });

  it('claims exactly the three memory tools', () => {
    expect(isMemoryToolName('MemoryWrite')).toBe(true);
    expect(isMemoryToolName('MemoryRead')).toBe(true);
    expect(isMemoryToolName('MemorySearch')).toBe(true);
    expect(isMemoryToolName('Write')).toBe(false);
    expect(isMemoryToolName('Memory')).toBe(false);
  });
});

describe('groupSummary', () => {
  it('names objects per verb, de-duplicated and capped', () => {
    const group = groupBlocks([
      read('/w/plan.ts'),
      read('/w/plan.ts'),
      read('/w/notes.md'),
      tool('Grep', 'done', { args: { pattern: 'TODO' } }),
      read('/w/a.ts'),
      read('/w/b.ts'),
      read('/w/c.ts'),
      read('/w/d.ts'),
    ])[0] as ToolGroup;
    expect(groupSummary(group)).toEqual([
      { verb: 'read', targets: ['plan.ts', 'notes.md'], more: 0 },
      { verb: 'search', targets: ['TODO'], more: 0 },
      { verb: 'read', targets: ['a.ts', 'b.ts', 'c.ts'], more: 1 },
    ]);
  });
});

describe('foldHistory', () => {
  const inTurn = <T extends { turnId?: string }>(block: T, turnId: string): T => ({ ...block, turnId });

  it('folds settled process runs of finished turns and leaves the live turn open', () => {
    const past = [
      inTurn(text('user'), 't1'),
      inTurn(thinking(), 't1'),
      inTurn(read('/w/a.ts'), 't1'),
      inTurn(tool('Edit', 'error'), 't1'),
      inTurn(text('assistant'), 't1'),
    ];
    const live = [inTurn(text('user'), 't2'), inTurn(thinking(), 't2'), inTurn(read('/w/b.ts'), 't2')];
    const nodes = foldHistory([...past, ...live], latestTurnId([...past, ...live]));
    expect(nodes.map((node) => node.kind)).toEqual(['user', 'history-fold', 'assistant', 'user', 'thinking', 'tool']);
    const fold = nodes[1] as HistoryFold;
    expect(fold).toMatchObject({ id: `fold-${past[1]!.id}`, turnId: 't1', steps: 2, thoughts: 1, failed: 1 });
    expect(fold.members).toEqual(past.slice(1, 4));
  });

  it('breaks at messages and subagent rows, never spans turns, and skips single rows', () => {
    const blocks = [
      inTurn(thinking(), 't1'),
      inTurn(text('assistant'), 't1'),
      inTurn(read(), 't1'),
      inTurn(read(), 't2'),
      inTurn(shell(), 't2'),
    ];
    const nodes = foldHistory(blocks, 't3');
    expect(nodes.map((node) => node.kind)).toEqual(['thinking', 'assistant', 'tool', 'history-fold']);
  });

  it('keeps running work and turn-less rows in place', () => {
    const running = inTurn(tool('Read', 'running'), 't1');
    const loose = read();
    const nodes = foldHistory([inTurn(read(), 't1'), running, loose, loose], 't9');
    expect(nodes.every((node) => node.kind !== 'history-fold')).toBe(true);
  });
});

describe('folding the live turn, subagents, images and ends (FOLDING.md)', () => {
  const inTurn = <T extends { turnId?: string }>(block: T, turnId: string): T => ({ ...block, turnId });
  const image = (turnId: string): ToolBlock => inTurn(tool('ReadMediaFile', 'done', {
    args: { path: 'C:/w/shot.png' },
    output: [
      { type: 'text', text: '<image path="C:/w/shot.png">' },
      { type: 'image_url', imageUrl: { url: 'blobref:image/png;0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' } },
      { type: 'text', text: '</image>' },
    ],
  }), turnId);
  const agent = (id: string, status: SubagentBlock['status'], turnId = 't2'): SubagentBlock => ({
    kind: 'subagent', id: `subagent-${id}`, subagentId: id, parentAgentId: 'main', parentToolCallId: undefined,
    parentTurnId: turnId, name: id, description: undefined, model: undefined, thinkingEffort: undefined,
    status, summary: undefined, error: undefined, startedAt: undefined, endedAt: undefined, toolCallCount: 0, transcript: [],
  });

  it('folds the live turn’s settled work and leaves only its newest row out', () => {
    const blocks = [inTurn(text('user'), 't2'), inTurn(thinking(), 't2'), inTurn(read('/w/a'), 't2'), inTurn(shell(), 't2'), inTurn(read('/w/b'), 't2')];
    const nodes = foldHistory(blocks, latestTurnId(blocks));
    expect(nodes.map((node) => node.kind)).toEqual(['user', 'history-fold', 'tool']);
    expect((nodes[1] as HistoryFold).members).toEqual(blocks.slice(1, 4));
    expect(nodes[2]).toBe(blocks[4]);
  });

  it('folds memory reads and searches with ordinary process, keeps MemoryWrite standalone, and folds pre-steer work before a same-turn user message', () => {
    const memoryRead = inTurn(tool('MemoryRead'), 't1');
    const memorySearch = inTurn(tool('MemorySearch', 'error', { args: { query: 'notes' } }), 't1');
    const openQuestion: QuestionBlock = {
      kind: 'question',
      id: 'q-live',
      request: {
        question_id: 'q-live',
        session_id: 'session_test',
        turn_id: 1,
        questions: [{
          id: 'q1',
          question: 'Continue?',
          options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }],
        }],
        created_at: '2026-01-01T00:00:00.000Z',
      },
      outcome: undefined,
    };
    const memoryWrite = inTurn(tool('MemoryWrite'), 't1');
    const ordinary = inTurn(read('/w/a'), 't1');
    const user = inTurn(text('user'), 't1');
    const running = inTurn(tool('MemoryRead', 'running'), 't1');
    const nodes = foldHistory([memoryRead, memorySearch, openQuestion, memoryWrite, ordinary, user, running], 't9');
    expect(nodes.map((node) => node.kind)).toEqual(['history-fold', 'question', 'tool', 'history-fold', 'user', 'tool']);
    expect(nodes[0]).toMatchObject({ steps: 2, failed: 1, members: [memoryRead, memorySearch], reason: 'steer' });
    expect(nodes[1]).toBe(openQuestion);
    expect(nodes[2]).toBe(memoryWrite);
    expect(nodes[3]).toMatchObject({ steps: 1, failed: 0, members: [ordinary], reason: 'steer' });
    expect(nodes[4]).toBe(user);
    expect(nodes[5]).toBe(running);
  });

  it('keeps MemoryWrite standalone while folding surrounding process and leaving running memory reads out', () => {
    const memory = inTurn(tool('MemoryWrite'), 't1');
    const thought = inTurn(thinking(), 't1');
    const command = inTurn(shell(), 't1');
    const running = inTurn(tool('MemoryRead', 'running'), 't1');
    const nodes = foldHistory([memory, thought, command, running], 't9');
    expect(nodes.map((node) => node.kind)).toEqual(['tool', 'history-fold', 'tool']);
    expect(nodes[0]).toBe(memory);
    const fold = nodes[1] as HistoryFold;
    expect(fold.members).toEqual([thought, command]);
    expect(nodes[2]).toBe(running);
  });

  it('keeps a completed shell foldable on its own and with the process beside it', () => {
    const alone = inTurn(shell(), 't1');
    expect(foldHistory([alone], 't9')).toMatchObject([{ kind: 'history-fold', steps: 1, members: [alone] }]);
    const broken = [inTurn(shell(), 't1'), inTurn(text('assistant'), 't1'), inTurn(shell(), 't1')];
    expect(foldHistory(broken, 't9').map((node) => node.kind)).toEqual(['history-fold', 'assistant', 'history-fold']);
    const together = [inTurn(thinking(), 't2'), inTurn(shell(), 't2'), inTurn(read('/w/a'), 't2')];
    const nodes = foldHistory(together, 't9');
    expect(nodes.map((node) => node.kind)).toEqual(['history-fold']);
    expect((nodes[0] as HistoryFold).members).toEqual(together);
    expect(nodes[0]).toMatchObject({ steps: 2, thoughts: 1 });
  });

  it('folds completed empty shells without moving prose or hiding running shells', () => {
    const before = inTurn(text('assistant'), 't2');
    const thought = inTurn(thinking(), 't2');
    const empty = inTurn(shell(), 't2');
    const after = inTurn(text('assistant'), 't2');
    const nodes = foldHistory([before, thought, empty, after], undefined);
    expect(nodes.map((node) => node.kind)).toEqual(['assistant', 'history-fold', 'assistant']);
    expect((nodes[1] as HistoryFold).members).toEqual([thought, empty]);
    expect(nodes[1]).toMatchObject({ steps: 1, thoughts: 1 });
    expect(foldHistory([thought, { ...empty, done: false }], 't2').map((node) => node.kind)).toEqual(['thinking', 'shell']);
  });

  it('keeps rows the reader holds in place, folding around them', () => {
    const blocks = [inTurn(thinking(), 't2'), inTurn(read('/w/a'), 't2'), inTurn(shell(), 't2'), inTurn(read('/w/b'), 't2')];
    const nodes = foldHistory(blocks, 't2', { keepOpen: new Set([blocks[1]!.id, blocks[2]!.id]) });
    // Held rows break the run: nothing folds that would move them.
    expect(nodes.map((node) => node.kind)).toEqual(['thinking', 'tool', 'shell', 'tool']);
  });

  it('keeps settled and live consecutive subagents grouped as SubagentGroup instead of swallowing them into HistoryFold', () => {
    const settled = [inTurn(read('/w/a'), 't1'), agent('a1', 'completed', 't1'), agent('a2', 'failed', 't1'), inTurn(shell(), 't1'), inTurn(text('assistant'), 't1')];
    const folded = foldHistory(settled, 't9');
    expect(folded.map((node) => node.kind)).toEqual(['tool', 'subagent-group', 'history-fold', 'assistant']);
    expect((folded[1] as SubagentGroup).members.map((member) => member.subagentId)).toEqual(['a1', 'a2']);
    expect(folded[2]).toMatchObject({ steps: 1, agents: 0 });
    const live = [inTurn(read('/w/a'), 't2'), inTurn(shell(), 't2'), agent('b1', 'completed'), agent('b2', 'running'), inTurn(thinking(), 't2')];
    const nodes = foldHistory(live, 't2');
    expect(nodes.map((node) => node.kind)).toEqual(['history-fold', 'subagent-group', 'thinking']);
    expect((nodes[1] as SubagentGroup).members.map((member) => member.subagentId)).toEqual(['b1', 'b2']);
  });

  it('gives image reads a row of their own that breaks the fold, latest only at the live end', () => {
    const blocks = [inTurn(read('/w/a'), 't1'), inTurn(shell(), 't1'), image('t1'), image('t1'), inTurn(read('/w/b'), 't1'), inTurn(shell(), 't1'), inTurn(text('user'), 't2'), inTurn(read('/w/c'), 't2'), image('t2')];
    const nodes = foldHistory(blocks, latestTurnId(blocks));
    expect(nodes.map((node) => node.kind)).toEqual(['history-fold', 'media-run', 'history-fold', 'user', 'tool', 'media-run']);
    expect(nodes[1]).toMatchObject({ latest: false });
    expect((nodes[1] as MediaRun).members).toHaveLength(2);
    expect(nodes[5]).toMatchObject({ latest: true });
    expect(isReadStep(image('t1'))).toBe(false);
  });

  it('keeps omitted attachments from known media tools in a media run until hydration', () => {
    const omitted = inTurn(tool('ReadMediaFile', 'done', {
      media: [{ kind: 'file', detail: { agentId: 'main', attachmentId: 'omitted' } }],
    }), 't1');
    expect(foldHistory([omitted], 't1')[0]?.kind).toBe('media-run');
    expect(foldHistory([{ ...omitted, name: 'Read' }], 't1')[0]?.kind).not.toBe('media-run');
  });

  it('gives an image that arrives as the result’s own attachment the same row', () => {
    const attached = (turnId: string): ToolBlock => inTurn(tool('external_paint', 'done', {
      media: [{ kind: 'image', fileId: 'f_acp_2f1a', name: 'answer.png', mime: 'image/png' }],
    }), turnId);
    const blocks = [inTurn(read('/w/a'), 't1'), inTurn(shell(), 't1'), attached('t1'), inTurn(text('user'), 't2'), attached('t2')];
    const nodes = foldHistory(blocks, latestTurnId(blocks));
    expect(nodes.map((node) => node.kind)).toEqual(['history-fold', 'media-run', 'user', 'media-run']);
    const historical = nodes[1] as MediaRun;
    expect(historical).toMatchObject({ latest: false });
    expect(historical.members).toHaveLength(1);
    expect(nodes[3]).toMatchObject({ latest: true });
  });

  it.each([false, true])('merges completion echoes by execution, retaining separate resumes and same-name agents (summaryFirst=%s)', (summaryFirst) => {
    const note = (id: string, taskId: string, body: string): SystemBlock => ({
      kind: 'system', id, variant: 'task', taskId, turnId: 't2', createdAt: undefined,
      text: `Title: Background agent completed\n${body}`,
    });
    const full = note('system-receipt-1', 'run-1', 'First result.');
    const summary = note('system-agent-frame-task-notified:run-1', 'run-1', 'Completed.');
    const tasks = [
      { id: 'run-1', agent_id: 'a1', status: 'completed', output_preview: 'First result.' },
      { id: 'run-2', agent_id: 'a1', status: 'completed', output_preview: 'Second result.' },
      { id: 'run-3', agent_id: 'a2', status: 'completed', output_preview: 'First result.' },
    ];
    const nodes = readSubagentEndings([
      { ...agent('a1', 'completed', 't1'), name: 'Inspector', taskId: 'run-1' },
      { ...agent('a2', 'completed', 't1'), name: 'Inspector', taskId: 'run-3' },
      inTurn(thinking(), 't2'),
      ...(summaryFirst ? [summary, full] : [full, summary]),
      note('system-receipt-2', 'run-2', 'Second result.'),
      note('system-receipt-3', 'run-3', 'First result.'),
      inTurn(text('assistant'), 't2'),
    ], tasks);
    const endings = nodes.filter((node) => node.kind === 'subagent-ended');
    expect(endings.map((node) => node.taskId)).toEqual(['run-1', 'run-2', 'run-3']);
    expect(endings[0]).toMatchObject({ id: 'ended-task-run-1', note: full, task: tasks[0], dispatchOnPage: true, dispatchCardId: 'subagent-a1' });
    expect(endings[1]).toMatchObject({ dispatchOnPage: false, dispatchCardId: undefined });
    expect(endings[2]).toMatchObject({ dispatchOnPage: true, dispatchCardId: 'subagent-a2' });
    expect(foldHistory(nodes, 't9').filter((node) => node.kind === 'subagent-ended')).toHaveLength(3);
    expect(readSubagentEndings(nodes, tasks).filter((node) => node.kind === 'subagent-ended')).toEqual(endings);
  });

  it('keeps an older run ending visible without mis-linking to a newer run card when the older dispatch is off-page, and preserves summary when same-turn ending precedes its exact card', () => {
    const note = (id: string, taskId: string, turnId: string, body: string): SystemBlock => ({
      kind: 'system', id, variant: 'task', taskId, turnId, createdAt: undefined,
      text: `Title: Background agent completed\n${body}`,
    });
    const tasks = [
      { id: 'run-1', agent_id: 'a1', status: 'completed', output_preview: 'First result.' },
      { id: 'run-2', agent_id: 'a1', status: 'completed', output_preview: 'Second result.' },
    ];
    const runBCard: SubagentBlock = {
      ...agent('a1', 'completed', 't2'),
      id: 'subagent-run-2',
      taskId: 'run-2',
      summary: undefined,
    };
    const sameTurnNodes = readSubagentEndings([
      note('n-run-1', 'run-1', 't2', 'First result.'),
      runBCard,
      note('n-run-2', 'run-2', 't2', 'Second result.'),
    ], tasks);
    expect(sameTurnNodes.map((node) => node.kind)).toEqual(['subagent-ended', 'subagent']);
    expect(sameTurnNodes[0]).toMatchObject({
      kind: 'subagent-ended',
      taskId: 'run-1',
      agentId: 'a1',
      dispatchOnPage: false,
      dispatchCardId: undefined,
    });
    expect(sameTurnNodes[1]).toMatchObject({
      kind: 'subagent',
      id: 'subagent-run-2',
      taskId: 'run-2',
      summary: 'Second result.',
    });

    const crossTurnNodes = readSubagentEndings([
      runBCard,
      inTurn(text('user'), 't3'),
      note('n-run-1-late', 'run-1', 't3', 'First result.'),
      note('n-run-2-late', 'run-2', 't3', 'Second result.'),
    ], tasks);
    const crossTurnEndings = crossTurnNodes.filter((node) => node.kind === 'subagent-ended');
    expect(crossTurnEndings).toHaveLength(2);
    expect(crossTurnEndings[0]).toMatchObject({
      taskId: 'run-1',
      dispatchOnPage: false,
      dispatchCardId: undefined,
    });
    expect(crossTurnEndings[1]).toMatchObject({
      taskId: 'run-2',
      dispatchOnPage: true,
      dispatchCardId: 'subagent-run-2',
    });

    const ambiguousEndings = readSubagentEndings([
      { ...runBCard, taskId: undefined },
      note('n-run-1-untagged', 'run-1', 't3', 'First result.'),
      note('n-run-2-untagged', 'run-2', 't3', 'Second result.'),
    ], tasks).filter((node) => node.kind === 'subagent-ended');
    expect(ambiguousEndings.map(({ taskId, dispatchOnPage, dispatchCardId }) => ({ taskId, dispatchOnPage, dispatchCardId }))).toEqual([
      { taskId: 'run-1', dispatchOnPage: false, dispatchCardId: undefined },
      { taskId: 'run-2', dispatchOnPage: false, dispatchCardId: undefined },
    ]);

    const untaggedSameTurn = readSubagentEndings([
      { ...agent('a1', 'completed', 't1'), id: 'subagent-untagged', taskId: undefined, summary: undefined },
      note('n-run-1-same-turn', 'run-1', 't1', 'First result.'),
    ], [tasks[0]!]);
    expect(untaggedSameTurn).toEqual([
      expect.objectContaining({
        kind: 'subagent',
        id: 'subagent-untagged',
        taskId: 'run-1',
        summary: 'First result.',
      }),
    ]);

    const runACard: SubagentBlock = {
      ...agent('a1', 'completed', 't1'),
      id: 'subagent-run-1',
      taskId: 'run-1',
      summary: undefined,
    };
    const reverseOrderSameTurn = readSubagentEndings([
      note('n-run-1-first', 'run-1', 't1', 'First result.'),
      runACard,
    ], tasks);
    expect(reverseOrderSameTurn).toEqual([
      expect.objectContaining({
        kind: 'subagent',
        id: 'subagent-run-1',
        taskId: 'run-1',
        summary: 'First result.',
      }),
    ]);
  });

  it('reads a subagent’s task notification as its end: dropped beside its card, a row in a later turn', () => {
    const note = (id: string, taskId: string, turnId: string, text = 'Background agent completed\nDone.'): SystemBlock =>
      ({ kind: 'system', id, variant: 'task', text, createdAt: undefined, turnId, taskId });
    const tasks = [
      { id: 'task-a', agent_id: 'a1', status: 'completed' },
      { id: 'task-b', agent_id: 'a2', status: 'failed' },
      { id: 'task-x', status: 'completed' },
    ];
    const nodes = readSubagentEndings([
      agent('a1', 'completed', 't1'), agent('a2', 'failed', 't1'), note('n1', 'task-a', 't1'),
      inTurn(text('user'), 't2'), note('n2', 'task-b', 't2', 'Background agent failed\nboom'), note('n3', 'task-x', 't2'),
    ], tasks);
    expect(nodes.map((node) => node.kind)).toEqual(['subagent', 'subagent', 'user', 'subagent-ended', 'system']);
    expect(nodes[3]).toMatchObject({ agentId: 'a2', outcome: 'failed', dispatchOnPage: true });
    // Both completed and failed cross-turn endings stay in view as named rows.
    const ended = foldHistory([inTurn(read('/w/a'), 't2'), { ...(nodes[3] as SubagentEnding), outcome: 'completed' }, inTurn(read('/w/b'), 't2'), inTurn(text('assistant'), 't2')], 't2');
    expect(ended.map((node) => node.kind)).toEqual(['tool', 'subagent-ended', 'tool', 'assistant']);
    const failed = foldHistory([inTurn(read('/w/a'), 't2'), nodes[3]!, inTurn(read('/w/b'), 't2'), inTurn(text('assistant'), 't2')], 't2');
    expect(failed.map((node) => node.kind)).toEqual(['tool', 'subagent-ended', 'tool', 'assistant']);
  });

  it('folds delivered AgentSend rows into their contiguous turn process group and keeps queued or unknown deliveries visible', () => {
    const sent1: Block = {
      kind: 'subagent-event', id: 'send-1', subagentId: 'web_shared_remote_spaces', parentAgentId: 'main',
      name: 'web_shared_remote_spaces', event: 'sent', status: 'completed', turnId: 't1',
      message: 'First instruction', messageId: 'msg-1', delivery: 'delivered', at: '2026-01-01T00:00:01.000Z',
    };
    const sent2: Block = {
      kind: 'subagent-event', id: 'send-2', subagentId: 'web_shared_remote_spaces', parentAgentId: 'main',
      name: 'web_shared_remote_spaces', event: 'sent', status: 'completed', turnId: 't1',
      message: 'Second instruction', messageId: 'msg-2', delivery: 'delivered', at: '2026-01-01T00:00:02.000Z',
    };
    const queued: Block = {
      kind: 'subagent-event', id: 'send-3', subagentId: 'web_shared_remote_spaces', parentAgentId: 'main',
      name: 'web_shared_remote_spaces', event: 'sent', status: 'completed', turnId: 't1',
      message: 'Queued instruction', messageId: 'msg-3', delivery: 'queued', at: '2026-01-01T00:00:03.000Z',
    };
    const nodes = foldHistory([inTurn(thinking(), 't1'), sent1, sent2, queued, inTurn(text('assistant'), 't1')], 't9');
    expect(nodes.map((node) => node.kind)).toEqual(['history-fold', 'subagent-event', 'assistant']);
    const fold = nodes[0] as HistoryFold;
    expect(fold.sentMessages).toEqual([{ subagentId: 'web_shared_remote_spaces', name: 'web_shared_remote_spaces', count: 2 }]);
    expect(fold.notes).toBe(0);
    expect(fold.members).toHaveLength(3);
    expect(nodes[1]).toBe(queued);
  });

  it('emits SubagentEnding when a same-turn notification is separated from its dispatch card by conversation or questions', () => {
    const card = { ...agent('web_shared_remote_spaces', 'completed', 't1'), taskId: 'task-ws-1', name: 'web_shared_remote_spaces' };
    const note: SystemBlock = {
      kind: 'system', id: 'n-ws-1', variant: 'task', taskId: 'task-ws-1', turnId: 't1', createdAt: undefined,
      text: 'Title: Background agent completed\nRemote space sync verified.',
    };
    const tasks = [{ id: 'task-ws-1', agent_id: 'web_shared_remote_spaces', status: 'completed', output_preview: 'Remote space sync verified.' }];
    const separated = readSubagentEndings([card, inTurn(text('assistant'), 't1'), note], tasks);
    expect(separated.map((node) => node.kind)).toEqual(['subagent', 'assistant', 'subagent-ended']);
    expect(separated[2]).toMatchObject({
      agentId: 'web_shared_remote_spaces',
      taskId: 'task-ws-1',
      dispatchOnPage: true,
      dispatchCardId: 'subagent-web_shared_remote_spaces',
    });
  });

  it('folds routine failed background command notifications into Worked folds with failed count while keeping settled questions independent', () => {
    const settledQ: QuestionBlock = {
      kind: 'question',
      id: 'q-done',
      request: {
        question_id: 'q-done',
        session_id: 'session_test',
        turn_id: 1,
        questions: [{ id: 'q1', question: 'Which database?', options: [] }],
        created_at: '2026-01-01T00:00:00.000Z',
      },
      outcome: { kind: 'answered', at: '2026-01-01T00:00:05.000Z', answers: { q1: 'Postgres' } },
    };
    const failedCmd: SystemBlock = {
      kind: 'system',
      id: 'sys-bash-fail',
      variant: 'task',
      taskId: 'bash-1',
      turnId: 't1',
      createdAt: '2026-01-01T00:00:06.000Z',
      text: 'Title: Background process failed\nSeverity: warning\nBash: pnpm test failed. Exit code: 2.',
      taskNotification: {
        title: 'Background process failed',
        severity: 'warning',
        description: 'Bash: pnpm test',
        exitCode: 2,
      },
    };
    const nodes = foldHistory([
      inTurn(thinking(), 't1'),
      inTurn(read('/w/a'), 't1'),
      settledQ,
      inTurn(read('/w/b'), 't1'),
      inTurn(shell(), 't1'),
      failedCmd,
      inTurn(text('assistant'), 't1'),
    ], 't9');
    expect(nodes.map((node) => node.kind)).toEqual([
      'history-fold',
      'question',
      'history-fold',
      'assistant',
    ]);
    const secondFold = nodes[2];
    expect(secondFold?.kind === 'history-fold' ? secondFold.failed : 0).toBe(1);
  });

  it('keeps settled parallel subagent batches grouped as SubagentGroup and single settled subagents standalone across turns', () => {
    const batch: SubagentBlock[] = [
      { ...agent('agent-carbon', 'completed', 't1'), id: 'subagent-carbon', name: 'dsh_microkernel_eval_carbon' },
      { ...agent('agent-opus', 'running', 't1'), id: 'subagent-opus', name: 'dsh_microkernel_eval_opus', error: 'AGY terminal status ERROR' },
      { ...agent('agent-clean', 'running', 't1'), id: 'subagent-clean', name: 'timeline_expand_summary_clean' },
      { ...agent('agent-hooks', 'running', 't1'), id: 'subagent-hooks', name: 'hooks_v2_rich_context' },
      { ...agent('agent-rev', 'running', 't1'), id: 'subagent-rev', name: 'blocked_prompt_f1_reviewer' },
    ];
    const blocks: Block[] = [
      inTurn(text('user'), 't1'),
      inTurn(read('/w/spec.ts'), 't1'),
      inTurn(tool('Edit', 'done'), 't1'),
      ...batch,
      inTurn(text('assistant'), 't1'),
      inTurn(text('user'), 't2'),
      inTurn(text('assistant'), 't2'),
    ];
    const withoutForest = foldHistory(blocks, 't2');
    expect(withoutForest.some((node) => node.kind === 'subagent-group')).toBe(true);

    const forest = buildAgentForest([], [
      { agentId: 'main', name: 'Main' },
      { agentId: 'agent-carbon', parentAgentId: 'main', status: 'completed', toolCallCount: 3 },
      { agentId: 'agent-opus', parentAgentId: 'main', status: 'idle', error: 'AGY terminal status ERROR', toolCallCount: 1 },
      { agentId: 'agent-clean', parentAgentId: 'main', status: 'completed', toolCallCount: 4 },
      { agentId: 'agent-hooks', parentAgentId: 'main', status: 'idle', toolCallCount: 2 },
      { agentId: 'agent-rev', parentAgentId: 'main', status: 'lost', toolCallCount: 1 },
    ]);
    const withForest = foldHistory(blocks, 't2', { forest });
    expect(withForest.map((node) => node.kind)).toEqual(['user', 'history-fold', 'subagent-group', 'assistant', 'user', 'assistant']);
    expect((withForest[1] as HistoryFold)).toMatchObject({ turnId: 't1', steps: 2, agents: 0 });
    expect((withForest[2] as SubagentGroup).members).toHaveLength(5);

    const resumedBlocks: Block[] = [
      inTurn(text('user'), 't1'),
      inTurn(read('/w/old.ts'), 't1'),
      inTurn(tool('Bash', 'done'), 't1'),
      { ...agent('agent-reuse', 'completed', 't1'), id: 'subagent-reuse-1', taskId: 'run-1' },
      inTurn(text('assistant'), 't1'),
      inTurn(text('user'), 't2'),
      { ...agent('agent-reuse', 'running', 't2'), id: 'subagent-reuse-2', taskId: 'run-2' },
    ];
    const resumedForest = buildAgentForest([], [
      { agentId: 'main', name: 'Main' },
      { agentId: 'agent-reuse', parentAgentId: 'main', status: 'running', toolCallCount: 2 },
    ]);
    const resumedNodes = foldHistory(resumedBlocks, 't2', { forest: resumedForest });
    expect(resumedNodes.map((node) => node.kind)).toEqual(['user', 'history-fold', 'subagent', 'assistant', 'user', 'subagent']);
    expect((resumedNodes[1] as HistoryFold).agents).toBe(0);
    expect(resumedNodes[2]).toMatchObject({ kind: 'subagent', id: 'subagent-reuse-1' });
  });

  it('keeps a live subagent active and unfolded when forest transiently reports unstarted idle or unknown', () => {
    const runningCard: SubagentBlock = { ...agent('child-queued', 'running', 't1'), id: 'sub-queued' };
    const unknownCard: SubagentBlock = { ...agent('child-unknown', 'running', 't1'), id: 'sub-unknown' };
    const settledCard: SubagentBlock = { ...agent('child-settled', 'running', 't1'), id: 'sub-settled' };
    const forest = buildAgentForest([], [
      { agentId: 'main', name: 'Main' },
      { agentId: 'child-queued', parentAgentId: 'main', status: 'idle', toolCallCount: 0 },
      { agentId: 'child-unknown', parentAgentId: 'main', status: 'unknown', toolCallCount: 0 },
      { agentId: 'child-settled', parentAgentId: 'main', status: 'idle', toolCallCount: 2 },
    ]);

    expect(effectiveSubagentStatus(runningCard, forest)).toBe('running');
    expect(effectiveSubagentStatus(unknownCard, forest)).toBe('running');
    expect(effectiveSubagentStatus(settledCard, forest)).toBe('idle');
    expect(subagentLive(runningCard, forest)).toBe(true);
    expect(subagentLive(unknownCard, forest)).toBe(true);
    expect(subagentLive(settledCard, forest)).toBe(false);

    const blocks: Block[] = [
      inTurn(text('user'), 't1'),
      inTurn(read('/w/spec.ts'), 't1'),
      runningCard,
      inTurn(text('assistant'), 't1'),
      inTurn(text('user'), 't2'),
    ];
    const nodes = foldHistory(blocks, 't2', { forest });
    expect(nodes.some((node) => node.kind === 'subagent' && node.id === 'sub-queued')).toBe(true);
  });

  it('folds single settled process blocks and completed thinking immediately when foldSingleProcess is enabled', () => {
    const singleThought = [inTurn(text('user'), 't1'), inTurn(thinking(), 't1'), inTurn(text('assistant'), 't1')];
    expect(foldHistory(singleThought, undefined, { foldSingleProcess: true }).map((n) => n.kind)).toEqual([
      'user',
      'history-fold',
      'assistant',
    ]);

    const singleTool = [inTurn(text('user'), 't2'), inTurn(read('/w/a.ts'), 't2'), inTurn(text('assistant'), 't2')];
    expect(foldHistory(singleTool, undefined, { foldSingleProcess: true }).map((n) => n.kind)).toEqual([
      'user',
      'history-fold',
      'assistant',
    ]);

    const liveCompletedThinking = [inTurn(text('user'), 't3'), inTurn(thinking(), 't3')];
    expect(foldHistory(liveCompletedThinking, 't3', { foldSingleProcess: true }).map((n) => n.kind)).toEqual([
      'user',
      'history-fold',
    ]);

    const liveStreamingThinking = [inTurn(text('user'), 't3'), inTurn({ ...thinking(), streaming: true }, 't3')];
    expect(foldHistory(liveStreamingThinking, 't3', { foldSingleProcess: true }).map((n) => n.kind)).toEqual([
      'user',
      'thinking',
    ]);

    const loneSystemNote: Block[] = [
      inTurn(text('user'), 't4'),
      { kind: 'system', id: 'sys-1', turnId: 't4', variant: 'system', text: 'System note', createdAt: undefined },
      inTurn(text('assistant'), 't4'),
    ];
    expect(foldHistory(loneSystemNote, undefined, { foldSingleProcess: true }).map((n) => n.kind)).toEqual([
      'user',
      'system',
      'assistant',
    ]);

    const unifiedSettledFold: Block[] = [
      inTurn(text('user'), 't5'),
      { kind: 'system-reminder', id: 'rem-1', turnId: 't5', variant: 'runtime_snapshot', text: 'Host runtime snapshot rev 284.', createdAt: '2026-01-01T00:00:01.000Z' },
      {
        kind: 'system',
        id: 'task-fail-1',
        turnId: 't5',
        variant: 'task',
        createdAt: '2026-01-01T00:00:02.000Z',
        text: 'Title: Background command failed\nSeverity: error\nExit code: 1',
        taskNotification: { type: 'task.failed', status: 'failed', severity: 'error', exitCode: 1 },
      },
      { kind: 'system', id: 'steer-1', turnId: 't5', variant: 'injection', originVariant: 'model_steering', text: 'Model Steer guidance', createdAt: '2026-01-01T00:00:03.000Z' },
      inTurn(text('assistant'), 't5'),
    ];
    const unifiedOut = foldHistory(unifiedSettledFold, undefined);
    expect(unifiedOut.map((n) => n.kind)).toEqual([
      'user',
      'history-fold',
      'assistant',
    ]);
    expect(unifiedOut[1]?.kind === 'history-fold' ? unifiedOut[1].failed : 0).toBe(1);

    const liveBoilerplate: Block[] = [
      inTurn(text('user'), 't6'),
      { kind: 'system-reminder', id: 'rem-live', turnId: 't6', variant: 'runtime_snapshot', text: 'Host runtime snapshot rev 285.', createdAt: '2026-01-01T00:00:04.000Z' },
      { kind: 'system', id: 'steer-live', turnId: 't6', variant: 'injection', originVariant: 'model_steering', text: 'Model Steer guidance', createdAt: '2026-01-01T00:00:05.000Z' },
    ];
    expect(foldHistory(liveBoilerplate, 't6').map((n) => n.kind)).toEqual([
      'user',
      'history-fold',
    ]);

    const imageCompressionReminder: Block[] = [
      inTurn(text('user'), 't7'),
      { kind: 'system-reminder', id: 'img-cap', turnId: 't7', variant: 'image_compression', text: 'Image compressed', createdAt: '2026-01-01T00:00:06.000Z' },
    ];
    expect(foldHistory(imageCompressionReminder, undefined).map((n) => n.kind)).toEqual([
      'user',
      'system-reminder',
    ]);
  });

  it('keeps warning thread_watch rows unfolded and never converts thread_watch with agentId=main into subagent-ended', () => {
    const infoWatch: Block = {
      kind: 'system',
      id: 'watch-ok',
      turnId: 't1',
      variant: 'thread_watch',
      text: 'Watched thread session_b emitted terminal (completed).',
      createdAt: undefined,
      taskNotification: {
        category: 'thread',
        type: 'thread.terminal',
        sourceKind: 'thread',
        sourceId: 'session_b',
        agentId: 'main',
        title: 'Thread completed (session_b)',
        severity: 'info',
        status: 'completed',
      },
    };
    const warnWatch: Block = {
      kind: 'system',
      id: 'watch-fail',
      turnId: 't2',
      variant: 'thread_watch',
      text: 'Watched thread session_c emitted terminal (failed).',
      createdAt: undefined,
      taskNotification: {
        category: 'thread',
        type: 'thread.terminal',
        sourceKind: 'thread',
        sourceId: 'session_c',
        agentId: 'main',
        title: 'Thread failed (session_c)',
        severity: 'warning',
        status: 'failed',
      },
    };
    const nodes = foldHistory([
      inTurn(text('user'), 't1'),
      inTurn(read('/w/a.ts'), 't1'),
      infoWatch,
      inTurn(text('assistant'), 't1'),
      inTurn(text('user'), 't2'),
      inTurn(read('/w/b.ts'), 't2'),
      warnWatch,
      inTurn(text('assistant'), 't2'),
    ], undefined);
    expect(nodes.some((n) => n.kind === 'subagent-ended')).toBe(false);
    expect(nodes.some((n) => n.kind === 'system' && n.id === 'watch-fail')).toBe(true);
    expect(nodes.some((n) => n.kind === 'system' && n.id === 'watch-ok')).toBe(false);
  });

  it('respects opt-in protectedBlockIds barrier in groupBlocks and foldHistory without altering legacy defaults', () => {
    const r1 = inTurn({ ...read('/w/a.ts'), id: 'r1' }, 't1');
    const r2 = inTurn({ ...read('/w/b.ts'), id: 'r2' }, 't1');
    const r3 = inTurn({ ...read('/w/c.ts'), id: 'r3' }, 't1');
    const r4 = inTurn({ ...read('/w/d.ts'), id: 'r4' }, 't1');
    const blocks: Block[] = [inTurn(text('user'), 't1'), r1, r2, r3, r4, inTurn(text('assistant'), 't1')];

    // Legacy call without protectedBlockIds still groups all 4 reads and folds them.
    const legacyGrouped = groupBlocks(blocks);
    expect(legacyGrouped.map((n) => n.kind)).toEqual(['user', 'tool-group', 'assistant']);
    const legacyFolded = foldHistory(legacyGrouped, undefined, { foldSingleProcess: true });
    expect(legacyFolded.map((n) => n.kind)).toEqual(['user', 'history-fold', 'assistant']);

    // Protecting r2 prevents it from joining tool-group OR history-fold, flushing before and resuming after.
    const protectedBlockIds = new Set(['r2']);
    const grouped = groupBlocks(blocks, { protectedBlockIds });
    expect(grouped.map((n) => (n.kind === 'tool' ? n.id : n.kind))).toEqual([
      'user',
      'r1',
      'r2',
      'r3',
      'r4',
      'assistant',
    ]);
    const folded = foldHistory(grouped, undefined, { foldSingleProcess: true, protectedBlockIds });
    expect(folded.map((n) => (n.kind === 'tool' ? n.id : n.kind))).toEqual([
      'user',
      'history-fold',
      'r2',
      'history-fold',
      'assistant',
    ]);
  });

  it('folds truncated <system-reminder>, system injection, hook_result, and unanchored boilerplate even in live turns or keepOpen', () => {
    const truncated = splitSystemReminders('<system-reminder>\nHost runtime snapshot rev 1 with truncated tail', true);
    expect(truncated).toEqual({
      text: '',
      reminders: ['Host runtime snapshot rev 1 with truncated tail'],
    });

    const unanchoredInjection: SystemBlock = {
      kind: 'system',
      id: 'sys-inj-unanchored',
      text: 'Host runtime snapshot',
      createdAt: undefined,
      turnId: undefined,
      variant: 'injection',
    };
    const liveHookResult: SystemBlock = {
      kind: 'system',
      id: 'sys-hook-live',
      text: 'SessionStart hook output',
      createdAt: undefined,
      turnId: 't-live',
      variant: 'hook_result',
    };
    const folded = foldHistory(
      [text('user'), unanchoredInjection, inTurn(text('user'), 't-live'), liveHookResult],
      't-live',
      { keepOpen: new Set(['sys-inj-unanchored', 'sys-hook-live']) },
    );
    expect(folded.map((n) => n.kind)).toEqual(['user', 'history-fold', 'user', 'history-fold']);
  });

  it('coalesces adjacent HistoryFolds across silent turns and treats delivery.origin=injection as injection', () => {
    expect(originFromRecord({ delivery: { origin: 'injection' } })).toEqual({ kind: 'injection' });
    expect(originFromRecord({ delivery: { kind: 'injection' } })).toEqual({ kind: 'injection' });
    const silentTurns: Block[] = [
      inTurn(text('user'), 't1'),
      inTurn(read('/w/a.ts'), 't1'),
      inTurn(shell(), 't1'),
      inTurn(read('/w/b.ts'), 't2'),
      inTurn(shell(), 't2'),
      inTurn(text('assistant'), 't2'),
    ];
    const folded = foldHistory(silentTurns, 't9');
    expect(folded.map((n) => n.kind)).toEqual(['user', 'history-fold', 'assistant']);
    const fold = folded[1] as HistoryFold;
    expect(fold.steps).toBe(4);
    expect(fold.members).toHaveLength(4);
    expect(fold.turnIds).toEqual(['t1', 't2']);
    expect(latestTurnId([fold])).toBe('t2');
  });

  it('keeps outbound ThreadSend and all SendMessage speech rows standalone by default (never folding SendMessage)', () => {
    const peerSend = inTurn(tool('ThreadSend', 'done', {
      id: 'ts-peer',
      args: { thread: { session_id: 'sess-mac' }, content: 'check entitlements' },
    }), 't1');
    const roomSend = inTurn(tool('ThreadSend', 'done', {
      id: 'ts-room',
      args: { room: 'release-070', content: '@ops smoke green' },
    }), 't1');
    const callToolSend = inTurn(tool('CallTool', 'done', {
      id: 'ts-calltool',
      args: { name: 'ThreadSend', arguments: { room: 'release-070', content: 'ping' } },
    }), 't1');
    const settledSendMsg = projectSendMessage(inTurn(tool('SendMessage', 'done', {
      id: 'raw-sm-ok',
      durationMs: 250,
      args: { text: 'Synced to Feishu' },
      output: JSON.stringify({ message_id: 'msg-ok', delivered_to: ['feishu'] }),
    }), 't1'))!;
    const failedSendMsg = projectSendMessage(inTurn(tool('SendMessage', 'error', {
      id: 'raw-sm-fail',
      args: { text: 'Retry webhook' },
      output: JSON.stringify({ message_id: 'msg-fail', delivered_to: [], delivery: 'undeliverable', error: 'Webhook timeout' }),
    }), 't1'))!;
    const handoffSendMsg = projectSendMessage(inTurn(tool('SendMessage', 'done', {
      id: 'raw-sm-handoff',
      args: { to: '@豆豆', text: 'Draft changelog' },
      output: JSON.stringify({
        message_id: 'msg-handoff',
        delivered_to: ['dou-dou'],
        handoff: { target_persona_id: 'dou-dou', target_session_id: 'sess-dou', target_name: '豆豆', message_id: 'h1' },
      }),
    }), 't1'))!;

    expect(isReadStep(peerSend)).toBe(false);
    expect(isReadStep(callToolSend)).toBe(false);

    const turnBlocks: Block[] = [
      inTurn(text('user'), 't1'),
      inTurn(read('/w/a.ts'), 't1'),
      inTurn(read('/w/b.ts'), 't1'),
      inTurn(read('/w/c.ts'), 't1'),
      peerSend,
      inTurn(read('/w/d.ts'), 't1'),
      inTurn(shell(), 't1'),
      roomSend,
      settledSendMsg,
      failedSendMsg,
      handoffSendMsg,
      inTurn(text('assistant'), 't1'),
    ];
    const grouped = groupBlocks(turnBlocks);
    const folded = foldHistory(grouped, 't2', { foldSingleProcess: true });
    expect(folded.map((n) => (n.kind === 'tool' || n.kind === 'message' ? `${n.kind}:${n.id}` : n.kind))).toEqual([
      'user',
      'history-fold',
      'tool:ts-peer',
      'history-fold',
      'tool:ts-room',
      `message:${settledSendMsg.id}`,
      `message:${failedSendMsg.id}`,
      `message:${handoffSendMsg.id}`,
      'assistant',
    ]);
  });

  it('folds settled cross-thread comms, room messages, and mid-turn assistant prose when enabled while keeping final replies, streaming/stopped prose, running ThreadSend, and SendMessage exposed', () => {
    const midProse = { kind: 'assistant' as const, id: 'asst-mid', text: 'Checking files first.', streaming: false, createdAt: '2026-01-01T00:00:01Z', turnId: 't1' };
    const finalProse = { kind: 'assistant' as const, id: 'asst-final', text: 'All done.', streaming: false, createdAt: '2026-01-01T00:00:10Z', turnId: 't1' };
    const peerOut = inTurn(tool('ThreadSend', 'done', { id: 'ts-peer', args: { thread: { session_id: 'sess-peer' }, content: 'ping' } }), 't1');
    const peerRunning = inTurn(tool('ThreadSend', 'running', { id: 'ts-peer-run', args: { thread: { session_id: 'sess-peer' }, content: 'live' } }), 't2');
    const roomOut = inTurn(tool('ThreadSend', 'done', { id: 'ts-room', args: { room: 'release-070', content: 'hi room' } }), 't1');
    const peerIn: Block = {
      kind: 'user',
      id: 'u-peer',
      text: 'Peer reply',
      createdAt: '2026-01-01T00:00:05Z',
      turnId: 't1',
      peerThread: { sessionId: 'sess-peer', messageId: 'mp-1' },
    };
    const roomIn: Block = {
      kind: 'user',
      id: 'u-room',
      text: 'Room reply',
      createdAt: '2026-01-01T00:00:06Z',
      turnId: 't1',
      roomMessage: { roomId: 'release-070', messageId: 'rm-1', targeted: true },
    };
    const sendMsg = projectSendMessage(inTurn(tool('SendMessage', 'done', {
      id: 'sm-1',
      args: { text: 'Direct speech' },
      output: JSON.stringify({ message_id: 'm1', delivered_to: ['user'] }),
    }), 't1'))!;
    const streamingProse = { kind: 'assistant' as const, id: 'asst-stream', text: 'Streaming...', streaming: true, createdAt: '2026-01-01T00:00:12Z', turnId: 't2' };
    const stoppedProse = { kind: 'assistant' as const, id: 'asst-stop', text: 'Stopped.', streaming: false, stopped: true, createdAt: '2026-01-01T00:00:11Z', turnId: 't1' };

    const blocks: Block[] = [
      inTurn(text('user'), 't1'),
      midProse,
      inTurn(read('/w/a.ts'), 't1'),
      peerOut,
      peerIn,
      roomOut,
      roomIn,
      sendMsg,
      stoppedProse,
      finalProse,
      streamingProse,
      peerRunning,
    ];

    const folded = foldHistory(blocks, 't2', {
      timelineCrossThread: 'fold',
      timelineRoomMessage: 'fold',
      timelineMidTurnProse: 'fold',
    });

    expect(folded.map((n) => (n.kind === 'assistant' || n.kind === 'message' || n.kind === 'tool' ? `${n.kind}:${n.id}` : n.kind))).toEqual([
      'user',
      'history-fold',
      `message:${sendMsg.id}`,
      'assistant:asst-stop',
      'assistant:asst-final',
      'assistant:asst-stream',
      'tool:ts-peer-run',
    ]);
    const fold = folded[1] as HistoryFold;
    expect(fold.members.map((m) => m.id)).toEqual(['asst-mid', expect.any(String), 'ts-peer', 'u-peer', 'ts-room', 'u-room']);
  });

  it('treats outbound AgentNotify (direct and CallTool-wrapped) as standalone peer comms governed by timelineCrossThread', () => {
    const directNotify = inTurn(tool('AgentNotify', 'done', { id: 'an-direct', args: { message: 'Found blocker' } }), 't1');
    const wrappedNotify = inTurn(tool('CallTool', 'done', {
      id: 'an-wrapped',
      args: { name: 'AgentNotify', arguments: { message: 'Wrapped notice' } },
    }), 't1');
    const turnBlocks: Block[] = [
      inTurn(text('user'), 't1'),
      inTurn(read('/w/a.ts'), 't1'),
      directNotify,
      wrappedNotify,
      inTurn(text('assistant'), 't1'),
    ];
    const exposed = foldHistory(groupBlocks(turnBlocks), 't2', { foldSingleProcess: true, timelineCrossThread: 'bubble' });
    expect(exposed.map((n) => (n.kind === 'tool' ? `tool:${n.id}` : n.kind))).toEqual([
      'user',
      'history-fold',
      'tool:an-direct',
      'tool:an-wrapped',
      'assistant',
    ]);

    const folded = foldHistory(groupBlocks(turnBlocks), 't2', { foldSingleProcess: true, timelineCrossThread: 'fold' });
    expect(folded.map((n) => n.kind)).toEqual(['user', 'history-fold', 'assistant']);
  });

  it('keeps armed round steps unfolded via keepOpenTurnId while folding boilerplate and prior turns', () => {
    const boilerplate: SystemBlock = {
      kind: 'system',
      id: 'sys-steer-cue',
      turnId: 't2',
      variant: 'injection',
      originVariant: 'model_steering',
      text: 'Internal cue',
      createdAt: undefined,
    };
    const blocks: Block[] = [
      inTurn(text('user'), 't1'),
      inTurn(read('/w/a.ts'), 't1'),
      inTurn(tool('Edit', 'done'), 't1'),
      inTurn(text('assistant'), 't1'),
      inTurn(text('user'), 't2'),
      boilerplate,
      inTurn(thinking(), 't2'),
      inTurn(read('/w/b.ts'), 't2'),
      inTurn(tool('Edit', 'done'), 't2'),
      inTurn(shell(), 't2'),
      inTurn(text('assistant'), 't2'),
    ];
    // Armed round t2 stays unfolded (both while running and after settling),
    // while prior turn t1 folds and t2 boilerplate still folds immediately.
    const armed = foldHistory(blocks, undefined, { keepOpenTurnId: 't2' });
    expect(armed.map((n) => n.kind)).toEqual([
      'user',
      'history-fold',
      'assistant',
      'user',
      'history-fold',
      'thinking',
      'tool',
      'tool',
      'shell',
      'assistant',
    ]);
    expect((armed[4] as HistoryFold).members).toEqual([boilerplate]);

    // Cold open (no keepOpenTurnId) folds both t1 and t2 calmly.
    const cold = foldHistory(blocks, undefined);
    expect(cold.map((n) => n.kind)).toEqual(['user', 'history-fold', 'assistant', 'user', 'history-fold', 'assistant']);
  });

  it('exempts business milestones (approvals, subagents, commitment tools) from HistoryFold while folding read-only queries', () => {
    const resolvedApproval: Block = {
      kind: 'approval',
      id: 'approval-1',
      request: {
        approval_id: 'a1',
        session_id: 'session_test',
        tool_call_id: 'tc-a1',
        turn_id: 1,
        tool_name: 'Bash',
        action: 'Bash',
        tool_input_display: { kind: 'command', command: 'pnpm test' },
        created_at: '2026-01-01T00:00:00Z',
        expires_at: '2026-01-01T00:05:00Z',
      },
      resolution: { decision: 'approved', resolvedAt: '2026-01-01T00:00:02Z' },
    };
    const cronCreate = inTurn(tool('Cron', 'done', { id: 'cron-create', args: { action: 'create', cron: '0 9 * * *' } }), 't1');
    const cronDelete = inTurn(tool('Cron', 'done', { id: 'cron-delete', args: { action: 'delete', id: 'j1' } }), 't1');
    const cronList = inTurn(tool('Cron', 'done', { id: 'cron-list', args: { action: 'list' } }), 't1');
    const goalCreate = inTurn(tool('Goal', 'done', { id: 'goal-create', args: { action: 'create', objective: 'Ship' } }), 't1');
    const goalUpdate = inTurn(tool('Goal', 'done', { id: 'goal-update', args: { action: 'update', status: 'paused' } }), 't1');
    const goalBudget = inTurn(tool('Goal', 'done', { id: 'goal-budget', args: { action: 'set_budget', maxTurns: 5 } }), 't1');
    const goalGet = inTurn(tool('Goal', 'done', { id: 'goal-get', args: { action: 'get' } }), 't1');
    const boardWrite = inTurn(tool('BoardWrite', 'done', { id: 'board-w' }), 't1');
    const enterPlan = inTurn(tool('EnterPlanMode', 'done', { id: 'plan-in' }), 't1');
    const exitPlan = inTurn(tool('ExitPlanMode', 'done', { id: 'plan-out' }), 't1');
    const threadCreate = inTurn(tool('ThreadCreate', 'done', { id: 'thread-new' }), 't1');
    const memWrite = inTurn(tool('MemoryWrite', 'done', { id: 'mem-w' }), 't1');
    const memRead = inTurn(tool('MemoryRead', 'done', { id: 'mem-r' }), 't1');
    const agentList = inTurn(tool('AgentList', 'done', { id: 'ag-list' }), 't1');
    const taskList = inTurn(tool('TaskList', 'done', { id: 'tk-list' }), 't1');

    const blocks: Block[] = [
      inTurn(text('user'), 't1'),
      cronList,
      goalGet,
      memRead,
      agentList,
      taskList,
      resolvedApproval,
      memWrite,
      cronCreate,
      cronDelete,
      goalCreate,
      goalUpdate,
      goalBudget,
      boardWrite,
      enterPlan,
      exitPlan,
      threadCreate,
      inTurn(read('/w/a.ts'), 't1'),
      inTurn(tool('Edit', 'done'), 't1'),
      inTurn(text('assistant'), 't1'),
    ];
    const nodes = foldHistory(blocks, undefined);
    expect(nodes.map((n) => (n.kind === 'tool' ? n.id : n.kind))).toEqual([
      'user',
      'history-fold',
      'approval',
      'mem-w',
      'cron-create',
      'cron-delete',
      'goal-create',
      'goal-update',
      'goal-budget',
      'board-w',
      'plan-in',
      'plan-out',
      'thread-new',
      'history-fold',
      'assistant',
    ]);
    expect((nodes[1] as HistoryFold).members.map((m) => m.id)).toEqual([
      'cron-list',
      'goal-get',
      'mem-r',
      'ag-list',
      'tk-list',
    ]);
  });

  it('folds superseded pre-steer work with reason="steer" even inside an open round while keeping post-steer work open', () => {
    const blocks: Block[] = [
      inTurn(text('user'), 't1'),
      inTurn(read('/w/a.ts'), 't1'),
      inTurn(tool('Edit', 'done', { id: 'edit-before' }), 't1'),
      inTurn(tool('Bash', 'done', { id: 'bash-before' }), 't1'),
      { ...inTurn(text('user'), 't1'), id: 'user-steer', text: 'Switch to approach B' },
      inTurn(read('/w/b.ts'), 't1'),
      inTurn(tool('Edit', 'done', { id: 'edit-after' }), 't1'),
    ];
    const nodes = foldHistory(blocks, 't1', { keepOpenTurnId: 't1' });
    expect(nodes.map((n) => (n.kind === 'history-fold' ? `fold:${n.reason ?? 'plain'}` : n.kind))).toEqual([
      'user',
      'fold:steer',
      'user',
      'tool',
      'tool',
    ]);
    const steerFold = nodes[1] as HistoryFold;
    expect(steerFold.reason).toBe('steer');
    expect(steerFold.steps).toBe(3);
    expect(steerFold.members.map((m) => m.id)).toEqual([blocks[1]!.id, 'edit-before', 'bash-before']);
    // Waiting / queued steer does NOT fold pre-steer steps yet.
    const waitingBlocks: Block[] = [
      inTurn(text('user'), 't1'),
      inTurn(read('/w/a.ts'), 't1'),
      inTurn(tool('Edit', 'done', { id: 'edit-wait' }), 't1'),
      { ...(inTurn(text('user'), 't1') as UserBlock), id: 'user-waiting', text: 'Hold on', steerStatus: 'waiting' },
    ];
    const waitingNodes = foldHistory(waitingBlocks, 't1', { keepOpenTurnId: 't1' });
    expect(waitingNodes.some((n) => n.kind === 'history-fold')).toBe(false);

    // Delivered steer whose turn later aborted/failed (inHistory/delivered: true) preserves reason="steer".
    const abortedAfterSteerBlocks: Block[] = [
      inTurn(text('user'), 't1'),
      inTurn(tool('Edit', 'done', { id: 'edit-pre-abort' }), 't1'),
      {
        ...(inTurn(text('user'), 't1') as UserBlock),
        id: 'user-steer-aborted',
        text: 'Stop and switch',
        promptOutcome: { status: 'aborted', delivered: true },
      },
      inTurn(tool('Edit', 'done', { id: 'edit-post-abort' }), 't1'),
    ];
    const abortedNodes = foldHistory(abortedAfterSteerBlocks, undefined);
    expect(abortedNodes[1]?.kind).toBe('history-fold');
    expect((abortedNodes[1] as HistoryFold).reason).toBe('steer');

    // Undelivered failed prompt (delivered: false) does NOT trigger a steer fold.
    const undeliveredBlocks: Block[] = [
      inTurn(text('user'), 't1'),
      inTurn(tool('Edit', 'done', { id: 'edit-only' }), 't1'),
      {
        ...(inTurn(text('user'), 't1') as UserBlock),
        id: 'user-undelivered',
        text: 'Never reached model',
        promptOutcome: { status: 'failed', delivered: false },
      },
    ];
    const undeliveredNodes = foldHistory(undeliveredBlocks, undefined);
    expect(undeliveredNodes.some((n) => n.kind === 'history-fold' && n.reason === 'steer')).toBe(false);
  });
});
