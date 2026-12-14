import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  IHomeRuntimeService,
  IThreadCommunicationService,
  IThreadMailboxStore,
} from '@kiki/agent-core-v2';
import { describe, expect, it, vi } from 'vitest';

import { listLiveServerInstances } from '../src/instanceRegistry';
import { type RunningServer, startServer } from '../src/start';
import { authedFetch } from './helpers/auth';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';

async function waitForShutdown(server: RunningServer, homeDir: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (!server.app.server.listening && (await listLiveServerInstances(homeDir)).length === 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('shutdown did not release the listener and instance registration within 10s');
}

describe('POST /api/shutdown', () => {
  it('returns 200 before gracefully closing the real server', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kap-shutdown-route-'));
    let server: RunningServer | undefined;
    let shutdownRequested = false;
    try {
      server = await startServer({
        hostIdentity: TEST_HOST_IDENTITY,
        host: '127.0.0.1',
        port: 0,
        homeDir: home,
        logLevel: 'silent',
      });
      const running = server;
      const threadService = running.core.accessor.get(IThreadCommunicationService);
      const mailbox = running.core.accessor.get(IThreadMailboxStore);
      const runtime = running.core.accessor.get(IHomeRuntimeService);
      const closeOrder: string[] = [];
      const realThreadShutdown = threadService.shutdown.bind(threadService);
      const realMailboxClose = mailbox.close.bind(mailbox);
      const realRuntimeClose = runtime.close.bind(runtime);
      const threadShutdown = vi.spyOn(threadService, 'shutdown').mockImplementation(async () => {
        closeOrder.push('thread');
        await realThreadShutdown();
      });
      const mailboxClose = vi.spyOn(mailbox, 'close').mockImplementation(async () => {
        closeOrder.push('mailbox');
        await realMailboxClose();
      });
      const runtimeClose = vi.spyOn(runtime, 'close').mockImplementation(async () => {
        closeOrder.push('runtime');
        await realRuntimeClose();
      });

      const response = await authedFetch(
        running,
        `http://127.0.0.1:${running.port}`,
        '/api/shutdown',
        { method: 'POST' },
      );
      shutdownRequested = true;
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        code: 0,
        data: { ok: true },
        request_id: expect.any(String),
      });

      await waitForShutdown(running, home);
      await running.close();
      expect(threadShutdown).toHaveBeenCalledOnce();
      expect(mailboxClose).toHaveBeenCalledOnce();
      expect(runtimeClose).toHaveBeenCalledOnce();
      expect(closeOrder).toEqual(['thread', 'mailbox', 'runtime']);
      expect(runtime.status()).toMatchObject({ role: 'idle', ready: false });
      expect(running.app.server.listening).toBe(false);
      expect(await listLiveServerInstances(home)).toEqual([]);
      server = undefined;
    } finally {
      if (!shutdownRequested) await server?.close();
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('keeps close idempotent and releases later resources after earlier close failures', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kap-shutdown-errors-'));
    let server: RunningServer | undefined;
    try {
      server = await startServer({
        hostIdentity: TEST_HOST_IDENTITY,
        host: '127.0.0.1',
        port: 0,
        homeDir: home,
        logLevel: 'silent',
      });
      const running = server;
      const threadService = running.core.accessor.get(IThreadCommunicationService);
      const mailbox = running.core.accessor.get(IThreadMailboxStore);
      const runtime = running.core.accessor.get(IHomeRuntimeService);
      const closeOrder: string[] = [];
      const realThreadShutdown = threadService.shutdown.bind(threadService);
      const realMailboxClose = mailbox.close.bind(mailbox);
      const realRuntimeClose = runtime.close.bind(runtime);
      const threadShutdown = vi.spyOn(threadService, 'shutdown').mockImplementation(async () => {
        closeOrder.push('thread');
        await realThreadShutdown();
        throw new Error('simulated thread shutdown failure');
      });
      const mailboxClose = vi.spyOn(mailbox, 'close').mockImplementation(async () => {
        closeOrder.push('mailbox');
        await realMailboxClose();
        throw new Error('simulated mailbox close failure');
      });
      const runtimeClose = vi.spyOn(runtime, 'close').mockImplementation(async () => {
        closeOrder.push('runtime');
        await realRuntimeClose();
      });

      const firstClose = running.close();
      expect(running.close()).toBe(firstClose);
      await expect(firstClose).rejects.toThrow('simulated thread shutdown failure');
      expect(threadShutdown).toHaveBeenCalledOnce();
      expect(mailboxClose).toHaveBeenCalledOnce();
      expect(runtimeClose).toHaveBeenCalledOnce();
      expect(closeOrder).toEqual(['thread', 'mailbox', 'runtime']);
      expect(runtime.status()).toMatchObject({ role: 'idle', ready: false });
      expect(running.app.server.listening).toBe(false);
      expect(await listLiveServerInstances(home)).toEqual([]);
      server = undefined;
    } finally {
      await server?.close().catch(() => {});
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('LIFE-01: reports cleanupOutcome=closed and resourcesAfter=0 when closing a server with enabled backgroundSummary connections, and cleanup_failed when a real resource stays unreleased', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kap-shutdown-life01-'));
    let server: RunningServer | undefined;
    try {
      await mkdir(join(home, 'server'), { recursive: true });
      const connectionId = randomUUID();
      await writeFile(
        join(home, 'server', 'outbound-connections.json'),
        JSON.stringify([
          {
            id: connectionId,
            label: 'Background Summary Peer',
            endpoint: 'https://127.0.0.1:1',
            target: { homeId: randomUUID(), hostId: randomUUID(), protocol: 1 },
            credentialRef: connectionId,
            purposes: ['gui'],
            enabled: true,
            backgroundSummary: true,
            state: 'offline',
            activeLeases: 0,
          },
        ]),
        'utf8',
      );
      server = await startServer({
        hostIdentity: TEST_HOST_IDENTITY,
        host: '127.0.0.1',
        port: 0,
        homeDir: home,
        logLevel: 'silent',
      });
      await server.close();
      const receipt = await server.exitReceipt;
      expect(receipt.callerOutcome).toBe('resolved');
      expect(receipt.cleanupOutcome).toBe('closed');
      expect(receipt.resourcesBefore).toBeGreaterThanOrEqual(2);
      expect(receipt.resourcesAfter).toBe(0);
      expect(server.remoteConnections.activeCount()).toBe(0);
      const internalManager = server.remoteConnections as unknown as {
        active: Map<string, Set<AbortController>>;
        bridgeActive: Map<string, Set<AbortController>>;
      };
      const connId = server.remoteConnections.list()[0]!.id;
      const guiCtrl = new AbortController();
      const bridgeCtrl = new AbortController();
      internalManager.active.set(connId, new Set([guiCtrl]));
      internalManager.bridgeActive.set(connId, new Set([bridgeCtrl]));
      expect(server.remoteConnections.activeCount()).toBe(2);
      internalManager.active.delete(connId);
      expect(server.remoteConnections.activeCount()).toBe(1);
      internalManager.bridgeActive.delete(connId);
      expect(server.remoteConnections.activeCount()).toBe(0);
      server = undefined;
    } finally {
      await server?.close().catch(() => {});
      await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }

    const retainedHome = await mkdtemp(join(tmpdir(), 'kap-shutdown-life01-retained-'));
    let retainedServer: RunningServer | undefined;
    try {
      retainedServer = await startServer({
        hostIdentity: TEST_HOST_IDENTITY,
        host: '127.0.0.1',
        port: 0,
        homeDir: retainedHome,
        logLevel: 'silent',
      });
      const sessionManager = retainedServer.core.accessor.get(
        (await import('@kiki/agent-core-v2')).ISessionManager,
      );
      const listSpy = vi.spyOn(sessionManager, 'list').mockReturnValue([{ id: 'leaked-session' } as never]);
      const closeSpy = vi.spyOn(sessionManager, 'close').mockResolvedValue(undefined as never);
      try {
        await retainedServer.close();
        const receipt = await retainedServer.exitReceipt;
        expect(receipt.callerOutcome).toBe('resolved');
        expect(receipt.cleanupOutcome).toBe('cleanup_failed');
        expect(receipt.resourcesAfter).toBeGreaterThan(0);
      } finally {
        listSpy.mockRestore();
        closeSpy.mockRestore();
      }
      retainedServer = undefined;
    } finally {
      await retainedServer?.close().catch(() => {});
      await rm(retainedHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
