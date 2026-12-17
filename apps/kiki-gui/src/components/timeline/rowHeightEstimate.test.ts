import { describe, expect, it } from 'vitest';

import type {
  ActivitySummary,
  ApprovalBlock,
  AssistantBlock,
  MediaRun,
  MessageBlock,
  NoticeBlock,
  QuestionBlock,
  ShellBlock,
  SkillBlock,
  SubagentBlock,
  SubagentEnding,
  SubagentEventBlock,
  SubagentGroup,
  SystemBlock,
  SystemReminderBlock,
  ThinkingBlock,
  ToolBlock,
  ToolGroup,
  UserBlock,
} from '@kiki/session-core/session';

import {
  effectiveTranscriptColumnWidth,
  estimateTranscriptRowHeight,
  MAX_PROSE_ROW_HEIGHT,
  MIN_PROSE_ROW_HEIGHT,
  MIN_USER_ROW_HEIGHT,
} from './rowHeightEstimate';
import type { HistoryFoldMemberNode, RenderHistoryFold, TurnGapNode } from './useTimelineRows';

function makeTool(id = 'tool-1'): ToolBlock {
  return {
    kind: 'tool',
    id,
    toolCallId: `call-${id}`,
    name: 'Read',
    argsText: '{}',
    args: {},
    display: undefined,
    description: undefined,
    status: 'done',
    output: 'ok',
    isError: undefined,
    durationMs: undefined,
    progressText: undefined,
  };
}

function makeSubagent(id: string): SubagentBlock {
  return {
    kind: 'subagent',
    id: `sub-${id}`,
    parentAgentId: 'main',
    parentToolCallId: `call-${id}`,
    parentTurnId: 't1',
    subagentId: id,
    name: id,
    description: 'task',
    model: undefined,
    thinkingEffort: undefined,
    status: 'completed',
    summary: undefined,
    error: undefined,
    endedAt: undefined,
    toolCallCount: 1,
    transcript: [],
  };
}

describe('effectiveTranscriptColumnWidth', () => {
  it('clamps viewport width minus horizontal padding to [280, 640] and defaults safely', () => {
    expect(effectiveTranscriptColumnWidth(undefined)).toBe(640);
    expect(effectiveTranscriptColumnWidth(0)).toBe(640);
    expect(effectiveTranscriptColumnWidth(Number.NaN)).toBe(640);
    expect(effectiveTranscriptColumnWidth(320)).toBe(280);
    expect(effectiveTranscriptColumnWidth(448)).toBe(400);
    expect(effectiveTranscriptColumnWidth(1200)).toBe(640);
  });
});

describe('estimateTranscriptRowHeight', () => {
  it('returns compact 28px for undefined TopEdge row 0', () => {
    expect(estimateTranscriptRowHeight(undefined, 900)).toBe(28);
  });

  it('buckets compact 1-line process, fold, and system rows into 32-44px', () => {
    const tool = makeTool();
    const toolGroup: ToolGroup = {
      kind: 'tool-group',
      id: 'tg-1',
      members: [tool],
      tools: [tool],
      shells: [],
      thinking: [],
      count: 1,
      startedAt: undefined,
      durationMs: undefined,
    };
    const shell: ShellBlock = {
      kind: 'shell',
      id: 'sh-1',
      commandId: 'cmd-1',
      command: 'ls',
      output: '',
      done: true,
      isError: false,
    };
    const thinking: ThinkingBlock = {
      kind: 'thinking',
      id: 'th-1',
      text: 'pondering',
      streaming: false,
      createdAt: undefined,
    };
    const fold: RenderHistoryFold = {
      kind: 'history-fold',
      id: 'fold-1',
      turnId: 't1',
      members: [tool, thinking],
      steps: 1,
      thoughts: 1,
      agents: 0,
      agentsDone: 0,
      notes: 0,
      failed: 0,
      durationMs: undefined,
    };
    const foldMember: HistoryFoldMemberNode = {
      kind: 'history-fold-member',
      id: tool.id,
      foldId: fold.id,
      turnId: 't1',
      member: tool,
      memberIndex: 0,
      totalMembers: 2,
    };
    const subagentEvent: SubagentEventBlock = {
      kind: 'subagent-event',
      id: 'se-1',
      subagentId: 'a1',
      parentAgentId: 'main',
      event: 'sent',
      status: 'running',
      name: 'a1',
      at: undefined,
    };
    const system: SystemBlock = {
      kind: 'system',
      id: 'sys-1',
      variant: 'system',
      text: 'system',
      createdAt: undefined,
    };
    const subagentEnded: SubagentEnding = {
      kind: 'subagent-ended',
      id: 'end-1',
      turnId: 't1',
      agentId: 'a1',
      taskId: 'task-1',
      outcome: 'completed',
      note: system,
      dispatchOnPage: false,
    };
    const notice: NoticeBlock = { kind: 'notice', id: 'n-1', tone: 'neutral', text: 'Compacted' };
    const systemReminder: SystemReminderBlock = {
      kind: 'system-reminder',
      id: 'sr-1',
      text: 'reminder',
      createdAt: undefined,
    };
    const skill: SkillBlock = {
      kind: 'skill',
      id: 'sk-1',
      source: 'skill',
      name: 'web-craft',
      args: undefined,
      text: 'loaded',
      createdAt: undefined,
    };
    const turnGap: TurnGapNode = { kind: 'turn-gap', id: 'gap-1', turnId: 't1', gap: { at: 'turn', reason: 'partial' } };
    const activitySummary: ActivitySummary = {
      kind: 'activity-summary',
      id: 'act-1',
      turnId: 't1',
      running: false,
      failed: 0,
      durationMs: undefined,
      agentsDone: 0,
      counts: { tools: 1, reads: 1, commands: 0, thinking: 0, subagents: 0, memories: 0 },
      members: [tool],
    };

    for (const node of [
      tool,
      toolGroup,
      shell,
      thinking,
      fold,
      foldMember,
      subagentEvent,
      subagentEnded,
      notice,
      system,
      systemReminder,
      skill,
      turnGap,
      activitySummary,
    ]) {
      const h = estimateTranscriptRowHeight(node, 900);
      expect(h, `height for ${node.kind}`).toBeGreaterThanOrEqual(28);
      expect(h, `height for ${node.kind}`).toBeLessThanOrEqual(44);
    }
  });

  it('distinguishes unresolved vs resolved vs inTray approval and question rows', () => {
    const unresolvedApproval: ApprovalBlock = {
      kind: 'approval',
      id: 'app-1',
      request: {
        approval_id: 'a1',
        session_id: 's1',
        tool_call_id: 'tc-1',
        tool_name: 'Bash',
        action: 'run',
        tool_input_display: 'rm -rf',
        created_at: '2026-01-01T00:00:00Z',
        expires_at: '2026-01-01T00:05:00Z',
      },
      resolution: undefined,
    };
    const resolvedApproval: ApprovalBlock = {
      ...unresolvedApproval,
      id: 'app-2',
      resolution: { decision: 'approved', resolvedAt: '2026-01-01T00:00:10Z' },
    };
    const unresolvedQuestion: QuestionBlock = {
      kind: 'question',
      id: 'q-1',
      request: {
        question_id: 'q1',
        session_id: 's1',
        created_at: '2026-01-01T00:00:00Z',
        questions: [{
          id: 'item-1',
          question: 'Pick one?',
          options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
        }],
      },
      outcome: undefined,
    };
    const resolvedQuestion: QuestionBlock = {
      ...unresolvedQuestion,
      id: 'q-2',
      outcome: { kind: 'answered', at: '2026-01-01T00:00:10Z' },
    };

    expect(estimateTranscriptRowHeight(unresolvedApproval, 900)).toBeGreaterThanOrEqual(136);
    expect(estimateTranscriptRowHeight(unresolvedApproval, 900)).toBeLessThanOrEqual(180);
    expect(estimateTranscriptRowHeight(unresolvedApproval, 900, { inTray: true })).toBe(36);
    expect(estimateTranscriptRowHeight(resolvedApproval, 900)).toBe(36);

    expect(estimateTranscriptRowHeight(unresolvedQuestion, 900)).toBeGreaterThanOrEqual(136);
    expect(estimateTranscriptRowHeight(unresolvedQuestion, 900)).toBeLessThanOrEqual(180);
    expect(estimateTranscriptRowHeight(unresolvedQuestion, 900, { inTray: true })).toBe(36);
    expect(estimateTranscriptRowHeight(resolvedQuestion, 900)).toBe(36);
  });

  it('estimates subagent, subagent-group (capped at 6 members), and media-run accurately', () => {
    expect(estimateTranscriptRowHeight(makeSubagent('a1'), 900)).toBe(64);

    const group3: SubagentGroup = {
      kind: 'subagent-group',
      id: 'sg-3',
      turnId: 't1',
      members: [makeSubagent('a1'), makeSubagent('a2'), makeSubagent('a3')],
    };
    const group9: SubagentGroup = {
      kind: 'subagent-group',
      id: 'sg-9',
      turnId: 't1',
      members: Array.from({ length: 9 }, (_, i) => makeSubagent(`a${i}`)),
    };
    expect(estimateTranscriptRowHeight(group3, 900)).toBe(40 + 3 * 34);
    expect(estimateTranscriptRowHeight(group9, 900)).toBe(40 + 6 * 34);

    const mediaLatest: MediaRun = {
      kind: 'media-run',
      id: 'mr-1',
      turnId: 't1',
      members: [makeTool('img-1')],
      latest: true,
    };
    const mediaHistory: MediaRun = { ...mediaLatest, id: 'mr-2', latest: false };
    expect(estimateTranscriptRowHeight(mediaLatest, 900)).toBe(240);
    expect(estimateTranscriptRowHeight(mediaHistory, 900)).toBe(108);
  });

  it('scales prose rows by text length, code fences, tables, attachments, and column width', () => {
    const shortAssistant: AssistantBlock = {
      kind: 'assistant',
      id: 'a-short',
      text: 'Done.',
      streaming: false,
      createdAt: undefined,
    };
    const longParagraph = 'A'.repeat(420);
    const mediumAssistant: AssistantBlock = {
      kind: 'assistant',
      id: 'a-med',
      text: `${longParagraph}\n\n${longParagraph}`,
      streaming: false,
      createdAt: undefined,
    };
    const codeAssistant: AssistantBlock = {
      kind: 'assistant',
      id: 'a-code',
      text: [
        'Here is the fix:',
        '```ts',
        ...Array.from({ length: 14 }, (_, i) => `const line${i} = ${i};`),
        '```',
        '',
        '| Col A | Col B |',
        '| --- | --- |',
        '| 1 | 2 |',
        '| 3 | 4 |',
      ].join('\n'),
      streaming: false,
      createdAt: undefined,
    };
    const hugeAssistant: AssistantBlock = {
      kind: 'assistant',
      id: 'a-huge',
      text: Array.from({ length: 300 }, (_, i) => `Paragraph line ${i} with plenty of prose content.`).join('\n'),
      streaming: false,
      createdAt: undefined,
    };
    const userShort: UserBlock = { kind: 'user', id: 'u-short', text: 'Hi', createdAt: '2026-01-01T00:00:00.000Z' };
    const userWithMedia: UserBlock = {
      kind: 'user',
      id: 'u-media',
      text: 'See attached',
      createdAt: '2026-01-01T00:00:00.000Z',
      media: [{ kind: 'image', url: 'https://example.test/a.png' }],
    };
    const messageBlock: MessageBlock = {
      kind: 'message',
      id: 'msg-1',
      toolCallId: 'tc-1',
      messageId: 'm-1',
      origin: 'send_message',
      status: 'sent',
      deliveredTo: ['main'],
      text: longParagraph,
      attachments: [],
    };

    const shortH = estimateTranscriptRowHeight(shortAssistant, 900);
    const medWideH = estimateTranscriptRowHeight(mediumAssistant, 900);
    const medNarrowH = estimateTranscriptRowHeight(mediumAssistant, 360);
    const codeH = estimateTranscriptRowHeight(codeAssistant, 900);
    const hugeH = estimateTranscriptRowHeight(hugeAssistant, 900);

    expect(shortH).toBe(MIN_PROSE_ROW_HEIGHT);
    expect(medWideH).toBeGreaterThan(shortH * 3);
    expect(medNarrowH).toBeGreaterThan(medWideH);
    expect(codeH).toBeGreaterThan(360);
    expect(hugeH).toBe(MAX_PROSE_ROW_HEIGHT);

    expect(estimateTranscriptRowHeight(userShort, 900)).toBe(MIN_USER_ROW_HEIGHT);
    expect(estimateTranscriptRowHeight(userWithMedia, 900)).toBeGreaterThan(200);
    expect(estimateTranscriptRowHeight(messageBlock, 360)).toBeGreaterThan(
      estimateTranscriptRowHeight(messageBlock, 900),
    );
  });

  it('caps long (>40 line) code fences at KikiCodeBlock collapsed preview height', () => {
    const longCodeAssistant: AssistantBlock = {
      kind: 'assistant',
      id: 'a-long-code',
      text: [
        '```ts',
        ...Array.from({ length: 48 }, (_, i) => `const line_${i} = ${i};`),
        '```',
      ].join('\n'),
      streaming: false,
      createdAt: undefined,
    };
    const h = estimateTranscriptRowHeight(longCodeAssistant, 900);
    // 48 lines collapse behind "View more" (12 preview lines + header + footer ≈ 320px),
    // not 48 * 20 + 48 = 1008px.
    expect(h).toBeGreaterThanOrEqual(280);
    expect(h).toBeLessThanOrEqual(380);
  });
});
