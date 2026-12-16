/**
 * ModelAliasesCard — Settings › Models › Defaults › Model aliases.
 *
 * Manages virtual model aliases (`[model_aliases.*]`) and machine-local custom
 * routing scripts (`[model_routing_scripts.*]`), plus exports the lightweight
 * `AddModelToAliasPopover` used on concrete model rows in the Connections tab.
 */

import { Popover } from '@base-ui/react/popover';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

import type {
  CreateModelAliasRequest,
  CreateModelRoutingScriptRequest,
  EffortMismatchPolicy,
  ModelAliasCatalogItem,
  ModelAliasCatalogTarget,
  ModelAliasStrategy,
  ModelAliasTarget,
  ModelCatalogItem,
  ModelRoutingScriptEntity,
  ModelSwitchMode,
  ModelSwitchOverflowMode,
  PatchModelAliasRequest,
  PatchModelRoutingScriptRequest,
} from '@kiki/protocol';
import { errorText, type I18nKey } from '@kiki/session-core/i18n';
import { sortThinkingEffortsForDisplay } from '@kiki/session-core/settings';

import { useI18n } from '../../i18n';
import { formatThinkingEffortWord } from '../../lib/thinkingEffort';
import { pushToast, pushUndoToast } from '../../lib/toasts';
import { useConnection } from '../../state/connection';
import { ConfirmDialog } from '../ConfirmDialog';
import { FeedbackLine, Hint, InlineError, type Feedback } from '../controls';
import { DisclosureChevron, Icon } from '../icons';
import { ModelPicker } from '../ModelPicker';
import { formatContextSize, useProviderGroupLabel } from '../modelSelectOptions';
import { POPOVER_SURFACE_CLASS } from '../popoverSurfaceClass';
import { AdvancedDisclosure, CapabilityMarks } from '../ProviderFields';
import { DANGER_GHOST_BUTTON, INPUT, PRIMARY_BUTTON, SECONDARY_BUTTON } from '../ui';
import { SectionCard } from './SectionCard';
import { SettingField, SettingsBox } from './fields';
import { FORM_LABEL, SettingsSegmented, SettingsSelect } from './SettingsPrimitives';

export const MODEL_ALIASES_QUERY_KEY = ['model-aliases'] as const;
export const MODEL_ROUTING_SCRIPTS_QUERY_KEY = ['model-routing-scripts'] as const;

const EMPTY_MODELS: readonly ModelCatalogItem[] = [];
const EMPTY_ALIASES: readonly ModelAliasCatalogItem[] = [];
const EMPTY_SCRIPTS: readonly ModelRoutingScriptEntity[] = [];

const SWITCH_MODE_LABEL_KEY: Record<ModelSwitchMode, I18nKey> = {
  direct: 'st.modelSwitch.mode.direct',
  compact: 'st.modelSwitch.mode.compact',
  fresh: 'st.modelSwitch.mode.fresh',
};

const OVERFLOW_MODE_LABEL_KEY: Record<ModelSwitchOverflowMode, I18nKey> = {
  compact: 'st.modelSwitch.overflow.compact',
  fresh: 'st.modelSwitch.overflow.fresh',
};

const EFFORT_MISMATCH_LABEL_KEY: Record<EffortMismatchPolicy, I18nKey> = {
  nearest: 'st.modelSwitch.effortMismatch.nearest',
  target_default: 'st.modelSwitch.effortMismatch.target_default',
  clamp_down: 'st.modelSwitch.effortMismatch.clamp_down',
};

function targetToWire(target: ModelAliasCatalogTarget): ModelAliasTarget {
  return target.thinking_effort !== undefined
    ? { model: target.model, thinking_effort: target.thinking_effort }
    : { model: target.model };
}

function formatPrimarySummary(
  alias: ModelAliasCatalogItem,
  providerLabel: (providerId: string) => string,
): string {
  const primary = alias.targets.find((target) => target.model === alias.primary_model) ?? alias.targets[0];
  if (primary === undefined) return alias.primary_model ?? '';
  const name = primary.display_name ?? primary.model;
  if (primary.provider_id !== undefined && primary.provider_id !== '') {
    return `${providerLabel(primary.provider_id)} / ${name}`;
  }
  return name;
}

function parseEnvLines(text: string): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === '') continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1);
    if (key !== '') out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function formatEnvLines(env: Readonly<Record<string, string>> | undefined): string {
  if (env === undefined) return '';
  return Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n');
}

function parseArgsText(text: string): string[] | undefined {
  const parts = text.trim().split(/\s+/u).filter((part) => part !== '');
  return parts.length > 0 ? parts : undefined;
}

interface ScriptEditorDraft {
  readonly mode: 'create' | 'edit';
  readonly id: string;
  readonly baseRevision?: string;
  readonly command: string;
  readonly args: string;
  readonly cwd: string;
  readonly timeoutMs: string;
  readonly env: string;
}

function emptyScriptDraft(): ScriptEditorDraft {
  return { mode: 'create', id: '', command: '', args: '', cwd: '', timeoutMs: '', env: '' };
}

function scriptDraftFromEntity(entity: ModelRoutingScriptEntity): ScriptEditorDraft {
  return {
    mode: 'edit',
    id: entity.id,
    baseRevision: entity.revision,
    command: entity.command,
    args: (entity.args ?? []).join(' '),
    cwd: entity.cwd ?? '',
    timeoutMs: entity.timeout_ms === undefined ? '' : String(entity.timeout_ms),
    env: formatEnvLines(entity.env),
  };
}

function RoutingScriptQuickEditor({
  draft,
  saving,
  error,
  onChange,
  onSave,
  onCancel,
  onRequestDelete,
}: {
  readonly draft: ScriptEditorDraft;
  readonly saving: boolean;
  readonly error: string | null;
  readonly onChange: (next: ScriptEditorDraft) => void;
  readonly onSave: () => void;
  readonly onCancel: () => void;
  readonly onRequestDelete?: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      data-routing-script-editor={draft.mode}
      className="mt-2.5 space-y-2.5 rounded-lg border border-hairline bg-paper/70 p-3"
    >
      <div className="grid gap-2.5 sm:grid-cols-2">
        <label className="min-w-0">
          <span className={FORM_LABEL}>{t('st.modelAliases.scriptId')}</span>
          <input
            type="text"
            data-routing-script-id
            value={draft.id}
            disabled={saving || draft.mode === 'edit'}
            placeholder={t('st.modelAliases.scriptIdPlaceholder')}
            onChange={(event) => { onChange({ ...draft, id: event.target.value }); }}
            className={`${INPUT} mt-1 h-7 font-mono text-[12px]`}
          />
        </label>
        <label className="min-w-0">
          <span className={FORM_LABEL}>{t('st.modelAliases.scriptCommand')}</span>
          <input
            type="text"
            data-routing-script-command
            value={draft.command}
            disabled={saving}
            placeholder="node"
            onChange={(event) => { onChange({ ...draft, command: event.target.value }); }}
            className={`${INPUT} mt-1 h-7 font-mono text-[12px]`}
          />
        </label>
        <label className="min-w-0 sm:col-span-2">
          <span className={FORM_LABEL}>{t('st.modelAliases.scriptArgs')}</span>
          <input
            type="text"
            data-routing-script-args
            value={draft.args}
            disabled={saving}
            placeholder="scripts/route-ds.mjs --fast"
            onChange={(event) => { onChange({ ...draft, args: event.target.value }); }}
            className={`${INPUT} mt-1 h-7 font-mono text-[12px]`}
          />
        </label>
        <label className="min-w-0">
          <span className={FORM_LABEL}>{t('st.modelAliases.scriptCwd')}</span>
          <input
            type="text"
            data-routing-script-cwd
            value={draft.cwd}
            disabled={saving}
            onChange={(event) => { onChange({ ...draft, cwd: event.target.value }); }}
            className={`${INPUT} mt-1 h-7 font-mono text-[12px]`}
          />
        </label>
        <label className="min-w-0">
          <span className={FORM_LABEL}>{t('st.modelAliases.scriptTimeout')}</span>
          <input
            type="number"
            min={100}
            max={60000}
            data-routing-script-timeout
            value={draft.timeoutMs}
            disabled={saving}
            placeholder="5000"
            onChange={(event) => { onChange({ ...draft, timeoutMs: event.target.value }); }}
            className={`${INPUT} mt-1 h-7 font-mono text-[12px]`}
          />
        </label>
        <label className="min-w-0 sm:col-span-2">
          <span className={FORM_LABEL}>{t('st.modelAliases.scriptEnv')}</span>
          <textarea
            rows={2}
            data-routing-script-env
            value={draft.env}
            disabled={saving}
            placeholder="ROUTE_REGION=us"
            onChange={(event) => { onChange({ ...draft, env: event.target.value }); }}
            className={`${INPUT} mt-1 min-h-14 py-1.5 font-mono text-[12px]`}
          />
        </label>
      </div>
      {error !== null ? <p role="alert" className="text-[12px] text-danger">{error}</p> : null}
      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        <button
          type="button"
          data-routing-script-save
          disabled={saving || draft.id.trim() === '' || draft.command.trim() === ''}
          onClick={onSave}
          className={`${PRIMARY_BUTTON} h-7 px-2.5 text-[12px]`}
        >
          {saving ? t('common.saving') : t('st.modelAliases.scriptSave')}
        </button>
        <button
          type="button"
          data-routing-script-cancel
          disabled={saving}
          onClick={onCancel}
          className={`${SECONDARY_BUTTON} h-7 px-2.5 text-[12px]`}
        >
          {t('common.cancel')}
        </button>
        {onRequestDelete !== undefined ? (
          <button
            type="button"
            data-routing-script-delete
            disabled={saving}
            onClick={onRequestDelete}
            className={`${DANGER_GHOST_BUTTON} ml-auto h-7 px-2 text-[12px]`}
          >
            {t('st.modelAliases.scriptDelete')}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function AliasRowDetail({
  alias,
  models,
  scripts,
  busy,
  onPatch,
  onMakePrimary,
  onDelete,
  onSaveScript,
  onDeleteScript,
}: {
  readonly alias: ModelAliasCatalogItem;
  readonly models: readonly ModelCatalogItem[];
  readonly scripts: readonly ModelRoutingScriptEntity[];
  readonly busy: boolean;
  readonly onPatch: (patch: PatchModelAliasRequest) => Promise<void>;
  readonly onMakePrimary: (target: ModelAliasCatalogTarget) => Promise<void>;
  readonly onDelete: () => void;
  readonly onSaveScript: (draft: ScriptEditorDraft, attachToAlias: boolean) => Promise<boolean>;
  readonly onDeleteScript: (scriptId: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const providerLabel = useProviderGroupLabel();
  const [strategyChoice, setStrategyChoice] = useState<ModelAliasStrategy>(alias.strategy);
  const [scriptDraft, setScriptDraft] = useState<ScriptEditorDraft | null>(null);
  const [scriptSaving, setScriptSaving] = useState(false);
  const [scriptError, setScriptError] = useState<string | null>(null);
  const [confirmDeleteScriptId, setConfirmDeleteScriptId] = useState<string | null>(null);

  const effectiveStrategy = scriptDraft !== null ? 'script' : strategyChoice;
  const availableToAdd = useMemo(() => {
    const existing = new Set(alias.targets.map((target) => target.model));
    return models.filter((item) => !existing.has(item.id));
  }, [alias.targets, models]);

  const moveTarget = (index: number, delta: -1 | 1) => {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= alias.targets.length) return;
    const next = alias.targets.map(targetToWire);
    const [moved] = next.splice(index, 1);
    next.splice(targetIndex, 0, moved!);
    void onPatch({ targets: next, base_revision: alias.revision });
  };

  const removeTarget = (index: number) => {
    if (alias.targets.length <= 1) return;
    const next = alias.targets.filter((_, i) => i !== index).map(targetToWire);
    void onPatch({ targets: next, base_revision: alias.revision });
  };

  const changeTargetEffort = (index: number, nextEffort: string) => {
    const next = alias.targets.map((target, i) => {
      if (i !== index) return targetToWire(target);
      return nextEffort === '' ? { model: target.model } : { model: target.model, thinking_effort: nextEffort };
    });
    void onPatch({ targets: next, base_revision: alias.revision });
  };

  const addTarget = (modelId: string) => {
    if (modelId === '' || alias.targets.some((target) => target.model === modelId)) return;
    const next = [...alias.targets.map(targetToWire), { model: modelId }];
    void onPatch({ targets: next, base_revision: alias.revision });
  };

  const handleStrategyChange = (next: ModelAliasStrategy) => {
    setStrategyChoice(next);
    if (next === 'off') {
      setScriptDraft(null);
      if (alias.strategy !== 'off') {
        void onPatch({ strategy: 'off', script: null, base_revision: alias.revision });
      }
      return;
    }
    const candidate = alias.script ?? scripts[0]?.id;
    if (candidate !== undefined) {
      void onPatch({ strategy: 'script', script: candidate, base_revision: alias.revision });
    } else {
      setScriptDraft(emptyScriptDraft());
    }
  };

  const selectedScriptEntity = scripts.find((item) => item.id === alias.script);

  const commitScriptDraft = async () => {
    if (scriptDraft === null) return;
    setScriptSaving(true);
    setScriptError(null);
    try {
      const ok = await onSaveScript(scriptDraft, true);
      if (ok) {
        setScriptDraft(null);
        setStrategyChoice('script');
      }
    } catch (error) {
      setScriptError(error instanceof Error ? error.message : String(error));
    } finally {
      setScriptSaving(false);
    }
  };

  return (
    <div
      data-model-alias-detail={alias.name}
      className="space-y-4 border-t border-hairline/70 px-3 pt-3 pb-3.5"
    >
      <div className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="text-[12px] font-normal text-ink-soft">{t('st.modelAliases.targetsTitle')}</p>
          <p data-model-alias-scope-note className="text-[11.5px] text-ink-faint">
            {t('st.modelAliases.primaryScopeNote')}
          </p>
        </div>

        <ul className="divide-y divide-hairline/60" data-model-alias-targets={alias.name}>
          {alias.targets.map((target, index) => {
            const isPrimary = index === 0;
            const catalogModel = models.find((item) => item.id === target.model);
            const efforts = sortThinkingEffortsForDisplay([
              ...(target.support_efforts ?? catalogModel?.support_efforts ?? []),
            ]);
            const providerText = target.provider_id ?? catalogModel?.provider_id;
            const displayName = target.display_name ?? catalogModel?.display_name ?? target.model;
            const contextSize = target.max_context_size ?? catalogModel?.max_context_size ?? 0;
            const capabilities = target.capabilities ?? catalogModel?.capabilities;
            return (
              <li
                key={target.model}
                data-model-alias-target={target.model}
                data-primary={isPrimary ? 'true' : undefined}
                className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2 first:pt-1 last:pb-1"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[13px] font-normal text-ink">{displayName}</span>
                    {isPrimary ? (
                      <span
                        data-model-alias-primary-badge
                        className="inline-flex shrink-0 items-center rounded bg-selected-ink/10 px-1.5 py-0.5 text-[10.5px] font-normal text-selected-ink"
                      >
                        {t('st.modelAliases.primaryBadge')}
                      </span>
                    ) : null}
                    {!target.resolved ? (
                      <span
                        data-model-alias-unresolved
                        className="inline-flex shrink-0 items-center rounded bg-amber-card px-1.5 py-0.5 text-[10.5px] text-amber-ink"
                      >
                        {t('st.modelAliases.unresolvedTarget')}
                      </span>
                    ) : null}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-ink-faint">
                    {providerText !== undefined ? (
                      <span className="truncate">{providerLabel(providerText)}</span>
                    ) : null}
                    <span className="truncate font-mono text-[11px]">{target.model}</span>
                    {contextSize > 0 ? (
                      <>
                        <span aria-hidden>·</span>
                        <span className="tabular-nums">{formatContextSize(contextSize)}</span>
                      </>
                    ) : null}
                    {capabilities !== undefined && capabilities.length > 0 ? (
                      <span className="inline-flex items-center">
                        <CapabilityMarks capabilities={capabilities} />
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {efforts.length > 0 ? (
                    <SettingsSelect<string>
                      ariaLabel={`${t('st.modelAliases.effortLabel')} · ${displayName}`}
                      variant="form"
                      value={target.thinking_effort ?? ''}
                      disabled={busy}
                      dataAttr="data-model-alias-target-effort"
                      choices={[
                        { value: '', label: t('st.modelAliases.effortDefault') },
                        ...efforts.map((level) => ({
                          value: level,
                          label: formatThinkingEffortWord(level, t),
                        })),
                      ]}
                      onChange={(next) => { changeTargetEffort(index, next); }}
                    />
                  ) : null}

                  {!isPrimary ? (
                    <button
                      type="button"
                      data-model-alias-make-primary={target.model}
                      disabled={busy}
                      onClick={() => { void onMakePrimary(target); }}
                      className={`${SECONDARY_BUTTON} h-7 px-2 text-[11.5px]`}
                    >
                      {t('st.modelAliases.makePrimary')}
                    </button>
                  ) : null}

                  <span className="flex items-center">
                    <button
                      type="button"
                      data-model-alias-move-up={target.model}
                      aria-label={t('st.modelAliases.moveUp')}
                      disabled={busy || index === 0}
                      onClick={() => { moveTarget(index, -1); }}
                      className="h-6 w-6 rounded text-ink-faint transition-colors hover:bg-ink/[0.05] hover:text-ink disabled:opacity-30 focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none"
                    >
                      <Icon name="arrowUp" size={12} className="mx-auto" />
                    </button>
                    <button
                      type="button"
                      data-model-alias-move-down={target.model}
                      aria-label={t('st.modelAliases.moveDown')}
                      disabled={busy || index === alias.targets.length - 1}
                      onClick={() => { moveTarget(index, 1); }}
                      className="h-6 w-6 rounded text-ink-faint transition-colors hover:bg-ink/[0.05] hover:text-ink disabled:opacity-30 focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none"
                    >
                      <Icon name="arrowDown" size={12} className="mx-auto" />
                    </button>
                    <button
                      type="button"
                      data-model-alias-remove-target={target.model}
                      aria-label={t('st.modelAliases.removeTarget')}
                      disabled={busy || alias.targets.length <= 1}
                      onClick={() => { removeTarget(index); }}
                      className="h-6 w-6 rounded text-ink-faint transition-colors hover:bg-danger/10 hover:text-danger disabled:opacity-30 focus-visible:ring-2 focus-visible:ring-danger/40 focus-visible:outline-none"
                    >
                      <Icon name="close" size={12} className="mx-auto" />
                    </button>
                  </span>
                </div>
              </li>
            );
          })}
        </ul>

        {availableToAdd.length > 0 ? (
          <div className="pt-1" data-model-alias-add-target={alias.name}>
            <ModelPicker
              models={availableToAdd}
              value=""
              allowCustomValue={false}
              disabled={busy}
              onChange={addTarget}
              ariaLabel={t('st.modelAliases.addTarget')}
              searchPlaceholder={t('st.modelAliases.addTargetPlaceholder')}
              triggerLabel={
                <span className="inline-flex items-center gap-1 text-[12px] text-ink-soft">
                  <Icon name="plus" size={12} />
                  {t('st.modelAliases.addTarget')}
                </span>
              }
              buttonClassName={`${SECONDARY_BUTTON} h-7 px-2.5 text-[12px]`}
              hideChevron
            />
          </div>
        ) : null}
      </div>

      <div className="space-y-2 border-t border-hairline/60 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[12px] font-normal text-ink-soft">{t('st.modelAliases.strategyLabel')}</span>
          <SettingsSegmented<ModelAliasStrategy>
            ariaLabel={t('st.modelAliases.strategyLabel')}
            value={effectiveStrategy}
            dataAttr="data-model-alias-strategy"
            disabled={busy}
            choices={[
              { value: 'off', label: t('st.modelAliases.strategyOff') },
              { value: 'script', label: t('st.modelAliases.strategyScript') },
            ]}
            onChange={handleStrategyChange}
          />
        </div>

        {effectiveStrategy === 'script' ? (
          <div className="space-y-2 pt-1" data-model-alias-script-section={alias.name}>
            <div className="flex flex-wrap items-center gap-2">
              {scripts.length > 0 ? (
                <SettingsSelect<string>
                  ariaLabel={t('st.modelAliases.scriptLabel')}
                  variant="form"
                  value={alias.script ?? ''}
                  disabled={busy}
                  dataAttr="data-model-alias-script-select"
                  choices={[
                    ...(alias.script === undefined ? [{ value: '', label: t('st.modelAliases.scriptPlaceholder') }] : []),
                    ...scripts.map((script) => ({
                      value: script.id,
                      label: `${script.id} (${script.command})`,
                    })),
                  ]}
                  onChange={(scriptId) => {
                    if (scriptId === '') return;
                    void onPatch({ strategy: 'script', script: scriptId, base_revision: alias.revision });
                  }}
                />
              ) : (
                <p className="text-[12px] text-ink-faint">{t('st.modelAliases.scriptEmpty')}</p>
              )}
              {selectedScriptEntity !== undefined ? (
                <button
                  type="button"
                  data-model-alias-edit-script={selectedScriptEntity.id}
                  disabled={busy}
                  onClick={() => { setScriptDraft(scriptDraftFromEntity(selectedScriptEntity)); setScriptError(null); }}
                  className={`${SECONDARY_BUTTON} h-7 px-2 text-[12px]`}
                >
                  {t('st.modelAliases.scriptEdit')}
                </button>
              ) : null}
              <button
                type="button"
                data-model-alias-new-script
                disabled={busy}
                onClick={() => { setScriptDraft(emptyScriptDraft()); setScriptError(null); }}
                className={`${SECONDARY_BUTTON} h-7 px-2 text-[12px]`}
              >
                <span className="inline-flex items-center gap-1">
                  <Icon name="plus" size={12} />
                  {t('st.modelAliases.scriptCreate')}
                </span>
              </button>
            </div>

            {scriptDraft !== null ? (
              <RoutingScriptQuickEditor
                draft={scriptDraft}
                saving={scriptSaving}
                error={scriptError}
                onChange={setScriptDraft}
                onSave={() => { void commitScriptDraft(); }}
                onCancel={() => {
                  setScriptDraft(null);
                  setScriptError(null);
                  if (alias.strategy === 'off') setStrategyChoice('off');
                }}
                onRequestDelete={scriptDraft.mode === 'edit' ? () => { setConfirmDeleteScriptId(scriptDraft.id); } : undefined}
              />
            ) : null}
          </div>
        ) : null}
      </div>

      <AdvancedDisclosure id={`alias-overrides-${alias.name}`} label={t('st.modelAliases.advancedTitle')}>
        <SettingsBox>
          <SettingField label={t('st.modelAliases.switchMode')}>
            <SettingsSelect<'inherit' | ModelSwitchMode>
              ariaLabel={t('st.modelAliases.switchMode')}
              variant="form"
              value={alias.switch_mode ?? 'inherit'}
              disabled={busy}
              dataAttr="data-alias-override-switch-mode"
              choices={[
                { value: 'inherit', label: t('st.modelAliases.inheritGlobal') },
                { value: 'direct', label: t(SWITCH_MODE_LABEL_KEY.direct) },
                { value: 'compact', label: t(SWITCH_MODE_LABEL_KEY.compact) },
                { value: 'fresh', label: t(SWITCH_MODE_LABEL_KEY.fresh) },
              ]}
              onChange={(next) => {
                void onPatch({
                  switch_mode: next === 'inherit' ? null : next,
                  base_revision: alias.revision,
                });
              }}
            />
          </SettingField>
          <SettingField label={t('st.modelAliases.overflowMode')}>
            <SettingsSelect<'inherit' | ModelSwitchOverflowMode>
              ariaLabel={t('st.modelAliases.overflowMode')}
              variant="form"
              value={alias.overflow_mode ?? 'inherit'}
              disabled={busy}
              dataAttr="data-alias-override-overflow-mode"
              choices={[
                { value: 'inherit', label: t('st.modelAliases.inheritGlobal') },
                { value: 'compact', label: t(OVERFLOW_MODE_LABEL_KEY.compact) },
                { value: 'fresh', label: t(OVERFLOW_MODE_LABEL_KEY.fresh) },
              ]}
              onChange={(next) => {
                void onPatch({
                  overflow_mode: next === 'inherit' ? null : next,
                  base_revision: alias.revision,
                });
              }}
            />
          </SettingField>
          <SettingField label={t('st.modelAliases.effortMismatch')}>
            <SettingsSelect<'inherit' | EffortMismatchPolicy>
              ariaLabel={t('st.modelAliases.effortMismatch')}
              variant="form"
              value={alias.effort_mismatch ?? 'inherit'}
              disabled={busy}
              dataAttr="data-alias-override-effort-mismatch"
              choices={[
                { value: 'inherit', label: t('st.modelAliases.inheritGlobal') },
                { value: 'nearest', label: t(EFFORT_MISMATCH_LABEL_KEY.nearest) },
                { value: 'target_default', label: t(EFFORT_MISMATCH_LABEL_KEY.target_default) },
                { value: 'clamp_down', label: t(EFFORT_MISMATCH_LABEL_KEY.clamp_down) },
              ]}
              onChange={(next) => {
                void onPatch({
                  effort_mismatch: next === 'inherit' ? null : next,
                  base_revision: alias.revision,
                });
              }}
            />
          </SettingField>
        </SettingsBox>
      </AdvancedDisclosure>

      <div className="flex items-center justify-end border-t border-hairline/60 pt-2.5">
        <button
          type="button"
          data-model-alias-delete={alias.name}
          disabled={busy}
          onClick={onDelete}
          className={`${DANGER_GHOST_BUTTON} h-7 px-2 text-[12px]`}
        >
          {t('st.modelAliases.deleteAction')}
        </button>
      </div>

      <ConfirmDialog
        open={confirmDeleteScriptId !== null}
        title={t('st.modelAliases.scriptDeleteConfirmTitle', { id: confirmDeleteScriptId ?? '' })}
        body={t('st.modelAliases.scriptDeleteConfirmBody', { id: confirmDeleteScriptId ?? '' })}
        confirmLabel={t('st.modelAliases.scriptDelete')}
        tone="danger"
        onCancel={() => { setConfirmDeleteScriptId(null); }}
        onConfirm={() => {
          const id = confirmDeleteScriptId;
          setConfirmDeleteScriptId(null);
          if (id !== null) {
            void onDeleteScript(id).then(() => { setScriptDraft(null); });
          }
        }}
      />
    </div>
  );
}

export function ModelAliasesCard() {
  const { t, tp, locale } = useI18n();
  const { client } = useConnection();
  const queryClient = useQueryClient();
  const providerLabel = useProviderGroupLabel();

  const modelsQuery = useQuery({ queryKey: ['models'], queryFn: () => client.listModels(), staleTime: 60_000 });
  const aliasesQuery = useQuery({
    queryKey: MODEL_ALIASES_QUERY_KEY,
    queryFn: () => client.listModelAliases(),
    staleTime: 10_000,
    enabled: typeof client.listModelAliases === 'function',
  });
  const scriptsQuery = useQuery({
    queryKey: MODEL_ROUTING_SCRIPTS_QUERY_KEY,
    queryFn: () => client.listModelRoutingScripts(),
    staleTime: 10_000,
    enabled: typeof client.listModelRoutingScripts === 'function',
  });

  const models = modelsQuery.data?.items ?? EMPTY_MODELS;
  const aliases = aliasesQuery.data?.items ?? modelsQuery.data?.aliases ?? EMPTY_ALIASES;
  const scripts = scriptsQuery.data?.items ?? EMPTY_SCRIPTS;

  const [expandedName, setExpandedName] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newTargets, setNewTargets] = useState<string[]>([]);
  const [newStrategy, setNewStrategy] = useState<ModelAliasStrategy>('off');
  const [newScript, setNewScript] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [deletingName, setDeletingName] = useState<string | null>(null);

  const invalidateAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: MODEL_ALIASES_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: MODEL_ROUTING_SCRIPTS_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: ['models'] }),
    ]);
  };

  const createMutation = useMutation({
    mutationFn: (input: CreateModelAliasRequest) => client.createModelAlias(input),
    onSuccess: async (entity) => {
      await invalidateAll();
      setCreating(false);
      setNewName('');
      setNewTargets([]);
      setNewStrategy('off');
      setNewScript('');
      setCreateError(null);
      setExpandedName(entity.name);
      setFeedback({ tone: 'info', text: t('st.modelAliases.created', { alias: entity.name }) });
    },
    onError: (error) => {
      setCreateError(errorText(locale, error));
    },
  });

  const patchMutation = useMutation({
    mutationFn: ({ name, patch }: { name: string; patch: PatchModelAliasRequest }) =>
      client.updateModelAlias(name, patch),
    onSuccess: async () => {
      await invalidateAll();
    },
    onError: (error) => {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (name: string) => client.deleteModelAlias(name),
    onSuccess: async (res) => {
      await invalidateAll();
      if (expandedName === res.name) setExpandedName(null);
      setFeedback({ tone: 'info', text: t('st.modelAliases.deleted', { alias: res.name }) });
    },
    onError: (error) => {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    },
  });

  const busy = createMutation.isPending || patchMutation.isPending || deleteMutation.isPending;

  const submitCreate = () => {
    const trimmed = newName.trim();
    if (trimmed === '') {
      setCreateError(t('st.modelAliases.validationNameRequired'));
      return;
    }
    if (newTargets.length === 0) {
      setCreateError(t('st.modelAliases.validationTargetsRequired'));
      return;
    }
    if (newStrategy === 'script' && newScript.trim() === '') {
      setCreateError(t('st.modelAliases.validationScriptRequired'));
      return;
    }
    setCreateError(null);
    createMutation.mutate({
      name: trimmed,
      strategy: newStrategy,
      ...(newStrategy === 'script' ? { script: newScript.trim() } : {}),
      targets: newTargets.map((model) => ({ model })),
    });
  };

  const handleMakePrimary = async (alias: ModelAliasCatalogItem, target: ModelAliasCatalogTarget) => {
    setFeedback(null);
    const previousTargets = alias.targets.map(targetToWire);
    const previousPrimaryLabel = alias.targets[0]?.display_name ?? alias.targets[0]?.model ?? alias.primary_model ?? '';
    const nextLabel = target.display_name ?? target.model;
    try {
      const updated = await patchMutation.mutateAsync({
        name: alias.name,
        patch: { primary_model: target.model, base_revision: alias.revision },
      });
      pushUndoToast({
        text: t('st.modelAliases.primaryChanged', { alias: alias.name, model: nextLabel }),
        undo: async () => {
          await client.updateModelAlias(alias.name, {
            targets: previousTargets,
            base_revision: updated.revision,
          });
          await invalidateAll();
          pushToast({
            tone: 'info',
            text: t('st.modelAliases.primaryUndone', { alias: alias.name, model: previousPrimaryLabel }),
          });
        },
      });
    } catch {
      // Handled by patchMutation.onError
    }
  };

  const handleSaveScript = async (
    alias: ModelAliasCatalogItem,
    draft: ScriptEditorDraft,
    attachToAlias: boolean,
  ): Promise<boolean> => {
    const timeoutNum = draft.timeoutMs.trim() === '' ? undefined : Number(draft.timeoutMs.trim());
    const args = parseArgsText(draft.args);
    const cwd = draft.cwd.trim() === '' ? undefined : draft.cwd.trim();
    const env = parseEnvLines(draft.env);
    let savedId: string;
    if (draft.mode === 'create') {
      const body: CreateModelRoutingScriptRequest = {
        id: draft.id.trim(),
        command: draft.command.trim(),
        ...(args !== undefined ? { args } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(timeoutNum !== undefined && Number.isFinite(timeoutNum) ? { timeout_ms: Math.round(timeoutNum) } : {}),
        ...(env !== undefined ? { env } : {}),
      };
      const entity = await client.createModelRoutingScript(body);
      savedId = entity.id;
    } else {
      const patch: PatchModelRoutingScriptRequest = {
        base_revision: draft.baseRevision,
        command: draft.command.trim(),
        args: args ?? null,
        cwd: cwd ?? null,
        timeout_ms: timeoutNum !== undefined && Number.isFinite(timeoutNum) ? Math.round(timeoutNum) : null,
        env: env ?? null,
      };
      const entity = await client.updateModelRoutingScript(draft.id, patch);
      savedId = entity.id;
    }
    if (attachToAlias) {
      await client.updateModelAlias(alias.name, {
        strategy: 'script',
        script: savedId,
        base_revision: alias.revision,
      });
    }
    await invalidateAll();
    return true;
  };

  const handleDeleteScript = async (scriptId: string) => {
    try {
      await client.deleteModelRoutingScript(scriptId);
      await invalidateAll();
    } catch (error) {
      setFeedback({ tone: 'error', text: errorText(locale, error) });
    }
  };

  const availableForCreate = useMemo(() => {
    const chosen = new Set(newTargets);
    return models.filter((item) => !chosen.has(item.id));
  }, [models, newTargets]);

  return (
    <SectionCard id="st-card-model-aliases" title={t('st.modelAliases.title')}>
      <div className="space-y-3" data-model-aliases-card>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Hint>{t('st.modelAliases.hint')}</Hint>
          <button
            type="button"
            data-model-alias-create-toggle
            disabled={busy}
            onClick={() => {
              setCreating((open) => !open);
              setCreateError(null);
            }}
            className={`${SECONDARY_BUTTON} h-7 shrink-0 px-2.5 text-[12px]`}
          >
            <span className="inline-flex items-center gap-1">
              <Icon name="plus" size={12} />
              {t('st.modelAliases.createButton')}
            </span>
          </button>
        </div>

        {creating ? (
          <div
            data-model-alias-create-form
            className="space-y-3 rounded-lg border border-hairline bg-paper/70 p-3.5"
          >
            <p className="text-[12.5px] font-medium text-ink">{t('st.modelAliases.createTitle')}</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="min-w-0">
                <span className={FORM_LABEL}>{t('st.modelAliases.createNameLabel')}</span>
                <input
                  type="text"
                  data-model-alias-create-name
                  value={newName}
                  disabled={busy}
                  placeholder={t('st.modelAliases.createNamePlaceholder')}
                  onChange={(event) => { setNewName(event.target.value); setCreateError(null); }}
                  className={`${INPUT} mt-1 h-8 font-mono text-[12.5px]`}
                />
              </label>
              <div className="min-w-0">
                <span className={FORM_LABEL}>{t('st.modelAliases.strategyLabel')}</span>
                <div className="mt-1">
                  <SettingsSegmented<ModelAliasStrategy>
                    ariaLabel={t('st.modelAliases.strategyLabel')}
                    value={newStrategy}
                    dataAttr="data-model-alias-create-strategy"
                    disabled={busy}
                    choices={[
                      { value: 'off', label: t('st.modelAliases.strategyOff') },
                      { value: 'script', label: t('st.modelAliases.strategyScript') },
                    ]}
                    onChange={(next) => { setNewStrategy(next); setCreateError(null); }}
                  />
                </div>
              </div>
            </div>

            {newStrategy === 'script' ? (
              <div className="space-y-1">
                <span className={FORM_LABEL}>{t('st.modelAliases.scriptLabel')}</span>
                <SettingsSelect<string>
                  ariaLabel={t('st.modelAliases.scriptLabel')}
                  variant="form"
                  value={newScript}
                  disabled={busy || scripts.length === 0}
                  dataAttr="data-model-alias-create-script"
                  choices={[
                    { value: '', label: t('st.modelAliases.scriptPlaceholder') },
                    ...scripts.map((script) => ({ value: script.id, label: `${script.id} (${script.command})` })),
                  ]}
                  onChange={(next) => { setNewScript(next); setCreateError(null); }}
                />
              </div>
            ) : null}

            <div className="space-y-1.5">
              <span className={FORM_LABEL}>{t('st.modelAliases.createTargetsLabel')}</span>
              {newTargets.length > 0 ? (
                <ul className="flex flex-wrap gap-1.5" data-model-alias-create-target-list>
                  {newTargets.map((modelId, idx) => {
                    const item = models.find((candidate) => candidate.id === modelId);
                    return (
                      <li
                        key={modelId}
                        className="inline-flex items-center gap-1 rounded-md border border-hairline bg-panel px-2 py-0.5 text-[12px] text-ink"
                      >
                        {idx === 0 ? (
                          <span className="text-[10.5px] text-selected-ink">{t('st.modelAliases.primaryBadge')}</span>
                        ) : null}
                        <span className="truncate">{item?.display_name ?? modelId}</span>
                        <button
                          type="button"
                          aria-label={t('st.modelAliases.removeTarget')}
                          onClick={() => { setNewTargets((cur) => cur.filter((id) => id !== modelId)); }}
                          className="ml-0.5 text-ink-faint hover:text-danger"
                        >
                          <Icon name="close" size={12} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
              <div data-model-alias-create-target-picker>
                <ModelPicker
                  models={availableForCreate}
                  value=""
                  allowCustomValue={false}
                  disabled={busy || availableForCreate.length === 0}
                  onChange={(modelId) => {
                    if (modelId === '' || newTargets.includes(modelId)) return;
                    setNewTargets((cur) => [...cur, modelId]);
                    setCreateError(null);
                  }}
                  ariaLabel={t('st.modelAliases.addTarget')}
                  searchPlaceholder={t('st.modelAliases.addTargetPlaceholder')}
                  triggerLabel={
                    <span className="inline-flex items-center gap-1 text-[12px] text-ink-soft">
                      <Icon name="plus" size={12} />
                      {t('st.modelAliases.addTarget')}
                    </span>
                  }
                  buttonClassName={`${SECONDARY_BUTTON} h-7 px-2.5 text-[12px]`}
                  hideChevron
                />
              </div>
            </div>

            {createError !== null ? (
              <p role="alert" data-model-alias-create-error className="text-[12px] text-danger">
                {createError}
              </p>
            ) : null}

            <div className="flex items-center gap-2 pt-0.5">
              <button
                type="button"
                data-model-alias-create-submit
                disabled={busy}
                onClick={submitCreate}
                className={`${PRIMARY_BUTTON} h-7 px-3 text-[12px]`}
              >
                {createMutation.isPending ? t('common.saving') : t('st.modelAliases.createAction')}
              </button>
              <button
                type="button"
                data-model-alias-create-cancel
                disabled={busy}
                onClick={() => { setCreating(false); setCreateError(null); }}
                className={`${SECONDARY_BUTTON} h-7 px-2.5 text-[12px]`}
              >
                {t('common.cancel')}
              </button>
            </div>
          </div>
        ) : null}

        {aliases.length === 0 ? (
          <p data-model-aliases-empty className="py-2 text-[12.5px] leading-5 text-ink-faint">
            {t('st.modelAliases.empty')}
          </p>
        ) : (
          <ul
            data-model-aliases-list
            className="divide-y divide-hairline rounded-lg border border-hairline bg-panel/40"
          >
            {aliases.map((alias) => {
              const expanded = expandedName === alias.name;
              const primarySummary = formatPrimarySummary(alias, providerLabel);
              const strategyText = alias.strategy === 'script' && alias.script !== undefined
                ? t('st.modelAliases.strategyScriptBadge', { script: alias.script })
                : t('st.modelAliases.strategyManual');
              return (
                <li key={alias.name} data-model-alias-row={alias.name}>
                  <button
                    type="button"
                    aria-expanded={expanded}
                    data-model-alias-toggle={alias.name}
                    onClick={() => { setExpandedName((cur) => (cur === alias.name ? null : alias.name)); }}
                    className="flex w-full items-center gap-2 px-3 py-2.5 text-left transition-colors hover:bg-ink/[0.025] focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none"
                  >
                    <DisclosureChevron open={expanded} />
                    <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                      <span className="max-w-full truncate font-mono text-[13px] font-medium text-ink" title={alias.name}>
                        {alias.name}
                      </span>
                      <span className="flex min-w-0 items-baseline gap-1.5">
                        <span aria-hidden className="shrink-0 text-[12px] text-ink-faint">→</span>
                        <span className="min-w-0 truncate text-[13px] text-ink-soft" title={primarySummary}>
                          {primarySummary}
                        </span>
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      <span className="text-[11.5px] text-ink-faint tabular-nums">
                        {tp('st.modelAliases.targetCount', alias.targets.length)}
                      </span>
                      <span
                        data-model-alias-strategy-badge={alias.strategy}
                        title={strategyText}
                        className={`max-w-[9rem] truncate rounded px-1.5 py-0.5 text-[11px] font-normal ${
                          alias.strategy === 'script'
                            ? 'bg-selected-ink/10 text-selected-ink'
                            : 'bg-ink/[0.05] text-ink-soft'
                        }`}
                      >
                        {strategyText}
                      </span>
                    </span>
                  </button>

                  {expanded ? (
                    <AliasRowDetail
                      alias={alias}
                      models={models}
                      scripts={scripts}
                      busy={busy}
                      onPatch={async (patch) => {
                        setFeedback(null);
                        await patchMutation.mutateAsync({ name: alias.name, patch });
                      }}
                      onMakePrimary={(target) => handleMakePrimary(alias, target)}
                      onDelete={() => { setDeletingName(alias.name); }}
                      onSaveScript={(draft, attach) => handleSaveScript(alias, draft, attach)}
                      onDeleteScript={handleDeleteScript}
                    />
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}

        <FeedbackLine feedback={feedback} />
        {aliasesQuery.isError ? <InlineError error={aliasesQuery.error} /> : null}
      </div>

      <ConfirmDialog
        open={deletingName !== null}
        title={t('st.modelAliases.deleteConfirmTitle', { alias: deletingName ?? '' })}
        body={t('st.modelAliases.deleteConfirmBody', { alias: deletingName ?? '' })}
        confirmLabel={t('st.modelAliases.deleteAction')}
        tone="danger"
        busy={deleteMutation.isPending}
        onCancel={() => { setDeletingName(null); }}
        onConfirm={() => {
          const name = deletingName;
          setDeletingName(null);
          if (name !== null) deleteMutation.mutate(name);
        }}
      />
    </SectionCard>
  );
}

/**
 * Lightweight "Add to alias" popover trigger rendered on concrete model rows
 * inside the Connections tab. Lets users append a concrete model to an existing
 * alias or spin up a new alias in one click.
 */
export function AddModelToAliasPopover({
  modelId,
  modelLabel,
}: {
  readonly modelId: string;
  readonly modelLabel: string;
}) {
  const { t, locale } = useI18n();
  const { client } = useConnection();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [aliasName, setAliasName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const aliasesQuery = useQuery({
    queryKey: MODEL_ALIASES_QUERY_KEY,
    queryFn: () => client.listModelAliases(),
    staleTime: 10_000,
    enabled: open && typeof client.listModelAliases === 'function',
  });
  const modelsQuery = useQuery({
    queryKey: ['models'],
    queryFn: () => client.listModels(),
    staleTime: 60_000,
    enabled: open,
  });

  const aliases = aliasesQuery.data?.items ?? modelsQuery.data?.aliases ?? EMPTY_ALIASES;

  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: MODEL_ALIASES_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: ['models'] }),
    ]);
  };

  const appendToAlias = async (alias: ModelAliasCatalogItem) => {
    if (alias.targets.some((target) => target.model === modelId)) return;
    setBusy(true);
    setError(null);
    try {
      await client.updateModelAlias(alias.name, {
        targets: [...alias.targets.map(targetToWire), { model: modelId }],
        base_revision: alias.revision,
      });
      await invalidate();
      pushToast({ tone: 'info', text: t('st.modelAliases.addedToAlias', { model: modelLabel, alias: alias.name }) });
      setOpen(false);
    } catch (error) {
      setError(errorText(locale, error));
    } finally {
      setBusy(false);
    }
  };

  const createQuickAlias = async () => {
    const trimmed = aliasName.trim();
    if (trimmed === '') {
      setError(t('st.modelAliases.validationNameRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await client.createModelAlias({
        name: trimmed,
        targets: [{ model: modelId }],
      });
      await invalidate();
      pushToast({ tone: 'info', text: t('st.modelAliases.created', { alias: trimmed }) });
      setAliasName('');
      setCreating(false);
      setOpen(false);
    } catch (error) {
      setError(errorText(locale, error));
    } finally {
      setBusy(false);
    }
  };

  if (typeof client.createModelAlias !== 'function' || typeof client.updateModelAlias !== 'function') {
    return null;
  }

  return (
    <Popover.Root
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) {
          setCreating(false);
          setAliasName('');
          setError(null);
        }
      }}
    >
      <Popover.Trigger
        type="button"
        data-add-to-alias-trigger={modelId}
        aria-label={t('st.modelAliases.addToAliasAria', { model: modelLabel })}
        title={t('st.modelAliases.addToAlias')}
        onClick={(event) => { event.stopPropagation(); }}
        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[11.5px] text-ink-faint transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:ring-2 focus-visible:ring-selected-ink/40 focus-visible:outline-none pointer-coarse:h-9"
      >
        <Icon name="plus" size={12} />
        <span className="hidden md:inline">{t('st.modelAliases.addToAlias')}</span>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={4} className="z-50">
          <Popover.Popup
            data-add-to-alias-popover={modelId}
            className={`${POPOVER_SURFACE_CLASS} w-64 p-1.5 text-[12px] text-ink outline-none`}
          >
            <p className="px-2 py-1 text-[11px] text-ink-faint">{t('st.modelAliases.addToAlias')}</p>
            {aliases.length === 0 ? (
              <p className="px-2 py-1.5 text-[12px] text-ink-faint">{t('st.modelAliases.addToAliasEmpty')}</p>
            ) : (
              <div className="max-h-48 overflow-y-auto">
                {aliases.map((alias) => {
                  const included = alias.targets.some((target) => target.model === modelId);
                  return (
                    <button
                      key={alias.name}
                      type="button"
                      data-add-to-alias-option={alias.name}
                      disabled={busy || included}
                      onClick={() => { void appendToAlias(alias); }}
                      className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-paper disabled:cursor-default disabled:opacity-65"
                    >
                      <span className="truncate font-mono text-[12px] text-ink">{alias.name}</span>
                      {included ? (
                        <span className="shrink-0 text-[11px] text-selected-ink">
                          {t('st.modelAliases.addToAliasIncluded')}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="mt-1 border-t border-hairline pt-1.5">
              {creating ? (
                <div className="space-y-1.5 px-1 pb-0.5">
                  <input
                    type="text"
                    data-add-to-alias-new-name
                    value={aliasName}
                    disabled={busy}
                    placeholder={t('st.modelAliases.addToAliasCreatePlaceholder')}
                    onChange={(event) => { setAliasName(event.target.value); setError(null); }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        void createQuickAlias();
                      }
                    }}
                    className={`${INPUT} h-7 font-mono text-[12px]`}
                  />
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      data-add-to-alias-new-submit
                      disabled={busy}
                      onClick={() => { void createQuickAlias(); }}
                      className={`${PRIMARY_BUTTON} h-6 px-2 text-[11.5px]`}
                    >
                      {t('st.modelAliases.createAction')}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => { setCreating(false); setError(null); }}
                      className={`${SECONDARY_BUTTON} h-6 px-2 text-[11.5px]`}
                    >
                      {t('common.cancel')}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  data-add-to-alias-new-toggle
                  onClick={() => { setCreating(true); setError(null); }}
                  className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[12px] text-ink-soft hover:bg-paper hover:text-ink"
                >
                  <Icon name="plus" size={12} />
                  {t('st.modelAliases.addToAliasCreate')}
                </button>
              )}
              {error !== null ? (
                <p role="alert" className="px-2 pt-1 text-[11.5px] text-danger">{error}</p>
              ) : null}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
