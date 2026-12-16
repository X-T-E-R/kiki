/**
 * ComposerAliasActions — compact popover section shown when the active session
 * is bound to a virtual model alias. Clearly separates session-local concrete
 * pinning ("Pin this conversation to <model>") from global alias repointing
 * ("Make <model> primary for <alias> everywhere") with undo support.
 */

import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import type { ModelAliasCatalogItem, ModelAliasCatalogTarget, ModelCatalogItem } from '@kiki/protocol';
import { errorText } from '@kiki/session-core/i18n';

import { useI18n } from '../i18n';
import { pushToast, pushUndoToast } from '../lib/toasts';
import { useOptionalConnection } from '../state/connection';
import { useProviderGroupLabel } from './modelSelectOptions';
import { MODEL_ALIASES_QUERY_KEY } from './settings/ModelAliasesCard';

function targetToWire(target: ModelAliasCatalogTarget) {
  return target.thinking_effort !== undefined
    ? { model: target.model, thinking_effort: target.thinking_effort }
    : { model: target.model };
}

export function ComposerAliasActions({
  alias,
  models,
  disabled = false,
  onPinTarget,
  onAfterAction,
}: {
  readonly alias: ModelAliasCatalogItem;
  readonly models: readonly ModelCatalogItem[];
  readonly disabled?: boolean;
  readonly onPinTarget: (concreteModelId: string) => void | boolean | 'deferred' | Promise<void | boolean | 'deferred'>;
  readonly onAfterAction?: () => void;
}) {
  const { t, locale } = useI18n();
  const connection = useOptionalConnection();
  const queryClient = useQueryClient();
  const providerLabel = useProviderGroupLabel();
  const [busyModel, setBusyModel] = useState<string | null>(null);

  if (alias.targets.length === 0) return null;

  const canPromoteGlobally =
    connection?.client !== undefined && typeof connection.client.updateModelAlias === 'function';

  const handlePin = async (modelId: string) => {
    setBusyModel(modelId);
    try {
      const result = await onPinTarget(modelId);
      if (result !== false) onAfterAction?.();
    } finally {
      setBusyModel(null);
    }
  };

  const handleMakePrimaryEverywhere = async (target: ModelAliasCatalogTarget) => {
    if (!canPromoteGlobally || connection === null) return;
    setBusyModel(target.model);
    const previousTargets = alias.targets.map(targetToWire);
    const previousPrimaryLabel =
      alias.targets[0]?.display_name ?? alias.targets[0]?.model ?? alias.primary_model ?? '';
    const nextLabel = target.display_name ?? target.model;
    try {
      const updated = await connection.client.updateModelAlias(alias.name, {
        primary_model: target.model,
        base_revision: alias.revision,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: MODEL_ALIASES_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: ['models'] }),
      ]);
      pushUndoToast({
        text: t('st.modelAliases.primaryChanged', { alias: alias.name, model: nextLabel }),
        undo: async () => {
          await connection.client.updateModelAlias(alias.name, {
            targets: previousTargets,
            base_revision: updated.revision,
          });
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: MODEL_ALIASES_QUERY_KEY }),
            queryClient.invalidateQueries({ queryKey: ['models'] }),
          ]);
          pushToast({
            tone: 'info',
            text: t('st.modelAliases.primaryUndone', { alias: alias.name, model: previousPrimaryLabel }),
          });
        },
      });
      onAfterAction?.();
    } catch (error) {
      pushToast({ tone: 'error', text: errorText(locale, error) });
    } finally {
      setBusyModel(null);
    }
  };

  return (
    <div
      data-composer-alias-actions={alias.name}
      className="border-b border-hairline bg-canvas/50 px-3 py-2"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[11.5px] font-medium text-ink">
          {t('composer.alias.followingHeading', { alias: alias.name })}
        </span>
        <span className="shrink-0 text-[10.5px] text-ink-faint">
          {alias.strategy === 'script' && alias.script !== undefined
            ? t('st.modelAliases.strategyScriptBadge', { script: alias.script })
            : t('st.modelAliases.strategyManual')}
        </span>
      </div>
      <div className="mt-1.5 max-h-36 space-y-1.5 overflow-y-auto">
        {alias.targets.map((target, index) => {
          const isPrimary = target.model === alias.primary_model || (alias.primary_model === undefined && index === 0);
          const catalogItem = models.find((item) => item.id === target.model);
          const label = target.display_name ?? catalogItem?.display_name ?? target.model;
          const providerId = target.provider_id ?? catalogItem?.provider_id;
          const rowBusy = disabled || busyModel !== null;
          return (
            <div
              key={target.model}
              data-composer-alias-target={target.model}
              className="rounded-md bg-panel/80 px-2 py-1.5 text-[11.5px]"
            >
              <div className="flex items-center gap-1.5">
                <span className="min-w-0 flex-1 truncate font-normal text-ink" title={target.model}>
                  {label}
                </span>
                {providerId !== undefined ? (
                  <span className="shrink-0 text-[10.5px] text-ink-faint">{providerLabel(providerId)}</span>
                ) : null}
                {isPrimary ? (
                  <span className="shrink-0 rounded bg-selected-ink/10 px-1 py-px text-[10px] text-selected-ink">
                    {t('st.modelAliases.primaryBadge')}
                  </span>
                ) : null}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  data-alias-pin-target={target.model}
                  disabled={rowBusy}
                  onClick={() => { void handlePin(target.model); }}
                  className="rounded border border-hairline bg-canvas px-1.5 py-0.5 text-[11px] text-ink-soft transition-colors hover:border-hairline-strong hover:text-ink disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none"
                >
                  {t('composer.alias.pinConversation', { model: label })}
                </button>
                {!isPrimary && canPromoteGlobally ? (
                  <button
                    type="button"
                    data-alias-promote-target={target.model}
                    disabled={rowBusy}
                    onClick={() => { void handleMakePrimaryEverywhere(target); }}
                    className="rounded border border-selected-ink/30 bg-selected-ink/[0.06] px-1.5 py-0.5 text-[11px] text-selected-ink transition-colors hover:bg-selected-ink/[0.12] disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none"
                  >
                    {t('composer.alias.makePrimaryEverywhere', { model: label, alias: alias.name })}
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
