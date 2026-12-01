/**
 * Local file/directory link classification, source citation parsing, prose
 * reference scanning, path resolution, and extension-based preview routing.
 */

const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_ROOTED_RE = /^\/[A-Za-z]:[\\/]/;
const UNC_RE = /^\\\\/;
const HOME_ABS_RE = /^~[\\/]/;
const SCHEME_RE = /^[a-z][a-z\d+.-]*:/i;
const EXTERNAL_SCHEME_RE = /^(?:https?|ftp|ws|wss|mailto|tel|sms|ms|app|blob|data|javascript|about|urn|magnet|tg|weixin|vscode|cursor|ssh|kiki|kiki-relay|file):/i;
/** Bare or ./ ../-prefixed relative tokens that look like files (have an extension). */
const RELATIVE_FILE_RE = /^\.?\.?[\\/]|^(?:[^/\\]+[/\\])*[^/\\]+\.[A-Za-z0-9]{1,10}(?:$|[^A-Za-z0-9])/u;
const FILE_EXTENSION_RE = /(?:^|[\\/])[^/\\\s.][^/\\\s]*\.[A-Za-z][A-Za-z0-9]{0,9}(?:$|[?#])/u;
const IPV4_HOST_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?::(\d{1,5}))?$/u;
const IPV6_HOST_RE = /^\[[0-9a-fA-F:]+\](?::(\d{1,5}))?$/u;
const LOCALHOST_HOST_RE = /^localhost(?::(\d{1,5}))?$/i;
const WWW_HOST_RE = /^www\.[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)+(?::(\d{1,5}))?$/i;
const DNS_HOST_RE = /^([a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)+)(?::(\d{1,5}))?$/i;
const CJK_PREFIXED_ASCII_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+([A-Za-z0-9].*)$/u;

/** Unambiguous web TLDs that do not collide with code identifiers or file extensions. */
const CORE_WEB_TLDS = new Set([
  'com', 'org', 'net', 'edu', 'gov', 'mil', 'int', 'io', 'ai', 'art',
  'cn', 'uk', 'jp', 'de', 'fr', 'au', 'ca', 'eu', 'hk', 'tw', 'sg', 'kr',
  'nl', 'se', 'ch', 'ru', 'br', 'gg', 'xyz', 'vip', 'icu',
  'cloud', 'tech', 'online', 'site', 'biz', 'ly', 'arpa',
]);

/**
 * Web TLDs that are common words or extensions when bare 2-label (`Kiki.app`, `api.docs`,
 * `room.chat`, `agent.bot`), so require `/path`, `:port`, or `>= 3` host labels
 * (`my.vercel.app`, `web.dev/learn`, `linux.do/t/123`).
 */
const SUBDOMAIN_OR_PATH_WEB_TLDS = new Set([
  'dev', 'app', 'do', 'page', 'blog', 'shop', 'store', 'news', 'studio', 'design',
  'network', 'digital', 'space', 'world', 'live', 'wiki', 'docs', 'chat', 'bot',
  'codes', 'media', 'tools', 'systems', 'works', 'me', 'co', 'us', 'tv', 'fm', 'im',
  'es', 'cz', 'fi', 'dk', 'be', 'nz', 'mx', 'vn',
]);

/**
 * TLDs that frequently appear as file extensions or JS/TS property chains (`session.id`,
 * `console.info`, `button.click`, `task.run`, `meson.build`, `config.local`, `env.example`,
 * `rect.top`, `router.link`, `build.sh`, `app.pro`), so only treat as network hosts with
 * `/path` or `:port`.
 */
const PATH_OR_PORT_ONLY_TLDS = new Set([
  'sh', 'cc', 'to', 'so', 'in', 'pl', 'rs', 'is', 'it', 'at', 'no',
  'id', 'info', 'click', 'run', 'build', 'link', 'top', 'pro',
  'local', 'internal', 'lan', 'home', 'localhost', 'test', 'example', 'invalid',
  'my', 'ph', 'th',
]);

const MACOS_APP_BUNDLE_RE = /^[^/]+\.app\/Contents(?:\/|$)/i;
const LOCAL_NETWORK_TLDS = new Set(['local', 'internal', 'lan', 'home', 'arpa', 'localhost']);

function isValidPort(portText: string | undefined): boolean {
  if (portText === undefined) return true;
  const port = Number(portText);
  return Number.isSafeInteger(port) && port >= 1 && port <= 65535;
}

function canParseWebUrl(url: string): boolean {
  if (typeof URL.canParse === 'function') return URL.canParse(url);
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

export interface FileReference {
  readonly path: string;
  /** One-based source position, separate from the filesystem path. */
  readonly line?: number;
  readonly column?: number;
  /** Inclusive one-based end line for a line range citation. */
  readonly endLine?: number;
  /** A Markdown heading fragment, without the leading hash. */
  readonly heading?: string;
  /** The target named a position that could not be represented safely. */
  readonly invalidTarget?: boolean;
  /** True when the original target explicitly ended with a directory separator. */
  readonly isDirectory?: boolean;
}

function isExternalReferenceScheme(path: string): boolean {
  if (WINDOWS_ABS_RE.test(path)) return false;
  if (/^file:\/\//i.test(path)) return false;
  if (path.includes('://')) return true;
  if (!SCHEME_RE.test(path)) return false;
  return EXTERNAL_SCHEME_RE.test(path);
}

/**
 * True when an unrooted token names a web host (`www.example.com`, `havetml.com/f/...`,
 * `app.devin.ai`, `localhost:5173`, `127.0.0.1:8080/index.html`, `bun.sh/docs`)
 * rather than a workspace-relative file path. Explicit local roots (`./`, `../`,
 * `/`, `~/`, `C:\`, `file://`) always return false.
 */
export function isNetworkHostTarget(raw: string): boolean {
  const value = raw.trim();
  if (
    value === ''
    || /\s/u.test(value)
    || value.includes('\\')
    || value.startsWith('./')
    || value.startsWith('../')
    || value.startsWith('/')
    || value.startsWith('~/')
    || WINDOWS_ABS_RE.test(value)
    || /^file:\/\//i.test(value)
    || isExternalReferenceScheme(value)
  ) {
    return false;
  }
  const sepIndex = value.search(/[/?#]/u);
  const firstSegment = sepIndex === -1 ? value : value.slice(0, sepIndex);
  if (firstSegment === '') return false;
  const hasSlash = value.includes('/');

  const localhostMatch = LOCALHOST_HOST_RE.exec(firstSegment);
  if (localhostMatch !== null) {
    return isValidPort(localhostMatch[1]) && canParseWebUrl(`http://${value}`);
  }
  const ipv4Match = IPV4_HOST_RE.exec(firstSegment);
  if (ipv4Match !== null) {
    return isValidPort(ipv4Match[1]) && canParseWebUrl(`http://${value}`);
  }
  const ipv6Match = IPV6_HOST_RE.exec(firstSegment);
  if (ipv6Match !== null) {
    return isValidPort(ipv6Match[1]) && canParseWebUrl(`http://${value}`);
  }
  const wwwMatch = WWW_HOST_RE.exec(firstSegment);
  if (wwwMatch !== null) {
    return isValidPort(wwwMatch[1]) && canParseWebUrl(`https://${value}`);
  }
  const dnsMatch = DNS_HOST_RE.exec(firstSegment);
  if (dnsMatch === null || !isValidPort(dnsMatch[2])) return false;
  if (MACOS_APP_BUNDLE_RE.test(value)) return false;
  const host = dnsMatch[1]!.toLowerCase();
  const port = dnsMatch[2];
  const labels = host.split('.');
  const labelCount = labels.length;
  const tld = labels[labelCount - 1]!;
  if (CORE_WEB_TLDS.has(tld)) {
    return canParseWebUrl(`https://${value}`);
  }
  if (SUBDOMAIN_OR_PATH_WEB_TLDS.has(tld) && (hasSlash || port !== undefined || labelCount >= 3)) {
    return canParseWebUrl(`https://${value}`);
  }
  if (PATH_OR_PORT_ONLY_TLDS.has(tld) && (hasSlash || port !== undefined)) {
    return canParseWebUrl(`${LOCAL_NETWORK_TLDS.has(tld) ? 'http' : 'https'}://${value}`);
  }
  if (port !== undefined && hasSlash) {
    return canParseWebUrl(`http://${value}`);
  }
  return false;
}

/** Normalize a bare network host target (`www.example.com`, `localhost:5173`) to an absolute http(s) URL. */
export function normalizeNetworkHostHref(raw: string): string {
  const value = raw.trim();
  if (value === '' || isExternalReferenceScheme(value)) return value;
  const sepIndex = value.search(/[/?#]/u);
  const firstSegment = sepIndex === -1 ? value : value.slice(0, sepIndex);
  if (
    LOCALHOST_HOST_RE.test(firstSegment)
    || IPV4_HOST_RE.test(firstSegment)
    || IPV6_HOST_RE.test(firstSegment)
  ) {
    return `http://${value}`;
  }
  const hostOnly = firstSegment.replace(/:\d{1,5}$/u, '').toLowerCase();
  const dot = hostOnly.lastIndexOf('.');
  const tld = dot >= 0 ? hostOnly.slice(dot + 1) : '';
  return LOCAL_NETWORK_TLDS.has(tld) ? `http://${value}` : `https://${value}`;
}

const NON_FILE_POSIX_PREFIXES = [
  '/api', '/v1', '/v2', '/v3', '/v4',
  '/ws', '/wss',
  '/health', '/healthz', '/readyz', '/livez', '/metrics',
  '/openapi.json', '/asyncapi.json',
  '/graphql', '/oauth', '/auth', '/login', '/logout', '/callback',
  '/webhook', '/webhooks', '/static', '/assets', '/media-preview',
  '/__kiki-file', '/__kiki-reference',
];

const KNOWN_POSIX_ROOTS = new Set([
  'Users', 'home', 'tmp', 'etc', 'var', 'opt', 'mnt', 'Volumes',
  'root', 'usr', 'Library', 'Applications', 'System', 'private',
  'srv', 'proc', 'sys', 'dev', 'run', 'bin', 'sbin', 'lib', 'lib64',
  'data', 'workspace', 'workspaces', 'work', 'repos', 'projects',
  'storage', 'sdcard', 'nix', 'snap', 'media', 'boot',
]);

const WELL_KNOWN_EXTENSIONLESS_FILES = new Set([
  'makefile', 'gnumakefile', 'dockerfile', 'containerfile', 'vagrantfile',
  'jenkinsfile', 'brewfile', 'gemfile', 'rakefile', 'procfile', 'justfile',
  'taskfile', 'caddyfile', 'fastfile', 'podfile', 'cartfile', 'dangerfile',
  'guardfile', 'license', 'licence', 'copying', 'readme', 'changelog',
  'authors', 'contributors', 'notice', 'codeowners', 'owners',
  '.gitignore', '.gitattributes', '.gitmodules', '.gitconfig', '.editorconfig',
  '.npmrc', '.nvmrc', '.yarnrc', '.pnpmrc', '.dockerignore', '.npmignore',
  '.prettierignore', '.eslintignore', '.env', '.bashrc', '.zshrc', '.profile',
  '.vimrc', '.inputrc', '.htaccess', '.browserslistrc',
]);

const EXECUTABLE_BIN_PATH_RE = /^(?:(?:~|\/usr(?:\/local)?)\/s?bin\/|\/s?bin\/|~\/\.local\/bin\/)[^/\\]+$/u;

function isExtensionlessBinExecutable(path: string): boolean {
  if (path.endsWith('/') || path.endsWith('\\')) return false;
  if (FILE_EXTENSION_RE.test(path)) return false;
  return EXECUTABLE_BIN_PATH_RE.test(path);
}

function isNonFilePosixPrefix(path: string): boolean {
  const base = path.split(/[?#]/, 1)[0]!;
  return NON_FILE_POSIX_PREFIXES.some((prefix) => base === prefix || base.startsWith(`${prefix}/`));
}

function isWellKnownExtensionlessPath(path: string, allowBare: boolean): boolean {
  if (path === '' || path.endsWith('/') || path.endsWith('\\')) return false;
  const hasSep = path.includes('/') || path.includes('\\');
  const base = basenameOf(path);
  if (base === '') return false;
  const lower = base.toLowerCase();
  if (!WELL_KNOWN_EXTENSIONLESS_FILES.has(lower)) return false;
  if (hasSep) return true;
  if (base.startsWith('.')) return true;
  return allowBare;
}

function isExplicitDotRelativePath(path: string): boolean {
  return /^\.\.?[\\/][^\s@=?#*<>|"]+$/u.test(path);
}

function isRelativeDirectoryPath(
  path: string,
  requireMultiSegmentOrDot = false,
  allowSpaces = false,
): boolean {
  if (path === '' || (!path.endsWith('/') && !path.endsWith('\\'))) return false;
  if (
    path.startsWith('/')
    || path.startsWith('\\')
    || WINDOWS_ABS_RE.test(path)
    || HOME_ABS_RE.test(path)
    || isExternalReferenceScheme(path)
    || isNetworkHostTarget(path)
  ) {
    return false;
  }
  if ((allowSpaces ? /[\n\r\t@=?#*<>|"]/u : /[\s@=?#*<>|"]/u).test(path)) return false;
  const trimmed = path.replace(/[\\/]+$/u, '');
  if (trimmed === '') return false;
  const segments = trimmed.split(/[\\/]/u);
  if (segments.some((seg) => seg === '')) return false;
  const dotPrefixed = segments[0] === '.' || segments[0] === '..';
  if (dotPrefixed && segments.length === 1) return true;
  const meaningful = segments.filter((seg) => seg !== '.' && seg !== '..');
  if (meaningful.length === 0) return true;
  if (meaningful.every((seg) => /^\d+$/u.test(seg))) return false;
  if (requireMultiSegmentOrDot && !dotPrefixed && segments.length < 2) return false;
  if (segments[0]!.startsWith('-') || segments[0]!.startsWith(':')) return false;
  return true;
}

function isSafePosixAbsolutePath(path: string): boolean {
  if (!path.startsWith('/') || path.startsWith('//') || WINDOWS_ROOTED_RE.test(path)) return false;
  if (isAppRouteHref(path) || isNonFilePosixPrefix(path) || isExtensionlessBinExecutable(path)) return false;
  if (/[?*=<>|"]/u.test(path)) return false;
  const trimmed = path.replace(/\/+$/u, '');
  if (trimmed === '') return false;
  const segments = trimmed.slice(1).split('/');
  if (segments.some((seg) => seg === '')) return false;
  if (segments.some((seg) => seg.startsWith(':') || (seg.startsWith('{') && seg.endsWith('}')))) return false;
  const first = segments[0]!;
  if (KNOWN_POSIX_ROOTS.has(first)) {
    return segments.length >= 2 || path.endsWith('/');
  }
  if (segments.length < 2) return false;
  if (path.endsWith('/')) return true;
  if (FILE_EXTENSION_RE.test(path)) return true;
  return isWellKnownExtensionlessPath(path, false);
}

function isFileLookingPath(path: string): boolean {
  return /^file:\/\//i.test(path)
    || WINDOWS_ABS_RE.test(path)
    || UNC_RE.test(path)
    || HOME_ABS_RE.test(path)
    || path.startsWith('/')
    || path.startsWith('./')
    || path.startsWith('../')
    || /[\\/]/u.test(path)
    || RELATIVE_FILE_RE.test(path)
    || isWellKnownExtensionlessPath(path, true);
}

function isMarkdownPath(path: string): boolean {
  const base = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  return /\.(?:md|markdown|mdx)$/i.test(base);
}

function decodeReferencePart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function positiveReferenceNumber(value: string): number | undefined {
  if (!/^\d+$/u.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

function positionReference(
  path: string,
  lineText: string,
  columnText: string | undefined,
  endLineText?: string,
): FileReference {
  const line = positiveReferenceNumber(lineText);
  const column = columnText === undefined ? undefined : positiveReferenceNumber(columnText);
  const endLine = endLineText === undefined ? undefined : positiveReferenceNumber(endLineText);
  if (line === undefined || (columnText !== undefined && column === undefined) ||
      (endLineText !== undefined && (endLine === undefined || endLine < line))) {
    return { path, invalidTarget: true };
  }
  if (endLineText === undefined) return { path, line, column };
  return { path, line, column, endLine };
}

/**
 * Separate a trailing line, column, range, comma-list, or Markdown heading
 * citation from a local path without disturbing Windows drive letters or
 * literal filename punctuation.
 */
export function splitFilePosition(value: string): FileReference {
  if (isExternalReferenceScheme(value) || isNetworkHostTarget(value)) return { path: value };
  const colonRange = /^(.*?):L?(\d+)[-–]L?(\d+)$/u.exec(value);
  if (colonRange !== null && isFileLookingPath(colonRange[1]!)) {
    return positionReference(colonRange[1]!, colonRange[2]!, undefined, colonRange[3]!);
  }
  const colonLPos = /^(.*?):L(\d+)(?:C(\d+))?$/u.exec(value);
  if (colonLPos !== null && isFileLookingPath(colonLPos[1]!)) {
    return positionReference(colonLPos[1]!, colonLPos[2]!, colonLPos[3]);
  }
  const colonComma = /^(.*?):(\d+)(?:,\d+)+$/u.exec(value);
  if (colonComma !== null && isFileLookingPath(colonComma[1]!)) {
    return positionReference(colonComma[1]!, colonComma[2]!, undefined);
  }
  const colonPosition = /^(.*?):(\d+)(?::(\d+))?$/u.exec(value);
  if (colonPosition !== null && isFileLookingPath(colonPosition[1]!)) {
    return positionReference(colonPosition[1]!, colonPosition[2]!, colonPosition[3]);
  }

  const hashIndex = value.indexOf('#');
  if (hashIndex === -1) return { path: value };
  const path = value.slice(0, hashIndex);
  const fragment = value.slice(hashIndex + 1);
  if (!isFileLookingPath(path)) return { path: value };

  const lineRange = /^L(\d+)[-–]L(\d+)$/u.exec(fragment);
  if (lineRange !== null) return positionReference(path, lineRange[1]!, undefined, lineRange[2]!);
  const hashPosition = /^L(\d+)(?:C(\d+))?$/u.exec(fragment);
  if (hashPosition !== null) return positionReference(path, hashPosition[1]!, hashPosition[2]);

  if (isMarkdownPath(path) && fragment !== '') return { path, heading: decodeReferencePart(fragment) };
  if (/^L(?:\d|$)/u.test(fragment)) return { path, invalidTarget: true };
  // A non-Markdown hash is potentially a literal filename character. Keep it
  // intact unless it was an explicit line citation handled above.
  return { path: value };
}

/**
 * Streamdown's sanitize+harden pipeline drops or mangles local-file link
 * targets (`file:` and `C:` protocols are stripped, `./x` is resolved against
 * a dummy origin). Markdown rewrites file-ish link URLs to this sentinel path
 * at the remark layer (where the pristine URL is still available); the anchor
 * component unwraps it back to the original target. See Markdown.tsx.
 */
export const FILE_LINK_SENTINEL = '/__kiki-file/';
export const FILE_TEXT_REFERENCE_SENTINEL = '/__kiki-reference/';

/** True when a markdown link target names a local file or directory (any platform form). */
export function isLocalFileLinkTarget(url: string, literalPath = false): boolean {
  if (isExternalReferenceScheme(url) || isNetworkHostTarget(url)) return false;
  const path = splitFilePosition(url).path;
  if (/^file:\/\//i.test(path)) return parseFileUrl(path) !== undefined;
  if (isExternalReferenceScheme(path) || isNetworkHostTarget(path)) return false;
  if (WINDOWS_ABS_RE.test(path) || UNC_RE.test(path) || WINDOWS_ROOTED_RE.test(path) || HOME_ABS_RE.test(path)) return true;
  if (path.startsWith('/')) {
    return literalPath && isSafePosixAbsolutePath(path);
  }
  return RELATIVE_FILE_RE.test(path)
    || isRelativeDirectoryPath(path)
    || isWellKnownExtensionlessPath(path, literalPath);
}

/** Wrap a local-file link target in the sentinel, undefined when not a file. */
export function wrapFileLinkTarget(url: string, literalPath = false): string | undefined {
  return isLocalFileLinkTarget(url, literalPath)
    ? `${literalPath ? FILE_TEXT_REFERENCE_SENTINEL : FILE_LINK_SENTINEL}${encodeURIComponent(url.toWellFormed())}`
    : undefined;
}

/** Unwrap a sentinel href back to the original link target. */
export function unwrapFileLinkTarget(href: string): string | undefined {
  const prefix = href.startsWith(FILE_TEXT_REFERENCE_SENTINEL) ? FILE_TEXT_REFERENCE_SENTINEL : FILE_LINK_SENTINEL;
  if (!href.startsWith(prefix)) return undefined;
  try {
    return decodeURIComponent(href.slice(prefix.length));
  } catch {
    return undefined;
  }
}

const APP_ROUTE_PREFIXES = ['/new', '/s', '/r', '/rooms', '/board', '/cron', '/memory', '/activity', '/personas', '/settings', '/usage', '/capabilities', '/spaces', '/p', '/h'];

/** Href targets react-router should keep handling (app routes, not files). */
export function isAppRouteHref(href: string): boolean {
  const path = href.split(/[?#]/, 1)[0]!;
  if (path === '/') return true;
  return APP_ROUTE_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

function parseFileUrl(value: string): { readonly path: string; readonly suffix: string } | undefined {
  if (!/^file:\/\//i.test(value)) return undefined;
  const hashIndex = value.indexOf('#');
  const queryIndex = value.indexOf('?');
  const suffixIndex = [hashIndex, queryIndex].filter((index) => index >= 0).toSorted((a, b) => a - b)[0];
  const urlValue = suffixIndex === undefined ? value : value.slice(0, suffixIndex);
  const suffix = suffixIndex === undefined ? '' : value.slice(suffixIndex);
  try {
    const url = new URL(urlValue);
    let path = decodeURIComponent(url.pathname);
    // file:///C:/work/x → C:/work/x
    if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
    if (url.hostname !== '' && url.hostname !== 'localhost') path = `//${url.hostname}${path}`;
    return path === '' ? undefined : { path, suffix };
  } catch {
    return undefined;
  }
}

/** Join a workspace cwd with a relative reference, resolving . and .. segments. */
export function joinPath(base: string, ...relative: string[]): string {
  const combined = `${base.replace(/[\\/]+$/, '')}/${relative.join('/')}`.replaceAll('\\', '/');
  const drive = WINDOWS_ABS_RE.test(combined);
  const absolute = drive || combined.startsWith('/');
  const unc = combined.startsWith('//');
  const rootDepth = unc ? 2 : drive ? 1 : 0;
  const stack: string[] = [];
  for (const segment of combined.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (stack.length > rootDepth && stack.at(-1) !== '..') stack.pop();
      else if (!absolute) stack.push('..');
      continue;
    }
    stack.push(segment);
  }
  return `${unc ? '//' : absolute && !drive ? '/' : ''}${stack.join('/')}${drive && stack.length === 1 ? '/' : ''}`;
}

/**
 * Normalize a raw filesystem path and resolve relative paths against `cwd`.
 * Unlike `resolveFileReference`, this preserves literal `%` and `:line` text.
 */
export function resolveHostPath(path: string, cwd?: string): string {
  const normalized = WINDOWS_ROOTED_RE.test(path) ? path.slice(1) : path;
  if (
    normalized === ''
    || WINDOWS_ABS_RE.test(normalized)
    || UNC_RE.test(normalized)
    || HOME_ABS_RE.test(normalized)
    || normalized.startsWith('//')
    || normalized.startsWith('/')
  ) {
    return normalized;
  }
  if (cwd === undefined) return normalized;
  const base = cwd.trim();
  if (base === '') return normalized;
  return joinPath(WINDOWS_ROOTED_RE.test(base) ? base.slice(1) : base, normalized);
}

/**
 * Resolve a markdown link target to an absolute host file path, or undefined
 * when the href is not a file reference (external URL, app route, anchor).
 * Relative references need the session cwd or document directory to anchor against.
 * Use literalPath for prose/inline-code citations: their percent characters are
 * filename bytes, unlike URL-encoded hrefs. Explicit file:// URIs decode once.
 */
export function resolveFileReference(href: string, cwd: string | undefined, literalPath = false): FileReference | undefined {
  const value = href.trim();
  if (
    value === ''
    || value.startsWith('#')
    || value.startsWith('//')
    || isAppRouteHref(value)
    || isExternalReferenceScheme(value)
    || isNetworkHostTarget(value)
  ) {
    return undefined;
  }
  // Split before URL decoding: %3A and %23 can name literal filename characters.
  let reference = splitFilePosition(value);
  let path = reference.path;
  const fileUrl = parseFileUrl(path);
  if (fileUrl !== undefined) {
    let decodedPath = fileUrl.path;
    if (fileUrl.suffix !== '') {
      reference = splitFilePosition(`${decodedPath}${fileUrl.suffix}`);
    }
    if (WINDOWS_ROOTED_RE.test(decodedPath)) decodedPath = decodedPath.slice(1);
    const explicitFileUrlDir = decodedPath.endsWith('/') || decodedPath.endsWith('\\');
    return explicitFileUrlDir ? { ...reference, path: decodedPath, isDirectory: true } : { ...reference, path: decodedPath };
  }
  if (isExternalReferenceScheme(path) || isNetworkHostTarget(path)) return undefined;
  if (!literalPath) path = decodeReferencePart(path);
  const explicitDirectory = path.endsWith('/') || path.endsWith('\\');
  const withDirectoryFlag = (resolvedPath: string): FileReference =>
    explicitDirectory ? { ...reference, path: resolvedPath, isDirectory: true } : { ...reference, path: resolvedPath };
  // Only the explicit slash + drive-root form is Windows, not arbitrary POSIX paths.
  if (WINDOWS_ROOTED_RE.test(path)) path = path.slice(1);
  if (WINDOWS_ABS_RE.test(path) || UNC_RE.test(path) || HOME_ABS_RE.test(path)) return withDirectoryFlag(path);
  if (path.startsWith('/')) {
    return isAppRouteHref(path) || isNonFilePosixPrefix(path) ? undefined : withDirectoryFlag(path);
  }
  const isRelativeTarget =
    RELATIVE_FILE_RE.test(path)
    || isRelativeDirectoryPath(path, false, !literalPath)
    || isWellKnownExtensionlessPath(path, literalPath);
  if (cwd === undefined || cwd.trim() === '' || !isRelativeTarget) return undefined;
  const base = WINDOWS_ROOTED_RE.test(cwd) ? cwd.slice(1) : cwd;
  return withDirectoryFlag(joinPath(base, path));
}

function codeSpanRanges(text: string): readonly (readonly [number, number])[] {
  const ranges: Array<readonly [number, number]> = [];
  const delimiters = /`+/gu;
  let opening: { readonly start: number; readonly length: number } | undefined;
  for (const match of text.matchAll(delimiters)) {
    const start = match.index ?? 0;
    const length = match[0].length;
    if (opening === undefined) {
      opening = { start, length };
    } else if (length === opening.length) {
      ranges.push([opening.start, start + length]);
      opening = undefined;
    }
  }
  if (opening !== undefined) ranges.push([opening.start, text.length]);
  return ranges;
}

function trimReferencePunctuation(value: string): { readonly start: number; readonly end: number } {
  let start = 0;
  let end = value.length;
  while (start < end && /[<([{"'“‘*_（【《「『〈]/u.test(value[start]!)) start += 1;
  while (end > start && /[)\]}>.,;:!?"'”’*_，。；：！？、）】》」』〉]/u.test(value[end - 1]!)) end -= 1;
  return { start, end };
}

const CAPITALIZED_JS_LIB_RE = /^[A-Z][A-Za-z0-9]*\.js$/;
const TIMESTAMP_LIKE_FILE_RE = /^\d{1,2}:\d{2}(?::\d{2})?\./;
const BARE_PROSE_IDENTIFIERS = new Set(['console.log', 'process.env']);
const EXTRA_BARE_FILE_EXTS = new Set([
  'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'dmg', 'exe', 'msi', 'apk', 'ipa', 'deb', 'rpm', 'whl', 'wasm',
  'so', 'dll', 'dylib', 'bin', 'dat', 'db', 'sqlite', 'sqlite3', 'parquet', 'arrow', 'feather', 'npy', 'npz', 'pt', 'pth', 'ckpt', 'onnx', 'safetensors',
  'glb', 'gltf', 'stl', 'obj', 'fbx', 'step', 'stp', 'blend', 'psd', 'fig', 'sketch', 'ttf', 'otf', 'woff', 'woff2',
  'doc', 'xls', 'ppt', 'rtf', 'epub', 'tex', 'bib', 'rst', 'adoc', 'patch', 'diff', 'pem', 'crt', 'cer', 'key', 'pub', 'p12',
  'proto', 'avsc', 'tf', 'tfvars', 'hcl', 'nix', 'zig', 'sv', 'vhd', 'dart', 'ex', 'exs', 'erl', 'hrl', 'clj', 'cljs',
  'scala', 'groovy', 'hs', 'ml', 'mli', 'fs', 'fsx', 'elm', 'nim', 'jl', 'f90', 'asm', 'map', 'bak', 'tmp', 'sample', 'dist',
  'local', 'example', 'info', 'app', 'build', 'run', 'pro',
]);

let cachedBareFileExts: ReadonlySet<string> | undefined;
function scannableBareExts(): ReadonlySet<string> {
  if (cachedBareFileExts === undefined) {
    cachedBareFileExts = new Set([
      ...IMAGE_EXTS,
      ...MARKDOWN_EXTS,
      ...PDF_EXTS,
      ...OFFICE_EXTS,
      ...VIDEO_EXTS,
      ...AUDIO_EXTS,
      ...TEXT_EXTS,
      ...EXTRA_BARE_FILE_EXTS,
    ]);
  }
  return cachedBareFileExts;
}

const INLINE_CODE_COMMAND_RE = /[\n\r]|(?:^|\s)(?:--?[A-Za-z0-9]|&&|\|\||[|>;<])|\$\(|=/u;
const INLINE_CODE_SCRIPT_ARG_RE = /\.(?:sh|bash|zsh|fish|ps1|bat|cmd|py|pyi|rb|js|jsx|mjs|cjs|ts|tsx|exe|com|msi|bin|pl|php|lua|go|rs)\s+\S/iu;
const ROOTED_AT_SAFE_RE = /^(?:[A-Za-z]:[\\/]|\/[A-Za-z]:[\\/]|~[\\/]|file:\/\/\/|\/[^/]+\/)/iu;

function isScannableFileReference(target: string, followedByOpenParen = false): boolean {
  if (target === '' || target.startsWith('-') || target.startsWith(':') || target.includes('=')) return false;
  if (target.includes('@') && !ROOTED_AT_SAFE_RE.test(target)) return false;
  if (target.startsWith('//')) return false;
  if (isExternalReferenceScheme(target) || isNetworkHostTarget(target)) return false;
  const cjkPrefixed = CJK_PREFIXED_ASCII_RE.exec(target);
  if (cjkPrefixed !== null && (isExternalReferenceScheme(cjkPrefixed[1]!) || isNetworkHostTarget(cjkPrefixed[1]!))) {
    return false;
  }
  const parsed = splitFilePosition(target);
  const path = parsed.path;
  if (isExternalReferenceScheme(path) || isNetworkHostTarget(path)) return false;
  if (/^file:\/\//i.test(path)) return parseFileUrl(path) !== undefined;
  if (WINDOWS_ABS_RE.test(path) || WINDOWS_ROOTED_RE.test(path)) {
    return true;
  }
  if (HOME_ABS_RE.test(path)) {
    return !isExtensionlessBinExecutable(path);
  }
  if (path.startsWith('/')) {
    return isSafePosixAbsolutePath(path);
  }
  if (isRelativeDirectoryPath(path, true)) return true;
  if (isWellKnownExtensionlessPath(path, false)) {
    return !followedByOpenParen || path.includes('/') || path.includes('\\');
  }
  if (!FILE_EXTENSION_RE.test(path)) return false;
  const hasPathSeparator = path.includes('/') || path.includes('\\');
  if (!hasPathSeparator) {
    if (followedByOpenParen) return false;
    if (TIMESTAMP_LIKE_FILE_RE.test(path)) return false;
    const hasExplicitPosition = parsed.line !== undefined || parsed.heading !== undefined;
    if (!hasExplicitPosition) {
      if (CAPITALIZED_JS_LIB_RE.test(path)) return false;
      if (BARE_PROSE_IDENTIFIERS.has(path.toLowerCase())) return false;
    }
    const ext = extOf(path);
    if (ext === '' || !scannableBareExts().has(ext)) return false;
  }
  return true;
}

/**
 * True when an inline-code span (`...`) names a local file or directory path
 * (including rooted paths with spaces, relative folders ending with `/`, safe
 * POSIX absolute paths, `file:///` URIs, `./dir` relative folders, and
 * well-known extensionless files) while rejecting shell commands, flags, URLs,
 * and app routes.
 */
export function isInlineCodeFileReference(raw: string): boolean {
  const value = raw.trim();
  if (value === '' || INLINE_CODE_COMMAND_RE.test(value)) return false;
  if (isExternalReferenceScheme(value) || isNetworkHostTarget(value)) return false;
  const parsed = splitFilePosition(value);
  const path = parsed.path;
  if (isExternalReferenceScheme(path) || isNetworkHostTarget(path)) return false;
  if (!/\s/u.test(value)) {
    if (isScannableFileReference(value, false)) return true;
    if (isRelativeDirectoryPath(path, false)) return true;
    if (isExplicitDotRelativePath(path)) return true;
    if (isWellKnownExtensionlessPath(path, true)) return true;
    return false;
  }
  if (INLINE_CODE_SCRIPT_ARG_RE.test(value)) return false;
  if (/^file:\/\//i.test(path)) return parseFileUrl(path) !== undefined;
  if (WINDOWS_ABS_RE.test(path) || WINDOWS_ROOTED_RE.test(path) || UNC_RE.test(path)) {
    return true;
  }
  const hasExplicitFileOrDirEnding =
    path.endsWith('/') || path.endsWith('\\') || FILE_EXTENSION_RE.test(path) || isWellKnownExtensionlessPath(path, false);
  if (!hasExplicitFileOrDirEnding) return false;
  if (HOME_ABS_RE.test(path)) return true;
  if (path.startsWith('/')) {
    return isSafePosixAbsolutePath(path);
  }
  if (/^\.\.?[\\/]/u.test(path)) {
    return true;
  }
  return false;
}

/**
 * Find file-looking references in Markdown plain prose without parsing links or
 * inline code. Returned offsets are JavaScript string offsets and target keeps
 * the original spelling for the resolver to interpret later.
 */
export function findFileReferences(text: string): readonly { start: number; end: number; target: string }[] {
  const references: Array<{ start: number; end: number; target: string }> = [];
  const codeSpans = codeSpanRanges(text);
  let codeSpanIndex = 0;
  const tokens = /(?:[a-z][a-z\d+.-]*:\/\/)?\[[0-9a-fA-F:]+\](?::\d{1,5})?(?:\/[^\s<>"'()`\u005B\u005D{},;!?，。；：！？、（）【】「」『』〈〉《》“”‘’]*)?|[^\s<>"'()`\u005B\u005D{},;!?，。；：！？、（）【】「」『』〈〉《》“”‘’]+(?:,\d+)*/gu;
  for (const token of text.matchAll(tokens)) {
    const tokenStart = token.index ?? 0;
    const tokenText = token[0];
    const trimmed = trimReferencePunctuation(tokenText);
    const start = tokenStart + trimmed.start;
    const end = tokenStart + trimmed.end;
    if (start >= end) continue;
    while (codeSpanIndex < codeSpans.length && codeSpans[codeSpanIndex]![1] <= start) {
      codeSpanIndex += 1;
    }
    if (codeSpanIndex < codeSpans.length && end > codeSpans[codeSpanIndex]![0]) continue;
    const target = text.slice(start, end);
    const followedByOpenParen = text[end] === '(';
    if (!isScannableFileReference(target, followedByOpenParen)) continue;
    references.push({ start, end, target });
  }
  return references;
}

/** Path-only compatibility helper for filesystem operations. */
export function resolveFileHref(href: string, cwd: string | undefined): string | undefined {
  return resolveFileReference(href, cwd)?.path;
}

export type PreviewKind = 'image' | 'markdown' | 'text' | 'video' | 'audio' | 'pdf' | 'office' | 'binary';
export type DocumentPreviewFormat = 'pdf' | 'docx' | 'xlsx' | 'pptx';

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp', 'ico']);
const MARKDOWN_EXTS = new Set(['md', 'markdown', 'mdx']);
const PDF_EXTS = new Set(['pdf']);
const OFFICE_EXTS = new Set(['docx', 'xlsx', 'pptx']);
// Common video containers. Playback still depends on the codecs the runtime's
// HTML5 stack ships; an unplayable one degrades to the download fallback.
const VIDEO_EXTS = new Set(['mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi', 'mpg', 'mpeg', '3gp', 'ogv']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'opus']);
const TEXT_EXTS = new Set([
  'txt', 'log', 'csv', 'tsv', 'json', 'jsonc', 'jsonl', 'ipynb', 'xml', 'yml', 'yaml', 'toml',
  'ini', 'cfg', 'conf', 'env', 'properties', 'lock',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts', 'css', 'scss', 'less',
  'html', 'htm', 'xhtml', 'vue', 'svelte', 'astro',
  'py', 'pyi', 'rb', 'go', 'rs', 'java', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'cs',
  'swift', 'kt', 'kts', 'm', 'mm', 'php', 'pl', 'pm', 'r', 'lua', 'sql', 'graphql',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd',
  'dockerfile', 'makefile', 'cmake', 'mk', 'gradle',
  'gitignore', 'gitattributes', 'editorconfig', 'npmrc', 'nvmrc',
]);

export function basenameOf(path: string): string {
  const normalized = path.replace(/[\\/]+$/, '');
  const index = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  return index === -1 ? normalized : normalized.slice(index + 1);
}

export function extOf(path: string): string {
  const base = basenameOf(path);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) {
    // Extension-less (or dotfile) known filenames classify by their whole name.
    const lower = base.toLowerCase().replace(/^\.+/, '');
    return TEXT_EXTS.has(lower) ? lower : '';
  }
  return base.slice(dot + 1).toLowerCase();
}

/** Route a path to its preview renderer by extension. */
export function previewKindOf(path: string): PreviewKind {
  const ext = extOf(path);
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (MARKDOWN_EXTS.has(ext)) return 'markdown';
  if (TEXT_EXTS.has(ext)) return 'text';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (PDF_EXTS.has(ext)) return 'pdf';
  if (OFFICE_EXTS.has(ext)) return 'office';
  // Extension-less files are usually scripts/config; the text view degrades
  // gracefully on the rare binary one.
  if (ext === '') return 'text';
  return 'binary';
}

export function documentPreviewFormatOf(path: string): DocumentPreviewFormat | undefined {
  const ext = extOf(path);
  if (PDF_EXTS.has(ext)) return 'pdf';
  if (OFFICE_EXTS.has(ext)) return ext as Exclude<DocumentPreviewFormat, 'pdf'>;
  return undefined;
}
