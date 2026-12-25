import { describe, expect, it } from 'vitest';

import {
  AgentTranscript,
  EMPTY_AGENT_STATE,
  NATIVE_TOOL_PROTOCOLS,
  TranscriptFactReducer,
  TranscriptWireAdapter,
  applyOperation,
  serverToolUsageFromNativeFacts,
  transcriptStepSchema,
  transcriptValueEquals,
  type NativeFact,
  type NativeFactCategory,
  type NativeServerToolUsage,
  type NativeToolProtocol,
  type StepHeader,
  type TranscriptStep,
  type TranscriptWireRecord,
  type TurnId,
} from '../src';

const TURN_ID = 't1' as TurnId;
const STEP_ID = 'step-native-1';
const USAGE = { inputOther: 120, output: 45, inputCacheRead: 0, inputCacheCreation: 0 };
const NATIVE_CATEGORIES: readonly NativeFactCategory[] = ['web', 'media', 'code', 'files', 'mcp', 'custom'];

function jsonRoundTrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function requireStep(transcript: AgentTranscript, turnId: TurnId, stepId: string): TranscriptStep {
  const step = transcript.getTurn(turnId)?.steps.find((entry) => entry.stepId === stepId);
  if (step === undefined) throw new Error(`step ${stepId} not found`);
  return step;
}

function runColdStep(input: {
  readonly native?: unknown;
  readonly serverToolUsage?: unknown;
  readonly legacyHostedSearch?: unknown;
}): TranscriptStep {
  const stepEndEvent: Record<string, unknown> = {
    type: 'step.end',
    uuid: STEP_ID,
    turnId: '1',
    step: 1,
    finishReason: 'end_turn',
    usage: USAGE,
  };
  if (input.native !== undefined) stepEndEvent['native'] = input.native;
  if (input.serverToolUsage !== undefined) stepEndEvent['serverToolUsage'] = input.serverToolUsage;
  if (input.legacyHostedSearch !== undefined) stepEndEvent['responsesHostedSearch'] = input.legacyHostedSearch;

  const wireRecords: TranscriptWireRecord[] = jsonRoundTrip([
    { type: 'context.append_loop_event', time: 1_000, event: { type: 'step.begin', uuid: STEP_ID, turnId: '1', step: 1 } },
    {
      type: 'context.append_loop_event',
      time: 1_100,
      event: {
        type: 'content.part',
        uuid: `${STEP_ID}-p0`,
        stepUuid: STEP_ID,
        turnId: '1',
        step: 1,
        part: { type: 'text', text: 'Summary answer' },
      },
    },
    { type: 'context.append_loop_event', time: 1_200, event: stepEndEvent },
  ]);

  const coldTranscript = new AgentTranscript('main');
  const coldReducer = new TranscriptFactReducer(coldTranscript);
  const wireAdapter = new TranscriptWireAdapter('main');
  for (const record of wireRecords) coldReducer.apply(wireAdapter.add(record));
  return requireStep(coldTranscript, TURN_ID, STEP_ID);
}

function sampleFact(protocol: NativeToolProtocol, category: NativeFactCategory, index: number): NativeFact {
  const toolNames: Record<NativeFactCategory, string> = {
    web: index % 2 === 0 ? 'web_search' : 'web_fetch',
    media: 'image_generation',
    code: 'code_execution',
    files: 'file_search',
    mcp: 'mcp_lookup',
    custom: 'provider_custom_tool',
  };
  return {
    id: `${protocol}-${category}-${index}`,
    protocol,
    category,
    toolName: toolNames[category],
    status: 'completed',
    ...(category === 'web' ? { query: 'sample query', sources: [{ url: 'https://example.test/source' }] } : {}),
    ...(category === 'files' ? { fileIds: ['file-1'] } : {}),
    ...(category === 'code' ? { codeExecution: { language: 'ts', stdout: 'ok', outcome: 'completed' } } : {}),
  };
}

function expectedUsageFor(fact: NativeFact): NativeServerToolUsage | undefined {
  return serverToolUsageFromNativeFacts([fact]);
}

describe('wireAdapter nativeFacts and serverToolUsage projection across protocols and categories', () => {
  const crossProduct: Array<{ protocol: NativeToolProtocol; category: NativeFactCategory; index: number }> = [];
  for (const protocol of NATIVE_TOOL_PROTOCOLS) {
    for (const category of NATIVE_CATEGORIES) {
      crossProduct.push({ protocol, category, index: crossProduct.length });
    }
  }

  it.each(crossProduct)('projects $protocol $category facts generically onto the step header', ({ protocol, category, index }) => {
    const fact = sampleFact(protocol, category, index);
    const expectedUsage = expectedUsageFor(fact);
    const step = runColdStep({ native: { facts: [fact] } });
    expect(step.nativeFacts).toStrictEqual([fact]);
    expect(step.serverToolUsage).toStrictEqual(expectedUsage);
    if (category === 'web') {
      expect(step.serverToolUsage).toStrictEqual(index % 2 === 0 ? { webSearchCalls: 1 } : { webFetchCalls: 1 });
    } else if (category === 'media') {
      expect(step.serverToolUsage).toStrictEqual({ imageGenerationCalls: 1 });
    } else if (category === 'code') {
      expect(step.serverToolUsage).toStrictEqual({ codeExecutionCalls: 1 });
    } else if (category === 'files') {
      expect(step.serverToolUsage).toStrictEqual({ fileSearchCalls: 1 });
    } else if (category === 'mcp') {
      expect(step.serverToolUsage).toStrictEqual({ mcpCalls: 1 });
    } else {
      expect(step.serverToolUsage).toStrictEqual({ otherCalls: 1 });
    }

    const reparsed = transcriptStepSchema.parse(jsonRoundTrip(step));
    expect(reparsed.nativeFacts).toStrictEqual([fact]);
    expect(reparsed.serverToolUsage).toStrictEqual(expectedUsage);
  });

  it('attaches explicit serverToolUsage when present and keeps it distinct from derived counts', () => {
    const facts = [sampleFact('openai_responses', 'web', 0), sampleFact('openai_responses', 'code', 1)];
    const explicit: NativeServerToolUsage = { webSearchCalls: 9, mcpCalls: 2 };
    const step = runColdStep({ native: { facts }, serverToolUsage: explicit });
    expect(step.nativeFacts).toStrictEqual(facts);
    expect(step.serverToolUsage).toStrictEqual(explicit);
  });

  it('deduplicates repeated fact ids when deriving serverToolUsage', () => {
    const shared = sampleFact('anthropic', 'web', 0);
    const facts: readonly NativeFact[] = [shared, { ...shared }, sampleFact('anthropic', 'web', 1)];
    const step = runColdStep({ native: { facts } });
    expect(step.nativeFacts).toStrictEqual(facts);
    expect(step.serverToolUsage).toStrictEqual({ webSearchCalls: 1, webFetchCalls: 1 });
  });

  it('omits nativeFacts and serverToolUsage when step has no native artifacts or usage', () => {
    const step = runColdStep({});
    expect('nativeFacts' in step).toBe(false);
    expect('serverToolUsage' in step).toBe(false);
  });

  it('normalizes explicit undefined fields and drops malformed entries without wiping valid facts', () => {
    const step = runColdStep({
      native: {
        facts: [
          { id: undefined, protocol: 'anthropic', category: 'code', toolName: 'code_execution', status: 'completed', extraKey: 1 },
          { category: 'web', toolName: 'broken' },
          null,
          123,
        ],
      },
      serverToolUsage: { webSearchCalls: 'invalid' },
    });
    expect(step.nativeFacts).toStrictEqual([
      { protocol: 'anthropic', category: 'code', toolName: 'code_execution', status: 'completed' },
    ]);
    expect(step.serverToolUsage).toStrictEqual({ codeExecutionCalls: 1 });
  });
});

describe('legacy responsesHostedSearch cold synthesis and precedence', () => {
  const legacyHostedSearch = [
    {
      origin: 'scope-1',
      call: {
        id: 'ws_1',
        type: 'web_search_call',
        status: 'completed',
        action: {
          type: 'search',
          query: 'kiki native tools',
          queries: ['q1', 'q2', 7],
          sources: [{ url: 'https://example.test/a', title: 'A' }, { title: 'NoUrl' }, { url: '' }],
        },
      },
    },
    {
      origin: 'scope-1',
      call: {
        id: 'ws_2',
        type: 'web_search_call',
        status: 'completed',
        action: { type: 'open_page', url: 'https://example.test/page' },
      },
    },
    {
      origin: 'scope-1',
      call: { type: 'web_search_call', status: 'in_progress', action: { type: 'search' } },
    },
    {
      origin: 'scope-1',
      call: { type: 'custom_tool_call', name: 'x_search', input: 'latest news', call_id: 'ct_9' },
    },
    {
      origin: 'scope-1',
      call: { type: 'file_search_call', id: 'fs_unhandled' },
    },
  ];

  const expectedLegacyFacts: readonly NativeFact[] = [
    {
      id: 'ws_1',
      protocol: 'openai_responses',
      category: 'web',
      toolName: 'web_search',
      status: 'completed',
      query: 'kiki native tools',
      queries: ['q1', 'q2'],
      sources: [{ url: 'https://example.test/a' }],
    },
    {
      id: 'ws_2',
      protocol: 'openai_responses',
      category: 'web',
      toolName: 'web_search',
      status: 'completed',
      sources: [{ url: 'https://example.test/page' }],
    },
    {
      protocol: 'openai_responses',
      category: 'web',
      toolName: 'web_search',
      status: 'incomplete',
    },
    {
      id: 'ct_9',
      protocol: 'openai_responses',
      category: 'web',
      toolName: 'x_search',
      status: 'completed',
      query: 'latest news',
    },
  ];

  it('synthesizes expected nativeFacts and derived usage from legacy responsesHostedSearch', () => {
    const step = runColdStep({ legacyHostedSearch });
    expect(step.nativeFacts).toStrictEqual(expectedLegacyFacts);
    expect(step.serverToolUsage).toStrictEqual({ webSearchCalls: 4 });
  });

  it('falls back to legacy responsesHostedSearch when native.facts is an empty array', () => {
    const step = runColdStep({ native: { facts: [] }, legacyHostedSearch });
    expect(step.nativeFacts).toStrictEqual(expectedLegacyFacts);
  });

  it('prefers non-empty native.facts over legacy responsesHostedSearch', () => {
    const nativeFact = sampleFact('google-genai', 'code', 9);
    const step = runColdStep({ native: { facts: [nativeFact] }, legacyHostedSearch });
    expect(step.nativeFacts).toStrictEqual([nativeFact]);
    expect(step.serverToolUsage).toStrictEqual({ codeExecutionCalls: 1 });
  });
});

describe('step.upsert native fields merge and equality semantics', () => {
  const baseHeader: StepHeader = {
    kind: 'step',
    stepId: STEP_ID,
    turnId: TURN_ID,
    ordinal: 1,
    state: 'completed',
  };
  const facts: readonly NativeFact[] = [sampleFact('openai_responses', 'web', 0)];
  const usage: NativeServerToolUsage = { webSearchCalls: 2 };

  it('preserves nativeFacts and serverToolUsage on metadata-only partial updates and compares idempotently', () => {
    let state = applyOperation(EMPTY_AGENT_STATE, { op: 'step.upsert', turnId: TURN_ID, step: baseHeader }).state;
    state = applyOperation(state, {
      op: 'frame.upsert',
      turnId: TURN_ID,
      stepId: STEP_ID,
      frame: { kind: 'text', frameId: 'frame-1', role: 'assistant', text: 'hello' },
    }).state;
    state = applyOperation(state, {
      op: 'step.upsert',
      turnId: TURN_ID,
      step: { ...baseHeader, nativeFacts: facts, serverToolUsage: usage },
    }).state;

    const partialUpdate: StepHeader = { ...baseHeader, endReason: 'metadata-only' };
    const partialResult = applyOperation(state, { op: 'step.upsert', turnId: TURN_ID, step: partialUpdate });
    expect(partialResult.changed).toBe(true);
    state = partialResult.state;
    const firstItem = state.items[0];
    if (firstItem?.kind !== 'turn') throw new Error('turn missing');
    const mergedStep = firstItem.steps[0];
    expect(mergedStep?.nativeFacts).toStrictEqual(facts);
    expect(mergedStep?.serverToolUsage).toStrictEqual(usage);
    expect(mergedStep?.endReason).toBe('metadata-only');
    expect(mergedStep?.frames).toHaveLength(1);

    const repeated = applyOperation(state, {
      op: 'step.upsert',
      turnId: TURN_ID,
      step: { ...partialUpdate, nativeFacts: undefined, serverToolUsage: undefined },
    });
    expect(repeated.changed).toBe(false);
    expect(repeated.state).toBe(state);

    const transcript = new AgentTranscript('main');
    transcript.apply([{ op: 'step.upsert', turnId: TURN_ID, step: { ...baseHeader, nativeFacts: facts, serverToolUsage: usage } }]);
    transcript.apply([{ op: 'step.upsert', turnId: TURN_ID, step: { ...baseHeader, endReason: 'store-partial' } }]);
    expect(requireStep(transcript, TURN_ID, STEP_ID).nativeFacts).toStrictEqual(facts);
    expect(requireStep(transcript, TURN_ID, STEP_ID).serverToolUsage).toStrictEqual(usage);
  });

  it('distinguishes absent fields from explicitly set empty arrays or new usage', () => {
    let state = applyOperation(EMPTY_AGENT_STATE, {
      op: 'step.upsert',
      turnId: TURN_ID,
      step: { ...baseHeader, nativeFacts: facts, serverToolUsage: usage },
    }).state;

    state = applyOperation(state, {
      op: 'step.upsert',
      turnId: TURN_ID,
      step: { ...baseHeader, nativeFacts: [], serverToolUsage: { codeExecutionCalls: 4 } },
    }).state;
    const readStep = (): TranscriptStep => {
      const item = state.items[0];
      if (item?.kind !== 'turn' || item.steps[0] === undefined) throw new Error('step missing');
      return item.steps[0];
    };
    expect(readStep().nativeFacts).toStrictEqual([]);
    expect(readStep().serverToolUsage).toStrictEqual({ codeExecutionCalls: 4 });

    state = applyOperation(state, { op: 'step.upsert', turnId: TURN_ID, step: { ...baseHeader, finishReason: 'end_turn' } }).state;
    expect(readStep().nativeFacts).toStrictEqual([]);
    expect(readStep().serverToolUsage).toStrictEqual({ codeExecutionCalls: 4 });

    let fresh = applyOperation(EMPTY_AGENT_STATE, { op: 'step.upsert', turnId: TURN_ID, step: baseHeader }).state;
    fresh = applyOperation(fresh, {
      op: 'step.upsert',
      turnId: TURN_ID,
      step: { ...baseHeader, nativeFacts: undefined, serverToolUsage: undefined },
    }).state;
    const freshItem = fresh.items[0];
    if (freshItem?.kind !== 'turn') throw new Error('turn missing');
    expect('nativeFacts' in freshItem.steps[0]!).toBe(false);
    expect('serverToolUsage' in freshItem.steps[0]!).toBe(false);
  });

  it('compares nativeFacts and serverToolUsage structurally via transcriptValueEquals', () => {
    const a: NativeServerToolUsage = { webSearchCalls: 1, mcpCalls: 2 };
    const b: NativeServerToolUsage = { mcpCalls: 2, webSearchCalls: 1 };
    expect(transcriptValueEquals(a, b)).toBe(true);
    expect(transcriptValueEquals(a, { ...b, mcpCalls: 3 })).toBe(false);
    expect(transcriptValueEquals(facts, [{ ...facts[0]!, status: 'failed' }])).toBe(false);
  });
});
