/**
 * KikiCodeBlock — quiet code-block chrome for markdown fences: optional
 * metastring filename header, hover-revealed language label + word-wrap toggle
 * + copy, tolerant unified diff rendering for `diff`/`patch` fences (reusing
 * `DiffCard.tsx` intraline spans when settled), Mermaid delegation to
 * `KikiMermaidBlock`, and collapse for long blocks ("View more (N lines)").
 */

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';

import { canonicalSelectionText } from '@kiki/session-core/composer';
import { useI18n } from '../../i18n';
import { copyTextToClipboard } from '../../lib/clipboard';
import { afterPaint } from '../../lib/afterPaint';
import { useMediaQuery, usePhoneMode } from '../../lib/layoutHooks';
import { pushToast } from '../../lib/toasts';
import { Icon } from '../icons';
import { parseFenceFilename, parseTolerantUnifiedDiff } from './diffBlock';
import { registerCodeBlockBody, unwrapDomAnnotationMarks } from './domAnnotationMarks';
import { KikiMermaidBlock } from './KikiMermaidBlock';
import { useStreamdownRuntime } from './streamdown-runtime';

/** A settled fence longer than this collapses behind "View more". */
const COLLAPSE_AFTER_LINES = 40;
/** Lines a collapsed fence still shows. */
const PREVIEW_LINES = 12;
const CODE_LINE_HEIGHT = 1.55;
const BODY_PADDING_PX = 20;
const WIDE_CODE_BREAKOUT_CHARS = 88;

function codeText(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(codeText).join('');
  if (node !== null && typeof node === 'object' && 'props' in node) {
    const props = (node as ReactElement<{
      children?: ReactNode;
      'data-annotation-bubble'?: string;
      'data-source-ignore'?: string;
    }>).props;
    if (props['data-annotation-bubble'] !== undefined || props['data-source-ignore'] === 'true') return '';
    return codeText(props.children);
  }
  return typeof node === 'string' || typeof node === 'number' ? String(node) : '';
}

function hasAnnotation(node: ReactNode): boolean {
  if (Array.isArray(node)) return node.some(hasAnnotation);
  if (node === null || typeof node !== 'object' || !('props' in node)) return false;
  const props = (node as ReactElement<{ children?: ReactNode; 'data-annotation-ref'?: string }>).props;
  return props['data-annotation-ref'] !== undefined || hasAnnotation(props.children);
}

interface HastPreNodeLike {
  readonly children?: ReadonlyArray<{
    readonly properties?: { readonly metastring?: unknown };
  }>;
}

function extractCode(
  children: ReactNode,
  preNode?: unknown,
): { code: string; language: string; metastring: string | undefined } {
  const element = children as ReactElement<{
    className?: string;
    metastring?: string;
    'data-meta'?: string;
    node?: { properties?: { metastring?: unknown } };
  }> | null;
  const match = /language-([\w-]+)/.exec(element?.props?.className ?? '');
  const rawMeta =
    element?.props?.metastring ??
    element?.props?.['data-meta'] ??
    element?.props?.node?.properties?.metastring ??
    (preNode as HastPreNodeLike | undefined)?.children?.[0]?.properties?.metastring;
  const metastring = typeof rawMeta === 'string' && rawMeta.trim() !== '' ? rawMeta : undefined;
  return {
    code: codeText(children).replace(/\n$/, ''),
    language: (match?.[1] ?? 'text').toLowerCase(),
    metastring,
  };
}

/** Provided by streaming Markdown blocks while a top-level code fence is still open. */
export const StreamingCodeIncompleteContext = createContext(false);

type PreProps = ComponentProps<'pre'> & { isIncomplete?: boolean; node?: unknown };

export function KikiMarkdownPre(props: PreProps) {
  const streamingIncomplete = useContext(StreamingCodeIncompleteContext);
  const effectiveIncomplete = props.isIncomplete ?? streamingIncomplete;
  const { code, language } = extractCode(props.children, props.node);
  if (language === 'mermaid') {
    return (
      <KikiMermaidBlock
        code={code}
        effectiveIncomplete={effectiveIncomplete}
        fallback={<KikiCodeBlock {...props} />}
      />
    );
  }
  return <KikiCodeBlock {...props} />;
}

export function KikiCodeBlock({ children, isIncomplete, node }: PreProps) {
  const streamingIncomplete = useContext(StreamingCodeIncompleteContext);
  const effectiveIncomplete = isIncomplete ?? streamingIncomplete;
  const { t } = useI18n();
  const runtime = useStreamdownRuntime(true);
  const isPhone = usePhoneMode();
  const isNarrowViewport = useMediaQuery('(max-width: 767px)');
  const isCompactWrap = useMediaQuery('(max-width: 480px)');
  const phoneMode = isPhone || isNarrowViewport;
  const [expanded, setExpanded] = useState(effectiveIncomplete);
  const [copied, setCopied] = useState(false);
  // `null` follows container default (auto-wrap below 30rem); explicit boolean locks user toggle.
  const [wrapOverride, setWrapOverride] = useState<boolean | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { code, language, metastring } = extractCode(children, node);
  const filename = useMemo(() => parseFenceFilename(metastring), [metastring]);
  const lines = useMemo(() => (code === '' ? [] : code.split('\n')), [code]);
  const totalLines = lines.length;
  const maxLineChars = useMemo(() => {
    let max = 0;
    for (const line of lines) {
      if (line.length > max) max = line.length;
    }
    return max;
  }, [lines]);

  const canCollapse = !effectiveIncomplete && totalLines > COLLAPSE_AFTER_LINES;
  const collapsed = canCollapse && !expanded;
  const plainPhonePreview = collapsed && phoneMode;
  const previewCode = plainPhonePreview ? lines.slice(0, PREVIEW_LINES).join('\n') : code;
  const omittedCanonicalChars = plainPhonePreview
    ? canonicalSelectionText(code.slice(previewCode.length)).length
    : 0;

  const isDiffFence = language === 'diff' || language === 'patch';
  const annotated = hasAnnotation(children);
  const renderDiffView = isDiffFence && !annotated && !plainPhonePreview;
  const parsedDiff = useMemo(
    () => (renderDiffView ? parseTolerantUnifiedDiff(code, !effectiveIncomplete) : null),
    [code, effectiveIncomplete, renderDiffView],
  );

  const [highlight, setHighlight] = useState(false);
  const canHighlight =
    !plainPhonePreview &&
    !annotated &&
    !renderDiffView &&
    language !== 'text' &&
    language !== 'mermaid';
  const usesAsyncHighlight = !annotated && !plainPhonePreview && highlight && canHighlight;

  useEffect(() => {
    if (!canHighlight || highlight) return;
    if (!phoneMode) {
      return afterPaint(() => { setHighlight(true); });
    }
    let cancelled = false;
    let idleId: number | null = null;
    const timer = setTimeout(() => {
      if (cancelled) return;
      const win = window as Window & {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      };
      if (typeof win.requestIdleCallback === 'function') {
        idleId = win.requestIdleCallback(() => {
          idleId = null;
          if (!cancelled) setHighlight(true);
        }, { timeout: 600 });
      } else {
        setHighlight(true);
      }
    }, 280);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      const win = window as Window & { cancelIdleCallback?: (id: number) => void };
      if (idleId !== null && typeof win.cancelIdleCallback === 'function') {
        win.cancelIdleCallback(idleId);
      }
    };
  }, [canHighlight, highlight, phoneMode]);

  useLayoutEffect(() => {
    if (!usesAsyncHighlight || bodyRef.current === null) return;
    return registerCodeBlockBody(code, bodyRef.current);
  }, [usesAsyncHighlight, code, language]);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
  }, []);

  const copy = () => {
    void copyTextToClipboard(code)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          setCopied(false);
        }, 1500);
      })
      .catch(() => { pushToast({ tone: 'error', text: t('transcript.copyFailed') }); });
  };

  const wrapped = wrapOverride ?? isCompactWrap;
  const effectiveLineChars = maxLineChars + (renderDiffView ? 14 : 0);
  const wantsBreakout = !wrapped && effectiveLineChars > WIDE_CODE_BREAKOUT_CHARS;
  const breakoutStyle = wantsBreakout
    ? ({
        '--kiki-block-intrinsic-w': `${Math.min(1152, Math.ceil(effectiveLineChars * 7.8 + 64))}px`,
      } as CSSProperties)
    : undefined;

  const actionControls = (
    <>
      {language !== 'text' ? (
        <span className="pr-1 font-sans text-[12px] text-ink-faint">{language}</span>
      ) : null}
      <button
        type="button"
        data-code-wrap-toggle=""
        aria-pressed={wrapped}
        onClick={() => { setWrapOverride(!wrapped); }}
        title={t('cb.toggleWrap')}
        aria-label={t('cb.toggleWrap')}
        className={`kiki-cb-wrap inline-flex min-h-7 items-center gap-1 rounded-md px-1.5 font-sans text-[12px] font-normal transition-colors ${
          wrapped
            ? 'bg-selected/70 text-selected-ink'
            : 'text-ink-soft hover:bg-paper hover:text-ink'
        }`}
      >
        <Icon name="wrapText" size={12} />
      </button>
      <button
        type="button"
        onClick={copy}
        title={t('cb.copyTitle')}
        aria-label={t('cb.copyTitle')}
        className={`kiki-cb-copy inline-flex min-h-7 items-center gap-1 rounded-md px-2 font-sans text-[12px] font-normal transition-colors ${
          copied ? 'text-success' : 'text-ink-soft hover:bg-paper hover:text-ink'
        }`}
      >
        {copied ? <Icon name="check" size={12} /> : null}
        {copied ? t('cb.copied') : t('cb.copy')}
      </button>
    </>
  );

  return (
    <div
      data-collapsed={collapsed || undefined}
      data-wrap={wrapOverride === null ? undefined : wrapOverride ? 'true' : 'false'}
      data-has-header={filename !== undefined ? 'true' : undefined}
      data-diff-fence={renderDiffView ? 'true' : undefined}
      data-breakout={wantsBreakout ? 'true' : undefined}
      style={breakoutStyle}
      className="kiki-cb kiki-md-breakout my-3 overflow-hidden rounded-[10px] border bg-panel"
    >
      {filename !== undefined ? (
        <div
          data-source-ignore="true"
          data-code-filename={filename}
          className="kiki-cb-header flex min-h-8 items-center justify-between gap-2 border-b px-3 py-1 select-none"
        >
          <span className="flex min-w-0 items-center gap-1.5 font-mono text-[12px] text-ink-soft">
            <Icon name="file" size={12} className="shrink-0 text-ink-faint" />
            <span className="truncate">{filename}</span>
          </span>
          <div className="flex shrink-0 items-center gap-0.5">{actionControls}</div>
        </div>
      ) : (
        <div
          data-source-ignore="true"
          data-copied={copied || undefined}
          className="kiki-cb-tools select-none absolute top-1.5 right-1.5 z-[1] flex items-center gap-0.5 rounded-md bg-panel/90 pl-2"
        >
          {actionControls}
        </div>
      )}

      <div
        ref={bodyRef}
        dir={renderDiffView ? 'ltr' : undefined}
        data-base-ui-swipe-ignore="x"
        className="kiki-cb-body overflow-x-auto"
        style={{
          maxHeight: collapsed
            ? `calc(${PREVIEW_LINES * CODE_LINE_HEIGHT} * var(--kiki-code-font-size, 12.5px) + ${BODY_PADDING_PX}px)`
            : undefined,
          overflowY: collapsed ? 'hidden' : undefined,
        }}
      >
        {annotated ? (
          <div data-streamdown="code-block-body"><pre className="font-mono whitespace-pre">{children}</pre></div>
        ) : renderDiffView && parsedDiff !== null ? (
          <div data-streamdown="code-block-body" className="kiki-md-diff">
            {parsedDiff.rows.map((row, index) => {
              const marker =
                row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : row.kind === 'context' ? ' ' : '';
              const rowKey = `${row.kind}:${row.oldLine ?? ''}:${row.newLine ?? ''}:${index}`;
              return (
                <div key={rowKey} data-diff-line={row.kind} className="kiki-md-diff-row">
                  {parsedDiff.hasLineNumbers ? (
                    <span className="kiki-md-diff-gutters" data-source-ignore="true">
                      <span
                        className="kiki-md-diff-ln"
                        style={{ minWidth: `${Math.max(2, parsedDiff.oldGutterWidth)}ch` }}
                      >
                        {row.oldLine ?? ''}
                      </span>
                      <span
                        className="kiki-md-diff-ln"
                        style={{ minWidth: `${Math.max(2, parsedDiff.newGutterWidth)}ch` }}
                      >
                        {row.newLine ?? ''}
                      </span>
                    </span>
                  ) : null}
                  {row.kind === 'hunk' || row.kind === 'meta' ? (
                    <span className="kiki-md-diff-code">{row.text === '' ? ' ' : row.text}</span>
                  ) : (
                    <>
                      <span className="kiki-md-diff-sign" data-source-ignore="true">{marker}</span>
                      <span className="kiki-md-diff-code">
                        {row.spans !== undefined && row.spans.length > 0
                          ? row.spans.map((span, spanIdx) => {
                              const spanKey = `${span.changed ? 'c' : 'u'}:${spanIdx}:${span.text.length}`;
                              return span.changed ? (
                                <mark key={spanKey} className="kiki-md-diff-word">
                                  {span.text}
                                </mark>
                              ) : (
                                <span key={spanKey}>{span.text}</span>
                              );
                            })
                          : row.text === '' ? ' ' : row.text}
                      </span>
                    </>
                  )}
                </div>
              );
            })}
          </div>
        ) : plainPhonePreview || !highlight || !canHighlight ? (
          <div
            data-streamdown="code-block-body"
            data-plain-preview={plainPhonePreview || undefined}
            data-source-omitted-canonical-chars={omittedCanonicalChars > 0 ? String(omittedCanonicalChars) : undefined}
          >
            <pre className="font-mono whitespace-pre"><code>{previewCode}</code></pre>
          </div>
        ) : runtime === null ? (
          <div data-streamdown="code-block-body"><pre className="font-mono whitespace-pre"><code>{code}</code></pre></div>
        ) : (
          <runtime.CodeBlock code={code} language={language as never} isIncomplete={effectiveIncomplete} />
        )}
      </div>

      {canCollapse ? (
        <button
          type="button"
          data-source-ignore="true"
          onClick={() => {
            if (bodyRef.current !== null) unwrapDomAnnotationMarks(bodyRef.current);
            setExpanded((value) => !value);
          }}
          aria-expanded={expanded}
          className="kiki-cb-toggle flex min-h-7 w-full items-center justify-center gap-1 border-t border-hairline font-sans text-[12px] text-ink-faint transition-colors hover:bg-paper/60 hover:text-ink"
        >
          {expanded ? t('cb.showLess') : t('cb.viewMore', { count: totalLines - PREVIEW_LINES })}
          <Icon name="chevron" size={12} className={expanded ? '-rotate-90' : 'rotate-90'} />
        </button>
      ) : null}
    </div>
  );
}
