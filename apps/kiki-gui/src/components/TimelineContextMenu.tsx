/**
 * TimelineContextMenu — first-class right-click context menu for Kiki's
 * conversation timelines (shared across main, branch, and subagent workspaces).
 *
 * Precedence:
 *   - Right-clicking directly on an active non-empty text selection inside the
 *     timeline opens the selection menu (`标注选中内容` / `引用到输入框` / `复制`),
 *     even if the selection spans inline code or a link, without collapsing the
 *     browser selection.
 *   - Right-clicking an image, file chip, unselected link, or thread chip lets
 *     that child surface's own context menu handle the event (`defaultPrevented`).
 *   - Right-clicking a message body without a text selection opens the message
 *     menu (`复制消息` / `标注此条消息` / `引用到输入框`).
 */

import { useCallback, useEffect, useState, type MouseEvent, type RefObject } from 'react';
import {
  blockSourceAnchor,
  isCoarsePointer,
  selectionAnchorRect,
  selectionQuotableTextWithin,
  selectionSourceAnchor,
  type SelectionSourceAnchor,
} from '@kiki/session-core/composer';
import type { Block } from '@kiki/session-core/session';

import { useI18n } from '../i18n';
import { copyTextToClipboard } from '../lib/clipboard';
import { unzoomedPoint, unzoomedRect, unzoomedViewport } from '../lib/uiZoom';
import type { AnnotationAnchorRect } from './AnnotationPopover';
import { displayUserMessageText } from './message/messageSource';
import { MiniContextMenu, type MiniMenuEntry } from './MiniContextMenu';
import type { SelectionAnnotationLaunchTarget } from './SelectionQuoteButton';

const IGNORED_TARGET_SELECTOR =
  'input, textarea, [contenteditable="true"], [data-composer-root], [data-annotation-panel], [data-timeline-context-menu]';
const NON_MESSAGE_CHROME_SELECTOR =
  '[data-system-reminder], [data-history-fold], [data-message-actions], button';
const SKIPPED_TEXT_NODE_SELECTOR =
  'button, [data-source-ignore], .kiki-cb-tools, [data-streamdown="code-block-header"], [data-message-actions]';

type TimelineMenuTarget =
  | {
      readonly kind: 'selection';
      readonly x: number;
      readonly y: number;
      readonly text: string;
      readonly source: SelectionSourceAnchor | null;
      readonly anchor: AnnotationAnchorRect;
    }
  | {
      readonly kind: 'message';
      readonly x: number;
      readonly y: number;
      readonly text: string;
      readonly source: SelectionSourceAnchor | null;
      readonly anchor: AnnotationAnchorRect;
    };

function clampAnchorRect(raw: AnnotationAnchorRect): AnnotationAnchorRect {
  const viewport = unzoomedViewport();
  const top = Math.max(12, Math.min(viewport.height - 12, raw.top));
  const bottom = Math.max(top, Math.min(viewport.height - 12, raw.bottom));
  const left = Math.max(12, Math.min(viewport.width - 12, raw.left));
  const right = Math.max(left, Math.min(viewport.width - 12, raw.right));
  return { top, bottom, left, right };
}

function pointAnchorRect(clientX: number, clientY: number): AnnotationAnchorRect {
  const point = unzoomedPoint(clientX, clientY);
  return clampAnchorRect({
    left: point.x,
    right: point.x + 1,
    top: point.y,
    bottom: point.y + 1,
  });
}

function resolveSelectionAnchorRect(selection: Selection, clientX: number, clientY: number): AnnotationAnchorRect {
  const rawRect = selectionAnchorRect(selection);
  if (rawRect !== null) {
    const rect = unzoomedRect(rawRect);
    const viewport = unzoomedViewport();
    if (rect.bottom >= 0 && rect.top <= viewport.height) {
      return clampAnchorRect({
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
      });
    }
  }
  return pointAnchorRect(clientX, clientY);
}

function isClickOnSelection(
  selection: Selection,
  target: EventTarget | null,
  clientX: number,
  clientY: number,
): boolean {
  if (selection.rangeCount === 0 || selection.isCollapsed) return false;
  const targetNode = target instanceof Node ? target : null;
  if (targetNode instanceof Element && targetNode.closest('img, video, audio, [data-markdown-image]') !== null) {
    return false;
  }
  const range = selection.getRangeAt(0);
  if (typeof range.getClientRects === 'function') {
    const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 || rect.height > 0);
    if (rects.length > 0 && (clientX !== 0 || clientY !== 0)) {
      const pad = 6;
      if (
        rects.some(
          (rect) =>
            clientX >= rect.left - pad &&
            clientX <= rect.right + pad &&
            clientY >= rect.top - pad &&
            clientY <= rect.bottom + pad,
        )
      ) {
        return true;
      }
      // When valid rects exist and the click is clearly outside all of them,
      // avoid hijacking unrelated links/chips elsewhere in the transcript.
      return false;
    }
  }
  if (targetNode !== null && typeof range.intersectsNode === 'function') {
    try {
      return range.intersectsNode(targetNode);
    } catch {
      return false;
    }
  }
  return false;
}

function extractCleanElementText(root: HTMLElement): string {
  let out = '';
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      out += node.textContent ?? '';
      return;
    }
    if (node.nodeType === 1) {
      const el = node as Element;
      if (el.matches(SKIPPED_TEXT_NODE_SELECTOR)) return;
      const blockBreak = el.matches('p, div, li, pre, blockquote, h1, h2, h3, h4, h5, h6, tr, br');
      if (blockBreak && out !== '' && !out.endsWith('\n')) out += '\n';
      for (let child = el.firstChild; child !== null; child = child.nextSibling) {
        walk(child);
      }
      if (blockBreak && out !== '' && !out.endsWith('\n')) out += '\n';
    }
  };
  walk(root);
  return out.trim();
}

function resolveMessageTarget(
  container: HTMLElement,
  target: Element,
  blocks: readonly Block[],
  clientX: number,
  clientY: number,
): Extract<TimelineMenuTarget, { kind: 'message' }> | null {
  if (target.closest(NON_MESSAGE_CHROME_SELECTOR) !== null) return null;
  const sourceEl = target.closest<HTMLElement>('[data-source-block-id]');
  const resolvedSourceEl = sourceEl !== null && container.contains(sourceEl) ? sourceEl : null;
  const proseEl = target.closest<HTMLElement>('[data-assistant-prose], .kiki-user-text');
  const resolvedProseEl = proseEl !== null && container.contains(proseEl) ? proseEl : null;
  const blockEl = target.closest<HTMLElement>('[data-block-id]');
  const resolvedBlockEl = blockEl !== null && container.contains(blockEl) ? blockEl : null;

  const hostEl = resolvedSourceEl ?? resolvedProseEl ?? resolvedBlockEl;
  if (hostEl === null) return null;

  const blockId = resolvedSourceEl?.dataset['sourceBlockId'] ?? resolvedBlockEl?.dataset['blockId'];
  const matchedBlock = blockId !== undefined ? blocks.find((item) => item.id === blockId) : undefined;

  let text = '';
  if (matchedBlock !== undefined) {
    if (matchedBlock.kind === 'user') {
      text = displayUserMessageText(matchedBlock).text.trim();
    } else if (matchedBlock.kind === 'assistant') {
      text = matchedBlock.text.trim();
    }
  }
  if (text === '') {
    text = extractCleanElementText(resolvedSourceEl ?? resolvedProseEl ?? hostEl);
  }
  if (text === '') return null;

  const source = resolvedSourceEl !== null ? blockSourceAnchor(resolvedSourceEl) : null;
  return {
    kind: 'message',
    x: clientX,
    y: clientY,
    text,
    source,
    anchor: pointAnchorRect(clientX, clientY),
  };
}

function focusWorkspaceComposer(sessionId: string, agentId: string): void {
  const composers = [...document.querySelectorAll<HTMLElement>('[data-composer]')];
  const target =
    composers.find(
      (node) => node.dataset['composerAgent'] === agentId && node.dataset['composerSession'] === sessionId,
    ) ??
    composers.find((node) => node.dataset['composerAgent'] === agentId) ??
    composers[0];
  target?.focus({ preventScroll: true });
}

export function useTimelineContextMenu({
  containerRef,
  blocks,
  sessionId,
  agentId,
  onAnnotate,
  onOpenAnnotationEditor,
  onDismissSelectionPill,
}: {
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly blocks: readonly Block[];
  readonly sessionId: string;
  readonly agentId: string;
  readonly onAnnotate?: (text: string, comment: string, source?: SelectionSourceAnchor | null) => string;
  readonly onOpenAnnotationEditor?: (target: SelectionAnnotationLaunchTarget) => void;
  readonly onDismissSelectionPill?: () => void;
}) {
  const { t } = useI18n();
  const [menuTarget, setMenuTarget] = useState<TimelineMenuTarget | null>(null);
  const closeMenu = useCallback(() => { setMenuTarget(null); }, []);

  useEffect(() => {
    if (menuTarget === null) return;
    const onScroll = (event: Event) => {
      const target = event.target;
      const container = containerRef.current;
      if (
        target !== window &&
        target !== document &&
        target instanceof Node &&
        container !== null &&
        !target.contains(container) &&
        !container.contains(target)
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
  }, [menuTarget, closeMenu, containerRef]);

  const openSelectionMenu = useCallback(
    (selection: Selection, text: string, clientX: number, clientY: number) => {
      onDismissSelectionPill?.();
      setMenuTarget({
        kind: 'selection',
        x: clientX,
        y: clientY,
        text,
        source: selectionSourceAnchor(selection),
        anchor: resolveSelectionAnchorRect(selection, clientX, clientY),
      });
    },
    [onDismissSelectionPill],
  );

  // Capture phase: when the user right-clicks directly on their active text
  // selection (even if it spans an inline link or code span), act on the
  // selection and prevent a competing inline child menu from opening.
  const onContextMenuCapture = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      if (isCoarsePointer()) return;
      const container = containerRef.current;
      if (container === null || !(event.target instanceof Element)) return;
      if (event.target.closest(IGNORED_TARGET_SELECTOR) !== null) return;
      const selection = window.getSelection();
      if (selection === null || selection.isCollapsed) return;
      const text = selectionQuotableTextWithin(container, selection);
      if (text === null) return;
      if (!isClickOnSelection(selection, event.target, event.clientX, event.clientY)) return;
      event.preventDefault();
      event.stopPropagation();
      openSelectionMenu(selection, text, event.clientX, event.clientY);
    },
    [containerRef, openSelectionMenu],
  );

  // Bubble phase: respect specialized child menus (images, file chips, links,
  // thread chips) that already called `event.preventDefault()`, otherwise open
  // the selection or message context menu.
  const onContextMenu = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      if (event.defaultPrevented || isCoarsePointer()) return;
      const container = containerRef.current;
      if (container === null || !(event.target instanceof Element)) return;
      if (event.target.closest(IGNORED_TARGET_SELECTOR) !== null) return;

      const selection = window.getSelection();
      const selectedText = selection !== null ? selectionQuotableTextWithin(container, selection) : null;
      if (selectedText !== null && selection !== null) {
        const clickedSource = event.target.closest<HTMLElement>('[data-source-block-id]');
        const selSource = selectionSourceAnchor(selection);
        const sameBlock =
          selSource === null ||
          clickedSource === null ||
          clickedSource.dataset['sourceBlockId'] === selSource.blockId;
        if (sameBlock) {
          event.preventDefault();
          openSelectionMenu(selection, selectedText, event.clientX, event.clientY);
          return;
        }
      }

      const messageTarget = resolveMessageTarget(container, event.target, blocks, event.clientX, event.clientY);
      if (messageTarget === null) return;
      event.preventDefault();
      onDismissSelectionPill?.();
      setMenuTarget(messageTarget);
    },
    [blocks, containerRef, onDismissSelectionPill, openSelectionMenu],
  );

  const entries: MiniMenuEntry[] = [];
  if (menuTarget !== null) {
    if (menuTarget.kind === 'selection') {
      if (onOpenAnnotationEditor !== undefined) {
        entries.push({
          key: 'annotate',
          label: t('transcript.contextMenu.annotateSelection'),
          dataAttrs: { 'data-timeline-menu-annotate': '' },
          run: () => {
            onOpenAnnotationEditor({
              text: menuTarget.text,
              source: menuTarget.source,
              anchor: menuTarget.anchor,
            });
          },
        });
      }
      if (onAnnotate !== undefined) {
        entries.push({
          key: 'quote',
          label: t('transcript.contextMenu.quoteToComposer'),
          dataAttrs: { 'data-timeline-menu-quote': '' },
          run: () => {
            onAnnotate(menuTarget.text, '', menuTarget.source);
            window.getSelection()?.removeAllRanges();
            focusWorkspaceComposer(sessionId, agentId);
          },
        });
      }
      entries.push({
        key: 'copy',
        label: t('contextMenu.copy'),
        dataAttrs: { 'data-timeline-menu-copy': '' },
        run: () => copyTextToClipboard(menuTarget.text),
      });
    } else {
      entries.push({
        key: 'copy-message',
        label: t('transcript.contextMenu.copyMessage'),
        dataAttrs: { 'data-timeline-menu-copy-message': '' },
        run: () => copyTextToClipboard(menuTarget.text),
      });
      if (onOpenAnnotationEditor !== undefined) {
        entries.push({
          key: 'annotate-message',
          label: t('transcript.contextMenu.annotateMessage'),
          dataAttrs: { 'data-timeline-menu-annotate-message': '' },
          run: () => {
            onOpenAnnotationEditor({
              text: menuTarget.text,
              source: menuTarget.source,
              anchor: menuTarget.anchor,
            });
          },
        });
      }
      if (onAnnotate !== undefined) {
        entries.push({
          key: 'quote-message',
          label: t('transcript.contextMenu.quoteToComposer'),
          dataAttrs: { 'data-timeline-menu-quote': '' },
          run: () => {
            onAnnotate(menuTarget.text, '', menuTarget.source);
            focusWorkspaceComposer(sessionId, agentId);
          },
        });
      }
    }
  }

  const menu =
    menuTarget === null || entries.length === 0 ? null : (
      // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- swallows the native menu over the menu itself
      <span onContextMenu={(event) => { event.preventDefault(); }}>
        <MiniContextMenu
          x={menuTarget.x}
          y={menuTarget.y}
          entries={entries}
          onClose={closeMenu}
          ariaLabel={t('transcript.contextMenu.aria')}
          overlayId="timeline-context-menu"
          dataAttribute="data-timeline-context-menu"
          itemDataAttribute="data-timeline-menu-action"
          autofocus={false}
        />
      </span>
    );

  return { onContextMenuCapture, onContextMenu, menu };
}
