import { isKimiError } from '@kiki/node-sdk/client-helpers';
import { summarizeUpstreamCause } from '@kiki/transcript';

import {
  STREAMING_ARGS_FIELD_RE,
  STREAMING_ARGS_PREVIEW_MAX_CHARS,
} from '#/tui/constant/streaming';

export function appendStreamingArgsPreview(
  current: string | undefined,
  next: string | null | undefined,
): string {
  const existing = (current ?? '').slice(0, STREAMING_ARGS_PREVIEW_MAX_CHARS);
  if (next === null || next === undefined || next.length === 0) return existing;
  const remaining = STREAMING_ARGS_PREVIEW_MAX_CHARS - existing.length;
  if (remaining <= 0) return existing;
  return `${existing}${next.slice(0, remaining)}`;
}

function unescapeJsonString(s: string): string {
  return s.replaceAll(/\\(["\\/bfnrt])/g, (_, ch: string) => {
    switch (ch) {
      case 'n':
        return '\n';
      case 't':
        return '\t';
      case 'r':
        return '\r';
      case 'b':
        return '\b';
      case 'f':
        return '\f';
      case '"':
        return '"';
      case '\\':
        return '\\';
      case '/':
        return '/';
      default:
        return ch;
    }
  });
}

export function parseStreamingArgs(argumentsText: string): Record<string, unknown> {
  const previewText = argumentsText.slice(0, STREAMING_ARGS_PREVIEW_MAX_CHARS);
  if (previewText.trim().length === 0) return {};
  if (
    argumentsText.length <= STREAMING_ARGS_PREVIEW_MAX_CHARS &&
    previewText.trimEnd().endsWith('}')
  ) {
    try {
      const parsed = JSON.parse(previewText) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through to partial scan
    }
  }
  const result: Record<string, unknown> = {};
  for (const match of previewText.matchAll(STREAMING_ARGS_FIELD_RE)) {
    const key = match[1];
    const rawValue = match[2];
    if (key === undefined || rawValue === undefined) continue;
    if (!(key in result)) {
      result[key] = unescapeJsonString(rawValue);
    }
  }
  return result;
}

export function argsRecord(args: unknown): Record<string, unknown> {
  return typeof args === 'object' && args !== null && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {};
}

export function serializeToolResultOutput(output: unknown): string {
  if (typeof output === 'string') return output;
  return JSON.stringify(output, null, 2);
}

export function isTodoItemShape(
  value: unknown,
): value is { title: string; status: 'pending' | 'in_progress' | 'done' } {
  if (typeof value !== 'object' || value === null) return false;
  const rec = value as { title?: unknown; status?: unknown };
  if (typeof rec.title !== 'string' || rec.title.length === 0) return false;
  return rec.status === 'pending' || rec.status === 'in_progress' || rec.status === 'done';
}

export function formatErrorMessage(error: unknown): string {
  if (isKimiError(error)) {
    return formatErrorPayload({
      code: error.code,
      message: error.message,
      details: error.details,
      cause: error.cause,
    });
  }
  if (error instanceof Error) {
    return formatGenericErrorRecord(error);
  }
  if (typeof error === 'object' && error !== null) {
    const formatted = formatGenericErrorRecord(error);
    if (formatted !== undefined) return formatted;
  }
  return String(error);
}

interface ErrorPayloadLike {
  readonly code: string | number;
  readonly message: string;
  readonly details?: Record<string, unknown>;
  readonly cause?: unknown;
}

export function formatErrorPayload(error: ErrorPayloadLike): string {
  const filteredMessage = formatProviderFilteredMessage(error.details);
  if (filteredMessage !== undefined) return `[${String(error.code)}] ${filteredMessage}`;
  const causeSummary = formatCauseChain(error.cause);
  const rawBaseMessage =
    error.message === 'The provider request ended without an observed outcome.' &&
    causeSummary !== undefined
      ? `${causeSummary} (${error.message})`
      : error.message;
  const promotedCause = summarizeUpstreamCause(rawBaseMessage, error.details);
  const normalizedOuter = rawBaseMessage.replaceAll(/\s+/g, ' ').trim();
  let baseMessage =
    promotedCause === undefined
      ? rawBaseMessage
      : normalizedOuter.length > 0 && normalizedOuter !== promotedCause
        ? `${promotedCause} (${normalizedOuter})`
        : promotedCause;
  if (
    causeSummary !== undefined &&
    error.message !== 'The provider request ended without an observed outcome.' &&
    !baseMessage.includes(causeSummary)
  ) {
    baseMessage = baseMessage.length > 0 ? `${baseMessage} — ${causeSummary}` : causeSummary;
  }
  const diagnosticSuffix = formatDiagnosticSuffix(error.details, baseMessage);
  return `[${String(error.code)}] ${baseMessage}${diagnosticSuffix}`;
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readNumericStatus(record: Record<string, unknown>): number | undefined {
  const value = record['statusCode'] ?? record['status'] ?? record['upstreamStatus'];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readErrorCodeValue(record: Record<string, unknown>): string | undefined {
  const value = record['code'];
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function formatGenericErrorRecord(error: Error): string;
function formatGenericErrorRecord(error: object): string | undefined;
function formatGenericErrorRecord(error: object): string | undefined {
  const record = error as Record<string, unknown>;
  const rawMessage = typeof record['message'] === 'string' ? record['message'].trim() : '';
  const fallbackName = error instanceof Error ? (error.name || 'Error') : '';
  if (rawMessage.length === 0 && fallbackName.length === 0) return undefined;

  const details = asPlainRecord(record['details']);
  const baseInput = rawMessage.length > 0 ? rawMessage : fallbackName;
  const promotedCause = summarizeUpstreamCause(baseInput, details);
  const normalizedOuter = baseInput.replaceAll(/\s+/g, ' ').trim();
  let text =
    promotedCause === undefined
      ? baseInput
      : normalizedOuter.length > 0 && normalizedOuter !== promotedCause
        ? `${promotedCause} (${normalizedOuter})`
        : promotedCause;

  const causeSummary = formatCauseChain(record['cause']);
  if (causeSummary !== undefined && !text.includes(causeSummary)) {
    text = `${text} — ${causeSummary}`;
  }

  const items: string[] = [];
  const status = readNumericStatus(record);
  if (status !== undefined && !text.includes(String(status))) {
    items.push(`status=${String(status)}`);
  }
  const code = readErrorCodeValue(record);
  if (code !== undefined && !text.includes(code)) {
    items.push(`code=${code}`);
  }
  const reason = stringDetail(record, 'reason')?.trim();
  if (
    reason !== undefined &&
    reason.length > 0 &&
    (code !== undefined || reason.includes('.')) &&
    !text.includes(reason)
  ) {
    items.push(`reason=${reason}`);
  }
  const requestId = stringDetail(record, 'requestId')?.trim();
  if (requestId !== undefined && requestId.length > 0 && !text.includes(requestId)) {
    items.push(`requestId=${requestId}`);
  }
  const detailItems = collectDiagnosticItems(details, `${text} ${items.join(' ')}`);
  items.push(...detailItems);
  return items.length === 0 ? text : `${text} (${items.join(', ')})`;
}

function formatCauseChain(cause: unknown): string | undefined {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = cause;
  while (current !== undefined && current !== null && parts.length < 4 && !seen.has(current)) {
    seen.add(current);
    if (typeof current === 'string') {
      const trimmed = current.trim();
      if (trimmed.length > 0 && !parts.some((part) => part.includes(trimmed))) {
        parts.push(trimmed);
      }
      break;
    }
    if (typeof current !== 'object') break;
    const record = current as Record<string, unknown>;
    const message = typeof record['message'] === 'string' ? record['message'].trim() : '';
    const code = readErrorCodeValue(record);
    const status = readNumericStatus(record);
    const meta: string[] = [];
    if (status !== undefined && !message.includes(String(status))) {
      meta.push(`status=${String(status)}`);
    }
    if (code !== undefined && !message.includes(code)) {
      meta.push(`code=${code}`);
    }
    const label =
      message.length > 0
        ? meta.length > 0
          ? `${message} (${meta.join(', ')})`
          : message
        : meta.length > 0
          ? meta.join(', ')
          : '';
    if (label.length > 0 && !parts.some((part) => part.includes(label))) {
      parts.push(label);
    }
    current = record['cause'];
  }
  return parts.length === 0 ? undefined : parts.join(' → ');
}

function collectDiagnosticItems(
  details: Record<string, unknown> | undefined,
  message: string,
): string[] {
  if (details === undefined) return [];
  const items: string[] = [];
  const status = readNumericStatus(details);
  if (status !== undefined && !message.includes(String(status))) {
    items.push(`status=${String(status)}`);
  }
  const upstreamCode = stringDetail(details, 'upstreamErrorCode');
  if (upstreamCode !== undefined && !message.includes(upstreamCode)) {
    items.push(`code=${upstreamCode}`);
  }
  const networkCode = stringDetail(details, 'networkErrorCode');
  if (
    networkCode !== undefined &&
    networkCode !== upstreamCode &&
    !message.includes(networkCode)
  ) {
    items.push(`code=${networkCode}`);
  }
  const upstreamType = stringDetail(details, 'upstreamErrorType');
  if (
    upstreamType !== undefined &&
    upstreamType !== upstreamCode &&
    !message.includes(upstreamType)
  ) {
    items.push(`type=${upstreamType}`);
  }
  const requestId = stringDetail(details, 'requestId');
  if (requestId !== undefined && !message.includes(requestId)) {
    items.push(`requestId=${requestId}`);
  }
  const traceId = stringDetail(details, 'traceId');
  if (traceId !== undefined && !message.includes(traceId)) {
    items.push(`traceId=${traceId}`);
  }
  return items;
}

function formatDiagnosticSuffix(
  details: Record<string, unknown> | undefined,
  message: string,
): string {
  const items = collectDiagnosticItems(details, message);
  return items.length === 0 ? '' : ` (${items.join(', ')})`;
}

function formatProviderFilteredMessage(
  details: Record<string, unknown> | undefined,
): string | undefined {
  const finishReason = stringDetail(details, 'finishReason');
  const rawFinishReason = stringDetail(details, 'rawFinishReason');
  if (finishReason !== 'filtered' && rawFinishReason !== 'content_filter') return undefined;

  const normalizedFinishReason = finishReason ?? 'filtered';
  const raw = rawFinishReason === undefined ? '' : `, rawFinishReason=${rawFinishReason}`;
  return `Provider filtered the response before visible output (finishReason=${normalizedFinishReason}${raw}).`;
}

function stringDetail(
  details: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = details?.[key];
  return typeof value === 'string' ? value : undefined;
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
