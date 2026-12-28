/**
 * Markdown renderer for assistant/user text, built on Streamdown (streaming-
 * safe incomplete-block parsing, GFM tables/strikethrough/task-lists) with
 * shiki highlighting lazy-loaded via ./streamdown-plugins (codeg's pattern).
 * Fenced code uses KikiCodeBlock chrome, tables use KikiMarkdownTable scroll
 * containment, and complete Mermaid fences render through the lazy-loaded
 * Streamdown engine. Typography lives in `.kiki-md` (`index.css` + `markdown.css`).
 */

import { memo, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router-dom';
import type { Components, Streamdown } from 'streamdown';

import { useHost } from '../host';
import { ExternalLink } from '../host/ExternalLink';
import { openExternalUrl } from '../host/external';
import { useI18n } from '../i18n';
import { copyTextToClipboard } from '../lib/clipboard';
import { useOptionalConnection } from '../state/connection';
import { hostFileResource } from '../state/previewWorkspace';
import { sourceTextVersion, type TimelineAnnotation } from '@kiki/session-core/composer';
import {
  resolveFileReference,
  findFileReferences,
  isInlineCodeFileReference,
  isNetworkHostTarget,
  joinPath,
  normalizeNetworkHostHref,
  FILE_LINK_SENTINEL,
  FILE_TEXT_REFERENCE_SENTINEL,
  unwrapFileLinkTarget,
  wrapFileLinkTarget,
} from '@kiki/session-core/composer/media';
import { KikiMarkdownPre, StreamingCodeIncompleteContext } from './markdown/KikiCodeBlock';
import { KikiMarkdownSpan } from './markdown/KikiMathDisplay';
import { KikiMarkdownTable, KikiTableDataCell, KikiTableHeaderCell } from './markdown/KikiMarkdownTable';
import { MarkdownFileImage } from './markdown/MarkdownFileImage';
import { MarkdownOffsetProvider } from './markdown/markdownOffsetContext';
import { rehypeImageGalleryParagraph, rehypeImageOffsets, remarkGfmAlerts, type GfmAlertKind } from './markdown/remarkAlerts';
import { StreamingTailContext, TableSourceIdContext } from './markdown/tableViewContext';
import { findMarkdownHeading, indexMarkdownHeadings, slugifyMarkdownHeading } from './markdown/headingNavigation';
import { projectTextWithAnnotationMarks } from './markdown/annotationMarks';
import {
  annotationMarkSignature,
  captureRootSelection,
  restoreRootSelectionIfDisrupted,
  syncDomAnnotationMarks,
  unregisterMarkedRoot,
  type CapturedRootSelection,
} from './markdown/domAnnotationMarks';
import {
  hasBareNetworkHostHint,
  remarkBareUrlAutolinks,
  remarkSoftBreaks,
  type MdastNodeLike,
} from './markdown/remarkLinks';
import {
  hasUserInlineToken,
  MarkdownUserRefsProvider,
  remarkUserInlineTokens,
  renderUserTokenAnchor,
  type MarkdownUserRefsOptions,
} from './markdown/userTokens';
import { useActiveCodeThemeRevision, useStreamdownPlugins } from './markdown/streamdown-plugins';
import { normalizeMarkdownMath } from './markdown/mathNormalize';
import { useStreamdownRuntime, type LoadedStreamdownRuntime } from './markdown/streamdown-runtime';
import { isPathologicalMarkdown } from './markdown/markdownSafety';
import { StaticDocument } from './markdown/staticDocument';
import {
  projectStreamingDocument,
  resolveBlockRefDefinitions,
  type StreamingDocumentState,
  type StreamingTableState,
} from './markdown/streamingDocument';
import {
  VIRTUALIZED_TABLE_ROW_THRESHOLD,
  VirtualizedMarkdownTable,
} from './markdown/VirtualizedMarkdownTable';
import { RenderErrorBoundary } from './RenderErrorBoundary';
import './markdown/markdown.css';
import { isOnKikiComputer } from './imageActions';
import { buildResourceMenuEntries, useActiveDraftKey } from './mediaParts';
import { useMediaPreview } from './mediaPreviewContext';
import { Icon, type IconName } from './icons';
import { MiniContextMenu, type MiniMenuEntry } from './MiniContextMenu';

/**
 * Plain-prose fast path: a single line with no markdown-reactive construct
 * parses to exactly one plain `<p>`, so it can skip the Streamdown pipeline
 * (remark parse + rehype sanitize + hast→JSX) entirely. Conservative by
 * design — anything ambiguous stays on the full path:
 * - `* _ ~ # [ ] | < > \ ` `` — emphasis/heading/link/table/html/fence syntax
 * - `&` — markdown decodes entities (`&amp;` → `&`)
 * - leading `-`/`+`/`>`/`1.` — list/quote markers
 * - `https?://` / `www.` / email-shaped tokens — GFM autolink literals
 *   would render them as anchors
 * - runs of whitespace / edge whitespace — markdown collapses them
 */
const MARKDOWN_REACTIVE =
  /[\n\r`*_~#[\]|<>&\\$]|^\s*(?:[-+>]|\d+[.)]\s)|(?:https?|wss?|ftp):\/\/|www\.|[\w.+-]+@[\w-]+\.\w|\s{2}|^\s|\s$/i;

export function isPlainProse(text: string): boolean {
  return text !== '' && !MARKDOWN_REACTIVE.test(text);
}

const EXTERNAL_HREF = /^(?:[a-z][a-z\d+.-]*:|\/\/)/i;

export function isInAppHref(href: string | undefined): href is string {
  return href !== undefined && !EXTERNAL_HREF.test(href);
}

/**
 * The in-app destinations a message may name, matched against the routes the
 * app really registers (`App.tsx`). A link to a page that exists reads as an
 * object reference: it keeps the author's own words as its label, gains the
 * small mark and the route name on hover, and never turns into a heavy card.
 */
const APP_ROUTES: { readonly pattern: RegExp; readonly name: IconName }[] = [
  { pattern: /^\/s\/[^/]+(?:\/.*)?$/, name: 'thread' },
  { pattern: /^\/(?:r|rooms)\/[^/]+(?:\/.*)?$/, name: 'room' },
  { pattern: /^\/spaces(?:\/|$)/, name: 'compass' },

  { pattern: /^\/cron(?:\/|$)/, name: 'clock' },
  { pattern: /^\/memory(?:\/|$)/, name: 'memory' },
  { pattern: /^\/usage(?:\/|$)/, name: 'usage' },
  { pattern: /^\/activity(?:\/|$)/, name: 'clock' },
  { pattern: /^\/capabilities(?:\/|$)/, name: 'persona' },
  { pattern: /^\/personas(?:\/|$)/, name: 'persona' },
  { pattern: /^\/settings(?:\/|$)/, name: 'settings' },
  { pattern: /^\/new(?:\/|$)/, name: 'plus' },
];

/** The route this href names, or undefined when it is not a page the app has. */
function appRouteOf(href: string): { readonly name: IconName } | undefined {
  const [rawPath] = href.split(/[?#]/, 1);
  if (rawPath === undefined) return undefined;
  const spaceMatch = /^\/(?:p|h)\/[^/]+(\/.*)?$/u.exec(rawPath);
  if (spaceMatch !== null) {
    const subPath = spaceMatch[1] ?? '';
    if (subPath === '' || subPath === '/') return { name: 'compass' };
    return APP_ROUTES.find((route) => route.pattern.test(subPath)) ?? { name: 'compass' };
  }
  return APP_ROUTES.find((route) => route.pattern.test(rawPath));
}

/**
 * A link into the app: client-side navigation, an object mark, and the same
 * hover/focus treatment as every other control. The author's link text is
 * never replaced — the mark sits beside it, so `[see the contract](/rooms/x)`
 * still says what the writer said.
 */
function InternalLink({ to, children }: { to: string; children: ReactNode }) {
  const route = appRouteOf(to);
  if (route === undefined) return <Link to={to}>{children}</Link>;
  return (
    <Link
      to={to}
      data-internal-link={route.name}
      className="inline rounded-[3px] text-ink no-underline transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none"
    >
      <Icon name={route.name} size={12} className="mr-1 inline align-[-0.12em] text-ink-faint" />
      <span>{children}</span>
    </Link>
  );
}

/**
 * Streamdown's sanitize+harden chain strips `file:`/`C:` hrefs and resolves
 * `./x` against a dummy origin, so the anchor component would never see the
 * original local-file target. This remark plugin runs while link URLs are
 * still pristine and rewrites file-ish targets behind FILE_LINK_SENTINEL
 * (a plain path, which sanitize preserves); MarkdownAnchor unwraps it.
 */
type MdastLike = MdastNodeLike;

function remarkLocalFileLinks(includeImages = true) {
  return (tree: MdastLike, file: VFileLike) => {
    const source = typeof file.value === 'string' ? file.value : undefined;
    const visit = (node: MdastLike) => {
      if ((node.type === 'link' || (includeImages && node.type === 'image')) && typeof node.url === 'string') {
        const target = node.type === 'image' ? node.url.split(/[?#]/, 1)[0]! : node.url;
        const wrapped = wrapFileLinkTarget(target);
        if (wrapped !== undefined) {
          node.url = wrapped;
        } else if (node.type === 'link' && node.url.startsWith('#') && node.url.length > 1) {
          try {
            const normalizedHash = new URL(node.url, 'http://example.com').hash;
            if (normalizedHash.startsWith('#')) node.url = normalizedHash;
          } catch {}
        } else if (node.type === 'link' && /^\.\.?\//.test(node.url)) {
          node.url = `${FILE_LINK_SENTINEL}${encodeURIComponent(node.url.toWellFormed())}`;
        }
      }
      if (node.type === 'link' || node.type === 'code' || node.type === 'html') return;
      if (node.children !== undefined) {
        node.children = node.children.flatMap((child): MdastLike[] => {
          if (child.type === 'inlineCode' && child.value !== undefined) {
            const value = child.value;
            const wrapped = isInlineCodeFileReference(value) ? wrapFileLinkTarget(value, true) : undefined;
            if (wrapped !== undefined) return [{ type: 'link', url: wrapped, children: [child] }];
          }
          if (child.type !== 'text' || child.value === undefined) { visit(child); return [child]; }
          const value = child.value;
          let refs = [...findFileReferences(value)];
          const startOffset = child.position?.start?.offset;
          const endOffset = child.position?.end?.offset;
          if (source !== undefined && startOffset !== undefined && endOffset !== undefined) {
            const rawSlice = source.slice(startOffset, endOffset);
            if (rawSlice.includes('\\')) {
              // CommonMark unescapes \. and \_ in prose; those slashes are real Windows separators.
              const winRefs: Array<{ start: number; end: number; target: string }> = [];
              let cursor = 0;
              for (const original of findFileReferences(rawSlice)) {
                if (!/^(?:[A-Za-z]:\\|~\\)/.test(original.target)) continue;
                const interpreted = original.target.replaceAll(/\\([!-/:-@[-`{-~])/g, '$1');
                const start = value.indexOf(interpreted, cursor);
                if (start < 0) continue;
                const end = start + interpreted.length;
                cursor = end;
                winRefs.push({ start, end, target: original.target });
              }
              if (winRefs.length > 0) {
                const merged: Array<{ start: number; end: number; target: string }> = [];
                let winIndex = 0;
                for (const ref of refs) {
                  while (winIndex < winRefs.length && winRefs[winIndex]!.end <= ref.start) {
                    merged.push(winRefs[winIndex]!);
                    winIndex += 1;
                  }
                  if (winIndex < winRefs.length && winRefs[winIndex]!.start < ref.end) continue;
                  merged.push(ref);
                }
                while (winIndex < winRefs.length) {
                  merged.push(winRefs[winIndex]!);
                  winIndex += 1;
                }
                refs = merged;
              }
            }
          }
          const nodes: MdastLike[] = [];
          let offset = 0;
          for (const ref of refs) {
            if (ref.start > offset) nodes.push({ type: 'text', value: value.slice(offset, ref.start) });
            nodes.push({ type: 'link', url: wrapFileLinkTarget(ref.target, true) ?? ref.target, children: [{ type: 'text', value: ref.target }] });
            offset = ref.end;
          }
          if (offset < value.length) nodes.push({ type: 'text', value: value.slice(offset) });
          return nodes;
        });
      }
    };
    visit(tree);
  };
}

/**
 * Repair a GFM autolink that ran past the end of its URL into the rest of the
 * line — the shape `**http://127.0.0.1:63474**，浏览器也已打开。` produces.
 *
 * GFM's autolink literal ends a bare URL at ASCII whitespace or GFM's own
 * trailing-punctuation set, and CJK punctuation is in neither. A Chinese
 * sentence with no space after the URL therefore yields ONE link node whose
 * `url` is `http://127.0.0.1:63474**，浏览器也已打开。`, with the closing `**`
 * and the rest of the sentence absorbed. `rehype-harden` then resolves every
 * href with `new URL()`, this one does not parse, and the node came back as a
 * grey `… [blocked]` span with the bold markers showing literally.
 *
 * The fix is to re-cut the link at the last point where the prefix still parses
 * as a URL and hand the swallowed tail back to the paragraph as text. The URL
 * the reader wrote is preserved exactly; a link that already parses is never
 * touched, so ordinary links, file links and autolinks ending in `/` behave
 * exactly as before.
 */
interface VFileLike { value?: unknown }

function remarkSplitAutolinkTail() {
  return (tree: MdastLike, file: VFileLike) => {
    const source = typeof file.value === 'string' ? file.value : undefined;
    const repair = (parent: MdastLike): void => {
      const children = parent.children;
      if (children === undefined) return;
      for (let index = 0; index < children.length; index += 1) {
        const child = children[index]!;
        // Only a bare GFM autolink is ever re-cut, and "is one" is decided by
        // the SOURCE the parser read, never by how the node looks. A node whose
        // label equals its url is not evidence of anything: `[https://a:bad](https://a:bad)`
        // and `[https://a:bad]` are explicit syntax that produce exactly that
        // shape. Trimming those would silently invent a different address, so
        // the node's own text span is compared with a bare autolink instead.
        if (child.type === 'link' && typeof child.url === 'string' && !parsesAsUrl(child.url) && isBareAutolink(child, source)) {
          const cut = lastParseablePrefix(child.url);
          if (cut > 0) {
            const url = child.url.slice(0, cut);
            let tail = child.url.slice(cut);
            child.url = url;
            child.children = [{ type: 'text', value: url }];
            // A `**` run left on the text before the link, matched by the same
            // run opening the tail, is the emphasis the writer put around the
            // URL and the autolink stepped over. Re-pairing them here is what
            // brings the bold back instead of showing raw markers.
            const before = index > 0 ? children[index - 1] : undefined;
            const opener = before?.type === 'text' ? trailingMarker(before.value) : undefined;
            const closer = opener === undefined ? 0 : leadingMarker(tail, opener);
            // Only re-pair when the emphasis would actually wrap the link once:
            // an empty tail or an already-wrapped link leaves nothing to do.
            const strong = opener === '**' || opener === '__';
            if (opener !== undefined && closer > 0 && before !== undefined && before.value !== undefined && before.value.trim() !== '') {
              before.value = before.value.slice(0, before.value.length - opener.length);
              tail = tail.slice(closer);
              // Replace the link in place with the emphasis that wraps it, and
              // put the tail after that — one splice, so the pair cannot drift.
              children.splice(index, 1, { type: strong ? 'strong' : 'emphasis', children: [child] }, { type: 'text', value: tail });
              index += 2;
              continue;
            }
            children.splice(index + 1, 0, { type: 'text', value: tail });
          }
        }
        repair(child);
      }
    };
    repair(tree);
  };
}

/**
 * Whether the parser built this link from a bare autolink in the source text.
 *
 * A GFM autolink literal occupies exactly the URL it points at: the span the
 * parser read is the url itself, with no markup around it. Every explicit form
 * wraps or names it — `[text](url)`, `[url]`, `<url>`, or a reference
 * definition — so the span cannot equal the url. When the source is unavailable
 * (a node with no offsets, a programmatically built tree) the answer is false:
 * with no evidence the link is left exactly as it was.
 */
function isBareAutolink(node: MdastLike, source: string | undefined): boolean {
  if (source === undefined) return false;
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (start === undefined || end === undefined || start < 0 || end > source.length) return false;
  return source.slice(start, end) === node.url;
}

/** A `*`/`_` run at the end of `value`, longest first (`**` before `*`). */
function trailingMarker(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  return /(\*\*|__|\*|_)$/u.exec(value)?.[1];
}

/** How many leading characters of `text` repeat `marker`; 0 when it does not. */
function leadingMarker(text: string, marker: string): number {
  return text.startsWith(marker) ? marker.length : 0;
}

function parsesAsUrl(url: string): boolean {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

/**
 * The last index at which `url` still parses on its own.
 *
 * A `*`/`_` run is never left at the end of the kept prefix: it is an emphasis
 * delimiter that the autolink stepped over, and leaving it inside the URL is
 * what made `rehype-harden` reject the href in the first place.
 */
const MAX_AUTOLINK_PREFIX_SCAN = 2048;
const MAX_AUTOLINK_URL_PROBES = 64;

function isSkippableAutolinkTailCode(code: number | undefined): boolean {
  // Non-ASCII (e.g. CJK punctuation/prose), whitespace, control chars, or emphasis `*`/`_`.
  return code !== undefined && (code <= 0x20 || code >= 0x7f || code === 0x2a || code === 0x5f);
}

function lastParseablePrefix(url: string): number {
  let end = Math.min(url.length, MAX_AUTOLINK_PREFIX_SCAN);
  let probes = 0;
  while (end > 0 && probes < MAX_AUTOLINK_URL_PROBES) {
    while (end > 0 && isSkippableAutolinkTailCode(url.codePointAt(end - 1))) {
      end -= 1;
    }
    if (end <= 0) break;
    probes += 1;
    if (parsesAsUrl(url.slice(0, end))) return end;
    end -= 1;
  }
  return 0;
}

function remarkDocumentAssets() { return remarkLocalFileLinks(true); }

/**
 * Link renderer: local file paths (absolute, file://, or workspace-relative)
 * open in the file preview pane; app routes keep the client-side Link;
 * everything else is an external anchor. Without a MediaPreviewProvider the
 * file branch falls through to the old behavior.
 *
 * Right-click raises a small menu (G-1): file links get preview/copy-path/
 * copy-absolute plus the desktop opener pair; external links get open/copy.
 */
function MarkdownAnchor({ href, children, documentDirectory, documentPath, rootRef, nonInteractiveLinks }: {
  href?: string;
  children?: ReactNode;
  documentDirectory?: string;
  documentPath?: string;
  rootRef?: RefObject<HTMLDivElement | null>;
  nonInteractiveLinks?: boolean;
}) {
  const host = useHost();
  const { t } = useI18n();
  const preview = useMediaPreview();
  const connection = useOptionalConnection();
  const localKikiComputer = isOnKikiComputer(connection);
  const draftKey = useActiveDraftKey(preview?.sessionId);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const userToken = renderUserTokenAnchor(href, children);
  if (userToken !== undefined) return userToken;
  if (nonInteractiveLinks === true) {
    return <span className="underline decoration-hairline-strong underline-offset-2">{children}</span>;
  }
  const target = href === undefined ? undefined : (unwrapFileLinkTarget(href) ?? href);
  const sameDocument = target?.startsWith('#') === true && documentPath !== undefined;
  const baseDirectory = documentDirectory ?? preview?.cwd;
  let resolved = preview !== null && target !== undefined
    ? resolveFileReference(sameDocument ? `document.md${target}` : target, baseDirectory, href?.startsWith(FILE_TEXT_REFERENCE_SENTINEL))
    : undefined;
  if (resolved === undefined && preview !== null && target !== undefined && /^\.\.?\//.test(target) && baseDirectory !== undefined && baseDirectory.trim() !== '') {
    const rawPathPart = target.split(/[?#]/, 1)[0]!;
    if (rawPathPart !== '') {
      let decodedPath = rawPathPart;
      try { decodedPath = decodeURIComponent(rawPathPart); } catch {}
      const cleanBase = /^\/[A-Za-z]:[\\/]/.test(baseDirectory) ? baseDirectory.slice(1) : baseDirectory;
      resolved = rawPathPart.endsWith('/')
        ? { path: joinPath(cleanBase, decodedPath), isDirectory: true }
        : { path: joinPath(cleanBase, decodedPath) };
    }
  }
  const fileReference = sameDocument && resolved !== undefined ? { ...resolved, path: documentPath! } : resolved;
  const filePath = fileReference?.path;

  const openMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    setMenu({ x: event.clientX, y: event.clientY });
  };
  const closeMenu = () => { setMenu(null); };

  if (filePath !== undefined && preview !== null && target !== undefined) {
    const resource = hostFileResource(filePath, documentDirectory ?? preview.cwd);
    const entries = buildResourceMenuEntries({
      resource,
      rawPath: target,
      cwd: documentDirectory ?? preview.cwd,
      sessionId: preview.sessionId,
      draftKey,
      localKikiComputer,
      host,
      client: connection?.client,
      t,
      onOpenPreview: () => { preview.openFile(fileReference ?? filePath); },
    });
    return (
      <>
        <a
          href={href}
          title={filePath}
          onClick={(event) => {
            event.preventDefault();
            preview.openFile(fileReference ?? filePath);
          }}
          onContextMenu={openMenu}
        >
          {children}
        </a>
        {menu !== null ? (
          <MiniContextMenu
            x={menu.x}
            y={menu.y}
            entries={entries}
            onClose={closeMenu}
            ariaLabel={t('file.menuAria')}
            overlayId="markdown-file-link"
            dataAttribute="data-file-link-menu"
          />
        ) : null}
      </>
    );
  }
  // A sentinel-wrapped link that cannot resolve (e.g. relative path without a
  // session cwd) renders as plain text rather than a dead route link.
  if (href !== undefined && unwrapFileLinkTarget(href) !== undefined) {
    return <span>{children}</span>;
  }
  if (target?.startsWith('#') === true) {
    return (
      <a
        href={target}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
          event.preventDefault();
          const root = rootRef?.current;
          if (root === null || root === undefined) return;
          findMarkdownHeading(root, target.slice(1))?.scrollIntoView({ block: 'start' });
        }}
      >
        {children}
      </a>
    );
  }
  if (isInAppHref(href) && href.startsWith('/')) {
    return <InternalLink to={href}>{children}</InternalLink>;
  }
  const url = href !== undefined && isNetworkHostTarget(href)
    ? normalizeNetworkHostHref(href)
    : (href ?? '');
  const canPreviewWeb = preview?.openWeb !== undefined && /^https?:\/\//iu.test(url);
  const entries: MiniMenuEntry[] = [
    ...(canPreviewWeb
      ? [{ key: 'open-preview', label: t('file.openPreview'), run: () => { preview?.openWeb?.(url); } }]
      : []),
    { key: 'open-link', label: t('link.open'), run: () => openExternalUrl(host, url, t('common.popupBlocked')) },
    { key: 'copy-link', label: t('link.copyLink'), run: () => copyTextToClipboard(url) },
  ];
  return (
    <>
      {/* One rule for every outward link: the desktop webview cannot open a new
          window, so the click is routed through the shell bridge there, while a
          browser keeps its native handling. */}
      <ExternalLink
        href={url}
        onContextMenu={openMenu}
      >
        {children}
      </ExternalLink>
      {menu !== null ? (
        <MiniContextMenu
          x={menu.x}
          y={menu.y}
          entries={entries}
          onClose={closeMenu}
          ariaLabel={t('link.menuAria')}
          overlayId="markdown-link"
          dataAttribute="data-link-menu"
        />
      ) : null}
    </>
  );
}

interface DerivedPluginLists {
  readonly imageRehypePlugins: unknown[];
  readonly imageRehypePluginsNoRaw: unknown[];
  readonly remarkBase: unknown[];
  readonly remarkBreaks: unknown[];
  readonly remarkUser: unknown[];
  readonly remarkUserBreaks: unknown[];
}

const DERIVED_PLUGIN_CACHE = new WeakMap<LoadedStreamdownRuntime, DerivedPluginLists>();

function extendSanitizeProtocols(plugin: unknown): unknown {
  if (!Array.isArray(plugin)) return plugin;
  const schema = plugin[1] as {
    protocols?: Record<string, string[]>;
    attributes?: Record<string, unknown[]>;
  };
  return [plugin[0], {
    ...schema,
    protocols: {
      ...schema.protocols,
      href: [...(schema.protocols?.['href'] ?? []), 'ws', 'wss'],
      src: [...(schema.protocols?.['src'] ?? []), 'data', 'blob', 'kimi-file'],
    },
    attributes: {
      ...schema.attributes,
      blockquote: [...(schema.attributes?.['blockquote'] ?? []), 'dataAlert', 'dataAlertEmpty'],
      p: [...(schema.attributes?.['p'] ?? []), 'dataImageGallery'],
    },
  }] as typeof plugin;
}

const ENCODED_IPV6_HOST_URL_RE = /^((?:https?|wss?|ftp):\/\/)%5B([0-9a-fA-F:]+)%5D((?::\d{1,5})?(?:[/?#].*)?)$/i;

interface HastNodeLike {
  readonly type?: string;
  readonly tagName?: string;
  readonly properties?: Record<string, unknown>;
  readonly children?: readonly HastNodeLike[];
}

/**
 * `mdast-util-to-hast` passes link URLs through `encodeURI`, which percent-
 * encodes IPv6 authority brackets (`[::1]` -> `%5B::1%5D`) and makes
 * `rehype-harden`'s `new URL()` check reject valid IPv6 URLs. Restore the
 * authority brackets before harden runs whenever the result parses as a URL.
 */
function rehypeRestoreIpv6HostHref() {
  return (tree: HastNodeLike) => {
    const visit = (node: HastNodeLike): void => {
      const href = node.properties?.['href'];
      if (node.type === 'element' && node.tagName === 'a' && typeof href === 'string' && href.includes('%5B')) {
        const match = ENCODED_IPV6_HOST_URL_RE.exec(href);
        if (match !== null) {
          const restored = `${match[1]}[${match[2]}]${match[3]}`;
          if (parsesAsUrl(restored)) {
            node.properties!['href'] = restored;
          }
        }
      }
      if (node.children !== undefined) {
        for (const child of node.children) visit(child);
      }
    };
    visit(tree);
  };
}

function getDerivedPluginLists(runtime: LoadedStreamdownRuntime): DerivedPluginLists {
  let cached = DERIVED_PLUGIN_CACHE.get(runtime);
  if (cached !== undefined) return cached;
  const buildRehypePlugins = (includeRaw: boolean) => {
    const entries = Object.entries(runtime.defaultRehypePlugins).filter(([name]) => includeRaw || name !== 'raw');
    const out: unknown[] = [];
    for (const [name, plugin] of entries) {
      if (name === 'harden') out.push(rehypeRestoreIpv6HostHref);
      out.push(name === 'sanitize' ? extendSanitizeProtocols(plugin) : plugin);
    }
    out.push(rehypeImageGalleryParagraph);
    out.push(rehypeImageOffsets);
    return out;
  };
  const imageRehypePlugins = buildRehypePlugins(true);
  // When markdown contains no `<`, mdast-util-to-hast emits zero `raw` HTML nodes,
  // so skipping rehype-raw avoids serializing and re-parsing every block via parse5.
  const imageRehypePluginsNoRaw = buildRehypePlugins(false);
  // Run autolink tail repair, `@streamdown/cjk`'s remarkPluginsAfter, and bare
  // URL/host autolinking BEFORE `remarkDocumentAssets` so web URLs adjacent to
  // CJK text or punctuation are already link nodes and never scanned as local files.
  const preFilePlugins = [
    ...Object.values(runtime.defaultRemarkPlugins),
    remarkGfmAlerts,
    remarkSplitAutolinkTail,
    ...(runtime.cjk?.remarkPluginsAfter ?? []),
    remarkBareUrlAutolinks,
  ];
  const remarkBase = [...preFilePlugins, remarkDocumentAssets];
  const remarkBreaks = [...remarkBase, remarkSoftBreaks];
  const remarkUser = [...preFilePlugins, remarkUserInlineTokens, remarkDocumentAssets];
  const remarkUserBreaks = [...remarkUser, remarkSoftBreaks];
  cached = {
    imageRehypePlugins,
    imageRehypePluginsNoRaw,
    remarkBase,
    remarkBreaks,
    remarkUser,
    remarkUserBreaks,
  };
  DERIVED_PLUGIN_CACHE.set(runtime, cached);
  return cached;
}

// Static mode parses children directly. Its unused streaming-block state must
// stay stable, otherwise a text change schedules a second full-document parse.
const NO_STREAMING_BLOCKS: string[] = [];
const staticDocumentBlock = (): string[] => NO_STREAMING_BLOCKS;
// Each streaming block is already partitioned by `streamingDocument.ts`, so
// Streamdown receives a 1-element tuple and skips its `marked.lex` pre-pass.
const singleStreamingBlock = (markdown: string): string[] => [markdown];
const LINK_SAFETY = { enabled: false };
const CONTROLS = { table: false, code: false, mermaid: false };

type StreamdownPluginConfig = NonNullable<ComponentProps<typeof Streamdown>['plugins']>;

const StreamingMarkdownBlock = memo(function StreamingMarkdownBlock({
  raw,
  startOffset,
  endOffset,
  table,
  tableSourceId,
  refDefinitions,
  isMutableStreaming,
  isLiveTail,
  isOpenFence,
  runtime,
  pluginLists,
  cjkPlugin,
  codePlugin,
  mathPlugin,
  remarkPlugins,
  renderers,
}: {
  readonly raw: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly table: StreamingTableState | undefined;
  readonly tableSourceId: string;
  readonly refDefinitions: string;
  readonly isMutableStreaming: boolean;
  readonly isLiveTail: boolean;
  readonly isOpenFence: boolean;
  readonly runtime: LoadedStreamdownRuntime;
  readonly pluginLists: DerivedPluginLists;
  readonly cjkPlugin: StreamdownPluginConfig['cjk'];
  readonly codePlugin: StreamdownPluginConfig['code'];
  readonly mathPlugin: StreamdownPluginConfig['math'];
  readonly remarkPlugins: unknown[];
  readonly renderers: Components;
}) {
  const useVirtualizedTable = table !== undefined && table.rows.length >= VIRTUALIZED_TABLE_ROW_THRESHOLD;
  const normalizedRaw = useMemo(
    () => (useVirtualizedTable ? '' : normalizeMarkdownMath(raw)),
    [raw, useVirtualizedTable],
  );
  const blockPlugins = useMemo<StreamdownPluginConfig>(() => {
    const next: StreamdownPluginConfig = {};
    if (cjkPlugin !== undefined) next.cjk = cjkPlugin;
    if (codePlugin !== undefined) next.code = codePlugin;
    if (mathPlugin !== undefined) next.math = mathPlugin;
    return next;
  }, [cjkPlugin, codePlugin, mathPlugin]);

  const cellRemarkPlugins = useMemo(
    () => (useVirtualizedTable
      ? [
          ...(runtime.cjk?.remarkPluginsBefore ?? []),
          ...remarkPlugins,
          ...(mathPlugin === undefined ? [] : [mathPlugin.remarkPlugin]),
        ]
      : remarkPlugins),
    [useVirtualizedTable, runtime.cjk, remarkPlugins, mathPlugin],
  );
  const cellRehypePluginsRaw = useMemo(
    () => (useVirtualizedTable
      ? [
          ...(pluginLists.imageRehypePlugins as unknown[]),
          ...(mathPlugin === undefined ? [] : [mathPlugin.rehypePlugin]),
        ]
      : pluginLists.imageRehypePlugins),
    [useVirtualizedTable, pluginLists.imageRehypePlugins, mathPlugin],
  );
  const cellRehypePluginsNoRaw = useMemo(
    () => (useVirtualizedTable
      ? [
          ...(pluginLists.imageRehypePluginsNoRaw as unknown[]),
          ...(mathPlugin === undefined ? [] : [mathPlugin.rehypePlugin]),
        ]
      : pluginLists.imageRehypePluginsNoRaw),
    [useVirtualizedTable, pluginLists.imageRehypePluginsNoRaw, mathPlugin],
  );

  if (useVirtualizedTable) {
    return (
      <MarkdownOffsetProvider
        baseOffset={startOffset}
        sourceSpan={endOffset - startOffset}
        normalizedLength={endOffset - startOffset}
      >
        <StreamingTailContext.Provider value={isLiveTail}>
          <TableSourceIdContext.Provider value={tableSourceId}>
            <div className={isMutableStreaming ? 'kiki-md-block kiki-md-block--mutable space-y-0' : 'kiki-md-block space-y-0'}>
              <VirtualizedMarkdownTable
                sourceId={tableSourceId}
                table={table}
                isLiveTail={isLiveTail}
                refDefinitions={refDefinitions}
                runtime={runtime}
                remarkPlugins={cellRemarkPlugins}
                rehypePluginsRaw={cellRehypePluginsRaw}
                rehypePluginsNoRaw={cellRehypePluginsNoRaw}
                renderers={renderers}
              />
            </div>
          </TableSourceIdContext.Provider>
        </StreamingTailContext.Provider>
      </MarkdownOffsetProvider>
    );
  }

  const content = refDefinitions === '' ? normalizedRaw : `${normalizedRaw}\n\n${refDefinitions}`;
  const rehypePlugins = content.includes('<')
    ? pluginLists.imageRehypePlugins
    : pluginLists.imageRehypePluginsNoRaw;

  const streamdownKey = `${mathPlugin === undefined ? '0' : 'm'}:${refDefinitions}`;

  return (
    <MarkdownOffsetProvider
      baseOffset={startOffset}
      sourceSpan={endOffset - startOffset}
      normalizedLength={normalizedRaw.length}
    >
      <StreamingTailContext.Provider value={isLiveTail}>
        <TableSourceIdContext.Provider value={tableSourceId}>
          <StreamingCodeIncompleteContext.Provider value={isOpenFence}>
            <runtime.Streamdown
              key={streamdownKey}
              mode="streaming"
              parseIncompleteMarkdown={isLiveTail}
              parseMarkdownIntoBlocksFn={singleStreamingBlock}
              isAnimating={isLiveTail}
              plugins={blockPlugins}
              remarkPlugins={remarkPlugins as never}
              rehypePlugins={rehypePlugins as never}
              components={renderers}
              // Streamdown's link safety defaults to ON and blocks any href it
              // cannot open, drawing it as a greyed "Blocked URL" chip that is not a
              // link at all. It is a click-time "open this external page?" prompt,
              // not a security boundary: the URI sanitizer already ran (javascript:
              // and data: never survive), and Kiki routes every external click
              // through `openExternalUrl` and every in-app one through the router.
              // Leaving it on also swallowed a bare `127.0.0.1:63474` that a GFM
              // autolink had absorbed a trailing `**` into, so a bold preview URL
              // read as literal markdown next to a broken bold marker. The real
              // boundaries — the sanitizer and our own anchor — stay on.
              linkSafety={LINK_SAFETY}
              // kiki draws its own chrome; streamdown's built-in action rows stay off.
              controls={CONTROLS}
              className={isMutableStreaming ? 'kiki-md-block kiki-md-block--mutable space-y-0' : 'kiki-md-block space-y-0'}
            >
              {content}
            </runtime.Streamdown>
          </StreamingCodeIncompleteContext.Provider>
        </TableSourceIdContext.Provider>
      </StreamingTailContext.Provider>
    </MarkdownOffsetProvider>
  );
});

const ALERT_META: Record<
  GfmAlertKind,
  { readonly icon: IconName; readonly key: 'md.alert.note' | 'md.alert.tip' | 'md.alert.important' | 'md.alert.warning' | 'md.alert.caution' }
> = {
  note: { icon: 'alertInfo', key: 'md.alert.note' },
  tip: { icon: 'think', key: 'md.alert.tip' },
  important: { icon: 'alertImportant', key: 'md.alert.important' },
  warning: { icon: 'warning', key: 'md.alert.warning' },
  caution: { icon: 'alertCaution', key: 'md.alert.caution' },
};

type BlockquoteProps = ComponentProps<'blockquote'> & {
  node?: unknown;
  'data-alert'?: string;
  'data-alert-empty'?: string;
};

function KikiBlockquote({
  children,
  className,
  node: _node,
  'data-alert': rawAlert,
  'data-alert-empty': rawAlertEmpty,
  ...props
}: BlockquoteProps) {
  const { t } = useI18n();
  const isLiveTail = useContext(StreamingTailContext);
  const kind =
    rawAlert !== undefined && rawAlert in ALERT_META
      ? (rawAlert as GfmAlertKind)
      : undefined;

  // Streaming empty-body guard: keep an alert marker with zero body tokens yet
  // as a quiet plain quote until the first body token arrives or streaming settles.
  if (kind === undefined || (rawAlertEmpty === 'true' && isLiveTail)) {
    return (
      <blockquote {...props} className={className}>
        {children}
      </blockquote>
    );
  }

  const meta = ALERT_META[kind];
  return (
    <blockquote
      {...props}
      data-alert={kind}
      className={['kiki-md-alert', className].filter(Boolean).join(' ')}
    >
      <div className="kiki-md-alert-title" data-source-ignore="true">
        <Icon name={meta.icon} size={14} className="shrink-0" />
        <span>{t(meta.key)}</span>
      </div>
      {children}
    </blockquote>
  );
}

const components: Components = {
  pre: KikiMarkdownPre as Components['pre'],
  table: KikiMarkdownTable as Components['table'],
  th: KikiTableHeaderCell as Components['th'],
  td: KikiTableDataCell as Components['td'],
  blockquote: KikiBlockquote as Components['blockquote'],
  span: KikiMarkdownSpan as Components['span'],
  a: MarkdownAnchor as Components['a'],
  img: MarkdownFileImage as Components['img'],
};

export type MarkdownVariant = 'default' | 'user' | 'compact' | 'inline';

export const Markdown = memo(function Markdown({
  text,
  mode,
  streaming,
  variant = 'default',
  preserveLineBreaks,
  userRefs,
  nonInteractiveLinks = false,
  documentDirectory,
  documentPath,
  headingNavigation,
  onHeadingResult,
  preserveEdgeMargins = false,
  annotationTargets,
  sourceBlockId,
}: {
  text: string;
  mode?: 'streaming' | 'static';
  /** Active streaming flag; overrides `mode` while preserving single-root DOM across `true -> false`. */
  streaming?: boolean;
  variant?: MarkdownVariant;
  /** Render single `\n` (`Shift+Enter`) soft breaks inside paragraphs as `<br />`. Defaults to true for `variant="user"`. */
  preserveLineBreaks?: boolean;
  /** Enable user-bubble inline chips (`kiki://agents/...`, `/s/session_...`, `@subagent`) inside Markdown prose. */
  userRefs?: MarkdownUserRefsOptions;
  /** Render links as styled spans (used when Markdown sits inside an interactive `<button>`). */
  nonInteractiveLinks?: boolean;
  documentDirectory?: string;
  documentPath?: string;
  headingNavigation?: import('@kiki/session-core/composer/media').FileReference;
  onHeadingResult?: (found: boolean) => void;
  sourceBlockId?: string;
  /** Streaming-prefix chunks keep their natural first/last block margins so
   * adjacent chunks' margins collapse like a single parse; standalone usage
   * zeroes them (see `.kiki-md--edges` in index.css). */
  preserveEdgeMargins?: boolean;
  /**
   * Timeline annotations anchored to this block's text: the quoted passage is
   * wrapped in a `<mark data-annotation-ref>` (identity-stable array from the
   * transcript — a fresh one each render defeats this memo).
   */
  annotationTargets?: readonly TimelineAnnotation[];
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const instanceId = useId();
  const tableOwnerPrefix = sourceBlockId ?? instanceId;
  const headingResultRef = useRef(onHeadingResult);
  headingResultRef.current = onHeadingResult;
  const effectivePreserveLineBreaks = preserveLineBreaks ?? variant === 'user';
  const enableUserTokens = userRefs !== undefined;
  const explicitStreaming = streaming === true || (streaming === undefined && mode === 'streaming');
  const isStreaming = streaming ?? (mode !== 'static');
  const effectiveMode: 'streaming' | 'static' = isStreaming ? 'streaming' : 'static';
  const wasStreamingRef = useRef(false);
  if (explicitStreaming) {
    wasStreamingRef.current = true;
  }
  const renderedCharsRef = useRef(0);
  const initialStaticRevealedChars = renderedCharsRef.current;
  useEffect(() => {
    renderedCharsRef.current = text.length;
  }, [text.length]);
  useEffect(() => {
    const root = rootRef.current;
    if (root === null || (documentPath === undefined && effectiveMode !== 'static')) return;
    let applied = false;
    let frame = 0;
    const locate = () => {
      const headings = indexMarkdownHeadings(root);
      if (headingNavigation?.heading === undefined || applied) return;
      const target = headings.get(headingNavigation.heading) ?? headings.get(slugifyMarkdownHeading(headingNavigation.heading));
      if (target === undefined && root.querySelector('[aria-busy="true"]') !== null) return;
      headingResultRef.current?.(target !== undefined);
      if (target !== undefined) {
        applied = true;
        frame = requestAnimationFrame(() => { target.scrollIntoView({ block: 'start' }); });
      }
    };
    locate();
    const observer = new MutationObserver(locate);
    observer.observe(root, { childList: true, subtree: true });
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [documentPath, headingNavigation, effectiveMode, text]);
  const pathological = useMemo(() => isPathologicalMarkdown(text), [text]);
  const plainParagraphs = useMemo<readonly string[] | null>(() => {
    if (pathological || wasStreamingRef.current) return null;
    if (isPlainProse(text)) return [text];
    if (!text.includes('\n\n') || text.includes('\r')) return null;
    const parts = text.split(/\n{2,}/);
    if (parts.length < 2) return null;
    for (const part of parts) {
      if (!isPlainProse(part)) return null;
    }
    return parts;
  }, [pathological, text]);
  const plain =
    !pathological &&
    !wasStreamingRef.current &&
    plainParagraphs !== null &&
    findFileReferences(text).length === 0 &&
    !hasBareNetworkHostHint(text) &&
    (!enableUserTokens || !hasUserInlineToken(text));
  if (isStreaming && !plain && !pathological) {
    wasStreamingRef.current = true;
  }
  const useStreamingPipeline = variant !== 'inline' && !plain && !pathological && (isStreaming || wasStreamingRef.current);
  const runtime = useStreamdownRuntime(!plain && !pathological);
  const streamDocRef = useRef<StreamingDocumentState | null>(null);
  const streamDoc = useMemo<StreamingDocumentState | null>(() => {
    if (!useStreamingPipeline || runtime === null) {
      streamDocRef.current = null;
      return null;
    }
    const next = projectStreamingDocument(
      streamDocRef.current,
      text,
      isStreaming,
      runtime.lexMarkdownTokens,
    );
    streamDocRef.current = next;
    return next;
  }, [useStreamingPipeline, text, isStreaming, runtime]);
  const normalizedStaticText = useMemo(
    () => (plain || pathological || useStreamingPipeline ? text : normalizeMarkdownMath(text)),
    [plain, pathological, useStreamingPipeline, text],
  );
  const plugins = useStreamdownPlugins(plain || pathological ? null : (useStreamingPipeline ? text : normalizedStaticText), rootRef);
  const codeThemeRev = useActiveCodeThemeRevision();
  const codeThemeKey = plugins.code === undefined ? '' : `:ct${codeThemeRev}`;
  const variantClass =
    variant === 'user'
      ? ' kiki-md--user'
      : variant === 'compact'
        ? ' kiki-md--compact'
        : variant === 'inline'
          ? ' kiki-md--inline'
          : '';
  const className = `${preserveEdgeMargins ? 'kiki-md kiki-md--edges' : 'kiki-md'}${variantClass}`;
  const sourceVersion = useMemo(
    () => (sourceBlockId === undefined ? undefined : sourceTextVersion(text)),
    [sourceBlockId, text],
  );
  const markSignature = annotationMarkSignature(annotationTargets);
  const annotationTargetsRef = useRef(annotationTargets);
  annotationTargetsRef.current = annotationTargets;
  const domMarksAppliedRef = useRef(false);
  const remountNonceRef = useRef(0);
  const preCommitSelectionRef = useRef<CapturedRootSelection | null>(null);
  if (!plain && !pathological && rootRef.current !== null) {
    preCommitSelectionRef.current = captureRootSelection(rootRef.current);
  } else {
    preCommitSelectionRef.current = null;
  }
  const prevContentIdentityRef = useRef<{
    readonly text: string;
    readonly mode: 'streaming' | 'static';
    readonly documentDirectory: string | undefined;
    readonly documentPath: string | undefined;
    readonly plugins: typeof plugins;
  } | null>(null);
  const prevIdentity = prevContentIdentityRef.current;
  const streamingAppendPreservesFrozenMarks =
    useStreamingPipeline &&
    prevIdentity !== null &&
    prevIdentity.mode === 'streaming' &&
    text.startsWith(prevIdentity.text);
  if (
    prevIdentity !== null &&
    domMarksAppliedRef.current &&
    ((prevIdentity.text !== text && !streamingAppendPreservesFrozenMarks) ||
      (!useStreamingPipeline && prevIdentity.mode !== effectiveMode) ||
      prevIdentity.documentDirectory !== documentDirectory ||
      prevIdentity.documentPath !== documentPath ||
      (!useStreamingPipeline && prevIdentity.plugins !== plugins))
  ) {
    // Remount the inner Streamdown wrapper in one container removeChild so
    // React never reconciles text nodes previously split by DOM marks.
    remountNonceRef.current += 1;
    domMarksAppliedRef.current = false;
  }
  prevContentIdentityRef.current = { text, mode: effectiveMode, documentDirectory, documentPath, plugins };
  const remountNonce = remountNonceRef.current;

  // During active streaming, DOM marks only touch frozen prefix blocks, so tail
  // token appends do not re-run annotation syncing until a block freezes, a
  // reference definition resolves, or streaming settles.
  const annotationSyncTrigger =
    useStreamingPipeline && explicitStreaming
      ? (streamDoc === null
          ? ''
          : `${streamDoc.frozenCount}:${streamDoc.wholeDocument ? 'w' : 'p'}:${streamDoc.refDefMap.size}`)
      : text;
  const selectionCommitTrigger =
    useStreamingPipeline && streamDoc !== null
      ? `${streamDoc.wholeDocument ? 'w' : 'p'}:${streamDoc.refDefMap.size}:${explicitStreaming ? 's' : 'f'}:${streamDoc.blocks.length}`
      : `${effectiveMode}:${remountNonce}`;

  useLayoutEffect(() => {
    const root = rootRef.current;
    const fallbackSelection = preCommitSelectionRef.current;
    preCommitSelectionRef.current = null;
    if (plain || pathological || root === null) return;
    if (markSignature === '' && !domMarksAppliedRef.current) {
      if (fallbackSelection !== null) {
        restoreRootSelectionIfDisrupted(root, fallbackSelection);
      }
      return;
    }
    const skipMutableStreaming = useStreamingPipeline && explicitStreaming;
    let observer: MutationObserver | null = null;
    const apply = (preCommit?: CapturedRootSelection | null) => {
      observer?.disconnect();
      domMarksAppliedRef.current = syncDomAnnotationMarks(root, annotationTargetsRef.current, {
        skipMutableStreaming,
        fallbackSelection: preCommit,
      });
      if (observer !== null) {
        observer.takeRecords();
        observer.observe(root, { childList: true, subtree: true });
      }
    };
    if (markSignature !== '') {
      observer = new MutationObserver((records) => {
        const affectsProse = records.some((record) => {
          const target = record.target.nodeType === 1 ? record.target as Element : record.target.parentElement;
          if (target === null) return true;
          if (skipMutableStreaming && target.closest('.kiki-md-block--mutable') !== null) return false;
          return target.closest('button, [data-source-ignore], .kiki-cb-tools, [data-streamdown="code-block-header"]') === null;
        });
        if (affectsProse) apply(null);
      });
    }
    apply(fallbackSelection);
    return () => {
      observer?.disconnect();
      unregisterMarkedRoot(root);
    };
  }, [markSignature, plain, pathological, useStreamingPipeline, explicitStreaming, remountNonce, annotationSyncTrigger, selectionCommitTrigger, effectiveMode, documentDirectory, documentPath, plugins, runtime]);

  // Streamdown's memo omits components, and its MarkdownParagraph/Li/Heading
  // wrappers memoize solely on AST node (line, column) bounds (ignoring offsets
  // and children). Static documents key on `plugins.math` so inline `$...$`
  // renders `.katex` right away and on `staticTextVersion` so in-place edits
  // or middle-part hydration that preserve start/end line+column bounds never
  // freeze stale preview text; streaming documents scope math keys per block.
  const staticTextVersion = useMemo(
    () => (plain || pathological || useStreamingPipeline ? '' : sourceTextVersion(normalizedStaticText)),
    [plain, pathological, useStreamingPipeline, normalizedStaticText],
  );
  const staticDocumentKey = `${remountNonce}:${plugins.math === undefined ? '0' : 'm'}${codeThemeKey}:${documentDirectory ?? ''}:${documentPath ?? ''}:${nonInteractiveLinks ? 'ni' : ''}:${variant === 'inline' ? 'in' : ''}`;
  const staticRenderKey = `${remountNonce}:${staticTextVersion}:${plugins.math === undefined ? '0' : 'm'}${codeThemeKey}:${documentDirectory ?? ''}:${documentPath ?? ''}:${nonInteractiveLinks ? 'ni' : ''}:${variant === 'inline' ? 'in' : ''}`;
  const streamingRenderKey = `${remountNonce}${codeThemeKey}:${documentDirectory ?? ''}:${documentPath ?? ''}:${nonInteractiveLinks ? 'ni' : ''}:${effectivePreserveLineBreaks ? 'br' : ''}:${enableUserTokens ? 'ut' : ''}`;
  const renderers = useMemo<Components>(() => {
    const next: Components = {
      ...components,
      a: (props) => (
        <MarkdownAnchor
          {...props}
          documentDirectory={documentDirectory}
          documentPath={documentPath}
          rootRef={rootRef}
          nonInteractiveLinks={nonInteractiveLinks}
        />
      ),
    };
    if (documentDirectory !== undefined) {
      next.img = (props) => <MarkdownFileImage {...props} documentDirectory={documentDirectory} />;
    }
    if (variant === 'inline') {
      const BlockAsSpan = ({ children }: { children?: ReactNode }) => <span className="block">{children}</span>;
      next.p = BlockAsSpan;
      next.div = BlockAsSpan;
      next.blockquote = BlockAsSpan;
      next.ul = BlockAsSpan;
      next.ol = BlockAsSpan;
      next.li = BlockAsSpan;
      next.h1 = BlockAsSpan;
      next.h2 = BlockAsSpan;
      next.h3 = BlockAsSpan;
      next.h4 = BlockAsSpan;
      next.h5 = BlockAsSpan;
      next.h6 = BlockAsSpan;
      next.pre = ({ children }: { children?: ReactNode }) => <code className="font-mono">{children}</code>;
    }
    return next;
  }, [documentDirectory, documentPath, nonInteractiveLinks, variant]);
  if (plain && plainParagraphs !== null) {
    if (variant === 'inline') {
      return (
        <span className={className} data-source-block-id={sourceBlockId} data-source-version={sourceVersion}>
          {plainParagraphs.map((paragraph, index) => (
            <span key={index} className={plainParagraphs.length > 1 ? 'block' : undefined}>
              {annotationTargets === undefined || annotationTargets.length === 0
                ? paragraph
                : projectTextWithAnnotationMarks(paragraph, annotationTargets)}
            </span>
          ))}
        </span>
      );
    }
    return (
      <div ref={rootRef} className={className} data-source-block-id={sourceBlockId} data-source-version={sourceVersion}>
        {plainParagraphs.map((paragraph, index) => (
          <p key={index}>
            {annotationTargets === undefined || annotationTargets.length === 0
              ? paragraph
              : projectTextWithAnnotationMarks(paragraph, annotationTargets)}
          </p>
        ))}
      </div>
    );
  }
  if (pathological) {
    if (variant === 'inline') {
      return (
        <span className={className} data-markdown-fallback="pathological" data-source-block-id={sourceBlockId} data-source-version={sourceVersion}>
          {text}
        </span>
      );
    }
    return (
      <div ref={rootRef} className={className} data-markdown-fallback="pathological" data-source-block-id={sourceBlockId} data-source-version={sourceVersion}>
        <pre className="whitespace-pre-wrap break-words font-sans text-[inherit] leading-relaxed">{text}</pre>
      </div>
    );
  }
  if (runtime === null) {
    if (variant === 'inline') {
      return (
        <span className={className} data-source-block-id={sourceBlockId} data-source-version={sourceVersion}>
          {text}
        </span>
      );
    }
    return (
      <div ref={rootRef} className={className} data-source-block-id={sourceBlockId} data-source-version={sourceVersion}>
        {text.split(/\n{2,}/).map((part, index) => (
          <p key={index} className="whitespace-pre-wrap break-words">{part}</p>
        ))}
      </div>
    );
  }
  const pluginLists = getDerivedPluginLists(runtime);
  const remarkPlugins = (
    enableUserTokens
      ? (effectivePreserveLineBreaks ? pluginLists.remarkUserBreaks : pluginLists.remarkUser)
      : (effectivePreserveLineBreaks ? pluginLists.remarkBreaks : pluginLists.remarkBase)
  );
  const staticRehypePlugins = (normalizedStaticText.includes('<') ? pluginLists.imageRehypePlugins : pluginLists.imageRehypePluginsNoRaw) as never;
  const inlineRemarkPlugins = [
    ...(runtime.cjk?.remarkPluginsBefore ?? []),
    ...remarkPlugins,
    ...(plugins.math === undefined ? [] : [plugins.math.remarkPlugin]),
  ];
  const inlineRehypePlugins = [
    ...(staticRehypePlugins as unknown[]),
    ...(plugins.math === undefined ? [] : [plugins.math.rehypePlugin]),
  ];
  let rendered: ReactNode;
  if (variant === 'inline') {
    rendered = (
      <runtime.Block
        key={staticRenderKey}
        content={normalizedStaticText}
        index={0}
        isIncomplete={false}
        shouldParseIncompleteMarkdown={false}
        shouldNormalizeHtmlIndentation={false}
        remarkPlugins={inlineRemarkPlugins as never}
        rehypePlugins={inlineRehypePlugins as never}
        components={renderers}
      />
    );
  } else if (useStreamingPipeline && streamDoc !== null) {
    const visibleBlocks = streamDoc.blocks.filter((block) => block.raw.trim() !== '');
    rendered = (
      <div key={streamingRenderKey} className="kiki-md-blocks">
        {visibleBlocks.map((block, index) => {
          const isTail = !block.frozen && index === visibleBlocks.length - 1;
          const isMutableStreaming = explicitStreaming && !block.frozen;
          const isLiveTail = isStreaming && isTail;
          const isOpenFence = isLiveTail && block.openFence !== undefined;
          return (
            <StreamingMarkdownBlock
              key={block.key}
              raw={block.raw}
              startOffset={block.startOffset}
              endOffset={block.endOffset}
              table={block.table}
              tableSourceId={`${tableOwnerPrefix}:table:${block.startOffset}`}
              refDefinitions={resolveBlockRefDefinitions(block, streamDoc.refDefMap)}
              isMutableStreaming={isMutableStreaming}
              isLiveTail={isLiveTail}
              isOpenFence={isOpenFence}
              runtime={runtime}
              pluginLists={pluginLists}
              cjkPlugin={plugins.cjk}
              codePlugin={block.hasCode ? plugins.code : undefined}
              mathPlugin={block.hasMath ? plugins.math : undefined}
              remarkPlugins={remarkPlugins}
              renderers={renderers}
            />
          );
        })}
      </div>
    );
  } else {
    rendered = (
      <StaticDocument
        key={staticDocumentKey}
        tableOwnerPrefix={tableOwnerPrefix}
        initialRevealedChars={initialStaticRevealedChars}
        rehypePluginsRaw={pluginLists.imageRehypePlugins}
        rehypePluginsNoRaw={pluginLists.imageRehypePluginsNoRaw}
        mode="static"
        parseIncompleteMarkdown={false}
        parseMarkdownIntoBlocksFn={staticDocumentBlock}
        plugins={plugins}
        remarkPlugins={remarkPlugins as never}
        rehypePlugins={staticRehypePlugins}
        components={renderers}
        linkSafety={LINK_SAFETY}
        controls={CONTROLS}
      >
        {normalizedStaticText}
      </StaticDocument>
    );
  }
  const body = userRefs === undefined
    ? rendered
    : <MarkdownUserRefsProvider text={text} options={userRefs}>{rendered}</MarkdownUserRefsProvider>;
  const errorFallback = variant === 'inline'
    ? <span data-markdown-fallback="error">{text}</span>
    : <pre data-markdown-fallback="error" className="whitespace-pre-wrap break-words font-sans text-[inherit] leading-relaxed">{text}</pre>;
  const guardedBody = (
    <RenderErrorBoundary resetKey={text} scope="markdown" fallback={errorFallback}>
      {body}
    </RenderErrorBoundary>
  );
  if (variant === 'inline') {
    return (
      <span className={className} data-source-block-id={sourceBlockId} data-source-version={sourceVersion}>
        {guardedBody}
      </span>
    );
  }
  return (
    <div ref={rootRef} className={className} data-source-block-id={sourceBlockId} data-source-version={sourceVersion}>
      {guardedBody}
    </div>
  );
});
