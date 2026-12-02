/**
 * Compact history presentation: terminal interaction facts (resolved
 * approvals/questions), terminal prompt notices, transcript markers, settled
 * subagent lifecycle entries and compact subagent cards stay INLINE in the
 * timeline at their original position, in time order.
 *
 * They are NOT folded behind a counter. The previous "N completed actions"
 * summary row replaced a pile of named facts with one number, which is the
 * aggregate pattern the reference timelines draw complaints for: it hides the
 * file that was touched and the command that ran, and it cannot be scanned.
 * A settled action is quiet instead of hidden — the activity lane's glyph
 * column keeps a long run readable without a lid on it.
 */

import { memo, useMemo, useState } from 'react';
import { Markdown } from './Markdown';
import { useFindReveal } from './timeline/findReveal';

import type { I18nKey } from '@kiki/session-core/i18n';
import type {
  ApprovalBlock,
  ApprovalResolution,
  NoticeBlock,
  QuestionBlock,
} from '@kiki/session-core/session';
import { useI18n } from '../i18n';
import {
  APPROVAL_DETAIL_WELL,
  ApprovalChangePreview,
  approvalChange,
  approvalDetail,
  approvalFile,
  externalPermissionFromDisplay,
  formatApprovalJson,
  hasApprovalInspectableDetails,
  planReviewFromDisplay,
} from './approvalDisplay';
import { reviewerLabel, reviewerTooltip } from './approvalReviewer';
import { splitPath } from './PathText';
import { RelativeTime } from './RelativeTime';
import { Icon, type IconName } from './icons';
import { ActivityRow, type ActivityTone } from './timeline/ActivityRow';

/** Marker notices (goal/plan/interruption …) are the neutral, transcript-owned ones. */
export function isMarkerNotice(block: NoticeBlock): boolean {
  return block.tone === 'neutral' && block.id.startsWith('agent-marker-');
}

export function isInterruptionNotice(block: NoticeBlock): boolean {
  return (
    block.id.includes('interruption') ||
    block.i18n?.key === 'transcript.marker.interruption'
  );
}

export function isAbortedPromptNotice(block: NoticeBlock): boolean {
  return block.tone === 'neutral' && block.id.startsWith('notice-aborted-');
}

export function isFailedPromptNotice(block: NoticeBlock): boolean {
  return block.tone === 'danger' && block.id.startsWith('notice-failed-');
}

export function isTerminalPromptNotice(block: NoticeBlock): boolean {
  return isAbortedPromptNotice(block) || isFailedPromptNotice(block);
}

/**
 * Locate a subagent card in the mounted timeline and scroll it into view.
 * Returns false when the card is not mounted — it sits outside the virtual
 * window, and the caller's bounded retry policy applies while the list
 * scrolls. Nothing has to be unfolded first: settled entries render in place,
 * so a mounted row is always a visible row.
 */
export function revealSubagentCard(agentId: string): boolean {
  // Attribute-value comparison instead of a CSS.escape'd selector: jsdom (and
  // older engines) lack CSS.escape, and the mounted card set is small.
  const target = [...document.querySelectorAll('[data-subagent-id]')].find(
    (el) => el.getAttribute('data-subagent-id') === agentId,
  );
  if (target === undefined) return false;
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  return true;
}

const RESOLUTION_KEY: Record<ApprovalResolution['decision'], I18nKey> = {
  approved: 'ia.resolution.approved',
  rejected: 'ia.resolution.rejected',
  cancelled: 'ia.resolution.cancelled',
  expired: 'ia.resolution.expired',
  resolved_elsewhere: 'ia.resolution.resolvedElsewhere',
};

const ApprovalHistoryDetails = memo(function ApprovalHistoryDetails({
  node,
}: {
  readonly node: ApprovalBlock;
}) {
  const { t } = useI18n();
  const display = node.request.tool_input_display;
  const planReview = planReviewFromDisplay(display);
  const external = planReview === undefined ? externalPermissionFromDisplay(display) : undefined;
  const file = planReview === undefined && external === undefined ? approvalFile(display) : undefined;
  const filePath = file === undefined ? undefined : splitPath(file.path);
  const change = useMemo(
    () => (planReview === undefined && external === undefined ? approvalChange(display) : undefined),
    [display, external, planReview],
  );
  const detail = planReview === undefined && external === undefined ? approvalDetail(node, t) : undefined;
  const ssh = node.request.ssh;
  const approvalRule = node.request.approval_rule?.trim() || undefined;
  const reviewer = node.resolution?.reviewer;
  const reviewerReason = reviewer?.reason.trim() || undefined;
  const feedback = node.resolution?.feedback?.trim() || undefined;
  const selectedLabel = node.resolution?.selectedLabel?.trim() || undefined;

  return (
    <div data-approval-details className="space-y-2.5 py-2 pl-[26px] pr-2 text-[13px]">
      {reviewer !== undefined ? (
        <div data-approval-reviewer className="space-y-0.5 text-[12px]">
          <p className="text-ink-faint">{reviewerTooltip(reviewer, t)}</p>
          {reviewerReason !== undefined ? (
            <p className="whitespace-pre-wrap break-words text-ink-soft">{reviewerReason}</p>
          ) : null}
        </div>
      ) : null}
      {selectedLabel !== undefined ? (
        <p data-approval-selected-label className="text-[12px] text-ink-soft">
          <span className="text-ink-faint">{t('ia.plan.choose')}: </span>
          <span className="text-ink">{selectedLabel}</span>
        </p>
      ) : null}
      {feedback !== undefined ? (
        <p data-approval-feedback className="whitespace-pre-wrap break-words text-[13px] text-ink">
          {feedback}
        </p>
      ) : null}
      {filePath !== undefined ? (
        <p data-approval-path className="font-mono text-[12px] break-all text-ink">
          <span className="text-ink-faint">{filePath.dir}</span>
          <span>{filePath.name}</span>
        </p>
      ) : null}
      {change !== undefined ? <ApprovalChangePreview change={change} /> : null}
      {detail !== undefined ? (
        <pre
          aria-label={detail.label}
          title={detail.label}
          className={APPROVAL_DETAIL_WELL.replace(/^mt-2\s*/, '')}
        >
          {detail.label === t('ia.detail.command') ? (
            <span className="text-ink-faint select-none">$ </span>
          ) : null}
          {detail.text}
        </pre>
      ) : null}
      {planReview !== undefined ? (
        <div className="space-y-1">
          {planReview.path !== undefined ? (
            <p className="font-mono text-[11.5px] break-all text-ink-faint">{planReview.path}</p>
          ) : null}
          <div
            data-approval-plan
            className="max-h-64 overflow-y-auto rounded-md bg-ink/[0.03] px-3 py-2 text-[13px] leading-relaxed text-ink"
          >
            <Markdown text={planReview.plan} mode="static" />
          </div>
        </div>
      ) : null}
      {external?.ok === true ? (
        <div className="space-y-1">
          <p className="text-[13px] text-ink-soft">{external.display.summary}</p>
          {external.display.detail !== undefined ? (
            <pre className={APPROVAL_DETAIL_WELL.replace(/^mt-2\s*/, '')}>
              {typeof external.display.detail === 'string'
                ? external.display.detail
                : formatApprovalJson(external.display.detail)}
            </pre>
          ) : null}
        </div>
      ) : null}
      {ssh !== undefined ? (
        <div data-approval-ssh className="space-y-0.5 font-mono text-[12px] text-ink-soft">
          <p className="break-all text-ink">{`${ssh.user}@${ssh.hostname}:${ssh.port}`}</p>
          {ssh.proxyJump !== undefined ? (
            <p className="break-all text-ink-faint">{t('ia.ssh.via')} {ssh.proxyJump}</p>
          ) : null}
          {ssh.proxyCommand !== undefined ? (
            <p className="break-all text-ink-faint">{t('ia.ssh.proxyCommand')}: {ssh.proxyCommand}</p>
          ) : null}
          {ssh.fingerprint !== undefined ? (
            <p className="break-all text-ink-faint">
              {ssh.algorithm !== undefined ? `${ssh.algorithm} ` : ''}{ssh.fingerprint}
            </p>
          ) : null}
        </div>
      ) : null}
      {approvalRule !== undefined ? (
        <p data-approval-rule className="font-mono text-[11.5px] break-all text-ink-faint">
          {approvalRule}
        </p>
      ) : null}
    </div>
  );
});

/**
 * A settled approval or question as one activity line: the decision is the
 * LABEL (what happened), the tool and action are the detail, and the time
 * lands in the shared meta column. Pending counterparts keep their full
 * interactive card — this is the record it leaves behind.
 */
export const HistoryLine = memo(function HistoryLine({
  node,
  originName,
}: {
  node: ApprovalBlock | QuestionBlock;
  originName?: string;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const expandable = node.kind === 'question' || hasApprovalInspectableDetails(node);
  useFindReveal(node.id, expanded, setExpanded);
  // The icon names the KIND of record (a decision gate, a question asked);
  // the label already states the outcome, so the picture never doubles as
  // a success tick. Only a refusal tints the line.
  let icon: IconName;
  let tone: ActivityTone;
  let text: string;
  let stateLabel: string;
  let stateTitle: string | undefined;
  let at: string | undefined;
  if (node.kind === 'approval') {
    const resolution = node.resolution;
    if (resolution === undefined) return null;
    const negative = resolution.decision === 'rejected' || resolution.decision === 'cancelled';
    icon = 'gate';
    tone = negative ? 'danger' : 'plain';
    text = `${node.request.tool_name} · ${node.request.action}`;
    stateLabel = t(RESOLUTION_KEY[resolution.decision]);
    if (resolution.reviewer !== undefined) {
      stateLabel = reviewerLabel(resolution.decision, resolution.reviewer, t, stateLabel);
      stateTitle = reviewerTooltip(resolution.reviewer, t);
    }
    at = resolution.resolvedAt;
  } else {
    const outcome = node.outcome;
    if (outcome === undefined) return null;
    icon = 'ask';
    tone = 'plain';
    const firstQuestion = node.request.questions[0];
    const qText = firstQuestion?.question ?? '';
    const answerValues =
      outcome.kind === 'answered' && outcome.answers !== undefined
        ? node.request.questions
            .map((item) => outcome.answers?.[item.id])
            .filter((val): val is string => val !== undefined && val.trim() !== '')
        : [];
    const inlineAnswer =
      answerValues.length > 0
        ? answerValues.join(', ')
        : outcome.kind === 'answered' && outcome.answers !== undefined
          ? Object.values(outcome.answers).filter((val) => val.trim() !== '').join(', ')
          : '';
    text = inlineAnswer !== '' ? `${qText} · ${inlineAnswer}` : qText;
    stateLabel = t(`ia.question.${outcome.kind}` as I18nKey);
    if (outcome.kind === 'cancelled' && ['no_consumer', 'turn_ended', 'agent_closed', 'aborted'].includes(outcome.reason ?? '')) {
      stateTitle = t(`ia.question.cancelled.${outcome.reason}` as I18nKey);
    }
    at = outcome.kind === 'expired' ? undefined : outcome.at;
  }
  return (
    <ActivityRow
      attrs={{
        'data-history-line': true,
        'data-approval-history': node.kind === 'approval' ? node.resolution?.decision : undefined,
        'data-question-history': node.kind === 'question' ? node.outcome?.kind : undefined,
      }}
      glyph={<Icon name={icon} />}
      tone={tone}
      label={stateLabel}
      title={stateTitle}
      detail={<span title={text}>{originName === undefined ? text : `${originName} · ${text}`}</span>}
      meta={at === undefined ? undefined : <RelativeTime at={at} />}
      layout={node.kind === 'question' ? 'question' : undefined}
      expanded={expandable ? expanded : undefined}
      onToggle={expandable ? () => { setExpanded((value) => !value); } : undefined}
    >
      {node.kind === 'approval' && expandable && expanded ? (
        <ApprovalHistoryDetails node={node} />
      ) : node.kind === 'question' && expanded ? (
        <div data-question-details className="space-y-4 py-2 pl-[26px] pr-2 text-[13px]">
          {stateTitle === undefined ? null : <p className="text-ink-soft">{stateTitle}</p>}
          {node.request.questions.map((item) => {
            const answer = node.outcome?.kind === 'answered' ? node.outcome.answers?.[item.id] : undefined;
            return (
              <div key={item.id} className="min-w-0 space-y-1">
                {item.header === undefined ? null : <p className="text-[12px] text-ink-faint">{item.header}</p>}
                <p className="break-words font-normal text-ink-soft">{item.question}</p>
                {item.body === undefined ? null : <div className="text-ink-soft"><Markdown text={item.body} /></div>}
                {node.outcome?.kind === 'answered' ? (
                  <p data-question-answer className={`whitespace-pre-wrap break-words ${answer === undefined ? 'text-ink-faint' : 'text-ink'}`}>
                    {answer ?? t('ia.question.answerUnavailable')}
                  </p>
                ) : (
                  <ul className="space-y-1 text-ink-faint">
                    {item.options.map((option) => <li key={option.id} className="break-words">{option.label}</li>)}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      ) : undefined}
    </ActivityRow>
  );
});

/* The folded "N completed actions" run is retired; settled entries render in
   place. Kept intentionally absent rather than hidden behind a preference:
   two ways to read the same history is worse than one good one. */
