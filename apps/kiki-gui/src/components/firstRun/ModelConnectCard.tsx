/**
 * ModelConnectCard — what /new shows in the composer's place while the server
 * has nothing to answer with (`needsProviderSetup`: no usable sign-in and an
 * empty model list, both probes answered). It is the server's state, not a
 * one-time step: whenever that is true again, the card is back.
 *
 * Language is offered here because this is the first text a person reads;
 * appearance is not asked (it follows the system and lives in Settings).
 */

import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { errorText, type Locale } from '@kiki/session-core/i18n';

import { useI18n } from '../../i18n';
import type { HostSkillTarget } from '../../lib/client';
import { useConnection } from '../../state/connection';
import { OAUTH_METHODS_QUERY_KEY } from '../AccountSignIn';
import { FeedbackLine, type Feedback } from '../controls';
import { Icon } from '../icons';
import { SearchableSelect } from '../SearchableSelect';
import { CATALOG_PROVIDERS_QUERY_KEY } from '../settings/CatalogImportCard';
import { HOST_SKILL_HOSTS, HostSkillInstallDialog } from '../settings/HostSkillInstallCard';
import { KEEP_SECRET, SecretField, type SecretDraft } from '../settings/SecretField';
import { FORM_SELECT_TRIGGER, SettingsSegmented } from '../settings/SettingsPrimitives';
import { CopyButton } from '../timeline/ContentCopyButton';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../ui';
import { MagpieLane } from './MagpieLane';

/** Settings' add-connection form, for a service or address the key lane does not list. */
const CONNECT_ELSEWHERE_HREF = '/settings/ai?tab=providers#st-card-providers-add';

const LANE_ROW =
  'flex w-full min-h-12 items-center gap-3 px-4 py-2.5 text-left transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-selected-ink/40 pointer-coarse:min-h-14';

export function ModelConnectCard({
  onConnected,
  onHold = () => {},
  surface = 'firstRun',
  onOpenCustomForm,
}: {
  /** A way in connected something, named when the lane knows its name. Called before the model queries refresh. */
  readonly onConnected: (name: string | undefined) => void | Promise<void>;
  /**
   * A way in saved something that is not checked yet: keep the card here even
   * if the saved models would otherwise bring the composer back. Released by
   * `onConnected`.
   */
  readonly onHold?: () => void;
  /** `settings` omits the first-run title, locale switch and outer composer seat. */
  readonly surface?: 'firstRun' | 'settings';
  /** Inside Settings, opens the full custom-provider form in place instead of navigating to Settings. */
  readonly onOpenCustomForm?: () => void;
}) {
  const { scopeId, meta } = useConnection();
  const { t, locale, setLocale } = useI18n();
  const queryClient = useQueryClient();
  const [openLane, setOpenLane] = useState<'key' | 'magpie'>();

  const connected = useCallback(async (name: string | undefined) => {
    void onConnected(name);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['providers'] }),
      queryClient.invalidateQueries({ queryKey: ['models'] }),
      queryClient.invalidateQueries({ queryKey: ['auth'] }),
      queryClient.invalidateQueries({ queryKey: ['config'] }),
      queryClient.invalidateQueries({ queryKey: OAUTH_METHODS_QUERY_KEY }),
    ]);
  }, [onConnected, queryClient]);
  const keyTitle = locale === 'zh' ? '使用 API Key' : 'Use an API key';

  const inSettings = surface === 'settings';
  const card = (
    <section
      data-first-run-card={openLane ?? 'lanes'}
      aria-labelledby={inSettings ? undefined : 'first-run-card-title'}
      aria-label={inSettings ? t('st.connections.addTitle') : undefined}
      className={inSettings
        ? 'w-full overflow-hidden rounded-lg border border-hairline bg-panel text-left'
        : 'composer-card mx-auto w-full max-w-[var(--kiki-chat-content-width,760px)] overflow-hidden rounded-[18px] bg-panel text-left'}
    >
      {inSettings ? null : (
        <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 pt-4 pb-3">
          <h2 id="first-run-card-title" className="min-w-0 font-display text-[16px] font-bold text-ink">
            {t('firstRun.card.title')}
          </h2>
          <SettingsSegmented<Locale>
            ariaLabel={t('st.language.title')}
            value={locale}
            onChange={setLocale}
            dataAttr="data-first-run-locale"
            choices={[{ value: 'en', label: 'English' }, { value: 'zh', label: '中文' }]}
          />
        </header>
      )}

      <div className={`divide-y divide-hairline ${inSettings ? '' : 'border-t border-hairline'}`}>
        {openLane === undefined ? (
          <>
            <button type="button" data-first-run-lane="key" className={LANE_ROW} onClick={() => { setOpenLane('key'); }}>
              <LaneLabel title={keyTitle} line={t('firstRun.lane.key.line')} />
              <Icon name="chevron" size={14} className="shrink-0 text-ink-faint" />
            </button>
            <button type="button" data-first-run-lane="magpie" className={LANE_ROW} onClick={() => { setOpenLane('magpie'); }}>
              <LaneLabel
                title={locale === 'zh' ? '连接 Magpie' : 'Connect Magpie'}
                line={locale === 'zh' ? '使用本机或远端网关' : 'Use a local or remote gateway'}
              />
              <Icon name="chevron" size={14} className="shrink-0 text-ink-faint" />
            </button>
          </>
        ) : (
          <>
            {openLane === 'key' ? (
              <div data-first-run-open-lane="key" className="space-y-3 px-4 pt-3 pb-4">
                <LaneLabel title={keyTitle} line={t('firstRun.lane.key.line')} />
                <KeyLane onConnected={connected} onHold={onHold} onOpenCustomForm={onOpenCustomForm} />
              </div>
            ) : (
              <MagpieLane key={`${scopeId}:${meta?.server_id}`} onHold={onHold} onConnected={() => { void connected(undefined); }} />
            )}
            <button
              type="button"
              data-first-run-switch
              className={LANE_ROW}
              onClick={() => { setOpenLane(undefined); }}
            >
              <span className="min-w-0 flex-1 text-[13px] text-ink-soft">{t('firstRun.lane.switch')}</span>
              <Icon name="chevron" size={14} className="shrink-0 text-ink-faint" />
            </button>
          </>
        )}
      </div>

      {inSettings ? null : <AgentSetupLine />}
    </section>
  );

  if (inSettings) return card;

  return (
    <div className="px-3 pb-3 sm:px-6 sm:pb-5" data-first-run-card-seat>
      {card}
    </div>
  );
}

function LaneLabel({ title, line }: { readonly title: string; readonly line: string | undefined }) {
  return (
    <span className="block min-w-0 flex-1">
      <span className="block text-[14px] font-normal text-ink">{title}</span>
      {line === undefined ? null : <span className="mt-0.5 block text-[12.5px] leading-snug text-ink-soft">{line}</span>}
    </span>
  );
}

/**
 * A service from the models.dev directory, a key, and Connect. The directory
 * import writes the service's address and model list with the key, and the
 * server picks the default model when none is set yet. A service the directory
 * does not carry, a local server or a custom address goes to Settings' full
 * form.
 *
 * Nothing is called connected before it answered. Connect saves the service,
 * then sends the same one small real request as Settings' "Test connection";
 * the card holds its place meanwhile (`onHold`), even though the saved models
 * would otherwise put the composer back. A key that fails the check is not
 * left behind: a connection this card created is removed again, so the card
 * is back where it started and another key can be tried; if the removal
 * fails, the card says so. A connection to the same service that existed
 * before the press (added elsewhere meanwhile) is never removed, though the
 * import has put the failed key on it.
 */
function KeyLane({ onConnected, onHold, onOpenCustomForm }: {
  readonly onConnected: (name: string | undefined) => Promise<void>;
  readonly onHold: () => void;
  readonly onOpenCustomForm?: () => void;
}) {
  const { client } = useConnection();
  const { t, tp, locale } = useI18n();
  const navigate = useNavigate();
  const catalog = useQuery({
    queryKey: CATALOG_PROVIDERS_QUERY_KEY,
    queryFn: () => client.listCatalogProviders(),
    staleTime: 10 * 60_000,
  });
  // Only entries that import with a key alone; one that needs an address is
  // the full form's job.
  const services = useMemo(
    () => (catalog.data?.items ?? [])
      .filter((item) => !item.rejected && !item.needs_base_url)
      .toSorted((a, b) => a.name.localeCompare(b.name)),
    [catalog.data],
  );
  const [serviceId, setServiceId] = useState('');
  const [key, setKey] = useState<SecretDraft>(KEEP_SECRET);
  const [step, setStep] = useState<'idle' | 'saving' | 'checking'>('idle');
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [leftBehind, setLeftBehind] = useState<Feedback>(null);
  // Connections this card added and could not take back: a later press that
  // fails again still removes them instead of treating them as the person's.
  const leftByCard = useRef(new Set<string>());
  const service = services.find((item) => item.id === serviceId);

  const connect = async () => {
    if (service === undefined) return;
    setStep('saving');
    setFeedback(null);
    setLeftBehind(null);
    onHold();
    let created: string | undefined;
    try {
      const existing = await client.listProviders();
      const apiKey = key.mode === 'set' ? key.value.trim() : '';
      const imported = await client.importCatalogProvider({ catalog_id: service.id, api_key: apiKey === '' ? undefined : apiKey });
      const providerId = imported.provider.id;
      if (leftByCard.current.has(providerId) || !existing.items.some((provider) => provider.id === providerId)) created = providerId;
      setStep('checking');
      let detail: string | undefined;
      let checkedModel: string | undefined;
      try {
        const result = await client.testProviderConnection(providerId);
        checkedModel = result.model_id;
        if (!result.ok) {
          detail = [result.error, result.error_code, result.http_status === undefined ? undefined : `HTTP ${result.http_status}`]
            .find((part) => part !== undefined && part.trim() !== '') ?? t('common.unknownError');
        }
      } catch (error) {
        detail = errorText(locale, error);
      }
      if (detail !== undefined) {
        setFeedback({ tone: 'error', text: t('firstRun.key.invalid', { detail }) });
        if (created !== undefined) {
          try {
            await client.deleteProviderEntity(created);
            leftByCard.current.delete(created);
          } catch (error) {
            // Saved, not working, and could not be taken back: say so, so it
            // is never a connection the person does not know about.
            leftByCard.current.add(created);
            setLeftBehind({ tone: 'error', text: t('firstRun.key.leftBehind', { detail: errorText(locale, error) }) });
          }
        }
        return;
      }
      leftByCard.current.delete(providerId);
      if (checkedModel !== undefined) {
        // The connection works either way; a default left pointing at nothing
        // still shows as such on the composer's model chip.
        await repairDanglingDefault(checkedModel).catch(() => undefined);
      }
      await onConnected(service.name);
    } catch (error) {
      setFeedback({ tone: 'error', text: t('st.catalog.importFailed', { detail: errorText(locale, error) }) });
    } finally {
      setStep('idle');
    }
  };

  /**
   * The server picks a default model only while none is set. A connection
   * removed after a failed check may have left that pick pointing at a model
   * that no longer exists, and no later import replaces it, so new
   * conversations would start on nothing. Only that case is repaired, with
   * the model the check has just shown to answer.
   */
  const repairDanglingDefault = async (modelId: string) => {
    const [config, catalogModels] = await Promise.all([client.getConfig(), client.listModels()]);
    const current = config.default_model;
    if (current === undefined || current === '' || catalogModels.items.some((model) => model.id === current)) return;
    await client.setDefaultModel(modelId);
  };

  let body: ReactNode;
  if (catalog.isPending) {
    body = <p className="text-[13px] text-ink-faint">{t('st.catalog.loading')}</p>;
  } else if (catalog.isError) {
    body = (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <FeedbackLine feedback={{ tone: 'error', text: t('st.catalog.loadFailed', { detail: errorText(locale, catalog.error) }) }} />
        <button type="button" className={`${SECONDARY_BUTTON} pointer-coarse:min-h-11`} onClick={() => { void catalog.refetch(); }}>
          {t('common.retry')}
        </button>
      </div>
    );
  } else {
    body = (
      <form
        data-first-run-key-form
        noValidate
        className="space-y-3"
        onSubmit={(event) => { event.preventDefault(); void connect(); }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="min-w-0 space-y-1.5">
            <span id="first-run-key-service" className="block text-[13px] font-normal text-ink">{t('firstRun.key.service')}</span>
            <SearchableSelect
              id="first-run-key-service-select"
              ariaLabel={t('firstRun.key.service')}
              value={serviceId}
              onChange={(next) => { setServiceId(next); setFeedback(null); }}
              options={services.map((item) => ({ value: item.id, label: item.name, hint: tp('st.catalog.models', item.models.length), keywords: item.id }))}
              searchPlaceholder={t('st.catalog.searchPlaceholder')}
              noMatchText={(query) => t('st.catalog.noMatch', { query })}
              triggerLabel={service?.name ?? t('firstRun.key.choose')}
              buttonClassName={FORM_SELECT_TRIGGER}
            />
          </div>
          <SecretField
            label={t('firstRun.key.key')}
            source="none"
            draft={key}
            onChange={setKey}
            placeholder={t('st.providers.keyNew')}
          />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" data-first-run-key-connect className={`${PRIMARY_BUTTON} pointer-coarse:min-h-11`} disabled={service === undefined || step !== 'idle'}>
            {step === 'saving' ? t('st.catalog.importing') : t('firstRun.key.connect')}
          </button>
          {step === 'checking' ? (
            <span role="status" data-first-run-key-checking className="text-[12.5px] text-ink-soft">{t('firstRun.key.checking')}</span>
          ) : null}
        </div>
        <div data-first-run-key-failed={feedback === null ? undefined : ''}>
          <FeedbackLine feedback={feedback} />
        </div>
        {leftBehind === null ? null : <div data-first-run-key-left-behind><FeedbackLine feedback={leftBehind} /></div>}
      </form>
    );
  }

  return (
    <div className="space-y-3" data-first-run-key>
      {body}
      <p className="text-[12.5px] text-ink-soft">
        {t('firstRun.key.other')}
        <span aria-hidden className="px-1.5">·</span>
        <button
          type="button"
          data-first-run-key-elsewhere
          className="rounded-sm text-ink underline decoration-hairline-strong underline-offset-[3px] hover:decoration-ink-soft focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none"
          onClick={() => {
            if (onOpenCustomForm !== undefined) onOpenCustomForm();
            else void navigate(CONNECT_ELSEWHERE_HREF);
          }}
        >
          {t('firstRun.key.otherAction')}
        </button>
      </p>
    </div>
  );
}

/**
 * The quiet last line: let an agent the person already uses set Kiki up. It
 * installs the `kiki-ops` skill into that agent's folder — one press to pick
 * the agent, a preview, a second press to write — and then hands over the one
 * line to paste there. Nothing is written before that second press.
 */
function AgentSetupLine() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [installHost, setInstallHost] = useState<HostSkillTarget | null>(null);
  const [installedHost, setInstalledHost] = useState<HostSkillTarget | null>(null);
  const hostName = (id: HostSkillTarget) => t(HOST_SKILL_HOSTS.find((candidate) => candidate.id === id)!.name);
  const pasteLine = t('firstRun.agent.pasteLine');

  return (
    <div className="border-t border-hairline px-4 py-3" data-first-run-agent>
      <button
        type="button"
        data-first-run-agent-toggle
        aria-expanded={open}
        className="rounded-sm text-left text-[12.5px] text-ink-soft underline-offset-[3px] hover:text-ink hover:underline focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none pointer-coarse:min-h-11"
        onClick={() => { setOpen((value) => !value); }}
      >
        {t('firstRun.agent.line')}
      </button>
      {open ? (
        <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label={t('firstRun.agent.line')}>
          {HOST_SKILL_HOSTS.map((candidate) => (
            <button
              key={candidate.id}
              type="button"
              data-first-run-agent-host={candidate.id}
              aria-label={t('firstRun.agent.installFor', { host: t(candidate.name) })}
              className={`${SECONDARY_BUTTON} pointer-coarse:min-h-11`}
              onClick={() => { setInstallHost(candidate.id); }}
            >
              {t(candidate.name)}
            </button>
          ))}
        </div>
      ) : null}
      {installedHost !== null ? (
        <div className="mt-3" data-first-run-agent-installed={installedHost}>
          <p className="text-[12px] leading-relaxed text-ink-soft">
            {t('firstRun.agent.installed', { host: hostName(installedHost) })}
          </p>
          <div className="mt-1.5 inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border border-hairline bg-paper pl-2.5">
            <code className="truncate font-mono text-[12px] text-ink" title={pasteLine}>{pasteLine}</code>
            <CopyButton text={pasteLine} label={t('firstRun.agent.copy')} />
          </div>
        </div>
      ) : null}
      {installHost !== null ? (
        <HostSkillInstallDialog
          host={installHost}
          skill="kiki-ops"
          hostName={hostName(installHost)}
          onClose={() => { setInstallHost(null); }}
          onInstalled={() => {
            setInstalledHost(installHost);
            setInstallHost(null);
          }}
        />
      ) : null}
    </div>
  );
}
