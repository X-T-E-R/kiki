import { ErrorCodes, isError2 } from '@kiki/agent-core-v2';

import { errEnvelope } from './envelope';
import { ErrorCode } from '@kiki/protocol';
import type { FastifyError, FastifyReply } from 'fastify';

interface ErrorHandlerHost {
  setErrorHandler(
    handler: (
      err: FastifyError,
      req: {
        id: string;
        readonly method?: string;
        readonly routeOptions?: { readonly url?: string };
        readonly raw?: { readonly destroyed?: boolean; readonly aborted?: boolean };
        log: { error: (obj: object | string, msg?: string) => void; debug?: (obj: object | string, msg?: string) => void };
      },
      reply: Pick<FastifyReply, 'status' | 'send' | 'type' | 'serializer' | 'removeHeader'> & {
        readonly sent?: boolean;
        readonly raw?: { readonly destroyed: boolean; readonly writableEnded: boolean; readonly headersSent?: boolean };
      },
    ) => void,
  ): unknown;
}

function classifyErrorType(err: { readonly code?: unknown; readonly name?: unknown }): string {
  if (typeof err.code === 'string' && err.code.length > 0) return err.code;
  if (typeof err.name === 'string' && err.name.length > 0) return err.name;
  return 'Error';
}

function isReplyFinalized(reply: {
  readonly sent?: boolean;
  readonly raw?: { readonly destroyed: boolean; readonly writableEnded: boolean; readonly headersSent?: boolean };
}): boolean {
  return (
    reply.sent === true ||
    reply.raw?.headersSent === true ||
    reply.raw?.writableEnded === true ||
    reply.raw?.destroyed === true
  );
}

function isCancellationError(err: unknown): boolean {
  if (err === 'aborted' || err === 'cancelled') return true;
  if (err === null || typeof err !== 'object') return false;
  const candidate = err as { readonly name?: unknown; readonly code?: unknown };
  return (
    candidate.name === 'AbortError' ||
    candidate.code === 'ABORT_ERR' ||
    candidate.code === 'ECONNRESET' ||
    candidate.code === 'ERR_STREAM_PREMATURE_CLOSE'
  );
}

function isClientDisconnected(
  req: { readonly raw?: { readonly destroyed?: boolean; readonly aborted?: boolean } },
  reply: { readonly raw?: { readonly destroyed: boolean; readonly writableEnded: boolean } },
): boolean {
  return (
    (reply.raw?.destroyed === true && !reply.raw.writableEnded) ||
    req.raw?.destroyed === true ||
    req.raw?.aborted === true
  );
}

function safeRouteMeta(req: {
  readonly method?: string;
  readonly routeOptions?: { readonly url?: string };
}): { readonly method?: string; readonly route?: string } {
  const meta: { method?: string; route?: string } = {};
  if (typeof req.method === 'string' && req.method.length > 0) meta.method = req.method;
  const route = req.routeOptions?.url;
  if (typeof route === 'string' && route.length > 0) meta.route = route;
  return meta;
}

/** Installs the catch-all REST error handler. Provider failures keep their wire code but add the
 *  engine's stable `error_kind` classification to `details`; their remaining details (upstream
 *  text, request ids) stay server-side. */
export function installErrorHandler(app: ErrorHandlerHost): void {
  app.setErrorHandler((err, req, reply) => {
    const requestId = req.id;
    const errorType = classifyErrorType(err);
    const routeMeta = safeRouteMeta(req);
    const clientAborted = isCancellationError(err) && isClientDisconnected(req, reply);
    if (clientAborted) {
      req.log.debug?.({ request_id: requestId, ...routeMeta }, 'request aborted by client');
      return;
    }
    if (isReplyFinalized(reply)) {
      req.log.error({ error_type: errorType, request_id: requestId, ...routeMeta }, 'unhandled error');
      return;
    }
    try {
      reply.type('application/json').serializer(JSON.stringify);
      reply.removeHeader('content-length');
      reply.removeHeader('content-range');
      reply.removeHeader('content-disposition');
      if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        reply
          .status(413)
          .send(errEnvelope(ErrorCode.VALIDATION_FAILED, 'request body exceeds the allowed size limit', requestId));
        return;
      }
      if (isError2(err) && err.code === ErrorCodes.CONFIG_INVALID) {
        reply
          .status(200)
          .send(errEnvelope(ErrorCode.VALIDATION_FAILED, err.message, requestId, err.stack));
        return;
      }
      if (isError2(err) && err.code === ErrorCodes.STORAGE_LOCKED) {
        reply.status(200).send(errEnvelope(ErrorCode.SESSION_LOCKED, err.message, requestId, err.stack));
        return;
      }
      if (isError2(err) && err.code === ErrorCodes.WORK_ADMISSION_FENCED) {
        reply.status(200).send({
          ...errEnvelope(ErrorCode.WORK_ADMISSION_FENCED, err.message, requestId, err.stack),
          details: err.details,
        });
        return;
      }
      if (isError2(err) && err.code === ErrorCodes.SESSION_INDEX_BUILDING) {
        reply
          .status(200)
          .send(errEnvelope(ErrorCode.SESSION_INDEX_BUILDING, err.message, requestId, err.stack));
        return;
      }
      req.log.error({ error_type: errorType, request_id: requestId, ...routeMeta }, 'unhandled error');
      const errorKind = isError2(err) ? providerErrorKindOf(err.details) : undefined;
      reply.status(200).send({
        ...errEnvelope(
          ErrorCode.INTERNAL_ERROR,
          err.message !== undefined && err.message !== '' ? err.message : 'internal error',
          requestId,
          err.stack,
        ),
        ...(errorKind === undefined ? {} : { details: { error_kind: errorKind } }),
      });
    } catch {
      return;
    }
  });
}

function providerErrorKindOf(details: Readonly<Record<string, unknown>> | undefined): string | undefined {
  const kind = details?.['error_kind'];
  return typeof kind === 'string' && kind.length > 0 ? kind : undefined;
}
