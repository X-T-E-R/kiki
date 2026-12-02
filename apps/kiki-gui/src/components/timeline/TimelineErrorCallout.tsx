import { memo, useId, useMemo, useState, type ReactNode } from 'react';

import { useI18n } from '../../i18n';
import {
  buildDiagnosticClipboardText,
  decodeFullDiagnostic,
  DIAGNOSTIC_CATEGORY_TITLE_KEY,
  isMeaningfulUserErrorCode,
  resolveDistinctErrorBody,
} from '../agent-panel/failureText';
import { DisclosureChevron } from '../icons';
import { RelativeTime } from '../RelativeTime';
import { CopyButton } from './ContentCopyButton';

export interface TimelineErrorAction {
  readonly id: string;
  readonly label: string;
  readonly onClick: () => void;
  readonly primary?: boolean;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly title?: string;
  readonly dataAttr?: string;
  readonly attrs?: Record<string, string | undefined>;
  readonly navigation?: boolean;
  readonly keepWhenSuperseded?: boolean;
  readonly confirmMessage?: string;
  readonly confirmLabel?: string;
}

export interface TimelineErrorCalloutProps {
  readonly incidentId: string;
  readonly severity?: 'error' | 'warn';
  readonly title?: string;
  readonly message?: string;
  readonly errorDetails?: string;
  readonly createdAt?: string;
  readonly superseded?: boolean;
  readonly announce?: boolean;
  readonly prepareCopy?: (signal: AbortSignal) => Promise<string>;
  readonly actions?: readonly TimelineErrorAction[];
  readonly extraMeta?: ReactNode;
  readonly attrs?: Record<string, string | number | boolean | undefined>;
  readonly defaultRawOpen?: boolean;
  readonly rawOpen?: boolean;
  readonly onToggleRawOpen?: () => void;
  readonly className?: string;
}

const QUIET_COPY_BTN =
  '!min-h-6 !border-transparent !bg-transparent !px-1.5 !text-ink-faint hover:!border-transparent hover:!bg-ink/[0.05] hover:!text-ink';

const ACTION_BASE =
  'inline-flex min-h-7 min-w-7 cursor-pointer items-center justify-center gap-1 rounded-[6px] px-2.5 text-[13px] leading-[20px] font-normal transition-colors duration-[var(--kiki-motion-quick)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink disabled:cursor-default disabled:opacity-55 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-3';

const ACTION_PRIMARY =
  `${ACTION_BASE} border border-hairline-strong bg-ink/[0.06] text-ink hover:bg-ink/[0.11]`;

const ACTION_SECONDARY =
  `${ACTION_BASE} border border-hairline bg-paper text-ink-soft hover:border-hairline-strong hover:bg-ink/[0.04] hover:text-ink`;

const DISCLOSE_BTN =
  'inline-flex min-h-7 min-w-7 cursor-pointer items-center gap-1 rounded-[6px] px-2 text-[12px] leading-[16px] font-normal text-ink-soft transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.04] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink pointer-coarse:min-h-11 pointer-coarse:min-w-11';

const QUIET_INLINE_ACTION =
  'inline-flex min-h-6 min-w-6 cursor-pointer items-center gap-1 rounded-[6px] px-1.5 text-[12px] leading-[16px] font-normal text-ink-faint transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink disabled:cursor-default disabled:opacity-55 pointer-coarse:min-h-11 pointer-coarse:min-w-11';

function firstLinePreview(value: string): string {
  return value.replaceAll(/\s+/g, ' ').trim();
}

export const TimelineErrorCallout = memo(function TimelineErrorCallout({
  incidentId,
  severity = 'error',
  title,
  message,
  errorDetails,
  createdAt,
  superseded = false,
  announce = false,
  prepareCopy,
  actions = [],
  extraMeta,
  attrs,
  defaultRawOpen = false,
  rawOpen: controlledRawOpen,
  onToggleRawOpen,
  className = '',
}: TimelineErrorCalloutProps) {
  const { t, time } = useI18n();
  const [expandedSuperseded, setExpandedSuperseded] = useState(false);
  const [localRawOpen, setLocalRawOpen] = useState(defaultRawOpen);
  const [confirmActionId, setConfirmActionId] = useState<string | null>(null);
  const rawPanelId = useId();
  const bodyPanelId = useId();

  const rawOpen = controlledRawOpen ?? localRawOpen;
  const toggleRaw = onToggleRawOpen ?? (() => { setLocalRawOpen((value) => !value); });

  const diagnostic = useMemo(
    () => decodeFullDiagnostic(message, errorDetails),
    [message, errorDetails],
  );

  const categoryKey = DIAGNOSTIC_CATEGORY_TITLE_KEY[diagnostic.category];
  const resolvedTitle = title ?? (categoryKey !== undefined ? t(categoryKey) : t('notice.turnFailed'));
  const rawDecodedMessage = diagnostic.decodedMessage;
  const humanizedBody = useMemo(() => {
    if (diagnostic.category === 'thinking_truncated' && /^The API returned a response containing only thinking content/i.test(rawDecodedMessage)) {
      return t('transcript.error.thinkingTruncatedBody');
    }
    if (diagnostic.category === 'empty_response' && /^The API returned an empty response/i.test(rawDecodedMessage)) {
      return t('transcript.error.emptyResponseBody');
    }
    if (rawDecodedMessage.trim() === 'Turn ended') {
      return t('transcript.error.turnEndedSteerBody');
    }
    return undefined;
  }, [diagnostic.category, rawDecodedMessage, t]);

  const noReasonText = t('transcript.error.noReason');
  const displayMessage = useMemo(
    () => resolveDistinctErrorBody(humanizedBody ?? rawDecodedMessage, resolvedTitle, noReasonText),
    [humanizedBody, rawDecodedMessage, resolvedTitle, noReasonText],
  );
  const hasDistinctBody = displayMessage !== '';

  const clipboardText = useMemo(
    () => buildDiagnosticClipboardText(diagnostic, resolvedTitle),
    [diagnostic, resolvedTitle],
  );

  const visibleCode = isMeaningfulUserErrorCode(diagnostic.code) ? diagnostic.code : undefined;
  const hasMeta = visibleCode !== undefined || diagnostic.status !== undefined || diagnostic.requestId !== undefined;
  const dotColor = superseded
    ? 'bg-ink-faint/55'
    : severity === 'warn'
      ? 'bg-amber-ink/75'
      : 'bg-danger/75';

  const visibleActions = superseded
    ? actions.filter((action) => action.navigation === true || action.keepWhenSuperseded === true)
    : actions;
  const confirmAction = confirmActionId === null ? undefined : visibleActions.find((action) => action.id === confirmActionId);
  const messageLineCount = hasDistinctBody ? displayMessage.split('\n').length : 0;
  const hasLongHeadlineBody = hasDistinctBody && (messageLineCount > 2 || displayMessage.length > 220);
  const rawDiagnosticFallback = humanizedBody !== undefined ? (diagnostic.rawEnvelope ?? rawDecodedMessage) : undefined;
  const effectiveRawText = diagnostic.rawEnvelope ?? rawDiagnosticFallback ?? (hasLongHeadlineBody ? displayMessage : undefined);
  const showRawDisclosure = effectiveRawText !== undefined && (diagnostic.hasDistinctRaw || humanizedBody !== undefined || hasLongHeadlineBody);
  const hasDiagnosticContent =
    hasDistinctBody ||
    hasMeta ||
    diagnostic.rawEnvelope !== undefined ||
    prepareCopy !== undefined;
  const canExpandSuperseded = hasDiagnosticContent || extraMeta !== undefined;
  const supersededPreview = hasDistinctBody
    ? firstLinePreview(displayMessage)
    : hasMeta
      ? [
          diagnostic.status !== undefined ? `HTTP ${diagnostic.status}` : undefined,
          visibleCode,
          diagnostic.requestId,
        ].filter((part): part is string => part !== undefined).join(' · ')
      : '';

  if (superseded && !expandedSuperseded) {
    return (
      <div
        data-timeline-error-callout={incidentId}
        data-error-severity={severity}
        data-error-category={diagnostic.category}
        data-error-superseded="true"
        className={`anim-enter group/err -ml-1.5 flex min-h-7 min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 font-sans transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.04] ${className}`.trimEnd()}
        {...attrs}
      >
        {canExpandSuperseded ? (
          <button
            type="button"
            data-error-expand
            aria-expanded={false}
            aria-controls={bodyPanelId}
            onClick={() => { setExpandedSuperseded(true); }}
            className="flex min-h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink pointer-coarse:min-h-11"
          >
            <span aria-hidden className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${dotColor}`} />
            <span data-error-title className="shrink-0 text-[13px] leading-[20px] font-normal text-ink-soft">
              {resolvedTitle}
            </span>
            {supersededPreview !== '' ? (
              <span data-error-summary className="min-w-0 flex-1 truncate text-[12.5px] leading-[20px] font-normal text-ink-faint">
                {supersededPreview}
              </span>
            ) : (
              <span className="min-w-0 flex-1" />
            )}
          </button>
        ) : (
          <div className="flex min-h-7 min-w-0 flex-1 items-center gap-2">
            <span aria-hidden className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${dotColor}`} />
            <span data-error-title className="shrink-0 text-[13px] leading-[20px] font-normal text-ink-soft">
              {resolvedTitle}
            </span>
            <span className="min-w-0 flex-1" />
          </div>
        )}
        <span className="flex shrink-0 items-center gap-1">
          {createdAt !== undefined ? (
            <span
              className={`shrink-0 px-1 font-sans text-[12px] leading-[16px] font-normal tabular-nums text-ink-faint ${visibleActions.length > 0 ? 'max-sm:hidden' : ''}`.trimEnd()}
              title={time.absoluteTime(createdAt)}
            >
              <RelativeTime at={createdAt} />
            </span>
          ) : null}
          {visibleActions.map((action) => (
            <button
              key={action.id}
              type="button"
              data-error-action={action.id}
              {...(action.dataAttr !== undefined ? { [action.dataAttr]: '' } : {})}
              {...(action.attrs ?? {})}
              disabled={action.disabled === true || action.busy === true}
              title={action.title}
              onClick={action.onClick}
              className={QUIET_INLINE_ACTION}
            >
              {action.label}
            </button>
          ))}
          {hasDiagnosticContent ? (
            <CopyButton
              text={clipboardText}
              prepare={prepareCopy}
              label={resolvedTitle}
              showLabel={false}
              className={`${QUIET_COPY_BTN} opacity-0 group-hover/err:opacity-100 group-focus-within/err:opacity-100 [@media(hover:none)]:opacity-100`}
            />
          ) : null}
          {canExpandSuperseded ? (
            <button
              type="button"
              aria-label={t('transcript.error.expand')}
              aria-expanded={false}
              aria-controls={bodyPanelId}
              onClick={() => { setExpandedSuperseded(true); }}
              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink pointer-coarse:h-11 pointer-coarse:w-11"
            >
              <DisclosureChevron open={false} />
            </button>
          ) : null}
        </span>
      </div>
    );
  }

  const renderActionButtons = (compact = false) =>
    visibleActions.map((action) => (
      <button
        key={action.id}
        type="button"
        data-error-action={action.id}
        {...(action.dataAttr !== undefined ? { [action.dataAttr]: '' } : {})}
        {...(action.attrs ?? {})}
        disabled={action.disabled === true || action.busy === true}
        aria-busy={action.busy === true ? true : undefined}
        title={action.title}
        onClick={() => {
          if (action.confirmMessage !== undefined) {
            setConfirmActionId((prev) => (prev === action.id ? null : action.id));
            return;
          }
          setConfirmActionId(null);
          action.onClick();
        }}
        className={compact
          ? (action.primary === true ? ACTION_PRIMARY : ACTION_SECONDARY)
          : (action.primary === true ? ACTION_PRIMARY : ACTION_SECONDARY)}
      >
        {action.label}
      </button>
    ));

  if (superseded && expandedSuperseded) {
    return (
      <div
        data-timeline-error-callout={incidentId}
        data-error-severity={severity}
        data-error-category={diagnostic.category}
        data-error-superseded="true"
        className={`anim-enter -ml-1.5 rounded-md px-1.5 py-0.5 font-sans ${className}`.trimEnd()}
        {...attrs}
      >
        <div className="flex min-h-7 min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <button
            type="button"
            data-error-collapse
            aria-expanded={true}
            aria-controls={bodyPanelId}
            onClick={() => { setExpandedSuperseded(false); }}
            className="flex min-h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink pointer-coarse:min-h-11"
          >
            <span aria-hidden className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${dotColor}`} />
            <span data-error-title className="min-w-0 text-[13px] leading-[20px] font-medium text-ink-soft">
              {resolvedTitle}
            </span>
            {createdAt !== undefined ? (
              <span className="shrink-0 font-sans text-[12px] leading-[16px] font-normal tabular-nums text-ink-faint" title={time.absoluteTime(createdAt)}>
                <RelativeTime at={createdAt} />
              </span>
            ) : null}
            {extraMeta !== undefined ? (
              <span className="shrink-0 font-sans text-[12px] leading-[16px] font-normal text-ink-faint">
                {extraMeta}
              </span>
            ) : null}
          </button>
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {hasDiagnosticContent ? (
              <CopyButton
                text={clipboardText}
                prepare={prepareCopy}
                label={resolvedTitle}
                showLabel
                visibleLabel={t('cb.copy')}
                className={QUIET_COPY_BTN}
              />
            ) : null}
            <button
              type="button"
              aria-label={t('transcript.error.collapse')}
              aria-expanded={true}
              aria-controls={bodyPanelId}
              onClick={() => { setExpandedSuperseded(false); }}
              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink pointer-coarse:h-11 pointer-coarse:w-11"
            >
              <DisclosureChevron open={true} />
            </button>
          </span>
        </div>

        <div id={bodyPanelId} className="mt-1 ml-[3px] space-y-1.5 border-l border-hairline pl-3 pb-1">
          {hasDistinctBody ? (
            <p
              data-error-message
              className={`select-text font-sans text-[13px] leading-[20px] font-normal whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-soft ${
                hasLongHeadlineBody && !rawOpen ? 'line-clamp-2' : ''
              }`.trimEnd()}
            >
              {displayMessage}
            </p>
          ) : null}

          {hasMeta ? (
            <div
              data-error-meta
              className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 select-text font-mono text-[12px] leading-[16px] font-normal [overflow-wrap:anywhere] text-ink-faint"
            >
              {visibleCode !== undefined ? (
                <span>{t('transcript.error.codeLabel')}: {visibleCode}</span>
              ) : null}
              {diagnostic.status !== undefined ? (
                <span>{t('transcript.error.statusLabel')}: {diagnostic.status}</span>
              ) : null}
              {diagnostic.requestId !== undefined ? (
                <span>{t('transcript.error.requestIdLabel')}: {diagnostic.requestId}</span>
              ) : null}
            </div>
          ) : null}

          {visibleActions.length > 0 || showRawDisclosure ? (
            <div data-error-actions className="flex flex-wrap items-center gap-2 pt-0.5">
              {renderActionButtons(true)}
              {showRawDisclosure ? (
                <button
                  type="button"
                  data-error-raw-toggle
                  aria-expanded={rawOpen}
                  aria-controls={rawPanelId}
                  onClick={toggleRaw}
                  className={DISCLOSE_BTN}
                >
                  <span>{rawOpen ? t('transcript.error.rawDetailsHide') : t('transcript.error.rawDetails')}</span>
                  <DisclosureChevron open={rawOpen} />
                </button>
              ) : null}
            </div>
          ) : null}

          {showRawDisclosure && rawOpen && effectiveRawText !== undefined ? (
            <pre
              id={rawPanelId}
              data-error-raw-details
              className="max-h-64 overflow-auto rounded-[4px] border border-hairline bg-panel px-2.5 py-2 select-text font-mono text-[12px] leading-[16px] font-normal whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-soft"
            >
              {effectiveRawText}
            </pre>
          ) : null}
        </div>
      </div>
    );
  }

  const hasActiveBody = hasDistinctBody || hasMeta || showRawDisclosure || confirmAction !== undefined;
  if (!hasActiveBody) {
    return (
      <div
        data-timeline-error-callout={incidentId}
        data-error-severity={severity}
        data-error-category={diagnostic.category}
        role={announce ? 'alert' : undefined}
        className={`anim-enter rounded-[10px] border border-hairline bg-surface-subtle/60 px-3.5 py-2 font-sans ${className}`.trimEnd()}
        {...attrs}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
          <span aria-hidden className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${dotColor}`} />
          <span data-error-title className="min-w-0 font-sans text-[13px] leading-[20px] font-bold text-ink">
            {resolvedTitle}
          </span>
          {createdAt !== undefined ? (
            <span className="shrink-0 font-sans text-[12px] leading-[16px] font-normal tabular-nums text-ink-faint" title={time.absoluteTime(createdAt)}>
              <RelativeTime at={createdAt} />
            </span>
          ) : null}
          {extraMeta !== undefined ? (
            <span className="shrink-0 font-sans text-[12px] leading-[16px] font-normal text-ink-faint">
              {extraMeta}
            </span>
          ) : null}
          {visibleActions.length > 0 || hasDiagnosticContent ? (
            <span data-error-actions className="ml-auto flex shrink-0 flex-wrap items-center gap-1.5">
              {renderActionButtons(true)}
              {hasDiagnosticContent ? (
                <CopyButton
                  text={clipboardText}
                  prepare={prepareCopy}
                  label={resolvedTitle}
                  showLabel
                  visibleLabel={t('cb.copy')}
                  className={QUIET_COPY_BTN}
                />
              ) : null}
            </span>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div
      data-timeline-error-callout={incidentId}
      data-error-severity={severity}
      data-error-category={diagnostic.category}
      role={announce ? 'alert' : undefined}
      className={`anim-enter rounded-[10px] border border-hairline bg-surface-subtle/60 px-3.5 py-2.5 font-sans ${className}`.trimEnd()}
      {...attrs}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span aria-hidden className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${dotColor}`} />
        <span data-error-title className="min-w-0 font-sans text-[13px] leading-[20px] font-bold text-ink">
          {resolvedTitle}
        </span>
        {createdAt !== undefined ? (
          <span className="shrink-0 font-sans text-[12px] leading-[16px] font-normal tabular-nums text-ink-faint" title={time.absoluteTime(createdAt)}>
            <RelativeTime at={createdAt} />
          </span>
        ) : null}
        {extraMeta !== undefined ? (
          <span className="shrink-0 font-sans text-[12px] leading-[16px] font-normal text-ink-faint">
            {extraMeta}
          </span>
        ) : null}
        {hasDiagnosticContent ? (
          <span className="ml-auto flex shrink-0 items-center gap-1">
            <CopyButton
              text={clipboardText}
              prepare={prepareCopy}
              label={resolvedTitle}
              showLabel
              visibleLabel={t('cb.copy')}
              className={QUIET_COPY_BTN}
            />
          </span>
        ) : null}
      </div>

      <div id={bodyPanelId} className="mt-1 space-y-1.5 pl-3.5">
        {hasDistinctBody ? (
          <p
            data-error-message
            className={`select-text font-sans text-[13px] leading-[20px] font-normal whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-soft ${
              hasLongHeadlineBody && !rawOpen ? 'line-clamp-2' : ''
            }`.trimEnd()}
          >
            {displayMessage}
          </p>
        ) : null}

        {hasMeta ? (
          <div
            data-error-meta
            className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 select-text font-mono text-[12px] leading-[16px] font-normal [overflow-wrap:anywhere] text-ink-faint"
          >
            {visibleCode !== undefined ? (
              <span>{t('transcript.error.codeLabel')}: {visibleCode}</span>
            ) : null}
            {diagnostic.status !== undefined ? (
              <span>{t('transcript.error.statusLabel')}: {diagnostic.status}</span>
            ) : null}
            {diagnostic.requestId !== undefined ? (
              <span>{t('transcript.error.requestIdLabel')}: {diagnostic.requestId}</span>
            ) : null}
          </div>
        ) : null}

        {visibleActions.length > 0 || showRawDisclosure ? (
          <div data-error-actions className="flex flex-wrap items-center gap-2 pt-0.5">
            {renderActionButtons()}
            {showRawDisclosure ? (
              <button
                type="button"
                data-error-raw-toggle
                aria-expanded={rawOpen}
                aria-controls={rawPanelId}
                onClick={toggleRaw}
                className={DISCLOSE_BTN}
              >
                <span>{rawOpen ? t('transcript.error.rawDetailsHide') : t('transcript.error.rawDetails')}</span>
                <DisclosureChevron open={rawOpen} />
              </button>
            ) : null}
          </div>
        ) : null}

        {confirmAction !== undefined && confirmAction.confirmMessage !== undefined ? (
          <div
            data-error-confirm={confirmAction.id}
            className="flex flex-wrap items-center gap-2 border-l border-amber-rule pl-2.5 text-[12px] leading-[16px] font-normal text-ink-soft"
          >
            <span>{confirmAction.confirmMessage}</span>
            <button
              type="button"
              data-error-confirm-accept={confirmAction.id}
              onClick={() => {
                setConfirmActionId(null);
                confirmAction.onClick();
              }}
              className={ACTION_PRIMARY}
            >
              {confirmAction.confirmLabel ?? confirmAction.label}
            </button>
            <button
              type="button"
              data-error-confirm-cancel
              onClick={() => { setConfirmActionId(null); }}
              className={ACTION_SECONDARY}
            >
              {t('common.cancel')}
            </button>
          </div>
        ) : null}

        {showRawDisclosure && rawOpen && effectiveRawText !== undefined ? (
          <pre
            id={rawPanelId}
            data-error-raw-details
            className="max-h-64 overflow-auto rounded-[4px] border border-hairline bg-panel px-2.5 py-2 select-text font-mono text-[12px] leading-[16px] font-normal whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-soft"
          >
            {effectiveRawText}
          </pre>
        ) : null}
      </div>
    </div>
  );
});
