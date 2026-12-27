import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';

import { ndJsonStream } from '@agentclientprotocol/sdk';
import {
  IAgentCollaborationMailboxCleanup,
  IHomeRuntimeService,
  IInstantiationService,
  ISessionIndex,
  ISessionIndexMirror,
  ISessionManager,
  IThreadCommunicationService,
  IThreadMailboxStore,
  InstantiationService,
  SyncDescriptor,
  type IInstantiationService as InstantiationServiceApi,
  type SessionIndexStatus,
  type SessionSummary,
} from '@kiki/agent-core-v2';
import { addUnexpectedErrorListener } from '@kiki/agent-core-v2/_base/errors/unexpectedError';
import { describe, expect, it, vi } from 'vitest';

import { runAcpServerWithStream } from '../src/start';

describe('runAcpServerWithStream session index readiness', () => {
  it(
    'refuses to serve when the first prepare returns a degraded read-model',
    async () => {
      const homeDir = await mkdtemp(join(tmpdir(), 'acp-session-index-degraded-'));
      const toAgent = new PassThrough();
      const toClient = new PassThrough();
      const degraded: SessionIndexStatus = {
        source: 'read-model',
        state: 'degraded',
        degradedCount: 1,
        reason: 'injected projection crash',
      };
      let instantiation: InstantiationService | undefined;

      class DegradedSessionIndex {
        declare readonly _serviceBrand: undefined;

        constructor(@IInstantiationService inst: InstantiationServiceApi) {
          instantiation = inst as InstantiationService;
        }

        prepare(): Promise<SessionIndexStatus> {
          return Promise.resolve(degraded);
        }

        readonly onDidChangeStatus = () => ({ dispose() {} });

        status(): SessionIndexStatus {
          return degraded;
        }

        get(_id: string): Promise<SessionSummary | undefined> {
          return Promise.resolve(undefined);
        }

        listRecent(): Promise<{ readonly items: readonly SessionSummary[] }> {
          return Promise.resolve({ items: [] });
        }

        count(): Promise<number> {
          return Promise.resolve(0);
        }

        remove(_id: string): Promise<void> {
          return Promise.resolve();
        }
      }

      try {
        const stream = ndJsonStream(Writable.toWeb(toClient), Readable.toWeb(toAgent));
        await expect(
          runAcpServerWithStream(stream, {
            homeDir,
            extraSeeds: [[ISessionIndex, new SyncDescriptor(DegradedSessionIndex)]],
          }),
        ).rejects.toThrow(/session index is not ready/i);
        expect(instantiation).toBeDefined();
        expect(instantiation!.cascadeDisposed).toBe(true);
      } finally {
        toAgent.end();
        toClient.end();
        await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    },
    30_000,
  );
});

describe('runAcpServerWithStream close', () => {
  it(
    'runs every teardown step after one fails and reports the failure without an unhandled rejection',
    async () => {
      const homeDir = await mkdtemp(join(tmpdir(), 'acp-close-failure-'));
      const toAgent = new PassThrough();
      const toClient = new PassThrough();
      try {
        const stream = ndJsonStream(Writable.toWeb(toClient), Readable.toWeb(toAgent));
        const running = await runAcpServerWithStream(stream, { homeDir });
        const failure = new Error('injected mailbox close failure');
        const mailbox = running.core.accessor.get(IThreadMailboxStore);
        mailbox.close = () => Promise.reject(failure);
        const mirror = running.core.accessor.get(ISessionIndexMirror);
        const drain = mirror.drain.bind(mirror);
        let drained = false;
        mirror.drain = async () => {
          drained = true;
          await drain();
        };

        toAgent.end();
        await running.conn.closed;
        await expect(running.close()).rejects.toBe(failure);
        expect(drained).toBe(true);
        await expect(running.close()).rejects.toBe(failure);
      } finally {
        toAgent.end();
        toClient.end();
        await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    },
    30_000,
  );

  it(
    'shuts down thread communication and drains in-flight mailbox cleanup before closing mailbox store',
    async () => {
      const homeDir = await mkdtemp(join(tmpdir(), 'acp-close-mailbox-drain-'));
      const toAgent = new PassThrough();
      const toClient = new PassThrough();
      const unexpected: unknown[] = [];
      const removeUnexpected = addUnexpectedErrorListener((error) => unexpected.push(error));
      try {
        const stream = ndJsonStream(Writable.toWeb(toClient), Readable.toWeb(toAgent));
        const running = await runAcpServerWithStream(stream, { homeDir });
        const order: string[] = [];

        const threadService = running.core.accessor.get(IThreadCommunicationService);
        const cleanup = running.core.accessor.get(IAgentCollaborationMailboxCleanup);
        const mailbox = running.core.accessor.get(IThreadMailboxStore);
        const runtime = running.core.accessor.get(IHomeRuntimeService);
        const sessions = running.core.accessor.get(ISessionManager);

        const origThreadShutdown = threadService.shutdown.bind(threadService);
        const origCleanupShutdown = cleanup.shutdown.bind(cleanup);
        const origListPendingTargets = mailbox.listPendingTargets.bind(mailbox);
        const origMailboxClose = mailbox.close.bind(mailbox);
        const origRuntimeClose = runtime.close.bind(runtime);

        vi.spyOn(threadService, 'shutdown').mockImplementation(() => {
          order.push('threadCommunication.shutdown');
          return origThreadShutdown();
        });
        const cleanupShutdownSpy = vi.spyOn(cleanup, 'shutdown').mockImplementation((options) => {
          if (!order.includes('mailboxCleanup.shutdown')) {
            order.push('mailboxCleanup.shutdown');
          }
          return origCleanupShutdown(options);
        });
        vi.spyOn(mailbox, 'listPendingTargets').mockImplementation(async (options) => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          const targets = await origListPendingTargets(options);
          order.push('listPendingTargets:done');
          return targets;
        });
        vi.spyOn(mailbox, 'close').mockImplementation(() => {
          order.push('mailbox.close');
          return origMailboxClose();
        });
        vi.spyOn(runtime, 'close').mockImplementation(() => {
          order.push('homeRuntime.close');
          return origRuntimeClose();
        });

        const session = await sessions.create({ workDir: homeDir, ephemeral: true });
        await sessions.delete(session.id);
        await running.close();
        await new Promise((resolve) => setTimeout(resolve, 60));

        expect(unexpected).toEqual([]);
        expect(cleanupShutdownSpy).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: expect.any(Number) }));
        expect(order).toEqual([
          'threadCommunication.shutdown',
          'mailboxCleanup.shutdown',
          'listPendingTargets:done',
          'mailbox.close',
          'homeRuntime.close',
        ]);
      } finally {
        removeUnexpected();
        toAgent.end();
        toClient.end();
        await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    },
    30_000,
  );

  it(
    'cancels stalled mailbox cleanup on timeout and still completes remaining close steps without unexpected errors',
    async () => {
      const homeDir = await mkdtemp(join(tmpdir(), 'acp-close-mailbox-timeout-'));
      const toAgent = new PassThrough();
      const toClient = new PassThrough();
      const unexpected: unknown[] = [];
      const removeUnexpected = addUnexpectedErrorListener((error) => unexpected.push(error));
      try {
        const stream = ndJsonStream(Writable.toWeb(toClient), Readable.toWeb(toAgent));
        const running = await runAcpServerWithStream(stream, { homeDir });
        const order: string[] = [];
        let seenSignal: AbortSignal | undefined;
        let rejectOnMailboxClose: ((error: Error) => void) | undefined;

        const threadService = running.core.accessor.get(IThreadCommunicationService);
        const cleanup = running.core.accessor.get(IAgentCollaborationMailboxCleanup);
        const mailbox = running.core.accessor.get(IThreadMailboxStore);
        const runtime = running.core.accessor.get(IHomeRuntimeService);
        const sessions = running.core.accessor.get(ISessionManager);

        const origThreadShutdown = threadService.shutdown.bind(threadService);
        const origCleanupShutdown = cleanup.shutdown.bind(cleanup);
        const origMailboxClose = mailbox.close.bind(mailbox);
        const origRuntimeClose = runtime.close.bind(runtime);

        vi.spyOn(threadService, 'shutdown').mockImplementation(() => {
          order.push('threadCommunication.shutdown');
          return origThreadShutdown();
        });
        vi.spyOn(cleanup, 'shutdown').mockImplementation((options) => {
          if (!order.includes('mailboxCleanup.shutdown')) {
            order.push('mailboxCleanup.shutdown');
          }
          return origCleanupShutdown(options);
        });
        vi.spyOn(mailbox, 'listPendingTargets').mockImplementation((options) => {
          seenSignal = options?.signal;
          return new Promise((_resolve, reject) => {
            rejectOnMailboxClose = reject;
            const onAbort = () => {
              order.push('discard:aborted');
              reject(seenSignal?.reason instanceof Error ? seenSignal.reason : new Error('aborted'));
            };
            if (seenSignal?.aborted) {
              onAbort();
              return;
            }
            seenSignal?.addEventListener('abort', onAbort, { once: true });
          });
        });
        vi.spyOn(mailbox, 'close').mockImplementation(() => {
          order.push('mailbox.close');
          rejectOnMailboxClose?.(new Error('Thread mailbox store is closed.'));
          return origMailboxClose();
        });
        vi.spyOn(runtime, 'close').mockImplementation(() => {
          order.push('homeRuntime.close');
          return origRuntimeClose();
        });

        const session = await sessions.create({ workDir: homeDir, ephemeral: true });
        await sessions.delete(session.id);
        await running.close();
        await new Promise((resolve) => setTimeout(resolve, 40));

        expect(seenSignal?.aborted).toBe(true);
        expect(unexpected).toEqual([]);
        expect(order).toEqual([
          'threadCommunication.shutdown',
          'mailboxCleanup.shutdown',
          'discard:aborted',
          'mailbox.close',
          'homeRuntime.close',
        ]);
      } finally {
        removeUnexpected();
        toAgent.end();
        toClient.end();
        await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    },
    30_000,
  );
});
