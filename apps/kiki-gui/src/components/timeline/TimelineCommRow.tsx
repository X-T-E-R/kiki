/**
 * Calm single-line communication rows for Process View and Message View.
 *
 * Inbound colleague messages (`peerThread`, `bridgedPeer`, `agentMessage`,
 * `roomMessage`) and outbound `ThreadSend` rows render as quiet monochrome
 * `14px`-icon lines rather than right-aligned human bubbles or heavy bordered
 * cards, expanding along the shared hairline spine on demand (or by default
 * when configured).
 */

import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { isUndoAnchorOrigin } from '@kiki/transcript';
import {
  buildQuotePrefix,
  parseSelectionCarryovers,
  shortThreadId,
  sourceTextVersion,
  threadRefLink,
  type TimelineAnnotation,
} from '@kiki/session-core/composer';
import {
  agentRefsOfBlock,
  isRoomUserBlock,
  type ToolBlock,
  type UserBlock,
} from '@kiki/session-core/session';

import { useI18n } from '../../i18n';
import { compactIdentifier } from '../../lib/compactIdentifier';
import { useRemoteConnections } from '../../lib/remoteConnections';
import { useRoomRefDirectory } from '../../lib/roomRefs';
import { useThreadRefDirectory } from '../../lib/threadRefs';
import { isPeerConnectionSource } from '../../lib/peerAccess';
import { useOptionalConnection } from '../../state/connection';
import { QuoteChip } from '../ContextChips';
import { ContentContinuation, MESSAGE_TEXT_ROOTS } from '../ContentContinuation';
import { roomHref } from '../comms/roomNames';
import { useGuardedNavigate } from '../dirtyGuard';
import { DisclosureChevron, Icon } from '../icons';
import { Markdown } from '../Markdown';
import { MediaPartList } from '../mediaParts';
import { browsableSourceSpace, BridgedOriginRow, useBridgedSourceEntry } from '../message/BridgedOriginLine';
import { EditUserRow } from '../message/EditUserRow';
import { HandoffRow } from '../message/MessageTimelineRows';
import { displayUserMessageText, inlinePlainPreview, stripLeadingPeerPrefix } from '../message/messageSource';
import { useMessageViewContext } from '../message/messageViewContext';
import { PeerThreadSource } from '../PeerThreadSource';
import { RelativeTime } from '../RelativeTime';
import { MessageRowActions, useMessageLink, useMessageRowTapActions } from '../RowActions';
import { SentAnnotationsBubble } from '../SentAnnotationsBubble';
import { describeTool } from '../toolSemantics';
import type { SenderIdentity, TranscriptRowActions } from '../Transcript';
import { useContentContinuation } from '../transcriptDetail';
import { CopyButton } from './ContentCopyButton';
import { useFindReveal } from './findReveal';
import { useResolvedModelDisplay } from './ModelDisplayContext';
import { PromptOutcomeLine, usePromptOutcomeActions } from './PromptOutcome';
import { useFollowLink, useSemanticContext } from './ToolSemanticParts';
import { useRowEditingState } from './useTimelineRows';

const EMPTY_IDS: readonly string[] = [];

const USER_MESSAGE_DETAILS_ROOTS: readonly string[] = ['content', 'presentation', 'origin', 'attachmentIds', 'payload'];
const USER_MESSAGE_ROOTS: readonly string[] = [...MESSAGE_TEXT_ROOTS, ...USER_MESSAGE_DETAILS_ROOTS];

function canChangeUserRow(block: UserBlock): boolean {
  return (
    block.userMessageId !== undefined &&
    block.promptStatus === undefined &&
    block.steerStatus === undefined &&
    (block.promptOutcome === undefined || (block.promptOutcome.inHistory ?? block.promptOutcome.delivered)) &&
    block.contentPending !== true &&
    isUndoAnchorOrigin(block.sourceOrigin)
  );
}

function shortId(value: string): string {
  return value.length <= 16 ? value : `${value.slice(0, 16)}…`;
}

function resolveRoomId(block: UserBlock): string | undefined {
  if (block.roomMessage?.roomId !== undefined && block.roomMessage.roomId !== '') return block.roomMessage.roomId;
  if (typeof block.sourceOrigin === 'object' && block.sourceOrigin !== null) {
    const id = (block.sourceOrigin as { roomId?: unknown }).roomId;
    if (typeof id === 'string' && id !== '') return id;
  }
  return undefined;
}

function resolveBridgedDisplay(
  block: UserBlock,
  remoteRecords: ReturnType<typeof useRemoteConnections>['data'] | undefined,
  unknownLabel: string,
): { where: string; target: ReturnType<typeof browsableSourceSpace> } | undefined {
  const bridge = block.bridgedPeer;
  if (bridge === undefined) return undefined;
  const hostId = bridge.source?.hostId;
  const hostName = hostId === undefined || hostId === '' ? undefined : hostId;
  const home = bridge.sourceHomeId === undefined || bridge.sourceHomeId === '' ? undefined : bridge.sourceHomeId;
  const matched = home === undefined ? undefined : remoteRecords?.find((record) => record.target.homeId === home);
  const compactHost = hostName === undefined ? undefined : compactIdentifier(hostName);
  const where = compactHost !== undefined && compactHost === hostName
    ? hostName
    : (matched?.label?.trim() || compactHost || unknownLabel);
  return { where, target: browsableSourceSpace(block, remoteRecords) };
}

function ConnectedInboundBridgedHead({ block }: { readonly block: UserBlock }) {
  const { t } = useI18n();
  const connection = useOptionalConnection();
  const enterBridged = useBridgedSourceEntry();
  const controlClient =
    connection === null
      ? null
      : (connection.localClient ??
          (isPeerConnectionSource(connection.connectionSource) || connection.connectionSource === 'ssh'
            ? null
            : connection.client));
  const remoteRecords = useRemoteConnections(controlClient).data;
  const resolved = resolveBridgedDisplay(block, remoteRecords, t('transcript.bridgedOriginUnknown'));
  if (resolved === undefined) return null;
  if (resolved.target !== undefined) {
    const target = resolved.target;
    return (
      <button
        type="button"
        data-bridged-origin
        data-bridged-origin-open={target.id}
        onClick={(event) => {
          event.stopPropagation();
          enterBridged(target);
        }}
        className="-mx-1 max-w-[46%] shrink cursor-pointer truncate rounded-md px-1 text-[13px] leading-[20px] font-normal text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink"
      >
        <span data-bridged-origin-text>{t('agentMessage.fromPeer', { name: resolved.where })}</span>
      </button>
    );
  }
  return (
    <span data-bridged-origin className="max-w-[46%] shrink truncate text-[13px] leading-[20px] font-normal text-ink-soft">
      <span data-bridged-origin-text>{t('agentMessage.fromPeer', { name: resolved.where })}</span>
    </span>
  );
}

function ConnectedMessageBridgedHandoff({
  block,
  cleanBody,
  defaultExpanded = false,
}: {
  readonly block: UserBlock;
  readonly cleanBody: string;
  readonly defaultExpanded?: boolean;
}) {
  const { t } = useI18n();
  const connection = useOptionalConnection();
  const enterBridged = useBridgedSourceEntry();
  const controlClient =
    connection === null
      ? null
      : (connection.localClient ??
          (isPeerConnectionSource(connection.connectionSource) || connection.connectionSource === 'ssh'
            ? null
            : connection.client));
  const remoteRecords = useRemoteConnections(controlClient).data;
  const resolved = resolveBridgedDisplay(block, remoteRecords, t('transcript.bridgedOriginUnknown'));
  const where = resolved?.where ?? t('transcript.bridgedOriginUnknown');
  const target = resolved?.target;
  return (
    <HandoffRow
      icon="thread"
      label={t('agentMessage.fromPeer', { name: where })}
      text={cleanBody}
      sourceBlockId={block.id}
      labelAttrs={{ 'data-bridged-origin': '' }}
      meta={<RelativeTime at={block.createdAt} />}
      openLabel={target === undefined ? undefined : t('transcript.bridgedOpen', { label: target.label })}
      onOpen={target === undefined ? undefined : () => { enterBridged(target); }}
      defaultExpanded={defaultExpanded}
    />
  );
}

export const InboundCommRow = memo(function InboundCommRow({
  block,
  rowActions,
  annotations,
  senderIdentities,
  onOpenAgent,
  superseded = false,
  nested = false,
  defaultExpanded = false,
}: {
  readonly block: UserBlock;
  readonly rowActions?: TranscriptRowActions;
  readonly annotations?: readonly TimelineAnnotation[];
  readonly senderIdentities?: ReadonlyMap<string, SenderIdentity>;
  readonly onOpenAgent?: (agentId: string) => void;
  readonly superseded?: boolean;
  readonly nested?: boolean;
  readonly defaultExpanded?: boolean;
}) {
  const { t, time } = useI18n();
  const msgContext = useMessageViewContext();
  const navigate = useGuardedNavigate();
  const connection = useOptionalConnection();
  const rooms = useRoomRefDirectory(EMPTY_IDS);
  const outcomeActions = usePromptOutcomeActions();
  const messageLink = useMessageLink();
  const tapActions = useMessageRowTapActions<HTMLDivElement>();
  const { editing, startEditing, stopEditing } = useRowEditingState(block.id);
  const [expanded, setExpanded] = useState(defaultExpanded);
  useEffect(() => { setExpanded(defaultExpanded); }, [defaultExpanded]);
  useFindReveal(block.id, expanded, setExpanded);
  useFindReveal(`clamp:${block.id}`, expanded, useCallback((open: boolean) => { if (open) setExpanded(true); }, []));

  const continuation = useContentContinuation(block.contentSource, USER_MESSAGE_ROOTS);
  const incomplete = block.contentPending === true || continuation.pending.length > 0;
  const canMutate = rowActions !== undefined && !incomplete && canChangeUserRow(block) && rowActions?.canRewrite?.(block) !== false;

  const display = useMemo(() => displayUserMessageText(block), [block]);
  const carry = useMemo(
    () => parseSelectionCarryovers(display.text, display.presentation),
    [display.text, display.presentation],
  );
  const isRoom = isRoomUserBlock(block);
  const hasExplicitSender = block.peerThread?.senderName !== undefined;
  const cleanBody = useMemo(
    () => stripLeadingPeerPrefix(carry.body, hasExplicitSender, isRoom),
    [carry.body, hasExplicitSender, isRoom],
  );
  const quoteItems = carry.quotes.length > 0
    ? carry.quotes
    : carry.quote !== null
      ? [{ quote: carry.quote, source: carry.quoteSource }]
      : [];
  const typedText = [
    ...carry.annotations.map((annotation) => `${buildQuotePrefix(annotation.quote)}${annotation.comment}\n\n`),
    ...quoteItems.map((item) => buildQuotePrefix(item.quote)),
    carry.body,
  ].join('');
  const previewText = useMemo(() => inlinePlainPreview(cleanBody), [cleanBody]);
  const sourceVersion = useMemo(() => sourceTextVersion(block.text), [block.text]);
  const media = block.media ?? [];
  const agentRefs = useMemo(() => agentRefsOfBlock(block), [block]);
  const messageId = block.userMessageId ?? block.clientRequestId;
  const userRefs = useMemo(
    () => ({ agentReferences: agentRefs, messageId }),
    [agentRefs, messageId],
  );

  const roomId = isRoom ? resolveRoomId(block) : undefined;
  const roomHit = roomId === undefined ? undefined : rooms.lookup(roomId);
  const roomDisplay = roomId === undefined
    ? '?'
    : (roomHit?.exists && roomHit.name !== undefined ? `#${roomHit.name.replace(/^#/, '')}` : `#${shortId(roomId)}`);

  const senderAgentId = block.agentMessage?.senderAgentId;
  const senderIdentity = senderAgentId === undefined ? undefined : senderIdentities?.get(senderAgentId);
  const senderDisplayName =
    senderIdentity?.title ?? block.agentMessage?.senderTaskName ?? senderAgentId ?? t('agentMessage.agent');
  const senderLabel = block.agentMessage === undefined
    ? undefined
    : senderAgentId === 'main'
      ? t('agentMessage.fromMain')
      : t('agentMessage.fromAgent', {
          name: senderDisplayName,
        });
  const senderModelDisplay = useResolvedModelDisplay(senderIdentity?.model);
  const senderMeta = [
    senderIdentity?.profile === undefined
      ? undefined
      : t('agentMessage.senderProfile', { profile: senderIdentity.profile }),
    senderIdentity?.model === undefined
      ? undefined
      : t('agentMessage.senderModel', { model: senderModelDisplay.label }),
  ].filter((part): part is string => part !== undefined).join(' · ');
  const senderModelRaw = senderIdentity?.model;
  const unknownDetail = t('agentMessage.detailsUnknown');
  const senderDetails = senderAgentId === undefined
    ? undefined
    : [
        senderIdentity?.title !== block.agentMessage?.senderTaskName ? senderIdentity?.title : undefined,
        t('agentMessage.senderDetails', {
          agentId: senderAgentId,
          profile: senderIdentity?.profile ?? unknownDetail,
          model: senderIdentity?.model ?? unknownDetail,
          task: block.agentMessage?.senderTaskName ?? unknownDetail,
        }),
      ].filter((part) => part !== undefined).join('\n');
  const senderOpen = senderAgentId === undefined || onOpenAgent === undefined
    ? undefined
    : () => { onOpenAgent(senderAgentId); };

  const offlineBridged = block.bridgedPeer !== undefined && connection === null
    ? resolveBridgedDisplay(block, undefined, t('transcript.bridgedOriginUnknown'))
    : undefined;

  if (editing && canMutate && rowActions !== undefined) {
    return <EditUserRow block={block} rowActions={rowActions} onClose={stopEditing} />;
  }

  const hasInteractiveSender =
    (isRoom && roomId !== undefined && connection !== null) ||
    (block.agentMessage !== undefined && senderOpen !== undefined) ||
    (block.peerThread?.sessionId !== undefined && connection !== null) ||
    (block.bridgedPeer !== undefined && connection !== null);

  const plainSenderLabel = isRoom
    ? t('room.threadSender', { name: roomDisplay })
    : block.agentMessage !== undefined && senderLabel !== undefined
      ? senderLabel
      : block.peerThread !== undefined
        ? t('agentMessage.fromThread', {
            id: block.peerThread.senderName ?? (block.peerThread.sessionId === undefined ? '?' : shortThreadId(block.peerThread.sessionId)),
          })
        : block.bridgedPeer !== undefined
          ? t('agentMessage.fromPeer', { name: offlineBridged?.where ?? t('transcript.bridgedOriginUnknown') })
          : t('agentMessage.agent');
  const toggleAriaLabel = previewText === '' ? plainSenderLabel : `${plainSenderLabel} · ${previewText}`;

  const peerSessionId = block.peerThread?.sessionId;
  const spineJump = isRoom && roomId !== undefined && connection !== null
    ? {
        label: t('tc.sem.openRoom'),
        onClick: () => { void navigate(roomHref(roomId)); },
      }
    : peerSessionId !== undefined && (msgContext.onOpenSession !== undefined || connection !== null)
      ? {
          label: t('room.openThread'),
          onClick: () => {
            if (msgContext.onOpenSession !== undefined) msgContext.onOpenSession(peerSessionId);
            else void navigate(threadRefLink(peerSessionId));
          },
        }
      : block.agentMessage !== undefined && senderOpen !== undefined
        ? {
            label: t('agentMessage.openSender', { name: senderDisplayName }),
            onClick: senderOpen,
          }
        : undefined;

  const senderHeadNode = isRoom ? (
    roomId !== undefined && connection !== null ? (
      <a
        href={roomHref(roomId)}
        data-room-source={roomId}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
          event.preventDefault();
          event.stopPropagation();
          void navigate(roomHref(roomId));
        }}
        className="-mx-1 max-w-[46%] shrink truncate rounded-md px-1 text-[13px] leading-[20px] font-normal text-ink-soft no-underline transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink"
      >
        {t('room.threadSender', { name: roomDisplay })}
      </a>
    ) : (
      <span data-room-source={roomId} className="text-[13px] leading-[20px] font-normal text-ink-soft">
        {t('room.threadSender', { name: roomDisplay })}
      </span>
    )
  ) : block.agentMessage !== undefined && senderLabel !== undefined ? (
    <span className={hasInteractiveSender ? 'inline-flex min-w-0 max-w-[52%] shrink items-baseline gap-1.5' : 'inline-flex items-baseline gap-1.5'}>
      {senderOpen === undefined ? (
        <span
          data-agent-message-sender={senderAgentId}
          title={senderDetails}
          className="text-[13px] leading-[20px] font-normal text-ink-soft"
        >
          {senderLabel}
        </span>
      ) : (
        <button
          type="button"
          data-agent-message-sender={senderAgentId}
          title={senderDetails}
          onClick={(event) => {
            event.stopPropagation();
            senderOpen();
          }}
          className="-mx-1 min-w-0 cursor-pointer truncate rounded-md px-1 text-[13px] leading-[20px] font-normal text-ink-soft transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink"
        >
          {senderLabel}
        </button>
      )}
      {senderMeta === '' ? null : (
        <span
          data-agent-message-sender-meta={senderAgentId}
          title={senderDetails}
          className="min-w-0 truncate text-[12px] leading-[20px] font-normal text-ink-faint"
        >
          {senderMeta}
        </span>
      )}
    </span>
  ) : block.peerThread !== undefined ? (
    <PeerThreadSource
      source={block.peerThread}
      className={hasInteractiveSender ? 'max-w-[46%] shrink !text-[13px] !leading-[20px]' : '!text-[13px] !leading-[20px]'}
    />
  ) : block.bridgedPeer !== undefined ? (
    connection !== null ? (
      <ConnectedInboundBridgedHead block={block} />
    ) : (
      <span data-bridged-origin className="text-[13px] leading-[20px] font-normal text-ink-soft">
        <span data-bridged-origin-text>
          {t('agentMessage.fromPeer', { name: offlineBridged?.where ?? t('transcript.bridgedOriginUnknown') })}
        </span>
      </span>
    )
  ) : (
    <span className="text-[13px] leading-[20px] font-normal text-ink-soft">{t('agentMessage.agent')}</span>
  );

  return (
    <div
      ref={tapActions.rowRef}
      data-activity-row
      data-inbound-comm={isRoom ? 'room' : block.peerThread !== undefined ? 'thread' : block.bridgedPeer !== undefined ? 'bridged' : 'agent'}
      data-inbound-comm-expanded={expanded ? 'true' : undefined}
      data-actions-open={tapActions.open ? 'true' : undefined}
      title={time.absoluteTime(block.createdAt)}
      onClick={tapActions.onClick}
      className="anim-enter group/msg relative"
    >
      <div className="group/act -mx-2 flex min-h-[26px] w-[calc(100%+16px)] min-w-0 items-center gap-2 rounded-md px-2 py-0.5 transition-colors duration-[var(--kiki-motion-quick)] hover:bg-ink/[0.04] pointer-coarse:min-h-11">
        {hasInteractiveSender ? (
          <>
            <span
              aria-hidden
              onClick={() => { setExpanded((value) => !value); }}
              className="flex h-4 w-[18px] shrink-0 cursor-pointer items-center justify-center text-ink-faint"
            >
              <Icon name={isRoom ? 'room' : 'thread'} size={14} />
            </span>
            {senderHeadNode}
            <button
              type="button"
              data-activity-toggle
              aria-expanded={expanded}
              aria-label={toggleAriaLabel}
              onClick={() => { setExpanded((value) => !value); }}
              className="group/toggle flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink"
            >
              {previewText !== '' ? (
                <>
                  <span aria-hidden className="shrink-0 text-[13px] leading-[20px] text-ink-faint">·</span>
                  <span data-activity-detail className="min-w-0 flex-1 truncate font-sans text-[13px] leading-[20px] font-normal text-ink-faint">
                    {previewText}
                  </span>
                </>
              ) : (
                <span className="min-w-0 flex-1" />
              )}
              <span
                data-activity-meta
                data-user-time
                className="min-w-[46px] shrink-0 text-right text-[12px] leading-4 whitespace-nowrap text-ink-faint tabular-nums"
              >
                <RelativeTime at={block.createdAt} />
              </span>
              <DisclosureChevron
                open={expanded}
                className={`shrink-0 text-ink-faint ${expanded ? '' : 'opacity-0 group-hover/act:opacity-100 group-focus-visible/toggle:opacity-100'}`}
              />
            </button>
          </>
        ) : (
          <button
            type="button"
            data-activity-toggle
            aria-expanded={expanded}
            aria-label={toggleAriaLabel}
            onClick={() => { setExpanded((value) => !value); }}
            className="group/toggle flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-selected-ink"
          >
            <span aria-hidden className="flex h-4 w-[18px] shrink-0 items-center justify-center text-ink-faint">
              <Icon name={isRoom ? 'room' : 'thread'} size={14} />
            </span>
            <span className="min-w-0 flex-1 truncate">
              {senderHeadNode}
              {previewText !== '' ? (
                <>
                  <span aria-hidden className="text-[13px] leading-[20px] text-ink-faint">{' · '}</span>
                  <span data-activity-detail className="font-sans text-[13px] leading-[20px] font-normal text-ink-faint">
                    {previewText}
                  </span>
                </>
              ) : null}
            </span>
            <span
              data-activity-meta
              data-user-time
              className="min-w-[46px] shrink-0 text-right text-[12px] leading-4 whitespace-nowrap text-ink-faint tabular-nums"
            >
              <RelativeTime at={block.createdAt} />
            </span>
            <DisclosureChevron
              open={expanded}
              className={`shrink-0 text-ink-faint ${expanded ? '' : 'opacity-0 group-hover/act:opacity-100 group-focus-visible/toggle:opacity-100'}`}
            />
          </button>
        )}
      </div>

      {expanded ? (
        <div className="pt-1 pb-1.5">
          <div className={nested ? 'space-y-1.5 pl-[26px]' : 'ml-[8.5px] space-y-1.5 border-l border-hairline pl-[17.5px]'}>
            {quoteItems.length > 0 || carry.annotations.length > 0 ? (
              <div data-user-context className="flex flex-wrap items-center gap-1.5">
                {quoteItems.map((item, index) => (
                  <QuoteChip key={index} quote={item.quote} />
                ))}
                {carry.annotations.length > 0 ? (
                  <SentAnnotationsBubble blockId={block.id} annotations={carry.annotations} />
                ) : null}
              </div>
            ) : null}
            {media.length > 0 ? (
              <div data-user-media>
                <MediaPartList media={media} align="start" />
              </div>
            ) : null}
            {cleanBody.trim() !== '' ? (
              <div
                data-source-block-id={block.id}
                data-source-version={sourceVersion}
                className="kiki-prose text-[13px] leading-[1.6] text-ink-soft [overflow-wrap:anywhere]"
              >
                <Markdown
                  text={cleanBody}
                  mode="static"
                  userRefs={userRefs}
                  annotationTargets={annotations}
                />
              </div>
            ) : null}
            <ContentContinuation
              source={block.contentSource}
              roots={MESSAGE_TEXT_ROOTS}
              presentation={block.presentation}
              renderText={(text) => (
                <Markdown
                  text={displayUserMessageText({ ...block, text, presentation: undefined }).text}
                  mode="static"
                  userRefs={userRefs}
                />
              )}
              label={t('subagent.message')}
            />
            <ContentContinuation
              source={block.contentSource}
              roots={USER_MESSAGE_DETAILS_ROOTS}
              presentation={block.presentation}
              renderText={(text) => (
                <Markdown
                  text={displayUserMessageText({ ...block, text, presentation: undefined }).text}
                  mode="static"
                  userRefs={userRefs}
                />
              )}
              label={t('subagent.message')}
            />
            {spineJump !== undefined ? (
              <div>
                <button
                  type="button"
                  data-comm-spine-open
                  onClick={spineJump.onClick}
                  className="-ml-1 inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-[12px] leading-4 text-ink-faint transition-colors hover:bg-ink/[0.04] hover:text-ink focus-visible:outline-2 focus-visible:outline-selected-ink"
                >
                  <span>{spineJump.label}</span>
                  <Icon name="arrowUpRight" size={12} />
                </button>
              </div>
            ) : null}
            {block.bridgedPeer !== undefined && connection !== null ? <BridgedOriginRow block={block} /> : null}
            {senderDetails !== undefined && (senderModelRaw !== undefined || senderMeta !== '') ? (
              <div
                data-agent-message-sender-details={senderAgentId}
                className="flex max-w-full items-start gap-2 rounded-[6px] border border-hairline bg-panel px-2.5 py-1.5 text-[12px] leading-[16px] text-ink-soft"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  {senderModelRaw !== undefined ? (
                    <code data-sender-model-raw className="block font-mono text-ink select-text [overflow-wrap:anywhere]">
                      {senderModelRaw}
                    </code>
                  ) : null}
                  <p className="whitespace-pre-wrap text-ink-faint select-text [overflow-wrap:anywhere]">{senderDetails}</p>
                </div>
                <CopyButton text={senderModelRaw ?? senderDetails} label={t('cb.copy')} showLabel />
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {block.promptOutcome !== undefined ? (
        <div className="mt-1 pl-[26px]">
          <PromptOutcomeLine
            outcome={block.promptOutcome}
            superseded={superseded}
            onRetry={
              outcomeActions.onRetry === undefined || cleanBody.trim() === ''
                ? undefined
                : () => { outcomeActions.onRetry?.(typedText); }
            }
            retryDisabled={outcomeActions.disabled === true}
          />
        </div>
      ) : null}

      {rowActions !== undefined || messageLink !== undefined ? (
        <MessageRowActions
          align="left"
          role="user"
          messageId={block.id}
          copyText={incomplete ? undefined : typedText}
          linkHref={messageLink?.(block.id)}
          canEdit={canMutate}
          canFork={canMutate && rowActions?.onFork !== undefined && rowActions.canFork !== false}
          forkBusy={rowActions?.forkBusy}
          disabled={rowActions?.disabled}
          disabledTitle={rowActions?.disabledReason}
          onEdit={startEditing}
          onFork={(seed) => rowActions?.onFork?.(block, seed)}
        />
      ) : null}
    </div>
  );
});

export const MessageInboundCommRow = memo(function MessageInboundCommRow({
  block,
  senderIdentities,
  onOpenAgent,
  defaultExpanded = false,
}: {
  readonly block: UserBlock;
  readonly senderIdentities?: ReadonlyMap<string, SenderIdentity>;
  readonly onOpenAgent?: (agentId: string) => void;
  readonly defaultExpanded?: boolean;
}) {
  const { t } = useI18n();
  const context = useMessageViewContext();
  const connection = useOptionalConnection();
  const navigate = useGuardedNavigate();
  const rooms = useRoomRefDirectory(EMPTY_IDS);

  const sessionId = block.peerThread?.sessionId;
  const needsThreadLookup =
    sessionId !== undefined &&
    block.peerThread?.senderName === undefined &&
    block.peerThread?.personaId === undefined;
  const threadIds = useMemo(
    () => (needsThreadLookup && sessionId !== undefined ? [sessionId] : EMPTY_IDS),
    [needsThreadLookup, sessionId],
  );
  const fetchSession = useCallback((id: string) => connection!.client.getSession(id), [connection?.client]);
  const fetchHost = useCallback(() => connection!.klient.global.threads.hostId(), [connection?.klient]);
  const threadDirectory = useThreadRefDirectory(
    threadIds,
    !needsThreadLookup || connection === null ? undefined : fetchSession,
    !needsThreadLookup || connection === null ? undefined : fetchHost,
    block.peerThread?.hostId,
  );

  const display = useMemo(() => displayUserMessageText(block), [block]);
  const carry = useMemo(
    () => parseSelectionCarryovers(display.text, display.presentation),
    [display.text, display.presentation],
  );
  const isRoom = isRoomUserBlock(block);
  const isPersonaHandoff = block.peerThread?.personaId !== undefined || block.peerThread?.senderName !== undefined;
  const cleanBody = useMemo(
    () => stripLeadingPeerPrefix(carry.body, isPersonaHandoff, isRoom),
    [carry.body, isPersonaHandoff, isRoom],
  );

  if (isRoom) {
    const roomId = resolveRoomId(block);
    const roomHit = roomId === undefined ? undefined : rooms.lookup(roomId);
    const roomDisplay = roomId === undefined
      ? '?'
      : (roomHit?.exists && roomHit.name !== undefined ? `#${roomHit.name.replace(/^#/, '')}` : `#${shortId(roomId)}`);
    return (
      <HandoffRow
        icon="room"
        label={t('room.threadSender', { name: roomDisplay })}
        text={cleanBody}
        sourceBlockId={block.id}
        meta={<RelativeTime at={block.createdAt} />}
        openLabel={t('tc.sem.openRoom')}
        onOpen={
          roomId === undefined || connection === null
            ? undefined
            : () => { void navigate(roomHref(roomId)); }
        }
      />
    );
  }

  if (block.peerThread !== undefined) {
    const agentLabel = t('agentMessage.agent');
    const openSession =
      sessionId === undefined
        ? undefined
        : context.onOpenSession !== undefined
          ? () => { context.onOpenSession?.(sessionId); }
          : connection !== null
            ? () => { void navigate(threadRefLink(sessionId)); }
            : undefined;
    if (isPersonaHandoff) {
      const sender = block.peerThread.senderName ?? block.peerThread.personaId ?? agentLabel;
      const receiver = context.persona?.name ?? agentLabel;
      return (
        <HandoffRow
          icon="thread"
          from={sender}
          to={receiver}
          text={cleanBody}
          sourceBlockId={block.id}
          labelAttrs={{ 'data-peer-thread': sessionId }}
          openLabel={t('message.openHandoff', { name: sender })}
          onOpen={openSession}
          defaultExpanded={defaultExpanded}
        />
      );
    }
    const sameHost = block.peerThread.hostId === undefined || block.peerThread.hostId === threadDirectory.hostId;
    const entry = sessionId === undefined || !sameHost ? undefined : threadDirectory.lookup(sessionId);
    const title = entry?.session?.title.trim() || undefined;
    const threadLabel = t('agentMessage.fromThread', {
      id: title ?? (sessionId === undefined ? '?' : shortThreadId(sessionId)),
    });
    return (
      <HandoffRow
        icon="thread"
        label={threadLabel}
        text={cleanBody}
        sourceBlockId={block.id}
        labelAttrs={{ 'data-peer-thread': sessionId, title: sessionId }}
        meta={<RelativeTime at={block.createdAt} />}
        openLabel={t('room.openThread')}
        onOpen={openSession}
        defaultExpanded={defaultExpanded}
      />
    );
  }

  if (block.bridgedPeer !== undefined) {
    if (connection !== null) {
      return <ConnectedMessageBridgedHandoff block={block} cleanBody={cleanBody} defaultExpanded={defaultExpanded} />;
    }
    const resolved = resolveBridgedDisplay(block, undefined, t('transcript.bridgedOriginUnknown'));
    return (
      <HandoffRow
        icon="thread"
        label={t('agentMessage.fromPeer', { name: resolved?.where ?? t('transcript.bridgedOriginUnknown') })}
        text={cleanBody}
        sourceBlockId={block.id}
        labelAttrs={{ 'data-bridged-origin': '' }}
        meta={<RelativeTime at={block.createdAt} />}
        defaultExpanded={defaultExpanded}
      />
    );
  }

  const senderAgentId = block.agentMessage?.senderAgentId;
  const senderIdentity = senderAgentId === undefined ? undefined : senderIdentities?.get(senderAgentId);
  const senderName = senderIdentity?.title ?? block.agentMessage?.senderTaskName ?? senderAgentId ?? t('agentMessage.agent');
  const senderLabel = senderAgentId === 'main'
    ? t('agentMessage.fromMain')
    : t('agentMessage.fromAgent', { name: senderName });
  return (
    <HandoffRow
      icon="thread"
      label={senderLabel}
      text={cleanBody}
      sourceBlockId={block.id}
      labelAttrs={{ 'data-agent-message-sender': senderAgentId }}
      meta={<RelativeTime at={block.createdAt} />}
      openLabel={t('agentMessage.openSender', { name: senderName })}
      onOpen={
        senderAgentId === undefined || onOpenAgent === undefined
          ? undefined
          : () => { onOpenAgent(senderAgentId); }
      }
      defaultExpanded={defaultExpanded}
    />
  );
});

export const MessageOutboundToolCommRow = memo(function MessageOutboundToolCommRow({
  block,
  onOpenAgent,
  defaultExpanded = false,
}: {
  readonly block: ToolBlock;
  readonly onOpenAgent?: (agentId: string) => void;
  readonly defaultExpanded?: boolean;
}) {
  const semanticContext = useSemanticContext();
  const follow = useFollowLink(onOpenAgent);
  const semantics = useMemo(() => describeTool(block, semanticContext), [block, semanticContext]);
  if (semantics === undefined) return null;
  const head = [semantics.verb, semantics.object].filter((part): part is string => part !== undefined && part !== '').join(' ');
  const body = semantics.preview ?? semantics.note ?? '';
  const metaTone = semantics.state?.tone === 'danger'
    ? 'danger'
    : semantics.state?.tone === 'warn'
      ? 'warn'
      : 'plain';
  return (
    <div data-message-outbound-comm={block.id}>
      <HandoffRow
        icon={semantics.icon}
        label={head}
        text={body}
        sourceBlockId={block.id}
        meta={semantics.state?.text}
        metaTone={metaTone}
        openLabel={semantics.link?.label}
        onOpen={semantics.link === undefined ? undefined : () => { follow(semantics.link!); }}
        defaultExpanded={defaultExpanded}
      />
    </div>
  );
});
