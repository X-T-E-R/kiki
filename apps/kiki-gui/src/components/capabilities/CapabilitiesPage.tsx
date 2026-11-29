/**
 * /capabilities — the one place to see and manage what the agent can do.
 *
 * Four tabs, one per kind of capability: Plugins (installed first, then the market), Skills,
 * MCP servers, and Tools (read-only, everything callable). Plugins come first
 * because a plugin bundles the others: installing one adds tools, skills,
 * panels, commands or skins, and its detail says which.
 *
 * State rides the URL (`?tab=`, `?plugin=`, `?view=`, `?workspace=`) so
 * settings, the MCP list and skill rows can deep-link to a plugin, and Back
 * walks detail → home. The settings Skills / MCP / Plugins leaves render the
 * same views (`CapabilityTabBody`), so there is one implementation of each.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Popover } from '@base-ui/react/popover';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { sortWorkspacesByRecency } from '@kiki/session-core/sessions';
import { importHistoryPath, readLastSessionId } from '@kiki/session-core/settings';

import type { PluginUsageTarget } from '@kiki/protocol';

import { useI18n } from '../../i18n';
import { pickWorkspace } from '../../lib/capabilities';
import { floatingSurfaceZIndex, registerOverlay } from '../../lib/uiBusy';
import { useConnection } from '../../state/connection';
import { SidePanel } from '../SidePanel';
import { Icon } from '../icons';
import { MediaPreviewProvider } from '../mediaPreview';
import { PAGE_WIDTH, PageHeader, PageMoreMenu } from '../PageChrome';
import { POPOVER_SURFACE_CLASS, SearchableSelect } from '../SearchableSelect';
import { AddSourceDialog } from './AddSourceDialog';
import { InstallFlow, type InstallRequest } from './InstallFlow';
import { McpView, type McpAddIntent } from './McpView';
import { PluginPanelHost } from './PluginPanelHost';
import { PluginsView, type PluginsRoute } from './PluginsView';
import { SkillsView } from './SkillsView';
import { ToolsView } from './ToolsView';
import { usePluginPanels } from './usePlugins';
import { panelScopeFrom, panelSheetNotice } from './pluginUsage';
import { PluginSettingsPage } from '../settings/plugins/PluginSettingsPage';

export type CapabilityTab = 'plugins' | 'skills' | 'mcp' | 'tools';
const TABS: readonly CapabilityTab[] = ['plugins', 'skills', 'mcp', 'tools'];

function isTab(value: string | null): value is CapabilityTab {
  return value !== null && (TABS as readonly string[]).includes(value);
}

/**
 * Read the plugins sub-route from URL params. The page answers "what do I
 * have, and does any of it need me" first, so a bare visit is the Installed
 * view; the market is one segment over (`?view=market`).
 */
export function pluginsRouteFrom(params: URLSearchParams): PluginsRoute {
  const plugin = params.get('plugin');
  if (plugin !== null && plugin !== '') return { view: 'detail', id: plugin };
  const view = params.get('view');
  if (view === 'market') return { view: 'market' };
  // Import history used to be a plugins sub-view. It is a built-in session
  // surface now, so this case resolves to the market it was carved out of and
  // the redirect below carries the caller to the one address it really has.
  // `?source=` / `?sourcePlugin=` are dropped with it: the new page lists every
  // source itself, so a half-carried handle would preselect nothing.
  if (view === 'import') return { view: 'market' };
  // Media is a plugins sub-view for the same reason import history is: it
  // manages what installed plugin packages can do.
  if (view === 'media') return { view: 'media' };
  // `installed`, and `manage` (its retired name), land here like a bare visit.
  return { view: 'installed' };
}

export function applyPluginsRoute(params: URLSearchParams, route: PluginsRoute): URLSearchParams {
  const next = new URLSearchParams(params);
  next.delete('plugin');
  next.delete('view');
  next.delete('shelf');
  next.delete('source');
  next.delete('sourcePlugin');
  if (route.view === 'detail') next.set('plugin', route.id);
  if (route.view === 'market') next.set('view', 'market');
  if (route.view === 'media') next.set('view', 'media');
  return next;
}

/** Workspace choice shared by Skills and MCP; `?workspace=` wins. */
export function useCapabilityWorkspace() {
  const { client } = useConnection();
  const [params, setParams] = useSearchParams();
  const rawWorkspace = params.get('workspace');
  const requested = rawWorkspace !== null && rawWorkspace !== '' ? rawWorkspace : undefined;
  const workspacesQuery = useQuery({ queryKey: ['workspaces', 'catalog'], queryFn: () => client.listWorkspaceCatalog(), staleTime: 30_000 });
  const sorted = useMemo(() => sortWorkspacesByRecency(workspacesQuery.data?.items ?? []), [workspacesQuery.data]);
  const workspace = pickWorkspace(sorted, requested);
  const workspaceId = workspace?.id ?? '';
  const setWorkspaceId = (next: string) => {
    const updated = new URLSearchParams(params);
    updated.set('workspace', next);
    setParams(updated);
  };
  return { workspaces: sorted, workspace, workspaceId, setWorkspaceId, query: workspacesQuery };
}

export function WorkspacePicker({
  workspaces,
  value,
  onChange,
  id,
}: {
  readonly workspaces: readonly { readonly id: string; readonly name: string; readonly root: string }[];
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly id: string;
}) {
  const { t } = useI18n();
  if (workspaces.length <= 1) return null;
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="shrink-0 text-[12px] text-ink-faint">{t('cap.workspace')}</span>
      <SearchableSelect
        id={id}
        options={workspaces.map((workspace) => ({ value: workspace.id, label: workspace.name, hint: workspace.root, title: workspace.name }))}
        value={value}
        onChange={onChange}
        ariaLabel={t('cap.workspace')}
        placement="auto"
        align="end"
      />
    </div>
  );
}

export function CapabilitiesPage({ onToggleSidebar }: { readonly onToggleSidebar: () => void }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  // A finished native import hands back a real session, and the reader continues
  // it where every other session is opened. The dirty guard in App wraps this
  // navigator, so an unsaved draft is still asked about before leaving.
  const navigate = useNavigate();
  const tab: CapabilityTab = isTab(params.get('tab')) ? params.get('tab') as CapabilityTab : 'plugins';
  const route = pluginsRouteFrom(params);
  const { workspaces, workspace, workspaceId, setWorkspaceId, query: workspacesQuery } = useCapabilityWorkspace();
  const [addMenu, setAddMenu] = useState(false);
  const addTriggerRef = useRef<HTMLButtonElement>(null);
  const intentSeqRef = useRef(0);
  const [skillsSourcesRequest, setSkillsSourcesRequest] = useState(0);
  const [mcpAddIntent, setMcpAddIntent] = useState<McpAddIntent | undefined>(undefined);
  const [adding, setAdding] = useState(false);
  const [install, setInstall] = useState<InstallRequest | null>(null);
  const [settingsPluginId, setSettingsPluginId] = useState<string | null>(null);
  const consumeMcpAddIntent = useCallback((id: number) => {
    setMcpAddIntent((current) => (current?.id === id ? undefined : current));
  }, []);
  const panel = params.get('panel');
  const [panelPluginId, panelId] = panel?.split(':') ?? [];
  const rawSession = params.get('session');
  const sessionId = (rawSession !== null && rawSession !== '' ? rawSession : undefined) ?? readLastSessionId();
  const panelScope = panelScopeFrom(params, { workspaceId, sessionId });

  // Import history moved to the sessions route, where it belongs: bringing an
  // old conversation in is a way of working with sessions, and reading it as a
  // plugin sub-view asked people to install something Kiki already ships. An
  // old link redirects rather than dead-ends, and Back returns to where it
  // came from because this is a replace, not a push.
  useEffect(() => {
    if (params.get('view') !== 'import') return;
    const next = new URLSearchParams(params);
    next.delete('view');
    next.delete('source');
    next.delete('sourcePlugin');
    const query = next.toString();
    setParams(next, { replace: true });
    void navigate(`${importHistoryPath()}${query === '' ? '' : `?${query}`}`, { replace: true });
  }, [params, setParams, navigate]);

  const setTab = (next: CapabilityTab) => {
    const updated = applyPluginsRoute(params, { view: 'installed' });
    if (next === 'plugins') updated.delete('tab');
    else updated.set('tab', next);
    setParams(updated);
  };
  // Focusing a tab that the strip has scrolled past leaves it off screen, and
  // the browser's own scroll-into-view is not allowed here: it walks up to
  // whatever ancestor it finds, which would move the page. Moving the strip's
  // own offset instead is the only scroll this needs. A tab already inside the
  // strip is left exactly where it is, so pointer and touch panning are
  // unaffected.
  const tabStripRef = useRef<HTMLElement>(null);
  const revealTab = (tab: HTMLElement) => {
    const strip = tabStripRef.current;
    if (strip === null) return;
    const stripBox = strip.getBoundingClientRect();
    const tabBox = tab.getBoundingClientRect();
    if (tabBox.left >= stripBox.left && tabBox.right <= stripBox.right) return;
    // Raising `scrollLeft` moves the content left and lowering it moves the
    // content right, so the two edges need opposite signs: a tab past the right
    // edge scrolls forward, a tab past the left edge scrolls back. The
    // distances are the gap between the tab's edge and the strip's edge, so the
    // tab lands flush against the edge it came from.
    if (tabBox.left < stripBox.left) strip.scrollLeft -= stripBox.left - tabBox.left;
    else strip.scrollLeft += tabBox.right - stripBox.right;
  };
  const setRoute = (next: PluginsRoute) => {
    const updated = applyPluginsRoute(params, next);
    updated.delete('tab');
    setParams(updated);
  };
  const openPanel = (pluginId: string, id: string) => {
    const updated = new URLSearchParams(params);
    updated.set('panel', `${pluginId}:${id}`);
    const existingWorkspace = updated.get('workspace');
    const existingSession = updated.get('session');
    if ((existingWorkspace === null || existingWorkspace === '') && (existingSession === null || existingSession === '')) {
      if (workspaceId !== '') updated.set('workspace', workspaceId);
      else if (sessionId !== undefined && sessionId !== '') updated.set('session', sessionId);
    }
    setParams(updated);
  };
  const closePanel = () => {
    const updated = new URLSearchParams(params);
    updated.delete('panel');
    setParams(updated);
  };
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['plugins'] });
    void queryClient.invalidateQueries({ queryKey: ['plugin-marketplace'] });
    void queryClient.invalidateQueries({ queryKey: ['workspaces'] });
    void queryClient.invalidateQueries({ queryKey: ['workspace-skills'] });
    void queryClient.invalidateQueries({ queryKey: ['mcp-servers'] });
    void queryClient.invalidateQueries({ queryKey: ['mcp-managed-servers'] });
    void queryClient.invalidateQueries({ queryKey: ['tools'] });
  };

  const mcpAssistDisabled = (workspace?.root ?? '') === '' && !workspacesQuery.isSuccess;

  const addControl = (
    <div className="relative">
      <button
        ref={addTriggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={addMenu}
        data-capabilities-add
        onClick={() => { setAddMenu((open) => !open); }}
        className="inline-flex min-h-8 items-center gap-1.5 rounded-md bg-ink/[0.06] px-3 text-[13px] leading-5 font-normal text-ink transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.1] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-selected-ink pointer-coarse:min-h-11"
      >
        {t('cap.page.add')}
        <Icon name="chevron" size={12} className="rotate-90" />
      </button>
      {addMenu ? (
        <AddMenu
          anchor={addTriggerRef}
          mcpAssistDisabled={mcpAssistDisabled}
          onClose={() => { setAddMenu(false); }}
          onPick={(kind) => {
            setAddMenu(false);
            if (kind === 'plugin') setAdding(true);
            if (kind === 'skill') {
              setTab('skills');
              setSkillsSourcesRequest((count) => count + 1);
            }
            if (kind === 'mcp' || kind === 'mcp-assist') {
              if (kind === 'mcp-assist' && mcpAssistDisabled) return;
              intentSeqRef.current += 1;
              setTab('mcp');
              setMcpAddIntent({ id: intentSeqRef.current, kind: kind === 'mcp-assist' ? 'assist' : 'new' });
            }
          }}
        />
      ) : null}
    </div>
  );

  return (
    // The session matters here: a session-scoped file id is only resolvable by
    // a preview surface that knows which session it belongs to, and the media
    // sources view lists exactly those. Without it a thumbnail stays on
    // "Loading…" forever rather than admitting it cannot resolve.
    <MediaPreviewProvider sessionId={sessionId} registerSessionOpener={false}>
      <div className="flex h-full min-h-0 flex-col bg-paper" data-capabilities-page={tab}>
        <PageHeader title={t('cap.page.title')} onToggleSidebar={onToggleSidebar} width="split">
          {/* Adding is the page's one action; re-reading the lists is rare
              and sits behind the ⋯. */}
          {addControl}
          <PageMoreMenu menuId="capabilities-more" entries={[{ key: 'refresh', label: t('cap.page.refresh'), run: refresh }]} />
        </PageHeader>
        <div data-settings-scroll className="min-h-0 flex-1 overflow-y-auto px-4 lg:px-6">
          <div className={`mx-auto w-full ${PAGE_WIDTH.split} pb-16 pt-4 min-[720px]:pt-8`}>
            {/* One row of chrome: which kind of capability, and (for Skills and
                MCP) which workspace. Every view below starts at its own
                switch + search. */}
            <div className="mb-6 flex flex-wrap items-center justify-between gap-3 border-b border-hairline pb-3">
              {/* `overflow-x` on its own computes `overflow-y` to `auto`, which
                  turns the strip into a vertical scroll box: the label bleeds
                  1px below the flex line (`-mb-px`) so its underline lands on
                  this row's rule, so there is a real 1px overflow to scroll.
                  Clipping the vertical axis removes the scroll region rather
                  than hiding its bar, which matters because the inherited
                  global `scrollbar-width` is unlayered and outranks a
                  `scrollbar-width: none` utility. The padding gives the clip
                  box room for the underline and the 4px focus ring, and the
                  negative margins pay the same room straight back so the row
                  keeps its spacing and the strip keeps its left edge. */}
              <nav
                ref={tabStripRef}
                aria-label={t('cap.page.tabs')}
                className="-mx-1 -mt-1 -mb-[17px] flex min-w-0 items-end gap-5 overflow-x-auto overflow-y-clip px-1 pt-1 pb-[5px] [scrollbar-width:none]"
                data-capabilities-tab={tab}
              >
                {TABS.map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-current={value === tab ? 'page' : undefined}
                    data-segment={value}
                    onFocus={(event) => { revealTab(event.currentTarget); }}
                    onClick={() => { setTab(value); }}
                    className={`-mb-px shrink-0 border-b-2 pb-2 text-[14px] leading-5 font-normal transition-colors duration-[var(--kiki-motion-quick)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-selected-ink pointer-coarse:min-h-11 ${
                      value === tab ? 'border-ink text-ink' : 'border-transparent text-ink-soft hover:text-ink'
                    }`}
                  >
                    {t(`cap.tab.${value}`)}
                  </button>
                ))}
              </nav>
              {(tab === 'skills' || tab === 'mcp') ? (
                <WorkspacePicker id="capabilities-workspace" workspaces={workspaces} value={workspaceId} onChange={setWorkspaceId} />
              ) : null}
            </div>
            {tab === 'skills' && workspacesQuery.isPending ? (
              <p className="text-[13px] text-ink-faint" role="status" data-capability-workspaces-loading>{t('cap.loadingWorkspaces')}</p>
            ) : tab === 'skills' && workspacesQuery.isError ? (
              <div className="space-y-3" data-capability-workspaces-error>
                <p className="text-[13px] text-danger" role="alert">{t('cap.workspacesFailed')}</p>
                <button type="button" onClick={() => { void workspacesQuery.refetch(); }}
                  disabled={workspacesQuery.isFetching}
                  className="min-h-8 rounded-md bg-ink/[0.06] px-3 text-[13px] text-ink hover:bg-ink/[0.1] disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-selected-ink">
                  {t('common.retry')}
                </button>
              </div>
            ) : (
              <CapabilityTabBody
                tab={tab}
                route={route}
                onRoute={setRoute}
                workspaceId={workspaceId}
                workspaceRoot={workspace?.root}
                skillsSourcesRequest={skillsSourcesRequest}
                externalMcpAddControls
                mcpAddIntent={mcpAddIntent}
                onConsumeMcpAddIntent={consumeMcpAddIntent}
                onOpenPanel={openPanel}
                onOpenPlugin={(id) => { setRoute({ view: 'detail', id }); }}
                sessionId={sessionId}
                onOpenSettings={(id) => { setSettingsPluginId(id); }}
                onOpenImportHistory={({ source, sourcePlugin }) => {
                  void navigate(`${importHistoryPath()}?source=${encodeURIComponent(source)}&sourcePlugin=${encodeURIComponent(sourcePlugin)}`);
                }}
              />
            )}
          </div>
        </div>
      </div>
      {adding ? (
        <AddSourceDialog onClose={() => { setAdding(false); }} onPreview={(request) => { setAdding(false); setInstall(request); }} />
      ) : null}
      {install !== null ? <InstallFlow request={install} onClose={() => { setInstall(null); }} /> : null}
      {panelPluginId !== undefined && panelId !== undefined ? (
        <PanelSheet pluginId={panelPluginId} panelId={panelId} sessionId={panelScope.sessionId} target={panelScope.target} onClose={closePanel} />
      ) : null}
      {settingsPluginId !== null ? (
        <SidePanel
          onClose={() => { setSettingsPluginId(null); }}
          title={t('cap.detail.openSettings')}
          overlayId="plugin-settings-sheet"
          width="lg"
          data={{ 'data-plugin-settings-sheet': settingsPluginId }}
        >
          <PluginSettingsPage
            pluginId={settingsPluginId}
            hideBack
            onBack={() => { setSettingsPluginId(null); }}
          />
        </SidePanel>
      ) : null}
    </MediaPreviewProvider>
  );
}

/** The tab bodies, shared verbatim by the page and the settings leaves. */
export function CapabilityTabBody({
  tab,
  route,
  onRoute,
  workspaceId,
  workspaceRoot,
  skillsSourcesRequest,
  externalMcpAddControls = false,
  mcpAddIntent,
  onConsumeMcpAddIntent,
  onOpenPanel,
  onOpenPlugin,
  onOpenImportHistory,
  sessionId,
  onOpenSettings,
}: {
  readonly tab: CapabilityTab;
  readonly route: PluginsRoute;
  readonly onRoute: (next: PluginsRoute) => void;
  readonly workspaceId: string;
  readonly workspaceRoot?: string;
  readonly skillsSourcesRequest?: number;
  readonly externalMcpAddControls?: boolean;
  readonly mcpAddIntent?: McpAddIntent;
  readonly onConsumeMcpAddIntent?: (id: number) => void;
  readonly onOpenPanel?: (pluginId: string, panelId: string) => void;
  readonly onOpenPlugin?: (pluginId: string) => void;
  /** The built-in import-history page; a source plugin hands its source to it. */
  readonly onOpenImportHistory?: (source: { readonly source: string; readonly sourcePlugin: string }) => void;
  /** Session in focus; the media sub-view lists its jobs. */
  readonly sessionId?: string;
  /** A plugin's own settings page; the plugins tab links there instead of
   *  embedding the form, so both surfaces edit the plugin in one place. */
  readonly onOpenSettings?: (pluginId: string) => void;
}) {
  if (tab === 'plugins') return <PluginsView route={route} onRoute={onRoute} workspaceRoot={workspaceRoot} onOpenPanel={onOpenPanel} onOpenImportHistory={onOpenImportHistory} sessionId={sessionId} onOpenSettings={onOpenSettings} />;
  if (tab === 'skills') return <SkillsView workspaceId={workspaceId} onOpenPlugin={onOpenPlugin} openSourcesRequest={skillsSourcesRequest} />;
  if (tab === 'mcp') {
    return (
      <McpView
        cwd={workspaceRoot ?? ''}
        externalAddControls={externalMcpAddControls}
        addIntent={mcpAddIntent}
        onConsumeAddIntent={onConsumeMcpAddIntent}
      />
    );
  }
  return <ToolsView />;
}

type AddMenuKind = 'plugin' | 'skill' | 'mcp' | 'mcp-assist';

function AddMenu({ anchor, mcpAssistDisabled, onClose, onPick }: {
  readonly anchor: React.RefObject<HTMLButtonElement | null>;
  readonly mcpAssistDisabled?: boolean;
  readonly onClose: () => void;
  readonly onPick: (kind: AddMenuKind) => void;
}) {
  const { t } = useI18n();
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const unregister = registerOverlay('capabilities-add-menu');
    const frame = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        anchor.current?.focus();
      }
    };
    const onDown = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || event.target.closest('[data-capabilities-add-menu],[data-capabilities-add]') === null) onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onDown);
    return () => {
      cancelAnimationFrame(frame);
      unregister();
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onDown);
    };
  }, [anchor, onClose]);
  const items: readonly { kind: AddMenuKind; label: string; hint: string; disabled?: boolean }[] = [
    { kind: 'plugin', label: t('cap.add.plugin'), hint: t('cap.add.pluginHint') },
    { kind: 'skill', label: t('st.caps.addDir'), hint: t('st.caps.sourcesButton') },
    { kind: 'mcp', label: t('cap.add.mcp'), hint: t('cap.add.mcpHint') },
    { kind: 'mcp-assist', label: t('st.mcp.askKiki'), hint: t('st.mcp.askKikiAria'), disabled: mcpAssistDisabled === true },
  ];
  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
    if (buttons.length === 0) return;
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      buttons[(index + 1 + buttons.length) % buttons.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      buttons[(index - 1 + buttons.length) % buttons.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      buttons[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      buttons[buttons.length - 1]?.focus();
    } else if (event.key === 'Tab') {
      onClose();
    }
  };
  return (
    <Popover.Root
      open
      modal={false}
      onOpenChange={(nextOpen, eventDetails) => {
        if (nextOpen) return;
        if (eventDetails.reason === 'escape-key') {
          onClose();
          anchor.current?.focus();
          return;
        }
        eventDetails.cancel();
      }}
    >
      <Popover.Portal>
        <Popover.Positioner
          anchor={anchor}
          side="bottom"
          align="end"
          sideOffset={4}
          collisionPadding={8}
          positionMethod="fixed"
          style={{ zIndex: floatingSurfaceZIndex(anchor.current) }}
        >
          <Popover.Popup
            ref={menuRef}
            role="menu"
            data-capabilities-add-menu
            initialFocus={false}
            finalFocus={false}
            onKeyDown={onMenuKeyDown}
            className={`anim-enter w-64 p-1 outline-none ${POPOVER_SURFACE_CLASS}`}
          >
            {items.map((item) => (
              <button
                key={item.kind}
                type="button"
                role="menuitem"
                disabled={item.disabled}
                data-capabilities-add-item={item.kind}
                data-mcp-add={item.kind === 'mcp' ? '' : undefined}
                data-mcp-ask-kiki={item.kind === 'mcp-assist' ? '' : undefined}
                onClick={() => { onPick(item.kind); }}
                className="flex min-h-10 w-full flex-col items-start justify-center rounded-lg px-3 py-2 text-left transition-colors hover:bg-ink/[0.05] focus-visible:outline-2 focus-visible:outline-selected-ink disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent pointer-coarse:min-h-11"
              >
                <span className="text-[13px] text-ink">{item.label}</span>
                <span className="text-[12px] leading-4 text-ink-faint">{item.hint}</span>
              </button>
            ))}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

function PanelSheet({ pluginId, panelId, sessionId, target, onClose }: {
  readonly pluginId: string;
  readonly panelId: string;
  readonly sessionId?: string;
  /** The scope the panel is opened for; a workspace panel is served only for it. */
  readonly target?: PluginUsageTarget;
  readonly onClose: () => void;
}) {
  const { t } = useI18n();
  const panels = usePluginPanels(target);
  const entry = panels.data?.panels.find((item) => item.pluginId === pluginId && item.id === panelId);
  const label = entry?.label ?? panelId;
  const notice = panelSheetNotice({ slot: entry?.slot, target, sessionId });
  const noticeKey = notice === 'session' ? 'cap.panel.session'
    : notice === 'workspace' ? 'cap.panel.workspace'
    : notice === 'settings' ? 'cap.panel.settings'
    : notice === 'session-required' ? 'cap.panel.noSession'
    : undefined;
  return (
    <SidePanel
      onClose={onClose}
      title={label}
      description={noticeKey !== undefined ? <span data-plugin-panel-context={notice}>{t(noticeKey)}</span> : undefined}
      overlayId="plugin-panel"
      width="lg"
      flushBody
      data={{ 'data-plugin-panel-sheet': `${pluginId}:${panelId}` }}
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <PluginPanelHost
          pluginId={pluginId}
          panelId={panelId}
          label={label}
          sessionId={sessionId}
          target={target}
          className="h-full min-h-0 min-w-0 w-full flex-1"
        />
      </div>
    </SidePanel>
  );
}
