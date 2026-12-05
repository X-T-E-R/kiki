import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { stripHostBrackets } from '@kiki/agent-core-v2/app/plugin/networkSafety';

const DOH_TIMEOUT_MS = 4_000;
const DOH_MAX_RESPONSE_BYTES = 64 * 1024;

const DOH_ENDPOINTS: readonly { readonly host: string; readonly path: string; readonly budgetMs: number }[] = [
  { host: '223.5.5.5', path: '/resolve', budgetMs: 1_500 },
  { host: '1.12.12.12', path: '/resolve', budgetMs: 1_200 },
  { host: '1.1.1.1', path: '/dns-query', budgetMs: 1_300 },
];

/** Resolved IP address and family returned by DNS-over-HTTPS verification. */
export interface ResolvedIpTarget {
  readonly address: string;
  readonly family: 4 | 6;
}

interface DohJsonResponse {
  readonly Status?: unknown;
  readonly Answer?: unknown;
}

function overallSignal(outer: AbortSignal | undefined, deadlineMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(deadlineMs);
  return outer === undefined ? timeout : AbortSignal.any([outer, timeout]);
}

function queryDohRecord(
  endpoint: { readonly host: string; readonly path: string },
  hostname: string,
  recordType: 'A' | 'AAAA',
  signal: AbortSignal,
): Promise<{ readonly status: number; readonly addresses: ResolvedIpTarget[] }> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal.aborted) {
      rejectPromise(signal.reason instanceof Error ? signal.reason : new Error('DoH lookup aborted'));
      return;
    }
    const queryPath = `${endpoint.path}?name=${encodeURIComponent(hostname)}&type=${recordType}`;
    const req = httpsRequest(
      {
        host: endpoint.host,
        port: 443,
        path: queryPath,
        method: 'GET',
        headers: { accept: 'application/dns-json' },
        signal,
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode < 200 || statusCode >= 300) {
          res.resume();
          rejectPromise(new Error(`DoH HTTP ${statusCode}`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > DOH_MAX_RESPONSE_BYTES) {
            res.destroy();
            rejectPromise(new Error('DoH response exceeds size limit'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (error) => { rejectPromise(error); });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as DohJsonResponse;
            const dnsStatus = typeof parsed.Status === 'number' ? parsed.Status : -1;
            const expectedType = recordType === 'A' ? 1 : 28;
            const expectedFamily: 4 | 6 = recordType === 'A' ? 4 : 6;
            const addresses: ResolvedIpTarget[] = [];
            if (Array.isArray(parsed.Answer)) {
              for (const rawEntry of parsed.Answer) {
                if (rawEntry === null || typeof rawEntry !== 'object') continue;
                const entry = rawEntry as { readonly type?: unknown; readonly data?: unknown };
                if (entry.type !== expectedType || typeof entry.data !== 'string') continue;
                const clean = stripHostBrackets(entry.data.trim());
                if (isIP(clean) === expectedFamily) {
                  addresses.push({ address: clean, family: expectedFamily });
                }
              }
            }
            resolvePromise({ status: dnsStatus, addresses });
          } catch (error) {
            rejectPromise(error instanceof Error ? error : new Error('Invalid DoH JSON'));
          }
        });
      },
    );
    req.on('error', (error) => { rejectPromise(error); });
    req.end();
  });
}

/** Resolves A and AAAA records for a hostname over public DoH endpoints within a bounded timeout and size cap. */
export async function resolvePublicHostViaDoH(
  hostname: string,
  outerSignal?: AbortSignal,
): Promise<readonly ResolvedIpTarget[]> {
  const overall = overallSignal(outerSignal, DOH_TIMEOUT_MS);
  const deadline = Date.now() + DOH_TIMEOUT_MS;
  for (const endpoint of DOH_ENDPOINTS) {
    if (overall.aborted) break;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 50) break;
    const stepSignal = AbortSignal.any([overall, AbortSignal.timeout(Math.min(endpoint.budgetMs, remainingMs))]);
    const [aResult, aaaaResult] = await Promise.allSettled([
      queryDohRecord(endpoint, hostname, 'A', stepSignal),
      queryDohRecord(endpoint, hostname, 'AAAA', stepSignal),
    ]);
    if (aResult.status !== 'fulfilled' || aaaaResult.status !== 'fulfilled') continue;
    const aStatus = aResult.value.status;
    const aaaaStatus = aaaaResult.value.status;
    if ((aStatus !== 0 && aStatus !== 3) || (aaaaStatus !== 0 && aaaaStatus !== 3)) continue;
    const dedup = new Map<string, ResolvedIpTarget>();
    for (const item of [...aResult.value.addresses, ...aaaaResult.value.addresses]) {
      if (!dedup.has(item.address)) dedup.set(item.address, item);
    }
    return [...dedup.values()];
  }
  return [];
}
