import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
} from 'react';

import { useI18n } from '../../i18n';
import { copyTextToClipboard } from '../../lib/clipboard';
import { pushToast } from '../../lib/toasts';
import { Icon } from '../icons';

type SpanProps = ComponentProps<'span'> & { node?: unknown };

const EDGE_TOLERANCE_PX = 2;
const BREAKOUT_ENTER_HYSTERESIS_PX = 16;
const BREAKOUT_EXIT_HYSTERESIS_PX = 8;
const BREAKOUT_PADDING_PX = 24;

export function KikiMathDisplay({ children, className, node: _node, ...props }: SpanProps) {
  const { t } = useI18n();
  const wrapRef = useRef<HTMLSpanElement>(null);
  const displayRef = useRef<HTMLSpanElement>(null);
  const [copied, setCopied] = useState(false);
  const [overflow, setOverflow] = useState({ hasOverflow: false, left: false, right: false });
  const [breakoutWidth, setBreakoutWidth] = useState<number | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
  }, []);

  const measure = useCallback(() => {
    const wrap = wrapRef.current;
    const display = displayRef.current;
    if (wrap === null || display === null) return;
    const { scrollLeft, scrollWidth, clientWidth } = display;
    const hasOverflow = scrollWidth > clientWidth + EDGE_TOLERANCE_PX;
    const left = hasOverflow && scrollLeft > EDGE_TOLERANCE_PX;
    const right = hasOverflow && scrollLeft + clientWidth < scrollWidth - EDGE_TOLERANCE_PX;
    setOverflow((prev) =>
      prev.hasOverflow === hasOverflow && prev.left === left && prev.right === right
        ? prev
        : { hasOverflow, left, right },
    );

    // Measure the inner inline-block `.katex` formula node (never `display.scrollWidth`),
    // which is invariant to whether the outer breakout wrapper is expanded or collapsed.
    const katexEl = display.querySelector<HTMLElement>('.katex');
    const laneWidth = wrap.parentElement?.clientWidth ?? 0;
    if (katexEl === null || laneWidth <= 0) {
      setBreakoutWidth((prev) => (prev === null ? prev : null));
      return;
    }
    const intrinsicWidth = Math.ceil(katexEl.getBoundingClientRect().width);
    setBreakoutWidth((prev) => {
      if (prev === null) {
        return intrinsicWidth > laneWidth + BREAKOUT_ENTER_HYSTERESIS_PX
          ? intrinsicWidth + BREAKOUT_PADDING_PX
          : null;
      }
      if (intrinsicWidth <= laneWidth - BREAKOUT_EXIT_HYSTERESIS_PX) {
        return null;
      }
      const next = intrinsicWidth + BREAKOUT_PADDING_PX;
      return prev === next ? prev : next;
    });
  }, []);

  useLayoutEffect(() => {
    measure();
    const display = displayRef.current;
    if (display === null || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(display);
    const katexEl = display.querySelector<HTMLElement>('.katex');
    if (katexEl !== null) observer.observe(katexEl);
    if (wrapRef.current?.parentElement !== null && wrapRef.current?.parentElement !== undefined) {
      observer.observe(wrapRef.current.parentElement);
    }
    return () => { observer.disconnect(); };
  }, [measure, children]);

  const copyTex = () => {
    const tex =
      displayRef.current
        ?.querySelector('annotation[encoding="application/x-tex"]')
        ?.textContent?.trim() ??
      displayRef.current?.textContent?.trim() ??
      '';
    if (tex === '') return;
    void copyTextToClipboard(tex)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          setCopied(false);
        }, 1500);
      })
      .catch(() => {
        pushToast({ tone: 'error', text: t('transcript.copyFailed') });
      });
  };

  const wrapStyle =
    breakoutWidth !== null
      ? ({ '--kiki-block-intrinsic-w': `${breakoutWidth}px` } as CSSProperties)
      : undefined;

  return (
    <span
      ref={wrapRef}
      data-breakout={breakoutWidth !== null ? 'true' : undefined}
      data-can-scroll-left={overflow.left || undefined}
      data-can-scroll-right={overflow.right || undefined}
      style={wrapStyle}
      className="kiki-md-math-wrap kiki-md-breakout"
    >
      <span
        {...props}
        ref={displayRef}
        tabIndex={overflow.hasOverflow ? 0 : undefined}
        data-base-ui-swipe-ignore="x"
        onScroll={measure}
        className={className}
      >
        {children}
      </span>
      <button
        type="button"
        data-math-copy=""
        data-source-ignore="true"
        onClick={copyTex}
        title={t('md.math.copyTex')}
        aria-label={t('md.math.copyTex')}
        className={`kiki-md-math-copy ${copied ? 'text-success' : ''}`}
      >
        <Icon name={copied ? 'check' : 'copy'} size={12} />
        <span>{copied ? t('md.math.copied') : t('md.math.copyTex')}</span>
      </button>
    </span>
  );
}

export function KikiMarkdownSpan(props: SpanProps) {
  const { className, node: _node, ...rest } = props;
  if (typeof className === 'string' && className.split(/\s+/).includes('katex-display')) {
    return <KikiMathDisplay {...props} />;
  }
  return <span {...rest} className={className} />;
}
