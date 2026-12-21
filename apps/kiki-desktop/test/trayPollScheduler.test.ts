import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_DAEMON_HEALTH_POLL_INTERVAL_MS,
  DEFAULT_TRAY_POLL_INTERVAL_MS,
  DEFAULT_TRAY_POLL_MAX_INTERVAL_MS,
  resolveDaemonHealthPollIntervalMs,
  resolveTrayPollIntervals,
  TrayPollScheduler,
  type TrayPollOutcome,
} from '#/main/trayPollScheduler';

afterEach(() => {
  vi.useRealTimers();
});

describe('resolveTrayPollIntervals', () => {
  it('defaults to a 5s base and 60s max interval', () => {
    expect(resolveTrayPollIntervals({})).toEqual({ baseIntervalMs: 5_000, maxIntervalMs: 60_000 });
    expect(DEFAULT_TRAY_POLL_INTERVAL_MS).toBe(5_000);
    expect(DEFAULT_TRAY_POLL_MAX_INTERVAL_MS).toBe(60_000);
  });

  it('supports disabling automatic polling with 0 and custom max intervals', () => {
    expect(resolveTrayPollIntervals({ KIKI_DESKTOP_TRAY_POLL_MS: '0' })).toEqual({
      baseIntervalMs: 0,
      maxIntervalMs: 60_000,
    });
    expect(resolveTrayPollIntervals({
      KIKI_DESKTOP_TRAY_POLL_MS: '2500',
      KIKI_DESKTOP_TRAY_POLL_MAX_MS: '120000',
    })).toEqual({ baseIntervalMs: 2_500, maxIntervalMs: 120_000 });
    expect(resolveTrayPollIntervals({
      KIKI_DESKTOP_TRAY_POLL_MS: '9000',
      KIKI_DESKTOP_TRAY_POLL_MAX_MS: '4000',
    })).toEqual({ baseIntervalMs: 9_000, maxIntervalMs: 9_000 });
    expect(resolveTrayPollIntervals({
      KIKI_DESKTOP_TRAY_POLL_MS: 'not-a-number',
      KIKI_DESKTOP_TRAY_POLL_MAX_MS: '-1',
    })).toEqual({ baseIntervalMs: 5_000, maxIntervalMs: 60_000 });
  });

  it('resolves daemon health recovery interval independently of KIKI_DESKTOP_TRAY_POLL_MS=0', () => {
    expect(DEFAULT_DAEMON_HEALTH_POLL_INTERVAL_MS).toBe(15_000);
    expect(resolveDaemonHealthPollIntervalMs({})).toBe(15_000);
    expect(resolveDaemonHealthPollIntervalMs({ KIKI_DESKTOP_TRAY_POLL_MS: '0' })).toBe(15_000);
    expect(resolveDaemonHealthPollIntervalMs({ KIKI_DESKTOP_DAEMON_HEALTH_POLL_MS: '30000' })).toBe(30_000);
    expect(resolveDaemonHealthPollIntervalMs({ KIKI_DESKTOP_DAEMON_HEALTH_POLL_MS: '0' })).toBe(0);
    expect(resolveDaemonHealthPollIntervalMs({ KIKI_DESKTOP_DAEMON_HEALTH_POLL_MS: '-1' })).toBe(15_000);
  });
});

describe('TrayPollScheduler', () => {
  it('polls at 5s and backs off through 15s, 30s and 60s while inactive and unchanged', async () => {
    vi.useFakeTimers();
    const poll = vi.fn(async (): Promise<TrayPollOutcome> => ({ changed: false, active: false }));
    const scheduler = new TrayPollScheduler({ poll, baseIntervalMs: 5_000, maxIntervalMs: 60_000 });
    scheduler.start();
    expect(poll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(poll).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(poll).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(poll).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(poll).toHaveBeenCalledTimes(5);
    scheduler.stop();
  });

  it('returns to the 5s base interval when a poll reports activity or a change', async () => {
    vi.useFakeTimers();
    const outcomes: TrayPollOutcome[] = [
      { active: true },
      { changed: true },
      { changed: false, active: false },
      { active: true },
      { changed: false, active: false },
      { changed: false, active: false },
    ];
    const poll = vi.fn(async (): Promise<TrayPollOutcome> => outcomes.shift() ?? { changed: false, active: false });
    const scheduler = new TrayPollScheduler({ poll, baseIntervalMs: 5_000, maxIntervalMs: 60_000 });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(poll).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(poll).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(poll).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(poll).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(poll).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(6);
    scheduler.stop();
  });

  it('refreshes immediately on markDirty and resumes the base interval', async () => {
    vi.useFakeTimers();
    const poll = vi.fn(async (): Promise<TrayPollOutcome> => ({ changed: false, active: false }));
    const scheduler = new TrayPollScheduler({ poll, baseIntervalMs: 5_000, maxIntervalMs: 60_000 });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    scheduler.markDirty();
    await vi.advanceTimersByTimeAsync(0);
    expect(poll).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(poll).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(3);
    scheduler.stop();
  });

  it('coalesces markDirty while a pass is running into one follow-up pass', async () => {
    vi.useFakeTimers();
    let release: (() => void) | undefined;
    const poll = vi.fn(() => new Promise<TrayPollOutcome>((resolve) => {
      release = () => { resolve({ changed: false, active: false }); };
    }));
    const scheduler = new TrayPollScheduler({ poll, baseIntervalMs: 5_000, maxIntervalMs: 60_000 });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(poll).toHaveBeenCalledTimes(1);
    scheduler.markDirty();
    scheduler.markDirty();
    expect(poll).toHaveBeenCalledTimes(1);
    release?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(poll).toHaveBeenCalledTimes(2);
    release?.();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(poll).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(3);
    release?.();
    scheduler.stop();
  });

  it('resets the backoff timer without an immediate poll', async () => {
    vi.useFakeTimers();
    const poll = vi.fn(async (): Promise<TrayPollOutcome> => ({ changed: false, active: false }));
    const scheduler = new TrayPollScheduler({ poll, baseIntervalMs: 5_000, maxIntervalMs: 60_000 });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    scheduler.reset();
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  it('keeps the base interval when reset is requested during an in-flight pass', async () => {
    vi.useFakeTimers();
    let release: (() => void) | undefined;
    const poll = vi.fn(() => new Promise<TrayPollOutcome>((resolve) => {
      release = () => { resolve({ changed: false, active: false }); };
    }));
    const scheduler = new TrayPollScheduler({ poll, baseIntervalMs: 5_000, maxIntervalMs: 60_000 });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(poll).toHaveBeenCalledTimes(1);
    scheduler.reset();
    release?.();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(2);
    release?.();
    scheduler.stop();
  });

  it('supports event-only operation with base 0', async () => {
    vi.useFakeTimers();
    const poll = vi.fn(async (): Promise<TrayPollOutcome> => ({ changed: false, active: false }));
    const scheduler = new TrayPollScheduler({ poll, baseIntervalMs: 0, maxIntervalMs: 60_000 });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(poll).not.toHaveBeenCalled();
    scheduler.markDirty();
    await vi.advanceTimersByTimeAsync(0);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(poll).toHaveBeenCalledTimes(1);
    scheduler.markDirty();
    await vi.advanceTimersByTimeAsync(0);
    expect(poll).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  it('reads base and max intervals from the provided env', async () => {
    vi.useFakeTimers();
    const poll = vi.fn(async (): Promise<TrayPollOutcome> => ({ changed: false, active: false }));
    const scheduler = new TrayPollScheduler({
      poll,
      env: { KIKI_DESKTOP_TRAY_POLL_MS: '1000', KIKI_DESKTOP_TRAY_POLL_MAX_MS: '4000' },
    });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(poll).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(poll).toHaveBeenCalledTimes(3);
    scheduler.stop();
  });

  it('stops all future polling including markDirty and reset', async () => {
    vi.useFakeTimers();
    const poll = vi.fn(async (): Promise<TrayPollOutcome> => ({ changed: false, active: false }));
    const scheduler = new TrayPollScheduler({ poll, baseIntervalMs: 5_000, maxIntervalMs: 60_000 });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(poll).toHaveBeenCalledTimes(1);
    scheduler.stop();
    scheduler.markDirty();
    scheduler.reset();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(poll).toHaveBeenCalledTimes(1);
  });

  it('reports poll errors and retries at the base interval', async () => {
    vi.useFakeTimers();
    const errors: unknown[] = [];
    let attempts = 0;
    const poll = vi.fn(async (): Promise<TrayPollOutcome> => {
      attempts += 1;
      if (attempts === 1) throw new Error('daemon unavailable');
      return { changed: false, active: false };
    });
    const scheduler = new TrayPollScheduler({
      poll,
      baseIntervalMs: 5_000,
      maxIntervalMs: 60_000,
      onError: (error) => errors.push(error),
    });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(errors).toHaveLength(1);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });
});
