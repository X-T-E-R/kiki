import { isBrowserOperationToolName, isEgoHostScriptToolName, isRemoteBrowserToolName } from '@kiki/agent-profiles/toolPolicy';

import type { ContextMessage } from '#/agent/contextMemory/types';
import { capabilityDeltaParts, capabilitySourceMessage } from '#/agent/contextInjector/capabilityDelta';
import { wrapSystemReminder } from '#/agent/systemReminder/systemReminder';
import { sliceUtf16 } from '#/_base/text/utf16';
import type { ToolInfo } from '#/tool/toolContract';

import { SELECT_TOOLS_TOOL_NAME, type ShapedToolHistory } from './toolSelect';

export const DYNAMIC_TOOL_SCHEMA_VARIANT = 'dynamic_tool_schema';

export const LOADABLE_TOOLS_VARIANT = 'loadable-tools';

/** Namespaces with at most this many active loadable tools render as individual rows; larger ones collapse to a one-line summary. */
export const INLINE_NAMESPACE_TOOL_LIMIT = 12;

export interface ToolAnnouncementEntry {
  readonly name: string;
  readonly description: string;
}

/** Deterministic UTF-16 code-unit comparator for tool-name ordering; unlike localeCompare it does not depend on host locale. */
export function compareToolNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isDynamicToolSchemaMessage(message: ContextMessage): boolean {
  return message.tools !== undefined && message.tools.length > 0;
}

export function isLoadableToolsAnnouncement(message: ContextMessage): boolean {
  const origin = message.origin;
  if (origin?.kind === 'injection') return capabilitySourceMessage(message, LOADABLE_TOOLS_VARIANT) !== undefined;
  return origin?.kind === 'system_trigger' && origin.name === LOADABLE_TOOLS_VARIANT;
}

export function stripDynamicToolContext(
  history: readonly ContextMessage[],
): readonly ContextMessage[] {
  return shapeDynamicToolContext(history).messages;
}

export function shapeDynamicToolContext(history: readonly ContextMessage[]): ShapedToolHistory {
  return shapeToolHistory(history, (message) => {
    if (isLoadableToolsAnnouncement(message)) {
      const parts = capabilityDeltaParts(message).filter((part) => part.variant !== LOADABLE_TOOLS_VARIANT);
      if (parts.length === 0) return undefined;
      return { ...message, content: [{ type: 'text', text: wrapSystemReminder(parts.map((part) => part.content).join('\n\n')) }],
        origin: { kind: 'injection', variant: 'capability_delta', disclosure: { parts } } };
    }
    if (!isDynamicToolSchemaMessage(message)) return message;
    if (message.content.length === 0 && message.toolCalls.length === 0) return undefined;
    const { tools: _tools, ...rest } = message;
    return rest;
  });
}

export function shapeToolHistory(
  history: readonly ContextMessage[],
  transform: (message: ContextMessage) => ContextMessage | undefined,
): ShapedToolHistory {
  let shaped: { messages: ContextMessage[]; sourceIndexes: number[] } | undefined;
  for (const [index, message] of history.entries()) {
    const next = transform(message);
    if (shaped === undefined) {
      if (next === message) continue;
      shaped = { messages: history.slice(0, index), sourceIndexes: Array.from({ length: index }, (_, i) => i) };
    }
    if (next !== undefined) {
      shaped.messages.push(next);
      shaped.sourceIndexes.push(index);
    }
  }
  return shaped ?? { messages: history };
}

export function collectLoadedDynamicToolNames(
  history: readonly ContextMessage[],
): Set<string> {
  const names = new Set<string>();
  for (const message of history) {
    if (message.tools === undefined) continue;
    for (const tool of message.tools) {
      names.add(tool.name);
    }
  }
  return names;
}

/** Resolves the discovery namespace of a registered tool without reverse-parsing its name:
 *  registration-time metadata wins, deferred browser operations fall back to the browser group,
 *  and everything else groups by its registration source. */
export function namespaceOf(info: Pick<ToolInfo, 'name' | 'source' | 'discovery'>): string {
  if (info.discovery?.namespace !== undefined) return info.discovery.namespace;
  if (isBrowserOperationToolName(info.name) || isEgoHostScriptToolName(info.name) || isRemoteBrowserToolName(info.name)) return 'browser';
  return info.source;
}

/** Namespace key used for names no longer registered; never collides with producer namespaces
 *  because every real namespace carries a `:` after its kind prefix. */
export function unattachedNamespaceKey(name: string): string {
  return `name:${name}`;
}

const ANNOUNCEMENT_BLOCK = /<(tools_added|tools_removed|tool_namespaces_added|tool_namespaces_removed)>\n?([\s\S]*?)\n?<\/\1>/g;

export interface ToolAnnouncementFold {
  readonly inlineNames: ReadonlySet<string>;
  readonly namespaceLines: ReadonlyMap<string, string>;
}

function announcementTexts(message: ContextMessage): string[] {
  const origin = message.origin;
  if (origin?.kind === 'system_trigger' && origin.name === LOADABLE_TOOLS_VARIANT) {
    return [message.content.map((part) => (part.type === 'text' ? part.text : '')).join('')];
  }
  if (origin?.kind === 'injection' && origin.variant === LOADABLE_TOOLS_VARIANT) {
    return [message.content.map((part) => (part.type === 'text' ? part.text : '')).join('')];
  }
  return capabilityDeltaParts(message)
    .filter((part) => part.variant === LOADABLE_TOOLS_VARIANT)
    .map((part) => part.content);
}

function parseRowName(line: string): string {
  const separator = line.indexOf(' — ');
  return (separator >= 0 ? line.slice(0, separator) : line).trim();
}

const NAMESPACE_LINE_SHAPE = /^(.*) \((?:[A-Za-z]+, )?\d+ tools?(?:: [^)]*)?\)(?: — .*)?$/;

function parseNamespaceKey(line: string): string | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  const shaped = NAMESPACE_LINE_SHAPE.exec(trimmed);
  if (shaped !== null && shaped[1] !== undefined && shaped[1].length > 0) return shaped[1];
  const paren = trimmed.indexOf(' (');
  const dash = trimmed.indexOf(' — ');
  let end = trimmed.length;
  if (paren >= 0) end = Math.min(end, paren);
  if (dash >= 0) end = Math.min(end, dash);
  const id = trimmed.slice(0, end);
  if (id.length > 0 && !/\s/.test(id)) return id;
  return trimmed;
}

/** Folds every loadable-tools announcement in history order into the currently displayed
 *  representation: individually announced rows and collapsed namespace summary lines.
 *  A namespace summary supersedes the inline rows of its members (and vice versa) without
 *  ever emitting removal noise for the small/large boundary transition; membership is resolved
 *  through the caller-provided registry view, falling back to a singleton key so unregistered
 *  names keep their ordinary row lifecycle. Legacy flat name-only, `name — desc`, and
 *  system_trigger announcements parse through the same path. */
export function foldToolAnnouncements(
  history: readonly ContextMessage[],
  resolveNamespace: (name: string) => string = unattachedNamespaceKey,
): ToolAnnouncementFold {
  const inlineNames = new Set<string>();
  const namespaceLines = new Map<string, string>();
  for (const message of history) {
    if (!isLoadableToolsAnnouncement(message)) continue;
    for (const text of announcementTexts(message)) {
      for (const match of text.matchAll(ANNOUNCEMENT_BLOCK)) {
        const kind = match[1]!;
        const body = match[2] ?? '';
        const lines = body.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
        if (kind === 'tools_added') {
          for (const line of lines) {
            const name = parseRowName(line);
            if (name.length === 0) continue;
            inlineNames.add(name);
            namespaceLines.delete(resolveNamespace(name));
          }
        } else if (kind === 'tools_removed') {
          for (const line of lines) {
            const name = parseRowName(line);
            if (name.length > 0) inlineNames.delete(name);
          }
        } else if (kind === 'tool_namespaces_added') {
          for (const line of lines) {
            const key = parseNamespaceKey(line);
            if (key === undefined) continue;
            namespaceLines.set(key, line);
            for (const name of inlineNames) {
              if (resolveNamespace(name) === key) inlineNames.delete(name);
            }
          }
        } else {
          for (const line of lines) {
            const key = parseNamespaceKey(line);
            if (key !== undefined) namespaceLines.delete(key);
          }
        }
      }
    }
  }
  return { inlineNames, namespaceLines };
}

export function foldAnnouncedToolNames(history: readonly ContextMessage[]): Set<string> {
  return new Set(foldToolAnnouncements(history).inlineNames);
}

export const DEFERRED_TOOLS_ANNOUNCEMENT_MAX_CHARS_ENV = 'KIKI_DEFERRED_TOOLS_ANNOUNCEMENT_MAX_CHARS';
export const DEFAULT_DEFERRED_TOOLS_ANNOUNCEMENT_MAX_CHARS = 32_768;

function resolvePositiveAnnouncementLimit(envName: string, fallback: number): number {
  const raw = process.env[envName]?.trim();
  if (raw === undefined || raw.length === 0) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveDeferredToolsAnnouncementMaxChars(): number {
  return resolvePositiveAnnouncementLimit(
    DEFERRED_TOOLS_ANNOUNCEMENT_MAX_CHARS_ENV,
    DEFAULT_DEFERRED_TOOLS_ANNOUNCEMENT_MAX_CHARS,
  );
}

export interface ToolAnnouncementNamespace {
  readonly namespace: string;
  readonly inline: boolean;
  readonly rows: readonly ToolAnnouncementEntry[];
  readonly summaryLine: string;
}

export interface ToolAnnouncementProjection {
  readonly namespaces: readonly ToolAnnouncementNamespace[];
  readonly omittedNamespaces: number;
}

function formatPlatformLabel(platform: string | undefined): string | undefined {
  switch (platform) {
    case 'win32':
      return 'Windows';
    case 'linux':
      return 'Linux';
    case 'darwin':
      return 'macOS';
    default:
      return undefined;
  }
}

function namespaceSuffix(namespace: string): string {
  const separator = namespace.indexOf(':');
  return separator >= 0 ? namespace.slice(separator + 1) : namespace;
}

/** Singular/plural tool-count label shared by namespace summary lines and SelectTools browsing rows. */
export function toolCountLabel(count: number): string {
  return count === 1 ? '1 tool' : `${count} tools`;
}

function renderNamespaceSummaryLine(
  namespace: string,
  members: readonly ToolInfo[],
): string {
  const count = members.length;
  const sorted = [...members].toSorted((a, b) => compareToolNames(a.name, b.name));
  const platform = formatPlatformLabel(sorted.map((info) => info.discovery?.platform).find((value) => value !== undefined));
  const subgroupCounts = new Map<string, number>();
  for (const info of sorted) {
    const subgroup = info.discovery?.subgroup;
    if (subgroup !== undefined) subgroupCounts.set(subgroup, (subgroupCounts.get(subgroup) ?? 0) + 1);
  }
  const ranked = [...subgroupCounts.entries()]
    .toSorted((a, b) => b[1] - a[1] || compareToolNames(a[0], b[0]));
  const rollup = ranked.slice(0, 3).map(([subgroup, size]) => `${subgroup}×${size}`);
  const remainder = count - ranked.slice(0, 3).reduce((sum, [, size]) => sum + size, 0);
  if (remainder > 0 && ranked.length > 0) rollup.push(`+${remainder} more`);
  const rollupText = rollup.length > 0 ? `: ${rollup.join(', ')}` : '';
  const platformText = platform === undefined ? '' : `${platform}, `;
  let label: string | undefined;
  const displayLabel = sorted.map((info) => info.discovery?.displayLabel).find((value) => value !== undefined);
  if (namespace.startsWith('remote:')) {
    label = `Remote space "${displayLabel ?? namespaceSuffix(namespace)}"`;
  } else if (displayLabel !== undefined && displayLabel !== namespaceSuffix(namespace)) {
    label = displayLabel;
  }
  const labelText = label === undefined ? '' : ` — ${label}`;
  return `${namespace} (${platformText}${toolCountLabel(count)}${rollupText})${labelText}`;
}

function buildNamespaceProjection(
  namespace: string,
  members: readonly ToolInfo[],
): ToolAnnouncementNamespace {
  const sorted = [...members].toSorted((a, b) => compareToolNames(a.name, b.name));
  const inline = sorted.length <= INLINE_NAMESPACE_TOOL_LIMIT;
  return {
    namespace,
    inline,
    rows: sorted.map((info) => ({ name: info.name, description: info.description })),
    summaryLine: renderNamespaceSummaryLine(namespace, sorted),
  };
}

function renderProjectedRepresentation(namespaces: readonly ToolAnnouncementNamespace[]): string {
  const lines: string[] = [];
  for (const namespace of namespaces) {
    if (namespace.inline) {
      for (const row of namespace.rows) lines.push(renderToolAnnouncement(row));
    } else {
      lines.push(namespace.summaryLine);
    }
  }
  return lines.join('\n');
}

/** Groups active loadable tools by discovery namespace into the ideal tiered projection:
 *  small namespaces stay inline and large ones collapse to one summary line each. */
export function projectToolAnnouncements(entries: readonly ToolInfo[]): ToolAnnouncementProjection {
  const byNamespace = new Map<string, ToolInfo[]>();
  for (const info of entries) {
    const namespace = namespaceOf(info);
    const members = byNamespace.get(namespace);
    if (members === undefined) byNamespace.set(namespace, [info]);
    else members.push(info);
  }
  const namespaces = [...byNamespace.entries()]
    .toSorted((a, b) => compareToolNames(a[0], b[0]))
    .map(([namespace, members]) => buildNamespaceProjection(namespace, members));
  return { namespaces, omittedNamespaces: 0 };
}

const ANNOUNCEMENT_BUDGET_RESERVE_CHARS = 2_048;

/** Deterministically degrades the projection until its full representation fits the budget:
 *  first inline rows degrade to names-only, then the largest inline namespaces collapse to
 *  summaries, then summaries shrink to their minimal form, and finally the namespace list
 *  itself truncates with an explicit directory-browse route surfaced by the renderer.
 *  Degradation depends only on the projection content, never on the emitted diff, so a stable
 *  registry state keeps emitting nothing. */
export function degradeProjectionToBudget(
  projection: ToolAnnouncementProjection,
  maxChars: number,
): ToolAnnouncementProjection {
  const budget = Math.max(1_024, maxChars - ANNOUNCEMENT_BUDGET_RESERVE_CHARS);
  let namespaces = projection.namespaces.map((namespace) => ({ ...namespace }));
  if (renderProjectedRepresentation(namespaces).length <= budget) return { namespaces, omittedNamespaces: 0 };

  namespaces = namespaces.map((namespace) => namespace.inline
    ? { ...namespace, rows: namespace.rows.map((row) => ({ name: row.name, description: '' })) }
    : namespace);
  if (renderProjectedRepresentation(namespaces).length <= budget) return { namespaces, omittedNamespaces: 0 };

  for (;;) {
    const candidates = namespaces
      .map((namespace, index) => ({ namespace, index }))
      .filter((entry) => entry.namespace.inline)
      .toSorted((a, b) =>
        b.namespace.rows.length - a.namespace.rows.length || compareToolNames(a.namespace.namespace, b.namespace.namespace));
    if (candidates.length === 0) break;
    const target = candidates[0]!;
    namespaces[target.index] = { ...target.namespace, inline: false };
    if (renderProjectedRepresentation(namespaces).length <= budget) return { namespaces, omittedNamespaces: 0 };
  }
  if (renderProjectedRepresentation(namespaces).length <= budget) return { namespaces, omittedNamespaces: 0 };

  namespaces = namespaces.map((namespace) => namespace.inline
    ? namespace
    : { ...namespace, summaryLine: `${namespace.namespace} (${namespace.rows.length} tools)` });
  if (renderProjectedRepresentation(namespaces).length <= budget) return { namespaces, omittedNamespaces: 0 };

  const kept: ToolAnnouncementNamespace[] = [];
  let size = 0;
  let omitted = 0;
  for (const namespace of namespaces) {
    const lineLength = namespace.inline
      ? namespace.rows.reduce((sum, row) => sum + row.name.length + 1, 0)
      : namespace.summaryLine.length + 1;
    if (kept.length > 0 && size + lineLength > budget) {
      omitted += 1;
      continue;
    }
    size += lineLength;
    kept.push(namespace);
  }
  return { namespaces: kept, omittedNamespaces: omitted };
}

export interface ToolAnnouncementDiff {
  readonly addedRows: readonly ToolAnnouncementEntry[];
  readonly removedNames: readonly string[];
  readonly addedNamespaces: readonly string[];
  readonly removedNamespaces: readonly string[];
  readonly omittedNamespaces: number;
}

/** Diffs the degraded projection against the folded announcement ledger with replace-by-namespace
 *  semantics: a namespace crossing the inline/summary boundary swaps representation without ever
 *  emitting individual removals for its members, `<tools_removed>` is reserved for rows that truly
 *  disappear (or become inactive/resident) while their namespace stays row-represented, and
 *  `<tool_namespaces_removed>` fires only when a collapsed namespace has no active loadable tools
 *  left. An identical projected state produces empty sets on every channel. */
export function diffToolAnnouncements(
  projection: ToolAnnouncementProjection,
  fold: ToolAnnouncementFold,
  isResident: (name: string) => boolean,
  resolveNamespace: (name: string) => string,
): ToolAnnouncementDiff {
  const projectedInlineNames = new Set<string>();
  const projectedSummaryLines = new Map<string, string>();
  const projectedNamespaces = new Set<string>();
  for (const namespace of projection.namespaces) {
    projectedNamespaces.add(namespace.namespace);
    if (namespace.inline) {
      for (const row of namespace.rows) projectedInlineNames.add(row.name);
    } else {
      projectedSummaryLines.set(namespace.namespace, namespace.summaryLine);
    }
  }
  const addedRows: ToolAnnouncementEntry[] = [];
  for (const namespace of projection.namespaces) {
    if (!namespace.inline) continue;
    for (const row of namespace.rows) {
      if (!fold.inlineNames.has(row.name)) addedRows.push(row);
    }
  }
  const addedNamespaces: string[] = [];
  for (const [namespace, line] of [...projectedSummaryLines.entries()].toSorted((a, b) => compareToolNames(a[0], b[0]))) {
    if (fold.namespaceLines.get(namespace) !== line) addedNamespaces.push(line);
  }
  const removedNames = [...fold.inlineNames]
    .filter((name) => {
      if (projectedInlineNames.has(name)) return false;
      if (isResident(name)) return false;
      if (projectedSummaryLines.has(resolveNamespace(name))) return false;
      return true;
    })
    .toSorted(compareToolNames);
  const removedNamespaces = [...fold.namespaceLines.keys()]
    .filter((namespace) => !projectedNamespaces.has(namespace))
    .toSorted(compareToolNames);
  return { addedRows, removedNames, addedNamespaces, removedNamespaces, omittedNamespaces: projection.omittedNamespaces };
}

export function renderLoadableToolsAnnouncement(
  added: readonly (string | ToolAnnouncementEntry)[],
  removed: readonly string[],
  omittedCount = 0,
): string {
  const sections: string[] = [];
  if (added.length > 0) {
    sections.push(`<tools_added>\n${added.map(renderToolAnnouncement).join('\n')}\n</tools_added>`);
  }
  if (removed.length > 0) {
    sections.push(`<tools_removed>\n${removed.join('\n')}\n</tools_removed>`);
  }
  if (omittedCount > 0) {
    sections.push(
      `(${omittedCount} additional deferred tools omitted due to prompt size cap; exact tool names remain loadable via ${SELECT_TOOLS_TOOL_NAME}.)`,
    );
  }
  sections.push(loadableToolsGuidance());
  return sections.join('\n\n');
}

/** Trims addition rows and namespace lines off the diff until the rendered fragment fits the
 *  final safety ceiling. Trimming is fold-safe: rows never emitted are never recorded by the
 *  ledger, so they naturally re-diff as additions at the next step, and removal lines are never
 *  trimmed because the model must not keep stale names. */
export function trimAnnouncementToBudget(diff: ToolAnnouncementDiff, maxChars: number): ToolAnnouncementDiff {
  const budget = Math.max(1_024, maxChars);
  let current = diff;
  for (;;) {
    if (renderNamespacedToolsAnnouncement(current).length <= budget) return current;
    if (current.addedRows.length > 0) {
      current = { ...current, addedRows: current.addedRows.slice(0, -1) };
      continue;
    }
    if (current.addedNamespaces.length > 0) {
      current = { ...current, addedNamespaces: current.addedNamespaces.slice(0, -1) };
      continue;
    }
    return current;
  }
}

export function renderNamespacedToolsAnnouncement(diff: ToolAnnouncementDiff): string {
  const sections: string[] = [];
  if (diff.addedRows.length > 0) {
    sections.push(`<tools_added>\n${diff.addedRows.map(renderToolAnnouncement).join('\n')}\n</tools_added>`);
  }
  if (diff.addedNamespaces.length > 0) {
    sections.push(`<tool_namespaces_added>\n${diff.addedNamespaces.join('\n')}\n</tool_namespaces_added>`);
  }
  if (diff.removedNamespaces.length > 0) {
    sections.push(`<tool_namespaces_removed>\n${diff.removedNamespaces.join('\n')}\n</tool_namespaces_removed>`);
  }
  if (diff.removedNames.length > 0) {
    sections.push(`<tools_removed>\n${diff.removedNames.join('\n')}\n</tools_removed>`);
  }
  if (diff.omittedNamespaces > 0) {
    sections.push(
      `(+${diff.omittedNamespaces} more namespaces active beyond the prompt budget — page the full namespace directory with ${SELECT_TOOLS_TOOL_NAME}({}).)`,
    );
  }
  sections.push(loadableToolsGuidance());
  return sections.join('\n\n');
}

function loadableToolsGuidance(): string {
  return (
    `Use the ${SELECT_TOOLS_TOOL_NAME} tool with exact names to load full tool definitions before calling them, ` +
      'with a query to search and load matching tools, or with a namespace to browse a collapsed group. ' +
      'Names listed as removed are no longer loadable — do not select them. ' +
      'Fold all announcements in this conversation in order to get the current list.'
  );
}

export function renderToolAnnouncement(entry: string | ToolAnnouncementEntry): string {
  if (typeof entry === 'string') return entry;
  const description = firstDescriptionSentence(entry.description);
  return description.length === 0 ? entry.name : `${entry.name} — ${description}`;
}

/** First whitespace-collapsed sentence of a tool description, capped at 100 UTF-16 code units
 *  with an ellipsis; shared by announcement rows and SelectTools search/browse rows. */
export function firstDescriptionSentence(description: string): string {
  const normalized = description.trim().replaceAll(/\s+/gu, ' ');
  const sentence = normalized.match(/^.*?[.!?。！？]/u)?.[0]?.trim() ?? normalized;
  if (sentence.length <= 100) return sentence;
  return `${sliceUtf16(sentence, 0, 99).trimEnd()}…`;
}
