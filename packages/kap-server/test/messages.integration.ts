import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  AGENT_WIRE_RECORD_KEY,
  IAgentContextMemoryService,
  IAgentExecutionService,
  IAgentGoalService,
  IAgentLLMRequesterService,
  IAgentLoopService,
  IAgentStateService,
  IAgentTaskService,
  IAgentLifecycleService,
  IAgentProfileService,
  IAgentScopeContext,
  IAgentPromptService,
  IAppendLogStore,
  IAuthSummaryService,
  IFileSystemStorageService,
  IQueryStore,
  IWireService,
  ensureMainAgent,
  getLiveSessionById,
  isUndoAnchor,
  IModelCatalog,
  ISessionInteractionService,
  ISessionMetadata,
  contextTranscriptMessageId,
  ISessionManager,
  ISessionContext,
  ISessionActivityView,
  ISessionExecutionControl,
  ISessionHistoryMutationService,
  ISessionToolPolicy,
  IThreadCommunicationService,
  IThreadCreateTool,
  peerSendCapability,
  SEND_PEER_THREAD_MESSAGE,
  IWorkspaceInstanceManager,
  closeSessionById,
  resumeSessionById,
  type ContextMessage,
  type ScopeSeed,
  type WireRecord,
} from '@kiki/agent-core-v2';
import type { Model } from '@kiki/agent-core-v2/kosong/model/catalog';
import { externalExecutorKey } from '@kiki/agent-core-v2/agent/execution/externalExecutorOps';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKlient } from '@kiki/klient/http';
import { WebSocket } from 'ws';
import { SessionController } from '../../session-core/src/session/sessionController';
import { createSessionTransport } from '../../session-core/src/session/klientTransport';
import { agentTranscriptToBlocks, assistantMessageIdFromBlock } from '../../session-core/src/session/transcript';
import { projectMessageView } from '../../session-core/src/session/messageView';
import type { TranscriptResponse } from '@kiki/transcript';
import * as wireRecords from '@kiki/transcript-live/wireRecords';

import { type RunningServer, startServer } from '../src/start';
import { TranscriptService } from '../src/services/transcript/transcriptService';
import {
  MESSAGE_HISTORY_CACHE_MAX_ENTRY_BYTES,
  MESSAGE_HISTORY_SPILL_MAX_BYTES,
  messageHistoryCacheReport,
} from '../src/services/messages/messageHistory';
import { setStopActiveWorkTimeoutForTesting } from '../src/services/messages/stopActiveWork';
import { SessionEventBroadcaster } from '../src/transport/ws/v1/sessionEventBroadcaster';
import { SessionViewTarget } from '../src/transport/klient/sessionViewTarget';
import type { EventEnvelope } from '../src/transport/ws/v1/sessionEventJournal';
import { ErrorCode } from '@kiki/protocol';
import { PROMPT_BODY_LIMIT_BYTES } from '../src/routes/prompts';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';
import { authHeaders } from './helpers/auth';
import { solidPng } from './helpers/png';

interface Envelope<T> {
  code: number;
  msg: string;
  data: T;
  request_id: string;
  details?: unknown;
}

interface MessageWire {
  id: string;
  session_id: string;
  role: string;
  content: { type: string; [key: string]: unknown }[];
  created_at: string;
  metadata?: Record<string, unknown>;
}

interface PageWire {
  items: MessageWire[];
  has_more: boolean;
}

interface PromptWire {
  prompt_id: string;
  user_message_id: string;
  status: string;
  content: unknown;
  created_at: string;
  goal_paused?: boolean;
}

const MSG_ID = /^msg_.+/;

describe('server-v2 /api/sessions/{sid}/messages', () => {
  let server: RunningServer | undefined;
  let home: string | undefined;
  let base: string;
  let seeds: ScopeSeed | undefined;
  let modelRequestCount = 0;
  let modelAnswer = 'fixture answer';
  let lastModelInput: readonly ContextMessage[] = [];
  let modelRequestMode: 'complete' | 'pending' | 'fail' = 'complete';
  let modelRequestStarted: (() => void) | undefined;
  let modelRequestGate: Promise<void> | undefined;

  beforeEach(async () => {
    modelRequestCount = 0;
    modelAnswer = 'fixture answer';
    lastModelInput = [];
    modelRequestMode = 'complete';
    modelRequestStarted = undefined;
    modelRequestGate = undefined;
    home = await mkdtemp(join(tmpdir(), 'kimi-server-v2-messages-'));
    const fixtureModel = {
      id: 'stub',
      name: 'stub',
      aliases: [],
      protocol: 'openai',
      headers: {},
      capabilities: {
        image_in: false,
        video_in: false,
        audio_in: false,
        thinking: true,
        tool_use: false,
        max_context_tokens: 100000,
      },
      maxContextSize: 100000,
      supportEfforts: ['low', 'high'],
      defaultEffort: 'high',
      alwaysThinking: false,
      providerName: 'stub',
      imagePolicy: { acceptedTypes: new Set(['image/png']), convertUnsupported: 'off' },
      authProvider: { getAuth: async () => ({ apiKey: 'fixture' }) },
    } as Model;
    const modelCatalog: IModelCatalog = {
      _serviceBrand: undefined,
      get: () => fixtureModel,
      getRequester: () => ({
        model: fixtureModel,
        request: async function* (input, signal) {
          modelRequestCount += 1;
          lastModelInput = input.messages;
          if (modelRequestGate !== undefined) {
            const gate = modelRequestGate;
            modelRequestGate = undefined;
            modelRequestStarted?.();
            await gate;
          }
          if (modelRequestMode === 'fail') throw new Error('fixture failure before assistant output');
          if (modelRequestMode === 'pending') {
            modelRequestStarted?.();
            yield { type: 'part' as const, part: { type: 'text' as const, text: 'partial answer' } };
            await new Promise<void>((resolve) => {
              if (signal?.aborted === true) resolve();
              else signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            signal?.throwIfAborted();
          }
          yield {
            type: 'finish' as const,
            message: { role: 'assistant' as const, content: [{ type: 'text' as const, text: modelAnswer }], toolCalls: [] },
            providerFinishReason: 'completed' as const,
          };
        },
      }),
      getConnectionRequester: () => { throw new Error('not exercised'); },
      getConnectionEndpoint: () => { throw new Error('not exercised'); },
      inspect: () => {
        throw new Error('modelCatalog.inspect not exercised in this test');
      },
      ping: () => {
        throw new Error('modelCatalog.ping not exercised in this test');
      },
      findByName: () => [],
      listModels: async () => [],
      listProviders: async () => [],
      getProvider: async () => {
        throw new Error('modelCatalog.getProvider not exercised in this test');
      },
      setDefaultModel: async () => {
        throw new Error('modelCatalog.setDefaultModel not exercised in this test');
      },
    };
    seeds = [
      [IModelCatalog, modelCatalog],
      [IAuthSummaryService, {
        _serviceBrand: undefined,
        summarize: async () => [],
        ensureReady: async () => {},
      }],
    ];
    await boot();
  });

  async function boot(): Promise<void> {
    server = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home as string,
      logLevel: 'silent',
      seeds,
    });
    base = `http://127.0.0.1:${server.port}`;
  }

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    if (home !== undefined) {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      home = undefined;
    }
  });

  async function getJson<T>(path: string): Promise<{ status: number; body: Envelope<T> }> {
    const res = await fetch(`${base}${path}`, {
      headers: authHeaders(server as RunningServer),
    } as never);
    return { status: res.status, body: (await res.json()) as Envelope<T> };
  }

  async function postJson<T>(path: string, payload: unknown): Promise<Envelope<T>> {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: authHeaders(server as RunningServer, { 'content-type': 'application/json' }),
      body: JSON.stringify(payload),
    } as never);
    return (await res.json()) as Envelope<T>;
  }

  async function uploadFixtureFile(bytes: Uint8Array, name: string, mediaType: string): Promise<{ id: string; size: number }> {
    const form = new FormData();
    form.set('file', new Blob([Uint8Array.from(bytes).buffer], { type: mediaType }), name);
    const response = await fetch(`${base}/api/files`, {
      method: 'POST',
      headers: authHeaders(server as RunningServer),
      body: form,
    } as never);
    const body = (await response.json()) as Envelope<{ id: string; size: number }>;
    expect(body.code, JSON.stringify(body)).toBe(0);
    return body.data;
  }

  async function deleteFixtureFile(fileId: string): Promise<void> {
    const response = await fetch(`${base}/api/files/${fileId}`, {
      method: 'DELETE',
      headers: authHeaders(server as RunningServer),
    } as never);
    const body = (await response.json()) as Envelope<{ deleted: boolean }>;
    expect(body.code, JSON.stringify(body)).toBe(0);
    expect(body.data).toEqual({ deleted: true });
  }

  async function cursor(sessionId: string): Promise<{ seq: number; epoch: string }> {
    const snapshot = await getJson<{ as_of_seq: number; epoch: string }>(
      `/api/sessions/${sessionId}/snapshot`,
    );
    expect(snapshot.body.code).toBe(0);
    return { seq: snapshot.body.data.as_of_seq, epoch: snapshot.body.data.epoch };
  }

  async function stableCursor(sessionId: string): Promise<{ seq: number; epoch: string }> {
    return vi.waitFor(async () => {
      const first = await cursor(sessionId);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const second = await cursor(sessionId);
      expect(second).toEqual(first);
      return second;
    }, { timeout: 2_000, interval: 25 });
  }

  async function createSession(): Promise<string> {
    const res = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: authHeaders(server as RunningServer, { 'content-type': 'application/json' }),
      body: JSON.stringify({ metadata: { cwd: home as string }, agent_config: { permission_mode: 'manual' } }),
    } as never);
    const body = (await res.json()) as Envelope<{ id: string }>;
    expect(body.code).toBe(0);
    return body.data.id;
  }

  async function waitForTerminal(main: Awaited<ReturnType<typeof ensureMainAgent>>): Promise<void> {
    const activity = main.accessor.get(ISessionActivityView);
    if (activity.state().busy) {
      await new Promise<void>((resolve) => {
        const sub = activity.onDidChange(({ state }) => {
          if (!state.busy) {
            sub.dispose();
            resolve();
          }
        });
        if (!activity.state().busy) {
          sub.dispose();
          resolve();
        }
      });
    }
    await main.accessor.get(IAgentExecutionService).settled();
    const prompts = main.accessor.get(IAgentPromptService).list();
    expect(prompts.active).toBeUndefined();
    expect(prompts.pending).toHaveLength(0);
  }

  async function createTerminalPrompt(text: string) {
    const id = await createSession();
    const session = getLiveSessionById(server!.core.accessor, id);
    if (session === undefined) throw new Error(`session ${id} not found`);
    const main = await ensureMainAgent(session);
    await main.accessor.get(IAgentProfileService).bind({ profile: 'agent', model: 'stub', thinking: 'high' });
    const submitted = await postJson<PromptWire>(`/api/sessions/${id}/prompts`, {
      content: [{ type: 'text', text }],
    });
    expect(submitted.code, JSON.stringify(submitted)).toBe(0);
    expect(submitted.data).toMatchObject({ status: 'running' });
    await vi.waitFor(() => expect(modelRequestCount).toBeGreaterThan(0), { timeout: 5_000 });
    await waitForTerminal(main);
    return { id, main, submitted, requestCount: () => modelRequestCount };
  }

  async function readMainWireRecords(
    main: Awaited<ReturnType<typeof ensureMainAgent>>,
  ): Promise<WireRecord[]> {
    const appendLog = server!.core.accessor.get(IAppendLogStore);
    const scope = main.accessor.get(IAgentScopeContext).scope();
    await appendLog.flush(scope, AGENT_WIRE_RECORD_KEY);
    const records: WireRecord[] = [];
    for await (const record of appendLog.read<WireRecord>(scope, AGENT_WIRE_RECORD_KEY)) records.push(record);
    return records;
  }

  async function seedMainAgentMessages(
    sessionId: string,
    messages: readonly ContextMessage[],
  ): Promise<void> {
    const session = getLiveSessionById(server!.core.accessor, sessionId);
    if (session === undefined) throw new Error(`session ${sessionId} not found`);
    let agent = session.accessor.get(IAgentLifecycleService).get('main');
    if (agent === undefined) {
      agent = await session.accessor.get(IAgentLifecycleService).create({ agentId: 'main' });
    }
    if (messages.length > 0) {
      agent.accessor.get(IAgentContextMemoryService).append(...messages);
      await agent.accessor.get(IWireService).flush();
    }
  }

  it('projects a REST prompt as an ordinary user turn in the transcript', async () => {
    const { id, submitted } = await createTerminalPrompt('A REST user message.');
    const transcript = await getJson<{ items: unknown[] }>(`/api/sessions/${id}/transcript?agent_id=main&transcript_coverage_version=2`);
    expect(transcript.body.code).toBe(0);
    expect(transcript.body.data.items).toContainEqual(expect.objectContaining({
      kind: 'turn', origin: expect.objectContaining({ kind: 'user' }),
      prompt: 'A REST user message.', message: expect.objectContaining({ messageId: submitted.data.user_message_id, role: 'user' }),
    }));
    const messages = await getJson<PageWire>(`/api/sessions/${id}/messages`);
    expect(messages.body.data.items).toContainEqual(expect.objectContaining({
      id: submitted.data.user_message_id, role: 'user', metadata: { origin: { kind: 'user' } },
    }));
  });

  it('reads transcript turns strictly forward while messages after_id keeps newest-first paging', async () => {
    const { id, main } = await createTerminalPrompt('turn zero');
    for (let index = 1; index <= 4; index += 1) {
      expect((await postJson(`/api/sessions/${id}/prompts`, {
        prompt_id: `forward-${index}`, content: [{ type: 'text', text: `turn ${index}` }],
      })).code).toBe(0);
      await waitForTerminal(main);
    }
    const read = async (after: string) => {
      const result = await getJson<{ items: Array<{ kind: string; turnId?: string; prompt?: string }>; has_more: boolean }>(
        `/api/sessions/${id}/transcript?agent_id=main&transcript_coverage_version=2&after_turn=${after}&page_size=2`,
      );
      expect(result.body.code).toBe(0);
      return { turns: result.body.data.items.filter((item) => item.kind === 'turn'), hasMore: result.body.data.has_more };
    };
    const first = await read('t0');
    expect(first.turns.map((turn) => turn.turnId)).toEqual(['t1', 't2']);
    expect(first.turns.map((turn) => turn.prompt)).toEqual(['turn 1', 'turn 2']);
    expect(first.hasMore).toBe(true);
    const second = await read(first.turns.at(-1)!.turnId!);
    expect(second.turns.map((turn) => turn.turnId)).toEqual(['t3', 't4']);
    expect(second.hasMore).toBe(false);
    expect((await read('t4')).turns).toEqual([]);
    const newest = await getJson<PageWire>(`/api/sessions/${id}/messages?after_id=forward-1&page_size=2`);
    expect(newest.body.data.items.map((message) => message.content)).toEqual([
      [{ type: 'text', text: 'fixture answer' }], [{ type: 'text', text: 'turn 4' }],
    ]);
    expect(newest.body.data.has_more).toBe(true);
    const messagePath = `/api/sessions/${id}/messages?order=asc&page_size=2&after_id=`;
    const firstMessages = await getJson<PageWire>(`${messagePath}forward-1`);
    expect(firstMessages.body.data).toMatchObject({ items: [{ role: 'assistant' }, { id: 'forward-2' }], has_more: true });
    const nextMessages = await getJson<PageWire>(`${messagePath}forward-2`);
    expect(nextMessages.body.data).toMatchObject({ items: [{ role: 'assistant' }, { id: 'forward-3' }], has_more: true });
    const lastMessages = await getJson<PageWire>(`${messagePath}forward-4`);
    expect(lastMessages.body.data).toMatchObject({ items: [{ role: 'assistant' }], has_more: false });
    await closeSessionById(server!.core.accessor, id);
    expect((await read('t0')).turns.map((turn) => turn.turnId)).toEqual(['t1', 't2']);
  });

  it('keeps message ids through reload and restart and reuses removed positional ids after undo', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { id: 'explicit-user', role: 'user', content: [{ type: 'text', text: 'first' }], toolCalls: [], origin: { kind: 'user' } },
      { role: 'assistant', content: [{ type: 'text', text: 'first answer' }], toolCalls: [] },
      { role: 'user', content: [{ type: 'text', text: 'removed' }], toolCalls: [], origin: { kind: 'user' } },
      { role: 'assistant', content: [{ type: 'text', text: 'removed answer' }], toolCalls: [] },
    ]);
    const read = async () => (await getJson<PageWire>(`/api/sessions/${id}/messages`)).body.data.items;
    const before = await read();
    await closeSessionById(server!.core.accessor, id);
    expect(await read()).toEqual(before);
    await resumeSessionById(server!.core.accessor, id);
    expect(await read()).toEqual(before);
    await server!.close();
    server = undefined;
    await boot();
    expect(await read()).toEqual(before);
    const session = await resumeSessionById(server!.core.accessor, id);
    const main = await ensureMainAgent(session!);
    const memory = main.accessor.get(IAgentContextMemoryService);
    memory.undo(1);
    await main.accessor.get(IWireService).flush();
    expect((await read()).map((message) => message.id)).toEqual(before.slice(2).map((message) => message.id));
    memory.append({ role: 'user', content: [{ type: 'text', text: 'replacement' }], toolCalls: [], origin: { kind: 'user' } });
    await main.accessor.get(IWireService).flush();
    expect((await read())[0]).toMatchObject({ id: before[1]!.id, content: [{ type: 'text', text: 'replacement' }] });
    const existing = await read();
    memory.applyCompaction({ summary: 'summary', contextSummary: 'summary', compactedCount: 3, tokensBefore: 100 });
    await main.accessor.get(IWireService).flush();
    const compacted = await read();
    expect(compacted.slice(1)).toEqual(existing);
    expect(compacted[0]).toMatchObject({ id: `msg_${id}_000003`, metadata: { origin: { kind: 'compaction_summary' } } });
    await closeSessionById(server!.core.accessor, id);
    expect(await read()).toEqual(compacted);
  });

  it.each(['noGoal', 'paused'] as const)('delivers an AgentRun resume receipt to idle main over HTTP and ordered views with %s', async (goalState) => {
    const { id, main } = await createTerminalPrompt('Preserve the existing conversation.');
    const session = getLiveSessionById(server!.core.accessor, id)!;
    const child = await session.accessor.get(IAgentLifecycleService).create({
      binding: { profile: 'agent', model: 'stub', thinking: 'high' },
      delegator: { kind: 'agent', agentId: 'main' },
    });
    const client = createKlient({ endpoint: base, token: server!.localOwnerToken, WebSocket: WebSocket as unknown as typeof globalThis.WebSocket });
    const remoteMain = client.session(id).agent('main');
    await remoteMain.setPermission('yolo');
    if (goalState === 'paused') await remoteMain.createGoal({ objective: 'Finish authorized delegated work.', initialStatus: 'paused' });
    const expectedGoal = (await remoteMain.getGoal()).goal;
    let finishChild!: (result: import('@kiki/agent-core-v2/agent/llmRequester/llmRequester').AgentLLMRequestFinish) => void;
    const childResult = new Promise<import('@kiki/agent-core-v2/agent/llmRequester/llmRequester').AgentLLMRequestFinish>((resolve) => { finishChild = resolve; });
    const usage = { inputOther: 1, output: 1, inputCacheRead: 0, inputCacheCreation: 0 };
    const finalChild = { message: { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Preserved child result.' }], toolCalls: [] }, usage, providerFinishReason: 'completed' as const };
    const childRequest = vi.spyOn(child.accessor.get(IAgentLLMRequesterService), 'start').mockReturnValue({ trace: { traceId: 'held-child-result' }, result: childResult });
    const mainRequester = main.accessor.get(IAgentLLMRequesterService);
    const mainRequest = vi.spyOn(mainRequester, 'start').mockReturnValueOnce({
      trace: { traceId: 'resume-existing-child' }, result: Promise.resolve({
        message: { role: 'assistant', content: [], toolCalls: [{ type: 'function', id: 'resume-child-call', name: 'AgentRun',
          arguments: JSON.stringify({ resume: child.id, prompt: 'Finish the preserved task.', description: 'Continue authorized child', background: true }) }] },
        usage, providerFinishReason: 'completed',
      }),
    });
    const view = client.session(id).view;
    const signals: import('@kiki/klient/session-view').SessionViewSignal[] = [];
    let finishAttach!: (signal: import('@kiki/klient/session-view').SessionViewSignal) => void;
    const attached = new Promise<import('@kiki/klient/session-view').SessionViewSignal>((resolve) => { finishAttach = resolve; });
    const subscribe = view.subscribe.bind(view);
    vi.spyOn(view, 'subscribe').mockImplementation((options, callback) => subscribe(options, (signal) => {
      signals.push(signal);
      callback(signal);
      if (signal.type === 'ready' || signal.type === 'protocolError' || signal.type === 'resyncRequired') finishAttach(signal);
    }));
    const controller = new SessionController(createSessionTransport(client), view, id);
    const observations: string[][] = [];
    const unsubscribe = controller.subscribe(() => observations.push(controller.getState().blocks.map((block) => block.id)));
    let releaseSeed!: () => void;
    const seedReleased = new Promise<void>((resolve) => { releaseSeed = resolve; });
    const flushSeed = SessionEventBroadcaster.prototype.flushTranscriptSeed;
    const seed = goalState === 'paused'
      ? vi.spyOn(SessionEventBroadcaster.prototype, 'flushTranscriptSeed').mockImplementationOnce(async function (this: SessionEventBroadcaster, sessionId, target) {
        await seedReleased;
        await flushSeed.call(this, sessionId, target);
      }) : undefined;
    try {
      await controller.open();
      if (goalState === 'paused') {
        controller.flushFrames();
        expect(controller.getState()).toMatchObject({ loaded: true, transcriptReady: false, blocks: [] });
        expect(signals.some((signal) => signal.type === 'ready')).toBe(false);
        console.log(JSON.stringify({ case: 'shell-before-transcript-seed', loaded: controller.getState().loaded,
          transcriptReady: controller.getState().transcriptReady, signalTypes: signals.map((signal) => signal.type) }));
      }
      releaseSeed();
      expect((await attached).type).toBe('ready');
      controller.flushFrames();
      expect(controller.getState().transcriptReady).toBe(true);
      expect(controller.getState().blocks.some((block) => block.kind === 'user' && block.text === 'Preserve the existing conversation.')).toBe(true);
      const stableIds = controller.getState().blocks.map((block) => block.id);
      observations.length = 0;
      const resetVersion = controller.getState().transcriptResetVersion;
      await remoteMain.prompt({ input: [{ type: 'text', text: 'Continue the authorized child and wait for its receipt.' }] }, { waitFor: 'terminal' });
      await waitForTerminal(main);
      expect(mainRequest).toHaveBeenCalledTimes(2);
      expect(childRequest).toHaveBeenCalledTimes(1);
      expect(await remoteMain.getLoopStatus()).toMatchObject({ state: 'idle', pendingTurnIds: [] });
      expect(await client.session(id).agent(child.id).getLoopStatus()).toMatchObject({ state: 'running', activeTurnId: 0 });
      const tasks = await remoteMain.getTasks({ activeOnly: true });
      expect(tasks).toHaveLength(1);
      const taskId = tasks[0]!.taskId;
      expect(tasks[0]).toMatchObject({ kind: 'agent', agentId: child.id, status: 'running' });
      const toolResult = main.accessor.get(IAgentContextMemoryService).get().find((message) => message.role === 'tool' && message.toolCallId === 'resume-child-call');
      expect(JSON.stringify(toolResult)).toContain('automatic_notification: true');
      finishChild(finalChild);
      await vi.waitFor(() => { expect(mainRequest).toHaveBeenCalledTimes(3); }, { timeout: 5_000 });
      await main.accessor.get(IAgentLoopService).settled();
      await child.accessor.get(IAgentExecutionService).settled();
      await vi.waitFor(async () => {
        controller.flushFrames();
        expect(await remoteMain.getTasks({ activeOnly: true })).toHaveLength(0);
        expect(controller.getState().tasks.find((task) => task.id === taskId)?.status).toBe('completed');
        expect(controller.getState().busy).toBe(false);
      });
      const context = await remoteMain.getContext();
      expect(context.history.filter((message) => message.origin?.kind === 'task' && message.origin.taskId === taskId)).toHaveLength(1);
      expect(JSON.stringify(context.history)).toContain('Preserved child result.');
      expect((await remoteMain.getGoal()).goal).toEqual(expectedGoal);
      const records = await readMainWireRecords(main);
      const turns = records.filter((record) => record.type === 'turn.prompt');
      expect(turns).toHaveLength(3);
      expect(turns.at(-1)?.['origin']).toMatchObject({ kind: 'task', taskId, status: 'completed' });
      expect(records.filter((record) => record.type === 'task.notified')).toHaveLength(1);
      expect(controller.getState().transcriptResetVersion).toBe(resetVersion);
      expect(observations.every((ids) => stableIds.every((stableId) => ids.includes(stableId)))).toBe(true);
      expect(signals.filter((signal) => signal.type === 'protocolError' || signal.type === 'resyncRequired')).toEqual([]);
      console.log(JSON.stringify({ case: 'subagent-resume-idle-wakeup', goalState, taskId,
        turnOrigins: turns.map((turn) => turn['origin']), mainRequests: mainRequest.mock.calls.length,
        childRequests: childRequest.mock.calls.length, taskStatus: main.accessor.get(IAgentTaskService).getTask(taskId)?.status,
        transcriptResetsDuringDelivery: controller.getState().transcriptResetVersion - resetVersion }));
    } finally {
      releaseSeed();
      seed?.mockRestore();
      finishChild(finalChild);
      unsubscribe();
      controller.close();
      await client.close();
    }
  });

  it('reads cold message pages and media without restoring a session or workspace', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { id: 'saved-user', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'saved' }], toolCalls: [] },
      { role: 'assistant', content: [{ type: 'text', text: 'reply' }], toolCalls: [] },
      { id: 'saved-image', role: 'user', origin: { kind: 'user' }, content: [{ type: 'image_url', imageUrl: { url: `data:image/png;base64,${Buffer.alloc(5000, 1).toString('base64')}` } }], toolCalls: [] },
    ]);
    const warm = await getJson<PageWire>(`/api/sessions/${id}/messages`);
    await closeSessionById(server!.core.accessor, id);
    await server!.close();
    await boot();
    const manager = server!.core.accessor.get(ISessionManager);
    const acquire = vi.spyOn(manager, 'acquire');
    const resume = vi.spyOn(manager, 'resume');
    const workspaceAcquire = vi.spyOn(server!.core.accessor.get(IWorkspaceInstanceManager), 'acquire');
    const read = vi.spyOn(server!.core.accessor.get(IAppendLogStore), 'read');
    try {
      const cold = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=2`);
      expect(cold.body.code, JSON.stringify(cold.body)).toBe(0);
      expect(cold.body.data).toEqual({ items: warm.body.data.items.slice(0, 2), has_more: true });
      const older = await getJson<PageWire>(`/api/sessions/${id}/messages?before_id=${cold.body.data.items.at(-1)!.id}`);
      expect(older.body.data.items).toEqual(warm.body.data.items.slice(2));
      const single = await getJson<MessageWire>(`/api/sessions/${id}/messages/saved-image`);
      expect(single.body.data).toEqual(warm.body.data.items[0]);
      expect((await getJson<null>(`/api/sessions/${id}/messages/missing`)).body.code).toBe(40403);
      expect(acquire).not.toHaveBeenCalled();
      expect(resume).not.toHaveBeenCalled();
      expect(workspaceAcquire).not.toHaveBeenCalled();
      expect(manager.residencyReport?.()).toMatchObject({ liveSessions: 0, pinnedSessions: 0, pendingRestores: 0 });
      expect(read.mock.calls.filter(([scope, key]) => scope.endsWith('/agents/main') && key === AGENT_WIRE_RECORD_KEY)).toHaveLength(1);
      await manager.resume(id);
      const resumed = await getJson<PageWire>(`/api/sessions/${id}/messages`);
      expect(resumed.body.data).toEqual(warm.body.data);
    } finally {
      acquire.mockRestore();
      resume.mockRestore();
      workspaceAcquire.mockRestore();
      read.mockRestore();
    }
  });

  it('pins live message reads without invoking the restoring acquire path', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [{ role: 'user', content: [{ type: 'text', text: 'live' }], toolCalls: [] }]);
    const manager = server!.core.accessor.get(ISessionManager);
    const acquire = vi.spyOn(manager, 'acquire');
    try {
      const page = await getJson<PageWire>(`/api/sessions/${id}/messages`);
      expect(page.body.code).toBe(0);
      expect(page.body.data.items[0]?.content).toEqual([{ type: 'text', text: 'live' }]);
      expect(acquire).not.toHaveBeenCalled();
      expect(manager.residencyReport?.().pinnedSessions).toBe(0);
    } finally {
      acquire.mockRestore();
    }
  });

  it('cancels an in-flight cold message wire read without caching a partial transcript', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { id: 'saved-user', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'saved' }], toolCalls: [] },
    ]);
    await closeSessionById(server!.core.accessor, id);
    await server!.close();
    await boot();
    const appendLog = server!.core.accessor.get(IAppendLogStore);
    const original = appendLog.read.bind(appendLog);
    let releaseRead = (): void => {};
    let observed: AbortSignal | undefined;
    const read = vi.spyOn(appendLog, 'read').mockImplementation((scope, key, options) => {
      if (scope.endsWith('/agents/main') && key === AGENT_WIRE_RECORD_KEY) {
        if (options?.signal === undefined) throw new Error('cold wire read has no cancellation signal');
        observed = options.signal;
        const signal = options.signal;
        const held = new Promise<void>((resolve) => {
          releaseRead = resolve;
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return (async function* () {
          await held;
          if (signal.aborted) throw new DOMException('The operation was aborted', 'AbortError');
          yield* original(scope, key, options);
        })();
      }
      return original(scope, key, options);
    });
    const controller = new AbortController();
    const pending = fetch(`${base}/api/sessions/${id}/messages`, {
      headers: authHeaders(server as RunningServer),
      signal: controller.signal,
    });
    void pending.catch(() => undefined);
    try {
      await vi.waitFor(() => expect(observed).toBeDefined());
      controller.abort();
      await vi.waitFor(() => expect(observed?.aborted).toBe(true));
      await expect(pending).rejects.toThrow();
    } finally {
      releaseRead();
      read.mockRestore();
    }
    const cold = await getJson<PageWire>(`/api/sessions/${id}/messages`);
    expect(cold.body.code).toBe(0);
    expect(cold.body.data.items[0]?.content).toEqual([{ type: 'text', text: 'saved' }]);
  });

  it('returns an empty page when the session has no main agent', async () => {
    const id = await createSession();
    const { body } = await getJson<PageWire>(`/api/sessions/${id}/messages`);
    expect(body.code).toBe(0);
    expect(body.data.items).toEqual([]);
    expect(body.data.has_more).toBe(false);
  });

  it('returns an empty page when the main agent has no messages yet', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, []);
    const { body } = await getJson<PageWire>(`/api/sessions/${id}/messages`);
    expect(body.code).toBe(0);
    expect(body.data.items).toEqual([]);
  });

  it('lists spliced messages newest-first with stable ids and mapped content', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { role: 'user', content: [{ type: 'text', text: 'hi' }], toolCalls: [] },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'running' }],
        toolCalls: [{ type: 'function', id: 'call_1', name: 'Bash', arguments: '{"cmd":"ls"}' }],
      },
      { role: 'tool', content: [{ type: 'text', text: 'file.txt' }], toolCalls: [], toolCallId: 'call_1' },
    ]);

    const { body } = await getJson<PageWire>(`/api/sessions/${id}/messages`);
    expect(body.code).toBe(0);
    expect(body.data.has_more).toBe(false);
    expect(body.data.items).toHaveLength(3);
    expect(body.data.items.every((m) => MSG_ID.test(m.id))).toBe(true);
    expect(body.data.items.every((m) => m.session_id === id)).toBe(true);

    const [tool, assistant, user] = body.data.items;

    expect(user).toMatchObject({
      role: 'user',
      content: [{ type: 'text', text: 'hi' }],
    });

    expect(assistant).toMatchObject({
      role: 'assistant',
      content: [
        { type: 'text', text: 'running' },
        {
          type: 'tool_use',
          tool_call_id: 'call_1',
          tool_name: 'Bash',
          input: { cmd: 'ls' },
        },
      ],
    });

    expect(tool).toMatchObject({
      role: 'tool',
      content: [{ type: 'tool_result', tool_call_id: 'call_1', output: 'file.txt' }],
    });
  });

  it('gets a single message by id and 404s for an unknown message', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { role: 'user', content: [{ type: 'text', text: 'hi' }], toolCalls: [] },
      { role: 'assistant', content: [{ type: 'text', text: 'hello' }], toolCalls: [] },
    ]);

    const list = await getJson<PageWire>(`/api/sessions/${id}/messages`);
    const assistant = list.body.data.items.find((m) => m.role === 'assistant');
    expect(assistant).toBeDefined();

    const got = await getJson<MessageWire>(
      `/api/sessions/${id}/messages/${assistant!.id}`,
    );
    expect(got.body.code).toBe(0);
    expect(got.body.data).toMatchObject({
      id: assistant!.id,
      role: 'assistant',
      content: [{ type: 'text', text: 'hello' }],
    });

    const missing = await getJson<null>(
      `/api/sessions/${id}/messages/msg_does_not_exist`,
    );
    expect(missing.body.code).toBe(40403);
  });

  async function createSeededBranch(mode: 'verbatim' | 'fresh' | 'compact' | 'empty') {
    const id = await createSession();
    const session = getLiveSessionById(server!.core.accessor, id)!;
    const main = await ensureMainAgent(session);
    await main.accessor.get(IAgentProfileService).bind({ profile: 'agent', model: 'stub' });
    const root = `/api/sessions/${id}`;
    if (mode !== 'empty') {
      for (const text of ['earlier', 'carried']) {
        const result = await postJson(`${root}/prompts`, { prompt_id: text, content: [{ type: 'text', text }] });
        expect(result.code, result.msg).toBe(0);
        await waitForTerminal(main);
      }
    }
    const created = await postJson<{ agent_id: string }>(`${root}:branch`, {
      seed: mode === 'empty' ? 'verbatim' : mode, carry: { last: 1 }, task: 'Local task', tools_locked: true,
    });
    expect(created.code, created.msg).toBe(0);
    const branchId = created.data.agent_id;
    const agent = session.accessor.get(IAgentLifecycleService).get(branchId)!;
    await waitForTerminal(agent);
    const context = agent.accessor.get(IAgentContextMemoryService);
    const inherited = context.get().filter((message) => message.inheritedSeed);
    const task = context.get().find((message) => message.origin?.kind === 'user' && !message.inheritedSeed)!;
    expect(task.id).toBeTruthy();
    await vi.waitFor(() => { expect(session.accessor.get(ISessionActivityView).state().busy).toBe(false); }, { timeout: 5000 });
    const path = `${root}/agents/${branchId}/messages`;
    const before = await stableCursor(id);
    const content = [{ type: 'text', text: 'Edited local task' }];
    for (const [index, message] of inherited.entries()) {
      const address = contextTranscriptMessageId(id, index, message);
      for (const action of ['edit', 'regenerate']) {
        expect((await postJson(`${path}/${address}:${action}`, { expected_cursor: before, content: action === 'edit' ? content : undefined })).code).toBe(ErrorCode.MESSAGE_ACTION_UNAVAILABLE);
      }
    }
    return { id, session, main, root, branchId, agent, context, inherited, task, path, before, content };
  }

  it.each(['fresh', 'compact', 'empty'] as const)('enforces the inherited seed boundary on %s branches', async (mode) => {
    const { id, agent, context, inherited, task, path, before, content } = await createSeededBranch(mode);
    if (mode === 'empty') expect(inherited).toHaveLength(0);
    else {
      expect(inherited).toContainEqual(expect.objectContaining({ id: 'carried' }));
      expect(inherited[0]?.origin?.kind).toBe('compaction_summary');
    }
    expect((await postJson<PromptWire>(`${path}/${task.id}:edit`, { expected_cursor: before, operation_id: `edit-${mode}`, content })).code).toBe(0);
    await waitForTerminal(agent);
    if (mode === 'empty') {
      expect((await postJson(`${path}/${task.id}:regenerate`, { expected_cursor: await stableCursor(id), operation_id: 'regen-empty' })).code).toBe(0);
      await waitForTerminal(agent);
    }
    expect(context.get().filter((message) => message.inheritedSeed)).toEqual(inherited);
  });

  it('rewrites only the live branch suffix with a verbatim seed and preserves signals, idempotency, metadata, and reclamation', async () => {
    const { id, session, main, root, branchId, agent, context, inherited, task, path, before, content } = await createSeededBranch('verbatim');
    expect(inherited).toContainEqual(expect.objectContaining({ id: 'carried' }));
    const metadata = session.accessor.get(ISessionMetadata);
    expect((await postJson(`${root}:fold`, { branch_id: branchId, summary: 'Original parent copy', done: true })).code).toBe(0);
    await waitForTerminal(main);
    expect((await metadata.read()).agents?.[branchId]?.labels?.['branchSealed']).toBe('true');
    expect(main.accessor.get(IAgentContextMemoryService).get().some((entry) => entry.origin?.kind === 'branch_fold')).toBe(true);
    const parent = main.accessor.get(IAgentContextMemoryService).get();
    const lastPrompt = (await metadata.read()).lastPrompt;
    const envelopes: EventEnvelope[] = [];
    const signals: unknown[] = [];
    const view = new SessionViewTarget(id, (signal) => signals.push(signal));
    const target = { send: (event: EventEnvelope) => { envelopes.push(event); view.send(event); }, sendControl: (frame: unknown) => signals.push(frame) };
    const broadcaster = server!.broadcaster!;
    await broadcaster.subscribe(id, target, undefined, { main: 'delta', [branchId]: 'delta' });
    const baseline = envelopes.filter((event) => event.type === 'transcript.reset');
    expect(baseline).toHaveLength(2);
    const oldEpoch = (baseline.find((event) => (event.payload as { agent_id: string }).agent_id === branchId)!.payload as { cursor: { epoch: string } }).cursor.epoch;
    envelopes.length = 0;
    const edit = { expected_cursor: await stableCursor(id), operation_id: 'local-edit', content };
    const edited = await postJson<PromptWire>(`${path}/${task.id}:edit`, edit);
    expect(edited.code, JSON.stringify(edited)).toBe(0);
    expect(edited.data).toMatchObject({ agent_id: branchId, user_message_id: task.id, prompt_id: 'local-edit', content });
    await waitForTerminal(agent);
    const resets = envelopes.filter((event) => event.type === 'transcript.reset');
    expect(resets).toHaveLength(1);
    expect((resets[0]?.payload as { cursor: { epoch: string } }).cursor.epoch).not.toBe(oldEpoch);
    expect(envelopes.find((event) => event.type === 'event.session.history_rewritten')?.payload).toMatchObject({ agentId: branchId, target_message_id: task.id });
    expect(signals).toContainEqual(expect.objectContaining({ type: 'historyRewritten', agentId: branchId, targetMessageId: task.id }));
    expect(signals).toContainEqual(expect.objectContaining({ type: 'resync_required', payload: expect.objectContaining({ reason: 'history_rewritten' }) }));
    broadcaster.unsubscribe(id, target);
    const count = modelRequestCount;
    expect((await postJson(`${path}/${task.id}:edit`, edit)).data).toEqual(edited.data);
    expect((await postJson(`${path}/${task.id}:edit`, { ...edit, content: [{ type: 'text', text: 'different' }] })).code).toBe(ErrorCode.PROMPT_ID_CONFLICT);
    expect(modelRequestCount).toBe(count);
    const address = context.get().findLast((entry) => entry.role === 'assistant')?.source?.stepId;
    expect(address).toBeTruthy();
    const regenerate = { expected_cursor: await stableCursor(id), operation_id: 'local-regenerate' };
    const regenerated = await postJson(`${path}/${address}:regenerate`, regenerate);
    expect(regenerated.code, JSON.stringify(regenerated)).toBe(0);
    expect(regenerated.data).toMatchObject({ agent_id: branchId, user_message_id: task.id, prompt_id: 'local-regenerate', content });
    await waitForTerminal(agent);
    expect((await postJson(`${path}/${address}:regenerate`, regenerate)).data).toEqual(regenerated.data);
    expect(modelRequestCount).toBe(count + 1);
    expect(context.get().filter((message) => message.inheritedSeed)).toEqual(inherited);
    expect(main.accessor.get(IAgentContextMemoryService).get()).toEqual(parent);
    const after = await metadata.read();
    expect(after.lastPrompt).toBe(lastPrompt);
    expect(after.agents?.[branchId]?.labels?.['branchSealed']).toBeUndefined();
    expect(after.agents?.[branchId]?.labels?.['toolsLocked']).toBe('true');
    expect((await readMainWireRecords(agent)).filter((record) => record.type === 'context.undo')).toMatchObject([
      { count: 1, replacementPrompt: { promptId: 'local-edit' } }, { count: 1, replacementPrompt: { promptId: 'local-regenerate' } },
    ]);
    expect((await postJson(`${root}/prompts`, { agent_id: branchId, prompt_id: 'next-local', delivery_mode: 'queue', content })).code).toBe(0);
    await waitForTerminal(agent);
    const lifecycle = session.accessor.get(IAgentLifecycleService);
    await lifecycle.remove(branchId);
    expect(lifecycle.get(branchId)).toBeUndefined();
    expect((await postJson(`${path}/${address}:regenerate`, regenerate)).data).toEqual(regenerated.data);
    const restored = lifecycle.get(branchId)!;
    const latest = await stableCursor(id);
    expect((await postJson(`${path}/${task.id}:regenerate`, { expected_cursor: latest })).code).toBe(ErrorCode.MESSAGE_ACTION_UNAVAILABLE);
    expect((await postJson(`${path}/next-local:edit`, { content, expected_cursor: before })).code).toBe(ErrorCode.SESSION_CURSOR_MISMATCH);
    expect((await postJson(`${path}/next-local:edit`, { content: [{ type: 'text', text: 'Changed follow-up' }], expected_cursor: latest })).code).toBe(0);
    await waitForTerminal(restored);
    expect(restored.accessor.get(IAgentContextMemoryService).get().filter((entry) => entry.origin?.kind === 'user' && !entry.inheritedSeed).map((entry) => entry.id))
      .toEqual([task.id, 'next-local']);
    expect(main.accessor.get(IAgentContextMemoryService).get()).toEqual(parent);
  });

  it('rejects wrong targets, untrusted selectors, restricted tokens, and non-human or stale branch inputs without cutting history', async () => {
    const { id, main, submitted } = await createTerminalPrompt('Parent prompt');
    const root = `/api/sessions/${id}`;
    const lifecycle = main.accessor.get(IAgentLifecycleService);
    const worker = await lifecycle.fork('main');
    const created = await postJson<{ agent_id: string }>(`${root}:branch`, { seed: 'verbatim' });
    expect(created.code, created.msg).toBe(0);
    const agent = lifecycle.get(created.data.agent_id)!;
    const path = `${root}/agents/${agent.id}/messages`;
    const parent = main.accessor.get(IAgentContextMemoryService).get();
    const context = agent.accessor.get(IAgentContextMemoryService);
    const content = [{ type: 'text' as const, text: 'Local message' }];
    const issued = await postJson<{ token: string }>('/api/session-access/tokens', { session_id: id, scopes: ['prompt', 'control'], client: { name: 'message-test' } });
    expect(issued.code, issued.msg).toBe(0);
    const grant = await server!.admission.approvePeer({ homeId: randomUUID(), hostId: randomUUID(), protocol: 1 },
      'Peer without execute', false, undefined, 'restricted_peer', ['read', 'send']);
    const expected_cursor = await stableCursor(id);
    const address = submitted.data.user_message_id;
    for (const action of ['edit', 'regenerate']) {
      const body = { expected_cursor, content: action === 'edit' ? content : undefined };
      for (const [token, msg] of [[issued.data.token, 'session_access_scope'], [grant.peerToken, 'mesh_capability_denied']]) {
        const restricted = await fetch(`${base}${path}/${address}:${action}`, { method: 'POST', body: JSON.stringify(body),
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
        expect(restricted.status).toBe(403);
        expect(await restricted.json()).toMatchObject({ msg });
      }
      expect((await postJson(`${root}/messages/${address}:${action}`, { ...body, agent_id: agent.id })).code).toBe(ErrorCode.VALIDATION_FAILED);
      expect((await postJson(`${root}/messages/${address}:${action}?agent_id=${agent.id}`, body)).code).toBe(ErrorCode.VALIDATION_FAILED);
      expect((await postJson(`${root}/agents/${worker.id}/messages/${address}:${action}`, body)).code).toBe(ErrorCode.VALIDATION_FAILED);
      expect((await postJson(`${root}/agents/missing/messages/${address}:${action}`, body)).code).toBe(ErrorCode.SESSION_NOT_FOUND);
    }
    const human: ContextMessage = { role: 'user', origin: { kind: 'user' }, content, toolCalls: [] };
    context.append({ ...human, id: address }, { ...human, id: 'cleared' });
    expect((await postJson(`${path}/${address}:edit`, { content, expected_cursor: await stableCursor(id) })).details).toMatchObject({ reason: 'ambiguous_target' });
    await context.clear();
    context.append({ ...human, id: 'compacted' });
    context.applyCompaction({ summary: 'Earlier turns', compactedCount: 1, tokensBefore: 20, tokensAfter: 5 });
    context.append({ ...human, id: 'peer', origin: { kind: 'peer_thread', source: { hostId: 'local', workspaceId: 'test', sessionId: 'other' }, messageId: 'peer', acceptedAt: 1 } },
      { ...human, id: 'agent', origin: { kind: 'agent_message', senderAgentId: worker.id, senderTaskName: 'worker', messageId: 'agent' } },
      { ...human, id: 'fold', origin: { kind: 'branch_fold', branchId: 'nested', foldId: 'delivered', throughTurnId: 1 } },
      { role: 'assistant', id: 'reply', content, toolCalls: [] });
    const before = context.get();
    const current = await stableCursor(id);
    expect(await postJson(`${path}/compacted:edit`, { content, expected_cursor: current })).toMatchObject({
      code: ErrorCode.SESSION_UNDO_UNAVAILABLE, details: { reason: 'compaction_boundary' },
    });
    for (const message of ['cleared', 'peer', 'agent', 'fold']) {
      const result = await postJson(`${path}/${message}:edit`, { content, expected_cursor: current });
      expect(result.code, JSON.stringify(result)).toBe(ErrorCode.MESSAGE_ACTION_UNAVAILABLE);
    }
    for (const message of ['fold', 'reply']) {
      expect((await postJson(`${path}/${message}:regenerate`, { expected_cursor: current })).code).toBe(ErrorCode.MESSAGE_ACTION_UNAVAILABLE);
    }
    expect(context.get()).toEqual(before);
    expect(main.accessor.get(IAgentContextMemoryService).get()).toEqual(parent);
    expect((await readMainWireRecords(agent)).some((record) => record.type === 'context.undo')).toBe(false);
  });

  async function branchForRewrite() {
    const { id, main, submitted } = await createTerminalPrompt('Original parent');
    const root = `/api/sessions/${id}`;
    const lifecycle = main.accessor.get(IAgentLifecycleService);
    const created = await postJson<{ agent_id: string }>(`${root}:branch`, { seed: 'verbatim' });
    expect(created.code, created.msg).toBe(0);
    const agentId = created.data.agent_id;
    const branch = lifecycle.get(agentId)!;
    const send = async (text: string, skills?: { name: string }[]) => {
      const result = await postJson<PromptWire>(`${root}/prompts`, { agent_id: agentId, prompt_id: 'local-task', skills, content: [{ type: 'text', text }] });
      expect(result.code, JSON.stringify(result)).toBe(0);
      await waitForTerminal(branch);
      await vi.waitFor(() => { expect(branch.accessor.get(ISessionActivityView).state().busy).toBe(false); }, { timeout: 5000 });
    };
    return { id, main, submitted, root, lifecycle, branch, agentId, send, path: `${root}/agents/${agentId}/messages/local-task` };
  }

  it.each(['edit', 'regenerate'])('accepts fresh branch %s across idle reclamation and unrelated main turns, rejecting stale branch structural cursors', async action => {
    const { id, main, root, lifecycle, agentId, path, send } = await branchForRewrite();
    await send('First local input');
    const before = await stableCursor(id);
    await lifecycle.remove(agentId);
    const expected_cursor = action === 'edit' ? before : await stableCursor(id);
    expect(lifecycle.get(agentId)).toBeUndefined();
    const body = { expected_cursor, content: action === 'edit' ? [{ type: 'text', text: 'Fresh edit' }] : undefined };
    const response = await postJson(`${path}:${action}`, body);
    expect(response.code, JSON.stringify(response)).toBe(0);
    await waitForTerminal(lifecycle.get(agentId)!);
    await lifecycle.remove(agentId);
    const afterBranchRewrite = await stableCursor(id);
    const parent = await postJson(`${root}/prompts`, { content: [{ type: 'text', text: 'Intervening parent turn' }] });
    expect(parent.code, parent.msg).toBe(0);
    await waitForTerminal(main);
    expect(lifecycle.get(agentId)).toBeUndefined();
    expect((await postJson(`${path}:${action}`, { ...body, expected_cursor: before })).code).toBe(ErrorCode.SESSION_CURSOR_MISMATCH);
    const acrossMain = await postJson(`${path}:${action}`, {
      expected_cursor: afterBranchRewrite,
      content: action === 'edit' ? [{ type: 'text', text: 'Across main turn' }] : undefined,
    });
    expect(acrossMain.code, JSON.stringify(acrossMain)).toBe(0);
    await waitForTerminal(lifecycle.get(agentId)!);
  });

  it('protects the main denylist against branch edit and regenerate', async () => {
    const { id, main, path, send, branch, submitted, root } = await branchForRewrite();
    await send('Keep the session policy');
    const policy = main.accessor.get(ISessionToolPolicy);
    await policy.setDisabledTools(['Bash']);
    const expected_cursor = await stableCursor(id);
    const content = [{ type: 'text', text: 'Should not run' }];
    for (const action of ['edit', 'regenerate']) {
      const response = await postJson(`${path}:${action}`, { expected_cursor, disabled_tools: [], content: action === 'edit' ? content : undefined });
      expect(response.code).toBe(ErrorCode.VALIDATION_FAILED);
    }
    expect(policy.disabledTools()).toEqual(['Bash']);
    expect((await readMainWireRecords(branch)).some(record => record.type === 'context.undo')).toBe(false);
    const result = await postJson(`${root}/messages/${submitted.data.user_message_id}:regenerate`, { expected_cursor, disabled_tools: [] });
    expect(result.code, result.msg).toBe(0);
    await waitForTerminal(main);
    expect(policy.disabledTools()).toEqual([]);
  });

  it('rebuilds agent references from the edited branch skill input', async () => {
    const { id, path, branch, send } = await branchForRewrite();
    await send('Ask kiki://agents/agent', [{ name: 'kiki-ops' }]);
    const local = () => branch.accessor.get(IAgentContextMemoryService).get().find(item => item.id === 'local-task')!;
    const original = local();
    expect(original.origin).toMatchObject({ kind: 'user', agentRefs: [{ profile: 'agent' }], skillActivations: [{ skillName: 'kiki-ops' }] });
    const content = [{ type: 'text', text: 'No agent requested' }];
    const edited = await postJson(`${path}:edit`, { expected_cursor: await stableCursor(id), content });
    expect(edited.code, edited.msg).toBe(0);
    await waitForTerminal(branch);
    const replacement = local();
    expect(replacement.origin).toMatchObject({ kind: 'user', originalInput: content, skillActivations: [{ skillName: 'kiki-ops' }] });
    expect(replacement.origin).not.toHaveProperty('agentRefs', expect.anything());
    expect(replacement.origin).not.toHaveProperty('agentRefContext', expect.anything());
    expect(replacement.content).toEqual([original.content[0], ...content]);
  });

  it('refuses queue replacement of a paused materialized rewrite and delivers the committed input', async () => {
    const { id, path, branch, send, agentId, root } = await branchForRewrite();
    await send('Before pause');
    const execution = branch.accessor.get(ISessionExecutionControl);
    await execution.pause({ operationId: 'pause-rewrite' });
    await vi.waitFor(async () => { expect(await execution.read()).toMatchObject({ phase: 'paused' }); });
    const content = [{ type: 'text', text: 'Canonical paused edit' }];
    const edited = await postJson<PromptWire>(`${path}:edit`, { operation_id: 'paused-edit', expected_cursor: await stableCursor(id), content });
    expect(edited.code, JSON.stringify(edited)).toBe(0);
    expect(edited.data.status).toBe('queued');
    const replace = await postJson(`${root}/prompts/paused-edit:replace?agent_id=${agentId}`, { content: [{ type: 'text', text: 'Second replacement' }] });
    const pending = branch.accessor.get(IAgentPromptService).list().pending;
    await execution.resume({ operationId: 'resume-rewrite', pauseOperationId: 'pause-rewrite' });
    await waitForTerminal(branch);
    expect(lastModelInput.findLast(item => item.role === 'user')?.content).toEqual(content);
    expect(replace.code, JSON.stringify(replace)).toBe(ErrorCode.PROMPT_NOT_FOUND);
    expect(pending).toMatchObject([{ id: 'paused-edit', message: { content } }]);
  });

  it('edit-resend truncates the suffix and preserves the edited user message id', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { id: 'user_1', role: 'user', content: [{ type: 'text', text: 'first' }], toolCalls: [], origin: { kind: 'user' } },
      { id: 'assistant_1', role: 'assistant', content: [{ type: 'text', text: 'old reply' }], toolCalls: [] },
      { id: 'user_2', role: 'user', content: [{ type: 'text', text: 'second' }], toolCalls: [], origin: { kind: 'user' } },
      { id: 'assistant_2', role: 'assistant', content: [{ type: 'text', text: 'newer reply' }], toolCalls: [] },
    ]);

    const result = await postJson<{ user_message_id: string }>(
      `/api/sessions/${id}/messages/user_1:edit`,
      {
        content: [{ type: 'text', text: 'first edited' }],
        model: 'stub',
        thinking: 'high',
        expected_cursor: await cursor(id),
      },
    );
    expect(result.code, JSON.stringify(result)).toBe(0);
    expect(result.data.user_message_id).toBe('user_1');

    const listed = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`);
    const userMessages = listed.body.data.items.filter((message) =>
      message.role === 'user' && (message.metadata?.['origin'] as { kind?: string } | undefined)?.kind === 'user',
    );
    expect(userMessages, JSON.stringify(listed.body.data.items)).toHaveLength(1);
    expect(userMessages[0]).toMatchObject({
      id: 'user_1',
      content: [{ type: 'text', text: 'first edited' }],
    });
    expect(listed.body.data.items.some((message) => message.id === 'user_2')).toBe(false);

    await cursor(id);
    const journal = await readFile(join(home as string, 'server', 'events', `${id}.jsonl`), 'utf8');
    const eventTypes = journal
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { kind: string; envelope?: { type?: string } })
      .filter((line) => line.kind === 'event')
      .map((line) => line.envelope?.type);
    expect(eventTypes.indexOf('event.session.history_rewritten')).toBeGreaterThanOrEqual(0);
    expect(eventTypes.indexOf('turn.started'), journal).toBeGreaterThan(
      eventTypes.indexOf('event.session.history_rewritten'),
    );
  });

  it('rejects edit-resend before cutting history when no model is configured', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { id: 'unbound_user', role: 'user', content: [{ type: 'text', text: 'before' }], toolCalls: [], origin: { kind: 'user' } },
    ]);
    const result = await postJson<PromptWire>(`/api/sessions/${id}/messages/unbound_user:edit`, {
      operation_id: 'unbound-edit',
      content: [{ type: 'text', text: 'after' }],
      expected_cursor: await cursor(id),
    });
    expect(result.code, JSON.stringify(result)).toBe(ErrorCode.VALIDATION_FAILED);
    const main = await ensureMainAgent(getLiveSessionById(server!.core.accessor, id)!);
    expect(main.accessor.get(IAgentContextMemoryService).get()).toContainEqual(
      expect.objectContaining({ id: 'unbound_user', content: [{ type: 'text', text: 'before' }] }),
    );
    const wire = await readMainWireRecords(main);
    expect(wire.some((record) => record.type === 'context.undo')).toBe(false);
    expect(modelRequestCount).toBe(0);
  });

  it('preserves real blocked status when replacement prompt is blocked before launch after commit', async () => {
    const { id, main, submitted } = await createTerminalPrompt('before hook block');
    const blocker = main.accessor.get(IAgentPromptService).hooks.onBeforeSubmitPrompt.register('block-rewrite', async (ctx, next) => {
      ctx.block = true;
      await next();
    });
    try {
      const body = {
        operation_id: 'edit-blocked-after-commit',
        content: [{ type: 'text', text: 'blocked replacement' }],
        expected_cursor: await stableCursor(id),
      };
      const edited = await postJson<PromptWire>(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, body);
      expect(edited.code, JSON.stringify(edited)).toBe(0);
      expect(edited.data.status).toBe('blocked');
      const replay = await postJson<PromptWire>(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, body);
      expect(replay.code, JSON.stringify(replay)).toBe(0);
      expect(replay.data).toEqual(edited.data);
    } finally {
      await blocker.dispose();
    }
  });

  it('applies the prompt-sized body budget to edit-resend media payloads', async () => {
    const id = await createSession();
    const payload = JSON.stringify({
      content: [1, 2, 3].map((index) => ({
        type: 'image',
        source: {
          kind: 'base64',
          media_type: 'image/png',
          data: `iVBORw0KGgo${'A'.repeat(4 * 1024 * 1024)}${String(index)}`,
        },
      })),
      expected_cursor: await cursor(id),
    });
    expect(Buffer.byteLength(payload, 'utf8')).toBeGreaterThan(1 << 20);

    const response = await server!.app.inject({
      method: 'POST',
      url: `/api/sessions/${id}/messages/missing_user:edit`,
      headers: authHeaders(server as RunningServer, { 'content-type': 'application/json' }),
      payload,
    });
    const body = JSON.parse(response.body) as Envelope<null>;
    expect(response.statusCode).toBe(413);
    expect(body.code).toBe(40001);
    expect(body.msg).toContain('request body exceeds');
  });

  it('regenerate reuses the original core user content and message id', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { id: 'user_original', role: 'user', content: [{ type: 'text', text: 'original prompt' }], toolCalls: [], origin: { kind: 'user' } },
      { id: 'assistant_final', role: 'assistant', content: [{ type: 'text', text: 'original reply' }], toolCalls: [] },
    ]);
    const main = await ensureMainAgent(getLiveSessionById(server!.core.accessor, id)!);
    await main.accessor.get(IAgentProfileService).bind({ profile: 'agent', model: 'stub', thinking: 'high' });

    const result = await postJson<{ user_message_id: string }>(
      `/api/sessions/${id}/messages/assistant_final:regenerate`,
      { expected_cursor: await cursor(id) },
    );
    expect(result.code, JSON.stringify(result)).toBe(0);
    expect(result.data.user_message_id).toBe('user_original');

    const listed = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`);
    expect(
      listed.body.data.items.filter(
        (message) =>
          message.role === 'user' &&
          (message.metadata?.['origin'] as { kind?: string } | undefined)?.kind !== 'injection',
      ),
    ).toEqual([
      expect.objectContaining({
        id: 'user_original',
        content: [{ type: 'text', text: 'original prompt' }],
      }),
    ]);
    expect(listed.body.data.items.some((message) => message.id === 'assistant_final')).toBe(false);
  });

  it('serializes competing edits so one succeeds and one observes cursor mismatch', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { id: 'race_user', role: 'user', content: [{ type: 'text', text: 'before' }], toolCalls: [], origin: { kind: 'user' } },
      { id: 'race_assistant', role: 'assistant', content: [{ type: 'text', text: 'reply' }], toolCalls: [] },
    ]);
    const main = await ensureMainAgent(getLiveSessionById(server!.core.accessor, id)!);
    await main.accessor.get(IAgentProfileService).bind({ profile: 'agent', model: 'stub', thinking: 'high' });
    const expectedCursor = await cursor(id);
    const [left, right] = await Promise.all([
      postJson(`/api/sessions/${id}/messages/race_user:edit`, {
        content: [{ type: 'text', text: 'left' }],
        expected_cursor: expectedCursor,
      }),
      postJson(`/api/sessions/${id}/messages/race_user:edit`, {
        content: [{ type: 'text', text: 'right' }],
        expected_cursor: expectedCursor,
      }),
    ]);
    expect([left.code, right.code].toSorted((a, b) => a - b)).toEqual([0, 40937]);
  });

  it('forks at exact user and final-assistant message boundaries', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { id: 'fork_user_1', role: 'user', content: [{ type: 'text', text: 'one' }], toolCalls: [], origin: { kind: 'user' } },
      { id: 'fork_assistant_1', role: 'assistant', content: [{ type: 'text', text: 'reply one' }], toolCalls: [] },
      { id: 'fork_user_2', role: 'user', content: [{ type: 'text', text: 'two' }], toolCalls: [], origin: { kind: 'user' } },
      { id: 'fork_assistant_2', role: 'assistant', content: [{ type: 'text', text: 'reply two' }], toolCalls: [] },
    ]);
    const expected_cursor = await cursor(id);

    const atUser = await postJson<{
      id: string;
      forked_from?: {
        session_id: string;
        through_message_id?: string;
        through_user_message?: boolean;
        turn_index?: number;
        seed?: string;
      };
    }>(`/api/sessions/${id}:fork`, {
      through_message_id: 'fork_user_2',
      expected_cursor,
    });
    expect(atUser.code, JSON.stringify(atUser)).toBe(0);
    expect(atUser.data.forked_from).toMatchObject({
      session_id: id,
      through_message_id: 'fork_user_2',
      through_user_message: true,
      turn_index: 1,
      seed: 'verbatim',
    });
    const userForkMessages = await getJson<PageWire>(
      `/api/sessions/${atUser.data.id}/messages?page_size=100`,
    );
    expect(userForkMessages.body.data.items.map((message) => message.id)).toEqual([
      'fork_user_2',
      'fork_assistant_1',
      'fork_user_1',
    ]);

    const atAssistant = await postJson<{
      id: string;
      forked_from?: {
        session_id: string;
        through_message_id?: string;
        through_user_message?: boolean;
        turn_index?: number;
        seed?: string;
      };
    }>(`/api/sessions/${id}:fork`, {
      through_message_id: 'fork_assistant_1',
      expected_cursor,
    });
    expect(atAssistant.code, JSON.stringify(atAssistant)).toBe(0);
    expect(atAssistant.data.forked_from).toMatchObject({
      session_id: id,
      through_message_id: 'fork_assistant_1',
      through_user_message: false,
      turn_index: 0,
      seed: 'verbatim',
    });
    const assistantForkMessages = await getJson<PageWire>(
      `/api/sessions/${atAssistant.data.id}/messages?page_size=100`,
    );
    expect(assistantForkMessages.body.data.items.map((message) => message.id)).toEqual([
      'fork_assistant_1',
      'fork_user_1',
    ]);
  });

  it('allows session fork, targeted message fork, and branch creation while main is actively streaming', async () => {
    const { id, main, submitted: firstSubmit } = await createTerminalPrompt('first settled prompt');
    modelRequestMode = 'pending';
    let requestStarted!: () => void;
    const requestReady = new Promise<void>((resolve) => { requestStarted = resolve; });
    modelRequestStarted = requestStarted;

    const activeSubmit = await postJson<PromptWire>(`/api/sessions/${id}/prompts`, {
      content: [{ type: 'text', text: 'active streaming prompt' }],
    });
    expect(activeSubmit.code, JSON.stringify(activeSubmit)).toBe(0);
    await requestReady;

    try {
      const fullFork = await postJson<{ id: string; busy: boolean }>(`/api/sessions/${id}:fork`, {
        seed: 'verbatim',
      });
      expect(fullFork.code, JSON.stringify(fullFork)).toBe(0);
      expect(fullFork.data.busy).toBe(false);

      const messageFork = await postJson<{ id: string; busy: boolean }>(`/api/sessions/${id}:fork`, {
        through_message_id: firstSubmit.data.user_message_id,
        seed: 'fresh',
      });
      expect(messageFork.code, JSON.stringify(messageFork)).toBe(0);
      expect(messageFork.data.busy).toBe(false);
      const forkedMessages = await getJson<PageWire>(
        `/api/sessions/${messageFork.data.id}/messages?page_size=100`,
      );
      expect(forkedMessages.body.data.items.some((item) => item.id === firstSubmit.data.user_message_id)).toBe(true);

      const branched = await postJson<{ agent_id: string; seed: string }>(`/api/sessions/${id}:branch`, {
        seed: 'compact',
        tools_locked: false,
      });
      expect(branched.code, JSON.stringify(branched)).toBe(0);
      expect(branched.data.seed).toBe('compact');
      expect(branched.data.agent_id).toBeTruthy();
    } finally {
      await postJson(`/api/sessions/${id}/prompts/${activeSubmit.data.prompt_id}:abort`, {});
      await waitForTerminal(main);
    }
  });

  it('refuses regeneration when an assistant reply has no completed user turn while allowing fork across cursor drift', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { id: 'prior_input', role: 'user', content: [{ type: 'text', text: 'Earlier input' }], toolCalls: [], source: { turnId: 0 } },
      { id: 'system_reply', role: 'assistant', content: [{ type: 'text', text: 'Independent reply' }], toolCalls: [], source: { turnId: 1 } },
    ]);
    const path = `/api/sessions/${id}/messages/system_reply:regenerate`;
    const orphan = await postJson(path, { expected_cursor: await stableCursor(id) });
    expect(orphan).toMatchObject({ code: 40936, details: { reason: 'assistant_has_no_completed_user_turn' } });
    const stale = await stableCursor(id);
    await seedMainAgentMessages(id, [
      { id: 'failed_input', role: 'user', content: [{ type: 'text', text: 'New input with no reply' }], toolCalls: [], source: { turnId: 2 } },
    ]);
    const fork = await postJson(`/api/sessions/${id}:fork`, { through_message_id: 'prior_input', expected_cursor: { ...stale, epoch: 'earlier-epoch' } });
    expect(fork.code, JSON.stringify(fork)).toBe(0);
    const superseded = await postJson(path, { expected_cursor: await stableCursor(id) });
    expect(superseded).toMatchObject({ code: 40936, details: { reason: 'assistant_has_no_completed_user_turn' } });
    expect((await getJson<PageWire>(`/api/sessions/${id}/messages`)).body.data.items.map((item) => item.id)).toEqual(['failed_input', 'system_reply', 'prior_input']);
  });

  it('retries failed user input with its original origin and allows regenerating historical completed replies', async () => {
    const { id, main, submitted } = await createTerminalPrompt('Earlier input');
    const earlierReply = (await readActionBlocks(id)).findLast((block) => block.kind === 'assistant')!;
    const earlierReplyId = assistantMessageIdFromBlock(earlierReply)!;
    const origin = { kind: 'system_trigger', name: 'thread_create' } as const;
    const content: ContextMessage['content'] = [
      { type: 'text', text: 'Input with no assistant output' },
      { type: 'audio_url', audioUrl: { url: 'data:audio/ogg;base64,T2dnUw==', name: 'voice.ogg' } },
    ];
    modelRequestMode = 'fail';
    const failed = await main.accessor.get(IAgentPromptService).enqueue({
      id: 'failed-user-input', message: { role: 'user', content, toolCalls: [], origin },
    });
    expect(await failed.completion).toMatchObject({ state: 'failed' });
    await waitForTerminal(main);
    const failedBlocks = await readActionBlocks(id);
    expect(failedBlocks.filter((block) => block.kind === 'assistant').map(assistantMessageIdFromBlock)).toEqual([earlierReplyId]);
    expect(failedBlocks.findLast((block) => block.kind === 'user')).toMatchObject({ userMessageId: failed.userMessageId, sourceOrigin: origin });

    const expected_cursor = await stableCursor(id);
    modelRequestMode = 'complete';
    const regenerated = await postJson<PromptWire>(`/api/sessions/${id}/messages/${failed.userMessageId}:regenerate`, { expected_cursor });
    expect(regenerated.code, JSON.stringify(regenerated)).toBe(0);
    expect(regenerated.data.prompt_id).not.toBe(failed.id);
    expect(regenerated.data.user_message_id).toBe(failed.userMessageId);
    await waitForTerminal(main);
    const context = main.accessor.get(IAgentContextMemoryService).get();
    expect(context.filter((message) => message.id === failed.userMessageId)).toMatchObject([{ origin, content }]);
    const retried = await readActionBlocks(id);
    const input = retried.findLast((block) => block.kind === 'user');
    expect(input?.turnId).toBeDefined();
    expect(retried.findLast((block) => block.kind === 'assistant')).toMatchObject({ turnId: input?.turnId, text: 'fixture answer' });

    const historicalRegenerate = await postJson<PromptWire>(
      `/api/sessions/${id}/messages/${earlierReplyId}:regenerate`,
      { expected_cursor: await stableCursor(id) },
    );
    expect(historicalRegenerate.code, JSON.stringify(historicalRegenerate)).toBe(0);
    expect(historicalRegenerate.data.user_message_id).toBe(submitted.data.user_message_id);
    await waitForTerminal(main);
    const rewoundAnchors = main.accessor.get(IAgentContextMemoryService).get().filter(isUndoAnchor);
    expect(rewoundAnchors.map((message) => message.id)).toEqual([submitted.data.user_message_id]);
  });

  it('rejects unsupported message roles with MESSAGE_ACTION_UNAVAILABLE', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { id: 'role_user', role: 'user', content: [{ type: 'text', text: 'prompt' }], toolCalls: [], origin: { kind: 'user' } },
      { id: 'role_assistant', role: 'assistant', content: [{ type: 'text', text: 'reply' }], toolCalls: [] },
    ]);
    const result = await postJson(`/api/sessions/${id}/messages/role_assistant:edit`, {
      content: [{ type: 'text', text: 'not allowed' }],
      expected_cursor: await cursor(id),
    });
    expect(result.code).toBe(40936);
  });

  it('leaves history unchanged when attachment preflight fails', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { id: 'preflight_user', role: 'user', content: [{ type: 'text', text: 'prompt' }], toolCalls: [], origin: { kind: 'user' } },
      { id: 'preflight_assistant', role: 'assistant', content: [{ type: 'text', text: 'reply' }], toolCalls: [] },
    ]);
    const result = await postJson(`/api/sessions/${id}/messages/preflight_user:edit`, {
      content: [{
        type: 'file',
        file_id: 'file_missing',
        name: 'missing.txt',
        media_type: 'text/plain',
        size: 1,
      }],
      expected_cursor: await cursor(id),
    });
    expect(result.code).toBe(40407);
    const listed = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`);
    expect(listed.body.data.items.map((message) => message.id)).toEqual([
      'preflight_assistant',
      'preflight_user',
    ]);
  });

  it('cancels a target-agent pending human interaction automatically during history edit', async () => {
    const { id, main, submitted } = await createTerminalPrompt('prompt');
    const session = getLiveSessionById(server!.core.accessor, id)!;
    const interactions = session.accessor.get(ISessionInteractionService);
    interactions.enqueue({
      kind: 'question',
      payload: { questions: [] },
    });

    const result = await postJson(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, {
      content: [{ type: 'text', text: 'replacement' }],
      expected_cursor: await cursor(id),
    });
    expect(result.code, JSON.stringify(result)).toBe(0);
    expect(interactions.listPending()).toHaveLength(0);
    await waitForTerminal(main);
  });

  it('returns SESSION_UNDO_UNAVAILABLE across a compaction boundary', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { id: 'compacted_user', role: 'user', content: [{ type: 'text', text: 'old prompt' }], toolCalls: [], origin: { kind: 'user' } },
      { id: 'compacted_assistant', role: 'assistant', content: [{ type: 'text', text: 'old reply' }], toolCalls: [] },
    ]);
    const session = getLiveSessionById(server!.core.accessor, id)!;
    const agent = session.accessor.get(IAgentLifecycleService).get('main')!;
    agent.accessor.get(IAgentContextMemoryService).applyCompaction({
      summary: 'compacted history',
      compactedCount: 2,
      tokensBefore: 20,
      tokensAfter: 5,
      keptUserMessageCount: 0,
      droppedCount: 2,
    });
    await agent.accessor.get(IWireService).flush();

    const result = await postJson(`/api/sessions/${id}/messages/compacted_user:edit`, {
      content: [{ type: 'text', text: 'replacement' }],
      expected_cursor: await cursor(id),
    });
    expect(result.code).toBe(40911);
    expect(result.details).toMatchObject({ reason: 'compaction_boundary' });
  });

  it('edits and reruns a slash-origin prompt after compaction, preserving its voice part on rerun', async () => {
    const { id, main } = await createTerminalPrompt('compact this prefix');
    const context = main.accessor.get(IAgentContextMemoryService);
    const compactedCount = context.get().length;
    context.applyCompaction({ summary: 'Compacted prefix', compactedCount, tokensBefore: 20, tokensAfter: 5, keptUserMessageCount: 0, droppedCount: compactedCount });
    await main.accessor.get(IWireService).flush();
    const voice = { type: 'audio_url', audioUrl: { url: 'data:audio/ogg;base64,T2dnUw==', name: 'voice.ogg' } } as const;
    const prompt = await main.accessor.get(IAgentPromptService).enqueue({
      id: 'slash-input', message: { role: 'user', content: [{ type: 'text', text: 'Slash input' }, voice], toolCalls: [],
        origin: { kind: 'plugin_command', trigger: 'user-slash', activationId: 'fixture-activation', pluginId: 'fixture', commandName: 'say' } },
    });
    await prompt.completion;
    await waitForTerminal(main);
    const blocks = await readActionBlocks(id);
    expect(blocks.find(block => block.kind === 'user' && block.userMessageId === 'slash-input')).toMatchObject({ text: '/say' });
    const reply = blocks.findLast(block => block.kind === 'assistant')!;
    const regenerated = await postJson<PromptWire>(`/api/sessions/${id}/messages/${assistantMessageIdFromBlock(reply)}:regenerate`, {
      expected_cursor: await stableCursor(id),
    });
    expect(regenerated.code, JSON.stringify(regenerated)).toBe(0);
    await waitForTerminal(main);
    expect(context.get().find(message => message.id === 'slash-input')?.content).toEqual([{ type: 'text', text: 'Slash input' }, voice]);
    const edited = await postJson<PromptWire>(`/api/sessions/${id}/messages/slash-input:edit`, {
      content: [{ type: 'text', text: 'Plain replacement' }], expected_cursor: await stableCursor(id),
    });
    expect(edited.code, JSON.stringify(edited)).toBe(0);
    await waitForTerminal(main);
    expect(context.get().find(message => message.id === 'slash-input')).toMatchObject({ origin: { kind: 'user' }, content: [{ type: 'text', text: 'Plain replacement' }] });
    expect(context.get().some(message => message.origin?.kind === 'compaction_summary')).toBe(true);
  });

  it('returns 40403 for a message id not present in the session', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { role: 'user', content: [{ type: 'text', text: 'hi' }], toolCalls: [] },
    ]);
    const { body } = await getJson<null>(
      `/api/sessions/${id}/messages/msg_00NOT_IN_SESSION00`,
    );
    expect(body.code).toBe(40403);
  });

  it('returns 40401 for an unknown session on both endpoints', async () => {
    const list = await getJson<null>('/api/sessions/nope/messages');
    expect(list.body.code).toBe(40401);

    const got = await getJson<null>('/api/sessions/nope/messages/msg_does_not_exist');
    expect(got.body.code).toBe(40401);
  });

  it('paginates with page_size and before_id / after_id cursors', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { role: 'user', content: [{ type: 'text', text: 'm0' }], toolCalls: [] },
      { role: 'user', content: [{ type: 'text', text: 'm1' }], toolCalls: [] },
      { role: 'user', content: [{ type: 'text', text: 'm2' }], toolCalls: [] },
    ]);
    const all = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`);
    const idsDesc = all.body.data.items.map((m) => m.id);
    expect(idsDesc).toHaveLength(3);

    const first = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=1`);
    expect(first.body.data.items.map((m) => m.id)).toEqual([idsDesc[0]]);
    expect(first.body.data.has_more).toBe(true);

    const older = await getJson<PageWire>(
      `/api/sessions/${id}/messages?before_id=${idsDesc[0]}`,
    );
    expect(older.body.data.items.map((m) => m.id)).toEqual([idsDesc[1], idsDesc[2]]);
    expect(older.body.data.has_more).toBe(false);

    const newer = await getJson<PageWire>(
      `/api/sessions/${id}/messages?after_id=${idsDesc[2]}`,
    );
    expect(newer.body.data.items.map((m) => m.id)).toEqual([idsDesc[0], idsDesc[1]]);
    expect(newer.body.data.has_more).toBe(false);
  });

  it('does not reread the append log or rehydrate beyond the requested page', async () => {
    const id = await createSession();
    await seedMainAgentMessages(
      id,
      Array.from({ length: 250 }, (_, index) => ({
        role: 'user' as const,
        content: [{ type: 'text' as const, text: `m${index}` }],
        toolCalls: [],
      })),
    );
    await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=2`);
    const appendLog = server!.core.accessor.get(IAppendLogStore);
    const originalRead = appendLog.read.bind(appendLog);
    let reads = 0;
    appendLog.read = ((...args: Parameters<IAppendLogStore['read']>) => {
      reads += 1;
      return originalRead(...args);
    }) as IAppendLogStore['read'];

    const first = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=2`);
    expect(first.body.data.items.map((message) => message.content[0]?.['text'])).toEqual(['m249', 'm248']);
    expect(first.body.data.has_more).toBe(true);
    const appendedAt = Date.now();
    await seedMainAgentMessages(id, [
      { role: 'user', content: [{ type: 'text', text: 'appended' }], toolCalls: [] },
    ]);
    const appended = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=1`);
    expect(appended.body.data.items[0]?.content[0]?.['text']).toBe('appended');
    expect(Date.parse(appended.body.data.items[0]!.created_at)).toBeGreaterThanOrEqual(appendedAt - 100);
    expect(Date.parse(appended.body.data.items[0]!.created_at)).toBeLessThanOrEqual(Date.now() + 1_000);
    expect(reads).toBe(0);
  });

  it('updates an in-flight assistant tail without rereading the full append log', async () => {
    const id = await createSession();
    const session = getLiveSessionById(server!.core.accessor, id)!;
    const agent = await session.accessor.get(IAgentLifecycleService).create({ agentId: 'main' });
    const context = agent.accessor.get(IAgentContextMemoryService);
    context.append({ role: 'user', content: [{ type: 'text', text: 'prompt' }], toolCalls: [] });
    context.appendLoopEvent({ type: 'step.begin', uuid: 'step-live', turnId: '0', step: 1 });
    await agent.accessor.get(IWireService).flush();
    await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=2`);

    const appendLog = server!.core.accessor.get(IAppendLogStore);
    const originalRead = appendLog.read.bind(appendLog);
    let reads = 0;
    appendLog.read = ((...args: Parameters<IAppendLogStore['read']>) => {
      reads += 1;
      return originalRead(...args);
    }) as IAppendLogStore['read'];
    context.appendLoopEvent({
      type: 'content.part',
      stepUuid: 'step-live',
      part: { type: 'text', text: 'streamed answer' },
    });
    await agent.accessor.get(IWireService).flush();

    const first = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=2`);
    const second = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=2`);
    expect(first.body.data.items[0]?.content).toEqual([{ type: 'text', text: 'streamed answer' }]);
    expect(second.body.data.items[0]?.content).toEqual([{ type: 'text', text: 'streamed answer' }]);
    expect(reads).toBe(0);
  });

  it('shares one full history rebuild across concurrent cold misses', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { role: 'user', content: [{ type: 'text', text: 'singleflight' }], toolCalls: [] },
    ]);
    const appendLog = server!.core.accessor.get(IAppendLogStore);
    const originalRead = appendLog.read.bind(appendLog);
    let reads = 0;
    appendLog.read = ((...args: Parameters<IAppendLogStore['read']>) => {
      reads += 1;
      return originalRead(...args);
    }) as IAppendLogStore['read'];

    const [left, right] = await Promise.all([
      getJson<PageWire>(`/api/sessions/${id}/messages`),
      getJson<PageWire>(`/api/sessions/${id}/messages`),
    ]);
    expect(left.body.data.items).toHaveLength(1);
    expect(right.body.data.items).toHaveLength(1);
    expect(reads).toBe(1);
  });

  it('filters the page by role after pagination', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { role: 'user', content: [{ type: 'text', text: 'q' }], toolCalls: [] },
      { role: 'assistant', content: [{ type: 'text', text: 'a' }], toolCalls: [] },
      { role: 'user', content: [{ type: 'text', text: 'q2' }], toolCalls: [] },
    ]);
    const { body } = await getJson<PageWire>(`/api/sessions/${id}/messages?role=user`);
    expect(body.code).toBe(0);
    expect(body.data.items.every((m) => m.role === 'user')).toBe(true);
    expect(body.data.items).toHaveLength(2);
    expect(body.data.items.every((m) => MSG_ID.test(m.id))).toBe(true);
  });

  it('does not duplicate a partial compaction tail in live or cold message history', async () => {
    const id = await createSession();
    const session = getLiveSessionById(server!.core.accessor, id);
    if (session === undefined) throw new Error(`session ${id} not found`);
    const agent = await session.accessor.get(IAgentLifecycleService).create({ agentId: 'main' });
    const ctx = agent.accessor.get(IAgentContextMemoryService);
    ctx.append(
      { role: 'user', content: [{ type: 'text', text: 'old user' }], toolCalls: [] },
      { role: 'assistant', content: [{ type: 'text', text: 'old assistant' }], toolCalls: [] },
      { role: 'user', content: [{ type: 'text', text: 'recent user' }], toolCalls: [] },
      { role: 'assistant', content: [{ type: 'text', text: 'recent assistant' }], toolCalls: [] },
      {
        role: 'user',
        content: [{ type: 'text', text: 'stale reminder' }],
        toolCalls: [],
        origin: { kind: 'injection', variant: 'test' },
      },
    );
    ctx.applyCompaction({
      summary: 'summary',
      contextSummary: 'summary',
      compactedCount: 2,
      tokensBefore: 100,
    });
    await agent.accessor.get(IWireService).flush();

    const readTexts = async (): Promise<string[]> => {
      const { body } = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`);
      return body.data.items.map((item) =>
        item.content.map((part) => (part.type === 'text' ? part['text'] : '')).join(''),
      );
    };
    const liveTexts = await readTexts();
    expect(liveTexts.filter((text) => text === 'recent user')).toHaveLength(1);
    expect(liveTexts.filter((text) => text === 'recent assistant')).toHaveLength(1);
    expect(liveTexts).not.toContain('stale reminder');

    await server!.close();
    server = undefined;
    await boot();

    const coldTexts = await readTexts();
    expect(coldTexts.filter((text) => text === 'recent user')).toHaveLength(1);
    expect(coldTexts.filter((text) => text === 'recent assistant')).toHaveLength(1);
    expect(coldTexts).not.toContain('stale reminder');
  });

  it('reads the persisted full transcript for a cold session', async () => {
    const id = await createSession();
    const session = getLiveSessionById(server!.core.accessor, id);
    if (session === undefined) throw new Error(`session ${id} not found`);
    const agent = await session.accessor.get(IAgentLifecycleService).create({ agentId: 'main' });
    const ctx = agent.accessor.get(IAgentContextMemoryService);
    ctx.append(
      { role: 'user', content: [{ type: 'text', text: 'm0' }], toolCalls: [] },
      { role: 'assistant', content: [{ type: 'text', text: 'm1' }], toolCalls: [] },
      { role: 'user', content: [{ type: 'text', text: 'm2' }], toolCalls: [] },
    );
    ctx.applyCompaction({
      summary: 'summary',
      contextSummary: 'summary',
      compactedCount: 3,
      tokensBefore: 100,
    });
    await agent.accessor.get(IWireService).flush();

    const livePage = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`);
    expect(livePage.body.data.items).toHaveLength(4);
    const liveSummaryId = livePage.body.data.items[0]!.id;

    await server!.close();
    server = undefined;
    await boot();

    const { body } = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`);
    expect(body.code).toBe(0);
    expect(body.data.items).toHaveLength(4);
    expect(body.data.items.every((m) => MSG_ID.test(m.id))).toBe(true);

    const [summary, _m2, maybeM1] = body.data.items;
    if (maybeM1 === undefined) throw new Error('expected m1 message');
    const m1 = maybeM1;
    expect(summary!.id).toBe(liveSummaryId);
    expect(summary).toMatchObject({
      role: 'user',
      metadata: { origin: { kind: 'compaction_summary' } },
    });

    const got = await getJson<MessageWire>(`/api/sessions/${id}/messages/${m1.id}`);
    expect(got.body.code).toBe(0);
    expect(got.body.data).toMatchObject({
      id: m1.id,
      role: 'assistant',
      content: [{ type: 'text', text: 'm1' }],
    });

    const missing = await getJson<null>(`/api/sessions/${id}/messages/msg_does_not_exist`);
    expect(missing.body.code).toBe(40403);
  });

  it('drops the cached history entry when the session is archived', async () => {
    const id = await createSession();
    await seedMainAgentMessages(id, [
      { role: 'user', content: [{ type: 'text', text: 'cached-a' }], toolCalls: [] },
    ]);
    const first = await getJson<PageWire>(`/api/sessions/${id}/messages`);
    expect(first.body.data.items.map((m) => m.content[0]?.['text'])).toEqual(['cached-a']);
    await seedMainAgentMessages(id, [
      { role: 'user', content: [{ type: 'text', text: 'cached-b' }], toolCalls: [] },
    ]);

    const storage = server!.core.accessor.get(IFileSystemStorageService);
    const originalReadStream = storage.readStream.bind(storage);
    let tailReads = 0;
    storage.readStream = ((scope: string, key: string, range?: unknown, options?: unknown) => {
      if (
        key === AGENT_WIRE_RECORD_KEY &&
        typeof range === 'object' &&
        range !== null &&
        typeof (range as { start?: unknown }).start === 'number'
      ) {
        tailReads += 1;
      }
      return originalReadStream(scope, key, range as never, options as never);
    }) as IFileSystemStorageService['readStream'];

    const hit = await getJson<PageWire>(`/api/sessions/${id}/messages`);
    expect(hit.body.data.items.map((m) => m.content[0]?.['text'])).toEqual(['cached-b', 'cached-a']);
    expect(tailReads).toBe(1);

    const archived = await postJson(`/api/sessions/${id}:archive`, {});
    expect(archived.code).toBe(0);

    await resumeSessionById(server!.core.accessor, id);
    await seedMainAgentMessages(id, [
      { role: 'user', content: [{ type: 'text', text: 'cached-c' }], toolCalls: [] },
    ]);

    const tailReadsBeforeRebuild = tailReads;
    const appendLog = server!.core.accessor.get(IAppendLogStore);
    const originalRead = appendLog.read.bind(appendLog);
    let fullReads = 0;
    appendLog.read = ((...args: Parameters<IAppendLogStore['read']>) => {
      fullReads += 1;
      return originalRead(...args);
    }) as IAppendLogStore['read'];
    const afterArchive = await getJson<PageWire>(`/api/sessions/${id}/messages`);
    expect(afterArchive.body.code).toBe(0);
    expect(afterArchive.body.data.items.map((m) => m.content[0]?.['text'])).toEqual([
      'cached-c',
      'cached-b',
      'cached-a',
    ]);
    expect(fullReads).toBe(1);
    expect(tailReads - tailReadsBeforeRebuild).toBe(0);
  });

  it('serves an oversized history entry without retaining it in RAM while reusing its spilled projection across reads', async () => {
    const id = await createSession();
    const bigText = 'x'.repeat(MESSAGE_HISTORY_CACHE_MAX_ENTRY_BYTES + 1024);
    await seedMainAgentMessages(id, [
      { role: 'user', content: [{ type: 'text', text: bigText }], toolCalls: [] },
    ]);

    const first = await getJson<PageWire>(`/api/sessions/${id}/messages`);
    expect(first.body.data.items).toHaveLength(1);
    expect(first.body.data.items[0]?.content[0]?.['text']).toBe(bigText);
    expect(messageHistoryCacheReport(server!.core).entries).toBe(0);

    const appendLog = server!.core.accessor.get(IAppendLogStore);
    const originalRead = appendLog.read.bind(appendLog);
    let reads = 0;
    appendLog.read = ((...args: Parameters<IAppendLogStore['read']>) => {
      reads += 1;
      return originalRead(...args);
    }) as IAppendLogStore['read'];

    const second = await getJson<PageWire>(`/api/sessions/${id}/messages`);
    expect(second.body.data.items).toHaveLength(1);
    expect(second.body.data.items[0]?.content[0]?.['text']).toBe(bigText);
    expect(messageHistoryCacheReport(server!.core).entries).toBe(0);
    expect(reads).toBe(1);
  });

  it('skips writing SQLite __message_history_spill__ rows above the 4 MiB spill cap while serving canonical wire', async () => {
    const id = await createSession();
    const hugeText = 'y'.repeat(MESSAGE_HISTORY_SPILL_MAX_BYTES + 4096);
    await seedMainAgentMessages(id, [
      { role: 'user', content: [{ type: 'text', text: hugeText }], toolCalls: [] },
    ]);

    const first = await getJson<PageWire>(`/api/sessions/${id}/messages`);
    expect(first.body.data.items).toHaveLength(1);
    expect(first.body.data.items[0]?.content[0]?.['text']).toBe(hugeText);
    expect(messageHistoryCacheReport(server!.core).entries).toBe(0);

    const queryStore = server!.core.accessor.get(IQueryStore);
    expect(await queryStore.get('__message_history_spill__', id)).toBeUndefined();
  });

  it('edits a sent image message with its original image after the staged upload is deleted', async () => {
    const id = await createSession();
    const session = getLiveSessionById(server!.core.accessor, id);
    if (session === undefined) throw new Error(`session ${id} not found`);
    const main = await ensureMainAgent(session);
    await main.accessor.get(IAgentProfileService).bind({ profile: 'agent', model: 'stub', thinking: 'high' });
    const image = solidPng(8, 8);
    const uploaded = await uploadFixtureFile(image, 'sent.png', 'image/png');
    const submitted = await postJson<PromptWire>(`/api/sessions/${id}/prompts`, {
      content: [{ type: 'text', text: 'look' }, { type: 'image', source: { kind: 'file', file_id: uploaded.id } }],
    });
    expect(submitted.code, JSON.stringify(submitted)).toBe(0);
    await vi.waitFor(() => expect(modelRequestCount).toBeGreaterThan(0), { timeout: 5_000 });
    await waitForTerminal(main);
    await deleteFixtureFile(uploaded.id);

    const client = createKlient({ endpoint: base, token: server!.localOwnerToken });
    try {
      for (const source of [{ kind: 'file', file_id: uploaded.id }, { kind: 'session_media', file_id: uploaded.id }] as const) {
        const edited = await client.session(id).commands.edit(submitted.data.user_message_id, {
          content: [{ type: 'text', text: `edited via ${source.kind}` }, { type: 'image', source }],
          expected_cursor: await stableCursor(id),
        });
        expect(edited.content).toEqual([
          { type: 'text', text: `edited via ${source.kind}` },
          expect.objectContaining({ type: 'text', presentation: { spans: [expect.objectContaining({ kind: 'attachment' })] } }),
          { type: 'image', source: { kind: 'session_media', file_id: uploaded.id }, name: 'sent.png' },
        ]);
        await waitForTerminal(main);
      }

      const other = await createTerminalPrompt('other session prompt');
      for (const source of [{ kind: 'file', file_id: uploaded.id }, { kind: 'session_media', file_id: uploaded.id }] as const) {
        const crossSession = await postJson(`/api/sessions/${other.id}/messages/${other.submitted.data.user_message_id}:edit`, {
          content: [{ type: 'text', text: 'borrow' }, { type: 'image', source }],
          expected_cursor: await stableCursor(other.id),
        });
        expect(crossSession.code).toBe(40407);
      }
    } finally { await client.close(); }
  });

  it('keeps message edit preflight failures from changing a real prompt history', async () => {
    const { id, submitted } = await createTerminalPrompt('original prompt');
    const before = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`);
    const result = await postJson(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, {
      operation_id: 'message-edit-preflight',
      content: [{
        type: 'file',
        file_id: 'missing-after-real-prompt',
        name: 'missing.txt',
        media_type: 'text/plain',
        size: 1,
      }],
      expected_cursor: await stableCursor(id),
    });
    expect(result.code).toBe(40407);
    const after = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`);
    expect(after.body.data.items).toEqual(before.body.data.items);
  });

  async function readActionBlocks(id: string) {
    const { body } = await getJson<TranscriptResponse>(`/api/sessions/${id}/transcript?agent_id=main&transcript_coverage_version=2`);
    expect(body.code, JSON.stringify(body)).toBe(0);
    return agentTranscriptToBlocks(body.data);
  }

  it('forks the original, regenerated and edited ThreadCreate prompt across cold loads', async () => {
    const source = await createSession();
    const sourceSession = getLiveSessionById(server!.core.accessor, source)!;
    const caller = await ensureMainAgent(sourceSession);
    const workspaceId = sourceSession.accessor.get(ISessionContext).workspaceId;
    const execution = await caller.accessor.get(IThreadCreateTool).resolveExecution({ prompt: 'Created thread task', model_alias: 'stub', effort: 'high' });
    if (!('execute' in execution)) throw new Error(JSON.stringify(execution.output));
    const created = await execution.execute({ turnId: 0, toolCallId: 'create-thread', signal: new AbortController().signal });
    if (created.isError === true || typeof created.output !== 'string') throw new Error(JSON.stringify(created.output));
    const { id } = JSON.parse(created.output) as { id: string };
    const main = await ensureMainAgent(getLiveSessionById(server!.core.accessor, id)!);
    await waitForTerminal(main);
    expect(await readMainWireRecords(main)).toContainEqual(expect.objectContaining({ type: 'turn.prompt', turnId: 0, origin: { kind: 'system_trigger', name: 'thread_create' } }));

    const blocks = await readActionBlocks(id);
    const input = blocks.filter((block) => block.kind === 'user').find((block) => block.text === 'Created thread task');
    if (input?.userMessageId === undefined) throw new Error('ThreadCreate input has no user message ID');
    const userMessageId = input.userMessageId;
    const reply = blocks.findLast((block) => block.kind === 'assistant')!;
    const replyId = assistantMessageIdFromBlock(reply)!;
    expect(replyId).toBeTruthy();
    expect(projectMessageView(blocks, { completedTurnIds: ['t0'] })).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'message', origin: 'ordinary_final', messageId: replyId }),
    ]));

    async function forkAndColdRead(throughMessageId: string, expectedText: string, promptId?: string) {
      const fork = await postJson<{ id: string; forked_from: unknown }>(`/api/sessions/${id}:fork`, {
        through_message_id: throughMessageId, expected_cursor: await stableCursor(id), seed: 'verbatim',
      });
      expect(fork.code, JSON.stringify(fork)).toBe(0);
      expect(fork.data.forked_from).toMatchObject({ turn_index: 0, through_user_message: false });
      const core = server!.core.accessor;
      const forkId = fork.data.id;
      const forkMain = await ensureMainAgent(getLiveSessionById(core, forkId)!);
      const wire = await readMainWireRecords(forkMain);
      const head = wire.findLast((record) => record.type === 'turn.prompt');
      expect(head).toMatchObject({ origin: { kind: 'system_trigger', name: 'thread_create' }, ...(promptId === undefined ? {} : { promptId }) });
      await closeSessionById(core, forkId);
      expect(getLiveSessionById(core, forkId)).toBeUndefined();
      const cold = await readActionBlocks(forkId);
      const userBlock = cold.findLast((block) => block.kind === 'user');
      expect(userBlock).toMatchObject({ userMessageId, text: expectedText, sourceOrigin: { kind: 'system_trigger', name: 'thread_create' } });
      expect(userBlock?.turnId).toBeDefined();
      expect(cold.findLast((block) => block.kind === 'assistant')).toMatchObject({ turnId: userBlock?.turnId, text: 'fixture answer' });
      const read = await core.get(IThreadCommunicationService).readThread({ thread: { hostId: 'local', workspaceId, sessionId: forkId } });
      expect(read.turns.at(-1)).toMatchObject({ turnId: head?.['turnId'], input: expectedText, output: 'fixture answer', origin: 'thread_created', reason: 'completed' });
    }

    await forkAndColdRead(replyId, 'Created thread task');

    await server!.close();
    await boot();
    expect(getLiveSessionById(server!.core.accessor, id)).toBeUndefined();
    const regeneratePath = `/api/sessions/${id}/messages/${replyId}:regenerate`;
    let regenerated = await postJson<PromptWire>(regeneratePath, { expected_cursor: await stableCursor(id) });
    if (regenerated.code === 40901) {
      expect(regenerated.details).toMatchObject({ reason: 'background_work' });
      const activity = getLiveSessionById(server!.core.accessor, id)!.accessor.get(ISessionActivityView);
      await vi.waitFor(() => expect(activity.state().busy).toBe(false));
      regenerated = await postJson<PromptWire>(regeneratePath, { expected_cursor: await stableCursor(id) });
    }
    expect(regenerated.code, JSON.stringify(regenerated)).toBe(0);
    expect(regenerated.data.user_message_id).toBe(userMessageId);
    const restored = await ensureMainAgent(getLiveSessionById(server!.core.accessor, id)!);
    await waitForTerminal(restored);
    const regeneratedReply = (await readActionBlocks(id)).findLast((block) => block.kind === 'assistant')!;
    const regeneratedReplyId = assistantMessageIdFromBlock(regeneratedReply)!;
    expect(regeneratedReplyId).not.toBe(replyId);
    await forkAndColdRead(regeneratedReplyId, 'Created thread task', regenerated.data.prompt_id);

    const edited = await postJson<PromptWire>(`/api/sessions/${id}/messages/${userMessageId}:edit`, {
      content: [{ type: 'text', text: 'Edited thread task' }], expected_cursor: await stableCursor(id),
    });
    expect(edited.code, JSON.stringify(edited)).toBe(0);
    expect(edited.data.user_message_id).toBe(userMessageId);
    await waitForTerminal(restored);
    expect(modelRequestCount).toBe(3);
    const editedReply = (await readActionBlocks(id)).findLast((block) => block.kind === 'assistant')!;
    const editedReplyId = assistantMessageIdFromBlock(editedReply)!;
    expect(editedReplyId).not.toBe(regeneratedReplyId);
    await forkAndColdRead(editedReplyId, 'Edited thread task', edited.data.prompt_id);
    const checkEdited = async () => expect((await readActionBlocks(id)).filter((block) => block.kind === 'user')).toMatchObject([
      { userMessageId, text: 'Edited thread task', sourceOrigin: { kind: 'system_trigger', name: 'thread_create' } },
    ]);
    await checkEdited();
    await closeSessionById(server!.core.accessor, id);
    await checkEdited();
  });

  it.each([['ThreadSend', 0], ['ThreadSend', 1], ['targeted room message', 0]] as const)('edits, forks and reruns a %s input at turn %i', async (producer, turn) => {
    const source = await createSession();
    const target = turn === 0 ? { id: await createSession() } : await createTerminalPrompt('Earlier turn');
    const core = server!.core.accessor;
    const session = getLiveSessionById(core, target.id)!;
    const main = await ensureMainAgent(session);
    if (turn === 0) await main.accessor.get(IAgentProfileService).bind({ profile: 'agent', model: 'stub', thinking: 'high' });
    const workspaceId = session.accessor.get(ISessionContext).workspaceId;
    const service = core.get(IThreadCommunicationService);
    const thread = { hostId: 'local', workspaceId, sessionId: target.id };
    const delivery = producer === 'ThreadSend'
      ? await peerSendCapability(service)[SEND_PEER_THREAD_MESSAGE]({
        source: { ...thread, sessionId: source }, target: thread,
        content: 'Inbound task', idempotencyKey: 'send-thread-task', allowWhenDisabled: true,
      })
      : await service.sendRoomMessage({ target: thread, roomId: 'fixture-room', targeted: true,
        content: 'Inbound task', idempotencyKey: 'send-room-task' });
    const kind = producer === 'ThreadSend' ? 'peer_thread' : 'room_message';
    await vi.waitFor(() => expect(modelRequestCount).toBe(turn + 1));
    await waitForTerminal(main);
    const blocks = await readActionBlocks(target.id);
    expect(blocks.findLast((block) => block.kind === 'user')).toMatchObject({ userMessageId: delivery.messageId, sourceOrigin: { kind } });
    const reply = blocks.findLast((block) => block.kind === 'assistant')!;
    const fork = await postJson<{ forked_from: unknown }>(`/api/sessions/${target.id}:fork`, {
      through_message_id: delivery.messageId, expected_cursor: await stableCursor(target.id), seed: 'verbatim',
    });
    expect(fork.code, JSON.stringify(fork)).toBe(0);
    expect(fork.data.forked_from).toMatchObject({ turn_index: turn, through_user_message: true });
    const regenerated = await postJson<PromptWire>(`/api/sessions/${target.id}/messages/${assistantMessageIdFromBlock(reply)}:regenerate`, {
      expected_cursor: await stableCursor(target.id),
    });
    expect(regenerated.code, JSON.stringify(regenerated)).toBe(0);
    expect(regenerated.data.user_message_id).toBe(delivery.messageId);
    await waitForTerminal(main);
    const edited = await postJson<PromptWire>(`/api/sessions/${target.id}/messages/${delivery.messageId}:edit`, {
      content: [{ type: 'text', text: 'Edited inbound task' }], expected_cursor: await stableCursor(target.id),
    });
    expect(edited.code, JSON.stringify(edited)).toBe(0);
    await waitForTerminal(main);
    expect((await readActionBlocks(target.id)).findLast((block) => block.kind === 'user')).toMatchObject({
      userMessageId: delivery.messageId, text: 'Edited inbound task', sourceOrigin: { kind },
    });
    expect(modelRequestCount).toBe(turn + 3);
  });

  it('regenerates and edits a Send now input without cutting the prompt that opened the turn', async () => {
    const id = await createSession();
    const main = await ensureMainAgent(getLiveSessionById(server!.core.accessor, id)!);
    await main.accessor.get(IAgentProfileService).bind({ profile: 'agent', model: 'stub', thinking: 'high' });
    const { promise: ready, resolve: started } = Promise.withResolvers<void>();
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    modelRequestGate = gate;
    modelRequestStarted = started;
    const initial = await postJson<PromptWire>(`/api/sessions/${id}/prompts`, { content: [{ type: 'text', text: 'Opening prompt' }] });
    expect(initial.code, JSON.stringify(initial)).toBe(0);
    await ready;
    const queued = await postJson<PromptWire>(`/api/sessions/${id}/prompts`, { content: [{ type: 'text', text: 'Steered prompt' }] });
    let steer;
    try {
      expect(queued.data.status).toBe('queued');
      steer = await postJson<{ steered: boolean }>(`/api/sessions/${id}/prompts/${queued.data.prompt_id}:steer`, {});
    } finally {
      release();
    }
    expect(steer.code, JSON.stringify(steer)).toBe(0);
    await waitForTerminal(main);
    expect(await readMainWireRecords(main)).toContainEqual(expect.objectContaining({ type: 'turn.steer', turnId: 0 }));
    const blocks = await readActionBlocks(id);
    expect(blocks.filter((block) => block.kind === 'user').map((block) => [block.userMessageId, block.text])).toEqual([
      [initial.data.user_message_id, 'Opening prompt'], [queued.data.user_message_id, 'Steered prompt'],
    ]);
    const reply = blocks.findLast((block) => block.kind === 'assistant')!;
    const regenerate = await postJson<PromptWire>(`/api/sessions/${id}/messages/${assistantMessageIdFromBlock(reply)}:regenerate`, {
      expected_cursor: await stableCursor(id),
    });
    expect(regenerate.code, JSON.stringify(regenerate)).toBe(0);
    expect(regenerate.data.user_message_id).toBe(queued.data.user_message_id);
    await waitForTerminal(main);
    const edit = await postJson<PromptWire>(`/api/sessions/${id}/messages/${queued.data.user_message_id}:edit`, {
      content: [{ type: 'text', text: 'Edited steer' }], expected_cursor: await stableCursor(id),
    });
    expect(edit.code, JSON.stringify(edit)).toBe(0);
    await waitForTerminal(main);
    expect((await readActionBlocks(id)).filter((block) => block.kind === 'user').map((block) => [block.userMessageId, block.text])).toEqual([
      [initial.data.user_message_id, 'Opening prompt'], [queued.data.user_message_id, 'Edited steer'],
    ]);
  });

  it('edits a real prompt with a new run id and replays the same operation receipt', async () => {
    const { id, main, submitted, requestCount } = await createTerminalPrompt('original prompt');
    const expected_cursor = await stableCursor(id);
    const body = {
      operation_id: 'message-edit-replay',
      content: [{ type: 'text', text: 'edited prompt' }],
      expected_cursor,
    };
    const edited = await postJson<PromptWire>(
      `/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`,
      body,
    );
    expect(edited.code, JSON.stringify(edited)).toBe(0);
    expect(edited.data.prompt_id).not.toBe(submitted.data.prompt_id);
    expect(edited.data.user_message_id).toBe(submitted.data.user_message_id);
    await waitForTerminal(main);
    expect(requestCount()).toBe(2);

    const replay = await postJson<PromptWire>(
      `/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`,
      body,
    );
    expect(replay.code, JSON.stringify(replay)).toBe(0);
    expect(replay.data).toEqual(edited.data);
    expect(requestCount()).toBe(2);

    const mismatch = await postJson(
      `/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`,
      { ...body, content: [{ type: 'text', text: 'different payload' }] },
    );
    expect(mismatch.code).toBe(40938);
    const listed = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`);
    expect(listed.body.data.items.find((message) => message.id === submitted.data.user_message_id)).toMatchObject({
      role: 'user',
      content: [{ type: 'text', text: 'edited prompt' }],
    });
  });

  it('keeps repeated edit-resend projections consistent across live reads and cold replay', async () => {
    const { id, main, submitted, requestCount } = await createTerminalPrompt('original prompt');
    const path = `/api/sessions/${id}/transcript?agent_id=main&transcript_coverage_version=2`;
    const readProjection = async () => {
      const response = await getJson<import('@kiki/transcript').TranscriptResponse>(path);
      expect(response.body.code, JSON.stringify(response.body)).toBe(0);
      return response.body.data;
    };
    const client = createKlient({ endpoint: base, token: server!.localOwnerToken, WebSocket: WebSocket as unknown as typeof globalThis.WebSocket });
    const view = client.session(id).view;
    const protocolErrors: import('@kiki/klient/session-view').SessionViewSignal[] = [];
    const subscribe = view.subscribe.bind(view);
    vi.spyOn(view, 'subscribe').mockImplementation((options, callback) => subscribe(options, (signal) => {
      if (signal.type === 'protocolError') protocolErrors.push(signal);
      callback(signal);
    }));
    const controller = new SessionController(createSessionTransport(client), view, id);
    const observations: string[][] = [];
    const unsubscribe = controller.subscribe(() => observations.push(controller.getState().blocks.map((block) => block.id)));
    try {
      await controller.open();
      await vi.waitFor(() => {
        controller.flushFrames();
        expect(controller.getState().blocks.some((block) => block.kind === 'user' && block.text === 'original prompt')).toBe(true);
      });
      await readProjection();
      for (let revision = 1; revision <= 3; revision += 1) {
        const followup = await postJson<PromptWire>(`/api/sessions/${id}/prompts`, {
          content: [{ type: 'text', text: `discarded followup ${revision}` }],
        });
        expect(followup.code, JSON.stringify(followup)).toBe(0);
        await waitForTerminal(main);
        const text = `edited prompt ${revision}`;
        const body = { operation_id: `repeat-edit-${revision}`, content: [{ type: 'text', text }], expected_cursor: await stableCursor(id) };
        const edited = await postJson<PromptWire>(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, body);
        expect(edited.code, JSON.stringify(edited)).toBe(0);
        expect(edited.data.user_message_id).toBe(submitted.data.user_message_id);
        await waitForTerminal(main);
        expect(requestCount()).toBe(revision * 2 + 1);
        const replay = await postJson<PromptWire>(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, body);
        expect(replay.data).toEqual(edited.data);
        expect(requestCount()).toBe(revision * 2 + 1);
        const projection = await readProjection();
        const turns = projection.items.filter((item) => item.kind === 'turn');
        expect(turns).toHaveLength(1);
        expect(turns[0]).toMatchObject({ message: { messageId: submitted.data.user_message_id }, prompt: text });
        expect((await readProjection()).items).toEqual(projection.items);
        await vi.waitFor(() => {
          controller.flushFrames();
          expect(controller.getState().blocks.filter((block) => block.kind === 'user')).toMatchObject([
            { userMessageId: submitted.data.user_message_id, text },
          ]);
          expect(controller.getState().blocks.some((block) => block.kind === 'assistant' && block.text === 'fixture answer')).toBe(true);
          expect(controller.getState().resyncFailed).toBe(false);
        });
      }
      expect(observations.filter((ids) => new Set(ids).size !== ids.length)).toEqual([]);
      expect(protocolErrors).toEqual([]);
      controller.close();
      const live = await readProjection();
      await closeSessionById(server!.core.accessor, id);
      const cold = await readProjection();
      expect(cold.items).toEqual(live.items);
      const reopened = new SessionController(createSessionTransport(client), view, id);
      try {
        await reopened.open();
        await vi.waitFor(() => {
          reopened.flushFrames();
          expect(reopened.getState().blocks.filter((block) => block.kind === 'user')).toMatchObject([
            { userMessageId: submitted.data.user_message_id, text: 'edited prompt 3' },
          ]);
        });
      } finally { reopened.close(); }
      expect(requestCount()).toBe(7);
    } finally {
      unsubscribe();
      controller.close();
      await client.close();
    }
  });

  type ReplayFault = 'missing undo' | 'missing retained answer' | 'shortened answer' | 'changed answer' |
    'wrong replacement' | 'metadata' | 'metadata and binding' | 'three-line prefix' | 'empty wire' |
    'partial tail' | 'missing new answer' | 'truncated new answer' | 'before edit';

  function damageRewrite(source: Buffer, fault: ReplayFault, promptId: string): Buffer {
    const lines = source.toString('utf8').split('\n');
    expect(lines.pop()).toBe('');
    const records: {
      type: string;
      replacementPrompt?: { promptId: string; message: { content: { text: string }[] } };
      event?: { type: string; part: { text: string } };
    }[] = lines.map(line => JSON.parse(line));
    const undo = records.filter(r => r.type === 'context.undo' && r.replacementPrompt?.promptId === promptId);
    expect(undo).toHaveLength(1);
    expect(undo[0]!.replacementPrompt!.message.content).toMatchObject([{ text: 'fresh' }]);
    const prefix = (n: number) => Buffer.from(lines.slice(0, n).join('\n') + '\n');
    if (fault === 'empty wire') return Buffer.alloc(0);
    if (fault === 'metadata') return prefix(1);
    if (fault === 'metadata and binding') return prefix(2);
    if (fault === 'three-line prefix') {
      expect(records.slice(0, 3).map(r => r.type)).toEqual(['metadata', 'runtime.set_binding', 'permission.set_mode']);
      return prefix(3);
    }
    if (fault === 'partial tail') return Buffer.concat([source, Buffer.from('{"type":')]);
    const newAnswer = fault === 'missing new answer' || fault === 'truncated new answer';
    const answers = records.filter(r => r.type === 'context.append_loop_event' && r.event?.type === 'content.part');
    const target = fault === 'missing undo' || fault === 'wrong replacement' ? undo[0]!
      : newAnswer ? answers.at(-1)! : answers[0]!;
    const index = records.indexOf(target);
    expect(index).toBeGreaterThan(0);
    if (newAnswer) {
      expect(index).toBeGreaterThan(records.indexOf(undo[0]!));
      expect(target.event?.part.text).toBe('fixture answer');
    }
    if (fault === 'truncated new answer') return Buffer.concat([prefix(index), Buffer.from(lines[index]!).subarray(0, 15)]);
    if (fault === 'wrong replacement') {
      target.replacementPrompt!.message.content[0]!.text = 'wrong';
      lines[index] = JSON.stringify(target);
    } else if (fault === 'shortened answer' || fault === 'changed answer') {
      expect(target.event?.part.text).toBe('1010');
      target.event!.part.text = fault === 'shortened answer' ? '10' : '2010';
      lines[index] = JSON.stringify(target);
    } else {
      const [removed] = lines.splice(index, 1);
      expect(lines.length).toBe(records.length - 1);
      const restored = lines.toSpliced(index, 0, removed!);
      expect(Buffer.from(restored.join('\n') + '\n').equals(source)).toBe(true);
    }
    const damaged = prefix(lines.length);
    if (fault === 'wrong replacement' || fault === 'changed answer') expect(damaged.byteLength).toBe(source.byteLength);
    expect(damaged.at(-1)).toBe(10);
    return damaged;
  }

  it.each<{ name: string; faults: ReplayFault[]; turns?: number; editFirst?: boolean; reopenAfter?: number; tailOnly?: boolean }>([
    { name: 'missing undo at full EOF', faults: ['missing undo'], editFirst: true },
    { name: 'missing retained answer', faults: ['missing retained answer'] },
    { name: 'legitimate repeated text', faults: ['shortened answer'] },
    { name: 'same-size answer corruption', faults: ['changed answer'] },
    { name: 'same-id wrong replacement', faults: ['wrong replacement'] },
    { name: 'same-size corruption before the current epoch', faults: ['changed answer'], reopenAfter: 1 },
    { name: 'before edit inside the opening boundary', faults: ['before edit'], reopenAfter: 1 },
    { name: 'before edit outside the opening boundary', faults: ['before edit'], turns: 4, reopenAfter: 3 },
    { name: 'tail-only intact history', faults: [], turns: 5, reopenAfter: 4, tailOnly: true },
    { name: 'tail-only changed boundary', faults: ['before edit'], turns: 3, reopenAfter: 2, tailOnly: true },
    { name: 'tail-only changed prefix', faults: ['before edit'], turns: 5, reopenAfter: 4, tailOnly: true },
    { name: 'initialization prefixes', faults: ['metadata', 'metadata and binding'] },
    { name: 'three-line prefix', faults: ['three-line prefix'] },
    { name: 'empty file', faults: ['empty wire'] },
    { name: 'missing or partial new answer on retry', faults: ['missing undo', 'missing new answer', 'truncated new answer'] },
    { name: 'partial tail after undo', faults: ['partial tail'] },
    { name: 'evicted history', turns: 21, faults: ['missing undo'] },
    { name: 'intact rewrite', faults: [] },
  ])('proves rewrite replay across $name', async ({ faults, turns = 2, editFirst, reopenAfter, tailOnly }) => {
    modelAnswer = tailOnly ? 'fixture answer' : '1010';
    const { id, main: first, submitted, requestCount } = await createTerminalPrompt(tailOnly ? 'seed' : 'keep');
    if (tailOnly) {
      const request = (await readMainWireRecords(first)).find(record => record.type === 'llm.request');
      expect(request).toBeDefined();
      const wire = first.accessor.get(IWireService);
      for (let i = 0; i < 5; i++) {
        wire.appendRecord({ ...request!, id: randomUUID(), systemPrompt: 'x'.repeat(2 << 20) });
        await wire.flush();
      }
    }
    let main = first;
    const file = join(home!, first.accessor.get(IAgentScopeContext).scope(), AGENT_WIRE_RECORD_KEY);
    let opening: Buffer | undefined;
    let offset = -1;
    let last = submitted.data;
    for (let i = 1; i < turns; i++) {
      if (i === reopenAfter) {
        await closeSessionById(server!.core.accessor, id);
        opening = await readFile(file);
        main = await ensureMainAgent((await resumeSessionById(server!.core.accessor, id))!);
      }
      const keep = tailOnly && i === 1;
      modelAnswer = keep ? '1010' : 'fixture answer';
      const text = keep ? 'keep' : i < (reopenAfter ?? 1) ? `mid${i - 1}` : `prior-${i}`;
      const next = await postJson<PromptWire>(`/api/sessions/${id}/prompts`, { content: [{ type: 'text', text }] });
      expect(next.code).toBe(0);
      await waitForTerminal(main);
      last = next.data;
    }
    const target = editFirst ? submitted.data : last;
    const read = async () => {
      const { body } = await getJson<TranscriptResponse>(`/api/sessions/${id}/transcript?agent_id=main&transcript_coverage_version=2`);
      expect(body.code).toBe(0);
      return body.data.items.filter(item => item.kind === 'turn').map(turn => ({
        prompt: turn.prompt, state: turn.state, id: turn.message?.messageId,
        answers: turn.steps.flatMap(step => step.frames.flatMap(frame => frame.kind === 'text' && frame.role === 'assistant' ? [frame.text] : [])),
      }));
    };
    const client = createKlient({ endpoint: base, token: server!.localOwnerToken });
    const open = () => new SessionController(createSessionTransport(client), client.session(id).view, id);
    let controller = open();
    const assertView = async (texts: string[]) => vi.waitFor(() => {
      controller.flushFrames();
      const { blocks, resyncFailed } = controller.getState();
      expect(resyncFailed).toBe(false);
      const visible = blocks.flatMap(b => b.kind === 'user' || b.kind === 'assistant' ? [b.text] : []);
      expect(turns === 21 ? visible.slice(-texts.length) : visible).toEqual(texts);
      expect(blocks.findLast(b => b.kind === 'user')?.userMessageId).toBe(target.user_message_id);
    }, { timeout: 5_000 });
    const operation_id = 'edit-with-replay-proof';
    const path = `/api/sessions/${id}/messages/${target.user_message_id}:edit`;
    const attempts: { accepted: boolean | null; changedEpoch: boolean; complete?: boolean }[] = [];
    const restored: boolean[] = [];
    const unprovable = tailOnly && faults.length > 0;
    const stream = vi.spyOn(wireRecords, 'streamWireRecords');
    const original = TranscriptService.prototype.reconcileAfterRewrite;
    const reconcile = vi.spyOn(TranscriptService.prototype, 'reconcileAfterRewrite').mockImplementation(async function (this: TranscriptService, ...args) {
      const fault = faults[attempts.length];
      if (turns === 21) {
        await vi.waitFor(() => {
          expect(this.forSessionLive(id)?.getAgent('main')?.residentReport().turns).toBe(20);
        });
      }
      const { wirePath } = (await this.historyWireLocation(id, 'main'))!;
      await main.accessor.get(IWireService).flush();
      const source = await readFile(wirePath);
      const before = this.getTranscriptCursor(id, 'main');
      const start = stream.mock.calls.length;
      try {
        if (fault === 'before edit') {
          expect(source[offset]).toBe(0x32);
          source[offset] = 0x31;
          expect(source.subarray(0, opening!.length).equals(opening!)).toBe(true);
        } else if (fault) {
          const damaged = damageRewrite(source, fault, operation_id);
          await writeFile(wirePath, damaged);
          expect((await readFile(wirePath)).equals(damaged)).toBe(true);
        }
        const accepted = await original.apply(this, args);
        const call = stream.mock.calls.findIndex(([path], index) => index >= start && path === wirePath);
        const read = call < 0 ? undefined : await stream.mock.results[call]!.value;
        attempts.push({ accepted, complete: read?.complete, changedEpoch: before.epoch !== this.getTranscriptCursor(id, 'main').epoch });
        return accepted;
      } finally {
        if (fault) {
          await writeFile(wirePath, source);
          restored.push((await readFile(wirePath)).equals(source));
        }
      }
    });
    try {
      await controller.open();
      await vi.waitFor(() => {
        controller.flushFrames();
        expect(controller.getState().blocks.findLast(b => b.kind === 'user')?.text).toBe(`prior-${turns - 1}`);
      }, { timeout: 5_000 });
      const initial = await read();
      if (turns === 21) expect(initial).toHaveLength(20);
      else expect(initial.find(turn => turn.prompt === 'keep')).toMatchObject({ answers: ['1010'], state: 'completed' });
      if (tailOnly) {
        expect(opening!.length).toBeGreaterThan(10 << 20);
        expect(main.accessor.get(IWireService).createTranscriptReplayVerifier!()).toBeUndefined();
      }
      const body = { operation_id, content: [{ type: 'text', text: 'fresh' }], expected_cursor: await stableCursor(id) };
      if (faults[0] === 'before edit') {
        await assertView(initial.flatMap(turn => [turn.prompt!, ...turn.answers]));
        const line = opening!.toString('utf8').split('\n').find(raw => {
          const record = JSON.parse(raw);
          return record.type === 'context.append_loop_event' && record.event.type === 'content.part' && record.event.part.text === '1010';
        })!;
        offset = opening!.indexOf(line) + Buffer.from(line).indexOf('"text":"1010"') + Buffer.byteLength('"text":"');
        expect(opening!.subarray(offset, offset + 4).toString()).toBe('1010');
        expect(opening!.length - offset > 4096).toBe(reopenAfter! > 2);
        await main.accessor.get(IWireService).flush();
        const bytes = await readFile(file);
        expect(bytes.subarray(0, opening!.length).equals(opening!)).toBe(true);
        bytes[offset] = 0x32;
        await writeFile(file, bytes);
        expect((await readFile(file)).equals(bytes)).toBe(true);
      }
      let receipt: PromptWire | undefined;
      const expected = [
        ...(editFirst ? [] : initial.slice(0, -1)),
        { prompt: 'fresh', id: target.user_message_id, state: 'completed', answers: ['fixture answer'] },
      ];
      const texts = expected.flatMap(turn => [turn.prompt!, ...turn.answers]);
      const attemptCount = unprovable ? 1 : faults.length + 1;
      for (let index = 0; index < Math.max(3, faults.length + 2); index++) {
        stream.mockClear();
        const result = await postJson<PromptWire>(path, body);
        expect(result.code, JSON.stringify(result)).toBe(0);
        receipt ??= result.data;
        expect(result.data).toEqual(receipt);
        await waitForTerminal(main);
        const fault = faults[index];
        if (fault) expect(restored[index]).toBe(true);
        expect(attempts).toHaveLength(Math.min(index + 1, attemptCount));
        if (tailOnly) {
          const scans = stream.mock.calls.flatMap(([path], i) => path === file ? [stream.mock.results[i]!.value] : []);
          const bytes = (await Promise.all(scans)).reduce((sum, read) => sum + read.bytesRead, 0);
          if (unprovable || index > 0) expect(bytes).toBe(0);
          else expect(bytes).toBeGreaterThan(10 << 20);
        }
        if (index < attemptCount) expect(attempts[index]).toEqual({
          accepted: unprovable ? null : !fault, changedEpoch: !fault,
          complete: unprovable ? undefined : fault !== 'partial tail' && fault !== 'truncated new answer',
        });
        expect(requestCount()).toBe(turns + 1);
        expect(await read()).toEqual(expected);
        await assertView(texts);
      }
      expect(reconcile).toHaveBeenCalledTimes(attemptCount);
      controller.close();
      await closeSessionById(server!.core.accessor, id);
      const cold = await read();
      expect(turns === 21 ? cold.slice(-expected.length) : cold).toEqual(expected);
      controller = open();
      await controller.open();
      await assertView(texts);
    } finally {
      stream.mockRestore();
      reconcile.mockRestore();
      controller.close();
      await client.close();
    }
  });

  it.each(['retained', 'manual', 'idle'] as const)('retires pending branch replay on %s lifecycle', async release => {
    if (release === 'idle') vi.stubEnv('KIKI_SUBAGENT_RELEASE_GRACE_MS', '4500');
    try {
      const { id, root, lifecycle, agentId, path, send, branch } = await branchForRewrite();
      await send('prior');
      const read = async (prompt: string) => {
        const { body } = await getJson<TranscriptResponse>(`${root}/transcript?agent_id=${agentId}&transcript_coverage_version=2`);
        expect(body.code).toBe(0);
        const turns = body.data.items.filter(item => item.kind === 'turn');
        expect(turns.at(-1)).toMatchObject({ prompt, state: 'completed' });
        expect(turns.at(-1)!.steps.flatMap(step => step.frames.flatMap(frame => frame.kind === 'text' && frame.role === 'assistant' ? [frame.text] : []))).toEqual(['fixture answer']);
      };
      await read('prior');
      const body = { operation_id: 'branch-replay-proof', expected_cursor: await stableCursor(id), content: [{ type: 'text', text: 'fresh' }] };
      const original = TranscriptService.prototype.reconcileAfterRewrite;
      const reconcile = vi.spyOn(TranscriptService.prototype, 'reconcileAfterRewrite').mockImplementationOnce(async function (this: TranscriptService, ...args) {
        const { wirePath } = (await this.historyWireLocation(id, agentId))!;
        await branch.accessor.get(IWireService).flush();
        const source = await readFile(wirePath);
        const damaged = damageRewrite(source, 'missing undo', body.operation_id);
        try {
          await writeFile(wirePath, damaged);
          expect((await readFile(wirePath)).equals(damaged)).toBe(true);
          return await original.apply(this, args);
        } finally {
          await writeFile(wirePath, source);
          expect((await readFile(wirePath)).equals(source)).toBe(true);
        }
      });
      const stream = vi.spyOn(wireRecords, 'streamWireRecords');
      try {
        const submit = () => postJson<PromptWire>(`${path}:edit`, body);
        const edited = await submit();
        expect(edited.code, JSON.stringify(edited)).toBe(0);
        await waitForTerminal(branch);
        expect(await reconcile.mock.results[0]!.value).toBe(false);
        expect(stream.mock.calls.some(([file, options]) => file.includes(agentId) && options?.includeRawRecord)).toBe(true);
        expect(lifecycle.get(agentId)).toBe(branch);
        await read('fresh');
        if (release === 'manual') await lifecycle.remove(agentId);
        if (release !== 'retained') await vi.waitFor(() => { expect(lifecycle.get(agentId)).toBeUndefined(); }, { timeout: 15_000 });
        expect((await submit()).data).toEqual(edited.data);
        const current = lifecycle.get(agentId);
        expect(current).toBeDefined();
        expect(current === branch).toBe(release === 'retained');
        await read('fresh');
        stream.mockClear();
        expect((await submit()).data).toEqual(edited.data);
        const results = await Promise.all(reconcile.mock.results.map(result => result.value));
        expect({ results, reads: stream.mock.calls.filter(([file]) => file.includes(agentId)).length }).toEqual({
          results: release === 'retained' ? [false, true] : [false], reads: 0,
        });
        await read('fresh');
        expect(modelRequestCount).toBe(3);
      } finally {
        stream.mockRestore();
        reconcile.mockRestore();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('replays an after-commit edit failure without duplicating the rewrite', async () => {
    const { id, main, submitted, requestCount } = await createTerminalPrompt('original prompt');
    const reconcile = vi.spyOn(TranscriptService.prototype, 'reconcileAfterRewrite').mockImplementationOnce(async () => {
      throw new Error('fixture transcript reconcile failed after history commit');
    });
    try {
      const body = {
        operation_id: 'message-edit-after-commit-replay',
        content: [{ type: 'text', text: 'edited after commit failure' }],
        expected_cursor: await stableCursor(id),
      };
      const edited = await postJson<PromptWire>(
        `/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`,
        body,
      );
      expect(edited.code, JSON.stringify(edited)).toBe(0);
      expect(['running', 'queued', 'blocked']).toContain(edited.data.status);
      expect(edited.data.user_message_id).toBe(submitted.data.user_message_id);
      await waitForTerminal(main);
      expect(requestCount()).toBe(2);

      const listed = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`);
      expect(listed.body.data.items.find((message) => message.id === submitted.data.user_message_id)).toMatchObject({
        role: 'user',
        content: [{ type: 'text', text: 'edited after commit failure' }],
      });
      const wire = await readMainWireRecords(main);
      expect(wire).toContainEqual(expect.objectContaining({
        type: 'context.append_message',
        message: expect.objectContaining({
          id: submitted.data.user_message_id,
          content: [{ type: 'text', text: 'original prompt' }],
        }),
      }));
      const undo = wire.find((record) => record.type === 'context.undo');
      expect(undo).toMatchObject({
        count: expect.any(Number),
        replacementPrompt: {
          schemaVersion: 1,
          promptId: edited.data.prompt_id,
          userMessageId: submitted.data.user_message_id,
          createdAt: expect.any(String),
          retryFingerprint: expect.any(String),
          message: {
            id: submitted.data.user_message_id,
            role: 'user',
            content: [{ type: 'text', text: 'edited after commit failure' }],
            toolCalls: [],
          },
          alreadyMaterialized: true,
          appendTiming: 'agent_idle',
          revision: 0,
          queueIndex: expect.any(Number),
        },
      });

      const replay = await postJson<PromptWire>(
        `/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`,
        body,
      );
      expect(replay.code, JSON.stringify(replay)).toBe(0);
      expect(replay.data).toEqual(edited.data);
      expect(requestCount()).toBe(2);
      expect(reconcile).toHaveBeenCalledTimes(2);

      const thirdReplay = await postJson<PromptWire>(
        `/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`,
        body,
      );
      expect(thirdReplay.code, JSON.stringify(thirdReplay)).toBe(0);
      expect(thirdReplay.data).toEqual(edited.data);
      expect(requestCount()).toBe(2);
      expect(reconcile).toHaveBeenCalledTimes(2);
    } finally {
      reconcile.mockRestore();
    }
  });

  it('regenerates after aborting a real pending assistant turn', async () => {
    modelRequestMode = 'pending';
    let requestStarted!: () => void;
    const requestReady = new Promise<void>((resolve) => { requestStarted = resolve; });
    modelRequestStarted = requestStarted;
    const id = await createSession();
    const session = getLiveSessionById(server!.core.accessor, id);
    if (session === undefined) throw new Error(`session ${id} not found`);
    const main = await ensureMainAgent(session);
    await main.accessor.get(IAgentProfileService).bind({ profile: 'agent', model: 'stub', thinking: 'high' });
    const submitted = await postJson<PromptWire>(`/api/sessions/${id}/prompts`, {
      content: [{ type: 'text', text: 'interrupt me' }],
    });
    expect(submitted.code, JSON.stringify(submitted)).toBe(0);
    await requestReady;
    const aborted = await postJson<{ aborted: boolean }>(
      `/api/sessions/${id}/prompts/${submitted.data.prompt_id}:abort`,
      {},
    );
    expect(aborted.code, JSON.stringify(aborted)).toBe(0);
    expect(aborted.data).toEqual({ aborted: true });
    await waitForTerminal(main);

    const interrupted = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`);
    const assistant = interrupted.body.data.items.find((message) => message.role === 'assistant');
    expect(assistant).toMatchObject({ content: [{ type: 'text', text: 'partial answer' }] });
    modelRequestMode = 'complete';
    const regenerated = await postJson<PromptWire>(
      `/api/sessions/${id}/messages/${assistant!.id}:regenerate`,
      { operation_id: 'message-regenerate-after-abort', expected_cursor: await stableCursor(id) },
    );
    expect(regenerated.code, JSON.stringify(regenerated)).toBe(0);
    expect(regenerated.data.prompt_id).not.toBe(submitted.data.prompt_id);
    expect(regenerated.data.user_message_id).toBe(submitted.data.user_message_id);
    await waitForTerminal(main);
    expect(modelRequestCount).toBe(2);
    expect(main.accessor.get(IAgentPromptService).list()).toMatchObject({ active: undefined, pending: [] });
    const final = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`);
    expect(final.body.data.items.find((message) => message.id === submitted.data.user_message_id)).toMatchObject({
      content: [{ type: 'text', text: 'interrupt me' }],
    });
    expect(final.body.data.items.some((message) => message.content.some((part) => part['text'] === 'fixture answer'))).toBe(true);
  });

  it('regenerates a real terminal prompt as a new run and replays without executing again', async () => {
    const { id, main, submitted, requestCount } = await createTerminalPrompt('original prompt');
    const initial = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`);
    const assistant = initial.body.data.items.find((message) => message.role === 'assistant');
    expect(assistant).toBeDefined();
    const body = {
      operation_id: 'message-regenerate-replay',
      expected_cursor: await stableCursor(id),
    };
    const regenerated = await postJson<PromptWire>(
      `/api/sessions/${id}/messages/${assistant!.id}:regenerate`,
      body,
    );
    expect(regenerated.code, JSON.stringify(regenerated)).toBe(0);
    expect(regenerated.data.prompt_id).not.toBe(submitted.data.prompt_id);
    expect(regenerated.data.user_message_id).toBe(submitted.data.user_message_id);
    await waitForTerminal(main);
    expect(requestCount()).toBe(2);

    const replay = await postJson<PromptWire>(
      `/api/sessions/${id}/messages/${assistant!.id}:regenerate`,
      body,
    );
    expect(replay.code, JSON.stringify(replay)).toBe(0);
    expect(replay.data).toEqual(regenerated.data);
    expect(requestCount()).toBe(2);
  });

  it('replays a main attachment and text presentation after the source file is deleted', async () => {
    const id = await createSession();
    const session = getLiveSessionById(server!.core.accessor, id);
    if (session === undefined) throw new Error(`session ${id} not found`);
    const main = await ensureMainAgent(session);
    await main.accessor.get(IAgentProfileService).bind({ profile: 'agent', model: 'stub', thinking: 'high' });
    const bytes = new TextEncoder().encode('attachment fixture');
    const uploaded = await uploadFixtureFile(bytes, 'fixture.txt', 'text/plain');
    const text = 'inspect attachment';
    const presentation = {
      spans: [{ start: 0, end: text.length, kind: 'attachment' as const, quote: text }],
    };
    const body = {
      prompt_id: 'main-attachment-retry',
      content: [
        { type: 'text' as const, text, presentation },
        { type: 'file' as const, file_id: uploaded.id, name: 'fixture.txt', media_type: 'text/plain', size: bytes.byteLength },
      ],
    };

    const [first, concurrent] = await Promise.all([
      postJson<PromptWire>(`/api/sessions/${id}/prompts`, body),
      postJson<PromptWire>(`/api/sessions/${id}/prompts`, body),
    ]);
    expect(first.code, JSON.stringify(first)).toBe(0);
    expect(['running', 'queued']).toContain(first.data.status);
    expect(first.data.user_message_id).toBe(first.data.prompt_id);
    expect(first.data).toMatchObject({ origin: { kind: 'user' } });
    expect(first.data.content).toEqual([
      { type: 'text', text, presentation },
      expect.objectContaining({
        type: 'text', text: expect.stringContaining('Attached file "fixture.txt"'),
        presentation: { spans: [expect.objectContaining({
          start: 0, kind: 'attachment', attachment: expect.objectContaining({
            name: 'fixture.txt', mime: 'text/plain', size: bytes.byteLength, path: expect.any(String),
          }),
        })] },
      }),
    ]);
    expect(concurrent.code, JSON.stringify(concurrent)).toBe(0);
    expect(concurrent.data).toEqual(first.data);
    await vi.waitFor(() => expect(modelRequestCount).toBeGreaterThan(0), { timeout: 5_000 });
    await waitForTerminal(main);
    expect(modelRequestCount).toBe(1);

    await deleteFixtureFile(uploaded.id);
    const replay = await postJson<PromptWire>(`/api/sessions/${id}/prompts`, body);
    expect(replay.code, JSON.stringify(replay)).toBe(0);
    expect(replay.data).toEqual(first.data);
    expect(replay.data.user_message_id).toBe(first.data.user_message_id);
    expect(modelRequestCount).toBe(1);

    const mismatch = await postJson(
      `/api/sessions/${id}/prompts`,
      { ...body, content: [{ type: 'text', text: 'different', presentation }, body.content[1] ] },
    );
    expect(mismatch.code).toBe(40938);
    const changedPresentation = await postJson(`/api/sessions/${id}/prompts`, {
      ...body, content: [{ type: 'text', text, presentation: { spans: [{ ...presentation.spans[0], quote: 'changed' }] } }, body.content[1]],
    });
    expect(changedPresentation.code).toBe(40938);
    const fresh = await postJson(`/api/sessions/${id}/prompts`, { ...body, prompt_id: 'fresh-attachment' });
    expect(fresh.code).toBe(40407);
    expect(modelRequestCount).toBe(1);

    await server!.close();
    server = undefined;
    await boot();
    const restoredReplay = await postJson<PromptWire>(`/api/sessions/${id}/prompts`, body);
    expect(restoredReplay.code, JSON.stringify(restoredReplay)).toBe(0);
    expect(restoredReplay.data).toEqual(first.data);
    expect(modelRequestCount).toBe(1);
  });

  it('does not cache a history refresh whose admission crosses any session archive (global generation guard)', async () => {
    const id = await createSession();
    const other = await createSession();
    await seedMainAgentMessages(id, [
      { role: 'user', content: [{ type: 'text', text: 'raced-a' }], toolCalls: [] },
    ]);
    const warmed = await getJson<PageWire>(`/api/sessions/${id}/messages`);
    expect(warmed.body.data.items.map((m) => m.content[0]?.['text'])).toEqual(['raced-a']);
    await seedMainAgentMessages(id, [
      { role: 'user', content: [{ type: 'text', text: 'raced-b' }], toolCalls: [] },
    ]);

    const storage = server!.core.accessor.get(IFileSystemStorageService);
    const originalReadStream = storage.readStream.bind(storage);
    let entered: (() => void) | undefined;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: (() => void) | undefined;
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    storage.readStream = ((scope: string, key: string, options?: unknown) => {
      const stream = originalReadStream(scope, key, options as never);
      if (key !== AGENT_WIRE_RECORD_KEY || !scope.split('/').includes(id)) return stream;
      entered?.();
      return (async function* (): AsyncIterableIterator<Uint8Array> {
        await releasePromise;
        yield* stream;
      })();
    }) as IFileSystemStorageService['readStream'];

    const racing = getJson<PageWire>(`/api/sessions/${id}/messages`);
    await enteredPromise;
    const archived = await postJson(`/api/sessions/${other}:archive`, {});
    expect(archived.code).toBe(0);
    release?.();
    const raced = await racing;
    expect(raced.body.code).toBe(0);
    expect(raced.body.data.items.map((m) => m.content[0]?.['text'])).toEqual(['raced-b', 'raced-a']);

    const appendLog = server!.core.accessor.get(IAppendLogStore);
    const originalRead = appendLog.read.bind(appendLog);
    let reads = 0;
    appendLog.read = ((...args: Parameters<IAppendLogStore['read']>) => {
      reads += 1;
      return originalRead(...args);
    }) as IAppendLogStore['read'];

    const after = await getJson<PageWire>(`/api/sessions/${id}/messages`);
    expect(after.body.code).toBe(0);
    expect(after.body.data.items.map((m) => m.content[0]?.['text'])).toEqual(['raced-b', 'raced-a']);
    expect(reads).toBe(1);
  });

  it('keeps hook-blocked user prompts out of model context and marks their projected UserBlock as undelivered while messageActions rejects edit and fork', async () => {
    const { id, main, submitted } = await createTerminalPrompt('delivered baseline prompt');
    const blocker = main.accessor.get(IAgentPromptService).hooks.onBeforeSubmitPrompt.register('block-second', async (ctx, next) => {
      ctx.block = true;
      ctx.appendMessage!({
        role: 'assistant',
        content: [{ type: 'text', text: '<hook_result hook_event="UserPromptSubmit">\nBlocked by UserPromptSubmit hook (policy)\n</hook_result>' }],
        toolCalls: [],
        origin: { kind: 'hook_result', event: 'UserPromptSubmit', blocked: true },
      });
      await next();
    });
    const client = createKlient({
      endpoint: base,
      token: server!.localOwnerToken,
      WebSocket: WebSocket as unknown as typeof globalThis.WebSocket,
    });
    const controller = new SessionController(createSessionTransport(client), client.session(id).view, id);
    try {
      await controller.open();
      const blockedSubmit = await postJson<PromptWire>(`/api/sessions/${id}/prompts`, {
        prompt_id: 'prompt-hook-blocked',
        content: [{ type: 'text', text: 'secret blocked prompt never sent to llm' }],
      });
      expect(blockedSubmit.code, JSON.stringify(blockedSubmit)).toBe(0);
      await waitForTerminal(main);

      const contextTexts = main.accessor
        .get(IAgentContextMemoryService)
        .get()
        .flatMap((entry) => entry.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])));
      expect(contextTexts).not.toContain('secret blocked prompt never sent to llm');

      const messagesPage = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`);
      expect(messagesPage.body.code).toBe(0);
      expect(messagesPage.body.data.items.some((entry) => entry.id === blockedSubmit.data.user_message_id)).toBe(false);
      expect(messagesPage.body.data.items.some((entry) => entry.id === submitted.data.user_message_id)).toBe(true);

      const editRes = await postJson(`/api/sessions/${id}/messages/${blockedSubmit.data.user_message_id}:edit`, {
        content: [{ type: 'text', text: 'cannot rewrite context-less blocked prompt' }],
        expected_cursor: await stableCursor(id),
      });
      expect(editRes.code).toBe(40936);

      const forkRes = await postJson(`/api/sessions/${id}:fork`, {
        through_message_id: blockedSubmit.data.user_message_id,
        expected_cursor: await stableCursor(id),
      });
      expect(forkRes.code).toBe(40936);

      await vi.waitFor(() => {
        controller.flushFrames();
        const userBlocks = controller.getState().blocks.filter((block) => block.kind === 'user');
        const deliveredBlock = userBlocks.find((block) => block.userMessageId === submitted.data.user_message_id);
        const blockedBlock = userBlocks.find((block) => block.userMessageId === blockedSubmit.data.user_message_id);
        expect(deliveredBlock).toMatchObject({
          text: 'delivered baseline prompt',
          turnId: expect.any(String),
        });
        expect(deliveredBlock?.promptOutcome).toBeUndefined();
        expect(blockedBlock).toMatchObject({
          text: 'secret blocked prompt never sent to llm',
          promptOutcome: {
            status: 'blocked',
            delivered: false,
            inHistory: false,
            error: 'Blocked by UserPromptSubmit hook (policy)',
          },
        });
        expect(blockedBlock?.turnId).toBeUndefined();
      });
    } finally {
      await blocker.dispose();
      controller.close();
      await client.close();
    }
  });

  it('edits and regenerates ephemeral sessions across subscribers while keeping GET /messages 40401 and skipping persistent caches', async () => {
    const created = await postJson<{ id: string }>('/api/sessions', {
      metadata: { cwd: home as string },
      ephemeral: true,
      agent_config: { permission_mode: 'manual' },
    });
    expect(created.code, JSON.stringify(created)).toBe(0);
    const id = created.data.id;

    const coldSwitches = await getJson<unknown[]>(`/api/sessions/${id}/agents/main/model-switches`);
    expect(coldSwitches.body.code, JSON.stringify(coldSwitches.body)).toBe(0);
    expect(coldSwitches.body.data).toEqual([]);

    const session = getLiveSessionById(server!.core.accessor, id)!;
    const main = await ensureMainAgent(session);
    await main.accessor.get(IAgentProfileService).bind({ profile: 'agent', model: 'stub', thinking: 'high' });

    const submitted = await postJson<PromptWire>(`/api/sessions/${id}/prompts`, {
      content: [{ type: 'text', text: 'ephemeral original' }],
    });
    expect(submitted.code, JSON.stringify(submitted)).toBe(0);
    await waitForTerminal(main);

    const listResp = await getJson<PageWire>(`/api/sessions/${id}/messages`);
    expect(listResp.body.code).toBe(40401);
    const getResp = await getJson<null>(`/api/sessions/${id}/messages/${submitted.data.user_message_id}`);
    expect(getResp.body.code).toBe(40401);

    const client1 = createKlient({
      endpoint: base,
      token: server!.localOwnerToken,
      WebSocket: WebSocket as unknown as typeof globalThis.WebSocket,
    });
    const client2 = createKlient({
      endpoint: base,
      token: server!.localOwnerToken,
      WebSocket: WebSocket as unknown as typeof globalThis.WebSocket,
    });
    const controller1 = new SessionController(createSessionTransport(client1), client1.session(id).view, id);
    const controller2 = new SessionController(createSessionTransport(client2), client2.session(id).view, id);
    try {
      await Promise.all([controller1.open(), controller2.open()]);
      const edited = await postJson<PromptWire>(
        `/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`,
        {
          operation_id: 'ephemeral-edit-1',
          content: [{ type: 'text', text: 'ephemeral rewritten' }],
          expected_cursor: await stableCursor(id),
        },
      );
      expect(edited.code, JSON.stringify(edited)).toBe(0);
      await waitForTerminal(main);

      await vi.waitFor(() => {
        controller1.flushFrames();
        controller2.flushFrames();
        expect(controller1.getState().blocks.find((block) => block.kind === 'user')).toMatchObject({ text: 'ephemeral rewritten' });
        expect(controller2.getState().blocks.find((block) => block.kind === 'user')).toMatchObject({ text: 'ephemeral rewritten' });
        expect(controller1.getState().blocks.some((block) => block.kind === 'assistant')).toBe(true);
        expect(controller2.getState().blocks.some((block) => block.kind === 'assistant')).toBe(true);
      }, { timeout: 5_000 });

      const assistantBlock = controller1.getState().blocks.findLast((block) => block.kind === 'assistant')!;
      const regenerated = await postJson<PromptWire>(
        `/api/sessions/${id}/messages/${assistantMessageIdFromBlock(assistantBlock)}:regenerate`,
        {
          operation_id: 'ephemeral-regen-1',
          expected_cursor: await stableCursor(id),
        },
      );
      expect(regenerated.code, JSON.stringify(regenerated)).toBe(0);
      await waitForTerminal(main);

      await vi.waitFor(() => {
        controller1.flushFrames();
        controller2.flushFrames();
        expect(controller1.getState().blocks.some((block) => block.kind === 'assistant')).toBe(true);
        expect(controller2.getState().blocks.some((block) => block.kind === 'assistant')).toBe(true);
      }, { timeout: 5_000 });

      const queryStore = server!.core.accessor.get(IQueryStore);
      const workspaceId = session.accessor.get(ISessionContext).workspaceId;
      expect(await queryStore.get('__message_history_spill__', id)).toBeUndefined();
      expect(await queryStore.get('__transcript_projection_checkpoint__', `${workspaceId}\0${id}\0main`)).toBeUndefined();
      expect(existsSync(join(home as string, 'server', 'history-navigation.sqlite'))).toBe(false);
    } finally {
      controller1.close();
      controller2.close();
      await Promise.all([client1.close(), client2.close()]);
    }
  });

  it('preserves audio content parts when editing and resending a user message', async () => {
    const id = await createSession();
    const session = getLiveSessionById(server!.core.accessor, id)!;
    const main = await ensureMainAgent(session);
    await main.accessor.get(IAgentProfileService).bind({ profile: 'agent', model: 'stub', thinking: 'high' });

    const audio = await uploadFixtureFile(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]), 'voice.ogg', 'audio/ogg');
    const submitted = await postJson<PromptWire>(`/api/sessions/${id}/prompts`, {
      content: [
        { type: 'text', text: 'first audio prompt' },
        { type: 'audio', source: { kind: 'file', file_id: audio.id }, name: 'voice.ogg', media_type: 'audio/ogg' },
      ],
    });
    expect(submitted.code, JSON.stringify(submitted)).toBe(0);
    await waitForTerminal(main);

    const edited = await postJson<PromptWire>(
      `/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`,
      {
        operation_id: 'audio-edit-1',
        content: [
          { type: 'text', text: 'edited audio prompt' },
          { type: 'audio', source: { kind: 'file', file_id: audio.id }, name: 'voice.ogg', media_type: 'audio/ogg' },
        ],
        expected_cursor: await stableCursor(id),
      },
    );
    expect(edited.code, JSON.stringify(edited)).toBe(0);
    await waitForTerminal(main);

    const updated = main.accessor.get(IAgentContextMemoryService).get().find((entry) => entry.id === submitted.data.user_message_id);
    expect(updated?.content).toContainEqual(expect.objectContaining({ type: 'text', text: 'edited audio prompt' }));
    expect(updated?.content).toContainEqual(expect.objectContaining({ type: 'audio_url' }));
  });

  it('rejects edit-resend before cutting history when an ACP external executor has an active remote sessionId', async () => {
    const { id, main, submitted } = await createTerminalPrompt('acp original prompt');
    const profileService = main.accessor.get(IAgentProfileService);
    const originalData = profileService.data();
    vi.spyOn(profileService, 'data').mockReturnValue({
      ...originalData,
      executorId: 'example-acp',
      execution: { ...originalData.execution, generation: originalData.execution?.generation ?? 1 } as never,
    });
    main.accessor.get(IAgentStateService).set(externalExecutorKey, {
      executionGeneration: originalData.execution?.generation ?? 1,
      executorId: 'example-acp',
      descriptorRevision: 'r1',
      sessionEpoch: 1,
      sessionRef: { executorId: 'example-acp', version: 1, ref: { sessionId: 'remote-acp-1' } },
    });

    const edited = await postJson<null>(
      `/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`,
      {
        operation_id: 'acp-rewind-reject',
        content: [{ type: 'text', text: 'should reject before undo' }],
        expected_cursor: await stableCursor(id),
      },
    );
    expect(edited.code).toBe(40911);
    expect(edited.details).toMatchObject({ reason: 'external_executor_rewind_unsupported' });
    expect(main.accessor.get(IAgentContextMemoryService).get()).toContainEqual(
      expect.objectContaining({ id: submitted.data.user_message_id, content: [{ type: 'text', text: 'acp original prompt' }] }),
    );
    const wire = await readMainWireRecords(main);
    expect(wire.some((record) => record.type === 'context.undo')).toBe(false);
  });

  it('H2: rejects edit and regenerate with unknown or invalid execution selection before writing context.undo or mutating history', async () => {
    const { id, main, submitted, requestCount } = await createTerminalPrompt('first turn original');
    const second = await postJson<PromptWire>(`/api/sessions/${id}/prompts`, {
      content: [{ type: 'text', text: 'second turn suffix' }],
    });
    expect(second.code, JSON.stringify(second)).toBe(0);
    await waitForTerminal(main);
    expect(requestCount()).toBe(2);

    const beforeMessages = await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`);
    expect(beforeMessages.body.code).toBe(0);
    const firstAssistant = beforeMessages.body.data.items.find((message) => message.role === 'assistant');
    expect(firstAssistant).toBeDefined();
    const beforeContext = structuredClone(main.accessor.get(IAgentContextMemoryService).get());
    const expectedCursor = await stableCursor(id);

    const edited = await postJson<null>(
      `/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`,
      {
        operation_id: 'h2-edit-unknown-executor',
        content: [{ type: 'text', text: 'should never replace first turn' }],
        expected_cursor: expectedCursor,
        execution: { executor: 'nonexistent-review-executor' },
      },
    );
    expect(edited.code, JSON.stringify(edited)).toBe(ErrorCode.VALIDATION_FAILED);
    expect(edited.msg).toContain('Unknown agent executor');
    expect(requestCount()).toBe(2);
    expect(main.accessor.get(IAgentContextMemoryService).get()).toEqual(beforeContext);
    expect((await readMainWireRecords(main)).some((record) => record.type === 'context.undo')).toBe(false);
    expect((await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`)).body.data.items).toEqual(
      beforeMessages.body.data.items,
    );

    const regenerated = await postJson<null>(
      `/api/sessions/${id}/messages/${firstAssistant!.id}:regenerate`,
      {
        operation_id: 'h2-regen-unknown-executor',
        expected_cursor: await stableCursor(id),
        execution: { executor: 'nonexistent-review-executor' },
      },
    );
    expect(regenerated.code, JSON.stringify(regenerated)).toBe(ErrorCode.VALIDATION_FAILED);
    expect(regenerated.msg).toContain('Unknown agent executor');
    expect(requestCount()).toBe(2);
    expect(main.accessor.get(IAgentContextMemoryService).get()).toEqual(beforeContext);
    expect((await readMainWireRecords(main)).some((record) => record.type === 'context.undo')).toBe(false);
    expect((await getJson<PageWire>(`/api/sessions/${id}/messages?page_size=100`)).body.data.items).toEqual(
      beforeMessages.body.data.items,
    );

    const invalidNativeAgent = await postJson<null>(
      `/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`,
      {
        operation_id: 'h2-edit-invalid-native-agent',
        content: [{ type: 'text', text: 'should never replace on invalid native agent' }],
        expected_cursor: await stableCursor(id),
        execution: { executor: 'native', overrides: { native_agent: 'unsupported-vendor-agent' } },
      },
    );
    expect(invalidNativeAgent.code, JSON.stringify(invalidNativeAgent)).toBe(ErrorCode.VALIDATION_FAILED);
    expect(requestCount()).toBe(2);
    expect(main.accessor.get(IAgentContextMemoryService).get()).toEqual(beforeContext);
    expect((await readMainWireRecords(main)).some((record) => record.type === 'context.undo')).toBe(false);
  });

  it('automatically cancels only target-agent pending interactions without requiring stop_active_work', async () => {
    const { id, main, submitted } = await createTerminalPrompt('first question');
    const session = getLiveSessionById(server!.core.accessor, id)!;
    const interactions = session.accessor.get(ISessionInteractionService);
    const resolved: Array<{ readonly id: string; readonly response: unknown }> = [];
    const resolveSub = interactions.onDidResolve((resolution) => {
      resolved.push(resolution);
    });
    const mainPending = interactions.enqueue({
      kind: 'question',
      origin: { agentId: 'main' },
      payload: { questions: [] },
    });
    const childPending = interactions.enqueue({
      kind: 'question',
      origin: { agentId: 'child-1' },
      payload: { questions: [] },
    });

    const edited = await postJson<PromptWire>(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, {
      content: [{ type: 'text', text: 'edited after cancelling only main interaction' }],
      expected_cursor: await cursor(id),
    });
    resolveSub.dispose();
    expect(edited.code, JSON.stringify(edited)).toBe(0);
    expect(resolved).toContainEqual({ id: mainPending.id, response: { cancelled: true, reason: 'turn_ended' } });
    expect(resolved.some((entry) => entry.id === childPending.id)).toBe(false);
    expect(interactions.listPending().map((item) => item.id)).toEqual([childPending.id]);
    interactions.respond(childPending.id, { cancelled: true, reason: 'turn_ended' });
    await waitForTerminal(main);
    expect(main.accessor.get(IAgentContextMemoryService).get().find((m) => m.id === submitted.data.user_message_id)?.content).toEqual([
      { type: 'text', text: 'edited after cancelling only main interaction' },
    ]);
  });

  it('cancels only active turn, runs replacement ahead of preserved queued prompts, and coalesces concurrent operation_id retries', async () => {
    const { id, main, submitted } = await createTerminalPrompt('initial prompt');
    const prompts = main.accessor.get(IAgentPromptService);

    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    modelRequestMode = 'pending';
    modelRequestStarted = markStarted;

    const activePrompt = await prompts.enqueue({
      id: 'busy-active-turn',
      message: { role: 'user', content: [{ type: 'text', text: 'active second turn' }], toolCalls: [], origin: { kind: 'user' } },
    });
    await started;
    const queuedPrompt = await prompts.enqueue({
      id: 'busy-queued-turn',
      message: { role: 'user', content: [{ type: 'text', text: 'queued third turn' }], toolCalls: [], origin: { kind: 'user' } },
    });
    expect(prompts.list().pending.map((item) => item.id)).toContain(queuedPrompt.id);

    const expectedCursor = await cursor(id);
    modelRequestMode = 'complete';
    modelRequestStarted = undefined;

    const payload = {
      operation_id: 'op-busy-concurrent-edit',
      content: [{ type: 'text', text: 'single replacement prompt' }],
      expected_cursor: expectedCursor,
    };
    const [first, second] = await Promise.all([
      postJson<PromptWire>(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, payload),
      postJson<PromptWire>(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, payload),
    ]);
    expect(first.code, JSON.stringify(first)).toBe(0);
    expect(second.code, JSON.stringify(second)).toBe(0);
    expect(second.data.prompt_id).toBe(first.data.prompt_id);

    await Promise.allSettled([activePrompt.completion, queuedPrompt.completion]);
    await waitForTerminal(main);
    expect(prompts.list().pending).toHaveLength(0);

    const replayed = await postJson<PromptWire>(
      `/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`,
      payload,
    );
    expect(replayed.code, JSON.stringify(replayed)).toBe(0);
    expect(replayed.data.prompt_id).toBe(first.data.prompt_id);

    const undoRecords = (await readMainWireRecords(main)).filter((record) => record.type === 'context.undo');
    expect(undoRecords).toHaveLength(1);
    const texts = main.accessor.get(IAgentContextMemoryService).get()
      .filter((message) => isUndoAnchor(message))
      .map((message) => message.content.filter((part) => part.type === 'text').map((part) => part.text).join(''));
    expect(texts).toEqual(['single replacement prompt', 'queued third turn']);
  });

  it('keeps running background tasks alive on regenerate and delivers their terminal receipt afterwards', async () => {
    const { id, main } = await createTerminalPrompt('run background job');
    const blocks = await readActionBlocks(id);
    const reply = blocks.findLast((block) => block.kind === 'assistant')!;
    const replyId = assistantMessageIdFromBlock(reply)!;
    const tasks = main.accessor.get(IAgentTaskService);
    let stopped = false;
    let finishTask!: () => void;
    const taskId = tasks.registerTask({
      idPrefix: 'bg',
      kind: 'process',
      description: 'background work surviving rewrite',
      start: (sink) => {
        finishTask = () => {
          void sink.settle({ status: 'completed' });
        };
        sink.signal.addEventListener('abort', () => {
          stopped = true;
          void sink.settle({ status: 'killed' });
        }, { once: true });
      },
      toInfo: (base) => ({ ...base, kind: 'process', command: 'synthetic', pid: 0, exitCode: base.status === 'completed' ? 0 : null }),
    });

    const prompts = main.accessor.get(IAgentPromptService);
    const loop = main.accessor.get(IAgentLoopService);
    const requestsBefore = modelRequestCount;
    const regenerated = await postJson<PromptWire>(`/api/sessions/${id}/messages/${replyId}:regenerate`, {
      expected_cursor: await cursor(id),
    });
    expect(regenerated.code, JSON.stringify(regenerated)).toBe(0);
    await vi.waitFor(() => {
      expect(prompts.lookup(regenerated.data.prompt_id)?.terminal?.result?.type).toBe('completed');
    }, { timeout: 5000 });
    await loop.settled();
    expect(stopped).toBe(false);
    expect(tasks.getTask(taskId)?.status).toBe('running');
    expect(modelRequestCount).toBe(requestsBefore + 1);

    finishTask();
    await vi.waitFor(() => {
      expect(tasks.getTask(taskId)?.status).toBe('completed');
    }, { timeout: 5000 });
    await waitForTerminal(main);
    expect(modelRequestCount).toBeGreaterThanOrEqual(requestsBefore + 2);
  });

  it('returns 40901 with cleanup true and leaves history untouched when cleanup times out', async () => {
    const { id, main, submitted } = await createTerminalPrompt('preserve this history');
    const prompts = main.accessor.get(IAgentPromptService);

    let releaseGate!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    modelRequestGate = new Promise<void>((resolve) => { releaseGate = resolve; });
    modelRequestStarted = markStarted;

    const stuck = await prompts.enqueue({
      id: 'stuck-active-turn',
      message: { role: 'user', content: [{ type: 'text', text: 'stuck turn' }], toolCalls: [], origin: { kind: 'user' } },
    });
    await started;

    const beforeContext = structuredClone(main.accessor.get(IAgentContextMemoryService).get());
    const previousTimeout = setStopActiveWorkTimeoutForTesting(120);
    try {
      const timedOut = await postJson(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, {
        content: [{ type: 'text', text: 'must not overwrite' }],
        expected_cursor: await cursor(id),
      });
      expect(timedOut.code).toBe(40901);
      expect(timedOut.details).toMatchObject({ reason: 'active_turn', cleanup: true });
      expect(main.accessor.get(IAgentContextMemoryService).get()).toEqual(beforeContext);
      expect((await readMainWireRecords(main)).some((record) => record.type === 'context.undo')).toBe(false);
    } finally {
      setStopActiveWorkTimeoutForTesting(previousTimeout);
      releaseGate();
      await Promise.allSettled([stuck.completion]);
      await waitForTerminal(main);
    }
  });

  it('keeps an active goal running without pausing or resuming it during message edit and undo', async () => {
    const { id, main, submitted } = await createTerminalPrompt('goal rewrite test');
    const goalService = main.accessor.get(IAgentGoalService);
    const prompts = main.accessor.get(IAgentPromptService);
    const loop = main.accessor.get(IAgentLoopService);
    const tasks = main.accessor.get(IAgentTaskService);
    let settleTask!: () => void;
    tasks.registerTask({
      idPrefix: 'bg',
      kind: 'process',
      description: 'hold goal active during rewrite test',
      start: (sink) => {
        settleTask = () => {
          void sink.settle({ status: 'completed' });
        };
      },
      toInfo: (base) => ({ ...base, kind: 'process', command: 'synthetic', pid: 0, exitCode: base.status === 'completed' ? 0 : null }),
    });
    await goalService.createGoal({ objective: 'Ship rewrite cleanly', followUpTiming: 'tasks_done' }, 'user');

    const pauseSpy = vi.spyOn(goalService, 'pauseGoal');
    const resumeSpy = vi.spyOn(goalService, 'resumeGoal');
    const edited = await postJson<PromptWire>(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, {
      content: [{ type: 'text', text: 'goal edit without pausing goal' }],
      expected_cursor: await cursor(id),
    });
    expect(edited.code, JSON.stringify(edited)).toBe(0);
    expect(edited.data.goal_paused).toBeUndefined();
    expect(pauseSpy).not.toHaveBeenCalled();
    expect(resumeSpy).not.toHaveBeenCalled();
    expect(goalService.getGoal().goal?.status).toBe('active');
    await vi.waitFor(() => {
      expect(prompts.lookup(edited.data.prompt_id)?.terminal?.result?.type).toBe('completed');
    }, { timeout: 5000 });
    await loop.settled();
    expect(goalService.getGoal().goal?.status).toBe('active');

    const undone = await postJson(`/api/sessions/${id}:undo`, { count: 1 });
    expect(undone.code, JSON.stringify(undone)).toBe(0);
    expect(pauseSpy).not.toHaveBeenCalled();
    expect(goalService.getGoal().goal?.status).toBe('active');
    pauseSpy.mockRestore();
    resumeSpy.mockRestore();

    await goalService.markComplete({ reason: 'done in test' }, 'user');
    settleTask();
    await waitForTerminal(main);
  });

  it('rejects a competing concurrent edit with cursor_mismatch without cancelling the winner', async () => {
    const { id, main, submitted } = await createTerminalPrompt('competing edit seed');
    const prompts = main.accessor.get(IAgentPromptService);

    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    modelRequestMode = 'pending';
    modelRequestStarted = markStarted;

    const active = await prompts.enqueue({
      id: 'competing-active-turn',
      message: { role: 'user', content: [{ type: 'text', text: 'in-flight turn before race' }], toolCalls: [], origin: { kind: 'user' } },
    });
    await started;

    const expectedCursor = await cursor(id);
    modelRequestMode = 'complete';
    modelRequestStarted = undefined;

    const [first, second] = await Promise.all([
      postJson<PromptWire>(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, {
        operation_id: 'op-competing-stop-a',
        content: [{ type: 'text', text: 'winner rewrite A' }],
        expected_cursor: expectedCursor,
      }),
      postJson<PromptWire>(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, {
        operation_id: 'op-competing-stop-b',
        content: [{ type: 'text', text: 'loser rewrite B' }],
        expected_cursor: expectedCursor,
      }),
    ]);

    const outcomes = [first, second];
    const winners = outcomes.filter((outcome) => outcome.code === 0);
    const losers = outcomes.filter((outcome) => outcome.code !== 0);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]!.code).toBe(40937);

    await Promise.allSettled([active.completion]);
    await waitForTerminal(main);

    const winnerPrompt = prompts.lookup(winners[0]!.data.prompt_id);
    expect(winnerPrompt?.terminal?.result?.type).toBe('completed');
    const expectedText = winners[0] === first ? 'winner rewrite A' : 'loser rewrite B';
    const undoRecords = (await readMainWireRecords(main)).filter((record) => record.type === 'context.undo');
    expect(undoRecords).toHaveLength(1);
    const texts = main.accessor.get(IAgentContextMemoryService).get()
      .filter((message) => isUndoAnchor(message))
      .map((message) => message.content.filter((part) => part.type === 'text').map((part) => part.text).join(''));
    expect(texts).toEqual([expectedText]);
  });

  it('does not admit the history lease early when wire.flush times out or rejects during cleanup', async () => {
    const { id, main, submitted } = await createTerminalPrompt('flush gate seed');
    const session = getLiveSessionById(server!.core.accessor, id)!;
    const interactions = session.accessor.get(ISessionInteractionService);
    const wire = main.accessor.get(IWireService);
    const historyMutation = session.accessor.get(ISessionHistoryMutationService);

    interactions.enqueue({ kind: 'question', payload: { questions: [] } });
    const expectedCursor1 = await cursor(id);
    const acquireSpy = vi.spyOn(historyMutation, 'acquire');
    let releaseSlowFlush!: () => void;
    const slowFlush = new Promise<void>((resolve) => { releaseSlowFlush = resolve; });
    const slowFlushSpy = vi.spyOn(wire, 'flush').mockReturnValueOnce(slowFlush);
    const previousTimeout = setStopActiveWorkTimeoutForTesting(90);
    try {
      const timedOut = await postJson(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, {
        content: [{ type: 'text', text: 'must not commit on slow flush' }],
        expected_cursor: expectedCursor1,
      });
      expect(timedOut.code).toBe(40901);
      expect(timedOut.details).toMatchObject({ cleanup: true });
      expect(acquireSpy).not.toHaveBeenCalled();
      expect((await readMainWireRecords(main)).some((record) => record.type === 'context.undo')).toBe(false);
    } finally {
      setStopActiveWorkTimeoutForTesting(previousTimeout);
      releaseSlowFlush();
      slowFlushSpy.mockRestore();
      acquireSpy.mockRestore();
    }

    interactions.enqueue({ kind: 'question', payload: { questions: [] } });
    const expectedCursor2 = await cursor(id);
    const acquireRejectSpy = vi.spyOn(historyMutation, 'acquire');
    const rejectFlushSpy = vi.spyOn(wire, 'flush').mockRejectedValueOnce(new Error('wire disk flush failed'));
    try {
      const failed = await postJson(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, {
        content: [{ type: 'text', text: 'must not commit on flush rejection' }],
        expected_cursor: expectedCursor2,
      });
      expect(failed.code).not.toBe(0);
      expect(acquireRejectSpy).not.toHaveBeenCalled();
      expect((await readMainWireRecords(main)).some((record) => record.type === 'context.undo')).toBe(false);
    } finally {
      rejectFlushSpy.mockRestore();
      acquireRejectSpy.mockRestore();
    }
  });

  it('preserves active goal, background task, sibling branch, and queued prompts across a busy main edit without stop_active_work', async () => {
    const { id, main, submitted } = await createTerminalPrompt('composite seed');
    const session = getLiveSessionById(server!.core.accessor, id)!;
    const goalService = main.accessor.get(IAgentGoalService);
    await goalService.createGoal({ objective: 'Composite active goal', followUpTiming: 'tasks_done' }, 'user');

    const createdBranch = await postJson<{ agent_id: string }>(`/api/sessions/${id}:branch`, { seed: 'verbatim' });
    expect(createdBranch.code, createdBranch.msg).toBe(0);
    const branchId = createdBranch.data.agent_id;
    const branchAgent = session.accessor.get(IAgentLifecycleService).get(branchId)!;

    const tasks = main.accessor.get(IAgentTaskService);
    let bgAborted = false;
    let settleBg!: () => void;
    const bgTaskId = tasks.registerTask({
      idPrefix: 'bg',
      kind: 'process',
      description: 'composite background task',
      start: (sink) => {
        settleBg = () => {
          void sink.settle({ status: 'completed' });
        };
        sink.signal.addEventListener('abort', () => {
          bgAborted = true;
          void sink.settle({ status: 'killed' });
        }, { once: true });
      },
      toInfo: (base) => ({ ...base, kind: 'process', command: 'synthetic', pid: 0, exitCode: base.status === 'completed' ? 0 : null }),
    });

    const prompts = main.accessor.get(IAgentPromptService);
    const mainLoop = main.accessor.get(IAgentLoopService);
    const branchLoop = branchAgent.accessor.get(IAgentLoopService);
    const branchPrompts = branchAgent.accessor.get(IAgentPromptService);
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    modelRequestMode = 'pending';
    modelRequestStarted = markStarted;

    const activeMain = await prompts.enqueue({
      id: 'composite-active-main',
      message: { role: 'user', content: [{ type: 'text', text: 'in-flight main turn' }], toolCalls: [], origin: { kind: 'user' } },
    });
    await started;

    const queuedMain = await prompts.enqueue({
      id: 'composite-queued-main',
      message: { role: 'user', content: [{ type: 'text', text: 'queued follow-up after edit' }], toolCalls: [], origin: { kind: 'user' } },
    });

    const expectedCursor = await cursor(id);
    modelRequestMode = 'complete';
    modelRequestStarted = undefined;

    const branchSend = postJson<PromptWire>(`/api/sessions/${id}/prompts`, {
      agent_id: branchId,
      delivery_mode: 'queue',
      content: [{ type: 'text', text: 'independent sibling branch work' }],
    });

    const edited = await postJson<PromptWire>(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, {
      content: [{ type: 'text', text: 'edited composite prompt' }],
      expected_cursor: expectedCursor,
    });
    expect(edited.code, JSON.stringify(edited)).toBe(0);
    expect(bgAborted).toBe(false);
    expect(tasks.getTask(bgTaskId)?.status).toBe('running');
    expect(goalService.getGoal().goal?.status).toBe('active');

    const branchResult = await branchSend;
    expect(branchResult.code, JSON.stringify(branchResult)).toBe(0);
    await Promise.allSettled([activeMain.completion, queuedMain.completion]);
    await vi.waitFor(() => {
      expect(prompts.lookup(edited.data.prompt_id)?.terminal?.result?.type).toBe('completed');
      expect(prompts.lookup('composite-queued-main')?.terminal?.result?.type).toBe('completed');
      expect(branchPrompts.lookup(branchResult.data.prompt_id)?.terminal?.result?.type).toBe('completed');
    }, { timeout: 10_000 });
    await mainLoop.settled();
    await branchLoop.settled();

    const mainAnchors = main.accessor.get(IAgentContextMemoryService).get()
      .filter((message) => isUndoAnchor(message))
      .map((message) => message.content.filter((part) => part.type === 'text').map((part) => part.text).join(''));
    expect(mainAnchors).toEqual(['edited composite prompt', 'queued follow-up after edit']);
    expect(branchAgent.accessor.get(IAgentContextMemoryService).get().some((m) =>
      m.content.some((part) => part.type === 'text' && part.text === 'independent sibling branch work'),
    )).toBe(true);
    expect(goalService.getGoal().goal?.status).toBe('active');

    await goalService.markComplete({ reason: 'composite test done' }, 'user');
    settleBg();
    await vi.waitFor(() => {
      expect(tasks.getTask(bgTaskId)?.status).toBe('completed');
    }, { timeout: 5000 });
    await waitForTerminal(main);
  });

  it('detaches a foreground AgentRun inside an active goal continuation turn on edit instead of killing it', async () => {
    const { id, main, submitted } = await createTerminalPrompt('goal continuation foreground subagent seed');
    const session = getLiveSessionById(server!.core.accessor, id)!;
    const child = await session.accessor.get(IAgentLifecycleService).create({
      binding: { profile: 'agent', model: 'stub', thinking: 'high' },
      delegator: { kind: 'agent', agentId: 'main' },
    });
    const client = createKlient({
      endpoint: base,
      token: server!.localOwnerToken,
      WebSocket: WebSocket as unknown as typeof globalThis.WebSocket,
    });
    await client.session(id).agent('main').setPermission('yolo');

    let finishChild!: (result: import('@kiki/agent-core-v2/agent/llmRequester/llmRequester').AgentLLMRequestFinish) => void;
    const childResult = new Promise<import('@kiki/agent-core-v2/agent/llmRequester/llmRequester').AgentLLMRequestFinish>((resolve) => {
      finishChild = resolve;
    });
    let markChildStarted!: () => void;
    const childStarted = new Promise<void>((resolve) => { markChildStarted = resolve; });
    const usage = { inputOther: 1, output: 1, inputCacheRead: 0, inputCacheCreation: 0 };
    const childStartSpy = vi.spyOn(child.accessor.get(IAgentLLMRequesterService), 'start').mockImplementation(() => {
      markChildStarted();
      return { trace: { traceId: 'fg-goal-child' }, result: childResult };
    });

    const mainRequester = main.accessor.get(IAgentLLMRequesterService);
    const originalMainStart = mainRequester.start.bind(mainRequester);
    let issuedContinuationTool = false;
    const mainStartSpy = vi.spyOn(mainRequester, 'start').mockImplementation((request) => {
      if (!issuedContinuationTool) {
        issuedContinuationTool = true;
        return {
          trace: { traceId: 'goal-cont-fg-agentrun' },
          result: Promise.resolve({
            message: {
              role: 'assistant',
              content: [],
              toolCalls: [{
                type: 'function',
                id: 'fg-agent-call',
                name: 'AgentRun',
                arguments: JSON.stringify({
                  resume: child.id,
                  prompt: 'Do long work in foreground',
                  description: 'Foreground goal child',
                  background: false,
                }),
              }],
            },
            usage,
            providerFinishReason: 'completed',
          }),
        };
      }
      return originalMainStart(request);
    });

    const goalService = main.accessor.get(IAgentGoalService);
    const tasks = main.accessor.get(IAgentTaskService);
    const prompts = main.accessor.get(IAgentPromptService);
    try {
      await goalService.createGoal({ objective: 'Keep foreground subagent alive during edit', followUpTiming: 'tasks_done' }, 'user');
      await goalService.pauseGoal({});
      await goalService.resumeGoal({ continueIfPaused: true });

      await childStarted;
      await vi.waitFor(() => {
        const running = tasks.list(true).find((task) => task.kind === 'agent' && task.agentId === child.id);
        expect(running).toBeDefined();
        expect(running?.status).toBe('running');
        expect(running?.detached).toBe(false);
      }, { timeout: 10_000 });

      const agentTaskId = tasks.list(true).find((task) => task.kind === 'agent' && task.agentId === child.id)!.taskId;
      const expectedCursor = await cursor(id);
      const edited = await postJson<PromptWire>(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, {
        content: [{ type: 'text', text: 'edited while goal continuation ran foreground AgentRun' }],
        expected_cursor: expectedCursor,
      });
      expect(edited.code, JSON.stringify(edited)).toBe(0);

      const afterEditTask = tasks.getTask(agentTaskId);
      expect(afterEditTask?.status).toBe('running');
      expect(afterEditTask?.detached).toBe(true);
      expect(goalService.getGoal().goal?.status).toBe('active');

      await vi.waitFor(() => {
        expect(prompts.lookup(edited.data.prompt_id)?.terminal?.result?.type).toBe('completed');
      }, { timeout: 10_000 });

      finishChild({
        message: { role: 'assistant', content: [{ type: 'text', text: 'child finished cleanly' }], toolCalls: [] },
        usage,
        providerFinishReason: 'completed',
      });
      await vi.waitFor(() => {
        expect(tasks.getTask(agentTaskId)?.status).toBe('completed');
      }, { timeout: 10_000 });
      await goalService.completeGoal({ reason: 'test done' }, 'user');
      await waitForTerminal(main);
    } finally {
      childStartSpy.mockRestore();
      mainStartSpy.mockRestore();
    }
  });

  it('lets a queued user prompt run before goal continuation after /undo', async () => {
    const { id, main } = await createTerminalPrompt('undo seed turn');
    const goalService = main.accessor.get(IAgentGoalService);
    const prompts = main.accessor.get(IAgentPromptService);
    const mainLoop = main.accessor.get(IAgentLoopService);
    await goalService.createGoal({ objective: 'Yield to queued user prompt after undo' }, 'user');

    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    modelRequestMode = 'pending';
    modelRequestStarted = markStarted;

    const active = await prompts.enqueue({
      id: 'undo-active-turn',
      message: { role: 'user', content: [{ type: 'text', text: 'active turn to undo' }], toolCalls: [], origin: { kind: 'user' } },
    });
    await started;

    const queuedUser = await prompts.enqueue({
      id: 'undo-queued-user',
      message: { role: 'user', content: [{ type: 'text', text: 'queued user prompt must run first' }], toolCalls: [], origin: { kind: 'user' } },
    });

    const firstTurnOrigins: { originKind?: string; text: string }[] = [];
    const mainRequester = main.accessor.get(IAgentLLMRequesterService);
    const originalMainStart = mainRequester.start.bind(mainRequester);
    const spy = vi.spyOn(mainRequester, 'start').mockImplementation((request) => {
      const messages = main.accessor.get(IAgentContextMemoryService).get();
      const lastUser = [...messages].toReversed().find((m) => m.role === 'user' && m.origin?.kind !== 'injection');
      const text = lastUser?.content.filter((p) => p.type === 'text').map((p) => p.text).join('') ?? '';
      firstTurnOrigins.push({ originKind: request?.source?.origin?.kind, text });
      return originalMainStart(request);
    });

    modelRequestMode = 'complete';
    modelRequestStarted = undefined;
    try {
      const undone = await postJson(`/api/sessions/${id}:undo`, { count: 1 });
      expect(undone.code, JSON.stringify(undone)).toBe(0);

      await Promise.allSettled([active.completion, queuedUser.completion]);
      await vi.waitFor(() => {
        expect(prompts.lookup('undo-queued-user')?.terminal?.result?.type).toBe('completed');
      }, { timeout: 10_000 });
      expect(firstTurnOrigins[0]).toEqual({
        originKind: 'user',
        text: 'queued user prompt must run first',
      });
      await goalService.completeGoal({ reason: 'done' }, 'user');
      await mainLoop.settled();
    } finally {
      spy.mockRestore();
      await goalService.cancelGoal({}).catch(() => {});
      await waitForTerminal(main);
    }
  });

  it('marks an active goal blocked when an edit replacement prompt is blocked by UserPromptSubmit hook', async () => {
    const { id, main, submitted } = await createTerminalPrompt('edit hook block seed');
    const goalService = main.accessor.get(IAgentGoalService);
    await goalService.createGoal({ objective: 'Do not stall active on hook-blocked edit' }, 'user');

    const blocker = main.accessor.get(IAgentPromptService).hooks.onBeforeSubmitPrompt.register('block-edit-replacement', async (ctx, next) => {
      ctx.block = true;
      ctx.appendMessage!({
        role: 'assistant',
        content: [{ type: 'text', text: '<hook_result hook_event="UserPromptSubmit">\nBlocked replacement\n</hook_result>' }],
        toolCalls: [],
        origin: { kind: 'hook_result', event: 'UserPromptSubmit', blocked: true },
      });
      await next();
    });
    try {
      const expectedCursor = await cursor(id);
      const edited = await postJson<PromptWire>(`/api/sessions/${id}/messages/${submitted.data.user_message_id}:edit`, {
        content: [{ type: 'text', text: 'replacement blocked by hook' }],
        expected_cursor: expectedCursor,
      });
      expect(edited.code, JSON.stringify(edited)).toBe(0);
      await vi.waitFor(() => {
        expect(goalService.getGoal().goal?.status).toBe('blocked');
      }, { timeout: 5_000 });
    } finally {
      await blocker.dispose();
      await goalService.cancelGoal({});
      await waitForTerminal(main);
    }
  });
});
