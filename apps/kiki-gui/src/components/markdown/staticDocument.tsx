import { useEffect, useMemo, useState, type ComponentProps } from 'react';
import type { Tokens } from 'marked';
import type { Components, Streamdown } from 'streamdown';
import { sourceTextVersion } from '@kiki/session-core/composer';

import { getStreamdownRuntime, useStreamdownRuntime, type LoadedStreamdownRuntime } from './streamdown-runtime';
import { isPathologicalMarkdown } from './markdownSafety';
import { MarkdownOffsetProvider } from './markdownOffsetContext';
import {
  buildStreamingTableStateFromToken,
  verbatimLengthForNormalized,
  type StreamingTableState,
} from './streamingDocument';
import { VIRTUALIZED_TABLE_ROW_THRESHOLD, VirtualizedMarkdownTable } from './VirtualizedMarkdownTable';

const SEGMENT_TARGET = 2000;
const LARGE_DOCUMENT = 16_000;
const REFERENCE_DEFINITION = /\]:/;
const EMPTY_PLUGINS: unknown[] = [];

interface StaticDocumentSegment {
  readonly raw: string;
  readonly baseOffset: number;
  readonly table: StreamingTableState | null;
}

interface StaticDocumentPlan {
  readonly segments: readonly StaticDocumentSegment[];
  readonly refDefinitions: string;
}

function splitStaticDocumentPlan(
  text: string,
  runtime: LoadedStreamdownRuntime | null = getStreamdownRuntime(),
): StaticDocumentPlan {
  const single: StaticDocumentPlan = {
    segments: [{ raw: text, baseOffset: 0, table: null }],
    refDefinitions: '',
  };
  if (isPathologicalMarkdown(text) || runtime === null) return single;

  const mayContainLargeTable = text.includes('|');
  const isLargeDocument = text.length >= LARGE_DOCUMENT;
  if (!mayContainLargeTable && !isLargeDocument) return single;

  const hasDocScopedConstructs =
    REFERENCE_DEFINITION.test(text) ||
    text.includes('$$') ||
    text.includes('\\[') ||
    text.includes('\\(') ||
    text.includes('\\begin{');

  if (!mayContainLargeTable && hasDocScopedConstructs) return single;

  const tokens = runtime.lexBlockTokens(text);
  const hasLargeTable = tokens.some(
    (token) => token.type === 'table' && (token as Tokens.Table).rows.length >= VIRTUALIZED_TABLE_ROW_THRESHOLD,
  );

  if (!hasLargeTable) {
    if (!isLargeDocument || hasDocScopedConstructs) return single;
    const blocks = runtime.parseMarkdownIntoBlocks(text);
    const segments: StaticDocumentSegment[] = [];
    let segment = '';
    let baseOffset = 0;
    let cursor = 0;
    for (const block of blocks) {
      if (segment !== '' && segment.length + block.length > SEGMENT_TARGET) {
        segments.push({ raw: segment, baseOffset, table: null });
        segment = '';
        baseOffset = cursor;
      }
      if (segment === '') baseOffset = cursor;
      segment += block;
      cursor += block.length;
    }
    if (segment !== '') segments.push({ raw: segment, baseOffset, table: null });
    return { segments, refDefinitions: '' };
  }

  // Document contains at least one >=40-row top-level table: split using marked's
  // real block AST so prose before/after renders via Streamdown and every large
  // table routes through the single VirtualizedMarkdownTable implementation.
  const refDefs: string[] = [];
  const segments: StaticDocumentSegment[] = [];
  let cursor = 0;
  let pendingRaw = '';
  let pendingOffset = 0;

  const flushPending = () => {
    if (pendingRaw === '') return;
    segments.push({ raw: pendingRaw, baseOffset: pendingOffset, table: null });
    pendingRaw = '';
  };

  for (const token of tokens) {
    const rawLen = verbatimLengthForNormalized(text.slice(cursor), token.raw.length);
    const rawSlice = text.slice(cursor, cursor + rawLen);
    const sliceOffset = cursor;
    cursor += rawLen;

    if (token.type === 'def') {
      refDefs.push(rawSlice.trimEnd());
    }

    if (token.type === 'table' && (token as Tokens.Table).rows.length >= VIRTUALIZED_TABLE_ROW_THRESHOLD) {
      const tableState = buildStreamingTableStateFromToken(
        token as Tokens.Table,
        rawSlice,
        sliceOffset,
        false,
        true,
      );
      if (tableState !== null) {
        flushPending();
        segments.push({ raw: rawSlice, baseOffset: sliceOffset, table: tableState });
        continue;
      }
    }

    if (pendingRaw !== '' && isLargeDocument && pendingRaw.length + rawSlice.length > SEGMENT_TARGET) {
      flushPending();
    }
    if (pendingRaw === '') pendingOffset = sliceOffset;
    pendingRaw += rawSlice;
  }

  if (cursor < text.length) {
    if (pendingRaw === '') pendingOffset = cursor;
    pendingRaw += text.slice(cursor);
  }
  flushPending();

  return {
    segments: segments.length > 0 ? segments : single.segments,
    refDefinitions: refDefs.join('\n'),
  };
}

/** Keep document-scoped syntax on the single-parser path unless a large table
 * requires windowed rendering. Concatenating segments preserves the source verbatim. */
export function splitStaticDocument(text: string): string[] {
  return splitStaticDocumentPlan(text).segments.map((segment) => segment.raw);
}

function initialSegmentCount(
  segments: readonly StaticDocumentSegment[],
  textLength: number,
  minChars: number,
): number {
  if (segments.length <= 1) return 1;
  if (textLength < LARGE_DOCUMENT) return segments.length;
  if (minChars <= 0) return 1;
  let covered = 0;
  for (let i = 0; i < segments.length; i += 1) {
    covered += segments[i]!.raw.length;
    if (covered >= minChars) return i + 1;
  }
  return segments.length;
}

function preservedSegmentCount(
  prevSegments: readonly StaticDocumentSegment[],
  prevCount: number,
  nextSegments: readonly StaticDocumentSegment[],
  nextTextLength: number,
): number {
  if (prevSegments === nextSegments) return prevCount;
  if (nextTextLength < LARGE_DOCUMENT) return nextSegments.length;
  let prevRevealed = '';
  const prevLimit = Math.min(prevCount, prevSegments.length);
  for (let i = 0; i < prevLimit; i += 1) {
    prevRevealed += prevSegments[i]!.raw;
  }
  if (prevRevealed.length === 0) return 1;
  let covered = 0;
  let count = 0;
  for (let i = 0; i < nextSegments.length; i += 1) {
    const seg = nextSegments[i]!.raw;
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
  tableOwnerPrefix,
  initialRevealedChars = 0,
  rehypePluginsRaw,
  rehypePluginsNoRaw,
  ...props
}: ComponentProps<typeof Streamdown> & {
  readonly tableOwnerPrefix?: string;
  readonly initialRevealedChars?: number;
  readonly rehypePluginsRaw?: unknown[];
  readonly rehypePluginsNoRaw?: unknown[];
}) {
  const pathological = useMemo(() => isPathologicalMarkdown(children), [children]);
  const runtime = useStreamdownRuntime(!pathological);
  const plan = useMemo<StaticDocumentPlan>(
    () => (pathological ? { segments: [{ raw: children, baseOffset: 0, table: null }], refDefinitions: '' } : splitStaticDocumentPlan(children, runtime)),
    [children, pathological, runtime],
  );
  const segments = plan.segments;
  const [progress, setProgress] = useState(() => ({
    segments,
    count: initialSegmentCount(segments, children.length, initialRevealedChars),
  }));
  const count = progress.segments === segments
    ? progress.count
    : preservedSegmentCount(progress.segments, progress.count, segments, children.length);
  if (progress.segments !== segments) setProgress({ segments, count });
  useEffect(() => {
    if (pathological || count >= segments.length) return;
    const task = window.setTimeout(() => { setProgress({ segments, count: count + 1 }); }, 0);
    return () => { window.clearTimeout(task); };
  }, [pathological, segments, count]);

  const baseRemarkPlugins = Array.isArray(props.remarkPlugins) ? (props.remarkPlugins as unknown[]) : EMPTY_PLUGINS;
  const baseRehypeRaw = rehypePluginsRaw ?? (Array.isArray(props.rehypePlugins) ? (props.rehypePlugins as unknown[]) : EMPTY_PLUGINS);
  const baseRehypeNoRaw = rehypePluginsNoRaw ?? baseRehypeRaw;
  const mathPlugin = props.plugins?.math;

  const cellRemarkPlugins = useMemo(
    () => [
      ...(runtime?.cjk?.remarkPluginsBefore ?? []),
      ...baseRemarkPlugins,
      ...(mathPlugin === undefined ? [] : [mathPlugin.remarkPlugin]),
    ],
    [runtime?.cjk, baseRemarkPlugins, mathPlugin],
  );
  const cellRehypePluginsRaw = useMemo(
    () => [
      ...baseRehypeRaw,
      ...(mathPlugin === undefined ? [] : [mathPlugin.rehypePlugin]),
    ],
    [baseRehypeRaw, mathPlugin],
  );
  const cellRehypePluginsNoRaw = useMemo(
    () => [
      ...baseRehypeNoRaw,
      ...(mathPlugin === undefined ? [] : [mathPlugin.rehypePlugin]),
    ],
    [baseRehypeNoRaw, mathPlugin],
  );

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
  const renderers = (props.components ?? {}) as Components;
  if (segments.length === 1) {
    const only = segments[0]!;
    if (only.table !== null) {
      return (
        <VirtualizedMarkdownTable
          sourceId={tableOwnerPrefix !== undefined ? `${tableOwnerPrefix}:table:${only.baseOffset}` : undefined}
          table={only.table}
          isLiveTail={false}
          refDefinitions={plan.refDefinitions}
          runtime={runtime}
          remarkPlugins={cellRemarkPlugins}
          rehypePluginsRaw={cellRehypePluginsRaw}
          rehypePluginsNoRaw={cellRehypePluginsNoRaw}
          renderers={renderers}
        />
      );
    }
    return <StreamdownView key={sourceTextVersion(children)} {...props}>{children}</StreamdownView>;
  }
  return <div aria-busy={count < segments.length}>{segments.slice(0, count).map((segment) => {
    const content =
      segment.table === null && plan.refDefinitions !== '' && segment.raw.includes('[')
        ? `${segment.raw}\n\n${plan.refDefinitions}`
        : segment.raw;
    return (
      <MarkdownOffsetProvider key={`${segment.baseOffset}:${sourceTextVersion(segment.raw)}`} baseOffset={segment.baseOffset}>
        {segment.table !== null ? (
          <VirtualizedMarkdownTable
            sourceId={tableOwnerPrefix !== undefined ? `${tableOwnerPrefix}:table:${segment.baseOffset}` : undefined}
            table={segment.table}
            isLiveTail={false}
            refDefinitions={plan.refDefinitions}
            runtime={runtime}
            remarkPlugins={cellRemarkPlugins}
            rehypePluginsRaw={cellRehypePluginsRaw}
            rehypePluginsNoRaw={cellRehypePluginsNoRaw}
            renderers={renderers}
          />
        ) : (
          <StreamdownView {...props}>{content}</StreamdownView>
        )}
      </MarkdownOffsetProvider>
    );
  })}</div>;
}
