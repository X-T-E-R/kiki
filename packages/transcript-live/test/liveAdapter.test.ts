import { appendFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  IAgentActivityView,
  IAgentLifecycleService,
  IAgentLoopService,
  IAgentPromptService,
  IAgentTaskService,
  IEventBus,
  ISessionIndex,
  ISessionInteractionService,
  ISessionMetadata,
  ISessionLifecycleService,
  ISessionManager,
  IWorkspaceInstanceManager,
  LifecycleScope,
  SessionInteractionService,
  StateRegistry,
  type Event2,
  type ISessionScopeHandle,
  type ISessionStateService,
  type Scope,
} from '@kiki/agent-core-v2';
import {
  AgentTranscript,
  TranscriptFactReducer,
  TranscriptStore,
  TranscriptWireAdapter,
  type AgentTranscriptSnapshot,
  type AppendOp,
  type FrameUpsertOp,
  type InteractionUpsertOp,
  type TranscriptFrame,
  type TranscriptOperation,
  type TranscriptTask,
  type TranscriptTurn,
  type TranscriptWireRecord,
} from '@kiki/transcript';
import { describe, expect, it, vi } from 'vitest';

import {
  AgentTranscriptLiveAdapter,
  bindSessionTranscript,
  type LiveAdapterBusEvent,
} from '../src';
import { ExternalTurnRecorder } from '@kiki/agent-core-v2/agent/execution/externalTurnRecorder';
import { IAgentContextMemoryService } from '@kiki/agent-core-v2/agent/contextMemory/contextMemory';
import { IAgentUsageService } from '@kiki/agent-core-v2/agent/usage/usage';
import { IEventDispatcher } from '@kiki/agent-core-v2/state/eventDispatcher';
import { IWireService } from '@kiki/agent-core-v2/wire/wire';
import { ISessionMediaStore } from '@kiki/agent-core-v2/agent/media/sessionMediaStore';
import { ScopedMediaStore } from '@kiki/agent-core-v2/agent/media/sessionMediaStoreService';
import { JsonAtomicDocumentStore } from '@kiki/agent-core-v2/persistence/backends/node-fs/atomicDocumentStore';
import { FileStorageService } from '@kiki/agent-core-v2/persistence/backends/node-fs/fileStorageService';
import { createTestAgent, permissionModeServices } from '../../agent-core-v2/test/harness';
import { IModelCatalog } from '@kiki/agent-core-v2/kosong/model/catalog';
import { ModelRequesterImpl } from '@kiki/agent-core-v2/kosong/model/modelRequesterImpl';
import { IProtocolAdapterRegistry } from '@kiki/agent-core-v2/kosong/protocol/protocol';
import { APIStatusError } from '@kiki/agent-core-v2/kosong/contract/errors';
import type { ChatProvider } from '@kiki/agent-core-v2/kosong/contract/provider';
import type { Message } from '@kiki/agent-core-v2/kosong/contract/message';
import { emptyUsage } from '@kiki/agent-core-v2/kosong/contract/usage';
import { agentTranscriptToBlocks } from '@kiki/session-core/session';

function ev(payload: Record<string, unknown>): LiveAdapterBusEvent {
  return payload as unknown as LiveAdapterBusEvent;
}

class TestSessionStateService extends StateRegistry implements ISessionStateService {
  declare readonly _serviceBrand: undefined;
}

function turnOps(turnId: string, items: ReturnType<AgentTranscript['getItems']>): TranscriptTurn {
  const turn = items.find(
    (item): item is TranscriptTurn => item.kind === 'turn' && item.turnId === turnId,
  );
  if (turn === undefined) throw new Error(`turn ${turnId} not found`);
  return turn;
}

describe('AgentTranscriptLiveAdapter', () => {
  it('maps queued and replaced prompts onto prompt.upsert facts', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const queued = liveAdapter.map(
      ev({ type: 'prompt.queued', promptId: 'p1', content: [{ type: 'text', text: 'later' }], queueLength: 1 }),
    );
    expect(queued).toEqual([
      expect.objectContaining({
        op: 'prompt.upsert',
        prompt: expect.objectContaining({ promptId: 'p1', status: 'queued' }),
      }),
    ]);
    const replaced = liveAdapter.map(
      ev({
        type: 'prompt.replaced',
        promptId: 'p1',
        content: [{ type: 'text', text: 'now' }],
        replacedAt: '2026-01-01T00:00:01.000Z',
      }),
    );
    expect(replaced[0]).toMatchObject({
      op: 'prompt.upsert',
      prompt: { promptId: 'p1', status: 'queued' },
    });
  });

  it('maps recovery hold changes onto transcript meta', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    expect(
      liveAdapter.map(
        ev({
          type: 'prompt.queue_hold_changed',
          hold: { reason: 'recovery', count: 2 },
        }),
      ),
    ).toEqual([
      { op: 'meta.merge', meta: { promptQueueHold: { reason: 'recovery', count: 2 } } },
    ]);
    expect(liveAdapter.map(ev({ type: 'prompt.queue_hold_changed', hold: null }))).toEqual([
      { op: 'meta.merge', meta: { promptQueueHold: null } },
    ]);
  });

  it('projects originalFileId on prompt attachments and tool result notes in live and wire adapters', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const liveTurnOps = liveAdapter.map(
      ev({
        type: 'turn.started',
        turnId: 1,
        origin: { kind: 'user' },
        prompt: 'Check photo',
        promptAttachments: [
          { kind: 'image', fileId: 'f_comp', name: 'photo.png', originalFileId: 'f_orig' },
          { kind: 'image', fileId: 'f_same', name: 'small.png', originalFileId: 'f_same' },
        ],
      }),
    );
    expect(liveTurnOps).toContainEqual(
      expect.objectContaining({
        op: 'attachment.upsert',
        attachment: expect.objectContaining({
          attachmentId: 't1.att1',
          source: { kind: 'session_media', fileId: 'f_comp' },
          originalFileId: 'f_orig',
        }),
      }),
    );
    const sameAttachmentOp = liveTurnOps.find(
      (op) => op.op === 'attachment.upsert' && op.attachment.attachmentId === 't1.att2',
    );
    expect(sameAttachmentOp?.op === 'attachment.upsert' ? sameAttachmentOp.attachment.originalFileId : 'missing').toBeUndefined();

    liveAdapter.map(ev({ type: 'turn.step.started', turnId: 1, step: 1 }));
    liveAdapter.map(
      ev({
        type: 'tool.call.started',
        turnId: 1,
        toolCallId: 'tc-1',
        name: 'ReadMediaFile',
        args: { path: '/work/big.png' },
      }),
    );
    const toolResultOps = liveAdapter.map(
      ev({
        type: 'tool.result',
        turnId: 1,
        toolCallId: 'tc-1',
        output: [{ type: 'text', text: '<image path="/work/big.png">' }],
        note: '<system>The attached image was downsampled to 2000x1500 pixels.</system>',
      }),
    );
    expect(toolResultOps).toContainEqual(
      expect.objectContaining({
        op: 'frame.upsert',
        frame: expect.objectContaining({
          kind: 'tool',
          toolCallId: 'tc-1',
          note: '<system>The attached image was downsampled to 2000x1500 pixels.</system>',
        }),
      }),
    );

    const wireAdapter = new TranscriptWireAdapter('main');
    const wireFacts = wireAdapter.add({
      type: 'turn.prompt',
      turnId: 1,
      promptId: 'p-wire-1',
      origin: { kind: 'user' },
      input: [
        {
          type: 'image_url',
          imageUrl: {
            url: 'kimi-file://f_comp',
            id: 'f_comp',
            name: 'photo.png',
            originalFileId: 'f_orig',
          },
        },
      ],
    });
    const wireAttachmentOps = wireFacts.flatMap((fact) => fact.operations).filter((op) => op.op === 'attachment.upsert');
    expect(wireAttachmentOps).toContainEqual(
      expect.objectContaining({
        op: 'attachment.upsert',
        attachment: expect.objectContaining({
          source: { kind: 'session_media', fileId: 'f_comp' },
          originalFileId: 'f_orig',
        }),
      }),
    );
  });

  it('carries deferred-append timing and revision through the queue lifecycle', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(
      ev({
        type: 'prompt.queued',
        promptId: 'p1',
        content: [{ type: 'text', text: 'later' }],
        queueLength: 1,
        appendTiming: 'tasks_done',
        revision: 1,
      }),
    );
    expect(tx.getPrompt('p1')).toMatchObject({ status: 'queued', appendTiming: 'tasks_done', revision: 1 });

    feed(
      ev({
        type: 'prompt.timing_changed',
        promptId: 'p1',
        appendTiming: 'subagents_done',
        revision: 2,
        changedAt: '2026-01-01T00:00:01.000Z',
      }),
    );
    expect(tx.getPrompt('p1')).toMatchObject({
      status: 'queued',
      appendTiming: 'subagents_done',
      revision: 2,
      content: [{ type: 'text', text: 'later' }],
    });

    const replaced = tx.apply(
      liveAdapter.map(
        ev({
          type: 'prompt.replaced',
          promptId: 'p1',
          content: [{ type: 'text', text: 'now' }],
          replacedAt: '2026-01-01T00:00:02.000Z',
          appendTiming: 'subagents_done',
          revision: 3,
        }),
      ),
    );
    expect(replaced.accepted.length).toBe(1);
    expect(tx.getPrompt('p1')).toMatchObject({ appendTiming: 'subagents_done', revision: 3 });

    feed(ev({ type: 'prompt.started', promptId: 'p1' }));
    expect(tx.getPrompt('p1')).toMatchObject({ status: 'running', appendTiming: 'subagents_done', revision: 3 });
  });

  it('projects a full turn: headers, delta appends, flush, tool frames', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const ops: TranscriptOperation[] = [];
    const feed = (event: LiveAdapterBusEvent): void => {
      const mapped = liveAdapter.map(event);
      ops.push(...mapped);
      tx.apply(mapped);
    };

    feed(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
    feed(ev({ type: 'turn.step.started', turnId: 1, step: 1, stepId: 'u1' }));
    feed(ev({ type: 'assistant.delta', turnId: 1, delta: 'Hello' }));
    feed(ev({ type: 'assistant.delta', turnId: 1, delta: ' world' }));
    feed(
      ev({
        type: 'tool.call.started',
        time: 1_700_000_001_000,
        turnId: 1,
        toolCallId: 'call_1',
        name: 'Bash',
        args: '{"command":"ls"}',
        display: { kind: 'command', command: 'ls' },
      }),
    );
    feed(
      ev({
        type: 'tool.result',
        time: 1_700_000_003_000,
        turnId: 1,
        toolCallId: 'call_1',
        output: 'file.txt',
      }),
    );
    feed(ev({ type: 'turn.step.completed', turnId: 1, step: 1, stepId: 'u1' }));
    feed(ev({ type: 'turn.ended', turnId: 1, reason: 'completed' }));

    const appends = ops.filter((op): op is AppendOp => op.op === 'append');
    expect(appends.map((op) => [op.offset, op.text])).toEqual([
      [0, 'Hello'],
      [5, ' world'],
    ]);
    const upserts = ops.filter((op): op is FrameUpsertOp => op.op === 'frame.upsert');
    const flushUpsert = upserts.find(
      (op) => op.frame.kind === 'text' && op.frame.text === 'Hello world',
    );
    expect(flushUpsert).toBeDefined();

    const turn = turnOps('t1', tx.getItems());
    expect(turn.state).toBe('completed');
    expect(turn.origin).toEqual({ kind: 'user', payload: { kind: 'user' } });
    expect(turn.endedAt).toBeTypeOf('string');
    expect(turn.steps).toHaveLength(1);
    const step = turn.steps[0]!;
    expect(step.state).toBe('completed');
    const text = step.frames.find((frame) => frame.kind === 'text');
    expect(text).toMatchObject({ role: 'assistant', text: 'Hello world' });
    const tool = step.frames.find((frame) => frame.kind === 'tool');
    expect(tool).toMatchObject({
      frameId: 'u1.call_1',
      toolCallId: 'call_1',
      name: 'Bash',
      state: 'done',
      input: { command: 'ls' },
      output: 'file.txt',
      display: { kind: 'command', command: 'ls' },
      startedAt: '2023-11-14T22:13:21.000Z',
      endedAt: '2023-11-14T22:13:23.000Z',
    });
  });

  it('projects live assistant and tool media through attachment entities', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => {
      tx.apply(liveAdapter.map(event));
    };
    feed(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
    feed(ev({ type: 'turn.step.started', turnId: 1, step: 1, stepId: 'media-step' }));
    feed(ev({ type: 'assistant.delta', turnId: 1, stepId: 'media-step', partId: 'assistant-media', delta: '[External image]', part: {
      type: 'image_url', imageUrl: { id: 'f_live_image', url: 'kimi-file://f_live_image', name: 'answer.png', mimeType: 'image/png', size: 3,
        attachment: { fileId: 'f_live_image', mimeType: 'image/png', size: 3, name: 'answer.png' } },
    } }));
    feed(ev({ type: 'tool.call.started', turnId: 1, toolCallId: 'media-tool', name: 'inspect', args: '{}' }));
    feed(ev({ type: 'tool.result', turnId: 1, toolCallId: 'media-tool', output: [{ type: 'text', text: '[Embedded resource]', attachment: {
      fileId: 'f_live_resource', mimeType: 'application/octet-stream', size: 3, name: 'resource.bin',
    } }] }));
    const turn = turnOps('t1', tx.getItems());
    const step = turn.steps[0]!;
    expect(step.frames.find((frame) => frame.kind === 'text')).toMatchObject({ attachmentIds: ['assistant-media.att1'] });
    expect(step.frames.find((frame) => frame.kind === 'tool')).toMatchObject({ attachmentIds: ['media-step.media-tool.att1'] });
    expect(tx.getAttachment('assistant-media.att1')).toMatchObject({ mediaType: 'image/png', source: { kind: 'session_media', fileId: 'f_live_image' } });
    expect(tx.getAttachment('media-step.media-tool.att1')).toMatchObject({ mediaType: 'application/octet-stream', source: { kind: 'session_media', fileId: 'f_live_resource' } });
  });

  it('keeps provider image references distinct from managed files in live and cold, with idempotent media frames', () => {
    const live = new AgentTranscript('main');
    const adapter = new AgentTranscriptLiveAdapter('main');
    live.apply(adapter.map(ev({ type: 'turn.started', turnId: 0, origin: { kind: 'user' } })));
    live.apply(adapter.map(ev({ type: 'turn.step.started', turnId: 0, step: 1, stepId: 'image-step' })));
    const parts = [
      { type: 'image_url', imageUrl: { url: 'https://example.test/answer.png', id: 'provider-reference', name: 'answer.png', mimeType: 'image/png' } },
      { type: 'image_url', imageUrl: { url: 'kimi-file://stored-image', id: 'provider-reference', name: 'saved.png', mimeType: 'image/png' } },
      { type: 'image', source: { kind: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' }, name: 'inline.png' },
      { type: 'image_url', imageUrl: { id: 'provider-only' } },
    ];
    const cold = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(cold);
    const wire = new TranscriptWireAdapter('main');
    reducer.apply(wire.add({ type: 'turn.prompt', turnId: 0, origin: { kind: 'user' }, input: [{ type: 'text', text: 'Draw' }] }));
    reducer.apply(wire.add({ type: 'context.append_loop_event', event: { type: 'step.begin', turnId: '0', step: 1, uuid: 'image-step' } }));
    parts.forEach((part, index) => {
      const partId = `image-${index}`;
      const event = ev({ type: 'assistant.delta', turnId: 0, step: 1, stepId: 'image-step', partId, delta: '', part });
      live.apply(adapter.map(event));
      live.apply(adapter.map(event));
      reducer.apply(wire.add({ type: 'context.append_loop_event', event: { type: 'content.part', turnId: '0', step: 1, stepUuid: 'image-step', uuid: partId, part } }));
      const expectedSource = [
        { kind: 'url', url: 'https://example.test/answer.png' },
        { kind: 'session_media', fileId: 'stored-image' },
        { kind: 'url', url: 'data:image/png;base64,iVBORw0KGgo=' },
        undefined,
      ][index];
      const expectedName = ['answer.png', 'saved.png', 'inline.png', undefined][index];
      expect(live.getAttachment(`${partId}.att1`)?.source).toEqual(expectedSource);
      expect(live.getAttachment(`${partId}.att1`)?.name).toBe(expectedName);
      expect(cold.getAttachment(`${partId}.att1`)?.source).toEqual(live.getAttachment(`${partId}.att1`)?.source);
      expect(cold.getAttachment(`${partId}.att1`)?.name).toEqual(live.getAttachment(`${partId}.att1`)?.name);
    });
    expect(turnOps('t0', live.getItems()).steps[0]?.frames).toHaveLength(4);
    expect(turnOps('t0', cold.getItems()).steps[0]?.frames).toHaveLength(4);
  });

  it('joins recorder media through the real session store into matching live and cold attachments', async () => {
    const home = await mkdtemp(join(tmpdir(), 'acp-media-joined-'));
    try {
      const storage = new FileStorageService(home);
      const mediaStore = new ScopedMediaStore('sessions/s1/media', storage, new JsonAtomicDocumentStore(storage));
      const loopEvents: unknown[] = [];
      const observed: Event2[] = [];
      const dispatcher = {
        dispatch: async (event: Event2) => { observed.push(event); },
      } as unknown as IEventDispatcher;
      const context = {
        get: () => [],
        append: () => {},
        appendManaged: () => {},
        appendObservable: () => {},
        appendLoopEvent: (event: unknown) => loopEvents.push(event),
      } as unknown as IAgentContextMemoryService;
      const usage = {
        record: () => {}, status: () => ({}), onDidRecord: () => ({ dispose: () => {} }),
      } as unknown as IAgentUsageService;
      const wire = { flush: async () => {} } as unknown as IWireService;
      const services = new Map<unknown, unknown>([
        [IEventDispatcher, dispatcher],
        [IWireService, wire],
        [IAgentContextMemoryService, context],
        [IAgentUsageService, usage],
        [ISessionMediaStore, mediaStore],
      ]);
      const recorder = new ExternalTurnRecorder(
        { id: 'joined-agent', accessor: { get: (id) => services.get(id) as never } },
        0,
        'joined-session',
        { executorId: 'example-acp', protocol: 'acp-v1', model: 'model', resumeMode: 'new', profileDelivery: 'native' },
      );
      const imageBytes = Buffer.from([1, 2, 3]);
      const audioBytes = Buffer.from([7, 8]);
      const resourceBytes = Buffer.from([4, 5, 6]);
      await recorder.begin('joined', { kind: 'user' });
      await recorder.record({ type: 'message.delta', role: 'assistant', content: {
        type: 'image', mimeType: 'image/png', data: imageBytes.toString('base64'),
      } });
      await recorder.record({ type: 'message.delta', role: 'assistant', content: {
        type: 'audio', mimeType: 'audio/wav', data: audioBytes.toString('base64'),
      } });
      const resourceContent = [{ type: 'content', content: { type: 'resource', resource: {
        uri: 'urn:joined-resource', blob: resourceBytes.toString('base64'), mimeType: 'application/octet-stream',
      } } }];
      await recorder.record({ type: 'tool.call', toolCallId: 'joined-tool', title: 'inspect', content: resourceContent });
      await recorder.record({ type: 'tool.update', toolCallId: 'joined-tool', status: 'in_progress', content: resourceContent });
      await recorder.record({ type: 'tool.update', toolCallId: 'joined-tool', status: 'completed' });
      await recorder.complete('end_turn');

      const imagePart = loopEvents.find((event): event is { type: 'content.part'; part: { imageUrl: { id: string } } } =>
        typeof event === 'object' && event !== null && (event as { type?: unknown }).type === 'content.part' &&
        typeof (event as { part?: unknown }).part === 'object' && (event as { part: { type?: unknown } }).part.type === 'image_url');
      const audioPart = loopEvents.find((event): event is { type: 'content.part'; part: { audioUrl: { id: string } } } =>
        typeof event === 'object' && event !== null && (event as { type?: unknown }).type === 'content.part' &&
        typeof (event as { part?: unknown }).part === 'object' && (event as { part: { type?: unknown } }).part.type === 'audio_url');
      const toolWire = loopEvents.find((event): event is { type: 'tool.result'; toolCallId: string; result: { output: readonly [{ type: string; attachment: { fileId: string } }] } } =>
        typeof event === 'object' && event !== null && (event as { type?: unknown }).type === 'tool.result');
      const imageFileId = imagePart!.part.imageUrl.id;
      const audioFileId = audioPart!.part.audioUrl.id;
      const resourceFileId = toolWire!.result.output[0]!.attachment.fileId;
      expect(await mediaStore.read(imageFileId)).toMatchObject({ data: imageBytes });
      expect(await mediaStore.read(audioFileId)).toMatchObject({ data: audioBytes });
      expect(await mediaStore.read(resourceFileId)).toMatchObject({ data: resourceBytes });
      const readOpen = async (fileId: string): Promise<Buffer> => {
        const file = await mediaStore.open(fileId);
        expect(file).toBeDefined();
        const chunks: Buffer[] = [];
        for await (const chunk of file!.stream()) chunks.push(Buffer.from(chunk));
        return Buffer.concat(chunks);
      };
      expect(await readOpen(imageFileId)).toEqual(imageBytes);
      expect(await readOpen(audioFileId)).toEqual(audioBytes);
      expect(await readOpen(resourceFileId)).toEqual(resourceBytes);

      const prompt = observed.find((event) => event.type === 'turn.prompt');
      const ended = observed.find((event) => event.type === 'turn.ended');
      const coldRecords: TranscriptWireRecord[] = [
        (prompt as Event2).serialize(),
        ...loopEvents.map((event) => ({ type: 'context.append_loop_event', event })),
        (ended as Event2).serialize(),
      ];
      const cold = new AgentTranscript('joined-agent');
      const coldReducer = new TranscriptFactReducer(cold);
      const coldAdapter = new TranscriptWireAdapter('joined-agent');
      for (const record of coldRecords) coldReducer.apply(coldAdapter.add(record));

      const live = new AgentTranscript('joined-agent');
      const liveAdapter = new AgentTranscriptLiveAdapter('joined-agent');
      for (const event of observed) {
        if (event.type === 'turn.started' || event.type === 'turn.step.started' || event.type === 'assistant.delta' ||
            event.type === 'tool.call.started' || event.type === 'tool.result' || event.type === 'turn.step.completed' || event.type === 'turn.ended') {
          live.apply(liveAdapter.map(event as unknown as LiveAdapterBusEvent));
        }
      }
      const coldTurn = turnOps('t0', cold.getItems());
      const liveTurn = turnOps('t0', live.getItems());
      const attachmentIdsOf = (frame: TranscriptFrame): readonly string[] =>
        frame.kind === 'text' || frame.kind === 'tool' ? frame.attachmentIds ?? [] : [];
      const coldAttachments = coldTurn.steps.flatMap((step) => step.frames.flatMap(attachmentIdsOf));
      const liveAttachments = liveTurn.steps.flatMap((step) => step.frames.flatMap(attachmentIdsOf));
      expect(coldAttachments).toHaveLength(3);
      expect(liveAttachments).toEqual(coldAttachments);
      expect(cold.getAttachment(coldAttachments[0]!)?.source).toEqual(live.getAttachment(liveAttachments[0]!)?.source);
      expect(cold.getAttachment(coldAttachments[1]!)?.source).toEqual(live.getAttachment(liveAttachments[1]!)?.source);
      expect(cold.getAttachment(coldAttachments[2]!)?.source).toEqual(live.getAttachment(liveAttachments[2]!)?.source);
      expect(JSON.stringify(coldRecords)).not.toContain(imageBytes.toString('base64'));
      expect(JSON.stringify(coldRecords)).not.toContain(audioBytes.toString('base64'));
      expect(JSON.stringify(coldRecords)).not.toContain(resourceBytes.toString('base64'));
      expect(observed.some((event) => event.type === 'assistant.delta' && 'part' in event)).toBe(true);
      expect(observed.some((event) => event.type === 'tool.result' && Array.isArray((event as Event2 & { output?: unknown }).output))).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('projects the live prompt from turn.started and keeps it through turn.ended', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => {
      tx.apply(liveAdapter.map(event));
    };

    feed(ev({ type: 'turn.started', turnId: 0, origin: { kind: 'user' }, prompt: 'fix the bug' }));
    feed(ev({ type: 'assistant.delta', turnId: 0, delta: 'on it' }));
    feed(ev({ type: 'turn.ended', turnId: 0, reason: 'completed' }));

    const turn = turnOps('t0', tx.getItems());
    expect(turn.prompt).toBe('fix the bug');
    expect(turn.state).toBe('completed');
  });

  it('projects a parent-agent message on a subagent turn', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('agent-1');
    const tx = new AgentTranscript('agent-1');

    tx.apply(
      liveAdapter.map(
        ev({
          type: 'turn.started',
          turnId: 0,
          origin: { kind: 'system_trigger', name: 'subagent' },
          prompt: 'inspect the renderer',
        }),
      ),
    );

    expect(turnOps('t0', tx.getItems())).toMatchObject({
      prompt: 'inspect the renderer',
      origin: {
        kind: 'other',
        payload: { kind: 'system_trigger', name: 'subagent' },
      },
    });
  });

  it('projects turn.started promptAttachments into attachment entities and turn.attachmentIds', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const ops: TranscriptOperation[] = [];
    const feed = (event: LiveAdapterBusEvent): void => {
      const mapped = liveAdapter.map(event);
      ops.push(...mapped);
      tx.apply(mapped);
    };

    feed(
      ev({
        type: 'turn.started',
        turnId: 0,
        origin: { kind: 'user' },
        prompt: 'what is this?',
        promptAttachments: [{ kind: 'image', fileId: 'file_1', name: 'photo.png' }],
      }),
    );
    feed(ev({ type: 'turn.ended', turnId: 0, reason: 'completed' }));

    expect(ops.filter((op) => op.op === 'attachment.upsert')).toEqual([
      {
        op: 'attachment.upsert',
        attachment: {
          attachmentId: 't0.att1',
          mediaType: 'image/*',
          name: 'photo.png',
          source: { kind: 'session_media', fileId: 'file_1' },
          owner: { kind: 'turn', turnId: 't0' },
        },
      },
    ]);

    const turn = turnOps('t0', tx.getItems());
    expect(turn.prompt).toBe('what is this?');
    expect(turn.attachmentIds).toEqual(['t0.att1']);
    expect(tx.getAttachment('t0.att1')).toEqual({
      attachmentId: 't0.att1',
      mediaType: 'image/*',
      name: 'photo.png',
      source: { kind: 'session_media', fileId: 'file_1' },
      owner: { kind: 'turn', turnId: 't0' },
    });
  });

  it('places late-attach deltas into the engine-reported active step', () => {
    const tx = new AgentTranscript('main');
    const liveAdapter = new AgentTranscriptLiveAdapter('main', {
      stepOrdinal: (turnId) => (turnId === 't0' ? 2 : undefined),
    });

    const ops = liveAdapter.map(ev({ type: 'assistant.delta', turnId: 0, delta: 'late' }));
    tx.apply(ops);

    const turn = turnOps('t0', tx.getItems());
    expect(turn.steps.map((s) => s.stepId)).toEqual(['t0.2']);
    expect(turn.steps[0]?.frames[0]).toMatchObject({ kind: 'text', text: 'late' });
  });

  it('adopts a backfilled stream frame on mid-turn attach instead of clobbering it', () => {
    const tx = new AgentTranscript('main');
    tx.apply([
      {
        op: 'turn.upsert',
        turn: { kind: 'turn', turnId: 't0', ordinal: 0, state: 'running', origin: { kind: 'user' } },
      },
      {
        op: 'step.upsert',
        turnId: 't0',
        step: { kind: 'step', stepId: 't0.1', turnId: 't0', ordinal: 1, state: 'running' },
      },
      {
        op: 'frame.upsert',
        turnId: 't0',
        stepId: 't0.1',
        frame: { kind: 'text', frameId: 't0.1.f1', role: 'assistant', text: 'Hello ' },
      },
    ]);
    const liveAdapter = new AgentTranscriptLiveAdapter('main', {
      stepFrames: (turnId, stepId) =>
        tx.getTurn(turnId)?.steps.find((s) => s.stepId === stepId)?.frames,
    });

    const ops = liveAdapter.map(ev({ type: 'assistant.delta', turnId: 0, delta: 'world' }));
    tx.apply(ops);
    expect(ops.some((op) => op.op === 'frame.upsert')).toBe(false);
    const append = ops.find((op): op is AppendOp => op.op === 'append');
    expect(append && [append.offset, append.text]).toEqual([6, 'world']);
    const turn = turnOps('t0', tx.getItems());
    const text = turn.steps[0]?.frames.find((frame) => frame.kind === 'text');
    expect(text).toMatchObject({ text: 'Hello world' });

    const next = liveAdapter.map(ev({ type: 'thinking.delta', turnId: 0, delta: 'hmm' }));
    const created = next.find((op): op is FrameUpsertOp => op.op === 'frame.upsert');
    expect(created?.frame.frameId).toBe('t0.1.f2');
  });

  it('preserves response instance boundaries across thinking fragments and flushes within one step', () => {
    const adapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    for (const [partId, responseInstanceId, delta] of [
      ['item-one', 'attempt-one', 'First'], ['summary-one', 'attempt-one', 'Summary'], ['item-two', 'attempt-two', 'Separate'],
    ]) tx.apply(adapter.map(ev({ type: 'thinking.delta', turnId: 0, step: 1, stepId: 'step-fixture', partId, responseInstanceId, delta })));
    tx.apply(adapter.map(ev({ type: 'assistant.delta', turnId: 0, step: 1, stepId: 'step-fixture', partId: 'body', delta: 'Final' })));
    const frames = turnOps('t0', tx.getItems()).steps[0]!.frames.filter((frame) => frame.kind === 'thinking');
    expect(frames.map((frame) => [frame.frameId, frame.responseInstanceId, frame.text])).toEqual([
      ['item-one', 'attempt-one', 'First'], ['summary-one', 'attempt-one', 'Summary'], ['item-two', 'attempt-two', 'Separate'],
    ]);
  });

  it('replays a pre-output 401 after auth refresh through the loop, live projection and durable cold replay', async () => {
    const ctx = createTestAgent(permissionModeServices('manual'));
    const tx = new AgentTranscript('main');
    const adapter = new AgentTranscriptLiveAdapter('main', { stepFrames: (turnId, stepId) => tx.getTurn(turnId)?.steps.find((step) => step.stepId === stepId)?.frames });
    const wire = new TranscriptWireAdapter('main');
    const reducer = new TranscriptFactReducer(tx);
    const histories: Message[][] = [];
    let calls = 0;
    const provider: ChatProvider = {
      name: 'fixture-provider', modelName: 'fixture-model', thinkingEffort: null,
      async generate(_system, _tools, history) {
        const attempt = calls++;
        histories.push(structuredClone(history));
        return {
          id: `response-fixture-${attempt}`, usage: emptyUsage(), finishReason: 'completed', rawFinishReason: 'stop', traceId: null,
          async *[Symbol.asyncIterator]() {
            if (attempt === 0) throw new APIStatusError(401, 'fixture unauthorized');
            yield { type: 'think' as const, think: 'Successful reasoning', encrypted: 'fixture-reasoning-opaque' };
            yield { type: 'think' as const, think: 'Successful summary', encrypted: 'fixture-summary-opaque' };
            yield { type: 'text' as const, text: 'Final body' };
          },
        };
      },
    };
    const registry = ctx.get(IProtocolAdapterRegistry);
    const catalog = ctx.get(IModelCatalog);
    const providerSpy = vi.spyOn(registry, 'createChatProvider').mockReturnValue(provider);
    const requesterSpy = vi.spyOn(catalog, 'getRequester').mockImplementation((id, settings) => new ModelRequesterImpl({ ...catalog.get(id, settings), authProvider: { canRefresh: true, getAuth: () => Promise.resolve({ apiKey: 'fixture-token' }) } }, registry));
    const subscription = ctx.get(IEventBus).subscribe((event) => {
      const record = event.serialize();
      reducer.apply(wire.add(record));
      tx.apply(adapter.map(event as unknown as LiveAdapterBusEvent));
    });
    try {
      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'Fixture request' }] });
      await ctx.untilTurnEnd();
      await ctx.get(IAgentLoopService).settled();
      expect(calls).toBe(2);
      expect(histories[1]).toEqual(histories[0]);
      const records = await ctx.persistedWireRecords();
      const cold = new AgentTranscript('main');
      const coldWire = new TranscriptWireAdapter('main');
      const coldReducer = new TranscriptFactReducer(cold);
      for (const record of records) coldReducer.apply(coldWire.add(record));
      coldReducer.apply(coldWire.finish());
      const thoughts = (snapshot: AgentTranscriptSnapshot) => agentTranscriptToBlocks({ ...snapshot, agent_id: 'main' }).filter((block) => block.kind === 'thinking');
      expect(thoughts(tx.snapshot())).toEqual([expect.objectContaining({ text: 'Successful reasoning\n\nSuccessful summary', streaming: false, fragments: [expect.objectContaining({ text: 'Successful reasoning' }), expect.objectContaining({ text: 'Successful summary' })] })]);
      expect(thoughts(cold.snapshot()).map((block) => [block.id, block.text])).toEqual(thoughts(tx.snapshot()).map((block) => [block.id, block.text]));
      expect(JSON.stringify(tx.snapshot())).not.toContain('fixture unauthorized');
      expect(JSON.stringify(cold.snapshot())).not.toContain('fixture unauthorized');
      const assistant = ctx.contextData().history.find((message) => message.role === 'assistant');
      expect(assistant?.content).toEqual([
        { type: 'think', think: 'Successful reasoning', encrypted: 'fixture-reasoning-opaque', reasoningOrigin: expect.any(String) },
        { type: 'think', think: 'Successful summary', encrypted: 'fixture-summary-opaque', reasoningOrigin: expect.any(String) },
        { type: 'text', text: 'Final body' },
      ]);
    } finally {
      await subscription.dispose();
      requesterSpy.mockRestore();
      providerSpy.mockRestore();
      await ctx.dispose();
    }
  });

  it('adopts a backfilled tool frame when the result arrives after a mid-bind attach', () => {
    const tx = new AgentTranscript('main');
    tx.apply([
      {
        op: 'turn.upsert',
        turn: { kind: 'turn', turnId: 't0', ordinal: 0, state: 'running', origin: { kind: 'user' } },
      },
      {
        op: 'step.upsert',
        turnId: 't0',
        step: { kind: 'step', stepId: 't0.1', turnId: 't0', ordinal: 1, state: 'running' },
      },
      {
        op: 'frame.upsert',
        turnId: 't0',
        stepId: 't0.1',
        frame: {
          kind: 'tool',
          frameId: 't0.1.call_1',
          toolCallId: 'call_1',
          name: 'Bash',
          state: 'running',
          input: { command: 'ls' },
        },
      },
    ]);
    const liveAdapter = new AgentTranscriptLiveAdapter('main', {
      toolFrame: (toolCallId) => {
        for (const item of tx.getItems()) {
          if (item.kind !== 'turn') continue;
          for (const step of item.steps) {
            for (const frame of step.frames) {
              if (frame.kind === 'tool' && frame.toolCallId === toolCallId) {
                return { turnId: item.turnId, stepId: step.stepId, frame };
              }
            }
          }
        }
        return undefined;
      },
    });

    const ops = liveAdapter.map(ev({ type: 'tool.result', toolCallId: 'call_1', output: 'file.txt' }));
    expect(ops).toHaveLength(1);
    tx.apply(ops);
    const turn = turnOps('t0', tx.getItems());
    const tool = turn.steps[0]?.frames.find((frame) => frame.kind === 'tool');
    expect(tool).toMatchObject({ toolCallId: 'call_1', state: 'done', output: 'file.txt' });
  });

  it('adopts a seeded parent tool frame when subagent.spawned links the child', () => {
    const tx = new AgentTranscript('main');
    tx.apply([
      {
        op: 'turn.upsert',
        turn: { kind: 'turn', turnId: 't0', ordinal: 0, state: 'running', origin: { kind: 'user' } },
      },
      {
        op: 'step.upsert',
        turnId: 't0',
        step: { kind: 'step', stepId: 't0.1', turnId: 't0', ordinal: 1, state: 'running' },
      },
      {
        op: 'frame.upsert',
        turnId: 't0',
        stepId: 't0.1',
        frame: {
          kind: 'tool',
          frameId: 't0.1.call_agent',
          toolCallId: 'call_agent',
          name: 'Agent',
          state: 'running',
          input: { prompt: 'scan' },
        },
      },
    ]);
    const liveAdapter = new AgentTranscriptLiveAdapter('main', {
      toolFrame: (toolCallId) => {
        for (const item of tx.getItems()) {
          if (item.kind !== 'turn') continue;
          for (const step of item.steps) {
            for (const frame of step.frames) {
              if (frame.kind === 'tool' && frame.toolCallId === toolCallId) {
                return { turnId: item.turnId, stepId: step.stepId, frame };
              }
            }
          }
        }
        return undefined;
      },
    });

    const ops = liveAdapter.map(
      ev({
        type: 'subagent.spawned',
        time: 1_700_000_000_000,
        subagentId: 'agent-1',
        subagentName: 'explore',
        name: 'smoke_explore',
        parentToolCallId: 'call_agent',
        runInBackground: false,
      }),
    );
    tx.apply(ops);
    const turn = turnOps('t0', tx.getItems());
    const tool = turn.steps[0]?.frames.find((frame) => frame.kind === 'tool');
    expect(tool?.kind === 'tool' && tool.agentRefs).toEqual([{ agentId: 'agent-1', role: 'child' }]);
    expect(tx.getTask('agent-1')).toMatchObject({
      name: 'smoke_explore',
      subagentName: 'explore',
    });
  });

  it('keeps anonymous subagent profile names display-only', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');

    tx.apply(
      liveAdapter.map(
        ev({
          type: 'subagent.spawned',
          time: 1_700_000_000_000,
          subagentId: 'agent-named',
          subagentName: 'coder',
          name: 'coder',
          parentToolCallId: 'call-named',
          runInBackground: false,
          taskId: 'task-named',
        }),
      ),
    );
    tx.apply(
      liveAdapter.map(
        ev({
          type: 'subagent.spawned',
          time: 1_700_000_001_000,
          subagentId: 'agent-anonymous',
          subagentName: 'coder',
          parentToolCallId: 'call-anonymous',
          runInBackground: false,
          taskId: 'task-anonymous',
        }),
      ),
    );

    expect(tx.getTask('task-named')).toMatchObject({
      name: 'coder',
      subagentName: 'coder',
      agentId: 'agent-named',
    });
    expect(tx.getTask('task-anonymous')).toMatchObject({
      name: undefined,
      subagentName: 'coder',
      agentId: 'agent-anonymous',
    });
  });

  it('gives live markers their own namespace so they never collide with backfilled markers', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    tx.apply([{ op: 'marker.upsert', item: { kind: 'marker', markerId: 'm1', marker: 'skill' } }]);

    const ops = liveAdapter.map(ev({ type: 'compaction.started', trigger: 'auto' }));
    tx.apply(ops);

    const markers = tx
      .getItems()
      .filter((item): item is Extract<typeof item, { kind: 'marker' }> => item.kind === 'marker');
    expect(markers.map((m) => [m.markerId, m.marker])).toEqual([
      ['m1', 'skill'],
      ['live-m1', 'compaction'],
    ]);
  });

  it('flushes open frames on turn.ended even without step completion', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
    feed(ev({ type: 'turn.step.started', turnId: 1, step: 1 }));
    feed(ev({ type: 'thinking.delta', turnId: 1, delta: 'hmm' }));
    feed(ev({ type: 'assistant.delta', turnId: 1, delta: 'partial' }));
    feed(ev({ type: 'turn.ended', turnId: 1, reason: 'cancelled' }));

    const turn = turnOps('t1', tx.getItems());
    expect(turn.state).toBe('cancelled');
    const step = turn.steps[0]!;
    expect(step.state).toBe('interrupted');
    expect(step.frames).toContainEqual(
      expect.objectContaining({ kind: 'thinking', text: 'hmm' }),
    );
    expect(step.frames).toContainEqual(
      expect.objectContaining({ kind: 'text', text: 'partial' }),
    );
  });

  it('closes every running tool frame in the turn when turn.ended arrives', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
    feed(ev({ type: 'turn.step.started', turnId: 1, step: 1 }));
    feed(ev({ type: 'tool.call.started', turnId: 1, toolCallId: 'c1', name: 'Read', args: {} }));
    feed(ev({ type: 'turn.step.completed', turnId: 1, step: 1 }));
    feed(ev({ type: 'turn.step.started', turnId: 1, step: 2 }));
    feed(ev({ type: 'tool.call.started', turnId: 1, toolCallId: 'c2', name: 'Bash', args: {} }));
    feed(ev({ type: 'turn.ended', time: 1_700_000_005_000, turnId: 1, reason: 'cancelled' }));

    const tools = turnOps('t1', tx.getItems()).steps.flatMap((step) =>
      step.frames.filter((frame) => frame.kind === 'tool'),
    );
    expect(tools).toHaveLength(2);
    expect(tools).toEqual([
      expect.objectContaining({
        toolCallId: 'c1',
        state: 'interrupted',
        endedAt: '2023-11-14T22:13:25.000Z',
      }),
      expect.objectContaining({
        toolCallId: 'c2',
        state: 'interrupted',
        endedAt: '2023-11-14T22:13:25.000Z',
      }),
    ]);
  });

  it('marks a user-cancelled turn with an interruption marker, but not programmatic aborts', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(ev({ type: 'turn.started', turnId: 0, origin: { kind: 'user' }, prompt: 'hi' }));
    feed(
      ev({ type: 'turn.ended', turnId: 0, reason: 'cancelled', interruptReason: 'user_cancelled' }),
    );
    feed(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' }, prompt: 'again' }));
    feed(ev({ type: 'turn.ended', turnId: 1, reason: 'cancelled', interruptReason: 'aborted' }));
    feed(ev({ type: 'turn.started', turnId: 2, origin: { kind: 'user' }, prompt: 'legacy' }));
    feed(ev({ type: 'turn.ended', turnId: 2, reason: 'cancelled' }));

    const markers = tx
      .getItems()
      .filter((item): item is Extract<typeof item, { kind: 'marker' }> => item.kind === 'marker');
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({
      marker: 'interruption',
      payload: { turnId: 0, reason: 'user_cancelled' },
    });
  });

  it('carries usage / finishReason / the full timing breakdown on turn.step.completed', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
    feed(ev({ type: 'turn.step.started', turnId: 1, step: 1 }));
    feed(
      ev({
        type: 'turn.step.completed',
        turnId: 1,
        step: 1,
        usage: { inputOther: 100, output: 20, inputCacheRead: 30, inputCacheCreation: 40 },
        rawFinishReason: 'tool_calls',
        llmFirstTokenLatencyMs: 120,
        llmStreamDurationMs: 900,
        llmRequestBuildMs: 10,
        llmServerFirstTokenMs: 110,
        llmServerDecodeMs: 800,
        llmClientConsumeMs: 100,
      }),
    );

    const step = turnOps('t1', tx.getItems()).steps[0]!;
    expect(step.state).toBe('completed');
    expect(step.usage).toEqual({
      inputOther: 100,
      output: 20,
      inputCacheRead: 30,
      inputCacheCreation: 40,
    });
    expect(step.finishReason).toBe('tool_calls');
    expect(step.timing).toEqual({
      llmFirstTokenLatencyMs: 120,
      llmStreamDurationMs: 900,
      llmRequestBuildMs: 10,
      llmServerFirstTokenMs: 110,
      llmServerDecodeMs: 800,
      llmClientConsumeMs: 100,
    });

    feed(ev({ type: 'turn.step.started', turnId: 1, step: 2 }));
    feed(
      ev({
        type: 'turn.step.completed',
        turnId: 1,
        step: 2,
        finishReason: 'stop',
        rawFinishReason: 'raw_stop',
        providerFinishReason: 'provider_stop',
      }),
    );
    expect(turnOps('t1', tx.getItems()).steps[1]!.finishReason).toBe('stop');
    feed(ev({ type: 'turn.step.started', turnId: 1, step: 3 }));
    feed(
      ev({ type: 'turn.step.completed', turnId: 1, step: 3, providerFinishReason: 'length' }),
    );
    expect(turnOps('t1', tx.getItems()).steps[2]!.finishReason).toBe('length');
  });

  it('carries endReason / endMessage on turn.step.interrupted', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
    feed(ev({ type: 'turn.step.started', turnId: 1, step: 1 }));
    feed(
      ev({
        type: 'turn.step.interrupted',
        turnId: 1,
        step: 1,
        reason: 'aborted',
        message: 'user cancelled',
      }),
    );

    const step = turnOps('t1', tx.getItems()).steps[0]!;
    expect(step.state).toBe('interrupted');
    expect(step.endReason).toBe('aborted');
    expect(step.endMessage).toBe('user cancelled');
  });

  it('fills durationMs / error / accumulated step usage on turn.ended', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
    feed(ev({ type: 'turn.step.started', turnId: 1, step: 1 }));
    feed(
      ev({
        type: 'turn.step.completed',
        turnId: 1,
        step: 1,
        usage: { inputOther: 100, output: 10, inputCacheRead: 5, inputCacheCreation: 50 },
      }),
    );
    feed(ev({ type: 'turn.step.started', turnId: 1, step: 2 }));
    feed(
      ev({
        type: 'turn.step.completed',
        turnId: 1,
        step: 2,
        usage: { inputOther: 200, output: 20, inputCacheRead: 0, inputCacheCreation: 25 },
      }),
    );
    feed(ev({ type: 'turn.ended', turnId: 1, reason: 'completed', durationMs: 4200 }));

    const turn = turnOps('t1', tx.getItems());
    expect(turn.durationMs).toBe(4200);
    expect(turn.usage).toEqual({ inputTokens: 375, cachedTokens: 5, outputTokens: 30 });

    feed(ev({ type: 'turn.started', turnId: 2, origin: { kind: 'user' } }));
    feed(
      ev({
        type: 'turn.ended',
        turnId: 2,
        reason: 'failed',
        durationMs: 50,
        error: { code: 'internal', message: 'kaboom', retryable: false },
      }),
    );
    const failed = turnOps('t2', tx.getItems());
    expect(failed.state).toBe('failed');
    expect(failed.error).toBe('kaboom');
    expect(failed.usage).toBeUndefined();
  });

  it('takes the turn header endedAt from the turn.ended event time', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
    feed(ev({ type: 'turn.ended', turnId: 1, reason: 'completed', time: 1_700_000_000_000 }));
    expect(turnOps('t1', tx.getItems()).endedAt).toBe(new Date(1_700_000_000_000).toISOString());

    feed(ev({ type: 'turn.started', turnId: 2, origin: { kind: 'user' } }));
    feed(ev({ type: 'turn.ended', turnId: 2, reason: 'completed' }));
    expect(turnOps('t2', tx.getItems()).endedAt).toBeTypeOf('string');
  });

  it('accumulates tool.call.delta into inputText, kept across tool.call.started', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));
    const toolFrame = (toolCallId: string): TranscriptFrame | undefined =>
      turnOps('t1', tx.getItems())
        .steps.flatMap((step) => step.frames)
        .find((frame) => frame.kind === 'tool' && frame.toolCallId === toolCallId);

    feed(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
    feed(ev({ type: 'turn.step.started', turnId: 1, step: 1 }));
    feed(
      ev({
        type: 'tool.call.delta',
        turnId: 1,
        toolCallId: 'c1',
        name: 'Bash',
        argumentsPart: '{"comm',
      }),
    );
    feed(ev({ type: 'tool.call.delta', turnId: 1, toolCallId: 'c1', argumentsPart: 'and":"ls"}' }));
    expect(toolFrame('c1')).toMatchObject({
      kind: 'tool',
      frameId: 't1.1.c1',
      name: 'Bash',
      state: 'running',
      inputText: '{"command":"ls"}',
    });
    feed(ev({ type: 'tool.call.delta', turnId: 1, toolCallId: 'c2', argumentsPart: '{}' }));
    expect(toolFrame('c2')).toMatchObject({ name: '', inputText: '{}' });

    feed(
      ev({
        type: 'tool.call.started',
        turnId: 1,
        toolCallId: 'c1',
        name: 'Bash',
        args: { command: 'ls' },
      }),
    );
    expect(toolFrame('c1')).toMatchObject({
      input: { command: 'ls' },
      inputText: '{"command":"ls"}',
    });
    feed(ev({ type: 'tool.call.delta', turnId: 1, toolCallId: 'c1', argumentsPart: '\n' }));
    expect(toolFrame('c1')).toMatchObject({ inputText: '{"command":"ls"}\n' });
    feed(ev({ type: 'tool.result', turnId: 1, toolCallId: 'c1', output: 'file.txt' }));
    expect(toolFrame('c1')).toMatchObject({ state: 'done', inputText: '{"command":"ls"}\n' });
  });

  it.each(['done', 'error', 'interrupted'] as const)('keeps ACP display snapshots and full raw output in live and cold %s frames', (state) => {
    const toolCallId = 'external:remote%3Asession:tool-1';
    const content = [{ type: 'terminal', terminalId: 'term-1' }, { type: 'future', data: 'x'.repeat(70_000) }];
    const output = { kind: 'external_tool_output', protocol: 'acp-v1', remoteToolCallId: 'tool-1', remoteSessionId: 'remote:session', text: 'partial', rawOutput: { kept: true }, content, locations: [{ path: 'a.ts', line: 3 }], status: 'in_progress' };
    const durable: TranscriptWireRecord[] = [
      { type: 'context.append_loop_event', time: 1, event: { type: 'step.begin', uuid: 'step-1', turnId: '1', step: 1 } },
      { type: 'context.append_loop_event', time: 2, event: { type: 'tool.call', stepUuid: 'step-1', toolCallId, name: 'Bash', args: {}, turnId: '1' } },
      { type: 'executor.tool.display', time: 3, turnId: 1, stepId: 'step-1', toolCallId, name: 'Bash', state: 'running', input: { command: 'first' }, display: { kind: 'command', command: 'first' }, output },
      { type: 'context.append_loop_event', time: 4, event: { type: 'tool.result', toolCallId, result: { output: 'partial', isError: state === 'error' } } },
      { type: 'executor.tool.display', time: 5, turnId: 1, stepId: 'step-1', toolCallId, name: 'Bash', state, input: { command: 'second' }, display: { kind: 'command', command: 'second' }, output },
      { type: 'turn.ended', time: 6, turnId: 1, reason: 'completed' },
    ];
    const live = new AgentTranscript('main');
    const reducer = new TranscriptFactReducer(live);
    const lookup = (id: string) => {
      for (const item of live.getItems()) {
        if (item.kind !== 'turn') continue;
        for (const step of item.steps) for (const frame of step.frames) {
          if (frame.kind === 'tool' && frame.toolCallId === id) return { turnId: item.turnId, stepId: step.stepId, frame };
        }
      }
      return undefined;
    };
    const wire = new TranscriptWireAdapter('main', { tool: lookup });
    const adapter = new AgentTranscriptLiveAdapter('main', { toolFrame: lookup });
    live.apply(adapter.map(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } })));
    live.apply(adapter.map(ev({ type: 'turn.step.started', turnId: 1, step: 1, stepId: 'step-1' })));
    for (const record of durable) {
      reducer.apply(wire.add(record));
      if (record.time === 2) live.apply(adapter.map(ev({ type: 'tool.call.started', turnId: 1, toolCallId, name: 'Bash', args: {} })));
      if (record.time === 4) live.apply(adapter.map(ev({ type: 'tool.result', turnId: 1, toolCallId, output: 'partial', isError: state === 'error' })));
      if (record.time === 6) live.apply(adapter.map(ev({ type: 'turn.ended', turnId: 1, reason: 'completed' })));
    }
    const cold = new AgentTranscript('main');
    const coldReducer = new TranscriptFactReducer(cold);
    const coldWire = new TranscriptWireAdapter('main');
    for (const record of durable) coldReducer.apply(coldWire.add(record));
    const frame = (tx: AgentTranscript) => turnOps('t1', tx.getItems()).steps.flatMap((step) => step.frames).find((entry) => entry.kind === 'tool');
    for (const tx of [live, cold]) expect(frame(tx)).toMatchObject({ toolCallId, state, input: { command: 'second' }, display: { kind: 'command', command: 'second' }, output });
    expect(frame(live)?.frameId).toBe(frame(cold)?.frameId);
  });


  it('does not assign native todo writers to same-named external calls', () => {
    const adapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    tx.apply(adapter.map(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } })));
    for (const toolCallId of ['external:session:todo', 'native-todo']) tx.apply(adapter.map(ev({ type: 'tool.call.started', turnId: 1, toolCallId, name: 'TodoList', args: { todos: [{ title: 'Work', status: 'pending' }] } })));
    const tools = turnOps('t1', tx.getItems()).steps.flatMap((step) => step.frames).filter((frame) => frame.kind === 'tool');
    expect(tools.find((frame) => frame.toolCallId === 'external:session:todo')?.todoId).toBeUndefined();
    expect(tools.find((frame) => frame.toolCallId === 'native-todo')?.todoId).toBe('todo');
  });

  it('adopts the canonical frame when a Grok tool delta is followed by its call start', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main', { toolFrame: (id) => id === 'grok-call' ? {
      turnId: 't1', stepId: 't1.1', frame: { kind: 'tool', frameId: 't1.1.grok-call', toolCallId: 'grok-call',
        name: 'Shell', state: 'running', inputText: '{"command":"pwd"}' },
    } : undefined });
    liveAdapter.map(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
    liveAdapter.map(ev({ type: 'turn.step.started', turnId: 1, step: 1 }));
    const ops = liveAdapter.map(ev({ type: 'tool.call.started', turnId: 1, toolCallId: 'grok-call', name: 'Shell', args: { command: 'pwd' } }));
    expect(ops).toContainEqual(expect.objectContaining({ op: 'frame.upsert', frame: expect.objectContaining({
      name: 'Shell', input: { command: 'pwd' }, inputText: '{"command":"pwd"}',
    }) }));
  });

  it('overwrites tool frame progress and drops progress for unknown calls', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    expect(
      liveAdapter.map(
        ev({
          type: 'tool.progress',
          turnId: 1,
          toolCallId: 'ghost',
          update: { kind: 'stdout', text: 'x' },
        }),
      ),
    ).toEqual([]);

    feed(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
    feed(ev({ type: 'turn.step.started', turnId: 1, step: 1 }));
    feed(
      ev({ type: 'tool.call.started', turnId: 1, toolCallId: 'c1', name: 'Bash', args: {} }),
    );
    feed(
      ev({
        type: 'tool.progress',
        turnId: 1,
        toolCallId: 'c1',
        update: { kind: 'stdout', text: 'line1' },
      }),
    );
    const tool = (): TranscriptFrame | undefined =>
      turnOps('t1', tx.getItems()).steps[0]!.frames.find((frame) => frame.kind === 'tool');
    expect(tool()).toMatchObject({ progress: { kind: 'stdout', text: 'line1' } });

    feed(
      ev({
        type: 'tool.progress',
        turnId: 1,
        toolCallId: 'c1',
        update: { kind: 'progress', percent: 40 },
      }),
    );
    expect(tool()).toMatchObject({ progress: { kind: 'progress', percent: 40 } });
    expect((tool() as { progress?: Record<string, unknown> }).progress?.['text']).toBeUndefined();
  });

  it('marks tool.result errors and keeps the display payload', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
    feed(ev({ type: 'turn.step.started', turnId: 1, step: 1 }));
    feed(
      ev({
        type: 'tool.call.started',
        turnId: 1,
        toolCallId: 'c1',
        name: 'Read',
        args: { path: '/x' },
        display: { kind: 'file', path: '/x' },
      }),
    );
    feed(ev({ type: 'tool.result', turnId: 1, toolCallId: 'c1', output: 'ENOENT', isError: true }));

    const tool = turnOps('t1', tx.getItems()).steps[0]!.frames.find((f) => f.kind === 'tool');
    expect(tool).toMatchObject({
      state: 'error',
      output: 'ENOENT',
      error: 'ENOENT',
      display: { kind: 'file', path: '/x' },
    });
  });

  it('projects process tasks as shell tasks with streaming output', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const ops: TranscriptOperation[] = [];
    const feed = (event: LiveAdapterBusEvent): void => {
      const mapped = liveAdapter.map(event);
      ops.push(...mapped);
      tx.apply(mapped);
    };

    const started = {
      taskId: 'bash-1',
      kind: 'process',
      command: 'ls -la',
      description: 'List fixture files',
      status: 'running',
      detached: false,
      lifetime: 'service' as const,
      ownerAgentId: 'main',
      ownerTurnId: 7,
      goalId: 'goal-1',
      startedAt: 1_700_000_000_000,
      endedAt: null,
    };
    feed(ev({ type: 'task.started', info: started }));
    feed(ev({ type: 'shell.started', commandId: 'cmd-1', taskId: 'bash-1' }));
    feed(ev({ type: 'shell.output', commandId: 'cmd-1', update: { kind: 'stdout', text: 'a\n' } }));
    feed(ev({ type: 'shell.output', commandId: 'cmd-1', update: { kind: 'stderr', text: 'b\n' } }));
    feed(
      ev({
        type: 'task.terminated',
        info: { ...started, status: 'completed', endedAt: 1_700_000_001_000 },
      }),
    );

    expect(ops.some((op) => op.op === 'taskref.upsert' && op.item.taskId === 'bash-1')).toBe(true);
    const appends = ops.filter((op): op is AppendOp => op.op === 'append');
    expect(appends.map((op) => [op.offset, op.text])).toEqual([
      [0, 'a\n'],
      [2, 'b\n'],
    ]);

    const task = tx.getTask('bash-1');
    expect(task).toMatchObject({
      kind: 'shell',
      state: 'completed',
      detached: false,
      lifetime: 'service',
      ownerAgentId: 'main',
      ownerTurnId: 7,
      goalId: 'goal-1',
      description: 'List fixture files',
      command: 'ls -la',
      outputTail: 'a\nb\n',
    });
    expect(
      liveAdapter.map(
        ev({ type: 'shell.output', commandId: 'cmd-1', update: { kind: 'progress', percent: 50 } }),
      ),
    ).toEqual([]);
  });

  it('keeps process command and the terminal output without shell chunks', () => {
    const adapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const info = { taskId: 'bash-background', kind: 'process', command: 'echo fixture', description: 'Fixture check', ownerTurnId: 0, detached: true, startedAt: 10, endedAt: null, status: 'running' };
    tx.apply(adapter.map(ev({ type: 'task.started', info })));
    tx.apply(adapter.map(ev({ type: 'task.terminated', info: { ...info, status: 'completed', endedAt: 20 }, outputTail: 'fixture\n' })));
    expect(tx.getTask(info.taskId)).toMatchObject({ command: 'echo fixture', ownerTurnId: 0, state: 'completed', outputTail: 'fixture\n' });
    tx.apply(adapter.map(ev({ type: 'task.terminated', info: { ...info, status: 'completed', endedAt: 20 }, outputTail: '' })));
    expect(tx.getTask(info.taskId)?.outputTail).toBe('');
  });

  it('fills the shell task output from late stderr chunks before completing', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');

    tx.apply(liveAdapter.map(ev({ type: 'shell.started', commandId: 'c1', taskId: 'task-1' })));
    tx.apply(
      liveAdapter.map(ev({ type: 'shell.output', commandId: 'c1', update: { kind: 'stderr', text: 'boom' } })),
    );
    tx.apply(liveAdapter.map(ev({ type: 'shell.completed', commandId: 'c1', isError: true })));

    expect(tx.getTask('task-1')).toMatchObject({ state: 'failed', outputTail: 'boom' });
  });

  it('routes shell output/completion via the event taskId when shell.started was missed', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');

    tx.apply(
      liveAdapter.map(
        ev({ type: 'shell.output', commandId: 'c1', taskId: 'task-1', update: { kind: 'stdout', text: 'hello' } }),
      ),
    );
    expect(tx.getTask('task-1')).toMatchObject({ kind: 'shell', state: 'running', outputTail: 'hello' });
    expect(tx.getItems()).toContainEqual(expect.objectContaining({ kind: 'taskref', taskId: 'task-1' }));

    tx.apply(liveAdapter.map(ev({ type: 'shell.completed', commandId: 'c1', taskId: 'task-1', isError: false })));
    expect(tx.getTask('task-1')).toMatchObject({ state: 'completed', outputTail: 'hello' });
  });

  it('emits a taskref when only shell.completed arrives for a command', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');

    tx.apply(liveAdapter.map(ev({ type: 'shell.completed', commandId: 'c1', taskId: 'task-1', isError: true })));

    expect(tx.getTask('task-1')).toMatchObject({ kind: 'shell', state: 'failed' });
    expect(tx.getItems()).toContainEqual(expect.objectContaining({ kind: 'taskref', taskId: 'task-1' }));
  });

  it('projects no-taskId shell failures under a synthetic per-command task id', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');

    tx.apply(
      liveAdapter.map(ev({ type: 'shell.output', commandId: 'c1', update: { kind: 'stderr', text: 'boom' } })),
    );
    expect(tx.getTask('shell-c1')).toMatchObject({ kind: 'shell', state: 'running', outputTail: 'boom' });

    tx.apply(liveAdapter.map(ev({ type: 'shell.completed', commandId: 'c1', isError: true })));
    expect(tx.getTask('shell-c1')).toMatchObject({ state: 'failed', outputTail: 'boom' });
    expect(tx.getItems()).toContainEqual(expect.objectContaining({ kind: 'taskref', taskId: 'shell-c1' }));
  });

  it('marks a foreground shell task terminal on shell.completed', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');

    tx.apply(liveAdapter.map(ev({ type: 'shell.started', commandId: 'c1', taskId: 'task-1' })));
    expect(tx.getTask('task-1')?.state).toBe('running');

    tx.apply(liveAdapter.map(ev({ type: 'shell.completed', commandId: 'c1', isError: false })));
    expect(tx.getTask('task-1')).toMatchObject({ kind: 'shell', state: 'completed' });
    expect(tx.getTask('task-1')?.endedAt).toBeTypeOf('string');

    tx.apply(liveAdapter.map(ev({ type: 'shell.started', commandId: 'c2', taskId: 'task-2' })));
    tx.apply(liveAdapter.map(ev({ type: 'shell.completed', commandId: 'c2', isError: true })));
    expect(tx.getTask('task-2')?.state).toBe('failed');
  });

  it('ignores task.notified (it re-surfaces as an origin:task turn)', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    expect(liveAdapter.map(ev({ type: 'task.notified', taskId: 't' }))).toEqual([]);
  });

  it('links spawned subagents to the spawning tool frame', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
    feed(ev({ type: 'turn.step.started', turnId: 1, step: 1 }));
    feed(
      ev({
        type: 'tool.call.started',
        turnId: 1,
        toolCallId: 'call_run',
        name: 'AgentRun',
        args: {},
      }),
    );
    feed(
      ev({
        type: 'subagent.spawned',
        time: 1_700_000_000_000,
        subagentId: 'agent-0',
        subagentName: 'worker',
        parentToolCallId: 'call_run',
        description: 'scan the repo',
        runInBackground: false,
      }),
    );
    feed(ev({ type: 'subagent.completed', subagentId: 'agent-0', resultSummary: 'done' }));

    const tool = turnOps('t1', tx.getItems()).steps[0]!.frames.find((f) => f.kind === 'tool');
    expect(tool).toMatchObject({
      agentRefs: [{ agentId: 'agent-0', role: 'child' }],
    });
    const task = tx.getTask('agent-0');
    expect(task).toMatchObject({
      kind: 'subagent',
      state: 'completed',
      agentId: 'agent-0',
      description: 'scan the repo',
      detached: false,
    });
  });

  it('keys an Agent-tool subagent row by its registered task id and folds the lifecycle', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(
      ev({
        type: 'subagent.spawned',
        time: 1_700_000_000_000,
        subagentId: 'agent-1',
        subagentName: 'explore',
        parentToolCallId: 'call-1',
        description: 'Inspect files',
        runInBackground: true,
        taskId: 'task-9',
      }),
    );
    feed(
      ev({
        type: 'task.started',
        info: {
          taskId: 'task-9',
          kind: 'agent',
          description: 'Inspect files',
          status: 'running',
          detached: true,
          agentId: 'agent-1',
          profile: 'explore',
          collaborationTaskName: 'inspect_files',
          startedAt: 1_700_000_000_000,
          endedAt: null,
        },
      }),
    );
    feed(ev({ type: 'subagent.completed', subagentId: 'agent-1', resultSummary: 'done' }));
    feed(
      ev({
        type: 'task.terminated',
        info: {
          taskId: 'task-9',
          kind: 'agent',
          description: 'Inspect files',
          status: 'completed',
          detached: true,
          agentId: 'agent-1',
          profile: 'explore',
          collaborationTaskName: 'inspect_files',
          startedAt: 1_700_000_000_000,
          endedAt: 1_700_000_001_000,
          receiptVerification: 'verified',
          receipt: {
            schemaVersion: 1, path: 'tasks/task-9/output.log',
            mediaType: 'text/plain; charset=utf-8', bytes: 200,
            sha256: 'a'.repeat(64), contentState: 'final',
            committedAt: '2026-06-04T10:01:00.000Z',
          },
        },
      }),
    );

    expect(tx.getTask('task-9')).toMatchObject({
      receiptVerification: 'verified',
      receipt: { path: 'tasks/task-9/output.log', bytes: 200 },
      kind: 'subagent',
      state: 'completed',
      agentId: 'agent-1',
      name: 'inspect_files',
      subagentName: 'explore',
      description: 'Inspect files',
      detached: true,
      resultSummary: 'done',
    });
    expect(tx.getTask('agent-1')).toBeUndefined();
  });

  it('drops the stale task mapping when a child respawns without a task id', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(
      ev({
        type: 'subagent.spawned',
        time: 1_700_000_000_000,
        subagentId: 'agent-1',
        subagentName: 'explore',
        parentToolCallId: 'call-1',
        description: 'Inspect files',
        runInBackground: true,
        taskId: 'task-9',
      }),
    );
    feed(ev({ type: 'subagent.completed', subagentId: 'agent-1', resultSummary: 'done' }));
    feed(
      ev({
        type: 'subagent.spawned',
        time: 1_700_000_000_000,
        subagentId: 'agent-1',
        subagentName: 'worker',
        parentToolCallId: 'call-2',
        description: 'scan again',
        runInBackground: false,
      }),
    );
    feed(ev({ type: 'subagent.started', subagentId: 'agent-1' }));

    expect(tx.getTask('task-9')).toMatchObject({ state: 'completed', resultSummary: 'done' });
    expect(tx.getTask('agent-1')).toMatchObject({ kind: 'subagent', state: 'running' });
  });

  it('resets terminal fields when one agent starts a second run without a task id', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(
      ev({
        type: 'subagent.spawned',
        time: 1_000,
        subagentId: 'agent-1',
        subagentName: 'worker',
        parentToolCallId: 'call-1',
        description: 'First run',
        runInBackground: true,
      }),
    );
    feed(ev({ type: 'subagent.started', time: 1_100, subagentId: 'agent-1' }));
    feed(ev({ type: 'subagent.suspended', time: 1_200, subagentId: 'agent-1', reason: 'approval' }));
    feed(
      ev({
        type: 'subagent.completed',
        time: 1_300,
        subagentId: 'agent-1',
        resultSummary: 'done',
        usage: { inputOther: 10, output: 5, inputCacheRead: 3, inputCacheCreation: 2 },
      }),
    );
    feed(ev({ type: 'subagent.failed', time: 1_400, subagentId: 'agent-1', error: 'boom' }));
    feed(
      ev({
        type: 'subagent.spawned',
        time: 2_000,
        subagentId: 'agent-1',
        subagentName: 'worker',
        parentToolCallId: 'call-2',
        description: 'Second run',
        runInBackground: false,
      }),
    );
    feed(ev({ type: 'subagent.started', time: 2_100, subagentId: 'agent-1' }));

    expect(tx.getTask('agent-1')).toEqual({
      taskId: 'agent-1',
      kind: 'subagent',
      state: 'running',
      detached: false,
      ownerTurnId: undefined,
      name: undefined,
      subagentName: 'worker',
      model: undefined,
      thinkingEffort: undefined,
      thinkingEffortExplicit: undefined,
      executorId: undefined,
      executorProtocol: undefined,
      parentToolCallId: 'call-2',
      description: 'Second run',
      agentId: 'agent-1',
      outputTail: '',
      startedAt: new Date(2_000).toISOString(),
    });
  });

  it('recovers the agent → task association from a backfilled task.started', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(
      ev({
        type: 'task.started',
        info: {
          taskId: 'task-9',
          kind: 'agent',
          description: 'Inspect files',
          status: 'running',
          detached: true,
          agentId: 'agent-1',
          startedAt: 1_700_000_000_000,
          endedAt: null,
        },
      }),
    );
    feed(ev({ type: 'subagent.completed', subagentId: 'agent-1', resultSummary: 'done' }));

    expect(tx.getTask('task-9')).toMatchObject({ state: 'completed', resultSummary: 'done' });
    expect(tx.getTask('agent-1')).toBeUndefined();
  });

  it('places restored task.started taskrefs before ownerTurnId + 1 with original startedAt and parentToolCallId', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(ev({ type: 'turn.started', turnId: 22, promptId: 'p22', prompt: 'turn 22', origin: { kind: 'user' }, time: 20_000 }));
    feed(ev({ type: 'turn.ended', turnId: 22, reason: 'completed', time: 21_000 }));
    feed(ev({ type: 'turn.started', turnId: 23, promptId: 'p23', prompt: 'turn 23', origin: { kind: 'user' }, time: 30_000 }));
    feed(
      ev({
        type: 'task.started',
        info: {
          taskId: 'task-restored',
          kind: 'agent',
          description: 'Restored background run',
          status: 'running',
          detached: true,
          ownerTurnId: 21,
          parentToolCallId: 'call_21',
          agentId: 'agent-21',
          startedAt: 10_000,
          endedAt: null,
        },
      }),
    );

    const snapshot = tx.snapshot();
    expect(snapshot.items.map((item) => (item.kind === 'turn' ? item.turnId : item.kind === 'taskref' ? item.refId : item.markerId))).toEqual([
      'ref-task-restored',
      't22',
      't23',
    ]);
    expect(snapshot.items[0]).toMatchObject({
      kind: 'taskref',
      refId: 'ref-task-restored',
      at: new Date(10_000).toISOString(),
    });
    expect(snapshot.tasks.find((task) => task.taskId === 'task-restored')).toMatchObject({
      ownerTurnId: 21,
      parentToolCallId: 'call_21',
      startedAt: new Date(10_000).toISOString(),
    });
  });

  it('keeps the newer run of one agent running when an earlier run completes with its own task id', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(
      ev({
        type: 'subagent.spawned',
        time: 1_000,
        subagentId: 'agent-1',
        subagentName: 'worker',
        parentToolCallId: 'call-1',
        description: 'First run',
        runInBackground: false,
        taskId: 'task-1',
      }),
    );
    feed(ev({ type: 'subagent.started', time: 1_100, subagentId: 'agent-1', taskId: 'task-1' }));
    feed(
      ev({
        type: 'subagent.spawned',
        time: 2_000,
        subagentId: 'agent-1',
        subagentName: 'worker',
        parentToolCallId: 'call-2',
        description: 'Second run',
        runInBackground: true,
        taskId: 'task-2',
      }),
    );
    feed(ev({ type: 'subagent.started', time: 2_100, subagentId: 'agent-1', taskId: 'task-2' }));
    feed(
      ev({
        type: 'subagent.completed',
        time: 3_000,
        subagentId: 'agent-1',
        resultSummary: 'first done',
        taskId: 'task-1',
      }),
    );

    expect(tx.getTask('task-1')).toMatchObject({
      kind: 'subagent',
      state: 'completed',
      agentId: 'agent-1',
      description: 'First run',
      resultSummary: 'first done',
      startedAt: new Date(1_000).toISOString(),
      endedAt: new Date(3_000).toISOString(),
    });
    expect(tx.getTask('task-2')).toMatchObject({
      kind: 'subagent',
      state: 'running',
      detached: true,
      agentId: 'agent-1',
      description: 'Second run',
      startedAt: new Date(2_000).toISOString(),
    });
    expect(tx.getTask('task-2')?.endedAt).toBeUndefined();
    expect(tx.getTask('task-2')?.resultSummary).toBeUndefined();
    expect(tx.getTask('agent-1')).toBeUndefined();
  });

  it('folds a task-less terminal event into the latest run (legacy producers)', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(
      ev({
        type: 'subagent.spawned',
        time: 1_000,
        subagentId: 'agent-1',
        subagentName: 'worker',
        parentToolCallId: 'call-1',
        description: 'First run',
        runInBackground: false,
      }),
    );
    feed(
      ev({
        type: 'subagent.spawned',
        time: 2_000,
        subagentId: 'agent-1',
        subagentName: 'worker',
        parentToolCallId: 'call-2',
        description: 'Second run',
        runInBackground: true,
        taskId: 'task-2',
      }),
    );
    feed(ev({ type: 'subagent.completed', time: 3_000, subagentId: 'agent-1', resultSummary: 'done' }));

    expect(tx.getTask('task-2')).toMatchObject({ state: 'completed', resultSummary: 'done' });
  });

  it('projects two runs of one agent identically live and from the wire', () => {
    const records: Record<string, unknown>[] = [
      {
        type: 'subagent.spawned',
        time: 1_000,
        subagentId: 'agent-1',
        subagentName: 'worker',
        name: 'worker',
        parentToolCallId: 'call-1',
        description: 'First run',
        runInBackground: false,
        taskId: 'task-1',
      },
      { type: 'subagent.started', time: 1_100, subagentId: 'agent-1', taskId: 'task-1' },
      {
        type: 'subagent.spawned',
        time: 2_000,
        subagentId: 'agent-1',
        subagentName: 'worker',
        name: 'worker',
        parentToolCallId: 'call-2',
        description: 'Second run',
        runInBackground: true,
        taskId: 'task-2',
      },
      { type: 'subagent.started', time: 2_100, subagentId: 'agent-1', taskId: 'task-2' },
      {
        type: 'subagent.completed',
        time: 3_000,
        subagentId: 'agent-1',
        resultSummary: 'first done',
        taskId: 'task-1',
      },
    ];

    const liveTx = new AgentTranscript('main');
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    for (const record of records) liveTx.apply(liveAdapter.map(record as unknown as LiveAdapterBusEvent));

    const wireTx = new AgentTranscript('main');
    const wireReducer = new TranscriptFactReducer(wireTx);
    const wireAdapter = new TranscriptWireAdapter('main');
    for (const record of records) {
      wireReducer.apply(wireAdapter.add(record as unknown as TranscriptWireRecord));
    }

    expect(liveTx.getTask('task-1')).toEqual(wireTx.getTask('task-1'));
    expect(liveTx.getTask('task-2')).toEqual(wireTx.getTask('task-2'));
    expect(wireTx.getTask('task-2')).toMatchObject({ state: 'running' });
    expect(wireTx.getTask('task-1')).toMatchObject({ state: 'completed' });
  });

  it('keeps message references and each exact run source through live, cold and snapshot projections', () => {
    const ref = { refId: 'ar:message-1:reviewer', profile: 'reviewer', executor: 'native', configuration: 'profile' as const, label: 'Reviewer' };
    const sourceRef = { ...ref, messageId: 'message-1' };
    const origin = { kind: 'user', agentRefs: [ref] };
    const info = { taskId: 'task-1', kind: 'agent', agentId: 'child-1', profile: 'reviewer', sourceRef,
      description: 'Review', detached: true, startedAt: 1_000, endedAt: null, status: 'running' };
    const records = [
      { type: 'turn.prompt', turnId: 0, input: [{ type: 'text', text: 'kiki://agents/reviewer' }], origin },
      { type: 'task.started', info },
      { type: 'task.terminated', info: { ...info, status: 'completed', endedAt: 2_000 } },
    ];
    const live = new AgentTranscript('main');
    const adapter = new AgentTranscriptLiveAdapter('main');
    live.apply(adapter.map(ev({ type: 'turn.started', turnId: 0, origin })));
    for (const record of records.slice(1)) live.apply(adapter.map(ev(record)));
    const cold = new AgentTranscript('main');
    const wire = new TranscriptWireAdapter('main');
    const reducer = new TranscriptFactReducer(cold);
    for (const record of records) reducer.apply(wire.add(record));
    for (const transcript of [live, cold]) {
      expect(transcript.getTask('task-1')).toMatchObject({ agentId: 'child-1', sourceRef, state: 'completed' });
      expect(transcript.getTurn('t0')).toMatchObject({ origin: { kind: 'user', payload: { agentRefs: [ref] } } });
      const restored = new AgentTranscript('main');
      restored.apply([{ op: 'reset', agentId: 'main', snapshot: transcript.snapshot() }]);
      expect(restored.getTask('task-1')?.sourceRef).toEqual(sourceRef);
    }
    expect(cold.getTask('task-1')?.sourceRef).toEqual(live.getTask('task-1')?.sourceRef);
  });

  it('projects goal updates into meta.goal plus an inline marker', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const snapshot = {
      goalId: 'g1',
      objective: 'ship it',
      status: 'active',
      completionCriterion: 'tests green',
      followUpTiming: 'tasks_done' as const,
      controlRevision: 4,
      turnsUsed: 3,
      tokensUsed: 1234,
      wallClockMs: 5000,
      budget: { tokenBudget: 50000 },
    };
    const ops = liveAdapter.map(ev({ type: 'goal.updated', snapshot, change: { kind: 'lifecycle' } }));
    tx.apply(ops);

    expect(tx.getMeta().goal).toMatchObject({
      goalId: 'g1',
      turnsUsed: 3,
      wallClockMs: 5000,
      objective: 'ship it',
      status: 'active',
      completionCriterion: 'tests green',
      followUpTiming: 'tasks_done',
      controlRevision: 4,
      budgetUsed: 1234,
      budgetLimit: 50000,
    });
    const marker = tx.getItems().find((item) => item.kind === 'marker');
    expect(marker).toMatchObject({ marker: 'goal', payload: { change: { kind: 'created' }, snapshot: tx.getMeta().goal } });

    const clearedOps = liveAdapter.map(ev({ type: 'goal.updated', snapshot: null }));
    expect(clearedOps[0]).toEqual({ op: 'meta.merge', meta: { goal: null } });
    tx.apply(clearedOps);
    expect(tx.getMeta().goal).toBeUndefined();
  });

  it('keeps cumulative goal usage when a live snapshot clears one or every limit', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const snapshot = {
      goalId: 'g1', objective: 'ship it', status: 'blocked' as const, controlRevision: 4,
      turnsUsed: 4, tokensUsed: 24_000, wallClockMs: 125_000, terminalReason: 'budget reached',
      budget: {
        tokenBudget: 24_000, turnBudget: 4, wallClockBudgetMs: 125_000,
        remainingTokens: 0, remainingTurns: 0, remainingWallClockMs: 0,
        tokenBudgetReached: true, turnBudgetReached: true, wallClockBudgetReached: true, overBudget: true,
      },
    };
    tx.apply(liveAdapter.map(ev({ type: 'goal.updated', snapshot })));
    tx.apply(liveAdapter.map(ev({ type: 'goal.updated', snapshot: {
      ...snapshot,
      budget: { ...snapshot.budget, tokenBudget: null, remainingTokens: null, tokenBudgetReached: false, overBudget: true },
    } })));
    expect(tx.getMeta().goal).toMatchObject({ turnsUsed: 4, budgetUsed: 24_000, wallClockMs: 125_000, turnBudget: 4, wallClockBudgetMs: 125_000 });
    expect(tx.getMeta().goal?.budgetLimit).toBeUndefined();
    tx.apply(liveAdapter.map(ev({ type: 'goal.updated', snapshot: {
      ...snapshot, status: 'blocked',
      budget: {
        tokenBudget: null, turnBudget: null, wallClockBudgetMs: null,
        remainingTokens: null, remainingTurns: null, remainingWallClockMs: null,
        tokenBudgetReached: false, turnBudgetReached: false, wallClockBudgetReached: false, overBudget: false,
      },
    } })));
    expect(tx.getMeta().goal).toMatchObject({ turnsUsed: 4, budgetUsed: 24_000, wallClockMs: 125_000, status: 'blocked' });
    expect(tx.getMeta().goal?.budgetLimit).toBeUndefined();
    expect(tx.getMeta().goal?.turnBudget).toBeUndefined();
    expect(tx.getMeta().goal?.wallClockBudgetMs).toBeUndefined();
  });

  it('aligns goal semantics across wire, live snapshots and seeded accounting without duplicate notices', () => {
    const records: TranscriptWireRecord[] = [
      { type: 'goal.create', goalId: 'example-goal', objective: 'Complete the experiment', completionCriterion: 'Verified results', time: 1 },
      { type: 'context.append_message', message: { role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'Run the checks' }] }, time: 1.1 },
      { type: 'context.append_message', message: { role: 'assistant', content: [{ type: 'text', text: 'Checking results' }],
        toolCalls: [{ id: 'example-tool', name: 'Read', arguments: '{"path":"example.txt"}' }] }, time: 1.2 },
      { type: 'goal.update', tokensUsed: 100, time: 2 },
      { type: 'context.append_message', message: { role: 'assistant', content: [{ type: 'text', text: 'Results received' }], toolCalls: [] }, time: 2.1 },
      { type: 'goal.update', tokensUsed: 200, turnsUsed: 1, wallClockMs: 50, time: 3 },
      { type: 'goal.update', objective: 'Complete the experiment', controlRevision: 2, time: 4 },
      { type: 'goal.update', objective: 'Use the revised requirements', completionCriterion: null, time: 5 },
      { type: 'goal.update', budgetLimits: { tokenBudget: 500, turnBudget: 3, wallClockBudgetMs: 1000 }, time: 6 },
      { type: 'goal.update', budgetLimits: {}, time: 7 },
      { type: 'goal.update', status: 'paused', reason: 'User paused', actor: 'user', wallClockMs: 100, time: 8 },
      { type: 'goal.update', status: 'active', actor: 'user', time: 9 },
      { type: 'goal.update', status: 'blocked', reason: 'Needs input', actor: 'model', time: 10 },
      { type: 'goal.update', status: 'active', time: 11 },
      { type: 'goal.update', status: 'complete', reason: 'Verified', time: 12 },
      { type: 'goal.clear', time: 13 },
      { type: 'goal.update', tokensUsed: 999, time: 14 },
    ];
    const wireTx = new AgentTranscript('main');
    const liveTx = new AgentTranscript('main');
    const adapter = new TranscriptWireAdapter('main');
    const reducer = new TranscriptFactReducer(wireTx);
    const live = new AgentTranscriptLiveAdapter('main');
    const seeded = new AgentTranscriptLiveAdapter('main', { goal: () => wireTx.getMeta().goal });
    for (const record of records) {
      reducer.apply(adapter.add(record));
      const goal = wireTx.getMeta().goal;
      const snapshot = goal === undefined ? null : {
        goalId: goal.goalId, objective: goal.objective, status: goal.status,
        completionCriterion: goal.completionCriterion, followUpTiming: goal.followUpTiming,
        controlRevision: goal.controlRevision, terminalReason: goal.terminalReason,
        tokensUsed: goal.budgetUsed, turnsUsed: goal.turnsUsed, wallClockMs: goal.wallClockMs,
        budget: { tokenBudget: goal.budgetLimit ?? null, turnBudget: goal.turnBudget ?? null,
          wallClockBudgetMs: goal.wallClockBudgetMs ?? null },
      };
      const event = ev({ type: 'goal.updated', snapshot,
        change: { reason: record['reason'], actor: record['actor'] } });
      liveTx.apply(live.map(event));
      expect(liveTx.getMeta().goal).toEqual(goal);
      expect(seeded.map(event).filter((op) => op.op === 'marker.upsert')).toEqual([]);
      if (record.time === 2 || record.time === 3 || record.time === 4 || record.time === 14) {
        expect(adapter.add({ ...record, time: Number(record.time) + 100 }).flatMap((fact) => fact.operations)
          .filter((op) => op.op === 'marker.upsert')).toEqual([]);
      }
    }
    expect(wireTx.getItems().flatMap((item) => item.kind === 'turn' ? item.steps.flatMap((step) => step.frames) : []))
      .toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'tool', name: 'Read' }),
        expect.objectContaining({ kind: 'text', text: 'Results received' })]));
    const kinds = (tx: AgentTranscript) => tx.getItems().flatMap((item) => item.kind === 'marker' && item.marker === 'goal'
      ? [(item.payload as { change: { kind: string } }).change.kind] : []);
    expect(kinds(wireTx)).toEqual(['created', 'updated', 'updated', 'updated', 'paused', 'resumed', 'blocked', 'resumed', 'completed']);
    expect(kinds(liveTx)).toEqual(kinds(wireTx));
    const restored = new TranscriptWireAdapter('main');
    restored.restore(adapter.checkpoint());
    expect(restored.add({ type: 'goal.update', tokensUsed: 1000 }).flatMap((fact) => fact.operations)
      .filter((op) => op.op === 'marker.upsert')).toEqual([]);
  });

  it('mirrors plan mode slices into meta.modes (only when provided)', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');

    tx.apply(liveAdapter.map(ev({ type: 'agent.status.updated', planMode: true })));
    expect(tx.getMeta().modes).toEqual({ plan: {} });

    tx.apply(liveAdapter.map(ev({ type: 'agent.status.updated', planMode: false })));
    expect(tx.getMeta().modes).toBeUndefined();
  });

  it('mirrors status slices into meta.agent (shallow-merged across slices)', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    const usageOnly = liveAdapter.map(ev({ type: 'agent.status.updated', usage: {} }));
    expect(usageOnly).toEqual([{ op: 'meta.merge', meta: { agent: { usage: {} } } }]);

    feed(ev({ type: 'agent.status.updated', model: 'k2', thinkingEffort: 'high' }));
    feed(
      ev({
        type: 'agent.status.updated',
        usage: {
          total: { inputOther: 1, output: 2, inputCacheRead: 3, inputCacheCreation: 4 },
        },
      }),
    );
    feed(
      ev({
        type: 'agent.status.updated',
        contextTokens: 1000,
        maxContextTokens: 200000,
        contextUsage: 0.5,
      }),
    );
    feed(ev({ type: 'agent.status.updated', permission: 'yolo' }));

    expect(tx.getMeta().agent).toEqual({
      model: 'k2',
      thinkingEffort: 'high',
      usage: { total: { inputOther: 1, output: 2, inputCacheRead: 3, inputCacheCreation: 4 } },
      contextTokens: 1000,
      maxContextTokens: 200000,
      contextUsage: 0.5,
      permission: 'yolo',
    });

    feed(ev({ type: 'agent.status.updated', model: 'k3' }));
    expect(tx.getMeta().agent).toMatchObject({ model: 'k3', thinkingEffort: 'high' });
  });

  it('projects external executor usage into shared context metadata without a marker', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const operations = liveAdapter.map(ev({
      type: 'executor.runtime.update', executorId: 'claude-acp', turnId: 0, kind: 'usage',
      value: { type: 'usage', used: 109_786, size: 200_000 },
    }));
    expect(operations).toEqual([{
      op: 'meta.merge',
      meta: { agent: { contextTokens: 109_786, maxContextTokens: 200_000, contextUsage: 0.54893 } },
    }]);
  });

  it('maps agent.activity.updated into meta.agent.phase', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));
    const turn = (overrides: Record<string, unknown>): Record<string, unknown> => ({
      turnId: 1,
      origin: { kind: 'user' },
      phase: 'running',
      step: 1,
      ending: false,
      pendingApprovals: [],
      activeToolCalls: [],
      since: 1000,
      ...overrides,
    });

    feed(ev({ type: 'agent.activity.updated', lifecycle: 'ready', turn: turn({}), background: [] }));
    expect(tx.getMeta().agent?.phase).toEqual({
      kind: 'running',
      turnId: 1,
      step: 1,
      stepId: '',
      since: 1000,
    });

    feed(
      ev({
        type: 'agent.activity.updated',
        lifecycle: 'ready',
        turn: turn({ phase: 'streaming', stream: 'assistant' }),
        background: [],
      }),
    );
    expect(tx.getMeta().agent?.phase).toMatchObject({ kind: 'streaming', stream: 'assistant' });

    feed(
      ev({
        type: 'agent.activity.updated',
        lifecycle: 'ready',
        turn: turn({ pendingApprovals: [{ approvalId: 'ap1', toolCallId: 'c1', since: 1500 }] }),
        background: [],
      }),
    );
    expect(tx.getMeta().agent?.phase).toEqual({
      kind: 'awaiting_approval',
      turnId: 1,
      step: 1,
      approval: { approvalId: 'ap1', toolCallId: 'c1' },
      since: 1500,
    });

    feed(ev({ type: 'agent.activity.updated', lifecycle: 'ready', turn: turn({}), background: [],
      persistenceFailure: { executionOutcome: 'completed', message: 'Turn execution ended, but saving failed.' } }));
    expect(tx.getMeta().agent?.phase).toMatchObject({ kind: 'interrupted', turnId: 1, reason: 'error', message: 'Turn execution ended, but saving failed.' });

    feed(
      ev({
        type: 'agent.activity.updated',
        lifecycle: 'ready',
        lastTurn: { turnId: 1, reason: 'completed', durationMs: 100, at: 2000 },
        background: [],
      }),
    );
    expect(tx.getMeta().agent?.phase).toEqual({
      kind: 'ended',
      turnId: 1,
      reason: 'completed',
      durationMs: 100,
      at: 2000,
    });
    feed(ev({ type: 'agent.activity.updated', lifecycle: 'ready', background: [] }));
    expect(tx.getMeta().agent?.phase).toEqual({ kind: 'idle' });

    expect(
      liveAdapter.map(ev({ type: 'agent.activity.updated', lifecycle: 'disposed', background: [] })),
    ).toEqual([]);
  });

  it('projects plan.revision as a marker and refines the active plan badge', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');

    const revision = {
      type: 'plan.revision',
      id: 'plan-1',
      version: 1,
      path: 'agents/main/plan/plan-1/v1.md',
      sha256: 'deadbeef',
      bytes: 128,
    };

    tx.apply(liveAdapter.map(ev(revision)));
    expect(tx.getMeta().modes).toBeUndefined();

    tx.apply(liveAdapter.map(ev({ type: 'agent.status.updated', planMode: true })));
    expect(tx.getMeta().modes).toEqual({ plan: {} });
    tx.apply(
      liveAdapter.map(ev({ ...revision, version: 2, path: 'agents/main/plan/plan-1/v2.md' })),
    );
    expect(tx.getMeta().modes).toEqual({
      plan: { reviewPath: 'agents/main/plan/plan-1/v2.md', version: 2 },
    });

    const markers = tx
      .getItems()
      .filter((item) => item.kind === 'marker' && item.marker === 'plan.revision');
    expect(markers.map((item) => item.kind === 'marker' && item.markerId)).toEqual([
      'live-m1',
      'live-m2',
    ]);
    expect(markers[1]).toMatchObject({
      payload: {
        id: 'plan-1',
        version: 2,
        path: 'agents/main/plan/plan-1/v2.md',
        sha256: 'deadbeef',
        bytes: 128,
      },
    });

    tx.apply(liveAdapter.map(ev({ type: 'agent.status.updated', planMode: false })));
    expect(tx.getMeta().modes).toBeUndefined();
    expect(
      tx.getItems().filter((item) => item.kind === 'marker' && item.marker === 'plan.revision'),
    ).toHaveLength(2);
  });

  it('projects runtime boundaries without duplicating skill activation receipts', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(ev({ type: 'skill.activated', activationId: 'a1', skillName: 'gen-docs', trigger: 'user-slash' }));
    feed(
      ev({
        type: 'plugin_command.activated',
        activationId: 'a2',
        pluginId: 'p',
        commandName: 'c',
        trigger: 'user-slash',
      }),
    );
    feed(ev({ type: 'cron.fired', origin: { kind: 'cron_job', jobId: 'j1' }, prompt: 'ping' }));
    feed(ev({ type: 'compaction.started', trigger: 'auto' }));
    feed(ev({ type: 'compaction.completed', result: { kept: 3 } }));
    feed(ev({ type: 'hook.result', hookEvent: 'SessionStart', content: 'hook says hi' }));
    feed(
      ev({
        type: 'hook.result',
        turnId: 3,
        hookEvent: 'UserPromptSubmit',
        content: 'blocked by hook',
        blocked: true,
      }),
    );
    feed(ev({ type: 'context.spliced', start: 1, deleteCount: 2, messages: [] }));

    const markers = tx
      .getItems()
      .filter((item): item is Extract<typeof item, { kind: 'marker' }> => item.kind === 'marker');
    expect(markers.map((m) => m.marker)).toEqual([
      'cron.fired',
      'compaction',
      'compaction',
      'hook',
      'hook',
      'undo',
    ]);
    expect(markers[1]!.payload).toMatchObject({ phase: 'started' });
    expect(markers[2]!.payload).toMatchObject({ phase: 'completed' });
    expect(markers[3]!.payload).toEqual({ hookEvent: 'SessionStart', content: 'hook says hi' });
    expect(markers[4]!.payload).toEqual({
      turnId: 3,
      hookEvent: 'UserPromptSubmit',
      content: 'blocked by hook',
      blocked: true,
    });
    expect(markers[5]!.payload).toMatchObject({ start: 1, deleteCount: 2 });
  });

  it('projects error / warning events as notice markers outside any step', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');

    tx.apply(
      liveAdapter.map(ev({ type: 'error', code: 'mcp.failed', message: 'boom', retryable: false })),
    );
    tx.apply(liveAdapter.map(ev({ type: 'warning', message: 'AGENTS.md oversized' })));

    const markers = tx
      .getItems()
      .filter((item): item is Extract<typeof item, { kind: 'marker' }> => item.kind === 'marker');
    expect(markers).toHaveLength(2);
    expect(markers[0]).toMatchObject({
      marker: 'notice',
      payload: { level: 'error', message: 'boom', event: { code: 'mcp.failed' } },
    });
    expect(markers[1]).toMatchObject({
      marker: 'notice',
      payload: { level: 'warning', message: 'AGENTS.md oversized' },
    });
  });

  it('leaves instruction-volume diagnostics off the timeline across repeated warnings', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const advisory = {
      type: 'warning',
      code: 'agents-md-oversized',
      message: 'AGENTS.md is 34.8 KB and exceeds the recommended 32 KB',
    };
    tx.apply(liveAdapter.map(ev(advisory)));
    tx.apply(liveAdapter.map(ev(advisory)));
    tx.apply(liveAdapter.map(ev({
      type: 'warning',
      code: 'system-prompt-refresh-failed',
      message: 'System prompt refresh skipped: disk full',
    })));

    const markers = tx
      .getItems()
      .filter((item): item is Extract<typeof item, { kind: 'marker' }> => item.kind === 'marker');
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({
      marker: 'notice',
      payload: {
        level: 'warning',
        message: 'System prompt refresh skipped: disk full',
        event: { code: 'system-prompt-refresh-failed' },
      },
    });
  });

  it('emits interactions as global entities only (no inline frame), back-links on resolve', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(ev({ type: 'turn.started', turnId: 2, origin: { kind: 'user' } }));
    feed(ev({ type: 'turn.step.started', turnId: 2, step: 1 }));
    feed(
      ev({
        type: 'tool.call.started',
        turnId: 2,
        toolCallId: 'call_9',
        name: 'Bash',
        args: {},
      }),
    );

    const request = {
      toolCallId: 'call_9',
      toolName: 'Bash',
      action: 'run',
      display: { kind: 'command', command: 'rm -rf /tmp/x' },
    };
    tx.apply(
      liveAdapter.mapInteractionRequested({
        id: 'apr-1',
        kind: 'approval',
        payload: request,
        origin: { agentId: 'main', turnId: 2 },
      }),
    );

    expect(turnOps('t2', tx.getItems()).steps[0]!.frames.map((f) => f.kind)).toEqual(['tool']);
    expect(tx.getInteraction('apr-1')).toMatchObject({
      interactionId: 'apr-1',
      interactionKind: 'approval',
      toolCallId: 'call_9',
      state: 'pending',
      request,
    });
    expect(tx.listPendingInteractions()).toEqual(['apr-1']);

    tx.apply(liveAdapter.mapInteractionResolved('apr-1', { decision: 'approved', scope: 'session' }));

    const tool = turnOps('t2', tx.getItems()).steps[0]!.frames.find((f) => f.kind === 'tool');
    expect(tool).toMatchObject({ approvalId: 'apr-1' });
    expect(turnOps('t2', tx.getItems()).steps[0]!.frames.map((f) => f.kind)).toEqual(['tool']);
    expect(tx.getInteraction('apr-1')).toMatchObject({
      state: 'approved',
      response: { decision: 'approved', scope: 'session' },
    });
    expect(tx.listPendingInteractions()).toEqual([]);
  });

  it('surfaces a mid-turn task notification as a user input frame linked to the task', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    const notified = (): LiveAdapterBusEvent =>
      ev({
        type: 'task.notified',
        notificationType: 'task.completed',
        title: 'Background process completed',
        body: 'pnpm test — 42 passed',
        severity: 'info',
        sourceKind: 'background_task',
        sourceId: 'task_1',
      });

    tx.apply(liveAdapter.map(notified()));
    expect(tx.getItems()).toHaveLength(0);

    feed(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
    feed(ev({ type: 'turn.step.started', turnId: 1, step: 1 }));
    tx.apply(liveAdapter.map(notified()));

    const frames = turnOps('t1', tx.getItems()).steps[0]!.frames;
    const frame = frames.find((f) => f.kind === 'text' && f.role === 'user');
    expect(frame).toMatchObject({ kind: 'text', role: 'user', taskId: 'task_1' });
    // The origin rides the frame so view-layer lane classification cannot
    // mistake the injection for a typed user prompt (You bubble).
    expect(frame?.kind === 'text' && frame.origin).toEqual({ kind: 'task', taskId: 'task_1' });
    expect(frame?.kind === 'text' && frame.text).toContain('Background process completed');
  });

  it('links TodoList frames without inferring document updates from tool inputs or results', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
    feed(ev({ type: 'turn.step.started', turnId: 1, step: 1 }));

    for (const [toolCallId, args, isError] of [
      ['call_read', {}, false],
      ['call_write', { todos: [{ title: 'write tests', status: 'in_progress' }] }, false],
      ['call_notes', { notes: { next: 'Read the result' } }, false],
      ['call_clear', { todos: [], notes: null }, false],
      ['call_fail', { todos: [] }, true],
    ] as const) {
      feed(ev({ type: 'tool.call.started', turnId: 1, toolCallId, name: 'TodoList', args }));
      const ops = liveAdapter.map(ev({ type: 'tool.result', toolCallId, output: isError ? 'boom' : 'updated', isError }));
      expect(ops.some((op) => op.op === 'todo.upsert')).toBe(false);
      tx.apply(ops);
      expect(tx.getTodo('todo')).toBeUndefined();
      const frame = turnOps('t1', tx.getItems()).steps[0]!.frames.find((value) => value.kind === 'tool' && value.toolCallId === toolCallId);
      expect(frame).toMatchObject({ kind: 'tool', state: isError ? 'error' : 'done' });
      expect(frame?.kind === 'tool' && frame.todoId).toBe('todos' in args ? 'todo' : undefined);
    }
  });

  it('emits an unanchored entity when the payload has no toolCallId', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');

    tx.apply(
      liveAdapter.mapInteractionRequested({
        id: 'q1',
        kind: 'question',
        payload: { questions: [{ question: 'Pick', options: [] }] },
        origin: { agentId: 'main', turnId: 3 },
      }),
    );
    expect(tx.getItems()).toHaveLength(0);
    const entity = tx.getInteraction('q1');
    expect(entity).toMatchObject({ interactionKind: 'question', state: 'pending' });
    expect(entity?.toolCallId).toBeUndefined();
    expect(tx.listPendingInteractions()).toEqual(['q1']);

    tx.apply(liveAdapter.mapInteractionResolved('q1', null));
    expect(tx.getInteraction('q1')).toMatchObject({ state: 'dismissed' });
    expect(tx.listPendingInteractions()).toEqual([]);
  });

  it('restores question request time and identity from durable facts without inventing missing time', () => {
    const createdAt = Date.parse('2026-01-01T00:00:01.000Z');
    const payload = { questions: [{ question: 'Pick', options: [{ label: 'Appendix' }] }] };
    const response = { answers: { q_0: { kind: 'other', text: 'Read the complete appendix.' } } };
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const live = new AgentTranscript('main');
    live.apply(liveAdapter.mapInteractionRequested({ id: 'question-time', kind: 'question', payload,
      origin: { agentId: 'main' }, createdAt,
    }));
    live.apply(liveAdapter.mapInteractionResolved('question-time', response));
    const replay = (time: number | undefined, request: unknown = payload) => {
      const transcript = new AgentTranscript('main');
      const adapter = new TranscriptWireAdapter('main');
      const reducer = new TranscriptFactReducer(transcript);
      reducer.apply(adapter.add({ type: 'interaction.request', id: 'question-time', kind: 'question',
        origin: { agentId: 'main' }, request, time,
      }));
      reducer.apply(adapter.add({ type: 'interaction.resolved', id: 'question-time', response, time: createdAt + 500 }));
      return transcript.getInteraction('question-time');
    };
    const requestOf = (interaction: ReturnType<AgentTranscript['getInteraction']>) => interaction?.request as Record<string, unknown>;
    expect(requestOf(replay(createdAt))['created_at']).toBe(requestOf(live.getInteraction('question-time'))['created_at']);
    expect(replay(createdAt)).toMatchObject({ interactionId: 'question-time', state: 'answered', origin: { agentId: 'main' }, response });
    expect(requestOf(replay(createdAt, { ...payload, created_at: '2026-01-01T00:00:00.000Z' }))['created_at']).toBe('2026-01-01T00:00:00.000Z');
    expect(requestOf(replay(createdAt, { ...payload, createdAt: '2026-01-01T00:00:00.000Z' }))['created_at']).toBe('2026-01-01T00:00:00.000Z');
    expect(requestOf(replay(createdAt))).toMatchObject({ question_id: 'question-time',
      questions: [{ id: 'q_0', question: 'Pick', options: [{ id: 'opt_0_0', label: 'Appendix' }] }],
    });
    expect(requestOf(replay(undefined))['created_at']).toBeUndefined();
  });

  it('projects prompt submitted/completed/aborted/steered as global queue entities', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(
      ev({
        type: 'prompt.submitted',
        promptId: 'p1',
        userMessageId: 'm1',
        status: 'running',
        content: [{ type: 'text', text: 'first' }],
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    feed(
      ev({
        type: 'prompt.submitted',
        promptId: 'p2',
        userMessageId: 'm2',
        status: 'queued',
        content: [{ type: 'text', text: 'second' }],
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
    );
    expect(tx.getPrompt('p1')).toMatchObject({ status: 'running', userMessageId: 'm1' });
    expect(tx.getPrompt('p2')).toMatchObject({ status: 'queued' });

    feed(ev({ type: 'prompt.started', promptId: 'p2' }));
    expect(tx.getPrompt('p2')).toMatchObject({
      status: 'running',
      userMessageId: 'm2',
      content: [{ type: 'text', text: 'second' }],
      createdAt: '2026-01-01T00:00:01.000Z',
    });

    feed(
      ev({
        type: 'prompt.steered',
        activePromptId: 'p1',
        promptIds: ['p2'],
        content: [
          { type: 'text', text: 'first' },
          { type: 'text', text: 'second' },
        ],
        steeredAt: '2026-01-01T00:00:02.000Z',
      }),
    );
    expect(tx.getPrompt('p1')).toMatchObject({
      status: 'running',
      steeredAt: '2026-01-01T00:00:02.000Z',
      content: [
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second' },
      ],
    });
    expect(tx.getPrompt('p2')).toMatchObject({
      status: 'completed',
      userMessageId: 'm2',
      steeredAt: '2026-01-01T00:00:02.000Z',
      finishedAt: '2026-01-01T00:00:02.000Z',
    });

    feed(
      ev({
        type: 'prompt.completed',
        promptId: 'p1',
        finishedAt: '2026-01-01T00:00:10.000Z',
        reason: 'completed',
      }),
    );
    expect(tx.getPrompt('p1')).toMatchObject({
      status: 'completed',
      finishedAt: '2026-01-01T00:00:10.000Z',
      content: [
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second' },
      ],
    });

    feed(ev({ type: 'prompt.aborted', promptId: 'p3', abortedAt: '2026-01-01T00:00:03.000Z' }));
    expect(tx.getPrompt('p3')).toEqual({
      promptId: 'p3',
      status: 'aborted',
      createdAt: '2026-01-01T00:00:03.000Z',
      finishedAt: '2026-01-01T00:00:03.000Z',
    });
    feed(
      ev({
        type: 'prompt.completed',
        promptId: 'p4',
        finishedAt: '2026-01-01T00:00:04.000Z',
        reason: 'failed',
      }),
    );
    expect(tx.getPrompt('p4')).toEqual({
      promptId: 'p4',
      status: 'failed',
      createdAt: '2026-01-01T00:00:04.000Z',
      finishedAt: '2026-01-01T00:00:04.000Z',
    });
  });

  it('settles prompts from the durable outcome receipt', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    tx.apply(liveAdapter.map(ev({ type: 'prompt.outcome_committed', time: Date.parse('2026-01-01T00:00:01.000Z'), terminal: { promptId: 'p-outcome', state: 'cancelled' } })));
    expect(tx.getPrompt('p-outcome')).toMatchObject({ status: 'aborted', finishedAt: '2026-01-01T00:00:01.000Z' });
    tx.apply(liveAdapter.map(ev({ type: 'prompt.outcome_committed', time: Date.parse('2026-01-01T00:00:02.000Z'), terminal: { promptId: 'p-outcome-blocked', state: 'blocked' } })));
    expect(tx.getPrompt('p-outcome-blocked')).toMatchObject({ status: 'blocked', finishedAt: '2026-01-01T00:00:02.000Z' });
  });

  it('projects prompt moves as queue positions and preserves before-start aborts', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    for (const [index, promptId] of ['p1', 'p2', 'p3'].entries()) {
      feed(
        ev({
          type: 'prompt.submitted',
          promptId,
          userMessageId: `m${index + 1}`,
          status: 'queued',
          content: [{ type: 'text', text: promptId }],
          createdAt: `2026-01-01T00:00:0${index}.000Z`,
        }),
      );
      feed(ev({
        type: 'prompt.queued',
        promptId,
        content: [{ type: 'text', text: promptId }],
        queueLength: index + 1,
      }));
    }
    feed(ev({
      type: 'prompt.moved',
      promptId: 'p3',
      targetIndex: 0,
      queuedPromptIds: ['p3', 'p1', 'p2'],
      movedAt: '2026-01-01T00:00:04.000Z',
    }));

    expect(tx.getPrompt('p3')).toMatchObject({ status: 'queued', queuePosition: 0 });
    expect(tx.getPrompt('p1')).toMatchObject({ status: 'queued', queuePosition: 1 });
    expect(tx.getPrompt('p2')).toMatchObject({ status: 'queued', queuePosition: 2 });

    feed(ev({
      type: 'prompt.aborted',
      promptId: 'p2',
      abortedAt: '2026-01-01T00:00:05.000Z',
      beforeStart: true,
    }));
    expect(tx.getPrompt('p2')).toMatchObject({ status: 'aborted', abortedBeforeStart: true });
  });

  it('projects prompt.steered media content to the wire shape (no daemon ref or path leak)', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(
      ev({
        type: 'prompt.steered',
        activePromptId: 'p1',
        promptIds: ['p2'],
        content: [
          { type: 'text', text: 'look at this' },
          {
            type: 'image_url',
            imageUrl: { url: 'kimi-file://f_img1?path=%2Fabs%2Fsession%2Fmedia%2Ff_img1.png' },
          },
        ],
        steeredAt: '2026-01-01T00:00:02.000Z',
      }),
    );

    const prompt = tx.getPrompt('p1');
    expect(prompt?.content).toEqual([
      { type: 'text', text: 'look at this' },
      { type: 'image', source: { kind: 'session_media', file_id: 'f_img1' } },
    ]);
  });

  it('keeps an active scheduled prompt running with its own content when steered', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const cronContent = [{ type: 'text' as const, text: '<cron-fire jobId="job-1"><prompt>Scheduled task text</prompt></cron-fire>' }];
    tx.apply(
      liveAdapter.seedPrompt({
        promptId: 'cron-1',
        userMessageId: 'cron-1',
        originKind: 'cron_job',
        originDeliveryMode: 'idle',
        status: 'queued',
        queuePosition: 0,
        content: cronContent,
        createdAt: '2026-01-01T00:00:00.000Z',
      }),
    );
    tx.apply(
      liveAdapter.seedPrompt({
        promptId: 'steer-1',
        userMessageId: 'steer-1',
        status: 'queued',
        steerAccepted: true,
        queuePosition: 1,
        content: [{ type: 'text', text: 'Send now text' }],
        createdAt: '2026-01-01T00:00:01.000Z',
      }),
    );
    tx.apply(
      liveAdapter.map(
        ev({
          type: 'prompt.steered',
          activePromptId: 'cron-1',
          promptIds: ['steer-1'],
          content: [{ type: 'text', text: 'Send now text' }],
          steeredAt: '2026-01-01T00:00:02.000Z',
        }),
      ),
    );
    expect(tx.getPrompt('cron-1')).toMatchObject({
      originKind: 'cron_job',
      status: 'running',
      queuePosition: undefined,
      content: cronContent,
    });
    expect(tx.getPrompt('steer-1')).toMatchObject({
      status: 'completed',
      steeredAt: '2026-01-01T00:00:02.000Z',
    });
  });

  it('folds blocked turn endings into failed (engine wire contract)', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    tx.apply(liveAdapter.map(ev({ type: 'turn.started', turnId: 0, origin: { kind: 'user' } })));
    tx.apply(liveAdapter.map(ev({ type: 'turn.ended', turnId: 0, reason: 'blocked' })));
    expect(turnOps('t0', tx.getItems()).state).toBe('failed');
  });

  it('maps cron / task origins onto the turn header', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(
      ev({
        type: 'turn.started',
        turnId: 1,
        origin: { kind: 'cron_job', jobId: 'job-9', cron: '* * * * *' },
      }),
    );
    feed(
      ev({
        type: 'turn.started',
        turnId: 2,
        origin: { kind: 'task', taskId: 'bash-1', status: 'completed', notificationId: 'n1' },
      }),
    );

    expect(turnOps('t1', tx.getItems()).origin).toEqual({
      kind: 'cron',
      taskId: 'job-9',
      payload: { kind: 'cron_job', jobId: 'job-9', cron: '* * * * *' },
    });
    expect(turnOps('t2', tx.getItems()).origin).toEqual({
      kind: 'task',
      taskId: 'bash-1',
      payload: { kind: 'task', taskId: 'bash-1', status: 'completed', notificationId: 'n1' },
    });
  });

  it('treats subagent.started/failed/suspended within the running→failed vocabulary', () => {
    const liveAdapter = new AgentTranscriptLiveAdapter('main');
    const tx = new AgentTranscript('main');
    const feed = (event: LiveAdapterBusEvent): void => void tx.apply(liveAdapter.map(event));

    feed(ev({ type: 'subagent.started', time: 1_700_000_001_000, subagentId: 'agent-1' }));
    expect(tx.getTask('agent-1')).toMatchObject({
      kind: 'subagent',
      state: 'running',
      startedAt: '2023-11-14T22:13:21.000Z',
    });
    feed(ev({ type: 'subagent.suspended', time: 1_700_000_002_000, subagentId: 'agent-1', reason: 'approval' }));
    expect(tx.getTask('agent-1')).toMatchObject({
      state: 'running',
      stateReason: 'approval',
      startedAt: '2023-11-14T22:13:21.000Z',
    });
    feed(ev({ type: 'subagent.failed', time: 1_700_000_004_000, subagentId: 'agent-1', error: 'boom' }));
    expect(tx.getTask('agent-1')).toMatchObject({
      state: 'failed',
      error: 'boom',
      startedAt: '2023-11-14T22:13:21.000Z',
      endedAt: '2023-11-14T22:13:24.000Z',
    });

    feed(
      ev({
        type: 'subagent.failed',
        time: 1_700_000_005_000,
        subagentId: 'agent-3',
        error: 'terminated',
      }),
    );
    expect(tx.getTask('agent-3')).toMatchObject({
      state: 'killed',
      error: undefined,
      stateReason: 'terminated',
      endedAt: '2023-11-14T22:13:25.000Z',
    });

    feed(
      ev({
        type: 'subagent.completed',
        subagentId: 'agent-2',
        resultSummary: 'found 3 files',
        usage: { inputOther: 10, output: 5, inputCacheRead: 2, inputCacheCreation: 1 },
      }),
    );
    expect(tx.getTask('agent-2')).toMatchObject({
      state: 'completed',
      resultSummary: 'found 3 files',
      usage: { inputOther: 10, output: 5, inputCacheRead: 2, inputCacheCreation: 1 },
    });
  });
});

describe('AgentTranscript transcript task vocabulary', () => {
  it('documents the task states used by the liveAdapter', () => {
    const states: Array<TranscriptTask['state']> = [
      'running',
      'completed',
      'failed',
      'timed_out',
      'killed',
      'lost',
    ];
    expect(states).toHaveLength(6);
  });
});

it('preserves subagent task effort and provenance through live spawn and attach seed', () => {
  const facts = { model: 'vendor-model', thinkingEffort: 'high', thinkingEffortExplicit: true, executorId: 'example-acp', executorProtocol: 'acp-v1' };
  const adapter = new AgentTranscriptLiveAdapter('main');
  const spawned = adapter.map(ev({ type: 'subagent.spawned', time: 1, subagentId: 'child', subagentName: 'worker', parentToolCallId: 'call', runInBackground: true, taskId: 'task', ...facts }));
  expect(spawned.find(op => op.op === 'task.upsert')).toMatchObject({ task: facts });
  const seeded = new AgentTranscriptLiveAdapter('main').seedSubagentTask({ taskId: 'task', agentId: 'child', description: 'work', status: 'running', detached: true, startedAt: 1, ...facts });
  expect(seeded.find(op => op.op === 'task.upsert')).toMatchObject({ task: facts });
});

it('normalizes empty parentToolCallId on subagent.spawned and preserves description on empty task updates', () => {
  const adapter = new AgentTranscriptLiveAdapter('main');
  const tx = new AgentTranscript('main');
  const feed = (event: LiveAdapterBusEvent): void => void tx.apply(adapter.map(event));

  feed(ev({
    type: 'task.started',
    time: 100,
    info: {
      taskId: 'task-manual-1',
      kind: 'agent',
      agentId: 'child-1',
      profile: 'implementer',
      description: 'Audit auth flow',
      status: 'running',
      detached: true,
      startedAt: 100,
      endedAt: null,
    },
  }));
  feed(ev({
    type: 'subagent.spawned',
    time: 101,
    subagentId: 'child-1',
    subagentName: 'implementer',
    parentToolCallId: '',
    runInBackground: true,
    taskId: 'task-manual-1',
  }));
  feed(ev({
    type: 'task.terminated',
    time: 200,
    info: {
      taskId: 'task-manual-1',
      kind: 'agent',
      agentId: 'child-1',
      profile: 'implementer',
      description: '',
      status: 'completed',
      detached: true,
      startedAt: 100,
      endedAt: 200,
    },
  }));
  expect(tx.getTask('task-manual-1')).toMatchObject({
    parentToolCallId: undefined,
    description: 'Audit auth flow',
    state: 'completed',
  });
});

it('adopts persisted step and existing toolFrame on mid-turn tool.call.started without duplicating or regressing settled tools', () => {
  const tx = new AgentTranscript('main');
  tx.apply([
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
        input: { path: 'active-release.json' },
        output: 'ok',
      },
    },
  ]);
  const live = new AgentTranscriptLiveAdapter('main', {
    turn: (turnId: string) => tx.getTurn(turnId),
    turnDetails: (turnId: string) => {
      const item = tx.getItems().find((entry) => entry.kind === 'turn' && entry.turnId === turnId);
      return item?.kind === 'turn' ? item : undefined;
    },
    toolFrame: (toolCallId: string) => {
      for (const item of tx.getItems()) {
        if (item.kind !== 'turn') continue;
        for (const step of item.steps) {
          for (const frame of step.frames) {
            if (frame.kind === 'tool' && frame.toolCallId === toolCallId) {
              return { turnId: item.turnId, stepId: step.stepId, frame };
            }
          }
        }
      }
      return undefined;
    },
  });
  const ops = live.map(ev({
    type: 'tool.call.started',
    turnId: 1,
    toolCallId: 'call-1',
    name: 'Read',
    args: { path: 'active-release.json' },
    time: 2000,
  }));
  tx.apply(ops);
  const turn = tx.getItems().find((entry) => entry.kind === 'turn' && entry.turnId === 't1');
  expect(turn?.kind).toBe('turn');
  expect(turn?.kind === 'turn' ? turn.steps.map((s) => s.stepId) : []).toEqual(['step-uuid-1']);
  const toolFrames = turn?.kind === 'turn'
    ? turn.steps.flatMap((s) => s.frames.filter((f) => f.kind === 'tool'))
    : [];
  expect(toolFrames).toHaveLength(1);
  expect(toolFrames[0]).toMatchObject({ frameId: 'step-uuid-1.call-1', state: 'done', output: 'ok' });
});
