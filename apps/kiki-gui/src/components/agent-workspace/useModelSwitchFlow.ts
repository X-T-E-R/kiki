/**
 * Shared model-switch flow for one agent (main or subagent):
 * - Opens the three-mode confirm dialog or switches immediately per remembered rules.
 * - Resolves target thinking effort against the model catalog (plus optional profile default).
 * - Submits or edits queued switch operations, updates remembered rules without clobbering
 *   other model_switch settings, and exposes timeline/queue notice actions.
 */

import { randomUuid } from '@kiki/session-core/util';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import type { EffortMismatchPolicy, ModelAliasCatalogItem, ModelBinding } from '@kiki/protocol';
import {
  catalogModelSupportsEffort,
  modelSwitchPreferencesToWire,
  readModelSwitchPreferences,
  rememberModelSwitchChoice,
  resolveCatalogModel,
  resolveModelSwitchPreferences,
  resolveSelectedEffort,
} from '@kiki/session-core/settings';
import type { I18nKey, I18nParams } from '@kiki/session-core/i18n';

import { fallbackOnEmbedForbidden, useEmbedMode } from '../../embed/embedContext';
import { useI18n } from '../../i18n';
import type {
  KikiConfigPatch,
  KikiConfigResponse,
  ModelSwitchInput,
  ModelSwitchMode,
  ModelSwitchReceipt,
} from '../../lib/client';
import { useModelPickerMemory } from '../../lib/modelPickerMemory';
import { pushToast } from '../../lib/toasts';
import { useOptionalConnection } from '../../state/connection';
import type { ModelSwitchNoticeActions } from '../model-switch/ModelSwitchNotice';
import { resolveSwitchEffort } from '../model-switch/switchEffort';
import type { ModelSwitchesHandle } from '../model-switch/useModelSwitches';

export interface ModelSwitchCatalogItem {
  readonly id: string;
  readonly remote_id: string;
  readonly provider_id: string;
  readonly display_name?: string;
  readonly support_efforts?: readonly string[];
  readonly default_effort?: string;
  readonly capabilities?: readonly string[];
  readonly effective_capabilities?: readonly string[];
  readonly switch_mode?: ModelSwitchMode;
}

function resolveTargetCatalogItem(
  catalogItems: readonly ModelSwitchCatalogItem[] | undefined,
  catalogAliases: readonly ModelAliasCatalogItem[] | undefined,
  model: string,
): {
  readonly alias?: ModelAliasCatalogItem;
  readonly concreteId: string;
  readonly concreteItem?: ModelSwitchCatalogItem;
} {
  const alias = catalogAliases?.find((entry) => entry.name === model);
  if (alias !== undefined) {
    const primaryModel = alias.primary_model ?? alias.targets[0]?.model ?? model;
    const concreteItem = catalogItems === undefined ? undefined : resolveCatalogModel(catalogItems, primaryModel);
    return {
      alias,
      concreteId: concreteItem?.id ?? primaryModel,
      concreteItem,
    };
  }
  const concreteItem = catalogItems === undefined ? undefined : resolveCatalogModel(catalogItems, model);
  return {
    alias: undefined,
    concreteId: concreteItem?.id ?? model,
    concreteItem,
  };
}

function validateCatalogEffort(
  catalogItems: readonly ModelSwitchCatalogItem[] | undefined,
  catalogAliases: readonly ModelAliasCatalogItem[] | undefined,
  model: string,
  effort: string | null | undefined,
  t: (key: I18nKey, params?: I18nParams) => string,
): string | undefined {
  if (effort === undefined || effort === null || effort === '') return undefined;
  if (catalogItems === undefined || catalogItems.length === 0) return undefined;
  const { concreteItem: targetCatalog } = resolveTargetCatalogItem(catalogItems, catalogAliases, model);
  if (targetCatalog === undefined || targetCatalog.support_efforts === undefined) return undefined;
  if (catalogModelSupportsEffort(targetCatalog, effort)) return undefined;
  const modelLabel = targetCatalog.display_name ?? targetCatalog.id;
  if (targetCatalog.support_efforts.length === 0) {
    return t('modelSwitch.effortUnavailable', { model: modelLabel, effort });
  }
  return t('modelSwitch.effortUnsupported', {
    model: modelLabel,
    effort,
    supported: targetCatalog.support_efforts.join(', '),
  });
}

export interface ModelSwitchFlowClient {
  switchAgentModel(sessionId: string, agentId: string, input: ModelSwitchInput): Promise<ModelSwitchReceipt>;
  updateAgentModelSwitch(
    sessionId: string,
    agentId: string,
    input: ModelSwitchInput,
    expectedRevision?: number,
  ): Promise<ModelSwitchReceipt>;
  cancelAgentModelSwitch(sessionId: string, agentId: string, operationId: string): Promise<ModelSwitchReceipt>;
  recoverAgentModelSwitch(
    sessionId: string,
    agentId: string,
    operationId: string,
    action: 'retry' | 'keep_original',
    mode?: ModelSwitchMode,
  ): Promise<ModelSwitchReceipt>;
  getConfig(): Promise<KikiConfigResponse>;
  patchConfig(body: KikiConfigPatch): Promise<KikiConfigResponse>;
}

export interface AliasRepointPromptContinuation {
  readonly alias: string;
  readonly resolvedToModel: string;
  readonly proposedMode: ModelSwitchMode;
  readonly retryPrompt: (options: {
    readonly confirmAliasRepoint: true;
    readonly afterModelSwitch?: string;
  }) => Promise<void>;
}

export interface ModelSwitchDialogState {
  readonly fromModel: string;
  readonly fromModelLabel?: string;
  readonly toModel: string;
  readonly toModelLabel?: string;
  readonly initialMode: ModelSwitchMode;
  readonly effortMismatch?: EffortMismatchPolicy;
  readonly matchedRuleId?: string;
  readonly editingOperationId?: string;
  readonly editingRevision?: number;
  readonly aliasRepoint?: AliasRepointPromptContinuation;
}

export interface ModelSwitchSubmitChoice {
  readonly fromModel: string;
  readonly toModel: string;
  readonly mode: ModelSwitchMode;
  readonly remember: boolean;
  readonly effort?: string;
  readonly matchedRuleId?: string;
  readonly editingOperationId?: string;
  readonly editingRevision?: number;
  readonly aliasRepoint?: AliasRepointPromptContinuation;
}

export interface ModelSwitchDialogEffort {
  readonly efforts: readonly string[] | undefined;
  readonly defaultEffort: string | undefined;
  readonly effort: string | undefined;
  readonly adjustedFrom: string | undefined;
}

export interface UseModelSwitchFlowInput {
  readonly client: ModelSwitchFlowClient;
  readonly sessionId: string;
  readonly agentId: string;
  readonly catalogItems: readonly ModelSwitchCatalogItem[] | undefined;
  readonly catalogAliases?: readonly ModelAliasCatalogItem[];
  readonly currentModel: string | undefined;
  readonly currentModelBinding?: ModelBinding;
  readonly carriedThinking: string | undefined;
  readonly switches: ModelSwitchesHandle;
  readonly rawConfigModelSwitch?: Parameters<typeof readModelSwitchPreferences>[0];
  readonly profileDefaultEffort?: (toModel: string) => string | undefined;
  readonly dialog?: ModelSwitchDialogState;
  readonly onChangeDialog?: (dialog: ModelSwitchDialogState | undefined) => void;
}

export interface OptimisticBindingSetting {
  readonly model: string;
  readonly thinking?: string | null;
}

export interface UseModelSwitchFlowResult {
  readonly dialog: ModelSwitchDialogState | undefined;
  readonly setDialog: (dialog: ModelSwitchDialogState | undefined) => void;
  readonly dialogEffort: ModelSwitchDialogEffort | undefined;
  readonly pendingSetting: OptimisticBindingSetting | undefined;
  readonly submitting: boolean;
  readonly submit: (choice: ModelSwitchSubmitChoice) => Promise<void>;
  readonly open: (toModel: string, explicitMode?: ModelSwitchMode) => Promise<void>;
  readonly applyEffortSetting: (model: string, effort: string | undefined) => Promise<boolean>;
  readonly noticeActions: ModelSwitchNoticeActions;
  readonly isOperationDismissed: (operationId: string) => boolean;
}

export function useModelSwitchFlow({
  client,
  sessionId,
  agentId,
  catalogItems,
  catalogAliases,
  currentModel,
  currentModelBinding,
  carriedThinking,
  switches: modelSwitches,
  rawConfigModelSwitch,
  profileDefaultEffort,
  dialog: controlledDialog,
  onChangeDialog,
}: UseModelSwitchFlowInput): UseModelSwitchFlowResult {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const { record } = useModelPickerMemory(useOptionalConnection());
  const pendingRecent = useRef(new Map<string, typeof record>());
  useEffect(() => {
    for (const { receipt } of modelSwitches.switches) {
      const remember = pendingRecent.current.get(receipt.operationId);
      if (remember === undefined || receipt.state === 'pending' || receipt.state === 'preparing') continue;
      pendingRecent.current.delete(receipt.operationId);
      if (receipt.state === 'completed') remember(receipt.binding?.model ?? receipt.toModel);
    }
  }, [modelSwitches.switches]);

  const embedMode = useEmbedMode();
  const configQuery = useQuery({
    queryKey: ['config'],
    queryFn: (): ReturnType<typeof client.getConfig> =>
      fallbackOnEmbedForbidden(embedMode, () => client.getConfig(), () => ({ providers: {} })),
    staleTime: 60_000,
    retry: false,
    enabled: rawConfigModelSwitch === undefined,
  });
  const effectiveModelSwitchConfig =
    rawConfigModelSwitch !== undefined ? rawConfigModelSwitch : configQuery.data?.model_switch;
  const modelSwitchPrefs = useMemo(
    () => readModelSwitchPreferences(effectiveModelSwitchConfig),
    [effectiveModelSwitchConfig],
  );

  const [internalDialog, setInternalDialog] = useState<ModelSwitchDialogState | undefined>(undefined);
  const dialog = onChangeDialog !== undefined ? controlledDialog : internalDialog;
  const setDialog = useCallback(
    (next: ModelSwitchDialogState | undefined) => {
      if (onChangeDialog !== undefined) {
        onChangeDialog(next);
      } else {
        setInternalDialog(next);
      }
    },
    [onChangeDialog],
  );

  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const inFlightEffortKeyRef = useRef<string | undefined>(undefined);
  const inFlightOperationRef = useRef<string | undefined>(undefined);
  const [pendingOperationId, setPendingOperationId] = useState<string | undefined>(undefined);
  const [dismissedOperationIds, setDismissedOperationIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingSettingState, setPendingSettingState] = useState<
    (OptimisticBindingSetting & {
      readonly seq: number;
      readonly settled: boolean;
      readonly previousThinking: string | undefined;
    }) | undefined
  >(undefined);
  const pendingSeqRef = useRef(0);

  useEffect(() => {
    pendingSeqRef.current += 1;
    setPendingSettingState(undefined);
    setDismissedOperationIds(new Set());
  }, [agentId, sessionId]);

  useEffect(() => {
    if (pendingSettingState === undefined || !pendingSettingState.settled) return;
    if (modelSwitches.setting !== undefined || modelSwitches.active !== undefined) {
      setPendingSettingState(undefined);
      return;
    }
    const modelMatched = currentModel === pendingSettingState.model;
    const thinkingMatched =
      pendingSettingState.thinking === undefined
        ? true
        : pendingSettingState.thinking === null
          ? carriedThinking !== pendingSettingState.previousThinking
          : carriedThinking === pendingSettingState.thinking;
    if (modelMatched && thinkingMatched) {
      setPendingSettingState(undefined);
      return;
    }
    const timeoutMs = modelMatched && pendingSettingState.thinking === null ? 250 : 2_500;
    const seq = pendingSettingState.seq;
    const timer = window.setTimeout(() => {
      setPendingSettingState((current) => (current?.seq === seq ? undefined : current));
    }, timeoutMs);
    return () => { window.clearTimeout(timer); };
  }, [carriedThinking, currentModel, modelSwitches.active, modelSwitches.setting, pendingSettingState]);

  const pendingSetting = useMemo<OptimisticBindingSetting | undefined>(
    () =>
      pendingSettingState === undefined
        ? undefined
        : { model: pendingSettingState.model, thinking: pendingSettingState.thinking },
    [pendingSettingState],
  );

  const resolveTargetSwitchEffort = useCallback(
    (
      toModel: string,
      carried: string | undefined,
      explicitEffortMismatch?: EffortMismatchPolicy,
    ): ModelSwitchDialogEffort => {
      if (catalogItems === undefined) {
        return { efforts: undefined, defaultEffort: undefined, effort: carried, adjustedFrom: undefined };
      }
      const { alias, concreteId, concreteItem: targetCatalog } = resolveTargetCatalogItem(
        catalogItems,
        catalogAliases,
        toModel,
      );
      if (targetCatalog === undefined) {
        return { efforts: undefined, defaultEffort: undefined, effort: carried, adjustedFrom: undefined };
      }
      const primaryTarget = alias?.targets.find((target) => target.model === alias.primary_model) ?? alias?.targets[0];
      const targetEfforts = primaryTarget?.support_efforts ?? targetCatalog.support_efforts ?? [];
      const profileDefault = profileDefaultEffort?.(concreteId);
      const aliasDefault = primaryTarget?.thinking_effort ?? alias?.effective_effort;
      const defaultEffort = resolveSelectedEffort(
        targetEfforts,
        profileDefault ?? aliasDefault,
        targetCatalog.default_effort,
      );
      const declaredDefault = [profileDefault, aliasDefault, targetCatalog.default_effort]
        .find((effort) => effort !== undefined && targetEfforts.includes(effort));
      const effortMismatch = explicitEffortMismatch ?? alias?.effort_mismatch ?? modelSwitchPrefs.effortMismatch ?? 'nearest';
      const resolved = resolveSwitchEffort({
        targetEfforts,
        carried,
        targetDefault: declaredDefault,
        effortMismatch,
      });
      return {
        efforts: targetEfforts,
        defaultEffort,
        effort: resolved.effort,
        adjustedFrom: resolved.adjustedFrom,
      };
    },
    [catalogAliases, catalogItems, modelSwitchPrefs.effortMismatch, profileDefaultEffort],
  );

  const dialogEffort = useMemo<ModelSwitchDialogEffort | undefined>(() => {
    if (dialog === undefined) return undefined;
    if (dialog.editingOperationId !== undefined) {
      const entry = modelSwitches.switches.find(
        (candidate) => candidate.input.operationId === dialog.editingOperationId,
      );
      const editedThinking =
        typeof entry?.input.thinking === 'string' && entry.input.thinking !== ''
          ? entry.input.thinking
          : undefined;
      return resolveTargetSwitchEffort(dialog.toModel, editedThinking, dialog.effortMismatch);
    }
    const targetForEffort = dialog.aliasRepoint?.resolvedToModel ?? dialog.toModel;
    const effectiveCarried =
      dialog.aliasRepoint !== undefined
      && currentModelBinding?.kind === 'alias'
      && currentModelBinding.effort_source !== 'explicit'
        ? undefined
        : carriedThinking;
    return resolveTargetSwitchEffort(targetForEffort, effectiveCarried, dialog.effortMismatch);
  }, [carriedThinking, currentModelBinding, dialog, modelSwitches.switches, resolveTargetSwitchEffort]);

  const submit = useCallback(
    async (choice: ModelSwitchSubmitChoice) => {
      const validationTarget = choice.aliasRepoint?.resolvedToModel ?? choice.toModel;
      const effortError = validateCatalogEffort(catalogItems, catalogAliases, validationTarget, choice.effort, t);
      if (effortError !== undefined) {
        pushToast({
          tone: 'error',
          text: t(
            choice.editingOperationId !== undefined
              ? 'modelSwitch.updateFailed'
              : 'modelSwitch.submitFailed',
            { detail: effortError },
          ),
        });
        return;
      }
      if (submittingRef.current) return;
      submittingRef.current = true;
      setSubmitting(true);
      let optimisticSeq: number | undefined;
      let retryAfterSwitchId: string | undefined;
      try {
        const aliasRepoint = choice.aliasRepoint;
        if (aliasRepoint !== undefined) {
          const targetAlias = catalogAliases?.find((entry) => entry.name === aliasRepoint.alias);
          const sameProposedMode = choice.mode === aliasRepoint.proposedMode;
          const canSwitchAliasDirectly =
            targetAlias === undefined || targetAlias.primary_model === aliasRepoint.resolvedToModel;
          const needsExplicitSwitch =
            canSwitchAliasDirectly && (!sameProposedMode || choice.effort !== undefined);
          if (needsExplicitSwitch) {
            const receipt = await client.switchAgentModel(sessionId, agentId, {
              operationId: randomUuid(),
              model: aliasRepoint.alias,
              mode: choice.mode,
              thinking: choice.effort,
              selectedFromModel: choice.fromModel,
              intent: choice.mode === 'direct' ? 'setting' : undefined,
            });
            if (receipt.state === 'failed') {
              throw new Error(receipt.error?.message ?? t('modelSwitch.listFailed'));
            }
            if (receipt.state !== 'completed') {
              retryAfterSwitchId = receipt.operationId;
              modelSwitches.refresh();
            } else {
              void queryClient.invalidateQueries({ queryKey: ['sessions'] });
            }
          }
          setDialog(undefined);
        } else {
          let receipt: ModelSwitchReceipt;
          if (choice.editingOperationId !== undefined) {
            const existing = modelSwitches.switches.find(
              (entry) => entry.input.operationId === choice.editingOperationId,
            )?.input.thinking;
            const nextThinking =
              choice.effort !== undefined
                ? choice.effort
                : existing !== undefined && existing !== null
                  ? null
                  : existing;
            receipt = await client.updateAgentModelSwitch(
              sessionId,
              agentId,
              {
                operationId: choice.editingOperationId,
                model: choice.toModel,
                mode: choice.mode,
                thinking: nextThinking,
                selectedFromModel: choice.fromModel,
              },
              choice.editingRevision,
            );
            if (receipt.state === 'failed') {
              throw new Error(receipt.error?.message ?? t('modelSwitch.listFailed'));
            }
          } else {
            const nextThinking =
              choice.effort !== undefined
                ? choice.effort
                : choice.toModel === choice.fromModel && carriedThinking !== undefined
                  ? null
                  : undefined;
            if (choice.mode === 'direct') {
              const seq = ++pendingSeqRef.current;
              optimisticSeq = seq;
              setPendingSettingState({
                model: choice.toModel,
                thinking: nextThinking,
                seq,
                settled: false,
                previousThinking: carriedThinking,
              });
            }
            receipt = await client.switchAgentModel(sessionId, agentId, {
              operationId: randomUuid(),
              model: choice.toModel,
              mode: choice.mode,
              thinking: nextThinking,
              selectedFromModel: choice.fromModel,
              intent: choice.mode === 'direct' ? 'setting' : undefined,
            });
            if (receipt.state === 'failed') {
              throw new Error(receipt.error?.message ?? t('modelSwitch.listFailed'));
            }
            if (
              choice.fromModel !== choice.toModel &&
              (catalogItems?.some((item) => item.id === choice.toModel) ||
                catalogAliases?.some((alias) => alias.name === choice.toModel))
            ) {
              const recentId = catalogAliases?.some((alias) => alias.name === choice.toModel)
                ? choice.toModel
                : (receipt.binding?.model ?? receipt.toModel);
              if (receipt.state === 'completed') record(recentId);
              else if (receipt.state === 'pending' || receipt.state === 'preparing') pendingRecent.current.set(receipt.operationId, record);
            }
          }
          const needsListReconcile =
            receipt.state !== 'completed'
            || modelSwitches.error !== undefined
            || modelSwitches.setting !== undefined
            || modelSwitches.active !== undefined;
          if (needsListReconcile) {
            modelSwitches.refresh();
          }
          if (receipt.state === 'completed') {
            void queryClient.invalidateQueries({ queryKey: ['sessions'] });
          }
          if (optimisticSeq !== undefined) {
            const seq = optimisticSeq;
            setPendingSettingState((current) => (current?.seq === seq ? { ...current, settled: true } : current));
          }
          setDialog(undefined);
        }
      } catch (error) {
        if (optimisticSeq !== undefined) {
          const seq = optimisticSeq;
          setPendingSettingState((current) => (current?.seq === seq ? undefined : current));
        }
        pushToast({
          tone: 'error',
          text: t(
            choice.editingOperationId !== undefined
              ? 'modelSwitch.updateFailed'
              : 'modelSwitch.submitFailed',
            {
              detail: error instanceof Error ? error.message : String(error),
            },
          ),
        });
        return;
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }

      if (choice.remember) {
        // The switch is already accepted: a preference write failure reports the
        // unsaved preference and never rolls back the switch.
        try {
          if (choice.aliasRepoint !== undefined && choice.matchedRuleId === undefined) {
            const echoed = await client.patchConfig({
              model_switch: {
                alias_confirm: false,
                alias_switch_mode: choice.mode,
              },
            });
            queryClient.setQueryData(['config'], echoed);
          } else {
            const remembered = modelSwitchPreferencesToWire(
              rememberModelSwitchChoice(
                modelSwitchPrefs,
                choice.fromModel,
                choice.aliasRepoint?.resolvedToModel ?? choice.toModel,
                choice.mode,
              ),
            );
            const echoed = await client.patchConfig({ model_switch: { rules: remembered.rules } });
            queryClient.setQueryData(['config'], echoed);
          }
        } catch (error) {
          pushToast({
            tone: 'error',
            text: t('modelSwitch.prefsSaveFailed', {
              detail: error instanceof Error ? error.message : String(error),
            }),
          });
        }
      }

      if (choice.aliasRepoint !== undefined) {
        await choice.aliasRepoint.retryPrompt({
          confirmAliasRepoint: true,
          ...(retryAfterSwitchId !== undefined ? { afterModelSwitch: retryAfterSwitchId } : {}),
        });
      }
    },
    [agentId, carriedThinking, catalogAliases, catalogItems, client, modelSwitchPrefs, modelSwitches, queryClient, record, sessionId, setDialog, t],
  );

  const open = useCallback(
    async (toModel: string, explicitMode?: ModelSwitchMode) => {
      const fromModel = currentModel;
      if (fromModel === undefined) return;
      const fromCatalog = catalogItems === undefined ? undefined : resolveCatalogModel(catalogItems, fromModel);
      const fromCanonical = fromCatalog?.id ?? fromModel;
      const { alias: targetAlias, concreteId: toCanonical } = resolveTargetCatalogItem(
        catalogItems,
        catalogAliases,
        toModel,
      );
      const currentlyAlias = currentModelBinding?.kind === 'alias';
      const sameBindingAndModel = currentlyAlias
        ? (targetAlias !== undefined && targetAlias.name === currentModelBinding.ref)
        : (targetAlias === undefined && toCanonical === fromCanonical);
      if (sameBindingAndModel && explicitMode === undefined) return;

      // Zero-cost alias adoption or concrete pinning: when switching between a
      // concrete model A and an alias whose current primary is already A, keep
      // the live context intact with no confirmation dialog and no rebuild.
      if (explicitMode === undefined && toCanonical === fromCanonical && !sameBindingAndModel) {
        await submit({
          fromModel: fromCanonical,
          toModel: targetAlias !== undefined ? targetAlias.name : toCanonical,
          mode: 'direct',
          remember: false,
          effort: targetAlias !== undefined ? undefined : carriedThinking,
        });
        return;
      }

      const resolved = resolveModelSwitchPreferences(
        modelSwitchPrefs,
        fromCanonical,
        toCanonical,
        explicitMode,
        {
          sourceModelSwitchMode: fromCatalog?.switch_mode,
          aliasSwitchMode: targetAlias?.switch_mode,
          aliasOverflowMode: targetAlias?.overflow_mode,
          aliasEffortMismatch: targetAlias?.effort_mismatch,
        },
      );
      if (resolved.confirm) {
        setDialog({
          fromModel: fromCanonical,
          toModel: targetAlias !== undefined ? targetAlias.name : toModel,
          initialMode: resolved.mode,
          effortMismatch: resolved.effortMismatch,
          matchedRuleId: resolved.matchedRuleId,
        });
        return;
      }
      const { effort } = resolveTargetSwitchEffort(toModel, carriedThinking, resolved.effortMismatch);
      await submit({
        fromModel: fromCanonical,
        toModel: targetAlias !== undefined ? targetAlias.name : toModel,
        mode: resolved.mode,
        remember: false,
        effort,
      });
    },
    [carriedThinking, catalogAliases, catalogItems, currentModel, currentModelBinding, modelSwitchPrefs, resolveTargetSwitchEffort, setDialog, submit],
  );

  const applyEffortSetting = useCallback(
    async (model: string, effort: string | undefined): Promise<boolean> => {
      const nextThinking = effort === '' ? null : effort ?? null;
      const effortError = validateCatalogEffort(catalogItems, catalogAliases, model, nextThinking, t);
      if (effortError !== undefined) {
        pushToast({
          tone: 'error',
          text: t('subagent.effortChangeFailed', { detail: effortError }),
        });
        return false;
      }
      const flightKey = `${model}\u0000${nextThinking ?? ''}`;
      if (inFlightEffortKeyRef.current === flightKey) return false;
      inFlightEffortKeyRef.current = flightKey;
      const seq = ++pendingSeqRef.current;
      setPendingSettingState({
        model,
        thinking: nextThinking,
        seq,
        settled: false,
        previousThinking: carriedThinking,
      });
      try {
        const receipt = await client.switchAgentModel(sessionId, agentId, {
          operationId: randomUuid(),
          model,
          thinking: nextThinking,
          mode: 'direct',
          intent: 'setting',
        });
        if (receipt.state === 'failed') {
          throw new Error(receipt.error?.message ?? t('modelSwitch.listFailed'));
        }
        const needsListReconcile =
          receipt.state !== 'completed'
          || modelSwitches.error !== undefined
          || modelSwitches.setting !== undefined
          || modelSwitches.active !== undefined;
        if (needsListReconcile) {
          modelSwitches.refresh();
        }
        if (receipt.state === 'completed') {
          void queryClient.invalidateQueries({ queryKey: ['sessions'] });
        }
        setPendingSettingState((current) => (current?.seq === seq ? { ...current, settled: true } : current));
        return true;
      } catch (error) {
        setPendingSettingState((current) => (current?.seq === seq ? undefined : current));
        pushToast({
          tone: 'error',
          text: t('subagent.effortChangeFailed', {
            detail: error instanceof Error ? error.message : String(error),
          }),
        });
        return false;
      } finally {
        if (inFlightEffortKeyRef.current === flightKey) {
          inFlightEffortKeyRef.current = undefined;
        }
      }
    },
    [agentId, carriedThinking, catalogAliases, catalogItems, client, modelSwitches, queryClient, sessionId, t],
  );

  const runModelSwitchAction = useCallback(
    (
      operationId: string,
      run: () => Promise<unknown>,
      failureKey: 'modelSwitch.cancelFailed' | 'modelSwitch.recoverFailed',
      onSettledSuccess?: () => void,
    ) => {
      if (inFlightOperationRef.current !== undefined) return;
      inFlightOperationRef.current = operationId;
      setPendingOperationId(operationId);
      void run()
        .then(() => {
          onSettledSuccess?.();
          modelSwitches.refresh();
        })
        .catch((error: unknown) => {
          pushToast({
            tone: 'error',
            text: t(failureKey, {
              detail: error instanceof Error ? error.message : String(error),
            }),
          });
        })
        .finally(() => {
          if (inFlightOperationRef.current === operationId) {
            inFlightOperationRef.current = undefined;
          }
          setPendingOperationId((current) => (current === operationId ? undefined : current));
        });
    },
    [modelSwitches, t],
  );

  const noticeActions = useMemo<ModelSwitchNoticeActions>(
    () => ({
      pendingOperationId,
      edit: (operationId) => {
        const entry = modelSwitches.switches.find(
          (candidate) => candidate.input.operationId === operationId,
        );
        if (entry === undefined || entry.receipt.state !== 'pending') return;
        const resolvedTo =
          catalogItems !== undefined
            ? resolveCatalogModel(catalogItems, entry.input.model)?.id
            : undefined;
        setDialog({
          fromModel: entry.receipt.fromModel,
          toModel: resolvedTo ?? entry.receipt.toModel,
          initialMode: entry.input.mode,
          editingOperationId: operationId,
          editingRevision: entry.revision,
        });
      },
      cancel: (operationId) => {
        runModelSwitchAction(
          operationId,
          () => client.cancelAgentModelSwitch(sessionId, agentId, operationId),
          'modelSwitch.cancelFailed',
        );
      },
      retry: (operationId) => {
        runModelSwitchAction(
          operationId,
          () => client.recoverAgentModelSwitch(sessionId, agentId, operationId, 'retry'),
          'modelSwitch.recoverFailed',
          () => {
            setDismissedOperationIds((current) => {
              if (!current.has(operationId)) return current;
              const next = new Set(current);
              next.delete(operationId);
              return next;
            });
          },
        );
      },
      retryAsFresh: (operationId) => {
        runModelSwitchAction(
          operationId,
          () => client.recoverAgentModelSwitch(sessionId, agentId, operationId, 'retry', 'fresh'),
          'modelSwitch.recoverFailed',
          () => {
            setDismissedOperationIds((current) => {
              if (!current.has(operationId)) return current;
              const next = new Set(current);
              next.delete(operationId);
              return next;
            });
          },
        );
      },
      keepOriginal: (operationId) => {
        runModelSwitchAction(
          operationId,
          () => client.recoverAgentModelSwitch(sessionId, agentId, operationId, 'keep_original'),
          'modelSwitch.recoverFailed',
          () => {
            setDismissedOperationIds((current) => {
              if (current.has(operationId)) return current;
              const next = new Set(current);
              next.add(operationId);
              return next;
            });
          },
        );
      },
    }),
    [agentId, catalogItems, client, modelSwitches.switches, pendingOperationId, runModelSwitchAction, sessionId, setDialog],
  );

  const isOperationDismissed = useCallback(
    (operationId: string) => dismissedOperationIds.has(operationId),
    [dismissedOperationIds],
  );

  return {
    dialog,
    setDialog,
    dialogEffort,
    pendingSetting,
    submitting,
    submit,
    open,
    applyEffortSetting,
    noticeActions,
    isOperationDismissed,
  };
}
