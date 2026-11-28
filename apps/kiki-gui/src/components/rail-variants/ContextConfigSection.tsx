/**
 * First-screen context & compaction controls inside the Right Inspector `Config`
 * tab, directly reusing `useAutoCompact`, `useContextStrategy`, and
 * `ContextRebuildControl` without duplicating server policy logic.
 */

import { memo, useContext, useEffect, useId, useRef, useState } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import { compactReceiptOutcome, sessionActionErrorText } from '@kiki/session-core/commands';

import { useI18n } from '../../i18n';
import {
  autoCompactBounds,
  clampCompactTokens,
  compactInputTokens,
  compactPercentLabel,
  compactPresetsFor,
  formatCompactTokens,
  parseCompactInput,
  type AutoCompactSource,
} from '../../lib/autoCompact';
import { isImeKeyEvent } from '../../lib/shortcuts';
import { pushToast } from '../../lib/toasts';
import { useOptionalConnection } from '../../state/connection';
import { ContextRebuildControl } from '../agent-panel/ContextRebuildControl';
import { INSPECTOR_HEAD } from '../agent-panel/InspectorSection';
import { LAYER_KEY } from '../ContextCompactSection';
import { Icon, Spinner } from '../icons';
import { useAutoCompact } from '../useAutoCompact';
import { useContextStrategy, type ContextStrategy } from '../useContextStrategy';
import { FOCUS_RING } from './shell';

const RAIL_STRATEGIES: readonly ContextStrategy[] = ['auto', 'summarize', 'fresh'];

const RAIL_STRATEGY_LABEL = {
  auto: 'rail.config.strategy.auto',
  summarize: 'rail.config.strategy.summarize',
  fresh: 'rail.config.strategy.fresh',
} as const satisfies Record<ContextStrategy, 'rail.config.strategy.auto' | 'rail.config.strategy.summarize' | 'rail.config.strategy.fresh'>;

const STRATEGY_HINT_KEY = {
  auto: 'context.strategy.hint.auto',
  summarize: 'context.strategy.hint.summarize',
  fresh: 'context.strategy.hint.fresh',
} as const satisfies Record<ContextStrategy, 'context.strategy.hint.auto' | 'context.strategy.hint.summarize' | 'context.strategy.hint.fresh'>;

const STRATEGY_SOURCE_KEY = {
  session: 'context.strategy.source.session',
  model: 'context.strategy.source.model',
  global: 'context.strategy.source.global',
  default: 'context.strategy.source.default',
  subagent: 'context.strategy.source.subagent',
  executor: 'context.strategy.source.executor',
  profile: 'context.strategy.source.profileUnnamed',
} as const;

function AutoCompactRailControl({
  sessionId,
  agentId,
  modelId,
  profileName,
  refreshKey,
}: {
  readonly sessionId: string;
  readonly agentId: string;
  readonly modelId?: string;
  readonly profileName?: string;
  readonly refreshKey?: string;
}) {
  const { t } = useI18n();
  const inputId = useId();
  const handle = useAutoCompact({ sessionId, agentId, refreshKey });
  const status = handle?.status;
  const [text, setText] = useState('');
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ readonly tone: 'info' | 'error'; readonly text: string } | null>(null);
  const targetKey = `${sessionId}\0${agentId}`;
  const activeTargetRef = useRef(targetKey);
  activeTargetRef.current = targetKey;

  useEffect(() => {
    if (status !== undefined && !editing) {
      setText(formatCompactTokens(status.tokens));
    }
  }, [editing, status?.tokens]);

  useEffect(() => {
    setNote(null);
    setEditing(false);
    setBusy(false);
  }, [sessionId, agentId]);

  if (handle === undefined || handle.unavailable || status === undefined) return null;

  const usable = status.effectiveMaxContextTokens;
  const bounds = autoCompactBounds(status);
  const presets = bounds.locked ? [] : compactPresetsFor(usable, bounds.ceil, bounds.floor);
  const onSession = status.source === 'session';
  const percentText = compactPercentLabel(status.tokens, usable);
  const trimmedProfile = (profileName ?? '').trim();
  const source = status.source as AutoCompactSource;
  const layerText =
    source === 'profile' && trimmedProfile === ''
      ? t('context.strategy.source.profileUnnamed')
      : t(LAYER_KEY[source], { model: modelId ?? '', profile: trimmedProfile });

  const commit = async (tokens: number | null, clamped?: 'ceil' | 'floor') => {
    if (busy) return;
    if (tokens !== null && tokens === status.tokens && onSession) return;
    const flightTarget = targetKey;
    setBusy(true);
    setNote(null);
    try {
      const result = await handle.write({ tokens });
      if (activeTargetRef.current !== flightTarget) return;
      if (clamped !== undefined) {
        setNote({
          tone: 'info',
          text: t(clamped === 'ceil' ? 'context.compact.clampedCeil' : 'context.compact.clampedFloor', {
            tokens: formatCompactTokens(result.effective.tokens),
          }),
        });
      }
    } catch {
      if (activeTargetRef.current !== flightTarget) return;
      setNote({ tone: 'error', text: t('context.compact.saveFailed') });
    } finally {
      if (activeTargetRef.current === flightTarget) setBusy(false);
    }
  };

  const commitText = () => {
    setEditing(false);
    const parsed = parseCompactInput(text);
    const tokens = compactInputTokens(parsed, usable);
    if (tokens === null) {
      setNote({ tone: 'error', text: t('context.compact.inputInvalid') });
      setText(formatCompactTokens(status.tokens));
      return;
    }
    const clamped = clampCompactTokens(tokens, bounds);
    setText(formatCompactTokens(clamped.tokens));
    void commit(clamped.tokens, clamped.clamped);
  };

  return (
    <div data-rail-auto-compact="" data-compact-source={status.source} className="space-y-1.5 py-0.5">
      <div className="flex items-center justify-between gap-2">
        <span className="shrink-0 text-[13px] font-normal text-ink">
          {t('rail.config.autoCompact.point')}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] font-normal text-ink-faint tabular-nums">
          <span data-rail-auto-compact-value="" className="truncate">
            {formatCompactTokens(status.tokens)}
            {percentText !== '' ? ` · ${percentText}` : ''}
            {' · '}
            {layerText}
          </span>
          {onSession ? (
            <button
              type="button"
              data-rail-auto-compact-reset=""
              disabled={busy}
              onClick={() => { void commit(null); }}
              className={`shrink-0 cursor-pointer rounded px-1 py-0.5 text-[11.5px] font-normal text-ink-soft transition-colors hover:bg-ink/[0.04] hover:text-ink disabled:cursor-default disabled:opacity-50 ${FOCUS_RING}`}
            >
              {t('rail.config.autoCompact.reset')}
            </button>
          ) : null}
        </span>
      </div>

      {bounds.locked ? (
        <p className="text-[11.5px] leading-4 text-ink-faint">{t('context.compact.locked')}</p>
      ) : (
        <div className="flex items-center gap-1.5">
          {presets.length > 0 ? (
            <div className="flex min-w-0 flex-1 items-center gap-1">
              {presets.map((preset) => {
                const active = preset === status.tokens;
                return (
                  <button
                    key={preset}
                    type="button"
                    data-rail-auto-compact-preset={String(preset)}
                    aria-pressed={active}
                    disabled={busy}
                    title={compactPercentLabel(preset, usable)}
                    onClick={() => { void commit(preset); }}
                    className={`h-6 flex-1 cursor-pointer truncate rounded-[5px] px-1.5 font-mono text-[11.5px] leading-none font-normal tabular-nums transition-colors disabled:cursor-default disabled:opacity-60 ${FOCUS_RING} ${
                      active
                        ? 'bg-paper text-ink shadow-[0_1px_2px_rgba(0,0,0,0.06)] ring-1 ring-hairline-strong'
                        : 'bg-ink/[0.04] text-ink-faint hover:text-ink'
                    }`}
                  >
                    {formatCompactTokens(preset)}
                  </button>
                );
              })}
            </div>
          ) : (
            <span className="flex-1" />
          )}
          <label htmlFor={inputId} className="sr-only">{t('context.compact.inputLabel')}</label>
          <input
            id={inputId}
            type="text"
            data-rail-auto-compact-input=""
            inputMode="decimal"
            spellCheck={false}
            autoComplete="off"
            value={editing ? text : formatCompactTokens(status.tokens)}
            disabled={busy}
            title={t('context.compact.inputHint', { percent: percentText })}
            onFocus={(event) => {
              setEditing(true);
              setText(formatCompactTokens(status.tokens));
              event.currentTarget.select();
            }}
            onChange={(event) => { setText(event.target.value); }}
            onBlur={() => { if (editing) commitText(); }}
            onKeyDown={(event) => {
              if (isImeKeyEvent(event)) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                commitText();
              } else if (event.key === 'Escape') {
                event.stopPropagation();
                setEditing(false);
                setText(formatCompactTokens(status.tokens));
                event.currentTarget.blur();
              }
            }}
            className="h-6 w-[68px] shrink-0 rounded-md border border-hairline bg-paper px-1.5 text-right font-mono text-[11.5px] font-normal text-ink tabular-nums outline-none transition-colors focus:border-accent disabled:text-ink-faint"
          />
        </div>
      )}

      {note !== null ? (
        <p
          role={note.tone === 'error' ? 'alert' : 'status'}
          data-rail-auto-compact-note={note.tone}
          className={`text-[11px] leading-[15px] ${note.tone === 'error' ? 'text-danger' : 'text-ink-faint'}`}
        >
          {note.text}
        </p>
      ) : null}
    </div>
  );
}

function ContextStrategyRailControl({
  sessionId,
  agentId,
  profileName,
  busy,
}: {
  readonly sessionId: string;
  readonly agentId: string;
  readonly profileName?: string;
  readonly busy: boolean;
}) {
  const { t, locale } = useI18n();
  const labelId = useId();
  const connection = useOptionalConnection();
  const handle = useContextStrategy({ sessionId, agentId });
  const status = handle?.status;
  const [saving, setSaving] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const targetKey = `${sessionId}\0${agentId}`;
  const activeTargetRef = useRef(targetKey);
  activeTargetRef.current = targetKey;

  useEffect(() => {
    setErrorMsg(null);
    setSaving(false);
    setCompacting(false);
  }, [sessionId, agentId]);

  if (handle === undefined || status === undefined) return null;

  const locked = status.source === 'executor';
  const readOnly = locked || !handle.writable;
  const onSession = status.source === 'session';
  const canCompactNow =
    !readOnly &&
    connection !== null &&
    typeof connection.client?.compactSession === 'function';
  const trimmedProfile = (profileName ?? '').trim();
  const strategySourceLabel =
    status.source === 'profile' && trimmedProfile !== ''
      ? t('context.strategy.source.profile', { profile: trimmedProfile })
      : t(STRATEGY_SOURCE_KEY[status.source]);

  const pick = (next: ContextStrategy | null) => {
    if (readOnly || saving) return;
    if (next !== null && next === status.strategy && onSession) return;
    const flightTarget = targetKey;
    setSaving(true);
    setErrorMsg(null);
    void handle
      .write(next)
      .catch(() => {
        if (activeTargetRef.current !== flightTarget) return;
        setErrorMsg(t('context.strategy.saveFailed'));
      })
      .finally(() => {
        if (activeTargetRef.current === flightTarget) setSaving(false);
      });
  };

  const triggerCompactNow = () => {
    if (!canCompactNow || busy || compacting) return;
    const flightTarget = targetKey;
    setCompacting(true);
    setErrorMsg(null);
    void handle
      .compact()
      .then((receipt) => {
        const outcome = compactReceiptOutcome(receipt ?? {});
        if (outcome === 'duplicate') {
          pushToast({ tone: 'info', text: t('context.compaction.manual.duplicate') });
        } else {
          pushToast({ tone: 'success', text: t('action.compactRequestedSession') });
        }
      })
      .catch((error: unknown) => {
        pushToast({ tone: 'error', text: t('action.compactFailed', { detail: sessionActionErrorText(locale, error) }) });
      })
      .finally(() => {
        if (activeTargetRef.current === flightTarget) setCompacting(false);
      });
  };

  return (
    <div
      data-rail-context-strategy=""
      data-strategy={status.strategy}
      data-strategy-source={status.source}
      className="space-y-1.5 py-0.5"
    >
      <div className="flex items-center justify-between gap-2">
        <span id={labelId} className="shrink-0 text-[13px] font-normal text-ink">
          {t('rail.config.strategyLabel')}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] font-normal text-ink-faint">
          <span data-rail-strategy-source="" className="truncate">{strategySourceLabel}</span>
          {onSession && !readOnly ? (
            <button
              type="button"
              data-rail-strategy-reset=""
              disabled={saving}
              onClick={() => { pick(null); }}
              className={`shrink-0 cursor-pointer rounded px-1 py-0.5 text-[11.5px] font-normal text-ink-soft transition-colors hover:bg-ink/[0.04] hover:text-ink disabled:cursor-default disabled:opacity-50 ${FOCUS_RING}`}
            >
              {t('rail.config.autoCompact.reset')}
            </button>
          ) : null}
        </span>
      </div>

      <div className="flex items-center gap-1.5">
        <div
          role="radiogroup"
          aria-labelledby={labelId}
          aria-disabled={readOnly || undefined}
          className="grid min-w-0 flex-1 grid-cols-3 gap-0.5 rounded-md bg-ink/[0.04] p-0.5"
        >
          {RAIL_STRATEGIES.map((strategy) => {
            const checked = status.strategy === strategy;
            return (
              <button
                key={strategy}
                type="button"
                role="radio"
                aria-checked={checked}
                data-rail-strategy-option={strategy}
                title={t(STRATEGY_HINT_KEY[strategy])}
                disabled={readOnly || saving}
                onClick={() => { pick(strategy); }}
                className={`h-6 cursor-pointer truncate rounded-[5px] px-1.5 text-[11.5px] leading-none font-normal transition-colors disabled:cursor-default disabled:opacity-60 ${FOCUS_RING} ${
                  checked
                    ? 'bg-paper text-ink shadow-[0_1px_2px_rgba(0,0,0,0.06)]'
                    : 'text-ink-faint hover:text-ink'
                }`}
              >
                {t(RAIL_STRATEGY_LABEL[strategy])}
              </button>
            );
          })}
        </div>

        {canCompactNow ? (
          <button
            type="button"
            data-rail-compact-now=""
            disabled={busy || compacting}
            onClick={triggerCompactNow}
            className={`inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-hairline px-2 text-[11.5px] font-normal text-ink-soft transition-colors hover:bg-ink/[0.04] hover:text-ink disabled:cursor-default disabled:opacity-50 ${FOCUS_RING}`}
          >
            {compacting ? <Spinner size={12} label={t('rail.config.compacting')} /> : <Icon name="refresh" size={12} />}
            <span>{t(compacting ? 'rail.config.compacting' : 'rail.config.compactNow')}</span>
          </button>
        ) : null}
      </div>

      {readOnly ? (
        <p className="text-[11.5px] leading-4 text-ink-faint">
          {t(locked ? 'context.strategy.executorLocked' : 'context.strategy.subagentReadOnly')}
        </p>
      ) : errorMsg !== null ? (
        <p role="alert" className="text-[11px] leading-[15px] text-danger">
          {errorMsg}
        </p>
      ) : null}
    </div>
  );
}

export interface ContextConfigSectionProps {
  readonly sessionId: string;
  readonly agentId: string;
  readonly modelId?: string;
  readonly profileName?: string;
  readonly maxContextTokens?: number;
  readonly busy: boolean;
}

export const ContextConfigSection = memo(function ContextConfigSection({
  sessionId,
  agentId,
  modelId,
  profileName,
  maxContextTokens,
  busy,
}: ContextConfigSectionProps) {
  const { t } = useI18n();
  const connection = useOptionalConnection();
  const queryClient = useContext(QueryClientContext);

  if (connection === null || queryClient === undefined || !sessionId || sessionId.trim() === '') {
    return null;
  }

  const hasAutoCompact = typeof connection.client?.getAutoCompact === 'function';
  const hasStrategy = typeof connection.client?.getContextStrategy === 'function';
  const hasRebuild =
    connection.klient !== undefined &&
    typeof (connection.klient as { session?: unknown }).session === 'function';

  if (!hasAutoCompact && !hasStrategy && !hasRebuild) return null;

  const refreshKey = `${modelId ?? ''}:${maxContextTokens ?? ''}`;

  return (
    <section
      data-rail-context-settings=""
      className="border-t border-hairline py-3 [&:not(:has([data-rail-auto-compact],[data-rail-context-strategy],[data-context-rebuild]))]:hidden"
    >
      <header className="flex h-7 min-w-0 items-center">
        <h3 className={INSPECTOR_HEAD}>{t('rail.config.contextTitle')}</h3>
      </header>
      <div className="mt-0.5 space-y-1.5">
        {hasAutoCompact ? (
          <AutoCompactRailControl
            sessionId={sessionId}
            agentId={agentId}
            modelId={modelId}
            profileName={profileName}
            refreshKey={refreshKey}
          />
        ) : null}
        {hasStrategy ? (
          <ContextStrategyRailControl
            sessionId={sessionId}
            agentId={agentId}
            profileName={profileName}
            busy={busy}
          />
        ) : null}
        {hasRebuild ? (
          <ContextRebuildControl sessionId={sessionId} agentId={agentId} embedded />
        ) : null}
      </div>
    </section>
  );
});
