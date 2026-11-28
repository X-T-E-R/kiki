/**
 * ComposerContextMenu — a custom right-click menu for the composer's native
 * textarea (cut / copy / paste-as-plain-text / select-all), modeled on
 * liveagent's NativeInputContextMenu with a codeg-style plain-text paste path.
 *
 * Behavior:
 *   - Replaces the native context menu when the async Clipboard API is usable
 *     (a secure context). When it is not, we let the browser's native menu
 *     through so its Paste keeps working over the editable text.
 *   - Cut / Copy are disabled when there is no non-empty selection.
 *   - Paste reads `navigator.clipboard.read()` when the engine has it: image
 *     items go to `onPasteFiles` (the same attachment path as Ctrl+V), text
 *     is inserted as plain text. Without `read()`, or when it is denied, it
 *     falls back to `readText()`, then to `document.execCommand('paste')`;
 *     if all fail the native menu surface is gone, so nothing further runs.
 *     Desktop (WebView2 / WKWebView) exposes both async reads; no clipboard
 *     plugin is involved, so the engine may ask the user once for access.
 *
 * The menu is wired to the textarea's onContextMenu only. The "blank chrome"
 * of the composer borders the textarea, but right-click target-less whitespace
 * is still the textarea's flow box in this layout (flex child), so the same
 * handler covers it.
 */

import { useCallback, useEffect, useState, type MouseEvent } from 'react';

import { useI18n } from '../i18n';
import { androidBridge, hasAndroidBridge } from '../lib/androidBridge';
import { composerInputElement, type ComposerInputHandle } from '../lib/composerInput';
import { copyTextToClipboard } from '../lib/clipboard';
import { runToastAction } from '../lib/toasts';
import { isCoarsePointer, pastedMediaType } from '@kiki/session-core/composer';
import { MiniContextMenu, type MiniMenuEntry } from './MiniContextMenu';

/** Whether the async Clipboard read API is present (secure context). */
export function clipboardReadSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof (navigator.clipboard?.readText) === 'function' &&
    typeof (navigator.clipboard?.writeText) === 'function'
  );
}

/** Offscreen execCommand('paste') fallback that never mutates the live editor value directly. */
function readClipboardViaExecCommand(): string {
  if (typeof document === 'undefined' || document.body === null) return '';
  const previousActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const area = document.createElement('textarea');
  area.setAttribute('aria-hidden', 'true');
  area.tabIndex = -1;
  area.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none;';
  document.body.append(area);
  try {
    area.focus({ preventScroll: true });
    const ok = document.execCommand('paste');
    return ok ? area.value : '';
  } catch {
    return '';
  } finally {
    area.remove();
    if (previousActive !== null && previousActive.isConnected) {
      previousActive.focus({ preventScroll: true });
    }
  }
}

/** Shared plain-text clipboard reader used by ComposerContextMenu and EditableInputContextMenu. */
export async function readPlainTextFromClipboard(): Promise<string> {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function') {
    try {
      const text = await navigator.clipboard.readText();
      if (typeof text === 'string') return text;
    } catch {
      // Denied or missing transient activation — fall through to bridge / execCommand.
    }
  }
  if (hasAndroidBridge()) {
    const bridged = await androidBridge.readClipboard();
    if (bridged !== null) return bridged;
  }
  return readClipboardViaExecCommand();
}

interface MenuAnchor {
  readonly x: number;
  readonly y: number;
  readonly start: number;
  readonly end: number;
  readonly hasSelection: boolean;
  /** The value at open time, used to pin the selection back onto the textarea. */
  readonly length: number;
}

/** Shared menu for one textarea: the anchor snapshots the selection so the
 * subsequent menu-clicks can restore it before running cut/copy/paste. */
export function useComposerContextMenu({
  textareaRef,
  onChange,
  onPastePlainText,
  onPasteFiles,
  onPasteContent,
}: {
  textareaRef: React.RefObject<ComposerInputHandle | HTMLTextAreaElement | null>;
  /** Controlled value setter — paste/cut must route through it so React re-renders. */
  onChange: (next: string) => void;
  /** Plain-text paste of an already-read clipboard string (integration seam + tests). */
  onPastePlainText?: (text: string) => void;
  /** Clipboard images, as files; absent leaves images out of the menu's paste. */
  onPasteFiles?: (files: File[]) => void;
  /** Shared paste policy; reads browser content only if native file-copy data is absent. */
  onPasteContent?: (read: () => Promise<{ text: string; files: File[] }>) => Promise<void>;
}) {
  const { t } = useI18n();
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);

  const closeMenu = useCallback(() => { setAnchor(null); }, []);

  const [clipboardOk, setClipboardOk] = useState(() => clipboardReadSupported());
  useEffect(() => {
    setClipboardOk(clipboardReadSupported());
  }, []);

  // Dismiss only when the editor itself scrolls, the viewport resizes, or the
  // window loses focus — never when a sibling transcript auto-scrolls during streaming.
  useEffect(() => {
    if (anchor === null) return;
    const onScroll = (event: Event) => {
      const target = event.target;
      const el = textareaRef.current;
      const editorEl = el !== null ? composerInputElement(el) : null;
      if (
        target !== window &&
        target !== document &&
        target instanceof Node &&
        editorEl !== null &&
        !target.contains(editorEl) &&
        !editorEl.contains(target)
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
  }, [anchor, closeMenu, textareaRef]);

  /** Re-pin the captured selection and focus so browser/execCommand act on the
   * range the user right-clicked (async clipboard reads can shift focus). */
  const restoreSelection = useCallback((captured: MenuAnchor | null = anchor): ComposerInputHandle | HTMLTextAreaElement | null => {
    const el = textareaRef.current;
    if (el === null || captured === null) return null;
    el.focus({ preventScroll: true });
    try {
      el.setSelectionRange(captured.start, captured.end);
    } catch {
      // Selection API unsupported; the browser caret still anchors the op.
    }
    return el;
  }, [textareaRef, anchor]);

  const removeCapturedRange = useCallback((captured: MenuAnchor, expectedText: string) => {
    const el = textareaRef.current;
    if (el === null || el.disabled) return false;
    if (el.value.slice(captured.start, captured.end) !== expectedText) return false;
    // setRangeText by itself does not fire an input event on raw HTMLTextAreaElement —
    // dispatch one so controlled React onChange climbs back into the parent.
    el.setRangeText('', captured.start, captured.end, 'start');
    if (el instanceof HTMLTextAreaElement) el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }, [textareaRef]);

  /**
   * Rich read: image items become files, the first text/plain item the text.
   * Null when the engine has no `read()` or refuses it (caller falls back).
   */
  const readClipboardItems = useCallback(async (): Promise<{ text: string; files: File[] } | null> => {
    if (typeof navigator === 'undefined' || typeof navigator.clipboard?.read !== 'function') return null;
    try {
      const items = await navigator.clipboard.read();
      const files: File[] = [];
      let text = '';
      for (const item of items) {
        const hasPlainText = item.types.includes('text/plain');
        const mediaType = item.types.find((type) => pastedMediaType({ name: '', type }) !== null);
        if (mediaType !== undefined) {
          const blob = await item.getType(mediaType);
          const ext = mediaType.split('/')[1]?.replace('jpeg', 'jpg').replace(/\+.*$/, '') ?? 'bin';
          files.push(new File([blob], `${mediaType.split('/')[0]}.${ext}`, { type: mediaType }));
        } else if (!hasPlainText) {
          const fileType = item.types.find((type) => !type.startsWith('text/'));
          if (fileType !== undefined) {
            // Metadata-only sentinel: Composer explains the missing path,
            // without reading or uploading unsupported clipboard contents.
            files.push(new File([], 'clipboard-file', { type: fileType }));
          }
        }
        if (text === '' && hasPlainText) {
          try {
            text = await (await item.getType('text/plain')).text();
          } catch {
            // Fall back to readText below if getType('text/plain') fails.
          }
        }
      }
      return { text, files };
    } catch {
      return null;
    }
  }, []);

  const readClipboardContent = useCallback(async (): Promise<{ text: string; files: File[] }> => {
    const rich = await readClipboardItems();
    if (rich !== null && (rich.text !== '' || rich.files.length > 0)) {
      return rich;
    }
    return { text: await readPlainTextFromClipboard(), files: [] };
  }, [readClipboardItems]);

  const handleCopy = useCallback(() => {
    const el = textareaRef.current;
    if (el !== null && anchor !== null) {
      const text = el.value.slice(anchor.start, anchor.end);
      runToastAction(t('contextMenu.copy'), () => copyTextToClipboard(text));
    }
    closeMenu();
  }, [textareaRef, anchor, closeMenu, t]);

  const handleCut = useCallback(() => {
    const captured = anchor;
    const el = restoreSelection(captured);
    if (el === null || captured === null || !captured.hasSelection) {
      closeMenu();
      return;
    }
    const text = el.value.slice(captured.start, captured.end);
    runToastAction(t('contextMenu.cut'), async () => {
      await copyTextToClipboard(text);
      removeCapturedRange(captured, text);
    });
    closeMenu();
  }, [restoreSelection, removeCapturedRange, anchor, closeMenu, t]);

  const handlePaste = useCallback(async () => {
    const captured = anchor;
    if (captured === null) return;
    if (onPasteContent !== undefined) {
      if (restoreSelection(captured) === null) return;
      closeMenu();
      await onPasteContent(readClipboardContent);
      return;
    }
    const rich = onPasteFiles !== undefined ? await readClipboardItems() : null;
    const text = rich !== null && (rich.text !== '' || rich.files.length > 0)
      ? rich.text
      : await readPlainTextFromClipboard();
    const el = restoreSelection(captured);
    if (el === null) {
      closeMenu();
      return;
    }
    if (rich !== null && rich.files.length > 0) onPasteFiles?.(rich.files);
    if (text !== '') {
      if (onPastePlainText !== undefined) {
        onPastePlainText(text);
      } else {
        // Insert around the pinned range; the input event keeps the textarea
        // controlled and `onChange` climbs back into the parent.
        el.setRangeText(text, captured.start, captured.end, 'end');
        if (el instanceof HTMLTextAreaElement) el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
    closeMenu();
  }, [anchor, closeMenu, readClipboardContent, readClipboardItems, restoreSelection, onPastePlainText, onPasteFiles, onPasteContent]);

  const handleSelectAll = useCallback(() => {
    const el = restoreSelection();
    el?.select();
    closeMenu();
  }, [restoreSelection, closeMenu]);

  const onContextMenu = (event: MouseEvent<HTMLElement>) => {
    // Without the clipboard API the native menu is the only working Paste —
    // let it through instead of showing a menu whose paste can do nothing.
    if (!clipboardOk && !clipboardReadSupported()) return;
    // Touch reaches this through a long-press, where the platform's own
    // selection handles and Cut/Copy/Paste bar are the editing surface; a
    // pointer-anchored desktop menu in their place takes both away.
    if (isCoarsePointer()) return;
    // The card's blank chrome routes here too; the menu always acts on the
    // composer editor. Controls inside the card keep their own menu.
    const el = textareaRef.current;
    if (el === null || el.disabled) return;
    const target = event.target as HTMLElement;
    const editorEl = composerInputElement(el);
    if (!editorEl.contains(target)) {
      const interactive = target.closest('button, a, input, [role="menu"], [role="dialog"], [role="listbox"]');
      if (interactive !== null && event.currentTarget.contains(interactive)) return;
    }
    event.preventDefault();
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    setAnchor({
      x: event.clientX,
      y: event.clientY,
      start,
      end,
      hasSelection: end > start,
      length: el.value.length,
    });
  };

  const menu =
    anchor === null ? null : (
      <ComposerContextMenuSurface
        anchor={anchor}
        cutLabel={t('contextMenu.cut')}
        copyLabel={t('contextMenu.copy')}
        pasteLabel={t('contextMenu.paste')}
        selectAllLabel={t('contextMenu.selectAll')}
        ariaLabel={t('composer.contextMenuAria')}
        onCut={handleCut}
        onCopy={handleCopy}
        onPaste={() => { void handlePaste(); }}
        onSelectAll={handleSelectAll}
        onClose={closeMenu}
      />
    );

  return { onContextMenu, menu };
}

/** The MiniContextMenu frame with the composer's selection-aware entries:
 * disabled cut/copy are data, and right-click on the menu itself is swallowed
 * so a second native menu never replaces this one. */
function ComposerContextMenuSurface({
  anchor,
  cutLabel,
  copyLabel,
  pasteLabel,
  selectAllLabel,
  ariaLabel,
  onCut,
  onCopy,
  onPaste,
  onSelectAll,
  onClose,
}: {
  anchor: MenuAnchor;
  cutLabel: string;
  copyLabel: string;
  pasteLabel: string;
  selectAllLabel: string;
  ariaLabel: string;
  onCut: () => void;
  onCopy: () => void;
  onPaste: () => void;
  onSelectAll: () => void;
  onClose: () => void;
}) {
  const entries: MiniMenuEntry[] = [
    { key: 'cut', label: cutLabel, disabled: !anchor.hasSelection, run: onCut },
    { key: 'copy', label: copyLabel, disabled: !anchor.hasSelection, run: onCopy },
    { key: 'paste', label: pasteLabel, run: onPaste },
    { separator: true },
    { key: 'select-all', label: selectAllLabel, disabled: anchor.length === 0, run: onSelectAll },
  ];
  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- swallows the native menu over the menu itself
    <span onContextMenu={(event) => { event.preventDefault(); }}>
      <MiniContextMenu
        x={anchor.x}
        y={anchor.y}
        entries={entries}
        onClose={onClose}
        ariaLabel={ariaLabel}
        overlayId="composer-context-menu"
        dataAttribute="data-composer-context-menu"
        itemDataAttribute="data-menu-action"
        autofocus={false}
      />
    </span>
  );
}