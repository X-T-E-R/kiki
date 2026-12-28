import { useEffect, useMemo, useState, type ComponentProps } from 'react';
import type { Components, Streamdown } from 'streamdown';
import { sourceTextVersion } from '@kiki/session-core/composer';

import { getStreamdownRuntime, useStreamdownRuntime } from './streamdown-runtime';
import { isPathologicalMarkdown } from './markdownSafety';
import { MarkdownOffsetProvider } from './markdownOffsetContext';
import { parseStandaloneGfmTable, type StreamingTableState } from './streamingDocument';
import { VIRTUALIZED_TABLE_ROW_THRESHOLD, VirtualizedMarkdownTable } from './VirtualizedMarkdownTable';

const SEGMENT_TARGET = 2000;
const LARGE_DOCUMENT = 16_000;
const LARGE_TABLE_MIN_CHARS = 1024;
const REFERENCE_DEFINITION = /\]:/;

function parseLargeStaticTable(segment: string, baseOffset: number): StreamingTableState | null {
  if (segment.length < LARGE_TABLE_MIN_CHARS || !segment.includes('|')) return null;
  const parsed = parseStandaloneGfmTable(segment, baseOffset, false, true);
  if (parsed === null || parsed.rows.length < VIRTUALIZED_TABLE_ROW_THRESHOLD) return null;
  return parsed;
}

/** Keep document-scoped syntax on the single-parser path, as in Transcript's
 * settled-prefix cache. Streamdown supplies the boundaries for fences, lists,
 * tables and HTML; concatenating its blocks preserves the source verbatim. */
export function splitStaticDocument(text: string): string[] {
  if (isPathologicalMarkdown(text)) return [text];
  if (text.length < LARGE_DOCUMENT || REFERENCE_DEFINITION.test(text) || text.includes('$$') || text.includes('\\[') || text.includes('\\(') || text.includes('\\begin{')) return [text];
  const parseBlocks = getStreamdownRuntime()?.parseMarkdownIntoBlocks;
  if (parseBlocks === undefined) return [text];
  const blocks = parseBlocks(text);
  const segments: string[] = [];
  let segment = '';
  for (const block of blocks) {
    if (segment !== '' && segment.length + block.length > SEGMENT_TARGET) {
      segments.push(segment);
      segment = '';
    }
    segment += block;
  }
  if (segment !== '') segments.push(segment);
  return segments;
}

function segmentCountForChars(segments: readonly string[], minChars: number): number {
  if (minChars <= 0 || segments.length <= 1) return 1;
  let covered = 0;
  for (let i = 0; i < segments.length; i += 1) {
    covered += segments[i]!.length;
    if (covered >= minChars) return i + 1;
  }
  return segments.length;
}

function preservedSegmentCount(
  prevSegments: readonly string[],
  prevCount: number,
  nextSegments: readonly string[],
): number {
  if (prevSegments === nextSegments) return prevCount;
  let prevRevealed = '';
  const prevLimit = Math.min(prevCount, prevSegments.length);
  for (let i = 0; i < prevLimit; i += 1) {
    prevRevealed += prevSegments[i]!;
  }
  if (prevRevealed.length === 0) return 1;
  let covered = 0;
  let count = 0;
  for (let i = 0; i < nextSegments.length; i += 1) {
    const seg = nextSegments[i]!;
    const remaining = prevRevealed.length - covered;
    if (seg.length <= remaining) {
      if (!prevRevealed.startsWith(seg, covered)) break;
    } else if (!seg.startsWith(prevRevealed.slice(covered))) {
      break;
    }
    covered += seg.length;
    count = i + 1;
    if (covered >= prevRevealed.length) break;
  }
  return Math.max(1, Math.min(nextSegments.length, count));
}

/** Append one segment's parse/JSX/DOM commit per task, without reparsing the
 * resident prefix. Schedule only after the preceding commit: queuing every
 * segment at once lets React batch them back into a single long task. Timers
 * also keep loading when a minimized window pauses animation frames. */
export function StaticDocument({
  children = '',
  initialRevealedChars = 0,
  enableUserTokens = false,
  ...props
}: ComponentProps<typeof Streamdown> & {
  readonly initialRevealedChars?: number;
  readonly enableUserTokens?: boolean;
}) {
  const pathological = useMemo(() => isPathologicalMarkdown(children), [children]);
  const runtime = useStreamdownRuntime(!pathological);
  const segments = useMemo(
    () => (pathological ? [children] : splitStaticDocument(children)),
    [children, pathological, runtime],
  );
  const segmentOffsets = useMemo(() => {
    const offsets: number[] = [];
    let cursor = 0;
    for (const segment of segments) {
      offsets.push(cursor);
      cursor += segment.length;
    }
    return offsets;
  }, [segments]);
  const segmentTables = useMemo(
    () => segments.map((segment, index) => parseLargeStaticTable(segment, segmentOffsets[index] ?? 0)),
    [segments, segmentOffsets],
  );
  const [progress, setProgress] = useState(() => ({
    segments,
    count: segmentCountForChars(segments, initialRevealedChars),
  }));
  const count = progress.segments === segments
    ? progress.count
    : preservedSegmentCount(progress.segments, progress.count, segments);
  if (progress.segments !== segments) setProgress({ segments, count });
  useEffect(() => {
    if (pathological || count >= segments.length) return;
    const task = window.setTimeout(() => { setProgress({ segments, count: count + 1 }); }, 0);
    return () => { window.clearTimeout(task); };
  }, [pathological, segments, count]);
  if (pathological) {
    return (
      <pre data-markdown-fallback="pathological" className="whitespace-pre-wrap break-words font-sans text-[inherit] leading-relaxed">
        {children}
      </pre>
    );
  }
  if (runtime === null) {
    return <p className="whitespace-pre-wrap break-words">{children}</p>;
  }
  const StreamdownView = runtime.Streamdown;
  const remarkPlugins = Array.isArray(props.remarkPlugins) ? (props.remarkPlugins as unknown[]) : [];
  const rehypePlugins = Array.isArray(props.rehypePlugins) ? (props.rehypePlugins as unknown[]) : [];
  const renderers = (props.components ?? {}) as Components;
  if (segments.length === 1) {
    const singleTable = segmentTables[0] ?? null;
    if (singleTable !== null) {
      return (
        <VirtualizedMarkdownTable
          table={singleTable}
          isLiveTail={false}
          refDefinitions=""
          enableUserTokens={enableUserTokens}
          runtime={runtime}
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePlugins}
          renderers={renderers}
        />
      );
    }
    return <StreamdownView key={sourceTextVersion(children)} {...props}>{children}</StreamdownView>;
  }
  return <div aria-busy={count < segments.length}>{segments.slice(0, count).map((segment, index) => {
    const baseOffset = segmentOffsets[index] ?? 0;
    const segmentTable = segmentTables[index] ?? null;
    return (
      <MarkdownOffsetProvider key={`${baseOffset}:${sourceTextVersion(segment)}`} baseOffset={baseOffset}>
        {segmentTable !== null ? (
          <VirtualizedMarkdownTable
            table={segmentTable}
            isLiveTail={false}
            refDefinitions=""
            enableUserTokens={enableUserTokens}
            runtime={runtime}
            remarkPlugins={remarkPlugins}
            rehypePlugins={rehypePlugins}
            renderers={renderers}
          />
        ) : (
          <StreamdownView {...props}>{segment}</StreamdownView>
        )}
      </MarkdownOffsetProvider>
    );
  })}</div>;
}
