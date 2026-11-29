export interface ConversationLinkSpace {
  readonly connectionId?: string;
  readonly localHomeId?: string;
}

export type ConversationLink = {
  readonly kind: 'session' | 'room';
  readonly id: string;
  readonly href: string;
  readonly connectionId?: string;
  readonly localHomeId?: string;
};

function spacePrefix(space?: ConversationLinkSpace): string {
  if (space?.connectionId !== undefined && space.connectionId !== '') {
    return `/p/${encodeURIComponent(space.connectionId.toWellFormed())}`;
  }
  if (space?.localHomeId !== undefined && space.localHomeId !== '' && space.localHomeId !== 'main') {
    return `/h/${encodeURIComponent(space.localHomeId.toWellFormed())}`;
  }
  return '';
}

export function roomRefLink(roomId: string, space?: ConversationLinkSpace): string {
  return `${spacePrefix(space)}/rooms/${encodeURIComponent(roomId.toWellFormed())}`;
}

/** The in-app route for a conversation object of either kind. */
export function conversationRefLink(kind: 'session' | 'room', id: string, space?: ConversationLinkSpace): string {
  return kind === 'room' ? roomRefLink(id, space) : `${spacePrefix(space)}/s/${id}`;
}

const LOOPBACK_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '[::1]',
  '::1',
  'tauri.localhost',
  'electron.localhost',
]);

const LOCAL_APP_SCHEMES = new Set(['kiki-app:', 'tauri:', 'electron:', 'http:', 'https:']);

/** Parse in-app paths, local desktop/loopback app URLs, and their kiki:// equivalents without accepting arbitrary third-party hosts or protocols. */
export function parseConversationLink(link: string): ConversationLink | undefined {
  let path = link;
  if (link.startsWith('kiki://')) {
    try {
      const url = new URL(link);
      if (url.username !== '' || url.password !== '' || url.port !== '') return undefined;
      path = `/${url.host}${url.pathname}${url.search}${url.hash}`;
    } catch { return undefined; }
  } else if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(link)) {
    try {
      const url = new URL(link);
      if (!LOCAL_APP_SCHEMES.has(url.protocol)) return undefined;
      if (url.username !== '' || url.password !== '') return undefined;
      if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return undefined;
      path = `${url.pathname}${url.search}${url.hash}`;
    } catch { return undefined; }
  }
  const match = /^(?:\/p\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})|\/h\/([A-Za-z0-9][A-Za-z0-9_-]{0,127}))?\/(s|session|sessions|r|rooms)\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})([?#].*)?$/.exec(path);
  if (match === null) return undefined;
  const connectionId = match[1];
  const localHomeId = match[2];
  const kind = match[3] === 'r' || match[3] === 'rooms' ? 'room' : 'session';
  const id = match[4]!;
  const space: ConversationLinkSpace | undefined =
    connectionId !== undefined || localHomeId !== undefined
      ? { ...(connectionId === undefined ? {} : { connectionId }), ...(localHomeId === undefined ? {} : { localHomeId }) }
      : undefined;
  const href = conversationRefLink(kind, id, space);
  return {
    kind,
    id,
    href: href + (match[5] ?? ''),
    ...(connectionId === undefined ? {} : { connectionId }),
    ...(localHomeId === undefined ? {} : { localHomeId }),
  };
}
