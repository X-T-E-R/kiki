/**
 * EditableInputContextMenu — global fallback right-click menu (Cut / Copy /
 * Paste / Select all) for native `<input>`, `<textarea>`, and
 * `[contenteditable="true"]` elements not already handled by a specialized
 * menu such as `ComposerContextMenu`.
 *
 * Electron BrowserWindows do not provide a built-in native edit context menu,
 * so inputs inside popovers (e.g. AnnotationEditorPopover), search bars,
 * modals, and settings rely on this bubble-phase fallback.
 */

import { useCallback, useEffect, useState } from 'react';
import { isCoarsePointer } from '@kiki/session-core/composer';

import { useI18n } from '../i18n';
import { copyTextToClipboard } from '../lib/clipboard';
import { runToastAction } from '../lib/toasts';
import { clipboardReadSupported, readPlainTextFromClipboard } from './ComposerContextMenu';
import { MiniContextMenu, type MiniMenuEntry } from './MiniContextMenu';

const EDITABLE_INPUT_TYPES = new Set(['', 'text', 'search', 'url', 'tel', 'email', 'password', 'number']);

type EditableTarget =
  | {
      readonly kind: 'field';
      readonly element: HTMLInputElement | HTMLTextAreaElement;
      readonly start: number;
      readonly end: number;
      readonly hasSelection: boolean;
      readonly length: number;
      readonly readOnly: boolean;
      readonly sensitive: boolean;
    }
  | {
      readonly kind: 'contenteditable';
      readonly element: HTMLElement;
      readonly range: Range | null;
      readonly selectedText: string;
      readonly hasSelection: boolean;
      readonly length: number;
      readonly readOnly: boolean;
      readonly sensitive: false;
    };

interface MenuState {
  readonly x: number;
  readonly y: number;
  readonly target: EditableTarget;
}

function resolveEditableTarget(node: EventTarget | null): EditableTarget | null {
  if (!(node instanceof Element)) return null;
  if (node.closest('[data-composer-editor], [data-composer-context-menu], [data-editable-context-menu]') !== null) {
    return null;
  }
  if (node instanceof HTMLTextAreaElement) {
    if (node.disabled) return null;
    const start = node.selectionStart ?? 0;
    const end = node.selectionEnd ?? 0;
    return {
      kind: 'field',
      element: node,
      start,
      end,
      hasSelection: end > start,
      length: node.value.length,
      readOnly: node.readOnly,
      sensitive: false,
    };
  }
  if (node instanceof HTMLInputElement) {
    if (node.disabled) return null;
    const type = (node.type || 'text').toLowerCase();
    if (!EDITABLE_INPUT_TYPES.has(type)) return null;
    let start = 0;
    let end = 0;
    try {
      start = node.selectionStart ?? node.value.length;
      end = node.selectionEnd ?? node.value.length;
    } catch {
      start = node.value.length;
      end = node.value.length;
    }
    return {
      kind: 'field',
      element: node,
      start,
      end,
      hasSelection: end > start,
      length: node.value.length,
      readOnly: node.readOnly,
      sensitive: type === 'password',
    };
  }
  const editable = node.closest<HTMLElement>('[contenteditable="true"], [contenteditable=""]');
  if (editable === null || editable.getAttribute('aria-disabled') === 'true') return null;
  const selection = window.getSelection();
  let range: Range | null = null;
  let selectedText = '';
  if (selection !== null && selection.rangeCount > 0) {
    const candidate = selection.getRangeAt(0);
    if (editable.contains(candidate.startContainer) && editable.contains(candidate.endContainer)) {
      range = candidate.cloneRange();
      selectedText = selection.toString();
    }
  }
  return {
    kind: 'contenteditable',
    element: editable,
    range,
    selectedText,
    hasSelection: selectedText.length > 0,
    length: (editable.textContent ?? '').length,
    readOnly: editable.getAttribute('aria-readonly') === 'true',
    sensitive: false,
  };
}

/** Mutates a React-controlled `<input>` / `<textarea>` via its native value setter + `input` event. */
function applyNativeFieldReplacement(
  el: HTMLInputElement | HTMLTextAreaElement,
  replacement: string,
  start: number,
  end: number,
): void {
  const safeStart = Math.max(0, Math.min(start, el.value.length));
  const safeEnd = Math.max(safeStart, Math.min(end, el.value.length));
  const nextValue = el.value.slice(0, safeStart) + replacement + el.value.slice(safeEnd);
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter !== undefined) {
    setter.call(el, nextValue);
  } else {
    el.value = nextValue;
  }
  const cursor = safeStart + replacement.length;
  try {
    el.setSelectionRange(cursor, cursor);
  } catch {
    // Some input types (e.g. number) reject setSelectionRange.
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function replaceContentEditableRange(target: Extract<EditableTarget, { kind: 'contenteditable' }>, replacement: string): void {
  const el = target.element;
  if (!el.isConnected) return;
  el.focus({ preventScroll: true });
  const selection = window.getSelection();
  if (selection !== null && target.range !== null && target.range.startContainer.isConnected) {
    selection.removeAllRanges();
    selection.addRange(target.range);
  }
  let inserted = false;
  try {
    inserted = document.execCommand('insertText', false, replacement);
  } catch {
    inserted = false;
  }
  if (!inserted && selection !== null && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0);
    if (el.contains(range.startContainer)) {
      range.deleteContents();
      if (replacement !== '') {
        const textNode = document.createTextNode(replacement);
        range.insertNode(textNode);
        range.setStartAfter(textNode);
        range.collapse(true);
      }
      selection.removeAllRanges();
      selection.addRange(range);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
}

export function EditableInputContextMenu() {
  const { t } = useI18n();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const closeMenu = useCallback(() => { setMenu(null); }, []);

  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      if (!clipboardReadSupported() || isCoarsePointer()) return;
      const target = resolveEditableTarget(event.target);
      if (target === null) return;
      event.preventDefault();
      setMenu({ x: event.clientX, y: event.clientY, target });
    };
    document.addEventListener('contextmenu', onContextMenu);
    return () => {
      document.removeEventListener('contextmenu', onContextMenu);
    };
  }, []);

  useEffect(() => {
    if (menu === null) return;
    const targetEl = menu.target.element;
    const onScroll = (event: Event) => {
      const target = event.target;
      if (
        target !== window &&
        target !== document &&
        target instanceof Node &&
        !target.contains(targetEl) &&
        !targetEl.contains(target)
      ) {
        return;
      }
      closeMenu();
    };
    const onResize = () => { closeMenu(); };
    const onBlur = () => { closeMenu(); };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('blur', onBlur);
    };
  }, [menu, closeMenu]);

  if (menu === null) return null;
  const { target } = menu;

  const handleCopy = () => {
    if (!target.hasSelection || target.sensitive) return;
    const text = target.kind === 'field'
      ? target.element.value.slice(target.start, target.end)
      : target.selectedText;
    runToastAction(t('contextMenu.copy'), () => copyTextToClipboard(text));
  };

  const handleCut = () => {
    if (!target.hasSelection || target.readOnly || target.sensitive) return;
    if (target.kind === 'field') {
      const el = target.element;
      const text = el.value.slice(target.start, target.end);
      runToastAction(t('contextMenu.cut'), async () => {
        await copyTextToClipboard(text);
        if (!el.isConnected || el.disabled || el.readOnly) return;
        if (el.value.slice(target.start, target.end) !== text) return;
        el.focus({ preventScroll: true });
        applyNativeFieldReplacement(el, '', target.start, target.end);
      });
      return;
    }
    const text = target.selectedText;
    runToastAction(t('contextMenu.cut'), async () => {
      await copyTextToClipboard(text);
      replaceContentEditableRange(target, '');
    });
  };

  const handlePaste = async () => {
    if (target.readOnly) return;
    const text = await readPlainTextFromClipboard();
    if (text === '') return;
    if (target.kind === 'field') {
      const el = target.element;
      if (!el.isConnected || el.disabled || el.readOnly) return;
      el.focus({ preventScroll: true });
      applyNativeFieldReplacement(el, text, target.start, target.end);
      return;
    }
    replaceContentEditableRange(target, text);
  };

  const handleSelectAll = () => {
    if (target.kind === 'field') {
      const field = target.element;
      if (!field.isConnected) return;
      field.focus({ preventScroll: true });
      field.select();
      return;
    }
    const el = target.element;
    if (!el.isConnected) return;
    el.focus({ preventScroll: true });
    const selection = window.getSelection();
    if (selection !== null) {
      const range = document.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
    }
  };

  const entries: MiniMenuEntry[] = [
    { key: 'cut', label: t('contextMenu.cut'), disabled: !target.hasSelection || target.readOnly || target.sensitive, run: handleCut },
    { key: 'copy', label: t('contextMenu.copy'), disabled: !target.hasSelection || target.sensitive, run: handleCopy },
    { key: 'paste', label: t('contextMenu.paste'), disabled: target.readOnly, run: handlePaste },
    { separator: true },
    { key: 'select-all', label: t('contextMenu.selectAll'), disabled: target.length === 0, run: handleSelectAll },
  ];

  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- swallows the native menu over the menu itself
    <span onContextMenu={(event) => { event.preventDefault(); }}>
      <MiniContextMenu
        x={menu.x}
        y={menu.y}
        entries={entries}
        onClose={closeMenu}
        ariaLabel={t('composer.contextMenuAria')}
        overlayId="editable-input-context-menu"
        dataAttribute="data-editable-context-menu"
        itemDataAttribute="data-menu-action"
        autofocus={false}
      />
    </span>
  );
}
