import { useSyncExternalStore, type ReactNode } from 'react';

import type { CleanTableData } from './tableExport';
import type { TableViewMode } from './tableViewContext';

export type MarkdownFullscreenPayload =
  | {
      readonly kind: 'table';
      /** Stable owner identifier allowing live streaming tables to keep an open modal synchronized. */
      readonly sourceId?: string;
      readonly children: ReactNode;
      readonly rows: number;
      readonly cols: number;
      readonly headers: readonly string[];
      readonly initialMode: TableViewMode;
      /** Optional lossless data extractor for virtualized tables whose DOM holds only a window of rows. */
      readonly getFullTableData?: () => CleanTableData;
      /** Optional virtualized table-body renderer bound to the modal's scroll container. */
      readonly renderTableContent?: (scrollContainer: HTMLDivElement | null, mode: TableViewMode) => ReactNode;
    }
  | {
      readonly kind: 'mermaid';
      readonly source: string;
      readonly svg: string;
      readonly theme: 'dark' | 'default';
    };

let activePayload: MarkdownFullscreenPayload | null = null;
let mountedHostCount = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(onStoreChange: () => void): () => void {
  listeners.add(onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
  };
}

function getSnapshot(): MarkdownFullscreenPayload | null {
  return activePayload;
}

export function openMarkdownFullscreen(payload: MarkdownFullscreenPayload): void {
  activePayload = payload;
  emit();
}

export function isMarkdownFullscreenTableOpen(sourceId: string): boolean {
  return activePayload !== null && activePayload.kind === 'table' && activePayload.sourceId === sourceId;
}

export function updateMarkdownFullscreenTable(
  sourceId: string,
  next: Omit<Extract<MarkdownFullscreenPayload, { kind: 'table' }>, 'kind' | 'sourceId' | 'initialMode'>,
): void {
  if (activePayload === null || activePayload.kind !== 'table' || activePayload.sourceId !== sourceId) return;
  activePayload = {
    ...activePayload,
    ...next,
  };
  emit();
}

export function closeMarkdownFullscreen(): void {
  if (activePayload === null) return;
  activePayload = null;
  emit();
}

export function registerMarkdownFullscreenHost(): () => void {
  mountedHostCount += 1;
  return () => {
    mountedHostCount = Math.max(0, mountedHostCount - 1);
  };
}

export function hasMarkdownFullscreenHost(): boolean {
  return mountedHostCount > 0;
}

export function useMarkdownFullscreen(): MarkdownFullscreenPayload | null {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
