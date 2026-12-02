/**
 * 搜索引擎: the service list, not the protocol.
 *
 * One card per service the engine can search or fetch through. A card says
 * whether the service works, holds its key and enable switch in the body, and
 * offers an explicit 设为默认 — clicking a row only opens it. What a lane id
 * or a schema id is never appears on a row; the advanced method and preset
 * editors (the lane/preset model a power user composes) sit in their own
 * disclosure at the bottom.
 *
 * Everything writes the page's single draft and commits with the page save.
 */

import { useMemo, useState } from 'react';
import type { NbSearchCapabilities, NbSearchProbeRequest, NbSearchProbeResult } from '@kiki/protocol';
import {
  createCustomHttpSource,
  nbSearchOptInProviders,
  provisionOptInNbSearchProvider,
  resolveEffectiveDefaultLane,
} from '@kiki/session-core/settings';

import { useI18n } from '../../../i18n';
import { Icon } from '../../icons';
import { Hint, Toggle } from '../../controls';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../../ui';
import { SectionCard } from '../SectionCard';
import { AdvancedDetails, SettingField } from '../fields';
import { FieldIssue } from '../SettingsPrimitives';
import { ListEmpty, ListToolbar, useListView } from '../list';
import {
  operationWord,
  providerCategoryLabelKey,
  providerDisplayName,
  providerMetadata,
  serviceTitle,
  type ProviderCategoryFilter,
  type ServiceCard,
} from './types';
import type { KeyDraft } from './NbSearchMultiKeyEditor';
import { NbSearchServiceCard } from './NbSearchServiceCard';
import { NbSearchLaneComposer } from './NbSearchLaneComposer';
import { DEFAULT_FETCH_PAIR, addLaneService, addPipelineService, cardProviderInfo, clearDefaultLane, engineLaneProfiles, laneProfiles, makeDefaultLane, removeService } from './serviceCards';
import type { NbSearchAdvancedBinding } from './advancedSupport';

type ReadCredential = (instanceId: string, reveal: boolean) => Promise<import('@kiki/protocol').NbSearchManagedCredentialView>;
type ReadKeyUsage = (instanceId: string, refresh: boolean) => Promise<import('@kiki/protocol').NbSearchKeyUsageView>;
type ProbeProvider = (input: NbSearchProbeRequest, signal?: AbortSignal) => Promise<NbSearchProbeResult>;

const DIRECTORY_CATEGORIES: readonly ProviderCategoryFilter[] = [
  'all',
  'search',
  'fetch',
  'hybrid',
  'synthesis',
  'research',
  'local',
  'custom',
];

export function NbSearchLanesTab({
  capabilities,
  saving = false,
  advanced,
  keyDrafts,
  onKeyDraftChange,
  readCredential,
  readKeyUsage,
  probeProvider,
}: {
  capabilities: NbSearchCapabilities;
  saving?: boolean;
  advanced: NbSearchAdvancedBinding;
  keyDrafts: Readonly<Record<string, KeyDraft>>;
  onKeyDraftChange: (instanceId: string, draft: KeyDraft) => void;
  readCredential: ReadCredential;
  readKeyUsage: ReadKeyUsage;
  probeProvider?: ProbeProvider;
}) {
  const { t } = useI18n();
  const draft = advanced.draft;
  const profiles = useMemo(() => laneProfiles(capabilities, draft), [capabilities, draft]);
  const boundInstanceId = (card: ServiceCard) => cardProviderInfo(capabilities, draft, profiles, 'lane', card.id)?.instanceId;
  const bindingConfig = advanced.config;
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [directoryCategory, setDirectoryCategory] = useState<ProviderCategoryFilter>('all');
  const [customHttpCreatorOpen, setCustomHttpCreatorOpen] = useState(false);
  const [customHttpId, setCustomHttpId] = useState('');
  const [customHttpBaseUrl, setCustomHttpBaseUrl] = useState('');
  const [customHttpEnv, setCustomHttpEnv] = useState('');
  const [customHttpSearch, setCustomHttpSearch] = useState(true);
  const [customHttpFetch, setCustomHttpFetch] = useState(false);
  const [customHttpError, setCustomHttpError] = useState<string | null>(null);
  const hasCustomHttpDescriptor = capabilities.providers.descriptors.some(
    (descriptor) => descriptor.provider_id === 'custom-http',
  );
  const labelOf = (providerId: string) => providerDisplayName(t, capabilities, providerId);
  const [methodsOpen, setMethodsOpen] = useState(
    () => draft.defaultSearchLane === '' || Object.keys(draft.advanced?.presets ?? {}).length > 0,
  );

  const ownLanes = draft.advanced?.lanes ?? {};
  // Service cards come from the engine's own catalog view (every lane it
  // reports) plus draft-staged lanes whose save has not round-tripped yet.
  const allCards = useMemo(() => {
    const engineProfiles = engineLaneProfiles(capabilities);
    const descriptorProvider = new Map(
      capabilities.providers.descriptors.map((descriptor) => [descriptor.provider_id, descriptor.provider_id]),
    );
    const seen = new Set<string>();
    // Only lanes whose provider can actually search: a fetch-only service
    // (browser rendering) belongs to 网页抓取, never to this list.
    const searchCards = capabilities.search.lanes.flatMap((lane) => {
      const profile = profiles[lane.id] ?? engineProfiles[lane.id];
      if (profile === undefined) return [];
      // A profile that names no real provider (a projection pointing at an
      // instance id as if it were a provider) is not a service card.
      const providerId = descriptorProvider.get(profile.provider_id);
      if (providerId === undefined) return [];
      const descriptor = capabilities.providers.descriptors.find((candidate) => candidate.provider_id === providerId);
      if (descriptor === undefined || descriptor.query_operations.length === 0) return [];
      seen.add(lane.id);
      const word = operationWord(t, lane, profile.operation_id, profile.provider_id);
      return [{
        id: lane.id,
        title: serviceTitle(labelOf(providerId), word),
        subtitle: word,
        operationId: profile.operation_id,
        providerId,
        latency: lane.latency,
        cost: lane.cost,
      }];
    });
    const draftCards = Object.entries(ownLanes).flatMap(([laneId, lane]) => {
      if (lane === null || lane === undefined || seen.has(laneId)) return [];
      const providerId = descriptorProvider.get(profiles[laneId]?.provider_id ?? '');
      if (providerId === undefined) return [];
      const descriptor = capabilities.providers.descriptors.find((candidate) => candidate.provider_id === providerId);
      const operation = descriptor?.query_operations.find((candidate) => candidate.operation_id === lane.operation_id);
      if (descriptor === undefined || operation === undefined) return [];
      const word = operationWord(t, { output: operation.output }, lane.operation_id, providerId);
      return [{
        id: laneId,
        title: serviceTitle(labelOf(providerId), word),
        subtitle: word,
        operationId: lane.operation_id,
        providerId,
        latency: lane.latency,
        cost: lane.cost,
      }];
    });
    return [...searchCards, ...draftCards];
  }, [capabilities, ownLanes, profiles, t]);

  // The directory adds anything the engine reports that the list does not
  // already hold — including opt-in search descriptors and fetch pipelines.
  const directoryCardsAll = useMemo(() => {
    const engineProfiles = engineLaneProfiles(capabilities);
    const descriptorProvider = new Map(
      capabilities.providers.descriptors.map((descriptor) => [descriptor.provider_id, descriptor.provider_id]),
    );
    const optInCards = nbSearchOptInProviders(capabilities, draft).map((providerId): ServiceCard => ({
      id: providerId,
      title: labelOf(providerId),
      subtitle: t('st.nbSearch.operation.search'),
      providerId,
    }));
    const pipelineCards = capabilities.fetch.pipelines.flatMap((pipeline) => {
      if (allCards.some((card) => card.id === pipeline.id)) return [];
      const profile = engineProfiles[pipeline.id];
      const providerId = profile !== undefined
        ? descriptorProvider.get(profile.provider_id)
        : descriptorProvider.get(pipeline.stages[0]?.id ?? '');
      if (providerId === undefined) return [];
      return [{
        id: pipeline.id,
        title: labelOf(providerId),
        subtitle: t('st.nbSearch.role.fetchShort'),
        operationId: profile?.operation_id,
        providerId,
        latency: pipeline.latency,
        cost: pipeline.cost,
      }];
    });
    return [...allCards, ...optInCards, ...pipelineCards];
  }, [capabilities, draft, allCards, t]);

  const deletedInstanceIds = new Set(
    Object.entries(draft.providers)
      .filter(([, provider]) => provider.isDeleted === true)
      .map(([id]) => id),
  );
  // An override that already reached the server (`provider_instances` in the
  // saved config) is a configuration even before the next read-back: the
  // engine's projection only catches up after a save.
  const configuredInstanceIds = new Set([
    ...Object.keys((bindingConfig?.provider_instances ?? {}) as Record<string, unknown>).filter((id) => !deletedInstanceIds.has(id)),
    ...Object.entries(draft.providers)
      .filter(([, provider]) => provider.isDeleted !== true && provider.isNew === true)
      .map(([id]) => id),
  ]);
  // The service is in the list when Kiki's draft registers it (adding a
  // service is exactly that), when the layer below declares its method, or
  // when the instance behind it carries a saved override — the saved key has
  // to stay reachable without a lane declaration.
  const activeCards = useMemo(() => {
    const inherited = capabilities.inherited_configuration?.lanes;
    const overriddenInstances = new Set([
      ...Object.keys((bindingConfig?.provider_instances ?? {}) as Record<string, unknown>),
      ...((capabilities.configuration as { provider_instance_ids?: readonly string[] } | undefined)?.provider_instance_ids ?? []),
    ].filter((id) => !deletedInstanceIds.has(id)));
    return allCards.filter((card) => {
      const instanceId = boundInstanceId(card);
      return Object.prototype.hasOwnProperty.call(ownLanes, card.id)
        || inherited?.[card.id] !== undefined
        || (inherited === undefined && capabilities.configuration?.lanes[card.id] !== undefined)
        || (instanceId !== undefined && (overriddenInstances.has(instanceId) || configuredInstanceIds.has(instanceId)));
    });
  }, [allCards, ownLanes, capabilities, bindingConfig, configuredInstanceIds, deletedInstanceIds, profiles]);
  const directoryCards = useMemo(
    () => directoryCardsAll.filter((card) => !activeCards.some((active) => active.id === card.id)),
    [directoryCardsAll, activeCards],
  );

  // A saved override for an instance whose method no projection describes
  // (e.g. exa.default without a lane config) is still the user's service:
  // the card is the provider, keyed by its instance.
  const instanceCards = useMemo(() => {
    const overridden = new Set([
      ...configuredInstanceIds,
      ...((capabilities.configuration as { provider_instance_ids?: readonly string[] } | undefined)?.provider_instance_ids ?? [])
        .filter((id) => !deletedInstanceIds.has(id)),
    ]);
    // A lane covers only the instance it edits; other configured instances
    // of the same provider keep their own card.
    const laneCoveredInstances = new Set(activeCards.map(boundInstanceId));
    const cards: ServiceCard[] = [];
    const cardFor = (instanceId: string, providerId: string) => {
      const descriptor = capabilities.providers.descriptors.find((candidate) => candidate.provider_id === providerId);
      // A saved instance that only fetches belongs to 网页抓取, never to
      // this list — its key is set on the fetch tab's chain card.
      const pipelineProfiles = engineLaneProfiles(capabilities);
      const pipelineOf = capabilities.fetch.pipelines.find((pipeline) => {
        const profile = pipelineProfiles[pipeline.id];
        const profileProvider = profile === undefined ? undefined
          : capabilities.providers.descriptors.some((candidate) => candidate.provider_id === profile.provider_id)
            ? profile.provider_id
            : undefined;
        const pipelineProvider = profileProvider ?? pipeline.stages[0]?.id;
        return pipelineProvider === providerId;
      });
      const fetches = (descriptor?.fetch_operations.length ?? 0) > 0 || pipelineOf !== undefined;
      if (fetches && providerId !== 'custom-http') return;
      const searches = (descriptor?.query_operations.length ?? 0) > 0;
      const word = searches ? t('st.nbSearch.operation.search') : t('st.nbSearch.role.service');
      cards.push({
        id: `instance:${instanceId}`,
        title: searches ? serviceTitle(labelOf(providerId), word) : labelOf(providerId),
        subtitle: word,
      });
    };
    for (const instance of capabilities.providers.instances) {
      if (!overridden.has(instance.id)) continue;
      if (laneCoveredInstances.has(instance.id)) continue;
      cardFor(instance.id, instance.provider_id);
    }
    // An instance this draft created exists nowhere on the server yet; it
    // still joins the list so its key and address can be set before the save.
    for (const [instanceId, provider] of Object.entries(draft.providers)) {
      if (provider.isNew !== true || provider.isDeleted === true || provider.providerId === undefined) continue;
      if (capabilities.providers.instances.some((instance) => instance.id === instanceId)) continue;
      if (laneCoveredInstances.has(instanceId)) continue;
      cardFor(instanceId, provider.providerId);
    }
    return cards;
  }, [bindingConfig, capabilities, activeCards, draft.providers, profiles, labelOf, t]);

  // Single-open: opening a row closes the previous one, like the browser
  // list. A row that holds an unsaved key is never hidden behind a sibling:
  // it stays open next to the new one until its keys are saved or dropped.
  const [openCardId, setOpenCardId] = useState<string | null>(null);
  const [pinnedOpen, setPinnedOpen] = useState<readonly string[]>([]);
  const dirtyInstanceIds = new Set(Object.entries(keyDrafts)
    .filter(([, entry]) => entry.mode !== 'keep')
    .map(([instanceId]) => instanceId));
  const dirtyCards = new Set([
    ...activeCards.filter((card) => {
      const instanceId = boundInstanceId(card);
      return instanceId !== undefined && dirtyInstanceIds.has(instanceId);
    }).map((card) => card.id),
    ...instanceCards.filter((card) => dirtyInstanceIds.has(card.id.slice('instance:'.length))).map((card) => card.id),
  ]);
  const selectOpen = (cardId: string, next: boolean) => {
    if (next) {
      // Rows that already hold pending keys stay open next to the new one —
      // an unsaved key is never hidden behind a sibling. A clean row closes.
      setPinnedOpen((pinned) => {
        const keep = new Set(pinned.filter((id) => dirtyCards.has(id)));
        if (openCardId !== null && openCardId !== cardId && dirtyCards.has(openCardId)) keep.add(openCardId);
        return [...keep];
      });
      setOpenCardId(cardId);
    } else {
      if (openCardId === cardId) setOpenCardId(null);
      setPinnedOpen((pinned) => pinned.filter((id) => id !== cardId && dirtyCards.has(id)));
    }
  };
  const isOpen = (cardId: string) => openCardId === cardId || (pinnedOpen.includes(cardId) && dirtyCards.has(cardId));

  const effective = useMemo(
    () => resolveEffectiveDefaultLane(capabilities, draft.defaultSearchLane),
    [capabilities, draft.defaultSearchLane],
  );
  const defaultLaneId = draft.defaultSearchLane === '' ? effective.laneId : draft.defaultSearchLane;
  const inheritedDefault = draft.defaultSearchLane === '' && effective.laneId !== undefined;

  const directoryCardsByCategory = useMemo(() => {
    if (directoryCategory === 'all') return directoryCards;
    return directoryCards.filter((card) => {
      if (card.providerId === undefined) return false;
      return providerMetadata(capabilities, card.providerId)?.category === directoryCategory;
    });
  }, [directoryCards, directoryCategory, capabilities]);

  const availableCategories = useMemo(() => {
    const present = new Set<ProviderCategoryFilter>(['all']);
    for (const card of directoryCards) {
      if (card.providerId === undefined) continue;
      const category = providerMetadata(capabilities, card.providerId)?.category;
      if (category !== undefined) present.add(category);
    }
    return DIRECTORY_CATEGORIES.filter((category) => present.has(category));
  }, [directoryCards, capabilities]);

  const directoryView = useListView({
    listId: 'nb-search-service-directory',
    items: directoryCardsByCategory,
    keyOf: (card) => card.id,
    textOf: (card) => [card.title, card.subtitle, card.id, card.providerId ?? ''],
  });

  const submitCustomHttpSource = () => {
    setCustomHttpError(null);
    const trimmedId = customHttpId.trim();
    const trimmedUrl = customHttpBaseUrl.trim();
    const trimmedEnv = customHttpEnv.trim();
    try {
      const next = createCustomHttpSource(draft, capabilities, {
        instanceId: trimmedId,
        baseUrl: trimmedUrl === '' ? undefined : trimmedUrl,
        credentialEnv: trimmedEnv === '' ? undefined : trimmedEnv,
        options: {
          auth: trimmedEnv === '' ? { mode: 'none' } : { mode: 'bearer' },
          ...(customHttpSearch
            ? {
                search: {
                  method: 'GET',
                  path: '/search',
                  query: { q: '{{query}}' },
                  response: { results_path: 'items', url_path: 'url', title_path: 'title', snippet_path: 'snippet' },
                },
              }
            : {}),
          ...(customHttpFetch
            ? {
                fetch: {
                  method: 'POST',
                  path: '/fetch',
                  body: { url: '{{url}}' },
                  response_format: 'json',
                  response: { content_path: 'content', title_path: 'title' },
                },
              }
            : {}),
        },
        createSearchLane: customHttpSearch,
        createFetchLane: customHttpFetch,
      });
      const withFetchChain = customHttpFetch
        ? addPipelineService(next, capabilities, `${trimmedId}.fetch`, [DEFAULT_FETCH_PAIR])
        : next;
      advanced.onChange(withFetchChain);
      setCustomHttpCreatorOpen(false);
      setDirectoryOpen(false);
      setCustomHttpId('');
      setCustomHttpBaseUrl('');
      setCustomHttpEnv('');
      setOpenCardId(customHttpSearch ? `${trimmedId}.search` : `instance:${trimmedId}`);
    } catch (error) {
      setCustomHttpError(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <SectionCard
      id="st-card-search-providers"
      title={t('st.nbSearch.providersTitle')}
      actions={directoryOpen ? (
        <button
          type="button"
          className={`${SECONDARY_BUTTON} shrink-0`}
          aria-expanded={directoryOpen}
          data-nb-search-add-service
          onClick={() => { setDirectoryOpen(false); }}
        >
          <span className="inline-flex items-center gap-1">
            <Icon name="close" size={12} />
            {t('st.nbSearch.services.cancelAdd')}
          </span>
        </button>
      ) : activeCards.length + instanceCards.length > 0 ? (
        <button
          type="button"
          className={`${SECONDARY_BUTTON} shrink-0`}
          aria-expanded={directoryOpen}
          data-nb-search-add-service
          onClick={() => { setDirectoryOpen(true); }}
        >
          <span className="inline-flex items-center gap-1">
            <Icon name="plus" size={12} />
            {t('st.nbSearch.services.add')}
          </span>
        </button>
      ) : undefined}
    >
      <div className="space-y-4" data-nb-search-services-tab>
        {directoryOpen ? (
          <div className="space-y-2" data-nb-search-directory>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Hint>{t('st.nbSearch.services.directoryHint')}</Hint>
              {hasCustomHttpDescriptor ? (
                <button
                  type="button"
                  className={`${SECONDARY_BUTTON} shrink-0`}
                  disabled={saving}
                  data-nb-search-add-custom-http
                  onClick={() => {
                    setCustomHttpCreatorOpen((current) => !current);
                    setCustomHttpError(null);
                  }}
                >
                  <span className="inline-flex items-center gap-1">
                    <Icon name="plus" size={12} />
                    {t('st.nbSearch.customHttp.addButton')}
                  </span>
                </button>
              ) : null}
            </div>
            {customHttpCreatorOpen ? (
              <div className="space-y-2.5 rounded-lg border border-hairline bg-panel p-3" data-nb-search-custom-http-creator>
                <p className="text-[12px] font-medium text-ink">{t('st.nbSearch.customHttp.createTitle')}</p>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <SettingField layout="stack" label={t('st.nbSearch.customHttp.instanceId')} htmlFor="nb-search-ch-id">
                    <input
                      id="nb-search-ch-id"
                      className="w-full rounded-lg border border-hairline bg-paper px-3 py-1.5 font-mono text-[12px] text-ink outline-none focus:border-selected-ink"
                      value={customHttpId}
                      placeholder={t('st.nbSearch.customHttp.instanceIdPlaceholder')}
                      disabled={saving}
                      data-nb-search-custom-http-new-id
                      onChange={(event) => { setCustomHttpId(event.target.value); }}
                    />
                  </SettingField>
                  <SettingField layout="stack" label={t('st.nbSearch.baseUrlLabel')} htmlFor="nb-search-ch-url">
                    <input
                      id="nb-search-ch-url"
                      className="w-full rounded-lg border border-hairline bg-paper px-3 py-1.5 font-mono text-[12px] text-ink outline-none focus:border-selected-ink"
                      value={customHttpBaseUrl}
                      placeholder="https://search-api.example.test"
                      disabled={saving}
                      data-nb-search-custom-http-new-url
                      onChange={(event) => { setCustomHttpBaseUrl(event.target.value); }}
                    />
                  </SettingField>
                </div>
                <SettingField layout="stack" label={t('st.nbSearch.credentialEnvLabel')} htmlFor="nb-search-ch-env">
                  <input
                    id="nb-search-ch-env"
                    className="w-full rounded-lg border border-hairline bg-paper px-3 py-1.5 font-mono text-[12px] text-ink outline-none focus:border-selected-ink"
                    value={customHttpEnv}
                    placeholder="MY_SEARCH_API_KEY"
                    disabled={saving}
                    data-nb-search-custom-http-new-env
                    onChange={(event) => { setCustomHttpEnv(event.target.value); }}
                  />
                </SettingField>
                <div className="flex flex-wrap items-center gap-4">
                  <Toggle
                    label={t('st.nbSearch.customHttp.enableSearch')}
                    checked={customHttpSearch}
                    disabled={saving}
                    onChange={setCustomHttpSearch}
                  />
                  <Toggle
                    label={t('st.nbSearch.customHttp.enableFetch')}
                    checked={customHttpFetch}
                    disabled={saving}
                    onChange={setCustomHttpFetch}
                  />
                </div>
                <FieldIssue id="nb-search-ch-create-error" text={customHttpError} />
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    className={PRIMARY_BUTTON}
                    disabled={saving || customHttpId.trim() === ''}
                    data-nb-search-custom-http-create-submit
                    onClick={submitCustomHttpSource}
                  >
                    {t('st.nbSearch.services.addOne')}
                  </button>
                  <button
                    type="button"
                    className={SECONDARY_BUTTON}
                    disabled={saving}
                    onClick={() => { setCustomHttpCreatorOpen(false); }}
                  >
                    {t('st.nbSearch.cancel')}
                  </button>
                </div>
              </div>
            ) : null}
            {availableCategories.length > 2 ? (
              <div className="flex flex-wrap items-center gap-1.5" data-nb-search-directory-categories>
                {availableCategories.map((category) => (
                  <button
                    key={category}
                    type="button"
                    data-nb-search-category={category}
                    aria-pressed={directoryCategory === category}
                    onClick={() => { setDirectoryCategory(category); }}
                    className={`rounded-full px-2.5 py-0.5 text-[11px] transition-colors ${
                      directoryCategory === category
                        ? 'bg-selected text-selected-ink'
                        : 'bg-ink/[0.04] text-ink-soft hover:bg-ink/[0.08] hover:text-ink'
                    }`}
                  >
                    {t(providerCategoryLabelKey(category))}
                  </button>
                ))}
              </div>
            ) : null}
            <ListToolbar
              view={directoryView}
              total={directoryCardsByCategory.length}
              searchLabel={t('st.nbSearch.services.directoryTitle')}
              searchPlaceholder={t('st.nbSearch.services.searchPlaceholder')}
              showDensity={false}
            />
            {directoryCards.length === 0 ? (
              <ListEmpty kind="none" title={t('st.nbSearch.services.directoryEmpty')} />
            ) : directoryView.visible.length === 0 ? (
              <ListEmpty
                kind="no-match"
                title={t('st.nbSearch.services.noMatch', { query: directoryView.query.trim() })}
                onClear={directoryView.clear}
              />
            ) : (
              <ul className="space-y-0.5">
                {directoryView.visible.map((card) => (
                  <li key={card.id}>
                    <button
                      type="button"
                      data-nb-search-directory-row={card.id}
                      disabled={saving}
                      onClick={() => {
                        const isOptInProvider = card.providerId === card.id
                          && capabilities.providers.descriptors.some((descriptor) => descriptor.provider_id === card.id);
                        const isPipeline = capabilities.fetch.pipelines.some((pipeline) => pipeline.id === card.id);
                        advanced.onChange(isOptInProvider
                          ? provisionOptInNbSearchProvider(draft, capabilities, card.id)
                          : isPipeline
                            ? addPipelineService(draft, capabilities, card.id, [])
                            : addLaneService(draft, card.id));
                        setDirectoryOpen(false);
                      }}
                      className="row-interactive flex w-full min-w-0 items-center gap-2 py-1.5 pl-3 pr-2 text-left"
                    >
                      <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{card.title}</span>
                      <span className="shrink-0 text-[12px] font-normal text-ink-soft">
                        {t('st.nbSearch.services.addOne')}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}

        {activeCards.length + instanceCards.length === 0 ? (
          <ListEmpty
            kind="none"
            title={t('st.nbSearch.services.emptyTitle')}
            body={t('st.nbSearch.services.emptyBody')}
            action={(
              <button
                type="button"
                className={PRIMARY_BUTTON}
                data-nb-search-add-service-empty
                onClick={() => { setDirectoryOpen(true); }}
              >
                {t('st.nbSearch.services.emptyAction')}
              </button>
            )}
          />
        ) : (
          <div className="divide-y divide-hairline rounded-lg border border-hairline" data-nb-search-service-cards>
            {activeCards.map((card) => (
              <NbSearchServiceCard
                key={card.id}
                card={card}
                kind="lane"
                capabilities={capabilities}
                draft={draft}
                onChange={advanced.onChange}
                keyDraft={keyDrafts[boundInstanceId(card) ?? ''] ?? { mode: 'keep' }}
                onKeyDraftChange={(next) => {
                  const instanceId = boundInstanceId(card);
                  if (instanceId !== undefined) onKeyDraftChange(instanceId, next);
                }}
                readCredential={readCredential}
                readKeyUsage={readKeyUsage}
                probeProvider={probeProvider}
                saving={saving}
                open={isOpen(card.id)}
                onOpenChange={(next) => { selectOpen(card.id, next); }}
                defaultState={defaultLaneId === card.id ? (inheritedDefault ? 'inherit' : 'default') : 'none'}
                // 设为默认 stays available on every other card even while the
                // current default is inherited: choosing one is exactly how the
                // user overrides the source default. The inherited default's own
                // card offers nothing — it already is the default.
                onMakeDefault={defaultLaneId === card.id ? undefined : () => {
                  advanced.onChange(makeDefaultLane(draft, card.id));
                }}
                onRemoveService={() => {
                  const instanceId = boundInstanceId(card);
                  const next = removeService(draft, capabilities, 'lane', card.id, []);
                  advanced.onChange(next);
                  if (instanceId !== undefined && (next.providers[instanceId] === undefined || next.providers[instanceId]?.isDeleted === true)) {
                    onKeyDraftChange(instanceId, { mode: 'keep' });
                  }
                }}
                removeTitle={t('st.nbSearch.services.removeServiceTitle', { name: card.title })}
              />
            ))}
            {instanceCards.map((card) => {
              const instanceId = card.id.slice('instance:'.length);
              return (
                <NbSearchServiceCard
                  key={card.id}
                  card={card}
                  kind="instance"
                  instanceId={instanceId}
                  capabilities={capabilities}
                  draft={draft}
                  onChange={advanced.onChange}
                  keyDraft={keyDrafts[instanceId] ?? { mode: 'keep' }}
                  onKeyDraftChange={(next) => { onKeyDraftChange(instanceId, next); }}
                  readCredential={readCredential}
                  readKeyUsage={readKeyUsage}
                  probeProvider={probeProvider}
                  saving={saving}
                  open={isOpen(card.id)}
                  onOpenChange={(next) => { selectOpen(card.id, next); }}
                />
              );
            })}
          </div>
        )}
        {draft.defaultSearchLane !== '' ? (
          <div className="flex flex-wrap items-center gap-2 px-1">
            <button
              type="button"
              className={SECONDARY_BUTTON}
              disabled={saving}
              data-nb-search-clear-default
              onClick={() => {
                advanced.onChange(clearDefaultLane(draft));
              }}
            >
              {t('st.nbSearch.services.followSourceDefault')}
            </button>
          </div>
        ) : null}

        <AdvancedDetails
          summary={t('st.nbSearch.services.advancedMethods')}
          data-nb-search-methods
          open={methodsOpen}
          onToggle={(event) => {
            setMethodsOpen((event.target as HTMLDetailsElement).open);
          }}
        >
          <NbSearchLaneComposer binding={advanced} saving={saving} />
        </AdvancedDetails>
      </div>
    </SectionCard>
  );
}
