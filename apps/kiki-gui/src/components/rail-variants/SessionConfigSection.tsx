/**
 * First-screen conversation settings inside the Right Inspector `Config` tab.
 *
 * Strictly limited to conversation-level controls that `<Composer />`
 * (`RunModeChip`, `ContextMeter`, `ModelPicker`) does not already own:
 *   - Notifications (`全部 | 仅紧急 | 关闭`)
 *   - Pin conversation
 *   - Private conversation
 *   - Auto-update context on capability/instruction changes (`ContextRebuildControl`)
 */

import { memo, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import type { Session } from '@kiki/protocol';
import { errorText } from '@kiki/session-core/i18n';
import {
  isPinnedSession,
  pinMetadataPatch,
  SESSION_PIN_META_KEY,
} from '@kiki/session-core/sessions';

import { useI18n } from '../../i18n';
import { invalidatePersonaSessionLists } from '../../lib/personaFreshness';
import { pushToast } from '../../lib/toasts';
import { useOptionalConnection } from '../../state/connection';
import { ContextRebuildControl } from '../agent-panel/ContextRebuildControl';
import { INSPECTOR_HEAD } from '../agent-panel/InspectorSection';
import { Toggle } from '../controls';
import { Icon } from '../icons';
import { isSubagentSession } from '../room/threadRooms';
import { SessionNotificationControl } from './SessionNotificationControl';
import { patchRailSessionCaches } from './useResolvedRailSession';

export interface SessionConfigSectionProps {
  readonly sessionId: string;
  readonly agentId: string;
  readonly session: Session | undefined;
  readonly isMainAgent: boolean;
}

export const SessionConfigSection = memo(function SessionConfigSection({
  sessionId,
  agentId,
  session,
  isMainAgent,
}: SessionConfigSectionProps) {
  const { t, locale } = useI18n();
  const connection = useOptionalConnection();
  const queryClient = useContext(QueryClientContext);
  const client = connection?.client;
  const scopeId = connection?.scopeId ?? 'local';
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;

  const canUpdateProfile = client !== undefined && typeof client.updateSessionProfile === 'function';
  const hasContextRebuild =
    connection?.klient !== undefined &&
    typeof (connection.klient as { session?: unknown }).session === 'function' &&
    queryClient !== undefined &&
    sessionId.trim() !== '';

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

  useEffect(() => {
    setPinBusy(false);
    setPrivateBusy(false);
  }, [sessionId]);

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

  if (session === undefined && !hasContextRebuild) return null;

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

        {hasContextRebuild ? (
          <ContextRebuildControl sessionId={sessionId} agentId={agentId} embedded />
        ) : null}
      </div>
    </section>
  );
});
