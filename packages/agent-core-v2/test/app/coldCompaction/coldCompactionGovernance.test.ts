import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolve as normalizePath } from 'pathe';
import { afterEach, describe, expect, it } from 'vitest';

import { Emitter } from '#/_base/event';
import type { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { ColdCompactionService } from '#/app/coldCompaction/coldCompactionService';
import type { ICpuWorkerService } from '#/app/cpuWorker/cpuWorkerService';
import type { CpuRequestOptions } from '#/app/cpuWorker/host';
import { createCpuPool } from '#/app/cpuWorker/runtime';
import type { ISessionIndex, SessionSummary } from '#/app/sessionIndex/sessionIndex';
import type { ISessionManager } from '#/app/sessionManager/sessionManager';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { closeSparseFileWorker } from '#/persistence/backends/node-fs/sparseFile';
import { readPersistedAgentCheckpoint } from '#/session/persistedAgentCheckpoint';
import {
  COLD_CHECKPOINT_ARCHIVE_ZST_KEY,
  COLD_CHECKPOINT_PROJECTION_KEY,
  REPLAY_CHECKPOINT_PRIMARY_KEY,
  REPLAY_CHECKPOINT_SUBSCOPE,
  rehydrateColdReplayCheckpoint,
  slimColdReplayCheckpoint,
} from '#/session/replayCheckpointArchive';
import { REPLAY_ABI_VERSION } from '#/state/eventDispatcherService';
import { encodeReplayCheckpointGraph } from '#/state/replayCheckpointCodec';
import { AGENT_WIRE_RECORD_KEY } from '#/wire/record';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface RecordedCpuCall {
  readonly operation: Record<string, unknown>;
  readonly options?: CpuRequestOptions;
}

function createTrackedCpuWorkers(): {
  readonly workers: ICpuWorkerService;
  readonly calls: RecordedCpuCall[];
  readonly close: () => Promise<void>;
} {
  const pool = createCpuPool({ maxWorkers: 2, warmWorkers: 1 });
  const calls: RecordedCpuCall[] = [];
  const workers: ICpuWorkerService = {
    _serviceBrand: undefined,
    request<T>(operation: unknown, options?: CpuRequestOptions): Promise<T> {
      calls.push({ operation: operation as Record<string, unknown>, options });
      return pool.request<T>(operation, options);
    },
  };
  return {
    workers,
    calls,
    close: () => pool.close(),
  };
}

function createValidSqliteDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO docs (body) VALUES (\'ok\');');
  db.close();
}

async function writeAgentWithCheckpoint(
  agentDir: string,
  mtimeMs: number,
  options: { readonly largeWire?: boolean; readonly messageCount?: number; readonly messageBytes?: number } = {},
): Promise<{ readonly originalSha256: string; readonly originalBytes: number; readonly wireBytes: Buffer; readonly wireMtimeMs: number }> {
  const ckptDir = join(agentDir, REPLAY_CHECKPOINT_SUBSCOPE);
  await mkdir(ckptDir, { recursive: true });
  const wireBytes = options.largeWire
    ? Buffer.from(
        Array.from({ length: 120 }, (_, i) => `${JSON.stringify({ type: 'note', id: `w-${i}`, text: 'COMPACT_WIRE_'.repeat(180) })}\n`).join(''),
        'utf8',
      )
    : Buffer.from(`${JSON.stringify({ type: 'metadata', time: 1 })}\n`, 'utf8');
  const wirePath = join(agentDir, AGENT_WIRE_RECORD_KEY);
  await writeFile(wirePath, wireBytes);
  await writeFile(join(agentDir, `${AGENT_WIRE_RECORD_KEY}.generation`), Buffer.from('gen-1'));
  const stamped = new Date(mtimeMs);
  await utimes(wirePath, stamped, stamped);
  const wireStat = await stat(wirePath);

  const messageCount = options.messageCount ?? 100;
  const messageBytes = options.messageBytes ?? 2048;
  const largeContext = {
    messages: Array.from({ length: messageCount }, (_, i) => ({
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: `cold leaf checkpoint block ${i} ${(i.toString(36).padStart(4, '0') + 'k'.repeat(60)).repeat(Math.max(1, Math.ceil(messageBytes / 64))).slice(0, messageBytes)}`,
        },
      ],
    })),
  };
  const graph = encodeReplayCheckpointGraph({
    states: [
      { name: 'profile.current', value: { profileName: 'research', model: 'stub' }, meta: { nextPatch: 1 } },
      { name: 'profile.activeTools', value: ['Read', 'Grep'], meta: { nextPatch: 1 } },
      { name: 'turn.state', value: { count: 3 }, meta: { nextPatch: 1 } },
      { name: 'context.memory', value: largeContext, meta: { nextPatch: 100 } },
    ],
  });
  const headHash = createHash('sha256')
    .update(wireBytes.subarray(0, Math.min(wireBytes.byteLength, 64 * 1024)))
    .digest('hex')
    .slice(0, 32);
  const envelope = {
    format: 1 as const,
    replayAbi: REPLAY_ABI_VERSION,
    wire: {
      size: wireBytes.byteLength,
      mtimeMs: wireStat.mtimeMs,
      headHash,
      prefixSha256: wireBytes.byteLength < 64 * 1024 ? createHash('sha256').update(wireBytes).digest('hex') : undefined,
      boundarySha256:
        wireBytes.byteLength >= 64 * 1024
          ? createHash('sha256')
              .update(wireBytes.subarray(Math.max(0, wireBytes.byteLength - 4096)))
              .digest('hex')
          : undefined,
      storeGeneration: 'gen-1',
    },
    stateNames: ['profile.current', 'profile.activeTools', 'turn.state', 'context.memory'],
    graph,
  };
  const raw = Buffer.from(JSON.stringify(envelope), 'utf8');
  const primaryPath = join(ckptDir, REPLAY_CHECKPOINT_PRIMARY_KEY);
  await writeFile(primaryPath, raw);
  await utimes(primaryPath, stamped, stamped);
  return {
    originalSha256: createHash('sha256').update(raw).digest('hex'),
    originalBytes: raw.byteLength,
    wireBytes,
    wireMtimeMs: wireStat.mtimeMs,
  };
}

afterEach(async () => {
  closeSparseFileWorker();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('ColdCompactionService automated checkpoint slimming and retired-root quarantine', () => {
  it('distinguishes an unreadable primary from an absent checkpoint', async () => {
    const agentDir = await makeTempDir('kiki-cc-unreadable-');
    const slim = () => slimColdReplayCheckpoint(agentDir, new Set(['turn.state']), REPLAY_ABI_VERSION);
    await expect(slim()).resolves.toMatchObject({ status: 'skipped', reason: 'primary_checkpoint_missing' });
    const primary = join(agentDir, REPLAY_CHECKPOINT_SUBSCOPE, REPLAY_CHECKPOINT_PRIMARY_KEY);
    await mkdir(primary, { recursive: true });
    await expect(slim()).rejects.toMatchObject({ code: 'EISDIR' });
    await rm(primary, { recursive: true });
    await writeAgentWithCheckpoint(agentDir, Date.now());
    await expect(slim()).resolves.toMatchObject({ status: 'slimmed' });
  });

  it('auto-slims leaf subagent checkpoints once they reach min age even after wire compaction already ran earlier, and rehydrates byte-identically', async () => {
    const homeDir = await makeTempDir('kiki-cc-age-');
    const storage = new FileStorageService(homeDir);
    const docs = new JsonAtomicDocumentStore(storage);
    const cpu = createTrackedCpuWorkers();
    let service: ColdCompactionService | undefined;
    try {
      const wsId = 'wd_cc';
      const sessionId = 'sess_wire_first';
      const sessionScope = `sessions/${wsId}/${sessionId}`;
      const sessionDir = join(homeDir, sessionScope);
      const now = Date.now();
      const day1Mtime = now - 2 * 86_400_000;
      const leafDir = join(sessionDir, 'agents', 'leaf-1');
      const seeded = await writeAgentWithCheckpoint(leafDir, day1Mtime, { largeWire: true });
      await writeFile(
        join(sessionDir, 'state.json'),
        JSON.stringify({
          id: sessionId,
          workspaceId: wsId,
          archived: false,
          private: false,
          createdAt: day1Mtime,
          updatedAt: day1Mtime,
          agents: {
            main: { type: 'main' },
            'leaf-1': {
              type: 'sub',
              status: 'completed',
              taskId: 'task-1',
              delegator: { kind: 'agent', agentId: 'main' },
            },
          },
        }),
        'utf8',
      );

      const summaries: SessionSummary[] = [
        { id: sessionId, workspaceId: wsId, createdAt: day1Mtime, updatedAt: day1Mtime, archived: false, private: false },
      ];
      const bootstrap = { homeDir, scope: (domain: string) => domain } as unknown as IBootstrapService;
      const index = {
        get: async (id: string) => summaries.find((s) => s.id === id),
        listRecent: async () => ({ items: summaries }),
      } as unknown as ISessionIndex;
      const manager = { get: () => undefined } as unknown as ISessionManager;

      let slimMinAgeDays = 7;
      const configChanged = new Emitter<{ readonly domain: string }>();
      service = new ColdCompactionService(
        bootstrap,
        storage,
        index,
        manager,
        {
          get: () => ({
            enabled: false,
            minIdleAgeMs: 1_800_000,
            maxSessionsPerSweep: 4,
            reclaimSparse: true,
            slimCheckpoints: true,
            slimCheckpointMinAgeDays: slimMinAgeDays,
            maxSlimCheckpointsPerSweep: 16,
            quarantineRetiredRoots: false,
          }),
          onDidSectionChange: configChanged.event,
        } as never,
        undefined,
        cpu.workers,
      );

      const pass1 = await service.runIdlePass(4);
      expect(pass1).toBe(1);
      expect((await stat(join(leafDir, `${AGENT_WIRE_RECORD_KEY}.segments.json`))).isFile()).toBe(true);
      expect((await stat(join(leafDir, REPLAY_CHECKPOINT_SUBSCOPE, REPLAY_CHECKPOINT_PRIMARY_KEY))).isFile()).toBe(true);
      expect(service.status().checkpointsSlimmed).toBe(0);

      const pass2TooYoung = await service.runIdlePass(4);
      expect(pass2TooYoung).toBe(0);
      expect(service.status().checkpointsSlimmed).toBe(0);

      const agedDate = new Date(Date.now() - 10 * 86_400_000);
      await utimes(join(leafDir, REPLAY_CHECKPOINT_SUBSCOPE, REPLAY_CHECKPOINT_PRIMARY_KEY), agedDate, agedDate);
      await utimes(join(leafDir, AGENT_WIRE_RECORD_KEY), agedDate, agedDate);
      slimMinAgeDays = 7;
      configChanged.fire({ domain: 'coldCompaction' });

      const pass3Aged = await service.runIdlePass(4);
      expect(pass3Aged).toBe(1);
      expect(service.status().checkpointsSlimmed).toBe(1);
      expect(service.status().checkpointBytesReclaimed).toBeGreaterThan(0);
      expect(cpu.calls).toHaveLength(1);
      expect(cpu.calls[0]?.operation['type']).toBe('checkpoint.slim');
      expect(cpu.calls[0]?.options?.priority).toBe('low');
      expect(cpu.calls[0]?.options?.signal).toBeInstanceOf(AbortSignal);

      const ckptFiles = await readdir(join(leafDir, REPLAY_CHECKPOINT_SUBSCOPE));
      expect(ckptFiles).toContain(COLD_CHECKPOINT_PROJECTION_KEY);
      expect(ckptFiles).toContain(COLD_CHECKPOINT_ARCHIVE_ZST_KEY);
      expect(ckptFiles).not.toContain(REPLAY_CHECKPOINT_PRIMARY_KEY);

      const wireStatNow = await stat(join(leafDir, AGENT_WIRE_RECORD_KEY));
      const projected = await readPersistedAgentCheckpoint(
        docs,
        storage,
        `${sessionScope}/agents/leaf-1`,
        seeded.wireBytes.byteLength,
        wireStatNow.mtimeMs,
        new Set(['profile.activeTools', 'turn.state']),
      );
      expect(projected).toBeDefined();
      expect(projected!.states.get('profile.activeTools')).toEqual(['Read', 'Grep']);

      const rehydrated = await rehydrateColdReplayCheckpoint(leafDir, REPLAY_ABI_VERSION);
      expect(rehydrated.restored).toBe(true);
      const restoredRaw = await readFile(join(leafDir, REPLAY_CHECKPOINT_SUBSCOPE, REPLAY_CHECKPOINT_PRIMARY_KEY));
      expect(createHash('sha256').update(restoredRaw).digest('hex')).toBe(seeded.originalSha256);
    } finally {
      await service?.dispose();
      await cpu.close();
      await storage.close();
    }
  }, 30_000);

  it('skips main, delegator, non-terminal, private, ephemeral, live, and execution-control-blocked sessions while respecting sweep caps and foreground preemption', async () => {
    const homeDir = await makeTempDir('kiki-cc-guards-');
    const storage = new FileStorageService(homeDir);
    const cpu = createTrackedCpuWorkers();
    let service: ColdCompactionService | undefined;
    try {
      const wsId = 'wd_guard';
      const oldMs = Date.now() - 12 * 86_400_000;

      const mixedDir = join(homeDir, 'sessions', wsId, 'sess_mixed');
      await writeAgentWithCheckpoint(join(mixedDir, 'agents', 'main'), oldMs);
      await writeAgentWithCheckpoint(join(mixedDir, 'agents', 'parent-sub'), oldMs);
      await writeAgentWithCheckpoint(join(mixedDir, 'agents', 'leaf-a'), oldMs);
      await writeAgentWithCheckpoint(join(mixedDir, 'agents', 'leaf-b'), oldMs);
      await writeAgentWithCheckpoint(join(mixedDir, 'agents', 'leaf-c'), oldMs);
      await writeAgentWithCheckpoint(join(mixedDir, 'agents', 'running-sub'), oldMs);
      await writeFile(
        join(mixedDir, 'state.json'),
        JSON.stringify({
          id: 'sess_mixed',
          workspaceId: wsId,
          archived: false,
          private: false,
          createdAt: oldMs,
          updatedAt: oldMs,
          agents: {
            main: { type: 'main' },
            'parent-sub': { type: 'sub', status: 'completed', taskId: 't-p', delegator: { kind: 'agent', agentId: 'main' } },
            'leaf-a': { type: 'sub', status: 'completed', taskId: 't-a', delegator: { kind: 'agent', agentId: 'parent-sub' } },
            'leaf-b': { type: 'sub', status: 'completed', taskId: 't-b', delegator: { kind: 'agent', agentId: 'parent-sub' } },
            'leaf-c': { type: 'sub', status: 'completed', taskId: 't-c', delegator: { kind: 'agent', agentId: 'parent-sub' } },
            'running-sub': { type: 'sub', delegator: { kind: 'agent', agentId: 'main' } },
          },
        }),
        'utf8',
      );

      const skippedSessions: ReadonlyArray<{
        readonly id: string;
        readonly meta: Record<string, unknown>;
        readonly corruptExec?: boolean;
      }> = [
        { id: 'sess_private', meta: { id: 'sess_private', workspaceId: wsId, private: true } },
        { id: 'sess_ephemeral', meta: { id: 'sess_ephemeral', workspaceId: wsId, private: false, ephemeral: true } },
        { id: 'sess_live', meta: { id: 'sess_live', workspaceId: wsId, private: false } },
        { id: 'sess_exec_corrupt', meta: { id: 'sess_exec_corrupt', workspaceId: wsId, private: false }, corruptExec: true },
        { id: 'sess_preempted', meta: { id: 'sess_preempted', workspaceId: wsId, private: false } },
      ];

      for (const spec of skippedSessions) {
        const dir = join(homeDir, 'sessions', wsId, spec.id);
        await writeAgentWithCheckpoint(join(dir, 'agents', 'leaf-1'), oldMs);
        await writeFile(
          join(dir, 'state.json'),
          JSON.stringify({
            ...spec.meta,
            archived: false,
            createdAt: oldMs,
            updatedAt: oldMs,
            agents: {
              main: { type: 'main' },
              'leaf-1': { type: 'sub', status: 'completed', taskId: 't-1', delegator: { kind: 'agent', agentId: 'main' } },
            },
          }),
          'utf8',
        );
        if (spec.corruptExec) {
          await writeFile(join(dir, 'execution-control.json'), '{corrupt', 'utf8');
        }
      }

      const summaries: SessionSummary[] = [
        { id: 'sess_mixed', workspaceId: wsId, createdAt: oldMs, updatedAt: oldMs - 1, archived: false, private: false },
        { id: 'sess_private', workspaceId: wsId, createdAt: oldMs, updatedAt: oldMs - 2, archived: false, private: true },
        { id: 'sess_ephemeral', workspaceId: wsId, createdAt: oldMs, updatedAt: oldMs - 3, archived: false, private: false },
        { id: 'sess_live', workspaceId: wsId, createdAt: oldMs, updatedAt: oldMs - 4, archived: false, private: false },
        { id: 'sess_exec_corrupt', workspaceId: wsId, createdAt: oldMs, updatedAt: oldMs - 5, archived: false, private: false },
        { id: 'sess_preempted', workspaceId: wsId, createdAt: oldMs, updatedAt: oldMs - 6, archived: false, private: false },
      ];

      const willAccess = new Emitter<string>();
      const bootstrap = { homeDir, scope: (domain: string) => domain } as unknown as IBootstrapService;
      const index = {
        get: async (id: string) => summaries.find((s) => s.id === id),
        listRecent: async (opts?: { beforePosition?: { updatedAt: number; id: string }; limit?: number }) => {
          const startIdx =
            opts?.beforePosition === undefined
              ? 0
              : summaries.findIndex((item) => item.id === opts.beforePosition!.id) + 1;
          const slice = summaries.slice(startIdx, startIdx + (opts?.limit ?? 32));
          return { items: slice };
        },
      } as unknown as ISessionIndex;
      const manager = {
        onWillAccessSession: willAccess.event,
        get: (id: string) => (id === 'sess_live' ? ({ id: 'sess_live' } as never) : undefined),
      } as unknown as ISessionManager;

      service = new ColdCompactionService(
        bootstrap,
        storage,
        index,
        manager,
        {
          get: () => ({
            enabled: false,
            minIdleAgeMs: 1_800_000,
            maxSessionsPerSweep: 10,
            reclaimSparse: false,
            slimCheckpoints: true,
            slimCheckpointMinAgeDays: 7,
            maxSlimCheckpointsPerSweep: 2,
            quarantineRetiredRoots: false,
          }),
        } as never,
        undefined,
        cpu.workers,
      );

      willAccess.fire('sess_preempted');

      await service.runIdlePass(10);
      expect(service.status().checkpointsSlimmed).toBe(2);

      await service.runIdlePass(10);
      expect(service.status().checkpointsSlimmed).toBe(3);

      expect((await stat(join(mixedDir, 'agents', 'main', REPLAY_CHECKPOINT_SUBSCOPE, REPLAY_CHECKPOINT_PRIMARY_KEY))).isFile()).toBe(true);
      expect((await stat(join(mixedDir, 'agents', 'parent-sub', REPLAY_CHECKPOINT_SUBSCOPE, REPLAY_CHECKPOINT_PRIMARY_KEY))).isFile()).toBe(true);
      expect((await stat(join(mixedDir, 'agents', 'running-sub', REPLAY_CHECKPOINT_SUBSCOPE, REPLAY_CHECKPOINT_PRIMARY_KEY))).isFile()).toBe(true);
      for (const leaf of ['leaf-a', 'leaf-b', 'leaf-c']) {
        await expect(stat(join(mixedDir, 'agents', leaf, REPLAY_CHECKPOINT_SUBSCOPE, REPLAY_CHECKPOINT_PRIMARY_KEY))).rejects.toMatchObject({ code: 'ENOENT' });
      }
      for (const spec of skippedSessions) {
        expect(
          (await stat(join(homeDir, 'sessions', wsId, spec.id, 'agents', 'leaf-1', REPLAY_CHECKPOINT_SUBSCOPE, REPLAY_CHECKPOINT_PRIMARY_KEY))).isFile(),
        ).toBe(true);
      }
    } finally {
      await service?.dispose();
      await cpu.close();
      await storage.close();
    }
  }, 30_000);

  it('auto-quarantines only search-index via low-priority CPU worker while leaving legacy Usage query stores, workspaces, and usage caches untouched', async () => {
    const homeDir = await makeTempDir('kiki-cc-retired-');
    const storage = new FileStorageService(homeDir);
    const cpu = createTrackedCpuWorkers();
    let service: ColdCompactionService | undefined;
    let secondService: ColdCompactionService | undefined;
    try {
      const workspaceFile = join(homeDir, 'workspaces', 'proj', 'keep.txt');
      const usageCacheFile = join(homeDir, 'cache', 'usage-read-model-v2', 'index.sqlite');
      const searchRetired = join(homeDir, 'search-index');
      const queryV3Retired = join(homeDir, 'cache', 'query-store-v3');
      const queryV4Retired = join(homeDir, 'cache', 'query-store-v4');
      await mkdir(join(homeDir, 'workspaces', 'proj'), { recursive: true });
      await mkdir(join(homeDir, 'cache', 'usage-read-model-v2'), { recursive: true });
      await mkdir(searchRetired, { recursive: true });
      await mkdir(queryV3Retired, { recursive: true });
      await mkdir(queryV4Retired, { recursive: true });
      await writeFile(workspaceFile, 'workspace-keep', 'utf8');
      await writeFile(usageCacheFile, 'usage-keep', 'utf8');
      await writeFile(join(searchRetired, 'legacy.bin'), Buffer.alloc(1024, 0x10));
      await writeFile(join(queryV3Retired, 'legacy-v3.bin'), Buffer.alloc(1536, 0x18));
      await writeFile(join(queryV4Retired, 'legacy-v4.bin'), Buffer.alloc(2048, 0x20));

      await mkdir(join(homeDir, 'search-index-v2'), { recursive: true });
      await mkdir(join(homeDir, 'cache', 'query-store-sqlite-v1'), { recursive: true });
      createValidSqliteDb(join(homeDir, 'search-index-v2', 'index.sqlite'));
      createValidSqliteDb(join(homeDir, 'cache', 'query-store-sqlite-v1', 'index.sqlite'));

      const bootstrap = { homeDir, scope: (domain: string) => domain } as unknown as IBootstrapService;
      const index = {
        get: async () => undefined,
        listRecent: async () => ({ items: [] }),
      } as unknown as ISessionIndex;
      const manager = { get: () => undefined } as unknown as ISessionManager;

      service = new ColdCompactionService(
        bootstrap,
        storage,
        index,
        manager,
        {
          get: () => ({
            enabled: false,
            minIdleAgeMs: 1_800_000,
            maxSessionsPerSweep: 1,
            reclaimSparse: false,
            slimCheckpoints: false,
            quarantineRetiredRoots: true,
          }),
        } as never,
        undefined,
        cpu.workers,
      );

      expect((await stat(searchRetired)).isDirectory()).toBe(true);
      expect(service.status().retiredRootsQuarantined).toBe(0);

      await service.runIdlePass(1);

      expect(service.status().retiredRootsQuarantined).toBe(1);
      expect(service.status().retiredBytesQuarantined).toBe(1024);
      expect(cpu.calls).toHaveLength(1);
      expect(cpu.calls[0]?.operation).toEqual({
        type: 'storage.checkSqliteSuccessor',
        homeDir: normalizePath(homeDir),
        successorRelativePath: 'search-index-v2/index.sqlite',
      });
      expect(cpu.calls[0]?.options?.priority).toBe('low');
      expect(cpu.calls[0]?.options?.signal).toBeInstanceOf(AbortSignal);
      await expect(stat(searchRetired)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await stat(join(queryV3Retired, 'legacy-v3.bin'))).size).toBe(1536);
      expect((await stat(join(queryV4Retired, 'legacy-v4.bin'))).size).toBe(2048);
      expect(await readFile(workspaceFile, 'utf8')).toBe('workspace-keep');
      expect(await readFile(usageCacheFile, 'utf8')).toBe('usage-keep');

      const quarantineRuns = await readdir(join(homeDir, 'cache', '.quarantine-retired'));
      expect(quarantineRuns).toHaveLength(1);
      expect((await stat(join(homeDir, 'cache', '.quarantine-retired', quarantineRuns[0]!, 'search-index', 'legacy.bin'))).size).toBe(1024);

      cpu.calls.length = 0;
      secondService = new ColdCompactionService(
        bootstrap,
        storage,
        index,
        manager,
        {
          get: () => ({
            enabled: false,
            minIdleAgeMs: 1_800_000,
            maxSessionsPerSweep: 1,
            reclaimSparse: false,
            slimCheckpoints: false,
            quarantineRetiredRoots: true,
          }),
        } as never,
        undefined,
        cpu.workers,
      );
      await secondService.runIdlePass(1);
      expect(cpu.calls).toHaveLength(0);
    } finally {
      await secondService?.dispose();
      await service?.dispose();
      await cpu.close();
      await storage.close();
    }
  }, 30_000);

  it('offloads multi-MB checkpoint slimming onto real CPU worker threads without blocking main-thread timers and skips auto-work when cpuWorkers is absent', async () => {
    const homeDir = await makeTempDir('kiki-cc-offload-');
    const storage = new FileStorageService(homeDir);
    const cpu = createTrackedCpuWorkers();
    let withoutWorkers: ColdCompactionService | undefined;
    let service: ColdCompactionService | undefined;
    try {
      const wsId = 'wd_offload';
      const sessionId = 'sess_large_ckpt';
      const sessionDir = join(homeDir, 'sessions', wsId, sessionId);
      const oldMs = Date.now() - 10 * 86_400_000;
      const leafDir = join(sessionDir, 'agents', 'leaf-big');
      const seeded = await writeAgentWithCheckpoint(leafDir, oldMs, { messageCount: 640, messageBytes: 8192 });
      expect(seeded.originalBytes).toBeGreaterThan(4 * 1024 * 1024);

      await writeFile(
        join(sessionDir, 'state.json'),
        JSON.stringify({
          id: sessionId,
          workspaceId: wsId,
          archived: false,
          private: false,
          createdAt: oldMs,
          updatedAt: oldMs,
          agents: {
            main: { type: 'main' },
            'leaf-big': {
              type: 'sub',
              status: 'completed',
              taskId: 'task-big',
              delegator: { kind: 'agent', agentId: 'main' },
            },
          },
        }),
        'utf8',
      );
      const searchRetired = join(homeDir, 'search-index');
      await mkdir(searchRetired, { recursive: true });
      await writeFile(join(searchRetired, 'legacy.bin'), Buffer.alloc(512, 0x33));
      await mkdir(join(homeDir, 'search-index-v2'), { recursive: true });
      createValidSqliteDb(join(homeDir, 'search-index-v2', 'index.sqlite'));

      const summaries: SessionSummary[] = [
        { id: sessionId, workspaceId: wsId, createdAt: oldMs, updatedAt: oldMs, archived: false, private: false },
      ];
      const bootstrap = { homeDir, scope: (domain: string) => domain } as unknown as IBootstrapService;
      const index = {
        get: async (id: string) => summaries.find((s) => s.id === id),
        listRecent: async () => ({ items: summaries }),
      } as unknown as ISessionIndex;
      const manager = { get: () => undefined } as unknown as ISessionManager;

      withoutWorkers = new ColdCompactionService(bootstrap, storage, index, manager, {
        get: () => ({
          enabled: false,
          minIdleAgeMs: 1_800_000,
          maxSessionsPerSweep: 4,
          reclaimSparse: false,
          slimCheckpoints: true,
          slimCheckpointMinAgeDays: 7,
          maxSlimCheckpointsPerSweep: 4,
          quarantineRetiredRoots: true,
        }),
      } as never);
      await withoutWorkers.runIdlePass(4);
      expect(withoutWorkers.status().checkpointsSlimmed).toBe(0);
      expect(withoutWorkers.status().retiredRootsQuarantined).toBe(0);
      expect((await stat(join(leafDir, REPLAY_CHECKPOINT_SUBSCOPE, REPLAY_CHECKPOINT_PRIMARY_KEY))).isFile()).toBe(true);
      expect((await stat(searchRetired)).isDirectory()).toBe(true);

      service = new ColdCompactionService(
        bootstrap,
        storage,
        index,
        manager,
        {
          get: () => ({
            enabled: false,
            minIdleAgeMs: 1_800_000,
            maxSessionsPerSweep: 4,
            reclaimSparse: false,
            slimCheckpoints: true,
            slimCheckpointMinAgeDays: 7,
            maxSlimCheckpointsPerSweep: 4,
            quarantineRetiredRoots: true,
          }),
        } as never,
        undefined,
        cpu.workers,
      );

      let ticks = 0;
      let maxLagMs = 0;
      let lastTickAt = performance.now();
      const probe = setInterval(() => {
        const now = performance.now();
        const lag = Math.max(0, now - lastTickAt - 5);
        if (lag > maxLagMs) maxLagMs = lag;
        lastTickAt = now;
        ticks += 1;
      }, 5);
      try {
        const progressed = await service.runIdlePass(4);
        expect(progressed).toBe(1);
      } finally {
        clearInterval(probe);
      }

      expect(ticks).toBeGreaterThan(0);
      expect(maxLagMs).toBeLessThan(250);
      expect(service.status().checkpointsSlimmed).toBe(1);
      expect(service.status().retiredRootsQuarantined).toBe(1);
      expect(cpu.calls.map((c) => c.operation['type'])).toEqual(['storage.checkSqliteSuccessor', 'checkpoint.slim']);
      expect(cpu.calls.every((c) => c.options?.priority === 'low' && c.options?.signal instanceof AbortSignal)).toBe(true);

      const rehydrated = await rehydrateColdReplayCheckpoint(leafDir, REPLAY_ABI_VERSION);
      expect(rehydrated.restored).toBe(true);
      const restoredRaw = await readFile(join(leafDir, REPLAY_CHECKPOINT_SUBSCOPE, REPLAY_CHECKPOINT_PRIMARY_KEY));
      expect(createHash('sha256').update(restoredRaw).digest('hex')).toBe(seeded.originalSha256);
    } finally {
      await withoutWorkers?.dispose();
      await service?.dispose();
      await cpu.close();
      await storage.close();
    }
  }, 45_000);
});
