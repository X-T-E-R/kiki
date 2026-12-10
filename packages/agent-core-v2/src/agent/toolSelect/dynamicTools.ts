import type { ContextMessage } from '#/agent/contextMemory/types';
import { capabilityDeltaParts, capabilitySourceMessage } from '#/agent/contextInjector/capabilityDelta';
import { wrapSystemReminder } from '#/agent/systemReminder/systemReminder';
import { sliceUtf16 } from '#/_base/text/utf16';

import { SELECT_TOOLS_TOOL_NAME, type ShapedToolHistory } from './toolSelect';

export const DYNAMIC_TOOL_SCHEMA_VARIANT = 'dynamic_tool_schema';

export const LOADABLE_TOOLS_VARIANT = 'loadable-tools';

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

const TOOLS_ADDED_BLOCK = /<tools_added>\n?([\s\S]*?)\n?<\/tools_added>/g;
const TOOLS_REMOVED_BLOCK = /<tools_removed>\n?([\s\S]*?)\n?<\/tools_removed>/g;

export function foldAnnouncedToolNames(history: readonly ContextMessage[]): Set<string> {
  const announced = new Set<string>();
  for (const message of history) {
    if (!isLoadableToolsAnnouncement(message)) continue;
    const text = message.content
      .map((part) => (part.type === 'text' ? part.text : ''))
      .join('');
    for (const name of matchToolNameBlocks(text, TOOLS_REMOVED_BLOCK)) {
      announced.delete(name);
    }
    for (const name of matchToolNameBlocks(text, TOOLS_ADDED_BLOCK)) {
      announced.add(name);
    }
  }
  return announced;
}

function matchToolNameBlocks(text: string, pattern: RegExp): string[] {
  const names: string[] = [];
  pattern.lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    const body = match[1] ?? '';
    for (const line of body.split('\n')) {
      const separator = line.indexOf(' — ');
      const name = (separator >= 0 ? line.slice(0, separator) : line).trim();
      if (name.length > 0) names.push(name);
    }
  }
  return names;
}

export const DEFERRED_TOOLS_ANNOUNCEMENT_LIMIT_ENV = 'KIKI_DEFERRED_TOOLS_ANNOUNCEMENT_LIMIT';
export const DEFAULT_DEFERRED_TOOLS_ANNOUNCEMENT_LIMIT = 256;
export const DEFERRED_TOOLS_ANNOUNCEMENT_MAX_CHARS_ENV = 'KIKI_DEFERRED_TOOLS_ANNOUNCEMENT_MAX_CHARS';
export const DEFAULT_DEFERRED_TOOLS_ANNOUNCEMENT_MAX_CHARS = 32_768;

function resolvePositiveAnnouncementLimit(envName: string, fallback: number): number {
  const raw = process.env[envName]?.trim();
  if (raw === undefined || raw.length === 0) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveDeferredToolsAnnouncementLimit(): number {
  return resolvePositiveAnnouncementLimit(
    DEFERRED_TOOLS_ANNOUNCEMENT_LIMIT_ENV,
    DEFAULT_DEFERRED_TOOLS_ANNOUNCEMENT_LIMIT,
  );
}

export function resolveDeferredToolsAnnouncementMaxChars(): number {
  return resolvePositiveAnnouncementLimit(
    DEFERRED_TOOLS_ANNOUNCEMENT_MAX_CHARS_ENV,
    DEFAULT_DEFERRED_TOOLS_ANNOUNCEMENT_MAX_CHARS,
  );
}

export function selectBoundedDeferredTools<T extends ToolAnnouncementEntry>(
  tools: readonly T[],
  announced: ReadonlySet<string>,
  maxTools: number = resolveDeferredToolsAnnouncementLimit(),
  maxChars: number = resolveDeferredToolsAnnouncementMaxChars(),
): { readonly selected: readonly T[]; readonly omitted: number } {
  if (tools.length === 0) return { selected: [], omitted: 0 };
  const safeMaxTools = Math.max(1, maxTools);
  const safeMaxChars = Math.max(256, maxChars);
  const ordered =
    announced.size === 0
      ? tools
      : [
          ...tools.filter((entry) => announced.has(entry.name)),
          ...tools.filter((entry) => !announced.has(entry.name)),
        ];
  const selected: T[] = [];
  let chars = 0;
  for (const entry of ordered) {
    if (selected.length >= safeMaxTools) break;
    const lineChars = renderToolAnnouncement(entry).length + 1;
    if (selected.length > 0 && chars + lineChars > safeMaxChars) break;
    selected.push(entry);
    chars += lineChars;
  }
  if (selected.length === tools.length) return { selected: tools, omitted: 0 };
  selected.sort((a, b) => compareToolNames(a.name, b.name));
  return { selected, omitted: tools.length - selected.length };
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
  sections.push(
    `Use the ${SELECT_TOOLS_TOOL_NAME} tool with exact names to load full tool definitions before calling them. ` +
      'Names listed as removed are no longer loadable — do not select them. ' +
      'Fold all announcements in this conversation in order to get the current list.',
  );
  return sections.join('\n\n');
}

function renderToolAnnouncement(entry: string | ToolAnnouncementEntry): string {
  if (typeof entry === 'string') return entry;
  const description = firstDescriptionSentence(entry.description);
  return description.length === 0 ? entry.name : `${entry.name} — ${description}`;
}

function firstDescriptionSentence(description: string): string {
  const normalized = description.trim().replaceAll(/\s+/gu, ' ');
  const sentence = normalized.match(/^.*?[.!?。！？]/u)?.[0]?.trim() ?? normalized;
  if (sentence.length <= 100) return sentence;
  return `${sliceUtf16(sentence, 0, 99).trimEnd()}…`;
}
