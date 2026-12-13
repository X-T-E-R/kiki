import { memo, useCallback, useEffect, useRef, useSyncExternalStore } from 'react';

import { useI18n } from '../i18n';

function isDocumentHidden(): boolean {
  return typeof document !== 'undefined' && (document.hidden || document.visibilityState === 'hidden');
}

function clock(intervalMs: number) {
  let current = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;
  let visibilityBound = false;
  const listeners = new Set<() => void>();
  const stop = () => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  const tick = () => {
    current = Date.now();
    for (const active of listeners) active();
  };
  const start = () => {
    if (timer !== undefined || listeners.size === 0) return;
    if (isDocumentHidden()) return;
    current = Date.now();
    timer = setInterval(tick, intervalMs);
  };
  const onVisibility = () => {
    if (listeners.size === 0) return;
    if (isDocumentHidden()) {
      stop();
    } else {
      tick();
      start();
    }
  };
  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      if (!visibilityBound && typeof document !== 'undefined') {
        visibilityBound = true;
        document.addEventListener('visibilitychange', onVisibility);
      }
      start();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stop();
      };
    },
    getSnapshot: () => current,
  };
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1_000;
const seconds = clock(1_000);
const minutes = clock(60_000);
const secondsSubscribe = (listener: () => void): (() => void) => seconds.subscribe(listener);
const secondsSnapshot = (): number => seconds.getSnapshot();
const minutesSubscribe = (listener: () => void): (() => void) => minutes.subscribe(listener);
const minutesSnapshot = (): number => minutes.getSnapshot();

const idleSubscribe = (): (() => void) => () => {};
const idleSnapshot = (): number => 0;

const COUNTDOWN_SECONDS_WINDOW_MS = 120_000;

/** Shared second clock for live elapsed-duration and countdown displays. */
export function useNow(enabled = true): number {
  return useSyncExternalStore(
    enabled ? secondsSubscribe : idleSubscribe,
    secondsSnapshot,
    secondsSnapshot,
  );
}

/** Shared minute clock for coarse timelines and >2m schedules. */
export function useMinuteNow(enabled = true): number {
  return useSyncExternalStore(
    enabled ? minutesSubscribe : idleSubscribe,
    minutesSnapshot,
    minutesSnapshot,
  );
}

/**
 * Adaptive countdown clock for `timeUntil(at)`: silent when disabled, absent,
 * or expired; subscribes to the 1-minute clock while >2m remain and upgrades
 * to the 1-second clock only inside the final 2 minutes.
 */
export function useCountdownNow(at: string | null | undefined, enabled = true): number {
  const targetMs = enabled && at !== null && at !== undefined ? Date.parse(at) : Number.NaN;
  const remainingMs = Number.isNaN(targetMs) ? -1 : targetMs - Date.now();
  const mode = !enabled || remainingMs <= 0
    ? 'idle'
    : remainingMs <= COUNTDOWN_SECONDS_WINDOW_MS
      ? 'seconds'
      : 'minutes';
  const subscribe = mode === 'seconds' ? secondsSubscribe : mode === 'minutes' ? minutesSubscribe : idleSubscribe;
  const getSnapshot = mode === 'seconds' ? secondsSnapshot : mode === 'minutes' ? minutesSnapshot : idleSnapshot;
  const value = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return mode === 'idle' ? Date.now() : value;
}

/**
 * Live milliseconds since `anchor`, ticking once a second. Only a caller with
 * an anchor joins the clock, so a list can hand this to every row and pay a
 * re-render per second for the running ones alone.
 */
export function useElapsedSince(anchor: number | undefined): number | undefined {
  const ticking = anchor !== undefined;
  const now = useSyncExternalStore(
    ticking ? secondsSubscribe : idleSubscribe,
    ticking ? secondsSnapshot : idleSnapshot,
    ticking ? secondsSnapshot : idleSnapshot,
  );
  return anchor === undefined ? undefined : Math.max(0, now - anchor);
}

/**
 * Relative time that keeps aging ("just now" → "2m ago") instead of freezing
 * at the value computed on first render. Timestamps older than a week render a
 * fixed calendar date and need no timer subscription.
 */
export function RelativeTime({ at, className }: { readonly at: string; readonly className?: string }) {
  const { time } = useI18n();
  const ageMs = Date.now() - Date.parse(at);
  const recent = ageMs < 60_000;
  const staticDate = Number.isNaN(ageMs) || ageMs >= SEVEN_DAYS_MS;
  useSyncExternalStore(
    staticDate ? idleSubscribe : recent ? secondsSubscribe : minutesSubscribe,
    staticDate ? idleSnapshot : recent ? secondsSnapshot : minutesSnapshot,
    staticDate ? idleSnapshot : recent ? secondsSnapshot : minutesSnapshot,
  );
  return <span className={className}>{time.relativeTime(at)}</span>;
}

export interface ElapsedClockProps {
  /** Anchor epoch ms for elapsed-time formatting (`Math.max(0, now - startedAt)`). */
  readonly startedAt?: number;
  /** Formats elapsed milliseconds since `startedAt`. Returning `''` pairs cleanly with `empty:hidden`. */
  readonly format?: (elapsedMs: number) => string;
  /** Formats the live epoch timestamp directly when copy depends on multiple anchors (e.g. elapsed + quiet age). */
  readonly formatNow?: (now: number) => string;
  /** Enables direct-DOM 1Hz ticks on the shared seconds clock (paused while `document.hidden`). */
  readonly active?: boolean;
  /** Optional external subscription that triggers an immediate direct-DOM refresh without re-rendering React. */
  readonly refreshSubscribe?: (listener: () => void) => () => void;
  readonly className?: string;
  readonly 'aria-hidden'?: boolean | 'true' | 'false';
  readonly 'data-elapsed-clock'?: string | boolean;
}

/**
 * Direct-DOM live elapsed timer (T3 Code `tickTextContent` pattern):
 * renders an accurate initial/SSR string on first paint, then mutates
 * `ref.current.textContent` on the shared 1s clock with zero React re-renders.
 */
export const ElapsedClock = memo(function ElapsedClock({
  startedAt,
  format,
  formatNow,
  active = true,
  refreshSubscribe,
  className,
  'aria-hidden': ariaHidden,
  'data-elapsed-clock': dataElapsedClock,
}: ElapsedClockProps) {
  const spanRef = useRef<HTMLSpanElement>(null);
  const compute = useCallback(
    (now: number): string => {
      if (formatNow !== undefined) return formatNow(now);
      if (startedAt === undefined) return '';
      const elapsed = Math.max(0, now - startedAt);
      return format !== undefined ? format(elapsed) : `${Math.floor(elapsed / 1000)}s`;
    },
    [format, formatNow, startedAt],
  );
  const computeRef = useRef(compute);
  computeRef.current = compute;

  useEffect(() => {
    const el = spanRef.current;
    if (el === null) return;
    const text = computeRef.current(Date.now());
    if (el.textContent !== text) el.textContent = text;
  }, [compute]);

  const shouldTick = active && (formatNow !== undefined || startedAt !== undefined);
  useEffect(() => {
    if (!shouldTick) return undefined;
    const syncText = () => {
      const el = spanRef.current;
      if (el === null) return;
      const next = computeRef.current(Date.now());
      if (el.textContent !== next) el.textContent = next;
    };
    const unsubscribeSeconds = seconds.subscribe(syncText);
    const unsubscribeRefresh = refreshSubscribe?.(syncText);
    return () => {
      unsubscribeSeconds();
      unsubscribeRefresh?.();
    };
  }, [shouldTick, refreshSubscribe]);

  return (
    <span
      ref={spanRef}
      aria-hidden={ariaHidden}
      data-elapsed-clock={dataElapsedClock}
      className={className}
    >
      {compute(Date.now())}
    </span>
  );
});
