// @vitest-environment jsdom

import { API_CODES, ApiError } from '@kiki/session-core/transport';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../i18n';
import { clearToasts, getToasts, pushToast, pushUndoToast, UNDO_TOAST_MS } from '../lib/toasts';
import { ToastAnchor, Toasts } from './Toasts';

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  clearToasts();
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
  clearToasts();
});

function render(withAnchor: boolean) {
  act(() => {
    root.render(
      <I18nProvider>
        <div data-column>{withAnchor ? <ToastAnchor className="toast-anchor" /> : null}</div>
        <Toasts />
      </I18nProvider>,
    );
  });
}

describe('Toasts placement', () => {
  it('stays viewport-fixed when no column anchor is mounted', () => {
    render(false);
    act(() => { pushToast({ tone: 'success', text: 'Saved' }); });
    const stack = container.querySelector('[data-toast-stack]')!;
    expect(stack.getAttribute('data-toast-stack')).toBe('viewport');
    expect(stack.className).toContain('fixed');
  });

  it('portals into the column anchor and falls back when it unmounts', () => {
    render(true);
    act(() => { pushToast({ tone: 'success', text: 'Saved' }); });
    const anchored = container.querySelector('[data-toast-anchor] [data-toast-stack]');
    expect(anchored?.getAttribute('data-toast-stack')).toBe('anchored');
    expect(anchored?.textContent).toContain('Saved');

    render(false);
    expect(container.querySelector('[data-toast-anchor]')).toBeNull();
    expect(container.querySelector('[data-toast-stack]')?.getAttribute('data-toast-stack')).toBe('viewport');
  });
});

describe('undo toast', () => {
  it('shows one Undo button and a countdown, and Undo runs the inverse and closes', async () => {
    const restore = vi.fn();
    render(false);
    act(() => { pushUndoToast({ text: 'Space removed', undo: restore }); });
    const card = container.querySelector<HTMLElement>('[data-toast="undo"]')!;
    expect(card.querySelector('[data-toast-countdown]')).not.toBeNull();
    const undo = card.querySelector<HTMLButtonElement>('[data-toast-undo]')!;
    expect(undo.textContent).toBe('Undo');
    await act(async () => { undo.click(); });
    expect(restore).toHaveBeenCalledOnce();
    expect(getToasts()).toHaveLength(0);
  });

  it('holds while focused and dismisses after the undo window otherwise', () => {
    vi.useFakeTimers();
    try {
      render(false);
      act(() => { pushUndoToast({ text: 'Rule deleted', undo: () => {} }); });
      const card = container.querySelector<HTMLElement>('[data-toast="undo"]')!;
      // Focus inside holds the clock the same way a hovering pointer does.
      act(() => { card.querySelector<HTMLButtonElement>('[data-toast-undo]')!.focus(); });
      act(() => { vi.advanceTimersByTime(UNDO_TOAST_MS + 1000); });
      expect(getToasts()).toHaveLength(1);
      act(() => { card.querySelector<HTMLButtonElement>('[data-toast-undo]')!.blur(); });
      act(() => { vi.advanceTimersByTime(UNDO_TOAST_MS); });
      expect(getToasts()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('error toast chrome and deduplication', () => {
  it('renders a distinct warning mark with exactly one close icon and coalesces duplicates', () => {
    render(false);
    act(() => {
      pushToast({ tone: 'error', text: 'Could not load earlier messages.' });
      pushToast({ tone: 'error', text: 'Could not load earlier messages.' });
    });
    const cards = container.querySelectorAll('[data-toast="error"]');
    expect(cards).toHaveLength(1);
    const card = cards[0]!;
    expect(card.querySelectorAll('[data-icon="cross"]')).toHaveLength(0);
    expect(card.querySelectorAll('[data-icon="warning"]')).toHaveLength(1);
    expect(card.querySelectorAll('[data-icon="close"]')).toHaveLength(1);
  });
});

describe('timeout toast details', () => {
  it.each([
    ['/prompts', '/prompts'],
    ['/messages/private-message:edit', '/messages/:id:edit'],
  ])('shows only allowlisted request fields for %s after expanding details', (suffix, routeSuffix) => {
    const requestId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const localPath = 'C:/Users/example/private.txt';
    const error = new ApiError({
      code: 50001,
      msg: `call timed out at ${localPath}`,
      data: null,
      source: 'transport',
      reason: 'transport.timeout',
      request_id: requestId,
      details: {
        method: 'POST',
        path: `/api/sessions/${encodeURIComponent('session_example:' + localPath)}${suffix}?token=YOUR_API_KEY&host=example.test`,
        phase: 'body',
        elapsedMs: 250,
        privateData: localPath,
      },
    });
    render(false);
    act(() => { pushToast({ tone: 'error', text: error.message, error, detail: error.stack, requestId }); });
    const card = container.querySelector<HTMLElement>('[data-toast="error"]')!;
    expect(card.textContent).toContain('Request timed out');
    expect(card.textContent).not.toContain(requestId);
    expect(card.querySelector('pre')).toBeNull();
    const toggle = [...card.querySelectorAll('button')].find((button) => button.textContent === 'Details')!;
    act(() => { toggle.click(); });
    const detail = card.querySelector('pre')?.textContent;
    expect(detail).toContain(`POST /api/sessions/:id${routeSuffix}`);
    expect(detail).toContain('Response body');
    expect(detail).toContain(requestId);
    expect(detail).toContain('250 ms');
    expect(card.innerHTML).not.toMatch(/session_example|YOUR_API_KEY|example\.test|private\.txt|private-message|token=/);
  });

  it.each([
    undefined,
    { method: 'YOUR_API_KEY', path: 'https://example.test/api/sessions/session_example/prompts', phase: 'unknown', request_id: 'session_example', elapsedMs: -3 },
    { path: '/api/files/C:/Users/example/private.txt' },
  ])('falls back to the generic timeout when no safe fields are available (%j)', (details) => {
    const error = new ApiError({ code: API_CODES.TIMEOUT, msg: 'opaque error', data: null, details });
    render(false);
    act(() => { pushToast({ tone: 'error', text: error.message, error, detail: error.stack }); });
    const card = container.querySelector<HTMLElement>('[data-toast="error"]')!;
    expect(card.textContent).toContain('Request timed out');
    expect(card.textContent).not.toContain('Details');
    expect(card.textContent).not.toContain('opaque error');
  });
});
