import { isBrowserOperationToolName, isRemoteBrowserToolName } from '@kiki/agent-profiles/toolPolicy';

import type { ContextMessage } from '#/agent/contextMemory/types';
import type { PluginToolContextReadState, PluginToolContextTouchReason } from '#/agent/plugin/pluginToolContextOps';
import { collectLoadedDynamicToolNames } from '#/agent/toolSelect/dynamicTools';
import { CALL_TOOL_NAME, SELECT_TOOLS_TOOL_NAME, type ShapedToolEntry } from '#/agent/toolSelect/toolSelect';
import { isMcpToolName, type ToolInfo } from '#/tool/toolContract';

export type PluginToolContextStatus = 'cold' | 'hot' | 'unknown';

export type ToolOwnerResolution =
  | { readonly kind: 'owner'; readonly namespace: string }
  | { readonly kind: 'unrelated' }
  | { readonly kind: 'ambiguous' };

export interface LiveToolContextEvidence {
  readonly touches: ReadonlyMap<string, PluginToolContextTouchReason>;
  readonly toolsByOwner: ReadonlyMap<string, readonly string[]>;
  readonly hasAmbiguousEvidence: boolean;
}

export interface EvaluateOwnerToolContextInput {
  readonly ownerNamespace: string;
  readonly durableState: PluginToolContextReadState;
  readonly durableTouched: ReadonlySet<string>;
  readonly unconfirmedTouches: ReadonlySet<string>;
  readonly selectEnabled: boolean;
  readonly hasSelectToolsEntry: boolean;
  readonly entries: readonly ToolInfo[];
  readonly shapedByName: ReadonlyMap<string, ShapedToolEntry>;
  readonly loadableNamespaces: ReadonlySet<string>;
  readonly hasAmbiguousEvidence: boolean;
}

/** Resolves a registered tool's owning plugin namespace from registration metadata without guessing by tool name. */
export function resolveToolOwner(
  entry: Pick<ToolInfo, 'name' | 'source' | 'discovery'>,
): ToolOwnerResolution {
  if (entry.source === 'plugin') {
    const namespace = entry.discovery?.namespace;
    if (namespace !== undefined && namespace.startsWith('plugin:') && namespace.length > 'plugin:'.length) {
      return { kind: 'owner', namespace };
    }
    return { kind: 'ambiguous' };
  }
  if (entry.source === 'mcp') {
    const namespace = entry.discovery?.namespace;
    if (namespace === undefined || !namespace.startsWith('mcp:') || namespace.length <= 'mcp:'.length) {
      return { kind: 'ambiguous' };
    }
    const serverName = namespace.slice('mcp:'.length);
    if (serverName.startsWith('plugin-')) {
      const separator = serverName.indexOf(':');
      if (separator > 'plugin-'.length) {
        return { kind: 'owner', namespace: `plugin:${serverName.slice('plugin-'.length, separator)}` };
      }
      return { kind: 'ambiguous' };
    }
    return { kind: 'unrelated' };
  }
  return { kind: 'unrelated' };
}

/** Returns true when an unregistered dynamic tool name cannot be proven unrelated to plugin owners. */
export function isUnattributedDynamicToolName(name: string): boolean {
  if (name === SELECT_TOOLS_TOOL_NAME || name === CALL_TOOL_NAME) return false;
  if (isBrowserOperationToolName(name) || isRemoteBrowserToolName(name)) return false;
  if (isMcpToolName(name)) return name.startsWith('mcp__plugin-');
  return true;
}

/** Parses tool names explicitly confirmed as loaded or already available from a successful `SelectTools` result. */
export function parseSelectToolsOutputNames(output: string): {
  readonly loaded: readonly string[];
  readonly alreadyAvailable: readonly string[];
} {
  const loaded: string[] = [];
  const alreadyAvailable: string[] = [];
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.startsWith('Loaded: ')) {
      const rest = line.slice('Loaded: '.length);
      const suffix = rest.indexOf('. Their schemas arrive');
      const segment = suffix >= 0 ? rest.slice(0, suffix) : rest;
      for (const item of segment.split(',')) {
        const name = item.trim();
        if (name.length > 0) loaded.push(name);
      }
    } else if (line.startsWith('Already available: ')) {
      const segment = line.slice('Already available: '.length);
      for (const item of segment.split(',')) {
        const name = item.trim();
        if (name.length > 0) alreadyAvailable.push(name);
      }
    }
  }
  return { loaded, alreadyAvailable };
}

function recordEvidenceForToolName(
  name: string,
  reason: PluginToolContextTouchReason,
  infoByName: ReadonlyMap<string, ToolInfo>,
  observedToolOwners: ReadonlyMap<string, ToolOwnerResolution> | undefined,
  touches: Map<string, PluginToolContextTouchReason>,
  toolsByOwner: Map<string, Set<string>>,
  markAmbiguous: () => void,
  treatUnregisteredUnknownAsAmbiguous: boolean,
): void {
  if (name === SELECT_TOOLS_TOOL_NAME || name === CALL_TOOL_NAME) return;
  const recordOwnerTool = (namespace: string): void => {
    if (!touches.has(namespace)) touches.set(namespace, reason);
    let set = toolsByOwner.get(namespace);
    if (set === undefined) {
      set = new Set<string>();
      toolsByOwner.set(namespace, set);
    }
    set.add(name);
  };
  const info = infoByName.get(name);
  if (info !== undefined) {
    const resolved = resolveToolOwner(info);
    if (resolved.kind === 'owner') {
      recordOwnerTool(resolved.namespace);
    } else if (resolved.kind === 'ambiguous') {
      markAmbiguous();
    }
    return;
  }
  const observed = observedToolOwners?.get(name);
  if (observed !== undefined) {
    if (observed.kind === 'owner') {
      recordOwnerTool(observed.namespace);
    } else if (observed.kind === 'ambiguous') {
      markAmbiguous();
    }
    return;
  }
  if (treatUnregisteredUnknownAsAmbiguous) {
    if (isUnattributedDynamicToolName(name)) markAmbiguous();
  } else if (name.startsWith('plugin__') || name.startsWith('mcp__plugin-')) {
    markAmbiguous();
  }
}

/** Collects attributable live positive tool-context evidence across pending loads, landed schemas, and tool calls. */
export function collectLivePositiveToolContextEvidence(input: {
  readonly entries: readonly ToolInfo[];
  readonly observedToolOwners?: ReadonlyMap<string, ToolOwnerResolution>;
  readonly history: readonly ContextMessage[];
  readonly pendingLoaded: ReadonlySet<string> | undefined;
  readonly executedTools: ReadonlySet<string>;
  readonly calledTools: ReadonlySet<string>;
  readonly rejectedToolCallIds: ReadonlySet<string>;
}): LiveToolContextEvidence {
  const infoByName = new Map<string, ToolInfo>();
  for (const entry of input.entries) {
    if (!infoByName.has(entry.name)) infoByName.set(entry.name, entry);
  }
  const touches = new Map<string, PluginToolContextTouchReason>();
  const toolsByOwnerSets = new Map<string, Set<string>>();
  let hasAmbiguousEvidence = false;
  const markAmbiguous = (): void => { hasAmbiguousEvidence = true; };

  if (input.pendingLoaded !== undefined) {
    for (const name of input.pendingLoaded) {
      recordEvidenceForToolName(name, 'tool_select_load', infoByName, input.observedToolOwners, touches, toolsByOwnerSets, markAmbiguous, true);
    }
  }

  const localHistory = input.history.filter((message) => message.inheritedSeed !== true);

  for (const name of collectLoadedDynamicToolNames(localHistory)) {
    recordEvidenceForToolName(name, 'tool_schema_landed', infoByName, input.observedToolOwners, touches, toolsByOwnerSets, markAmbiguous, true);
  }

  for (const name of input.executedTools) {
    recordEvidenceForToolName(name, 'tool_call', infoByName, input.observedToolOwners, touches, toolsByOwnerSets, markAmbiguous, false);
  }

  for (const name of input.calledTools) {
    recordEvidenceForToolName(name, 'tool_call', infoByName, input.observedToolOwners, touches, toolsByOwnerSets, markAmbiguous, false);
  }

  for (const message of localHistory) {
    for (const call of message.toolCalls ?? []) {
      if (input.rejectedToolCallIds.has(call.id)) continue;
      recordEvidenceForToolName(call.name, 'tool_call', infoByName, input.observedToolOwners, touches, toolsByOwnerSets, markAmbiguous, false);
    }
  }

  const toolsByOwner = new Map<string, readonly string[]>();
  for (const [owner, names] of toolsByOwnerSets) {
    toolsByOwner.set(owner, [...names].toSorted());
  }

  return { touches, toolsByOwner, hasAmbiguousEvidence };
}

function isResidentOwnerTool(entry: ToolInfo, shapedByName: ReadonlyMap<string, ShapedToolEntry>): boolean {
  if (entry.disclosure === 'inline') return true;
  const shaped = shapedByName.get(entry.name);
  return shaped !== undefined && shaped.deferred !== true;
}

/** Evaluates per-owner three-state tool context (`cold | hot | unknown`) without latching fallback states hot. */
export function evaluatePluginToolContextStatus(input: EvaluateOwnerToolContextInput): PluginToolContextStatus {
  if (input.durableTouched.has(input.ownerNamespace)) return 'hot';
  if (input.unconfirmedTouches.has(input.ownerNamespace)) return 'unknown';
  if (
    input.durableState.lineage !== 'complete' ||
    input.durableState.sawUnrecordedPluginTool === true ||
    (input.durableState.unrecordedPluginTools?.length ?? 0) > 0 ||
    (input.durableState.unrecordedPluginToolCalls?.length ?? 0) > 0
  ) {
    return 'unknown';
  }
  if (!input.selectEnabled || !input.hasSelectToolsEntry) return 'unknown';
  if (input.hasAmbiguousEvidence) return 'unknown';

  let ownerHasLoadableTool = false;
  for (const entry of input.entries) {
    const resolved = resolveToolOwner(entry);
    if (resolved.kind === 'ambiguous') {
      if (isResidentOwnerTool(entry, input.shapedByName)) return 'unknown';
      continue;
    }
    if (resolved.kind !== 'owner' || resolved.namespace !== input.ownerNamespace) continue;
    if (isResidentOwnerTool(entry, input.shapedByName)) return 'unknown';
    const discoveryNamespace = entry.discovery?.namespace;
    if (discoveryNamespace !== undefined && input.loadableNamespaces.has(discoveryNamespace)) {
      ownerHasLoadableTool = true;
    }
  }

  return ownerHasLoadableTool ? 'cold' : 'unknown';
}
