import { useRef, useState, useSyncExternalStore } from 'react';
import { Popover } from '@base-ui/react/popover';
import { setPersonaSortBy, type PersonaSortOrder } from '@kiki/session-core/settings';

import { useI18n } from '../../i18n';
import { floatingSurfaceZIndex } from '../../lib/uiBusy';
import { Icon } from '../icons';
import { POPOVER_SURFACE_CLASS } from '../SearchableSelect';

/** Persisted user-chosen persona ordering shared across sidebar and `/personas`. */
export const SIDEBAR_PERSONA_ORDER_KEY = 'kiki.sidebar.personaOrder';

const PERSONA_NAME_COLLATOR = new Intl.Collator(['zh-CN', 'en'], {
  numeric: true,
  sensitivity: 'base',
});

export function comparePersonaNames(a: { readonly id: string; readonly name: string }, b: { readonly id: string; readonly name: string }): number {
  const byName = PERSONA_NAME_COLLATOR.compare(a.name.trim(), b.name.trim());
  if (byName !== 0) return byName;
  return PERSONA_NAME_COLLATOR.compare(a.id, b.id);
}

export function readSavedPersonaOrder(): string[] {
  try {
    const raw = localStorage.getItem(SIDEBAR_PERSONA_ORDER_KEY);
    if (raw === null || raw === '') return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of parsed) {
      if (typeof entry === 'string' && entry.trim() !== '' && !seen.has(entry)) {
        seen.add(entry);
        out.push(entry);
      }
    }
    return out;
  } catch {
    return [];
  }
}

const orderListeners = new Set<() => void>();
let cachedOrderRaw: string | null | undefined;
let cachedOrderSnapshot: readonly string[] = [];

function readCachedOrderSnapshot(): readonly string[] {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(SIDEBAR_PERSONA_ORDER_KEY);
  } catch {
    raw = null;
  }
  if (raw === cachedOrderRaw) return cachedOrderSnapshot;
  cachedOrderRaw = raw;
  cachedOrderSnapshot = readSavedPersonaOrder();
  return cachedOrderSnapshot;
}

function publishOrderChange(): void {
  cachedOrderRaw = undefined;
  readCachedOrderSnapshot();
  for (const listener of orderListeners) listener();
}

function handleOrderStorageEvent(event: StorageEvent): void {
  if (event.key !== null && event.key !== SIDEBAR_PERSONA_ORDER_KEY) return;
  publishOrderChange();
}

let orderStorageListening = false;

export function subscribeSavedPersonaOrder(listener: () => void): () => void {
  orderListeners.add(listener);
  if (orderListeners.size === 1 && !orderStorageListening && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', handleOrderStorageEvent);
    orderStorageListening = true;
  }
  return () => {
    orderListeners.delete(listener);
    if (orderListeners.size === 0 && orderStorageListening && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('storage', handleOrderStorageEvent);
      orderStorageListening = false;
    }
  };
}

export function writeSavedPersonaOrder(order: readonly string[]): void {
  try {
    if (order.length === 0) {
      localStorage.removeItem(SIDEBAR_PERSONA_ORDER_KEY);
    } else {
      localStorage.setItem(SIDEBAR_PERSONA_ORDER_KEY, JSON.stringify(order));
    }
  } catch {
    // Ignore storage quota or sandbox errors.
  }
  publishOrderChange();
}

export function clearSavedPersonaOrder(): void {
  writeSavedPersonaOrder([]);
}

const SERVER_EMPTY_ORDER: readonly string[] = [];

export function useSavedPersonaOrder(): readonly string[] {
  return useSyncExternalStore(
    subscribeSavedPersonaOrder,
    readCachedOrderSnapshot,
    () => SERVER_EMPTY_ORDER,
  );
}

export function reorderPersonaIds(
  currentIds: readonly string[],
  draggedId: string,
  targetId: string,
  position: 'before' | 'after',
): string[] {
  if (draggedId === targetId) return [...currentIds];
  const fromIndex = currentIds.indexOf(draggedId);
  const toIndex = currentIds.indexOf(targetId);
  if (fromIndex < 0 || toIndex < 0) return [...currentIds];
  const next = currentIds.filter((id) => id !== draggedId);
  const anchorIndex = next.indexOf(targetId);
  if (anchorIndex < 0) return [...currentIds];
  const insertAt = position === 'before' ? anchorIndex : anchorIndex + 1;
  next.splice(insertAt, 0, draggedId);
  return next;
}

export interface OrderablePersona {
  readonly id: string;
  readonly name: string;
  readonly archived?: boolean;
  readonly lastActivityAt?: number;
  readonly updatedAt?: string;
}

export interface PersonaSortOptions {
  readonly sortBy?: PersonaSortOrder;
  readonly savedOrder?: readonly string[];
  readonly activityAtById?: ReadonlyMap<string, number>;
}

function activityTimestampOf(item: OrderablePersona, activityAtById?: ReadonlyMap<string, number>): number {
  const fromMap = activityAtById?.get(item.id) ?? 0;
  const fromField = item.lastActivityAt ?? 0;
  const fromUpdated = item.updatedAt !== undefined ? Date.parse(item.updatedAt) : 0;
  return Math.max(
    Number.isFinite(fromMap) ? fromMap : 0,
    Number.isFinite(fromField) ? fromField : 0,
    Number.isFinite(fromUpdated) ? fromUpdated : 0,
  );
}

/**
 * Dual-mode persona sorting shared by sidebar and `/personas`:
 * - `'name'` (default): strictly fixed order — never jumps on background
 *   activity, unread, or active session changes. Respects user drag order
 *   (`savedOrder`) verbatim and appends unranked personas in natural
 *   locale-aware name order (`Intl.Collator`).
 * - `'activity'`: descending by latest conversation trigger/activity time,
 *   tie-breaking by natural name order.
 */
export function orderPersonasByMode<T extends OrderablePersona>(
  items: readonly T[],
  options: PersonaSortOptions = {},
): T[] {
  const sortBy: PersonaSortOrder = options.sortBy ?? 'name';
  const savedOrder = options.savedOrder ?? [];
  const compareArchivedFirst = (a: T, b: T): number => Number(a.archived === true) - Number(b.archived === true);

  if (sortBy === 'activity') {
    return items.toSorted((a, b) => {
      const archivedDiff = compareArchivedFirst(a, b);
      if (archivedDiff !== 0) return archivedDiff;
      const timeDiff = activityTimestampOf(b, options.activityAtById) - activityTimestampOf(a, options.activityAtById);
      if (timeDiff !== 0) return timeDiff;
      return comparePersonaNames(a, b);
    });
  }

  if (savedOrder.length === 0) {
    return items.toSorted((a, b) => compareArchivedFirst(a, b) || comparePersonaNames(a, b));
  }

  const rank = new Map<string, number>();
  savedOrder.forEach((id, index) => { rank.set(id, index); });
  return items.toSorted((a, b) => {
    const archivedDiff = compareArchivedFirst(a, b);
    if (archivedDiff !== 0) return archivedDiff;
    const aRank = rank.get(a.id);
    const bRank = rank.get(b.id);
    if (aRank !== undefined && bRank !== undefined) return aRank - bRank;
    if (aRank !== undefined) return -1;
    if (bRank !== undefined) return 1;
    return comparePersonaNames(a, b);
  });
}

export function PersonaSortPopover({
  sortBy,
  hasCustomOrder,
  triggerClassName,
  align = 'end',
}: {
  readonly sortBy: PersonaSortOrder;
  readonly hasCustomOrder: boolean;
  readonly triggerClassName: string;
  readonly align?: 'start' | 'end';
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        ref={triggerRef}
        type="button"
        data-persona-sort-trigger
        data-persona-sort-current={sortBy}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('persona.sort.aria')}
        title={t('persona.sort.aria')}
        className={triggerClassName}
      >
        <Icon name="sort" size={14} />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          anchor={triggerRef}
          side="bottom"
          align={align}
          sideOffset={4}
          collisionPadding={8}
          positionMethod="fixed"
          style={{ zIndex: floatingSurfaceZIndex(triggerRef.current) }}
        >
          <Popover.Popup
            role="menu"
            data-persona-sort-menu
            aria-label={t('persona.sort.aria')}
            className={`anim-enter w-56 p-1 outline-none ${POPOVER_SURFACE_CLASS}`}
          >
            {(['name', 'activity'] as const).map((option) => {
              const active = sortBy === option;
              return (
                <button
                  key={option}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  data-persona-sort-option={option}
                  onClick={() => {
                    setPersonaSortBy(option);
                    setOpen(false);
                  }}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-[12.5px] leading-5 text-ink transition-colors hover:bg-ink/[0.05] focus-visible:bg-ink/[0.05] focus-visible:outline-none pointer-coarse:min-h-11"
                >
                  <span className="min-w-0 truncate">{t(option === 'name' ? 'persona.sort.name' : 'persona.sort.activity')}</span>
                  <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-selected-ink">
                    {active ? <Icon name="check" size={12} /> : null}
                  </span>
                </button>
              );
            })}
            {sortBy === 'name' && hasCustomOrder ? (
              <>
                <div role="separator" className="my-1 border-t border-hairline" />
                <button
                  type="button"
                  role="menuitem"
                  data-persona-sort-reset
                  onClick={() => {
                    clearSavedPersonaOrder();
                    setOpen(false);
                  }}
                  className="flex w-full cursor-pointer items-center rounded-md px-2.5 py-1.5 text-left text-[12.5px] leading-5 text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:bg-ink/[0.05] focus-visible:outline-none pointer-coarse:min-h-11"
                >
                  {t('persona.sort.resetNameOrder')}
                </button>
              </>
            ) : null}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
