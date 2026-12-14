import { createHash } from 'node:crypto';
import { wrapSystemReminder } from '#/agent/systemReminder/systemReminder';
import {
  instructionHintKey,
  instructionKey,
  instructionRuntimeVersion,
  type AnalyzedInstructionCoverage,
  type DiscoveredChainAction,
  type InstructionAliasFile,
  type InstructionFile,
  type InstructionHint,
} from './instructionCoverage';

export const EXPLORE_TOTAL_MAX_BYTES = 8 * 1024;
export const EXPLORE_HINTS_MAX_BYTES = 2 * 1024;

export const FULL_REMINDER_HEADER =
  'Applicable directory instructions (complete current versions; apply within each stated directory scope):';
export const HINTS_ONLY_HEADER =
  'Undisclosed directory instructions (bounded discovery index; read full files with Read before making architectural decisions or edits):';
export const HINTS_SECTION_HEADER =
  'Undisclosed directory instructions (bounded discovery index; not yet disclosed in full):';

const HINT_STATUS = '尚未披露；在据此做架构判断或改动前用 Read 读全';
const SUMMARY_STATUS =
  '尚未披露；按祖先→子目录逐层用 Glob/Read 查阅各层 .kiki/AGENTS.md 与 AGENTS.md 后再做架构判断或改动';

export interface RenderableInstruction {
  readonly file: InstructionFile;
  readonly sourcePath: string;
  readonly content: string;
  readonly bytes: number;
  readonly pathClass: 'posix' | 'win32';
}

export interface ExploreChainInput {
  readonly targetRoot: string;
  readonly pathClass: 'posix' | 'win32';
  readonly actions: readonly DiscoveredChainAction<RenderableInstruction>[];
}

export interface PlannedExploreDisclosure {
  readonly fullFiles: readonly InstructionFile[];
  readonly aliasFiles: readonly InstructionAliasFile[];
  readonly blocks: readonly string[];
  readonly hints: readonly InstructionHint[];
  readonly hintsText: string;
}

interface DeferredExploreItem {
  readonly key: string;
  readonly targetRoot: string;
  readonly item: RenderableInstruction;
}

interface AcceptedExploreEntry {
  readonly key: string;
  readonly targetRoot: string;
  readonly item: RenderableInstruction;
  readonly kind: 'full' | 'alias';
  readonly canonicalSourcePath?: string;
  readonly blockText: string;
  readonly registeredVersion?: string;
  readonly batchAliasSourceVersion?: string;
}

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

export function escapePathData(value: string): string {
  return value
    .replaceAll('\0', '\\0')
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n')
    .replaceAll('\t', '\\t')
    .replaceAll('-->', '--\\>')
    .replaceAll(/<\/system-reminder>/gi, '<\\/system-reminder>');
}

export function formatFullBlock(item: RenderableInstruction): string {
  return `<!-- From: ${escapePathData(item.sourcePath)} -->\nHost: ${escapePathData(item.file.runtimeId)}; scope: ${escapePathData(item.file.scope)}\n${item.content}`;
}

export function formatAliasBlock(item: RenderableInstruction, canonicalSourcePath: string): string {
  return `<!-- From: ${escapePathData(item.sourcePath)} -->\nHost: ${escapePathData(item.file.runtimeId)}; scope: ${escapePathData(item.file.scope)}\n(Identical to ${escapePathData(canonicalSourcePath)} already in context above; overrides parent directory instructions within this scope.)`;
}

export function renderAgentsMdMessage(
  blocks: readonly string[],
  hintsText: string,
  extraNotes: readonly string[] = [],
): string {
  const parts: string[] = [];
  if (blocks.length > 0) {
    parts.push(`${FULL_REMINDER_HEADER}\n\n${blocks.join('\n\n')}`);
    if (hintsText.length > 0) {
      parts.push(`${HINTS_SECTION_HEADER}\n${hintsText}`);
    }
  } else if (hintsText.length > 0) {
    parts.push(`${HINTS_ONLY_HEADER}\n${hintsText}`);
  }
  for (const note of extraNotes) {
    if (note.length > 0) parts.push(note);
  }
  return parts.join('\n\n');
}

export function planExploreDisclosure(
  chains: readonly ExploreChainInput[],
  coverageByClass: ReadonlyMap<'posix' | 'win32', AnalyzedInstructionCoverage>,
  initialBatchFullByVersion: ReadonlyMap<string, string>,
  initialEmittedKeys: ReadonlySet<string>,
): PlannedExploreDisclosure {
  const chainCandidates: Array<{
    readonly targetRoot: string;
    readonly entries: Array<{
      readonly key: string;
      readonly action: DiscoveredChainAction<RenderableInstruction>;
    }>;
  }> = [];
  const mustHintMap = new Map<string, DeferredExploreItem>();
  const candidateKeys = new Set<string>();

  for (const chain of chains) {
    const coverage = coverageByClass.get(chain.pathClass);
    const entries: Array<{
      readonly key: string;
      readonly action: DiscoveredChainAction<RenderableInstruction>;
    }> = [];
    let prefixBroken = false;
    for (const action of chain.actions) {
      const key = instructionKey(action.item.file, action.item.pathClass);
      if (initialEmittedKeys.has(key)) continue;
      if (coverage?.hintsByKey.get(key)?.version === action.item.file.version) {
        prefixBroken = true;
        continue;
      }
      if (prefixBroken) {
        if (!candidateKeys.has(key) && !mustHintMap.has(key)) {
          mustHintMap.set(key, { key, targetRoot: chain.targetRoot, item: action.item });
        }
        continue;
      }
      mustHintMap.delete(key);
      candidateKeys.add(key);
      entries.push({ key, action });
    }
    if (entries.length > 0) {
      chainCandidates.push({ targetRoot: chain.targetRoot, entries });
    }
  }

  if (chainCandidates.length === 0 && mustHintMap.size === 0) {
    return { fullFiles: [], aliasFiles: [], blocks: [], hints: [], hintsText: '' };
  }

  if (mustHintMap.size === 0) {
    const allAccepted = buildAllAccepted(chainCandidates, initialBatchFullByVersion, initialEmittedKeys);
    const rendered = renderAgentsMdMessage(
      allAccepted.map((entry) => entry.blockText),
      '',
    );
    if (utf8Bytes(wrapSystemReminder(rendered)) <= EXPLORE_TOTAL_MAX_BYTES) {
      return toPlannedDisclosure(allAccepted, [], '');
    }
  }

  const accepted: AcceptedExploreEntry[] = [];
  const acceptedKeys = new Set<string>(initialEmittedKeys);
  const batchFullByVersion = new Map<string, string>(initialBatchFullByVersion);
  const deferredMap = new Map<string, DeferredExploreItem>(mustHintMap);

  for (const chain of chainCandidates) {
    let broken = false;
    for (const candidate of chain.entries) {
      if (acceptedKeys.has(candidate.key)) continue;
      if (broken) {
        if (!deferredMap.has(candidate.key)) {
          deferredMap.set(candidate.key, {
            key: candidate.key,
            targetRoot: chain.targetRoot,
            item: candidate.action.item,
          });
        }
        continue;
      }
      const entry = materializeAcceptedEntry(
        candidate.key,
        chain.targetRoot,
        candidate.action,
        batchFullByVersion,
      );
      const trialMessage = renderAgentsMdMessage(
        [...accepted.map((item) => item.blockText), entry.blockText],
        '',
      );
      if (utf8Bytes(wrapSystemReminder(trialMessage)) > EXPLORE_TOTAL_MAX_BYTES) {
        broken = true;
        if (!deferredMap.has(candidate.key)) {
          deferredMap.set(candidate.key, {
            key: candidate.key,
            targetRoot: chain.targetRoot,
            item: candidate.action.item,
          });
        }
        continue;
      }
      accepted.push(entry);
      acceptedKeys.add(entry.key);
      if (entry.registeredVersion !== undefined) {
        batchFullByVersion.set(entry.registeredVersion, entry.item.file.path);
      }
    }
  }

  const moveAcceptedToDeferred = (entry: AcceptedExploreEntry): void => {
    acceptedKeys.delete(entry.key);
    if (!deferredMap.has(entry.key)) {
      deferredMap.set(entry.key, {
        key: entry.key,
        targetRoot: entry.targetRoot,
        item: entry.item,
      });
    }
    if (entry.registeredVersion !== undefined) {
      batchFullByVersion.delete(entry.registeredVersion);
      for (let i = accepted.length - 1; i >= 0; i -= 1) {
        if (accepted[i]!.batchAliasSourceVersion === entry.registeredVersion) {
          const dependent = accepted.splice(i, 1)[0]!;
          moveAcceptedToDeferred(dependent);
        }
      }
    }
  };

  let renderedHints = renderBoundedHints([...deferredMap.values()], coverageByClass, accepted.length === 0);
  while (accepted.length > 0) {
    const combined = renderAgentsMdMessage(
      accepted.map((entry) => entry.blockText),
      renderedHints.text,
    );
    if (utf8Bytes(wrapSystemReminder(combined)) <= EXPLORE_TOTAL_MAX_BYTES) break;
    const popped = accepted.pop()!;
    moveAcceptedToDeferred(popped);
    renderedHints = renderBoundedHints([...deferredMap.values()], coverageByClass, accepted.length === 0);
  }

  return toPlannedDisclosure(accepted, renderedHints.hints, renderedHints.text);
}

function buildAllAccepted(
  chainCandidates: ReadonlyArray<{
    readonly targetRoot: string;
    readonly entries: ReadonlyArray<{
      readonly key: string;
      readonly action: DiscoveredChainAction<RenderableInstruction>;
    }>;
  }>,
  initialBatchFullByVersion: ReadonlyMap<string, string>,
  initialEmittedKeys: ReadonlySet<string>,
): AcceptedExploreEntry[] {
  const accepted: AcceptedExploreEntry[] = [];
  const seenKeys = new Set<string>(initialEmittedKeys);
  const batchFullByVersion = new Map<string, string>(initialBatchFullByVersion);
  for (const chain of chainCandidates) {
    for (const candidate of chain.entries) {
      if (seenKeys.has(candidate.key)) continue;
      const entry = materializeAcceptedEntry(
        candidate.key,
        chain.targetRoot,
        candidate.action,
        batchFullByVersion,
      );
      accepted.push(entry);
      seenKeys.add(entry.key);
      if (entry.registeredVersion !== undefined) {
        batchFullByVersion.set(entry.registeredVersion, entry.item.file.path);
      }
    }
  }
  return accepted;
}

function materializeAcceptedEntry(
  key: string,
  targetRoot: string,
  action: DiscoveredChainAction<RenderableInstruction>,
  batchFullByVersion: ReadonlyMap<string, string>,
): AcceptedExploreEntry {
  const rv = instructionRuntimeVersion(action.item.file);
  if (action.kind === 'full') {
    const batchSource = batchFullByVersion.get(rv);
    if (batchSource !== undefined) {
      return {
        key,
        targetRoot,
        item: action.item,
        kind: 'alias',
        canonicalSourcePath: batchSource,
        blockText: formatAliasBlock(action.item, batchSource),
        batchAliasSourceVersion: rv,
      };
    }
    return {
      key,
      targetRoot,
      item: action.item,
      kind: 'full',
      blockText: formatFullBlock(action.item),
      registeredVersion: rv,
    };
  }
  return {
    key,
    targetRoot,
    item: action.item,
    kind: 'alias',
    canonicalSourcePath: action.canonicalSourcePath,
    blockText: formatAliasBlock(action.item, action.canonicalSourcePath),
  };
}

function toPlannedDisclosure(
  accepted: readonly AcceptedExploreEntry[],
  hints: readonly InstructionHint[],
  hintsText: string,
): PlannedExploreDisclosure {
  const fullFiles: InstructionFile[] = [];
  const aliasFiles: InstructionAliasFile[] = [];
  const blocks: string[] = [];
  for (const entry of accepted) {
    if (entry.kind === 'full') {
      fullFiles.push(entry.item.file);
    } else {
      aliasFiles.push({
        ...entry.item.file,
        canonicalSourcePath: entry.canonicalSourcePath!,
      });
    }
    blocks.push(entry.blockText);
  }
  return { fullFiles, aliasFiles, blocks, hints, hintsText };
}

function renderBoundedHints(
  deferred: readonly DeferredExploreItem[],
  coverageByClass: ReadonlyMap<'posix' | 'win32', AnalyzedInstructionCoverage>,
  hintsOnly: boolean,
): { readonly text: string; readonly hints: readonly InstructionHint[] } {
  const visibleDeferred = deferred.filter((entry) => {
    const coverage = coverageByClass.get(entry.item.pathClass);
    return coverage?.hintsByKey.get(entry.key)?.version !== entry.item.file.version;
  });
  if (visibleDeferred.length === 0) return { text: '', hints: [] };

  const overhead = hintsOnly
    ? utf8Bytes(wrapSystemReminder(`${HINTS_ONLY_HEADER}\n`))
    : utf8Bytes(`${HINTS_SECTION_HEADER}\n`);
  const maxBodyBytes = Math.max(0, EXPLORE_HINTS_MAX_BYTES - overhead);
  if (maxBodyBytes === 0) return { text: '', hints: [] };

  const individualLines = visibleDeferred.map((entry) => formatFileHintLine(entry.item));
  const individualText = individualLines.join('\n');
  if (utf8Bytes(individualText) <= maxBodyBytes) {
    return {
      text: individualText,
      hints: visibleDeferred.map((entry) => ({
        kind: 'file',
        path: entry.item.file.path,
        scope: entry.item.file.scope,
        runtimeId: entry.item.file.runtimeId,
        version: entry.item.file.version,
        bytes: entry.item.bytes,
      })),
    };
  }

  return renderAggregatedRootHints(visibleDeferred, coverageByClass, maxBodyBytes);
}

function formatFileHintLine(item: RenderableInstruction): string {
  return `- Host: ${escapePathData(item.file.runtimeId)} | path: ${escapePathData(item.sourcePath)} | scope: ${escapePathData(item.file.scope)} | rev: ${item.file.version.slice(0, 12)} | size: ${item.bytes} bytes | status: ${HINT_STATUS}`;
}

interface RootGroup {
  readonly runtimeId: string;
  readonly pathClass: 'posix' | 'win32';
  readonly targetRoot: string;
  readonly items: DeferredExploreItem[];
  totalBytes: number;
}

function renderAggregatedRootHints(
  deferred: readonly DeferredExploreItem[],
  coverageByClass: ReadonlyMap<'posix' | 'win32', AnalyzedInstructionCoverage>,
  maxBodyBytes: number,
): { readonly text: string; readonly hints: readonly InstructionHint[] } {
  const groups = new Map<string, RootGroup>();
  for (const entry of deferred) {
    const normRoot =
      entry.item.pathClass === 'win32'
        ? entry.targetRoot.toLowerCase()
        : entry.targetRoot;
    const groupKey = `${entry.item.file.runtimeId}:${normRoot}`;
    let group = groups.get(groupKey);
    if (group === undefined) {
      group = {
        runtimeId: entry.item.file.runtimeId,
        pathClass: entry.item.pathClass,
        targetRoot: entry.targetRoot,
        items: [],
        totalBytes: 0,
      };
      groups.set(groupKey, group);
    }
    group.items.push(entry);
    group.totalBytes += entry.item.bytes;
  }

  const groupSummaries: Array<{
    readonly group: RootGroup;
    readonly hint: InstructionHint;
    readonly line: string;
  }> = [];
  for (const group of groups.values()) {
    const version = createHash('sha256')
      .update(
        group.items
          .map((entry) => `${entry.item.file.path}\0${entry.item.file.scope}\0${entry.item.file.version}`)
          .join('\n'),
      )
      .digest('hex');
    const hint: InstructionHint = {
      kind: 'summary',
      path: group.targetRoot,
      scope: group.targetRoot,
      runtimeId: group.runtimeId,
      version,
      omittedCount: group.items.length,
      targetRoot: group.targetRoot,
    };
    const coverage = coverageByClass.get(group.pathClass);
    const hintKey = instructionHintKey(hint, group.pathClass);
    if (coverage?.hintsByKey.get(hintKey)?.version === version) continue;
    const rawLine = formatRootSummaryLine(group, group.targetRoot);
    const line =
      utf8Bytes(rawLine) <= maxBodyBytes
        ? rawLine
        : formatRootSummaryLine(
            group,
            truncateUtf8(group.targetRoot, Math.max(16, maxBodyBytes - utf8Bytes(formatRootSummaryLine(group, '')))),
          );
    groupSummaries.push({ group, hint, line });
  }

  if (groupSummaries.length === 0) return { text: '', hints: [] };

  const lines: string[] = [];
  const hints: InstructionHint[] = [];
  for (let i = 0; i < groupSummaries.length; i += 1) {
    const summary = groupSummaries[i]!;
    const remainingGroups = groupSummaries.length - (i + 1);
    const remainingFiles = groupSummaries
      .slice(i + 1)
      .reduce((sum, entry) => sum + entry.group.items.length, 0);
    const overflowLine =
      remainingGroups > 0 ? formatOverflowTailLine(remainingGroups, remainingFiles) : undefined;
    const candidateLines = overflowLine === undefined ? [...lines, summary.line] : [...lines, summary.line, overflowLine];
    if (utf8Bytes(candidateLines.join('\n')) <= maxBodyBytes) {
      lines.push(summary.line);
      hints.push(summary.hint);
      continue;
    }
    const totalRemGroups = groupSummaries.length - i;
    const totalRemFiles = groupSummaries
      .slice(i)
      .reduce((sum, entry) => sum + entry.group.items.length, 0);
    const tail = formatOverflowTailLine(totalRemGroups, totalRemFiles);
    const withTail = [...lines, tail].join('\n');
    if (utf8Bytes(withTail) <= maxBodyBytes) {
      lines.push(tail);
    } else if (lines.length === 0) {
      lines.push(truncateUtf8(tail, maxBodyBytes));
    }
    break;
  }

  return { text: lines.join('\n'), hints };
}

function formatRootSummaryLine(group: RootGroup, displayRoot: string): string {
  return `- Host: ${escapePathData(group.runtimeId)} | root: ${escapePathData(displayRoot)} | omitted: ${group.items.length} file(s) | total_size: ${group.totalBytes} bytes | status: ${SUMMARY_STATUS}`;
}

function formatOverflowTailLine(remainingRoots: number, remainingFiles: number): string {
  return `- (+${remainingRoots} more root(s), ${remainingFiles} undisclosed file(s); ${SUMMARY_STATUS})`;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (utf8Bytes(text) <= maxBytes) return text;
  const ellipsis = '…';
  const target = Math.max(0, maxBytes - utf8Bytes(ellipsis));
  let out = '';
  let used = 0;
  for (const ch of text) {
    const chBytes = utf8Bytes(ch);
    if (used + chBytes > target) break;
    out += ch;
    used += chBytes;
  }
  return `${out}${ellipsis}`;
}
