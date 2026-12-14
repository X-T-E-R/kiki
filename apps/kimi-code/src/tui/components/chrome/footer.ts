/**
 * Footer/status bar — multi-line status display at the bottom of the TUI.
 *
 * Layout:
 *   Line 1: [yolo] [plan] <model> <cwd>  <git-badge>  <shortcut hints>
 *   Line 2: context: N% (tokens/max)
 */

import type { Component, MouseRoutable, SgrMouseEvent } from '@kiki/pi-tui';
import { truncateToWidth, visibleWidth } from '@kiki/pi-tui';
import chalk from 'chalk';
import { effectiveModelAlias, sameWorkDir } from '@kiki/node-sdk/client-helpers';

import { ALL_TIPS, type ToolbarTip } from '#/tui/constant/tips';
import { isRainbowDancing, renderDanceFooterModel } from '#/tui/easter-eggs/dance';
import { currentTheme } from '#/tui/theme';
import type { ColorPalette } from '#/tui/theme/colors';
import type { AppState } from '#/tui/types';
import { shortenCwd } from '#/tui/utils/shorten-cwd';
import {
  StatusLineCommandRunner,
  type StatusLinePayload,
} from '#/tui/utils/status-line-command';
import {
  createGitStatusCache,
  formatGitBadgeBase,
  formatPullRequestBadge,
  type GitStatus,
  type GitStatusCache,
} from '#/utils/git/git-status';
import {
  formatTokenCount,
  usagePercent,
  usagePercentFromRatio,
} from '#/utils/usage/usage-format';

const DEFAULT_STATUS_LINE_ITEMS = ['mode', 'goal', 'model', 'tasks', 'cwd', 'git'] as const;

const GOAL_TIMER_INTERVAL_MS = 1_000;
const NARROW_FOOTER_MOUSE_HIDE_WIDTH = 72;

// Toolbar tips — rotates every 10s. Most tips are short and pair up (two
// joined by " | ") when space allows; tips flagged `solo` are long or
// important enough to take the whole slot on their own. A `priority` weight
// makes a tip recur more often in the rotation (default 1). Width is always
// the final arbiter (a pair that doesn't fit falls back to its first tip).
const TIP_ROTATE_INTERVAL_MS = 10_000;
const TIP_SEPARATOR = ' | ';

/**
 * Expand tips into a rotation sequence using smooth weighted round-robin
 * (the nginx SWRR algorithm). Higher-`priority` tips appear more often while
 * staying evenly spread, so a tip generally does not land next to its own
 * duplicate. Deterministic and computed once at module load. Exported for
 * unit testing.
 */
export function buildWeightedTips(tips: readonly ToolbarTip[]): readonly ToolbarTip[] {
  const items = tips.map((t) => ({
    tip: t,
    weight: Math.max(1, Math.trunc(t.priority ?? 1)),
    current: 0,
  }));
  const total = items.reduce((sum, it) => sum + it.weight, 0);
  const seq: ToolbarTip[] = [];
  for (let n = 0; n < total; n++) {
    let best = items[0]!;
    for (const it of items) {
      it.current += it.weight;
      if (it.current > best.current) best = it;
    }
    best.current -= total;
    seq.push(best.tip);
  }
  return seq;
}

const ROTATION: readonly ToolbarTip[] = buildWeightedTips(ALL_TIPS);

function currentTipIndex(): number {
  return Math.floor(Date.now() / TIP_ROTATE_INTERVAL_MS);
}

/**
 * Pick the tip(s) for a rotation index over the weighted ROTATION sequence.
 * `primary` is always shown when it fits; `pair` (primary + next tip joined
 * by the separator) is offered for wide terminals. Pairing is skipped when
 * the current/next tip is `solo` or when the neighbour is a duplicate of the
 * current tip (which can happen at the wrap boundary), keeping long/important
 * tips on their own and avoiding "X | X".
 */
function tipsForIndex(index: number): { primary: string; pair: string | null } {
  const n = ROTATION.length;
  if (n === 0) return { primary: '', pair: null };
  const offset = ((index % n) + n) % n;
  const current = ROTATION[offset]!;
  if (n === 1 || current.solo) return { primary: current.text, pair: null };
  const next = ROTATION[(offset + 1) % n]!;
  if (next.solo || next.text === current.text) return { primary: current.text, pair: null };
  return { primary: current.text, pair: current.text + TIP_SEPARATOR + next.text };
}

/**
 * Footer goal badge, e.g. `[goal ● active · 4m · 7 turns]`. Only shown for a
 * live (active/paused) goal; terminal/no goal -> no badge. Turn count is a raw
 * count unless an explicit turn budget is set, in which case it shows used/limit.
 */
function formatGoalBadge(
  goal: AppState['goal'],
  colors: ColorPalette,
  wallClockMs?: number,
): string | null {
  if (goal === null || goal === undefined) return null;
  // Show the badge for every persisted, resumable status. `complete` clears the
  // goal, so it never reaches here; only the unset case returns null.
  if (goal.status !== 'active' && goal.status !== 'paused' && goal.status !== 'blocked') {
    return null;
  }
  const dotColor =
    goal.status === 'active'
      ? colors.primary
      : goal.status === 'blocked'
        ? colors.warning
        : colors.textMuted;
  const turns =
    goal.budget.turnBudget !== null
      ? `${goal.turnsUsed}/${goal.budget.turnBudget} turns`
      : `${goal.turnsUsed} ${goal.turnsUsed === 1 ? 'turn' : 'turns'}`;
  const label = `${goal.status} · ${formatBadgeElapsed(wallClockMs ?? goal.wallClockMs)} · ${turns}`;
  return (
    chalk.hex(colors.textMuted)('[goal ') +
    chalk.hex(dotColor)('●') +
    chalk.hex(colors.textMuted)(` ${label}]`)
  );
}

function formatBadgeElapsed(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60}m`;
}

function modelDisplayName(state: AppState): string {
  const model = state.availableModels[state.model];
  const effective = model === undefined ? undefined : effectiveModelAlias(model);
  return effective?.displayName ?? effective?.model ?? (state.model || state.agentProfile || '/model to select');
}

/**
 * Footer context readout. Percent comes from the exact token counts when
 * both are known (the ratio can lag a step behind); otherwise it falls
 * back to the precomputed ratio. Counts use the shared 1024-based
 * formatter.
 */
function formatContextStatus(
  usage: number,
  tokens?: number,
  maxTokens?: number,
  style: 'full' | 'short' | 'pct' = 'full',
): string {
  const pct =
    maxTokens !== undefined && maxTokens > 0 && tokens !== undefined
      ? String(usagePercent(tokens, maxTokens))
      : String(usagePercentFromRatio(usage));
  if (style === 'pct') return `${pct}%`;
  if (style === 'short') return `ctx ${pct}%`;
  if (maxTokens !== undefined && maxTokens > 0 && tokens !== undefined) {
    return `context: ${pct}% (${formatTokenCount(tokens)}/${formatTokenCount(maxTokens)})`;
  }
  return `context: ${pct}%`;
}

interface BuildSlotOptions {
  readonly hideMouseBadge?: boolean;
  readonly compactTasks?: boolean;
  readonly includeThinking?: boolean;
}

function composeLeftPieces(
  pieces: readonly FooterPiece[],
  width: number,
): { readonly text: string; readonly width: number; readonly spans: HitSpan[] } {
  const spans: HitSpan[] = [];
  let colCursor = 0;
  const texts: string[] = [];
  for (const [idx, piece] of pieces.entries()) {
    if (idx > 0) colCursor += 2;
    const pieceW = visibleWidth(piece.text);
    if (piece.subSpans !== undefined) {
      for (const sub of piece.subSpans) {
        const startCol = Math.min(width, colCursor + sub.startOffset);
        const endCol = Math.min(width, colCursor + sub.endOffset);
        if (endCol > startCol) {
          spans.push({ startCol, endCol, action: sub.action });
        }
      }
    } else if (piece.action !== undefined) {
      const startCol = Math.min(width, colCursor);
      const endCol = Math.min(width, colCursor + pieceW);
      if (endCol > startCol) {
        spans.push({ startCol, endCol, action: piece.action });
      }
    }
    colCursor += pieceW;
    texts.push(piece.text);
  }
  const text = texts.join('  ');
  return { text, width: visibleWidth(text), spans };
}

export function formatFooterGitBadge(status: GitStatus, colors: ColorPalette): string {
  const base = chalk.hex(colors.textDim)(formatGitBadgeBase(status));
  if (status.pullRequest === null) return base;

  const pullRequest = chalk.hex(colors.primary)(
    formatPullRequestBadge(status.pullRequest, { linkPullRequest: true }),
  );
  return `${base} ${pullRequest}`;
}

export type FooterAction =
  | 'permission'
  | 'plan'
  | 'goal'
  | 'model'
  | 'effort'
  | 'tasks'
  | 'agents'
  | 'usage'
  | 'settings'
  | 'mouse';

interface FooterPiece {
  readonly text: string;
  readonly action?: FooterAction;
  readonly subSpans?: ReadonlyArray<{
    readonly startOffset: number;
    readonly endOffset: number;
    readonly action: FooterAction;
  }>;
}

interface HitSpan {
  readonly startCol: number;
  readonly endCol: number;
  readonly action: FooterAction;
}

export class FooterComponent implements Component, MouseRoutable {
  private state: AppState;
  private readonly onRefresh: () => void;
  private onAction?: (action: FooterAction) => void;
  private lineHitSpans: [HitSpan[], HitSpan[]] = [[], []];
  private gitCache: GitStatusCache;
  private gitCacheWorkDir: string;
  private transientHint: string | null = null;
  private warningHint: string | null = null;
  private goalSnapshotKey: string | null = null;
  private goalObservedAtMs = Date.now();
  private goalTimer: ReturnType<typeof setInterval> | null = null;
  private statusLineRunner: StatusLineCommandRunner | null = null;
  private tipIndex = currentTipIndex();
  /**
   * Non-terminal background-task counts split by kind so the footer can
   * render two distinct badges. `bashTasks` covers `bash-*` BPM tasks
   * spawned via `Shell run_in_background=true`; `agentTasks` covers
   * `agent-*` BPM tasks (background subagents). Either zero hides its
   * respective badge.
   */
  private backgroundBashTaskCount = 0;
  private backgroundAgentCount = 0;

  constructor(state: AppState, onRefresh: () => void = () => {}) {
    this.state = state;
    this.onRefresh = onRefresh;
    this.gitCacheWorkDir = state.workDir;
    this.gitCache = createGitStatusCache(state.workDir, { onChange: this.onRefresh });
    this.syncGoalClock(state.goal);
    this.syncGoalTimer(state.goal);
    this.syncStatusLineRunner(state);
  }

  setState(state: AppState): void {
    if (!sameWorkDir(state.workDir, this.gitCacheWorkDir)) {
      this.gitCache.dispose();
      this.gitCacheWorkDir = state.workDir;
      this.gitCache = createGitStatusCache(state.workDir, { onChange: this.onRefresh });
    }
    this.syncGoalClock(state.goal);
    this.syncGoalTimer(state.goal);
    this.syncStatusLineRunner(state);
    this.state = state;
  }

  private syncStatusLineRunner(state: AppState): void {
    const command = state.statusLine?.command ?? null;
    if (command === null) {
      this.statusLineRunner?.dispose();
      this.statusLineRunner = null;
      return;
    }
    if (this.statusLineRunner?.command !== command) {
      // A reload can swap one command for another; the old runner would
      // otherwise keep executing the previous script until restart.
      this.statusLineRunner?.dispose();
      this.statusLineRunner = new StatusLineCommandRunner(command, this.onRefresh);
    }
  }

  /**
   * Short-lived hint that replaces the rotating toolbar tips on line 1.
   * Used by the exit-confirmation double-tap flow to show "Press Ctrl+C
   * again to exit" without requiring a toast/overlay subsystem.
   * Pass `null` to clear.
   */
  setTransientHint(hint: string | null): void {
    this.transientHint = hint;
  }

  getTransientHint(): string | null {
    return this.transientHint;
  }

  /**
   * Longer-lived warning for line 2 (e.g. the over-long `/goal` objective
   * warning). Unlike the transient hint it has no owner/timeout: the caller
   * sets and clears it directly. A transient hint takes precedence while
   * present; the warning returns as soon as the transient hint clears.
   * Pass `null` to clear.
   */
  setWarningHint(hint: string | null): void {
    this.warningHint = hint;
  }

  /**
   * Sync both background-task badges with live counts. Each non-zero
   * count produces its own bracketed badge on line 1; zeros hide them
   * independently.
   */
  setBackgroundCounts(counts: { bashTasks: number; agentTasks: number }): void {
    this.backgroundBashTaskCount = Math.max(0, counts.bashTasks);
    this.backgroundAgentCount = Math.max(0, counts.agentTasks);
  }

  setOnAction(onAction: ((action: FooterAction) => void) | undefined): void {
    this.onAction = onAction;
  }

  advanceTip(): void {
    this.tipIndex += 1;
  }

  setTipIndex(index: number): void {
    this.tipIndex = index;
  }

  routeMouse(event: SgrMouseEvent, line: number, col: number): boolean {
    if (!event.leftClick || this.onAction === undefined) return false;
    if (line !== 0 && line !== 1) return false;
    const spans = this.lineHitSpans[line];
    const hit = spans.find((s) => col >= s.startCol && col < s.endCol);
    if (hit === undefined) return false;
    this.onAction(hit.action);
    return true;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const colors = currentTheme.palette;
    const state = this.state;
    const line0Spans: HitSpan[] = [];
    const line1Spans: HitSpan[] = [];

    const contextText = formatContextStatus(
      state.contextUsage,
      state.contextTokens,
      state.maxContextTokens,
    );
    const contextWidth = visibleWidth(contextText);
    const hint = this.transientHint ?? this.warningHint;

    // ── Line 1: slots composed per status_line.items, or a user command ──
    let line1: string;
    let customLine: string | null = null;
    if (this.statusLineRunner !== null) {
      this.statusLineRunner.maybeRefresh(this.statusLinePayload());
      customLine = this.statusLineRunner.current();
    }

    if (customLine !== null) {
      // status_line.command: the first stdout line takes over line 1.
      line1 = chalk.hex(colors.text)(customLine);
    } else {
      const configured = this.state.statusLine?.items ?? null;
      if (configured === null && !hint) {
        return this.renderSingleLineDefault(width, colors);
      }
      const slots = this.buildSlots(colors, { hideMouseBadge: width < NARROW_FOOTER_MOUSE_HIDE_WIDTH });
      const order: readonly string[] = configured ?? DEFAULT_STATUS_LINE_ITEMS;
      const leftPieces: FooterPiece[] = [];
      for (const slot of order) {
        const pieces = slots[slot as keyof typeof slots];
        if (pieces !== undefined) leftPieces.push(...pieces);
      }

      const composed = composeLeftPieces(leftPieces, width);
      line0Spans.push(...composed.spans);
      const leftLine = composed.text;
      const leftWidth = composed.width;
      const tipsInline = order.includes('tips');
      const showTips = !tipsInline && (configured === null || configured.includes('tips'));

      // Rotating hint tips stay on the right unless they were given an
      // inline slot in items (rendered above at their configured position)
      // or the user dropped 'tips' from items.
      let tipText = '';
      if (showTips) {
        const { primary, pair } = tipsForIndex(this.tipIndex);
        const gap = 2;
        const remaining = Math.max(0, width - leftWidth - gap);
        if (pair && visibleWidth(pair) <= remaining) {
          tipText = pair;
        } else if (primary && visibleWidth(primary) <= remaining) {
          tipText = primary;
        }
      }

      if (tipText) {
        const pad = width - leftWidth - visibleWidth(tipText);
        line1 = leftLine + ' '.repeat(Math.max(0, pad)) + chalk.hex(colors.textMuted)(tipText);
      } else if (leftWidth <= width) {
        line1 = leftLine;
      } else {
        line1 = truncateToWidth(leftLine, width, '…');
      }
    }

    // ── Line 2: hint (bottom-left) + context (right) ──
    let line2: string;
    let contextStartCol = 0;
    if (hint) {
      const maxHintWidth = Math.max(0, width - contextWidth - 1);
      const shownHint =
        visibleWidth(hint) <= maxHintWidth ? hint : truncateToWidth(hint, maxHintWidth, '…');
      const hintWidth = visibleWidth(shownHint);
      const pad = Math.max(0, width - hintWidth - contextWidth);
      contextStartCol = hintWidth + pad;
      line2 =
        chalk.hex(colors.warning).bold(shownHint) +
        ' '.repeat(pad) +
        chalk.hex(colors.text)(contextText);
    } else {
      const leftPad = Math.max(0, width - contextWidth);
      contextStartCol = leftPad;
      line2 = ' '.repeat(leftPad) + chalk.hex(colors.text)(contextText);
    }
    const ctxStart = Math.min(width, contextStartCol);
    const ctxEnd = Math.min(width, contextStartCol + contextWidth);
    if (ctxEnd > ctxStart) {
      line1Spans.push({ startCol: ctxStart, endCol: ctxEnd, action: 'usage' });
    }
    this.lineHitSpans = [line0Spans, line1Spans];

    return [truncateToWidth(line1, width), truncateToWidth(line2, width)];
  }

  /**
   * Default single-line footer with priority-based slot shedding so narrow
   * screens (58–80 cols) keep mode + model + tasks + context% on one clean row
   * without spilling to a second line or chopping mid-bracket (`[…`).
   */
  private renderSingleLineDefault(width: number, colors: ColorPalette): string[] {
    const safeWidth = Math.max(1, width);
    const state = this.state;
    const hideMouseBadge = safeWidth < NARROW_FOOTER_MOUSE_HIDE_WIDTH;
    const contextFull = formatContextStatus(state.contextUsage, state.contextTokens, state.maxContextTokens, 'full');
    const contextShort = formatContextStatus(state.contextUsage, state.contextTokens, state.maxContextTokens, 'short');
    const contextPct = formatContextStatus(state.contextUsage, state.contextTokens, state.maxContextTokens, 'pct');

    const fullSlots = this.buildSlots(colors, { hideMouseBadge, compactTasks: false, includeThinking: true });
    const compactTaskSlots = this.buildSlots(colors, { hideMouseBadge, compactTasks: true, includeThinking: true });
    const noEffortSlots = this.buildSlots(colors, { hideMouseBadge, compactTasks: true, includeThinking: false });

    const candidates: ReadonlyArray<{
      readonly slots: Record<string, FooterPiece[]>;
      readonly order: readonly string[];
      readonly contextText: string;
      readonly allowTips: boolean;
    }> = [
      { slots: fullSlots, order: DEFAULT_STATUS_LINE_ITEMS, contextText: contextFull, allowTips: true },
      { slots: fullSlots, order: ['mode', 'goal', 'model', 'tasks', 'cwd'], contextText: contextFull, allowTips: false },
      { slots: fullSlots, order: ['mode', 'goal', 'model', 'tasks'], contextText: contextFull, allowTips: false },
      { slots: compactTaskSlots, order: ['mode', 'goal', 'model', 'tasks'], contextText: contextFull, allowTips: false },
      { slots: compactTaskSlots, order: ['mode', 'goal', 'model', 'tasks'], contextText: contextShort, allowTips: false },
      { slots: compactTaskSlots, order: ['mode', 'goal', 'model', 'tasks'], contextText: contextPct, allowTips: false },
      { slots: noEffortSlots, order: ['mode', 'goal', 'model', 'tasks'], contextText: contextShort, allowTips: false },
      { slots: noEffortSlots, order: ['mode', 'goal', 'model', 'tasks'], contextText: contextPct, allowTips: false },
      { slots: noEffortSlots, order: ['mode', 'model', 'tasks'], contextText: contextPct, allowTips: false },
      { slots: noEffortSlots, order: ['mode', 'model'], contextText: contextPct, allowTips: false },
      { slots: noEffortSlots, order: ['model'], contextText: contextPct, allowTips: false },
    ];

    for (const candidate of candidates) {
      const pieces: FooterPiece[] = [];
      for (const slot of candidate.order) {
        const list = candidate.slots[slot];
        if (list !== undefined) pieces.push(...list);
      }
      const composed = composeLeftPieces(pieces, safeWidth);
      const ctxW = visibleWidth(candidate.contextText);
      const minGap = composed.width > 0 ? (safeWidth < 40 ? 1 : 2) : 0;
      if (composed.width + minGap + ctxW > safeWidth) continue;

      let tipText = '';
      if (candidate.allowTips) {
        const { primary, pair } = tipsForIndex(this.tipIndex);
        const tipBudget = safeWidth - composed.width - ctxW - 4;
        if (pair && visibleWidth(pair) <= tipBudget) {
          tipText = pair;
        } else if (primary && visibleWidth(primary) <= tipBudget) {
          tipText = primary;
        }
      }
      const rightText = tipText
        ? `${chalk.hex(colors.textMuted)(tipText)}  ${chalk.hex(colors.text)(candidate.contextText)}`
        : chalk.hex(colors.text)(candidate.contextText);
      const rightW = (tipText ? visibleWidth(tipText) + 2 : 0) + ctxW;
      const pad = Math.max(minGap, safeWidth - composed.width - rightW);
      const line1 = composed.text + ' '.repeat(pad) + rightText;
      const spans = [...composed.spans];
      const ctxStart = Math.min(safeWidth, Math.max(0, safeWidth - ctxW));
      if (safeWidth > ctxStart) {
        spans.push({ startCol: ctxStart, endCol: safeWidth, action: 'usage' });
      }
      this.lineHitSpans = [spans, []];
      return [truncateToWidth(line1, safeWidth)];
    }

    // Extreme narrow fallback: reserve right-aligned compact percent and
    // truncate only the non-bracketed model/mode text (never a bracketed badge).
    const ctxW = visibleWidth(contextPct);
    const fallbackPieces: FooterPiece[] = [...(noEffortSlots['mode'] ?? []), ...(noEffortSlots['model'] ?? [])];
    const composed = composeLeftPieces(fallbackPieces, safeWidth);
    if (safeWidth > ctxW + 2) {
      const leftBudget = safeWidth - ctxW - 1;
      const clippedLeft = truncateToWidth(composed.text, leftBudget, '…');
      const clippedW = visibleWidth(clippedLeft);
      const pad = Math.max(1, safeWidth - clippedW - ctxW);
      const spans = composed.spans
        .filter((s) => s.startCol < clippedW)
        .map((s) => ({ ...s, endCol: Math.min(s.endCol, clippedW) }));
      const ctxStart = Math.min(safeWidth, safeWidth - ctxW);
      spans.push({ startCol: ctxStart, endCol: safeWidth, action: 'usage' });
      this.lineHitSpans = [spans, []];
      return [truncateToWidth(`${clippedLeft}${' '.repeat(pad)}${chalk.hex(colors.text)(contextPct)}`, safeWidth)];
    }

    const clipped = truncateToWidth(chalk.hex(colors.text)(contextPct), safeWidth, '…');
    this.lineHitSpans = [[{ startCol: 0, endCol: safeWidth, action: 'usage' }], []];
    return [clipped];
  }

  /**
   * Rendered pieces per status-line slot. Empty-content slots (e.g. no goal,
   * outside a git repo) yield an empty list so composition just skips them.
   */
  private buildSlots(colors: ColorPalette, options: BuildSlotOptions = {}): Record<string, FooterPiece[]> {
    const state = this.state;
    const hideMouseBadge = options.hideMouseBadge === true;
    const compactTasks = options.compactTasks === true;
    const includeThinking = options.includeThinking ?? true;
    const slots: Record<string, FooterPiece[]> = {
      mode: [],
      goal: [],
      model: [],
      tasks: [],
      cwd: [],
      git: [],
      tips: [],
    };

    {
      const { primary, pair } = tipsForIndex(this.tipIndex);
      const tip = pair ?? primary;
      if (tip) slots['tips'] = [{ text: chalk.hex(colors.textMuted)(tip) }];
    }

    const modeParts: Array<{ text: string; action: FooterAction }> = [];
    if (state.permissionMode === 'auto') {
      modeParts.push({ text: chalk.hex(colors.warning).bold('auto'), action: 'permission' });
    }
    if (state.permissionMode === 'yolo') {
      modeParts.push({ text: chalk.hex(colors.warning).bold('yolo'), action: 'permission' });
    }
    if (state.planMode) {
      modeParts.push({ text: chalk.hex(colors.primary).bold('plan'), action: 'plan' });
    }
    if (!hideMouseBadge && state.screenMode === 'alt' && state.mouse === false) {
      modeParts.push({ text: chalk.hex(colors.textMuted)('[mouse:off]'), action: 'mouse' });
    }
    if (modeParts.length > 0) {
      const subSpans: Array<{ startOffset: number; endOffset: number; action: FooterAction }> = [];
      let offset = 0;
      const texts: string[] = [];
      for (const [idx, part] of modeParts.entries()) {
        if (idx > 0) offset += 1;
        const w = visibleWidth(part.text);
        subSpans.push({ startOffset: offset, endOffset: offset + w, action: part.action });
        offset += w;
        texts.push(part.text);
      }
      slots['mode'] = [{ text: texts.join(' '), subSpans }];
    }

    const goalBadge = formatGoalBadge(state.goal, colors, this.goalWallClockMs(state.goal));
    if (goalBadge !== null) slots['goal'] = [{ text: goalBadge, action: 'goal' }];

    const model = modelDisplayName(state);
    if (model) {
      const effort = state.thinkingEffort;
      const rawCurrentModel = state.availableModels[state.model];
      const currentModel =
        rawCurrentModel === undefined ? undefined : effectiveModelAlias(rawCurrentModel);
      // Only effort-capable models (those declaring support_efforts) show the
      // concrete effort; legacy boolean models keep the plain "thinking" suffix.
      const hasEfforts = (currentModel?.supportEfforts?.length ?? 0) > 0;
      const thinkingLabel =
        includeThinking && effort !== 'off'
          ? hasEfforts && effort !== 'on'
            ? ` thinking: ${effort}`
            : ' thinking'
          : '';
      const modelLabel = `${model}${thinkingLabel}`;
      let renderedModelLabel = chalk.hex(colors.text)(modelLabel);
      if (isRainbowDancing()) {
        renderedModelLabel = renderDanceFooterModel(modelLabel);
      }
      const modelWidth = visibleWidth(model);
      const totalWidth = visibleWidth(modelLabel);
      if (thinkingLabel.length > 0 && totalWidth > modelWidth) {
        slots['model'] = [
          {
            text: renderedModelLabel,
            subSpans: [
              { startOffset: 0, endOffset: modelWidth, action: 'model' },
              { startOffset: modelWidth + 1, endOffset: totalWidth, action: 'effort' },
            ],
          },
        ];
      } else {
        slots['model'] = [{ text: renderedModelLabel, action: 'model' }];
      }
    }

    // Background-task badges. `bash-*` tasks (shell processes) and `agent-*`
    // tasks (background subagents) stay separate so the user can tell them
    // apart at a glance; narrow widths compact them into `[Nt Ma]` while
    // preserving independent click targets.
    const taskBadges: FooterPiece[] = [];
    if (compactTasks) {
      const hasTasks = this.backgroundBashTaskCount > 0;
      const hasAgents = this.backgroundAgentCount > 0;
      if (hasTasks && hasAgents) {
        const tLabel = `${String(this.backgroundBashTaskCount)}t`;
        const aLabel = `${String(this.backgroundAgentCount)}a`;
        const badge = `[${tLabel} ${aLabel}]`;
        taskBadges.push({
          text: chalk.hex(colors.primary)(badge),
          subSpans: [
            { startOffset: 0, endOffset: 1 + tLabel.length, action: 'tasks' },
            { startOffset: 2 + tLabel.length, endOffset: badge.length, action: 'agents' },
          ],
        });
      } else if (hasTasks) {
        taskBadges.push({
          text: chalk.hex(colors.primary)(`[${String(this.backgroundBashTaskCount)}t]`),
          action: 'tasks',
        });
      } else if (hasAgents) {
        taskBadges.push({
          text: chalk.hex(colors.primary)(`[${String(this.backgroundAgentCount)}a]`),
          action: 'agents',
        });
      }
    } else {
      if (this.backgroundBashTaskCount > 0) {
        const noun = this.backgroundBashTaskCount === 1 ? 'task' : 'tasks';
        taskBadges.push({
          text: chalk.hex(colors.primary)(`[${String(this.backgroundBashTaskCount)} ${noun} running]`),
          action: 'tasks',
        });
      }
      if (this.backgroundAgentCount > 0) {
        const noun = this.backgroundAgentCount === 1 ? 'agent' : 'agents';
        taskBadges.push({
          text: chalk.hex(colors.primary)(`[${String(this.backgroundAgentCount)} ${noun} running]`),
          action: 'agents',
        });
      }
    }
    slots['tasks'] = taskBadges;

    const cwd = shortenCwd(state.workDir);
    if (cwd) slots['cwd'] = [{ text: chalk.hex(colors.textDim)(cwd) }];

    const git = this.gitCache.getStatus();
    if (git !== null) slots['git'] = [{ text: formatFooterGitBadge(git, colors) }];

    return slots;
  }

  private statusLinePayload(): StatusLinePayload {
    const state = this.state;
    return {
      model: modelDisplayName(state),
      cwd: state.workDir,
      gitBranch: this.gitCache.getStatus()?.branch ?? null,
      permissionMode: state.permissionMode,
      planMode: state.planMode,
      contextUsage: state.contextUsage,
      contextTokens: state.contextTokens,
      maxContextTokens: state.maxContextTokens,
      sessionId: state.sessionId,
      version: state.version,
    };
  }

  private syncGoalClock(goal: AppState['goal']): void {
    const key = goalSnapshotKey(goal);
    if (key === this.goalSnapshotKey) return;
    this.goalSnapshotKey = key;
    this.goalObservedAtMs = Date.now();
  }

  private syncGoalTimer(goal: AppState['goal']): void {
    if (goal?.status === 'active') {
      if (this.goalTimer !== null) return;
      this.goalTimer = setInterval(() => {
        this.onRefresh();
      }, GOAL_TIMER_INTERVAL_MS);
      this.goalTimer.unref?.();
      return;
    }

    if (this.goalTimer !== null) {
      clearInterval(this.goalTimer);
      this.goalTimer = null;
    }
  }

  dispose(): void {
    this.gitCache.dispose();
    this.statusLineRunner?.dispose();
    this.statusLineRunner = null;
    if (this.goalTimer !== null) {
      clearInterval(this.goalTimer);
      this.goalTimer = null;
    }
  }

  private goalWallClockMs(goal: AppState['goal']): number | undefined {
    if (goal === null || goal === undefined) return undefined;
    if (goal.status !== 'active') return goal.wallClockMs;
    return goal.wallClockMs + Math.max(0, Date.now() - this.goalObservedAtMs);
  }
}

function goalSnapshotKey(goal: AppState['goal']): string | null {
  if (goal === null || goal === undefined) return null;
  return [
    goal.goalId,
    goal.status,
    goal.terminalReason ?? '',
    String(goal.turnsUsed),
    String(goal.tokensUsed),
    String(goal.wallClockMs),
    String(goal.budget.tokenBudget),
    String(goal.budget.turnBudget),
    String(goal.budget.wallClockBudgetMs),
  ].join('\u0000');
}
