import { describe, expect, it } from 'vitest';
import {
  IAtomicDocumentStore,
  IBlobStore,
  IBootstrapService,
  IFileService,
  IFileSystemStorageService,
  ILogService,
  ISessionContext,
  ISessionIndex,
  ISessionManager,
  IWorkAdmissionService,
  type Scope,
} from '@kiki/agent-core-v2';

import { PromptIngress, type PromptIngressExecution, type PromptIngressResult } from '../src/services/promptIngress';

function createBreakdownHarness(options: {
  readonly liveSession?: boolean;
  readonly ephemeral?: boolean;
  readonly submit: (sessionId: string, execution: PromptIngressExecution) => Promise<PromptIngressResult>;
}) {
  const store = new Map<string, unknown>();
  const lockCalls: Array<{ scope: string; name: string }> = [];
  const payloadReads: string[] = [];

  const docs = {
    get: async <T>(scope: string, key: string): Promise<T | undefined> => {
      if (scope.endsWith('/payloads')) payloadReads.push(`${scope}/${key}`);
      return structuredClone(store.get(`${scope}/${key}`)) as T | undefined;
    },
    set: async (scope: string, key: string, value: unknown): Promise<void> => {
      store.set(`${scope}/${key}`, structuredClone(value));
    },
    update: async <T>(
      scope: string,
      key: string,
      updater: (current: T | undefined) => T,
    ): Promise<T> => {
      const fullKey = `${scope}/${key}`;
      const current = structuredClone(store.get(fullKey)) as T | undefined;
      const next = updater(current);
      if (next !== current) store.set(fullKey, structuredClone(next));
      return next;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.delete(`${scope}/${key}`);
    },
  };

  const storage = {
    acquireLock: async (scope: string, name: string) => {
      lockCalls.push({ scope, name });
      return { release: async () => {} };
    },
    statMeta: async () => undefined,
  };

  const liveScope = options.liveSession === true
    ? ({
        accessor: {
          get: (token: unknown) => {
            if (token === ISessionContext) {
              return { workspaceId: 'ws-1', ephemeral: options.ephemeral === true };
            }
            return undefined;
          },
        },
      } as unknown as Scope)
    : undefined;

  const services = new Map<unknown, unknown>([
    [IAtomicDocumentStore, docs],
    [IBlobStore, {}],
    [IFileService, {}],
    [IFileSystemStorageService, storage],
    [IBootstrapService, { scope: (name: string) => name, getEnv: () => undefined }],
    [ILogService, { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }],
    [
      ISessionIndex,
      {
        get: async (id: string) => ({
          id,
          workspaceId: 'ws-1',
          createdAt: 1,
          updatedAt: 1,
          archived: false,
        }),
      },
    ],
    [ISessionManager, { get: (id: string) => (id === 'sess-1' ? liveScope : undefined) }],
    [
      IWorkAdmissionService,
      {
        state: () => ({ operationId: undefined }),
        onDidChange: () => ({ dispose: () => {} }),
        run: <T>(_kind: string, fn: () => Promise<T>) => fn(),
        acquire: () => ({ run: <T>(fn: () => Promise<T>) => fn(), dispose: () => {} }),
      },
    ],
  ]);

  const core = {
    accessor: {
      get: <T>(token: unknown): T => {
        if (!services.has(token)) throw new Error(`Missing stub service: ${String(token)}`);
        return services.get(token) as T;
      },
    },
  } as unknown as Scope;

  const ingress = new PromptIngress(core, {
    submit: options.submit,
    cancel: async () => {},
  });

  return { ingress, lockCalls, payloadReads, store };
}

describe('PromptIngress live-pinned fast path, payload cache, and beforeSubmit leaf breakdown', () => {
  it('skips redundant session-locks when liveSessionPinned=true on a live session, keeps per-key lock, emits all four leaf subphases, and avoids a second payload disk read', async () => {
    const subphases: Record<string, number> = {};
    let resolved!: () => void;
    const done = new Promise<void>((resolve) => { resolved = resolve; });

    const { ingress, lockCalls, payloadReads } = createBreakdownHarness({
      liveSession: true,
      submit: async (_sessionId, execution) => {
        lockCalls.length = 0;
        await execution.beforeSubmit({
          liveSessionPinned: true,
          onSubphase: (name, elapsedMs) => {
            subphases[name] = (subphases[name] ?? 0) + elapsedMs;
          },
        });
        resolved();
        return {
          prompt_id: 'p-live-pin',
          user_message_id: 'u-live-pin',
          status: 'running',
          content: [{ type: 'text', text: 'pinned live prompt' }],
          created_at: new Date().toISOString(),
        };
      },
    });

    try {
      await ingress.submit(
        'sess-1',
        {
          prompt_id: 'p-live-pin',
          admission: 'durable',
          content: [{ type: 'text', text: 'pinned live prompt' }],
        },
        'fp-live-pin',
      );
      await done;

      expect(lockCalls.some((call) => call.scope === 'session-locks')).toBe(false);
      expect(lockCalls.some((call) => call.scope.endsWith('/prompt-ingress') && call.name.endsWith('.lock'))).toBe(true);
      expect(Object.keys(subphases).toSorted()).toEqual([
        'before_submit_lock_wait',
        'before_submit_read',
        'before_submit_release',
        'before_submit_write',
      ]);
      for (const value of Object.values(subphases)) {
        expect(value).toBeGreaterThanOrEqual(0);
      }
      expect(payloadReads).toEqual([]);
    } finally {
      await ingress.close();
    }
  });

  it('retains session-locks move fence when caller is not live-pinned or session is cold', async () => {
    let coldDone!: () => void;
    const coldSettled = new Promise<void>((resolve) => { coldDone = resolve; });

    const cold = createBreakdownHarness({
      liveSession: false,
      submit: async (_sessionId, execution) => {
        cold.lockCalls.length = 0;
        await execution.beforeSubmit({ liveSessionPinned: true });
        coldDone();
        return {
          prompt_id: 'p-cold',
          user_message_id: 'u-cold',
          status: 'running',
          content: [{ type: 'text', text: 'cold prompt' }],
          created_at: new Date().toISOString(),
        };
      },
    });

    try {
      await cold.ingress.submit(
        'sess-1',
        {
          prompt_id: 'p-cold',
          admission: 'durable',
          content: [{ type: 'text', text: 'cold prompt' }],
        },
        'fp-cold',
      );
      await coldSettled;
      expect(cold.lockCalls.some((call) => call.scope === 'session-locks')).toBe(true);
      expect(cold.lockCalls.some((call) => call.scope.endsWith('/prompt-ingress') && call.name.endsWith('.lock'))).toBe(true);
    } finally {
      await cold.ingress.close();
    }

    let unpinnedDone!: () => void;
    const unpinnedSettled = new Promise<void>((resolve) => { unpinnedDone = resolve; });
    const unpinned = createBreakdownHarness({
      liveSession: true,
      submit: async (_sessionId, execution) => {
        unpinned.lockCalls.length = 0;
        await execution.beforeSubmit();
        unpinnedDone();
        return {
          prompt_id: 'p-unpinned',
          user_message_id: 'u-unpinned',
          status: 'running',
          content: [{ type: 'text', text: 'unpinned prompt' }],
          created_at: new Date().toISOString(),
        };
      },
    });

    try {
      await unpinned.ingress.submit(
        'sess-1',
        {
          prompt_id: 'p-unpinned',
          admission: 'durable',
          content: [{ type: 'text', text: 'unpinned prompt' }],
        },
        'fp-unpinned',
      );
      await unpinnedSettled;
      expect(unpinned.lockCalls.some((call) => call.scope === 'session-locks')).toBe(true);
    } finally {
      await unpinned.ingress.close();
    }
  });
});
