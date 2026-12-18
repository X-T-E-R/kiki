import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ErrorCodes,
  IAtomicDocumentStore,
  IConfigService,
  IFileSystemStorageService,
  ILogService,
  ISessionIndex,
  ISessionManager,
  IThreadMailboxStore,
  IWorkAdmissionService,
  IWorkspaceService,
  SESSION_MOVE_INTENT_SCOPE,
  SessionOwnershipLostError,
  bootstrap,
  type BootstrapResult,
  isError2,
  logSeed,
  resolveLoggingConfig,
  sessionScopeOf,
  tryDeleteColdSession,
  workspacePersistenceScope,
  type SessionMoveIntent,
} from '@kiki/agent-core-v2';

import { PromptIngress } from '../src/services/promptIngress';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';
import { paddedPng } from './helpers/png';

async function disposeBoot(booted: BootstrapResult): Promise<void> {
  await booted.memoryReady.catch(() => undefined);
  try {
    await booted.app.accessor.get(IThreadMailboxStore).close();
  } catch {}
  await booted.app.dispose();
}

describe('PromptIngress cold session move ownership fence (R6 / R6-b)', () => {
  it('rejects all concurrent text and attachment submissions when phase: moved intent or stale ownership is present without writing any files to the old source directory (R6)', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'kiki-prompt-ingress-r6-'));
    const wsA = join(homeDir, 'ws-a');
    const wsB = join(homeDir, 'ws-b');
    await mkdir(wsA, { recursive: true });
    await mkdir(wsB, { recursive: true });
    await writeFile(
      join(homeDir, 'config.toml'),
      'default_model = "m"\n[providers.p]\ntype = "openai"\napi_key = "k"\n[models.m]\nprovider = "p"\nmodel = "m"\nmax_context_size = 128000\n',
    );
    const booted = bootstrap(
      {
        homeDir,
        osHomeDir: homeDir,
        cwd: wsA,
        clientIdentity: TEST_HOST_IDENTITY,
        env: { KIKI_RUNTIME_MANAGED: '1' },
      },
      logSeed(resolveLoggingConfig({ homeDir, env: {} })),
    );
    const ingress = new PromptIngress(booted.app, {
      submit: async () => {
        throw new Error('must not dispatch moved session submission');
      },
      cancel: async () => {},
    });

    try {
      await booted.app.accessor.get(IConfigService).ready;
      const workspaces = booted.app.accessor.get(IWorkspaceService);
      const manager = booted.app.accessor.get(ISessionManager);
      const docs = booted.app.accessor.get(IAtomicDocumentStore);
      const index = booted.app.accessor.get(ISessionIndex);

      const registeredA = await workspaces.createOrTouch(wsA);
      const registeredB = await workspaces.createOrTouch(wsB);

      const session = await manager.create({ workDir: wsA });
      const sessionId = session.id;
      await manager.close(sessionId);

      const moved = await manager.move!(sessionId, { targetWorkspaceId: registeredB.id });
      expect(moved.moved).toBe(true);

      const sourceScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), sessionId);
      const targetScope = sessionScopeOf(workspacePersistenceScope('sessions', registeredB.id), sessionId);
      const sourceSessionDir = join(homeDir, sourceScope);
      const targetSessionDir = join(homeDir, targetScope);
      expect(existsSync(sourceSessionDir)).toBe(false);
      expect(existsSync(join(targetSessionDir, 'state.json'))).toBe(true);

      await docs.set(SESSION_MOVE_INTENT_SCOPE, `${sessionId}.json`, {
        version: 1,
        sessionId,
        sourceWorkspaceId: registeredA.id,
        targetWorkspaceId: registeredB.id,
        targetWorkspaceRoot: registeredB.root,
        targetCwd: wsB,
        startedAt: Date.now(),
        phase: 'moved',
      } satisfies SessionMoveIntent);

      const [r1, r2] = await Promise.allSettled([
        ingress.submit(
          sessionId,
          { prompt_id: 'p-concurrent-1', admission: 'durable', content: [{ type: 'text', text: 'first concurrent' }] },
          'fp-concurrent-1',
        ),
        ingress.submit(
          sessionId,
          { prompt_id: 'p-concurrent-2', admission: 'durable', content: [{ type: 'text', text: 'second concurrent' }] },
          'fp-concurrent-2',
        ),
      ]);
      expect(r1.status).toBe('rejected');
      expect(r2.status).toBe('rejected');
      expect(r1.status === 'rejected' && isError2(r1.reason) && r1.reason.code === ErrorCodes.SESSION_BUSY).toBe(true);
      expect(r2.status === 'rejected' && isError2(r2.reason) && r2.reason.code === ErrorCodes.SESSION_BUSY).toBe(true);
      expect(existsSync(sourceSessionDir)).toBe(false);

      const pngBase64 = paddedPng(64, 1).toString('base64');
      let attachmentErr: unknown;
      try {
        await ingress.submit(
          sessionId,
          {
            prompt_id: 'p-attachment-moved',
            admission: 'durable',
            content: [
              { type: 'text', text: 'with image' },
              { type: 'image', name: 'proof.png', source: { kind: 'base64', media_type: 'image/png', data: pngBase64 } },
            ],
          },
          'fp-attachment-moved',
        );
      } catch (error) {
        attachmentErr = error;
      }
      expect(isError2(attachmentErr) && attachmentErr.code === ErrorCodes.SESSION_BUSY).toBe(true);
      expect(existsSync(sourceSessionDir)).toBe(false);
      expect(existsSync(join(sourceSessionDir, 'media'))).toBe(false);
      expect(existsSync(join(sourceSessionDir, 'prompt-ingress'))).toBe(false);

      await docs.delete(SESSION_MOVE_INTENT_SCOPE, `${sessionId}.json`);
      const origGet = index.get.bind(index);
      const staleSummaryA = {
        id: sessionId,
        workspaceId: registeredA.id,
        cwd: wsA,
        createdAt: 1,
        updatedAt: 1,
        archived: false,
      };
      const persistentStaleSpy = vi.spyOn(index, 'get').mockImplementation(async (id: string) =>
        id === sessionId ? staleSummaryA : origGet(id),
      );

      try {
        const [staleSwitch, staleAttach1, staleAttach2] = await Promise.allSettled([
          ingress.submitWaitingSwitch(
            sessionId,
            {
              prompt_id: 'p-stale-switch',
              content: [
                { type: 'image', name: 'switch.png', source: { kind: 'base64', media_type: 'image/png', data: pngBase64 } },
              ],
            },
            'fp-stale-switch',
          ),
          ingress.submit(
            sessionId,
            {
              prompt_id: 'p-stale-attach-1',
              admission: 'durable',
              content: [
                { type: 'image', name: 'a1.png', source: { kind: 'base64', media_type: 'image/png', data: pngBase64 } },
              ],
            },
            'fp-stale-attach-1',
          ),
          ingress.submit(
            sessionId,
            {
              prompt_id: 'p-stale-attach-2',
              admission: 'durable',
              content: [
                { type: 'image', name: 'a2.png', source: { kind: 'base64', media_type: 'image/png', data: pngBase64 } },
              ],
            },
            'fp-stale-attach-2',
          ),
        ]);
        for (const outcome of [staleSwitch, staleAttach1, staleAttach2]) {
          expect(outcome.status).toBe('rejected');
          expect(
            outcome.status === 'rejected'
              && isError2(outcome.reason)
              && outcome.reason.code === ErrorCodes.SESSION_NOT_FOUND,
          ).toBe(true);
        }
        expect(existsSync(sourceSessionDir)).toBe(false);
        const sourceWsSessionsDir = join(homeDir, 'sessions', registeredA.id);
        if (existsSync(sourceWsSessionsDir)) {
          expect(await readdir(sourceWsSessionsDir)).toEqual([]);
        }

        await mkdir(join(sourceSessionDir, 'media'), { recursive: true });
        await writeFile(join(sourceSessionDir, 'media', 'leftover.png'), paddedPng(16, 2));
        await expect(tryDeleteColdSession(booted.app.accessor, staleSummaryA)).rejects.toBeInstanceOf(
          SessionOwnershipLostError,
        );
        const indexJsonl = await readFile(join(homeDir, 'session_index.jsonl'), 'utf8');
        expect(indexJsonl).not.toContain(`"sessionId":"${sessionId}","deleted":true`);
        expect(existsSync(join(targetSessionDir, 'state.json'))).toBe(true);
      } finally {
        persistentStaleSpy.mockRestore();
      }
    } finally {
      await ingress.close();
      await disposeBoot(booted);
      await rm(homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 30_000);

  it('skips moved or aborted historical switch-outbox entries without recreating old directories or stalling subsequent valid sessions (R6-b)', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'kiki-prompt-ingress-r6b-'));
    const wsA = join(homeDir, 'ws-a');
    const wsB = join(homeDir, 'ws-b');
    const wsC = join(homeDir, 'ws-c');
    await mkdir(wsA, { recursive: true });
    await mkdir(wsB, { recursive: true });
    await mkdir(wsC, { recursive: true });
    await writeFile(
      join(homeDir, 'config.toml'),
      'default_model = "m"\n[providers.p]\ntype = "openai"\napi_key = "k"\n[models.m]\nprovider = "p"\nmodel = "m"\nmax_context_size = 128000\n',
    );
    const booted = bootstrap(
      {
        homeDir,
        osHomeDir: homeDir,
        cwd: wsA,
        clientIdentity: TEST_HOST_IDENTITY,
        env: { KIKI_RUNTIME_MANAGED: '1' },
      },
      logSeed(resolveLoggingConfig({ homeDir, env: {} })),
    );

    const dispatched: string[] = [];
    const ingress = new PromptIngress(booted.app, {
      submit: async (sessionId, execution) => {
        await execution.beforeSubmit();
        dispatched.push(sessionId);
        return {
          prompt_id: execution.body.prompt_id ?? 'p-ok',
          user_message_id: `msg-${execution.body.prompt_id ?? 'p-ok'}`,
          status: 'running',
          content: execution.body.content,
          created_at: new Date().toISOString(),
        };
      },
      cancel: async () => {},
    });

    try {
      await booted.app.accessor.get(IConfigService).ready;
      const workspaces = booted.app.accessor.get(IWorkspaceService);
      const manager = booted.app.accessor.get(ISessionManager);
      const admission = booted.app.accessor.get(IWorkAdmissionService);

      const registeredA = await workspaces.createOrTouch(wsA);
      const registeredB = await workspaces.createOrTouch(wsB);
      const registeredC = await workspaces.createOrTouch(wsC);

      const s1 = await manager.create({ workDir: wsA });
      const s2 = await manager.create({ workDir: wsA });
      const s1Id = s1.id;
      const s2Id = s2.id;
      await manager.close(s1Id);
      await manager.close(s2Id);

      admission.fence('switch-op-1');

      const queued1 = await ingress.submitWaitingSwitch(
        s1Id,
        { prompt_id: 'p-s1-switch', content: [{ type: 'text', text: 'first waiting switch' }] },
        'fp-s1-switch',
      );
      expect(queued1.admission).toBe('waiting_switch');
      expect(await ingress.abort(s1Id, 'main', 'p-s1-switch')).toBe(true);

      expect((await manager.move!(s1Id, { targetWorkspaceId: registeredB.id })).moved).toBe(true);

      const queued1b = await ingress.submitWaitingSwitch(
        s1Id,
        { prompt_id: 'p-s1-switch-b', content: [{ type: 'text', text: 'second waiting switch in B' }] },
        'fp-s1-switch-b',
      );
      expect(queued1b.admission).toBe('waiting_switch');
      expect(await ingress.abort(s1Id, 'main', 'p-s1-switch-b')).toBe(true);

      expect((await manager.move!(s1Id, { targetWorkspaceId: registeredC.id })).moved).toBe(true);

      const oldScopeA = sessionScopeOf(workspacePersistenceScope('sessions', registeredA.id), s1Id);
      const oldScopeB = sessionScopeOf(workspacePersistenceScope('sessions', registeredB.id), s1Id);
      expect(existsSync(join(homeDir, oldScopeA))).toBe(false);
      expect(existsSync(join(homeDir, oldScopeB))).toBe(false);

      const queued2 = await ingress.submitWaitingSwitch(
        s2Id,
        { prompt_id: 'p-s2-switch', content: [{ type: 'text', text: 'valid waiting switch' }] },
        'fp-s2-switch',
      );
      expect(queued2.admission).toBe('waiting_switch');

      admission.reopen('switch-op-1');

      await vi.waitFor(
        async () => {
          expect(dispatched).toContain(s2Id);
          const item = await ingress.lookup(s2Id, 'main', 'p-s2-switch');
          expect(item?.admission).toBe('admitted');
        },
        { timeout: 10_000 },
      );

      expect(dispatched).not.toContain(s1Id);
      expect(existsSync(join(homeDir, oldScopeA))).toBe(false);
      expect(existsSync(join(homeDir, oldScopeB))).toBe(false);
    } finally {
      await ingress.close();
      await disposeBoot(booted);
      await rm(homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 45_000);

  it('logs warn, isolates EACCES on switch-outbox entry while admitting subsequent entries, and recovers via bounded retry or resume (R6-b)', async () => {
    const homeDir = await mkdtemp(join(tmpdir(), 'kiki-prompt-ingress-r6b-err-'));
    const wsA = join(homeDir, 'ws-a');
    await mkdir(wsA, { recursive: true });
    await writeFile(
      join(homeDir, 'config.toml'),
      'default_model = "m"\n[providers.p]\ntype = "openai"\napi_key = "k"\n[models.m]\nprovider = "p"\nmodel = "m"\nmax_context_size = 128000\n',
    );
    const booted = bootstrap(
      {
        homeDir,
        osHomeDir: homeDir,
        cwd: wsA,
        clientIdentity: TEST_HOST_IDENTITY,
        env: { KIKI_RUNTIME_MANAGED: '1' },
      },
      logSeed(resolveLoggingConfig({ homeDir, env: {} })),
    );

    const dispatched: string[] = [];
    const ingress = new PromptIngress(booted.app, {
      submit: async (sessionId, execution) => {
        await execution.beforeSubmit();
        dispatched.push(sessionId);
        return {
          prompt_id: execution.body.prompt_id ?? 'p-ok',
          user_message_id: `msg-${execution.body.prompt_id ?? 'p-ok'}`,
          status: 'running',
          content: execution.body.content,
          created_at: new Date().toISOString(),
        };
      },
      cancel: async () => {},
    });

    try {
      await booted.app.accessor.get(IConfigService).ready;
      const workspaces = booted.app.accessor.get(IWorkspaceService);
      const manager = booted.app.accessor.get(ISessionManager);
      const admission = booted.app.accessor.get(IWorkAdmissionService);
      const storage = booted.app.accessor.get(IFileSystemStorageService);
      const log = booted.app.accessor.get(ILogService);

      await workspaces.createOrTouch(wsA);
      const s3 = await manager.create({ workDir: wsA });
      const s4 = await manager.create({ workDir: wsA });
      const s5 = await manager.create({ workDir: wsA });
      const s3Id = s3.id;
      const s4Id = s4.id;
      const s5Id = s5.id;
      await manager.close(s3Id);
      await manager.close(s4Id);
      await manager.close(s5Id);

      admission.fence('switch-op-r6b-err');
      await ingress.submitWaitingSwitch(
        s3Id,
        { prompt_id: 'p-s3', content: [{ type: 'text', text: 'retryable read failure' }] },
        'fp-s3',
      );
      await ingress.submitWaitingSwitch(
        s4Id,
        { prompt_id: 'p-s4', content: [{ type: 'text', text: 'healthy subsequent entry' }] },
        'fp-s4',
      );
      await ingress.submitWaitingSwitch(
        s5Id,
        { prompt_id: 'p-s5', content: [{ type: 'text', text: 'manual resume recovery' }] },
        'fp-s5',
      );

      let failS3 = true;
      let failS5 = true;
      const origRead = storage.read.bind(storage);
      const readSpy = vi.spyOn(storage, 'read').mockImplementation(async (scope, key, options) => {
        if (scope.endsWith('/prompt-ingress/requests')) {
          if (failS3 && scope.includes(`/${s3Id}/`)) {
            throw Object.assign(new Error('EACCES: simulated read failure on s3'), { code: 'EACCES' });
          }
          if (failS5 && scope.includes(`/${s5Id}/`)) {
            throw Object.assign(new Error('EACCES: simulated read failure on s5'), { code: 'EACCES' });
          }
        }
        return origRead(scope, key, options);
      });
      const warnSpy = vi.spyOn(log, 'warn');

      try {
        admission.reopen('switch-op-r6b-err');

        await vi.waitFor(
          async () => {
            expect(dispatched).toContain(s4Id);
            const item4 = await ingress.lookup(s4Id, 'main', 'p-s4');
            expect(item4?.admission).toBe('admitted');
          },
          { timeout: 10_000 },
        );

        expect(
          warnSpy.mock.calls.some(
            ([msg, meta]) =>
              msg === 'switch outbox skipped unavailable entry' &&
              (meta as { sessionId?: string } | undefined)?.sessionId === s3Id,
          ),
        ).toBe(true);
        expect(dispatched).not.toContain(s3Id);
        expect(dispatched).not.toContain(s5Id);

        failS3 = false;
        await vi.waitFor(
          async () => {
            expect(dispatched).toContain(s3Id);
            const item3 = await ingress.lookup(s3Id, 'main', 'p-s3');
            expect(item3?.admission).toBe('admitted');
          },
          { timeout: 6_000 },
        );

        failS5 = false;
        await ingress.resume(s5Id, 'main', 'p-s5');
        await vi.waitFor(
          async () => {
            expect(dispatched).toContain(s5Id);
            const item5 = await ingress.lookup(s5Id, 'main', 'p-s5');
            expect(item5?.admission).toBe('admitted');
          },
          { timeout: 6_000 },
        );
      } finally {
        readSpy.mockRestore();
        warnSpy.mockRestore();
      }
    } finally {
      await ingress.close();
      await disposeBoot(booted);
      await rm(homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
    }
  }, 45_000);
});
