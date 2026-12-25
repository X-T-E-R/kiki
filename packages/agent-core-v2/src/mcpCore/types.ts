import type { ElicitRequest, ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { ErrorCodes, Error2 } from '#/errors';
import type { McpAffinityScope } from './config-schema';

export interface MCPToolCallContext {
  readonly meta?: Record<string, unknown>;
  readonly elicit?: (request: ElicitRequest['params'], signal: AbortSignal) => Promise<ElicitResult>;
  readonly affinityId?: string;
}

export interface MCPFileUploadCallContext {
  readonly affinityId?: string;
}

export interface MCPEmbeddedResourceContents {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  [key: string]: unknown;
}

export interface MCPContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  title?: string;
  description?: string;
  size?: number;
  _meta?: Record<string, unknown>;
  resource?: MCPEmbeddedResourceContents;
  [key: string]: unknown;
}

export interface MCPToolResult {
  content: MCPContentBlock[];
  isError: boolean;
  structuredContent?: unknown;
  _meta?: Record<string, unknown>;
}

export interface MCPToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface MCPToolDefinition {
  name: string;
  description: string;
  inputSchema: unknown;
  annotations?: MCPToolAnnotations;
  _meta?: Record<string, unknown>;
}

export interface MCPFileUploadContext {
  readonly filesUrl: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly sessionId?: string;
  readonly fetch?: typeof fetch;
}

export interface MCPClient {
  listTools(): Promise<MCPToolDefinition[]>;
  onToolsListChanged?(listener: () => void): () => void;
  callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    context?: MCPToolCallContext,
  ): Promise<MCPToolResult>;
  ping(signal?: AbortSignal): Promise<void>;
  getFileUploadContext?(
    callContext?: MCPFileUploadCallContext,
  ): Promise<MCPFileUploadContext | undefined> | MCPFileUploadContext | undefined;
  getAffinityScope?(): McpAffinityScope | undefined;
}

export function assertMcpInputSchema(
  toolName: string,
  inputSchema: unknown,
): Record<string, unknown> {
  if (typeof inputSchema === 'object' && inputSchema !== null && !Array.isArray(inputSchema)) {
    return inputSchema as Record<string, unknown>;
  }
  throw new Error2(
    ErrorCodes.MCP_STARTUP_FAILED,
    `Invalid inputSchema for MCP tool "${toolName}": schema must be a JSON object`,
  );
}
