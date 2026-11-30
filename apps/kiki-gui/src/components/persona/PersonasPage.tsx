/**
 * /personas — who talks to you. A persona is a global identity asset (name,
 * face, description, long-lived rules) that references a profile for how it
 * works; it carries no permissions of its own.
 *
 * List → detail, like /memory: a roster on the left (face, name, title, job),
 * the editor on the right. Below `md` one pane shows at a time. The roster's
 * selection and the "new" draft ride `?persona=` / `?new=1` so the composer's
 * "Manage personas" link and the memory page can deep-link here.
 *
 * Edits never touch running sessions: the binding freezes the persona at
 * creation, so the editor says so once, next to the save bar, instead of
 * after every save.
 *
 * Import is two-step on purpose (design §10): the card's full text is shown
 * unfolded before anything is written, because it becomes system prompt.
 *
 * The whole page writes to the connected server, so it declares that once
 * here: the five editor cards then keep their scope for assistive tech only
 * instead of repeating the same line under every heading.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Popover } from '@base-ui/react/popover';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';

import type { PersonaSummary } from '@kiki/protocol';
import { setPersonaSortBy, type PersonaSortOrder } from '@kiki/session-core/settings';

import { useI18n } from '../../i18n';
import { useLayoutPreferences } from '../../lib/layoutHooks';
import { useConnection } from '../../state/connection';
import { useAskKiki, useAskKikiWorkspace, AskKikiButton } from '../askKiki';
import { DisclosureChevron, Icon } from '../icons';
import { PAGE_WIDTH, PageHeader } from '../PageChrome';
import { LIST_TOOLS_MIN_ITEMS } from '../settings/list';
import { InlineError } from '../controls';
import { POPOVER_SURFACE_CLASS } from '../SearchableSelect';
import { floatingSurfaceZIndex } from '../../lib/uiBusy';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../ui';
import { SettingsPageScopeContext } from '../settings/SectionCard';
import { PersonaAvatar, personaAvatarOf } from './PersonaAvatar';
import { PersonaEditor } from './PersonaEditor';
import { PersonaImportDialog } from './PersonaImportDialog';
import { PersonaConversationsSection } from './PersonaConversationsSection';
import {
  orderPersonasByMode,
  PersonaSortPopover,
  reorderPersonaIds,
  useSavedPersonaOrder,
  writeSavedPersonaOrder,
} from './personaOrder';
import { matchesPersona, usePersonaList } from './usePersonas';
import { usePersonaSessionHeads } from './usePersonaSwitcherConversations';

export function PersonasPage({ onToggleSidebar }: { readonly onToggleSidebar: () => void }) {
  const { t, tp } = useI18n();
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [importing, setImporting] = useState(false);
  const [newMenuOpen, setNewMenuOpen] = useState(false);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; position: 'before' | 'after' } | null>(null);
  const newMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const layoutPrefs = useLayoutPreferences();
  const personaSortBy: PersonaSortOrder = layoutPrefs.personaSortBy ?? 'name';
  const savedOrder = useSavedPersonaOrder();
  const listQuery = usePersonaList({ includeArchived: true });
  const { ask, busy: askingKiki } = useAskKiki();
  // Personas are server-scoped, but the conversation still runs somewhere: the
  // same workspace a plain New conversation here would use.
  const kikiWorkspace = useAskKikiWorkspace();
  const askKiki = () => { void ask({ skill: 'kiki-persona', promptKey: 'persona.askKiki.prompt', location: kikiWorkspace.location }); };

  const selectedId = params.get('persona') ?? undefined;
  const creating = params.get('new') === '1';
  const viewMode = params.get('view') === 'conversations' ? 'conversations' : 'settings';

  const { client } = useConnection();
  const workspacesQuery = useQuery({
    queryKey: ['workspaces', 'catalog'],
    queryFn: () => client.listWorkspaceCatalog(),
    staleTime: 60_000,
  });

  const headsQuery = usePersonaSessionHeads({
    enabled: personaSortBy === 'activity' && (listQuery.data?.length ?? 0) > 1,
    perPersonaLimit: 10,
    privateFilter: layoutPrefs.filters.private ?? 'hide',
  });
  const activityAtById = useMemo(() => {
    const heads = headsQuery.data;
    if (heads === undefined) return undefined;
    const map = new Map<string, number>();
    for (const [personaId, bucket] of Object.entries(heads)) {
      let latest = 0;
      for (const session of bucket.items) {
        if (session.archived === true) continue;
        const ts = Date.parse(session.updated_at ?? '');
        if (Number.isFinite(ts) && ts > latest) latest = ts;
      }
      if (latest > 0) map.set(personaId, latest);
    }
    return map;
  }, [headsQuery.data]);
  const all = useMemo(
    () => orderPersonasByMode(listQuery.data ?? [], { sortBy: personaSortBy, savedOrder, activityAtById }),
    [activityAtById, listQuery.data, personaSortBy, savedOrder],
  );
  // Search is a list tool: it appears once the roster is long enough to need
  // it, and a query typed before it went away stops narrowing the list.
  const searchable = all.length >= LIST_TOOLS_MIN_ITEMS;
  const query = searchable ? search.trim() : '';
  const visible = all.filter((item) => {
    const archivedAllowed = showArchived || !item.archived || item.id === selectedId;
    const hiddenAllowed = query !== '' || showHidden || item.hidden !== true || item.id === selectedId;
    return archivedAllowed && hiddenAllowed && matchesPersona(item, query);
  });
  const activeRosterIds = useMemo(
    () => all.filter((item) => !item.archived).map((item) => item.id),
    [all],
  );
  const commitRosterOrder = (nextIds: readonly string[]) => {
    if (personaSortBy !== 'name') setPersonaSortBy('name');
    writeSavedPersonaOrder(nextIds);
  };
  const hiddenCount = all.filter((item) => !item.archived && item.hidden === true).length;
  const archivedCount = all.filter((item) => item.archived).length;
  const selected = all.find((item) => item.id === selectedId);

  const select = (id: string | undefined, options: { readonly creating?: boolean; readonly view?: 'conversations' | 'settings' } = {}) => {
    const next = new URLSearchParams(params);
    next.delete('persona');
    next.delete('new');
    if (id !== undefined) next.set('persona', id);
    if (options.creating === true) next.set('new', '1');
    if (options.view) next.set('view', options.view);
    else next.delete('view');
    setParams(next);
  };

  // A deep link to a persona that is gone (deleted elsewhere) drops back to the roster.
  useEffect(() => {
    if (listQuery.isSuccess && selectedId !== undefined && selected === undefined) select(undefined);
  }, [listQuery.isSuccess, selectedId, selected]); // eslint-disable-line react-hooks/exhaustive-deps

  const detailOpen = creating || selected !== undefined;

  return (
    <div data-personas-page className="flex min-h-0 min-w-0 flex-1 flex-col bg-paper">
      <PageHeader title={t('persona.title')} onToggleSidebar={onToggleSidebar} width="split">
        <Popover.Root open={newMenuOpen} onOpenChange={setNewMenuOpen}>
          <Popover.Trigger
            ref={newMenuTriggerRef}
            type="button"
            data-persona-new-menu-trigger
            aria-haspopup="menu"
            aria-expanded={newMenuOpen}
            className={`${SECONDARY_BUTTON} inline-flex items-center gap-1.5 pointer-coarse:min-h-11`}
          >
            <span>{t('persona.newMenu')}</span>
            <Icon
              name="chevron"
              size={12}
              className={`text-ink-faint transition-transform duration-[var(--kiki-motion-quick)] ${newMenuOpen ? '-rotate-90' : 'rotate-90'}`}
            />
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner
              anchor={newMenuTriggerRef}
              side="bottom"
              align="end"
              sideOffset={6}
              collisionPadding={8}
              positionMethod="fixed"
              style={{ zIndex: floatingSurfaceZIndex(newMenuTriggerRef.current) }}
            >
              <Popover.Popup
                role="menu"
                data-persona-new-menu
                className={`anim-enter w-44 p-1 outline-none ${POPOVER_SURFACE_CLASS}`}
              >
                <button
                  type="button"
                  role="menuitem"
                  data-persona-new
                  onClick={() => {
                    setNewMenuOpen(false);
                    select(undefined, { creating: true });
                  }}
                  className="flex w-full items-center rounded-md px-3 py-1.5 text-left text-[13px] text-ink transition-colors hover:bg-ink/[0.05] focus-visible:bg-ink/[0.05] focus-visible:outline-none pointer-coarse:min-h-11"
                >
                  {t('persona.newBlank')}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-persona-ask-kiki
                  aria-label={t('persona.askKikiAria')}
                  title={t('persona.askKikiAria')}
                  disabled={askingKiki || !kikiWorkspace.resolved}
                  onClick={() => {
                    setNewMenuOpen(false);
                    askKiki();
                  }}
                  className="flex w-full items-center rounded-md px-3 py-1.5 text-left text-[13px] text-ink transition-colors hover:bg-ink/[0.05] focus-visible:bg-ink/[0.05] focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:min-h-11"
                >
                  {t('persona.askKiki')}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  data-persona-import
                  onClick={() => {
                    setNewMenuOpen(false);
                    setImporting(true);
                  }}
                  className="flex w-full items-center rounded-md px-3 py-1.5 text-left text-[13px] text-ink transition-colors hover:bg-ink/[0.05] focus-visible:bg-ink/[0.05] focus-visible:outline-none pointer-coarse:min-h-11"
                >
                  {t('persona.import')}
                </button>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      </PageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-3 lg:px-6">
        <div className={`mx-auto pb-10 ${PAGE_WIDTH.split}`}>
          {listQuery.isPending ? (
            <p role="status" className="flex items-center gap-2 py-8 text-[13px] text-ink-faint">
              <span className="status-dot-busy h-1.5 w-1.5 rounded-full bg-accent" />
              {t('persona.loading')}
            </p>
          ) : listQuery.isError ? (
            <div data-persona-error className="py-4">
              <p className="text-[13px] leading-5 font-normal text-danger">{t('persona.loadFailed')}</p>
              <div className="mt-1"><InlineError error={listQuery.error} /></div>
              <button type="button" onClick={() => { void listQuery.refetch(); }} className={`mt-3 ${SECONDARY_BUTTON}`}>
                {t('common.retry')}
              </button>
            </div>
          ) : all.length === 0 && !creating ? (
            <PersonasEmpty
              onCreate={() => { select(undefined, { creating: true }); }}
              askKiki={(
                <AskKikiButton
                  label={t('persona.askKiki')}
                  labelAria={t('persona.askKikiAria')}
                  busy={askingKiki}
                  disabled={!kikiWorkspace.resolved}
                  testId="data-persona-empty-ask-kiki"
                  onAsk={askKiki}
                />
              )}
            />
          ) : (
            <SettingsPageScopeContext.Provider value="server">
            <div className="grid min-w-0 gap-8 md:grid-cols-[minmax(244px,0.72fr)_minmax(0,1.78fr)]" data-persona-list-detail>
              <div className={`min-w-0 ${detailOpen ? 'max-md:hidden' : ''}`}>
                <div className="mb-3 flex items-center gap-1.5">
                  {searchable ? (
                    <input
                      type="search"
                      data-persona-search
                      value={search}
                      onChange={(event) => { setSearch(event.target.value); }}
                      placeholder={t('persona.searchPlaceholder')}
                      aria-label={t('persona.searchAria')}
                      className="h-8 min-w-0 flex-1 rounded-md border border-hairline bg-paper px-3 text-[13px] text-ink outline-none transition-colors placeholder:text-ink-faint focus:border-accent pointer-coarse:h-11"
                    />
                  ) : <span className="flex-1 text-[12px] font-medium text-section-ink">{t('persona.listAria')}</span>}
                  <PersonaSortPopover
                    sortBy={personaSortBy}
                    hasCustomOrder={savedOrder.length > 0}
                    triggerClassName="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-hairline bg-paper text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-selected-ink pointer-coarse:h-11 pointer-coarse:w-11"
                  />
                </div>
                {visible.length === 0 && query !== '' ? (
                  <p className="py-6 text-[13px] text-ink-soft">{t('persona.noMatches', { query })}</p>
                ) : (
                  <ul aria-label={t('persona.listAria')} data-persona-list className="-mx-2 flex min-w-0 flex-col gap-0.5">
                    {visible.map((persona) => {
                      const canDrag = !persona.archived;
                      const isDragging = draggingId === persona.id;
                      const dropEdge = dropTarget?.id === persona.id ? dropTarget.position : undefined;
                      return (
                        <li
                          key={persona.id}
                          draggable={canDrag}
                          data-persona-roster-row={persona.id}
                          className={`relative transition-opacity ${isDragging ? 'opacity-55' : ''}`}
                          onDragStart={(event) => {
                            if (!canDrag) return;
                            event.dataTransfer.effectAllowed = 'move';
                            try { event.dataTransfer.setData('text/plain', persona.id); } catch { /* ignore */ }
                            setDraggingId(persona.id);
                          }}
                          onDragOver={(event) => {
                            if (!canDrag) return;
                            const sourceId = draggingId ?? (() => {
                              try { return event.dataTransfer.getData('text/plain') || null; } catch { return null; }
                            })();
                            if (sourceId === null || sourceId === persona.id || !activeRosterIds.includes(sourceId)) return;
                            event.preventDefault();
                            event.dataTransfer.dropEffect = 'move';
                            const rect = event.currentTarget.getBoundingClientRect();
                            const position: 'before' | 'after' = rect.height > 0
                              ? (event.clientY < rect.top + rect.height / 2 ? 'before' : 'after')
                              : (activeRosterIds.indexOf(sourceId) < activeRosterIds.indexOf(persona.id) ? 'after' : 'before');
                            if (dropTarget?.id !== persona.id || dropTarget.position !== position) {
                              setDropTarget({ id: persona.id, position });
                            }
                          }}
                          onDragLeave={(event) => {
                            if (dropTarget?.id === persona.id && !event.currentTarget.contains(event.relatedTarget as Node | null)) {
                              setDropTarget(null);
                            }
                          }}
                          onDrop={(event) => {
                            if (!canDrag) return;
                            const sourceId = draggingId ?? (() => {
                              try { return event.dataTransfer.getData('text/plain') || null; } catch { return null; }
                            })();
                            if (sourceId === null || !activeRosterIds.includes(sourceId)) return;
                            event.preventDefault();
                            const rect = event.currentTarget.getBoundingClientRect();
                            const fallbackPos: 'before' | 'after' = rect.height > 0
                              ? (event.clientY < rect.top + rect.height / 2 ? 'before' : 'after')
                              : (activeRosterIds.indexOf(sourceId) < activeRosterIds.indexOf(persona.id) ? 'after' : 'before');
                            const position = dropTarget?.id === persona.id ? dropTarget.position : fallbackPos;
                            commitRosterOrder(reorderPersonaIds(activeRosterIds, sourceId, persona.id, position));
                            setDraggingId(null);
                            setDropTarget(null);
                          }}
                          onDragEnd={() => {
                            setDraggingId(null);
                            setDropTarget(null);
                          }}
                          onKeyDown={(event) => {
                            if (!canDrag || !event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
                            const idx = activeRosterIds.indexOf(persona.id);
                            if (idx < 0) return;
                            const neighborId = event.key === 'ArrowUp' ? activeRosterIds[idx - 1] : activeRosterIds[idx + 1];
                            if (neighborId === undefined) return;
                            event.preventDefault();
                            commitRosterOrder(reorderPersonaIds(
                              activeRosterIds,
                              persona.id,
                              neighborId,
                              event.key === 'ArrowUp' ? 'before' : 'after',
                            ));
                          }}
                        >
                          {dropEdge !== undefined ? (
                            <span
                              aria-hidden
                              data-persona-drop-indicator={dropEdge}
                              className={`pointer-events-none absolute right-2 left-2 z-20 h-[2px] rounded-full bg-accent ${
                                dropEdge === 'before' ? 'top-0' : 'bottom-0'
                              }`}
                            />
                          ) : null}
                          <PersonaRow persona={persona} active={persona.id === selectedId && !creating} onOpen={() => { select(persona.id); }} />
                        </li>
                      );
                    })}
                  </ul>
                )}
                {/* Hidden and archived personas stay out of the roster until
                    asked for: quiet footer disclosures say how many there are. */}
                {hiddenCount > 0 || archivedCount > 0 ? (
                  <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
                    {hiddenCount > 0 ? (
                      <button
                        type="button"
                        data-persona-show-hidden
                        aria-expanded={showHidden}
                        onClick={() => { setShowHidden((shown) => !shown); }}
                        className="inline-flex min-h-8 items-center gap-1 rounded-sm text-[13px] leading-5 text-ink-soft transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-selected-ink pointer-coarse:min-h-11"
                      >
                        {tp('persona.hiddenRow', hiddenCount)}
                        <DisclosureChevron open={showHidden} className="text-ink-faint" />
                      </button>
                    ) : null}
                    {archivedCount > 0 ? (
                      <button
                        type="button"
                        data-persona-show-archived
                        aria-expanded={showArchived}
                        onClick={() => { setShowArchived((shown) => !shown); }}
                        className="inline-flex min-h-8 items-center gap-1 rounded-sm text-[13px] leading-5 text-ink-soft transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-selected-ink pointer-coarse:min-h-11"
                      >
                        {tp('persona.archivedRow', archivedCount)}
                        <DisclosureChevron open={showArchived} className="text-ink-faint" />
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
              <div className={`min-w-0 md:border-l md:border-hairline md:pl-8 ${detailOpen ? '' : 'max-md:hidden'}`}>
                {detailOpen ? (
                  <button type="button" data-persona-back onClick={() => { select(undefined); }} className="mb-3 inline-flex min-h-8 items-center gap-1 text-[13px] text-ink-soft hover:text-ink md:hidden pointer-coarse:min-h-11">
                    <Icon name="arrowLeft" size={14} />
                    {t('persona.back')}
                  </button>
                ) : null}
                {creating ? (
                  <div className="max-w-[760px]">
                    <PersonaEditor key="new" personaId={undefined} takenIds={new Set(all.map((item) => item.id))} onSaved={(id) => { select(id); }} onClosed={() => { select(undefined); }} />
                  </div>
                ) : selected !== undefined ? (
                  <div className="max-w-[760px] space-y-5">
                    {/* The default view leads; the conversations view keeps a
                        small face and name, since its list has no masthead and
                        the roster is off screen on narrow layouts. */}
                    <div className="flex min-w-0 items-center justify-between gap-3 border-b border-hairline">
                      <div role="tablist" aria-label={t('persona.viewModeAria')} className="flex shrink-0 items-center gap-5">
                        <button
                          type="button"
                          role="tab"
                          data-persona-view="settings"
                          aria-selected={viewMode === 'settings'}
                          onClick={() => select(selected.id, { view: 'settings' })}
                          className={`relative -mb-px pb-2.5 text-[13px] font-normal transition-colors duration-[var(--kiki-motion-quick)] focus-visible:outline-2 focus-visible:outline-selected-ink pointer-coarse:min-h-11 ${
                            viewMode === 'settings'
                              ? 'text-ink after:absolute after:inset-x-0 after:bottom-0 after:h-[1.5px] after:bg-ink'
                              : 'text-ink-soft hover:text-ink'
                          }`}
                        >
                          {t('persona.tabSettings')}
                        </button>
                        <button
                          type="button"
                          role="tab"
                          data-persona-view="conversations"
                          aria-selected={viewMode === 'conversations'}
                          onClick={() => select(selected.id, { view: 'conversations' })}
                          className={`relative -mb-px pb-2.5 text-[13px] font-normal transition-colors duration-[var(--kiki-motion-quick)] focus-visible:outline-2 focus-visible:outline-selected-ink pointer-coarse:min-h-11 ${
                            viewMode === 'conversations'
                              ? 'text-ink after:absolute after:inset-x-0 after:bottom-0 after:h-[1.5px] after:bg-ink'
                              : 'text-ink-soft hover:text-ink'
                          }`}
                        >
                          {t('persona.tabConversations')}
                        </button>
                      </div>
                      {viewMode === 'conversations' ? (
                        <span data-persona-view-identity className="flex min-w-0 items-center gap-2 pb-2 text-[13px] text-ink-soft">
                          <PersonaAvatar persona={personaAvatarOf(selected)} size={22} decorative />
                          <span className="min-w-0 truncate">{selected.name}</span>
                        </span>
                      ) : null}
                    </div>

                    {viewMode === 'conversations' ? (
                      <PersonaConversationsSection
                        persona={selected}
                        workspaceOptions={workspacesQuery.data?.items ?? []}
                      />
                    ) : (
                      <PersonaEditor
                        key={selected.id}
                        personaId={selected.id}
                        summary={selected}
                        takenIds={new Set(all.map((item) => item.id))}
                        onSaved={(id) => { select(id, { view: 'settings' }); }}
                        onClosed={() => { select(undefined); }}
                      />
                    )}
                  </div>
                ) : (
                  <p className="py-8 text-[13px] text-ink-faint">{t('persona.detailNone')}</p>
                )}
              </div>
            </div>
            </SettingsPageScopeContext.Provider>
          )}
        </div>
      </div>
      {importing ? (
        <PersonaImportDialog
          takenIds={new Set(all.map((item) => item.id))}
          onClose={() => { setImporting(false); }}
          onImported={(id) => { setImporting(false); select(id); }}
        />
      ) : null}
    </div>
  );
}

/**
 * One roster row: the face carries identity, the name reads first, the title
 * sits beside it as a quiet label, and the job is the one line that says what
 * this persona is for — the same line rooms will use to pick a speaker.
 */
function PersonaRow({ persona, active, onOpen }: { readonly persona: PersonaSummary; readonly active: boolean; readonly onOpen: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      data-persona-row={persona.id}
      aria-current={active ? 'true' : undefined}
      onClick={onOpen}
      className={`flex w-full min-w-0 items-center gap-3 rounded-lg px-2.5 py-2.5 text-left transition-[background-color,box-shadow] duration-[var(--kiki-motion-quick)] focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none pointer-coarse:min-h-14 ${
        active ? 'bg-panel ring-1 ring-hairline/80 shadow-[var(--kiki-sheet-shadow)]' : 'hover:bg-ink/[0.04]'
      }`}
    >
      <PersonaAvatar persona={personaAvatarOf(persona)} size={36} decorative className={persona.archived ? 'opacity-60' : ''} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className={`min-w-0 truncate text-[13px] leading-5 font-normal ${persona.archived && !active ? 'text-ink-soft' : 'text-ink'}`}>{persona.name}</span>
          {persona.title !== undefined ? <span className="min-w-0 shrink-[2] truncate text-[12px] text-section-ink">{persona.title}</span> : null}
          {persona.hidden === true && !persona.archived ? <span data-persona-hidden-tag className="shrink-0 text-[12px] leading-4 text-ink-faint">{t('persona.hiddenTag')}</span> : null}
          {persona.archived ? <span className="shrink-0 text-[12px] leading-4 text-ink-faint">{t('persona.archivedTag')}</span> : null}
        </span>
        {persona.job !== undefined ? <span className="truncate text-[12px] leading-4 text-ink-faint">{persona.job}</span> : null}
      </span>
    </button>
  );
}

/**
 * No personas at all: one sentence on what a persona is, and the two ways to
 * get the first one — write it, or let Kiki write it. Importing a card stays
 * in the header (or its ⋯ on a phone).
 */
function PersonasEmpty({ onCreate, askKiki }: {
  readonly onCreate: () => void;
  readonly askKiki: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div data-persona-empty className="py-10">
      <p className="max-w-[62ch] text-[13px] leading-relaxed text-ink-soft">{t('persona.emptyIntro')}</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <button type="button" onClick={onCreate} className={`${PRIMARY_BUTTON} pointer-coarse:min-h-11`}>{t('persona.new')}</button>
        {askKiki}
      </div>
    </div>
  );
}
