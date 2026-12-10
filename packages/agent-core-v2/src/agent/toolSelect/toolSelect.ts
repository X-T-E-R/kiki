import { createDecorator, type ServiceIdentifier } from '#/_base/di/instantiation';
import type { ContextMessage } from '#/agent/contextMemory/types';
import type { ToolCall } from '#/kosong/contract/message';
import type { Tool } from '#/kosong/contract/tool';
import type { ToolInfo } from '#/tool/toolContract';

export const SELECT_TOOLS_TOOL_NAME = 'SelectTools';
export const CALL_TOOL_NAME = 'CallTool';

export interface ShapedToolEntry extends ToolInfo {
  readonly deferred?: true;
}

export interface LoadToolsResult {
  readonly toLoad: readonly string[];
  readonly alreadyAvailable: readonly string[];
  readonly unknown: readonly string[];
}

export interface ShapedToolHistory {
  readonly messages: readonly ContextMessage[];
  readonly sourceIndexes?: readonly number[];
}

export interface ToolSearchMatch {
  readonly name: string;
  readonly description: string;
  readonly score: number;
}

export interface ToolBrowseRow {
  readonly name: string;
  readonly description: string;
}

export interface ToolNamespaceBrowse {
  readonly rows: readonly ToolBrowseRow[];
  readonly total: number;
}

export interface ToolNamespaceSummary {
  readonly namespace: string;
  readonly toolCount: number;
  readonly displayLabel?: string;
}

export interface IAgentToolSelectService {
  readonly _serviceBrand: undefined;

  enabled(): boolean;

  shapeTools(entries: readonly ToolInfo[]): readonly ShapedToolEntry[];

  isLoadable(name: string): boolean;

  /** Every name for which `isLoadable` holds, computed once for callers that test many names. */
  loadableNames(): ReadonlySet<string>;

  shapeHistory(messages: readonly ContextMessage[]): ShapedToolHistory;

  load(names: readonly string[]): LoadToolsResult;

  resolveBridgeCall(call: ToolCall): ToolCall;

  /** Whether loaded tools must be run through `CallTool` rather than called by their own name. */
  usesCallTool(): boolean;

  /** Explains why `CallTool` could not route `name`, loading it first when it was loadable but not yet loaded. */
  describeCallToolTarget(name: string): string;

  /** Suggests active namespaced tools whose trailing `__<name>` segment matches a missing bare tool name. */
  suggestActiveToolNames(name: string): readonly string[];

  drainPendingToolSchemas(): readonly Tool[] | undefined;

  loadableToolsAnnouncement(): string | undefined;

  /** BM25-ranks active loadable tools against a free-text query, optionally scoped to one namespace. */
  searchLoadableTools(query: string, namespace?: string): readonly ToolSearchMatch[];

  /** Pages one namespace's active loadable tools by UTF-16 name order; undefined when the namespace has none. */
  browseToolNamespace(namespace: string, offset: number, limit: number): ToolNamespaceBrowse | undefined;

  /** The namespace directory of active loadable tools for browsing and zero-hit recovery hints. */
  listToolNamespaces(): readonly ToolNamespaceSummary[];
}

export const IAgentToolSelectService: ServiceIdentifier<IAgentToolSelectService> =
  createDecorator<IAgentToolSelectService>('agentToolSelectService');
