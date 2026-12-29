import { useLayoutEffect, useRef, type RefObject } from 'react';
import { Compartment, EditorState, StateEffect, StateField, Transaction } from '@codemirror/state';
import { Decoration, EditorView, WidgetType, keymap, placeholder, type DecorationSet } from '@codemirror/view';
import { insertNewline, standardKeymap } from '@codemirror/commands';
import { findAgentRefs, findConversationRefs } from '@kiki/session-core/composer';
import { markInteractiveInputActive } from '@kiki/session-core/session';
import { normalizeComposerText, registerComposerInput, type ComposerInputHandle } from '../lib/composerInput';
import { KIKI_ZOOM_CHANGE_EVENT } from '../lib/uiZoom';

/**
 * Re-apply the CodeMirror selection onto the DOM `Selection` via `removeAllRanges()`
 * and a fresh `Range` (avoiding a no-op `sel.collapse` on the identical node/offset)
 * so Chromium recomputes and sends fresh `SelectionBounds` to macOS `NSTextInputClient`.
 */
export function syncNativeImeSelection(view: EditorView): boolean {
  if (
    !view.dom.isConnected
    || !view.hasFocus
    || view.composing
    || view.compositionStarted
    || view.state.readOnly
  ) {
    return false;
  }
  view.requestMeasure();
  const sel = window.getSelection();
  if (sel === null) return false;
  const main = view.state.selection.main;
  try {
    const headPos = view.domAtPos(main.head);
    if (!view.contentDOM.contains(headPos.node)) return false;
    if (main.empty) {
      const range = document.createRange();
      range.setStart(headPos.node, headPos.offset);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    }
    const anchorPos = view.domAtPos(main.anchor);
    if (!view.contentDOM.contains(anchorPos.node)) return false;
    sel.removeAllRanges();
    if (main.anchor > main.head && typeof sel.setBaseAndExtent === 'function') {
      sel.setBaseAndExtent(anchorPos.node, anchorPos.offset, headPos.node, headPos.offset);
      return true;
    }
    const range = document.createRange();
    if (main.anchor <= main.head) {
      range.setStart(anchorPos.node, anchorPos.offset);
      range.setEnd(headPos.node, headPos.offset);
    } else {
      range.setStart(headPos.node, headPos.offset);
      range.setEnd(anchorPos.node, anchorPos.offset);
    }
    sel.addRange(range);
    return true;
  } catch {
    return false;
  }
}

export interface ComposerReferenceLabel {
  readonly raw: string;
  readonly label: string;
  readonly unresolved?: boolean;
}

class ReferenceWidget extends WidgetType {
  constructor(
    readonly raw: string,
    readonly label: string,
    readonly kind: string,
    readonly unresolved: boolean = false,
  ) { super(); }
  override eq(other: ReferenceWidget): boolean {
    return this.raw === other.raw
      && this.label === other.label
      && this.kind === other.kind
      && this.unresolved === other.unresolved;
  }
  toDOM(): HTMLElement {
    const chip = document.createElement('span');
    chip.className = this.unresolved ? 'composer-reference composer-reference-unresolved' : 'composer-reference';
    chip.dataset['threadRefToken'] = '';
    chip.dataset['threadRefOverlayToken'] = '';
    chip.dataset['refKind'] = this.kind;
    if (this.unresolved) {
      chip.dataset['refUnresolved'] = '';
      chip.style.borderStyle = 'dashed';
    }
    chip.title = `${this.label}\n${this.raw}`;
    chip.textContent = this.label;
    chip.setAttribute('aria-label', `${this.label}: ${this.raw}`);
    return chip;
  }
  override ignoreEvent(): boolean { return false; }
}

export interface ComposerSkillSpan {
  readonly start: number;
  readonly end: number;
  readonly skillName: string;
}

const refreshReferences = StateEffect.define<null>();
const refreshSkillTokens = StateEffect.define<null>();
const INPUT_INTERACTIVE_WINDOW_MS = 160;
const IME_INTERACTIVE_WINDOW_MS = 240;

function hasReferenceCandidate(doc: string): boolean {
  return doc.includes('kiki://')
    || doc.includes('/s/')
    || doc.includes('/r/')
    || doc.includes('/rooms/')
    || doc.includes('://');
}

function skillTokenDecorations(state: EditorState, spans: readonly ComposerSkillSpan[]): DecorationSet {
  if (spans.length === 0) return Decoration.none;
  const docLength = state.doc.length;
  const sorted = spans
    .filter((span) => span.start >= 0 && span.end > span.start && span.end <= docLength)
    .toSorted((a, b) => a.start - b.start || a.end - b.end);
  return Decoration.set(
    sorted.map((span) =>
      Decoration.mark({
        class: 'composer-skill-token',
        attributes: { 'data-composer-skill-token': span.skillName },
      }).range(span.start, span.end),
    ),
  );
}

function sameReferenceLabels(
  a: readonly ComposerReferenceLabel[],
  b: readonly ComposerReferenceLabel[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (left.raw !== right.raw || left.label !== right.label || left.unresolved !== right.unresolved) return false;
  }
  return true;
}

function sameSkillSpans(
  a: readonly ComposerSkillSpan[],
  b: readonly ComposerSkillSpan[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (left.start !== right.start || left.end !== right.end || left.skillName !== right.skillName) return false;
  }
  return true;
}

/** Adapt CodeMirror's replace-decoration/atomicRanges pattern; raw links remain in the document. */
function referenceDecorations(state: EditorState, labels: readonly ComposerReferenceLabel[]): DecorationSet {
  const doc = state.sliceDoc();
  if (!hasReferenceCandidate(doc)) return Decoration.none;
  const refs = [
    ...findConversationRefs(doc),
    ...findAgentRefs(doc).map((ref) => ({ ...ref, kind: 'agent' })),
  ].toSorted((a, b) => a.start - b.start || a.end - b.end);
  if (refs.length === 0) return Decoration.none;
  const byRaw = new Map(labels.map((entry) => [entry.raw, entry]));
  const selection = state.selection.main;
  return Decoration.set(refs.map((ref) => {
    const inside = selection.empty && selection.head > ref.start && selection.head < ref.end;
    const entry = byRaw.get(ref.raw);
    return inside
      ? Decoration.mark({ class: 'composer-reference-source', attributes: { 'data-ref-kind': ref.kind, 'data-thread-ref-token': '' } }).range(ref.start, ref.end)
      : Decoration.replace({
          widget: new ReferenceWidget(ref.raw, entry?.label ?? ref.raw, ref.kind, entry?.unresolved === true),
          inclusive: false,
        }).range(ref.start, ref.end);
  }));
}

export interface ComposerInputProps {
  readonly inputRef: RefObject<ComposerInputHandle | null>;
  /**
   * Authoritative external value from the parent. Never feed live typing or
   * IME preedit echoes back through `value` while `externalRevision` is
   * provided; live editor state is owned by the editor itself until the next
   * authoritative external revision or owner switch arrives.
   */
  readonly value: string;
  /**
   * Monotonic token bumped strictly on authoritative external resets (parent
   * `props.value` / `valueRevision` reset, owner switch, programmatic clear).
   * When omitted (standalone unit tests), changes in `props.value` synthesize
   * a monotonic revision automatically.
   */
  readonly externalRevision?: number;
  /** Initial document used only on mount when upgrading from fallback `<textarea>`. */
  readonly initialValue?: string;
  /** Storage/owner identity (`sessionId:connectionId:scopeId:agentId`). */
  readonly ownerKey?: string;
  readonly references: readonly ComposerReferenceLabel[];
  readonly skillSpans?: readonly ComposerSkillSpan[];
  readonly disabled: boolean;
  readonly label: string;
  readonly placeholder: string;
  readonly sessionId?: string;
  readonly agentId: string;
  readonly autoFocus?: boolean;
  readonly enterKeyHint?: string;
  readonly onChange: (value: string, cursor: number) => void;
  readonly onSelection: (cursor: number) => void;
  readonly onKeyDown: (event: globalThis.KeyboardEvent) => void;
  readonly onFocus: () => void;
  readonly onBlur: () => void;
  readonly onCompositionStart: () => void;
  readonly onCompositionEnd: () => void;
  readonly onPaste: (event: ClipboardEvent) => void;
}

const inputTheme = EditorView.theme({
  '&': { backgroundColor: 'transparent', color: 'var(--color-ink)', fontSize: 'inherit', outline: 'none' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: '1.625', overflow: 'auto', maxHeight: '190px' },
  '.cm-content': { padding: '2px 0', minHeight: '28px', caretColor: 'var(--color-ink)', overflowWrap: 'anywhere' },
  '.cm-line': { padding: '0' },
  '.cm-placeholder': { color: 'var(--color-ink-faint)' },
  '.cm-selectionBackground': { backgroundColor: 'var(--color-selected)' },
});

export function ComposerCodeMirror(props: ComposerInputProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const propsRef = useRef(props);
  const config = useRef(new Compartment());
  const configMountedRef = useRef(false);
  const externalChange = useRef(false);
  const composingRef = useRef(false);
  const awaitingCompositionEndFlushRef = useRef(false);
  const pendingExternalValueRef = useRef<string | null>(null);
  const suppressFocusCallbacksRef = useRef(false);

  const normalizedExternalValue = normalizeComposerText(props.value);
  const prevStandaloneValueRef = useRef(normalizedExternalValue);
  const standaloneRevisionRef = useRef(0);
  const standaloneValueChanged = props.externalRevision === undefined && prevStandaloneValueRef.current !== normalizedExternalValue;
  const effectiveExternalRevision = props.externalRevision ?? (standaloneRevisionRef.current + (standaloneValueChanged ? 1 : 0));
  const resolvedOwnerKey = props.ownerKey ?? `${props.sessionId ?? ''}:${props.agentId}`;
  const syncToken = `${resolvedOwnerKey}#${effectiveExternalRevision}`;
  const prevSyncTokenRef = useRef(syncToken);

  const labelsRef = useRef(props.references);
  const emptySkillSpansRef = useRef<readonly ComposerSkillSpan[]>([]);
  const nextSkillSpans = props.skillSpans ?? emptySkillSpansRef.current;
  const skillSpansRef = useRef(nextSkillSpans);
  const dispatchedLabelsRef = useRef<readonly ComposerReferenceLabel[]>(props.references);
  const dispatchedSkillSpansRef = useRef<readonly ComposerSkillSpan[]>(nextSkillSpans);

  useLayoutEffect(() => {
    propsRef.current = props;
    labelsRef.current = props.references;
    skillSpansRef.current = nextSkillSpans;
    if (props.externalRevision === undefined) {
      prevStandaloneValueRef.current = normalizedExternalValue;
      standaloneRevisionRef.current = effectiveExternalRevision;
    }
  });
  const configuration = () => {
    const current = propsRef.current;
    return [
      EditorState.readOnly.of(current.disabled),
      EditorView.editable.of(!current.disabled),
      placeholder(current.placeholder),
      EditorView.contentAttributes.of(() => {
        const attributes: Record<string, string> = {
          'aria-label': current.label,
          'aria-multiline': 'true',
          'aria-disabled': String(current.disabled),
          'data-composer': '',
          'data-composer-input': '',
          'data-composer-agent': current.agentId,
          tabindex: current.disabled ? '-1' : '0',
        };
        if (current.sessionId !== undefined) attributes['data-composer-session'] = current.sessionId;
        if (current.autoFocus) attributes['data-autofocus'] = '';
        if (current.enterKeyHint !== undefined) attributes['enterkeyhint'] = current.enterKeyHint;
        return attributes;
      }),
    ];
  };

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    const references = StateField.define<DecorationSet>({
      create: (state) => referenceDecorations(state, labelsRef.current),
      update: (decorations, transaction) => {
        const force = transaction.effects.some((effect) => effect.is(refreshReferences));
        if (!transaction.docChanged && transaction.selection === undefined && !force) {
          return decorations;
        }
        if (composingRef.current) {
          return transaction.docChanged ? decorations.map(transaction.changes) : decorations;
        }
        if (decorations === Decoration.none) {
          if (!transaction.docChanged && !force) return decorations;
          if (!hasReferenceCandidate(transaction.state.sliceDoc())) return decorations;
        }
        return referenceDecorations(transaction.state, labelsRef.current);
      },
      provide: (field) => [
        EditorView.decorations.from(field),
        EditorView.atomicRanges.of((view) => view.state.field(field)),
      ],
    });
    const skillTokens = StateField.define<DecorationSet>({
      create: (state) => skillTokenDecorations(state, skillSpansRef.current),
      update: (decorations, transaction) => {
        const force = transaction.effects.some((effect) => effect.is(refreshSkillTokens));
        if (!transaction.docChanged && !force) return decorations;
        if (!force) {
          return decorations === Decoration.none ? decorations : decorations.map(transaction.changes);
        }
        if (decorations === Decoration.none && skillSpansRef.current.length === 0) return decorations;
        return skillTokenDecorations(transaction.state, skillSpansRef.current);
      },
      provide: (field) => EditorView.decorations.from(field),
    });
    let compositionKey = false;
    let compositionFlushFrame = 0;
    let compositionRefreshFrame = 0;
    let compositionEndGeneration = 0;
    let pendingCompositionStartAfterFlush = false;
    let pendingBlurAfterComposition = false;
    let pendingImeResyncAfterComposition = false;
    let hiddenWithFocus = false;
    let scheduleImeResyncRef: (() => void) | null = null;
    suppressFocusCallbacksRef.current = false;
    let observingCompositionDom = false;
    let hasUnflushedCompositionDomMutation = false;

    const compositionDomObserver = typeof MutationObserver === 'function'
      ? new MutationObserver(() => {
          hasUnflushedCompositionDomMutation = true;
        })
      : null;

    const observeCompositionDom = (targetView: EditorView) => {
      if (compositionDomObserver === null || observingCompositionDom) return;
      compositionDomObserver.observe(targetView.contentDOM, {
        characterData: true,
        childList: true,
        subtree: true,
      });
      observingCompositionDom = true;
      compositionDomObserver.takeRecords();
      hasUnflushedCompositionDomMutation = false;
    };

    const disconnectCompositionDom = () => {
      if (compositionDomObserver !== null && observingCompositionDom) {
        compositionDomObserver.disconnect();
        observingCompositionDom = false;
      }
      hasUnflushedCompositionDomMutation = false;
    };

    const hasPendingCompositionDomMutation = (): boolean => {
      if (compositionDomObserver !== null && observingCompositionDom && compositionDomObserver.takeRecords().length > 0) {
        hasUnflushedCompositionDomMutation = true;
      }
      return hasUnflushedCompositionDomMutation;
    };

    const usesAndroidDelayedDomFlush = (targetView: EditorView): boolean => {
      const domWithEditContext = targetView.contentDOM as HTMLElement & { editContext?: unknown };
      if (domWithEditContext.editContext !== undefined && domWithEditContext.editContext !== null) return false;
      const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
      return /Android/i.test(ua) && /Chrome\//i.test(ua);
    };

    const schedulePostCompositionFlush = (targetView: EditorView, generation: number) => {
      if (compositionFlushFrame !== 0) {
        cancelAnimationFrame(compositionFlushFrame);
        compositionFlushFrame = 0;
      }
      const attemptFinalize = (remainingFrameRetries: number, remainingMicrotaskRetries: number) => {
        if (!awaitingCompositionEndFlushRef.current || generation !== compositionEndGeneration) return;
        if (hasPendingCompositionDomMutation()) {
          if (remainingMicrotaskRetries > 0) {
            queueMicrotask(() => {
              attemptFinalize(remainingFrameRetries, remainingMicrotaskRetries - 1);
            });
            return;
          }
          if (remainingFrameRetries > 0) {
            compositionFlushFrame = requestAnimationFrame(() => {
              compositionFlushFrame = 0;
              attemptFinalize(remainingFrameRetries - 1, 0);
            });
            return;
          }
        }
        finalizeCompositionEnd(generation);
      };
      if (usesAndroidDelayedDomFlush(targetView)) {
        // On Chrome Android without EditContext, CM6's `observers.compositionend`
        // calls `view.observer.flushSoon()` (`requestAnimationFrame`), and an
        // intervening Android Backspace/Enter `beforeinput` can defer flushing
        // again via `delayAndroidKey()`. Verify that no un-flushed DOM mutation
        // remains before finalizing from the backup frame.
        compositionFlushFrame = requestAnimationFrame(() => {
          compositionFlushFrame = 0;
          attemptFinalize(4, 0);
        });
      } else {
        queueMicrotask(() => {
          attemptFinalize(2, 2);
        });
      }
    };

    const finalizeCompositionEnd = (generation: number) => {
      if (!awaitingCompositionEndFlushRef.current || generation !== compositionEndGeneration) return;
      if (compositionFlushFrame !== 0) {
        cancelAnimationFrame(compositionFlushFrame);
        compositionFlushFrame = 0;
      }
      awaitingCompositionEndFlushRef.current = false;
      composingRef.current = false;
      const shouldRestartComposition = pendingCompositionStartAfterFlush;
      pendingCompositionStartAfterFlush = false;
      const shouldDeliverDeferredBlur = pendingBlurAfterComposition && !shouldRestartComposition;
      if (!shouldRestartComposition) {
        pendingBlurAfterComposition = false;
        disconnectCompositionDom();
      }
      const view = viewRef.current;
      if (view === null) return;
      markInteractiveInputActive(IME_INTERACTIVE_WINDOW_MS);
      if (pendingExternalValueRef.current !== null) {
        const pendingValue = pendingExternalValueRef.current;
        pendingExternalValueRef.current = null;
        if (view.state.sliceDoc() !== pendingValue) {
          externalChange.current = true;
          try {
            const resetEffects: StateEffect<unknown>[] = [];
            if (skillSpansRef.current.length > 0) {
              dispatchedSkillSpansRef.current = skillSpansRef.current;
              resetEffects.push(refreshSkillTokens.of(null));
            }
            view.dispatch({
              changes: { from: 0, to: view.state.doc.length, insert: pendingValue },
              annotations: Transaction.addToHistory.of(false),
              ...(resetEffects.length > 0 ? { effects: resetEffects } : {}),
            });
          } finally {
            externalChange.current = false;
          }
        }
      }
      propsRef.current.onCompositionEnd();
      if (shouldRestartComposition) {
        if (compositionRefreshFrame !== 0) {
          cancelAnimationFrame(compositionRefreshFrame);
          compositionRefreshFrame = 0;
        }
        observeCompositionDom(view);
        composingRef.current = true;
        markInteractiveInputActive(IME_INTERACTIVE_WINDOW_MS);
        propsRef.current.onCompositionStart();
        return;
      }
      if (shouldDeliverDeferredBlur && !view.hasFocus && !suppressFocusCallbacksRef.current) {
        propsRef.current.onBlur();
      }
      if (pendingImeResyncAfterComposition) {
        pendingImeResyncAfterComposition = false;
        scheduleImeResyncRef?.();
      }
      if (compositionRefreshFrame !== 0) cancelAnimationFrame(compositionRefreshFrame);
      compositionRefreshFrame = requestAnimationFrame(() => {
        compositionRefreshFrame = 0;
        if (viewRef.current !== view || !view.dom.isConnected || composingRef.current || awaitingCompositionEndFlushRef.current || view.composing) return;
        const effects: StateEffect<unknown>[] = [];
        const labelsChanged = !sameReferenceLabels(dispatchedLabelsRef.current, labelsRef.current);
        if (labelsChanged || view.state.field(references) !== Decoration.none || hasReferenceCandidate(view.state.sliceDoc())) {
          dispatchedLabelsRef.current = labelsRef.current;
          effects.push(refreshReferences.of(null));
        }
        if (!sameSkillSpans(dispatchedSkillSpansRef.current, skillSpansRef.current)) {
          dispatchedSkillSpansRef.current = skillSpansRef.current;
          effects.push(refreshSkillTokens.of(null));
        }
        if (effects.length > 0) view.dispatch({ effects });
      });
    };

    const view = new EditorView({
      parent: container,
      state: EditorState.create({
        doc: normalizeComposerText(propsRef.current.initialValue ?? propsRef.current.value),
        extensions: [
          inputTheme, EditorView.lineWrapping, references, skillTokens,
          config.current.of(configuration()),
          EditorView.domEventHandlers({
            beforeinput: () => {
              markInteractiveInputActive(composingRef.current ? IME_INTERACTIVE_WINDOW_MS : INPUT_INTERACTIVE_WINDOW_MS);
              return false;
            },
            keydown: (event) => {
              const rawComposing = event.isComposing || event.keyCode === 229;
              if (!rawComposing && awaitingCompositionEndFlushRef.current) {
                pendingCompositionStartAfterFlush = false;
                if (!hasPendingCompositionDomMutation()) {
                  finalizeCompositionEnd(compositionEndGeneration);
                }
              }
              compositionKey = composingRef.current || rawComposing;
              markInteractiveInputActive(compositionKey ? IME_INTERACTIVE_WINDOW_MS : INPUT_INTERACTIVE_WINDOW_MS);
              if (compositionKey) return false;
              propsRef.current.onKeyDown(event);
              return event.defaultPrevented;
            },
            focus: () => {
              pendingBlurAfterComposition = false;
              if (!suppressFocusCallbacksRef.current) propsRef.current.onFocus();
            },
            blur: () => {
              if (awaitingCompositionEndFlushRef.current) {
                // Do not finalize synchronously before CM6's DOMObserver flushes
                // pending IME mutations (otherwise `sliceDoc()` still holds preedit
                // and the later flush creates a second undo entry); deliver `onBlur`
                // right after `finalizeCompositionEnd` commits the flushed text.
                if (!suppressFocusCallbacksRef.current) {
                  pendingBlurAfterComposition = true;
                }
                return false;
              }
              if (!suppressFocusCallbacksRef.current) propsRef.current.onBlur();
            },
            compositionstart: (_event, targetView) => {
              observeCompositionDom(targetView);
              if (awaitingCompositionEndFlushRef.current) {
                if (compositionFlushFrame !== 0 || hasPendingCompositionDomMutation()) {
                  // CM6's DOMObserver has not flushed phrase #1's DOM text into
                  // `view.state` yet (Chrome Android `flushSoon()` rAF or same-task
                  // pending mutation). Defer finalizing phrase #1 until
                  // `updateListener` or the flush check sees the settled DOM text,
                  // then chain `onCompositionStart()` for phrase #2.
                  pendingCompositionStartAfterFlush = true;
                  composingRef.current = true;
                  markInteractiveInputActive(IME_INTERACTIVE_WINDOW_MS);
                  return;
                }
                finalizeCompositionEnd(compositionEndGeneration);
              }
              if (compositionRefreshFrame !== 0) {
                cancelAnimationFrame(compositionRefreshFrame);
                compositionRefreshFrame = 0;
              }
              observeCompositionDom(targetView);
              composingRef.current = true;
              markInteractiveInputActive(IME_INTERACTIVE_WINDOW_MS);
              propsRef.current.onCompositionStart();
            },
            compositionupdate: (event, targetView) => {
              if (pendingCompositionStartAfterFlush && event.data !== '') {
                // Phrase #2 already mutated the DOM before phrase #1 flushed;
                // stay in one continuous composition so phrase #2's preedit is never
                // committed as phrase #1.
                pendingCompositionStartAfterFlush = false;
                awaitingCompositionEndFlushRef.current = false;
                compositionEndGeneration += 1;
                if (compositionFlushFrame !== 0) {
                  cancelAnimationFrame(compositionFlushFrame);
                  compositionFlushFrame = 0;
                }
              }
              if (!composingRef.current) {
                observeCompositionDom(targetView);
                composingRef.current = true;
                propsRef.current.onCompositionStart();
              }
              markInteractiveInputActive(IME_INTERACTIVE_WINDOW_MS);
            },
            compositionend: (_event, targetView) => {
              pendingCompositionStartAfterFlush = false;
              hasPendingCompositionDomMutation();
              markInteractiveInputActive(IME_INTERACTIVE_WINDOW_MS);
              awaitingCompositionEndFlushRef.current = true;
              const generation = ++compositionEndGeneration;
              schedulePostCompositionFlush(targetView, generation);
            },
            paste: (event) => {
              propsRef.current.onPaste(event);
              return event.defaultPrevented;
            },
            drop: (event) => {
              const dt = event.dataTransfer;
              if (dt === null || dt === undefined) return false;
              // Block CodeMirror's built-in `handlers.drop`, which calls
              // `FileReader.readAsText` and inserts dropped text file bodies
              // into the editor. Returning `true` skips the built-in handler
              // (and calls `preventDefault()`) while still bubbling to the
              // enclosing Composer card / shell path-insertion handlers.
              return (dt.files?.length ?? 0) > 0 || Array.from(dt.types ?? []).includes('Files');
            },
          }),
          keymap.of(standardKeymap.map((binding) => ({
            ...binding,
            preventDefault: false,
            run: (view) => !compositionKey && (binding.key === 'Enter' ? insertNewline(view) : binding.run?.(view) ?? false),
            shift: binding.shift === undefined ? undefined : (view) => !compositionKey && (binding.key === 'Enter' ? insertNewline(view) : binding.shift!(view)),
          }))),
          EditorView.updateListener.of((update) => {
            if (externalChange.current) return;
            if (!update.docChanged && !update.selectionSet) return;
            if (compositionDomObserver !== null && observingCompositionDom) {
              compositionDomObserver.takeRecords();
            }
            hasUnflushedCompositionDomMutation = false;
            if (
              awaitingCompositionEndFlushRef.current
              && (pendingCompositionStartAfterFlush || (!update.view.composing && !update.view.compositionStarted))
            ) {
              finalizeCompositionEnd(compositionEndGeneration);
              return;
            }
            const current = propsRef.current;
            if (current.disabled) return;
            if (update.docChanged) current.onChange(update.state.sliceDoc(), update.state.selection.main.head);
            else if (update.selectionSet) current.onSelection(update.state.selection.main.head);
          }),
        ],
      }),
    });
    viewRef.current = view;
    dispatchedLabelsRef.current = labelsRef.current;
    dispatchedSkillSpansRef.current = skillSpansRef.current;
    const handle: ComposerInputHandle = {
      element: view.contentDOM,
      get value() { return view.state.sliceDoc(); },
      get selectionStart() { return view.state.selection.main.from; },
      get selectionEnd() { return view.state.selection.main.to; },
      get selectionDirection() { return view.state.selection.main.anchor > view.state.selection.main.head ? 'backward' : 'forward'; },
      get disabled() { return view.state.readOnly; },
      focus: (options) => { view.contentDOM.focus(options); },
      setSelectionRange: (start, end, direction) => {
        const from = Math.max(0, Math.min(start, view.state.doc.length));
        const to = Math.max(0, Math.min(end, view.state.doc.length));
        view.dispatch({ selection: direction === 'backward' ? { anchor: to, head: from } : { anchor: from, head: to } });
      },
      setRangeText: (text, start = view.state.selection.main.from, end = view.state.selection.main.to, mode = 'preserve') => {
        const inserted = view.state.toText(text);
        const cursor = start + inserted.length;
        const selection = mode === 'select'
          ? { anchor: start, head: cursor }
          : { anchor: mode === 'start' ? start : cursor };
        view.dispatch({ changes: { from: start, to: end, insert: inserted }, selection, userEvent: 'input' });
      },
      setValueAndCursor: (value, cursor) => {
        const normalized = normalizeComposerText(value);
        const rawAt = Math.max(0, Math.min(cursor, value.length));
        const at = view.state.toText(value.slice(0, rawAt)).length;
        pendingExternalValueRef.current = null;
        externalChange.current = true;
        try {
          const effects: StateEffect<unknown>[] = [];
          if (skillSpansRef.current.length > 0) {
            dispatchedSkillSpansRef.current = skillSpansRef.current;
            effects.push(refreshSkillTokens.of(null));
          }
          view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: normalized },
            selection: { anchor: at },
            annotations: Transaction.addToHistory.of(false),
            ...(effects.length > 0 ? { effects } : {}),
          });
        } finally {
          externalChange.current = false;
        }
      },
      select: () => { view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } }); },
    };
    propsRef.current.inputRef.current = handle;
    const unregister = registerComposerInput(handle);
    let imeSyncFrame = 0;
    let lastSyncedRect: { left: number; top: number; width: number; height: number } | null = null;
    const isImeComposing = (): boolean =>
      composingRef.current
      || view.composing
      || view.compositionStarted
      || awaitingCompositionEndFlushRef.current;
    const readEditorRect = () => {
      const rect = view.dom.getBoundingClientRect();
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
    };
    const rectMoved = (
      prev: { left: number; top: number; width: number; height: number } | null,
      next: { left: number; top: number; width: number; height: number },
    ): boolean =>
      prev === null
      || Math.abs(prev.left - next.left) >= 0.5
      || Math.abs(prev.top - next.top) >= 0.5
      || Math.abs(prev.width - next.width) >= 0.5
      || Math.abs(prev.height - next.height) >= 0.5;
    const syncNativeImeCaretRect = () => {
      if (isImeComposing()) {
        pendingImeResyncAfterComposition = true;
        return;
      }
      if (imeSyncFrame !== 0) cancelAnimationFrame(imeSyncFrame);
      imeSyncFrame = requestAnimationFrame(() => {
        imeSyncFrame = 0;
        if (!view.dom.isConnected || propsRef.current.disabled) return;
        if (isImeComposing()) {
          pendingImeResyncAfterComposition = true;
          return;
        }
        if (!view.hasFocus) return;
        if (syncNativeImeSelection(view)) {
          lastSyncedRect = readEditorRect();
        }
      });
    };
    scheduleImeResyncRef = syncNativeImeCaretRect;
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        if (view.hasFocus && !isImeComposing()) {
          hiddenWithFocus = true;
          suppressFocusCallbacksRef.current = true;
          try {
            view.contentDOM.blur();
          } finally {
            suppressFocusCallbacksRef.current = false;
          }
        }
        return;
      }
      if (hiddenWithFocus) {
        hiddenWithFocus = false;
        if (!propsRef.current.disabled && (document.activeElement === null || document.activeElement === document.body)) {
          suppressFocusCallbacksRef.current = true;
          try {
            view.contentDOM.focus({ preventScroll: true });
          } finally {
            suppressFocusCallbacksRef.current = false;
          }
        }
      }
      syncNativeImeCaretRect();
    };
    const syncNativeImeCaretRectIfMoved = () => {
      if (!view.dom.isConnected || propsRef.current.disabled || !view.hasFocus) return;
      if (isImeComposing()) {
        pendingImeResyncAfterComposition = true;
        return;
      }
      const nextRect = readEditorRect();
      if (rectMoved(lastSyncedRect, nextRect)) {
        syncNativeImeCaretRect();
      }
    };
    const layoutResizeObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(syncNativeImeCaretRectIfMoved)
      : null;
    if (layoutResizeObserver !== null) {
      const observed = new Set<Element>([view.dom]);
      const seat = container.closest('[data-composer-seat]');
      if (seat !== null) observed.add(seat);
      for (const target of observed) {
        layoutResizeObserver.observe(target);
      }
    }
    const visualViewport = window.visualViewport;
    window.addEventListener('focus', syncNativeImeCaretRect);
    window.addEventListener('resize', syncNativeImeCaretRect);
    window.addEventListener('kiki:ime-resync', syncNativeImeCaretRect);
    window.addEventListener(KIKI_ZOOM_CHANGE_EVENT, syncNativeImeCaretRect);
    visualViewport?.addEventListener('resize', syncNativeImeCaretRectIfMoved);
    visualViewport?.addEventListener('scroll', syncNativeImeCaretRectIfMoved);
    document.addEventListener('visibilitychange', onVisibilityChange);
    syncNativeImeCaretRect();
    return () => {
      suppressFocusCallbacksRef.current = true;
      scheduleImeResyncRef = null;
      disconnectCompositionDom();
      layoutResizeObserver?.disconnect();
      if (imeSyncFrame !== 0) cancelAnimationFrame(imeSyncFrame);
      if (compositionFlushFrame !== 0) cancelAnimationFrame(compositionFlushFrame);
      if (compositionRefreshFrame !== 0) cancelAnimationFrame(compositionRefreshFrame);
      window.removeEventListener('focus', syncNativeImeCaretRect);
      window.removeEventListener('resize', syncNativeImeCaretRect);
      window.removeEventListener('kiki:ime-resync', syncNativeImeCaretRect);
      window.removeEventListener(KIKI_ZOOM_CHANGE_EVENT, syncNativeImeCaretRect);
      visualViewport?.removeEventListener('resize', syncNativeImeCaretRectIfMoved);
      visualViewport?.removeEventListener('scroll', syncNativeImeCaretRectIfMoved);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      unregister();
      if (propsRef.current.inputRef.current === handle) {
        propsRef.current.inputRef.current = null;
      }
      view.destroy();
      viewRef.current = null;
      configMountedRef.current = false;
      awaitingCompositionEndFlushRef.current = false;
      composingRef.current = false;
      pendingExternalValueRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    if (prevSyncTokenRef.current === syncToken) return;
    prevSyncTokenRef.current = syncToken;
    const view = viewRef.current;
    if (view === null) return;
    if (
      view.composing
      || view.compositionStarted
      || composingRef.current
      || awaitingCompositionEndFlushRef.current
    ) {
      pendingExternalValueRef.current = normalizedExternalValue;
      return;
    }
    pendingExternalValueRef.current = null;
    if (view.state.sliceDoc() === normalizedExternalValue) return;
    externalChange.current = true;
    try {
      const effects: StateEffect<unknown>[] = [];
      if (skillSpansRef.current.length > 0) {
        dispatchedSkillSpansRef.current = skillSpansRef.current;
        effects.push(refreshSkillTokens.of(null));
      }
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: normalizedExternalValue },
        annotations: Transaction.addToHistory.of(false),
        ...(effects.length > 0 ? { effects } : {}),
      });
    } finally {
      externalChange.current = false;
    }
  }, [syncToken, normalizedExternalValue]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (view === null) return;
    if (!configMountedRef.current) {
      configMountedRef.current = true;
      return;
    }
    const focused = view.hasFocus;
    view.dispatch({ effects: config.current.reconfigure(configuration()) });
    if (props.disabled && focused) {
      suppressFocusCallbacksRef.current = true;
      try {
        view.contentDOM.blur();
      } finally {
        suppressFocusCallbacksRef.current = false;
      }
    }
  }, [props.disabled, props.label, props.placeholder, props.sessionId, props.agentId, props.autoFocus, props.enterKeyHint]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (
      view === null
      || view.composing
      || composingRef.current
      || awaitingCompositionEndFlushRef.current
      || sameReferenceLabels(dispatchedLabelsRef.current, props.references)
    ) {
      return;
    }
    dispatchedLabelsRef.current = props.references;
    view.dispatch({ effects: refreshReferences.of(null) });
  }, [props.references]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (
      view === null
      || view.composing
      || composingRef.current
      || awaitingCompositionEndFlushRef.current
      || sameSkillSpans(dispatchedSkillSpansRef.current, nextSkillSpans)
    ) {
      return;
    }
    dispatchedSkillSpansRef.current = nextSkillSpans;
    view.dispatch({ effects: refreshSkillTokens.of(null) });
  }, [nextSkillSpans]);

  return (
    <div
      ref={containerRef}
      className="composer-input text-[length:var(--kiki-prose-font-size,14.5px)] pointer-coarse:text-[length:max(16px,var(--kiki-prose-font-size,14.5px))]"
    />
  );
}
