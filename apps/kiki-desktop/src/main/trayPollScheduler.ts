export interface TrayPollOutcome {
  readonly changed?: boolean;
  readonly active?: boolean;
}

export interface TrayPollSchedulerOptions {
  readonly poll: () => Promise<TrayPollOutcome | void> | TrayPollOutcome | void;
  readonly baseIntervalMs?: number;
  readonly maxIntervalMs?: number;
  readonly onError?: (error: unknown) => void;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface TrayPollIntervals {
  readonly baseIntervalMs: number;
  readonly maxIntervalMs: number;
}

export const DEFAULT_TRAY_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_TRAY_POLL_MAX_INTERVAL_MS = 60_000;
export const DEFAULT_DAEMON_HEALTH_POLL_INTERVAL_MS = 15_000;
export const TRAY_POLL_BACKOFF_FACTOR = 3;

function parseEnvDuration(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (trimmed === '') return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

export function resolveTrayPollIntervals(
  env: Readonly<Record<string, string | undefined>> = process.env,
): TrayPollIntervals {
  const baseIntervalMs = parseEnvDuration(env['KIKI_DESKTOP_TRAY_POLL_MS'], DEFAULT_TRAY_POLL_INTERVAL_MS);
  const configuredMax = parseEnvDuration(env['KIKI_DESKTOP_TRAY_POLL_MAX_MS'], DEFAULT_TRAY_POLL_MAX_INTERVAL_MS);
  return { baseIntervalMs, maxIntervalMs: Math.max(baseIntervalMs, configuredMax) };
}

export function resolveDaemonHealthPollIntervalMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  return parseEnvDuration(env['KIKI_DESKTOP_DAEMON_HEALTH_POLL_MS'], DEFAULT_DAEMON_HEALTH_POLL_INTERVAL_MS);
}

export class TrayPollScheduler {
  private readonly poll: () => Promise<TrayPollOutcome | void> | TrayPollOutcome | void;
  private readonly baseIntervalMs: number;
  private readonly maxIntervalMs: number;
  private readonly onError: ((error: unknown) => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private dirty = false;
  private started = false;
  private stopped = false;
  private idleLevel = 0;
  private resetAfterPass = false;

  constructor(options: TrayPollSchedulerOptions) {
    const resolved = resolveTrayPollIntervals(options.env);
    const base = options.baseIntervalMs ?? resolved.baseIntervalMs;
    this.baseIntervalMs = Math.max(0, Math.floor(base));
    const max = options.maxIntervalMs
      ?? (options.baseIntervalMs !== undefined
        ? Math.max(this.baseIntervalMs, DEFAULT_TRAY_POLL_MAX_INTERVAL_MS)
        : resolved.maxIntervalMs);
    this.maxIntervalMs = Math.max(this.baseIntervalMs, Math.floor(max));
    this.poll = options.poll;
    this.onError = options.onError;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.idleLevel = 0;
    if (this.baseIntervalMs <= 0) return;
    this.schedule(this.baseIntervalMs);
  }

  markDirty(): void {
    if (!this.started || this.stopped) return;
    this.idleLevel = 0;
    this.resetAfterPass = true;
    if (this.running) {
      this.dirty = true;
      return;
    }
    this.schedule(0);
  }

  reset(): void {
    if (!this.started || this.stopped) return;
    this.idleLevel = 0;
    this.resetAfterPass = true;
    if (this.running || this.baseIntervalMs <= 0) return;
    this.schedule(this.baseIntervalMs);
  }

  stop(): void {
    this.stopped = true;
    this.dirty = false;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private nextDelayMs(): number {
    if (this.baseIntervalMs <= 0) return 0;
    if (this.idleLevel <= 0) return this.baseIntervalMs;
    const factor = TRAY_POLL_BACKOFF_FACTOR * (2 ** Math.min(this.idleLevel - 1, 16));
    return Math.min(this.maxIntervalMs, this.baseIntervalMs * factor);
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runPass();
    }, delayMs);
    this.timer.unref?.();
  }

  private async runPass(): Promise<void> {
    if (this.stopped) return;
    if (this.running) {
      this.dirty = true;
      return;
    }
    this.running = true;
    try {
      let pendingReset: boolean = false;
      for (;;) {
        this.dirty = false;
        const forceReset: boolean = pendingReset || this.resetAfterPass;
        pendingReset = false;
        this.resetAfterPass = false;
        let changed = false;
        let active = false;
        let failed = false;
        try {
          const outcome = await this.poll();
          changed = outcome?.changed === true;
          active = outcome?.active === true;
        } catch (error) {
          failed = true;
          this.onError?.(error);
        }
        if (this.stopped) return;
        const resetRequested: boolean = forceReset || this.resetAfterPass;
        this.resetAfterPass = false;
        if (failed || changed || active || resetRequested) this.idleLevel = 0;
        else this.idleLevel = Math.min(this.idleLevel + 1, 10);
        if (this.dirty) {
          pendingReset = resetRequested;
          continue;
        }
        const delay = this.nextDelayMs();
        if (delay > 0) this.schedule(delay);
        return;
      }
    } finally {
      this.running = false;
    }
  }
}
