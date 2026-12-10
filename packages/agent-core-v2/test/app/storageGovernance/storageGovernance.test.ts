import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';

import {
  StorageGovernanceService,
  isExecutionControlBlocking,
  slimSessionColdCheckpoints,
} from '#/app/storageGovernance/storageGovernanceService';
import { REPLAY_CHECKPOINT_PRIMARY_KEY, REPLAY_CHECKPOINT_SUBSCOPE } from '#/session/replayCheckpointArchive';
import { REPLAY_ABI_VERSION } from '#/state/eventDispatcherService';
import { encodeReplayCheckpointGraph } from '#/state/replayCheckpointCodec';
import { AGENT_WIRE_RECORD_KEY } from '#/wire/record';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createValidSqliteDb(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO docs (body) VALUES (\'ok\');');
  db.close();
}

async function seedSlimmableLeafSession(homeDir: string, sessionId: string, ageDays: number): Promise<{
  readonly sessionDir: string;
  readonly leafDir: string;
  readonly primaryPath: string;
}> {
  const sessionDir = join(homeDir, 'sessions', 'wd_test', sessionId);
  const leafDir = join(sessionDir, 'agents', 'leaf-1');
  const ckptDir = join(leafDir, REPLAY_CHECKPOINT_SUBSCOPE);
  await mkdir(ckptDir, { recursive: true });

  const wireBytes = Buffer.from(`${JSON.stringify({ type: 'metadata', time: 1 })}\n`);
  const wirePath = join(leafDir, AGENT_WIRE_RECORD_KEY);
  await writeFile(wirePath, wireBytes);
  await writeFile(join(leafDir, `${AGENT_WIRE_RECORD_KEY}.generation`), Buffer.from('gen-1'));
  const oldTime = new Date(Date.now() - ageDays * 86_400_000);
  await utimes(wirePath, oldTime, oldTime);
  const wireStat = await stat(wirePath);

  const largeContext = {
    messages: Array.from({ length: 80 }, (_, idx) => ({
      role: 'assistant',
      content: [{ type: 'text', text: `payload block ${idx} ${'z'.repeat(1536)}` }],
    })),
  };
  const graph = encodeReplayCheckpointGraph({
    states: [
      { name: 'profile.current', value: { profileName: 'worker', model: 'stub' }, meta: { nextPatch: 1 } },
      { name: 'turn.state', value: { count: 2 }, meta: { nextPatch: 1 } },
      { name: 'context.memory', value: largeContext, meta: { nextPatch: 80 } },
    ],
  });
  const envelope = {
    format: 1 as const,
    replayAbi: REPLAY_ABI_VERSION,
    wire: {
      size: wireBytes.byteLength,
      mtimeMs: wireStat.mtimeMs,
      headHash: createHash('sha256').update(wireBytes).digest('hex').slice(0, 32),
      prefixSha256: createHash('sha256').update(wireBytes).digest('hex'),
      storeGeneration: 'gen-1',
    },
    stateNames: ['profile.current', 'turn.state', 'context.memory'],
    graph,
  };
  const primaryPath = join(ckptDir, REPLAY_CHECKPOINT_PRIMARY_KEY);
  await writeFile(primaryPath, JSON.stringify(envelope), 'utf8');
  await utimes(primaryPath, oldTime, oldTime);

  await writeFile(
    join(sessionDir, 'state.json'),
    JSON.stringify({
      id: sessionId,
      workspaceId: 'wd_test',
      archived: false,
      private: false,
      createdAt: oldTime.getTime(),
      updatedAt: oldTime.getTime(),
      agents: {
        main: { type: 'main' },
        'leaf-1': {
          type: 'sub',
          status: 'completed',
          taskId: 'task-leaf-1',
          delegator: { kind: 'agent', agentId: 'main' },
        },
      },
    }),
    'utf8',
  );

  return { sessionDir, leafDir, primaryPath };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('StorageGovernanceService safety hardening', () => {
  it('fails closed in isExecutionControlBlocking for unreadable, non-file, symlink, corrupt, or active execution-control.json', async () => {
    const homeDir = await makeTempDir('kiki-sg-exec-');
    const sessionDir = join(homeDir, 'sessions', 'wd_test', 'sess_exec');
    await mkdir(sessionDir, { recursive: true });
    const controlPath = join(sessionDir, 'execution-control.json');

    expect(await isExecutionControlBlocking(sessionDir)).toBe(false);

    await writeFile(controlPath, JSON.stringify({ state: { phase: 'running' }, requiredAgents: [], points: {} }), 'utf8');
    expect(await isExecutionControlBlocking(sessionDir)).toBe(false);

    await writeFile(controlPath, JSON.stringify({ state: { phase: 'paused' }, requiredAgents: [], points: {} }), 'utf8');
    expect(await isExecutionControlBlocking(sessionDir)).toBe(true);

    await writeFile(controlPath, JSON.stringify({ state: { phase: 'running' }, requiredAgents: ['leaf-1'], points: {} }), 'utf8');
    expect(await isExecutionControlBlocking(sessionDir)).toBe(true);

    await writeFile(controlPath, JSON.stringify({ state: { phase: 'running' }, requiredAgents: [], points: { p1: {} } }), 'utf8');
    expect(await isExecutionControlBlocking(sessionDir)).toBe(true);

    await writeFile(controlPath, '{broken-json', 'utf8');
    expect(await isExecutionControlBlocking(sessionDir)).toBe(true);

    await rm(controlPath, { force: true });
    await mkdir(controlPath, { recursive: true });
    expect(await isExecutionControlBlocking(sessionDir)).toBe(true);

    await rm(controlPath, { recursive: true, force: true });
    const targetDir = join(homeDir, 'outside-dir');
    await mkdir(targetDir, { recursive: true });
    await symlink(targetDir, controlPath, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await isExecutionControlBlocking(sessionDir)).toBe(true);

    const seeded = await seedSlimmableLeafSession(homeDir, 'sess_blocked_slim', 15);
    await mkdir(join(seeded.sessionDir, 'execution-control.json'), { recursive: true });
    const directResult = await slimSessionColdCheckpoints(seeded.sessionDir, { minAgeDays: 7 });
    expect(directResult.blockedByExecutionControl).toBe(true);
    expect(directResult.slimmedCount).toBe(0);
    expect((await stat(seeded.primaryPath)).isFile()).toBe(true);

    const governance = new StorageGovernanceService(homeDir);
    const report = await governance.slimCheckpoints({ apply: true, minAgeDays: 7 });
    expect(report.slimmedCount).toBe(0);
    expect((await stat(seeded.primaryPath)).isFile()).toBe(true);
  });

  it('persists durable in_progress manifest before renaming retired roots and recovers partial runs cleanly', async () => {
    const homeDir = await makeTempDir('kiki-sg-crash-');
    const searchRetired = join(homeDir, 'search-index');
    const queryRetired = join(homeDir, 'cache', 'query-store-v4');
    await mkdir(searchRetired, { recursive: true });
    await mkdir(queryRetired, { recursive: true });
    await writeFile(join(searchRetired, 'legacy.bin'), Buffer.alloc(2048, 0x11));
    await writeFile(join(queryRetired, 'legacy.db'), Buffer.alloc(4096, 0x22));

    await mkdir(join(homeDir, 'search-index-v2'), { recursive: true });
    await mkdir(join(homeDir, 'cache', 'query-store-sqlite-v1'), { recursive: true });
    createValidSqliteDb(join(homeDir, 'search-index-v2', 'index.sqlite'));
    createValidSqliteDb(join(homeDir, 'cache', 'query-store-sqlite-v1', 'index.sqlite'));

    const governance = new StorageGovernanceService(homeDir);
    const manifestsDir = join(homeDir, 'store', 'storage-governance', 'quarantine');

    if (process.platform === 'win32') {
      const heldHandle = await open(join(searchRetired, 'legacy.bin'), 'r+');
      try {
        await expect(governance.cleanRetired({ apply: true })).rejects.toThrow();
      } finally {
        await heldHandle.close();
      }
      const manifestNames = await readdir(manifestsDir);
      expect(manifestNames).toHaveLength(1);
      const manifestRaw = JSON.parse(await readFile(join(manifestsDir, manifestNames[0]!), 'utf8')) as {
        readonly runId: string;
        readonly status: string;
        readonly items: ReadonlyArray<{ readonly relativePath: string; readonly state?: string }>;
      };
      expect(manifestRaw.status).toBe('in_progress');
      expect(manifestRaw.items.some((item) => item.relativePath === 'cache/query-store-v4' && item.state === 'quarantined')).toBe(true);
      expect(manifestRaw.items.some((item) => item.relativePath === 'search-index' && item.state === 'planned')).toBe(true);

      const recovered = await governance.cleanRetired({ rollbackRunId: manifestRaw.runId, apply: true });
      expect(recovered.items.find((item) => item.relativePath === 'cache/query-store-v4')?.status).toBe('restored');
      expect(recovered.items.find((item) => item.relativePath === 'search-index')?.status).toBe('skipped');
      expect((await stat(join(queryRetired, 'legacy.db'))).size).toBe(4096);
      expect((await stat(join(searchRetired, 'legacy.bin'))).size).toBe(2048);
    } else {
      const runId = 'retired-crashed-1';
      const quarantineRoot = join(homeDir, 'cache', '.quarantine-retired', runId, 'cache', 'query-store-v4');
      await mkdir(join(homeDir, 'cache', '.quarantine-retired', runId, 'cache'), { recursive: true });
      await rm(queryRetired, { recursive: true, force: true });
      await mkdir(quarantineRoot, { recursive: true });
      await writeFile(join(quarantineRoot, 'legacy.db'), Buffer.alloc(4096, 0x22));
      await mkdir(manifestsDir, { recursive: true });
      await writeFile(
        join(manifestsDir, `${runId}.json`),
        JSON.stringify({
          schemaVersion: 1,
          runId,
          homeDir,
          createdAt: Date.now(),
          retentionDays: 14,
          status: 'in_progress',
          items: [
            {
              relativePath: 'cache/query-store-v4',
              quarantinePath: quarantineRoot,
              bytes: 4096,
              files: 1,
              successorRelativePath: 'cache/query-store-sqlite-v1/index.sqlite',
              state: 'quarantined',
            },
            {
              relativePath: 'search-index',
              quarantinePath: join(homeDir, 'cache', '.quarantine-retired', runId, 'search-index'),
              bytes: 2048,
              files: 1,
              successorRelativePath: 'search-index-v2/index.sqlite',
              state: 'planned',
            },
          ],
        }),
        'utf8',
      );
      const recovered = await governance.cleanRetired({ rollbackRunId: runId, apply: true });
      expect(recovered.items.find((item) => item.relativePath === 'cache/query-store-v4')?.status).toBe('restored');
      expect(recovered.items.find((item) => item.relativePath === 'search-index')?.status).toBe('skipped');
      expect((await stat(join(queryRetired, 'legacy.db'))).size).toBe(4096);
    }

    const emptyHome = await makeTempDir('kiki-sg-empty-');
    const emptyGov = new StorageGovernanceService(emptyHome);
    const noopReport = await emptyGov.cleanRetired({ apply: true });
    expect(noopReport.quarantinedBytes).toBe(0);
    expect(noopReport.rollbackManifestPath).toBeUndefined();
    expect(noopReport.items.every((item) => item.status === 'absent')).toBe(true);
    await expect(stat(join(emptyHome, 'store', 'storage-governance', 'quarantine'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('distinguishes missing quarantine manifests from a failed read or decode', async () => {
    const home = await makeTempDir('kiki-sg-purge-');
    const governance = new StorageGovernanceService(home);
    const purge = () => governance.cleanRetired({ purgeQuarantine: true, apply: true });
    expect((await purge()).items).toEqual([]);
    const parent = join(home, 'store', 'storage-governance');
    await mkdir(parent, { recursive: true });
    const dir = join(parent, 'quarantine');
    await writeFile(dir, '');
    await expect(purge()).rejects.toMatchObject({ code: 'ENOTDIR' });
    await rm(dir);
    await mkdir(dir);
    const manifest = join(dir, 'bad.json');
    await writeFile(manifest, '{');
    await expect(purge()).rejects.toThrow(manifest);
    expect(await readFile(manifest, 'utf8')).toBe('{');
  });

  it('enforces exact allowlisted run-owned paths and rejects symlinks/unknown entries on restore and purge', async () => {
    const homeDir = await makeTempDir('kiki-sg-allowlist-');
    const workspaceDir = join(homeDir, 'workspaces', 'user-project');
    await mkdir(workspaceDir, { recursive: true });
    const protectedFile = join(workspaceDir, 'important.txt');
    await writeFile(protectedFile, 'user-data-must-survive', 'utf8');

    await mkdir(join(homeDir, 'search-index-v2'), { recursive: true });
    await mkdir(join(homeDir, 'cache', 'query-store-sqlite-v1'), { recursive: true });
    createValidSqliteDb(join(homeDir, 'search-index-v2', 'index.sqlite'));
    createValidSqliteDb(join(homeDir, 'cache', 'query-store-sqlite-v1', 'index.sqlite'));

    const runId = 'retired-tampered-1';
    const runRoot = join(homeDir, 'cache', '.quarantine-retired', runId);
    const validEntryDir = join(runRoot, 'cache', 'query-store-v3');
    await mkdir(validEntryDir, { recursive: true });
    await writeFile(join(validEntryDir, 'old.bin'), Buffer.alloc(512, 0x44));
    const unknownExtraFile = join(runRoot, 'unknown-extra.txt');
    await writeFile(unknownExtraFile, 'do-not-blindly-rm-rf', 'utf8');

    const symlinkQuarantinePath = join(runRoot, 'search-index');
    await symlink(workspaceDir, symlinkQuarantinePath, process.platform === 'win32' ? 'junction' : 'dir');

    const manifestsDir = join(homeDir, 'store', 'storage-governance', 'quarantine');
    await mkdir(manifestsDir, { recursive: true });
    const expiredCreatedAt = Date.now() - 20 * 86_400_000;
    await writeFile(
      join(manifestsDir, `${runId}.json`),
      JSON.stringify({
        schemaVersion: 1,
        runId,
        homeDir,
        createdAt: expiredCreatedAt,
        retentionDays: 14,
        status: 'committed',
        items: [
          {
            relativePath: 'workspaces/user-project',
            quarantinePath: workspaceDir,
            bytes: 22,
            files: 1,
            successorRelativePath: 'search-index-v2/index.sqlite',
          },
          {
            relativePath: 'cache/query-store-v4',
            quarantinePath: workspaceDir,
            bytes: 22,
            files: 1,
            successorRelativePath: 'cache/query-store-sqlite-v1/index.sqlite',
          },
          {
            relativePath: 'search-index',
            quarantinePath: symlinkQuarantinePath,
            bytes: 22,
            files: 1,
            successorRelativePath: 'search-index-v2/index.sqlite',
          },
          {
            relativePath: 'cache/query-store-v3',
            quarantinePath: validEntryDir,
            bytes: 512,
            files: 1,
            successorRelativePath: 'cache/query-store-sqlite-v1/index.sqlite',
          },
        ],
      }),
      'utf8',
    );

    const governance = new StorageGovernanceService(homeDir);

    const rollbackPreview = await governance.cleanRetired({ rollbackRunId: runId, apply: false });
    expect(rollbackPreview.items.find((i) => i.relativePath === 'workspaces/user-project')).toMatchObject({
      status: 'skipped',
      reason: 'not_allowlisted',
    });
    expect(rollbackPreview.items.find((i) => i.relativePath === 'cache/query-store-v4')).toMatchObject({
      status: 'skipped',
      reason: 'quarantine_path_mismatch',
    });
    expect(rollbackPreview.items.find((i) => i.relativePath === 'search-index')).toMatchObject({
      status: 'skipped',
      reason: 'symlink_refused',
    });
    expect(rollbackPreview.items.find((i) => i.relativePath === 'cache/query-store-v3')).toMatchObject({
      status: 'planned',
    });

    const purgeResult = await governance.cleanRetired({ purgeQuarantine: true, apply: true, minQuarantineAgeDays: 14 });
    expect(purgeResult.items.find((i) => i.relativePath === 'workspaces/user-project')).toMatchObject({
      status: 'skipped',
      reason: 'not_allowlisted',
    });
    expect(purgeResult.items.find((i) => i.relativePath === 'cache/query-store-v4')).toMatchObject({
      status: 'skipped',
      reason: 'quarantine_path_mismatch',
    });
    expect(purgeResult.items.find((i) => i.relativePath === 'search-index')).toMatchObject({
      status: 'skipped',
      reason: 'symlink_refused',
    });
    expect(purgeResult.items.find((i) => i.relativePath === 'cache/query-store-v3')).toMatchObject({
      status: 'purged',
    });
    expect(purgeResult.freedBytes).toBe(512);

    expect(await readFile(protectedFile, 'utf8')).toBe('user-data-must-survive');
    expect(await readFile(unknownExtraFile, 'utf8')).toBe('do-not-blindly-rm-rf');
    await expect(stat(validEntryDir)).rejects.toMatchObject({ code: 'ENOENT' });

    await expect(governance.cleanRetired({ rollbackRunId: '../escape', apply: false })).rejects.toThrow('Invalid quarantine run id');
  });

  it('restricts onlyAutoEligible cleanRetired to search-index, skips successor check when absent, and preserves manual cleanup for legacy query stores', async () => {
    const homeDir = await makeTempDir('kiki-sg-auto-eligible-');
    const searchRetired = join(homeDir, 'search-index');
    const queryV3Retired = join(homeDir, 'cache', 'query-store-v3');
    const queryV4Retired = join(homeDir, 'cache', 'query-store-v4');
    await mkdir(searchRetired, { recursive: true });
    await mkdir(queryV3Retired, { recursive: true });
    await mkdir(queryV4Retired, { recursive: true });
    await writeFile(join(searchRetired, 'legacy.bin'), Buffer.alloc(1024, 0x11));
    await writeFile(join(queryV3Retired, 'legacy-v3.db'), Buffer.alloc(2048, 0x22));
    await writeFile(join(queryV4Retired, 'legacy-v4.db'), Buffer.alloc(3072, 0x33));

    await mkdir(join(homeDir, 'search-index-v2'), { recursive: true });
    await mkdir(join(homeDir, 'cache', 'query-store-sqlite-v1'), { recursive: true });
    createValidSqliteDb(join(homeDir, 'search-index-v2', 'index.sqlite'));
    createValidSqliteDb(join(homeDir, 'cache', 'query-store-sqlite-v1', 'index.sqlite'));

    const checkedSuccessors: string[] = [];
    const governance = new StorageGovernanceService(homeDir);
    const autoReport = await governance.cleanRetired({
      apply: true,
      onlyAutoEligible: true,
      checkSqliteSuccessor: async (targetHome, relPath, signal) => {
        checkedSuccessors.push(relPath);
        const { checkSqliteSuccessorReady } = await import('#/app/storageGovernance/sqliteSuccessorCheck');
        return checkSqliteSuccessorReady(targetHome, relPath, signal);
      },
    });

    expect(autoReport.items.map((item) => item.relativePath)).toEqual(['search-index']);
    expect(autoReport.items[0]?.status).toBe('quarantined');
    expect(checkedSuccessors).toEqual(['search-index-v2/index.sqlite']);
    await expect(stat(searchRetired)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await stat(join(queryV3Retired, 'legacy-v3.db'))).size).toBe(2048);
    expect((await stat(join(queryV4Retired, 'legacy-v4.db'))).size).toBe(3072);

    checkedSuccessors.length = 0;
    const secondAutoReport = await governance.cleanRetired({
      apply: true,
      onlyAutoEligible: true,
      checkSqliteSuccessor: async (targetHome, relPath, signal) => {
        checkedSuccessors.push(relPath);
        const { checkSqliteSuccessorReady } = await import('#/app/storageGovernance/sqliteSuccessorCheck');
        return checkSqliteSuccessorReady(targetHome, relPath, signal);
      },
    });
    expect(secondAutoReport.items).toEqual([{ relativePath: 'search-index', bytes: 0, files: 0, status: 'absent' }]);
    expect(checkedSuccessors).toEqual([]);

    const manualReport = await governance.cleanRetired({ apply: true });
    expect(manualReport.items.find((item) => item.relativePath === 'cache/query-store-v3')?.status).toBe('quarantined');
    expect(manualReport.items.find((item) => item.relativePath === 'cache/query-store-v4')?.status).toBe('quarantined');
    await expect(stat(queryV3Retired)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(queryV4Retired)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
