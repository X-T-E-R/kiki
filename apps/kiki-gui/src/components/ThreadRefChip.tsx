/**
 * Thread reference chip — a link to another Kiki thread, shown the same way in
 * the composer (tray, removable) and in the sent user bubble (inline, opens the
 * thread). Reads as a quiet token: status dot, title (short id when untitled),
 * the workspace in faint type. It sits inside prose, so it stays one line high
 * and never takes more width than a long title needs.
 *
 * Right-click (or the context-menu key) opens the chip menu: "Open a room
 * with these threads" takes every thread linked in the same message, plus
 * the conversation it sits in when that is known.
 */

import { useState, type ReactNode } from 'react';
import { useParams } from 'react-router-dom';

import { findConversationRefs, shortThreadId, threadRefLink, threadRefStatusOf } from '@kiki/session-core/composer';
import { conversationRefLink } from '@kiki/session-core/sessions';
import { useI18n } from '../i18n';
import { lazyComponent } from '../lib/lazyComponent';
import { lifeOf } from '../lib/motion';
import { useRoomRefDirectory, type RoomRefDirectoryEntry } from '../lib/roomRefs';
import { useThreadRefDirectory, type ThreadRefEntry } from '../lib/threadRefs';
import { useGuardedNavigate } from './dirtyGuard';
import { Icon } from './icons';
import { LifeMark } from './LifeMark';
import { MiniContextMenu } from './MiniContextMenu';
import { roomEligibleThreads, useThreadCommsEnabled } from './room/threadRooms';

const LazyNewThreadRoomDialog = lazyComponent(() =>
  import('./room/ThreadRoomDialogs').then((m) => m.NewThreadRoomDialog),
);

if (import.meta.env.MODE === 'test') {
  await LazyNewThreadRoomDialog.preload();
}

/**
 * Room reference chip — the room counterpart of `ThreadRefChip`, shown the same
 * way in the composer tray (removable) and inside a sent user bubble (links).
 * A room has no run state, so instead of a status dot it shows its member count
 * and the `#` mark; a room the client cannot resolve falls back to the raw id
 * and still links, because the link is the user's own text.
 */
export function RoomRefChip({
  roomId,
  entry,
  onRemove,
  inline = false,
  href: suppliedHref,
}: {
  roomId: string;
  entry: RoomRefDirectoryEntry;
  onRemove?: () => void;
  inline?: boolean;
  href?: string;
}) {
  const { t, tp } = useI18n();
  const navigate = useGuardedNavigate();
  const href = suppliedHref ?? conversationRefLink('room', roomId);
  const label = entry.name ?? roomId;
  const spaceLabel = entry.spaceLabel?.trim() === '' ? undefined : entry.spaceLabel?.trim();
  const members = entry.memberCount;
  const tooltip = [
    spaceLabel,
    label,
    members === undefined ? undefined : tp('roomRef.members', members),
    roomId,
  ].filter((part): part is string => part !== undefined).join(' · ');
  const body = (
    <>
      <span aria-hidden className="flex h-3 w-3 shrink-0 items-center justify-center">
        <Icon name="room" size={12} className="text-ink-faint" />
      </span>
      {spaceLabel === undefined ? null : (
        <span className="shrink-0 rounded bg-ink/[0.06] px-1 py-0.5 text-[10.5px] font-medium text-ink-muted">
          {spaceLabel}
        </span>
      )}
      <span className="min-w-0 truncate font-normal text-ink">{label}</span>
      {members === undefined ? null : <span className="shrink-0 tabular-nums text-ink-faint">{tp('roomRef.members', members)}</span>}
    </>
  );
  const shape = inline
    ? 'mx-0.5 inline-flex h-[22px] max-w-[18rem] translate-y-[-1px] items-center gap-1 rounded-md bg-paper/80 px-1.5 align-middle text-[12.5px] leading-none shadow-[inset_0_0_0_1px_var(--color-hairline)]'
    : 'context-chip anim-enter flex h-8 max-w-[18rem] min-w-0 items-center gap-1.5 rounded-[10px] bg-ink/[0.045] pl-2 text-[12px]';
  if (onRemove !== undefined) {
    return (
      <span data-room-ref-chip={roomId} title={tooltip} className={`${shape} pr-1`}>
        {body}
        <button
          type="button"
          aria-label={t('roomRef.remove', { title: label })}
          title={t('roomRef.remove', { title: label })}
          onClick={onRemove}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-faint transition-colors hover:bg-ink/[0.07] hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none"
        >
          <Icon name="close" size={12} />
        </button>
      </span>
    );
  }
  return (
    <a
      href={href}
      data-room-ref-chip={roomId}
      title={tooltip}
      aria-label={t('roomRef.open', { title: label })}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
        event.preventDefault();
        void navigate(href);
      }}
      className={`${shape} ${inline ? '' : 'pr-3'} no-underline transition-colors hover:bg-paper focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none`}
    >
      {body}
    </a>
  );
}

export function ThreadRefChip({
  sessionId,
  entry,
  onRemove,
  inline = false,
  group,
  href: suppliedHref,
}: {
  sessionId: string;
  entry: ThreadRefEntry;
  /** Every thread linked alongside this one (the same draft or message). */
  group?: readonly ThreadRefEntry[];
  /** Composer tray: the × removes the link from the draft. */
  onRemove?: () => void;
  /** Inside a user bubble: sized to the running text. */
  inline?: boolean;
  href?: string;
}) {
  const { t } = useI18n();
  const navigate = useGuardedNavigate();
  const href = suppliedHref ?? threadRefLink(
    sessionId,
    entry.connectionId !== undefined
      ? { connectionId: entry.connectionId }
      : entry.localHomeId !== undefined
        ? { localHomeId: entry.localHomeId }
        : undefined,
  );
  const session = entry.session;
  const title = session !== undefined && session.title.trim() !== '' ? session.title.trim() : undefined;
  const label = title ?? t('threadRef.unknown', { id: shortThreadId(sessionId) });
  const spaceLabel = entry.spaceLabel;
  const status = threadRefStatusOf(session);
  const statusText = t(`threadRef.status.${status}`);
  const workspace = entry.workspace?.name;
  const life = session === undefined ? 'idle' : lifeOf(session);
  const tooltip = [spaceLabel, label, workspace, session === undefined ? t('threadRef.notLoaded') : statusText, sessionId]
    .filter((part) => part !== undefined)
    .join(' · ');
  const room = useChipRoomMenu(entry, group);
  const body = (
    <>
      {/* Status dot slot: always reserved so chips line up; idle draws a
          hollow ring, so the dot never means "nothing here". */}
      <span aria-hidden className="flex h-3 w-3 shrink-0 items-center justify-center">
        {life === 'idle' ? (
          <span className="h-[6px] w-[6px] rounded-full border border-ink-faint/70" />
        ) : (
          <LifeMark markId={`ref:${sessionId}`} life={life} still className="h-[6px] w-[6px]" tone={life === 'waiting' ? 'bg-attention' : undefined} />
        )}
      </span>
      {spaceLabel !== undefined ? (
        <>
          <span data-thread-ref-space className="max-w-[11rem] shrink-0 truncate font-normal text-ink-soft">{spaceLabel}</span>
          <span aria-hidden className="shrink-0 text-ink-faint">·</span>
        </>
      ) : null}
      <span className="min-w-0 truncate font-normal text-ink">{label}</span>
      {workspace !== undefined ? <span className="shrink-0 text-ink-faint">{workspace}</span> : null}
    </>
  );
  const maxWidth = spaceLabel !== undefined ? 'max-w-[26rem]' : 'max-w-[18rem]';
  const shape = inline
    ? `mx-0.5 inline-flex h-[22px] ${maxWidth} translate-y-[-1px] items-center gap-1 rounded-md bg-paper/80 px-1.5 align-middle text-[12.5px] leading-none shadow-[inset_0_0_0_1px_var(--color-hairline)]`
    : `context-chip anim-enter flex h-8 ${maxWidth} min-w-0 items-center gap-1.5 rounded-[10px] bg-ink/[0.045] pl-2 text-[12px]`;
  if (onRemove !== undefined) {
    return (
      <span data-thread-ref-chip={sessionId} data-thread-ref-status={status} title={tooltip} className={`${shape} pr-1`} onContextMenu={room.onContextMenu}>
        <Icon name="thread" size={12} className="shrink-0 text-ink-faint" />
        {body}
        <span className="sr-only">{statusText}</span>
        <button
          type="button"
          aria-label={t('threadRef.remove', { title: label })}
          title={t('threadRef.remove', { title: label })}
          onClick={onRemove}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-ink-faint transition-colors hover:bg-ink/[0.07] hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none"
        >
          <Icon name="close" size={12} />
        </button>
        {room.overlay}
      </span>
    );
  }
  return (
    <>
    <a
      href={href}
      data-thread-ref-chip={sessionId}
      data-thread-ref-status={status}
      title={tooltip}
      aria-label={`${t('threadRef.open', { title: label })} · ${statusText}`}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
        event.preventDefault();
        void navigate(href);
      }}
      onContextMenu={room.onContextMenu}
      className={`${shape} ${inline ? '' : 'pr-3'} no-underline transition-colors hover:bg-paper focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none`}
    >
      {body}
    </a>
    {room.overlay}
    </>
  );
}

/**
 * The chip's context menu and the dialog its entry opens. The dialog state
 * lives here on the chip, not inside the menu: MiniContextMenu closes (and
 * unmounts) before it runs an entry, so a dialog owned by the menu would be
 * discarded in the same batch and never mount.
 */
function useChipRoomMenu(entry: ThreadRefEntry, group: readonly ThreadRefEntry[] | undefined) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [newRoom, setNewRoom] = useState(false);
  const onContextMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    setMenu({ x: event.clientX, y: event.clientY });
  };
  const overlay = (
    <>
      {menu === null ? null : (
        <ChipRoomMenu x={menu.x} y={menu.y} onClose={() => { setMenu(null); }}
          onNewRoom={() => { setMenu(null); setNewRoom(true); }} />
      )}
      {newRoom ? <ChipNewRoomDialog entry={entry} group={group} onClose={() => { setNewRoom(false); }} /> : null}
    </>
  );
  return { onContextMenu, overlay };
}

function ChipRoomMenu({ x, y, onClose, onNewRoom }: {
  readonly x: number;
  readonly y: number;
  readonly onClose: () => void;
  readonly onNewRoom: () => void;
}) {
  const { t } = useI18n();
  const commsEnabled = useThreadCommsEnabled();
  return (
    <MiniContextMenu x={x} y={y} ariaLabel={t('room.withThreads')} overlayId="thread-ref-chip-menu" dataAttribute="data-thread-ref-chip-menu"
      onClose={onClose}
      entries={commsEnabled === false
        ? [{ key: 'room-comms-off', label: t('room.commsOffShort'), run: () => undefined }]
        : [{ key: 'room-with-threads', label: t('room.withThreads'), run: onNewRoom }]} />
  );
}

/** The menu's new-room dialog: the same thread set the menu computed from. */
function ChipNewRoomDialog({ entry, group, onClose }: {
  readonly entry: ThreadRefEntry;
  readonly group: readonly ThreadRefEntry[] | undefined;
  readonly onClose: () => void;
}) {
  const { id: currentId } = useParams();
  const current = useThreadRefDirectory(currentId === undefined ? [] : [currentId]).lookup(currentId ?? '').session;
  const linked = [...(group ?? [entry]), entry].flatMap((item) => item.session === undefined ? [] : [item.session]);
  const threads = roomEligibleThreads([...new Map([...(current === undefined ? [] : [current]), ...linked].map((item) => [item.id, item])).values()]);
  return <LazyNewThreadRoomDialog threads={threads} onClose={onClose} />;
}

/**
 * User-bubble projection: every thread and room link in `text` becomes an
 * inline chip; the text between links goes through `projectSegment` (the
 * `@agent` chips). Both kinds come from one scan, so a draft that links a
 * thread and a room interleaves them in the order they were written.
 */
export function ThreadRefText({
  text,
  projectSegment,
}: {
  text: string;
  projectSegment: (segment: string) => ReactNode;
}) {
  const refs = findConversationRefs(text);
  const threads = refs.filter((ref) => ref.kind === 'session');
  const directory = useThreadRefDirectory(
    threads.map((ref) => ref.id),
    undefined,
    undefined,
    undefined,
    { refs: threads },
  );
  const roomRefs = refs.filter((ref) => ref.kind === 'room');
  const rooms = useRoomRefDirectory(
    roomRefs.map((ref) => ref.id),
    undefined,
    { refs: roomRefs },
  );
  if (refs.length === 0) return <>{projectSegment(text)}</>;
  const group = threads.map((ref) => directory.lookup(ref.id, ref));
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const ref of refs) {
    if (ref.start > cursor) parts.push(<span key={`t-${cursor}`}>{projectSegment(text.slice(cursor, ref.start))}</span>);
    parts.push(ref.kind === 'room'
      ? <RoomRefChip key={`r-${ref.start}`} roomId={ref.id} entry={rooms.lookup(ref.id, ref)} href={ref.href} inline />
      : <ThreadRefChip key={`r-${ref.start}`} sessionId={ref.id} entry={directory.lookup(ref.id, ref)} group={group} href={ref.href} inline />);
    cursor = ref.end;
  }
  if (cursor < text.length) parts.push(<span key={`t-${cursor}`}>{projectSegment(text.slice(cursor))}</span>);
  return <>{parts}</>;
}
