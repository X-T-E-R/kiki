import { sessionCommandRoutes } from '@kiki/klient/contract/session/commandRoutes';
import { HTTP_TRANSPORT_TIMEOUT_REASON } from '@kiki/klient/http-lite';
import { isUlid, RAW_SUBSTRATE_ROUTES } from '@kiki/protocol';
import { API_CODES, ApiError } from '@kiki/session-core/transport';

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const ROUTES = [
  ...Object.values(sessionCommandRoutes).map(({ method, suffix }) => ({ method, route: `/api/sessions/{session_id}${suffix}` })),
  ...[...Object.values(RAW_SUBSTRATE_ROUTES), '/api/klient/batch', '/api/klient/call', '/api/meta']
    .map((route) => ({ route, method: undefined })),
].map(({ method, route }) => ({
  method,
  // Parameter segments are never copied into the output, including caller-chosen identifiers.
  pattern: new RegExp(`^${route.replaceAll(/\{\w+\}/g, '[^/:]+')}$`),
  template: route.replaceAll(/\{\w+\}/g, ':id'),
}));

export interface TimeoutDiagnostics {
  readonly method?: string;
  readonly route?: string;
  readonly phase?: 'headers' | 'body';
  readonly elapsedMs?: number;
  readonly requestId?: string;
}

export function timeoutDiagnostics(error: unknown): TimeoutDiagnostics | undefined {
  if (!(error instanceof ApiError) || (error.code !== API_CODES.TIMEOUT && error.reason !== HTTP_TRANSPORT_TIMEOUT_REASON)) return undefined;
  const { details, requestId } = error;
  const fields = typeof details === 'object' && details !== null ? details as Record<string, unknown> : {};
  const { method: rawMethod, path, phase, elapsedMs, request_id } = fields;
  const method = typeof rawMethod === 'string' && METHODS.has(rawMethod) ? rawMethod : undefined;
  const pathname = typeof path === 'string' ? path.split(/[?#]/, 1)[0] : undefined;
  const id = requestId ?? request_id;
  return {
    method,
    route: method === undefined || pathname === undefined ? undefined : ROUTES.find((route) =>
      (route.method === undefined || route.method === method) && route.pattern.test(pathname),
    )?.template,
    phase: phase === 'headers' || phase === 'body' ? phase : undefined,
    elapsedMs: typeof elapsedMs === 'number' && Number.isSafeInteger(elapsedMs) && elapsedMs >= 0 ? elapsedMs : undefined,
    requestId: typeof id === 'string' && isUlid(id) ? id : undefined,
  };
}
