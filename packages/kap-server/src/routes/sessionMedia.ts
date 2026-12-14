import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyReply, FastifyRequest } from 'fastify';

import {
  agentScopeOf,
  ErrorCodes,
  IBootstrapService,
  ISessionContext,
  ISessionMetadata,
  IWorkspaceService,
  isError2,
  SessionIndexReconcilePendingError,
  sessionScopeOf,
  workspacePersistenceScope,
  type SessionSummary,
} from '@kiki/agent-core-v2';
import {
  ISessionMediaStore,
  type SessionMediaFile,
} from '@kiki/agent-core-v2/agent/media/sessionMediaStore';
import {
  FileErrors,
  IFileService,
  isFileError,
} from '@kiki/agent-core-v2/app/file/fileService';
import { ISessionIndex } from '@kiki/agent-core-v2/app/sessionIndex/sessionIndex';
import { ISessionManager } from '@kiki/agent-core-v2/app/sessionManager/sessionManager';
import { ScopedMediaStore } from '@kiki/agent-core-v2/agent/media/sessionMediaStoreService';
import { IAtomicDocumentStore } from '@kiki/agent-core-v2/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '@kiki/agent-core-v2/persistence/interface/storage';
import type { Scope } from '@kiki/agent-core-v2/_base/di/scope';
import { parseMediaBlobRef } from '@kiki/transcript';
import { z } from 'zod';

import { buildContentDisposition } from '../lib/contentDisposition';
import { parseRangeHeader, pickHeader } from '../lib/httpRange';
import { requestLog } from '../lib/requestLog';
import { createDeferredCleanup, type SessionOperationLease } from '../lib/sessionOperationLease';
import { defineRoute } from '../middleware/defineRoute';
import { mountRoute, type RouteHost } from '../middleware/routeHost';
import { openApiDocumentJsonSchema } from '../middleware/schema';
import { ErrorCode, envelopeSchema, errEnvelope } from '@kiki/protocol';
import { withReplyCloseSignal } from '../procedures/requestSignal';
import { peerAudience } from '../services/connections/audience';
import { createMediaPreview, MediaPreviewUnavailableError } from '../services/mediaPreview';
import { publishedInlineMediaReader } from '../services/publishedMedia';
import { openPersistedToolMedia, sessionScopeOfLive } from '../services/persistedToolMedia';
import type { TranscriptService } from '../services/transcript/transcriptService';
import { openContentOriginal } from '../services/contentOriginal';
import { CanonicalEntityPreparingError } from '../services/history/historyCanonicalReader';
import { ContentChangedError } from '../transport/klient/boundedContent';

const sessionMediaParamSchema = z.object({
  session_id: z.string().min(1),
  file_id: z.string().min(1),
});

const sessionMediaPreviewQuerySchema = z.object({
  media_type: z.string().min(1).max(128).regex(/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u).optional(),
});

async function serveSessionMedia(
  core: Scope,
  req: FastifyRequest,
  reply: FastifyReply,
  params: { readonly session_id: string; readonly file_id: string },
  transcriptService?: TranscriptService,
): Promise<unknown> {
  return withReplyCloseSignal(reply, async (signal) => {
    const { session_id, file_id } = params;
    let operation: SessionOperationLease | undefined;
    let stream: Readable | undefined;
    let responseCleanup: ReturnType<typeof createDeferredCleanup> | undefined;
    try {
      const opened = await openSessionMedia(core, session_id, file_id, transcriptService, signal);
      signal.throwIfAborted();
      operation = opened.operation;
      if (!opened.sessionExists) {
        reply.code(404).send(errEnvelope(ErrorCode.SESSION_NOT_FOUND, 'session not found', req.id));
        return;
      }
      const file = opened.file;
      if (file === undefined) {
        return await reply.code(404).send(errEnvelope(ErrorCode.FILE_NOT_FOUND, 'file not found', req.id));
      }

      const etag = `"${session_id}-${file_id}-${file.size}"`;
      reply.type(file.mediaType)
        .header('content-disposition', buildContentDisposition(file.name, file.mediaType))
        .header('accept-ranges', 'bytes')
        .header('cache-control', opened.persistable ? 'private, max-age=31536000, immutable' : 'private, no-store')
        .header('etag', etag);
      const rawRange = pickHeader(req.headers, 'range');
      if (rawRange === undefined && pickHeader(req.headers, 'if-none-match') === etag) {
        return await reply.code(304).send(null);
      }

      const ifRange = pickHeader(req.headers, 'if-range');
      const effectiveRange = ifRange === undefined || ifRange.trim() === etag ? rawRange : undefined;
      const range = parseRangeHeader(effectiveRange, file.size);
      if (range !== null) {
        reply.header('content-range', `bytes ${range.start}-${range.end}/${file.size}`)
          .header('content-length', range.length).code(206);
      } else {
        reply.header('content-length', file.size).code(200);
      }
      stream = Readable.from(file.stream(range === null ? undefined : { start: range.start, end: range.end }));
      const downloadStream = stream;
      responseCleanup = createDeferredCleanup(
        () => operation?.dispose(),
        (error) => {
          requestLog(req)?.error({ session_id, file_id, err: error }, 'session media cleanup failed');
          downloadStream.destroy(error instanceof Error ? error : new Error(String(error)));
        },
      );
      downloadStream.on('error', (error: unknown) => {
        requestLog(req)?.warn({ session_id, file_id, err: error }, 'session media stream error');
        downloadStream.destroy();
        responseCleanup?.release();
      });
      downloadStream.once('close', () => { responseCleanup?.release(); });
      reply.raw.once('finish', () => { responseCleanup?.release(); });
      reply.raw.once('close', () => { downloadStream.destroy(); responseCleanup?.release(); });
      return await reply.send(downloadStream);
    } catch (error) {
      stream?.destroy();
      responseCleanup?.release();
      await responseCleanup?.wait();
      throw error;
    } finally {
      if (stream === undefined) await operation?.dispose();
    }
  });
}

async function serveSessionMediaPreview(
  core: Scope,
  req: FastifyRequest,
  reply: FastifyReply,
  params: { readonly session_id: string; readonly file_id: string },
  query: { readonly media_type?: string },
  transcriptService?: TranscriptService,
): Promise<unknown> {
  const { session_id, file_id } = params;
  return withReplyCloseSignal(reply, async (signal) => {
    let operation: SessionOperationLease | undefined;
    try {
      const opened = await openSessionMedia(core, session_id, file_id, transcriptService, signal);
      operation = opened.operation;
      signal.throwIfAborted();
      if (!opened.sessionExists) return await reply.code(404).send(errEnvelope(ErrorCode.SESSION_NOT_FOUND, 'session not found', req.id));
      const file = opened.file;
      if (file === undefined) return await reply.code(404).send(errEnvelope(ErrorCode.FILE_NOT_FOUND, 'file not found', req.id));
      const etag = `"preview-v2-${session_id}-${file_id}-${file.size}-${query.media_type ?? file.mediaType}"`;
      reply.header('etag', etag).header('accept-ranges', 'bytes');
      if (!opened.persistable) {
        reply.header('cache-control', 'private, no-store');
      } else if (
        !file_id.startsWith('raw:') &&
        !file_id.startsWith('inline') &&
        peerAudience(req) === undefined &&
        !(typeof req.headers['authorization'] === 'string' && req.headers['authorization'].includes('ksa_'))
      ) {
        reply.header('cache-control', 'private, max-age=31536000, immutable');
      }
      if (pickHeader(req.headers, 'range') === undefined && pickHeader(req.headers, 'if-none-match') === etag) return await reply.code(304).send(undefined);
      let homeDir = '';
      if (opened.persistable) {
        try {
          homeDir = core.accessor?.get(IBootstrapService)?.homeDir ?? '';
        } catch {
          homeDir = '';
        }
      }
      const cacheKey = opened.persistable ? `${homeDir}\0${etag}` : `\0${etag}`;
      const result = await createMediaPreview(file, query.media_type, signal, cacheKey, {
        persistToDisk: opened.persistable && homeDir.length > 0,
      });
      if (reply.raw.destroyed) return;
      reply.type(result.mime).header('content-disposition', buildContentDisposition(file.name, result.mime));
      const range = parseRangeHeader(pickHeader(req.headers, 'range'), result.bytes.byteLength);
      const bytes = range === null ? result.bytes : result.bytes.subarray(range.start, range.end + 1);
      if (range !== null) reply.code(206).header('content-range', `bytes ${range.start}-${range.end}/${result.bytes.byteLength}`);
      else reply.code(200);
      return await reply.header('content-length', bytes.byteLength).send(Buffer.from(bytes));
    } catch (error) {
      if (reply.raw.destroyed) return;
      if (error instanceof CanonicalEntityPreparingError) return await reply.code(503).send(errEnvelope(ErrorCode.SESSION_BUSY, error.message, req.id));
      if (!(error instanceof MediaPreviewUnavailableError)) throw error;
      return await reply.type('application/json').code(415).send(errEnvelope(ErrorCode.VALIDATION_FAILED, error.message, req.id));
    } finally {
      await operation?.dispose();
    }
  });
}

export function registerSessionMediaRoutes(app: RouteHost, core: Scope, transcriptService?: TranscriptService): void {
  const errorResponse = openApiDocumentJsonSchema(envelopeSchema(z.null()), 'output');
  const route = defineRoute(
    {
      method: 'GET',
      path: '/sessions/{session_id}/media/{file_id}',
      params: sessionMediaParamSchema,
      rawResponse: {
        200: { type: 'string', format: 'binary' },
        206: { type: 'string', format: 'binary' },
        404: errorResponse,
        500: errorResponse,
      },
      description: 'Download session-canonical prompt media by file ID',
      tags: ['files'],
    },
    async (req, reply) => {
      try {
        await serveSessionMedia(core, req, reply, req.params, transcriptService);
      } catch (error) {
        if (reply.raw.destroyed) return;
        if (
          error instanceof CanonicalEntityPreparingError ||
          error instanceof SessionIndexReconcilePendingError ||
          (isError2(error) && error.code === ErrorCodes.SESSION_INDEX_BUILDING)
        ) {
          reply.code(503).send(errEnvelope(ErrorCode.SESSION_BUSY, error.message, req.id));
          return;
        }
        if (error instanceof ContentChangedError) { reply.code(409).send(errEnvelope(ErrorCode.PAGE_TOKEN_MISMATCH, error.message, req.id)); return; }
        requestLog(req)?.error({ err: error }, 'session media download failed');
        reply.code(500).send(errEnvelope(
          ErrorCode.INTERNAL_ERROR,
          error instanceof Error ? error.message : 'file download failed',
          req.id,
        ));
      }
    },
  );
  mountRoute(app, route);
  const preview = defineRoute({
    method: 'GET', path: '/sessions/{session_id}/media/{file_id}/preview', params: sessionMediaParamSchema,
    querystring: sessionMediaPreviewQuerySchema,
    rawResponse: { 200: { type: 'string', format: 'binary' }, 206: { type: 'string', format: 'binary' }, 304: { type: 'null' }, 404: errorResponse, 415: errorResponse },
    description: 'Small source-generated session media preview; media_type is a MIME hint, not file authorization', tags: ['files'],
  }, (req, reply) => serveSessionMediaPreview(core, req, reply, req.params, req.query, transcriptService));
  mountRoute(app, preview);
  const canonicalIdRoute = defineRoute({
    method: 'GET', path: '/sessions/{session_id}/media/*',
    params: z.object({ session_id: z.string().min(1), '*': z.string().min(1) }),
    querystring: sessionMediaPreviewQuerySchema,
    rawResponse: { 200: { type: 'string', format: 'binary' }, 206: { type: 'string', format: 'binary' } },
    description: 'Canonical inline and original-content media IDs', tags: ['files'],
  }, async (req, reply) => {
    const wildcard = req.params['*'];
    const isPreview = wildcard.endsWith('/preview');
    const params = { session_id: req.params.session_id, file_id: isPreview ? wildcard.slice(0, -8) : wildcard };
    try {
      if (isPreview) await serveSessionMediaPreview(core, req, reply, params, req.query, transcriptService);
      else await serveSessionMedia(core, req, reply, params, transcriptService);
    } catch (error) {
      if (error instanceof CanonicalEntityPreparingError) { reply.code(503).send(errEnvelope(ErrorCode.SESSION_BUSY, error.message, req.id)); return; }
      if (error instanceof ContentChangedError) { reply.code(409).send(errEnvelope(ErrorCode.PAGE_TOKEN_MISMATCH, error.message, req.id)); return; }
      throw error;
    }
  });
  mountRoute(app, canonicalIdRoute);
}

async function isSessionMediaPersistable(
  core: Scope,
  sessionId: string,
  summary?: SessionSummary,
): Promise<boolean> {
  try {
    const manager = core.accessor?.get(ISessionManager);
    if (manager === undefined || typeof manager.isEphemeral !== 'function') return false;
    if (manager.isEphemeral(sessionId)) return false;
    const live = manager.get(sessionId);
    if (live !== undefined) {
      return isLiveSessionPersistable(manager, sessionId, live);
    }
    const resolved = summary ?? await core.accessor.get(ISessionIndex).get(sessionId);
    if (resolved === undefined || resolved.private !== false) return false;
    return true;
  } catch {
    return false;
  }
}

function liveSessionOf(core: Scope, sessionId: string): {
  readonly manager: ISessionManager;
  readonly live: ReturnType<ISessionManager['get']>;
} | undefined {
  try {
    const manager = core.accessor?.get(ISessionManager);
    if (manager === undefined || typeof manager.isEphemeral !== 'function') return undefined;
    return { manager, live: manager.get(sessionId) };
  } catch {
    return undefined;
  }
}

function isLiveSessionPersistable(
  manager: ISessionManager,
  sessionId: string,
  live: NonNullable<ReturnType<ISessionManager['get']>>,
): boolean {
  try {
    if (typeof manager.isEphemeral !== 'function' || manager.isEphemeral(sessionId)) return false;
    const ctx = live.accessor.get(ISessionContext);
    if (ctx.ephemeral !== false) return false;
    const ctxPrivate = ctx.isPrivate?.();
    if (ctxPrivate === true) return false;
    const meta = live.accessor.get(ISessionMetadata);
    const metaPrivate = meta.isPrivate?.() ?? meta.snapshot().private;
    if (metaPrivate === true) return false;
    if (ctxPrivate !== false && metaPrivate !== false) return false;
    return true;
  } catch {
    return false;
  }
}

async function openFromLiveSession(
  core: Scope,
  sessionId: string,
  fileId: string,
  manager: ISessionManager,
  live: NonNullable<ReturnType<ISessionManager['get']>>,
): Promise<{
  readonly sessionExists: boolean;
  readonly persistable: boolean;
  readonly file?: SessionMediaFile;
}> {
  const persistable = isLiveSessionPersistable(manager, sessionId, live);
  if (fileId.startsWith('blobref:')) {
    const sessionScope = sessionScopeOfLive(core, live, sessionId);
    return {
      sessionExists: true,
      persistable,
      file: await openPersistedToolMedia(core, sessionScope, fileId),
    };
  }
  const file =
    await live.accessor.get(ISessionMediaStore).open(fileId) ??
    await openStagedUpload(core, fileId, sessionId);
  return { sessionExists: true, persistable, file };
}

async function getSessionSummaryOrThrowIfNotLive(core: Scope, sessionId: string): Promise<SessionSummary | undefined> {
  return core.accessor.get(ISessionIndex).get(sessionId);
}

export async function openSessionMedia(
  core: Scope,
  sessionId: string,
  fileId: string,
  service?: TranscriptService,
  signal?: AbortSignal,
): Promise<{
  readonly sessionExists: boolean;
  readonly persistable: boolean;
  readonly file?: SessionMediaFile;
  readonly operation?: SessionOperationLease;
}> {
  if (fileId.startsWith('raw:') || fileId.startsWith('inline-content:') || fileId.startsWith('inline:')) {
    if (service === undefined) return { sessionExists: true, persistable: false };
    const persistable = await isSessionMediaPersistable(core, sessionId);
    const read = () => fileId.startsWith('raw:') ? openContentOriginal(service, sessionId, fileId, signal)
      : publishedInlineMediaReader(core, service, sessionId, signal)(fileId);
    const deadline = Date.now() + 60_000;
    for (;;) {
      signal?.throwIfAborted();
      try { return { sessionExists: true, persistable, file: await read() }; }
      catch (error) {
        if (!(error instanceof CanonicalEntityPreparingError) || Date.now() >= deadline) throw error;
        await delay(80, undefined, { signal });
      }
    }
  }
  const liveEntry = liveSessionOf(core, sessionId);
  if (liveEntry?.live !== undefined) {
    return openFromLiveSession(core, sessionId, fileId, liveEntry.manager, liveEntry.live);
  }
  let summary: SessionSummary | undefined;
  try {
    summary = await getSessionSummaryOrThrowIfNotLive(core, sessionId);
  } catch (error) {
    if (
      error instanceof SessionIndexReconcilePendingError ||
      (isError2(error) && error.code === ErrorCodes.SESSION_INDEX_BUILDING)
    ) {
      const liveOnError = liveSessionOf(core, sessionId);
      if (liveOnError?.live !== undefined) {
        return openFromLiveSession(core, sessionId, fileId, liveOnError.manager, liveOnError.live);
      }
    }
    throw error;
  }
  if (summary !== undefined) {
    const persistable = await isSessionMediaPersistable(core, sessionId, summary);
    const sessionScope = sessionScopeOf(
      workspacePersistenceScope(core.accessor.get(IBootstrapService).scope('sessions'), summary.workspaceId),
      summary.id,
    );
    if (fileId.startsWith('blobref:')) {
      return {
        sessionExists: true,
        persistable,
        file: await openPersistedToolMedia(core, sessionScope, fileId),
      };
    }
    const store = new ScopedMediaStore(
      `${sessionScope}/media`,
      core.accessor.get(IFileSystemStorageService),
      core.accessor.get(IAtomicDocumentStore),
    );
    return {
      sessionExists: true,
      persistable,
      file: await store.open(fileId) ?? await openStagedUpload(core, fileId, sessionId),
    };
  }
  const liveAfter = liveSessionOf(core, sessionId);
  if (liveAfter?.live !== undefined) {
    return openFromLiveSession(core, sessionId, fileId, liveAfter.manager, liveAfter.live);
  }
  return { sessionExists: false, persistable: false };
}

const SOURCE_ID_RE = /^[a-f0-9]{64}$/u;

interface PersistedAttachmentSourceRecord {
  readonly version?: number;
  readonly sourceId?: string;
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly blobId?: string;
  readonly path?: string;
}

export async function resolveTrustedSessionAttachmentHostSource(
  core: Scope,
  sessionId: string,
  fileId: string,
  _service?: TranscriptService,
  signal?: AbortSignal,
  sourceId?: string,
): Promise<{ readonly path: string; readonly workspaceRoot?: string } | undefined> {
  signal?.throwIfAborted();
  const findLive = () => {
    try {
      return core.accessor?.get(ISessionManager)?.get(sessionId);
    } catch {
      return undefined;
    }
  };
  let live = findLive();
  let summary: Awaited<ReturnType<ISessionIndex['get']>>;
  if (live === undefined) {
    try {
      summary = await core.accessor.get(ISessionIndex).get(sessionId);
    } catch {
      summary = undefined;
    }
    signal?.throwIfAborted();
    if (summary === undefined) {
      live = findLive();
    }
  }
  let sessionScope: string;
  let workspaceRoot: string | undefined;
  if (live !== undefined) {
    const ctx = live.accessor.get(ISessionContext);
    sessionScope = sessionScopeOfLive(core, live, sessionId);
    workspaceRoot = ctx.cwd;
    if (workspaceRoot === undefined) {
      try {
        workspaceRoot = (await core.accessor.get(IWorkspaceService).get(ctx.workspaceId))?.root;
      } catch {
        workspaceRoot = undefined;
      }
    }
    if (!fileId.startsWith('blobref:')) {
      try {
        const file = await live.accessor.get(ISessionMediaStore).open(fileId);
        if (file?.path !== undefined && file.path.length > 0) {
          return { path: file.path, workspaceRoot };
        }
      } catch {
        return undefined;
      }
      return undefined;
    }
  } else {
    if (summary === undefined) return undefined;
    workspaceRoot = summary.cwd;
    if (workspaceRoot === undefined) {
      try {
        workspaceRoot = (await core.accessor.get(IWorkspaceService).get(summary.workspaceId))?.root;
      } catch {
        workspaceRoot = undefined;
      }
    }
    sessionScope = sessionScopeOf(
      workspacePersistenceScope(core.accessor.get(IBootstrapService).scope('sessions'), summary.workspaceId),
      sessionId,
    );
    if (!fileId.startsWith('blobref:')) {
      try {
        const store = new ScopedMediaStore(
          `${sessionScope}/media`,
          core.accessor.get(IFileSystemStorageService),
          core.accessor.get(IAtomicDocumentStore),
        );
        const file = await store.open(fileId);
        if (file?.path !== undefined && file.path.length > 0) {
          return { path: file.path, workspaceRoot };
        }
      } catch {
        return undefined;
      }
      return undefined;
    }
  }
  const ref = parseMediaBlobRef(fileId);
  if (ref?.kind !== 'agent') return undefined;
  if (sourceId === undefined || !SOURCE_ID_RE.test(sourceId)) return undefined;
  const agentScope = agentScopeOf(sessionScope, ref.agentId);
  let documents: IAtomicDocumentStore | undefined;
  try {
    documents = core.accessor.get(IAtomicDocumentStore);
  } catch {
    documents = undefined;
  }
  if (documents === undefined) return undefined;
  try {
    const sourceRecord = await documents.get<PersistedAttachmentSourceRecord>(
      `${agentScope}/blobs`,
      `sources/${sourceId}.json`,
    );
    if (
      sourceRecord !== undefined &&
      sourceRecord.version === 1 &&
      sourceRecord.sourceId === sourceId &&
      sourceRecord.sessionId === sessionId &&
      sourceRecord.agentId === ref.agentId &&
      sourceRecord.blobId === fileId &&
      typeof sourceRecord.path === 'string' &&
      sourceRecord.path.length > 0
    ) {
      return { path: sourceRecord.path, workspaceRoot };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function openStagedUpload(
  core: Scope,
  fileId: string,
  sessionId: string,
): Promise<SessionMediaFile | undefined> {
  try {
    const uploaded = await core.accessor.get(IFileService).get(fileId);
    if (uploaded.meta.session_id !== sessionId) return undefined;
    return {
      name: uploaded.meta.name,
      mediaType: uploaded.meta.media_type,
      size: uploaded.meta.size,
      stream: (range) => uploaded.stream(range),
    };
  } catch (error) {
    if (isFileError(error, FileErrors.codes.FILE_NOT_FOUND)) return undefined;
    throw error;
  }
}
