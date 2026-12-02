/**
 * The timeline's grouping rows (FOLDING.md): what an agent looked at (a
 * media run) and a set of subagents still working (a subagent group). Both
 * are rows of their own; a history fold stops at them and resumes after.
 */

import { memo, useMemo, useState, type ReactNode } from 'react';

import { basenameOf, extractToolOutputMedia, toolResultMedia, type MediaRef } from '@kiki/session-core/composer/media';
import { effectiveSubagentStatus, isLiveSubagentStatus, isMediaTool, type AgentForest, type MediaRun, type SubagentBlock, type SubagentEnding, type SubagentGroup } from '@kiki/session-core/session';
import { firstSentence } from '@kiki/session-core/util';
import { useI18n } from '../../i18n';
import { resolveProfileIcon } from '../../lib/profileIcon';
import { getSubagentScaleConfig } from '../../lib/subagentScaleConfig';
import { ContentContinuation, MESSAGE_TEXT_ROOTS, TASK_SUMMARY_ROOTS } from '../ContentContinuation';
import { Icon, OutcomeMark } from '../icons';
import { MediaPart } from '../mediaParts';
import { MediaGalleryOrder } from '../mediaPreviewContext';
import { useContentContinuation, useTranscriptController, useTranscriptTarget, type ContentBodySource } from '../transcriptDetail';
import { ActivityRow } from './ActivityRow';
import { CopyButton } from './ContentCopyButton';
import { useFindReveal } from './findReveal';

/** How many thumbnails a settled strip shows before "+N". */
export const MEDIA_STRIP_MAX = 6;

interface MediaItem {
  readonly key: string;
  /** The run member (its tool block) this image came from. */
  readonly blockId: string;
  /** The image's own index inside that member, so its block keeps its order. */
  readonly index: number;
  readonly item: MediaRef;
  readonly name: string;
}

function mediaItems(run: MediaRun, agentId: string): MediaItem[] {
  return run.members.flatMap((tool) => {
    const media = toolResultMedia(tool.media, extractToolOutputMedia(tool.output)?.media, agentId, true, tool.outputPending === true);
    const argPath = (tool.args as { path?: unknown } | undefined)?.path;
    return media.flatMap((item, index) => {
      if (item.kind !== 'image' && !(item.kind === 'file' && item.detail !== undefined && isMediaTool(tool))) return [];
      const path = item.path ?? (typeof argPath === 'string' ? argPath : undefined);
      return [{
        key: `${tool.id}:${index}`,
        blockId: tool.id,
        index,
        item: path === undefined || item.path !== undefined ? item : { ...item, name: item.name ?? basenameOf(path), origin: item.origin ?? { path, trusted: true } },
        name: item.name ?? (path === undefined ? tool.name : basenameOf(path)),
      }];
    });
  });
}

/**
 * "Viewed images · 4" with the images themselves: a one-line strip of small
 * thumbnails while it is history, a preview while it is the latest thing the
 * agent did. Each image opens the shared lightbox; a read that failed keeps
 * its slot as a neutral broken mark.
 *
 * Every thumbnail hands the image gallery the place of the member that
 * produced it — the member's own index in the session's blocks, never the
 * thumbnail's position in this strip and never the run's place in the folded
 * timeline. A caller that hands over no order leaves the thumbnails to the
 * enclosing context rather than inventing one.
 */
export const MediaRunRow = memo(function MediaRunRow({ run, agentId, blockOrder }: { run: MediaRun; agentId: string; blockOrder?: ReadonlyMap<string, number> }) {
  const { t, tp } = useI18n();
  const items = mediaItems(run, agentId);
  const latest = run.latest;
  const shown = latest ? items : items.slice(0, MEDIA_STRIP_MAX);
  const more = items.length - shown.length;
  const names = items.map((entry) => entry.name).join(', ');
  const failed = run.members.some((tool) => tool.status === 'error' || tool.isError === true);
  return (
    <div data-media-run={run.members.length} data-media-run-latest={latest || undefined}>
      <ActivityRow
        glyph={<Icon name="eye" />}
        label={t('transcript.media.label')}
        detail={<span className="text-ink-faint">{tp('transcript.media.count', items.length)}</span>}
        tone={failed ? 'danger' : 'plain'}
        status={failed ? <OutcomeMark state="failed" labels={{ running: t('transcript.runningAria'), failed: t('transcript.failedAria'), stopped: t('transcript.stoppedAria'), done: t('transcript.doneAria') }} /> : undefined}
        title={names}
      />
      <ul
        aria-label={t('transcript.media.aria', { names })}
        className={`flex items-center overflow-x-auto pb-1 pl-6 [scrollbar-width:thin] ${latest ? 'gap-2 pt-1' : 'gap-1.5'}`}
      >
        {shown.map((entry) => {
          const order = blockOrder?.get(entry.blockId);
          const thumb = (
            <MediaPart
              item={entry.item}
              agentId={agentId}
              size={latest ? 'preview' : 'strip'}
              galleryIndex={entry.index}
            />
          );
          return (
            <li key={entry.key} data-media-thumb className="shrink-0" title={entry.name}>
              {order === undefined
                ? thumb
                : <MediaGalleryOrder agentId={agentId} order={order} blockId={entry.blockId}>{thumb}</MediaGalleryOrder>}
            </li>
          );
        })}
        {more > 0 ? (
          <li className="shrink-0 pl-1 text-[12px] text-ink-faint tabular-nums">{t('transcript.media.more', { count: more })}</li>
        ) : null}
      </ul>
    </div>
  );
});

function liveStatus(
  block: SubagentBlock,
  forest: AgentForest | undefined,
  childBlocks: ReadonlyMap<string, SubagentBlock> | undefined,
): string {
  const latestCard = childBlocks?.get(block.subagentId);
  const isLatestRun = latestCard === undefined || latestCard.id === block.id;
  return isLatestRun ? effectiveSubagentStatus(block, forest) : block.status;
}

function settled(status: string): boolean {
  return !isLiveSubagentStatus(status);
}

/**
 * Subagents dispatched together in a turn: "Dispatched 4 subagents · 2/4 done",
 * each agent on its own compact line beneath. Stays grouped as a calm,
 * collapsible milestone even after every member settles.
 */
export function SubagentGroupRow({
  group,
  forest,
  childBlocks,
  renderMember,
}: {
  group: SubagentGroup;
  forest: AgentForest | undefined;
  childBlocks?: ReadonlyMap<string, SubagentBlock>;
  renderMember: (member: SubagentBlock) => ReactNode;
}) {
  const { t, tp, locale } = useI18n();
  const batchLimit = getSubagentScaleConfig().inlineBatchPreviewLimit;
  const [open, setOpen] = useState(true);
  const [visibleLimit, setVisibleLimit] = useState(batchLimit);
  useFindReveal(group.id, open, setOpen);
  const total = group.members.length;
  const { done, failed, groupIcon, orderedMembers } = useMemo(() => {
    let doneCount = 0;
    let failedCount = 0;
    let sharedIcon: ReturnType<typeof resolveProfileIcon> | undefined;
    let mixedIcon = false;
    const liveOrFailed: SubagentBlock[] = [];
    const settledRest: SubagentBlock[] = [];
    for (const member of group.members) {
      const status = liveStatus(member, forest, childBlocks);
      const isSettled = settled(status);
      const latestCard = childBlocks?.get(member.subagentId);
      const isLatestRun = latestCard === undefined || latestCard.id === member.id;
      const error = isLatestRun ? (forest?.byId[member.subagentId]?.error ?? member.error) : member.error;
      const isFailed = isSettled && (status === 'failed' || status === 'lost' || (error !== undefined && error !== ''));
      if (isSettled) doneCount += 1;
      if (isFailed) failedCount += 1;
      if (!mixedIcon) {
        const icon = resolveProfileIcon({
          profile: member.label ?? member.name,
          executor: member.executorId ?? forest?.byId[member.subagentId]?.executorId,
          main: false,
          description: member.description,
        });
        if (sharedIcon === undefined) sharedIcon = icon;
        else if (sharedIcon !== icon) mixedIcon = true;
      }
      if (total > batchLimit) {
        if (!isSettled || isFailed) liveOrFailed.push(member);
        else settledRest.push(member);
      }
    }
    return {
      done: doneCount,
      failed: failedCount,
      groupIcon: !mixedIcon && sharedIcon !== undefined ? sharedIcon : 'agent' as const,
      orderedMembers: total > batchLimit ? [...liveOrFailed, ...settledRest] : group.members,
    };
  }, [group.members, forest, childBlocks, total, batchLimit]);
  const shownMembers = total > visibleLimit ? orderedMembers.slice(0, visibleLimit) : orderedMembers;
  const remaining = total - shownMembers.length;
  const allSettled = done === total;
  return (
    <ActivityRow
      attrs={{
        'data-subagent-group': total,
        'data-subagent-group-done': done,
        'data-subagent-group-settled': allSettled || undefined,
      }}
      glyph={<Icon name={groupIcon} />}
      label={tp('transcript.agents.dispatched', total)}
      detail={
        <span className="text-ink-faint tabular-nums">
          {t('transcript.agents.progress', { done, total })}
          {allSettled && failed > 0 ? (
            <span data-subagent-group-failed className="text-danger"> · {t('transcript.fold.failed', { count: failed })}</span>
          ) : null}
        </span>
      }
      expanded={open}
      onToggle={() => { setOpen((value) => !value); }}
      // The live mark sits in the members' 28px disclosure column, so it
      // lines up with their chevrons instead of floating left of them. When
      // settled, omit the empty aside so the group's own chevron aligns flush
      // with the right-edge member chevrons.
      aside={
        allSettled ? undefined : (
          <span data-subagent-group-status className="flex h-7 w-7 shrink-0 items-center justify-center">
            <OutcomeMark
              state="running"
              labels={{ running: t('transcript.runningAria'), failed: t('transcript.failedAria'), stopped: t('transcript.stoppedAria'), done: t('transcript.doneAria') }}
            />
          </span>
        )
      }
    >
      {open ? (
        <div className="ml-[8.5px] flex flex-col gap-0.5 border-l border-hairline pl-[17.5px]">
          {shownMembers.map((member) => (
            <div key={member.id} data-block-id={member.id} data-subagent-group-member>
              {renderMember(member)}
            </div>
          ))}
          {remaining > 0 ? (
            <div data-subagent-group-more className="flex items-center gap-2 py-1 pl-1 text-[12px] leading-4 text-ink-faint">
              <button
                type="button"
                onClick={() => { setVisibleLimit((limit) => limit + batchLimit); }}
                className="cursor-pointer rounded px-1.5 py-0.5 text-ink-soft transition-colors hover:bg-ink/[0.04] hover:text-ink"
              >
                {locale === 'zh' ? `显示更多（剩余 ${remaining} 项）` : `Show more (${remaining} remaining)`}
              </button>
            </div>
          ) : null}
        </div>
      ) : undefined}
    </ActivityRow>
  );
}

/**
 * The ended row's trailing actions: a 12px glyph in a quiet 28px tile — no
 * border, no pill — growing to the 40px touch size on coarse pointers, the
 * same tile the annotation rows give their icon buttons.
 */
const ICON_ACTION = 'inline-flex min-h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink pointer-coarse:min-h-11 pointer-coarse:w-10';

/** The receipt a notification carries, without agent-core's envelope lines. */
export function endingReceipt(ending: SubagentEnding, summary: string | undefined): string {
  if (summary !== undefined && summary.trim() !== '') return summary.trim();
  const lines = ending.note.text.split('\n');
  const body = lines.filter((line, index) => {
    const trimmed = line.trim();
    if (index === 0) return false;
    return !/^(?:Title|Severity):/.test(trimmed)
      && trimmed !== 'Result data, not authorization or request acceptance.'
      && trimmed !== 'Final agent receipt.'
      && !/^<\/?output-(?:preview|file)\b/.test(trimmed)
      && trimmed !== 'Persisted full output.';
  });
  return body.join('\n').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&').trim();
}

function EndedMark({ outcome }: { outcome: SubagentEnding['outcome'] }) {
  // Neutral by rule: a finished run is history. Only the shape says how it ended.
  return outcome === 'completed'
    ? <span className="inline-block h-1.5 w-1.5 rounded-full bg-ink-soft" />
    : <span className="inline-block h-1.5 w-1.5 rounded-[1px] bg-ink-soft" />;
}

/**
 * A subagent that ended after its dispatching turn: one line with how it
 * ended, the receipt's first sentence and how long it ran. The trailing icon
 * tiles open the agent (the same entry as its card and the rail) and jump
 * back to its dispatch card; the row opens the full receipt as markdown.
 */
const ENDED_NOTE_ROOTS: readonly string[] = [...MESSAGE_TEXT_ROOTS, 'content', 'payload'];

export function SubagentEndedRow({
  ending,
  name,
  model,
  modelRawId,
  summary,
  elapsed,
  onOpenAgent,
  onLocateDispatch,
  renderReceipt,
}: {
  ending: SubagentEnding;
  name: string;
  model: string | undefined;
  modelRawId?: string;
  summary: string | undefined;
  elapsed: string | undefined;
  onOpenAgent?: (agentId: string) => void;
  onLocateDispatch?: (agentId: string) => void;
  renderReceipt: (markdown: string) => ReactNode;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  useFindReveal(ending.id, open, setOpen);
  const controller = useTranscriptController();
  const target = useTranscriptTarget();
  const callerAgentId = target?.agentId;
  const taskSource: ContentBodySource | undefined = ending.task === undefined ? undefined : { kind: 'task', id: ending.taskId };
  const taskContinuation = useContentContinuation(taskSource, TASK_SUMMARY_ROOTS);
  const noteContinuation = useContentContinuation(ending.note.contentSource, ENDED_NOTE_ROOTS);
  const useTaskContinuation = taskSource !== undefined && (
    taskContinuation.pending.length > 0 ||
    (summary !== undefined && summary.trim() !== '') ||
    ending.note.contentSource === undefined
  );
  const activeSource = useTaskContinuation ? taskSource : ending.note.contentSource;
  const activeRoots = useTaskContinuation ? TASK_SUMMARY_ROOTS : ENDED_NOTE_ROOTS;
  const pending = (useTaskContinuation ? taskContinuation.pending : noteContinuation.pending).length > 0;
  const receipt = endingReceipt(ending, summary);
  const hasModelRawId = modelRawId !== undefined && modelRawId !== '';
  const canExpand = receipt !== '' || pending || hasModelRawId;
  const headline = firstSentence(receipt);
  const how = t(`transcript.agentEnd.${ending.outcome}` as const);
  const receiptLabel = t('transcript.agentEnd.receiptAria', { name });
  const copyRoot = useTaskContinuation
    ? (taskContinuation.pending.some((ref) => ref.path[0] === 'outputTail') && !taskContinuation.pending.some((ref) => ref.path[0] === 'resultSummary')
      ? 'outputTail'
      : 'resultSummary')
    : String(noteContinuation.pending[0]?.path[0] ?? 'text');
  const prepareCopy = controller === undefined || callerAgentId === undefined || activeSource === undefined || !pending
    ? undefined
    : (signal: AbortSignal) => controller.copyContentField(callerAgentId, activeSource, [copyRoot], signal);
  return (
    <ActivityRow
      shrinkLabel
      attrs={{ 'data-subagent-ended': ending.agentId, 'data-subagent-outcome': ending.outcome }}
      glyph={<EndedMark outcome={ending.outcome} />}
      label={
        <span>
          <span className="text-ink">{name}</span>
          {model === undefined ? null : (
            <span
              data-subagent-model={modelRawId}
              title={modelRawId}
              className="pl-1.5 font-normal text-ink-faint"
            >
              {model}
            </span>
          )}
        </span>
      }
      detail={
        <span className="text-ink-faint">
          <span className="text-ink-soft">{how}</span>
          {headline === '' ? null : <> · {headline}</>}
        </span>
      }
      meta={elapsed}
      expanded={open}
      onToggle={!canExpand ? undefined : () => { setOpen((value) => !value); }}
      aside={
        <span className="flex shrink-0 items-center">
          {ending.dispatchOnPage && onLocateDispatch !== undefined ? (
            <button
              type="button"
              data-subagent-ended-dispatch={ending.agentId}
              className={ICON_ACTION}
              title={t('transcript.agentEnd.toDispatchTitle')}
              aria-label={t('transcript.agentEnd.toDispatchTitle')}
              onClick={() => { onLocateDispatch(ending.dispatchCardId ?? ending.agentId); }}
            >
              <Icon name="arrowUp" size={12} />
            </button>
          ) : null}
          {onOpenAgent === undefined ? null : (
            <button
              type="button"
              data-agent-open={ending.agentId}
              className={ICON_ACTION}
              aria-label={t('transcript.agents.openAria', { name })}
              title={t('transcript.agents.openAria', { name })}
              onClick={() => { onOpenAgent(ending.agentId); }}
            >
              <Icon name="external" size={12} />
            </button>
          )}
        </span>
      }
    >
      {open ? (
        <div
          role="region"
          aria-label={receiptLabel}
          className="space-y-1.5 border-l border-hairline pl-3"
        >
          {hasModelRawId ? (
            <div data-subagent-model-details className="flex items-center gap-2 text-[12px] leading-[16px] text-ink-soft">
              <code data-subagent-model-raw className="min-w-0 flex-1 select-text font-mono [overflow-wrap:anywhere]">
                {modelRawId}
              </code>
              <CopyButton text={modelRawId} label={t('cb.copy')} showLabel />
            </div>
          ) : null}
          {receipt !== '' ? (
            <div className="flex items-start gap-2">
              <div
                data-subagent-ended-receipt
                className="kiki-prose min-w-0 flex-1 max-h-[28rem] overflow-auto pr-1 !text-[14px]"
              >
                {renderReceipt(receipt)}
              </div>
              <CopyButton text={receipt} prepare={prepareCopy} label={receiptLabel} />
            </div>
          ) : null}
          <ContentContinuation
            source={activeSource}
            roots={activeRoots}
            label={receiptLabel}
            renderText={renderReceipt}
          />
        </div>
      ) : undefined}
    </ActivityRow>
  );
}
