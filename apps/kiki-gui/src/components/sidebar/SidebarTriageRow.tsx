/**
 * SidebarTriageRow — one conversation row in the Vibe42-inspired Inbox view.
 *
 * Aligned on the Zone 1 `18px` left keyline (`px-2.5` parent + `pl-2` row).
 *   Line 1: 7px LifeMark slot + truncated title (+ `#` prefix for rooms)
 *           + hover / focus-within / touch action cluster (`✓`, `Clock`, `Archive`).
 *   Line 2: quiet coordinate `<RelativeTime /> · <StateWord> [· <WorkspaceName>] [· <SpaceName>]`.
 */

import { useRef, useState, type CSSProperties } from 'react';

import type { InboxReason, UnifiedInboxItem } from '@kiki/session-core/sessions';
import type { SnoozePreset } from '@kiki/session-core/settings';

import { useI18n } from '../../i18n';
import type { LifeState } from '../../lib/motion';
import { MAIN_SPACE_ID } from '../../lib/spaces';
import { Icon } from '../icons';
import { RelativeTime } from '../RelativeTime';
import { SpaceStamp } from '../SpaceStamp';
import { ThreadTitle } from '../ThreadTitle';
import { SidebarRowDot, sidebarDotKindFromLife } from './SidebarRowSignal';
import { SidebarSnoozePopover } from './SidebarSnoozePopover';

export type InboxRowBucket = 'active' | 'working' | 'snoozed' | 'archived';

export interface SidebarTriageRowProps {
  readonly item: UnifiedInboxItem;
  readonly bucket: InboxRowBucket;
  readonly active: boolean;
  readonly focused?: boolean;
  readonly showSpaceLabel: boolean;
  readonly currentSpaceKey?: string;
  readonly spaceOffline?: boolean;
  readonly untitled: string;
  readonly resolveTitle?: (text: string) => string;
  readonly onOpen: () => void;
  readonly onContextMenu?: (x: number, y: number) => void;
  readonly onSettle?: () => void;
  readonly onSnooze?: (preset: SnoozePreset) => void;
  readonly onArchive?: () => void;
  readonly onRestore?: () => void;
}

function lifeForInboxItem(item: UnifiedInboxItem, bucket: InboxRowBucket): LifeState {
  if (bucket === 'archived') return 'idle';
  if (item.needsYou) return 'waiting';
  if (item.busy || bucket === 'working') return 'working';
  if (!item.unread) return 'idle';
  if (item.reason === 'failed' || item.reason === 'cancelled') return 'failed';
  return 'done';
}

function stateLabelKey(reason: InboxReason):
  | 'sidebar.inbox.state.approval'
  | 'sidebar.inbox.state.question'
  | 'sidebar.inbox.state.budget'
  | 'sidebar.inbox.state.interrupted'
  | 'sidebar.inbox.state.completed'
  | 'sidebar.inbox.state.failed'
  | 'sidebar.inbox.state.cancelled'
  | 'sidebar.inbox.state.running' {
  switch (reason) {
    case 'approval':
      return 'sidebar.inbox.state.approval';
    case 'question':
      return 'sidebar.inbox.state.question';
    case 'budget':
      return 'sidebar.inbox.state.budget';
    case 'interrupted':
      return 'sidebar.inbox.state.interrupted';
    case 'failed':
      return 'sidebar.inbox.state.failed';
    case 'cancelled':
      return 'sidebar.inbox.state.cancelled';
    case 'running':
      return 'sidebar.inbox.state.running';
    case 'completed':
    default:
      return 'sidebar.inbox.state.completed';
  }
}

function formatClock(ms: number, locale: string): string {
  try {
    return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toTimeString().slice(0, 5);
  }
}

const ACTION_BTN =
  'flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink touch-input:h-10 touch-input:w-10';

export function SidebarTriageRow({
  item,
  bucket,
  active,
  focused = false,
  showSpaceLabel,
  currentSpaceKey,
  spaceOffline = false,
  untitled,
  resolveTitle,
  onOpen,
  onContextMenu,
  onSettle,
  onSnooze,
  onArchive,
  onRestore,
}: SidebarTriageRowProps) {
  const { t, locale } = useI18n();
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const snoozeTriggerRef = useRef<HTMLButtonElement>(null);

  const rawTitle = item.title.trim() !== '' ? item.title : (item.preview ?? untitled);
  const resolvedTitle = resolveTitle !== undefined ? resolveTitle(rawTitle) : rawTitle;
  const displayTitle = resolvedTitle.trim() !== '' ? resolvedTitle : untitled;
  const life = lifeForInboxItem(item, bucket);
  const hasSignal = life !== 'idle';
  const isRoom = item.ref.kind === 'room';
  const subdued = bucket === 'archived';
  const emphasis = !subdued && (hasSignal || item.needsYou || item.unread);
  const stateWord = t(stateLabelKey(item.reason));
  // Homogeneous `working` bucket already names the running state in its header;
  // only show per-row state words where rows carry heterogeneous states.
  const showStateWord = bucket !== 'working';
  const stateToneClass = item.needsYou
    ? 'text-attention'
    : item.reason === 'failed' || item.reason === 'cancelled'
      ? 'text-ink-soft'
      : 'text-ink-faint';

  const showSettle = bucket === 'active' && !item.needsYou && !item.busy && onSettle !== undefined;
  const showSnooze = bucket === 'active' && !item.busy && onSnooze !== undefined;
  const showArchive = (bucket === 'active' || bucket === 'working') && !item.needsYou && onArchive !== undefined;
  const showWake = bucket === 'snoozed' && onRestore !== undefined;
  const showRestore = bucket === 'archived' && onRestore !== undefined;
  const hasActions = showSettle || showSnooze || showArchive || showWake || showRestore;

  const actionCount = [showSettle, showSnooze, showArchive, showRestore].filter(Boolean).length;
  const rowStyle: (CSSProperties & {
    '--sidebar-row-end-cover'?: string;
    '--sidebar-row-action-count'?: number;
  }) | undefined = !hasActions ? undefined
    : showWake ? { '--sidebar-row-end-cover': '64px' }
      : { '--sidebar-row-action-count': actionCount };

  const isLocalMainSpace =
    !item.isRemote &&
    (item.spaceKey === MAIN_SPACE_ID ||
      (currentSpaceKey !== undefined && item.spaceKey === currentSpaceKey));
  const shouldShowSpaceStamp = showSpaceLabel && !isLocalMainSpace;

  return (
    <div
      data-flip-key={item.encodedKey}
      data-inbox-row={item.sessionId}
      data-inbox-bucket={bucket}
      data-inbox-space={item.spaceKey}
      data-inbox-unread={item.unread ? 'true' : 'false'}
      data-inbox-focused={focused ? 'true' : undefined}
      data-sidebar-compact-row={hasActions ? '' : undefined}
      data-sidebar-actions-open={snoozeOpen ? '' : undefined}
      style={rowStyle}
      onContextMenu={onContextMenu === undefined ? undefined : (event) => {
        event.preventDefault();
        onContextMenu(event.clientX, event.clientY);
      }}
      className={`group relative rounded-md ${focused ? 'bg-ink/[0.045]' : ''}`}
    >
      <button
        type="button"
        onClick={onOpen}
        aria-current={active ? 'page' : undefined}
        className={`row-interactive flex w-full items-start gap-2 py-1 pr-2 pl-2 touch-input:py-1.5 text-left ${
          subdued ? 'opacity-70 hover:opacity-100' : ''
        }`}
      >
        <span data-inbox-status={life} className="shrink-0">
          <SidebarRowDot signal={hasSignal} kind={sidebarDotKindFromLife(life, { needsYou: item.needsYou })} label={stateWord} />
        </span>
        <span className="min-w-0 flex-1">
          <span
            data-inbox-title
            className={`sidebar-row-title flex min-w-0 items-center gap-1 pr-1 text-[13px] leading-5 font-normal ${emphasis ? 'text-ink' : 'text-ink-soft'}`}
          >
            {isRoom ? <Icon name="room" size={12} className="shrink-0 text-ink-faint" /> : null}
            <span className="min-w-0 flex-1 truncate">
              <ThreadTitle text={displayTitle} />
            </span>
          </span>
          <span
            data-inbox-meta
            className="mt-0.5 flex min-w-0 items-center gap-1 text-[12px] leading-4 text-ink-faint"
          >
            {shouldShowSpaceStamp ? (
              <span data-inbox-space-label className="mr-0.5 inline-flex shrink-0 items-center">
                <SpaceStamp
                  spaceName={item.spaceName !== '' ? item.spaceName : item.spaceKey}
                  isRemote={item.isRemote}
                  offline={spaceOffline}
                  showDot={false}
                  locale={locale}
                />
              </span>
            ) : null}
            {bucket === 'snoozed' && item.snoozedUntil !== undefined ? (
              <span className="shrink-0 tabular-nums text-ink-soft">
                {t('sidebar.inbox.snoozeUntil', { time: formatClock(item.snoozedUntil, locale) })}
              </span>
            ) : (
              <RelativeTime at={item.at} className="shrink-0 tabular-nums" />
            )}
            {showStateWord ? (
              <>
                <span aria-hidden>·</span>
                <span className={`shrink-0 ${stateToneClass}`}>{stateWord}</span>
              </>
            ) : null}
            {item.workspaceName !== undefined && item.workspaceName !== '' ? (
              <>
                <span aria-hidden>·</span>
                <span className="min-w-0 truncate">{item.workspaceName}</span>
              </>
            ) : null}
          </span>
        </span>
      </button>

      {hasActions ? (
        <div
          data-inbox-actions
          data-sidebar-row-actions
          className="absolute top-0.5 right-1 flex items-center transition-opacity duration-[var(--kiki-motion-quick)]"
        >
          {showSettle ? (
            <button
              type="button"
              data-inbox-action="settle"
              aria-label={t('sidebar.inbox.settle')}
              title={`${t('sidebar.inbox.settle')} (e)`}
              onClick={(event) => {
                event.stopPropagation();
                onSettle();
              }}
              className={ACTION_BTN}
            >
              <Icon name="check" size={14} />
            </button>
          ) : null}
          {showSnooze ? (
            <button
              ref={snoozeTriggerRef}
              type="button"
              data-inbox-action="snooze"
              aria-haspopup="menu"
              aria-expanded={snoozeOpen}
              aria-label={t('sidebar.inbox.snooze')}
              title={t('sidebar.inbox.snooze')}
              onClick={(event) => {
                event.stopPropagation();
                setSnoozeOpen((open) => !open);
              }}
              className={ACTION_BTN}
            >
              <Icon name="clock" size={14} />
            </button>
          ) : null}
          {showArchive ? (
            <button
              type="button"
              data-inbox-action="archive"
              aria-label={t('sidebar.inbox.archive')}
              title={`${t('sidebar.inbox.archive')} (a)`}
              onClick={(event) => {
                event.stopPropagation();
                onArchive();
              }}
              className={ACTION_BTN}
            >
              <Icon name="archive" size={14} />
            </button>
          ) : null}
          {showWake ? (
            <button
              type="button"
              data-inbox-action="wake"
              aria-label={t('sidebar.inbox.wakeNow')}
              title={t('sidebar.inbox.wakeNow')}
              onClick={(event) => {
                event.stopPropagation();
                onRestore();
              }}
              className="h-6 rounded-md px-1.5 text-[11.5px] font-normal text-ink-soft transition-colors hover:bg-ink/[0.08] hover:text-ink focus-visible:outline-2 focus-visible:outline-selected-ink"
            >
              {t('sidebar.inbox.wakeNow')}
            </button>
          ) : null}
          {showRestore ? (
            <button
              type="button"
              data-inbox-action="restore"
              aria-label={t('sidebar.inbox.restore')}
              title={t('sidebar.inbox.restore')}
              onClick={(event) => {
                event.stopPropagation();
                onRestore();
              }}
              className={ACTION_BTN}
            >
              <Icon name="archiveRestore" size={14} />
            </button>
          ) : null}
        </div>
      ) : null}

      {snoozeOpen && onSnooze !== undefined ? (
        <SidebarSnoozePopover
          anchorRef={snoozeTriggerRef}
          onSelect={(preset) => { onSnooze(preset); }}
          onClose={() => { setSnoozeOpen(false); }}
        />
      ) : null}
    </div>
  );
}
