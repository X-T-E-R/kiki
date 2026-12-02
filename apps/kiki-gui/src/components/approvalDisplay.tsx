/**
 * Shared structured display helpers for approval requests — reused by both the
 * pending `ApprovalCard` (`Interactions.tsx`) and the expandable resolved
 * `HistoryLine` (`ActivityHistory.tsx`) without circular imports.
 */

import { useState } from 'react';

import type { ApprovalBlock } from '@kiki/session-core/session';
import { buildHunks, type DiffHunk } from '@kiki/session-core/util';
import { useI18n } from '../i18n';
import { DiffCard } from './DiffCard';
import { PathText } from './PathText';

export type ApprovalTranslate = ReturnType<typeof useI18n>['t'];

export const APPROVAL_DETAIL_WELL =
  'mt-2 max-h-64 overflow-auto rounded-md bg-ink/[0.04] px-3 py-2 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-words text-ink';

export interface PlanReviewDisplay {
  readonly plan: string;
  readonly path?: string;
  readonly options?: readonly { readonly label: string; readonly description: string }[];
}

/** The `plan_review` display, or undefined for any other approval. */
export function planReviewFromDisplay(display: unknown): PlanReviewDisplay | undefined {
  if (typeof display !== 'object' || display === null) return undefined;
  const record = display as Record<string, unknown>;
  if (record['kind'] !== 'plan_review' || typeof record['plan'] !== 'string') return undefined;
  const options = Array.isArray(record['options'])
    ? record['options']
        .filter(
          (option): option is { label: string; description: string } =>
            typeof option === 'object' &&
            option !== null &&
            typeof (option as { label?: unknown }).label === 'string',
        )
        .map((option) => ({
          label: option.label,
          description: typeof option.description === 'string' ? option.description : '',
        }))
    : undefined;
  return {
    plan: record['plan'],
    path: typeof record['path'] === 'string' ? record['path'] : undefined,
    options,
  };
}

/**
 * GUI-local mirror of the `external_permission` display shape. The option set
 * is OPEN: agents may emit kinds beyond the four common ones, and every option
 * the agent offered must be rendered — the exact option id is what round-trips
 * back in `selected_option_id`.
 */
export interface ExternalPermissionOption {
  readonly id: string;
  readonly label: string;
  readonly kind: string;
  readonly changes?: readonly unknown[];
  readonly securityWarning?: string;
}

function warningStringFromEntry(entry: unknown): string | undefined {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return undefined;
  const record = entry as Record<string, unknown>;
  for (const key of ['agy.security.warning', 'security_warning', 'securityWarning', 'warning']) {
    const val = record[key];
    if (typeof val === 'string' && val.trim() !== '') return val.trim();
  }
  if (record['kind'] === 'security_warning' || record['type'] === 'security_warning') {
    const msg = record['message'] ?? record['text'];
    if (typeof msg === 'string' && msg.trim() !== '') return msg.trim();
  }
  return undefined;
}

function extractDetailOptionWarning(detail: unknown, optionId: string): string | undefined {
  if (typeof detail !== 'object' || detail === null || Array.isArray(detail)) return undefined;
  const record = detail as Record<string, unknown>;
  for (const mapKey of ['optionWarnings', 'securityWarnings', 'option_warnings', 'security_warnings']) {
    const map = record[mapKey];
    if (typeof map === 'object' && map !== null && !Array.isArray(map)) {
      const value = (map as Record<string, unknown>)[optionId];
      if (typeof value === 'string' && value.trim() !== '') return value.trim();
    }
  }
  return undefined;
}

export interface ExternalPermissionDisplay {
  readonly kind: 'external_permission';
  readonly summary: string;
  readonly detail?: unknown;
  readonly options: readonly ExternalPermissionOption[];
}

export type ExternalPermissionParse =
  | { readonly ok: true; readonly display: ExternalPermissionDisplay }
  | { readonly ok: false };

/**
 * Undefined when the payload is some other display kind; `{ok:false}` when it
 * claims `external_permission` but fails validation — the card must then fail
 * closed (cancel only), never default-approve.
 */
export function externalPermissionFromDisplay(display: unknown): ExternalPermissionParse | undefined {
  if (typeof display !== 'object' || display === null) return undefined;
  const record = display as Record<string, unknown>;
  if (record['kind'] !== 'external_permission') return undefined;
  const summary = record['summary'];
  const rawOptions = record['options'];
  if (typeof summary !== 'string' || summary === '' || !Array.isArray(rawOptions)) {
    return { ok: false };
  }
  const options: ExternalPermissionOption[] = [];
  for (const raw of rawOptions) {
    if (typeof raw !== 'object' || raw === null) return { ok: false };
    const option = raw as Record<string, unknown>;
    const id = option['id'];
    const label = option['label'];
    const kind = option['kind'];
    if (typeof id !== 'string' || id === '') return { ok: false };
    if (typeof label !== 'string' || label === '') return { ok: false };
    if (typeof kind !== 'string' || kind === '') return { ok: false };
    const rawChanges = option['changes'];
    if (rawChanges !== undefined && !Array.isArray(rawChanges)) return { ok: false };
    const optionMeta =
      typeof option['_meta'] === 'object' && option['_meta'] !== null && !Array.isArray(option['_meta'])
        ? (option['_meta'] as Record<string, unknown>)
        : undefined;
    let securityWarning =
      warningStringFromEntry(option) ??
      warningStringFromEntry(optionMeta) ??
      extractDetailOptionWarning(record['detail'], id);
    const changes: unknown[] = [];
    if (rawChanges !== undefined) {
      for (const entry of rawChanges) {
        const extracted = warningStringFromEntry(entry);
        if (extracted !== undefined && securityWarning === undefined) {
          securityWarning = extracted;
        } else if (extracted === undefined) {
          changes.push(entry);
        }
      }
    }
    options.push({
      id,
      label,
      kind,
      changes: rawChanges === undefined ? undefined : changes,
      ...(securityWarning !== undefined ? { securityWarning } : {}),
    });
  }
  if (options.length === 0) return { ok: false };
  return {
    ok: true,
    display: { kind: 'external_permission', summary, detail: record['detail'], options },
  };
}

export function formatApprovalJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return String(value);
  }
}

/** The file an approval acts on, read from the structured display. */
export interface ApprovalFile {
  /** `edit` / `write` read as an action word; any other operation keeps the tool's name. */
  readonly operation: 'edit' | 'write' | undefined;
  readonly path: string;
}

export function approvalFile(display: unknown): ApprovalFile | undefined {
  if (typeof display !== 'object' || display === null) return undefined;
  const d = display as { kind?: unknown; operation?: unknown; path?: unknown };
  if (typeof d.path !== 'string' || d.path === '') return undefined;
  if (d.kind === 'diff') return { operation: 'edit', path: d.path };
  if (d.kind !== 'file_io') return undefined;
  return { operation: d.operation === 'edit' || d.operation === 'write' ? d.operation : undefined, path: d.path };
}

export function approvalVerb(file: ApprovalFile, toolName: string, t: ApprovalTranslate): string {
  return file.operation === 'edit' ? t('ia.op.edit') : file.operation === 'write' ? t('ia.op.write') : toolName;
}

/**
 * The displayable detail for a request. Returns `{ label, text }`; when the
 * display payload has no recognizable command/path/summary, falls back to a
 * labeled raw-JSON dump (aionui's honest-degradation rule) rather than
 * inventing a title. Undefined when there is genuinely nothing to show.
 */
export function approvalDetail(
  block: ApprovalBlock,
  t: ApprovalTranslate,
): { label: string; text: string } | undefined {
  const display = block.request.tool_input_display;
  if (typeof display !== 'object' || display === null) return undefined;
  const kind = (display as { kind?: unknown }).kind;
  // plan_enter carries no payload fields — the card body renders the copy.
  if (kind === 'plan_enter') return undefined;
  if (kind === 'command') {
    const command = (display as { command?: string }).command;
    return command !== undefined && command !== ''
      ? { label: t('ia.detail.command'), text: command }
      : undefined;
  }
  // A file the title already names (ApprovalSubject) needs no second well
  // saying the same path; what changes in it is ApprovalChangePreview's.
  if (approvalFile(display) !== undefined) return undefined;
  if (kind === 'file_io') {
    const d = display as { operation?: string; path?: string };
    const text = `${d.operation ?? ''} ${d.path ?? ''}`.trim();
    return text !== '' ? { label: t('ia.detail.file'), text } : undefined;
  }
  if (kind === 'diff') {
    const path = (display as { path?: string }).path;
    return path !== undefined ? { label: t('ia.detail.file'), text: path } : undefined;
  }
  if (kind === 'url_fetch') {
    const url = (display as { url?: string }).url;
    return url !== undefined ? { label: t('ia.detail.url'), text: url } : undefined;
  }
  if (kind === 'search') {
    const d = display as { query?: string; scope?: string };
    const text = d.scope !== undefined ? `${d.query ?? ''} — ${d.scope}` : d.query;
    return text !== undefined && text !== '' ? { label: t('ia.detail.search'), text } : undefined;
  }
  if (kind === 'agent_call') {
    const d = display as { agent_name?: string; prompt?: string };
    const text = `${d.agent_name ?? ''}${d.prompt !== undefined ? ` — ${d.prompt}` : ''}`.trim();
    return text !== '' ? { label: t('ia.detail.subagent'), text } : undefined;
  }
  if (kind === 'skill_call') {
    const d = display as { skill_name?: string; args?: string };
    const text = `${d.skill_name ?? ''}${d.args !== undefined ? ` ${d.args}` : ''}`.trim();
    return text !== '' ? { label: t('ia.detail.skill'), text } : undefined;
  }
  if (kind === 'generic') {
    const summary = (display as { summary?: string }).summary;
    return summary !== undefined && summary !== ''
      ? { label: t('ia.detail.details'), text: summary }
      : undefined;
  }
  try {
    const json = JSON.stringify(display, null, 2);
    if (json === undefined || json === '{}') return undefined;
    return { label: t('ia.detail.details'), text: json };
  } catch {
    return undefined;
  }
}

/**
 * What an approval acts on, as one line: "Edit …/workshop/bench.md" for a
 * file — the path from the display, never parsed out of the server's English
 * description, cut so the file name stays whole — otherwise the tool and the
 * server's description. A flex row of its own: give it a width-bound parent.
 */
export function ApprovalSubject({ request }: { request: ApprovalBlock['request'] }) {
  const { t } = useI18n();
  const file = approvalFile(request.tool_input_display);
  if (file === undefined) return <span className="min-w-0 truncate">{request.tool_name} · {request.action}</span>;
  return (
    <span className="flex min-w-0 items-baseline gap-1">
      <span className="shrink-0">{approvalVerb(file, request.tool_name, t)}</span>
      <PathText path={file.path} />
    </span>
  );
}

/** What an edit or write approval would change, built from the display alone. */
export type ApprovalChange =
  | { readonly kind: 'diff'; readonly hunks: readonly DiffHunk[] }
  | { readonly kind: 'content'; readonly lines: readonly string[] };

const MAX_APPROVAL_DIFF_CHARS = 200_000;

/**
 * Cheap O(1) presence check for edit/write change text so collapsed resolved
 * approval rows avoid running `buildHunks` before the user opens them.
 */
export function hasApprovalChange(display: unknown): boolean {
  if (typeof display !== 'object' || display === null) return false;
  const d = display as { kind?: unknown; operation?: unknown; before?: unknown; after?: unknown; content?: unknown };
  if (d.kind === 'diff' || (d.kind === 'file_io' && d.operation === 'edit')) {
    return typeof d.before === 'string' && typeof d.after === 'string' && d.before !== d.after;
  }
  if (d.kind !== 'file_io' || d.operation !== 'write' || typeof d.content !== 'string') return false;
  if (typeof d.before === 'string') return d.before !== d.content;
  return d.content !== '';
}

/**
 * An edit's `before`/`after` (several replacements in one call arrive joined
 * by a `…` line, so each shows as its own run), a `diff` display, or a
 * write's `content`. Undefined when the display carries no text to show.
 */
export function approvalChange(display: unknown): ApprovalChange | undefined {
  if (typeof display !== 'object' || display === null) return undefined;
  const d = display as { kind?: unknown; operation?: unknown; before?: unknown; after?: unknown; content?: unknown };
  const diff = (before: string, after: string): ApprovalChange | undefined => {
    if (before.length + after.length > MAX_APPROVAL_DIFF_CHARS) {
      const preview = after.slice(0, 8_192).split('\n');
      if (preview.at(-1) === '') preview.pop();
      return preview.length === 0 ? undefined : { kind: 'content', lines: preview };
    }
    const hunks = buildHunks(before, after);
    return hunks.length === 0 ? undefined : { kind: 'diff', hunks };
  };
  if (d.kind === 'diff' || (d.kind === 'file_io' && d.operation === 'edit')) {
    return typeof d.before === 'string' && typeof d.after === 'string' ? diff(d.before, d.after) : undefined;
  }
  if (d.kind !== 'file_io' || d.operation !== 'write' || typeof d.content !== 'string') return undefined;
  // A write that also carries the old text is a rewrite: show what changes.
  if (typeof d.before === 'string') return diff(d.before, d.content);
  const lines = d.content.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.length === 0 ? undefined : { kind: 'content', lines };
}

const DIFF_FOLD_ROWS = 12;
const CONTENT_PREVIEW_LINES = 8;

/** The first `limit` rows of a diff, keeping the hunk boundaries. */
function firstDiffRows(hunks: readonly DiffHunk[], limit: number): DiffHunk[] {
  const rows: DiffHunk[] = [];
  let left = limit;
  for (const hunk of hunks) {
    if (left <= 0) break;
    rows.push(hunk.slice(0, left));
    left -= hunk.length;
  }
  return rows;
}

export function ApprovalChangePreview({ change }: { change: ApprovalChange }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const total = change.kind === 'diff'
    ? change.hunks.reduce((sum, hunk) => sum + hunk.length, 0)
    : change.lines.length;
  const limit = change.kind === 'diff' ? DIFF_FOLD_ROWS : CONTENT_PREVIEW_LINES;
  const folded = !expanded && total > limit;
  return (
    <div data-approval-change={change.kind} className="mt-2">
      {change.kind === 'diff' ? (
        // The old/new text carries no position in the file: no line numbers.
        <DiffCard hunks={folded ? firstDiffRows(change.hunks, limit) : change.hunks} numbered={false} surface="bg-ink/[0.04]" />
      ) : (
        <>
          <p data-approval-new-file className="text-[12px] font-normal text-ink-faint">{t('ia.write.newFile', { count: total })}</p>
          <pre className="mt-1 max-h-64 overflow-auto rounded-md bg-ink/[0.04] px-3 py-2 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-words text-ink">
            {(folded ? change.lines.slice(0, limit) : change.lines).join('\n')}
          </pre>
        </>
      )}
      {folded ? (
        <button
          type="button"
          data-approval-change-expand
          onClick={() => { setExpanded(true); }}
          className="mt-1 inline-flex min-h-7 items-center rounded-md px-1.5 -mx-1.5 text-[12px] font-normal text-ink-soft underline-offset-2 transition-colors hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-selected-ink pointer-coarse:min-h-10"
        >
          {t('ia.diff.expand', { count: total })}
        </button>
      ) : null}
    </div>
  );
}

/**
 * True when a resolved approval carries inspectable payload or decision detail
 * worth disclosing on click (command, file/diff, plan, external permission,
 * SSH target, saved rule, user feedback, or automatic reviewer metadata).
 * Bare approvals with zero extra detail stay non-expandable.
 */
export function hasApprovalInspectableDetails(block: ApprovalBlock): boolean {
  const resolution = block.resolution;
  if (resolution === undefined) return false;
  if (resolution.reviewer !== undefined) return true;
  if (resolution.feedback !== undefined && resolution.feedback.trim() !== '') return true;
  if (resolution.selectedLabel !== undefined && resolution.selectedLabel.trim() !== '') return true;
  if (block.request.ssh !== undefined) return true;
  if (block.request.approval_rule !== undefined && block.request.approval_rule.trim() !== '') return true;
  const display = block.request.tool_input_display;
  if (typeof display !== 'object' || display === null) return false;
  const record = display as Record<string, unknown>;
  const kind = record['kind'];
  if (kind === 'plan_enter') return false;
  if (kind === 'plan_review') return planReviewFromDisplay(display) !== undefined;
  if (kind === 'external_permission') return externalPermissionFromDisplay(display)?.ok === true;
  if (approvalFile(display) !== undefined || hasApprovalChange(display)) return true;
  if (kind === 'command') return typeof record['command'] === 'string' && record['command'] !== '';
  if (kind === 'file_io') {
    const op = typeof record['operation'] === 'string' ? record['operation'] : '';
    const path = typeof record['path'] === 'string' ? record['path'] : '';
    return `${op} ${path}`.trim() !== '';
  }
  if (kind === 'diff') return typeof record['path'] === 'string' && record['path'] !== '';
  if (kind === 'url_fetch') return typeof record['url'] === 'string' && record['url'] !== '';
  if (kind === 'search') {
    return (typeof record['query'] === 'string' && record['query'] !== '') ||
      (typeof record['scope'] === 'string' && record['scope'] !== '');
  }
  if (kind === 'agent_call') {
    const name = typeof record['agent_name'] === 'string' ? record['agent_name'] : '';
    const prompt = typeof record['prompt'] === 'string' ? ` — ${record['prompt']}` : '';
    return `${name}${prompt}`.trim() !== '';
  }
  if (kind === 'skill_call') {
    const name = typeof record['skill_name'] === 'string' ? record['skill_name'] : '';
    const args = typeof record['args'] === 'string' ? ` ${record['args']}` : '';
    return `${name}${args}`.trim() !== '';
  }
  if (kind === 'generic') return typeof record['summary'] === 'string' && record['summary'] !== '';
  return Object.keys(record).length > 0;
}
