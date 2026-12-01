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

const QUOTED_PATH_PATTERNS: readonly RegExp[] = [
  /(['"`])file:\/\/[^'"`\r\n]+\1/gi,
  /(['"`])[A-Za-z]:[\\/][^'"`\r\n]+\1/g,
  /(['"`])\\\\[^'"`\r\n\\]+\\[^'"`\r\n]+\1/g,
  /(['"`])\/(?:Users|home|root|var|tmp|opt|etc|Volumes|private|mnt|srv)\/[^'"`\r\n]+\1/g,
  /(['"`])\/[A-Za-z0-9._-]+(?:\/[^'"`\r\n]+)+\1/g,
];

const UNQUOTED_STOP_WORDS = '(?:and|or|with|from|via|using|to|in|at|on|for|by|of|as|is|was|are|were|failed|error|not|found)';
const WIN_SEG = `[^\\s"'` + '`' + `<>|\\\\/:]+(?: (?!${UNQUOTED_STOP_WORDS}\\b)[^\\s"'` + '`' + `<>|\\\\/:]+){0,3}`;
const WIN_TAIL = `[^\\s"'` + '`' + `<>|\\\\/:]+(?:(?: (?!${UNQUOTED_STOP_WORDS}\\b)[^\\s"'` + '`' + `<>|\\\\/:.]+){0,2}\\.[A-Za-z0-9]{1,8})?`;
const POSIX_SEG = `[^\\s"'` + '`' + `<>|/:]+(?: (?!${UNQUOTED_STOP_WORDS}\\b)[^\\s"'` + '`' + `<>|/:]+){0,3}`;
const POSIX_TAIL = `[^\\s"'` + '`' + `<>|/:,;)\\]}]+(?:(?: (?!${UNQUOTED_STOP_WORDS}\\b)[^\\s"'` + '`' + `<>|/:.,;)\\]}]+){0,2}\\.[A-Za-z0-9]{1,8})?`;

const PATH_PATTERNS: readonly RegExp[] = [
  /file:\/\/[^\s"'`<>|]+/gi,
  new RegExp(`[A-Za-z]:[\\\\/](?:${WIN_SEG}[\\\\/])*${WIN_TAIL}`, 'g'),
  new RegExp(`\\\\\\\\(?:${WIN_SEG}[\\\\/])+${WIN_TAIL}`, 'g'),
  new RegExp(`\\/(?:Users|home|root|var|tmp|opt|etc|Volumes|private|mnt|srv)\\/(?:${POSIX_SEG}\\/)*${POSIX_TAIL}`, 'g'),
];

const GENERAL_POSIX_PATH_PATTERN = new RegExp(
  `(^|[\\s"'` + '`' + `(=:,[\\]{}<>])\\/[A-Za-z0-9._-]+(?:\\/${POSIX_SEG})*\\/${POSIX_TAIL}`,
  'g',
);

const RECEIPT_HEADER_LINE_PATTERN =
  /^(?:task_id|agent_id|actual_profile|actual_model|profile_source|source_ref|source_message_id|dispatch_policy|selection_kind|selection_origin|recommendation_\w+|model_selection|thinking_effort|thinking_effort_source|route_status|binding_advisory\w*|parent_notify|status|exit_code|output_size_bytes|preview_bytes|truncated|full_output_available|output_path|automatic_notification|resume_hint)\s*:/i;

const EXPLICIT_ERROR_LINE_PATTERN =
  /^(?:subagent error|error|error_message|reason|cause|detail|message)\s*:\s*\S/i;

function readNonEmptyStringField(obj: object, key: string): string | undefined {
  if (!(key in obj)) return undefined;
  const value = (obj as Record<string, unknown>)[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function formatCodeSyscall(obj: object): string | undefined {
  const code = readNonEmptyStringField(obj, 'code');
  if (code === undefined) return undefined;
  const syscall = readNonEmptyStringField(obj, 'syscall');
  return syscall === undefined ? code : `${code} (${syscall})`;
}

function extractErrorSummarySourceWithVisited(err: unknown, visited: Set<unknown>): string | undefined {
  if (typeof err === 'string') {
    const trimmed = err.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (err === null || typeof err !== 'object') return undefined;
  if (visited.has(err)) return undefined;
  visited.add(err);

  if (err instanceof Error) {
    if (err.message.trim().length > 0) return err.message;
    if (err instanceof AggregateError) {
      for (const nested of err.errors) {
        const nestedMsg = extractErrorSummarySourceWithVisited(nested, visited);
        if (nestedMsg !== undefined) return nestedMsg;
      }
    }
    if (err.cause !== undefined) {
      const causeMsg = extractErrorSummarySourceWithVisited(err.cause, visited);
      if (causeMsg !== undefined) return causeMsg;
    }
    return formatCodeSyscall(err);
  }

  for (const key of ['message', 'error_message', 'detail', 'reason']) {
    const value = readNonEmptyStringField(err, key);
    if (value !== undefined) return value;
  }
  const rec = err as Record<string, unknown>;
  if ('error' in rec && rec['error'] !== undefined) {
    const nestedMsg = extractErrorSummarySourceWithVisited(rec['error'], visited);
    if (nestedMsg !== undefined) return nestedMsg;
  }
  if ('cause' in rec && rec['cause'] !== undefined) {
    const causeMsg = extractErrorSummarySourceWithVisited(rec['cause'], visited);
    if (causeMsg !== undefined) return causeMsg;
  }
  return formatCodeSyscall(err);
}

/** Extracts the most informative raw error message from Errors, AggregateErrors, causes, or plain records. */
export function extractErrorSummarySource(err: unknown): string | undefined {
  return extractErrorSummarySourceWithVisited(err, new Set());
}

/** Scrubs filesystem paths, URLs, and credential-like tokens from free-form error strings. */
export function sanitizeErrorTelemetryMessage(raw: string): string {
  let scrubbed = raw;
  for (const pattern of SECRET_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, '<redacted>');
  }
  scrubbed = scrubbed.replace(URL_PATTERN, '<url>');
  for (const pattern of QUOTED_PATH_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, '$1<path>$1');
  }
  for (const pattern of PATH_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, '<path>');
  }
  scrubbed = scrubbed.replace(GENERAL_POSIX_PATH_PATTERN, '$1<path>');
  const compact = scrubbed.replaceAll(/\s+/g, ' ').trim();
  return compact.length > MAX_MESSAGE_LENGTH ? `${compact.slice(0, MAX_MESSAGE_LENGTH - 3)}...` : compact;
}

function selectSummaryLine(lines: readonly string[]): string {
  const firstLine = lines[0]!;
  if (!RECEIPT_HEADER_LINE_PATTERN.test(firstLine)) return firstLine;
  const explicitErrorLine = lines.find((line) => EXPLICIT_ERROR_LINE_PATTERN.test(line));
  if (explicitErrorLine !== undefined) return explicitErrorLine;
  const nonHeaderLine = lines.find((line) => !RECEIPT_HEADER_LINE_PATTERN.test(line));
  return nonHeaderLine ?? firstLine;
}

/** Extracts and scrubs a single-line error summary suitable for error telemetry. */
export function extractRedactedErrorSummary(raw: string, maxLength = MAX_MESSAGE_LENGTH): string | undefined {
  const lines = raw.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
  if (lines.length === 0) return undefined;
  const chosen = selectSummaryLine(lines);
  const cleaned = sanitizeErrorTelemetryMessage(chosen);
  if (cleaned.length === 0) return undefined;
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 3)}...` : cleaned;
}
