/**
 * /memory — the one place memory is managed (`/api/memory/*`).
 *
 * Memory is on by default, and the nav entry is permanent either way: switched
 * off, this page is the turn-on guide (what it does, where the files live, one
 * switch); switched on, it is the entry console.
 *
 * Scope is the page's spine and stays three-way: Global, one Workspace, or one
 * Persona. Workspace and Persona pickers are searchable selects (a workspace
 * list can run to hundreds); picking one clears the other, and the choice
 * rides `?workspace=` / `?persona=` so deep links keep working. A workspace
 * scope also carries its own switch — follow global / on / off. A persona
 * scope surfaces the persona's own namespaces (its Bot home included) plus the
 * shared memory its policy reads.
 *
 * List → detail: search and a type filter narrow the list; the detail pane
 * shows the reading view with edit behind a toggle, plus pin, delete, and the
 * journal-backed history. History rows stay one line each; a row opens the
 * change in a panel with the full before/after and per-operation Undo. Deletes
 * are undoable, so the confirmation says exactly that instead of claiming
 * anything is permanent. Every write carries `expected_revision`; 40944
 * surfaces as "reload before saving" and never silently overwrites.
 *
 * The store in charge (`/memory/authority`) decides the rest. The governed
 * store adds sources, decisions and historical revisions to the detail, and a
 * separate permanent Forget behind an exact preview (memory/MemoryGovernance).
 * A read-only recovery copy stays readable with every edit control withheld.
 * Starting Kiki upgrades a file store to SQLite on its own; while the store
 * reports `migrating`, the page shows that upgrade's progress and recovery
 * (memory/MemoryUpgrade), withholds every edit and reads nothing else, because
 * the store answers no ordinary read in the meantime. It is never started
 * here. A file store that is not migrating keeps its ordinary reads and edits.
 *
 * The Inbox tab is shown whenever `approval` is `review`, any pending proposal
 * exists in the scope (including under `auto` or `off`), or a deep link targets
 * `?tab=inbox`.
 */

import { useDeferredValue, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useMemorySources, type MemorySource } from './useMemorySources';
import { MemorySharingControls } from './MemorySharingControls';
import { MemoryGardenerPanel } from './memory/MemoryGardenerPanel';
import { invalidateMemoryAdvisorReads, useMemoryAdvisor } from './memory/useMemoryAdvisor';
import { useSearchParams, type To } from 'react-router-dom';

import type { WorkspaceCatalogEntry } from '@kiki/protocol';

import { errorText } from '@kiki/session-core/i18n';

import { useI18n } from '../i18n';
import { DisclosureChevron, Icon } from './icons';
import { useMediaQuery, usePhoneMode } from '../lib/layoutHooks';
import { SettingsSelect } from './settings/SettingsPrimitives';
import { BasisLine, historyLabel, MemoryHistoryDialog, MemoryReadView, shortJournalRevision, TypeTag, ValidityLine } from './MemoryHistory';
import { memoryApplicability, parseMemoryEntry } from './memory/memoryReceipt';
import { continueMemory } from './memory/continueMemory';
import {
  ApiError,
  MEMORY_NOT_FOUND,
  MEMORY_REVISION_CONFLICT,
  MEMORY_TYPES,
  type MemoryEntry,
  type MemoryJournalRecord,
  type MemorySettings,
  type MemoryTarget,
  type MemoryType,
} from '../lib/client';
import { pushToast, pushUndoToast } from '../lib/toasts';
import { useConnection } from '../state/connection';
import { PAGE_WIDTH, PageHeader } from './PageChrome';
import { RelativeTime } from './RelativeTime';
import { InlineError } from './controls';
import { useDirtyGuard, useDirtyReporter } from './dirtyGuard';
import { INPUT, PRIMARY_BUTTON, SECONDARY_BUTTON } from './ui';
import { SearchableSelect } from './SearchableSelect';
import { segmentClass } from './WorkspaceScopeControl';
import { memoryTargetKey, personaMemoryTarget } from './persona/PersonaMemoryScope';
import { usePersonaList } from './persona/usePersonas';
import { MemoryAuthorityContext, useMemoryAuthority, useMemoryAuthorityQuery } from './memory/memoryAuthority';
import { MemoryForgetDialog, MemoryGovernancePanel, MemoryStoreStatus, MemoryWriteHold } from './memory/MemoryGovernance';
import { MemoryMigrationIssues } from './memory/MemoryUpgrade';
import { MemoryExportButton, MemoryImportButton } from './memory/MemoryMarkdown';

export const MEMORY_SETTINGS_QUERY_KEY = ['memory-settings'] as const;
/** One dirty seat for the memory editor; the guard keys everything by it. */
const MEMORY_EDITOR_DIRTY_ID = 'memory-editor';
/** Every workspace's computed effective state, whichever one the card shows. */
const MEMORY_WORKSPACE_SETTINGS_KEY = ['memory-workspace-settings'] as const;
const MEMORY_SEARCH_DEBOUNCE_MS = 200;
const MEMORY_SEARCH_MAX_CHARS = 200;
const MEMORY_SEARCH_MAX_WORDS = 10;
export const MEMORY_VIRTUALIZE_THRESHOLD = 40;

type FlatMemoryRow =
  | { readonly kind: 'heading'; readonly key: string; readonly sourceKey: string; readonly label: string; readonly count: number; readonly isFirst: boolean }
  | { readonly kind: 'entry'; readonly key: string; readonly sourceKey: string; readonly entry: MemoryEntry };

type MemorySearchValidation =
  | { readonly kind: 'empty' }
  | { readonly kind: 'valid'; readonly query: string }
  | { readonly kind: 'too-many-words' }
  | { readonly kind: 'too-long' }
  | { readonly kind: 'no-text' };

export function validateMemorySearch(raw: string): MemorySearchValidation {
  const trimmed = raw.trim();
  if (trimmed === '') return { kind: 'empty' };
  if (trimmed.length > MEMORY_SEARCH_MAX_CHARS) return { kind: 'too-long' };
  if (trimmed.split(/\s+/).length > MEMORY_SEARCH_MAX_WORDS) return { kind: 'too-many-words' };
  if (!/[\p{L}\p{N}\p{S}]/u.test(trimmed)) return { kind: 'no-text' };
  return { kind: 'valid', query: trimmed };
}

export interface MemoryPageProps {
  readonly workspaceOptions: readonly WorkspaceCatalogEntry[];
  readonly workspacesLoading?: boolean;
  readonly onNavigate: (target: To) => void;
  readonly onToggleSidebar: () => void;
}

type MemoryTab = 'entries' | 'inbox';

/** Where a scope's files live, shown verbatim in the turn-on guide. */
function storagePath(target: MemoryTarget): string {
  if (target.scope === 'persona') return `$KIKI_HOME/memory/global/personas/${target.personaId ?? ''}/`;
  if (target.scope === 'persona_workspace') return `$KIKI_HOME/memory/workspaces/${target.workspaceId ?? ''}/personas/${target.personaId ?? ''}/`;
  return target.scope === 'global'
    ? '$KIKI_HOME/memory/global/'
    : `$KIKI_HOME/memory/workspaces/${target.workspaceId ?? ''}/`;
}

/** A picked persona narrows the scope to its own namespace in that range. */
function memoryTargetOf(scope: string | undefined, personaId?: string): MemoryTarget {
  if (personaId !== undefined) return personaMemoryTarget(personaId, scope);
  return scope === undefined ? { scope: 'global' } : { scope: 'workspace', workspaceId: scope };
}

const targetKey = memoryTargetKey;

/** Row-2 object pickers: the default bordered trigger pinned to the 28px row rhythm. */
const scopePickerClass = 'flex h-7 max-w-56 items-center gap-1.5 rounded-md border border-hairline bg-paper px-2 text-[13px] text-ink outline-none transition-colors hover:border-hairline-strong focus:border-accent disabled:cursor-not-allowed disabled:bg-hairline/20 disabled:text-ink-faint';

function LeafGlyph({ className }: { readonly className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" className={className}>
      <path d="M3.4 2.6h7.2l2 2v8.8a1 1 0 0 1-1 1H3.4a1 1 0 0 1-1-1V3.6a1 1 0 0 1 1-1z" />
      <path d="M5.2 6.3h4.6M5.2 8.9h3.2" />
    </svg>
  );
}

export function MemoryPage({ workspaceOptions, workspacesLoading, onNavigate, onToggleSidebar }: MemoryPageProps) {
  const { t, locale } = useI18n();
  const { client, scopeId } = useConnection();
  const queryClient = useQueryClient();
  const [emptyKind, setEmptyKind] = useState<{ search: string; kind: 'workspace' | 'persona' }>();
  // Exactly one scope at a time: persona wins over workspace when a deep link
  // carries both. The kind buttons and object pickers are mutually exclusive —
  // choosing one clears the other's param, so the URL always names the visible scope.
  const [params, setParams] = useSearchParams();
  const rawPersona = params.get('persona');
  const personaParam = rawPersona && rawPersona.trim() !== '' ? rawPersona : undefined;
  const personasQuery = usePersonaList();
  const personas = (personasQuery.data ?? []).filter(
    (item) => !item.archived && (!item.hidden || item.id === personaParam),
  );
  const persona = personas.find((item) => item.id === personaParam);
  // While personas are still loading, honour personaParam to prevent prematurely
  // falling back to another namespace. Once loaded, an unknown/empty/archived
  // persona recovers to workspace or global.
  const hasPersonaScope = personaParam !== undefined && (personasQuery.isPending || personasQuery.isError || persona !== undefined);
  const rawWorkspace = params.get('workspace');
  const normalizedWorkspaceParam = rawWorkspace && rawWorkspace.trim() !== '' ? rawWorkspace : undefined;
  const isPlaceScope = typeof scopeId === 'string' && (scopeId.startsWith('local:') || scopeId.startsWith('remote:'));
  const missingWorkspaceInOptions =
    normalizedWorkspaceParam !== undefined &&
    !workspaceOptions.some((workspace) => workspace.id === normalizedWorkspaceParam);
  const shouldFetchPlaceCatalog =
    isPlaceScope &&
    !workspacesLoading &&
    (workspaceOptions.length === 0 || missingWorkspaceInOptions);
  // Observe App's directory query without starting a second request on root
  // routes. Inside `<PlaceClientProvider>` (`/p/:id/memory` or `/h/:id/memory`),
  // hydrate the place's workspace catalog whenever `activePlaceWorkspaces` is
  // empty or does not yet include the requested `?workspace=` deep link.
  const workspaceDirectory = useQuery({
    queryKey: isPlaceScope ? ['workspaces', 'catalog', scopeId] : ['workspaces', 'catalog'],
    queryFn: () => client.listWorkspaceCatalog(),
    enabled: shouldFetchPlaceCatalog,
  });
  const effectiveWorkspaceOptions = isPlaceScope && workspaceDirectory.data !== undefined
    ? workspaceDirectory.data.items
    : workspaceOptions.length > 0
      ? workspaceOptions
      : (workspaceDirectory.data?.items ?? []);
  const effectiveWorkspacesLoading =
    Boolean(workspacesLoading) || (shouldFetchPlaceCatalog && (workspaceDirectory.isPending || workspaceDirectory.isFetching));
  const scope = normalizedWorkspaceParam !== undefined && (effectiveWorkspacesLoading || workspaceDirectory.isError || effectiveWorkspaceOptions.some((workspace) => workspace.id === normalizedWorkspaceParam))
    ? normalizedWorkspaceParam : undefined;
  const mode = hasPersonaScope ? 'persona' : scope !== undefined ? 'workspace'
    : emptyKind?.search === params.toString() ? emptyKind.kind : 'global';
  // Persona ranges may also be a Bot home outside the directory. The hook
  // validates that range, and waits rather than treating pending as absent.
  const effectiveScope = mode === 'persona' ? normalizedWorkspaceParam : scope;
  const guard = useDirtyGuard();
  const confirmLeaveEditor = (go: () => void) => {
    if (guard?.confirmDiscard === undefined) { go(); return; }
    guard.confirmDiscard(MEMORY_EDITOR_DIRTY_ID, go);
  };
  const patchParams = (workspaceId: string | undefined, personaId: string | undefined, kind?: 'workspace' | 'persona') => {
    const updated = new URLSearchParams(params);
    updated.delete('entry');
    updated.delete('tab');
    updated.delete('inactive');
    if (workspaceId === undefined) updated.delete('workspace');
    else updated.set('workspace', workspaceId);
    if (personaId === undefined) updated.delete('persona');
    else updated.set('persona', personaId);
    const nextEmptyKind = kind !== undefined && workspaceId === undefined && personaId === undefined
      ? { search: updated.toString(), kind }
      : undefined;
    if (
      updated.toString() === params.toString()
      && nextEmptyKind?.kind === emptyKind?.kind
      && nextEmptyKind?.search === emptyKind?.search
    ) {
      return;
    }
    confirmLeaveEditor(() => {
      setEmptyKind(nextEmptyKind);
      setParams(updated);
    });
  };
  const settingsQuery = useQuery({
    queryKey: MEMORY_SETTINGS_QUERY_KEY,
    queryFn: () => client.getMemorySettings(),
    staleTime: 15_000,
  });
  const settings = settingsQuery.data;
  const authority = useMemoryAuthorityQuery();
  const memorySources = useMemorySources({
    workspaceId: effectiveScope,
    workspaces: effectiveWorkspaceOptions,
    workspacesLoading: effectiveWorkspacesLoading,
    workspacesError: workspaceDirectory.error,
    persona,
    settings,
  });
  const resolvedPersonaScope = memorySources.effectiveWorkspaceId;
  const target = memoryTargetOf(resolvedPersonaScope, persona?.id);
  const missingObject = (mode === 'workspace' && scope === undefined) || (mode === 'persona' && persona === undefined);
  const objectLoading = mode === 'workspace' ? effectiveWorkspacesLoading : mode === 'persona' && personasQuery.isPending;
  const scopeError = (mode === 'persona' ? personasQuery.error : null)
    ?? (mode === 'workspace' && missingObject ? workspaceDirectory.error : null)
    ?? memorySources.error;
  // A Bot's home may live outside the workspace directory, so it joins the
  // memory-range options explicitly to keep that slice reachable.
  const botHomeId = memorySources.botWorkspaceId;
  const shardOptions = [
    { value: '', label: t('memory.shard.longterm') },
    ...effectiveWorkspaceOptions.map((workspace) => ({ value: workspace.id, label: workspace.name, hint: workspace.root, keywords: workspace.id })),
    ...(botHomeId !== undefined && !effectiveWorkspaceOptions.some((workspace) => workspace.id === botHomeId)
      ? [{ value: botHomeId, label: t('memory.source.botHome'), hint: memorySources.personaSnapshot?.definition.homeWorkspace ?? '', keywords: botHomeId }]
      : []),
  ];
  const globalEnabled = settings?.enabled === true;
  const workspaceOverride = scope === undefined ? null : settings?.workspaces?.[scope] ?? null;
  const scopeEnabled = scope === undefined ? globalEnabled : globalEnabled && workspaceOverride !== false;

  const applySettings = (next: MemorySettings) => {
    queryClient.setQueryData(MEMORY_SETTINGS_QUERY_KEY, next);
  };
  const globalToggle = useMutation({
    mutationFn: (enabled: boolean) => client.patchMemorySettings({ enabled }),
    // Every workspace's effective state is computed from this switch, including
    // the ones no card is showing. Re-reading only the settings key would leave
    // a cached `effective_enabled` contradicting the switch that was just turned.
    onSuccess: async (next) => {
      applySettings(next);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: MEMORY_WORKSPACE_SETTINGS_KEY }),
        invalidateMemoryAdvisorReads(queryClient),
      ]);
    },
    onError: (error: unknown) => {
      pushToast({ tone: 'error', text: t('memory.toggleFailed', { detail: errorText(locale, error) }) });
    },
  });
  const workspaceToggle = useMutation({
    mutationFn: (enabled: boolean | null) => client.patchWorkspaceMemorySettings(scope!, enabled),
    // The settings page's workspace card holds this workspace's own computed
    // read, and this page is the other entry that writes that field. Only this
    // workspace moved, so only this workspace's read is re-read; the global
    // settings and advisor reads still are, because their `workspaces` map and
    // effective status are what this page and the header render from.
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: MEMORY_SETTINGS_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: [...MEMORY_WORKSPACE_SETTINGS_KEY, scope!] }),
        invalidateMemoryAdvisorReads(queryClient),
      ]);
    },
    onError: (error: unknown) => {
      pushToast({ tone: 'error', text: t('memory.toggleFailed', { detail: errorText(locale, error) }) });
    },
  });

  const scopeViewRef = useRef<MemoryScopeViewHandle>(null);
  // "New memory" acts on the scope on screen, so it is offered exactly when
  // that scope's list is: memory on, the scope resolved and readable.
  const scopeViewMounted = settings !== undefined && globalEnabled && scopeError === null
    && !((missingObject && objectLoading) || memorySources.loading) && !missingObject;

  return (
    <MemoryAuthorityContext.Provider value={authority}>
    <div data-memory-page className="flex min-h-0 min-w-0 flex-1 flex-col bg-paper">
      {/* The header holds the title and the one way to add to this page; the
          state of memory reads as a sentence right under it, and the
          advisor's switch lives in Settings › Memory with the other defaults. */}
      <PageHeader title={t('memory.title')} onToggleSidebar={onToggleSidebar} width="split">
        {scopeViewMounted ? (
          <div className="flex items-center gap-2">
            <button
              type="button"
              data-memory-gardener-open
              disabled={!authority.writable}
              onClick={() => { scopeViewRef.current?.openGardener(); }}
              className={`${SECONDARY_BUTTON} h-8 pointer-coarse:min-h-11`}
            >
              {t('memory.gardener.button')}
            </button>
            <button
              type="button"
              data-memory-new
              disabled={!authority.writable}
              onClick={() => { scopeViewRef.current?.startCreate(); }}
              className={`${PRIMARY_BUTTON} h-8 pointer-coarse:min-h-11`}
            >
              {t('memory.new')}
            </button>
          </div>
        ) : null}
      </PageHeader>
      <div className="shrink-0 px-4 lg:px-6">
        <div data-memory-status role="status" className={`mx-auto flex w-full ${PAGE_WIDTH.split} flex-wrap items-center gap-x-3 gap-y-1 pb-2 text-[12px] text-ink-faint`}>
          {settingsQuery.isPending && settings === undefined ? (
            <span>{t('memory.loading')}</span>
          ) : settingsQuery.isError && settings === undefined ? null : settingsQuery.isError ? (
            <span className="text-ink-soft">{t('st.memory.loadFailed', { detail: errorText(locale, settingsQuery.error) })}</span>
          ) : globalEnabled ? (
            <MemoryOnSentence workspaceId={scope} />
          ) : (
            <span>{t('st.memory.disabled')}</span>
          )}
          {globalEnabled && scope !== undefined && workspaceOverride === false ? (
            <span data-memory-workspace-disabled className="font-normal text-amber-ink">{t('st.memory.workspaceDisabled')}</span>
          ) : null}
          {settings !== undefined ? <MemoryStoreStatus /> : null}
          <button type="button" data-memory-open-settings onClick={() => { onNavigate(`/settings/memory${scope === undefined ? '' : `?workspace=${encodeURIComponent(scope)}`}`); }} className="rounded-sm font-normal text-ink-soft underline-offset-2 transition-colors hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-selected-ink sm:ml-auto">
            {t('st.memory.settingsLink')}
          </button>
        </div>
      </div>
      {settings === undefined && settingsQuery.isPending ? (
        <p data-memory-loading role="status" className={`mx-auto flex w-full ${PAGE_WIDTH.split} items-center gap-2 px-4 py-12 text-[13px] text-ink-faint lg:px-6`}>
          <span className="status-dot-busy h-1.5 w-1.5 rounded-full bg-accent" />
          {t('memory.loading')}
        </p>
      ) : settings === undefined && settingsQuery.isError ? (
        <div data-memory-settings-error role="alert" className={`mx-auto w-full ${PAGE_WIDTH.split} px-4 py-8 lg:px-6`}>
          <p className="text-[13px] leading-5 font-normal text-danger">{t('memory.loadFailed')}</p>
          <div className="mt-1"><InlineError error={settingsQuery.error} /></div>
          <button type="button" onClick={() => { void settingsQuery.refetch(); }} className={`mt-3 ${SECONDARY_BUTTON}`}>
            {t('common.retry')}
          </button>
        </div>
      ) : !globalEnabled ? (
        <MemoryIntro
          loading={settingsQuery.isPending}
          busy={globalToggle.isPending}
          onEnable={() => { globalToggle.mutate(true); }}
        />
      ) : (
        <>
          <div className="shrink-0 px-4 lg:px-6">
            <div className={`mx-auto flex w-full ${PAGE_WIDTH.split} flex-wrap items-end gap-x-4 gap-y-2 border-b border-hairline`}>
              <div role="group" aria-label={t('memory.scope.aria')} data-anchor="memory-scope" data-memory-scope-kind={mode} className="flex min-w-0 items-center gap-1">
                <button
                  type="button"
                  data-memory-kind="workspace"
                  aria-pressed={mode === 'workspace'}
                  onClick={() => { if (mode !== 'workspace') patchParams(effectiveWorkspaceOptions.find((workspace) => workspace.id === scope)?.id ?? effectiveWorkspaceOptions[0]?.id, undefined, 'workspace'); }}
                  className={`-mb-px inline-flex min-h-9 shrink-0 items-center border-b-2 px-3 py-1.5 text-[13px] leading-5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-selected-ink/40 disabled:cursor-not-allowed disabled:opacity-60 pointer-coarse:min-h-11 ${
                    mode === 'workspace'
                      ? 'border-ink font-normal text-ink'
                      : 'border-transparent text-ink-soft hover:border-hairline-strong hover:text-ink'
                  }`}
                >
                  {t('memory.scope.workspace')}
                </button>
                <button
                  type="button"
                  data-memory-kind="global"
                  aria-pressed={mode === 'global'}
                  onClick={() => { patchParams(undefined, undefined); }}
                  className={`-mb-px inline-flex min-h-9 shrink-0 items-center border-b-2 px-3 py-1.5 text-[13px] leading-5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-selected-ink/40 pointer-coarse:min-h-11 ${
                    mode === 'global'
                      ? 'border-ink font-normal text-ink'
                      : 'border-transparent text-ink-soft hover:border-hairline-strong hover:text-ink'
                  }`}
                >
                  {t('memory.scope.global')}
                </button>
                <button
                  type="button"
                  data-memory-kind="persona"
                  aria-pressed={mode === 'persona'}
                  onClick={() => { if (mode !== 'persona') patchParams(undefined, persona?.id ?? personas[0]?.id, 'persona'); }}
                  className={`-mb-px inline-flex min-h-9 shrink-0 items-center border-b-2 px-3 py-1.5 text-[13px] leading-5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-selected-ink/40 pointer-coarse:min-h-11 ${
                    mode === 'persona'
                      ? 'border-ink font-normal text-ink'
                      : 'border-transparent text-ink-soft hover:border-hairline-strong hover:text-ink'
                  }`}
                >
                  {t('memory.scope.persona')}
                </button>
              </div>
              {mode !== 'global' ? (
                <div data-memory-scope-target={mode} className="flex w-full flex-wrap items-center gap-x-4 gap-y-2 pb-1.5 md:w-auto">
                  {mode === 'workspace' ? (
                    <SearchableSelect
                      id="memory-workspace-picker"
                      ariaLabel={t('memory.workspace.aria')}
                      options={effectiveWorkspaceOptions.map((workspace) => ({ value: workspace.id, label: workspace.name, hint: workspace.root, keywords: workspace.id }))}
                      value={memorySources.effectiveWorkspaceId ?? ''}
                      disabled={effectiveWorkspaceOptions.length === 0}
                      triggerLabel={memorySources.rangeError !== null || (missingObject && workspaceDirectory.isError) ? t('memory.loadFailed') : memorySources.rangeLoading || (missingObject && effectiveWorkspacesLoading) ? t('memory.workspace.loading') : effectiveWorkspaceOptions.length === 0 ? t('memory.workspace.empty') : undefined}
                      onChange={(next) => { patchParams(next, undefined); }}
                      emptyText={t('memory.workspace.aria')}
                      searchPlaceholder={t('memory.workspace.search')}
                      density="compact"
                      buttonClassName={scopePickerClass}
                    />
                  ) : null}
                  {mode === 'workspace' && memorySources.effectiveWorkspaceId !== undefined ? (
                    <div className="flex min-w-0 items-center gap-2" data-memory-workspace-switch>
                      <span className="shrink-0 text-[12px] text-ink-faint">{t('memory.ws.label')}</span>
                      <div role="group" aria-label={t('memory.ws.label')} className="flex items-center gap-0.5 rounded-[9px] border border-hairline bg-paper p-0.5">
                        {([[null, 'memory.ws.follow'], [true, 'memory.ws.on'], [false, 'memory.ws.off']] as const).map(([value, key]) => {
                          const active = workspaceOverride === value;
                          return (
                            <button
                              key={String(value)}
                              type="button"
                              data-memory-ws-option={String(value)}
                              aria-pressed={active}
                              disabled={workspaceToggle.isPending}
                              onClick={() => { if (!active) workspaceToggle.mutate(value); }}
                              className={`${segmentClass(active, 'h-7 px-3 text-[13px]')} disabled:cursor-not-allowed disabled:opacity-60`}
                            >
                              {t(key)}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                  {mode === 'persona' ? (
                    <>
                      <SearchableSelect
                        id="memory-persona-picker"
                        ariaLabel={t('memory.persona.aria')}
                        options={personas.map((item) => ({ value: item.id, label: item.name, description: item.title ?? item.job }))}
                        value={persona?.id ?? ''}
                        disabled={personas.length === 0}
                        triggerLabel={personasQuery.isPending ? t('memory.persona.loading') : personasQuery.isError ? t('memory.loadFailed') : personas.length === 0 ? t('memory.persona.empty') : undefined}
                        onChange={(next) => { patchParams(undefined, next); }}
                        emptyText={t('memory.persona.aria')}
                        searchPlaceholder={t('memory.persona.search')}
                        hideFilter={personas.length <= 8}
                        buttonClassName={scopePickerClass}
                      />
                      {persona !== undefined ? (
                        <div className="flex min-w-0 items-center gap-2" data-memory-shard>
                          <span className="shrink-0 text-[12px] text-ink-faint">{t('memory.shard.label')}</span>
                          <SearchableSelect
                            id="memory-shard-picker"
                            ariaLabel={t('memory.shard.label')}
                            options={shardOptions}
                            value={resolvedPersonaScope ?? ''}
                            triggerLabel={memorySources.rangeError !== null ? t('memory.loadFailed') : memorySources.rangeLoading ? t('memory.workspace.loading') : undefined}
                            onChange={(next) => { patchParams(next === '' ? undefined : next, personaParam); }}
                            searchPlaceholder={t('memory.workspace.search')}
                            density="compact"
                            buttonClassName={scopePickerClass}
                          />
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </div>
              ) : null}
              {persona !== undefined && memorySources.personaSnapshot !== undefined ? <MemorySharingControls key={persona.id} snapshot={memorySources.personaSnapshot} /> : null}
            </div>
          </div>
          {scopeError !== null ? (
            <div role="alert" className={`mx-auto w-full ${PAGE_WIDTH.split} px-4 py-6 text-[13px] text-danger lg:px-6`}>
              <p className="font-normal text-danger">{t('memory.loadFailed')}</p>
              <div className="mt-1"><InlineError error={scopeError} /></div>
              <button
                type="button"
                data-memory-scope-retry
                disabled={((memorySources.rangeError !== null || (mode === 'workspace' && missingObject)) && workspaceDirectory.isFetching) || (mode === 'persona' && personasQuery.isError && personasQuery.isFetching)}
                onClick={() => {
                  if (mode === 'persona' && personasQuery.isError) void personasQuery.refetch();
                  if (memorySources.rangeError !== null || (mode === 'workspace' && missingObject)) void workspaceDirectory.refetch();
                  memorySources.retry();
                }}
                className={`mt-3 ${SECONDARY_BUTTON}`}
              >
                {t('common.retry')}
              </button>
            </div>
          ) : (missingObject && objectLoading) || memorySources.loading ? (
            <p data-memory-scope-loading role="status" className={`mx-auto flex w-full ${PAGE_WIDTH.split} items-center gap-2 px-4 py-8 text-[13px] text-ink-faint lg:px-6`}>
              <span className="status-dot-busy h-1.5 w-1.5 rounded-full bg-accent" />
              {t(memorySources.rangeLoading || mode === 'workspace' ? 'memory.workspace.loading' : missingObject ? 'memory.persona.loading' : 'memory.loading')}
            </p>
          ) : missingObject ? (
            <p data-memory-scope-empty className={`mx-auto w-full ${PAGE_WIDTH.split} px-4 py-8 text-[13px] text-ink-faint lg:px-6`}>{t(mode === 'workspace' ? 'memory.workspace.empty' : 'memory.persona.empty')}</p>
          ) : (
            <MemoryScopeView
              key={targetKey(target)}
              ref={scopeViewRef}
              target={target}
              sources={memorySources.sources}
              enabled={scopeEnabled}
              review={settings?.approval === 'review'}
              onOpenSession={(sessionId) => { onNavigate(`/s/${sessionId}`); }}
            />
          )}
        </>
      )}
    </div>
    </MemoryAuthorityContext.Provider>
  );
}

/**
 * The state of memory as one sentence under the header: on, where it is kept,
 * and which model picks the entries each turn. The advisor's own switch is a
 * default and lives in Settings › Memory; here only a problem with it is
 * named, as a word, because that is the one thing the reader may need to act
 * on. The read is the one the settings card and the old header switch share.
 */
function MemoryOnSentence({ workspaceId }: { readonly workspaceId?: string }) {
  const { t } = useI18n();
  const advisor = useMemoryAdvisor(workspaceId);
  const { view } = advisor;
  const status = advisor.data?.advisor_status;
  const config = advisor.data?.advisor;
  const model = view.kind === 'on'
    ? status?.model ?? status?.source_status?.model ?? config?.source?.model ?? config?.selector?.model
    : undefined;
  return (
    <>
      <span data-memory-status-sentence>{model !== undefined ? t('memory.status.on', { model }) : t('memory.status.onNoAdvisor')}</span>
      {view.on && (view.kind === 'unconfigured' || view.kind === 'problem') ? (
        <span
          data-memory-advisor-state
          role="status"
          aria-label={`${t('memory.advisor.headerLabel')} · ${t(view.stateKey)}`}
          title={`${t('memory.advisor.headerLabel')} · ${t(view.stateKey)}`}
          className={`inline-flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 text-[12px] leading-4 font-normal ${
            view.tone === 'danger' ? 'bg-danger/10 text-danger' : 'bg-amber-card text-amber-ink'
          }`}
        >
          <Icon name="partial" size={12} />
          <span>{t('memory.advisor.headerLabel')} · {t(view.stateKey)}</span>
        </span>
      ) : null}
    </>
  );
}

/**
 * Off state: what memory does, where it is kept, one switch. Deliberately
 * three lines — a page of prose here would be the wrong first impression for a
 * feature whose whole promise is that it stays quiet.
 */
function MemoryIntro({
  loading,
  busy,
  onEnable,
}: {
  readonly loading: boolean;
  readonly busy: boolean;
  readonly onEnable: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-10 lg:px-6" data-memory-intro>
      <div className="mx-auto max-w-[560px]">
        <span className="flex h-11 w-11 items-center justify-center rounded-full border border-hairline bg-panel text-ink-faint">
          <LeafGlyph className="h-5 w-5" />
        </span>
        <h2 className="mt-4 font-sans text-[18px] leading-[26px] font-bold text-ink">{t('memory.off.title')}</h2>
        <p className="mt-2 max-w-[52ch] text-[13px] leading-relaxed text-ink-soft">{t('memory.off.body')}</p>
        <p className="mt-2 text-[12px] leading-relaxed text-ink-faint">
          {t('memory.off.storage', { path: storagePath({ scope: 'global' }) })}
        </p>
        <div className="mt-5">
          <button
            type="button"
            data-memory-enable
            disabled={loading || busy}
            onClick={onEnable}
            className={PRIMARY_BUTTON}
          >
            {t('memory.toggle')}
          </button>
        </div>
      </div>
    </div>
  );
}

/** What the page header's actions reach into the scope view for. */
interface MemoryScopeViewHandle {
  /** Open an empty editor, asking first when another draft is unsaved. */
  readonly startCreate: () => void;
  /** Open the read-only memory gardener audit drawer for the current scope. */
  readonly openGardener: () => void;
}

function MemoryScopeView({
  ref,
  target,
  sources,
  enabled,
  review,
  onOpenSession,
}: {
  readonly ref?: Ref<MemoryScopeViewHandle>;
  readonly target: MemoryTarget;
  readonly sources: readonly MemorySource[];
  readonly enabled: boolean;
  readonly review: boolean;
  readonly onOpenSession: (sessionId: string) => void;
}) {
  const { t, tp, locale } = useI18n();
  const phone = usePhoneMode();
  const isDesktopSplit = useMediaQuery('(min-width: 1024px)');
  const { client } = useConnection();
  const queryClient = useQueryClient();
  const { state: authorityState, kind } = useMemoryAuthority();
  // The store answers no ordinary read until its automatic upgrade is done.
  const upgrading = kind === 'migrating';
  const [params] = useSearchParams();
  const linkedEntry = params.get('entry');
  const linkedTab = params.get('tab');
  const linkedInactive = params.get('inactive') === 'true';
  const namespace = targetKey(target);
  const [tab, setTab] = useState<MemoryTab>(linkedTab === 'inbox' ? 'inbox' : 'entries');
  const [gardenerOpen, setGardenerOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [composing, setComposing] = useState(false);
  const [typeFilter, setTypeFilter] = useState<MemoryType | 'all'>('all');
  const [showInactive, setShowInactive] = useState(linkedInactive);
  const [selectedId, setSelectedId] = useState<string | null>(linkedEntry === null ? null : `${namespace}:${linkedEntry}`);
  const selectionOriginRef = useRef<'none' | 'auto' | 'explicit'>(linkedEntry === null ? 'none' : 'explicit');
  const autoSeededContextRef = useRef<string | null>(null);
  const wasDesktopRef = useRef(isDesktopSplit);
  const browseContextKey = `${namespace}|${debouncedSearch}|${typeFilter}|${showInactive ? '1' : '0'}|${tab}`;
  useEffect(() => {
    if (composing) return;
    const next = validateMemorySearch(search);
    if (next.kind === 'empty') {
      setDebouncedSearch('');
      return;
    }
    if (next.kind !== 'valid') return;
    const timer = setTimeout(() => {
      setDebouncedSearch(next.query);
    }, MEMORY_SEARCH_DEBOUNCE_MS);
    return () => { clearTimeout(timer); };
  }, [search, composing]);
  useEffect(() => {
    if (linkedEntry === null) return;
    selectionOriginRef.current = 'explicit';
    setSelectedId(`${namespace}:${linkedEntry}`);
    setSearch('');
    setDebouncedSearch('');
    setTypeFilter('all');
    setCreating(false);
    setShowInactive(linkedInactive);
    setTab(linkedTab === 'inbox' ? 'inbox' : 'entries');
  }, [linkedEntry, linkedInactive, linkedTab, namespace]);
  const [creating, setCreating] = useState(false);
  const guard = useDirtyGuard();

  /** Leave the open editor. An unsaved draft asks first, through the app-wide
   *  confirmation seat already used by the other editors on this page. */
  const leaveEditor = (go: () => void) => {
    if (guard === null) { go(); return; }
    guard.confirmDiscard?.(MEMORY_EDITOR_DIRTY_ID, go);
    if (guard.confirmDiscard === undefined) go();
  };
  useImperativeHandle(ref, () => ({
    startCreate: () => {
      leaveEditor(() => {
        selectionOriginRef.current = 'none';
        setSelectedId(null);
        setCreating(true);
      });
    },
    openGardener: () => {
      setGardenerOpen(true);
    },
  }));

  const lists = useQueries({ queries: sources.map((source) => {
    const queryKey = ['memory', targetKey(source.target), { search: debouncedSearch, typeFilter, showInactive }];
    return {
      queryKey,
      queryFn: ({ signal }: { signal: AbortSignal }) => continueMemory(
        (cursor) => client.listMemory(source.target, cursor === undefined ? {
          mode: debouncedSearch === '' ? 'list' : 'search', query: debouncedSearch,
          type: typeFilter === 'all' ? undefined : typeFilter,
          include_inactive: showInactive, page_size: 20,
          statuses: showInactive ? ['active', 'superseded', 'archived'] : ['active'],
        } : { cursor }, signal),
        (page) => queryClient.setQueryData(queryKey, page), signal,
      ),
      enabled: !upgrading,
      staleTime: 5_000, retry: false,
    };
  }) });
  const listQuery = {
    isPending: lists.every((query) => query.data === undefined) && lists.some((query) => query.isPending),
    isError: lists.some((query) => query.isError),
    error: lists.find((query) => query.isError)?.error,
    data: lists.some((query) => query.data !== undefined) ? true : undefined,
    refetch: () => Promise.all(lists.map((query) => query.refetch())),
  };
  const inboxQuery = useQuery({
    queryKey: ['memory-inbox', targetKey(target)],
    queryFn: ({ signal }) => continueMemory(
      (cursor) => client.memoryInbox(target, cursor === undefined ? { page_size: 20 } : { cursor }, signal),
      (page) => queryClient.setQueryData(['memory-inbox', targetKey(target)], page), signal,
    ),
    enabled: !upgrading,
    staleTime: 5_000, retry: false,
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['memory'] });
    void queryClient.invalidateQueries({ queryKey: ['memory-journal'] });
    void queryClient.invalidateQueries({ queryKey: ['memory-related'] });
    void queryClient.invalidateQueries({ queryKey: ['memory-inbox'] });
  };
  // Stabilize list data snapshots so typing in search does not re-flatten 10k entries per keystroke.
  const listDataCacheRef = useRef<{
    readonly sources: readonly MemorySource[];
    readonly pages: readonly (typeof lists[number]['data'])[];
    readonly groups: readonly (MemorySource & { readonly entries: readonly MemoryEntry[] })[];
    readonly entries: readonly { readonly entry: MemoryEntry; readonly source: MemorySource; readonly key: string }[];
    readonly entriesByKey: ReadonlyMap<string, { readonly entry: MemoryEntry; readonly source: MemorySource; readonly key: string }>;
    readonly flatRows: readonly FlatMemoryRow[];
    readonly inactiveCount: number;
  } | null>(null);
  const currentPages = lists.map((query) => query.data);
  const prevCache = listDataCacheRef.current;
  const cacheHit = prevCache !== null
    && prevCache.sources === sources
    && prevCache.pages.length === currentPages.length
    && prevCache.pages.every((page, index) => page === currentPages[index]);
  let snapshot = prevCache;
  if (!cacheHit || snapshot === null) {
    const nextGroups = sources.map((source, index) => ({
      ...source,
      entries: (currentPages[index]?.items ?? []).filter((entry) => entry.status !== 'pending'),
    }));
    const nextEntries: { readonly entry: MemoryEntry; readonly source: MemorySource; readonly key: string }[] = [];
    const nextEntriesByKey = new Map<string, { readonly entry: MemoryEntry; readonly source: MemorySource; readonly key: string }>();
    const nextFlatRows: FlatMemoryRow[] = [];
    let nextInactiveCount = 0;
    let firstGroup = true;
    for (const group of nextGroups) {
      if (group.entries.length === 0) continue;
      const sourceKey = targetKey(group.target);
      nextFlatRows.push({
        kind: 'heading',
        key: `source:${sourceKey}`,
        sourceKey,
        label: group.label,
        count: group.entries.length,
        isFirst: firstGroup,
      });
      firstGroup = false;
      for (const entry of group.entries) {
        const key = `${sourceKey}:${entry.id}`;
        const item = { entry, source: group, key };
        nextEntries.push(item);
        nextEntriesByKey.set(key, item);
        nextFlatRows.push({ kind: 'entry', key, sourceKey, entry });
        if (entry.status === 'archived' || entry.status === 'superseded') nextInactiveCount += 1;
      }
    }
    snapshot = {
      sources,
      pages: currentPages,
      groups: nextGroups,
      entries: nextEntries,
      entriesByKey: nextEntriesByKey,
      flatRows: nextFlatRows,
      inactiveCount: nextInactiveCount,
    };
    listDataCacheRef.current = snapshot;
  }
  const { groups, entries, entriesByKey, flatRows, inactiveCount } = snapshot;
  const deferredFlatRows = useDeferredValue(flatRows);
  const inbox = inboxQuery.data?.items ?? [];
  const readingEntries = lists.some((query) => query.isFetching || query.data?.coverage?.exhausted === false);
  const readingInbox = inboxQuery.isFetching || inboxQuery.data?.coverage?.exhausted === false;
  const coverageWarnings = tab === 'inbox' ? inboxQuery.data?.coverage?.warnings ?? [] : lists.flatMap((query, index) => (query.data?.coverage?.warnings ?? []).map((warning) => `${sources[index]!.label}: ${warning}`));
  const coverageIncomplete = (tab === 'inbox' ? [inboxQuery.data] : lists.map((query) => query.data)).some((page) => page?.coverage?.complete === false);
  const readError = tab === 'inbox' ? inboxQuery.error : listQuery.error;
  // One reading of "now" for the whole list, so two rows cannot disagree about
  // whether the same check has run out.
  const now = Date.now();
  // Namespace is part of identity: copied/imported memories can share an id.
  const selected = selectedId === null ? undefined : entriesByKey.get(selectedId);
  const selectedDetail = useQuery({
    queryKey: ['memory-detail', selected?.key, selected?.entry.revision],
    queryFn: () => client.getMemory(selected!.source.target, selected!.entry.id),
    enabled: selected?.entry.content_complete === false,
    gcTime: 0,
  });
  const selectedEntry = selected?.entry.content_complete === false ? selectedDetail.data : selected?.entry;
  useEffect(() => {
    // Nothing is read while the store upgrades, so an absent row is not proof the entry is gone.
    if (!upgrading && !readingEntries && !listQuery.isError && !coverageIncomplete && selectedId !== null && selected === undefined) {
      selectionOriginRef.current = 'none';
      setSelectedId(null);
    }
  }, [upgrading, readingEntries, listQuery.isError, coverageIncomplete, selectedId, selected]);

  /** The entries tab is a two-pane ledger; the inbox is one reading column. */
  const ledger = tab !== 'inbox';

  // On desktop split (`>= 1024px` / `lg`), seed the first visible entry once per
  // settled browse context so the right detail pane never opens as an empty void.
  // Never override an explicit selection, deep link, pending inbox, loading/error
  // state, creation flow, or dirty edit.
  useEffect(() => {
    if (!isDesktopSplit || !ledger) return;
    if (upgrading || listQuery.isPending || readingEntries || listQuery.isError || coverageIncomplete) return;
    if (selectedId !== null || linkedEntry !== null || creating || guard?.dirty) return;
    if (entries.length === 0) return;
    if (autoSeededContextRef.current === browseContextKey) return;
    autoSeededContextRef.current = browseContextKey;
    selectionOriginRef.current = 'auto';
    setSelectedId(entries[0]!.key);
  }, [
    isDesktopSplit,
    ledger,
    upgrading,
    listQuery.isPending,
    readingEntries,
    listQuery.isError,
    coverageIncomplete,
    selectedId,
    linkedEntry,
    creating,
    guard?.dirty,
    entries,
    browseContextKey,
  ]);

  // Narrowing from desktop split to single-column must not open a synthetic
  // mobile detail sheet for an entry the user never explicitly clicked.
  useEffect(() => {
    const narrowed = wasDesktopRef.current && !isDesktopSplit;
    wasDesktopRef.current = isDesktopSplit;
    if (narrowed && selectionOriginRef.current === 'auto' && !creating && !guard?.dirty) {
      selectionOriginRef.current = 'none';
      setSelectedId(null);
    }
  }, [isDesktopSplit, creating, guard?.dirty]);
  const searchValidation = validateMemorySearch(search);
  const searchHint = searchValidation.kind === 'too-many-words'
    ? (locale === 'zh' ? '最多输入 10 个关键词。' : 'Use at most 10 words to search memory.')
    : searchValidation.kind === 'too-long'
      ? (locale === 'zh' ? '搜索词不能超过 200 个字符。' : 'Use at most 200 characters to search memory.')
      : searchValidation.kind === 'no-text'
        ? (locale === 'zh' ? '请输入文字或数字关键词进行搜索。' : 'Enter letters or numbers to search memory.')
        : null;
  const filtersActive = debouncedSearch !== '' || typeFilter !== 'all' || showInactive;

  const detail = creating ? (
    <MemoryEditor
      target={target}
      entry={undefined}
      onDone={(entry) => {
        setCreating(false);
        if (entry !== undefined) {
          selectionOriginRef.current = 'explicit';
          setSelectedId(`${targetKey(target)}:${entry.id}`);
        }
        refresh();
      }}
    />
  ) : selected !== undefined && selectedEntry !== undefined ? (
    <MemoryDetail
      key={selected.key}
      target={selected.source.target}
      sourceLabel={selected.source.label}
      entry={selectedEntry}
      now={now}
      onOpenSession={onOpenSession}
      onChanged={refresh}
      onClosed={() => {
        selectionOriginRef.current = 'none';
        autoSeededContextRef.current = browseContextKey;
        setSelectedId(null);
      }}
      onOpenCoveredBy={
        selected.entry.covered_by !== undefined &&
        entriesByKey.has(`${targetKey(selected.source.target)}:${selected.entry.covered_by?.id}`)
          ? () => {
            selectionOriginRef.current = 'explicit';
            setSelectedId(`${targetKey(selected.source.target)}:${selected.entry.covered_by?.id}`);
          }
          : undefined
      }
      onOpenReplacement={
        selected.entry.superseded_by !== undefined &&
        entriesByKey.has(`${targetKey(selected.source.target)}:${selected.entry.superseded_by}`)
          ? () => {
            selectionOriginRef.current = 'explicit';
            setSelectedId(`${targetKey(selected.source.target)}:${selected.entry.superseded_by}`);
          }
          : undefined
      }
    />
  ) : selected !== undefined ? (
    <div role={selectedDetail.isError ? undefined : 'status'} className="text-[13px] text-ink-soft">
      {selectedDetail.isError ? <InlineError error={selectedDetail.error} /> : t('memory.loading')}
      {selectedDetail.isError ? <button type="button" onClick={() => { void selectedDetail.refetch(); }} className={`mt-2 ${SECONDARY_BUTTON}`}>{t('common.retry')}</button> : null}
    </div>
  ) : null;

  const consoleRef = useRef<HTMLDivElement | null>(null);
  const detailPaneRef = useRef<HTMLDivElement | null>(null);
  const listColumnRef = useRef<HTMLDivElement | null>(null);
  const rowsRef = useRef<HTMLDivElement | null>(null);
  const windowed = entries.length > MEMORY_VIRTUALIZE_THRESHOLD;
  const rowsVirtualizer = useVirtualizer({
    count: windowed ? deferredFlatRows.length : 0,
    getScrollElement: () => rowsRef.current,
    estimateSize: (index) => {
      const row = deferredFlatRows[index];
      if (row === undefined) return 70;
      return row.kind === 'heading' ? (row.isFirst ? 28 : 44) : 70;
    },
    getItemKey: (index) => deferredFlatRows[index]?.key ?? index,
    overscan: 6,
    initialRect: { width: 340, height: 640 },
    measureElement: (element, _entry, instance) => {
      const height = Math.round(element.getBoundingClientRect().height);
      return height > 0 ? height : instance.options.estimateSize(Number(element.getAttribute('data-index') ?? 0));
    },
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement;
      if (el === null) return;
      const emit = () => {
        const rect = el.getBoundingClientRect();
        const height = Math.round(rect.height || el.clientHeight);
        const width = Math.round(rect.width || el.clientWidth);
        if (height > 0) cb({ width, height });
      };
      emit();
      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(emit);
      observer.observe(el);
      return () => { observer.disconnect(); };
    },
    useFlushSync: false,
  });
  useEffect(() => {
    if (!windowed || selectedId === null) return;
    const index = deferredFlatRows.findIndex((row) => row.kind === 'entry' && row.key === selectedId);
    if (index >= 0) rowsVirtualizer.scrollToIndex(index, { align: 'auto' });
  }, [windowed, selectedId, deferredFlatRows, rowsVirtualizer]);
  /** Where the list was left, while one entry's detail covers it under `lg`. */
  const listOffset = useRef(0);
  const detailOpen = selected !== undefined || creating;
  // The two panes scroll on their own, so an entry always opens at its own
  // top. Below `lg` one column covers the other, so the offset the list had
  // before it was covered is handed back on the way out.
  useEffect(() => {
    const pane = detailPaneRef.current;
    if (pane !== null) pane.scrollTop = 0;
    const page = consoleRef.current;
    if (page !== null) page.scrollTop = detailOpen ? 0 : listOffset.current;
  }, [selectedId, creating, detailOpen]);
  /** Remembered while the list is the visible column; a hidden list keeps the
   *  offset it had instead of the one the browser clamps it to. */
  const rememberListOffset = () => {
    const page = consoleRef.current;
    const list = listColumnRef.current;
    if (page === null || list === null || list.getClientRects().length === 0) return;
    listOffset.current = page.scrollTop;
  };

  const showInboxTab = review || inbox.length > 0 || linkedTab === 'inbox' || tab === 'inbox';
  const reviewTabs = showInboxTab ? (
    <div role="tablist" aria-label={t('memory.tab.aria')} className="mb-3 flex gap-1 border-b border-hairline">
      {(['entries', 'inbox'] as const).map((candidate) => {
        const active = candidate === tab;
        return (
          <button
            key={candidate}
            type="button"
            role="tab"
            aria-selected={active}
            data-memory-tab={candidate}
            onClick={() => {
              if (candidate === tab) return;
              leaveEditor(() => { setTab(candidate); });
            }}
            className={`-mb-px flex items-center gap-1.5 border-b-2 px-3 py-1.5 text-[13px] transition-colors ${
              active ? 'border-ink font-normal text-ink' : 'border-transparent text-ink-soft hover:text-ink'
            }`}
          >
            {t(candidate === 'entries' ? 'memory.tab.entries' : 'memory.tab.inbox')}
            {candidate === 'inbox' && inbox.length > 0 ? (
              <span data-memory-inbox-count className="text-[12px] leading-4 font-normal text-accent-ink tabular-nums">
                {inbox.length}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  ) : null;

  return (
    <div
      ref={consoleRef}
      onScroll={rememberListOffset}
      data-memory-console
      className={`min-h-0 flex-1 overflow-y-auto px-4 pt-3 pb-8 lg:px-6 ${ledger ? 'lg:flex lg:flex-col lg:overflow-hidden' : ''}`}
    >
      <div className={`mx-auto w-full ${PAGE_WIDTH.split} ${ledger ? 'lg:flex lg:min-h-0 lg:flex-1 lg:flex-col' : ''}`}>
        {!enabled ? (
          <p data-memory-scope-off role="status" className="mb-4 rounded-lg border border-hairline bg-panel px-3 py-2 text-[13px] leading-relaxed text-ink-soft">
            {t('memory.ws.offNotice')}
          </p>
        ) : null}
        <MemoryWriteHold />
        <MemoryMigrationIssues issues={authorityState?.mode === 'active' || authorityState?.mode === 'readonly' ? authorityState.migrationIssues ?? [] : []} />

        {!upgrading && (readError !== null && readError !== undefined || coverageIncomplete) ? (
          <div
            data-memory-coverage
            role="status"
            className={`mb-3 rounded-lg border px-3 py-2 text-[12px] leading-relaxed ${
              readError
                ? 'border-danger/30 bg-danger/5 text-danger'
                : 'border-amber-rule/40 bg-amber-card text-amber-ink'
            }`}
          >
            <p>{t(readError ? 'memory.loadFailed' : 'memory.readIncomplete')}</p>
            {readError ? <p>{errorText(locale, readError)}</p> : null}
            {coverageWarnings.map((warning) => <p key={warning}>{warning}</p>)}
            <button type="button" onClick={() => { void (tab === 'inbox' ? inboxQuery.refetch() : listQuery.refetch()); }} className="mt-1 underline">{t('common.retry')}</button>
          </div>
        ) : null}
        {(tab === 'inbox' ? readingInbox : readingEntries) && !readError ? (
          <p data-memory-continuing role="status" className="mb-3 text-[12px] text-ink-faint">{t('memory.readingMore')}</p>
        ) : null}
        {tab === 'inbox' ? (
          <>
            {reviewTabs}
            <MemoryInbox target={target} entries={inbox} loading={inboxQuery.isPending && inbox.length === 0 || readingInbox && inbox.length === 0 && !readError} incomplete={coverageIncomplete || Boolean(readError)} linkedEntry={linkedEntry} onChanged={refresh} />
          </>
        ) : (
          <div className="grid min-w-0 gap-8 lg:min-h-0 lg:flex-1 lg:grid-cols-[340px_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)]" data-memory-list-detail>
            <div ref={listColumnRef} data-memory-list className={`min-w-0 space-y-4 lg:border-r lg:border-hairline lg:pr-6 ${detail !== null ? 'max-lg:hidden' : ''} ${ledger ? 'lg:flex lg:min-h-0 lg:flex-col' : ''}`}>
              {/* The filters hold still while the rows scroll: on a list that
                  runs to hundreds, the control a reader reaches for next must
                  not be the one that scrolled away. */}
              <div className="space-y-4 lg:shrink-0 lg:border-b lg:border-hairline lg:pb-3">
                {reviewTabs}
                <div className="space-y-2">
                  <div className="flex items-center gap-2">
                    <input
                      type="search"
                      data-memory-search
                      value={search}
                      maxLength={MEMORY_SEARCH_MAX_CHARS}
                      onChange={(event) => { setSearch(event.target.value); }}
                      onCompositionStart={() => { setComposing(true); }}
                      onCompositionEnd={(event) => { setComposing(false); setSearch(event.currentTarget.value); }}
                      placeholder={t('memory.search.placeholder')}
                      aria-label={t('memory.search.aria')}
                      className="h-8 min-w-0 flex-1 rounded-md bg-ink/[0.04] px-3 text-[13px] text-ink placeholder:text-ink-faint focus-visible:outline-2 focus-visible:outline-selected-ink"
                    />
                    <MemoryImportButton
                      target={target}
                      onOpenEntry={(id) => {
                        refresh();
                        setSearch(''); setDebouncedSearch(''); setTypeFilter('all'); setCreating(false);
                        selectionOriginRef.current = 'explicit';
                        setSelectedId(`${targetKey(target)}:${id}`);
                      }}
                    />
                  </div>
                  {searchHint !== null && !composing ? (
                    <p data-memory-search-hint role="status" className="text-[12px] text-amber-ink">
                      {searchHint}
                    </p>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                    {/* The type matters to what an entry is, so the filter
                        stays; on a phone its five chips are one dropdown. */}
                    {phone ? (
                      <SettingsSelect<MemoryType | 'all'>
                        ariaLabel={t('memory.filter.aria')}
                        value={typeFilter}
                        dataAttr="data-memory-type-select"
                        onChange={(next) => { setTypeFilter(next); }}
                        choices={(['all', ...MEMORY_TYPES] as const).map((candidate) => ({ value: candidate, label: t(`memory.type.${candidate}`) }))}
                      />
                    ) : (
                      <div role="group" aria-label={t('memory.filter.aria')} className="flex flex-wrap items-center gap-1">
                        {(['all', ...MEMORY_TYPES] as const).map((candidate) => {
                          const active = candidate === typeFilter;
                          return (
                            <button
                              key={candidate}
                              type="button"
                              data-memory-type-filter={candidate}
                              aria-pressed={active}
                              onClick={() => { setTypeFilter(candidate as MemoryType | 'all'); }}
                              className={`h-7 rounded-md px-1.5 text-[12px] leading-4 focus-visible:outline-2 focus-visible:outline-selected-ink ${active ? 'bg-ink/[0.06] font-normal text-ink' : 'text-ink-soft hover:text-ink'}`}
                            >
                              {t(`memory.type.${candidate}`)}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    {listQuery.data !== undefined ? (
                      <span data-memory-count className="ml-auto text-[12px] text-ink-faint tabular-nums">
                        {tp('memory.count', entries.length)}
                      </span>
                    ) : null}
                  </div>
                </div>
              </div>

              {/* The rows hold their own offset. `overflow-x` is stated `hidden`
                  because a row's hover bleeds past the column by design, and a
                  single-axis scroller computes the other axis to `auto` — that
                  would add a scrollbar nobody can use. */}
              <div
                ref={rowsRef}
                data-memory-rows
                className={
                  windowed
                    ? 'overflow-x-hidden overflow-y-auto overscroll-y-contain max-lg:max-h-[65dvh] lg:min-h-0 lg:flex-1'
                    : 'lg:min-h-0 lg:flex-1 lg:overflow-x-hidden lg:overflow-y-auto lg:overscroll-y-contain'
                }
              >
                {upgrading && entries.length === 0 ? null : listQuery.isPending || readingEntries && entries.length === 0 && !listQuery.isError ? (
                  <p role="status" className="flex items-center gap-2 py-8 text-[13px] text-ink-faint">
                    <span className="status-dot-busy h-1.5 w-1.5 rounded-full bg-accent" />
                    {t('memory.loading')}
                  </p>
                ) : entries.length === 0 && (listQuery.isError || coverageIncomplete) ? null : entries.length === 0 && !creating ? (
                  <div data-memory-empty className="py-8">
                    {filtersActive ? (
                      <>
                        <p className="text-[13px] text-ink-soft">{t('memory.empty.filtered')}</p>
                        <button
                          type="button"
                          onClick={() => { setSearch(''); setDebouncedSearch(''); setTypeFilter('all'); setShowInactive(false); }}
                          className="mt-1 text-[13px] leading-5 font-normal text-ink underline underline-offset-2"
                        >
                          {t('memory.empty.clear')}
                        </button>
                      </>
                    ) : (
                      <>
                        <p className="font-sans text-[18px] leading-[26px] font-normal text-ink">{t('memory.empty.title')}</p>
                        <p className="mt-1 max-w-[46ch] text-[13px] leading-relaxed text-ink-soft">{t('memory.empty.body')}</p>
                      </>
                    )}
                  </div>
                ) : windowed ? (
                  <div
                    data-memory-virtualized="true"
                    className="relative pt-1"
                    style={{ height: rowsVirtualizer.getTotalSize() }}
                  >
                    {rowsVirtualizer.getVirtualItems().map((virtualRow) => {
                      const row = deferredFlatRows[virtualRow.index];
                      if (row === undefined) return null;
                      return (
                        <div
                          key={row.key}
                          data-index={virtualRow.index}
                          ref={rowsVirtualizer.measureElement}
                          className="absolute inset-x-0"
                          style={{ top: virtualRow.start }}
                        >
                          {row.kind === 'heading' ? (
                            <h2
                              data-memory-source={row.sourceKey}
                              className={`flex items-center gap-2 text-[13px] leading-5 font-normal text-section-ink ${row.isFirst ? 'pb-2' : 'pt-4 pb-2'}`}
                            >
                              {row.label}
                              <span className="text-[12px] leading-4 font-normal text-ink-faint tabular-nums">{row.count}</span>
                            </h2>
                          ) : (
                            <div className="pb-1">
                              <MemoryListRow
                                entry={row.entry}
                                active={row.key === selectedId}
                                now={now}
                                onOpen={() => {
                                  leaveEditor(() => {
                                    selectionOriginRef.current = 'explicit';
                                    setCreating(false);
                                    setSelectedId(row.key);
                                  });
                                }}
                              />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="space-y-6 pt-1">
                    {groups.filter((group) => group.entries.length > 0).map((group) => (
                      <section key={targetKey(group.target)} data-memory-source={targetKey(group.target)} aria-label={group.label}>
                        <h2 className="mb-2 flex items-center gap-2 text-[13px] leading-5 font-normal text-section-ink">
                          {group.label}<span className="text-[12px] leading-4 font-normal text-ink-faint tabular-nums">{group.entries.length}</span>
                        </h2>
                        <ul className="space-y-1">
                          {group.entries.map((entry) => {
                            const key = `${targetKey(group.target)}:${entry.id}`;
                            return (
                              <li key={key}>
                                <MemoryListRow
                                  entry={entry}
                                  active={key === selectedId}
                                  now={now}
                                  onOpen={() => {
                                    leaveEditor(() => {
                                      selectionOriginRef.current = 'explicit';
                                      setCreating(false);
                                      setSelectedId(key);
                                    });
                                  }}
                                />
                              </li>
                            );
                          })}
                        </ul>
                      </section>
                    ))}
                  </div>
                )}
                {/* Archived and superseded entries stay out of the list until
                    asked for: one quiet row at its end brings them in. The
                    count is known only once they are read. */}
                {!upgrading && !listQuery.isPending && !listQuery.isError ? (
                  <button
                    type="button"
                    data-memory-show-inactive
                    aria-pressed={showInactive}
                    onClick={() => { setShowInactive(!showInactive); }}
                    className="mt-3 inline-flex min-h-8 items-center gap-1 rounded-sm text-[13px] leading-5 text-ink-soft transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-selected-ink pointer-coarse:min-h-11"
                  >
                    {showInactive && inactiveCount > 0 ? tp('memory.archivedRow', inactiveCount) : t('memory.showInactive')}
                    <DisclosureChevron open={showInactive} className="text-ink-faint" />
                  </button>
                ) : null}
              </div>
            </div>
            <div
              ref={detailPaneRef}
              data-memory-detail-pane
              className={`min-w-0 ${detail === null ? 'max-lg:hidden' : ''} ${ledger ? 'lg:min-h-0 lg:overflow-x-hidden lg:overflow-y-auto lg:overscroll-y-contain lg:pr-1 lg:pb-4' : ''}`}
            >
              {selected !== undefined || creating ? (
                <button
                  type="button"
                  data-memory-detail-back
                  onClick={() => {
                    leaveEditor(() => {
                      selectionOriginRef.current = 'none';
                      autoSeededContextRef.current = browseContextKey;
                      setSelectedId(null);
                      setCreating(false);
                    });
                  }}
                  className="mb-4 text-[12px] text-ink-soft underline underline-offset-2 hover:text-ink focus-visible:outline-2 focus-visible:outline-selected-ink lg:hidden"
                >
                  {t('memory.back')}
                </button>
              ) : null}
              {detail ?? (entries.length > 0 ? (
                <p data-memory-detail-empty className="py-8 text-[13px] text-ink-faint">
                  {t('memory.detailNone')}
                </p>
              ) : null)}
            </div>
          </div>
        )}
      </div>
      {gardenerOpen ? (
        <MemoryGardenerPanel
          target={target}
          onClose={() => { setGardenerOpen(false); }}
          onProposed={(proposedCount) => {
            refresh();
            if (proposedCount > 0) setTab('inbox');
          }}
        />
      ) : null}
    </div>
  );
}

function entryHostApplicability(entry: MemoryEntry): 'portable' | 'machine-local' | undefined {
  if (entry.host_applicability === 'portable' || entry.host_applicability === 'machine-local') {
    return entry.host_applicability;
  }
  if (entry.applicability === 'portable' || entry.applicability === 'machine-local') {
    return entry.applicability;
  }
  return undefined;
}

/**
 * One entry in the list: what it is, and the two states that want a reader's
 * attention before they rely on it. The basis stays in the detail view, so a
 * row is not a claim about who authorized the content.
 */
function MemoryListRow({
  entry,
  active,
  now,
  onOpen,
}: {
  readonly entry: MemoryEntry;
  readonly active: boolean;
  /** Shared across the list so every row reads "now" the same way. */
  readonly now: number;
  readonly onOpen: () => void;
}) {
  const { t } = useI18n();
  const inactive = entry.status === 'archived' || entry.status === 'superseded';
  const applicability = memoryApplicability(entry.validity, now);
  return (
    <button
      type="button"
      data-memory-row={entry.id}
      data-memory-validity={applicability}
      aria-current={active ? 'true' : undefined}
      onClick={onOpen}
      className={`flex w-full min-w-0 flex-col gap-1.5 rounded-lg px-3 py-3 text-left transition-colors duration-[var(--kiki-motion-quick)] focus-visible:outline-2 focus-visible:outline-selected-ink ${
        active ? 'bg-ink/[0.05]' : 'hover:bg-ink/[0.03]'
      }`}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {entry.pinned ? <span role="img" aria-label={t('memory.pinned')} className="flex shrink-0 text-ink-faint"><Icon name="pin" size={12} /></span> : null}
        <span className={`min-w-0 truncate text-[13px] leading-5 font-normal ${inactive && !active ? 'text-ink-soft' : 'text-ink'}`}>{entry.title}</span>
      </span>
      <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] text-ink-faint">
        <TypeTag type={entry.type} />
        <span className="shrink-0">{t(`memory.writer.${entry.source.writer}`)}</span>
        <span className="shrink-0">· <RelativeTime at={entry.updated} /></span>
        {inactive ? (
          <span className="shrink-0">· {t(entry.status === 'archived' ? 'memory.status.archived' : 'memory.status.superseded')}</span>
        ) : null}
        {/* `unrecorded` says nothing on a row: a missing check is not a defect
            the reader has to triage, so only the two actionable states show. */}
        {applicability === 'recheck' || applicability === 'expired' ? (
          <span data-memory-row-validity={applicability}
            className={`shrink-0 rounded-sm px-1.5 py-px text-[12px] leading-4 font-normal ${applicability === 'expired' ? 'bg-amber-card text-amber-ink' : 'bg-ink/[0.05] text-ink-soft'}`}>
            {t(applicability === 'expired' ? 'memory.validity.expiredShort' : 'memory.validity.recheckShort')}
          </span>
        ) : null}
        {entry.covered_by !== undefined && inactive ? (
          <span data-memory-row-covered className="shrink-0">· {t('memory.coveredBy.short')}</span>
        ) : null}
      </span>
    </button>
  );
}

const FIELD_LABEL = 'text-[12px] leading-4 font-normal text-ink-soft';
/** Secondary detail actions: readable, clickable text without a button frame. */
const QUIET_ACTION = 'rounded-sm text-[12px] text-ink-soft transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-selected-ink disabled:opacity-60';

/**
 * Read / edit one entry. The body is a plain textarea on purpose: entries are
 * capped at 1,500 characters by the store, and a code editor would promise a
 * document where the contract wants a sentence or two.
 */
function MemoryDetail({
  target,
  entry,
  sourceLabel,
  onOpenSession,
  onChanged,
  onClosed,
  onOpenReplacement,
  onOpenCoveredBy,
  now,
}: {
  readonly target: MemoryTarget;
  readonly entry: MemoryEntry;
  readonly sourceLabel: string;
  readonly onOpenSession: (sessionId: string) => void;
  readonly onChanged: () => void;
  readonly onClosed: () => void;
  readonly onOpenReplacement?: () => void;
  readonly onOpenCoveredBy?: () => void;
  readonly now: number;
}) {
  const { t, locale } = useI18n();
  const { client } = useConnection();
  const [confirmForget, setConfirmForget] = useState(false);
  const [openHistory, setOpenHistory] = useState<string | null>(null);
  const { writable, governed } = useMemoryAuthority();

  const journalQuery = useQuery({
    queryKey: ['memory-journal', targetKey(target), entry.id],
    queryFn: () => client.memoryJournal(target, entry.id),
    staleTime: 5_000,
  });

  const fail = (error: unknown) => {
    if (error instanceof ApiError && error.code === MEMORY_REVISION_CONFLICT) {
      pushToast({ tone: 'error', text: t('memory.conflict'), retry: { run: onChanged } });
      return;
    }
    if (error instanceof ApiError && error.code === MEMORY_NOT_FOUND) {
      pushToast({ tone: 'error', text: t('memory.notFound') });
      onChanged();
      onClosed();
      return;
    }
    pushToast({ tone: 'error', text: t('memory.actionFailed', { detail: errorText(locale, error) }) });
  };

  const pinMutation = useMutation({
    mutationFn: () => client.putMemory(target, entry.id, {
      action: 'update',
      type: entry.type,
      title: entry.title,
      body: entry.body,
      reason: t('memory.defaultReason.edit'),
      expected_revision: entry.revision,
      pinned: !entry.pinned,
      // Pinning changes nothing about the content, so the recorded basis and
      // check ride along unchanged rather than being dropped by this save.
      basis: entry.basis,
      validity: entry.validity,
    }),
    onSuccess: () => { onChanged(); },
    onError: fail,
  });
  const deleteMutation = useMutation({
    mutationFn: () => client.deleteMemory(target, entry.id, entry.revision),
    onSuccess: (result) => {
      // Deleting is journal-backed and undoable with the operation id the
      // server returned, so it runs at once and the shared undo toast carries
      // the inverse instead of asking first.
      pushUndoToast({
        text: t('memory.deleted', { title: entry.title }),
        undoFailedText: t('toast.undoFailed'),
        undo: async () => {
          await client.undoMemory(target, result.operation_id);
          onChanged();
        },
      });
      onChanged();
      onClosed();
    },
    onError: fail,
  });
  const undoMutation = useMutation({
    mutationFn: (operationId: string) => client.undoMemory(target, operationId),
    onSuccess: () => {
      pushToast({ tone: 'success', text: t('memory.undone') });
      onChanged();
    },
    onError: fail,
  });

  const history = journalQuery.data ?? [];
  const inactive = entry.status === 'archived' || entry.status === 'superseded';
  const [editing, setEditing] = useState(false);
  const guard = useDirtyGuard();

  return (
    <div data-memory-detail={entry.id} className="min-w-0 space-y-4">
      {editing && !inactive ? <MemoryEditor target={target} entry={entry} onDone={() => { setEditing(false); onChanged(); }} />
        : <MemoryReadView entry={entry} target={target} sourceLabel={sourceLabel} onOpenReplacement={onOpenReplacement} onOpenCoveredBy={onOpenCoveredBy} now={now} />}

      {/* Edit is the action a reader comes back for, so it carries the button;
          pin and the source link stay quiet, and delete sits apart at the end —
          its confirmation already says the change is undoable. While a draft is
          open only Close stays: a pin would move the revision under the draft
          and turn its own save into a conflict. */}
      <div data-memory-actions className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {!inactive && (writable || editing) ? (
          <button type="button" data-memory-edit onClick={() => {
            if (!editing) { setEditing(true); return; }
            const close = () => { setEditing(false); };
            if (guard?.confirmDiscard === undefined) close();
            else guard.confirmDiscard(MEMORY_EDITOR_DIRTY_ID, close);
          }} className={SECONDARY_BUTTON}>
            {t(editing ? 'common.close' : 'memory.edit')}
          </button>
        ) : null}
        {!inactive && !editing && writable ? (
          <button type="button" data-memory-pin disabled={pinMutation.isPending} onClick={() => { pinMutation.mutate(); }} className={QUIET_ACTION}>
            {t(entry.pinned ? 'memory.unpin' : 'memory.pin')}
          </button>
        ) : null}
        {entry.source.session !== undefined && entry.source.session.trim() !== '' && entry.origin_host_id === undefined && !editing ? (
          <button type="button" data-memory-source-session title={t('memory.openSource')} onClick={() => { onOpenSession(entry.source.session!); }}
            className={QUIET_ACTION}>
            {t('memory.openSource')}
          </button>
        ) : null}
        {/* Export only reads, so it stays offered while edits are held. */}
        {governed && !editing ? <MemoryExportButton target={target} entry={entry} /> : null}
        {/* Delete is undoable and Forget is not, so they sit apart: Forget is
            only offered by the governed store, and only behind its own preview. */}
        {!editing && writable ? (
          <span className="ml-auto flex items-center gap-4">
            <button type="button" data-memory-delete disabled={deleteMutation.isPending} onClick={() => { deleteMutation.mutate(); }}
              className="rounded-sm text-[12px] leading-4 text-danger transition-colors hover:text-danger focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-selected-ink disabled:opacity-60">
              {t('memory.delete')}
            </button>
            {governed ? (
              <button type="button" data-memory-forget-open onClick={() => { setConfirmForget(true); }}
                className="rounded-sm text-[12px] leading-4 font-normal text-danger transition-colors hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-selected-ink">
                {t('memory.forget')}
              </button>
            ) : null}
          </span>
        ) : null}
      </div>

      <MemoryGovernancePanel target={target} entry={entry} />

      {journalQuery.isPending || journalQuery.isError || history.length > 0 ? (
        <section data-memory-history aria-labelledby={`memory-history-${entry.id}`} className="border-t border-hairline pt-4">
          <h3 id={`memory-history-${entry.id}`} className={FIELD_LABEL}>{t('memory.history')}</h3>
          {journalQuery.isPending ? <p role="status" className="mt-2 text-[12px] text-ink-faint">{t('memory.loading')}</p>
            : journalQuery.isError ? (
              <div role="alert" className="mt-2 space-y-1">
                <p className="text-[12px] leading-4 font-normal text-danger">{t('memory.loadFailed')}</p>
                <InlineError error={journalQuery.error} />
                <button type="button" onClick={() => { void journalQuery.refetch(); }} className={`mt-2 ${SECONDARY_BUTTON}`}>
                  {t('common.retry')}
                </button>
              </div>
            )
            : <ul className="relative mt-2.5 ml-1.5 space-y-1.5 border-l border-hairline pl-4">
              {[...history].toReversed().map((record, index) => {
                const beforeShort = shortJournalRevision(record.beforeRevision);
                const afterShort = shortJournalRevision(record.afterRevision);
                const revTransition = beforeShort !== null || afterShort !== null
                  ? `${beforeShort ?? '—'} → ${afterShort ?? '—'}`
                  : null;
                return (
                  <li key={`${record.operationId}:${record.at}`} className="relative flex min-w-0 items-center gap-2 py-0.5 text-[12px] text-ink-faint">
                    <span
                      aria-hidden
                      className={`absolute top-2 -left-[20.5px] h-2 w-2 rounded-full ring-2 ring-paper ${
                        index === 0 ? 'bg-selected-ink' : 'bg-hairline-strong'
                      }`}
                    />
                    <button
                      type="button"
                      data-memory-history-record={record.operationId}
                      title={t('memory.history.view')}
                      onClick={() => { setOpenHistory(record.operationId); }}
                      className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 rounded-sm text-left transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-selected-ink"
                    >
                      <span className="font-normal text-ink-soft">{historyLabel(record.action, t)}</span>
                      <span aria-hidden>·</span>
                      <span>{t(`memory.writer.${record.writer}`)}</span>
                      <span aria-hidden>·</span>
                      <RelativeTime at={record.at} className="tabular-nums" />
                      {revTransition !== null ? (
                        <span className="font-mono text-[12px] leading-4 text-ink-faint">{revTransition}</span>
                      ) : null}
                    </button>
                    {writable ? (
                      <UndoButton
                        record={record}
                        busy={undoMutation.isPending}
                        onUndo={() => { undoMutation.mutate(record.operationId); }}
                      />
                    ) : null}
                  </li>
                );
              })}
            </ul>}
          {openHistory !== null ? (
            <MemoryHistoryDialog
              recordId={openHistory}
              onNavigate={setOpenHistory}
              onClose={() => { setOpenHistory(null); }}
              history={history}
              current={entry}
              target={target}
              sourceLabel={sourceLabel}
              onUndo={(record) => { undoMutation.mutate(record.operationId); }}
              undoBusy={undoMutation.isPending || !writable}
            />
          ) : null}
        </section>
      ) : null}

      {confirmForget ? (
        <MemoryForgetDialog
          target={target}
          entry={entry}
          onClose={() => { setConfirmForget(false); }}
          onForgotten={() => { setConfirmForget(false); onClosed(); }}
        />
      ) : null}
    </div>
  );
}

function UndoButton({
  record,
  busy,
  onUndo,
}: {
  readonly record: MemoryJournalRecord;
  readonly busy: boolean;
  readonly onUndo: () => void;
}) {
  const { t } = useI18n();
  if (record.action === 'undo') return null;
  return (
    <button
      type="button"
      data-memory-undo={record.operationId}
      disabled={busy}
      onClick={onUndo}
      className="shrink-0 text-[12px] text-ink-soft underline underline-offset-2 transition-colors hover:text-ink disabled:opacity-60"
    >
      {t('memory.undo')}
    </button>
  );
}

/**
 * The write surface for both new and existing entries. Existing entries always
 * send `expected_revision`, so a concurrent edit fails loudly (40944) instead
 * of overwriting; the error line says to reload.
 *
 * The form is seeded once, from the entry the reader opened. A newer revision
 * arriving while they are typing is a real fact, but re-seeding on it would
 * throw the draft away and silently move `expected_revision` to a version the
 * reader never saw — so the seed stays put, and the save is what discovers the
 * conflict.
 */
function MemoryEditor({
  target,
  entry,
  onDone,
}: {
  readonly target: MemoryTarget;
  readonly entry: MemoryEntry | undefined;
  readonly onDone: (entry?: MemoryEntry) => void;
}) {
  const { t, locale } = useI18n();
  const { client } = useConnection();
  // The fact the draft started from, including the revision a save must be
  // measured against. Read once, and never advanced by a background read.
  // The editor explicitly resends the seed's recorded basis and validity.
  // Omitting basis on a substantive content change would downgrade attribution;
  // omitting validity alone preserves the stored check.
  const [seed] = useState(() => ({
    id: entry?.id,
    revision: entry?.revision,
    title: entry?.title ?? '',
    body: entry?.body ?? '',
    type: entry?.type ?? ('project' as MemoryType),
    basis: entry?.basis,
    validity: entry?.validity,
  }));
  const [title, setTitle] = useState(seed.title);
  const [body, setBody] = useState(seed.body);
  const [type, setType] = useState<MemoryType>(seed.type);
  const [reason, setReason] = useState('');
  const [conflict, setConflict] = useState(false);
  // A store that stops accepting writes while a draft is open keeps the draft
  // readable and closable; only the save waits, and it resumes on the same
  // draft and seed revision once editing is back.
  const { writable } = useMemoryAuthority();

  // `reason` rides the same save, so it is part of the same draft: a reader who
  // typed only a reason has an unsaved change worth keeping.
  const dirty = title !== seed.title || body !== seed.body || type !== seed.type || reason.trim() !== '';
  // The whole editor is one dirty seat in the app-wide guard, so leaving the
  // page, switching entries or going back asks before it unmounts.
  useDirtyReporter(MEMORY_EDITOR_DIRTY_ID, dirty);
  const valid = title.trim() !== '' && body.trim() !== '' && title.length <= 200 && body.length <= 1_500;

  const save = useMutation({
    mutationFn: () => client.putMemory(target, seed.id ?? 'new', {
      action: seed.id === undefined ? 'create' : 'update',
      type,
      title: title.trim(),
      body: body.trim(),
      reason: reason.trim() === ''
        ? t(seed.id === undefined ? 'memory.defaultReason.create' : 'memory.defaultReason.edit')
        : reason.trim(),
      expected_revision: seed.revision,
      basis: seed.basis,
      validity: seed.validity,
    }),
    onSuccess: (result) => {
      setConflict(false);
      setReason('');
      // A save whose content already matched is not a new version; saying
      // "Saved" would imply a change that did not happen.
      if (result.outcome === 'unchanged') pushToast({ tone: 'success', text: t('memory.savedUnchanged') });
      else pushToast({ tone: 'success', text: t('memory.saved') });
      onDone(result.entry);
    },
    onError: (error: unknown) => {
      if (error instanceof ApiError && error.code === MEMORY_REVISION_CONFLICT) {
        setConflict(true);
        return;
      }
      pushToast({ tone: 'error', text: t('memory.actionFailed', { detail: errorText(locale, error) }) });
    },
  });

  const fieldId = `memory-${seed.id ?? 'new'}`;
  return (
    <div data-memory-editor={seed.id ?? 'new'} className="min-w-0 space-y-3">
      <div className="space-y-1.5">
        <label htmlFor={`${fieldId}-title`} className={FIELD_LABEL}>{t('memory.field.title')}</label>
        <input
          id={`${fieldId}-title`}
          type="text"
          data-memory-title
          value={title}
          maxLength={200}
          onChange={(event) => { setTitle(event.target.value); }}
          className={INPUT}
        />
      </div>
      <div className="space-y-1.5">
        <span className={FIELD_LABEL}>{t('memory.field.type')}</span>
        <div role="group" aria-label={t('memory.field.type')} className="flex flex-wrap items-center gap-0.5 rounded-[9px] border border-hairline bg-paper p-0.5">
          {MEMORY_TYPES.map((candidate) => {
            const active = candidate === type;
            return (
              <button
                key={candidate}
                type="button"
                data-memory-type-option={candidate}
                aria-pressed={active}
                onClick={() => { setType(candidate); }}
                className={segmentClass(active, 'h-7 px-3 text-[13px]')}
              >
                {t(`memory.type.${candidate}`)}
              </button>
            );
          })}
        </div>
      </div>
      <div className="space-y-1.5">
        <label htmlFor={`${fieldId}-body`} className={FIELD_LABEL}>{t('memory.field.body')}</label>
        <textarea
          id={`${fieldId}-body`}
          data-memory-body
          value={body}
          rows={6}
          maxLength={1_500}
          onChange={(event) => { setBody(event.target.value); }}
          className={`${INPUT} resize-y font-mono leading-relaxed`}
        />
      </div>
      <div className="space-y-1.5">
        <label htmlFor={`${fieldId}-reason`} className={FIELD_LABEL}>{t('memory.field.reason')}</label>
        <input
          id={`${fieldId}-reason`}
          type="text"
          data-memory-reason
          value={reason}
          placeholder={t('memory.field.reasonPlaceholder')}
          onChange={(event) => { setReason(event.target.value); }}
          className={INPUT}
        />
      </div>
      {conflict ? (
        <p role="alert" data-memory-conflict className="rounded-md border border-amber-rule/40 bg-amber-card px-3 py-2 text-[12px] leading-relaxed text-amber-ink">
          {t('memory.conflict')}
          {' '}
          <button type="button" onClick={() => { onDone(); }} className="font-normal underline underline-offset-2">
            {t('memory.reload')}
          </button>
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-memory-save
          disabled={!dirty || !valid || save.isPending || !writable}
          onClick={() => { if (writable) save.mutate(); }}
          className={PRIMARY_BUTTON}
        >
          {t(seed.id === undefined ? 'memory.create' : 'memory.save')}
        </button>
        <button
          type="button"
          data-memory-discard
          disabled={!dirty || save.isPending}
          onClick={() => {
            // The reader chose the stored text, so the form is clean again and
            // asking them a second time would be noise.
            setTitle(seed.title);
            setBody(seed.body);
            setType(seed.type);
            setReason('');
            setConflict(false);
            if (seed.id === undefined) onDone();
          }}
          className={SECONDARY_BUTTON}
        >
          {t('memory.discard')}
        </button>
      </div>
    </div>
  );
}

/**
 * Inbox — only reachable while `approval` is `review`.
 *
 * A pending entry is a *proposal*: it names the entry it supersedes and, in
 * `pending_action`, what accepting it would do to that entry. Accepting is one
 * `update` on the candidate; the store performs the proposed action on the
 * original entry, so an accepted `update` keeps the original entry's id and an
 * accepted `archive` archives that entry. Discarding deletes only the
 * candidate, so the entry it proposed to change is left exactly as it was.
 *
 * Both are journal-backed, so both are undoable from the entry's history.
 */
function MemoryInbox({
  target,
  entries,
  loading,
  incomplete,
  linkedEntry,
  onChanged,
}: {
  readonly target: MemoryTarget;
  readonly entries: readonly MemoryEntry[];
  readonly loading: boolean;
  readonly incomplete: boolean;
  readonly linkedEntry: string | null;
  readonly onChanged: () => void;
}) {
  const { t, locale } = useI18n();
  const { client } = useConnection();
  const { writable } = useMemoryAuthority();
  const locatedRef = useRef<HTMLLIElement>(null);
  const inboxScrollRef = useRef<HTMLDivElement | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const expanded = useQuery({
    queryKey: ['memory-inbox-detail', targetKey(target), expandedId],
    queryFn: () => client.getMemory(target, expandedId!),
    enabled: expandedId !== null, gcTime: 0,
  });
  const locatedIndex = useMemo(
    () => (linkedEntry === null ? -1 : entries.findIndex((entry) => entry.id === linkedEntry)),
    [entries, linkedEntry],
  );
  const locatedId = locatedIndex >= 0 ? entries[locatedIndex]?.id : undefined;
  const namespace = targetKey(target);
  const inboxWindowed = entries.length > MEMORY_VIRTUALIZE_THRESHOLD;
  const inboxVirtualizer = useVirtualizer({
    count: inboxWindowed ? entries.length : 0,
    getScrollElement: () => inboxScrollRef.current,
    estimateSize: () => 120,
    getItemKey: (index) => entries[index]?.id ?? index,
    overscan: 5,
    initialRect: { width: 720, height: 640 },
    measureElement: (element, _entry, instance) => {
      const height = Math.round(element.getBoundingClientRect().height);
      return height > 0 ? height : instance.options.estimateSize(Number(element.getAttribute('data-index') ?? 0));
    },
    observeElementRect: (instance, cb) => {
      const el = instance.scrollElement;
      if (el === null) return;
      const emit = () => {
        const rect = el.getBoundingClientRect();
        const height = Math.round(rect.height || el.clientHeight);
        const width = Math.round(rect.width || el.clientWidth);
        if (height > 0) cb({ width, height });
      };
      emit();
      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(emit);
      observer.observe(el);
      return () => { observer.disconnect(); };
    },
    useFlushSync: false,
  });
  useEffect(() => {
    if (loading || locatedId === undefined) return;
    if (inboxWindowed && locatedIndex >= 0) {
      inboxVirtualizer.scrollToIndex(locatedIndex, { align: 'auto' });
    }
    locatedRef.current?.scrollIntoView?.({ block: 'nearest' });
    locatedRef.current?.focus({ preventScroll: true });
  }, [loading, linkedEntry, locatedId, locatedIndex, inboxWindowed, inboxVirtualizer, namespace]);
  const fail = (error: unknown) => {
    pushToast({ tone: 'error', text: t('memory.actionFailed', { detail: errorText(locale, error) }) });
  };
  const keep = useMutation({
    // Accepting is an update *of the candidate*; which action that performs on
    // the entry it supersedes is the candidate's own `pending_action`, decided
    // by the store, so this page does not restate or guess it. The proposal's
    // basis and check are what the reviewer just decided on, so they ride the
    // acceptance instead of being dropped at the last step.
    mutationFn: async (entry: MemoryEntry) => {
      const full = entry.content_complete === false ? await client.getMemory(target, entry.id) : entry;
      if (full.revision !== entry.revision) throw new ApiError({ code: MEMORY_REVISION_CONFLICT, msg: t('memory.conflict'), data: null });
      const hostApplicability = entryHostApplicability(full);
      return client.putMemory(target, entry.id, {
        action: 'update', type: full.type, title: full.title, body: full.body,
        reason: t('memory.defaultReason.keep'), expected_revision: entry.revision,
        basis: full.basis, validity: full.validity,
        applicability: hostApplicability,
        origin_host_id: full.origin_host_id,
      });
    },
    onSuccess: onChanged,
    onError: fail,
  });
  const discard = useMutation({
    // Discarding is the candidate's own deletion: the entry it proposed to
    // change stays as it was.
    mutationFn: (entry: MemoryEntry) => client.deleteMemory(target, entry.id, entry.revision),
    onSuccess: onChanged,
    onError: fail,
  });

  if (loading) {
    return (
      <p role="status" className="flex items-center gap-2 py-8 text-[13px] text-ink-faint">
        <span className="status-dot-busy h-1.5 w-1.5 rounded-full bg-accent" />
        {t('memory.loading')}
      </p>
    );
  }
  if (entries.length === 0) {
    return incomplete ? null : <p data-memory-inbox-empty className="py-8 text-[13px] text-ink-soft">{t('memory.inbox.empty')}</p>;
  }
  const busy = keep.isPending || discard.isPending || !writable;
  const renderInboxRow = (
    entry: MemoryEntry,
    virtualRow?: { readonly index: number; readonly start: number; readonly isLast: boolean },
  ) => (
    <li
      key={entry.id}
      ref={(node) => {
        if (entry.id === linkedEntry) locatedRef.current = node;
        if (virtualRow !== undefined) inboxVirtualizer.measureElement(node);
      }}
      data-index={virtualRow?.index}
      tabIndex={entry.id === linkedEntry ? -1 : undefined}
      aria-current={entry.id === linkedEntry ? 'true' : undefined}
      data-memory-inbox-row={entry.id}
      style={virtualRow !== undefined ? { top: virtualRow.start } : undefined}
      className={`flex flex-wrap items-start gap-x-3 gap-y-2 px-3 py-3 ${
        virtualRow !== undefined
          ? `absolute inset-x-0 ${virtualRow.isLast ? '' : 'border-b border-hairline'}`
          : ''
      }`}
    >
      <div className="min-w-0 flex-1">
        <p className="flex min-w-0 items-center gap-1.5 text-[13px] text-ink">
          <TypeTag type={entry.type} />
          <span className="min-w-0 truncate">{entry.title}</span>
        </p>
        <p className={`mt-0.5 text-[12px] leading-relaxed text-ink-soft ${expandedId === entry.id ? 'whitespace-pre-wrap' : 'line-clamp-2'}`}>{expandedId === entry.id && expanded.data !== undefined ? expanded.data.body : entry.body}{entry.content_complete === false && expandedId !== entry.id ? '…' : ''}</p>
        {entry.content_complete === false ? (
          <button type="button" data-memory-inbox-read onClick={() => { setExpandedId(expandedId === entry.id ? null : entry.id); }} className="mt-1 text-[12px] text-ink-soft underline">{t('memory.tool.view')}</button>
        ) : null}
        {expandedId === entry.id && expanded.isPending ? <p role="status" className="text-[12px] text-ink-faint">{t('memory.loading')}</p> : null}
        {expandedId === entry.id && expanded.isError ? (
          <div className="mt-1 space-y-1">
            <InlineError error={expanded.error} />
            <button type="button" onClick={() => { void expanded.refetch(); }} className={`mt-1.5 ${SECONDARY_BUTTON}`}>
              {t('common.retry')}
            </button>
          </div>
        ) : null}
        {entry.reason !== '' ? (
          <p className="mt-0.5 text-[12px] text-ink-faint">{t('memory.tool.reason')}: {entry.reason}</p>
        ) : null}
        {/* What accepting does is the consequence the reader is deciding
            on, and it differs by proposal: an update replaces the entry's
            text under the same id, an archive retires the entry. Saying
            "keep" alone would present a retirement as a re-activation. */}
        {entry.pending_action !== undefined ? (
          <p data-memory-inbox-action={entry.pending_action} className="mt-0.5 text-[12px] text-ink-soft">
            {t(entry.pending_action === 'archive' ? 'memory.inbox.proposesArchive' : 'memory.inbox.proposesUpdate')}
          </p>
        ) : null}
        {(() => {
          const hostApp = entryHostApplicability(entry);
          if (hostApp === undefined) return null;
          return (
            <p data-memory-inbox-host-applicability={hostApp} className="mt-0.5 text-[12px] text-ink-soft">
              {hostApp === 'machine-local'
                ? entry.origin_host_id !== undefined
                  ? t('memory.inbox.hostLocal', { host: entry.origin_host_id })
                  : t('memory.inbox.hostLocalUnnamed')
                : t('memory.inbox.hostPortable')}
            </p>
          );
        })()}
        {/* What the proposal is based on, so a review is a decision about
            real content rather than about a title and a paragraph. */}
        {parseMemoryEntry(entry) !== undefined ? (
          <div data-memory-inbox-provenance className="mt-1.5 space-y-1 border-l border-hairline pl-2.5">
            <BasisLine entry={parseMemoryEntry(entry)!} />
            <ValidityLine validity={entry.validity} />
          </div>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          data-memory-inbox-keep
          data-memory-inbox-keep-action={entry.pending_action ?? 'none'}
          disabled={busy}
          onClick={() => { keep.mutate(entry); }}
          className={PRIMARY_BUTTON}
        >
          {t(entry.pending_action === 'archive' ? 'memory.inbox.acceptArchive' : 'memory.inbox.keep')}
        </button>
        <button type="button" data-memory-inbox-discard disabled={busy} onClick={() => { discard.mutate(entry); }} className={SECONDARY_BUTTON}>
          {t('memory.inbox.discard')}
        </button>
      </div>
    </li>
  );

  if (inboxWindowed) {
    return (
      <div ref={inboxScrollRef} className="max-h-[70dvh] overflow-y-auto overscroll-y-contain border-t border-hairline">
        <ul data-memory-inbox data-memory-inbox-virtualized="true" className="relative" style={{ height: inboxVirtualizer.getTotalSize() }}>
          {inboxVirtualizer.getVirtualItems().map((virtualRow) => {
            const entry = entries[virtualRow.index];
            if (entry === undefined) return null;
            return renderInboxRow(entry, {
              index: virtualRow.index,
              start: virtualRow.start,
              isLast: virtualRow.index === entries.length - 1,
            });
          })}
        </ul>
      </div>
    );
  }
  return (
    <ul data-memory-inbox className="divide-y divide-hairline border-t border-hairline">
      {entries.map((entry) => renderInboxRow(entry))}
    </ul>
  );
}
