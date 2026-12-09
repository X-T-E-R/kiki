export type MacImeResyncReason =
  | 'moved'
  | 'resize'
  | 'resized'
  | 'enter-full-screen'
  | 'leave-full-screen'
  | 'maximize'
  | 'unmaximize'
  | 'restore'
  | 'show'
  | 'focus'
  | 'zoom'
  | 'display-metrics';

export interface MacImeWindowLike {
  isDestroyed(): boolean;
  isVisible(): boolean;
  isFocused(): boolean;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface MacImeScreenLike {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface MacImeResyncOptions {
  readonly platform?: NodeJS.Platform;
  readonly screen?: MacImeScreenLike;
  readonly sendImeResync: () => void;
  readonly debounceMs?: number;
  readonly settleMs?: number;
}

export interface MacImeResyncHandle {
  trigger(reason: MacImeResyncReason): void;
  dispose(): void;
}

const DEFAULT_DEBOUNCE_MS = 40;
const DEFAULT_SETTLE_MS = 120;

const WINDOW_EVENTS: ReadonlyArray<readonly [event: string, reason: MacImeResyncReason]> = [
  ['moved', 'moved'],
  ['resize', 'resize'],
  ['resized', 'resized'],
  ['enter-full-screen', 'enter-full-screen'],
  ['leave-full-screen', 'leave-full-screen'],
  ['maximize', 'maximize'],
  ['unmaximize', 'unmaximize'],
  ['restore', 'restore'],
  ['show', 'show'],
  ['focus', 'focus'],
];

const SCREEN_EVENTS: readonly string[] = [
  'display-metrics-changed',
  'display-added',
  'display-removed',
];

function detachListener(
  emitter: { removeListener?(event: string, listener: (...args: unknown[]) => void): unknown; off?(event: string, listener: (...args: unknown[]) => void): unknown },
  event: string,
  listener: (...args: unknown[]) => void,
): void {
  if (typeof emitter.removeListener === 'function') {
    emitter.removeListener(event, listener);
  } else if (typeof emitter.off === 'function') {
    emitter.off(event, listener);
  }
}

/**
 * Keeps macOS `RenderWidgetHostViewMac` / `NSTextInputClient` caret bounds
 * synchronized across window moves, resizes, fullscreen Space transitions,
 * zoom factor changes, focus restores, and display metric changes.
 *
 * Strictly a no-op outside `darwin`.
 */
export function attachMacImeResync(
  win: MacImeWindowLike,
  options: MacImeResyncOptions,
): MacImeResyncHandle {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') {
    return {
      trigger: () => undefined,
      dispose: () => undefined,
    };
  }

  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
  let disposed = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = (): void => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  };

  const emitNow = (): void => {
    if (disposed || win.isDestroyed() || !win.isVisible()) return;
    options.sendImeResync();
  };

  const scheduleSettle = (): void => {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
    }
    settleTimer = setTimeout(() => {
      settleTimer = null;
      emitNow();
    }, settleMs);
  };

  const trigger = (reason: MacImeResyncReason): void => {
    if (disposed || win.isDestroyed()) return;
    if (reason !== 'show' && !win.isVisible()) return;

    if (reason === 'resize' || reason === 'display-metrics') {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
      }
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        emitNow();
      }, debounceMs);
      return;
    }

    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    emitNow();
    scheduleSettle();
  };

  const registeredWinListeners: Array<readonly [string, (...args: unknown[]) => void]> = [];
  for (const [event, reason] of WINDOW_EVENTS) {
    const listener = (): void => {
      trigger(reason);
    };
    win.on(event, listener);
    registeredWinListeners.push([event, listener]);
  }

  const registeredScreenListeners: Array<readonly [string, (...args: unknown[]) => void]> = [];
  if (options.screen !== undefined) {
    for (const event of SCREEN_EVENTS) {
      const listener = (): void => {
        trigger('display-metrics');
      };
      options.screen.on(event, listener);
      registeredScreenListeners.push([event, listener]);
    }
  }

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearTimers();
    for (const [event, listener] of registeredWinListeners) {
      detachListener(win, event, listener);
    }
    registeredWinListeners.length = 0;
    if (options.screen !== undefined) {
      for (const [event, listener] of registeredScreenListeners) {
        detachListener(options.screen, event, listener);
      }
    }
    registeredScreenListeners.length = 0;
  };

  const onClosed = (): void => {
    dispose();
  };
  win.on('closed', onClosed);
  registeredWinListeners.push(['closed', onClosed]);

  return { trigger, dispose };
}
