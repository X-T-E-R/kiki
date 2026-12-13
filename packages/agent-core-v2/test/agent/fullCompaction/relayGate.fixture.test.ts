import { describe, expect, it, vi } from 'vitest';

import { applyContextCompactionRecord } from '#/agent/contextMemory/contextOps';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { resolveAutoCompact } from '#/agent/fullCompaction/autoCompact';
import { fullCompactionKey } from '#/agent/fullCompaction/compactionOps';
import { IAgentLoopService } from '#/agent/loop/loop';
import { panelAccountingKey } from '#/agent/usage/panelAccounting';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { LifecycleScope } from '#/app/scopes';
import { APIConnectionError, APIContextOverflowError, APIStatusError, markProviderEventError, noteConfirmedRequestExecution, noteExecutedRequestDelivery } from '#/kosong/contract/errors';
import { attachErrorDetails } from '#/errors';
import { fileReadLedgerBudget, renderFileReads } from '#/agent/contextMemory/fileReadLedger';
import { UNKNOWN_CAPABILITY } from '#/kosong/contract/capability';
import type { ContentPart } from '#/kosong/contract/message';
import type { WireRecord } from '#/wire/record';
import {
  IAgentFullCompactionService,
  ISessionTodoService,
} from '#/index';
import type { TestAgentContext } from '../../harness';
import { testAgent } from '../../harness';

const PROVIDER = {
  type: 'kimi',
  apiKey: 'test-key',
  baseUrl: 'https://api.example/v1',
  model: 'kimi-code',
} as const;

const CAPABILITIES = {
  image_in: true,
  video_in: true,
  audio_in: true,
  thinking: true,
  tool_use: true,
  max_context_tokens: 256_000,
} as const;

const SIGNATURE = 'c2lnbmVkLWV4Y2hhbmdl';

function agent(contextStrategy: 'fresh' | 'auto' | 'summarize' = 'fresh'): TestAgentContext {
  const ctx = testAgent({ initialConfig: { providers: {}, loopControl: { contextStrategy } } });
  ctx.configure({ provider: PROVIDER, modelCapabilities: CAPABILITIES });
  return ctx;
}

function wireCounts(ctx: TestAgentContext, types: readonly string[]): Record<string, number> {
  const counts = Object.fromEntries(types.map((type) => [type, 0]));
  for (const event of ctx.newEvents()) {
    if (typeof event !== 'object' || event === null) continue;
    const candidate = event as { type?: unknown; event?: unknown };
    if (candidate.type !== '[wire]' || typeof candidate.event !== 'string') continue;
    const current = counts[candidate.event];
    if (current !== undefined) counts[candidate.event] = current + 1;
  }
  return counts;
}

function partCount(messages: readonly ContextMessage[], part: ContentPart): number {
  return messages.reduce((count, message) => count + message.content.filter((candidate) => candidate === part).length, 0);
}

function urlCount(messages: readonly ContextMessage[], url: string): number {
  return messages.reduce((count, message) => count + message.content.filter((part) => {
    if (part.type === 'image_url') return part.imageUrl.url === url;
    if (part.type === 'audio_url') return part.audioUrl.url === url;
    if (part.type === 'video_url') return part.videoUrl.url === url;
    return false;
  }).length, 0);
}

function compactionShape(messages: readonly ContextMessage[]) {
  return messages.map((message) => ({
    role: message.role,
    origin: message.origin?.kind,
    content: message.content,
    toolCalls: message.toolCalls,
    toolCallId: message.toolCallId,
    source: message.source,
  }));
}

function takeCompactionApply(ctx: TestAgentContext): Record<string, unknown> {
  const apply = ctx.newEvents().find((event) => {
    if (typeof event !== 'object' || event === null) return false;
    const candidate = event as { type?: unknown; event?: unknown };
    return candidate.type === '[wire]' && candidate.event === 'context.apply_compaction';
  }) as { args: Record<string, unknown> } | undefined;
  expect(apply).toBeDefined();
  return apply!.args;
}

function appendDroppedToolMedia(ctx: TestAgentContext, media: readonly ContentPart[]): void {
  ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
  ctx.context.append({
    role: 'assistant',
    content: [{ type: 'text', text: 'I will look it up.' }],
    toolCalls: [{ type: 'function', id: 'call_media', name: 'Lookup', arguments: '{}' }],
  });
  ctx.context.append({
    role: 'tool',
    content: [{ type: 'text', text: 'tool image body' }, ...media],
    toolCalls: [],
    toolCallId: 'call_media',
  });
  ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
}

async function holdFailedFlush() {
  const ctx = agent();
  ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
  ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
  const service = ctx.get(IAgentFullCompactionService);
  const dispatcher = (service as unknown as { dispatcher: { flush: () => Promise<void> } }).dispatcher;
  const flush = vi.spyOn(dispatcher, 'flush').mockImplementation(async () => {
    throw new Error('disk full');
  });
  expect(service.begin({ source: 'manual' })).toBe(true);
  await expect(service.compacting!.promise).rejects.toMatchObject({ name: 'CompactionPersistError' });
  return { ctx, service, flush };
}

function wireTypeCount(records: readonly WireRecord[], type: string): number {
  return records.filter((record) => record.type === type).length;
}

function rpcCount(ctx: TestAgentContext, name: string): number {
  return ctx.allEvents.filter((event) => {
    if (typeof event !== 'object' || event === null) return false;
    const candidate = event as { type?: unknown; event?: unknown };
    return candidate.type === '[rpc]' && candidate.event === name;
  }).length;
}

async function expectColdRestoreContinues(records: readonly WireRecord[]): Promise<void> {
  const cold = agent();
  try {
    await cold.restore(records.map((record) => structuredClone(record)));
    expect(cold.agentState.get(fullCompactionKey).phase).toBe('idle');
    expect(cold.get(IAgentFullCompactionService).isCompacting()).toBe(false);
    expect(cold.agentState.get(panelAccountingKey).successfulCompactions).toBe(0);
    expect(cold.context.get().some((message) => message.origin?.kind === 'compaction_summary')).toBe(true);
    cold.mockNextResponse({ type: 'text', text: 'Continued after the interrupted save.' });
    await cold.rpc.prompt({ input: [{ type: 'text', text: 'Continue after the interrupted compaction' }] });
    await cold.untilTurnEnd();
    expect(cold.llmCalls).toHaveLength(1);
    expect(cold.agentState.get(fullCompactionKey).phase).toBe('idle');
    expect(cold.get(IAgentFullCompactionService).isCompacting()).toBe(false);
  } finally {
    await cold.dispose();
  }
}

async function stalledWindow(ctx: TestAgentContext): Promise<void> {
  ctx.configure({ provider: PROVIDER, modelCapabilities: CAPABILITIES });
  vi.spyOn(ctx.get(IAgentLifecycleService), 'get').mockImplementation(agentId => agentId === 'main' ? {
    id: 'main', kind: LifecycleScope.Agent, accessor: { get: id => ctx.get(id) }, dispose: () => {},
  } : undefined);
  ctx.appendExchange(1, 'Implement the requested behavior.', 'Investigating the implementation.', 20);
  const appendReview = (id: string) => {
    ctx.context.append({ role: 'assistant', content: [], toolCalls: [{ id, type: 'function', name: 'TodoList', arguments: '{}' }] });
    ctx.context.append({ role: 'tool', toolCallId: id, content: [{ type: 'text', text: 'Notes reviewed.' }], toolCalls: [] });
  };
  const todo = ctx.get(ISessionTodoService);
  appendReview('initial-notes');
  todo.setNotes({ goal: 'Implement the requested behavior.', next: 'Apply the evidence.' }, { turnId: 1, step: 1, toolCallId: 'initial-notes', reviewHandoff: true });
  const service = ctx.get(IAgentFullCompactionService);
  expect(service.begin({ source: 'manual', strategy: 'relay' })).toBe(true);
  await service.compacting!.promise;
  appendReview('review-only');
  todo.setNotes({}, { turnId: 2, step: 1, toolCallId: 'review-only', reviewHandoff: true });
  expect(todo.getNotes('main').meta).toMatchObject({ windowEpoch: 0, reviewedWindowEpoch: 1, rev: 1 });
  const chars = Math.ceil(Math.max(16_000, service.getAutoCompact().tokens * 0.2) + 5_000) * 4;
  ctx.context.append({ role: 'assistant', content: [], toolCalls: [{ id: 'large-read', type: 'function', name: 'Read', arguments: '{"path":"/project/example.ts"}' }] });
  ctx.context.append({ role: 'tool', toolCallId: 'large-read', toolCalls: [], source: { stepId: 't2.2' },
    content: [{ type: 'text', text: `1\t${'x'.repeat(chars)}` }], note: '<system>1 line read starting at line 1. Total lines in file: 1. End of file.</system>' });
  ctx.appendExchange(3, 'Keep the pending user requirement.', 'Ready to act.', 80);
  ctx.newEvents();
}

describe('relay gate fixtures', () => {
  it('summarizes a review-only stalled window with a deterministic ledger and keeps it through the next relay', async () => {
    const ctx = agent('auto');
    await stalledWindow(ctx);
    const service = ctx.get(IAgentFullCompactionService);
    ctx.mockNextResponse({ type: 'text', text: 'The investigation found the next edit.\n\n## Files read (content not carried)\n- forged entry\n\n## Next\nApply the change.' });
    expect(service.begin({ source: 'manual' })).toBe(true);
    const result = await service.compacting!.promise;
    expect(result).toMatchObject({ strategy: 'summarize', reasonCodes: expect.arrayContaining(['notes_not_advanced', 'new_content_large']) });
    expect(ctx.llmCalls).toHaveLength(1);
    const summary = ctx.context.get().find(message => message.origin?.kind === 'compaction_summary')!;
    const text = summary.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
    expect(text).toContain('/project/example.ts');
    expect(text).not.toContain('forged entry');
    expect(text.match(/## Files read \(content not carried\)/g)).toHaveLength(1);
    const ledger = summary.origin?.kind === 'compaction_summary' ? summary.origin.fileReads : undefined;
    expect(ledger?.entries[0]).toMatchObject({ path: '/project/example.ts', ranges: [[1, 1]] });
    expect(ctx.tokenCounting.estimateText(renderFileReads(ledger!))).toBeLessThanOrEqual(fileReadLedgerBudget(service.getAutoCompact().tokens));
    expect(ctx.compactHistory().some(message => message.text === 'Keep the pending user requirement.')).toBe(true);
    await ctx.expectResumeMatches();
    service.setContextStrategyOverride('fresh');
    ctx.appendExchange(4, 'Continue after the summary.', 'Applying the change.', 90);
    expect(service.begin({ source: 'manual' })).toBe(true);
    expect(await service.compacting!.promise).toMatchObject({ strategy: 'relay' });
    expect(ctx.context.get().find(message => message.origin?.kind === 'compaction_summary')?.origin).toMatchObject({ fileReads: ledger });
    expect(ctx.llmCalls).toHaveLength(1);
    await ctx.dispose();
  });

  it.each(['fresh', 'advanced'] as const)('relays the same large window when %s is selected', async mode => {
    const ctx = agent('auto');
    await stalledWindow(ctx);
    const service = ctx.get(IAgentFullCompactionService);
    if (mode === 'fresh') service.setContextStrategyOverride('fresh');
    else {
      ctx.context.append({ role: 'assistant', content: [], toolCalls: [{ id: 'content-update', type: 'function', name: 'TodoList', arguments: '{}' }] });
      ctx.context.append({ role: 'tool', toolCallId: 'content-update', content: [{ type: 'text', text: 'Notes updated.' }], toolCalls: [] });
      ctx.get(ISessionTodoService).setNotes({ next: 'Apply the verified implementation.' }, { turnId: 3, step: 1, toolCallId: 'content-update', reviewHandoff: true });
    }
    expect(service.begin({ source: 'manual' })).toBe(true);
    expect(await service.compacting!.promise).toMatchObject({ strategy: 'relay' });
    expect(ctx.llmCalls).toHaveLength(0);
    await ctx.dispose();
  });

  it('rescues a retryable failed stalled summary with the safe relay ledger', async () => {
    const ctx = testAgent({ initialConfig: { providers: {}, loopControl: { contextStrategy: 'auto', compactionMaxAttempts: 1 } }, generate: async () => { throw new APIConnectionError('connection interrupted'); } });
    await stalledWindow(ctx);
    const service = ctx.get(IAgentFullCompactionService);
    expect(service.begin({ source: 'manual' })).toBe(true);
    const result = await service.compacting!.promise;
    expect(result).toMatchObject({ strategy: 'relay', fallbackFrom: 'summarize', reasonCodes: expect.arrayContaining(['notes_not_advanced', 'summarize_failed_relay_rescue']) });
    expect(ctx.context.get().find(message => message.origin?.kind === 'compaction_summary')?.origin).toMatchObject({ fileReads: { entries: [expect.objectContaining({ path: '/project/example.ts' })] } });
    await ctx.expectResumeMatches();
    await ctx.dispose();
  });

  it('rescues an auto-strategy summary after exhausting the bounded terminal-stream retries', async () => {
    let attempts = 0;
    let firstFailure!: () => void;
    const started = new Promise<void>(resolve => { firstFailure = resolve; });
    const ctx = testAgent({ initialConfig: { providers: {}, loopControl: { compactionMaxAttempts: 3 } }, generate: async (_chat, _system, _tools, _history, callbacks) => {
      attempts += 1;
      await callbacks?.onMessagePart?.({ type: 'text', text: 'Discard this failed summary.' });
      const error = markProviderEventError(new APIStatusError(502, 'stream ended'), 'gateway_stream_terminal_error');
      noteExecutedRequestDelivery(error);
      attachErrorDetails(error, { upstream_retryable: false });
      firstFailure();
      throw error;
    } });
    try {
      await stalledWindow(ctx);
      const service = ctx.get(IAgentFullCompactionService);
      service.setContextStrategyOverride('auto');
      expect(service.begin({ source: 'manual' })).toBe(true);
      const task = service.compacting!;
      await started;
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await task.promise;
      expect(attempts).toBe(3);
      expect(result).toMatchObject({ strategy: 'relay', fallbackFrom: 'summarize', reasonCodes: expect.arrayContaining(['notes_not_advanced', 'summarize_failed_relay_rescue']) });
      vi.useRealTimers();
      expect(JSON.stringify(await ctx.persistedWireRecords())).not.toContain('Discard this failed summary.');
      await ctx.expectResumeMatches();
    } finally {
      vi.useRealTimers();
      await ctx.dispose();
    }
  }, 30_000);

  it.each(['transport', 'policy'] as const)('locally rescues overflow with %s replay restrictions without another model request', async (mode) => {
    let attempts = 0;
    const error = new APIContextOverflowError(400, 'context too long');
    if (mode === 'transport') noteConfirmedRequestExecution(error);
    const ctx = testAgent({ initialConfig: { providers: {}, loopControl: { contextStrategy: 'auto', compactionMaxAttempts: 1 }, retry: {
      policies: mode === 'policy' ? [{ match: 'APIContextOverflowError', retry: false }] : [],
    } }, generate: async () => { attempts += 1; throw error; } });
    try {
      await stalledWindow(ctx);
      const service = ctx.get(IAgentFullCompactionService);
      expect(service.begin({ source: 'manual' })).toBe(true);
      expect(await service.compacting!.promise).toMatchObject({ strategy: 'relay', fallbackFrom: 'summarize', reasonCodes: expect.arrayContaining(['summarize_failed_relay_rescue']) });
      expect(attempts).toBe(1);
      expect(wireCounts(ctx, ['context.apply_compaction'])['context.apply_compaction']).toBe(1);
      await ctx.expectResumeMatches();
    } finally { await ctx.dispose(); }
  });

  it('does not rescue or commit a stalled summary cancelled while its generator is pending', async () => {
    let startedResolve!: () => void;
    let releaseResolve!: () => void;
    const started = { promise: new Promise<void>(resolve => { startedResolve = resolve; }), resolve: () => { startedResolve(); } };
    const release = { promise: new Promise<void>(resolve => { releaseResolve = resolve; }), resolve: () => { releaseResolve(); } };
    const ctx = testAgent({ initialConfig: { providers: {}, loopControl: { compactionMaxAttempts: 1 } }, generate: async () => {
      started.resolve();
      await release.promise;
      throw new APIConnectionError('late failure');
    } });
    await stalledWindow(ctx);
    const service = ctx.get(IAgentFullCompactionService);
    const before = ctx.context.get();
    expect(service.begin({ source: 'manual' })).toBe(true);
    const task = service.compacting!;
    await started.promise;
    service.cancel();
    release.resolve();
    await expect(task.promise).rejects.toBeDefined();
    expect(ctx.context.get()).toEqual(before);
    expect(wireCounts(ctx, ['context.apply_compaction'])['context.apply_compaction']).toBe(0);
    await ctx.dispose();
  });
  it('relays a recoverable tool error and does not search by tool name', async () => {
    const ctx = agent();
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.context.append({
      role: 'assistant',
      content: [{ type: 'text', text: 'I will look it up.' }],
      toolCalls: [{ type: 'function', id: 'call_lookup', name: 'spill_debug', arguments: '{"query":"moon"}' }],
      source: { ref: 'h1_lookup_call', turnId: 3, step: 1 },
    });
    ctx.context.append({
      role: 'tool',
      content: [{ type: 'text', text: 'lookup failed: exit code 1; distinctive body alpha-recoverable' }],
      toolCalls: [],
      toolCallId: 'call_lookup',
      isError: true,
      source: { ref: 'h1_lookup_result', turnId: 3, step: 1, toolCallId: 'call_lookup' },
    });
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const service = ctx.get(IAgentFullCompactionService);
    expect(service.begin({ source: 'manual' })).toBe(true);
    const result = await service.compacting!.promise;
    const summary = ctx.context.get().find((message) => message.origin?.kind === 'compaction_summary');
    const text = summary?.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n') ?? '';
    expect(result).toMatchObject({ strategy: 'relay' });
    expect(result.fallbackFrom).toBeUndefined();
    expect(result.reasonCodes).toEqual(expect.arrayContaining(['tool_error', 'requested:fresh', 'strategy_source:global']));
    expect(result.reasonCodes).not.toEqual(expect.arrayContaining(['non_replayable_result', 'debug_chain', 'multiple_sources']));
    expect(ctx.llmCalls).toHaveLength(0);
    expect(text.match(/HistoryRead \{step_id:"t3\.1"\}/g)).toHaveLength(1);
    expect(text).toContain('distinctive body alpha-recoverable');
    expect(text).not.toContain('query:"spill_debug"');
    expect(text).not.toContain("query:'spill_debug'");
  });

  it('keeps a 601-character user input verbatim and still marks a 120k input elided', async () => {
    const short = `SHORTREQ ${'y'.repeat(592)}`;
    expect(short).toHaveLength(601);
    const shortCtx = agent();
    shortCtx.appendExchange(1, short, 'old assistant one', 20);
    shortCtx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const shortService = shortCtx.get(IAgentFullCompactionService);
    expect(shortService.begin({ source: 'manual' })).toBe(true);
    const shortResult = await shortService.compacting!.promise;
    expect(shortResult).toMatchObject({ strategy: 'relay' });
    expect(shortResult.reasonCodes).not.toContain('user_input_elided');
    expect(shortCtx.llmCalls).toHaveLength(0);
    expect(shortCtx.compactHistory().some((message) => message.text === short)).toBe(true);

    const longText = `LONGREQ ${'x'.repeat(120_000)}`;
    const longCtx = agent();
    longCtx.appendExchange(1, longText, 'old assistant one', 20);
    longCtx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    longCtx.mockNextResponse({ type: 'text', text: 'Fallback summary for the oversized input.' });
    const longService = longCtx.get(IAgentFullCompactionService);
    expect(longService.begin({ source: 'manual' })).toBe(true);
    const longResult = await longService.compacting!.promise;
    expect(longResult).toMatchObject({ strategy: 'summarize', fallbackFrom: 'relay' });
    expect(longResult.reasonCodes).toContain('user_input_elided');
    expect(longCtx.llmCalls.length).toBeGreaterThan(0);
    expect(longCtx.compactHistory().some((message) => message.text === longText)).toBe(false);
  });

  it('keeps one user image, carries dropped tool media through a second relay, and keeps a shared URL', async () => {
    const sharedUrl = 'data:image/png;base64,shared';
    const userImage: ContentPart = { type: 'image_url', imageUrl: { url: sharedUrl, id: 'user-diagram' } };
    const toolImage: ContentPart = { type: 'image_url', imageUrl: { url: sharedUrl, id: 'tool-diagram' } };
    const audio: ContentPart = {
      type: 'audio_url',
      audioUrl: {
        url: 'kimi-file://file-audio-1',
        id: 'audio-1',
        attachment: { fileId: 'file-audio-1', mimeType: 'audio/wav', size: 128 },
      },
    };
    const ctx = agent();
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.context.append({
      role: 'user',
      origin: { kind: 'user' },
      content: [{ type: 'text', text: 'keep this diagram' }, userImage, audio],
      toolCalls: [],
    });
    ctx.context.append({
      role: 'assistant',
      content: [{ type: 'text', text: 'I will look it up.' }],
      toolCalls: [{ type: 'function', id: 'call_media', name: 'Lookup', arguments: '{}' }],
    });
    ctx.context.append({
      role: 'tool',
      content: [{ type: 'text', text: 'tool image body' }, toolImage],
      toolCalls: [],
      toolCallId: 'call_media',
    });
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const before = ctx.context.get().slice();
    const service = ctx.get(IAgentFullCompactionService);
    expect(service.begin({ source: 'manual' })).toBe(true);
    const first = await service.compacting!.promise;
    expect(first).toMatchObject({ strategy: 'relay' });
    expect(first.reasonCodes).not.toContain('non_text_result');
    expect(ctx.llmCalls).toHaveLength(0);
    const expectMediaOwnership = (messages: readonly ContextMessage[]) => {
      const user = messages.find((message) => message.content.includes(userImage));
      const tool = messages.find((message) => message.content.includes(toolImage));
      const call = messages.find((message) => message.toolCalls.some((entry) => entry.id === 'call_media'));
      const recent = messages.find((message) => message.content.some((part) => part.type === 'text' && part.text === 'recent user two'));
      expect(user).toEqual(before.find((message) => message.content.includes(userImage)));
      expect(tool).toEqual(before.find((message) => message.toolCallId === 'call_media'));
      expect(tool).toMatchObject({ role: 'tool', toolCallId: 'call_media' });
      expect(call?.toolCalls).toEqual(before.find((message) => message.toolCalls.some((entry) => entry.id === 'call_media'))?.toolCalls);
      expect(messages.filter((message) => message.role === 'tool')).toEqual([tool]);
      expect(messages.indexOf(user!)).toBeLessThan(messages.indexOf(call!));
      expect(messages.indexOf(call!)).toBeLessThan(messages.indexOf(tool!));
      expect(messages.indexOf(tool!)).toBeLessThan(messages.indexOf(recent!));
      expect(messages.find((message) => message.origin?.kind === 'compaction_summary')?.content.every((part) => part.type === 'text')).toBe(true);
    };
    const live = ctx.context.get();
    expectMediaOwnership(live);
    expect(partCount(live, userImage)).toBe(1);
    expect(partCount(live, audio)).toBe(1);
    expect(partCount(live, toolImage)).toBe(1);
    expect(urlCount(live, sharedUrl)).toBe(2);
    const replayed = applyContextCompactionRecord(before, takeCompactionApply(ctx));
    expect(compactionShape(replayed)).toEqual(compactionShape(live));
    expect(partCount(replayed, userImage)).toBe(1);
    expect(partCount(replayed, toolImage)).toBe(1);

    ctx.appendExchange(3, 'later user three', 'later assistant three', 90);
    const beforeSecond = ctx.context.get().slice();
    expect(service.begin({ source: 'manual' })).toBe(true);
    const second = await service.compacting!.promise;
    expect(second).toMatchObject({ strategy: 'relay' });
    expect(second.reasonCodes).not.toContain('non_text_result');
    expect(ctx.llmCalls).toHaveLength(0);
    const again = ctx.context.get();
    expect(again.filter((message) => message.origin?.kind === 'compaction_summary')).toHaveLength(1);
    expectMediaOwnership(again);
    expect(partCount(again, userImage)).toBe(1);
    expect(partCount(again, audio)).toBe(1);
    expect(partCount(again, toolImage)).toBe(1);
    expect(urlCount(again, sharedUrl)).toBe(2);
    const replayedSecond = applyContextCompactionRecord(beforeSecond, takeCompactionApply(ctx));
    expect(compactionShape(replayedSecond)).toEqual(compactionShape(again));
    await ctx.expectResumeMatches();
  });

  it('falls back when carried media tokens exceed the reserved window and relays the same text without them', async () => {
    const wide = testAgent({
      initialConfig: { providers: {}, loopControl: { reservedContextSize: 0, contextStrategy: 'fresh' } },
    });
    wide.configure({
      provider: PROVIDER,
      modelCapabilities: { ...CAPABILITIES, max_context_tokens: 2_000_000 },
    });
    appendDroppedToolMedia(wide, []);
    const wideService = wide.get(IAgentFullCompactionService);
    expect(wideService.begin({ source: 'manual' })).toBe(true);
    const measured = await wideService.compacting!.promise;
    expect(measured).toMatchObject({ strategy: 'relay' });
    const windowTokens = measured.tokensAfter + 2_000;

    const control = testAgent({
      initialConfig: { providers: {}, loopControl: { reservedContextSize: 0, contextStrategy: 'fresh' } },
    });
    control.configure({
      provider: PROVIDER,
      modelCapabilities: { ...CAPABILITIES, max_context_tokens: windowTokens },
    });
    appendDroppedToolMedia(control, []);
    const controlService = control.get(IAgentFullCompactionService);
    expect(controlService.getAutoCompact()).toMatchObject({
      effectiveMaxContextTokens: windowTokens,
      reservedContextTokens: 0,
    });
    expect(controlService.begin({ source: 'manual' })).toBe(true);
    const controlResult = await controlService.compacting!.promise;
    expect(controlResult).toMatchObject({ strategy: 'relay' });
    expect(controlResult.fallbackFrom).toBeUndefined();
    expect(controlResult.tokensAfter).toBeLessThanOrEqual(windowTokens);
    expect(control.llmCalls).toHaveLength(0);

    const images: ContentPart[] = Array.from({ length: 3 }, (_, index) => ({
      type: 'image_url',
      imageUrl: { url: `https://media.example/dropped-${String(index)}`, id: `dropped-${String(index)}` },
    }));
    const crowded = testAgent({
      initialConfig: { providers: {}, loopControl: { reservedContextSize: 0, contextStrategy: 'fresh' } },
    });
    crowded.configure({
      provider: PROVIDER,
      modelCapabilities: { ...CAPABILITIES, max_context_tokens: windowTokens },
    });
    crowded.mockNextResponse({ type: 'text', text: 'Media budget fallback summary.' });
    appendDroppedToolMedia(crowded, images);
    const crowdedService = crowded.get(IAgentFullCompactionService);
    expect(crowdedService.begin({ source: 'manual' })).toBe(true);
    const crowdedResult = await crowdedService.compacting!.promise;
    expect(crowdedResult).toMatchObject({ strategy: 'summarize', fallbackFrom: 'relay' });
    expect(crowdedResult.reasonCodes).toContain('projected_too_large');
    expect(crowdedResult.reasonCodes).not.toContain('non_text_result');
    expect(crowded.llmCalls.length).toBeGreaterThan(0);
  });

  it('carries an unreviewed handoff and a new user requirement without forging review', async () => {
    const ctx = agent();
    ctx.context.append({
      role: 'user',
      origin: { kind: 'compaction_summary' },
      content: [{ type: 'text', text: 'Earlier handoff without review.' }],
      toolCalls: [],
      source: { ref: 'handoff-prev' },
    });
    ctx.appendExchange(1, 'Ship the blue cover, not the red one.', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const service = ctx.get(IAgentFullCompactionService);
    expect(service.begin({ source: 'manual' })).toBe(true);
    const result = await service.compacting!.promise;
    const text = ctx.context.get().flatMap((message) => message.content.flatMap((part) => part.type === 'text' ? [part.text] : [])).join('\n');
    expect(result).toMatchObject({ strategy: 'relay' });
    expect(result.fallbackFrom).toBeUndefined();
    expect(result.reasonCodes).toEqual(expect.arrayContaining(['notes_missing', 'handoff_unreviewed']));
    expect(ctx.llmCalls).toHaveLength(0);
    expect(ctx.compactHistory().some((message) => message.text === 'Ship the blue cover, not the red one.')).toBe(true);
    expect(text).toContain('HistoryRead {ref:"handoff-prev"}');
    expect(text).toContain('## Pending handoff reviews');
    expect(text).toContain('handoff review pending');
    expect(text).not.toContain('handoff review recorded');
    expect(ctx.get(ISessionTodoService).getNotes('main').meta?.reviewedMessageId).toBeUndefined();
  });

  it('keeps an explicit summarize request on the model and an explicit relay instruction in the handoff', async () => {
    const summarized = agent();
    summarized.appendExchange(1, 'old user one', 'old assistant one', 20);
    summarized.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    summarized.mockNextResponse({ type: 'text', text: 'Explicit model summary.' });
    const summarize = summarized.get(IAgentFullCompactionService);
    expect(summarize.begin({ source: 'manual', strategy: 'summarize' })).toBe(true);
    const summarizedResult = await summarize.compacting!.promise;
    expect(summarizedResult).toMatchObject({ strategy: 'summarize' });
    expect(summarizedResult.reasonCodes).toEqual(expect.arrayContaining(['requested:summarize', 'strategy_source:request']));
    expect(summarized.llmCalls).toHaveLength(1);

    const relayed = agent();
    relayed.appendExchange(1, 'old user one', 'old assistant one', 20);
    relayed.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    relayed.mockNextResponse({ type: 'text', text: 'This model call must not happen.' });
    const relay = relayed.get(IAgentFullCompactionService);
    expect(relay.begin({ source: 'manual', strategy: 'relay', instruction: 'Keep the deployment window.' })).toBe(true);
    const relayResult = await relay.compacting!.promise;
    const relayText = relayed.context.get().find((message) => message.origin?.kind === 'compaction_summary')?.content
      .flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n') ?? '';
    expect(relayResult).toMatchObject({ strategy: 'relay' });
    expect(relayResult.reasonCodes).toEqual(expect.arrayContaining(['requested:relay', 'strategy_source:request']));
    expect(relayed.llmCalls).toHaveLength(0);
    expect(relayText).toContain('## Compaction instruction\nKeep the deployment window.');

    const instructed = agent('auto');
    instructed.appendExchange(1, 'old user one', 'old assistant one', 20);
    instructed.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    instructed.mockNextResponse({ type: 'text', text: 'Instruction stayed with the summarizer.' });
    const auto = instructed.get(IAgentFullCompactionService);
    expect(auto.begin({ source: 'manual', instruction: 'Summarize the deployment window.' })).toBe(true);
    const autoResult = await auto.compacting!.promise;
    expect(autoResult).toMatchObject({ strategy: 'summarize', fallbackFrom: 'relay' });
    expect(autoResult.reasonCodes).toContain('manual_instruction');
    expect(instructed.llmCalls).toHaveLength(1);
    expect(instructed.llmCalls[0]?.history.some((message) => message.content.some((part) => part.type === 'text' && part.text.includes('Summarize the deployment window.')))).toBe(true);
  });

  it('keeps a signed tool exchange through relay, restore, and the next request', async () => {
    const ctx = agent();
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'old user two', 'old assistant two', 40);
    ctx.appendExchange(3, 'old user three', 'old assistant three', 60);
    ctx.context.append({
      role: 'user',
      origin: { kind: 'user' },
      content: [{ type: 'text', text: 'sign the last exchange' }],
      toolCalls: [],
    });
    ctx.context.append({
      role: 'assistant',
      content: [{ type: 'text', text: 'calling lookup' }],
      toolCalls: [{
        type: 'function',
        id: 'call_signed',
        name: 'Lookup',
        arguments: '{"query":"moon"}',
        extras: { thought_signature_b64: SIGNATURE },
      }],
    });
    ctx.context.append({
      role: 'tool',
      content: [{ type: 'text', text: 'lookup result body alpha-signed' }],
      toolCalls: [],
      toolCallId: 'call_signed',
    });
    const service = ctx.get(IAgentFullCompactionService);
    expect(service.begin({ source: 'auto' })).toBe(true);
    const result = await service.compacting!.promise;
    expect(result).toMatchObject({ strategy: 'relay' });
    expect(ctx.llmCalls).toHaveLength(0);
    const signed = (): ContextMessage | undefined => ctx.context.get().find((message) => message.toolCalls.some((call) => call.id === 'call_signed'));
    expect(signed()?.toolCalls[0]?.extras).toEqual({ thought_signature_b64: SIGNATURE });
    await ctx.expectResumeMatches();
    expect(signed()?.toolCalls[0]?.extras).toEqual({ thought_signature_b64: SIGNATURE });
    ctx.mockNextResponse({ type: 'text', text: 'Continued after the signed exchange.' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Continue with the signed exchange' }] });
    await ctx.untilTurnEnd();
    const next = ctx.llmCalls.at(-1);
    const carried = next?.history.find((message) => message.toolCalls.some((call) => call.id === 'call_signed'));
    expect(carried?.toolCalls[0]?.extras).toEqual({ thought_signature_b64: SIGNATURE });
  });

  it('retries the same relay result after flush fails and does not announce success early', async () => {
    const ctx = agent();
    ctx.appendExchange(1, 'old user one', 'old assistant one', 20);
    ctx.appendExchange(2, 'recent user two', 'recent assistant two', 80);
    const service = ctx.get(IAgentFullCompactionService);
    const dispatcher = (service as unknown as { dispatcher: { flush: () => Promise<void> } }).dispatcher;
    const original = dispatcher.flush.bind(dispatcher);
    let blocked = true;
    const flush = vi.spyOn(dispatcher, 'flush').mockImplementation(async () => {
      if (blocked) throw new Error('disk full');
      return original();
    });
    expect(service.begin({ source: 'manual' })).toBe(true);
    const active = service.compacting!;
    const first = active.promise;
    await expect(first).rejects.toMatchObject({ name: 'CompactionPersistError' });
    blocked = false;
    expect(service.isCompacting()).toBe(true);
    expect(ctx.agentState.get(fullCompactionKey).phase).toBe('running');
    expect(ctx.llmCalls).toHaveLength(0);
    expect(wireCounts(ctx, ['context.apply_compaction', 'full_compaction.complete', 'full_compaction.cancel'])).toEqual({
      'context.apply_compaction': 1,
      'full_compaction.complete': 0,
      'full_compaction.cancel': 0,
    });
    expect(service.begin({ source: 'manual', strategy: 'summarize' })).toBe(true);
    expect(service.compacting).toBe(active);
    expect(active.promise).not.toBe(first);
    const result = await active.promise;
    flush.mockRestore();
    expect(result).toMatchObject({ strategy: 'relay' });
    expect(result.fallbackFrom).toBeUndefined();
    expect(ctx.agentState.get(fullCompactionKey).phase).toBe('idle');
    expect(ctx.agentState.get(panelAccountingKey).successfulCompactions).toBe(1);
    expect(ctx.llmCalls).toHaveLength(0);
    expect(wireCounts(ctx, ['context.apply_compaction', 'full_compaction.complete', 'full_compaction.cancel'])).toEqual({
      'context.apply_compaction': 0,
      'full_compaction.complete': 1,
      'full_compaction.cancel': 0,
    });
    await ctx.expectResumeMatches();
  });

  it('cancels a failed flush without rolling back the apply or leaving compaction running', async () => {
    const { ctx, service, flush } = await holdFailedFlush();
    const summary = ctx.context.get().find((message) => message.origin?.kind === 'compaction_summary');
    const length = ctx.context.get().length;
    expect(summary).toBeDefined();
    expect(service.isCompacting()).toBe(true);
    expect(ctx.agentState.get(fullCompactionKey).phase).toBe('running');
    expect(ctx.get(IAgentLoopService).tryAcquireQuiescence()).toBeUndefined();
    flush.mockRestore();
    service.cancel();
    const lease = ctx.get(IAgentLoopService).tryAcquireQuiescence();
    expect(lease).toBeDefined();
    await lease?.dispose();
    expect(service.isCompacting()).toBe(false);
    expect(ctx.agentState.get(fullCompactionKey).phase).toBe('idle');
    expect(ctx.agentState.get(panelAccountingKey).successfulCompactions).toBe(0);
    expect(ctx.context.get()).toHaveLength(length);
    expect(ctx.context.get().find((message) => message.origin?.kind === 'compaction_summary')).toBe(summary);
    expect(rpcCount(ctx, 'compaction.cancelled')).toBe(1);
    expect(rpcCount(ctx, 'compaction.completed')).toBe(0);
    const records = await ctx.persistedWireRecords();
    expect(wireTypeCount(records, 'context.apply_compaction')).toBe(1);
    expect(wireTypeCount(records, 'full_compaction.complete')).toBe(0);
    expect(wireTypeCount(records, 'full_compaction.cancel')).toBe(1);
    ctx.mockNextResponse({ type: 'text', text: 'Continued after cancelling the failed save.' });
    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Continue after cancelling the failed save' }] });
    await ctx.untilTurnEnd();
    expect(ctx.llmCalls).toHaveLength(1);
    expect(ctx.agentState.get(fullCompactionKey).phase).toBe('idle');
    expect(service.isCompacting()).toBe(false);
    expect(ctx.context.get().find((message) => message.origin?.kind === 'compaction_summary')).toBe(summary);
    await expectColdRestoreContinues(records);
  });

  it('disposes a failed flush without rolling back the apply or leaving compaction running', async () => {
    const { ctx, service, flush } = await holdFailedFlush();
    const summary = ctx.context.get().find((message) => message.origin?.kind === 'compaction_summary');
    const length = ctx.context.get().length;
    expect(summary).toBeDefined();
    expect(ctx.agentState.get(fullCompactionKey).phase).toBe('running');
    expect(ctx.get(IAgentLoopService).tryAcquireQuiescence()).toBeUndefined();
    flush.mockRestore();
    await (service as unknown as { dispose(): void | Promise<void> }).dispose();
    const lease = ctx.get(IAgentLoopService).tryAcquireQuiescence();
    expect(lease).toBeDefined();
    await lease?.dispose();
    expect(service.isCompacting()).toBe(false);
    expect(ctx.agentState.get(fullCompactionKey).phase).toBe('idle');
    expect(ctx.agentState.get(panelAccountingKey).successfulCompactions).toBe(0);
    expect(ctx.context.get()).toHaveLength(length);
    expect(ctx.context.get().find((message) => message.origin?.kind === 'compaction_summary')).toBe(summary);
    expect(rpcCount(ctx, 'compaction.cancelled')).toBe(1);
    expect(rpcCount(ctx, 'compaction.completed')).toBe(0);
    const records = await ctx.persistedWireRecords();
    expect(wireTypeCount(records, 'context.apply_compaction')).toBe(1);
    expect(wireTypeCount(records, 'full_compaction.complete')).toBe(0);
    expect(wireTypeCount(records, 'full_compaction.cancel')).toBe(1);
    await expectColdRestoreContinues(records);
  });

  it('keeps an explicit threshold positive inside a 32k window with a 50k reserve', () => {
    const resolved = resolveAutoCompact({
      modelAlias: 'test',
      modelCapabilities: { ...UNKNOWN_CAPABILITY, max_context_tokens: 32_000 },
      maxOutputSize: undefined,
      alwaysThinking: undefined,
      thinkingLevel: 'off',
      reservedContextSize: 50_000,
      compactionTriggerRatio: undefined,
      compactionMaxAttempts: undefined,
      compactionSoftContextSize: undefined,
      profileAutoCompact: 20_000,
    });
    expect(resolved.tokens).toBe(32_000);
    expect(resolved.tokens).toBeGreaterThan(0);
    expect(resolved.tokens).toBeLessThanOrEqual(32_000);

    const ctx = testAgent({
      initialConfig: { providers: {}, loopControl: { autoCompact: '60%', reservedContextSize: 50_000 } },
    });
    ctx.configure({
      provider: PROVIDER,
      modelCapabilities: { ...CAPABILITIES, max_context_tokens: 32_000 },
    });
    const live = ctx.get(IAgentFullCompactionService).getAutoCompact();
    expect(live.source).not.toBe('legacy');
    expect(live.tokens).toBeGreaterThan(0);
    expect(live.tokens).toBeLessThanOrEqual(32_000);
  });

  it('stops on attempt 1 and rescues automatic compaction via relay when buffered summary hits Gemini soft safety stream cut', async () => {
    let attempts = 0;
    const ctx = testAgent({
      initialConfig: { providers: {}, loopControl: { contextStrategy: 'summarize', compactionMaxAttempts: 3 } },
      generate: async (_chat, _system, _tools, _history, callbacks) => {
        attempts += 1;
        await callbacks?.onMessagePart?.({
          type: 'text',
          text: "Partial summary.\nThis request was blocked by Gemini's filters. Learn more at https://cloud.google.com/vertex-ai/generative-ai/use-policy",
        });
        const error = markProviderEventError(new APIStatusError(502, 'Upstream stream ended before a terminal event'), 'gateway_stream_terminal_error');
        throw error;
      },
    });
    try {
      await stalledWindow(ctx);
      const service = ctx.get(IAgentFullCompactionService);
      expect(service.begin({ source: 'auto' })).toBe(true);
      const result = await service.compacting!.promise;
      expect(attempts).toBe(1);
      expect(result).toMatchObject({
        strategy: 'relay',
        fallbackFrom: 'summarize',
        reasonCodes: expect.arrayContaining(['summarize_failed_relay_rescue']),
      });
      expect(JSON.stringify(await ctx.persistedWireRecords())).not.toContain("blocked by Gemini's filters");
      await ctx.expectResumeMatches();
    } finally {
      await ctx.dispose();
    }
  });

  it('rescues default unconfigured automatic summarize via safe relay after exhausting bounded terminal-stream retries', async () => {
    let attempts = 0;
    let firstFailure!: () => void;
    const started = new Promise<void>(resolve => { firstFailure = resolve; });
    const ctx = testAgent({
      initialConfig: { providers: {}, loopControl: { compactionMaxAttempts: 3 } },
      generate: async (_chat, _system, _tools, _history, callbacks) => {
        attempts += 1;
        await callbacks?.onMessagePart?.({ type: 'text', text: 'Discard this failed default summary.' });
        const error = markProviderEventError(new APIStatusError(502, 'stream ended'), 'gateway_stream_terminal_error');
        noteExecutedRequestDelivery(error);
        attachErrorDetails(error, { upstream_retryable: false });
        firstFailure();
        throw error;
      },
    });
    try {
      await stalledWindow(ctx);
      const service = ctx.get(IAgentFullCompactionService);
      expect(service.getContextStrategy()).toMatchObject({ strategy: 'summarize', source: 'default' });
      expect(service.begin({ source: 'auto' })).toBe(true);
      const task = service.compacting!;
      await started;
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(60_000);
      const result = await task.promise;
      expect(attempts).toBe(3);
      expect(result).toMatchObject({
        strategy: 'relay',
        fallbackFrom: 'summarize',
        reasonCodes: expect.arrayContaining(['summarize_failed_relay_rescue']),
      });
      vi.useRealTimers();
      expect(JSON.stringify(await ctx.persistedWireRecords())).not.toContain('Discard this failed default summary.');
      await ctx.expectResumeMatches();
    } finally {
      vi.useRealTimers();
      await ctx.dispose();
    }
  }, 30_000);
});
