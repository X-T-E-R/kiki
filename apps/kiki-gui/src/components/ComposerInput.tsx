import { memo, useEffect, useLayoutEffect, useRef, useState, type ComponentType } from 'react';

import { markInteractiveInputActive } from '@kiki/session-core/session';

import { normalizeComposerText, registerComposerInput, type ComposerInputHandle } from '../lib/composerInput';
import { useMediaQuery, usePhoneMode } from '../lib/layoutHooks';
import type { ComposerInputProps } from './ComposerCodeMirror';

export type { ComposerInputProps, ComposerReferenceLabel, ComposerSkillSpan } from './ComposerCodeMirror';

type CodeMirrorComponent = ComponentType<ComposerInputProps>;

let loadedCodeMirror: CodeMirrorComponent | null = null;
let codeMirrorLoadPromise: Promise<CodeMirrorComponent> | null = null;

/** Test seam: synchronously populate CodeMirror so jsdom suites that inspect EditorView immediately work. */
export function registerComposerCodeMirror(impl: CodeMirrorComponent): void {
  loadedCodeMirror = impl;
}

function loadComposerCodeMirror(): Promise<CodeMirrorComponent> {
  if (loadedCodeMirror !== null) return Promise.resolve(loadedCodeMirror);
  codeMirrorLoadPromise ??= import('./ComposerCodeMirror').then((mod) => {
    loadedCodeMirror = mod.ComposerCodeMirror;
    return mod.ComposerCodeMirror;
  });
  return codeMirrorLoadPromise;
}

interface PendingUpgradeFocus {
  readonly start: number;
  readonly end: number;
  readonly direction: 'forward' | 'backward' | 'none';
}

export const ComposerInput = memo(function ComposerInput(props: ComposerInputProps) {
  const phoneMode = usePhoneMode();
  const isNarrowViewport = useMediaQuery('(max-width: 767px)');
  const isPhone = phoneMode || isNarrowViewport;
  const [activated, setActivated] = useState(false);
  const [editorReady, setEditorReady] = useState(() => loadedCodeMirror !== null);
  const [composing, setComposing] = useState(false);

  const normalizedExternalValue = normalizeComposerText(props.value);
  const prevStandaloneValueRef = useRef(normalizedExternalValue);
  const standaloneRevisionRef = useRef(0);
  const standaloneValueChanged = props.externalRevision === undefined && prevStandaloneValueRef.current !== normalizedExternalValue;
  const effectiveExternalRevision = props.externalRevision ?? (standaloneRevisionRef.current + (standaloneValueChanged ? 1 : 0));
  const resolvedOwnerKey = props.ownerKey ?? `${props.sessionId ?? ''}:${props.agentId}`;
  const syncToken = `${resolvedOwnerKey}#${effectiveExternalRevision}`;

  const composingRef = useRef(false);
  const editorFocusedRef = useRef(false);
  const committedEditorGenerationRef = useRef(0);
  const liveValueRef = useRef(normalizeComposerText(props.initialValue ?? props.value));
  const pendingExternalValueRef = useRef<string | null>(null);
  const prevSyncTokenRef = useRef(syncToken);
  const prevOwnerKeyRef = useRef(resolvedOwnerKey);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pendingFocusRef = useRef<PendingUpgradeFocus | null>(null);
  const programmaticFocusRef = useRef(false);
  const suppressTextareaBlurRef = useRef(false);
  const propsRef = useRef(props);

  const hasPendingAuthoritativeSync = prevSyncTokenRef.current !== syncToken;
  const ownerChanging = prevOwnerKeyRef.current !== resolvedOwnerKey;
  const retireActiveComposition = ownerChanging && composingRef.current;
  const editorGeneration = committedEditorGenerationRef.current + (retireActiveComposition ? 1 : 0);
  const upgradeInitialValue =
    hasPendingAuthoritativeSync && (ownerChanging || !composingRef.current)
      ? normalizedExternalValue
      : liveValueRef.current;

  const hasRichContent =
    normalizedExternalValue !== ''
    || liveValueRef.current !== ''
    || props.references.length > 0
    || (props.skillSpans?.length ?? 0) > 0
    || (!isPhone && props.autoFocus === true);
  const deferLoad = isPhone && !activated && !hasRichContent;

  useEffect(() => {
    if (deferLoad || loadedCodeMirror !== null) return;
    let active = true;
    void loadComposerCodeMirror().then(() => {
      if (active) setEditorReady(true);
    });
    return () => {
      active = false;
    };
  }, [deferLoad]);

  const useCodeMirror = !deferLoad && editorReady && loadedCodeMirror !== null && (!composing || ownerChanging);

  useLayoutEffect(() => {
    propsRef.current = props;
    if (props.externalRevision === undefined) {
      prevStandaloneValueRef.current = normalizedExternalValue;
      standaloneRevisionRef.current = effectiveExternalRevision;
    }
  });

  useLayoutEffect(() => {
    if (useCodeMirror) return;
    const el = textareaRef.current;
    if (el === null) return;
    suppressTextareaBlurRef.current = false;
    const handle: ComposerInputHandle = {
      element: el,
      get value() { return el.value; },
      get selectionStart() { return el.selectionStart ?? 0; },
      get selectionEnd() { return el.selectionEnd ?? 0; },
      get selectionDirection() { return el.selectionDirection ?? 'none'; },
      get disabled() { return el.disabled; },
      focus: (options) => {
        programmaticFocusRef.current = true;
        try {
          el.focus(options);
        } finally {
          programmaticFocusRef.current = false;
        }
        if (!isPhone) setActivated(true);
      },
      setSelectionRange: (start, end, direction) => {
        el.setSelectionRange(start, end, direction);
      },
      setRangeText: (text, start = el.selectionStart ?? 0, end = el.selectionEnd ?? 0, mode = 'preserve') => {
        el.setRangeText(text, start, end, mode);
        liveValueRef.current = normalizeComposerText(el.value);
        propsRef.current.onChange(el.value, el.selectionEnd ?? el.value.length);
      },
      setValueAndCursor: (value, cursor) => {
        const normalized = normalizeComposerText(value);
        const at = Math.max(0, Math.min(cursor, normalized.length));
        pendingExternalValueRef.current = null;
        liveValueRef.current = normalized;
        el.value = normalized;
        el.setSelectionRange(at, at);
      },
      select: () => { el.select(); },
    };
    propsRef.current.inputRef.current = handle;
    const unregister = registerComposerInput(handle);
    return () => {
      suppressTextareaBlurRef.current = true;
      unregister();
      if (propsRef.current.inputRef.current === handle) {
        propsRef.current.inputRef.current = null;
      }
    };
  }, [useCodeMirror, editorGeneration]);

  useLayoutEffect(() => {
    const prevCommittedGeneration = committedEditorGenerationRef.current;
    committedEditorGenerationRef.current = editorGeneration;
    const didRemount = editorGeneration !== prevCommittedGeneration;
    if (prevSyncTokenRef.current === syncToken) return;
    prevSyncTokenRef.current = syncToken;
    const ownerChanged = prevOwnerKeyRef.current !== resolvedOwnerKey;
    prevOwnerKeyRef.current = resolvedOwnerKey;
    if (ownerChanged) {
      const wasFocused = editorFocusedRef.current;
      composingRef.current = false;
      setComposing(false);
      pendingExternalValueRef.current = null;
      pendingFocusRef.current = null;
      liveValueRef.current = normalizedExternalValue;
      if (didRemount) {
        editorFocusedRef.current = false;
        const active = document.activeElement;
        const focusUnclaimed = active === null || active === document.body;
        if (wasFocused && focusUnclaimed && !propsRef.current.disabled) {
          propsRef.current.inputRef.current?.focus({ preventScroll: true });
          if (document.activeElement === propsRef.current.inputRef.current?.element) {
            editorFocusedRef.current = true;
          }
        }
        return;
      }
      if (textareaRef.current !== null && textareaRef.current.value !== normalizedExternalValue) {
        textareaRef.current.value = normalizedExternalValue;
      }
      return;
    }
    if (!useCodeMirror && composingRef.current) {
      pendingExternalValueRef.current = normalizedExternalValue;
      return;
    }
    pendingExternalValueRef.current = null;
    pendingFocusRef.current = null;
    liveValueRef.current = normalizedExternalValue;
    if (textareaRef.current !== null && textareaRef.current.value !== normalizedExternalValue) {
      textareaRef.current.value = normalizedExternalValue;
    }
  }, [syncToken, normalizedExternalValue, resolvedOwnerKey, useCodeMirror, editorGeneration]);

  useLayoutEffect(() => {
    if (!useCodeMirror) return;
    const pending = pendingFocusRef.current;
    if (pending === null) return;
    pendingFocusRef.current = null;
    const handle = propsRef.current.inputRef.current;
    if (handle === null) return;
    handle.focus({ preventScroll: true });
    handle.setSelectionRange(pending.start, pending.end, pending.direction);
  }, [useCodeMirror]);

  if (useCodeMirror) {
    const Editor = loadedCodeMirror!;
    return (
      <Editor
        key={editorGeneration}
        {...props}
        value={normalizedExternalValue}
        externalRevision={effectiveExternalRevision}
        initialValue={upgradeInitialValue}
        ownerKey={resolvedOwnerKey}
        onFocus={() => {
          editorFocusedRef.current = true;
          propsRef.current.onFocus();
        }}
        onBlur={() => {
          editorFocusedRef.current = false;
          propsRef.current.onBlur();
        }}
        onCompositionStart={() => {
          composingRef.current = true;
          propsRef.current.onCompositionStart();
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
          propsRef.current.onCompositionEnd();
        }}
      />
    );
  }

  const triggerUpgrade = (captureFocus: boolean) => {
    if (captureFocus && textareaRef.current !== null) {
      const currentLength = textareaRef.current.value.length;
      pendingFocusRef.current = {
        start: textareaRef.current.selectionStart ?? currentLength,
        end: textareaRef.current.selectionEnd ?? currentLength,
        direction: textareaRef.current.selectionDirection ?? 'none',
      };
    }
    if (!activated) setActivated(true);
  };

  return (
    <div className="composer-input text-[length:var(--kiki-prose-font-size,14.5px)] pointer-coarse:text-[length:max(16px,var(--kiki-prose-font-size,14.5px))]">
      <textarea
        key={editorGeneration}
        ref={textareaRef}
        rows={1}
        defaultValue={upgradeInitialValue}
        disabled={props.disabled}
        aria-label={props.label}
        aria-multiline="true"
        aria-disabled={props.disabled}
        placeholder={props.placeholder}
        enterKeyHint={props.enterKeyHint as 'enter' | 'done' | 'go' | 'next' | 'previous' | 'search' | 'send' | undefined}
        data-composer=""
        data-composer-input=""
        data-composer-agent={props.agentId}
        data-composer-session={props.sessionId}
        data-autofocus={props.autoFocus ? '' : undefined}
        className="w-full resize-none bg-transparent text-ink placeholder:text-ink-faint outline-none py-[2px] min-h-[28px] max-h-[190px] leading-[1.625] overflow-auto block"
        onPointerDown={() => { triggerUpgrade(true); }}
        onFocus={() => {
          if (programmaticFocusRef.current) return;
          editorFocusedRef.current = true;
          if (!isPhone || activated) triggerUpgrade(true);
          else if (textareaRef.current !== null) {
            const currentLength = textareaRef.current.value.length;
            pendingFocusRef.current = {
              start: textareaRef.current.selectionStart ?? currentLength,
              end: textareaRef.current.selectionEnd ?? currentLength,
              direction: textareaRef.current.selectionDirection ?? 'none',
            };
          }
          props.onFocus();
        }}
        onBlur={() => {
          if (programmaticFocusRef.current || suppressTextareaBlurRef.current) return;
          editorFocusedRef.current = false;
          pendingFocusRef.current = null;
          props.onBlur();
        }}
        onChange={(event) => {
          const isComposing = composingRef.current;
          markInteractiveInputActive(isComposing ? 240 : 160);
          liveValueRef.current = normalizeComposerText(event.target.value);
          if (!isComposing) {
            triggerUpgrade(true);
          }
          props.onChange(event.target.value, event.target.selectionStart ?? event.target.value.length);
        }}
        onSelect={(event) => {
          const target = event.currentTarget;
          if (pendingFocusRef.current !== null) {
            pendingFocusRef.current = {
              start: target.selectionStart ?? 0,
              end: target.selectionEnd ?? 0,
              direction: target.selectionDirection ?? 'none',
            };
          }
          props.onSelection(target.selectionStart ?? 0);
        }}
        onKeyDown={(event) => {
          const rawIme = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
          const isImeKey = composingRef.current || rawIme;
          markInteractiveInputActive(isImeKey ? 240 : 160);
          if (isImeKey) return;
          triggerUpgrade(true);
          props.onKeyDown(event.nativeEvent);
        }}
        onCompositionStart={() => {
          composingRef.current = true;
          setComposing(true);
          markInteractiveInputActive(240);
          props.onCompositionStart();
        }}
        onCompositionUpdate={() => {
          if (!composingRef.current) {
            composingRef.current = true;
            setComposing(true);
            props.onCompositionStart();
          }
          markInteractiveInputActive(240);
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
          if (pendingExternalValueRef.current !== null) {
            const pendingValue = pendingExternalValueRef.current;
            pendingExternalValueRef.current = null;
            liveValueRef.current = pendingValue;
            if (textareaRef.current !== null && textareaRef.current.value !== pendingValue) {
              textareaRef.current.value = pendingValue;
            }
          } else if (textareaRef.current !== null) {
            liveValueRef.current = normalizeComposerText(textareaRef.current.value);
          }
          setComposing(false);
          markInteractiveInputActive(240);
          props.onCompositionEnd();
          triggerUpgrade(true);
        }}
        onPaste={(event) => {
          triggerUpgrade(true);
          props.onPaste(event.nativeEvent);
        }}
      />
    </div>
  );
});
