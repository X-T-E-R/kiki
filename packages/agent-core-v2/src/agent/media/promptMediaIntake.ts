import { FileErrors, isFileError, type IFileService } from '#/app/file/fileService';
import { onUnexpectedError } from '#/_base/errors/unexpectedError';
import { abortable } from '#/_base/utils/abort';
import type { ContentPart } from '#/kosong/contract/message';

import { daemonFileRefFromPart } from './mediaRef';
import { ISessionMediaStore } from './sessionMediaStore';

function reportUnexpectedIntakeError(error: unknown, fileId: string): void {
  onUnexpectedError(new Error(`prompt media intake failed to materialize ${fileId}`, { cause: error }));
}

function isExpectedAbsentSource(error: unknown): boolean {
  return isFileError(error, FileErrors.codes.FILE_NOT_FOUND);
}

export interface PromptMediaIntakeDeps {
  readonly files: IFileService;
  readonly mediaStore: ISessionMediaStore;
  readonly signal?: AbortSignal;
}

export async function materializePromptDaemonRefs(
  content: readonly ContentPart[],
  deps: PromptMediaIntakeDeps,
): Promise<void> {
  for (const part of content) {
    deps.signal?.throwIfAborted();
    const daemonPart = daemonFileRefFromPart(part);
    if (daemonPart !== undefined) {
      await materializeRef(deps, daemonPart.ref.fileId);
    }
    const originalFileId = part.type === 'image_url' ? part.imageUrl.originalFileId : undefined;
    if (originalFileId !== undefined && originalFileId !== daemonPart?.ref.fileId) {
      await materializeRef(deps, originalFileId);
    }
  }
}

async function materializeRef(deps: PromptMediaIntakeDeps, fileId: string): Promise<void> {
  try {
    const file =
      deps.signal === undefined
        ? await deps.files.get(fileId)
        : await abortable(deps.files.get(fileId), deps.signal);
    await deps.mediaStore.materialize({
      fileId,
      size: file.meta.size,
      name: file.meta.name,
      mimeType: file.meta.media_type,
      stream: () => file.stream(),
      signal: deps.signal,
    });
  } catch (error: unknown) {
    deps.signal?.throwIfAborted();
    if (!isExpectedAbsentSource(error)) reportUnexpectedIntakeError(error, fileId);
  }
}
