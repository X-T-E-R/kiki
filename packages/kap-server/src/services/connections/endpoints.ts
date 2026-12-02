import {
  MAX_CONNECTION_ENDPOINTS,
  upgradeEndpointForTlsPin,
} from '@kiki/protocol';

export interface MergeDirectEndpointsOptions {
  readonly fresh?: readonly string[];
  readonly existing?: readonly string[];
  readonly primary?: string;
  readonly pinnedFingerprint?: string;
  readonly replaceSameHost?: boolean;
  readonly limit?: number;
}

export interface MergeRelayEndpointsOptions {
  readonly fresh?: readonly string[];
  readonly existing?: readonly string[];
  readonly limit?: number;
}

export interface SanitizedRawConnectionEntry {
  readonly entry: unknown;
  readonly sanitized: boolean;
  readonly fields: readonly string[];
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function endpointHostname(raw: string): string | undefined {
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function canonicalHttpOrigin(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      || parsed.username !== ''
      || parsed.password !== ''
      || parsed.search !== ''
      || parsed.hash !== ''
      || (parsed.pathname !== '/' && parsed.pathname !== '')
    ) {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function relayRouteKey(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    const protocol = parsed.protocol.toLowerCase();
    const defaultPort = (protocol === 'wss:' && parsed.port === '443') || (protocol === 'ws:' && parsed.port === '80');
    const host = defaultPort ? parsed.hostname.toLowerCase() : parsed.host.toLowerCase();
    const pathname = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    const target = parsed.searchParams.get('target')?.trim().toLowerCase() ?? '';
    const home = parsed.searchParams.get('home')?.trim() ?? '';
    return `${protocol}//${host}${pathname}|target=${target}|home=${home}`;
  } catch {
    return undefined;
  }
}

function boundEndpointList(
  candidates: readonly string[],
  primary?: string,
  limit = MAX_CONNECTION_ENDPOINTS,
): string[] {
  const max = Math.max(0, limit);
  const deduped: string[] = [];
  for (const item of candidates) {
    if (item !== '' && !deduped.includes(item)) deduped.push(item);
  }
  if (primary === undefined || primary === '' || max === 0) {
    return deduped.slice(0, max);
  }
  const primaryIndex = deduped.indexOf(primary);
  if (primaryIndex >= 0 && primaryIndex < max) {
    return deduped.slice(0, max);
  }
  const withoutPrimary = deduped.filter((item) => item !== primary);
  return [...withoutPrimary.slice(0, max - 1), primary];
}

/** Returns whether `endpoint` is a synthetic relay-only origin rather than a direct peer address. */
export function isSyntheticRelayEndpoint(
  endpoint: string,
  relayEndpoints?: readonly string[],
  existingEndpoints?: readonly string[],
): boolean {
  if (existingEndpoints !== undefined && existingEndpoints.length === 0) return true;
  if (relayEndpoints === undefined || relayEndpoints.length === 0) return false;
  if (existingEndpoints !== undefined && existingEndpoints.includes(endpoint)) return false;
  for (const relay of relayEndpoints) {
    try {
      const parsed = new URL(relay);
      if (`https://${parsed.host}` === endpoint) return true;
    } catch {}
  }
  return false;
}

/** Merges, deduplicates, optionally replaces stale ports on live hosts, and bounds direct peer endpoints to `MAX_CONNECTION_ENDPOINTS`. */
export function mergeDirectEndpoints(options: MergeDirectEndpointsOptions): string[] {
  const limit = options.limit ?? MAX_CONNECTION_ENDPOINTS;
  const primary = options.primary;
  const normalize = (value: string): string => {
    if (primary !== undefined && value === primary) return value;
    return options.pinnedFingerprint === undefined
      ? value
      : upgradeEndpointForTlsPin(value, options.pinnedFingerprint);
  };
  const merged: string[] = [];
  const freshHosts = new Set<string>();
  for (const raw of options.fresh ?? []) {
    if (raw === '') continue;
    const item = normalize(raw);
    if (!merged.includes(item)) merged.push(item);
    const host = endpointHostname(item);
    if (host !== undefined) freshHosts.add(host);
  }
  for (const raw of options.existing ?? []) {
    if (raw === '') continue;
    const item = normalize(raw);
    if (merged.includes(item)) continue;
    if (options.replaceSameHost === true && item !== primary) {
      const host = endpointHostname(item);
      if (host !== undefined && freshHosts.has(host)) continue;
    }
    merged.push(item);
  }
  return boundEndpointList(merged, primary, limit);
}

/** Merges and bounds relay endpoints so fresh advertised routes precede and replace stale tickets up to `MAX_CONNECTION_ENDPOINTS`. */
export function mergeRelayEndpoints(options: MergeRelayEndpointsOptions): string[] {
  const limit = options.limit ?? MAX_CONNECTION_ENDPOINTS;
  const merged: string[] = [];
  const seenKeys = new Set<string>();
  const append = (list: readonly string[] | undefined): void => {
    for (const raw of list ?? []) {
      if (raw === '') continue;
      const key = relayRouteKey(raw) ?? raw;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      merged.push(raw);
    }
  };
  append(options.fresh);
  append(options.existing);
  return merged.slice(0, Math.max(0, limit));
}

/** Pre-sanitizes oversized legacy endpoint arrays on a raw outbound-connection JSON entry before schema validation. */
export function sanitizeRawConnectionEntry(rawEntry: unknown): SanitizedRawConnectionEntry {
  if (typeof rawEntry !== 'object' || rawEntry === null || Array.isArray(rawEntry)) {
    return { entry: rawEntry, sanitized: false, fields: [] };
  }
  const source = rawEntry as Record<string, unknown>;
  let next: Record<string, unknown> | undefined;
  const fields: string[] = [];
  const ensureClone = (): Record<string, unknown> => {
    next ??= { ...source };
    return next;
  };

  const rawRelay = source['relayEndpoints'];
  let effectiveRelays: readonly string[] | undefined;
  if (isStringArray(rawRelay)) {
    const bounded = mergeRelayEndpoints({ existing: rawRelay });
    effectiveRelays = bounded;
    if (!sameStringArray(rawRelay, bounded)) {
      ensureClone()['relayEndpoints'] = bounded;
      fields.push('relayEndpoints');
    }
  }

  const rawEndpoints = source['endpoints'];
  if (isStringArray(rawEndpoints) && rawEndpoints.length > 0) {
    const rawEndpoint = typeof source['endpoint'] === 'string' ? source['endpoint'] : undefined;
    const normalizedPrimary = rawEndpoint === undefined ? undefined : canonicalHttpOrigin(rawEndpoint);
    const hasTransport = source['transport'] !== undefined && source['transport'] !== null;
    const pinnedFingerprint = typeof source['pinnedFingerprint'] === 'string' ? source['pinnedFingerprint'] : undefined;
    const primary = !hasTransport
      && normalizedPrimary !== undefined
      && !isSyntheticRelayEndpoint(normalizedPrimary, effectiveRelays, rawEndpoints)
      ? normalizedPrimary
      : undefined;
    const bounded = mergeDirectEndpoints({
      existing: rawEndpoints,
      primary,
      pinnedFingerprint,
    });
    if (!sameStringArray(rawEndpoints, bounded)) {
      ensureClone()['endpoints'] = bounded;
      fields.push('endpoints');
    }
  }

  const rawSummary = source['summary'];
  if (typeof rawSummary === 'object' && rawSummary !== null && !Array.isArray(rawSummary)) {
    const summaryObj = rawSummary as Record<string, unknown>;
    const rawValue = summaryObj['value'];
    if (typeof rawValue === 'object' && rawValue !== null && !Array.isArray(rawValue)) {
      const valueObj = rawValue as Record<string, unknown>;
      let nextValue: Record<string, unknown> | undefined;
      const rawSummaryDirect = valueObj['directEndpoints'];
      if (isStringArray(rawSummaryDirect)) {
        const bounded = mergeDirectEndpoints({ existing: rawSummaryDirect });
        if (!sameStringArray(rawSummaryDirect, bounded)) {
          nextValue ??= { ...valueObj };
          nextValue['directEndpoints'] = bounded;
          fields.push('summary.value.directEndpoints');
        }
      }
      const rawSummaryRelay = valueObj['relayEndpoints'];
      if (isStringArray(rawSummaryRelay)) {
        const bounded = mergeRelayEndpoints({ existing: rawSummaryRelay });
        if (!sameStringArray(rawSummaryRelay, bounded)) {
          nextValue ??= { ...valueObj };
          nextValue['relayEndpoints'] = bounded;
          fields.push('summary.value.relayEndpoints');
        }
      }
      if (nextValue !== undefined) {
        ensureClone()['summary'] = { ...summaryObj, value: nextValue };
      }
    }
  }

  return {
    entry: next ?? rawEntry,
    sanitized: fields.length > 0,
    fields,
  };
}
