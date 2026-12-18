import { existsSync } from 'node:fs';
import fsp, { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  AGENT_WIRE_RECORD_KEY,
  CREATED_BY_SESSION_ID_KEY,
  CRON_SESSION_TAG,
  ErrorCodes,
  IAppendLogStore,
  IAtomicDocumentStore,
  IConfigService,
  ICronTaskPersistence,
  IFileSystemStorageService,
  IHostFileSystem,
  IQueryStore,
  ISessionContext,
  ISessionIndex,
  ISessionIndexMirror,
  ISessionManager,
  ISessionMetadata,
  IThreadMailboxStore,
  IWorkspaceAliases,
  IWorkspaceInstanceManager,
  IWorkspaceService,
  SESSION_MOVE_INTENT_SCOPE,
  SessionOwnershipLostError,
  agentScopeOf,
  archiveSessionFamily,
  bootstrap,
  isError2,
  logSeed,
  moveColdSession,
  recoverColdSessionMove,
  recoverColdSessionMoveUnguarded,
  recoverPendingColdSessionMoves,
  resolveLoggingConfig,
  sessionScopeOf,
  updateColdSessionProfile,
  workspacePersistenceScope,
  type BootstrapResult,
  type SessionMoveIntent,
} from '#/index';
import {
  detachSessionGroupUnguarded,
  ensureSessionGroupUnguarded,
} from '#/workspace/sessionLifecycle/sessionGroupAuthority';
import { encodeWorkDirKey } from '#/_base/utils/workdir-slug';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { SESSION_LOCK_SCOPE, sessionLockKey } from '#/persistence/backends/node-fs/fileLock';
import { sealColdSegments } from '#/persistence/coldSegmentLog';
import { isStorageError, StorageErrors } from '#/persistence/interface/storage';
import { workspaceRootsLabels } from '#/session/agentLifecycle/subagentMetadata';
import { WIRE_TRANSCRIPT_RECEIPT_KEY, parseWireTranscriptReceipt } from '#/wire/transcriptReceipt';
import { IWireService } from '#/wire/wire';
import { validateSessionStorageMovePreconditions } from '#/workspace/sessionLifecycle/internal/coldSessionMoveChecks';
import { readWorkspaceTrust, writeWorkspaceTrust } from '#/workspace/workspaceTrust/trustRecord';
import { stubClientIdentity } from '../../app/bootstrap/stubs';

async function createBootstrappedHome(prefix: string) {
  const homeDir = await mkdtemp(join(tmpdir(), prefix));
  const wsA = join(homeDir, 'ws-a');
  const wsB = join(homeDir, 'ws-b');
  await mkdir(wsA, { recursive: true });
  await mkdir(wsB, { recursive: true });
  await writeFile(join(homeDir, 'config.toml'), 'default_model = "m"\n[providers.p]\ntype = "openai"\napi_key = "k"\n[models.m]\nprovider = "p"\nmodel = "m"\nmax_context_size = 128000\n');
  const boot = () => bootstrap(
    { homeDir, osHomeDir: homeDir, cwd: wsA, clientIdentity: stubClientIdentity, env: {} },
    logSeed(resolveLoggingConfig({ homeDir, env: {} })),
  );
  return { homeDir, wsA, wsB, boot };
}

async function disposeBoot(booted: BootstrapResult): Promise<void> {
  await booted.memoryReady.catch(() => undefined);
  try {
    await booted.app.accessor.get(IThreadMailboxStore).close();
  } catch {}
  await booted.app.dispose();
}

describe('coldSessionMove', () => {
  it('moves an unloaded session even after the old workspace folder is deleted/renamed and evicted, keeping trust independent', async () => {
    const env = await createBootstrappedHome('cold-move-deleted-');
    let booted = env.boot();
    try {
      await booted.app.accessor.get(IConfigService).ready;
      const workspaces = booted.app.accessor.get(IWorkspaceService);
      const manager = booted.app.accessor.get(ISessionManager);
      const docs = booted.app.accessor.get(IAtomicDocumentStore);
      const appendLog = booted.app.accessor.get(IAppendLogStore);
      const index = booted.app.accessor.get(ISessionIndex);
      const instances = booted.app.accessor.get(IWorkspaceInstanceManager);

      const registeredA = await workspaces.createOrTouch(env.wsA);
      const registeredB = await workspaces.createOrTouch(env.wsB);
      await writeWorkspaceTrust(docs, env.wsA, Date.now());
      expect(await readWorkspaceTrust(docs, env.wsA)).toBe(true);
      expect(await readWorkspaceTrust(docs, env.wsB)).toBe(false);

      const live = await manager.create({ workDir: env.wsA, mainAgentBinding: { profile: 'agent', model: 'm' } });
      const sessionId = live.id;
      const sourceScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), sessionId);
      const agentScope = agentScopeOf(sourceScope, 'main');
      const sourceAgentHome = join(env.homeDir, agentScope);
      await live.accessor.get(ISessionMetadata).update({
        title: 'Move Me',
        custom: { cwd: env.wsA, tag: 'keep' },
        agents: {
          main: {
            homedir: sourceAgentHome,
            createdAt: Date.now(),
          },
        },
      });
      const proseLine = `Old path mentioned in prose: ${env.wsA}/README.md`;
      await writeFile(join(env.homeDir, sourceScope, 'attachment.txt'), 'kept-bytes');

      await manager.close(sessionId);
      await instances.close(registeredA.id);

      const stateBefore = await docs.get<Record<string, unknown>>(sourceScope, 'state.json');
      await docs.set(sourceScope, 'state.json', { ...stateBefore, workDir: env.wsA });
      appendLog.append(agentScope, AGENT_WIRE_RECORD_KEY, {
        type: 'context.append_message',
        time: Date.now(),
        message: { role: 'user', content: [{ type: 'text', text: proseLine }] },
      });
      await appendLog.flush(agentScope, AGENT_WIRE_RECORD_KEY);

      await rm(env.wsA, { recursive: true, force: true });

      const dryRun = await manager.move!(sessionId, { targetWorkspaceId: registeredB.id, dryRun: true });
      expect(dryRun.eligible).toBe(true);
      expect(dryRun.moved).toBe(false);
      expect(dryRun.blockers).toEqual([]);
      expect(dryRun.sourceWorkspaceId).toBe(registeredA.id);
      expect(dryRun.targetWorkspaceId).toBe(registeredB.id);

      const moved = await manager.move!(sessionId, { targetCwd: env.wsB });
      expect(moved.moved).toBe(true);
      expect(moved.eligible).toBe(true);
      expect(moved.blockers).toEqual([]);
      expect(moved.targetWorkspaceId).toBe(registeredB.id);
      expect(moved.summary?.workspaceId).toBe(registeredB.id);
      expect(moved.summary?.cwd).toBe(registeredB.root);

      const targetScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredB.id), sessionId);
      const stateAfter = await docs.get<Record<string, unknown>>(targetScope, 'state.json');
      expect(stateAfter?.['cwd']).toBe(registeredB.root);
      expect(stateAfter?.['workDir']).toBe(registeredB.root);
      expect((stateAfter?.['custom'] as Record<string, unknown> | undefined)?.['cwd']).toBe(registeredB.root);
      expect((stateAfter?.['custom'] as Record<string, unknown> | undefined)?.['tag']).toBe('keep');
      const mainAgentAfter = (stateAfter?.['agents'] as Record<string, { homedir?: string }> | undefined)?.['main'];
      expect(mainAgentAfter?.homedir).toBe(join(env.homeDir, agentScopeOf(targetScope, 'main')));
      expect(await readFile(join(env.homeDir, targetScope, 'attachment.txt'), 'utf8')).toBe('kept-bytes');

      const wireText = await readFile(join(env.homeDir, agentScopeOf(targetScope, 'main'), AGENT_WIRE_RECORD_KEY), 'utf8');
      expect(wireText).toContain(JSON.stringify(proseLine));

      expect(await readWorkspaceTrust(docs, env.wsA)).toBe(true);
      expect(await readWorkspaceTrust(docs, env.wsB)).toBe(false);

      const indexed = await index.get(sessionId);
      expect(indexed?.workspaceId).toBe(registeredB.id);
      expect(indexed?.cwd).toBe(registeredB.root);

      await disposeBoot(booted);
      booted = env.boot();
      await booted.app.accessor.get(IConfigService).ready;
      const resumed = await booted.app.accessor.get(ISessionManager).resume(sessionId);
      expect(resumed).toBeDefined();
      expect(resumed!.accessor.get(ISessionContext).workspaceId).toBe(registeredB.id);
      expect(resumed!.accessor.get(ISessionContext).cwd).toBe(registeredB.root);
      await booted.app.accessor.get(ISessionManager).close(sessionId);
    } finally {
      await disposeBoot(booted);
      await rm(env.homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 30_000);

  it('blocks live, locked, worktree, SSH/non-local, subagent roots, linked parent/child leaves, cron, pending interaction, queued prompt, interrupted, and invalid targets in dry-run without mutating locks or catalog', async () => {
    const env = await createBootstrappedHome('cold-move-blockers-');
    const booted = env.boot();
    try {
      await booted.app.accessor.get(IConfigService).ready;
      const workspaces = booted.app.accessor.get(IWorkspaceService);
      const manager = booted.app.accessor.get(ISessionManager);
      const docs = booted.app.accessor.get(IAtomicDocumentStore);
      const storage = booted.app.accessor.get(IFileSystemStorageService);
      const appendLog = booted.app.accessor.get(IAppendLogStore);
      const cronPersistence = booted.app.accessor.get(ICronTaskPersistence);

      const registeredA = await workspaces.createOrTouch(env.wsA);
      const registeredB = await workspaces.createOrTouch(env.wsB);

      const live = await manager.create({ workDir: env.wsA });
      const sessionId = live.id;
      const sourceScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), sessionId);

      const liveCheck = await moveColdSession(booted.app.accessor, sessionId, { targetWorkspaceId: registeredB.id, dryRun: true });
      expect(liveCheck.eligible).toBe(false);
      expect(liveCheck.blockers.map((b) => b.code)).toContain('session_live');

      const sameCheck = await moveColdSession(booted.app.accessor, sessionId, { targetWorkspaceId: registeredA.id, dryRun: true });
      expect(sameCheck.blockers.map((b) => b.code)).toContain('target_same_workspace');

      const wsCatalogPath = join(env.homeDir, 'workspaces.json');
      const catalogMtimeBefore = (await stat(wsCatalogPath)).mtimeMs;
      const missingTarget = await moveColdSession(booted.app.accessor, sessionId, { targetWorkspaceId: 'wd_missing_000000000000', dryRun: true });
      expect(missingTarget.blockers.map((b) => b.code)).toContain('target_workspace_not_found');
      expect((await stat(wsCatalogPath)).mtimeMs).toBe(catalogMtimeBefore);

      const badId = await moveColdSession(booted.app.accessor, '../escape', { targetWorkspaceId: registeredB.id, dryRun: true });
      expect(badId.blockers.map((b) => b.code)).toContain('target_path_invalid');

      await manager.close(sessionId);

      const lockDir = join(env.homeDir, SESSION_LOCK_SCOPE);
      await rm(lockDir, { recursive: true, force: true });
      const dryRunNoLockMutation = await moveColdSession(booted.app.accessor, sessionId, { targetWorkspaceId: registeredB.id, dryRun: true });
      expect(dryRunNoLockMutation.eligible).toBe(true);
      expect(existsSync(lockDir)).toBe(false);

      const lock = await storage.acquireLock(SESSION_LOCK_SCOPE, sessionLockKey(sourceScope), { waitForMs: 0, owner: { test: true } });
      try {
        const lockedCheck = await moveColdSession(booted.app.accessor, sessionId, { targetWorkspaceId: registeredB.id, dryRun: true });
        expect(lockedCheck.blockers.map((b) => b.code)).toContain('session_locked');
      } finally {
        await lock.release();
      }

      const baseState = (await docs.get<Record<string, unknown>>(sourceScope, 'state.json'))!;
      await docs.set(sourceScope, 'state.json', {
        ...baseState,
        interruptedWork: { at: Date.now(), reason: 'crash' },
        worktree: { worktreeId: 'wt-1', branch: 'feat/x', baseBranch: 'main', baseRef: 'HEAD', repoRoot: env.wsA, path: env.wsA, createdAt: Date.now() },
        sshHosts: { box: { alias: 'box', root: '/srv' } },
        agents: {
          sub1: {
            createdAt: Date.now(),
            labels: workspaceRootsLabels({ workDir: env.wsA, additionalDirs: [] }),
          },
        },
      });
      await cronPersistence.save(registeredA.id, {
        id: '01234567',
        cron: '* * * * *',
        prompt: 'ping',
        createdAt: Date.now(),
        recurring: true,
        trigger: { script: 'check-health' },
        tags: { [CRON_SESSION_TAG]: sessionId },
      });
      const mainAgentScope = agentScopeOf(sourceScope, 'main');
      appendLog.append(mainAgentScope, AGENT_WIRE_RECORD_KEY, {
        type: 'interaction.request',
        id: 'int-1',
        time: Date.now(),
      });
      appendLog.append(mainAgentScope, AGENT_WIRE_RECORD_KEY, {
        type: 'prompt.enqueued',
        promptId: 'prompt-1',
        time: Date.now(),
      });
      appendLog.append(mainAgentScope, AGENT_WIRE_RECORD_KEY, {
        type: 'task.started',
        taskId: 'task-1',
        time: Date.now(),
      });
      await appendLog.flush(mainAgentScope, AGENT_WIRE_RECORD_KEY);

      const child = await manager.createChild({ sourceSessionId: sessionId, title: 'child' });
      const childId = child.id;
      await manager.close(childId);
      await manager.close(sessionId);

      const multiCheck = await moveColdSession(booted.app.accessor, sessionId, { targetWorkspaceId: registeredB.id, dryRun: true });
      const codes = new Set(multiCheck.blockers.map((b) => b.code));
      expect(multiCheck.eligible).toBe(false);
      expect(codes.has('session_interrupted')).toBe(true);
      expect(codes.has('session_worktree')).toBe(true);
      expect(codes.has('session_non_local')).toBe(true);
      expect(codes.has('session_subagent_workspace_roots')).toBe(true);
      expect(codes.has('session_linked_children')).toBe(true);
      expect(codes.has('session_attached_cron')).toBe(true);
      expect(codes.has('session_pending_interaction')).toBe(true);
      expect(codes.has('session_queued_prompts')).toBe(true);
      expect(codes.has('session_unsettled_work')).toBe(true);
      const cronBlocker = multiCheck.blockers.find((b) => b.code === 'session_attached_cron');
      expect(cronBlocker?.details?.['scriptBound']).toBe(true);

      const cleanParent = await manager.create({ workDir: env.wsA });
      const cleanChild = await manager.createChild({ sourceSessionId: cleanParent.id, title: 'clean-child' });
      const cleanChildId = cleanChild.id;
      await manager.close(cleanChildId);
      await manager.close(cleanParent.id);

      const childDryRun = await moveColdSession(booted.app.accessor, cleanChildId, { targetWorkspaceId: registeredB.id, dryRun: true });
      expect(childDryRun.eligible).toBe(false);
      expect(childDryRun.blockers.map((b) => b.code)).toEqual(['session_linked_children']);
      await expect(manager.move!(cleanChildId, { targetWorkspaceId: registeredB.id })).rejects.toThrow(/attached child session|linked/i);

      const wsC = join(env.homeDir, 'ws-c-missing');
      await mkdir(wsC, { recursive: true });
      const registeredC = await workspaces.createOrTouch(wsC);
      await rm(wsC, { recursive: true, force: true });
      const invalidTarget = await moveColdSession(booted.app.accessor, sessionId, { targetWorkspaceId: registeredC.id, dryRun: true });
      expect(invalidTarget.blockers.map((b) => b.code)).toContain('target_workspace_invalid');

      const fakeHostFs = {
        ...booted.app.accessor.get(IHostFileSystem),
        stat: async (p: string) => ({
          isFile: false,
          isDirectory: true,
          size: 0,
          dev: p.includes(registeredA.id) ? 10 : 20,
        }),
        isWritable: async () => true,
      };
      const storageBlockers: Array<{ code: string; message: string; details?: Readonly<Record<string, unknown>> }> = [];
      await validateSessionStorageMovePreconditions(
        fakeHostFs,
        join(env.homeDir, sourceScope),
        join(env.homeDir, sessionScopeOf(workspacePersistenceScope('sessions', registeredB.id), sessionId)),
        storageBlockers as never,
      );
      expect(storageBlockers.some((b) => b.code === 'target_workspace_invalid' && b.details?.['reason'] === 'cross_device_move')).toBe(true);
    } finally {
      await disposeBoot(booted);
      await rm(env.homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 30_000);

  it('recovers interrupted intents automatically via real InstantiationService startup AND direct manager.resume across crash phases without destructive dual-directory deletion', async () => {
    const env = await createBootstrappedHome('cold-move-r1-r8-');
    let booted = env.boot();
    try {
      await booted.app.accessor.get(IConfigService).ready;
      const workspaces = booted.app.accessor.get(IWorkspaceService);
      const manager = booted.app.accessor.get(ISessionManager);
      const docs = booted.app.accessor.get(IAtomicDocumentStore);
      const storage = booted.app.accessor.get(IFileSystemStorageService);

      const registeredA = await workspaces.createOrTouch(env.wsA);
      const registeredB = await workspaces.createOrTouch(env.wsB);

      const sPrepared = await manager.create({ workDir: env.wsA });
      const idPrepared = sPrepared.id;
      await manager.close(idPrepared);
      await docs.set(SESSION_MOVE_INTENT_SCOPE, `${idPrepared}.json`, {
        version: 1,
        sessionId: idPrepared,
        sourceWorkspaceId: registeredA.id,
        sourceCwd: registeredA.root,
        targetWorkspaceId: registeredB.id,
        targetCwd: registeredB.root,
        startedAt: Date.now(),
        phase: 'prepared',
      } satisfies SessionMoveIntent);

      const sMoved = await manager.create({ workDir: env.wsA });
      const idMoved = sMoved.id;
      await manager.close(idMoved);
      const srcMoved = join(env.homeDir, sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), idMoved));
      const dstMoved = join(env.homeDir, sessionScopeOf(workspacePersistenceScope('sessions', registeredB.id), idMoved));
      await mkdir(join(env.homeDir, workspacePersistenceScope('sessions', registeredB.id)), { recursive: true });
      await rename(srcMoved, dstMoved);
      await docs.set(SESSION_MOVE_INTENT_SCOPE, `${idMoved}.json`, {
        version: 1,
        sessionId: idMoved,
        sourceWorkspaceId: registeredA.id,
        sourceCwd: registeredA.root,
        targetWorkspaceId: registeredB.id,
        targetCwd: registeredB.root,
        startedAt: Date.now(),
        phase: 'moved',
      } satisfies SessionMoveIntent);

      const sRewritten = await manager.create({ workDir: env.wsA });
      const idRewritten = sRewritten.id;
      await manager.close(idRewritten);
      const srcRewritten = join(env.homeDir, sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), idRewritten));
      const dstRewritten = join(env.homeDir, sessionScopeOf(workspacePersistenceScope('sessions', registeredB.id), idRewritten));
      await rename(srcRewritten, dstRewritten);
      await docs.set(SESSION_MOVE_INTENT_SCOPE, `${idRewritten}.json`, {
        version: 1,
        sessionId: idRewritten,
        sourceWorkspaceId: registeredA.id,
        sourceCwd: registeredA.root,
        targetWorkspaceId: registeredB.id,
        targetCwd: registeredB.root,
        startedAt: Date.now(),
        phase: 'rewritten',
      } satisfies SessionMoveIntent);

      await disposeBoot(booted);
      booted = env.boot();
      await booted.app.accessor.get(IConfigService).ready;
      const manager2 = booted.app.accessor.get(ISessionManager);
      const docs2 = booted.app.accessor.get(IAtomicDocumentStore);
      const index2 = booted.app.accessor.get(ISessionIndex);

      await vi.waitFor(async () => {
        expect(await docs2.get(SESSION_MOVE_INTENT_SCOPE, `${idPrepared}.json`)).toBeUndefined();
        expect(await docs2.get(SESSION_MOVE_INTENT_SCOPE, `${idMoved}.json`)).toBeUndefined();
        expect(await docs2.get(SESSION_MOVE_INTENT_SCOPE, `${idRewritten}.json`)).toBeUndefined();
      }, { timeout: 10_000 });

      expect((await index2.get(idPrepared))?.workspaceId).toBe(registeredA.id);
      expect((await index2.get(idMoved))?.workspaceId).toBe(registeredB.id);
      expect((await index2.get(idRewritten))?.workspaceId).toBe(registeredB.id);

      const sDirectResume = await manager2.create({ workDir: env.wsA });
      const idDirectResume = sDirectResume.id;
      await manager2.close(idDirectResume);
      const srcDirect = join(env.homeDir, sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), idDirectResume));
      const dstDirect = join(env.homeDir, sessionScopeOf(workspacePersistenceScope('sessions', registeredB.id), idDirectResume));
      await rename(srcDirect, dstDirect);
      await docs2.set(SESSION_MOVE_INTENT_SCOPE, `${idDirectResume}.json`, {
        version: 1,
        sessionId: idDirectResume,
        sourceWorkspaceId: registeredA.id,
        sourceCwd: registeredA.root,
        targetWorkspaceId: registeredB.id,
        targetCwd: registeredB.root,
        startedAt: Date.now(),
        phase: 'moved',
      } satisfies SessionMoveIntent);

      const resumed = await manager2.resume(idDirectResume);
      expect(resumed).toBeDefined();
      expect(resumed!.accessor.get(ISessionContext).workspaceId).toBe(registeredB.id);
      expect(await docs2.get(SESSION_MOVE_INTENT_SCOPE, `${idDirectResume}.json`)).toBeUndefined();
      await manager2.close(idDirectResume);

      const sDual = await manager2.create({ workDir: env.wsA });
      const idDual = sDual.id;
      await manager2.close(idDual);
      const srcDualScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), idDual);
      const dstDualScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredB.id), idDual);
      await docs2.set(dstDualScope, 'state.json', {
        id: idDual,
        version: 2,
        cwd: registeredB.root,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        archived: false,
      });
      await docs2.set(SESSION_MOVE_INTENT_SCOPE, `${idDual}.json`, {
        version: 1,
        sessionId: idDual,
        sourceWorkspaceId: registeredA.id,
        sourceCwd: registeredA.root,
        targetWorkspaceId: registeredB.id,
        targetCwd: registeredB.root,
        startedAt: Date.now(),
        phase: 'moved',
      } satisfies SessionMoveIntent);

      await expect(recoverColdSessionMove(booted.app.accessor, idDual)).rejects.toThrow(/refusing destructive recovery/i);
      expect(existsSync(join(env.homeDir, srcDualScope, 'state.json'))).toBe(true);
      expect(existsSync(join(env.homeDir, dstDualScope, 'state.json'))).toBe(true);
      expect(await docs2.get(SESSION_MOVE_INTENT_SCOPE, `${idDual}.json`)).toBeDefined();

      const lock = await storage.acquireLock(SESSION_LOCK_SCOPE, sessionLockKey(srcDualScope), { waitForMs: 0, owner: { test: true } });
      try {
        let lockError: unknown;
        try {
          await recoverColdSessionMoveUnguarded(booted.app.accessor, idDual);
        } catch (error) {
          lockError = error;
        }
        expect(isStorageError(lockError, StorageErrors.codes.STORAGE_LOCKED)).toBe(true);
      } finally {
        await lock.release();
      }
      expect(await recoverPendingColdSessionMoves(booted.app.accessor)).toBe(0);
    } finally {
      await disposeBoot(booted);
      await rm(env.homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 30_000);

  it('prevents a waiting concurrent resume from a second manager from resurrecting a duplicate session in workspace A across a move', async () => {
    const env = await createBootstrappedHome('cold-move-r2-concurrent-');
    const booted1 = env.boot();
    await booted1.app.accessor.get(IConfigService).ready;
    const booted2 = env.boot();
    try {
      await booted2.app.accessor.get(IConfigService).ready;
      const workspaces1 = booted1.app.accessor.get(IWorkspaceService);
      const manager1 = booted1.app.accessor.get(ISessionManager);
      const manager2 = booted2.app.accessor.get(ISessionManager);

      const registeredA = await workspaces1.createOrTouch(env.wsA);
      const registeredB = await workspaces1.createOrTouch(env.wsB);
      const live = await manager1.create({ workDir: env.wsA });
      const sessionId = live.id;
      await manager1.close(sessionId);

      const srcScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), sessionId);
      const dstScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredB.id), sessionId);

      const originalMove = booted1.app.accessor.get(IFileSystemStorageService).moveDirectory.bind(
        booted1.app.accessor.get(IFileSystemStorageService),
      );
      let releaseMove!: () => void;
      const moveEntered = new Promise<void>((resolve) => {
        const storage1 = booted1.app.accessor.get(IFileSystemStorageService);
        vi.spyOn(storage1, 'moveDirectory').mockImplementationOnce(async (src, dst) => {
          resolve();
          await new Promise<void>((done) => {
            releaseMove = done;
          });
          await originalMove(src, dst);
        });
      });

      const moving = manager1.move!(sessionId, { targetWorkspaceId: registeredB.id });
      await moveEntered;

      const waitingResume = manager2.resume(sessionId, { waitForSessionMs: 5_000 });
      await new Promise((r) => setTimeout(r, 80));
      releaseMove();

      const [moveResult, resumedHandle] = await Promise.all([moving, waitingResume]);
      expect(moveResult.moved).toBe(true);
      expect(existsSync(join(env.homeDir, srcScope))).toBe(false);
      expect(existsSync(join(env.homeDir, dstScope, 'state.json'))).toBe(true);
      if (resumedHandle !== undefined) {
        expect(resumedHandle.accessor.get(ISessionContext).workspaceId).toBe(registeredB.id);
        await manager2.close(sessionId);
      }
      expect(existsSync(join(env.homeDir, srcScope))).toBe(false);
    } finally {
      await disposeBoot(booted2);
      await disposeBoot(booted1);
      await rm(env.homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 30_000);

  it('authoritatively updates runtime binding on >8 MiB checkpoint-missing journals and preserves trusted transcript receipts across move, crash-before-receipt-update, segmented journals, and newer protocol_version guard', async () => {
    const env = await createBootstrappedHome('cold-move-r3-r4-');
    let booted = env.boot();
    try {
      await booted.app.accessor.get(IConfigService).ready;
      const workspaces = booted.app.accessor.get(IWorkspaceService);
      const manager = booted.app.accessor.get(ISessionManager);
      const docs = booted.app.accessor.get(IAtomicDocumentStore);
      const storage = booted.app.accessor.get(IFileSystemStorageService);
      const appendLog = booted.app.accessor.get(IAppendLogStore);

      const registeredA = await workspaces.createOrTouch(env.wsA);
      const registeredB = await workspaces.createOrTouch(env.wsB);

      const sLarge = await manager.create({ workDir: env.wsA, mainAgentBinding: { profile: 'agent', model: 'm' } });
      const idLarge = sLarge.id;
      await manager.close(idLarge);

      const largeSourceScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), idLarge);
      const largeAgentScope = agentScopeOf(largeSourceScope, 'main');
      await rm(join(env.homeDir, largeAgentScope, 'replay-checkpoints'), { recursive: true, force: true });

      const padPayload = 'x'.repeat(256 * 1024);
      for (let i = 0; i < 34; i += 1) {
        appendLog.append(largeAgentScope, AGENT_WIRE_RECORD_KEY, {
          type: 'context.append_message',
          time: Date.now() + i,
          message: { role: 'user', content: [{ type: 'text', text: padPayload }] },
        });
      }
      await appendLog.flush(largeAgentScope, AGENT_WIRE_RECORD_KEY);
      const largeSize = await storage.size(largeAgentScope, AGENT_WIRE_RECORD_KEY);
      expect(largeSize).toBeGreaterThan(8 * 1024 * 1024);

      const movedLarge = await manager.move!(idLarge, { targetWorkspaceId: registeredB.id });
      expect(movedLarge.moved).toBe(true);
      const largeTargetScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredB.id), idLarge);
      const largeTargetWire = await readFile(join(env.homeDir, agentScopeOf(largeTargetScope, 'main'), AGENT_WIRE_RECORD_KEY), 'utf8');
      const bindingMatches = [...largeTargetWire.matchAll(/"type":"runtime\.set_binding"[^}\n]*"workspaceId":"([^"]+)"/g)].map((m) => m[1]);
      expect(bindingMatches).toEqual([registeredA.id, registeredB.id]);

      const resumedLarge = await manager.resume(idLarge);
      expect(resumedLarge).toBeDefined();
      expect(resumedLarge!.accessor.get(ISessionContext).workspaceId).toBe(registeredB.id);
      await manager.close(idLarge);

      const sNewer = await manager.create({ workDir: env.wsA });
      const idNewer = sNewer.id;
      await manager.close(idNewer);
      const newerScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), idNewer);
      const newerAgentScope = agentScopeOf(newerScope, 'main');
      const newerWirePath = join(env.homeDir, newerAgentScope, AGENT_WIRE_RECORD_KEY);
      await mkdir(join(env.homeDir, newerAgentScope), { recursive: true });
      const newerOriginal = `${JSON.stringify({ type: 'metadata', protocol_version: '999.0.0', created_at: Date.now() })}\n${JSON.stringify({ type: 'runtime.set_binding', workspaceId: registeredA.id, runtimeId: 'local', time: Date.now() })}\n`;
      await writeFile(newerWirePath, newerOriginal, 'utf8');
      const newerDry = await manager.move!(idNewer, { targetWorkspaceId: registeredB.id, dryRun: true });
      expect(newerDry.eligible).toBe(false);
      expect(newerDry.blockers.map((b) => b.code)).toContain('session_unsupported_wire_version');
      await expect(manager.move!(idNewer, { targetWorkspaceId: registeredB.id })).rejects.toThrow(/protocol_version 999\.0\.0/i);
      expect(await readFile(newerWirePath, 'utf8')).toBe(newerOriginal);

      const sTrusted = await manager.create({ workDir: env.wsA, mainAgentBinding: { profile: 'agent', model: 'm' } });
      const idTrusted = sTrusted.id;
      const mainAgent = sTrusted.accessor.get(IAgentLifecycleService).get('main')!;
      mainAgent.accessor.get(IWireService).appendRecord({
        type: 'context.append_message',
        time: Date.now(),
        message: { role: 'user', content: [{ type: 'text', text: 'trusted-history-turn' }] },
      });
      await mainAgent.accessor.get(IWireService).flush();
      await manager.close(idTrusted);

      const trustedSourceScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), idTrusted);
      const trustedSourceAgentScope = agentScopeOf(trustedSourceScope, 'main');
      const receiptBeforeBytes = await storage.read(trustedSourceAgentScope, WIRE_TRANSCRIPT_RECEIPT_KEY);
      const receiptBefore = parseWireTranscriptReceipt(JSON.parse(Buffer.from(receiptBeforeBytes!).toString('utf8')));
      expect(receiptBefore?.state).toBe('sealed');
      expect(receiptBefore?.trusted).toBe(true);

      const sealResult = await sealColdSegments(
        storage,
        trustedSourceAgentScope,
        AGENT_WIRE_RECORD_KEY,
        receiptBefore!.wire!.size,
        { segmentBytes: 256 },
      );
      expect(sealResult.segmentCount).toBeGreaterThan(0);

      const movedTrusted = await manager.move!(idTrusted, { targetWorkspaceId: registeredB.id });
      expect(movedTrusted.moved).toBe(true);

      const trustedTargetScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredB.id), idTrusted);
      const trustedTargetAgentScope = agentScopeOf(trustedTargetScope, 'main');
      const receiptAfterMoveBytes = await storage.read(trustedTargetAgentScope, WIRE_TRANSCRIPT_RECEIPT_KEY);
      const receiptAfterMove = parseWireTranscriptReceipt(JSON.parse(Buffer.from(receiptAfterMoveBytes!).toString('utf8')));
      expect(receiptAfterMove?.state).toBe('sealed');
      expect(receiptAfterMove?.trusted).toBe(true);
      expect(receiptAfterMove?.wire?.size).toBeGreaterThan(receiptBefore!.wire!.size);

      await storage.write(
        trustedTargetAgentScope,
        WIRE_TRANSCRIPT_RECEIPT_KEY,
        receiptBeforeBytes!,
        { atomic: true },
      );
      await docs.set(SESSION_MOVE_INTENT_SCOPE, `${idTrusted}.json`, {
        version: 1,
        sessionId: idTrusted,
        sourceWorkspaceId: registeredA.id,
        sourceCwd: registeredA.root,
        targetWorkspaceId: registeredB.id,
        targetCwd: registeredB.root,
        startedAt: Date.now(),
        phase: 'moved',
      } satisfies SessionMoveIntent);
      expect(await recoverColdSessionMove(booted.app.accessor, idTrusted)).toBe(true);
      const receiptRecoveredBytes = await storage.read(trustedTargetAgentScope, WIRE_TRANSCRIPT_RECEIPT_KEY);
      const receiptRecovered = parseWireTranscriptReceipt(JSON.parse(Buffer.from(receiptRecoveredBytes!).toString('utf8')));
      expect(receiptRecovered?.state).toBe('sealed');
      expect(receiptRecovered?.trusted).toBe(true);
      expect(receiptRecovered?.wire?.size).toBe(receiptAfterMove!.wire!.size);

      const resumedTrusted = await manager.resume(idTrusted);
      expect(resumedTrusted).toBeDefined();
      const resumedWire = resumedTrusted!.accessor.get(IAgentLifecycleService).get('main')!.accessor.get(IWireService);
      expect(await resumedWire.verifyTranscriptLiveEpoch?.()).toBe(true);
      await manager.close(idTrusted);

      await disposeBoot(booted);
      booted = env.boot();
      await booted.app.accessor.get(IConfigService).ready;
      const receiptAfterRestartBytes = await booted.app.accessor
        .get(IFileSystemStorageService)
        .read(trustedTargetAgentScope, WIRE_TRANSCRIPT_RECEIPT_KEY);
      const receiptAfterRestart = parseWireTranscriptReceipt(
        JSON.parse(Buffer.from(receiptAfterRestartBytes!).toString('utf8')),
      );
      expect(receiptAfterRestart?.state).toBe('sealed');
      expect(receiptAfterRestart?.trusted).toBe(true);
    } finally {
      await disposeBoot(booted);
      await rm(env.homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 45_000);

  it('rebases relative subdirectory cwd, updates custom.cwd, and rejects external cwd outside source workspace root', async () => {
    const env = await createBootstrappedHome('cold-move-r5-rebase-');
    const booted = env.boot();
    try {
      await booted.app.accessor.get(IConfigService).ready;
      const workspaces = booted.app.accessor.get(IWorkspaceService);
      const manager = booted.app.accessor.get(ISessionManager);
      const docs = booted.app.accessor.get(IAtomicDocumentStore);
      const index = booted.app.accessor.get(ISessionIndex);
      const instances = booted.app.accessor.get(IWorkspaceInstanceManager);

      const wsAPkg = join(env.wsA, 'pkg');
      const wsBPkg = join(env.wsB, 'pkg');
      const wsAOther = join(env.homeDir, 'ws-a-other');
      await mkdir(wsAPkg, { recursive: true });
      await mkdir(wsBPkg, { recursive: true });
      await mkdir(wsAOther, { recursive: true });

      const registeredA = await workspaces.createOrTouch(env.wsA);
      const registeredB = await workspaces.createOrTouch(env.wsB);

      const sSub = await manager.create({ workDir: env.wsA, workspaceId: registeredA.id });
      const idSub = sSub.id;
      await sSub.accessor.get(ISessionMetadata).update({
        cwd: wsAPkg,
        custom: { cwd: wsAPkg, keep: 1 },
      });
      await manager.close(idSub);
      await instances.close(registeredA.id);
      await rm(env.wsA, { recursive: true, force: true });

      const movedSub = await manager.move!(idSub, { targetWorkspaceId: registeredB.id });
      expect(movedSub.moved).toBe(true);
      expect(movedSub.targetCwd).toBe(wsBPkg);
      const targetSubScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredB.id), idSub);
      const subStateAfter = await docs.get<Record<string, unknown>>(targetSubScope, 'state.json');
      expect(subStateAfter?.['cwd']).toBe(wsBPkg);
      expect((subStateAfter?.['custom'] as Record<string, unknown> | undefined)?.['cwd']).toBe(wsBPkg);
      expect((await index.get(idSub))?.cwd).toBe(wsBPkg);

      const sMissingSub = await manager.create({ workDir: env.wsB, workspaceId: registeredB.id });
      const idMissingSub = sMissingSub.id;
      const missingSubdir = join(env.wsB, 'only-in-b');
      await mkdir(missingSubdir, { recursive: true });
      await sMissingSub.accessor.get(ISessionMetadata).update({ cwd: missingSubdir });
      await manager.close(idMissingSub);
      await mkdir(env.wsA, { recursive: true });
      const missingSubCheck = await manager.move!(idMissingSub, { targetWorkspaceId: registeredA.id, dryRun: true });
      expect(missingSubCheck.eligible).toBe(false);
      expect(missingSubCheck.blockers.map((b) => b.code)).toContain('target_workspace_invalid');

      const sExternal = await manager.create({ workDir: env.wsA, workspaceId: registeredA.id });
      const idExternal = sExternal.id;
      await sExternal.accessor.get(ISessionMetadata).update({ cwd: wsAOther });
      await manager.close(idExternal);

      const externalCheck = await manager.move!(idExternal, { targetWorkspaceId: registeredB.id, dryRun: true });
      expect(externalCheck.eligible).toBe(false);
      expect(externalCheck.blockers.map((b) => b.code)).toContain('target_path_invalid');
      await expect(manager.move!(idExternal, { targetWorkspaceId: registeredB.id })).rejects.toThrow(/outside source workspace root/i);
      expect((await readdir(join(env.homeDir, workspacePersistenceScope('sessions', registeredB.id)))).includes(idExternal)).toBe(false);
    } finally {
      await disposeBoot(booted);
      await rm(env.homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 30_000);

  it('guards cold detachSessionGroup across independent SessionManagers with cross-process lock and post-lock ownership verification (R2)', async () => {
    const env = await createBootstrappedHome('cold-move-r2-group-race-');
    const booted1 = env.boot();
    await booted1.app.accessor.get(IConfigService).ready;
    const booted2 = env.boot();
    try {
      await booted2.app.accessor.get(IConfigService).ready;
      const workspaces1 = booted1.app.accessor.get(IWorkspaceService);
      const manager1 = booted1.app.accessor.get(ISessionManager);
      const manager2 = booted2.app.accessor.get(ISessionManager);
      const index1 = booted1.app.accessor.get(ISessionIndex);
      const index2 = booted2.app.accessor.get(ISessionIndex);
      const mirror2 = booted2.app.accessor.get(ISessionIndexMirror);
      const storage2 = booted2.app.accessor.get(IFileSystemStorageService);
      const docs2 = booted2.app.accessor.get(IAtomicDocumentStore);

      const registeredA = await workspaces1.createOrTouch(env.wsA);
      const registeredB = await workspaces1.createOrTouch(env.wsB);

      const s1 = await manager1.create({ workDir: env.wsA });
      const id1 = s1.id;
      await manager1.close(id1);
      await manager1.ensureSessionGroup!(id1);
      await index2.prepare();
      expect((await index2.get(id1))?.workspaceId).toBe(registeredA.id);

      const srcScope1 = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), id1);
      const dstScope1 = sessionScopeOf(workspacePersistenceScope('sessions', registeredB.id), id1);

      const origAcquireLock = storage2.acquireLock.bind(storage2);
      const mirrorRecordSpy = vi.spyOn(mirror2, 'record');
      let releaseDetach!: () => void;
      const detachPausedBeforeLock = new Promise<void>((resolvePause) => {
        vi.spyOn(storage2, 'acquireLock').mockImplementationOnce(async (scope, key, options) => {
          resolvePause();
          await new Promise<void>((done) => {
            releaseDetach = done;
          });
          return origAcquireLock(scope, key, options);
        });
      });

      const detaching1 = manager2.detachSessionGroup!(id1);
      await detachPausedBeforeLock;

      const moved1 = await manager1.move!(id1, { targetWorkspaceId: registeredB.id });
      expect(moved1.moved).toBe(true);
      expect(moved1.targetWorkspaceId).toBe(registeredB.id);

      releaseDetach();
      let detachErr: unknown;
      try {
        await detaching1;
      } catch (error) {
        detachErr = error;
      }
      expect(detachErr).toBeInstanceOf(SessionOwnershipLostError);
      expect(existsSync(join(env.homeDir, srcScope1))).toBe(false);
      expect(existsSync(join(env.homeDir, srcScope1, 'state.json'))).toBe(false);
      expect(existsSync(join(env.homeDir, dstScope1, 'state.json'))).toBe(true);
      expect(mirrorRecordSpy).not.toHaveBeenCalled();
      expect((await index1.get(id1))?.workspaceId).toBe(registeredB.id);
      expect(await docs2.get(SESSION_MOVE_INTENT_SCOPE, `${id1}.json`)).toBeUndefined();
      expect(await recoverPendingColdSessionMoves(booted1.app.accessor)).toBe(0);

      const s2 = await manager1.create({ workDir: env.wsA });
      const id2 = s2.id;
      await manager1.close(id2);
      await manager1.ensureSessionGroup!(id2);
      const srcScope2 = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), id2);

      const origDocsSet = docs2.set.bind(docs2);
      let releaseWrite!: () => void;
      const detachPausedBeforeWrite = new Promise<void>((resolvePause) => {
        vi.spyOn(docs2, 'set').mockImplementationOnce(async (scope, key, value, options) => {
          resolvePause();
          await new Promise<void>((done) => {
            releaseWrite = done;
          });
          return origDocsSet(scope, key, value, options);
        });
      });

      const detaching2 = manager2.detachSessionGroup!(id2);
      await detachPausedBeforeWrite;

      let moveWhileLockedErr: unknown;
      try {
        await manager1.move!(id2, { targetWorkspaceId: registeredB.id });
      } catch (error) {
        moveWhileLockedErr = error;
      }
      expect(isError2(moveWhileLockedErr) && moveWhileLockedErr.code === StorageErrors.codes.STORAGE_LOCKED).toBe(true);

      releaseWrite();
      const detached2 = await detaching2;
      expect(detached2.detached).toBe(true);
      expect(existsSync(join(env.homeDir, srcScope2, 'state.json'))).toBe(true);

      const moved2 = await manager1.move!(id2, { targetWorkspaceId: registeredB.id });
      expect(moved2.moved).toBe(true);
      expect(existsSync(join(env.homeDir, srcScope2))).toBe(false);
    } finally {
      await disposeBoot(booted2);
      await disposeBoot(booted1);
      await rm(env.homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 30_000);

  it('refuses cold deletion under a materialized workspace controller while move lock is held or after session moved away (R2)', async () => {
    const env = await createBootstrappedHome('cold-move-r2-delete-');
    const booted1 = env.boot();
    await booted1.app.accessor.get(IConfigService).ready;
    const booted2 = env.boot();
    try {
      await booted2.app.accessor.get(IConfigService).ready;
      const workspaces1 = booted1.app.accessor.get(IWorkspaceService);
      const manager1 = booted1.app.accessor.get(ISessionManager);
      const manager2 = booted2.app.accessor.get(ISessionManager);
      const storage1 = booted1.app.accessor.get(IFileSystemStorageService);
      const index1 = booted1.app.accessor.get(ISessionIndex);

      const registeredA = await workspaces1.createOrTouch(env.wsA);
      const registeredB = await workspaces1.createOrTouch(env.wsB);

      const keepAlive = await manager1.create({ workDir: env.wsA });
      const target = await manager1.create({ workDir: env.wsA });
      const targetId = target.id;
      await manager1.close(targetId);
      await manager1.archive(targetId);

      const sourceScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), targetId);
      const moveLock = await storage1.acquireLock(SESSION_LOCK_SCOPE, sessionLockKey(sourceScope), {
        waitForMs: 0,
        owner: { op: 'cold-move', sessionId: targetId },
      });
      try {
        let deleteErr: unknown;
        try {
          await manager1.delete(targetId);
        } catch (error) {
          deleteErr = error;
        }
        expect(isStorageError(deleteErr, StorageErrors.codes.STORAGE_LOCKED)).toBe(true);
      } finally {
        await moveLock.release();
      }

      expect(existsSync(join(env.homeDir, sourceScope, 'state.json'))).toBe(true);
      const indexJsonlBefore = await readFile(join(env.homeDir, 'session_index.jsonl'), 'utf8');
      expect(indexJsonlBefore).not.toContain(`"sessionId":"${targetId}","deleted":true`);

      const moved = await manager2.move!(targetId, { targetWorkspaceId: registeredB.id });
      expect(moved.moved).toBe(true);
      expect(existsSync(join(env.homeDir, sourceScope))).toBe(false);

      const origGet = index1.get.bind(index1);
      const staleSummary = {
        id: targetId,
        workspaceId: registeredA.id,
        cwd: env.wsA,
        createdAt: 1,
        updatedAt: 1,
        archived: true,
      };
      const getSpy = vi.spyOn(index1, 'get').mockImplementation(async (id) =>
        id === targetId ? staleSummary : origGet(id),
      );
      try {
        await expect(manager1.delete(targetId)).rejects.toBeInstanceOf(SessionOwnershipLostError);
      } finally {
        getSpy.mockRestore();
      }

      const indexJsonlAfter = await readFile(join(env.homeDir, 'session_index.jsonl'), 'utf8');
      expect(indexJsonlAfter).not.toContain(`"sessionId":"${targetId}","deleted":true`);
      const targetScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredB.id), targetId);
      expect(existsSync(join(env.homeDir, targetScope, 'state.json'))).toBe(true);

      await manager1.close(keepAlive.id);
    } finally {
      await disposeBoot(booted2);
      await disposeBoot(booted1);
      await rm(env.homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 30_000);

  it('distinguishes target workspace root from subdirectory cwd in session_index.jsonl and recovery without polluting discovery or aliases, enabling unregistered B->C rebasing (R5)', async () => {
    const env = await createBootstrappedHome('cold-move-r5-source-root-');
    let booted = env.boot();
    try {
      await booted.app.accessor.get(IConfigService).ready;
      const wsC = join(env.homeDir, 'ws-c');
      const wsAPkg = join(env.wsA, 'pkg');
      const wsBPkg = join(env.wsB, 'pkg');
      const wsCPkg = join(wsC, 'pkg');
      await mkdir(wsAPkg, { recursive: true });
      await mkdir(wsBPkg, { recursive: true });
      await mkdir(wsCPkg, { recursive: true });

      const workspaces = booted.app.accessor.get(IWorkspaceService);
      const aliases = booted.app.accessor.get(IWorkspaceAliases);
      const manager = booted.app.accessor.get(ISessionManager);
      const docs = booted.app.accessor.get(IAtomicDocumentStore);
      const index = booted.app.accessor.get(ISessionIndex);

      const registeredA = await workspaces.createOrTouch(env.wsA);
      const registeredB = await workspaces.createOrTouch(env.wsB);
      const registeredC = await workspaces.createOrTouch(wsC);

      const session = await manager.create({ workDir: env.wsA, workspaceId: registeredA.id });
      const sessionId = session.id;
      await session.accessor.get(ISessionMetadata).update({
        cwd: wsAPkg,
        custom: { cwd: wsAPkg },
      });
      await manager.close(sessionId);

      const movedAB = await manager.move!(sessionId, { targetWorkspaceId: registeredB.id });
      expect(movedAB.moved).toBe(true);
      expect(movedAB.targetCwd).toBe(wsBPkg);

      const indexLines = (await readFile(join(env.homeDir, 'session_index.jsonl'), 'utf8'))
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { sessionId?: string; workDir?: string; sourceRoot?: string });
      const movedLine = indexLines.findLast((line) => line.sessionId === sessionId);
      expect(movedLine?.workDir).toBe(wsBPkg);
      expect(movedLine?.sourceRoot).toBe(registeredB.root);

      await disposeBoot(booted);
      booted = env.boot();
      await booted.app.accessor.get(IConfigService).ready;
      const workspaces2 = booted.app.accessor.get(IWorkspaceService);
      const aliases2 = booted.app.accessor.get(IWorkspaceAliases);
      const manager2 = booted.app.accessor.get(ISessionManager);
      const docs2 = booted.app.accessor.get(IAtomicDocumentStore);
      const index2 = booted.app.accessor.get(ISessionIndex);

      const discoveredList = await workspaces2.list();
      expect(discoveredList.some((ws) => ws.root === wsBPkg)).toBe(false);
      const wsBPkgKey = encodeWorkDirKey(wsBPkg);
      expect(await aliases2.resolveAliasIds(wsBPkgKey)).not.toContain(registeredB.id);
      expect(await aliases2.resolveAliasIds(registeredB.id)).not.toContain(wsBPkgKey);
      expect(await aliases2.resolveAliasIds(registeredB.id)).toContain(registeredB.id);

      await workspaces2.delete(registeredB.id);
      expect(await workspaces2.findRegisteredById(registeredB.id)).toBeUndefined();

      const dryBC = await manager2.move!(sessionId, { targetWorkspaceId: registeredC.id, dryRun: true });
      expect(dryBC.eligible).toBe(true);
      expect(dryBC.targetCwd).toBe(wsCPkg);

      const movedBC = await manager2.move!(sessionId, { targetWorkspaceId: registeredC.id });
      expect(movedBC.moved).toBe(true);
      expect(movedBC.targetCwd).toBe(wsCPkg);
      expect((await index2.get(sessionId))?.cwd).toBe(wsCPkg);

      const sRecover = await manager2.create({ workDir: env.wsA, workspaceId: registeredA.id });
      const recoverId = sRecover.id;
      await sRecover.accessor.get(ISessionMetadata).update({ cwd: wsAPkg });
      await manager2.close(recoverId);

      const srcRecoverDir = join(env.homeDir, sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), recoverId));
      const dstRecoverDir = join(env.homeDir, sessionScopeOf(workspacePersistenceScope('sessions', registeredB.id), recoverId));
      await mkdir(join(env.homeDir, workspacePersistenceScope('sessions', registeredB.id)), { recursive: true });
      await rename(srcRecoverDir, dstRecoverDir);
      await docs2.set(SESSION_MOVE_INTENT_SCOPE, `${recoverId}.json`, {
        version: 1,
        sessionId: recoverId,
        sourceWorkspaceId: registeredA.id,
        sourceCwd: wsAPkg,
        targetWorkspaceId: registeredB.id,
        targetWorkspaceRoot: registeredB.root,
        targetCwd: wsBPkg,
        startedAt: Date.now(),
        phase: 'moved',
      } satisfies SessionMoveIntent);

      expect(await recoverColdSessionMove(booted.app.accessor, recoverId)).toBe(true);
      const dryRecoveredBC = await manager2.move!(recoverId, { targetWorkspaceId: registeredC.id, dryRun: true });
      expect(dryRecoveredBC.eligible).toBe(true);
      expect(dryRecoveredBC.targetCwd).toBe(wsCPkg);

      expect(await aliases2.resolveAliasIds(wsBPkgKey)).not.toContain(registeredB.id);
      expect(await docs2.get(SESSION_MOVE_INTENT_SCOPE, `${recoverId}.json`)).toBeUndefined();
      expect(await index2.get(sessionId)).toBeDefined();
    } finally {
      await disposeBoot(booted);
      await rm(env.homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 40_000);

  it('performs strictly zero filesystem writes during dry_run across missing agent dir, existing/sealed wire, and held move lock (R9)', async () => {
    const env = await createBootstrappedHome('cold-move-r9-readonly-dryrun-');
    const booted = env.boot();
    try {
      await booted.app.accessor.get(IConfigService).ready;
      const workspaces = booted.app.accessor.get(IWorkspaceService);
      const manager = booted.app.accessor.get(ISessionManager);
      const storage = booted.app.accessor.get(IFileSystemStorageService);
      const appendLog = booted.app.accessor.get(IAppendLogStore);
      const index = booted.app.accessor.get(ISessionIndex);

      const registeredA = await workspaces.createOrTouch(env.wsA);
      const registeredB = await workspaces.createOrTouch(env.wsB);

      const sMissing = await manager.create({ workDir: env.wsA });
      const idMissing = sMissing.id;
      await manager.close(idMissing);
      const missingSourceScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), idMissing);
      const missingAgentDir = join(env.homeDir, agentScopeOf(missingSourceScope, 'main'));
      await rm(missingAgentDir, { recursive: true, force: true });

      const sSealed = await manager.create({ workDir: env.wsA, mainAgentBinding: { profile: 'agent', model: 'm' } });
      const idSealed = sSealed.id;
      await manager.close(idSealed);
      const sealedSourceScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), idSealed);
      const sealedAgentScope = agentScopeOf(sealedSourceScope, 'main');
      for (let i = 0; i < 6; i += 1) {
        appendLog.append(sealedAgentScope, AGENT_WIRE_RECORD_KEY, {
          type: 'context.append_message',
          time: Date.now() + i,
          message: { role: 'user', content: [{ type: 'text', text: `sealed-dry-run-record-${i}-${'a'.repeat(128)}` }] },
        });
      }
      await appendLog.flush(sealedAgentScope, AGENT_WIRE_RECORD_KEY);
      const sealedSize = (await storage.size(sealedAgentScope, AGENT_WIRE_RECORD_KEY))!;
      const sealedRes = await sealColdSegments(storage, sealedAgentScope, AGENT_WIRE_RECORD_KEY, sealedSize, { segmentBytes: 256 });
      expect(sealedRes.segmentCount).toBeGreaterThan(0);

      const sLocked = await manager.create({ workDir: env.wsA });
      const idLocked = sLocked.id;
      await manager.close(idLocked);
      const lockedSourceScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), idLocked);

      await index.prepare();

      const snapshotTree = async (rootDir: string): Promise<string[]> => {
        if (!existsSync(rootDir)) return [];
        const entries: string[] = [];
        const walk = async (dir: string, prefix: string): Promise<void> => {
          const items = (await readdir(dir, { withFileTypes: true })).toSorted((a, b) => a.name.localeCompare(b.name));
          for (const item of items) {
            const rel = prefix === '' ? item.name : `${prefix}/${item.name}`;
            entries.push(item.isDirectory() ? `${rel}/` : rel);
            if (item.isDirectory()) {
              await walk(join(dir, item.name), rel);
            }
          }
        };
        await walk(rootDir, '');
        return entries;
      };

      const runWriteDenied = async <T>(fn: () => Promise<T>): Promise<{ readonly result: T; readonly writeCalls: readonly string[] }> => {
        const writeCalls: string[] = [];
        const deny = (op: string) => () => {
          writeCalls.push(op);
          const err = Object.assign(new Error(`EACCES: write denied during dry_run (${op})`), { code: 'EACCES' });
          return Promise.reject(err);
        };
        const origOpen = fsp.open.bind(fsp);
        const spies = [
          vi.spyOn(fsp, 'mkdir').mockImplementation(deny('mkdir') as never),
          vi.spyOn(fsp, 'writeFile').mockImplementation(deny('writeFile') as never),
          vi.spyOn(fsp, 'rename').mockImplementation(deny('rename') as never),
          vi.spyOn(fsp, 'link').mockImplementation(deny('link') as never),
          vi.spyOn(fsp, 'unlink').mockImplementation(deny('unlink') as never),
          vi.spyOn(fsp, 'open').mockImplementation((async (path, flags, mode) => {
            if (typeof flags === 'string' && flags !== 'r') {
              writeCalls.push(`open:${flags}`);
              throw Object.assign(new Error(`EACCES: open-write denied during dry_run (${flags})`), { code: 'EACCES' });
            }
            return origOpen(path, flags, mode);
          }) as typeof fsp.open),
          vi.spyOn(storage, 'write').mockImplementation(deny('storage.write') as never),
          vi.spyOn(storage, 'append').mockImplementation(deny('storage.append') as never),
          vi.spyOn(storage, 'delete').mockImplementation(deny('storage.delete') as never),
          vi.spyOn(storage, 'acquireLock').mockImplementation(deny('storage.acquireLock') as never),
          vi.spyOn(storage, 'moveDirectory').mockImplementation(deny('storage.moveDirectory') as never),
        ];
        try {
          const result = await fn();
          return { result, writeCalls };
        } finally {
          for (const spy of spies) spy.mockRestore();
        }
      };

      const sessionsRootDir = join(env.homeDir, 'sessions');
      const locksRootDir = join(env.homeDir, SESSION_LOCK_SCOPE);
      await rm(locksRootDir, { recursive: true, force: true });

      const treeBeforeMissing = await snapshotTree(sessionsRootDir);
      const { result: dryMissing, writeCalls: missingWrites } = await runWriteDenied(() =>
        moveColdSession(booted.app.accessor, idMissing, { targetWorkspaceId: registeredB.id, dryRun: true }),
      );
      expect(missingWrites).toEqual([]);
      expect(dryMissing.eligible).toBe(true);
      expect(dryMissing.blockers).toEqual([]);
      expect(existsSync(missingAgentDir)).toBe(false);
      expect(await snapshotTree(sessionsRootDir)).toEqual(treeBeforeMissing);
      expect(existsSync(locksRootDir)).toBe(false);

      await rm(join(env.homeDir, sealedAgentScope, `${AGENT_WIRE_RECORD_KEY}.readers`), { recursive: true, force: true });
      await rm(join(env.homeDir, sealedAgentScope, `${AGENT_WIRE_RECORD_KEY}.cold.lock`), { recursive: true, force: true });
      const treeBeforeSealed = await snapshotTree(sessionsRootDir);
      const { result: drySealed, writeCalls: sealedWrites } = await runWriteDenied(() =>
        moveColdSession(booted.app.accessor, idSealed, { targetWorkspaceId: registeredB.id, dryRun: true }),
      );
      expect(sealedWrites).toEqual([]);
      expect(drySealed.eligible).toBe(true);
      expect(drySealed.blockers).toEqual([]);
      const treeAfterSealed = await snapshotTree(sessionsRootDir);
      expect(treeAfterSealed).toEqual(treeBeforeSealed);
      expect(treeAfterSealed.some((entry) => entry.includes('.cold.lock') || entry.includes('.readers'))).toBe(false);

      const moveLock = await storage.acquireLock(SESSION_LOCK_SCOPE, sessionLockKey(lockedSourceScope), {
        waitForMs: 0,
        owner: { op: 'cold-move', sessionId: idLocked },
      });
      try {
        await rm(join(env.homeDir, lockedSourceScope), { recursive: true, force: true });
        const treeBeforeLocked = await snapshotTree(sessionsRootDir);
        const { result: dryLocked, writeCalls: lockedWrites } = await runWriteDenied(() =>
          moveColdSession(booted.app.accessor, idLocked, { targetWorkspaceId: registeredB.id, dryRun: true }),
        );
        expect(lockedWrites).toEqual([]);
        expect(dryLocked.eligible).toBe(false);
        expect(dryLocked.blockers.map((b) => b.code)).toContain('session_locked');
        expect(existsSync(join(env.homeDir, lockedSourceScope))).toBe(false);
        expect(await snapshotTree(sessionsRootDir)).toEqual(treeBeforeLocked);
      } finally {
        await moveLock.release();
      }
    } finally {
      await disposeBoot(booted);
      await rm(env.homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 30_000);

  it('drains SessionIndexMirror before releasing cold-write locks and re-reads index under lock for archiveSessionFamily (R2)', async () => {
    const env = await createBootstrappedHome('cold-move-r2-mirror-drain-');
    const booted1 = env.boot();
    await booted1.app.accessor.get(IConfigService).ready;
    const booted2 = env.boot();
    try {
      await booted2.app.accessor.get(IConfigService).ready;
      const workspaces1 = booted1.app.accessor.get(IWorkspaceService);
      const manager1 = booted1.app.accessor.get(ISessionManager);
      const index1 = booted1.app.accessor.get(ISessionIndex);
      const manager2 = booted2.app.accessor.get(ISessionManager);
      const index2 = booted2.app.accessor.get(ISessionIndex);

      const registeredA = await workspaces1.createOrTouch(env.wsA);
      const registeredB = await workspaces1.createOrTouch(env.wsB);
      await index1.prepare();
      await index2.prepare();

      const cases: readonly { readonly name: string; readonly mutate: (id: string) => Promise<void> }[] = [
        {
          name: 'ensureSessionGroup',
          mutate: async (id) => {
            await manager1.ensureSessionGroup!(id);
          },
        },
        {
          name: 'detachSessionGroup',
          mutate: async (id) => {
            await manager1.detachSessionGroup!(id);
          },
        },
        {
          name: 'archive',
          mutate: async (id) => {
            await manager1.archive(id);
          },
        },
        {
          name: 'updateColdSessionProfile',
          mutate: async (id) => {
            await updateColdSessionProfile(booted1.app.accessor, id, { title: 'cold-patched-title' });
          },
        },
      ];

      for (const testCase of cases) {
        const created = await manager1.create({ workDir: env.wsA });
        const id = created.id;
        await manager1.close(id);

        await testCase.mutate(id);

        const moved = await manager2.move!(id, { targetWorkspaceId: registeredB.id });
        expect(moved.moved, testCase.name).toBe(true);

        await new Promise((resolve) => setTimeout(resolve, 220));

        const srcScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), id);
        const dstScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredB.id), id);
        expect(existsSync(join(env.homeDir, srcScope, 'state.json')), testCase.name).toBe(false);
        expect(existsSync(join(env.homeDir, dstScope, 'state.json')), testCase.name).toBe(true);
        expect((await index2.get(id))?.workspaceId, testCase.name).toBe(registeredB.id);
        expect((await index1.get(id))?.workspaceId, testCase.name).toBe(registeredB.id);
      }

      const famSession = await manager1.create({ workDir: env.wsA });
      const famId = famSession.id;
      await manager1.close(famId);

      const staleSummary = (await index1.get(famId))!;
      expect(staleSummary.workspaceId).toBe(registeredA.id);
      const archiveFamilySpy = vi.spyOn(index1, 'archiveFamily').mockImplementationOnce(async () => {
        const moved = await manager2.move!(famId, { targetWorkspaceId: registeredB.id });
        expect(moved.moved).toBe(true);
        return [staleSummary];
      });
      try {
        const outcomes = await archiveSessionFamily(booted1.app.accessor, famId);
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0]?.ok).toBe(false);
        expect(outcomes[0]?.ok === false && outcomes[0].reason).toBe('not_found');
      } finally {
        archiveFamilySpy.mockRestore();
      }
      const famSrcScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), famId);
      const famDstScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredB.id), famId);
      expect(existsSync(join(env.homeDir, famSrcScope))).toBe(false);
      expect(existsSync(join(env.homeDir, famDstScope, 'state.json'))).toBe(true);
      expect((await index2.get(famId))?.workspaceId).toBe(registeredB.id);
    } finally {
      await disposeBoot(booted2);
      await disposeBoot(booted1);
      await rm(env.homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 45_000);

  it('preserves move intent when session_index.jsonl append fails and recovers sourceRoot for unregistered B->C rebasing (R5)', async () => {
    const env = await createBootstrappedHome('cold-move-r5-index-fail-');
    let booted = env.boot();
    try {
      await booted.app.accessor.get(IConfigService).ready;
      const wsC = join(env.homeDir, 'ws-c');
      const wsAPkg = join(env.wsA, 'pkg');
      const wsBPkg = join(env.wsB, 'pkg');
      const wsCPkg = join(wsC, 'pkg');
      await mkdir(wsAPkg, { recursive: true });
      await mkdir(wsBPkg, { recursive: true });
      await mkdir(wsCPkg, { recursive: true });

      const workspaces = booted.app.accessor.get(IWorkspaceService);
      const manager = booted.app.accessor.get(ISessionManager);
      const appendLog = booted.app.accessor.get(IAppendLogStore);
      const docs = booted.app.accessor.get(IAtomicDocumentStore);

      const registeredA = await workspaces.createOrTouch(env.wsA);
      const registeredB = await workspaces.createOrTouch(env.wsB);
      const registeredC = await workspaces.createOrTouch(wsC);

      const session = await manager.create({ workDir: env.wsA, workspaceId: registeredA.id });
      const sessionId = session.id;
      await session.accessor.get(ISessionMetadata).update({ cwd: wsAPkg, custom: { cwd: wsAPkg } });
      await manager.close(sessionId);

      const origAppend = appendLog.append.bind(appendLog);
      const appendSpy = vi.spyOn(appendLog, 'append').mockImplementation((scope, key, record) => {
        if (scope === '' && key === 'session_index.jsonl') {
          throw Object.assign(new Error('EACCES: simulated session_index.jsonl append failure'), { code: 'EACCES' });
        }
        return origAppend(scope, key, record);
      });

      try {
        await expect(manager.move!(sessionId, { targetWorkspaceId: registeredB.id })).rejects.toThrow(/EACCES/);
      } finally {
        appendSpy.mockRestore();
      }

      const retainedIntent = await docs.get<SessionMoveIntent>(SESSION_MOVE_INTENT_SCOPE, `${sessionId}.json`);
      expect(retainedIntent).toBeDefined();
      expect(retainedIntent?.phase).toBe('rewritten');
      expect(retainedIntent?.targetWorkspaceRoot).toBe(registeredB.root);

      const indexBeforeRecovery = existsSync(join(env.homeDir, 'session_index.jsonl'))
        ? await readFile(join(env.homeDir, 'session_index.jsonl'), 'utf8')
        : '';
      expect(indexBeforeRecovery).not.toContain(registeredB.id);

      await disposeBoot(booted);
      booted = env.boot();
      await booted.app.accessor.get(IConfigService).ready;
      const workspaces2 = booted.app.accessor.get(IWorkspaceService);
      const manager2 = booted.app.accessor.get(ISessionManager);
      const docs2 = booted.app.accessor.get(IAtomicDocumentStore);

      await recoverColdSessionMove(booted.app.accessor, sessionId);
      expect(await docs2.get(SESSION_MOVE_INTENT_SCOPE, `${sessionId}.json`)).toBeUndefined();

      const indexLines = (await readFile(join(env.homeDir, 'session_index.jsonl'), 'utf8'))
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { sessionId?: string; workDir?: string; sourceRoot?: string });
      const recoveredLine = indexLines.findLast((line) => line.sessionId === sessionId);
      expect(recoveredLine?.workDir).toBe(wsBPkg);
      expect(recoveredLine?.sourceRoot).toBe(registeredB.root);

      await workspaces2.delete(registeredB.id);
      const dryBC = await manager2.move!(sessionId, { targetWorkspaceId: registeredC.id, dryRun: true });
      expect(dryBC.eligible).toBe(true);
      expect(dryBC.targetCwd).toBe(wsCPkg);
    } finally {
      await disposeBoot(booted);
      await rm(env.homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 40_000);

  it('performs zero writes during dry_run with unwarmed index and orphan .tmp / .tmp.*.ready files while reporting ambiguity (R9)', async () => {
    const env = await createBootstrappedHome('cold-move-r9-orphans-');
    let booted = env.boot();
    try {
      await booted.app.accessor.get(IConfigService).ready;
      const workspaces = booted.app.accessor.get(IWorkspaceService);
      const manager = booted.app.accessor.get(ISessionManager);

      const registeredA = await workspaces.createOrTouch(env.wsA);
      const registeredB = await workspaces.createOrTouch(env.wsB);

      const sClean = await manager.create({ workDir: env.wsA });
      const idClean = sClean.id;
      await manager.close(idClean);

      const sOrphanState = await manager.create({ workDir: env.wsA });
      const idOrphanState = sOrphanState.id;
      await manager.close(idOrphanState);

      const sOrphanIntent = await manager.create({ workDir: env.wsA });
      const idOrphanIntent = sOrphanIntent.id;
      await manager.close(idOrphanIntent);

      const sOrphanWire = await manager.create({ workDir: env.wsA });
      const idOrphanWire = sOrphanWire.id;
      await manager.close(idOrphanWire);

      await disposeBoot(booted);

      const cleanScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), idClean);
      const cleanTmpIncomplete = join(env.homeDir, cleanScope, 'state.json.tmp.999999.deadbeef');
      await writeFile(cleanTmpIncomplete, '{"incomplete":true}');

      const orphanStateScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), idOrphanState);
      const orphanStatePath = join(env.homeDir, orphanStateScope, 'state.json');
      const orphanStateReadyPath = `${orphanStatePath}.tmp.999999.deadbeef.ready`;
      await rename(orphanStatePath, orphanStateReadyPath);

      const intentDir = join(env.homeDir, SESSION_MOVE_INTENT_SCOPE);
      await mkdir(intentDir, { recursive: true });
      const orphanIntentReadyPath = join(intentDir, `${idOrphanIntent}.json.tmp.999999.deadbeef.ready`);
      await writeFile(
        orphanIntentReadyPath,
        JSON.stringify({
          version: 1,
          sessionId: idOrphanIntent,
          sourceWorkspaceId: registeredA.id,
          targetWorkspaceId: registeredB.id,
          targetCwd: env.wsB,
          startedAt: Date.now(),
          phase: 'prepared',
        }),
      );

      const orphanWireScope = agentScopeOf(
        sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), idOrphanWire),
        'main',
      );
      await mkdir(join(env.homeDir, orphanWireScope), { recursive: true });
      const orphanManifestReadyPath = join(
        env.homeDir,
        orphanWireScope,
        `${AGENT_WIRE_RECORD_KEY}.cold-manifest.json.tmp.999999.deadbeef.ready`,
      );
      await writeFile(orphanManifestReadyPath, '{"format":2}');

      booted = env.boot();
      await booted.app.accessor.get(IConfigService).ready;
      const storage = booted.app.accessor.get(IFileSystemStorageService);
      const index = booted.app.accessor.get(ISessionIndex);
      expect(index.status().state).toBe('uninitialized');

      const writeCalls: string[] = [];
      const deny = (op: string) => () => {
        writeCalls.push(op);
        return Promise.reject(Object.assign(new Error(`EACCES: write denied (${op})`), { code: 'EACCES' }));
      };
      const origOpen = fsp.open.bind(fsp);
      const spies = [
        vi.spyOn(fsp, 'mkdir').mockImplementation(deny('mkdir') as never),
        vi.spyOn(fsp, 'writeFile').mockImplementation(deny('writeFile') as never),
        vi.spyOn(fsp, 'rename').mockImplementation(deny('rename') as never),
        vi.spyOn(fsp, 'link').mockImplementation(deny('link') as never),
        vi.spyOn(fsp, 'unlink').mockImplementation(deny('unlink') as never),
        vi.spyOn(fsp, 'open').mockImplementation((async (path, flags, mode) => {
          if (typeof flags === 'string' && flags !== 'r') {
            writeCalls.push(`open:${flags}`);
            throw Object.assign(new Error(`EACCES: open-write denied (${flags})`), { code: 'EACCES' });
          }
          return origOpen(path, flags, mode);
        }) as typeof fsp.open),
        vi.spyOn(storage, 'write').mockImplementation(deny('storage.write') as never),
        vi.spyOn(storage, 'append').mockImplementation(deny('storage.append') as never),
        vi.spyOn(storage, 'delete').mockImplementation(deny('storage.delete') as never),
        vi.spyOn(storage, 'acquireLock').mockImplementation(deny('storage.acquireLock') as never),
        vi.spyOn(storage, 'moveDirectory').mockImplementation(deny('storage.moveDirectory') as never),
      ];
      try {
        const dryClean = await moveColdSession(booted.app.accessor, idClean, {
          targetWorkspaceId: registeredB.id,
          dryRun: true,
        });
        expect(dryClean.eligible).toBe(true);
        expect(existsSync(cleanTmpIncomplete)).toBe(true);
        expect(index.status().state).toBe('uninitialized');

        const dryOrphanState = await moveColdSession(booted.app.accessor, idOrphanState, {
          targetWorkspaceId: registeredB.id,
          dryRun: true,
        });
        expect(dryOrphanState.eligible).toBe(false);
        expect(dryOrphanState.blockers.map((b) => b.code)).toContain('session_unsettled_work');
        expect(existsSync(orphanStatePath)).toBe(false);
        expect(existsSync(orphanStateReadyPath)).toBe(true);

        const dryOrphanIntent = await moveColdSession(booted.app.accessor, idOrphanIntent, {
          targetWorkspaceId: registeredB.id,
          dryRun: true,
        });
        expect(dryOrphanIntent.eligible).toBe(false);
        expect(dryOrphanIntent.blockers.map((b) => b.code)).toContain('move_in_progress');
        expect(existsSync(orphanIntentReadyPath)).toBe(true);

        const dryOrphanWire = await moveColdSession(booted.app.accessor, idOrphanWire, {
          targetWorkspaceId: registeredB.id,
          dryRun: true,
        });
        expect(dryOrphanWire.eligible).toBe(false);
        expect(dryOrphanWire.blockers.map((b) => b.code)).toContain('session_unsettled_work');
        expect(existsSync(orphanManifestReadyPath)).toBe(true);

        expect(writeCalls).toEqual([]);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    } finally {
      await disposeBoot(booted);
      await rm(env.homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 40_000);

  it('prevents stale cross-workspace mirror flushes across resident archive, no-change ensure backfill, and failed-drain retry (R2)', async () => {
    const env = await createBootstrappedHome('cold-move-r2-mirror-gate-');
    const booted1 = env.boot();
    await booted1.app.accessor.get(IConfigService).ready;
    const booted2 = env.boot();
    try {
      await booted2.app.accessor.get(IConfigService).ready;
      const workspaces1 = booted1.app.accessor.get(IWorkspaceService);
      const manager1 = booted1.app.accessor.get(ISessionManager);
      const index1 = booted1.app.accessor.get(ISessionIndex);
      const mirror1 = booted1.app.accessor.get(ISessionIndexMirror);
      const queryStore1 = booted1.app.accessor.get(IQueryStore);
      const manager2 = booted2.app.accessor.get(ISessionManager);
      const index2 = booted2.app.accessor.get(ISessionIndex);

      const registeredA = await workspaces1.createOrTouch(env.wsA);
      const registeredB = await workspaces1.createOrTouch(env.wsB);
      await Promise.all([index1.prepare(), index2.prepare()]);

      const s1 = await manager1.create({ workDir: env.wsA, workspaceId: registeredA.id });
      const s1Id = s1.id;
      await manager1.archive(s1Id);
      expect((await manager2.move!(s1Id, { targetWorkspaceId: registeredB.id })).moved).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 220));
      expect((await index1.get(s1Id))?.workspaceId).toBe(registeredB.id);
      expect((await index2.get(s1Id))?.workspaceId).toBe(registeredB.id);

      const s2 = await manager1.create({ workDir: env.wsA, workspaceId: registeredA.id });
      const s2Id = s2.id;
      await manager1.close(s2Id);
      await ensureSessionGroupUnguarded(booted1.app.accessor, s2Id);
      await index1.remove(s2Id);
      await ensureSessionGroupUnguarded(booted1.app.accessor, s2Id);
      expect((await manager2.move!(s2Id, { targetWorkspaceId: registeredB.id })).moved).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 220));
      expect((await index1.get(s2Id))?.workspaceId).toBe(registeredB.id);
      expect((await index2.get(s2Id))?.workspaceId).toBe(registeredB.id);

      const s3 = await manager1.create({ workDir: env.wsA, workspaceId: registeredA.id });
      const s3Id = s3.id;
      await manager1.close(s3Id);
      await ensureSessionGroupUnguarded(booted1.app.accessor, s3Id);

      const origBatch = queryStore1.batch.bind(queryStore1);
      let failOnce = true;
      const batchSpy = vi.spyOn(queryStore1, 'batch').mockImplementation(async (ops) => {
        if (failOnce) {
          failOnce = false;
          throw Object.assign(new Error('SQLITE_BUSY: simulated mirror flush contention'), { code: 'SQLITE_BUSY' });
        }
        return origBatch(ops);
      });
      try {
        await detachSessionGroupUnguarded(booted1.app.accessor, s3Id);
      } finally {
        batchSpy.mockRestore();
      }
      expect(mirror1.pending().some((entry) => entry.id === s3Id)).toBe(true);
      expect((await manager2.move!(s3Id, { targetWorkspaceId: registeredB.id })).moved).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 260));
      expect(mirror1.pending().some((entry) => entry.id === s3Id)).toBe(false);
      expect((await index1.get(s3Id))?.workspaceId).toBe(registeredB.id);
      expect((await index2.get(s3Id))?.workspaceId).toBe(registeredB.id);
    } finally {
      await disposeBoot(booted1);
      await disposeBoot(booted2);
      await rm(env.homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 45_000);

  it('never falls back to index.get or mutates storage/queryStore during dry_run on warmed index with missing state+tmp or wire-only sessions (R9)', async () => {
    const env = await createBootstrappedHome('cold-move-r9-warmed-nofallback-');
    const booted = env.boot();
    try {
      await booted.app.accessor.get(IConfigService).ready;
      const workspaces = booted.app.accessor.get(IWorkspaceService);
      const manager = booted.app.accessor.get(ISessionManager);
      const index = booted.app.accessor.get(ISessionIndex);
      const storage = booted.app.accessor.get(IFileSystemStorageService);
      const appendLog = booted.app.accessor.get(IAppendLogStore);
      const queryStore = booted.app.accessor.get(IQueryStore);

      const registeredA = await workspaces.createOrTouch(env.wsA);
      const registeredB = await workspaces.createOrTouch(env.wsB);

      const sTmpOnly = await manager.create({ workDir: env.wsA, workspaceId: registeredA.id });
      const idTmpOnly = sTmpOnly.id;
      await manager.close(idTmpOnly);

      const sWireOnly = await manager.create({ workDir: env.wsA, workspaceId: registeredA.id });
      const idWireOnly = sWireOnly.id;
      await manager.close(idWireOnly);
      const wireOnlyScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), idWireOnly);
      const wireOnlyAgentScope = agentScopeOf(wireOnlyScope, 'main');
      appendLog.append(wireOnlyAgentScope, AGENT_WIRE_RECORD_KEY, {
        type: 'metadata',
        time: Date.now(),
        protocol_version: '1.1',
      });
      await appendLog.flush(wireOnlyAgentScope, AGENT_WIRE_RECORD_KEY);

      await index.prepare();
      expect(index.status().state).toBe('ready');
      await index.remove(idTmpOnly);
      await index.remove(idWireOnly);

      const tmpOnlyScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), idTmpOnly);
      const tmpOnlyStatePath = join(env.homeDir, tmpOnlyScope, 'state.json');
      const tmpOnlyIncompletePath = `${tmpOnlyStatePath}.tmp.999999.deadbeef`;
      await rm(tmpOnlyStatePath);
      await writeFile(tmpOnlyIncompletePath, '{"incomplete":true}');
      await rm(join(env.homeDir, wireOnlyScope, 'state.json'));

      const writeCalls: string[] = [];
      const deny = (op: string) => () => {
        writeCalls.push(op);
        return Promise.reject(Object.assign(new Error(`EACCES: write denied (${op})`), { code: 'EACCES' }));
      };
      const origOpen = fsp.open.bind(fsp);
      const batchSpy = vi.spyOn(queryStore, 'batch');
      const spies = [
        vi.spyOn(fsp, 'mkdir').mockImplementation(deny('mkdir') as never),
        vi.spyOn(fsp, 'writeFile').mockImplementation(deny('writeFile') as never),
        vi.spyOn(fsp, 'rename').mockImplementation(deny('rename') as never),
        vi.spyOn(fsp, 'link').mockImplementation(deny('link') as never),
        vi.spyOn(fsp, 'unlink').mockImplementation(deny('unlink') as never),
        vi.spyOn(fsp, 'open').mockImplementation((async (path, flags, mode) => {
          if (typeof flags === 'string' && flags !== 'r') {
            writeCalls.push(`open:${flags}`);
            throw Object.assign(new Error(`EACCES: open-write denied (${flags})`), { code: 'EACCES' });
          }
          return origOpen(path, flags, mode);
        }) as typeof fsp.open),
        vi.spyOn(storage, 'write').mockImplementation(deny('storage.write') as never),
        vi.spyOn(storage, 'append').mockImplementation(deny('storage.append') as never),
        vi.spyOn(storage, 'delete').mockImplementation(deny('storage.delete') as never),
        vi.spyOn(storage, 'acquireLock').mockImplementation(deny('storage.acquireLock') as never),
        vi.spyOn(storage, 'moveDirectory').mockImplementation(deny('storage.moveDirectory') as never),
      ];
      try {
        for (const targetId of [idTmpOnly, idWireOnly]) {
          let err: unknown;
          try {
            await moveColdSession(booted.app.accessor, targetId, {
              targetWorkspaceId: registeredB.id,
              dryRun: true,
            });
          } catch (error) {
            err = error;
          }
          expect(isError2(err) && err.code === ErrorCodes.SESSION_NOT_FOUND).toBe(true);
        }
        expect(writeCalls).toEqual([]);
        expect(batchSpy).not.toHaveBeenCalled();
        expect(existsSync(tmpOnlyIncompletePath)).toBe(true);
      } finally {
        batchSpy.mockRestore();
        for (const spy of spies) spy.mockRestore();
      }
    } finally {
      await disposeBoot(booted);
      await rm(env.homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 40_000);

  it('blocks dry_run and execute via unified authoritative linked-child discovery for created_by_session_id, ready-temp state, and unsynced children (R9)', async () => {
    const env = await createBootstrappedHome('cold-move-r9-linked-children-');
    const booted = env.boot();
    try {
      await booted.app.accessor.get(IConfigService).ready;
      const workspaces = booted.app.accessor.get(IWorkspaceService);
      const manager = booted.app.accessor.get(ISessionManager);
      const index = booted.app.accessor.get(ISessionIndex);
      const storage = booted.app.accessor.get(IFileSystemStorageService);

      const registeredA = await workspaces.createOrTouch(env.wsA);
      const registeredB = await workspaces.createOrTouch(env.wsB);

      const parent1 = await manager.create({ workDir: env.wsA, workspaceId: registeredA.id });
      const parent1Id = parent1.id;
      await manager.close(parent1Id);

      const childCreated = await manager.create({ workDir: env.wsA, workspaceId: registeredA.id });
      const childCreatedId = childCreated.id;
      await childCreated.accessor.get(ISessionMetadata).update({
        custom: { [CREATED_BY_SESSION_ID_KEY]: parent1Id },
      });
      await manager.close(childCreatedId);

      const childOrphanReady = await manager.create({ workDir: env.wsA, workspaceId: registeredA.id });
      const childOrphanReadyId = childOrphanReady.id;
      await childOrphanReady.accessor.get(ISessionMetadata).update({
        custom: { [CREATED_BY_SESSION_ID_KEY]: parent1Id },
      });
      await manager.close(childOrphanReadyId);

      const orphanChildState = join(
        env.homeDir,
        sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), childOrphanReadyId),
        'state.json',
      );
      await rename(orphanChildState, `${orphanChildState}.tmp.999999.deadbeef.ready`);

      const writeCalls: string[] = [];
      const deny = (op: string) => () => {
        writeCalls.push(op);
        return Promise.reject(Object.assign(new Error(`EACCES: write denied (${op})`), { code: 'EACCES' }));
      };
      const spies = [
        vi.spyOn(fsp, 'writeFile').mockImplementation(deny('writeFile') as never),
        vi.spyOn(fsp, 'rename').mockImplementation(deny('rename') as never),
        vi.spyOn(fsp, 'unlink').mockImplementation(deny('unlink') as never),
        vi.spyOn(storage, 'write').mockImplementation(deny('storage.write') as never),
        vi.spyOn(storage, 'delete').mockImplementation(deny('storage.delete') as never),
      ];
      try {
        const dryParent1 = await moveColdSession(booted.app.accessor, parent1Id, {
          targetWorkspaceId: registeredB.id,
          dryRun: true,
        });
        expect(dryParent1.eligible).toBe(false);
        const blocker = dryParent1.blockers.find((b) => b.code === 'session_linked_children');
        expect(blocker).toBeDefined();
        const childIds = (blocker?.details?.['childSessionIds'] as string[] | undefined) ?? [];
        expect(childIds).toContain(childCreatedId);
        expect(childIds).toContain(childOrphanReadyId);
        expect(writeCalls).toEqual([]);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }

      const parent2 = await manager.create({ workDir: env.wsA, workspaceId: registeredA.id });
      const parent2Id = parent2.id;
      await manager.close(parent2Id);
      await index.prepare();

      const unsyncedChildId = 'session_unsynced_child_r9';
      const unsyncedChildDir = join(
        env.homeDir,
        sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), unsyncedChildId),
      );
      await mkdir(unsyncedChildDir, { recursive: true });
      await writeFile(
        join(unsyncedChildDir, 'state.json'),
        JSON.stringify({
          version: 2,
          id: unsyncedChildId,
          cwd: env.wsA,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          archived: false,
          custom: { [CREATED_BY_SESSION_ID_KEY]: parent2Id },
        }),
      );

      const dryParent2 = await manager.move!(parent2Id, { targetWorkspaceId: registeredB.id, dryRun: true });
      expect(dryParent2.eligible).toBe(false);
      expect(dryParent2.blockers.map((b) => b.code)).toContain('session_linked_children');

      let execErr: unknown;
      try {
        await manager.move!(parent2Id, { targetWorkspaceId: registeredB.id });
      } catch (error) {
        execErr = error;
      }
      expect(isError2(execErr) && execErr.code === ErrorCodes.REQUEST_INVALID).toBe(true);
      const execBlockers = (isError2(execErr) ? (execErr.details?.['blockers'] as Array<{ code: string }> | undefined) : undefined) ?? [];
      expect(execBlockers.map((b) => b.code)).toContain('session_linked_children');
      expect(
        existsSync(
          join(
            env.homeDir,
            sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), parent2Id),
            'state.json',
          ),
        ),
      ).toBe(true);
    } finally {
      await disposeBoot(booted);
      await rm(env.homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 40_000);
});
