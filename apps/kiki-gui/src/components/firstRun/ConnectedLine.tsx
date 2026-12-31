/**
 * The line under the composer right after the connect card gave way to it:
 * what got connected, and which model new conversations now use. It belongs to
 * this visit only (the page holds it in state), and says nothing it cannot
 * name: without a default model there is no line.
 */

import { useQuery } from '@tanstack/react-query';

import { resolveCatalogModel } from '@kiki/session-core/settings';

import { useI18n } from '../../i18n';
import { useConnection } from '../../state/connection';

export function ConnectedLine({ name, model }: {
  /** What the person connected, when the way they used knows it. */
  readonly name: string | undefined;
  /** The model id new conversations resolve to. */
  readonly model: string | undefined;
}) {
  const { client } = useConnection();
  const { t } = useI18n();
  // The catalog the composer already reads; no request of its own.
  const models = useQuery({ queryKey: ['models'], queryFn: () => client.listModels(), staleTime: 60_000 });
  if (model === undefined) return null;
  const item = resolveCatalogModel(models.data?.items ?? [], model);
  if (name === undefined && item === undefined) return null;
  const label = item?.display_name ?? item?.remote_id ?? model;
  return (
    <p data-first-run-connected role="status" className="mx-auto w-full max-w-[var(--kiki-chat-content-width,760px)] text-left text-[12.5px] leading-relaxed text-ink-soft">
      {name === undefined
        ? `${t('st.connections.statusOk')} · ${t('st.ai.status.default', { model: label })}`
        : t('firstRun.connected', { name, model: label })}
    </p>
  );
}
