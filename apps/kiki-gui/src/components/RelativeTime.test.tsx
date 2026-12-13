// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';

import { I18nProvider } from '../i18n';
import { EXECUTOR_CAPABILITY_STALE_AFTER_MS } from '../lib/executorCapabilities';
import { useExecutorCapabilityClock } from './harness/useExecutorCapabilityClock';
import { RelativeTime, useCountdownNow, useMinuteNow } from './RelativeTime';

const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean };
beforeAll(() => { actEnvironment.IS_REACT_ACT_ENVIRONMENT = true; });
afterAll(() => { actEnvironment.IS_REACT_ACT_ENVIRONMENT = false; });

it('subscribes old sidebar-style rows only to the minute clock, retaining seconds for recent rows', async () => {
  const intervals = vi.spyOn(globalThis, 'setInterval');
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    const old = new Date(Date.now() - 3_600_000).toISOString();
    await act(async () => {
      root.render(<I18nProvider>{Array.from({ length: 128 }, (_, index) =>
        <RelativeTime key={index} at={old} />)}</I18nProvider>);
    });
    expect(intervals.mock.calls.filter(([, delay]) => delay === 60_000)).toHaveLength(1);
    expect(intervals.mock.calls.filter(([, delay]) => delay === 1_000)).toHaveLength(0);
    await act(async () => {
      root.render(<I18nProvider><RelativeTime at={new Date().toISOString()} /></I18nProvider>);
    });
    expect(intervals.mock.calls.filter(([, delay]) => delay === 1_000)).toHaveLength(1);
  } finally {
    await act(async () => { root.unmount(); });
    intervals.mockRestore();
  }
});

describe('idle-safe countdown and capability clocks', () => {
  it('subscribes useCountdownNow to zero timers when idle/absent/expired, minutes when >2m away, and seconds only inside 2m', async () => {
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const container = document.createElement('div');
    const root = createRoot(container);
    function Probe({ at, enabled = true }: { at: string | null; enabled?: boolean }) {
      const value = useCountdownNow(at, enabled);
      return <span data-now={value} />;
    }
    try {
      await act(async () => { root.render(<Probe at={null} />); });
      await act(async () => { root.render(<Probe at={new Date(Date.now() + 30_000).toISOString()} enabled={false} />); });
      await act(async () => { root.render(<Probe at={new Date(Date.now() - 1_000).toISOString()} />); });
      expect(intervals).not.toHaveBeenCalled();

      const farFuture = new Date(Date.now() + 10 * 60_000).toISOString();
      await act(async () => { root.render(<Probe at={farFuture} />); });
      expect(intervals.mock.calls.filter(([, delay]) => delay === 60_000)).toHaveLength(1);
      expect(intervals.mock.calls.filter(([, delay]) => delay === 1_000)).toHaveLength(0);

      const soon = new Date(Date.now() + 45_000).toISOString();
      await act(async () => { root.render(<Probe at={soon} />); });
      expect(intervals.mock.calls.filter(([, delay]) => delay === 1_000)).toHaveLength(1);
    } finally {
      await act(async () => { root.unmount(); });
      intervals.mockRestore();
    }
  });

  it('keeps useMinuteNow silent when disabled and uses only the 60s clock when enabled', async () => {
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const container = document.createElement('div');
    const root = createRoot(container);
    function Probe({ enabled }: { enabled: boolean }) {
      const value = useMinuteNow(enabled);
      return <span data-now={value} />;
    }
    try {
      await act(async () => { root.render(<Probe enabled={false} />); });
      expect(intervals).not.toHaveBeenCalled();
      await act(async () => { root.render(<Probe enabled />); });
      expect(intervals.mock.calls.filter(([, delay]) => delay === 60_000)).toHaveLength(1);
      expect(intervals.mock.calls.filter(([, delay]) => delay === 1_000)).toHaveLength(0);
    } finally {
      await act(async () => { root.unmount(); });
      intervals.mockRestore();
    }
  });

  it('schedules at most one one-shot timeout in useExecutorCapabilityClock and zero intervals', async () => {
    vi.useFakeTimers();
    const baseTime = 1_700_000_000_000;
    vi.setSystemTime(baseTime);
    const intervals = vi.spyOn(globalThis, 'setInterval');
    const container = document.createElement('div');
    const root = createRoot(container);
    let renders = 0;
    function Probe({ observedAt }: { observedAt: number | undefined }) {
      renders += 1;
      const now = useExecutorCapabilityClock(observedAt);
      return <span data-stale={observedAt !== undefined && now - observedAt >= EXECUTOR_CAPABILITY_STALE_AFTER_MS ? 'yes' : 'no'} />;
    }
    try {
      await act(async () => { root.render(<Probe observedAt={undefined} />); });
      expect(intervals).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      renders = 0;
      await act(async () => { root.render(<Probe observedAt={baseTime} />); });
      expect(renders).toBe(1);
      expect(intervals).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
      expect(container.querySelector('span')?.getAttribute('data-stale')).toBe('no');

      await act(async () => { await vi.advanceTimersByTimeAsync(EXECUTOR_CAPABILITY_STALE_AFTER_MS - 1); });
      expect(renders).toBe(1);

      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(renders).toBe(2);
      expect(container.querySelector('span')?.getAttribute('data-stale')).toBe('yes');
      expect(vi.getTimerCount()).toBe(0);

      await act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
      expect(renders).toBe(2);
    } finally {
      await act(async () => { root.unmount(); });
      intervals.mockRestore();
      vi.useRealTimers();
    }
  });
});
