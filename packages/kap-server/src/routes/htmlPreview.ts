import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { IHostFileSystem, type Scope } from '@kiki/agent-core-v2';
import type { TranscriptService } from '../services/transcript/transcriptService';
import { openSessionMedia, resolveTrustedSessionAttachmentHostSource } from './sessionMedia';
import { peerAudience } from '../services/connections/audience';
import { buildEtag, guessMime } from '@kiki/agent-core-v2/_base/utils/fileMeta';
import { findGitWorkTree } from '@kiki/agent-core-v2/app/git/workTree';
import { isSensitiveFile } from '@kiki/agent-core-v2/tool/path-access';
import { HTML_PREVIEW_SANDBOX, htmlPreviewRequestSchema, htmlPreviewResponseSchema, type HtmlPreviewNetworkMode, type HtmlPreviewResponse } from '@kiki/protocol';
import { z } from 'zod';
import { errEnvelope, okEnvelope } from '../envelope';
import { parseRangeHeader, pickHeader } from '../lib/httpRange';
import { AdmissionError } from '../services/connections/admission';
import type { RemoteConnectionManager } from '../services/connections/manager';
import { readBoundedJsonBody } from '@kiki/klient/transports/http/bounded-body';
import { stripPort } from '../middleware/hostnames';
import { isLoopbackPreviewClient } from '../lib/previewLocalClient';
import { withReplyCloseSignal } from '../procedures/requestSignal';
import { webPrincipal, type WebAccess } from '../services/webAccess';

const PREVIEW_LOCAL_RESOURCE_CSP = "default-src 'none'; connect-src 'self' data: blob:; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data: blob:; style-src 'self' 'unsafe-inline' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:; worker-src 'self' blob: data:; frame-src 'self' blob: data:; form-action 'none'; base-uri 'self'; object-src 'none'";
const PREVIEW_EXTERNAL_RESOURCE_CSP = "default-src 'none'; connect-src 'self' https: http: wss: ws: data: blob:; img-src 'self' https: http: data: blob:; media-src 'self' https: http: data: blob:; font-src 'self' https: http: data: blob:; style-src 'self' https: http: 'unsafe-inline' data: blob:; script-src 'self' https: http: 'unsafe-inline' 'unsafe-eval' blob: data:; worker-src 'self' blob: data:; frame-src 'self' https: http: blob: data:; form-action 'none'; base-uri 'self'; object-src 'none'";
export const HTML_PREVIEW_CSP = `sandbox ${HTML_PREVIEW_SANDBOX}; ${PREVIEW_LOCAL_RESOURCE_CSP}`;
export const HTML_PREVIEW_OPAQUE_CSP = `sandbox ${HTML_PREVIEW_SANDBOX.replace(' allow-same-origin', '')}; ${PREVIEW_LOCAL_RESOURCE_CSP}`;
export const HTML_PREVIEW_EXTERNAL_CSP = `sandbox ${HTML_PREVIEW_SANDBOX}; ${PREVIEW_EXTERNAL_RESOURCE_CSP}`;
export const HTML_PREVIEW_EXTERNAL_OPAQUE_CSP = `sandbox ${HTML_PREVIEW_SANDBOX.replace(' allow-same-origin', '')}; ${PREVIEW_EXTERNAL_RESOURCE_CSP}`;
const MAX_SHIM_HTML_BYTES = 16 * 1024 * 1024;
const MAX_DEPENDENCY_SCAN_BYTES = 2 * 1024 * 1024;
const PREVIEW_LINK_SHIM_CORE =
  'addEventListener("click",e=>{if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;let a=null;const p=typeof e.composedPath==="function"?e.composedPath():[];for(let i=0;i<p.length;i++){const n=p[i];if(n&&typeof n.tagName==="string"&&n.tagName.toLowerCase()==="a"){a=n;break}}if(!a||typeof a.hasAttribute==="function"&&a.hasAttribute("download"))return;const h=typeof a.getAttribute==="function"?a.getAttribute("href")||a.getAttribute("xlink:href"):null;if(!h)return;const s=h.trim();if(!s||/^javascript:/i.test(s))return;const t=(a.getAttribute("target")||document.querySelector("base[target]")?.getAttribute("target")||"").trim().toLowerCase();if(s.startsWith("#")){if(t==="_top"||t==="_parent"||!a.hasAttribute("target")&&t==="_blank"){e.preventDefault();if(location.hash===s){try{document.getElementById(decodeURIComponent(s.slice(1)))?.scrollIntoView()}catch{}}else location.hash=s}return}let u;try{u=new URL(s,document.baseURI)}catch{return}if(u.origin===location.origin&&u.pathname.startsWith("/html-preview/")){if(t==="_top"||t==="_parent"){e.preventDefault();location.assign(u.href)}return}if(u.protocol==="http:"||u.protocol==="https:"||u.protocol==="mailto:"){e.preventDefault();const w=open(u.href,"_blank","noopener,noreferrer");if(w)try{w.opener=null}catch{}}});let bc=0,bl=0;const bs=new Set(),rp=(u,d)=>{if(!/^https?:\\/\\//i.test(u))return;const k=d+"|"+u;if(bs.has(k)||bc>=16)return;const now=Date.now();if(now-bl<50&&bc>0)return;bs.add(k);bc++;bl=now;try{parent.postMessage({type:"kiki:html-preview-csp-blocked",blockedUri:u,directive:d},"*")}catch{}};addEventListener("securitypolicyviolation",e=>{rp(typeof e.blockedURI==="string"?e.blockedURI:"",typeof e.effectiveDirective==="string"?e.effectiveDirective:"")});';
const PREVIEW_LOCAL_BLOCKED_SCAN =
  'if(typeof document.querySelectorAll==="function"){const nr=/^(?:canonical|author|help|license|alternate|search|next|prev|preconnect|dns-prefetch)$/i;for(const el of document.querySelectorAll("script[src],link[href],img[src],iframe[src],video[src],audio[src],source[src]")){const tg=(el.tagName||"").toLowerCase();if(tg==="link"){const r=(el.getAttribute("rel")||"").trim();if(r&&r.split(/\\s+/).every(x=>nr.test(x)))continue}const raw=el.getAttribute(tg==="link"?"href":"src");if(!raw)continue;try{const u=new URL(raw.trim(),document.baseURI);if((u.protocol==="http:"||u.protocol==="https:")&&u.origin!==location.origin){rp(u.href,tg==="script"?"script-src":tg==="link"?"style-src":tg==="img"?"img-src":tg==="iframe"?"frame-src":"media-src")}}catch{}}}';
const PREVIEW_LINK_SHIM_LOCAL = Buffer.from(`<script>(()=>{${PREVIEW_LINK_SHIM_CORE}${PREVIEW_LOCAL_BLOCKED_SCAN}})()</script>`, 'utf8');
const PREVIEW_LINK_SHIM_EXTERNAL = Buffer.from(`<script>(()=>{${PREVIEW_LINK_SHIM_CORE}})()</script>`, 'utf8');
const TTL = 30 * 60 * 1000;
const resourceOptions = { config: { htmlPreviewResource: true } };
interface SessionHtmlResource { bytes: Buffer; mime: string; entryPath: string }
interface LocalPreview { root: string; fileOnly?: string; sessionHtml?: SessionHtmlResource; excludedRoots: readonly string[]; expiresAt: number; allowExternal: boolean; networkMode: HtmlPreviewNetworkMode; ownerGrantId?: string }
interface RemotePreview { connectionId: string; remoteId: string; expiresAt: number; allowExternal: boolean; dispose(): void }
interface HtmlPreviewOptions {
  readonly allowAutomaticRoot?: boolean;
  readonly registeredRoots?: () => Promise<readonly string[]>;
  readonly privateHomes?: readonly string[];
  readonly web?: WebAccess;
  readonly transcriptService?: TranscriptService;
}

const NON_SUBRESOURCE_LINK_RELS = new Set(['canonical', 'author', 'help', 'license', 'alternate', 'search', 'next', 'prev', 'preconnect', 'dns-prefetch']);

function classifyResourceRef(rawRef: string): 'external' | 'local' | 'ignore' {
  const value = rawRef.trim();
  if (value === '' || value.startsWith('#')) return 'ignore';
  if (/^(?:https?:)?\/\//iu.test(value)) return 'external';
  if (/^(?:data|blob|javascript|mailto|tel|about|cid|urn):/iu.test(value)) return 'ignore';
  return 'local';
}

function classifyScriptSpecifier(rawRef: string): 'external' | 'local' | 'ignore' {
  const value = rawRef.trim();
  if (/^(?:https?:)?\/\//iu.test(value)) return 'external';
  if (value.startsWith('./') || value.startsWith('../') || value.startsWith('/')) return 'local';
  return 'ignore';
}

function extractHtmlAttribute(attrs: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`, 'iu');
  const match = re.exec(attrs);
  return match === null ? undefined : (match[1] ?? match[2] ?? match[3] ?? '');
}

/** Inspect bounded HTML entry bytes to distinguish standalone web-CDN documents from multi-file local-tree documents. */
export function classifyHtmlDependencies(bytes: Buffer): { readonly hasExternal: boolean; readonly hasLocalRelative: boolean } {
  if (bytes.byteLength === 0) return { hasExternal: false, hasLocalRelative: false };
  if (bytes.byteLength >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) {
    return { hasExternal: false, hasLocalRelative: false };
  }
  const text = (bytes.byteLength > MAX_DEPENDENCY_SCAN_BYTES ? bytes.subarray(0, MAX_DEPENDENCY_SCAN_BYTES) : bytes)
    .toString('utf8')
    .replaceAll(/<!--[\s\S]*?-->/gu, '');
  let hasExternal = false;
  let hasLocalRelative = false;
  const record = (kind: 'external' | 'local' | 'ignore'): void => {
    if (kind === 'external') hasExternal = true;
    else if (kind === 'local') hasLocalRelative = true;
  };
  const scanCss = (css: string): void => {
    for (const match of css.matchAll(/@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^"'\s);]+))/giu)) {
      record(classifyResourceRef(match[1] ?? match[2] ?? match[3] ?? ''));
    }
    for (const match of css.matchAll(/url\(\s*(?:"([^"]+)"|'([^']+)'|([^"'\s)]+))\s*\)/giu)) {
      record(classifyResourceRef(match[1] ?? match[2] ?? match[3] ?? ''));
    }
  };
  for (const match of text.matchAll(/<(script|img|video|audio|source|iframe|embed|track|object)\b([^>]*)>/giu)) {
    const attrs = match[2] ?? '';
    for (const attr of ['src', 'poster', 'data']) {
      const val = extractHtmlAttribute(attrs, attr);
      if (val !== undefined) record(classifyResourceRef(val));
    }
    const srcset = extractHtmlAttribute(attrs, 'srcset');
    if (srcset !== undefined) {
      for (const candidate of srcset.split(',')) {
        const token = candidate.trim().split(/\s+/u, 1)[0] ?? '';
        if (token !== '') record(classifyResourceRef(token));
      }
    }
  }
  for (const match of text.matchAll(/<(image|use)\b([^>]*)>/giu)) {
    const attrs = match[2] ?? '';
    for (const attr of ['href', 'xlink:href']) {
      const val = extractHtmlAttribute(attrs, attr);
      if (val !== undefined) record(classifyResourceRef(val));
    }
  }
  for (const match of text.matchAll(/<link\b([^>]*)>/giu)) {
    const attrs = match[1] ?? '';
    const rel = (extractHtmlAttribute(attrs, 'rel') ?? '').trim().toLowerCase();
    if (rel !== '' && rel.split(/\s+/u).every((part) => NON_SUBRESOURCE_LINK_RELS.has(part))) continue;
    const href = extractHtmlAttribute(attrs, 'href');
    if (href !== undefined) record(classifyResourceRef(href));
  }
  for (const match of text.matchAll(/<a\b([^>]*)>/giu)) {
    const attrs = match[1] ?? '';
    const href = extractHtmlAttribute(attrs, 'href');
    if (href !== undefined && classifyResourceRef(href) === 'local') hasLocalRelative = true;
  }
  for (const match of text.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/giu)) {
    scanCss(match[1] ?? '');
  }
  for (const match of text.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/giu)) {
    scanCss(match[1] ?? match[2] ?? '');
  }
  for (const match of text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/giu)) {
    const body = match[1] ?? '';
    for (const m of body.matchAll(/\b(?:import|export)\b[^;\n]*?\bfrom\s*["']([^"']+)["']/gu)) {
      record(classifyScriptSpecifier(m[1] ?? ''));
    }
    for (const m of body.matchAll(/\bimport\s*(?:\(\s*)?["']([^"']+)["']/gu)) {
      record(classifyScriptSpecifier(m[1] ?? ''));
    }
    for (const m of body.matchAll(/\bfetch\s*\(\s*["']([^"']+)["']/gu)) {
      record(classifyResourceRef(m[1] ?? ''));
    }
  }
  return { hasExternal, hasLocalRelative };
}

async function readBoundedFilePrefix(filePath: string, maxBytes: number): Promise<Buffer | null> {
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const stream = createReadStream(filePath, { start: 0, end: maxBytes - 1 });
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      chunks.push(buf);
      total += buf.byteLength;
      if (total >= maxBytes) break;
    }
    return Buffer.concat(chunks);
  } catch {
    return null;
  }
}

function resolveNetworkMode(allowExternalInput: boolean | undefined, bytes: Buffer | null): { readonly networkMode: HtmlPreviewNetworkMode; readonly allowExternal: boolean } {
  if (allowExternalInput === true) {
    return { networkMode: 'trusted-hybrid', allowExternal: true };
  }
  if (allowExternalInput === false) {
    return { networkMode: 'local-tree', allowExternal: false };
  }
  if (bytes !== null) {
    const deps = classifyHtmlDependencies(bytes);
    if (deps.hasExternal && !deps.hasLocalRelative) {
      return { networkMode: 'standalone-web', allowExternal: true };
    }
  }
  return { networkMode: 'local-tree', allowExternal: false };
}

async function nearestProjectRoot(fs: IHostFileSystem, directory: string, registeredRoots: Promise<readonly string[]> | undefined): Promise<string> {
  const [git, registered] = await Promise.all([findGitWorkTree(fs, directory), registeredRoots]);
  const candidates = [...(registered ?? []), git?.root].filter((root): root is string => root !== undefined && isAbsolute(root));
  for (let current = directory; dirname(current) !== current; current = dirname(current)) {
    if (candidates.some((root) => relative(current, root) === '')) return current;
    const manifest = await fs.stat(join(current, '.assay', 'manifest.json')).catch(() => undefined);
    if (manifest?.isFile === true) return current;
  }
  return directory;
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
function resourcePath(value: string): string {
  if (value.includes('\\') || value.includes('\0') || value.startsWith('/') || value.split('/').some((part) => part === '..' || part === '.' || part.includes(':'))) throw new AdmissionError(403, 'preview_path_outside_root');
  return value;
}
function requirePreviewFile(path: string): void {
  if (path.split(/[\\/]/u).some((part) => part.toLowerCase() === '.git') || isSensitiveFile(path)) throw new AdmissionError(403, 'preview_resource_forbidden');
}
function previewUrl(id: string, path: string): string { return `/html-preview/${id}/${path.split('/').map(encodeURIComponent).join('/')}`; }
function mime(path: string): string {
  const extra: Record<string, string> = { '.htm': 'text/html', '.xhtml': 'application/xhtml+xml', '.mjs': 'text/javascript', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf', '.wasm': 'application/wasm' };
  return extra[extname(path).toLowerCase()] ?? guessMime(path, true);
}
function security(reply: FastifyReply, independent = false, allowExternal = false): void {
  const csp = allowExternal
    ? (independent ? HTML_PREVIEW_EXTERNAL_CSP : HTML_PREVIEW_EXTERNAL_OPAQUE_CSP)
    : (independent ? HTML_PREVIEW_CSP : HTML_PREVIEW_OPAQUE_CSP);
  reply.header('content-security-policy', csp).header('referrer-policy', 'no-referrer').header('x-content-type-options', 'nosniff')
    .header('x-dns-prefetch-control', 'off').header('cache-control', 'no-store');
}
function sendError(error: unknown, reply: FastifyReply): unknown {
  let status: number; let message: string;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (error instanceof AdmissionError) { status = error.status; message = error.reason; }
  else if (error instanceof z.ZodError) { status = 400; message = 'invalid_html_preview_request'; }
  else if (code === 'ENOENT' || code === 'ENOTDIR' || String(code).includes('not_found')) { status = 404; message = 'preview_resource_not_found'; }
  else if (code === 'EACCES' || code === 'EPERM' || String(code).includes('permission_denied')) { status = 403; message = 'preview_resource_forbidden'; }
  else throw error;
  return reply.code(status).type('application/json').send(errEnvelope(status === 400 ? 40001 : status === 404 ? 40409 : 40301, message, reply.request.id));
}
function requireLocalClient(req: FastifyRequest): void {
  if (!isLoopbackPreviewClient(req)) throw new AdmissionError(403, 'html_preview_document_origin_requires_local_connection');
}
function requireLocalDocumentClient(req: FastifyRequest, previewId: string): void {
  if (isLoopbackPreviewClient(req)) return;
  const host = stripPort(req.headers.host ?? '');
  if (['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip) && host === `${previewId.slice(0, 32)}.kiki-document.localhost`) return;
  throw new AdmissionError(403, 'html_preview_document_origin_requires_local_connection');
}
function isDocumentNavigation(req: FastifyRequest): boolean {
  return req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate' && req.headers.range === undefined;
}
function injectPreviewLinkShim(bytes: Buffer, allowExternal = false): Buffer {
  if (bytes.byteLength >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) return bytes;
  const shim = allowExternal ? PREVIEW_LINK_SHIM_EXTERNAL : PREVIEW_LINK_SHIM_LOCAL;
  const ascii = bytes.toString('latin1').toLowerCase();
  let index = ascii.lastIndexOf('</body>');
  if (index < 0) index = ascii.lastIndexOf('</html>');
  if (index < 0) return Buffer.concat([bytes, shim]);
  return Buffer.concat([bytes.subarray(0, index), shim, bytes.subarray(index)]);
}

export function registerHtmlPreviewRoutes(app: FastifyInstance, core: Scope, manager: RemoteConnectionManager, options: HtmlPreviewOptions = {}): void {
  const allowAutomaticRoot = options.allowAutomaticRoot !== false;
  const local = new Map<string, LocalPreview>();
  const remote = new Map<string, RemotePreview>();
  const active = new Map<string, Set<() => void>>();
  const documents = new Map<string, FastifyInstance>();
  const closing = new Set<Promise<void>>();
  const hostFs = core.accessor.get(IHostFileSystem);
  const privateHomes = Promise.all((options.privateHomes ?? []).map((home) => hostFs.realpath(home).catch(() => resolve(home))));
  const gitControlRoots = async (directory: string): Promise<readonly string[]> => {
    const git = await findGitWorkTree(hostFs, directory);
    if (git === null) return [];
    const common = (await hostFs.readText(join(git.controlDirPath, 'commondir')).catch((error: unknown) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'os.fs.not_found' || code === 'os.fs.not_directory') return '';
      throw error;
    })).trim();
    const paths = common === '' ? [git.dotGitPath, git.controlDirPath] : [git.dotGitPath, git.controlDirPath, resolve(git.controlDirPath, common)];
    return Promise.all(paths.map((path) => hostFs.realpath(path).catch(() => resolve(path))));
  };
  const release = (id: string): void => {
    const entry = remote.get(id);
    local.delete(id); remote.delete(id); entry?.dispose();
    for (const stop of active.get(id) ?? []) stop();
    active.delete(id);
    const document = documents.get(id); documents.delete(id);
    if (document !== undefined) {
      const done = document.close().finally(() => closing.delete(done));
      closing.add(done);
    }
  };
  const track = (id: string, stop: () => void): (() => void) => {
    const set = active.get(id) ?? new Set(); set.add(stop); active.set(id, set);
    return () => { set.delete(stop); if (set.size === 0) active.delete(id); };
  };
  const sweep = () => {
    for (const [id, entry] of [...local, ...remote]) if (entry.expiresAt <= Date.now()) release(id);
  };
  const timer = setInterval(() => {
    sweep();
    for (const [id, entry] of remote) {
      try { manager.resolveTransport(entry.connectionId); } catch { release(id); }
    }
  }, 30_000);
  timer.unref();
  const reserve = () => { sweep(); if (local.size + remote.size >= 128) throw new AdmissionError(429, 'too_many_html_previews'); };
  const entryOf = (id: string): LocalPreview => {
    sweep(); const entry = local.get(id); if (entry === undefined) throw new AdmissionError(404, 'html_preview_expired'); return entry;
  };
  const open = async (body: unknown, signal?: AbortSignal, ownerGrantId?: string): Promise<HtmlPreviewResponse> => {
    reserve();
    const input = htmlPreviewRequestSchema.parse(body);
    if (input.session_id !== undefined || input.file_id !== undefined) {
      if (input.session_id === undefined || input.file_id === undefined) {
        throw new AdmissionError(400, 'preview_path_and_root_must_be_absolute');
      }
      const opened = await openSessionMedia(core, input.session_id, input.file_id, options.transcriptService, signal);
      try {
        signal?.throwIfAborted();
        if (!opened.sessionExists || opened.file === undefined) {
          throw new AdmissionError(404, 'preview_resource_not_found');
        }
        const rawName = (input.name ?? opened.file.name ?? 'index.html').replaceAll(/[\\/]/gu, '_').trim();
        let entryPath = /\.(html?|xhtml)$/iu.test(rawName) ? rawName : `${rawName || 'index'}.html`;
        const chunks: Uint8Array[] = [];
        let total = 0;
        for await (const chunk of opened.file.stream()) {
          signal?.throwIfAborted();
          total += chunk.byteLength;
          if (total > 16 * 1024 * 1024) throw new AdmissionError(400, 'html_document_required');
          chunks.push(chunk);
        }
        const bytes = Buffer.concat(chunks);
        const resolvedMime = /\.xhtml$/iu.test(entryPath) || opened.file.mediaType === 'application/xhtml+xml' ? 'application/xhtml+xml' : 'text/html';
        let root = '';
        let fileOnly: string | undefined;
        let excludedRoots: readonly string[] = [];
        const trustedSource = await resolveTrustedSessionAttachmentHostSource(
          core,
          input.session_id,
          input.file_id,
          options.transcriptService,
          signal,
          input.source_id,
        );
        if (trustedSource !== undefined && isAbsolute(trustedSource.path)) {
          requirePreviewFile(trustedSource.path);
          const peerWorkspaceOnly = ownerGrantId !== undefined;
          const explicitRoot = peerWorkspaceOnly || !allowAutomaticRoot ? trustedSource.workspaceRoot : undefined;
          if (((!peerWorkspaceOnly && allowAutomaticRoot) || explicitRoot !== undefined) && (explicitRoot === undefined || (isAbsolute(explicitRoot) && inside(resolve(explicitRoot), resolve(trustedSource.path))))) {
            const sourceReal = await hostFs.realpath(trustedSource.path).catch(() => undefined);
            const dirReal = sourceReal !== undefined ? dirname(sourceReal) : await hostFs.realpath(dirname(trustedSource.path)).catch(() => undefined);
            if (dirReal !== undefined) {
              const targetFile = sourceReal ?? join(dirReal, entryPath);
              let candidateRoot = dirReal;
              let rootValid = true;
              if (explicitRoot !== undefined) {
                const resolvedExplicit = await hostFs.realpath(explicitRoot).catch(() => undefined);
                if (resolvedExplicit === undefined || resolvedExplicit === parse(resolvedExplicit).root || !inside(resolvedExplicit, targetFile) || relative(resolvedExplicit, targetFile) === '') {
                  rootValid = false;
                } else {
                  candidateRoot = resolvedExplicit;
                }
              }
              if (rootValid) {
                requirePreviewFile(targetFile);
                const controls = await gitControlRoots(dirname(targetFile));
                if (controls.some((control) => inside(control, targetFile))) throw new AdmissionError(403, 'preview_resource_forbidden');
                const homes = await privateHomes;
                const documentHome = homes.find((home) => inside(home, targetFile));
                if (explicitRoot === undefined && documentHome === undefined && dirname(candidateRoot) !== candidateRoot) {
                  const hint = trustedSource.workspaceRoot;
                  const workspaceRoot = hint !== undefined && isAbsolute(hint) && (inside(hint, candidateRoot) || inside(hint, trustedSource.path))
                    ? await hostFs.realpath(hint).catch(() => undefined)
                    : undefined;
                  if (workspaceRoot !== undefined && workspaceRoot !== parse(workspaceRoot).root && inside(workspaceRoot, candidateRoot)) candidateRoot = workspaceRoot;
                  else candidateRoot = await nearestProjectRoot(hostFs, candidateRoot, options.registeredRoots?.().catch((error: unknown) => {
                    app.log.warn({ err: error }, 'HTML preview could not read registered workspace roots');
                    return [];
                  }));
                }
                const relEntry = explicitRoot === undefined
                  ? relative(candidateRoot, targetFile)
                  : relative(resolve(explicitRoot), resolve(trustedSource.path));
                if (relEntry !== '' && !relEntry.startsWith('..') && !isAbsolute(relEntry)) {
                  entryPath = relEntry.split(sep).join('/');
                  root = candidateRoot;
                  fileOnly = documentHome !== undefined || candidateRoot === parse(candidateRoot).root ? targetFile : undefined;
                  excludedRoots = fileOnly === undefined ? [...homes, ...controls] : controls;
                }
              }
            }
          }
        }
        const { networkMode, allowExternal } = resolveNetworkMode(input.allow_external_resources, bytes);
        if (networkMode === 'standalone-web') {
          root = '';
          fileOnly = undefined;
          excludedRoots = [];
          entryPath = /\.(html?|xhtml)$/iu.test(rawName) ? rawName : `${rawName || 'index'}.html`;
        }
        const id = randomBytes(32).toString('hex'); const expiresAt = Date.now() + TTL;
        local.set(id, { root, fileOnly, sessionHtml: { bytes, mime: resolvedMime, entryPath }, excludedRoots, expiresAt, allowExternal, networkMode, ownerGrantId });
        try {
          const url = ownerGrantId !== undefined ? previewUrl(id, entryPath) : await documentUrl(id, entryPath, allowExternal);
          return { preview_id: id, expires_at: expiresAt, sandbox: HTML_PREVIEW_SANDBOX, url, network_mode: networkMode };
        } catch (error) { release(id); throw error; }
      } finally {
        await opened.operation?.dispose();
      }
    }
    if (input.path === undefined) {
      throw new AdmissionError(400, 'preview_path_and_root_must_be_absolute');
    }
    const explicitRoot = input.root ?? (allowAutomaticRoot ? undefined : input.workspace_root);
    if (!isAbsolute(input.path) || (!allowAutomaticRoot && explicitRoot === undefined) || (explicitRoot !== undefined && !isAbsolute(explicitRoot))) {
      throw new AdmissionError(400, 'preview_path_and_root_must_be_absolute');
    }
    if (explicitRoot !== undefined && !inside(resolve(explicitRoot), resolve(input.path))) throw new AdmissionError(403, 'preview_path_outside_root');
    requirePreviewFile(input.path);
    const path = await hostFs.realpath(input.path);
    requirePreviewFile(path);
    let root = dirname(path);
    if (explicitRoot !== undefined) {
      root = await hostFs.realpath(explicitRoot);
      if (root === parse(root).root || !inside(root, path) || relative(root, path) === '') throw new AdmissionError(403, 'preview_path_outside_root');
    }
    if (!(await hostFs.stat(path)).isFile || !/\.(html?|xhtml)$/iu.test(path)) throw new AdmissionError(400, 'html_document_required');
    const homes = await privateHomes;
    const documentHome = homes.find((home) => inside(home, path));
    if (explicitRoot === undefined && documentHome === undefined && dirname(root) !== root) {
      const hint = input.workspace_root;
      const workspaceRoot = hint !== undefined && isAbsolute(hint) && (inside(hint, root) || inside(hint, input.path))
        ? await hostFs.realpath(hint).catch(() => undefined)
        : undefined;
      if (workspaceRoot !== undefined && workspaceRoot !== parse(workspaceRoot).root && inside(workspaceRoot, root)) root = workspaceRoot;
      else root = await nearestProjectRoot(hostFs, root, options.registeredRoots?.().catch((error: unknown) => {
        app.log.warn({ err: error }, 'HTML preview could not read registered workspace roots');
        return [];
      }));
    }
    const controls = await gitControlRoots(dirname(path));
    if (controls.some((control) => inside(control, path))) throw new AdmissionError(403, 'preview_resource_forbidden');
    const entryBytes = input.allow_external_resources === true ? null : await readBoundedFilePrefix(path, MAX_DEPENDENCY_SCAN_BYTES);
    const { networkMode, allowExternal } = resolveNetworkMode(input.allow_external_resources, entryBytes);
    const id = randomBytes(32).toString('hex'); const expiresAt = Date.now() + TTL;
    const fileOnly = documentHome !== undefined || root === parse(root).root || networkMode === 'standalone-web' ? path : undefined;
    local.set(id, { root, fileOnly, excludedRoots: fileOnly === undefined ? [...homes, ...controls] : controls, expiresAt, allowExternal, networkMode });
    try {
      const resource = explicitRoot === undefined || fileOnly !== undefined ? relative(root, path) : relative(resolve(explicitRoot), resolve(input.path));
      const url = await documentUrl(id, resource.split(sep).join('/'), allowExternal);
      return { preview_id: id, expires_at: expiresAt, sandbox: HTML_PREVIEW_SANDBOX, url, network_mode: networkMode };
    } catch (error) { release(id); throw error; }
  };
  const serveLocal = async (id: string, path: string, req: FastifyRequest, reply: FastifyReply) => {
    const entry = entryOf(id);
    if (entry.sessionHtml !== undefined) {
      const normalized = resourcePath(path);
      if (normalized === entry.sessionHtml.entryPath) {
        reply.header('accept-ranges', 'bytes').type(entry.sessionHtml.mime);
        reply.header('content-length', entry.sessionHtml.bytes.byteLength);
        return reply.send(entry.sessionHtml.bytes);
      }
      if (entry.root === '') throw new AdmissionError(404, 'preview_resource_not_found');
    }
    const candidate = resolve(entry.root, resourcePath(path));
    requirePreviewFile(candidate);
    if (entry.fileOnly !== undefined && candidate !== entry.fileOnly) throw new AdmissionError(403, 'preview_path_outside_root');
    const canonical = await hostFs.realpath(candidate);
    requirePreviewFile(canonical);
    if (!inside(entry.root, canonical) || (entry.fileOnly !== undefined && canonical !== entry.fileOnly) || entry.excludedRoots.some((home) => inside(home, canonical))) throw new AdmissionError(403, 'preview_path_outside_root');
    const stat = await hostFs.stat(canonical);
    if (!stat.isFile) throw new AdmissionError(404, 'preview_resource_not_found');
    const etag = buildEtag(stat);
    reply.header('etag', etag).header('accept-ranges', 'bytes').type(mime(canonical));
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    const range = parseRangeHeader(pickHeader(req.headers, 'range'), stat.size);
    if (range !== null) reply.code(206).header('content-range', `bytes ${range.start}-${range.end}/${stat.size}`);
    reply.header('content-length', range?.length ?? stat.size);
    const stream = createReadStream(canonical, range ?? undefined);
    const stop = () => stream.destroy(); const untrack = track(id, stop);
    stream.once('close', untrack); reply.raw.once('close', stop);
    return reply.send(stream);
  };
  const forward = async (connectionId: string, operation: 'htmlPreviewOpen' | 'htmlPreviewClose', body?: unknown, remoteId?: string) => {
    const lease = manager.lease(connectionId, AbortSignal.timeout(30_000));
    try {
      const response = await manager.forward(connectionId, { operation, body, params: { previewId: remoteId ?? '' } }, lease.signal);
      const envelope = await readBoundedJsonBody(response, 8192) as { code: number; msg: string; data: unknown };
      if (!response.ok || envelope.code !== 0) throw new AdmissionError(response.ok ? 400 : response.status, envelope.msg);
      return envelope.data;
    } finally { lease.release(); }
  };
  const close = async (id: string) => {
    const entry = remote.get(id); release(id);
    if (entry !== undefined) await forward(entry.connectionId, 'htmlPreviewClose', undefined, entry.remoteId).catch(() => {});
    await Promise.all(closing);
  };
  const serveResource = async (req: FastifyRequest, reply: FastifyReply) => {
    const { previewId, '*': path } = req.params as { previewId: string; '*': string };
    try {
      sweep(); const entry = remote.get(previewId);
      if (entry === undefined) return await serveLocal(previewId, path, req, reply);
      resourcePath(path);
      const controller = new AbortController(); const lease = manager.lease(entry.connectionId, controller.signal);
      const stop = () => controller.abort(); const untrack = track(previewId, stop);
      reply.raw.once('close', stop);
      const cleanup = () => { untrack(); lease.release(); reply.raw.off('close', stop); };
      try {
        const response = await manager.forward(entry.connectionId, { operation: 'htmlPreviewResource', params: { previewId: entry.remoteId }, query: { path }, headers: { range: pickHeader(req.headers, 'range'), ifNoneMatch: pickHeader(req.headers, 'if-none-match') } }, lease.signal);
        for (const name of ['content-type', 'content-length', 'content-range', 'etag', 'accept-ranges']) {
          const value = response.headers.get(name); if (value !== null) reply.header(name, value);
        }
        reply.code(response.status);
        if (response.body === null || response.status === 304) { cleanup(); return await reply.send(); }
        const stream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
        stream.once('close', cleanup); lease.signal.addEventListener('abort', () => stream.destroy(), { once: true });
        return await reply.send(stream);
      } catch (error) { cleanup(); throw error; }
    } catch (error) { return sendError(error, reply); }
  };
  const documentUrl = async (id: string, path: string, allowExternal = false): Promise<string> => {
    const document = Fastify({ forceCloseConnections: true });
    const hostname = `${id.slice(0, 32)}.kiki-document.localhost`;
    document.addHook('onRequest', async (req, reply) => {
      security(reply, true, allowExternal);
      if (stripPort(req.headers.host ?? '') !== hostname) return reply.code(403).send();
      if (isDocumentNavigation(req) && typeof req.headers['if-none-match'] === 'string') {
        const match = req.headers['if-none-match'];
        req.headers['if-none-match'] = match.endsWith('-nav"')
          ? `${match.slice(0, -5)}"`
          : match.endsWith('-nav')
            ? match.slice(0, -4)
            : '';
      }
    });
    document.addHook('onSend', async (req, reply, payload) => {
      if (!isDocumentNavigation(req)) return payload;
      const contentType = String(reply.getHeader('content-type') ?? '').toLowerCase();
      if (!contentType.startsWith('text/html')) return payload;
      const declaredLength = Number(reply.getHeader('content-length') ?? 0);
      if (declaredLength > MAX_SHIM_HTML_BYTES) return payload;
      const etag = reply.getHeader('etag');
      if (typeof etag === 'string' && etag !== '') {
        reply.header('etag', etag.endsWith('"') ? `${etag.slice(0, -1)}-nav"` : `${etag}-nav`);
      }
      if (reply.statusCode !== 200 || payload === null || payload === undefined) return payload;
      let raw: Buffer;
      if (Buffer.isBuffer(payload)) raw = payload;
      else if (typeof payload === 'string') raw = Buffer.from(payload, 'utf8');
      else if (payload instanceof Readable) {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of payload) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
          total += buf.byteLength;
          chunks.push(buf);
          if (total > MAX_SHIM_HTML_BYTES) return Buffer.concat(chunks);
        }
        raw = Buffer.concat(chunks);
      } else return payload;
      if (raw.byteLength > MAX_SHIM_HTML_BYTES) return raw;
      const injected = injectPreviewLinkShim(raw, allowExternal);
      reply.header('content-length', injected.byteLength);
      return injected;
    });
    document.get('/html-preview/:previewId/*', async (req, reply) => {
      if ((req.params as { previewId: string }).previewId !== id) return reply.code(404).send();
      return serveResource(req, reply);
    });
    documents.set(id, document);
    try {
      const address = new URL(await document.listen({ host: '127.0.0.1', port: 0 }));
      return `http://${hostname}:${address.port}${previewUrl(id, path)}`;
    } catch (error) { release(id); throw error; }
  };
  app.post('/api/fs::html-preview', async (req, reply) => {
    try {
      const peer = peerAudience(req);
      if (peer !== undefined) {
        const input = htmlPreviewRequestSchema.parse(req.body);
        if (
          input.path !== undefined ||
          input.root !== undefined ||
          input.workspace_root !== undefined ||
          (input.session_id === undefined && input.file_id === undefined)
        ) {
          throw new AdmissionError(403, 'html_preview_target_owner_grant_required');
        }
      } else {
        requireLocalClient(req);
      }
      return await withReplyCloseSignal(reply, async (signal) =>
        reply.send(okEnvelope(await open(req.body, signal, peer?.grantId), req.id)),
      );
    } catch (error) { return sendError(error, reply); }
  });
  app.delete('/api/fs::html-preview/:previewId', async (req, reply) => {
    const previewId = (req.params as { previewId: string }).previewId;
    const peer = peerAudience(req);
    if (peer !== undefined) {
      sweep();
      const entry = local.get(previewId);
      if (remote.has(previewId) || (entry !== undefined && entry.ownerGrantId !== peer.grantId)) {
        return sendError(new AdmissionError(403, 'html_preview_target_owner_grant_required'), reply);
      }
    }
    await close(previewId); return reply.send(okEnvelope(null, req.id));
  });
  app.post('/api/remote-connections/:connectionId/html-preview', async (req, reply) => {
    let id: string | undefined;
    try {
      requireLocalClient(req);
      reserve(); const { connectionId } = req.params as { connectionId: string };
      if (webPrincipal(req) !== undefined) {
        let record: ReturnType<RemoteConnectionManager['get']> | undefined;
        try { record = manager.get(connectionId); } catch { record = undefined; }
        if (options.web === undefined || !options.web.isConnectionShared(connectionId) || record === undefined || !record.enabled || ['disabled', 'authentication_required', 'identity_changed'].includes(record.state) || !record.purposes.includes('gui')) {
          throw new AdmissionError(403, 'connection_not_shared');
        }
      }
      const input = htmlPreviewRequestSchema.parse(req.body);
      let forwardPayload: Record<string, unknown>;
      if (input.session_id !== undefined || input.file_id !== undefined) {
        if (input.session_id === undefined || input.file_id === undefined) {
          throw new AdmissionError(400, 'preview_path_and_root_must_be_absolute');
        }
        forwardPayload = { session_id: input.session_id, file_id: input.file_id };
        if (input.source_id !== undefined) forwardPayload['source_id'] = input.source_id;
        if (input.name !== undefined) forwardPayload['name'] = input.name;
      } else {
        const root = input.root ?? input.workspace_root;
        if (root === undefined) throw new AdmissionError(403, 'html_preview_target_owner_grant_required');
        forwardPayload = { path: input.path, root };
      }
      if (input.allow_external_resources !== undefined) forwardPayload['allow_external_resources'] = input.allow_external_resources;
      const result = htmlPreviewResponseSchema.parse(await forward(connectionId, 'htmlPreviewOpen', forwardPayload));
      const allowExternal = result.network_mode === 'standalone-web' || result.network_mode === 'trusted-hybrid' || input.allow_external_resources === true;
      id = randomBytes(32).toString('hex');
      const lease = manager.lease(connectionId);
      const previewId = id;
      const stop = () => release(previewId);
      lease.signal.addEventListener('abort', stop, { once: true });
      const detachWeb = webPrincipal(req) !== undefined && options.web !== undefined ? options.web.attachConnection(connectionId, stop) : () => {};
      remote.set(id, { connectionId, remoteId: result.preview_id, expiresAt: result.expires_at, allowExternal, dispose: () => { detachWeb(); lease.signal.removeEventListener('abort', stop); lease.release(); } });
      if (!remote.has(id)) throw new AdmissionError(403, 'connection_not_shared');
      const prefix = `/html-preview/${result.preview_id}/`;
      const pathname = new URL(result.url, 'http://target.invalid').pathname;
      if (!pathname.startsWith(prefix)) throw new AdmissionError(502, 'invalid_html_preview_resource_url');
      const path = pathname.slice(prefix.length).split('/').map(decodeURIComponent).join('/');
      return await reply.send(okEnvelope({ ...result, preview_id: id, url: await documentUrl(id, path, allowExternal) }, req.id));
    } catch (error) { if (id !== undefined) await close(id); return sendError(error, reply); }
  });
  app.get('/api/html-preview/:previewId/resource', resourceOptions, async (req, reply) => {
    const previewId = (req.params as { previewId: string }).previewId;
    const peer = peerAudience(req);
    const previewEntry = local.get(previewId);
    const allowExternal = peer === undefined || previewEntry?.ownerGrantId === peer.grantId ? (previewEntry?.allowExternal ?? false) : false;
    security(reply, false, allowExternal);
    try {
      if (peer !== undefined) {
        const entry = entryOf(previewId);
        if (entry.ownerGrantId !== peer.grantId || entry.sessionHtml === undefined) {
          throw new AdmissionError(403, 'html_preview_target_owner_grant_required');
        }
      } else {
        requireLocalClient(req);
      }
      return await serveLocal(previewId, z.object({ path: z.string() }).parse(req.query).path, req, reply);
    }
    catch (error) { return sendError(error, reply); }
  });
  app.get('/html-preview/:previewId/*', resourceOptions, async (req, reply) => {
    const previewId = (req.params as { previewId: string }).previewId;
    const allowExternal = local.get(previewId)?.allowExternal ?? remote.get(previewId)?.allowExternal ?? false;
    security(reply, false, allowExternal);
    try {
      requireLocalDocumentClient(req, previewId);
      return await serveResource(req, reply);
    }
    catch (error) { return sendError(error, reply); }
  });
  app.addHook('preClose', async () => { clearInterval(timer); for (const id of [...local.keys(), ...remote.keys()]) await close(id); await Promise.all(closing); });
}
