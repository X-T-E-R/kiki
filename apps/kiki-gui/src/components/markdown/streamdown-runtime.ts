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

import type { Token, TokensList } from 'marked';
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
  readonly lexBlockTokens: (markdown: string) => Token[];
  readonly lexInlineTokens: (markdown: string) => Token[];
  readonly parseInlineHtml: (markdown: string) => string;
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

type PluggableEntry = unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withSingleTildeDisabled(plugin: PluggableEntry): PluggableEntry {
  if (Array.isArray(plugin)) {
    const [fn, opts, ...rest] = plugin;
    return [fn, { ...(isRecord(opts) ? opts : undefined), singleTilde: false }, ...rest];
  }
  if (typeof plugin === 'function') {
    return [plugin, { singleTilde: false }];
  }
  return plugin;
}

function unwrapPluggableFn(plugin: PluggableEntry): ((...args: unknown[]) => unknown) | undefined {
  if (typeof plugin === 'function') return plugin as (...args: unknown[]) => unknown;
  if (Array.isArray(plugin) && typeof plugin[0] === 'function') {
    return plugin[0] as (...args: unknown[]) => unknown;
  }
  return undefined;
}

function normalizeDefaultRemarkPlugins(
  plugins: StreamdownModule['defaultRemarkPlugins'],
): StreamdownModule['defaultRemarkPlugins'] {
  if (!isRecord(plugins) || !('gfm' in plugins) || plugins['gfm'] === undefined) {
    return plugins;
  }
  return {
    ...plugins,
    gfm: withSingleTildeDisabled(plugins['gfm']) as StreamdownModule['defaultRemarkPlugins'][string],
  };
}

function normalizeCjkPlugin(cjk: CjkModule['cjk']): CjkModule['cjk'] {
  if (!isRecord(cjk) || !Array.isArray(cjk.remarkPluginsAfter)) {
    return cjk;
  }
  const after = cjk.remarkPluginsAfter as readonly PluggableEntry[];
  const replacements = new Map<PluggableEntry, PluggableEntry>();
  let matchedAny = false;
  for (const entry of after) {
    const fn = unwrapPluggableFn(entry);
    if (fn !== undefined && (/strikethrough/i.test(fn.name) || fn.length > 0)) {
      replacements.set(entry, withSingleTildeDisabled(entry));
      matchedAny = true;
    }
  }
  if (!matchedAny) {
    for (const entry of after) {
      if (unwrapPluggableFn(entry) !== undefined) {
        replacements.set(entry, withSingleTildeDisabled(entry));
      }
    }
  }
  const normalizedAfter = after.map((entry) => replacements.get(entry) ?? entry);
  const normalizedAll = Array.isArray(cjk.remarkPlugins)
    ? (cjk.remarkPlugins as readonly PluggableEntry[]).map((entry) => replacements.get(entry) ?? entry)
    : cjk.remarkPlugins;
  return {
    ...cjk,
    remarkPluginsAfter: normalizedAfter as CjkModule['cjk']['remarkPluginsAfter'],
    remarkPlugins: normalizedAll as CjkModule['cjk']['remarkPlugins'],
  };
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
        defaultRemarkPlugins: normalizeDefaultRemarkPlugins(sd.defaultRemarkPlugins),
        defaultRehypePlugins: sd.defaultRehypePlugins,
        parseMarkdownIntoBlocks: sd.parseMarkdownIntoBlocks,
        tableDataToCSV: sd.tableDataToCSV,
        tableDataToTSV: sd.tableDataToTSV,
        lexMarkdownTokens: (markdown: string) => markedMod.Lexer.lex(markdown, { gfm: true }),
        lexBlockTokens: (markdown: string) =>
          new markedMod.Lexer({ gfm: true }).blockTokens(markdown.replaceAll(/\r\n|\r/g, '\n')),
        lexInlineTokens: (markdown: string) => markedMod.Lexer.lexInline(markdown, { gfm: true }),
        parseInlineHtml: (markdown: string) => markedMod.marked.parseInline(markdown, { gfm: true }) as string,
        cjk: normalizeCjkPlugin(cjkMod.cjk),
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
