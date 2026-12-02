/**
 * URL helpers for Two-Tier in-place routing across paired remote computers
 * (`/p/:connectionId/...`) and local child spaces (`/h/:homeId/...`).
 *
 * Root window conversations keep `/new`, `/s/:id`, `/rooms/:id`, `/r/:id`.
 * Paired remote computer conversations live at `/p/:connectionId/...`.
 * Authorized local child home conversations (when root window is `main`) live
 * at `/h/:homeId/...`.
 *
 * Deliberately never matches `/p/:personaId/daily` (whose 3rd segment is `daily`).
 */

import { MAIN_SPACE_ID, currentSpaceId } from './spaces';

const PLACE_SURFACE_LOOKAHEAD =
  '(?=\\/(?:new|s|rooms|r|activity|usage|capabilities|cron|memory|personas|archived|settings|p\\/[^/]+\\/daily)(?:\\/|$))';

const REMOTE_PLACE_PREFIX_RE = new RegExp(`^\\/p\\/([^/]+)${PLACE_SURFACE_LOOKAHEAD}`);
const LOCAL_HOME_PLACE_PREFIX_RE = new RegExp(`^\\/h\\/([^/]+)${PLACE_SURFACE_LOOKAHEAD}`);

export type PlaceRouteTarget =
  | {
      readonly kind: 'remote';
      readonly connectionId: string;
      readonly spaceKey: string;
      readonly scope: string;
      readonly prefix: string;
    }
  | {
      readonly kind: 'local-home';
      readonly homeId: string;
      readonly spaceKey: string;
      readonly scope: string;
      readonly prefix: string;
    };

function safeDecodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Parse either `/p/:connectionId/...` or `/h/:homeId/...` from `pathname`. */
export function parsePlaceRoute(pathname: string): PlaceRouteTarget | undefined {
  const remoteMatch = REMOTE_PLACE_PREFIX_RE.exec(pathname);
  if (remoteMatch?.[1] !== undefined) {
    const connectionId = safeDecodeSegment(remoteMatch[1]);
    if (connectionId === '') return undefined;
    return {
      kind: 'remote',
      connectionId,
      spaceKey: `remote:${connectionId}`,
      scope: `remote:${connectionId}`,
      prefix: `/p/${encodeURIComponent(connectionId)}`,
    };
  }
  const homeMatch = LOCAL_HOME_PLACE_PREFIX_RE.exec(pathname);
  if (homeMatch?.[1] !== undefined) {
    const homeId = safeDecodeSegment(homeMatch[1]);
    if (homeId === '') return undefined;
    return {
      kind: 'local-home',
      homeId,
      spaceKey: homeId,
      scope: `local:${homeId}`,
      prefix: `/h/${encodeURIComponent(homeId)}`,
    };
  }
  return undefined;
}

/**
 * Return `/p/<connectionId>`, `/h/<homeId>`, or `''` for root local.
 * Accepts a connection `scopeId` (`'remote:<id>'`, `'local:<homeId>'`, `'local'`, `'ssh:...'`),
 * `'main'`, or a bare remote `connectionId`.
 */
export function placeRoutePrefix(target: string | null | undefined): string {
  if (typeof target !== 'string') return '';
  const trimmed = target.trim();
  if (
    trimmed === '' ||
    trimmed === 'local' ||
    trimmed === MAIN_SPACE_ID ||
    trimmed === `local:${MAIN_SPACE_ID}` ||
    trimmed.startsWith('direct:') ||
    trimmed.startsWith('ssh:')
  ) {
    return '';
  }
  if (trimmed.startsWith('remote:')) {
    const connId = trimmed.slice('remote:'.length).trim();
    return connId === '' ? '' : `/p/${encodeURIComponent(connId)}`;
  }
  if (trimmed.startsWith('local:')) {
    const homeId = trimmed.slice('local:'.length).trim();
    if (homeId === '' || homeId === MAIN_SPACE_ID || homeId === currentSpaceId()) return '';
    return `/h/${encodeURIComponent(homeId)}`;
  }
  return `/p/${encodeURIComponent(trimmed)}`;
}

/** Return `/h/<homeId>` when `homeId` is a non-current child home, else `''`. */
export function localHomePlacePrefix(homeId: string | null | undefined): string {
  if (typeof homeId !== 'string') return '';
  const trimmed = homeId.trim();
  if (trimmed === '' || trimmed === MAIN_SPACE_ID || trimmed === currentSpaceId()) return '';
  return `/h/${encodeURIComponent(trimmed)}`;
}

/** Extract the paired remote `connectionId` from a `/p/:connectionId/...` pathname, if any. */
export function parsePlaceConnectionId(pathname: string): string | undefined {
  const parsed = parsePlaceRoute(pathname);
  return parsed?.kind === 'remote' ? parsed.connectionId : undefined;
}

/** Extract the local child `homeId` from a `/h/:homeId/...` pathname, if any. */
export function parsePlaceHomeId(pathname: string): string | undefined {
  const parsed = parsePlaceRoute(pathname);
  return parsed?.kind === 'local-home' ? parsed.homeId : undefined;
}

/** Strip a `/p/:connectionId` or `/h/:homeId` prefix before a supported surface/conversation segment. */
export function stripPlacePrefix(pathname: string): string {
  const remoteMatch = REMOTE_PLACE_PREFIX_RE.exec(pathname);
  if (remoteMatch !== null) {
    return pathname.slice(remoteMatch[0].length) || '/';
  }
  const homeMatch = LOCAL_HOME_PLACE_PREFIX_RE.exec(pathname);
  if (homeMatch !== null) {
    return pathname.slice(homeMatch[0].length) || '/';
  }
  return pathname;
}

/** True only for real conversation routes (`/new`, `/s/...`, `/rooms/...`, `/r/...`, `/p/:personaId/daily`, including `/p/:connectionId/...` and `/h/:homeId/...` prefixes). */
export function isConversationPathname(pathname: string): boolean {
  const clean = stripPlacePrefix(pathname);
  return (
    /^\/p\/[^/]+\/daily$/.test(clean) ||
    clean === '/new' ||
    /^\/s\/[^/]+(?:\/.*)?$/.test(clean) ||
    /^\/(?:rooms|r)\/[^/]+$/.test(clean)
  );
}

/** Build `/new`, `/p/:connectionId/new`, or `/h/:homeId/new` with an optional query string (including leading `?`). */
export function placeNewPath(target: string | null | undefined, query = ''): string {
  return `${placeRoutePrefix(target)}/new${query}`;
}

/** Build `/s/:id`, `/p/:connectionId/s/:id`, or `/h/:homeId/s/:id` with an optional subpath (e.g. `/tasks` or `/agent/...`). */
export function placeSessionPath(
  target: string | null | undefined,
  sessionId: string,
  subPath = '',
): string {
  return `${placeRoutePrefix(target)}/s/${encodeURIComponent(sessionId)}${subPath}`;
}

/** Build `/rooms/:id`, `/p/:connectionId/rooms/:id`, or `/h/:homeId/rooms/:id`. */
export function placeRoomPath(target: string | null | undefined, roomId: string): string {
  return `${placeRoutePrefix(target)}/rooms/${encodeURIComponent(roomId)}`;
}

/** Build `/r/:id`, `/p/:connectionId/r/:id`, or `/h/:homeId/r/:id`. */
export function placeRoomLinkPath(target: string | null | undefined, roomId: string): string {
  return `${placeRoutePrefix(target)}/r/${encodeURIComponent(roomId)}`;
}

/** Prefix a local conversation/surface href (`/new`, `/s/...`, `/rooms/...`, `/r/...`, `/usage`, ...) for a `spaceKey`. */
export function placeHrefForSpaceKey(spaceKey: string, localHref: string): string {
  if (parsePlaceRoute(localHref) !== undefined) return localHref;
  const normalizedHref = localHref.startsWith('/') ? localHref : `/${localHref}`;
  if (spaceKey.startsWith('remote:')) {
    const connectionId = spaceKey.slice('remote:'.length).trim();
    if (connectionId === '') return localHref;
    return `/p/${encodeURIComponent(connectionId)}${normalizedHref}`;
  }
  const rawHome = spaceKey.startsWith('local:') ? spaceKey.slice('local:'.length).trim() : spaceKey.trim();
  if (rawHome === '' || rawHome === MAIN_SPACE_ID || rawHome === currentSpaceId()) {
    return localHref;
  }
  return `/h/${encodeURIComponent(rawHome)}${normalizedHref}`;
}

const WORKSPACE_SCOPED_ROUTES: ReadonlySet<string> = new Set(['/cron', '/memory']);

/** Workspace-scoped pages open pre-filtered to the active session's workspace; the page's own switcher widens to all workspaces. */
export function scopedRoute(route: string, workspaceId: string | undefined): string {
  if (workspaceId === undefined || !WORKSPACE_SCOPED_ROUTES.has(route)) return route;
  return `${route}?workspace=${encodeURIComponent(workspaceId)}`;
}
