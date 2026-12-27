import { appendFile as appendFixtureFile, mkdtemp, mkdir, rm, writeFile as writeFixtureFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { channel } from 'node:diagnostics_channel';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { NOTE_SECTIONS } from '@kiki/agent-core-v2/session/todo/todoNotes';
import { RESOURCE_DEFAULTS } from '@kiki/agent-core-v2/_base/node/resourceDefaults';
import { IAgentScopeContext } from '@kiki/agent-core-v2/agent/scopeContext/scopeContext';
import { IAppendLogStore } from '@kiki/agent-core-v2/persistence/interface/appendLogStore';
import { HistoryReadLane } from '../../src/services/transcript/historyReadLane';
import * as logicalWire from '../../src/services/history/logicalWireRead';

import {
  IAgentActivityView,
  IAgentFullCompactionService,
  IAgentLifecycleService,
  IAgentLoopService,
  IAgentPromptService,
  IAgentTaskService,
  IEventBus,
  IEventService,
  ISessionActivityView,
  ISessionContext,
  ISessionIndex,
  ISessionInteractionService,
  ISessionStateService,
  ISessionMetadata,
  IQueryStore,
  ISessionLifecycleService,
  ISessionManager,
  IWorkspaceInstanceManager,
  IWireService,
  LifecycleScope,
  SessionInteractionService,
  StateRegistry,
  type Event2,
  type ISessionScopeHandle,
  type Scope,
} from '@kiki/agent-core-v2';
import {
  AgentTranscript,
  AgentTranscriptDraft,
  TranscriptFactReducer,
  TranscriptStore,
  TranscriptWireAdapter,
  applyContentSegment,
  compareTurnIds,
  jsonBytes,
  transcriptResponseSchema,
  transcriptResetPayloadSchema,
  type AgentTranscriptSnapshot,
  type InteractionUpsertOp,
  type TranscriptChangeEvent,
  type TranscriptFrame,
  type TranscriptOperation,
  type TranscriptTask,
  type TranscriptTurn,
  type TranscriptWireAdapterCheckpoint,
} from '@kiki/transcript';
import { describe, expect, it, vi } from 'vitest';

import { descriptorFromMeta, streamWireRecords, type LiveAdapterBusEvent } from '@kiki/transcript-live';

import {
  TranscriptService,
  type TranscriptServiceDeps,
  snapshotToOps,
  TRANSCRIPT_OPS_JOURNAL_CAPACITY,
} from '../../src/services/transcript/transcriptService';
import {
  DEFAULT_TRANSCRIPT_MEMORY_CONFIG,
  defaultDetailCacheBudgetBytes,
  SHARED_POINTER_CAGE_DETAIL_CACHE_BYTES,
  TranscriptMemoryConfigSchema,
} from '../../src/services/transcript/configSection';
import { readWireRecordsBounded } from '../../src/services/transcript/boundedWireScan';
import { HistoryNavigation } from '../../src/services/history/historyNavigation';
import { RESIDENCY_MAINTENANCE_MAX_CONCURRENT } from '../../src/services/transcript/residencyMaintenance';
import { HistoryNavigationDb } from '../../src/services/history/historyNavigationDb';
import { HistoryLocatorStore } from '../../src/services/history/historyLocatorStore';
import { CanonicalEntityPreparingError } from '../../src/services/history/historyCanonicalReader';
import { registerTranscriptRoutes } from '../../src/routes/transcript';
import { readColdSessionViewBaseline, readSessionViewCanonicalEntity, readSessionViewTranscriptContent, readSessionViewTranscriptDetail, readSessionViewTranscriptDetails, readSessionViewTranscriptPage, resolveFreshTailResetBaseline } from '../../src/transport/klient/sessionViewReads';
import { SessionEventBroadcaster, type BroadcastTarget } from '../../src/transport/ws/v1/sessionEventBroadcaster';
import { timeSessionViewPhase } from '../../src/transport/klient/sessionViewTiming';
import { FullCompactionBegin, FullCompactionComplete } from '@kiki/agent-core-v2/agent/fullCompaction/compactionOps';
import { ContextApplyCompaction } from '@kiki/agent-core-v2/agent/contextMemory/contextEvents';
import { TestInstantiationService } from '../../../agent-core-v2/src/_base/di/test';
import { SyncDescriptor } from '../../../agent-core-v2/src/_base/di/descriptors';
import { resetUnexpectedErrorHandler, setUnexpectedErrorHandler } from '../../../agent-core-v2/src/_base/errors/unexpectedError';
import { InMemoryStorageService } from '../../../agent-core-v2/src/persistence/backends/memory/inMemoryStorageService';
import { FileStorageService } from '../../../agent-core-v2/src/persistence/backends/node-fs/fileStorageService';
import { AppendLogStore } from '../../../agent-core-v2/src/persistence/backends/node-fs/appendLogStore';
import { noopTelemetryService } from '../../../agent-core-v2/src/app/telemetry/telemetry';
import { noopLogger, recordingWireLog, registerTestAgentWire, stubAgentScopeContext, stubAgentWire } from '../../../agent-core-v2/test/wire/stubs';
import { WIRE_TRANSCRIPT_RECEIPT_KEY, digestWireBytes, parseWireTranscriptReceipt } from '../../../agent-core-v2/src/wire/transcriptReceipt';
import * as transcriptReceipt from '../../../agent-core-v2/src/wire/transcriptReceipt';

vi.mock('node:fs/promises', { spy: true });

async function sealFixtureWire(path: string): Promise<void> {
  const digest = await digestWireBytes(createReadStream(path));
  const wire = { size: digest.size, sha256: digest.sha256 };
  await writeFixtureFile(join(dirname(path), WIRE_TRANSCRIPT_RECEIPT_KEY), JSON.stringify({
    format: 1, epoch: 'verified-test-fixture', state: 'sealed', trusted: true, wire,
  }));
}

async function writeFile(path: string, content: string | Uint8Array): Promise<void> {
  await writeFixtureFile(path, content);
  if (path.endsWith('wire.jsonl')) await sealFixtureWire(path);
}

async function appendFile(path: string, content: string | Uint8Array): Promise<void> {
  await appendFixtureFile(path, content);
  if (path.endsWith('wire.jsonl')) await sealFixtureWire(path);
}

function ev(payload: Record<string, unknown>): LiveAdapterBusEvent {
  return payload as unknown as LiveAdapterBusEvent;
}

function measuredReader(metrics: { reads: number; bytes: number }): NonNullable<
  TranscriptServiceDeps['toolCallCountReader']
> {
  return async (wirePath, fileSize, options) =>
    readWireRecordsBounded(wirePath, fileSize, {
      ...options,
      onRead: (bytes) => {
        metrics.reads += 1;
        metrics.bytes += bytes;
        options.onRead?.(bytes);
      },
    });
}

class TestSessionStateService extends StateRegistry implements ISessionStateService {
  declare readonly _serviceBrand: undefined;
}

function coldCore(): Scope {
  return {
    accessor: {
      get: (token: unknown) => {
        if (token === ISessionManager) return { get: () => undefined, list: () => [] };
        if (token === IWorkspaceInstanceManager) {
          return { list: () => [], onDidChange: () => ({ dispose: () => undefined }) };
        }
        if (token === ISessionIndex) return { get: async () => ({ workspaceId: 'ws' }) };
        return undefined;
      },
    },
  } as unknown as Scope;
}

function turnOps(turnId: string, items: ReturnType<AgentTranscript['getItems']>): TranscriptTurn {
  const turn = items.find(
    (item): item is TranscriptTurn => item.kind === 'turn' && item.turnId === turnId,
  );
  if (turn === undefined) throw new Error(`turn ${turnId} not found`);
  return turn;
}

describe('transcript memory config', () => {
  it('exposes only the resident and detail cache limits consumed by TranscriptService', () => {
    expect(DEFAULT_TRANSCRIPT_MEMORY_CONFIG).toEqual({
      tailTurns: 20,
      maxAgentBytes: 16 << 20,
      maxDetailCacheBytes: RESOURCE_DEFAULTS.workerHeapMb * 1024 * 1024,
    });
    expect(defaultDetailCacheBudgetBytes(true)).toBe(SHARED_POINTER_CAGE_DETAIL_CACHE_BYTES);
    expect(defaultDetailCacheBudgetBytes(false)).toBe(RESOURCE_DEFAULTS.workerHeapMb * 1024 * 1024);
    expect(TranscriptMemoryConfigSchema.parse(DEFAULT_TRANSCRIPT_MEMORY_CONFIG)).toEqual(
      DEFAULT_TRANSCRIPT_MEMORY_CONFIG,
    );
    expect(TranscriptMemoryConfigSchema.parse({ maxDetailCacheBytes: 0 })).toEqual({ maxDetailCacheBytes: 0 });
    expect(TranscriptMemoryConfigSchema.parse({ maxDetailCacheBytes: Number.MAX_SAFE_INTEGER })).toEqual({ maxDetailCacheBytes: Number.MAX_SAFE_INTEGER });
    for (const maxDetailCacheBytes of [-1, 0.5, Number.POSITIVE_INFINITY, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(TranscriptMemoryConfigSchema.safeParse({ maxDetailCacheBytes }).success).toBe(false);
    }
    for (const field of [
      'maxSessionBytes',
      'maxTotalBytes',
      'opsMaxBatches',
      'opsMaxAgentBytes',
      'opsMaxSessionBytes',
      'opsMaxTotalBytes',
    ]) {
      expect(
        TranscriptMemoryConfigSchema.safeParse({
          ...DEFAULT_TRANSCRIPT_MEMORY_CONFIG,
          [field]: 1,
        }).success,
      ).toBe(false);
    }
  });
});

describe('TranscriptService projection', () => {
  it('projects persisted births identically for live and closed cold rosters without legacy backfill', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agent-birth-'));
    const meta = { agents: { child: { type: 'sub' as const, createdAt: 1234 }, legacy: { type: 'sub' as const } } };
    await mkdir(join(home, 'sessions', 'ws', 's1'), { recursive: true });
    await writeFile(join(home, 'sessions', 'ws', 's1', 'state.json'), JSON.stringify(meta));
    const service = new TranscriptService({ core: coldCore(), homeDir: home });
    try {
      const cold = await service.readColdRoster('s1');
      expect(cold).toEqual(Object.entries(meta.agents).map(([id, agent]) => descriptorFromMeta(id, agent)));
      expect(cold?.find((agent) => agent.agentId === 'child')?.createdAt).toBe(new Date(1234).toISOString());
      expect(cold?.find((agent) => agent.agentId === 'legacy')?.createdAt).toBeUndefined();
      cold?.push({ agentId: 'caller-added', type: 'sub' });
      expect(await service.readColdRoster('s1')).toHaveLength(2);
      await writeFile(join(home, 'sessions', 'ws', 's1', 'state.json'), JSON.stringify({ agents: { ...meta.agents, later: { type: 'sub' } } }));
      expect((await service.readColdRoster('s1'))?.map((agent) => agent.agentId)).toEqual(['child', 'legacy', 'later']);
    } finally {
      service.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });
  it('snapshotToOps anchors standalone items so backfill keeps history order against live turns', () => {
    const snapshot: AgentTranscriptSnapshot = {
      interactions: [],
      attachments: [],
      todos: [],
      prompts: [],
      items: [
        {
          kind: 'turn',
          turnId: 't0',
          ordinal: 0,
          state: 'completed',
          origin: { kind: 'user' },
          prompt: 'one',
          steps: [],
        },
        { kind: 'marker', markerId: 'm1', marker: 'skill' },
        {
          kind: 'turn',
          turnId: 't1',
          ordinal: 1,
          state: 'completed',
          origin: { kind: 'user' },
          prompt: 'two',
          steps: [],
        },
        { kind: 'taskref', refId: 'r1', taskId: 'bash-1' },
      ],
      tasks: [],
      meta: {},
    };
    const ops = snapshotToOps(snapshot);
    expect(ops.find((op) => op.op === 'marker.upsert')).toMatchObject({ beforeTurn: 1 });
    expect(ops.find((op) => op.op === 'taskref.upsert')).toMatchObject({ beforeTurn: 2 });

    const tx = new AgentTranscript('main');
    tx.apply([
      {
        op: 'turn.upsert',
        turn: { kind: 'turn', turnId: 't2', ordinal: 2, state: 'running', origin: { kind: 'user' } },
      },
    ]);
    tx.apply(ops);
    expect(
      tx.getItems().map((item) => {
        if (item.kind === 'turn') return item.turnId;
        if (item.kind === 'marker') return item.markerId;
        return item.refId;
      }),
    ).toEqual(['t0', 'm1', 't1', 'r1', 't2']);
  });

  it('snapshotToOps flattens attachment entities so backfilled attachmentIds never dangle', () => {
    const snapshot: AgentTranscriptSnapshot = {
      interactions: [],
      attachments: [
        {
          attachmentId: 'att_1',
          mediaType: 'image/*',
          name: 'shot.png',
          source: { kind: 'file', fileId: 'file_1' },
        },
      ],
      todos: [],
      prompts: [],
      items: [
        {
          kind: 'turn',
          turnId: 't0',
          ordinal: 0,
          state: 'completed',
          origin: { kind: 'user' },
          prompt: 'what is this?',
          attachmentIds: ['att_1'],
          steps: [],
        },
      ],
      tasks: [],
      meta: {},
    };

    const ops = snapshotToOps(snapshot);
    expect(ops.filter((op) => op.op === 'attachment.upsert')).toEqual([
      { op: 'attachment.upsert', attachment: snapshot.attachments[0] },
    ]);

    const tx = new AgentTranscript('main');
    tx.apply(ops);
    expect(tx.getAttachment('att_1')).toEqual(snapshot.attachments[0]);
    expect(turnOps('t0', tx.getItems()).attachmentIds).toEqual(['att_1']);
  });

  it('readColdSnapshot answers empty for path-hostile agent ids without touching disk', async () => {
    const service = new TranscriptService({
      homeDir: '/nonexistent-home',
      core: {
        accessor: {
          get: (token: unknown) => {
            if (token === ISessionManager) {
              return { get: () => undefined, list: () => [] };
            }
            if (token === IWorkspaceInstanceManager) {
              return { list: () => [], onDidChange: () => ({ dispose: () => undefined }) };
            }
            if (token === ISessionIndex) return { get: async () => ({ workspaceId: 'ws' }) };
            return undefined;
          },
        },
      } as unknown as Scope,
    });
    for (const hostile of ['../../main', '..', 'a/b', 'a\\b']) {
      const snapshot = await service.readColdSnapshot('s1', hostile);
      expect(snapshot?.items).toEqual([]);
    }
  });

  it.each([1, 2])('checks the sealed format-%s wire size and final newline, and the format-1 digest', async (format) => {
    const home = await mkdtemp(join(tmpdir(), `transcript-receipt-${format}-`));
    const service = new TranscriptService({ homeDir: home, core: coldCore() });
    const verify = async (path: string) => (service as unknown as {
      verifyWireReceipt(path: string, info: unknown, signal: AbortSignal): Promise<boolean>;
    }).verifyWireReceipt(path, await fsPromises.stat(path), new AbortController().signal);
    try {
      const path = join(home, 'wire.jsonl');
      for (const length of [0, 1, 200_000]) {
        const bytes = length === 0 ? Buffer.alloc(0) : Buffer.from(`${JSON.stringify({ type: 'metadata', protocol_version: '1.8' })}\n${
          JSON.stringify({ type: 'context.append_message', text: '中'.repeat(length) })}\n`);
        const wire = format === 1
          ? { size: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') }
          : { size: bytes.byteLength };
        await writeFixtureFile(path, bytes);
        await writeFixtureFile(join(home, WIRE_TRANSCRIPT_RECEIPT_KEY), JSON.stringify({
          format, epoch: `example-${length}`, trusted: true, state: 'sealed', wire,
        }));
        expect(await verify(path)).toBe(length > 0);
        if (length === 0) continue;
        await writeFixtureFile(path, bytes.subarray(0, bytes.byteLength - 2));
        expect(await verify(path)).toBe(false);
        await writeFixtureFile(path, Buffer.concat([bytes, Buffer.from('{}\n')]));
        expect(await verify(path)).toBe(false);
        const changed = Buffer.from(bytes);
        Buffer.from('文').copy(changed, changed.indexOf('中'));
        await writeFixtureFile(path, changed);
        expect(await verify(path)).toBe(format === 2);
        await writeFixtureFile(path, bytes.subarray(0, bytes.length - 1));
        expect(await verify(path)).toBe(false);
        bytes[bytes.length - 1] = 0x20;
        await writeFixtureFile(path, bytes);
        expect(await verify(path)).toBe(false);
      }
    } finally {
      service.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('bounded cold snapshots expose the wire record fence and readable prefix', async () => {
    const home = await mkdtemp(join(tmpdir(), 'transcript-cold-bounded-'));
    const service = new TranscriptService({ homeDir: home, core: coldCore() });
    try {
      const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
      await mkdir(wireDir, { recursive: true });
      const records = [
        {
          type: 'context.append_message', time: 1000,
          message: { role: 'user', content: [{ type: 'text', text: 'first bounded turn' }], origin: { kind: 'user' } },
        },
        {
          type: 'context.append_message', time: 2000,
          message: { role: 'user', content: [{ type: 'text', text: 'second bounded turn' }], origin: { kind: 'user' } },
        },
      ];
      const wirePath = join(wireDir, 'wire.jsonl');
      await writeFixtureFile(wirePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);

      const result = await service.readColdSnapshotBounded('s1', 'main', {
        maxBytes: 1 << 20, maxRecords: 1, chunkBytes: 1 << 20,
      });
      expect(result.complete).toBe(false);
      expect(result.incompleteReason).toBe('record_budget');
      expect(result.recordsRead).toBe(1);
      expect(result.snapshot?.items.some((item) =>
        item.kind === 'turn' && item.prompt === 'first bounded turn')).toBe(true);
    } finally {
      service.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('keeps two independently cropped media results in cold transcript frames', async () => {
    const home = await mkdtemp(join(tmpdir(), 'transcript-cold-media-'));
    const service = new TranscriptService({ homeDir: home, core: coldCore() });
    try {
      const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
      await mkdir(wireDir, { recursive: true });
      const path = 'C:\\work\\shots\\home.png';
      const crops = [
        { region: { x: 0, y: 0, width: 2, height: 2 }, hash: 'a'.repeat(64) },
        { region: { x: 2, y: 0, width: 2, height: 2 }, hash: 'b'.repeat(64) },
      ];
      const outputs = crops.map(({ hash }) => [
        { type: 'text', text: `<image path="${path}">` },
        { type: 'image_url', imageUrl: { url: `blobref:image/png;${hash}` } },
        { type: 'text', text: '</image>' },
      ]);
      const records = [
        {
          type: 'turn.prompt', turnId: 0, promptId: 'prompt-1',
          input: [{ type: 'text', text: 'view this' }], origin: { kind: 'user' }, time: 1000,
        },
        {
          type: 'context.append_loop_event',
          event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-1' }, time: 2000,
        },
        ...crops.flatMap(({ region }, index) => [
          {
            type: 'context.append_loop_event',
            event: {
              type: 'tool.call', turnId: 0, stepUuid: 'step-1', uuid: `part-tool-${index}`,
              toolCallId: `call-media-${index}`, name: 'ReadMediaFile', args: { path, region },
            },
            time: 3000 + index * 2000,
          },
          {
            type: 'context.append_loop_event',
            event: {
              type: 'tool.result', toolCallId: `call-media-${index}`,
              result: { output: outputs[index], isError: false },
            },
            time: 4000 + index * 2000,
          },
        ]),
      ];
      await writeFile(join(wireDir, 'wire.jsonl'), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);

      const snapshot = await service.readColdSnapshot('s1', 'main');
      const turn = snapshot?.items.find((item) => item.kind === 'turn');
      const frames = turn?.kind === 'turn'
        ? turn.steps.flatMap((step) => step.frames).filter((item) => item.kind === 'tool')
        : [];
      expect(frames).toEqual([
        expect.objectContaining({ kind: 'tool', name: 'ReadMediaFile', output: outputs[0] }),
        expect.objectContaining({ kind: 'tool', name: 'ReadMediaFile', output: outputs[1] }),
      ]);
    } finally {
      service.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('readColdSnapshot folds task/todo/goal/plan/interaction records into the cold snapshot', async () => {
    const home = await mkdtemp(join(tmpdir(), 'transcript-cold-facts-'));
    try {
      const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
      await mkdir(wireDir, { recursive: true });
      const records = [
        {
          type: 'context.append_message',
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'hi' }],
            toolCalls: [],
            origin: { kind: 'user' },
          },
          time: 1000,
        },
        {
          type: 'context.append_message',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'running' }],
            toolCalls: [{ type: 'function', id: 'call_1', name: 'Bash', arguments: '{"command":"ls"}' }],
          },
          time: 2000,
        },
        {
          type: 'tools.update_store',
          key: 'todo',
          value: [{ title: 'write tests', status: 'in_progress' }],
          time: 3000,
        },
        { type: 'goal.create', goalId: 'g1', objective: 'fix the bug', time: 4000 },
        { type: 'plan_mode.enter', id: 'plan-1', time: 5000 },
        {
          type: 'task.started',
          info: {
            taskId: 'task_1',
            kind: 'process',
            description: 'pnpm test',
            status: 'running',
            startedAt: 6000,
            endedAt: null,
          },
          time: 6000,
        },
        {
          type: 'task.terminated',
          info: {
            taskId: 'task_1',
            kind: 'process',
            description: 'pnpm test',
            status: 'completed',
            startedAt: 6000,
            endedAt: 9000,
          },
          outputTail: '42 passed',
          time: 9000,
        },
        {
          type: 'interaction.request',
          id: 'apr-1',
          kind: 'approval',
          toolCallId: 'call_1',
          request: { toolName: 'Bash' },
          time: 7000,
        },
        {
          type: 'interaction.resolved',
          id: 'apr-1',
          response: { decision: 'approved' },
          time: 8000,
        },
      ];
      await writeFile(join(wireDir, 'wire.jsonl'), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);

      const service = new TranscriptService({
        homeDir: home,
        core: {
          accessor: {
            get: (token: unknown) => {
              if (token === ISessionManager) return { get: () => undefined, list: () => [] };
              if (token === IWorkspaceInstanceManager) {
              return { list: () => [], onDidChange: () => ({ dispose: () => undefined }) };
            }
              if (token === ISessionIndex) return { get: async () => ({ workspaceId: 'ws' }) };
              return undefined;
            },
          },
        } as unknown as Scope,
      });
      const snapshot = await service.readColdSnapshot('s1', 'main');
      expect(snapshot).toBeDefined();

      expect(snapshot!.tasks).toMatchObject([
        {
          taskId: 'task_1',
          kind: 'shell',
          taskKind: 'process',
          state: 'completed',
          detached: true,
          description: 'pnpm test',
          agentId: undefined,
          outputTail: '42 passed',
          startedAt: new Date(6000).toISOString(),
          endedAt: new Date(9000).toISOString(),
        },
      ]);
      expect(snapshot!.todos).toEqual([
        {
          todoId: 'todo',
          items: [{ title: 'write tests', status: 'in_progress' }],
          updatedAt: new Date(3000).toISOString(),
        },
      ]);
      expect(snapshot!.meta.goal).toMatchObject({ objective: 'fix the bug', status: 'active' });
      expect(snapshot!.meta.modes).toEqual({ plan: {} });
      expect(snapshot!.interactions).toEqual([
        {
          interactionId: 'apr-1',
          interactionKind: 'approval',
          toolCallId: 'call_1',
          origin: undefined,
          anchor: { kind: 'tool_call', toolCallId: 'call_1' },
          state: 'approved',
          request: { toolName: 'Bash' },
          response: { decision: 'approved' },
        },
      ]);

      const standalone = snapshot!.items.filter((item) => item.kind !== 'turn');
      expect(standalone).toEqual([
        expect.objectContaining({
          kind: 'marker',
          marker: 'goal',
          markerId: 'wire:v2:goal.create:g1',
        }),
        expect.objectContaining({
          kind: 'marker',
          marker: 'plan.enter',
          markerId: 'wire:v2:plan_mode.enter:plan-1',
        }),
        expect.objectContaining({ kind: 'taskref', refId: 'ref-task_1', taskId: 'task_1' }),
      ]);
      service.dropSession('s1');
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });
});

describe('TranscriptService live integration', () => {
  async function readReleasedTurn(service: TranscriptService, agentId: string, turnId: string): Promise<TranscriptTurn> {
    const signal = AbortSignal.timeout(15_000);
    for (;;) {
      try {
        return await service.readCanonicalEntity('s1', agentId, { kind: 'turn', id: turnId }, signal) as TranscriptTurn;
      } catch (error) {
        if (!(error instanceof CanonicalEntityPreparingError)) throw error;
        signal.throwIfAborted();
      }
    }
  }

  class FakeBus {
    private readonly handlers = new Set<(event: Event2<any>) => void>();
    subscribe(cb: (event: Event2<any>) => void): { dispose: () => void } {
      this.handlers.add(cb);
      return { dispose: () => this.handlers.delete(cb) };
    }
    emit(event: Event2<any>): void {
      for (const cb of this.handlers) cb(event);
    }
  }

  interface FakeAgentHandle {
    readonly id: string;
    readonly bus: FakeBus;
    readonly accessor: { get: (token: unknown) => unknown };
  }

  class FakeAgents {
    constructor(private readonly sessionId = 's1') {}
    private readonly handles = new Map<string, FakeAgentHandle>();
    private readonly createHandlers = new Set<(handle: FakeAgentHandle) => void>();
    private readonly disposeHandlers = new Set<(agentId: string) => void>();
    list(): FakeAgentHandle[] {
      return [...this.handles.values()];
    }
    get(id: string): FakeAgentHandle | undefined {
      return this.handles.get(id);
    }
    onDidCreate(cb: (handle: FakeAgentHandle) => void): { dispose: () => void } {
      this.createHandlers.add(cb);
      return { dispose: () => this.createHandlers.delete(cb) };
    }
    onDidDispose(cb: (agentId: string) => void): { dispose: () => void } {
      this.disposeHandlers.add(cb);
      return { dispose: () => this.disposeHandlers.delete(cb) };
    }
    add(id: string, opts?: { loopStatus?: unknown; tasks?: readonly unknown[]; prompts?: { active?: unknown; pending?: readonly unknown[] }; wire?: IWireService; log?: IAppendLogStore; scope?: string }): FakeAgentHandle {
      const bus = new FakeBus();
      const scope = stubAgentScopeContext(opts?.scope ?? `sessions/ws/${this.sessionId}/agents/${id}`);
      const log = opts?.log ?? recordingWireLog([]);
      const handle: FakeAgentHandle = {
        id,
        bus,
        accessor: {
          get: (token: unknown) => {
            if (token === IEventBus) return bus;
            if (token === IWireService) return opts?.wire;
            if (token === IAgentScopeContext) return scope;
            if (token === IAppendLogStore) return log;
            if (token === IAgentLoopService) {
              return { status: () => opts?.loopStatus ?? { state: 'idle' } };
            }
            if (token === IAgentActivityView) {
              const status = opts?.loopStatus as
                | { state?: unknown; activeTurnId?: unknown }
                | undefined;
              const turnId =
                status?.state === 'running' && typeof status.activeTurnId === 'number'
                  ? status.activeTurnId
                  : undefined;
              return { state: () => ({ turn: turnId === undefined ? undefined : { turnId, step: 1 } }) };
            }
            if (token === IAgentTaskService) {
              return { list: () => opts?.tasks ?? [] };
            }
            if (token === IAgentPromptService) {
              return { list: () => ({ active: opts?.prompts?.active, pending: opts?.prompts?.pending ?? [] }) };
            }
            return undefined;
          },
        },
      };
      this.handles.set(id, handle);
      for (const cb of this.createHandlers) cb(handle);
      return handle;
    }
    remove(id: string): void {
      this.handles.delete(id);
      for (const cb of this.disposeHandlers) cb(id);
    }
  }

  function fakeSession(
    interactions: ISessionInteractionService,
    agents?: FakeAgents,
    rosterReady = Promise.resolve(),
    homeDir?: string,
  ): ISessionScopeHandle {
    return {
      accessor: {
        get: (token: unknown) => {
          if (token === ISessionContext && homeDir !== undefined) {
            const sessionDir = join(homeDir, 'sessions', 'ws', 's1');
            return { workspaceId: 'ws', sessionDir, ephemeral: false, scope: () => 'sessions/ws/s1' };
          }
          if (token === IAgentLifecycleService) {
            return (
              agents ?? {
                list: () => [],
                onDidCreate: () => ({ dispose: () => undefined }),
                onDidDispose: () => ({ dispose: () => undefined }),
              }
            );
          }
          if (token === ISessionInteractionService) return interactions;
          if (token === ISessionMetadata) return { ready: rosterReady, snapshot: () => ({ agents: {} }), read: async () => ({ agents: {} }) };
          if (token === ISessionActivityView) {
            return {
              state: () => ({ busy: false, executing: false, mainTurnActive: false, pendingInteraction: 'none' }),
              onDidChange: () => ({ dispose: () => undefined }),
            };
          }
          return undefined;
        },
      },
    } as unknown as ISessionScopeHandle;
  }

  const SHOT_PNG_UPLOAD = {
    type: 'image_url',
    imageUrl: { id: 'file_1' },
  };

  async function seedWireHome(
    attachment?: Record<string, unknown>,
    completed: boolean = attachment !== undefined,
  ): Promise<string> {
    const home = await mkdtemp(join(tmpdir(), 'transcript-overlay-'));
    const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
    await mkdir(wireDir, { recursive: true });
    const records: Record<string, unknown>[] = [
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        input:
          attachment === undefined
            ? [{ type: 'text', text: 'hi' }]
            : [{ type: 'text', text: 'what is this?' }, attachment],
        origin: { kind: 'user' },
        time: 1_000,
      },
    ];
    if (completed) {
      records.push({ type: 'turn.ended', turnId: 0, reason: 'completed', time: 2_000 });
    }
    await writeFile(join(wireDir, 'wire.jsonl'), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
    return home;
  }

  function fakeCoreWithAgents(interactions: ISessionInteractionService, agents: FakeAgents, rosterReady?: Promise<void>, homeDir?: string): Scope {
    const queryValues = new Map<string, unknown>();
    const queryStore = {
      get: async <T>(collection: string, key: string) => queryValues.get(`${collection}\0${key}`) as T | undefined,
      put: async <T>(collection: string, key: string, value: T) => {
        queryValues.set(`${collection}\0${key}`, structuredClone(value));
      },
      delete: async (collection: string, key: string) => {
        queryValues.delete(`${collection}\0${key}`);
      },
    } as unknown as IQueryStore;
    const coreEventBus = { subscribe: () => ({ dispose: () => undefined }) };
    const sessionLifecycle = {
      onDidCloseSession: () => ({ dispose: () => undefined }),
      onDidArchiveSession: () => ({ dispose: () => undefined }),
      onDidDeleteSession: () => ({ dispose: () => undefined }),
      get: (sid: string) => (sid === 's1' ? fakeSession(interactions, agents, rosterReady, homeDir) : undefined),
    };
    const handler = {
      id: 'ws',
      kind: 'program',
      accessor: {
        get: (t: unknown) => (t === ISessionLifecycleService ? sessionLifecycle : undefined),
      },
      dispose: () => undefined,
    };
    return {
      accessor: {
        get: (token: unknown) => {
          if (token === IEventService) return coreEventBus;
          if (token === ISessionManager) {
            return {
              get: sessionLifecycle.get,
              list: () => [sessionLifecycle.get('s1')],
              onDidCloseSession: sessionLifecycle.onDidCloseSession,
              onDidArchiveSession: sessionLifecycle.onDidArchiveSession,
              onDidDeleteSession: sessionLifecycle.onDidDeleteSession,
            };
          }
          if (token === IWorkspaceInstanceManager) {
            return {
              list: () => [{ program: { accessor: handler.accessor } }],
              onDidChange: () => ({ dispose: () => undefined }),
            };
          }
          if (token === ISessionIndex) return { get: async () => ({ workspaceId: 'ws' }) };
          if (token === IQueryStore) return queryStore;
          return undefined;
        },
      },
    } as unknown as Scope;
  }

  it('reads verified resident canonical tools and frames without a cold read or navigation preparation', async () => {
    const home = await seedWireHome();
    const agents = new FakeAgents();
    agents.add('main');
    const service = new TranscriptService({ homeDir: home,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents) });
    try {
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      const transcript = store.ensureAgent('main');
      transcript.apply([
        { op: 'turn.upsert', turn: { kind: 'turn', turnId: 't100', ordinal: 100, state: 'running', origin: { kind: 'user' } } },
        { op: 'step.upsert', turnId: 't100', step: { kind: 'step', stepId: 'resident-step', turnId: 't100', ordinal: 1, state: 'running' } },
        { op: 'frame.upsert', turnId: 't100', stepId: 'resident-step', frame: { kind: 'tool', frameId: 'resident-frame',
          toolCallId: 'resident-call', name: 'Example', state: 'running', input: { exact: true },
          display: { type: 'diff', content: 'complete' }, progress: { kind: 'progress', percent: 50 } } },
      ]);
      const cold = vi.spyOn(service, 'readColdSnapshot');
      const navigation = vi.fn(() => { throw new Error('navigation should not be called'); });
      service.setHistoryLocatorReader(navigation);
      const hit = await service.lookupToolCall('s1', 'main', 'resident-call');
      expect(hit).toEqual({ status: 'found', ...transcript.getToolCall('resident-call') });
      expect(await service.readCanonicalEntity('s1', 'main', { kind: 'frame', id: 'resident-frame', turnId: 't100', stepId: 'resident-step' }))
        .toBe(transcript.getToolCall('resident-call')?.frame);
      expect(await service.readCanonicalEntity('s1', 'main', { kind: 'turn', id: 't100' })).toBe(transcript.getTurn('t100'));
      expect(cold).not.toHaveBeenCalled();
      expect(navigation).not.toHaveBeenCalled();
      const coverage = vi.spyOn(service, 'verifyTranscriptLiveCoverage').mockResolvedValue(false);
      expect(await service.readCanonicalEntity('s1', 'main', { kind: 'frame', id: 'resident-frame', turnId: 't100', stepId: 'resident-step' }))
        .toBe(transcript.getToolCall('resident-call')?.frame);
      expect(coverage).not.toHaveBeenCalled();
      expect(navigation).not.toHaveBeenCalled();
      await expect(service.readCanonicalEntity('s1', 'main', { kind: 'turn', id: 't100' })).rejects.toThrow('navigation should not be called');
      expect(coverage).toHaveBeenCalledOnce();
      const cancelled = new AbortController(); cancelled.abort();
      await expect(service.lookupToolCall('s1', 'main', 'resident-call', cancelled.signal)).rejects.toMatchObject({ name: 'AbortError' });
    } finally { service.dispose(); await rm(home, { recursive: true, force: true }); }
  });

  it('carries independent working notes through live ops, validated pages and cold reconnect after restart', async () => {
    const home = await seedWireHome();
    const agents = new FakeAgents();
    const main = agents.add('main');
    const service = new TranscriptService({
      homeDir: home,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
    });
    const cold = new TranscriptService({ homeDir: home, core: coldCore() });
    try {
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      const child = agents.add('child-notes', { wire: stubAgentWire() });
      const events: { agentId: string; ops: readonly TranscriptOperation[] }[] = [];
      service.onSessionOps('s1', (event) => events.push(event));
      const notesFor = (agentId: string): Record<string, string> => ({ ...Object.fromEntries(NOTE_SECTIONS.map((section) => [section, `${agentId}:${section}:sentinel\nfull text`])), future_section: 'New field exact text' });
      for (const handle of [main, child]) {
        const notes = notesFor(handle.id);
        const notesMeta = { rev: 1, hash: `${handle.id}-hash`, writtenTurn: 0, writtenStep: 't0.1', coveredMessageId: 'msg-1', windowEpoch: 0 };
        const records = [
          { type: 'tools.update_store', key: 'todo_notes', value: { notes, notesMeta }, time: 4000 },
          { type: 'tools.update_store', key: 'todo', value: [{ title: `${handle.id} todo`, status: 'pending' }], time: 5000 },
        ];
        for (const record of records) handle.bus.emit(ev(record));
        const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', handle.id);
        await mkdir(wireDir, { recursive: true });
        const serialized = `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
        if (handle.id === 'main') await appendFile(join(wireDir, 'wire.jsonl'), serialized);
        else await writeFile(join(wireDir, 'wire.jsonl'), serialized);
        expect(store.getAgent(handle.id)?.getTodo('todo')).toMatchObject({ notes, notesMeta });
        expect(events.some((event) => event.agentId === handle.id && event.ops.some((op) => op.op === 'todo.upsert' && op.todo.notes?.goal === notes['goal']))).toBe(true);
        const livePage = transcriptResponseSchema.parse(await readSessionViewTranscriptPage(service, 's1', { agentId: handle.id }));
        expect(livePage.todos).toEqual([expect.objectContaining({ todoId: 'todo', notes, notesMeta })]);
      }
      service.dispose();
      for (const agentId of ['main', 'child-notes']) {
        const page = transcriptResponseSchema.parse(await readSessionViewTranscriptPage(cold, 's1', { agentId }));
        expect(page.todos[0]?.notes).toEqual(notesFor(agentId));
        expect(page.todos[0]?.notesMeta?.rev).toBe(1);
        for (const grade of ['turn', 'block', 'delta'] as const) {
          const baseline = transcriptResetPayloadSchema.parse(await readColdSessionViewBaseline(cold, 's1', agentId, grade, new AbortController().signal));
          expect(baseline.snapshot.todos).toEqual(page.todos);
        }
      }
      const cleared = { type: 'tools.update_store', key: 'todo_notes', value: { notesMeta: { rev: 2, hash: 'cleared', writtenTurn: 0, writtenStep: 't0.2', coveredMessageId: 'msg-2', windowEpoch: 0 } }, time: 6000 };
      await appendFile(join(home, 'sessions', 'ws', 's1', 'agents', 'child-notes', 'wire.jsonl'), `${JSON.stringify(cleared)}\n`);
      const childPage = transcriptResponseSchema.parse(await readSessionViewTranscriptPage(cold, 's1', { agentId: 'child-notes' }));
      expect(childPage.todos[0]?.notes).toBeUndefined();
      expect(childPage.todos[0]?.notesMeta?.rev).toBe(2);
      expect((await readSessionViewTranscriptPage(cold, 's1', { agentId: 'main' }))?.todos[0]?.notes).toEqual(notesFor('main'));
      const invalid = { type: 'tools.update_store', key: 'todo_notes', value: { notes: { future_section: 42 } }, time: 7000 };
      await appendFile(join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl'), `${JSON.stringify(invalid)}\n`);
      const degraded = transcriptResponseSchema.parse(await readSessionViewTranscriptPage(cold, 's1', { agentId: 'main' }));
      expect(degraded.todos[0]?.notes).toEqual(notesFor('main'));
      expect(degraded.todos[0]?.notesStatus).toMatchObject({ state: 'incompatible', schemaVersion: 1, fields: ['notes.future_section'] });
      const baseline = transcriptResetPayloadSchema.parse(await readColdSessionViewBaseline(cold, 's1', 'main', 'delta', new AbortController().signal));
      expect(baseline.snapshot.todos).toEqual(degraded.todos);
    } finally {
      service.dispose();
      cold.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it.each(['rewrite', 'backfill retry'] as const)(
    'keeps an engine-pending question pending across %s before and after 30 seconds',
    async (refresh) => {
      const home = await seedWireHome();
      const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      const ix = new TestInstantiationService();
      ix.set(ISessionStateService, new TestSessionStateService());
      ix.set(ISessionInteractionService, new SyncDescriptor(SessionInteractionService));
      const interactions = ix.get(ISessionInteractionService);
      const agents = new FakeAgents();
      agents.add('main', { loopStatus: { state: 'running', activeTurnId: 0 } });
      const request = { turnId: 0, questions: [{ question: 'Choose?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }] };
      const record = { type: 'interaction.request', id: 'question-live', kind: 'question', request, origin: { agentId: 'main', turnId: 0 }, time: 1_000 };
      interactions.enqueue({ id: record.id, kind: 'question', payload: request, origin: record.origin });
      if (refresh === 'rewrite') await appendFile(wirePath, `${JSON.stringify(record)}\n`);
      const service = new TranscriptService({ homeDir: home, core: fakeCoreWithAgents(interactions, agents) });
      if (refresh === 'backfill retry') vi.spyOn(service, 'readColdSnapshot').mockResolvedValueOnce(undefined);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      try {
        const store = service.forSessionLive('s1')!;
        await service.whenReady('s1');
        const transcript = store.ensureAgent('main');
        expect(transcript.getInteractions().get(record.id)?.state).toBe('pending');
        if (refresh === 'backfill retry') await appendFile(wirePath, `${JSON.stringify(record)}\n`);
        for (const elapsed of [29_999, 30_001]) {
          clock.mockReturnValue(1_000 + elapsed);
          if (refresh === 'rewrite') await service.reconcileAfterRewrite('s1');
          else await service.ensureAgentHistory('s1', 'main');
          expect(interactions.listPending('question').map((entry) => entry.id)).toEqual([record.id]);
          expect(transcript.getInteractions().get(record.id)?.state).toBe('pending');
          const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main' });
          expect(page?.interactions).toContainEqual(expect.objectContaining({ interactionId: record.id, state: 'pending' }));
        }
        transcript.apply([{ op: 'reset', agentId: 'main', snapshot: { ...transcript.snapshot(), hasMoreOlder: true } }]);
        const older = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeTurn: 't1' });
        expect(older?.interactions).toContainEqual(expect.objectContaining({ interactionId: record.id, state: 'pending' }));
        expect(older?.pending_interactions).toEqual([record.id]);
        interactions.respond(record.id, { answers: { 'Choose?': 'Alpha' } });
        expect(interactions.listPending('question')).toEqual([]);
        expect(transcript.getInteractions().get(record.id)?.state).toBe('answered');
        await appendFile(wirePath, `${JSON.stringify({ type: 'interaction.resolved', id: record.id, response: { answers: { 'Choose?': 'Alpha' } }, time: 31_002 })}\n`);
        await service.reconcileAfterRewrite('s1');
        expect(transcript.getInteractions().get(record.id)?.state).toBe('answered');
      } finally {
        clock.mockRestore();
        service.dispose();
        await ix.dispose();
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    },
  );

  it.each(['answered', 'dismissed'] as const)('keeps a question %s during an asynchronous history read terminal', async (state) => {
    const home = await seedWireHome();
    const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    const ix = new TestInstantiationService();
    ix.set(ISessionStateService, new TestSessionStateService());
    ix.set(ISessionInteractionService, new SyncDescriptor(SessionInteractionService));
    const interactions = ix.get(ISessionInteractionService);
    const agents = new FakeAgents();
    agents.add('main');
    const request = { questions: [{ question: 'Choose?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }] };
    const response = state === 'answered' ? { answers: { 'Choose?': 'Alpha' } } : null;
    interactions.enqueue({ id: 'question-race', kind: 'question', payload: request, origin: { agentId: 'main' } });
    await appendFile(wirePath, `${JSON.stringify({ type: 'interaction.request', id: 'question-race', kind: 'question', request })}\n`);
    let onRead: (() => void) | undefined;
    const service = new TranscriptService({
      homeDir: home,
      core: fakeCoreWithAgents(interactions, agents),
      wireRecordReader: async (path, options) => {
        const read = await streamWireRecords(path, options);
        onRead?.();
        return read;
      },
    });
    try {
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      onRead = () => { interactions.respond('question-race', response); };
      await service.reconcileAfterRewrite('s1');
      expect(interactions.listPending()).toEqual([]);
      expect(store.getAgent('main')?.getInteractions().get('question-race')).toMatchObject({ state, response });
    } finally {
      service.dispose();
      await ix.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('preserves live child question mirrors absent from the main wire during a rewrite', async () => {
    const home = await seedWireHome();
    const ix = new TestInstantiationService();
    ix.set(ISessionStateService, new TestSessionStateService());
    ix.set(ISessionInteractionService, new SyncDescriptor(SessionInteractionService));
    const interactions = ix.get(ISessionInteractionService);
    const agents = new FakeAgents();
    agents.add('main');
    const service = new TranscriptService({ homeDir: home, core: fakeCoreWithAgents(interactions, agents) });
    try {
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      agents.add('child');
      interactions.enqueue({
        id: 'question-child', kind: 'question', origin: { agentId: 'child' },
        payload: { questions: [{ question: 'Choose?', options: [{ label: 'Alpha' }, { label: 'Beta' }] }] },
      });
      await service.reconcileAfterRewrite('s1');
      for (const agentId of ['main', 'child']) {
        expect(store.getAgent(agentId)?.getInteractions().get('question-child')?.state).toBe('pending');
      }
      interactions.respond('question-child', { answers: { 'Choose?': 'Alpha' } });
      for (const agentId of ['main', 'child']) {
        expect(store.getAgent(agentId)?.getInteractions().get('question-child')?.state).toBe('answered');
      }
    } finally {
      service.dispose();
      await ix.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('settles only orphan questions when rebuilding a cold or live session with no engine pending', async () => {
    const home = await seedWireHome();
    const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    await appendFile(wirePath, `${JSON.stringify({ type: 'interaction.request', id: 'question-orphan', kind: 'question', request: { questions: [] } })}\n`);
    const cold = new TranscriptService({ homeDir: home, core: coldCore() });
    const ix = new TestInstantiationService();
    ix.set(ISessionStateService, new TestSessionStateService());
    ix.set(ISessionInteractionService, new SyncDescriptor(SessionInteractionService));
    const agents = new FakeAgents();
    agents.add('main');
    const live = new TranscriptService({ homeDir: home, core: fakeCoreWithAgents(ix.get(ISessionInteractionService), agents) });
    try {
      expect((await cold.readColdSnapshot('s1'))?.interactions).toContainEqual(expect.objectContaining({ interactionId: 'question-orphan', state: 'cancelled' }));
      const store = live.forSessionLive('s1')!;
      await live.whenReady('s1');
      await live.reconcileAfterRewrite('s1');
      expect(store.getAgent('main')?.getInteractions().get('question-orphan')?.state).toBe('cancelled');
      expect(store.getAgent('main')?.listPendingInteractions()).toEqual([]);
    } finally {
      cold.dispose();
      live.dispose();
      await ix.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('keeps replayed and live completed turns resident when flush fails', async () => {
    const home = await seedWireHome(undefined, true);
    const agents = new FakeAgents();
    const failure = new Error('flush failed');
    const warn = vi.fn();
    const main = agents.add('main', { wire: stubAgentWire(async () => { throw failure; }) });
    const service = new TranscriptService({
      homeDir: home, logger: { warn },
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      residentLimits: { tailTurns: 1, maxBytes: 1 },
    });
    try {
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      const transcript = store.getAgent('main')!;
      expect(transcript.getTurn('t0')).toMatchObject({ state: 'completed', prompt: 'hi' });
      main.bus.emit(ev({
        type: 'turn.prompt', turnId: 1, promptId: 'prompt-2',
        input: [{ type: 'text', text: 'second' }], origin: { kind: 'user' }, time: 3_000,
      }));
      main.bus.emit(ev({ type: 'turn.ended', turnId: 1, reason: 'completed', time: 4_000 }));
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.objectContaining({ error: failure }), 'transcript: durability clearance failed; keeping resident history'));
      expect(transcript.getTurn('t0')?.prompt).toBe('hi');
      expect(transcript.getTurn('t1')?.prompt).toBe('second');
      expect(transcript.residentReport()).toMatchObject({ turns: 2, trimmedTurns: 0, overBudget: true });
      expect(transcript.snapshot({ tailTurns: 1 }).items.filter((item) => item.kind === 'turn').map((item) => item.turnId)).toEqual(['t1']);
    } finally {
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('waits for flush before releasing completed live tool turns and reads late results from history', async () => {
    const home = await seedWireHome(undefined, true);
    const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    let releaseFlush!: () => void;
    const flushing = new Promise<void>((resolve) => { releaseFlush = resolve; });
    const wire = { ...stubAgentWire(), flush: vi.fn(async () => flushing) };
    const agents = new FakeAgents();
    const main = agents.add('main', { wire });
    const service = new TranscriptService({ homeDir: home, core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents), residentLimits: { tailTurns: 1, maxBytes: 3 << 20 } });
    try {
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      for (let turnId = 1; turnId <= 3; turnId += 1) {
        const records = [
          { type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text: 'read' }], origin: { kind: 'user' }, time: turnId * 2_000 + 1_000 },
          { type: 'context.append_loop_event', event: { type: 'step.begin', turnId, step: 1, uuid: `s${turnId}` } },
          { type: 'context.append_loop_event', event: { type: 'tool.call', turnId, stepUuid: `s${turnId}`, uuid: `f${turnId}`, toolCallId: `c${turnId}`, name: 'Read', args: { path: `file${turnId}` } } },
          { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: `c${turnId}`, result: { output: 'x'.repeat(1 << 20), isError: false } } },
          { type: 'turn.ended', turnId, reason: 'completed', time: turnId * 2_000 + 2_000 },
        ];
        await appendFile(wirePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
        for (const record of records) main.bus.emit(ev(record));
      }
      expect(store.getAgent('main')?.getTurn('t1')).toBeDefined();
      expect(service.memoryReport().residentTurns).toBe(4);
      releaseFlush();
      await vi.waitFor(() => expect(store.getAgent('main')?.getTurn('t1')).toBeUndefined());
      expect(service.memoryReport().residentBytes).toBeLessThan(3 << 20);
      const late = { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: 'c1', result: { output: 'late result', isError: false } } };
      await appendFile(wirePath, `${JSON.stringify(late)}\n`);
      main.bus.emit(ev(late));
      const cold = await service.readColdSnapshot('s1');
      const old = cold?.items.find((item) => item.kind === 'turn' && item.turnId === 't1');
      expect(old).toMatchObject({ steps: [expect.objectContaining({ frames: [expect.objectContaining({ toolCallId: 'c1', input: { path: 'file1' }, output: 'late result' })] })] });
      const older = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeTurn: 't2', pageSize: 1 });
      expect(older?.items[0]).toMatchObject({ kind: 'turn', turnId: 't1' });
      expect(service.getMaterializedAgentToolCallCounts('s1', ['main']).get('main')).toBe(3);
    } finally {
      releaseFlush();
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('bounds a durable main history while keeping old pages and a new in-flight reply readable', async () => {
    const home = await seedWireHome(undefined, true);
    const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    const records = Array.from({ length: 80 }, (_, index) => [
      { type: 'turn.prompt', turnId: index + 1, promptId: `large-${index}`, input: [{ type: 'text', text: `${index}:${'x'.repeat(256 << 10)}` }], origin: { kind: 'user' }, time: 3_000 + index * 2_000 },
      { type: 'turn.ended', turnId: index + 1, reason: 'completed', time: 4_000 + index * 2_000 },
    ]).flat();
    await appendFile(wirePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
    const agents = new FakeAgents();
    const main = agents.add('main');
    const service = new TranscriptService({ homeDir: home, core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents) });
    try {
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      console.log('[main-resident]', service.memoryReport().residentBytes);
      expect(service.memoryReport().residentBytes).toBeLessThan(16 << 20);
      const cancelled = new AbortController();
      cancelled.abort();
      await expect(readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeTurn: 't2', pageSize: 1, signal: cancelled.signal })).rejects.toThrow();
      const older = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeTurn: 't2', pageSize: 1 });
      expect(older?.items[0]).toMatchObject({ kind: 'turn', turnId: 't1' });
      const oldest = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeTurn: 't1', pageSize: 1 });
      expect(oldest?.items.find((item) => item.kind === 'turn')).toMatchObject({ turnId: 't0' });
      expect(oldest?.has_more).toBe(false);
      expect(oldest?.next_cursor).toBeUndefined();
      for (let step = 0; step < 6; step += 1) {
        await service.readColdPageSnapshot('s1', 'main', (source) => source, undefined, true, 8 << 20);
      }
      expect(service.memoryReport().coldWindowEntries).toBeLessThanOrEqual(4);
      expect(service.memoryReport().coldWindowBytes).toBeLessThanOrEqual(8 << 20);
      expect((await service.readColdSnapshot('s1'))?.items.find((item) => item.kind === 'turn' && item.turnId === 't1')).toMatchObject({ prompt: `0:${'x'.repeat(256 << 10)}` });
      main.bus.emit(ev({ type: 'turn.prompt', turnId: 81, promptId: 'in-flight', input: [{ type: 'text', text: 'still running' }], origin: { kind: 'user' }, time: 200_000 }));
      main.bus.emit(ev({ type: 'turn.step.started', turnId: 81, stepId: 's81', step: 1, time: 200_001 }));
      main.bus.emit(ev({ type: 'assistant.delta', turnId: 81, stepId: 's81', step: 1, delta: 'reply survives', time: 200_002 }));
      expect(store.getAgent('main')?.getTurn('t81')).toMatchObject({ state: 'running', prompt: 'still running', steps: [expect.objectContaining({ frames: [expect.objectContaining({ text: 'reply survives' })] })] });
      const full = await service.ensureAgentHistory('s1', 'main', { fullHistory: true });
      expect(full?.getTurn('t1')?.prompt).toBe(`0:${'x'.repeat(256 << 10)}`);
      expect(full?.getTurn('t81')?.state).toBe('running');
      expect(service.memoryReport().residentBytes).toBeLessThan(16 << 20);
    } finally {
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('bounds aggregate live history across 220 agents and two sessions without losing old or active turns', async () => {
    const home = await seedWireHome(undefined, true);
    const rosters = [new FakeAgents('s1'), new FakeAgents('s2')];
    const interactions = rosters.map(() => new SessionInteractionService(new TestSessionStateService()));
    const sessions = rosters.map((agents, index) => fakeSession(interactions[index]!, agents));
    const base = fakeCoreWithAgents(interactions[0]!, rosters[0]!);
    const core = { accessor: { get: (token: unknown) => token === ISessionManager
      ? { get: (id: string) => sessions[Number(id.slice(1)) - 1], list: () => sessions }
      : base.accessor.get(token as never) } } as unknown as Scope;
    let holdReads = false;
    const service = new TranscriptService({ homeDir: home, core, wireRecordReader: async (path, options) => {
      if (holdReads) await new Promise<never>((_resolve, reject) => {
        const signal = options?.signal;
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      return streamWireRecords(path, options);
    } });
    const samples: { agents: number; retained: number; heap: number }[] = [];
    try {
      for (let s = 0; s < 2; s += 1) {
        const sessionId = `s${s + 1}`;
        rosters[s]!.add('main');
        const mainPath = join(home, 'sessions/ws', sessionId, 'agents/main/wire.jsonl');
        await mkdir(dirname(mainPath), { recursive: true });
        await writeFile(mainPath, `${JSON.stringify({ type: 'turn.prompt', turnId: 0, promptId: 'main-active', input: [{ type: 'text', text: 'Main remains active' }], origin: { kind: 'user' } })}\n`);
        service.forSessionLive(sessionId);
        await service.whenReady(sessionId);
        for (let n = 0; n < 110; n += 1) {
          const agentId = `child-${n}`;
          const wirePath = join(home, 'sessions/ws', sessionId, 'agents', agentId, 'wire.jsonl');
          await mkdir(dirname(wirePath), { recursive: true });
          await writeFile(wirePath, [
            { type: 'turn.prompt', turnId: 0, promptId: `p-${n}`, input: [{ type: 'text', text: `${sessionId}:${n}:${'x'.repeat(512 << 10)}` }], origin: { kind: 'user' }, time: 1000 },
            { type: 'turn.ended', turnId: 0, reason: 'completed', time: 2000 },
          ].map(record => JSON.stringify(record)).join('\n') + '\n');
          rosters[s]!.add(agentId);
          await service.ensureAgentHistory(sessionId, agentId);
          vi.mocked(writeFixtureFile).mockClear();
          vi.mocked(fsPromises.readFile).mockClear();
          if (n % 25 === 24 || n === 109) {
            globalThis.gc?.();
            samples.push({ agents: s * 110 + n + 1, retained: service.memoryReport().residentBytes, heap: process.memoryUsage().heapUsed });
          }
        }
      }
      const memory = service.memoryReport();
      if (globalThis.gc !== undefined) {
        const warm = samples.filter(sample => sample.agents >= 75).map(sample => sample.heap);
        expect(Math.max(...warm) - Math.min(...warm)).toBeLessThan(16 << 20);
      }
      expect(memory.liveAgents).toBeGreaterThanOrEqual(220);
      expect(memory.residentBytes).toBeLessThanOrEqual(64 << 20);
      expect(memory.coldSnapshotBytes).toBeLessThanOrEqual(4 << 20);
      expect(memory.coldWindowBytes).toBeLessThanOrEqual(32 << 20);
      const old = await readSessionViewTranscriptPage(service, 's2', { agentId: 'child-109', pageSize: 1 });
      expect(old?.items[0]).toMatchObject({ kind: 'turn', turnId: 't0' });
      const full = await service.readColdSnapshot('s2', 'child-109');
      expect((full?.items[0] as TranscriptTurn).prompt).toBe(`s2:109:${'x'.repeat(512 << 10)}`);
      expect(service.forSessionLive('s1')?.getAgent('main')?.getTurn('t0')?.prompt).toBe('Main remains active');
      holdReads = true;
      const controllers = Array.from({ length: 220 }, () => new AbortController());
      const flights = controllers.map((controller, index) => service.readColdSnapshot(`s${Math.floor(index / 110) + 1}`, `child-${index % 110}`, undefined, controller.signal).catch(error => error));
      await vi.waitFor(() => expect(service.memoryReport().readLane).toMatchObject({ active: 2, queued: Math.min(218, RESOURCE_DEFAULTS.workerQueue), peak: 2 }));
      for (const controller of controllers) controller.abort();
      await Promise.all(flights);
      await vi.waitFor(() => expect(service.memoryReport().readLane).toMatchObject({ active: 0, queued: 0 }));
      holdReads = false;
      expect((await service.readColdSnapshot('s1', 'child-0'))?.items[0]).toMatchObject({ kind: 'turn', prompt: `s1:0:${'x'.repeat(512 << 10)}` });
      service.dropSession('s1');
      service.dropSession('s2');
      expect(service.memoryReport()).toMatchObject({ liveSessions: 0, residentBytes: 0, coldWindowBytes: 0, anchorWindowEntries: 0 });
      process.stdout.write(`aggregate-agent-residency ${JSON.stringify({ samples, final: service.memoryReport(), gcAvailable: globalThis.gc !== undefined })}\n`);
    } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
  }, 120_000);

  it('bounds revisited disposed child projections while keeping historical pages readable', async () => {
    const home = await seedWireHome(undefined, true);
    const agents = new FakeAgents();
    agents.add('main');
    const service = new TranscriptService({
      homeDir: home,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
    });
    try {
      service.forSessionLive('s1');
      await service.whenReady('s1');
      const samples: number[] = [];
      for (let index = 0; index < 24; index += 1) {
        const agentId = `child-memory-${index}`;
        const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', agentId);
        await mkdir(wireDir, { recursive: true });
        const records = [
          { type: 'turn.prompt', turnId: 0, promptId: `p-${index}`, input: [{ type: 'text', text: `${index}:${'x'.repeat(256 << 10)}` }], origin: { kind: 'user' }, time: 1_000 },
          { type: 'turn.ended', turnId: 0, reason: 'completed', time: 2_000 },
        ];
        await writeFile(join(wireDir, 'wire.jsonl'), `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
        const page = await readSessionViewTranscriptPage(service, 's1', { agentId, pageSize: 1 });
        expect(page?.items[0]).toMatchObject({ kind: 'turn', turnId: 't0' });
        if ((index + 1) % 6 === 0) samples.push(service.memoryReport().residentBytes);
      }
      console.log('[disposed-child-resident-bytes]', samples);
      expect(samples.at(-1)).toBeLessThan(6 << 20);
      const reopened = await service.readColdSnapshot('s1', 'child-memory-0');
      expect(reopened?.items[0]).toMatchObject({ kind: 'turn', prompt: `0:${'x'.repeat(256 << 10)}` });
      expect(service.forSessionLive('s1')?.getAgent('main')?.getTurn('t0')?.prompt).toBe('hi');
    } finally {
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('reopens healthy completed child history for GUI pages and reconnect after idle release', async () => {
    const home = await seedWireHome();
    const agents = new FakeAgents();
    agents.add('main');
    const service = new TranscriptService({
      homeDir: home,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
    });
    try {
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      const child = agents.add('child-healthy', { wire: stubAgentWire() });
      const records = [0, 1].flatMap((turnId) => [
        {
          type: 'turn.prompt', turnId, promptId: `prompt-${turnId}`,
          input: [{ type: 'text', text: `healthy-${turnId}` }], origin: { kind: 'user' }, time: turnId * 2_000 + 1_000,
        },
        { type: 'turn.ended', turnId, reason: 'completed', time: turnId * 2_000 + 2_000 },
      ]);
      for (const record of records) child.bus.emit(ev(record));
      const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'child-healthy');
      await mkdir(wireDir, { recursive: true });
      await writeFile(join(wireDir, 'wire.jsonl'), `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
      expect(store.getAgent('child-healthy')?.snapshot()).toEqual(await service.readColdSnapshot('s1', 'child-healthy'));
      agents.remove('child-healthy');
      const reopened = await service.ensureAgentHistory('s1', 'child-healthy');
      const latest = await readSessionViewTranscriptPage(service, 's1', { agentId: 'child-healthy', pageSize: 1 });
      const older = await readSessionViewTranscriptPage(service, 's1', {
        agentId: 'child-healthy', beforeTurn: 't1', pageSize: 1,
      });
      expect(latest?.items).toEqual([expect.objectContaining({ kind: 'turn', turnId: 't1', prompt: 'healthy-1' })]);
      expect(older?.items).toEqual([expect.objectContaining({ kind: 'turn', turnId: 't0', prompt: 'healthy-0' })]);
      const cursor = service.getTranscriptCursor('s1', 'child-healthy');
      expect(service.getOpsSince('s1', 'child-healthy', { epoch: cursor.epoch, seq: 0 })?.complete).toBe(true);
      expect(reopened?.snapshot().items.filter((item) => item.kind === 'turn')).toHaveLength(2);
      expect(store.getAgent('child-healthy')).toBeUndefined();
    } finally {
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('releases flushed completed main turns beyond the tail window while keeping the running turn', async () => {
    const home = await seedWireHome(undefined, true);
    const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
    let releaseFlush!: () => void;
    const flushing = new Promise<void>(resolve => { releaseFlush = resolve; });
    const agents = new FakeAgents();
    const main = agents.add('main', { wire: { ...stubAgentWire(), flush: async () => flushing,
      verifyTranscriptLiveEpoch: async () => false, isTranscriptLiveEpochVerified: () => false } });
    const service = new TranscriptService({ homeDir: home,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      residentLimits: { tailTurns: 1, maxBytes: 1 << 20 }, opsJournalLimits: { maxAgentBytes: 64 << 10, maxTotalBytes: 64 << 10 } });
    const database = HistoryNavigationDb.lazy(join(home, 'navigation.sqlite'));
    const navigation = new HistoryLocatorStore(database, service);
    service.setHistoryLocatorReader(() => navigation);
    let store: TranscriptStore | undefined;
    const heap: Record<string, number> = {};
    try {
      store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      globalThis.gc?.(); heap['before'] = process.memoryUsage().heapUsed;
      for (let turnId = 1; turnId <= 24; turnId++) {
        const records = [
          { type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text: `${turnId}:` + 'x'.repeat(512 << 10) }], origin: { kind: 'user' }, time: turnId * 2000 },
          { type: 'turn.ended', turnId, reason: 'completed', time: turnId * 2000 + 1000 },
        ];
        await appendFixtureFile(path, records.map(record => JSON.stringify(record)).join('\n') + '\n');
        for (const record of records) main.bus.emit(ev(record));
      }
      main.bus.emit(ev({ type: 'turn.prompt', turnId: 27, promptId: 'active', input: [{ type: 'text', text: 'active survives' }], origin: { kind: 'user' }, time: 62_000 }));
      const old = new WeakRef(store.getAgent('main')!.getTurn('t1')!);
      const resident = new WeakRef(store);
      globalThis.gc?.(); heap['loaded'] = process.memoryUsage().heapUsed;
      console.log('segmented-loaded', { heap: heap['loaded'], residentBytes: service.memoryReport().residentBytes });
      releaseFlush();
      await vi.waitFor(() => expect(store?.getAgent('main')?.getTurn('t1') === undefined).toBe(true), { timeout: 15_000 });
      await vi.waitFor(() => expect(service.memoryReport().residentBytes).toBeLessThan(2 << 20), { timeout: 15_000 });
      expect(store.getAgent('main')?.getTurn('t27')).toMatchObject({ prompt: 'active survives', state: 'running' });
      expect(service.isTranscriptLiveCoverageVerified('s1', 'main')).toBe(false);
      if (globalThis.gc !== undefined) {
        for (let pass = 0; pass < 4; pass++) { await new Promise<void>(resolve => setImmediate(resolve)); globalThis.gc(); }
        expect(old.deref()).toBeUndefined();
      }
      heap['released'] = process.memoryUsage().heapUsed;
      const reread = await readReleasedTurn(service, 'main', 't1');
      expect(reread.prompt).toBe('1:' + 'x'.repeat(512 << 10));
      service.dropSession('s1'); store = undefined;
      await vi.waitFor(() => expect(service.memoryReport().readLane).toMatchObject({ active: 0, queued: 0 }));
      if (globalThis.gc !== undefined) {
        for (let pass = 0; pass < 4; pass++) { await new Promise<void>(resolve => setImmediate(resolve)); globalThis.gc(); }
        expect(resident.deref()).toBeUndefined();
      }
      heap['closed'] = process.memoryUsage().heapUsed;
      console.log('segmented-durability-release', { heap, maxRss: process.resourceUsage().maxRSS * 1024, gc: globalThis.gc !== undefined });
    } finally { releaseFlush(); service.dispose(); await database.close(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
  }, 40_000);

  it('releases a flushed native turn with streaming deltas, TodoList and offloaded media', async () => {
    const home = await seedWireHome(undefined, true);
    const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
    let releaseFlush!: () => void;
    const flushing = new Promise<void>((resolve) => { releaseFlush = resolve; });
    const agents = new FakeAgents();
    const main = agents.add('main', {
      wire: {
        ...stubAgentWire(),
        flush: async () => flushing,
        verifyTranscriptLiveEpoch: async () => false,
        isTranscriptLiveEpochVerified: () => false,
      },
    });
    const service = new TranscriptService({
      homeDir: home,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      residentLimits: { tailTurns: 0, maxBytes: 1 },
    });
    const rawImage = Buffer.from('native-turn-png-bytes-payload');
    const imageBase64 = rawImage.toString('base64');
    const imageDataUri = `data:image/png;base64,${imageBase64}`;
    const imageSha256 = createHash('sha256').update(rawImage).digest('hex');
    const imageBlobRef = `blobref:image/png;${imageSha256}`;
    const todoArgs = { todos: [{ title: 'Fix resident proof', status: 'done' }] };
    const liveOutputWithImage = [{ type: 'image_url', imageUrl: { url: imageDataUri } }];
    const diskOutputWithBlobRef = [{ type: 'image_url', imageUrl: { url: imageBlobRef } }];

    const durableRecords: Record<string, unknown>[] = [
      { type: 'turn.prompt', turnId: 1, promptId: 'p1', input: [{ type: 'text', text: 'Run tools and report' }], origin: { kind: 'user' }, time: 10_000 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', uuid: 'step-1', turnId: '1', step: 1 }, time: 10_010 },
      { type: 'context.append_loop_event', event: { type: 'content.part', uuid: 'think-1', stepUuid: 'step-1', turnId: '1', part: { type: 'think', think: 'Checking state' } }, time: 10_020 },
      { type: 'context.append_loop_event', event: { type: 'content.part', uuid: 'text-1', stepUuid: 'step-1', turnId: '1', part: { type: 'text', text: 'Working on it' } }, time: 10_030 },
      { type: 'context.append_loop_event', event: { type: 'tool.call', uuid: 'call-todo-uuid', stepUuid: 'step-1', turnId: '1', step: 1, toolCallId: 'call-todo', name: 'TodoList', args: todoArgs }, time: 10_040 },
      { type: 'context.append_loop_event', event: { type: 'tool.result', parentUuid: 'call-todo-uuid', toolCallId: 'call-todo', result: { output: 'ok', isError: false, note: 'side-channel note' } }, time: 10_060 },
      { type: 'context.append_loop_event', event: { type: 'tool.call', uuid: 'call-img-uuid', stepUuid: 'step-1', turnId: '1', step: 1, toolCallId: 'call-img', name: 'ReadMediaFile', args: { path: 'a.png' } }, time: 10_070 },
      { type: 'context.append_loop_event', event: { type: 'tool.result', parentUuid: 'call-img-uuid', toolCallId: 'call-img', result: { output: diskOutputWithBlobRef, isError: false } }, time: 10_090 },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'step.end',
          uuid: 'step-1',
          turnId: '1',
          step: 1,
          finishReason: 'end_turn',
          messageId: 'msg_provider_001',
          usage: { inputOther: 10, output: 20, inputCacheRead: 5, inputCacheCreation: 2 },
        },
        time: 10_110,
      },
      { type: 'turn.ended', turnId: 1, reason: 'completed', durationMs: 120, time: 10_120 },
    ];

    const liveEvents: Record<string, unknown>[] = [
      durableRecords[0]!,
      { type: 'turn.step.started', turnId: 1, step: 1, stepId: 'step-1', time: 10_005 },
      durableRecords[1]!,
      { type: 'thinking.delta', turnId: 1, step: 1, stepId: 'step-1', partId: 'think-1', delta: 'Checking state' },
      durableRecords[2]!,
      { type: 'assistant.delta', turnId: 1, step: 1, stepId: 'step-1', partId: 'text-1', delta: 'Working on it' },
      durableRecords[3]!,
      { type: 'tool.call.delta', turnId: 1, step: 1, stepId: 'step-1', toolCallId: 'call-todo', name: 'TodoList', argumentsPart: JSON.stringify(todoArgs) },
      durableRecords[4]!,
      { type: 'tool.call.started', turnId: 1, toolCallId: 'call-todo', name: 'TodoList', args: todoArgs, display: { title: 'Update todos' }, time: 10_045 },
      { type: 'tool.progress', turnId: 1, toolCallId: 'call-todo', update: { kind: 'status', text: 'saving' } },
      durableRecords[5]!,
      { type: 'tool.result', turnId: 1, toolCallId: 'call-todo', output: 'ok', isError: false, time: 10_068 },
      { type: 'tool.call.delta', turnId: 1, step: 1, stepId: 'step-1', toolCallId: 'call-img', name: 'ReadMediaFile', argumentsPart: '{"path":"a.png"}' },
      durableRecords[6]!,
      { type: 'tool.call.started', turnId: 1, toolCallId: 'call-img', name: 'ReadMediaFile', args: { path: 'a.png' }, display: { title: 'Read image' }, time: 10_073 },
      { type: 'context.append_loop_event', event: { type: 'tool.result', parentUuid: 'call-img-uuid', toolCallId: 'call-img', result: { output: liveOutputWithImage, isError: false } }, time: 10_090 },
      { type: 'tool.result', turnId: 1, toolCallId: 'call-img', output: liveOutputWithImage, isError: false, time: 10_097 },
      durableRecords[8]!,
      {
        type: 'turn.step.completed',
        turnId: 1,
        step: 1,
        stepId: 'step-1',
        finishReason: 'end_turn',
        usage: { inputOther: 10, output: 20, inputCacheRead: 5, inputCacheCreation: 2 },
      },
      durableRecords[9]!,
    ];

    try {
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      await appendFixtureFile(path, durableRecords.map((record) => JSON.stringify(record)).join('\n') + '\n');
      for (const event of liveEvents) main.bus.emit(ev(event));

      const residentTurn = store.getAgent('main')?.getTurn('t1');
      expect(residentTurn).toBeDefined();
      expect(residentTurn!.steps[0]?.providerResponseId).toBe('msg_provider_001');
      const todoFrame = residentTurn!.steps[0]?.frames.find((frame) => frame.kind === 'tool' && frame.toolCallId === 'call-todo');
      expect(todoFrame?.kind === 'tool' && todoFrame.todoId).toBe('todo');
      expect(todoFrame?.kind === 'tool' && todoFrame.inputText).toBe(JSON.stringify(todoArgs));

      releaseFlush();
      await vi.waitFor(() => expect(store.getAgent('main')?.getTurn('t1')).toBeUndefined(), { timeout: 15_000 });
    } finally {
      releaseFlush();
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 30_000);

  it('releases flushed AgentRun and task-wake turns after step retries and interruptions', async () => {
    const home = await seedWireHome(undefined, true);
    const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
    let releaseFlush!: () => void;
    const flushing = new Promise<void>((resolve) => { releaseFlush = resolve; });
    const agents = new FakeAgents();
    const main = agents.add('main', {
      wire: {
        ...stubAgentWire(),
        flush: async () => flushing,
        verifyTranscriptLiveEpoch: async () => false,
        isTranscriptLiveEpochVerified: () => false,
      },
    });
    const service = new TranscriptService({
      homeDir: home,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      residentLimits: { tailTurns: 0, maxBytes: 1 },
    });

    const durableRecords: Record<string, unknown>[] = [
      { type: 'turn.prompt', turnId: 1, promptId: 'p1', input: [{ type: 'text', text: 'Delegate work' }], origin: { kind: 'user' }, time: 20_000 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', uuid: 'step-1a', turnId: '1', step: 1 }, time: 20_010 },
      { type: 'context.append_loop_event', event: { type: 'step.end', uuid: 'step-1a', turnId: '1', step: 1, finishReason: 'error' }, time: 20_020 },
      {
        type: 'turn.step.retrying',
        turnId: 1,
        step: 1,
        failedAttempt: 1,
        nextAttempt: 2,
        maxAttempts: 4,
        delayMs: 1000,
        errorName: 'APIStatusError',
        errorMessage: '503 overloaded',
        statusCode: 503,
        time: 20_025,
      },
      { type: 'context.append_loop_event', event: { type: 'step.begin', uuid: 'step-1b', turnId: '1', step: 2 }, time: 20_030 },
      { type: 'context.append_loop_event', event: { type: 'tool.call', uuid: 'call-agent-uuid', stepUuid: 'step-1b', turnId: '1', step: 2, toolCallId: 'call-agent', name: 'AgentRun', args: { description: 'check' } }, time: 20_040 },
      { type: 'subagent.spawned', subagentId: 'agent-1', subagentName: 'explore', parentToolCallId: 'call-agent', runInBackground: true, taskId: 'task-1', time: 20_045 },
      { type: 'context.append_loop_event', event: { type: 'tool.result', parentUuid: 'call-agent-uuid', toolCallId: 'call-agent', result: { output: 'spawned', isError: false } }, time: 20_050 },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'step.end',
          uuid: 'step-1b',
          turnId: '1',
          step: 2,
          finishReason: 'end_turn',
          messageId: 'msg_002',
          usage: { inputOther: 5, output: 10, inputCacheRead: 0, inputCacheCreation: 0 },
        },
        time: 20_060,
      },
      { type: 'turn.ended', turnId: 1, reason: 'completed', durationMs: 60, time: 20_070 },
      { type: 'turn.prompt', turnId: 2, input: [{ type: 'text', text: 'Task finished' }], origin: { kind: 'task', taskId: 'task-1' }, time: 21_000 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', uuid: 'step-2a', turnId: '2', step: 1 }, time: 21_010 },
      { type: 'context.append_loop_event', event: { type: 'content.part', uuid: 'text-2a', stepUuid: 'step-2a', turnId: '2', part: { type: 'text', text: 'Done' } }, time: 21_020 },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'step.end',
          uuid: 'step-2a',
          turnId: '2',
          step: 1,
          finishReason: 'end_turn',
          messageId: 'msg_003',
          usage: { inputOther: 8, output: 4, inputCacheRead: 0, inputCacheCreation: 0 },
        },
        time: 21_030,
      },
      { type: 'turn.ended', turnId: 2, reason: 'completed', durationMs: 30, time: 21_040 },
    ];

    const liveEvents: Record<string, unknown>[] = [
      durableRecords[0]!,
      { type: 'turn.started', turnId: 1, origin: { kind: 'user' }, promptId: 'p1' },
      { type: 'turn.step.started', turnId: 1, step: 1, stepId: 'step-1a', time: 20_005 },
      durableRecords[1]!,
      durableRecords[2]!,
      { type: 'turn.step.interrupted', turnId: 1, step: 1, stepId: 'step-1a', reason: 'error' },
      durableRecords[3]!,
      { type: 'turn.step.started', turnId: 1, step: 2, stepId: 'step-1b', time: 20_028 },
      durableRecords[4]!,
      { type: 'tool.call.delta', turnId: 1, step: 2, stepId: 'step-1b', toolCallId: 'call-agent', name: 'AgentRun', argumentsPart: '{"description":"check"}' },
      { type: 'tool.call.started', turnId: 1, toolCallId: 'call-agent', name: 'AgentRun', args: { description: 'check' }, display: { title: 'AgentRun' }, time: 20_038 },
      durableRecords[5]!,
      durableRecords[6]!,
      { type: 'tool.result', turnId: 1, toolCallId: 'call-agent', output: 'spawned', isError: false, time: 20_048 },
      durableRecords[7]!,
      durableRecords[8]!,
      { type: 'turn.step.completed', turnId: 1, step: 2, stepId: 'step-1b', finishReason: 'end_turn', providerMessageId: 'msg_002', usage: { inputOther: 5, output: 10, inputCacheRead: 0, inputCacheCreation: 0 } },
      durableRecords[9]!,
      durableRecords[10]!,
      { type: 'turn.started', turnId: 2, origin: { kind: 'task', taskId: 'task-1' } },
      { type: 'turn.step.started', turnId: 2, step: 1, stepId: 'step-2a', time: 21_005 },
      durableRecords[11]!,
      { type: 'assistant.delta', turnId: 2, step: 1, stepId: 'step-2a', partId: 'text-2a', delta: 'Done' },
      durableRecords[12]!,
      durableRecords[13]!,
      { type: 'turn.step.completed', turnId: 2, step: 1, stepId: 'step-2a', finishReason: 'end_turn', providerMessageId: 'msg_003', usage: { inputOther: 8, output: 4, inputCacheRead: 0, inputCacheCreation: 0 } },
      durableRecords[14]!,
    ];

    try {
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      await appendFixtureFile(path, durableRecords.map((record) => JSON.stringify(record)).join('\n') + '\n');
      for (const event of liveEvents) main.bus.emit(ev(event));

      const turn1 = store.getAgent('main')?.getTurn('t1');
      const turn2 = store.getAgent('main')?.getTurn('t2');
      expect(turn1).toBeDefined();
      expect(turn2).toBeDefined();
      expect(turn1!.steps.map((step) => step.stepId)).toEqual(['step-1a', 'step-1b']);
      const agentFrame = turn1!.steps[1]?.frames.find((frame) => frame.kind === 'tool' && frame.toolCallId === 'call-agent');
      expect(agentFrame?.kind === 'tool' && agentFrame.part?.partId).toBe('call-agent-uuid');

      releaseFlush();
      await vi.waitFor(() => {
        expect(store.getAgent('main')?.getTurn('t1')).toBeUndefined();
        expect(store.getAgent('main')?.getTurn('t2')).toBeUndefined();
      }, { timeout: 15_000 });
    } finally {
      releaseFlush();
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 30_000);

  it('continues a live preview from its resident turn while coverage is unverified', async () => {
    const home = await seedWireHome(undefined, true);
    const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
    const agents = new FakeAgents();
    const main = agents.add('main', { wire: { ...stubAgentWire(),
      verifyTranscriptLiveEpoch: async () => false, isTranscriptLiveEpochVerified: () => false } });
    const service = new TranscriptService({ homeDir: home,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents) });
    const database = HistoryNavigationDb.lazy(join(home, 'navigation.sqlite'));
    const navigation = new HistoryLocatorStore(database, service);
    service.setHistoryLocatorReader(() => navigation);
    try {
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      const persisted = [
        { type: 'turn.prompt', turnId: 1, promptId: 'p1', input: [{ type: 'text', text: `persisted ${'p'.repeat(40_000)}` }], origin: { kind: 'user' }, time: 3_000 },
        { type: 'turn.ended', turnId: 1, reason: 'completed', time: 4_000 },
      ];
      await appendFixtureFile(path, persisted.map(record => JSON.stringify(record)).join('\n') + '\n');
      const live = `live ${'l'.repeat(40_000)}`;
      main.bus.emit(ev({ ...persisted[0], input: [{ type: 'text', text: live }] }));
      main.bus.emit(ev(persisted[1]!));
      expect(store.getAgent('main')?.getTurn('t1')).toMatchObject({ prompt: live });
      const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main' });
      let turn = page?.items.find((item): item is TranscriptTurn => item.kind === 'turn' && item.turnId === 't1');
      if (turn === undefined) throw new Error('Expected the live turn preview');
      expect(turn.contentRefs?.some(ref => ref.path[0] === 'prompt')).toBe(true);
      for (let reads = 0; turn.contentRefs?.length; reads += 1) {
        expect(reads).toBeLessThan(100);
        const segment = await readSessionViewTranscriptContent(service, 's1', { agentId: 'main', ref: turn.contentRefs[0]! });
        turn = applyContentSegment(turn, segment!);
      }
      expect(turn.prompt).toBe(live);
      const durable = (await readSessionViewTranscriptPage(service, 's1', { agentId: 'main' }))?.items.find((item): item is TranscriptTurn => item.kind === 'turn' && item.turnId === 't1');
      const staleRef = durable?.contentRefs?.find(ref => ref.path[0] === 'prompt');
      if (staleRef === undefined) throw new Error('Expected a prompt reference');
      await expect(readSessionViewTranscriptContent(service, 's1', { agentId: 'main', ref: { ...staleRef, revision: '0'.repeat(64) } }))
        .rejects.toThrow('Content changed');
    } finally { service.dispose(); await database.close(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
  });

  it.runIf(typeof globalThis.gc === 'function' || process.env['KIKI_TRANSCRIPT_GC_FIXTURE'] === '1')('collects released payloads across fixed multi-agent rounds and rereads every completed turn', async () => {
    expect(globalThis.gc).toBeTypeOf('function');
    const home = await seedWireHome(undefined, true);
    const agents = new FakeAgents();
    const gates = new Map<string, { promise: Promise<void>; release(): void }>();
    const gate = () => {
      let release!: () => void;
      return { promise: new Promise<void>(resolve => { release = resolve; }), release: () => release() };
    };
    const ids = ['main', 'child-a', 'child-b'];
    for (const id of ids) gates.set(id, gate());
    const handles = ids.map(id => agents.add(id, { wire: { ...stubAgentWire(), flush: () => gates.get(id)!.promise } }));
    const service = new TranscriptService({ homeDir: home, residentLimits: { tailTurns: 0, maxBytes: 1 },
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      opsJournalLimits: { maxAgentBytes: 64 << 10, maxTotalBytes: 64 << 10 } });
    const database = HistoryNavigationDb.lazy(join(home, 'navigation.sqlite'));
    const navigation = new HistoryLocatorStore(database, service);
    service.setHistoryLocatorReader(() => navigation);
    const collect = async () => {
      for (let pass = 0; pass < 4; pass++) { await new Promise<void>(resolve => setImmediate(resolve)); globalThis.gc?.(); }
    };
    const body = (agent: string, turn: number, kind: 'prompt' | 'output') => `${agent}:${turn}:${kind}:` + (kind === 'prompt' ? 'p' : 'o').repeat((256 << 10) - `${agent}:${turn}:${kind}:`.length);
    const appendTurn = async (agent: string, turn: number) => {
      const records = [
        { type: 'turn.prompt', turnId: turn, promptId: `p${turn}`, input: [{ type: 'text', text: body(agent, turn, 'prompt') }], origin: { kind: 'user' }, time: turn * 2000 },
        { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: turn, step: 1, uuid: `s${turn}` } },
        { type: 'context.append_loop_event', event: { type: 'tool.call', turnId: turn, stepUuid: `s${turn}`, uuid: `f${turn}`, toolCallId: `c${turn}`, name: 'Read', args: {} } },
        { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: `c${turn}`, result: { output: body(agent, turn, 'output'), isError: false } } },
        { type: 'turn.ended', turnId: turn, reason: 'completed', time: turn * 2000 + 1000 },
      ];
      await appendFixtureFile(join(home, 'sessions/ws/s1/agents', agent, 'wire.jsonl'), records.map(record => JSON.stringify(record)).join('\n') + '\n');
      for (const record of records) handles[ids.indexOf(agent)]!.bus.emit(ev(record));
    };
    const samples: { round: number; loadedHeap: number; postGcHeap: number; loadedRss: number; postGcRss: number; residentBytes: number; collected: number }[] = [];
    const weak: WeakRef<object>[] = [];
    try {
      for (const id of ids.slice(1)) {
        const path = join(home, 'sessions/ws/s1/agents', id, 'wire.jsonl');
        await mkdir(dirname(path), { recursive: true });
        await writeFixtureFile(path, '');
      }
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      for (const id of ids.slice(1)) await service.ensureAgentHistory('s1', id);
      vi.mocked(writeFixtureFile).mockClear();
      vi.mocked(appendFixtureFile).mockClear();
      vi.mocked(fsPromises.readFile).mockClear();
      await collect();
      const baseline = process.memoryUsage();
      for (let round = 1; round <= 4; round++) {
        for (const id of ids) {
          for (let turn = (round - 1) * 4 + 1; turn <= round * 4; turn++) {
            await appendTurn(id, turn);
            weak.push(new WeakRef(store.getAgent(id)!.getTurn(`t${turn}`)!));
            weak.push(new WeakRef(store.getAgent(id)!.getTurn(`t${turn}`)!.steps[0]!.frames[0]!));
          }
        }
        vi.mocked(appendFixtureFile).mockClear();
        await collect();
        const loaded = process.memoryUsage();
        for (const owned of gates.values()) owned.release();
        await vi.waitFor(() => expect(ids.every(id => store.getAgent(id)?.getItems().every(item => item.kind !== 'turn'))).toBe(true), { timeout: 15_000 });
        await vi.waitFor(() => expect(service.memoryReport().readLane).toMatchObject({ active: 0, queued: 0 }));
        await collect();
        const released = process.memoryUsage();
        const collected = weak.filter(reference => reference.deref() === undefined).length;
        if (globalThis.gc !== undefined) expect(collected).toBe(weak.length);
        samples.push({ round, loadedHeap: loaded.heapUsed, postGcHeap: released.heapUsed, loadedRss: loaded.rss, postGcRss: released.rss,
          residentBytes: service.memoryReport().residentBytes, collected });
        for (const id of ids) gates.set(id, gate());
      }
      if (globalThis.gc !== undefined) {
        const warm = samples.slice(1).map(sample => sample.postGcHeap);
        expect(Math.max(...warm) - Math.min(...warm)).toBeLessThanOrEqual(12 << 20);
      }
      let reread = 0;
      for (const id of ids) for (let turn = 1; turn <= 16; turn++) {
        const entity = await readReleasedTurn(service, id, `t${turn}`);
        expect(entity.prompt).toBe(body(id, turn, 'prompt'));
        expect(entity.steps).toHaveLength(1);
        expect(entity.steps[0]?.frames).toHaveLength(1);
        expect(entity.steps[0]?.frames[0]).toMatchObject({ kind: 'tool', toolCallId: `c${turn}`, output: body(id, turn, 'output') });
        reread++;
      }
      await appendTurn('main', 100);
      handles[0]!.bus.emit(ev({ type: 'turn.prompt', turnId: 101, promptId: 'active', input: [{ type: 'text', text: 'active fact' }], origin: { kind: 'user' }, time: 302_000 }));
      for (const owned of gates.values()) owned.release();
      await vi.waitFor(() => expect(store.getAgent('main')?.getTurn('t100')).toBeUndefined(), { timeout: 10_000 });
      expect(store.getAgent('main')?.getTurn('t101')).toMatchObject({ state: 'running', prompt: 'active fact' });
      expect(reread).toBe(48);
      console.log('multi-agent-resident-plateau', { agents: 3, rounds: 4, turns: 48, payloadBytes: 24 << 20, baseline: { heap: baseline.heapUsed, rss: baseline.rss },
        samples, weakReferences: weak.length, reread, gc: globalThis.gc !== undefined, eventLoopDelay: service.memoryReport().eventLoopDelay,
        maxRss: process.resourceUsage().maxRSS * 1024 });
    } finally { for (const owned of gates.values()) owned.release(); service.dispose(); await database.close(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
  }, 120_000);

  it('releases flushed tool turns and keeps the running turn and its tool lookup', async () => {
    const home = await seedWireHome(undefined, true);
    const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
    const agents = new FakeAgents();
    const gate = () => {
      let release!: () => void;
      return { promise: new Promise<void>(resolve => { release = resolve; }), release: () => release() };
    };
    const currentGate = gate();
    const main = agents.add('main', { wire: { ...stubAgentWire(), flush: () => currentGate.promise } });
    const service = new TranscriptService({
      homeDir: home,
      residentLimits: { tailTurns: 0, maxBytes: 1 << 20 },
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
    });
    const database = HistoryNavigationDb.lazy(join(home, 'navigation.sqlite'));
    const navigation = new HistoryLocatorStore(database, service);
    service.setHistoryLocatorReader(() => navigation);
    const turnRecords = (id: number, text: string, ended = true) => [
      { type: 'turn.prompt', turnId: id, promptId: `p${id}`, input: [{ type: 'text', text }], origin: { kind: 'user' }, time: id * 2000 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: id, step: 1, uuid: `s${id}` } },
      { type: 'context.append_loop_event', event: { type: 'tool.call', turnId: id, stepUuid: `s${id}`, uuid: `f${id}`, toolCallId: `c${id}`, name: 'Read', args: { path: `file-${id}` } } },
      { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: `c${id}`, result: { output: `out-${id}`, isError: false } } },
      ...(ended ? [{ type: 'turn.ended', turnId: id, reason: 'completed', time: id * 2000 + 1000 }] : []),
    ];
    const emit = (rows: Record<string, unknown>[]) => { for (const record of rows) main.bus.emit(ev(record)); };
    const persist = (rows: Record<string, unknown>[]) => appendFixtureFile(path, rows.map(record => JSON.stringify(record)).join('\n') + '\n');
    try {
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      const transcript = store.getAgent('main')!;

      for (let id = 1; id <= 11; id += 1) {
        const rows = turnRecords(id, `turn-${id}`);
        await persist(rows);
        emit(rows);
      }
      await persist(turnRecords(12, 'running-12', false));
      emit(turnRecords(12, 'running-12', false));

      currentGate.release();
      await vi.waitFor(() => {
        expect(transcript.getTurn('t0')).toBeUndefined();
        for (let id = 1; id <= 11; id++) {
          expect(transcript.getTurn(`t${id}`)).toBeUndefined();
        }
      }, { timeout: 15_000 });

      expect(transcript.getTurn('t12')).toMatchObject({ state: 'running', prompt: 'running-12' });
      for (let id = 1; id <= 11; id++) {
        expect(transcript.getToolCall(`c${id}`)).toBeUndefined();
      }
      expect(transcript.getToolCall('c12')?.turnId).toBe('t12');

      const reread = await service.readCanonicalEntity('s1', 'main', { kind: 'turn', id: 't1' }, new AbortController().signal) as TranscriptTurn;
      expect(reread.prompt).toBe('turn-1');
      expect(reread.steps[0]?.frames[0]).toMatchObject({ kind: 'tool', toolCallId: 'c1', output: 'out-1' });
    } finally {
      currentGate.release();
      service.dispose();
      await database.close();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 30_000);

  it('bounds concurrent residency maintenance globally across many agents and aborts queued and active passes on session close', async () => {
    const home = await seedWireHome(undefined, true);
    const rosters = [new FakeAgents('s1'), new FakeAgents('s2')];
    const interactions = rosters.map(() => new SessionInteractionService(new TestSessionStateService()));
    const sessions = rosters.map((agents, index) => fakeSession(interactions[index]!, agents));
    const base = fakeCoreWithAgents(interactions[0]!, rosters[0]!);
    const core = {
      accessor: {
        get: (token: unknown) =>
          token === ISessionManager
            ? { get: (id: string) => sessions[Number(id.slice(1)) - 1], list: () => sessions }
            : base.accessor.get(token as never),
      },
    } as unknown as Scope;
    let activeFlushes = 0;
    let peakFlushes = 0;
    let totalFlushes = 0;
    let activeS2Flushes = 0;
    let peakS2Flushes = 0;
    let holdSessionOne = false;
    const heldResolvers: Array<() => void> = [];
    const makeWire = (sessionIndex: number) => ({
      ...stubAgentWire(),
      flush: async () => {
        if (holdSessionOne && sessionIndex === 0) {
          await new Promise<void>(resolve => { heldResolvers.push(resolve); });
          return;
        }
        if (holdSessionOne && sessionIndex === 1) {
          activeS2Flushes += 1;
          peakS2Flushes = Math.max(peakS2Flushes, activeS2Flushes);
          try {
            await new Promise<void>(resolve => { setTimeout(resolve, 40); });
          } finally {
            activeS2Flushes -= 1;
          }
          return;
        }
        activeFlushes += 1;
        totalFlushes += 1;
        peakFlushes = Math.max(peakFlushes, activeFlushes);
        try {
          await new Promise<void>(resolve => { setTimeout(resolve, 40); });
        } finally {
          activeFlushes -= 1;
        }
      },
    });
    const service = new TranscriptService({
      homeDir: home,
      core,
      residentLimits: { tailTurns: 0, maxBytes: 1 },
    });
    const navigation = new HistoryNavigation(join(home, 'navigation.sqlite'), service);
    service.setHistoryLocatorReader(() => navigation);
    const agentIds = ['main', 'child-1', 'child-2', 'child-3', 'child-4'];
    const handles: Array<{ sessionId: string; agentId: string; wirePath: string; bus: ReturnType<FakeAgents['add']>['bus'] }> = [];
    const records = (turnId: number, text: string) => [
      { type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text }], origin: { kind: 'user' }, time: turnId * 2000 },
      { type: 'turn.ended', turnId, reason: 'completed', time: turnId * 2000 + 1000 },
    ];
    try {
      for (let s = 0; s < 2; s += 1) {
        const sessionId = `s${s + 1}`;
        for (const agentId of agentIds) {
          const wirePath = join(home, 'sessions/ws', sessionId, 'agents', agentId, 'wire.jsonl');
          await mkdir(dirname(wirePath), { recursive: true });
          await writeFixtureFile(wirePath, '');
          const added = rosters[s]!.add(agentId, { wire: makeWire(s) });
          handles.push({ sessionId, agentId, wirePath, bus: added.bus });
        }
        service.forSessionLive(sessionId);
        await service.whenReady(sessionId);
        for (const agentId of agentIds.slice(1)) await service.ensureAgentHistory(sessionId, agentId);
      }
      for (const handle of handles) {
        const rows = records(1, `${handle.sessionId}:${handle.agentId}:1`);
        await appendFixtureFile(handle.wirePath, rows.map(record => JSON.stringify(record)).join('\n') + '\n');
        for (const record of rows) handle.bus.emit(ev(record));
      }
      await vi.waitFor(() => {
        for (const handle of handles) {
          expect(service.forSessionLive(handle.sessionId)?.getAgent(handle.agentId)?.getTurn('t1')).toBeUndefined();
        }
      }, { timeout: 20_000 });
      expect(totalFlushes).toBeGreaterThanOrEqual(10);
      expect(peakFlushes).toBeLessThanOrEqual(RESIDENCY_MAINTENANCE_MAX_CONCURRENT);

      holdSessionOne = true;
      for (const handle of handles) {
        const rows = records(2, `${handle.sessionId}:${handle.agentId}:2`);
        await appendFixtureFile(handle.wirePath, rows.map(record => JSON.stringify(record)).join('\n') + '\n');
        for (const record of rows) handle.bus.emit(ev(record));
      }
      await vi.waitFor(() => expect(heldResolvers.length).toBeGreaterThan(0), { timeout: 10_000 });
      service.dropSession('s1');
      await vi.waitFor(() => {
        for (const handle of handles.filter(item => item.sessionId === 's2')) {
          expect(service.forSessionLive('s2')?.getAgent(handle.agentId)?.getTurn('t2')).toBeUndefined();
        }
      }, { timeout: 20_000 });
      expect(peakFlushes).toBeLessThanOrEqual(RESIDENCY_MAINTENANCE_MAX_CONCURRENT);
      expect(peakS2Flushes).toBeLessThanOrEqual(RESIDENCY_MAINTENANCE_MAX_CONCURRENT);
      expect(service.memoryReport().liveSessions).toBe(1);
    } finally {
      for (const release of heldResolvers) release();
      service.dispose();
      await navigation.close();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 30_000);

  it('releases a flushed 288-frame turn and cold-reads every original tool result', async () => {
    const home = await seedWireHome(undefined, true);
    const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
    let releaseFlush!: () => void;
    const flushing = new Promise<void>(resolve => { releaseFlush = resolve; });
    const agents = new FakeAgents();
    const main = agents.add('main', { wire: { ...stubAgentWire(), flush: async () => flushing,
      verifyTranscriptLiveEpoch: async () => false, isTranscriptLiveEpochVerified: () => false } });
    const service = new TranscriptService({ homeDir: home,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      residentLimits: { tailTurns: 0, maxBytes: 1 << 20 }, opsJournalLimits: { maxAgentBytes: 64 << 10, maxTotalBytes: 64 << 10 } });
    const database = HistoryNavigationDb.lazy(join(home, 'navigation.sqlite'));
    const navigation = new HistoryLocatorStore(database, service);
    service.setHistoryLocatorReader(() => navigation);
    try {
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      const append = async (records: Record<string, unknown>[]) => {
        await appendFixtureFile(path, records.map(record => JSON.stringify(record)).join('\n') + '\n');
        for (const record of records) main.bus.emit(ev(record));
      };
      await append([
        { type: 'turn.prompt', turnId: 1, promptId: 'p1', input: [{ type: 'text', text: 'read all parts' }], origin: { kind: 'user' }, time: 3_000 },
        { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 1, step: 1, uuid: 's1' } },
      ]);
      const output = (index: number) => `${index}:` + 'x'.repeat(32 << 10);
      for (let index = 0; index < 288; index++) await append([
        { type: 'context.append_loop_event', event: { type: 'tool.call', turnId: 1, stepUuid: 's1', uuid: `f${index}`, toolCallId: `c${index}`, name: 'Read', args: {} } },
        { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: `c${index}`, result: { output: output(index), isError: false } } },
      ]);
      await append([{ type: 'turn.ended', turnId: 1, reason: 'completed', time: 4_000 }]);
      expect((await fsPromises.stat(path)).size).toBeGreaterThan(8 << 20);
      const oldTurn = new WeakRef(store.getAgent('main')!.getTurn('t1')!);
      const oldFrame = new WeakRef(store.getAgent('main')!.getTurn('t1')!.steps[0]!.frames[0]!);
      releaseFlush();
      await vi.waitFor(() => expect(store.getAgent('main')?.getTurn('t1')).toBeUndefined(), { timeout: 15_000 });
      if (globalThis.gc !== undefined) {
        for (let pass = 0; pass < 4; pass++) { await new Promise<void>(resolve => setImmediate(resolve)); globalThis.gc(); }
        expect(oldTurn.deref()).toBeUndefined();
        expect(oldFrame.deref()).toBeUndefined();
      }
      const reread = await readReleasedTurn(service, 'main', 't1');
      const frames = reread.steps.flatMap(step => step.frames);
      expect(frames).toHaveLength(288);
      for (const [index, frame] of frames.entries()) expect(frame).toMatchObject({ kind: 'tool', toolCallId: `c${index}`, output: output(index) });
    } finally { releaseFlush(); service.dispose(); await database.close(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
  }, 40_000);

  it('cancels residency maintenance during flush and releases the closed main store', async () => {
    const home = await seedWireHome(undefined, true);
    const agents = new FakeAgents();
    let started = false;
    let finishFlush!: () => void;
    const flushGate = new Promise<void>(resolve => { finishFlush = resolve; });
    const main = agents.add('main', { wire: { ...stubAgentWire(), flush: async () => {
      started = true; await flushGate;
    } } });
    const service = new TranscriptService({ homeDir: home, residentLimits: { tailTurns: 0, maxBytes: 1 },
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents) });
    let store: TranscriptStore | undefined;
    try {
      store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      main.bus.emit(ev({ type: 'turn.prompt', turnId: 1, promptId: 'pending', input: [{ type: 'text', text: 'pending persistence' }], origin: { kind: 'user' }, time: 3000 }));
      main.bus.emit(ev({ type: 'turn.ended', turnId: 1, reason: 'completed', time: 4000 }));
      await vi.waitFor(() => expect(started).toBe(true));
      const resident = new WeakRef(store);
      service.dropSession('s1'); store = undefined;
      await vi.waitFor(() => expect(service.memoryReport().readLane).toMatchObject({ active: 0, queued: 0 }));
      if (globalThis.gc !== undefined) {
        for (let pass = 0; pass < 4; pass++) { await new Promise<void>(resolve => setImmediate(resolve)); globalThis.gc(); }
        expect(resident.deref()).toBeUndefined();
      }
      expect(service.memoryReport()).toMatchObject({ liveSessions: 0, residentBytes: 0 });
    } finally { finishFlush(); service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
  });

  it('releases flushed turns without replaying an unverified wire', async () => {
    const home = await seedWireHome(undefined, true);
    const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    await writeFixtureFile(join(dirname(path), WIRE_TRANSCRIPT_RECEIPT_KEY), JSON.stringify({ format: 1, epoch: 'legacy-open', state: 'open', trusted: false }));
    const verify = vi.fn(async () => false);
    const agents = new FakeAgents();
    const main = agents.add('main', { wire: { ...stubAgentWire(), verifyTranscriptLiveEpoch: verify, isTranscriptLiveEpochVerified: () => false } });
    const reader = vi.fn(streamWireRecords);
    const service = new TranscriptService({ homeDir: home, wireRecordReader: reader, residentLimits: { tailTurns: 1, maxBytes: 1024 },
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents) });
    try {
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      expect(reader).toHaveBeenCalledTimes(1);
      const records = [1, 2].flatMap((turnId) => [
        { type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text: 'read' }], origin: { kind: 'user' }, time: turnId * 2000 },
        { type: 'context.append_loop_event', event: { type: 'step.begin', turnId, step: 1, uuid: `s${turnId}` } },
        { type: 'context.append_loop_event', event: { type: 'tool.call', turnId, stepUuid: `s${turnId}`, uuid: `f${turnId}`, toolCallId: `c${turnId}`, name: 'Read', args: {} } },
        { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: `c${turnId}`, result: { output: 'x'.repeat(8192), isError: false } } },
        { type: 'turn.ended', turnId, reason: 'completed', time: turnId * 2000 + 1000 },
      ]);
      await appendFixtureFile(path, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
      for (const record of records) main.bus.emit(ev(record));
      await vi.waitFor(() => expect(store.getAgent('main')?.getTurn('t1')).toBeUndefined());
      expect(reader).toHaveBeenCalledTimes(1);
      expect(store.getAgent('main')?.snapshot().toolCallCountKnown).toBe(false);
    } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
  });

  it('serves a bounded first-screen tail while full main replay and wire verification remain pending', async () => {
    const home = await seedWireHome();
    const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    await appendFile(path, Array.from({ length: 48 }, (_, turnId) => JSON.stringify({
      type: 'turn.prompt', turnId: turnId + 1, promptId: `p-${turnId + 1}`,
      input: [{ type: 'text', text: `question ${turnId + 1} ${'x'.repeat(48_000)}` }], origin: { kind: 'user' }, time: 10_000 + turnId,
    })).join('\n') + '\n');
    await writeFixtureFile(join(dirname(path), WIRE_TRANSCRIPT_RECEIPT_KEY), JSON.stringify({ format: 1, epoch: 'legacy-open', state: 'open', trusted: false }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const verify = vi.fn(async () => { await gate; return false; });
    const agents = new FakeAgents();
    const main = agents.add('main', { wire: { ...stubAgentWire(), verifyTranscriptLiveEpoch: verify, isTranscriptLiveEpochVerified: () => false } });
    const reads: { start?: number; end?: number }[] = [];
    const service = new TranscriptService({ homeDir: home,
      wireRecordReader: async (wirePath, options) => {
        reads.push({ start: options.startByteOffset, end: options.endByteOffset });
        return streamWireRecords(wirePath, options);
      },
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents, undefined, home) });
    try {
      service.forSessionLive('s1');
      await vi.waitFor(() => expect(verify).toHaveBeenCalled());
      let page: Awaited<ReturnType<typeof service.ensureAgentHistory>>;
      const pending = service.ensureAgentHistory('s1', 'main', { tailFirst: true }).then((value) => { page = value; });
      await vi.waitFor(() => expect(page).toBeDefined(), { timeout: 500 });
      expect(page!.getItems().at(-1)).toMatchObject({ kind: 'turn', turnId: 't48' });
      expect(page!.snapshot()).toMatchObject({ toolCallCountKnown: false, hasMoreOlder: true });
      expect(reads.every((read) => read.end !== undefined && (read.start ?? 0) > 0)).toBe(true);
      const cursor = service.getTranscriptCursor('s1', 'main');
      expect(cursor).toMatchObject({ seq: expect.any(Number) });
      await pending;
      main.bus.emit(ev({ type: 'turn.started', turnId: 49, origin: { kind: 'user' }, prompt: 'main live while its old proof waits' }));
      expect(page?.getTurn('t49')).toMatchObject({ prompt: 'main live while its old proof waits' });
      expect(service.getTranscriptCursor('s1', 'main')).toMatchObject({ seq: cursor.seq + 1, epoch: cursor.epoch });
      await expect(service.ensureAgentHistory('s1', 'main', { tailFirst: true })).resolves.toBe(page);
      const childPath = join(dirname(dirname(path)), 'child', 'wire.jsonl');
      await mkdir(dirname(childPath), { recursive: true });
      await writeFixtureFile(childPath, await fsPromises.readFile(path));
      const child = agents.add('child', { wire: { ...stubAgentWire(), verifyTranscriptLiveEpoch: verify, isTranscriptLiveEpochVerified: () => false } });
      const childPage = await readSessionViewTranscriptPage(service, 's1', { agentId: 'child' });
      expect(childPage).toMatchObject({ agent_id: 'child' });
      expect(childPage?.items.at(-1)).toMatchObject({ turnId: 't48' });
      expect(childPage?.coverage).toMatchObject({ kind: 'unknown' });
      expect(verify.mock.calls.length).toBeGreaterThan(1);
      child.bus.emit(ev({ type: 'turn.started', turnId: 49, origin: { kind: 'user' }, prompt: 'child live while main proof waits' }));
      expect(service.forSessionLive('s1')?.getAgent('child')?.getTurn('t49')).toMatchObject({ prompt: 'child live while main proof waits' });
      const controller = new AbortController(); controller.abort();
      await expect(service.ensureAgentHistory('s1', 'main', { tailFirst: true, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
      release();
      await service.whenReady('s1');
      expect(page?.getTurn('t49')).toMatchObject({ prompt: 'main live while its old proof waits' });
      const full = await service.ensureAgentHistory('s1', 'main', { fullHistory: true });
      expect(full?.getTurn('t0')).toBeDefined();
      expect(full?.getTurn('t49')).toMatchObject({ prompt: 'main live while its old proof waits' });
    } finally {
      release();
      await service.whenReady('s1');
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it.each(['main', 'child'])('seeds twenty turns before an opaque checkpoint tail for %s without replaying the wire head', async (agentId) => {
    const home = await seedWireHome();
    const path = join(home, 'sessions', 'ws', 's1', 'agents', agentId, 'wire.jsonl');
    await mkdir(dirname(path), { recursive: true });
    const records = Array.from({ length: 72 }, (_, turnId) => [
      { type: 'turn.prompt', turnId, promptId: `p${turnId}`, time: turnId * 2000, origin: { kind: 'user' }, input: [{ type: 'text', text: `question ${turnId}` }] },
      { type: 'llm.request', time: turnId * 2000 + 1, messages: 'x'.repeat(850_000) },
      { type: 'turn.ended', turnId, reason: 'completed', time: turnId * 2000 + 1000 },
    ]).flat();
    await writeFixtureFile(path, records.map(record => JSON.stringify(record)).join('\n') + '\n');
    await appendFixtureFile(path, Array.from({ length: 8 }, () => JSON.stringify({ type: 'profile.dynamic_snapshot', snapshot: 'x'.repeat(180_000) })).join('\n') + '\n');
    await appendFixtureFile(path, JSON.stringify({ type: 'profile.dynamic_snapshot', snapshot: 'x'.repeat(2 << 20) }) + '\n');
    const base = (await fsPromises.stat(path)).size;
    await appendFixtureFile(path, JSON.stringify({ type: 'context_rebuild.reported', time: 200_000 }) + '\n');
    await writeFixtureFile(join(dirname(path), WIRE_TRANSCRIPT_RECEIPT_KEY), JSON.stringify({ format: 2, state: 'open', trusted: false, epoch: 'checkpoint-restore' }));
    const agents = new FakeAgents();
    agents.add('main');
    if (agentId !== 'main') agents.add(agentId);
    const reads: { position: number; length: number }[] = [];
    const open = logicalWire.openLogicalWire;
    const positioned = vi.spyOn(logicalWire, 'openLogicalWire').mockImplementation(async (...args) => {
      const source = await open(...args);
      return source === undefined ? undefined : { ...source, readAt: async (position, length) => {
        if (args[0] === path) reads.push({ position, length });
        return source.readAt(position, length);
      } };
    });
    const service = new TranscriptService({ homeDir: home,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents) });
    try {
      const started = performance.now();
      service.forSessionLive('s1', { tailFirst: true });
      const transcript = await service.ensureAgentHistory('s1', agentId, { tailFirst: true });
      const elapsed = performance.now() - started;
      const visible = transcript?.snapshot({ tailTurns: 20 });
      expect(visible?.items.filter(item => item.kind === 'turn').map(item => item.turnId)).toEqual(Array.from({ length: 20 }, (_, index) => `t${52 + index}`));
      expect(visible?.hasMoreOlder).toBe(true);
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.every(read => read.position > 0 || read.length <= (64 << 10))).toBe(true);
      expect(reads.reduce((total, read) => total + read.length, 0)).toBeLessThan(base / 2);
      const first = await readSessionViewTranscriptPage(service, 's1', { agentId, pageSize: 20 });
      expect(first?.next_cursor).toBeDefined();
      const older = await readSessionViewTranscriptPage(service, 's1', { agentId, beforeItem: first!.next_cursor, pageSize: 20 });
      expect(older?.items.some(item => item.kind === 'turn' && item.ordinal < 52)).toBe(true);
      expect(new Set(first?.items.map(item => item.kind === 'turn' ? item.turnId : item.kind)).size).toBe(first?.items.length);
      process.stdout.write(`${JSON.stringify({ checkpointTailFirstScreen: { agentId, wireBytes: base, turns: 20, elapsedMs: elapsed } })}\n`);
    } finally { positioned.mockRestore(); service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
  });

  it('counts visible turns after undo when discovering the newest twenty', async () => {
    const home = await seedWireHome();
    const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    const records = Array.from({ length: 35 }, (_, turnId) => [
      { type: 'turn.prompt', turnId, origin: { kind: 'user' }, input: [{ type: 'text', text: `question ${turnId}` }] },
      { type: 'llm.request', messages: 'x'.repeat(40_000) },
      { type: 'turn.ended', turnId, reason: 'completed' },
    ]).flat();
    await writeFixtureFile(path, records.map(record => JSON.stringify(record)).join('\n') + '\n' + JSON.stringify({ type: 'context.undo', count: 15 }) + '\n');
    const service = new TranscriptService({ homeDir: home, core: coldCore() });
    try {
      const baseline = await readColdSessionViewBaseline(service, 's1', 'main', 'delta', new AbortController().signal);
      expect(baseline?.snapshot.items.filter(item => item.kind === 'turn').map(item => item.turnId)).toEqual(Array.from({ length: 20 }, (_, index) => `t${index}`));
    } finally { service.dispose(); await rm(home, { recursive: true, force: true }); }
  });

  it('stops the first-screen tail scan at twenty turns through runTranscriptSeed when tail user appends omit delivery', async () => {
    const home = await mkdtemp(join(tmpdir(), 'transcript-seed-tail-stop-'));
    const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    await mkdir(dirname(path), { recursive: true });
    const line = (record: object) => `${JSON.stringify(record)}\n`;
    const turnRecords = (turnId: number, withTool = false): object[] => {
      const promptId = `p-${turnId}`;
      const records: object[] = [
        { type: 'turn.prompt', turnId, promptId, input: [{ type: 'text', text: `question ${turnId}` }], origin: { kind: 'user' }, time: 10_000 + turnId * 10 },
        { type: 'context.append_message', message: { id: promptId, role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: `question ${turnId}` }] }, time: 10_000 + turnId * 10 + 1 },
      ];
      if (withTool) {
        records.push(
          { type: 'context.append_loop_event', event: { type: 'step.begin', turnId, uuid: `step-${turnId}`, step: 1 } },
          { type: 'context.append_loop_event', event: { type: 'tool.call', turnId, stepUuid: `step-${turnId}`, uuid: `call-${turnId}`, toolCallId: `call-${turnId}`, name: 'Read', args: {} } },
          { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: `call-${turnId}`, uuid: `result-${turnId}`, result: { output: `tool output ${turnId}`, isError: false } } },
        );
      }
      records.push({ type: 'turn.ended', turnId, reason: 'completed', time: 10_000 + turnId * 10 + 5 });
      return records;
    };
    const cutTurnId = 60;
    const tailStart = cutTurnId + 1;
    const tailCount = 24;
    const head = Array.from({ length: cutTurnId }, (_, turnId) => turnRecords(turnId)).flat().map(line).join('');
    const cutPromptLine = JSON.stringify({ type: 'turn.prompt', turnId: cutTurnId, promptId: `p-${cutTurnId}`,
      input: [{ type: 'text', text: `question ${cutTurnId}` }], origin: { kind: 'user' }, time: 10_000 + cutTurnId * 10 }) + '\n';
    const cutRest = [
      { type: 'context.append_message', message: { id: `p-${cutTurnId}`, role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: `question ${cutTurnId}` }] }, time: 10_000 + cutTurnId * 10 + 1 },
      { type: 'turn.ended', turnId: cutTurnId, reason: 'completed', time: 10_000 + cutTurnId * 10 + 5 },
    ].map(line).join('');
    const tail = Array.from({ length: tailCount }, (_, index) => {
      const turnId = tailStart + index;
      return turnRecords(turnId, turnId === tailStart + tailCount - 2).map(line).join('');
    }).join('');
    const padLine = (padding: number) => JSON.stringify({ type: 'fixture.padding', padding: 'x'.repeat(padding) }) + '\n';
    const promptLen = Buffer.byteLength(cutPromptLine);
    const targetAfterCut = (32 << 20) - promptLen + Math.floor(promptLen / 2);
    const fixedAfterCut = Buffer.byteLength(cutRest + tail);
    const padOverhead = Buffer.byteLength(padLine(0));
    const mediumPadLen = padOverhead + 200_000;
    const mediumCount = Math.floor((targetAfterCut - fixedAfterCut - padOverhead - 1024) / mediumPadLen);
    const finalPad = targetAfterCut - fixedAfterCut - mediumCount * mediumPadLen - padOverhead;
    expect(finalPad).toBeGreaterThan(0);
    const afterCut = cutRest + padLine(200_000).repeat(mediumCount) + padLine(finalPad) + tail;
    const content = head + cutPromptLine + afterCut;
    await writeFixtureFile(path, content);
    const totalSize = Buffer.byteLength(content);
    const promptStart = Buffer.byteLength(head);
    const floor = totalSize - (32 << 20);
    expect(floor).toBeGreaterThan(promptStart);
    expect(floor).toBeLessThan(promptStart + promptLen);
    await writeFixtureFile(join(dirname(path), WIRE_TRANSCRIPT_RECEIPT_KEY), JSON.stringify({ format: 1, epoch: 'legacy-open', state: 'open', trusted: false }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const verify = vi.fn(async () => { await gate; return false; });
    const agents = new FakeAgents();
    const main = agents.add('main', { wire: { ...stubAgentWire(), verifyTranscriptLiveEpoch: verify, isTranscriptLiveEpochVerified: () => false } });
    const core = fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents, undefined, home);
    const readerReads: Array<{ start?: number; end?: number }> = [];
    const service = new TranscriptService({ homeDir: home, core,
      wireRecordReader: async (wirePath, options) => {
        readerReads.push({ start: options.startByteOffset, end: options.endByteOffset });
        return streamWireRecords(wirePath, options);
      } });
    const atReads: Array<{ position: number; length: number }> = [];
    const open = logicalWire.openLogicalWire;
    const positioned = vi.spyOn(logicalWire, 'openLogicalWire').mockImplementation(async (...args) => {
      const source = await open(...args);
      return source === undefined ? undefined : { ...source, readAt: async (position, length) => {
        if (args[0] === path) atReads.push({ position, length });
        return source.readAt(position, length);
      } };
    });
    const eventsDir = join(home, 'events');
    await mkdir(eventsDir, { recursive: true });
    const logger = { warn: vi.fn() };
    const broadcaster = new SessionEventBroadcaster({ eventsDir, core, transcriptService: service, logger });
    const envelopes: Array<Record<string, any>> = [];
    const target: BroadcastTarget = { send: (envelope) => { envelopes.push(envelope as unknown as Record<string, any>); } };
    const timingChannel = channel('kiki.session-view.timing');
    const timingRecords: Array<Record<string, any>> = [];
    const onTiming = (message: unknown) => {
      const record = message as Record<string, any>;
      if (record['sessionId'] === 's1') timingRecords.push(record);
    };
    timingChannel.subscribe(onTiming);
    try {
      await broadcaster.subscribe('s1', target, undefined, { main: 'delta' }, { timing: { generation: 5, viewId: 'view-1' } });
      await vi.waitFor(() => expect(envelopes.some((envelope) => {
        const payload = envelope['payload'] as Record<string, any> | undefined;
        return payload?.['type'] === 'transcript.reset' && payload['agent_id'] === 'main';
      })).toBe(true), { timeout: 15_000 });
      const windowReads = atReads.slice();
      const streamReads = readerReads.slice();
      const totalWindowBytes = windowReads.reduce((sum, read) => sum + read.length, 0);
      const chunkReads = windowReads.filter((read) => read.length > (64 << 10));
      const reset = envelopes.find((envelope) => {
        const payload = envelope['payload'] as Record<string, any> | undefined;
        return payload?.['type'] === 'transcript.reset' && payload['agent_id'] === 'main';
      });
      const snapshot = (reset?.['payload'] as Record<string, any>)['snapshot'] as AgentTranscriptSnapshot;
      const turns = snapshot.items.filter((item): item is TranscriptTurn => item.kind === 'turn');
      const expectedIds = Array.from({ length: 20 }, (_, index) => `t${tailStart + tailCount - 20 + index}`);
      expect(streamReads.filter((read) => read.start === undefined)).toEqual([]);
      expect(chunkReads.length).toBeGreaterThan(0);
      expect(chunkReads.every((read) => read.position >= totalSize - (2 << 20))).toBe(true);
      expect(totalWindowBytes).toBeLessThan(2 << 20);
      expect(turns.map((turn) => turn.turnId)).toEqual(expectedIds);
      expect(turns.map((turn) => turn.prompt)).toEqual(expectedIds.map((_, index) => `question ${tailStart + tailCount - 20 + index}`));
      expect(turns.every((turn) => turn.state === 'completed' && turn.origin?.kind === 'user')).toBe(true);
      const toolTurn = turns.find((turn) => turn.turnId === `t${tailStart + tailCount - 2}`);
      const toolFrames = toolTurn?.steps.flatMap((step) => step.frames) ?? [];
      expect(toolFrames).toContainEqual(expect.objectContaining({ kind: 'tool', toolCallId: `call-${tailStart + tailCount - 2}`, output: `tool output ${tailStart + tailCount - 2}` }));
      expect(snapshot).toMatchObject({ hasMoreOlder: true });
      const mainHistory = timingRecords.find((record) => record['stage'] === 'main_history' && record['outcome'] === 'succeeded');
      const agentBackfill = timingRecords.find((record) => record['stage'] === 'agent_backfill' && record['agentId'] === 'main' && record['outcome'] === 'succeeded');
      expect(mainHistory).toMatchObject({
        tailBytes: expect.any(Number), scannedRecords: expect.any(Number), stopReason: 'tail_turns', flightRole: 'leader',
        laneWaitMs: expect.any(Number), tailScanMs: expect.any(Number), tailScanWallMs: expect.any(Number),
        projectionMs: expect.any(Number), projectionWallMs: expect.any(Number), mergeMs: expect.any(Number),
      });
      expect((mainHistory?.['tailBytes'] as number) ?? 0).toBeGreaterThan(0);
      expect((mainHistory?.['scannedRecords'] as number) ?? 0).toBeGreaterThan(0);
      expect((mainHistory?.['tailScanWallMs'] as number) ?? -1).toBeGreaterThanOrEqual((mainHistory?.['tailScanMs'] as number) ?? 0);
      expect((mainHistory?.['projectionWallMs'] as number) ?? -1).toBeGreaterThanOrEqual((mainHistory?.['projectionMs'] as number) ?? 0);
      expect((mainHistory?.['mergeMs'] as number) ?? -1).toBeGreaterThanOrEqual(0);
      expect(mainHistory?.['fallbackReason']).toBeUndefined();
      expect(agentBackfill).toMatchObject({
        agentId: 'main', viewId: 'view-1', generation: 5, transcriptGeneration: expect.any(Number),
        flightRole: 'waiter', waitExistingMs: expect.any(Number), stopReason: 'tail_turns',
      });
      expect((agentBackfill?.['waitExistingMs'] as number) ?? -1).toBeGreaterThanOrEqual(0);
      expect(agentBackfill?.['tailBytes']).toBeUndefined();
      expect(agentBackfill?.['scannedRecords']).toBeUndefined();
      expect(agentBackfill?.['projectionMs']).toBeUndefined();
      expect(agentBackfill?.['laneWaitMs']).toBeUndefined();
      const secondEnvelopes: Array<Record<string, any>> = [];
      await broadcaster.subscribe('s1', { send: (envelope) => { secondEnvelopes.push(envelope as unknown as Record<string, any>); } }, undefined, { main: 'delta' }, { timing: { generation: 6, viewId: 'view-2' } });
      await vi.waitFor(() => expect(secondEnvelopes.some((envelope) => (envelope['payload'] as Record<string, any> | undefined)?.['type'] === 'transcript.reset')).toBe(true));
      const secondBackfill = timingRecords.find((record) => record['stage'] === 'agent_backfill' && record['viewId'] === 'view-2' && record['outcome'] === 'succeeded');
      expect(secondBackfill?.['flightRole']).toBeUndefined();
      expect(secondBackfill?.['waitExistingMs']).toBeUndefined();
      expect(secondBackfill?.['tailBytes']).toBeUndefined();
      const timingJson = JSON.stringify(timingRecords);
      expect(timingJson).not.toContain('question');
      expect(timingJson).not.toContain('fixture.padding');
      expect(timingJson).not.toContain('wire.jsonl');
      expect(timingJson).not.toContain('tool output');
      const transcript = await service.ensureAgentHistory('s1', 'main', { tailFirst: true });
      expect(transcript?.snapshot().hasMoreOlder).toBe(true);
      main.bus.emit(ev({ type: 'turn.started', turnId: 85, origin: { kind: 'user' }, prompt: 'live after seeded tail' }));
      await vi.waitFor(() => expect(service.forSessionLive('s1')?.getAgent('main')?.getTurn('t85')).toMatchObject({ prompt: 'live after seeded tail' }));
      release();
      await service.whenReady('s1');
      const full = await service.ensureAgentHistory('s1', 'main', { fullHistory: true });
      const fullTurns = full!.snapshot().items.filter((item): item is TranscriptTurn => item.kind === 'turn' && item.turnId !== 't85');
      const fullTail20 = fullTurns.slice(-20);
      expect(turns.map((turn) => ({
        turnId: turn.turnId, prompt: turn.prompt, state: turn.state, originKind: turn.origin.kind,
        tools: turn.steps.flatMap((step) => step.frames).filter((frame) => frame.kind === 'tool').map((frame) => ({ id: frame.toolCallId, output: frame.output })),
      }))).toEqual(fullTail20.map((turn) => ({
        turnId: turn.turnId, prompt: turn.prompt, state: turn.state, originKind: turn.origin.kind,
        tools: turn.steps.flatMap((step) => step.frames).filter((frame) => frame.kind === 'tool').map((frame) => ({ id: frame.toolCallId, output: frame.output })),
      })));
      expect(full?.getTurn('t0')).toMatchObject({ prompt: 'question 0' });
      expect(full?.getTurn('t85')).toMatchObject({ prompt: 'live after seeded tail' });
    } finally {
      release();
      timingChannel.unsubscribe(onTiming);
      await broadcaster.close().catch(() => undefined);
      positioned.mockRestore();
      await service.whenReady('s1').catch(() => undefined);
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 90_000);

  it.each([
    'implicit_user_append',
    'legacy_turn_begin',
    'missing_turn_id',
    'ambiguous_undo_replacement',
  ] as const)('falls back to full replay through runTranscriptSeed for %s without losing turns', async (variant) => {
    const home = await mkdtemp(join(tmpdir(), `transcript-seed-implicit-${variant}-`));
    const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    await mkdir(dirname(path), { recursive: true });
    const line = (record: object) => `${JSON.stringify(record)}\n`;
    const explicitTurn = (turnId: number): object[] => [
      { type: 'turn.prompt', turnId, promptId: `p-${turnId}`, input: [{ type: 'text', text: `explicit ${turnId}` }], origin: { kind: 'user' }, time: 10_000 + turnId * 10 },
      { type: 'context.append_message', message: { id: `p-${turnId}`, role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: `explicit ${turnId}` }] }, time: 10_000 + turnId * 10 + 1 },
      { type: 'turn.ended', turnId, reason: 'completed', time: 10_000 + turnId * 10 + 5 },
    ];
    const implicitOnlyTurn = (index: number): object[] => [
      { type: 'context.append_message', message: { id: `legacy-u-${index}`, role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: `implicit legacy turn ${index}` }] }, time: 10_000 + index * 10 },
      { type: 'context.append_message', message: { id: `legacy-a-${index}`, role: 'assistant', content: [{ type: 'text', text: `reply ${index}` }] }, time: 10_000 + index * 10 + 5 },
    ];
    const padChunk = `${JSON.stringify({ type: 'fixture.padding', padding: 'p'.repeat(200_000) })}\n`;
    const prefix = variant === 'implicit_user_append'
      ? [...implicitOnlyTurn(0), ...implicitOnlyTurn(1)].map(line).join('')
      : [...explicitTurn(0), ...explicitTurn(1)].map(line).join('');
    const tail: object[] = [];
    if (variant === 'implicit_user_append') {
      for (let index = 2; index < 24; index += 1) tail.push(...implicitOnlyTurn(index));
    } else {
      for (let turnId = 2; turnId < 24; turnId += 1) {
        if (turnId === 10 && variant === 'legacy_turn_begin') {
          tail.push(
            { type: 'turn_begin', turnId, user_input: 'legacy begin prompt', time: 10_000 + turnId * 10 },
            { type: 'turn.ended', turnId, reason: 'completed', time: 10_000 + turnId * 10 + 5 },
          );
          continue;
        }
        if (turnId === 10 && variant === 'missing_turn_id') {
          tail.push(
            { type: 'turn.prompt', promptId: 'no-id-prompt', input: [{ type: 'text', text: 'missing id prompt' }], origin: { kind: 'user' }, time: 10_000 + turnId * 10 },
            { type: 'context.append_message', message: { id: 'no-id-prompt', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'missing id prompt' }] }, time: 10_000 + turnId * 10 + 1 },
          );
          continue;
        }
        tail.push(...explicitTurn(turnId));
        if (turnId === 15 && variant === 'ambiguous_undo_replacement') {
          tail.push({ type: 'context.undo', count: 1, replacementPrompt: 'edited replacement prompt', time: 10_000 + turnId * 10 + 8 });
        }
      }
    }
    const tailText = tail.map(line).join('');
    const padCount = Math.ceil(((33 << 20) - Buffer.byteLength(prefix) - Buffer.byteLength(tailText)) / Buffer.byteLength(padChunk));
    const wireText = prefix + padChunk.repeat(padCount) + tailText;
    expect(Buffer.byteLength(wireText)).toBeGreaterThan(32 << 20);
    await writeFixtureFile(path, wireText);
    const agents = new FakeAgents();
    agents.add('main', { wire: { ...stubAgentWire(), verifyTranscriptLiveEpoch: async () => false, isTranscriptLiveEpochVerified: () => false } });
    const core = fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents, undefined, home);
    const readerReads: Array<{ start?: number; end?: number }> = [];
    const service = new TranscriptService({ homeDir: home, core,
      wireRecordReader: async (wirePath, options) => {
        readerReads.push({ start: options.startByteOffset, end: options.endByteOffset });
        return streamWireRecords(wirePath, options);
      } });
    const eventsDir = join(home, 'events');
    await mkdir(eventsDir, { recursive: true });
    const broadcaster = new SessionEventBroadcaster({ eventsDir, core, transcriptService: service, logger: { warn: vi.fn() } });
    const envelopes: Array<Record<string, any>> = [];
    const timingChannel = channel('kiki.session-view.timing');
    const timingRecords: Array<Record<string, any>> = [];
    const onTiming = (message: unknown) => {
      const record = message as Record<string, any>;
      if (record['sessionId'] === 's1') timingRecords.push(record);
    };
    timingChannel.subscribe(onTiming);
    try {
      await broadcaster.subscribe('s1', { send: (envelope) => { envelopes.push(envelope as unknown as Record<string, any>); } }, undefined, { main: 'delta' }, { timing: { generation: 2, viewId: `view-${variant}` } });
      await vi.waitFor(() => expect(envelopes.some((envelope) => (envelope['payload'] as Record<string, any> | undefined)?.['type'] === 'transcript.reset')).toBe(true), { timeout: 15_000 });
      const reset = envelopes.find((envelope) => (envelope['payload'] as Record<string, any> | undefined)?.['type'] === 'transcript.reset');
      const seededSnapshot = (reset?.['payload'] as Record<string, any>)['snapshot'] as AgentTranscriptSnapshot;
      const seededTurns = seededSnapshot.items.filter((item): item is TranscriptTurn => item.kind === 'turn');
      const full = await service.ensureAgentHistory('s1', 'main', { fullHistory: true });
      const fullTurns = full!.snapshot().items.filter((item): item is TranscriptTurn => item.kind === 'turn');
      const fullTail = fullTurns.slice(-seededTurns.length);
      expect(seededTurns.length).toBeGreaterThan(0);
      expect(seededTurns.map((turn) => ({ turnId: turn.turnId, prompt: turn.prompt, state: turn.state })))
        .toEqual(fullTail.map((turn) => ({ turnId: turn.turnId, prompt: turn.prompt, state: turn.state })));
      if (variant === 'implicit_user_append') {
        expect(fullTurns.length).toBe(24);
        expect(fullTurns[0]).toMatchObject({ turnId: 't0', prompt: 'implicit legacy turn 0' });
        expect(fullTurns.at(-1)).toMatchObject({ turnId: 't23', prompt: 'implicit legacy turn 23' });
      }
      if (variant === 'missing_turn_id') {
        expect(fullTurns.some((turn) => turn.prompt === 'missing id prompt')).toBe(true);
      }
      expect(readerReads.some((read) => read.start === undefined)).toBe(true);
      const mainHistory = timingRecords.find((record) => record['stage'] === 'main_history' && record['outcome'] === 'succeeded');
      expect(mainHistory).toMatchObject({
        flightRole: 'leader',
        stopReason: 'window_floor',
        fallbackReason: 'implicit_history',
        replayStartOffset: 0,
        replayBytes: expect.any(Number),
        projectionMs: expect.any(Number),
        projectionWallMs: expect.any(Number),
        mergeMs: expect.any(Number),
      });
      expect((mainHistory?.['replayBytes'] as number) ?? 0).toBeGreaterThan(32 << 20);
      expect((mainHistory?.['projectionWallMs'] as number) ?? -1).toBeGreaterThanOrEqual((mainHistory?.['projectionMs'] as number) ?? 0);
      expect(JSON.stringify(timingRecords)).not.toContain('wire.jsonl');
      expect(JSON.stringify(timingRecords)).not.toContain('implicit legacy turn');
    } finally {
      timingChannel.unsubscribe(onTiming);
      await broadcaster.close().catch(() => undefined);
      await service.whenReady('s1').catch(() => undefined);
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 60_000);

  it('handles managed format, long single turn, undo with steer, and context.clear early stop through runTranscriptSeed', async () => {
    const runSeedScenario = async (
      name: string,
      records: object[],
      expectedStopReason: 'tail_turns' | 'context_clear',
      verifySnapshot: (seeded: AgentTranscriptSnapshot, full: AgentTranscriptSnapshot) => void,
    ) => {
      const home = await mkdtemp(join(tmpdir(), `transcript-seed-${name}-`));
      const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      await mkdir(dirname(path), { recursive: true });
      const content = records.map((record) => `${JSON.stringify(record)}\n`).join('');
      const totalSize = Buffer.byteLength(content);
      expect(totalSize).toBeGreaterThan(2 << 20);
      await writeFixtureFile(path, content);
      const agents = new FakeAgents();
      agents.add('main', { wire: { ...stubAgentWire(), verifyTranscriptLiveEpoch: async () => false, isTranscriptLiveEpochVerified: () => false } });
      const core = fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents, undefined, home);
      const readerReads: Array<{ start?: number; end?: number }> = [];
      const service = new TranscriptService({ homeDir: home, core,
        wireRecordReader: async (wirePath, options) => {
          readerReads.push({ start: options.startByteOffset, end: options.endByteOffset });
          return streamWireRecords(wirePath, options);
        } });
      const atReads: Array<{ position: number; length: number }> = [];
      const open = logicalWire.openLogicalWire;
      const positioned = vi.spyOn(logicalWire, 'openLogicalWire').mockImplementation(async (...args) => {
        const source = await open(...args);
        return source === undefined ? undefined : { ...source, readAt: async (position, length) => {
          if (args[0] === path) atReads.push({ position, length });
          return source.readAt(position, length);
        } };
      });
      const eventsDir = join(home, 'events');
      await mkdir(eventsDir, { recursive: true });
      const broadcaster = new SessionEventBroadcaster({ eventsDir, core, transcriptService: service, logger: { warn: vi.fn() } });
      const envelopes: Array<Record<string, any>> = [];
      const timingChannel = channel('kiki.session-view.timing');
      const timingRecords: Array<Record<string, any>> = [];
      const onTiming = (message: unknown) => {
        const record = message as Record<string, any>;
        if (record['sessionId'] === 's1') timingRecords.push(record);
      };
      timingChannel.subscribe(onTiming);
      try {
        await broadcaster.subscribe('s1', { send: (envelope) => { envelopes.push(envelope as unknown as Record<string, any>); } }, undefined, { main: 'delta' }, { timing: { generation: 1, viewId: `view-${name}` } });
        await vi.waitFor(() => expect(envelopes.some((envelope) => (envelope['payload'] as Record<string, any> | undefined)?.['type'] === 'transcript.reset')).toBe(true), { timeout: 15_000 });
        expect(readerReads.filter((read) => read.start === undefined)).toEqual([]);
        const totalWindowBytes = atReads.reduce((sum, read) => sum + read.length, 0);
        expect(totalWindowBytes).toBeLessThan(totalSize);
        const reset = envelopes.find((envelope) => (envelope['payload'] as Record<string, any> | undefined)?.['type'] === 'transcript.reset');
        const seededSnapshot = (reset?.['payload'] as Record<string, any>)['snapshot'] as AgentTranscriptSnapshot;
        const mainHistory = timingRecords.find((record) => record['stage'] === 'main_history' && record['outcome'] === 'succeeded');
        expect(mainHistory).toMatchObject({ flightRole: 'leader', stopReason: expectedStopReason, mergeMs: expect.any(Number) });
        expect(mainHistory?.['fallbackReason']).toBeUndefined();
        const full = await service.ensureAgentHistory('s1', 'main', { fullHistory: true });
        verifySnapshot(seededSnapshot, full!.snapshot());
      } finally {
        timingChannel.unsubscribe(onTiming);
        await broadcaster.close().catch(() => undefined);
        positioned.mockRestore();
        await service.whenReady('s1').catch(() => undefined);
        service.dispose();
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    };

    const bigPrefix = [
      { type: 'turn.prompt', turnId: 0, promptId: 'p-0', input: [{ type: 'text', text: 'oldest turn' }], origin: { kind: 'user' }, time: 1_000 },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 1_005 },
      ...Array.from({ length: 14 }, () => ({ type: 'fixture.padding', padding: 'x'.repeat(200_000) })),
    ];

    const managedRecords: object[] = [...bigPrefix];
    for (let turnId = 1; turnId <= 24; turnId += 1) {
      managedRecords.push(
        { type: 'turn.prompt', turnId, promptId: `m-${turnId}`, input: [{ type: 'text', text: `managed ${turnId}` }], origin: { kind: 'user' }, time: 2_000 + turnId * 10 },
        { type: 'context.append_message', delivery: 'turn_input', message: { id: `m-${turnId}`, role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: `managed ${turnId}` }] }, time: 2_000 + turnId * 10 + 1 },
        { type: 'turn.ended', turnId, reason: 'completed', time: 2_000 + turnId * 10 + 5 },
      );
    }
    await runSeedScenario('managed', managedRecords, 'tail_turns', (seeded, full) => {
      const seededTurns = seeded.items.filter((item): item is TranscriptTurn => item.kind === 'turn');
      const fullTail = full.items.filter((item): item is TranscriptTurn => item.kind === 'turn').slice(-20);
      expect(seededTurns.map((turn) => turn.turnId)).toEqual(fullTail.map((turn) => turn.turnId));
      expect(seeded.hasMoreOlder).toBe(true);
    });

    const longTurnRecords: object[] = [...bigPrefix];
    for (let turnId = 1; turnId <= 22; turnId += 1) {
      longTurnRecords.push(
        { type: 'turn.prompt', turnId, promptId: `l-${turnId}`, input: [{ type: 'text', text: `long ${turnId}` }], origin: { kind: 'user' }, time: 2_000 + turnId * 10 },
        { type: 'context.append_message', message: { id: `l-${turnId}`, role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: `long ${turnId}` }] }, time: 2_000 + turnId * 10 + 1 },
      );
      if (turnId === 22) {
        longTurnRecords.push({ type: 'context.append_loop_event', event: { type: 'step.begin', turnId, uuid: 'long-step', step: 1 } });
        for (let chunk = 0; chunk < 14; chunk += 1) {
          longTurnRecords.push({ type: 'context.append_loop_event', event: { type: 'assistant.delta', turnId, stepUuid: 'long-step', uuid: `ld-${chunk}`, delta: 'z'.repeat(128 << 10) } });
        }
      }
      longTurnRecords.push({ type: 'turn.ended', turnId, reason: 'completed', time: 2_000 + turnId * 10 + 5 });
    }
    await runSeedScenario('long-single-turn', longTurnRecords, 'tail_turns', (seeded, full) => {
      const seededTurns = seeded.items.filter((item): item is TranscriptTurn => item.kind === 'turn');
      const fullTail = full.items.filter((item): item is TranscriptTurn => item.kind === 'turn').slice(-20);
      expect(seededTurns.map((turn) => turn.turnId)).toEqual(fullTail.map((turn) => turn.turnId));
      expect(seededTurns.at(-1)?.stepsPartial).toBe(true);
    });

    const undoSteerRecords: object[] = [...bigPrefix];
    for (let turnId = 1; turnId <= 25; turnId += 1) {
      undoSteerRecords.push(
        { type: 'turn.prompt', turnId, promptId: `u-${turnId}`, input: [{ type: 'text', text: `undo-steer ${turnId}` }], origin: { kind: 'user' }, time: 2_000 + turnId * 10 },
        { type: 'context.append_message', message: { id: `u-${turnId}`, role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: `undo-steer ${turnId}` }] }, time: 2_000 + turnId * 10 + 1 },
      );
      if (turnId === 20) {
        undoSteerRecords.push(
          { type: 'turn.steer', turnId, promptId: 'steer-20', input: [{ type: 'text', text: 'mid-turn steer' }], origin: { kind: 'user' }, time: 2_000 + turnId * 10 + 2 },
          { type: 'context.append_message', message: { id: 'steer-20', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'mid-turn steer' }] }, time: 2_000 + turnId * 10 + 3 },
        );
      }
      undoSteerRecords.push({ type: 'turn.ended', turnId, reason: 'completed', time: 2_000 + turnId * 10 + 5 });
    }
    undoSteerRecords.push({ type: 'context.undo', count: 2, time: 9_000 });
    await runSeedScenario('undo-steer', undoSteerRecords, 'tail_turns', (seeded, full) => {
      const seededTurns = seeded.items.filter((item): item is TranscriptTurn => item.kind === 'turn');
      const fullTail = full.items.filter((item): item is TranscriptTurn => item.kind === 'turn').slice(-20);
      expect(seededTurns.length).toBe(20);
      expect(seededTurns.map((turn) => ({ turnId: turn.turnId, prompt: turn.prompt })))
        .toEqual(fullTail.map((turn) => ({ turnId: turn.turnId, prompt: turn.prompt })));
    });

    const clearRecords: object[] = [
      ...bigPrefix,
      { type: 'context.clear', time: 5_000 },
      ...Array.from({ length: 3 }, (_, index) => {
        const turnId = 10 + index;
        return [
          { type: 'turn.prompt', turnId, promptId: `c-${turnId}`, input: [{ type: 'text', text: `after clear ${turnId}` }], origin: { kind: 'user' }, time: 6_000 + index * 10 },
          { type: 'context.append_message', message: { id: `c-${turnId}`, role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: `after clear ${turnId}` }] }, time: 6_000 + index * 10 + 1 },
          { type: 'turn.ended', turnId, reason: 'completed', time: 6_000 + index * 10 + 5 },
        ];
      }).flat(),
    ];
    await runSeedScenario('clear-early-stop', clearRecords, 'context_clear', (seeded, full) => {
      const seededTurns = seeded.items.filter((item): item is TranscriptTurn => item.kind === 'turn');
      const fullTurns = full.items.filter((item): item is TranscriptTurn => item.kind === 'turn');
      expect(seededTurns.map((turn) => turn.turnId)).toEqual(['t10', 't11', 't12']);
      expect(seededTurns.map((turn) => turn.prompt)).toEqual(fullTurns.map((turn) => turn.prompt));
    });
  }, 90_000);

  it('handles mid-flight cancellation, view handoff without cross-delivery, and concurrent append through runTranscriptSeed', async () => {
    const home = await mkdtemp(join(tmpdir(), 'transcript-seed-cancel-append-'));
    const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    await mkdir(dirname(path), { recursive: true });
    const records: object[] = [
      { type: 'turn.prompt', turnId: 0, promptId: 'p-0', input: [{ type: 'text', text: 'oldest' }], origin: { kind: 'user' }, time: 1_000 },
      { type: 'turn.ended', turnId: 0, reason: 'completed', time: 1_005 },
      ...Array.from({ length: 10 }, () => ({ type: 'fixture.padding', padding: 'a'.repeat(200_000) })),
      ...Array.from({ length: 22 }, (_, index) => {
        const turnId = index + 1;
        return [
          { type: 'turn.prompt', turnId, promptId: `p-${turnId}`, input: [{ type: 'text', text: `turn ${turnId}` }], origin: { kind: 'user' }, time: 2_000 + turnId * 10 },
          { type: 'context.append_message', message: { id: `p-${turnId}`, role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: `turn ${turnId}` }] }, time: 2_000 + turnId * 10 + 1 },
          { type: 'turn.ended', turnId, reason: 'completed', time: 2_000 + turnId * 10 + 5 },
        ];
      }).flat(),
    ];
    await writeFixtureFile(path, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
    const agents = new FakeAgents();
    const main = agents.add('main', { wire: { ...stubAgentWire(), verifyTranscriptLiveEpoch: async () => false, isTranscriptLiveEpochVerified: () => false } });
    const core = fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents, undefined, home);
    const service = new TranscriptService({ homeDir: home, core });
    let hitReadGate!: () => void;
    const readReached = new Promise<void>((resolve) => { hitReadGate = resolve; });
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    let blockedOnce = false;
    const open = logicalWire.openLogicalWire;
    const positioned = vi.spyOn(logicalWire, 'openLogicalWire').mockImplementation(async (...args) => {
      const source = await open(...args);
      return source === undefined ? undefined : { ...source, readAt: async (position, length) => {
        if (args[0] === path && !blockedOnce && length > (64 << 10)) {
          blockedOnce = true;
          hitReadGate();
          await readGate;
        }
        return source.readAt(position, length);
      } };
    });
    const eventsDir = join(home, 'events');
    await mkdir(eventsDir, { recursive: true });
    const broadcaster = new SessionEventBroadcaster({ eventsDir, core, transcriptService: service, logger: { warn: vi.fn() } });
    const cancelledEnvelopes: Array<Record<string, any>> = [];
    const activeEnvelopes: Array<Record<string, any>> = [];
    const cancelledTarget: BroadcastTarget = { send: (envelope) => { cancelledEnvelopes.push(envelope as unknown as Record<string, any>); } };
    const activeTarget: BroadcastTarget = { send: (envelope) => { activeEnvelopes.push(envelope as unknown as Record<string, any>); } };
    const timingChannel = channel('kiki.session-view.timing');
    const timingRecords: Array<Record<string, any>> = [];
    const onTiming = (message: unknown) => {
      const record = message as Record<string, any>;
      if (record['sessionId'] === 's1') timingRecords.push(record);
    };
    timingChannel.subscribe(onTiming);
    try {
      const cancelController = new AbortController();
      const cancelledSub = broadcaster.subscribe('s1', cancelledTarget, undefined, { main: 'delta' }, { timing: { generation: 1, viewId: 'view-cancelled', signal: cancelController.signal } });
      await readReached;
      const activeSub = broadcaster.subscribe('s1', activeTarget, undefined, { main: 'delta' }, { timing: { generation: 2, viewId: 'view-active' } });
      await vi.waitFor(() => expect(timingRecords.some((record) => record['stage'] === 'subscription_state' && record['viewId'] === 'view-active')).toBe(true));
      cancelController.abort(new DOMException('client switched view', 'AbortError'));
      broadcaster.unsubscribe('s1', cancelledTarget);
      const concurrentAppend = [
        { type: 'turn.prompt', turnId: 23, promptId: 'p-23', input: [{ type: 'text', text: 'concurrent append' }], origin: { kind: 'user' }, time: 8_000 },
        { type: 'context.append_message', message: { id: 'p-23', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'concurrent append' }] }, time: 8_001 },
        { type: 'turn.ended', turnId: 23, reason: 'completed', time: 8_005 },
      ];
      await appendFixtureFile(path, concurrentAppend.map((record) => `${JSON.stringify(record)}\n`).join(''));
      for (const record of concurrentAppend) main.bus.emit(ev(record));
      releaseRead();
      await Promise.allSettled([cancelledSub, activeSub]);
      await vi.waitFor(() => expect(activeEnvelopes.some((envelope) => {
        const payload = envelope['payload'] as Record<string, any> | undefined;
        return payload?.['type'] === 'transcript.reset' && payload['agent_id'] === 'main';
      })).toBe(true), { timeout: 15_000 });
      await vi.waitFor(() => expect(service.forSessionLive('s1')?.getAgent('main')?.getTurn('t23')).toMatchObject({ prompt: 'concurrent append' }));
      expect(cancelledEnvelopes.filter((envelope) => (envelope['payload'] as Record<string, any> | undefined)?.['type'] === 'transcript.reset')).toEqual([]);
      const cancelledTiming = timingRecords.find((record) => record['stage'] === 'agent_backfill' && record['viewId'] === 'view-cancelled' && record['outcome'] === 'cancelled');
      expect(cancelledTiming).toBeDefined();
      const activeTiming = timingRecords.find((record) => record['stage'] === 'agent_backfill' && record['viewId'] === 'view-active' && record['outcome'] === 'succeeded');
      expect(activeTiming).toMatchObject({
        agentId: 'main', viewId: 'view-active', generation: 2, flightRole: 'waiter',
        waitExistingMs: expect.any(Number), stopReason: 'tail_turns',
      });
      expect(activeTiming?.['tailBytes']).toBeUndefined();
      const full = await service.ensureAgentHistory('s1', 'main', { fullHistory: true });
      expect(full?.getTurn('t0')).toMatchObject({ prompt: 'oldest' });
      expect(full?.getTurn('t23')).toMatchObject({ prompt: 'concurrent append' });
    } finally {
      releaseRead();
      timingChannel.unsubscribe(onTiming);
      await broadcaster.close().catch(() => undefined);
      positioned.mockRestore();
      await service.whenReady('s1').catch(() => undefined);
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 60_000);

  it('logs both leader main_history breakdown and waiter through runTranscriptSeed without timing channel subscribers', async () => {
    const runProbe = async (passServiceLogger: boolean, delayMs: number) => {
      const home = await mkdtemp(join(tmpdir(), `transcript-seed-slow-log-${passServiceLogger ? 'svc' : 'ctx'}-${delayMs}-`));
      const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      await mkdir(dirname(path), { recursive: true });
      const records: object[] = [];
      for (let turnId = 0; turnId < 25; turnId += 1) {
        const promptId = `p-${turnId}`;
        records.push(
          { type: 'turn.prompt', turnId, promptId, input: [{ type: 'text', text: `secret prompt ${turnId}` }], origin: { kind: 'user' }, time: 10_000 + turnId * 10 },
          { type: 'context.append_message', message: { id: promptId, role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: `secret prompt ${turnId}` }] }, time: 10_000 + turnId * 10 + 1 },
          { type: 'fixture.padding', padding: 'p'.repeat(93_000) },
          { type: 'turn.ended', turnId, reason: 'completed', time: 10_000 + turnId * 10 + 5 },
        );
      }
      await writeFixtureFile(path, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
      const agents = new FakeAgents();
      agents.add('main', { wire: { ...stubAgentWire(), verifyTranscriptLiveEpoch: async () => false, isTranscriptLiveEpochVerified: () => false } });
      const core = fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents, undefined, home);
      const warnRecords: Array<{ readonly fields: Record<string, any>; readonly message: string }> = [];
      const logger = {
        warn: (fields: unknown, message: string) => {
          warnRecords.push({ fields: (fields ?? {}) as Record<string, any>, message });
        },
      };
      const service = new TranscriptService(passServiceLogger ? { homeDir: home, core, logger } : { homeDir: home, core });
      let delayedOnce = false;
      const open = logicalWire.openLogicalWire;
      const positioned = vi.spyOn(logicalWire, 'openLogicalWire').mockImplementation(async (...args) => {
        const source = await open(...args);
        return source === undefined ? undefined : { ...source, readAt: async (position, length) => {
          if (delayMs > 0 && args[0] === path && !delayedOnce && length > (64 << 10)) {
            delayedOnce = true;
            await new Promise<void>((resolve) => { setTimeout(resolve, delayMs); });
          }
          return source.readAt(position, length);
        } };
      });
      const eventsDir = join(home, 'events');
      await mkdir(eventsDir, { recursive: true });
      const broadcaster = new SessionEventBroadcaster({ eventsDir, core, transcriptService: service, logger });
      const envelopes: Array<Record<string, any>> = [];
      const target: BroadcastTarget = { send: (envelope) => { envelopes.push(envelope as unknown as Record<string, any>); } };
      try {
        expect(channel('kiki.session-view.timing').hasSubscribers).toBe(false);
        await timeSessionViewPhase(
          'attach_subscribe',
          { sessionId: 's1', viewId: 'r1-view', generation: 33 },
          () => broadcaster.subscribe('s1', target, undefined, { main: 'delta' }, {
            timing: { generation: 33, viewId: 'r1-view', logger },
          }),
          { logger },
        );
        await vi.waitFor(() => expect(envelopes.some((envelope) => {
          const payload = envelope['payload'] as Record<string, any> | undefined;
          return payload?.['type'] === 'transcript.reset' && payload['agent_id'] === 'main';
        })).toBe(true), { timeout: 15_000 });
        await service.whenReady('s1');
        const reset = envelopes.find((envelope) => (envelope['payload'] as Record<string, any> | undefined)?.['type'] === 'transcript.reset');
        const snapshot = (reset?.['payload'] as Record<string, any>)['snapshot'] as AgentTranscriptSnapshot;
        return { snapshot, warnRecords };
      } finally {
        await broadcaster.close().catch(() => undefined);
        positioned.mockRestore();
        await service.whenReady('s1').catch(() => undefined);
        service.dispose();
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    };

    for (const passServiceLogger of [true, false]) {
      const { snapshot, warnRecords } = await runProbe(passServiceLogger, 1_100);
      const turns = snapshot.items.filter((item): item is TranscriptTurn => item.kind === 'turn');
      expect(turns.map((turn) => turn.turnId)).toEqual(Array.from({ length: 20 }, (_, index) => `t${index + 5}`));
      expect(snapshot.hasMoreOlder).toBe(true);
      const phaseLogs = warnRecords.filter((entry) => entry.message === 'session view phase').map((entry) => entry.fields);
      const leader = phaseLogs.find((record) => record['stage'] === 'main_history' && record['outcome'] === 'succeeded');
      const waiter = phaseLogs.find((record) => record['stage'] === 'agent_backfill' && record['agentId'] === 'main' && record['outcome'] === 'succeeded');
      const attach = phaseLogs.find((record) => record['stage'] === 'attach_subscribe' && record['outcome'] === 'succeeded');
      expect(leader).toMatchObject({
        sessionId: 's1', agentId: 'main', viewId: 'r1-view', generation: 33,
        flightRole: 'leader', stopReason: 'tail_turns',
        laneWaitMs: expect.any(Number), tailBytes: expect.any(Number), scannedRecords: expect.any(Number),
        tailScanMs: expect.any(Number), tailScanWallMs: expect.any(Number),
        projectionMs: expect.any(Number), projectionWallMs: expect.any(Number), mergeMs: expect.any(Number),
      });
      expect((leader?.['tailBytes'] as number) ?? 0).toBeGreaterThan(0);
      expect((leader?.['scannedRecords'] as number) ?? 0).toBeGreaterThan(0);
      expect((leader?.['tailScanWallMs'] as number) ?? -1).toBeGreaterThanOrEqual((leader?.['tailScanMs'] as number) ?? 0);
      expect((leader?.['projectionWallMs'] as number) ?? -1).toBeGreaterThanOrEqual((leader?.['projectionMs'] as number) ?? 0);
      expect(waiter).toMatchObject({
        sessionId: 's1', agentId: 'main', viewId: 'r1-view', generation: 33,
        flightRole: 'waiter', waitExistingMs: expect.any(Number), stopReason: 'tail_turns',
      });
      expect((waiter?.['waitExistingMs'] as number) ?? 0).toBeGreaterThanOrEqual(1_000);
      expect(waiter?.['tailBytes']).toBeUndefined();
      expect(waiter?.['laneWaitMs']).toBeUndefined();
      expect(waiter?.['projectionMs']).toBeUndefined();
      expect(waiter?.['mergeMs']).toBeUndefined();
      expect(attach?.['flightRole']).toBe('waiter');
      expect(attach?.['tailBytes']).toBeUndefined();
      expect(attach?.['scannedRecords']).toBeUndefined();
      expect(attach?.['laneWaitMs']).toBeUndefined();
      expect(attach?.['projectionMs']).toBeUndefined();
      expect(attach?.['mergeMs']).toBeUndefined();
      const serialized = JSON.stringify(phaseLogs);
      expect(serialized).not.toContain('secret prompt');
      expect(serialized).not.toContain('wire.jsonl');
    }

    const fast = await runProbe(true, 0);
    expect(fast.warnRecords.filter((entry) => entry.message === 'session view phase')).toEqual([]);
  }, 60_000);

  it('bounds string-identified open turns and attributeless tool-result tails', async () => {
    const home = await seedWireHome();
    const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    const records: object[] = [];
    for (let turnId = 0; turnId < 20; turnId++) {
      records.push({ type: 'turn.prompt', turnId, origin: { kind: 'user' }, input: [{ type: 'text', text: `question ${turnId}` }] });
      if (turnId < 19) records.push({ type: 'turn.ended', turnId, reason: 'completed' });
    }
    records.push({ type: 'context.append_loop_event', event: { type: 'step.begin', turnId: '19', uuid: 'open-step', step: 1 } });
    for (let index = 0; index < 16; index++) records.push({ type: 'context.append_loop_event', event: {
      type: 'assistant.delta', turnId: '19', stepUuid: 'open-step', uuid: `delta-${index}`, delta: 'x'.repeat(128 << 10),
    } });
    for (let index = 0; index < 6; index++) records.push({ type: 'context.append_loop_event', event: {
      type: 'tool.result', uuid: `result-${index}`, toolCallId: `call-${index}`, result: { output: 'y'.repeat(256 << 10) },
    } });
    await writeFixtureFile(path, records.map(record => JSON.stringify(record)).join('\n') + '\n');
    const service = new TranscriptService({ homeDir: home, core: coldCore() });
    try {
      const snapshot = await service.readColdPageSnapshot('s1', 'main', value => value, undefined, false, undefined, false, true);
      const turns = snapshot!.items.filter(item => item.kind === 'turn');
      expect(turns.map(turn => turn.turnId)).toEqual(Array.from({ length: 20 }, (_, index) => `t${index}`));
      expect(turns.at(-1)?.stepsPartial).toBe(true);
      expect(service.memoryReport().coldWindowBytes).toBeLessThan(4 << 20);
    } finally { service.dispose(); await rm(home, { recursive: true, force: true }); }
  });

  it('attributes skipped results to the unended turn before the next opening', async () => {
    const home = await seedWireHome();
    const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    const records: object[] = Array.from({ length: 19 }, (_, turnId) => [
      { type: 'turn.prompt', turnId, origin: { kind: 'user' }, input: [{ type: 'text', text: `question ${turnId}` }] },
      { type: 'turn.ended', turnId, reason: 'completed' },
    ]).flat();
    records.push(
      { type: 'turn.prompt', turnId: 19, origin: { kind: 'user' }, input: [{ type: 'text', text: 'unended turn' }] },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: '19', uuid: 'old-step', step: 1 } },
      { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: 'old-call', result: { output: 'x'.repeat(512 << 10) } } },
      { type: 'turn.prompt', turnId: 20, origin: { kind: 'user' }, input: [{ type: 'text', text: 'new turn' }] },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: '20', uuid: 'new-step', step: 1 } },
      { type: 'context.append_loop_event', event: { type: 'assistant.delta', turnId: '20', stepUuid: 'new-step', uuid: 'new-text', delta: 'y'.repeat(768 << 10) } },
      { type: 'turn.ended', turnId: 20, reason: 'completed' },
    );
    await writeFixtureFile(path, records.map(record => JSON.stringify(record)).join('\n') + '\n');
    const service = new TranscriptService({ homeDir: home, core: coldCore() });
    try {
      const snapshot = await service.readColdPageSnapshot('s1', 'main', value => value, undefined, false, undefined, false, true);
      const turns = snapshot!.items.filter(item => item.kind === 'turn');
      expect(turns.map(turn => turn.turnId)).toEqual(Array.from({ length: 20 }, (_, index) => `t${index + 1}`));
      expect(turns.find(turn => turn.turnId === 't19')?.stepsPartial).toBe(true);
      expect(turns.find(turn => turn.turnId === 't20')?.stepsPartial).not.toBe(true);
    } finally { service.dispose(); await rm(home, { recursive: true, force: true }); }
  });

  it.each(['prompt', 'loop event', 'compaction'])('finds twenty turns past a multi-megabyte %s record', async (kind) => {
    const home = await seedWireHome();
    const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    const records: object[] = [];
    for (let turnId = 0; turnId < 25; turnId++) {
      records.push({ type: 'turn.prompt', turnId, origin: { kind: 'user' }, input: [{ type: 'text', text: kind === 'prompt' && turnId === 24 ? 'x'.repeat(2 << 20) : `question ${turnId}` }] });
      if (turnId === 24 && kind === 'loop event') records.push(
        { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: '24', uuid: 'large-step', step: 1 } },
        { type: 'context.append_loop_event', event: { type: 'assistant.delta', turnId: '24', stepUuid: 'large-step', uuid: 'large-text', delta: 'x'.repeat(2 << 20) } },
      );
      records.push({ type: 'turn.ended', turnId, reason: 'completed' });
    }
    if (kind === 'compaction') records.push({ type: 'context.apply_compaction', summary: 'x'.repeat(2 << 20) });
    await writeFixtureFile(path, records.map(record => JSON.stringify(record)).join('\n') + '\n');
    const service = new TranscriptService({ homeDir: home, core: coldCore() });
    try {
      const baseline = await readColdSessionViewBaseline(service, 's1', 'main', 'delta', new AbortController().signal);
      const turns = baseline!.snapshot.items.filter(item => item.kind === 'turn');
      expect(turns.map(turn => turn.turnId)).toEqual(Array.from({ length: 20 }, (_, index) => `t${index + 5}`));
      expect(baseline?.snapshot.hasMoreOlder).toBe(true);
      if (kind === 'loop event') expect(turns.at(-1)?.stepsPartial).toBe(true);
    } finally { service.dispose(); await rm(home, { recursive: true, force: true }); }
  });

  it('opens a small saved transcript without reading its seal or waiting for live verification', async () => {
    const home = await seedWireHomeWithTool();
    const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    const agents = new FakeAgents();
    const verify = vi.fn(async () => false);
    const main = agents.add('main', { wire: { ...stubAgentWire(), verifyTranscriptLiveEpoch: verify, isTranscriptLiveEpochVerified: () => true } });
    const original = await fsPromises.stat(path);
    await writeFixtureFile(path, (await fsPromises.readFile(path, 'utf8')).replace('Hello ', 'Other '));
    expect((await fsPromises.stat(path)).size).toBe(original.size);
    const reader = vi.fn(streamWireRecords);
    const service = new TranscriptService({ homeDir: home, wireRecordReader: reader,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents) });
    const digest = vi.spyOn(transcriptReceipt, 'digestWireBytes');
    const reads = vi.spyOn(fsPromises, 'readFile').mockClear();
    try {
      service.forSessionLive('s1', { tailFirst: true });
      await service.whenReady('s1');
      const visible = await service.ensureAgentHistory('s1', 'main', { tailFirst: true });
      expect(visible?.getTurn('t0')).toBeDefined();
      expect(visible?.snapshot().toolCallCountKnown).toBe(false);
      expect(verify).not.toHaveBeenCalled();
      expect(digest).not.toHaveBeenCalled();
      expect(reads.mock.calls.some(([value]) => typeof value === 'string' && value.endsWith(WIRE_TRANSCRIPT_RECEIPT_KEY))).toBe(false);
      expect(reader).toHaveBeenCalledTimes(1);
      expect((await reader.mock.results[0]!.value).bytesRead).toBe((await fsPromises.stat(path)).size);
      main.bus.emit(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' }, prompt: 'live after small first screen' }));
      expect(visible?.getTurn('t1')?.prompt).toBe('live after small first screen');
      const full = await service.ensureAgentHistory('s1', 'main', { fullHistory: true });
      expect(full?.snapshot().toolCallCountKnown).toBe(false);
      expect(full?.getTurn('t1')?.prompt).toBe('live after small first screen');
      expect(digest).toHaveBeenCalledTimes(1);
      expect(verify).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore(); digest.mockRestore(); service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('verifies explicit full history after an unverified small tail-first opening', async () => {
    const home = await seedWireHome();
    const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    const bytes = await fsPromises.readFile(path);
    await writeFixtureFile(join(dirname(path), WIRE_TRANSCRIPT_RECEIPT_KEY), JSON.stringify({
      format: 2, epoch: 'small-full-history', state: 'sealed', trusted: true,
      wire: { size: bytes.byteLength },
    }));
    const agents = new FakeAgents();
    const verify = vi.fn(async () => true);
    agents.add('main', { wire: { ...stubAgentWire(), verifyTranscriptLiveEpoch: verify, isTranscriptLiveEpochVerified: () => true } });
    const service = new TranscriptService({ homeDir: home,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents) });
    try {
      service.forSessionLive('s1', { tailFirst: true });
      const visible = await service.ensureAgentHistory('s1', 'main', { tailFirst: true });
      expect(visible?.getTurn('t0')?.prompt).toBe('hi');
      expect(visible?.snapshot().toolCallCountKnown).toBe(false);
      expect(verify).not.toHaveBeenCalled();
      const full = await service.ensureAgentHistory('s1', 'main', { fullHistory: true });
      expect(full?.snapshot()).toMatchObject({ toolCallCount: 0, toolCallCountKnown: true, hasMoreOlder: false });
      expect(full?.getTurn('t0')?.prompt).toBe('hi');
      expect(visible?.snapshot().toolCallCountKnown).toBe(false);
      expect(await service.readFullAgentSnapshot('s1', 'main', visible!)).toMatchObject({ toolCallCountKnown: true });
    } finally {
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it.each([true, false])('ends small cold pagination at the file head independently of its seal (%s)', async (sealed) => {
    const home = await seedWireHome();
    const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    await writeFile(path, [0, 1, 2].map(turnId => JSON.stringify({
      type: 'turn.prompt', turnId, promptId: `p${turnId}`, time: 1_000 + turnId,
      input: [{ type: 'text', text: `prompt ${turnId}` }], origin: { kind: 'user' },
    })).join('\n') + '\n');
    const bytes = await fsPromises.readFile(path);
    await writeFixtureFile(join(dirname(path), WIRE_TRANSCRIPT_RECEIPT_KEY), JSON.stringify({
      format: 2, epoch: 'small-pages', state: sealed ? 'sealed' : 'open', trusted: sealed,
      wire: sealed ? { size: bytes.byteLength } : undefined,
    }));
    const reader = vi.fn(streamWireRecords);
    const service = new TranscriptService({ homeDir: home, wireRecordReader: reader, core: coldCore() });
    const digest = vi.spyOn(transcriptReceipt, 'digestWireBytes');
    try {
      const first = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', pageSize: 2 });
      expect(first?.items.map(item => item.kind === 'turn' && item.turnId)).toEqual(['t1', 't2']);
      expect(first?.has_more).toBe(true);
      expect(first?.next_cursor).toBeDefined();
      const older = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', pageSize: 2, beforeItem: first!.next_cursor });
      expect(older?.items.map(item => item.kind === 'turn' && item.turnId)).toEqual(['t0']);
      expect(older?.has_more).toBe(false);
      expect(older?.next_cursor).toBeUndefined();
      expect(older?.coverage).toEqual({ kind: 'unknown', hasMoreOlder: true });
      expect(older?.tool_call_count).toBeUndefined();
      expect(reader).toHaveBeenCalledTimes(1);
      expect(digest).not.toHaveBeenCalled();
      expect((await service.readColdSnapshot('s1', 'main'))?.toolCallCountKnown).toBe(sealed);
    } finally {
      digest.mockRestore(); service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('serves and caches a small cold baseline before legacy whole-wire integrity verification', async () => {
    const home = await seedWireHomeWithTool();
    const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    const reader = vi.fn(streamWireRecords);
    const service = new TranscriptService({ homeDir: home, wireRecordReader: reader, core: coldCore() });
    const digest = vi.spyOn(transcriptReceipt, 'digestWireBytes');
    try {
      const baseline = await readColdSessionViewBaseline(service, 's1', 'main', 'delta', new AbortController().signal);
      expect(baseline?.snapshot.items.some(item => item.kind === 'turn' && item.turnId === 't0')).toBe(true);
      expect(baseline?.snapshot.toolCallCountKnown).toBe(false);
      expect(digest).not.toHaveBeenCalled();
      expect(reader).toHaveBeenCalledTimes(1);
      expect((await reader.mock.results[0]!.value).bytesRead).toBe((await fsPromises.stat(path)).size);
      await expect(readColdSessionViewBaseline(service, 's1', 'main', 'delta', new AbortController().signal)).resolves.toEqual(baseline);
      expect(reader).toHaveBeenCalledTimes(1);
      expect((await service.readColdSnapshot('s1', 'main'))?.toolCallCountKnown).toBe(true);
      expect(digest).toHaveBeenCalledTimes(1);
    } finally {
      digest.mockRestore(); service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it.each([false, true])('bounds the first screen when its leading record spans many windows (only oversized tail: %s)', async (onlyOversizedTail) => {
    const home = await seedWireHomeWithTool();
    const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    await appendFile(path, JSON.stringify({ type: 'context.append_loop_event', event: {
      type: 'tool.result', toolCallId: 'large-result', output: 'x'.repeat(12 << 20),
    } }) + '\n' + (onlyOversizedTail ? '' : JSON.stringify({ type: 'turn.prompt', turnId: 9,
      promptId: 'visible', input: [{ type: 'text', text: 'recent prompt' }], origin: { kind: 'user' }, time: 10_000 }) + '\n'));
    const agents = new FakeAgents();
    agents.add('main');
    const reader = vi.fn(streamWireRecords);
    const service = new TranscriptService({ homeDir: home, wireRecordReader: reader,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents) });
    try {
      service.forSessionLive('s1', { tailFirst: true });
      const visible = await service.ensureAgentHistory('s1', 'main', { tailFirst: true });
      expect(service.memoryReport().coldReads.bytes).toBeLessThan(DEFAULT_TRANSCRIPT_MEMORY_CONFIG.maxAgentBytes);
      expect(service.memoryReport().coldWindowBytes).toBeLessThan(2 << 20);
      expect(visible?.hasMoreOlder).toBe(true);
      expect(visible?.snapshot().toolCallCountKnown).toBe(false);
      if (!onlyOversizedTail) expect(visible?.getTurn('t9')?.prompt).toBe('recent prompt');
      else expect(visible?.getItems()).toEqual([]);
      expect(reader.mock.calls.every(([, options]) => options?.startByteOffset !== undefined)).toBe(true);
    } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
  });

  it('serves the main tail before roster readiness while full history waits for the roster and verification', async () => {
    const home = await seedWireHomeWithTool();
    const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    await appendFile(path, Array.from({ length: 48 }, (_, turnId) => JSON.stringify({
      type: 'turn.prompt', turnId: turnId + 1, promptId: `p-${turnId + 1}`,
      input: [{ type: 'text', text: `question ${turnId + 1} ${'x'.repeat(48_000)}` }], origin: { kind: 'user' }, time: 10_000 + turnId,
    })).join('\n') + '\n');
    await writeFixtureFile(join(dirname(path), WIRE_TRANSCRIPT_RECEIPT_KEY), JSON.stringify({ format: 1, epoch: 'legacy-open', state: 'open', trusted: false }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const verify = vi.fn(async () => { await gate; return false; });
    const roster = Promise.withResolvers<void>();
    const agents = new FakeAgents();
    const main = agents.add('main', { wire: { ...stubAgentWire(), verifyTranscriptLiveEpoch: verify, isTranscriptLiveEpochVerified: () => false } });
    const service = new TranscriptService({ homeDir: home,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents, roster.promise) });
    try {
      const store = service.forSessionLive('s1', { tailFirst: true })!;
      let ready = false;
      const readyWait = service.whenReady('s1').then(() => { ready = true; });
      const visible = await service.ensureAgentHistory('s1', 'main', { tailFirst: true });
      expect(verify).not.toHaveBeenCalled();
      const lastPrompt = 'question 48 ' + 'x'.repeat(48_000);
      expect(visible?.getItems().at(-1)).toMatchObject({ turnId: 't48', prompt: lastPrompt });
      expect(visible?.snapshot().toolCallCountKnown).toBe(false);
      const cursor = service.getTranscriptCursor('s1', 'main');
      const events: { ops: readonly TranscriptOperation[]; seq: number }[] = [];
      service.onSessionOps('s1', (event, position) => { events.push({ ops: event.ops, seq: position.seq }); });
      main.bus.emit(ev({ type: 'turn.started', turnId: 49, origin: { kind: 'user' }, prompt: 'live after first screen' }));
      expect(store.getAgent('main')?.getTurn('t49')).toMatchObject({ prompt: 'live after first screen' });
      expect(events[0]?.seq).toBe(cursor.seq + 1);
      let full: AgentTranscript | undefined;
      const pending = service.ensureAgentHistory('s1', 'main', { fullHistory: true }).then((value) => { full = value; });
      const reopened = await service.ensureAgentHistory('s1', 'main', { tailFirst: true });
      expect(reopened?.getTurn('t48')?.prompt).toBe(lastPrompt);
      expect(ready).toBe(false);
      expect(verify).not.toHaveBeenCalled();
      roster.resolve();
      await readyWait;
      await vi.waitFor(() => expect(verify).toHaveBeenCalled());
      expect(full).toBeUndefined();
      release();
      await pending;
      expect(full?.getTurn('t0')).toBeDefined();
      expect(full?.getTurn('t48')).toBeDefined();
      expect(full?.getTurn('t49')).toMatchObject({ prompt: 'live after first screen' });
      expect(new Set(full?.getItems().map((item) => item.kind === 'turn' ? item.turnId : item.kind)).size).toBe(full?.getItems().length);
    } finally {
      roster.resolve();
      release();
      await service.whenReady('s1');
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('keeps an established unverified main projection after ordinary appends without repeating its full backfill', async () => {
    const home = await seedWireHome();
    const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    await writeFixtureFile(join(dirname(path), WIRE_TRANSCRIPT_RECEIPT_KEY), JSON.stringify({ format: 1, epoch: 'legacy-open', state: 'open', trusted: false }));
    const agents = new FakeAgents();
    agents.add('main', { wire: { ...stubAgentWire(), verifyTranscriptLiveEpoch: async () => false, isTranscriptLiveEpochVerified: () => false } });
    const reader = vi.fn(streamWireRecords);
    const service = new TranscriptService({ homeDir: home, wireRecordReader: reader,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents) });
    try {
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      expect(reader).toHaveBeenCalledTimes(1);
      expect(store.getAgent('main')?.snapshot()).toMatchObject({ toolCallCountKnown: false });
      await appendFixtureFile(path, JSON.stringify({ type: 'turn.ended', turnId: 1, reason: 'completed', time: 3000 }) + '\n');
      await service.ensureAgentHistory('s1', 'main');
      expect(reader).toHaveBeenCalledTimes(1);
      expect(store.getAgent('main')?.snapshot()).toMatchObject({ toolCallCountKnown: false });
      expect(await service.verifyTranscriptLiveCoverage('s1', 'main')).toBe(false);
    } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
  });

  it('does not certify a same-length same-line in-place rewrite of a trusted open wire', async () => {
    const home = await seedWireHome();
    const agents = new FakeAgents();
    agents.add('main');
    const service = new TranscriptService({
      homeDir: home,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
    });
    const ix = new TestInstantiationService();
    const storage = new FileStorageService(home);
    const log = new AppendLogStore(storage);
    const scope = 'sessions/ws/s1/agents/child-tamper';
    const wire = registerTestAgentWire(ix, scope, {
      log, storage, logger: noopLogger, telemetry: noopTelemetryService,
    });
    try {
      await wire.seal();
      await wire.beginTranscriptEpoch!();
      agents.add('child-tamper', { wire, scope, log });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      wire.appendRecord({
        type: 'turn.prompt', turnId: 0, promptId: 'p0',
        input: [{ type: 'text', text: 'a' }], origin: { kind: 'user' }, time: 1_000,
      });
      expect(await wire.verifyTranscriptLiveEpoch!()).toBe(true);
      const path = storage.pathFor(scope, 'wire.jsonl');
      const original = await fsPromises.readFile(path, 'utf8');
      const changed = original.replace('"text":"a"', '"text":"b"');
      expect(changed).not.toBe(original);
      expect(Buffer.byteLength(changed)).toBe(Buffer.byteLength(original));
      expect(changed.split('\n').length).toBe(original.split('\n').length);
      await writeFixtureFile(path, changed);
      expect(await wire.verifyTranscriptLiveEpoch!()).toBe(false);
      const cold = await service.readColdSnapshot('s1', 'child-tamper');
      expect(cold).toMatchObject({ toolCallCountKnown: false, hasMoreOlder: true });
      expect(cold?.items).toEqual([expect.objectContaining({ kind: 'turn', prompt: 'b' })]);
      const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'child-tamper' });
      expect(page?.coverage).toEqual({ kind: 'unknown', hasMoreOlder: true });
      expect(page?.tool_call_count).toBeUndefined();
      expect(page?.items).toEqual([expect.objectContaining({ kind: 'turn', prompt: 'b' })]);
      wire.appendRecord({ type: 'turn.ended', turnId: 0, reason: 'completed', time: 2_000 });
      expect(await wire.verifyTranscriptLiveEpoch!()).toBe(false);
      await wire.sealTranscriptEpoch!();
      const sealed = parseWireTranscriptReceipt(JSON.parse(
        (await fsPromises.readFile(join(dirname(path), WIRE_TRANSCRIPT_RECEIPT_KEY), 'utf8')),
      ));
      expect(sealed).toMatchObject({ state: 'sealed', trusted: false });
      agents.remove('child-tamper');
      expect(await service.readColdSnapshot('s1', 'child-tamper')).toMatchObject({
        toolCallCountKnown: false, hasMoreOlder: true,
      });
    } finally {
      await ix.dispose();
      await log.dispose();
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('serves a healthy open child as full at a verified live watermark, then revokes it on a failed append', async () => {
    const home = await seedWireHome();
    const agents = new FakeAgents();
    agents.add('main');
    const service = new TranscriptService({
      homeDir: home,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
    });
    const ix = new TestInstantiationService();
    const wireStorage = new InMemoryStorageService();
    const wireLog = new AppendLogStore(wireStorage);
    const wire = registerTestAgentWire(ix, 'test/open-child', {
      log: wireLog, storage: wireStorage, logger: noopLogger, telemetry: noopTelemetryService,
    });
    const unexpected: unknown[] = [];
    setUnexpectedErrorHandler((error) => unexpected.push(error));
    try {
      await wire.seal();
      await wire.beginTranscriptEpoch!();
      const child = agents.add('child-open', { wire, scope: 'test/open-child', log: wireLog });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      const prompt = {
        type: 'turn.prompt', turnId: 0, promptId: 'p0', input: [{ type: 'text', text: 'healthy' }],
        origin: { kind: 'user' }, time: 1_000,
      } as const;
      wire.appendRecord(prompt);
      child.bus.emit(ev(prompt));
      const ended = { type: 'turn.ended', turnId: 0, reason: 'completed', time: 2_000 } as const;
      wire.appendRecord(ended);
      child.bus.emit(ev(ended));
      await wire.flush();
      const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'child-open');
      await mkdir(wireDir, { recursive: true });
      await writeFixtureFile(join(wireDir, 'wire.jsonl'), (await wireStorage.read('test/open-child', 'wire.jsonl'))!);
      await writeFixtureFile(join(wireDir, WIRE_TRANSCRIPT_RECEIPT_KEY),
        (await wireStorage.read('test/open-child', WIRE_TRANSCRIPT_RECEIPT_KEY))!);
      service.forSessionLive('s1');
      const established = await service.ensureAgentHistory('s1', 'child-open', { fullHistory: true });
      expect(established?.snapshot().toolCallCountKnown).toBe(true);
      const healthy = await readSessionViewTranscriptPage(service, 's1', { agentId: 'child-open' });
      expect(healthy?.coverage).toEqual({ kind: 'full', hasMoreOlder: false });
      expect(healthy?.items).toEqual([expect.objectContaining({ kind: 'turn', prompt: 'healthy', state: 'completed' })]);
      expect(await service.readColdSnapshot('s1', 'child-open')).toMatchObject({ toolCallCountKnown: true });
      const failed = new Error('live dehydrator failed');
      wire.appendRecord({ type: 'turn.prompt', turnId: 1 }, async () => { throw failed; });
      await expect(wire.flush()).rejects.toBe(failed);
      expect(unexpected).toEqual([failed]);
      const uncertain = await readSessionViewTranscriptPage(service, 's1', { agentId: 'child-open' });
      expect(uncertain?.coverage).toEqual({ kind: 'unknown', hasMoreOlder: true });
      expect(uncertain?.tool_call_count).toBeUndefined();
      expect(service.getMaterializedAgentToolCallCounts('s1', ['child-open']).has('child-open')).toBe(false);
      expect((await service.getAgentToolCallCounts('s1', ['child-open'])).has('child-open')).toBe(false);
      agents.remove('child-open');
      service.dropSession('s1');
      const restarted = new TranscriptService({ homeDir: home, core: coldCore() });
      try {
        expect(await restarted.readColdSnapshot('s1', 'child-open')).toMatchObject({ toolCallCountKnown: false, hasMoreOlder: true });
      } finally {
        restarted.dispose();
      }
    } finally {
      resetUnexpectedErrorHandler();
      await ix.dispose();
      await wireLog.dispose();
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('refuses a disposed child history after a real wire dehydration failure despite a later successful append', async () => {
    const home = await seedWireHome();
    const agents = new FakeAgents();
    agents.add('main');
    const warnings: string[] = [];
    const service = new TranscriptService({
      homeDir: home,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      logger: { warn: (_details, message) => warnings.push(message) },
      residentLimits: { tailTurns: 1, maxBytes: 512 },
    });
    const ix = new TestInstantiationService();
    const wireStorage = new InMemoryStorageService();
    const wireLog = new AppendLogStore(wireStorage);
    const wire = registerTestAgentWire(ix, 'test/child', {
      log: wireLog,
      storage: wireStorage,
      logger: noopLogger,
      telemetry: noopTelemetryService,
    });
    const unexpected: unknown[] = [];
    setUnexpectedErrorHandler((error) => unexpected.push(error));
    try {
      await wire.seal();
      await wire.beginTranscriptEpoch!();
      const child = agents.add('child', { wire, scope: 'test/child', log: wireLog });
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      await service.ensureAgentHistory('s1', 'child');
      const failed = new Error('blob dehydration failed');
      let rejectDehydration!: (error: Error) => void;
      const gate = new Promise<void>((_resolve, reject) => { rejectDehydration = reject; });
      const prompt = {
        type: 'turn.prompt', turnId: 0, promptId: 'missing-prompt',
        input: [{ type: 'text', text: 'only in memory' }], origin: { kind: 'user' }, time: 1_000,
      } as const;
      const ended = { type: 'turn.ended', turnId: 0, reason: 'completed', time: 2_000 } as const;
      wire.appendRecord(prompt, async (record) => { await gate; return record; });
      child.bus.emit(ev(prompt));
      wire.appendRecord(ended);
      child.bus.emit(ev(ended));
      expect(store.getAgent('child')?.getTurn('t0')).toMatchObject({
        state: 'completed', prompt: 'only in memory',
      });
      rejectDehydration(failed);
      await expect(wire.flush()).rejects.toBe(failed);
      expect(unexpected).toEqual([failed]);
      const persistedWire = await wireStorage.read('test/child', 'wire.jsonl');
      expect(Buffer.from(persistedWire!).toString('utf8').trim().split('\n').map((line) => JSON.parse(line).type)).toEqual(['metadata', 'turn.ended']);
      const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'child');
      await mkdir(wireDir, { recursive: true });
      await writeFixtureFile(join(wireDir, 'wire.jsonl'), persistedWire!);
      const acceptance = await wireStorage.read('test/child', WIRE_TRANSCRIPT_RECEIPT_KEY);
      expect(JSON.parse(Buffer.from(acceptance!).toString('utf8'))).toMatchObject({ state: 'open', trusted: true });
      await writeFixtureFile(join(wireDir, WIRE_TRANSCRIPT_RECEIPT_KEY), acceptance!);
      agents.remove('child');
      expect(store.getAgent('child')).toBeUndefined();
      await expect(service.ensureAgentHistory('s1', 'child')).rejects.toThrow('not verified against durable history');
      await expect(service.readColdSnapshot('s1', 'child')).rejects.toThrow('not verified against durable history');
      expect(() => service.getOpsSince('s1', 'child', 0)).toThrow('not verified against durable history');
      expect((await service.getAgentToolCallCounts('s1', ['child'])).has('child')).toBe(false);
      expect(warnings).toContain('transcript: disposed agent wire flush failed; refusing later reads');
      service.dropSession('s1');
      const reopened = new TranscriptService({ homeDir: home, core: coldCore() });
      try {
        const cold = await reopened.readColdSnapshot('s1', 'child');
        expect(cold).toMatchObject({ items: [], toolCallCountKnown: false, hasMoreOlder: true });
        const page = await readSessionViewTranscriptPage(reopened, 's1', { agentId: 'child' });
        expect(page?.coverage).toEqual({ kind: 'unknown', hasMoreOlder: true });
        expect((await reopened.getAgentToolCallCounts('s1', ['child'])).has('child')).toBe(false);
      } finally {
        reopened.dispose();
      }
    } finally {
      resetUnexpectedErrorHandler();
      await ix.dispose();
      await wireLog.dispose();
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('does not certify empty legacy wires or an overwritten sealed wire after restart', async () => {
    const home = await mkdtemp(join(tmpdir(), 'transcript-proof-'));
    const service = new TranscriptService({ homeDir: home, core: coldCore() });
    try {
      const emptyDir = join(home, 'sessions', 'ws', 's1', 'agents', 'empty');
      await mkdir(emptyDir, { recursive: true });
      await writeFixtureFile(join(emptyDir, 'wire.jsonl'), '');
      expect(await service.readColdSnapshot('s1', 'empty')).toMatchObject({
        items: [], toolCallCountKnown: false, hasMoreOlder: true,
      });
      const legacyDir = join(home, 'sessions', 'ws', 's1', 'agents', 'legacy');
      await mkdir(legacyDir, { recursive: true });
      const wirePath = join(legacyDir, 'wire.jsonl');
      const original = `${JSON.stringify({ type: 'turn.prompt', turnId: 0, promptId: 'p', input: [{ type: 'text', text: 'a' }], origin: { kind: 'user' } })}\n`;
      await writeFixtureFile(wirePath, original);
      const unknown = { toolCallCountKnown: false, hasMoreOlder: true };
      expect(await service.readColdSnapshot('s1', 'legacy')).toMatchObject({
        ...unknown, items: [expect.objectContaining({ kind: 'turn', prompt: 'a' })],
      });
      await writeFixtureFile(join(legacyDir, WIRE_TRANSCRIPT_RECEIPT_KEY), JSON.stringify({
        format: 1, epoch: 'interrupted', state: 'open', trusted: true,
      }));
      expect(await service.readColdSnapshot('s1', 'legacy')).toMatchObject(unknown);
      await sealFixtureWire(wirePath);
      expect(await service.readColdSnapshot('s1', 'legacy')).toMatchObject({
        items: [expect.objectContaining({ kind: 'turn', prompt: 'a' })],
        toolCallCountKnown: true, hasMoreOlder: false,
      });
      await writeFixtureFile(wirePath, original.replace('"text":"a"', '"text":"b"'));
      expect(await service.readColdSnapshot('s1', 'legacy')).toMatchObject({
        ...unknown, items: [expect.objectContaining({ kind: 'turn', prompt: 'b' })],
      });
    } finally {
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('retains a turn with a record over 8 MiB until flush and cold-reads its complete prompt after release', async () => {
    const home = await seedWireHome();
    const scope = 'sessions/ws/s1/agents/oversized';
    const ix = new TestInstantiationService();
    const storage = new FileStorageService(home);
    const log = new AppendLogStore(storage);
    const wire = registerTestAgentWire(ix, scope, { storage, log, logger: noopLogger, telemetry: noopTelemetryService });
    const agents = new FakeAgents();
    agents.add('main');
    const service = new TranscriptService({ homeDir: home, residentLimits: { tailTurns: 0, maxBytes: 1 },
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents) });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    try {
      await wire.seal();
      await wire.beginTranscriptEpoch!();
      const child = agents.add('oversized', { wire, log, scope });
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      await service.ensureAgentHistory('s1', 'oversized');
      const body = 'begin:' + 'x'.repeat(8 << 20) + ':end';
      const prompt = { type: 'turn.prompt', turnId: 1, promptId: 'large', origin: { kind: 'user' },
        input: [{ type: 'text', text: body }], time: 1000 } as const;
      const ended = { type: 'turn.ended', turnId: 1, reason: 'completed', time: 2000 } as const;
      const flush = vi.spyOn(wire, 'flush');
      wire.appendRecord(prompt, async record => { await pending; return record; });
      child.bus.emit(ev(prompt));
      wire.appendRecord(ended);
      child.bus.emit(ev(ended));
      await vi.waitFor(() => expect(flush).toHaveBeenCalled());
      expect(store.getAgent('oversized')?.getTurn('t1')?.prompt).toBe(body);
      release();
      await vi.waitFor(() => expect(store.getAgent('oversized')?.getTurn('t1')).toBeUndefined(), { timeout: 15_000 });
      const cold = new TranscriptService({ homeDir: home, core: coldCore() });
      try {
        const snapshot = await cold.readColdSnapshot('s1', 'oversized');
        expect(snapshot?.items.find((item): item is TranscriptTurn => item.kind === 'turn' && item.turnId === 't1')?.prompt).toBe(body);
      } finally { cold.dispose(); }
    } finally {
      release();
      service.dispose();
      await ix.dispose();
      await log.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 30_000);

  it('reads cached historical counts without materializing transcripts and distinguishes missing history', async () => {
    const home = await seedWireHomeWithTool();
    try {
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents()),
      });
      const materialize = vi.spyOn(service, 'readColdSnapshot');
      expect((await service.getAgentToolCallCounts('s1', ['main', 'agent-missing'])).get('main')).toBe(1);
      expect((await service.getAgentToolCallCounts('s1', ['agent-missing'])).has('agent-missing')).toBe(false);
      expect(materialize).not.toHaveBeenCalled();
      const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      const resumed = [
        { type: 'turn.prompt', turnId: 1, promptId: 'prompt-2', input: [], origin: { kind: 'user' }, time: 6_000 },
        { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 1, step: 1, uuid: 'step-2' }, time: 7_000 },
        { type: 'context.append_loop_event', event: { type: 'tool.call', turnId: 1, stepUuid: 'step-2', toolCallId: 'call_2', name: 'Read', args: {} }, time: 8_000 },
      ];
      await appendFile(path, `${resumed.map((record) => JSON.stringify(record)).join('\n')}\n`);
      expect((await service.getAgentToolCallCounts('s1', ['main', 'main'])).get('main')).toBe(2);
      expect((await service.getAgentToolCallCounts('s1', ['main'])).get('main')).toBe(2);
      await appendFile(path, `${JSON.stringify({ type: 'context.undo', count: 1, time: 9_000 })}\n`);
      expect((await service.getAgentToolCallCounts('s1', ['main'])).get('main')).toBe(1);
      await appendFile(path, `${JSON.stringify({ type: 'context.clear', time: 10_000 })}\n`);
      expect((await service.getAgentToolCallCounts('s1', ['main'])).get('main')).toBe(0);
      expect(materialize).not.toHaveBeenCalled();
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it.each(['s1', 'unrelated-session', 'service-dispose'])('scopes cold receipt verification cancellation independently of live eviction (%s)', async (evictedSessionId) => {
    const home = await seedWireHomeWithTool();
    const originalDigest = transcriptReceipt.digestWireBytes;
    let release!: () => void;
    let hashingFinished!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const hashing = new Promise<void>((resolve) => { hashingFinished = resolve; });
    const digest = vi.spyOn(transcriptReceipt, 'digestWireBytes').mockImplementation(async (source) => {
      const result = await originalDigest(source);
      hashingFinished();
      await held;
      return result;
    });
    const service = new TranscriptService({ homeDir: home, core: coldCore() });
    try {
      const read = service.readColdSnapshot('s1', 'main');
      await hashing;
      if (evictedSessionId === 'service-dispose') service.dispose();
      else service.dropSession(evictedSessionId);
      release();
      if (evictedSessionId === 'service-dispose') await expect(read).rejects.toMatchObject({ name: 'AbortError' });
      else await expect(read).resolves.toMatchObject({ toolCallCountKnown: true, toolCallCount: 1 });
    } finally {
      release();
      service.dispose();
      digest.mockRestore();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('[STAT-R1] memoizes sealed receipt verification without rehashing an unchanged wire', async () => {
    const home = await seedWireHomeWithTool();
    const digest = vi.spyOn(transcriptReceipt, 'digestWireBytes');
    let service: TranscriptService | undefined;
    try {
      service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents()),
      });
      expect((await service.getAgentToolCallCounts('s1', ['main'])).get('main')).toBe(1);
      const firstHashes = digest.mock.calls.length;
      expect(firstHashes).toBeGreaterThan(0);
      expect((await service.getAgentToolCallCounts('s1', ['main'])).get('main')).toBe(1);
      expect(digest.mock.calls.length).toBe(firstHashes);
    } finally {
      service?.dispose();
      digest.mockRestore();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('[STAT-R1] rejects a sealed wire before hashing when validation plus replay exceeds the byte budget', async () => {
    const home = await seedWireHomeWithTool();
    const digest = vi.spyOn(transcriptReceipt, 'digestWireBytes');
    const metrics = { reads: 0, bytes: 0 };
    let service: TranscriptService | undefined;
    try {
      const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      const wireSize = (await fsPromises.readFile(wirePath)).byteLength;
      service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents()),
        toolCallCountLimits: { maxBytesPerRequest: wireSize, maxFilesPerRequest: 8 },
        toolCallCountReader: measuredReader(metrics),
      });
      expect((await service.getAgentToolCallCounts('s1', ['main'])).has('main')).toBe(false);
      expect(digest).not.toHaveBeenCalled();
      expect(metrics.reads).toBe(0);
      expect(metrics.bytes).toBe(0);
    } finally {
      service?.dispose();
      digest.mockRestore();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('[STAT-R1] pins requested cache hits so a 257-file working set rereads at most one file', async () => {
    const home = await mkdtemp(join(tmpdir(), 'transcript-count-cache-'));
    try {
      const agentIds = Array.from({ length: 257 }, (_, index) => `agent-${index}`);
      const wireSizes = new Map<string, number>();
      for (const agentId of agentIds) {
        const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', agentId);
        await mkdir(wireDir, { recursive: true });
        const record = {
          type: 'turn.prompt',
          turnId: 0,
          promptId: `${agentId}-prompt`,
          input: [],
          origin: { kind: 'user' },
        };
        const wire = `${JSON.stringify(record)}\n`;
        wireSizes.set(agentId, Buffer.byteLength(wire));
        await writeFile(join(wireDir, 'wire.jsonl'), wire);
      }
      const metrics = { reads: 0, bytes: 0 };
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents()),
        toolCallCountLimits: {
          maxBytesPerRequest: 1 << 20,
          maxFilesPerRequest: 300,
          maxCacheEntries: 256,
          maxCacheBytes: 1 << 20,
        },
        toolCallCountReader: measuredReader(metrics),
      });
      const first = await service.getAgentToolCallCounts('s1', agentIds);
      const firstReads = metrics.reads;
      const firstBytes = metrics.bytes;
      metrics.reads = 0;
      metrics.bytes = 0;
      const second = await service.getAgentToolCallCounts('s1', agentIds);
      expect(first.size).toBe(257);
      expect(second.size).toBe(257);
      expect(firstReads).toBe(257);
      expect(firstBytes).toBe([...wireSizes.values()].reduce((sum, size) => sum + size, 0));
      expect(metrics.reads).toBe(1);
      expect(metrics.bytes).toBe(wireSizes.get('agent-0'));
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('[STAT-R1] does not reread a large wire after the live transcript becomes complete', async () => {
    const home = await mkdtemp(join(tmpdir(), 'transcript-count-materialized-'));
    try {
      const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
      await mkdir(wireDir, { recursive: true });
      const records = Array.from({ length: 3_000 }, (_, index) => ({
        type: 'metadata',
        index,
        padding: 'x'.repeat(700),
      }));
      const wirePath = join(wireDir, 'wire.jsonl');
      await writeFile(wirePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
      const agents = new FakeAgents();
      agents.add('main', { loopStatus: { state: 'idle' } });
      const metrics = { reads: 0, bytes: 0 };
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
        toolCallCountReader: measuredReader(metrics),
      });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      const before = await service.getAgentToolCallCounts('s1', ['main']);
      expect(before.get('main')).toBe(0);
      expect(metrics.reads).toBe(0);
      metrics.reads = 0;
      metrics.bytes = 0;
      await appendFile(wirePath, `${JSON.stringify({ type: 'metadata', padding: 'y'.repeat(700) })}\n`);
      const bus = agents.get('main')!.bus;
      bus.emit(ev({ type: 'turn.started', turnId: 3_001, origin: { kind: 'user' } }));
      bus.emit(ev({ type: 'turn.step.started', turnId: 3_001, step: 1 }));
      bus.emit(
        ev({
          type: 'tool.call.started',
          turnId: 3_001,
          toolCallId: 'call-live',
          name: 'Read',
          args: {},
        }),
      );
      const readFile = vi.spyOn(fsPromises, 'readFile').mockClear();
      const open = vi.spyOn(fsPromises, 'open').mockClear();
      try {
        const after = await service.getAgentToolCallCounts('s1', ['main']);
        expect(after.get('main')).toBe(1);
        expect(metrics.reads).toBe(0);
        expect(metrics.bytes).toBe(0);
        expect(readFile).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
      } finally {
        readFile.mockRestore();
        open.mockRestore();
      }
      service.dropSession('s1');
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('[STAT-R1] counts tool calls for wires beyond the old 1 MiB default budget', async () => {
    const home = await seedWireHomeWithTool();
    try {
      await appendFile(
        join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl'),
        `${JSON.stringify({ type: 'metadata', padding: 'z'.repeat(2 << 20) })}\n`,
      );
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents()),
      });
      expect((await service.getAgentToolCallCounts('s1', ['main'])).get('main')).toBe(1);
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('[STAT-R1] returns unknown instead of using a stale count after a wire exceeds the byte budget', async () => {
    const home = await seedWireHomeWithTool();
    try {
      const metrics = { reads: 0, bytes: 0 };
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents()),
        toolCallCountLimits: { maxBytesPerRequest: 2_048, maxFilesPerRequest: 8 },
        toolCallCountReader: measuredReader(metrics),
      });
      const first = await service.getAgentToolCallCounts('s1', ['main']);
      expect(first.get('main')).toBe(1);
      metrics.reads = 0;
      metrics.bytes = 0;
      await appendFile(
        join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl'),
        `${JSON.stringify({ type: 'metadata', padding: 'z'.repeat(4_096) })}\n`,
      );
      const second = await service.getAgentToolCallCounts('s1', ['main']);
      expect(second.has('main')).toBe(false);
      expect(metrics.reads).toBe(0);
      expect(metrics.bytes).toBe(0);
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('[STAT-R3] verifies readability even for a zero-byte bounded scan', async () => {
    const home = await mkdtemp(join(tmpdir(), 'transcript-empty-read-'));
    try {
      await expect(readWireRecordsBounded(join(home, 'missing.jsonl'), 0, {
        maxBytes: 0,
        onRecord: () => undefined,
      })).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it.each(['tool-prefix', 'half-record', 'complete-no-newline'] as const)(
    '[STAT-R3] preserves prefix display without promoting incomplete %s history', async (scenario) => {
      const home = await seedWireHomeWithTool();
      try {
        const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
        const wire = await fsPromises.readFile(wirePath, 'utf8');
        const content = scenario === 'half-record' ? '{"type":'
          : scenario === 'tool-prefix' ? `${wire}{"type":` : wire.trimEnd();
        await writeFile(wirePath, content);
        const agents = new FakeAgents();
        agents.add('main', { loopStatus: { state: 'idle' } });
        const service = new TranscriptService({
          homeDir: home,
          core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
        });
        const known = false;
        expect((await service.getAgentToolCallCounts('s1', ['main'])).get('main')).toBe(known ? 1 : undefined);
        const cold = await service.readColdSnapshot('s1', 'main');
        expect(cold?.toolCallCountKnown).toBe(known);
        expect(cold?.toolCallCount).toBe(known ? 1 : undefined);
        expect(cold?.items.some((item) => item.kind === 'turn')).toBe(scenario !== 'half-record');
        const store = service.forSessionLive('s1');
        await service.whenReady('s1');
        await service.ensureAgentHistory('s1', 'main');
        const live = store?.getAgent('main')?.snapshot();
        expect(live?.toolCallCountKnown).toBe(known);
        expect(live?.toolCallCount).toBe(known ? 1 : undefined);
        expect(live?.items.some((item) => item.kind === 'turn')).toBe(scenario !== 'half-record');
        expect(service.getMaterializedAgentToolCallCounts('s1', ['main']).get('main')).toBe(known ? 1 : undefined);
        expect((await service.getAgentToolCallCounts('s1', ['main'])).get('main')).toBe(known ? 1 : undefined);
        service.dropSession('s1');
      } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    },
  );

  it('certifies an unstarted main as complete empty history across cold and live first reads', async () => {
    const home = await mkdtemp(join(tmpdir(), 'transcript-unstarted-'));
    const sessionDir = join(home, 'sessions', 'ws', 's1');
    await mkdir(sessionDir, { recursive: true });
    await writeFile(join(sessionDir, 'state.json'), JSON.stringify({ agents: {} }));
    const agents = new FakeAgents();
    const service = new TranscriptService({ homeDir: home, core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents) });
    try {
      const snapshot = await service.readColdSnapshot('s1', 'main');
      expect(snapshot).toMatchObject({ items: [], toolCallCount: 0, toolCallCountKnown: true, hasMoreOlder: false });
      const baseline = await readColdSessionViewBaseline(service, 's1', 'main', 'delta', new AbortController().signal);
      expect(baseline).toMatchObject({ coverage: { kind: 'full', hasMoreOlder: false }, read: { readiness: 'ready' } });
      service.forSessionLive('s1', { tailFirst: true });
      await service.whenReady('s1');
      const live = await service.ensureAgentHistory('s1', 'main', { tailFirst: true });
      expect(live?.snapshot()).toMatchObject({ items: [], toolCallCount: 0, toolCallCountKnown: true, hasMoreOlder: false });
      const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main' });
      expect(page).toMatchObject({ items: [], has_more: false, coverage: { kind: 'full', hasMoreOlder: false }, read: { readiness: 'ready' } });
      expect(agents.get('main')).toBeUndefined();
      expect(service.getMaterializedAgentToolCallCounts('s1', ['main']).get('main')).toBe(0);
      expect((await service.readColdSnapshot('s1', 'missing-child'))?.toolCallCountKnown).toBe(false);
      await writeFile(join(sessionDir, 'state.json'), JSON.stringify({ agents: { main: { type: 'main' } } }));
      expect((await service.readColdSnapshot('s1', 'main'))?.toolCallCountKnown).toBe(false);
    } finally {
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it.each(['cold', 'live'] as const)('reuses established coverage for a small empty main during %s tail-first reads', async (source) => {
    const home = await mkdtemp(join(tmpdir(), 'transcript-materialized-empty-'));
    const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
    await mkdir(wireDir, { recursive: true });
    const path = join(wireDir, 'wire.jsonl');
    await writeFile(path, `${JSON.stringify({ type: 'metadata', protocol_version: '1.6', created_at: 1 })}\n${JSON.stringify({ type: 'runtime.set_binding', workspaceId: 'ws', runtimeId: 'local', time: 2 })}\n`);
    const agents = new FakeAgents();
    const verify = vi.fn(async () => true);
    if (source === 'live') {
      await writeFixtureFile(join(wireDir, WIRE_TRANSCRIPT_RECEIPT_KEY), JSON.stringify({ format: 2, epoch: 'fresh-empty', state: 'open', trusted: true }));
      agents.add('main', { wire: { ...stubAgentWire(), verifyTranscriptLiveEpoch: verify, isTranscriptLiveEpochVerified: () => true } });
    }
    const service = new TranscriptService({ homeDir: home, core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents) });
    try {
      if (source === 'live') {
        service.forSessionLive('s1', { tailFirst: true });
        await service.whenReady('s1');
        expect((await service.ensureAgentHistory('s1', 'main', { tailFirst: true }))?.snapshot()).toMatchObject({ items: [], toolCallCount: 0, toolCallCountKnown: true, hasMoreOlder: false });
        expect(verify).not.toHaveBeenCalled();
      }
      expect(await service.readColdSnapshot('s1', 'main')).toMatchObject({ items: [], toolCallCountKnown: true });
      const baseline = await readColdSessionViewBaseline(service, 's1', 'main', 'delta', new AbortController().signal);
      expect(baseline).toMatchObject({ snapshot: { items: [], toolCallCount: 0, toolCallCountKnown: true }, coverage: { kind: 'full', hasMoreOlder: false }, read: { readiness: 'ready' } });
    } finally {
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('converges initialization-only wires without a receipt across cold reopen and live attach while keeping missing, truncated, cleared-after-use, or mutated wires unknown', async () => {
    const home = await mkdtemp(join(tmpdir(), 'transcript-init-only-reopen-'));
    try {
      const writeScenario = async (sessionId: string, content?: string, sealed = false) => {
        const sessionDir = join(home, 'sessions', 'ws', sessionId);
        await mkdir(join(sessionDir, 'agents', 'main'), { recursive: true });
        await writeFixtureFile(join(sessionDir, 'state.json'), JSON.stringify({
          title: 'Android reconnect proof',
          agents: { main: { type: 'main', createdAt: 1794270502541 } },
        }));
        if (content !== undefined) {
          const wirePath = join(sessionDir, 'agents', 'main', 'wire.jsonl');
          await writeFixtureFile(wirePath, content);
          if (sealed) await sealFixtureWire(wirePath);
        }
      };

      const initLines =
        `${JSON.stringify({ type: 'metadata', protocol_version: '1.6', created_at: 1794270502541 })}\n` +
        `${JSON.stringify({ type: 'runtime.set_binding', workspaceId: 'ws', runtimeId: 'local', time: 1794270502715 })}\n`;
      const clearedLines =
        initLines +
        `${JSON.stringify({ type: 'turn.prompt', turnId: 0, promptId: 'p0', input: [{ type: 'text', text: 'hi' }], origin: { kind: 'user' } })}\n` +
        `${JSON.stringify({ type: 'context.undo', targetTurnId: 0 })}\n`;
      await writeScenario('s-init', initLines);
      await writeScenario('s-metadata-only', `${JSON.stringify({ type: 'metadata', protocol_version: '1.6', created_at: 1794270502541 })}\n`);
      await writeScenario('s-missing', undefined);
      await writeScenario('s-empty', '');
      await writeScenario('s-truncated', `${JSON.stringify({ type: 'metadata', protocol_version: '1.6', created_at: 1 })}\n{"type":"runtime.set_binding"`);
      await writeScenario(
        's-with-turn',
        initLines + `${JSON.stringify({ type: 'turn.prompt', turnId: 0, promptId: 'p0', input: [{ type: 'text', text: 'hi' }], origin: { kind: 'user' } })}\n`,
      );
      await writeScenario('s-cleared-no-receipt', clearedLines);
      await writeScenario('s-cleared-after-use', clearedLines, true);

      const initAgents = new FakeAgents();
      const clearedAgents = new FakeAgents();
      const verify = vi.fn(async () => false);
      const initMain = initAgents.add('main', {
        wire: {
          ...stubAgentWire(),
          verifyTranscriptLiveEpoch: verify,
          isTranscriptLiveEpochVerified: () => false,
        },
      });
      clearedAgents.add('main', {
        wire: {
          ...stubAgentWire(),
          verifyTranscriptLiveEpoch: verify,
          isTranscriptLiveEpochVerified: () => false,
        },
      });
      const liveSessions = new Map<string, ISessionScopeHandle>([
        ['s-init', fakeSession(new SessionInteractionService(new TestSessionStateService()), initAgents)],
        ['s-cleared-after-use', fakeSession(new SessionInteractionService(new TestSessionStateService()), clearedAgents)],
      ]);
      const base = fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), initAgents);
      const core = {
        accessor: {
          get: (token: unknown) =>
            token === ISessionManager
              ? { get: (id: string) => liveSessions.get(id), list: () => [...liveSessions.values()] }
              : base.accessor.get(token as never),
        },
      } as unknown as Scope;
      const service = new TranscriptService({ homeDir: home, core });
      try {
        const coldInit = await readColdSessionViewBaseline(service, 's-init', 'main', 'delta', new AbortController().signal);
        expect(coldInit).toMatchObject({
          snapshot: { items: [], toolCallCount: 0, toolCallCountKnown: true, hasMoreOlder: false, olderCursor: undefined },
          coverage: { kind: 'full', hasMoreOlder: false },
          read: { readiness: 'ready' },
        });

        const coldMetadataOnly = await readColdSessionViewBaseline(service, 's-metadata-only', 'main', 'delta', new AbortController().signal);
        expect(coldMetadataOnly).toMatchObject({
          snapshot: { items: [], toolCallCount: 0, toolCallCountKnown: true, hasMoreOlder: false, olderCursor: undefined },
          coverage: { kind: 'full', hasMoreOlder: false },
        });

        const storeInit = service.forSessionLive('s-init', { tailFirst: true });
        await service.whenReady('s-init');
        expect(storeInit).toBeDefined();
        expect(service.isTranscriptLiveCoverageVerified('s-init', 'main')).toBe(true);
        expect(await service.verifyTranscriptLiveCoverage('s-init', 'main')).toBe(true);
        const livePage = await readSessionViewTranscriptPage(service, 's-init', { agentId: 'main' });
        expect(livePage).toMatchObject({
          items: [],
          has_more: false,
          coverage: { kind: 'full', hasMoreOlder: false },
          read: { readiness: 'ready' },
        });

        initMain.bus.emit(ev({
          type: 'turn.prompt',
          turnId: 0,
          promptId: 'p-live',
          input: [{ type: 'text', text: 'live turn' }],
          origin: { kind: 'user' },
          time: 1_000,
        }));
        initMain.bus.emit(ev({ type: 'context.undo', targetTurnId: 0 }));
        expect(storeInit?.getAgent('main')?.getItems()).toEqual([]);
        expect(service.isTranscriptLiveCoverageVerified('s-init', 'main')).toBe(false);
        expect(await service.verifyTranscriptLiveCoverage('s-init', 'main')).toBe(false);
        const mutatedLivePage = await readSessionViewTranscriptPage(service, 's-init', { agentId: 'main' });
        expect(mutatedLivePage?.coverage).toEqual({ kind: 'unknown', hasMoreOlder: true });

        const storeCleared = service.forSessionLive('s-cleared-after-use', { tailFirst: true });
        await service.whenReady('s-cleared-after-use');
        expect(storeCleared?.getAgent('main')?.getItems()).toEqual([]);
        expect(service.isTranscriptLiveCoverageVerified('s-cleared-after-use', 'main')).toBe(false);
        expect(await service.verifyTranscriptLiveCoverage('s-cleared-after-use', 'main')).toBe(false);
        const clearedLivePage = await readSessionViewTranscriptPage(service, 's-cleared-after-use', { agentId: 'main' });
        expect(clearedLivePage?.coverage).toEqual({ kind: 'unknown', hasMoreOlder: true });

        for (const sessionId of ['s-missing', 's-empty', 's-truncated', 's-with-turn', 's-cleared-no-receipt']) {
          const cold = await readColdSessionViewBaseline(service, sessionId, 'main', 'delta', new AbortController().signal);
          expect(cold?.coverage).toEqual({ kind: 'unknown', hasMoreOlder: true });
        }
      } finally {
        service.dispose();
      }
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('[STAT-R3] rejects zero-byte wire proofs but counts zero tools in a sealed nonempty wire', async () => {
    const scenarios = [
      { name: 'missing', content: undefined, expectedKnown: false },
      { name: 'corrupt', content: '{"type":"turn.prompt"}\nnot-json\n', expectedKnown: false },
      { name: 'empty', content: '', expectedKnown: false },
      { name: 'sealed-empty', content: '', expectedKnown: false },
      { name: 'sealed-no-tools', content: `${JSON.stringify({
        type: 'turn.prompt', turnId: 0, promptId: 'p',
        input: [{ type: 'text', text: 'hello' }], origin: { kind: 'user' },
      })}\n`, expectedKnown: true },
    ] as const;
    for (const scenario of scenarios) {
      const home = await mkdtemp(join(tmpdir(), `transcript-count-${scenario.name}-`));
      try {
        const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
        await mkdir(wireDir, { recursive: true });
        const wirePath = join(wireDir, 'wire.jsonl');
        if (scenario.content !== undefined) {
          if (scenario.name.startsWith('sealed-')) await writeFile(wirePath, scenario.content);
          else await writeFixtureFile(wirePath, scenario.content);
        }
        const service = new TranscriptService({
          homeDir: home,
          core: fakeCoreWithAgents(
            new SessionInteractionService(new TestSessionStateService()),
            new FakeAgents(),
          ),
        });
        if (scenario.name === 'corrupt') {
          await expect(service.readColdSnapshot('s1', 'main')).rejects.toThrow('corrupted line');
          expect((await service.getAgentToolCallCounts('s1', ['main'])).has('main')).toBe(false);
          service.dispose();
          continue;
        }
        const snapshot = await service.readColdSnapshot('s1', 'main');
        expect(snapshot?.toolCallCountKnown).toBe(scenario.expectedKnown);
        if (scenario.expectedKnown) {
          expect(snapshot?.toolCallCount).toBe(0);
          expect((await service.getAgentToolCallCounts('s1', ['main'])).get('main')).toBe(0);
        } else {
          expect(snapshot?.toolCallCount).toBeUndefined();
          expect((await service.getAgentToolCallCounts('s1', ['main'])).has('main')).toBe(false);
        }
      } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    }
  });

  it.each(['EACCES', 'EIO', 'ENOENT'])('preserves %s errors when an existing cold wire cannot be read', async (code) => {
    const home = await seedWireHomeWithTool();
    const failure = Object.assign(new Error(`synthetic wire read ${code}`), { code });
    const service = new TranscriptService({
      homeDir: home,
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents()),
      wireRecordReader: async () => { throw failure; },
    });
    try {
      await expect(service.readColdSnapshot('s1', 'main')).rejects.toBe(failure);
      await expect(service.readColdPageSnapshot('s1', 'main', (snapshot) => snapshot)).rejects.toBe(failure);
    } finally {
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('[STAT-R3] retries a failed child backfill only after readable wire evidence appears', async () => {
    const home = await mkdtemp(join(tmpdir(), 'transcript-backfill-recovery-'));
    try {
      const agents = new FakeAgents();
      agents.add('main');
      agents.add('child-recovery');
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      await service.ensureAgentHistory('s1', 'child-recovery');
      expect(service.getMaterializedAgentToolCallCounts('s1', ['child-recovery'])).toEqual(new Map());
      const readColdSnapshot = vi.spyOn(service, 'readColdSnapshot');
      await service.ensureAgentHistory('s1', 'child-recovery');
      expect(readColdSnapshot).not.toHaveBeenCalled();

      const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'child-recovery');
      await mkdir(wireDir, { recursive: true });
      const records = [
        {
          type: 'turn.prompt',
          turnId: 0,
          promptId: 'recovery-prompt',
          input: [],
          origin: { kind: 'user' },
        },
        {
          type: 'context.append_loop_event',
          event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'recovery-step' },
        },
        {
          type: 'context.append_loop_event',
          event: {
            type: 'tool.call',
            turnId: 0,
            stepUuid: 'recovery-step',
            toolCallId: 'recovery-call',
            name: 'Read',
            args: {},
          },
        },
      ];
      await writeFile(
        join(wireDir, 'wire.jsonl'),
        `${records.map((record) => JSON.stringify(record)).join(String.fromCodePoint(10))}${String.fromCodePoint(10)}`,
      );
      await service.ensureAgentHistory('s1', 'child-recovery');
      expect(service.getMaterializedAgentToolCallCounts('s1', ['child-recovery']).get('child-recovery')).toBe(1);
      expect(readColdSnapshot).toHaveBeenCalledOnce();
      service.dropSession('s1');
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('[STAT-R3] dispatches authoritative known and unknown count operations to live clients', async () => {
    const knownHome = await seedWireHomeWithTool();
    try {
      const knownAgents = new FakeAgents();
      const knownMain = knownAgents.add('main', { loopStatus: { state: 'idle' } });
      const knownService = new TranscriptService({
        homeDir: knownHome,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), knownAgents),
      });
      const knownEvents: TranscriptChangeEvent[] = [];
      knownService.onSessionOps('s1', (event) => knownEvents.push(event));
      await knownService.whenReady('s1');
      expect(knownEvents.flatMap((event) => event.ops)).toContainEqual({
        op: 'tool.count.set',
        count: 1,
      });
      knownMain.bus.emit(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
      knownMain.bus.emit(ev({ type: 'turn.step.started', turnId: 1, step: 1 }));
      knownMain.bus.emit(
        ev({ type: 'tool.call.started', turnId: 1, toolCallId: 'call-2', name: 'Read', args: {} }),
      );
      expect(knownEvents.at(-1)?.ops.at(-1)).toEqual({ op: 'tool.count.set', count: 2 });
      knownService.dropSession('s1');
    } finally {
      await rm(knownHome, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }

    const unknownAgents = new FakeAgents();
    const unknownMain = unknownAgents.add('main', { loopStatus: { state: 'idle' } });
    const unknownService = new TranscriptService({
      homeDir: '/nonexistent-home',
      core: fakeCoreWithAgents(
        new SessionInteractionService(new TestSessionStateService()),
        unknownAgents,
      ),
    });
    const unknownEvents: TranscriptChangeEvent[] = [];
    unknownService.onSessionOps('s1', (event) => unknownEvents.push(event));
    await unknownService.whenReady('s1');
    expect(unknownEvents.flatMap((event) => event.ops)).toContainEqual({
      op: 'tool.count.set',
      count: undefined,
    });
    unknownMain.bus.emit(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
    unknownMain.bus.emit(ev({ type: 'turn.step.started', turnId: 1, step: 1 }));
    unknownMain.bus.emit(
      ev({ type: 'tool.call.started', turnId: 1, toolCallId: 'call-unknown', name: 'Read', args: {} }),
    );
    expect(unknownEvents.at(-1)?.ops.at(-1)).toEqual({
      op: 'tool.count.set',
      count: undefined,
    });
    unknownService.dropSession('s1');
  });

  it('[STAT-R1] coalesces concurrent reads of the same wire file', async () => {
    const home = await seedWireHomeWithTool();
    let release!: () => void;
    let entered!: () => void;
    const readGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const readEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let firstRead = true;
    let reads = 0;
    let bytes = 0;
    const reader: NonNullable<TranscriptServiceDeps['toolCallCountReader']> = async (
      wirePath,
      fileSize,
      options,
    ) => {
      if (firstRead) {
        firstRead = false;
        entered();
        await readGate;
      }
      return readWireRecordsBounded(wirePath, fileSize, {
        ...options,
        onRead: (amount) => {
          reads += 1;
          bytes += amount;
          options.onRead?.(amount);
        },
      });
    };
    try {
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents()),
        toolCallCountReader: reader,
      });
      const first = service.getAgentToolCallCounts('s1', ['main']);
      await readEntered;
      const second = service.getAgentToolCallCounts('s1', ['main']);
      release();
      const [firstCounts, secondCounts] = await Promise.all([first, second]);
      expect(firstCounts.get('main')).toBe(1);
      expect(secondCounts.get('main')).toBe(1);
      expect(reads).toBe(1);
      expect(bytes).toBe(749);
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  async function seedWireHomeWithTool(includeResult: boolean = true): Promise<string> {
    const home = await mkdtemp(join(tmpdir(), 'transcript-backfill-live-'));
    const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
    await mkdir(wireDir, { recursive: true });
    const records: Record<string, unknown>[] = [
      {
        type: 'turn.prompt',
        turnId: 0,
        promptId: 'prompt-1',
        input: [{ type: 'text', text: 'hi' }],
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
          uuid: 'part-1',
          part: { type: 'text', text: 'Hello ' },
        },
        time: 3_000,
      },
      {
        type: 'context.append_loop_event',
        event: {
          type: 'tool.call',
          turnId: 0,
          stepUuid: 'step-1',
          uuid: 'part-tool-1',
          toolCallId: 'call_1',
          name: 'Bash',
          args: { command: 'ls' },
        },
        time: 4_000,
      },
    ];
    if (includeResult) {
      records.push({
        type: 'context.append_loop_event',
        event: {
          type: 'tool.result',
          toolCallId: 'call_1',
          result: { output: 'a.txt', isError: false },
        },
        time: 5_000,
      });
    }
    await writeFile(join(wireDir, 'wire.jsonl'), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
    return home;
  }

  async function seedWireHomeWithRunningSubagentTask(): Promise<string> {
    const home = await mkdtemp(join(tmpdir(), 'transcript-backfill-task-'));
    const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
    await mkdir(wireDir, { recursive: true });
    const record = {
      type: 'task.started',
      info: {
        taskId: 'task-9',
        kind: 'agent',
        agentId: 'agent-1',
        description: 'Inspect',
        status: 'running',
        detached: true,
        startedAt: 1_000,
        endedAt: null,
      },
      time: 1_000,
    };
    await writeFile(join(wireDir, 'wire.jsonl'), `${JSON.stringify(record)}\n`);
    return home;
  }

  async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error('waitFor timed out');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it('flattens interactions, todos and prompts in snapshotToOps', () => {
    const ops = snapshotToOps({
      items: [],
      tasks: [],
      interactions: [
        { interactionId: 'apr-1', interactionKind: 'approval', state: 'approved' },
      ],
      attachments: [],
      todos: [{ todoId: 'todo', items: [{ title: 'x', status: 'done' }] }],
      prompts: [
        { promptId: 'p1', status: 'queued', createdAt: '2026-01-01T00:00:00.000Z' },
      ],
      meta: {},
    });
    expect(ops.map((op) => op.op)).toEqual([
      'interaction.upsert',
      'todo.upsert',
      'prompt.upsert',
      'meta.merge',
    ]);
  });

  it('preserves the full in-flight turn and closes it at the real live end time', async () => {
    const home = await seedWireHomeWithTool(false);
    try {
      const agents = new FakeAgents();
      const loopStatus = { state: 'running', activeTurnId: 0 };
      const main = agents.add('main', { loopStatus });
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      });
      const store = service.forSessionLive('s1');
      const observedStates: string[] = [];
      service.onSessionOps('s1', (event) => {
        for (const op of event.ops) {
          if (op.op === 'turn.upsert' && op.turn.turnId === 't0') observedStates.push(op.turn.state);
        }
      });
      await service.whenReady('s1');

      const running = store?.getAgent('main')?.getTurn('t0');
      const runningTool = running?.steps[0]?.frames.find((frame) => frame.kind === 'tool');
      expect(running).toMatchObject({ state: 'running', prompt: 'hi' });
      expect(running?.steps[0]).toMatchObject({ state: 'running' });
      expect(running?.steps[0]?.endedAt).toBeUndefined();
      expect(runningTool).toMatchObject({
        state: 'running',
        startedAt: new Date(4_000).toISOString(),
      });
      expect(runningTool?.endedAt).toBeUndefined();
      expect(observedStates).toContain('running');
      expect(observedStates).not.toContain('cancelled');

      loopStatus.state = 'idle';
      main.bus.emit(ev({ type: 'turn.ended', time: 9_000, turnId: 0, reason: 'completed' }));
      const completed = store?.getAgent('main')?.getTurn('t0');
      expect(completed).toMatchObject({ state: 'completed', endedAt: new Date(9_000).toISOString() });
      expect(completed?.steps[0]).toMatchObject({
        state: 'interrupted',
        endedAt: new Date(9_000).toISOString(),
      });
      expect(completed?.steps[0]?.frames.find((frame) => frame.kind === 'tool')).toMatchObject({
        state: 'interrupted',
        endedAt: new Date(9_000).toISOString(),
      });
      service.dropSession('s1');
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('preserves the initially active turn when it ends during the async backfill read', async () => {
    const home = await seedWireHomeWithTool(false);
    try {
      const agents = new FakeAgents();
      const loopStatus: { state: string; activeTurnId?: number } = {
        state: 'running',
        activeTurnId: 0,
      };
      const main = agents.add('main', { loopStatus });
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      });
      const store = service.forSessionLive('s1');
      loopStatus.state = 'idle';
      main.bus.emit(ev({ type: 'turn.ended', time: 9_000, turnId: 0, reason: 'completed' }));

      await service.whenReady('s1');
      const turn = store?.getAgent('main')?.getTurn('t0');
      expect(turn).toMatchObject({ state: 'completed', endedAt: new Date(9_000).toISOString() });
      expect(turn?.steps[0]).toMatchObject({
        state: 'interrupted',
        endedAt: new Date(9_000).toISOString(),
      });
      expect(turn?.steps[0]?.frames.find((frame) => frame.kind === 'tool')).toMatchObject({
        state: 'interrupted',
        endedAt: new Date(9_000).toISOString(),
      });
      service.dropSession('s1');
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('uses the active turn sampled after the async backfill read when a turn starts mid-read', async () => {
    const home = await seedWireHome();
    try {
      const agents = new FakeAgents();
      const loopStatus: { state: string; activeTurnId?: number } = { state: 'idle' };
      const main = agents.add('main', { loopStatus });
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      });
      const store = service.forSessionLive('s1');
      loopStatus.state = 'running';
      loopStatus.activeTurnId = 1;
      main.bus.emit(ev({ type: 'turn.started', time: 6_000, turnId: 1, origin: { kind: 'user' } }));

      await service.whenReady('s1');
      expect(store?.getAgent('main')?.getTurn('t0')).toMatchObject({ state: 'cancelled' });
      expect(store?.getAgent('main')?.getTurn('t1')).toMatchObject({ state: 'running' });
      service.dropSession('s1');
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('keeps a newer live running phase when backfilling an older ended snapshot', async () => {
    const home = await seedWireHome(undefined, true);
    try {
      const agents = new FakeAgents();
      const main = agents.add('main', { loopStatus: { state: 'running', activeTurnId: 1 } });
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      });
      const store = service.forSessionLive('s1')!;
      const transcript = store.ensureAgent('main');
      main.bus.emit(ev({ type: 'turn.started', time: 3_000, turnId: 1, origin: { kind: 'user' } }));
      transcript.apply([{ op: 'meta.merge', meta: {
        agent: { phase: { kind: 'running', turnId: 1, step: 0, stepId: '', since: 3_000 } },
      } }]);
      expect(transcript.snapshot().meta.agent?.phase).toMatchObject({ kind: 'running', turnId: 1 });
      await service.whenReady('s1');
      expect(transcript.getTurn('t1')?.state).toBe('running');
      expect(transcript.snapshot().meta).toMatchObject({
        activity: 'turn', agent: { phase: { kind: 'running', turnId: 1 } },
      });
      service.dropSession('s1');
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('omits a cold uncertain subagent task without overwriting live terminal evidence', async () => {
    const home = await seedWireHomeWithRunningSubagentTask();
    try {
      const liveTask = {
        taskId: 'task-9',
        kind: 'agent',
        agentId: 'agent-1',
        description: 'Inspect',
        status: 'running',
        detached: true,
        startedAt: 1_000,
        endedAt: null as number | null,
      };
      const agents = new FakeAgents();
      agents.add('main', { tasks: [liveTask] });
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      });
      expect((await service.readColdSnapshot('s1', 'main'))?.tasks).toEqual([]);
      const store = service.forSessionLive('s1');
      liveTask.status = 'killed';
      liveTask.endedAt = 2_000;
      agents.get('main')!.bus.emit(
        ev({ type: 'task.terminated', info: { ...liveTask, stopReason: 'cancelled' } }),
      );

      await service.whenReady('s1');
      expect(store?.getAgent('main')?.getTask('task-9')).toMatchObject({
        state: 'killed',
        endedAt: new Date(2_000).toISOString(),
      });
      service.dropSession('s1');
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('deduplicates durable events captured by both cold backfill and the live replay buffer', async () => {
    const home = await seedWireHomeWithTool(false);
    try {
      const agents = new FakeAgents();
      const main = agents.add('main', { loopStatus: { state: 'running', activeTurnId: 0 } });
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      });
      const originalReadColdSnapshot = service.readColdSnapshot.bind(service);
      let releaseRead!: () => void;
      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      vi.spyOn(service, 'readColdSnapshot').mockImplementation(async (...args) => {
        await readGate;
        return originalReadColdSnapshot(...args);
      });

      const store = service.forSessionLive('s1')!;
      const taskStates: TranscriptTask['state'][] = [];
      service.onSessionOps('s1', (event) => {
        for (const op of event.ops) {
          if (op.op === 'task.upsert' && op.task.taskId === 'task-9') taskStates.push(op.task.state);
        }
      });
      main.bus.emit(ev({ type: 'turn.started', turnId: 0, origin: { kind: 'user' }, prompt: 'hi' }));
      main.bus.emit(ev({ type: 'turn.step.started', turnId: 0, step: 1, stepId: 'step-1' }));
      const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      const overlap = [
        {
          type: 'subagent.spawned',
          time: 6_000,
          subagentId: 'agent-1',
          subagentName: 'explore',
          parentToolCallId: 'call_1',
          description: 'Inspect',
          runInBackground: true,
          taskId: 'task-9',
        },
        {
          type: 'subagent.completed',
          time: 7_000,
          subagentId: 'agent-1',
          resultSummary: 'done',
        },
        {
          type: 'task.notified',
          time: 8_000,
          notificationType: 'completed',
          title: 'Agent completed',
          body: 'done',
          severity: 'info',
          sourceKind: 'agent',
          sourceId: 'task-9',
        },
      ];
      for (const event of overlap) {
        await appendFile(wirePath, `${JSON.stringify(event)}\n`);
        main.bus.emit(ev(event));
      }
      releaseRead();

      await service.whenReady('s1');
      const turn = store.getAgent('main')?.getTurn('t0');
      const notificationFrames = turn?.steps
        .flatMap((step) => step.frames)
        .filter((frame) => frame.kind === 'text' && frame.taskId === 'task-9');
      const tool = turn?.steps
        .flatMap((step) => step.frames)
        .find((frame) => frame.kind === 'tool' && frame.toolCallId === 'call_1');
      expect(notificationFrames).toEqual([
        expect.objectContaining({ frameId: 'task-notified:task-9', text: 'Agent completed\ndone' }),
      ]);
      expect(tool).toMatchObject({ agentRefs: [{ agentId: 'agent-1', role: 'child' }] });
      expect(taskStates).toEqual(['completed']);
      expect(store.getAgent('main')?.getTask('task-9')).toMatchObject({
        state: 'completed',
        detached: true,
        description: 'Inspect',
        startedAt: new Date(6_000).toISOString(),
        endedAt: new Date(7_000).toISOString(),
        resultSummary: 'done',
      });
      service.dropSession('s1');
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('hands backfill replay state to live clear and pages without resurrecting removed conversation entities', async () => {
    const home = await seedWireHomeWithTool(false);
    const agents = new FakeAgents();
    const main = agents.add('main');
    const service = new TranscriptService({ homeDir: home, core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents) });
    try {
      const originalRead = service.readColdSnapshot.bind(service);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      vi.spyOn(service, 'readColdSnapshot').mockImplementation(async (...args) => { await gate; return originalRead(...args); });
      const store = service.forSessionLive('s1')!;
      const path = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      const records = [
        { type: 'context.clear', time: 6_000 },
        { type: 'turn.prompt', turnId: 1, promptId: 'new', input: [{ type: 'text', text: 'new' }], origin: { kind: 'user' }, time: 6_000 },
      ];
      for (const record of records) {
        await appendFile(path, `${JSON.stringify(record)}\n`);
        main.bus.emit(ev(record));
      }
      release();
      await service.whenReady('s1');
      const transcript = store.getAgent('main')!;
      expect(transcript.getItems().filter((item) => item.kind === 'turn').map((turn) => turn.turnId)).toEqual(['t1']);
      const delivery = { type: 'context.append_message', message: { id: 'followup', role: 'user', content: [{ type: 'text', text: 'followup' }], origin: { kind: 'user' } }, delivery: { deliveryId: 'followup-delivery', messageId: 'followup', origin: 'user' }, time: 6_001 };
      await appendFile(path, `${JSON.stringify(delivery)}\n`);
      main.bus.emit(ev(delivery));
      expect(transcript.getTurn('t1')?.steps.flatMap((step) => step.frames).map((frame) => frame.frameId)).toContain('followup');
      const clear = { type: 'context.clear', time: 7_000 };
      await appendFile(path, `${JSON.stringify(clear)}\n`);
      main.bus.emit(ev(clear));
      expect(transcript.getItems().some((item) => item.kind === 'turn' || (item.kind === 'marker' && item.marker === 'message.delivery'))).toBe(false);
      const paged = await service.readFullAgentSnapshot('s1', 'main', transcript);
      expect(paged?.items.some((item) => item.kind === 'turn' || (item.kind === 'marker' && item.marker === 'message.delivery'))).toBe(false);
    } finally {
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('merges the backfill live-first: live frame fields and longer text survive', async () => {
    const home = await seedWireHomeWithTool();
    try {
      const agents = new FakeAgents();
      agents.add('main', { loopStatus: { state: 'running', activeTurnId: 0 } });
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      });
      const store = service.forSessionLive('s1');
      const bus = agents.get('main')!.bus;
      bus.emit(
        ev({
          type: 'turn.started',
          turnId: 0,
          origin: { kind: 'user' },
          prompt: 'hi',
          promptId: 'prompt-1',
        }),
      );
      bus.emit(ev({ type: 'turn.step.started', turnId: 0, step: 1, stepId: 'step-1' }));
      bus.emit(
        ev({
          type: 'assistant.delta',
          turnId: 0,
          step: 1,
          stepId: 'step-1',
          partId: 'part-1',
          delta: 'world',
        }),
      );
      bus.emit(
        ev({
          type: 'tool.call.started',
          turnId: 0,
          toolCallId: 'call_1',
          name: 'Bash',
          args: { command: 'ls' },
          display: { kind: 'command', command: 'ls' },
        }),
      );
      bus.emit(ev({ type: 'tool.result', toolCallId: 'call_1', output: 'a.txt' }));
      await service.whenReady('s1');

      expect(service.getMaterializedAgentToolCallCounts('s1', ['main']).get('main')).toBe(1);
      const turn = store?.getAgent('main')?.getTurn('t0');
      expect(turn?.state).toBe('running');
      const text = turn?.steps[0]?.frames.find((f) => f.kind === 'text');
      expect(text).toMatchObject({ text: 'Hello world' });
      const tool = turn?.steps[0]?.frames.find((f) => f.kind === 'tool');
      expect(tool).toMatchObject({
        state: 'done',
        output: 'a.txt',
        display: { kind: 'command', command: 'ls' },
      });
      service.dropSession('s1');
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('tracks tool-call count decreases when history rewrites remove frames and turns', async () => {
    const agents = new FakeAgents();
    agents.add('main', { loopStatus: { state: 'running', activeTurnId: 0 } });
    const service = new TranscriptService({
      homeDir: '/nonexistent-home',
      core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
    });
    const store = service.forSessionLive('s1');
    await service.whenReady('s1');
    const bus = agents.get('main')!.bus;
    bus.emit(ev({ type: 'turn.started', turnId: 0, origin: { kind: 'user' }, prompt: 'hi' }));
    bus.emit(ev({ type: 'turn.step.started', turnId: 0, step: 1, stepId: 'step-1' }));
    for (let index = 1; index <= 5; index += 1) {
      bus.emit(
        ev({
          type: 'tool.call.started',
          turnId: 0,
          toolCallId: `call_${index}`,
          name: 'Read',
          args: { path: `file-${index}.txt` },
        }),
      );
    }

    expect(service.getMaterializedAgentToolCallCounts('s1', ['main']).has('main')).toBe(false);
    const transcript = store?.getAgent('main');
    if (transcript === undefined) throw new Error('expected materialized main transcript');
    const snapshot = transcript.snapshot();
    const rewritten: AgentTranscriptSnapshot = {
      ...snapshot,
      toolCallCountKnown: true,
      toolCallCount: 2,
      items: snapshot.items.map((item) =>
        item.kind === 'turn'
          ? {
              ...item,
              steps: item.steps.map((step) => ({
                ...step,
                frames: step.frames.filter(
                  (frame) =>
                    frame.kind !== 'tool' ||
                    frame.toolCallId === 'call_1' ||
                    frame.toolCallId === 'call_2',
                ),
              })),
            }
          : item,
      ),
    };
    const readColdSnapshot = vi.spyOn(service, 'readColdSnapshot');
    readColdSnapshot.mockResolvedValueOnce(rewritten);
    await service.reconcileAfterRewrite('s1');
    expect(service.getMaterializedAgentToolCallCounts('s1', ['main']).get('main')).toBe(2);

    readColdSnapshot.mockResolvedValueOnce({ ...rewritten, items: [] });
    await service.reconcileAfterRewrite('s1');
    expect(service.getMaterializedAgentToolCallCounts('s1', ['main']).get('main')).toBe(0);
    service.dropSession('s1');
  });

  it('re-asserts running when the backfill rebuilds the live turn completed', async () => {
    const home = await seedWireHome(undefined, true);
    try {
      const agents = new FakeAgents();
      agents.add('main', { loopStatus: { state: 'running', activeTurnId: 0 } });
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      });
      const store = service.forSessionLive('s1');
      agents
        .get('main')!
        .bus.emit(ev({ type: 'turn.started', turnId: 0, origin: { kind: 'user' }, prompt: 'live hi' }));
      await service.whenReady('s1');
      expect(store?.getAgent('main')?.getTurn('t0')).toMatchObject({
        state: 'running',
        prompt: 'hi',
      });
      service.dropSession('s1');
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('backfill + overlay keep the durable prompt and canonical attachment ids', async () => {
    const home = await seedWireHome(SHOT_PNG_UPLOAD);
    try {
      const agents = new FakeAgents();
      agents.add('main', { loopStatus: { state: 'running', activeTurnId: 0 } });
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      });
      const store = service.forSessionLive('s1');
      agents.get('main')!.bus.emit(
        ev({
          type: 'turn.started',
          turnId: 0,
          origin: { kind: 'user' },
          prompt: 'live prompt',
          promptAttachments: [{ kind: 'image', fileId: 'file_1' }],
        }),
      );
      await service.whenReady('s1');

      const agent = store?.getAgent('main');
      expect(agent?.getTurn('t0')).toMatchObject({
        state: 'running',
        prompt: 'what is this?',
        attachmentIds: ['t0.att1'],
      });
      expect(agent?.getAttachment('t0.att1')).toBeDefined();
      expect(agent?.getAttachment('att_1')).toBeUndefined();
      service.dropSession('s1');
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  it('durable turn completion preserves canonical attachment ids directly', async () => {
    const home = await seedWireHome(SHOT_PNG_UPLOAD);
    try {
      const agents = new FakeAgents();
      agents.add('main', { loopStatus: { state: 'idle' } });
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      });
      const store = service.forSessionLive('s1');
      const batches: TranscriptOperation[][] = [];
      service.onSessionOps('s1', (event) => {
        if (event.agentId === 'main') batches.push([...event.ops]);
      });
      const bus = agents.get('main')!.bus;
      bus.emit(
        ev({
          type: 'turn.started',
          turnId: 0,
          origin: { kind: 'user' },
          prompt: 'live prompt',
          promptAttachments: [{ kind: 'image', fileId: 'file_1' }],
        }),
      );
      await service.whenReady('s1');

      bus.emit(ev({ type: 'turn.ended', turnId: 0, reason: 'completed' }));
      await waitFor(() =>
        batches.some((batch) =>
          batch.some(
            (op) => op.op === 'turn.upsert' && op.turn.state === 'completed',
          ),
        ),
      );
      const terminalBatch = batches.findLast((batch) =>
        batch.some((op) => op.op === 'turn.upsert' && op.turn.state === 'completed'),
      )!;
      expect(terminalBatch.find((op) => op.op === 'turn.upsert')).toMatchObject({
        turn: { attachmentIds: ['t0.att1'] },
      });
      const attachmentUpserts = batches.flatMap((batch) =>
        batch.filter((op) => op.op === 'attachment.upsert'),
      );
      expect(attachmentUpserts).toEqual([
        { op: 'attachment.upsert', attachment: expect.objectContaining({ attachmentId: 't0.att1' }) },
      ]);

      const agent = store?.getAgent('main');
      expect(agent?.getTurn('t0')).toMatchObject({
        state: 'completed',
        attachmentIds: ['t0.att1'],
      });
      expect(agent?.getAttachment('t0.att1')).toBeDefined();
      expect(agent?.getAttachment('att_1')).toBeUndefined();
      service.dropSession('s1');
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  });

  describe('cold snapshot reads', () => {
    it('reuses consecutive cold pages only while the wire fingerprint matches', async () => {
      const home = await seedWireHomeWithTool();
      const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      const scans: string[] = [];
      const service = new TranscriptService({
        homeDir: home,
        core: coldCore(),
        wireRecordReader: async (path, options) => {
          scans.push(path);
          return streamWireRecords(path, options);
        },
      });
      try {
        await appendFile(wirePath, `${Array.from({ length: 44 }, (_, index) => JSON.stringify({
          type: 'turn.prompt', turnId: index + 1, promptId: `prompt-${index + 1}`,
          input: [{ type: 'text', text: `question ${index + 1}` }], origin: { kind: 'user' }, time: 6_000 + index,
        })).join('\n')}\n`);
        const first = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main' });
        const second = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeTurn: 't25' });
        expect(first?.items.filter((item) => item.kind === 'turn')).toHaveLength(20);
        expect(second?.items.filter((item) => item.kind === 'turn')).toHaveLength(20);
        expect(scans).toHaveLength(1);
        await appendFile(wirePath, `${JSON.stringify({
          type: 'turn.prompt', turnId: 45, promptId: 'later',
          input: [{ type: 'text', text: 'new fact' }], origin: { kind: 'user' }, time: 10_000,
        })}\n`);
        const changed = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main' });
        expect(scans).toHaveLength(2);
        expect(changed?.items.some((item) => item.kind === 'turn' && item.turnId === 't45')).toBe(true);
        const expiredAt = Date.now() + 16_000;
        const clock = vi.spyOn(Date, 'now').mockReturnValue(expiredAt);
        try {
          const unchanged = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeTurn: 't26' });
          expect(unchanged?.items.filter((item) => item.kind === 'turn')).toHaveLength(20);
          expect(scans).toHaveLength(3);
        } finally { clock.mockRestore(); }
      } finally {
        service.dispose();
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('reuses lightweight consecutive cold pages without caching the oversized canonical body', async () => {
      const home = await seedWireHomeWithTool();
      const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      const large = 'x'.repeat(50_000);
      await appendFile(wirePath, `${Array.from({ length: 190 }, (_, index) => JSON.stringify({
        type: 'turn.prompt', turnId: index + 1, promptId: `large-${index}`,
        input: [{ type: 'text', text: large }], origin: { kind: 'user' }, time: 6_000 + index,
      })).join('\n')}\n`);
      let scans = 0;
      const service = new TranscriptService({
        homeDir: home, core: coldCore(),
        wireRecordReader: async (path, options) => {
          scans += 1;
          return streamWireRecords(path, options);
        },
      });
      const navigationDb = HistoryNavigationDb.lazy(join(home, 'server', 'history-navigation.sqlite'));
      const navigation = new HistoryLocatorStore(navigationDb, service);
      service.setHistoryLocatorReader(() => navigation);
      try {
        const size = (await fsPromises.stat(wirePath)).size;
        const first = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main' });
        const second = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeTurn: 't171' });
        expect(size).toBeGreaterThan(8 << 20);
        expect(first?.items.length).toBeGreaterThan(0);
        expect(second?.items.length).toBeGreaterThan(0);
        expect(jsonBytes(first)).toBeLessThanOrEqual(1 << 20);
        expect(jsonBytes(second)).toBeLessThanOrEqual(1 << 20);
        expect(first?.items.map((item) => item.kind === 'turn' ? item.ordinal : -1)).toEqual(Array.from({ length: first!.items.length }, (_, index) => 191 - first!.items.length + index));
        expect(second?.items.map((item) => item.kind === 'turn' ? item.ordinal : -1)).toEqual(Array.from({ length: second!.items.length }, (_, index) => 171 - second!.items.length + index));
        expect(first?.coverage.kind).toBe('unknown');
        expect(second?.coverage.kind).toBe('unknown');
        const third = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeTurn: 't151' });
        expect(third?.items.map((item) => item.kind === 'turn' ? item.ordinal : -1)).toEqual(Array.from({ length: third!.items.length }, (_, index) => 151 - third!.items.length + index));
        expect(scans).toBe(3);
        expect(service.memoryReport().coldReads.bytes).toBeLessThan(size);
        const tail = first!.items.at(-1)!;
        if (tail.kind !== 'turn') throw new Error('Expected the latest turn');
        let original = tail;
        while (original.contentRefs?.length) {
          const segment = await readSessionViewTranscriptContent(service, 's1', { agentId: 'main', ref: original.contentRefs[0]! });
          expect(segment).toBeDefined();
          original = applyContentSegment(original, segment!);
        }
        expect(original).toMatchObject({ kind: 'turn', turnId: 't190', prompt: large });
        expect(scans).toBe(3);
        expect(navigation.canonicalReadReport()).toMatchObject({ replays: 0, replayRecords: 0 });
        expect(navigation.canonicalReadReport().replayBytes).toBeLessThan(51_000);
      } finally {
        service.dispose();
        await navigationDb.close();
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('shares one wire scan across concurrent cold reads of the same agent', async () => {
      const home = await seedWireHomeWithTool();
      let release!: () => void;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const scans: string[] = [];
      let gated = false;
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents()),
        wireRecordReader: async (wirePath, options) => {
          scans.push(wirePath);
          if (!gated) {
            gated = true;
            entered();
            await gate;
          }
          return streamWireRecords(wirePath, options);
        },
      });
      try {
        const first = service.readColdSnapshot('s1', 'main');
        await started;
        const second = service.readColdSnapshot('s1', 'main');
        const third = service.readColdSnapshot('s1', 'main');
        release();
        const [firstSnapshot, secondSnapshot, thirdSnapshot] = await Promise.all([
          first,
          second,
          third,
        ]);
        expect(scans).toHaveLength(1);
        expect(secondSnapshot).toEqual(firstSnapshot);
        expect(thirdSnapshot).toEqual(firstSnapshot);
        expect(firstSnapshot?.toolCallCount).toBe(1);
        expect(firstSnapshot?.toolCallCountKnown).toBe(true);
      } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('skips checkpoint reads and construction for a sealed wire over 8 MiB', async () => {
      const home = await seedWireHomeWithTool();
      const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      const core = fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents());
      const query = core.accessor.get(IQueryStore);
      const get = vi.spyOn(query, 'get');
      const put = vi.spyOn(query, 'put');
      const draftCheckpoint = vi.spyOn(AgentTranscriptDraft.prototype, 'checkpoint');
      const adapterCheckpoint = vi.spyOn(TranscriptWireAdapter.prototype, 'checkpoint');
      const records = Array.from({ length: 300 }, (_, index) =>
        JSON.stringify({ type: 'executor.runtime.update', kind: 'stable', index }));
      await appendFile(wirePath, `${records.join('\n')}\n${JSON.stringify({ type: 'turn.prompt', turnId: 2,
        promptId: 'large-prompt', origin: { kind: 'user' },
        input: [{ type: 'text', text: `large-visible-${'x'.repeat(8 << 20)}` }] })}\n`);
      const service = new TranscriptService({ homeDir: home, core });
      try {
        const snapshot = await service.readColdSnapshot('s1', 'main');
        expect(snapshot?.items.some((item) => item.kind === 'turn' && item.turnId === 't2')).toBe(true);
        expect(get.mock.calls.filter(([collection]) => collection === '__transcript_projection_checkpoint__')).toHaveLength(0);
        expect(put.mock.calls.filter(([collection]) => collection === '__transcript_projection_checkpoint__')).toHaveLength(0);
        expect(draftCheckpoint).toHaveBeenCalledTimes(1);
        expect(adapterCheckpoint).not.toHaveBeenCalled();
      } finally {
        service.dispose();
        get.mockRestore(); put.mockRestore(); draftCheckpoint.mockRestore(); adapterCheckpoint.mockRestore();
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('skips checkpoint construction when no query store exists', async () => {
      const home = await seedWireHomeWithTool();
      const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      await appendFile(wirePath, `${Array.from({ length: 300 }, (_, index) =>
        JSON.stringify({ type: 'executor.runtime.update', kind: 'stable', index })).join('\n')}\n`);
      const draftCheckpoint = vi.spyOn(AgentTranscriptDraft.prototype, 'checkpoint');
      const service = new TranscriptService({ homeDir: home, core: coldCore() });
      try {
        expect((await service.readColdSnapshot('s1', 'main'))?.items.length).toBeGreaterThan(0);
        expect(draftCheckpoint).toHaveBeenCalledTimes(1);
      } finally {
        service.dispose(); draftCheckpoint.mockRestore();
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('reuses a projection checkpoint and scans only an appended wire tail', async () => {
      const home = await seedWireHomeWithTool();
      const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      const filler = Array.from({ length: 300 }, (_, index) =>
        JSON.stringify({ type: 'executor.runtime.update', kind: 'stable', index }));
      await appendFile(wirePath, `${filler.join('\n')}\n`);
      const starts: (number | undefined)[] = [];
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents()),
        wireRecordReader: async (path, options) => {
          starts.push(options.startByteOffset);
          return streamWireRecords(path, options);
        },
      });
      try {
        const first = await service.readColdSnapshot('s1', 'main');
        expect(first?.items.length).toBeGreaterThan(0);
        const checkpointSize = (await fsPromises.stat(wirePath)).size;
        await appendFile(wirePath, `${JSON.stringify({
          type: 'turn.prompt',
          turnId: 1,
          promptId: 'tail-prompt',
          input: [{ type: 'text', text: 'tail' }],
          origin: { kind: 'user' },
          time: 10,
        })}\n${JSON.stringify({ type: 'turn.ended', turnId: 1, reason: 'completed', time: 11 })}\n`);

        const second = await service.readColdSnapshot('s1', 'main');
        expect(starts).toEqual([undefined, checkpointSize]);
        expect(second?.items.some((item) => item.kind === 'turn' && item.turnId === 't1')).toBe(true);
        expect(service.memoryReport().coldReads.records).toBeLessThan(350);
      } finally {
        service.dispose();
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('does not reconstruct or rewrite an unchanged verified projection checkpoint', async () => {
      const home = await seedWireHomeWithTool();
      const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      await appendFile(wirePath, `${Array.from({ length: 300 }, (_, index) =>
        JSON.stringify({ type: 'executor.runtime.update', kind: 'stable', index })).join('\n')}\n`);
      const core = fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents());
      const put = vi.spyOn(core.accessor.get(IQueryStore), 'put');
      const adapterCheckpoint = vi.spyOn(TranscriptWireAdapter.prototype, 'checkpoint');
      const starts: (number | undefined)[] = [];
      const services: TranscriptService[] = [];
      const read = async () => {
        const service = new TranscriptService({
          homeDir: home, core,
          wireRecordReader: async (path, options) => {
            starts.push(options.startByteOffset);
            return streamWireRecords(path, options);
          },
        });
        services.push(service);
        try { return await service.readColdSnapshot('s1', 'main'); }
        finally { service.dispose(); }
      };
      try {
        const expected = await read();
        const offset = (await fsPromises.stat(wirePath)).size;
        expect(await read()).toEqual(expected);
        expect(starts).toEqual([undefined, offset]);
        expect(put.mock.calls.filter(([collection]) => collection === '__transcript_projection_checkpoint__')).toHaveLength(1);
        expect(adapterCheckpoint).toHaveBeenCalledTimes(1);
        await appendFile(wirePath, `${JSON.stringify({ type: 'turn.prompt', turnId: 1,
          input: [{ type: 'text', text: 'appended fact' }], origin: { kind: 'user' }, time: 10 })}\n`);
        expect((await read())?.items.some((item) => item.kind === 'turn' && item.turnId === 't1')).toBe(true);
        expect(put.mock.calls.filter(([collection]) => collection === '__transcript_projection_checkpoint__')).toHaveLength(2);
        expect(adapterCheckpoint).toHaveBeenCalledTimes(2);
        await appendFile(wirePath, '\n\n');
        const afterAppend = await read();
        expect(await read()).toEqual(afterAppend);
        expect(starts.at(-1)).toBe((await fsPromises.stat(wirePath)).size);
        expect(put.mock.calls.filter(([collection]) => collection === '__transcript_projection_checkpoint__')).toHaveLength(3);
      } finally {
        for (const service of services) service.dispose();
        put.mockRestore(); adapterCheckpoint.mockRestore();
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('skips persisting cold transcript projection checkpoints exceeding the 4 MiB SQLite payload cap', async () => {
      const home = await seedWireHomeWithTool();
      const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      const largeBody = 'z'.repeat(4 * 1024 * 1024 + 32_768);
      await appendFile(wirePath, `${[
        { type: 'turn.ended', turnId: 0, reason: 'completed', time: 5_500 },
        { type: 'turn.prompt', turnId: 1, origin: { kind: 'user' }, input: [{ type: 'text', text: largeBody }], time: 6_000 },
        { type: 'turn.ended', turnId: 1, reason: 'completed', time: 7_000 },
        ...Array.from({ length: 300 }, (_, index) => ({ type: 'executor.runtime.update', kind: 'stable', index })),
      ].map((record) => JSON.stringify(record)).join('\n')}\n`);
      const core = fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents());
      const query = core.accessor.get(IQueryStore);
      const key = 'ws\0s1\0main';
      await query.put('__transcript_projection_checkpoint__', key, { stale: true });
      const service = new TranscriptService({ homeDir: home, core });
      try {
        const snapshot = await service.readColdSnapshot('s1', 'main');
        expect(snapshot?.items.some((item) => item.kind === 'turn' && item.turnId === 't1')).toBe(true);
        expect(await query.get('__transcript_projection_checkpoint__', key)).toBeUndefined();
      } finally {
        service.dispose();
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('rebuilds a format 7 EOF checkpoint to recover answered question time from unchanged wire', async () => {
      const home = await seedWireHomeWithTool();
      const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      const response = { answers: { q_0: { kind: 'other', text: 'Read the complete appendix before proceeding.' } } };
      await appendFile(wirePath, `${[
        { type: 'turn.ended', turnId: 0, reason: 'completed', time: 5_500 },
        { type: 'interaction.request', id: 'question-upgrade', kind: 'question',
          request: { questions: [{ question: 'Choose a reference', options: [{ label: 'Appendix' }] }] },
          origin: { agentId: 'main' }, time: 6_000 },
        { type: 'interaction.resolved', id: 'question-upgrade', response, time: 7_000 },
        { type: 'turn.prompt', turnId: 1, origin: { kind: 'user' },
          input: [{ type: 'text', text: 'Continue after the answer.' }], time: 8_000 },
        { type: 'turn.ended', turnId: 1, reason: 'completed', time: 9_000 },
        ...Array.from({ length: 300 }, (_, index) => ({ type: 'executor.runtime.update', kind: 'stable', index })),
      ].map((record) => JSON.stringify(record)).join('\n')}\n`);
      const originalWire = await fsPromises.readFile(wirePath);
      const receiptPath = join(dirname(wirePath), WIRE_TRANSCRIPT_RECEIPT_KEY);
      const originalReceipt = await fsPromises.readFile(receiptPath);
      const core = fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents());
      const query = core.accessor.get(IQueryStore);
      const key = 'ws\0s1\0main';
      const starts: (number | undefined)[] = [];
      const read = async () => {
        const service = new TranscriptService({
          homeDir: home, core,
          wireRecordReader: async (path, options) => {
            starts.push(options.startByteOffset);
            return streamWireRecords(path, options);
          },
        });
        try { return await service.readColdSnapshot('s1', 'main'); }
        finally { service.dispose(); }
      };
      try {
        const expected = await read();
        const checkpoint = await query.get<{
          format: number; nextByteOffset: number; recordCount: number;
          snapshot: AgentTranscriptSnapshot; adapter: TranscriptWireAdapterCheckpoint;
        }>('__transcript_projection_checkpoint__', key);
        expect(checkpoint).toBeDefined();
        expect(checkpoint!.nextByteOffset).toBe(originalWire.byteLength);
        expect(checkpoint!.recordCount).toBeGreaterThanOrEqual(256);
        expect(originalWire.byteLength).toBeLessThanOrEqual(8 << 20);
        const legacy = structuredClone(checkpoint!);
        legacy.format = 7;
        for (const interaction of [...legacy.snapshot.interactions, ...legacy.adapter.interactions.map(([, value]) => value)]) {
          if (interaction.interactionId === 'question-upgrade') {
            delete (interaction.request as Record<string, unknown>)['created_at'];
          }
        }
        expect(legacy.snapshot.interactions).toContainEqual(expect.objectContaining({
          interactionId: 'question-upgrade', state: 'answered', response,
          request: { question_id: 'question-upgrade', questions: [{ id: 'q_0', question: 'Choose a reference',
            options: [{ id: 'opt_0_0', label: 'Appendix' }] }] },
        }));
        await query.put('__transcript_projection_checkpoint__', key, legacy);
        const recovered = await read();
        expect(recovered?.interactions).toContainEqual(expect.objectContaining({
          interactionId: 'question-upgrade', state: 'answered', response,
          request: expect.objectContaining({ created_at: new Date(6_000).toISOString() }),
        }));
        expect(recovered).toEqual(expected);
        expect(starts).toEqual([undefined, undefined]);
        expect((await query.get<{ format: number }>('__transcript_projection_checkpoint__', key))?.format).toBe(38);
        expect(await read()).toEqual(expected);
        expect(starts).toEqual([undefined, undefined, originalWire.byteLength]);
        expect(await fsPromises.readFile(wirePath)).toEqual(originalWire);
        expect(await fsPromises.readFile(receiptPath)).toEqual(originalReceipt);
      } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('invalidates persisted format-26 EOF checkpoints under format 27 and recovers token_counting.measured contextTokens', async () => {
      const home = await seedWireHomeWithTool();
      const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      await appendFile(wirePath, `${[
        { type: 'turn.ended', turnId: 0, reason: 'completed', time: 5_500 },
        { type: 'turn.prompt', turnId: 1, promptId: 'p1', origin: { kind: 'user' }, input: [{ type: 'text', text: 'hello' }], time: 6_000 },
        { type: 'turn.step.started', turnId: 1, step: 1, stepId: 'step-1', time: 6_010 },
        { type: 'token_counting.measured', tokens: 61_234, time: 6_050 },
        { type: 'turn.ended', turnId: 1, reason: 'completed', time: 6_100 },
        ...Array.from({ length: 300 }, (_, index) => ({ type: 'executor.runtime.update', kind: 'stable', index })),
      ].map((record) => JSON.stringify(record)).join('\n')}\n`);
      const originalWire = await fsPromises.readFile(wirePath);
      const core = fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents());
      const query = core.accessor.get(IQueryStore);
      const key = 'ws\0s1\0main';
      const starts: (number | undefined)[] = [];
      const read = async () => {
        const service = new TranscriptService({
          homeDir: home,
          core,
          wireRecordReader: async (path, options) => {
            starts.push(options.startByteOffset);
            return streamWireRecords(path, options);
          },
        });
        try { return await service.readColdSnapshot('s1', 'main'); }
        finally { service.dispose(); }
      };
      try {
        const expected = await read();
        expect(expected?.meta.agent?.contextTokens).toBe(61_234);
        const saved = await query.get<{
          format: number;
          nextByteOffset: number;
          snapshot: AgentTranscriptSnapshot;
        }>('__transcript_projection_checkpoint__', key);
        expect(saved?.format).toBe(38);
        expect(saved?.nextByteOffset).toBe(originalWire.byteLength);

        const legacy = {
          ...structuredClone(saved!),
          format: 26,
          snapshot: {
            ...structuredClone(saved!.snapshot),
            meta: {
              ...structuredClone(saved!.snapshot.meta),
              agent: saved!.snapshot.meta.agent === undefined
                ? undefined
                : { ...structuredClone(saved!.snapshot.meta.agent), contextTokens: 0 },
            },
          },
        };
        await query.put('__transcript_projection_checkpoint__', key, legacy);

        const recovered = await read();
        expect(recovered?.meta.agent?.contextTokens).toBe(61_234);
        expect(starts).toEqual([undefined, undefined]);
        expect((await query.get<{ format: number }>('__transcript_projection_checkpoint__', key))?.format).toBe(38);

        const cached = await read();
        expect(cached?.meta.agent?.contextTokens).toBe(61_234);
        expect(starts).toEqual([undefined, undefined, originalWire.byteLength]);
      } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it.each([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37])('rebuilds projection checkpoint format %s to recover current wire facts', async (format) => {
      const home = await seedWireHomeWithTool();
      const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      const ref = { refId: 'ar:message-1:worker', profile: 'worker', executor: 'example-acp', configuration: 'profile', label: 'Worker' };
      const sourceRef = { ...ref, messageId: 'message-1' };
      const ownerVia = { client: 'example-client', channel: 'owner' as const };
      const terminalVia = { client: 'example-terminal', channel: 'terminal' as const };
      const externalEditInput = { Path: '/workspace/example/file.ts', Target: 'before\n', Replacement: 'after\n' };
      await appendFile(wirePath, `${[
        { type: 'turn.prompt', turnId: 1, origin: { kind: 'user', via: ownerVia, agentRefs: [ref] }, input: [{ type: 'text', text: 'typed generated', presentation: { spans: [{ start: 5, end: 15, kind: 'context' }] } }], time: 10_000 },
        { type: 'task.started', info: { taskId: 'source-task', kind: 'agent', agentId: 'source-child', profile: 'worker', sourceRef, status: 'completed', detached: true, startedAt: 10_000, endedAt: 10_001 }, time: 10_001 },
        { type: 'turn.step.retrying', turnId: 1, step: 1, failedAttempt: 2, nextAttempt: 3,
          maxAttempts: 5, delayMs: 100, errorName: 'APIConnectionError', errorMessage: 'Connection closed', time: 11_000 },
        { type: 'turn.ended', turnId: 1, reason: 'cancelled', time: 12_000 },
        { type: 'profile.bind', modelAlias: 'example/old', thinkingEffort: 'high', time: 13_000 },
        { type: 'config.update', modelAlias: 'example/new', thinkingEffort: 'low', time: 14_000 },
        { type: 'permission.set_mode', mode: 'yolo', source: 'binding', time: 14_500 },
        { type: 'full_compaction.begin', source: 'auto', time: 15_000 },
        { type: 'context.apply_compaction', summary: 'committed summary', time: 16_000 },
        { type: 'full_compaction.complete', time: 16_001 },
        { type: 'full_compaction.begin', source: 'manual', queued: true, time: 17_000 },
        { type: 'full_compaction.cancel', queued: true, time: 18_000 },
        { type: 'prompt.enqueued', promptId: 'scheduled-example', userMessageId: 'scheduled-example',
          message: { origin: { kind: 'cron_job', jobId: 'job-example' }, content: [{ type: 'text', text: 'Scheduled message body' }] },
          createdAt: new Date(19_000).toISOString(), queueIndex: 0, time: 19_000 },
        { type: 'goal.create', goalId: 'example-goal', objective: 'Verify results', time: 20_000 },
        { type: 'goal.update', tokensUsed: 100, turnsUsed: 1, wallClockMs: 50, time: 20_001 },
        { type: 'goal.update', tokensUsed: 200, time: 20_002 },
        { type: 'goal.update', status: 'paused', reason: 'User paused', actor: 'user', time: 21_000 },
        { type: 'goal.update', status: 'active', time: 22_000 },
        { type: 'executor.runtime.update', kind: 'usage', value: { used: 109786, size: 200000 }, time: 23_000 },
        { type: 'subagent.spawned', subagentId: 'external-child', subagentName: 'worker', parentToolCallId: 'call', runInBackground: true, model: 'vendor-model', thinkingEffort: 'high', thinkingEffortExplicit: true, executorId: 'example-acp', executorProtocol: 'acp-v1', time: 24_000 },
        { type: 'prompt.enqueued', promptId: 'original-request', userMessageId: 'logical-message', message: { id: 'logical-message', role: 'user', origin: { kind: 'user', via: ownerVia }, content: [{ type: 'text', text: 'original text' }] }, time: 24_100 },
        { type: 'turn.prompt', turnId: 3, promptId: 'original-request', managed: true, origin: { kind: 'user', via: ownerVia }, input: [{ type: 'text', text: 'original text' }], time: 24_200 },
        { type: 'context.append_message', message: { id: 'logical-message', role: 'user', origin: { kind: 'user', via: ownerVia }, content: [{ type: 'text', text: 'original text' }] }, delivery: { messageId: 'logical-message', turnId: 3, origin: 'user' }, time: 24_300 },
        { type: 'turn.ended', turnId: 3, reason: 'completed', time: 24_400 },
        { type: 'context.undo', count: 1, time: 25_000, replacementPrompt: { promptId: 'edited-request', userMessageId: 'logical-message', alreadyMaterialized: true,
          message: { id: 'logical-message', role: 'user', origin: { kind: 'user' }, content: [{ type: 'text', text: 'accepted edited text' }] } } },
        { type: 'turn.prompt', turnId: 4, promptId: 'edited-request', managed: true, origin: { kind: 'user' }, input: [{ type: 'text', text: 'accepted edited text' }], time: 25_100 },
        { type: 'turn.ended', turnId: 4, reason: 'completed', time: 25_200 },
        { type: 'turn.prompt', turnId: 5, promptId: 'boundary-prompt', input: [{ type: 'text', text: 'boundary' }], origin: { kind: 'user', via: terminalVia }, time: 26_000 },
        { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 5, step: 1, uuid: 'step-5a' }, time: 26_100 },
        { type: 'context.append_loop_event', event: { type: 'content.part', turnId: 5, stepUuid: 'step-5a', uuid: 'before-boundary', part: { type: 'text', text: 'before' } }, time: 26_200 },
        { type: 'context.append_loop_event', event: { type: 'step.end', turnId: 5, step: 1, uuid: 'step-5a', finishReason: 'stop' }, time: 26_300 },
        { type: 'context.append_message', time: 26_400, delivery: { deliveryId: 'd-steer-boundary', messageId: 'steer-boundary', turnId: 5, stepId: 'step-5b', step: 2, origin: 'user', deliveredAt: new Date(26_400).toISOString() }, message: { id: 'steer-boundary', role: 'user', content: [{ type: 'text', text: 'anchored user' }], origin: { kind: 'user', via: terminalVia } } },
        { type: 'context.append_message', time: 26_500, delivery: { deliveryId: 'd-steer-cue', messageId: 'steer-cue', origin: 'injection', deliveredAt: new Date(26_500).toISOString() }, message: { id: 'steer-cue', role: 'user', content: [{ type: 'text', text: 'CLASSIFY THEN ACT' }], origin: { kind: 'injection', variant: 'model_steering' } } },
        { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 5, step: 2, uuid: 'step-5b' }, time: 26_600 },
        { type: 'context.append_loop_event', event: { type: 'content.part', turnId: 5, stepUuid: 'step-5b', uuid: 'boundary-thought', part: { type: 'think', think: 'next' } }, time: 26_700 },
        { type: 'executor.tool.display', turnId: 5, stepId: 'step-5b', toolCallId: 'external:acp:edit-1', name: 'edit_file', state: 'running',
          input: externalEditInput, display: { kind: 'generic', summary: 'edit_file' },
          output: { kind: 'external_tool_output', protocol: 'acp-v1', toolKind: 'other', title: 'edit_file', rawInput: externalEditInput, status: 'in_progress' }, time: 26_720 },
        { type: 'executor.tool.display', turnId: 5, stepId: 'step-5b', toolCallId: 'external:acp:edit-1', name: 'edit_file', state: 'done',
          display: { kind: 'generic', summary: 'edit_file' },
          output: { kind: 'external_tool_output', protocol: 'acp-v1', toolKind: 'other', title: 'edit_file', text: 'Updated file.ts', status: 'completed' }, time: 26_740 },
        { type: 'executor.tool.display', turnId: 5, stepId: 'step-5b', toolCallId: 'external:acp:no-input', name: 'edit_file', state: 'done',
          display: { kind: 'generic', summary: 'edit_file' },
          output: { kind: 'external_tool_output', protocol: 'acp-v1', toolKind: 'other', title: 'edit_file', text: 'Completed without recorded input', status: 'completed' }, time: 26_760 },
        { type: 'turn.ended', turnId: 5, reason: 'failed', time: 26_800,
          error: { code: 'provider.api_error', message: 'Error: generic transport error',
            details: { upstreamErrorCode: 'example_stream_reset', requestId: 'example-request',
              upstreamDetails: { message: 'Example worker connection was reset.' } } } },
        { type: 'prompt.enqueued', promptId: 'accepted-not-delivered', userMessageId: 'logical-accepted',
          message: { origin: { kind: 'user' }, content: [{ type: 'text', text: 'Wait for a step' }] }, time: 26_900 },
        { type: 'prompt.steer_accepted', promptIds: ['accepted-not-delivered'], time: 26_950 },
      ].map((record) => JSON.stringify(record)).join('\n')}\n`);
      await appendFile(wirePath, `${Array.from({ length: 300 }, (_, index) => JSON.stringify({ type: 'executor.runtime.update', kind: 'stable', index })).join('\n')}\n`);
      const core = fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents());
      const starts: (number | undefined)[] = [];
      const createService = () => new TranscriptService({
        homeDir: home, core,
        wireRecordReader: async (path, options) => {
          starts.push(options.startByteOffset);
          return streamWireRecords(path, options);
        },
      });
      const first = createService();
      let second: TranscriptService | undefined;
      try {
        const expected = await first.readColdSnapshot('s1', 'main');
        first.dispose();
        const query = core.accessor.get(IQueryStore);
        const key = 'ws\0s1\0main';
        const checkpoint = await query.get<{ format: number; snapshot: AgentTranscriptSnapshot; adapter: TranscriptWireAdapterCheckpoint }>('__transcript_projection_checkpoint__', key);
        const recoveredTurn = expected?.items.find((item) => item.kind === 'turn' && item.turnId === 't1');
        expect(recoveredTurn).toMatchObject({ state: 'cancelled', prompt: 'typed generated', origin: { kind: 'user', via: ownerVia, payload: { agentRefs: [ref], via: ownerVia } }, presentation: { spans: [{ start: 5, end: 15, kind: 'context' }] } });
        expect(expected?.tasks).toContainEqual(expect.objectContaining({ taskId: 'source-task', sourceRef }));
        expect(recoveredTurn?.kind === 'turn' && recoveredTurn.steps.find((step) => step.retry !== undefined)?.retry)
          .toMatchObject({ failedAttempt: 2, nextAttempt: 3, maxAttempts: 5, delayMs: 100,
            errorName: 'APIConnectionError', errorMessage: 'Connection closed' });
        expect(expected?.items.filter((item) => item.kind === 'marker' && item.marker === 'model.switch')).toEqual([
          expect.objectContaining({ payload: { from: 'example/old', to: 'example/new' } }),
        ]);
        expect(expected?.meta.agent).toMatchObject({ model: 'example/new', thinkingEffort: 'low', permission: 'yolo', contextTokens: 109786, maxContextTokens: 200000, contextUsage: 0.54893 });
        expect(expected?.tasks).toContainEqual(expect.objectContaining({ thinkingEffort: 'high', thinkingEffortExplicit: true, executorId: 'example-acp', executorProtocol: 'acp-v1' }));
        expect(expected?.items.filter((item) => item.kind === 'marker' && item.marker === 'compaction')).toEqual([
          expect.objectContaining({ payload: expect.objectContaining({ phase: 'completed', summary: 'committed summary' }) }),
          expect.objectContaining({ payload: expect.objectContaining({ phase: 'cancelled' }) }),
        ]);
        expect(expected?.prompts).toContainEqual(expect.objectContaining({ promptId: 'scheduled-example', originKind: 'cron_job',
          content: [{ type: 'text', text: 'Scheduled message body' }] }));
        const accepted = expected?.prompts.find(prompt => prompt.promptId === 'accepted-not-delivered');
        expect(accepted).toMatchObject({ status: 'queued', steerAccepted: true, userMessageId: 'logical-accepted' });
        expect(accepted?.steeredAt).toBeUndefined();
        expect(checkpoint?.format).toBe(38);
        const boundary = expected?.items.find((item) => item.kind === 'turn' && item.turnId === 't5');
        expect(boundary).toMatchObject({ state: 'failed',
          error: 'example_stream_reset: Example worker connection was reset.',
          errorDetails: expect.stringContaining('requestId=example-request') });
        expect(boundary?.kind === 'turn' ? boundary.errorDetails : undefined)
          .toContain('cause: Error: generic transport error');
        expect(boundary?.kind === 'turn' ? boundary.steps.map((step) => [step.stepId, step.frames.map((frame) => frame.frameId)]) : []).toEqual([
          ['step-5a', ['before-boundary']],
          ['step-5b', ['steer-boundary', 'steer-cue', 'boundary-thought', 'step-5b.external:acp:edit-1', 'step-5b.external:acp:no-input']],
        ]);
        expect(boundary?.kind === 'turn' ? boundary.steps[1]?.frames[0] : undefined).toMatchObject({
          origin: { kind: 'user', via: terminalVia },
          delivery: { messageId: 'steer-boundary', turnId: 't5', stepId: 'step-5b' },
        });
        expect(boundary?.kind === 'turn' ? boundary.steps[1]?.frames[1] : undefined).toMatchObject({
          origin: { kind: 'injection', variant: 'model_steering' },
          delivery: { messageId: 'steer-cue', turnId: 't5', stepId: 'step-5b' },
        });
        expect(boundary?.kind === 'turn' ? boundary.steps[1]?.frames[3] : undefined).toMatchObject({
          kind: 'tool',
          toolCallId: 'external:acp:edit-1',
          name: 'edit_file',
          state: 'done',
          input: externalEditInput,
          display: { kind: 'file_io', operation: 'edit', path: '/workspace/example/file.ts', before: 'before\n', after: 'after\n' },
          output: expect.objectContaining({ text: 'Updated file.ts' }),
        });
        expect(boundary?.kind === 'turn' ? boundary.steps[1]?.frames[4] : undefined).toEqual(expect.objectContaining({
          kind: 'tool',
          toolCallId: 'external:acp:no-input',
          name: 'edit_file',
          state: 'done',
          display: { kind: 'generic', summary: 'edit_file' },
          output: expect.objectContaining({ text: 'Completed without recorded input' }),
        }));
        expect(boundary?.kind === 'turn' && boundary.steps[1]?.frames[4]?.kind === 'tool' ? boundary.steps[1].frames[4].input : undefined).toBeUndefined();
        expect(expected?.items.find(item => item.kind === 'turn' && item.turnId === 't4')).toMatchObject({ prompt: 'accepted edited text', promptId: 'edited-request', message: { messageId: 'logical-message' } });
        expect(expected?.meta.goal).toMatchObject({ budgetUsed: 200, turnsUsed: 1, wallClockMs: 50 });
        expect(expected?.items.flatMap((item) => item.kind === 'marker' && item.marker === 'goal'
          ? [(item.payload as { change: { kind: string } }).change.kind] : [])).toEqual(['created', 'paused', 'resumed']);
        const originalWire = await fsPromises.readFile(wirePath);
        await query.put('__transcript_projection_checkpoint__', key, {
          ...checkpoint, format,
          adapter: {
            ...checkpoint!.adapter,
            tools: checkpoint!.adapter.tools.map(([id, entry]) => id === 'external:acp:edit-1'
              ? [id, { ...entry, frame: { ...entry.frame, input: undefined, display: { kind: 'generic', summary: 'edit_file' } } }]
              : [id, entry]),
          },
          snapshot: { ...checkpoint!.snapshot, meta: {}, prompts: checkpoint!.snapshot.prompts.map(prompt => ({ ...prompt, steerAccepted: undefined })), items: [
            ...checkpoint!.snapshot.items.map(item => item.kind === 'turn' && item.turnId === 't5'
              ? {
                  ...item,
                  error: 'Error: generic transport error',
                  errorDetails: undefined,
                  steps: item.steps.map(step => ({
                    ...step,
                    frames: step.frames.map(frame => frame.kind === 'tool' && frame.toolCallId === 'external:acp:edit-1'
                      ? { ...frame, input: undefined, display: { kind: 'generic', summary: 'edit_file' } }
                      : frame),
                  })),
                }
              : item),
            { kind: 'turn', turnId: 't999', ordinal: 999, state: 'completed', origin: { kind: 'user' }, prompt: 'stale phantom', steps: [] },
            { kind: 'marker', markerId: 'stale-accounting', marker: 'goal', payload: { type: 'goal.update', tokensUsed: 100 } },
          ] },
        });
        second = createService();
        expect(await second.readColdSnapshot('s1', 'main')).toEqual(expected);
        expect(starts).toEqual([undefined, undefined]);
        expect(await fsPromises.readFile(wirePath)).toEqual(originalWire);
        second.dispose();
        second = createService();
        expect(await second.readColdSnapshot('s1', 'main')).toEqual(expected);
        expect(starts.at(-1)).toBe(originalWire.byteLength);
        second.dispose();
        await appendFile(wirePath, `${JSON.stringify({ type: 'executor.runtime.update', kind: 'usage', value: { used: 120000, size: 200000 }, time: 25_000 })}\n`);
        second = createService();
        expect((await second.readColdSnapshot('s1', 'main'))?.meta.agent).toMatchObject({ contextTokens: 120000, maxContextTokens: 200000, contextUsage: 0.6 });
        expect(starts.at(-1)).toBe(originalWire.byteLength);
      } finally {
        first.dispose();
        second?.dispose();
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('invalidates format 37 EOF checkpoints to recover legacy responsesHostedSearch nativeFacts and serverToolUsage without rewriting wire', async () => {
      const home = await seedWireHomeWithTool();
      const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
      await appendFile(wirePath, `${[
        { type: 'turn.ended', turnId: 0, reason: 'completed', time: 5_500 },
        { type: 'turn.prompt', turnId: 1, promptId: 'p-hosted', origin: { kind: 'user' }, input: [{ type: 'text', text: 'Search latest release' }], time: 6_000 },
        { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 1, step: 1, uuid: 'step-hosted-1' }, time: 6_010 },
        { type: 'context.append_loop_event', event: { type: 'content.part', turnId: 1, stepUuid: 'step-hosted-1', uuid: 'hosted-text-1', part: { type: 'text', text: 'Found release notes.' } }, time: 6_020 },
        { type: 'context.append_loop_event', event: {
          type: 'step.end',
          turnId: 1,
          step: 1,
          uuid: 'step-hosted-1',
          finishReason: 'completed',
          responsesHostedSearch: [
            {
              call: {
                id: 'ws_legacy_37',
                type: 'web_search_call',
                status: 'completed',
                action: {
                  type: 'search',
                  query: 'kiki native tools release',
                  sources: [{ type: 'url', url: 'https://example.test/release' }],
                },
              },
            },
          ],
        }, time: 6_030 },
        { type: 'turn.ended', turnId: 1, reason: 'completed', time: 6_040 },
        ...Array.from({ length: 300 }, (_, index) => ({ type: 'executor.runtime.update', kind: 'stable', index })),
      ].map((record) => JSON.stringify(record)).join('\n')}\n`);
      const originalWire = await fsPromises.readFile(wirePath);
      const queryValues = new Map<string, unknown>();
      const query = {
        get: async <T>(collection: string, key: string) => queryValues.get(`${collection}\0${key}`) as T | undefined,
        put: async <T>(collection: string, key: string, value: T) => {
          queryValues.set(`${collection}\0${key}`, structuredClone(value));
        },
        delete: async (collection: string, key: string) => {
          queryValues.delete(`${collection}\0${key}`);
        },
      } as unknown as IQueryStore;
      const core = {
        accessor: {
          get: (token: unknown) => {
            if (token === ISessionManager) return { get: () => undefined, list: () => [] };
            if (token === IWorkspaceInstanceManager) {
              return { list: () => [], onDidChange: () => ({ dispose: () => undefined }) };
            }
            if (token === ISessionIndex) return { get: async () => ({ workspaceId: 'ws' }) };
            if (token === IQueryStore) return query;
            return undefined;
          },
        },
      } as unknown as Scope;
      const key = 'ws\0s1\0main';
      const starts: (number | undefined)[] = [];
      const read = async () => {
        const service = new TranscriptService({
          homeDir: home,
          core,
          wireRecordReader: async (path, options) => {
            starts.push(options.startByteOffset);
            return streamWireRecords(path, options);
          },
        });
        try { return await service.readColdSnapshot('s1', 'main'); }
        finally { service.dispose(); }
      };
      try {
        const expected = await read();
        const hostedTurn = expected?.items.find((item) => item.kind === 'turn' && item.turnId === 't1');
        const hostedStep = hostedTurn?.kind === 'turn' ? hostedTurn.steps.find((step) => step.stepId === 'step-hosted-1') : undefined;
        expect(hostedStep?.nativeFacts).toEqual([
          expect.objectContaining({
            id: 'ws_legacy_37',
            protocol: 'openai_responses',
            category: 'web',
            toolName: 'web_search',
            status: 'completed',
            query: 'kiki native tools release',
            sources: [{ url: 'https://example.test/release' }],
          }),
        ]);
        expect(hostedStep?.serverToolUsage).toEqual({ webSearchCalls: 1 });

        const saved = await query.get<{
          format: number;
          nextByteOffset: number;
          recordCount: number;
          snapshot: AgentTranscriptSnapshot;
          adapter: TranscriptWireAdapterCheckpoint;
        }>('__transcript_projection_checkpoint__', key);
        expect(saved?.format).toBe(38);
        expect(saved?.nextByteOffset).toBe(originalWire.byteLength);
        expect(saved?.recordCount).toBeGreaterThanOrEqual(256);

        const legacyV37 = structuredClone(saved!);
        legacyV37.format = 37;
        for (const item of legacyV37.snapshot.items) {
          if (item.kind !== 'turn') continue;
          for (const step of item.steps) {
            const mutableStep: { nativeFacts?: unknown; serverToolUsage?: unknown } = step;
            delete mutableStep.nativeFacts;
            delete mutableStep.serverToolUsage;
          }
        }
        await query.put('__transcript_projection_checkpoint__', key, legacyV37);

        const recovered = await read();
        expect(recovered).toEqual(expected);
        expect(starts).toEqual([undefined, undefined]);
        expect((await query.get<{ format: number }>('__transcript_projection_checkpoint__', key))?.format).toBe(38);

        const cached = await read();
        expect(cached).toEqual(expected);
        expect(starts).toEqual([undefined, undefined, originalWire.byteLength]);
        expect(await fsPromises.readFile(wirePath)).toEqual(originalWire);
      } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('cancels the shared scan once the last reader leaves and rescans for the next one', async () => {
      const home = await seedWireHomeWithTool();
      let enteredScan!: () => void;
      let noticedAbort!: () => void;
      const scanStarted = new Promise<void>((resolve) => {
        enteredScan = resolve;
      });
      const scanAborted = new Promise<void>((resolve) => {
        noticedAbort = resolve;
      });
      const scans: string[] = [];
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents()),
        wireRecordReader: async (wirePath, options) => {
          scans.push(wirePath);
          enteredScan();
          try {
            return await streamWireRecords(wirePath, { ...options, chunkBytes: 8 });
          } catch (error) {
            if (options.signal?.aborted) noticedAbort();
            throw error;
          }
        },
      });
      const controller = new AbortController();
      try {
        const abandoned = service.readColdSnapshot('s1', 'main', undefined, controller.signal);
        await scanStarted;
        controller.abort(new DOMException('client gone', 'AbortError'));
        await expect(abandoned).rejects.toThrow('client gone');
        await scanAborted;
        expect(scans).toHaveLength(1);

        const next = await service.readColdSnapshot('s1', 'main');
        expect(scans).toHaveLength(2);
        expect(next?.toolCallCount).toBe(1);
        expect(next?.toolCallCountKnown).toBe(true);
      } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it.each([
      { name: 'record fence', limits: { maxRecords: 3 } },
      { name: 'byte fence', limits: undefined },
      { name: 'line fence', limits: { maxLineBytes: 64 } },
    ])('[STAT-R3] completes history across the $name scheduling slice without serving a prefix', async ({ limits }) => {
      const home = await seedWireHomeWithTool();
      const warnings: { bindings: unknown; message: string }[] = [];
      const reads: { start: number; end: number; records: number }[] = [];
      try {
        const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
        const resolved = limits ?? { maxBytes: Math.floor((await fsPromises.stat(wirePath)).size / 2) };
        const baseline = new TranscriptService({ homeDir: home, core: coldCore() });
        const expected = await baseline.readColdSnapshot('s1', 'main');
        baseline.dispose();
        const service = new TranscriptService({
          homeDir: home,
          core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents()),
          coldReadLimits: resolved,
          wireRecordReader: async (path, options) => {
            const read = await streamWireRecords(path, options);
            reads.push({ start: options.startByteOffset ?? 0, end: read.nextByteOffset, records: read.recordCount });
            return read;
          },
          logger: { warn: (bindings, message) => warnings.push({ bindings, message }) },
        });
        const snapshot = await service.readColdSnapshot('s1', 'main');
        expect(snapshot).toEqual(expected);
        expect(snapshot?.toolCallCount).toBe(1);
        expect(snapshot?.toolCallCountKnown).toBe(true);
        expect(reads.length).toBeGreaterThan(1);
        expect(reads.at(-1)?.end).toBe((await fsPromises.stat(wirePath)).size);
        for (const read of reads.filter((read) => read.records > 0)) expect(read.end).toBeGreaterThan(read.start);
        expect(warnings).toEqual([]);

        const store = service.forSessionLive('s1');
        await service.whenReady('s1');
        await service.ensureAgentHistory('s1', 'main');
        const live = store?.getAgent('main')?.snapshot();
        expect(live?.items).toEqual(snapshot?.items);
        expect(live?.toolCallCountKnown).toBe(true);
        expect(service.getMaterializedAgentToolCallCounts('s1', ['main']).get('main')).toBe(1);
        service.dispose();
      } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('keeps the readable prefix when the wire itself ends in a partial tail', async () => {
      const home = await seedWireHomeWithTool();
      try {
        const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
        await appendFile(wirePath, '{"type":');
        const service = new TranscriptService({
          homeDir: home,
          core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents()),
        });
        const snapshot = await service.readColdSnapshot('s1', 'main');
        expect(snapshot?.items.find((item) => item.kind === 'turn')).toMatchObject({ turnId: 't0', prompt: 'hi' });
        expect(snapshot?.toolCallCount).toBeUndefined();
        expect(snapshot?.toolCallCountKnown).toBe(false);
        const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main' });
        expect(page?.items.find((item) => item.kind === 'turn')).toMatchObject({ turnId: 't0', prompt: 'hi' });
        expect(page?.coverage.kind).not.toBe('full');
      } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('keeps preserve semantics out of the shared flight', async () => {
      const home = await seedWireHomeWithTool(false);
      try {
        let release!: () => void;
        let entered!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const started = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const readings: string[] = [];
        let gated = false;
        const service = new TranscriptService({
          homeDir: home,
          core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents()),
          wireRecordReader: async (wirePath, options) => {
            readings.push(wirePath);
            if (!gated) {
              gated = true;
              entered();
              await gate;
            }
            return streamWireRecords(wirePath, options);
          },
        });
        const preserved = service.readColdSnapshot('s1', 'main', () => ['t0']);
        await started;
        const plain = service.readColdSnapshot('s1', 'main');
        release();
        const [preservedSnapshot, plainSnapshot] = await Promise.all([preserved, plain]);
        expect(readings).toHaveLength(2);
        expect(preservedSnapshot).not.toEqual(plainSnapshot);
        expect(preservedSnapshot?.items.find((item) => item.kind === 'turn')).toMatchObject({
          turnId: 't0',
          state: 'running',
        });
        expect(plainSnapshot?.items.find((item) => item.kind === 'turn')).toMatchObject({
          turnId: 't0',
          state: 'cancelled',
        });
      } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('[STAT-R3] folds CRLF, blank lines, and an unterminated tail like a plain wire', async () => {
      const records = [
        {
          type: 'turn.prompt',
          turnId: 0,
          promptId: 'prompt-shape',
          input: [{ type: 'text', text: 'hi' }],
          origin: { kind: 'user' },
          time: 1_000,
        },
        {
          type: 'context.append_loop_event',
          event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'step-shape' },
          time: 2_000,
        },
        {
          type: 'context.append_loop_event',
          event: {
            type: 'tool.call',
            turnId: 0,
            stepUuid: 'step-shape',
            toolCallId: 'call_shape',
            name: 'Bash',
            args: { command: 'ls' },
          },
          time: 3_000,
        },
      ];
      const lines = records.map((record) => JSON.stringify(record));
      const variants = [
        { name: 'plain', raw: `${lines.join('\n')}\n` },
        { name: 'crlf', raw: `${lines.join('\r\n')}\r\n\r\n` },
        { name: 'unterminated', raw: lines.join('\n') },
      ];
      const snapshots: (AgentTranscriptSnapshot | undefined)[] = [];
      for (const variant of variants) {
        const home = await mkdtemp(join(tmpdir(), `transcript-cold-${variant.name}-`));
        try {
          const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
          await mkdir(wireDir, { recursive: true });
          await writeFile(join(wireDir, 'wire.jsonl'), variant.raw);
          const service = new TranscriptService({
            homeDir: home,
            core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), new FakeAgents()),
          });
          snapshots.push(await service.readColdSnapshot('s1', 'main'));
        } finally {
          await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
        }
      }
      expect(snapshots[0]?.items.some((item) => item.kind === 'turn')).toBe(true);
      expect(snapshots[0]?.toolCallCount).toBe(1);
      expect(snapshots[0]?.toolCallCountKnown).toBe(true);
      expect(snapshots[1]).toEqual(snapshots[0]);
      expect(snapshots[2]?.items).toEqual(snapshots[0]?.items);
      expect(snapshots[2]).toMatchObject({ toolCallCountKnown: false, hasMoreOlder: true });
      expect(snapshots[2]?.toolCallCount).toBeUndefined();
    });

    it.each([
      { name: 'the transcript page', path: '/sessions/:session_id/transcript', query: { agent_id: 'main', transcript_coverage_version: '2' } },
      { name: 'the user-messages list', path: '/sessions/:session_id/transcript/user-messages', query: {} },
      { name: 'the plan list', path: '/sessions/:session_id/transcript/plan', query: { agent_id: 'main' } },
    ])('[STAT-R3] cancels the cold wire read when the client disconnects from $name', async ({ path, query }) => {
      const home = await seedWireHomeWithTool();
      try {
        let enteredScan!: () => void;
        const scanStarted = new Promise<void>((resolve) => {
          enteredScan = resolve;
        });
        let releaseScan!: () => void;
        const scanGate = new Promise<void>((resolve) => {
          releaseScan = resolve;
        });
        let noticedAbort!: () => void;
        const abortSeen = new Promise<void>((resolve) => {
          noticedAbort = resolve;
        });
        const service = new TranscriptService({
          homeDir: home,
          core: coldCore(),
          wireRecordReader: async (wirePath, options) => {
            enteredScan();
            options.signal?.addEventListener('abort', () => noticedAbort(), { once: true });
            await scanGate;
            return streamWireRecords(wirePath, options);
          },
        });
        const handlers = new Map<string, (req: unknown, reply: unknown) => Promise<void> | void>();
        registerTranscriptRoutes(
          {
            get: (routePath: string, _options: unknown, handler: (req: unknown, reply: unknown) => Promise<void> | void) => {
              handlers.set(routePath, handler);
            },
          } as unknown as Parameters<typeof registerTranscriptRoutes>[0],
          { core: coldCore(), transcriptService: service },
        );
        const raw = new EventEmitter() as EventEmitter & { writableFinished: boolean };
        raw.writableFinished = false;
        const sent: unknown[] = [];
        const reply = {
          send: (payload: unknown) => {
            sent.push(payload);
            return payload;
          },
          raw,
        };
        const pending = Promise.resolve(
          handlers.get(path)!(
            { id: 'req-1', params: { session_id: 's1' }, query },
            reply,
          ),
        );
        await scanStarted;
        raw.emit('close');
        await abortSeen;
        releaseScan();
        const error = await pending.then(
          () => undefined,
          (error: unknown) => error,
        );
        expect((error as Error | undefined)?.name).toBe('AbortError');
        expect(sent).toEqual([]);
      } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('does not start a user-messages wire scan after disconnecting during roster lookup', async () => {
      let enteredRoster!: () => void;
      const rosterStarted = new Promise<void>((resolve) => {
        enteredRoster = resolve;
      });
      let releaseRoster!: () => void;
      const rosterGate = new Promise<void>((resolve) => {
        releaseRoster = resolve;
      });
      let wireReads = 0;
      const service = new TranscriptService({
        homeDir: '/nonexistent-home',
        core: coldCore(),
        wireRecordReader: async (wirePath, options) => {
          wireReads += 1;
          return streamWireRecords(wirePath, options);
        },
      });
      vi.spyOn(service, 'readColdRoster').mockImplementation(async () => {
        enteredRoster();
        await rosterGate;
        return [{ agentId: 'main', type: 'main' }];
      });
      const handlers = new Map<string, (req: unknown, reply: unknown) => Promise<void> | void>();
      registerTranscriptRoutes(
        {
          get: (routePath: string, _options: unknown, handler: (req: unknown, reply: unknown) => Promise<void> | void) => {
            handlers.set(routePath, handler);
          },
        } as unknown as Parameters<typeof registerTranscriptRoutes>[0],
        { core: coldCore(), transcriptService: service },
      );
      const raw = new EventEmitter() as EventEmitter & { writableFinished: boolean };
      raw.writableFinished = false;
      const sent: unknown[] = [];
      const pending = Promise.resolve(
        handlers.get('/sessions/:session_id/transcript/user-messages')!(
          { id: 'req-1', params: { session_id: 's1' }, query: {} },
          {
            send: (payload: unknown) => {
              sent.push(payload);
              return payload;
            },
            raw,
          },
        ),
      );
      await rosterStarted;
      raw.emit('close');
      releaseRoster();
      const error = await pending.then(
        () => undefined,
        (error: unknown) => error,
      );
      expect((error as Error | undefined)?.name).toBe('AbortError');
      expect(wireReads).toBe(0);
      expect(sent).toEqual([]);
    });
  });

  describe('op journal', () => {
    it('assigns consecutive per-agent seqs and serves catch-up from the journal (b142f9aaa9 durable/live terminal batches)', async () => {
      const agents = new FakeAgents();
      const main = agents.add('main');
      const service = new TranscriptService({
        homeDir: '/nonexistent-home',
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      const base = service.getSeqWatermark('s1', 'main');

      const seen: number[] = [];
      service.onSessionOps('s1', (_event, cursor) => seen.push(cursor.seq));
      main.bus.emit(ev({ type: 'turn.started', turnId: 0, origin: { kind: 'user' } }));
      main.bus.emit(
        ev({ type: 'turn.ended', time: 1_700_000_000_000, turnId: 0, reason: 'completed' }),
      );

      expect(seen).toEqual([base + 1, base + 2]);
      expect(service.getSeqWatermark('s1', 'main')).toBe(base + 2);

      const catchup = service.getOpsSince('s1', 'main', base);
      expect(catchup?.complete).toBe(true);
      expect(catchup?.throughSeq).toBe(base + 2);
      expect(catchup?.batches.map((batch) => batch.seq)).toEqual([base + 1, base + 2]);

      expect(service.getOpsSince('s1', 'main', base + 2)).toMatchObject({
        batches: [],
        throughSeq: base + 2,
        complete: true,
      });
      expect(service.getOpsSince('s1', 'main', base + 3)?.complete).toBe(false);

      const sub = agents.add('sub-1');
      sub.bus.emit(ev({ type: 'turn.started', turnId: 0, origin: { kind: 'user' } }));
      expect(service.getSeqWatermark('s1', 'sub-1')).toBe(1);
      expect(service.getOpsSince('s1', 'sub-1', 0)?.batches.map((batch) => batch.seq)).toEqual([1]);

      expect(service.getSeqWatermark('s1', 'nope')).toBe(0);
      expect(service.getOpsSince('nope-session', 'main', base)).toBeUndefined();
      service.dropSession('s1');
    });

    it('does not journal or publish a structurally equal taskref replay', async () => {
      const agents = new FakeAgents();
      const main = agents.add('main');
      const service = new TranscriptService({
        homeDir: '/nonexistent-home',
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      });
      const store = service.forSessionLive('s1')!;
      const info = {
        taskId: 'task-1',
        kind: 'process',
        description: 'build',
        status: 'running',
        detached: true,
        startedAt: 1_000,
        endedAt: null,
      };
      await service.whenReady('s1');
      main.bus.emit(ev({ type: 'task.started', id: 'fact-1', info, time: 1_000 }));

      const taskref = store
        .getAgent('main')
        ?.getItems()
        .find((item) => item.kind === 'taskref' && item.refId === 'ref-task-1');
      const cursor = service.getTranscriptCursor('s1', 'main');
      let notifications = 0;
      service.onSessionOps('s1', () => {
        notifications += 1;
      });

      main.bus.emit(ev({ type: 'task.started', id: 'fact-2', info: { ...info }, time: 1_000 }));

      expect(service.getTranscriptCursor('s1', 'main')).toEqual(cursor);
      expect(store.getAgent('main')?.getItems().find((item) => item.kind === 'taskref')).toBe(taskref);
      expect(notifications).toBe(0);
      expect(service.getOpsSince('s1', 'main', cursor)?.batches).toEqual([]);
      service.dropSession('s1');
    });

    it('starts a fresh epoch after the live transcript store is rebuilt', async () => {
      const agents = new FakeAgents();
      const main = agents.add('main');
      const service = new TranscriptService({
        homeDir: '/nonexistent-home',
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      main.bus.emit(ev({ type: 'turn.started', turnId: 0, origin: { kind: 'user' } }));
      const oldCursor = service.getTranscriptCursor('s1', 'main');

      service.dropSession('s1');
      service.forSessionLive('s1');
      await service.whenReady('s1');
      main.bus.emit(ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' } }));
      const currentCursor = service.getTranscriptCursor('s1', 'main');

      expect(currentCursor.seq).toBe(oldCursor.seq);
      expect(currentCursor.epoch).not.toBe(oldCursor.epoch);
      expect(service.getOpsSince('s1', 'main', oldCursor)).toMatchObject({
        batches: [],
        throughSeq: currentCursor.seq,
        complete: false,
      });
      expect(service.getOpsSince('s1', 'main', { epoch: currentCursor.epoch, seq: 0 })?.complete).toBe(true);
      service.dropSession('s1');
    });

    it('resets the transcript store and starts a new epoch after a history rewrite', async () => {
      const agents = new FakeAgents();
      const main = agents.add('main');
      const service = new TranscriptService({
        homeDir: '/nonexistent-home',
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      });
      const store = service.forSessionLive('s1')!;
      await service.whenReady('s1');
      main.bus.emit(ev({ type: 'turn.started', turnId: 0, origin: { kind: 'user' } }));
      const oldCursor = service.getTranscriptCursor('s1', 'main');
      const rewritten: AgentTranscriptSnapshot = {
        items: [
          {
            kind: 'turn',
            turnId: 't0',
            ordinal: 0,
            state: 'completed',
            origin: { kind: 'user' },
            prompt: 'rewritten',
            steps: [],
          },
        ],
        tasks: [],
        interactions: [],
        attachments: [],
        todos: [],
        prompts: [],
        meta: {},
        hasMoreOlder: false,
      };
      service.readColdSnapshot = async () => rewritten;

      await service.reconcileAfterRewrite('s1', 'main');

      const currentCursor = service.getTranscriptCursor('s1', 'main');
      expect(currentCursor).toMatchObject({ seq: 0 });
      expect(currentCursor.epoch).not.toBe(oldCursor.epoch);
      expect(store.getAgent('main')?.snapshot()).toEqual({
        ...rewritten,
        toolCallCount: 0,
        toolCallCountKnown: true,
      });
      expect(service.getOpsSince('s1', 'main', oldCursor)).toMatchObject({
        batches: [],
        throughSeq: 0,
        complete: false,
      });
      service.dropSession('s1');
    });

    it.each(['rewrite', 'retry'] as const)('retains live completion received while a %s projection is rebuilding', async (mode) => {
      const home = await seedWireHome();
      const agents = new FakeAgents();
      const main = agents.add('main', { loopStatus: { state: 'running', activeTurnId: 0 } });
      let onRead: (() => void) | undefined;
      let failRead = false;
      const service = new TranscriptService({
        homeDir: home,
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
        wireRecordReader: async (path, options) => {
          if (failRead) { failRead = false; throw new Error('fixture read failure'); }
          const read = await streamWireRecords(path, options);
          onRead?.();
          return read;
        },
      });
      try {
        const store = service.forSessionLive('s1')!;
        await service.whenReady('s1');
        const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
        await appendFile(wirePath, `${JSON.stringify({
          type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 0, step: 1, uuid: 'rewrite-step' }, time: 1_500,
        })}\n`);
        if (mode === 'retry') {
          failRead = true;
          await service.reconcileAfterRewrite('s1');
          await appendFile(wirePath, `${JSON.stringify({ type: 'fixture.padding' })}\n`);
        }
        const complete = vi.fn(() => main.bus.emit(ev({ type: 'turn.ended', turnId: 0, reason: 'completed', durationMs: 50, time: 2_000 })));
        onRead = complete;
        if (mode === 'rewrite') await service.reconcileAfterRewrite('s1');
        else await service.ensureAgentHistory('s1', 'main');
        expect(complete).toHaveBeenCalledOnce();
        expect(store.getAgent('main')?.getTurn('t0')).toMatchObject({ state: 'completed', durationMs: 50 });
      } finally {
        service.dispose();
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('marks catch-up incomplete once the bounded journal evicts old batches', async () => {
      const agents = new FakeAgents();
      const main = agents.add('main');
      const service = new TranscriptService({
        homeDir: '/nonexistent-home',
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      const base = service.getSeqWatermark('s1', 'main');

      for (let turnId = 1; turnId <= TRANSCRIPT_OPS_JOURNAL_CAPACITY + 1; turnId++) {
        main.bus.emit(ev({ type: 'turn.started', turnId, origin: { kind: 'user' } }));
      }
      const watermark = service.getSeqWatermark('s1', 'main');
      expect(watermark).toBe(base + TRANSCRIPT_OPS_JOURNAL_CAPACITY + 1);

      const evicted = service.getOpsSince('s1', 'main', base);
      expect(evicted?.complete).toBe(false);
      expect(evicted?.throughSeq).toBe(watermark);
      expect(evicted?.batches).toHaveLength(TRANSCRIPT_OPS_JOURNAL_CAPACITY);

      const recent = service.getOpsSince('s1', 'main', watermark - 10);
      expect(recent?.complete).toBe(true);
      expect(recent?.batches.map((batch) => batch.seq)).toEqual(
        Array.from({ length: 10 }, (_, i) => watermark - 9 + i),
      );
      service.dropSession('s1');
    });

    it('keeps a continuous newest window after repeated evictions compact the journal head', async () => {
      const agents = new FakeAgents();
      const main = agents.add('main');
      const service = new TranscriptService({
        homeDir: '/nonexistent-home',
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
      });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      const base = service.getSeqWatermark('s1', 'main');

      const extra = 1100;
      for (let turnId = 1; turnId <= TRANSCRIPT_OPS_JOURNAL_CAPACITY + extra; turnId++) {
        main.bus.emit(ev({ type: 'turn.started', turnId, origin: { kind: 'user' } }));
      }
      const watermark = service.getSeqWatermark('s1', 'main');
      expect(watermark).toBe(base + TRANSCRIPT_OPS_JOURNAL_CAPACITY + extra);

      const window = service.getOpsSince('s1', 'main', watermark - TRANSCRIPT_OPS_JOURNAL_CAPACITY);
      expect(window?.complete).toBe(true);
      expect(window?.batches).toHaveLength(TRANSCRIPT_OPS_JOURNAL_CAPACITY);
      expect(window?.batches[0]?.seq).toBe(watermark - TRANSCRIPT_OPS_JOURNAL_CAPACITY + 1);

      const evicted = service.getOpsSince('s1', 'main', base);
      expect(evicted?.complete).toBe(false);
      service.dropSession('s1');
    });

    it('drops a batch over the agent byte cap without retaining it or the prefix it gaps', async () => {
      const agents = new FakeAgents();
      const main = agents.add('main');
      const service = new TranscriptService({
        homeDir: '/nonexistent-home',
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
        opsJournalLimits: { maxAgentBytes: 640, maxSessionBytes: 1 << 20, maxTotalBytes: 1 << 20 },
      });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      const base = service.getSeqWatermark('s1', 'main');
      const epoch = service.getTranscriptCursor('s1', 'main').epoch;

      main.bus.emit(
        ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' }, prompt: 'a'.repeat(32) }),
      );
      expect(service.getTranscriptCursor('s1', 'main')).toMatchObject({ seq: base + 1, epoch });

      main.bus.emit(
        ev({ type: 'turn.started', turnId: 2, origin: { kind: 'user' }, prompt: 'b'.repeat(2048) }),
      );
      const watermark = service.getSeqWatermark('s1', 'main');
      expect(watermark).toBe(base + 2);

      const beforeGap = service.getOpsSince('s1', 'main', base);
      expect(beforeGap).toMatchObject({ epoch, throughSeq: watermark, complete: false });
      expect(beforeGap?.batches).toEqual([]);
      expect(service.getOpsSince('s1', 'main', base + 1)?.complete).toBe(false);

      main.bus.emit(ev({ type: 'turn.started', turnId: 3, origin: { kind: 'user' }, prompt: 'ok' }));
      const afterGap = service.getOpsSince('s1', 'main', base + 2);
      expect(afterGap?.complete).toBe(true);
      expect(afterGap?.epoch).toBe(epoch);
      expect(afterGap?.batches.map((batch) => batch.seq)).toEqual([base + 3]);
      expect(service.getOpsSince('s1', 'main', base + 1)?.complete).toBe(false);
      service.dropSession('s1');
    });

    it('evicts the oldest retained batch once the per-agent byte budget trips', async () => {
      const agents = new FakeAgents();
      const main = agents.add('main');
      const service = new TranscriptService({
        homeDir: '/nonexistent-home',
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
        opsJournalLimits: { maxAgentBytes: 3000, maxSessionBytes: 1 << 20, maxTotalBytes: 1 << 20 },
      });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      const base = service.getSeqWatermark('s1', 'main');
      const epoch = service.getTranscriptCursor('s1', 'main').epoch;

      for (let turnId = 1; turnId <= 4; turnId += 1) {
        main.bus.emit(
          ev({ type: 'turn.started', turnId, origin: { kind: 'user' }, prompt: 'm'.repeat(512) }),
        );
      }
      const watermark = service.getSeqWatermark('s1', 'main');
      expect(watermark).toBe(base + 4);

      const evicted = service.getOpsSince('s1', 'main', base);
      expect(evicted?.complete).toBe(false);
      expect(evicted?.throughSeq).toBe(watermark);
      const recent = service.getOpsSince('s1', 'main', base + 2);
      expect(recent?.complete).toBe(true);
      expect(recent?.epoch).toBe(epoch);
      expect(recent?.batches.map((batch) => batch.seq)).toEqual([base + 3, base + 4]);
      expect(service.getOpsSince('s1', 'main', { epoch: 'ep_stale', seq: base + 2 })?.complete).toBe(
        false,
      );
      service.dropSession('s1');
    });

    it('enforces the per-session byte budget across agent journals', async () => {
      const agents = new FakeAgents();
      const main = agents.add('main');
      const service = new TranscriptService({
        homeDir: '/nonexistent-home',
        core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
        opsJournalLimits: { maxAgentBytes: 1 << 20, maxSessionBytes: 3000, maxTotalBytes: 1 << 20 },
      });
      service.forSessionLive('s1');
      await service.whenReady('s1');
      const base = service.getSeqWatermark('s1', 'main');

      for (let turnId = 1; turnId <= 2; turnId += 1) {
        main.bus.emit(
          ev({ type: 'turn.started', turnId, origin: { kind: 'user' }, prompt: 'm'.repeat(512) }),
        );
      }
      expect(service.getOpsSince('s1', 'main', base)?.complete).toBe(true);
      expect(service.getOpsSince('s1', 'main', base)?.batches).toHaveLength(2);

      const sub = agents.add('sub-1');
      sub.bus.emit(
        ev({ type: 'turn.started', turnId: 1, origin: { kind: 'user' }, prompt: 's'.repeat(512) }),
      );
      const subCatchup = service.getOpsSince('s1', 'sub-1', 0);
      expect(subCatchup?.throughSeq).toBe(1);
      expect(subCatchup?.complete).toBe(false);
      expect(subCatchup?.batches).toEqual([]);

      const mainCatchup = service.getOpsSince('s1', 'main', base);
      expect(mainCatchup?.complete).toBe(true);
      expect(mainCatchup?.batches).toHaveLength(2);
      service.dropSession('s1');
    });
  });

  describe('prompt queue reconciliation', () => {
    async function seedPromptReplayWire(): Promise<string> {
      const home = await mkdtemp(join(tmpdir(), 'transcript-prompts-'));
      const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
      await mkdir(wireDir, { recursive: true });
      const records: Record<string, unknown>[] = [
        {
          type: 'prompt.enqueued',
          promptId: 'agent-msg-1',
          userMessageId: 'agent-msg-1',
          queueIndex: 0,
          revision: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          message: {
            id: 'agent-msg-1',
            role: 'user',
            content: [{ type: 'text', text: 'from subagent' }],
            origin: { kind: 'agent_message', messageId: 'agent-msg-1', senderAgentId: 'agent-9' },
          },
          time: 1_000,
        },
        {
          type: 'prompt.enqueued',
          promptId: 'msg_steered',
          userMessageId: 'msg_steered',
          queueIndex: 0,
          revision: 0,
          createdAt: '2026-01-01T00:00:01.000Z',
          message: {
            id: 'msg_steered',
            role: 'user',
            content: [{ type: 'text', text: 'steer me' }],
            origin: { kind: 'user' },
          },
          time: 1_001,
        },
        {
          type: 'prompt.enqueued',
          promptId: 'msg_orphan',
          userMessageId: 'msg_orphan',
          queueIndex: 1,
          revision: 0,
          createdAt: '2026-01-01T00:00:02.000Z',
          message: {
            id: 'msg_orphan',
            role: 'user',
            content: [{ type: 'text', text: 'orphan' }],
            origin: { kind: 'user' },
          },
          time: 1_002,
        },
        {
          type: 'prompt.steered',
          activePromptId: 'agent-msg-1',
          promptIds: ['msg_steered'],
          content: [{ type: 'text', text: 'steer me' }],
          steeredAt: '2026-01-01T00:00:03.000Z',
          time: 1_003,
        },
      ];
      await writeFile(
        join(wireDir, 'wire.jsonl'),
        `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
      );
      return home;
    }

    it('settles cold-replayed queued prompts the engine no longer owns', async () => {
      const home = await seedPromptReplayWire();
      try {
        const agents = new FakeAgents();
        agents.add('main', { loopStatus: { state: 'idle' }, prompts: { pending: [] } });
        const service = new TranscriptService({
          homeDir: home,
          core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
        });
        const store = service.forSessionLive('s1');
        await service.whenReady('s1');

        const transcript = store?.getAgent('main');
        expect(transcript?.getPrompt('msg_steered')).toMatchObject({
          status: 'completed',
          steeredAt: '2026-01-01T00:00:03.000Z',
        });
        expect(transcript?.getPrompt('msg_orphan')).toMatchObject({
          status: 'aborted',
          abortedBeforeStart: true,
        });
        expect(transcript?.getPrompt('agent-msg-1')).toBeUndefined();
        service.dropSession('s1');
      } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('keeps a recovered engine-pending queue while settling stale replay prompts', async () => {
      const home = await seedPromptReplayWire();
      try {
        const agents = new FakeAgents();
        agents.add('main', {
          loopStatus: { state: 'idle' },
          prompts: {
            pending: [
              {
                id: 'msg_recovered',
                userMessageId: 'msg_recovered',
                createdAt: '2026-01-01T00:00:04.000Z',
                state: 'pending',
                message: { role: 'user', content: [{ type: 'text', text: 'recovered' }] },
                revision: 1,
              },
            ],
          },
        });
        const service = new TranscriptService({
          homeDir: home,
          core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents),
        });
        const store = service.forSessionLive('s1');
        await service.whenReady('s1');

        const transcript = store?.getAgent('main');
        expect(transcript?.getPrompt('msg_recovered')).toMatchObject({ status: 'queued' });
        expect(transcript?.getPrompt('msg_steered')).toMatchObject({
          status: 'completed',
          steeredAt: '2026-01-01T00:00:03.000Z',
        });
        expect(transcript?.getPrompt('msg_orphan')).toMatchObject({
          status: 'aborted',
          abortedBeforeStart: true,
        });
        service.dropSession('s1');
      } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });

    it('settles unowned crashed running prompts on cold snapshots and live attach while preserving an engine-active prompt', async () => {
      const home = await mkdtemp(join(tmpdir(), 'transcript-crashed-running-prompt-'));
      try {
        const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
        await mkdir(wireDir, { recursive: true });
        const records: Record<string, unknown>[] = [
          {
            type: 'prompt.enqueued',
            promptId: 'p-crashed-hist',
            userMessageId: 'p-crashed-hist',
            queueIndex: 0,
            revision: 0,
            createdAt: '2026-01-01T00:00:00.000Z',
            message: { id: 'p-crashed-hist', role: 'user', content: [{ type: 'text', text: 'day-old crashed turn' }], origin: { kind: 'user' } },
            time: 1_000,
          },
          { type: 'prompt.launch_committed', promptId: 'p-crashed-hist', time: 1_010 },
          {
            type: 'turn.prompt',
            turnId: 13,
            promptId: 'p-crashed-hist',
            input: [{ type: 'text', text: 'day-old crashed turn' }],
            origin: { kind: 'user' },
            managed: true,
            time: 1_020,
          },
          {
            type: 'prompt.enqueued',
            promptId: 'p-peer-wake',
            userMessageId: 'p-peer-wake',
            queueIndex: 0,
            revision: 0,
            createdAt: '2026-01-01T02:00:00.000Z',
            message: { id: 'p-peer-wake', role: 'user', content: [{ type: 'text', text: 'wake' }], origin: { kind: 'peer_thread' } },
            time: 7_200_000,
          },
          { type: 'prompt.launch_committed', promptId: 'p-peer-wake', time: 7_200_010 },
          {
            type: 'turn.prompt',
            turnId: 14,
            promptId: 'p-peer-wake',
            input: [{ type: 'text', text: 'wake' }],
            origin: { kind: 'peer_thread' },
            managed: true,
            time: 7_200_020,
          },
          { type: 'turn.ended', turnId: 14, reason: 'completed', time: 7_205_000 },
          {
            type: 'prompt.enqueued',
            promptId: 'p-tail-crashed',
            userMessageId: 'p-tail-crashed',
            queueIndex: 0,
            revision: 0,
            createdAt: '2026-01-01T03:00:00.000Z',
            message: { id: 'p-tail-crashed', role: 'user', content: [{ type: 'text', text: 'tail crashed turn' }], origin: { kind: 'user' } },
            time: 10_800_000,
          },
          { type: 'prompt.launch_committed', promptId: 'p-tail-crashed', time: 10_800_010 },
          {
            type: 'turn.prompt',
            turnId: 15,
            promptId: 'p-tail-crashed',
            input: [{ type: 'text', text: 'tail crashed turn' }],
            origin: { kind: 'user' },
            managed: true,
            time: 10_800_020,
          },
        ];
        await writeFile(
          join(wireDir, 'wire.jsonl'),
          `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
        );

        const coldService = new TranscriptService({ homeDir: home, core: coldCore() });
        const cold = await coldService.readColdSnapshot('s1', 'main');
        expect(cold?.prompts.find((prompt) => prompt.promptId === 'p-crashed-hist')).toMatchObject({ status: 'aborted' });
        expect(cold?.prompts.find((prompt) => prompt.promptId === 'p-tail-crashed')).toMatchObject({ status: 'aborted' });
        expect(cold?.prompts.some((prompt) => prompt.status === 'running')).toBe(false);
        coldService.dispose();

        const idleAgents = new FakeAgents();
        idleAgents.add('main', { loopStatus: { state: 'idle' }, prompts: { pending: [] } });
        const liveIdleService = new TranscriptService({
          homeDir: home,
          core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), idleAgents),
        });
        const idleStore = liveIdleService.forSessionLive('s1');
        await liveIdleService.whenReady('s1');
        expect(idleStore?.getAgent('main')?.getPrompt('p-crashed-hist')).toMatchObject({ status: 'aborted' });
        expect(idleStore?.getAgent('main')?.getPrompt('p-tail-crashed')).toMatchObject({ status: 'aborted' });
        liveIdleService.dropSession('s1');
        liveIdleService.dispose();

        const activeAgents = new FakeAgents();
        activeAgents.add('main', {
          loopStatus: { state: 'running', turnId: 15 },
          prompts: {
            active: {
              id: 'p-tail-crashed',
              userMessageId: 'p-tail-crashed',
              createdAt: '2026-01-01T03:00:00.000Z',
              state: 'running',
              message: { role: 'user', content: [{ type: 'text', text: 'tail crashed turn' }] },
              revision: 0,
            },
            pending: [],
          },
        });
        const liveActiveService = new TranscriptService({
          homeDir: home,
          core: fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), activeAgents),
        });
        const activeStore = liveActiveService.forSessionLive('s1');
        await liveActiveService.whenReady('s1');
        expect(activeStore?.getAgent('main')?.getPrompt('p-crashed-hist')).toMatchObject({ status: 'aborted' });
        expect(activeStore?.getAgent('main')?.getPrompt('p-tail-crashed')).toMatchObject({ status: 'running' });
        liveActiveService.dropSession('s1');
        liveActiveService.dispose();
      } finally {
        await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    });
  });

  it('keeps coldSnapshotCache unprojected across readPlanInteractions, drops droppedTail on live attach, and preserves legacy implicit turn ordinals', async () => {
    const home = await mkdtemp(join(tmpdir(), 'transcript-cold-cache-and-legacy-'));
    const mainWireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
    const legacyWireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'legacy-sub');
    await mkdir(mainWireDir, { recursive: true });
    await mkdir(legacyWireDir, { recursive: true });
    const mainWirePath = join(mainWireDir, 'wire.jsonl');
    const legacyWirePath = join(legacyWireDir, 'wire.jsonl');

    const mainRecords: Record<string, unknown>[] = [];
    for (let id = 0; id < 28; id += 1) {
      mainRecords.push(
        {
          type: 'turn.prompt',
          turnId: id,
          promptId: `p-${id}`,
          input: [{ type: 'text', text: `turn-body-${id}` }],
          origin: { kind: 'user' },
          time: 1_000 + id,
        },
        { type: 'fixture.padding', padding: 'x'.repeat(96 << 10) },
        { type: 'turn.ended', turnId: id, reason: 'completed', time: 2_000 + id },
      );
    }
    await writeFile(mainWirePath, `${mainRecords.map((record) => JSON.stringify(record)).join('\n')}\n`);

    const legacyRecords: Record<string, unknown>[] = [];
    for (let id = 0; id < 25; id += 1) {
      legacyRecords.push(
        {
          type: 'turn.prompt',
          promptId: `legacy-${id}`,
          input: [{ type: 'text', text: `legacy-open-${id}` }],
          origin: { kind: 'user' },
          time: 3_000 + id,
        },
        { type: 'fixture.padding', padding: 'y'.repeat(64 << 10) },
        { type: 'turn.ended', reason: 'completed', time: 4_000 + id },
      );
    }
    await writeFile(legacyWirePath, `${legacyRecords.map((record) => JSON.stringify(record)).join('\n')}\n`);

    const agents = new FakeAgents();
    agents.add('main');
    const liveCore = fakeCoreWithAgents(new SessionInteractionService(new TestSessionStateService()), agents);
    let live = false;
    const cold = coldCore();
    const promotableCore: Scope = {
      accessor: {
        get: (token: unknown) => (live ? liveCore.accessor.get(token as never) : cold.accessor.get(token as never)),
      },
    } as unknown as Scope;

    const service = new TranscriptService({ homeDir: home, core: promotableCore });
    try {
      const stripped = await service.readColdPageSnapshot(
        's1',
        'main',
        (snapshot) => ({ ...snapshot, items: [], tasks: [], prompts: [], todos: [], attachments: [] }),
        undefined,
        false,
        undefined,
        false,
        true,
      );
      expect(stripped?.items).toEqual([]);

      const coldTail = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', pageSize: 20 });
      const coldTurns = (coldTail?.items ?? []).filter((item) => item.kind === 'turn');
      expect(coldTurns.length).toBeGreaterThan(0);
      expect(coldTurns.at(-1)).toMatchObject({ turnId: 't27' });

      const legacyTail = await readSessionViewTranscriptPage(service, 's1', { agentId: 'legacy-sub', pageSize: 20 });
      const legacyTurns = (legacyTail?.items ?? []).filter((item) => item.kind === 'turn');
      expect(legacyTurns.at(-1)).toMatchObject({ turnId: 't24', prompt: 'legacy-open-24' });

      await service.readProjectedColdTurn('s1', 'main', 't2');
      live = true;
      service.forSessionLive('s1', { tailFirst: true });
      const liveAttached = await service.ensureAgentHistory('s1', 'main', { tailFirst: true });
      const liveTurns = (liveAttached?.snapshot().items ?? []).filter((item) => item.kind === 'turn');
      expect(liveTurns.at(-1)).toMatchObject({ turnId: 't27' });
    } finally {
      service.dispose();
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }, 60_000);
});


it('reads three cold pages of a few-record large source once, preserving canonical markers, taskrefs, undo and clear', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-page-source-'));
  const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
  await mkdir(wireDir, { recursive: true });
  const wirePath = join(wireDir, 'wire.jsonl');
  const large = 'body 汉😀 '.repeat(100_000);
  const prompt = (turnId: number) => ({ type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text: `${turnId}:${large}` }], origin: { kind: 'user' }, time: turnId + 1000 });
  const records: Record<string, unknown>[] = [prompt(99), { type: 'context.clear' }, prompt(0), prompt(1), prompt(2),
    { type: 'plan_mode.enter', id: 'plan-example', time: 2000 },
    { type: 'task.started', info: { taskId: 'task-example', kind: 'process', description: 'example', status: 'running', startedAt: 2001, endedAt: null }, time: 2001 },
    prompt(3), prompt(4), prompt(5), { type: 'context.undo', count: 1 }];
  await writeFile(wirePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  const database = HistoryNavigationDb.lazy(join(home, 'navigation.sqlite'));
  const navigation = new HistoryLocatorStore(database, service);
  service.setHistoryLocatorReader(() => navigation);
  const draft = new AgentTranscriptDraft('main');
  const reducer = new TranscriptFactReducer(draft);
  const adapter = new TranscriptWireAdapter('main', { turn: (id) => draft.getTurn(id), tool: (id) => draft.getToolCall(id), task: (id) => draft.getTask(id) });
  for (const record of records) reducer.apply(adapter.add(record as { type: string }));
  reducer.apply(adapter.finish());
  const key = (item: AgentTranscriptSnapshot['items'][number]) => item.kind === 'turn' ? `turn:${item.turnId}` : item.kind === 'marker' ? `marker:${item.markerId}` : `taskref:${item.refId}`;
  try {
    const size = (await fsPromises.stat(wirePath)).size;
    expect(size).toBeGreaterThan(4 << 20);
    const firstPageStarted = Date.now();
    const items: AgentTranscriptSnapshot['items'][number][] = [];
    let cursor: string | undefined;
    let pages = 0;
    let preparing = 0;
    let firstPageMs = 0;
    for (;;) {
      const beforeTurn = cursor?.startsWith('turn:') === true ? cursor.slice(5) : undefined;
      const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeTurn, beforeItem: beforeTurn === undefined ? cursor : undefined, pageSize: 2 });
      if (page?.items.length === 0) {
        if (!page.has_more) {
          expect(cursor).toBeDefined();
          expect(page.next_cursor).toBeUndefined();
          break;
        }
        expect(page.read?.readiness).toBe('preparing');
        expect(page.next_cursor).toBeDefined();
        expect(++preparing).toBeLessThan(16);
        cursor = page.next_cursor;
        continue;
      }
      expect(page?.items.length).toBeGreaterThan(0);
      items.unshift(...page!.items);
      if (++pages === 1) {
        expect(service.memoryReport().coldReads.bytes).toBeLessThan(size);
        firstPageMs = Date.now() - firstPageStarted;
      }
      if (page!.next_cursor === undefined) break;
      expect(page!.next_cursor).not.toBe(cursor);
      cursor = page!.next_cursor;
    }
    expect(pages).toBeGreaterThanOrEqual(3);
    expect(items.map(key)).toEqual(draft.snapshot().items.map(key));
    expect(items.filter((item) => item.kind === 'turn').map((item) => item.turnId)).toEqual(['t0', 't1', 't2', 't3', 't4']);
    expect(items.some((item) => item.kind === 'marker')).toBe(true);
    expect(items.some((item) => item.kind === 'taskref')).toBe(true);
    expect(service.memoryReport().coldReads.bytes).toBeGreaterThan(0);
    expect(service.memoryReport().coldReads.records).toBeLessThanOrEqual(records.length);
    let last = items.find((item): item is TranscriptTurn => item.kind === 'turn' && item.turnId === 't4')!;
    let reads = 0;
    while (last.contentRefs?.length) {
      try {
        last = applyContentSegment(last, (await readSessionViewTranscriptContent(service, 's1', { agentId: 'main', ref: last.contentRefs[0]! }))!);
      } catch (error) { if (!(error instanceof CanonicalEntityPreparingError)) throw error; }
      expect(++reads).toBeLessThan(100);
    }
    expect(last.prompt).toBe(`4:${large}`);
    const readsBeforeAppend = service.memoryReport().coldReads.completed;
    expect(navigation.canonicalReadReport().replayBytes).toBe(0);
    await appendFile(wirePath, `${JSON.stringify({ type: 'context.clear' })}\n${JSON.stringify(prompt(6))}\n`);
    const changed = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main' });
    expect(changed?.items.filter((item) => item.kind === 'turn').map((item) => item.turnId)).toEqual(['t6']);
    expect(service.memoryReport().coldReads.completed).toBeGreaterThan(readsBeforeAppend);
    console.log('cold-page-preview-cache', JSON.stringify({ wireBytes: size, records: records.length, pages, firstPageMs, coldReads: service.memoryReport().coldReads, target: navigation.canonicalReadReport() }));
  } finally { service.dispose(); await database.close(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});

it('continues beforeTurn past a leading higher turn when the tail window does not contain the anchor', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-anchor-ordinal-'));
  const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
  await mkdir(wireDir, { recursive: true });
  const wirePath = join(wireDir, 'wire.jsonl');
  const prompt = (turnId: number, text: string) => JSON.stringify({
    type: 'turn.prompt', turnId, promptId: `p${turnId}`,
    input: [{ type: 'text', text }], origin: { kind: 'user' }, time: 1000 + turnId,
  });
  const lines = [
    prompt(99, 'h'.repeat((8 << 20) + (64 << 10))),
    JSON.stringify({ type: 'context.clear' }),
    prompt(0, 'zero'),
    prompt(1, 'one'),
    prompt(2, 'two'),
    ...Array.from({ length: 12 }, (_, index) => prompt(30 + index, 'p'.repeat(1 << 20))),
    prompt(50, 'tail'),
  ];
  await writeFixtureFile(wirePath, `${lines.join('\n')}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const tail = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', pageSize: 1 });
    expect(tail?.items.some((item) => item.kind === 'turn' && item.turnId === 't2')).toBe(false);
    let older = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeTurn: 't2', pageSize: 1 });
    if ((older?.items.length ?? 0) === 0) {
      expect(older?.has_more).toBe(true);
      expect(older?.next_cursor).toBeDefined();
      older = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeTurn: 't2', pageSize: 1 });
    }
    expect(older?.items[0]).toMatchObject({ kind: 'turn', turnId: 't1' });
    let oldest = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeTurn: 't1', pageSize: 1 });
    if ((oldest?.items.length ?? 0) === 0) {
      expect(oldest?.has_more).toBe(true);
      expect(oldest?.next_cursor).toBeDefined();
      oldest = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeTurn: 't1', pageSize: 1 });
    }
    expect(oldest?.items.find((item) => item.kind === 'turn')).toMatchObject({ turnId: 't0' });
    expect(oldest?.has_more).toBe(false);
    expect(oldest?.next_cursor).toBeUndefined();
    let resident = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeTurn: 't50', pageSize: 1 });
    for (let attempt = 0; resident?.items.length === 0 && attempt < 16; attempt += 1) {
      expect(resident.has_more).toBe(true);
      expect(resident.next_cursor).toBeDefined();
      resident = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeTurn: 't50', pageSize: 1 });
    }
    expect(resident?.items.find(item => item.kind === 'turn')).toMatchObject({ turnId: 't41' });
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
});

it('recovers a recent orphan opening from the tail instead of scanning an unrelated large prefix', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-recent-orphan-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  await mkdir(dirname(path), { recursive: true });
  const padding = `${JSON.stringify({ type: 'fixture.padding', padding: 'x'.repeat(256 << 10) })}\n`;
  for (let index = 0; index < 96; index++) await appendFixtureFile(path, padding);
  await appendFixtureFile(path, [
    { type: 'turn.prompt', turnId: 0, promptId: 'p0', input: [{ type: 'text', text: 'older opening' }], origin: { kind: 'user' } },
    { type: 'turn.ended', turnId: 0, reason: 'completed' },
    { type: 'plan_mode.enter', id: 'nearby-plan' },
    { type: 'turn.prompt', turnId: 1, promptId: 'p1', input: [{ type: 'text', text: 'recent opening' }], origin: { kind: 'user' } },
    { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 1, step: 1, uuid: 'recent-step' } },
  ].map(record => JSON.stringify(record)).join('\n') + '\n');
  for (let index = 0; index < 8; index++) await appendFixtureFile(path, [
    { type: 'context.append_loop_event', event: { type: 'tool.call', turnId: 1, stepUuid: 'recent-step', uuid: `f${index}`, toolCallId: `c${index}`, name: 'Read', args: {} } },
    { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: `c${index}`, result: { output: 'x'.repeat(256 << 10), isError: false } } },
  ].map(record => JSON.stringify(record)).join('\n') + '\n');
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const tail = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', pageSize: 2 });
    expect(tail?.items.find(item => item.kind === 'turn')).toMatchObject({ turnId: 't1', origin: { kind: 'other' } });
    const before = service.memoryReport().coldReads.bytes;
    const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: 'turn:t1', pageSize: 2 });
    expect(page?.items).toContainEqual(expect.objectContaining({ kind: 'marker', markerId: 'wire:v2:plan_mode.enter:nearby-plan' }));
    expect(service.memoryReport().coldReads.bytes - before).toBeLessThan(8 << 20);
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});

it.each(['cold', 'derived'] as const)('continues a recent orphan beside a newer turn without scanning an unrelated prefix (%s)', async (source) => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-adjacent-orphan-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  await mkdir(dirname(path), { recursive: true });
  const padding = `${JSON.stringify({ type: 'fixture.padding', padding: 'x'.repeat(256 << 10) })}\n`;
  for (let index = 0; index < 96; index++) await appendFixtureFile(path, padding);
  const prompt = (turnId: number) => ({ type: 'turn.prompt', turnId, promptId: `p${turnId}`,
    input: [{ type: 'text', text: `opening-${turnId}` }], origin: { kind: 'user' } });
  await appendFixtureFile(path, [prompt(89), { type: 'turn.ended', turnId: 89, reason: 'completed' },
    { type: 'plan_mode.enter', id: 'adjacent-plan' }, prompt(90),
    { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 90, step: 1, uuid: 'recent-step' } },
  ].map(record => JSON.stringify(record)).join('\n') + '\n');
  for (let index = 0; index < 48; index++) await appendFixtureFile(path, [
    { type: 'context.append_loop_event', event: { type: 'tool.call', turnId: 90, stepUuid: 'recent-step', uuid: `f${index}`, toolCallId: `c${index}`, name: 'Read', args: {} } },
    { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: `c${index}`, result: { output: 'x'.repeat(256 << 10), isError: false } } },
  ].map(record => JSON.stringify(record)).join('\n') + '\n');
  await appendFixtureFile(path, [ { type: 'turn.ended', turnId: 90, reason: 'completed' }, prompt(91) ].map(record => JSON.stringify(record)).join('\n') + '\n');
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', pageSize: 1 });
    if (source === 'derived') {
      const resident = new AgentTranscript('main');
      resident.apply([{ op: 'reset', agentId: 'main', snapshot: (await service.readColdPageSnapshot('s1', 'main', value => value))! }]);
      vi.spyOn(service, 'forSessionLive').mockReturnValue({ agents: () => [] } as unknown as TranscriptStore);
      vi.spyOn(service, 'ensureAgentHistory').mockResolvedValue(resident);
      vi.spyOn(service, 'verifyTranscriptLiveCoverage').mockResolvedValue(false);
      vi.spyOn(service, 'getTranscriptCursor').mockReturnValue({ epoch: 'resident-test', seq: 7 });
    }
    const forwardSeek = vi.spyOn(service, 'readAnchoredColdSnapshot');
    const before = service.memoryReport().coldReads.bytes;
    let cursor = 'turn:t90';
    let found = false;
    let preparations = 0;
    for (let attempt = 0; attempt < 6; attempt++) {
      const start = service.memoryReport().coldReads.bytes;
      const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: cursor, pageSize: 1 });
      expect(service.memoryReport().coldReads.bytes - start).toBeLessThan(8 << 20);
      expect(forwardSeek).not.toHaveBeenCalled();
      if (page?.items.some(item => item.kind === 'marker' && item.markerId === 'wire:v2:plan_mode.enter:adjacent-plan')) { found = true; break; }
      expect(page).toMatchObject({ items: [], has_more: true, read: { source, readiness: 'preparing' } });
      preparations++;
      expect(page?.next_cursor).toBeDefined();
      cursor = page!.next_cursor!;
    }
    expect(preparations).toBeGreaterThan(0);
    expect(found).toBe(true);
    expect(service.memoryReport().coldReads.bytes - before).toBeLessThan(16 << 20);
    expect(service.memoryReport().coldWindowBytes).toBeLessThanOrEqual(32 << 20);
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});

it.each([
  { source: 'cold', delivered: false, marker: false, gap: false }, { source: 'derived', delivered: false, marker: false, gap: false },
  { source: 'cold', delivered: true, marker: false, gap: false }, { source: 'derived', delivered: true, marker: false, gap: false },
  { source: 'cold', delivered: false, marker: true, gap: false }, { source: 'derived', delivered: false, marker: true, gap: false },
  { source: 'cold', delivered: true, marker: false, gap: true }, { source: 'derived', delivered: true, marker: false, gap: true },
] as const)('recovers a managed opening with no prompt body without scanning the unrelated prefix (%j)', async ({ source, delivered, marker, gap }) => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-managed-opening-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  await mkdir(dirname(path), { recursive: true });
  const line = (record: object) => `${JSON.stringify(record)}\n`;
  const origin = delivered ? { kind: 'agent_message', messageId: 'task-delivery', senderAgentId: 'example-agent' }
    : { kind: 'task', taskId: 'example-task', status: 'completed', notificationId: 'task:example-task:completed' };
  const prompt = { type: 'turn.prompt', turnId: 1, promptId: delivered ? 'task-delivery' : undefined,
    managed: true, input: [{ type: 'text', text: 'completed task body' }], origin, time: 2000 };
  const delivery = { type: 'context.append_message', message: { id: 'task-delivery', role: 'user', content: [{ type: 'text', text: 'completed task body' }], origin },
    delivery: { messageId: 'task-delivery', deliveryId: 'delivery-1', turnId: delivered ? undefined : 1, stepId: delivered ? undefined : 's1', step: delivered ? undefined : 1, origin: delivered ? 'mailbox' : 'queue' }, time: delivered ? 1999 : 2001 };
  await writeFixtureFile(path, line({ type: 'fixture.padding', padding: 'x'.repeat(256 << 10) }).repeat(96) +
    line({ type: 'turn.prompt', turnId: 0, promptId: 'p0', input: [{ type: 'text', text: 'earliest user message' }], origin: { kind: 'user' }, time: 1000 }) +
    line({ type: 'turn.ended', turnId: 0, reason: 'completed' }) +
    (delivered ? [delivery, ...(gap ? Array.from({ length: 16 }, () => ({ type: 'fixture.padding', padding: 'y'.repeat(256 << 10) })) : []), prompt] : [prompt, delivery]).map(line).join('') +
    line({ type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 1, step: 1, uuid: 's1' } }));
  for (let index = 0; index < 12; index++) await appendFixtureFile(path, [
    { type: 'context.append_loop_event', event: { type: 'tool.call', turnId: 1, stepUuid: 's1', uuid: `f${index}`, toolCallId: `c${index}`, name: 'Read', args: {} } },
    { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: `c${index}`, result: { output: 'x'.repeat(256 << 10), isError: false } } },
  ].map(line).join(''));
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const tail = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', pageSize: 20 });
    expect(tail?.items.find(item => item.kind === 'turn')).toMatchObject({ turnId: 't1', origin: { kind: 'other' } });
    if (source === 'derived') {
      const resident = new AgentTranscript('main');
      resident.apply([{ op: 'reset', agentId: 'main', snapshot: (await service.readColdPageSnapshot('s1', 'main', value => value, undefined, false, undefined, true, true))! }]);
      vi.spyOn(service, 'forSessionLive').mockReturnValue({ agents: () => [] } as unknown as TranscriptStore);
      vi.spyOn(service, 'ensureAgentHistory').mockResolvedValue(resident);
      vi.spyOn(service, 'verifyTranscriptLiveCoverage').mockResolvedValue(false);
      vi.spyOn(service, 'getTranscriptCursor').mockReturnValue({ epoch: 'resident-test', seq: 7 });
    }
    const forwardSeek = vi.spyOn(service, 'readAnchoredColdSnapshot');
    if (marker) {
      let materialized: AgentTranscriptSnapshot | undefined;
      for (let attempt = 0; attempt < 6; attempt++) {
        materialized = await service.readColdPageSnapshot('s1', 'main', value => value, undefined, true, 2 << 20, true, false, true);
        if (materialized?.items.some(item => item.kind === 'turn' && item.turnId === 't1' && item.message !== undefined)) break;
      }
      expect(materialized?.items).toContainEqual(expect.objectContaining({ kind: 'turn', turnId: 't1', message: expect.any(Object) }));
    }
    const cursor = Buffer.from(JSON.stringify({ v: 2, agentId: 'main', source, anchor: marker ? 'marker:message-delivery:reprojected-delivery' : 'turn:t1', seekTurn: 't1', beforeTurn: 't1', orphanTurn: 't1' })).toString('base64url');
    const before = service.memoryReport().coldReads.bytes;
    let elapsed = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => { elapsed += 251; return elapsed; });
    let recovered: Awaited<ReturnType<typeof readSessionViewTranscriptPage>>;
    try { recovered = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: cursor, pageSize: 20 }); }
    finally { clock.mockRestore(); }
    if (!marker) expect(recovered).toMatchObject({ items: [], has_more: true, read: { source, readiness: 'preparing' } });
    for (let attempt = 0; recovered?.read?.readiness === 'preparing' && attempt < 6; attempt++) {
      expect(recovered).toMatchObject({ items: [], has_more: true, read: { source } });
      expect(recovered.next_cursor).toBeDefined();
      expect(JSON.parse(Buffer.from(recovered.next_cursor!, 'base64url').toString('utf8'))).toMatchObject({ source, anchor: 'turn:t1', seekTurn: 't1', beforeTurn: 't1', orphanTurn: 't1' });
      const sliceStart = service.memoryReport().coldReads.bytes;
      recovered = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: recovered.next_cursor, pageSize: 20 });
      expect(service.memoryReport().coldReads.bytes - sliceStart).toBeLessThan(8 << 20);
    }
    expect(forwardSeek).not.toHaveBeenCalled();
    expect(recovered?.items).toContainEqual(expect.objectContaining({ kind: 'turn', turnId: 't1', origin: expect.objectContaining({ kind: delivered ? 'other' : 'task' }), message: expect.any(Object), startedAt: new Date(2000).toISOString() }));
    const task = recovered?.items.find((item): item is TranscriptTurn => item.kind === 'turn' && item.turnId === 't1');
    expect(task?.prompt).toBeUndefined();
    if (!delivered) expect(task?.steps.flatMap(step => step.frames)).toContainEqual(expect.objectContaining({ role: 'user', text: 'completed task body' }));
    const recoveredBytes = service.memoryReport().coldReads.bytes;
    expect(recoveredBytes - before).toBeLessThan(8 << 20);
    const older = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: recovered!.next_cursor, pageSize: 20 });
    expect(older?.items).toContainEqual(expect.objectContaining({ kind: 'turn', turnId: 't0', prompt: 'earliest user message' }));
    if (delivered) expect(older?.items).toContainEqual(expect.objectContaining({ kind: 'marker', marker: 'message.delivery', payload: expect.objectContaining({ messageId: 'task-delivery', text: 'completed task body' }) }));
    expect(service.memoryReport().coldReads.bytes - (gap ? recoveredBytes : before)).toBeLessThan(8 << 20);
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});

it.each(['cold', 'derived'] as const)('seeks before a long orphan turn in bounded slices and continues its marker page (%s)', async (source) => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-long-orphan-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  await mkdir(dirname(path), { recursive: true });
  const prompt = (turnId: number) => ({ type: 'turn.prompt', turnId, promptId: `p${turnId}`,
    input: [{ type: 'text', text: `original-${turnId}` }], origin: { kind: 'user' }, time: 1000 + turnId });
  for (let index = 0; index < 144; index++) await appendFixtureFile(path, `${JSON.stringify({ type: 'fixture.padding', padding: 'x'.repeat(64 << 10) })}\n`);
  await appendFixtureFile(path, [prompt(0), { type: 'turn.ended', turnId: 0, reason: 'completed' },
    { type: 'plan_mode.enter', id: 'older-plan', time: 1001 }, prompt(1),
    { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 1, step: 1, uuid: 's1' } }].map(record => JSON.stringify(record)).join('\n') + '\n');
  for (let index = 0; index < 96; index++) await appendFixtureFile(path, [
    { type: 'context.append_loop_event', event: { type: 'tool.call', turnId: 1, stepUuid: 's1', uuid: `f${index}`, toolCallId: `c${index}`, name: 'Read', args: {} } },
    { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: `c${index}`, result: { output: 'x'.repeat(128 << 10), isError: false } } },
  ].map(record => JSON.stringify(record)).join('\n') + '\n');
  await appendFixtureFile(path, [ { type: 'turn.ended', turnId: 1, reason: 'completed' }, prompt(2) ].map(record => JSON.stringify(record)).join('\n') + '\n');
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const tail = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', pageSize: 1 });
    expect(tail?.items.find(item => item.kind === 'turn')).toMatchObject({ turnId: 't2' });
    if (source === 'derived') {
      const resident = new AgentTranscript('main');
      resident.apply([{ op: 'reset', agentId: 'main', snapshot: (await service.readColdPageSnapshot('s1', 'main', value => value))! }]);
      vi.spyOn(service, 'forSessionLive').mockReturnValue({ agents: () => [] } as unknown as TranscriptStore);
      vi.spyOn(service, 'ensureAgentHistory').mockResolvedValue(resident);
      vi.spyOn(service, 'verifyTranscriptLiveCoverage').mockResolvedValue(false);
      vi.spyOn(service, 'getTranscriptCursor').mockReturnValue({ epoch: 'resident-test', seq: 7 });
    }
    const before = service.memoryReport().coldReads.bytes;
    let marker = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: 'turn:t1', pageSize: 1 });
    expect(service.memoryReport().coldReads.bytes - before).toBeLessThan(8 << 20);
    for (let attempt = 0; marker?.read?.readiness === 'preparing' && attempt < 6; attempt++) {
      expect(marker).toMatchObject({ items: [], has_more: true, read: { source } });
      expect(JSON.parse(Buffer.from(marker.next_cursor!, 'base64url').toString('utf8'))).toMatchObject({ anchor: 'turn:t1', source });
      const sliceStart = service.memoryReport().coldReads.bytes;
      marker = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: marker.next_cursor!, pageSize: 1 });
      expect(service.memoryReport().coldReads.bytes - sliceStart).toBeLessThan(8 << 20);
    }
    expect(marker?.items).toContainEqual(expect.objectContaining({ kind: 'marker', markerId: 'wire:v2:plan_mode.enter:older-plan' }));
    const locatedBytes = service.memoryReport().coldReads.bytes;
    expect(locatedBytes - before).toBeLessThan(14 << 20);
    const older = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: 'marker:wire:v2:plan_mode.enter:older-plan', pageSize: 1 });
    expect(older?.items.find(item => item.kind === 'turn')).toMatchObject({ turnId: 't0', prompt: 'original-0' });
    expect(service.memoryReport().coldReads.bytes - locatedBytes).toBeLessThan(2 << 20);
    expect(service.memoryReport().coldWindowBytes).toBeLessThanOrEqual(32 << 20);
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});

async function writeManagedSubagentWire(path: string, turns: number, steps: number, tail = ''): Promise<string[]> {
  await mkdir(dirname(path), { recursive: true });
  await writeFixtureFile(path, `${JSON.stringify({ type: 'metadata', protocol_version: '1.6' })}\n`);
  const prompts: string[] = [];
  for (let turnId = 0; turnId < turns; turnId++) {
    const text = `subagent opening ${turnId}`;
    prompts.push(text);
    const origin = { kind: 'system_trigger', name: 'subagent' };
    const promptId = `subagent-prompt-${turnId}`;
    await appendFixtureFile(path, [
      { type: 'prompt.enqueued', promptId, userMessageId: promptId, message: { role: 'user', content: [{ type: 'text', text }], origin, id: promptId }, time: 1000 + turnId },
      { type: 'turn.prompt', turnId, promptId, input: [{ type: 'text', text }], origin, managed: true, time: 1001 + turnId },
      { type: 'context.append_message', message: { role: 'user', content: [{ type: 'text', text }], toolCalls: [], origin, id: promptId },
        delivery: { deliveryId: `delivery-${turnId}`, messageId: promptId, turnId, stepId: `step-${turnId}`, step: 1, deliveredAt: '2026-01-01T00:00:00.000Z', origin: 'queue' }, time: 1002 + turnId },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId, uuid: `step-${turnId}`, step: 1 } },
    ].map(record => JSON.stringify(record)).join('\n') + '\n');
    for (let step = 0; step < steps; step++) await appendFixtureFile(path, [
      { type: 'context.append_loop_event', event: { type: 'tool.call', turnId, stepUuid: `step-${turnId}`, uuid: `f${turnId}-${step}`, toolCallId: `c${turnId}-${step}`, name: 'Read', args: {} } },
      { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: `c${turnId}-${step}`, result: { output: 'x'.repeat(256 << 10), isError: false } } },
    ].map(record => JSON.stringify(record)).join('\n') + '\n');
    await appendFixtureFile(path, `${JSON.stringify({ type: 'turn.ended', turnId, reason: 'completed', time: 2000 + turnId })}\n`);
  }
  if (tail.length > 0) await appendFixtureFile(path, tail);
  return prompts;
}

async function walkOlderPrompts(service: TranscriptService, agentId: string, maxPages = 200): Promise<{ prompts: Map<string, string | undefined>; stale: boolean; pages: number }> {
  const prompts = new Map<string, string | undefined>();
  let cursor: string | undefined;
  let pages = 0;
  for (; pages < maxPages; pages++) {
    const page = await readSessionViewTranscriptPage(service, 's1', { agentId, beforeItem: cursor });
    if (page?.read?.stale !== undefined) return { prompts, stale: true, pages };
    for (const item of page?.items ?? []) if (item.kind === 'turn') prompts.set(item.turnId, item.prompt ?? prompts.get(item.turnId));
    if (page?.has_more !== true || page.next_cursor === undefined) break;
    cursor = page.next_cursor;
  }
  return { prompts, stale: false, pages };
}

it.each([
  { name: 'complete wire', tail: '' },
  { name: 'torn tail after a power loss', tail: '{"type":"context.append_loop_event","event":{"type":"tool.call","turnId":' },
])('pages every managed subagent opening of a large cold wire back to the first turn ($name)', async ({ tail }) => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-managed-openings-'));
  const path = join(home, 'sessions/ws/s1/agents/agent-7/wire.jsonl');
  const prompts = await writeManagedSubagentWire(path, 5, 10, tail);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const walked = await walkOlderPrompts(service, 'agent-7');
    expect(walked.stale).toBe(false);
    expect([...walked.prompts.keys()].toSorted(compareTurnIds)).toEqual(['t0', 't1', 't2', 't3', 't4']);
    expect(Object.fromEntries(walked.prompts)).toEqual(Object.fromEntries(prompts.map((text, turnId) => [`t${turnId}`, text])));
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
}, 60_000);

it('pages every marker and managed opening outside the anchored window', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-marker-dense-'));
  const path = join(home, 'sessions/ws/s1/agents/agent-7/wire.jsonl');
  await mkdir(dirname(path), { recursive: true });
  await writeFixtureFile(path, `${JSON.stringify({ type: 'metadata', protocol_version: '1.6' })}\n`);
  const prompts: string[] = [];
  for (let turnId = 0; turnId < 3; turnId++) {
    const text = `external opening ${turnId}`;
    prompts.push(text);
    const origin = { kind: 'system_trigger', name: 'subagent' };
    const promptId = `external-${turnId}`;
    await appendFixtureFile(path, [
      { type: 'turn.prompt', turnId, promptId, input: [{ type: 'text', text }], origin, managed: true, time: 1000 + turnId },
      { type: 'context.append_message', message: { role: 'user', content: [{ type: 'text', text }], toolCalls: [], origin, id: promptId },
        delivery: { deliveryId: `d${turnId}`, messageId: promptId, turnId, stepId: `s${turnId}`, step: 1, deliveredAt: '2026-01-01T00:00:00.000Z', origin: 'queue' } },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId, uuid: `s${turnId}`, step: 1 } },
    ].map(record => JSON.stringify(record)).join('\n') + '\n');
    for (let marker = 0; marker < 160; marker++) await appendFixtureFile(path, `${JSON.stringify({ type: 'executor.runtime.update',
      id: `u${turnId}-${marker}`, turnId, executorId: 'external', kind: 'session', value: { title: 'x'.repeat(64 << 10) }, time: 1500 + marker })}\n`);
    await appendFixtureFile(path, `${JSON.stringify({ type: 'turn.ended', turnId, reason: 'completed', time: 3000 + turnId })}\n`);
  }
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const markers: string[] = [];
    const seenPrompts = new Map<string, string>();
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 400; pageIndex++) {
      const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'agent-7', beforeItem: cursor });
      expect(page?.read?.stale).toBeUndefined();
      markers.unshift(...(page?.items ?? []).flatMap(item => item.kind === 'marker' ? [item.markerId] : []));
      for (const item of page?.items ?? []) if (item.kind === 'turn' && item.prompt !== undefined) seenPrompts.set(item.turnId, item.prompt);
      if (page?.has_more !== true) break;
      expect(page.next_cursor).toBeDefined();
      cursor = page.next_cursor;
    }
    expect(Object.fromEntries(seenPrompts)).toEqual(Object.fromEntries(prompts.map((text, turnId) => [`t${turnId}`, text])));
    expect(markers).toEqual(Array.from({ length: 3 }, (_, turnId) => Array.from({ length: 160 }, (_, marker) => `wire:v2:executor.runtime.update:u${turnId}-${marker}`)).flat());
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
}, 120_000);

it('opens an anchor window at the delivered prompt of a managed turn', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-managed-anchor-'));
  const path = join(home, 'sessions/ws/s1/agents/agent-7/wire.jsonl');
  await writeManagedSubagentWire(path, 3, 16);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    let snapshot = await service.readAnchoredColdSnapshot('s1', 'agent-7', 't1');
    for (let attempt = 0; snapshot !== undefined && service.anchorReadState(snapshot) === 'pending' && attempt < 8; attempt++) {
      snapshot = await service.readAnchoredColdSnapshot('s1', 'agent-7', 't1');
    }
    expect(snapshot?.items.find(item => item.kind === 'turn' && item.turnId === 't1')).toMatchObject({
      promptId: 'subagent-prompt-1', prompt: 'subagent opening 1' });
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
}, 60_000);

it('prepares a long wire in bounded slices and reuses discovered turn starts', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-turn-start-index-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  await mkdir(dirname(path), { recursive: true });
  const padding = `${JSON.stringify({ type: 'fixture.padding', padding: 'x'.repeat(1 << 20) })}\n`.repeat(8);
  for (let turnId = 0; turnId < 6; turnId++) {
    await appendFixtureFile(path, `${JSON.stringify({ type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text: `opening ${turnId}` }], origin: { kind: 'user' } })}\n`);
    await appendFixtureFile(path, padding);
    await appendFixtureFile(path, `${JSON.stringify({ type: 'turn.ended', turnId, reason: 'completed' })}\n`);
  }
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    let snapshot = await service.readAnchoredColdSnapshot('s1', 'main', 't1');
    expect(service.anchorReadState(snapshot!)).toBe('pending');
    expect(service.memoryReport().coldReads.bytes).toBeLessThanOrEqual(8 << 20);
    for (let attempt = 0; snapshot !== undefined && service.anchorReadState(snapshot) === 'pending' && attempt < 8; attempt += 1) {
      snapshot = await service.readAnchoredColdSnapshot('s1', 'main', 't1');
    }
    expect(snapshot?.items.find(item => item.kind === 'turn' && item.turnId === 't1')).toMatchObject({ prompt: 'opening 1' });
    const indexed = await service.readAnchoredColdSnapshot('s1', 'main', 't0');
    expect(service.anchorReadState(indexed!)).not.toBe('pending');
    expect(indexed?.items.find(item => item.kind === 'turn' && item.turnId === 't0')).toMatchObject({ prompt: 'opening 0' });
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
}, 60_000);

it('continues a live-source cursor through the derived history path', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-live-cursor-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  await mkdir(dirname(path), { recursive: true });
  await writeFixtureFile(path, Array.from({ length: 30 }, (_, turnId) => JSON.stringify({ type: 'turn.prompt', turnId, promptId: `p${turnId}`,
    input: [{ type: 'text', text: `opening ${turnId}` }], origin: { kind: 'user' } })).join('\n') + '\n');
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const resident = new AgentTranscript('main');
    resident.apply([{ op: 'reset', agentId: 'main', snapshot: { ...(await service.readColdPageSnapshot('s1', 'main', value => value))!, hasMoreOlder: true } }]);
    vi.spyOn(service, 'forSessionLive').mockReturnValue({ agents: () => [] } as unknown as TranscriptStore);
    vi.spyOn(service, 'ensureAgentHistory').mockResolvedValue(resident);
    vi.spyOn(service, 'verifyTranscriptLiveCoverage').mockResolvedValue(false);
    vi.spyOn(service, 'getTranscriptCursor').mockReturnValue({ epoch: 'resident-test', seq: 7 });
    const liveCursor = Buffer.from(JSON.stringify({ v: 2, agentId: 'main', source: 'live', anchor: 'turn:t25', epoch: 'resident-test' }), 'utf8').toString('base64url');
    const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: liveCursor });
    expect(page?.read?.stale).toBeUndefined();
    expect(page?.items.filter(item => item.kind === 'turn').map(item => item.turnId)).toContain('t24');
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});

it('continues the first unverified cold page from its tail turn without a second full wire read', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-unverified-tail-'));
  const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
  await mkdir(wireDir, { recursive: true });
  const wirePath = join(wireDir, 'wire.jsonl');
  const filler = 'pad '.repeat(16_384);
  const tail = `tail 汉😀 ${'body '.repeat(80_000)}`;
  const prompt = (turnId: number, text: string) => ({
    type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text }], origin: { kind: 'user' }, time: turnId + 1000,
  });
  const records: Record<string, unknown>[] = [];
  for (let index = 0; index < 160; index += 1) records.push(prompt(index, `${index}:${filler}`));
  records.push(prompt(160, tail));
  await writeFile(wirePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  const database = HistoryNavigationDb.lazy(join(home, 'navigation.sqlite'));
  const navigation = new HistoryLocatorStore(database, service);
  service.setHistoryLocatorReader(() => navigation);
  try {
    const size = (await fsPromises.stat(wirePath)).size;
    expect(size).toBeGreaterThan(8 << 20);
    const signal = new AbortController().signal;
    const screen = service as unknown as {
      readScreenSnapshot(sessionId: string, agentId: string): Promise<AgentTranscriptSnapshot | undefined>;
    };
    const openStarted = Date.now();
    const opened = await screen.readScreenSnapshot('s1', 'main');
    const openMs = Date.now() - openStarted;
    const openedTail = opened?.items.find((item) => item.kind === 'turn' && item.prompt?.startsWith('tail ') === true);
    if (openedTail?.kind !== 'turn') throw new Error('Expected the tail turn before the first page');
    expect(service.memoryReport().coldReads.bytes).toBeLessThan(size);
    expect(service.memoryReport().coldReads.completed).toBe(1);
    const pageStarted = Date.now();
    const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', signal });
    const firstPageMs = Date.now() - pageStarted;
    const shown = page?.items.find((item) => item.kind === 'turn' && item.prompt?.startsWith('tail ') === true);
    if (shown?.kind !== 'turn') throw new Error('Expected the bounded tail turn');
    expect(shown.contentRefs?.length).toBeGreaterThan(0);
    expect(service.memoryReport().coldReads.bytes).toBeLessThan(size);
    expect(service.memoryReport().coldReads.bytes).toBeGreaterThan(0);
    expect(page?.read).toMatchObject({ readiness: 'partial', reason: 'source_unverified' });
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(readSessionViewTranscriptContent(service, 's1', {
      agentId: 'main', ref: shown.contentRefs![0]!, signal: cancelled.signal,
    })).rejects.toThrow();
    expect(service.memoryReport().coldReads.completed).toBe(1);
    let last: TranscriptTurn = shown;
    let reads = 0;
    while (last.contentRefs?.length) {
      const segment = await readSessionViewTranscriptContent(service, 's1', { agentId: 'main', ref: last.contentRefs[0]!, signal });
      expect(segment).toBeDefined();
      last = applyContentSegment(last, segment!);
      expect(++reads).toBeLessThan(100);
    }
    expect(last.prompt).toBe(tail);
    expect(service.memoryReport().coldReads.bytes).toBeLessThan(size);
    const readsBeforeAppend = service.memoryReport().coldReads.completed;
    await appendFile(wirePath, `${JSON.stringify(prompt(161, 'appended-after-tail'))}\n`);
    const changed = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', signal });
    expect(changed?.items.some((item) => item.kind === 'turn' && item.prompt === 'appended-after-tail')).toBe(true);
    expect(service.memoryReport().coldReads.completed).toBeGreaterThan(readsBeforeAppend);
    expect(navigation.canonicalReadReport().replayBytes).toBe(0);
    console.log('current-first-screen', JSON.stringify({
      wireBytes: size, records: records.length, openMs, firstPageMs,
      openReads: { bytes: service.memoryReport().coldReads.bytes, records: service.memoryReport().coldReads.records, completed: service.memoryReport().coldReads.completed },
      tailTurnId: openedTail.turnId, read: page?.read, hasMore: page?.has_more,
    }));
  } finally { service.dispose(); await database.close(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});


it.each(['beforeItem', 'afterItem'] as const)('honors the requested page size for %s marker continuations', async (direction) => {
  const transcript = new AgentTranscript('main');
  transcript.apply(Array.from({ length: 80 }, (_, index) => ({ op: 'marker.upsert' as const,
    item: { kind: 'marker' as const, markerId: `m${index}`, marker: 'compaction' as const } })));
  const service = {
    forSessionLive: () => ({ agents: () => [] }), ensureAgentHistory: async () => transcript,
    verifyTranscriptLiveCoverage: async () => false, isTranscriptLiveCoverageVerified: () => false,
    getTranscriptCursor: () => ({ epoch: 'item-page-size', seq: 0 }),
  } as unknown as TranscriptService;
  const response = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', [direction]: 'marker:m40', pageSize: 20 });
  expect(response?.items.map((item) => item.kind === 'marker' ? item.markerId : '')).toEqual(
    Array.from({ length: 20 }, (_, index) => `m${index + (direction === 'beforeItem' ? 20 : 41)}`));
  expect(response?.has_more).toBe(true);
  expect(JSON.parse(Buffer.from(response!.next_cursor!, 'base64url').toString('utf8'))).toEqual({
    v: 2,
    agentId: 'main',
    source: 'live',
    anchor: direction === 'beforeItem' ? 'marker:m20' : 'marker:m60',
    epoch: 'item-page-size',
  });
});

it.each([0, 12])('continues a budget-clipped resident baseline from its tail boundary without skipping early-marker history (%i trailing headers)', async (trailingHeaders) => {
  const full = new AgentTranscript('main');
  const ops: TranscriptOperation[] = [];
  for (let ordinal = 0; ordinal < 820; ordinal += 1) {
    ops.push({ op: 'turn.upsert', turn: { kind: 'turn', turnId: `t${ordinal}`, ordinal, state: 'completed', origin: { kind: 'user' }, prompt: `exact ${ordinal}` } });
    ops.push({ op: 'marker.upsert', item: { kind: 'marker', markerId: `m${ordinal}`, marker: 'compaction', at: new Date(ordinal * 1000).toISOString() } });
  }
  for (let index = 0; index < trailingHeaders; index += 1) {
    ops.push({ op: 'marker.upsert', item: { kind: 'marker', markerId: `trailing-${index}-${'x'.repeat(100_000)}`, marker: 'compaction' } });
  }
  full.apply(ops);
  const canonical = full.snapshot();
  full.releaseDurableHistory(canonical, { tailTurns: 20, maxBytes: 1 });
  expect(full.getItems().filter((item) => item.kind === 'turn').map((item) => item.turnId)).toEqual(['t819']);
  const service = {
    readColdPageSnapshot: async () => full.snapshot(),
    reconcileQuestionSnapshot: (_session: string, snapshot: AgentTranscriptSnapshot) => snapshot,
    forSessionLive: () => ({ agents: () => [] }),
    ensureAgentHistory: async () => full,
    verifyTranscriptLiveCoverage: async () => false,
    isTranscriptLiveCoverageVerified: () => false,
    readFullAgentSnapshot: async () => canonical,
    getTranscriptCursor: () => ({ epoch: 'resident-test', seq: 7 }),
  } as unknown as TranscriptService;
  const baseline = await readColdSessionViewBaseline(service, 's1', 'main', 'delta', new AbortController().signal);
  const items = [...baseline!.snapshot.items];
  expect(items).toEqual(canonical.items.slice(canonical.items.length - items.length));
  expect(items.length).toBeLessThan(canonical.items.length);
  const expectedAnchor = items[0]!.kind === 'turn' ? 'turn:t819' : `marker:${items[0]!.kind === 'marker' ? items[0]!.markerId : ''}`;
  const cursorValue = baseline!.snapshot.olderCursor!;
  expect(cursorValue.length).toBeLessThanOrEqual(512);
  if (expectedAnchor.length <= 512) expect(cursorValue).toBe(expectedAnchor);
  else expect(cursorValue.startsWith('~')).toBe(true);
  if (trailingHeaders === 0) expect(baseline!.snapshot.olderCursor).toBe('turn:t819');
  else expect(items.some((item) => item.kind === 'turn')).toBe(false);
  let cursor = baseline!.snapshot.olderCursor;
  const requests: string[] = [];
  while (cursor !== undefined) {
    requests.push(cursor);
    const response = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: cursor, pageSize: 100 });
    expect(response!.items.length).toBeGreaterThan(0);
    expect(response!.cursor).toEqual({ epoch: 'resident-test', seq: 7 });
    items.unshift(...response!.items);
    cursor = response!.next_cursor;
    expect(requests.length).toBeLessThan(100);
  }
  const key = (item: AgentTranscriptSnapshot['items'][number]) => item.kind === 'turn' ? `turn:${item.turnId}` : item.kind === 'marker' ? `marker:${item.markerId}` : `taskref:${item.refId}`;
  expect(items.map(key)).toEqual(canonical.items.map(key));
  expect(new Set(items.map(key)).size).toBe(items.length);
  expect(items.filter((item) => item.kind === 'turn').map((item) => item.turnId)).toEqual(Array.from({ length: 820 }, (_, ordinal) => `t${ordinal}`));
  const staleCursor = Buffer.from(JSON.stringify({ v: 2, agentId: 'main', source: 'derived', anchor: 'marker:missing', epoch: 'resident-test' }), 'utf8').toString('base64url');
  const stale = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: staleCursor, pageSize: 100 });
  expect(stale).toMatchObject({ items: [], read: { source: 'derived', readiness: 'partial', reason: 'stale_cursor' } });
});


it.each([{ turnId: 0, prepared: false, warmed: false }, { turnId: 7, prepared: true, warmed: false },
  { turnId: 7, prepared: false, warmed: false }, { turnId: 0, prepared: false, warmed: true },
  { turnId: 7, prepared: true, warmed: true }])(
  'recovers only the opening header of a long orphan tail (%j)', async ({ turnId, prepared, warmed }) => {
    const home = await mkdtemp(join(tmpdir(), 'transcript-orphan-header-'));
    const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
    await mkdir(wireDir, { recursive: true });
    const wirePath = join(wireDir, 'wire.jsonl');
    const records: Record<string, unknown>[] = [];
    for (let id = 0; id <= turnId; id += 1) {
      if (id === 7) for (let index = 0; index < 32; index += 1) records.push({ type: 'fixture.padding', padding: 'before'.repeat(13_108) });
      records.push({ type: 'turn.prompt', turnId: id,
        promptId: `request-${id}`, input: [{ type: 'text', text: `opening-${id}` }], origin: { kind: 'user' }, time: 1000 + id });
    }
    for (let index = 0; index < 145; index += 1) records.push({ type: 'fixture.padding', padding: 'x'.repeat(64 << 10) });
    if (warmed) records.push({ type: 'fixture.padding', padding: 'x'.repeat(9 << 20) });
    records.push({ type: 'context.append_loop_event', event: { type: 'step.begin', turnId, uuid: 'tail-step', step: 1 }, time: 2000 },
      { type: 'turn.ended', turnId, reason: 'completed', time: 3000 });
    await writeFile(wirePath, `${records.map(record => JSON.stringify(record)).join('\n')}\n`);
    const service = new TranscriptService({ homeDir: home, core: coldCore() });
    const database = HistoryNavigationDb.lazy(join(home, 'navigation.sqlite'));
    const navigation = new HistoryLocatorStore(database, service);
    service.setHistoryLocatorReader(() => navigation);
    try {
      if (prepared) { while (!(await navigation.scan('s1', 'main'))?.complete) {} }
      if (warmed) {
        const baseline = await readColdSessionViewBaseline(service, 's1', 'main', 'delta', new AbortController().signal);
        expect(baseline?.snapshot.items.find(item => item.kind === 'turn')).toMatchObject({ prompt: undefined, origin: { kind: 'other' } });
        expect(service.memoryReport().coldReads.completed).toBe(1);
      }
      const projectionBefore = navigation.canonicalReadReport().projectionBytes;
      const readsBefore = service.memoryReport().coldReads;
      const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main' });
      const turn = page?.items.filter(item => item.kind === 'turn').find(item => item.turnId === `t${turnId}`);
      expect(turn?.steps.length).toBeGreaterThan(0);
      if (turnId === 0 || prepared) expect(turn).toMatchObject({ prompt: `opening-${turnId}`, promptId: `request-${turnId}`, origin: { kind: 'user' }, state: 'completed' });
      else expect(turn).toMatchObject({ prompt: undefined, origin: { kind: 'other' } });
      expect(page?.read).toMatchObject({ readiness: 'partial', reason: 'source_unverified' });
      expect(page?.has_more).toBe(true);
      expect(page?.next_cursor).toBeDefined();
      expect(service.memoryReport().coldReads.bytes - readsBefore.bytes).toBeLessThan(3 << 20);
      expect(service.memoryReport().coldReads.completed - readsBefore.completed).toBe((turnId === 0 ? 2 : 1) - (warmed ? 1 : 0));
      expect(navigation.canonicalReadReport().projectionBytes).toBe(projectionBefore);
      expect(navigation.canonicalReadReport().replayBytes).toBeLessThan(1024);
      if (turnId === 7 && !prepared) {
        let cursor = page!.next_cursor!;
        let continued: Awaited<ReturnType<typeof readSessionViewTranscriptPage>>;
        for (let attempt = 0; attempt < 16; attempt += 1) {
          continued = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: cursor });
          expect(continued?.next_cursor).toBeDefined();
          if ((continued?.items.length ?? 0) > 0) break;
          expect(continued).toMatchObject({ has_more: true, read: { readiness: 'preparing' } });
          cursor = continued!.next_cursor!;
        }
        expect(continued?.items.find(item => item.kind === 'turn' && item.turnId === 't7')).toMatchObject({ prompt: 'opening-7', origin: { kind: 'user' } });
        expect(JSON.parse(Buffer.from(continued!.next_cursor!, 'base64url').toString('utf8'))).toMatchObject({ anchor: 'turn:t7', refreshedTurn: 't7' });
        const preceding = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: continued!.next_cursor! });
        expect(preceding?.items.some(item => item.kind === 'turn' && item.turnId === 't7')).toBe(false);
        expect(preceding?.items.some(item => item.kind === 'turn' && item.turnId === 't6')).toBe(true);
      }
      const cancelled = new AbortController(); cancelled.abort();
      await expect(navigation.readCanonicalTurnHeader('s1', 'main', `t${turnId}`, cancelled.signal)).rejects.toThrow();
      if (prepared) {
        const header = await navigation.readCanonicalTurnHeader('s1', 'main', `t${turnId}`);
        expect(header.status).toBe('found');
        await writeFile(wirePath, (await fsPromises.readFile(wirePath, 'utf8')).replace(`opening-${turnId}`, `changed-${turnId}`));
        await expect(navigation.readCanonicalTurnHeader('s1', 'main', `t${turnId}`)).rejects.toThrow('history_source_changed');
      }
    } finally { service.dispose(); await database.close(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
  });

it.each(['cold', 'derived'] as const)('keeps an earlier prompt on the same turn when the cold tail already shows that turn (%s)', async (source) => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-same-turn-prefix-'));
  const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
  await mkdir(wireDir, { recursive: true });
  const prompt = {
    type: 'turn.prompt', turnId: 0, promptId: 'same-turn-prefix',
    input: [{ type: 'text', text: 'visible-prefix' }], origin: { kind: 'user' }, time: 1_000,
    padding: 'p'.repeat(2 << 20),
  };
  const padding = Array.from({ length: 145 }, () => ({ type: 'fixture.padding', padding: 'x'.repeat(64 << 10) }));
  const tail = [
    { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 0, uuid: 'same-turn-step', step: 1 }, time: 2_000 },
    { type: 'turn.ended', turnId: 0, reason: 'completed', time: 3_000 },
  ];
  await writeFile(join(wireDir, 'wire.jsonl'), `${[prompt, ...padding, ...tail].map(record => JSON.stringify(record)).join('\n')}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main' });
    const tailTurn = page?.items.find(item => item.kind === 'turn' && item.turnId === 't0');
    expect(tailTurn).toMatchObject({ prompt: undefined, origin: { kind: 'other' } });
    expect(page?.has_more).toBe(true);
    let cursor = page?.next_cursor;
    if (source === 'derived') {
      const resident = new AgentTranscript('main');
      resident.apply([{ op: 'reset', agentId: 'main', snapshot: (await service.readColdPageSnapshot('s1', 'main', value => value))! }]);
      vi.spyOn(service, 'forSessionLive').mockReturnValue({ agents: () => [] } as unknown as TranscriptStore);
      vi.spyOn(service, 'ensureAgentHistory').mockResolvedValue(resident);
      vi.spyOn(service, 'verifyTranscriptLiveCoverage').mockResolvedValue(false);
      vi.spyOn(service, 'getTranscriptCursor').mockReturnValue({ epoch: 'resident-test', seq: 7 });
      cursor = (await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeTurn: 't1' }))?.next_cursor;
    }
    let recovered: typeof tailTurn;
    for (let attempt = 0; attempt < 16 && cursor !== undefined && recovered === undefined; attempt += 1) {
      const continued = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: cursor });
      recovered = continued?.items.find(item => item.kind === 'turn' && item.turnId === 't0' && item.prompt === 'visible-prefix');
      cursor = continued?.next_cursor;
    }
    expect(recovered).toMatchObject({ prompt: 'visible-prefix', promptId: 'same-turn-prefix', origin: { kind: 'user' } });
    if (source === 'derived') {
      expect(recovered).toMatchObject({ state: 'completed' });
      expect(recovered?.kind === 'turn' ? recovered.steps.length : 0).toBeGreaterThan(0);
    }
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});

it('keeps a truly headerless long tail unknown with a usable continuation', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-headerless-'));
  const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
  await mkdir(wireDir, { recursive: true });
  await writeFile(join(wireDir, 'wire.jsonl'), `${Array.from({ length: 145 }, () => JSON.stringify({ type: 'fixture.padding', padding: 'x'.repeat(64 << 10) })).join('\n')}\n${JSON.stringify({ type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 0, uuid: 'orphan-step', step: 1 } })}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main' });
    const orphan = page?.items.find(item => item.kind === 'turn');
    expect(orphan).toMatchObject({ origin: { kind: 'other' } });
    expect(orphan?.prompt).toBeUndefined();
    expect(page?.read).toMatchObject({ readiness: 'partial', reason: 'source_unverified' });
    expect(page?.has_more).toBe(true);
    expect(page?.next_cursor).toBeDefined();
    expect(service.memoryReport().coldReads.completed).toBe(2);
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});


it('preserves missing-prefix and missing-suffix structure through cold and anchored snapshot caches', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-partial-structure-'));
  const wirePath = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  const records: object[] = Array.from({ length: 24 }, () => ({ type: 'fixture.padding', padding: 'x'.repeat(256 << 10) }));
  for (let turnId = 0; turnId < 3; turnId++) {
    records.push({ type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text: `saved prompt ${turnId}` }], origin: { kind: 'user' }, time: 1000 + turnId });
    for (let step = 0; step < 8; step++) {
      if (step === 6) records.push({ type: 'fixture.padding', padding: 'x'.repeat(2 << 20) });
      records.push(
        { type: 'context.append_loop_event', event: { type: 'step.begin', turnId, step, uuid: `s${turnId}-${step}` } },
        { type: 'context.append_loop_event', event: { type: 'assistant.delta', turnId, stepUuid: `s${turnId}-${step}`, uuid: `f${turnId}-${step}`, delta: 'body '.repeat(32 << 10) } },
      );
    }
    records.push({ type: 'turn.ended', turnId, reason: 'completed' });
  }
  await writeFixtureFile(wirePath, `${records.map(record => JSON.stringify(record)).join('\n')}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const tail = await service.readColdPageSnapshot('s1', 'main', value => value, undefined, false, undefined, false, true, true);
    expect(tail?.items.find(item => item.kind === 'turn' && item.turnId === 't2')).toHaveProperty('stepsPartial', true);
    expect(await service.readColdPageSnapshot('s1', 'main', value => value, undefined, false, undefined, false, true, true)).toEqual(tail);
    let anchored: AgentTranscriptSnapshot | undefined;
    for (let attempt = 0; attempt < 4; attempt++) {
      anchored = await service.readAnchoredColdSnapshot('s1', 'main', 't2');
      if (anchored?.items.some(item => item.kind === 'turn' && item.turnId === 't2')) break;
    }
    expect(anchored?.items.find(item => item.kind === 'turn' && item.turnId === 't2')).toMatchObject({ prompt: 'saved prompt 2', stepsPartial: true });
    expect(await service.readAnchoredColdSnapshot('s1', 'main', 't2')).toEqual(anchored);
    expect(await service.readColdWindowTurn('s1', 'main', 't2')).toHaveProperty('stepsPartial', true);
    const direct = await service.readProjectedColdTurn('s1', 'main', 't2');
    expect(direct).toMatchObject({ turnId: 't2', prompt: 'saved prompt 2' });
    expect(direct?.stepsPartial).toBeUndefined();
    expect(direct?.steps).toHaveLength(8);
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});

it('opens an indivisible prompt larger than the cold alignment window', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-cold-window-'));
  const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  await writeFixtureFile(wirePath, `${JSON.stringify({ type: 'turn.prompt', turnId: 0, promptId: 'giant-prompt', input: [{ type: 'text', text: 'header '.repeat(1_600_000) }], origin: { kind: 'user' } })}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main' });
    expect(page?.items.find(item => item.kind === 'turn')).toMatchObject({ turnId: 't0', promptId: 'giant-prompt', contentRefs: expect.any(Array) });
    expect(jsonBytes(page)).toBeLessThanOrEqual(64 << 10);
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});

it('reopens the true tail after a sliding cold window reaches the beginning', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-cold-window-'));
  const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  await writeFixtureFile(wirePath, `${Array.from({ length: 48 }, (_, turnId) => JSON.stringify({ type: 'turn.prompt', turnId, promptId: `sliding-${turnId}`, input: [{ type: 'text', text: `${turnId}:${'x'.repeat(256 << 10)}` }], origin: { kind: 'user' } })).join('\n')}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    await service.readColdPageSnapshot('s1', 'main', source => source);
    for (let count = 0; await service.coldHistoryTruncated('s1', 'main'); count++) {
      expect(count).toBeLessThan(64);
      const older = await service.readColdPageSnapshot('s1', 'main', source => source, undefined, true, 8 << 20);
      expect(older?.hasMoreOlder).toBe(await service.coldHistoryTruncated('s1', 'main'));
    }
    const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', pageSize: 1 });
    expect(page?.items.find(item => item.kind === 'turn')).toMatchObject({ turnId: 't47' });
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});

it('reads old prompt detail and its collection outside the cold tail window', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-cold-window-'));
  const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  const prompt = { type: 'prompt.enqueued', promptId: 'old-queued', message: { role: 'user', content: [{ type: 'text', text: 'retained queued input' }], origin: { kind: 'user' } } };
  await writeFixtureFile(wirePath, `${[prompt, ...Array.from({ length: 145 }, () => ({ type: 'fixture.padding', padding: 'x'.repeat(64 << 10) })), { type: 'turn.prompt', turnId: 1, promptId: 'tail', input: [{ type: 'text', text: 'tail' }], origin: { kind: 'user' } }].map(record => JSON.stringify(record)).join('\n')}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const full = await service.readColdSnapshot('s1');
    expect(full?.prompts.find(entry => entry.promptId === 'old-queued')).toBeDefined();
    const detail = await readSessionViewTranscriptDetail(service, 's1', { agentId: 'main', kind: 'prompt', id: 'old-queued' });
    expect(detail).toMatchObject({ kind: 'prompt', prompt: { promptId: 'old-queued' } });
    const entity = await readSessionViewCanonicalEntity(service, 's1', { agentId: 'main', ref: { source: { kind: 'prompt', id: 'old-queued' } } });
    expect(entity).toMatchObject({ promptId: 'old-queued' });
    const list = await readSessionViewTranscriptDetails(service, 's1', { agentId: 'main', kind: 'prompt' });
    expect(list?.items.some(entry => 'promptId' in entry && entry.promptId === 'old-queued')).toBe(true);
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});


it('accounts for unprojected wire bytes and bounds anchor windows across cold sessions', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-window-residency-'));
  const prompt = (turnId: number, text: string) => ({ type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text }], origin: { kind: 'user' } });
  const records = [...Array.from({ length: 144 }, () => ({ type: 'fixture.padding', padding: 'x'.repeat(64 << 10) })), prompt(1, 'older '.repeat(50_000)), prompt(2, 'anchor'), ...Array.from({ length: 16 }, () => ({ type: 'fixture.padding', padding: 'y'.repeat(64 << 10) })), prompt(3, 'tail')];
  const wire = `${records.map(record => JSON.stringify(record)).join('\n')}\n`;
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    for (let index = 0; index < 6; index++) {
      const sessionId = `cold-${index}`;
      const wirePath = join(home, 'sessions', 'ws', sessionId, 'agents', 'main', 'wire.jsonl');
      await mkdir(dirname(wirePath), { recursive: true });
      await writeFixtureFile(wirePath, wire);
      await service.readColdPageSnapshot(sessionId, 'main', source => source);
      expect(service.memoryReport().coldWindowBytes).toBeGreaterThan(1 << 20);
      let anchored = await service.readAnchoredColdSnapshot(sessionId, 'main', 't2');
      if (anchored !== undefined && service.anchorReadState(anchored) === 'pending') anchored = await service.readAnchoredColdSnapshot(sessionId, 'main', 't2');
      expect(anchored?.items.find(item => item.kind === 'turn')).toMatchObject({ turnId: 't1' });
    }
    expect(service.memoryReport()).toMatchObject({ coldWindowEntries: 4, anchorWindowEntries: 4 });
    expect(service.memoryReport().coldWindowBytes).toBeLessThanOrEqual(32 << 20);
    expect(service.memoryReport().anchorWindowBytes).toBeLessThanOrEqual(32 << 20);
    service.dropSession('cold-5');
    expect(service.memoryReport()).toMatchObject({ coldWindowEntries: 3, anchorWindowEntries: 3 });
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
});

it('bounds the hardware-sized history queue while keeping parsing concurrency at two', async () => {
  const lane = new HistoryReadLane();
  const read = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const accepted = Array.from({ length: RESOURCE_DEFAULTS.workerQueue + 2 }, () => lane.run(undefined, read).catch(error => error));
  try {
    expect(lane.report()).toEqual({ active: 2, queued: RESOURCE_DEFAULTS.workerQueue, peak: 2, activeLimit: 2, queueLimit: RESOURCE_DEFAULTS.workerQueue });
    await expect(lane.run(undefined, read)).rejects.toMatchObject({ code: 'session.busy' });
  } finally { lane.dispose(); await Promise.all(accepted); }
  expect(lane.report()).toMatchObject({ active: 0, queued: 0 });
});

it('shares the history lane across anchored agent scans and cancels queued and active readers', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-anchor-lane-'));
  const prompt = (turnId: number) => ({ type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text: `turn-${turnId}` }], origin: { kind: 'user' } });
  const wire = `${[prompt(1), prompt(2), { type: 'fixture.padding', padding: 'x'.repeat(9 << 20) }].map(record => JSON.stringify(record)).join('\n')}\n`;
  let hold = true;
  let holdWindow = false;
  let windowWaiting = false;
  let active = 0;
  let peak = 0;
  const reader: NonNullable<TranscriptServiceDeps['wireRecordReader']> = async (path, options) => {
    active += 1;
    peak = Math.max(peak, active);
    try {
      const windowRead = holdWindow;
      if (windowRead) windowWaiting = true;
      if (hold || windowRead) await new Promise<never>((_resolve, reject) => {
        const signal = options.signal!;
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      return await streamWireRecords(path, options);
    } finally { active -= 1; }
  };
  const service = new TranscriptService({ homeDir: home, core: coldCore(), wireRecordReader: reader });
  const controllers = Array.from({ length: 12 }, () => new AbortController());
  let flights: Promise<unknown>[] = [];
  try {
    for (let n = 0; n < 12; n++) {
      const path = join(home, 'sessions/ws/s1/agents', `child-${n}`, 'wire.jsonl');
      await mkdir(dirname(path), { recursive: true });
      await writeFixtureFile(path, wire);
    }
    const results: unknown[] = [];
    flights = controllers.map((controller, n) => service.readAnchoredColdSnapshot('s1', `child-${n}`, 't2', controller.signal)
      .catch(error => { results.push(error); return error; }));
    await vi.waitFor(() => {
      expect(service.memoryReport().readLane).toMatchObject({ active: 2, queued: 10, peak: 2 });
      expect(active).toBe(2);
    });
    expect(results).toEqual([]);
    expect(peak).toBe(2);
    controllers.forEach(controller => controller.abort(new Error('reader cancelled')));
    await Promise.all(flights);
    expect(service.memoryReport().readLane).toMatchObject({ active: 0, queued: 0 });
    expect(active).toBe(0);
    hold = false;
    const pages = await Promise.all([0, 1].map(n => service.readAnchoredColdSnapshot('s1', `child-${n}`, 't2')));
    expect(pages.map(page => page?.items.find(item => item.kind === 'turn')?.turnId)).toEqual(['t1', 't1']);
    holdWindow = true;
    const windowController = new AbortController();
    controllers.push(windowController);
    const cancelledBefore = service.memoryReport().coldReads.cancelled;
    const windowRead = service.readAnchoredColdSnapshot('s1', 'child-0', 't1', windowController.signal);
    flights.push(windowRead.catch(error => error));
    await vi.waitFor(() => { expect(windowWaiting).toBe(true); });
    windowController.abort(new Error('anchor window cancelled'));
    await expect(windowRead).rejects.toThrow('anchor window cancelled');
    expect(service.memoryReport().coldReads.cancelled).toBe(cancelledBefore + 1);
    expect(service.memoryReport().readLane).toMatchObject({ active: 0, queued: 0 });
    expect(active).toBe(0);
    holdWindow = false;
    hold = true;
    flights = [2, 3, 4].map(n => service.readAnchoredColdSnapshot('s1', `child-${n}`, 't2').catch(error => error));
    await vi.waitFor(() => expect(service.memoryReport().readLane).toMatchObject({ active: 2, queued: 1 }));
    service.dispose();
    const closed = await Promise.all(flights);
    expect(closed.every(error => error instanceof Error && error.name === 'AbortError')).toBe(true);
    expect(service.memoryReport().readLane).toMatchObject({ active: 0, queued: 0 });
    expect(active).toBe(0);
  } finally {
    controllers.forEach(controller => controller.abort());
    service.dispose();
    await Promise.all(flights);
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 30_000);

it('rejects stale indexed turn bytes after a wire rewrite and uses bounded anchor seeking', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-anchor-proof-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  const prompt = (turnId: number, text: string) => JSON.stringify({ type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text }], origin: { kind: 'user' } }) + '\n';
  const padding = Array.from({ length: 145 }, () => JSON.stringify({ type: 'fixture.padding', padding: 'x'.repeat(64 << 10) }) + '\n').join('');
  const initial = prompt(1, 'initial') + prompt(2, 'anchor') + padding;
  const reads: number[] = [];
  const service = new TranscriptService({ homeDir: home, core: coldCore(), wireRecordReader: async (path, options) => {
    reads.push(options.startByteOffset ?? 0);
    return streamWireRecords(path, options);
  } });
  const database = HistoryNavigationDb.lazy(join(home, 'navigation.sqlite'));
  const navigation = new HistoryLocatorStore(database, service);
  service.setHistoryLocatorReader(() => navigation);
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFixtureFile(path, initial);
    while (!(await navigation.scan('s1', 'main'))?.complete) {}
    const indexed = Buffer.byteLength(prompt(1, 'initial'));
    expect(await navigation.indexedTurnByte('s1', 'main', 't2')).toBe(indexed);
    await appendFixtureFile(path, prompt(3, 'appended'));
    expect(await navigation.indexedTurnByte('s1', 'main', 't2')).toBe(indexed);
    const rewritten = 'rewritten opening '.repeat(400);
    await writeFixtureFile(path, prompt(1, rewritten) + prompt(2, 'anchor') + padding);
    expect(await navigation.indexedTurnByte('s1', 'main', 't2')).toBeUndefined();
    reads.length = 0;
    const page = await service.readAnchoredColdSnapshot('s1', 'main', 't2');
    expect(reads[0]).toBe(0);
    expect(page?.items.find(item => item.kind === 'turn')).toMatchObject({ turnId: 't1', prompt: rewritten });
    expect(service.anchorReadState(page!)).toBe('window');
  } finally { service.dispose(); await database.close(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
}, 30_000);


it('does not retain an oversized sole cold window and still advances to older records', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-oversized-window-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  const prompt = (turnId: number) => JSON.stringify({ type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text: `turn-${turnId}` }], origin: { kind: 'user' } }) + '\n';
  let raw: WeakRef<object> | undefined;
  const service = new TranscriptService({ homeDir: home, core: coldCore(), wireRecordReader: (file, options) => streamWireRecords(file, {
    ...options, onRecord: (record, span) => {
      if (record.type === 'fixture.large') raw = new WeakRef(record);
      return options.onRecord(record, span);
    },
  }) });
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFixtureFile(path, prompt(1));
    await appendFixtureFile(path, '{"type":"fixture.large","padding":"');
    for (let chunk = 0; chunk < 34; chunk++) await appendFixtureFile(path, 'x'.repeat(1 << 20));
    await appendFixtureFile(path, '"}\n' + prompt(2));
    const initial = await service.readColdPageSnapshot('s1', 'main', source => source);
    expect(initial?.items.find(item => item.kind === 'turn')).toMatchObject({ turnId: 't2' });
    expect(service.memoryReport().coldWindowBytes).toBeLessThanOrEqual(32 << 20);
    if (globalThis.gc !== undefined) {
      for (let pass = 0; pass < 4; pass++) { await new Promise<void>(resolve => setImmediate(resolve)); globalThis.gc(); }
      expect(raw?.deref()).toBeUndefined();
    }
    const older = await service.readColdPageSnapshot('s1', 'main', source => source, undefined, true);
    expect(older?.items.find(item => item.kind === 'turn')).toMatchObject({ turnId: 't1', prompt: 'turn-1' });
    let originalLength = 0;
    await streamWireRecords(path, { onRecord: record => { if (record.type === 'fixture.large') originalLength = (record['padding'] as string).length; } });
    expect(originalLength).toBe(34 << 20);
    service.dropSession('s1');
    if (globalThis.gc !== undefined) { await new Promise<void>(resolve => setImmediate(resolve)); globalThis.gc(); }
    expect(service.memoryReport()).toMatchObject({ coldWindowBytes: 0, coldWindowEntries: 0 });
    console.log('oversized-window-release', { heapAfterDrop: process.memoryUsage().heapUsed, maxRss: process.resourceUsage().maxRSS * 1024, gc: globalThis.gc !== undefined });
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
}, 30_000);


it.each([{ count: 1200, chars: 8192 }, { count: 384, chars: 65536 }])('pages a synthetic long wire of $count turns with $chars characters to its first record exactly once across bounded cold windows', async ({ count, chars }) => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-page-complete-'));
  const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  const records = Array.from({ length: count }, (_, turnId) => JSON.stringify({ type: 'turn.prompt', turnId,
    promptId: `history-${turnId}`, input: [{ type: 'text', text: `Record ${turnId} ${'x'.repeat(chars)}` }], origin: { kind: 'user' }, time: 1000 + turnId }));
  await writeFixtureFile(wirePath, `${records.join('\n')}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  const pages: string[][] = [];
  try {
    let cursor: string | undefined;
    for (let request = 0; request < count; request++) {
      const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: cursor, pageSize: 20 });
      expect(page).toBeDefined();
      pages.push(page!.items.flatMap(item => item.kind === 'turn' ? [item.turnId] : []));
      if (!page!.has_more) break;
      expect(page!.next_cursor).toBeDefined();
      cursor = page!.next_cursor;
    }
    const actual = pages.toReversed().flat();
    expect(actual).toEqual(Array.from({ length: count }, (_, ordinal) => `t${ordinal}`));
    expect(new Set(actual).size).toBe(count);
    expect(service.memoryReport().coldWindowBytes).toBeLessThanOrEqual(8 << 20);
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
}, 60_000);


it('[TL-001] bounds the first cold anchor scan, then reaches its target through bounded reads', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-tl-001-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  const line = (record: object) => `${JSON.stringify(record)}\n`;
  const prompt = (turnId: number, text: string) => ({
    type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text }], origin: { kind: 'user' }, time: 1000 + turnId,
  });
  const padding = line({ type: 'fixture.padding', padding: 'x'.repeat(256 << 10) });
  await mkdir(dirname(path), { recursive: true });
  await writeFixtureFile(path, line(prompt(0, 'zero')) + padding.repeat(128) + line(prompt(1, 'one')));
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const before = service.memoryReport().coldReads.bytes;
    let snapshot = await service.readAnchoredColdSnapshot('s1', 'main', 't1');
    const firstBytes = service.memoryReport().coldReads.bytes - before;
    expect(snapshot).toBeDefined();
    expect(service.anchorReadState(snapshot!)).toBe('pending');
    expect(firstBytes).toBeLessThan(10 << 20);
    for (let attempt = 0; snapshot !== undefined && service.anchorReadState(snapshot) === 'pending' && attempt < 8; attempt += 1) {
      snapshot = await service.readAnchoredColdSnapshot('s1', 'main', 't1');
    }
    expect(snapshot).toBeDefined();
    expect(['window', 'continues']).toContain(service.anchorReadState(snapshot!));
    expect(snapshot?.items.some(item => item.kind === 'turn' && item.turnId === 't1')).toBe(true);
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);

it('[TL-002] finds a turn created by a same-identity same-size rewrite from absent to present', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-tl-002-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  const line = (record: object) => `${JSON.stringify(record)}\n`;
  const prompt = (turnId: number, text: string) => ({
    type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text }], origin: { kind: 'user' }, time: 1000 + turnId,
  });
  const padding = line({ type: 'fixture.padding', padding: 'x'.repeat(256 << 10) });
  const source = line(prompt(0, 'zero')) + padding.repeat(40) + line(prompt(2, 'two'));
  await mkdir(dirname(path), { recursive: true });
  await writeFixtureFile(path, source);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    let snapshot = await service.readAnchoredColdSnapshot('s1', 'main', 't9');
    for (let attempt = 0; snapshot !== undefined && service.anchorReadState(snapshot) === 'pending' && attempt < 8; attempt += 1) {
      snapshot = await service.readAnchoredColdSnapshot('s1', 'main', 't9');
    }
    expect(snapshot).toBeUndefined();
    const before = await fsPromises.stat(path);
    await writeFixtureFile(path, source.replace('"turnId":2', '"turnId":9'));
    const after = await fsPromises.stat(path);
    expect(after.dev).toBe(before.dev);
    expect(after.ino).toBe(before.ino);
    expect(after.birthtimeMs).toBe(before.birthtimeMs);
    expect(after.size).toBe(before.size);

    const readAnchored = async (instance: TranscriptService) => {
      let value = await instance.readAnchoredColdSnapshot('s1', 'main', 't9');
      for (let attempt = 0; value !== undefined && instance.anchorReadState(value) === 'pending' && attempt < 8; attempt += 1) {
        value = await instance.readAnchoredColdSnapshot('s1', 'main', 't9');
      }
      return value;
    };
    const stale = await readAnchored(service);
    const retry = await readAnchored(service);
    const freshService = new TranscriptService({ homeDir: home, core: coldCore() });
    try {
      const fresh = await readAnchored(freshService);
      expect(stale?.items.some(item => item.kind === 'turn' && item.turnId === 't9')).toBe(true);
      expect(retry?.items.some(item => item.kind === 'turn' && item.turnId === 't9')).toBe(true);
      expect(fresh?.items.some(item => item.kind === 'turn' && item.turnId === 't9')).toBe(true);
    } finally {
      freshService.dispose();
    }
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);

it('[TL-003] finds an anchor whose turnId property starts after the first 512 bytes', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-tl-003-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  const line = (record: object) => `${JSON.stringify(record)}\n`;
  const latePrompt = (turnId: number) => ({
    type: 'turn.prompt', input: [{ type: 'text', text: `opening ${turnId} ` + 'q'.repeat(700) }], origin: { kind: 'user' }, promptId: `p${turnId}`, time: 1000 + turnId, turnId,
  });
  const padding = line({ type: 'fixture.padding', padding: 'x'.repeat(256 << 10) });
  const lateLine = line(latePrompt(1));
  await mkdir(dirname(path), { recursive: true });
  await writeFixtureFile(path, line(latePrompt(0)) + padding.repeat(40) + lateLine + line(latePrompt(2)));
  try {
    expect(lateLine.indexOf('"turnId"')).toBeGreaterThan(512);
    const service = new TranscriptService({ homeDir: home, core: coldCore() });
    try {
      let snapshot = await service.readAnchoredColdSnapshot('s1', 'main', 't1');
      for (let attempt = 0; snapshot !== undefined && service.anchorReadState(snapshot) === 'pending' && attempt < 8; attempt += 1) {
        snapshot = await service.readAnchoredColdSnapshot('s1', 'main', 't1');
      }
      expect(snapshot).toBeDefined();
      expect(service.anchorReadState(snapshot!)).not.toBe('pending');
      expect(snapshot?.items.some(item => item.kind === 'turn' && item.turnId === 't1')).toBe(true);
      expect(snapshot?.items.find(item => item.kind === 'turn' && item.turnId === 't1')).toMatchObject({ prompt: expect.stringMatching(/^opening 1 /) });
    } finally {
      service.dispose();
    }
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);

it.each([1.25 * (1 << 20), 9 << 20])('[TL-003] keeps a legal $0-byte opening addressable across scan slices', async (chars) => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-tl-003-large-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  const line = (record: object) => `${JSON.stringify(record)}\n`;
  const prompt = (turnId: number, text: string) => ({
    type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text }], origin: { kind: 'user' }, time: 1000 + turnId,
  });
  const opening = `large opening ${'q'.repeat(chars)}`;
  const largeLine = line(prompt(0, opening));
  const padding = line({ type: 'fixture.padding', padding: 'x'.repeat(256 << 10) });
  await mkdir(dirname(path), { recursive: true });
  await writeFixtureFile(path, largeLine + padding.repeat(40) + line(prompt(1, 'next opening')));
  try {
    expect(Buffer.byteLength(largeLine)).toBeGreaterThan(1.25 * (1 << 20));
    const reads: Array<{ bytes: number; maxBytes?: number; records: number; maxRecords?: number }> = [];
    const spans: Array<{ startByteOffset: number; endByteOffset: number }> = [];
    const service = new TranscriptService({ homeDir: home, core: coldCore(), wireRecordReader: async (wirePath, options) => {
      const result = await streamWireRecords(wirePath, { ...options, onRecord: (record, span) => {
        spans.push(span);
        return options.onRecord(record, span);
      } });
      reads.push({ bytes: result.bytesRead, records: result.recordCount, maxBytes: options.maxBytes, maxRecords: options.maxRecords });
      return result;
    } });
    const slices: Array<{ bytes: number; state?: string }> = [];
    const readSlice = async () => {
      const before = service.memoryReport().coldReads.bytes;
      const snapshot = await service.readAnchoredColdSnapshot('s1', 'main', 't0');
      slices.push({ bytes: service.memoryReport().coldReads.bytes - before, state: snapshot && service.anchorReadState(snapshot) });
      return snapshot;
    };
    try {
      let snapshot = await readSlice();
      if (chars > (8 << 20)) expect(service.anchorReadState(snapshot!)).toBe('pending');
      for (let attempt = 0; snapshot !== undefined && service.anchorReadState(snapshot) === 'pending' && attempt < 8; attempt += 1) {
        snapshot = await readSlice();
      }
      expect(snapshot).toBeDefined();
      expect(service.anchorReadState(snapshot!)).toBe('window');
      expect(snapshot?.items.find(item => item.kind === 'turn' && item.turnId === 't0')).toMatchObject({ prompt: opening });
      expect(spans.some(span => span.startByteOffset === 0 && span.endByteOffset === Buffer.byteLength(largeLine))).toBe(true);
      expect(slices.every(slice => slice.bytes <= (8 << 20))).toBe(true);
      expect(reads.every(read => read.maxBytes !== undefined && read.bytes <= read.maxBytes && read.maxRecords !== undefined && read.records <= read.maxRecords)).toBe(true);
    } finally {
      service.dispose();
    }
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);

it.each([
  { phase: 'discovery', mode: 'failure' }, { phase: 'discovery', mode: 'cancel' },
  { phase: 'replay', mode: 'failure' }, { phase: 'replay', mode: 'cancel' },
] as const)('[TL-001] retries a 9 MiB opening completion after $phase $mode with the same retained boundary', async ({ phase, mode }) => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-anchor-completion-retry-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  const line = (record: object) => `${JSON.stringify(record)}\n`;
  const text = `large opening ${'q'.repeat(9 << 20)}`;
  const opening = line({ type: 'turn.prompt', turnId: 0, promptId: 'p0', input: [{ type: 'text', text }], origin: { kind: 'user' } });
  await mkdir(dirname(path), { recursive: true });
  await writeFixtureFile(path, opening + line({ type: 'fixture.padding', padding: 'x'.repeat(256 << 10) }).repeat(40));
  const controller = new AbortController();
  let interrupt = false;
  const calls: Array<{ start: number; retained: number; bytes: number; end?: number }> = [];
  const service = new TranscriptService({ homeDir: home, core: coldCore(), wireRecordReader: async (wirePath, options) => {
    const call = { start: options.startByteOffset ?? 0, retained: options.continuation?.chunks.reduce((sum, bytes) => sum + bytes.byteLength, 0) ?? 0, bytes: 0, end: undefined as number | undefined };
    calls.push(call);
    const file = await fsPromises.open(wirePath, 'r');
    try {
      const result = await streamWireRecords(wirePath, { ...options, byteSource: { size: (await file.stat()).size, readAt: async (at, length) => {
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await file.read(buffer, 0, length, at);
        call.bytes += bytesRead;
        if (interrupt) {
          interrupt = false;
          if (mode === 'cancel') { controller.abort(new Error('completion cancelled')); options.signal?.throwIfAborted(); }
          throw new Error('completion failed');
        }
        return buffer.subarray(0, bytesRead);
      } }, onRecord: (record, span) => {
        if (record.type === 'turn.prompt') call.end = span.endByteOffset;
        return options.onRecord(record, span);
      } });
      expect(result.bytesRead).toBe(call.bytes);
      expect(options.maxBytes).toBeLessThanOrEqual(8 << 20);
      expect(options.maxRecords).toBeLessThanOrEqual(50_000);
      return result;
    } finally { await file.close(); }
  } });
  const slices: Array<{ bytes: number; state?: string }> = [];
  const readSlice = async () => {
    const before = service.memoryReport().coldReads.bytes;
    const snapshot = await service.readAnchoredColdSnapshot('s1', 'main', 't0');
    slices.push({ bytes: service.memoryReport().coldReads.bytes - before, state: snapshot && service.anchorReadState(snapshot) });
    return snapshot;
  };
  try {
    if (phase === 'replay') {
      const preparing = await readSlice();
      expect(service.anchorReadState(preparing!)).toBe('pending');
      const original = await readSlice();
      expect(original?.items.find(item => item.kind === 'turn' && item.turnId === 't0')).toMatchObject({ prompt: text });
    }
    const pending = await readSlice();
    expect(service.anchorReadState(pending!)).toBe('pending');
    expect(calls.at(-1)?.bytes).toBe(8 << 20);
    interrupt = true;
    await expect(service.readAnchoredColdSnapshot('s1', 'main', 't0', controller.signal)).rejects.toThrow(mode === 'cancel' ? 'completion cancelled' : 'completion failed');
    const stopped = calls.at(-1)!;
    expect(stopped.retained).toBe(8 << 20);
    expect(stopped.bytes).toBeGreaterThan(0);
    const recovered = await readSlice();
    expect(service.anchorReadState(recovered!)).toBe('window');
    expect(recovered?.items.find(item => item.kind === 'turn' && item.turnId === 't0')).toMatchObject({ prompt: text });
    expect(calls.at(-1)).toMatchObject({ start: stopped.start, retained: stopped.retained, end: Buffer.byteLength(opening) });
    expect(slices.every(slice => slice.bytes <= (8 << 20))).toBe(true);
    expect(calls.every(call => call.bytes <= (8 << 20))).toBe(true);
    console.log('anchor-completion-retry', JSON.stringify({ phase, mode, slices, calls, exact: true, textLength: text.length }));
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
}, 60_000);

it('[TL-001] resumes alignment and replay of a discovered anchor after an oversized preceding record', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-anchor-alignment-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  const line = (record: object) => `${JSON.stringify(record)}\n`;
  const prompt = (turnId: number) => line({ type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text: `opening ${turnId}` }], origin: { kind: 'user' } });
  const prefix = line({ type: 'fixture.padding', padding: 'x'.repeat(9 << 20) });
  await mkdir(dirname(path), { recursive: true });
  await writeFixtureFile(path, prefix + prompt(1) + line({ type: 'fixture.padding', padding: 'x'.repeat(256 << 10) }).repeat(40) + prompt(2));
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    let absent = await service.readAnchoredColdSnapshot('s1', 'main', 't9');
    for (let attempt = 0; absent !== undefined && service.anchorReadState(absent) === 'pending' && attempt < 8; attempt += 1) {
      absent = await service.readAnchoredColdSnapshot('s1', 'main', 't9');
    }
    expect(absent).toBeUndefined();
    const slices: Array<{ bytes: number; state?: string }> = [];
    let recovered: AgentTranscriptSnapshot | undefined;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const before = service.memoryReport().coldReads.bytes;
      recovered = await service.readAnchoredColdSnapshot('s1', 'main', 't1');
      slices.push({ bytes: service.memoryReport().coldReads.bytes - before, state: recovered && service.anchorReadState(recovered) });
      if (recovered === undefined || service.anchorReadState(recovered) !== 'pending') break;
    }
    expect(slices[0]).toEqual({ bytes: 8 << 20, state: 'pending' });
    expect(slices.every(slice => slice.bytes <= (8 << 20))).toBe(true);
    expect(service.anchorReadState(recovered!)).toBe('window');
    expect(recovered?.items.find(item => item.kind === 'turn' && item.turnId === 't1')).toMatchObject({ prompt: 'opening 1' });
    await expect(service.coldWindowBoundary('s1', 'main')).resolves.toMatchObject({ start: 0, end: Buffer.byteLength(prefix + prompt(1)) });
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
}, 60_000);

it('[TL-001] shares the record slice with managed opening recovery and resumes without replay', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-anchor-record-budget-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  const line = (record: object) => `${JSON.stringify(record)}\n`;
  const prompt = line({ type: 'turn.prompt', turnId: 0, promptId: 'p0', input: [{ type: 'text', text: 'managed opening' }], origin: { kind: 'user' }, managed: true });
  const prefix = line({ type: 'fixture.padding' }).repeat(49_999);
  const delivery = line({ type: 'context.append_message', message: { role: 'user', id: 'p0', content: [{ type: 'text', text: 'managed opening' }], origin: { kind: 'user' } }, delivery: { deliveryId: 'd0', messageId: 'p0', turnId: 0, stepId: 's0', step: 1, deliveredAt: '2026-01-01T00:00:00Z', origin: 'queue' } });
  await mkdir(dirname(path), { recursive: true });
  await writeFixtureFile(path, prefix + prompt + delivery + line({ type: 'fixture.padding', padding: 'x'.repeat(256 << 10) }).repeat(40));
  const calls: Array<{ start: number; records: number; maxRecords?: number }> = [];
  const service = new TranscriptService({ homeDir: home, core: coldCore(), wireRecordReader: async (wirePath, options) => {
    const read = await streamWireRecords(wirePath, options);
    calls.push({ start: options.startByteOffset ?? 0, records: read.recordCount, maxRecords: options.maxRecords });
    return read;
  } });
  try {
    const pending = await service.readAnchoredColdSnapshot('s1', 'main', 't0');
    expect(service.anchorReadState(pending!)).toBe('pending');
    expect(calls).toMatchObject([{ start: 0, records: 50_000, maxRecords: 50_000 }]);
    const recovered = await service.readAnchoredColdSnapshot('s1', 'main', 't0');
    expect(recovered?.items.find(item => item.kind === 'turn' && item.turnId === 't0')).toMatchObject({ prompt: 'managed opening' });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ start: Buffer.byteLength(prefix + prompt), records: 1, maxRecords: 8 });
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
}, 60_000);

it('[TL-004] walks ordinary page-size-20 history to EOF and returns exactly three delayed managed openings', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-managed-opening-regression-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  const lines: string[] = [];
  for (let turnId = 0; turnId < 3; turnId += 1) {
    const id = `p${turnId}`;
    const text = `canonical opening ${turnId}`;
    const origin = { kind: 'user' };
    lines.push(JSON.stringify({ type: 'turn.prompt', turnId, promptId: id, input: [{ type: 'text', text }], origin, managed: true, time: 1000 + turnId }));
    for (let n = 0; n < 9; n += 1) lines.push(JSON.stringify({ type: 'context.append_message', message: { role: 'user', content: [{ type: 'text', text: `injection ${n}` }], toolCalls: [], origin: { kind: 'injection', variant: 'runtime_snapshot' }, id: `injection-${turnId}-${n}` } }));
    lines.push(JSON.stringify({ type: 'context.append_message', message: { role: 'user', content: [{ type: 'text', text }], toolCalls: [], origin, id }, delivery: { deliveryId: `d${turnId}`, messageId: id, turnId, stepId: `s${turnId}`, step: 1, deliveredAt: '2026-01-01T00:00:00.000Z', origin: 'queue' } }));
    lines.push(JSON.stringify({ type: 'context.append_loop_event', event: { type: 'step.begin', turnId, uuid: `s${turnId}`, step: 1 } }));
    for (let step = 0; step < 16; step += 1) {
      lines.push(JSON.stringify({ type: 'context.append_loop_event', event: { type: 'tool.call', turnId, stepUuid: `s${turnId}`, uuid: `f${turnId}-${step}`, toolCallId: `c${turnId}-${step}`, name: 'Read', args: {} } }));
      lines.push(JSON.stringify({ type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: `c${turnId}-${step}`, result: { output: 'x'.repeat(256 << 10), isError: false } } }));
    }
    lines.push(JSON.stringify({ type: 'turn.ended', turnId, reason: 'completed', time: 2000 + turnId }));
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFixtureFile(path, `${lines.join('\n')}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const prompts = new Map<string, string | undefined>();
    let cursor: string | undefined;
    let pages = 0;
    let reachedEof = false;
    for (; pages < 100; pages += 1) {
      const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: cursor, pageSize: 20 });
      expect(page).toBeDefined();
      for (const item of page?.items ?? []) if (item.kind === 'turn') prompts.set(item.turnId, item.prompt ?? prompts.get(item.turnId));
      if (page?.has_more !== true) {
        expect(page?.next_cursor).toBeUndefined();
        reachedEof = true;
        break;
      }
      expect(page?.next_cursor).toBeDefined();
      cursor = page!.next_cursor;
    }
    expect(reachedEof).toBe(true);
    expect(pages).toBeGreaterThan(1);
    expect([...prompts.entries()].toSorted(([left], [right]) => compareTurnIds(left, right))).toEqual([
      ['t0', 'canonical opening 0'],
      ['t1', 'canonical opening 1'],
      ['t2', 'canonical opening 2'],
    ]);
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 120_000);

it('[append] reaches an ordinary appended turn after an initial cold page read', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-ordinary-append-regression-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  const line = (record: object) => `${JSON.stringify(record)}\n`;
  const prompt = (turnId: number, text: string) => ({
    type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text }], origin: { kind: 'user' }, time: 1000 + turnId,
  });
  const padding = line({ type: 'fixture.padding', padding: 'x'.repeat(256 << 10) });
  await mkdir(dirname(path), { recursive: true });
  await writeFixtureFile(path, line(prompt(0, 'initial')) + padding.repeat(40) + line(prompt(1, 'before append')));
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const first = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', pageSize: 20 });
    expect(first?.items.some(item => item.kind === 'turn' && item.turnId === 't1')).toBe(true);
    await appendFixtureFile(path, line(prompt(2, 'ordinary appended')));
    const appended = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', pageSize: 20 });
    expect(appended?.items.some(item => item.kind === 'turn' && item.turnId === 't2' && item.prompt === 'ordinary appended')).toBe(true);
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);

it('[cancel-retry] cancels a cold wire reader and permits a later delegated retry', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-cancel-retry-regression-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  const line = (record: object) => `${JSON.stringify(record)}\n`;
  await mkdir(dirname(path), { recursive: true });
  await writeFixtureFile(path, line({ type: 'turn.prompt', turnId: 0, promptId: 'p0', input: [{ type: 'text', text: 'retryable cold wire' }], origin: { kind: 'user' } }) + line({ type: 'fixture.padding', padding: 'x'.repeat(1 << 20) }));
  let enteredScan!: () => void;
  let noticedAbort!: () => void;
  const scanStarted = new Promise<void>((resolve) => { enteredScan = resolve; });
  const scanAborted = new Promise<void>((resolve) => { noticedAbort = resolve; });
  let scans = 0;
  const service = new TranscriptService({
    homeDir: home,
    core: coldCore(),
    wireRecordReader: async (wirePath, options) => {
      scans += 1;
      enteredScan();
      try {
        return await streamWireRecords(wirePath, { ...options, chunkBytes: 8 });
      } catch (error) {
        if (options.signal?.aborted) noticedAbort();
        throw error;
      }
    },
  });
  const controller = new AbortController();
  try {
    const abandoned = service.readColdSnapshot('s1', 'main', undefined, controller.signal);
    await scanStarted;
    controller.abort(new DOMException('client gone', 'AbortError'));
    await expect(abandoned).rejects.toThrow('client gone');
    await scanAborted;
    expect(scans).toBe(1);
    const retry = await service.readColdSnapshot('s1', 'main');
    expect(scans).toBe(2);
    expect(retry?.items.some(item => item.kind === 'turn' && item.turnId === 't0')).toBe(true);
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);


it.each(['failure', 'cancel'] as const)('[TL-004] retries the same managed opening continuation after %s', async (mode) => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-managed-retry-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  const line = (record: object) => `${JSON.stringify(record)}\n`;
  const opening = line({ type: 'turn.prompt', turnId: 0, promptId: 'p0', input: [{ type: 'text', text: 'delayed opening' }], origin: { kind: 'user' }, managed: true });
  const injections = Array.from({ length: 9 }, (_, n) => line({ type: 'context.append_message', message: { role: 'user', id: `i${n}`, content: [{ type: 'text', text: `hidden ${n}` }], origin: { kind: 'injection', variant: 'runtime_snapshot' } } })).join('');
  const delivery = line({ type: 'context.append_message', message: { role: 'user', id: 'p0', content: [{ type: 'text', text: 'delayed opening' }], origin: { kind: 'user' } }, delivery: { deliveryId: 'd0', messageId: 'p0', turnId: 0, stepId: 's0', step: 1, deliveredAt: '2026-01-01T00:00:00Z', origin: 'queue' } });
  await mkdir(dirname(path), { recursive: true });
  await writeFixtureFile(path, opening + injections + delivery + line({ type: 'turn.ended', turnId: 0, reason: 'completed' }) + line({ type: 'fixture.padding', padding: 'x'.repeat(256 << 10) }).repeat(40) + line({ type: 'turn.prompt', turnId: 1, promptId: 'p1', input: [{ type: 'text', text: 'tail' }], origin: { kind: 'user' } }));
  const controller = new AbortController();
  const offsets: number[] = [];
  let stop = false;
  const service = new TranscriptService({ homeDir: home, core: coldCore(), wireRecordReader: async (wirePath, options) => {
    if (options.maxRecords === 8) {
      offsets.push(options.startByteOffset ?? 0);
      if (stop) {
        stop = false;
        if (mode === 'cancel') { controller.abort(new Error('opening cancelled')); options.signal?.throwIfAborted(); }
        throw new Error('opening read failed');
      }
    }
    return streamWireRecords(wirePath, options);
  } });
  try {
    const cursor = Buffer.from(JSON.stringify({ v: 2, agentId: 'main', source: 'cold', anchor: 'turn:t0', beforeTurn: 't0', orphanTurn: 't0' })).toString('base64url');
    const pending = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: cursor });
    expect(pending?.items).toEqual([]);
    expect(pending?.read?.readiness).toBe('preparing');
    expect(pending?.has_more).toBe(true);
    expect(JSON.parse(Buffer.from(pending!.next_cursor!, 'base64url').toString('utf8'))).toMatchObject({ anchor: 'turn:t0', orphanTurn: 't0' });
    stop = true;
    await expect(readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: pending!.next_cursor, signal: controller.signal })).rejects.toThrow(mode === 'cancel' ? 'opening cancelled' : 'opening read failed');
    const recovered = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', beforeItem: pending!.next_cursor });
    expect(recovered?.items).toMatchObject([{ kind: 'turn', turnId: 't0', prompt: 'delayed opening' }]);
    expect(offsets).toHaveLength(3);
    expect(offsets[1]).toBeGreaterThan(offsets[0]!);
    expect(offsets[2]).toBe(offsets[1]);
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
}, 60_000);


it('[TL-002] preserves a prepared prefix through append and cancellation retry', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-prefix-retry-'));
  const path = join(home, 'sessions/ws/s1/agents/main/wire.jsonl');
  const line = (record: object) => `${JSON.stringify(record)}\n`;
  const prompt = (turnId: number) => line({ type: 'turn.prompt', turnId, promptId: `p${turnId}`, input: [{ type: 'text', text: `opening ${turnId}` }], origin: { kind: 'user' } });
  await mkdir(dirname(path), { recursive: true });
  await writeFixtureFile(path, prompt(0) + line({ type: 'fixture.padding', padding: 'x'.repeat(256 << 10) }).repeat(40) + prompt(2));
  const controller = new AbortController();
  const starts: number[] = [];
  let cancel = false;
  const service = new TranscriptService({ homeDir: home, core: coldCore(), wireRecordReader: async (wirePath, options) => {
    if (options.maxRecords === 50_000) {
      starts.push(options.startByteOffset ?? 0);
      if (cancel) { cancel = false; controller.abort(new Error('seek cancelled')); options.signal?.throwIfAborted(); }
    }
    return streamWireRecords(wirePath, options);
  } });
  try {
    const first = await service.readAnchoredColdSnapshot('s1', 'main', 't9');
    expect(service.anchorReadState(first!)).toBe('pending');
    await appendFixtureFile(path, prompt(9));
    cancel = true;
    await expect(service.readAnchoredColdSnapshot('s1', 'main', 't9', controller.signal)).rejects.toThrow('seek cancelled');
    const retried = await service.readAnchoredColdSnapshot('s1', 'main', 't9');
    expect(retried?.items.find(item => item.kind === 'turn' && item.turnId === 't9')).toMatchObject({ prompt: 'opening 9' });
    expect(starts).toHaveLength(3);
    expect(starts[0]).toBe(0);
    expect(starts[1]).toBeGreaterThan(0);
    expect(starts[2]).toBe(starts[1]);
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }
}, 60_000);

it('[TL-005] snapshotToOps anchors restored taskrefs before ownerTurnId + 1 and preserves cold taskref startedAt', () => {
  const cold: AgentTranscriptSnapshot = {
    items: [
      { kind: 'turn', turnId: 't21', ordinal: 21, state: 'completed', origin: { kind: 'user' }, prompt: 'turn 21', startedAt: '2026-11-10T05:01:00.000Z', steps: [] },
      { kind: 'taskref', refId: 'ref-agent-21', taskId: 'agent-21', at: '2026-11-10T05:01:53.000Z' },
      { kind: 'turn', turnId: 't22', ordinal: 22, state: 'completed', origin: { kind: 'user' }, prompt: 'turn 22', startedAt: '2026-11-10T05:04:10.000Z', steps: [] },
    ],
    tasks: [],
    interactions: [],
    attachments: [],
    todos: [],
    prompts: [],
    meta: {},
    hasMoreOlder: false,
  };
  const live: AgentTranscriptSnapshot = {
    items: [
      { kind: 'turn', turnId: 't22', ordinal: 22, state: 'completed', origin: { kind: 'user' }, prompt: 'turn 22', startedAt: '2026-11-10T05:04:10.000Z', steps: [] },
      { kind: 'turn', turnId: 't23', ordinal: 23, state: 'running', origin: { kind: 'user' }, prompt: 'turn 23', startedAt: '2026-11-10T05:08:00.000Z', steps: [] },
      { kind: 'taskref', refId: 'ref-agent-20', taskId: 'agent-20', at: '2026-11-10T05:11:10.000Z' },
      { kind: 'taskref', refId: 'ref-agent-21', taskId: 'agent-21', at: '2026-11-10T05:11:10.000Z' },
    ],
    tasks: [
      { taskId: 'agent-20', kind: 'subagent', state: 'running', detached: true, ownerTurnId: 20, agentId: 'agent-340', outputTail: '', startedAt: '2026-11-10T04:40:19.000Z' },
      { taskId: 'agent-21', kind: 'subagent', state: 'running', detached: true, ownerTurnId: 21, agentId: 'agent-343', outputTail: '', startedAt: '2026-11-10T05:01:53.000Z' },
    ],
    interactions: [],
    attachments: [],
    todos: [],
    prompts: [],
    meta: {},
    hasMoreOlder: true,
  };
  const merged = new AgentTranscript('main');
  merged.apply([{ op: 'reset', agentId: 'main', snapshot: cold }]);
  merged.apply(snapshotToOps(live));
  const snapshot = merged.snapshot();
  expect(snapshot.items.map((item) => (item.kind === 'turn' ? item.turnId : item.kind === 'taskref' ? item.refId : item.markerId))).toEqual([
    'ref-agent-20',
    't21',
    'ref-agent-21',
    't22',
    't23',
  ]);
  expect(snapshot.items.find((item) => item.kind === 'taskref' && item.refId === 'ref-agent-21')).toMatchObject({
    at: '2026-11-10T05:01:53.000Z',
  });
});

it('coalesces 32 orphan turn opening reads into a single file open with exact span digest verification and prioritizes tailFirst reads in HistoryReadLane', async () => {
  const lane = new HistoryReadLane();
  const order: string[] = [];
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
  const active1 = lane.run(undefined, async () => { await firstGate; order.push('active-1'); });
  const active2 = lane.run(undefined, async () => { await secondGate; order.push('active-2'); });
  const ordinary = Array.from({ length: 6 }, (_, index) =>
    lane.run(undefined, async () => { order.push(`ordinary-${index}`); }));
  const priority = Array.from({ length: 6 }, (_, index) =>
    lane.run(undefined, async () => { order.push(`priority-${index}`); }, true));
  releaseFirst();
  releaseSecond();
  await Promise.all([active1, active2, ...ordinary, ...priority]);
  expect(order.slice(0, 2)).toEqual(['active-1', 'active-2']);
  expect(order.slice(2, 6)).toEqual(['priority-0', 'priority-1', 'priority-2', 'priority-3']);
  expect(order[6]).toBe('ordinary-0');
  expect(order.slice(7, 9)).toEqual(['priority-4', 'priority-5']);
  lane.dispose();

  const home = await mkdtemp(join(tmpdir(), 'transcript-batch-orphan-headers-'));
  const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
  await mkdir(wireDir, { recursive: true });
  const wirePath = join(wireDir, 'wire.jsonl');
  const turnCount = 32;
  const records: Record<string, unknown>[] = [];
  for (let id = 0; id < turnCount; id += 1) {
    records.push({
      type: 'turn.prompt',
      turnId: id,
      promptId: `req-${id}`,
      input: [{ type: 'text', text: `batch-opening-${String(id).padStart(2, '0')}` }],
      origin: { kind: 'user' },
      time: 1_000 + id,
    });
    records.push({ type: 'fixture.padding', padding: 'p'.repeat(4_096) });
  }
  for (let index = 0; index < 145; index += 1) {
    records.push({ type: 'fixture.padding', padding: 'z'.repeat(64 << 10) });
  }
  for (let id = 0; id < turnCount; id += 1) {
    records.push(
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: id, uuid: `tail-step-${id}`, step: 1 }, time: 5_000 + id },
      { type: 'turn.ended', turnId: id, reason: 'completed', time: 6_000 + id },
    );
  }
  await writeFile(wirePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  const database = HistoryNavigationDb.lazy(join(home, 'navigation.sqlite'));
  const navigation = new HistoryLocatorStore(database, service);
  service.setHistoryLocatorReader(() => navigation);
  try {
    while (!(await navigation.scan('s1', 'main'))?.complete) {}
    const batchSpy = vi.spyOn(navigation, 'readCanonicalTurnHeaders');
    const singleSpy = vi.spyOn(navigation, 'readCanonicalTurnHeader');
    try {
      const page = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', pageSize: 40 });
      const turns = (page?.items ?? []).filter((item) => item.kind === 'turn');
      expect(turns).toHaveLength(turnCount);
      for (let id = 0; id < turnCount; id += 1) {
        const match = turns.find((turn) => turn.turnId === `t${id}`);
        expect(match).toMatchObject({
          prompt: `batch-opening-${String(id).padStart(2, '0')}`,
          promptId: `req-${id}`,
          origin: { kind: 'user' },
        });
      }
      expect(batchSpy).toHaveBeenCalledTimes(1);
      expect(singleSpy).not.toHaveBeenCalled();
    } finally {
      batchSpy.mockRestore();
      singleSpy.mockRestore();
    }

    const originalText = await fsPromises.readFile(wirePath, 'utf8');
    await writeFile(wirePath, originalText.replace('batch-opening-17', 'tampered-open-17'));
    const turnIds = Array.from({ length: turnCount }, (_, id) => `t${id}`);
    await expect(navigation.readCanonicalTurnHeaders('s1', 'main', turnIds)).rejects.toThrow('history_source_changed');
  } finally {
    service.dispose();
    await database.close();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);

it('preserves canonical turn ordinals when extending an explicit cold tail upward into legacy implicit turn.prompt records', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-extend-implicit-turns-'));
  const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
  await mkdir(wireDir, { recursive: true });
  const wirePath = join(wireDir, 'wire.jsonl');
  const records: Record<string, unknown>[] = [];
  for (let id = 0; id < 8; id += 1) {
    records.push(
      {
        type: 'turn.prompt',
        promptId: `legacy-req-${id}`,
        input: [{ type: 'text', text: `legacy-open-${String(id).padStart(2, '0')}` }],
        origin: { kind: 'user' },
        time: 1_000 + id,
      },
      { type: 'fixture.padding', padding: 'a'.repeat(600 << 10) },
      { type: 'turn.ended', reason: 'completed', time: 1_100 + id },
    );
  }
  for (let id = 8; id < 10; id += 1) {
    records.push(
      {
        type: 'turn.prompt',
        promptId: `legacy-req-${id}`,
        input: [{ type: 'text', text: `legacy-open-${String(id).padStart(2, '0')}` }],
        origin: { kind: 'user' },
        time: 1_000 + id,
      },
      { type: 'fixture.padding', padding: 'b'.repeat(100 << 10) },
      { type: 'turn.ended', reason: 'completed', time: 1_100 + id },
    );
  }
  for (let id = 10; id < 35; id += 1) {
    records.push(
      {
        type: 'turn.prompt',
        turnId: id,
        promptId: `explicit-req-${id}`,
        input: [{ type: 'text', text: `explicit-open-${String(id).padStart(2, '0')}` }],
        origin: { kind: 'user' },
        time: 2_000 + id,
      },
      { type: 'fixture.padding', padding: 'c'.repeat(175 << 10) },
      { type: 'turn.ended', turnId: id, reason: 'completed', time: 2_100 + id },
    );
  }
  await writeFile(wirePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const initial = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', pageSize: 20 });
    expect(initial?.has_more).toBe(true);
    const collected = [...(initial?.items ?? []).filter((item) => item.kind === 'turn')];
    expect(collected.at(-1)?.turnId).toBe('t34');

    let beforeTurn = collected[0]?.turnId;
    let hasMore = initial?.has_more ?? false;
    let pages = 0;
    while (hasMore && beforeTurn !== undefined && pages < 10) {
      pages += 1;
      const older = await readSessionViewTranscriptPage(service, 's1', {
        agentId: 'main',
        beforeTurn,
        pageSize: 20,
      });
      const olderTurns = (older?.items ?? []).filter((item) => item.kind === 'turn');
      collected.unshift(...olderTurns);
      hasMore = older?.has_more ?? false;
      beforeTurn = olderTurns[0]?.turnId;
    }

    expect(hasMore).toBe(false);
    expect(collected.map((turn) => turn.turnId)).toEqual(
      Array.from({ length: 35 }, (_, index) => `t${index}`),
    );
    expect(collected.find((turn) => turn.turnId === 't8')).toMatchObject({ prompt: 'legacy-open-08' });
    expect(collected.find((turn) => turn.turnId === 't9')).toMatchObject({ prompt: 'legacy-open-09' });
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);

it('preserves canonical turn ordinals for hybrid wires with legacy user append turns followed by explicit turn.prompt turns', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-hybrid-legacy-user-turns-'));
  const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
  await mkdir(wireDir, { recursive: true });
  const wirePath = join(wireDir, 'wire.jsonl');
  const records: Record<string, unknown>[] = [];
  for (let id = 0; id < 8; id += 1) {
    records.push(
      {
        type: 'context.append_message',
        message: {
          id: `legacy-msg-${id}`,
          role: 'user',
          origin: { kind: 'user' },
          content: [{ type: 'text', text: `body-${id}` }],
        },
        time: 1_000 + id,
      },
      { type: 'fixture.padding', padding: 'a'.repeat(600 << 10) },
      {
        type: 'context.append_message',
        message: {
          id: `legacy-reply-${id}`,
          role: 'assistant',
          content: [{ type: 'text', text: `answer-${id}` }],
          toolCalls: [],
        },
        time: 1_050 + id,
      },
    );
  }
  for (let id = 8; id < 10; id += 1) {
    records.push(
      {
        type: 'context.append_message',
        message: {
          id: `legacy-msg-${id}`,
          role: 'user',
          origin: { kind: 'user' },
          content: [{ type: 'text', text: `body-${id}` }],
        },
        time: 1_000 + id,
      },
      { type: 'fixture.padding', padding: 'b'.repeat(100 << 10) },
      {
        type: 'context.append_message',
        message: {
          id: `legacy-reply-${id}`,
          role: 'assistant',
          content: [{ type: 'text', text: `answer-${id}` }],
          toolCalls: [],
        },
        time: 1_050 + id,
      },
    );
  }
  for (let id = 10; id < 35; id += 1) {
    records.push(
      {
        type: 'turn.prompt',
        turnId: id,
        promptId: `explicit-msg-${id}`,
        input: [{ type: 'text', text: `body-${id}` }],
        origin: { kind: 'user' },
        time: 2_000 + id,
      },
      {
        type: 'context.append_message',
        message: {
          id: `explicit-msg-${id}`,
          role: 'user',
          origin: { kind: 'user' },
          content: [{ type: 'text', text: `body-${id}` }],
        },
        time: 2_001 + id,
      },
      { type: 'fixture.padding', padding: 'c'.repeat(175 << 10) },
      { type: 'turn.ended', turnId: id, reason: 'completed', time: 2_100 + id },
    );
  }
  await writeFile(wirePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const initial = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', pageSize: 20 });
    expect(initial?.has_more).toBe(true);
    const collected = [...(initial?.items ?? []).filter((item) => item.kind === 'turn')];
    expect(collected.at(-1)?.turnId).toBe('t34');

    let beforeTurn = collected[0]?.turnId;
    let hasMore = initial?.has_more ?? false;
    let pages = 0;
    while (hasMore && beforeTurn !== undefined && pages < 10) {
      pages += 1;
      const older = await readSessionViewTranscriptPage(service, 's1', {
        agentId: 'main',
        beforeTurn,
        pageSize: 20,
      });
      const olderTurns = (older?.items ?? []).filter((item) => item.kind === 'turn');
      collected.unshift(...olderTurns);
      hasMore = older?.has_more ?? false;
      beforeTurn = olderTurns[0]?.turnId;
    }

    expect(hasMore).toBe(false);
    expect(collected.map((turn) => turn.turnId)).toEqual(
      Array.from({ length: 35 }, (_, index) => `t${index}`),
    );
    expect(collected.find((turn) => turn.turnId === 't8')).toMatchObject({ prompt: 'body-8' });
    expect(collected.find((turn) => turn.turnId === 't9')).toMatchObject({ prompt: 'body-9' });
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);

it('falls back to canonical replay when an older cold window boundary starts at turn.steer without its owning turn.prompt', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-mid-turn-steer-boundary-'));
  const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
  await mkdir(wireDir, { recursive: true });
  const wirePath = join(wireDir, 'wire.jsonl');
  const records: Record<string, unknown>[] = [];
  for (let id = 0; id < 8; id += 1) {
    records.push(
      {
        type: 'turn.prompt',
        turnId: id,
        promptId: `p-${id}`,
        input: [{ type: 'text', text: `open-${id}` }],
        origin: { kind: 'user' },
        time: 1_000 + id,
      },
      { type: 'fixture.padding', padding: 'a'.repeat(75 << 10) },
      { type: 'turn.ended', turnId: id, reason: 'completed', time: 1_050 + id },
    );
  }
  records.push(
    {
      type: 'turn.prompt',
      turnId: 8,
      promptId: 'p-8',
      input: [{ type: 'text', text: 'open-8' }],
      origin: { kind: 'user' },
      time: 1_100,
    },
    {
      type: 'context.append_loop_event',
      event: { type: 'step.begin', turnId: 8, step: 1, uuid: 't8-step-1' },
      time: 1_101,
    },
    { type: 'fixture.padding', padding: 'b'.repeat(420 << 10) },
    {
      type: 'turn.steer',
      turnId: 8,
      promptId: 'steer-8',
      input: [{ type: 'text', text: 'steered words' }],
      origin: { kind: 'user' },
      time: 1_102,
    },
    {
      type: 'context.append_message',
      message: {
        id: 'steer-8',
        role: 'user',
        origin: { kind: 'user' },
        content: [{ type: 'text', text: 'steered words' }],
      },
      time: 1_103,
    },
    {
      type: 'context.append_loop_event',
      event: { type: 'step.begin', turnId: 8, step: 2, uuid: 't8-step-2' },
      time: 1_104,
    },
    { type: 'turn.ended', turnId: 8, reason: 'completed', time: 1_105 },
    {
      type: 'turn.prompt',
      turnId: 9,
      promptId: 'p-9',
      input: [{ type: 'text', text: 'open-9' }],
      origin: { kind: 'user' },
      time: 1_200,
    },
    { type: 'fixture.padding', padding: 'c'.repeat(500 << 10) },
    { type: 'turn.ended', turnId: 9, reason: 'completed', time: 1_205 },
  );
  for (let id = 10; id < 30; id += 1) {
    records.push(
      {
        type: 'turn.prompt',
        turnId: id,
        promptId: `p-${id}`,
        input: [{ type: 'text', text: `open-${id}` }],
        origin: { kind: 'user' },
        time: 2_000 + id,
      },
      { type: 'fixture.padding', padding: 'd'.repeat(60 << 10) },
      { type: 'turn.ended', turnId: id, reason: 'completed', time: 2_050 + id },
    );
  }
  await writeFile(wirePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const initial = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', pageSize: 20 });
    expect(initial?.has_more).toBe(true);
    const collected = [...(initial?.items ?? []).filter((item) => item.kind === 'turn')];

    let beforeTurn = collected[0]?.turnId;
    let hasMore = initial?.has_more ?? false;
    let pages = 0;
    while (hasMore && beforeTurn !== undefined && pages < 10) {
      pages += 1;
      const older = await readSessionViewTranscriptPage(service, 's1', {
        agentId: 'main',
        beforeTurn,
        pageSize: 20,
      });
      const olderTurns = (older?.items ?? []).filter((item) => item.kind === 'turn');
      collected.unshift(...olderTurns);
      hasMore = older?.has_more ?? false;
      beforeTurn = olderTurns[0]?.turnId;
    }

    expect(hasMore).toBe(false);
    expect(collected.map((turn) => turn.turnId)).toEqual(
      Array.from({ length: 30 }, (_, index) => `t${index}`),
    );
    expect(collected.find((turn) => turn.turnId === 't0')).toMatchObject({ prompt: 'open-0' });
    expect(collected.filter((turn) => turn.prompt === 'steered words')).toEqual([]);
    const t8 = collected.find((turn) => turn.turnId === 't8');
    expect(t8).toMatchObject({ prompt: 'open-8' });
    const full = await service.readColdSnapshot('s1', 'main');
    const fullT8 = full?.items.find((item): item is TranscriptTurn => item.kind === 'turn' && item.turnId === 't8');
    expect(t8?.steps.flatMap((step) => step.frames)).toEqual(fullT8?.steps.flatMap((step) => step.frames));
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);

it('falls back to canonical replay when fitOlderColdWindow trims a 5 MiB turn.prompt opening before turn.steer', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-fit-trims-steer-opening-'));
  const wireDir = join(home, 'sessions', 'ws', 's1', 'agents', 'main');
  await mkdir(wireDir, { recursive: true });
  const wirePath = join(wireDir, 'wire.jsonl');
  const records: Record<string, unknown>[] = [];
  records.push(
    {
      type: 'turn.prompt',
      turnId: 0,
      promptId: 'p-0',
      input: [{ type: 'text', text: 'open-0' }],
      origin: { kind: 'user' },
      time: 1_000,
    },
    { type: 'fixture.padding', padding: 'a'.repeat(2 << 20) },
    { type: 'turn.ended', turnId: 0, reason: 'completed', time: 1_010 },
  );
  for (let id = 1; id < 8; id += 1) {
    records.push(
      {
        type: 'turn.prompt',
        turnId: id,
        promptId: `p-${id}`,
        input: [{ type: 'text', text: `open-${id}` }],
        origin: { kind: 'user' },
        time: 1_000 + id,
      },
      { type: 'turn.ended', turnId: id, reason: 'completed', time: 1_050 + id },
    );
  }
  const hugeOpening = `open-8:${'x'.repeat(5 << 20)}`;
  records.push(
    {
      type: 'turn.prompt',
      turnId: 8,
      promptId: 'p-8',
      input: [{ type: 'text', text: hugeOpening }],
      origin: { kind: 'user' },
      time: 1_100,
    },
    {
      type: 'context.append_loop_event',
      event: { type: 'step.begin', turnId: 8, step: 1, uuid: 't8-step-1' },
      time: 1_101,
    },
    {
      type: 'turn.steer',
      turnId: 8,
      promptId: 'steer-8',
      input: [{ type: 'text', text: 'steered words' }],
      origin: { kind: 'user' },
      time: 1_102,
    },
    {
      type: 'context.append_message',
      message: {
        id: 'steer-8',
        role: 'user',
        origin: { kind: 'user' },
        content: [{ type: 'text', text: 'steered words' }],
      },
      time: 1_103,
    },
    {
      type: 'context.append_loop_event',
      event: { type: 'step.begin', turnId: 8, step: 2, uuid: 't8-step-2' },
      time: 1_104,
    },
    { type: 'turn.ended', turnId: 8, reason: 'completed', time: 1_105 },
  );
  for (let id = 9; id < 30; id += 1) {
    records.push(
      {
        type: 'turn.prompt',
        turnId: id,
        promptId: `p-${id}`,
        input: [{ type: 'text', text: `open-${id}` }],
        origin: { kind: 'user' },
        time: 2_000 + id,
      },
      { type: 'fixture.padding', padding: 'd'.repeat(60 << 10) },
      { type: 'turn.ended', turnId: id, reason: 'completed', time: 2_050 + id },
    );
  }
  await writeFile(wirePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const initial = await readSessionViewTranscriptPage(service, 's1', { agentId: 'main', pageSize: 20 });
    expect(initial?.has_more).toBe(true);

    const extended = await service.readColdPageSnapshot(
      's1',
      'main',
      (snapshot) => snapshot,
      undefined,
      true,
      Math.floor(5.5 * (1 << 20)),
      false,
      false,
      true,
    );
    const turns = (extended?.items ?? []).filter((item): item is TranscriptTurn => item.kind === 'turn');
    expect(turns.map((turn) => turn.turnId)).toEqual(
      Array.from({ length: 30 }, (_, index) => `t${index}`),
    );
    expect(turns.find((turn) => turn.turnId === 't0')).toMatchObject({ prompt: 'open-0' });
    expect(turns.filter((turn) => turn.prompt === 'steered words')).toEqual([]);
    const t8 = turns.find((turn) => turn.turnId === 't8');
    expect(t8?.prompt).toBe(hugeOpening);
    const full = await service.readColdSnapshot('s1', 'main');
    const fullT8 = full?.items.find((item): item is TranscriptTurn => item.kind === 'turn' && item.turnId === 't8');
    expect(t8?.steps.flatMap((step) => step.frames)).toEqual(fullT8?.steps.flatMap((step) => step.frames));
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);

it('hydrates a stepsPartial turn on a >40 MiB cold wire directly via ColdTurnByteSpan in <100ms with zero preparing slices', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-direct-span-40m-'));
  const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  const padLine = `${JSON.stringify({ type: 'fixture.padding', padding: 'p'.repeat(512 << 10) })}\n`;
  await writeFixtureFile(wirePath, padLine.repeat(82));
  const tailRecords: object[] = [];
  tailRecords.push({
    type: 'turn.prompt',
    turnId: 150,
    promptId: 'prompt-150',
    input: [{ type: 'text', text: 'target hydrated turn 150' }],
    origin: { kind: 'user' },
    time: 10_000,
  });
  for (let step = 0; step < 10; step += 1) {
    tailRecords.push(
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 150, step: step + 1, uuid: `step-150-${step}` } },
      { type: 'context.append_loop_event', event: { type: 'content.part', turnId: 150, stepUuid: `step-150-${step}`, uuid: `frame-150-${step}`, part: { type: 'text', text: `step-${step}:${'b'.repeat(220 << 10)}` } } },
      { type: 'context.append_loop_event', event: { type: 'step.end', turnId: 150, step: step + 1, uuid: `step-150-${step}` } },
    );
  }
  tailRecords.push({ type: 'turn.ended', turnId: 150, reason: 'completed', time: 10_500 });
  for (let turnId = 151; turnId <= 165; turnId += 1) {
    tailRecords.push(
      { type: 'turn.prompt', turnId, promptId: `prompt-${turnId}`, input: [{ type: 'text', text: `recent turn ${turnId}` }], origin: { kind: 'user' }, time: 11_000 + turnId },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId, step: 1, uuid: `step-${turnId}` } },
      { type: 'context.append_loop_event', event: { type: 'content.part', turnId, stepUuid: `step-${turnId}`, uuid: `frame-${turnId}`, part: { type: 'text', text: `reply ${turnId}` } } },
      { type: 'turn.ended', turnId, reason: 'completed', time: 11_100 + turnId },
    );
  }
  await appendFixtureFile(wirePath, `${tailRecords.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const wireSize = (await fsPromises.stat(wirePath)).size;
  expect(wireSize).toBeGreaterThan(40 << 20);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  const db = HistoryNavigationDb.lazy(join(home, 'navigation.sqlite'));
  const nav = new HistoryLocatorStore(db, service);
  const locatorReadSpy = vi.spyOn(nav, 'readCanonicalEntity');
  service.setHistoryLocatorReader(() => nav);
  const signal = new AbortController().signal;
  try {
    const firstScreen = await service.readColdPageSnapshot('s1', 'main', (value) => value, signal, false, undefined, false, true, true);
    const partialT150 = firstScreen?.items.find((item): item is TranscriptTurn => item.kind === 'turn' && item.turnId === 't150');
    expect(partialT150).toBeDefined();
    expect(partialT150?.stepsPartial).toBe(true);

    let preparingSlices = 0;
    const startedAt = performance.now();
    let hydrated: TranscriptTurn | undefined;
    try {
      hydrated = await service.readCanonicalEntity('s1', 'main', { kind: 'turn', id: 't150' }, signal) as TranscriptTurn | undefined;
    } catch (error) {
      if (error instanceof CanonicalEntityPreparingError) preparingSlices += 1;
      throw error;
    }
    const elapsedMs = performance.now() - startedAt;
    expect(preparingSlices).toBe(0);
    expect(locatorReadSpy).not.toHaveBeenCalled();
    expect(elapsedMs).toBeLessThan(100);
    expect(hydrated).toMatchObject({ turnId: 't150', prompt: 'target hydrated turn 150' });
    expect(hydrated?.stepsPartial).toBeUndefined();
    expect(hydrated?.steps).toHaveLength(10);
    expect(hydrated?.steps[0]?.frames[0]).toMatchObject({ kind: 'text', frameId: 'frame-150-0' });
    expect(hydrated?.steps[9]?.frames[0]).toMatchObject({ kind: 'text', frameId: 'frame-150-9' });

    const bytesAfterHydrate = service.memoryReport().coldReads.bytes;
    const cachedFrame = await service.readCanonicalEntity(
      's1',
      'main',
      { kind: 'frame', id: 'frame-150-9', turnId: 't150', stepId: 'step-150-9' },
      signal,
    );
    expect(cachedFrame).toMatchObject({ kind: 'text', frameId: 'frame-150-9' });
    expect(service.memoryReport().coldReads.bytes).toBe(bytesAfterHydrate);
    expect(locatorReadSpy).not.toHaveBeenCalled();

    const cappedService = new TranscriptService({
      homeDir: home,
      core: coldCore(),
      coldTurnSpanLimits: { maxDirectTurnBytes: 64 << 10 },
    });
    const cappedNav = new HistoryLocatorStore(db, cappedService);
    const cappedSpy = vi.spyOn(cappedNav, 'readCanonicalEntity');
    cappedService.setHistoryLocatorReader(() => cappedNav);
    try {
      await cappedService.readColdPageSnapshot('s1', 'main', (value) => value, signal, false, undefined, false, true, true);
      await expect(cappedService.readCanonicalEntity('s1', 'main', { kind: 'turn', id: 't150' }, signal))
        .rejects.toBeInstanceOf(CanonicalEntityPreparingError);
      expect(cappedSpy).toHaveBeenCalledTimes(1);
    } finally {
      cappedService.dispose();
    }

    await appendFixtureFile(wirePath, `${JSON.stringify({ type: 'context.undo', count: 1, time: 12_000 })}\n`);
    const undoneService = new TranscriptService({ homeDir: home, core: coldCore() });
    const undoneNav = new HistoryLocatorStore(db, undoneService);
    const undoneSpy = vi.spyOn(undoneNav, 'readCanonicalEntity');
    undoneService.setHistoryLocatorReader(() => undoneNav);
    try {
      await undoneService.readColdPageSnapshot('s1', 'main', (value) => value, signal, false, undefined, false, true, true);
      await expect(undoneService.readCanonicalEntity('s1', 'main', { kind: 'turn', id: 't150' }, signal))
        .rejects.toBeInstanceOf(CanonicalEntityPreparingError);
      expect(undoneSpy).toHaveBeenCalledTimes(1);
    } finally {
      undoneService.dispose();
    }
  } finally {
    service.dispose();
    await db.close();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);

it('does not starve neighboring compact turns into stepsPartial when one giant turn exceeds the first-screen loop budget', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-no-starvation-'));
  const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  const records: object[] = [];
  for (let turnId = 0; turnId < 39; turnId += 1) {
    records.push(
      { type: 'turn.prompt', turnId, promptId: `p-${turnId}`, input: [{ type: 'text', text: `question ${turnId}` }], origin: { kind: 'user' }, time: 1_000 + turnId },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId, step: 1, uuid: `step-${turnId}` } },
      { type: 'context.append_loop_event', event: { type: 'content.part', turnId, stepUuid: `step-${turnId}`, uuid: `frame-${turnId}`, part: { type: 'text', text: `compact-${turnId}:${'c'.repeat(4 << 10)}` } } },
      { type: 'turn.ended', turnId, reason: 'completed', time: 1_100 + turnId },
    );
  }
  records.push(
    { type: 'turn.prompt', turnId: 39, promptId: 'p-39', input: [{ type: 'text', text: 'giant turn 39' }], origin: { kind: 'user' }, time: 2_000 },
    { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 39, step: 1, uuid: 'step-39' } },
    { type: 'context.append_loop_event', event: { type: 'content.part', turnId: 39, stepUuid: 'step-39', uuid: 'frame-39', part: { type: 'text', text: 'g'.repeat(2 << 20) } } },
    { type: 'turn.ended', turnId: 39, reason: 'completed', time: 2_100 },
  );
  await writeFixtureFile(wirePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const snapshot = await service.readColdPageSnapshot('s1', 'main', (value) => value, undefined, false, undefined, false, true, true);
    const turns = (snapshot?.items ?? []).filter((item): item is TranscriptTurn => item.kind === 'turn');
    expect(turns.map((turn) => turn.turnId)).toEqual(Array.from({ length: 20 }, (_, index) => `t${index + 20}`));
    const giant = turns.find((turn) => turn.turnId === 't39');
    expect(giant?.stepsPartial).toBe(true);
    for (let turnId = 20; turnId <= 38; turnId += 1) {
      const compact = turns.find((turn) => turn.turnId === `t${turnId}`);
      expect(compact?.stepsPartial).toBeUndefined();
      expect(compact?.steps).toHaveLength(1);
      expect(compact?.steps[0]?.frames[0]).toMatchObject({ kind: 'text', frameId: `frame-${turnId}` });
    }
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);

it('does not re-scan from byte zero when a contiguous cold window contains a legitimate turnId gap', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-turn-gap-contiguous-'));
  const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  const padLine = `${JSON.stringify({ type: 'fixture.padding', padding: 'q'.repeat(512 << 10) })}\n`;
  await writeFixtureFile(wirePath, padLine.repeat(20));
  const tailRecords: object[] = [];
  for (const turnId of [5, 6, 7, 9, 10, 11, 12]) {
    tailRecords.push(
      { type: 'turn.prompt', turnId, promptId: `p-${turnId}`, input: [{ type: 'text', text: `turn ${turnId}` }], origin: { kind: 'user' }, time: 1_000 + turnId },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId, step: 1, uuid: `step-${turnId}` } },
      { type: 'context.append_loop_event', event: { type: 'assistant.delta', turnId, stepUuid: `step-${turnId}`, uuid: `frame-${turnId}`, delta: `body ${turnId}` } },
      { type: 'turn.ended', turnId, reason: 'completed', time: 1_100 + turnId },
    );
  }
  await appendFixtureFile(wirePath, `${tailRecords.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  const anchorSpy = vi.spyOn(service, 'readAnchoredColdSnapshot');
  try {
    const live = new AgentTranscript('main');
    live.apply([{
      op: 'reset',
      agentId: 'main',
      snapshot: {
        items: [],
        tasks: [],
        interactions: [],
        attachments: [],
        todos: [],
        prompts: [],
        toolCallCount: undefined,
        toolCallCountKnown: false,
        meta: {},
        hasMoreOlder: true,
      },
    }]);
    const full = await service.readFullAgentSnapshot('s1', 'main', live, undefined, (snapshot) => snapshot, 't9');
    expect(anchorSpy).not.toHaveBeenCalled();
    const turnIds = (full?.items ?? []).flatMap((item) => item.kind === 'turn' ? [item.turnId] : []);
    expect(turnIds).toEqual(['t5', 't6', 't7', 't9', 't10', 't11', 't12']);
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);

it('resolves historical cold lookupToolCall on a >40 MiB wire via coldToolTurnIds and turnId hint in <100ms with zero detailLocator scans', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-cold-tool-lookup-40m-'));
  const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  const padLine = `${JSON.stringify({ type: 'fixture.padding', padding: 'p'.repeat(512 << 10) })}\n`;
  await writeFixtureFile(wirePath, padLine.repeat(82));
  const tailRecords: object[] = [
    {
      type: 'turn.prompt',
      turnId: 150,
      promptId: 'prompt-150',
      input: [{ type: 'text', text: 'inspect large build logs' }],
      origin: { kind: 'user' },
      time: 10_000,
    },
    { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 150, step: 1, uuid: 'step-150-0' } },
    {
      type: 'context.append_loop_event',
      event: {
        type: 'tool.call',
        turnId: 150,
        stepUuid: 'step-150-0',
        uuid: 'frame-150-call-a',
        toolCallId: 'call-cold-150-a',
        name: 'Bash',
        input: { command: 'cat huge.log' },
      },
    },
    {
      type: 'context.append_loop_event',
      event: {
        type: 'tool.result',
        turnId: 150,
        stepUuid: 'step-150-0',
        toolCallId: 'call-cold-150-a',
        result: { output: `COLD_TOOL_OUTPUT_A:${'x'.repeat(1_200_000)}`, isError: false },
      },
    },
    {
      type: 'context.append_loop_event',
      event: {
        type: 'tool.call',
        turnId: 150,
        stepUuid: 'step-150-0',
        uuid: 'frame-150-call-b',
        toolCallId: 'call-cold-150-b',
        name: 'Read',
        input: { path: 'src/app.ts' },
      },
    },
    {
      type: 'context.append_loop_event',
      event: {
        type: 'tool.result',
        turnId: 150,
        stepUuid: 'step-150-0',
        toolCallId: 'call-cold-150-b',
        result: { output: 'COLD_TOOL_OUTPUT_B_EXACT', isError: false },
      },
    },
    { type: 'context.append_loop_event', event: { type: 'step.end', turnId: 150, step: 1, uuid: 'step-150-0' } },
    { type: 'turn.ended', turnId: 150, reason: 'completed', time: 10_500 },
  ];
  for (let turnId = 151; turnId <= 165; turnId += 1) {
    tailRecords.push(
      { type: 'turn.prompt', turnId, promptId: `prompt-${turnId}`, input: [{ type: 'text', text: `recent turn ${turnId}` }], origin: { kind: 'user' }, time: 11_000 + turnId },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId, step: 1, uuid: `step-${turnId}` } },
      { type: 'context.append_loop_event', event: { type: 'content.part', turnId, stepUuid: `step-${turnId}`, uuid: `frame-${turnId}`, part: { type: 'text', text: `reply ${turnId}` } } },
      { type: 'turn.ended', turnId, reason: 'completed', time: 11_100 + turnId },
    );
  }
  await appendFixtureFile(wirePath, `${tailRecords.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const wireSize = (await fsPromises.stat(wirePath)).size;
  expect(wireSize).toBeGreaterThan(40 << 20);
  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  const db = HistoryNavigationDb.lazy(join(home, 'navigation.sqlite'));
  const nav = new HistoryLocatorStore(db, service);
  const locatorLookupSpy = vi.spyOn(nav, 'lookupToolCall');
  service.setHistoryLocatorReader(() => nav);
  const signal = new AbortController().signal;
  try {
    const firstScreen = await service.readColdPageSnapshot('s1', 'main', (value) => value, signal, false, undefined, false, true, true);
    const partialT150 = firstScreen?.items.find((item): item is TranscriptTurn => item.kind === 'turn' && item.turnId === 't150');
    expect(partialT150?.stepsPartial).toBe(true);

    const t0 = performance.now();
    const byIndex = await service.lookupToolCall('s1', 'main', 'call-cold-150-a', signal);
    const elapsedByIndexMs = performance.now() - t0;
    expect(locatorLookupSpy).not.toHaveBeenCalled();
    expect(elapsedByIndexMs).toBeLessThan(100);
    expect(byIndex.status).toBe('found');
    if (byIndex.status === 'found') {
      expect(byIndex.turnId).toBe('t150');
      expect(byIndex.stepId).toBe('step-150-0');
      expect(byIndex.frame.toolCallId).toBe('call-cold-150-a');
      expect(String(byIndex.frame.output)).toContain('COLD_TOOL_OUTPUT_A:');
    }

    const t1 = performance.now();
    const byHint = await readSessionViewTranscriptDetail(service, 's1', {
      agentId: 'main',
      kind: 'tool',
      id: 'call-cold-150-b',
      turnId: 't150',
      signal,
    });
    const elapsedByHintMs = performance.now() - t1;
    expect(locatorLookupSpy).not.toHaveBeenCalled();
    expect(elapsedByHintMs).toBeLessThan(100);
    expect(byHint).toMatchObject({
      kind: 'tool',
      lookup: {
        status: 'found',
        turnId: 't150',
        stepId: 'step-150-0',
        frame: expect.objectContaining({
          toolCallId: 'call-cold-150-b',
          output: 'COLD_TOOL_OUTPUT_B_EXACT',
        }),
      },
    });

    await appendFixtureFile(wirePath, `${JSON.stringify({ type: 'context.undo', count: 1, time: 12_000 })}\n`);
    const undoneService = new TranscriptService({ homeDir: home, core: coldCore() });
    const undoneNav = new HistoryLocatorStore(db, undoneService);
    const undoneSpy = vi.spyOn(undoneNav, 'lookupToolCall');
    undoneService.setHistoryLocatorReader(() => undoneNav);
    try {
      await undoneService.readColdPageSnapshot('s1', 'main', (value) => value, signal, false, undefined, false, true, true);
      const afterUndo = await undoneService.lookupToolCall('s1', 'main', 'call-cold-150-a', signal, 't150');
      expect(undoneSpy).toHaveBeenCalledTimes(1);
      expect(afterUndo.status).toBe('preparing');
    } finally {
      undoneService.dispose();
    }
  } finally {
    service.dispose();
    await db.close();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);

it('preserves meta.agent.contextTokens across cold window replay and direct cold turn hydration identically to full replay', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-cold-context-tokens-'));
  const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  const records: object[] = [
    { type: 'metadata', schemaVersion: 1, time: 1_000 },
    { type: 'turn.prompt', turnId: 1, promptId: 'p-1', input: [{ type: 'text', text: 'first turn' }], origin: { kind: 'user' }, time: 1_100 },
    { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 1, step: 1, uuid: 'step-1' } },
    { type: 'context.append_loop_event', event: { type: 'content.part', turnId: 1, stepUuid: 'step-1', uuid: 'frame-1', part: { type: 'text', text: 'a'.repeat(1_200_000) } } },
    { type: 'token_counting.measured', tokens: 12_345, time: 1_200 },
    { type: 'usage.record', model: 'fixture', usage: { inputOther: 12_000, output: 345 }, time: 1_210 },
    { type: 'turn.ended', turnId: 1, reason: 'completed', time: 1_300 },
    { type: 'turn.prompt', turnId: 2, promptId: 'p-2', input: [{ type: 'text', text: 'second turn' }], origin: { kind: 'user' }, time: 2_000 },
    { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 2, step: 1, uuid: 'step-2' } },
    { type: 'context.append_loop_event', event: { type: 'content.part', turnId: 2, stepUuid: 'step-2', uuid: 'frame-2', part: { type: 'text', text: 'compact reply' } } },
    { type: 'token_counting.rebased', tokens: 48_900, time: 2_100 },
    { type: 'token_counting.truncated', tokens: 44_321, time: 2_150 },
    { type: 'usage.record', model: 'fixture', usage: { inputOther: 44_000, output: 321 }, time: 2_160 },
    { type: 'turn.ended', turnId: 2, reason: 'completed', time: 2_200 },
  ];
  await writeFixtureFile(wirePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);

  const referenceDraft = new AgentTranscriptDraft('main');
  const referenceReducer = new TranscriptFactReducer(referenceDraft);
  const referenceAdapter = new TranscriptWireAdapter('main');
  for (const record of records) {
    referenceReducer.apply(referenceAdapter.add(record as Parameters<TranscriptWireAdapter['add']>[0]));
  }
  referenceReducer.apply(referenceAdapter.finish());
  const fullReplaySnapshot = referenceDraft.snapshot();
  expect(fullReplaySnapshot.meta.agent?.contextTokens).toBe(44_321);

  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  const signal = new AbortController().signal;
  try {
    const coldPage = await service.readColdPageSnapshot('s1', 'main', (value) => value, signal, false, undefined, false, true, true);
    expect(coldPage?.meta.agent?.contextTokens).toBe(fullReplaySnapshot.meta.agent?.contextTokens);
    const fullCold = await service.readColdSnapshot('s1', 'main', undefined, signal);
    expect(fullCold?.meta.agent?.contextTokens).toBe(fullReplaySnapshot.meta.agent?.contextTokens);

    const hydratedT1 = await service.readCanonicalEntity('s1', 'main', { kind: 'turn', id: 't1' }, signal) as TranscriptTurn | undefined;
    expect(hydratedT1?.turnId).toBe('t1');
    expect(hydratedT1?.stepsPartial).toBeUndefined();
    expect(hydratedT1?.steps).toHaveLength(1);
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);

it('closes prior cold turn byte span before queued pre_turn markers for the next turn without truncating mid-turn queues', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-cold-span-preturn-'));
  const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  const padLine = `${JSON.stringify({ type: 'fixture.padding', padding: 'p'.repeat(256 << 10) })}\n`;
  await writeFixtureFile(wirePath, padLine.repeat(6));
  const lines = [
    JSON.stringify({ type: 'turn.prompt', turnId: 1, promptId: 'p-1', input: [{ type: 'text', text: 'first' }], origin: { kind: 'user' }, time: 1_000 }),
    JSON.stringify({ type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 1, step: 1, uuid: 'step-1' } }),
    JSON.stringify({ type: 'context.append_loop_event', event: { type: 'content.part', turnId: 1, stepUuid: 'step-1', uuid: 'frame-1', part: { type: 'text', text: 'b'.repeat(1_100_000) } } }),
    JSON.stringify({ type: 'turn.ended', turnId: 1, reason: 'completed', time: 1_100 }),
    JSON.stringify({ type: 'prompt.enqueued', promptId: 'p-2', userMessageId: 'u-2', content: [{ type: 'text', text: 'queued second' }], time: 1_200 }),
    JSON.stringify({ type: 'prompt.launch_committed', promptId: 'p-2', time: 1_250 }),
    JSON.stringify({ type: 'turn.prompt', turnId: 2, promptId: 'p-2', userMessageId: 'u-2', input: [{ type: 'text', text: 'queued second' }], origin: { kind: 'user' }, time: 1_300 }),
    JSON.stringify({ type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 2, step: 1, uuid: 'step-2-a' } }),
    JSON.stringify({ type: 'prompt.enqueued', promptId: 'p-3', userMessageId: 'u-3', content: [{ type: 'text', text: 'mid-turn queued third' }], time: 1_350 }),
    JSON.stringify({ type: 'context.append_loop_event', event: { type: 'content.part', turnId: 2, stepUuid: 'step-2-a', uuid: 'frame-2-a', part: { type: 'text', text: 'second reply after mid-turn enqueue' } } }),
    JSON.stringify({ type: 'turn.ended', turnId: 2, reason: 'completed', time: 1_400 }),
    JSON.stringify({ type: 'prompt.enqueued', promptId: 'p-trailing', userMessageId: 'u-trailing', content: [{ type: 'text', text: 'trailing queued prompt' }], time: 1_500 }),
  ];
  const baseOffset = (await fsPromises.stat(wirePath)).size;
  let cursor = baseOffset;
  const offsets: number[] = [];
  for (const line of lines) {
    offsets.push(cursor);
    cursor += Buffer.byteLength(`${line}\n`, 'utf8');
  }
  await appendFixtureFile(wirePath, `${lines.join('\n')}\n`);

  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  const signal = new AbortController().signal;
  try {
    await service.readColdPageSnapshot('s1', 'main', (value) => value, signal, false, undefined, false, true, true);
    const spans = (service as unknown as {
      coldTurnSpans: Map<string, { spans: Map<string, { startOffset: number; endOffset: number }> }>;
    }).coldTurnSpans.get(wirePath)?.spans;
    expect(spans).toBeDefined();
    const spanT1 = spans!.get('t1');
    const spanT2 = spans!.get('t2');
    expect(spanT1).toEqual({ startOffset: offsets[0], endOffset: offsets[4], undoneOrReplaced: false });
    expect(spanT2).toEqual({ startOffset: offsets[4], endOffset: offsets[11], undoneOrReplaced: false });

    const hydratedT1 = await service.readCanonicalEntity('s1', 'main', { kind: 'turn', id: 't1' }, signal) as TranscriptTurn | undefined;
    expect(hydratedT1?.turnId).toBe('t1');
    expect(hydratedT1?.state).toBe('completed');
    const hydratedT2 = await service.readCanonicalEntity('s1', 'main', { kind: 'turn', id: 't2' }, signal) as TranscriptTurn | undefined;
    expect(hydratedT2?.turnId).toBe('t2');
    expect(hydratedT2?.state).toBe('completed');
    expect(hydratedT2?.steps[0]?.frames[0]).toMatchObject({ kind: 'text', text: 'second reply after mid-turn enqueue' });
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);

it('bounds retainedColdTurns globally to 8 MiB and within the 32 MiB combined cold window budget', async () => {
  const home = await mkdtemp(join(tmpdir(), 'transcript-retained-cold-cap-'));
  const sessionIds = ['s1', 's2', 's3', 's4'];
  for (const sessionId of sessionIds) {
    const wirePath = join(home, 'sessions', 'ws', sessionId, 'agents', 'main', 'wire.jsonl');
    await mkdir(dirname(wirePath), { recursive: true });
    const records: object[] = [
      { type: 'turn.prompt', turnId: 1, promptId: `${sessionId}-p1`, input: [{ type: 'text', text: `big turn ${sessionId}` }], origin: { kind: 'user' }, time: 1_000 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 1, step: 1, uuid: `${sessionId}-step-1` } },
      { type: 'context.append_loop_event', event: { type: 'content.part', turnId: 1, stepUuid: `${sessionId}-step-1`, uuid: `${sessionId}-frame-1`, part: { type: 'text', text: 'r'.repeat(3 << 20) } } },
      { type: 'turn.ended', turnId: 1, reason: 'completed', time: 1_100 },
      { type: 'turn.prompt', turnId: 2, promptId: `${sessionId}-p2`, input: [{ type: 'text', text: `tail ${sessionId}` }], origin: { kind: 'user' }, time: 2_000 },
      { type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 2, step: 1, uuid: `${sessionId}-step-2` } },
      { type: 'context.append_loop_event', event: { type: 'content.part', turnId: 2, stepUuid: `${sessionId}-step-2`, uuid: `${sessionId}-frame-2`, part: { type: 'text', text: 'ok' } } },
      { type: 'turn.ended', turnId: 2, reason: 'completed', time: 2_100 },
    ];
    await writeFixtureFile(wirePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  }
  const core = {
    accessor: {
      get: (token: unknown) => {
        if (token === ISessionIndex) {
          return {
            get: async (id: string) => sessionIds.includes(id) ? { id, workspaceId: 'ws', updatedAt: 1 } : undefined,
          };
        }
        if (token === ISessionManager) {
          return {};
        }
        return undefined;
      },
    },
  } as unknown as Scope;
  const service = new TranscriptService({ homeDir: home, core });
  const signal = new AbortController().signal;
  try {
    for (const sessionId of sessionIds) {
      await service.readColdPageSnapshot(sessionId, 'main', (value) => value, signal, false, undefined, false, true, true);
      const hydrated = await service.readCanonicalEntity(sessionId, 'main', { kind: 'turn', id: 't1' }, signal) as TranscriptTurn | undefined;
      expect(hydrated?.turnId).toBe('t1');
      const report = service.memoryReport();
      expect(report.retainedTurnBytes).toBeLessThanOrEqual(8 << 20);
      expect(report.coldWindowBytes + report.retainedTurnBytes).toBeLessThanOrEqual(32 << 20);
    }
    expect(await service.readRetainedColdTurn('s1', 'main', 't1', signal)).toBeUndefined();
    expect(await service.readRetainedColdTurn('s4', 'main', 't1', signal)).toMatchObject({ turnId: 't1' });
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 60_000);

it('preserves a long blocked-hook assistant message (>512 bytes before origin) on a trimmed cold first-screen turn', async () => {
  const home = await mkdtemp(join(tmpdir(), 'kiki-transcript-long-hook-'));
  const wirePath = join(home, 'sessions', 'ws', 's-hook', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  const longReason = `policy denied: ${'X'.repeat(1200)} tail-marker`;
  const bigLoopPayload = 'L'.repeat(150_000);
  const records: object[] = [
    { type: 'metadata', protocol_version: '1.1', time: 1_000 },
    { type: 'turn.prompt', turnId: 1, promptId: 'p-1', input: [{ type: 'text', text: 'first turn' }], origin: { kind: 'user' }, time: 1_100 },
    { type: 'prompt.enqueued', promptId: 'p-blocked', message: [{ type: 'text', text: 'blocked follow-up' }], origin: { kind: 'user' }, mode: 'queue', queueIndex: 0, time: 1_150 },
    { type: 'prompt.completed', promptId: 'p-blocked', reason: 'blocked', time: 1_160 },
    {
      type: 'context.append_message',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: `<hook_result event="UserPromptSubmit">${longReason}</hook_result>` }],
        toolCalls: [],
        origin: { kind: 'hook_result', event: 'UserPromptSubmit', blocked: true },
      },
      time: 1_170,
    },
  ];
  for (let i = 1; i <= 14; i += 1) {
    records.push({
      type: 'context.append_loop_event',
      event: { type: 'step.begin', turnId: 1, step: i, uuid: `step-${i}` },
      time: 2_000 + i * 10,
    });
    records.push({
      type: 'context.append_loop_event',
      event: { type: 'tool.result', turnId: 1, stepUuid: `step-${i}`, uuid: `tr-${i}`, toolCallId: `call-${i}`, name: 'Read', output: bigLoopPayload, isError: false },
      time: 2_000 + i * 10 + 5,
    });
  }
  records.push({ type: 'turn.ended', turnId: 1, reason: 'completed', time: 5_000 });
  await writeFixtureFile(wirePath, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  const core = {
    accessor: {
      get: (token: unknown) => {
        if (token === ISessionIndex) {
          return { get: async (id: string) => id === 's-hook' ? { id, workspaceId: 'ws', updatedAt: 1 } : undefined };
        }
        if (token === ISessionManager) return {};
        return undefined;
      },
    },
  } as unknown as Scope;
  const service = new TranscriptService({ homeDir: home, core });
  try {
    const snapshot = await service.readColdPageSnapshot(
      's-hook',
      'main',
      (value) => value,
      new AbortController().signal,
      false,
      undefined,
      false,
      true,
      true,
    );
    const blocked = snapshot?.prompts.find((entry) => entry.promptId === 'p-blocked');
    expect(blocked?.status).toBe('blocked');
    expect(blocked?.error).toBe(longReason);
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 30_000);

it('shares one cursor-consistent evicted-tail baseline flight across concurrent callers and ref-counts aborts', async () => {
  const home = await mkdtemp(join(tmpdir(), 'kiki-transcript-evicted-flight-'));
  const wirePath = join(home, 'sessions', 'ws', 's-evicted', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  const wireLines = [
    JSON.stringify({ type: 'metadata', protocol_version: '1.1', time: 1_000 }),
    JSON.stringify({ type: 'turn.prompt', turnId: 1, promptId: 'p1', input: [{ type: 'text', text: 'old turn' }], origin: { kind: 'user' }, time: 1_100 }),
    JSON.stringify({ type: 'turn.ended', turnId: 1, reason: 'completed', time: 1_200 }),
    JSON.stringify({ type: 'turn.prompt', turnId: 2, promptId: 'p2', input: [{ type: 'text', text: 'evicted tail turn' }], origin: { kind: 'user' }, time: 1_300 }),
    JSON.stringify({ type: 'turn.ended', turnId: 2, reason: 'completed', time: 1_400 }),
  ];
  await writeFixtureFile(wirePath, `${wireLines.join('\n')}\n`);
  const bus = new EventEmitter();
  const agentAccessor = {
    get: (token: unknown) => {
      if (token === IEventBus) return { subscribe: (fn: (event: Event2) => void) => { bus.on('e', fn); return { dispose: () => bus.off('e', fn) }; } };
      if (token === IAgentLoopService) return { status: () => ({ state: 'idle' }) };
      if (token === IAgentActivityView) return { state: () => ({ turn: undefined }) };
      if (token === IAgentTaskService) return { list: () => [] };
      if (token === IAgentPromptService) return { list: () => ({ active: undefined, pending: [] }) };
      return undefined;
    },
  };
  const mainHandle = { id: 'main', accessor: agentAccessor };
  const sessionScope = {
    id: 's-evicted',
    workspaceId: 'ws',
    accessor: {
      get: (token: unknown) => {
        if (token === IAgentLifecycleService) {
          return {
            list: () => [mainHandle],
            get: (id: string) => id === 'main' ? mainHandle : undefined,
            onDidCreate: () => ({ dispose: () => {} }),
            onDidDispose: () => ({ dispose: () => {} }),
          };
        }
        if (token === ISessionMetadata) return { read: async () => ({ agents: {} }) };
        if (token === ISessionInteractionService) {
          return {
            listPending: () => [],
            onDidChangePending: () => ({ dispose: () => {} }),
            onDidResolve: () => ({ dispose: () => {} }),
          };
        }
        return undefined;
      },
    },
  };
  const core = {
    accessor: {
      get: (token: unknown) => {
        if (token === ISessionIndex) {
          return { get: async (id: string) => id === 's-evicted' ? { id, workspaceId: 'ws', updatedAt: 1 } : undefined };
        }
        if (token === ISessionLifecycleService) {
          return {
            get: (id: string) => id === 's-evicted' ? sessionScope : undefined,
            onDidClose: () => ({ dispose: () => {} }),
          };
        }
        if (token === ISessionManager) {
          return {
            get: (id: string) => id === 's-evicted' ? sessionScope : undefined,
            list: () => [sessionScope],
          };
        }
        return undefined;
      },
    },
  } as unknown as Scope;
  const service = new TranscriptService({ homeDir: home, core });
  try {
    const store = service.forSessionLive('s-evicted')!;
    await service.whenReady('s-evicted');
    const liveMain = store.getAgent('main')!;
    liveMain.releaseDurableTurns([liveMain.getTurn('t2')!], { tailTurns: 0, maxBytes: 1 });
    expect(liveMain.hasEvictedTail).toBe(true);

    const internal = service as unknown as {
      readScreenSnapshot: (...args: unknown[]) => Promise<AgentTranscriptSnapshot | undefined>;
    };
    const originalRead = internal.readScreenSnapshot.bind(service);
    let releaseRead!: () => void;
    let enteredRead!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRead = resolve; });
    const started = new Promise<void>((resolve) => { enteredRead = resolve; });
    let readCount = 0;
    vi.spyOn(internal, 'readScreenSnapshot').mockImplementation(async (...args: unknown[]) => {
      readCount += 1;
      enteredRead();
      await gate;
      return originalRead(...args);
    });

    const controller1 = new AbortController();
    const controller2 = new AbortController();
    const first = service.ensureAgentHistory('s-evicted', 'main', { tailFirst: true, signal: controller1.signal });
    const second = service.ensureAgentHistory('s-evicted', 'main', { tailFirst: true, signal: controller2.signal });
    await started;
    expect(readCount).toBe(1);

    controller1.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });

    releaseRead();
    const secondResult = await second;
    expect(readCount).toBe(1);
    expect(secondResult?.hasEvictedTail).toBe(false);
    expect(secondResult?.getItems().filter((item) => item.kind === 'turn').map((item) => item.turnId)).toEqual(['t1', 't2']);

    const thirdResult = await service.ensureAgentHistory('s-evicted', 'main', { tailFirst: true });
    expect(readCount).toBe(1);
    expect(thirdResult?.getItems().filter((item) => item.kind === 'turn').map((item) => item.turnId)).toEqual(['t1', 't2']);

    await appendFixtureFile(wirePath, `${JSON.stringify({ type: 'context.undo', count: 1, removedCount: 1, time: 1_500 })}\n`);
    bus.emit('e', { type: 'context.undo', count: 1, removedCount: 1, time: 1_500 });
    const afterUndoResult = await service.ensureAgentHistory('s-evicted', 'main', { tailFirst: true });
    expect(readCount).toBe(2);
    expect(afterUndoResult?.getItems().filter((item) => item.kind === 'turn').map((item) => item.turnId)).toEqual(['t1']);
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 30_000);

it('preserves running state for a live active turn in readProjectedColdTurn without retaining it in cold turn cache', async () => {
  const home = await mkdtemp(join(tmpdir(), 'kiki-transcript-live-cold-turn-'));
  const wirePath = join(home, 'sessions', 'ws', 's-running', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  const wireLines = [
    JSON.stringify({ type: 'metadata', protocol_version: '1.1', time: 1_000 }),
    JSON.stringify({ type: 'turn.prompt', turnId: 1, promptId: 'p1', input: [{ type: 'text', text: 'still running turn' }], origin: { kind: 'user' }, time: 1_100 }),
    JSON.stringify({ type: 'context.append_loop_event', event: { type: 'step.begin', turnId: 1, step: 1, uuid: 'step-1' }, time: 1_150 }),
  ];
  await writeFixtureFile(wirePath, `${wireLines.join('\n')}\n`);
  const agentAccessor = {
    get: (token: unknown) => {
      if (token === IEventBus) return { subscribe: () => ({ dispose: () => {} }) };
      if (token === IAgentLoopService) return { status: () => ({ state: 'running', activeTurnId: 1 }) };
      if (token === IAgentActivityView) return { state: () => ({ turn: { turnId: 1, step: 1 } }) };
      if (token === IAgentTaskService) return { list: () => [] };
      if (token === IAgentPromptService) return { list: () => ({ active: undefined, pending: [] }) };
      return undefined;
    },
  };
  const mainHandle = { id: 'main', accessor: agentAccessor };
  const sessionScope = {
    id: 's-running',
    workspaceId: 'ws',
    accessor: {
      get: (token: unknown) => {
        if (token === IAgentLifecycleService) {
          return {
            list: () => [mainHandle],
            get: (id: string) => id === 'main' ? mainHandle : undefined,
            onDidCreate: () => ({ dispose: () => {} }),
            onDidDispose: () => ({ dispose: () => {} }),
          };
        }
        if (token === ISessionMetadata) return { read: async () => ({ agents: {} }) };
        if (token === ISessionInteractionService) {
          return {
            listPending: () => [],
            onDidChangePending: () => ({ dispose: () => {} }),
            onDidResolve: () => ({ dispose: () => {} }),
          };
        }
        return undefined;
      },
    },
  };
  const core = {
    accessor: {
      get: (token: unknown) => {
        if (token === ISessionIndex) {
          return { get: async (id: string) => id === 's-running' ? { id, workspaceId: 'ws', updatedAt: 1 } : undefined };
        }
        if (token === ISessionLifecycleService) {
          return {
            get: (id: string) => id === 's-running' ? sessionScope : undefined,
            onDidClose: () => ({ dispose: () => {} }),
          };
        }
        if (token === ISessionManager) {
          return {
            get: (id: string) => id === 's-running' ? sessionScope : undefined,
            list: () => [sessionScope],
          };
        }
        return undefined;
      },
    },
  } as unknown as Scope;
  const service = new TranscriptService({ homeDir: home, core });
  try {
    service.forSessionLive('s-running');
    await service.whenReady('s-running');
    const projected = await service.readProjectedColdTurn('s-running', 'main', 't1', new AbortController().signal);
    expect(projected?.turnId).toBe('t1');
    expect(projected?.state).toBe('running');
    expect(service.memoryReport().retainedTurnBytes).toBe(0);
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 30_000);

it('logs a structured warning when wire prefix witness capture fails during shared evicted-tail snapshot without breaking reads', async () => {
  const home = await mkdtemp(join(tmpdir(), 'kiki-transcript-witness-warn-'));
  const wirePath = join(home, 'sessions', 'ws', 's-witness-warn', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  const wireLines = [
    JSON.stringify({ type: 'metadata', protocol_version: '1.1', time: 1_000 }),
    JSON.stringify({ type: 'turn.prompt', turnId: 1, promptId: 'p1', input: [{ type: 'text', text: 'first turn' }], origin: { kind: 'user' }, time: 1_100 }),
    JSON.stringify({ type: 'turn.ended', turnId: 1, reason: 'completed', time: 1_200 }),
    JSON.stringify({ type: 'turn.prompt', turnId: 2, promptId: 'p2', input: [{ type: 'text', text: 'second turn' }], origin: { kind: 'user' }, time: 1_300 }),
    JSON.stringify({ type: 'turn.ended', turnId: 2, reason: 'completed', time: 1_400 }),
  ];
  await writeFixtureFile(wirePath, `${wireLines.join('\n')}\n`);
  const bus = new EventEmitter();
  const agentAccessor = {
    get: (token: unknown) => {
      if (token === IEventBus) return { subscribe: (fn: (event: Event2) => void) => { bus.on('e', fn); return { dispose: () => bus.off('e', fn) }; } };
      if (token === IAgentLoopService) return { status: () => ({ state: 'idle' }) };
      if (token === IAgentActivityView) return { state: () => ({ turn: undefined }) };
      if (token === IAgentTaskService) return { list: () => [] };
      if (token === IAgentPromptService) return { list: () => ({ active: undefined, pending: [] }) };
      return undefined;
    },
  };
  const mainHandle = { id: 'main', accessor: agentAccessor };
  const sessionScope = {
    id: 's-witness-warn',
    workspaceId: 'ws',
    accessor: {
      get: (token: unknown) => {
        if (token === IAgentLifecycleService) {
          return {
            list: () => [mainHandle],
            get: (id: string) => id === 'main' ? mainHandle : undefined,
            onDidCreate: () => ({ dispose: () => {} }),
            onDidDispose: () => ({ dispose: () => {} }),
          };
        }
        if (token === ISessionMetadata) return { read: async () => ({ agents: {} }) };
        if (token === ISessionInteractionService) {
          return {
            listPending: () => [],
            onDidChangePending: () => ({ dispose: () => {} }),
            onDidResolve: () => ({ dispose: () => {} }),
          };
        }
        return undefined;
      },
    },
  };
  const core = {
    accessor: {
      get: (token: unknown) => {
        if (token === ISessionIndex) {
          return { get: async (id: string) => id === 's-witness-warn' ? { id, workspaceId: 'ws', updatedAt: 1 } : undefined };
        }
        if (token === ISessionLifecycleService) {
          return {
            get: (id: string) => id === 's-witness-warn' ? sessionScope : undefined,
            onDidClose: () => ({ dispose: () => {} }),
          };
        }
        if (token === ISessionManager) {
          return {
            get: (id: string) => id === 's-witness-warn' ? sessionScope : undefined,
            list: () => [sessionScope],
          };
        }
        return undefined;
      },
    },
  } as unknown as Scope;
  const rawLines: string[] = [];
  const { pino } = await import('pino');
  const logger = pino(
    { level: 'warn', base: { name: 'kimi-server-v2' } },
    { write: (chunk: string) => { rawLines.push(chunk); } },
  );
  const service = new TranscriptService({
    homeDir: home,
    core,
    logger,
  });
  try {
    const store = service.forSessionLive('s-witness-warn')!;
    await service.whenReady('s-witness-warn');
    const liveMain = store.getAgent('main')!;
    liveMain.releaseDurableTurns([liveMain.getTurn('t2')!], { tailTurns: 0, maxBytes: 1 });
    expect(liveMain.hasEvictedTail).toBe(true);

    const corruptManifestPath = `${wirePath}.segments.json`;
    await writeFile(corruptManifestPath, '{corrupt-json');

    const internal = service as unknown as {
      readScreenSnapshot: (...args: unknown[]) => Promise<AgentTranscriptSnapshot | undefined>;
    };
    const originalRead = internal.readScreenSnapshot.bind(service);
    vi.spyOn(internal, 'readScreenSnapshot').mockImplementation(async (...args: unknown[]) => {
      await rm(corruptManifestPath, { force: true });
      const snapshot = await originalRead(...args);
      await writeFile(corruptManifestPath, '{corrupt-json');
      return snapshot;
    });

    const recovered = await service.ensureAgentHistory('s-witness-warn', 'main', { tailFirst: true });
    expect(recovered?.getItems().filter((item) => item.kind === 'turn').map((item) => item.turnId)).toEqual(['t1', 't2']);

    const joinedOutput = rawLines.join('\n');
    expect(joinedOutput).not.toContain(home);
    expect(joinedOutput).not.toContain('wire.jsonl');
    const parsedLogs = rawLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsedLogs).toContainEqual(expect.objectContaining({
      sessionId: 's-witness-warn',
      agentId: 'main',
      phase: 'before_snapshot',
      errorName: 'StorageError',
      errorCode: 'storage.corrupted',
      errorReason: 'manifest',
      msg: 'transcript: failed to capture wire prefix witness before shared tail snapshot',
    }));
    expect(parsedLogs).toContainEqual(expect.objectContaining({
      sessionId: 's-witness-warn',
      agentId: 'main',
      phase: 'after_snapshot',
      errorName: 'StorageError',
      errorCode: 'storage.corrupted',
      errorReason: 'manifest',
      msg: 'transcript: failed to capture wire prefix witness after shared tail snapshot',
    }));
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 30_000);

function createLiveCompactionTestCore(sessionId: string, state: {
  compacting: boolean;
  queuedManualCompaction: boolean;
  sessionLive: boolean;
  runningBeginTime?: number;
  queuedManualBeginTime?: number;
}) {
  const bus = new EventEmitter();
  const closeHandlers = new Set<(event: { sessionId: string }) => void>();
  const agentAccessor = {
    get: (token: unknown) => {
      if (token === IEventBus) {
        return {
          subscribe: (fn: (event: Event2) => void) => {
            bus.on('e', fn);
            return { dispose: () => bus.off('e', fn) };
          },
        };
      }
      if (token === IAgentLoopService) return { status: () => ({ state: 'idle' }) };
      if (token === IAgentActivityView) return { state: () => ({ turn: undefined }) };
      if (token === IAgentTaskService) return { list: () => [] };
      if (token === IAgentPromptService) return { list: () => ({ active: undefined, pending: [] }) };
      if (token === IAgentFullCompactionService) {
        return {
          get compacting() { return state.compacting ? { beginTime: state.runningBeginTime } : null; },
          get queuedManualCompaction() { return state.queuedManualCompaction; },
          get queuedManualBeginTime() { return state.queuedManualCompaction ? state.queuedManualBeginTime : undefined; },
          isCompacting: () => state.compacting,
        };
      }
      return undefined;
    },
  };
  const mainHandle = { id: 'main', accessor: agentAccessor };
  const sessionScope = {
    id: sessionId,
    workspaceId: 'ws',
    accessor: {
      get: (token: unknown) => {
        if (token === IAgentLifecycleService) {
          return {
            list: () => [mainHandle],
            get: (id: string) => id === 'main' ? mainHandle : undefined,
            onDidCreate: () => ({ dispose: () => {} }),
            onDidDispose: () => ({ dispose: () => {} }),
          };
        }
        if (token === ISessionMetadata) return { ready: Promise.resolve(), snapshot: () => ({ agents: {} }), read: async () => ({ agents: {} }) };
        if (token === ISessionInteractionService) {
          return {
            listPending: () => [],
            onDidChangePending: () => ({ dispose: () => {} }),
            onDidResolve: () => ({ dispose: () => {} }),
          };
        }
        return undefined;
      },
    },
  };
  const sessionLifecycle = {
    get: (id: string) => state.sessionLive && id === sessionId ? sessionScope : undefined,
    onDidCloseSession: (cb: (event: { sessionId: string }) => void) => {
      closeHandlers.add(cb);
      return { dispose: () => closeHandlers.delete(cb) };
    },
    onDidArchiveSession: () => ({ dispose: () => {} }),
  };
  const core: Scope = Object.assign(Object.create(null), {
    accessor: {
      get: (token: unknown) => {
        if (token === ISessionIndex) {
          return { get: async (id: string) => id === sessionId ? { id, workspaceId: 'ws', updatedAt: 1 } : undefined };
        }
        if (token === ISessionLifecycleService) return sessionLifecycle;
        if (token === ISessionManager) {
          return {
            get: (id: string) => state.sessionLive && id === sessionId ? sessionScope : undefined,
            list: () => state.sessionLive ? [sessionScope] : [],
          };
        }
        if (token === IWorkspaceInstanceManager) {
          return {
            list: () => [{ program: { accessor: { get: (t: unknown) => t === ISessionLifecycleService ? sessionLifecycle : undefined } } }],
            onDidChange: () => ({ dispose: () => {} }),
          };
        }
        return undefined;
      },
    },
  });
  return {
    core,
    bus,
    closeSession: () => {
      state.sessionLive = false;
      for (const cb of closeHandlers) cb({ sessionId });
    },
  };
}

it('preserves live in-flight compaction across replay, tail, full-snapshot, and page reads without poisoning cold caches', async () => {
  const home = await mkdtemp(join(tmpdir(), 'kiki-transcript-live-compaction-'));
  const wirePath = join(home, 'sessions', 'ws', 's-compact', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  const padText = 'x'.repeat(260_000);
  const beginEvent = new FullCompactionBegin({ source: 'auto' }, 50_000);
  const wireLines = [
    JSON.stringify({ type: 'metadata', protocol_version: '1.1', time: 1_000 }),
    ...Array.from({ length: 5 }, (_, index) => [
      JSON.stringify({ type: 'turn.prompt', turnId: index + 1, promptId: `p${index + 1}`, input: [{ type: 'text', text: `turn ${index + 1} ${padText}` }], origin: { kind: 'user' }, time: 10_000 + index * 1_000 }),
      JSON.stringify({ type: 'turn.ended', turnId: index + 1, reason: 'completed', time: 10_500 + index * 1_000 }),
    ]).flat(),
    JSON.stringify(beginEvent.serialize()),
  ];
  await writeFile(wirePath, `${wireLines.join('\n')}\n`);

  const state = { compacting: true, queuedManualCompaction: false, sessionLive: true, runningBeginTime: 50_000 };
  const { core, bus, closeSession } = createLiveCompactionTestCore('s-compact', state);
  const compactionMarkers = (items: readonly { kind: string; marker?: string; markerId?: string; payload?: unknown }[]) =>
    items.filter((item) => item.kind === 'marker' && item.marker === 'compaction');

  const service = new TranscriptService({ homeDir: home, core });
  try {
    const dispatchedCompactionPhases: unknown[] = [];
    const store = service.forSessionLive('s-compact', { tailFirst: true })!;
    service.onSessionOps('s-compact', ({ ops }) => {
      for (const op of ops) {
        if (op.op === 'marker.upsert' && op.item.marker === 'compaction') {
          dispatchedCompactionPhases.push((op.item.payload as { phase?: unknown } | undefined)?.phase);
        }
      }
    });
    const established = await service.ensureAgentHistory('s-compact', 'main', { tailFirst: true });
    expect(established).toBeDefined();
    expect(dispatchedCompactionPhases).not.toContain('interrupted');
    expect(compactionMarkers(established!.getItems())).toEqual([
      expect.objectContaining({
        markerId: 'wire:v2:compaction:t50000',
        payload: expect.objectContaining({ phase: 'running', source: 'auto' }),
      }),
    ]);

    const liveMain = store.getAgent('main')!;
    const turn5 = liveMain.getTurn('t5');
    if (turn5 !== undefined) {
      liveMain.releaseDurableTurns([turn5], { tailTurns: 0, maxBytes: 1 });
    }
    expect(liveMain.hasEvictedTail).toBe(true);

    const sharedTail = await service.ensureAgentHistory('s-compact', 'main', { tailFirst: true });
    expect(compactionMarkers(sharedTail!.getItems())).toEqual([
      expect.objectContaining({
        markerId: 'wire:v2:compaction:t50000',
        payload: expect.objectContaining({ phase: 'running', source: 'auto' }),
      }),
    ]);

    const freshReset = await resolveFreshTailResetBaseline(service, 's-compact', 'main', liveMain);
    expect(compactionMarkers(freshReset.transcript.getItems())).toEqual([
      expect.objectContaining({
        markerId: 'wire:v2:compaction:t50000',
        payload: expect.objectContaining({ phase: 'running', source: 'auto' }),
      }),
    ]);

    const fullSnapshot = await service.readFullAgentSnapshot('s-compact', 'main', liveMain);
    expect(compactionMarkers(fullSnapshot!.items)).toEqual([
      expect.objectContaining({
        markerId: 'wire:v2:compaction:t50000',
        payload: expect.objectContaining({ phase: 'running', source: 'auto' }),
      }),
    ]);

    const livePage = await readSessionViewTranscriptPage(service, 's-compact', { agentId: 'main', pageSize: 20 });
    expect(compactionMarkers(livePage!.items)).toEqual([
      expect.objectContaining({
        markerId: 'wire:v2:compaction:t50000',
        payload: expect.objectContaining({ phase: 'running', source: 'auto' }),
      }),
    ]);

    await service.reconcileAfterRewrite('s-compact', 'main');
    expect(compactionMarkers(store.getAgent('main')!.getItems())).toEqual([
      expect.objectContaining({
        markerId: 'wire:v2:compaction:t50000',
        payload: expect.objectContaining({ phase: 'running', source: 'auto' }),
      }),
    ]);

    const applyEvent = new ContextApplyCompaction(
      { strategy: 'summarize', summary: 'auto compacted summary', compactedCount: 4, tokensBefore: 120000, tokensAfter: 18000 },
      55_000,
    );
    const completeEvent = new FullCompactionComplete({}, 55_001);
    state.compacting = false;
    bus.emit('e', applyEvent);
    bus.emit('e', completeEvent);
    expect(compactionMarkers(store.getAgent('main')!.getItems())).toEqual([
      expect.objectContaining({
        markerId: 'wire:v2:compaction:t50000',
        payload: expect.objectContaining({ phase: 'completed', summary: 'auto compacted summary', source: 'auto' }),
      }),
    ]);

    const liveAfterComplete = store.getAgent('main')!;
    const turn5After = liveAfterComplete.getTurn('t5');
    if (turn5After !== undefined) {
      liveAfterComplete.releaseDurableTurns([turn5After], { tailTurns: 0, maxBytes: 1 });
    }
    const freshAfterComplete = await resolveFreshTailResetBaseline(service, 's-compact', 'main', liveAfterComplete);
    expect(compactionMarkers(freshAfterComplete.transcript.getItems())).toEqual([
      expect.objectContaining({
        markerId: 'wire:v2:compaction:t50000',
        payload: expect.objectContaining({ phase: 'completed', summary: 'auto compacted summary' }),
      }),
    ]);

    closeSession();

    const coldSnapshot = await service.readColdSnapshot('s-compact', 'main');
    expect(compactionMarkers(coldSnapshot!.items)).toEqual([
      expect.objectContaining({
        markerId: 'wire:v2:compaction:t50000',
        payload: expect.objectContaining({ phase: 'interrupted', source: 'auto' }),
      }),
    ]);

    const coldPage = await readSessionViewTranscriptPage(service, 's-compact', { agentId: 'main', pageSize: 20 });
    expect(compactionMarkers(coldPage!.items)).toEqual([
      expect.objectContaining({
        markerId: 'wire:v2:compaction:t50000',
        payload: expect.objectContaining({ phase: 'interrupted', source: 'auto' }),
      }),
    ]);
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 30_000);

it('preserves live compaction during backfillAgent and queued manual compaction without transient interrupted ops', async () => {
  const home = await mkdtemp(join(tmpdir(), 'kiki-transcript-live-backfill-compact-'));
  const wirePath = join(home, 'sessions', 'ws', 's-backfill', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  const wireLines = [
    JSON.stringify({ type: 'metadata', protocol_version: '1.1', time: 1_000 }),
    JSON.stringify({ type: 'full_compaction.begin', source: 'auto', time: 2_000 }),
    JSON.stringify({ type: 'full_compaction.begin', source: 'manual', queued: true, time: 3_000 }),
  ];
  await writeFile(wirePath, `${wireLines.join('\n')}\n`);

  const state = { compacting: true, queuedManualCompaction: true, sessionLive: true, runningBeginTime: 2_000, queuedManualBeginTime: 3_000 };
  const { core, closeSession } = createLiveCompactionTestCore('s-backfill', state);

  const service = new TranscriptService({ homeDir: home, core });
  try {
    const dispatchedPhases: unknown[] = [];
    const store = service.forSessionLive('s-backfill')!;
    service.onSessionOps('s-backfill', ({ ops }) => {
      for (const op of ops) {
        if (op.op === 'marker.upsert' && op.item.marker === 'compaction') {
          dispatchedPhases.push((op.item.payload as { phase?: unknown } | undefined)?.phase);
        }
      }
    });
    await service.whenReady('s-backfill');
    expect(dispatchedPhases).not.toContain('interrupted');
    expect(store.getAgent('main')!.getItems()).toEqual([
      expect.objectContaining({ markerId: 'wire:v2:compaction:t2000', payload: expect.objectContaining({ phase: 'running', source: 'auto' }) }),
      expect.objectContaining({ markerId: 'wire:v2:compaction:t3000', payload: expect.objectContaining({ phase: 'queued', source: 'manual' }) }),
    ]);

    state.compacting = false;
    state.queuedManualCompaction = false;
    closeSession();

    const cold = await service.readColdSnapshot('s-backfill', 'main');
    expect(cold!.items).toEqual([
      expect.objectContaining({ markerId: 'wire:v2:compaction:t2000', payload: expect.objectContaining({ phase: 'interrupted', source: 'auto' }) }),
      expect.objectContaining({ markerId: 'wire:v2:compaction:t3000', payload: expect.objectContaining({ phase: 'interrupted', source: 'manual' }) }),
    ]);
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 30_000);

it('recomputes unfinished compaction metadata when extending an older cold window and matches preservation by beginTime', async () => {
  const home = await mkdtemp(join(tmpdir(), 'kiki-transcript-extend-compaction-'));
  const wirePath = join(home, 'sessions', 'ws', 's-extend-compact', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  const padText = 'y'.repeat(60_000);
  const wireLines = [
    JSON.stringify({ type: 'metadata', protocol_version: '1.1', time: 1_000 }),
    JSON.stringify({ type: 'full_compaction.begin', source: 'manual', queued: true, time: 2_000 }),
    ...Array.from({ length: 26 }, (_, index) => [
      JSON.stringify({ type: 'turn.prompt', turnId: index + 1, promptId: `p${index + 1}`, input: [{ type: 'text', text: `turn ${index + 1} ${padText}` }], origin: { kind: 'user' }, time: 10_000 + index * 1_000 }),
      JSON.stringify({ type: 'turn.ended', turnId: index + 1, reason: 'completed', time: 10_500 + index * 1_000 }),
    ]).flat(),
  ];
  await writeFile(wirePath, `${wireLines.join('\n')}\n`);

  const state = {
    compacting: false,
    queuedManualCompaction: true,
    queuedManualBeginTime: 2_000,
    sessionLive: true,
  };
  const { core, closeSession } = createLiveCompactionTestCore('s-extend-compact', state);
  const compactionMarkers = (items: readonly { kind: string; marker?: string; markerId?: string; payload?: unknown }[]) =>
    items.filter((item) => item.kind === 'marker' && item.marker === 'compaction');

  const service = new TranscriptService({ homeDir: home, core });
  try {
    service.forSessionLive('s-extend-compact', { tailFirst: true });
    await service.ensureAgentHistory('s-extend-compact', 'main', { tailFirst: true });

    const initialTail = await service.readColdPageSnapshot(
      's-extend-compact',
      'main',
      (snapshot) => snapshot,
      undefined,
      false,
      undefined,
      false,
      true,
    );
    expect(initialTail!.hasMoreOlder).toBe(true);
    expect(compactionMarkers(initialTail!.items)).toEqual([]);

    let extendedLive = initialTail!;
    for (let step = 0; step < 6 && extendedLive.hasMoreOlder === true; step += 1) {
      extendedLive = (await service.readColdPageSnapshot(
        's-extend-compact',
        'main',
        (snapshot) => snapshot,
        undefined,
        true,
        1 << 20,
        true,
        true,
      ))!;
    }
    expect(compactionMarkers(extendedLive.items)).toEqual([
      expect.objectContaining({
        markerId: 'wire:v2:compaction:t2000',
        payload: expect.objectContaining({ phase: 'queued', source: 'manual' }),
      }),
    ]);

    state.queuedManualBeginTime = 99_000;
    const mismatchedLive = await service.readColdPageSnapshot(
      's-extend-compact',
      'main',
      (snapshot) => snapshot,
      undefined,
      false,
      undefined,
      true,
      true,
    );
    expect(compactionMarkers(mismatchedLive!.items)).toEqual([
      expect.objectContaining({
        markerId: 'wire:v2:compaction:t2000',
        payload: expect.objectContaining({ phase: 'interrupted', source: 'manual' }),
      }),
    ]);

    state.queuedManualCompaction = false;
    closeSession();

    const extendedCold = await service.readColdPageSnapshot(
      's-extend-compact',
      'main',
      (snapshot) => snapshot,
      undefined,
      false,
      undefined,
      true,
      true,
    );
    expect(compactionMarkers(extendedCold!.items)).toEqual([
      expect.objectContaining({
        markerId: 'wire:v2:compaction:t2000',
        payload: expect.objectContaining({ phase: 'interrupted', source: 'manual' }),
      }),
    ]);
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 30_000);

it('retains start-of-read compaction beginTime across a rollover to a newer compaction during readColdSnapshot', async () => {
  const home = await mkdtemp(join(tmpdir(), 'kiki-transcript-rollover-compaction-'));
  const wirePath = join(home, 'sessions', 'ws', 's-rollover-compact', 'agents', 'main', 'wire.jsonl');
  await mkdir(dirname(wirePath), { recursive: true });
  await writeFile(
    wirePath,
    `${[
      JSON.stringify({ type: 'metadata', protocol_version: '1.1', time: 1_000 }),
      JSON.stringify({ type: 'full_compaction.begin', source: 'auto', time: 2_000 }),
    ].join('\n')}\n`,
  );

  let compactingReads = 0;
  const state = {
    compacting: true,
    queuedManualCompaction: false,
    sessionLive: true,
    get runningBeginTime(): number {
      compactingReads += 1;
      return compactingReads <= 1 ? 2_000 : 9_000;
    },
  };
  const { core } = createLiveCompactionTestCore('s-rollover-compact', state);
  const service = new TranscriptService({ homeDir: home, core });
  try {
    const snap = await service.readColdSnapshot('s-rollover-compact', 'main');
    expect(compactingReads).toBeGreaterThanOrEqual(2);
    expect(snap!.items).toEqual([
      expect.objectContaining({
        markerId: 'wire:v2:compaction:t2000',
        payload: expect.objectContaining({ phase: 'running', source: 'auto' }),
      }),
    ]);
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 30_000);

it('populates branchStartOrdinal on >1 MiB fresh branch cold first-screen without shifting pagination or leaking inherited turns', async () => {
  const home = await mkdtemp(join(tmpdir(), 'kiki-transcript-branch-first-screen-'));
  const sessionId = 's-branch-large';
  const sessionDir = join(home, 'sessions', 'ws', sessionId);
  const freshWire = join(sessionDir, 'agents', 'branch-fresh', 'wire.jsonl');
  const inheritedWire = join(sessionDir, 'agents', 'branch-inherited', 'wire.jsonl');
  const subagentWire = join(sessionDir, 'agents', 'sub-plain', 'wire.jsonl');
  await mkdir(dirname(freshWire), { recursive: true });
  await mkdir(dirname(inheritedWire), { recursive: true });
  await mkdir(dirname(subagentWire), { recursive: true });
  await writeFile(
    join(sessionDir, 'state.json'),
    JSON.stringify({
      id: sessionId,
      workspaceId: 'ws',
      createdAt: 1_000,
      updatedAt: 2_000,
      agents: {
        'branch-fresh': { id: 'branch-fresh', labels: { branch: 'true' } },
        'branch-inherited': { id: 'branch-inherited', labels: { branch: 'true' } },
        'sub-plain': { id: 'sub-plain', labels: {} },
      },
    }),
  );

  const payload = 'a'.repeat(48 * 1024);
  const turnLines = (turnId: number) => [
    JSON.stringify({
      type: 'turn.prompt',
      turnId,
      promptId: `p-${turnId}`,
      input: [{ type: 'text', text: `local-${turnId}` }],
      origin: { kind: 'user' },
      time: 10_000 + turnId * 10,
    }),
    JSON.stringify({
      type: 'context.append_message',
      message: {
        id: `m-${turnId}`,
        role: 'assistant',
        content: [{ type: 'text', text: payload }],
        toolCalls: [],
        source: { turnId },
      },
      time: 10_000 + turnId * 10 + 1,
    }),
    JSON.stringify({ type: 'turn.ended', turnId, reason: 'completed', time: 10_000 + turnId * 10 + 2 }),
  ];

  const freshRecords = [
    JSON.stringify({ type: 'metadata', protocol_version: '1.1', time: 1_000 }),
    JSON.stringify({
      type: 'context.append_message',
      message: { role: 'user', content: [{ type: 'text', text: 'Fresh seed summary' }], toolCalls: [], origin: { kind: 'compaction_summary' }, inheritedSeed: true },
      time: 1_100,
    }),
    JSON.stringify({ type: 'branch.base', version: 1, parentAgentId: 'main', seed: 'fresh', inheritedCount: 1, time: 1_200 }),
    ...Array.from({ length: 26 }, (_, i) => turnLines(i)).flat(),
  ].join('\n') + '\n';
  await writeFile(freshWire, freshRecords);
  expect(Buffer.byteLength(freshRecords)).toBeGreaterThan(1 << 20);

  const inheritedRecords = [
    JSON.stringify({ type: 'metadata', protocol_version: '1.1', time: 1_000 }),
    ...turnLines(0),
    JSON.stringify({ type: 'branch.base', version: 1, parentAgentId: 'main', seed: 'verbatim', inheritedCount: 2, time: 1_500 }),
    ...Array.from({ length: 26 }, (_, i) => turnLines(i + 1)).flat(),
  ].join('\n') + '\n';
  await writeFile(inheritedWire, inheritedRecords);
  expect(Buffer.byteLength(inheritedRecords)).toBeGreaterThan(1 << 20);

  const plainRecords = [
    JSON.stringify({ type: 'metadata', protocol_version: '1.1', time: 1_000 }),
    ...Array.from({ length: 26 }, (_, i) => turnLines(i)).flat(),
  ].join('\n') + '\n';
  await writeFile(subagentWire, plainRecords);

  const service = new TranscriptService({ homeDir: home, core: coldCore() });
  try {
    const freshSnap = await service.readColdPageSnapshot(sessionId, 'branch-fresh', (value) => value, undefined, false, undefined, false, true, true);
    const freshTurns = freshSnap!.items.filter((item) => item.kind === 'turn');
    expect(freshTurns).toHaveLength(20);
    expect(freshSnap!.hasMoreOlder).toBe(true);
    expect(freshSnap!.meta.branchStartOrdinal).toBe(0);
    expect(freshTurns.every((turn) => turn.ordinal >= freshSnap!.meta.branchStartOrdinal!)).toBe(true);
    const boundary = await service.coldWindowBoundary(sessionId, 'branch-fresh');
    expect(boundary?.start).toBeGreaterThan(0);

    const inheritedSnap = await service.readColdPageSnapshot(sessionId, 'branch-inherited', (value) => value, undefined, false, undefined, false, true, true);
    const inheritedTurns = inheritedSnap!.items.filter((item) => item.kind === 'turn');
    expect(inheritedTurns).toHaveLength(20);
    expect(inheritedSnap!.hasMoreOlder).toBe(true);
    expect(inheritedSnap!.meta.branchStartOrdinal).toBe(1);
    expect(inheritedTurns.every((turn) => turn.ordinal >= inheritedSnap!.meta.branchStartOrdinal!)).toBe(true);
    expect(0 < inheritedSnap!.meta.branchStartOrdinal!).toBe(true);

    const plainSnap = await service.readColdPageSnapshot(sessionId, 'sub-plain', (value) => value, undefined, false, undefined, false, true, true);
    expect(plainSnap!.items.filter((item) => item.kind === 'turn')).toHaveLength(20);
    expect(plainSnap!.meta.branchStartOrdinal).toBeUndefined();
  } finally {
    service.dispose();
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 30_000);
