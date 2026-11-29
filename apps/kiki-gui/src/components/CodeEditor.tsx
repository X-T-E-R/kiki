/**
 * CodeEditor — thin React wrapper over a CodeMirror 6 EditorView for the
 * preview workspace. One editor instance per mounted tab (the workspace keeps
 * every tab's view mounted, hidden when inactive, so undo history and scroll
 * position survive tab switches).
 *
 * The value flow is deliberately one-directional: user edits leave through
 * `onChange`, and the document is only overwritten externally when
 * `generation` changes (initial load, conflict reload) — never on every
 * keystroke echo, which would reset the cursor. Languages resolve from
 * @codemirror/language-data by filename and load lazily; Mod-S is bound to
 * `onSaveShortcut`. Read-only mode (browser build / oversized files / image
 * fallbacks) shares the same highlighting path.
 *
 * Line breaks are saved bytes. A file that uses only `\n`, only `\r\n`, or
 * only `\r` sets CodeMirror's `lineSeparator` to that break, so `sliceDoc()`
 * and newly inserted breaks round-trip it. A file that mixes breaks keeps
 * CodeMirror's logical lines. A user transaction is applied from its
 * `ChangeSet`: bytes outside those ranges are copied unchanged, and each
 * insertion is that change's own text joined with the editor line break.
 * When the logical lines match the loaded generation again, `onChange`
 * reports those loaded bytes. External replacement is a remote transaction
 * and does not call `onChange`; neither does a read-only view. An untouched
 * buffer therefore stays equal to the loaded bytes, and saving it cannot
 * rewrite line breaks or look like an external conflict.
 */

import { useEffect, useRef } from 'react';

import { type ChangeSet, type Extension, Compartment, EditorState, Transaction, type Text } from '@codemirror/state';
import {
  type ViewUpdate,
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
  bracketMatching,
  defaultHighlightStyle,
  HighlightStyle,
  LanguageDescription,
  syntaxHighlighting,
  type TagStyle,
} from '@codemirror/language';
import { languages } from '@codemirror/language-data';
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from '@codemirror/search';

import { basenameOf, type FileReference } from '@kiki/session-core/composer/media';
import { isDarkTheme, onThemeChange } from '#/lib/theme';

/**
 * WCAG AA (>= 5.4:1 on Inkstone `#1B2226` / `#252D31`) dark syntax palette,
 * mapped from CodeMirror's `defaultHighlightStyle` tags onto Kiki's warm-ink
 * copper, sage, amber, and ink-blue hues.
 */
const DARK_TOKEN_COLOR_MAP: Readonly<Record<string, string>> = {
  '#404740': '#B5C0C5',
  '#708': '#F09B78',
  '#219': '#E9C078',
  '#164': '#A6D4AC',
  '#a11': '#9FD1B5',
  '#e40': '#F3B282',
  '#00f': '#8EC6E6',
  '#30a': '#D8B4E2',
  '#085': '#9CD3CE',
  '#167': '#A8D1DF',
  '#256': '#D7C49E',
  '#00c': '#A3CBDE',
  '#940': '#96A4AA',
  '#f00': '#F1A29A',
};

const KIKI_DARK_HIGHLIGHT_STYLE = HighlightStyle.define(
  defaultHighlightStyle.specs.map((spec): TagStyle => {
    const record = spec as TagStyle & {
      readonly color?: string;
      readonly textDecoration?: string;
      readonly fontWeight?: string;
    };
    if (typeof record.color === 'string') {
      const mapped = DARK_TOKEN_COLOR_MAP[record.color.toLowerCase()];
      if (mapped !== undefined) {
        return record.color.toLowerCase() === '#940'
          ? { ...record, color: mapped, fontStyle: 'italic' }
          : { ...record, color: mapped };
      }
    }
    if (record.fontWeight === 'bold' && record.textDecoration === 'underline') {
      return { ...record, color: '#F4AE8D' };
    }
    if (record.textDecoration === 'underline' && record.fontWeight === undefined) {
      return { ...record, color: '#8EC6E6' };
    }
    return record;
  }),
);

/** Kiki-palette chrome: paper surface, hairline gutters, accent caret, and native search/selection tokens. */
function makeKikiTheme(dark: boolean): Extension {
  return EditorView.theme(
    {
      '&': {
        backgroundColor: 'transparent',
        color: 'var(--color-ink)',
        fontSize: 'calc(var(--kiki-code-font-size, 12.5px) - 0.5px)',
        height: '100%',
      },
      '.cm-content': {
        fontFamily: 'var(--font-mono)',
        padding: '8px 0',
        caretColor: 'var(--color-accent)',
      },
      '.cm-scroller': {
        fontFamily: 'var(--font-mono)',
        lineHeight: '1.6',
      },
      '.cm-gutters': {
        backgroundColor: 'transparent',
        color: 'var(--color-ink-faint)',
        border: 'none',
        borderRight: '1px solid var(--color-hairline)',
        fontFamily: 'var(--font-mono)',
        fontSize: 'calc(var(--kiki-code-font-size, 12.5px) - 2px)',
      },
      '.cm-activeLine': {
        backgroundColor: dark
          ? 'color-mix(in srgb, var(--color-ink) 5%, transparent)'
          : 'color-mix(in srgb, var(--color-accent) 5%, transparent)',
      },
      '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--color-ink-soft)' },
      '&.cm-focused': { outline: 'none' },
      '.cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, ::selection': {
        backgroundColor: dark
          ? 'color-mix(in srgb, var(--color-selected-ink) 32%, transparent)'
          : 'color-mix(in srgb, var(--color-selected-ink) 20%, transparent)',
      },
      '.cm-selectionMatch': {
        backgroundColor: dark
          ? 'color-mix(in srgb, var(--color-accent) 24%, transparent)'
          : 'color-mix(in srgb, var(--color-accent) 14%, transparent)',
      },
      '.cm-searchMatch': {
        backgroundColor: dark
          ? 'color-mix(in srgb, var(--color-amber-ink) 26%, transparent)'
          : 'color-mix(in srgb, var(--color-amber-rule) 28%, transparent)',
        outline: '1px solid color-mix(in srgb, var(--color-amber-rule) 60%, transparent)',
        borderRadius: '2px',
      },
      '.cm-searchMatch.cm-searchMatch-selected': {
        backgroundColor: dark
          ? 'color-mix(in srgb, var(--color-accent) 42%, transparent)'
          : 'color-mix(in srgb, var(--color-accent) 28%, transparent)',
        outline: '1px solid var(--color-accent)',
      },
      '&.cm-focused .cm-matchingBracket, .cm-matchingBracket': {
        backgroundColor: dark
          ? 'color-mix(in srgb, var(--color-selected-ink) 26%, transparent)'
          : 'color-mix(in srgb, var(--color-selected-ink) 16%, transparent)',
        outline: '1px solid color-mix(in srgb, var(--color-selected-ink) 45%, transparent)',
      },
      '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--color-accent)' },
      '.cm-panels': {
        backgroundColor: 'var(--color-panel)',
        color: 'var(--color-ink)',
        borderColor: 'var(--color-hairline)',
      },
      '.cm-panels.cm-panels-top': {
        borderBottom: '1px solid var(--color-hairline)',
      },
      '.cm-panels.cm-panels-bottom': {
        borderTop: '1px solid var(--color-hairline)',
      },
      '.cm-panel.cm-search': {
        backgroundColor: 'var(--color-panel)',
        color: 'var(--color-ink)',
        padding: '6px 10px',
        fontFamily: 'var(--font-sans)',
        fontSize: '12px',
      },
      '.cm-panel.cm-search input, .cm-panel.cm-search button, .cm-panel.cm-search label': {
        fontSize: '12px',
      },
      '.cm-panel.cm-search .cm-textfield': {
        backgroundColor: 'var(--color-paper)',
        color: 'var(--color-ink)',
        border: '1px solid var(--color-hairline-strong)',
        borderRadius: '6px',
        padding: '3px 8px',
        outline: 'none',
      },
      '.cm-panel.cm-search .cm-textfield:focus': {
        borderColor: 'var(--color-accent)',
      },
      '.cm-panel.cm-search .cm-button': {
        backgroundImage: 'none',
        backgroundColor: 'var(--color-paper)',
        color: 'var(--color-ink-soft)',
        border: '1px solid var(--color-hairline)',
        borderRadius: '6px',
        padding: '2px 8px',
        cursor: 'pointer',
      },
      '.cm-panel.cm-search .cm-button:hover': {
        borderColor: 'var(--color-hairline-strong)',
        color: 'var(--color-ink)',
      },
      '.cm-panel.cm-search button[name="close"]': {
        color: 'var(--color-ink-faint)',
        backgroundColor: 'transparent',
        border: 'none',
        borderRadius: '4px',
        cursor: 'pointer',
      },
      '.cm-panel.cm-search button[name="close"]:hover': {
        color: 'var(--color-ink)',
      },
      '.cm-panel.cm-search label': {
        color: 'var(--color-ink-soft)',
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
      },
      '.cm-panel.cm-search input[type="checkbox"]': {
        accentColor: 'var(--color-accent)',
      },
    },
    { dark },
  );
}

const KIKI_LIGHT_THEME = makeKikiTheme(false);
const KIKI_DARK_THEME = makeKikiTheme(true);

function themeExtensionsFor(dark: boolean): Extension {
  return [
    syntaxHighlighting(dark ? KIKI_DARK_HIGHLIGHT_STYLE : defaultHighlightStyle, { fallback: true }),
    dark ? KIKI_DARK_THEME : KIKI_LIGHT_THEME,
  ];
}

const LINE_BREAK = /\r\n|\r|\n/g;

type UniformLineBreak = '\n' | '\r\n' | '\r';

/** The file's only break, or `\n` when it has none. Mixed files return none. */
function uniformLineBreak(text: string): UniformLineBreak | undefined {
  let kind: UniformLineBreak | undefined;
  for (const match of text.matchAll(LINE_BREAK)) {
    const found = match[0] as UniformLineBreak;
    if (kind === undefined) kind = found;
    else if (kind !== found) return undefined;
  }
  return kind ?? '\n';
}

function logicalLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

function sameLogicalLines(left: string, right: string): boolean {
  const a = logicalLines(left);
  const b = logicalLines(right);
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function lineSeparators(text: string): readonly string[] {
  return text.match(/\r\n|\r|\n/g) ?? [];
}

/** CodeMirror counts every break as one; `emitted` may store a longer break. */
function emittedOffset(doc: Text, cmPos: number, separators: readonly string[]): number {
  let emitted = 0;
  const lineCount = doc.lines;
  for (let i = 1; i <= lineCount; i += 1) {
    const line = doc.line(i);
    if (cmPos <= line.to) return emitted + (cmPos - line.from);
    emitted += line.to - line.from;
    if (i < lineCount) emitted += separators[i - 1]!.length;
  }
  return emitted;
}

/** Copy `emitted` and replace only the ranges `changes` lists. */
function spliceChanges(emitted: string, state: EditorState, changes: ChangeSet): string {
  const separators = lineSeparators(emitted);
  const join = state.lineBreak;
  let out = '';
  let cursor = 0;
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    const start = emittedOffset(state.doc, fromA, separators);
    const end = emittedOffset(state.doc, toA, separators);
    out += emitted.slice(cursor, start);
    out += inserted.sliceString(0, inserted.length, join);
    cursor = end;
  });
  return out + emitted.slice(cursor);
}

function textFromUserEdit(update: ViewUpdate, external: string, emitted: string): string {
  const current = update.state.sliceDoc();
  if (current === external || sameLogicalLines(current, external)) return external;
  const kind = uniformLineBreak(emitted);
  if (kind !== undefined && update.startState.facet(EditorState.lineSeparator) === kind) return current;
  let text = emitted;
  for (const transaction of update.transactions) {
    if (!transaction.docChanged || transaction.annotation(Transaction.remote) === true) continue;
    text = spliceChanges(text, transaction.startState, transaction.changes);
  }
  return sameLogicalLines(text, external) ? external : text;
}

function documentMatches(state: EditorState, text: string): boolean {
  const current = state.sliceDoc();
  if (current === text) return true;
  return uniformLineBreak(text) === undefined && sameLogicalLines(current, text);
}

export interface CodeEditorProps {
  /** Absolute path — the editor instance is keyed on it by the caller. */
  readonly path: string;
  /** Initial document; later external replacements ride `generation`. */
  readonly value: string;
  readonly generation: number;
  readonly navigation?: FileReference;
  readonly readOnly: boolean;
  readonly onChange: (text: string) => void;
  /** Mod-S inside the editor. */
  readonly onSaveShortcut?: () => void;
  /** Incrementing nonce that opens CodeMirror's in-file search panel. */
  readonly searchNonce?: number;
  readonly ariaLabel: string;
}

export function CodeEditor({
  path,
  value,
  generation,
  navigation,
  readOnly,
  onChange,
  onSaveShortcut,
  searchNonce,
  ariaLabel,
}: CodeEditorProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  // Callbacks through refs: the update listener closes over them once at
  // construction, so parent re-renders never rebuild the editor.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSaveShortcut);
  onSaveRef.current = onSaveShortcut;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const ariaLabelRef = useRef(ariaLabel);
  ariaLabelRef.current = ariaLabel;
  const readOnlyCompartment = useRef(new Compartment());
  const languageCompartment = useRef(new Compartment());
  const themeCompartment = useRef(new Compartment());
  const languageExtensionRef = useRef<Extension>([]);
  const darkThemeRef = useRef<boolean>(isDarkTheme());
  // Loaded bytes, and the last string reported to the host (starts equal).
  const externalTextRef = useRef(value);
  const emittedTextRef = useRef(value);
  const appliedGenerationRef = useRef(-1);

  const extensionsFor = (text: string): Extension => {
    const kind = uniformLineBreak(text);
    darkThemeRef.current = isDarkTheme();
    return [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      drawSelection(),
      history(),
      bracketMatching(),
      search({ top: true }),
      highlightSelectionMatches(),
      themeCompartment.current.of(themeExtensionsFor(darkThemeRef.current)),
      EditorView.lineWrapping,
      kind === undefined ? [] : EditorState.lineSeparator.of(kind),
      languageCompartment.current.of(languageExtensionRef.current),
      readOnlyCompartment.current.of([
        EditorState.readOnly.of(readOnlyRef.current),
        EditorView.editable.of(!readOnlyRef.current),
      ]),
      keymap.of([
        {
          key: 'Mod-s',
          preventDefault: true,
          run: () => {
            onSaveRef.current?.();
            return true;
          },
        },
        indentWithTab,
        ...searchKeymap,
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      EditorView.updateListener.of((update: ViewUpdate) => {
        if (!update.docChanged || readOnlyRef.current) return;
        const userEdited = update.transactions.some((transaction) => (
          transaction.docChanged && transaction.annotation(Transaction.remote) !== true
        ));
        if (!userEdited) return;
        const next = textFromUserEdit(update, externalTextRef.current, emittedTextRef.current);
        if (next === emittedTextRef.current) return;
        emittedTextRef.current = next;
        onChangeRef.current(next);
      }),
      EditorView.contentAttributes.of({ 'aria-label': ariaLabelRef.current }),
    ];
  };

  const stateFor = (text: string): EditorState => EditorState.create({
    doc: text,
    extensions: extensionsFor(text),
  });

  // Construct once per path (the caller remounts via key).
  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    appliedGenerationRef.current = -1;
    externalTextRef.current = value;
    emittedTextRef.current = value;
    const view = new EditorView({
      parent: container,
      state: stateFor(value),
    });
    viewRef.current = view;

    // Lazy language load: matched by filename, swapped in when ready.
    const description = LanguageDescription.matchFilename(languages, basenameOf(path));
    let cancelled = false;
    if (description !== null && description !== undefined) {
      void Promise.resolve(description.load()).then((support) => {
        if (cancelled || viewRef.current !== view) return;
        languageExtensionRef.current = support;
        view.dispatch({ effects: languageCompartment.current.reconfigure(support) });
      });
    }
    return () => {
      cancelled = true;
      view.destroy();
      viewRef.current = null;
    };
    // The view is rebuilt only when the path changes. Later bytes arrive
    // through `generation`; callbacks are read from refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  // External document replacement (initial load, conflict reload).
  useEffect(() => {
    const view = viewRef.current;
    if (view === null || appliedGenerationRef.current === generation) return;
    appliedGenerationRef.current = generation;
    externalTextRef.current = value;
    emittedTextRef.current = value;
    if (view.state.facet(EditorState.lineSeparator) !== uniformLineBreak(value)) {
      // lineSeparator is static, so a different break style needs a new state.
      view.setState(stateFor(value));
      return;
    }
    if (!documentMatches(view.state, value)) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: value },
        annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false)],
      });
    }
    // `stateFor` closes over refs; the bytes and the generation are the inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [generation, value]);

  const appliedNavigationRef = useRef<FileReference | undefined>(undefined);
  useEffect(() => {
    const view = viewRef.current;
    if (view === null || navigation?.line === undefined || appliedNavigationRef.current === navigation) return;
    appliedNavigationRef.current = navigation;
    const line = view.state.doc.line(Math.max(1, Math.min(navigation.line, view.state.doc.lines)));
    const anchor = Math.min(line.to, line.from + Math.max(0, (navigation.column ?? 1) - 1));
    const head = navigation.endLine === undefined ? anchor : view.state.doc.line(Math.max(line.number, Math.min(navigation.endLine, view.state.doc.lines))).to;
    view.dispatch({ selection: { anchor, head }, effects: EditorView.scrollIntoView(anchor, { y: 'center' }) });
    view.focus();
  }, [navigation, generation]);

  // React to Light <-> Dark theme flips without rebuilding the editor view.
  useEffect(() => {
    const syncTheme = () => {
      const dark = isDarkTheme();
      const container = containerRef.current;
      if (container !== null) {
        container.dataset['codeEditorTheme'] = dark ? 'dark' : 'light';
      }
      const view = viewRef.current;
      if (view === null || dark === darkThemeRef.current) return;
      darkThemeRef.current = dark;
      view.dispatch({ effects: themeCompartment.current.reconfigure(themeExtensionsFor(dark)) });
    };
    syncTheme();
    return onThemeChange(syncTheme);
  }, [path]);

  // Read-only flips without a rebuild.
  useEffect(() => {
    const view = viewRef.current;
    if (view === null) return;
    view.dispatch({
      effects: readOnlyCompartment.current.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    });
  }, [readOnly]);

  const appliedSearchNonceRef = useRef<number | undefined>(searchNonce);
  useEffect(() => {
    const view = viewRef.current;
    if (view === null || searchNonce === undefined || searchNonce === 0 || appliedSearchNonceRef.current === searchNonce) {
      return;
    }
    appliedSearchNonceRef.current = searchNonce;
    openSearchPanel(view);
  }, [searchNonce]);

  return <div ref={containerRef} data-code-editor={path} className="min-h-0 flex-1 overflow-hidden" />;
}
