import { getCoreVersion } from '#/_base/version';
import { sliceUtf16 } from '#/_base/text/utf16';
import { SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError, ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { z } from 'zod';

import type { MCPClient, MCPContentBlock, MCPToolAnnotations, MCPToolDefinition, MCPToolResult } from './types';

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
  title: z.string().optional(),
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
  idempotentHint: z.boolean().optional(),
  openWorldHint: z.boolean().optional(),
});

const PermissiveListedToolSchema = z.looseObject({
  name: z.string(),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.unknown().optional(),
  annotations: PermissiveToolAnnotationsSchema.optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

const PermissiveListToolsResultSchema = z.looseObject({
  tools: z.array(PermissiveListedToolSchema),
  nextCursor: z.string().optional(),
});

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
    cursor = result.nextCursor;
    if (cursor !== undefined) {
      if (seenCursors.has(cursor)) {
        throw new McpError(ErrorCode.InvalidRequest, 'MCP tools/list returned a repeated pagination cursor');
      }
      seenCursors.add(cursor);
    }
  } while (cursor !== undefined);
  return tools;
}

interface SdkListedTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: MCPToolAnnotations;
  readonly _meta?: Record<string, unknown>;
}

export function toMcpToolDefinition(tool: SdkListedTool): MCPToolDefinition {
  const meta =
    typeof tool._meta === 'object' && tool._meta !== null && !Array.isArray(tool._meta)
      ? tool._meta
      : undefined;
  return {
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: tool.inputSchema,
    ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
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
        structuredContent: typed.structuredContent,
        _meta:
          typeof typed._meta === 'object' && typed._meta !== null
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
