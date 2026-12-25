import { describe, expect, it } from 'vitest';

import {
  AgentTranscript,
  NATIVE_TOOL_PROTOCOLS,
  TranscriptFactReducer,
  TranscriptWireAdapter,
  type NativeFact,
  type NativeFactCategory,
  type NativeServerToolUsage,
  type TranscriptAttachment,
  type TranscriptFrame,
  type TranscriptOperation,
  type TranscriptStep,
  type TranscriptWireRecord,
  type TurnId,
  type TurnHeader,
} from '@kiki/transcript';
import { AgentTranscriptLiveAdapter, type LiveAdapterBusEvent } from '../../../../transcript-live/src/liveAdapter';
import {
  readEffectiveMessageNativeFacts,
  serverToolUsageFromFacts,
} from '../../../../agent-core-v2/src/kosong/protocol/nativeTools';
import {
  foldLoopEvent,
  foldLoopEventSilent,
  type LoopRecordedEvent,
} from '../../../../agent-core-v2/src/agent/contextMemory/loopEventFold';
import { reduceContextTranscript } from '../../../../agent-core-v2/src/agent/contextMemory/contextTranscript';
import type { ContextMessage } from '../../../../agent-core-v2/src/agent/contextMemory/types';
import type { ContentPart, Message } from '../../../../agent-core-v2/src/kosong/contract/message';
import {
  isValidContextMessage,
  isValidLoopRecordedEvent,
  validateWireRecordBoundary,
} from '../../../../agent-core-v2/src/wire/recordValidation';

import { projectAgentTranscriptView } from './project';
import {
  createViewState,
  type AssistantBlock,
  type Block,
  type NativeCodeExecutionFact,
  type NativeFact as TypesNativeFact,
  type NativeServerToolUsage as TypesNativeServerToolUsage,
  type NativeSourceCitation,
} from './types';

const TURN_ID = 't1' as TurnId;
const USAGE = { inputOther: 80, output: 30, inputCacheRead: 10, inputCacheCreation: 0 };
const CATEGORIES: readonly NativeFactCategory[] = ['web', 'media', 'code', 'files', 'mcp', 'custom'];

function jsonRoundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function asBusEvent(payload: Record<string, unknown>): LiveAdapterBusEvent {
  return payload as unknown as LiveAdapterBusEvent;
}

function factFor(protocol: (typeof NATIVE_TOOL_PROTOCOLS)[number], category: NativeFactCategory, suffix: string): NativeFact {
  const toolName = category === 'web' ? (suffix.endsWith('1') ? 'web_fetch' : 'web_search')
    : category === 'media' ? 'image_generation'
      : category === 'code' ? 'code_interpreter'
        : category === 'files' ? 'file_search'
          : category === 'mcp' ? 'mcp:docs.search'
            : 'custom_native_action';
  return {
    id: `${protocol}-${category}-${suffix}`,
    protocol,
    category,
    toolName,
    status: 'completed',
    ...(category === 'web' ? { query: `query-${suffix}`, sources: [{ url: `https://example.test/${suffix}`, title: `Doc ${suffix}` }] } : {}),
    ...(category === 'code' ? { codeExecution: { language: 'python', code: 'x = 1', stdout: 'done', outcome: 'ok' } } : {}),
    ...(category === 'files' || category === 'media' ? { fileIds: [`file-${suffix}`] } : {}),
  };
}

interface EndToEndInput {
  readonly message: Message;
  readonly serverToolUsage?: NativeServerToolUsage;
  readonly wireServerToolUsageOverride?: unknown;
  readonly omitLiveServerToolUsage?: boolean;
}

function runEngineLiveVsCold(input: EndToEndInput): {
  readonly coldTranscript: AgentTranscript;
  readonly liveTranscript: AgentTranscript;
  readonly coldStep: TranscriptStep;
  readonly liveStep: TranscriptStep;
} {
  const { message } = input;
  const stepId = 'step-e2e-1';
  const liveFacts = readEffectiveMessageNativeFacts(message);
  const liveServerToolUsage = input.serverToolUsage ?? serverToolUsageFromFacts(liveFacts);

  const stepEnd: Record<string, unknown> = {
    type: 'step.end',
    uuid: stepId,
    turnId: '1',
    step: 1,
    finishReason: 'end_turn',
    usage: USAGE,
    messageId: 'provider-msg-1',
    providerFinishReason: 'completed',
    rawFinishReason: 'stop',
    responsesHostedSearch: message.responsesHostedSearch,
    native: message.native,
    serverToolUsage: input.wireServerToolUsageOverride !== undefined ? input.wireServerToolUsageOverride : input.serverToolUsage,
  };

  const wireRecords: TranscriptWireRecord[] = jsonRoundTrip([
    { type: 'context.append_loop_event', time: 1_000, event: { type: 'step.begin', uuid: stepId, turnId: '1', step: 1 } },
    ...message.content.map((part, index) => ({
      type: 'context.append_loop_event',
      time: 1_050 + index,
      event: { type: 'content.part', uuid: `part-${index}`, stepUuid: stepId, turnId: '1', step: 1, part },
    })),
    { type: 'context.append_loop_event', time: 1_200, event: stepEnd },
  ]);

  const coldTranscript = new AgentTranscript('main');
  const coldReducer = new TranscriptFactReducer(coldTranscript);
  const wireAdapter = new TranscriptWireAdapter('main');
  for (const record of wireRecords) coldReducer.apply(wireAdapter.add(record));

  const liveTranscript = new AgentTranscript('main');
  const liveAdapter = new AgentTranscriptLiveAdapter('main');
  const completed: Record<string, unknown> = {
    type: 'turn.step.completed',
    turnId: 1,
    step: 1,
    stepId,
    usage: USAGE,
    finishReason: 'end_turn',
    providerFinishReason: 'completed',
    rawFinishReason: 'stop',
    providerMessageId: 'provider-msg-1',
    ...(liveFacts.length > 0 ? { nativeFacts: liveFacts } : {}),
    ...(liveServerToolUsage !== undefined && !input.omitLiveServerToolUsage ? { serverToolUsage: liveServerToolUsage } : {}),
  };
  const liveEvents: Record<string, unknown>[] = [
    { type: 'turn.step.started', turnId: 1, step: 1, stepId },
    ...message.content.map((part, index) => ({
      type: 'assistant.delta',
      turnId: 1,
      step: 1,
      stepId,
      partId: `part-${index}`,
      delta: part.type === 'text' ? part.text : '',
      part,
    })),
    completed,
  ];
  for (const event of liveEvents) liveTranscript.apply(liveAdapter.map(asBusEvent(jsonRoundTrip(event))));

  const coldStep = coldTranscript.getTurn(TURN_ID)?.steps.find((step) => step.stepId === stepId);
  const liveStep = liveTranscript.getTurn(TURN_ID)?.steps.find((step) => step.stepId === stepId);
  if (coldStep === undefined || liveStep === undefined) throw new Error('expected projected step missing');
  return { coldTranscript, liveTranscript, coldStep, liveStep };
}

describe('cold wire replay and live event projection parity via engine native facts', () => {
  it('produces identical nativeFacts and serverToolUsage across all 3 protocols and 6 categories', () => {
    for (const protocol of NATIVE_TOOL_PROTOCOLS) {
      for (const category of CATEGORIES) {
        const facts: readonly NativeFact[] = [
          factFor(protocol, category, '1'),
          { ...factFor(protocol, category, '2'), status: category === 'mcp' ? 'incomplete' : 'completed' },
        ];
        const message: Message = {
          role: 'assistant',
          content: category === 'media' ? [] : [{ type: 'text', text: `Answer for ${protocol} ${category}` }],
          toolCalls: [],
          native: { facts },
        };
        const { coldStep, liveStep } = runEngineLiveVsCold({ message });
        expect(coldStep.nativeFacts).toStrictEqual(facts);
        expect(liveStep.nativeFacts).toStrictEqual(facts);
        expect(coldStep.nativeFacts).toStrictEqual(liveStep.nativeFacts);
        const expectedUsage = serverToolUsageFromFacts(facts);
        expect(coldStep.serverToolUsage).toStrictEqual(expectedUsage);
        expect(liveStep.serverToolUsage).toStrictEqual(expectedUsage);
      }
    }
  });

  it('derives matching usage on live when serverToolUsage is omitted on both event and wire record', () => {
    const facts = [factFor('anthropic', 'code', '1'), factFor('anthropic', 'web', '2')];
    const message: Message = { role: 'assistant', content: [], toolCalls: [], native: { facts } };
    const { coldStep, liveStep } = runEngineLiveVsCold({ message });
    expect(coldStep.nativeFacts).toStrictEqual(facts);
    expect(liveStep.nativeFacts).toStrictEqual(facts);
    expect(coldStep.serverToolUsage).toStrictEqual(liveStep.serverToolUsage);
    expect(liveStep.serverToolUsage).toStrictEqual(serverToolUsageFromFacts(facts));
  });

  it('synthesizes identical nativeFacts from legacy responsesHostedSearch in cold wire and live TurnStepCompleted', () => {
    const responsesHostedSearch: NonNullable<Message['responsesHostedSearch']> = [
      {
        origin: 'legacy-origin',
        call: {
          id: 'legacy-ws-1',
          type: 'web_search_call',
          status: 'completed',
          action: {
            type: 'search',
            query: 'native search parity',
            queries: ['native search parity'],
            sources: [{ url: 'https://example.test/legacy', title: 'Legacy' }],
          },
        },
      },
      {
        origin: 'legacy-origin',
        call: { type: 'web_search_call', id: 'legacy-ws-2', status: 'in_progress', action: { type: 'open_page', url: 'https://example.test/page' } },
      },
    ];
    const message: Message = {
      role: 'assistant',
      content: [{ type: 'text', text: 'Legacy answer' }],
      toolCalls: [],
      responsesHostedSearch,
    };
    const { coldStep, liveStep } = runEngineLiveVsCold({ message });
    expect(liveStep.nativeFacts).toStrictEqual(readEffectiveMessageNativeFacts(message).map((fact) => {
      const clean: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(fact)) if (value !== undefined) clean[key] = value;
      return clean;
    }));
    expect(coldStep.nativeFacts).toStrictEqual(liveStep.nativeFacts);
    expect(coldStep.nativeFacts).toStrictEqual([
      {
        id: 'legacy-ws-1',
        protocol: 'openai_responses',
        category: 'web',
        toolName: 'web_search',
        status: 'completed',
        query: 'native search parity',
        queries: ['native search parity'],
        sources: [{ url: 'https://example.test/legacy' }],
      },
      {
        id: 'legacy-ws-2',
        protocol: 'openai_responses',
        category: 'web',
        toolName: 'web_search',
        status: 'incomplete',
        sources: [{ url: 'https://example.test/page' }],
      },
    ]);
    expect(coldStep.serverToolUsage).toStrictEqual(liveStep.serverToolUsage);
    expect(liveStep.serverToolUsage).toStrictEqual({ webSearchCalls: 2 });
  });

  it('keeps nativeFacts and serverToolUsage identical when facts coexist with explicit provider usage', () => {
    const facts = [factFor('google-genai', 'web', 'x'), factFor('google-genai', 'mcp', 'y')];
    const explicit: NativeServerToolUsage = { webSearchCalls: 11, mcpCalls: 4, otherCalls: 1 };
    const message: Message = { role: 'assistant', content: [], toolCalls: [], native: { facts } };
    const { coldStep, liveStep } = runEngineLiveVsCold({ message, serverToolUsage: explicit });
    expect(coldStep.nativeFacts).toStrictEqual(facts);
    expect(liveStep.nativeFacts).toStrictEqual(facts);
    expect(coldStep.serverToolUsage).toStrictEqual(explicit);
    expect(liveStep.serverToolUsage).toStrictEqual(explicit);
  });
});

function textFrame(frameId: string, text: string, attachmentIds?: readonly string[]): TranscriptFrame {
  return {
    kind: 'text',
    frameId,
    role: 'assistant',
    text,
    ...(attachmentIds !== undefined ? { attachmentIds } : {}),
  };
}

function thinkingFrame(frameId: string, text: string): TranscriptFrame {
  return { kind: 'thinking', frameId, text };
}

function makeStep(
  stepId: string,
  ordinal: number,
  frames: readonly TranscriptFrame[],
  extra: { readonly nativeFacts?: readonly NativeFact[]; readonly serverToolUsage?: NativeServerToolUsage } = {},
): TranscriptStep {
  return {
    kind: 'step',
    stepId,
    turnId: TURN_ID,
    ordinal,
    state: 'completed',
    frames: [...frames],
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:05.000Z',
    ...extra,
  };
}

function buildTurnSnapshot(
  steps: readonly TranscriptStep[],
  attachments: readonly TranscriptAttachment[] = [],
  turnState: 'running' | 'completed' = 'completed',
) {
  const transcript = new AgentTranscript('main');
  for (const attachment of attachments) {
    transcript.apply([{ op: 'attachment.upsert', attachment }]);
  }
  const header: TurnHeader = {
    kind: 'turn',
    turnId: TURN_ID,
    ordinal: 1,
    state: turnState,
    origin: { kind: 'user' },
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: turnState === 'completed' ? '2026-01-01T00:01:00.000Z' : undefined,
  };
  const ops: TranscriptOperation[] = [{ op: 'turn.upsert', turn: header }];
  for (const step of steps) {
    const { frames, ...stepHeader } = step;
    ops.push({ op: 'step.upsert', turnId: TURN_ID, step: stepHeader });
    for (const frame of frames) ops.push({ op: 'frame.upsert', turnId: TURN_ID, stepId: step.stepId, frame });
  }
  transcript.apply(ops);
  return transcript.snapshot();
}

function projectBlocks(
  steps: readonly TranscriptStep[],
  attachments: readonly TranscriptAttachment[] = [],
  turnState: 'running' | 'completed' = 'completed',
) {
  const snapshot = buildTurnSnapshot(steps, attachments, turnState);
  return projectAgentTranscriptView(createViewState('session-native-test'), 'main', snapshot).blocks;
}

function assistantBlocksOf(blocks: readonly Block[]): AssistantBlock[] {
  return blocks.filter((block): block is AssistantBlock => block.kind === 'assistant');
}

describe('session-core projectAgentTranscriptView nativeFacts and serverToolUsage on AssistantBlock', () => {
  it('re-exports the native contract types from transcript types.ts', () => {
    const source: NativeSourceCitation = { url: 'https://example.test/type', title: 'Type' };
    const code: NativeCodeExecutionFact = { language: 'ts', stdout: 'ok' };
    const fact: TypesNativeFact = { protocol: 'openai_responses', category: 'code', toolName: 'code_interpreter', status: 'completed', codeExecution: code };
    const usage: TypesNativeServerToolUsage = { codeExecutionCalls: 1 };
    expect(fact.codeExecution).toEqual(code);
    expect(source.url).toBe('https://example.test/type');
    expect(usage.codeExecutionCalls).toBe(1);
  });

  it('attaches nativeFacts and serverToolUsage to a single text AssistantBlock', () => {
    const facts = [factFor('openai_responses', 'web', '1')];
    const usage: NativeServerToolUsage = { webSearchCalls: 3 };
    const blocks = projectBlocks([makeStep('s1', 1, [textFrame('f1', 'Single reply')], { nativeFacts: facts, serverToolUsage: usage })]);
    const assistants = assistantBlocksOf(blocks);
    expect(assistants).toHaveLength(1);
    expect(assistants[0]?.text).toBe('Single reply');
    expect(assistants[0]?.nativeFacts).toStrictEqual(facts);
    expect(assistants[0]?.serverToolUsage).toStrictEqual(usage);
  });

  it('attaches nativeFacts and serverToolUsage only once on the last AssistantBlock of a multi-frame step', () => {
    const facts = [factFor('anthropic', 'code', '1')];
    const usage: NativeServerToolUsage = { codeExecutionCalls: 2 };
    const blocks = projectBlocks([
      makeStep('s1', 1, [
        thinkingFrame('th1', 'plan'),
        textFrame('f1', 'first part'),
        textFrame('f2', 'second part'),
        textFrame('f3', 'final part'),
      ], { nativeFacts: facts, serverToolUsage: usage }),
    ]);
    const assistants = assistantBlocksOf(blocks);
    expect(assistants.map((block) => block.text)).toEqual(['first part', 'second part', 'final part']);
    expect(assistants[0] && 'nativeFacts' in assistants[0]).toBe(false);
    expect(assistants[1] && 'nativeFacts' in assistants[1]).toBe(false);
    expect(assistants[0] && 'serverToolUsage' in assistants[0]).toBe(false);
    expect(assistants[2]?.nativeFacts).toStrictEqual(facts);
    expect(assistants[2]?.serverToolUsage).toStrictEqual(usage);
    expect(assistants.filter((block) => block.nativeFacts !== undefined)).toHaveLength(1);
  });

  it('keeps nativeFacts scoped to their own step across multiple steps in one turn', () => {
    const facts1 = [factFor('openai_responses', 'web', '1')];
    const facts2 = [factFor('google-genai', 'files', '2')];
    const blocks = projectBlocks([
      makeStep('s1', 1, [textFrame('a1', 's1-a'), textFrame('a2', 's1-b')], { nativeFacts: facts1, serverToolUsage: { webSearchCalls: 1 } }),
      makeStep('s2', 2, [textFrame('b1', 's2-only')], { nativeFacts: facts2, serverToolUsage: { fileSearchCalls: 1 } }),
      makeStep('s3', 3, [textFrame('c1', 's3-plain')]),
    ]);
    const assistants = assistantBlocksOf(blocks);
    expect(assistants.map((block) => block.text)).toEqual(['s1-a', 's1-b', 's2-only', 's3-plain']);
    expect('nativeFacts' in assistants[0]!).toBe(false);
    expect(assistants[1]?.nativeFacts).toStrictEqual(facts1);
    expect(assistants[2]?.nativeFacts).toStrictEqual(facts2);
    expect('nativeFacts' in assistants[3]!).toBe(false);
    expect('serverToolUsage' in assistants[3]!).toBe(false);
  });

  it.each([
    { label: 'zero frames', frames: [] as readonly TranscriptFrame[] },
    { label: 'thinking-only frames', frames: [thinkingFrame('only-th', 'internal thought')] as readonly TranscriptFrame[] },
    { label: 'vacuous whitespace text frames', frames: [textFrame('vac-t', '   ')] as readonly TranscriptFrame[] },
  ])('emits a clean stable AssistantBlock for a native-fact-only step with $label', ({ frames }) => {
    const facts = [factFor('openai_responses', 'web', '9')];
    const usage: NativeServerToolUsage = { webSearchCalls: 1 };
    const blocks = projectBlocks([
      makeStep('s-native-only', 1, frames, { nativeFacts: facts, serverToolUsage: usage }),
    ]);
    const assistants = assistantBlocksOf(blocks);
    expect(assistants).toHaveLength(1);
    const block = assistants[0]!;
    expect(block.kind).toBe('assistant');
    expect(block.text).toBe('');
    expect(block.nativeFacts).toStrictEqual(facts);
    expect(block.serverToolUsage).toStrictEqual(usage);
    expect(block.stepId).toBe('s-native-only');
    expect(block.turnId).toBe(TURN_ID);
    expect(block.streaming).toBe(false);
    expect(typeof block.id).toBe('string');
    expect(block.id.length).toBeGreaterThan(0);
    expect(blocks.filter((entry) => entry.kind === 'thinking')).toHaveLength(
      frames.some((frame) => frame.kind === 'thinking') ? 1 : 0,
    );
  });

  it('does not emit a synthetic block when nativeFacts is empty or absent and step has no frames', () => {
    const emptyBlocks = projectBlocks([makeStep('s-empty-arr', 1, [], { nativeFacts: [] })]);
    expect(assistantBlocksOf(emptyBlocks)).toHaveLength(0);
    const noFactsBlocks = projectBlocks([makeStep('s-no-facts', 1, [textFrame('plain-1', 'plain')])]);
    const assistants = assistantBlocksOf(noFactsBlocks);
    expect(assistants).toHaveLength(1);
    expect('nativeFacts' in assistants[0]!).toBe(false);
    expect('serverToolUsage' in assistants[0]!).toBe(false);
  });

  it('carries media and nativeFacts together on pure-image steps with empty or placeholder text', () => {
    const facts = [factFor('openai_responses', 'media', '1')];
    const attachment: TranscriptAttachment = {
      attachmentId: 'att-img-1',
      mediaType: 'image/png',
      name: 'generated.png',
      size: 4096,
      source: { kind: 'session_media', fileId: 'file_generated_123' },
    };
    for (const text of ['', '[External image: generated.png]']) {
      const blocks = projectBlocks(
        [makeStep('s-img', 1, [textFrame('img-f1', text, ['att-img-1'])], { nativeFacts: facts, serverToolUsage: { imageGenerationCalls: 1 } })],
        [attachment],
      );
      const assistants = assistantBlocksOf(blocks);
      expect(assistants).toHaveLength(1);
      expect(assistants[0]?.text).toBe(text);
      expect(assistants[0]?.media).toHaveLength(1);
      expect(assistants[0]?.media?.[0]).toMatchObject({ kind: 'image', fileId: 'file_generated_123' });
      expect(assistants[0]?.nativeFacts).toStrictEqual(facts);
      expect(assistants[0]?.serverToolUsage).toStrictEqual({ imageGenerationCalls: 1 });
    }
  });

  it('keeps end-to-end live and cold pure-image steps carrying media and identical nativeFacts on AssistantBlock', () => {
    const facts = [factFor('openai_responses', 'media', 'e2e')];
    const imagePart: ContentPart = {
      type: 'image_url',
      imageUrl: {
        url: 'https://cdn.example.test/native.png',
        mimeType: 'image/png',
        name: 'native.png',
        attachment: { fileId: 'file_native_img', mimeType: 'image/png', size: 512, name: 'native.png' },
      },
    };
    const message: Message = { role: 'assistant', content: [imagePart], toolCalls: [], native: { facts } };
    const { coldTranscript, liveTranscript } = runEngineLiveVsCold({ message });
    const coldBlocks = projectAgentTranscriptView(createViewState('s'), 'main', coldTranscript.snapshot()).blocks;
    const liveBlocks = projectAgentTranscriptView(createViewState('s'), 'main', liveTranscript.snapshot()).blocks;
    for (const blocks of [coldBlocks, liveBlocks]) {
      const withFacts = assistantBlocksOf(blocks).filter((block) => block.nativeFacts !== undefined);
      expect(withFacts).toHaveLength(1);
      expect(withFacts[0]?.nativeFacts).toStrictEqual(facts);
      expect(withFacts[0]?.media?.length).toBeGreaterThan(0);
      expect(withFacts[0]?.serverToolUsage).toStrictEqual({ imageGenerationCalls: 1 });
    }
  });

  it('preserves nativeFacts on cached settled steps across repeated projections of a running turn', () => {
    const facts = [factFor('anthropic', 'web', 'cached')];
    const snapshot = buildTurnSnapshot(
      [makeStep('s-cache', 1, [textFrame('cf1', 'cached reply')], { nativeFacts: facts, serverToolUsage: { webFetchCalls: 2 } })],
      [],
      'running',
    );
    const first = projectAgentTranscriptView(createViewState('s-cache'), 'main', snapshot).blocks;
    const second = projectAgentTranscriptView(createViewState('s-cache'), 'main', snapshot).blocks;
    expect(second).toStrictEqual(first);
    const assistants = assistantBlocksOf(second);
    expect(assistants).toHaveLength(1);
    expect(assistants[0]?.nativeFacts).toStrictEqual(facts);
    expect(assistants[0]?.serverToolUsage).toStrictEqual({ webFetchCalls: 2 });
  });
});

function foldAcrossSinks(events: readonly LoopRecordedEvent[]) {
  let immutable: readonly ContextMessage[] = [];
  let silent: readonly ContextMessage[] = [];
  for (const event of events) {
    immutable = foldLoopEvent(immutable, event);
    silent = foldLoopEventSilent(silent, event);
  }
  const records = events.map((event, index) => ({
    type: 'context.append_loop_event',
    time: 1_000 + index,
    event: jsonRoundTrip(event),
  }));
  const reduced = reduceContextTranscript(records);
  return { immutable, silent, logical: reduced.logicalEntries, entries: reduced.entries };
}

describe('loopEventFold, contextTranscript, and recordValidation native retention', () => {
  const webFact: NativeFact = {
    id: 'fold-web-1',
    protocol: 'openai_responses',
    category: 'web',
    toolName: 'web_search',
    status: 'completed',
    query: 'fold query',
  };

  it('keeps contentless assistant messages carrying native.facts across all four fold sinks', () => {
    const native = { facts: [webFact] };
    const folded = foldAcrossSinks([
      { type: 'step.begin', uuid: 's1', turnId: '1', step: 1 },
      { type: 'step.end', uuid: 's1', finishReason: 'end_turn', native, serverToolUsage: { webSearchCalls: 1 } },
    ]);
    for (const list of [folded.immutable, folded.silent, folded.logical, folded.entries]) {
      expect(list).toHaveLength(1);
      expect(list[0]?.role).toBe('assistant');
      expect(list[0]?.partial).not.toBe(true);
      expect(list[0]?.native).toStrictEqual(native);
      expect(isValidContextMessage(list[0])).toBe(true);
    }
  });

  it('keeps assistant messages carrying only native.replay.items or non-completed native facts', () => {
    const variants = [
      { facts: [], replay: { protocol: 'google-genai' as const, origin: 'origin-1', contentDigest: 'd1', items: [{ type: 'executableCode' }] } },
      { facts: [{ ...webFact, status: 'in_progress' as const }] },
    ];
    for (const native of variants) {
      const folded = foldAcrossSinks([
        { type: 'step.begin', uuid: 's1' },
        { type: 'step.end', uuid: 's1', finishReason: 'end_turn', native },
      ]);
      for (const list of [folded.immutable, folded.silent, folded.logical]) {
        expect(list).toHaveLength(1);
        expect(list[0]?.native).toStrictEqual(native);
      }
    }
  });

  it('keeps pure image_url, audio_url, and video_url media steps even with native facts present or absent', () => {
    const parts: readonly ContentPart[] = [
      { type: 'image_url', imageUrl: { url: 'https://example.test/img.png' } },
      { type: 'audio_url', audioUrl: { url: 'https://example.test/audio.mp3' } },
      { type: 'video_url', videoUrl: { url: 'https://example.test/video.mp4' } },
    ];
    for (const part of parts) {
      const folded = foldAcrossSinks([
        { type: 'step.begin', uuid: 's1' },
        { type: 'content.part', stepUuid: 's1', part },
        { type: 'step.end', uuid: 's1', finishReason: 'end_turn' },
      ]);
      for (const list of [folded.immutable, folded.silent, folded.logical]) {
        expect(list).toHaveLength(1);
        expect(list[0]?.content).toEqual([part]);
      }
    }
  });

  it('persists native together with assistant text content when sealing', () => {
    const native = { facts: [webFact] };
    const folded = foldAcrossSinks([
      { type: 'step.begin', uuid: 's1' },
      { type: 'content.part', stepUuid: 's1', part: { type: 'text', text: 'Text plus native' } },
      { type: 'step.end', uuid: 's1', finishReason: 'end_turn', native },
    ]);
    for (const list of [folded.immutable, folded.silent, folded.logical]) {
      expect(list).toHaveLength(1);
      expect(list[0]?.content).toEqual([{ type: 'text', text: 'Text plus native' }]);
      expect(list[0]?.native).toStrictEqual(native);
      expect(list[0]?.partial).toBeUndefined();
    }
  });

  it('drops truly vacuous empty steps even when empty native or empty replay envelopes are attached', () => {
    const cases: readonly LoopRecordedEvent[][] = [
      [
        { type: 'step.begin', uuid: 's1' },
        { type: 'step.end', uuid: 's1', finishReason: 'end_turn' },
      ],
      [
        { type: 'step.begin', uuid: 's1' },
        { type: 'content.part', stepUuid: 's1', part: { type: 'text', text: '   ' } },
        { type: 'content.part', stepUuid: 's1', part: { type: 'think', think: '' } },
        { type: 'step.end', uuid: 's1', finishReason: 'end_turn', native: { facts: [] } },
      ],
      [
        { type: 'step.begin', uuid: 's1' },
        { type: 'step.end', uuid: 's1', finishReason: 'end_turn', native: { facts: [], replay: { protocol: 'anthropic', origin: 'o', contentDigest: 'd', items: [] } } },
      ],
    ];
    for (const events of cases) {
      const folded = foldAcrossSinks(events);
      expect(folded.immutable).toHaveLength(0);
      expect(folded.silent).toHaveLength(0);
      expect(folded.logical).toHaveLength(0);
      expect(folded.entries).toHaveLength(0);
    }
  });

  it('does not attach native facts from a mismatched step.end onto the settling open step', () => {
    let state: readonly ContextMessage[] = [];
    state = foldLoopEvent(state, { type: 'step.begin', uuid: 's1' });
    state = foldLoopEvent(state, { type: 'content.part', stepUuid: 's1', part: { type: 'text', text: 'kept content' } });
    state = foldLoopEvent(state, { type: 'step.end', uuid: 'different-step', native: { facts: [webFact] } });
    expect(state).toHaveLength(1);
    expect(state[0]?.native).toBeUndefined();
    expect(state[0]?.partial).toBeUndefined();
    expect(state[0]?.content).toEqual([{ type: 'text', text: 'kept content' }]);
  });

  it('validates native and serverToolUsage on step.end alongside legacy responsesNativeOutput', () => {
    const valid = {
      type: 'step.end',
      uuid: 's1',
      native: {
        facts: [webFact],
        replay: { protocol: 'openai_responses', origin: 'origin', contentDigest: 'digest', items: [{ type: 'raw' }] },
      },
      serverToolUsage: { webSearchCalls: 1, codeExecutionCalls: 0 },
      responsesNativeOutput: { origin: 'origin', items: [{ type: 'message' }] },
    };
    expect(isValidLoopRecordedEvent(valid)).toBe(true);
    expect(validateWireRecordBoundary({ type: 'context.append_loop_event', event: valid }, 'scope', 'key', 0)).toBe('ok');

    const invalidEvents: unknown[] = [
      { type: 'step.end', uuid: 's1', native: { facts: 'not-array' } },
      { type: 'step.end', uuid: 's1', native: { facts: ['bad-fact'] } },
      { type: 'step.end', uuid: 's1', native: { facts: [] } , serverToolUsage: [] },
      { type: 'step.end', uuid: 's1', native: { facts: [], replay: { protocol: 'openai_responses', origin: 'o' } } },
      { type: 'step.end', uuid: 's1', native: { facts: [], replay: { protocol: 1, origin: 'o', contentDigest: 'd', items: [] } } },
      { type: 'step.end', uuid: 's1', native: { facts: [], replay: { protocol: 'p', origin: 'o', contentDigest: 'd', items: {} } } },
      { type: 'step.end', uuid: 's1', serverToolUsage: 'bad' },
      { type: 'step.end', uuid: 's1', serverToolUsage: { webSearchCalls: -2 } },
      { type: 'step.end', uuid: 's1', serverToolUsage: { imageGenerationCalls: '1' } },
      { type: 'step.end', uuid: 's1', responsesNativeOutput: { origin: 'o' } },
    ];
    for (const event of invalidEvents) {
      expect(isValidLoopRecordedEvent(event)).toBe(false);
      expect(() => validateWireRecordBoundary({ type: 'context.append_loop_event', event }, 'scope', 'key', 0)).toThrow();
    }
  });
});
