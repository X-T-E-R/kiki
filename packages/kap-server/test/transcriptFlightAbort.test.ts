import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { ISessionIndex, ISessionManager, type Scope } from '@kiki/agent-core-v2';
import { streamWireRecords } from '@kiki/transcript-live';
import { describe, expect, it } from 'vitest';

import { beforeDeadline } from '../src/search/sqlite/queryBudget';
import { TranscriptService } from '../src/services/transcript/transcriptService';

function coldCore(sessionId = 's1'): Scope {
  return {
    accessor: {
      get: (token: unknown) => {
        if (token === ISessionIndex) {
          return {
            get: async (id: string) => id === sessionId ? { id, workspaceId: 'ws', updatedAt: 1 } : undefined,
          };
        }
        if (token === ISessionManager) return { get: () => undefined };
        return undefined;
      },
    },
  } as unknown as Scope;
}

function promptLine(turnId: number, text: string): string {
  return `${JSON.stringify({
    type: 'turn.prompt',
    turnId,
    promptId: `p${turnId}`,
    input: [{ type: 'text', text }],
    origin: { kind: 'user' },
    time: 1000 + turnId,
  })}\n`;
}

function endedLine(turnId: number): string {
  return `${JSON.stringify({
    type: 'turn.ended',
    turnId,
    reason: 'completed',
    time: 2000 + turnId,
  })}\n`;
}

function paddingLine(bytes: number): string {
  return `${JSON.stringify({ type: 'fixture.padding', padding: 'x'.repeat(bytes) })}\n`;
}

async function flushEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 60));
}

describe('TranscriptService shared flight abort safety', () => {
  it('emits zero unhandledRejection when the last cold window reader aborts mid-prefetch and recovers cleanly on next read', async () => {
    const home = await mkdtemp(join(tmpdir(), 'transcript-flight-abort-'));
    const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    await mkdir(dirname(wirePath), { recursive: true });
    const body =
      promptLine(0, 'opening zero') +
      endedLine(0) +
      paddingLine(64 << 10).repeat(48) +
      promptLine(1, 'middle one') +
      endedLine(1) +
      paddingLine(64 << 10).repeat(16) +
      promptLine(2, 'tail two') +
      endedLine(2);
    await writeFile(wirePath, body, 'utf8');

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const service = new TranscriptService({
      homeDir: home,
      core: coldCore('s1'),
    });

    try {
      for (const delayMs of [0, 1, 2, 4, 8, 15, 25]) {
        const controller = new AbortController();
        const timer = setTimeout(() => {
          controller.abort(new DOMException('client detached', 'AbortError'));
        }, delayMs);
        try {
          await service.readColdPageSnapshot(
            's1',
            'main',
            (snapshot) => snapshot,
            controller.signal,
            false,
            undefined,
            false,
            true,
          );
        } catch (error) {
          if (!(error instanceof Error && error.name === 'AbortError')) throw error;
        } finally {
          clearTimeout(timer);
        }
      }

      await flushEventLoop();
      expect(unhandled).toEqual([]);

      const recovered = await service.readColdPageSnapshot(
        's1',
        'main',
        (snapshot) => snapshot,
        new AbortController().signal,
        false,
        undefined,
        false,
        true,
      );
      expect(recovered).toBeDefined();
      expect(recovered?.items.some((item) => item.kind === 'turn')).toBe(true);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      service.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('emits zero unhandledRejection when the last cold snapshot and todos readers abort and recovers cleanly', async () => {
    const home = await mkdtemp(join(tmpdir(), 'transcript-snapshot-abort-'));
    const wirePath = join(home, 'sessions', 'ws', 's1', 'agents', 'main', 'wire.jsonl');
    await mkdir(dirname(wirePath), { recursive: true });
    await writeFile(
      wirePath,
      promptLine(0, 'hello') + endedLine(0) + paddingLine(32 << 10).repeat(40) + promptLine(1, 'world') + endedLine(1),
      'utf8',
    );

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    let delayReads = true;
    const service = new TranscriptService({
      homeDir: home,
      core: coldCore('s1'),
      wireRecordReader: async (path, options) => {
        if (delayReads) {
          await new Promise<void>((resolve) => setTimeout(resolve, 25));
          options.signal?.throwIfAborted();
        }
        return streamWireRecords(path, options);
      },
    });

    try {
      const snapshotController = new AbortController();
      setTimeout(() => snapshotController.abort(new DOMException('snapshot cancelled', 'AbortError')), 5);
      await expect(service.readColdSnapshot('s1', 'main', undefined, snapshotController.signal)).rejects.toThrow();

      const todosController = new AbortController();
      setTimeout(() => todosController.abort(new DOMException('todos cancelled', 'AbortError')), 5);
      await expect(service.readColdTodos('s1', 'main', todosController.signal)).rejects.toThrow();

      await flushEventLoop();
      expect(unhandled).toEqual([]);

      delayReads = false;
      const recoveredSnapshot = await service.readColdSnapshot('s1', 'main');
      expect(recoveredSnapshot).toBeDefined();
      expect(recoveredSnapshot?.items.some((item) => item.kind === 'turn')).toBe(true);

      const recoveredTodos = await service.readColdTodos('s1', 'main');
      expect(recoveredTodos).toBeDefined();
    } finally {
      process.off('unhandledRejection', onUnhandled);
      service.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it('prevents unhandledRejection when beforeDeadline expires before underlying work rejects', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const lateFailure = new Promise<string>((_resolve, reject) => {
        setTimeout(() => reject(new Error('late sqlite failure')), 25);
      });
      const result = await beforeDeadline(lateFailure, Date.now() + 5);
      expect(result).toBeUndefined();
      await flushEventLoop();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
