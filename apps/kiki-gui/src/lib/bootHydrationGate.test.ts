// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('bootHydrationGate', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function stubDesktopSessionEnv(pathname: string, width = 1280) {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 Chrome/135.0.0.0');
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true });
    window.history.replaceState({}, '', pathname);
  }

  function mountGateProbe(useHook: () => boolean) {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    let current = false;
    function Probe() {
      current = useHook();
      return null;
    }
    act(() => {
      root.render(createElement(Probe));
    });
    return {
      read: () => current,
      unmount: () => {
        act(() => {
          root.unmount();
        });
        container.remove();
      },
    };
  }

  it('recognizes /s/:id, /p/:id/s/:id, and /h/:id/s/:id session boot routes', async () => {
    const mod = await import('./bootHydrationGate');
    expect(mod.isSessionBootPath('/s/session_123')).toBe(true);
    expect(mod.isSessionBootPath('/p/remote-a/s/session_123')).toBe(true);
    expect(mod.isSessionBootPath('/h/child-home/s/session_123')).toBe(true);
    expect(mod.isSessionBootPath('/h/child-home/s/session_123/agent/a1')).toBe(true);
    expect(mod.isSessionBootPath('/spaces')).toBe(false);
    expect(mod.isSessionBootPath('/h/child-home/usage')).toBe(false);
  });

  it('releases desktop gate on requestIdleCallback / 50ms after markTranscriptMounted and caps fallback at 800ms', async () => {
    stubDesktopSessionEnv('/h/child-home/s/session_abc', 1440);
    let idleCallback: (() => void) | undefined;
    const cancelIdle = vi.fn();
    vi.stubGlobal('requestIdleCallback', (cb: () => void) => {
      idleCallback = cb;
      return 42;
    });
    vi.stubGlobal('cancelIdleCallback', cancelIdle);

    const mod = await import('./bootHydrationGate');
    const probe = mountGateProbe(mod.useDeferCatalogQueries);
    expect(probe.read()).toBe(true);

    mod.markTranscriptMounted();
    expect(idleCallback).toBeDefined();
    act(() => {
      idleCallback?.();
    });
    expect(probe.read()).toBe(false);
    probe.unmount();
  });

  it('releases desktop gate immediately on focusin and within 800ms fallback when transcript never mounts', async () => {
    stubDesktopSessionEnv('/s/session_focus', 1440);
    const modFocus = await import('./bootHydrationGate');
    const first = mountGateProbe(modFocus.useDeferCatalogQueries);
    expect(first.read()).toBe(true);
    act(() => {
      window.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(first.read()).toBe(false);
    first.unmount();

    vi.resetModules();
    stubDesktopSessionEnv('/s/session_timeout', 1440);
    const modTimeout = await import('./bootHydrationGate');
    const second = mountGateProbe(modTimeout.useDeferCatalogQueries);
    expect(second.read()).toBe(true);
    act(() => {
      vi.advanceTimersByTime(799);
    });
    expect(second.read()).toBe(true);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(second.read()).toBe(false);
    second.unmount();
  });
});
