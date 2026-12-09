import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ContextRebuildControl as ContextRebuildSnapshot } from '@kiki/klient';
import { MAIN_AGENT_ID } from '@kiki/session-core/session';
import { isSessionLockedError } from '@kiki/session-core/transport';
import { useI18n } from '../../i18n';
import { useOptionalConnection } from '../../state/connection';
import { Toggle } from '../controls';
import { Icon, Spinner } from '../icons';

const SURFACES = ['profile', 'prompt_fields', 'skills', 'instructions', 'plugins', 'mcp', 'injections'] as const;

const CHANGE_KEY = {
  profile: 'profile',
  prompt_fields: 'promptFields',
  skills: 'skills',
  instructions: 'instructions',
  plugins: 'plugins',
  mcp: 'mcp',
  injections: 'injections',
} as const;

export function ContextRebuildControl({
  sessionId,
  agentId,
  embedded = false,
}: {
  sessionId: string;
  agentId: string;
  embedded?: boolean;
}) {
  const { t } = useI18n();
  const connection = useOptionalConnection();
  const klient = connection?.klient;
  const readable = klient !== undefined && typeof (klient as { session?: unknown }).session === 'function';
  const identity = `${connection?.scopeId}\0${connection?.meta?.server_id}\0${connection?.meta?.started_at}\0${sessionId}\0${agentId}`;
  const actionOwner = useMemo(() => ({}), [identity]);
  const owner = useRef<object | undefined>(actionOwner);
  owner.current = actionOwner;
  useEffect(() => {
    owner.current = actionOwner;
    return () => { owner.current = undefined; };
  }, [actionOwner]);
  const [seen, setSeen] = useState(identity);
  const [actionError, setActionError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const switched = seen !== identity;
  if (switched) {
    setSeen(identity);
    setActionError(undefined);
    setBusy(false);
  }
  const query = useQuery<ContextRebuildSnapshot>({
    queryKey: ['context-rebuild', sessionId, agentId, identity],
    enabled: readable,
    retry: false,
    refetchInterval: (current) => readable && !isSessionLockedError(current.state.error) ? 5_000 : false,
    queryFn: ({ signal }) => klient!.session(sessionId).agent(agentId).contextRebuildControl({ signal }),
  });

  if (!readable || klient === undefined) return null;
  const control = switched ? undefined : query.data;
  const loadError = switched || query.error === null || query.error === undefined ? undefined : messageOf(query.error);
  const error = switched ? undefined : actionError ?? control?.error ?? loadError;
  const failed = error !== undefined || control?.outcome === 'failed';
  const main = agentId === MAIN_AGENT_ID;
  const agent = () => klient.session(sessionId).agent(agentId);
  const run = (work: () => Promise<void>) => {
    setBusy(true);
    setActionError(undefined);
    void work().then(() => {
      if (owner.current === actionOwner) return query.refetch();
    }, (error: unknown) => {
      if (owner.current !== actionOwner) return;
      setActionError(messageOf(error));
      return query.refetch();
    }).finally(() => {
      if (owner.current === actionOwner) setBusy(false);
    });
  };
  const loading = (!switched && busy) || (control === undefined && error === undefined);

  return <section className={embedded ? 'min-w-0' : 'min-w-0 border-t border-ink/10 pt-4'} data-context-rebuild>
    <div className="flex min-w-0 items-center gap-2" data-context-rebuild-switch>
      <div className="min-w-0 flex-1">
        <Toggle layout="row" label={t('agentPanel.rebuild.switch')} checked={control?.enabled === true} disabled={busy || control === undefined}
          onChange={(enabled) => { run(() => agent().setContextRebuildEnabled(enabled)); }} />
      </div>
      {loading ? <span data-context-rebuild-mark="busy"><Spinner size={14} label={t(busy ? 'agentPanel.rebuild.retrying' : 'agentPanel.rebuild.loading')} /></span> : null}
      {!busy && error === undefined && control?.outcome === 'applied' ? <span role="status" data-context-rebuild-mark="applied" className="inline-flex text-success" aria-label={control.trigger !== undefined ? t(`agentPanel.rebuild.trigger.${control.trigger}`) : t('agentPanel.rebuild.outcome.applied')}>
        <Icon name="check" size={14} />
      </span> : null}
    </div>
    {failed ? <div className="mt-1 flex flex-wrap items-baseline gap-x-2">
      <p role="alert" className="min-w-0 break-words text-[12px] leading-5 text-danger" data-context-rebuild-error>{error ?? t('agentPanel.rebuild.outcome.failed')}</p>
      {main ? <button type="button" data-context-rebuild-retry disabled={busy} onClick={() => { run(() => agent().rebuildContext().then(() => undefined)); }}
        className="shrink-0 rounded px-2 py-1 text-[12px] text-ink-soft hover:bg-ink/[0.04] focus-visible:ring-2 focus-visible:ring-selected-ink/40 disabled:opacity-50">
        {t(busy ? 'agentPanel.rebuild.retrying' : 'agentPanel.rebuild.retry')}
      </button> : null}
    </div> : null}
  </section>;
}

export function ContextRebuildSources({ sessionId, agentId, open }: { sessionId: string; agentId: string; open: boolean }) {
  const connection = useOptionalConnection();
  const klient = connection?.klient;
  const readable = klient !== undefined && typeof (klient as { session?: unknown }).session === 'function';
  const identity = `${connection?.scopeId}\0${connection?.meta?.server_id}\0${connection?.meta?.started_at}\0${sessionId}\0${agentId}`;
  const query = useQuery({
    queryKey: ['context-rebuild', sessionId, agentId, identity],
    enabled: readable,
    retry: false,
    queryFn: ({ signal }) => klient!.session(sessionId).agent(agentId).contextRebuildControl({ signal }),
  });
  if (!open || !readable || query.data?.outcome === undefined) return null;
  return <SourceReport control={query.data} />;
}

function SourceReport({ control }: { control: ContextRebuildSnapshot }) {
  const { t } = useI18n();
  if (control.outcome === undefined) return null;
  return <div className="space-y-1 pt-2" data-context-rebuild-sources>
    <ul className="space-y-1">
      {SURFACES.map((surface) => {
        const unsupported = control.unsupported.find((item) => item.surface === surface);
        const finished = control.rebuilt.includes(surface);
        const change = control.changes?.[CHANGE_KEY[surface]];
        const status = unsupported !== undefined ? 'unsupported'
          : !finished ? 'unfinished'
            : change === true ? 'updated'
              : change === false ? 'unchanged'
                : 'unknown';
        return <li key={surface} className="flex flex-wrap items-baseline gap-x-2 text-[12px] leading-5" data-context-rebuild-surface={surface} data-context-rebuild-status={status}>
          <span className="text-ink-soft">{t(`agentPanel.rebuild.surface.${surface}`)}</span>
          {status === 'unknown' ? null : <span className={status === 'unsupported' || status === 'unfinished' ? 'text-amber-ink' : 'text-ink-faint'}>{t(`agentPanel.rebuild.${status}`)}</span>}
          {unsupported !== undefined ? <span className="w-full text-[11.5px] text-ink-faint">{unsupported.reason}</span> : null}
        </li>;
      })}
      {control.unsupported.filter((item) => item.surface === 'executor_session').map((item) => <li key={item.surface} className="text-[12px] leading-5" data-context-rebuild-surface={item.surface} data-context-rebuild-status="unsupported">
        <span className="text-ink-soft">{t('agentPanel.rebuild.surface.executor_session')}</span>
        {' '}
        <span className="text-amber-ink">{t('agentPanel.rebuild.unsupported')}</span>
        <span className="mt-0.5 block text-[11.5px] text-ink-faint">{item.reason}</span>
      </li>)}
    </ul>
  </div>;
}

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string' && error.message.length > 0) return error.message;
  return String(error);
}
