/**
 * Approval strip — the inline decision element (one accent left rule, no tint). Hardened after aionui's
 * PermissionRequestPanel (https://github.com/AionUi/AionUi —
 * `packages/desktop/src/renderer/pages/conversation/Messages/components/
 * MessagePermission/PermissionRequestPanel.tsx` + `permissionOptions.ts`,
 * Apache-2.0), adapted to kiki's wire (decision + optional 'session' scope):
 *
 *   - options classify into intents: allow-once (accent solid), allow-always
 *     (the "remember for this session" scope), reject-once (outline). The
 *     wire has no reject-always; cancelled exists but is not user-facing here.
 *   - single-click submit with an in-flight double-click guard
 *     (respondingRef) and a stale-response epoch guard (a late-settling
 *     promise from a previous request instance never writes state);
 *   - after answering, the button row is replaced inline by the outcome
 *     status (and by the compact resolution line once the stream confirms);
 *   - when the request carries no displayable command, the detail block falls
 *     back to labeled raw JSON instead of a misleading pseudo-title.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { QueryClientContext } from '@tanstack/react-query';

import type { ApprovalDecision, PermissionMode, QuestionAnswer, QuestionItem } from '@kiki/protocol';

import type { ApprovalBlock, QuestionBlock } from '@kiki/session-core/session';
import { settingsCardRoute } from '@kiki/session-core/sessions';
import { buildHunks, plainInline, type DiffHunk } from '@kiki/session-core/util';
import { useI18n } from '../i18n';
import { PERMISSION_RULES_ROUTE, saveAllowRule } from '../lib/permissionRules';
import { pushToast } from '../lib/toasts';
import { useOptionalConnection } from '../state/connection';
import { reviewerLabel, reviewerTooltip } from './approvalReviewer';
import { ContentContinuation } from './ContentContinuation';
import { DiffCard } from './DiffCard';
import { DisclosureChevron, Icon } from './icons';
import { Markdown } from './Markdown';
import { HistoryLine } from './ActivityHistory';
import { PathText, splitPath } from './PathText';
import { SshApprovalCard } from './ssh/SshApprovalCard';
import { useContentContinuation, useTranscriptController, type ContentBodySource } from './transcriptDetail';

type ApprovalIntent = 'allow-once' | 'allow-always' | 'allow-rule' | 'reject-once';

/** What a plan review sends besides the decision (native ExitPlanMode and external `exit_plan_mode`). */
export interface PlanReviewResponse {
  readonly feedback?: string;
  /** `Revise` keeps planning with the note; `Reject and Exit` leaves plan mode. */
  readonly selectedLabel?: string;
}

interface PlanReviewDisplay {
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
    ? record['options'].filter((option): option is { label: string; description: string } =>
        typeof option === 'object' && option !== null && typeof (option as { label?: unknown }).label === 'string')
      .map((option) => ({ label: option.label, description: typeof option.description === 'string' ? option.description : '' }))
    : undefined;
  return { plan: record['plan'], path: typeof record['path'] === 'string' ? record['path'] : undefined, options };
}

/* Shared decision-strip styling for approvals and questions. The accent is
 * ONE left rule (the "needs you" mark) on a flat surface — no tint: the tray
 * around the strip is already the container, and a tinted card inside it was
 * a card inside a card. One flat detail well, a solid primary, a quiet
 * secondary. */
const STRIP_CLASS =
  'anim-enter border-l-2 border-accent py-2 pr-3 pl-3';
const DETAIL_WELL =
  'mt-2 max-h-64 overflow-auto rounded-md bg-ink/[0.04] px-3 py-2 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-words text-ink';
const PRIMARY_BUTTON =
  'inline-flex min-h-8 pointer-coarse:min-h-11 items-center rounded-md bg-accent px-3 text-[13px] font-normal text-primary-foreground transition-colors duration-[var(--kiki-motion-quick)] hover:bg-accent-deep disabled:opacity-60';
const SECONDARY_BUTTON =
  'inline-flex min-h-8 pointer-coarse:min-h-11 items-center rounded-md px-3 text-[13px] font-normal text-ink-soft transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.05] hover:text-ink disabled:opacity-60';
/** An action inside running text: ink, not accent (accent is "needs you"). */
const TEXT_ACTION =
  'inline-flex min-h-6 items-center rounded-sm font-normal text-ink underline underline-offset-2 decoration-ink-faint hover:decoration-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-selected-ink pointer-coarse:min-h-10';

/* ── External permission display (ACP harness, design §9) ──────────────── */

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
    const optionMeta = typeof option['_meta'] === 'object' && option['_meta'] !== null && !Array.isArray(option['_meta'])
      ? (option['_meta'] as Record<string, unknown>)
      : undefined;
    let securityWarning = warningStringFromEntry(option)
      ?? warningStringFromEntry(optionMeta)
      ?? extractDetailOptionWarning(record['detail'], id);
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

/** Reject-ish option kinds map to a rejected decision; everything else the
 * agent offered is an explicit user pick recorded as approved — the adapter
 * re-validates the exact id against the original request either way. */
function decisionForExternalKind(kind: string): ApprovalDecision {
  return kind.toLowerCase().includes('reject') ? 'rejected' : 'approved';
}

function externalKindLabel(kind: string, t: Translate): string {
  switch (kind) {
    case 'allow_once':
      return t('ia.external.kind.allowOnce');
    case 'allow_always':
      return t('ia.external.kind.allowAlways');
    case 'reject_once':
      return t('ia.external.kind.rejectOnce');
    case 'reject_always':
      return t('ia.external.kind.rejectAlways');
    default:
      return kind;
  }
}

function formatJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return String(value);
  }
}

function intentFor(decision: ApprovalDecision, scope: 'session' | undefined): ApprovalIntent {
  if (decision === 'approved') return scope === 'session' ? 'allow-always' : 'allow-once';
  return 'reject-once';
}

type Translate = ReturnType<typeof useI18n>['t'];

/**
 * The displayable detail for a request. Returns `{ label, text }`; when the
 * display payload has no recognizable command/path/summary, falls back to a
 * labeled raw-JSON dump (aionui's honest-degradation rule) rather than
 * inventing a title. Undefined when there is genuinely nothing to show.
 */
function approvalDetail(
  block: ApprovalBlock,
  t: Translate,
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

/* ── File approvals: what file, and what changes in it ─────────────────── */

/** The file an approval acts on, read from the structured display. */
interface ApprovalFile {
  /** `edit` / `write` read as an action word; any other operation keeps the tool's name. */
  readonly operation: 'edit' | 'write' | undefined;
  readonly path: string;
}

function approvalFile(display: unknown): ApprovalFile | undefined {
  if (typeof display !== 'object' || display === null) return undefined;
  const d = display as { kind?: unknown; operation?: unknown; path?: unknown };
  if (typeof d.path !== 'string' || d.path === '') return undefined;
  if (d.kind === 'diff') return { operation: 'edit', path: d.path };
  if (d.kind !== 'file_io') return undefined;
  return { operation: d.operation === 'edit' || d.operation === 'write' ? d.operation : undefined, path: d.path };
}

function approvalVerb(file: ApprovalFile, toolName: string, t: Translate): string {
  return file.operation === 'edit' ? t('ia.op.edit') : file.operation === 'write' ? t('ia.op.write') : toolName;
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
type ApprovalChange =
  | { readonly kind: 'diff'; readonly hunks: readonly DiffHunk[] }
  | { readonly kind: 'content'; readonly lines: readonly string[] };

/**
 * An edit's `before`/`after` (several replacements in one call arrive joined
 * by a `…` line, so each shows as its own run), a `diff` display, or a
 * write's `content`. Undefined when the display carries no text to show.
 */
const MAX_APPROVAL_DIFF_CHARS = 200_000;

function approvalChange(display: unknown): ApprovalChange | undefined {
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

function ApprovalChangePreview({ change }: { change: ApprovalChange }) {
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

/** Field roots of an interaction's request: where its display lives. */
const REQUEST_ROOTS: readonly string[] = ['request'];

/* ── Auto mode, explained once per device ──────────────────────────────── */

/**
 * Set once either action of the explanation (or a decision on the card that
 * carried it) has been taken on this device. Device-level, not per space:
 * the explanation is about the product, not about a home's data.
 */
const AUTO_EXPLAINED_KEY = 'kiki.firstRun.autoExplained';

function readAutoExplained(): boolean {
  try {
    return localStorage.getItem(AUTO_EXPLAINED_KEY) !== null;
  } catch {
    // No storage (private mode, a locked-down WebView): explain, and keep
    // the acknowledgement for this card only.
    return false;
  }
}

function writeAutoExplained(): void {
  try {
    localStorage.setItem(AUTO_EXPLAINED_KEY, '1');
  } catch {
    // Not persisted; the card still hides it for now.
  }
}

const NEAR_DEADLINE_MS = 10 * 60_000;

/** True when the request expires within ten minutes (and has a real deadline). */
export function deadlineIsNear(expiresAt: string, now: number = Date.now()): boolean {
  const at = new Date(expiresAt).getTime();
  if (Number.isNaN(at)) return false;
  const left = at - now;
  return left > 0 && left < NEAR_DEADLINE_MS;
}

/**
 * Pins the approval's decision block to the bottom of the tray's scroll box,
 * drawing a top hairline only while content above is still scrolled under it.
 */
function TrayDecisionFooter({ pinned, children }: { readonly pinned: boolean; readonly children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [overlaps, setOverlaps] = useState(false);

  const measure = useCallback(() => {
    const node = ref.current;
    const scroller = node?.closest<HTMLElement>('[data-tray-current]') ?? null;
    if (scroller === null) {
      setOverlaps(false);
      return;
    }
    const remaining = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
    setOverlaps(scroller.scrollHeight - scroller.clientHeight > 1 && remaining > 1);
  }, []);

  useEffect(() => {
    if (!pinned) return;
    const node = ref.current;
    const scroller = node?.closest<HTMLElement>('[data-tray-current]') ?? null;
    if (scroller === null) return;
    measure();
    scroller.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined;
    observer?.observe(scroller);
    if (scroller.firstElementChild !== null) observer?.observe(scroller.firstElementChild);
    return () => {
      scroller.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, [pinned, measure]);

  if (!pinned) return <>{children}</>;
  return (
    <div
      ref={ref}
      data-approval-decision-bar
      data-scrolled-under={overlaps || undefined}
      className={`sticky bottom-0 z-10 mt-2 bg-panel pt-2 pb-2 ${overlaps ? 'border-t border-hairline' : ''}`}
    >
      {children}
    </div>
  );
}

export function ApprovalCard({
  block,
  onResolve,
  originAgentName,
  showShortcutHints = false,
  permissionMode,
  onAskEveryStep,
  stickyDecisions = false,
}: {
  block: ApprovalBlock;
  onResolve: (decision: ApprovalDecision, scope?: 'session', selectedOptionId?: string, review?: PlanReviewResponse) => Promise<void>;
  /** Display name of the subagent that issued the request, when not main. */
  originAgentName?: string;
  /** y/n hints show on every pending card (focused or topmost visible wins). */
  showShortcutHints?: boolean;
  /**
   * The session's permission mode as the composer shows it. In `auto`, the
   * first approval this device sees explains why Kiki is asking at all.
   */
  permissionMode?: PermissionMode;
  /** Switches this session to asking at every step (the explanation's action). */
  onAskEveryStep?: () => void;
  /** True when rendered inside NeedsYouTray's bounded scroll area. */
  stickyDecisions?: boolean;
}) {
  const { t, time } = useI18n();
  const connection = useOptionalConnection();
  const queryClient = useContext(QueryClientContext);
  const navigate = useNavigate();
  const [forSession, setForSession] = useState(false);
  // "Always allow": the rule the server saved for this card, or a failed write.
  const [savedRule, setSavedRule] = useState<string | null>(null);
  const [ruleFailed, setRuleFailed] = useState(false);
  const [submitting, setSubmitting] = useState<ApprovalIntent | null>(null);
  const [submittingOptionId, setSubmittingOptionId] = useState<string | null>(null);
  const [answered, setAnswered] = useState<ApprovalDecision | null>(null);
  const [failed, setFailed] = useState(false);
  // "Reject with a note": the one-line note opens under the decisions.
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState('');
  const [autoExplained, setAutoExplained] = useState(readAutoExplained);
  const [autoManualPicked, setAutoManualPicked] = useState(false);
  const respondingRef = useRef(false);
  // Epoch guard: bumped whenever this card's request identity changes; async
  // completions compare against their captured epoch before touching state.
  const epochRef = useRef(0);
  const approvalId = block.request.approval_id;
  useEffect(() => {
    epochRef.current += 1;
    respondingRef.current = false;
    setSubmitting(null);
    setSubmittingOptionId(null);
    setAnswered(null);
    setFailed(false);
    setSavedRule(null);
    setRuleFailed(false);
    setNoteOpen(false);
    setNote('');
    setAutoManualPicked(false);
  }, [approvalId]);
  const display = block.request.tool_input_display;
  // A decided approval renders one resolution line; no diff to build.
  const pendingDecision = block.resolution === undefined;
  const change = useMemo(() => (pendingDecision ? approvalChange(display) : undefined), [pendingDecision, display]);
  // The transport bounds an interaction's text: a long edit's old/new text
  // or a write's content can arrive cut, and only the interaction's content
  // refs say so. A diff of two cut texts would show a change that is not the
  // one being approved, so the preview waits until the whole display has been
  // read (ContentContinuation below reads it and shows progress). Outside a
  // transcript-detail provider nothing can say the text is whole: no preview.
  const changeSource = useMemo<ContentBodySource | undefined>(
    () => (change === undefined ? undefined : { kind: 'interaction', id: approvalId }),
    [change, approvalId],
  );
  // The engine records an interaction in the wire of the agent that asked
  // (`interactionService` → the origin agent's dispatcher), so its refs live
  // in that agent's transcript, whichever view the card is shown in. No
  // origin means the provider's own agent.
  const ownerAgentId = block.originUnknown === true ? undefined : block.originAgentId;
  const { pending: cutRefs } = useContentContinuation(changeSource, REQUEST_ROOTS, ownerAgentId);
  const detailController = useTranscriptController();
  const changeWhole = detailController !== undefined && cutRefs.length === 0;
  useEffect(
    () => () => {
      epochRef.current += 1; // unmount: late completions become no-ops
    },
    [],
  );

  if (block.resolution !== undefined) {
    const { decision, reviewer } = block.resolution;
    const label =
      decision === 'approved'
        ? t('ia.resolution.approved')
        : decision === 'rejected'
          ? t('ia.resolution.rejected')
          : decision === 'cancelled'
            ? t('ia.resolution.cancelled')
            : decision === 'expired'
              ? t('ia.resolution.expired')
              : t('ia.resolution.resolvedElsewhere');
    // Same outcome rule as every timeline row: an approval that went through
    // is a plain fact with no mark; only a refusal is marked and tinted.
    const tone =
      decision === 'approved' || decision === 'resolved_elsewhere'
        ? 'text-ink-soft'
        : 'text-danger';
    return (
      <div
        data-approval-resolution={decision}
        className={`anim-enter flex min-h-7 items-center gap-2 text-[13px] ${tone}`}
      >
        {decision === 'approved' || decision === 'resolved_elsewhere' ? null : <Icon name="cross" />}
        <span className="font-normal" title={reviewer === undefined ? undefined : reviewerTooltip(reviewer, t)}>
          {reviewer === undefined ? label : reviewerLabel(decision, reviewer, t, label)}
        </span>
        <span className="truncate font-mono text-[12px] text-ink-faint">
          {block.request.tool_name} — {block.request.action}
        </span>
      </div>
    );
  }

  // SSH login / host-key requests answer through their own route (ssh/SshApprovalCard).
  if (block.request.ssh !== undefined) {
    return <SshApprovalCard block={block} ssh={block.request.ssh} originAgentName={originAgentName} />;
  }

  const planReview = planReviewFromDisplay(block.request.tool_input_display);
  if (planReview !== undefined) {
    return <PlanReviewCard key={approvalId} block={block} plan={planReview} originAgentName={originAgentName}
      showShortcutHints={showShortcutHints} onResolve={onResolve} />;
  }

  const external = externalPermissionFromDisplay(block.request.tool_input_display);
  const planEnter =
    external === undefined &&
    typeof block.request.tool_input_display === 'object' &&
    block.request.tool_input_display !== null &&
    (block.request.tool_input_display as { kind?: unknown }).kind === 'plan_enter';
  const detail = external === undefined ? approvalDetail(block, t) : undefined;
  const file = external === undefined ? approvalFile(display) : undefined;
  const filePath = file === undefined ? undefined : splitPath(file.path);
  // Auto mode is explained on the approval in front of the user, once per
  // device: the line stays until they act on it or decide this card.
  const explainAuto = permissionMode === 'auto' && !autoExplained && external === undefined && !planEnter;
  const acknowledgeAuto = () => {
    writeAutoExplained();
    setAutoExplained(true);
  };

  const submit = (decision: ApprovalDecision, selectedOptionId?: string, feedback?: string) => {
    // In-flight guard: drop double-clicks and clicks during submission.
    if (respondingRef.current || answered !== null) return;
    if (explainAuto) acknowledgeAuto();
    const scope = forSession ? ('session' as const) : undefined;
    const intent = intentFor(decision, scope);
    const epoch = epochRef.current;
    respondingRef.current = true;
    setSubmitting(intent);
    setSubmittingOptionId(selectedOptionId ?? (decision === 'cancelled' ? '__cancel' : null));
    setFailed(false);
    // A note rides the same `feedback` field the plan review sends; an empty
    // note is a plain rejection.
    void (feedback === undefined
      ? onResolve(decision, scope, selectedOptionId)
      : onResolve(decision, scope, selectedOptionId, { feedback }))
      .then(() => {
        if (epochRef.current !== epoch) return; // stale response — newer request owns the card
        setAnswered(decision);
      })
      .catch(() => {
        if (epochRef.current !== epoch) return;
        setFailed(true);
      })
      .finally(() => {
        if (epochRef.current !== epoch) return;
        respondingRef.current = false;
        setSubmitting(null);
        setSubmittingOptionId(null);
      });
  };

  // "Always allow": save the exact-call rule the engine offered as a
  // persistent allow rule first, then approve this one call. A failed write
  // approves nothing, so the user never gets a rule they did not see saved.
  const approvalRule = external === undefined && !planEnter && connection !== null
    ? block.request.approval_rule
    : undefined;
  const allowAlways = () => {
    if (approvalRule === undefined || connection === null) return;
    if (respondingRef.current || answered !== null) return;
    if (explainAuto) acknowledgeAuto();
    const epoch = epochRef.current;
    respondingRef.current = true;
    setSubmitting('allow-rule');
    setFailed(false);
    setRuleFailed(false);
    void saveAllowRule(connection.client, approvalRule)
      .then((config) => {
        queryClient?.setQueryData(['config'], config);
        if (epochRef.current !== epoch) return;
        setSavedRule(approvalRule);
        pushToast({
          tone: 'success',
          text: t('ia.alwaysAllow.saved', { rule: approvalRule }),
          retry: { label: t('ia.alwaysAllow.manage'), run: () => { void navigate(PERMISSION_RULES_ROUTE); } },
        });
        return onResolve('approved').then(() => {
          if (epochRef.current === epoch) setAnswered('approved');
        }, () => {
          if (epochRef.current === epoch) setFailed(true);
        });
      }, () => {
        if (epochRef.current === epoch) setRuleFailed(true);
      })
      .finally(() => {
        if (epochRef.current !== epoch) return;
        respondingRef.current = false;
        setSubmitting(null);
      });
  };

  const rejectWithNote = () => {
    const feedback = note.trim();
    submit('rejected', undefined, feedback === '' ? undefined : feedback);
  };

  const cancelButton = (
    <button
      type="button"
      disabled={submittingOptionId !== null}
      onClick={() => { submit('cancelled'); }}
      className={SECONDARY_BUTTON}
    >
      {submittingOptionId === '__cancel' ? t('ia.external.cancelling') : t('ia.external.cancel')}
    </button>
  );
  const sendFailed = failed ? (
    <p role="alert" className="mt-2 text-[12px] text-danger">
      {t('ia.sendFailed')}
    </p>
  ) : null;

  return (
    <div
      data-approval-id={approvalId}
      className={stickyDecisions ? 'anim-enter border-l-2 border-accent pt-2 pr-3 pl-3' : STRIP_CLASS}
    >
      {/* Provenance line: what kind of decision, who asked, time left. */}
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[12px]">
        <span className="font-normal text-accent-ink">
          {external === undefined
            ? planEnter
              ? t('ia.planEnter.title')
              : t('ia.approvalNeeded')
            : t('ia.external.title')}
        </span>
        {external !== undefined ? (
          <span className="text-ink-faint">· {t('ia.external.badge')}</span>
        ) : null}
        {originAgentName !== undefined ? (
          <span className="text-ink-faint">· {t('ia.fromSubagent', { name: originAgentName })}</span>
        ) : null}
        {/* A far-off deadline is noise; it only matters once it is close. */}
        {deadlineIsNear(block.request.expires_at) ? (
          <span className="ml-auto text-ink-faint tabular-nums">
            {time.timeUntil(block.request.expires_at)}
          </span>
        ) : null}
      </div>
      {explainAuto && answered === null ? (
        <div
          data-auto-explain
          className="mt-1.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 rounded-md bg-ink/[0.03] px-2 py-1.5 text-[11px] leading-snug text-ink-soft"
        >
          <span className="min-w-0 flex-1">{t('firstRun.auto.explain')}</span>
          <span className="flex shrink-0 items-center gap-2 whitespace-nowrap">
            {onAskEveryStep !== undefined ? (
              <button
                type="button"
                data-auto-explain-manual
                onClick={() => { acknowledgeAuto(); setAutoManualPicked(true); onAskEveryStep(); }}
                className={TEXT_ACTION}
              >
                {t('firstRun.auto.manual')}
              </button>
            ) : null}
            <button type="button" data-auto-explain-ok onClick={acknowledgeAuto} className={TEXT_ACTION}>
              {t('firstRun.auto.ok')}
            </button>
          </span>
        </div>
      ) : autoManualPicked && answered === null ? (
        <div
          data-auto-explain-future
          className="mt-1.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 rounded-md bg-ink/[0.03] px-2 py-1.5 text-[11px] leading-snug text-ink-soft"
        >
          <span className="min-w-0 flex-1">{t('firstRun.auto.future')}</span>
          <Link to={settingsCardRoute('permissions', 'st-card-permission-defaults')} className={`${TEXT_ACTION} shrink-0 whitespace-nowrap`}>
            {t('st.title')}
          </Link>
        </div>
      ) : null}
      {/* What: the file and the action on it, or the tool and its action;
          then the exact command/target or the change itself. */}
      {file !== undefined ? (
        // The whole path, wrapped anywhere: where the file is can be the very
        // reason Kiki is asking, so the card never cuts it. The file name
        // reads stronger than its directory.
        <p className="mt-1 min-w-0 text-[14px] leading-snug text-ink">
          <span className={file.operation === undefined ? 'font-mono text-[13px] font-normal' : 'font-normal'}>
            {approvalVerb(file, block.request.tool_name, t)}
          </span>{' '}
          <span data-approval-path className="font-mono text-[13px] break-all">
            <span className="text-ink-soft">{filePath?.dir}</span>
            <span className="font-normal">{filePath?.name}</span>
          </span>
        </p>
      ) : (
        <p className="mt-1 min-w-0 text-[14px] leading-snug text-ink">
          <span className="font-mono text-[13px] font-normal">{block.request.tool_name}</span>
          <span className="text-ink-soft"> · {block.request.action}</span>
        </p>
      )}
      {change !== undefined && changeWhole ? <ApprovalChangePreview key={approvalId} change={change} /> : null}
      {change !== undefined && !changeWhole && detailController !== undefined ? (
        <ContentContinuation source={changeSource} roots={REQUEST_ROOTS} label={t('tc.changes')} callerAgentId={ownerAgentId} className="mt-2" />
      ) : null}
      {planEnter ? (
        <p className="mt-1 text-[13px] leading-relaxed text-ink-soft">
          {t('ia.planEnter.body')}
        </p>
      ) : null}
      {detail !== undefined ? (
        <pre
          aria-label={detail.label}
          title={detail.label}
          className={DETAIL_WELL}
        >
          {detail.label === t('ia.detail.command') ? (
            <span className="text-ink-faint select-none">$ </span>
          ) : null}
          {detail.text}
        </pre>
      ) : null}

      {external?.ok === true ? (
        <div className="mt-1.5">
          <p className="text-[13px] text-ink">{external.display.summary}</p>
          {external.display.detail !== undefined ? (
            <pre className={DETAIL_WELL}>
              {typeof external.display.detail === 'string'
                ? external.display.detail
                : formatJson(external.display.detail)}
            </pre>
          ) : null}
        </div>
      ) : null}

      {answered === null ? (
        external === undefined ? (
          <TrayDecisionFooter pinned={stickyDecisions}>
            <div className={`${stickyDecisions ? '' : 'mt-2 '}flex flex-wrap items-center gap-x-2 ${noteOpen ? 'gap-y-1.5' : 'gap-y-2'}`} aria-busy={submitting !== null}>
              <button
                type="button"
                disabled={submitting !== null}
                onClick={() => { submit('approved'); }}
                className={PRIMARY_BUTTON}
              >
                {submitting === 'allow-once' || submitting === 'allow-always'
                  ? t('ia.approving')
                  : t('ia.approve')}{' '}
                {showShortcutHints ? (
                  <kbd className="ml-1 rounded-[4px] bg-primary-foreground/20 px-1 font-mono text-[11px] font-normal pointer-coarse:hidden">y</kbd>
                ) : null}
              </button>
              {approvalRule !== undefined ? (
                // On a phone the three decisions keep the first row; this one
                // follows them.
                <button
                  type="button"
                  data-approval-always-allow
                  disabled={submitting !== null}
                  onClick={allowAlways}
                  title={t('ia.alwaysAllow.title', { rule: approvalRule })}
                  className={`${SECONDARY_BUTTON} max-sm:order-1 ${noteOpen ? 'max-sm:hidden' : ''}`}
                >
                  {submitting === 'allow-rule'
                    ? savedRule === null ? t('ia.alwaysAllow.saving') : t('ia.approving')
                    : t('ia.alwaysAllow')}
                </button>
              ) : null}
              <button
                type="button"
                disabled={submitting !== null}
                onClick={() => { submit('rejected'); }}
                className={SECONDARY_BUTTON}
              >
                {submitting === 'reject-once' && !noteOpen ? t('ia.rejecting') : t('ia.reject')}{' '}
                {showShortcutHints ? (
                  <kbd className="ml-1 rounded-[4px] bg-ink/[0.07] px-1 font-mono text-[11px] text-ink-soft pointer-coarse:hidden">n</kbd>
                ) : null}
              </button>
              <button
                type="button"
                data-approval-reject-note
                aria-expanded={noteOpen}
                disabled={submitting !== null}
                onClick={() => { setNoteOpen((open) => !open); }}
                className={SECONDARY_BUTTON}
              >
                {t('ia.rejectWithNote')}
              </button>
              {/* Its own row on a phone, under the three decisions. */}
              <label className={`ml-1 flex min-h-8 pointer-coarse:min-h-10 cursor-pointer items-center gap-1.5 text-[12px] text-ink-soft max-sm:order-2 max-sm:ml-0 max-sm:basis-full ${noteOpen ? 'max-sm:hidden' : ''}`}>
                <input
                  type="checkbox"
                  checked={forSession}
                  disabled={submitting !== null}
                  onChange={(event) => { setForSession(event.target.checked); }}
                  className="h-3.5 w-3.5 pointer-coarse:h-4 pointer-coarse:w-4 accent-[var(--color-selected-ink)]"
                />
                {t('ia.remember', { tool: block.request.tool_name })}
              </label>
            </div>
            {noteOpen ? (
              <div data-approval-note-row className="mt-2 flex items-center gap-2">
                <input
                  data-approval-note
                  // Opened by the user's own tap on "Reject with a note", so
                  // taking focus (and with it a phone's keyboard) is what they
                  // asked for.
                  autoFocus
                  value={note}
                  disabled={submitting !== null}
                  aria-label={t('ia.rejectNote.placeholder')}
                  placeholder={t('ia.rejectNote.placeholder')}
                  onChange={(event) => { setNote(event.target.value); }}
                  onKeyDown={(event) => {
                    // Enter that commits an IME candidate is not a send.
                    if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
                    event.preventDefault();
                    rejectWithNote();
                  }}
                  className="min-h-8 w-full min-w-0 flex-1 rounded-md border border-hairline bg-paper px-3 text-[13px] text-ink outline-none placeholder:text-ink-faint focus:border-selected-ink disabled:opacity-60 pointer-coarse:min-h-10"
                />
                <button
                  type="button"
                  data-approval-reject-send
                  disabled={submitting !== null}
                  onClick={rejectWithNote}
                  className={`${SECONDARY_BUTTON} shrink-0 hover:text-danger`}
                >
                  {submitting === 'reject-once' ? t('ia.rejecting') : t('ia.rejectNote.send')}
                </button>
              </div>
            ) : null}
            {ruleFailed ? (
              <p role="alert" className="mt-2 text-[12px] text-danger">
                {t('ia.alwaysAllow.failed')}
              </p>
            ) : null}
            {savedRule !== null ? <SavedRuleNote rule={savedRule} /> : null}
            {sendFailed}
          </TrayDecisionFooter>
        ) : external.ok ? (
          <TrayDecisionFooter pinned={stickyDecisions}>
            <div
              className={`${stickyDecisions ? '' : 'mt-2 '}space-y-1`}
              role="radiogroup"
              aria-busy={submittingOptionId !== null}
            >
              {external.display.options.map((option) => (
                <ExternalOptionButton
                  key={option.id}
                  option={option}
                  busy={submittingOptionId !== null}
                  submitting={submittingOptionId === option.id}
                  onPick={() => { submit(decisionForExternalKind(option.kind), option.id); }}
                />
              ))}
            </div>
            <div className="mt-2">{cancelButton}</div>
            {sendFailed}
          </TrayDecisionFooter>
        ) : (
          /* Fail closed: the payload claims external_permission but does not
             validate — no option may be picked, cancel stays available. */
          <TrayDecisionFooter pinned={stickyDecisions}>
            <p role="alert" className={`${stickyDecisions ? '' : 'mt-2 '}text-[13px] text-danger`}>
              {t('ia.external.unknownShape')}
            </p>
            <div className="mt-2">{cancelButton}</div>
            {sendFailed}
          </TrayDecisionFooter>
        )
      ) : (
        <p
          role="status"
          className={`mt-2 flex items-center gap-1.5 text-[13px] font-normal ${stickyDecisions ? 'pb-2 ' : ''}${
            answered === 'approved' || answered === 'cancelled' ? 'text-ink-soft' : 'text-danger'
          }`}
        >
          {answered === 'approved' || answered === 'cancelled' ? null : <Icon name="cross" />}
          {answered === 'approved'
            ? t('ia.resolution.approved')
            : answered === 'cancelled'
              ? t('ia.resolution.cancelled')
              : t('ia.resolution.rejected')}
        </p>
      )}
      {answered !== null && savedRule !== null ? <SavedRuleNote rule={savedRule} /> : null}
    </div>
  );
}

/**
 * Plan review — the same strip as any approval, shaped for a plan: the plan
 * reads as Markdown in a bounded well, alternatives (when the agent offered
 * them) are a pick-one list, and the note travels with Revise. Serves native
 * ExitPlanMode and an external engine's `exit_plan_mode` alike: both resolve
 * through the one approval route with `feedback` + `selected_label`.
 */
function PlanReviewCard({
  block,
  plan,
  originAgentName,
  showShortcutHints,
  onResolve,
}: {
  block: ApprovalBlock;
  plan: PlanReviewDisplay;
  originAgentName?: string;
  showShortcutHints: boolean;
  onResolve: (decision: ApprovalDecision, scope?: 'session', selectedOptionId?: string, review?: PlanReviewResponse) => Promise<void>;
}) {
  const { t, time } = useI18n();
  const options = plan.options !== undefined && plan.options.length >= 2 ? plan.options : undefined;
  const [choice, setChoice] = useState<string | undefined>(options?.[0]?.label);
  const [note, setNote] = useState('');
  const [sending, setSending] = useState<'approve' | 'revise' | 'exit' | null>(null);
  const [answered, setAnswered] = useState<'approve' | 'revise' | 'exit' | null>(null);
  const [failed, setFailed] = useState(false);
  const noteId = `plan-note-${block.request.approval_id}`;
  const trimmed = note.trim();

  const send = (action: 'approve' | 'revise' | 'exit') => {
    if (sending !== null || answered !== null) return;
    setSending(action);
    setFailed(false);
    const review: PlanReviewResponse = action === 'approve'
      ? { selectedLabel: choice }
      : { selectedLabel: action === 'revise' ? 'Revise' : 'Reject and Exit', ...(trimmed === '' ? {} : { feedback: trimmed }) };
    void onResolve(action === 'approve' ? 'approved' : 'rejected', undefined, undefined, review)
      .then(() => { setAnswered(action); }, () => { setFailed(true); })
      .finally(() => { setSending(null); });
  };

  return (
    <div data-approval-id={block.request.approval_id} data-plan-review className={STRIP_CLASS}>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[12px]">
        <span className="font-normal text-accent-ink">{t('ia.plan.title')}</span>
        {originAgentName !== undefined ? <span className="text-ink-faint">· {t('ia.fromSubagent', { name: originAgentName })}</span> : null}
        {plan.path !== undefined ? <span className="min-w-0 truncate font-mono text-[11.5px] text-ink-faint" title={plan.path}>· {plan.path}</span> : null}
        {deadlineIsNear(block.request.expires_at) ? (
          <span className="ml-auto text-ink-faint tabular-nums">{time.timeUntil(block.request.expires_at)}</span>
        ) : null}
      </div>
      <div data-plan-body tabIndex={0} aria-label={t('ia.plan.bodyLabel')}
        className="mt-2 max-h-64 overflow-y-auto rounded-md bg-ink/[0.03] px-3 py-2 text-[13.5px] leading-relaxed text-ink outline-none focus-visible:ring-2 focus-visible:ring-selected-ink/40">
        <Markdown text={plan.plan} mode="static" />
      </div>
      {answered === null ? (
        <>
          {options !== undefined ? (
            <fieldset className="mt-2 space-y-1" disabled={sending !== null}>
              <legend className="mb-1 text-[12px] font-normal text-ink-soft">{t('ia.plan.choose')}</legend>
              {options.map((option, index) => {
                const optionId = `plan-choice-${block.request.approval_id}-${index}`;
                return (
                  <div
                    key={option.label}
                    data-plan-option={option.label}
                    onClick={(event) => {
                      if (sending !== null) return;
                      if ((event.target as Element | null)?.closest('a, input, label') !== null) return;
                      setChoice(option.label);
                    }}
                    className={`flex min-h-9 cursor-pointer items-start gap-2 rounded-md px-3 py-1.5 transition-colors ${choice === option.label ? 'bg-selected-ink/[0.07]' : 'hover:bg-ink/[0.04]'}`}
                  >
                    <input
                      id={optionId}
                      type="radio"
                      name={`plan-choice-${block.request.approval_id}`}
                      checked={choice === option.label}
                      onChange={() => { setChoice(option.label); }}
                      className="mt-1 h-3.5 w-3.5 accent-[var(--color-selected-ink)]"
                    />
                    <span className="min-w-0 flex-1">
                      <label htmlFor={optionId} className="block cursor-pointer text-[13px] font-normal text-ink">
                        <Markdown text={option.label} mode="static" variant="inline" nonInteractiveLinks />
                      </label>
                      {option.description !== '' ? (
                        <span className="block text-[12px] leading-snug text-ink-soft">
                          <Markdown text={option.description} mode="static" variant="inline" />
                        </span>
                      ) : null}
                    </span>
                  </div>
                );
              })}
            </fieldset>
          ) : null}
          <label htmlFor={noteId} className="mt-2 block text-[12px] font-normal text-ink-soft">{t('ia.plan.note')}</label>
          <textarea id={noteId} data-plan-note rows={2} value={note} disabled={sending !== null}
            onChange={(event) => { setNote(event.target.value); }} placeholder={t('ia.plan.notePlaceholder')}
            className="mt-1 w-full resize-y rounded-md border border-hairline bg-paper px-3 py-1.5 text-[13px] leading-snug text-ink outline-none placeholder:text-ink-faint focus:border-selected-ink disabled:opacity-60" />
          <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-2" aria-busy={sending !== null}>
            <button type="button" data-plan-approve disabled={sending !== null} onClick={() => { send('approve'); }} className={PRIMARY_BUTTON}>
              {sending === 'approve' ? t('ia.approving') : options !== undefined && choice !== undefined ? t('ia.plan.approveChoice', { option: choice }) : t('ia.plan.approve')}
              {showShortcutHints ? <kbd className="ml-1.5 rounded-[4px] bg-primary-foreground/20 px-1 font-mono text-[11px] font-normal pointer-coarse:hidden">y</kbd> : null}
            </button>
            <button type="button" data-plan-revise disabled={sending !== null || trimmed === ''} title={trimmed === '' ? t('ia.plan.reviseNeedsNote') : undefined}
              onClick={() => { send('revise'); }} className={SECONDARY_BUTTON}>
              {sending === 'revise' ? t('ia.sending') : t('ia.plan.revise')}
            </button>
            <button type="button" data-plan-exit disabled={sending !== null} onClick={() => { send('exit'); }}
              className={`${SECONDARY_BUTTON} hover:text-danger`}>
              {sending === 'exit' ? t('ia.rejecting') : t('ia.plan.rejectExit')}
            </button>
          </div>
          {failed ? <p role="alert" className="mt-2 text-[12px] text-danger">{t('ia.sendFailed')}</p> : null}
        </>
      ) : (
        <p role="status" data-plan-answered={answered}
          className={`mt-2 flex items-center gap-1.5 text-[13px] font-normal ${answered === 'exit' ? 'text-danger' : 'text-ink-soft'}`}>
          {answered === 'exit' ? <Icon name="cross" /> : null}
          {t(answered === 'approve' ? 'ia.plan.sentApproved' : answered === 'revise' ? 'ia.plan.sentRevise' : 'ia.plan.sentExit')}
        </p>
      )}
    </div>
  );
}

/** What "always allow" saved and where it can be removed again. */
function SavedRuleNote({ rule }: { rule: string }) {
  const { t } = useI18n();
  return (
    <p data-approval-rule-saved className="mt-1.5 flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-[12px] text-ink-soft">
      <span>{t('ia.alwaysAllow.savedShort')}</span>
      <code className="min-w-0 truncate font-mono text-[11.5px] text-ink">{rule}</code>
      <span aria-hidden className="text-ink-faint">·</span>
      <Link
        to={PERMISSION_RULES_ROUTE}
        className="rounded-sm text-accent-ink underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-selected-ink"
      >
        {t('ia.alwaysAllow.undoHint')}
      </Link>
    </p>
  );
}

/**
 * One external permission option: semantic kind marker + agent-supplied label
 * + kind chip, with an expandable "what this grants" block for
 * `_meta.permission.changes[]`. Single click submits the exact option id.
 */
function ExternalOptionButton({
  option,
  busy,
  submitting,
  onPick,
}: {
  option: ExternalPermissionOption;
  busy: boolean;
  submitting: boolean;
  onPick: () => void;
}) {
  const { t, tp } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const lowered = option.kind.toLowerCase();
  const tone = lowered.startsWith('allow')
    ? { icon: 'check' as const, marker: 'text-success', chip: 'text-success' }
    : lowered.startsWith('reject')
      ? { icon: 'cross' as const, marker: 'text-danger', chip: 'text-danger' }
      : { icon: 'dash' as const, marker: 'text-ink-faint', chip: 'text-ink-faint' };
  const changes = option.changes ?? [];
  const kindLabel = externalKindLabel(option.kind, t);
  return (
    <div
      className={`rounded-md transition-colors duration-[var(--kiki-motion-quick)] ${
        submitting ? 'bg-paper shadow-[var(--kiki-sheet-shadow)]' : 'hover:bg-ink/[0.04]'
      }`}
    >
      <button
        type="button"
        role="radio"
        aria-checked={submitting}
        disabled={busy}
        onClick={onPick}
        className="flex min-h-9 w-full items-center gap-2 px-3 py-1.5 text-left disabled:opacity-60"
      >
        <Icon name={tone.icon} className={`h-3.5 w-3.5 ${tone.marker}`} />
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-normal text-ink">
            {submitting ? t('ia.sending') : option.label}
          </span>
        </span>
        {/* The kind reads as a quiet tag; skip it when the agent's own label
            already says the same thing. */}
        {kindLabel.toLowerCase() === option.label.toLowerCase() ? null : (
          <span className={`shrink-0 text-[12px] ${tone.chip}`}>{kindLabel}</span>
        )}
      </button>
      {option.securityWarning !== undefined ? (
        <p
          role="note"
          data-external-option-warning={option.id}
          className="flex items-start gap-1.5 px-3 pb-1.5 pl-[34px] text-[12px] leading-snug text-amber-ink"
        >
          <Icon name="warning" size={12} className="mt-0.5 shrink-0 text-amber-rule" />
          <span className="min-w-0 break-words">
            <span className="sr-only">{t('ia.external.securityWarning')}: </span>
            {option.securityWarning}
          </span>
        </p>
      ) : null}
      {changes.length > 0 ? (
        <div className="px-3 pb-1.5 pl-[34px]">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => { setExpanded((prev) => !prev); }}
            className="inline-flex min-h-6 items-center gap-1 text-[12px] font-normal text-ink-faint transition-colors hover:text-ink"
          >
            {tp('ia.external.changes', changes.length)}
            <DisclosureChevron open={expanded} />
          </button>
          {expanded ? (
            <pre className="mt-1 max-h-64 overflow-auto rounded-md bg-paper px-3 py-1.5 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-ink-soft">
              {changes.map((change) => formatJson(change)).join('\n')}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Question card (AskUserQuestion) — every item behaves as a multi-select
 * (single-choice questions simply submit one checked option), and the "Other"
 * free-text input is always present: zero options plus a note is a valid
 * answer, and options can be combined with a note.
 */

export interface QuestionItemAnswer {
  optionIds: string[];
  otherText: string;
}

export function questionAllowsOther(item: QuestionItem): boolean {
  return item.allow_other !== false;
}

export function isQuestionItemAnswered(item: QuestionItem, selection: QuestionItemAnswer): boolean {
  return selection.optionIds.length > 0 || (questionAllowsOther(item) && selection.otherText.trim() !== '');
}

export function buildQuestionAnswers(
  questions: readonly QuestionItem[],
  selections: Readonly<Record<string, QuestionItemAnswer | undefined>>,
): Record<string, QuestionAnswer> | undefined {
  const answers: Record<string, QuestionAnswer> = {};
  for (const item of questions) {
    const selection = selections[item.id] ?? { optionIds: [], otherText: '' };
    const optionIds = selection.optionIds;
    const other = questionAllowsOther(item) ? selection.otherText.trim() : '';
    if (optionIds.length === 0 && other === '') return undefined;
    if (optionIds.length > 0 && other !== '') {
      answers[item.id] = {
        kind: 'multi_with_other',
        option_ids: [...optionIds],
        other_text: other,
      };
    } else if (other !== '') {
      answers[item.id] = { kind: 'other', text: other };
    } else if (optionIds.length === 1) {
      answers[item.id] = { kind: 'single', option_id: optionIds[0]! };
    } else {
      answers[item.id] = { kind: 'multi', option_ids: [...optionIds] };
    }
  }
  return Object.keys(answers).length === questions.length ? answers : undefined;
}

function QuestionItemView({
  item,
  answer,
  onChange,
}: {
  item: QuestionItem;
  answer: QuestionItemAnswer;
  onChange: (next: QuestionItemAnswer) => void;
}) {
  const { t } = useI18n();
  const toggle = (optionId: string) => {
    const optionIds = answer.optionIds.includes(optionId)
      ? answer.optionIds.filter((id) => id !== optionId)
      : [...answer.optionIds, optionId];
    onChange({ ...answer, optionIds });
  };
  const otherLabel = item.other_label ?? t('ia.other');
  return (
    <div>
      {item.header !== undefined ? (
        <p className="text-[12px] font-normal text-ink-faint">{item.header}</p>
      ) : null}
      <div className="mt-0.5 text-[14px] font-normal text-ink">
        <Markdown text={item.question} mode="static" variant="compact" />
      </div>
      {item.body !== undefined ? (
        <div className="mt-1 text-[13px] text-ink-soft">
          <Markdown text={item.body} mode="static" variant="compact" />
        </div>
      ) : null}
      <div className="mt-2 space-y-0.5">
        {item.options.map((option) => {
          const selected = answer.optionIds.includes(option.id);
          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={selected}
              onClick={() => { toggle(option.id); }}
              className={`flex min-h-9 w-full items-start gap-2 rounded-md px-3 py-1.5 text-left transition-colors duration-[var(--kiki-motion-quick)] ${
                selected ? 'bg-paper shadow-[var(--kiki-sheet-shadow)]' : 'hover:bg-ink/[0.04]'
              }`}
            >
              <span
                aria-hidden
                className={`mt-[3px] flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] border ${
                  selected ? 'border-ink bg-ink text-paper' : 'border-hairline-strong bg-paper'
                }`}
              >
                {selected ? <Icon name="check" size={12} /> : null}
              </span>
              <span className="min-w-0">
                <span className="block text-[13px] font-normal text-ink">
                  <Markdown text={option.label} mode="static" variant="inline" nonInteractiveLinks />
                </span>
                {option.description !== undefined ? (
                  <span className="block text-[12px] text-ink-soft">
                    <Markdown text={option.description} mode="static" variant="inline" nonInteractiveLinks />
                  </span>
                ) : null}
              </span>
            </button>
          );
        })}
        {questionAllowsOther(item) ? (
          <label className="flex items-center gap-2 rounded-md px-3 pt-1.5">
            <span className="shrink-0 text-[13px] font-normal text-ink-soft">{otherLabel}</span>
            <input
              aria-label={otherLabel}
              className="min-h-8 w-full min-w-0 rounded-md border border-hairline bg-panel px-3 text-[13px] text-ink outline-none placeholder:text-ink-faint focus:border-accent"
              placeholder={item.other_description ?? t('ia.otherPlaceholder')}
              value={answer.otherText}
              onChange={(event) => { onChange({ ...answer, otherText: event.target.value }); }}
            />
          </label>
        ) : null}
      </div>
    </div>
  );
}

interface QuestionCardProps {
  block: QuestionBlock;
  onAnswer: (answers: Record<string, QuestionAnswer>) => Promise<void>;
  onDismiss: () => Promise<void>;
  originAgentName?: string;
}

export function QuestionCard(props: QuestionCardProps) {
  return <QuestionCardContent key={`${props.block.request.session_id}:${props.block.request.question_id}`} {...props} />;
}

function QuestionCardContent({ block, onAnswer, onDismiss, originAgentName }: QuestionCardProps) {
  const { t, tp } = useI18n();
  const [selections, setSelections] = useState<Record<string, QuestionItemAnswer>>({});
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [sent, setSent] = useState<null | 'answered' | 'dismissed'>(null);
  const responding = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  if (block.outcome !== undefined) {
    return <HistoryLine node={block} originName={originAgentName} />;
  }

  const answerFor = (id: string): QuestionItemAnswer =>
    selections[id] ?? { optionIds: [] as string[], otherText: '' };

  // An item counts as answered when at least one option is checked OR the
  // always-present Other input carries text — zero options plus a note is a
  // valid answer.
  const isItemAnswered = (item: (typeof block.request.questions)[number]): boolean =>
    isQuestionItemAnswered(item, answerFor(item.id));
  // Gate submit: unanswered sub-questions would be silently dropped from the
  // payload (and the server rejects partial answers with 40001 anyway).
  const unansweredCount = block.request.questions.filter((item) => !isItemAnswered(item)).length;

  const submit = () => {
    if (responding.current || block.outcome !== undefined || unansweredCount > 0) return;
    const answers = buildQuestionAnswers(block.request.questions, selections);
    if (answers === undefined) return;
    responding.current = true;
    setBusy(true);
    setFailed(null);
    onAnswer(answers)
      .then(() => { if (mounted.current) setSent('answered'); })
      .catch((error: unknown) => {
        if (!mounted.current) return;
        responding.current = false;
        setBusy(false);
        setFailed(
          error instanceof Error
            ? t('ia.answerFailed', { detail: error.message })
            : t('ia.answerFailedGeneric'),
        );
      });
  };

  const dismiss = () => {
    if (responding.current || block.outcome !== undefined) return;
    responding.current = true;
    setBusy(true);
    setFailed(null);
    onDismiss()
      .then(() => { if (mounted.current) setSent('dismissed'); })
      .catch((error: unknown) => {
        if (!mounted.current) return;
        responding.current = false;
        setBusy(false);
        setFailed(
          error instanceof Error
            ? t('ia.dismissFailed', { detail: error.message })
            : t('ia.dismissFailedGeneric'),
        );
      });
  };

  return (
    <div data-question-card className={STRIP_CLASS}>
      <div className="space-y-4">
        <div>
          <div className="flex flex-wrap items-baseline gap-x-2 text-[12px]">
            <span className="font-normal text-accent-ink">{t('ia.kikiAsks')}</span>
            {originAgentName !== undefined ? (
              <span className="text-ink-faint">· {t('ia.fromSubagent', { name: originAgentName })}</span>
            ) : null}
          </div>
        </div>
          {block.request.questions.map((item) => (
            <QuestionItemView
              key={item.id}
              item={item}
              answer={answerFor(item.id)}
              onChange={(next) => { setSelections((prev) => ({ ...prev, [item.id]: next })); }}
            />
          ))}
          {sent === null ? (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <button
                type="button"
                disabled={busy || unansweredCount > 0}
                title={
                  unansweredCount > 0
                    ? tp('ia.unanswered', unansweredCount)
                    : undefined
                }
                onClick={submit}
                className={PRIMARY_BUTTON}
              >
                {busy ? t('ia.sending') : t('ia.submit')}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={dismiss}
                className={SECONDARY_BUTTON}
              >
                {t('ia.dismiss')}
              </button>
              {unansweredCount > 0 ? (
                <span className="text-[12px] text-ink-faint">
                  {tp('ia.unanswered', unansweredCount)}
                </span>
              ) : null}
              {failed !== null ? (
                <span role="alert" className="text-[12px] text-danger">
                  {failed}
                </span>
              ) : null}
            </div>
          ) : (
            <p role="status" className="pt-1 text-[13px] font-normal text-ink-soft">
              {sent === 'answered' ? t('ia.sentToKiki') : t('ia.dismissed')}
            </p>
          )}
      </div>
    </div>
  );
}

/* ── Transcript placement: one-line records for the "Needs you" tray ───── */

/**
 * Where pending approvals/questions are answered. By default the transcript
 * renders the full interactive card in place; when the composer's "Needs you"
 * tray is mounted it provides `{ inTray: true }` and the transcript keeps
 * only a one-line record per item (the tray renders ApprovalCard/QuestionCard
 * itself). `onReview` lets the record's action focus that item in the tray.
 */
export {
  InteractionPlacementContext,
  useInteractionPlacement,
  type InteractionPlacement,
  type PendingInteractionRef,
} from './interactionPlacementContext';

/**
 * The transcript's one-line record of a PENDING approval/question while its
 * decision lives in the tray: a static accent dot (waiting on the user), the
 * specific ask ("Awaiting approval" / "Awaiting answer"), origin, subject,
 * and a Review action that jumps to the tray. Same line rhythm as the
 * resolved history line so a record reads as one entry whose outcome fills
 * in later. `data-interaction-record` carries the wire id so the tray's
 * "Show in timeline" can scroll to it.
 */
export function InteractionRecord({
  block,
  originName,
  onReview,
}: {
  block: ApprovalBlock | QuestionBlock;
  originName?: string;
  onReview?: () => void;
}) {
  const { t } = useI18n();
  const id = block.kind === 'approval' ? block.request.approval_id : block.request.question_id;
  const subject =
    block.kind === 'approval'
      ? <ApprovalSubject request={block.request} />
      : <span className="min-w-0 truncate">{plainInline(block.request.questions[0]?.question ?? '') || t('ia.kikiAsks')}</span>;
  return (
    <div
      data-interaction-record={id}
      data-interaction-kind={block.kind}
      className="anim-enter flex min-h-7 items-center gap-2 text-[12px]"
    >
      {/* Static dot: the tray above the composer is where the waiting pulses;
          a record repeated per row would turn the column into a flicker. */}
      <span aria-hidden className="flex w-[18px] shrink-0 justify-center">
        <span className="h-1.5 w-1.5 rounded-full bg-accent" />
      </span>
      <span className="shrink-0 font-normal text-ink">
        {t(block.kind === 'approval' ? 'ia.record.awaitingApproval' : 'ia.record.awaitingAnswer')}
      </span>
      <span className="flex min-w-0 items-baseline text-ink-faint">
        {originName === undefined ? null : <span className="shrink-0 whitespace-pre">{`${originName} · `}</span>}
        {subject}
      </span>
      {onReview !== undefined ? (
        <button
          type="button"
          onClick={onReview}
          aria-label={t('ia.record.reviewAria')}
          className="ml-auto inline-flex min-h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[12px] font-normal text-ink-soft transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.04] hover:text-ink pointer-coarse:min-h-10"
        >
          {t('ia.record.review')}
          <Icon name="arrowDown" size={12} />
        </button>
      ) : null}
    </div>
  );
}

/**
 * Phone-mode summary for pending tray items: one merged line on the first
 * pending record in timeline order, instead of repeating a line per item right
 * above the tray that already lists them.
 */
export function MergedInteractionRecord({
  id,
  count,
  onReview,
}: {
  readonly id: string;
  readonly count: number;
  readonly onReview?: () => void;
}) {
  const { t, tp } = useI18n();
  return (
    <div
      data-interaction-record={id}
      data-interaction-merged={count}
      className="anim-enter flex min-h-7 items-center gap-2 text-[12px]"
    >
      <span aria-hidden className="flex w-[18px] shrink-0 justify-center">
        <span className="h-1.5 w-1.5 rounded-full bg-accent" />
      </span>
      <span className="min-w-0 flex-1 truncate font-normal text-ink">
        {tp('transcript.needsYouCount', count)}
      </span>
      {onReview !== undefined ? (
        <button
          type="button"
          onClick={onReview}
          aria-label={t('ia.record.reviewAria')}
          className="ml-auto inline-flex min-h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[12px] font-normal text-ink-soft transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.04] hover:text-ink pointer-coarse:min-h-10"
        >
          {t('ia.record.review')}
          <Icon name="arrowDown" size={12} />
        </button>
      ) : null}
    </div>
  );
}
