import type { PersonaSummary, Session } from '@kiki/protocol';
import type { SessionPrivateFilter } from '@kiki/session-core/settings';

/** The actual binding wins; metadata is the compatibility source for cold/legacy sessions. */
export function sessionPersonaId(session: Session): string | undefined {
  const bound = session.agent_config?.persona?.id;
  if (bound) return bound;
  const metadata = session.metadata;
  for (const key of ['bot_persona_id', 'room_persona_id', 'persona_id'] as const) {
    const candidate = metadata?.[key];
    if (typeof candidate === 'string' && candidate !== '') return candidate;
  }
  return undefined;
}

export function sessionMatchesPrivateFilter(
  session: Pick<Session, 'private'>,
  mode: SessionPrivateFilter = 'hide',
): boolean {
  if (mode === 'hide') return session.private !== true;
  if (mode === 'only') return session.private === true;
  return true;
}

const GENERIC_PERSONA_HOME_TITLES = new Set(['日常', 'Daily']);

/**
 * True only for an untouched, auto-created persona home draft that has zero
 * real conversation activity and no user-visible title beyond empty / default.
 * Cold `SidebarRow` projections set `message_count: 0` while preserving
 * `last_seq`, `last_prompt`, `last_turn_reason`, `title`, and live activity
 * flags, so any row with conversation activity or a real title stays visible.
 */
export function isBlankPersonaHomeDraft(
  session: Session,
  persona?: Pick<PersonaSummary, 'id' | 'name'>,
): boolean {
  if (session.busy === true || session.main_turn_active === true) return false;
  if (session.pending_interaction !== undefined && session.pending_interaction !== 'none') return false;
  if (session.execution_phase !== undefined) return false;
  if ((session.message_count ?? 0) > 0) return false;
  if ((session.last_seq ?? 0) > 0) return false;
  if ((session.last_prompt ?? '').trim() !== '') return false;
  if (session.last_turn_reason !== undefined) return false;
  if (typeof session.metadata?.['created_by_session_id'] === 'string' && session.metadata['created_by_session_id'] !== '') {
    return false;
  }
  const title = (session.title ?? '').trim();
  if (title === '') return true;
  if (GENERIC_PERSONA_HOME_TITLES.has(title)) return true;
  const personaName = persona?.name?.trim();
  if (personaName !== undefined && personaName !== '' && title === personaName) return true;
  return false;
}

/** With a directory, only the current home is hidden; replaced legacy homes stay in history. */
export function isBotOrRoomSession(
  session: Session,
  directory?: readonly Pick<PersonaSummary, 'id' | 'homeSessionId'>[],
): boolean {
  if (typeof session.metadata?.['room_member_of'] === 'string') return true;
  if (directory !== undefined) {
    return directory.some((persona) => persona.homeSessionId === session.id && sessionBelongsToPersona(session, persona.id));
  }
  return typeof session.metadata?.['bot_persona_id'] === 'string';
}

/**
 * Visibility filter for the sidebar's `Sessions` list.
 *
 * Always hides room-member seat sessions (`room_member_of`, whose address is
 * the room itself) and blank untouched auto-created persona home drafts.
 * Active/non-empty persona `homeSessionId` conversations stay visible in
 * `Sessions` so they never vanish when `SidebarPersonaSection` is collapsed,
 * truncated past the preview cap, or pointing elsewhere.
 */
export function shouldHideFromSessionGroups(
  session: Session,
  directory: readonly (Pick<PersonaSummary, 'id' | 'homeSessionId'> & { readonly name?: string })[] | undefined,
): boolean {
  if (session.archived === true) return false;
  if (typeof session.metadata?.['room_member_of'] === 'string') return true;
  if (directory === undefined) return false;
  const matched = directory.find(
    (persona) => persona.homeSessionId === session.id && sessionBelongsToPersona(session, persona.id),
  );
  if (matched === undefined) return false;
  return isBlankPersonaHomeDraft(
    session,
    matched.name !== undefined ? { id: matched.id, name: matched.name } : undefined,
  );
}

export function sessionBelongsToPersona(session: Session, personaId: string): boolean {
  return personaId !== '' && sessionPersonaId(session) === personaId;
}

/** D4 eligibility mirrors the server's persistent, idle, same-persona boundary. */
export function canSetPersonaHome(session: Session, personaId: string): boolean {
  return sessionBelongsToPersona(session, personaId)
    && !session.ephemeral && !session.archived && !session.busy
    && session.metadata?.['room_member_of'] === undefined;
}

function sessionRecencyScore(item: Session): number {
  const updated = Date.parse(item.updated_at ?? '');
  if (Number.isFinite(updated)) return updated;
  const created = Date.parse(item.created_at ?? '');
  return Number.isFinite(created) ? created : 0;
}

/**
 * Pick the fresher snapshot between two copies of the same `Session` (`id`).
 * When timestamps tie (`localTime === serverTime`), `preferredOnTie` wins so a
 * live local controller state (`busy`, `pending_interaction`) beats a cached list row.
 */
export function pickFresherSession(
  candidate: Session,
  existing: Session,
  preferCandidateOnTie = false,
): Session {
  const candTs = sessionRecencyScore(candidate);
  const existTs = sessionRecencyScore(existing);
  if (candTs !== existTs) {
    return candTs > existTs ? candidate : existing;
  }
  const candSeq = candidate.last_seq ?? 0;
  const existSeq = existing.last_seq ?? 0;
  if (candSeq !== existSeq) {
    return candSeq > existSeq ? candidate : existing;
  }
  return preferCandidateOnTie ? candidate : existing;
}

/** Coalesce duplicate `Session` records by `id`, preserving first-seen order and keeping the freshest state. */
export function dedupeSessionsById(
  items: readonly Session[],
  preferLaterOnTie = false,
): Session[] {
  if (items.length <= 1) return [...items];
  const order: string[] = [];
  const byId = new Map<string, Session>();
  for (const item of items) {
    const existing = byId.get(item.id);
    if (existing === undefined) {
      order.push(item.id);
      byId.set(item.id, item);
    } else {
      byId.set(item.id, pickFresherSession(item, existing, preferLaterOnTie));
    }
  }
  return order.map((id) => byId.get(id)!);
}

/**
 * Merge server-queried persona conversations with already-loaded client sessions
 * so the switcher renders matching loaded conversations immediately while the
 * server query is pending, keeps newly updated local sessions visible before a
 * cached server response refreshes, and never emits duplicate session IDs even
 * when multiple server/local sources overlap.
 */
export function mergePersonaConversations(
  serverItems: readonly Session[] | undefined,
  loadedSessions: readonly Session[],
  personaId: string,
): readonly Session[] {
  const matchingLoaded = dedupeSessionsById(
    loadedSessions.filter((item) => sessionBelongsToPersona(item, personaId)),
    true,
  );
  if (serverItems === undefined) return matchingLoaded;
  const dedupedServer = dedupeSessionsById(serverItems, false);
  if (matchingLoaded.length === 0) return dedupedServer;
  const loadedById = new Map(matchingLoaded.map((item) => [item.id, item]));
  const seenIds = new Set<string>();
  const merged: Session[] = [];
  for (const serverItem of dedupedServer) {
    if (seenIds.has(serverItem.id)) continue;
    seenIds.add(serverItem.id);
    const localItem = loadedById.get(serverItem.id);
    if (localItem !== undefined) {
      merged.push(pickFresherSession(localItem, serverItem, true));
    } else {
      merged.push(serverItem);
    }
  }
  for (const localItem of matchingLoaded) {
    if (!seenIds.has(localItem.id)) {
      seenIds.add(localItem.id);
      merged.push(localItem);
    }
  }
  return merged;
}

/**
 * Strip a leading `{personaName}｜` / `{personaName} · ` prefix from a sub-thread
 * title when displayed directly beneath that persona's row in the sidebar.
 */
export function compactPersonaThreadTitle(rawTitle: string, personaName: string): string {
  const trimmed = rawTitle.trim();
  const name = personaName.trim();
  if (trimmed === '' || name === '' || !trimmed.startsWith(name)) return trimmed;
  const rest = trimmed.slice(name.length).replace(/^\s*(?:[｜|·—\-:：])\s*/, '').trim();
  return rest !== '' ? rest : trimmed;
}
