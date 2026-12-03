import { createContext } from 'react';

export type TableViewMode = 'table' | 'cards';

export interface TableViewContextValue {
  readonly mode: TableViewMode;
  readonly headers: readonly string[];
}

export const DEFAULT_TABLE_VIEW: TableViewContextValue = {
  mode: 'table',
  headers: [],
};

export const TableViewContext = createContext(DEFAULT_TABLE_VIEW);

/** True while a Markdown block is the actively streaming mutable tail. */
export const StreamingTailContext = createContext(false);
