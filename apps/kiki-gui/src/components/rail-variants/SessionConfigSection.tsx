/**
 * First-screen conversation settings inside the Right Inspector `Config` tab:
 * notifications (`全部 | 仅紧急 | 关闭`), pin, private mode, live-synced
 * approvals & plan mode, inline title rename, working directory copy/open,
 * and archive/restore/export actions.
 */

import { memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router-dom';
import type { PermissionMode, Session } from '@kiki/protocol';
import { exportSessionArchive, sessionActionErrorText } from '@kiki/session-core/commands';
import { errorText } from '@kiki/session-core/i18n';
import { MAIN_AGENT_ID, type SessionViewState } from '@kiki/session-core/session';
import {
  isPinnedSession,
  pinMetadataPatch,
  SESSION_PIN_META_KEY,
} from '@kiki/session-core/sessions';

import { useHost } from '../../host';
import { useI18n } from '../../i18n';
import { copyTextToClipboard } from '../../lib/clipboard';
import { PERMISSION_MODES, RECOMMENDED_PERMISSION_MODE } from '../../lib/permissionModes';
import { invalidatePersonaSessionLists } from '../../lib/personaFreshness';
import { parsePlaceConnectionId, placeNewPath } from '../../lib/placeRoutes';
import { isImeKeyEvent } from '../../lib/shortcuts';
import { readTopLevelThreads } from '../../lib/threadDisplayMemory';
import { pushToast } from '../../lib/toasts';
import { useOptionalConnection, useOptionalControllerRegistry } from '../../state/connection';
import { INSPECTOR_HEAD } from '../agent-panel/InspectorSection';
import { Toggle } from '../controls';
import { Icon } from '../icons';
import { isSubagentSession } from '../room/threadRooms';
import { WorktreeArchiveDialog } from '../WorktreeArchiveDialog';
import { SessionNotificationControl } from './SessionNotificationControl';
import { FOCUS_RING } from './shell';
import { patchRailSessionCaches } from './useResolvedRailSession';

const noopSubscribe = (): (() => void) => () => {};

const PERMISSION_SHORT_LABEL_KEY = {
  manual: 'rail.config.perm.manual',
  auto: 'rail.config.perm.auto',
  review: 'rail.config.perm.review',
  yolo: 'rail.config.perm.yolo',
} as const satisfies Record<PermissionMode, 'rail.config.perm.manual' | 'rail.config.perm.auto' | 'rail.config.perm.review' | 'rail.config.perm.yolo'>;

function useMainControllerState(sessionId: string): SessionViewState | undefined {
  const registry = useOptionalControllerRegistry();
  const subscribeRegistry = useCallback(
    (listener: () => void) => (registry === null ? noopSubscribe() : registry.subscribe(listener)),
    [registry],
  );
  const generation = useSyncExternalStore(subscribeRegistry, () => registry?.snapshot() ?? 0, () => 0);
  const controller = useMemo(() => {
    if (registry === null) return undefined;
    for (const candidate of registry) {
      if (candidate.sessionId === sessionId) return candidate;
    }
    return undefined;
  }, [registry, generation, sessionId]);
  const subscribeMain = useCallback(
    (listener: () => void) => (controller === undefined ? noopSubscribe() : controller.subscribeAgent(MAIN_AGENT_ID, listener)),
    [controller],
  );
  const readMain = useCallback(() => controller?.getAgentState(MAIN_AGENT_ID), [controller]);
  return useSyncExternalStore(subscribeMain, readMain, readMain);
}

export interface SessionConfigSectionProps {
  readonly sessionId: string;
  readonly session: Session | undefined;
  readonly state: SessionViewState;
  readonly isMainAgent: boolean;
}

export const SessionConfigSection = memo(function SessionConfigSection({
  sessionId,
  session,
  state,
  isMainAgent,
}: SessionConfigSectionProps) {
  const { t, locale } = useI18n();
  const host = useHost();
  const location = useLocation();
  const navigate = useNavigate();
  const connection = useOptionalConnection();
  const queryClient = useContext(QueryClientContext);
  const client = connection?.client;
  const scopeId = connection?.scopeId ?? 'local';
  const permLabelId = useId();
  const mainControllerState = useMainControllerState(sessionId);
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;
  const archiveTargetPath = placeNewPath(parsePlaceConnectionId(location.pathname));

  const canUpdateProfile = client !== undefined && typeof client.updateSessionProfile === 'function';
  const canArchive = client !== undefined && typeof client.archiveSession === 'function';
  const canRestore = client !== undefined && typeof client.restoreSession === 'function';
  const canExport = client !== undefined && typeof client.exportSession === 'function';

  // ---- Pin state ----
  const serverPinned = session !== undefined ? isPinnedSession(session) : false;
  const [optimisticPin, setOptimisticPin] = useState<{ readonly id: string; readonly value: boolean; readonly baseline: boolean } | null>(null);
  const [pinBusy, setPinBusy] = useState(false);
  useEffect(() => {
    setOptimisticPin((current) => {
      if (current === null) return null;
      if (current.id !== sessionId || serverPinned !== current.baseline) return null;
      return current;
    });
  }, [sessionId, serverPinned]);
  const pinned = optimisticPin !== null && optimisticPin.id === sessionId ? optimisticPin.value : serverPinned;

  // ---- Private state ----
  const serverPrivate = session?.private === true;
  const [optimisticPrivate, setOptimisticPrivate] = useState<{ readonly id: string; readonly value: boolean; readonly baseline: boolean } | null>(null);
  const [privateBusy, setPrivateBusy] = useState(false);
  useEffect(() => {
    setOptimisticPrivate((current) => {
      if (current === null) return null;
      if (current.id !== sessionId || serverPrivate !== current.baseline) return null;
      return current;
    });
  }, [sessionId, serverPrivate]);
  const isPrivate = optimisticPrivate !== null && optimisticPrivate.id === sessionId ? optimisticPrivate.value : serverPrivate;
  const canTogglePrivate = session !== undefined && session.ephemeral !== true && !isSubagentSession(session);

  // ---- Live permission mode & plan mode (synced with SessionController + Composer) ----
  const serverPermissionMode: PermissionMode =
    mainControllerState?.permissionMode ??
    state.permissionMode ??
    session?.agent_config?.permission_mode ??
    RECOMMENDED_PERMISSION_MODE;
  const serverPlanMode: boolean =
    mainControllerState?.planMode ??
    state.planMode ??
    session?.agent_config?.plan_mode ??
    false;

  const [optimisticPerm, setOptimisticPerm] = useState<{ readonly id: string; readonly mode: PermissionMode; readonly baseline: PermissionMode } | null>(null);
  const [permBusy, setPermBusy] = useState(false);
  useEffect(() => {
    setOptimisticPerm((current) => {
      if (current === null) return null;
      if (current.id !== sessionId || serverPermissionMode !== current.baseline) return null;
      return current;
    });
  }, [sessionId, serverPermissionMode]);
  const activePermissionMode = optimisticPerm !== null && optimisticPerm.id === sessionId ? optimisticPerm.mode : serverPermissionMode;

  const [optimisticPlan, setOptimisticPlan] = useState<{ readonly id: string; readonly value: boolean; readonly baseline: boolean } | null>(null);
  const [planBusy, setPlanBusy] = useState(false);
  useEffect(() => {
    setOptimisticPlan((current) => {
      if (current === null) return null;
      if (current.id !== sessionId || serverPlanMode !== current.baseline) return null;
      return current;
    });
  }, [sessionId, serverPlanMode]);
  const activePlanMode = optimisticPlan !== null && optimisticPlan.id === sessionId ? optimisticPlan.value : serverPlanMode;

  const isExternalExecutor =
    session?.executor_id !== undefined &&
    session.executor_id !== '' &&
    session.executor_id !== 'native';
  const negotiatedPermissions = session?.negotiated?.permission_modes;
  const offeredPermissionModes = useMemo(() => {
    if (!isExternalExecutor || negotiatedPermissions === undefined) return PERMISSION_MODES;
    if (negotiatedPermissions.length === 0) return [];
    const allowed = new Set<string>(negotiatedPermissions);
    return PERMISSION_MODES.filter((mode) => allowed.has(mode.id));
  }, [isExternalExecutor, negotiatedPermissions]);
  const nativeAutoPermission = isExternalExecutor && negotiatedPermissions?.includes('auto') === true;

  // ---- Inline title rename ----
  const serverTitle = session?.title ?? '';
  const [optimisticTitle, setOptimisticTitle] = useState<{ readonly id: string; readonly value: string; readonly baseline: string } | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [titleBusy, setTitleBusy] = useState(false);
  const titleInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setOptimisticTitle((current) => {
      if (current === null) return null;
      if (current.id !== sessionId || serverTitle !== current.baseline) return null;
      return current;
    });
  }, [sessionId, serverTitle]);
  const effectiveTitle = optimisticTitle !== null && optimisticTitle.id === sessionId ? optimisticTitle.value : serverTitle;

  // ---- Archive / restore / export ----
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [confirmWorktree, setConfirmWorktree] = useState<Session | null>(null);

  useEffect(() => {
    setPinBusy(false);
    setPrivateBusy(false);
    setPermBusy(false);
    setPlanBusy(false);
    setEditingTitle(false);
    setTitleBusy(false);
    setArchiveBusy(false);
    setExportBusy(false);
    setConfirmWorktree(null);
  }, [sessionId]);
  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [editingTitle]);

  const refreshLists = useCallback(() => {
    if (queryClient === undefined) return;
    void queryClient.invalidateQueries({ queryKey: ['sessions'] });
    void queryClient.invalidateQueries({ queryKey: ['archived-sessions'] });
    invalidatePersonaSessionLists(queryClient);
  }, [queryClient]);

  const handleTogglePin = (nextChecked: boolean) => {
    if (session === undefined || !canUpdateProfile || pinBusy) return;
    const targetId = session.id;
    const nextPinned = nextChecked;
    const previousPinned = serverPinned;
    const previousPinMetaValue = (session.metadata as Record<string, unknown> | undefined)?.[SESSION_PIN_META_KEY];
    setOptimisticPin({ id: targetId, value: nextPinned, baseline: serverPinned });
    setPinBusy(true);
    if (queryClient !== undefined) {
      const optimisticPatch = pinMetadataPatch(session, nextPinned);
      patchRailSessionCaches(
        queryClient,
        scopeId,
        targetId,
        (entry) => {
          const merged: Record<string, unknown> = { ...entry.metadata, ...optimisticPatch, cwd: entry.metadata.cwd };
          if (!nextPinned) delete merged[SESSION_PIN_META_KEY];
          return { ...entry, metadata: merged as Session['metadata'] };
        },
        (row) => ({ ...row, pinned: nextPinned }),
      );
    }
    const write = async () => {
      const authoritative = typeof client.getSession === 'function' ? await client.getSession(targetId) : session;
      const metadata = pinMetadataPatch(authoritative, nextPinned);
      const updated = await client.updateSessionProfile(targetId, { metadata });
      if (queryClient !== undefined) {
        patchRailSessionCaches(
          queryClient,
          scopeId,
          targetId,
          (entry) => {
            const base = updated !== undefined && updated !== null && typeof updated === 'object' && 'id' in updated ? updated : entry;
            const merged: Record<string, unknown> = { ...entry.metadata, ...(base.metadata ?? {}), ...metadata, cwd: base.metadata?.cwd ?? entry.metadata.cwd };
            if (!nextPinned) delete merged[SESSION_PIN_META_KEY];
            return { ...base, metadata: merged as Session['metadata'] };
          },
          (row) => ({ ...row, pinned: nextPinned }),
        );
      }
      refreshLists();
    };
    void write()
      .catch((error: unknown) => {
        if (activeSessionRef.current === targetId) setOptimisticPin(null);
        if (queryClient !== undefined) {
          patchRailSessionCaches(
            queryClient,
            scopeId,
            targetId,
            (entry) => {
              const restored: Record<string, unknown> = { ...entry.metadata };
              if (previousPinMetaValue === undefined) delete restored[SESSION_PIN_META_KEY];
              else restored[SESSION_PIN_META_KEY] = previousPinMetaValue;
              return { ...entry, metadata: restored as Session['metadata'] };
            },
            (row) => ({ ...row, pinned: previousPinned }),
          );
        }
        refreshLists();
        pushToast({ tone: 'error', text: errorText(locale, error) });
      })
      .finally(() => {
        if (activeSessionRef.current === targetId) setPinBusy(false);
      });
  };

  const handleTogglePrivate = (nextPrivate: boolean) => {
    if (session === undefined || !canUpdateProfile || !canTogglePrivate || privateBusy) return;
    const targetId = session.id;
    const previousPrivate = serverPrivate;
    setOptimisticPrivate({ id: targetId, value: nextPrivate, baseline: serverPrivate });
    setPrivateBusy(true);
    const updateFn = typeof client.updateSession === 'function' ? client.updateSession.bind(client) : client.updateSessionProfile.bind(client);
    void updateFn(targetId, { private: nextPrivate })
      .then((updated) => {
        if (queryClient !== undefined) {
          patchRailSessionCaches(
            queryClient,
            scopeId,
            targetId,
            (entry) => ({ ...entry, ...(updated && typeof updated === 'object' ? updated : {}), private: nextPrivate }),
            (row) => ({ ...row, private: nextPrivate }),
          );
          void queryClient.invalidateQueries({ queryKey: ['global-search'] });
        }
        refreshLists();
        pushToast({ tone: 'success', text: t(nextPrivate ? 'private.madeToast' : 'private.exitedToast') });
      })
      .catch((error: unknown) => {
        if (activeSessionRef.current === targetId) setOptimisticPrivate(null);
        if (queryClient !== undefined) {
          patchRailSessionCaches(
            queryClient,
            scopeId,
            targetId,
            (entry) => ({ ...entry, private: previousPrivate }),
            (row) => ({ ...row, private: previousPrivate }),
          );
        }
        pushToast({ tone: 'error', text: t('private.updateFailed', { detail: errorText(locale, error) }) });
      })
      .finally(() => {
        if (activeSessionRef.current === targetId) setPrivateBusy(false);
      });
  };

  const handleChangePermission = (nextMode: PermissionMode) => {
    if (!canUpdateProfile || permBusy || nextMode === activePermissionMode) return;
    const targetId = sessionId;
    setOptimisticPerm({ id: targetId, mode: nextMode, baseline: serverPermissionMode });
    setPermBusy(true);
    void client
      .updateSessionProfile(targetId, { agent_config: { permission_mode: nextMode } })
      .then((updated) => {
        if (queryClient !== undefined) {
          patchRailSessionCaches(queryClient, scopeId, targetId, (entry) => ({
            ...entry,
            ...(updated && typeof updated === 'object' ? updated : {}),
            agent_config: {
              ...entry.agent_config,
              ...(updated?.agent_config ?? {}),
              permission_mode: nextMode,
            },
          }));
        }
      })
      .catch((error: unknown) => {
        if (activeSessionRef.current === targetId) setOptimisticPerm(null);
        pushToast({ tone: 'error', text: t('sv.modeUpdateFailed', { detail: errorText(locale, error) }) });
      })
      .finally(() => {
        if (activeSessionRef.current === targetId) setPermBusy(false);
      });
  };

  const handleTogglePlan = (nextPlan: boolean) => {
    if (!canUpdateProfile || planBusy || nextPlan === activePlanMode) return;
    const targetId = sessionId;
    setOptimisticPlan({ id: targetId, value: nextPlan, baseline: serverPlanMode });
    setPlanBusy(true);
    void client
      .updateSessionProfile(targetId, { agent_config: { plan_mode: nextPlan } })
      .then((updated) => {
        if (queryClient !== undefined) {
          patchRailSessionCaches(queryClient, scopeId, targetId, (entry) => ({
            ...entry,
            ...(updated && typeof updated === 'object' ? updated : {}),
            agent_config: {
              ...entry.agent_config,
              ...(updated?.agent_config ?? {}),
              plan_mode: nextPlan,
            },
          }));
        }
      })
      .catch((error: unknown) => {
        if (activeSessionRef.current === targetId) setOptimisticPlan(null);
        pushToast({ tone: 'error', text: t('sv.modeUpdateFailed', { detail: errorText(locale, error) }) });
      })
      .finally(() => {
        if (activeSessionRef.current === targetId) setPlanBusy(false);
      });
  };

  const beginRename = () => {
    if (session === undefined || !canUpdateProfile) return;
    const rawTitle = effectiveTitle.trim();
    const current = rawTitle !== '' ? effectiveTitle : (session.last_prompt?.trim() ?? '');
    setTitleDraft(current);
    setEditingTitle(true);
  };

  const commitRename = () => {
    if (session === undefined || !canUpdateProfile || titleBusy) {
      setEditingTitle(false);
      return;
    }
    const targetId = session.id;
    const next = titleDraft.trim();
    const currentTitle = effectiveTitle.trim();
    if (next === '' || next === currentTitle) {
      setEditingTitle(false);
      return;
    }
    const previousTitle = serverTitle;
    setOptimisticTitle({ id: targetId, value: next, baseline: serverTitle });
    setTitleBusy(true);
    setEditingTitle(false);
    if (queryClient !== undefined) {
      patchRailSessionCaches(
        queryClient,
        scopeId,
        targetId,
        (entry) => ({ ...entry, title: next }),
        (row) => ({ ...row, title: next }),
      );
    }
    void client
      .updateSessionProfile(targetId, { title: next })
      .then((updated) => {
        if (queryClient !== undefined) {
          patchRailSessionCaches(
            queryClient,
            scopeId,
            targetId,
            (entry) => ({ ...entry, ...(updated && typeof updated === 'object' ? updated : {}), title: next }),
            (row) => ({ ...row, title: next }),
          );
        }
        refreshLists();
      })
      .catch((error: unknown) => {
        if (activeSessionRef.current === targetId) setOptimisticTitle(null);
        if (queryClient !== undefined) {
          patchRailSessionCaches(
            queryClient,
            scopeId,
            targetId,
            (entry) => ({ ...entry, title: previousTitle }),
            (row) => ({ ...row, title: previousTitle }),
          );
        }
        refreshLists();
        pushToast({ tone: 'error', text: errorText(locale, error) });
      })
      .finally(() => {
        if (activeSessionRef.current === targetId) setTitleBusy(false);
      });
  };

  const handleArchiveOrRestore = () => {
    if (session === undefined || archiveBusy) return;
    const targetId = session.id;
    const archived = session.archived === true;
    if (archived) {
      if (!canRestore) return;
      setArchiveBusy(true);
      void client
        .restoreSession(targetId)
        .then((restored) => {
          if (queryClient !== undefined) {
            patchRailSessionCaches(
              queryClient,
              scopeId,
              targetId,
              (entry) => ({ ...entry, ...(restored && typeof restored === 'object' ? restored : {}), archived: false }),
              (row) => ({ ...row, archived: false }),
            );
          }
          refreshLists();
        })
        .catch((error: unknown) => {
          pushToast({ tone: 'error', text: errorText(locale, error) });
        })
        .finally(() => {
          if (activeSessionRef.current === targetId) setArchiveBusy(false);
        });
      return;
    }
    if (!canArchive) return;
    if (session.worktree !== undefined) {
      setConfirmWorktree(session);
      return;
    }
    setArchiveBusy(true);
    const exclude = [...readTopLevelThreads(scopeId)].filter((id) => id !== targetId);
    void client
      .archiveSession(targetId, { include_attached: true, exclude_session_ids: exclude })
      .then(() => {
        if (queryClient !== undefined) {
          patchRailSessionCaches(
            queryClient,
            scopeId,
            targetId,
            (entry) => ({ ...entry, archived: true }),
            (row) => ({ ...row, archived: true }),
          );
        }
        refreshLists();
        if (activeSessionRef.current === targetId) {
          void navigate(archiveTargetPath);
        }
      })
      .catch((error: unknown) => {
        refreshLists();
        pushToast({ tone: 'error', text: errorText(locale, error) });
      })
      .finally(() => {
        if (activeSessionRef.current === targetId) setArchiveBusy(false);
      });
  };

  const handleExport = () => {
    if (session === undefined || client === undefined || !canExport || exportBusy) return;
    const targetId = session.id;
    setExportBusy(true);
    const rawTitle = effectiveTitle.trim();
    const label = rawTitle !== '' ? effectiveTitle : (session.last_prompt?.trim() ?? t('sidebar.untitled'));
    void exportSessionArchive({ client, host, refreshSessions: refreshLists, navigate }, session)
      .then((saved) => {
        if (saved) pushToast({ tone: 'success', text: t('action.exportDone', { title: label }) });
      })
      .catch((error: unknown) => {
        pushToast({ tone: 'error', text: t('action.exportFailed', { detail: sessionActionErrorText(locale, error) }) });
      })
      .finally(() => {
        if (activeSessionRef.current === targetId) setExportBusy(false);
      });
  };

  const showExecutionControls = canUpdateProfile || state.permissionMode !== undefined || session?.agent_config?.permission_mode !== undefined;
  const hasAnyContent = session !== undefined || showExecutionControls;
  if (!hasAnyContent) return null;

  const cwd = session?.metadata?.cwd?.trim() ?? '';
  const canRevealCwd = cwd !== '' && !scopeId.startsWith('ssh:') && host.revealPath !== undefined;
  const rawTitle = effectiveTitle.trim();
  const displayTitle = session !== undefined
    ? (rawTitle !== '' ? effectiveTitle : (session.last_prompt?.trim() || t('rail.config.titlePlaceholder')))
    : '';
  const isArchived = session?.archived === true;
  const hasQuickActions = session !== undefined && ((isArchived ? canRestore : canArchive) || canExport);

  return (
    <section data-rail-session-settings="" className="pb-3">
      <header className="flex h-7 min-w-0 items-center justify-between gap-2">
        <h3 className={INSPECTOR_HEAD}>{t('rail.config.sessionTitle')}</h3>
        {!isMainAgent ? (
          <span data-rail-session-scope="" className="shrink-0 text-[11.5px] font-normal text-ink-faint">
            {t('rail.config.scopeConversation')}
          </span>
        ) : null}
      </header>

      <div className="mt-0.5 space-y-1">
        {session !== undefined ? (
          <SessionNotificationControl session={session} embedded />
        ) : null}

        {session !== undefined ? (
          <div data-rail-session-pin="">
            <Toggle
              layout="row"
              label={t('rail.config.pin')}
              checked={pinned}
              disabled={pinBusy || !canUpdateProfile}
              dataAttr="data-rail-pin-switch"
              onChange={handleTogglePin}
            />
          </div>
        ) : null}

        {canTogglePrivate ? (
          <div data-rail-session-private="">
            <Toggle
              layout="row"
              label={t('rail.config.private')}
              checked={isPrivate}
              disabled={privateBusy || !canUpdateProfile}
              dataAttr="data-rail-private-switch"
              onChange={handleTogglePrivate}
            />
          </div>
        ) : session?.private === true ? (
          <div data-rail-session-private="readonly" className="flex min-h-7 items-center justify-between gap-2">
            <span className="text-[13px] font-normal text-ink">{t('rail.config.private')}</span>
            <span className="inline-flex items-center gap-1 text-[12px] font-normal text-ink-faint">
              <Icon name="lock" size={12} />
              {t('private.badge')}
            </span>
          </div>
        ) : null}

        {showExecutionControls ? (
          <div data-rail-session-execution="" className="space-y-1.5 pt-1">
            {offeredPermissionModes.length > 0 ? (
              <div data-rail-permission-mode={activePermissionMode} className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span id={permLabelId} className="text-[13px] font-normal text-ink">
                    {t('rail.config.permissionMode')}
                  </span>
                </div>
                <div
                  role="radiogroup"
                  aria-labelledby={permLabelId}
                  className="grid gap-0.5 rounded-md bg-ink/[0.04] p-0.5"
                  style={{ gridTemplateColumns: `repeat(${offeredPermissionModes.length}, minmax(0, 1fr))` }}
                >
                  {offeredPermissionModes.map((mode) => {
                    const checked = activePermissionMode === mode.id;
                    const isDanger = mode.tone === 'danger';
                    const hintKey = mode.id === 'auto' && nativeAutoPermission ? 'composer.perm.autoNativeHint' : mode.hintKey;
                    return (
                      <button
                        key={mode.id}
                        type="button"
                        role="radio"
                        aria-checked={checked}
                        data-rail-permission-option={mode.id}
                        title={`${t(mode.labelKey)} — ${t(hintKey)}`}
                        disabled={permBusy || !canUpdateProfile}
                        onClick={() => { handleChangePermission(mode.id); }}
                        className={`h-6 cursor-pointer truncate rounded-[5px] px-1.5 text-[11.5px] leading-none font-normal transition-colors disabled:cursor-default disabled:opacity-60 ${FOCUS_RING} ${
                          checked
                            ? isDanger
                              ? 'bg-danger/12 text-danger shadow-[0_1px_2px_rgba(0,0,0,0.06)]'
                              : 'bg-paper text-ink shadow-[0_1px_2px_rgba(0,0,0,0.06)]'
                            : isDanger
                              ? 'text-ink-faint hover:text-danger'
                              : 'text-ink-faint hover:text-ink'
                        }`}
                      >
                        {t(PERMISSION_SHORT_LABEL_KEY[mode.id])}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : isExternalExecutor ? (
              <p className="text-[11.5px] leading-4 text-ink-faint">{t('subagent.runtimeModesExternal')}</p>
            ) : null}

            {!isExternalExecutor || negotiatedPermissions === undefined || negotiatedPermissions.length > 0 ? (
              <div data-rail-plan-mode={activePlanMode ? 'on' : 'off'}>
                <Toggle
                  layout="row"
                  label={t('rail.config.planMode')}
                  checked={activePlanMode}
                  disabled={planBusy || !canUpdateProfile}
                  dataAttr="data-rail-plan-switch"
                  onChange={handleTogglePlan}
                />
              </div>
            ) : null}
          </div>
        ) : null}

        {session !== undefined ? (
          <div data-rail-session-manage="" className="mt-2 space-y-1.5 border-t border-hairline/70 pt-2">
            {/* Inline title rename */}
            <div data-rail-session-title="" className="flex min-h-7 items-center gap-2">
              <span className="shrink-0 text-[12px] font-normal text-ink-faint">{t('rail.config.titleLabel')}</span>
              {editingTitle ? (
                <input
                  ref={titleInputRef}
                  type="text"
                  data-rail-session-title-input=""
                  aria-label={t('rail.config.titleEdit')}
                  value={titleDraft}
                  disabled={titleBusy}
                  onChange={(event) => { setTitleDraft(event.target.value); }}
                  onBlur={commitRename}
                  onKeyDown={(event) => {
                    if (isImeKeyEvent(event)) return;
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      commitRename();
                    } else if (event.key === 'Escape') {
                      event.stopPropagation();
                      setEditingTitle(false);
                    }
                  }}
                  className="h-6 min-w-0 flex-1 rounded-md border border-hairline bg-paper px-1.5 text-[12.5px] font-normal text-ink outline-none focus:border-accent"
                />
              ) : (
                <button
                  type="button"
                  data-rail-session-title-edit=""
                  disabled={!canUpdateProfile || titleBusy}
                  title={canUpdateProfile ? `${displayTitle} — ${t('rail.config.titleEdit')}` : displayTitle}
                  onClick={beginRename}
                  className={`group flex h-7 min-w-0 flex-1 cursor-pointer items-center justify-end gap-1 rounded-md px-1.5 text-right text-[12.5px] font-normal text-ink transition-colors hover:bg-ink/[0.04] disabled:cursor-default disabled:hover:bg-transparent ${FOCUS_RING}`}
                >
                  <span className="min-w-0 truncate">{displayTitle}</span>
                  {canUpdateProfile ? (
                    <Icon name="edit" size={12} className="shrink-0 text-ink-faint transition-colors group-hover:text-ink" />
                  ) : null}
                </button>
              )}
            </div>

            {/* Working directory copy / reveal */}
            {cwd !== '' ? (
              <div data-rail-session-cwd="" className="flex min-h-7 items-center gap-1.5">
                <span className="shrink-0 text-[12px] font-normal text-ink-faint">{t('rail.config.workDir')}</span>
                <span
                  title={cwd}
                  className="min-w-0 flex-1 truncate text-right font-mono text-[11.5px] font-normal text-ink-soft"
                  style={{ direction: 'rtl', unicodeBidi: 'plaintext' }}
                >
                  {cwd}
                </span>
                <span className="flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    data-rail-session-copy-cwd=""
                    title={t('menu.copyWorkingDirectory')}
                    aria-label={t('menu.copyWorkingDirectory')}
                    onClick={() => {
                      void copyTextToClipboard(cwd)
                        .then(() => { pushToast({ tone: 'success', text: t('rail.config.copyPathDone') }); })
                        .catch((error: unknown) => { pushToast({ tone: 'error', text: errorText(locale, error) }); });
                    }}
                    className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11.5px] font-normal text-ink-faint transition-colors hover:bg-ink/[0.04] hover:text-ink ${FOCUS_RING}`}
                  >
                    <Icon name="copy" size={12} />
                    <span className="sr-only">{t('rail.config.copyPath')}</span>
                  </button>
                  {canRevealCwd ? (
                    <button
                      type="button"
                      data-rail-session-open-cwd=""
                      title={t('menu.openWorkingDirectory')}
                      aria-label={t('menu.openWorkingDirectory')}
                      onClick={() => {
                        void host.revealPath!(cwd).catch((error: unknown) => {
                          pushToast({ tone: 'error', text: errorText(locale, error) });
                        });
                      }}
                      className={`inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11.5px] font-normal text-ink-faint transition-colors hover:bg-ink/[0.04] hover:text-ink ${FOCUS_RING}`}
                    >
                      <Icon name="folder" size={12} />
                      <span>{t('rail.config.openFolder')}</span>
                    </button>
                  ) : null}
                </span>
              </div>
            ) : null}

            {/* Quiet hairline action strip: archive/restore + export */}
            {hasQuickActions ? (
              <div data-rail-session-actions="" className="flex items-center gap-1.5 pt-0.5">
                {(isArchived ? canRestore : canArchive) ? (
                  <button
                    type="button"
                    data-rail-session-archive={isArchived ? 'restore' : 'archive'}
                    disabled={archiveBusy}
                    onClick={handleArchiveOrRestore}
                    className={`inline-flex h-7 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-hairline px-2 text-[12px] font-normal transition-colors disabled:cursor-default disabled:opacity-50 ${FOCUS_RING} ${
                      isArchived
                        ? 'text-ink-soft hover:bg-ink/[0.04] hover:text-ink'
                        : 'text-ink-soft hover:border-danger/35 hover:bg-danger/8 hover:text-danger'
                    }`}
                  >
                    <Icon name={isArchived ? 'archiveRestore' : 'archive'} size={12} />
                    <span>
                      {archiveBusy
                        ? t(isArchived ? 'rail.config.restoring' : 'rail.config.archiving')
                        : t(isArchived ? 'rail.config.restore' : 'rail.config.archive')}
                    </span>
                  </button>
                ) : null}
                {canExport ? (
                  <button
                    type="button"
                    data-rail-session-export=""
                    disabled={exportBusy}
                    onClick={handleExport}
                    className={`inline-flex h-7 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-hairline px-2 text-[12px] font-normal text-ink-soft transition-colors hover:bg-ink/[0.04] hover:text-ink disabled:cursor-default disabled:opacity-50 ${FOCUS_RING}`}
                  >
                    <Icon name="arrowUpRight" size={12} />
                    <span>{t(exportBusy ? 'rail.config.exporting' : 'rail.config.export')}</span>
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {confirmWorktree?.worktree !== undefined ? (
        <WorktreeArchiveDialog
          session={{ ...confirmWorktree, worktree: confirmWorktree.worktree }}
          excludeSessionIds={[...readTopLevelThreads(scopeId)].filter((id) => id !== confirmWorktree.id)}
          onClose={() => { setConfirmWorktree(null); }}
          onArchiveFailed={refreshLists}
          onArchived={(result) => {
            const archivedId = confirmWorktree.id;
            setConfirmWorktree(null);
            refreshLists();
            if (activeSessionRef.current === archivedId) {
              void navigate(archiveTargetPath);
            }
            if (result !== null) pushToast({ tone: result.tone === 'error' ? 'error' : 'info', text: result.text });
          }}
        />
      ) : null}
    </section>
  );
});
