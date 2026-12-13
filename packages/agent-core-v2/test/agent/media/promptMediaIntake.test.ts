import { Readable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  resetUnexpectedErrorHandler,
  setUnexpectedErrorHandler,
} from '#/_base/errors/unexpectedError';
import { fileNotFoundError, type IFileService } from '#/app/file/fileService';
import type { ContentPart } from '#/kosong/contract/message';
import { materializePromptDaemonRefs, type PromptMediaIntakeDeps } from '#/agent/media/promptMediaIntake';
import type { ISessionMediaStore } from '#/agent/media/sessionMediaStore';

function daemonImagePart(fileId: string, originalFileId?: string): ContentPart {
  return {
    type: 'image_url',
    imageUrl: {
      url: `kimi-file://${fileId}`,
      ...(originalFileId === undefined ? {} : { originalFileId }),
    },
  };
}

function harness(fileError: (fileId: string) => Error | undefined): {
  deps: PromptMediaIntakeDeps;
  materialize: ISessionMediaStore['materialize'] & ReturnType<typeof vi.fn>;
  unexpected: unknown[];
} {
  const unexpected: unknown[] = [];
  setUnexpectedErrorHandler((error) => unexpected.push(error));
  const materialize: ISessionMediaStore['materialize'] & ReturnType<typeof vi.fn> = vi.fn(async () => '/tmp/x');
  const files: IFileService = {
    _serviceBrand: undefined,
    save: vi.fn(async () => {
      throw new Error('not implemented in this harness');
    }) as IFileService['save'],
    get: vi.fn(async (fileId: string) => {
      const error = fileError(fileId);
      if (error !== undefined) throw error;
      return {
        meta: {
          id: fileId,
          size: 4,
          name: 'x.png',
          media_type: 'image/png',
          created_at: new Date(0).toISOString(),
        },
        stream: () => Readable.from([Buffer.from('data')]),
      };
    }),
    delete: vi.fn(async () => undefined),
  };
  const mediaStore: ISessionMediaStore = {
    _serviceBrand: undefined,
    pathFor: () => undefined,
    resolveDisplayPath: async () => undefined,
    read: async () => undefined,
    open: async () => undefined,
    materialize,
  };
  return {
    deps: {
      files,
      mediaStore,
    },
    materialize,
    unexpected,
  };
}

describe('materializePromptDaemonRefs error tiering', () => {
  afterEach(() => {
    resetUnexpectedErrorHandler();
  });

  it('silently degrades when the daemon original is already gone', async () => {
    const { deps, materialize, unexpected } = harness(() => fileNotFoundError('f_gone'));
    await materializePromptDaemonRefs([daemonImagePart('f_comp', 'f_gone')], deps);
    expect(materialize).not.toHaveBeenCalled();
    expect(unexpected).toHaveLength(0);
  });

  it('reports unknown storage failures with the original error as cause instead of swallowing them', async () => {
    const failure = new Error('disk exploded');
    const { deps, unexpected } = harness((fileId) => fileId === 'f_orig' ? failure : undefined);
    await materializePromptDaemonRefs([daemonImagePart('f_comp', 'f_orig')], deps);
    expect(unexpected).toHaveLength(1);
    const reported = unexpected[0] as Error & { cause?: unknown };
    expect(reported.message).toContain('f_orig');
    expect(reported.cause).toBe(failure);
  });

  it('materializes both the compressed daemon ref and the immutable original when both exist', async () => {
    const { deps, materialize, unexpected } = harness(() => undefined);
    await materializePromptDaemonRefs([daemonImagePart('f_comp', 'f_orig')], deps);
    expect(vi.mocked(deps.files.get).mock.calls.map(([id]) => id)).toEqual(['f_comp', 'f_orig']);
    expect(materialize).toHaveBeenCalledTimes(2);
    expect(unexpected).toHaveLength(0);
  });
});
