/**
 * PersonaDailyRoute: the stable address of one persona's daily conversation.
 *
 * `/p/:personaId/daily` is the address every persona name points at (sidebar
 * row, switcher, header, persona page). It resolves to the persisted home when
 * there is one, and otherwise to a fresh daily draft.
 *
 * The directory read decides which: while it is loading or failed this page
 * must NOT render the draft, because "no homeSessionId in a list we do not
 * have yet" is not the same as "this persona has no daily conversation".
 */

import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import type { Session } from '@kiki/protocol';

import { useI18n } from '../../i18n';
import { errorText } from '@kiki/session-core/i18n';
import { isSessionNotFoundMessage } from '../../lib/client';
import { placeRoutePrefix as resolvePlaceRoutePrefix } from '../../lib/placeRoutes';
import { useConnection } from '../../state/connection';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../ui';
import { NewSessionPage } from '../NewSessionPage';
import { resolvePersonaDailyRoute } from './personaNavigation';
import { usePersonaDirectory } from './usePersonaDirectory';

let dailyVerifyVisitSeq = 0;

export function PersonaDailyRoute({ onToggleSidebar }: { readonly onToggleSidebar?: () => void }) {
  const { personaId } = useParams<{ personaId: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { client, scopeId } = useConnection();
  const placePrefix = resolvePlaceRoutePrefix(scopeId);
  const { t, locale } = useI18n();
  const directory = usePersonaDirectory();

  const resolution = resolvePersonaDailyRoute({
    personaId,
    directory: directory.directory,
    isLoading: directory.isLoading,
    isError: directory.isError,
    placePrefix,
  });

  // Once a visit enters draft mode for a persona, keep NewSessionPage mounted
  // so a server-broadcast home claim during POST /sessions cannot unmount the
  // draft before NewSessionDraft completes its first-message handoff.
  const routeScopeKey = `${scopeId}\0${personaId ?? ''}`;
  const draftLatchRef = useRef<{ key: string; personaId: string } | null>(null);
  if (draftLatchRef.current !== null && draftLatchRef.current.key !== routeScopeKey) {
    draftLatchRef.current = null;
  }
  const draftLatched = draftLatchRef.current?.key === routeScopeKey;

  const canVerifyHome = !draftLatched && resolution.kind === 'home' && typeof client?.getSession === 'function';
  const homeSessionId = !draftLatched && resolution.kind === 'home' ? resolution.sessionId : undefined;

  // Bind each mount/target visit to a fresh query key so a cached active result
  // from an earlier visit cannot redirect to a newly archived or deleted home.
  const verifyVisitKey = `${scopeId}\0${homeSessionId ?? ''}`;
  const verifyVisitRef = useRef<{ key: string; seq: number }>({ key: '', seq: 0 });
  if (homeSessionId === undefined) {
    verifyVisitRef.current = { key: '', seq: 0 };
  } else if (verifyVisitRef.current.key !== verifyVisitKey) {
    dailyVerifyVisitSeq += 1;
    verifyVisitRef.current = { key: verifyVisitKey, seq: dailyVerifyVisitSeq };
  }
  const visitSeq = verifyVisitRef.current.seq;

  const homeVerifyQuery = useQuery<Session | null>({
    queryKey: ['persona-daily-home-verify', scopeId, homeSessionId, visitSeq],
    enabled: canVerifyHome && homeSessionId !== undefined && visitSeq > 0,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    queryFn: async () => {
      try {
        const session = await client.getSession(homeSessionId!);
        queryClient.setQueryData(['session', homeSessionId!], session);
        if (session.archived !== true) {
          queryClient.setQueryData(['space-view-target', scopeId, 'session', homeSessionId!], true);
        }
        return session;
      } catch (error) {
        if (error instanceof Error && isSessionNotFoundMessage(error.message)) {
          return null;
        }
        throw error;
      }
    },
  });

  const verifiedHomeActive =
    !draftLatched
    && resolution.kind === 'home'
    && (!canVerifyHome || (homeVerifyQuery.isSuccess && homeVerifyQuery.data !== null && homeVerifyQuery.data.archived !== true));
  const verifiedHomeUnavailable =
    !draftLatched
    && resolution.kind === 'home'
    && canVerifyHome
    && homeVerifyQuery.isSuccess
    && (homeVerifyQuery.data === null || homeVerifyQuery.data.archived === true);

  if (!draftLatched && (resolution.kind === 'draft' || (resolution.kind === 'home' && verifiedHomeUnavailable))) {
    draftLatchRef.current = { key: routeScopeKey, personaId: resolution.personaId };
  }

  useEffect(() => {
    if (draftLatched || resolution.kind !== 'home' || !verifiedHomeActive) return;
    if (canVerifyHome) {
      void navigate(resolution.href, {
        replace: true,
        state: {
          kikiNav: {
            visitId: `daily:${resolution.sessionId}:${visitSeq}`,
            verifiedSession: { id: resolution.sessionId, scopeId },
          },
        },
      });
      return;
    }
    void navigate(resolution.href, { replace: true });
  }, [canVerifyHome, draftLatched, navigate, resolution, scopeId, verifiedHomeActive, visitSeq]);

  if (draftLatchRef.current?.key === routeScopeKey) {
    return <NewSessionPage dailyPersonaId={draftLatchRef.current.personaId} onToggleSidebar={onToggleSidebar ?? noop} />;
  }

  const verifyError = resolution.kind === 'home' && canVerifyHome && homeVerifyQuery.isError;
  const isWaiting = resolution.kind === 'loading' || (resolution.kind === 'home' && !verifyError);

  // One quiet note in the sheet: opening, unreadable, or gone. Never a draft.
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center px-6 py-16">
      {isWaiting ? (
        <p role="status" className="text-[13px] text-ink-faint">
          {t('persona.dailyLoading')}
        </p>
      ) : null}
      {resolution.kind === 'error' || verifyError ? (
        <div className="max-w-sm text-center">
          <p role="alert" className="text-[13px] text-ink-soft">
            {t('persona.dailyLoadFailed', { detail: errorText(locale, verifyError ? homeVerifyQuery.error : directory.error) })}
          </p>
          <button
            type="button"
            onClick={() => {
              if (verifyError) void homeVerifyQuery.refetch();
              else void directory.refetch();
            }}
            className={`${PRIMARY_BUTTON} mt-3`}
          >
            {t('common.retry')}
          </button>
        </div>
      ) : null}
      {resolution.kind === 'missing' ? (
        <div className="max-w-sm text-center">
          <p className="text-[13px] text-ink-soft">{t('persona.dailyMissing')}</p>
          <button
            type="button"
            onClick={() => { void navigate(`${placePrefix}/personas`); }}
            className={`${SECONDARY_BUTTON} mt-3`}
          >
            {t('persona.back')}
          </button>
        </div>
      ) : null}
    </div>
  );
}

function noop(): void {}
