/**
 * ExecutionSelect — the composer's execution control ([Model · Effort]).
 *
 * Renders through the shared `ModelPicker` (single-column model & effort
 * popover on desktop, bottom sheet on coarse-pointer phones). Engine / Profile
 * identity is chosen via `ProfileSelect`. Model picking is immediate with
 * inline thinking effort segment capsules.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';

import type {
  ExecutorCatalogItem,
  ExecutorModelCatalogResponse,
  ModelAliasCatalogItem,
  ModelBinding,
  ModelCatalogItem,
  NamedAgentProfile,
} from '@kiki/protocol';
import {
  isNativeExecutor,
  type ExecutionChoice,
} from '@kiki/session-core/composer';
import type { I18nKey } from '@kiki/session-core/i18n';
import {
  catalogModelSupportsEffort,
  modelThinkingEffortsForDisplay,
  resolveCatalogModel,
  sortThinkingEffortsForDisplay,
  type ComposerModelSource,
} from '@kiki/session-core/settings';

import { useI18n } from '../../i18n';
import { useModelPickerMemory } from '#/lib/modelPickerMemory';
import { pushToast } from '#/lib/toasts';
import { externalClientsFacade } from '../../lib/externalClients';
import { useDeferSecondaryBootQueries } from '../../lib/bootHydrationGate';
import { isPeerConnectionSource } from '../../lib/peerAccess';
import {
  mapExecutorCapabilities,
  resolveExecutorModelThinkingLevels,
  type ExecutorCapabilityPresentation,
} from '../../lib/executorCapabilities';
import { useExecutorCapabilityClock } from './useExecutorCapabilityClock';
import { useOptionalConnection } from '../../state/connection';
import {
  MENU_ROW_CLASS,
  MENU_ROW_SELECTED_CLASS,
  STATUS_SEGMENT_CLASS,
  STATUS_SEGMENT_ICON_CLASS,
  STATUS_SEGMENT_SET,
  useComposerPanelAnchor,
} from '../ComposerControls';
import { ComposerAliasActions } from '../ComposerAliasActions';
import { ModelPicker } from '../ModelPicker';
import { type SearchableSelectOption } from '../SearchableSelect';
import { SelectRowCheck } from '../select/selectPrimitives';
import { buildAliasModelOptions, useProviderGroupLabel } from '../modelSelectOptions';
import { Icon } from '../icons';
import { formatThinkingEffortWord } from '../../lib/thinkingEffort';

/**
 * `ready` / `partial` / `unavailable` are an advertised effort list (an empty
 * list and an unavailable dimension included). `unknown`, `absent`, and
 * `loading` have not named legal efforts, so a model click must not clear one.
 */
function advertisedThinkingLevels(
  capabilities: ExecutorCapabilityPresentation | undefined,
  modelId?: string,
  modelThinkingLevels?: Readonly<Record<string, readonly string[]>>,
): readonly string[] | undefined {
  if (modelId !== undefined && modelId !== '' && modelThinkingLevels !== undefined && Object.hasOwn(modelThinkingLevels, modelId)) {
    return modelThinkingLevels[modelId];
  }
  const levels = capabilities?.thinking_levels;
  if (levels?.kind === 'unavailable') return [];
  if (levels?.kind === 'ready' || levels?.kind === 'partial') return levels.values ?? [];
  return undefined;
}

/** Selected effort capsule from the model-chip row: a paper sheet on the paper track, not an ink fill. */
const EFFORT_SELECTED_CLASS = 'bg-panel font-normal text-ink shadow-[var(--kiki-sheet-shadow)]';
const EFFORT_IDLE_CLASS = 'text-ink-soft hover:text-ink';

export interface ExecutionSelectProps {
  readonly choice: ExecutionChoice;
  readonly pending?: boolean;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly onChange: (next: ExecutionChoice) => void;
  readonly catalog: readonly ExecutorCatalogItem[];
  readonly profiles: readonly NamedAgentProfile[];
  readonly nativeLabel: string;
  readonly models?: readonly ModelCatalogItem[];
  readonly aliases?: readonly ModelAliasCatalogItem[];
  readonly modelBinding?: ModelBinding;
  readonly modelOptions?: readonly SearchableSelectOption[];
  readonly currentModel?: string;
  readonly effectiveModel?: string;
  readonly defaultModel?: string;
  readonly boundModel?: string;
  readonly modelShortLabel?: string;
  readonly modelSource?: ComposerModelSource;
  readonly currentEffort?: string;
  readonly efforts?: readonly string[];
  readonly onChangeModel?: (model: string | undefined) => void | boolean | 'deferred' | Promise<void | boolean | 'deferred'>;
  readonly onChangeEffort?: (effort: string | undefined) => void;
  readonly onCancelPending?: () => void;
  readonly executorResponse?: ExecutorModelCatalogResponse;
  readonly modelThinkingLevels?: Readonly<Record<string, readonly string[]>>;
  readonly executorRefreshBusy?: boolean;
  readonly executorRefreshFailed?: boolean;
  readonly onRefreshExecutorModels?: () => void;
  readonly onRequireSwitchConfirmation?: (toModel: string) => void;
  /** Why the bound model sits outside the profile's menu; shown as a dot with the reason in the tooltip. */
  readonly domainNote?: string;
  /** Incrementing counter that opens the model picker popover on demand. */
  readonly openSignal?: number;
  /** Called after a pick is committed and the menu closed (never on Escape / cancel). */
  readonly onPicked?: () => void;
}

export function ExecutionSelect({
  choice,
  pending = false,
  busy = false,
  disabled = false,
  onChange,
  catalog,
  profiles: _profiles,
  nativeLabel,
  models = [],
  aliases = [],
  modelBinding,
  modelOptions = [],
  currentModel,
  effectiveModel,
  defaultModel,
  boundModel,
  modelShortLabel,
  modelSource,
  currentEffort,
  efforts = [],
  onChangeModel,
  onChangeEffort,
  onCancelPending,
  executorResponse,
  modelThinkingLevels,
  executorRefreshBusy = false,
  executorRefreshFailed = false,
  onRefreshExecutorModels,
  onRequireSwitchConfirmation,
  domainNote,
  openSignal,
  onPicked,
}: ExecutionSelectProps) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement>(null);
  const providerGroupLabel = useProviderGroupLabel();
  const optConnection = useOptionalConnection();
  const memory = useModelPickerMemory(optConnection);

  useComposerPanelAnchor(rootRef);

  const [closeSignal, setCloseSignal] = useState(0);
  const requestClose = useCallback(() => {
    setCloseSignal((value) => value + 1);
  }, []);

  // External effort is not stored on the choice: writing overrides.thinking
  // would look like an engine switch. The local pick paints the capsule until
  // the parent reports the new effort, and resets when the engine or model changes.
  const [pickedEffort, setPickedEffort] = useState<string | null | undefined>(undefined);
  const effortChoiceKey = `${choice.executor}\0${choice.profile ?? ''}\0${choice.profile_file ?? ''}\0${choice.external_connection_id ?? ''}\0${choice.overrides?.model ?? ''}\0${String(choice.overrides?.thinking)}`;
  useEffect(() => { setPickedEffort(undefined); }, [effortChoiceKey]);

  const isNative = isNativeExecutor(choice.executor);
  const engineItem = catalog.find((item) => item.id === choice.executor);
  const engineLabel = isNative ? nativeLabel : (engineItem?.label ?? choice.executor);
  const isExternalClient = choice.external_connection_id !== undefined;

  // External queries
  const executorModelsQuery = useQuery({
    queryKey: ['executor-models', optConnection?.connectionId, optConnection?.scopeId, choice.executor],
    queryFn: () => optConnection?.client?.klient?.rest?.executors?.getModels(choice.executor),
    enabled: !isNative && optConnection?.client?.klient?.rest?.executors !== undefined,
    staleTime: 60_000,
    retry: false,
  });

  // The model catalog the composer reads, observed without a request of its
  // own: a catalog that answered empty means no model is connected, which is
  // what the chip says instead of "Default model". A catalog still loading or
  // failed says nothing of the kind.
  const catalogQuery = useQuery({
    queryKey: ['models'],
    queryFn: () => optConnection!.client.listModels(),
    enabled: false,
  });
  const noModelConnected = catalogQuery.isSuccess && catalogQuery.data.items.length === 0;

  const effectiveExecutorResponse = (executorResponse !== undefined)
    ? executorResponse
    : executorModelsQuery.data;

  const now = useExecutorCapabilityClock(isNative ? undefined : effectiveExecutorResponse?.observed_at);

  const executorCapabilities = useMemo(() => {
    if (isNative || !effectiveExecutorResponse) return undefined;
    return mapExecutorCapabilities(effectiveExecutorResponse, now);
  }, [isNative, effectiveExecutorResponse, now]);

  const executorReportedModels = useMemo(() => {
    if (!executorCapabilities) return [];
    const kind = executorCapabilities.models.kind;
    return (kind === 'ready' || kind === 'partial') ? (executorCapabilities.models.values ?? []) : [];
  }, [executorCapabilities]);

  const effectiveModelThinkingLevels = modelThinkingLevels ?? engineItem?.capabilities?.negotiated?.model_thinking_levels;
  const selectedExternalModel = typeof choice.overrides?.model === 'string' ? choice.overrides.model : undefined;
  const executorEffortLevels = useMemo(() => {
    const fallback = executorCapabilities?.thinking_levels.values;
    return resolveExecutorModelThinkingLevels(selectedExternalModel, effectiveModelThinkingLevels, fallback) ?? [];
  }, [executorCapabilities, selectedExternalModel, effectiveModelThinkingLevels]);

  // Diagnostics statusLine for external engines
  const statusLine = useMemo(() => {
    if (isNative || !executorCapabilities) return undefined;
    const modelDimension = executorCapabilities.models;
    const modelState = modelDimension.kind;
    const statusMessage = modelState === 'loading'
      ? t('composer.engineModelLoading')
      : modelState === 'partial'
        ? t('composer.engineModelPartial', { count: executorReportedModels.length })
        : modelState === 'unavailable'
          ? t('composer.engineModelUnavailable')
          : modelState === 'unknown' ? t('composer.engineModelUnknown') : undefined;
    const stale = executorCapabilities.freshness === 'stale';
    const modelDiagnostic = modelDimension.diagnostic !== undefined && modelDimension.diagnostic !== ''
      ? modelDimension.diagnostic
      : undefined;
    const modelNote = statusMessage === undefined || (stale && modelState === 'unknown')
      ? undefined
      : (modelState === 'unavailable' || modelState === 'unknown') && modelDiagnostic !== undefined
        ? `${statusMessage} · ${modelDiagnostic}`
        : statusMessage;
    return executorRefreshFailed
      ? t('composer.engineCapabilityRefreshFailed')
      : [modelNote, stale ? t('composer.engineCapabilityStale') : undefined]
        .filter((part): part is string => part !== undefined)
        .join(' · ') || undefined;
  }, [isNative, executorCapabilities, t, executorReportedModels.length, executorRefreshFailed]);

  const externalDiagnosticTitle = useMemo(() => {
    if (isNative || !executorCapabilities) return undefined;
    const switchCtrl = executorCapabilities.controls.model_switch;
    const switchLine = switchCtrl.kind === 'unavailable'
      ? [t('composer.engineModelSwitchUnavailable'), switchCtrl.diagnostic]
        .filter((part): part is string => part !== undefined && part !== '')
        .join(' · ')
      : undefined;
    return [engineLabel, statusLine, switchLine].filter(Boolean).join(' · ') || undefined;
  }, [isNative, executorCapabilities, t, statusLine, engineLabel]);

  const activeAlias = useMemo(() => {
    if (!isNative || aliases.length === 0) return undefined;
    if (currentModel !== undefined) {
      const fromCurrent = aliases.find((alias) => alias.name === currentModel);
      if (fromCurrent !== undefined) return fromCurrent;
      if (resolveCatalogModel(models, currentModel) !== undefined) return undefined;
    }
    if (modelBinding?.kind === 'alias') {
      return aliases.find((alias) => alias.name === modelBinding.ref);
    }
    if (effectiveModel !== undefined) {
      return aliases.find((alias) => alias.name === effectiveModel);
    }
    return undefined;
  }, [isNative, aliases, currentModel, models, modelBinding, effectiveModel]);

  const activeAliasPrimaryTarget = useMemo(() => {
    if (activeAlias === undefined) return undefined;
    return activeAlias.targets.find((target) => target.model === activeAlias.primary_model) ?? activeAlias.targets[0];
  }, [activeAlias]);

  const resolvedCurrentModel = useMemo(() => {
    if (!isNative) return undefined;
    if (activeAliasPrimaryTarget !== undefined) {
      return resolveCatalogModel(models ?? [], activeAliasPrimaryTarget.model);
    }
    const targetId = currentModel ?? effectiveModel ?? boundModel;
    return targetId ? resolveCatalogModel(models ?? [], targetId) : undefined;
  }, [isNative, activeAliasPrimaryTarget, currentModel, effectiveModel, boundModel, models]);
  const resolvedDefaultModel = defaultModel === undefined ? undefined : resolveCatalogModel(models, defaultModel);

  const displayEfforts = useMemo((): readonly string[] => {
    if (isNative) {
      if (activeAlias !== undefined) {
        const aliasEfforts = activeAliasPrimaryTarget?.support_efforts ?? resolvedCurrentModel?.support_efforts ?? efforts;
        return modelThinkingEffortsForDisplay(
          aliasEfforts,
          resolvedCurrentModel !== undefined && catalogModelSupportsEffort(resolvedCurrentModel, 'off'),
        );
      }
      return resolvedCurrentModel === undefined
        ? sortThinkingEffortsForDisplay(efforts ?? [])
        : modelThinkingEffortsForDisplay(
          resolvedCurrentModel.support_efforts ?? efforts,
          catalogModelSupportsEffort(resolvedCurrentModel, 'off'),
        );
    }
    return executorEffortLevels;
  }, [isNative, activeAlias, activeAliasPrimaryTarget, resolvedCurrentModel, efforts, executorEffortLevels]);

  const supportsEffort = isNative
    ? displayEfforts.length > 0
    : (executorCapabilities?.controls?.thinking_switch?.kind !== 'unavailable' && displayEfforts.length > 0);

  const boundEffort = isNative ? currentEffort : (choice.overrides?.thinking ?? undefined);
  const activeEffort = pickedEffort !== undefined ? (pickedEffort ?? undefined) : (boundEffort || undefined);
  const isFollowingTargetEffort = isNative && activeAlias !== undefined && (
    modelBinding?.kind === 'alias' && modelBinding.ref === activeAlias.name
      ? modelBinding.effort_source !== 'explicit' && pickedEffort === undefined
      : activeEffort === undefined
  );
  const aliasTargetEffectiveEffort = activeAlias === undefined
    ? undefined
    : (activeAliasPrimaryTarget?.effective_effort
        ?? activeAlias.effective_effort
        ?? activeAliasPrimaryTarget?.thinking_effort
        ?? resolvedCurrentModel?.default_effort);

  const switchControl = executorCapabilities?.controls?.model_switch;
  const supportsModelOverride = isNative || (switchControl && switchControl.kind !== 'unavailable');
  const currentExecutorNeedsSetup = !isNative && engineItem?.status === 'unavailable';
  const showSetupNotice = !supportsModelOverride || currentExecutorNeedsSetup;

  // External client connections
  const deferSecondaryBoot = useDeferSecondaryBootQueries();
  const extFacade = useMemo(() => externalClientsFacade(optConnection?.client?.klient), [optConnection?.client]);
  const extClientsQuery = useQuery({
    queryKey: ['external-clients'],
    queryFn: () => extFacade!.list(),
    staleTime: 15_000,
    retry: false,
    enabled: !deferSecondaryBoot && extFacade !== undefined && !isPeerConnectionSource(optConnection?.connectionSource),
  });
  const externalConnections = extClientsQuery.data?.connections ?? [];

  // Handlers for instant selection
  const handleSelectDefault = useCallback(() => {
    onChange({
      ...choice,
      external_connection_id: undefined,
      external_connection_name: undefined,
      overrides: choice.overrides !== undefined ? { model: null, thinking: null } : undefined,
    });
    onPicked?.();
  }, [onChange, choice, onPicked]);

  const handleSelectNativeModel = useCallback((modelId: string) => {
    if (onRequireSwitchConfirmation) {
      onRequireSwitchConfirmation(modelId);
      return;
    }
    const m = (models ?? []).find((item) => item.id === modelId);
    const nextEffort = currentEffort && m !== undefined && (currentEffort === 'off'
      ? catalogModelSupportsEffort(m, 'off')
      : m.support_efforts?.includes(currentEffort)) ? currentEffort : undefined;
    onChange({
      ...choice,
      external_connection_id: undefined,
      external_connection_name: undefined,
      overrides: {
        model: modelId,
        thinking: nextEffort ?? undefined,
      },
    });
    onPicked?.();
  }, [onRequireSwitchConfirmation, models, currentEffort, onChange, choice, onPicked]);

  const commitNativeModel = async (value: string): Promise<boolean> => {
    const target = resolvedDefaultModel?.id ?? defaultModel;
    const canonicalBound = boundModel === undefined ? undefined : resolveCatalogModel(models, boundModel)?.id ?? boundModel;
    const next = value !== '' ? value : canonicalBound !== undefined && canonicalBound !== target ? target : undefined;
    try {
      if (onChangeModel !== undefined) {
        const result = await onChangeModel(next);
        if (result === false) return false;
        if (result !== 'deferred') {
          if (next !== undefined) memory.record(next);
          onPicked?.();
        }
      } else if (next === undefined) {
        handleSelectDefault();
      } else {
        handleSelectNativeModel(next);
        if (onRequireSwitchConfirmation === undefined) memory.record(next);
      }
      return true;
    } catch (error) {
      pushToast({ tone: 'error', text: t('subagent.modelChangeFailed', { detail: error instanceof Error ? error.message : String(error) }) });
      return false;
    }
  };

  const handleSelectExternalModel = useCallback((modelVal: string) => {
    if (onRequireSwitchConfirmation) {
      onRequireSwitchConfirmation(modelVal);
      return;
    }
    const advertised = advertisedThinkingLevels(executorCapabilities, modelVal, effectiveModelThinkingLevels);
    const current = choice.overrides?.thinking;
    const thinking = advertised === undefined
      ? (current === '' ? undefined : current)
      : current === null
        ? null
        : (typeof current === 'string' && current !== '' && advertised.includes(current) ? current : undefined);
    const { thinking: _previous, ...rest } = choice.overrides ?? {};
    onChange({
      ...choice,
      external_connection_id: undefined,
      external_connection_name: undefined,
      overrides: thinking === undefined && advertised === undefined
        ? { ...rest, model: modelVal }
        : { ...rest, model: modelVal, thinking },
    });
    onPicked?.();
  }, [onRequireSwitchConfirmation, choice, executorCapabilities, effectiveModelThinkingLevels, onChange, onPicked]);

  const handleSelectEffort = useCallback((effortVal: string | undefined) => {
    if (!isNative) setPickedEffort(effortVal ?? null);
    // Effort keeps the current binding. Publishing an execution choice here
    // would confirm a new context and can clear a bare external engine's persona.
    onChangeEffort?.(isNative ? effortVal : effortVal ?? '');
  }, [isNative, onChangeEffort]);

  const pickerValue = isExternalClient
    ? `__ext__:${choice.external_connection_id}`
    : isNative
      ? (activeAlias !== undefined
        ? activeAlias.name
        : currentModel === undefined && boundModel === undefined && modelSource !== 'override'
          ? '' : resolvedCurrentModel?.id ?? currentModel ?? effectiveModel ?? boundModel ?? '')
      : (typeof choice.overrides?.model === 'string' ? choice.overrides.model : '');

  const pickerOptions = useMemo<readonly SearchableSelectOption[]>(() => {
    const defaultRow: SearchableSelectOption = {
      value: '',
      label: t('composer.execution.defaultModelOption'),
      disabled: isNative ? modelOptions.find((option) => option.value === '')?.disabled : undefined,
      hint: isNative ? resolvedDefaultModel?.id ?? defaultModel : undefined,
      dataAttrs: {
        'data-menu-row': '',
        'data-execution-model-default': '',
        'data-execution-model': '',
      },
    };
    if (showSetupNotice) return [defaultRow];
    if (isNative) {
      const optionByValue = new Map<string, SearchableSelectOption>();
      for (const option of modelOptions ?? []) optionByValue.set(option.value, option);
      const aliasRows = buildAliasModelOptions(aliases, models, t, {
        groupLabel: providerGroupLabel,
        currentId: activeAlias?.name ?? boundModel,
      }).map((opt): SearchableSelectOption => ({
        ...opt,
        dataAttrs: {
          'data-menu-row': '',
          'data-execution-model': opt.value,
          ...opt.dataAttrs,
        },
      }));
      const nativeRows = (models ?? []).map((m): SearchableSelectOption => {
        const opt = optionByValue.get(m.id);
        const modelLabel = m.display_name ?? m.id;
        const showDistinctId = Boolean(m.display_name && m.display_name !== m.id);
        const optText = opt?.description ?? opt?.hint;
        const showOptText = Boolean(optText && optText !== m.id && optText !== m.display_name);
        return {
          value: m.id,
          label: modelLabel,
          disabled: opt?.disabled,
          group: m.provider_id ? providerGroupLabel(m.provider_id) : undefined,
          hint: showDistinctId ? m.id : (showOptText ? optText : undefined),
          description: showDistinctId && showOptText ? optText : undefined,
          badges: opt?.badges,
          title: opt?.title ?? modelLabel,
          keywords: `${m.id} ${m.remote_id ?? ''} ${m.display_name ?? ''} ${m.provider_id}`,
          dataAttrs: {
            'data-menu-row': '',
            'data-execution-model': m.id,
          },
        };
      });
      return [defaultRow, ...aliasRows, ...nativeRows];
    }
    const externalRows: SearchableSelectOption[] = executorReportedModels.map((val) => ({
      value: val,
      label: val,
      keywords: val,
      dataAttrs: {
        'data-menu-row': '',
        'data-execution-model': val,
      },
    }));
    const savedOverride = typeof choice.overrides?.model === 'string' ? choice.overrides.model : '';
    const isReadyCatalog = executorCapabilities?.models.kind === 'ready';
    if (savedOverride !== '' && !executorReportedModels.includes(savedOverride)) {
      externalRows.push({
        value: savedOverride,
        label: savedOverride,
        badges: isReadyCatalog
          ? [{ label: t('composer.engineModelNotInList'), tone: 'caution' }]
          : undefined,
        keywords: savedOverride,
        dataAttrs: {
          'data-menu-row': '',
          'data-execution-model': savedOverride,
        },
      });
    }
    return [defaultRow, ...externalRows];
  }, [
    t,
    showSetupNotice,
    isNative,
    defaultModel,
    resolvedDefaultModel,
    aliases,
    activeAlias?.name,
    boundModel,
    models,
    modelOptions,
    providerGroupLabel,
    executorReportedModels,
    choice.overrides?.model,
    executorCapabilities?.models.kind,
  ]);

  // Format trigger label: Model · Effort (or alias → primary · Effort)
  const triggerLabel = useMemo(() => {
    if (choice.external_connection_id !== undefined) {
      return choice.external_connection_name ?? t('st.section.connectionServices');
    }
    const effectiveDisplayEffort = isFollowingTargetEffort
      ? (aliasTargetEffectiveEffort ?? activeEffort)
      : activeEffort;
    const localizedEffort = effectiveDisplayEffort ? formatThinkingEffortWord(effectiveDisplayEffort, t) : undefined;
    if (isNative) {
      if (activeAlias !== undefined) {
        const rawPrimary = activeAliasPrimaryTarget?.display_name
          ?? resolvedCurrentModel?.display_name
          ?? activeAliasPrimaryTarget?.model
          ?? activeAlias.primary_model;
        const primaryShort = rawPrimary !== undefined && rawPrimary.includes('/')
          ? (rawPrimary.split('/').pop() || rawPrimary)
          : rawPrimary;
        const aliasHead = primaryShort !== undefined && primaryShort !== ''
          ? `${activeAlias.name} → ${primaryShort}`
          : activeAlias.name;
        return [aliasHead, localizedEffort].filter(Boolean).join(' · ');
      }
      const fallbackModel = noModelConnected ? t('new.modelChip.none') : t('composer.execution.defaultModelOption');
      const rawModel = currentModel
        ? (resolveCatalogModel(models ?? [], currentModel)?.display_name ?? modelShortLabel ?? currentModel)
        : (modelShortLabel ?? (effectiveModel ? (resolveCatalogModel(models ?? [], effectiveModel)?.display_name ?? effectiveModel) : undefined) ?? fallbackModel);
      const resolvedModel = rawModel.includes('/') ? (rawModel.split('/').pop() || rawModel) : rawModel;
      const parts = [resolvedModel, localizedEffort].filter(Boolean);
      return parts.join(' · ');
    }
    const targetModel = choice.overrides?.model;
    if (targetModel) {
      const parts = [targetModel, localizedEffort].filter(Boolean);
      return parts.join(' · ');
    }
    return t('composer.engineModelFollow');
  }, [choice, isNative, activeAlias, activeAliasPrimaryTarget, resolvedCurrentModel, isFollowingTargetEffort, aliasTargetEffectiveEffort, currentModel, models, effectiveModel, modelShortLabel, activeEffort, noModelConnected, t]);

  const triggerTitle = [
    pending
      ? t('composer.execution.pendingTitle')
      : busy
        ? t('composer.execution.busyTitle')
        : externalDiagnosticTitle ?? t('composer.execution.title', { engine: engineLabel }),
    domainNote,
  ].filter(Boolean).join('\n');

  const panelHeader = (isNative && activeAlias !== undefined) ? (
    <ComposerAliasActions
      alias={activeAlias}
      models={models}
      disabled={disabled}
      onPinTarget={(concreteModelId) => commitNativeModel(concreteModelId)}
      onAfterAction={requestClose}
    />
  ) : (!isNative && (onRefreshExecutorModels !== undefined || statusLine !== undefined)) ? (
    <div>
      {onRefreshExecutorModels !== undefined ? (
        <div className="flex shrink-0 items-center justify-between border-b border-hairline px-3 py-1.5">
          <span className="truncate text-[12px] font-normal text-ink-soft">{engineLabel}</span>
          <button
            type="button"
            data-external-model-refresh
            disabled={executorRefreshBusy}
            onClick={onRefreshExecutorModels}
            className="shrink-0 text-[11px] text-ink-faint hover:text-ink disabled:opacity-50"
          >
            {executorRefreshBusy ? t('composer.engineCapabilityRefreshing') : t('composer.engineCapabilityRefresh')}
          </button>
        </div>
      ) : null}
      {statusLine !== undefined ? (
        <div data-external-model-status className="border-b border-hairline px-3 py-1.5 text-[11.5px] leading-snug text-ink-faint">
          <p data-external-model-refresh-error={executorRefreshFailed ? true : undefined} className="truncate" title={statusLine}>
            {statusLine}
          </p>
        </div>
      ) : null}
    </div>
  ) : undefined;

  const panelFooter = (
    showSetupNotice
    || externalConnections.length > 0
    || isNative
  ) ? (
    <>
      {showSetupNotice ? (
        <div data-execution-restore={choice.executor} className="space-y-2 border-t border-hairline p-3">
          <p className="text-[12px] leading-snug text-ink-faint">
            {currentExecutorNeedsSetup
              ? t('composer.execution.needsSetup', { engine: engineLabel })
              : (switchControl?.diagnostic || t('composer.engineModelSwitchUnavailable'))}
          </p>
          <Link
            to="/settings/ai?tab=providers#st-card-engines"
            data-execution-configure
            onClick={requestClose}
            className="text-[12px] font-normal text-ink underline decoration-dotted underline-offset-2"
          >
            {t('composer.execution.configure')}
          </Link>
        </div>
      ) : null}
      {externalConnections.length > 0 ? (
        <div data-execution-external-clients className="border-t border-hairline p-1">
          <div className="px-2 pt-1 pb-0.5 text-[10.5px] font-normal uppercase text-ink-faint">
            {t('st.section.connectionServices')}
          </div>
          {externalConnections.map((conn) => {
            const selected = choice.external_connection_id === conn.id;
            return (
              <button
                key={conn.id}
                type="button"
                role="option"
                aria-selected={selected}
                data-menu-row
                data-execution-external-connection={conn.id}
                onClick={() => {
                  onChange({
                    executor: 'external-client',
                    profile: undefined,
                    profile_file: undefined,
                    external_connection_id: conn.id,
                    external_connection_name: conn.name,
                    overrides: undefined,
                  });
                  requestClose();
                  onPicked?.();
                }}
                className={`${MENU_ROW_CLASS} items-start ${selected ? MENU_ROW_SELECTED_CLASS : ''}`}
              >
                <SelectRowCheck on={selected} />
                <span className="min-w-0 flex-1 truncate font-normal text-ink">{conn.name}</span>
              </button>
            );
          })}
        </div>
      ) : null}
      {isNative ? (
        <Link
          to="/settings/ai?tab=providers#st-card-providers-add"
          data-model-configure
          onClick={requestClose}
          className="block w-full border-t border-hairline px-3 py-2 text-left text-[12px] font-normal text-ink-soft hover:bg-paper hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none"
        >
          {t('composer.configureModels')}
        </Link>
      ) : null}
    </>
  ) : undefined;
  const effortControls = supportsEffort && displayEfforts.length > 0 ? (
        <div data-model-effort-controls className="shrink-0 border-t border-hairline bg-canvas/50 px-3 py-2.5">
          <p className="mb-1 text-[11.5px] font-normal text-ink-faint">
            {t('composer.execution.effortHeading')}
          </p>
          <div role="radiogroup" aria-label={t('composer.execution.effortHeading')} className="flex flex-wrap gap-0.5 rounded-md bg-paper p-0.5">
            <button
              type="button"
              role="radio"
              aria-checked={activeAlias !== undefined ? isFollowingTargetEffort : !activeEffort}
              data-effort=""
              data-execution-effort=""
              data-alias-follow-target={activeAlias !== undefined ? '' : undefined}
              onClick={() => { handleSelectEffort(undefined); }}
              className={`rounded px-2 py-0.5 text-[11.5px] transition-colors focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none ${
                (activeAlias !== undefined ? isFollowingTargetEffort : !activeEffort)
                  ? EFFORT_SELECTED_CLASS
                  : EFFORT_IDLE_CLASS
              }`}
            >
              {activeAlias !== undefined
                ? aliasTargetEffectiveEffort !== undefined
                  ? t('composer.alias.followTargetWithEffort', { effort: formatThinkingEffortWord(aliasTargetEffectiveEffort, t) })
                  : t('composer.alias.followTarget')
                : t('composer.execution.defaultEffort')}
            </button>
            {displayEfforts.map((level) => {
              const isLevelActive = activeAlias !== undefined
                ? (!isFollowingTargetEffort && activeEffort === level)
                : activeEffort === level;
              return (
                <button
                  key={level}
                  type="button"
                  role="radio"
                  aria-checked={isLevelActive}
                  data-effort={level}
                  data-execution-effort={level}
                  onClick={() => { handleSelectEffort(level); }}
                  className={`rounded px-2 py-0.5 text-[11.5px] capitalize transition-colors focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none ${
                    isLevelActive ? EFFORT_SELECTED_CLASS : EFFORT_IDLE_CLASS
                  }`}
                >
                  {t(`composer.effort.${level}` as I18nKey) === `composer.effort.${level}` ? level : t(`composer.effort.${level}` as I18nKey)}
                </button>
              );
            })}
          </div>
        </div>
  ) : undefined;

  return (
    <div ref={rootRef} className="relative flex min-w-0 max-w-full" data-execution-select>
      <ModelPicker
        id="composer-execution-select"
        rootClassName="relative flex min-w-0 max-w-full"
        options={pickerOptions}
        groupSidebar={isNative}
        initialGroup={
          activeAlias !== undefined
            ? t('composer.alias.group')
            : resolvedCurrentModel?.provider_id
              ? providerGroupLabel(resolvedCurrentModel.provider_id)
              : undefined
        }
        recentValues={isNative ? memory.recent.slice(0, memory.limit) : undefined}
        recentLabel={t('modelPicker.recent')}
        value={pickerValue}
        disabled={disabled}
        allowCustomValue={!isNative && !showSetupNotice}
        customValueLabel={(custom) => t('composer.model.useCustomId', { id: custom })}
        hideFilter={showSetupNotice}
        hideChevron
        density="compact"
        placement="above"
        openSignal={openSignal}
        closeSignal={closeSignal}
        ariaLabel={t('composer.execution.panelLabel')}
        searchPlaceholder={t('composer.model.searchPlaceholder')}
        title={triggerTitle}
        triggerData={{
          'data-execution-trigger': '',
          'data-execution-engine-value': choice.executor,
          'data-execution-profile-file': choice.profile_file,
          'data-execution-pending': pending ? 'true' : undefined,
          'data-composer-engine-model': isNative ? undefined : engineLabel,
        }}
        panelData={{ 'data-execution-panel': '' }}
        triggerIcon={(
          <Icon
            name={isExternalClient ? 'external' : isNative ? 'cpu' : 'terminal'}
            size={14}
            className={`shrink-0 ${STATUS_SEGMENT_ICON_CLASS}`}
          />
        )}
        triggerLabel={triggerLabel}
        labelClassName="@max-[16rem]/toolbar:sr-only"
        triggerSuffix={domainNote !== undefined ? (
          <span data-model-domain-note className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-rule">
            <span className="sr-only">{domainNote}</span>
          </span>
        ) : undefined}
        buttonClassName={`${STATUS_SEGMENT_CLASS} max-w-[min(16rem,100%)] overflow-hidden ${pending ? 'pr-5 font-normal text-accent-ink hover:text-accent-ink' : choice.executor !== 'native' || isExternalClient ? STATUS_SEGMENT_SET : ''} disabled:cursor-not-allowed disabled:opacity-60`}
        panelClassName={`composer-floating-panel max-h-[min(var(--available-height,28rem),28rem,calc(100dvh-120px))] ${isNative ? 'w-[min(448px,calc(100dvw-16px))]' : 'w-[min(340px,calc(100vw-2rem))]'} [&>*]:shrink-0 [&>[role=listbox]]:min-h-0 [&>[role=listbox]]:flex-1 [&>[role=listbox]]:shrink [&>[data-select-body]]:min-h-0 [&>[data-select-body]]:shrink`}
        panelHeader={panelHeader}
        columnFooter={isNative ? effortControls : undefined}
        panelFooter={isNative ? panelFooter : <>{panelFooter}{effortControls}</>}
        onCommit={isNative ? commitNativeModel : undefined}
        onChange={(next) => {
          if (next === '') {
            handleSelectDefault();
            return;
          }
          handleSelectExternalModel(next);
        }}
      />

      {pending && onCancelPending !== undefined ? (
        <button
          type="button"
          data-execution-cancel-pending
          aria-label={t('composer.execution.cancelPending')}
          title={t('composer.execution.cancelPending')}
          onClick={() => { onCancelPending(); }}
          className="absolute top-1/2 -right-1 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-ink-faint transition-colors hover:bg-ink/[0.06] hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none pointer-coarse:h-9 pointer-coarse:w-9"
        >
          <Icon name="close" size={12} />
        </button>
      ) : null}
    </div>
  );
}
