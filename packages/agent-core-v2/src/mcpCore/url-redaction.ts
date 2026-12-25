export interface SeenUrlEntry {
  readonly raw: string;
  readonly parsed?: URL;
}

const HTTP_URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>]+/giu;
const INTERNAL_URI_IN_TEXT_RE = /\b(?:sediment|kimi-file|file):\/\/[^\s"'<>]+/giu;
const INTERNAL_URI_SCHEME_RE = /^(?:sediment|kimi-file|file):\/\//iu;
const AUTH_SCHEME_SECRET_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=:-]+/giu;
const CREDENTIAL_KV_RE =
  /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|token|secret|password|passwd|sig|signature|cookie|authorization|x-api-key)["']?\s*([=:])\s*["']?([^\s,;'"&)}\]]+)/giu;

export function isHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function redactUrl(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

export function redactRawUrlString(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return redactUrl(parsed);
    }
    return '[redacted-uri]';
  } catch {
    const queryAt = raw.indexOf('?');
    const hashAt = raw.indexOf('#');
    const cut =
      queryAt >= 0 && hashAt >= 0 ? Math.min(queryAt, hashAt) : Math.max(queryAt, hashAt);
    const trimmed = cut >= 0 ? raw.slice(0, cut) : raw;
    return INTERNAL_URI_SCHEME_RE.test(trimmed) ? '[redacted-uri]' : trimmed;
  }
}

export function formatSafeSourceSummary(uri: string): string | undefined {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return redactUrl(parsed);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function redactUrisInText(text: string): string {
  return text
    .replaceAll(HTTP_URL_IN_TEXT_RE, (matched) => redactRawUrlString(matched))
    .replaceAll(INTERNAL_URI_IN_TEXT_RE, '[redacted-uri]');
}

export function redactSecretsInText(text: string): string {
  return redactUrisInText(text)
    .replaceAll(AUTH_SCHEME_SECRET_RE, '$1 [redacted]')
    .replaceAll(CREDENTIAL_KV_RE, '$1$2[redacted]');
}

export function sanitizeDiagnosticError(
  error: unknown,
  seenUrls: readonly SeenUrlEntry[],
  fallback: string,
): string {
  const parts: string[] = [];
  if (error instanceof Error) {
    if (error.message.length > 0) parts.push(error.message);
    const cause = (error as Error & { cause?: unknown }).cause;
    if (
      cause instanceof Error &&
      cause.message.length > 0 &&
      !error.message.includes(cause.message)
    ) {
      parts.push(cause.message);
    }
  } else {
    parts.push(String(error));
  }
  let text = parts.join(': ');
  if (text.length === 0) text = fallback;
  for (const entry of seenUrls) {
    const safe =
      entry.parsed !== undefined ? redactUrl(entry.parsed) : redactRawUrlString(entry.raw);
    if (entry.raw.length > 0) {
      text = text.replaceAll(entry.raw, safe);
    }
    if (entry.parsed !== undefined && entry.parsed.search.length > 1) {
      text = text.replaceAll(entry.parsed.search, '');
    }
  }
  return redactSecretsInText(text);
}
