import { createContext, createElement, useContext, useMemo, type ReactNode } from 'react';

export interface MarkdownOffsetScope {
  readonly baseOffset: number;
  readonly sourceSpan?: number;
  readonly normalizedLength?: number;
}

const DEFAULT_SCOPE: MarkdownOffsetScope = { baseOffset: 0 };

const MarkdownOffsetContext = createContext<MarkdownOffsetScope>(DEFAULT_SCOPE);

export function MarkdownOffsetProvider({
  baseOffset,
  sourceSpan,
  normalizedLength,
  children,
}: MarkdownOffsetScope & { readonly children: ReactNode }) {
  const value = useMemo<MarkdownOffsetScope>(
    () => ({ baseOffset, sourceSpan, normalizedLength }),
    [baseOffset, sourceSpan, normalizedLength],
  );
  return createElement(MarkdownOffsetContext.Provider, { value }, children);
}

export function useMarkdownOffset(): MarkdownOffsetScope {
  return useContext(MarkdownOffsetContext);
}

/**
 * Project a chunk-local AST offset onto the full document's monotonic offset axis.
 * When math normalization leaves a chunk within its verbatim source span (the common
 * case), this equals the exact verbatim character offset (`baseOffset + localOffset`).
 * If math expansion lengthened the chunk beyond its verbatim span, compress monotonically
 * inside `[baseOffset, baseOffset + sourceSpan)` so images never overtake later chunks.
 */
export function resolveMarkdownImageOffset(localOffset: number, scope: MarkdownOffsetScope): number {
  const safeLocal = Number.isFinite(localOffset) && localOffset >= 0 ? localOffset : 0;
  if (
    scope.sourceSpan !== undefined &&
    scope.sourceSpan > 0 &&
    scope.normalizedLength !== undefined &&
    scope.normalizedLength > scope.sourceSpan
  ) {
    return scope.baseOffset + (safeLocal / (scope.normalizedLength + 1)) * scope.sourceSpan;
  }
  return scope.baseOffset + safeLocal;
}
