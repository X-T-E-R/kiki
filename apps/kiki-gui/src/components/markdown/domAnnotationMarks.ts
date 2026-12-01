/**
 * Imperative DOM annotation mark reconciler for rendered Markdown blocks.
 *
 * Applies `<mark data-annotation-ref>` and the trailing monochrome SVG speech
 * bubble directly onto the rendered DOM without remounting Streamdown or
 * re-parsing Markdown. Uses the exact same text-node ignore selector as
 * `selectionSourceAnchor` so captured canonical offsets align 1:1.
 */

import type { TimelineAnnotation } from '@kiki/session-core/composer';

import {
  ANNOTATION_BUBBLE_CLASS,
  ANNOTATION_MARK_CLASS,
  resolveMarkRanges,
  type MarkRange,
} from './annotationMarks';

const DOM_MARK_ATTR = 'data-kiki-dom-mark';
const DOM_BUBBLE_ATTR = 'data-kiki-dom-bubble';
const SVG_NS = 'http://www.w3.org/2000/svg';
const BUBBLE_PATH_D =
  'M3 3.5h10c.6 0 1 .4 1 1v6c0 .6-.4 1-1 1H8.2L5 13.8v-2.3H3c-.6 0-1-.4-1-1v-6c0-.6.4-1 1-1z';

const markedRoots = new Set<HTMLElement>();
const codeBlockBodiesByCode = new Map<string, Set<HTMLElement>>();
const highlightedCodeBodies = new WeakSet<HTMLElement>();
const pendingRefocusByRoot = new WeakMap<HTMLElement, string>();

function owningMarkedRoot(container: ParentNode): HTMLElement | null {
  if (container instanceof HTMLElement && markedRoots.has(container)) return container;
  for (const root of markedRoots) {
    if (root.contains(container)) return root;
  }
  return null;
}

function captureFocusedMarkBeforeUnwrap(container: ParentNode): void {
  const doc = container.ownerDocument;
  const active = doc?.activeElement;
  if (!(active instanceof HTMLElement) || !container.contains(active)) return;
  const annotationId = active.closest<HTMLElement>('[data-annotation-ref]')?.getAttribute('data-annotation-ref');
  if (annotationId === undefined || annotationId === null) return;
  const owner = owningMarkedRoot(container);
  if (owner !== null) pendingRefocusByRoot.set(owner, annotationId);
}

function hasShikiHighlightedTokens(body: HTMLElement): boolean {
  return body.querySelector('code span[style]') !== null;
}

/** Structural mark signature; intentionally omits `comment` because marks never render comment prose. */
export function annotationMarkSignature(
  targets: readonly TimelineAnnotation[] | undefined,
): string {
  if (targets === undefined || targets.length === 0) return '';
  let result = '';
  for (let index = 0; index < targets.length; index += 1) {
    const target = targets[index]!;
    if (index > 0) result += '\x1f';
    const source = target.source;
    if (source === undefined) {
      result += `${target.id}\0${target.quote}\0u`;
    } else if (source === null) {
      result += `${target.id}\0${target.quote}\0n`;
    } else {
      result += `${target.id}\0${target.quote}\0${source.blockId}:${source.version}:${source.start}:${source.end}:${source.text}`;
    }
  }
  return result;
}

/** Remove all DOM-injected annotation marks and bubbles inside `container`, merging split text nodes back. */
export function unwrapDomAnnotationMarks(container: ParentNode): boolean {
  const bubbles = container.querySelectorAll(`[${DOM_BUBBLE_ATTR}]`);
  const marks = container.querySelectorAll(`mark[${DOM_MARK_ATTR}]`);
  if (bubbles.length === 0 && marks.length === 0) return false;
  captureFocusedMarkBeforeUnwrap(container);
  for (let index = 0; index < bubbles.length; index += 1) {
    bubbles[index]!.remove();
  }
  const touchedParents = new Set<Node>();
  for (let index = marks.length - 1; index >= 0; index -= 1) {
    const mark = marks[index]!;
    const parent = mark.parentNode;
    if (parent === null) continue;
    touchedParents.add(parent);
    while (mark.firstChild !== null) {
      parent.insertBefore(mark.firstChild, mark);
    }
    mark.remove();
  }
  for (const parent of touchedParents) {
    parent.normalize();
  }
  return true;
}

/** Register a live code-block body waiting on Shiki so async highlighting only unwraps its own matching body. */
export function registerCodeBlockBody(code: string, body: HTMLElement): () => void {
  highlightedCodeBodies.delete(body);
  let set = codeBlockBodiesByCode.get(code);
  if (set === undefined) {
    set = new Set<HTMLElement>();
    codeBlockBodiesByCode.set(code, set);
  }
  set.add(body);
  return () => {
    highlightedCodeBodies.delete(body);
    const current = codeBlockBodiesByCode.get(code);
    if (current === undefined) return;
    current.delete(body);
    if (current.size === 0) codeBlockBodiesByCode.delete(code);
  };
}

/**
 * Unwrap DOM marks inside code blocks before async Shiki highlighting reconciles `<code>` children.
 * When `code` is supplied, only matching unhighlighted `.kiki-cb-body` elements are touched so
 * sibling timelines (e.g. main beside a newly opened subagent) keep their marks and focus intact.
 */
export function unwrapDomMarksInCodeBlocks(code?: string, scopeRoot?: HTMLElement | null): void {
  if (scopeRoot === null) return;
  if (scopeRoot !== undefined) {
    if (!scopeRoot.isConnected) return;
    if (code !== undefined) {
      const bodies = codeBlockBodiesByCode.get(code);
      if (bodies !== undefined && bodies.size > 0) {
        let matched = false;
        for (const body of bodies) {
          if (!body.isConnected) {
            bodies.delete(body);
            highlightedCodeBodies.delete(body);
            continue;
          }
          if (!scopeRoot.contains(body)) continue;
          matched = true;
          if (highlightedCodeBodies.has(body) || hasShikiHighlightedTokens(body)) {
            highlightedCodeBodies.add(body);
            continue;
          }
          highlightedCodeBodies.add(body);
          unwrapDomAnnotationMarks(body);
        }
        if (bodies.size === 0) codeBlockBodiesByCode.delete(code);
        if (matched) return;
      }
    }
    const codeBodies = scopeRoot.querySelectorAll<HTMLElement>('.kiki-cb-body');
    for (let index = 0; index < codeBodies.length; index += 1) {
      const body = codeBodies[index]!;
      if (highlightedCodeBodies.has(body) || hasShikiHighlightedTokens(body)) {
        highlightedCodeBodies.add(body);
        continue;
      }
      if (code === undefined || (body.textContent ?? '').replace(/\n$/, '') === code) {
        highlightedCodeBodies.add(body);
        unwrapDomAnnotationMarks(body);
      }
    }
    return;
  }
  if (code !== undefined) {
    const bodies = codeBlockBodiesByCode.get(code);
    if (bodies === undefined || bodies.size === 0) return;
    for (const body of bodies) {
      if (!body.isConnected) {
        bodies.delete(body);
        highlightedCodeBodies.delete(body);
        continue;
      }
      if (highlightedCodeBodies.has(body) || hasShikiHighlightedTokens(body)) {
        highlightedCodeBodies.add(body);
        continue;
      }
      highlightedCodeBodies.add(body);
      unwrapDomAnnotationMarks(body);
    }
    if (bodies.size === 0) codeBlockBodiesByCode.delete(code);
    return;
  }
  if (markedRoots.size === 0) return;
  for (const root of markedRoots) {
    if (!root.isConnected) {
      markedRoots.delete(root);
      continue;
    }
    const codeBodies = root.querySelectorAll<HTMLElement>('.kiki-cb-body');
    for (let index = 0; index < codeBodies.length; index += 1) {
      unwrapDomAnnotationMarks(codeBodies[index]!);
    }
  }
}

export function unregisterMarkedRoot(root: HTMLElement): void {
  markedRoots.delete(root);
  pendingRefocusByRoot.delete(root);
}

function createMarkElement(
  doc: Document,
  annotationId: string,
  value: string,
  interactive: boolean,
): HTMLElement {
  const mark = doc.createElement('mark');
  mark.className = ANNOTATION_MARK_CLASS;
  mark.setAttribute('data-annotation-ref', annotationId);
  mark.setAttribute(DOM_MARK_ATTR, '');
  if (interactive) {
    mark.setAttribute('role', 'button');
    mark.setAttribute('tabindex', '0');
    mark.setAttribute('aria-haspopup', 'dialog');
  }
  mark.textContent = value;
  return mark;
}

function createBubbleElement(doc: Document, annotationId: string): HTMLElement {
  const span = doc.createElement('span');
  span.className = ANNOTATION_BUBBLE_CLASS;
  span.setAttribute('data-annotation-ref', annotationId);
  span.setAttribute('data-annotation-bubble', '');
  span.setAttribute('data-source-ignore', 'true');
  span.setAttribute(DOM_BUBBLE_ATTR, '');
  span.setAttribute('aria-hidden', 'true');

  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('class', 'h-3 w-3');

  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', BUBBLE_PATH_D);
  svg.appendChild(path);
  span.appendChild(svg);
  return span;
}

function isEscapableInlineWrapper(element: Element): boolean {
  const tag = element.tagName;
  if (tag === 'A' || tag === 'KBD') return true;
  if (tag === 'CODE') {
    return element.parentElement?.tagName !== 'PRE';
  }
  return false;
}

function domBubbleEscapeTarget(textNode: Text, root: HTMLElement): Element | null {
  let target: Element | null = null;
  let current: Element | null = textNode.parentElement;
  while (current !== null && current !== root) {
    if (isEscapableInlineWrapper(current)) {
      target = current;
    } else if (target !== null) {
      break;
    }
    current = current.parentElement;
  }
  return target;
}

interface CollectedDomText {
  readonly node: Text;
  readonly value: string;
  readonly offset: number;
  readonly end: number;
}

function isIgnoredElement(element: Element, skipMutableStreaming = false): boolean {
  const tag = element.tagName;
  if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'BUTTON') return true;
  if (element.hasAttribute('data-source-ignore')) return true;
  if (element.classList.contains('kiki-cb-tools')) return true;
  if (skipMutableStreaming && element.classList.contains('kiki-md-block--mutable')) return true;
  if (element.getAttribute('data-streamdown') === 'code-block-header') return true;
  return false;
}

function collectDomTextNodes(root: HTMLElement, skipMutableStreaming = false): {
  readonly texts: CollectedDomText[];
  readonly fullText: string;
} {
  const texts: CollectedDomText[] = [];
  const chunks: string[] = [];
  let offset = 0;
  const visit = (parent: Node): void => {
    for (let child = parent.firstChild; child !== null; child = child.nextSibling) {
      const nodeType = child.nodeType;
      if (nodeType === 3) {
        const textNode = child as Text;
        const value = textNode.nodeValue;
        if (value !== null && value.length > 0) {
          texts.push({ node: textNode, value, offset, end: offset + value.length });
          chunks.push(value);
          offset += value.length;
        }
        continue;
      }
      if (nodeType === 1) {
        const element = child as Element;
        if (isIgnoredElement(element, skipMutableStreaming)) continue;
        visit(element);
        const omittedRaw = element.getAttribute('data-source-omitted-canonical-chars');
        if (omittedRaw !== null) {
          const omitted = Number(omittedRaw);
          if (Number.isSafeInteger(omitted) && omitted > 0) {
            chunks.push('\u0000'.repeat(omitted));
            offset += omitted;
          }
        }
      }
    }
  };
  visit(root);
  return { texts, fullText: chunks.join('') };
}

interface CapturedSelectionEndpoint {
  readonly inside: true;
  readonly charOffset: number;
}

interface ExternalSelectionEndpoint {
  readonly inside: false;
  readonly node: Node;
  readonly offset: number;
}

export interface CapturedRootSelection {
  readonly anchor: CapturedSelectionEndpoint | ExternalSelectionEndpoint;
  readonly focus: CapturedSelectionEndpoint | ExternalSelectionEndpoint;
  readonly isBackward: boolean;
  /** Raw `selection.toString()` (includes browser block-boundary newlines) for quick disruption checks. */
  readonly text: string;
  /** Separator-free text slice in `collectLiveSelectionText(root)` coordinates for cross-block realignment. */
  readonly canonicalText: string;
}

export interface SyncDomAnnotationMarksOptions {
  /** Skip actively streaming mutable tail blocks (`.kiki-md-block--mutable`) so only frozen prefix blocks receive marks before settle. */
  readonly skipMutableStreaming?: boolean;
  /** Selection captured before a React commit that may have rekeyed/replaced text nodes. */
  readonly fallbackSelection?: CapturedRootSelection | null;
}

/**
 * Measure the canonical character offset of `(targetNode, targetOffset)` across
 * non-ignored DOM text nodes inside `root`, matching `collectDomTextNodes`
 * (without synthetic omitted-char padding, since DOM selections only exist on
 * live text nodes). Returns `null` when the target sits inside an ignored node.
 */
function measureRootCharOffset(root: HTMLElement, targetNode: Node, targetOffset: number): number | null {
  let count = 0;
  let found: number | null = null;
  const visit = (node: Node): void => {
    if (found !== null) return;
    if (node === targetNode && node.nodeType === 3) {
      const value = (node as Text).nodeValue ?? '';
      found = count + Math.max(0, Math.min(targetOffset, value.length));
      return;
    }
    if (node.nodeType === 3) {
      count += ((node as Text).nodeValue ?? '').length;
      return;
    }
    if (node.nodeType === 1) {
      const element = node as Element;
      if (element !== root && isIgnoredElement(element)) return;
      let childIndex = 0;
      for (let child = element.firstChild; child !== null; child = child.nextSibling) {
        if (node === targetNode && childIndex === targetOffset) {
          found = count;
          return;
        }
        visit(child);
        if (found !== null) return;
        childIndex += 1;
      }
      if (node === targetNode) {
        found = count;
      }
    }
  };
  visit(root);
  return found;
}

export function captureRootSelection(root: HTMLElement): CapturedRootSelection | null {
  const selection = root.ownerDocument.defaultView?.getSelection() ?? null;
  if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const { anchorNode, focusNode, anchorOffset, focusOffset } = selection;
  if (anchorNode === null || focusNode === null) return null;
  const anchorInside = root.contains(anchorNode);
  const focusInside = root.contains(focusNode);
  if (!anchorInside && !focusInside) return null;

  let anchor: CapturedSelectionEndpoint | ExternalSelectionEndpoint;
  if (anchorInside) {
    const charOffset = measureRootCharOffset(root, anchorNode, anchorOffset);
    if (charOffset === null) return null;
    anchor = { inside: true, charOffset };
  } else {
    anchor = { inside: false, node: anchorNode, offset: anchorOffset };
  }

  let focus: CapturedSelectionEndpoint | ExternalSelectionEndpoint;
  if (focusInside) {
    const charOffset = measureRootCharOffset(root, focusNode, focusOffset);
    if (charOffset === null) return null;
    focus = { inside: true, charOffset };
  } else {
    focus = { inside: false, node: focusNode, offset: focusOffset };
  }

  let isBackward = false;
  if (anchorNode === focusNode) {
    isBackward = anchorOffset > focusOffset;
  } else {
    isBackward = (anchorNode.compareDocumentPosition(focusNode) & Node.DOCUMENT_POSITION_PRECEDING) !== 0;
  }

  let canonicalText = '';
  if (anchor.inside && focus.inside) {
    const { fullText } = collectLiveSelectionText(root);
    const startChar = Math.min(anchor.charOffset, focus.charOffset);
    const endChar = Math.max(anchor.charOffset, focus.charOffset);
    canonicalText = fullText.slice(startChar, endChar);
  }

  return { anchor, focus, isBackward, text: selection.toString(), canonicalText };
}

function collectLiveSelectionText(root: HTMLElement): {
  readonly texts: Array<{ readonly node: Text; readonly offset: number; readonly end: number }>;
  readonly fullText: string;
} {
  const texts: Array<{ readonly node: Text; readonly offset: number; readonly end: number }> = [];
  const chunks: string[] = [];
  let offset = 0;
  const visit = (parent: Node): void => {
    for (let child = parent.firstChild; child !== null; child = child.nextSibling) {
      if (child.nodeType === 3) {
        const textNode = child as Text;
        const value = textNode.nodeValue ?? '';
        if (value.length > 0) {
          texts.push({ node: textNode, offset, end: offset + value.length });
          chunks.push(value);
          offset += value.length;
        }
      } else if (child.nodeType === 1) {
        const element = child as Element;
        if (isIgnoredElement(element)) continue;
        visit(element);
      }
    }
  };
  visit(root);
  return { texts, fullText: chunks.join('') };
}

function resolveTextPoint(
  texts: readonly { readonly node: Text; readonly offset: number; readonly end: number }[],
  charOffset: number,
  bias: 'start' | 'end',
): { readonly node: Text; readonly offset: number } | null {
  if (texts.length === 0) return null;
  const total = texts.at(-1)!.end;
  const clamped = Math.max(0, Math.min(charOffset, total));
  for (let i = 0; i < texts.length; i += 1) {
    const entry = texts[i]!;
    if (bias === 'start') {
      if (clamped >= entry.offset && clamped < entry.end) {
        return { node: entry.node, offset: clamped - entry.offset };
      }
    } else if (clamped > entry.offset && clamped <= entry.end) {
      return { node: entry.node, offset: clamped - entry.offset };
    }
  }
  const last = texts.at(-1)!;
  if (clamped >= last.end) return { node: last.node, offset: last.end - last.offset };
  const first = texts[0]!;
  return { node: first.node, offset: 0 };
}

function findNearestSubstringOffset(haystack: string, needle: string, hintOffset: number): number {
  if (needle === '') return -1;
  const before = haystack.lastIndexOf(needle, hintOffset);
  const after = haystack.indexOf(needle, Math.max(0, hintOffset));
  if (before === -1) return after;
  if (after === -1) return before;
  return hintOffset - before <= after - hintOffset ? before : after;
}

export function restoreRootSelectionIfDisrupted(root: HTMLElement, captured: CapturedRootSelection | null): void {
  if (captured === null) return;
  const selection = root.ownerDocument.defaultView?.getSelection() ?? null;
  if (selection === null) return;

  // Leave selection untouched when DOM mutation did not disturb it.
  if (
    !selection.isCollapsed &&
    selection.rangeCount > 0 &&
    selection.anchorNode !== null &&
    selection.focusNode !== null &&
    selection.anchorNode.isConnected &&
    selection.focusNode.isConnected &&
    selection.toString() === captured.text
  ) {
    return;
  }

  const { isBackward } = captured;
  const { texts, fullText } = collectLiveSelectionText(root);

  let anchorChar = captured.anchor.inside ? captured.anchor.charOffset : -1;
  let focusChar = captured.focus.inside ? captured.focus.charOffset : -1;

  // If an inline rewrite (e.g. `[x]` -> `x` on late ref resolution) shifted
  // character offsets within the root, realign in the separator-free coordinate
  // space so selections spanning multiple blocks never lose their tail.
  if (captured.anchor.inside && captured.focus.inside && captured.canonicalText !== '') {
    const startChar = Math.min(anchorChar, focusChar);
    const endChar = Math.max(anchorChar, focusChar);
    if (fullText.slice(startChar, endChar) !== captured.canonicalText) {
      const shiftedStart = findNearestSubstringOffset(fullText, captured.canonicalText, startChar);
      if (shiftedStart === -1) return;
      const shiftedEnd = shiftedStart + captured.canonicalText.length;
      anchorChar = isBackward ? shiftedEnd : shiftedStart;
      focusChar = isBackward ? shiftedStart : shiftedEnd;
    }
  }

  const anchorPos = captured.anchor.inside
    ? resolveTextPoint(texts, anchorChar, isBackward ? 'end' : 'start')
    : captured.anchor.node.isConnected
      ? { node: captured.anchor.node, offset: captured.anchor.offset }
      : null;

  const focusPos = captured.focus.inside
    ? resolveTextPoint(texts, focusChar, isBackward ? 'start' : 'end')
    : captured.focus.node.isConnected
      ? { node: captured.focus.node, offset: captured.focus.offset }
      : null;

  if (anchorPos === null || focusPos === null) return;

  if (typeof selection.setBaseAndExtent === 'function') {
    selection.setBaseAndExtent(anchorPos.node, anchorPos.offset, focusPos.node, focusPos.offset);
    return;
  }

  const range = root.ownerDocument.createRange();
  if (isBackward) {
    range.setStart(focusPos.node, focusPos.offset);
    range.setEnd(anchorPos.node, anchorPos.offset);
  } else {
    range.setStart(anchorPos.node, anchorPos.offset);
    range.setEnd(focusPos.node, focusPos.offset);
  }
  selection.removeAllRanges();
  selection.addRange(range);
}

function domMarksAlreadyMatch(
  root: HTMLElement,
  texts: readonly CollectedDomText[],
  ranges: readonly MarkRange[],
): boolean {
  const existingMarks = root.querySelectorAll<HTMLElement>(`mark[${DOM_MARK_ATTR}]`);
  if (existingMarks.length === 0) return false;

  const firstTextIndexByAnnotation = new Map<string, number>();
  const lastTextIndexByAnnotation = new Map<string, number>();
  const hitsByTextIndex = new Map<number, MarkRange[]>();

  let rangeCursor = 0;
  for (let textIndex = 0; textIndex < texts.length; textIndex += 1) {
    const entry = texts[textIndex]!;
    while (rangeCursor < ranges.length && ranges[rangeCursor]!.end <= entry.offset) {
      rangeCursor += 1;
    }
    if (rangeCursor >= ranges.length) break;
    if (entry.value.trim() === '') continue;

    let r = rangeCursor;
    let hits: MarkRange[] | undefined;
    while (r < ranges.length && ranges[r]!.start < entry.end) {
      const range = ranges[r]!;
      if (hits === undefined) {
        hits = [];
        hitsByTextIndex.set(textIndex, hits);
      }
      hits.push(range);
      if (!firstTextIndexByAnnotation.has(range.annotationId)) {
        firstTextIndexByAnnotation.set(range.annotationId, textIndex);
      }
      lastTextIndexByAnnotation.set(range.annotationId, textIndex);
      if (range.end <= entry.end) {
        r += 1;
      } else {
        break;
      }
    }
  }

  if (hitsByTextIndex.size === 0 || existingMarks.length !== hitsByTextIndex.size) return false;

  const seenMarks = new Set<HTMLElement>();
  const seenBubbles = new Set<HTMLElement>();
  for (let textIndex = 0; textIndex < texts.length; textIndex += 1) {
    const entry = texts[textIndex]!;
    const parent = entry.node.parentElement;
    const isDomMark = parent !== null && parent.tagName === 'MARK' && parent.hasAttribute(DOM_MARK_ATTR);
    const hits = hitsByTextIndex.get(textIndex);

    if (hits === undefined) {
      if (isDomMark) return false;
      continue;
    }
    if (!isDomMark || hits.length !== 1 || parent.childNodes.length !== 1) return false;
    const range = hits[0]!;
    if (range.start > entry.offset || range.end < entry.end) return false;
    if (parent.dataset['annotationRef'] !== range.annotationId) return false;
    const expectedInteractive = firstTextIndexByAnnotation.get(range.annotationId) === textIndex;
    if ((parent.getAttribute('tabindex') === '0') !== expectedInteractive) return false;
    seenMarks.add(parent);

    if (lastTextIndexByAnnotation.get(range.annotationId) === textIndex) {
      const escapeTarget = domBubbleEscapeTarget(entry.node, root);
      const anchor = escapeTarget ?? parent;
      let cursor: Node | null = anchor.nextSibling;
      let matchedBubble: HTMLElement | null = null;
      while (cursor instanceof HTMLElement && cursor.hasAttribute(DOM_BUBBLE_ATTR)) {
        if (cursor.dataset['annotationRef'] === range.annotationId) {
          matchedBubble = cursor;
          break;
        }
        cursor = cursor.nextSibling;
      }
      if (matchedBubble === null) return false;
      seenBubbles.add(matchedBubble);
    }
  }

  if (seenMarks.size !== existingMarks.length) return false;
  const existingBubbles = root.querySelectorAll(`[${DOM_BUBBLE_ATTR}]`);
  return existingBubbles.length === lastTextIndexByAnnotation.size && seenBubbles.size === existingBubbles.length;
}

/**
 * Reconcile DOM marks inside `root` for `targets`. Returns true when at least
 * one DOM mark is currently mounted inside `root`.
 */
export function syncDomAnnotationMarks(
  root: HTMLElement,
  targets: readonly TimelineAnnotation[] | undefined,
  options?: SyncDomAnnotationMarksOptions,
): boolean {
  const skipMutableStreaming = options?.skipMutableStreaming === true;
  const doc = root.ownerDocument;
  const active = doc.activeElement;
  const directFocusedId =
    active instanceof HTMLElement && root.contains(active)
      ? active.closest<HTMLElement>('[data-annotation-ref]')?.getAttribute('data-annotation-ref') ?? null
      : null;
  const pendingFocusedId =
    directFocusedId === null && (active === null || active === doc.body)
      ? pendingRefocusByRoot.get(root) ?? null
      : null;
  const focusedAnnotationId = directFocusedId ?? pendingFocusedId;
  pendingRefocusByRoot.delete(root);

  const capturedSelection = captureRootSelection(root) ?? options?.fallbackSelection ?? null;
  if (targets !== undefined && targets.length > 0) {
    const preCheck = collectDomTextNodes(root, skipMutableStreaming);
    if (preCheck.texts.length > 0) {
      const preRanges = resolveMarkRanges(preCheck.fullText, targets);
      if (preRanges.length > 0 && domMarksAlreadyMatch(root, preCheck.texts, preRanges)) {
        markedRoots.add(root);
        if (options?.fallbackSelection !== undefined && options.fallbackSelection !== null) {
          restoreRootSelectionIfDisrupted(root, capturedSelection);
        }
        return true;
      }
    }
  }
  const unwrapped = unwrapDomAnnotationMarks(root);
  pendingRefocusByRoot.delete(root);
  if (targets === undefined || targets.length === 0) {
    markedRoots.delete(root);
    if (unwrapped || options?.fallbackSelection !== undefined) {
      restoreRootSelectionIfDisrupted(root, capturedSelection);
    }
    return false;
  }

  const { texts, fullText } = collectDomTextNodes(root, skipMutableStreaming);
  if (texts.length === 0) {
    markedRoots.delete(root);
    if (unwrapped || options?.fallbackSelection !== undefined) {
      restoreRootSelectionIfDisrupted(root, capturedSelection);
    }
    return false;
  }

  const ranges = resolveMarkRanges(fullText, targets);
  if (ranges.length === 0) {
    markedRoots.delete(root);
    if (unwrapped || options?.fallbackSelection !== undefined) {
      restoreRootSelectionIfDisrupted(root, capturedSelection);
    }
    return false;
  }

  // Two-pointer sweep matches every non-whitespace text node against sorted,
  // non-overlapping ranges in O(texts + ranges) time.
  const hitsByTextIndex = new Map<number, MarkRange[]>();
  const firstTextIndexByAnnotation = new Map<string, number>();
  const lastTextIndexByAnnotation = new Map<string, number>();

  let rangeCursor = 0;
  for (let textIndex = 0; textIndex < texts.length; textIndex += 1) {
    const entry = texts[textIndex]!;
    while (rangeCursor < ranges.length && ranges[rangeCursor]!.end <= entry.offset) {
      rangeCursor += 1;
    }
    if (rangeCursor >= ranges.length) break;
    if (entry.value.trim() === '') continue;

    let r = rangeCursor;
    let hits: MarkRange[] | undefined;
    while (r < ranges.length && ranges[r]!.start < entry.end) {
      const range = ranges[r]!;
      if (hits === undefined) {
        hits = [];
        hitsByTextIndex.set(textIndex, hits);
      }
      hits.push(range);
      if (!firstTextIndexByAnnotation.has(range.annotationId)) {
        firstTextIndexByAnnotation.set(range.annotationId, textIndex);
      }
      lastTextIndexByAnnotation.set(range.annotationId, textIndex);
      if (range.end <= entry.end) {
        r += 1;
      } else {
        break;
      }
    }
  }

  if (hitsByTextIndex.size === 0) {
    markedRoots.delete(root);
    if (unwrapped) restoreRootSelectionIfDisrupted(root, capturedSelection);
    return false;
  }

  const escapedBubbles: Array<{ readonly target: Element; readonly bubble: HTMLElement }> = [];
  const hitIndices = [...hitsByTextIndex.keys()];

  for (let i = hitIndices.length - 1; i >= 0; i -= 1) {
    const textIndex = hitIndices[i]!;
    const entry = texts[textIndex]!;
    const parent = entry.node.parentNode;
    if (parent === null) continue;
    const hits = hitsByTextIndex.get(textIndex)!;
    const fragment = doc.createDocumentFragment();
    let cursor = 0;
    for (let h = 0; h < hits.length; h += 1) {
      const range = hits[h]!;
      const start = Math.max(0, range.start - entry.offset);
      const end = Math.min(entry.value.length, range.end - entry.offset);
      if (start > cursor) {
        fragment.appendChild(doc.createTextNode(entry.value.slice(cursor, start)));
      }
      const interactive = firstTextIndexByAnnotation.get(range.annotationId) === textIndex;
      fragment.appendChild(
        createMarkElement(doc, range.annotationId, entry.value.slice(start, end), interactive),
      );
      if (lastTextIndexByAnnotation.get(range.annotationId) === textIndex) {
        const bubble = createBubbleElement(doc, range.annotationId);
        const escapeTarget = domBubbleEscapeTarget(entry.node, root);
        if (escapeTarget !== null) {
          escapedBubbles.push({ target: escapeTarget, bubble });
        } else {
          fragment.appendChild(bubble);
        }
      }
      cursor = end;
    }
    if (cursor < entry.value.length) {
      fragment.appendChild(doc.createTextNode(entry.value.slice(cursor)));
    }
    parent.replaceChild(fragment, entry.node);
  }

  for (let i = escapedBubbles.length - 1; i >= 0; i -= 1) {
    const { target, bubble } = escapedBubbles[i]!;
    const parent = target.parentNode;
    if (parent !== null) {
      parent.insertBefore(bubble, target.nextSibling);
    }
  }

  markedRoots.add(root);
  restoreRootSelectionIfDisrupted(root, capturedSelection);
  if (focusedAnnotationId !== null) {
    const focusTarget = [...root.querySelectorAll<HTMLElement>(`mark[${DOM_MARK_ATTR}][tabindex="0"]`)].find(
      (mark) => mark.getAttribute('data-annotation-ref') === focusedAnnotationId,
    );
    focusTarget?.focus({ preventScroll: true });
  }
  return true;
}
