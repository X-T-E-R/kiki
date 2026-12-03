/**
 * Lazy runtime loader for `streamdown` + `@streamdown/cjk`.
 *
 * `streamdown` statically bundles `parse5`, `tailwind-merge`, `unified`,
 * `micromark`, `rehype-sanitize`, `remark-gfm`, `marked`, and HTML entity
 * tables (~320 KB gzipped). Deferring `streamdown` behind a dynamic import
 * keeps cold `/m/*` and `/s/*` boot independent of the full Markdown AST
 * pipeline, while plain-prose messages render synchronously via `isPlainProse`
 * and Vitest pre-loads the runtime at module init so synchronous `flushSync` /
 * `act` tests observe zero behavioral change.
 */

import type { TokensList } from 'marked';
import { useEffect, useSyncExternalStore } from 'react';

type StreamdownModule = typeof import('streamdown');
type CjkModule = typeof import('@streamdown/cjk');

export interface LoadedStreamdownRuntime {
  readonly Streamdown: StreamdownModule['Streamdown'];
  readonly Block: StreamdownModule['Block'];
  readonly CodeBlock: StreamdownModule['CodeBlock'];
  readonly defaultRemarkPlugins: StreamdownModule['defaultRemarkPlugins'];
  readonly defaultRehypePlugins: StreamdownModule['defaultRehypePlugins'];
  readonly parseMarkdownIntoBlocks: StreamdownModule['parseMarkdownIntoBlocks'];
  readonly tableDataToCSV: StreamdownModule['tableDataToCSV'];
  readonly tableDataToTSV: StreamdownModule['tableDataToTSV'];
  readonly lexMarkdownTokens: (markdown: string) => TokensList;
  readonly cjk: CjkModule['cjk'];
}

let loadedRuntime: LoadedStreamdownRuntime | null = null;
let runtimeFlight: Promise<LoadedStreamdownRuntime | null> | null = null;
let loggedRuntimeFailure = false;
let runtimeVersion = 0;
const listeners = new Set<() => void>();

function emit(): void {
  runtimeVersion += 1;
  for (const listener of listeners) listener();
}

function subscribe(onStoreChange: () => void): () => void {
  listeners.add(onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
  };
}

function getVersion(): number {
  return runtimeVersion;
}

export function getStreamdownRuntime(): LoadedStreamdownRuntime | null {
  return loadedRuntime;
}

export function ensureStreamdownRuntime(): Promise<LoadedStreamdownRuntime | null> {
  if (loadedRuntime !== null) return Promise.resolve(loadedRuntime);
  if (runtimeFlight !== null) return runtimeFlight;
  const flight = Promise.all([import('streamdown'), import('@streamdown/cjk'), import('marked')])
    .then(([sd, cjkMod, markedMod]) => {
      loadedRuntime = {
        Streamdown: sd.Streamdown,
        Block: sd.Block,
        CodeBlock: sd.CodeBlock,
        defaultRemarkPlugins: sd.defaultRemarkPlugins,
        defaultRehypePlugins: sd.defaultRehypePlugins,
        parseMarkdownIntoBlocks: sd.parseMarkdownIntoBlocks,
        tableDataToCSV: sd.tableDataToCSV,
        tableDataToTSV: sd.tableDataToTSV,
        lexMarkdownTokens: (markdown: string) => markedMod.Lexer.lex(markdown, { gfm: true }),
        cjk: cjkMod.cjk,
      };
      emit();
      return loadedRuntime;
    })
    .catch((error: unknown) => {
      if (runtimeFlight === flight) runtimeFlight = null;
      if (!loggedRuntimeFailure) {
        loggedRuntimeFailure = true;
        console.warn('[markdown] streamdown runtime load failed; will retry on next render', error);
      }
      return null;
    });
  runtimeFlight = flight;
  return flight;
}

export function useStreamdownRuntime(needed: boolean): LoadedStreamdownRuntime | null {
  useSyncExternalStore(subscribe, getVersion, getVersion);
  useEffect(() => {
    if (needed && loadedRuntime === null) {
      void ensureStreamdownRuntime();
    }
  }, [needed]);
  if (needed && loadedRuntime === null) {
    void ensureStreamdownRuntime();
  }
  return loadedRuntime;
}

// Dead-code-eliminated in `vite build` (`import.meta.env.MODE === 'production'`);
// pre-populates `loadedRuntime` synchronously before Vitest suites execute.
if (import.meta.env.MODE === 'test') {
  await ensureStreamdownRuntime();
}
