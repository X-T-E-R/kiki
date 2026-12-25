import { getCoreVersion } from '#/_base/version';
import { sliceUtf16 } from '#/_base/text/utf16';
import { SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { z } from 'zod';

import type {
  MCPClient,
  MCPContentBlock,
  MCPEmbeddedResourceContents,
  MCPToolAnnotations,
  MCPToolDefinition,
  MCPToolResult,
} from './types';

export const CODEX_APPS_BINDING_RESET_CODE = 'codex_apps_binding_reset';

export const MCP_MAX_TEXT_BLOCK_BYTES = 2 * 1024 * 1024;
export const MCP_MAX_TEXT_RESULT_BYTES = 4 * 1024 * 1024;

export const KIMI_MCP_CLIENT_NAME = 'kimi-code';
export const KIMI_MCP_CLIENT_VERSION = getCoreVersion();

export interface UnexpectedCloseReason {
  readonly error?: Error;
  readonly stderr?: string;
}

export type UnexpectedCloseListener = (reason: UnexpectedCloseReason) => void;

export class McpToolsListChanged {
  private readonly listeners = new Set<() => void>();
  private pending = false;
  private closed = false;

  constructor(client: Client) {
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      if (this.closed) return;
      if (this.listeners.size === 0) this.pending = true;
      for (const listener of this.listeners) listener();
    });
  }

  subscribe(listener: () => void): () => void {
    if (this.closed) return () => {};
    this.listeners.add(listener);
    if (this.pending) {
      this.pending = false;
      listener();
    }
    return () => { this.listeners.delete(listener); };
  }

  close(): void {
    this.closed = true;
    this.pending = false;
    this.listeners.clear();
  }
}

export function isMcpConnectionClosedError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as Error & { readonly code?: unknown }).code === ErrorCode.ConnectionClosed
  );
}

export function getMcpHttpErrorStatus(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  if (error instanceof McpError) return undefined;
  const code = (error as { readonly code?: unknown }).code;
  if (typeof code === 'number' && Number.isInteger(code) && code >= 400 && code <= 599) {
    return code;
  }
  const status = (error as { readonly status?: unknown }).status;
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) {
    return status;
  }
  return undefined;
}

export function isMcpHttpResponseError(error: unknown): boolean {
  if (error instanceof StreamableHTTPError) return true;
  if (error instanceof SseError && error.code !== undefined && error.code >= 400) return true;
  return getMcpHttpErrorStatus(error) !== undefined;
}

export function isCodexAppsBindingResetError(error: unknown): boolean {
  if (getMcpHttpErrorStatus(error) !== 409) return false;
  if (!(error instanceof Error)) return false;
  if (error.message.includes(CODEX_APPS_BINDING_RESET_CODE)) return true;
  const cause = (error as { readonly cause?: unknown }).cause;
  if (cause instanceof Error && cause.message.includes(CODEX_APPS_BINDING_RESET_CODE)) {
    return true;
  }
  return false;
}

export function formatCodexAppsBindingResetMessage(contextLabel?: string): string {
  const prefix =
    contextLabel !== undefined && contextLabel.trim().length > 0 ? `${contextLabel}: ` : '';
  return (
    `${prefix}Upstream MCP account binding was reset (HTTP 409 ${CODEX_APPS_BINDING_RESET_CODE}). ` +
    'The previous account binding for this conversation or agent is no longer valid, so earlier remote task, file, or voice handles cannot be reused. ' +
    'Re-upload any required files or restart the generation task.'
  );
}

export function formatMcpHttpResponseErrorMessage(
  error: unknown,
  contextLabel?: string,
): string {
  if (isCodexAppsBindingResetError(error)) {
    return formatCodexAppsBindingResetMessage(contextLabel);
  }
  const prefix =
    contextLabel !== undefined && contextLabel.trim().length > 0 ? `${contextLabel}: ` : '';
  const status = getMcpHttpErrorStatus(error);
  if (status !== undefined) {
    return `${prefix}MCP HTTP request failed with HTTP ${String(status)}.`;
  }
  return `${prefix}MCP HTTP request failed with an invalid HTTP response.`;
}

export function isMcpTransportFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (isMcpConnectionClosedError(error)) return true;
  if (isMcpHttpResponseError(error)) return false;
  return !(error instanceof McpError);
}

export function isMcpToolReplaySafe(annotations?: MCPToolAnnotations): boolean {
  return annotations?.readOnlyHint === true || annotations?.idempotentHint === true;
}

export function isMcpNotSentTransportError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.message === 'Not connected') return true;
  const code = (error as Error & { readonly code?: unknown }).code;
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN') return true;
  const cause = (error as { readonly cause?: unknown }).cause;
  if (cause instanceof Error) {
    const causeCode = (cause as Error & { readonly code?: unknown }).code;
    if (causeCode === 'ECONNREFUSED' || causeCode === 'ENOTFOUND' || causeCode === 'EAI_AGAIN') return true;
  }
  return false;
}

export const MCP_LIVENESS_PROBE_TIMEOUT_MS = 5_000;

export function isMcpMalformedResultError(error: unknown): boolean {
  return error instanceof Error && error.name === 'ZodError';
}

export async function probeMcpLiveness(client: MCPClient, signal: AbortSignal): Promise<boolean> {
  try {
    await client.ping(signal);
    return true;
  } catch (error) {
    if (isMcpConnectionClosedError(error)) return false;
    if (isMcpMalformedResultError(error)) return true;
    if (error instanceof McpError) {
      return (error as Error & { readonly code?: unknown }).code !== ErrorCode.RequestTimeout;
    }
    return false;
  }
}

export interface McpRequestOptions {
  readonly timeout?: number;
  readonly signal?: AbortSignal;
}

export function buildRequestOptions(
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
): McpRequestOptions | undefined {
  if (timeoutMs === undefined && signal === undefined) return undefined;
  return { timeout: timeoutMs, signal };
}

const PermissiveToolAnnotationsSchema = z.looseObject({
  title: z.string().nullable().optional(),
  readOnlyHint: z.boolean().nullable().optional(),
  destructiveHint: z.boolean().nullable().optional(),
  idempotentHint: z.boolean().nullable().optional(),
  openWorldHint: z.boolean().nullable().optional(),
});

const PermissiveListedToolSchema = z.looseObject({
  name: z.string(),
  description: z.string().nullable().optional(),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.unknown().optional(),
  annotations: PermissiveToolAnnotationsSchema.nullable().optional(),
  _meta: z.record(z.string(), z.unknown()).nullable().optional(),
});

const PermissiveListToolsResultSchema = z.looseObject({
  tools: z.array(PermissiveListedToolSchema),
  nextCursor: z.string().nullable().optional(),
});

const NULLABLE_OPTIONAL_RESOURCE_KEYS = ['mimeType', 'text', 'blob', '_meta'] as const;

const NULLABLE_OPTIONAL_BLOCK_KEYS = [
  'text',
  'data',
  'mimeType',
  'uri',
  'name',
  'title',
  'description',
  'size',
  'annotations',
  '_meta',
  'resource',
] as const;

const PermissiveEmbeddedResourceSchema = z
  .looseObject({
    uri: z.string(),
    mimeType: z.string().nullable().optional(),
    text: z.string().nullable().optional(),
    blob: z.string().nullable().optional(),
    _meta: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .transform((resource) => {
    let normalized: Record<string, unknown> | undefined;
    for (const key of NULLABLE_OPTIONAL_RESOURCE_KEYS) {
      if (resource[key] === null) {
        normalized ??= { ...resource };
        delete normalized[key];
      }
    }
    return (normalized ?? resource) as MCPEmbeddedResourceContents;
  });

const PermissiveContentBlockSchema = z
  .looseObject({
    type: z.string(),
    text: z.string().nullable().optional(),
    data: z.string().nullable().optional(),
    mimeType: z.string().nullable().optional(),
    uri: z.string().nullable().optional(),
    name: z.string().nullable().optional(),
    title: z.string().nullable().optional(),
    description: z.string().nullable().optional(),
    size: z.number().nullable().optional(),
    annotations: z.unknown().optional(),
    _meta: z.record(z.string(), z.unknown()).nullable().optional(),
    resource: PermissiveEmbeddedResourceSchema.nullable().optional(),
  })
  .transform((block) => {
    let normalized: Record<string, unknown> | undefined;
    for (const key of NULLABLE_OPTIONAL_BLOCK_KEYS) {
      if (block[key] === null) {
        normalized ??= { ...block };
        delete normalized[key];
      }
    }
    return (normalized ?? block) as MCPContentBlock;
  });

export const PermissiveCallToolResultSchema = z
  .looseObject({
    content: z.array(PermissiveContentBlockSchema).nullable().optional(),
    structuredContent: z.unknown().optional(),
    isError: z.boolean().nullable().optional(),
    _meta: z.record(z.string(), z.unknown()).nullable().optional(),
    toolResult: z.unknown().optional(),
  })
  .transform((result) => {
    if (Object.hasOwn(result, 'toolResult') && result.content === undefined) {
      return result;
    }
    return {
      ...result,
      content: result.content ?? [],
      structuredContent: result.structuredContent === null ? undefined : result.structuredContent,
      isError: result.isError === null ? undefined : result.isError,
      _meta: result._meta === null ? undefined : result._meta,
    };
  });

export interface McpToolCallParams {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly _meta?: Record<string, unknown>;
}

function stripNullMetaFromJsonRpcMessage(value: unknown): boolean {
  if (Array.isArray(value)) {
    let changed = false;
    for (const item of value) {
      if (stripNullMetaFromJsonRpcMessage(item)) changed = true;
    }
    return changed;
  }
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  let changed = false;
  for (const field of ['result', 'params'] as const) {
    const nested = record[field];
    if (typeof nested === 'object' && nested !== null && !Array.isArray(nested)) {
      const nestedRecord = nested as Record<string, unknown>;
      if (Object.hasOwn(nestedRecord, '_meta') && nestedRecord['_meta'] === null) {
        delete nestedRecord['_meta'];
        changed = true;
      }
    }
  }
  return changed;
}

export function sanitizeJsonRpcPayloadText(raw: string): string {
  if (!raw.includes('"_meta"')) return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!stripNullMetaFromJsonRpcMessage(parsed)) return raw;
    return JSON.stringify(parsed);
  } catch {
    return raw;
  }
}

function sanitizeSseLine(line: string): string {
  if (!line.startsWith('data:') || !line.includes('"_meta"')) return line;
  const body = line.slice(5);
  const leadingSpace = body.startsWith(' ') ? ' ' : '';
  const payload = leadingSpace.length > 0 ? body.slice(1) : body;
  const sanitized = sanitizeJsonRpcPayloadText(payload);
  return sanitized === payload ? line : `data:${leadingSpace}${sanitized}`;
}

function createSanitizingSseBody(
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = '';
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        pending += decoder.decode(chunk, { stream: true });
        let newlineIdx = pending.indexOf('\n');
        let out = '';
        while (newlineIdx !== -1) {
          const rawLine = pending.slice(0, newlineIdx);
          pending = pending.slice(newlineIdx + 1);
          const hasCr = rawLine.endsWith('\r');
          const line = hasCr ? rawLine.slice(0, -1) : rawLine;
          out += `${sanitizeSseLine(line)}${hasCr ? '\r\n' : '\n'}`;
          newlineIdx = pending.indexOf('\n');
        }
        if (out.length > 0) {
          controller.enqueue(encoder.encode(out));
        }
      },
      flush(controller) {
        pending += decoder.decode();
        if (pending.length > 0) {
          const hasCr = pending.endsWith('\r');
          const line = hasCr ? pending.slice(0, -1) : pending;
          controller.enqueue(encoder.encode(`${sanitizeSseLine(line)}${hasCr ? '\r' : ''}`));
          pending = '';
        }
      },
    }),
  );
}

export function createPermissiveJsonRpcFetch(
  baseFetch?: typeof fetch,
): typeof fetch {
  const underlying = baseFetch ?? fetch;
  return async (input, init) => {
    const response = await underlying(input, init);
    if (!response.ok || response.status === 202 || response.status === 204) {
      return response;
    }
    const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
    if (contentType.includes('application/json')) {
      const raw = await response.text();
      const sanitized = sanitizeJsonRpcPayloadText(raw);
      const headers = new Headers(response.headers);
      headers.delete('content-length');
      headers.delete('content-encoding');
      return new Response(sanitized, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
    if (contentType.includes('text/event-stream') && response.body !== null) {
      const headers = new Headers(response.headers);
      headers.delete('content-length');
      headers.delete('content-encoding');
      return new Response(createSanitizingSseBody(response.body), {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
    return response;
  };
}

export async function callMcpTool(
  client: Pick<Client, 'request'>,
  params: McpToolCallParams,
  options?: McpRequestOptions,
): Promise<MCPToolResult> {
  const result = await client.request(
    { method: 'tools/call', params },
    PermissiveCallToolResultSchema,
    options,
  );
  return toMcpToolResult(result);
}

type McpToolListClient =
  | Pick<Client, 'request'>
  | (Pick<Client, 'listTools'> & { readonly request?: undefined });

export async function listAllMcpTools(
  client: McpToolListClient,
  timeoutMs?: number,
): Promise<MCPToolDefinition[]> {
  const tools: MCPToolDefinition[] = [];
  const seenCursors = new Set<string>();
  const requestOptions = buildRequestOptions(timeoutMs, undefined);
  let cursor: string | undefined;
  do {
    const result =
      'request' in client && client.request !== undefined
        ? await client.request(
            cursor === undefined
              ? { method: 'tools/list' }
              : { method: 'tools/list', params: { cursor } },
            PermissiveListToolsResultSchema,
            requestOptions,
          )
        : await client.listTools(
            cursor === undefined ? undefined : { cursor },
            requestOptions,
          );
    tools.push(...result.tools.map(toMcpToolDefinition));
    cursor = result.nextCursor ?? undefined;
    if (cursor !== undefined) {
      if (seenCursors.has(cursor)) {
        throw new McpError(ErrorCode.InvalidRequest, 'MCP tools/list returned a repeated pagination cursor');
      }
      seenCursors.add(cursor);
    }
  } while (cursor !== undefined);
  return tools;
}

interface SdkListedToolAnnotations {
  readonly readOnlyHint?: boolean | null;
  readonly destructiveHint?: boolean | null;
  readonly idempotentHint?: boolean | null;
  readonly openWorldHint?: boolean | null;
}

interface SdkListedTool {
  readonly name: string;
  readonly description?: string | null;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: SdkListedToolAnnotations | null;
  readonly _meta?: Record<string, unknown> | null;
}

function normalizeListedAnnotations(
  raw: SdkListedToolAnnotations | null | undefined,
): MCPToolAnnotations | undefined {
  if (raw === undefined || raw === null) return undefined;
  const out: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  } = {};
  if (typeof raw.readOnlyHint === 'boolean') out.readOnlyHint = raw.readOnlyHint;
  if (typeof raw.destructiveHint === 'boolean') out.destructiveHint = raw.destructiveHint;
  if (typeof raw.idempotentHint === 'boolean') out.idempotentHint = raw.idempotentHint;
  if (typeof raw.openWorldHint === 'boolean') out.openWorldHint = raw.openWorldHint;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function toMcpToolDefinition(tool: SdkListedTool): MCPToolDefinition {
  const meta =
    typeof tool._meta === 'object' && tool._meta !== null && !Array.isArray(tool._meta)
      ? tool._meta
      : undefined;
  const annotations = normalizeListedAnnotations(tool.annotations);
  return {
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: tool.inputSchema,
    ...(annotations !== undefined ? { annotations } : {}),
    ...(meta !== undefined ? { _meta: meta } : {}),
  };
}

function truncateUtf8ToBudget(text: string, maxBytes: number): { readonly text: string; readonly bytes: number; readonly truncated: boolean } {
  if (maxBytes <= 0) {
    return {
      text: `[MCP text output truncated: original ${Buffer.byteLength(text, 'utf8')} bytes exceeded result budget]`,
      bytes: 0,
      truncated: true,
    };
  }
  if (text.length * 3 <= maxBytes) {
    return { text, bytes: Buffer.byteLength(text, 'utf8'), truncated: false };
  }
  const originalBytes = Buffer.byteLength(text, 'utf8');
  if (originalBytes <= maxBytes) {
    return { text, bytes: originalBytes, truncated: false };
  }
  let low = 0;
  let high = Math.min(text.length, maxBytes);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = sliceUtf16(text, 0, mid);
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  const prefix = sliceUtf16(text, 0, low);
  const notice = `\n[MCP text output truncated: original ${originalBytes} bytes exceeded ${maxBytes} byte limit]`;
  return {
    text: `${prefix}${notice}`,
    bytes: Buffer.byteLength(prefix, 'utf8'),
    truncated: true,
  };
}

function capMcpContentBlocks(blocks: readonly MCPContentBlock[]): MCPContentBlock[] {
  let remainingBytes = MCP_MAX_TEXT_RESULT_BYTES;
  let changed = false;
  const out: MCPContentBlock[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') {
      const budget = Math.min(MCP_MAX_TEXT_BLOCK_BYTES, remainingBytes);
      const bounded = truncateUtf8ToBudget(block.text, budget);
      remainingBytes = Math.max(0, remainingBytes - bounded.bytes);
      if (bounded.truncated) {
        changed = true;
        out.push({ ...block, text: bounded.text });
        continue;
      }
    } else if (
      block.type === 'resource' &&
      typeof block.resource === 'object' &&
      block.resource !== null &&
      typeof block.resource.text === 'string'
    ) {
      const budget = Math.min(MCP_MAX_TEXT_BLOCK_BYTES, remainingBytes);
      const bounded = truncateUtf8ToBudget(block.resource.text, budget);
      remainingBytes = Math.max(0, remainingBytes - bounded.bytes);
      if (bounded.truncated) {
        changed = true;
        out.push({ ...block, resource: { ...block.resource, text: bounded.text } });
        continue;
      }
    }
    out.push(block);
  }
  return changed ? out : (blocks as MCPContentBlock[]);
}

export function toMcpToolResult(result: unknown): MCPToolResult {
  if (typeof result === 'object' && result !== null && 'content' in result) {
    const typed = result as {
      content: unknown;
      isError?: unknown;
      structuredContent?: unknown;
      _meta?: unknown;
    };
    if (Array.isArray(typed.content)) {
      return {
        content: capMcpContentBlocks(typed.content as MCPToolResult['content']),
        isError: typed.isError === true,
        structuredContent:
          typed.structuredContent === null ? undefined : typed.structuredContent,
        _meta:
          typeof typed._meta === 'object' && typed._meta !== null && !Array.isArray(typed._meta)
            ? (typed._meta as Record<string, unknown>)
            : undefined,
      };
    }
  }
  if (typeof result === 'object' && result !== null && 'toolResult' in result) {
    const legacy = (result as { toolResult: unknown }).toolResult;
    const rawText = typeof legacy === 'string' ? legacy : JSON.stringify(legacy);
    const bounded = truncateUtf8ToBudget(rawText, MCP_MAX_TEXT_BLOCK_BYTES);
    return {
      content: [
        {
          type: 'text',
          text: bounded.text,
        },
      ],
      isError: false,
    };
  }
  return { content: [], isError: false };
}
