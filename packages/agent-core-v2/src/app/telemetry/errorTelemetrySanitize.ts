const MAX_MESSAGE_LENGTH = 500;

const URL_PATTERN = /\bhttps?:\/\/[^\s"'`<>|]+/gi;

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g,
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|authorization)\s*[:=]\s*["']?[^\s"',;}{]+["']?/gi,
];

const PATH_PATTERNS: readonly RegExp[] = [
  /file:\/\/[^\s"'`<>|]+/gi,
  /[A-Za-z]:[\\/][^\s"'`<>|]+/g,
  /\\\\[^\s"'`<>|]+/g,
  /\/(?:Users|home|root|var|tmp|opt|etc|Volumes|private|mnt|srv)\/[^\s"'`<>|]+/g,
];

const GENERAL_POSIX_PATH_PATTERN = /(^|[\s"'`(=:,[\]{}<>])\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>|:,;)\]}]+)+/g;

/** Scrubs filesystem paths, URLs, and credential-like tokens from free-form error strings. */
export function sanitizeErrorTelemetryMessage(raw: string): string {
  let scrubbed = raw;
  for (const pattern of SECRET_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, '<redacted>');
  }
  scrubbed = scrubbed.replace(URL_PATTERN, '<url>');
  for (const pattern of PATH_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, '<path>');
  }
  scrubbed = scrubbed.replace(GENERAL_POSIX_PATH_PATTERN, '$1<path>');
  const compact = scrubbed.replaceAll(/\s+/g, ' ').trim();
  return compact.length > MAX_MESSAGE_LENGTH ? `${compact.slice(0, MAX_MESSAGE_LENGTH - 3)}...` : compact;
}

/** Extracts and scrubs a single-line error summary suitable for error telemetry. */
export function extractRedactedErrorSummary(raw: string, maxLength = MAX_MESSAGE_LENGTH): string | undefined {
  const firstLine = raw.split(/\r?\n/u).map((line) => line.trim()).find((line) => line.length > 0);
  if (firstLine === undefined) return undefined;
  const cleaned = sanitizeErrorTelemetryMessage(firstLine);
  if (cleaned.length === 0) return undefined;
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 3)}...` : cleaned;
}
