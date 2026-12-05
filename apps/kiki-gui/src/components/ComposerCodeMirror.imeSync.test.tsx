// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ComposerInputHandle } from '../lib/composerInput';
import { KIKI_ZOOM_CHANGE_EVENT } from '../lib/uiZoom';
import { ComposerCodeMirror } from './ComposerCodeMirror';

const roots: Root[] = [];
const containers: HTMLElement[] = [];

async function settle(ms = 40): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

afterEach(() => {
  act(() => {
    for (const root of roots.splice(0)) root.unmount();
  });
  for (const container of containers.splice(0)) container.remove();
});

describe('ComposerCodeMirror native IME selection-bounds sync', () => {
  it('rebuilds DOM selection bounds on kiki:ime-resync, zoom changes, and sibling-pane layout shifts while deferring during active composition', async () => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const observedTargets: Array<{ target: Element; cb: ResizeObserverCallback }> = [];
    const OriginalResizeObserver = globalThis.ResizeObserver;
    class FakeResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        observedTargets.push({ target, cb: this.cb });
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);

    const onBlur = vi.fn();
    const onFocus = vi.fn();
    const onChange = vi.fn();
    const inputRef = { current: null as ComposerInputHandle | null };
    // Mirror ConversationShell layout: <div class="conversation-middle"> with sibling <main> and <div data-composer-seat>.
    const middle = document.createElement('div');
    middle.className = 'conversation-middle';
    const main = document.createElement('main');
    main.className = 'conversation-body';
    const seat = document.createElement('div');
    seat.className = 'conversation-seat';
    seat.dataset['composerSeat'] = '';
    const container = document.createElement('div');
    seat.append(container);
    middle.append(main, seat);
    document.body.append(middle);
    containers.push(middle);
    const root = createRoot(container);
    roots.push(root);

    try {
      await act(async () => {
        root.render(
          <ComposerCodeMirror
            inputRef={inputRef}
            value="hello world"
            ownerKey="ime-sync-test"
            references={[]}
            label="composer"
            agentId="main"
            disabled={false}
            placeholder=""
            onChange={onChange}
            onSelection={() => {}}
            onKeyDown={() => {}}
            onFocus={onFocus}
            onBlur={onBlur}
            onCompositionStart={() => {}}
            onCompositionEnd={() => {}}
            onPaste={() => {}}
          />,
        );
      });
      await settle();

      const editorRoot = container.querySelector<HTMLElement>('.cm-editor')!;
      expect(observedTargets.some((entry) => entry.target === editorRoot)).toBe(true);
      expect(observedTargets.some((entry) => entry.target === seat)).toBe(true);
      expect(observedTargets.some((entry) => entry.target === middle)).toBe(true);

      let rectLeft = 120;
      let rectTop = 400;
      vi.spyOn(editorRoot, 'getBoundingClientRect').mockImplementation(
        () => ({
          x: rectLeft,
          y: rectTop,
          left: rectLeft,
          top: rectTop,
          width: 600,
          height: 48,
          right: rectLeft + 600,
          bottom: rectTop + 48,
          toJSON: () => ({}),
        }),
      );

      const sel = window.getSelection()!;
      const removeSpy = vi.spyOn(sel, 'removeAllRanges');
      const addSpy = vi.spyOn(sel, 'addRange');

      await act(async () => {
        inputRef.current!.focus();
        inputRef.current!.setSelectionRange(5, 5);
      });
      await settle();
      onFocus.mockClear();
      onBlur.mockClear();
      onChange.mockClear();
      removeSpy.mockClear();
      addSpy.mockClear();

      // 1) Host kiki:ime-resync rebuilds the DOM Selection range without blur/focus side effects.
      await act(async () => {
        window.dispatchEvent(new Event('kiki:ime-resync'));
      });
      await settle();
      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(addSpy).toHaveBeenCalledTimes(1);
      expect(onBlur).not.toHaveBeenCalled();
      expect(onFocus).not.toHaveBeenCalled();
      expect(onChange).not.toHaveBeenCalled();

      // 2) Native zoom change event also triggers fresh DOM Selection range publication.
      removeSpy.mockClear();
      addSpy.mockClear();
      await act(async () => {
        window.dispatchEvent(new Event(KIKI_ZOOM_CHANGE_EVENT));
      });
      await settle();
      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(addSpy).toHaveBeenCalledTimes(1);

      // 3) Resizing [data-composer-seat] (e.g. dragging inspector divider) triggers resync when centered editor's left/top shifts.
      const seatEntry = observedTargets.find((entry) => entry.target === seat)!;
      removeSpy.mockClear();
      addSpy.mockClear();
      await act(async () => {
        seatEntry.cb([], {} as ResizeObserver);
      });
      await settle();
      expect(removeSpy).not.toHaveBeenCalled();

      rectLeft = 64;
      await act(async () => {
        seatEntry.cb([], {} as ResizeObserver);
      });
      await settle();
      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(addSpy).toHaveBeenCalledTimes(1);

      // 4) Resync requests arriving mid-composition must NEVER touch selection until composition ends.
      removeSpy.mockClear();
      addSpy.mockClear();
      const contentEl = inputRef.current!.element;
      await act(async () => {
        contentEl.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        window.dispatchEvent(new Event('kiki:ime-resync'));
        window.dispatchEvent(new Event(KIKI_ZOOM_CHANGE_EVENT));
      });
      await settle();
      expect(removeSpy).not.toHaveBeenCalled();
      expect(addSpy).not.toHaveBeenCalled();

      await act(async () => {
        contentEl.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }));
      });
      await settle();
      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(addSpy).toHaveBeenCalledTimes(1);
      expect(onBlur).not.toHaveBeenCalled();
    } finally {
      vi.stubGlobal('ResizeObserver', OriginalResizeObserver);
    }
  });
});
