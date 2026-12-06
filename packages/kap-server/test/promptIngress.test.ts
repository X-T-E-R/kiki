import { describe, expect, it, vi } from 'vitest';
import {
  Error2,
  ErrorCodes,
  IAtomicDocumentStore,
  IBlobStore,
  IBootstrapService,
  IFileService,
  IFileSystemStorageService,
  ILogService,
  ISessionIndex,
  ISessionManager,
  IWorkAdmissionService,
  type Scope,
} from '@kiki/agent-core-v2';
import { ErrorCode, promptItemSchema } from '@kiki/protocol';

import { PromptIngress, type PromptIngressExecution, type PromptIngressResult } from '../src/services/promptIngress';

function createHarness(options?: {
  readonly failPayload?: boolean;
  readonly submit?: (sessionId: string, execution: PromptIngressExecution) => Promise<PromptIngressResult>;
}) {
  const store = new Map<string, unknown>();
  const writeWaves: string[][] = [];
  let activeWave: string[] = [];
  let inFlightWrites = 0;

  const trackWrite = async <T>(tag: string, run: () => T): Promise<T> => {
    if (inFlightWrites === 0) {
      activeWave = [];
      writeWaves.push(activeWave);
    }
    inFlightWrites += 1;
    activeWave.push(tag);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    try {
      return run();
    } finally {
      inFlightWrites -= 1;
    }
  };

  const docs = {
    get: async <T>(scope: string, key: string): Promise<T | undefined> =>
      store.get(`${scope}/${key}`) as T | undefined,
    set: async (scope: string, key: string, value: unknown): Promise<void> => {
      const fullKey = `${scope}/${key}`;
      const tag = scope.endsWith('/payloads')
        ? 'payload'
        : scope.endsWith('/pages')
          ? 'page'
          : scope.endsWith('/requests')
            ? 'request'
            : key === 'index.json'
              ? 'index'
              : fullKey;
      await trackWrite(tag, () => {
        if (options?.failPayload === true && tag === 'payload') {
          throw new Error('simulated payload write failure');
        }
        store.set(fullKey, structuredClone(value));
      });
    },
    update: async <T>(
      scope: string,
      key: string,
      updater: (current: T | undefined) => T,
    ): Promise<T> => {
      const fullKey = `${scope}/${key}`;
      const current = store.get(fullKey) as T | undefined;
      const next = updater(current);
      if (next !== current) {
        const tag = scope.endsWith('/pages') ? 'page' : fullKey;
        await trackWrite(tag, () => {
          store.set(fullKey, structuredClone(next));
        });
      }
      return next;
    },
    delete: async (scope: string, key: string): Promise<void> => {
      store.delete(`${scope}/${key}`);
    },
  };

  const storage = {
    acquireLock: async () => ({ release: async () => {} }),
    statMeta: async () => undefined,
  };

  const log = {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  };

  const services = new Map<unknown, unknown>([
    [IAtomicDocumentStore, docs],
    [IBlobStore, {}],
    [IFileService, {}],
    [IFileSystemStorageService, storage],
    [IBootstrapService, { scope: (name: string) => name, getEnv: () => undefined }],
    [ILogService, log],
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
    [ISessionManager, { get: () => undefined }],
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
    submit:
      options?.submit ??
      (async (_sessionId, execution) =>
        new Promise((_resolve, reject) => {
          execution.signal.addEventListener('abort', () => reject(execution.signal.reason ?? new Error('aborted')), { once: true });
        })),
    cancel: async () => {},
  });

  return { ingress, store, writeWaves };
}

describe('PromptIngress', () => {
  it('flushes payload, index, and page in parallel before publishing the request in two waves', async () => {
    const { ingress, writeWaves } = createHarness();
    try {
      const item = await ingress.submit(
        'sess-1',
        {
          prompt_id: 'p-1',
          admission: 'durable',
          content: [{ type: 'text', text: 'hello world' }],
        },
        'fp-1',
      );
      expect(item.prompt_id).toBe('p-1');
      expect(item.admission).toBe('restoring');
      expect(writeWaves.length).toBeGreaterThanOrEqual(2);
      expect(writeWaves[0]?.toSorted()).toEqual(['index', 'page', 'payload']);
      expect(writeWaves[1]).toEqual(['request']);
    } finally {
      await ingress.close();
    }
  });

  it('does not publish the request document if payload persistence fails', async () => {
    const { ingress, store, writeWaves } = createHarness({ failPayload: true });
    try {
      await expect(
        ingress.submit(
          'sess-1',
          {
            prompt_id: 'p-fail',
            admission: 'durable',
            content: [{ type: 'text', text: 'must not publish without payload' }],
          },
          'fp-fail',
        ),
      ).rejects.toThrow('simulated payload write failure');
      expect(writeWaves).toHaveLength(1);
      expect([...store.keys()].some((key) => key.includes('/requests/'))).toBe(false);
    } finally {
      await ingress.close();
    }
  });

  it('preserves allowlisted admission_error details and cause on failed durable prompts without leaking secrets or stacks', async () => {
    const innerCause = Object.assign(new Error('socket hang up'), {
      code: 'ECONNRESET',
      stack: 'Error: socket hang up\n    at secretInternalFrame (/srv/secret.ts:1:1)',
    });
    const submitError = new Error2(ErrorCodes.INTERNAL, 'Upstream gateway failed', {
      cause: innerCause,
      details: {
        statusCode: 502,
        upstreamErrorCode: 'bad_gateway',
        requestId: 'req-fail-1',
        upstreamDetails: {
          code: 'bad_gateway',
          message: 'Upstream gateway timed out',
          headers: { authorization: 'Bearer super-secret' },
        },
        apiKey: 'sk-secret-value',
        authorization: 'Bearer top-secret',
        headers: { cookie: 'sid=secret' },
      },
    });
    const { ingress } = createHarness({
      submit: async () => {
        throw submitError;
      },
    });
    try {
      await ingress.submit(
        'sess-1',
        {
          prompt_id: 'p-diag-fail',
          admission: 'durable',
          content: [{ type: 'text', text: 'diagnose failure' }],
        },
        'fp-diag-fail',
      );
      await vi.waitFor(async () => {
        const current = await ingress.lookup('sess-1', 'main', 'p-diag-fail');
        expect(current?.admission).toBe('failed');
      });
      const raw = await ingress.lookup('sess-1', 'main', 'p-diag-fail');
      const parsed = promptItemSchema.parse(raw);
      expect(parsed.admission).toBe('failed');
      expect(parsed.admission_error).toEqual({
        code: ErrorCode.INTERNAL_ERROR,
        message: 'Upstream gateway failed',
        details: {
          statusCode: 502,
          upstreamErrorCode: 'bad_gateway',
          requestId: 'req-fail-1',
          upstreamDetails: {
            code: 'bad_gateway',
            message: 'Upstream gateway timed out',
          },
        },
        cause: 'socket hang up (code=ECONNRESET)',
      });
      const serialized = JSON.stringify(parsed);
      expect(serialized).not.toContain('sk-secret-value');
      expect(serialized).not.toContain('top-secret');
      expect(serialized).not.toContain('super-secret');
      expect(serialized).not.toContain('sid=secret');
      expect(serialized).not.toContain('secretInternalFrame');
    } finally {
      await ingress.close();
    }
  });

  it('preserves allowlisted admission_error details and cause on held durable prompts after submission begins', async () => {
    const heldError = new Error2(ErrorCodes.WORK_ADMISSION_FENCED, 'Delivery uncertain during switch', {
      cause: Object.assign(new Error('HTTP/2 stream reset'), { code: 'ERR_HTTP2_STREAM_ERROR' }),
      details: {
        operationId: 'op-switch-9',
        statusCode: 503,
        requestId: 'req-held-9',
        token: 'secret-token-must-not-leak',
      },
    });
    const { ingress } = createHarness({
      submit: async (_sessionId, execution) => {
        await execution.beforeSubmit();
        throw heldError;
      },
    });
    try {
      await ingress.submit(
        'sess-1',
        {
          prompt_id: 'p-diag-held',
          admission: 'durable',
          content: [{ type: 'text', text: 'diagnose held' }],
        },
        'fp-diag-held',
      );
      await vi.waitFor(async () => {
        const current = await ingress.lookup('sess-1', 'main', 'p-diag-held');
        expect(current?.admission).toBe('held');
      });
      const raw = await ingress.lookup('sess-1', 'main', 'p-diag-held');
      const parsed = promptItemSchema.parse(raw);
      expect(parsed.admission).toBe('held');
      expect(parsed.admission_error).toEqual({
        code: ErrorCode.WORK_ADMISSION_FENCED,
        message: 'Delivery uncertain during switch',
        details: {
          operationId: 'op-switch-9',
          statusCode: 503,
          requestId: 'req-held-9',
        },
        cause: 'HTTP/2 stream reset (code=ERR_HTTP2_STREAM_ERROR)',
      });
      expect(JSON.stringify(parsed)).not.toContain('secret-token-must-not-leak');
    } finally {
      await ingress.close();
    }
  });
});
