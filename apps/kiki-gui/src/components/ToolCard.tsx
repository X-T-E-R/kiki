/**
 * Tool step — one timeline line (glyph, verb, target, ±stats, duration,
 * status) that expands in place to its diff/input/output. No card frame:
 * the output wells are the only surface. Shell *commands* expand to a dark
 * island; everything else stays on paper.
 *
 * The memory tools are quieter still and render through `MemoryToolRow`.
 */

import { memo, useEffect, useMemo, useState, type ReactNode } from 'react';

import type { ToolInputDisplay } from '@kiki/protocol';
import type { I18nKey } from '@kiki/session-core/i18n';

import { enrichDownsampledToolMedia, extractToolOutputMedia, toolResultMedia, type MediaRef } from '@kiki/session-core/composer/media';
import { findToolCardRendererSlot, resolvePluginLocalizedText } from '@kiki/session-core';
import { isMemoryToolName, type ToolBlock } from '@kiki/session-core/session';
import { describeError, extractEditSource, diffStat } from '@kiki/session-core/util';
import { useI18n } from '../i18n';
import { usePhoneMode } from '../lib/layoutHooks';
import { lazyComponent } from '../lib/lazyComponent';
import { toolDisplayName } from '../lib/pluginCatalog';
import { ContentContinuation, DISPLAY_ROOTS, EDIT_ROOTS, frameContentSource, OUTPUT_ROOTS } from './ContentContinuation';
import { readMediaJobResult } from './media/mediaJobParser';
import { FilePathLink, MediaPartList } from './mediaParts';

const LazyDiffCard = lazyComponent(() => import('./DiffCard').then((m) => m.DiffCard));
const LazyMemoryToolRow = lazyComponent(() => import('./MemoryToolRow').then((m) => m.MemoryToolRow));
const LazyMediaJobView = lazyComponent(() => import('./media/MediaJobView').then((m) => m.MediaJobView));

if (import.meta.env.MODE === 'test') {
  await Promise.all([LazyDiffCard.preload(), LazyMemoryToolRow.preload(), LazyMediaJobView.preload()]);
}
import { PathText } from './PathText';
import { Icon, OutcomeMark, type IconName } from './icons';
import { usePluginGuiSlots } from './plugins/PluginComposerSlots';
import { PluginToolCardBody, resolvePluginToolTargetNode } from './plugins/PluginToolCardBody';
import { useTranscriptTarget } from './transcriptDetail';
import { ActivityRow, ActivityStats, type ActivityTone } from './timeline/ActivityRow';
import { useFindReveal } from './timeline/findReveal';
import {
  SEMANTIC_STATE_TONE,
  SemanticBody,
  SemanticDetailLine,
  SemanticJumpSlot,
  useSemanticContext,
} from './timeline/ToolSemanticParts';
import { describeTool, isTaskWaitMovedToBackground } from './toolSemantics';
import { extractExternalSubagentSnapshot, type ExternalSubagentSnapshot } from './externalSubagentInfo';
import { toolRecordCopy } from './toolRecordCopy';
import { LoadedToolText, ReadableToolText, recordText } from './timeline/LoadedToolText';
import { ToolRecordField } from './timeline/ToolRecordField';

type Translate = ReturnType<typeof useI18n>['t'];
type TranslatePlural = ReturnType<typeof useI18n>['tp'];

/** The engine's bridge for dynamically loaded tools (MCP, plugin, deferred). */
const CALL_TOOL_BRIDGE = 'CallTool';

/**
 * The tool a row should be labelled with. While the model streams a bridged
 * call, the frame is named `CallTool` and its argument text reads
 * `{"name":"plugin__x__y","arguments":{…}}`; the engine swaps in the real
 * name only once the call starts. Read the inner name as soon as it is
 * complete in the stream, so the row never flashes the bridge's name.
 * Undefined means the name has not streamed yet.
 */
export function resolvedToolName(block: Pick<ToolBlock, 'name' | 'argsText' | 'args'> & Partial<Pick<ToolBlock, 'toolCallId'>>): string | undefined {
  if (block.toolCallId?.startsWith('external:') || block.name !== CALL_TOOL_BRIDGE) return block.name;
  const fromArgs = typeof block.args === 'object' && block.args !== null
    ? (block.args as Record<string, unknown>)['name']
    : undefined;
  if (typeof fromArgs === 'string' && fromArgs !== '') return fromArgs;
  const match = /"name"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(block.argsText);
  return match?.[1];
}

/** The streamed `arguments` object text of a bridged call, without the envelope. */
function bridgedArgsText(text: string): string {
  const match = /"arguments"\s*:\s*/.exec(text);
  if (match === null) return '';
  const inner = text.slice(match.index + match[0].length).trimEnd();
  return inner.endsWith('}}') ? inner.slice(0, -1) : inner;
}

/** The bridged call's own arguments, for the summary and the input well. */
function bridgedArgs(block: ToolBlock): unknown {
  if (block.name !== CALL_TOOL_BRIDGE || typeof block.args !== 'object' || block.args === null) return block.args;
  return (block.args as Record<string, unknown>)['arguments'] ?? block.args;
}

function projectionDetail(detail: unknown): { diffs?: { path: string; before: string; after: string }[]; paths?: string[]; operation?: 'read' | 'edit' } | undefined {
  if (typeof detail !== 'object' || detail === null || Array.isArray(detail)) return undefined;
  const record = detail as Record<string, unknown>;
  if (Array.isArray(record['diffs'])) {
    const diffs = record['diffs'].flatMap((item) => {
      if (typeof item !== 'object' || item === null) return [];
      const entry = item as Record<string, unknown>;
      if (typeof entry['path'] !== 'string' || typeof entry['before'] !== 'string' || typeof entry['after'] !== 'string') return [];
      return [{ path: entry['path'], before: entry['before'], after: entry['after'] }];
    });
    if (diffs.length > 0) return { diffs };
  }
  if (Array.isArray(record['paths']) && record['paths'].length > 0 && record['paths'].every((item) => typeof item === 'string')) {
    const operation = record['operation'] === 'read' || record['operation'] === 'edit' ? record['operation'] : undefined;
    return { paths: record['paths'], operation };
  }
  return undefined;
}

function projectionVerb(detail: unknown): 'read' | 'edit' | undefined {
  const recovered = projectionDetail(detail);
  if (recovered?.diffs !== undefined) return 'edit';
  if (recovered?.operation === 'read' || recovered?.operation === 'edit') return recovered.operation;
  return undefined;
}

function externalActionLabel(block: ToolBlock, t: Translate): string {
  const display = block.display;
  if (display === undefined) return block.name;
  switch (display.kind) {
    case 'command':
      return t('tc.ext.run');
    case 'file_io':
      if (display.operation === 'read') return t('tc.ext.read');
      if (display.operation === 'write') return t('tc.ext.write');
      if (display.operation === 'edit') return t('tc.ext.edit');
      return t('tc.ext.search');
    case 'diff':
      return t('tc.ext.edit');
    case 'search':
      return t('tc.ext.search');
    case 'url_fetch':
      return t('tc.ext.fetch');
    case 'agent_call':
      return t('tc.ext.agent');
    case 'task':
    case 'task_stop':
      return t('tc.ext.task');
    case 'plan_review':
    case 'plan_enter':
      return t('tc.ext.plan');
    case 'external_permission':
      return t('tc.ext.permission');
    case 'generic': {
      const verb = projectionVerb(display.detail);
      if (verb === 'edit') return t('tc.ext.edit');
      if (verb === 'read') return t('tc.ext.read');
      return block.name;
    }
    default:
      return block.name;
  }
}

/**
 * Which drawn icon names a tool's KIND of action. Several tools share one
 * picture on purpose (Read and Glob both "look"; every write is the pencil):
 * the icon answers "what sort of thing happened", the label names the tool.
 */
export function toolIcon(block: ToolBlock): IconName {
  const display = block.display;
  if (display !== undefined) {
    switch (display.kind) {
      case 'command':
        return 'terminal';
      case 'file_io':
        return display.operation === 'read'
          ? 'read'
          : display.operation === 'write' || display.operation === 'edit'
            ? 'edit'
            : 'search';
      case 'diff':
      case 'plan_review':
        return 'edit';
      case 'search':
        return 'search';
      case 'url_fetch':
        return 'web';
      case 'agent_call':
        return 'agent';
      case 'skill_call':
        return 'skill';
      case 'todo_list':
        return 'plan';
      case 'task':
      case 'task_stop':
        return 'task';
      case 'plan_enter':
        return 'plan';
      case 'goal_start':
        return 'goal';
      case 'external_permission':
        return 'gate';
      case 'generic': {
        if (extractExternalSubagentSnapshot(block) !== undefined) return 'agent';
        const verb = projectionVerb(display.detail);
        if (verb === 'edit') return 'edit';
        if (verb === 'read') return 'read';
        break;
      }
    }
  }
  if (block.toolCallId.startsWith('external:')) {
    return extractExternalSubagentSnapshot(block) !== undefined ? 'agent' : 'tool';
  }
  const name = block.name.toLowerCase();
  if (name.includes('bash') || name.includes('shell') || name.includes('cmd')) return 'terminal';
  if (name.includes('read')) return 'read';
  if (name.includes('write') || name.includes('edit')) return 'edit';
  if (name.includes('grep') || name.includes('glob') || name.includes('search')) return 'search';
  if (name.includes('fetch') || name.includes('web')) return 'web';
  if (name.includes('task') || name.includes('agent')) return 'agent';
  if (name.includes('todo')) return 'plan';
  return 'tool';
}

/** The one-line "key argument" summary shown on the collapsed card. */
export function toolSummary(block: ToolBlock, t: Translate, tp: TranslatePlural): string {
  const display = block.display;
  if (display !== undefined) {
    const summary = displaySummary(display, t, tp);
    if (display.kind === 'generic' && summary.trim().toLowerCase() === block.name.trim().toLowerCase()) return '';
    return summary;
  }
  const fromArgs = argsSummary(block.args);
  if (fromArgs !== undefined) return fromArgs;
  if (block.argsText !== '') {
    return block.argsText.length > 90 ? `${block.argsText.slice(0, 90)}…` : block.argsText;
  }
  return block.description ?? '';
}

/**
 * A failed call's collapsed summary IS the failure (deepseek-harness's
 * errorSummary, Apache-2.0): the first line of the error output, shown in the
 * danger color without requiring expansion. undefined when no text is usable.
 */
/** The untruncated counterpart of toolErrorSummary, for hover tooltips. */
export function toolErrorFullText(block: ToolBlock): string | undefined {
  if (block.status !== 'error') return undefined;
  const external = externalOutput(block.output);
  const output = external === undefined ? block.output : external.text || external.rawOutput;
  // Only text or structured error payloads carry a readable failure.
  if (typeof output !== 'string' && (typeof output !== 'object' || output === null)) return undefined;
  return describeError(output);
}

/** The translated sentence for a failure the engine reported with a stable code. */
export function toolErrorCodeText(block: ToolBlock, t: Translate): string | undefined {
  if (block.errorCode === undefined) return undefined;
  const key = `tc.errorCode.${block.errorCode}` as I18nKey;
  const text = t(key);
  return text === key ? undefined : text;
}

export function toolErrorSummary(block: ToolBlock): string | undefined {
  const text = toolErrorFullText(block);
  if (text === undefined) return undefined;
  const line = (text.split('\n', 1)[0] ?? '').trim();
  return line === '' ? undefined : line;
}

function displaySummary(display: ToolInputDisplay, t: Translate, tp: TranslatePlural): string {
  switch (display.kind) {
    case 'command':
      return display.command;
    case 'file_io':
      return `${display.operation} ${display.path}`;
    case 'diff':
      return display.path;
    case 'search':
      return display.scope !== undefined ? `${display.query} — ${display.scope}` : display.query;
    case 'url_fetch':
      return display.url;
    case 'agent_call':
      return display.agent_name;
    case 'skill_call':
      return display.args !== undefined ? `${display.skill_name} ${display.args}` : display.skill_name;
    case 'todo_list':
      return tp('tc.todoItems', display.items.length);
    case 'task':
      return display.description;
    case 'task_stop':
      return display.task_description;
    case 'plan_review':
      return display.path !== undefined ? t('tc.planPath', { path: display.path }) : t('tc.plan');
    case 'plan_enter':
      return t('tc.planEnter');
    case 'goal_start':
      return display.objective;
    case 'external_permission':
      return display.summary;
    case 'generic':
      return display.summary;
  }
}

function argsSummary(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined;
  const record = args as Record<string, unknown>;
  for (const key of ['command', 'path', 'file_path', 'query', 'url', 'pattern', 'prompt']) {
    const value = record[key];
    if (typeof value === 'string' && value !== '') {
      return value.length > 110 ? `${value.slice(0, 110)}…` : value;
    }
  }
  return undefined;
}

function isShellCommandName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.includes('bash') || lower.includes('shell') || lower.includes('cmd');
}

function hasCommandSummary(block: ToolBlock, summary: string): boolean {
  if (block.display?.kind === 'command') return summary !== '';
  if (block.toolCallId.startsWith('external:') || !isShellCommandName(block.name) || typeof block.args !== 'object' || block.args === null) return false;
  const command = (block.args as Record<string, unknown>)['command'];
  return typeof command === 'string' && command !== '' && summary !== '';
}

/**
 * The outcome mark, only when there is an outcome worth marking. Success is
 * the common case and gets NO mark: a column of ticks is noise that trains the
 * eye to skip the column, and then a real failure in it gets skipped too.
 * A done row still announces itself to assistive tech through a visually
 * hidden label, so the silence is visual only.
 */
function StatusIcon({
  block,
  calmed = false,
  superseded = false,
}: {
  block: ToolBlock;
  calmed?: boolean;
  superseded?: boolean;
}) {
  const { t } = useI18n();
  if (calmed && block.status === 'error') {
    const title = toolErrorFullText(block) ?? t('transcript.failedAria');
    return (
      <span
        aria-label={t('transcript.failedAria')}
        title={title}
        className={superseded ? 'text-ink-faint' : 'text-danger/80'}
      >
        <Icon name="warning" size={12} />
      </span>
    );
  }
  const reasonText =
    block.status === 'stopped' && typeof block.output === 'string' && block.output.trim() !== ''
      ? block.output
      : block.status === 'stopped' ? t('transcript.stopped') : undefined;
  return (
    <OutcomeMark
      state={
        block.status === 'running' ? 'running'
          : block.status === 'error' ? 'failed'
            : block.status === 'stopped' ? 'stopped' : 'done'
      }
      labels={activityOutcomeLabels(t)}
      title={reasonText}
    />
  );
}

import {
  activityOutcomeLabels,
  DURATION_WORTH_SHOWING_MS,
} from './timeline/transcriptDeliveryContext';

export { activityOutcomeLabels, DURATION_WORTH_SHOWING_MS };

function CommandIsland({ command, cwd, output }: { command: string; cwd?: string; output?: ReactNode }) {
  return (
    <div className="overflow-hidden rounded-[10px] bg-shell">
      {cwd !== undefined && cwd !== '' ? (
        <div className="px-3 pt-2 font-mono text-[11px] leading-relaxed text-shell-ink-soft">{cwd}</div>
      ) : null}
      <div className="max-h-72 overflow-auto px-3 py-2 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-words text-shell-ink-strong">
        <span className="mr-1 text-shell-ink-soft select-none">$ </span>
        {command}
      </div>
      {output !== undefined ? (
        <div className="max-h-72 overflow-auto border-t border-shell-hairline px-3 py-2 font-mono text-[12px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] text-shell-ink">
          {output}
        </div>
      ) : null}
    </div>
  );
}

/** Output wells: one flat surface a tone off the page, no frame. Inside the
 * dark command island the well dissolves into the island itself. */
function wellClass(island: boolean, tone: 'plain' | 'danger' = 'plain'): string {
  if (island) {
    return `whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-[12px] leading-relaxed ${tone === 'danger' ? 'text-shell-danger' : ''}`;
  }
  return `max-h-72 overflow-auto rounded-md px-3 py-2 font-mono text-[12px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] ${
    tone === 'danger' ? 'bg-danger/[0.06] text-danger' : 'bg-panel text-ink'
  }`;
}

function externalOutput(output: unknown): { text?: string; rawInput?: unknown; rawOutput?: unknown; media?: readonly unknown[] } | undefined {
  if (typeof output !== 'object' || output === null || Array.isArray(output)) return undefined;
  const value = output as Record<string, unknown>;
  if (value['kind'] !== 'external_tool_output' || value['protocol'] !== 'acp-v1') return undefined;
  return { text: typeof value['text'] === 'string' ? value['text'] : undefined, rawInput: value['rawInput'], rawOutput: value['rawOutput'], media: Array.isArray(value['media']) ? value['media'] : undefined };
}

/**
 * A foreign engine's result, as the engine handed it over: the preserved body
 * when the window carried one and the artifacts it names.
 */
function ExternalOutput({ output, agentId, island = false }: { output: unknown; agentId: string; island?: boolean }) {
  const { locale } = useI18n();
  if (output === undefined || output === null) return null;
  const preserved = externalOutput(output);
  if (preserved === undefined) {
    return typeof output === 'string'
      ? <ReadableToolText text={output} className={wellClass(island)} />
      : <LoadedToolText text={recordText(output)} className={wellClass(island)} />;
  }
  const media = extractToolOutputMedia(preserved.media);
  return <div className="space-y-2">
    {preserved.text ? <LoadedToolText text={preserved.text} className={wellClass(island)} copy={island} /> : null}
    {media === undefined ? null : <MediaPartList media={media.media} agentId={agentId} />}
    <details>
      <summary className="text-[12px] text-ink-faint">{toolRecordCopy('artifact', locale)}</summary>
      <LoadedToolText text={recordText(output)} className={wellClass(island)} />
    </details>
  </div>;
}

/** The result well: engine content parts, canonical result media, or both. */
function OutputView({ output, media, args, note, agentId, outputPending = false, island = false, external = false, superseded = false }: {
  output: unknown;
  /** Canonical result media from the frame's own attachment references. */
  media?: readonly MediaRef[];
  args?: unknown;
  note?: string;
  agentId: string;
  outputPending?: boolean;
  island?: boolean;
  /** A foreign engine's payload: it carries its own body and artifacts. */
  external?: boolean;
  /** Superseded/historical failure tone downgrade for nested media job views. */
  superseded?: boolean;
}) {
  const { t } = useI18n();
  if (external) return <div data-tool-record-field="output"><ExternalOutput output={output} agentId={agentId} island={island} /></div>;
  // Engine media results (ReadMediaFile & friends) arrive as raw content-part
  // arrays; render their images as thumbnails instead of serialized JSON.
  const mediaOutput = output === undefined || output === null ? undefined : extractToolOutputMedia(output);
  // A result that carries both the reference and the part reports one file
  // twice; `toolResultMedia` folds them so the well draws each image once.
  const resultMedia = enrichDownsampledToolMedia(
    toolResultMedia(media, mediaOutput?.media, agentId, true, outputPending),
    { args, note },
  );
  const resultList = resultMedia.length > 0 ? <MediaPartList media={resultMedia} agentId={agentId} /> : null;
  if (mediaOutput !== undefined) {
    return (
      <div className="space-y-2">
        {mediaOutput.text !== '' ? (
          <ReadableToolText text={mediaOutput.text} className={wellClass(island)} />
        ) : null}
        {resultList}
      </div>
    );
  }
  // A body the window omitted still leaves its media known: the references
  // name the file, so show it beside whatever text survived.
  const body = outputBody(output, agentId, island, t, superseded);
  if (body === null) return resultList;
  if (resultList === null) return <>{body}</>;
  return (
    <div className="space-y-2">
      {body}
      {resultList}
    </div>
  );
}

/** The text/JSON reading of a result, with its media handled above. */
function outputBody(output: unknown, agentId: string, island: boolean, t: Translate, superseded = false): ReactNode {
  if (output === undefined || output === null) return null;
  // The media plugin's `generate` or `voice` result:
  // A short generation shows its files right here; a long one shows where it
  // got to, with the same honesty rules the management view uses. Drawn
  // before the string branch so a serialized job is never shown as raw JSON.
  const mediaResult = readMediaJobResult(output);
  if (mediaResult !== undefined) {
    return <LazyMediaJobView job={mediaResult.job} delivery={mediaResult.delivery} agentId={agentId} superseded={superseded} />;
  }
  if (typeof output === 'string') return <ReadableToolText text={output} className={wellClass(island)} />;
  if (typeof output === 'object') {
    const candidate = output as { kind?: unknown };
    if (candidate.kind === 'command_output') {
      const o = output as { exit_code: number; stdout?: string; stderr?: string };
      return (
        <div className="space-y-1">
          {o.stdout !== undefined && o.stdout !== '' ? (
            <ReadableToolText text={o.stdout} className={wellClass(island)} />
          ) : null}
          {o.stderr !== undefined && o.stderr !== '' ? (
            <ReadableToolText text={o.stderr} className={wellClass(island, 'danger')} />
          ) : null}
          <p className={`text-[12px] ${island ? 'text-shell-ink-soft' : 'text-ink-faint'}`}>{t('tc.exit', { code: o.exit_code })}</p>
        </div>
      );
    }
    if (candidate.kind === 'text') {
      const o = output as { text: string };
      return (
        <ReadableToolText text={o.text} className={wellClass(island)} />
      );
    }
    if (candidate.kind === 'error') {
      const o = output as { message: string };
      return (
        <ReadableToolText text={o.message} className={wellClass(island, 'danger')} />
      );
    }
    if (candidate.kind === 'file_content') {
      const o = output as { path: string; content: string };
      return (
        <ReadableToolText text={o.content} className={wellClass(island)} />
      );
    }
  }
  return <LoadedToolText copyLabel={t('tc.output')} text={recordText(output)} className={wellClass(island)} copy={island} />;
}

export const ToolCard = memo(function ToolCard({
  block: sourceBlock,
  agentId = 'main',
  agentNames,
  onOpenAgent,
  nested = false,
  calmed = false,
  superseded = false,
  calmedErrorSummary,
  defaultExpanded = false,
}: {
  block: ToolBlock;
  agentId?: string;
  /** subagentId → display name, so agentRef chips read as names, not ids. */
  agentNames?: ReadonlyMap<string, string>;
  onOpenAgent?: (agentId: string) => void;
  /** Rendered inside a folded read run's spine. */
  nested?: boolean;
  /** Render error rows with quiet paper-and-ink chrome instead of a red wash. */
  calmed?: boolean;
  /** Historical/superseded failure: mute the warning mark too. */
  superseded?: boolean;
  /** Optional humanized single-line summary for a calmed failure row. */
  calmedErrorSummary?: string;
  /** Start expanded by default (used when cross-thread comms are set to expanded mode). */
  defaultExpanded?: boolean;
}) {
  const { t, tp, time, locale } = useI18n();
  const phoneMode = usePhoneMode();
  const transcriptTarget = useTranscriptTarget();
  const { slots: pluginGuiSlots } = usePluginGuiSlots({
    sessionId: transcriptTarget?.sessionId,
  });
  const [expanded, setExpanded] = useState(defaultExpanded);
  useEffect(() => { setExpanded(defaultExpanded); }, [defaultExpanded]);
  useFindReveal(sourceBlock.id, expanded, setExpanded);
  // Preload the diff chunk as soon as a tool card opens so transitioning from
  // streaming args to a finalized Write/Edit diff never collapses to 0px while
  // waiting on the async module load.
  const [diffCardReady, setDiffCardReady] = useState(() => LazyDiffCard.isLoaded());
  useEffect(() => {
    if (!expanded || diffCardReady) return;
    let active = true;
    void LazyDiffCard.preload().then(() => {
      if (active) setDiffCardReady(true);
    });
    return () => { active = false; };
  }, [expanded, diffCardReady]);
  // A bridged call reads as the tool it calls, from the first streamed name
  // on; until that name has streamed the row says "Calling a tool".
  const external = sourceBlock.toolCallId.startsWith('external:');
  const bridged = !external && sourceBlock.name === CALL_TOOL_BRIDGE;
  const realName = resolvedToolName(sourceBlock);
  const block: ToolBlock = bridged
    ? { ...sourceBlock, name: realName ?? sourceBlock.name, args: bridgedArgs(sourceBlock), argsText: realName === undefined ? '' : bridgedArgsText(sourceBlock.argsText) }
    : sourceBlock;
  // Bounded bodies (a huge arg text, a huge output) arrive cut; the refs that
  // continue them belong to this frame, and the reading areas below ask only
  // for the field roots they actually show.
  const frameSource = frameContentSource(block);
  // Memory stays quieter than a tool step: one line with View / Undo instead of
  // this header and its input/output wells. Routed here so every mount agrees.
  const memoryRow = !external && isMemoryToolName(block.name);
  // A failure with a known code reads in the user's words; the engine's own
  // text stays in the tooltip.
  const codedError = block.status === 'error' ? toolErrorCodeText(block, t) : undefined;
  const errorSummary = codedError ?? toolErrorSummary(block);
  const engineError = toolErrorFullText(block);
  const errorTitle = codedError === undefined ? engineError ?? errorSummary
    : engineError === undefined ? codedError : `${codedError}

${engineError}`;
  const externalSubagent = useMemo(
    () => (external ? extractExternalSubagentSnapshot(block) : undefined),
    [external, block],
  );
  const summary = externalSubagent !== undefined
    ? [externalSubagent.role, externalSubagent.latestStep].filter(Boolean).join(' · ')
    : toolSummary(block, t, tp);
  const isCommand = block.display?.kind === 'command';
  const commandCwd = block.display?.kind === 'command' ? block.display.cwd : undefined;
  const keepCommandSummary = hasCommandSummary(block, summary);
  // File-carrying displays get a clickable path in the collapsed summary.
  const displayPath =
    block.display !== undefined &&
    (block.display.kind === 'file_io' || block.display.kind === 'diff')
      ? block.display.path
      : undefined;
  // Edit-style calls (Edit/MultiEdit/Write): hunks from display or args —
  // diffstat in the collapsed header, unified diff card in the detail view.
  const editSource = useMemo(
    () => extractEditSource(block.display, external ? undefined : block.args),
    [block.display, block.args, external],
  );
  const recoveredDiffs = useMemo(() => {
    const diffs = block.display?.kind === 'generic' ? projectionDetail(block.display.detail)?.diffs ?? [] : [];
    return diffs.flatMap((entry) => {
      const source = extractEditSource({ kind: 'diff', path: entry.path, before: entry.before, after: entry.after }, undefined);
      return source === undefined ? [] : [source];
    });
  }, [block.display]);
  const statSources = recoveredDiffs.length > 1 ? recoveredDiffs : editSource === undefined ? [] : [editSource];
  const hasInlineDiff = editSource !== undefined || recoveredDiffs.length > 0;
  const stat = statSources.length === 0 ? undefined : statSources
    .map((source) => diffStat(source.hunks))
    .reduce((acc, next) => ({ insertions: acc.insertions + next.insertions, deletions: acc.deletions + next.deletions }), { insertions: 0, deletions: 0 });
  // Built-in tools say what they did in their own terms (a thread, a task, a
  // history hit); the raw payload stays one disclosure away.
  const semanticContext = useSemanticContext();
  const semanticContextWithSession = useMemo(
    () => (transcriptTarget?.sessionId !== undefined
      ? { ...semanticContext, sessionId: transcriptTarget.sessionId }
      : semanticContext),
    [semanticContext, transcriptTarget?.sessionId],
  );
  const semantics = useMemo(
    () => (external || memoryRow || (bridged && realName === undefined) ? undefined : describeTool(block, semanticContextWithSession)),
    [external, memoryRow, bridged, realName, block, semanticContextWithSession],
  );
  const pluginToolSlot = useMemo(
    () => (memoryRow || semantics !== undefined || external || (bridged && realName === undefined)
      ? undefined
      : findToolCardRendererSlot(pluginGuiSlots, block.name)),
    [memoryRow, semantics, external, bridged, realName, pluginGuiSlots, block.name],
  );
  const pluginToolSources = useMemo(
    () => ({ args: block.args, result: block.output, display: block.display }),
    [block.args, block.output, block.display],
  );
  const pluginTarget = useMemo(
    () => (pluginToolSlot === undefined ? undefined : resolvePluginToolTargetNode(pluginToolSlot, pluginToolSources)),
    [pluginToolSlot, pluginToolSources],
  );

  if (memoryRow) return <LazyMemoryToolRow block={block} agentId={agentId} />;

  const movedToBackground = !external && isTaskWaitMovedToBackground(block);
  const effectiveStopped = block.status === 'stopped' && !movedToBackground;
  const effectiveStatusBlock: ToolBlock = movedToBackground && block.status === 'stopped'
    ? { ...block, status: 'done' }
    : block;

  const target = keepCommandSummary ? (
    <span className="font-mono">
      {summary}
      {commandCwd !== undefined && commandCwd !== '' ? <span className="text-ink-faint">{` · ${commandCwd}`}</span> : null}
    </span>
  ) : errorSummary !== undefined ? (
    calmed && calmedErrorSummary !== undefined ? (
      <span title={errorTitle} className={superseded ? 'text-ink-faint' : 'text-ink-soft'}>{calmedErrorSummary}</span>
    ) : (
      <span title={errorTitle} className={codedError === undefined ? 'font-mono' : undefined}>{errorSummary}</span>
    )
  ) : effectiveStopped ? (
    <span
      title={typeof block.output === 'string' && block.output.trim() !== '' ? block.output : t('transcript.stopped')}
    >
      {typeof block.output === 'string' && block.output.trim() !== ''
        ? `${t('transcript.stopped')} — ${block.output.split('\n', 1)[0]}`
        : t('transcript.stopped')}
    </span>
  ) : displayPath !== undefined ? (
    // The label already names the action (Read / Edit / Glob); the display's
    // operation word would say it a second time, so the path stands alone.
    // On phone viewports, Edit rows with inline diff hunks let the whole row
    // toggle the unified mobile DiffCard first instead of hijacking taps into
    // post-edit full-file preview (the expanded header still links the file).
    <span className="font-mono">
      {phoneMode && hasInlineDiff ? (
        <PathText path={displayPath} />
      ) : (
        <FilePathLink path={displayPath} className="inline-flex max-w-full min-w-0 align-bottom"><PathText path={displayPath} /></FilePathLink>
      )}
    </span>
  ) : block.progressText !== undefined && block.status === 'running' && (!external || summary === '') ? (
    <span className="text-ink-faint">{block.progressText}</span>
  ) : summary !== '' ? (
    <span className="font-mono">{summary}</span>
  ) : undefined;
  const label = 'mb-1 text-[12px] font-normal text-ink-faint';

  // Tone comes from the outcome, not the tool: a failure lights the whole
  // line, a stop washes it amber, success stays as quiet as a Read.
  const tone: ActivityTone =
    block.status === 'error' ? (calmed ? 'plain' : 'danger') : effectiveStopped ? 'warn' : 'plain';
  // Only a frame-measured duration is this tool's own; a turn-level fallback
  // is never passed off as runtime. An unknown duration leaves the column
  // empty in every state — a dash placeholder next to the outcome mark read
  // as two unexplained symbols.
  const frameDuration =
    block.durationMs !== undefined && block.durationSource === 'frame' ? block.durationMs : undefined;
  const durationMeta =
    block.status === 'running' || frameDuration === undefined
      ? undefined
      : (block.status === 'done' || movedToBackground) && frameDuration < DURATION_WORTH_SHOWING_MS
        ? undefined
        : time.formatDuration(frameDuration);
  const inputWell = <ToolRecordField block={block} agentId={agentId} field="input" />;
  const outputWell = <ToolRecordField block={block} agentId={agentId} field="output"><OutputView output={block.output} media={block.media} args={block.args} note={block.note} agentId={agentId} outputPending={block.outputPending} external={external} superseded={superseded} /></ToolRecordField>;

  if (semantics !== undefined) {
    // One skeleton for every built-in tool: the verb, what it acted on, the
    // outcome in the trailing column; failure, stop and progress read exactly
    // as they do on any other step.
    const settled = block.status === 'done' || movedToBackground;
    const semanticDetail = errorSummary !== undefined ? (
      calmed && calmedErrorSummary !== undefined ? (
        <span title={errorTitle} className={superseded ? 'text-ink-faint' : 'text-ink-soft'}>{calmedErrorSummary}</span>
      ) : (
        <span title={errorTitle}>{errorSummary}</span>
      )
    ) : effectiveStopped
      ? target
      : semantics.object === undefined && semantics.note === undefined && block.status === 'running' && block.progressText !== undefined
        ? <span className="text-ink-faint">{block.progressText}</span>
        : <SemanticDetailLine semantics={semantics} />;
    // One trailing fact column: the count, the outcome word, or (when the
    // tool states neither) the duration. Every semantic row keeps the same
    // mark, chevron and jump slots after it, so the column has one right edge.
    const count = settled ? semantics.count : undefined;
    const state = settled ? semantics.state : undefined;
    const fact = count === undefined && state === undefined ? durationMeta : (
      <span data-tool-fact className="font-sans tabular-nums">
        {count === undefined ? null : <span data-tool-count>{count}</span>}
        {count !== undefined && state !== undefined ? <span aria-hidden className="text-ink-faint">{' · '}</span> : null}
        {state === undefined ? null : <span data-tool-state className={SEMANTIC_STATE_TONE[state.tone]}>{state.text}</span>}
      </span>
    );
    return (
      <ActivityRow
        nested={nested}
        attrs={{ 'data-tool': true, 'data-tool-id': block.toolCallId, 'data-tool-semantic': block.name }}
        glyph={<Icon name={semantics.icon} />}
        tone={tone}
        label={<span title={block.name}>{semantics.verb}</span>}
        detail={semanticDetail}
        expanded={expanded}
        onToggle={() => { setExpanded((value) => !value); }}
        layout={block.name === 'AskUserQuestion' ? 'question' : undefined}
        meta={block.name === 'AskUserQuestion' ? <span className="inline-flex items-center gap-1">{fact}<StatusIcon block={effectiveStatusBlock} calmed={calmed} superseded={superseded} /></span> : fact}
        metaWidth="auto"
        status={block.name === 'AskUserQuestion' ? undefined : <StatusIcon block={effectiveStatusBlock} calmed={calmed} superseded={superseded} />}
        aside={block.name === 'AskUserQuestion' ? undefined : <SemanticJumpSlot link={semantics.link} onOpenAgent={onOpenAgent} />}
      >
      {expanded ? (
        <div className={nested ? undefined : 'ml-[8.5px] border-l border-hairline pl-[17.5px]'}>
          <SemanticBody
            semantics={semantics}
            onOpenAgent={onOpenAgent}
            error={block.status === 'error' ? errorTitle : undefined}
            raw={<>{inputWell}{outputWell}</>}
          />
          {/* The semantic body names the outcome; the fields behind it are
              still the frame's own, so their controls stay at its tail
              instead of hiding behind the raw disclosure. */}
          <div className="space-y-1 pt-1">
            <ContentContinuation
              source={frameSource}
              roots={EDIT_ROOTS}
              label={editSource === undefined ? t('tc.input') : t('tc.changes')}
            />
            <ContentContinuation
              source={frameSource}
              roots={OUTPUT_ROOTS}
              label={t('tc.output')}
              fallbackPrefixText={typeof block.output === 'string' ? block.output : undefined}
            />
          </div>
        </div>
      ) : undefined}
      </ActivityRow>
    );
  }

  return (
    <ActivityRow
      nested={nested}
      attrs={{
        'data-tool': true,
        'data-tool-id': block.toolCallId,
        'data-tool-name': block.name,
        ...(pluginToolSlot !== undefined ? { 'data-plugin-tool-renderer': `${pluginToolSlot.pluginId}:${pluginToolSlot.id}` } : undefined),
      }}
      glyph={<Icon name={toolIcon(block)} />}
      tone={tone}
      // Plugin and MCP tools read by their own name; the runtime id
      // (`plugin__<id>__<tool>`) stays available on hover.
      label={
        bridged && realName === undefined
          ? t('tc.callingTool')
          : pluginToolSlot !== undefined
            ? <span title={block.name}>{resolvePluginLocalizedText(pluginToolSlot.actionVerb, locale)}</span>
            : <span title={block.name}>{external ? (externalSubagent !== undefined ? t('tc.ext.agent') : externalActionLabel(block, t)) : toolDisplayName(block.name)}</span>
      }
      detail={errorSummary === undefined && !effectiveStopped && pluginTarget !== undefined ? pluginTarget : target}
      expanded={expanded}
      onToggle={() => { setExpanded((value) => !value); }}
      stats={
        stat !== undefined && (stat.insertions > 0 || stat.deletions > 0)
          ? <ActivityStats insertions={stat.insertions} deletions={stat.deletions} />
          : undefined
      }
      meta={durationMeta}
      status={<StatusIcon block={effectiveStatusBlock} calmed={calmed} superseded={superseded} />}
    >
      {expanded ? (
        // Expands in place under the line; no frame of its own — the wells
        // inside carry the only surface.
        <div className="space-y-2">
          {pluginToolSlot !== undefined ? (
            <PluginToolCardBody
              slot={pluginToolSlot}
              sources={pluginToolSources}
              rawFallback={<>{inputWell}{outputWell}</>}
            />
          ) : isCommand && block.display?.kind === 'command' ? (
            <>
              <CommandIsland
                command={block.display.command}
                cwd={block.display.cwd}
                output={
                  block.output !== undefined ? <OutputView output={block.output} media={block.media} args={block.args} note={block.note} agentId={agentId} outputPending={block.outputPending} island external={external} superseded={superseded} /> : undefined
                }
              />
              {/* Controls stay on paper under the island: the command line and
                  the output below it are the two bodies this card reads. */}
              <ContentContinuation source={frameSource} roots={DISPLAY_ROOTS} label={t('transcript.content.command')} />
              {block.output === undefined ? null : (
                <ContentContinuation
                source={frameSource}
                roots={OUTPUT_ROOTS}
                label={t('tc.output')}
                fallbackPrefixText={typeof block.output === 'string' ? block.output : undefined}
              />
              )}
            </>
          ) : (
            <>
              {externalSubagent !== undefined ? (
                <ExternalSubagentBody snapshot={externalSubagent} />
              ) : null}
              {block.description !== undefined ? (
                <p className="text-[13px] text-ink-soft">{block.description}</p>
              ) : null}
              {recoveredDiffs.length > 1 && diffCardReady ? (
                <div className="space-y-2">
                  {recoveredDiffs.map((source, index) => (
                    <div key={`${source.path ?? 'diff'}:${index}`}>
                      {source.path !== undefined ? (
                        <p className={label}>
                          <FilePathLink path={source.path} />
                        </p>
                      ) : null}
                      <LazyDiffCard hunks={source.hunks} />
                    </div>
                  ))}
                </div>
              ) : editSource !== undefined && diffCardReady ? (
                <div>
                  {/* Named in full even when it is the row's own path: the row
                      cuts a long directory to keep the file name. */}
                  {editSource.path !== undefined ? (
                    <p className={label}>
                      {t('tc.changes')}
                      <span className="font-mono font-normal break-all">
                        {' — '}
                        <FilePathLink path={editSource.path} />
                      </span>
                    </p>
                  ) : null}
                  <LazyDiffCard hunks={editSource.hunks} />
                  {/* The diff is built from this frame's display/args, so it is
                      those fields that continue the hunks shown. */}
                  <ContentContinuation
                    source={frameSource}
                    roots={EDIT_ROOTS}
                    label={t('tc.changes')}
                    className="mt-1"
                  />
                </div>
              ) : inputWell}
              {outputWell}
              {block.agentRefs !== undefined && block.agentRefs.length > 0 && onOpenAgent !== undefined ? (
                <div>
                  <p className={label}>{t('tc.spawnedAgents')}</p>
                  <div className="flex flex-wrap gap-1.5">
                    {block.agentRefs.map((ref) => (
                      <button
                        key={ref.agentId}
                        type="button"
                        onClick={() => { onOpenAgent(ref.agentId); }}
                        title={ref.agentId}
                        className="min-h-7 rounded-md px-3 text-[12px] text-ink-soft transition-colors hover:bg-ink/[0.04] hover:text-ink"
                      >
                        {t('tc.openSpawnedAgent', { name: agentNames?.get(ref.agentId) ?? ref.agentId })}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : undefined}
    </ActivityRow>
  );
});

function ExternalSubagentBody({ snapshot }: { readonly snapshot: ExternalSubagentSnapshot }) {
  return (
    <div data-external-subagent className="space-y-2 border-l-2 border-hairline pl-3 text-[13px] leading-5">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span data-external-subagent-role className="font-normal text-ink">{snapshot.role}</span>
        {snapshot.status !== undefined ? (
          <span className="text-[12px] leading-4 text-ink-faint">{snapshot.status}</span>
        ) : null}
      </div>
      {snapshot.prompt !== undefined ? (
        <p data-external-subagent-prompt className="max-w-[64ch] whitespace-pre-wrap break-words text-[12px] leading-relaxed text-ink-soft">
          {snapshot.prompt}
        </p>
      ) : null}
      {snapshot.latestStep !== undefined ? (
        <p data-external-subagent-step className="font-mono text-[12px] leading-4 text-ink-faint">
          {snapshot.latestStep}
        </p>
      ) : null}
      {snapshot.children.length > 1 ? (
        <ul data-external-subagent-children className="divide-y divide-hairline border-t border-hairline pt-1">
          {snapshot.children.map((child, index) => (
            <li key={child.id ?? `${child.role}:${index}`} className="py-1.5">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-normal text-ink">{child.role}</span>
                {child.status !== undefined ? <span className="text-[12px] leading-4 text-ink-faint">{child.status}</span> : null}
              </div>
              {child.latestStep !== undefined ? (
                <p className="mt-0.5 truncate font-mono text-[12px] leading-4 text-ink-faint">{child.latestStep}</p>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
