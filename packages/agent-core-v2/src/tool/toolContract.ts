import type { ContentPart, ToolCall } from '#/kosong/contract/message';
import type { Tool } from '#/kosong/contract/tool';
import type { LLMRequestTrace } from '#/kosong/contract/requestTrace';
import type { ToolInputDisplay } from '@kiki/protocol';

export type ExecutableToolOutput = string | ContentPart[];

export const DEFAULT_TOOL_RESULT_MAX_CHARS = 50_000;

export const DEFAULT_TOOL_RESULT_MAX_RETAINED_CHARS = 10_000_000;

export interface ToolResultSpill {
  readonly outputPath?: string;
  readonly totalChars?: number;
  readonly suffix?: string;
}

export type ToolDeliveryKind = 'steer';

export interface ToolDeliveryMessage {
  readonly role: 'user';
  readonly content: readonly ContentPart[];
  readonly toolCalls?: readonly ToolCall[];
  readonly origin?: unknown;
}

export interface ToolDelivery {
  readonly kind: ToolDeliveryKind;
  readonly message: ToolDeliveryMessage;
}

export interface InstructionFile {
  readonly path: string;
  readonly version: string;
  readonly scope: string;
  readonly runtimeId: string;
}

export interface FileReadDisclosure extends ToolReadRange {
  readonly file: InstructionFile;
}

export interface ToolReadRange {
  readonly startLine: number;
  readonly endLine: number;
  readonly totalLines?: number;
  readonly truncated: boolean;
}

export interface MemoryWriteReceipt {
  readonly action: 'create' | 'update' | 'supersede' | 'archive';
  readonly id: string;
  readonly revision: string;
  readonly status: string;
  readonly operationId?: string;
  readonly outcome?: 'applied' | 'pending' | 'unchanged';
  readonly ownerScope?: import('#/app/memory/memoryScopes').MemoryScope;
  readonly target?: import('#/app/memory/memoryStore').MemoryTarget;
  readonly proposedTarget?: import('#/app/memory/memoryStore').MemoryTarget;
}

export type ExecutionTaskWait = {
  readonly kind: 'task';
  readonly taskIds: readonly string[];
  readonly startedAt: number;
  readonly timeoutMs: number;
} | {
  readonly kind: 'agent';
  readonly taskId: string;
  readonly handle: Omit<import('#/agent/tools/agent/subagent-task').SubagentHandle, 'completion'>;
  readonly runLabel: string;
  readonly timeoutMs: number;
};

export interface ExecutableToolSuccessResult {
  readonly executionWait?: ExecutionTaskWait;
  readonly output: ExecutableToolOutput;
  readonly isError?: false | undefined;
  readonly stopTurn?: boolean | undefined;
  readonly userDeliveryConfirmed?: boolean | undefined;
  /** Whether SendMessage may end the turn without synchronously consuming this result. */
  readonly allowsTurnEndWithSendMessage?: boolean;
  readonly truncated?: boolean | undefined;
  readonly note?: string;
  readonly runtimeId?: string;
  readonly delivery?: ToolDelivery | undefined;
  readonly spill?: ToolResultSpill;
  readonly spillExempt?: true;
  readonly readRange?: ToolReadRange;
  readonly fileRead?: FileReadDisclosure;
  readonly memoryReceipt?: MemoryWriteReceipt;
}

export interface ExecutableToolErrorResult {
  readonly output: ExecutableToolOutput;
  readonly isError: true;
  readonly stopTurn?: boolean | undefined;
  readonly userDeliveryConfirmed?: boolean | undefined;
  readonly truncated?: boolean | undefined;
  readonly note?: string;
  readonly runtimeId?: string;
  readonly delivery?: ToolDelivery | undefined;
  readonly spill?: ToolResultSpill;
  readonly spillExempt?: true;
  readonly readRange?: ToolReadRange;
  readonly fileRead?: FileReadDisclosure;
  readonly memoryReceipt?: MemoryWriteReceipt;
}

export type ExecutableToolResult = ExecutableToolSuccessResult | ExecutableToolErrorResult;

export interface ToolUpdate {
  kind: 'stdout' | 'stderr' | 'progress' | 'status' | 'custom';
  text?: string | undefined;
  percent?: number | undefined;
  customKind?: string | undefined;
  customData?: unknown;
  replace?: boolean;
}

export interface ExecutableToolContext {
  readonly executionPauseSignal?: AbortSignal;
  readonly taskOwnerSignal?: AbortSignal;
  readonly executionWait?: ExecutionTaskWait;
  readonly callerKind?: 'model' | 'user_shell';
  readonly turnId: number;
  readonly step?: number;
  readonly toolCallId: string;
  readonly stepToolCalls?: readonly ToolCall[];
  readonly trace?: LLMRequestTrace;
  readonly metadata?: unknown;
  readonly signal: AbortSignal;
  readonly steerSignal?: AbortSignal;
  readonly skipUnstartedToolsOnInput?: boolean;
  readonly foregroundStartedAt?: number;
  readonly onUpdate?: ((update: ToolUpdate) => void) | undefined;
  readonly onForegroundTaskStart?: ((taskId: string, options?: { readonly steerDetachable?: boolean }) => void) | undefined;
}

/** Declares how a host tool holds or yields the agent foreground under auto-detach and steer. */
export type ToolForegroundPolicy = 'instant' | 'detachable_task' | 'steerable_wait' | 'bounded_io';

/** Recognized host tool foreground policy discriminators. */
export const TOOL_FOREGROUND_POLICIES: readonly ToolForegroundPolicy[] = [
  'instant',
  'detachable_task',
  'steerable_wait',
  'bounded_io',
];

/** Returns true when a value is a recognized host tool foreground policy discriminator. */
export function isToolForegroundPolicy(value: unknown): value is ToolForegroundPolicy {
  return (
    value === 'instant' ||
    value === 'detachable_task' ||
    value === 'steerable_wait' ||
    value === 'bounded_io'
  );
}

export interface RunnableToolExecution {
  readonly isError?: false | undefined;
  /** Optional per-invocation override when a mixed-action tool resolves a different foreground class after argument normalization. */
  readonly foregroundPolicy?: ToolForegroundPolicy;
  /** Optional explicit autonomous foreground deadline in milliseconds for bounded tools with user-configured flow timeouts. */
  readonly foregroundTimeoutMs?: number;
  readonly accesses?: ToolAccesses | undefined;
  /** Override scheduling conflicts without changing permission admission or approval accesses. */
  readonly schedulingAccesses?: ToolAccesses;
  readonly display?: ToolInputDisplay | undefined;
  readonly description?: string;
  readonly stopBatchAfterThis?: boolean | undefined;
  readonly approvalRule: string;
  readonly requireApprovalInAuto?: boolean;
  readonly sessionApprovalRule?: string;
  readonly shellContext?: {
    readonly runtimeId: string;
    readonly cwd: string;
    readonly pathClass: 'posix' | 'win32';
  };
  readonly matchesRule?: ((ruleArgs: string, mode?: 'all' | 'any') => boolean) | undefined;
  readonly execute: (ctx: ExecutableToolContext) => Promise<ExecutableToolResult>;
}

export type ToolExecution = RunnableToolExecution | ExecutableToolErrorResult;

export interface ExecutableTool<Input = unknown> extends Tool {
  readonly foregroundPolicy: ToolForegroundPolicy;
  readonly subagentDefault?: 'opt-in';
  resolveExecution(input: Input): ToolExecution | Promise<ToolExecution>;
  resumeExecutionWait?(input: Input, ctx: ExecutableToolContext): Promise<ExecutableToolResult>;
}

export type ToolSource = 'builtin' | 'user' | 'mcp' | 'plugin';
export type ToolDisclosure = 'inline' | 'deferred';

/** Registration-time provenance grouping a tool into a discovery namespace for progressive disclosure. */
export interface ToolDiscoveryMetadata {
  readonly namespace: string;
  readonly displayLabel?: string;
  readonly subgroup?: string;
  readonly platform?: string;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters?: Record<string, unknown>;
  readonly source?: ToolSource;
  readonly disclosure?: ToolDisclosure;
  readonly discovery?: ToolDiscoveryMetadata;
  readonly info?: Record<string, unknown>;
}

export interface ToolInfo extends ToolDefinition {
  readonly source: ToolSource;
}

export interface AgentTool<Input = unknown> extends ExecutableTool<Input> {
  readonly _serviceBrand: undefined;
}

export type ToolResult = ExecutableToolResult & {
  readonly description?: string;
  readonly display?: ToolInputDisplay;
  readonly approvalRule?: string;
  readonly stopBatchAfterThis?: boolean;
};

export type ToolFileAccessOperation = 'read' | 'write' | 'readwrite' | 'search';

export interface ToolFileAccess {
  readonly kind: 'file';
  readonly operation: ToolFileAccessOperation;
  readonly path: string;
  readonly recursive?: boolean;
  readonly implicitExternal?: boolean;
  readonly workspaceRoot?: boolean;
}

export interface ToolResourceAccessAll {
  readonly kind: 'all';
  readonly operation?: 'read';
}

export type ToolResourceAccess = ToolFileAccess | ToolResourceAccessAll;
export type ToolAccesses = readonly ToolResourceAccess[];

export const ToolAccesses = {
  none(): ToolAccesses {
    return [];
  },

  all(): ToolAccesses {
    return [{ kind: 'all' }];
  },

  readAll(): ToolAccesses {
    return [{ kind: 'all', operation: 'read' }];
  },

  file(
    operation: ToolFileAccessOperation,
    path: string,
    options: { readonly recursive?: boolean; readonly implicitExternal?: boolean; readonly workspaceRoot?: boolean } = {},
  ): ToolAccesses {
    return [{ kind: 'file', operation, path, recursive: options.recursive, implicitExternal: options.implicitExternal, workspaceRoot: options.workspaceRoot }];
  },

  readFile(path: string, implicitExternal = false): ToolAccesses {
    return ToolAccesses.file('read', path, { implicitExternal });
  },

  readTree(path: string): ToolAccesses {
    return ToolAccesses.file('read', path, { recursive: true });
  },

  writeFile(path: string): ToolAccesses {
    return ToolAccesses.file('write', path);
  },

  writeTree(path: string): ToolAccesses {
    return ToolAccesses.file('write', path, { recursive: true });
  },

  readWriteFile(path: string): ToolAccesses {
    return ToolAccesses.file('readwrite', path);
  },

  readWriteTree(path: string): ToolAccesses {
    return ToolAccesses.file('readwrite', path, { recursive: true });
  },

  searchTree(path: string, implicitExternal = false): ToolAccesses {
    return ToolAccesses.file('search', path, { recursive: true, implicitExternal });
  },

  conflict(left: ToolAccesses, right: ToolAccesses): boolean {
    return left.some((leftAccess) =>
      right.some((rightAccess) => resourceAccessesConflict(leftAccess, rightAccess)),
    );
  },
};

function resourceAccessesConflict(left: ToolResourceAccess, right: ToolResourceAccess): boolean {
  if (left.kind === 'all') {
    return left.operation !== 'read' || (right.kind === 'all' ? right.operation !== 'read' : fileOperationWrites(right.operation));
  }
  if (right.kind === 'all') return right.operation !== 'read' || fileOperationWrites(left.operation);
  if (!fileOperationsConflict(left.operation, right.operation)) return false;
  return fileAccessesOverlap(left, right);
}

function fileOperationsConflict(
  left: ToolFileAccessOperation,
  right: ToolFileAccessOperation,
): boolean {
  return fileOperationWrites(left) || fileOperationWrites(right);
}

function fileOperationWrites(operation: ToolFileAccessOperation): boolean {
  switch (operation) {
    case 'read':
    case 'search':
      return false;
    case 'write':
    case 'readwrite':
      return true;
  }
}

function fileAccessesOverlap(left: ToolFileAccess, right: ToolFileAccess): boolean {
  const leftPath = normalizePath(left.path);
  const rightPath = normalizePath(right.path);
  if (leftPath === rightPath) return true;

  const leftPrefix = leftPath.endsWith('/') ? leftPath : `${leftPath}/`;
  const rightPrefix = rightPath.endsWith('/') ? rightPath : `${rightPath}/`;
  return (
    (left.recursive === true && rightPath.startsWith(leftPrefix)) ||
    (right.recursive === true && leftPath.startsWith(rightPrefix))
  );
}

function normalizePath(path: string): string {
  const normalized = path.replaceAll('\\', '/').replaceAll(/\/+/g, '/');
  const folded = normalized.toLowerCase();
  if (folded.length > 1 && folded.endsWith('/')) {
    return folded.slice(0, -1);
  }
  return folded;
}

const MCP_NAME_PREFIX = 'mcp__';

export function isMcpToolName(name: string): boolean {
  return name.startsWith(MCP_NAME_PREFIX);
}
