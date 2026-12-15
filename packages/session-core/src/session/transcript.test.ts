import { describe, expect, it, vi } from 'vitest';

import { AgentTranscript, placeTranscriptItems, type AgentTranscriptSnapshot, type ContentRef, type TranscriptFrame, type TranscriptItem, type TranscriptOperation, type TranscriptPrompt, type TranscriptTurn } from '@kiki/transcript';
import type { Message, SessionSnapshotResponse, SnapshotSubagent } from '@kiki/protocol';

import {
  CHILD_AGENT_ID,
  FIXED_AT,
  FIXED_AT_1,
  FIXED_AT_2,
  PROMPT_ID,
  TOOL_CALL_ID,
  USER_MESSAGE_ID,
  capabilityMatrixSnapshot,
  childRetryWireRecords,
  childFailureWireRecords,
  childCancellationWireRecords,
  replayAgentWire,
  emptySnapshot,
  spawnChildOps,
  userTurnSnapshot,
} from './__fixtures__/canonicalTranscript';
import {
  TEST_SESSION as session,
  compactSnapshotSubagent,
  makeStep,
  makeTurn,
  subagentTask,
  taskRefItem,
  textFrame,
  toolFrame,
} from './__fixtures__/sessionTestBuilders';

import type { AgentTranscriptResponse } from '../transport';
import { translate } from '../i18n';
import { selectionCarryoverPresentation } from '../composer/selectionQuote';
import { parseSelectionCarryovers } from '../composer/timelineAnnotations';
import { patchTranscriptContent } from './transcript/content';
import { interactionToBlock } from './transcript/project';
import { isSteerDeliveredBeforeCutTail } from './transcript/steer';
import { setSessionRecord } from './transcript/selectors';
import { resolveItemCopies, resolveTurnCopies } from './transcript/window';

import { buildAgentForest } from './agentTree';
import { foldHistory, groupBlocks, readSubagentEndings } from './grouping';
import { mergeSessionQueueRows, resolveModelSwitchQueueIndex } from './modelSwitchQueue';

import {
  agentTranscriptPageFromResponse,
  appendLocalUserMessage,
  agentTranscriptToBlocks,
  applyTranscriptShell,
  assistantMessageIdFromBlock,
  assistantMessageIdFromBlockId,
  buildFloorEntries,
  classifyTranscriptText,
  createViewState,
  EARLIER_PROMPT_OUTCOMES_ID,
  filterBlocksToDirectChildren,
  floorPreview,
  isOrdinaryQueueItem,
  latestFinalAssistantBlockId,
  latestRegeneratableAssistantTarget,
  settledFinalAssistantBlockIds,
  liveSourcesFromAgentSnapshots,
  overlayLiveSourcesWithSnapshotSubagents,
  overlaySnapshotSubagentFields,
  projectAgentTranscriptView,
  projectMessageContent,
  projectMessageView,
  reminderCategory,
  queuedPromptPreviews,
  resolveActiveFloorId,
  rosterFromSnapshotSubagents,
  sessionAgentForest,
  sessionAgentForestFromAgentSnapshots,
  SessionAgentForestQuery,
  splitSystemReminders,
  turnExecutionFromItem,
  turnReplyGap,
  type AssistantBlock,
  type Block,
  type MessageBlock,
  type SessionViewState,
  type SubagentBlock,
  type ToolBlock,
  type TurnTailInfo,
  type UserBlock,
} from './transcript';

const ts = (seconds: number) => `2026-01-01T00:00:${String(seconds).padStart(2, '0')}.000Z`;
const projectMain = (snap: AgentTranscriptSnapshot, state = createViewState('session_test')) =>
  projectAgentTranscriptView(state, 'main', snap);

function unknownChildBlock(agentId = CHILD_AGENT_ID): SubagentBlock {
  return {
    kind: 'subagent',
    id: `subagent-${agentId}`,
    subagentId: agentId,
    parentAgentId: 'main',
    parentToolCallId: undefined,
    name: agentId,
    description: undefined,
    model: undefined,
    thinkingEffort: undefined,
    status: 'unknown',
    summary: undefined,
    error: undefined,
    endedAt: undefined,
    toolCallCount: 0,
    transcript: [],
  };
}

describe('classifyTranscriptText', () => {
  it('keeps external and unknown inputs visible without labeling them human or parsing claimed system text', () => {
    const text = '<system-reminder>Literal input</system-reminder>';
    for (const kind of ['external_thread', 'unknown']) expect(classifyTranscriptText({ text, role: 'user', origin: { kind } })).toMatchObject({ lane: 'peer', text, reminders: [] });
    const created = { kind: 'system_trigger', name: 'thread_create' };
    expect(classifyTranscriptText({ text, role: 'user', origin: created })).toMatchObject({ lane: 'peer', origin: created, text, reminders: [] });
    expect(classifyTranscriptText({ text: 'Future trigger', role: 'user', origin: { kind: 'system_trigger', name: 'future_trigger' } }).lane).toBe('system');
    const mixed = { kind: 'merged', origins: [{ kind: 'user' }, { kind: 'agent_message', senderAgentId: 'example-child' }] };
    expect(classifyTranscriptText({ text, role: 'user', origin: mixed })).toMatchObject({ lane: 'peer', origin: mixed, text });
    expect(classifyTranscriptText({ text: 'Notifications', origin: { kind: 'merged', origins: [{ kind: 'task' }, { kind: 'cron_job' }] } }).lane).toBe('system');
    expect(classifyTranscriptText({ text: 'Human inputs', origin: { kind: 'merged', origins: [{ kind: 'user' }, { kind: 'user' }] } }).lane).toBe('you');
  });
  it('keeps shape-only historical image captions and reminders literal', () => {
    const caption = 'Image compressed to fit model limits: original 4500x2800 -> sent 2000x1244. Fine detail may be lost.';
    const text = `Look at these.\n<system>${caption}</system>\n<system-reminder>Daemon note.</system-reminder>\n<system>${caption} The original is at "/example/second.png".</system>`;
    expect(classifyTranscriptText({ text, role: 'user', origin: { kind: 'user' } })).toMatchObject({
      lane: 'you', text, reminders: [],
    });
    expect(classifyTranscriptText({ text, role: 'user' })).toMatchObject({ lane: 'you', text, reminders: [] });
    expect(splitSystemReminders(`<system>${caption}</system>`)).toEqual({ text: `<system>${caption}</system>`, reminders: [] });
  });

  it('preserves unrelated system envelopes and incomplete compression captions', () => {
    const text = 'Literal <system>user-provided text</system>\n<system>Image compressed to fit model limits: unfinished';
    expect(splitSystemReminders(text)).toEqual({ text, reminders: [] });
  });

  it('classifies origin-specific generated lanes while keeping unknown reminder shapes literal', () => {
    const generated = '<system-reminder>\nDaemon note.\n</system-reminder>';
    const split = splitSystemReminders(generated);
    expect(split).toEqual({ text: generated, reminders: [] });
    expect(classifyTranscriptText({ text: 'hello', role: 'user', origin: { kind: 'user' } }).lane).toBe('you');
    expect(
      classifyTranscriptText({
        text: 'full skill body',
        role: 'user',
        origin: { kind: 'skill_activation', skillName: 'review', trigger: 'user-slash' },
      }).lane,
    ).toBe('skill');
    expect(
      classifyTranscriptText({
        text: '<cron-fire job="nightly">Run the nightly report.</cron-fire>',
        role: 'user',
        origin: { kind: 'cron_job' },
      }),
    ).toMatchObject({
      lane: 'system',
      systemVariant: 'cron_job',
      text: 'Run the nightly report.',
    });
    expect(
      classifyTranscriptText({
        text: 'Earlier context summarized',
        role: 'user',
        origin: { kind: 'compaction_summary' },
      }),
    ).toMatchObject({ lane: 'system', systemVariant: 'compaction_summary' });
    expect(
      classifyTranscriptText({
        text: 'SKILL.md body',
        role: 'user',
        origin: { kind: 'skill_activation', skillName: 'review', trigger: 'auto' },
      }).lane,
    ).toBe('skill');
    expect(
      classifyTranscriptText({
        text: 'Continue toward the goal',
        role: 'user',
        origin: { kind: 'system_trigger', name: 'goal_continuation' },
      }),
    ).toMatchObject({ lane: 'system', systemVariant: 'system_trigger' });
    expect(
      classifyTranscriptText({
        text: 'Inspect the renderer',
        role: 'user',
        origin: { kind: 'system_trigger', name: 'subagent' },
        subagentPromptAsUser: true,
      }),
    ).toMatchObject({ lane: 'you', text: 'Inspect the renderer' });
    expect(
      splitSystemReminders(
        '<system-reminder>\nFirst steering\n</system-reminder>\n\n<system-reminder>\nSecond steering with <\\/system-reminder> quote\n</system-reminder>',
        true,
      ),
    ).toEqual({ text: '', reminders: ['First steering', 'Second steering with </system-reminder> quote'] });
    expect(
      classifyTranscriptText({
        text: '<system-reminder>\nContinue the active goal\n</system-reminder>',
        role: 'user',
        origin: { kind: 'system_trigger', name: 'goal_continuation' },
      }),
    ).toMatchObject({ lane: 'system', systemVariant: 'system_trigger', text: 'Continue the active goal', reminders: [] });
    expect(
      classifyTranscriptText({
        text: '<system-reminder>\n[Kiki todo_state]\nWorking notes:\nnext: Ship\n</system-reminder>',
        role: 'user',
        origin: { kind: 'hook_result', event: 'kiki:claude:UserPromptSubmit' },
      }),
    ).toMatchObject({ lane: 'system', systemVariant: 'hook_result', text: '[Kiki todo_state]\nWorking notes:\nnext: Ship', reminders: [] });
    expect(
      classifyTranscriptText({
        text: '<cron-fire job="nightly">Run report</cron-fire>\n\n<system-reminder>\n[Kiki memory]\nKeep <\\/system-reminder> clean\n</system-reminder>',
        role: 'user',
        origin: { kind: 'merged', origins: [{ kind: 'cron_job' }, { kind: 'hook_result', event: 'kiki:codex:UserPromptSubmit' }] },
      }),
    ).toMatchObject({ lane: 'system', text: 'Run report\n\n[Kiki memory]\nKeep </system-reminder> clean', reminders: [] });
    expect(
      classifyTranscriptText({
        text: '<system-reminder>\n<hook_result hook_event="UserPromptSubmit">\nremember the lint rule\n</hook_result>\n</system-reminder>',
        role: 'user',
        origin: { kind: 'hook_result', event: 'UserPromptSubmit' },
      }),
    ).toMatchObject({ lane: 'system', systemVariant: 'hook_result', text: 'remember the lint rule', reminders: [] });
  });

  it('projects agent mailbox messages into attributed user blocks', () => {
    const origin = {
      kind: 'agent_message',
      senderAgentId: 'main',
      senderTaskName: 'root',
    } as const;
    expect(classifyTranscriptText({ text: 'review this', role: 'user', origin })).toMatchObject({
      lane: 'peer',
      origin,
    });

    const blocks = agentTranscriptToBlocks({
      agent_id: 'agent-target',
      items: [
        {
          kind: 'turn',
          turnId: 't0',
          ordinal: 0,
          state: 'running',
          origin: { kind: 'other', payload: origin },
          prompt: 'Message from agent "root" (main):\n\nreview this',
          steps: [],
        },
      ],
    });
    expect(blocks).toEqual([
      expect.objectContaining({
        kind: 'user',
        text: 'Message from agent "root" (main):\n\nreview this',
        agentMessage: { senderAgentId: 'main', senderTaskName: 'root' },
      }),
    ]);
  });

  it('carries peer-thread provenance onto the user block', () => {
    const origin = {
      kind: 'peer_thread',
      source: { hostId: 'local', workspaceId: 'ws-a', sessionId: 'sess-source' },
      messageId: 'thread-message-1',
      acceptedAt: 1_700_000_000_000,
    } as const;
    expect(classifyTranscriptText({ text: 'ping', role: 'user', origin })).toMatchObject({
      lane: 'peer',
      origin,
    });

    const blocks = agentTranscriptToBlocks({
      agent_id: 'main',
      items: [
        {
          kind: 'turn',
          turnId: 't0',
          ordinal: 0,
          state: 'running',
          origin: { kind: 'other', payload: origin },
          prompt: 'Message from thread "Design review" (sess-source):\n\nping',
          steps: [],
        },
      ],
    });
    expect(blocks).toEqual([
      expect.objectContaining({
        kind: 'user',
        text: 'Message from thread "Design review" (sess-source):\n\nping',
        peerThread: {
          hostId: 'local', workspaceId: 'ws-a', sessionId: 'sess-source',
          messageId: 'thread-message-1', personaId: undefined, senderName: undefined,
        },
      }),
    ]);
  });

  it('renders unanchored deliveries and uses acceptance times without reordering the timeline', () => {
    const transcript = new AgentTranscript('main');
    const origin = { kind: 'agent_message', senderAgentId: 'worker', senderTaskName: 'review' };
    transcript.apply([
      { op: 'marker.upsert', item: { kind: 'marker', markerId: 'message-delivery:idle', marker: 'message.delivery', at: FIXED_AT, payload: { messageId: 'idle', text: 'idle mailbox', origin } } },
      { op: 'turn.upsert', turn: {
        kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' }, prompt: 'opening', startedAt: FIXED_AT,
        delivery: { deliveryId: 'open-delivery', messageId: 'opening', deliveredAt: FIXED_AT_2, origin: 'user' },
      } },
      { op: 'step.upsert', turnId: 't0', step: { kind: 'step', turnId: 't0', stepId: 'step-1', ordinal: 1, state: 'completed', startedAt: FIXED_AT } },
      { op: 'frame.upsert', turnId: 't0', stepId: 'step-1', frame: {
        kind: 'text', frameId: 'during', role: 'user', text: 'during mailbox', origin,
        delivery: { deliveryId: 'during-delivery', messageId: 'during', deliveredAt: FIXED_AT_1, origin: 'mailbox' },
      } },
    ]);
    const users = agentTranscriptToBlocks({ agent_id: 'main', ...transcript.snapshot() }).filter((block) => block.kind === 'user');
    expect(users.map((block) => [block.text, block.createdAt])).toEqual([
      ['idle mailbox', FIXED_AT], ['opening', FIXED_AT_2], ['during mailbox', FIXED_AT_1],
    ]);
    expect(users[0]).toMatchObject({ agentMessage: { senderAgentId: 'worker', senderTaskName: 'review' } });
    expect(users[0]?.turnId).toBeUndefined();
  });

  it('keeps historical shell commands separate from their output', () => {
    const classified = classifyTranscriptText({
      text: '<bash-input>\necho hello\n</bash-input><bash-stdout>hello\n</bash-stdout>',
      role: 'user',
      origin: { kind: 'shell_command', phase: 'output' },
    });
    expect(classified).toMatchObject({
      lane: 'shell',
      shell: { commandId: 'history-echo hello', command: 'echo hello', output: 'hello\n' },
    });

    const outputOnly = classifyTranscriptText({
      text: '<bash-stdout>only output</bash-stdout>',
      role: 'user',
      origin: { kind: 'shell_command', phase: 'output' },
    });
    expect(outputOnly.shell?.command).toBeUndefined();
    expect(outputOnly.shell?.output).toBe('only output');
  });

  it('keeps task notification envelopes literal without a task origin', () => {
    const notification =
      '<notification id="task:task-2:completed" category="task" type="task.completed" source_kind="background_task" source_id="task-2">\n' +
      'Title: Background agent completed\nreview finished\n</notification>';
    expect(
      classifyTranscriptText({ text: notification, role: 'user', origin: { kind: 'user' } }),
    ).toMatchObject({ lane: 'you', text: notification });
    expect(
      classifyTranscriptText({
        text: '<notification category="product">ordinary user text</notification>',
        role: 'user',
        origin: { kind: 'user' },
      }).lane,
    ).toBe('you');
    expect(
      classifyTranscriptText({
        text: notification,
        role: 'user',
        origin: { kind: 'task', taskId: 'task-2' },
      }),
    ).toMatchObject({ lane: 'system', systemVariant: 'task', text: 'Title: Background agent completed\nreview finished' });
  });

  it('classifies thread watch notifications as system thread_watch without raw XML and keeps untrusted user text literal', () => {
    const watchXml =
      '<notification id="notify-terminal:send:4ee096346d074c1ba90a95896d9ffcf6:891" category="thread" type="thread.terminal" source_kind="thread" source_id="session_afecd3f8" agent_id="main">\n' +
      'Title: Thread completed (session_afecd3f8)\n' +
      'Severity: info\n\n' +
      'Watched thread session_afecd3f8 (workspace ws-1) emitted terminal (completed).\n' +
      'Latest output:\n' +
      'All checks passed &lt;ok&gt;.\n' +
      '</notification>';

    const byFlag = classifyTranscriptText({
      text: watchXml,
      role: 'user',
      origin: { kind: 'peer_thread', notification: true, source: { sessionId: 'session_afecd3f8' } },
    });
    expect(byFlag.lane).toBe('system');
    expect(byFlag.systemVariant).toBe('thread_watch');
    expect(byFlag.text).not.toContain('<notification');
    expect(byFlag.text).not.toContain('&lt;');
    expect(byFlag.taskNotification).toMatchObject({
      category: 'thread',
      type: 'thread.terminal',
      sourceId: 'session_afecd3f8',
      agentId: 'main',
      title: 'Thread completed (session_afecd3f8)',
      severity: 'info',
      status: 'completed',
      outputPreview: 'All checks passed <ok>.',
    });

    const byLegacyName = classifyTranscriptText({
      text: watchXml,
      role: 'user',
      origin: { kind: 'peer_thread', source: { sessionId: 'session_afecd3f8', name: 'thread-watch:session_afecd3f8' } },
    });
    expect(byLegacyName.lane).toBe('system');
    expect(byLegacyName.systemVariant).toBe('thread_watch');

    const userLiteral = classifyTranscriptText({ text: watchXml, role: 'user', origin: { kind: 'user' } });
    expect(userLiteral).toMatchObject({ lane: 'you', text: watchXml });

    const mergedCron = classifyTranscriptText({
      text:
        '<cron-fire jobId="j1"><prompt>Check disk</prompt><script-output trust="untrusted">free &lt;10%&gt;</script-output></cron-fire>\n\n' +
        '<cron-fire jobId="j2"><prompt>Check queue</prompt></cron-fire>',
      role: 'user',
      origin: { kind: 'merged', origins: [{ kind: 'cron_job' }, { kind: 'cron_job' }] },
    });
    expect(mergedCron.lane).toBe('system');
    expect(mergedCron.systemVariant).toBe('cron_job');
    expect(mergedCron.text).toBe('Check disk\n\nCheck queue');
    expect(mergedCron.text).not.toContain('<cron-fire');

    const hookCleaned = classifyTranscriptText({
      text: '<hook_context>Lint check &lt;ok&gt;</hook_context>',
      role: 'user',
      origin: { kind: 'hook_result', event: 'PostToolUse' },
    });
    expect(hookCleaned).toMatchObject({ lane: 'system', systemVariant: 'hook_result', text: 'Lint check <ok>' });
  });
});

describe('message-closure anchors', () => {
  const user = (id: string, text = 'q'): UserBlock => ({
    kind: 'user',
    id,
    text,
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const assistant = (id: string, streaming = false): AssistantBlock => ({
    kind: 'assistant',
    id,
    text: 'a',
    messageId: `message-${id}`,
    streaming,
    createdAt: '2026-01-01T00:00:01.000Z',
  });

  it('latestFinalAssistantBlockId picks the last settled assistant block', () => {
    expect(latestFinalAssistantBlockId([])).toBeUndefined();
    expect(latestFinalAssistantBlockId([assistant('older'), { ...assistant('synthetic'), messageId: undefined }])).toBeUndefined();
    expect(
      latestFinalAssistantBlockId([user('u1'), assistant('a1'), assistant('a2')]),
    ).toBe('a2');
    // A streaming tail never qualifies — regenerate/fork wait for it to settle.
    expect(
      latestFinalAssistantBlockId([user('u1'), assistant('a1'), assistant('live', true)]),
    ).toBeUndefined();
  });

  it('excludes running and incomplete turns and tool-calling preambles from final boundaries', () => {
    const previous = { ...assistant('previous'), turnId: 't1', stepId: 's1' };
    const preamble = { ...assistant('preamble'), turnId: 't2', stepId: 's2' };
    const tool = { kind: 'tool', id: 'tool', turnId: 't2', stepId: 's2', status: 'done' } as ToolBlock;
    expect(latestFinalAssistantBlockId([previous, preamble], { busy: true, liveTurnId: 't2' })).toBe('previous');
    expect(latestFinalAssistantBlockId([previous, preamble, tool])).toBe('previous');
    expect(latestFinalAssistantBlockId([previous, preamble], { incompleteTurnIds: ['t2'] })).toBe('previous');
    const final = { ...assistant('final'), turnId: 't2', stepId: 's3' };
    expect(latestFinalAssistantBlockId([previous, preamble, tool, final])).toBe('final');
    expect(latestFinalAssistantBlockId([previous, preamble, tool, final], { busy: true, liveTurnId: '2' })).toBe('previous');
    expect(latestFinalAssistantBlockId([assistant('preamble'), { ...tool, turnId: undefined }])).toBeUndefined();
  });

  it.each([undefined, 't2'])('does not regenerate an older reply past a settled input (%s)', (turnId) => {
    const previous = { ...assistant('previous'), turnId: 't1' };
    const input: UserBlock = { ...user('u2'), userMessageId: 'u2', turnId, sourceOrigin: { kind: 'peer_thread' } };
    expect(latestFinalAssistantBlockId([previous, input])).toBeUndefined();
    expect(latestFinalAssistantBlockId([previous, input, { kind: 'tool', id: 'tool', turnId, status: 'done' } as ToolBlock])).toBeUndefined();
    expect(latestFinalAssistantBlockId([previous, { ...input, promptOutcome: { status: 'failed', delivered: true } }])).toBeUndefined();
    expect(latestFinalAssistantBlockId([previous, { ...input, promptOutcome: { status: 'failed', delivered: false } }])).toBe('previous');
    expect(latestFinalAssistantBlockId([previous, { ...input, promptStatus: 'queued' }])).toBe('previous');
  });

  it('rejects preambles followed by specialized tool-call projections', () => {
    const previous = { ...assistant('previous'), turnId: 't1' };
    const preamble = { ...assistant('preamble'), turnId: 't2' };
    const actions = [
      { kind: 'shell', id: 'shell', turnId: 't2' },
      { kind: 'message', id: 'message', origin: 'send_message', turnId: 't2' },
      { kind: 'approval', id: 'approval', request: { turn_id: 2 } },
      { kind: 'question', id: 'question', request: { turn_id: 2 } },
      { kind: 'subagent', id: 'agent', parentTurnId: 't2' },
      { kind: 'subagent-event', id: 'send', event: 'sent', turnId: 't2' },
    ] as Block[];
    for (const action of actions) {
      expect(latestFinalAssistantBlockId([previous, preamble, action]), action.kind).toBe('previous');
      expect(latestFinalAssistantBlockId([previous, preamble, action, { ...assistant('final'), turnId: 't2' }])).toBe('final');
    }
  });

  it('latestRegeneratableAssistantTarget exposes live streaming turns via their user message without marking them as settled fork boundaries', () => {
    const u1: UserBlock = { ...user('u1'), userMessageId: 'msg-u1', turnId: 't1', sourceOrigin: { kind: 'user' } };
    const a1: AssistantBlock = { ...assistant('a1'), turnId: 't1', messageId: 'msg-a1' };
    const u2: UserBlock = { ...user('u2'), userMessageId: 'msg-u2', turnId: 't2', sourceOrigin: { kind: 'user' } };
    const liveStream: AssistantBlock = {
      ...assistant('live', true),
      turnId: 't2',
      messageId: undefined,
    };

    const blocks = [u1, a1, u2, liveStream];
    expect(latestFinalAssistantBlockId(blocks, { busy: true, liveTurnId: 't2' })).toBeUndefined();
    expect(settledFinalAssistantBlockIds(blocks, { busy: true, liveTurnId: 't2' }).has('live')).toBe(false);
    expect(settledFinalAssistantBlockIds(blocks, { busy: true, liveTurnId: 't2' }).has('a1')).toBe(true);
    expect(latestRegeneratableAssistantTarget(blocks, { busy: true, liveTurnId: 't2' })).toEqual({
      blockId: 'live',
      messageId: 'msg-u2',
      isLiveTurn: true,
    });

    // Settled idle reply keeps the normal settled target without overriding messageId.
    expect(latestRegeneratableAssistantTarget([u1, a1], { busy: false })).toEqual({
      blockId: 'a1',
      isLiveTurn: false,
    });

    // An optimistic user block without persisted userMessageId cannot expose the streaming reply as a target.
    const optimisticUser: UserBlock = { ...user('u-opt'), turnId: 't3', optimisticStatus: 'sending' };
    const optimisticStream: AssistantBlock = { ...assistant('live-opt', true), turnId: 't3', messageId: undefined };
    expect(
      latestRegeneratableAssistantTarget([optimisticUser, optimisticStream], { busy: true, liveTurnId: 't3' }),
    ).toBeUndefined();
    expect(
      latestRegeneratableAssistantTarget([u1, a1, optimisticUser, optimisticStream], { busy: true, liveTurnId: 't3' }),
    ).toEqual({ blockId: 'a1', isLiveTurn: false });
  });

  it('assistantMessageIdFromBlockId unwraps snapshot ids and rejects live ids', () => {
    expect(assistantMessageIdFromBlockId('assistant-msg_42-0')).toBe('msg_42');
    expect(assistantMessageIdFromBlockId('assistant-msg_42-media')).toBe('msg_42');
    expect(assistantMessageIdFromBlockId('assistant-live-1-final-end@42')).toBeUndefined();
    expect(assistantMessageIdFromBlockId('assistant-live-7')).toBeUndefined();
    expect(assistantMessageIdFromBlockId('user-msg_1')).toBeUndefined();
  });
});

describe('floor navigation model', () => {
  const user = (id: string, text: string): UserBlock => ({
    kind: 'user',
    id,
    text,
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  const assistant = (id: string): AssistantBlock => ({
    kind: 'assistant',
    id,
    text: 'a',
    streaming: false,
    createdAt: '2026-01-01T00:00:01.000Z',
  });

  it('builds one floor per user message with a codepoint-safe preview', () => {
    const entries = buildFloorEntries([
      user('user-1', 'first question\nwith a second line'),
      assistant('assistant-1'),
      user('user-2', 'emoji 😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀 tail'),
    ]);
    expect(entries.map((entry) => entry.blockId)).toEqual(['user-1', 'user-2']);
    expect(entries[0]?.preview).toBe('first question');
    // 24 codepoints + ellipsis, never a split surrogate.
    expect(entries[1]?.preview.endsWith('…')).toBe(true);
    expect(Array.from(entries[1]?.preview ?? '').length).toBe(25);
  });

  it('floorPreview trims and keeps short text intact', () => {
    expect(floorPreview('  hello  ')).toBe('hello');
    expect(floorPreview('short')).toBe('short');
  });

  it('resolveActiveFloorId lands on the last row at or above the viewport', () => {
    const positions = [
      { blockId: 'user-1', top: -200 },
      { blockId: 'user-2', top: 40 },
      { blockId: 'user-3', top: 400 },
    ];
    expect(resolveActiveFloorId(positions, 0)).toBe('user-2');
    expect(resolveActiveFloorId(positions, 500)).toBe('user-3');
    expect(resolveActiveFloorId([{ blockId: 'user-1', top: 500 }], 0)).toBeUndefined();
  });
});

describe('transcript authority projection', () => {
  it.each([
    { origin: { kind: 'cron' as const }, promptId: 'p-cron' },
    { origin: { kind: 'other' as const, payload: { kind: 'agent_message', senderAgentId: 'peer' } }, promptId: 'p-mailbox' },
  ])('keeps a running $origin.kind prompt abortable without a visible prompt row', ({ origin, promptId }) => {
    const running = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({
      items: [{ kind: 'turn', turnId: 't1', ordinal: 1, state: 'running', origin, promptId, steps: [] }],
      prompts: [],
    }));
    expect(running.busy).toBe(true);
    expect(running.activePromptId).toBeUndefined();
    expect(running.queuedPromptIds).toEqual([]);
    expect(running.abortablePromptId).toBe(promptId);
    expect(running.abortableTurnId).toBe(1);

    const idle = projectAgentTranscriptView(running, 'main', emptySnapshot());
    expect(idle.busy).toBe(false);
    expect(idle.abortablePromptId).toBeUndefined();
    expect(idle.abortableTurnId).toBeUndefined();
  });

  it('projects the active turn id when a task notification has no prompt id', () => {
    const running = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({
      items: [{ kind: 'turn', turnId: 't7', ordinal: 7, state: 'running', origin: { kind: 'other', payload: { kind: 'task_notification' } }, steps: [] }],
      prompts: [],
    }));
    expect(running).toMatchObject({ busy: true, activePromptId: undefined, abortablePromptId: undefined, abortableTurnId: 7 });
    const idle = projectAgentTranscriptView(running, 'main', emptySnapshot());
    expect(idle.abortableTurnId).toBeUndefined();
  });

  it('prefers a running task turn over a newer prompt row or optimistic submit echo', () => {
    const current = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({
      items: [{ kind: 'turn', turnId: 't7', ordinal: 7, state: 'running', origin: { kind: 'other', payload: { kind: 'task_notification' } }, steps: [] }],
      prompts: userTurnSnapshot({ streaming: true }).prompts,
      meta: { activity: 'turn' },
    }));
    expect(current.abortableTurnId).toBe(7);
    expect(current.abortablePromptId).toBeUndefined();
    const optimistic = appendLocalUserMessage(current, {
      promptId: 'p-next', userMessageId: 'um-next', text: 'follow up', createdAt: FIXED_AT, status: 'running',
    });
    expect(optimistic.abortableTurnId).toBe(7);
    expect(optimistic.abortablePromptId).toBeUndefined();
  });

  it('keeps visible user prompts abortable and clears their id at completion', () => {
    const running = projectAgentTranscriptView(createViewState('session_test'), 'main', userTurnSnapshot({ streaming: true }));
    expect(running.activePromptId).toBe(PROMPT_ID);
    expect(running.abortablePromptId).toBe(PROMPT_ID);
    const completed = projectAgentTranscriptView(running, 'main', userTurnSnapshot());
    expect(completed.activePromptId).toBeUndefined();
    expect(completed.abortablePromptId).toBeUndefined();
  });

  it('keeps task and failed-turn identity across publishes that do not change them', () => {
    const shell = { taskId: 'task-shell', kind: 'shell' as const, state: 'running' as const, detached: false, outputTail: 'line 1', startedAt: FIXED_AT };
    const agent = { taskId: 'task-agent', kind: 'subagent' as const, state: 'running' as const, detached: false, outputTail: '', agentId: CHILD_AGENT_ID, startedAt: FIXED_AT };
    const failed = { kind: 'turn' as const, turnId: 't1', ordinal: 1, state: 'failed' as const, origin: { kind: 'user' as const }, steps: [] };
    const streaming = (text: string) => emptySnapshot({ tasks: [shell, agent], items: [failed, { kind: 'turn', turnId: 't2', ordinal: 2, state: 'running', origin: { kind: 'user' },
      steps: [{ kind: 'step', stepId: 's1', turnId: 't2', ordinal: 0, state: 'running', frames: [{ kind: 'text', frameId: 'f1', role: 'assistant', text }] }] }] });
    const first = projectAgentTranscriptView(createViewState('session_test'), 'main', streaming('Hel'));
    const second = projectAgentTranscriptView(first, 'main', streaming('Hello'));
    expect(second.blocks).not.toBe(first.blocks);
    expect(second.tasks).toBe(first.tasks);
    expect(second.failedTurnIds).toBe(first.failedTurnIds);
    const progressed = projectAgentTranscriptView(second, 'main', { ...streaming('Hello'), tasks: [{ ...shell, outputTail: 'line 2' }, agent] });
    expect(progressed.tasks).not.toBe(second.tasks);
    expect(progressed.tasks[0]).toMatchObject({ id: 'task-shell', output_preview: 'line 2' });
    expect(progressed.tasks[1]).toBe(second.tasks[1]);
    expect(progressed.failedTurnIds).toBe(second.failedTurnIds);
    const idle = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot());
    expect(projectAgentTranscriptView(idle, 'main', emptySnapshot()).tasks).toBe(idle.tasks);
  });

  it('does not invent a binding for an unbound main or child with sparse transcript metadata', () => {
    for (const agentId of ['main', CHILD_AGENT_ID]) {
      const state = projectAgentTranscriptView(createViewState('session_test'), agentId, emptySnapshot());
      expect(state.model).toBeUndefined();
    }
  });

  it('does not adopt snapshot messages or in-flight text in the transcript shell', () => {
    const state = applyTranscriptShell('session_test', {
      as_of_seq: 4,
      epoch: 'e1',
      session,
      messages: {
        items: [
          {
            id: 'm1',
            role: 'assistant',
            content: [{ type: 'text', text: 'should not appear' }],
            created_at: '2026-01-01T00:00:00.000Z',
          } as Message,
        ],
        has_more: true,
      },
      in_flight_turn: {
        turn_id: 1,
        assistant_text: 'live',
        thinking_text: 'think',
        running_tools: [],
      } as SessionSnapshotResponse['in_flight_turn'],
      pending_approvals: [],
      pending_questions: [],
    });
    expect(state.blocks).toEqual([]);
    expect(state.cursor).toEqual({ seq: 4, epoch: 'e1' });
  });

  it('does not rewind a live session cursor behind a stale snapshot', () => {
    const previous = applyTranscriptShell('session_test', {
      as_of_seq: 4,
      epoch: 'e1',
      session,
      messages: { items: [], has_more: false },
      in_flight_turn: null,
      pending_approvals: [],
      pending_questions: [],
    });
    const live = { ...previous, cursor: { seq: 20, epoch: 'e1' } };
    const next = applyTranscriptShell(
      'session_test',
      {
        as_of_seq: 4,
        epoch: 'e1',
        session,
        messages: { items: [], has_more: false },
        in_flight_turn: null,
        pending_approvals: [],
        pending_questions: [],
      },
      live,
    );
    expect(next.cursor).toEqual({ seq: 20, epoch: 'e1' });
  });

  it('does not treat background-only session work as an active main turn on attach', () => {
    const state = applyTranscriptShell('session_test', {
      as_of_seq: 4,
      epoch: 'e1',
      session: { ...session, busy: true, main_turn_active: false },
      messages: { items: [], has_more: false },
      in_flight_turn: null,
      pending_approvals: [],
      pending_questions: [],
    });

    expect(state.session?.busy).toBe(true);
    expect(state.busy).toBe(false);
  });

  it('uses the in-flight main turn as the old-server attach fallback', () => {
    const idle = applyTranscriptShell('session_test', {
      as_of_seq: 4,
      epoch: 'e1',
      session: { ...session, busy: true },
      messages: { items: [], has_more: false },
      in_flight_turn: null,
      pending_approvals: [],
      pending_questions: [],
    });
    const active = applyTranscriptShell('session_test', {
      as_of_seq: 4,
      epoch: 'e1',
      session: { ...session, busy: true },
      messages: { items: [], has_more: false },
      in_flight_turn: {
        turn_id: 1,
        assistant_text: '',
        thinking_text: '',
        running_tools: [],
      } as SessionSnapshotResponse['in_flight_turn'],
      pending_approvals: [],
      pending_questions: [],
    });

    expect(idle.busy).toBe(false);
    expect(active.busy).toBe(true);
  });

  it('restores an in-flight continuation id on attach and clears it on idle resync', () => {
    const base = {
      as_of_seq: 4,
      epoch: 'e1',
      session: { ...session, main_turn_active: true },
      messages: { items: [], has_more: false },
      pending_approvals: [],
      pending_questions: [],
    };
    const running = applyTranscriptShell('session_test', {
      ...base,
      in_flight_turn: {
        turn_id: 1,
        assistant_text: '',
        thinking_text: '',
        running_tools: [],
        current_prompt_id: 'p-cron',
      },
    });
    expect(running.busy).toBe(true);
    expect(running.activePromptId).toBeUndefined();
    expect(running.abortablePromptId).toBe('p-cron');
    expect(running.abortableTurnId).toBe(1);

    const promptless = applyTranscriptShell('session_test', {
      ...base,
      in_flight_turn: {
        turn_id: 2,
        assistant_text: '',
        thinking_text: '',
        running_tools: [],
      },
    }, running);
    expect(promptless.abortablePromptId).toBeUndefined();
    expect(promptless.abortableTurnId).toBe(2);

    const idle = applyTranscriptShell('session_test', {
      ...base,
      session: { ...session, main_turn_active: false },
      in_flight_turn: null,
    }, promptless);
    expect(idle.abortablePromptId).toBeUndefined();
    expect(idle.abortableTurnId).toBeUndefined();
    expect(idle.busy).toBe(false);
  });

  it('keeps compact snapshot.subagents on the transcript shell', () => {
    const state = applyTranscriptShell('session_test', {
      as_of_seq: 4,
      epoch: 'e1',
      session,
      messages: { items: [], has_more: false },
      in_flight_turn: null,
      pending_approvals: [],
      pending_questions: [],
      subagents: [
        compactSnapshotSubagent({
          id: CHILD_AGENT_ID,
          agent_id: CHILD_AGENT_ID,
          model: 'provider/kimi-for-coding',
          thinking_effort: 'high',
          tool_call_count: 7,
          label: 'research',
          profile: 'researcher',
        }),
      ],
    });
    expect(state.blocks).toEqual([]);
    expect(state.snapshotSubagents).toEqual([
      expect.objectContaining({
        id: CHILD_AGENT_ID,
        model: 'provider/kimi-for-coding',
        thinking_effort: 'high',
        tool_call_count: 7,
      }),
    ]);
  });

  const placeWindowPage = (
    current: AgentTranscriptSnapshot,
    older: Pick<AgentTranscriptSnapshot, 'items' | 'attachments' | 'hasMoreOlder'> & { readonly has_more?: boolean },
  ): AgentTranscriptSnapshot => {
    const items = placeTranscriptItems(current.items, older.items, (resident: TranscriptItem, incoming: TranscriptItem) =>
      resident.kind === 'turn' && incoming.kind === 'turn'
        ? resolveTurnCopies(resident, incoming, false).turn
        : resolveItemCopies(resident, incoming, false));
    const existingAttachments = new Set(current.attachments.map((attachment) => attachment.attachmentId));
    const olderAttachments = older.attachments.filter((attachment) => !existingAttachments.has(attachment.attachmentId));
    return {
      ...current,
      items,
      attachments: [...olderAttachments, ...current.attachments],
      hasMoreOlder: older.hasMoreOlder ?? older.has_more ?? current.hasMoreOlder,
    };
  };

  it('places older pages in the window by entity id and stays idempotent', () => {
    const current = {
      items: [
        { kind: 'turn' as const, turnId: 't2', ordinal: 2, state: 'completed' as const, origin: { kind: 'user' as const }, steps: [] },
      ],
      tasks: [],
      interactions: [],
      attachments: [{ attachmentId: 'a2', mediaType: 'text/plain' }],
      todos: [],
      prompts: [],
      meta: {},
      hasMoreOlder: true,
    };
    const older = {
      items: [
        { kind: 'turn' as const, turnId: 't1', ordinal: 1, state: 'completed' as const, origin: { kind: 'user' as const }, steps: [] },
        { kind: 'turn' as const, turnId: 't2', ordinal: 2, state: 'completed' as const, origin: { kind: 'user' as const }, steps: [] },
      ],
      attachments: [
        { attachmentId: 'a1', mediaType: 'text/plain' },
        { attachmentId: 'a2', mediaType: 'text/plain' },
      ],
      has_more: false,
    };
    const first = placeWindowPage(current, older);
    const second = placeWindowPage(first, older);
    expect(first.items.map((item) => (item.kind === 'turn' ? item.turnId : item.kind))).toEqual(['t1', 't2']);
    expect(second.items).toEqual(first.items);
    expect(first.attachments.map((attachment) => attachment.attachmentId)).toEqual(['a1', 'a2']);
  });

  it('restores an older-page opening without replacing hydrated body steps or their references', () => {
    const bodyRef: ContentRef = { source: { kind: 'turn', id: 't1' }, path: ['steps'], kind: 'array', direction: 'backward', offset: 5, total: 6, revision: 'body-current' };
    const promptRef: ContentRef = { source: { kind: 'turn', id: 't1' }, path: ['prompt'], kind: 'text', offset: 100, total: 200, revision: 'prompt-current' };
    const body: TranscriptTurn = { kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'other' },
      steps: [{ kind: 'step', stepId: 's5', turnId: 't1', ordinal: 5, state: 'completed', frames: [] }], contentRefs: [bodyRef] };
    const opening: TranscriptTurn = { ...body, state: 'running', steps: [], origin: { kind: 'user' }, prompt: 'opening', promptId: 'opening-1',
      startedAt: FIXED_AT, attachmentIds: ['opening-image'], contentRefs: [promptRef] };
    const first = placeWindowPage(emptySnapshot({ items: [body] }), { items: [opening], attachments: [], hasMoreOlder: false });
    expect(first.items[0]).toMatchObject({ state: 'completed', prompt: 'opening', promptId: 'opening-1', startedAt: FIXED_AT, attachmentIds: ['opening-image'], contentRefs: [bodyRef, promptRef] });
    expect(first.items[0]?.kind === 'turn' && first.items[0].steps).toBe(body.steps);
    expect(placeWindowPage(first, { items: [opening], attachments: [] }).items).toEqual(first.items);
  });

  it('deduplicates repeated older-page entities without crossing turn, marker, and taskref identities', () => {
    const sharedId = 'same-entity-name';
    const turn = { kind: 'turn' as const, turnId: sharedId, ordinal: 2, state: 'completed' as const,
      origin: { kind: 'user' as const }, steps: [] };
    const marker = { kind: 'marker' as const, markerId: sharedId, marker: 'message.delivery', at: FIXED_AT };
    const taskref = { kind: 'taskref' as const, refId: sharedId, taskId: sharedId, at: FIXED_AT_1 };
    const merged = placeWindowPage(emptySnapshot({ items: [turn] }), {
      items: [turn, turn, marker, marker, taskref, taskref],
      attachments: [],
      hasMoreOlder: false,
    });
    expect(merged.items).toEqual([turn, marker, taskref]);
  });

  it('restores message-bound model controls without an independent queue item', () => {
    const runtimeControls = { model: 'example/model', thinking: 'max', profile: 'example-profile', execution: { executor: 'native' } };
    const prompt = { promptId: 'bound-message', userMessageId: 'bound-message', status: 'queued' as const, content: [{ type: 'text' as const, text: 'continue' }], createdAt: FIXED_AT, runtimeControls, queuePosition: 0 };
    const state = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({ prompts: [prompt] }));
    expect(state.queuedPromptIds).toEqual(['bound-message']);
    expect(queuedPromptPreviews(state)).toEqual([expect.objectContaining({ promptId: 'bound-message', text: 'continue', runtimeControls })]);
    expect(state.blocks.filter(block => block.kind === 'user')).toEqual([expect.objectContaining({ runtimeControls })]);
    const restored = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({ prompts: [prompt] }));
    expect(queuedPromptPreviews(restored)[0]?.runtimeControls).toEqual(runtimeControls);
  });

  it('covers a readonly queue lifecycle and reaches the delivered row through an older page', () => {
    const promptId = 'p-queue';
    const userMessageId = 'um-queue';
    const body = 'queued body';
    const content = [{ type: 'text' as const, text: body }];
    const userOrigin = { kind: 'user' as const, payload: { promptId, userMessageId } };
    const queuedPrompt = {
      promptId,
      userMessageId,
      status: 'queued' as const,
      content,
      createdAt: FIXED_AT,
      queuePosition: 0,
    };
    const queued = emptySnapshot({
      items: [{
        kind: 'turn' as const,
        turnId: 't110',
        ordinal: 110,
        state: 'running' as const,
        origin: userOrigin,
        prompt: body,
        startedAt: FIXED_AT,
        steps: [],
      }],
      prompts: [queuedPrompt],
      meta: { activity: 'turn' },
      hasMoreOlder: true,
    });
    const queuedState = projectAgentTranscriptView(createViewState('session_test'), 'main', queued);
    const queuedRows = queuedState.blocks.filter((block): block is UserBlock => block.kind === 'user' && block.userMessageId === userMessageId);
    expect(queuedState.queuedPromptIds).toEqual([promptId]);
    expect(queuedRows).toHaveLength(1);
    expect(queuedRows[0]).toMatchObject({ id: `user-${userMessageId}`, text: body, turnId: 't110', promptId, promptStatus: 'queued' });

    const completedPrompt = { ...queuedPrompt, status: 'completed' as const, queuePosition: undefined, finishedAt: FIXED_AT_2 };
    const deliveredTurn = {
      kind: 'turn' as const,
      turnId: 't111',
      ordinal: 111,
      state: 'completed' as const,
      origin: userOrigin,
      prompt: body,
      startedAt: FIXED_AT_1,
      endedAt: FIXED_AT_2,
      delivery: {
        deliveryId: 'delivery-queue', messageId: userMessageId, turnId: 't111', stepId: 't111.1', step: 1,
        deliveredAt: FIXED_AT_1, origin: 'queue' as const,
      },
      steps: [],
    };
    const delivered = emptySnapshot({ items: [deliveredTurn], prompts: [completedPrompt], meta: { activity: 'idle' } });
    const deliveredState = projectAgentTranscriptView(queuedState, 'main', delivered);
    const deliveredRows = deliveredState.blocks.filter((block): block is UserBlock => block.kind === 'user' && block.userMessageId === userMessageId);
    expect(deliveredState.queuedPromptIds).toEqual([]);
    expect(deliveredRows).toHaveLength(1);
    expect(deliveredRows[0]).toMatchObject({ id: `user-${userMessageId}`, text: body, turnId: 't111', promptId, promptStatus: undefined });

    const resident = emptySnapshot({
      items: [
        { kind: 'turn' as const, turnId: 't113', ordinal: 113, state: 'completed' as const, origin: { kind: 'other' as const }, startedAt: FIXED_AT_1, steps: [] },
        { kind: 'turn' as const, turnId: 't114', ordinal: 114, state: 'completed' as const, origin: { kind: 'other' as const }, startedAt: FIXED_AT_2, steps: [] },
      ],
      prompts: [completedPrompt],
      hasMoreOlder: true,
    });
    const residentState = projectAgentTranscriptView(deliveredState, 'main', resident);
    expect(resident.items.map((item) => item.kind === 'turn' ? item.turnId : item.kind)).toEqual(['t113', 't114']);
    expect(resident.prompts).toEqual([completedPrompt]);
    expect(residentState.blocks.some((block) => block.kind === 'user' && block.userMessageId === userMessageId)).toBe(false);

    const olderPage = {
      items: [
        deliveredTurn,
        { kind: 'turn' as const, turnId: 't112', ordinal: 112, state: 'completed' as const, origin: { kind: 'other' as const }, startedAt: FIXED_AT_1, steps: [] },
      ],
      attachments: [],
      hasMoreOlder: false,
    };
    const loaded = projectAgentTranscriptView(residentState, 'main', placeWindowPage(resident, olderPage));
    const loadedRows = loaded.blocks.filter((block): block is UserBlock => block.kind === 'user' && block.userMessageId === userMessageId);
    expect(loadedRows).toHaveLength(1);
    expect(loadedRows[0]).toMatchObject({ id: `user-${userMessageId}`, text: body, turnId: 't111', promptId, userMessageId });
  });

  it('keeps leading marker and taskref page boundaries in source order when placing pages', () => {
    const at = (minute: number) => `2026-10-01T00:${String(minute).padStart(2, '0')}:00.000Z`;
    const turn = (ordinal: number) => ({ kind: 'turn' as const, turnId: `t${ordinal}`, ordinal,
      startedAt: at(ordinal * 10), state: 'completed' as const, origin: { kind: 'user' as const }, steps: [] });
    const marker = { kind: 'marker' as const, markerId: 'm4', marker: 'message.delivery', at: at(40) };
    const ref = { kind: 'taskref' as const, refId: 'r4', taskId: 'task4', at: at(41) };
    const latest = { ...emptySnapshot(), items: [marker, ref, turn(5)] };
    const middle = [turn(3), { kind: 'marker' as const, markerId: 'm3', marker: 'message.delivery', at: at(35) }];
    const first = [turn(0), turn(1)];
    const merged = placeWindowPage(placeWindowPage(latest,
      { items: middle, attachments: [], hasMoreOlder: true }), { items: first, attachments: [], hasMoreOlder: false });
    expect(merged.items).toEqual([...first, ...middle, ...latest.items]);
    expect(merged.items.at(-1)).toBe(latest.items.at(-1));
    expect(placeWindowPage(merged, { items: middle, attachments: [], hasMoreOlder: true }).items).toEqual(merged.items);
  });

  it('places a recovered middle gap before the following turn’s leading activity without moving earlier activity', () => {
    const turn = (ordinal: number) => ({ kind: 'turn' as const, turnId: `t${ordinal}`, ordinal,
      startedAt: `2026-10-01T00:0${ordinal}:00.000Z`, state: 'completed' as const, origin: { kind: 'user' as const }, steps: [] });
    const marker = (ordinal: number) => ({ kind: 'marker' as const, markerId: `m${ordinal}`, marker: 'message.delivery',
      at: `2026-10-01T00:0${ordinal}:30.000Z` });
    const current = { ...emptySnapshot(), items: [turn(0), marker(0), turn(1), marker(3), turn(4)] };
    const gap = [turn(2), marker(2), turn(3)];
    expect(placeWindowPage(current, { items: gap, attachments: [], hasMoreOlder: true }).items)
      .toEqual([...current.items.slice(0, 3), ...gap, ...current.items.slice(3)]);
  });

  it('keeps turn ordinals strictly monotonic when an older page shares a taskref misplaced after a newer live turn', () => {
    const turn = (ordinal: number, minute: number) => ({
      kind: 'turn' as const,
      turnId: `t${ordinal}`,
      ordinal,
      startedAt: `2026-11-10T05:${String(minute).padStart(2, '0')}:00.000Z`,
      state: 'completed' as const,
      origin: { kind: 'user' as const },
      prompt: `prompt ${ordinal}`,
      steps: [],
    });
    const misplacedTaskref = {
      kind: 'taskref' as const,
      refId: 'ref-agent-21',
      taskId: 'agent-21',
      at: '2026-11-10T05:11:10.000Z',
    };
    const current = emptySnapshot({
      items: [
        turn(22, 4),
        { kind: 'taskref' as const, refId: 'ref-agent-22', taskId: 'agent-22', at: '2026-11-10T05:05:30.000Z' },
        turn(23, 8),
        misplacedTaskref,
        turn(24, 18),
      ],
      hasMoreOlder: true,
    });
    const older1 = {
      items: [
        turn(21, 1),
        { kind: 'taskref' as const, refId: 'ref-bash-21', taskId: 'bash-21', at: '2026-11-10T05:01:05.000Z' },
        { kind: 'taskref' as const, refId: 'ref-agent-21', taskId: 'agent-21', at: '2026-11-10T05:01:53.000Z' },
      ],
      attachments: [],
      hasMoreOlder: true,
    };
    const older2 = {
      items: [turn(19, 0), turn(20, 0)],
      attachments: [],
      hasMoreOlder: false,
    };

    const afterFirst = placeWindowPage(current, older1);
    const afterSecond = placeWindowPage(afterFirst, older2);
    expect(afterSecond.items.map((item) => (item.kind === 'turn' ? item.turnId : item.kind === 'taskref' ? item.refId : item.markerId))).toEqual([
      't19',
      't20',
      't21',
      'ref-bash-21',
      'ref-agent-21',
      't22',
      'ref-agent-22',
      't23',
      't24',
    ]);
    const recoveredRef = afterSecond.items.find((item) => item.kind === 'taskref' && item.refId === 'ref-agent-21');
    expect(recoveredRef).toMatchObject({ at: '2026-11-10T05:01:53.000Z' });
  });

  it('bounds leading non-turn anchors by the next overlapping turn, keeps turns unique/idempotent, and preserves earlier taskref timestamps', () => {
    const liveTurn22: TranscriptTurn = {
      kind: 'turn',
      turnId: 't22',
      ordinal: 22,
      state: 'completed',
      origin: { kind: 'other' },
      stepsPartial: true,
      steps: [
        {
          kind: 'step',
          stepId: 's30',
          turnId: 't22',
          ordinal: 30,
          state: 'completed',
          frames: [{ kind: 'text', role: 'assistant', frameId: 'f30', text: 'live tail body' }],
        },
      ],
      contentRefs: [
        {
          source: { kind: 'turn', id: 't22' },
          revision: 'r1',
          path: ['steps'],
          kind: 'array',
          offset: 30,
          total: 31,
          direction: 'backward',
        },
      ],
    };
    const turn23: TranscriptTurn = {
      kind: 'turn',
      turnId: 't23',
      ordinal: 23,
      state: 'completed',
      origin: { kind: 'user' },
      prompt: 'turn 23',
      steps: [],
    };
    const current = emptySnapshot({
      items: [
        liveTurn22,
        turn23,
        {
          kind: 'taskref',
          refId: 'ref-a',
          taskId: 'a',
          at: '2026-11-10T05:01:00.000Z',
        },
      ],
      hasMoreOlder: true,
    });
    const older = {
      items: [
        {
          kind: 'taskref' as const,
          refId: 'ref-a',
          taskId: 'a',
          at: '2026-11-10T05:11:10.000Z',
        },
        {
          kind: 'turn' as const,
          turnId: 't22',
          ordinal: 22,
          startedAt: '2026-11-10T05:04:00.000Z',
          state: 'completed' as const,
          origin: { kind: 'user' as const },
          prompt: 'recovered opening prompt',
          steps: [],
        },
      ],
      attachments: [],
      hasMoreOlder: true,
    };

    const once = placeWindowPage(current, older);
    const twice = placeWindowPage(once, older);
    const ids = (snapshot: AgentTranscriptSnapshot) =>
      snapshot.items.map((item) => (item.kind === 'turn' ? item.turnId : item.kind === 'taskref' ? item.refId : item.markerId));

    expect(ids(once)).toEqual(['ref-a', 't22', 't23']);
    expect(ids(twice)).toEqual(['ref-a', 't22', 't23']);
    expect(twice.items).toEqual(once.items);

    const relocatedRef = once.items[0];
    expect(relocatedRef).toMatchObject({
      kind: 'taskref',
      refId: 'ref-a',
      at: '2026-11-10T05:01:00.000Z',
    });
    const mergedT22 = once.items[1];
    expect(mergedT22).toMatchObject({
      kind: 'turn',
      turnId: 't22',
      prompt: 'recovered opening prompt',
      startedAt: '2026-11-10T05:04:00.000Z',
    });
    if (mergedT22?.kind === 'turn') {
      expect(mergedT22.steps).toBe(liveTurn22.steps);
      expect(mergedT22.contentRefs).toEqual(liveTurn22.contentRefs);
    }

    const mkTurn = (n: number): TranscriptTurn => ({
      kind: 'turn',
      turnId: `t${n}`,
      ordinal: n,
      state: 'completed',
      origin: { kind: 'user' },
      steps: [],
    });
    for (const [resident, page, expected] of [
      [[21, 23, 24], [22, 24], ['t21', 't22', 't23', 't24']],
      [[21, 23, 25, 26], [22, 24, 26], ['t21', 't22', 't23', 't24', 't25', 't26']],
      [[21, 23, 25, 26], [22, 24], ['t21', 't22', 't23', 't24', 't25', 't26']],
    ] as const) {
      const residentSnap = emptySnapshot({ items: resident.map(mkTurn), hasMoreOlder: true });
      const pageSnap = { items: page.map(mkTurn), attachments: [], hasMoreOlder: true };
      const mergedOnce = placeWindowPage(residentSnap, pageSnap);
      const mergedTwice = placeWindowPage(mergedOnce, pageSnap);
      expect(ids(mergedOnce)).toEqual(expected);
      expect(ids(mergedTwice)).toEqual(expected);
    }
  });

  it('places unanchored subagent cards at their dispatch time within a windowed turn instead of after later messages and endings', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'turn',
            turnId: 't25',
            ordinal: 25,
            state: 'completed',
            origin: { kind: 'user' },
            prompt: 'coordinate rollout',
            startedAt: '2026-11-10T05:22:24.000Z',
            endedAt: '2026-11-10T05:32:56.000Z',
            contentRefs: [
              {
                source: { kind: 'turn', id: 't25' },
                path: ['steps'],
                kind: 'array',
                direction: 'backward',
                offset: 30,
                total: 34,
                revision: 'rev-t25',
              },
            ],
            steps: [
              {
                kind: 'step',
                stepId: 's30',
                turnId: 't25',
                ordinal: 30,
                state: 'completed',
                startedAt: '2026-11-10T05:31:00.000Z',
                endedAt: '2026-11-10T05:31:20.000Z',
                frames: [
                  {
                    kind: 'tool',
                    frameId: 'f30',
                    toolCallId: 'call_read_late',
                    name: 'Read',
                    state: 'done',
                    input: { path: '/example.txt' },
                    startedAt: '2026-11-10T05:31:18.000Z',
                  },
                ],
              },
              {
                kind: 'step',
                stepId: 's31',
                turnId: 't25',
                ordinal: 31,
                state: 'completed',
                startedAt: '2026-11-10T05:32:11.000Z',
                endedAt: '2026-11-10T05:32:56.000Z',
                frames: [
                  {
                    kind: 'text',
                    frameId: 'f-peer-msg',
                    role: 'user',
                    text: 'status update from child',
                    part: {
                      partId: 'msg-child',
                      messageId: 'msg-child',
                      revision: 0,
                      provenance: { source: 'engine' },
                    },
                    origin: { kind: 'agent_message', senderAgentId: 'agent-99' },
                  },
                ],
              },
            ],
          },
          {
            kind: 'taskref',
            refId: 'ref-run-early',
            taskId: 'task-run-early',
            at: '2026-11-10T05:28:49.000Z',
          },
        ],
        tasks: [
          {
            taskId: 'task-run-early',
            kind: 'subagent',
            state: 'failed',
            detached: true,
            ownerTurnId: 25,
            parentToolCallId: 'call_trimmed_agentrun',
            agentId: 'agent-44',
            name: 'media_worker',
            outputTail: '',
            startedAt: '2026-11-10T05:28:49.000Z',
            endedAt: '2026-11-10T05:32:43.000Z',
            error: 'origin_authentication_failed',
          },
        ],
      }),
    );

    const ids = projected.blocks.map((block) => block.id);
    const openingIndex = ids.indexOf('user-agent-turn-t25-prompt');
    const cardIndex = ids.indexOf('subagent-agent-44');
    const spawnedIndex = ids.indexOf('subagent-event-agent-44-spawned-task-run-early');
    const lateReadIndex = ids.indexOf('tool-call_read_late');
    const childMsgIndex = ids.indexOf('user-msg-child');
    const failedEventIndex = ids.indexOf('subagent-event-agent-44-failed-task-run-early');

    expect(openingIndex).toBeGreaterThanOrEqual(0);
    expect(cardIndex).toBeGreaterThan(openingIndex);
    expect(spawnedIndex).toBe(cardIndex + 1);
    expect(cardIndex).toBeLessThan(lateReadIndex);
    expect(lateReadIndex).toBeLessThan(childMsgIndex);
    expect(childMsgIndex).toBeLessThan(failedEventIndex);
  });

  it('anchors Agent entries on the real tool frame agentRefs', () => {
    const snapshots = new Map([
      [
        'main',
        {
          items: [
            {
              kind: 'turn' as const,
              turnId: 't1',
              ordinal: 1,
              state: 'running' as const,
              origin: { kind: 'user' as const },
              steps: [
                {
                  kind: 'step' as const,
                  stepId: 't1.1',
                  turnId: 't1',
                  ordinal: 1,
                  state: 'running' as const,
                  frames: [
                    {
                      kind: 'tool' as const,
                      frameId: 'spawn',
                      toolCallId: 'tc-agent',
                      name: 'Agent',
                      state: 'running' as const,
                      agentRefs: [{ agentId: 'child-1', role: 'child' as const }],
                    },
                  ],
                },
              ],
            },
          ],
          tasks: [
            {
              taskId: 'task-1',
              kind: 'subagent' as const,
              state: 'running' as const,
              detached: false,
              name: 'smoke_explore',
              agentId: 'child-1',
              outputTail: '',
            },
          ],
          interactions: [],
          attachments: [],
          todos: [],
          prompts: [],
          meta: {},
        },
      ],
    ]);
    const live = liveSourcesFromAgentSnapshots(snapshots);
    expect(live).toEqual([
      expect.objectContaining({
        subagentId: 'child-1',
        parentAgentId: 'main',
        name: 'smoke_explore',
        parentToolCallId: 'tc-agent',
        status: 'running',
      }),
    ]);
    const forest = sessionAgentForestFromAgentSnapshots(snapshots, [
      compactSnapshotSubagent({
        id: 'child-1',
        agent_id: 'child-1',
        model: 'provider/kimi-for-coding',
        thinking_effort: 'high',
        tool_call_count: 7,
        label: 'research',
      }),
      compactSnapshotSubagent({
        id: 'ghost-child',
        agent_id: 'ghost-child',
        model: 'provider/should-not-appear',
        tool_call_count: 9,
      }),
    ]);
    expect(forest.byId['child-1']).toMatchObject({
      name: 'smoke_explore',
      model: 'provider/kimi-for-coding',
      thinkingEffort: 'high',
      toolCallCount: 7,
      label: 'research',
    });
    expect(forest.byId['ghost-child']).toBeUndefined();
  });

  it('keeps a resumed child visible before its new task reaches the main transcript without reviving retained ghosts', () => {
    const previous = compactSnapshotSubagent({
      id: CHILD_AGENT_ID,
      parent_agent_id: 'main',
      status: 'completed',
      subagent_phase: 'completed',
      live: false,
      model: 'provider/kimi-for-coding',
      started_at: FIXED_AT_1,
      completed_at: FIXED_AT_2,
    });
    expect(sessionAgentForestFromAgentSnapshots(new Map(), [previous]).byId[CHILD_AGENT_ID]).toMatchObject({
      status: 'completed',
      model: 'provider/kimi-for-coding',
      endedAt: FIXED_AT_2,
    });

    const snapshots = new Map<string, AgentTranscriptSnapshot>([['main', emptySnapshot()]]);
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [previous]).byId[CHILD_AGENT_ID]).toBeUndefined();
    const refreshingUntil = new Date(Date.now() + 120_000).toISOString();
    const refreshing = { ...previous, live: undefined, refreshing: true, refreshing_until: refreshingUntil };
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [refreshing]).byId[CHILD_AGENT_ID]).toMatchObject({
      status: 'completed', refreshing: true, refreshingUntil,
      model: 'provider/kimi-for-coding', endedAt: FIXED_AT_2,
    });
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [{ ...refreshing, live: false }]).byId[CHILD_AGENT_ID]).toBeUndefined();
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [{
      ...refreshing, refreshing_until: new Date(Date.now() - 1).toISOString(),
    }]).byId[CHILD_AGENT_ID]).toBeUndefined();

    const previousTask = emptySnapshot({
      tasks: [{
        taskId: 'task-previous', kind: 'subagent', state: 'completed', detached: true,
        agentId: CHILD_AGENT_ID, startedAt: FIXED_AT_1, endedAt: FIXED_AT_2, outputTail: '',
      }],
    });
    snapshots.set('main', previousTask);
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [refreshing]).byId[CHILD_AGENT_ID]).toMatchObject({
      status: 'completed', refreshing: true, endedAt: FIXED_AT_2,
    });
    snapshots.set('main', emptySnapshot());

    const resumedAt = '2026-01-01T00:00:03.000Z';
    const resumed = {
      ...previous,
      status: 'running' as const,
      subagent_phase: 'working' as const,
      live: undefined,
      started_at: resumedAt,
      completed_at: undefined,
    };
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [resumed]).byId[CHILD_AGENT_ID]).toMatchObject({
      status: 'running',
      busy: true,
      model: 'provider/kimi-for-coding',
      startedAt: resumedAt,
      endedAt: undefined,
    });
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [{
      ...resumed, refreshing: true, refreshing_until: refreshingUntil,
    }]).byId[CHILD_AGENT_ID]).toMatchObject({
      status: 'running', refreshing: true, refreshingUntil,
    });
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [{ ...resumed, live: false }]).byId[CHILD_AGENT_ID]).toBeUndefined();

    snapshots.set('main', emptySnapshot({
      tasks: [{
        taskId: 'task-resumed',
        kind: 'subagent',
        state: 'completed',
        detached: true,
        agentId: CHILD_AGENT_ID,
        startedAt: resumedAt,
        endedAt: '2026-01-01T00:00:04.000Z',
        outputTail: '',
      }],
    }));
    const completedAt = '2026-01-01T00:00:04.000Z';
    const completed = {
      ...resumed,
      status: 'completed' as const,
      subagent_phase: 'completed' as const,
      completed_at: completedAt,
    };
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [completed]).byId[CHILD_AGENT_ID]).toMatchObject({
      status: 'completed',
      refreshing: undefined,
      model: 'provider/kimi-for-coding',
      endedAt: completedAt,
    });
  });

  it('carries a child snapshot full-history count through the forest without requiring agent meta', () => {
    const main = applyOpsToSnapshot(emptySnapshot(), spawnChildOps());
    const snapshots = new Map<string, AgentTranscriptSnapshot>([
      ['main', main],
      [CHILD_AGENT_ID, emptySnapshot({ toolCallCount: 7, hasMoreOlder: true })],
    ]);
    expect(liveSourcesFromAgentSnapshots(snapshots).find((entry) => entry.subagentId === CHILD_AGENT_ID)).toMatchObject({
      toolCallCount: 7,
      toolCallCountKnown: true,
    });
    expect(sessionAgentForestFromAgentSnapshots(snapshots).byId[CHILD_AGENT_ID]).toMatchObject({
      toolCallCount: 7,
      toolCallCountKnown: true,
    });
  });

  it('overlays snapshot.subagents onto live sources without inventing missing counts', () => {
    const overlaid = overlayLiveSourcesWithSnapshotSubagents(
      [
        {
          subagentId: 'child-1',
          parentAgentId: 'main',
          name: 'child-1',
          status: 'completed',
          toolCallCount: 0,
        },
      ],
      [
        compactSnapshotSubagent({
          id: 'child-1',
          description: 'Inspect the protocol',
          profile: 'researcher',
        }),
      ],
    );
    expect(overlaid).toEqual([
      expect.objectContaining({
        subagentId: 'child-1',
        model: undefined,
        thinkingEffort: undefined,
        toolCallCount: 0,
        name: 'Inspect the protocol',
      }),
    ]);
  });

  it('preserves immutable birth through the live-source snapshot overlay', () => {
    const source = { subagentId: CHILD_AGENT_ID, name: CHILD_AGENT_ID, status: 'running', startedAt: FIXED_AT_2 };
    const row = compactSnapshotSubagent({ id: CHILD_AGENT_ID, created_at: FIXED_AT, started_at: FIXED_AT_2 });
    const fallback = overlayLiveSourcesWithSnapshotSubagents([source], [row]);
    expect(fallback[0]).toMatchObject({ createdAt: FIXED_AT, startedAt: FIXED_AT_2 });
    expect(buildAgentForest(fallback).byId[CHILD_AGENT_ID]).toMatchObject({
      createdAt: FIXED_AT, startedAt: FIXED_AT_2,
    });

    const knownSource = { ...source, createdAt: FIXED_AT_1 };
    for (const created_at of [FIXED_AT, undefined]) {
      const overlaid = overlayLiveSourcesWithSnapshotSubagents([knownSource], [{ ...row, created_at }]);
      expect(overlaid[0]).toMatchObject({ createdAt: FIXED_AT_1, startedAt: FIXED_AT_2 });
      expect(buildAgentForest(overlaid).byId[CHILD_AGENT_ID]?.createdAt).toBe(FIXED_AT_1);
    }
    expect(overlayLiveSourcesWithSnapshotSubagents([{ ...source, createdAt: '' }], [row])[0]?.createdAt).toBe(FIXED_AT);
    const inactiveRoster = [{ agentId: CHILD_AGENT_ID, status: 'idle', statusSource: 'runtime' as const }];
    expect(buildAgentForest(fallback, inactiveRoster).byId[CHILD_AGENT_ID]).toMatchObject({
      createdAt: FIXED_AT, status: 'idle', startedAt: undefined,
    });
    expect(buildAgentForest(fallback, [{ ...inactiveRoster[0]!, createdAt: FIXED_AT_1 }])
      .byId[CHILD_AGENT_ID]?.createdAt).toBe(FIXED_AT_1);
    const legacy = overlayLiveSourcesWithSnapshotSubagents([source], [{ ...row, created_at: undefined }]);
    expect(legacy[0]).toMatchObject({ createdAt: undefined, startedAt: FIXED_AT_2 });
    expect(buildAgentForest(legacy).byId[CHILD_AGENT_ID]?.createdAt).toBeUndefined();
  });

  it('projects immutable birth from SessionView snapshots without a separate roster', () => {
    const queued = {
      ...createViewState('session_test'),
      blocks: [unknownChildBlock()],
      snapshotSubagents: [compactSnapshotSubagent({ id: CHILD_AGENT_ID, created_at: FIXED_AT, status: undefined, subagent_phase: 'queued' })],
    };
    expect(sessionAgentForest(queued).byId[CHILD_AGENT_ID]).toMatchObject({ createdAt: FIXED_AT, startedAt: undefined });
    const resumed = {
      ...queued,
      blocks: [{ ...unknownChildBlock(), status: 'running' as const, startedAt: FIXED_AT_2 }],
      snapshotSubagents: [{ ...queued.snapshotSubagents[0]!, status: 'running' as const, subagent_phase: 'working' as const, started_at: FIXED_AT_2 }],
    };
    expect(sessionAgentForest(resumed).byId[CHILD_AGENT_ID]).toMatchObject({
      createdAt: FIXED_AT, startedAt: FIXED_AT_2,
    });
    const legacy = { ...resumed, snapshotSubagents: [{ ...resumed.snapshotSubagents[0]!, created_at: undefined }] };
    expect(sessionAgentForest(legacy).byId[CHILD_AGENT_ID]).toMatchObject({
      createdAt: undefined, startedAt: FIXED_AT_2,
    });
  });

  it('projects snapshot roster rows without a live transcript block', () => {
    const state = {
      ...createViewState('session_test'),
      snapshotSubagents: [compactSnapshotSubagent({
        id: CHILD_AGENT_ID,
        parent_agent_id: 'main',
        status: 'completed',
        activity_status: 'completed',
        status_source: 'metadata',
        live: false,
        created_at: FIXED_AT,
      })],
    };
    expect(sessionAgentForest(state).byId[CHILD_AGENT_ID]).toMatchObject({
      agentId: CHILD_AGENT_ID,
      parentAgentId: 'main',
      status: 'completed',
    });
  });

  it('stops a retained snapshot row from claiming a live run in the forest', () => {
    const retained = [
      compactSnapshotSubagent({
        id: CHILD_AGENT_ID,
        agent_id: CHILD_AGENT_ID,
        status: 'running',
        subagent_phase: 'working',
        live: false,
        started_at: FIXED_AT_1,
      }),
    ];
    expect(rosterFromSnapshotSubagents(retained)[0]).toMatchObject({
      agentId: CHILD_AGENT_ID,
      status: 'running',
      startedAt: FIXED_AT_1,
      disposedAt: FIXED_AT_1,
    });

    const snapshots = new Map<string, AgentTranscriptSnapshot>([
      ['main', applyOpsToSnapshot(emptySnapshot(), spawnChildOps())],
    ]);
    const forest = sessionAgentForestFromAgentSnapshots(snapshots, retained);
    expect(forest.byId[CHILD_AGENT_ID]).toMatchObject({
      status: 'unknown',
      busy: false,
      name: 'Inspect the protocol',
    });
  });

  it('keeps a queued retained row out of the active state', () => {
    const queued = [
      compactSnapshotSubagent({
        id: CHILD_AGENT_ID,
        agent_id: CHILD_AGENT_ID,
        status: 'running',
        subagent_phase: 'queued',
        live: false,
        started_at: FIXED_AT_1,
      }),
    ];
    const snapshots = new Map<string, AgentTranscriptSnapshot>([
      ['main', applyOpsToSnapshot(emptySnapshot(), spawnChildOps())],
    ]);
    const forest = sessionAgentForestFromAgentSnapshots(snapshots, queued);
    expect(forest.byId[CHILD_AGENT_ID]).toMatchObject({ status: 'unknown', busy: false });
  });

  it('does not let a retained snapshot row promote an unknown subagent block to active', () => {
    const queued = [
      compactSnapshotSubagent({
        id: 'agent-queued',
        status: 'running',
        subagent_phase: 'queued',
        live: false,
        started_at: FIXED_AT_1,
      }),
    ];
    expect(overlaySnapshotSubagentFields([unknownChildBlock('agent-queued')], queued)[0]).toMatchObject({
      status: 'unknown',
    });

    const olderServerRow = [
      compactSnapshotSubagent({
        id: 'agent-queued',
        status: 'running',
        subagent_phase: 'queued',
        started_at: FIXED_AT_1,
      }),
    ];
    expect(
      overlaySnapshotSubagentFields([unknownChildBlock('agent-queued')], olderServerRow)[0],
    ).toMatchObject({ status: 'running' });
  });

  it('preserves terminal snapshot evidence after its live scope is disposed', () => {
    const completed = [compactSnapshotSubagent({
      id: CHILD_AGENT_ID,
      status: 'completed',
      subagent_phase: 'completed',
      live: false,
      started_at: FIXED_AT_1,
      completed_at: FIXED_AT_2,
      output_preview: 'finished before disposal',
    })];
    expect(overlaySnapshotSubagentFields([unknownChildBlock()], completed)[0]).toMatchObject({
      status: 'completed',
      summary: 'finished before disposal',
    });
  });

  it('keeps a running snapshot row active when the server sends no liveness field', () => {
    const olderServerRow = [
      compactSnapshotSubagent({
        id: CHILD_AGENT_ID,
        agent_id: CHILD_AGENT_ID,
        status: 'running',
        subagent_phase: 'working',
        started_at: FIXED_AT_1,
      }),
    ];
    const snapshots = new Map<string, AgentTranscriptSnapshot>([
      ['main', applyOpsToSnapshot(emptySnapshot(), spawnChildOps())],
    ]);
    expect(rosterFromSnapshotSubagents(olderServerRow)[0]?.disposedAt).toBeUndefined();
    expect(sessionAgentForestFromAgentSnapshots(snapshots, olderServerRow).byId[CHILD_AGENT_ID]).toMatchObject({
      status: 'running',
      busy: true,
    });
  });

  it('preserves detached snapshot activity without needing a materialized task', () => {
    const snapshots = new Map<string, AgentTranscriptSnapshot>([['main', emptySnapshot()]]);
    const rows = [compactSnapshotSubagent({
      id: CHILD_AGENT_ID,
      agent_id: CHILD_AGENT_ID,
      status: 'running',
      subagent_phase: 'working',
      live: true,
      run_in_background: true,
      started_at: FIXED_AT_1,
    })];
    expect(rosterFromSnapshotSubagents(rows)[0]?.detached).toBe(true);
    expect(sessionAgentForestFromAgentSnapshots(snapshots, rows).byId[CHILD_AGENT_ID]).toMatchObject({
      status: 'background', busy: true,
    });
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [{ ...rows[0]!, live: false }]).byId[CHILD_AGENT_ID]).toBeUndefined();
  });

  it.each(['running', 'suspended'] as const)('keeps a runtime %s child busy before its transcript catches up', (activityStatus) => {
    const snapshots = new Map<string, AgentTranscriptSnapshot>([
      ['main', emptySnapshot()],
      [CHILD_AGENT_ID, emptySnapshot({ meta: { agent: { phase: { kind: 'idle' } } } })],
    ]);
    const row = compactSnapshotSubagent({
      id: CHILD_AGENT_ID, agent_id: CHILD_AGENT_ID, parent_agent_id: 'main',
      status: 'running', activity_status: activityStatus, status_source: 'runtime', live: true,
      started_at: FIXED_AT_1, subagent_phase: activityStatus === 'suspended' ? 'suspended' : 'working',
    });
    const forest = sessionAgentForestFromAgentSnapshots(snapshots, [row]);
    expect(forest.byId[CHILD_AGENT_ID]).toMatchObject({ status: activityStatus, busy: true });
    expect(forest.byId['main']?.busy).toBe(false);
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [{ ...row, run_in_background: true }]).byId[CHILD_AGENT_ID])
      .toMatchObject({ status: activityStatus === 'running' ? 'background' : 'suspended', busy: true });
    for (const status of ['idle', 'completed', 'failed', 'cancelled'] as const) {
      expect(sessionAgentForestFromAgentSnapshots(snapshots, [{ ...row,
        status: status === 'idle' ? 'running' : status, activity_status: status,
        completed_at: FIXED_AT_2, subagent_phase: undefined,
      }]).byId[CHILD_AGENT_ID]).toMatchObject({ status, busy: false });
    }
  });

  it('keeps durable task completion over cold identity-only metadata without locking a later run', () => {
    const snapshots = new Map<string, AgentTranscriptSnapshot>([['main', emptySnapshot({ tasks: [{
      taskId: 'completed-dispatch', kind: 'subagent', state: 'completed', detached: true,
      agentId: CHILD_AGENT_ID, description: 'Inspect the protocol', outputTail: '',
      startedAt: FIXED_AT_1, endedAt: FIXED_AT_2,
    }] })]]);
    const row = compactSnapshotSubagent({
      id: CHILD_AGENT_ID, agent_id: CHILD_AGENT_ID, status: 'running',
      activity_status: 'unknown', status_source: 'metadata', live: false,
    });
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [row]).byId[CHILD_AGENT_ID]).toMatchObject({
      status: 'completed', busy: false,
    });
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [{ ...row,
      activity_status: 'running', status_source: 'runtime', live: true,
      subagent_phase: 'queued', run_in_background: true,
      started_at: '2026-01-01T00:00:03.000Z',
    }]).byId[CHILD_AGENT_ID]).toMatchObject({ status: 'background', busy: true });
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [{ ...row,
      activity_status: 'idle', status_source: 'runtime', live: true,
    }]).byId[CHILD_AGENT_ID]).toMatchObject({ status: 'idle', busy: false });
  });

  it('lets current runtime idle outrank a running subagent dispatch task', () => {
    const running = emptySnapshot({
      meta: { agent: { phase: { kind: 'idle' } } },
      tasks: [{
        taskId: 'subagent-dispatch', kind: 'subagent', state: 'running', detached: false,
        agentId: 'agent-38', description: 'delegated work', outputTail: '', startedAt: FIXED_AT_1,
      }],
    });
    const idle = compactSnapshotSubagent({
      id: 'agent-38', agent_id: 'agent-38', status: 'running', activity_status: 'idle',
      status_source: 'runtime', live: true, started_at: FIXED_AT_1,
    });
    expect(sessionAgentForestFromAgentSnapshots(new Map([['main', running]]), [idle]).byId['agent-38']).toMatchObject({
      status: 'idle', busy: false,
    });
  });

  it('keeps a finite background task busy when the runtime row is idle', () => {
    const running = emptySnapshot({
      meta: { agent: { phase: { kind: 'idle' } } },
      tasks: [{
        taskId: 'finite-shell', kind: 'shell', state: 'running', detached: true,
        description: 'bounded job', outputTail: '', startedAt: FIXED_AT_2,
      }],
    });
    const idle = compactSnapshotSubagent({
      id: 'agent-38', agent_id: 'agent-38', status: 'running',
      activity_status: 'idle', status_source: 'runtime', live: true, started_at: FIXED_AT_1,
    });
    expect(sessionAgentForestFromAgentSnapshots(new Map([['agent-38', running]]), [idle]).byId['agent-38']).toMatchObject({
      status: 'background', busy: true,
    });
    const finished = emptySnapshot({
      meta: { agent: { phase: { kind: 'idle' } } },
      tasks: [{
        taskId: 'finite-shell', kind: 'shell', state: 'completed', detached: true,
        description: 'bounded job', outputTail: '', startedAt: FIXED_AT_1, endedAt: FIXED_AT_2,
      }],
    });
    expect(sessionAgentForestFromAgentSnapshots(new Map([['agent-38', finished]]), [idle]).byId['agent-38']).toMatchObject({
      status: 'idle', busy: false,
    });
  });

  it('does not let a pre-launch runtime idle row overwrite the newer detached task', () => {
    const startedAt = '2026-01-01T00:00:03.000Z';
    const snapshots = new Map<string, AgentTranscriptSnapshot>([['main', emptySnapshot({ tasks: [{
      taskId: 'new-dispatch', kind: 'subagent', state: 'running', detached: true,
      agentId: CHILD_AGENT_ID, description: 'Inspect the protocol', outputTail: '', startedAt,
    }] })]]);
    const row = compactSnapshotSubagent({
      id: CHILD_AGENT_ID, agent_id: CHILD_AGENT_ID, status: 'running',
      activity_status: 'idle', status_source: 'runtime', live: true, started_at: FIXED_AT_2,
    });
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [row]).byId[CHILD_AGENT_ID]).toMatchObject({
      status: 'background', busy: true,
    });
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [{ ...row,
      started_at: startedAt, completed_at: '2026-01-01T00:00:04.000Z',
    }]).byId[CHILD_AGENT_ID]).toMatchObject({ status: 'idle', busy: false });
  });

  it('lets a run that starts after the retained row revive the forest node', () => {
    const snapshots = new Map<string, AgentTranscriptSnapshot>([
      [
        'main',
        applyOpsToSnapshot(emptySnapshot(), [
          ...spawnChildOps(),
          {
            op: 'task.upsert',
            task: {
              taskId: `task-${CHILD_AGENT_ID}`,
              kind: 'subagent',
              state: 'running',
              detached: false,
              description: 'Inspect the protocol',
              agentId: CHILD_AGENT_ID,
              outputTail: '',
              startedAt: FIXED_AT_2,
            },
          },
        ]),
      ],
    ]);
    const retained = [
      compactSnapshotSubagent({
        id: CHILD_AGENT_ID,
        agent_id: CHILD_AGENT_ID,
        status: 'running',
        subagent_phase: 'working',
        live: false,
        started_at: FIXED_AT_1,
      }),
    ];

    const sources = overlayLiveSourcesWithSnapshotSubagents(
      liveSourcesFromAgentSnapshots(snapshots),
      retained,
    );
    const child = sources.find((entry) => entry.subagentId === CHILD_AGENT_ID);
    expect(child).toMatchObject({ startedAt: FIXED_AT_2, disposedAt: FIXED_AT_1 });
    expect(sessionAgentForestFromAgentSnapshots(snapshots, retained).byId[CHILD_AGENT_ID]).toMatchObject({
      status: 'running',
      busy: true,
      startedAt: FIXED_AT_2,
    });
  });
});

describe('transcript response selectors', () => {
  it('uses REST tool-call aggregates without losing visible tool blocks', () => {
    const blocks: ToolBlock[] = [
      {
        kind: 'tool',
        id: 'tool-1',
        toolCallId: 'call-1',
        name: 'Bash',
        argsText: '',
        args: {},
        display: undefined,
        description: undefined,
        status: 'done',
        output: undefined,
        isError: undefined,
        durationMs: undefined,
        progressText: undefined,
      },
    ];
    const response: AgentTranscriptResponse = {
      agent_id: 'main',
      items: [],
      has_more: true,
      tool_call_count: 5,
    };
    const supplied = agentTranscriptPageFromResponse(response, blocks);
    expect(supplied.toolCallCount).toBe(5);
    expect(supplied.toolCallCountKnown).toBe(true);

    const absent = agentTranscriptPageFromResponse({ ...response, tool_call_count: undefined }, blocks);
    expect(absent.toolCallCount).toBe(1);
    expect(absent.toolCallCountKnown).toBe(false);

    const oldestPage = agentTranscriptPageFromResponse(
      { ...response, has_more: false, tool_call_count: undefined },
      [],
    );
    expect(oldestPage.toolCallCount).toBe(0);
    expect(oldestPage.toolCallCountKnown).toBe(false);
    const knownZero = agentTranscriptPageFromResponse({ ...response, has_more: false, tool_call_count: 0 }, []);
    expect(knownZero.toolCallCountKnown).toBe(true);
  });
});

describe('subagent invocation details', () => {
  const prompt = `  Inspect the complete input.\n${'detail '.repeat(700)}\nDo not trim.  `;
  const advisory = {
    version: 1,
    code: 'effort_pin_overridden',
    dimension: 'thinking_effort',
    ruleSource: 'profile:reviewer.thinking_effort',
    ruleValue: 'low',
    requestedValue: 'high',
    effectiveValue: 'high',
    valueSource: 'dispatch-explicit',
    message: 'Keep the explicitly requested effort.',
  };
  const runOutput = `task_id: task_detail\nagent_id: agent_detail\nactual_profile: reviewer\nbinding_advisories: ${JSON.stringify([advisory])}\nstatus: completed\n\n[summary]\nStanding directives in effect: legacy receipt text\n${prompt}`;
  const calls = [
    { name: 'AgentRun', args: { profile: 'reviewer', name: 'detail_child', model_alias: 'large-model', effort: 'high', background: true, prompt, description: 'Inspect detail' }, output: runOutput },
    { name: 'AgentRun', args: { resume: 'agent_detail', model_alias: 'large-model', effort: 'high', background: false, prompt, description: 'Resume detail' }, output: runOutput },
    { name: 'AgentSend', args: { target: 'agent_detail', message: prompt }, output: JSON.stringify({ message_id: 'message_detail', status: 'queued', resumed: false, deduplicated: false, target: { task_name: 'detail_child', agent_id: 'agent_detail' } }) },
    { name: 'AgentList', args: { include_finished: true }, output: JSON.stringify({ agents: [{ agent_id: 'agent_detail', name: 'detail_child', profile: 'reviewer', status: 'completed' }] }) },
  ];

  it.each(calls)('retains complete $name input and output independently of the agent card', ({ name, args, output }) => {
    const inputText = JSON.stringify(args, null, 2);
    const blocks = agentTranscriptToBlocks({
      agent_id: 'main',
      items: [{
        kind: 'turn', turnId: 't-detail', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [{
          kind: 'step', stepId: 't-detail.1', turnId: 't-detail', ordinal: 1, state: 'completed', frames: [{
            kind: 'tool', frameId: 'f-detail', toolCallId: 'call_detail', name, state: 'done',
            input: args, inputText, output,
            agentRefs: name === 'AgentRun' ? [{ agentId: 'agent_detail', role: 'child' }] : undefined,
          }],
        }],
      }],
    });
    const tool = blocks.find((block) => block.kind === 'tool');
    expect(tool).toMatchObject({ toolCallId: 'call_detail', name, argsText: inputText, args, output });
    if (name === 'AgentRun') {
      const card = blocks.find((block) => block.kind === 'subagent');
      expect(card).toMatchObject({ subagentId: 'agent_detail', parentToolCallId: 'call_detail' });
    }
  });
});

describe('transcript projection cache', () => {
  it('reuses blocks projected from unchanged settled transcript items', () => {
    const item: AgentTranscriptSnapshot['items'][number] = {
      kind: 'turn',
      turnId: 't-cache',
      ordinal: 1,
      state: 'completed',
      origin: { kind: 'user' },
      prompt: 'cached prompt',
      startedAt: FIXED_AT,
      endedAt: FIXED_AT_2,
      steps: [
        {
          kind: 'step',
          stepId: 't-cache.1',
          turnId: 't-cache',
          ordinal: 1,
          state: 'completed',
          frames: [
            { kind: 'text', frameId: 'f-cache', role: 'assistant', text: 'cached answer' },
          ],
        },
      ],
    };

    const first = agentTranscriptToBlocks({ agent_id: 'main', items: [item] });
    const second = agentTranscriptToBlocks({ agent_id: 'main', items: [item] });

    expect(second).not.toBe(first);
    expect(second).toHaveLength(first.length);
    for (let index = 0; index < first.length; index += 1) {
      expect(second[index]).toBe(first[index]);
    }
  });

  it('reprojects attachment-bearing items when attachment metadata changes', () => {
    const item = {
      kind: 'turn' as const,
      turnId: 't-media',
      ordinal: 1,
      state: 'completed' as const,
      origin: { kind: 'user' as const },
      prompt: 'see attachment',
      attachmentIds: ['att-1'],
      startedAt: FIXED_AT,
      steps: [],
    };
    const first = agentTranscriptToBlocks({
      agent_id: 'main',
      items: [item],
      attachments: [
        { attachmentId: 'att-1', mediaType: 'image/png', source: { kind: 'url', url: 'https://example.com/one.png' } },
      ],
    });
    const second = agentTranscriptToBlocks({
      agent_id: 'main',
      items: [item],
      attachments: [
        { attachmentId: 'att-1', mediaType: 'image/png', source: { kind: 'url', url: 'https://example.com/two.png' } },
      ],
    });

    expect(first[0]).toMatchObject({ kind: 'user', media: [{ url: 'https://example.com/one.png' }] });
    expect(second[0]).toMatchObject({ kind: 'user', media: [{ url: 'https://example.com/two.png' }] });
    expect(second[0]).not.toBe(first[0]);
  });

  it('routes history attachments with blobrefs through agent-scoped session media', () => {
    const hash = 'a'.repeat(64);
    const items = [{
      kind: 'turn' as const, turnId: 't-media-blob', ordinal: 1, state: 'completed' as const,
      origin: { kind: 'user' as const }, prompt: 'see image', attachmentIds: ['att-blob'],
      startedAt: FIXED_AT, steps: [],
    }];
    const blocks = agentTranscriptToBlocks({
      agent_id: 'main', items,
      attachments: [{ attachmentId: 'att-blob', mediaType: 'image/*', source: { kind: 'url', url: `blobref:image/png;${hash}` } }],
    });
    expect(blocks.find((block) => block.kind === 'user')).toMatchObject({
      media: [{ kind: 'image', blobHash: hash, mime: 'image/png', fileId: `blobref:main:${hash}` }],
    });
  });

  it('carries a tool result\'s canonical attachments into the tool block media', () => {
    const items = [{
      kind: 'turn' as const, turnId: 't-tool-media', ordinal: 1, state: 'completed' as const,
      origin: { kind: 'user' as const }, prompt: 'make a picture',
      startedAt: FIXED_AT,
      steps: [{
        kind: 'step' as const, stepId: 't-tool-media.1', turnId: 't-tool-media', ordinal: 1, state: 'completed' as const,
        frames: [{
          kind: 'tool' as const, frameId: 'f-tool-media', toolCallId: 'call-media', name: 'external_paint',
          state: 'done' as const, output: [{ type: 'text', text: 'painted' }],
          attachmentIds: ['f-tool-media.att1'],
        }],
      }],
    }];
    const blocks = agentTranscriptToBlocks({
      agent_id: 'main', items,
      attachments: [{
        attachmentId: 'f-tool-media.att1', mediaType: 'image/png', name: 'answer.png', size: 42,
        source: { kind: 'session_media', fileId: 'f_acp_deadbeef' },
      }],
    });
    const tool = blocks.find((block) => block.kind === 'tool');
    expect(tool).toMatchObject({
      media: [{ kind: 'image', fileId: 'f_acp_deadbeef', name: 'answer.png', mime: 'image/png', size: 42 }],
    });
  });

  it('keeps a tool result attachment readable when the window omitted the entity', () => {
    const items = [{
      kind: 'turn' as const, turnId: 't-tool-media-gone', ordinal: 1, state: 'completed' as const,
      origin: { kind: 'user' as const }, prompt: 'make a picture',
      startedAt: FIXED_AT,
      steps: [{
        kind: 'step' as const, stepId: 't-tool-media-gone.1', turnId: 't-tool-media-gone', ordinal: 1, state: 'completed' as const,
        frames: [{
          kind: 'tool' as const, frameId: 'f-tool-gone', toolCallId: 'call-gone', name: 'external_paint',
          state: 'done' as const, attachmentIds: ['f-tool-gone.att1'],
        }],
      }],
    }];
    const blocks = agentTranscriptToBlocks({ agent_id: 'main', items, attachments: [] });
    const tool = blocks.find((block) => block.kind === 'tool');
    expect(tool).toMatchObject({
      media: [{ kind: 'file', detail: { agentId: 'main', attachmentId: 'f-tool-gone.att1' } }],
    });
  });

  it('leaves a tool block without result media when the frame names none', () => {
    const items = [{
      kind: 'turn' as const, turnId: 't-tool-plain', ordinal: 1, state: 'completed' as const,
      origin: { kind: 'user' as const }, prompt: 'run it',
      startedAt: FIXED_AT,
      steps: [{
        kind: 'step' as const, stepId: 't-tool-plain.1', turnId: 't-tool-plain', ordinal: 1, state: 'completed' as const,
        frames: [{
          kind: 'tool' as const, frameId: 'f-tool-plain', toolCallId: 'call-plain', name: 'Read',
          state: 'done' as const, output: 'plain output',
        }],
      }],
    }];
    const blocks = agentTranscriptToBlocks({ agent_id: 'main', items, attachments: [] });
    expect(blocks.find((block) => block.kind === 'tool')).toMatchObject({ media: undefined });
  });

  it('reprojects a settled task-backed shell when the global task entity changes', () => {    const item: AgentTranscriptSnapshot['items'][number] = {
      kind: 'turn',
      turnId: 't-task-cache',
      ordinal: 1,
      state: 'completed',
      origin: { kind: 'user' },
      prompt: 'run it',
      startedAt: FIXED_AT,
      steps: [
        {
          kind: 'step',
          stepId: 't-task-cache.1',
          turnId: 't-task-cache',
          ordinal: 1,
          state: 'completed',
          startedAt: FIXED_AT_1,
          frames: [
            {
              kind: 'tool',
              frameId: 'f-task-cache',
              toolCallId: 'command-task-cache',
              taskId: 'task-cache',
              name: 'Bash',
              state: 'done',
              input: { command: 'pwd' },
            },
          ],
        },
      ],
    };
    const task = {
      taskId: 'task-cache',
      kind: 'shell' as const,
      detached: false,
      startedAt: FIXED_AT_1,
    };
    const first = agentTranscriptToBlocks({
      agent_id: 'main',
      items: [item],
      tasks: [{ ...task, state: 'running', outputTail: 'partial' }],
    });
    const second = agentTranscriptToBlocks({
      agent_id: 'main',
      items: [item],
      tasks: [{ ...task, state: 'completed', outputTail: 'complete' }],
    });

    expect(first.find((block) => block.kind === 'shell')).toMatchObject({
      command: 'pwd',
      output: 'partial',
      done: false,
    });
    expect(second.find((block) => block.kind === 'shell')).toMatchObject({
      command: 'pwd',
      output: 'complete',
      done: true,
    });
  });

  it('retains a previously projected command when a result refresh omits the input', () => {
    const item: AgentTranscriptSnapshot['items'][number] = {
      kind: 'turn',
      turnId: 't-task-refresh',
      ordinal: 1,
      state: 'completed',
      origin: { kind: 'user' },
      startedAt: FIXED_AT,
      steps: [
        {
          kind: 'step',
          stepId: 't-task-refresh.1',
          turnId: 't-task-refresh',
          ordinal: 1,
          state: 'completed',
          frames: [
            {
              kind: 'tool',
              frameId: 'f-task-refresh',
              toolCallId: 'command-task-refresh',
              name: 'Bash',
              state: 'running',
              input: { command: 'printf retained' },
            },
          ],
        },
      ],
    };
    const initial = agentTranscriptToBlocks({ agent_id: 'main', items: [item] });
    const resultOnly = {
      ...item,
      steps: item.steps.map((step) => ({
        ...step,
        frames: step.frames.map((frame) =>
          frame.kind === 'tool'
            ? { ...frame, state: 'done' as const, input: undefined, output: 'result' }
            : frame,
        ),
      })),
    };
    const refreshed = agentTranscriptToBlocks({ agent_id: 'main', items: [resultOnly] }, initial);
    expect(refreshed.find((block) => block.kind === 'shell')).toMatchObject({
      command: 'printf retained',
      output: 'result',
      done: true,
    });
  });
});

describe('canonical product gates via projectAgentTranscriptView', () => {
  it('keeps text presentation on optimistic and queued prompt replacement', () => {
    const first = { spans: [{ start: 0, end: 5, kind: 'selection' as const, quote: 'hello' }] };
    const second = { spans: [{ start: 0, end: 5, kind: 'source' as const, quote: 'hello' }] };
    const initial = appendLocalUserMessage(createViewState('session_test'), {
      userMessageId: 'um-presentation',
      promptId: 'p-presentation',
      text: 'hello',
      createdAt: FIXED_AT,
      status: 'queued',
      content: [{ type: 'text', text: 'hello', presentation: first }],
    });
    expect(initial.blocks.find((block): block is UserBlock => block.kind === 'user')).toMatchObject({
      text: 'hello', presentation: first, queuedContent: [{ type: 'text', text: 'hello', presentation: first }],
    });
    const replaced = appendLocalUserMessage(initial, {
      userMessageId: 'um-presentation',
      promptId: 'p-presentation',
      text: 'hello',
      createdAt: FIXED_AT,
      status: 'queued',
      content: [{ type: 'text', text: 'hello', presentation: second }],
    });
    expect(replaced.blocks.find((block): block is UserBlock => block.kind === 'user')?.presentation).toEqual(second);
  });

  it.each(['queued', 'blocked'] as const)('keeps message identity and presentation in %s previews', (status) => {
    const selection = selectionCarryoverPresentation([{ quote: 'Selected requirement.', comment: 'Keep this complete note.' }], []);
    const content: Message['content'] = [{ type: 'text', text: selection.prefix + 'Read the report.', presentation: selection.presentation },
      { type: 'file', file_id: 'file-report', name: 'report.txt', media_type: 'text/plain', size: 12 }];
    const view = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({ prompts: [{
      promptId: 'p-preview', userMessageId: 'um-preview', status, content, createdAt: FIXED_AT,
    }] }));
    const block = view.blocks.find((block): block is UserBlock => block.kind === 'user')!;
    expect(block).toMatchObject(
      status === 'queued'
        ? { promptStatus: 'queued', contentSource: { kind: 'prompt', id: 'p-preview' } }
        : { promptStatus: undefined, promptOutcome: { status: 'blocked', delivered: false }, contentSource: { kind: 'prompt', id: 'p-preview' } },
    );
    const preview = status === 'queued' ? queuedPromptPreviews(view)[0]! : block;
    expect(preview).toMatchObject({ promptId: 'p-preview', userMessageId: 'um-preview', presentation: selection.presentation,
      media: [{ kind: 'file', fileId: 'file-report', name: 'report.txt', mime: 'text/plain', size: 12 }] });
    if (status === 'queued') expect(queuedPromptPreviews(view)[0]?.content).toEqual(content);
    expect(parseSelectionCarryovers(preview.text, preview.presentation)).toMatchObject({ body: 'Read the report.', annotations: [{ comment: 'Keep this complete note.' }] });
  });

  it('keeps media-only canonical messages and empty bounded frames without replacing their source', () => {
    const ref: ContentRef = { source: { kind: 'frame', id: 'f-bounded', turnId: 't-bounded', stepId: 's-bounded' },
      path: ['text'], kind: 'text', offset: 0, total: 100, revision: 'bounded-v1' };
    const view = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({
      items: [{ kind: 'turn', turnId: 't-media', ordinal: 0, state: 'completed', origin: { kind: 'user' }, prompt: '', attachmentIds: ['att-media'], steps: [] },
        { kind: 'turn', turnId: 't-bounded', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [{ kind: 'step', stepId: 's-bounded', turnId: 't-bounded', ordinal: 1, state: 'completed',
          frames: [{ kind: 'text', frameId: 'f-bounded', role: 'user', text: '', contentRefs: [ref] }] }] }],
      attachments: [{ attachmentId: 'att-media', mediaType: 'image/png', source: { kind: 'url', url: 'https://example.test/photo.png' } }],
    }));
    const users = view.blocks.filter((block): block is UserBlock => block.kind === 'user');
    expect(users).toHaveLength(2);
    expect(users[0]).toMatchObject({ text: '', contentSource: { kind: 'turn', id: 't-media' }, media: [{ kind: 'image', url: 'https://example.test/photo.png' }] });
    expect(users[1]).toMatchObject({ text: '', contentSource: ref.source });
  });

  it('does not let a media-only turn shell suppress its canonical user frame', () => {
    const view = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({ items: [{
      kind: 'turn', turnId: 't-frame', ordinal: 0, state: 'completed', prompt: '', attachmentIds: ['att-frame'],
      origin: { kind: 'user', payload: { userMessageId: 'um-frame' } }, steps: [{
        kind: 'step', stepId: 's-frame', turnId: 't-frame', ordinal: 1, state: 'completed', frames: [{
          kind: 'text', frameId: 'f-frame', role: 'user', text: 'Frame-owned message.', attachmentIds: ['att-frame'],
          part: { partId: 'part-frame', messageId: 'um-frame', revision: 1, provenance: { source: 'engine' } },
        }],
      }],
    }], attachments: [{ attachmentId: 'att-frame', mediaType: 'image/png', source: { kind: 'url', url: 'https://example.test/photo.png' } }] }));
    const users = view.blocks.filter((block): block is UserBlock => block.kind === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ text: 'Frame-owned message.', contentSource: { kind: 'frame', id: 'f-frame', turnId: 't-frame', stepId: 's-frame' }, media: [{ kind: 'image', url: 'https://example.test/photo.png' }] });
  });

  it('projects attachment presentation spans into queue media and contentless turn/frame user blocks', () => {
    const attachment = { path: '/repo/notes.txt', name: 'notes.txt', mime: 'text/plain', size: 12 };
    const presentation = { spans: [{ start: 0, end: 4, kind: 'attachment' as const, attachment }] };
    const projectedContent = projectMessageContent([{ type: 'text', text: 'open', presentation }]);
    expect(projectedContent.media).toEqual([{ kind: 'file', ...attachment }]);
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({
      items: [{
        kind: 'turn', turnId: 't-attachment', ordinal: 0, state: 'completed', origin: { kind: 'user' },
        prompt: 'open', presentation,
        steps: [{
          kind: 'step', stepId: 's-attachment', turnId: 't-attachment', ordinal: 1, state: 'completed',
          frames: [{ kind: 'text', frameId: 'f-attachment', role: 'user', text: 'frame', presentation }],
        }],
      }],
    }));
    const users = projected.blocks.filter((block): block is UserBlock => block.kind === 'user');
    expect(users.map((block) => block.media)).toEqual([[{ kind: 'file', ...attachment }], [{ kind: 'file', ...attachment }]]);
  });

  it('deduplicates attachment presentation spans against structured image media across direct, compressed, inline, and deferred forms', () => {
    const notice = {
      path: 'C:\\Users\\example\\.kiki\\sessions\\s1\\attachments\\f_123-image.png',
      name: 'image.png',
      mime: 'image/png',
      size: 157622,
    };
    const noticeText = `Attached file "image.png" (image/png, 157622 bytes): ${notice.path} — open it with the Read tool`;
    const presentation = {
      spans: [{ start: 0, end: noticeText.length, kind: 'attachment' as const, attachment: notice }],
    };

    const contentProjection = projectMessageContent([
      { type: 'text', text: noticeText, presentation },
      { type: 'image', name: 'image.png', source: { kind: 'url', url: 'kimi-file://f_123' } },
    ]);
    expect(contentProjection.media).toEqual([
      { kind: 'image', fileId: 'f_123', name: 'image.png', mime: 'image/png', size: 157622 },
    ]);

    const compressedProjection = projectMessageContent([
      { type: 'text', text: noticeText, presentation },
      { type: 'image', name: 'image.jpg', source: { kind: 'url', url: 'kimi-file://f_compressed' } },
    ]);
    expect(compressedProjection.media).toEqual([
      { kind: 'image', fileId: 'f_compressed', originalFileId: 'f_123', name: 'image.jpg', mime: 'image/png', size: 157622 },
    ]);

    const inlineFileId = `inline:main:dDEuYXR0MQ:${'a'.repeat(64)}`;
    const inlineView = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({
      items: [{
        kind: 'turn',
        turnId: 't-inline',
        ordinal: 0,
        state: 'completed',
        origin: { kind: 'user' },
        prompt: noticeText,
        presentation,
        attachmentIds: ['t-inline.att1'],
        steps: [],
      }],
      attachments: [{
        attachmentId: 't-inline.att1',
        mediaType: 'image/*',
        name: 'image.png',
        source: { kind: 'session_media', fileId: inlineFileId },
      }],
    }));
    const inlineUser = inlineView.blocks.find((block): block is UserBlock => block.kind === 'user');
    expect(inlineUser?.media).toEqual([
      { kind: 'image', fileId: inlineFileId, originalFileId: 'f_123', name: 'image.png', mime: 'image/png', size: 157622 },
    ]);

    const deferredView = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({
      items: [{
        kind: 'turn',
        turnId: 't-deferred',
        ordinal: 0,
        state: 'completed',
        origin: { kind: 'user' },
        prompt: noticeText,
        presentation,
        attachmentIds: ['t-deferred.att1'],
        steps: [],
      }],
    }));
    const deferredUser = deferredView.blocks.find((block): block is UserBlock => block.kind === 'user');
    expect(deferredUser?.media).toEqual([
      { kind: 'image', name: 'image.png', mime: 'image/png', size: 157622, detail: { agentId: 'main', attachmentId: 't-deferred.att1' } },
    ]);
  });

  it('preserves multiple distinct images and standalone PDF uploads alongside images in the same message', () => {
    const firstNotice = { path: '/sessions/s1/attachments/f_1-shot.png', name: 'shot.png', mime: 'image/png', size: 100 };
    const secondNotice = { path: '/sessions/s1/attachments/f_2-shot.png', name: 'shot.png', mime: 'image/png', size: 200 };
    const pdfNotice = { path: '/sessions/s1/attachments/f_3-spec.pdf', name: 'spec.pdf', mime: 'application/pdf', size: 4096 };
    const text = 'notice1\nnotice2\nnotice3';
    const presentation = {
      spans: [
        { start: 0, end: 7, kind: 'attachment' as const, attachment: firstNotice },
        { start: 8, end: 15, kind: 'attachment' as const, attachment: secondNotice },
        { start: 16, end: 23, kind: 'attachment' as const, attachment: pdfNotice },
      ],
    };
    const projected = projectMessageContent([
      { type: 'text', text: 'notice1', presentation: { spans: [{ start: 0, end: 7, kind: 'attachment', attachment: firstNotice }] } },
      { type: 'image', name: 'shot.png', source: { kind: 'url', url: 'kimi-file://f_1' } },
      { type: 'text', text: 'notice2', presentation: { spans: [{ start: 0, end: 7, kind: 'attachment', attachment: secondNotice }] } },
      { type: 'image', name: 'shot.png', source: { kind: 'url', url: 'kimi-file://f_2' } },
      { type: 'text', text: 'notice3', presentation: { spans: [{ start: 0, end: 7, kind: 'attachment', attachment: pdfNotice }] } },
    ]);
    expect(projected.media).toEqual([
      { kind: 'image', fileId: 'f_1', name: 'shot.png', mime: 'image/png', size: 100 },
      { kind: 'image', fileId: 'f_2', name: 'shot.png', mime: 'image/png', size: 200 },
      { kind: 'file', ...pdfNotice },
    ]);

    const turnProjected = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({
      items: [{
        kind: 'turn',
        turnId: 't-multi',
        ordinal: 0,
        state: 'completed',
        origin: { kind: 'user' },
        prompt: text,
        presentation,
        attachmentIds: ['att-1', 'att-2'],
        steps: [],
      }],
      attachments: [
        { attachmentId: 'att-1', mediaType: 'image/png', name: 'shot.png', source: { kind: 'session_media', fileId: 'f_comp_1' } },
        { attachmentId: 'att-2', mediaType: 'image/png', name: 'shot.png', source: { kind: 'session_media', fileId: 'f_comp_2' } },
      ],
    }));
    const user = turnProjected.blocks.find((block): block is UserBlock => block.kind === 'user');
    expect(user?.media).toEqual([
      { kind: 'image', fileId: 'f_comp_1', originalFileId: 'f_1', name: 'shot.png', mime: 'image/png', size: 100 },
      { kind: 'image', fileId: 'f_comp_2', originalFileId: 'f_2', name: 'shot.png', mime: 'image/png', size: 200 },
      { kind: 'file', ...pdfNotice },
    ]);
  });

  it('folds both original audio and converted wav attachment spans onto a single audio MediaRef', () => {
    const opusNotice = { path: '/sessions/s1/attachments/f_audio-voice.opus', name: 'voice.opus', mime: 'audio/ogg', size: 8192 };
    const wavNotice = { path: '/sessions/s1/attachments/f_audio.wav', name: 'voice.wav', mime: 'audio/wav', size: 65536 };
    const presentation = {
      spans: [
        { start: 0, end: 10, kind: 'attachment' as const, attachment: opusNotice },
        { start: 11, end: 21, kind: 'attachment' as const, attachment: wavNotice },
      ],
    };
    const projected = projectMessageContent([
      { type: 'text', text: '0123456789', presentation: { spans: [{ start: 0, end: 10, kind: 'attachment', attachment: opusNotice }] } },
      { type: 'text', text: '0123456789', presentation: { spans: [{ start: 0, end: 10, kind: 'attachment', attachment: wavNotice }] } },
      { type: 'audio', name: 'voice.opus', source: { kind: 'session_media', file_id: 'f_audio' } },
    ]);
    expect(projected.media).toEqual([
      { kind: 'audio', fileId: 'f_audio', name: 'voice.opus', mime: 'audio/ogg', size: 8192 },
    ]);

    const turnView = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({
      items: [{
        kind: 'turn',
        turnId: 't-audio',
        ordinal: 0,
        state: 'completed',
        origin: { kind: 'user' },
        prompt: '0123456789\n0123456789',
        presentation,
        attachmentIds: ['att-audio'],
        steps: [],
      }],
      attachments: [
        { attachmentId: 'att-audio', mediaType: 'audio/*', name: 'voice.opus', source: { kind: 'session_media', fileId: 'f_audio' } },
      ],
    }));
    const user = turnView.blocks.find((block): block is UserBlock => block.kind === 'user');
    expect(user?.media).toEqual([
      { kind: 'audio', fileId: 'f_audio', name: 'voice.opus', mime: 'audio/ogg', size: 8192 },
    ]);
  });

  it('updates an optimistic prompt when only its media changes', () => {
    const initial = appendLocalUserMessage(createViewState('session_test'), {
      userMessageId: 'um-media',
      promptId: 'p-media',
      text: 'same caption',
      createdAt: FIXED_AT,
      status: 'running',
      media: [{ kind: 'image', fileId: 'file-old', name: 'old.png' }],
    });
    const updated = appendLocalUserMessage(initial, {
      userMessageId: 'um-media',
      promptId: 'p-media',
      text: 'same caption',
      createdAt: FIXED_AT,
      status: 'running',
      media: [{ kind: 'image', fileId: 'file-new', name: 'new.png' }],
    });
    expect(updated.blocks.find((block) => block.kind === 'user')).toMatchObject({
      media: [{ kind: 'image', fileId: 'file-new', name: 'new.png' }],
    });
  });

  it('keeps the real user message identity so edit/fork do not parse block ids', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      userTurnSnapshot(),
    );
    const user = projected.blocks.find((block) => block.kind === 'user');
    expect(user).toMatchObject({
      kind: 'user',
      userMessageId: USER_MESSAGE_ID,
      promptId: PROMPT_ID,
    });
    expect(user?.id).toBe(`user-${USER_MESSAGE_ID}`);
  });

  it('anchors turn timing only to a running turn with a valid startedAt timestamp', () => {
    const running = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      userTurnSnapshot({ streaming: true }),
    );
    expect(running.turnStartedAt).toBe(Date.parse(FIXED_AT));

    const completed = projectAgentTranscriptView(running, 'main', userTurnSnapshot());
    expect(completed.turnStartedAt).toBeUndefined();

    const invalid = projectAgentTranscriptView(
      completed,
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'turn',
            turnId: 't2',
            ordinal: 2,
            state: 'running',
            origin: { kind: 'user' },
            startedAt: 'not-an-iso-timestamp',
            steps: [],
          },
        ],
        meta: { activity: 'turn' },
      }),
    );
    expect(invalid.turnStartedAt).toBeUndefined();
  });

  it('gives regenerate/fork a durable assistant message identity without parsing block ids', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      userTurnSnapshot(),
    );
    const assistant = projected.blocks.find((block) => block.kind === 'assistant');
    expect(assistant).toBeDefined();
    expect(assistant?.messageId).toBe('msg-asst-canonical');
    expect(assistantMessageIdFromBlock(assistant!)).toBe('msg-asst-canonical');
    expect(assistant!.id.startsWith('assistant-live-')).toBe(false);
  });

  it('surfaces a provider retry on the live step as turnRetry and clears it once the retry lifts', () => {
    const retryingSnapshot = emptySnapshot({
      items: [
        {
          kind: 'turn',
          turnId: 't1',
          ordinal: 1,
          state: 'running',
          origin: { kind: 'user', payload: { promptId: PROMPT_ID, userMessageId: USER_MESSAGE_ID } },
          prompt: 'retry me',
          startedAt: FIXED_AT,
          steps: [
            {
              kind: 'step',
              stepId: 't1.1',
              turnId: 't1',
              ordinal: 1,
              state: 'running',
              frames: [],
              retry: {
                failedAttempt: 3,
                nextAttempt: 4,
                maxAttempts: 10,
                delayMs: 60_000,
                errorName: 'APIStatusError',
                errorMessage: '504 gateway timeout',
                statusCode: 504,
              },
            },
          ],
        },
      ],
    });
    const retrying = projectAgentTranscriptView(createViewState('session_test'), 'main', retryingSnapshot);
    expect(retrying.turnRetry).toEqual({
      failedAttempt: 3,
      maxAttempts: 10,
      delayMs: 60_000,
      errorName: 'APIStatusError',
      errorMessage: '504 gateway timeout',
      statusCode: 504,
    });

    const recovered = projectAgentTranscriptView(retrying, 'main', userTurnSnapshot({ streaming: true }));
    expect(recovered.turnRetry).toBeUndefined();
  });

  it('keeps a live frame streaming when the v1 compatibility phase has an empty step id', () => {
    const base = userTurnSnapshot({ streaming: true });
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      {
        ...base,
        meta: {
          ...base.meta,
          agent: {
            ...base.meta.agent,
            phase: {
              kind: 'streaming',
              turnId: 1,
              step: 1,
              stepId: '',
              stream: 'assistant',
              since: 0,
            },
          },
        },
      },
    );
    expect(projected.blocks.find((block) => block.kind === 'assistant')).toMatchObject({
      streaming: true,
    });
  });

  it('anchors interaction cards directly after their tool instead of at the transcript bottom', () => {
    const snapshot = applyOpsToSnapshot(userTurnSnapshot({ streaming: true }), [
      ...spawnChildOps(),
      {
        op: 'interaction.upsert',
        interaction: {
          interactionId: 'apr-tool',
          interactionKind: 'approval',
          toolCallId: TOOL_CALL_ID,
          anchor: { kind: 'tool_call', toolCallId: TOOL_CALL_ID },
          state: 'pending',
          request: { toolName: 'Agent', action: 'Spawn reviewer' },
        },
      },
    ]);
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    const toolIndex = projected.blocks.findIndex(
      (block) => block.kind === 'tool' && block.toolCallId === TOOL_CALL_ID,
    );
    const approvalIndex = projected.blocks.findIndex((block) => block.id === 'approval-apr-tool');
    const subagentIndex = projected.blocks.findIndex(
      (block) => block.kind === 'subagent' && block.parentToolCallId === TOOL_CALL_ID,
    );
    expect(approvalIndex).toBe(toolIndex + 1);
    expect(subagentIndex).toBe(toolIndex + 2);
  });

  it('keeps the pending card request when a resolution upsert omits it', () => {
    const pendingSnapshot = applyOpsToSnapshot(userTurnSnapshot({ streaming: true }), [
      {
        op: 'interaction.upsert',
        interaction: {
          interactionId: 'apr-resolve',
          interactionKind: 'approval',
          toolCallId: TOOL_CALL_ID,
          state: 'pending',
          request: { turnId: 1, toolName: 'grok__bash', action: 'Run shell command' },
        },
      },
    ]);
    const pending = projectAgentTranscriptView(createViewState('session_test'), 'main', pendingSnapshot);
    // Mirror of the wire: a terminal interaction.upsert carries only the
    // resolution, not the request (the store replaces the record wholesale).
    const resolvedSnapshot = applyOpsToSnapshot(pendingSnapshot, [
      {
        op: 'interaction.upsert',
        interaction: {
          interactionId: 'apr-resolve',
          interactionKind: 'approval',
          toolCallId: TOOL_CALL_ID,
          state: 'approved',
          response: { decision: 'approved', resolvedAt: FIXED_AT_2 },
        },
      },
    ]);
    const resolved = projectAgentTranscriptView(pending, 'main', resolvedSnapshot);
    const block = resolved.blocks.find((candidate) => candidate.id === 'approval-apr-resolve');
    expect(block).toMatchObject({
      kind: 'approval',
      request: { tool_name: 'grok__bash', action: 'Run shell command' },
      resolution: { decision: 'approved' },
    });
  });

  it('retains an optimistic queued prompt at its previous structural slot', () => {
    const canonical = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      userTurnSnapshot({ streaming: true }),
    );
    const assistantIndex = canonical.blocks.findIndex((block) => block.kind === 'assistant');
    const pending: UserBlock = {
      kind: 'user',
      id: 'user-um-queued-local',
      text: 'queued while the turn is live',
      createdAt: FIXED_AT_2,
      promptId: 'p-queued-local',
      userMessageId: 'um-queued-local',
      promptStatus: 'queued',
    };
    const previous = {
      ...canonical,
      blocks: [
        ...canonical.blocks.slice(0, assistantIndex),
        pending,
        ...canonical.blocks.slice(assistantIndex),
      ],
    };
    const projected = projectAgentTranscriptView(
      previous,
      'main',
      userTurnSnapshot({ streaming: true }),
    );
    const queuedIndex = projected.blocks.findIndex((block) => block.id === pending.id);
    const nextAssistantIndex = projected.blocks.findIndex((block) => block.kind === 'assistant');
    expect(queuedIndex).toBeGreaterThanOrEqual(0);
    expect(queuedIndex).toBeLessThan(nextAssistantIndex);
    expect(queuedIndex).not.toBe(projected.blocks.length - 1);
  });

  it('projects one operation identity and state without labeling pending switches as completed', () => {
    const pending = { operationId: 'switch-example', agentId: 'main', fromModel: 'example/old', toModel: 'example/new', mode: 'fresh', state: 'pending' };
    const journal = [{ type: 'prompt.model_switch_queued', entry: { receipt: pending }, queueIndex: 0, time: 1000 }];
    const queued = projectAgentTranscriptView(createViewState('session_test'), 'main', replayAgentWire('main', journal));
    expect(queued.blocks).toEqual([expect.objectContaining({ kind: 'notice', id: 'agent-marker-model-switch:switch-example',
      modelSwitch: { operationId: 'switch-example', from: 'example/old', to: 'example/new', mode: 'fresh', state: 'pending', change: 'model' }, i18n: undefined })]);
    const committedJournal = [...journal,
      { type: 'agent.model_switch', operationId: 'switch-example', fromModel: 'example/old', toModel: 'example/new', mode: 'fresh', newEpoch: 1, summaryGenerated: false, time: 2000 },
    ];
    const preparing = projectAgentTranscriptView(createViewState('session_test'), 'main', replayAgentWire('main', committedJournal));
    expect(preparing.blocks).toEqual([expect.objectContaining({ kind: 'notice', modelSwitch: expect.objectContaining({ state: 'preparing', windowEpoch: 1 }), i18n: undefined })]);
    const completed = projectAgentTranscriptView(createViewState('session_test'), 'main', replayAgentWire('main', [...committedJournal,
      { type: 'prompt.model_switch_status', operationId: 'switch-example', receipt: { ...pending, state: 'completed', windowEpoch: 1, summaryGenerated: false }, time: 3000 },
    ]));
    expect(completed.blocks).toEqual([expect.objectContaining({ kind: 'notice', id: 'agent-marker-model-switch:switch-example',
      modelSwitch: { operationId: 'switch-example', from: 'example/old', to: 'example/new', mode: 'fresh', state: 'completed', change: 'model', windowEpoch: 1, summaryGenerated: false },
      i18n: { key: 'transcript.marker.modelSwitch', params: { from: 'example/old', to: 'example/new' } } })]);
  });

  it('projects model changes to a neutral divider notice with ordered alias parameters', () => {
    const snapshot = replayAgentWire('main', [
      { type: 'profile.bind', modelAlias: 'example/old', time: 1000 },
      { type: 'config.update', modelAlias: 'example/old', thinkingEffort: 'high', time: 2000 },
      { type: 'config.update', modelAlias: 'example/new', time: 3000 },
    ]);
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    expect(projected.blocks).toEqual([expect.objectContaining({
      kind: 'notice', tone: 'neutral', text: 'model.switch', createdAt: new Date(3000).toISOString(),
      i18n: { key: 'transcript.marker.modelSwitch', params: { from: 'example/old', to: 'example/new' } },
    })]);
  });

  it('projects same-model resume and actual effort/context changes without claiming an alias switch', () => {
    const snapshot = replayAgentWire('child', [
      { type: 'profile.bind', modelAlias: 'example/model', thinkingEffort: 'high', time: 1000 },
      { type: 'agent.model_switch', operationId: 'resume:parent:1', fromModel: 'example/model', toModel: 'example/model', thinking: 'high', mode: 'direct', oldEpoch: 0, newEpoch: 0, time: 2000 },
      { type: 'agent.model_switch', operationId: 'resume:parent:2', fromModel: 'example/model', toModel: 'example/model', thinking: 'low', mode: 'direct', oldEpoch: 0, newEpoch: 0, time: 3000 },
      { type: 'agent.model_switch', operationId: 'resume:parent:3', fromModel: 'example/model', toModel: 'example/model', thinking: 'low', mode: 'fresh', oldEpoch: 0, newEpoch: 1, time: 4000 },
    ]);
    const blocks = projectAgentTranscriptView(createViewState('session_test'), 'child', snapshot).blocks;
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toMatchObject({ i18n: { key: 'transcript.modelSwitch.done.resume' }, modelSwitch: { change: 'resume' } });
    expect(blocks[1]).toMatchObject({ i18n: { key: 'transcript.modelSwitch.done.effort' }, modelSwitch: { change: 'effort' } });
    expect(blocks[2]).toMatchObject({ modelSwitch: { change: 'context', windowEpoch: 1 } });
  });

  it('counts only separate committed compactions and retains every folded time and reason', () => {
    const records = [
      { type: 'full_compaction.begin', source: 'auto', time: 1000 },
      { type: 'context.apply_compaction', summary: 'same summary', reasonCodes: ['notes_missing'], time: 2000 },
      { type: 'full_compaction.complete', time: 2001 },
      { type: 'full_compaction.begin', source: 'auto', time: 3000 },
      { type: 'context.apply_compaction', summary: 'same summary', reasonCodes: ['tool_error'], time: 4000 },
      { type: 'full_compaction.complete', time: 4001 },
      { type: 'full_compaction.begin', source: 'manual', queued: true, time: 5000 },
      { type: 'full_compaction.cancel', queued: true, time: 6000 },
      { type: 'full_compaction.begin', source: 'auto', time: 7000 },
      { type: 'full_compaction.cancel', reason: 'Summary failed after retries', time: 8000 },
    ];
    const blocks = projectAgentTranscriptView(createViewState('session_test'), 'main', replayAgentWire('main', records)).blocks;
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toMatchObject({ compactionPhase: 'completed', markerRepeatCount: 2,
      compactionHistory: [{ createdAt: new Date(2000).toISOString(), reasonCodes: ['notes_missing'] }, { createdAt: new Date(4000).toISOString(), reasonCodes: ['tool_error'] }] });
    expect(blocks[1]).toMatchObject({ compactionPhase: 'cancelled', i18n: { key: 'transcript.marker.compactionCancelled' } });
    expect(blocks[2]).toMatchObject({ compactionPhase: 'failed', i18n: { key: 'transcript.marker.compactionFailed' }, compactionFailure: 'Summary failed after retries' });
    expect(blocks[1]).not.toHaveProperty('markerRepeatCount');
    const active = projectAgentTranscriptView(createViewState('session_test'), 'main', replayAgentWire('main', [{ type: 'full_compaction.begin', source: 'auto', time: 9000 }]));
    expect(active.blocks[0]).toMatchObject({ compactionPhase: 'running', i18n: { key: 'transcript.marker.compactionRunning' } });
    const queued = projectAgentTranscriptView(createViewState('session_test'), 'main', replayAgentWire('main', [{ type: 'full_compaction.begin', source: 'manual', queued: true, time: 9000 }]));
    expect(queued.blocks[0]).toMatchObject({ compactionPhase: 'queued', i18n: { key: 'transcript.marker.compactionQueued' } });
  });

  it('keeps token accounting out of goal notices while preserving canonical budget state', () => {
    const records = [
      { type: 'goal.create', goalId: 'goal-example', objective: 'Ship', time: 1000 },
      ...Array.from({ length: 12 }, (_, index) => ({ type: 'goal.update', tokensUsed: index + 1, time: 2000 + index })),
    ];
    const snapshot = replayAgentWire('main', records);
    const first = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    expect(snapshot.items).toHaveLength(1);
    const latest = snapshot.items.at(-1);
    expect(first.blocks).toEqual([expect.objectContaining({
      id: `agent-marker-${latest?.kind === 'marker' ? latest.markerId : ''}`,
      kind: 'notice', text: 'goal', goalChange: { kind: 'created' }, createdAt: new Date(1000).toISOString(),
    })]);
    expect(snapshot.meta.goal?.budgetUsed).toBe(12);
    const reset = projectAgentTranscriptView(first, 'main', snapshot);
    expect(reset.blocks).toEqual(first.blocks);
    const appended = projectAgentTranscriptView(reset, 'main', replayAgentWire('main', [
      ...records, { type: 'goal.update', tokensUsed: 13, time: 3000 },
    ]));
    expect(appended.blocks).toEqual(first.blocks);
    const lifecycle = projectAgentTranscriptView(appended, 'main', replayAgentWire('main', [
      ...records,
      { type: 'goal.update', budgetLimits: { tokenBudget: 20, turnBudget: 3, wallClockBudgetMs: 1000 }, time: 3000 },
      { type: 'goal.update', turnsUsed: 1, wallClockMs: 200, time: 3001 },
      { type: 'goal.update', status: 'paused', reason: 'User paused', actor: 'user', time: 4000 },
      { type: 'goal.update', status: 'active', time: 5000 },
      { type: 'goal.update', status: 'blocked', reason: 'Needs input', time: 6000 },
      { type: 'goal.update', status: 'active', time: 7000 },
      { type: 'goal.update', status: 'complete', time: 8000 },
    ]));
    expect(lifecycle.blocks.filter((block) => block.kind === 'notice').map((block) => block.goalChange?.kind))
      .toEqual(['created', 'updated', 'paused', 'resumed', 'blocked', 'resumed', 'completed']);
    expect(lifecycle.goal).toMatchObject({ goalId: 'goal-example', tokensUsed: 12, turnsUsed: 1, wallClockMs: 200,
      budget: { remainingTokens: 8, remainingTurns: 2, remainingWallClockMs: 800 } });
  });

  it('projects complete goal budget snapshots from replay and preserves explicit clears', () => {
    const records = [
      { type: 'goal.create', goalId: 'goal-budget', objective: 'Ship' },
      { type: 'goal.update', status: 'blocked', reason: 'budget reached', turnsUsed: 2, tokensUsed: 50, wallClockMs: 10_000,
        budgetLimits: { tokenBudget: 50, turnBudget: 2, wallClockBudgetMs: 10_000 } },
    ];
    const state = projectAgentTranscriptView(createViewState('session_test'), 'main', replayAgentWire('main', records));
    expect(state.goal).toMatchObject({ goalId: 'goal-budget', turnsUsed: 2, tokensUsed: 50, wallClockMs: 10_000,
      terminalReason: 'budget reached', budget: { tokenBudgetReached: true, turnBudgetReached: true, wallClockBudgetReached: true } });
    const cleared = projectAgentTranscriptView(state, 'main', replayAgentWire('main', [...records,
      { type: 'goal.update', budgetLimits: {} },
    ]));
    expect(cleared.goal).toMatchObject({ status: 'blocked', tokensUsed: 50,
      budget: { tokenBudget: null, turnBudget: null, wallClockBudgetMs: null, overBudget: false } });
  });

  it('folds live marker operations idempotently and recomputes counts when older history arrives', () => {
    const store = new AgentTranscript('main');
    const ops: TranscriptOperation[] = Array.from({ length: 12 }, (_, index) => ({
      op: 'marker.upsert', item: { kind: 'marker', marker: 'goal', markerId: `live-${index}`, at: FIXED_AT },
    }));
    store.apply(ops);
    const first = projectAgentTranscriptView(createViewState('session_test'), 'main', store.snapshot());
    store.apply(ops);
    const duplicate = projectAgentTranscriptView(first, 'main', store.snapshot());
    expect(duplicate.blocks).toEqual([expect.objectContaining({ id: 'agent-marker-live-11', markerRepeatCount: 12 })]);
    const older = emptySnapshot({ items: [
      { kind: 'marker', markerId: 'older-1', marker: 'goal' },
      { kind: 'marker', markerId: 'older-2', marker: 'goal' },
      ...store.snapshot().items,
    ] });
    const prepended = projectAgentTranscriptView(duplicate, 'main', older);
    expect(prepended.blocks).toEqual([expect.objectContaining({ id: 'agent-marker-live-11', markerRepeatCount: 14 })]);
  });

  it.each(['goal', 'skill'])('folds consecutive %s dividers but not across messages, tools or other markers', (marker) => {
    const item = (markerId: string, name = marker) => ({ kind: 'marker' as const, markerId, marker: name, at: FIXED_AT });
    const turn = userTurnSnapshot();
    const blocks = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({ items: [
      item('a'), item('b'), ...turn.items, item('c'), item('d'), item('boundary', marker === 'goal' ? 'skill' : 'goal'), item('e'), item('f'),
    ] })).blocks;
    expect(blocks.filter((block) => block.kind === 'notice')).toMatchObject([
      { id: 'agent-marker-b', markerRepeatCount: 2 }, { id: 'agent-marker-d', markerRepeatCount: 2 },
      { id: 'agent-marker-boundary' }, { id: 'agent-marker-f', markerRepeatCount: 2 },
    ]);
    expect(blocks.some((block) => block.kind === 'user')).toBe(true);
    expect(blocks.some((block) => block.kind === 'assistant')).toBe(true);
    const toolTurn = { kind: 'turn' as const, turnId: 't2', ordinal: 2, state: 'completed' as const, origin: { kind: 'user' as const },
      steps: [{ kind: 'step' as const, stepId: 't2.1', turnId: 't2', ordinal: 1, state: 'completed' as const, frames: [{ kind: 'tool' as const, frameId: 'tool-example', toolCallId: 'tc-example', name: 'Read', state: 'done' as const }] }] };
    const withTool = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({ items: [item('before'), toolTurn, item('after')] })).blocks;
    expect(withTool.map((block) => block.kind)).toEqual(['notice', 'tool', 'notice']);
    expect(withTool.filter((block) => block.kind === 'notice').every((block) => block.markerRepeatCount === undefined)).toBe(true);
  });

  it.each(['external', 'native'])('projects saved text only for the external driver (%s)', (driver) => {
    const source = { driver, connectionId: 'conn_example', clientName: 'Example client', sessionRef: 'ext_example' };
    const payload = {
      recordId: 'text_example', kind: 'handoff', text: '  Saved **body**\n', title: 'Shared notes',
      source, sourceUrl: 'https://example.test/notes', clientTime: FIXED_AT_1, turnId: 3,
    };
    const snapshot = emptySnapshot({ items: [
      { kind: 'marker', markerId: 'marker_example', marker: 'external.text', at: FIXED_AT, payload },
    ] });
    const blocks = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot).blocks;
    const note = blocks[0]?.kind === 'notice' ? blocks[0].externalText : undefined;
    if (driver === 'external') {
      expect(note).toEqual({
        recordId: 'text_example', markerId: 'marker_example', kind: 'handoff', text: payload.text,
        title: 'Shared notes', sourceUrl: 'https://example.test/notes', clientTime: FIXED_AT_1,
        source: { driver: 'external', connectionId: 'conn_example', clientName: 'Example client', sessionRef: 'ext_example' },
        turn: 3,
      });
      expect(blocks[0]).toMatchObject({ kind: 'notice', createdAt: FIXED_AT, turnId: 't3' });
    } else {
      expect(note).toBeUndefined();
    }
    expect(snapshot.items[0]).toMatchObject({ payload });
  });

  it('retains distinct marker labels and the latest compaction details', () => {
    const blocks = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({ items: [
      { kind: 'marker', markerId: 'm1', marker: 'model.switch', payload: { from: 'example/a', to: 'example/b' } },
      { kind: 'marker', markerId: 'm2', marker: 'model.switch', payload: { from: 'example/b', to: 'example/c' } },
      { kind: 'marker', markerId: 'c1', marker: 'compaction', payload: { reasonCodes: ['notes_missing'] } },
      { kind: 'marker', markerId: 'c2', marker: 'compaction', at: FIXED_AT_2, payload: { reasonCodes: ['tool_error'] } },
    ] })).blocks;
    expect(blocks).toHaveLength(3);
    expect(blocks.at(-1)).toMatchObject({ id: 'agent-marker-c2', createdAt: FIXED_AT_2, reasonCodes: ['tool_error'], markerRepeatCount: 2 });
  });

  it('carries an external client saved record as a note with its body, kind and source', () => {
    const source = {
      driver: 'external',
      connectionId: 'xc-1',
      clientName: 'Example local client',
      sessionRef: 'ref-1',
    };
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'marker',
            markerId: 'external-text:native-ui-save',
            marker: 'external.text',
            at: FIXED_AT,
            payload: {
              recordId: 'native-ui-save',
              turnId: 1,
              text: 'Saved handoff from the real native host.',
              kind: 'handoff',
              title: 'Handoff',
              source,
            },
          },
        ],
      }),
    );
    expect(projected.blocks).toEqual([
      expect.objectContaining({
        kind: 'notice',
        id: 'agent-marker-external-text:native-ui-save',
        text: 'Saved handoff from the real native host.',
        externalText: {
          recordId: 'native-ui-save',
          // The marker's own id, not the `agent-marker-…` display id above it: a
          // cut body is read back through an address the server will reject
          // unless it names the real marker.
          markerId: 'external-text:native-ui-save',
          kind: 'handoff',
          text: 'Saved handoff from the real native host.',
          title: 'Handoff',
          source,
          turn: 1,
        },
      }),
    ]);
  });

  it('falls back to the marker name for an external record with no usable payload', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [{ kind: 'marker', markerId: 'external-text:broken', marker: 'external.text', payload: { recordId: 'broken' } }],
      }),
    );
    expect(projected.blocks).toEqual([expect.objectContaining({ kind: 'notice', text: 'external.text' })]);
    expect(projected.blocks[0]).not.toHaveProperty('externalText');
  });

  it('summarizes skill markers even when their payload contains the full loaded document', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'marker',
            markerId: 'skill-loaded-1',
            marker: 'skill',
            payload: { text: 'full skill document\n'.repeat(1000) },
            at: FIXED_AT,
          },
        ],
      }),
    );
    expect(projected.blocks).toEqual([
      expect.objectContaining({
        kind: 'notice',
        id: 'agent-marker-skill-loaded-1',
        text: 'skill',
        i18n: { key: 'transcript.marker.skill' },
      }),
    ]);
  });

  it.each(['main', 'child'])('keeps %s native todos ahead of external plans without hiding external-only plans (NP-LAST-TODO)', (agentId) => {
    const store = new AgentTranscript(agentId);
    const native = { todoId: 'todo', items: [{ title: 'Native task', status: 'pending' as const }], notes: { goal: 'Native notes' } };
    const external = { todoId: 'external-plan', items: [{ title: 'ACP task', status: 'in_progress' as const }] };
    const project = () => projectAgentTranscriptView(createViewState('session_test'), agentId, store.snapshot());
    store.apply([{ op: 'todo.upsert', todo: external }]);
    expect(project().todos).toEqual(external.items);
    expect(project().todoNotes).toBeUndefined();
    store.apply([{ op: 'todo.upsert', todo: { ...external, items: [] } }]);
    expect(project().todos).toEqual([]);
    store.apply([{ op: 'todo.upsert', todo: native }, { op: 'todo.upsert', todo: external }]);
    expect(project()).toMatchObject({ todos: native.items, todoNotes: native.notes });
    store.apply([{ op: 'todo.upsert', todo: { ...external, items: [] } }]);
    expect(project()).toMatchObject({ todos: native.items, todoNotes: native.notes });
    store.apply([{ op: 'todo.upsert', todo: { ...native, items: [] } }, { op: 'todo.upsert', todo: external }]);
    expect(project()).toMatchObject({ todos: [], todoNotes: native.notes });
    const reversed = emptySnapshot({ todos: [native, external] });
    expect(projectAgentTranscriptView(createViewState('session_test'), agentId, reversed).todos).toEqual(native.items);
  });

  it('exposes current agent notes, revision and covered step alongside todos', () => {
    const notesMeta = {
      rev: 3, hash: '1234', writtenTurn: 5, writtenStep: 't5.2',
      coveredMessageId: 'msg-5', windowEpoch: 2,
    };
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({
      todos: [{ todoId: 'todo', items: [{ title: 'Ship', status: 'in_progress' }], notes: { goal: 'Ship feature', next: 'Run tests' }, notesMeta }],
    }));
    expect(projected).toMatchObject({
      todos: [{ title: 'Ship', status: 'in_progress' }],
      todoNotes: { goal: 'Ship feature', next: 'Run tests' }, todoNotesMeta: notesMeta,
    });
    const cleared = projectAgentTranscriptView(projected, 'main', emptySnapshot());
    expect(cleared.todoNotes).toBeUndefined();
    expect(cleared.todoNotesMeta).toBeUndefined();
  });

  it('names the renewal strategy on compaction markers, including fallbacks', () => {
    const marker = (markerId: string, payload?: Record<string, unknown>) => ({ kind: 'marker' as const, markerId, marker: 'compaction', payload, at: FIXED_AT });
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          marker('c-legacy', { summary: 'older record without a strategy' }),
          marker('c-summarize', { strategy: 'summarize', summary: 'the summary text' }),
          marker('c-fresh', { strategy: 'relay' }),
          marker('c-fallback', { strategy: 'summarize', fallbackFrom: 'relay', reasonCodes: ['notes_missing'] }),
          marker('c-rescue', { strategy: 'relay', fallbackFrom: 'summarize' }),
        ],
      }),
    );
    const keys = projected.blocks.map((block) => (block.kind === 'notice' ? block.i18n?.key : undefined));
    expect(keys).toEqual([
      'transcript.marker.compaction',
      'transcript.marker.compactionSummarize',
      'transcript.marker.compactionFresh',
      'transcript.marker.compactionFallback',
      'transcript.marker.compactionRescue',
    ]);
    expect(projected.blocks[3]).toMatchObject({ reasonCodes: ['notes_missing'] });
    expect(projected.blocks[0]).toMatchObject({ id: 'agent-marker-c-legacy' });
    expect(projected.blocks[0]).not.toHaveProperty('markerRepeatCount');
    expect(projected.blocks[0]).not.toHaveProperty('reasonCodes', expect.any(Array));
  });

  it.each(['main', 'child'])('uses committed mode from legacy nested live results without turning failure or unknown mode into a summary (%s)', (agentId) => {
    const marker = (markerId: string, payload: Record<string, unknown>) => ({ kind: 'marker' as const, markerId, marker: 'compaction', payload, at: FIXED_AT });
    const projected = projectAgentTranscriptView(createViewState('session_test'), agentId, emptySnapshot({
      items: [
        marker('relay-live', { phase: 'completed', result: { strategy: 'relay', summary: 'handoff', reasonCodes: ['user_input_since_notes:1'] } }),
        marker('summary-live', { phase: 'completed', result: { strategy: 'summarize', summary: 'summary' } }),
        marker('failed-live', { phase: 'failed', reason: 'compaction.failed', result: { strategy: 'relay' } }),
        marker('unknown-live', { phase: 'completed', result: { summary: 'not mode evidence' } }),
      ],
    }));
    expect(projected.blocks.map(block => block.kind === 'notice' ? block.i18n?.key : undefined)).toEqual([
      'transcript.marker.compactionFresh', 'transcript.marker.compactionSummarize',
      'transcript.marker.compactionFailed', 'transcript.marker.compaction',
    ]);
    expect(projected.blocks[0]).toMatchObject({ compactionPhase: 'completed', reasonCodes: ['user_input_since_notes:1'] });
    expect(projected.blocks[2]).toMatchObject({ compactionPhase: 'failed', tone: 'danger' });
  });

  it('renders each compaction once, at the durable record, across live and replayed markers', () => {
    const marker = (markerId: string, at: string, payload: Record<string, unknown>) => ({ kind: 'marker' as const, markerId, marker: 'compaction', payload, at });
    const turn = (turnId: string) => ({ kind: 'turn' as const, turnId, ordinal: Number(turnId.slice(1)), steps: [], state: 'completed' as const });
    const durable = (summary: string, time: number) => ({ type: 'context.apply_compaction', summary, strategy: 'summarize', fallbackFrom: 'relay', time });
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          turn('t1'),
          marker('wire:v2:r10:compaction', '2026-01-01T00:01:00.000Z', durable('first', 1)),
          turn('t2'),
          marker('live-m1', '2026-01-01T00:02:00.000Z', { phase: 'started', trigger: 'auto' }),
          marker('live-m2', '2026-01-01T00:02:00.001Z', { phase: 'blocked', turnId: 2 }),
          marker('wire:v2:r603:compaction', '2026-01-01T00:02:30.000Z', durable('second', 2)),
          marker('live-m3', '2026-01-01T00:02:30.100Z', { phase: 'completed', result: { summary: 'second' } }),
          marker('wire:v2:r13241:compaction', '2026-01-01T00:02:30.000Z', durable('second', 2)),
          turn('t3'),
          marker('live-m4', '2026-01-01T00:03:00.000Z', { phase: 'started', trigger: 'manual' }),
        ] as never,
      }),
    );
    const notices = projected.blocks
      .filter((block) => block.kind === 'notice')
      .map((block) => [block.id, block.kind === 'notice' ? block.i18n?.key : undefined]);
    expect(notices).toEqual([
      ['agent-marker-wire:v2:r603:compaction', 'transcript.marker.compactionFallback'],
      ['agent-marker-live-m4', 'notice.compacting'],
    ]);
    expect(projected.blocks[0]).toMatchObject({ markerRepeatCount: 2 });
  });

  it('carries external-engine records as executor notes on their turn', () => {
    const marker = (markerId: string, name: string, payload: Record<string, unknown>) => ({ kind: 'marker' as const, markerId, marker: name, payload, at: FIXED_AT });
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          marker('d-1', 'executor.degradation', { turnId: 2, kind: 'unknown', value: { updateType: 'thread/rateLimits/updated', method: '_x.ai/session_notification', payload: { update: { sessionUpdate: 'future_update', facts: { count: 1 } } } } }),
          marker('h-1', 'executor.prompt.delivery', { turnId: 2, origin: 'user', method: 'next_turn_preamble', status: 'queued' }),
          marker('h-bad', 'executor.prompt.delivery', { method: 'teleport', status: 'delivered' }),
          marker('c-1', 'executor.compaction', { turnId: 2, kind: 'compaction', value: { threadId: 'thr' } }),
          marker('x-1', 'executor.diff', { turnId: 2, kind: 'diff', value: '@@ -1 +1 @@\n-a\n+b' }),
        ],
      }),
    );
    const notes = projected.blocks.map((block) => (block.kind === 'notice' ? [block.turnId, block.executor] : undefined));
    expect(notes).toEqual([
      ['t2', { kind: 'unknown', updateType: 'thread/rateLimits/updated', method: '_x.ai/session_notification', payload: { update: { sessionUpdate: 'future_update', facts: { count: 1 } } } }],
      ['t2', { kind: 'hint', method: 'next_turn_preamble', status: 'queued', origin: 'user' }],
      // An unrecognized delivery shape falls back to a plain marker notice.
      [undefined, undefined],
      ['t2', { kind: 'compaction' }],
      ['t2', { kind: 'diff', diff: '@@ -1 +1 @@\n-a\n+b' }],
    ]);
  });

  it('carries engine session facts and keeps only the newest context reading of a turn', () => {
    const marker = (markerId: string, name: string, payload: Record<string, unknown>) => ({ kind: 'marker' as const, markerId, marker: name, payload, at: FIXED_AT });
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          marker('u-1', 'executor.usage', { turnId: 2, kind: 'usage', value: { type: 'usage', used: 41_000, size: 200_000 } }),
          marker('u-2', 'executor.usage', { turnId: 2, kind: 'usage', value: { type: 'usage', used: 61_700, size: 200_000 } }),
          marker('u-3', 'executor.usage', { turnId: 2, kind: 'usage', value: { source: 'prompt_response', reported: {} } }),
          marker('u-4', 'executor.usage', { turnId: 3, kind: 'usage', value: { type: 'usage', used: 900 } }),
          marker('i-1', 'executor.session', {
            turnId: 2, kind: 'session',
            value: { meta: { source: 'claude-acp', actualModel: 'claude-sonnet-4.5', agentVersion: '0.84.0' } },
          }),
          marker('s-1', 'executor.session', {
            turnId: 2, kind: 'session',
            value: { meta: { actualModel: 'claude-sonnet-4.5', imageDropped: { reason: 'image exceeds the engine limit', notes: ['Dropped before upload'] } } },
          }),
          marker('i-2', 'executor.session', {
            turnId: 3, kind: 'session',
            value: { meta: { source: 'codex-app-server', actualModel: 'gpt-5.5-codex', modelProvider: 'openai' } },
          }),
          marker('s-2', 'executor.session', { turnId: 2, kind: 'session', value: { title: 'Limit fix' } }),
        ],
      }),
    );
    const notes = projected.blocks.map((block) => (block.kind === 'notice' ? [block.turnId, block.executor] : undefined));
    // Within a turn the newest context reading replaces the earlier one; across
    // the session the engine's own identity is one row, newest report only. A
    // usage record with no numbers and a title echo state nothing, while a
    // dropped image stays where it happened.
    expect(notes).toEqual([
      ['t2', { kind: 'usage', used: 61_700, size: 200_000 }],
      ['t3', { kind: 'usage', used: 900 }],
      ['t2', { kind: 'session', droppedImage: { reason: 'image exceeds the engine limit', notes: ['Dropped before upload'] } }],
      ['t3', { kind: 'session', observed: { source: 'codex-app-server', model: 'gpt-5.5-codex', provider: 'openai' } }],
    ]);
  });

  it('suppresses the redundant live cron marker and preserves interruption ownership', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'marker',
            markerId: 'cron-fired-1',
            marker: 'cron.fired',
            payload: { origin: { kind: 'cron_job', jobId: 'nightly' } },
            at: FIXED_AT,
          },
          {
            kind: 'marker',
            markerId: 'turn:7:interruption',
            marker: 'interruption',
            payload: { turnId: 7, reason: 'user_cancelled' },
            at: FIXED_AT_1,
          },
        ],
      }),
    );
    expect(projected.blocks).toEqual([
      expect.objectContaining({
        kind: 'notice',
        id: 'agent-marker-turn:7:interruption',
        createdAt: FIXED_AT_1,
        turnId: 't7',
        i18n: { key: 'transcript.marker.interruption' },
      }),
    ]);
  });

  it('places an inline subagent card after the parent tool with nested child facts', () => {
    const previous = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      userTurnSnapshot({ streaming: true, assistantText: 'delegating' }),
    );
    const withSpawn = applyOpsToSnapshot(userTurnSnapshot({ streaming: true, assistantText: 'delegating' }), spawnChildOps());
    const projected = projectAgentTranscriptView(previous, 'main', withSpawn);
    const toolIndex = projected.blocks.findIndex((block) => block.kind === 'tool' && block.toolCallId === TOOL_CALL_ID);
    const cardIndex = projected.blocks.findIndex((block) => block.kind === 'subagent' && block.subagentId === CHILD_AGENT_ID);
    expect(toolIndex).toBeGreaterThanOrEqual(0);
    expect(cardIndex).toBe(toolIndex + 1);
    expect(projected.blocks[cardIndex]).toMatchObject({
      kind: 'subagent',
      subagentId: CHILD_AGENT_ID,
      description: 'Inspect the protocol',
      parentToolCallId: TOOL_CALL_ID,
    });
  });

  it('fills inline subagent cards from compact snapshot.subagents when live fields are missing', () => {
    const shell = applyTranscriptShell('session_test', {
      as_of_seq: 4,
      epoch: 'e1',
      session,
      messages: { items: [], has_more: false },
      in_flight_turn: null,
      pending_approvals: [],
      pending_questions: [],
      subagents: [
        compactSnapshotSubagent({
          id: CHILD_AGENT_ID,
          agent_id: CHILD_AGENT_ID,
          model: 'provider/kimi-for-coding',
          thinking_effort: 'high',
          tool_call_count: 7,
          label: 'research',
          profile: 'researcher',
          parent_agent_id: 'main',
          parent_tool_call_id: TOOL_CALL_ID,
        }),
      ],
    });
    const withSpawn = applyOpsToSnapshot(userTurnSnapshot({ streaming: true, assistantText: 'delegating' }), spawnChildOps());
    const projected = projectAgentTranscriptView(shell, 'main', withSpawn);
    expect(projected.blocks.find((block) => block.kind === 'subagent' && block.subagentId === CHILD_AGENT_ID)).toMatchObject({
      kind: 'subagent',
      subagentId: CHILD_AGENT_ID,
      model: 'provider/kimi-for-coding',
      thinkingEffort: 'high',
      toolCallCount: 7,
      label: 'research',
    });
  });

  it('does not invent model or tool counts when compact snapshot.subagents omit them', () => {
    const withSpawn = applyOpsToSnapshot(userTurnSnapshot({ streaming: true, assistantText: 'delegating' }), spawnChildOps());
    const previous = { ...createViewState('session_test'), snapshotSubagents: [compactSnapshotSubagent({ id: CHILD_AGENT_ID })] };
    const projected = projectAgentTranscriptView(previous, 'main', withSpawn);
    const card = projected.blocks.find(
      (block): block is SubagentBlock => block.kind === 'subagent' && block.subagentId === CHILD_AGENT_ID,
    );
    expect(card?.model).toBeUndefined();
    expect(card?.thinkingEffort).toBeUndefined();
    expect(card?.toolCallCount).toBe(0);
    expect(card?.toolCallCountKnown).toBe(false);
  });

  it('prefers live card fields over compact snapshot.subagents', () => {
    const live: SubagentBlock = {
      kind: 'subagent',
      id: `subagent-${CHILD_AGENT_ID}`,
      subagentId: CHILD_AGENT_ID,
      parentAgentId: 'main',
      parentToolCallId: TOOL_CALL_ID,
      name: 'live-name',
      model: 'provider/live-model',
      thinkingEffort: 'low',
      status: 'running',
      description: 'live description',
      summary: undefined,
      error: undefined,
      startedAt: FIXED_AT,
      endedAt: undefined,
      toolCallCount: 3,
      transcript: [],
    };
    const overlaid = overlaySnapshotSubagentFields(
      [live],
      [
        compactSnapshotSubagent({
          id: CHILD_AGENT_ID,
          model: 'provider/snapshot-model',
          thinking_effort: 'high',
          tool_call_count: 1,
          label: 'snapshot-label',
        }),
      ],
    );
    expect(overlaid[0]).toMatchObject({
      name: 'live-name',
      model: 'provider/live-model',
      thinkingEffort: 'low',
      toolCallCount: 3,
      label: 'snapshot-label',
    });
  });

  it('projects attachments, steer, shell, turn tail, origin agent, and plan/taskref markers', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      capabilityMatrixSnapshot(),
    );
    const kinds = projected.blocks.map((block) => block.kind);
    expect(projected.blocks.find((block) => block.kind === 'user')?.media).toEqual([
      expect.objectContaining({ name: 'diagram.png' }),
    ]);
    expect(kinds).toContain('shell');
    expect(
      projected.blocks.some((block) => block.kind === 'tool' && block.toolCallId === 'bash-1'),
    ).toBe(false);
    expect(projected.turnTail).toMatchObject({ turnId: 't1', durationMs: 1800, ttftMs: 120 });
    expect(projected.blocks.find((block) => block.kind === 'approval')).toMatchObject({
      originAgentId: CHILD_AGENT_ID,
    });
    expect(kinds).toContain('notice');
    expect(projected.blocks.some((block) => block.id.includes('plan-1'))).toBe(true);
    expect(projected.blocks.some((block) => block.kind === 'subagent' && block.subagentId === CHILD_AGENT_ID)).toBe(
      true,
    );
    expect(projected.blocks.some((block) => block.id.includes(`ref-${CHILD_AGENT_ID}`))).toBe(false);
    expect(projected.planMode).toBe(true);
  });

  it('does not render a second user bubble for a prompt echo with the same message id', () => {
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', {
      items: [
        {
          kind: 'turn',
          turnId: 't1',
          ordinal: 1,
          state: 'completed',
          origin: { kind: 'user' },
          prompt: '注意不能一次并发过多…',
          message: {
            messageId: 'msg_01M0KR389HMPV4350ZWVBTZ0YF',
            role: 'user',
            revision: 0,
            provenance: { source: 'engine' },
          },
          startedAt: FIXED_AT,
          steps: [
            {
              kind: 'step',
              stepId: 't1.1',
              turnId: 't1',
              ordinal: 1,
              state: 'completed',
              frames: [
                {
                  kind: 'text',
                  frameId: 'echo-1',
                  role: 'user',
                  text: '注意不能一次并发过多…',
                  part: {
                    partId: 'echo-1',
                    messageId: 'msg_01M0KR389HMPV4350ZWVBTZ0YF',
                    revision: 0,
                    provenance: { source: 'engine' },
                  },
                },
                {
                  kind: 'text',
                  frameId: 'asst-1',
                  role: 'assistant',
                  text: 'ok',
                },
              ],
            },
          ],
        },
      ],
      tasks: [],
      interactions: [],
      attachments: [],
      todos: [],
      prompts: [],
      meta: {},
    });
    const users = projected.blocks.filter((block) => block.kind === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({
      text: '注意不能一次并发过多…',
      userMessageId: 'msg_01M0KR389HMPV4350ZWVBTZ0YF',
    });
  });

  it('keeps identical prompt text separate when the prompt identities differ', () => {
    const turn = (ordinal: number, messageId: string) => ({
      kind: 'turn' as const,
      turnId: `t${ordinal}`,
      ordinal,
      state: 'completed' as const,
      origin: { kind: 'user' as const },
      prompt: 'same prompt',
      message: {
        messageId,
        role: 'user' as const,
        revision: 0,
        provenance: { source: 'engine' as const },
      },
      startedAt: FIXED_AT,
      steps: [],
    });
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', {
      items: [turn(0, 'prompt-1'), turn(1, 'prompt-2')],
      tasks: [],
      interactions: [],
      attachments: [],
      todos: [],
      prompts: [],
      meta: {},
    });

    expect(projected.blocks.filter((block) => block.kind === 'user')).toMatchObject([
      { id: 'user-prompt-1', userMessageId: 'prompt-1', text: 'same prompt' },
      { id: 'user-prompt-2', userMessageId: 'prompt-2', text: 'same prompt' },
    ]);
  });

  it('keeps a user frame as the only body when the legacy turn prompt is missing', () => {
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', {
      items: [
        {
          kind: 'turn',
          turnId: 't-legacy',
          ordinal: 1,
          state: 'completed',
          origin: { kind: 'user' },
          message: {
            messageId: 'msg-legacy-user',
            role: 'user',
            revision: 0,
            provenance: { source: 'engine' },
          },
          startedAt: FIXED_AT,
          steps: [
            {
              kind: 'step',
              stepId: 't-legacy.1',
              turnId: 't-legacy',
              ordinal: 1,
              state: 'completed',
              frames: [
                {
                  kind: 'text',
                  frameId: 'legacy-user-frame',
                  role: 'user',
                  text: 'Only the legacy user frame has this body.',
                  part: {
                    partId: 'legacy-user-frame',
                    messageId: 'msg-legacy-user',
                    revision: 0,
                    provenance: { source: 'engine' },
                  },
                },
              ],
            },
          ],
        },
      ],
      tasks: [],
      interactions: [],
      attachments: [],
      todos: [],
      prompts: [],
      meta: {},
    });
    expect(projected.blocks.filter((block) => block.kind === 'user')).toEqual([
      expect.objectContaining({
        text: 'Only the legacy user frame has this body.',
        userMessageId: 'msg-legacy-user',
      }),
    ]);
  });

  it('keeps canonical tool and shell identities without changing card or locator ids', () => {
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', {
      items: [{ kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [
        { kind: 'step', stepId: 's1', turnId: 't1', ordinal: 1, state: 'completed', frames: [
          { kind: 'tool', frameId: 'read-frame', toolCallId: 'read-call', name: 'Read', state: 'done', output: 'read output' },
          { kind: 'tool', frameId: 'bash-task-frame', toolCallId: 'bash-task-call', name: 'Bash', state: 'done', taskId: 'shell-task', input: { command: 'echo fixture' }, output: 'frame output' },
          { kind: 'tool', frameId: 'bash-frame', toolCallId: 'bash-call', name: 'Bash', state: 'done', input: { command: 'echo fixture' }, output: 'frame-only output' },
        ] },
      ] }, { kind: 'taskref', refId: 'task-ref', taskId: 'standalone-shell' }],
      tasks: [
        { taskId: 'shell-task', kind: 'shell', state: 'completed', detached: false, outputTail: 'task output' },
        { taskId: 'standalone-shell', kind: 'shell', state: 'completed', detached: true, outputTail: 'standalone output' },
      ], interactions: [], attachments: [], todos: [], prompts: [], meta: {},
    });
    expect(projected.blocks).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'tool', id: 'tool-read-call', toolCallId: 'read-call', frameId: 'read-frame', stepId: 's1', turnId: 't1', output: 'read output' }),
      expect.objectContaining({ kind: 'shell', id: 'shell-bash-task-call', commandId: 'bash-task-call', frameId: 'bash-task-frame', stepId: 's1', turnId: 't1', outputTaskId: 'shell-task', output: 'task output' }),
      expect.objectContaining({ kind: 'shell', id: 'shell-bash-call', commandId: 'bash-call', frameId: 'bash-frame', stepId: 's1', turnId: 't1', outputTaskId: undefined, output: 'frame-only output' }),
      expect.objectContaining({ kind: 'shell', id: 'shell-standalone-shell', commandId: 'standalone-shell', outputTaskId: 'standalone-shell', output: 'standalone output' }),
    ]));
    const taskOnly = projected.blocks.find((block) => block.id === 'shell-standalone-shell');
    expect(taskOnly).not.toHaveProperty('frameId');
    expect(taskOnly).not.toHaveProperty('stepId');
  });

  it('combines thinking by proven response instance in live and cold projections without changing source frames', () => {
    const tx = new AgentTranscript('main');
    tx.apply([
      { op: 'turn.upsert', turn: { kind: 'turn', turnId: 't0', ordinal: 0, state: 'running', origin: { kind: 'user' } } },
      { op: 'step.upsert', turnId: 't0', step: { kind: 'step', stepId: 'step-fixture', turnId: 't0', ordinal: 1, state: 'running' } },
    ]);
    const project = () => agentTranscriptToBlocks({ ...tx.snapshot(), agent_id: 'main' });
    const add = (id: string, text: string, responseInstanceId: string) => tx.apply([{ op: 'frame.upsert', turnId: 't0', stepId: 'step-fixture', frame: { kind: 'thinking', frameId: id, text, responseInstanceId } }]);
    add('reasoning-one', 'First item', 'attempt-fixture-one');
    const firstId = project()[0]!.id;
    add('reasoning-two', 'Second item', 'attempt-fixture-one');
    add('reasoning-summary', 'Summary', 'attempt-fixture-one');
    expect(project()).toEqual([expect.objectContaining({ id: firstId, text: 'First item\n\nSecond item\n\nSummary' })]);
    tx.apply([{ op: 'append', target: { type: 'frame', turnId: 't0', stepId: 'step-fixture', frameId: 'reasoning-summary' }, offset: 7, text: ' update' }]);
    expect(project()[0]).toMatchObject({ id: firstId, text: 'First item\n\nSecond item\n\nSummary update', streaming: true });
    add('next-response', 'Separate response', 'attempt-fixture-two');
    expect(project().filter((block) => block.kind === 'thinking')).toHaveLength(2);
    const wire = [
      { type: 'step.begin', uuid: 'step-fixture', turnId: '0', step: 1 },
      ...[['reasoning-one', 'First item'], ['reasoning-two', 'Second item'], ['reasoning-summary', 'Summary update']].map(([uuid, think]) => ({ type: 'content.part', uuid, stepUuid: 'step-fixture', turnId: '0', step: 1, responseInstanceId: 'attempt-fixture-one', part: { type: 'think', think, encrypted: 'fixture-opaque', signature: 'fixture-signature' } })),
      { type: 'content.part', uuid: 'next-response', stepUuid: 'step-fixture', turnId: '0', step: 1, responseInstanceId: 'attempt-fixture-two', part: { type: 'think', think: 'Separate response' } },
      { type: 'step.end', uuid: 'step-fixture', turnId: '0', step: 1, messageId: 'response-fixture-final', finishReason: 'end_turn' },
    ];
    const original = structuredClone(wire);
    const cold = replayAgentWire('main', wire.map((event, time) => ({ type: 'context.append_loop_event', event, time })));
    const coldBlocks = agentTranscriptToBlocks({ ...cold, agent_id: 'main' });
    expect(coldBlocks.map((block) => [block.id, block.kind === 'thinking' ? block.text : undefined])).toEqual(project().map((block) => [block.id, block.kind === 'thinking' ? block.text : undefined]));
    expect(coldBlocks[0]).toMatchObject({ fragments: [{ frameId: 'reasoning-one' }, { frameId: 'reasoning-two' }, { frameId: 'reasoning-summary' }] });
    expect(cold.items.filter((item) => item.kind === 'turn').flatMap((item) => item.steps.flatMap((step) => step.frames))).toHaveLength(4);
    expect(wire).toEqual(original);
    tx.apply([
      { op: 'turn.upsert', turn: { kind: 'turn', turnId: 't0', ordinal: 0, state: 'completed', origin: { kind: 'user' } } },
      { op: 'step.upsert', turnId: 't0', step: { kind: 'step', stepId: 'step-fixture', turnId: 't0', ordinal: 1, state: 'completed' } },
    ]);
    expect(project()[0]).toMatchObject({ id: firstId, streaming: false, fragments: [{ streaming: false }, { streaming: false }, { streaming: false }] });
    expect(coldBlocks[0]).toMatchObject({ id: firstId, streaming: false });
    const folded = foldHistory([...coldBlocks, { kind: 'shell', id: 'quiet-shell', commandId: 'quiet-shell', turnId: 't0', command: 'true', output: '', done: true, isError: false }], undefined);
    expect(folded[0]).toMatchObject({ kind: 'history-fold', thoughts: 2 });
  });

  it('does not project empty thinking frames but keeps their live append target', () => {
    const snapshot = emptySnapshot({
      items: [{
        kind: 'turn', turnId: 't-thinking-display', ordinal: 1, state: 'completed', origin: { kind: 'user' },
        steps: [{
          kind: 'step', stepId: 's-thinking-display', turnId: 't-thinking-display', ordinal: 1, state: 'completed',
          frames: [
            { kind: 'thinking', frameId: 'think-empty', text: '' },
            { kind: 'thinking', frameId: 'think-whitespace', text: '  \n  ' },
            { kind: 'thinking', frameId: 'think-ref', text: '', contentRefs: [{ source: { kind: 'frame', id: 'think-ref' }, revision: 'r1', path: ['text'], kind: 'text', offset: 0, total: 4 }] },
            { kind: 'thinking', frameId: 'think-text', text: ' useful thought ' },
          ],
        }],
      }],
    });
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    expect(projected.blocks.filter((block) => block.kind === 'thinking').map((block) => block.frameId)).toEqual(['think-ref', 'think-text']);

    const tx = new AgentTranscript('main');
    tx.apply([
      { op: 'turn.upsert', turn: { kind: 'turn', turnId: 't-live-thinking', ordinal: 1, state: 'running', origin: { kind: 'user' } } },
      { op: 'step.upsert', turnId: 't-live-thinking', step: { kind: 'step', stepId: 's-live-thinking', turnId: 't-live-thinking', ordinal: 1, state: 'running' } },
      { op: 'frame.upsert', turnId: 't-live-thinking', stepId: 's-live-thinking', frame: { kind: 'thinking', frameId: 'think-live', text: '' } },
    ]);
    const liveBlocks = () => agentTranscriptToBlocks({ ...tx.snapshot(), agent_id: 'main' });
    const beforeProjection = structuredClone(tx.snapshot());
    expect(liveBlocks().filter((block) => block.kind === 'thinking')).toEqual([]);
    expect(tx.snapshot()).toEqual(beforeProjection);
    tx.apply([{ op: 'append', target: { type: 'frame', turnId: 't-live-thinking', stepId: 's-live-thinking', frameId: 'think-live' }, offset: 0, text: 'Later thought' }]);
    expect(liveBlocks()).toEqual([expect.objectContaining({ kind: 'thinking', frameId: 'think-live', text: 'Later thought', streaming: true })]);
    const liveTurn = tx.snapshot().items.find((item) => item.kind === 'turn');
    expect(liveTurn?.kind === 'turn' ? liveTurn.steps.flatMap((step) => step.frames) : []).toEqual([
      expect.objectContaining({ kind: 'thinking', frameId: 'think-live', text: 'Later thought' }),
    ]);
  });

  it('does not project an empty assistant text frame between same-turn process rows', () => {
    const command = (ordinal: number, name: 'Read' | 'Bash') => ({
      kind: 'tool' as const,
      frameId: `tool-${ordinal}`,
      toolCallId: `call-${ordinal}`,
      name,
      state: 'done' as const,
      input: name === 'Bash' ? { command: `printf '${ordinal}\\n'` } : { file_path: `/w/${ordinal}.ts` },
      output: 'ok',
    });
    const empty = (ordinal: number) => ({ kind: 'text' as const, frameId: `empty-${ordinal}`, role: 'assistant' as const, text: ordinal === 2 ? '   ' : '' });
    const snapshot = emptySnapshot({
      items: [{
        kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' }, prompt: 'Run the commands.',
        steps: [
          { kind: 'step', stepId: 's1', turnId: 't1', ordinal: 1, state: 'completed', frames: [{ kind: 'thinking', frameId: 'think-1', text: 'look' }, empty(1), command(1, 'Read')] },
          { kind: 'step', stepId: 's2', turnId: 't1', ordinal: 2, state: 'completed', frames: [empty(2), command(2, 'Bash')] },
          { kind: 'step', stepId: 's3', turnId: 't1', ordinal: 3, state: 'completed', frames: [empty(3), command(3, 'Bash')] },
        ],
      }],
    });
    const source = structuredClone(snapshot.items);
    const blocks = agentTranscriptToBlocks({ ...snapshot, agent_id: 'main' });
    expect(snapshot.items).toEqual(source);
    expect(blocks.filter((block) => block.kind === 'assistant')).toEqual([]);
    const folded = foldHistory(groupBlocks(blocks), undefined);
    expect(folded.filter((node) => node.kind === 'history-fold')).toEqual([
      expect.objectContaining({ steps: 3, thoughts: 1 }),
    ]);
  });

  it('keeps a real assistant row and a pending approval as fold boundaries', () => {
    const bash = (ordinal: number) => ({
      kind: 'tool' as const, frameId: `tool-${ordinal}`, toolCallId: `call-${ordinal}`, name: 'Bash', state: 'done' as const,
      input: { command: `printf '${ordinal}\\n'` }, output: 'ok',
    });
    const spoken = emptySnapshot({
      items: [{
        kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' },
        steps: [{
          kind: 'step', stepId: 's1', turnId: 't1', ordinal: 1, state: 'completed',
          frames: [
            { kind: 'text' as const, frameId: 'gap-1', role: 'assistant' as const, text: '' },
            bash(1),
            { kind: 'text' as const, frameId: 'said', role: 'assistant' as const, text: 'Between the commands.' },
            { kind: 'text' as const, frameId: 'gap-2', role: 'assistant' as const, text: '' },
            bash(2),
          ],
        }],
      }],
    });
    const spokenFold = foldHistory(agentTranscriptToBlocks({ ...spoken, agent_id: 'main' }), undefined);
    expect(spokenFold.map((node) => node.kind)).toEqual(['history-fold', 'assistant', 'history-fold']);
    expect(spokenFold[1]).toMatchObject({ text: 'Between the commands.' });

    const gated = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({
      items: [{
        kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' },
        steps: [{
          kind: 'step', stepId: 's1', turnId: 't1', ordinal: 1, state: 'completed',
          frames: [bash(1), bash(2)],
        }],
      }],
      interactions: [{
        interactionId: 'apr-1', interactionKind: 'approval', toolCallId: 'call-1', state: 'pending',
        anchor: { kind: 'tool_call', toolCallId: 'call-1' },
        request: { toolName: 'Bash', action: 'Run printf' },
      }],
    }));
    const gatedFold = foldHistory(gated.blocks, undefined);
    expect(gatedFold.map((node) => node.kind)).toEqual(['history-fold', 'approval', 'history-fold']);
  });

  it('keeps an empty assistant frame when it still has media or unread text, and shows the first streamed characters', () => {
    const kept = agentTranscriptToBlocks({
      ...emptySnapshot({
        items: [{
          kind: 'turn', turnId: 't1', ordinal: 1, state: 'completed', origin: { kind: 'user' },
          steps: [{
            kind: 'step', stepId: 's1', turnId: 't1', ordinal: 1, state: 'completed',
            frames: [
              { kind: 'text', frameId: 'continued', role: 'assistant', text: '', contentRefs: [{ source: { kind: 'frame', id: 'continued' }, revision: 'r', path: ['text'], kind: 'text', offset: 0, total: 4 }] },
              { kind: 'text', frameId: 'picture', role: 'assistant', text: '', attachmentIds: ['att0'] },
            ],
          }],
        }],
        attachments: [{ attachmentId: 'att0', mediaType: 'image/png', source: { kind: 'session_media', fileId: 'file0' } }],
      }),
      agent_id: 'main',
    });
    expect(kept.map((block) => block.kind === 'assistant' ? block.frameId : block.kind)).toEqual(['continued', 'picture']);
    expect(kept[1]).toMatchObject({ media: [expect.objectContaining({ kind: 'image', fileId: 'file0' })] });

    const tx = new AgentTranscript('main');
    tx.apply([
      { op: 'turn.upsert', turn: { kind: 'turn', turnId: 't0', ordinal: 0, state: 'running', origin: { kind: 'user' } } },
      { op: 'step.upsert', turnId: 't0', step: { kind: 'step', stepId: 's1', turnId: 't0', ordinal: 1, state: 'running' } },
      { op: 'frame.upsert', turnId: 't0', stepId: 's1', frame: { kind: 'text', frameId: 'body', role: 'assistant', text: '' } },
    ]);
    const project = () => {
      const snapshot = tx.snapshot();
      const before = structuredClone(snapshot);
      const blocks = agentTranscriptToBlocks({ ...snapshot, agent_id: 'main' });
      expect(snapshot).toEqual(before);
      return blocks;
    };
    expect(project().some((block) => block.kind === 'assistant')).toBe(false);
    tx.apply([{ op: 'append', target: { type: 'frame', turnId: 't0', stepId: 's1', frameId: 'body' }, offset: 0, text: 'Hi' }]);
    expect(project()).toEqual([expect.objectContaining({ kind: 'assistant', frameId: 'body', text: 'Hi', streaming: true })]);
    const turn = tx.snapshot().items.find((item) => item.kind === 'turn');
    expect(turn?.kind === 'turn' ? turn.steps.flatMap((step) => step.frames) : []).toEqual([
      expect.objectContaining({ kind: 'text', frameId: 'body', text: 'Hi' }),
    ]);
  });

  it('recovers only explicit successful response associations and respects prose and tool barriers', () => {
    const cold = (messageId?: string) => replayAgentWire('main', [
      { type: 'context.append_loop_event', event: { type: 'step.begin', uuid: 'old-step', turnId: '0', step: 1 } },
      ...['one', 'two'].map((think) => ({ type: 'context.append_loop_event', event: { type: 'content.part', uuid: `old-${think}`, stepUuid: 'old-step', turnId: '0', step: 1, part: { type: 'think', think } } })),
      { type: 'context.append_loop_event', event: { type: 'step.end', uuid: 'old-step', turnId: '0', step: 1, messageId, finishReason: 'end_turn' } },
    ]);
    expect(agentTranscriptToBlocks({ ...cold(), agent_id: 'main' })).toHaveLength(2);
    expect(agentTranscriptToBlocks({ ...cold('response-fixture-old'), agent_id: 'main' })).toEqual([expect.objectContaining({ text: 'one\n\ntwo' })]);
    const snapshot = cold('response-fixture-old');
    const turn = snapshot.items.find((item) => item.kind === 'turn')!;
    expect(turn.kind).toBe('turn');
    if (turn.kind !== 'turn') return;
    const first = turn.steps[0]!.frames[0]!;
    const second = turn.steps[0]!.frames[1]!;
    const unknownLiveFrames = ['failed-live', 'successful-live'].map((frameId) => ({ kind: 'thinking' as const, frameId, text: frameId }));
    expect(agentTranscriptToBlocks({ ...snapshot, agent_id: 'main', items: [{ ...turn, steps: [{ ...turn.steps[0]!, frames: unknownLiveFrames }] }] })).toHaveLength(2);
    expect(agentTranscriptToBlocks({ ...cold(''), agent_id: 'main' })).toHaveLength(2);
    const frames = [first, { kind: 'text' as const, frameId: 'body', role: 'assistant' as const, text: 'Body stays here' }, second, { kind: 'tool' as const, frameId: 'tool', toolCallId: 'tool', name: 'Read', state: 'done' as const }, { ...first, frameId: 'after-tool' }];
    const blocks = agentTranscriptToBlocks({ ...snapshot, agent_id: 'main', items: [{ ...turn, steps: [{ ...turn.steps[0]!, frames }] }] });
    expect(blocks.map((block) => block.kind)).toEqual(['thinking', 'assistant', 'thinking', 'tool', 'thinking']);
  });

  it('restores background shell command and owner turn from durable process facts', () => {
    const snapshot = replayAgentWire('main', [
      { type: 'task.started', time: 1, info: { taskId: 'bash-fixture', kind: 'process', command: 'echo fixture', description: 'Check fixture', ownerTurnId: 0, status: 'running', startedAt: 1, detached: true } },
      { type: 'task.terminated', time: 2, info: { taskId: 'bash-fixture', kind: 'process', ownerTurnId: 0, status: 'completed', startedAt: 1, endedAt: 2 }, outputTail: 'fixture output' },
    ]);
    const blocks = agentTranscriptToBlocks({ ...snapshot, agent_id: 'main' });
    expect(blocks).toEqual([expect.objectContaining({ kind: 'shell', command: 'echo fixture', commandTaskId: 'bash-fixture', turnId: 't0', output: 'fixture output', outputTaskId: 'bash-fixture', done: true })]);
  });

  it('projects a shell taskref as a shell card instead of a bare task id', () => {
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', {
      items: [
        {
          kind: 'taskref',
          refId: 'ref-bash-1',
          taskId: 'bash-xxxxxxxx',
          at: FIXED_AT,
        },
      ],
      tasks: [
        {
          taskId: 'bash-xxxxxxxx',
          kind: 'shell',
          state: 'completed',
          detached: true,
          description: '$ sleep 2',
          outputTail: 'done',
          startedAt: FIXED_AT,
          endedAt: FIXED_AT_1,
        },
      ],
      interactions: [],
      attachments: [],
      todos: [],
      prompts: [],
      meta: {},
    });
    expect(projected.blocks).toEqual([
      expect.objectContaining({
        kind: 'shell',
        id: 'shell-bash-xxxxxxxx',
        commandId: 'bash-xxxxxxxx',
        output: 'done',
        done: true,
        isError: false,
      }),
    ]);
  });

  it('keeps the settled user bubble when a regenerate reset drops the turn prompt', () => {
    const previous = projectAgentTranscriptView(createViewState('session_test'), 'main', {
      items: [
        {
          kind: 'turn',
          turnId: 't1',
          ordinal: 1,
          state: 'completed',
          origin: { kind: 'user', payload: { promptId: 'p-edit', userMessageId: 'um-anchor' } },
          prompt: 'First fixture question — edited resend.',
          startedAt: FIXED_AT,
          steps: [
            {
              kind: 'step',
              stepId: 't1.1',
              turnId: 't1',
              ordinal: 1,
              state: 'completed',
              frames: [{ kind: 'text', frameId: 'asst-t1', role: 'assistant', text: 'EDITED-REPLY' }],
            },
          ],
        },
      ],
      tasks: [],
      interactions: [],
      attachments: [],
      todos: [],
      prompts: [
        {
          promptId: 'p-edit',
          status: 'completed',
          userMessageId: 'um-anchor',
          content: [{ type: 'text', text: 'First fixture question — edited resend.' }],
          createdAt: FIXED_AT,
        },
      ],
      meta: {},
    });
    const regenerating = projectAgentTranscriptView(previous, 'main', {
      items: [
        {
          kind: 'turn',
          turnId: 't1',
          ordinal: 1,
          state: 'completed',
          origin: { kind: 'user', payload: { promptId: 'p-regen', userMessageId: 'um-anchor' } },
          startedAt: FIXED_AT,
          endedAt: FIXED_AT_1,
          steps: [
            {
              kind: 'step',
              stepId: 't1.1',
              turnId: 't1',
              ordinal: 1,
              state: 'completed',
              frames: [{ kind: 'text', frameId: 'asst-t1', role: 'assistant', text: 'REGENERATED-REPLY' }],
            },
          ],
        },
      ],
      tasks: [],
      interactions: [],
      attachments: [],
      todos: [],
      prompts: [
        {
          promptId: 'p-regen',
          status: 'running',
          userMessageId: 'um-anchor',
          content: [{ type: 'text', text: 'First fixture question — edited resend.' }],
          createdAt: FIXED_AT_1,
        },
      ],
      meta: {},
    });
    const users = regenerating.blocks.filter((block) => block.kind === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({
      id: 'user-um-anchor',
      text: 'First fixture question — edited resend.',
      userMessageId: 'um-anchor',
      promptStatus: undefined,
    });
  });


  it('preserves unchanged block identities across streaming projections', () => {
    const snapshot = (tail: string): AgentTranscriptSnapshot => ({
      items: [
        {
          kind: 'turn',
          turnId: 't1',
          ordinal: 1,
          state: 'completed',
          origin: { kind: 'user' },
          prompt: 'settled prompt',
          startedAt: FIXED_AT,
          steps: [
            {
              kind: 'step',
              stepId: 't1.1',
              turnId: 't1',
              ordinal: 1,
              state: 'completed',
              frames: [
                { kind: 'text', frameId: 'f-settled', role: 'assistant', text: 'settled answer' },
              ],
            },
          ],
        },
        {
          kind: 'turn',
          turnId: 't2',
          ordinal: 2,
          state: 'running',
          origin: { kind: 'user' },
          prompt: 'live prompt',
          startedAt: FIXED_AT_2,
          steps: [
            {
              kind: 'step',
              stepId: 't2.1',
              turnId: 't2',
              ordinal: 1,
              state: 'running',
              frames: [{ kind: 'text', frameId: 'f-live', role: 'assistant', text: tail }],
            },
          ],
        },
      ],
      tasks: [],
      interactions: [],
      attachments: [],
      todos: [],
      prompts: [],
      meta: {},
      hasMoreOlder: false,
    });
    const first = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot('a'));
    const second = projectAgentTranscriptView(first, 'main', snapshot('ab'));

    for (let index = 0; index < first.blocks.length - 1; index += 1) {
      expect(second.blocks[index]).toBe(first.blocks[index]);
    }
    expect(second.blocks.at(-1)).not.toBe(first.blocks.at(-1));
    expect(second.blocks.at(-1)).toMatchObject({ kind: 'assistant', text: 'ab' });
    expect(projectAgentTranscriptView(second, 'main', snapshot('ab')).blocks).toBe(second.blocks);
  });

  it('reuses settled turn block objects across streaming projection refreshes', () => {
    const snapshot = userTurnSnapshot();
    const first = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    const firstAssistant = first.blocks.find((block) => block.kind === 'assistant');

    const second = projectAgentTranscriptView(first, 'main', snapshot);
    const secondAssistant = second.blocks.find((block) => block.kind === 'assistant');

    expect(firstAssistant).toBeDefined();
    expect(secondAssistant).toBe(firstAssistant);
  });

  it('places a tool-anchored interaction inline instead of at the transcript bottom', () => {
    const source = capabilityMatrixSnapshot();
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', {
      ...source,
      interactions: [
        {
          interactionId: 'apr-bash',
          interactionKind: 'approval',
          toolCallId: 'bash-1',
          anchor: { kind: 'tool_call', toolCallId: 'bash-1' },
          state: 'pending',
          request: {
            turnId: 1,
            toolCallId: 'bash-1',
            toolName: 'Bash',
            action: 'Run ls',
            createdAt: FIXED_AT_1,
          },
        },
      ],
    });
    const shellIndex = projected.blocks.findIndex(
      (block) => block.kind === 'shell' && block.commandId === 'bash-1',
    );
    const approvalIndex = projected.blocks.findIndex((block) => block.id === 'approval-apr-bash');
    expect(shellIndex).toBeGreaterThanOrEqual(0);
    expect(approvalIndex).toBe(shellIndex + 1);
  });

  it('keeps an optimistic queued prompt at its previous timeline position during reconciliation', () => {
    const snapshot = userTurnSnapshot();
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    const assistantIndex = projected.blocks.findIndex((block) => block.kind === 'assistant');
    const queued: UserBlock = {
      kind: 'user',
      id: 'user-um-queued-local',
      text: 'queued while the turn is active',
      createdAt: FIXED_AT_1,
      promptId: 'p-queued-local',
      userMessageId: 'um-queued-local',
      promptStatus: 'queued',
    };
    const previous = {
      ...projected,
      blocks: [
        ...projected.blocks.slice(0, assistantIndex),
        queued,
        ...projected.blocks.slice(assistantIndex),
      ],
    };
    const reconciled = projectAgentTranscriptView(previous, 'main', snapshot);
    const queuedIndex = reconciled.blocks.findIndex((block) => block.id === queued.id);
    const nextAssistantIndex = reconciled.blocks.findIndex((block) => block.kind === 'assistant');
    expect(queuedIndex).toBe(nextAssistantIndex - 1);
  });

  it('uses a late taskref timestamp to place a subagent before a later turn', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'turn',
            turnId: 't1',
            ordinal: 1,
            state: 'completed',
            origin: { kind: 'user' },
            prompt: 'first',
            startedAt: '2026-01-01T00:00:00.000Z',
            endedAt: '2026-01-01T00:00:02.000Z',
            steps: [
              {
                kind: 'step',
                stepId: 't1.1',
                turnId: 't1',
                ordinal: 1,
                state: 'completed',
                endedAt: '2026-01-01T00:00:02.000Z',
                frames: [{ kind: 'text', frameId: 'a1', role: 'assistant', text: 'first answer' }],
              },
            ],
          },
          {
            kind: 'turn',
            turnId: 't2',
            ordinal: 2,
            state: 'completed',
            origin: { kind: 'user' },
            prompt: 'second',
            startedAt: '2026-01-01T00:00:10.000Z',
            endedAt: '2026-01-01T00:00:12.000Z',
            steps: [],
          },
          {
            kind: 'taskref',
            refId: 'ref-orphan',
            taskId: 'task-orphan',
            at: '2026-01-01T00:00:05.000Z',
          },
        ],
        tasks: [
          {
            taskId: 'task-orphan',
            kind: 'subagent',
            state: 'completed',
            detached: false,
            agentId: 'agent-orphan',
            description: 'between turns',
            outputTail: 'done',
            endedAt: '2026-01-01T00:00:06.000Z',
          },
        ],
      }),
    );
    const subagentIndex = projected.blocks.findIndex((block) => block.id === 'subagent-agent-orphan');
    const secondTurnIndex = projected.blocks.findIndex(
      (block) => block.kind === 'user' && block.turnId === 't2',
    );
    expect(subagentIndex).toBeGreaterThanOrEqual(0);
    expect(subagentIndex).toBeLessThan(secondTurnIndex);
  });

  it('does not append page-global subagent tasks whose taskref and parent frame are outside the page', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'turn',
            turnId: 't2',
            ordinal: 2,
            state: 'completed',
            origin: { kind: 'user' },
            prompt: 'visible page',
            startedAt: FIXED_AT_2,
            steps: [],
          },
        ],
        tasks: [
          {
            taskId: 'task-outside-page',
            kind: 'subagent',
            state: 'completed',
            detached: false,
            agentId: 'agent-outside-page',
            description: 'belongs to an older page',
            outputTail: 'done',
            startedAt: FIXED_AT,
          },
        ],
      }),
    );

    expect(projected.blocks.some((block) => block.id === 'subagent-agent-outside-page')).toBe(false);
  });

  it('anchors compacted-turn taskrefs to their preceding turn when ownerTurnId is missing and startedAt is valid, without drifting to later turns', () => {
    const batch = ['agent-1430', 'agent-1431', 'agent-1432', 'agent-1433', 'agent-1434'];
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'turn',
            turnId: 't2328',
            ordinal: 2328,
            state: 'completed',
            origin: { kind: 'user' },
            prompt: 'run 5 background evaluations',
            startedAt: '2026-11-11T01:00:00.000Z',
            endedAt: '2026-11-11T01:02:00.000Z',
            stepsPartial: true,
            steps: [],
          },
          {
            kind: 'marker',
            markerId: 'compaction-2328',
            marker: 'compaction',
            at: '2026-11-11T01:01:30.000Z',
            payload: { phase: 'completed', summary: 'compacted step prefix' },
          },
          ...batch.map((agentId, index) => ({
            kind: 'taskref' as const,
            refId: `ref-${agentId}`,
            taskId: `task-${agentId}`,
            at: `2026-11-11T01:00:1${index}.000Z`,
          })),
          {
            kind: 'turn',
            turnId: 't2329',
            ordinal: 2329,
            state: 'completed',
            origin: { kind: 'user' },
            prompt: 'next question',
            startedAt: '2026-11-11T01:05:00.000Z',
            endedAt: '2026-11-11T01:06:00.000Z',
            steps: [
              {
                kind: 'step',
                stepId: 't2329.1',
                turnId: 't2329',
                ordinal: 1,
                state: 'completed',
                frames: [{ kind: 'text', frameId: 'f-2329', role: 'assistant', text: 'Answered t2329.' }],
              },
            ],
          },
          {
            kind: 'turn',
            turnId: 't2330',
            ordinal: 2330,
            state: 'completed',
            origin: { kind: 'user' },
            prompt: 'latest question',
            startedAt: '2026-11-11T01:10:00.000Z',
            endedAt: '2026-11-11T01:11:00.000Z',
            steps: [
              {
                kind: 'step',
                stepId: 't2330.1',
                turnId: 't2330',
                ordinal: 1,
                state: 'completed',
                frames: [{ kind: 'text', frameId: 'f-2330', role: 'assistant', text: 'Answered t2330.' }],
              },
            ],
          },
        ],
        tasks: batch.map((agentId, index) => ({
          taskId: `task-${agentId}`,
          kind: 'subagent' as const,
          state: index === 0 ? ('running' as const) : ('completed' as const),
          detached: true,
          agentId,
          name: `eval_${index}`,
          ownerTurnId: undefined,
          parentToolCallId: `compacted-call-${index}`,
          startedAt: `2026-11-11T01:00:1${index}.000Z`,
          endedAt: index === 0 ? undefined : `2026-11-11T01:01:2${index}.000Z`,
          outputTail: index === 0 ? '' : 'done',
        })),
      }),
    );

    const subagentBlocks = projected.blocks.filter((block): block is Extract<typeof block, { kind: 'subagent' }> => block.kind === 'subagent');
    expect(subagentBlocks).toHaveLength(5);
    expect(subagentBlocks.map((block) => block.parentTurnId)).toEqual(['t2328', 't2328', 't2328', 't2328', 't2328']);
    const turn2329Index = projected.blocks.findIndex((block) => block.kind === 'user' && block.turnId === 't2329');
    for (const block of subagentBlocks) {
      const idx = projected.blocks.indexOf(block);
      expect(idx).toBeGreaterThan(0);
      expect(idx).toBeLessThan(turn2329Index);
    }
  });

  describe('subagent lifecycle event blocks', () => {
    const spawnTool = (
      toolCallId: string,
      agentId: string,
      startedAt: string,
      input: Record<string, unknown> = { profile: 'Researcher', prompt: 'map the surface' },
      frameId = 'frame-spawn',
    ) =>
      toolFrame(frameId, toolCallId, 'AgentRun', {
        state: 'done',
        input,
        agentRefs: [{ agentId, role: 'child' }],
        startedAt,
      });
    const sendTool = (
      toolCallId: string,
      target: string,
      message: string,
      startedAt: string,
      output?: string,
      frameId = 'frame-send',
    ) =>
      toolFrame(frameId, toolCallId, 'AgentSend', {
        state: 'done',
        input: { target, message },
        output,
        startedAt,
      });
    const resumeTool = (
      toolCallId: string,
      input: Record<string, unknown>,
      startedAt: string,
      extra: Partial<Parameters<typeof toolFrame>[3]> = {},
      frameId = 'frame-resume',
    ) =>
      toolFrame(frameId, toolCallId, 'AgentRun', {
        state: 'done',
        input,
        startedAt,
        ...extra,
      });
    const delegateTurn = (
      turnId: string,
      ordinal: number,
      frames: readonly TranscriptFrame[],
      startedAt: string,
      prompt = 'delegate',
      stepStartedAt = ts(1),
      state: 'running' | 'completed' = 'completed',
    ) =>
      makeTurn(turnId, ordinal, {
        state,
        prompt,
        startedAt,
        steps: frames.length === 0 ? [] : [makeStep(`${turnId}.1`, turnId, 1, frames, { state, startedAt: stepStartedAt })],
      });

    const lifecycleSnapshot = (assistantText?: string, endedAt?: string): AgentTranscriptSnapshot => emptySnapshot({
      items: [
        taskRefItem('ref-agent-1', 'task-agent-1', FIXED_AT_1),
        delegateTurn('t1', 1, [
          spawnTool('spawn-call', 'agent-1', FIXED_AT_1, { profile: 'Researcher', prompt: 'map the surface' }, 'spawn-frame'),
          ...(assistantText === undefined ? [] : [textFrame('assistant-current', assistantText)]),
        ], FIXED_AT, 'delegate', FIXED_AT_1, 'running'),
      ],
      tasks: [subagentTask('task-agent-1', 'agent-1', {
        state: 'completed',
        subagentName: 'Researcher',
        description: 'map the surface',
        startedAt: FIXED_AT_1,
        endedAt,
      })],
    });

    it('places a timestamped terminal event before an undated latest assistant in its running turn', () => {
      let projected = projectMain(lifecycleSnapshot(undefined, FIXED_AT_2));
      for (const text of ['first current answer', 'second current answer', 'latest current answer']) {
        projected = projectMain(lifecycleSnapshot(text, FIXED_AT_2), projected);
        const terminalIndex = projected.blocks.findIndex(
          (block) => block.id === 'subagent-event-agent-1-completed-task-agent-1',
        );
        const latestAssistantIndex = projected.blocks.findLastIndex((block) => block.kind === 'assistant');
        expect(terminalIndex).toBeGreaterThanOrEqual(0);
        expect(latestAssistantIndex).toBeGreaterThanOrEqual(0);
        expect(terminalIndex).toBeLessThan(latestAssistantIndex);
      }
    });

    it('keeps a timestamp-less terminal event beside its card across appends', () => {
      let projected = createViewState('session_test');
      for (const text of ['first current answer', 'latest current answer']) {
        projected = projectMain(lifecycleSnapshot(text), projected);
        const cardIndex = projected.blocks.findIndex((block) => block.id === 'subagent-agent-1');
        const terminalIndex = projected.blocks.findIndex(
          (block) => block.id === 'subagent-event-agent-1-completed-task-agent-1',
        );
        expect(cardIndex).toBeGreaterThanOrEqual(0);
        expect(terminalIndex).toBe(cardIndex + 1);
        expect(projected.blocks[terminalIndex]).toMatchObject({ kind: 'subagent-event', at: undefined });
        expect(projected.blocks.find((block) => block.id === 'subagent-agent-1')).toMatchObject({ endedAt: undefined });
      }
    });

    it('emits in-place spawned and terminal compact entries for a taskref-backed subagent', () => {
      const projected = projectMain(emptySnapshot({
        items: [
          delegateTurn('t1', 1, [spawnTool('call-spawn-1', 'agent-1', ts(1))], ts(0)),
          taskRefItem('ref-agent-1', 'task-agent-1', ts(1)),
          delegateTurn('t2', 2, [], ts(10), 'meanwhile'),
        ],
        tasks: [subagentTask('task-agent-1', 'agent-1', {
          state: 'completed',
          subagentName: 'Researcher',
          description: 'map the surface',
          startedAt: ts(1),
          endedAt: ts(20),
          resultSummary: 'Surface mapped.',
        })],
      }));
      const spawned = projected.blocks.find((block) => block.id === 'subagent-event-agent-1-spawned-task-agent-1');
      const terminal = projected.blocks.find((block) => block.id === 'subagent-event-agent-1-completed-task-agent-1');
      expect(spawned).toMatchObject({
        kind: 'subagent-event', subagentId: 'agent-1', name: 'Researcher', event: 'spawned', status: 'completed', at: ts(1),
      });
      expect(terminal).toMatchObject({
        kind: 'subagent-event', subagentId: 'agent-1', event: 'completed', at: ts(20),
      });
      const t2Index = projected.blocks.findIndex((block) => block.kind === 'user' && block.turnId === 't2');
      expect(projected.blocks.indexOf(spawned!)).toBeLessThan(t2Index);
      expect(projected.blocks.indexOf(terminal!)).toBeGreaterThan(t2Index);
    });

    it('emits send-injection and resume entries from parent tool frames', () => {
      const projected = projectMain(emptySnapshot({
        items: [delegateTurn('t1', 1, [
          spawnTool('call-spawn-1', 'agent-1', ts(1)),
          sendTool('call-send-1', 'agent-1', 'also check the wire envelope', ts(3), JSON.stringify({ status: 'queued' })),
          resumeTool('call-resume-1', { resume_agent_ids: { 'agent-1': 'keep going' } }, ts(5)),
          sendTool('call-send-stray', 'nobody-known', 'hi', ts(6), undefined, 'frame-stray-send'),
        ], ts(0))],
        tasks: [subagentTask('task-agent-1', 'agent-1', {
          subagentName: 'Researcher',
          description: 'map the surface',
          startedAt: ts(1),
        })],
      }));
      const sent = projected.blocks.find((block) => block.kind === 'subagent-event' && block.event === 'sent');
      const resumed = projected.blocks.find((block) => block.kind === 'subagent-event' && block.event === 'resumed');
      for (const id of ['tool-call-send-1', 'tool-call-resume-1']) {
        expect(projected.blocks.find((block) => block.id === id)).toMatchObject({ agentRefs: [{ agentId: 'agent-1' }] });
      }
      expect(sent).toMatchObject({
        id: 'subagent-event-agent-1-send-call-send-1',
        subagentId: 'agent-1',
        at: ts(3),
        turnId: 't1',
        message: 'also check the wire envelope',
        delivery: 'queued',
      });
      expect(resumed).toMatchObject({
        id: 'subagent-event-agent-1-resume-call-resume-1',
        subagentId: 'agent-1',
        at: ts(5),
      });
      expect(projected.blocks.some((block) => block.kind === 'subagent-event' && block.id.includes('call-send-stray'))).toBe(false);
      expect(projected.blocks.some((block) => block.kind === 'subagent-event' && block.event === 'completed')).toBe(false);
    });

    it('anchors sent/resumed entries after their triggering tool block without splitting the tool fold', () => {
      const projected = projectMain(emptySnapshot({
        items: [delegateTurn('t1', 1, [
          toolFrame('frame-read', 'call-read-1', 'Read', { state: 'done', input: { file_path: 'a.ts' }, startedAt: ts(1) }),
          toolFrame('frame-edit', 'call-edit-1', 'Edit', { state: 'done', input: { file_path: 'a.ts' }, startedAt: ts(2) }),
          spawnTool('call-spawn-1', 'agent-1', ts(3), { profile: 'Researcher', prompt: 'map the surface' }, 'frame-spawn-1'),
          spawnTool('call-spawn-2', 'agent-2', ts(4), { profile: 'Scout', prompt: 'probe the edges' }, 'frame-spawn-2'),
          sendTool('call-send-1', 'agent-1', 'also check the wire envelope', ts(5)),
          resumeTool('call-resume-1', { resume_agent_ids: { 'agent-1': 'keep going', 'agent-2': 'you too' } }, ts(6)),
        ], ts(0))],
      }));
      const indexOf = (id: string) => projected.blocks.findIndex((block) => block.id === id);
      const sendToolIdx = indexOf('tool-call-send-1');
      const resumeToolIdx = indexOf('tool-call-resume-1');
      expect(sendToolIdx).toBeGreaterThanOrEqual(0);
      expect(resumeToolIdx).toBeGreaterThanOrEqual(0);
      expect(indexOf('subagent-event-agent-1-send-call-send-1')).toBe(sendToolIdx + 1);
      expect(indexOf('subagent-event-agent-1-resume-call-resume-1')).toBe(resumeToolIdx + 1);
      expect(indexOf('subagent-event-agent-2-resume-call-resume-1')).toBe(resumeToolIdx + 2);
      const nodes = groupBlocks(projected.blocks);
      expect(nodes.some((node) => node.kind === 'tool-group')).toBe(false);
      expect(nodes).toEqual(projected.blocks);
    });

    it('scopes compact entries to direct children when filtering a page', () => {
      const state = projectMain(emptySnapshot({
        items: [taskRefItem('ref-agent-1', 'task-agent-1', ts(1)), taskRefItem('ref-agent-2', 'task-agent-2', ts(2))],
        tasks: [subagentTask('task-agent-1', 'agent-1', { startedAt: undefined }), subagentTask('task-agent-2', 'agent-2', { startedAt: undefined })],
      }));
      const forest = buildAgentForest([], [
        { agentId: 'main', name: 'main' },
        { agentId: 'agent-1', parentAgentId: 'main', name: 'Child' },
        { agentId: 'agent-2', parentAgentId: 'agent-1', name: 'Grandchild' },
      ]);
      const filtered = filterBlocksToDirectChildren(state.blocks, forest, 'main');
      expect(filtered.some((block) => block.kind === 'subagent-event' && block.subagentId === 'agent-1')).toBe(true);
      expect(filtered.some((block) => block.kind === 'subagent-event' && block.subagentId === 'agent-2')).toBe(false);
      const childFiltered = filterBlocksToDirectChildren(state.blocks, forest, 'agent-1');
      expect(childFiltered.some((block) => block.kind === 'subagent-event' && block.subagentId === 'agent-2')).toBe(true);
    });

    it('keeps per-run history across an AgentRun(resume) re-prompt: spawn → completed → resumed → completed', () => {
      const projected = projectMain(emptySnapshot({
        items: [
          delegateTurn('t1', 1, [spawnTool('call-spawn-1', 'agent-1', ts(1))], ts(0)),
          taskRefItem('ref-run-1', 'task-agent-1-run-1', ts(1)),
          delegateTurn('t2', 2, [resumeTool('call-resume-1', { resume: 'Researcher', prompt: 'one more pass' }, ts(30))], ts(29), 'resume it', ts(30)),
          taskRefItem('ref-run-2', 'task-agent-1-run-2', ts(30)),
        ],
        tasks: [
          subagentTask('task-agent-1-run-1', 'agent-1', { state: 'completed', name: 'Researcher', subagentName: 'Researcher', description: 'map the surface', startedAt: ts(1), endedAt: ts(20), resultSummary: 'First pass done.' }),
          subagentTask('task-agent-1-run-2', 'agent-1', { state: 'completed', name: 'Researcher', subagentName: 'Researcher', description: 'one more pass', startedAt: ts(30), endedAt: ts(45), resultSummary: 'Second pass done.' }),
        ],
      }));
      const events = projected.blocks.filter((block) => block.kind === 'subagent-event');
      expect(events.map((block) => (block.kind === 'subagent-event' ? block.event : undefined))).toEqual(['spawned', 'completed', 'resumed', 'completed']);
      expect(events.map((block) => block.id)).toEqual([
        'subagent-event-agent-1-spawned-task-agent-1-run-1',
        'subagent-event-agent-1-completed-task-agent-1-run-1',
        'subagent-event-agent-1-resume-call-resume-1',
        'subagent-event-agent-1-completed-task-agent-1-run-2',
      ]);
      expect(events[0]).toMatchObject({ at: ts(1) });
      expect(events[1]).toMatchObject({ at: ts(20) });
      expect(events[2]).toMatchObject({ at: ts(30), turnId: 't2' });
      expect(events[3]).toMatchObject({ at: ts(45) });
      const t2Index = projected.blocks.findIndex((block) => block.kind === 'user' && block.turnId === 't2');
      expect(projected.blocks.indexOf(events[1]!)).toBeLessThan(t2Index);
      expect(projected.blocks.indexOf(events[2]!)).toBeGreaterThan(t2Index);
      const subagentCards = projected.blocks.filter((block) => block.kind === 'subagent');
      expect(subagentCards).toHaveLength(2);
      expect(subagentCards[0]).toMatchObject({
        id: 'subagent-agent-1',
        taskId: 'task-agent-1-run-1',
        summary: 'First pass done.',
      });
      expect(subagentCards[1]).toMatchObject({
        id: 'subagent-agent-1-task-agent-1-run-2',
        taskId: 'task-agent-1-run-2',
        resumed: true,
        parentToolCallId: 'call-resume-1',
        summary: 'Second pass done.',
      });
    });

    it('keeps failed and resumed runs of the same agent as distinct cards without swallowing the failure', () => {
      const projected = projectMain(emptySnapshot({
        items: [
          delegateTurn(
            't1', 1,
            [spawnTool('call-spawn-fail', 'agent-ws-1', ts(1), { profile: 'explore', name: 'web_shared_remote_spaces', prompt: 'audit remote spaces' }, 'f-spawn')],
            ts(0), 'dispatch explorer',
          ),
          taskRefItem('ref-ws-fail', 'task-ws-run-1', ts(1)),
          delegateTurn(
            't2', 2,
            [resumeTool('call-resume-ok', { resume: 'web_shared_remote_spaces', prompt: 'retry with token' }, ts(21), {}, 'f-resume')],
            ts(20), 'resume it', ts(21),
          ),
          taskRefItem('ref-ws-ok', 'task-ws-run-2', ts(21)),
        ],
        tasks: [
          subagentTask('task-ws-run-1', 'agent-ws-1', {
            state: 'failed', detached: true, name: 'web_shared_remote_spaces',
            parentToolCallId: 'call-spawn-fail', error: 'SSH handshake timed out after 10s',
            startedAt: ts(1), endedAt: ts(11),
          }),
          subagentTask('task-ws-run-2', 'agent-ws-1', {
            state: 'completed', detached: true, name: 'web_shared_remote_spaces',
            parentToolCallId: 'call-resume-ok', resultSummary: 'Verified 4 remote spaces and synced bindings.',
            startedAt: ts(21), endedAt: ts(35),
          }),
        ],
      }));
      const cards = projected.blocks.filter((block) => block.kind === 'subagent');
      expect(cards).toHaveLength(2);
      expect(cards[0]).toMatchObject({
        id: 'subagent-agent-ws-1',
        taskId: 'task-ws-run-1',
        status: 'failed',
        error: 'SSH handshake timed out after 10s',
      });
      expect(cards[1]).toMatchObject({
        id: 'subagent-agent-ws-1-task-ws-run-2',
        taskId: 'task-ws-run-2',
        resumed: true,
        status: 'completed',
        summary: 'Verified 4 remote spaces and synced bindings.',
      });
    });

    it('uses the latest task state when a foreground task-id run has no taskref', () => {
      const projected = projectMain(emptySnapshot({
        items: [
          taskRefItem('ref-background-run', 'task-background-run', ts(1)),
          delegateTurn(
            't2', 2,
            [resumeTool('call-foreground-run', { resume: 'worker', prompt: 'finish' }, ts(11), {
              agentRefs: [{ agentId: 'agent-1', role: 'child' }], endedAt: ts(12),
            }, 'frame-foreground-run')],
            ts(10), 'run it in the foreground',
          ),
        ],
        tasks: [
          subagentTask('task-background-run', 'agent-1', { detached: true, name: 'worker', description: 'first run', startedAt: ts(1) }),
          subagentTask('task-foreground-run', 'agent-1', {
            state: 'completed', name: 'worker', description: 'finish', outputTail: 'done',
            resultSummary: 'Foreground run completed.', startedAt: ts(11), endedAt: ts(20),
          }),
        ],
      }));
      expect(projected.blocks.find((block) => block.id === 'subagent-agent-1')).toMatchObject({
        kind: 'subagent', status: 'completed', summary: 'Foreground run completed.', startedAt: ts(11), endedAt: ts(20),
      });
    });

    it('addresses resume/send refs by the projected stable name, never tool input labels', () => {
      const projected = projectMain(emptySnapshot({
        items: [delegateTurn('t1', 1, [
          spawnTool('call-spawn-1', 'agent-1', ts(1), { profile: 'coder', name: 'alpha', prompt: 'work' }, 'frame-spawn-1'),
          spawnTool('call-spawn-2', 'agent-2', ts(2), { profile: 'coder', name: 'beta', prompt: 'work' }, 'frame-spawn-2'),
          resumeTool('call-resume-1', { resume: 'beta', prompt: 'one more pass' }, ts(5)),
          sendTool('call-send-1', 'alpha', 'ping', ts(6)),
        ], ts(0))],
        tasks: [
          subagentTask('task-alpha', 'agent-1', { name: 'alpha', subagentName: 'coder', startedAt: ts(1) }),
          subagentTask('task-beta', 'agent-2', { name: 'beta', subagentName: 'coder', startedAt: ts(2) }),
        ],
      }));
      expect(projected.blocks.filter((block) => block.kind === 'subagent').map((block) => (block.kind === 'subagent' ? block.name : ''))).toEqual(['alpha', 'beta']);
      expect(projected.blocks.find((block) => block.kind === 'subagent-event' && block.event === 'resumed')).toMatchObject({ subagentId: 'agent-2', at: ts(5) });
      expect(projected.blocks.find((block) => block.kind === 'subagent-event' && block.event === 'sent')).toMatchObject({ subagentId: 'agent-1', at: ts(6) });
    });

    it('does not address an anonymous child through its profile fallback', () => {
      const projected = projectMain(emptySnapshot({
        items: [
          taskRefItem('ref-named', 'task-named', ts(1)),
          taskRefItem('ref-anonymous', 'task-anonymous', ts(2)),
          delegateTurn('t1', 1, [
            sendTool('call-send-coder', 'coder', 'ping', ts(4), undefined, 'frame-send-coder'),
            resumeTool('call-resume-coder', { resume: 'coder', prompt: 'continue' }, ts(5), {}, 'frame-resume-coder'),
          ], ts(3), undefined),
        ],
        tasks: [
          subagentTask('task-named', 'agent-named', { name: 'coder', subagentName: 'coder', startedAt: undefined }),
          subagentTask('task-anonymous', 'agent-anonymous', { subagentName: 'coder', startedAt: undefined }),
        ],
      }));
      expect(projected.blocks.filter((block) => block.kind === 'subagent').map((block) => (block.kind === 'subagent' ? block.name : ''))).toEqual(['coder', 'coder']);
      expect(projected.blocks.find((block) => block.kind === 'subagent-event' && block.id.includes('send-coder'))).toMatchObject({ subagentId: 'agent-named', event: 'sent' });
      expect(projected.blocks.find((block) => block.kind === 'subagent-event' && block.id.includes('resume-coder'))).toMatchObject({ subagentId: 'agent-named', event: 'resumed' });
    });

    it('emits no card or lifecycle events for a roster task whose run never entered the page', () => {
      const projected = projectMain(emptySnapshot({
        items: [delegateTurn('t1', 1, [], ts(30), 'just chatting')],
        tasks: [subagentTask('task-off-page', 'agent-1', { state: 'completed', startedAt: ts(1), endedAt: ts(20), resultSummary: 'done long ago' })],
      }));
      expect(projected.blocks.some((block) => block.kind === 'subagent')).toBe(false);
      expect(projected.blocks.some((block) => block.kind === 'subagent-event')).toBe(false);
    });

    it('renders a resume-only page without a fake spawned entry until the older page loads', () => {
      const resumeTurn = delegateTurn('t2', 2, [resumeTool('call-resume-1', { resume: 'agent-1', prompt: 'one more pass' }, ts(30))], ts(29), 'resume it', ts(30));
      const resumeTaskref = taskRefItem('ref-run-2', 'task-agent-1-run-2', ts(30));
      const tasks = [
        subagentTask('task-agent-1-run-1', 'agent-1', { state: 'completed', startedAt: ts(1), endedAt: ts(20) }),
        subagentTask('task-agent-1-run-2', 'agent-1', { state: 'completed', startedAt: ts(30), endedAt: ts(45) }),
      ];
      const pageTwo = projectMain(emptySnapshot({ items: [resumeTurn, resumeTaskref], tasks }));
      expect(pageTwo.blocks.filter((block) => block.kind === 'subagent-event').map((block) => block.id)).toEqual([
        'subagent-event-agent-1-resume-call-resume-1',
        'subagent-event-agent-1-completed-task-agent-1-run-2',
      ]);

      const olderItems = [
        delegateTurn('t1', 1, [spawnTool('call-spawn-1', 'agent-1', ts(1))], ts(0)),
        taskRefItem('ref-run-1', 'task-agent-1-run-1', ts(1)),
      ];
      const full = projectMain(emptySnapshot({ items: [...olderItems, resumeTurn, resumeTaskref], tasks }));
      expect(full.blocks.filter((block) => block.kind === 'subagent-event').map((block) => block.id)).toEqual([
        'subagent-event-agent-1-spawned-task-agent-1-run-1',
        'subagent-event-agent-1-completed-task-agent-1-run-1',
        'subagent-event-agent-1-resume-call-resume-1',
        'subagent-event-agent-1-completed-task-agent-1-run-2',
      ]);
    });

    it('resolves a cold-page AgentSend target from the projected stable name', () => {
      const projected = projectMain(emptySnapshot({
        items: [delegateTurn('t2', 2, [sendTool('call-send-1', 'alpha', 'ping', ts(31))], ts(30), 'nudge the child', ts(31))],
        tasks: [subagentTask('task-alpha', 'agent-1', { name: 'alpha', subagentName: 'coder', startedAt: ts(1) })],
      }));
      expect(projected.blocks.find((block) => block.kind === 'subagent-event' && block.event === 'sent')).toMatchObject({
        id: 'subagent-event-agent-1-send-call-send-1', subagentId: 'agent-1', at: ts(31), turnId: 't2',
      });
    });

    it('never crowns a timed resume run as the first spawn when the original run has no clock', () => {
      const projected = projectMain(emptySnapshot({
        items: [delegateTurn('t2', 2, [], ts(29), 'resume it'), taskRefItem('ref-run-2', 'task-agent-1-run-2', ts(30))],
        tasks: [
          subagentTask('task-agent-1-run-1', 'agent-1', { state: 'completed', startedAt: undefined, endedAt: ts(20) }),
          subagentTask('task-agent-1-run-2', 'agent-1', { state: 'completed', startedAt: ts(30), endedAt: ts(45) }),
        ],
      }));
      const events = projected.blocks.filter((block) => block.kind === 'subagent-event');
      expect(events.some((block) => block.kind === 'subagent-event' && block.event === 'spawned')).toBe(false);
      expect(events.map((block) => block.id)).toEqual(['subagent-event-agent-1-completed-task-agent-1-run-2']);
    });

    it('keeps one canonical card on main when manual user messages or autonomous receipts continue an existing subagent', () => {
      const projected = projectMain(emptySnapshot({
        items: [
          delegateTurn(
            't1', 1,
            [spawnTool('call-spawn-1', 'agent-1', ts(1), { profile: 'implementer', name: 'alice', prompt: 'Audit auth flow' }, 'f-spawn-1')],
            ts(0), 'dispatch alice',
          ),
          taskRefItem('ref-initial', 'task-initial', ts(1)),
          taskRefItem('ref-manual-1', 'task-manual-1', ts(30)),
          taskRefItem('ref-manual-2', 'task-manual-2', ts(50)),
        ],
        tasks: [
          subagentTask('task-initial', 'agent-1', {
            state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
            parentToolCallId: 'call-spawn-1', description: 'Audit auth flow',
            startedAt: ts(1), endedAt: ts(20), resultSummary: 'Initial audit done.',
          }),
          subagentTask('task-manual-1', 'agent-1', {
            state: 'completed', detached: true, subagentName: 'implementer',
            parentToolCallId: '', description: 'implementer',
            startedAt: ts(30), endedAt: ts(40), resultSummary: 'First manual follow-up done.',
          }),
          subagentTask('agent-receipt-1', 'agent-1', {
            state: 'completed', detached: true, subagentName: 'implementer',
            description: 'Continue implementer agent after task-initial (completed)',
            startedAt: ts(30), endedAt: ts(41), resultSummary: 'First manual follow-up done.',
          }),
          subagentTask('task-manual-2', 'agent-1', {
            state: 'running', detached: true, subagentName: 'implementer',
            description: 'Continue implementer agent',
            startedAt: ts(50),
          }),
        ],
      }));
      const cards = projected.blocks.filter((block) => block.kind === 'subagent');
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({
        id: 'subagent-agent-1',
        taskId: 'task-initial',
        resultTaskId: 'task-manual-1',
        parentToolCallId: 'call-spawn-1',
        name: 'alice',
        description: 'Audit auth flow',
        status: 'running',
        summary: 'First manual follow-up done.',
        endedAt: undefined,
      });
      const events = projected.blocks.filter((block) => block.kind === 'subagent-event');
      expect(events.map((block) => block.id)).toEqual([
        'subagent-event-agent-1-spawned-task-initial',
        'subagent-event-agent-1-completed-task-initial',
      ]);
    });

    it('gives manual prompt plus autonomous receipt a single display representation on-page (same turn and cross turn) and when paged out', () => {
      const receiptNoticeXml = (taskId: string, body: string) =>
        `<notification id="task:${taskId}:completed" category="task" type="task.completed" source_kind="subagent" source_id="${taskId}">\nTitle: Background agent completed\n${body}\n</notification>`;
      const receiptTasks = [
        { id: 'task-initial', agent_id: 'agent-1', status: 'completed', output_preview: 'Initial audit done.' },
        { id: 'task-http-1', agent_id: 'agent-1', status: 'completed', output_preview: 'Manual reply' },
        { id: 'agent-receipt-agent-1-1', agent_id: 'agent-1', status: 'completed', output_preview: 'Manual reply' },
      ];
      const baseTasks = [
        subagentTask('task-initial', 'agent-1', {
          state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
          parentToolCallId: 'call-spawn-1', description: 'Audit auth flow',
          startedAt: ts(1), endedAt: ts(10), resultSummary: 'Initial audit done.',
        }),
        subagentTask('task-http-1', 'agent-1', {
          state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
          description: 'Audit auth flow', startedAt: ts(20), endedAt: ts(25), resultSummary: 'Manual reply',
        }),
        subagentTask('agent-receipt-agent-1-1', 'agent-1', {
          state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
          description: 'Continue implementer agent after task-initial (completed)',
          startedAt: ts(20), endedAt: ts(26), resultSummary: 'Manual reply',
        }),
      ];

      // 1. Same-turn on-page: notification is absorbed into the single card with resultTaskId pointing at the continuation task.
      const sameTurnSnap = emptySnapshot({
        items: [
          makeTurn('t1', 1, {
            prompt: 'dispatch alice',
            startedAt: ts(0),
            steps: [
              makeStep('t1.1', 't1', 1, [
                spawnTool('call-spawn-1', 'agent-1', ts(1), { profile: 'implementer', name: 'alice', prompt: 'Audit auth flow' }, 'f-spawn-1'),
                textFrame('f-note-1', receiptNoticeXml('agent-receipt-agent-1-1', 'Manual reply'), 'user', {
                  origin: { kind: 'task', taskId: 'agent-receipt-agent-1-1' },
                }),
              ], { startedAt: ts(1) }),
            ],
          }),
          taskRefItem('ref-initial', 'task-initial', ts(1)),
          taskRefItem('ref-http-1', 'task-http-1', ts(20)),
        ],
        tasks: baseTasks,
      });
      const sameTurnNodes = readSubagentEndings(projectMain(sameTurnSnap).blocks, receiptTasks);
      const sameTurnCards = sameTurnNodes.filter((node) => node.kind === 'subagent');
      const sameTurnEndings = sameTurnNodes.filter((node) => node.kind === 'subagent-ended');
      expect(sameTurnCards).toHaveLength(1);
      expect(sameTurnEndings).toHaveLength(0);
      expect(sameTurnCards[0]).toMatchObject({
        id: 'subagent-agent-1',
        taskId: 'task-initial',
        resultTaskId: 'task-http-1',
        summary: 'Manual reply',
      });

      // 2. Cross-turn on-page: Turn 1 card keeps its own Turn 1 summary; Turn 2 EndedRow carries "Manual reply" once with dispatch link.
      const crossTurnSnap = emptySnapshot({
        items: [
          makeTurn('t1', 1, {
            prompt: 'dispatch alice',
            startedAt: ts(0),
            endedAt: ts(12),
            steps: [
              makeStep('t1.1', 't1', 1, [
                spawnTool('call-spawn-1', 'agent-1', ts(1), { profile: 'implementer', name: 'alice', prompt: 'Audit auth flow' }, 'f-spawn-1'),
                textFrame('f-a1', 'Turn 1 done.'),
              ], { startedAt: ts(1) }),
            ],
          }),
          taskRefItem('ref-initial', 'task-initial', ts(1)),
          taskRefItem('ref-http-1', 'task-http-1', ts(20)),
          makeTurn('t2', 2, {
            startedAt: ts(26),
            endedAt: ts(30),
            steps: [
              makeStep('t2.1', 't2', 1, [
                textFrame('f-note-2', receiptNoticeXml('agent-receipt-agent-1-1', 'Manual reply'), 'user', {
                  origin: { kind: 'task', taskId: 'agent-receipt-agent-1-1' },
                }),
                textFrame('f-a2', 'Noted manual reply.'),
              ], { startedAt: ts(26) }),
            ],
          }),
        ],
        tasks: baseTasks,
      });
      const crossTurnNodes = readSubagentEndings(projectMain(crossTurnSnap).blocks, receiptTasks);
      const crossTurnCards = crossTurnNodes.filter((node) => node.kind === 'subagent');
      const crossTurnEndings = crossTurnNodes.filter((node) => node.kind === 'subagent-ended');
      expect(crossTurnCards).toHaveLength(1);
      expect(crossTurnCards[0]).toMatchObject({
        id: 'subagent-agent-1',
        taskId: 'task-initial',
        resultTaskId: undefined,
        summary: 'Initial audit done.',
      });
      expect(crossTurnEndings).toHaveLength(1);
      expect(crossTurnEndings[0]).toMatchObject({
        taskId: 'agent-receipt-agent-1-1',
        dispatchOnPage: true,
        dispatchCardId: 'subagent-agent-1',
      });

      // 3. Paged-out original spawn: no duplicate card alongside EndedRow.
      const pagedOutSnap = emptySnapshot({
        items: [
          taskRefItem('ref-http-1', 'task-http-1', ts(20)),
          makeTurn('t2', 2, {
            startedAt: ts(26),
            endedAt: ts(30),
            steps: [
              makeStep('t2.1', 't2', 1, [
                textFrame('f-note-3', receiptNoticeXml('agent-receipt-agent-1-1', 'Manual reply'), 'user', {
                  origin: { kind: 'task', taskId: 'agent-receipt-agent-1-1' },
                }),
                textFrame('f-a3', 'Noted manual reply.'),
              ], { startedAt: ts(26) }),
            ],
          }),
        ],
        tasks: baseTasks,
      });
      const pagedOutNodes = readSubagentEndings(projectMain(pagedOutSnap).blocks, receiptTasks);
      expect(pagedOutNodes.filter((node) => node.kind === 'subagent')).toHaveLength(0);
      const pagedOutEndings = pagedOutNodes.filter((node) => node.kind === 'subagent-ended');
      expect(pagedOutEndings).toHaveLength(1);
      expect(pagedOutEndings[0]).toMatchObject({
        taskId: 'agent-receipt-agent-1-1',
        dispatchOnPage: false,
      });

      // 4. Two distinct same-turn manual replies: both survive (Reply 1 as EndedRow, Reply 2 on the card).
      const twoSameTurnTasks = [
        ...receiptTasks,
        { id: 'task-http-2', agent_id: 'agent-1', status: 'completed', output_preview: 'Second manual reply' },
        { id: 'agent-receipt-agent-1-2', agent_id: 'agent-1', status: 'completed', output_preview: 'Second manual reply' },
      ];
      const twoSameTurnSnap = emptySnapshot({
        items: [
          makeTurn('t1', 1, {
            prompt: 'dispatch alice',
            startedAt: ts(0),
            steps: [
              makeStep('t1.1', 't1', 1, [
                spawnTool('call-spawn-1', 'agent-1', ts(1), { profile: 'implementer', name: 'alice', prompt: 'Audit auth flow' }, 'f-spawn-1'),
                textFrame('f-note-1', receiptNoticeXml('agent-receipt-agent-1-1', 'Manual reply'), 'user', {
                  origin: { kind: 'task', taskId: 'agent-receipt-agent-1-1' },
                }),
                textFrame('f-note-2', receiptNoticeXml('agent-receipt-agent-1-2', 'Second manual reply'), 'user', {
                  origin: { kind: 'task', taskId: 'agent-receipt-agent-1-2' },
                }),
              ], { startedAt: ts(1) }),
            ],
          }),
          taskRefItem('ref-initial', 'task-initial', ts(1)),
          taskRefItem('ref-http-1', 'task-http-1', ts(20)),
          taskRefItem('ref-http-2', 'task-http-2', ts(30)),
        ],
        tasks: [
          ...baseTasks,
          subagentTask('task-http-2', 'agent-1', {
            state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
            description: 'Audit auth flow', startedAt: ts(30), endedAt: ts(35), resultSummary: 'Second manual reply',
          }),
          subagentTask('agent-receipt-agent-1-2', 'agent-1', {
            state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
            description: 'Continue implementer agent after task-http-1 (completed)',
            startedAt: ts(30), endedAt: ts(36), resultSummary: 'Second manual reply',
          }),
        ],
      });
      const twoSameTurnNodes = readSubagentEndings(projectMain(twoSameTurnSnap).blocks, twoSameTurnTasks);
      expect(twoSameTurnNodes.filter((node) => node.kind === 'subagent')).toMatchObject([
        { id: 'subagent-agent-1', taskId: 'task-initial', resultTaskId: 'task-http-2', summary: 'Second manual reply' },
      ]);
      expect(twoSameTurnNodes.filter((node) => node.kind === 'subagent-ended')).toMatchObject([
        { taskId: 'agent-receipt-agent-1-1', dispatchOnPage: true, dispatchCardId: 'subagent-agent-1' },
      ]);

      // 5. Same-turn Reply 1 + cross-turn Reply 2: card displays Reply 1, Turn 2 EndedRow displays Reply 2.
      const mixedTurnSnap = emptySnapshot({
        items: [
          makeTurn('t1', 1, {
            prompt: 'dispatch alice',
            startedAt: ts(0),
            endedAt: ts(27),
            steps: [
              makeStep('t1.1', 't1', 1, [
                spawnTool('call-spawn-1', 'agent-1', ts(1), { profile: 'implementer', name: 'alice', prompt: 'Audit auth flow' }, 'f-spawn-1'),
                textFrame('f-note-1', receiptNoticeXml('agent-receipt-agent-1-1', 'Manual reply'), 'user', {
                  origin: { kind: 'task', taskId: 'agent-receipt-agent-1-1' },
                }),
                textFrame('f-a1', 'Turn 1 done.'),
              ], { startedAt: ts(1) }),
            ],
          }),
          taskRefItem('ref-initial', 'task-initial', ts(1)),
          taskRefItem('ref-http-1', 'task-http-1', ts(20)),
          taskRefItem('ref-http-2', 'task-http-2', ts(30)),
          makeTurn('t2', 2, {
            startedAt: ts(36),
            endedAt: ts(40),
            steps: [
              makeStep('t2.1', 't2', 1, [
                textFrame('f-note-2', receiptNoticeXml('agent-receipt-agent-1-2', 'Second manual reply'), 'user', {
                  origin: { kind: 'task', taskId: 'agent-receipt-agent-1-2' },
                }),
                textFrame('f-a2', 'Turn 2 done.'),
              ], { startedAt: ts(36) }),
            ],
          }),
        ],
        tasks: [
          ...baseTasks,
          subagentTask('task-http-2', 'agent-1', {
            state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
            description: 'Audit auth flow', startedAt: ts(30), endedAt: ts(35), resultSummary: 'Second manual reply',
          }),
          subagentTask('agent-receipt-agent-1-2', 'agent-1', {
            state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
            description: 'Continue implementer agent', startedAt: ts(30), endedAt: ts(36), resultSummary: 'Second manual reply',
          }),
        ],
      });
      const mixedTurnNodes = readSubagentEndings(projectMain(mixedTurnSnap).blocks, twoSameTurnTasks);
      expect(mixedTurnNodes.filter((node) => node.kind === 'subagent')).toMatchObject([
        { id: 'subagent-agent-1', taskId: 'task-initial', resultTaskId: 'task-http-1', summary: 'Manual reply' },
      ]);
      expect(mixedTurnNodes.filter((node) => node.kind === 'subagent-ended')).toMatchObject([
        { taskId: 'agent-receipt-agent-1-2', dispatchOnPage: true, dispatchCardId: 'subagent-agent-1' },
      ]);

      // 6. Earlier completed receipt does not suppress a later failed continuation when paged out.
      const pagedOutFailedSnap = emptySnapshot({
        items: [
          taskRefItem('ref-http-1', 'task-http-1', ts(20)),
          makeTurn('t2', 2, {
            startedAt: ts(26),
            endedAt: ts(30),
            steps: [
              makeStep('t2.1', 't2', 1, [
                textFrame('f-note-3', receiptNoticeXml('agent-receipt-agent-1-1', 'Manual reply'), 'user', {
                  origin: { kind: 'task', taskId: 'agent-receipt-agent-1-1' },
                }),
              ], { startedAt: ts(26) }),
            ],
          }),
          taskRefItem('ref-http-fail', 'task-http-fail', ts(40)),
        ],
        tasks: [
          ...baseTasks,
          subagentTask('task-http-fail', 'agent-1', {
            state: 'failed', detached: true, name: 'alice', subagentName: 'implementer',
            description: 'Failed follow-up', startedAt: ts(40), endedAt: ts(42), error: 'boom',
          }),
        ],
      });
      const pagedOutFailedNodes = readSubagentEndings(projectMain(pagedOutFailedSnap).blocks, receiptTasks);
      expect(pagedOutFailedNodes.filter((node) => node.kind === 'subagent')).toMatchObject([
        { taskId: 'task-http-fail', status: 'failed', error: 'boom' },
      ]);

      // 7. Receipt-only notification filling an empty card summary also sets resultTaskId to the receipt task.
      const receiptOnlySnap = emptySnapshot({
        items: [
          makeTurn('t1', 1, {
            prompt: 'dispatch alice',
            startedAt: ts(0),
            steps: [
              makeStep('t1.1', 't1', 1, [
                spawnTool('call-spawn-1', 'agent-1', ts(1), { profile: 'implementer', name: 'alice', prompt: 'Audit auth flow' }, 'f-spawn-1'),
                textFrame('f-note-only', receiptNoticeXml('agent-receipt-agent-1-1', 'Manual reply'), 'user', {
                  origin: { kind: 'task', taskId: 'agent-receipt-agent-1-1' },
                }),
              ], { startedAt: ts(1) }),
            ],
          }),
          taskRefItem('ref-initial', 'task-initial', ts(1)),
        ],
        tasks: [
          subagentTask('task-initial', 'agent-1', {
            state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
            parentToolCallId: 'call-spawn-1', description: 'Audit auth flow', startedAt: ts(1), endedAt: ts(10),
          }),
          subagentTask('agent-receipt-agent-1-1', 'agent-1', {
            state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
            description: 'Continue implementer agent', startedAt: ts(20), endedAt: ts(26), resultSummary: 'Manual reply',
          }),
        ],
      });
      const receiptOnlyNodes = readSubagentEndings(projectMain(receiptOnlySnap).blocks, receiptTasks);
      expect(receiptOnlyNodes.filter((node) => node.kind === 'subagent-ended')).toHaveLength(0);
      expect(receiptOnlyNodes.filter((node) => node.kind === 'subagent')).toMatchObject([
        { id: 'subagent-agent-1', taskId: 'task-initial', resultTaskId: 'agent-receipt-agent-1-1', summary: 'Manual reply' },
      ]);
    });

    it('keeps a still-running subagent card running when a concurrent queued follow-up prompt is cancelled', () => {
      const projected = projectMain(emptySnapshot({
        items: [
          delegateTurn('t1', 1, [spawnTool('call-spawn-1', 'agent-1', ts(1))], ts(0)),
          taskRefItem('ref-active', 'task-active', ts(1)),
          taskRefItem('ref-queued', 'task-queued', ts(10)),
        ],
        tasks: [
          subagentTask('task-active', 'agent-1', {
            state: 'running', detached: true, name: 'alice', subagentName: 'implementer',
            parentToolCallId: 'call-spawn-1', description: 'Active run', startedAt: ts(1),
          }),
          subagentTask('task-queued', 'agent-1', {
            state: 'killed', detached: true, subagentName: 'implementer',
            description: 'Queued follow-up', startedAt: ts(10), endedAt: ts(12), stateReason: 'terminated',
          }),
        ],
      }));
      const cards = projected.blocks.filter((block) => block.kind === 'subagent');
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({
        id: 'subagent-agent-1',
        taskId: 'task-active',
        status: 'running',
        endedAt: undefined,
        error: undefined,
      });

      // Even after the original task completes later at ts(20), the earlier cancelled queued follow-up (ts(10)..ts(12)) must not overwrite its outcome.
      const settledAfterCancel = projectMain(emptySnapshot({
        items: [
          delegateTurn('t1', 1, [spawnTool('call-spawn-1', 'agent-1', ts(1))], ts(0)),
          taskRefItem('ref-active', 'task-active', ts(1)),
          taskRefItem('ref-queued', 'task-queued', ts(10)),
        ],
        tasks: [
          subagentTask('task-active', 'agent-1', {
            state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
            parentToolCallId: 'call-spawn-1', description: 'Active run',
            startedAt: ts(1), endedAt: ts(20), resultSummary: 'Active run succeeded.',
          }),
          subagentTask('task-queued', 'agent-1', {
            state: 'killed', detached: true, subagentName: 'implementer',
            description: 'Queued follow-up', startedAt: ts(10), endedAt: ts(12), stateReason: 'terminated',
          }),
        ],
      }));
      const settledCards = settledAfterCancel.blocks.filter((block) => block.kind === 'subagent');
      expect(settledCards).toHaveLength(1);
      expect(settledCards[0]).toMatchObject({
        id: 'subagent-agent-1',
        taskId: 'task-active',
        status: 'completed',
        summary: 'Active run succeeded.',
        error: undefined,
      });
    });

    it('ignores rejected AgentRun(resume) calls and preserves legitimate unanchored resumes whose taskref precedes the turn', () => {
      // 1. Rejected resume in Turn 2 must NOT turn a later manual message in Turn 3 into a second dispatch card.
      const rejectedResume = projectMain(emptySnapshot({
        items: [
          delegateTurn('t1', 1, [spawnTool('call-spawn-1', 'agent-1', ts(1))], ts(0)),
          taskRefItem('ref-1', 'task-1', ts(1)),
          delegateTurn('t2', 2, [
            toolFrame('f-resume-rejected', 'call-resume-rejected', 'AgentRun', {
              state: 'error',
              error: 'agent is busy',
              input: { resume: 'agent-1', prompt: 'retry now' },
              startedAt: ts(15),
            }),
          ], ts(14)),
          delegateTurn('t3', 3, [], ts(30)),
          taskRefItem('ref-manual', 'task-manual', ts(31)),
        ],
        tasks: [
          subagentTask('task-1', 'agent-1', {
            state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
            parentToolCallId: 'call-spawn-1', description: 'Initial work', startedAt: ts(1), endedAt: ts(10), resultSummary: 'Done 1.',
          }),
          subagentTask('task-manual', 'agent-1', {
            state: 'completed', detached: true, subagentName: 'implementer',
            description: 'Manual follow-up', startedAt: ts(31), endedAt: ts(35), resultSummary: 'Manual done.',
          }),
        ],
      }));
      const rejectedCards = rejectedResume.blocks.filter((block) => block.kind === 'subagent');
      expect(rejectedCards).toHaveLength(1);
      expect(rejectedCards[0]).toMatchObject({
        id: 'subagent-agent-1',
        taskId: 'task-1',
        parentToolCallId: 'call-spawn-1',
        resultTaskId: 'task-manual',
        summary: 'Manual done.',
      });
      expect(rejectedResume.blocks.filter((block) => block.kind === 'subagent-event' && block.event === 'resumed')).toHaveLength(0);

      // 2. Legitimate unanchored resume whose taskref precedes Turn 2 still produces its resumed card.
      const beforeTurnResume = projectMain(emptySnapshot({
        items: [
          delegateTurn('t1', 1, [spawnTool('call-spawn-1', 'agent-1', ts(1))], ts(0)),
          taskRefItem('ref-1', 'task-1', ts(1)),
          taskRefItem('ref-resume', 'task-resume', ts(20)),
          delegateTurn('t2', 2, [
            resumeTool('call-resume-ok', { resume: 'agent-1', prompt: 'second pass' }, ts(20), {}, 'f-resume-ok'),
          ], ts(20)),
        ],
        tasks: [
          subagentTask('task-1', 'agent-1', {
            state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
            parentToolCallId: 'call-spawn-1', description: 'Initial work', startedAt: ts(1), endedAt: ts(10), resultSummary: 'Done 1.',
          }),
          subagentTask('task-resume', 'agent-1', {
            state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
            description: 'Second pass', startedAt: ts(20), endedAt: ts(28), resultSummary: 'Done 2.',
          }),
        ],
      }));
      const beforeTurnCards = beforeTurnResume.blocks.filter((block) => block.kind === 'subagent');
      expect(beforeTurnCards).toHaveLength(2);
      expect(beforeTurnCards[0]).toMatchObject({ id: 'subagent-agent-1', taskId: 'task-1', summary: 'Done 1.' });
      expect(beforeTurnCards[1]).toMatchObject({
        id: 'subagent-agent-1-task-resume',
        taskId: 'task-resume',
        resumed: true,
        parentToolCallId: 'call-resume-ok',
        parentTurnId: 't2',
        summary: 'Done 2.',
      });

      // 3. A manual reply that already ended BEFORE a later in-flight AgentRun(resume) call started must not be claimed by that resume call.
      const manualBeforeInFlightResume = projectMain(emptySnapshot({
        items: [
          delegateTurn('t1', 1, [
            spawnTool('call-spawn-1', 'agent-1', ts(1)),
            toolFrame('f-resume-live', 'call-resume-live', 'AgentRun', {
              state: 'running',
              input: { resume: 'agent-1', prompt: 'third pass' },
              startedAt: ts(30),
            }),
          ], ts(0)),
          taskRefItem('ref-1', 'task-1', ts(1)),
          taskRefItem('ref-manual', 'task-manual', ts(15)),
        ],
        tasks: [
          subagentTask('task-1', 'agent-1', {
            state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
            parentToolCallId: 'call-spawn-1', description: 'Initial work', startedAt: ts(1), endedAt: ts(10), resultSummary: 'Done 1.',
          }),
          subagentTask('task-manual', 'agent-1', {
            state: 'completed', detached: true, subagentName: 'implementer',
            description: 'Manual follow-up', startedAt: ts(15), endedAt: ts(20), resultSummary: 'Manual before resume.',
          }),
        ],
      }));
      const liveResumeCards = manualBeforeInFlightResume.blocks.filter((block) => block.kind === 'subagent');
      expect(liveResumeCards).toHaveLength(1);
      expect(liveResumeCards[0]).toMatchObject({
        id: 'subagent-agent-1',
        taskId: 'task-1',
        parentToolCallId: 'call-spawn-1',
        resultTaskId: 'task-manual',
        summary: 'Manual before resume.',
      });
    });

    it('merges AgentSend continuation wakeups in place without cloning a card, while explicit AgentRun resume still creates its resumed card', () => {
      const projected = projectMain(emptySnapshot({
        items: [
          delegateTurn('t1', 1, [spawnTool('call-spawn-1', 'agent-1', ts(1))], ts(0)),
          taskRefItem('ref-run-1', 'task-run-1', ts(1)),
          delegateTurn('t2', 2, [sendTool('call-send-1', 'alice', 'check edge case', ts(25))], ts(24), 'nudge alice', ts(25)),
          taskRefItem('ref-send-wake', 'task-send-wake', ts(26)),
          delegateTurn('t3', 3, [resumeTool('call-resume-1', { resume: 'alice', prompt: 'run final pass' }, ts(40))], ts(39), 'explicit resume', ts(40)),
          taskRefItem('ref-resume-1', 'task-resume-1', ts(40)),
        ],
        tasks: [
          subagentTask('task-run-1', 'agent-1', {
            state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
            parentToolCallId: 'call-spawn-1', description: 'Initial task',
            startedAt: ts(1), endedAt: ts(15), resultSummary: 'Pass 1 done.',
          }),
          subagentTask('task-send-wake', 'agent-1', {
            state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
            description: 'Continue alice agent',
            startedAt: ts(26), endedAt: ts(32), resultSummary: 'Edge case verified.',
          }),
          subagentTask('task-resume-1', 'agent-1', {
            state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
            parentToolCallId: 'call-resume-1', description: 'run final pass',
            startedAt: ts(40), endedAt: ts(50), resultSummary: 'Final pass done.',
          }),
        ],
      }));
      const cards = projected.blocks.filter((block) => block.kind === 'subagent');
      expect(cards).toHaveLength(2);
      expect(cards[0]).toMatchObject({
        id: 'subagent-agent-1',
        taskId: 'task-run-1',
        name: 'alice',
        description: 'Initial task',
        summary: 'Edge case verified.',
      });
      expect(cards[1]).toMatchObject({
        id: 'subagent-agent-1-task-resume-1',
        taskId: 'task-resume-1',
        resumed: true,
        parentToolCallId: 'call-resume-1',
        summary: 'Final pass done.',
      });
    });

    it('ignores synthetic agent-phase checkpoint tasks when projecting a still-running subagent card', () => {
      const projected = projectMain(emptySnapshot({
        items: [
          delegateTurn('t1', 1, [spawnTool('call-spawn-1', 'agent-1', ts(1))], ts(0)),
          taskRefItem('ref-run-1', 'task-run-1', ts(1)),
        ],
        tasks: [
          subagentTask('task-run-1', 'agent-1', {
            state: 'running', detached: true, name: 'alice', subagentName: 'implementer',
            parentToolCallId: 'call-spawn-1', description: 'Long investigation',
            startedAt: ts(1),
          }),
          subagentTask('agent-phase-step1-00000001', 'agent-1', {
            state: 'completed', detached: true, name: 'alice', subagentName: 'implementer',
            description: 'Long investigation — phase completed; child already continued after AgentSend',
            startedAt: ts(1), endedAt: ts(10), resultSummary: 'Phase 1 summary.',
          }),
        ],
      }));
      const cards = projected.blocks.filter((block) => block.kind === 'subagent');
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({
        id: 'subagent-agent-1',
        status: 'running',
        description: 'Long investigation',
      });
    });
  });

  it('does not invent page-global cards from snapshot.subagents alone', () => {
    const previous = {
      ...createViewState('session_test'),
      snapshotSubagents: [
        compactSnapshotSubagent({
          id: 'agent-outside-page',
          agent_id: 'agent-outside-page',
          model: 'provider/kimi-for-coding',
          tool_call_count: 4,
        }),
      ],
    };
    const projected = projectAgentTranscriptView(
      previous,
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'turn',
            turnId: 't2',
            ordinal: 2,
            state: 'completed',
            origin: { kind: 'user' },
            prompt: 'visible page',
            startedAt: FIXED_AT_2,
            steps: [],
          },
        ],
      }),
    );
    expect(projected.blocks.some((block) => block.id === 'subagent-agent-outside-page')).toBe(false);
  });

  it('places a late shell taskref by its reading-flow timestamp', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'turn',
            turnId: 't1',
            ordinal: 1,
            state: 'completed',
            origin: { kind: 'user' },
            prompt: 'first',
            startedAt: '2026-01-01T00:00:00.000Z',
            steps: [],
          },
          {
            kind: 'turn',
            turnId: 't2',
            ordinal: 2,
            state: 'completed',
            origin: { kind: 'user' },
            prompt: 'second',
            startedAt: '2026-01-01T00:00:10.000Z',
            steps: [],
          },
          {
            kind: 'taskref',
            refId: 'ref-shell-late',
            taskId: 'task-shell-late',
            at: '2026-01-01T00:00:05.000Z',
          },
        ],
        tasks: [
          {
            taskId: 'task-shell-late',
            kind: 'shell',
            state: 'completed',
            detached: true,
            description: '$ sleep 2',
            outputTail: 'done',
          },
        ],
      }),
    );
    const shellIndex = projected.blocks.findIndex((block) => block.id === 'shell-task-shell-late');
    const secondTurnIndex = projected.blocks.findIndex(
      (block) => block.kind === 'user' && block.turnId === 't2',
    );
    expect(shellIndex).toBeGreaterThanOrEqual(0);
    expect(shellIndex).toBeLessThan(secondTurnIndex);
  });

  it('does not turn a task description into a missing shell command', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [{ kind: 'taskref', refId: 'ref-shell-missing-command', taskId: 'task-shell-missing-command', at: FIXED_AT }],
        tasks: [
          {
            taskId: 'task-shell-missing-command',
            kind: 'shell',
            state: 'completed',
            detached: true,
            description: '$ description is not a command fact',
            outputTail: '',
          },
        ],
      }),
    );
    const shell = projected.blocks.find((block) => block.kind === 'shell');
    expect(shell).toMatchObject({ output: '', done: true });
    expect(shell?.command).toBeUndefined();
  });

  it('merges a task-backed shell into its command frame and anchors interactions by command id', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'turn',
            turnId: 't1',
            ordinal: 1,
            state: 'completed',
            origin: { kind: 'user' },
            prompt: 'run it',
            startedAt: FIXED_AT,
            steps: [
              {
                kind: 'step',
                stepId: 't1.1',
                turnId: 't1',
                ordinal: 1,
                state: 'completed',
                startedAt: FIXED_AT_1,
                frames: [
                  {
                    kind: 'tool',
                    frameId: 'frame-shell-command',
                    toolCallId: 'command-1',
                    taskId: 'task-shell-command',
                    name: 'Bash',
                    state: 'done',
                    input: { command: 'pwd' },
                    output: 'stale frame output',
                  },
                ],
              },
            ],
          },
          {
            kind: 'taskref',
            refId: 'ref-shell-command',
            taskId: 'task-shell-command',
            at: FIXED_AT_1,
          },
        ],
        tasks: [
          {
            taskId: 'task-shell-command',
            kind: 'shell',
            state: 'completed',
            detached: false,
            outputTail: 'canonical task output',
            startedAt: FIXED_AT_1,
          },
        ],
        interactions: [
          {
            interactionId: 'approval-shell-command',
            interactionKind: 'approval',
            toolCallId: 'command-1',
            state: 'pending',
            request: {
              toolCallId: 'command-1',
              toolName: 'Bash',
              action: 'Run pwd',
              createdAt: FIXED_AT_1,
            },
          },
        ],
      }),
    );
    const shells = projected.blocks.filter((block) => block.kind === 'shell');
    expect(shells).toEqual([
      expect.objectContaining({
        id: 'shell-command-1',
        commandId: 'command-1',
        command: 'pwd',
        output: 'canonical task output',
      }),
    ]);
    const shellIndex = projected.blocks.findIndex((block) => block.id === 'shell-command-1');
    expect(projected.blocks[shellIndex + 1]?.id).toBe('approval-approval-shell-command');
  });

  it('falls back from an empty interaction tool id to its command anchor', () => {
    const source = capabilityMatrixSnapshot();
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', {
      ...source,
      interactions: [
        {
          interactionId: 'approval-empty-tool-id',
          interactionKind: 'approval',
          toolCallId: '',
          anchor: { kind: 'tool_call', toolCallId: 'bash-1' },
          state: 'pending',
          request: {
            toolName: 'Bash',
            action: 'Run ls',
            createdAt: FIXED_AT_1,
          },
        },
      ],
    });
    const shellIndex = projected.blocks.findIndex(
      (block) => block.kind === 'shell' && block.commandId === 'bash-1',
    );
    expect(projected.blocks[shellIndex + 1]?.id).toBe('approval-approval-empty-tool-id');
  });

  it('derives busy state from canonical running structures when phase metadata is missing', () => {
    const source = userTurnSnapshot({ streaming: true });
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', {
      ...source,
      meta: {},
    });
    expect(projected.busy).toBe(true);
    expect(projected.blocks.find((block) => block.kind === 'assistant')).toMatchObject({
      streaming: true,
    });
  });

  it('removes the queued user block when the prompt is aborted before start', () => {
    const previous = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      userTurnSnapshot({ streaming: true }),
    );
    const queued = applyOpsToSnapshot(userTurnSnapshot({ streaming: true }), [
      {
        op: 'prompt.upsert',
        prompt: {
          promptId: 'p-queued',
          status: 'queued',
          userMessageId: 'um-queued',
          content: [{ type: 'text', text: 'B: cancel me.' }],
          createdAt: '2026-01-01T00:00:03.000Z',
        },
      },
    ]);
    const withQueued = projectAgentTranscriptView(previous, 'main', queued);
    expect(
      withQueued.blocks.some((block) => block.kind === 'user' && block.promptStatus === 'queued' && block.promptId === 'p-queued'),
    ).toBe(true);
    const aborted = applyOpsToSnapshot(queued, [
      {
        op: 'prompt.upsert',
        prompt: {
          promptId: 'p-queued',
          status: 'aborted',
          userMessageId: 'um-queued',
          createdAt: '2026-01-01T00:00:03.000Z',
          abortedBeforeStart: true,
        },
      },
    ]);
    const projected = projectAgentTranscriptView(withQueued, 'main', aborted);
    expect(projected.queuedPromptIds).toEqual([]);
    expect(
      projected.blocks.some((block) => block.kind === 'user' && block.promptId === 'p-queued'),
    ).toBe(false);
    expect(projected.blocks.some((block) => block.id === 'notice-aborted-p-queued')).toBe(false);

    const replayed = projectAgentTranscriptView(createViewState('session_test'), 'main', aborted);
    expect(replayed.blocks.some((block) => block.kind === 'user' && block.promptId === 'p-queued')).toBe(false);
    expect(replayed.blocks.some((block) => block.id === 'notice-aborted-p-queued')).toBe(false);
  });

  it.each(['running', 'completed'] as const)('does not erase a %s turn when an unstarted request for its logical message is cancelled', (state) => {
    const snapshot = emptySnapshot({ items: [{ kind: 'turn', turnId: 't-original', ordinal: 0, state,
      origin: { kind: 'user' }, promptId: 'accepted-request', message: { messageId: 'logical-user', role: 'user', revision: 0, provenance: { source: 'engine' } },
      prompt: 'Already delivered message', startedAt: FIXED_AT, steps: [] }],
      prompts: [{ promptId: 'cancelled-retry', userMessageId: 'logical-user', status: 'aborted', abortedBeforeStart: true,
        content: [{ type: 'text', text: 'Never delivered replacement' }], createdAt: FIXED_AT_1, finishedAt: FIXED_AT_2 }] });
    for (const previous of [createViewState('session_test'), projectAgentTranscriptView(createViewState('session_test'), 'main', { ...snapshot, prompts: [] })]) {
      const projected = projectAgentTranscriptView(previous, 'main', snapshot);
      const users = projected.blocks.filter(block => block.kind === 'user');
      expect(users).toEqual([expect.objectContaining({ turnId: 't-original', userMessageId: 'logical-user', text: 'Already delivered message' })]);
      expect(users[0]?.promptOutcome).toBeUndefined();
      expect(projected.blocks.some(block => block.kind === 'notice')).toBe(false);
      expect(projected.queuedPromptIds).toEqual([]);
    }
  });

  it('does not remove a newer queued resend with the same logical identity', () => {
    const snapshot = emptySnapshot({ prompts: [
      { promptId: 'new-request', userMessageId: 'logical-user', status: 'queued', content: [{ type: 'text', text: 'New draft' }], createdAt: FIXED_AT_2 },
      { promptId: 'cancelled-request', userMessageId: 'logical-user', status: 'aborted', abortedBeforeStart: true,
        content: [{ type: 'text', text: 'Cancelled draft' }], createdAt: FIXED_AT, finishedAt: FIXED_AT_1 },
    ] });
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    expect(projected.blocks.filter(block => block.kind === 'user')).toEqual([expect.objectContaining({ promptId: 'new-request', text: 'New draft', promptStatus: 'queued' })]);
    expect(projected.queuedPromptIds).toEqual(['new-request']);
    expect(projected.blocks.some(block => block.kind === 'notice')).toBe(false);
  });

  it('keeps the settled user bubble and marks it when the matching prompt fails', () => {
    const previous = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      userTurnSnapshot({ streaming: true }),
    );
    const queued = applyOpsToSnapshot(userTurnSnapshot({ streaming: true }), [
      {
        op: 'prompt.upsert',
        prompt: {
          promptId: 'p-queued',
          status: 'queued',
          userMessageId: 'um-queued',
          content: [{ type: 'text', text: 'B: fail me.' }],
          createdAt: '2026-01-01T00:00:03.000Z',
        },
      },
    ]);
    const withQueued = projectAgentTranscriptView(previous, 'main', queued);
    expect(
      withQueued.blocks.some((block) => block.kind === 'user' && block.promptStatus === 'queued' && block.promptId === 'p-queued'),
    ).toBe(true);
    const failed = applyOpsToSnapshot(queued, [
      {
        op: 'prompt.upsert',
        prompt: {
          promptId: 'p-queued',
          status: 'failed',
          userMessageId: 'um-queued',
          createdAt: '2026-01-01T00:00:03.000Z',
        },
      },
    ]);
    const projected = projectAgentTranscriptView(withQueued, 'main', failed);
    expect(
      projected.blocks.some((block) => block.kind === 'user' && block.promptId === 'p-queued' && block.promptStatus === 'queued'),
    ).toBe(false);
    expect(projected.blocks.some((block) => block.kind === 'notice')).toBe(false);
    expect(
      projected.blocks.find((block) => block.kind === 'user' && block.promptId === 'p-queued'),
    ).toMatchObject({ promptOutcome: { status: 'failed', delivered: false } });
    expect(
      projected.blocks.some((block) => block.kind === 'user' && block.promptId === 'p-queued' && block.text === 'B: fail me.'),
    ).toBe(true);
  });

  it('hangs a terminal prompt outcome on its materialized turn bubble', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'turn',
            turnId: 't9',
            ordinal: 9,
            state: 'failed',
            origin: {
              kind: 'user',
              payload: { promptId: 'p-failed', userMessageId: 'um-failed' },
            },
            prompt: 'fail this turn',
            startedAt: FIXED_AT,
            endedAt: FIXED_AT_1,
            steps: [],
          },
        ],
        prompts: [
          {
            promptId: 'p-failed',
            status: 'failed',
            userMessageId: 'um-failed',
            createdAt: FIXED_AT,
            finishedAt: FIXED_AT_1,
          },
        ],
      }),
    );
    expect(projected.blocks.some((block) => block.kind === 'notice')).toBe(false);
    expect(projected.blocks.find((block) => block.kind === 'user' && block.turnId === 't9')).toMatchObject({
      promptId: 'p-failed',
      promptOutcome: { status: 'failed', at: FIXED_AT_1, delivered: true },
    });
  });

  it('does not speak a failed turn’s partial text as the message-view reply', () => {
    // The provider filtered a turn that had already written ordinary text. The
    // turn's own bubble carries the failure; the text stays process-only, and
    // the message view must not present it as the reply the reader received.
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({
      items: [{
        kind: 'turn',
        turnId: 't9',
        ordinal: 9,
        state: 'failed',
        error: 'provider filtered the response',
        origin: { kind: 'user', payload: { promptId: 'p-failed', userMessageId: 'um-failed' } },
        prompt: 'check the build',
        startedAt: FIXED_AT,
        endedAt: FIXED_AT_1,
        steps: [{
          kind: 'step', stepId: 't9.1', turnId: 't9', ordinal: 1, state: 'failed',
          startedAt: FIXED_AT, endedAt: FIXED_AT_1,
          frames: [{ kind: 'text', frameId: 'f9', role: 'assistant', text: 'The build looked green, but' }],
        }],
      }],
      prompts: [{ promptId: 'p-failed', status: 'failed', userMessageId: 'um-failed', createdAt: FIXED_AT, finishedAt: FIXED_AT_1 }],
    }));
    const user = projected.blocks.find((block) => block.kind === 'user');
    expect(user).toMatchObject({ promptOutcome: { status: 'failed', delivered: true, error: 'provider filtered the response' } });
    const assistant = projected.blocks.find((block) => block.kind === 'assistant');
    expect(assistant).toMatchObject({ text: 'The build looked green, but', streaming: false });

    const view = projectMessageView(projected.blocks, { completedTurnIds: ['t9'], failedTurnIds: projected.failedTurnIds });
    expect(view.some((node) => node.kind === 'message')).toBe(false);
    const summary = view.find((node) => node.kind === 'activity-summary');
    expect(summary?.kind === 'activity-summary' && summary.members.some((member) => member.kind === 'assistant')).toBe(true);
    // The bubble already carries the failure, so the view adds no second line.
    expect(view.some((node) => node.kind === 'notice')).toBe(false);

    // The same blocks without the failure do speak it, so the exclusion rests
    // on the turn's own outcome rather than on the text.
    const completed = projected.blocks.map((block) => (block.kind === 'user' ? { ...block, promptOutcome: undefined } : block));
    const spoken = projectMessageView(completed, { completedTurnIds: ['t9'] });
    expect(spoken.some((node) => node.kind === 'message' && node.origin === 'ordinary_final')).toBe(true);
  });

  it('keeps an older failed turn out of the message view while a later turn speaks', () => {
    const turn = (n: number, state: 'failed' | 'completed', text: string): TranscriptTurn => ({
      kind: 'turn',
      turnId: `t${n}`,
      ordinal: n,
      state,
      error: state === 'failed' ? 'provider filtered the response' : undefined,
      origin: { kind: 'user', payload: { promptId: `p${n}`, userMessageId: `p${n}` } },
      prompt: `message ${n}`,
      startedAt: FIXED_AT,
      endedAt: FIXED_AT_1,
      steps: [{
        kind: 'step', stepId: `t${n}.1`, turnId: `t${n}`, ordinal: 1, state,
        startedAt: FIXED_AT, endedAt: FIXED_AT_1,
        frames: [{ kind: 'text', frameId: `f${n}`, role: 'assistant', text }],
      }],
    });
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({
      items: [turn(7, 'failed', 'The first attempt got cut off'), turn(8, 'completed', 'Here is the answer')],
      prompts: [
        { promptId: 'p7', status: 'failed', userMessageId: 'p7', createdAt: FIXED_AT, finishedAt: FIXED_AT_1 },
        { promptId: 'p8', status: 'completed', userMessageId: 'p8', createdAt: FIXED_AT, finishedAt: FIXED_AT_1 },
      ],
    }));
    expect(projected.failedTurnIds).toEqual(['t7']);
    const view = projectMessageView(projected.blocks, {
      completedTurnIds: ['t7', 't8'], failedTurnIds: projected.failedTurnIds,
    });
    expect(view.flatMap((node) => (node.kind === 'message' ? [node.text] : []))).toEqual(['Here is the answer']);
    // Both bubbles carry their own outcome, so the view repeats neither.
    expect(view.some((node) => node.kind === 'notice')).toBe(false);

    // The same page with no prompt records: the bubbles cannot say what
    // happened, and the older failed turn must still be readable as failed —
    // one line, its own turn, with the later turn's answer untouched.
    const windowless = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({
      items: [turn(7, 'failed', 'The first attempt got cut off'), turn(8, 'completed', 'Here is the answer')],
    }));
    expect(windowless.failedTurnIds).toEqual(['t7']);
    const quiet = projectMessageView(windowless.blocks, {
      completedTurnIds: ['t7', 't8'], failedTurnIds: windowless.failedTurnIds,
    });
    expect(quiet.flatMap((node) => (node.kind === 'message' ? [node.text] : []))).toEqual(['Here is the answer']);
    const lines = quiet.flatMap((node) => (node.kind === 'notice' ? [node] : []));
    expect(lines.map((node) => ({ id: node.id, turnId: node.turnId, tone: node.tone, key: node.i18n?.key })))
      .toEqual([{ id: 'message-turn-failed-t7', turnId: 't7', tone: 'danger', key: 'notice.turnFailedDetail' }]);
    // The cut-off text is still readable where it belongs: the process.
    expect(windowless.blocks.some((block) => block.kind === 'assistant' && block.text === 'The first attempt got cut off')).toBe(true);
  });

  it('excludes a failed turn whose prompt sits outside the loaded window', () => {
    // No prompt record, so the bubble carries no outcome: only the turn’s own
    // loaded state says the text is not a reply.
    const failed: TranscriptTurn = {
      kind: 'turn', turnId: 't4', ordinal: 4, state: 'failed', error: 'provider filtered the response',
      origin: { kind: 'user', payload: { promptId: 'p4', userMessageId: 'p4' } },
      prompt: 'message 4', startedAt: FIXED_AT, endedAt: FIXED_AT_1,
      steps: [{
        kind: 'step', stepId: 't4.1', turnId: 't4', ordinal: 1, state: 'failed',
        startedAt: FIXED_AT, endedAt: FIXED_AT_1,
        frames: [{ kind: 'text', frameId: 'f4', role: 'assistant', text: 'Cut off mid-sentence' }],
      }],
    };
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({ items: [failed] }));
    const user = projected.blocks.find((block) => block.kind === 'user');
    expect(user?.kind === 'user' ? user.promptOutcome : 'missing').toBeUndefined();
    expect(projected.failedTurnIds).toEqual(['t4']);
    const view = projectMessageView(projected.blocks, { completedTurnIds: ['t4'], failedTurnIds: projected.failedTurnIds });
    expect(view.some((node) => node.kind === 'message')).toBe(false);
    // Nothing else on the page says the turn failed, so the message view does.
    expect(view.flatMap((node) => (node.kind === 'notice' ? [node.turnId] : []))).toEqual(['t4']);
    // The text itself is still on the page for the process reading.
    expect(projected.blocks.some((block) => block.kind === 'assistant' && block.text === 'Cut off mid-sentence')).toBe(true);
  });

  // Shapes from a real long session: the reset window carries the last turns
  // only, while `prompts` carries every prompt the agent ever ran.
  function windowedFailureSnapshot(extraPrompts: readonly Record<string, unknown>[] = []) {
    const turn = (n: number, state: 'completed' | 'failed', error?: string) => ({
      kind: 'turn' as const,
      turnId: `t${n}`,
      ordinal: n,
      state,
      origin: { kind: 'user' as const, payload: { promptId: `p${n}`, userMessageId: `p${n}` } },
      prompt: `message ${n}`,
      startedAt: `2026-01-02T00:${String(n).padStart(2, '0')}:00.000Z`,
      endedAt: `2026-01-02T00:${String(n).padStart(2, '0')}:30.000Z`,
      error,
      steps: [],
    });
    const prompt = (id: string, status: string, createdAt: string, finishedAt: string, text = `text ${id}`) => ({
      promptId: id,
      userMessageId: id,
      status,
      createdAt,
      finishedAt,
      content: [{ type: 'text', text }],
    });
    return emptySnapshot({
      items: [turn(40, 'completed'), turn(41, 'failed', 'Connection error.'), turn(42, 'completed')],
      hasMoreOlder: true,
      prompts: [
        prompt('p17', 'failed', '2026-01-01T01:00:00.000Z', '2026-01-01T01:04:00.000Z'),
        prompt('p18', 'aborted', '2026-01-01T02:00:00.000Z', '2026-01-01T02:01:00.000Z'),
        prompt('p19', 'failed', '2026-01-01T03:00:00.000Z', '2026-01-01T03:02:00.000Z'),
        prompt('p40', 'completed', '2026-01-02T00:40:00.000Z', '2026-01-02T00:40:30.000Z'),
        prompt('p41', 'failed', '2026-01-02T00:41:00.000Z', '2026-01-02T00:41:30.000Z'),
        prompt('p42', 'completed', '2026-01-02T00:42:00.000Z', '2026-01-02T00:42:30.000Z'),
        ...extraPrompts,
      ] as never,
    });
  }

  it('keeps image captions and system reminders out of earlier failed prompt previews', () => {
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', windowedFailureSnapshot([{
      promptId: 'p-old-image', userMessageId: 'um-old-image', status: 'failed',
      createdAt: '2026-01-01T04:00:00.000Z', finishedAt: '2026-01-01T04:01:00.000Z',
      content: [{ type: 'text', text: '<system>Image compressed to fit model limits: original 4500x2800 -> sent 2000x1244.</system>\nReview this.\n<system-reminder>Daemon note.</system-reminder>' }],
    }]));
    const earlier = projected.blocks.find((block) => block.id === EARLIER_PROMPT_OUTCOMES_ID);
    expect(earlier?.kind === 'notice' && earlier.earlierPromptOutcomes?.find((outcome) => outcome.promptId === 'p-old-image')?.text)
      .toBe('<system>Image compressed to fit model limits: original 4500x2800 -> sent 2000x1244.</system>\nReview this.\n<system-reminder>Daemon note.</system-reminder>');
  });

  it('merges prompts settled outside the loaded window into one neutral row', () => {
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', windowedFailureSnapshot());
    const notices = projected.blocks.filter((block) => block.kind === 'notice');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      id: EARLIER_PROMPT_OUTCOMES_ID,
      tone: 'neutral',
      i18n: { key: 'notice.earlierPromptOutcomes', params: { count: 3 } },
    });
    expect(notices[0]!.kind === 'notice' && notices[0]!.earlierPromptOutcomes?.map((outcome) => `${outcome.promptId}:${outcome.status}`))
      .toEqual(['p17:failed', 'p18:aborted', 'p19:failed']);
    expect(projected.blocks[0]?.id).toBe(EARLIER_PROMPT_OUTCOMES_ID);
    expect(projected.blocks.some((block) => block.id.startsWith('notice-failed-') || block.id.startsWith('notice-aborted-'))).toBe(false);
  });

  it('marks the in-window failure on its bubble with the turn error', () => {
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', windowedFailureSnapshot());
    const users = projected.blocks.filter((block) => block.kind === 'user');
    expect(users.map((block) => block.kind === 'user' && block.promptOutcome?.status)).toEqual([undefined, 'failed', undefined]);
    expect(users[1]).toMatchObject({
      turnId: 't41',
      promptOutcome: { status: 'failed', error: 'Connection error.', delivered: true },
    });
  });

  it('counts a message that failed more than once as one outcome', () => {
    const repeat = [
      { promptId: 'p19-retry', userMessageId: 'p19', status: 'failed', createdAt: '2026-01-01T03:05:00.000Z', finishedAt: '2026-01-01T03:06:00.000Z', content: [{ type: 'text', text: 'text p19' }] },
      { promptId: 'p41-retry', userMessageId: 'p41', status: 'failed', createdAt: '2026-01-02T00:41:40.000Z', finishedAt: '2026-01-02T00:41:50.000Z' },
    ];
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', windowedFailureSnapshot(repeat));
    const earlier = projected.blocks.find((block) => block.id === EARLIER_PROMPT_OUTCOMES_ID);
    expect(earlier?.kind === 'notice' && earlier.earlierPromptOutcomes?.map((outcome) => outcome.promptId))
      .toEqual(['p17', 'p18', 'p19-retry']);
    expect(earlier).toMatchObject({ i18n: { params: { count: 3 } } });
    const marked = projected.blocks.filter((block) => block.kind === 'user' && block.promptOutcome !== undefined);
    expect(marked).toHaveLength(1);
  });

  it('clears an earlier failure once the same message completes', () => {
    const recovered = [
      { promptId: 'p17-regen', userMessageId: 'p17', status: 'completed', createdAt: '2026-01-01T01:10:00.000Z', finishedAt: '2026-01-01T01:12:00.000Z' },
    ];
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', windowedFailureSnapshot(recovered));
    const earlier = projected.blocks.find((block) => block.id === EARLIER_PROMPT_OUTCOMES_ID);
    expect(earlier?.kind === 'notice' && earlier.earlierPromptOutcomes?.map((outcome) => outcome.promptId))
      .toEqual(['p18', 'p19']);
  });

  it('drops the earlier row when every settled prompt is on the page', () => {
    const snapshot = windowedFailureSnapshot();
    const inWindow = { ...snapshot, prompts: snapshot.prompts.filter((prompt) => !['p17', 'p18', 'p19'].includes(prompt.promptId)) };
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', inWindow);
    expect(projected.blocks.some((block) => block.kind === 'notice')).toBe(false);
  });

  it('keeps an in-window blocked prompt at its historical position instead of sinking to the bottom, and folds out-of-window blocked prompts into earlier outcomes', () => {
    const snapshot = emptySnapshot({
      items: [
        {
          kind: 'turn',
          turnId: 't1',
          ordinal: 1,
          state: 'completed',
          origin: { kind: 'user', payload: { promptId: 'p1', userMessageId: 'p1' } },
          prompt: 'first turn',
          startedAt: '2026-01-02T00:01:00.000Z',
          endedAt: '2026-01-02T00:01:30.000Z',
          steps: [],
        },
        {
          kind: 'marker',
          markerId: 'wire:v2:delivery:d-blocked-1',
          marker: 'message.delivery',
          at: '2026-01-02T00:02:00.000Z',
          payload: {
            deliveryId: 'd-blocked-1',
            messageId: 'm-blocked-1',
            origin: { kind: 'user' },
            text: 'blocked an hour ago',
          },
        },
        {
          kind: 'turn',
          turnId: 't2',
          ordinal: 2,
          state: 'completed',
          origin: { kind: 'user', payload: { promptId: 'p2', userMessageId: 'p2' } },
          prompt: 'latest turn',
          startedAt: '2026-01-02T01:00:00.000Z',
          endedAt: '2026-01-02T01:00:30.000Z',
          steps: [],
        },
      ],
      hasMoreOlder: true,
      prompts: [
        {
          promptId: 'p-old-blocked',
          userMessageId: 'm-old-blocked',
          status: 'blocked',
          createdAt: '2026-01-01T00:10:00.000Z',
          finishedAt: '2026-01-01T00:10:05.000Z',
          error: 'Blocked by UserPromptSubmit hook (timed out)',
          content: [{ type: 'text', text: 'older blocked message' }],
        },
        {
          promptId: 'p-blocked-1',
          userMessageId: 'm-blocked-1',
          status: 'blocked',
          createdAt: '2026-01-02T00:02:00.000Z',
          finishedAt: '2026-01-02T00:02:05.000Z',
          error: 'Blocked by UserPromptSubmit hook (timed out)',
          content: [{ type: 'text', text: 'blocked an hour ago' }],
        },
        {
          promptId: 'p2',
          userMessageId: 'p2',
          status: 'completed',
          createdAt: '2026-01-02T01:00:00.000Z',
          finishedAt: '2026-01-02T01:00:30.000Z',
          content: [{ type: 'text', text: 'latest turn' }],
        },
      ],
    });
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    const earlier = projected.blocks.find((block) => block.id === EARLIER_PROMPT_OUTCOMES_ID);
    expect(earlier).toMatchObject({
      kind: 'notice',
      earlierPromptOutcomes: [
        { promptId: 'p-old-blocked', userMessageId: 'm-old-blocked', status: 'blocked', text: 'older blocked message' },
      ],
    });
    const users = projected.blocks.filter((block): block is UserBlock => block.kind === 'user');
    expect(users.map((block) => block.text)).toEqual(['first turn', 'blocked an hour ago', 'latest turn']);
    expect(users[1]).toMatchObject({
      text: 'blocked an hour ago',
      promptStatus: undefined,
      promptOutcome: {
        status: 'blocked',
        delivered: false,
        error: 'Blocked by UserPromptSubmit hook (timed out)',
      },
    });
  });

  it('merges bounded prompt contentSource onto a matched delivery marker UserBlock so continuation hydrates the full long blocked prompt', () => {
    const longText = 'BLOCKED-LONG-MESSAGE-'.repeat(200);
    const markerId = 'wire:v2:delivery:d-long';
    const markerRef: ContentRef = {
      source: { kind: 'marker', id: markerId },
      path: ['payload', 'text'],
      kind: 'text',
      offset: 1024,
      total: longText.length,
      revision: 'marker-v1',
    };
    const promptRef: ContentRef = {
      source: { kind: 'prompt', id: 'p-long' },
      path: ['content', 0, 'text'],
      kind: 'text',
      offset: 2048,
      total: longText.length,
      revision: 'prompt-v1',
    };
    const bounded = emptySnapshot({
      items: [
        {
          kind: 'marker',
          markerId,
          marker: 'message.delivery',
          at: '2026-01-02T00:02:00.000Z',
          payload: {
            deliveryId: 'd-long',
            messageId: 'm-long',
            origin: { kind: 'user' },
            text: longText.slice(0, markerRef.offset),
          },
          contentRefs: [markerRef],
        },
      ],
      prompts: [
        {
          promptId: 'p-long',
          userMessageId: 'm-long',
          status: 'blocked',
          createdAt: '2026-01-02T00:02:00.000Z',
          finishedAt: '2026-01-02T00:02:05.000Z',
          error: 'Blocked by UserPromptSubmit hook (timed out)',
          content: [{ type: 'text', text: longText.slice(0, promptRef.offset) }],
          contentRefs: [promptRef],
        },
      ],
    });
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', bounded, { cold: true });
    const userBefore = projected.blocks.find((block): block is UserBlock => block.kind === 'user');
    expect(userBefore).toMatchObject({
      userMessageId: 'm-long',
      text: longText.slice(0, promptRef.offset),
      contentSource: { kind: 'prompt', id: 'p-long' },
      contentPending: true,
      promptOutcome: {
        status: 'blocked',
        delivered: false,
        inHistory: true,
        error: 'Blocked by UserPromptSubmit hook (timed out)',
      },
    });
    expect(userBefore!.text.length).toBe(promptRef.offset);
    const hydratedSnapshot = patchTranscriptContent(bounded, {
      ref: promptRef,
      value: longText.slice(promptRef.offset),
      contentRefs: [],
    });
    const hydrated = projectAgentTranscriptView(projected, 'main', hydratedSnapshot);
    const userAfter = hydrated.blocks.find((block): block is UserBlock => block.kind === 'user');
    expect(userAfter).toMatchObject({
      userMessageId: 'm-long',
      text: longText,
      contentSource: { kind: 'prompt', id: 'p-long' },
      contentPending: false,
      promptOutcome: {
        status: 'blocked',
        delivered: false,
        inHistory: true,
        error: 'Blocked by UserPromptSubmit hook (timed out)',
      },
    });
  });

  it('never appends a stale out-of-window running prompt below newer completed turns', () => {
    const snapshot = emptySnapshot({
      items: [
        {
          kind: 'turn',
          turnId: 't14',
          ordinal: 14,
          state: 'completed',
          promptId: 'p14',
          origin: { kind: 'user', payload: { promptId: 'p14', userMessageId: 'p14' } },
          prompt: 'recent turn',
          startedAt: '2026-01-02T00:00:00.000Z',
          endedAt: '2026-01-02T00:01:00.000Z',
          steps: [
            {
              kind: 'step',
              stepId: 's14',
              turnId: 't14',
              ordinal: 1,
              state: 'completed',
              frames: [{ kind: 'text', role: 'assistant', frameId: 'f14', text: 'latest assistant reply' }],
            },
          ],
        },
      ],
      hasMoreOlder: true,
      prompts: [
        {
          promptId: 'p13-orphan-running',
          userMessageId: 'p13-orphan-running',
          status: 'running',
          createdAt: '2026-01-01T00:00:00.000Z',
          content: [{ type: 'text', text: 'day-old interrupted user prompt' }],
        },
        {
          promptId: 'p14',
          userMessageId: 'p14',
          status: 'completed',
          createdAt: '2026-01-02T00:00:00.000Z',
          finishedAt: '2026-01-02T00:01:00.000Z',
          content: [{ type: 'text', text: 'recent turn' }],
        },
      ],
    });
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    expect(projected.blocks.at(-1)).toMatchObject({ kind: 'assistant', text: 'latest assistant reply' });
    expect(projected.blocks.filter((block): block is UserBlock => block.kind === 'user').map((block) => block.text)).toEqual(['recent turn']);
    const earlier = projected.blocks.find((block) => block.id === EARLIER_PROMPT_OUTCOMES_ID);
    expect(earlier).toMatchObject({
      kind: 'notice',
      earlierPromptOutcomes: [
        { promptId: 'p13-orphan-running', status: 'aborted', text: 'day-old interrupted user prompt' },
      ],
    });
  });

  it('normalizes an in-window crashed turn prompt out of running without affecting a regenerating prompt for the same message', () => {
    const crashedSnapshot = emptySnapshot({
      items: [
        {
          kind: 'turn',
          turnId: 't4',
          ordinal: 4,
          state: 'cancelled',
          cancellation: 'recovery',
          promptId: 'p4-crashed',
          origin: { kind: 'user', payload: { promptId: 'p4-crashed', userMessageId: 'm4' } },
          prompt: 'crashed last turn',
          startedAt: '2026-01-02T00:00:00.000Z',
          endedAt: '2026-01-02T00:00:30.000Z',
          steps: [],
        },
      ],
      prompts: [
        {
          promptId: 'p4-crashed',
          userMessageId: 'm4',
          status: 'running',
          createdAt: '2026-01-02T00:00:00.000Z',
          content: [{ type: 'text', text: 'crashed last turn' }],
        },
      ],
    });
    const crashedView = projectAgentTranscriptView(createViewState('session_test'), 'main', crashedSnapshot);
    const crashedUsers = crashedView.blocks.filter((block): block is UserBlock => block.kind === 'user');
    expect(crashedUsers).toHaveLength(1);
    expect(crashedUsers[0]).toMatchObject({
      text: 'crashed last turn',
      promptStatus: undefined,
      promptOutcome: { status: 'aborted' },
    });

    const priorView = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'turn',
            turnId: 't1',
            ordinal: 1,
            state: 'completed',
            promptId: 'p1-original',
            origin: { kind: 'user', payload: { promptId: 'p1-original', userMessageId: 'm1' } },
            prompt: 'regenerate me',
            startedAt: '2026-01-02T00:00:00.000Z',
            endedAt: '2026-01-02T00:01:00.000Z',
            steps: [],
          },
        ],
        prompts: [
          {
            promptId: 'p1-original',
            userMessageId: 'm1',
            status: 'completed',
            createdAt: '2026-01-02T00:00:00.000Z',
            finishedAt: '2026-01-02T00:01:00.000Z',
            content: [{ type: 'text', text: 'regenerate me' }],
          },
        ],
      }),
    );
    const regenView = projectAgentTranscriptView(
      priorView,
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'turn',
            turnId: 't1',
            ordinal: 1,
            state: 'completed',
            origin: { kind: 'user', payload: { promptId: 'p1-retry', userMessageId: 'm1' } },
            startedAt: '2026-01-02T00:00:00.000Z',
            endedAt: '2026-01-02T00:01:00.000Z',
            steps: [],
          },
        ],
        prompts: [
          {
            promptId: 'p1-retry',
            userMessageId: 'm1',
            status: 'running',
            createdAt: '2026-01-02T00:02:00.000Z',
            content: [{ type: 'text', text: 'regenerate me' }],
          },
        ],
      }),
    );
    const regenUsers = regenView.blocks.filter((block): block is UserBlock => block.kind === 'user');
    expect(regenUsers).toHaveLength(1);
    expect(regenUsers[0]).toMatchObject({
      id: 'user-m1',
      userMessageId: 'm1',
      text: 'regenerate me',
      promptStatus: undefined,
    });
  });

  it('clears contentPending on terminal prompts without delivery markers after hydration and hydrates standalone delivery markers', () => {
    const longSteerText = 'STEER_HEAD:' + 'blocked-steer-chunk-'.repeat(160) + ':STEER_TAIL';
    const steerRef = {
      source: { kind: 'prompt' as const, id: 'p-steer-only' },
      path: ['content', 0, 'text'],
      revision: 'rev-steer-only',
      kind: 'text' as const,
      offset: 1004,
      total: longSteerText.length,
    };
    const steerSnapshot = emptySnapshot({
      prompts: [{
        promptId: 'p-steer-only',
        userMessageId: 'm-steer-only',
        status: 'blocked',
        createdAt: '2026-01-02T00:02:00.000Z',
        finishedAt: '2026-01-02T00:02:02.000Z',
        error: 'Blocked by UserPromptSubmit hook',
        content: [{ type: 'text', text: longSteerText.slice(0, steerRef.offset) }],
        contentRefs: [steerRef],
      }],
    });
    const initialSteer = projectAgentTranscriptView(createViewState('session_test'), 'main', steerSnapshot, { cold: true });
    expect(initialSteer.blocks.find((block): block is UserBlock => block.kind === 'user')).toMatchObject({
      userMessageId: 'm-steer-only',
      text: longSteerText.slice(0, steerRef.offset),
      contentSource: { kind: 'prompt', id: 'p-steer-only' },
      contentPending: true,
      promptOutcome: {
        status: 'blocked',
        delivered: false,
        inHistory: false,
      },
    });
    const hydratedSteerSnapshot = patchTranscriptContent(steerSnapshot, {
      ref: steerRef,
      value: longSteerText.slice(steerRef.offset),
      contentRefs: [],
    });
    const hydratedSteer = projectAgentTranscriptView(initialSteer, 'main', hydratedSteerSnapshot);
    expect(hydratedSteer.blocks.find((block): block is UserBlock => block.kind === 'user')).toMatchObject({
      userMessageId: 'm-steer-only',
      text: longSteerText,
      contentSource: { kind: 'prompt', id: 'p-steer-only' },
      contentPending: false,
      promptOutcome: {
        status: 'blocked',
        delivered: false,
        inHistory: false,
      },
    });

    const longDeliveryText = 'DELIVERY_HEAD:' + 'standalone-mailbox-chunk-'.repeat(160) + ':DELIVERY_TAIL';
    const deliveryRef = {
      source: { kind: 'marker' as const, id: 'message-delivery:m-standalone' },
      path: ['payload', 'text'],
      revision: 'rev-standalone-delivery',
      kind: 'text' as const,
      offset: 1022,
      total: longDeliveryText.length,
    };
    const deliverySnapshot = emptySnapshot({
      items: [{
        kind: 'marker',
        markerId: 'message-delivery:m-standalone',
        marker: 'message.delivery',
        at: '2026-01-02T00:03:00.000Z',
        payload: {
          messageId: 'm-standalone',
          text: longDeliveryText.slice(0, deliveryRef.offset),
          origin: { kind: 'user' },
        },
        contentRefs: [deliveryRef],
      }],
    });
    const initialDelivery = projectAgentTranscriptView(createViewState('session_test'), 'main', deliverySnapshot, { cold: true });
    expect(initialDelivery.blocks.find((block): block is UserBlock => block.kind === 'user')).toMatchObject({
      userMessageId: 'm-standalone',
      text: longDeliveryText.slice(0, deliveryRef.offset),
      contentSource: { kind: 'marker', id: 'message-delivery:m-standalone' },
      contentPending: true,
    });
    const hydratedDeliverySnapshot = patchTranscriptContent(deliverySnapshot, {
      ref: deliveryRef,
      value: longDeliveryText.slice(deliveryRef.offset),
      contentRefs: [],
    });
    const hydratedDelivery = projectAgentTranscriptView(initialDelivery, 'main', hydratedDeliverySnapshot);
    expect(hydratedDelivery.blocks.find((block): block is UserBlock => block.kind === 'user')).toMatchObject({
      userMessageId: 'm-standalone',
      text: longDeliveryText,
      contentSource: { kind: 'marker', id: 'message-delivery:m-standalone' },
      contentPending: false,
    });
  });

  it('shows a danger taskref notice with the error for lost and timed_out background tasks', () => {
    for (const state of ['lost', 'timed_out'] as const) {
      const projected = projectAgentTranscriptView(
        createViewState('session_test'),
        'main',
        emptySnapshot({
          items: [{ kind: 'taskref', refId: 'ref-bg-1', taskId: 'task-bg-1', at: FIXED_AT }],
          tasks: [
            {
              taskId: 'task-bg-1',
              kind: 'other',
              state,
              detached: true,
              description: 'background probe',
              outputTail: '',
              error: 'worker quota exhausted',
              startedAt: FIXED_AT,
              endedAt: FIXED_AT_1,
            },
          ],
        }),
      );
      expect(projected.blocks).toEqual([
        expect.objectContaining({
          kind: 'notice',
          id: 'agent-taskref-ref-bg-1',
          tone: 'danger',
          text: 'background probe — worker quota exhausted',
          taskRef: { taskId: 'task-bg-1', kind: 'other', state },
        }),
      ]);
    }
  });

  it('anchors media taskref notices to their owner turn, deduplicates Error: Error: prefixes, and omits pre-window taskrefs', () => {
    const turn = (ordinal: number, startedAt: string, endedAt: string): TranscriptTurn => ({
      kind: 'turn',
      turnId: `t${ordinal}`,
      ordinal,
      state: 'completed',
      origin: { kind: 'user', payload: { promptId: `p${ordinal}`, userMessageId: `um${ordinal}` } },
      prompt: `Turn ${ordinal}`,
      startedAt,
      endedAt,
      steps: [{
        kind: 'step',
        stepId: `t${ordinal}.1`,
        turnId: `t${ordinal}`,
        ordinal: 1,
        state: 'completed',
        startedAt,
        endedAt,
        frames: [{ kind: 'text', frameId: `f-${ordinal}`, role: 'assistant', text: `Reply ${ordinal}` }],
      }],
    });
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          turn(2, '2026-10-01T10:00:00.000Z', '2026-10-01T10:00:10.000Z'),
          turn(3, '2026-10-01T10:05:00.000Z', '2026-10-01T10:05:10.000Z'),
          { kind: 'taskref', refId: 'ref-old', taskId: 'media-old', at: '2026-10-01T09:50:00.000Z' },
          { kind: 'taskref', refId: 'ref-t2', taskId: 'media-t2', at: '2026-10-01T10:00:05.000Z' },
        ],
        tasks: [
          {
            taskId: 'media-old',
            kind: 'other',
            state: 'failed',
            detached: true,
            ownerTurnId: 1,
            description: 'Media generation media-old',
            outputTail: '',
            error: 'Configure apiKey for Google Media',
            startedAt: '2026-10-01T09:50:00.000Z',
            endedAt: '2026-10-01T09:50:02.000Z',
          },
          {
            taskId: 'media-t2',
            kind: 'other',
            state: 'failed',
            detached: true,
            ownerTurnId: 2,
            description: 'Media generation media-t2',
            outputTail: '',
            error: 'Error: Error: Media script exited 1',
            startedAt: '2026-10-01T10:00:05.000Z',
            endedAt: '2026-10-01T10:00:08.000Z',
          },
        ],
      }),
    );
    expect(projected.blocks.some((block) => block.id === 'agent-taskref-ref-old')).toBe(false);
    const t2TaskIndex = projected.blocks.findIndex((block) => block.id === 'agent-taskref-ref-t2');
    const t3UserIndex = projected.blocks.findIndex((block) => block.kind === 'user' && block.turnId === 't3');
    expect(t2TaskIndex).toBeGreaterThanOrEqual(0);
    expect(t2TaskIndex).toBeLessThan(t3UserIndex);
    expect(projected.blocks[t2TaskIndex]).toMatchObject({
      kind: 'notice',
      turnId: 't2',
      tone: 'danger',
      text: 'Media generation media-t2 — Error: Media script exited 1',
      taskRef: { taskId: 'media-t2', kind: 'other', state: 'failed' },
    });
  });

  function annotatedRunningPrompt() {
    const annotations = [
      { quote: 'First selected paragraph. '.repeat(60), comment: 'Keep the first requirement.\nRetain its supporting detail.' },
      { quote: 'Second selected paragraph.', comment: 'Keep the second requirement.' },
      { quote: 'Third selected paragraph.', comment: 'Keep the third requirement.' },
    ];
    const quotes = [{ quote: 'An additional cited paragraph.' }];
    const selection = selectionCarryoverPresentation(annotations, quotes);
    const body = 'Use the approved build targets only.';
    const text = selection.prefix + body;
    const turn: TranscriptTurn = {
      kind: 'turn', turnId: 't-preview', ordinal: 1, state: 'running', promptId: 'p-preview',
      origin: { kind: 'user', payload: { promptId: 'p-preview', userMessageId: 'um-preview' } },
      prompt: text, presentation: selection.presentation, attachmentIds: ['att-preview'], startedAt: FIXED_AT, steps: [],
    };
    const ref: ContentRef = {
      source: { kind: 'prompt', id: 'p-preview' }, path: ['content', 0, 'text'], kind: 'text',
      offset: 1024, total: text.length, revision: 'prompt-preview-v1',
    };
    const prompt: TranscriptPrompt = {
      promptId: 'p-preview', userMessageId: 'um-preview', status: 'running', createdAt: FIXED_AT,
      content: [{ type: 'text', text: text.slice(0, ref.offset), presentation: selection.presentation }], contentRefs: [ref],
    };
    const attachments: AgentTranscriptSnapshot['attachments'] = [{
      attachmentId: 'att-preview', mediaType: 'image/png', name: 'example.png',
      source: { kind: 'session_media', fileId: 'file-preview' },
    }];
    return { annotations, quotes, body, text, turn, prompt, attachments };
  }

  it.each(['preview first', 'turn first', 'cold baseline'] as const)(
    'keeps the delivered annotated message when a running prompt is bounded (%s)',
    (order) => {
      const fixture = annotatedRunningPrompt();
      const store = new AgentTranscript('main');
      let view = createViewState('session_test');
      const turn: TranscriptOperation = { op: 'turn.upsert', turn: fixture.turn };
      const prompt: TranscriptOperation = { op: 'prompt.upsert', prompt: fixture.prompt };
      const initial = emptySnapshot({ attachments: fixture.attachments });
      if (order === 'cold baseline') {
        store.apply([{ op: 'reset', agentId: 'main', snapshot: { ...initial, items: [fixture.turn], prompts: [fixture.prompt] } }]);
        view = projectAgentTranscriptView(view, 'main', store.snapshot(), { cold: true });
      } else {
        store.apply([{ op: 'reset', agentId: 'main', snapshot: initial }]);
        for (const op of order === 'preview first' ? [prompt, turn] : [turn, prompt]) {
          store.apply([op]);
          view = projectAgentTranscriptView(view, 'main', store.snapshot());
        }
      }
      const users = view.blocks.filter((block): block is UserBlock => block.kind === 'user');
      expect(users).toHaveLength(1);
      expect(users[0]).toMatchObject({
        id: 'user-um-preview', promptId: 'p-preview', userMessageId: 'um-preview', promptStatus: 'running',
        text: fixture.text, presentation: fixture.turn.presentation, contentSource: { kind: 'turn', id: 't-preview' },
        sourceOrigin: { kind: 'user' }, media: [{ kind: 'image', fileId: 'file-preview', name: 'example.png' }],
      });
      expect(parseSelectionCarryovers(users[0]!.text, users[0]!.presentation)).toMatchObject({
        body: fixture.body, annotations: fixture.annotations, quotes: fixture.quotes,
      });
    },
  );

  it('keeps a bounded canonical message on its own content source until its body is read', () => {
    const fixture = annotatedRunningPrompt();
    const visiblePrefix = 'Read this introduction.\n';
    const text = visiblePrefix + fixture.text;
    const presentation = { spans: fixture.turn.presentation!.spans.map((span) => ({
      ...span, start: span.start + visiblePrefix.length, end: span.end + visiblePrefix.length,
    })) };
    const ref: ContentRef = {
      source: { kind: 'turn', id: fixture.turn.turnId }, path: ['prompt'], kind: 'text',
      offset: 1024, total: text.length, revision: 'turn-preview-v1',
    };
    const partial = { ...fixture.turn, prompt: text.slice(0, ref.offset), presentation, contentRefs: [ref] };
    const snapshot = emptySnapshot({ items: [partial], prompts: [fixture.prompt], attachments: fixture.attachments });
    const previous = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    const user = previous.blocks.find((block): block is UserBlock => block.kind === 'user');
    expect(user).toMatchObject({ text: partial.prompt, presentation, contentSource: ref.source });
    expect(parseSelectionCarryovers(user!.text, user!.presentation).body).toBe(visiblePrefix);
    const complete = projectAgentTranscriptView(previous, 'main', {
      ...snapshot, items: [{ ...fixture.turn, prompt: text, presentation }],
    });
    const users = complete.blocks.filter((block): block is UserBlock => block.kind === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ id: user!.id, text, presentation, contentSource: ref.source });
    expect(parseSelectionCarryovers(users[0]!.text, users[0]!.presentation).body).toBe(visiblePrefix + fixture.body);
  });

  it('keeps a delivered replacement authoritative even when prompt content is longer', () => {
    const fixture = annotatedRunningPrompt();
    const turn = { ...fixture.turn, prompt: 'Edited replacement.', presentation: undefined };
    const prompt = { ...fixture.prompt, content: [{ type: 'text', text: fixture.text, presentation: fixture.turn.presentation }] };
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({ items: [turn], prompts: [prompt] }));
    const users = projected.blocks.filter((block): block is UserBlock => block.kind === 'user');
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ text: 'Edited replacement.', presentation: undefined, promptStatus: 'running', contentSource: { kind: 'turn', id: turn.turnId } });
  });

  it('clears a running chip once the matching prompt completes so edit/fork return', () => {
    const previous = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      userTurnSnapshot({ streaming: true }),
    );
    const user = previous.blocks.find((block) => block.kind === 'user') as UserBlock | undefined;
    expect(user?.promptStatus).toBe('running');
    const completed = applyOpsToSnapshot(userTurnSnapshot({ streaming: true }), [
      {
        op: 'prompt.upsert',
        prompt: {
          promptId: PROMPT_ID,
          status: 'completed',
          userMessageId: USER_MESSAGE_ID,
          createdAt: '2026-01-01T00:00:00.000Z',
          finishedAt: '2026-01-01T00:00:04.000Z',
        },
      },
    ]);
    const projected = projectAgentTranscriptView(previous, 'main', completed);
    expect(
      projected.blocks.find((block) => block.kind === 'user' && block.userMessageId === USER_MESSAGE_ID),
    ).toMatchObject({ promptStatus: undefined, userMessageId: USER_MESSAGE_ID });
  });

  it('binds journal user identity onto a regenerate turn that only had a prompt string', () => {
    const snapshot = emptySnapshot({
      items: [
        {
          kind: 'turn',
          turnId: 't1',
          ordinal: 1,
          state: 'completed',
          origin: { kind: 'user', payload: { promptId: 'p-regen' } },
          prompt: 'First fixture question — edited resend.',
          startedAt: FIXED_AT,
          endedAt: FIXED_AT_2,
          steps: [
            {
              kind: 'step',
              stepId: 't1.1',
              turnId: 't1',
              ordinal: 1,
              state: 'completed',
              startedAt: FIXED_AT,
              endedAt: FIXED_AT_2,
              frames: [
                {
                  kind: 'text',
                  frameId: 'asst-t1-t1.1',
                  role: 'assistant',
                  text: 'REGENERATED-REPLY replaced the old tail.',
                  part: {
                    partId: 'part-asst',
                    messageId: 'msg-asst',
                    revision: 1,
                    provenance: { source: 'engine' },
                  },
                },
              ],
            },
          ],
        },
      ],
      prompts: [
        {
          promptId: 'p-regen',
          status: 'completed',
          userMessageId: USER_MESSAGE_ID,
          content: [{ type: 'text', text: 'First fixture question — edited resend.' }],
          createdAt: FIXED_AT,
          finishedAt: FIXED_AT_2,
        },
      ],
    });
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    expect(projected.blocks.find((block) => block.kind === 'user')).toMatchObject({
      text: 'First fixture question — edited resend.',
      userMessageId: USER_MESSAGE_ID,
      promptStatus: undefined,
    });
  });

  it('keeps a settled journal user settled when regenerate reissues a running prompt against it', () => {
    const previous = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'turn',
            turnId: 't1',
            ordinal: 1,
            state: 'completed',
            origin: { kind: 'user', payload: { promptId: 'p-edit', userMessageId: USER_MESSAGE_ID } },
            prompt: 'First fixture question — edited resend.',
            startedAt: FIXED_AT,
            endedAt: FIXED_AT_2,
            steps: [],
          },
        ],
        prompts: [
          {
            promptId: 'p-edit',
            status: 'completed',
            userMessageId: USER_MESSAGE_ID,
            content: [{ type: 'text', text: 'First fixture question — edited resend.' }],
            createdAt: FIXED_AT,
            finishedAt: FIXED_AT_2,
          },
        ],
      }),
    );
    expect(previous.blocks.find((block) => block.kind === 'user')).toMatchObject({
      userMessageId: USER_MESSAGE_ID,
      promptStatus: undefined,
    });
    const regenerating = emptySnapshot({
      items: [
        {
          kind: 'turn',
          turnId: 't1',
          ordinal: 1,
          state: 'running',
          origin: { kind: 'user', payload: { promptId: 'p-regen', userMessageId: USER_MESSAGE_ID } },
          prompt: 'First fixture question — edited resend.',
          startedAt: FIXED_AT,
          steps: [],
        },
      ],
      prompts: [
        {
          promptId: 'p-regen',
          status: 'running',
          userMessageId: USER_MESSAGE_ID,
          content: [{ type: 'text', text: 'First fixture question — edited resend.' }],
          createdAt: FIXED_AT,
        },
      ],
    });
    const projected = projectAgentTranscriptView(previous, 'main', regenerating);
    expect(projected.blocks.filter((block) => block.kind === 'user')).toHaveLength(1);
    expect(projected.blocks.find((block) => block.kind === 'user')).toMatchObject({
      userMessageId: USER_MESSAGE_ID,
      promptStatus: undefined,
    });
  });

  it('projects a regenerate reset from empty previous as a running user until it settles', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'turn',
            turnId: 't1',
            ordinal: 1,
            state: 'running',
            origin: { kind: 'user', payload: { promptId: 'p-regen', userMessageId: USER_MESSAGE_ID } },
            prompt: 'First fixture question — edited resend.',
            startedAt: FIXED_AT,
            steps: [],
          },
        ],
        prompts: [
          {
            promptId: 'p-regen',
            status: 'running',
            userMessageId: USER_MESSAGE_ID,
            content: [{ type: 'text', text: 'First fixture question — edited resend.' }],
            createdAt: FIXED_AT,
          },
        ],
      }),
    );
    expect(projected.blocks.find((block) => block.kind === 'user')).toMatchObject({
      userMessageId: USER_MESSAGE_ID,
      promptStatus: 'running',
    });
  });

  it('orders queued prompt ids by the projected move positions', () => {
    const snapshot = emptySnapshot({
      prompts: [
        {
          promptId: 'p1',
          status: 'queued',
          userMessageId: 'm1',
          content: [{ type: 'text', text: 'one' }],
          createdAt: FIXED_AT,
          queuePosition: 2,
        },
        {
          promptId: 'p2',
          status: 'queued',
          userMessageId: 'm2',
          content: [{ type: 'text', text: 'two' }],
          createdAt: FIXED_AT_1,
          queuePosition: 0,
        },
        {
          promptId: 'p3',
          status: 'queued',
          userMessageId: 'm3',
          content: [{ type: 'text', text: 'three' }],
          createdAt: FIXED_AT_2,
          queuePosition: 1,
        },
      ],
    });

    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    expect(projected.queuedPromptIds).toEqual(['p2', 'p3', 'p1']);
  });

  it('does not settle a queued bubble at the bottom before a steer is actually delivered', () => {
    const opening = userTurnSnapshot({ streaming: true });
    const queued = applyOpsToSnapshot(opening, [{
      op: 'prompt.upsert',
      prompt: {
        promptId: 'p-late-steer', status: 'queued', userMessageId: 'um-late-steer',
        content: [{ type: 'text', text: 'Steer awaiting the next step' }],
        createdAt: '2026-01-01T00:00:03.000Z',
      },
    }]);
    const pending = projectAgentTranscriptView(createViewState('session_test'), 'main', queued);
    const steered = applyOpsToSnapshot(queued, [{
      op: 'prompt.upsert',
      prompt: {
        promptId: 'p-late-steer', status: 'completed', userMessageId: 'um-late-steer',
        content: [{ type: 'text', text: 'Steer awaiting the next step' }],
        createdAt: '2026-01-01T00:00:03.000Z',
        finishedAt: '2026-01-01T00:00:04.000Z', steeredAt: '2026-01-01T00:00:04.000Z',
      },
    }]);
    const beforeDelivery = projectAgentTranscriptView(pending, 'main', steered);
    expect(beforeDelivery.queuedPromptIds).toEqual([]);
    expect(beforeDelivery.blocks.filter((block) => block.kind === 'user' && block.text === 'Steer awaiting the next step')).toEqual([]);

    const delivered = applyOpsToSnapshot(steered, [{
      op: 'frame.upsert', turnId: 't1', stepId: 't1.1',
      frame: {
        kind: 'text', frameId: 'um-late-steer', role: 'user', text: 'Steer awaiting the next step',
        origin: { kind: 'user' },
        part: { partId: 'um-late-steer', messageId: 'um-late-steer', revision: 0, provenance: { source: 'engine' } },
      },
    }]);
    const afterDelivery = projectAgentTranscriptView(beforeDelivery, 'main', delivered);
    expect(afterDelivery.blocks.filter((block) => block.kind === 'user' && block.text === 'Steer awaiting the next step')).toEqual([
      expect.objectContaining({ turnId: 't1', promptStatus: undefined }),
    ]);
  });

  it('removes a steered prompt from the queue without inventing a delivered bubble', () => {
    const previous = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      userTurnSnapshot({ streaming: true }),
    );
    const queued = applyOpsToSnapshot(userTurnSnapshot({ streaming: true }), [
      {
        op: 'prompt.upsert',
        prompt: {
          promptId: 'p-queued',
          status: 'queued',
          userMessageId: 'um-queued',
          content: [{ type: 'text', text: 'B: steer me in.' }],
          createdAt: '2026-01-01T00:00:03.000Z',
        },
      },
    ]);
    const withQueued = projectAgentTranscriptView(previous, 'main', queued);
    expect(withQueued.queuedPromptIds).toEqual(['p-queued']);
    const steered = applyOpsToSnapshot(queued, [
      {
        op: 'prompt.upsert',
        prompt: {
          promptId: 'p-queued',
          status: 'completed',
          userMessageId: 'um-queued',
          content: [{ type: 'text', text: 'B: steer me in.' }],
          createdAt: '2026-01-01T00:00:03.000Z',
          finishedAt: '2026-01-01T00:00:04.000Z',
          steeredAt: '2026-01-01T00:00:04.000Z',
        },
      },
    ]);
    const projected = projectAgentTranscriptView(withQueued, 'main', steered);
    expect(projected.queuedPromptIds).toEqual([]);
    expect(projected.blocks.some((block) => block.kind === 'user' && block.promptId === 'p-queued')).toBe(false);
  });

  it('does not rewrite the original user bubble when the active prompt is steered', () => {
    const previous = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      userTurnSnapshot({ streaming: true }),
    );
    const steered = applyOpsToSnapshot(userTurnSnapshot({ streaming: true }), [
      {
        op: 'prompt.upsert',
        prompt: {
          promptId: PROMPT_ID,
          status: 'running',
          userMessageId: USER_MESSAGE_ID,
          content: [{ type: 'text', text: 'canonical user prompt\nB: steer me in.' }],
          createdAt: FIXED_AT,
          steeredAt: '2026-01-01T00:00:04.000Z',
        },
      },
    ]);
    const projected = projectAgentTranscriptView(previous, 'main', steered);
    expect(projected.blocks.filter((block) => block.kind === 'user')).toHaveLength(1);
    expect(projected.blocks.find((block) => block.kind === 'user')).toMatchObject({
      text: 'canonical user prompt',
      userMessageId: USER_MESSAGE_ID,
    });
  });

  it('collapses a queued bubble onto the canonical steer user frame', () => {
    const previous = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      userTurnSnapshot({ streaming: true }),
    );
    const queued = applyOpsToSnapshot(userTurnSnapshot({ streaming: true }), [
      {
        op: 'prompt.upsert',
        prompt: {
          promptId: 'p-queued',
          status: 'queued',
          userMessageId: 'um-queued',
          content: [{ type: 'text', text: 'B: steer me in.' }],
          createdAt: '2026-01-01T00:00:03.000Z',
        },
      },
    ]);
    const withQueued = projectAgentTranscriptView(previous, 'main', queued);
    const withSteerFrame = applyOpsToSnapshot(queued, [
      {
        op: 'prompt.upsert',
        prompt: {
          promptId: 'p-queued',
          status: 'completed',
          userMessageId: 'um-queued',
          content: [{ type: 'text', text: 'B: steer me in.' }],
          createdAt: '2026-01-01T00:00:03.000Z',
          finishedAt: '2026-01-01T00:00:04.000Z',
          steeredAt: '2026-01-01T00:00:04.000Z',
        },
      },
      {
        op: 'frame.upsert',
        turnId: 't1',
        stepId: 't1.1',
        frame: {
          kind: 'text',
          frameId: 'p-queued',
          role: 'user',
          text: 'B: steer me in.',
          origin: { kind: 'user' },
          part: {
            partId: 'p-queued',
            messageId: 'p-queued',
            revision: 0,
            provenance: { source: 'engine' },
          },
        },
      },
    ]);
    const projected = projectAgentTranscriptView(withQueued, 'main', withSteerFrame);
    const users = projected.blocks.filter((block) => block.kind === 'user' && block.text === 'B: steer me in.');
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ promptStatus: undefined });
  });

  it('projects injection-origin user messages onto the system lane', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'turn',
            turnId: 't1',
            ordinal: 1,
            state: 'completed',
            origin: { kind: 'user', payload: { promptId: 'p-typed', userMessageId: 'um-typed' } },
            prompt: 'Keep an eye on the nightly job.',
            startedAt: FIXED_AT,
            steps: [{ kind: 'step', stepId: 't1.1', turnId: 't1', ordinal: 1, state: 'completed', frames: [] }],
          },
          {
            kind: 'turn',
            turnId: 't2',
            ordinal: 2,
            state: 'completed',
            origin: { kind: 'cron', payload: { kind: 'cron_job', jobId: 'nightly' } },
            prompt: '<cron-fire job="nightly">Run the nightly report.</cron-fire>',
            startedAt: FIXED_AT_1,
            steps: [{ kind: 'step', stepId: 't2.1', turnId: 't2', ordinal: 1, state: 'completed', frames: [] }],
          },
          {
            kind: 'turn',
            turnId: 't3',
            ordinal: 3,
            state: 'completed',
            origin: { kind: 'compaction', payload: { kind: 'compaction_summary' } },
            prompt: 'Earlier context summarized: the user asked about the nightly job schedule.',
            startedAt: FIXED_AT_1,
            steps: [{ kind: 'step', stepId: 't3.1', turnId: 't3', ordinal: 1, state: 'completed', frames: [] }],
          },
          {
            kind: 'turn',
            turnId: 't4',
            ordinal: 4,
            state: 'completed',
            origin: { kind: 'other', payload: { kind: 'skill_activation', skillName: 'review', trigger: 'auto' } },
            prompt: 'SKILL.md body: review the diff for regressions before merging.',
            startedAt: FIXED_AT_1,
            steps: [{ kind: 'step', stepId: 't4.1', turnId: 't4', ordinal: 1, state: 'completed', frames: [] }],
          },
          {
            kind: 'turn',
            turnId: 't5',
            ordinal: 5,
            state: 'completed',
            origin: { kind: 'other', payload: { kind: 'system_trigger', name: 'goal_continuation' } },
            prompt: 'Continue toward the goal: finish the migration checklist.',
            startedAt: FIXED_AT_1,
            steps: [{ kind: 'step', stepId: 't5.1', turnId: 't5', ordinal: 1, state: 'completed', frames: [] }],
          },
        ],
      }),
    );
    expect(projected.blocks.filter((block) => block.kind === 'user')).toHaveLength(1);
    expect(projected.blocks.find((block) => block.kind === 'user')?.text).toBe('Keep an eye on the nightly job.');
    expect(projected.blocks.filter((block) => block.kind === 'system')).toHaveLength(3);
    expect(projected.blocks.find((block) => block.kind === 'skill')).toMatchObject({ name: 'review' });
  });

  it('keeps historical image captions literal in the user block without changing the source', () => {
    const caption = 'Image compressed to fit model limits: original 4500x2800 -> sent 2000x1244. The original is at "/example/original.png".';
    const prompt = `Look at this.\n<system>${caption}</system>`;
    const snapshot = emptySnapshot({ items: [{
      kind: 'turn', turnId: 't-image', ordinal: 1, state: 'completed',
      origin: { kind: 'user' }, prompt, startedAt: FIXED_AT, steps: [],
    }] });
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    expect(projected.blocks.filter((block) => block.kind === 'user').map((block) => block.text)).toEqual([prompt]);
    expect(projected.blocks.filter((block) => block.kind === 'system-reminder')).toEqual([]);
    expect(snapshot.items[0]).toMatchObject({ prompt });
  });

  it('keeps injected reminders as their own quiet rows, never empty', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'turn',
            turnId: 't1',
            ordinal: 1,
            state: 'completed',
            origin: { kind: 'other', payload: { kind: 'injection', variant: 'todo_list_reminder', disclosure: { kind: 'directive', triggers: ['E1'], epoch: 1 } } },
            prompt: '<system-reminder>\nTodoList has not been updated recently.\n</system-reminder>',
            startedAt: FIXED_AT_1,
            steps: [{ kind: 'step', stepId: 't1.1', turnId: 't1', ordinal: 1, state: 'completed', frames: [] }],
          },
          {
            kind: 'turn',
            turnId: 't2',
            ordinal: 2,
            state: 'completed',
            origin: { kind: 'user' },
            prompt: 'Ship it.\n<system-reminder>\nImage compressed to fit.\n</system-reminder>',
            startedAt: FIXED_AT_1,
            steps: [{ kind: 'step', stepId: 't2.1', turnId: 't2', ordinal: 1, state: 'completed', frames: [] }],
          },
        ],
      }),
    );
    const reminders = projected.blocks.filter((block) => block.kind === 'system-reminder');
    expect(reminders.map((block) => block.text)).toEqual(['TodoList has not been updated recently.']);
    expect(reminders[0]).toMatchObject({ variant: 'todo_list_reminder', disclosure: { kind: 'directive', triggers: ['E1'], epoch: 1 } });
    expect(reminders[0]).toMatchObject({ category: { kind: 'directive', triggers: ['E1'], epoch: 1 } });
    expect(projected.blocks.find((block) => block.kind === 'user')?.text)
      .toBe('Ship it.\n<system-reminder>\nImage compressed to fit.\n</system-reminder>');
    expect(projected.blocks.some((block) => block.kind === 'system' && block.text === '')).toBe(false);
  });

  it('keeps subagent_parent_steering reminders out of SubagentBlock summaries, ending receipts, and human message bubbles', () => {
    const internalSteer = 'Subagent parent steering from reviewer (agent-review, profile: reviewer) on return:\n\nTreat this Sol review verdict as independent evidence.';
    const snapshot = replayAgentWire('main', [
      { type: 'turn.prompt', turnId: '1', promptId: 'p1', origin: { kind: 'user', promptId: 'p1', userMessageId: 'u1' }, input: [{ type: 'text', text: 'Review the patch.' }], time: 1000 },
      { type: 'context.append_message', message: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Review the patch.' }], toolCalls: [], origin: { kind: 'user', promptId: 'p1', userMessageId: 'u1' } }, time: 1000 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', uuid: 's1', turnId: '1', step: 1 }, time: 1100 },
      { type: 'context.append_loop_event', event: { type: 'tool.call', uuid: 'part-tc-review', stepUuid: 's1', turnId: '1', step: 1, toolCallId: 'tc-review', name: 'AgentRun', args: { profile: 'reviewer', description: 'Review patch', prompt: 'Inspect diff' } }, time: 1150 },
      { type: 'subagent.spawned', subagentId: 'agent-review', subagentName: 'reviewer', name: 'reviewer', parentToolCallId: 'tc-review', parentAgentId: 'main', callerAgentId: 'main', description: 'Review patch', userLabel: 'Review patch', runInBackground: false, taskId: 'agent-task-1', time: 1200 },
      { type: 'subagent.started', subagentId: 'agent-review', taskId: 'agent-task-1', time: 1210 },
      { type: 'subagent.completed', subagentId: 'agent-review', taskId: 'agent-task-1', resultSummary: 'No blocking defects found.', time: 1500 },
      { type: 'context.append_message', message: { role: 'user', content: [{ type: 'text', text: `<system-reminder>\n${internalSteer}\n</system-reminder>` }], toolCalls: [], origin: { kind: 'injection', variant: 'subagent_parent_steering' } }, time: 1510 },
      { type: 'context.append_loop_event', event: { type: 'tool.result', stepUuid: 's1', turnId: '1', step: 1, toolCallId: 'tc-review', result: { output: 'status: completed\nresult:\nNo blocking defects found.', isError: false } }, time: 1520 },
      { type: 'context.append_loop_event', event: { type: 'step.end', uuid: 's1', turnId: '1', step: 1, finishReason: 'tool_calls' }, time: 1530 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', uuid: 's2', turnId: '1', step: 2 }, time: 1600 },
      { type: 'context.append_message', message: { id: 'msg-upward', role: 'user', content: [{ type: 'text', text: 'Message from agent "reviewer" (agent-review):\n\nRecheck finished cleanly.' }], toolCalls: [], origin: { kind: 'agent_message', messageId: 'msg-upward', senderAgentId: 'agent-review', senderTaskName: 'reviewer' } }, time: 1610 },
      { type: 'context.append_message', message: { role: 'user', content: [{ type: 'text', text: `<system-reminder>\n${internalSteer}\n</system-reminder>` }], toolCalls: [], origin: { kind: 'injection', variant: 'subagent_parent_steering' } }, time: 1615 },
      { type: 'context.append_loop_event', event: { type: 'content.part', uuid: 'a1-part', stepUuid: 's2', turnId: '1', step: 2, part: { type: 'text', text: 'All checks passed.' } }, time: 1700 },
      { type: 'context.append_loop_event', event: { type: 'step.end', uuid: 's2', turnId: '1', step: 2, finishReason: 'end_turn' }, time: 1710 },
      { type: 'turn.ended', turnId: '1', result: { type: 'completed', steps: 2 }, time: 1720 },
    ]);
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    const subagents = projected.blocks.filter((b): b is SubagentBlock => b.kind === 'subagent');
    expect(subagents).toHaveLength(1);
    expect(subagents[0]?.summary).toBe('No blocking defects found.');
    expect(subagents[0]?.summary).not.toContain('Treat this Sol review verdict');
    for (const block of projected.blocks) {
      if (block.kind === 'user' || block.kind === 'assistant' || block.kind === 'message') {
        expect(block.text).not.toContain('Treat this Sol review verdict');
        expect(block.text).not.toContain('Subagent parent steering');
      }
    }
    const grouped = groupBlocks(projected.blocks);
    const folded = foldHistory(grouped, undefined);
    const visibleTopLevel = folded.filter((item) => item.kind !== 'history-fold' && item.kind !== 'system-reminder');
    expect(JSON.stringify(visibleTopLevel)).not.toContain('Treat this Sol review verdict');
    expect(JSON.stringify(visibleTopLevel)).not.toContain('Subagent parent steering');
    const foldNonReminderMembers = folded.flatMap((item) =>
      item.kind === 'history-fold' ? item.members.filter((member) => member.kind !== 'system-reminder') : [],
    );
    expect(JSON.stringify(foldNonReminderMembers)).not.toContain('Treat this Sol review verdict');
    const foldedSteeringReminders = folded.flatMap((item) =>
      item.kind === 'history-fold'
        ? item.members.filter((member) => member.kind === 'system-reminder' && member.variant === 'subagent_parent_steering')
        : [],
    );
    expect(foldedSteeringReminders).toHaveLength(2);
  });

  it('reads a reminder category only from a known disclosure kind', () => {
    for (const kind of ['directive', 'renew', 'rebuild', 'history', 'progress'] as const) {
      expect(reminderCategory({ kind, triggers: ['T2'], epoch: 3, userTurn: 't4' })).toEqual({ kind, triggers: ['T2'], epoch: 3, userTurn: 't4' });
    }
    expect(reminderCategory({ kind: 'progress', triggers: ['T0', 7], epoch: 'x', userTurn: '' })).toEqual({ kind: 'progress', triggers: ['T0'], epoch: undefined, userTurn: undefined });
    expect(reminderCategory({ kind: 'handoff' })).toBeUndefined();
    expect(reminderCategory('directive')).toBeUndefined();
    expect(reminderCategory(undefined)).toBeUndefined();
  });

  it('keeps the author slash input separate from loaded instructions in opening and delivered skills', () => {
    const userInput = ' /skill:review --fix\nPlease keep this second line. ';
    const prompt = 'User activated the skill "review".\n\n<skill-loaded name="review">\n# Review instructions\n</skill-loaded>';
    const origin = { kind: 'skill_activation', trigger: 'user-slash', skillName: 'review', skillArgs: '--fix\nPlease keep this second line.', userInput };
    const opening = agentTranscriptToBlocks({ agent_id: 'main', items: [{
      kind: 'turn', turnId: 't-slash', ordinal: 0, state: 'completed', prompt, origin: { kind: 'other', payload: origin }, startedAt: FIXED_AT, steps: [],
    }] });
    expect(opening.map(block => block.kind)).toEqual(['user', 'skill']);
    expect(opening[0]).toMatchObject({ kind: 'user', text: userInput });
    expect(opening[1]).toMatchObject({ kind: 'skill', text: '# Review instructions', name: 'review' });
    const delivered = agentTranscriptToBlocks({ agent_id: 'main', items: [{
      kind: 'turn', turnId: 't-slash', ordinal: 0, state: 'completed', origin: { kind: 'user' }, startedAt: FIXED_AT, steps: [{
        kind: 'step', stepId: 's-slash', turnId: 't-slash', ordinal: 1, state: 'completed', frames: [{
          kind: 'text', frameId: 'skill-delivery', role: 'user', text: prompt, origin: { kind: 'other', payload: origin },
        }],
      }],
    }] });
    expect(delivered.map(block => block.kind)).toEqual(['user', 'skill']);
    expect(delivered[0]).toMatchObject({ kind: 'user', text: userInput });
    for (const trigger of ['model-tool', 'nested-skill']) {
      expect(classifyTranscriptText({ text: prompt, origin: { ...origin, trigger } }).userInput).toBeUndefined();
    }
    expect(classifyTranscriptText({ text: prompt, origin: { ...origin, userInput: undefined } }).userInput).toBeUndefined();
  });

  it('names a model-loaded skill from its envelope and drops the XML', () => {
    const classified = classifyTranscriptText({
      text: 'Skill loaded for this request.\n\n<skill-loaded name="kiki-desktop-ops" trigger="model-tool" source="project" args="">\n# Ops\n\nBuild, promote, launch.\n</skill-loaded>',
      role: 'user',
      origin: { kind: 'skill_activation', trigger: 'model-tool' },
    });
    expect(classified.lane).toBe('skill');
    expect(classified.skill).toEqual({ source: 'skill', name: 'kiki-desktop-ops', args: undefined });
    expect(classified.text).toBe('# Ops\n\nBuild, promote, launch.');
  });

  it('projects a no-origin turn prompt as a user block, not a fake task system block', () => {
    // REST replay turns carry no origin field at all; the projection must not
    // invent { kind: 'task' } for them.
    const item: AgentTranscriptResponse['items'][number] = {
      kind: 'turn',
      turnId: 't-no-origin',
      prompt: 'a prompt without any origin metadata',
      startedAt: FIXED_AT,
      steps: [],
    };
    const blocks = agentTranscriptToBlocks({ agent_id: 'main', items: [item] });
    expect(blocks.find((block) => block.kind === 'user')).toMatchObject({
      text: 'a prompt without any origin metadata',
    });
    expect(blocks.some((block) => block.kind === 'system' && block.variant === 'task')).toBe(false);
  });

  it('keeps task notification-shaped text literal without origin metadata', () => {
    const item: AgentTranscriptResponse['items'][number] = {
      kind: 'turn',
      turnId: 't-notify',
      prompt: '<notification task_id="task-9" status="completed">nightly finished</notification>',
      startedAt: FIXED_AT,
      steps: [],
    };
    const blocks = agentTranscriptToBlocks({ agent_id: 'main', items: [item] });
    expect(blocks.find((block) => block.kind === 'user')).toMatchObject({
      text: '<notification task_id="task-9" status="completed">nightly finished</notification>',
    });
    expect(blocks.find((block) => block.kind === 'system')).toBeUndefined();
  });

  it('marks only the final assistant frame of a cancelled turn as stopped', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        items: [
          {
            kind: 'turn',
            turnId: 't-cancelled',
            ordinal: 1,
            state: 'cancelled',
            origin: { kind: 'user' },
            prompt: 'Abort me mid-stream.',
            startedAt: FIXED_AT,
            endedAt: FIXED_AT_1,
            steps: [
              {
                kind: 'step',
                stepId: 't-cancelled.1',
                turnId: 't-cancelled',
                ordinal: 1,
                state: 'interrupted',
                frames: [
                  { kind: 'text', frameId: 'text-1', role: 'assistant', text: 'first' },
                ],
              },
              {
                kind: 'step',
                stepId: 't-cancelled.2',
                turnId: 't-cancelled',
                ordinal: 2,
                state: 'interrupted',
                frames: [
                  {
                    kind: 'text',
                    frameId: 'text-2',
                    role: 'assistant',
                    text: 'half-finished sentence',
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    const assistant = projected.blocks.filter(
      (block): block is AssistantBlock => block.kind === 'assistant',
    );
    expect(assistant).toHaveLength(2);
    expect(assistant[0]?.stopped).toBe(false);
    expect(assistant[1]?.stopped).toBe(true);
  });
});

describe('honest unknown timing', () => {
  const unknownTimingSubagent = (agentId: string, status: SubagentBlock['status']): SubagentBlock => ({
    kind: 'subagent', id: `subagent-${agentId}`, subagentId: agentId, parentAgentId: 'main',
    parentToolCallId: undefined, name: agentId, description: undefined, model: undefined,
    thinkingEffort: undefined, status, summary: undefined, error: undefined, endedAt: undefined,
    toolCallCount: 0, transcript: [],
  });

  it('leaves a taskref subagent card start time undefined instead of an empty-string sentinel', () => {
    const projected = projectMain(emptySnapshot({
      items: [
        makeTurn('t1', 1, { prompt: 'go', startedAt: FIXED_AT }),
        { kind: 'taskref', refId: 'ref-no-clock', taskId: 'task-no-clock' },
      ],
      tasks: [subagentTask('task-no-clock', 'agent-no-clock-ref', {
        state: 'completed',
        description: 'no clocks anywhere',
        outputTail: 'done',
        startedAt: undefined,
      })],
    }));
    const card = projected.blocks.find(
      (block): block is SubagentBlock => block.kind === 'subagent' && block.subagentId === 'agent-no-clock-ref',
    );
    expect(card).toBeDefined();
    expect(card?.startedAt).toBeUndefined();
  });

  it('leaves inline subagent and tool timing undefined instead of fabricating empty-string / 0ms', () => {
    const projected = projectMain(emptySnapshot({
      items: [makeTurn('t1', 1, {
        prompt: 'delegate',
        durationMs: 1200,
        steps: [makeStep('t1.1', 't1', 1, [
          toolFrame('f-agent', 'call-agent', 'AgentRun', {
            state: 'done',
            agentRefs: [{ agentId: 'agent-no-clock-inline' }],
          }),
        ])],
      })],
    }));
    const tool = projected.blocks.find(
      (block): block is ToolBlock => block.kind === 'tool' && block.toolCallId === 'call-agent',
    );
    expect(tool?.startedAt).toBeUndefined();
    expect(tool?.durationMs).toBe(1200);
    expect(tool?.durationSource).toBe('turn');
    const card = projected.blocks.find(
      (block): block is SubagentBlock => block.kind === 'subagent' && block.subagentId === 'agent-no-clock-inline',
    );
    expect(card).toBeDefined();
    expect(card?.startedAt).toBeUndefined();
  });

  it('keeps tool duration sourced from the turn when only the frame start exists', () => {
    const projected = projectMain(emptySnapshot({
      items: [makeTurn('t1', 1, {
        prompt: 'half-timed',
        durationMs: 9000,
        steps: [makeStep('t1.1', 't1', 1, [
          toolFrame('f-half', 'call-half', 'Read', { state: 'done', startedAt: ts(1) }),
        ])],
      })],
    }));
    const tool = projected.blocks.find(
      (block): block is ToolBlock => block.kind === 'tool' && block.toolCallId === 'call-half',
    );
    expect(tool?.startedAt).toBe(Date.parse(ts(1)));
    expect(tool?.durationMs).toBe(9000);
    expect(tool?.durationSource).toBe('turn');
  });

  it('prefers the spawning frame startedAt over step/turn boundaries for inline subagents', () => {
    const projected = projectMain(emptySnapshot({
      items: [makeTurn('t1', 1, {
        prompt: 'delegate',
        startedAt: ts(0),
        steps: [makeStep('t1.1', 't1', 1, [
          toolFrame('f-agent', 'call-agent', 'AgentRun', {
            state: 'done',
            startedAt: ts(20),
            agentRefs: [{ agentId: 'agent-frame-clock' }],
          }),
        ], { startedAt: ts(10) })],
      })],
    }));
    const card = projected.blocks.find(
      (block): block is SubagentBlock => block.kind === 'subagent' && block.subagentId === 'agent-frame-clock',
    );
    expect(card?.startedAt).toBe(ts(20));
  });

  it('leaves inline subagent timing undefined when only step/turn boundaries exist', () => {
    const projected = projectMain(emptySnapshot({
      items: [makeTurn('t1', 1, {
        prompt: 'delegate',
        startedAt: ts(0),
        steps: [makeStep('t1.1', 't1', 1, [
          toolFrame('f-agent', 'call-agent', 'AgentRun', {
            state: 'done',
            agentRefs: [{ agentId: 'agent-step-clock' }],
          }),
        ], { startedAt: ts(10) })],
      })],
    }));
    const card = projected.blocks.find(
      (block): block is SubagentBlock => block.kind === 'subagent' && block.subagentId === 'agent-step-clock',
    );
    expect(card).toBeDefined();
    expect(card?.startedAt).toBeUndefined();
  });

  it('does not promote snapshot created_at to the execution start time', () => {
    const overlaid = overlaySnapshotSubagentFields(
      [unknownTimingSubagent('agent-y', 'running')],
      [compactSnapshotSubagent({ id: 'agent-y', status: 'running', created_at: ts(5) })],
    );
    const overlaidY = overlaid[0];
    expect(overlaidY?.kind === 'subagent' ? overlaidY.startedAt : 'not-subagent').toBeUndefined();
  });

  it('prefers real frame startedAt/endedAt over step and turn fallbacks', () => {
    const projected = projectMain(emptySnapshot({
      items: [makeTurn('t1', 1, { prompt: 'timed', startedAt: FIXED_AT, durationMs: 9999, steps: [
        makeStep('t1.1', 't1', 1, [toolFrame('f-timed', 'call-timed', 'Read', { state: 'done', startedAt: ts(1), endedAt: '2026-01-01T00:00:03.500Z' })], { startedAt: FIXED_AT }),
      ] })],
    }));
    const tool = projected.blocks.find((block): block is ToolBlock => block.kind === 'tool' && block.toolCallId === 'call-timed');
    expect(tool?.startedAt).toBe(Date.parse(ts(1)));
    expect(tool?.durationMs).toBe(2500);
  });

  it('keeps start/end unknown when the snapshot overlay has no real timestamps either', () => {
    const overlaid = overlaySnapshotSubagentFields(
      [unknownTimingSubagent('agent-x', 'running')],
      [compactSnapshotSubagent({ id: 'agent-x', status: 'running', created_at: '' })],
    );
    expect(overlaid[0]).toMatchObject({ startedAt: undefined, endedAt: undefined });
  });
});

function snapshotWithLaterTurn(snapshot: AgentTranscriptSnapshot): AgentTranscriptSnapshot {
  const source = snapshot.items[0];
  if (source === undefined || source.kind !== 'turn') throw new Error('expected a turn');
  const step = source.steps[0];
  if (step === undefined) throw new Error('expected a step');
  const frame = step.frames[0];
  if (frame === undefined || frame.kind !== 'text') throw new Error('expected a text frame');
  const turn = {
    ...source,
    turnId: 't2',
    ordinal: 2,
    prompt: 'later user message',
    startedAt: '2026-01-01T00:02:00.000Z',
    endedAt: '2026-01-01T00:03:00.000Z',
    steps: [{
      ...step,
      turnId: 't2',
      stepId: 't2.1',
      startedAt: '2026-01-01T00:02:00.000Z',
      endedAt: '2026-01-01T00:03:00.000Z',
      frames: [{ ...frame, frameId: 'asst-later', text: 'later assistant reply' }],
    }],
  };
  return {
    ...snapshot,
    items: [...snapshot.items, turn],
    prompts: [...snapshot.prompts, {
      promptId: 'p-later',
      userMessageId: 'um-later',
      status: 'completed',
      content: [{ type: 'text', text: 'later user message' }],
      createdAt: '2026-01-01T00:02:00.000Z',
      finishedAt: '2026-01-01T00:03:00.000Z',
    }],
  };
}

function applyOpsToSnapshot(
  snapshot: AgentTranscriptSnapshot,
  ops: readonly TranscriptOperation[],
): AgentTranscriptSnapshot {
  const store = new AgentTranscript('main');
  store.apply([{ op: 'reset', agentId: 'main', snapshot }, ...ops]);
  return store.snapshot();
}

describe('external executor turn metadata', () => {
  const execution = {
    executorId: 'grok',
    protocol: 'acp-v1',
    resumeMode: 'resume',
    fidelity: 'degraded',
    losses: ['acp_no_step_boundaries', 'tool_output_summary_only'],
  };

  function snapshotWithExecution(value: unknown): AgentTranscriptSnapshot {
    const base = userTurnSnapshot();
    return emptySnapshot({
      ...base,
      items: base.items.map((item) =>
        item.kind === 'turn' ? ({ ...item, execution: value } as typeof item) : item,
      ),
    });
  }

  it('parses the executor.turn.metadata projection defensively', () => {
    expect(turnExecutionFromItem({ kind: 'turn', execution })).toEqual({
      executorId: 'grok',
      protocol: 'acp-v1',
      resumeMode: 'resume',
      fidelity: 'degraded',
      losses: ['acp_no_step_boundaries', 'tool_output_summary_only'],
    });
    // snake_case REST passthrough is accepted too.
    expect(
      turnExecutionFromItem({
        execution: { executor_id: 'codex', protocol: 'acp-v1', resume_mode: 'new' },
      }),
    ).toMatchObject({ executorId: 'codex', fidelity: 'full', losses: [] });
    // Malformed payloads degrade to "no badge", never break the projection.
    expect(turnExecutionFromItem({ execution: { protocol: 'acp-v1' } })).toBeUndefined();
    expect(turnExecutionFromItem({ execution: 'grok' })).toBeUndefined();
    expect(turnExecutionFromItem({ execution: null })).toBeUndefined();
    expect(turnExecutionFromItem({})).toBeUndefined();
  });

  it('collects turnExecutions keyed by turnId and reuses unchanged entries', () => {
    const first = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      snapshotWithExecution(execution),
    );
    expect(first.turnExecutions['t1']).toEqual({
      executorId: 'grok',
      protocol: 'acp-v1',
      resumeMode: 'resume',
      fidelity: 'degraded',
      losses: ['acp_no_step_boundaries', 'tool_output_summary_only'],
    });

    const second = projectAgentTranscriptView(first, 'main', snapshotWithExecution(execution));
    expect(second.turnExecutions['t1']).toBe(first.turnExecutions['t1']);
  });

  it('drops the entry when the turn loses its execution metadata', () => {
    const first = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      snapshotWithExecution(execution),
    );
    const second = projectAgentTranscriptView(first, 'main', userTurnSnapshot());
    expect(second.turnExecutions['t1']).toBeUndefined();
  });

  it('ignores malformed execution payloads', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      snapshotWithExecution({ executorId: '', protocol: 'acp-v1' }),
    );
    expect(projected.turnExecutions['t1']).toBeUndefined();
  });
});

describe('queued prompt scheduling projection', () => {
  it('projects appendTiming + revision per queued prompt and falls back to agent_idle', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        prompts: [
          {
            promptId: 'p-timed',
            status: 'queued',
            createdAt: FIXED_AT,
            queuePosition: 0,
            appendTiming: 'tasks_done',
            revision: 4,
          },
          { promptId: 'p-plain', status: 'queued', createdAt: FIXED_AT_1, queuePosition: 1 },
        ],
      }),
    );
    expect(projected.queuedPromptIds).toEqual(['p-timed', 'p-plain']);
    expect(projected.queuedPromptMeta['p-timed']).toEqual({ appendTiming: 'tasks_done', revision: 4, queuePosition: 0 });
    expect(projected.queuedPromptMeta['p-plain']).toEqual({ appendTiming: 'agent_idle', revision: undefined, queuePosition: 1 });
    const previews = queuedPromptPreviews(projected);
    expect(previews[0]?.appendTiming).toBe('tasks_done');
    expect(previews[0]?.revision).toBe(4);
    expect(previews[1]?.appendTiming).toBe('agent_idle');
  });

  it('previews scheduled text from queue content without fabricating user bubbles or attachments', () => {
    const content = [{ type: 'text' as const, text: '<cron-fire jobId="job-1"><prompt>Controller self-check\nKeep existing work running.</prompt></cron-fire>' }];
    const prompts = ['scheduled-1', 'scheduled-2'].map((promptId, queuePosition) => ({ promptId, userMessageId: promptId, originKind: 'cron_job' as const, content, status: 'queued' as const, createdAt: FIXED_AT, queuePosition }));
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({ prompts }));
    expect(projected.blocks.filter((block) => block.kind === 'user')).toEqual([]);
    expect(queuedPromptPreviews(projected)).toEqual(prompts.map((prompt) => expect.objectContaining({ promptId: prompt.promptId, originKind: 'cron_job', text: 'Controller self-check\nKeep existing work running.', media: [], content })));
    const settled = projectAgentTranscriptView(projected, 'main', emptySnapshot({ prompts: prompts.map((prompt) => ({ ...prompt, status: 'completed' })) }));
    expect(queuedPromptPreviews(settled)).toEqual([]);
    expect(settled.queuedPromptMeta).toEqual({});
    expect(settled.blocks.filter((block) => block.kind === 'user')).toEqual([]);
  });

  it('shows the media and exact content of an attachment-only queued prompt', () => {
    const content = [{ type: 'image' as const, source: { kind: 'url' as const, url: 'https://example.test/photo.png' } }];
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({ prompts: [{
        promptId: 'p-photo', userMessageId: 'um-photo', status: 'queued',
        createdAt: FIXED_AT, queuePosition: 0, content,
      }] }),
    );
    expect(queuedPromptPreviews(projected)).toEqual([expect.objectContaining({
      promptId: 'p-photo', text: '', content,
      media: [{ kind: 'image', url: 'https://example.test/photo.png', mime: undefined }],
    })]);
  });

  it('excludes accepted steers from queued previews so scheduled prompts keep their own text', () => {
    const cronContent = [{ type: 'text' as const, text: '<cron-fire jobId="job-1"><prompt>Nightly digest</prompt></cron-fire>' }];
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        prompts: [
          {
            promptId: 'msg_now_1',
            userMessageId: 'msg_now_1',
            status: 'queued',
            steerAccepted: true,
            queuePosition: 0,
            createdAt: FIXED_AT,
            content: [{ type: 'text', text: 'Immediate send now text' }],
          },
          {
            promptId: 'scheduled-idle',
            userMessageId: 'scheduled-idle',
            originKind: 'cron_job',
            originDeliveryMode: 'idle',
            status: 'queued',
            queuePosition: 1,
            createdAt: FIXED_AT_1,
            content: cronContent,
          },
        ],
      }),
    );
    expect(projected.queuedPromptIds).toEqual(['scheduled-idle']);
    expect(queuedPromptPreviews(projected)).toEqual([
      expect.objectContaining({
        promptId: 'scheduled-idle',
        originKind: 'cron_job',
        cronDeliveryMode: 'idle',
        text: 'Nightly digest',
      }),
    ]);
  });

  it('keeps queued prompts in compact 0..N-1 coordinates so mergeSessionQueueRows orders C -> D -> switch', () => {
    const replayed = replayAgentWire('main', [
      { type: 'prompt.enqueued', promptId: 'A', userMessageId: 'A', message: { content: [{ type: 'text', text: 'Prompt A' }] }, queueIndex: 0, time: 1_000 },
      { type: 'prompt.enqueued', promptId: 'B', userMessageId: 'B', message: { content: [{ type: 'text', text: 'Prompt B' }] }, queueIndex: 1, time: 1_001 },
      { type: 'prompt.enqueued', promptId: 'C', userMessageId: 'C', message: { content: [{ type: 'text', text: 'Prompt C' }] }, queueIndex: 2, time: 1_002 },
      { type: 'prompt.launch_committed', promptId: 'A', time: 1_003 },
      { type: 'prompt.completed', promptId: 'A', reason: 'completed', time: 1_004 },
      { type: 'prompt.launch_committed', promptId: 'B', time: 1_005 },
      { type: 'prompt.completed', promptId: 'B', reason: 'completed', time: 1_006 },
      { type: 'prompt.enqueued', promptId: 'D', userMessageId: 'D', message: { content: [{ type: 'text', text: 'Prompt D' }] }, queueIndex: 1, time: 1_007 },
      {
        type: 'prompt.model_switch_queued',
        operationId: 'sw-after-d',
        queueIndex: 2,
        entry: { placement: 'queued' },
        receipt: { operationId: 'sw-after-d', state: 'pending', fromModel: 'm1', toModel: 'm2', mode: 'direct' },
        time: 1_008,
      },
    ]);
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', replayed);
    const previews = queuedPromptPreviews(projected);
    expect(previews.map((item) => ({ promptId: item.promptId, queuePosition: item.queuePosition }))).toEqual([
      { promptId: 'C', queuePosition: 0 },
      { promptId: 'D', queuePosition: 1 },
    ]);
    const rows = mergeSessionQueueRows(previews, [
      { operationId: 'sw-after-d', queueIndex: 2 },
    ]);
    expect(rows).toEqual([
      { kind: 'message', promptId: 'C' },
      { kind: 'message', promptId: 'D' },
      { kind: 'modelSwitch', operationId: 'sw-after-d' },
    ]);
  });

  it('synchronously compacts and reorders modelSwitch slots without a new switch event or reconnect', () => {
    const baseRecords = [
      { type: 'prompt.enqueued', promptId: 'A', userMessageId: 'A', message: { content: [{ type: 'text', text: 'Prompt A' }] }, queueIndex: 0, time: 1_000 },
      {
        type: 'prompt.model_switch_queued',
        operationId: 'M',
        queueIndex: 1,
        entry: { placement: 'queued' },
        receipt: { operationId: 'M', state: 'pending', fromModel: 'm1', toModel: 'm2', mode: 'direct' },
        time: 1_001,
      },
      { type: 'prompt.enqueued', promptId: 'B', userMessageId: 'B', message: { content: [{ type: 'text', text: 'Prompt B' }] }, queueIndex: 2, time: 1_002 },
    ];
    const staleSwitchFromWs = { operationId: 'M', queueIndex: 1 };

    const afterRemoveA = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      replayAgentWire('main', [
        ...baseRecords,
        { type: 'prompt.aborted', promptId: 'A', abortedAt: FIXED_AT_1, beforeStart: true, time: 1_003 },
      ]),
    );
    expect(afterRemoveA.queuedPromptIds).toEqual(['B']);
    expect(resolveModelSwitchQueueIndex('M', staleSwitchFromWs.queueIndex, afterRemoveA.queuedPromptMeta)).toBe(0);
    expect(
      mergeSessionQueueRows(queuedPromptPreviews(afterRemoveA), [
        {
          operationId: 'M',
          queueIndex: resolveModelSwitchQueueIndex('M', staleSwitchFromWs.queueIndex, afterRemoveA.queuedPromptMeta),
        },
      ]),
    ).toEqual([
      { kind: 'modelSwitch', operationId: 'M' },
      { kind: 'message', promptId: 'B' },
    ]);

    const afterMoveBAhead = projectAgentTranscriptView(
      afterRemoveA,
      'main',
      replayAgentWire('main', [
        ...baseRecords,
        { type: 'prompt.aborted', promptId: 'A', abortedAt: FIXED_AT_1, beforeStart: true, time: 1_003 },
        {
          type: 'prompt.moved',
          promptId: 'B',
          targetIndex: 0,
          queuedPromptIds: ['B', '\u0000model-switch:M'],
          movedAt: FIXED_AT_2,
          time: 1_004,
        },
      ]),
    );
    expect(resolveModelSwitchQueueIndex('M', staleSwitchFromWs.queueIndex, afterMoveBAhead.queuedPromptMeta)).toBe(1);
    expect(
      mergeSessionQueueRows(queuedPromptPreviews(afterMoveBAhead), [
        {
          operationId: 'M',
          queueIndex: resolveModelSwitchQueueIndex('M', staleSwitchFromWs.queueIndex, afterMoveBAhead.queuedPromptMeta),
        },
      ]),
    ).toEqual([
      { kind: 'message', promptId: 'B' },
      { kind: 'modelSwitch', operationId: 'M' },
    ]);
  });

  it('keeps an accepted queue-mode cron_job prompt visible as held while excluding accepted user steers', () => {
    const cronContent = [{ type: 'text' as const, text: '<cron-fire jobId="job-1"><prompt>Hourly sync</prompt></cron-fire>' }];
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        prompts: [
          {
            promptId: 'user-accepted',
            userMessageId: 'user-accepted',
            status: 'queued',
            steerAccepted: true,
            queuePosition: 0,
            createdAt: FIXED_AT,
            content: [{ type: 'text', text: 'User steer' }],
          },
          {
            promptId: 'cron-accepted',
            userMessageId: 'cron-accepted',
            originKind: 'cron_job',
            originDeliveryMode: 'queue',
            status: 'queued',
            steerAccepted: true,
            queuePosition: 1,
            createdAt: FIXED_AT_1,
            content: cronContent,
          },
        ],
      }),
    );
    expect(projected.queuedPromptIds).toEqual(['cron-accepted']);
    const previews = queuedPromptPreviews(projected);
    expect(previews).toEqual([
      expect.objectContaining({
        promptId: 'cron-accepted',
        originKind: 'cron_job',
        cronDeliveryMode: 'queue',
        steerAccepted: true,
        text: 'Hourly sync',
      }),
    ]);
    expect(isOrdinaryQueueItem(previews[0]!)).toBe(false);
  });

  it('recovers formal text, annotations, and skill invocations in queuedPromptPreviews when a UserBlock is absent or re-id matched', () => {
    const selection = selectionCarryoverPresentation(
      [{ quote: 'Selected line', comment: 'Keep this annotation' }],
      [],
    );
    const annotationContent: Message['content'] = [
      { type: 'text', text: selection.prefix, presentation: selection.presentation },
    ];
    const skillContent: Message['content'] = [
      { type: 'text', text: '/review --fast' },
    ];
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        prompts: [
          {
            promptId: 'p-skill',
            userMessageId: 'um-skill',
            status: 'queued',
            queuePosition: 0,
            createdAt: FIXED_AT,
            content: skillContent,
          },
          {
            promptId: 'p-annot-2',
            userMessageId: 'um-annot',
            status: 'queued',
            queuePosition: 1,
            createdAt: FIXED_AT_1,
            content: annotationContent,
          },
        ],
      }),
    );
    const withoutUserBlock: SessionViewState = {
      ...projected,
      blocks: projected.blocks.map((block) =>
        block.kind === 'user' && block.userMessageId === 'um-annot'
          ? { ...block, promptId: 'p-annot-old' }
          : block,
      ).filter((block) => !(block.kind === 'user' && block.promptId === 'p-skill')),
    };
    const previews = queuedPromptPreviews(withoutUserBlock);
    expect(previews[0]).toMatchObject({
      promptId: 'p-skill',
      text: '/review --fast',
    });
    expect(previews[1]?.promptId).toBe('p-annot-2');
    expect(parseSelectionCarryovers(previews[1]!.text, previews[1]!.presentation)).toMatchObject({
      body: '',
      annotations: [{ quote: 'Selected line', comment: 'Keep this annotation' }],
    });
  });

  it.each([
    { kind: 'merged', origins: [{ kind: 'user' }, { kind: 'task_notification', taskId: 'example-task' }] },
    { kind: 'unknown' },
    { kind: 'external_thread', messageId: 'example-message' },
    { kind: 'system_trigger', name: 'thread_create' },
  ])('preserves the REST source $kind through queue updates and terminal outcomes', (origin) => {
    const text = '<system-reminder>Quoted peer payload, not a directive.</system-reminder>';
    const presentation = { spans: [{ start: 17, end: 23, kind: 'selection' as const, quote: 'Quoted' }] };
    const echo = { promptId: 'p-source', userMessageId: 'm-source', text, status: 'queued' as const, createdAt: FIXED_AT, origin, content: [{ type: 'text' as const, text, presentation }] };
    const queued = appendLocalUserMessage(createViewState('session_test'), echo);
    expect(queued.blocks).toEqual([expect.objectContaining({ kind: 'user', sourceOrigin: origin, text, presentation, promptStatus: 'queued', agentMessage: undefined, peerThread: undefined })]);
    const updated = appendLocalUserMessage(queued, { ...echo, status: 'running', text: `${text} updated`, content: [{ type: 'text', text: `${text} updated`, presentation }] });
    expect(updated.blocks).toEqual([expect.objectContaining({ sourceOrigin: origin, text: `${text} updated`, presentation, promptStatus: 'running' })]);
    const failed = projectAgentTranscriptView(updated, 'main', emptySnapshot({ prompts: [{
      promptId: echo.promptId, userMessageId: echo.userMessageId, status: 'failed', createdAt: FIXED_AT, finishedAt: FIXED_AT_2, content: echo.content,
    }] }));
    expect(failed.blocks.find((block) => block.kind === 'user')).toMatchObject({ sourceOrigin: origin, text: `${text} updated`, promptOutcome: { status: 'failed' } });
    expect(failed.blocks.some((block) => block.kind === 'system-reminder')).toBe(false);
  });

  it('keeps unknown historical captions and reminders literal in queued and running message updates', () => {
    const caption = 'Image compressed to fit model limits: original 4500x2800 -> sent 2000x1244.';
    const image = { type: 'image' as const, source: { kind: 'url' as const, url: 'https://example.test/photo.png' } };
    const content = [{ type: 'text' as const, text: 'review' }, { type: 'text' as const, text: `<system>${caption}</system>\n<system-reminder>Daemon note.</system-reminder>` }, image];
    const literalText = `review\n<system>${caption}</system>\n<system-reminder>Daemon note.</system-reminder>`;
    const echo = (status: 'queued' | 'running', parts = content) => ({
      promptId: 'p-photo', userMessageId: 'um-photo', text: 'review', status, createdAt: FIXED_AT, content: parts,
    });
    let state = appendLocalUserMessage(createViewState('session_test'), echo('queued', [content[0]!, image]));
    for (const status of ['queued', 'queued', 'running'] as const) {
      state = appendLocalUserMessage(state, echo(status));
      expect(state.blocks.filter((block) => block.kind === 'user')).toEqual([
        expect.objectContaining({ text: literalText, promptStatus: status, media: [expect.objectContaining({ kind: 'image' })] }),
      ]);
      expect(state.blocks.filter((block) => block.kind === 'system-reminder')).toEqual([]);
      if (status === 'queued') expect(queuedPromptPreviews(state)[0]).toMatchObject({ text: literalText, content });
    }
    const cleared = appendLocalUserMessage(state, echo('running', [content[0]!, image]));
    expect(cleared.blocks.filter((block) => block.kind === 'system-reminder')).toEqual([]);
    expect(content[1]).toMatchObject({ type: 'text', text: `<system>${caption}</system>\n<system-reminder>Daemon note.</system-reminder>` });
  });

  it('keeps an image-only prompt literal when its caption has no generated origin', () => {
    const caption = 'Image compressed to fit model limits: original 4500x2800 -> sent 2000x1244.';
    const state = appendLocalUserMessage(createViewState('session_test'), {
      promptId: 'p-image', userMessageId: 'um-image', text: '', status: 'running', createdAt: FIXED_AT,
      content: [{ type: 'text', text: `<system>${caption}</system>` }, { type: 'image', source: { kind: 'url', url: 'https://example.test/photo.png' } }],
    });
    expect(state.blocks.find((block) => block.kind === 'user')).toMatchObject({
      text: `<system>${caption}</system>`, media: [expect.objectContaining({ kind: 'image' })],
    });
    expect(state.blocks.find((block) => block.kind === 'system-reminder')).toBeUndefined();
  });

  it('updates exact queued parts even when their projected text and media match, then clears them on launch', () => {
    const image = { type: 'image' as const, source: { kind: 'url' as const, url: 'https://example.test/photo.png' } };
    const initialContent = [{ type: 'text' as const, text: 'review' }, image];
    const replacementContent = [image, { type: 'text' as const, text: 'review' }];
    const echo = (status: 'queued' | 'running', content: typeof initialContent | typeof replacementContent) => ({
      promptId: 'p-photo', userMessageId: 'um-photo', text: 'review', status,
      createdAt: FIXED_AT, content,
    });
    const queued = appendLocalUserMessage(createViewState('session_test'), echo('queued', initialContent));
    const replaced = appendLocalUserMessage(queued, echo('queued', replacementContent));
    expect(queuedPromptPreviews(replaced)[0]?.content).toEqual(replacementContent);
    const running = appendLocalUserMessage(replaced, echo('running', replacementContent));
    expect(running.blocks.find((block): block is UserBlock => block.kind === 'user')?.queuedContent).toBeUndefined();
  });

  it('clears queued attachment parts when a prompt settles without a transcript turn', () => {
    const queued = appendLocalUserMessage(createViewState('session_test'), {
      promptId: 'p-photo', userMessageId: 'um-photo', text: '', status: 'queued', createdAt: FIXED_AT,
      content: [{ type: 'image', source: { kind: 'url', url: 'https://example.test/photo.png' } }],
    });
    const finished = projectAgentTranscriptView(queued, 'main', emptySnapshot({ prompts: [{
      promptId: 'p-photo', userMessageId: 'um-photo', status: 'completed', createdAt: FIXED_AT,
    }] }));
    const user = finished.blocks.find((block): block is UserBlock => block.kind === 'user');
    expect(user).toBeDefined();
    expect(user?.queuedContent).toBeUndefined();
  });

  it('projects and clears the recovery queue hold from transcript meta', () => {
    const held = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({ meta: { promptQueueHold: { reason: 'recovery', count: 2 } } }),
    );
    expect(held.promptQueueHold).toEqual({ reason: 'recovery', count: 2 });
    const released = projectAgentTranscriptView(held, 'main', emptySnapshot());
    expect(released.promptQueueHold).toBeUndefined();
  });

  it('marks the transcript ready only once a snapshot projects, not at shell load', () => {
    const fresh = createViewState('session_test');
    expect(fresh.loaded).toBe(false);
    expect(fresh.transcriptReady).toBe(false);
    const shell = applyTranscriptShell('session_test', {
      as_of_seq: 4,
      epoch: 'e1',
      session,
      messages: { items: [], has_more: false },
      in_flight_turn: null,
      pending_approvals: [],
      pending_questions: [],
    }, fresh);
    expect(shell.loaded).toBe(true);
    expect(shell.transcriptReady).toBe(false);
    const projected = projectAgentTranscriptView(shell, 'main', emptySnapshot());
    expect(projected.transcriptReady).toBe(true);
  });

  it('drops the meta entry once the prompt leaves the queue', () => {
    const queued = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        prompts: [
          { promptId: 'p-timed', status: 'queued', createdAt: FIXED_AT, appendTiming: 'tasks_done', revision: 4 },
        ],
      }),
    );
    const drained = projectAgentTranscriptView(
      queued,
      'main',
      emptySnapshot({
        prompts: [{ promptId: 'p-timed', status: 'running', createdAt: FIXED_AT }],
      }),
    );
    expect(drained.queuedPromptIds).toEqual([]);
    expect(drained.queuedPromptMeta['p-timed']).toBeUndefined();
  });

  it('seeds the meta entry from a local echo so the strip shows the pick before reconcile', () => {
    const state = appendLocalUserMessage(createViewState('session_test'), {
      userMessageId: 'um-timed',
      promptId: 'p-timed',
      text: 'queued with a timing pick',
      createdAt: FIXED_AT,
      status: 'queued',
      appendTiming: 'subagents_done',
    });
    expect(state.queuedPromptMeta['p-timed']).toEqual({ appendTiming: 'subagents_done', revision: undefined });
    const running = appendLocalUserMessage(state, {
      userMessageId: 'um-timed',
      promptId: 'p-timed',
      text: 'queued with a timing pick',
      createdAt: FIXED_AT,
      status: 'running',
    });
    expect(running.queuedPromptMeta['p-timed']).toBeUndefined();
  });

  it('carries goal followUpTiming and controlRevision into the projected snapshot', () => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({
        meta: {
          goal: {
            objective: 'Ship the batch',
            status: 'paused',
            followUpTiming: 'tasks_done',
            controlRevision: 9,
          },
        },
      }),
    );
    expect(projected.goal?.objective).toBe('Ship the batch');
    expect(projected.goal?.status).toBe('paused');
    expect(projected.goal?.followUpTiming).toBe('tasks_done');
    expect(projected.goal?.controlRevision).toBe(9);
  });
});

describe('SendMessage transcript frames', () => {
  function blocks(input: unknown, output: unknown, contentRefs?: ContentRef[], state: 'done' | 'error' = 'done'): Block[] {
    return agentTranscriptToBlocks({ agent_id: 'main', items: [{
      kind: 'turn', turnId: 't1', ordinal: 0, state: 'completed', origin: { kind: 'user' }, steps: [{
        kind: 'step', stepId: 's1', turnId: 't1', ordinal: 0, state: 'completed', frames: [{
          kind: 'tool', frameId: 'f1', toolCallId: 'call', name: 'SendMessage', state, input, output, contentRefs,
        }],
      }],
    }] });
  }

  it('retains a long structured single receipt in both views', () => {
    const output = JSON.stringify({ message_id: 'send:call', delivery: 'delivered', delivered_to: ['user'],
      channels: [{ channel_id: 'internal', status: 'delivered' }, { channel_id: 'im:one', status: 'partial', unsupported: ['video'] }],
      attachments: [{ blob_id: 'blob-1', path: 'example.png', kind: 'image' }, { blob_id: 'blob-2', path: 'example.ogg', kind: 'voice' }],
      detail: 'x'.repeat(1000),
    }, null, 2);
    expect(output.length).toBeGreaterThan(899);
    const process = blocks({ text: 'Attached' }, output);
    const message = process.find((block): block is MessageBlock => block.kind === 'message')!;
    expect(message).toMatchObject({ messageId: 'send:call', status: 'sent', reached: 'here', text: 'Attached' });
    expect(message.attachments.map((attachment) => attachment.kind)).toEqual(['image', 'voice']);
    expect(message.channels?.map((channel) => channel.status)).toEqual(['delivered', 'partial']);
    expect(projectMessageView(process).filter((block) => block.kind === 'message')).toEqual([message]);
  });

  it('projects each batch item in order with independent delivery, media and failure', () => {
    const input = { messages: [{ text: 'first' }, { text: 'second' }, { text: 'third' }] };
    const output = JSON.stringify({ messages: [
      { index: 0, message_id: 'send:call:item:0', delivery: 'delivered', delivered_to: ['user'],
        channels: [{ channel_id: 'internal', status: 'delivered' }, { channel_id: 'im:one', status: 'partial' }],
        attachments: [{ blob_id: 'blob-1', path: 'a.png', kind: 'image' }, { blob_id: 'blob-2', path: 'b.ogg', kind: 'voice' }] },
      { index: 1, message_id: 'send:call:item:1', delivery: 'delivered', delivered_to: ['user'],
        channels: [{ channel_id: 'internal', status: 'delivered' }] },
      { index: 2, message_id: 'send:call:item:2', delivery: 'not_sent', delivered_to: [], detail: 'Cannot route this message.' },
    ] }, null, 2);
    expect(output.length).toBeGreaterThan(899);
    const process = blocks(input, output);
    const messages = process.filter((block): block is MessageBlock => block.kind === 'message');
    expect(messages.map((message) => [message.id, message.messageId, message.status, message.text]))
      .toEqual([['tool-call:message:0', 'send:call:item:0', 'sent', 'first'],
        ['tool-call:message:1', 'send:call:item:1', 'sent', 'second'],
        ['tool-call:message:2', 'send:call:item:2', 'failed', '']]);
    expect(messages[0]?.attachments.map((attachment) => attachment.kind)).toEqual(['image', 'voice']);
    expect(messages[0]?.channels?.map((channel) => channel.status)).toEqual(['delivered', 'partial']);
    expect(messages[2]?.failureDetail).toBe('Cannot route this message.');
    expect(projectMessageView(process).filter((block) => block.kind === 'message')).toEqual(messages);
  });

  it('keeps truncated receipts unconfirmed rather than reporting failure or success', () => {
    const ref: ContentRef = { source: { kind: 'frame', id: 'f1', turnId: 't1', stepId: 's1' },
      path: ['output'], kind: 'text', revision: 'r1', offset: 899, total: 2388 };
    const single = blocks({ text: 'Already sent' }, '{"message_id":"send:call","channels":', [ref]);
    expect(single.find((block) => block.kind === 'message')).toMatchObject({ status: 'pending', text: 'Already sent', messageId: undefined });
    const batch = blocks({ messages: [{ text: 'first' }, { text: 'second' }] }, '{"messages":[{"index":0', [ref]);
    expect(batch.filter((block) => block.kind === 'message').map((block) => block.status)).toEqual(['pending', 'pending']);
    const error = blocks({ text: 'Rejected' }, 'media_unsupported', undefined, 'error');
    expect(error.find((block) => block.kind === 'message')).toMatchObject({ status: 'failed', text: '', failureDetail: 'media_unsupported' });
  });
});

describe('AgentSend delivery receipts', () => {
  const sendTurn = (output: boolean) => ({
    kind: 'turn' as const, turnId: 't1', ordinal: 1, state: 'completed' as const,
    origin: { kind: 'user' as const },
    steps: [{
      kind: 'step' as const, stepId: 't1.1', turnId: 't1', ordinal: 1, state: 'completed' as const,
      frames: ['message-one', 'message-two'].map((messageId) => ({
        kind: 'tool' as const, frameId: messageId, toolCallId: messageId,
        name: 'AgentSend', state: output ? 'done' as const : 'running' as const,
        input: { target: 'worker', message: messageId },
        output: output ? JSON.stringify({ message_id: messageId, status: 'queued', target: { agent_id: 'agent-child' } }) : undefined,
      })),
    }],
  });
  const receipt = (messageId: string, targetAgentId = 'agent-child', status = 'delivered') => ({
    kind: 'marker' as const, markerId: `receipt-${messageId}-${targetAgentId}-${status}`,
    marker: 'agent_message.delivered',
    payload: { type: 'agent_message.delivered', messageId, targetAgentId, status, deliveredAt: FIXED_AT_2 },
  });
  const project = (items: AgentTranscriptSnapshot['items'], previous = createViewState('session_test')) =>
    projectAgentTranscriptView(previous, 'main', emptySnapshot({ items, tasks: [{
      taskId: 'task-child', kind: 'subagent', state: 'running', detached: true,
      agentId: 'agent-child', name: 'worker', outputTail: '',
    }] }));
  const sent = (state: ReturnType<typeof project>) => state.blocks.flatMap((block) =>
    block.kind === 'subagent-event' && block.event === 'sent' ? [block] : []);

  it('updates queued to delivered by exact identity independently for the same target', () => {
    const queued = project([sendTurn(true)]);
    expect(sent(queued).map((block) => block.delivery)).toEqual(['queued', 'queued']);
    const delivered = project([sendTurn(true), receipt('message-one'), receipt('message-two', 'other-agent')], queued);
    expect(sent(delivered).map((block) => [block.messageId, block.delivery])).toEqual([
      ['message-one', 'delivered'], ['message-two', 'queued'],
    ]);
    expect(sent(delivered)[0]).toMatchObject({ deliveredAt: FIXED_AT_2 });
    expect(delivered.blocks.some((block) => block.id.startsWith('agent-marker-receipt'))).toBe(false);
  });

  it('retains a receipt that arrives before the tool result, including duplicate and invalid receipts', () => {
    const early = project([receipt('message-one'), sendTurn(false)]);
    expect(sent(early)[0]?.delivery).toBeUndefined();
    const result = project([receipt('message-one'), sendTurn(true), receipt('message-one'), receipt('message-one', 'agent-child', 'queued')], early);
    expect(sent(result).map((block) => block.delivery)).toEqual(['delivered', 'queued']);
    const lateQueued = project([receipt('message-one'), sendTurn(true)], result);
    expect(sent(lateQueued)[0]?.delivery).toBe('delivered');
  });

  it('restores delivered from a serialized sender snapshot after reload without child transcript state', () => {
    const items = [sendTurn(true), receipt('message-one')];
    const restored = project(JSON.parse(JSON.stringify(items)) as AgentTranscriptSnapshot['items']);
    expect(sent(restored).map((block) => block.delivery)).toEqual(['delivered', 'queued']);
  });
});

describe('durable subagent turn outcomes', () => {
  const parent = applyOpsToSnapshot(emptySnapshot(), spawnChildOps());
  const forestFor = (child: AgentTranscriptSnapshot) => sessionAgentForestFromAgentSnapshots(
    new Map([['main', parent], [CHILD_AGENT_ID, child]]),
  );

  it('keeps a failed turn and its error after replacing live state with a cold wire rebuild', () => {
    const live = replayAgentWire(CHILD_AGENT_ID, childFailureWireRecords);
    const cold = replayAgentWire(CHILD_AGENT_ID, childFailureWireRecords, true);
    const expected = { turnId: 't0', state: 'failed', error: 'Connection closed' };
    expect(forestFor(live).byId[CHILD_AGENT_ID]?.turnOutcome).toMatchObject(expected);
    expect(forestFor(cold).byId[CHILD_AGENT_ID]?.turnOutcome).toMatchObject(expected);
    const fresh = projectAgentTranscriptView(createViewState('session_reopened'), CHILD_AGENT_ID, cold);
    expect(fresh.blocks).toContainEqual(expect.objectContaining({
      id: 'agent-turn-outcome-t0', kind: 'notice', text: 'Connection closed',
      i18n: { key: 'notice.turnFailedDetail', params: { detail: ': Connection closed' } },
    }));
    expect(fresh.turnRetry).toBeUndefined();
  });

  it('retains an earlier failure when a later turn was cancelled', () => {
    const cold = replayAgentWire(CHILD_AGENT_ID, childCancellationWireRecords, true);
    const fresh = projectAgentTranscriptView(createViewState('session_reopened'), CHILD_AGENT_ID, cold);
    expect(forestFor(cold).byId[CHILD_AGENT_ID]?.turnOutcome).toMatchObject({ turnId: 't1', state: 'cancelled' });
    expect(fresh.blocks.filter((block) => block.id.startsWith('agent-turn-outcome-')).map((block) => block.id))
      .toEqual(['agent-turn-outcome-t0', 'agent-turn-outcome-t1']);
    expect(fresh.blocks.find((block) => block.id === 'agent-turn-outcome-t0')).toMatchObject({ text: 'Connection closed' });
  });

  it('recovers a running retry from wire without claiming it still runs after a cold interruption', () => {
    const active = replayAgentWire(CHILD_AGENT_ID, childRetryWireRecords);
    const live = projectAgentTranscriptView(createViewState('session_test'), CHILD_AGENT_ID, active);
    expect(live.turnRetry).toMatchObject({
      failedAttempt: 2,
      maxAttempts: 5,
      errorName: 'APIConnectionError',
      errorMessage: 'Connection closed',
    });
    const reset = projectAgentTranscriptView(createViewState('session_reopened'), CHILD_AGENT_ID, active);
    expect(reset.turnRetry).toEqual(live.turnRetry);
    const interrupted = replayAgentWire(CHILD_AGENT_ID, childRetryWireRecords, true);
    const cold = projectAgentTranscriptView(createViewState('session_reopened'), CHILD_AGENT_ID, interrupted);
    expect(cold.turnRetry).toBeUndefined();
    expect(cold.busy).toBe(false);
    expect(sessionAgentForestFromAgentSnapshots(new Map([[CHILD_AGENT_ID, interrupted]])).byId[CHILD_AGENT_ID])
      .toMatchObject({ status: 'cancelled', busy: false });
    expect(forestFor(interrupted).byId[CHILD_AGENT_ID]?.turnOutcome).toMatchObject({
      state: 'cancelled', lastRetry: { failedAttempt: 2, maxAttempts: 5, errorMessage: 'Connection closed' },
    });
    expect(cold.blocks.find((block) => block.id === 'agent-turn-last-retry-t0')).toMatchObject({
      i18n: { key: 'transcript.lastRetryFailed' },
    });
  });

  it('keeps failed and cancelled roster facts before their child transcript loads', () => {
    const forest = sessionAgentForestFromAgentSnapshots(new Map([['main', emptySnapshot()]]), [
      compactSnapshotSubagent({ id: 'failed-child', status: 'failed', live: false, output_preview: 'Connection closed' }),
      compactSnapshotSubagent({ id: 'cancelled-child', status: 'cancelled', live: false }),
    ]);
    expect(forest.byId['failed-child']).toMatchObject({ status: 'failed', error: 'Connection closed' });
    expect(forest.byId['cancelled-child']).toMatchObject({ status: 'cancelled' });
  });

  it('clears the last turn outcome when the child starts a newer turn', () => {
    const resumed = replayAgentWire(CHILD_AGENT_ID, [
      ...childFailureWireRecords,
      { type: 'turn.prompt', turnId: 1, input: [{ type: 'text', text: 'Continue' }], origin: { kind: 'other' }, time: Date.parse(FIXED_AT) + 5_000 },
    ]);
    expect(forestFor(resumed).byId[CHILD_AGENT_ID]?.turnOutcome).toBeUndefined();
  });
});

describe('resumed agent forest bindings and retained graph reads', () => {
  const roster = compactSnapshotSubagent({
    id: CHILD_AGENT_ID, status: 'running', activity_status: 'running', status_source: 'runtime',
    model: 'example/old', thinking_effort: 'high', live: true,
  });

  it('uses the child committed binding independently of the parent run status and spawn model', () => {
    const parent = applyOpsToSnapshot(emptySnapshot(), spawnChildOps());
    const child = emptySnapshot({ meta: { agent: { model: 'example/new', thinkingEffort: 'xhigh' } } });
    const snapshots = new Map([['main', parent], [CHILD_AGENT_ID, child]]);
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [roster]).byId[CHILD_AGENT_ID])
      .toMatchObject({ model: 'example/new', thinkingEffort: 'xhigh' });
    snapshots.set(CHILD_AGENT_ID, { ...child, meta: { agent: { model: 'example/new', thinkingEffort: 'low' } } });
    expect(sessionAgentForestFromAgentSnapshots(snapshots, [roster]).byId[CHILD_AGENT_ID])
      .toMatchObject({ model: 'example/new', thinkingEffort: 'low' });
  });

  it('does not roll a current roster binding back to a retained cold child binding', () => {
    const snapshots = new Map([
      ['main', applyOpsToSnapshot(emptySnapshot(), spawnChildOps())],
      [CHILD_AGENT_ID, emptySnapshot({ meta: { agent: { model: 'example/old', thinkingEffort: 'high' } } })],
    ]);
    const forest = sessionAgentForestFromAgentSnapshots(snapshots, [
      { ...roster, model: 'example/new', thinking_effort: 'xhigh' },
    ], new Set([CHILD_AGENT_ID]));
    expect(forest.byId[CHILD_AGENT_ID]).toMatchObject({ model: 'example/new', thinkingEffort: 'xhigh' });
  });

  it('reuses retained transcript relation scans without dropping nested nodes or drill-in links', () => {
    let scans = 0;
    const source = applyOpsToSnapshot(emptySnapshot(), spawnChildOps());
    const items = source.items.map((item) => item.kind !== 'turn' ? item : {
      ...item, get steps() { scans += 1; return item.steps; },
    });
    const snapshots = new Map([['main', { ...source, items, meta: { agent: { phase: { kind: 'idle' as const } } } }]]);
    const first = sessionAgentForestFromAgentSnapshots(snapshots);
    const coldScans = scans;
    expect(coldScans).toBeGreaterThan(0);
    const retained = sessionAgentForestFromAgentSnapshots(snapshots);
    expect(retained).toEqual(first);
    expect(retained.byId[CHILD_AGENT_ID]?.parentAgentId).toBe('main');
    expect(retained.byId['main']?.childIds).toContain(CHILD_AGENT_ID);
    expect(scans).toBe(coldScans);
    const nested = applyOpsToSnapshot(emptySnapshot(), spawnChildOps().map((op) =>
      op.op === 'frame.upsert' && op.frame.kind === 'tool'
        ? { ...op, frame: { ...op.frame, agentRefs: [{ agentId: 'nested', role: 'child' as const }] } }
        : op));
    snapshots.set('main', { ...source, items: [...items, ...nested.items], meta: { agent: { phase: { kind: 'idle' } } } });
    expect(sessionAgentForestFromAgentSnapshots(snapshots).byId['nested']?.parentToolCallId).toBe(TOOL_CALL_ID);
    expect(scans).toBe(coldScans);
    snapshots.set('main', { ...source, items: [], tasks: [], meta: { agent: { phase: { kind: 'idle' } } } });
    expect(sessionAgentForestFromAgentSnapshots(snapshots).byId[CHILD_AGENT_ID]).toBeUndefined();
  });

  it('retains the whole query until binding, task, inventory, count or cold ownership changes', () => {
    const query = new SessionAgentForestQuery();
    const child = emptySnapshot({ meta: { agent: { model: 'example/old', thinkingEffort: 'high' } } });
    const parent = applyOpsToSnapshot(emptySnapshot(), spawnChildOps());
    const snapshots = new Map([['main', parent], [CHILD_AGENT_ID, child]]);
    const rows = [roster];
    const first = query.read(snapshots, rows);
    expect(query.read(new Map([...snapshots].map(([id, snap]) => [id, { ...snap }])), rows)).toBe(first);
    const changed = { ...child, meta: { agent: { model: 'example/new', thinkingEffort: 'xhigh' } } };
    snapshots.set(CHILD_AGENT_ID, changed);
    const next = query.read(snapshots, rows);
    expect(next).not.toBe(first);
    expect(next.byId[CHILD_AGENT_ID]).toMatchObject({ model: 'example/new', thinkingEffort: 'xhigh' });
    const cold = query.read(snapshots, rows, new Set([CHILD_AGENT_ID]));
    expect(cold.byId[CHILD_AGENT_ID]?.model).toBe('example/old');
    expect(query.read(snapshots, rows, new Set([CHILD_AGENT_ID]))).toBe(cold);
    snapshots.set(CHILD_AGENT_ID, { ...changed, toolCallCount: 7 });
    expect(query.read(snapshots, rows).byId[CHILD_AGENT_ID]?.toolCallCount).toBe(7);
    snapshots.set('main', { ...parent, tasks: [...parent.tasks, {
      taskId: 'nested-task', kind: 'subagent', agentId: 'nested', state: 'completed',
      detached: false, outputTail: '',
    }] });
    expect(query.read(snapshots, rows).byId['nested']?.parentAgentId).toBe('main');
    snapshots.delete(CHILD_AGENT_ID);
    const afterRemoval = query.read(snapshots, rows);
    expect(afterRemoval.byId[CHILD_AGENT_ID]?.model).toBe('example/old');
    expect(query.read(snapshots, [{ ...roster, model: 'example/latest' }]).byId[CHILD_AGENT_ID]?.model).toBe('example/latest');
  });

  it('expires a refreshing roster lease even when the inputs retain their identities', () => {
    const query = new SessionAgentForestQuery();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const rows = [{ ...roster, refreshing: true, refreshing_until: new Date(now + 10).toISOString() }];
      const snapshots = new Map([['main', emptySnapshot()]]);
      expect(query.read(snapshots, rows).byId[CHILD_AGENT_ID]?.refreshing).toBe(true);
      clock.mockReturnValue(now + 11);
      expect(query.read(snapshots, rows).byId[CHILD_AGENT_ID]?.refreshing).toBeUndefined();
    } finally { clock.mockRestore(); }
  });

  it('invalidates the query when reordered evidence changes a shared child parent', () => {
    const query = new SessionAgentForestQuery();
    const source = (name: string) => emptySnapshot({
      items: [makeTurn('t1', 1, { state: 'running', steps: [
        makeStep('t1.1', 't1', 1, [toolFrame(`tool-${name}`, `tc-${name}`, 'Agent', { state: 'running', agentRefs: [{ agentId: 'shared-child', role: 'child' }] })], { state: 'running' }),
      ] })],
    });
    const a = source('first');
    const b = source('second');
    expect(query.read(new Map([['parent-a', a], ['parent-b', b]])).byId['shared-child']?.parentAgentId).toBe('parent-b');
    expect(query.read(new Map([['parent-b', b], ['parent-a', a]])).byId['shared-child']?.parentAgentId).toBe('parent-a');
  });
});


describe('question history answers', () => {
  const questions = [{ id: 'q1', question: 'Which checks?', options: [
    { id: 'a', label: 'Typecheck' }, { id: 'b', label: 'Visual proof' },
  ] }];

  it('retires a previously visible answered question with no loaded anchor or request time', () => {
    const snapshot = userTurnSnapshot();
    const pendingSnapshot = { ...snapshot, interactions: [{
      interactionId: 'unanchored-question', interactionKind: 'question' as const, state: 'pending' as const,
      toolCallId: 'off-page-tool', origin: { agentId: 'main', turnId: 0 }, request: { questions },
    }] };
    const pending = projectAgentTranscriptView(createViewState('session_test'), 'main', pendingSnapshot);
    expect(pending.blocks.at(-1)).toMatchObject({ id: 'question-unanchored-question', request: { questions } });
    expect(projectAgentTranscriptView(pending, 'main', pendingSnapshot).blocks).toEqual(pending.blocks);
    const answeredSnapshot = { ...pendingSnapshot, interactions: [{
      ...pendingSnapshot.interactions[0]!, state: 'answered' as const, request: undefined,
      response: { answers: { q1: { kind: 'other', text: 'Read the complete appendix.' } }, resolved_at: FIXED_AT_2 },
    }] };
    const answered = projectAgentTranscriptView(pending, 'main', answeredSnapshot);
    expect(answered.blocks.some((block) => block.id === 'question-unanchored-question')).toBe(false);
    const cold = projectAgentTranscriptView(createViewState('session_test'), 'main', answeredSnapshot);
    expect(answered.blocks).toEqual(cold.blocks);
    expect(answeredSnapshot.interactions[0]?.response.answers.q1.text).toBe('Read the complete appendix.');
  });

  it('anchors an answered question to its recorded request time ahead of later messages, including after it sat at the tail', () => {
    const history = snapshotWithLaterTurn(userTurnSnapshot());
    const pendingSnapshot = {
      ...history,
      interactions: [{
        interactionId: 'restored-question', interactionKind: 'question' as const, state: 'pending' as const,
        toolCallId: 'off-page-tool', request: { questions },
      }],
    };
    const pending = projectAgentTranscriptView(createViewState('session_test'), 'main', pendingSnapshot);
    expect(pending.blocks.at(-1)?.id).toBe('question-restored-question');
    const answeredSnapshot = {
      ...history,
      interactions: [{
        ...pendingSnapshot.interactions[0]!, state: 'answered' as const,
        request: { questions, created_at: FIXED_AT },
        response: { answers: { q1: { kind: 'other', text: 'Read the complete appendix.' } }, resolved_at: '2026-01-01T00:05:00.000Z' },
      }],
    };
    const restored = projectAgentTranscriptView(pending, 'main', answeredSnapshot);
    const cold = projectAgentTranscriptView(createViewState('session_test'), 'main', answeredSnapshot);
    for (const view of [restored, cold]) {
      const questionAt = view.blocks.findIndex((block) => block.id === 'question-restored-question');
      const laterAt = view.blocks.findIndex((block) => block.kind === 'user' && block.text === 'later user message');
      expect(questionAt).toBeGreaterThanOrEqual(0);
      expect(laterAt).toBeGreaterThan(questionAt);
      expect(view.blocks[questionAt]).toMatchObject({
        request: { created_at: FIXED_AT },
        outcome: { kind: 'answered', at: '2026-01-01T00:05:00.000Z' },
      });
    }
    expect(restored.blocks.map((block) => block.id)).toEqual(cold.blocks.map((block) => block.id));
  });

  it('keeps a turn-anchored answered question with that turn when a later message follows', () => {
    const history = snapshotWithLaterTurn(userTurnSnapshot());
    const interaction = {
      interactionId: 'turn-question', interactionKind: 'question' as const, state: 'answered' as const,
      origin: { agentId: 'main', turnId: 1 }, request: { questions },
      response: { answers: { q1: { kind: 'other', text: 'Read the complete appendix.' } }, resolved_at: '2026-01-01T00:05:00.000Z' },
    };
    const cold = projectAgentTranscriptView(createViewState('session_test'), 'main', { ...history, interactions: [interaction] });
    const questionAt = cold.blocks.findIndex((block) => block.id === 'question-turn-question');
    const laterAt = cold.blocks.findIndex((block) => block.kind === 'user' && block.text === 'later user message');
    const earlyUser = cold.blocks.findIndex((block) => block.kind === 'user' && block.text === 'canonical user prompt');
    expect(questionAt).toBeGreaterThan(earlyUser);
    expect(laterAt).toBeGreaterThan(questionAt);
    expect(questionAt).toBeLessThan(cold.blocks.length - 1);
  });

  it('keeps answered questions with a loaded tool, turn or recorded request time and their full answers', () => {
    const snapshot = applyOpsToSnapshot(userTurnSnapshot(), spawnChildOps());
    const fullAnswer = 'Read the complete appendix.\nThen run the selected checks.';
    const cases = [
      { toolCallId: TOOL_CALL_ID, request: { questions }, origin: undefined },
      { toolCallId: undefined, request: { questions }, origin: { agentId: 'main', turnId: 1 } },
      { toolCallId: undefined, request: { questions, created_at: FIXED_AT_1 }, origin: undefined },
    ];
    for (const placement of cases) {
      const interaction = { ...placement, interactionId: 'placed-question', interactionKind: 'question' as const, state: 'pending' as const };
      const pending = projectAgentTranscriptView(createViewState('session_test'), 'main', { ...snapshot, interactions: [interaction] });
      const settledSnapshot = { ...snapshot, interactions: [{ ...interaction, state: 'answered' as const,
        response: { answers: { q1: { kind: 'other', text: fullAnswer } }, resolved_at: FIXED_AT_2 },
      }] };
      const settled = projectAgentTranscriptView(pending, 'main', settledSnapshot);
      const block = settled.blocks.find((candidate) => candidate.id === 'question-placed-question');
      expect(block).toMatchObject({ request: { questions }, outcome: { kind: 'answered', answers: { q1: fullAnswer } } });
      expect(projectAgentTranscriptView(createViewState('session_test'), 'main', settledSnapshot).blocks).toEqual(settled.blocks);
      if (placement.toolCallId !== undefined) {
        const toolIndex = settled.blocks.findIndex((candidate) => candidate.kind === 'tool' && candidate.toolCallId === placement.toolCallId);
        expect(settled.blocks[toolIndex + 1]?.id).toBe(block?.id);
      }
    }
  });

  it.each([
    { name: 'saved text keyed by question', answers: { 'Which checks?': 'Typecheck, Visual proof' }, expected: 'Typecheck, Visual proof' },
    { name: 'single click', answers: { q1: { kind: 'single', option_id: 'a' } }, expected: 'Typecheck' },
    { name: 'multiple selections', answers: { q1: { kind: 'multi', option_ids: ['a', 'b'] } }, expected: 'Typecheck, Visual proof' },
    { name: 'selections and a note', answers: { q1: { kind: 'multi_with_other', option_ids: ['b'], other_text: 'Include mobile.' } }, expected: 'Visual proof, Include mobile.' },
    { name: 'free text', answers: { q1: { kind: 'other', text: 'Read the appendix.' } }, expected: 'Read the appendix.' },
  ])('preserves $name across projection and replay', ({ answers, expected }) => {
    const transcript = new AgentTranscript('main');
    transcript.apply([{ op: 'interaction.upsert', interaction: {
      interactionId: 'question-history', interactionKind: 'question', state: 'answered',
      request: { questions, createdAt: FIXED_AT }, response: { answers, resolved_at: FIXED_AT_1 },
    } }]);
    const state = projectAgentTranscriptView(createViewState('session_test'), 'main', transcript.snapshot());
    expect(state.blocks.find((block) => block.kind === 'question')).toMatchObject({
      outcome: { kind: 'answered', at: FIXED_AT_1, answers: { q1: expected } },
    });
    const replay = projectAgentTranscriptView(createViewState('session_test'), 'main', transcript.snapshot());
    expect(replay.blocks).toEqual(state.blocks);
  });

  it.each([undefined, {}, { q1: { kind: 'skipped' } }, { q1: { kind: 'single', option_id: 'missing-option' } }, { q1: true }])('does not invent missing answers from %j', (answers) => {
    const transcript = new AgentTranscript('main');
    transcript.apply([{ op: 'interaction.upsert', interaction: {
      interactionId: 'question-history', interactionKind: 'question', state: 'answered',
      request: { questions, createdAt: FIXED_AT }, response: { answers },
    } }]);
    const state = projectAgentTranscriptView(createViewState('session_test'), 'main', transcript.snapshot());
    const block = state.blocks.find((entry) => entry.kind === 'question');
    expect(block?.kind === 'question' && block.outcome?.kind === 'answered' ? block.outcome.answers : 'wrong state').toBeUndefined();
  });
});

/** A long background question: asked mid-turn, answered while the turn ran on. */
const BACKGROUND_ASKED_AT = '2026-01-01T00:00:02.500Z';
const backgroundQuestions = [{ id: 'q1', question: 'Choose the next step', options: [
  { id: 'a', label: 'Keep going' }, { id: 'b', label: 'Stop' },
] }];

function backgroundQuestionSnapshot(options: { readonly steps: 'full' | 'page-tail'; readonly extraStep?: boolean }): AgentTranscriptSnapshot {
  const steps: TranscriptTurn['steps'] = [
    {
      kind: 'step', stepId: 't1.1', turnId: 't1', ordinal: 1, state: 'completed',
      startedAt: FIXED_AT, endedAt: '2026-01-01T00:00:01.000Z',
      frames: [{ kind: 'text', frameId: 'asst-plan', role: 'assistant', text: 'Planning the long task.' }],
    },
    {
      kind: 'step', stepId: 't1.2', turnId: 't1', ordinal: 2, state: 'completed',
      startedAt: '2026-01-01T00:00:02.000Z', endedAt: '2026-01-01T00:00:03.000Z',
      frames: [{ kind: 'tool', frameId: 'tool-ask-bg', toolCallId: 'tc-ask-bg', name: 'AskUserQuestion', state: 'done',
        input: { questions: backgroundQuestions }, output: 'task_id: question-bg-background',
        startedAt: '2026-01-01T00:00:02.000Z', endedAt: '2026-01-01T00:00:02.400Z' }],
    },
    {
      kind: 'step', stepId: 't1.3', turnId: 't1', ordinal: 3, state: 'completed',
      startedAt: '2026-01-01T00:00:20.000Z', endedAt: '2026-01-01T00:00:26.000Z',
      frames: [{ kind: 'tool', frameId: 'tool-bash-tail', toolCallId: 'tc-bash-tail', name: 'Bash', state: 'done',
        input: { command: 'pnpm test' }, output: 'ok',
        startedAt: '2026-01-01T00:00:20.000Z', endedAt: '2026-01-01T00:00:26.000Z' }],
    },
    {
      kind: 'step', stepId: 't1.4', turnId: 't1', ordinal: 4, state: 'running',
      startedAt: '2026-01-01T00:00:30.000Z',
      frames: [{ kind: 'text', frameId: 'asst-live', role: 'assistant', text: 'Still working through the queue.' }],
    },
    ...(options.extraStep === true ? [{
      kind: 'step' as const, stepId: 't1.5', turnId: 't1', ordinal: 5, state: 'running' as const,
      startedAt: '2026-01-01T00:00:40.000Z',
      frames: [{ kind: 'tool' as const, frameId: 'tool-bash-new', toolCallId: 'tc-bash-new', name: 'Bash',
        state: 'running' as const, input: { command: 'pnpm lint' }, startedAt: '2026-01-01T00:00:40.000Z' }],
    }] : []),
  ];
  const keep = options.steps === 'full' ? steps : steps.filter((step) => step.stepId !== 't1.1' && step.stepId !== 't1.2');
  return emptySnapshot({
    items: [{
      kind: 'turn', turnId: 't1', ordinal: 1, state: 'running',
      origin: { kind: 'user', payload: { promptId: 'p-bg', userMessageId: 'um-bg' } },
      prompt: 'Work the long task.',
      startedAt: FIXED_AT,
      steps: keep,
    }],
    prompts: [{
      promptId: 'p-bg', userMessageId: 'um-bg', status: 'running',
      content: [{ type: 'text', text: 'Work the long task.' }], createdAt: FIXED_AT,
    }],
  });
}

function backgroundQuestion(
  overrides: Partial<AgentTranscriptSnapshot['interactions'][number]>,
): AgentTranscriptSnapshot['interactions'][number] {
  return {
    interactionId: 'question-bg', interactionKind: 'question', toolCallId: 'tc-ask-bg',
    origin: { agentId: 'main', turnId: 1 },
    anchor: { kind: 'tool_call', toolCallId: 'tc-ask-bg' },
    state: 'answered',
    request: { questions: backgroundQuestions, question_id: 'question-bg', created_at: BACKGROUND_ASKED_AT, turn_id: 1, turnId: 1, tool_call_id: 'tc-ask-bg' },
    response: { answers: { q1: { kind: 'other', text: 'Keep going.' } }, resolved_at: '2026-01-01T00:05:00.000Z' },
    ...overrides,
  };
}

function backgroundOrder(snapshot: AgentTranscriptSnapshot): readonly string[] {
  const view = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
  return view.blocks.map((block) => block.kind === 'question' ? `question:${block.outcome?.kind ?? 'pending'}` : block.kind === 'tool' ? `tool:${block.toolCallId}` : block.kind === 'shell' ? `shell:${block.commandId}` : block.kind);
}

describe('background question placement', () => {
  it('keeps a pending question at its recorded moment when its asking step is outside the page', () => {
    const question = backgroundQuestion({ state: 'pending', response: undefined });
    const page = { ...backgroundQuestionSnapshot({ steps: 'page-tail' }), interactions: [question] };
    expect(backgroundOrder(page)).toEqual(['user', 'question:pending', 'shell:tc-bash-tail', 'assistant']);
    const prior = projectAgentTranscriptView(createViewState('session_test'), 'main', page);
    const appended = { ...backgroundQuestionSnapshot({ steps: 'page-tail', extraStep: true }), interactions: [question] };
    const next = projectAgentTranscriptView(prior, 'main', appended);
    expect(next.blocks.findIndex((block) => block.kind === 'question')).toBe(1);
    expect(next.blocks.find((block) => block.kind === 'question')).toMatchObject({ outcome: undefined });
  });

  it('uses a pending question request time instead of a stale slot when its whole turn is outside the page', () => {
    const snapshot = emptySnapshot({
      interactions: [backgroundQuestion({ state: 'pending', response: undefined })],
      items: [{ kind: 'turn', turnId: 't2', ordinal: 2, state: 'running', origin: { kind: 'user' },
        prompt: 'Continue the task.', startedAt: '2026-01-01T00:00:10.000Z', steps: [{
          kind: 'step', stepId: 't2.1', turnId: 't2', ordinal: 1, state: 'running', startedAt: '2026-01-01T00:00:11.000Z',
          frames: [{ kind: 'text', frameId: 'later-turn', role: 'assistant', text: 'Working on the later turn.' }],
        }],
      }],
    });
    const cold = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    expect(cold.blocks.map((block) => block.kind)).toEqual(['question', 'user', 'assistant']);
    const question = cold.blocks[0]!;
    const stale = { ...cold, blocks: [...cold.blocks.slice(1), question] };
    const rebuilt = projectAgentTranscriptView(stale, 'main', snapshot);
    expect(rebuilt.blocks).toEqual(cold.blocks);
    expect(rebuilt.blocks[0]).toMatchObject({ kind: 'question', outcome: undefined });
  });

  it('keeps an answered question at its own moment when the page arrives without its asking step', () => {
    const page = backgroundQuestionSnapshot({ steps: 'page-tail' });
    const view = projectAgentTranscriptView(createViewState('session_test'), 'main', { ...page, interactions: [backgroundQuestion({})] });
    const order = backgroundOrder({ ...page, interactions: [backgroundQuestion({})] });
    // The asking tool is not on this page; the recorded request time still
    // puts the record before the turn's later work instead of behind it.
    expect(order).toEqual(['user', 'question:answered', 'shell:tc-bash-tail', 'assistant']);
    const at = view.blocks.findIndex((block) => block.kind === 'question');
    const live = view.blocks.findIndex((block) => block.kind === 'assistant' && block.text === 'Still working through the queue.');
    expect(at).toBeLessThan(live);
    // A turn that keeps producing work does not drag the record down with it.
    const longer = { ...backgroundQuestionSnapshot({ steps: 'page-tail', extraStep: true }), interactions: [backgroundQuestion({})] };
    const after = projectAgentTranscriptView(view, 'main', longer);
    expect(after.blocks.findIndex((block) => block.kind === 'question')).toBe(at);
  });

  it('sits the answered question on its asking tool when that step is on the page', () => {
    const snapshot = backgroundQuestionSnapshot({ steps: 'full', extraStep: true });
    const order = backgroundOrder({ ...snapshot, interactions: [backgroundQuestion({})] });
    expect(order.slice(0, 4)).toEqual(['user', 'assistant', 'tool:tc-ask-bg', 'question:answered']);
    expect(order.indexOf('question:answered')).toBeLessThan(order.indexOf('shell:tc-bash-tail'));
  });

  it('holds a dismissed question at its own moment too', () => {
    const snapshot = { ...backgroundQuestionSnapshot({ steps: 'page-tail' }), interactions: [backgroundQuestion({
      state: 'dismissed',
      response: { dismissed_at: '2026-01-01T00:06:00.000Z' },
    })] };
    expect(backgroundOrder(snapshot)).toEqual(['user', 'question:dismissed', 'shell:tc-bash-tail', 'assistant']);
  });

  it('places an answered question after the step its anchor names, not after the turn tail', () => {
    const snapshot = backgroundQuestionSnapshot({ steps: 'full', extraStep: true });
    const stepAnchored = backgroundQuestion({
      toolCallId: undefined,
      anchor: { kind: 'step', turnId: '1', stepId: 't1.2' },
      request: { questions: backgroundQuestions, question_id: 'question-bg', turn_id: 1 },
    });
    const order = backgroundOrder({ ...snapshot, interactions: [stepAnchored] });
    expect(order.slice(0, 4)).toEqual(['user', 'assistant', 'tool:tc-ask-bg', 'question:answered']);
    expect(order.indexOf('question:answered')).toBeLessThan(order.indexOf('shell:tc-bash-new'));
  });

  it('keeps a pending question without a recorded moment at the running turn edge so it stays answerable', () => {
    const snapshot = { ...backgroundQuestionSnapshot({ steps: 'page-tail' }), interactions: [backgroundQuestion({
      toolCallId: undefined,
      anchor: undefined,
      state: 'pending',
      request: { questions: backgroundQuestions, question_id: 'question-bg', turn_id: 1 },
      response: undefined,
    })] };
    expect(backgroundOrder(snapshot)).toEqual(['user', 'shell:tc-bash-tail', 'question:pending', 'assistant']);
  });

  it('does not leak settled older-turn questions or approvals into a newer tail window or its bottom', () => {
    const snapshot = emptySnapshot({
      interactions: [
        backgroundQuestion({
          interactionId: 'old-turn-question',
          origin: { agentId: 'main', turnId: 2 },
          request: { questions: backgroundQuestions, question_id: 'old-turn-question', created_at: '2026-01-01T00:00:02.500Z', turn_id: 2 },
        }),
        {
          interactionId: 'old-unanchored-question',
          interactionKind: 'question',
          state: 'answered',
          request: { questions: backgroundQuestions, question_id: 'old-unanchored-question', created_at: '2026-01-01T00:00:04.000Z' },
          response: { answers: { q1: { kind: 'single', option_id: 'a' } }, resolved_at: '2026-01-01T00:00:05.000Z' },
        },
        {
          interactionId: 'old-approval',
          interactionKind: 'approval',
          state: 'approved',
          origin: { agentId: 'main', turnId: 3 },
          request: { approval_id: 'old-approval', tool_name: 'Bash', action: 'pnpm test', created_at: '2026-01-01T00:00:06.000Z', turn_id: 3 },
          response: { decision: 'approved', resolved_at: '2026-01-01T00:00:07.000Z' },
        },
      ],
      items: [{
        kind: 'turn',
        turnId: 't10',
        ordinal: 10,
        state: 'running',
        origin: { kind: 'user' },
        prompt: 'Latest tail prompt',
        startedAt: '2026-01-01T00:10:00.000Z',
        steps: [{
          kind: 'step',
          stepId: 't10.1',
          turnId: 't10',
          ordinal: 1,
          state: 'running',
          frames: [{ kind: 'text', frameId: 'tail-asst', role: 'assistant', text: 'Streaming tail reply' }],
        }],
      }],
    });
    const view = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
    expect(view.blocks.map((block) => block.kind)).toEqual(['user', 'assistant']);
  });

  it('anchors questions above streaming thinking/assistant frames and keeps untimed settled turn questions before the final reply', () => {
    const streamingSnapshot = emptySnapshot({
      interactions: [{
        interactionId: 'q-before-stream',
        interactionKind: 'question',
        state: 'answered',
        request: { questions: backgroundQuestions, question_id: 'q-before-stream', created_at: '2026-01-01T00:00:05.000Z' },
        response: { answers: { q1: { kind: 'single', option_id: 'a' } }, resolved_at: '2026-01-01T00:00:08.000Z' },
      }],
      items: [{
        kind: 'turn',
        turnId: 't1',
        ordinal: 1,
        state: 'running',
        origin: { kind: 'user' },
        prompt: 'Plan and implement.',
        startedAt: '2026-01-01T00:00:00.000Z',
        stepsPartial: true,
        steps: [{
          kind: 'step',
          stepId: 't1.2',
          turnId: 't1',
          ordinal: 2,
          state: 'running',
          startedAt: '2026-01-01T00:00:12.000Z',
          frames: [
            { kind: 'thinking', frameId: 'think-live', text: 'Synthesizing answer.' },
            { kind: 'text', frameId: 'asst-live', role: 'assistant', text: 'Streaming answer.' },
          ],
        }],
      }],
    });
    const streamingView = projectAgentTranscriptView(createViewState('session_test'), 'main', streamingSnapshot);
    expect(streamingView.blocks.map((block) => block.kind)).toEqual(['user', 'question', 'thinking', 'assistant']);

    const untimedSettledSnapshot = emptySnapshot({
      interactions: [{
        interactionId: 'q-offloaded',
        interactionKind: 'question',
        state: 'answered',
        anchor: { kind: 'tool_call', toolCallId: 'tc-cut', turnId: 't1' } as unknown as AgentTranscriptSnapshot['interactions'][number]['anchor'],
        request: undefined,
        response: { answers: { q1: { kind: 'other', text: 'Confirmed.' } } },
      }],
      items: [{
        kind: 'turn',
        turnId: 't1',
        ordinal: 1,
        state: 'completed',
        origin: { kind: 'user' },
        prompt: 'Single turn prompt',
        startedAt: '2026-01-01T00:00:00.000Z',
        endedAt: '2026-01-01T00:00:20.000Z',
        stepsPartial: true,
        steps: [{
          kind: 'step',
          stepId: 't1.2',
          turnId: 't1',
          ordinal: 2,
          state: 'completed',
          startedAt: '2026-01-01T00:00:10.000Z',
          endedAt: '2026-01-01T00:00:20.000Z',
          frames: [{ kind: 'text', frameId: 'asst-final', role: 'assistant', text: 'Final answer.' }],
        }],
      }],
    });
    const untimedView = projectAgentTranscriptView(createViewState('session_test'), 'main', untimedSettledSnapshot);
    expect(untimedView.blocks.map((block) => block.kind)).toEqual(['user', 'question', 'assistant']);
  });

  it('keeps earlier-turn steer delivery markers inside their owning turn and retires cut steers once a newer turn starts', () => {
    const blocks = agentTranscriptToBlocks({
      agent_id: 'main',
      items: [
        {
          kind: 'turn',
          turnId: 't0',
          ordinal: 0,
          state: 'completed',
          startedAt: '2026-01-01T00:00:00.000Z',
          origin: { kind: 'user' },
          prompt: 'Turn zero',
          stepsPartial: true,
          steps: [{
            kind: 'step',
            stepId: 't0.1',
            turnId: 't0',
            ordinal: 1,
            state: 'completed',
            frames: [{ kind: 'text', frameId: 'f0', role: 'assistant', text: 'Turn zero reply' }],
          }],
        },
        {
          kind: 'turn',
          turnId: 't1',
          ordinal: 1,
          state: 'running',
          origin: { kind: 'user' },
          prompt: 'Turn one',
          steps: [{
            kind: 'step',
            stepId: 't1.1',
            turnId: 't1',
            ordinal: 1,
            state: 'running',
            frames: [{ kind: 'text', frameId: 'f1', role: 'assistant', text: 'Turn one streaming' }],
          }],
        },
        {
          kind: 'marker',
          markerId: 'message-delivery:steer-t0',
          marker: 'message.delivery',
          at: '2026-01-01T00:00:03.000Z',
          payload: { messageId: 'steer-t0', text: 'Steer inside turn zero', turnId: 't0', origin: { kind: 'user' } },
        },
      ],
    });
    const steerIdx = blocks.findIndex((block) => block.id === 'user-steer-t0');
    const turnOneIdx = blocks.findIndex((block) => block.id === 'user-agent-turn-t1-prompt');
    expect(steerIdx).toBeGreaterThan(0);
    expect(steerIdx).toBeLessThan(turnOneIdx);

    expect(isSteerDeliveredBeforeCutTail([
      {
        kind: 'turn',
        turnId: 't2',
        ordinal: 2,
        state: 'running',
        startedAt: '2026-01-01T00:01:00.000Z',
        origin: { kind: 'user' },
        steps: [],
      },
    ], '2026-01-01T00:00:10.000Z')).toBe(true);
  });
});

describe('external tool identity in timeline projection', () => {
  it.each(['Bash', 'TodoList', 'WebSearch', 'FetchURL', 'SendMessage', 'AgentRun', 'AgentSend'])('preserves external %s as a tool and its raw package', (name) => {
    const output = { kind: 'external_tool_output', protocol: 'acp-v1', text: 'partial', rawOutput: { message_id: 'message-1', delivered_to: ['peer'] }, content: [{ type: 'terminal', terminalId: 'terminal-1' }] };
    const blocks = agentTranscriptToBlocks({ agent_id: 'main', items: [{
      kind: 'turn', turnId: 't-external', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [{
        kind: 'step', stepId: 's-external', turnId: 't-external', ordinal: 1, state: 'completed', frames: [{
          kind: 'tool', frameId: 'f-external', toolCallId: 'external:session:call', name, state: 'interrupted',
          input: { command: 'echo hi', text: 'hello', to: 'peer', resume: 'peer', target: 'peer' },
          output, display: { kind: 'generic', summary: name },
        }],
      }],
    }] });
    expect(blocks.filter((block) => block.kind === 'shell' || block.kind === 'message' || block.kind === 'subagent-event')).toEqual([]);
    expect(blocks.find((block) => block.kind === 'tool')).toMatchObject({ name, toolCallId: 'external:session:call', status: 'stopped', output, display: { kind: 'generic', summary: name } });
  });

  it('keeps the native Bash shell renderer', () => {
    const blocks = agentTranscriptToBlocks({ agent_id: 'main', items: [{
      kind: 'turn', turnId: 't-native', ordinal: 1, state: 'completed', origin: { kind: 'user' }, steps: [{
        kind: 'step', stepId: 's-native', turnId: 't-native', ordinal: 1, state: 'completed', frames: [{
          kind: 'tool', frameId: 'f-native', toolCallId: 'native-call', name: 'Bash', state: 'done', input: { command: 'echo hi' }, output: 'hi',
        }],
      }],
    }] });
    expect(blocks.find((block) => block.kind === 'shell')).toMatchObject({ commandId: 'native-call', command: 'echo hi', output: 'hi', done: true });
  });
});

describe('scheduled delivery modes in the queue projection', () => {
  const content = [{ type: 'text' as const, text: '<cron-fire jobId="job-1"><prompt>Controller self-check</prompt></cron-fire>' }];
  const previewOf = (promptId: string, originDeliveryMode: 'queue' | 'steer' | 'idle' | undefined) => {
    const projected = projectAgentTranscriptView(
      createViewState('session_test'),
      'main',
      emptySnapshot({ prompts: [{ promptId, userMessageId: promptId, originKind: 'cron_job' as const, originDeliveryMode, content, status: 'queued' as const, createdAt: FIXED_AT, queuePosition: 0 }] }),
    );
    return queuedPromptPreviews(projected)[0]!;
  };

  it('carries the origin mode onto the preview so consumers can tell the three apart', () => {
    expect(previewOf('idle-1', 'idle')).toMatchObject({ cronDeliveryMode: 'idle', originKind: 'cron_job' });
    expect(previewOf('steer-1', 'steer')).toMatchObject({ cronDeliveryMode: 'steer' });
    expect(previewOf('queue-1', 'queue')).toMatchObject({ cronDeliveryMode: 'queue' });
    // A record admitted before modes existed carries none, and must not be
    // given one by projection.
    expect(previewOf('legacy-1', undefined).cronDeliveryMode).toBeUndefined();
  });

  it('counts only user messages and queue-mode jobs as ordinary pending messages', () => {
    // A `queue` job really is in the person's send order, and so is a legacy
    // record that was admitted into it.
    expect(isOrdinaryQueueItem({ promptId: 'user-1', text: 'mine' })).toBe(true);
    expect(isOrdinaryQueueItem(previewOf('queue-1', 'queue'))).toBe(true);
    expect(isOrdinaryQueueItem(previewOf('legacy-1', undefined))).toBe(true);
    // `idle` and `steer` are held ahead of that order and were never queued
    // by the person, so they are not one of their waiting messages.
    expect(isOrdinaryQueueItem(previewOf('idle-1', 'idle'))).toBe(false);
    expect(isOrdinaryQueueItem(previewOf('steer-1', 'steer'))).toBe(false);
  });
});

describe('a finished turn that left nothing to read', () => {
  const tail = (turnId: string, state: TurnTailInfo['state'] = 'completed'): TurnTailInfo => ({
    turnId, state, endedAt: FIXED_AT_1, durationMs: 1_000, ttftMs: undefined, usage: undefined, tokensPerSecond: undefined,
  });
  const view = (
    blocks: readonly Block[],
    options: { executing?: boolean; mainTurnActive?: boolean; tail?: TurnTailInfo } = {},
  ): SessionViewState => ({
    ...applyTranscriptShell('session_test', {
      as_of_seq: 1,
      epoch: 'e1',
      session: { ...session, executing: options.executing, main_turn_active: options.mainTurnActive ?? false },
      messages: { items: [], has_more: false },
      in_flight_turn: null,
      pending_approvals: [],
      pending_questions: [],
    }),
    blocks,
    transcriptReady: true,
    turnTail: options.tail ?? tail('t25'),
  });
  const prompt: UserBlock = { kind: 'user', id: 'user-um25', text: '看一下后台进度', turnId: 't25', createdAt: FIXED_AT };
  const read: ToolBlock = {
    kind: 'tool', id: 'tool-read', toolCallId: 'call-read', name: 'Read', argsText: '{}', args: {}, display: undefined,
    description: undefined, status: 'done', output: 'ok', isError: false, durationMs: 40, durationSource: 'frame',
    progressText: undefined, turnId: 't25',
  };
  const reply: AssistantBlock = {
    kind: 'assistant', id: 'agent-frame-answer', text: '已经看过了。', streaming: false, createdAt: FIXED_AT_1, turnId: 't25',
  };

  it('names the turn and the work still running when the session still executes', () => {
    expect(turnReplyGap(view([prompt, read], { executing: true }))).toEqual({
      turnId: 't25', endedAt: FIXED_AT_1, work: 'running',
    });
  });

  it('settles when nothing is executing', () => {
    expect(turnReplyGap(view([prompt, read], { executing: false }))?.work).toBe('idle');
  });

  it('keeps the background answer unknown for a host that never reports executing', () => {
    expect(turnReplyGap(view([prompt, read]))?.work).toBe('unknown');
    // A window that cannot vouch for live facts does not inherit the last
    // reading either.
    expect(turnReplyGap(view([prompt, read], { executing: false }), { connected: false })?.work).toBe('unknown');
  });

  it('says nothing when the turn left text, media or a message to read', () => {
    expect(turnReplyGap(view([prompt, read, reply], { executing: false }))).toBeUndefined();
    expect(turnReplyGap(view([prompt, { ...reply, text: '', media: [{ kind: 'image', url: 'blob:x' }] }], { executing: false })))
      .toBeUndefined();
    // A SendMessage reaches the timeline as its own speech row, not as the call.
    const sent: MessageBlock = {
      kind: 'message', id: 'message-send', toolCallId: 'call-send', messageId: 'msg_1', origin: 'send_message',
      status: 'sent', text: '在跑', attachments: [], deliveredTo: ['user'], turnId: 't25',
    };
    expect(turnReplyGap(view([prompt, sent], { executing: false }))).toBeUndefined();
  });

  it('does not borrow another turn’s reply for the empty one', () => {
    const earlier: AssistantBlock = { ...reply, id: 'agent-frame-earlier', turnId: 't24' };
    expect(turnReplyGap(view([prompt, earlier], { executing: false }))?.turnId).toBe('t25');
  });

  it('stays quiet for a failure, a stop, or a turn that is still running', () => {
    expect(turnReplyGap(view([prompt, read], { tail: tail('t25', 'failed') }))).toBeUndefined();
    expect(turnReplyGap(view([prompt, read], { tail: tail('t25', 'cancelled') }))).toBeUndefined();
    expect(turnReplyGap(view([prompt, read], { mainTurnActive: true }))).toBeUndefined();
  });

  it('reads a legal tool-only turn as a turn with no reply, not as a failure', () => {
    expect(turnReplyGap(view([prompt, read], { executing: false }))).toMatchObject({ work: 'idle' });
    expect(turnReplyGap(view([prompt, { ...reply, text: '  \n' }], { executing: false }))?.work).toBe('idle');
  });

  it('does not confuse undelivered receipts or historical running tasks with execution', () => {
    const idle = view([prompt], { executing: false });
    expect(turnReplyGap({ ...idle, session: { ...session, executing: false, busy: true } })?.work).toBe('idle');
    const historical = { ...idle, tasks: [{ id: 'old-task', status: 'running' }] };
    expect(turnReplyGap(historical)?.work).toBe('idle');
    expect(turnReplyGap({ ...idle, session: undefined })?.work).toBe('unknown');
  });

  it('suppresses the gap for tool media and normalizes turn ids', () => {
    expect(turnReplyGap(view([prompt, { ...read, media: [{ kind: 'image', url: 'https://example.test/image.png' }] }]))).toBeUndefined();
    expect(turnReplyGap(view([prompt, { ...reply, turnId: '25' }]))).toBeUndefined();
  });

  it('does not flash a gap while a session transcript loads or resynchronizes', () => {
    const ready = view([prompt]);
    for (const patch of [
      { loaded: false }, { transcriptReady: false }, { resyncing: true }, { resyncFailed: true }, { loadError: 'offline' },
    ]) expect(turnReplyGap({ ...ready, ...patch })).toBeUndefined();
  });

  it('waits for unread reply text and turn structure, not unrelated history or tool output', () => {
    const ready = view([prompt]);
    const ref = { source: { kind: 'turn' as const, id: 't25' }, revision: 'r1', path: ['steps'], kind: 'array' as const, offset: 0, total: 1 };
    expect(turnReplyGap({ ...ready, contentRefs: [ref] })).toBeUndefined();
    expect(turnReplyGap({ ...ready, contentRefs: [{ ...ref, path: ['steps', 0, 'frames'] }] })).toBeUndefined();
    expect(turnReplyGap({ ...ready, turnGaps: { t25: { at: 'turn', reason: 'stale' } } })).toBeUndefined();
    expect(turnReplyGap({ ...ready, incompleteTurnIds: ['t25'] })).toBeUndefined();
    expect(turnReplyGap({ ...ready, turnGaps: { t24: { at: 'turn', reason: 'partial' } } })?.work).toBe('unknown');
    const text = { ...ref, source: { kind: 'frame' as const, id: 'answer', turnId: 't25' }, path: ['text'], kind: 'text' as const };
    expect(turnReplyGap({ ...ready, contentRefs: [text] })).toBeUndefined();
    expect(turnReplyGap({ ...ready, contentRefs: [{ ...ref, source: { kind: 'turn', id: 't24' } }] })?.work).toBe('unknown');
    expect(turnReplyGap({ ...ready, contentRefs: [{ ...text, path: ['output'] }] })?.work).toBe('unknown');
  });

  it('drops previous turnTail when a reset replaces the tail with a different turn lacking endedAt', () => {
    const withOldTail = { ...createViewState('session_test'), turnTail: tail('t14') };
    const projected = projectAgentTranscriptView(withOldTail, 'main', emptySnapshot({
      items: [{
        kind: 'turn',
        turnId: 't5',
        ordinal: 5,
        state: 'completed',
        origin: { kind: 'other' },
        stepsPartial: true,
        steps: [{
          kind: 'step',
          stepId: 't5.s37',
          turnId: 't5',
          ordinal: 37,
          state: 'completed',
          startedAt: FIXED_AT,
          endedAt: FIXED_AT_1,
          frames: [{ kind: 'text', frameId: 't5.s37.f', role: 'assistant', text: 'Tail step.' }],
        }],
      }],
    }));
    expect(projected.turnTail).toBeUndefined();
    expect(turnReplyGap(projected)).toBeUndefined();
  });
});

describe('compaction summary, error details, and bounded content sources', () => {
  it('projects compaction markerId, summary, summaryPending, and errorDetails across turn outcomes and notice frames', () => {
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({
      items: [
        {
          kind: 'marker',
          markerId: 'marker-compact-1',
          marker: 'compaction',
          at: FIXED_AT,
          payload: {
            type: 'context.apply_compaction',
            strategy: 'summarize',
            fallbackFrom: 'relay',
            summary: '## Carryover\n- Preserved architecture',
            reasonCodes: ['notes_directives_budget'],
            time: 1000,
          },
          contentRefs: [{
            source: { kind: 'marker', id: 'marker-compact-1' },
            path: ['payload', 'summary'],
            revision: 'r1',
            kind: 'text',
            offset: 36,
            total: 2048,
          }],
        },
        {
          kind: 'turn',
          turnId: 't-fail',
          ordinal: 1,
          state: 'failed',
          origin: { kind: 'user', payload: { promptId: 'p-fail' } },
          prompt: 'Run check',
          startedAt: FIXED_AT,
          endedAt: FIXED_AT_1,
          error: 'Anthropic error: upstream gateway timeout [type=api_error]',
          errorDetails: 'Trace ID: req_99\nRetry exhausted after 3 attempts',
          steps: [{
            kind: 'step',
            stepId: 's-fail',
            turnId: 't-fail',
            ordinal: 1,
            state: 'failed',
            frames: [
              {
                kind: 'notice',
                frameId: 'f-notice-err',
                level: 'error',
                message: 'Provider relay disconnected',
                detail: { code: 'ECONNRESET', endpoint: 'https://example.test/v1' },
              },
              {
                kind: 'text',
                frameId: 'f-sys',
                role: 'user',
                text: 'Bounded trigger prefix',
                origin: { kind: 'system_trigger', name: 'goal_continuation' },
              },
              {
                kind: 'text',
                frameId: 'f-skill',
                role: 'user',
                text: 'Bounded skill body prefix',
                origin: { kind: 'skill_activation', skillName: 'review', trigger: 'auto' },
              },
            ],
          }],
        },
      ],
    }));

    const compaction = projected.blocks.find((block) => block.kind === 'notice' && block.id === 'agent-marker-marker-compact-1');
    expect(compaction).toMatchObject({
      kind: 'notice',
      markerId: 'marker-compact-1',
      summary: '## Carryover\n- Preserved architecture',
      summaryPending: true,
      i18n: { key: 'transcript.marker.compactionFallback' },
    });
    expect(translate('zh', 'transcript.marker.compactionFallback')).toBe('上下文已压缩 · 已生成摘要');
    expect(translate('zh', 'transcript.marker.compactionRescue')).toBe('上下文已压缩 · 已重新开始');
    expect(translate('en', 'transcript.marker.compactionFallback')).toBe('Context compacted · summary generated');
    expect(translate('en', 'transcript.marker.compactionRescue')).toBe('Context compacted · started fresh');

    const frameNotice = projected.blocks.find((block) => block.kind === 'notice' && block.id === 'agent-frame-f-notice-err');
    expect(frameNotice).toMatchObject({
      kind: 'notice',
      tone: 'danger',
      text: 'Provider relay disconnected',
    });
    expect(frameNotice?.kind === 'notice' ? frameNotice.errorDetails : undefined).toContain('ECONNRESET');

    expect(projected.turnTail).toMatchObject({
      turnId: 't-fail',
      state: 'failed',
      error: 'Anthropic error: upstream gateway timeout [type=api_error]',
      errorDetails: 'Trace ID: req_99\nRetry exhausted after 3 attempts',
    });

    const sysBlock = projected.blocks.find((block) => block.kind === 'system');
    expect(sysBlock).toMatchObject({
      kind: 'system',
      variant: 'system_trigger',
      contentSource: { kind: 'frame', id: 'f-sys', turnId: 't-fail', stepId: 's-fail' },
    });
    const skillBlock = projected.blocks.find((block) => block.kind === 'skill');
    expect(skillBlock).toMatchObject({
      kind: 'skill',
      name: 'review',
      contentSource: { kind: 'frame', id: 'f-skill', turnId: 't-fail', stepId: 's-fail' },
    });
  });

  it('leaves a failed turn one failure surface when its error notice repeats the turn error', () => {
    const failure = 'antigravity_safety: The upstream response was blocked by a safety policy.';
    const projected = projectAgentTranscriptView(createViewState('session_test'), 'main', emptySnapshot({
      items: [{
        kind: 'turn',
        turnId: 't-blocked',
        ordinal: 1,
        state: 'failed',
        origin: { kind: 'user', payload: { promptId: 'p-blocked' } },
        prompt: 'Run check',
        startedAt: FIXED_AT,
        endedAt: FIXED_AT_1,
        error: failure,
        steps: [{
          kind: 'step',
          stepId: 's-blocked',
          turnId: 't-blocked',
          ordinal: 1,
          state: 'failed',
          frames: [{ kind: 'notice', frameId: 'f-blocked', level: 'error', message: failure }],
        }],
      }],
    }));
    expect(projected.blocks.some((block) => block.kind === 'notice' && block.id === 'agent-frame-f-blocked')).toBe(false);
    expect(projected.turnTail).toMatchObject({ turnId: 't-blocked', state: 'failed', error: failure });
  });

  it('keeps an earlier failed main turn notice once a later turn owns the turn tail', () => {
    const failure = 'antigravity_safety: The upstream response was blocked by a safety policy.';
    const failed: AgentTranscriptSnapshot['items'][number] = {
      kind: 'turn',
      turnId: 't-blocked',
      ordinal: 1,
      state: 'failed',
      origin: { kind: 'user', payload: { promptId: 'p-blocked' } },
      prompt: 'Run check',
      startedAt: FIXED_AT,
      endedAt: FIXED_AT_1,
      error: failure,
      steps: [{
        kind: 'step',
        stepId: 's-blocked',
        turnId: 't-blocked',
        ordinal: 1,
        state: 'failed',
        frames: [{ kind: 'notice', frameId: 'f-blocked', level: 'error', message: failure }],
      }],
    };
    const next: AgentTranscriptSnapshot['items'][number] = {
      kind: 'turn',
      turnId: 't-next',
      ordinal: 2,
      state: 'completed',
      origin: { kind: 'user', payload: { promptId: 'p-next' } },
      prompt: 'Try again',
      startedAt: FIXED_AT_1,
      endedAt: FIXED_AT_1,
      steps: [],
    };
    const state = createViewState('session_test');
    const tailOnly = projectAgentTranscriptView(state, 'main', emptySnapshot({ items: [failed] }));
    expect(tailOnly.blocks.some((block) => block.id === 'agent-frame-f-blocked')).toBe(false);
    const withNext = projectAgentTranscriptView(state, 'main', emptySnapshot({ items: [failed, next] }));
    expect(withNext.blocks.find((block) => block.id === 'agent-frame-f-blocked')).toMatchObject({
      kind: 'notice', turnId: 't-blocked', tone: 'danger', text: failure,
    });
  });
});

describe('linear transcript projection and running-turn settled step reuse (#11)', () => {
  it('scales block visits linearly with N + M across completed prompts, interactions, subagent events and markers', () => {
    const isoAt = (seconds: number) => new Date(Date.parse(FIXED_AT) + seconds * 1_000).toISOString();

    const buildWindow = (turnCount: number, itemCount: number) => {
      const items: AgentTranscriptSnapshot['items'][number][] = [];
      const prompts: AgentTranscriptSnapshot['prompts'][number][] = [];
      const interactions: AgentTranscriptSnapshot['interactions'][number][] = [];
      const tasks: AgentTranscriptSnapshot['tasks'][number][] = [];

      for (let t = 0; t < turnCount; t += 1) {
        const turnStart = t * 10;
        const turnId = `t${t}`;
        items.push({
          kind: 'turn',
          turnId,
          ordinal: t,
          state: 'completed',
          origin: { kind: 'user', payload: { promptId: `base-p-${t}`, userMessageId: `base-um-${t}` } },
          prompt: `Turn ${t} prompt`,
          startedAt: isoAt(turnStart),
          endedAt: isoAt(turnStart + 8),
          steps: [
            {
              kind: 'step',
              stepId: `${turnId}.s0`,
              turnId,
              ordinal: 0,
              state: 'completed',
              startedAt: isoAt(turnStart + 1),
              endedAt: isoAt(turnStart + 3),
              frames: [
                {
                  kind: 'thinking',
                  frameId: `${turnId}-th`,
                  text: `Thinking for ${turnId}`,
                },
                {
                  kind: 'tool',
                  frameId: `${turnId}-tool`,
                  toolCallId: `tc-${turnId}`,
                  name: 'Read',
                  state: 'done',
                  input: { path: `file-${t}.ts` },
                  output: `contents-${t}`,
                  startedAt: isoAt(turnStart + 2),
                  endedAt: isoAt(turnStart + 3),
                },
              ],
            },
            {
              kind: 'step',
              stepId: `${turnId}.s1`,
              turnId,
              ordinal: 1,
              state: 'completed',
              startedAt: isoAt(turnStart + 4),
              endedAt: isoAt(turnStart + 7),
              frames: [
                {
                  kind: 'text',
                  frameId: `${turnId}-asst`,
                  role: 'assistant',
                  text: `Answer for ${turnId}`,
                },
              ],
            },
          ],
        });
      }

      for (let m = 0; m < itemCount; m += 1) {
        const targetTurn = m % turnCount;
        const turnId = `t${targetTurn}`;
        const turnStart = targetTurn * 10;

        prompts.push({
          promptId: `settled-prompt-${m}`,
          userMessageId: m < turnCount ? `base-um-${m}` : `extra-um-${m}`,
          status: 'completed',
          content: [{ type: 'text', text: m < turnCount ? `Turn ${m} prompt` : `Extra prompt ${m}` }],
          createdAt: isoAt(turnStart),
        });

        if (m % 2 === 0) {
          interactions.push({
            interactionId: `approval-${m}`,
            interactionKind: 'approval',
            state: 'approved',
            toolCallId: `tc-${turnId}`,
            origin: { agentId: 'main', turnId: targetTurn },
            request: {
              approval_id: `approval-${m}`,
              turn_id: targetTurn,
              tool_call_id: `tc-${turnId}`,
              sender: 'Bash',
              action: 'execute',
              description: `Check ${m}`,
              created_at: isoAt(turnStart + 2.5),
            },
            response: { decision: 'approve', resolved_at: isoAt(turnStart + 2.8) },
          });
        } else {
          interactions.push({
            interactionId: `question-${m}`,
            interactionKind: 'question',
            state: 'answered',
            anchor: { kind: 'step', turnId: String(targetTurn), stepId: `${turnId}.s0` },
            origin: { agentId: 'main', turnId: targetTurn },
            request: {
              question_id: `question-${m}`,
              turn_id: targetTurn,
              created_at: isoAt(turnStart + 3.2),
              questions: [{ id: 'q1', question: `Question ${m}?`, options: [{ id: 'o1', label: 'Yes' }] }],
            },
            response: { answers: { q1: { kind: 'single', option_id: 'o1' } }, resolved_at: isoAt(turnStart + 3.5) },
          });
        }

        const subagentId = `child-${m}`;
        const taskId = `subtask-${m}`;
        tasks.push({
          taskId,
          kind: 'subagent',
          agentId: subagentId,
          name: `worker-${m}`,
          state: 'completed',
          detached: true,
          ownerTurnId: targetTurn,
          parentToolCallId: `tc-${turnId}`,
          startedAt: isoAt(turnStart + 2.2),
          endedAt: isoAt(turnStart + 6),
          outputTail: `done-${m}`,
        });
        items.push({
          kind: 'taskref',
          refId: `ref-${taskId}`,
          taskId,
          at: isoAt(turnStart + 2.2),
        });

        items.push({
          kind: 'marker',
          markerId: `marker-${m}`,
          marker: 'plan.revision',
          at: isoAt(turnStart + 5 + (m % 3) * 0.1),
          payload: { turnId },
        });
      }

      return emptySnapshot({ items, prompts, interactions, tasks });
    };

    const measureVisits = (turnCount: number, itemCount: number) => {
      const snapshot = buildWindow(turnCount, itemCount);
      const warm = projectAgentTranscriptView(createViewState('session_test'), 'main', snapshot);
      let prevVisits = 0;
      const instrumentedPreviousBlocks = warm.blocks.map((block) =>
        new Proxy(block, {
          get(target, prop, receiver) {
            if (prop === 'id' || prop === 'kind' || prop === 'turnId' || prop === 'promptId' || prop === 'userMessageId') {
              prevVisits += 1;
            }
            return Reflect.get(target, prop, receiver);
          },
        }),
      );
      let itemReads = 0;
      const instrumentedSnapshot: AgentTranscriptSnapshot = {
        ...snapshot,
        prompts: snapshot.prompts.map((prompt) =>
          new Proxy(prompt, {
            get(target, prop, receiver) {
              if (prop === 'promptId' || prop === 'status') itemReads += 1;
              return Reflect.get(target, prop, receiver);
            },
          }),
        ),
        interactions: snapshot.interactions.map((interaction) =>
          new Proxy(interaction, {
            get(target, prop, receiver) {
              if (prop === 'interactionId' || prop === 'state') itemReads += 1;
              return Reflect.get(target, prop, receiver);
            },
          }),
        ),
      };

      const result = projectAgentTranscriptView(
        { ...warm, blocks: instrumentedPreviousBlocks },
        'main',
        instrumentedSnapshot,
      );
      expect(result.blocks).toEqual(warm.blocks);
      return { prevVisits, itemReads, blockCount: result.blocks.length };
    };

    // Fixed N = 80 turns (~320 base blocks); scale M from 20 to 120 (6x).
    // Under O(N * M), visits over the N blocks would jump ~5-6x; under O(N + M),
    // visits grow linearly with N + M (~2.2x total blocks).
    const smallM = measureVisits(80, 20);
    const largeM = measureVisits(80, 120);
    const sizeRatio = (80 * 4 + 120 * 4) / (80 * 4 + 20 * 4);
    expect(largeM.prevVisits / smallM.prevVisits).toBeLessThan(sizeRatio * 1.5);
    expect(largeM.itemReads / smallM.itemReads).toBeLessThan(6 * 1.5);

    // Also scale N from 40 to 160 (4x) at fixed M = 60 and assert sub-quadratic growth.
    const smallN = measureVisits(40, 60);
    const largeN = measureVisits(160, 60);
    const nSizeRatio = (160 * 4 + 60 * 4) / (40 * 4 + 60 * 4);
    expect(largeN.prevVisits / smallN.prevVisits).toBeLessThan(nSizeRatio * 1.5);
  });

  it('reuses settled steps of a running turn while re-projecting only the active step', () => {
    const settledStepReads = [0, 0, 0, 0];
    let liveStepReads = 0;

    const settledSteps: TranscriptTurn['steps'] = settledStepReads.map((_, idx) => {
      const frames: TranscriptTurn['steps'][number]['frames'] = [
        {
          kind: 'thinking',
          frameId: `s${idx}-thinking`,
          text: `Reasoning in step ${idx}`,
        },
        {
          kind: 'tool',
          frameId: `s${idx}-tool`,
          toolCallId: `tc-s${idx}`,
          name: 'Read',
          state: 'done',
          input: { path: `src/mod-${idx}.ts` },
          output: `export const v${idx} = ${idx};`,
          startedAt: `2026-01-01T00:00:0${idx + 1}.000Z`,
          endedAt: `2026-01-01T00:00:0${idx + 1}.500Z`,
        },
        {
          kind: 'text',
          frameId: `s${idx}-text`,
          role: 'assistant',
          text: `Completed step ${idx}.`,
        },
      ];
      return {
        kind: 'step' as const,
        stepId: `t1.s${idx}`,
        turnId: 't1',
        ordinal: idx,
        state: 'completed' as const,
        startedAt: `2026-01-01T00:00:0${idx + 1}.000Z`,
        endedAt: `2026-01-01T00:00:0${idx + 1}.800Z`,
        get frames() {
          settledStepReads[idx]! += 1;
          return frames;
        },
      };
    });

    const makeLiveStep = (frames: TranscriptTurn['steps'][number]['frames']): TranscriptTurn['steps'][number] => ({
      kind: 'step',
      stepId: 't1.s4',
      turnId: 't1',
      ordinal: 4,
      state: 'running',
      startedAt: '2026-01-01T00:00:10.000Z',
      get frames() {
        liveStepReads += 1;
        return frames;
      },
    });

    const makeRunningTurn = (liveFrames: TranscriptTurn['steps'][number]['frames']): TranscriptTurn => ({
      kind: 'turn',
      turnId: 't1',
      ordinal: 1,
      state: 'running',
      origin: { kind: 'user', payload: { promptId: 'p1', userMessageId: 'um1' } },
      prompt: 'Execute multi-step refactor',
      startedAt: FIXED_AT,
      steps: [...settledSteps, makeLiveStep(liveFrames)],
    });

    const initialFrames: TranscriptTurn['steps'][number]['frames'] = [
      { kind: 'text', frameId: 's4-live-text', role: 'assistant', text: 'Streaming part 1...' },
    ];
    const firstBlocks = agentTranscriptToBlocks({
      agent_id: 'main',
      meta: { agent: { phase: { kind: 'streaming', turnId: 1, stepId: 't1.s4', stream: 'assistant' } } },
      items: [makeRunningTurn(initialFrames)],
    });

    const coldSettledReads = [...settledStepReads];
    const coldLiveReads = liveStepReads;
    for (const count of coldSettledReads) expect(count).toBeGreaterThan(0);
    expect(coldLiveReads).toBeGreaterThan(0);

    // Append a new frame to the running step while keeping the 4 settled step objects identical.
    const updatedFrames: TranscriptTurn['steps'][number]['frames'] = [
      { kind: 'text', frameId: 's4-live-text', role: 'assistant', text: 'Streaming part 1 and 2.' },
      {
        kind: 'tool',
        frameId: 's4-live-tool',
        toolCallId: 'tc-s4',
        name: 'Edit',
        state: 'running',
        input: { path: 'src/index.ts' },
        startedAt: '2026-01-01T00:00:12.000Z',
      },
    ];
    const incrementalBlocks = agentTranscriptToBlocks(
      {
        agent_id: 'main',
        meta: { agent: { phase: { kind: 'running', turnId: 1, stepId: 't1.s4' } } },
        items: [makeRunningTurn(updatedFrames)],
      },
      firstBlocks,
    );

    // Settled steps were NOT re-projected; only the running step was read again.
    expect(settledStepReads).toEqual(coldSettledReads);
    expect(liveStepReads).toBeGreaterThan(coldLiveReads);

    // Output matches a completely fresh projection with freshly cloned step objects.
    const freshTurn: TranscriptTurn = {
      kind: 'turn',
      turnId: 't1',
      ordinal: 1,
      state: 'running',
      origin: { kind: 'user', payload: { promptId: 'p1', userMessageId: 'um1' } },
      prompt: 'Execute multi-step refactor',
      startedAt: FIXED_AT,
      steps: [
        ...settledSteps.map((step) => ({ ...step, frames: [...step.frames] })),
        {
          kind: 'step',
          stepId: 't1.s4',
          turnId: 't1',
          ordinal: 4,
          state: 'running',
          startedAt: '2026-01-01T00:00:10.000Z',
          frames: [...updatedFrames],
        },
      ],
    };
    const freshBlocks = agentTranscriptToBlocks(
      {
        agent_id: 'main',
        meta: { agent: { phase: { kind: 'running', turnId: 1, stepId: 't1.s4' } } },
        items: [freshTurn],
      },
      firstBlocks,
    );
    expect(incrementalBlocks).toEqual(freshBlocks);
  });
});


describe('terminal-facing transcript facts', () => {
  it.each([
    [{ sender: 'Bash', description: 'Running: pwd' }, 'Running: pwd'],
    [{ tool_name: 'Bash', display: { kind: 'command', command: 'pwd' } }, 'pwd'],
    [{ toolName: 'Bash', command: 'pwd' }, 'pwd'],
  ])('projects the approval tool and summary from %j', (request, action) => {
    expect(interactionToBlock({ interactionId: 'approval', interactionKind: 'approval', state: 'pending', request }, 'main'))
      .toMatchObject({ kind: 'approval', request: { tool_name: 'Bash', action } });
  });

  it.each([false, true])('carries origin.via from a user frame even when the turn owns its prompt (turnPrompt=%s)', (turnPrompt) => {
    const via = { client: 'example-terminal', channel: 'terminal' as const };
    const origin = { kind: 'user' as const, via };
    const view = projectAgentTranscriptView(createViewState(session.id), 'main', emptySnapshot({ items: [{
      kind: 'turn', turnId: 't1', ordinal: 1, state: 'running', origin: { kind: 'user', payload: { userMessageId: 'message' } }, prompt: turnPrompt ? 'hello' : undefined, steps: [{
        kind: 'step', stepId: 't1.1', turnId: 't1', ordinal: 1, state: 'running', frames: [{
          kind: 'text', frameId: 'message', role: 'user', text: 'hello', origin,
          part: { partId: 'part', messageId: 'message', revision: 1, provenance: { source: 'engine' } },
        }],
      }],
    }] }));
    expect(view.blocks.find((block) => block.kind === 'user')).toMatchObject({ text: 'hello', via });
  });

  it('adds and retains via when an existing prompt block is updated', () => {
    const input = { userMessageId: 'message', promptId: 'prompt', text: 'hello', createdAt: FIXED_AT, status: 'queued' as const };
    const queued = appendLocalUserMessage(createViewState(session.id), input);
    const via = { client: 'example-terminal', channel: 'terminal' as const };
    const enriched = appendLocalUserMessage(queued, { ...input, origin: { kind: 'user', via } });
    expect(enriched.blocks.find((block) => block.kind === 'user')).toMatchObject({ via });
    const updated = appendLocalUserMessage(enriched, { ...input, text: 'updated', origin: { kind: 'user' } });
    expect(updated.blocks.find((block) => block.kind === 'user')).toMatchObject({ text: 'updated', via });
  });

  it.each([null, {}, { client: '', channel: 'owner' }, { client: 42, channel: 'terminal' }, { client: 'example', channel: 'other' }, 'untrusted'])('omits malformed user provenance %j', (via) => {
    const origin = { kind: 'user' as const, via };
    for (const turnPrompt of [false, true]) {
      const view = projectAgentTranscriptView(createViewState(session.id), 'main', emptySnapshot({ items: [{
        kind: 'turn', turnId: 't1', ordinal: 1, state: 'running', origin: { kind: 'user', payload: { userMessageId: 'message' } }, prompt: turnPrompt ? 'hello' : undefined, steps: [{
          kind: 'step', stepId: 't1.1', turnId: 't1', ordinal: 1, state: 'running', frames: [{
            kind: 'text', frameId: 'message', role: 'user', text: 'hello', origin,
            part: { partId: 'part', messageId: 'message', revision: 1, provenance: { source: 'engine' } },
          }],
        }],
      }] }));
      const user = view.blocks.find((block) => block.kind === 'user');
      expect(user?.kind === 'user' ? user.via : undefined).toBeUndefined();
    }
  });

  it('adopts a changed session binding without retaining its previous context denominator', () => {
    const state = { ...createViewState(session.id), model: 'small', maxContextTokens: 4_000 };
    const next = setSessionRecord(state, { ...session, title: 'New title', agent_config: { model: 'large' } });
    expect(next).toMatchObject({ model: 'large', maxContextTokens: undefined, session: { title: 'New title' } });
  });

  it('preserves contextTokens and maxContextTokens across a cold transcript reset when meta.agent omits them', () => {
    const seeded = {
      ...createViewState(session.id),
      model: 'example/model',
      contextTokens: 48_000,
      maxContextTokens: 200_000,
    };
    const projected = projectAgentTranscriptView(seeded, 'main', emptySnapshot({
      meta: { agent: { model: 'example/model' } },
    }));
    expect(projected.contextTokens).toBe(48_000);
    expect(projected.maxContextTokens).toBe(200_000);
  });

  it('does not clobber positive wire-projected contextTokens when a cold snapshot shell reports fallback zero', () => {
    const wireSeeded = {
      ...createViewState(session.id),
      transcriptReady: true,
      model: 'example/model',
      contextTokens: 64_000,
      maxContextTokens: 200_000,
    };
    const next = applyTranscriptShell(session.id, {
      session,
      as_of_seq: 1,
      epoch: 'cold',
      messages: { items: [], has_more: false },
      pending_approvals: [],
      pending_questions: [],
      in_flight_turn: null,
      context_tokens: 0,
      max_context_tokens: 200_000,
    }, wireSeeded);
    expect(next.contextTokens).toBe(64_000);
    expect(next.maxContextTokens).toBe(200_000);
  });

  it('preserves rich session agent_config, executor_id, and non-zero usage across sparse list polls', () => {
    const richSession = {
      ...session,
      executor_id: 'codex',
      allow_kiki_subagents: true,
      agent_config: {
        model: 'gpt-5-codex',
        profile: 'implementer',
        persona: { id: 'p-1', name: 'Helper', avatarUrl: '/api/personas/p-1/avatar' },
        permission_mode: 'yolo' as const,
        plan_mode: true,
        plan_gate: 'gated' as const,
        execution: {
          version: 1 as const,
          selection: { executor: 'codex', profile: 'implementer' },
          effective: {
            model: 'gpt-5-codex',
            thinking: 'high',
            permission_mode: 'yolo' as const,
            kiki_context: [],
            allow_kiki_subagents: true,
          },
          sources: {},
          generation: 1,
        },
      },
      usage: { ...session.usage, context_tokens: 42_000, context_limit: 200_000, turn_count: 9 },
    };
    const hydrated = setSessionRecord(createViewState(session.id), richSession);
    const sparseListPoll = {
      ...session,
      title: 'Updated title',
      executor_id: undefined,
      agent_config: { model: '' },
      usage: { ...session.usage, context_tokens: 0, context_limit: 0, turn_count: 0 },
    };
    const merged = setSessionRecord(hydrated, sparseListPoll);
    expect(merged.session?.title).toBe('Updated title');
    expect(merged.session?.executor_id).toBe('codex');
    expect(merged.session?.agent_config).toEqual(richSession.agent_config);
    expect(merged.session?.usage).toMatchObject({ context_tokens: 42_000, context_limit: 200_000, turn_count: 9 });
    expect(merged.model).toBe('gpt-5-codex');
    expect(merged.profile).toBe('implementer');
    expect(merged.permissionMode).toBe('yolo');
    expect(merged.planMode).toBe(true);
  });

  it('never rolls back a live transcript model switch (carbon->neon xhigh or neon->carbon high) when a stale Session record or shell arrives', () => {
    const initial = setSessionRecord(createViewState(session.id), {
      ...session,
      agent_config: { model: 'axon-message/gemini-4-carbon' },
    });
    const switchedToNeon = projectAgentTranscriptView(initial, 'main', emptySnapshot({
      meta: { agent: { model: 'axon-message/gemini-4-neon', thinkingEffort: 'xhigh' } },
    }));
    expect(switchedToNeon.model).toBe('axon-message/gemini-4-neon');
    expect(switchedToNeon.thinkingEffort).toBe('xhigh');

    // Stale sidebar/list Session record still reporting pre-switch carbon (with execution=undefined)
    // must NEVER roll state.model back to carbon while keeping thinkingEffort=xhigh.
    const afterStaleRecord = setSessionRecord(switchedToNeon, {
      ...session,
      title: 'Refreshed title',
      agent_config: { model: 'axon-message/gemini-4-carbon' },
    });
    expect(afterStaleRecord.model).toBe('axon-message/gemini-4-neon');
    expect(afterStaleRecord.thinkingEffort).toBe('xhigh');
    expect(afterStaleRecord.session?.agent_config.model).toBe('axon-message/gemini-4-neon');
    expect(afterStaleRecord.session?.title).toBe('Refreshed title');

    // Stale snapshot shell arriving after live transcript switch must also keep neon.
    const afterStaleShell = applyTranscriptShell(session.id, {
      session: { ...session, agent_config: { model: 'axon-message/gemini-4-carbon' } },
      as_of_seq: 5,
      epoch: 'live',
      messages: { items: [], has_more: false },
      pending_approvals: [],
      pending_questions: [],
      in_flight_turn: null,
    }, afterStaleRecord);
    expect(afterStaleShell.model).toBe('axon-message/gemini-4-neon');
    expect(afterStaleShell.thinkingEffort).toBe('xhigh');
    expect(afterStaleShell.session?.agent_config.model).toBe('axon-message/gemini-4-neon');

    // Reverse direction (neon xhigh -> carbon high) also rejects stale execution.effective.thinking='xhigh'.
    const switchedToCarbon = projectAgentTranscriptView(afterStaleShell, 'main', emptySnapshot({
      meta: { agent: { model: 'axon-message/gemini-4-carbon', thinkingEffort: 'high' } },
    }));
    const afterReverseStale = setSessionRecord(switchedToCarbon, {
      ...session,
      agent_config: {
        model: 'axon-message/gemini-4-neon',
        execution: {
          version: 1,
          selection: { executor: 'native' },
          effective: {
            model: 'axon-message/gemini-4-neon',
            thinking: 'xhigh',
            permission_mode: 'manual',
            kiki_context: [],
            allow_kiki_subagents: true,
          },
          sources: {},
          generation: 1,
        },
      },
    });
    expect(afterReverseStale.model).toBe('axon-message/gemini-4-carbon');
    expect(afterReverseStale.thinkingEffort).toBe('high');
    expect(afterReverseStale.session?.agent_config.model).toBe('axon-message/gemini-4-carbon');
  });

  it('clears and switches persona authoritatively without sticking old persona or transcriptModel, and blocks stale list polls from resurrecting it', () => {
    const withPersona = setSessionRecord(createViewState(session.id), {
      ...session,
      agent_config: {
        model: 'persona-a-model',
        profile: 'agent',
        persona: { id: 'nia', name: '妮娅' },
      },
    });
    const withTranscriptModel = projectAgentTranscriptView(withPersona, 'main', emptySnapshot({
      meta: { agent: { model: 'persona-a-model', thinkingEffort: 'high' } },
    }));
    expect(withTranscriptModel.session?.agent_config.persona?.id).toBe('nia');
    expect(withTranscriptModel.model).toBe('persona-a-model');

    // Authoritative clear (persona omitted) drops persona and adopts the new profile/model.
    const cleared = setSessionRecord(withTranscriptModel, {
      ...session,
      agent_config: {
        model: 'regular-model',
        profile: 'reviewer',
      },
    }, { authoritative: true });
    expect(cleared.session?.agent_config.persona).toBeUndefined();
    expect(cleared.session?.agent_config.profile).toBe('reviewer');
    expect(cleared.profile).toBe('reviewer');
    expect(cleared.model).toBe('regular-model');
    expect(cleared.transcriptModel).toBe('regular-model');

    // A stale non-authoritative list poll with preservePersona must not resurrect the cleared persona,
    // while still adopting fresh non-identity fields like title.
    const afterStalePoll = setSessionRecord(cleared, {
      ...session,
      title: 'Renamed title',
      agent_config: {
        model: 'persona-a-model',
        persona: { id: 'nia', name: '妮娅' },
      },
    }, { preservePersona: true });
    expect(afterStalePoll.session?.agent_config.persona).toBeUndefined();
    expect(afterStalePoll.session?.title).toBe('Renamed title');

    // Authoritative switch from regular thread to another persona updates persona and model.
    const switched = setSessionRecord(afterStalePoll, {
      ...session,
      agent_config: {
        model: 'persona-b-model',
        profile: 'agent',
        persona: { id: 'xiao-you', name: '小柚' },
      },
    }, { authoritative: true });
    expect(switched.session?.agent_config.persona?.id).toBe('xiao-you');
    expect(switched.model).toBe('persona-b-model');
    expect(switched.profile).toBe('agent');
  });

  it('preserves checkpoint-projected planMode across partial cold transcript resets while clearing on live exits', () => {
    const coldShell = applyTranscriptShell(session.id, {
      session: {
        ...session,
        agent_config: { ...session.agent_config, plan_mode: true, permission_mode: 'yolo', plan_gate: 'gated' },
      },
      as_of_seq: 1,
      epoch: 'cold:session',
      messages: { items: [], has_more: false },
      pending_approvals: [],
      pending_questions: [],
      in_flight_turn: null,
    });
    expect(coldShell.planMode).toBe(true);
    const partialCold = projectAgentTranscriptView(coldShell, 'main', emptySnapshot({
      hasMoreOlder: true,
      meta: {},
    }), { cold: true });
    expect(partialCold.planMode).toBe(true);
    const liveCleared = projectAgentTranscriptView(partialCold, 'main', emptySnapshot({
      hasMoreOlder: true,
      meta: {},
    }), { cold: false });
    expect(liveCleared.planMode).toBe(false);
  });

  it('projects agent_message.delivered markers into deliveredAgentMessages and counts lost tasks', () => {
    const projected = projectAgentTranscriptView(createViewState(session.id), 'main', emptySnapshot({
      items: [
        {
          kind: 'marker',
          markerId: 'agent_message.delivered:msg-1',
          marker: 'agent_message.delivered',
          at: '2026-01-01T00:00:05.000Z',
          payload: {
            type: 'agent_message.delivered',
            messageId: 'msg-1',
            targetAgentId: 'worker-1',
            status: 'delivered',
            deliveredAt: '2026-01-01T00:00:05.000Z',
          },
        },
      ],
      tasks: [
        {
          taskId: 'task-lost-1',
          kind: 'subagent',
          state: 'lost',
          description: 'Lost child',
          detached: false,
          outputTail: '',
          startedAt: '2026-01-01T00:00:01.000Z',
          endedAt: '2026-01-01T00:00:05.000Z',
        },
      ],
    }));
    expect(projected.deliveredAgentMessages).toEqual({ 'msg-1': '2026-01-01T00:00:05.000Z' });
    expect(projected.lostTaskCount).toBe(1);
  });

  it('deduplicates repeated turn tool calls and hides superseded interrupted/running compaction markers while preserving tail interrupted', () => {
    const duplicated = projectAgentTranscriptView(createViewState(session.id), 'main', emptySnapshot({
      items: [
        {
          kind: 'marker',
          markerId: 'c-stale-interrupted',
          marker: 'compaction',
          at: '2026-01-01T00:00:01.000Z',
          payload: { phase: 'interrupted', source: 'auto' },
        },
        {
          kind: 'turn',
          turnId: 't1',
          ordinal: 1,
          state: 'completed',
          origin: { kind: 'user' },
          promptId: 'p-dedup',
          prompt: 'check release',
          startedAt: '2026-01-01T00:00:02.000Z',
          endedAt: '2026-01-01T00:00:05.000Z',
          steps: [
            {
              kind: 'step',
              stepId: 'step-a',
              turnId: 't1',
              ordinal: 1,
              state: 'completed',
              startedAt: '2026-01-01T00:00:02.000Z',
              frames: [
                { kind: 'text', frameId: 'f-user-dup', role: 'user', text: 'check release', part: { messageId: 'p-dedup', partId: 'p-dedup:0', revision: 1, provenance: { source: 'engine', recordOrdinal: 1 } } },
                { kind: 'tool', frameId: 'step-a.call-1', toolCallId: 'call-1', name: 'Read', state: 'running', input: { path: 'a.json' } },
              ],
            },
            {
              kind: 'step',
              stepId: 'step-b',
              turnId: 't1',
              ordinal: 1,
              state: 'completed',
              startedAt: '2026-01-01T00:00:03.000Z',
              frames: [
                { kind: 'tool', frameId: 'step-b.call-1', toolCallId: 'call-1', name: 'Read', state: 'done', input: { path: 'a.json' }, output: 'ok' },
              ],
            },
          ],
        },
        {
          kind: 'marker',
          markerId: 'c-tail-interrupted',
          marker: 'compaction',
          at: '2026-01-01T00:00:06.000Z',
          payload: { phase: 'interrupted', source: 'auto' },
        },
      ],
    }));
    const userBlocks = duplicated.blocks.filter((b) => b.kind === 'user');
    const toolBlocks = duplicated.blocks.filter((b) => b.kind === 'tool');
    const compactionNotices = duplicated.blocks.filter((b) => b.kind === 'notice' && b.compactionPhase !== undefined);
    expect(userBlocks).toHaveLength(1);
    expect(toolBlocks).toHaveLength(1);
    expect(toolBlocks[0]).toMatchObject({ toolCallId: 'call-1', status: 'done', output: 'ok' });
    expect(compactionNotices).toHaveLength(1);
    expect(compactionNotices[0]).toMatchObject({ id: 'agent-marker-c-tail-interrupted', compactionPhase: 'interrupted' });
  });

  it('excludes historical lost tasks once a subsequent turn completes while keeping fresh post-turn lost tasks', () => {
    const superseded = projectAgentTranscriptView(createViewState(session.id), 'main', emptySnapshot({
      items: [
        {
          kind: 'turn',
          turnId: 't262',
          ordinal: 262,
          state: 'completed',
          origin: { kind: 'user' },
          prompt: 'latest work',
          startedAt: '2026-01-02T00:00:00.000Z',
          endedAt: '2026-01-02T00:02:16.000Z',
          steps: [],
        },
      ],
      tasks: [
        {
          taskId: 'task-old-lost',
          kind: 'subagent',
          state: 'lost',
          description: 'Old lost child from earlier restart',
          detached: false,
          outputTail: '',
          ownerTurnId: 40,
          startedAt: '2026-01-01T00:00:01.000Z',
          endedAt: '2026-01-01T00:05:00.000Z',
        },
        {
          taskId: 'task-old-lost-no-ended',
          kind: 'subagent',
          state: 'lost',
          description: 'Old lost child without endedAt',
          detached: false,
          outputTail: '',
          ownerTurnId: 100,
          startedAt: '2026-01-01T01:00:00.000Z',
        },
      ],
    }));
    expect(superseded.lostTaskCount).toBe(0);

    const freshAfterTurn = projectAgentTranscriptView(createViewState(session.id), 'main', emptySnapshot({
      items: [
        {
          kind: 'turn',
          turnId: 't262',
          ordinal: 262,
          state: 'completed',
          origin: { kind: 'user' },
          prompt: 'spawn background work',
          startedAt: '2026-01-02T00:00:00.000Z',
          endedAt: '2026-01-02T00:01:00.000Z',
          steps: [],
        },
      ],
      tasks: [
        {
          taskId: 'task-fresh-lost',
          kind: 'subagent',
          state: 'lost',
          description: 'Background child lost on restart after turn 262 started',
          detached: true,
          outputTail: '',
          ownerTurnId: 262,
          startedAt: '2026-01-02T00:00:10.000Z',
          endedAt: '2026-01-02T00:03:00.000Z',
        },
      ],
    }));
    expect(freshAfterTurn.lostTaskCount).toBe(1);
  });
});
