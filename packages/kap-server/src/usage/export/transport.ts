import { createHash, createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { isBlockedIp, isFakeIpAddress, isPrivateOrBlockedHost, stripHostBrackets } from '@kiki/agent-core-v2/app/plugin/networkSafety';
import { planHttpConnection, validateHttpEndpoint } from '@nb-corp/nb-im';
import type { UsageExportDestination } from '@kiki/protocol';
import { resolvePublicHostViaDoH } from '../../lib/dohResolve';
import type { UsageExportHttpRequest, UsageExportHttpResponse } from './adapter';
import type { UsageExportSecretStore } from './secrets';

/** Single pinned IP target planned for an outbound usage export or auth connection. */
export interface PlannedUsageExportTarget {
  readonly ip: string;
  readonly family: 4 | 6;
}

/** Validated URL and ordered candidate IP targets for a pinned usage export or auth connection. */
export interface PlannedUsageExportConnection {
  readonly url: URL;
  readonly targets: readonly PlannedUsageExportTarget[];
}

/** Single pinned HTTP attempt parameters passed to an injectable transport hook. */
export interface PinnedUsageAttemptInput {
  readonly url: URL;
  readonly target: PlannedUsageExportTarget;
  readonly path: string;
  readonly headers: Readonly<Record<string, string | number>>;
  readonly body: Uint8Array;
  readonly signal: AbortSignal;
  readonly maxResponseBytes: number;
  readonly tooLargeError: string;
  readonly abortError: string;
  readonly timeoutError: string;
  readonly connectTimeoutMs: number;
  readonly overallDeadlineMs: number;
}

/** Result of a single pinned HTTP attempt, distinguishing pre-response transport errors from post-response failures. */
export type PinnedUsageAttemptOutcome =
  | { readonly ok: true; readonly status: number; readonly body: string; readonly retryAfterMs?: number }
  | { readonly ok: false; readonly preResponse: boolean; readonly error: unknown };

/** Optional dependency hooks for isolated testing of Fake-IP planning and connection fallback. */
export interface UsageExportTransportHooks {
  readonly planConnection?: typeof planHttpConnection;
  readonly lookupFn?: (hostname: string) => Promise<readonly { readonly address: string; readonly family?: number }[]>;
  readonly dohResolveFn?: (
    hostname: string,
    signal?: AbortSignal,
  ) => Promise<readonly { readonly address: string; readonly family?: number }[]>;
  readonly attemptFn?: (input: PinnedUsageAttemptInput) => Promise<PinnedUsageAttemptOutcome>;
}

/** Options for sending a pinned HTTP/HTTPS POST with pre-response fallback across planned IP targets. */
export interface PinnedUsagePostOptions {
  readonly url: URL;
  readonly targets: readonly PlannedUsageExportTarget[];
  readonly path: string;
  readonly headers: Record<string, string | number>;
  readonly body: Uint8Array;
  readonly signal: AbortSignal;
  readonly permit?: () => boolean;
  readonly revokedError?: string;
  readonly timeoutMs: number;
  readonly timeoutError: string;
  readonly maxResponseBytes: number;
  readonly tooLargeError: string;
  readonly abortError: string;
  readonly attemptFn?: (input: PinnedUsageAttemptInput) => Promise<PinnedUsageAttemptOutcome>;
}

export function validateExportTarget(destination: UsageExportDestination['target']): void {
  if (destination.kind === 'script') return;
  const url = validateHttpEndpoint(destination.endpoint, destination.private_grant);
  if (url.search) throw new Error('endpoint-query-not-allowed');
  if (destination.kind === 'webhook' && destination.authentication === 'bearer' && url.protocol !== 'https:') throw new Error('bearer-requires-https');
}

export function retryAfter(value: string | undefined, now = Date.now()): number | undefined {
  if (value === undefined) return undefined;
  const seconds = Number(value); const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, 86_400_000) : undefined;
}

/** Plans pinned outbound connection targets, verifying Fake-IP DNS resolutions over public DoH when needed. */
export async function planUsageExportTargets(
  input: {
    readonly url: string;
    readonly private_grant?: Parameters<typeof planHttpConnection>[0]['private_grant'];
    readonly signal?: AbortSignal;
  },
  hooks: UsageExportTransportHooks = {},
): Promise<PlannedUsageExportConnection> {
  const planner = hooks.planConnection ?? planHttpConnection;
  try {
    const plan = await planner({
      url: input.url,
      body: '',
      content_type: 'application/json',
      private_grant: input.private_grant,
    });
    return {
      url: plan.url,
      targets: [{ ip: plan.ip, family: plan.family }],
    };
  } catch (error) {
    if (
      !(error instanceof Error)
      || error.message !== 'unsafe_endpoint'
      || input.private_grant !== undefined
    ) {
      throw error;
    }
    const parsed = validateHttpEndpoint(input.url, undefined);
    const bare = stripHostBrackets(parsed.hostname);
    if (parsed.protocol !== 'https:' || isIP(bare) !== 0 || isPrivateOrBlockedHost(bare)) {
      throw error;
    }
    const lookupFn = hooks.lookupFn ?? ((host: string) => lookup(host, { all: true }));
    let records: readonly { readonly address: string; readonly family?: number }[];
    try {
      records = await lookupFn(bare);
    } catch {
      throw error;
    }
    if (records.length === 0) throw error;
    const fakeIpTargets: PlannedUsageExportTarget[] = [];
    for (const record of records) {
      const clean = stripHostBrackets(record.address.trim());
      const kind = isIP(clean);
      if (kind === 0) throw error;
      if (isBlockedIp(clean)) {
        if (!isFakeIpAddress(clean)) throw error;
        fakeIpTargets.push({ ip: clean, family: kind === 6 ? 6 : 4 });
      }
    }
    if (fakeIpTargets.length === 0) throw error;
    if (hooks.lookupFn !== undefined && hooks.dohResolveFn === undefined) throw error;
    const dohResolveFn = hooks.dohResolveFn ?? resolvePublicHostViaDoH;
    let verifiedRecords: readonly { readonly address: string; readonly family?: number }[];
    try {
      verifiedRecords = await dohResolveFn(bare, input.signal);
    } catch {
      throw error;
    }
    if (verifiedRecords.length === 0) throw error;
    const seen = new Set<string>();
    const targets: PlannedUsageExportTarget[] = [];
    const pushTarget = (ip: string, family: 4 | 6): void => {
      if (seen.has(ip)) return;
      seen.add(ip);
      targets.push({ ip, family });
    };
    for (const record of verifiedRecords) {
      const clean = stripHostBrackets(record.address.trim());
      const kind = isIP(clean);
      if (kind === 0 || isBlockedIp(clean)) throw error;
      pushTarget(clean, kind === 6 ? 6 : 4);
    }
    for (const target of fakeIpTargets) {
      pushTarget(target.ip, target.family);
    }
    return { url: parsed, targets };
  }
}

function executePinnedHttpAttempt(input: PinnedUsageAttemptInput): Promise<PinnedUsageAttemptOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    let responseReceived = false;
    let timer: NodeJS.Timeout | undefined;
    const clearTimer = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const finish = (outcome: PinnedUsageAttemptOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimer();
      resolve(outcome);
    };
    const fail = (error: unknown): void => {
      finish({ ok: false, preResponse: !responseReceived, error });
    };
    const bareHost = stripHostBrackets(input.url.hostname);
    const transport = input.url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = transport(
      {
        hostname: input.url.hostname,
        port: input.url.port,
        path: input.path,
        method: 'POST',
        headers: input.headers,
        agent: false,
        family: input.target.family,
        signal: input.signal,
        ...(input.url.protocol === 'https:' && isIP(bareHost) === 0 ? { servername: bareHost } : {}),
        lookup: (_host, lookupOptions, callback) => {
          queueMicrotask(() => {
            if (lookupOptions !== undefined && typeof lookupOptions === 'object' && lookupOptions.all === true) {
              callback(null, [{ address: input.target.ip, family: input.target.family }]);
            } else {
              callback(null, input.target.ip, input.target.family);
            }
          });
        },
      },
      (res) => {
        responseReceived = true;
        clearTimer();
        const remainingMs = input.overallDeadlineMs - Date.now();
        if (remainingMs <= 0) {
          const timeoutErr = new Error(input.timeoutError);
          fail(timeoutErr);
          req.destroy(timeoutErr);
          return;
        }
        timer = setTimeout(() => req.destroy(new Error(input.timeoutError)), remainingMs);
        timer.unref();
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (value: Buffer) => {
          if (settled) return;
          bytes += value.length;
          if (bytes > input.maxResponseBytes) {
            const limitErr = new Error(input.tooLargeError);
            fail(limitErr);
            req.destroy(limitErr);
            return;
          }
          chunks.push(value);
        });
        res.on('aborted', () => { fail(new Error(input.abortError)); });
        res.on('error', fail);
        res.on('end', () => {
          finish({
            ok: true,
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            retryAfterMs: retryAfter(typeof res.headers['retry-after'] === 'string' ? res.headers['retry-after'] : undefined),
          });
        });
      },
    );
    timer = setTimeout(() => req.destroy(new Error(input.timeoutError)), input.connectTimeoutMs);
    timer.unref();
    req.on('close', clearTimer);
    req.on('error', fail);
    req.end(input.body);
  });
}

/** Sends a pinned HTTP/HTTPS POST request, falling back across planned candidate targets only on pre-response transport errors. */
export async function sendPinnedUsagePost(options: PinnedUsagePostOptions): Promise<UsageExportHttpResponse> {
  const attemptFn = options.attemptFn ?? executePinnedHttpAttempt;
  const deadline = Date.now() + options.timeoutMs;
  const reservedFinalMs = Math.min(5_000, Math.floor(options.timeoutMs / 3));
  let lastError: Error | undefined;
  for (let i = 0; i < options.targets.length; i++) {
    if (options.signal.aborted) {
      if (options.revokedError !== undefined) throw new Error(options.revokedError);
      throw options.signal.reason instanceof Error ? options.signal.reason : new Error(options.abortError);
    }
    if (options.permit !== undefined && !options.permit()) {
      throw new Error(options.revokedError ?? options.abortError);
    }
    const target = options.targets[i]!;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw lastError ?? new Error(options.timeoutError);
    }
    const remainingNonFinal = options.targets.length - 1 - i;
    const connectTimeoutMs = remainingNonFinal > 0
      ? Math.max(
          1_000,
          Math.min(
            8_000,
            Math.floor(Math.max(remainingMs - reservedFinalMs, 1_000) / remainingNonFinal),
            remainingMs,
          ),
        )
      : remainingMs;
    const outcome = await attemptFn({
      url: options.url,
      target,
      path: options.path,
      headers: options.headers,
      body: options.body,
      signal: options.signal,
      maxResponseBytes: options.maxResponseBytes,
      tooLargeError: options.tooLargeError,
      abortError: options.abortError,
      timeoutError: options.timeoutError,
      connectTimeoutMs,
      overallDeadlineMs: deadline,
    });
    if (outcome.ok) {
      return {
        status: outcome.status,
        body: outcome.body,
        retryAfterMs: outcome.retryAfterMs,
      };
    }
    if (!outcome.preResponse || options.signal.aborted) {
      throw outcome.error instanceof Error ? outcome.error : new Error(options.abortError);
    }
    if (options.permit !== undefined && !options.permit()) {
      throw new Error(options.revokedError ?? options.abortError);
    }
    lastError = outcome.error instanceof Error ? outcome.error : new Error(options.timeoutError);
  }
  throw lastError ?? new Error(options.timeoutError);
}

export async function postUsageExport(
  destination: UsageExportDestination,
  request: UsageExportHttpRequest,
  secrets: Pick<UsageExportSecretStore, 'read'>,
  batchId: string,
  signal: AbortSignal,
  permit: () => boolean,
  hooks?: UsageExportTransportHooks,
): Promise<UsageExportHttpResponse> {
  const target = destination.target; if (target.kind === 'script') throw new Error('script-has-no-http-target');
  validateExportTarget(target);
  if (request.contentType !== 'application/json' || request.body.byteLength > 1_048_576) throw new Error('export-body-too-large');
  const plan = await planUsageExportTargets({ url: target.endpoint, private_grant: target.private_grant, signal }, hooks);
  const secret = await secrets.read(destination.id, destination.credential_storage);
  const headers: Record<string, string | number> = { 'content-type': 'application/json', 'content-length': request.body.byteLength };
  if (request.contentEncoding !== undefined) headers['content-encoding'] = request.contentEncoding;
  const authentication = target.kind === 'vibe' ? 'bearer' : target.authentication;
  if (authentication !== 'none' && secret === undefined) throw new Error('credential-unavailable');
  if (authentication === 'bearer') {
    if (plan.url.protocol !== 'https:' || !/^[A-Za-z0-9._~+/-]{1,1024}$/.test(secret ?? '')) throw new Error('invalid-credential');
    headers['authorization'] = `Bearer ${secret}`;
  }
  if (authentication === 'hmac') {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const bodyHash = createHash('sha256').update(request.body).digest('hex');
    headers['x-kiki-usage-timestamp'] = timestamp; headers['x-kiki-usage-batch'] = batchId;
    headers['x-kiki-usage-signature'] = createHmac('sha256', secret ?? '').update(`${timestamp}\n${batchId}\n${bodyHash}`).digest('hex');
  }
  if (signal.aborted || !permit()) throw new Error('export-dispatch-revoked');
  return sendPinnedUsagePost({
    url: plan.url,
    targets: plan.targets,
    path: plan.url.pathname,
    headers,
    body: request.body,
    signal,
    permit,
    revokedError: 'export-dispatch-revoked',
    timeoutMs: 60_000,
    timeoutError: 'export-timeout',
    maxResponseBytes: 65_536,
    tooLargeError: 'export-response-too-large',
    abortError: 'export-response-aborted',
    attemptFn: hooks?.attemptFn,
  });
}
