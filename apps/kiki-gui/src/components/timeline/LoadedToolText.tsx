import { useEffect, useLayoutEffect, useMemo, useRef, type MutableRefObject } from 'react';
import { observeElementRect, useVirtualizer } from '@tanstack/react-virtual';

import { CopyButton } from './ContentCopyButton';

export interface ToolTextVirtualizeConfig {
  readonly charThreshold: number;
  readonly lineThreshold: number;
  readonly chunkChars: number;
  readonly initialWidth: number;
  readonly initialHeight: number;
  readonly estimatedChunkHeight: number;
  readonly overscan: number;
}

export const DEFAULT_TOOL_TEXT_VIRTUALIZE_CONFIG: ToolTextVirtualizeConfig = {
  charThreshold: 6_144,
  lineThreshold: 100,
  chunkChars: 4_096,
  initialWidth: 640,
  initialHeight: 240,
  estimatedChunkHeight: 180,
  overscan: 2,
};

export function shouldVirtualizeToolText(
  text: string,
  config: ToolTextVirtualizeConfig = DEFAULT_TOOL_TEXT_VIRTUALIZE_CONFIG,
): boolean {
  if (text.length > config.charThreshold) return true;
  let newlines = 0;
  let index = -1;
  while ((index = text.indexOf('\n', index + 1)) !== -1) {
    newlines += 1;
    if (newlines > config.lineThreshold) return true;
  }
  return false;
}

export function recordText(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

export function LoadedToolText({
  text,
  prepareCopy,
  copy = true,
  copyLabel,
  className = 'max-h-60 overflow-auto rounded-md bg-panel px-3 py-2 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-words text-ink',
  virtualizeConfig,
}: {
  text: string;
  prepareCopy?: (signal: AbortSignal) => Promise<string>;
  copy?: boolean;
  /** Body named in the copy tooltip (e.g. "Input"). */
  copyLabel?: string;
  className?: string;
  virtualizeConfig?: Partial<ToolTextVirtualizeConfig>;
}) {
  return (
    <div data-loaded-tool-text>
      {copy ? <div className="flex justify-end text-[12px] text-ink-faint"><CopyButton text={text} prepare={prepareCopy} label={copyLabel} /></div> : null}
      <ReadableToolText text={text} className={className} virtualizeConfig={virtualizeConfig} />
    </div>
  );
}

const HAS_MAX_HEIGHT_CLASS = /\bmax-h-/;

export function ReadableToolText({
  text,
  className,
  virtualizeConfig,
}: {
  text: string;
  className: string;
  virtualizeConfig?: Partial<ToolTextVirtualizeConfig>;
}) {
  const config = virtualizeConfig === undefined
    ? DEFAULT_TOOL_TEXT_VIRTUALIZE_CONFIG
    : { ...DEFAULT_TOOL_TEXT_VIRTUALIZE_CONFIG, ...virtualizeConfig };
  const scrollTopRef = useRef(0);
  const preRef = useRef<HTMLPreElement>(null);
  const virtualized = shouldVirtualizeToolText(text, config);
  useLayoutEffect(() => {
    if (!virtualized && preRef.current !== null && scrollTopRef.current > 0) {
      preRef.current.scrollTop = scrollTopRef.current;
    }
  }, [virtualized]);
  return virtualized
    ? <VirtualToolText text={text} className={className} config={config} scrollTopRef={scrollTopRef} />
    : (
      <pre
        ref={preRef}
        className={className}
        onScroll={(event) => { scrollTopRef.current = event.currentTarget.scrollTop; }}
      >
        {text}
      </pre>
    );
}

interface ChunkCache {
  readonly text: string;
  readonly chunkChars: number;
  readonly chunks: readonly string[];
  readonly sealedEndOffset: number;
  readonly sealedCount: number;
}

function splitToolTextChunks(text: string, chunkChars: number, startOffset = 0): string[] {
  const values: string[] = [];
  const halfChunk = Math.floor(chunkChars / 2);
  for (let offset = startOffset; offset < text.length;) {
    let end = Math.min(text.length, offset + chunkChars);
    if (end < text.length) {
      const minNewline = offset + halfChunk + 1;
      for (let pos = end; pos >= minNewline; pos -= 1) {
        if (text.codePointAt(pos) === 10) {
          end = pos + 1;
          break;
        }
      }
    }
    if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end -= 1;
    values.push(text.slice(offset, end));
    offset = end;
  }
  return values;
}

function VirtualToolText({
  text,
  className,
  config,
  scrollTopRef,
}: {
  text: string;
  className: string;
  config: ToolTextVirtualizeConfig;
  scrollTopRef: MutableRefObject<number>;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const chunkChars = Math.max(512, config.chunkChars);
  const chunkCacheRef = useRef<ChunkCache | null>(null);
  const chunks = useMemo(() => {
    const prev = chunkCacheRef.current;
    let nextChunks: string[];
    if (
      prev !== null &&
      prev.chunkChars === chunkChars &&
      prev.sealedCount > 0 &&
      text.startsWith(prev.text)
    ) {
      // Keep already-sealed prefix chunks byte-identical while streaming appends
      // so virtualized chunk heights and scroll offsets never retro-shift.
      const tail = splitToolTextChunks(text, chunkChars, prev.sealedEndOffset);
      nextChunks = [...prev.chunks.slice(0, prev.sealedCount), ...tail];
    } else {
      nextChunks = splitToolTextChunks(text, chunkChars, 0);
    }
    const sealedCount = Math.max(0, nextChunks.length - 1);
    let sealedEndOffset = 0;
    for (let i = 0; i < sealedCount; i += 1) sealedEndOffset += nextChunks[i]!.length;
    chunkCacheRef.current = { text, chunkChars, chunks: nextChunks, sealedEndOffset, sealedCount };
    return nextChunks;
  }, [text, chunkChars]);
  const virtualizer = useVirtualizer({
    count: chunks.length,
    getScrollElement: () => scroll.current,
    estimateSize: () => config.estimatedChunkHeight,
    overscan: config.overscan,
    initialRect: { width: config.initialWidth, height: config.initialHeight },
    observeElementRect: (instance, cb) =>
      observeElementRect(instance, (rect) => {
        cb(rect.height > 0 ? rect : { width: rect.width > 0 ? rect.width : config.initialWidth, height: config.initialHeight });
      }),
    measureElement: (element, entry, instance) => {
      const height = Math.round(entry?.borderBoxSize?.[0]?.blockSize ?? element.getBoundingClientRect().height);
      if (height > 0) return height;
      const index = instance.indexFromElement(element);
      return instance.options.estimateSize(Math.max(index, 0));
    },
  });
  useLayoutEffect(() => {
    const element = scroll.current;
    if (element !== null && scrollTopRef.current > 0) {
      element.scrollTop = scrollTopRef.current;
    }
  }, [scrollTopRef]);
  useEffect(() => {
    const element = scroll.current;
    if (element === null) return;
    const reveal = (event: Event) => {
      const { pattern, occurrence } = (event as CustomEvent<{ pattern: RegExp; occurrence: number }>).detail;
      const matches = [...text.matchAll(new RegExp(pattern.source, pattern.flags))];
      const match = matches[Math.min(occurrence, matches.length - 1)];
      if (match === undefined) return;
      let offset = 0;
      const index = chunks.findIndex((chunk) => { offset += chunk.length; return offset > match.index; });
      if (index >= 0) virtualizer.scrollToIndex(index, { align: 'center' });
    };
    element.addEventListener('kiki:reveal-tool-match', reveal);
    return () => { element.removeEventListener('kiki:reveal-tool-match', reveal); };
  }, [text, chunks, virtualizer]);
  const scrollClassName = className.includes('overflow-auto') ? className : `overflow-auto ${className}`;
  const containerStyle = HAS_MAX_HEIGHT_CLASS.test(className) ? undefined : { height: config.initialHeight };
  return (
    <div
      ref={scroll}
      className={scrollClassName}
      style={containerStyle}
      data-virtual-tool-text
      onScroll={(event) => { scrollTopRef.current = event.currentTarget.scrollTop; }}
    >
      <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
        {virtualizer.getVirtualItems().map((item) => <pre key={item.key} data-index={item.index} ref={virtualizer.measureElement} className="m-0 whitespace-pre-wrap break-words" style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${item.start}px)` }}>{chunks[item.index]}</pre>)}
      </div>
    </div>
  );
}
