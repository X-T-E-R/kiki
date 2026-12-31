import type {
  ApprovalRequest,
  DeferredAppendTiming,
  GoalSnapshot,
  PermissionMode,
  PromptItem,
  PromptStatus,
  QuestionItem,
  SessionPendingInteraction,
  SessionSnapshotResponse,
  SnapshotSubagent,
  Task,
  TokenUsage,
  ToolInputDisplay,
  UsageStatus,
} from '@kiki/protocol';
import { agentMessageDeliveredEventSchema } from '@kiki/protocol/agent-message-delivered';
import { adoptContentPreviewField, carryContentHydration, contentPathValue, mergeContentPreview, isUndoAnchorOrigin, readTextPresentation, transcriptValueEquals } from '@kiki/transcript';
import { turnGapOf } from './window';

export { recoverTranscriptTurn } from './window';
import type {
  AgentState,
  AgentTranscriptSnapshot,
  ContentRef,
  ContentWindow,
  NativeFact,
  NativeServerToolUsage,
  TextPresentation,
  TranscriptItem,
  TranscriptPrompt,
  TranscriptTask,
  TranscriptTurn,
} from '@kiki/transcript';

import type {
  AgentTranscriptAttachment,
  AgentTranscriptInteraction,
  AgentTranscriptResponse,
  AgentTranscriptTask,
} from '../../transport';
import { mediaFromContentParts, mediaRefFromUrl, type MediaRef } from '../../composer/media';
import type { I18nKey } from '../../i18n/locale';
import { MAIN_AGENT_ID, type AgentTurnOutcome } from '../agentTree';
import { isModelSwitchQueueId, modelSwitchQueueId } from '../modelSwitchQueue';
import { describeError } from '../../util/errorText';
import {
  applyImageCompressionOriginalPaths,
  classifyTranscriptText,
  extractImageCompressionOriginalPaths,
  isThreadWatchOrigin,
  mergeMediaWithPresentation,
  originFromRecord,
  producerFromOrigin,
  projectMessageContent,
  splitSystemReminders,
  unwrapOrigin,
  type PromptOriginLike,
} from './classify';
import { compactionMarkerFates } from './compactionMarkers';
import {
  bump,
  createViewState,
  type ApprovalBlock,
  type AssistantBlock,
  type Block,
  type EarlierPromptOutcome,
  type NoticeBlock,
  type PromptOutcome,
  type QuestionBlock,
  type QueuedPromptMeta,
  type SessionViewState,
  type ShellBlock,
  type SkillBlock,
  type SubagentBlock,
  type SubagentEventBlock,
  type SystemBlock,
  type SystemReminderBlock,
  type ReminderCategory,
  type ReminderCategoryKind,
  type TurnExecutionInfo,
  type TurnGap,
  type TurnRetryInfo,
  type TurnTailInfo,
  type UserBlock,
  type ToolBlock,
  type ThinkingBlock,
} from './types';
import { projectSendMessages } from '../messageView';
import { mergeTaskNotifications } from './timelinePlacement';

export { mergeTaskNotifications };
import { questionAnswerTexts } from './questionAnswers';

export type AgentTranscriptProjectionSource = {
  readonly agent_id: string;
  readonly items: readonly TranscriptItem[] | AgentTranscriptResponse['items'];
  readonly interactions?: readonly AgentTranscriptInteraction[];
  readonly attachments?: readonly AgentTranscriptAttachment[];
  readonly meta?: AgentTranscriptSnapshot['meta'] | AgentTranscriptResponse['meta'];
  readonly prompts?: readonly TranscriptPrompt[];
  readonly tasks?: readonly TranscriptTask[] | readonly AgentTranscriptTask[];
};

export function agentStateToProjectionSource(
  agentId: string,
  state: AgentState | AgentTranscriptSnapshot,
): AgentTranscriptProjectionSource {
  return {
    agent_id: agentId,
    items: state.items,
    interactions: Array.isArray(state.interactions)
      ? state.interactions
      : [...state.interactions.values()],
    attachments: Array.isArray(state.attachments)
      ? state.attachments
      : [...state.attachments.values()],
    meta: state.meta,
    prompts: Array.isArray(state.prompts) ? state.prompts : [...state.prompts.values()],
    tasks: Array.isArray(state.tasks) ? state.tasks : [...state.tasks.values()],
  };
}

const REMINDER_CATEGORY_KINDS = new Set<ReminderCategoryKind>(['directive', 'renew', 'rebuild', 'history', 'progress']);

/**
 * A reminder disclosure's category, validated: `disclosure` is untyped wire
 * data, so only a known `kind` becomes a category; `triggers`, `epoch` and
 * `userTurn` ride along when they have the expected shape.
 */
export function reminderCategory(disclosure: unknown): ReminderCategory | undefined {
  if (typeof disclosure !== 'object' || disclosure === null) return undefined;
  const record = disclosure as Record<string, unknown>;
  const kind = record['kind'];
  if (typeof kind !== 'string' || !REMINDER_CATEGORY_KINDS.has(kind as ReminderCategoryKind)) return undefined;
  const triggers = Array.isArray(record['triggers'])
    ? record['triggers'].filter((trigger): trigger is string => typeof trigger === 'string')
    : [];
  const epoch = typeof record['epoch'] === 'number' && Number.isFinite(record['epoch']) ? record['epoch'] : undefined;
  const userTurn = typeof record['userTurn'] === 'string' && record['userTurn'] !== '' ? record['userTurn'] : undefined;
  return { kind: kind as ReminderCategoryKind, triggers, epoch, userTurn };
}

/**
 * Daemon-injected <system-reminder> bodies, peeled out of the message they
 * rode in on: kept as their own quiet rows (collapsed, summary line only) so
 * what the model was told stays inspectable without reading as conversation.
 */
function reminderBlocks(
  id: string,
  createdAt: string | undefined,
  reminders: readonly string[],
  turnId?: string,
  origin?: PromptOriginLike,
  contentSource?: UserBlock['contentSource'],
): SystemReminderBlock[] {
  const category = reminderCategory(origin?.disclosure);
  return reminders.map((reminder, index) => ({
    kind: 'system-reminder',
    id: `reminder-${id}-${index}`,
    contentSource,
    text: reminder,
    createdAt,
    turnId,
    variant: origin?.variant,
    ownerPromptId: origin?.ownerPromptId,
    disclosure: origin?.disclosure,
    category,
  }));
}

function userVia(origin: unknown): UserBlock['via'] {
  if (typeof origin !== 'object' || origin === null) return undefined;
  const via = (origin as { via?: unknown }).via;
  if (typeof via !== 'object' || via === null) return undefined;
  const { client, channel } = via as { client?: unknown; channel?: unknown };
  return typeof client === 'string' && client !== '' && (channel === 'owner' || channel === 'terminal')
    ? { client, channel } : undefined;
}

function classifiedTextToBlocks(input: {
  id: string;
  classified: ReturnType<typeof classifyTranscriptText>;
  contentSource?: UserBlock['contentSource'];
  contentPending?: boolean;
  promptTextParts?: UserBlock['promptTextParts'];
  presentation?: UserBlock['presentation'];
  createdAt: string;
  media?: readonly MediaRef[];
  promptId?: string;
  userMessageId?: string;
  promptStatus?: PromptStatus;
  turnId?: string;
  clientRequestId?: string;
}): Block[] {
  const { classified } = input;
  const blocks: Block[] = [];
  switch (classified.lane) {
    case 'you':
    case 'peer':
      if (classified.text !== '' || (input.media !== undefined && input.media.length > 0) || input.contentPending === true) {
        const identity = input.userMessageId ?? input.clientRequestId ?? input.id;
        blocks.push({
          kind: 'user',
          id: `user-${identity}`,
          contentSource: input.contentSource,
          contentPending: input.contentPending,
          promptTextParts: input.promptTextParts,
          sourceOrigin: classified.origin,
          via: userVia(classified.origin),
          text: classified.text,
          presentation: classified.presentation ?? input.presentation,
          media: input.media !== undefined && input.media.length > 0 ? input.media : undefined,
          createdAt: input.createdAt,
          promptId: input.promptId,
          userMessageId: input.userMessageId,
          clientRequestId: input.clientRequestId,
          promptStatus: input.promptStatus,
          turnId: input.turnId,
          agentMessage:
            classified.origin?.kind === 'agent_message'
              ? {
                  senderAgentId: classified.origin.senderAgentId,
                  senderTaskName: classified.origin.senderTaskName,
                }
              : undefined,
          bridgedPeer: classified.origin?.kind === 'bridged_peer' ? {
            source: classified.origin.source,
            sourceHomeId: classified.origin.sourceHomeId,
            targetHomeId: classified.origin.targetHomeId,
            bridgeId: classified.origin.bridgeId,
            revision: classified.origin.revision,
            location: classified.origin.location,
            messageId: classified.origin.messageId,
          } : undefined,
          peerThread:
            classified.origin?.kind === 'peer_thread'
              ? { hostId: classified.origin.source?.hostId,
                  workspaceId: classified.origin.source?.workspaceId,
                  sessionId: classified.origin.source?.sessionId,
                  personaId: classified.origin.source?.personaId,
                  senderName: classified.origin.source?.name,
                  messageId: classified.origin.messageId }
              : undefined,
          roomMessage:
            classified.origin?.kind === 'room_message'
              ? {
                  roomId: classified.origin.roomId,
                  messageId: classified.origin.messageId,
                  targeted: classified.origin.targeted,
                }
              : undefined,
          branchFold:
            classified.origin?.kind === 'branch_fold' && typeof classified.origin.branchId === 'string'
              ? {
                  foldId: classified.origin.foldId,
                  branchId: classified.origin.branchId,
                  branchTitle: classified.origin.branchTitle,
                  asks: classified.origin.asks,
                  throughTurnId: classified.origin.throughTurnId,
                  done: classified.origin.done,
                }
              : undefined,
        });
      }
      break;
    case 'skill': {
      if (classified.userInput !== undefined) {
        blocks.push(...classifiedTextToBlocks({
          ...input,
          classified: { lane: 'you', origin: classified.origin, text: classified.userInput, reminders: [] },
        }));
      }
      const skill = classified.skill ?? { source: 'skill' as const, name: 'skill', args: undefined };
      blocks.push({
        kind: 'skill',
        id: `skill-${input.id}`,
        contentSource: input.contentSource,
        source: skill.source,
        name: skill.name,
        args: skill.args,
        text: classified.text,
        createdAt: input.createdAt,
        turnId: input.turnId,
      } satisfies SkillBlock);
      break;
    }
    case 'shell': {
      const shell = classified.shell ?? {
        commandId: input.id,
        command: undefined,
        output: classified.text,
        isError: undefined,
      };
      blocks.push({
        kind: 'shell',
        id: `shell-${shell.commandId}`,
        commandId: shell.commandId,
        command: shell.command,
        output: shell.output,
        done: true,
        isError: shell.isError,
        turnId: input.turnId,
      } satisfies ShellBlock);
      break;
    }
    case 'system':
      if (classified.text !== '' || input.contentPending === true) {
        const injectionOrigin = classified.origin?.kind === 'injection' ? classified.origin : undefined;
        const originVariant = injectionOrigin?.variant ?? classified.origin?.variant;
        blocks.push({
          kind: 'system',
          id: `system-${input.id}`,
          contentSource: input.contentSource,
          variant: classified.systemVariant ?? 'system',
          text: classified.text,
          createdAt: input.createdAt,
          turnId: input.turnId,
          source: producerFromOrigin(classified.origin),
          originVariant,
          disclosure: injectionOrigin?.disclosure ?? classified.origin?.disclosure,
          category: reminderCategory(injectionOrigin?.disclosure ?? classified.origin?.disclosure),
          ownerPromptId: injectionOrigin?.ownerPromptId,
          taskId: classified.systemVariant === 'task' ? (classified.origin?.taskId ?? classified.taskNotification?.sourceId) : undefined,
          taskNotification: classified.taskNotification,
          hookEvent: classified.systemVariant === 'hook_result' ? classified.origin?.event : undefined,
        } satisfies SystemBlock);
      }
      break;
    case 'reminder':
      break;
  }
  blocks.push(...reminderBlocks(input.id, input.createdAt, classified.reminders, input.turnId,
    classified.origin?.kind === 'injection' || classified.origin?.variant !== undefined ? classified.origin : undefined, input.contentSource));
  return blocks;
}

function originFromTurnItem(item: unknown): PromptOriginLike | undefined {
  if (typeof item !== 'object' || item === null) return undefined;
  return unwrapOrigin((item as { origin?: PromptOriginLike }).origin);
}

function originFromFrame(frame: unknown): PromptOriginLike | undefined {
  return originFromRecord(frame);
}

function isUserVisibleOrigin(origin: PromptOriginLike | undefined): boolean {
  const unwrapped = unwrapOrigin(origin);
  const kind = unwrapped?.kind;
  if (kind === 'merged') return (unwrapped?.origins ?? []).some(isUserVisibleOrigin);
  if (isThreadWatchOrigin(unwrapped)) return false;
  return kind === 'user' || kind === 'peer_thread' || kind === 'bridged_peer' || kind === 'branch_fold' || kind === 'external_thread' || kind === 'unknown' || (kind === 'system_trigger' && unwrapped?.name === 'thread_create');
}

function identityFromTurnOrigin(origin: PromptOriginLike | undefined): {
  promptId?: string;
  userMessageId?: string;
} {
  const unwrapped = unwrapOrigin(origin);
  const payload =
    unwrapped !== undefined && typeof unwrapped.payload === 'object' && unwrapped.payload !== null
      ? (unwrapped.payload as Record<string, unknown>)
      : unwrapped !== undefined
        ? (unwrapped as unknown as Record<string, unknown>)
        : undefined;
  const promptId = typeof payload?.['promptId'] === 'string' ? payload['promptId'] : undefined;
  const userMessageId =
    typeof payload?.['userMessageId'] === 'string'
      ? payload['userMessageId']
      : typeof payload?.['user_message_id'] === 'string'
        ? payload['user_message_id']
        : undefined;
  return { promptId, userMessageId };
}

function turnMessageId(item: object): string | undefined {
  const message = (item as { readonly message?: { readonly messageId?: string } }).message;
  return message?.messageId;
}

function frameMessageId(frame: object): string | undefined {
  const part = (frame as { readonly part?: { readonly messageId?: string } }).part;
  return part?.messageId;
}

function shellCommandFromFrame(frame: {
  readonly input?: unknown;
  readonly inputText?: string;
}): string | undefined {
  const input = frame.input;
  const direct =
    typeof input === 'object' && input !== null
      ? (input as { readonly command?: unknown }).command
      : undefined;
  if (typeof direct === 'string' && direct.trim() !== '') return direct;
  const inputText = frame.inputText;
  if (typeof inputText !== 'string' || inputText.trim() === '') return undefined;
  try {
    const parsed = JSON.parse(inputText) as unknown;
    if (typeof parsed === 'object' && parsed !== null) {
      const parsedCommand = (parsed as { readonly command?: unknown }).command;
      if (typeof parsedCommand === 'string' && parsedCommand.trim() !== '') return parsedCommand;
    }
  } catch {
    return inputText;
  }
  return inputText;
}

/** Assistant text with no body, media, attachment, resource, or unread continuation is not a row. */
function assistantTextIsDisplay(frame: {
  readonly kind: string;
  readonly role?: string;
  readonly text?: string;
  readonly attachmentIds?: readonly string[];
  readonly contentRefs?: readonly unknown[];
  readonly resourceLink?: unknown;
}): boolean {
  if (frame.kind !== 'text' || frame.role !== 'assistant') return false;
  return (frame.text?.trim() ?? '') !== ''
    || (frame.attachmentIds?.length ?? 0) > 0
    || (frame.contentRefs?.length ?? 0) > 0
    || frame.resourceLink !== undefined;
}

function thinkingFrameIsDisplay(frame: {
  readonly kind: string;
  readonly text?: string;
  readonly contentRefs?: readonly unknown[];
}): boolean {
  if (frame.kind !== 'thinking') return false;
  return (frame.text?.trim() ?? '') !== '' || (frame.contentRefs?.length ?? 0) > 0;
}

function isLiveStreamingFrame(
  item: { readonly turnId: string; readonly state?: string },
  step: { readonly stepId: string; readonly state?: string },
  frame: { readonly frameId: string; readonly kind: string },
  lastOpenFrameId: string | undefined,
  phase: AgentTranscriptSnapshot['meta']['agent'] extends { phase?: infer P } ? P : unknown,
): boolean {
  if (item.state !== 'running' && item.state !== 'queued') return false;
  if (step.state !== 'running') return false;
  if (frame.kind !== 'text' && frame.kind !== 'thinking') return false;
  if (lastOpenFrameId !== frame.frameId) return false;
  if (phase === undefined || typeof phase !== 'object' || phase === null) return true;

  // The v1 compatibility projector cannot always recover canonical step IDs
  // and may emit an empty string. Compatibility metadata is advisory: a
  // non-empty identifier may narrow the selected frame, but an empty one must
  // not invalidate a canonical open frame.
  const live = phase as { kind?: string; turnId?: number | string; stepId?: string; stream?: string };
  const phaseStepId = typeof live.stepId === 'string' ? live.stepId.trim() : '';
  if (phaseStepId !== '' && phaseStepId !== step.stepId) return false;
  if (live.turnId !== undefined && !sameTurnId(String(live.turnId), item.turnId)) return false;

  if (live.kind === 'running') return true;
  if (live.kind !== 'streaming') return false;
  if (live.stream === 'assistant') return frame.kind === 'text';
  if (live.stream === 'thinking') return frame.kind === 'thinking';
  return false;
}

function mediaFromAttachmentIds(
  ids: readonly string[] | undefined,
  attachmentsById: ReadonlyMap<string, AgentTranscriptAttachment> | undefined,
  agentId?: string,
): readonly MediaRef[] | undefined {
  if (ids === undefined || ids.length === 0) return undefined;
  const media: MediaRef[] = [];
  for (const id of ids) {
    const attachment = attachmentsById?.get(id);
    if (attachment === undefined) {
      if (agentId !== undefined) media.push({ kind: 'file', detail: { agentId, attachmentId: id } });
      continue;
    }
    const source = attachment.source;
    const kind = attachment.mediaType.startsWith('video/')
      ? 'video'
      : attachment.mediaType.startsWith('image/')
        ? 'image'
        : attachment.mediaType.startsWith('audio/')
          ? 'audio'
          : 'file';
    // `image/*` is the adapter's placeholder, not a real type.
    const mime = attachment.mediaType.endsWith('/*') ? undefined : attachment.mediaType;
    const extra = { name: attachment.name, mime, size: attachment.size };
    const attachmentOriginalFileId = kind === 'image' ? attachment.originalFileId : undefined;
    if (source === undefined && attachment.detailRef !== undefined && agentId !== undefined) {
      media.push({
        kind,
        ...extra,
        ...(attachmentOriginalFileId !== undefined ? { originalFileId: attachmentOriginalFileId } : {}),
        detail: { agentId, attachmentId: attachment.attachmentId },
      });
      continue;
    }
    if (source?.kind === 'url' && kind !== 'file') {
      // Earlier user messages come back from history as `blobref:` / `kimi-file:`
      // urls; resolve them to session media instead of a dead <img src>.
      const ref = mediaRefFromUrl(kind, source.url, extra);
      const resolvedFileId = ref.blobHash !== undefined && agentId !== undefined ? `blobref:${agentId}:${ref.blobHash}` : ref.fileId;
      const originalFileId =
        attachmentOriginalFileId !== undefined && attachmentOriginalFileId !== resolvedFileId
          ? attachmentOriginalFileId
          : undefined;
      media.push({
        ...ref,
        ...(resolvedFileId !== undefined ? { fileId: resolvedFileId } : {}),
        ...(originalFileId !== undefined ? { originalFileId } : {}),
      });
      continue;
    }
    const fileId = source?.kind === 'file' || source?.kind === 'session_media' ? source.fileId : undefined;
    const originalFileId =
      attachmentOriginalFileId !== undefined && attachmentOriginalFileId !== fileId
        ? attachmentOriginalFileId
        : undefined;
    media.push({
      kind,
      url: source?.kind === 'url' ? source.url : undefined,
      fileId,
      ...(originalFileId !== undefined ? { originalFileId } : {}),
      ...extra,
    });
  }
  return media.length > 0 ? media : undefined;
}

function mediaWithPresentation(
  media: readonly MediaRef[] | undefined,
  presentation: UserBlock['presentation'],
  text?: string,
): readonly MediaRef[] | undefined {
  const refs = mergeMediaWithPresentation(media, presentation, text);
  return refs.length > 0 ? refs : undefined;
}

function engineQuestionItems(raw: unknown): QuestionItem[] {
  if (!Array.isArray(raw)) return [];
  const items: QuestionItem[] = [];
  for (const [index, value] of raw.entries()) {
    if (typeof value !== 'object' || value === null) continue;
    const item = value as Record<string, unknown> & { options?: unknown };
    const options = Array.isArray(item.options) ? item.options : [];
    items.push({
      id: typeof item['id'] === 'string' ? item['id'] : `q_${index}`,
      header: typeof item['header'] === 'string' ? item['header'] : undefined,
      question: typeof item['question'] === 'string' ? item['question'] : '',
      body: typeof item['body'] === 'string' ? item['body'] : undefined,
      options: options.flatMap((option, optionIndex) => {
        if (typeof option !== 'object' || option === null) return [];
        const record = option as Record<string, unknown>;
        return [
          {
            id: typeof record['id'] === 'string' ? record['id'] : `opt_${index}_${optionIndex}`,
            label: typeof record['label'] === 'string' ? record['label'] : '',
            description: typeof record['description'] === 'string' ? record['description'] : undefined,
          },
        ];
      }),
      multi_select: (item['multi_select'] ?? item['multiSelect']) === true ? true : undefined,
      allow_other: (item['allow_other'] ?? item['allowOther']) === true ? true : undefined,
    });
  }
  return items;
}

function originAgentFromInteraction(interaction: AgentTranscriptInteraction): string | undefined {
  const origin = interaction.origin;
  if (typeof origin === 'string' && origin !== '') return origin;
  if (typeof origin === 'object' && origin !== null) {
    const record = origin as Record<string, unknown>;
    if (typeof record['agentId'] === 'string') return record['agentId'];
    if (typeof record['agent_id'] === 'string') return record['agent_id'];
  }
  const request = interaction.request;
  if (typeof request === 'object' && request !== null) {
    const record = request as Record<string, unknown>;
    if (typeof record['agentId'] === 'string') return record['agentId'];
    if (typeof record['agent_id'] === 'string') return record['agent_id'];
    if (typeof record['originAgentId'] === 'string') return record['originAgentId'];
  }
  return undefined;
}

function recordString(record: Record<string, unknown>, ...keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return undefined;
}

function turnNumberOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const match = /^t?(\d+)$/.exec(value);
    if (match?.[1] !== undefined) return Number(match[1]);
  }
  return undefined;
}

function interactionTurnNumber(
  interaction: AgentTranscriptInteraction,
  request: Record<string, unknown>,
): number | undefined {
  const origin =
    typeof interaction.origin === 'object' && interaction.origin !== null
      ? (interaction.origin as Record<string, unknown>)
      : undefined;
  const anchor =
    typeof interaction.anchor === 'object' && interaction.anchor !== null
      ? (interaction.anchor as Record<string, unknown>)
      : undefined;
  return (
    turnNumberOf(request['turnId'] ?? request['turn_id']) ??
    turnNumberOf(origin?.['turnId'] ?? origin?.['turn_id']) ??
    turnNumberOf(anchor?.['turnId'] ?? anchor?.['turn_id'])
  );
}

export function interactionToBlock(interaction: AgentTranscriptInteraction, agentId: string): Block | undefined {
  const originAgentId = originAgentFromInteraction(interaction);
  if (interaction.interactionKind === 'approval') {
    const request =
      typeof interaction.request === 'object' && interaction.request !== null
        ? (interaction.request as Record<string, unknown>)
        : {};
    const turnId = interactionTurnNumber(interaction, request);
    const toolCallId =
      interaction.toolCallId ?? recordString(request, 'toolCallId', 'tool_call_id') ?? interaction.interactionId;
    const createdAt = recordString(request, 'createdAt', 'created_at') ?? '';
    const expiresAt = recordString(request, 'expiresAt', 'expires_at') ?? createdAt;
    const display = request['display'] ?? request['toolInputDisplay'] ?? request['tool_input_display'];
    const summary = typeof display === 'string' ? display : typeof display === 'object' && display !== null
      ? recordString(display as Record<string, unknown>, 'summary', 'command') : undefined;
    const contentRefs = (interaction as { readonly contentRefs?: readonly ContentRef[] }).contentRefs;
    const requestContentPending = contentRefs?.some(({ path }) =>
      path[0] === 'request' && (path.length === 1 || ['display', 'toolInputDisplay', 'tool_input_display'].includes(String(path[1]))),
    );
    return {
      kind: 'approval',
      id: `approval-${interaction.interactionId}`,
      request: {
        approval_id: interaction.interactionId,
        session_id: recordString(request, 'sessionId', 'session_id') ?? '',
        turn_id: turnId,
        tool_call_id: toolCallId,
        tool_name: recordString(request, 'toolName', 'tool_name', 'sender') ?? 'tool',
        action: recordString(request, 'action', 'description') ?? summary ?? recordString(request, 'command') ?? 'Approve the action',
        tool_input_display: display,
        approval_rule: recordString(request, 'approvalRule', 'approval_rule'),
        // Non-secret SSH card fields (login / host_key); absent on other approvals.
        ...(typeof request['ssh'] === 'object' && request['ssh'] !== null
          ? { ssh: request['ssh'] as NonNullable<ApprovalRequest['ssh']> }
          : {}),
        created_at: createdAt,
        expires_at: expiresAt,
      },
      resolution:
        interaction.state === 'pending'
          ? undefined
          : (() => {
              const response =
                typeof interaction.response === 'object' && interaction.response !== null
                  ? (interaction.response as Record<string, unknown>)
                  : undefined;
              const feedback = response === undefined ? undefined : recordString(response, 'feedback');
              const selectedLabel =
                response === undefined ? undefined : recordString(response, 'selectedLabel', 'selected_label');
              return {
                decision:
                  interaction.state === 'approved' ||
                  interaction.state === 'rejected' ||
                  interaction.state === 'cancelled'
                    ? interaction.state
                    : 'resolved_elsewhere',
                resolvedAt:
                  response === undefined
                    ? createdAt
                    : recordString(response, 'resolvedAt', 'resolved_at') ?? createdAt,
                ...(interaction.reviewer !== undefined ? { reviewer: interaction.reviewer } : {}),
                ...(feedback !== undefined && feedback.trim() !== '' ? { feedback: feedback.trim() } : {}),
                ...(selectedLabel !== undefined && selectedLabel.trim() !== '' ? { selectedLabel: selectedLabel.trim() } : {}),
              };
            })(),
      requestContentPending: requestContentPending || undefined,
      originAgentId,
      originUnknown: originAgentId === undefined && agentId === MAIN_AGENT_ID,
    } satisfies ApprovalBlock;
  }
  if (interaction.interactionKind === 'question') {
    const request =
      typeof interaction.request === 'object' && interaction.request !== null
        ? (interaction.request as Record<string, unknown>)
        : {};
    const turnId = interactionTurnNumber(interaction, request);
    const createdAt = recordString(request, 'createdAt', 'created_at') ?? '';
    const questions = engineQuestionItems(request['questions']);
    const response = typeof interaction.response === 'object' && interaction.response !== null
      ? interaction.response as Record<string, unknown> : {};
    const at = recordString(response, 'resolvedAt', 'resolved_at', 'dismissed_at') ?? createdAt;
    return {
      kind: 'question',
      id: `question-${interaction.interactionId}`,
      request: {
        question_id: interaction.interactionId,
        session_id: recordString(request, 'sessionId', 'session_id') ?? '',
        turn_id: turnId,
        tool_call_id: interaction.toolCallId ?? recordString(request, 'toolCallId', 'tool_call_id'),
        questions,
        created_at: createdAt,
      },
      outcome:
        interaction.state === 'pending'
          ? undefined
          : response['cancelled'] === true
            ? { kind: 'cancelled', at, reason: recordString(response, 'reason') }
            : interaction.state === 'answered'
              ? { kind: 'answered', at, answers: questionAnswerTexts(questions, response['answers']) }
              : interaction.state === 'dismissed'
              ? { kind: 'dismissed', at }
              : { kind: 'expired' },
      originAgentId,
      originUnknown: originAgentId === undefined && agentId === MAIN_AGENT_ID,
    } satisfies QuestionBlock;
  }
  return undefined;
}

const HIDDEN_MARKERS = new Set(['undo', 'clear', 'cron.fired', 'agent_message.delivered']);
const MARKER_SUMMARY_KEYS = {
  compaction: 'transcript.marker.compaction',
  'context.clear': 'transcript.marker.contextClear',
  hook: 'transcript.marker.hook',
  skill: 'transcript.marker.skill',
  notice: 'transcript.marker.notice',
  cron: 'transcript.marker.cron',
  cron_fired: 'transcript.marker.cron',
  goal: 'transcript.marker.goal',
  'plan.revision': 'transcript.marker.planRevision',
  'plan.enter': 'transcript.marker.planEnter',
  'plan.exit': 'transcript.marker.planExit',
  interruption: 'transcript.marker.interruption',
  'model.switch': 'transcript.marker.modelSwitch',
  'branch.base': 'transcript.marker.branchBase',
} as const satisfies Record<string, I18nKey>;

/**
 * Engine markers that are emitted on every engine state change. When their
 * payload states no fact the timeline would lose, they are dropped whole
 * rather than rendered as their own marker name.
 */
const SILENT_EXECUTOR_MARKERS: ReadonlySet<string> = new Set(['executor.session', 'executor.usage']);

/** Project durable external-engine marker payloads into timeline notes. */
function executorNoteOf(marker: string, payload: Record<string, unknown> | undefined): NoticeBlock['executor'] {
  switch (marker) {
    case 'executor.degradation': {
      const raw = payload?.['value'];
      const value = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : undefined;
      return { kind: 'unknown',
        updateType: typeof value?.['updateType'] === 'string' ? value['updateType'] : undefined,
        method: typeof value?.['method'] === 'string' ? value['method'] : undefined,
        payload: value?.['payload'] };
    }
    case 'executor.compaction':
      return { kind: 'compaction' };
    case 'executor.diff': {
      const value = payload?.['value'];
      return typeof value === 'string' ? { kind: 'diff', diff: value } : { kind: 'unknown' };
    }
    case 'executor.prompt.delivery': {
      const method = payload?.['method'];
      const status = payload?.['status'];
      if ((method !== 'native_steer' && method !== 'next_turn_preamble' && method !== 'undelivered')
        || (status !== 'delivered' && status !== 'queued' && status !== 'undelivered')) return undefined;
      const origin = payload?.['origin'];
      return { kind: 'hint', method, status, ...(typeof origin === 'string' ? { origin } : {}) };
    }
    case 'executor.usage': {
      const value = objectRecord(payload?.['value']);
      const used = value?.['used'];
      if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return undefined;
      const size = value?.['size'];
      return { kind: 'usage', used,
        size: typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : undefined };
    }
    case 'executor.session': {
      const value = objectRecord(payload?.['value']);
      const meta = objectRecord(value?.['meta']);
      const dropped = objectRecord(meta?.['imageDropped']);
      const reason = dropped?.['reason'];
      const notes = Array.isArray(dropped?.['notes'])
        ? dropped['notes'].filter((note): note is string => typeof note === 'string' && note !== '')
        : undefined;
      const droppedImage = dropped === undefined ? undefined : {
        reason: typeof reason === 'string' && reason !== '' ? reason : undefined,
        notes: notes === undefined || notes.length === 0 ? undefined : notes,
      };
      const model = meta?.['actualModel'];
      const observed = typeof model === 'string' && model !== '' ? {
        source: typeof meta?.['source'] === 'string' ? meta['source'] : undefined,
        model,
        provider: typeof meta?.['modelProvider'] === 'string' && meta['modelProvider'] !== '' ? meta['modelProvider'] : undefined,
        version: typeof meta?.['agentVersion'] === 'string' && meta['agentVersion'] !== '' ? meta['agentVersion'] : undefined,
      } : undefined;
      if (droppedImage === undefined && observed === undefined) return undefined;
      return { kind: 'session', observed, droppedImage };
    }
    default:
      return undefined;
  }
}

/** An object payload, or undefined for anything else (including arrays). */
function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Project a durable `external.text` record: the client's own saved text. */
function externalTextNoteOf(
  markerId: string,
  payload: Record<string, unknown> | undefined,
): NoticeBlock['externalText'] {
  if (payload === undefined) return undefined;
  const recordId = payload['recordId'];
  const text = payload['text'];
  const kind = payload['kind'];
  const source = payload['source'];
  if (typeof recordId !== 'string' || typeof text !== 'string' || text.trim() === '') return undefined;
  if (kind !== 'note' && kind !== 'user_excerpt' && kind !== 'assistant_excerpt' && kind !== 'handoff') return undefined;
  if (typeof source !== 'object' || source === null) return undefined;
  const sourceRecord = source as Record<string, unknown>;
  const driver = sourceRecord['driver'];
  const connectionId = sourceRecord['connectionId'];
  const clientName = sourceRecord['clientName'];
  const sessionRef = sourceRecord['sessionRef'];
  if (driver !== 'external' || typeof connectionId !== 'string'
    || typeof clientName !== 'string' || typeof sessionRef !== 'string') return undefined;
  const title = payload['title'];
  const sourceUrl = payload['sourceUrl'];
  const clientTime = payload['clientTime'];
  const turn = payload['turnId'];
  return {
    recordId,
    markerId,
    kind,
    text,
    title: typeof title === 'string' ? title : undefined,
    sourceUrl: typeof sourceUrl === 'string' ? sourceUrl : undefined,
    clientTime: typeof clientTime === 'string' ? clientTime : undefined,
    source: { driver, connectionId, clientName, sessionRef },
    turn: typeof turn === 'number' ? turn : undefined,
  };
}

function extractCompactionSummary(record: Record<string, unknown> | undefined): string | undefined {
  if (record === undefined) return undefined;
  for (const key of ['summary', 'contextSummary'] as const) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const content = (value as { content?: unknown }).content;
      if (typeof content === 'string' && content.trim() !== '') return content;
      if (Array.isArray(content)) {
        const text = content
          .map((part) => (typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : undefined))
          .filter((part): part is string => part !== undefined && part !== '')
          .join('\n');
        if (text.trim() !== '') return text;
      }
    }
  }
  return undefined;
}

function noticeFrameErrorDetails(detail: unknown): string | undefined {
  if (detail === undefined || detail === null) return undefined;
  if (typeof detail === 'string') return detail.trim() === '' ? undefined : detail;
  if (typeof detail === 'object') {
    const record = detail as Record<string, unknown>;
    const rawDetails = typeof record['errorDetails'] === 'string' && record['errorDetails'].trim() !== ''
      ? record['errorDetails']
      : undefined;
    const siblingEntries = Object.entries(record).filter(
      ([key, value]) => key !== 'errorDetails' && value !== undefined && value !== null && value !== '',
    );
    if (rawDetails !== undefined && siblingEntries.length === 0) {
      return rawDetails;
    }
    try {
      const json = JSON.stringify(detail, null, 2);
      return json === undefined || json === '{}' || json === '[]' ? rawDetails : json;
    } catch {
      return rawDetails;
    }
  }
  if (typeof detail === 'number' || typeof detail === 'boolean' || typeof detail === 'bigint') return String(detail);
  return undefined;
}

function extractCompactionMetrics(record: Record<string, unknown> | undefined): NoticeBlock['compactionMetrics'] {
  if (record === undefined) return undefined;
  const num = (key: string): number | undefined => {
    const value = record[key];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
  };
  const beforeTokens = num('beforeTokens') ?? num('tokensBefore');
  const afterTokens = num('afterTokens') ?? num('tokensAfter');
  const beforeMessages = num('beforeMessages') ?? num('messagesBefore');
  const afterMessages = num('afterMessages') ?? num('messagesAfter');
  const hasTokens = beforeTokens !== undefined && afterTokens !== undefined;
  const hasMessages = beforeMessages !== undefined && afterMessages !== undefined;
  if (!hasTokens && !hasMessages) return undefined;
  return {
    beforeTokens: hasTokens ? beforeTokens : undefined,
    afterTokens: hasTokens ? afterTokens : undefined,
    beforeMessages: hasMessages ? beforeMessages : undefined,
    afterMessages: hasMessages ? afterMessages : undefined,
  };
}

function markerToBlock(item: {
  markerId: string;
  marker: string;
  at?: string;
  payload?: unknown;
  contentRefs?: readonly import('@kiki/transcript').ContentRef[];
}): Block | undefined {
  if (HIDDEN_MARKERS.has(item.marker)) return undefined;
  const summaryKey = MARKER_SUMMARY_KEYS[item.marker as keyof typeof MARKER_SUMMARY_KEYS];
  const payload = item.payload;
  const payloadRecord = typeof payload === 'object' && payload !== null
    ? payload as Record<string, unknown>
    : undefined;
  const base = {
    kind: 'notice' as const,
    id: `agent-marker-${item.markerId}`,
    markerKind: item.marker,
    tone: 'neutral' as const,
    createdAt: item.at,
    turnId: normalizeTurnId(payloadRecord?.['turnId']),
  };

  if (item.marker === 'context.clear') {
    return {
      ...base,
      text: item.marker,
      i18n: { key: 'transcript.marker.contextClear' },
    };
  }

  if (item.marker === 'plan.revision') {
    const version = typeof payloadRecord?.['version'] === 'number' && Number.isFinite(payloadRecord['version'])
      ? payloadRecord['version']
      : undefined;
    const path = typeof payloadRecord?.['path'] === 'string' && payloadRecord['path'] !== ''
      ? payloadRecord['path']
      : undefined;
    const id = typeof payloadRecord?.['id'] === 'string' && payloadRecord['id'] !== ''
      ? payloadRecord['id']
      : undefined;
    return {
      ...base,
      text: item.marker,
      planRevision: version !== undefined || path !== undefined || id !== undefined ? { version, path, id } : undefined,
      i18n: version !== undefined
        ? { key: 'transcript.marker.planRevisionVersion', params: { version } }
        : { key: 'transcript.marker.planRevision' },
    };
  }

  if (item.marker === 'goal') {
    const change = payloadRecord?.['change'];
    if (typeof change === 'object' && change !== null && 'kind' in change &&
      (change.kind === 'created' || change.kind === 'updated' || change.kind === 'paused' ||
        change.kind === 'resumed' || change.kind === 'blocked' || change.kind === 'completed' || change.kind === 'cleared')) {
      return { ...base, text: item.marker, i18n: { key: 'transcript.marker.goal' },
        goalChange: { kind: change.kind,
          reason: 'reason' in change && typeof change.reason === 'string' ? change.reason : undefined,
          actor: 'actor' in change && typeof change.actor === 'string' ? change.actor : undefined } };
    }
    if (payloadRecord?.['type'] === 'goal.update' &&
      !['objective', 'completionCriterion', 'status', 'budgetLimits', 'followUpTiming'].some((key) => key in payloadRecord)) return undefined;
  }

  if (item.marker === 'branch.base') {
    const seedMode = payloadRecord?.['seedMode'];
    const sourceAgentId = typeof payloadRecord?.['sourceAgentId'] === 'string' ? payloadRecord['sourceAgentId'] : 'main';
    const inheritedMessages = typeof payloadRecord?.['inheritedMessages'] === 'number' ? payloadRecord['inheritedMessages'] : 0;
    const baseTurnId = typeof payloadRecord?.['baseTurnId'] === 'number' ? payloadRecord['baseTurnId'] : undefined;
    const mode = seedMode === 'fresh' || seedMode === 'compact' || seedMode === 'verbatim' ? seedMode : 'fresh';
    const key: I18nKey = mode === 'verbatim' ? 'transcript.marker.branchBase.verbatim'
      : mode === 'compact' ? 'transcript.marker.branchBase.compact'
      : 'transcript.marker.branchBase.fresh';
    return {
      ...base,
      text: item.marker,
      branchBase: { seedMode: mode, sourceAgentId, inheritedMessages, baseTurnId },
      i18n: { key, params: { source: sourceAgentId } },
    };
  }

  if (item.marker === 'model.switch') {
    const from = payloadRecord?.['from'];
    const to = payloadRecord?.['to'];
    const operationId = payloadRecord?.['operationId'];
    const mode = payloadRecord?.['mode'];
    const state = payloadRecord?.['state'];
    const hasStructuredHint = operationId !== undefined || mode !== undefined || state !== undefined;
    if (typeof from !== 'string' || typeof to !== 'string') {
      if (hasStructuredHint) {
        return {
          ...base,
          markerKind: 'model.switch.uncertain',
          text: item.marker,
          i18n: { key: 'transcript.marker.modelSwitchUncertain' },
        };
      }
      return undefined;
    }
    const error = payloadRecord?.['error'];
    const validStructured = typeof operationId === 'string' &&
      (mode === 'direct' || mode === 'compact' || mode === 'fresh') &&
      (state === 'pending' || state === 'preparing' || state === 'completed' || state === 'failed' || state === 'cancelled');
    if (hasStructuredHint && !validStructured) {
      return {
        ...base,
        markerKind: 'model.switch.uncertain',
        modelSwitchFrom: from,
        modelSwitchTo: to,
        text: item.marker,
        i18n: { key: 'transcript.marker.modelSwitchUncertain' },
      };
    }
    const modelSwitch: NoticeBlock['modelSwitch'] = validStructured
      ? { operationId, mode, state, from, to,
        change: payloadRecord?.['change'] === 'effort' ? 'effort' : from !== to ? 'model' : mode !== 'direct' ? 'context' : operationId.startsWith('resume:') ? 'resume' : 'binding',
        summaryGenerated: typeof payloadRecord?.['summaryGenerated'] === 'boolean' ? payloadRecord['summaryGenerated'] : undefined,
        windowEpoch: typeof payloadRecord?.['windowEpoch'] === 'number' ? payloadRecord['windowEpoch'] : undefined,
        error: typeof error === 'object' && error !== null && 'code' in error && 'message' in error && typeof error.code === 'string' && typeof error.message === 'string'
          ? { code: error.code, message: error.message } : undefined } : undefined;
    return { ...base, text: item.marker, modelSwitch, modelSwitchFrom: from, modelSwitchTo: to,
      i18n: modelSwitch === undefined || modelSwitch.state === 'completed' ? {
        key: from !== to ? 'transcript.marker.modelSwitch' : modelSwitch?.change === 'effort' ? 'transcript.modelSwitch.done.effort'
          : modelSwitch?.change === 'resume' ? 'transcript.modelSwitch.done.resume' : 'transcript.modelSwitch.done.binding', params: { from, to },
      } : undefined };
  }

  // Older live snapshots append activation receipts outside the turn. The
  // delivered skill frame already owns their content and in-turn position.
  if (item.marker === 'skill' && typeof payloadRecord?.['activationId'] === 'string'
    && payloadRecord?.['text'] === undefined) return undefined;

  // Skill activation payloads may contain the complete loaded skill document.
  // The marker is timeline chrome, not a second copy of that document.
  if (item.marker === 'skill' && summaryKey !== undefined) {
    return {
      ...base,
      text: item.marker,
      i18n: { key: summaryKey },
    };
  }

  // External-engine runtime facts (payload = the durable wire record, like
  // `executor.degradation`): a quiet line in the engine's turn, never a banner.
  const executorNote = executorNoteOf(item.marker, payloadRecord);
  if (executorNote !== undefined) return { ...base, text: item.marker, executor: executorNote };
  // Engine state that repeats (a context reading, a title echo) states nothing
  // the first time round, so it states nothing here either: the row would only
  // be its own marker name.
  if (SILENT_EXECUTOR_MARKERS.has(item.marker)) return undefined;

  // Text the client saved on purpose. It carries its own body, kind and
  // source, so the row can show the record instead of the marker's name.
  if (item.marker === 'external.text') {
    const externalText = externalTextNoteOf(item.markerId, payloadRecord);
    if (externalText !== undefined) return { ...base, text: externalText.text, externalText };
  }

  // Text the client saved on purpose. It carries its own body, kind and
  // source, so the row can show the record instead of the marker's name.
  if (item.marker === 'external.text') {
    const externalText = externalTextNoteOf(item.markerId, payloadRecord);
    if (externalText !== undefined) return { ...base, text: externalText.text, externalText };
  }
  // Engine state that repeats (a context reading, a title echo) states nothing
  // the first time round, so it states nothing here either: the row would only
  // be its own marker name.
  if (SILENT_EXECUTOR_MARKERS.has(item.marker)) return undefined;

  if (item.marker === 'compaction') {
    const result = payloadRecord?.['result'];
    const committed = typeof result === 'object' && result !== null ? result as Record<string, unknown> : payloadRecord;
    const summary = extractCompactionSummary(committed) ?? extractCompactionSummary(payloadRecord);
    const summaryPending = item.contentRefs?.some((ref) => ref.path[0] === 'payload') === true;
    const fallbackFrom = committed?.['fallbackFrom'];
    const key = committed?.['strategy'] === 'relay'
      ? fallbackFrom === 'summarize' ? 'transcript.marker.compactionRescue' : 'transcript.marker.compactionFresh'
      : committed?.['strategy'] === 'summarize'
        ? fallbackFrom === 'relay' ? 'transcript.marker.compactionFallback' : 'transcript.marker.compactionSummarize'
        : 'transcript.marker.compaction';
    const reasonCodes = Array.isArray(committed?.['reasonCodes'])
      ? committed['reasonCodes'].filter((code): code is string => typeof code === 'string')
      : undefined;
    const rawPhase = payloadRecord?.['phase'];
    const phase: NoticeBlock['compactionPhase'] = rawPhase === 'started' || rawPhase === 'blocked' ? 'running'
      : rawPhase === 'queued' || rawPhase === 'running' || rawPhase === 'failed' || rawPhase === 'cancelled' || rawPhase === 'interrupted' ? rawPhase
      : rawPhase === 'completed' || rawPhase === undefined ? 'completed' : 'interrupted';
    const reason = typeof payloadRecord?.['reason'] === 'string' ? payloadRecord['reason'] : undefined;
    const effectivePhase = phase === 'cancelled' && reason !== undefined ? 'failed' : phase;
    const stateKey: I18nKey = effectivePhase === 'running' ? 'transcript.marker.compactionRunning'
      : effectivePhase === 'queued' ? 'transcript.marker.compactionQueued'
      : effectivePhase === 'failed' ? 'transcript.marker.compactionFailed'
      : effectivePhase === 'cancelled' ? 'transcript.marker.compactionCancelled'
      : effectivePhase === 'interrupted' ? 'transcript.marker.compactionInterrupted' : key;
    const compactionMetrics = effectivePhase === 'completed'
      ? (extractCompactionMetrics(committed) ?? extractCompactionMetrics(payloadRecord))
      : undefined;
    return {
      ...base,
      markerId: item.markerId,
      summary,
      summaryPending: summaryPending || undefined,
      compactionMetrics,
      text: item.marker,
      tone: effectivePhase === 'failed' ? 'danger' : base.tone,
      i18n: { key: stateKey },
      reasonCodes,
      compactionPhase: effectivePhase,
      compactionFailure: reason,
      compactionHistory: effectivePhase === 'completed' ? [{
        id: base.id,
        markerId: item.markerId,
        createdAt: item.at,
        startedAt: typeof payloadRecord?.['startedAt'] === 'string' ? payloadRecord['startedAt'] : undefined,
        source: payloadRecord?.['source'] === 'auto' || payloadRecord?.['source'] === 'manual' ? payloadRecord['source'] : undefined,
        reasonCodes,
        summary,
        summaryPending: summaryPending || undefined,
      }] : undefined,
    };
  }

  const text =
    typeof payload === 'string'
      ? payload
      : typeof payloadRecord?.['text'] === 'string'
        ? payloadRecord['text']
        : typeof payloadRecord?.['message'] === 'string'
          ? payloadRecord['message']
          : undefined;
  const noticeTone = payloadRecord?.['level'] === 'error' ? 'danger' as const : base.tone;
  if (text !== undefined && text.trim() !== '') return { ...base, tone: noticeTone, text };
  if (summaryKey === undefined) return { ...base, text: item.marker };
  return {
    ...base,
    text: item.marker,
    i18n: { key: summaryKey },
  };
}

function isPromptContentPart(value: unknown): value is MessageContentPart {
  if (typeof value !== 'object' || value === null || !('type' in value)) return false;
  const type = (value as { type?: unknown }).type;
  return (
    type === 'text' ||
    type === 'image' ||
    type === 'video' ||
    type === 'audio' ||
    type === 'file' ||
    type === 'thinking' ||
    type === 'tool_use' ||
    type === 'tool_result'
  );
}

type MessageContentPart = Parameters<typeof mediaFromContentParts>[0][number];

function promptContentParts(content: unknown): MessageContentPart[] {
  if (!Array.isArray(content)) return [];
  return content.filter(isPromptContentPart);
}

function clampPartTextPresentation(presentation: TextPresentation | undefined, totalLength: number): TextPresentation | undefined {
  if (presentation === undefined) return undefined;
  const spans = presentation.spans
    .filter((span) => span.end > 0 && span.start < totalLength)
    .map((span) => {
      const start = Math.max(0, span.start);
      const end = Math.min(totalLength, span.end);
      return start === span.start && end === span.end ? span : { ...span, start, end };
    })
    .filter((span) => span.end > span.start);
  return spans.length > 0 ? { spans } : undefined;
}

function extractPromptTextParts(content: unknown, contentRefs?: readonly ContentRef[]): UserBlock['promptTextParts'] {
  if (!Array.isArray(content)) return undefined;
  const hasPartPresentations = content.some(
    (part) => isPromptContentPart(part) && part.type === 'text' && (part as { readonly presentation?: unknown }).presentation !== undefined,
  );
  const entries: {
    partIndex: number;
    text: string;
    offset: number;
    totalLength: number;
    hasOwnPresentation: boolean;
    presentation?: TextPresentation;
  }[] = [];
  let offset = 0;
  for (let index = 0; index < content.length; index += 1) {
    const part = content[index];
    if (isPromptContentPart(part) && part.type === 'text') {
      const textRef = contentRefs?.find(
        (ref) => ref.kind === 'text' && ref.path.length === 3 && ref.path[0] === 'content' && ref.path[1] === index && ref.path[2] === 'text',
      );
      const totalLength = textRef !== undefined ? Math.max(part.text.length, textRef.total) : part.text.length;
      const presentation = clampPartTextPresentation(
        readTextPresentation((part as { readonly presentation?: unknown }).presentation),
        totalLength,
      );
      entries.push({ partIndex: index, text: part.text, offset, totalLength, hasOwnPresentation: hasPartPresentations, presentation });
      offset += totalLength + 1;
    }
  }
  return entries.length > 1 ? entries : undefined;
}

function spawnInstructionFromToolArgs(args: unknown, agentId: string): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined;
  const record = args as Record<string, unknown>;
  const prompt = record['prompt'] ?? record['instruction'];
  if (typeof prompt === 'string' && prompt.trim() !== '') return prompt.trim();
  const resumeMap = record['resume_agent_ids'];
  if (typeof resumeMap === 'object' && resumeMap !== null) {
    const resumed = (resumeMap as Record<string, unknown>)[agentId];
    if (typeof resumed === 'string' && resumed.trim() !== '') return resumed.trim();
  }
  const template = record['prompt_template'];
  if (typeof template === 'string' && template.trim() !== '') return template.trim();
  return undefined;
}

function mapTaskState(state: string): SubagentBlock['status'] {
  if (state === 'running') return 'running';
  if (state === 'failed' || state === 'lost' || state === 'timed_out') return 'failed';
  if (state === 'killed' || state === 'cancelled') return 'cancelled';
  if (state === 'completed') return 'completed';
  if (state === 'suspended') return 'suspended';
  return 'unknown';
}

/**
 * Text of a structured command output ({ stdout, stderr, text }). A failed
 * command leads with stderr (the failure); a successful one with stdout.
 */
function shellObjectOutput(output: unknown, failed: boolean): string | undefined {
  if (typeof output !== 'object' || output === null) return undefined;
  const record = output as Record<string, unknown>;
  const pick = (key: string): string | undefined => {
    const value = record[key];
    return typeof value === 'string' && value !== '' ? value : undefined;
  };
  const order = failed ? ['stderr', 'stdout', 'text'] : ['stdout', 'stderr', 'text'];
  for (const key of order) {
    const value = pick(key);
    if (value !== undefined) return value;
  }
  return failed ? describeError(output) : undefined;
}

function presentText(value: string | undefined): string | undefined {
  return value !== undefined && value !== '' ? value : undefined;
}

export function snapshotSubagentAgentId(subagent: SnapshotSubagent): string {
  return presentText(subagent.agent_id) ?? subagent.id;
}

/**
 * Status a snapshot row asserts for a block with no status evidence of its
 * own. A row kept after disposal (`live: false`) is not a live run, so it
 * never promotes the block to an active status.
 */
function mapSnapshotSubagentStatus(subagent: SnapshotSubagent): SubagentBlock['status'] {
  const status = subagent.activity_status ?? (subagent.subagent_phase === 'suspended' ? 'suspended' : mapTaskState(subagent.status));
  return subagent.live === false && (status === 'running' || status === 'suspended') ? 'unknown' : status;
}

function overlaySubagentBlock(block: SubagentBlock, snapshot: SnapshotSubagent): SubagentBlock {
  const snapshotCount = snapshot.tool_call_count;
  const snapshotName =
    presentText(snapshot.label) ?? presentText(snapshot.description) ?? presentText(snapshot.profile);
  return {
    ...block,
    label: block.label ?? presentText(snapshot.label),
    name: block.name !== block.subagentId ? block.name : snapshotName ?? block.name,
    model: block.model ?? presentText(snapshot.model),
    thinkingEffort: block.thinkingEffort ?? presentText(snapshot.thinking_effort),
    thinkingEffortExplicit: block.thinkingEffortExplicit ?? snapshot.thinking_effort_explicit,
    executorId: block.executorId ?? presentText(snapshot.executor_id),
    executorProtocol: block.executorProtocol ?? presentText(snapshot.executor_protocol),
    status: block.status === 'unknown' ? mapSnapshotSubagentStatus(snapshot) : block.status,
    description: block.description ?? presentText(snapshot.description),
    parentToolCallId: block.parentToolCallId ?? presentText(snapshot.parent_tool_call_id),
    parentAgentId: block.parentAgentId ?? presentText(snapshot.parent_agent_id),
    startedAt: block.startedAt ?? presentText(snapshot.started_at),
    endedAt: block.endedAt ?? presentText(snapshot.completed_at),
    summary: block.summary ?? presentText(snapshot.output_preview),
    toolCallCount:
      snapshotCount === undefined ? block.toolCallCount : Math.max(block.toolCallCount, snapshotCount),
    toolCallCountKnown: snapshotCount === undefined ? block.toolCallCountKnown : true,
  };
}

const snapshotSubagentsByIdCache = new WeakMap<readonly SnapshotSubagent[], Map<string, SnapshotSubagent>>();

export function overlaySnapshotSubagentFields(
  blocks: readonly Block[],
  snapshotSubagents: readonly SnapshotSubagent[] | undefined,
): Block[] {
  if (snapshotSubagents === undefined || snapshotSubagents.length === 0) return blocks as Block[];
  let hasSubagentBlock = false;
  for (const block of blocks) {
    if (block.kind === 'subagent') {
      hasSubagentBlock = true;
      break;
    }
  }
  if (!hasSubagentBlock) return blocks as Block[];
  let byId = snapshotSubagentsByIdCache.get(snapshotSubagents);
  if (byId === undefined) {
    byId = new Map<string, SnapshotSubagent>();
    for (const subagent of snapshotSubagents) {
      const id = snapshotSubagentAgentId(subagent);
      if (id !== '') byId.set(id, subagent);
    }
    snapshotSubagentsByIdCache.set(snapshotSubagents, byId);
  }
  if (byId.size === 0) return [...blocks];
  return blocks.map((block) => {
    if (block.kind !== 'subagent') return block;
    const snapshot = byId.get(block.subagentId);
    return snapshot === undefined ? block : overlaySubagentBlock(block, snapshot);
  });
}

function timestampMs(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function blockTimelineMs(block: Block): number | undefined {
  switch (block.kind) {
    case 'user':
    case 'assistant':
    case 'thinking':
    case 'system':
    case 'system-reminder':
    case 'skill':
      return timestampMs(block.createdAt);
    case 'tool':
    case 'message':
      return block.startedAt !== undefined && block.startedAt > 0 ? block.startedAt : undefined;
    case 'subagent':
      return timestampMs(block.startedAt);
    case 'subagent-event':
      return timestampMs(block.at);
    case 'approval':
      return timestampMs(block.request.created_at);
    case 'question':
      return timestampMs(block.request.created_at);
    case 'shell':
      return block.startedAt !== undefined && block.startedAt > 0 ? block.startedAt : undefined;
    case 'notice':
      return timestampMs(block.createdAt);
  }
}

export function normalizeTurnId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return `t${value}`;
  if (typeof value !== 'string' || value === '') return undefined;
  return value.startsWith('t') ? value : `t${value}`;
}

function sameTurnId(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return false;
  return normalizeTurnId(left) === normalizeTurnId(right);
}

function blockTurnId(block: Block): string | undefined {
  switch (block.kind) {
    case 'user':
    case 'assistant':
    case 'thinking':
    case 'system':
    case 'system-reminder':
    case 'skill':
    case 'tool':
    case 'message':
    case 'shell':
    case 'notice':
      return block.turnId;
    case 'subagent':
      return block.parentTurnId;
    case 'subagent-event':
      return block.turnId;
    case 'approval':
      return normalizeTurnId(block.request.turn_id);
    case 'question':
      return normalizeTurnId(block.request.turn_id);
  }
}

function compareTimelineIds(left: string, right: string): number {
  return left === right ? 0 : left < right ? -1 : 1;
}

function compareTimedBlocks(left: Block, right: Block): number {
  const leftAt = blockTimelineMs(left);
  const rightAt = blockTimelineMs(right);
  if (leftAt !== undefined && rightAt !== undefined && leftAt !== rightAt) return leftAt - rightAt;
  if (leftAt !== undefined) return -1;
  if (rightAt !== undefined) return 1;
  return compareTimelineIds(left.id, right.id);
}

interface PreviousPositionIndex {
  readonly indexById: ReadonlyMap<string, number>;
  readonly prevExisting: readonly number[];
  readonly nextExisting: readonly number[];
}

function buildPreviousPositionIndex(previous: readonly Block[], existingSlots: ReadonlyMap<string, number>): PreviousPositionIndex | undefined {
  if (previous.length === 0) return undefined;
  const indexById = new Map<string, number>();
  const prevExisting = Array.from({ length: previous.length }, () => -1);
  const nextExisting = Array.from({ length: previous.length }, () => -1);
  let lastSeen = -1;
  for (let index = 0; index < previous.length; index += 1) {
    prevExisting[index] = lastSeen;
    const id = previous[index]?.id;
    if (id !== undefined) {
      if (!indexById.has(id)) indexById.set(id, index);
      const slot = existingSlots.get(id);
      if (slot !== undefined) lastSeen = slot;
    }
  }
  let nextSeen = -1;
  for (let index = previous.length - 1; index >= 0; index -= 1) {
    nextExisting[index] = nextSeen;
    const id = previous[index]?.id;
    if (id !== undefined) {
      const slot = existingSlots.get(id);
      if (slot !== undefined) nextSeen = slot;
    }
  }
  return { indexById, prevExisting, nextExisting };
}

function resolvePreviousSlot(index: PreviousPositionIndex | undefined, blockId: string): { slot: number; side: 'after' | 'before' } | undefined {
  if (index === undefined) return undefined;
  const previousIndex = index.indexById.get(blockId);
  if (previousIndex === undefined) return undefined;
  const prevSlot = index.prevExisting[previousIndex]!;
  if (prevSlot >= 0) return { slot: prevSlot + 1, side: 'after' };
  const nextSlot = index.nextExisting[previousIndex]!;
  if (nextSlot >= 0) return { slot: nextSlot, side: 'before' };
  return undefined;
}

function effectiveBlockTimelineMs(block: Block, frameTimes?: ReadonlyMap<string, number>): number | undefined {
  const direct = blockTimelineMs(block);
  if (direct !== undefined) return direct;
  if ('frameId' in block && block.frameId !== undefined) return frameTimes?.get(block.frameId);
  return undefined;
}

class BucketedInsertionList {
  readonly beforeSlots: Block[][];
  readonly afterSlots: Block[][];
  readonly trailing: Block[] = [];

  constructor(
    readonly base: readonly Block[],
    private readonly frameTimes?: ReadonlyMap<string, number>,
  ) {
    this.beforeSlots = Array.from({ length: base.length + 1 }, () => []);
    this.afterSlots = Array.from({ length: base.length + 1 }, () => []);
  }

  insertBefore(slot: number, block: Block): void {
    if (slot >= this.base.length) {
      this.trailing.push(block);
      return;
    }
    this.beforeSlots[Math.max(0, slot)]!.push(block);
  }

  insertAfter(slot: number, block: Block): void {
    const target = Math.max(0, Math.min(this.base.length, slot));
    if (target >= this.base.length) {
      this.trailing.push(block);
      return;
    }
    this.afterSlots[target]!.push(block);
  }

  insertPreviousPosition(
    previousIndex: PreviousPositionIndex | undefined,
    block: Block,
    prependWithinSlot = true,
  ): boolean {
    const target = resolvePreviousSlot(previousIndex, block.id);
    if (target === undefined) return false;
    const bucket = target.side === 'after' ? this.afterSlots[target.slot]! : this.beforeSlots[target.slot]!;
    if (prependWithinSlot) bucket.unshift(block);
    else bucket.push(block);
    return true;
  }

  materialize(timelineItems: readonly Block[] = [], compareTimeline: (left: Block, right: Block) => number = compareTimedBlocks): Block[] {
    if (timelineItems.length > 0) {
      const sorted = [...timelineItems].toSorted(compareTimeline);
      const timedIndices: number[] = [];
      const timedValues: number[] = [];
      for (let index = 0; index < this.base.length; index += 1) {
        const at = effectiveBlockTimelineMs(this.base[index]!, this.frameTimes);
        if (at !== undefined) {
          timedIndices.push(index);
          timedValues.push(at);
        }
      }
      let cursor = 0;
      for (const item of sorted) {
        const at = blockTimelineMs(item);
        if (at === undefined) {
          this.trailing.push(item);
          continue;
        }
        while (
          cursor < timedValues.length &&
          (timedValues[cursor]! < at ||
            (timedValues[cursor]! === at && compareTimelineIds(this.base[timedIndices[cursor]!]!.id, item.id) <= 0))
        ) {
          cursor += 1;
        }
        if (cursor < timedValues.length) {
          this.beforeSlots[timedIndices[cursor]!]!.push(item);
        } else {
          this.trailing.push(item);
        }
      }
    }
    const out: Block[] = [];
    for (let index = 0; index < this.base.length; index += 1) {
      const after = this.afterSlots[index]!;
      const before = this.beforeSlots[index]!;
      if (after.length > 0) out.push(...after);
      if (before.length > 0) out.push(...before);
      out.push(this.base[index]!);
    }
    const lastAfter = this.afterSlots[this.base.length]!;
    const lastBefore = this.beforeSlots[this.base.length]!;
    if (lastAfter.length > 0) out.push(...lastAfter);
    if (lastBefore.length > 0) out.push(...lastBefore);
    if (this.trailing.length > 0) out.push(...this.trailing);
    return out;
  }
}

interface TurnRangeIndex {
  readonly first: number;
  last: number;
  lastWork: number;
  firstOpeningFallback: number;
  readonly timedIndices: number[];
  readonly timedValues: number[];
}

function buildTurnRangeMap(blocks: readonly Block[]): Map<string, TurnRangeIndex> {
  const turns = new Map<string, TurnRangeIndex>();
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index]!;
    const turnId = normalizeTurnId(blockTurnId(block));
    if (turnId === undefined) continue;
    let entry = turns.get(turnId);
    if (entry === undefined) {
      entry = { first: index, last: index, lastWork: -1, firstOpeningFallback: -1, timedIndices: [], timedValues: [] };
      turns.set(turnId, entry);
    }
    entry.last = index;
    if (block.kind !== 'assistant' && block.kind !== 'user') entry.lastWork = index;
    const at = blockTimelineMs(block);
    if (at !== undefined) {
      entry.timedIndices.push(index);
      entry.timedValues.push(at);
    } else if (
      entry.firstOpeningFallback < 0 &&
      entry.timedIndices.length === 0 &&
      (block.kind === 'user' || block.kind === 'system' || block.kind === 'system-reminder' || block.kind === 'skill')
    ) {
      entry.firstOpeningFallback = index;
    }
  }
  return turns;
}

function findWithinTurnSlot(blocks: readonly Block[], range: TurnRangeIndex, block: Block): number | undefined {
  const at = blockTimelineMs(block);
  if (at === undefined) return undefined;
  let anchor = -1;
  for (let idx = 0; idx < range.timedValues.length; idx += 1) {
    const candidateAt = range.timedValues[idx]!;
    const candidateIndex = range.timedIndices[idx]!;
    if (candidateAt > at || (candidateAt === at && compareTimelineIds(blocks[candidateIndex]!.id, block.id) > 0)) break;
    anchor = candidateIndex;
  }
  if (anchor < 0) {
    return range.timedValues.length === 0 && range.firstOpeningFallback >= 0
      ? range.firstOpeningFallback + 1
      : range.first;
  }
  return anchor + 1;
}

function insertAtPreviousPosition(
  blocks: Block[],
  block: Block,
  previous: readonly Block[],
): boolean {
  const previousIndex = previous.findIndex((candidate) => candidate.id === block.id);
  if (previousIndex < 0) return false;
  for (let index = previousIndex - 1; index >= 0; index -= 1) {
    const anchorId = previous[index]?.id;
    if (anchorId === undefined) continue;
    const anchor = blocks.findLastIndex((candidate) => candidate.id === anchorId);
    if (anchor >= 0) {
      blocks.splice(anchor + 1, 0, block);
      return true;
    }
  }
  for (let index = previousIndex + 1; index < previous.length; index += 1) {
    const anchorId = previous[index]?.id;
    if (anchorId === undefined) continue;
    const anchor = blocks.findIndex((candidate) => candidate.id === anchorId);
    if (anchor >= 0) {
      blocks.splice(anchor, 0, block);
      return true;
    }
  }
  return false;
}

function insertByTimeline(blocks: Block[], block: Block): void {
  const at = blockTimelineMs(block);
  if (at !== undefined) {
    const insertionIndex = blocks.findIndex((candidate) => {
      const candidateAt = blockTimelineMs(candidate);
      if (candidateAt === undefined) return false;
      if (candidateAt !== at) return candidateAt > at;
      return compareTimelineIds(candidate.id, block.id) > 0;
    });
    if (insertionIndex >= 0) {
      blocks.splice(insertionIndex, 0, block);
      return;
    }
  }
  blocks.push(block);
}

/** The step a timeline block came from, when the projection kept one. */
function blockStepId(block: Block): string | undefined {
  switch (block.kind) {
    case 'assistant':
    case 'thinking':
    case 'tool':
    case 'shell':
      return block.stepId;
    default:
      return undefined;
  }
}

type RawSubagentEvent = {
  readonly id: string;
  readonly contentSource?: import('@kiki/transcript').ContentSource;
  readonly subagentId: string;
  readonly event: SubagentEventBlock['event'];
  readonly at: string | undefined;
  readonly turnId?: string;
  readonly error?: string;
  readonly message?: string;
  readonly messageId?: string;
  readonly delivery?: 'queued' | 'delivered';
  readonly anchorToolCallId?: string;
};

function resumeTargetsFromToolArgs(args: unknown): readonly string[] {
  if (typeof args !== 'object' || args === null) return [];
  const record = args as Record<string, unknown>;
  const targets: string[] = [];
  // A single resume carries one `resume` ref; a batch resume carries a
  // `resume_agent_ids` map keyed by agent id.
  const single = record['resume'];
  if (typeof single === 'string' && single.trim() !== '') targets.push(single.trim());
  const resumeMap = record['resume_agent_ids'];
  if (typeof resumeMap === 'object' && resumeMap !== null) {
    targets.push(
      ...Object.keys(resumeMap as Record<string, unknown>).filter((key) => key !== ''),
    );
  }
  return targets;
}

function resolveKnownAgentId(
  raw: string,
  byAgent: ReadonlyMap<string, SubagentBlock>,
  agentIdsWithTasks: ReadonlySet<string>,
  nameToAgentId: ReadonlyMap<string, string>,
): string | undefined {
  return byAgent.has(raw) || agentIdsWithTasks.has(raw) ? raw : nameToAgentId.get(raw);
}

function sendTargetFromToolArgs(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined;
  const target = (args as Record<string, unknown>)['target'];
  return typeof target === 'string' && target.trim() !== '' ? target.trim() : undefined;
}

function sendMessageFromToolArgs(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined;
  const message = (args as Record<string, unknown>)['message'];
  return typeof message === 'string' && message.trim() !== '' ? message : undefined;
}

function sendReceiptFromToolOutput(output: unknown): {
  messageId?: string;
  targetAgentId?: string;
  delivery?: 'queued' | 'delivered';
} {
  let value = output;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return {};
    }
  }
  if (typeof value !== 'object' || value === null) return {};
  const record = value as Record<string, unknown>;
  const status = record['status'];
  const target = record['target'];
  const targetAgentId = typeof target === 'object' && target !== null
    ? (target as Record<string, unknown>)['agent_id'] : undefined;
  return {
    messageId: typeof record['message_id'] === 'string' ? record['message_id'] : undefined,
    targetAgentId: typeof targetAgentId === 'string' ? targetAgentId : undefined,
    delivery: status === 'queued' || status === 'delivered' ? status : undefined,
  };
}

function terminalEventForStatus(
  status: SubagentBlock['status'],
): Extract<SubagentEventBlock['event'], 'completed' | 'failed' | 'cancelled'> | undefined {
  if (status === 'completed' || status === 'failed' || status === 'cancelled') return status;
  return undefined;
}

type ProjectionStep = Extract<AgentTranscriptProjectionSource['items'][number], { kind: 'turn' }>['steps'][number];
type ProjectionToolFrame = Extract<ProjectionStep['frames'][number], { kind: 'tool' }>;

const stepSubagentToolFramesCache = new WeakMap<object, readonly ProjectionToolFrame[]>();

function relevantSubagentToolFrames(step: ProjectionStep): readonly ProjectionToolFrame[] {
  const isRunning = 'state' in step && step.state === 'running';
  if (!isRunning) {
    const cached = stepSubagentToolFramesCache.get(step);
    if (cached !== undefined) return cached;
  }
  const matched: ProjectionToolFrame[] = [];
  let hasRunningFrame = false;
  for (const frame of step.frames) {
    if ('state' in frame && frame.state === 'running') hasRunningFrame = true;
    if (frame.kind !== 'tool' || frame.toolCallId.startsWith('external:')) continue;
    if (
      frame.name === 'AgentRun' ||
      frame.name === 'Agent' ||
      frame.name === 'AgentSend' ||
      (frame.agentRefs !== undefined && frame.agentRefs.length > 0)
    ) {
      matched.push(frame);
    }
  }
  if (!isRunning && !hasRunningFrame) {
    stepSubagentToolFramesCache.set(step, matched);
  }
  return matched;
}

function isSyntheticPhaseTaskId(taskId: string | undefined): boolean {
  return taskId !== undefined && taskId.startsWith('agent-phase-');
}

function isAutonomousReceiptTaskId(taskId: string | undefined): boolean {
  return taskId !== undefined && taskId.startsWith('agent-receipt-');
}

function mergeAbsorbedTaskIds(
  existing: readonly string[] | undefined,
  ids: Iterable<string>,
): readonly string[] | undefined {
  let next: string[] | undefined;
  const seen = new Set(existing);
  for (const id of ids) {
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    next ??= existing === undefined ? [] : [...existing];
    next.push(id);
  }
  return next ?? existing;
}

function resolveSubagentBlockName(
  task: { readonly name?: string; readonly subagentName?: string } | undefined,
  existingName: string | undefined,
  priorName: string | undefined,
  agentId: string,
): string {
  const explicit = presentText(task?.name);
  if (explicit !== undefined) return explicit;
  if (existingName !== undefined && existingName !== '' && existingName !== agentId) return existingName;
  if (priorName !== undefined && priorName !== '' && priorName !== agentId) return priorName;
  return presentText(task?.subagentName) ?? agentId;
}

function subagentBlocksFromSnapshot(
  response: AgentTranscriptProjectionSource,
  parentAgentId: string,
  pageBlocks?: readonly Block[],
): { blocks: SubagentBlock[]; events: SubagentEventBlock[] } {
  const tasks = response.tasks ?? [];
  const taskById = new Map(tasks.map((task) => [task.taskId, task]));
  // One agent can run several times (resume re-prompts spawn a fresh task each
  // run): keep the full per-agent task list so lifecycle history is not
  // flattened into a single task. Synthetic mid-run phase checkpoints
  // (`agent-phase-*`) are excluded from run selection when a real task exists.
  const allSubagentTasksByAgent = new Map<string, NonNullable<typeof response.tasks>[number][]>();
  for (const task of tasks) {
    if (task.kind !== 'subagent' || task.agentId === undefined || task.agentId === '') continue;
    const list = allSubagentTasksByAgent.get(task.agentId);
    if (list === undefined) allSubagentTasksByAgent.set(task.agentId, [task]);
    else list.push(task);
  }
  const tasksByAgent = new Map<string, NonNullable<typeof response.tasks>[number][]>();
  for (const [agentId, list] of allSubagentTasksByAgent) {
    const nonPhase = list.filter((task) => !isSyntheticPhaseTaskId(task.taskId));
    tasksByAgent.set(agentId, nonPhase.length > 0 ? nonPhase : list);
  }
  const taskByAgent = new Map(
    [...tasksByAgent.entries()].map(([agentId, list]) => [agentId, list.at(-1)!] as const),
  );
  const tasksByAgentKeySet: ReadonlySet<string> = new Set(tasksByAgent.keys());
  // The roster is GLOBAL (unpaginated) while `items` are a page window. The
  // earliest run of an agent — the only one a "spawned" entry may describe —
  // comes from the roster; whether it may RENDER depends on its taskref being
  // admitted into the accumulated page below.
  const earliestTaskIdByAgent = new Map(
    [...tasksByAgent.entries()].map(([agentId, list]) => {
      // An unknown clock proves nothing: a run without startedAt must not lose
      // "first" to a later timed resume. Only a candidate KNOWN to be earlier
      // than a KNOWN incumbent replaces it; otherwise roster order stands.
      let earliest = list[0]!;
      for (const task of list) {
        const at = timestampMs(task.startedAt);
        const earliestAt = timestampMs(earliest.startedAt);
        if (at !== undefined && earliestAt !== undefined && at < earliestAt) earliest = task;
      }
      return [agentId, earliest.taskId] as const;
    }),
  );
  // Runs admitted into the current page window (taskref items). Terminal
  // entries are emitted for admitted runs only — the global roster must not
  // leak off-page history into this page.
  const admittedTaskIds = new Set<string>();
  const taskTurns = new Map<string, string | undefined>();
  const turnStartTimes: number[] = [];
  const turnStartIds: string[] = [];
  {
    const entries: { at: number; turnId: string; order: number }[] = [];
    for (let index = 0; index < response.items.length; index += 1) {
      const item = response.items[index]!;
      if (item.kind !== 'turn') continue;
      const started = timestampMs(item.startedAt);
      if (started !== undefined) entries.push({ at: started, turnId: item.turnId, order: index });
    }
    entries.sort((left, right) => left.at - right.at || left.order - right.order);
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]!;
      if (turnStartTimes.length > 0 && turnStartTimes.at(-1) === entry.at) {
        continue;
      }
      turnStartTimes.push(entry.at);
      turnStartIds.push(entry.turnId);
    }
  }
  const eventTurn = (at: string | undefined, fallback?: string): string | undefined => {
    const time = timestampMs(at);
    if (time === undefined || turnStartTimes.length === 0) return fallback;
    let low = 0;
    let high = turnStartTimes.length - 1;
    let best = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (turnStartTimes[mid]! <= time) {
        best = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return best < 0 ? fallback : turnStartIds[best];
  };
  const nameToAgentId = new Map(
    tasks.flatMap((task) =>
      task.agentId === undefined || task.name === undefined
        ? []
        : [[task.name, task.agentId] as const],
    ),
  );
  const latestByAgent = new Map<string, SubagentBlock>();
  const runsByKey = new Map<string, SubagentBlock>();
  const runKeysByAgent = new Map<string, string[]>();
  const recordRun = (runKey: string, block: SubagentBlock) => {
    const isNew = !runsByKey.has(runKey);
    runsByKey.set(runKey, block);
    latestByAgent.set(block.subagentId, block);
    if (isNew) {
      const list = runKeysByAgent.get(block.subagentId);
      if (list === undefined) runKeysByAgent.set(block.subagentId, [runKey]);
      else list.push(runKey);
    }
  };
  type PageReceiptNote = { readonly taskId: string; readonly turnId?: string; readonly index: number };
  const pageReceiptNotesByAgent = new Map<string, PageReceiptNote[]>();
  const toolBlockIndexByCallId = new Map<string, number>();
  const turnFirstIndexByTurnId = new Map<string, number>();
  const blockCount = pageBlocks?.length ?? 0;
  const breakerPrefix = new Int32Array(blockCount + 1);
  if (pageBlocks !== undefined) {
    for (let index = 0; index < pageBlocks.length; index += 1) {
      const block = pageBlocks[index]!;
      const isBreaker =
        block.kind === 'user' || block.kind === 'assistant' || block.kind === 'message' || block.kind === 'question' || block.kind === 'approval' ||
        (block.kind === 'notice' && (block.externalText !== undefined || block.tone !== 'neutral' || block.executor === undefined || block.executor.kind === 'compaction'));
      breakerPrefix[index + 1] = breakerPrefix[index]! + (isBreaker ? 1 : 0);
      const turnId = normalizeTurnId(blockTurnId(block));
      if (turnId !== undefined && !turnFirstIndexByTurnId.has(turnId)) {
        turnFirstIndexByTurnId.set(turnId, index);
      }
      if (block.kind === 'tool' && presentText(block.toolCallId) !== undefined) {
        toolBlockIndexByCallId.set(block.toolCallId, index);
      }
      if (block.kind === 'system' && block.variant === 'task') {
        const noteTaskId = presentText(block.taskId) ?? presentText(block.taskNotification?.sourceId);
        if (noteTaskId === undefined || !isAutonomousReceiptTaskId(noteTaskId)) continue;
        const noteTask = taskById.get(noteTaskId);
        const noteAgentId = presentText(noteTask?.agentId) ?? presentText(block.taskNotification?.agentId);
        if (noteAgentId === undefined) continue;
        const list = pageReceiptNotesByAgent.get(noteAgentId);
        const entry: PageReceiptNote = { taskId: noteTaskId, turnId: normalizeTurnId(block.turnId), index };
        if (list === undefined) pageReceiptNotesByAgent.set(noteAgentId, [entry]);
        else list.push(entry);
      }
    }
  }
  const isSeparateReceiptNote = (target: SubagentBlock, note: PageReceiptNote): boolean => {
    const targetTurn = normalizeTurnId(target.parentTurnId);
    if (targetTurn !== undefined && note.turnId !== undefined && !sameTurnId(targetTurn, note.turnId)) {
      return true;
    }
    const anchorIndex =
      presentText(target.parentToolCallId) !== undefined && toolBlockIndexByCallId.has(target.parentToolCallId!)
        ? toolBlockIndexByCallId.get(target.parentToolCallId!)!
        : targetTurn !== undefined
          ? (turnFirstIndexByTurnId.get(targetTurn) ?? -1)
          : -1;
    if (anchorIndex >= 0) {
      const start = Math.min(anchorIndex, note.index) + 1;
      const end = Math.max(anchorIndex, note.index) - 1;
      if (start <= end && breakerPrefix[end + 1]! - breakerPrefix[start]! > 0) return true;
    }
    return false;
  };
  const claimedReceiptNoteIds = new Set<string>();
  const findMatchingReceiptNote = (
    task: NonNullable<typeof response.tasks>[number],
    notes: readonly PageReceiptNote[],
  ): PageReceiptNote | undefined => {
    const taskStatus = mapTaskState(task.state);
    const taskSummary = presentText(task.resultSummary) ?? presentText(task.outputTail);
    const taskError = presentText(task.error) ?? presentText(task.stateReason);
    const taskStartMs = timestampMs(task.startedAt);
    const taskEndMs = timestampMs(task.endedAt);
    return notes.find((note) => {
      if (claimedReceiptNoteIds.has(note.taskId)) return false;
      const receiptTask = taskById.get(note.taskId);
      if (receiptTask !== undefined && mapTaskState(receiptTask.state) !== taskStatus) return false;
      const receiptStartMs = timestampMs(receiptTask?.startedAt);
      const receiptEndMs = timestampMs(receiptTask?.endedAt);
      if (taskStartMs !== undefined && receiptEndMs !== undefined && receiptEndMs < taskStartMs) return false;
      if (taskEndMs !== undefined && receiptStartMs !== undefined && receiptStartMs > taskEndMs) return false;
      const receiptSummary = presentText(receiptTask?.resultSummary) ?? presentText(receiptTask?.outputTail);
      if (taskSummary !== undefined && receiptSummary !== undefined && taskSummary !== receiptSummary) return false;
      if (taskStatus === 'failed') {
        const receiptError = presentText(receiptTask?.error) ?? presentText(receiptTask?.stateReason);
        if (taskError !== undefined && receiptError !== undefined && taskError !== receiptError) return false;
      }
      return true;
    });
  };
  type ResumeCallHint = {
    readonly toolCallId: string;
    readonly turnId: string;
    readonly instruction?: string;
    readonly at?: string;
    claimed: boolean;
  };
  const explicitlyClaimedToolCallIds = new Set<string>();
  for (const agentTasks of tasksByAgent.values()) {
    for (const candidate of agentTasks) {
      const callId = presentText(candidate.parentToolCallId);
      if (callId !== undefined) explicitlyClaimedToolCallIds.add(callId);
    }
  }
  const nextTurnAfter = Array.from<{ readonly turnId: string; readonly startedAt?: number } | undefined>({ length: response.items.length });
  {
    let nextTurn: { readonly turnId: string; readonly startedAt?: number } | undefined;
    for (let index = response.items.length - 1; index >= 0; index -= 1) {
      const item = response.items[index]!;
      nextTurnAfter[index] = nextTurn;
      if (item.kind === 'turn') {
        nextTurn = { turnId: item.turnId, startedAt: timestampMs(item.startedAt) };
      }
    }
  }
  const knownAgentIds = new Set(tasksByAgentKeySet);
  const resumeHintsByAgent = new Map<string, ResumeCallHint[]>();
  for (const item of response.items) {
    if (item.kind !== 'turn') continue;
    for (const step of item.steps) {
      for (const frame of relevantSubagentToolFrames(step)) {
        if (frame.agentRefs !== undefined) {
          for (const ref of frame.agentRefs) knownAgentIds.add(ref.agentId);
        }
        if (
          (frame.name !== 'AgentRun' && frame.name !== 'Agent') ||
          frame.state === 'error' ||
          frame.state === 'interrupted' ||
          presentText(frame.error) !== undefined ||
          presentText(frame.errorCode) !== undefined
        ) {
          continue;
        }
        const frameAt = frame.startedAt ?? step.startedAt ?? item.startedAt;
        const seenTargets = new Set<string>();
        for (const raw of resumeTargetsFromToolArgs(frame.input)) {
          const targetId = resolveKnownAgentId(raw, latestByAgent, knownAgentIds, nameToAgentId);
          if (targetId === undefined || seenTargets.has(targetId)) continue;
          seenTargets.add(targetId);
          const hint: ResumeCallHint = {
            toolCallId: frame.toolCallId,
            turnId: item.turnId,
            instruction: spawnInstructionFromToolArgs(frame.input, targetId),
            at: frameAt,
            claimed: false,
          };
          const list = resumeHintsByAgent.get(targetId);
          if (list === undefined) resumeHintsByAgent.set(targetId, [hint]);
          else list.push(hint);
        }
      }
    }
  }
  const claimResumeHint = (
    agentId: string,
    taskParentToolCallId: string | undefined,
    task: NonNullable<typeof response.tasks>[number],
    itemAt: string | undefined,
    itemIndex: number,
    previousTurnId: string | undefined,
  ): ResumeCallHint | undefined => {
    const hints = resumeHintsByAgent.get(agentId);
    if (hints === undefined || hints.length === 0) return undefined;
    if (taskParentToolCallId !== undefined) {
      const exact = hints.find((hint) => !hint.claimed && hint.toolCallId === taskParentToolCallId);
      if (exact !== undefined) exact.claimed = true;
      return exact;
    }
    const explicitOwnerTurn = normalizeTurnId(task.ownerTurnId);
    const timedTurn = eventTurn(itemAt ?? task.startedAt);
    const nextTurn = nextTurnAfter[itemIndex];
    const taskEndedMs = timestampMs(task.endedAt);
    const endedBeforeNextTurn =
      taskEndedMs !== undefined && nextTurn?.startedAt !== undefined && taskEndedMs < nextTurn.startedAt;
    const match = hints.find((hint) => {
      if (hint.claimed || explicitlyClaimedToolCallIds.has(hint.toolCallId)) return false;
      const hintStartedMs = timestampMs(hint.at);
      if (taskEndedMs !== undefined && hintStartedMs !== undefined && taskEndedMs < hintStartedMs) return false;
      if (explicitOwnerTurn !== undefined) return sameTurnId(hint.turnId, explicitOwnerTurn);
      if (timedTurn !== undefined && sameTurnId(hint.turnId, timedTurn)) return true;
      if (!endedBeforeNextTurn && nextTurn !== undefined && sameTurnId(hint.turnId, nextTurn.turnId)) return true;
      return timedTurn === undefined && sameTurnId(hint.turnId, previousTurnId);
    });
    if (match !== undefined) match.claimed = true;
    return match;
  };
  const rawEvents: RawSubagentEvent[] = [];
  const spawnMarked = new Set<string>();
  let previousTurnId: string | undefined;
  for (let itemIndex = 0; itemIndex < response.items.length; itemIndex += 1) {
    const item = response.items[itemIndex]!;
    if (item.kind === 'taskref') {
      const task = taskById.get(item.taskId);
      if (task?.kind !== 'subagent' || task.agentId === undefined || task.agentId === '') continue;
      if (isSyntheticPhaseTaskId(task.taskId) && (tasksByAgent.get(task.agentId)?.some((candidate) => !isSyntheticPhaseTaskId(candidate.taskId)) ?? false)) {
        continue;
      }
      const taskParentToolCallId = presentText(task.parentToolCallId);
      const priorAgentBlock = latestByAgent.get(task.agentId);
      const matchedResume = claimResumeHint(task.agentId, taskParentToolCallId, task, item.at, itemIndex, previousTurnId);
      const agentTasks = tasksByAgent.get(task.agentId) ?? [];
      const taskEndedMs = timestampMs(task.endedAt);
      const hasConcurrentRunningTask = agentTasks.some((candidate) => {
        if (candidate.taskId === task.taskId || candidate.state !== 'running') return false;
        const candidateStartedMs = timestampMs(candidate.startedAt);
        if (taskEndedMs === undefined || candidateStartedMs === undefined) return true;
        return candidateStartedMs <= taskEndedMs;
      });
      const agentReceiptNotes = pageReceiptNotesByAgent.get(task.agentId) ?? [];
      const existingRun = runsByKey.get(`task:${task.taskId}`);
      const unanchoredKey = [`agent:${task.agentId}`, ...(runKeysByAgent.get(task.agentId) ?? [])].find((key) => {
        if (key === `task:${task.taskId}`) return false;
        const candidate = runsByKey.get(key);
        if (candidate === undefined) return false;
        if (taskParentToolCallId !== undefined && candidate.parentToolCallId === taskParentToolCallId) return true;
        return (candidate.taskId === undefined || candidate.taskId === task.taskId) &&
          !admittedTaskIds.has(candidate.taskId ?? '') &&
          presentText(candidate.parentToolCallId) !== undefined &&
          sameTurnId(candidate.parentTurnId, previousTurnId);
      });
      const unanchored = unanchoredKey === undefined ? undefined : runsByKey.get(unanchoredKey);
      // An unanchored continuation (manual user prompt to a subagent, mailbox
      // wakeup, or autonomous receipt without an AgentRun/resume tool call on
      // this parent) updates the existing subagent card in place instead of
      // cloning a duplicate card and stray completion event onto the timeline.
      if (
        existingRun === undefined &&
        unanchored === undefined &&
        priorAgentBlock !== undefined &&
        taskParentToolCallId === undefined &&
        matchedResume === undefined
      ) {
        const latestRunKey = runKeysByAgent.get(task.agentId)?.at(-1);
        const target = latestRunKey === undefined ? undefined : runsByKey.get(latestRunKey);
        if (latestRunKey !== undefined && target !== undefined) {
          const nextStatus = mapTaskState(task.state);
          const matchedReceiptNote =
            nextStatus === 'running' ? undefined : findMatchingReceiptNote(task, agentReceiptNotes);
          if (matchedReceiptNote !== undefined) claimedReceiptNoteIds.add(matchedReceiptNote.taskId);
          const nextAbsorbed = mergeAbsorbedTaskIds(
            target.absorbedTaskIds,
            matchedReceiptNote === undefined ? [task.taskId] : [task.taskId, matchedReceiptNote.taskId],
          );
          const targetEndedMs = timestampMs(target.endedAt);
          const supersededByLaterTarget =
            nextStatus !== 'running' &&
            targetEndedMs !== undefined &&
            taskEndedMs !== undefined &&
            taskEndedMs < targetEndedMs;
          if (nextStatus !== 'running' && (target.status === 'running' || hasConcurrentRunningTask || supersededByLaterTarget)) {
            recordRun(latestRunKey, {
              ...target,
              absorbedTaskIds: nextAbsorbed,
            });
            continue;
          }
          const separateReceipt =
            matchedReceiptNote !== undefined && isSeparateReceiptNote(target, matchedReceiptNote);
          const taskSummary = presentText(task.resultSummary) ?? presentText(task.outputTail);
          const nextSummary =
            nextStatus === 'running' || separateReceipt
              ? target.summary
              : (taskSummary ?? target.summary);
          const nextResultTaskId =
            nextStatus === 'running' || separateReceipt
              ? target.resultTaskId
              : (taskSummary !== undefined ? task.taskId : target.resultTaskId);
          const nextError =
            nextStatus === 'failed'
              ? (separateReceipt ? target.error : (presentText(task.error) ?? presentText(task.stateReason)))
              : nextStatus === 'running' || nextStatus === 'completed'
                ? (separateReceipt ? target.error : undefined)
                : (presentText(task.error) ?? presentText(task.stateReason) ?? target.error);
          const resolvedStatus = separateReceipt && target.status !== 'running' ? target.status : nextStatus;
          recordRun(latestRunKey, {
            ...target,
            absorbedTaskIds: nextAbsorbed,
            resultTaskId: nextResultTaskId,
            name: resolveSubagentBlockName(task, target.name, priorAgentBlock.name, task.agentId),
            model: task.model ?? target.model,
            thinkingEffort: task.thinkingEffort ?? target.thinkingEffort,
            thinkingEffortExplicit: task.thinkingEffortExplicit ?? target.thinkingEffortExplicit,
            executorId: task.executorId ?? target.executorId,
            executorProtocol: task.executorProtocol ?? target.executorProtocol,
            status: resolvedStatus,
            summary: nextSummary,
            error: nextError,
            usage: task.usage ?? target.usage,
            endedAt: resolvedStatus === 'running'
              ? undefined
              : (separateReceipt ? (target.endedAt ?? task.endedAt) : (task.endedAt ?? target.endedAt)),
          });
          continue;
        }
      }
      if (
        existingRun === undefined &&
        unanchored === undefined &&
        priorAgentBlock === undefined &&
        taskParentToolCallId === undefined &&
        matchedResume === undefined &&
        earliestTaskIdByAgent.get(task.agentId) !== task.taskId &&
        mapTaskState(task.state) !== 'running'
      ) {
        const matchedReceiptNote = findMatchingReceiptNote(task, agentReceiptNotes);
        if (matchedReceiptNote !== undefined) {
          claimedReceiptNoteIds.add(matchedReceiptNote.taskId);
          continue;
        }
      }
      if (unanchoredKey !== undefined && unanchored !== undefined) {
        runsByKey.delete(unanchoredKey);
        const list = runKeysByAgent.get(task.agentId);
        if (list !== undefined) {
          const idx = list.indexOf(unanchoredKey);
          if (idx >= 0) list.splice(idx, 1);
        }
      }
      const base = existingRun ?? unanchored;
      const existingCount = runKeysByAgent.get(task.agentId)?.length ?? 0;
      const cardId = base?.id ?? (existingCount === 0 ? `subagent-${task.agentId}` : `subagent-${task.agentId}-${task.taskId}`);
      const startedAt = item.at ?? task.startedAt ?? base?.startedAt ?? matchedResume?.at;
      const isEarliestRun = earliestTaskIdByAgent.get(task.agentId) === task.taskId;
      const parentToolCallId = taskParentToolCallId ?? presentText(base?.parentToolCallId) ?? matchedResume?.toolCallId;
      const parentTurnId =
        base?.parentTurnId ??
        matchedResume?.turnId ??
        normalizeTurnId(task.ownerTurnId) ??
        eventTurn(startedAt, previousTurnId);
      recordRun(`task:${task.taskId}`, {
        kind: 'subagent',
        id: cardId,
        subagentId: task.agentId,
        taskId: task.taskId,
        resumed: !isEarliestRun || matchedResume !== undefined || base?.resumed === true ? true : undefined,
        parentAgentId,
        parentToolCallId,
        parentTurnId,
        name: resolveSubagentBlockName(task, base?.name, priorAgentBlock?.name, task.agentId),
        description: base?.description ?? task.description ?? matchedResume?.instruction ?? priorAgentBlock?.description,
        instruction: base?.instruction ?? matchedResume?.instruction ?? priorAgentBlock?.instruction,
        model: task.model ?? base?.model ?? priorAgentBlock?.model,
        thinkingEffort: task.thinkingEffort ?? base?.thinkingEffort ?? priorAgentBlock?.thinkingEffort,
        thinkingEffortExplicit: task.thinkingEffortExplicit ?? base?.thinkingEffortExplicit ?? priorAgentBlock?.thinkingEffortExplicit,
        executorId: task.executorId ?? base?.executorId ?? priorAgentBlock?.executorId,
        executorProtocol: task.executorProtocol ?? base?.executorProtocol ?? priorAgentBlock?.executorProtocol,
        status: mapTaskState(task.state),
        summary: presentText(task.resultSummary) ?? presentText(task.outputTail) ?? base?.summary,
        error: task.error ?? task.stateReason ?? base?.error,
        usage: task.usage ?? base?.usage,
        startedAt,
        endedAt: task.endedAt ?? base?.endedAt,
        toolCallCount: base?.toolCallCount ?? 0,
        toolCallCountKnown: base?.toolCallCountKnown ?? false,
        transcript: [],
      });
      admittedTaskIds.add(task.taskId);
      taskTurns.set(task.taskId, parentTurnId ?? previousTurnId);
      const isResumedRun = !isEarliestRun || matchedResume !== undefined || base?.resumed === true;
      if (!spawnMarked.has(task.agentId) && !isResumedRun) {
        spawnMarked.add(task.agentId);
        rawEvents.push({
          id: `subagent-event-${task.agentId}-spawned-${task.taskId}`,
          subagentId: task.agentId,
          event: 'spawned',
          at: startedAt,
          turnId: parentTurnId ?? previousTurnId,
        });
      }
      continue;
    }
    if (item.kind !== 'turn') continue;
    previousTurnId = item.turnId;
    for (const step of item.steps) {
      for (const frame of relevantSubagentToolFrames(step)) {
        const frameAt = frame.startedAt ?? step.startedAt ?? item.startedAt;
        const resumedTargets = new Set<string>();
        const resumeTargets =
          (frame.name === 'AgentRun' || frame.name === 'Agent') &&
          frame.state !== 'error' &&
          frame.state !== 'interrupted' &&
          presentText(frame.error) === undefined &&
          presentText(frame.errorCode) === undefined
            ? resumeTargetsFromToolArgs(frame.input)
            : [];
        for (const raw of resumeTargets) {
          const targetId = resolveKnownAgentId(raw, latestByAgent, knownAgentIds, nameToAgentId);
          if (targetId === undefined || resumedTargets.has(targetId)) continue;
          resumedTargets.add(targetId);
          const instruction = spawnInstructionFromToolArgs(frame.input, targetId);
          const existingRunKeys = runKeysByAgent.get(targetId) ?? [];
          const matchingRunKey = existingRunKeys.findLast((key) => {
            const block = runsByKey.get(key);
            if (block === undefined) return false;
            if (block.parentToolCallId === frame.toolCallId) return true;
            return block.resumed === true && block.parentToolCallId === undefined &&
              (block.parentTurnId === undefined || sameTurnId(block.parentTurnId, item.turnId));
          });
          if (matchingRunKey !== undefined) {
            const current = runsByKey.get(matchingRunKey)!;
            recordRun(matchingRunKey, {
              ...current,
              resumed: true,
              parentToolCallId: current.parentToolCallId ?? frame.toolCallId,
              parentTurnId: current.parentTurnId ?? item.turnId,
              instruction: instruction ?? current.instruction,
              description: current.description ?? instruction,
            });
          }
          rawEvents.push({
            id: `subagent-event-${targetId}-resume-${frame.toolCallId}`,
            subagentId: targetId,
            event: 'resumed',
            at: frameAt,
            turnId: item.turnId,
            anchorToolCallId: frame.toolCallId,
          });
        }
        if (frame.name === 'AgentSend') {
          const receipt = sendReceiptFromToolOutput(frame.output);
          const target = sendTargetFromToolArgs(frame.input);
          const targetId = receipt.targetAgentId ?? (
            target === undefined
              ? undefined
              : resolveKnownAgentId(target, latestByAgent, tasksByAgentKeySet, nameToAgentId));
          if (targetId !== undefined) {
            rawEvents.push({
              id: `subagent-event-${targetId}-send-${frame.toolCallId}`,
              contentSource: { kind: 'frame', id: frame.frameId, turnId: item.turnId, stepId: step.stepId },
              subagentId: targetId,
              event: 'sent',
              at: frameAt,
              turnId: item.turnId,
              message: sendMessageFromToolArgs(frame.input),
              messageId: receipt.messageId,
              delivery: receipt.delivery,
              anchorToolCallId: frame.toolCallId,
            });
          }
        }
        if (frame.agentRefs === undefined) continue;
        for (const ref of frame.agentRefs) {
          const priorAgentBlock = latestByAgent.get(ref.agentId);
          const agentTaskList = tasksByAgent.get(ref.agentId) ?? [];
          const directTask = agentTaskList.find((candidate) => presentText(candidate.parentToolCallId) === frame.toolCallId);
          const isResumeCall = resumeTargets.length > 0;
          const earliestTaskId = earliestTaskIdByAgent.get(ref.agentId);
          const task = directTask ?? (
            agentTaskList.length === 1 && !admittedTaskIds.has(agentTaskList[0]!.taskId)
              ? agentTaskList[0]
              : !isResumeCall && earliestTaskId !== undefined
                ? taskById.get(earliestTaskId) ?? taskByAgent.get(ref.agentId)
                : isResumeCall
                  ? agentTaskList.findLast((candidate) => !admittedTaskIds.has(candidate.taskId)) ?? taskByAgent.get(ref.agentId)
                  : taskByAgent.get(ref.agentId)
          );
          const instruction = spawnInstructionFromToolArgs(frame.input, ref.agentId);
          const existingRunKey = task !== undefined && runsByKey.has(`task:${task.taskId}`)
            ? `task:${task.taskId}`
            : (runKeysByAgent.get(ref.agentId) ?? []).find((key) => {
                const candidate = runsByKey.get(key);
                return candidate !== undefined && (
                  presentText(candidate.parentToolCallId) === frame.toolCallId ||
                  (presentText(candidate.parentToolCallId) === undefined && (task === undefined || candidate.taskId === undefined || candidate.taskId === task.taskId || !admittedTaskIds.has(task.taskId)))
                );
              });
          const runKey = existingRunKey ?? (task !== undefined ? `task:${task.taskId}` : `agent:${ref.agentId}`);
          const existing = runsByKey.get(runKey);
          const existingCount = runKeysByAgent.get(ref.agentId)?.length ?? 0;
          const cardId = existing?.id ?? (existingCount === 0 ? `subagent-${ref.agentId}` : `subagent-${ref.agentId}-${task?.taskId ?? frame.toolCallId}`);
          recordRun(runKey, {
            kind: 'subagent',
            id: cardId,
            subagentId: ref.agentId,
            taskId: task?.taskId ?? existing?.taskId,
            resumed: isResumeCall || existing?.resumed === true ? true : undefined,
            parentAgentId,
            parentToolCallId: frame.toolCallId,
            parentTurnId: item.turnId,
            name: resolveSubagentBlockName(task, existing?.name, priorAgentBlock?.name, ref.agentId),
            description: existing?.description ?? task?.description ?? instruction ?? priorAgentBlock?.description,
            instruction: instruction ?? existing?.instruction ?? priorAgentBlock?.instruction,
            model: task?.model ?? existing?.model ?? priorAgentBlock?.model,
            thinkingEffort: task?.thinkingEffort ?? existing?.thinkingEffort ?? priorAgentBlock?.thinkingEffort,
            thinkingEffortExplicit: task?.thinkingEffortExplicit ?? existing?.thinkingEffortExplicit ?? priorAgentBlock?.thinkingEffortExplicit,
            executorId: task?.executorId ?? existing?.executorId ?? priorAgentBlock?.executorId,
            executorProtocol: task?.executorProtocol ?? existing?.executorProtocol ?? priorAgentBlock?.executorProtocol,
            status:
              task === undefined
                ? (existing?.status ?? (frame.state === 'running' ? 'running' : 'unknown'))
                : mapTaskState(task.state),
            summary:
              task?.resultSummary ??
              (task?.outputTail === '' ? undefined : task?.outputTail) ??
              existing?.summary,
            error: task?.error ?? task?.stateReason ?? existing?.error,
            usage: task?.usage ?? existing?.usage,
            startedAt: task?.startedAt ?? existing?.startedAt ?? frame.startedAt,
            endedAt: task?.endedAt ?? existing?.endedAt,
            toolCallCount: existing?.toolCallCount ?? 0,
            toolCallCountKnown: existing?.toolCallCountKnown ?? false,
            transcript: [],
          });
        }
      }
    }
  }
  for (const [agentId, runKeys] of runKeysByAgent) {
    const latestRunKey = runKeys.at(-1);
    const target = latestRunKey === undefined ? undefined : runsByKey.get(latestRunKey);
    if (latestRunKey === undefined || target === undefined) continue;
    const unAdmittedReceiptIds = (tasksByAgent.get(agentId) ?? [])
      .filter((candidate) => isAutonomousReceiptTaskId(candidate.taskId) && !admittedTaskIds.has(candidate.taskId))
      .map((candidate) => candidate.taskId);
    if (unAdmittedReceiptIds.length === 0) continue;
    const nextAbsorbed = mergeAbsorbedTaskIds(target.absorbedTaskIds, unAdmittedReceiptIds);
    if (nextAbsorbed !== target.absorbedTaskIds) {
      recordRun(latestRunKey, { ...target, absorbedTaskIds: nextAbsorbed });
    }
  }
  const terminalMarked = new Set<string>();
  for (const [agentId, agentTasks] of tasksByAgent) {
    for (const task of agentTasks) {
      if (!admittedTaskIds.has(task.taskId)) continue;
      const terminal = terminalEventForStatus(mapTaskState(task.state));
      if (terminal === undefined) continue;
      terminalMarked.add(agentId);
      rawEvents.push({
        id: `subagent-event-${agentId}-${terminal}-${task.taskId}`,
        contentSource: { kind: 'task', id: task.taskId },
        subagentId: agentId,
        event: terminal,
        at: task.endedAt,
        turnId: eventTurn(task.endedAt, taskTurns.get(task.taskId)),
        error: task.error ?? task.stateReason,
      });
    }
  }
  for (const block of runsByKey.values()) {
    if (terminalMarked.has(block.subagentId)) continue;
    const terminal = terminalEventForStatus(block.status);
    if (terminal === undefined) continue;
    rawEvents.push({
      id: `subagent-event-${block.subagentId}-${terminal}`,
      contentSource: block.taskId === undefined ? undefined : { kind: 'task', id: block.taskId },
      subagentId: block.subagentId,
      event: terminal,
      at: block.endedAt,
      turnId: eventTurn(block.endedAt, block.parentTurnId),
      error: block.error,
    });
  }
  const receipts = new Map<string, Map<string, string>>();
  for (const item of response.items) {
    if (item.kind !== 'marker' || item.marker !== 'agent_message.delivered') continue;
    const parsed = agentMessageDeliveredEventSchema.safeParse(item.payload);
    if (!parsed.success) continue;
    const { targetAgentId, messageId, deliveredAt } = parsed.data;
    let targetReceipts = receipts.get(targetAgentId);
    if (targetReceipts === undefined) {
      targetReceipts = new Map();
      receipts.set(targetAgentId, targetReceipts);
    }
    const previous = targetReceipts.get(messageId);
    if (previous === undefined || deliveredAt < previous) targetReceipts.set(messageId, deliveredAt);
  }
  const events: SubagentEventBlock[] = rawEvents.map((raw) => {
    const owner = latestByAgent.get(raw.subagentId);
    const deliveredAt = raw.messageId === undefined
      ? undefined : receipts.get(raw.subagentId)?.get(raw.messageId);
    return {
      kind: 'subagent-event',
      id: raw.id,
      contentSource: raw.contentSource,
      subagentId: raw.subagentId,
      parentAgentId,
      name: owner?.name ?? raw.subagentId,
      event: raw.event,
      status: owner?.status ?? 'unknown',
      at: raw.at,
      turnId: raw.turnId,
      error: raw.error,
      message: raw.message,
      messageId: raw.messageId,
      delivery: deliveredAt === undefined ? raw.delivery : 'delivered',
      deliveredAt,
      anchorToolCallId: raw.anchorToolCallId,
    };
  });
  return { blocks: [...runsByKey.values()], events };
}

function compareSubagentTimeline(left: SubagentBlock, right: SubagentBlock): number {
  const leftAt = blockTimelineMs(left);
  const rightAt = blockTimelineMs(right);
  if (leftAt !== undefined && rightAt !== undefined && leftAt !== rightAt) return leftAt - rightAt;
  if (leftAt !== undefined) return -1;
  if (rightAt !== undefined) return 1;
  return compareTimelineIds(left.id, right.id);
}

interface TurnTimestampTable {
  readonly times: readonly number[];
  readonly turnIds: readonly string[];
}

function buildTurnTimestampTable(blocks: readonly Block[], frameTimes?: ReadonlyMap<string, number>): TurnTimestampTable {
  const entries: { at: number; turnId: string; order: number }[] = [];
  for (let index = 0; index < blocks.length; index += 1) {
    const candidate = blocks[index]!;
    const turnId = blockTurnId(candidate);
    if (turnId === undefined) continue;
    const at = effectiveBlockTimelineMs(candidate, frameTimes);
    if (at === undefined) continue;
    entries.push({ at, turnId, order: index });
  }
  entries.sort((left, right) => left.at - right.at || left.order - right.order);
  return {
    times: entries.map((entry) => entry.at),
    turnIds: entries.map((entry) => entry.turnId),
  };
}

function lookupNearestTurnByTime(table: TurnTimestampTable, startedAt: number | undefined): string | undefined {
  if (startedAt === undefined || table.times.length === 0) return undefined;
  let low = 0;
  let high = table.times.length - 1;
  let best = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (table.times[mid]! <= startedAt) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best < 0 ? undefined : table.turnIds[best];
}

function resolveSubagentSlotInTurn(
  blocks: readonly Block[],
  range: TurnRangeIndex,
  block: SubagentBlock,
): { slot: number; side: 'before' | 'after' } {
  const startedAt = blockTimelineMs(block);
  if (startedAt === undefined) {
    return { slot: range.last + 1, side: 'after' };
  }
  let anchor = range.firstOpeningFallback;
  for (let idx = 0; idx < range.timedValues.length; idx += 1) {
    const candidateIndex = range.timedIndices[idx]!;
    const candidate = blocks[candidateIndex]!;
    if (candidate.kind === 'subagent' && sameTurnId(candidate.parentTurnId, block.parentTurnId)) {
      if (compareSubagentTimeline(candidate, block) > 0) break;
      anchor = candidateIndex;
      continue;
    }
    if (range.timedValues[idx]! > startedAt) break;
    anchor = candidateIndex;
  }
  if (anchor < 0) return { slot: range.first, side: 'before' };
  while (
    blocks[anchor + 1]?.kind === 'subagent' &&
    sameTurnId((blocks[anchor + 1] as SubagentBlock).parentTurnId, block.parentTurnId) &&
    compareSubagentTimeline(blocks[anchor + 1] as SubagentBlock, block) <= 0
  ) {
    anchor += 1;
  }
  return { slot: anchor + 1, side: 'after' };
}

function insertSubagentBlocks(
  source: readonly Block[],
  subagents: readonly SubagentBlock[],
  previous: readonly Block[],
  frameTimes?: ReadonlyMap<string, number>,
): Block[] {
  if (subagents.length === 0) return source.filter((block) => block.kind !== 'subagent');
  const sorted = [...subagents].toSorted(compareSubagentTimeline);
  const byParentTool = new Map<string, SubagentBlock[]>();
  for (const subagent of sorted) {
    const aliases = new Set(
      [subagent.parentToolCallId, subagent.parentToolCallUuid].filter(
        (alias): alias is string => alias !== undefined && alias !== '',
      ),
    );
    for (const alias of aliases) {
      const siblings = byParentTool.get(alias) ?? [];
      siblings.push(subagent);
      byParentTool.set(alias, siblings);
    }
  }

  let sourceTurnTable: TurnTimestampTable | undefined;
  const inserted = new Set<string>();
  const anchoredBlocks: Block[] = [];
  let precedingTurnId: string | undefined;
  for (let index = 0; index < source.length; index += 1) {
    const candidate = source[index]!;
    if (candidate.kind === 'subagent') continue;
    anchoredBlocks.push(candidate);
    const candidateTurnId = blockTurnId(candidate);
    const toolCallId =
      candidate.kind === 'tool'
        ? candidate.toolCallId
        : candidate.kind === 'shell'
          ? candidate.commandId
          : undefined;
    if (toolCallId !== undefined) {
      const anchored = byParentTool.get(toolCallId);
      if (anchored !== undefined) {
        for (const subagent of anchored) {
          if (inserted.has(subagent.id)) continue;
          const parentTurnId =
            subagent.parentTurnId ??
            precedingTurnId ??
            lookupNearestTurnByTime(sourceTurnTable ??= buildTurnTimestampTable(source, frameTimes), blockTimelineMs(subagent));
          anchoredBlocks.push(parentTurnId === undefined ? subagent : { ...subagent, parentTurnId });
          inserted.add(subagent.id);
        }
      }
    }
    if (candidateTurnId !== undefined) precedingTurnId = candidateTurnId;
  }

  if (inserted.size === sorted.length) return anchoredBlocks;

  const turnTable = buildTurnTimestampTable(anchoredBlocks, frameTimes);
  const turnRanges = buildTurnRangeMap(anchoredBlocks);
  const lastSlotById = new Map<string, number>();
  for (let index = 0; index < anchoredBlocks.length; index += 1) {
    lastSlotById.set(anchoredBlocks[index]!.id, index);
  }
  const previousIndex = buildPreviousPositionIndex(previous, lastSlotById);
  const list = new BucketedInsertionList(anchoredBlocks, frameTimes);
  const timelineFallbacks: SubagentBlock[] = [];

  for (const subagent of sorted) {
    if (inserted.has(subagent.id)) continue;
    const parentTurnId = subagent.parentTurnId ?? lookupNearestTurnByTime(turnTable, blockTimelineMs(subagent));
    const placed = parentTurnId === undefined ? subagent : { ...subagent, parentTurnId };
    if (parentTurnId === undefined && list.insertPreviousPosition(previousIndex, placed, true)) continue;
    if (placed.parentTurnId !== undefined) {
      const range = turnRanges.get(normalizeTurnId(placed.parentTurnId)!);
      if (range !== undefined) {
        const target = resolveSubagentSlotInTurn(anchoredBlocks, range, placed);
        if (target.side === 'before') list.insertBefore(target.slot, placed);
        else list.insertAfter(target.slot, placed);
        continue;
      }
    }
    timelineFallbacks.push(placed);
  }
  return list.materialize(timelineFallbacks, (left, right) => {
    if (left.kind === 'subagent' && right.kind === 'subagent') return compareSubagentTimeline(left, right);
    return compareTimedBlocks(left, right);
  });
}

/**
 * Lifecycle compact entries land by their own event timestamp (in-place
 * accounting). Terminal entries belong to the turn containing their event;
 * without a timestamp they keep their previous position or their dispatch card.
 * Other timestamp-less entries fall back to the live edge. sent/resumed
 * entries carry the tool call that triggered them: while that ToolBlock is on
 * the page the entry anchors immediately after it — the timeline tiebreak
 * (`subagent-event-…` < `tool-…`) would otherwise park the effect in front of
 * its cause and split the surrounding tool run. Only a paged-out anchor falls
 * back to timeline placement.
 */
function insertSubagentEventBlocks(
  source: readonly Block[],
  events: readonly SubagentEventBlock[],
  previous: readonly Block[],
  frameTimes?: ReadonlyMap<string, number>,
): Block[] {
  const base = source.filter((block) => block.kind !== 'subagent-event');
  if (events.length === 0) return base;

  const toolIndexById = new Map<string, number>();
  const subagentsByAgent = new Map<string, { index: number; block: SubagentBlock }[]>();
  const lastSlotById = new Map<string, number>();
  for (let index = 0; index < base.length; index += 1) {
    const candidate = base[index]!;
    lastSlotById.set(candidate.id, index);
    if (candidate.kind === 'tool' && !toolIndexById.has(candidate.toolCallId)) {
      toolIndexById.set(candidate.toolCallId, index);
    } else if (candidate.kind === 'shell' && !toolIndexById.has(candidate.commandId)) {
      toolIndexById.set(candidate.commandId, index);
    } else if (candidate.kind === 'subagent') {
      const list = subagentsByAgent.get(candidate.subagentId);
      if (list === undefined) subagentsByAgent.set(candidate.subagentId, [{ index, block: candidate }]);
      else list.push({ index, block: candidate });
    }
  }

  const turnRanges = buildTurnRangeMap(base);
  const previousIndex = buildPreviousPositionIndex(previous, lastSlotById);
  const list = new BucketedInsertionList(base, frameTimes);
  const timelineFallbacks: SubagentEventBlock[] = [];
  const withinTurnBySlot = new Map<number, SubagentEventBlock[]>();
  const dispatchStacks = new Map<number, SubagentEventBlock[]>();

  for (const event of events) {
    const anchorId = event.anchorToolCallId;
    if (anchorId !== undefined) {
      const toolIndex = toolIndexById.get(anchorId);
      if (toolIndex !== undefined) {
        list.insertAfter(toolIndex + 1, event);
        continue;
      }
    }
    const terminal = event.event === 'completed' || event.event === 'failed' || event.event === 'cancelled';
    if (event.event === 'spawned') {
      const candidates = subagentsByAgent.get(event.subagentId);
      const dispatch = candidates?.find(
        ({ block }) =>
          event.id === `subagent-event-${event.subagentId}-spawned-${block.taskId ?? ''}` ||
          sameTurnId(block.parentTurnId, event.turnId),
      );
      if (dispatch !== undefined) {
        let stack = dispatchStacks.get(dispatch.index + 1);
        if (stack === undefined) {
          stack = [];
          dispatchStacks.set(dispatch.index + 1, stack);
        }
        stack.unshift(event);
        continue;
      }
      if (event.turnId !== undefined) {
        const range = turnRanges.get(normalizeTurnId(event.turnId)!);
        const slot = range === undefined ? undefined : findWithinTurnSlot(base, range, event);
        if (slot !== undefined) {
          let group = withinTurnBySlot.get(slot);
          if (group === undefined) {
            group = [];
            withinTurnBySlot.set(slot, group);
          }
          group.push(event);
          continue;
        }
      }
    }
    if (terminal && event.turnId !== undefined) {
      const range = turnRanges.get(normalizeTurnId(event.turnId)!);
      const slot = range === undefined ? undefined : findWithinTurnSlot(base, range, event);
      if (slot !== undefined) {
        let group = withinTurnBySlot.get(slot);
        if (group === undefined) {
          group = [];
          withinTurnBySlot.set(slot, group);
        }
        group.push(event);
        continue;
      }
    }
    if (blockTimelineMs(event) === undefined) {
      if (list.insertPreviousPosition(previousIndex, event, true)) continue;
      if (terminal) {
        const dispatch = subagentsByAgent.get(event.subagentId)?.[0];
        if (dispatch !== undefined) {
          let stack = dispatchStacks.get(dispatch.index + 1);
          if (stack === undefined) {
            stack = [];
            dispatchStacks.set(dispatch.index + 1, stack);
          }
          stack.unshift(event);
          continue;
        }
      }
    }
    timelineFallbacks.push(event);
  }

  for (const [slot, stack] of dispatchStacks) {
    for (const event of stack) list.insertAfter(slot, event);
  }
  for (const [slot, group] of withinTurnBySlot) {
    for (const event of group.toSorted(compareTimedBlocks)) {
      list.insertBefore(slot, event);
    }
  }

  return list.materialize(timelineFallbacks, compareTimedBlocks);
}

type ProjectedInteraction = {
  readonly block: ApprovalBlock | QuestionBlock;
  readonly toolCallId?: string;
  readonly turnId?: string;
  readonly stepId?: string;
  readonly frameId?: string;
};

function interactionPlacement(
  interaction: AgentTranscriptInteraction,
  block: ApprovalBlock | QuestionBlock,
): ProjectedInteraction {
  const anchor =
    typeof interaction.anchor === 'object' && interaction.anchor !== null
      ? (interaction.anchor as Record<string, unknown>)
      : undefined;
  const origin =
    typeof interaction.origin === 'object' && interaction.origin !== null
      ? (interaction.origin as Record<string, unknown>)
      : undefined;
  const request =
    typeof interaction.request === 'object' && interaction.request !== null
      ? (interaction.request as Record<string, unknown>)
      : undefined;
  const anchorKind = anchor === undefined ? undefined : recordString(anchor, 'kind');
  const directToolCallId =
    interaction.toolCallId === undefined || interaction.toolCallId === ''
      ? undefined
      : interaction.toolCallId;
  const toolCallId =
    directToolCallId ??
    (anchorKind === 'tool_call' && anchor !== undefined ? recordString(anchor, 'toolCallId', 'tool_call_id') : undefined) ??
    (request === undefined ? undefined : recordString(request, 'toolCallId', 'tool_call_id')) ??
    block.request.tool_call_id;
  const rawTurnId = anchor === undefined ? undefined : anchor['turnId'] ?? anchor['turn_id'];
  const turnId =
    normalizeTurnId(rawTurnId) ??
    normalizeTurnId(origin?.['turnId'] ?? origin?.['turn_id']) ??
    normalizeTurnId(request?.['turnId'] ?? request?.['turn_id']) ??
    normalizeTurnId(block.request.turn_id);
  const frameId =
    anchorKind === 'frame' && anchor !== undefined
      ? recordString(anchor, 'frameId', 'frame_id')
      : undefined;
  const stepId =
    anchor !== undefined
      ? recordString(anchor, 'stepId', 'step_id')
      : undefined;
  return { block, toolCallId, turnId, stepId, frameId };
}

function compareProjectedInteraction(left: ProjectedInteraction, right: ProjectedInteraction): number {
  const leftAt = blockTimelineMs(left.block);
  const rightAt = blockTimelineMs(right.block);
  if (leftAt !== undefined && rightAt !== undefined && leftAt !== rightAt) return leftAt - rightAt;
  if (leftAt !== undefined) return -1;
  if (rightAt !== undefined) return 1;
  return compareTimelineIds(left.block.id, right.block.id);
}

function isSettledInteraction(block: ApprovalBlock | QuestionBlock): boolean {
  return block.kind === 'approval' ? block.resolution !== undefined : block.outcome !== undefined;
}

interface InteractionWindowBounds {
  readonly firstTurnOrdinal?: number;
  readonly firstTurnStartedMs?: number;
}

function insertInteractionBlocks(
  source: readonly Block[],
  interactions: readonly AgentTranscriptInteraction[],
  agentId: string,
  previous: readonly Block[],
  frameTimes?: ReadonlyMap<string, number>,
  windowBounds?: InteractionWindowBounds,
): Block[] {
  const base = source.filter((block) => block.kind !== 'approval' && block.kind !== 'question');
  if (interactions.length === 0) return base;
  // Resolution upserts (`interaction.upsert` with a terminal state) replace
  // the interaction record in the store wholesale and arrive WITHOUT the
  // request payload — rebuilds would fall back to placeholder tool/action
  // text. Carry the pending card's request forward when the upsert omits it
  // or offloads a large request into contentRefs.
  const previousById = new Map(previous.map((block) => [block.id, block]));
  const projected = interactions
    .flatMap((interaction): ProjectedInteraction[] => {
      let block = interactionToBlock(interaction, agentId);
      const contentRefs = (interaction as { readonly contentRefs?: readonly ContentRef[] }).contentRefs;
      const requestOffloaded = contentRefs?.some((ref) => ref.path[0] === 'request') === true;
      if (block?.kind === 'approval') {
        const prior = previousById.get(block.id);
        if (prior?.kind === 'approval' && (interaction.request === undefined || interaction.request === null)) {
          block = {
            ...block,
            request: {
              ...prior.request,
              ...(block.request.turn_id !== undefined ? { turn_id: block.request.turn_id } : {}),
              ...(block.request.created_at !== '' ? { created_at: block.request.created_at } : {}),
            },
          };
        }
      } else if (block?.kind === 'question') {
        const prior = previousById.get(block.id);
        if (
          prior?.kind === 'question' &&
          (interaction.request === undefined ||
            interaction.request === null ||
            (requestOffloaded && block.request.questions.length === 0 && prior.request.questions.length > 0))
        ) {
          block = {
            ...block,
            request: {
              ...prior.request,
              ...(block.request.turn_id !== undefined ? { turn_id: block.request.turn_id } : {}),
              ...(block.request.created_at !== '' ? { created_at: block.request.created_at } : {}),
            },
          };
        }
      }
      return block?.kind === 'approval' || block?.kind === 'question'
        ? [interactionPlacement(interaction, block)]
        : [];
    })
    .toSorted(compareProjectedInteraction);
  if (projected.length === 0) return base;

  const existingIds = new Set<string>();
  const lastSlotById = new Map<string, number>();
  const lastToolById = new Map<string, number>();
  const lastStepAnyTurn = new Map<string, number>();
  const lastStepInTurn = new Map<string, number>();
  for (let index = 0; index < base.length; index += 1) {
    const candidate = base[index]!;
    existingIds.add(candidate.id);
    lastSlotById.set(candidate.id, index);
    if (candidate.kind === 'tool') lastToolById.set(candidate.toolCallId, index);
    else if (candidate.kind === 'shell') lastToolById.set(candidate.commandId, index);
    const stepId = blockStepId(candidate);
    if (stepId !== undefined) {
      lastStepAnyTurn.set(stepId, index);
      const turnId = normalizeTurnId(blockTurnId(candidate));
      if (turnId !== undefined) lastStepInTurn.set(`${turnId}\0${stepId}`, index);
    }
  }

  const turnRanges = buildTurnRangeMap(base);
  const previousIndex = buildPreviousPositionIndex(previous, lastSlotById);
  const list = new BucketedInsertionList(base, frameTimes);
  const withinTurnBySlot = new Map<number, (ApprovalBlock | QuestionBlock)[]>();
  const timelineFallbacks: (ApprovalBlock | QuestionBlock)[] = [];
  const firstTurnOrdinal = windowBounds?.firstTurnOrdinal;
  const firstTurnStartedMs = windowBounds?.firstTurnStartedMs;
  const hasOlderHistory = firstTurnOrdinal !== undefined && firstTurnOrdinal > 0;

  for (const interaction of projected) {
    if (existingIds.has(interaction.block.id)) continue;
    existingIds.add(interaction.block.id);
    if (interaction.frameId !== undefined) {
      const anchor = lastSlotById.get(`agent-frame-${interaction.frameId}`);
      if (anchor !== undefined) {
        list.insertAfter(anchor + 1, interaction.block);
        continue;
      }
    }
    if (interaction.toolCallId !== undefined) {
      const anchor = lastToolById.get(interaction.toolCallId);
      if (anchor !== undefined) {
        list.insertAfter(anchor + 1, interaction.block);
        continue;
      }
    }
    if (interaction.stepId !== undefined) {
      const anchor = interaction.turnId === undefined
        ? lastStepAnyTurn.get(interaction.stepId)
        : lastStepInTurn.get(`${normalizeTurnId(interaction.turnId)!}\0${interaction.stepId}`);
      if (anchor !== undefined) {
        list.insertAfter(anchor + 1, interaction.block);
        continue;
      }
    }
    if (interaction.turnId !== undefined) {
      const normalizedTurnId = normalizeTurnId(interaction.turnId)!;
      const range = turnRanges.get(normalizedTurnId);
      if (range !== undefined) {
        if (interaction.block.kind === 'question' || isSettledInteraction(interaction.block)) {
          const slot = findWithinTurnSlot(base, range, interaction.block);
          if (slot !== undefined) {
            let group = withinTurnBySlot.get(slot);
            if (group === undefined) {
              group = [];
              withinTurnBySlot.set(slot, group);
            }
            group.push(interaction.block);
            continue;
          }
        }
        if (range.lastWork >= 0) {
          list.insertAfter(range.lastWork + 1, interaction.block);
        } else if (
          isSettledInteraction(interaction.block) &&
          range.last > range.first &&
          base[range.last]?.kind === 'assistant'
        ) {
          list.insertBefore(range.last, interaction.block);
        } else {
          list.insertAfter(range.last + 1, interaction.block);
        }
        continue;
      }
      const targetOrdinal = turnNumberOf(normalizedTurnId);
      if (
        isSettledInteraction(interaction.block) &&
        hasOlderHistory &&
        targetOrdinal !== undefined &&
        targetOrdinal < firstTurnOrdinal
      ) {
        continue;
      }
      if (
        targetOrdinal !== undefined &&
        (firstTurnOrdinal === undefined || targetOrdinal >= firstTurnOrdinal) &&
        blockTimelineMs(interaction.block) === undefined
      ) {
        const nextTurnSlot = base.findIndex((candidate) => {
          const candidateOrdinal = turnNumberOf(blockTurnId(candidate));
          return candidateOrdinal !== undefined && candidateOrdinal > targetOrdinal;
        });
        if (nextTurnSlot >= 0) {
          list.insertBefore(nextTurnSlot, interaction.block);
          continue;
        }
      }
    }
    const recordedMs = blockTimelineMs(interaction.block);
    if (isSettledInteraction(interaction.block) && recordedMs === undefined) continue;
    if (
      isSettledInteraction(interaction.block) &&
      interaction.turnId === undefined &&
      hasOlderHistory &&
      firstTurnStartedMs !== undefined &&
      recordedMs !== undefined &&
      recordedMs < firstTurnStartedMs
    ) {
      continue;
    }
    if (interaction.block.kind === 'question' && recordedMs !== undefined) {
      timelineFallbacks.push(interaction.block);
      continue;
    }
    if (list.insertPreviousPosition(previousIndex, interaction.block, true)) continue;
    timelineFallbacks.push(interaction.block);
  }

  for (const [slot, group] of withinTurnBySlot) {
    for (const block of group.toSorted(compareTimedBlocks)) {
      list.insertBefore(slot, block);
    }
  }

  return list.materialize(timelineFallbacks, compareTimedBlocks);
}

function isPromptIdentity(block: Block, promptId: string, userMessageId?: string): boolean {
  if (block.kind !== 'user') return false;
  return (
    block.promptId === promptId ||
    block.userMessageId === promptId ||
    (userMessageId !== undefined && block.userMessageId === userMessageId)
  );
}

function isUnstartedPromptBlock(block: Block, prompt: TranscriptPrompt): boolean {
  return block.kind === 'user' && block.turnId === undefined &&
    (block.promptId !== undefined ? block.promptId === prompt.promptId : isPromptIdentity(block, prompt.promptId, prompt.userMessageId));
}

function sameMedia(
  left: readonly MediaRef[] | undefined,
  right: readonly MediaRef[] | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  return left.every((item, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      item.kind === other.kind &&
      item.url === other.url &&
      item.path === other.path &&
      item.name === other.name &&
      item.mime === other.mime &&
      item.size === other.size &&
      item.fileId === other.fileId
    );
  });
}

function upsertPromptItemBlocks(
  blocks: readonly Block[],
  item: PromptItem,
  mediaOverride?: readonly MediaRef[],
  contentWindow?: Pick<Parameters<typeof classifiedTextToBlocks>[0], 'contentSource' | 'contentPending' | 'promptTextParts'> & {
    readonly contentRefs?: readonly ContentRef[];
  },
): readonly Block[] {
  const projection = projectMessageContent(item.content, contentWindow?.contentRefs);
  const media = mediaOverride ?? projection.media;
  const nextMedia = media.length === 0 ? undefined : media;
  const queuedContent = item.status === 'queued' ? item.content : undefined;
  const stableIndex = blocks.findIndex(
    (block): block is UserBlock =>
      block.kind === 'user' &&
      (block.userMessageId === item.user_message_id || block.promptId === item.prompt_id),
  );
  const previous = stableIndex < 0 ? undefined : blocks[stableIndex] as UserBlock;
  const sourceOrigin = item.origin === undefined ? previous?.sourceOrigin : item.origin;
  const preferPromptSource =
    contentWindow?.contentSource !== undefined &&
    (previous?.contentSource === undefined || previous.contentSource.kind === 'marker');
  const contentSource = preferPromptSource
    ? contentWindow.contentSource
    : contentWindow?.contentSource ?? previous?.contentSource;
  const contentPending = preferPromptSource
    ? contentWindow.contentPending
    : contentWindow?.contentPending ?? previous?.contentPending;
  const promptTextParts = contentWindow?.promptTextParts ?? extractPromptTextParts(item.content) ?? previous?.promptTextParts;
  const origin = sourceOrigin === undefined ? { kind: 'user' } : originFromRecord({ origin: sourceOrigin }) ?? { kind: 'unknown' };
  const classified = classifyTranscriptText({ text: projection.text, presentation: projection.presentation, role: 'user', origin });
  const text = classified.text;
  const additions = classifiedTextToBlocks({
    id: item.user_message_id,
    classified,
    createdAt: item.created_at,
    media,
    contentSource,
    contentPending,
    promptTextParts,
    promptId: item.prompt_id,
    userMessageId: item.user_message_id,
    promptStatus: item.status,
  }).map((block): Block => block.kind === 'user' ? { ...block, queuedContent, sourceOrigin } : block);
  const incoming = additions.find((block): block is UserBlock => block.kind === 'user');
  if (previous !== undefined && classified.lane !== 'you' && classified.lane !== 'peer') {
    return upsertPromptItemBlocks(blocks.filter((block) => block !== previous), { ...item, origin: sourceOrigin }, mediaOverride, contentWindow);
  }
  if (stableIndex >= 0) {
    const existing = blocks[stableIndex] as UserBlock;
    const nextStatus = isRegeneratingJournalUser(existing, {
      promptId: item.prompt_id,
      userMessageId: item.user_message_id,
      status: item.status,
    })
      ? undefined
      : item.status;
    const reminders = reminderBlocks(item.user_message_id, item.created_at, classified.reminders, existing.turnId,
      classified.origin?.kind === 'injection' ? classified.origin : undefined, contentSource);
    const reminderPrefix = `reminder-${item.user_message_id}-`;
    const isPromptReminder = (block: Block) => block.kind === 'system-reminder' && block.id.startsWith(reminderPrefix);
    if (
      existing.promptStatus === nextStatus &&
      existing.text === text &&
      transcriptValueEquals(existing.presentation, projection.presentation) &&
      sameMedia(existing.media, nextMedia) &&
      transcriptValueEquals(existing.queuedContent, queuedContent) &&
      transcriptValueEquals(existing.sourceOrigin, sourceOrigin) &&
      transcriptValueEquals(existing.via, incoming?.via ?? existing.via) &&
      transcriptValueEquals(existing.contentSource, contentSource) &&
      existing.contentPending === contentPending &&
      transcriptValueEquals(existing.promptTextParts, promptTextParts) &&
      transcriptValueEquals(blocks.filter(isPromptReminder), reminders)
    ) {
      return blocks;
    }
    const next = blocks.filter((block) => !isPromptReminder(block));
    const index = next.indexOf(existing);
    next.splice(index, 1, {
      ...existing, text, presentation: projection.presentation, promptStatus: nextStatus, media: nextMedia, queuedContent, sourceOrigin, contentSource, contentPending, promptTextParts,
      via: incoming?.via ?? existing.via,
      agentMessage: incoming?.agentMessage, bridgedPeer: incoming?.bridgedPeer, peerThread: incoming?.peerThread,
      roomMessage: incoming?.roomMessage, branchFold: incoming?.branchFold,
    }, ...reminders);
    return next;
  }
  const placeholderIndex =
    item.status === 'running'
      ? blocks.findLastIndex(
          (block): block is UserBlock =>
            block.kind === 'user' &&
            block.userMessageId === undefined &&
            block.promptId === undefined &&
            block.text === text,
        )
      : -1;
  if (placeholderIndex >= 0 && additions[0]?.kind === 'user') {
    const next = blocks.slice();
    next.splice(placeholderIndex, 1, ...additions);
    return next;
  }
  return additions.length === 0 ? blocks : [...blocks, ...additions];
}

function stampPromptIdentity(
  blocks: readonly Block[],
  prompt: TranscriptPrompt,
  promptStatus: PromptStatus | undefined,
): Block[] {
  const next = [...blocks];
  const matchIndex = next.findIndex((block) => isPromptIdentity(block, prompt.promptId, prompt.userMessageId));
  if (matchIndex >= 0) {
    const existing = next[matchIndex]!;
    if (existing.kind !== 'user') return next;
    const userMessageId = existing.userMessageId ?? prompt.userMessageId;
    if (existing.userMessageId === userMessageId && existing.promptStatus === promptStatus && existing.queuedContent === undefined) return next;
    const identity = userMessageId ?? existing.id.replace(/^user-/, '');
    next[matchIndex] = {
      ...existing,
      id: `user-${identity}`,
      promptId: existing.promptId ?? prompt.promptId,
      userMessageId,
      promptStatus,
      queuedContent: undefined,
    };
    return next;
  }
  const index = next.findLastIndex(
    (block): block is UserBlock =>
      block.kind === 'user' &&
      block.turnId !== undefined &&
      block.promptId === undefined &&
      block.userMessageId === undefined,
  );
  if (index < 0) return next;
  const existing = next[index] as UserBlock;
  const identity = prompt.userMessageId ?? existing.userMessageId ?? existing.id.replace(/^user-/, '');
  next[index] = {
    ...existing,
    id: `user-${identity}`,
    promptId: prompt.promptId,
    userMessageId: prompt.userMessageId ?? existing.userMessageId,
    promptStatus,
  };
  return next;
}

function keepPreviousUser(
  next: readonly Block[],
  previousUser: UserBlock | undefined,
  previous: readonly Block[],
): Block[] {
  if (previousUser === undefined) return [...next];
  if (next.some((block) => block.id === previousUser.id || (block.kind === 'user' && isPromptIdentity(block, previousUser.promptId ?? '', previousUser.userMessageId)))) {
    return [...next];
  }
  const merged = [...next];
  if (insertAtPreviousPosition(merged, previousUser, previous)) return merged;
  insertByTimeline(merged, previousUser);
  return merged;
}

function buildLatestPromptSettlementMap(prompts: readonly TranscriptPrompt[]): ReadonlyMap<string, number> {
  const latestByUserMessage = new Map<string, number>();
  for (const prompt of prompts) {
    if (prompt.userMessageId === undefined) continue;
    if (prompt.status === 'aborted' && prompt.abortedBeforeStart === true) continue;
    const settledAt = timestampMs(prompt.finishedAt ?? prompt.createdAt) ?? 0;
    const prev = latestByUserMessage.get(prompt.userMessageId);
    if (prev === undefined || settledAt > prev) latestByUserMessage.set(prompt.userMessageId, settledAt);
  }
  return latestByUserMessage;
}

function isSupersededByLaterPrompt(prompt: TranscriptPrompt, latestByUserMessage: ReadonlyMap<string, number>): boolean {
  if (prompt.userMessageId === undefined) return false;
  const settledAt = timestampMs(prompt.finishedAt ?? prompt.createdAt) ?? 0;
  return (latestByUserMessage.get(prompt.userMessageId) ?? settledAt) > settledAt;
}

interface UserPromptIndex {
  readonly slots: Block[];
  readonly removed: Set<number>;
  readonly byPromptId: Map<string, number[]>;
  readonly byUserMessageId: Map<string, number[]>;
  readonly unattributedTurnUserIndices: number[];
}

function addSlotToMap(map: Map<string, number[]>, key: string | undefined, slot: number): void {
  if (key === undefined) return;
  const list = map.get(key);
  if (list === undefined) map.set(key, [slot]);
  else if (!list.includes(slot)) list.push(slot);
}

function buildUserPromptIndex(blocks: readonly Block[]): UserPromptIndex {
  const slots = [...blocks];
  const removed = new Set<number>();
  const byPromptId = new Map<string, number[]>();
  const byUserMessageId = new Map<string, number[]>();
  const unattributedTurnUserIndices: number[] = [];
  for (let index = 0; index < slots.length; index += 1) {
    const block = slots[index]!;
    if (block.kind !== 'user') continue;
    addSlotToMap(byPromptId, block.promptId, index);
    addSlotToMap(byUserMessageId, block.userMessageId, index);
    if (block.turnId !== undefined && block.promptId === undefined && block.userMessageId === undefined) {
      unattributedTurnUserIndices.push(index);
    }
  }
  return { slots, removed, byPromptId, byUserMessageId, unattributedTurnUserIndices };
}

function matchingUserSlots(index: UserPromptIndex, promptId: string, userMessageId?: string): number[] {
  const out: number[] = [];
  const push = (slot: number) => {
    if (index.removed.has(slot) || out.includes(slot)) return;
    const candidate = index.slots[slot];
    if (candidate?.kind === 'user' && isPromptIdentity(candidate, promptId, userMessageId)) out.push(slot);
  };
  for (const slot of index.byPromptId.get(promptId) ?? []) push(slot);
  for (const slot of index.byUserMessageId.get(promptId) ?? []) push(slot);
  if (userMessageId !== undefined) {
    for (const slot of index.byUserMessageId.get(userMessageId) ?? []) push(slot);
  }
  out.sort((left, right) => left - right);
  return out;
}

function stampPromptIdentityInIndex(
  index: UserPromptIndex,
  prompt: TranscriptPrompt,
  promptStatus: PromptStatus | undefined,
): void {
  const matches = matchingUserSlots(index, prompt.promptId, prompt.userMessageId);
  if (matches.length > 0) {
    const matchIndex = matches[0]!;
    const existing = index.slots[matchIndex];
    if (existing?.kind !== 'user') return;
    const userMessageId = existing.userMessageId ?? prompt.userMessageId;
    if (existing.userMessageId === userMessageId && existing.promptStatus === promptStatus && existing.queuedContent === undefined) return;
    const identity = userMessageId ?? existing.id.replace(/^user-/, '');
    const nextPromptId = existing.promptId ?? prompt.promptId;
    index.slots[matchIndex] = {
      ...existing,
      id: `user-${identity}`,
      promptId: nextPromptId,
      userMessageId,
      promptStatus,
      queuedContent: undefined,
    };
    addSlotToMap(index.byPromptId, nextPromptId, matchIndex);
    addSlotToMap(index.byUserMessageId, userMessageId, matchIndex);
    return;
  }
  while (index.unattributedTurnUserIndices.length > 0) {
    const slot = index.unattributedTurnUserIndices.at(-1)!;
    const candidate = index.slots[slot];
    if (
      index.removed.has(slot) ||
      candidate?.kind !== 'user' ||
      candidate.turnId === undefined ||
      candidate.promptId !== undefined ||
      candidate.userMessageId !== undefined
    ) {
      index.unattributedTurnUserIndices.pop();
      continue;
    }
    index.unattributedTurnUserIndices.pop();
    const identity = prompt.userMessageId ?? candidate.userMessageId ?? candidate.id.replace(/^user-/, '');
    const userMessageId = prompt.userMessageId ?? candidate.userMessageId;
    index.slots[slot] = {
      ...candidate,
      id: `user-${identity}`,
      promptId: prompt.promptId,
      userMessageId,
      promptStatus,
    };
    addSlotToMap(index.byPromptId, prompt.promptId, slot);
    addSlotToMap(index.byUserMessageId, userMessageId, slot);
    return;
  }
}

function settleCompletedPromptInIndex(index: UserPromptIndex, prompt: TranscriptPrompt): void {
  stampPromptIdentityInIndex(index, prompt, undefined);
  const matches = matchingUserSlots(index, prompt.promptId, prompt.userMessageId);
  if (matches.length === 0) return;
  let keepSlot = matches[0]!;
  if (matches.length > 1) {
    const turnSlot = matches.find((slot) => (index.slots[slot] as UserBlock).turnId !== undefined) ?? matches[0]!;
    const keepId = index.slots[turnSlot]!.id;
    keepSlot = turnSlot;
    for (const slot of matches) {
      if (index.slots[slot]!.id !== keepId) index.removed.add(slot);
    }
  }
  for (const slot of matches) {
    if (index.removed.has(slot)) continue;
    const current = index.slots[slot] as UserBlock;
    if (current.promptStatus !== undefined || current.queuedContent !== undefined) {
      index.slots[slot] = { ...current, promptStatus: undefined, queuedContent: undefined };
    }
  }
  void keepSlot;
}

function materializeUserPromptIndex(index: UserPromptIndex): Block[] {
  if (index.removed.size === 0) return index.slots;
  return index.slots.filter((_, slot) => !index.removed.has(slot));
}

function settleCompletedPrompts(blocks: readonly Block[], prompts: readonly TranscriptPrompt[]): Block[] {
  const completed = prompts.filter((prompt) => prompt.status === 'completed');
  if (completed.length === 0) return [...blocks];
  const index = buildUserPromptIndex(blocks);
  for (const prompt of completed) {
    settleCompletedPromptInIndex(index, prompt);
  }
  return materializeUserPromptIndex(index);
}

function isRegeneratingJournalUser(
  existing: Pick<UserBlock, 'userMessageId' | 'promptId' | 'promptStatus'> | undefined,
  prompt: { readonly promptId: string; readonly userMessageId?: string; readonly status: string },
): boolean {
  return (
    existing !== undefined &&
    existing.userMessageId !== undefined &&
    existing.userMessageId === prompt.userMessageId &&
    existing.promptId !== undefined &&
    existing.promptId !== prompt.promptId
  );
}

export const EARLIER_PROMPT_OUTCOMES_ID = 'notice-prompt-outcomes-earlier';

type TerminalPrompt = TranscriptPrompt & { readonly status: 'failed' | 'aborted' | 'blocked' };

interface PromptOutcomeContext {
  /** Start of the oldest loaded turn; anything settled before it is history. */
  readonly windowStartMs: number | undefined;
  /** promptId / message id → the turn it opened. */
  readonly turns: ReadonlyMap<string, { readonly turnId: string; readonly promptId?: string; readonly state?: string; readonly endedAt?: string; readonly error?: string; readonly errorDetails?: string }>;
  /** Message ids recorded in canonical conversation history (`message.delivery` / turn). */
  readonly historyIds: ReadonlySet<string>;
}

function promptOutcomeContext(
  blocks: readonly Block[],
  items: AgentTranscriptProjectionSource['items'],
): PromptOutcomeContext {
  const turns = new Map<string, { turnId: string; promptId?: string; state?: string; endedAt?: string; error?: string; errorDetails?: string }>();
  const historyIds = new Set<string>();
  let windowStartMs: number | undefined;
  for (const item of items as readonly { readonly kind: string }[]) {
    if (item.kind === 'marker') {
      const marker = item as { readonly marker?: string; readonly markerId?: string; readonly payload?: unknown };
      if (marker.marker === 'message.delivery') {
        const payload = typeof marker.payload === 'object' && marker.payload !== null ? marker.payload as Record<string, unknown> : undefined;
        const messageId =
          (payload === undefined ? undefined : recordString(payload, 'messageId')) ??
          (marker.markerId?.startsWith('message-delivery:') ? marker.markerId.slice('message-delivery:'.length) : undefined);
        if (messageId !== undefined) historyIds.add(messageId);
      }
      continue;
    }
    if (item.kind !== 'turn') continue;
    const turn = item as unknown as {
      readonly turnId: string;
      readonly state?: string;
      readonly promptId?: string;
      readonly error?: string;
      readonly errorDetails?: string;
      readonly startedAt?: string;
      readonly endedAt?: string;
      readonly origin?: PromptOriginLike;
    };
    const started = timestampMs(turn.startedAt);
    if (started !== undefined && (windowStartMs === undefined || started < windowStartMs)) windowStartMs = started;
    const identity = identityFromTurnOrigin(turn.origin);
    const entry = {
      turnId: turn.turnId,
      promptId: turn.promptId ?? identity.promptId,
      state: turn.state,
      endedAt: turn.endedAt,
      error: turn.error,
      errorDetails: turn.errorDetails,
    };
    for (const key of [turn.promptId, identity.promptId, identity.userMessageId, turnMessageId(turn)]) {
      if (key !== undefined) {
        turns.set(key, entry);
        historyIds.add(key);
      }
    }
  }
  if (windowStartMs === undefined) {
    for (const block of blocks) {
      const at = block.kind === 'user' ? timestampMs(block.createdAt) : undefined;
      if (at !== undefined && (windowStartMs === undefined || at < windowStartMs)) windowStartMs = at;
    }
  }
  return { windowStartMs, turns, historyIds };
}

function promptOutcomeOf(prompt: TerminalPrompt, context: PromptOutcomeContext, user?: UserBlock): PromptOutcome {
  const turn =
    context.turns.get(prompt.promptId) ??
    (prompt.userMessageId === undefined ? undefined : context.turns.get(prompt.userMessageId));
  const delivered = turn !== undefined || user?.turnId !== undefined;
  const inHistory =
    delivered ||
    user?.promptOutcome?.inHistory === true ||
    user?.contentSource?.kind === 'marker' ||
    user?.contentSource?.kind === 'turn' ||
    user?.contentSource?.kind === 'frame' ||
    context.historyIds.has(prompt.promptId) ||
    (prompt.userMessageId !== undefined && context.historyIds.has(prompt.userMessageId)) ||
    (user?.userMessageId !== undefined && context.historyIds.has(user.userMessageId));
  return {
    status: prompt.status,
    at: prompt.finishedAt,
    error: turn?.error ?? prompt.error,
    errorDetails: combineDistinctDiagnostics(turn?.errorDetails, prompt.errorDetails),
    delivered,
    inHistory,
  };
}

/**
 * Hang a failed / aborted prompt's outcome on its message bubble. Returns
 * undefined when the message is not on the page: its turn sits in a history
 * page that is not loaded yet, so it joins the one "earlier" row instead of
 * becoming an orphan divider at the top of the window.
 */
function mergeSettledPromptUserBlock(
  user: UserBlock,
  prompt: TerminalPrompt,
  context: PromptOutcomeContext,
): UserBlock {
  const parts = promptContentParts(prompt.content);
  const contentPending = prompt.contentRefs?.some((ref) => ref.path[0] === 'content') === true;
  const promptTextParts = extractPromptTextParts(prompt.content, prompt.contentRefs);
  const projection = parts.length > 0 ? projectMessageContent(parts, prompt.contentRefs) : undefined;
  const classified =
    projection === undefined
      ? undefined
      : classifyTranscriptText({
          text: projection.text,
          presentation: projection.presentation,
          role: 'user',
          origin: user.sourceOrigin !== undefined
            ? (originFromRecord({ origin: user.sourceOrigin }) ?? { kind: 'user' })
            : (originFromRecord(prompt) ?? { kind: 'user' }),
        });
  const canAdoptPromptSource =
    user.contentSource === undefined ||
    user.contentSource.kind === 'marker' ||
    (user.contentSource.kind === 'prompt' && user.contentSource.id === prompt.promptId);
  const usePromptText =
    classified !== undefined &&
    (user.turnId === undefined
      ? classified.text.length >= user.text.length ||
        (user.contentSource?.kind === 'marker' && user.contentPending === true && !contentPending)
      : classified.text.length > user.text.length && canAdoptPromptSource);
  const text = usePromptText ? classified.text : user.text;
  const presentation =
    usePromptText
      ? classified.presentation ?? user.presentation
      : user.presentation ?? classified?.presentation;
  const media =
    user.media !== undefined && user.media.length > 0
      ? user.media
      : projection !== undefined && projection.media.length > 0
        ? projection.media
        : user.media;
  const promptSource =
    parts.length > 0 || contentPending ? ({ kind: 'prompt' as const, id: prompt.promptId }) : undefined;
  const adoptPromptSource =
    promptSource !== undefined &&
    canAdoptPromptSource &&
    (usePromptText || parts.length === 0 || user.contentSource?.kind === 'prompt' || (user.contentPending === true && contentPending));
  const nextContentSource = adoptPromptSource ? promptSource : user.contentSource;
  const nextContentPending =
    nextContentSource?.kind === 'prompt' && nextContentSource.id === prompt.promptId
      ? (usePromptText || parts.length === 0 ? contentPending : user.contentPending === true && contentPending)
      : user.contentPending;
  const nextPromptTextParts = adoptPromptSource && usePromptText ? promptTextParts : user.promptTextParts;
  return {
    ...user,
    text,
    presentation,
    media,
    promptId: user.promptId ?? prompt.promptId,
    userMessageId: user.userMessageId ?? prompt.userMessageId,
    contentSource: nextContentSource,
    contentPending: nextContentPending,
    promptTextParts: nextPromptTextParts,
    promptStatus: undefined,
    queuedContent: undefined,
    promptOutcome: promptOutcomeOf(prompt, context, user),
  };
}

/** One quiet row at the top of the window for every settled prompt it cannot show. */
function earlierPromptOutcomesBlock(prompts: readonly TerminalPrompt[]): NoticeBlock {
  const outcomes: EarlierPromptOutcome[] = prompts
    .toSorted((a, b) => (timestampMs(a.finishedAt ?? a.createdAt) ?? 0) - (timestampMs(b.finishedAt ?? b.createdAt) ?? 0))
    .map((prompt) => {
      const text = splitSystemReminders(projectMessageContent(promptContentParts(prompt.content), prompt.contentRefs).text).text;
      return {
        promptId: prompt.promptId,
        userMessageId: prompt.userMessageId,
        status: prompt.status,
        at: prompt.finishedAt,
        text: text === '' ? undefined : text.slice(0, 280),
      };
    });
  return {
    kind: 'notice',
    id: EARLIER_PROMPT_OUTCOMES_ID,
    text: `${outcomes.length} earlier prompts did not complete`,
    tone: 'neutral',
    i18n: { key: 'notice.earlierPromptOutcomes', params: { count: outcomes.length } },
    earlierPromptOutcomes: outcomes,
  };
}

function normalizeStaleRunningPrompt(
  raw: TranscriptPrompt,
  context: PromptOutcomeContext,
  previousUser: UserBlock | undefined,
): TranscriptPrompt {
  if (raw.status !== 'running') return raw;
  if (isRegeneratingJournalUser(previousUser, raw)) return raw;
  const byPromptId = context.turns.get(raw.promptId);
  const byMessageId = raw.userMessageId === undefined ? undefined : context.turns.get(raw.userMessageId);
  const ownerTurn =
    byPromptId ??
    (byMessageId !== undefined && (byMessageId.promptId === undefined || byMessageId.promptId === raw.promptId)
      ? byMessageId
      : undefined);
  if (ownerTurn !== undefined) {
    if (ownerTurn.state === undefined || ownerTurn.state === 'running') return raw;
    const status: TranscriptPrompt['status'] =
      ownerTurn.state === 'completed'
        ? 'completed'
        : ownerTurn.state === 'failed'
          ? 'failed'
          : ownerTurn.state === 'blocked'
            ? 'blocked'
            : 'aborted';
    return {
      ...raw,
      status,
      finishedAt: raw.finishedAt ?? ownerTurn.endedAt,
      error: raw.error ?? ownerTurn.error,
      errorDetails: combineDistinctDiagnostics(raw.errorDetails, ownerTurn.errorDetails),
    };
  }
  const hasPreviousPending =
    previousUser?.promptStatus === 'queued' || previousUser?.promptStatus === 'running';
  const createdMs = timestampMs(raw.createdAt);
  if (
    !hasPreviousPending &&
    createdMs !== undefined &&
    context.windowStartMs !== undefined &&
    createdMs < context.windowStartMs
  ) {
    return { ...raw, status: 'aborted' };
  }
  return raw;
}

function mergeTranscriptPromptBlocks(
  blocks: Block[],
  prompts: readonly TranscriptPrompt[],
  previous: readonly Block[] = [],
  items: AgentTranscriptProjectionSource['items'] = [],
  frameTimes?: ReadonlyMap<string, number>,
): Block[] {
  if (prompts.length === 0) return blocks;
  const context = promptOutcomeContext(blocks, items);
  const previousUserByPrompt = new Map<string, UserBlock>();
  const previousUserByMessage = new Map<string, UserBlock>();
  for (const candidate of previous) {
    if (candidate.kind !== 'user') continue;
    if (candidate.promptId !== undefined && !previousUserByPrompt.has(candidate.promptId)) {
      previousUserByPrompt.set(candidate.promptId, candidate);
    }
    if (candidate.userMessageId !== undefined && !previousUserByMessage.has(candidate.userMessageId)) {
      previousUserByMessage.set(candidate.userMessageId, candidate);
    }
  }
  const findPreviousUser = (prompt: TranscriptPrompt): UserBlock | undefined =>
    previousUserByPrompt.get(prompt.promptId) ??
    previousUserByMessage.get(prompt.promptId) ??
    (prompt.userMessageId === undefined ? undefined : previousUserByMessage.get(prompt.userMessageId));
  const effectivePrompts = prompts.map((prompt) => normalizeStaleRunningPrompt(prompt, context, findPreviousUser(prompt)));
  const latestByUserMessage = buildLatestPromptSettlementMap(effectivePrompts);

  let index = buildUserPromptIndex(blocks);
  const flushIndex = (): Block[] => {
    const out = materializeUserPromptIndex(index);
    index = buildUserPromptIndex(out);
    return out;
  };
  const previousFallbackInsertions: Block[] = [];
  const timelineInsertions: Block[] = [];
  const earlier: TerminalPrompt[] = [];

  for (const prompt of effectivePrompts) {
    if (prompt.originKind === 'cron_job') continue;
    if (prompt.status === 'completed') {
      settleCompletedPromptInIndex(index, prompt);
      continue;
    }
    if (prompt.status === 'aborted' || prompt.status === 'failed' || prompt.status === 'blocked') {
      const matches = matchingUserSlots(index, prompt.promptId, prompt.userMessageId);
      if (prompt.status === 'aborted' && prompt.abortedBeforeStart === true) {
        for (const slot of matches) {
          if (isUnstartedPromptBlock(index.slots[slot]!, prompt)) index.removed.add(slot);
        }
        continue;
      }
      for (const slot of matches) {
        const current = index.slots[slot] as UserBlock;
        if (current.promptStatus !== undefined || current.queuedContent !== undefined) {
          index.slots[slot] = { ...current, promptStatus: undefined, queuedContent: undefined };
        }
      }
      // One outcome per message: a later prompt for the same message (a
      // retry, a regenerate, a second failure) speaks for it instead.
      if (isSupersededByLaterPrompt(prompt, latestByUserMessage)) continue;
      const terminal: TerminalPrompt = { ...prompt, status: prompt.status };
      if (matches.length > 0) {
        const slot = matches[0]!;
        const user = index.slots[slot] as UserBlock;
        const settled = mergeSettledPromptUserBlock(user, terminal, context);
        index.slots[slot] = settled;
        addSlotToMap(index.byPromptId, settled.promptId, slot);
        addSlotToMap(index.byUserMessageId, settled.userMessageId, slot);
        continue;
      }
      const previousUser = findPreviousUser(terminal);
      if (previousUser !== undefined && previousUser.turnId === undefined) {
        previousFallbackInsertions.push(mergeSettledPromptUserBlock(previousUser, terminal, context));
        continue;
      }
      const createdMs = timestampMs(terminal.createdAt);
      const insideWindow =
        context.windowStartMs === undefined || (createdMs !== undefined && createdMs >= context.windowStartMs);
      if (!insideWindow || context.turns.has(terminal.promptId)) {
        earlier.push(terminal);
        continue;
      }
      const parts = promptContentParts(terminal.content);
      const contentPending = terminal.contentRefs?.some((ref) => ref.path[0] === 'content') === true;
      if (parts.length === 0 && !contentPending) {
        earlier.push(terminal);
        continue;
      }
      const projection = projectMessageContent(parts, terminal.contentRefs);
      const identity = terminal.userMessageId ?? terminal.promptId;
      const created = classifiedTextToBlocks({
        id: identity,
        classified: classifyTranscriptText({ text: projection.text, presentation: projection.presentation, role: 'user', origin: originFromRecord(terminal) ?? { kind: 'user' } }),
        createdAt: terminal.createdAt,
        media: projection.media,
        promptId: terminal.promptId,
        userMessageId: terminal.userMessageId,
        contentSource: { kind: 'prompt', id: terminal.promptId },
        contentPending,
        promptTextParts: extractPromptTextParts(terminal.content, terminal.contentRefs),
      });
      for (const block of created) {
        timelineInsertions.push(block.kind === 'user' ? { ...block, promptOutcome: promptOutcomeOf(terminal, context) } : block);
      }
      continue;
    }
    if (prompt.status !== 'queued' && prompt.status !== 'running') {
      continue;
    }
    const parts = promptContentParts(prompt.content);
    const projection = projectMessageContent(parts, prompt.contentRefs);
    const contentPending = prompt.contentRefs?.some((ref) => ref.path[0] === 'content') === true;
    if (prompt.status === 'running') {
      const previousUser = findPreviousUser(prompt);
      if (isRegeneratingJournalUser(previousUser, prompt)) {
        const nextAfterKeep = keepPreviousUser(materializeUserPromptIndex(index), previousUser, previous);
        const stamped = stampPromptIdentity(nextAfterKeep, prompt, undefined);
        index = buildUserPromptIndex(stamped);
        continue;
      }
      stampPromptIdentityInIndex(index, prompt, 'running');
      if (matchingUserSlots(index, prompt.promptId, prompt.userMessageId).some((slot) => (index.slots[slot] as UserBlock).turnId !== undefined)) {
        continue;
      }
      if (parts.length === 0 && !contentPending) continue;
    }
    if (prompt.steeredAt !== undefined) continue;
    if (parts.length === 0 && prompt.userMessageId === undefined && !contentPending) continue;
    const item: PromptItem = {
      prompt_id: prompt.promptId,
      user_message_id: prompt.userMessageId ?? prompt.promptId,
      status: prompt.status,
      content: parts.length > 0 ? parts : [{ type: 'text', text: projection.text }],
      created_at: prompt.createdAt,
      append_timing: prompt.appendTiming,
      revision: prompt.revision,
    };
    let next = [...upsertPromptItemBlocks(flushIndex(), item, projection.media.length > 0 ? projection.media : undefined, {
      contentSource: { kind: 'prompt', id: prompt.promptId },
      contentPending,
      promptTextParts: extractPromptTextParts(prompt.content, prompt.contentRefs),
      contentRefs: prompt.contentRefs,
    })];
    const owner = prompt.status === 'running' ? context.turns.get(prompt.promptId) : undefined;
    if (owner !== undefined) {
      const userIndex = next.findIndex((block) => block.kind === 'user' && block.turnId === undefined && isPromptIdentity(block, prompt.promptId, prompt.userMessageId));
      const turnStart = next.findIndex((block) => sameTurnId(blockTurnId(block), owner.turnId));
      if (userIndex >= 0 && turnStart >= 0 && turnStart < userIndex) {
        const user = next[userIndex] as UserBlock;
        next.splice(userIndex, 1);
        next.splice(turnStart, 0, { ...user, turnId: owner.turnId });
      }
    }
    index = buildUserPromptIndex(next);
  }

  let next = materializeUserPromptIndex(index);
  if (previousFallbackInsertions.length > 0 || timelineInsertions.length > 0) {
    const lastSlotById = new Map<string, number>();
    for (let i = 0; i < next.length; i += 1) lastSlotById.set(next[i]!.id, i);
    const previousIndex = buildPreviousPositionIndex(previous, lastSlotById);
    const list = new BucketedInsertionList(next, frameTimes);
    const fallbacks = [...timelineInsertions];
    for (const block of previousFallbackInsertions) {
      if (!list.insertPreviousPosition(previousIndex, block, true)) fallbacks.push(block);
    }
    next = list.materialize(fallbacks, compareTimedBlocks);
  }
  if (earlier.length > 0) next = [earlierPromptOutcomesBlock(earlier), ...next];
  return next;
}

export function retainPendingPromptBlocks(previous: readonly Block[], next: Block[]): Block[] {
  const known = new Set<string>();
  for (const block of next) {
    if (block.kind !== 'user') continue;
    if (block.promptId !== undefined) known.add(`p:${block.promptId}`);
    if (block.userMessageId !== undefined) known.add(`u:${block.userMessageId}`);
  }
  const extras: Block[] = [];
  for (const block of previous) {
    if (block.kind !== 'user') continue;
    if (block.promptStatus !== 'queued' && block.promptStatus !== 'running') {
      continue;
    }
    if (block.promptId !== undefined && known.has(`p:${block.promptId}`)) continue;
    if (block.userMessageId !== undefined && known.has(`u:${block.userMessageId}`)) continue;
    if (block.promptId !== undefined || block.userMessageId !== undefined) extras.push(block);
  }
  if (extras.length === 0) return next;
  const lastSlotById = new Map<string, number>();
  for (let index = 0; index < next.length; index += 1) lastSlotById.set(next[index]!.id, index);
  const previousIndex = buildPreviousPositionIndex(previous, lastSlotById);
  const list = new BucketedInsertionList(next);
  const fallbacks: Block[] = [];
  for (const block of extras) {
    if (list.insertPreviousPosition(previousIndex, block, true)) continue;
    fallbacks.push(block);
  }
  return list.materialize(fallbacks, compareTimedBlocks);
}

function dropAbortedBeforeStartPromptBlocks(
  blocks: readonly Block[],
  prompts: readonly TranscriptPrompt[],
): Block[] {
  const removedPromptIds = new Set<string>();
  const removedMessageIds = new Set<string>();
  for (const prompt of prompts) {
    if (prompt.status !== 'aborted' || prompt.abortedBeforeStart !== true) continue;
    removedPromptIds.add(prompt.promptId);
    if (prompt.userMessageId !== undefined) removedMessageIds.add(prompt.userMessageId);
  }
  if (removedPromptIds.size === 0) return [...blocks];
  return blocks.filter((block) => {
    if (block.kind !== 'user' || block.turnId !== undefined) return true;
    if (block.promptId !== undefined) return !removedPromptIds.has(block.promptId);
    return block.userMessageId === undefined || (!removedPromptIds.has(block.userMessageId) && !removedMessageIds.has(block.userMessageId));
  });
}

export function stabilizeProjectedBlocks(
  previous: readonly Block[],
  next: readonly Block[],
): readonly Block[] {
  if (previous.length === 0 || next.length === 0) return next;
  return reuseEqualById(previous, next);
}

/**
 * Structural sharing by `id`: every entry equal to the previous entry with the
 * same id is that previous object, and the previous array itself comes back
 * when every entry was reused. Two empty lists also keep the previous array.
 */
function reuseEqualById<T extends { readonly id: string }>(
  previous: readonly T[],
  next: readonly T[],
): readonly T[] {
  let previousById: ReadonlyMap<string, T> | undefined;
  let allStable = previous.length === next.length;
  const stable = next.map((entry, index) => {
    let candidate = previous[index];
    if (candidate?.id !== entry.id) {
      allStable = false;
      previousById ??= new Map(previous.map((item) => [item.id, item]));
      candidate = previousById.get(entry.id);
    }
    if (candidate !== undefined && transcriptValueEquals(candidate, entry)) return candidate;
    allStable = false;
    return entry;
  });
  return allStable ? previous : stable;
}

/**
 * The previous value when the projection rebuilt an equal one. Every publish
 * re-derives these fields from the snapshot, and the GUI uses several of them
 * as memo and context dependencies; a fresh but equal value would re-run all
 * of those on every streamed frame.
 */
function keepEqual<T>(previous: T, next: T): T {
  return transcriptValueEquals(previous, next) ? previous : next;
}

/**
 * Defensive read of the supplemental `executor.turn.metadata` projection
 * (`TranscriptTurn.execution`). The contract type lands in
 * `packages/transcript`; until then the field arrives untyped, and a malformed
 * payload must degrade to "no badge" instead of breaking the projection.
 * Accepts camelCase (transcript model) and snake_case (REST passthrough).
 */
export function turnExecutionFromItem(item: object): TurnExecutionInfo | undefined {
  const raw = (item as { readonly execution?: unknown }).execution;
  if (typeof raw !== 'object' || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const executorId = record['executorId'] ?? record['executor_id'];
  const protocol = record['protocol'];
  if (typeof executorId !== 'string' || executorId === '') return undefined;
  if (typeof protocol !== 'string' || protocol === '') return undefined;
  const resumeMode = record['resumeMode'] ?? record['resume_mode'];
  const profileDelivery = record['profileDelivery'] ?? record['profile_delivery'];
  const losses = Array.isArray(record['losses'])
    ? record['losses'].filter((code): code is string => typeof code === 'string')
    : [];
  return {
    executorId,
    protocol,
    resumeMode: typeof resumeMode === 'string' ? resumeMode : undefined,
    ...(typeof profileDelivery === 'string' && profileDelivery !== '' ? { profileDelivery } : {}),
    fidelity: record['fidelity'] === 'degraded' ? 'degraded' : 'full',
    losses,
  };
}

function sameTurnExecution(
  left: TurnExecutionInfo | undefined,
  right: TurnExecutionInfo,
): boolean {
  return (
    left !== undefined &&
    left.executorId === right.executorId &&
    left.protocol === right.protocol &&
    left.resumeMode === right.resumeMode &&
    left.profileDelivery === right.profileDelivery &&
    left.fidelity === right.fidelity &&
    left.losses.length === right.losses.length &&
    left.losses.every((code, index) => code === right.losses[index])
  );
}

function turnTailFromItem(item: {
  readonly turnId: string;
  readonly state?: string;
  readonly cancellation?: TurnTailInfo['cancellation'];
  readonly error?: string;
  readonly errorDetails?: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number };
  readonly steps: readonly { readonly timing?: { readonly llmFirstTokenLatencyMs?: number }; readonly usage?: { readonly output: number } }[];
}): TurnTailInfo | undefined {
  if (item.state !== 'completed' && item.state !== 'failed' && item.state !== 'cancelled') return undefined;
  if (item.endedAt === undefined) return undefined;
  const timing = item.steps.find((step) => step.timing?.llmFirstTokenLatencyMs !== undefined)?.timing;
  const output = item.steps.reduce((sum, step) => sum + (step.usage?.output ?? 0), 0);
  return {
    turnId: item.turnId,
    state: item.state,
    cancellation: item.state === 'cancelled' ? item.cancellation ?? 'unknown' : undefined,
    error: item.error,
    errorDetails: item.errorDetails,
    endedAt: item.endedAt,
    durationMs: item.durationMs,
    ttftMs: timing?.llmFirstTokenLatencyMs,
    usage:
      item.usage === undefined
        ? undefined
        : {
            inputOther: item.usage.inputTokens ?? 0,
            output: item.usage.outputTokens ?? 0,
            inputCacheRead: 0,
            inputCacheCreation: 0,
          },
    tokensPerSecond:
      item.durationMs !== undefined && item.durationMs > 0 && output > 0
        ? (output / item.durationMs) * 1000
        : undefined,
  };
}

function turnRetryFromItem(
  item:
    | {
        readonly state?: string;
        readonly steps: readonly {
          readonly state?: string;
          readonly retry?: {
            readonly failedAttempt: number;
            readonly maxAttempts: number;
            readonly delayMs: number;
            readonly errorName?: string;
            readonly errorMessage?: string;
            readonly statusCode?: number;
          };
        }[];
      }
    | undefined,
): TurnRetryInfo | undefined {
  if (item === undefined || item.state !== 'running') return undefined;
  const step = item.steps.at(-1);
  if (step?.state !== 'running' || step.retry === undefined) return undefined;
  return {
    failedAttempt: step.retry.failedAttempt,
    maxAttempts: step.retry.maxAttempts,
    delayMs: step.retry.delayMs,
    errorName: step.retry.errorName,
    errorMessage: step.retry.errorMessage,
    statusCode: step.retry.statusCode,
  };
}

function repeatsTurnFailure(turn: { readonly state?: string; readonly error?: string }, message: string): boolean {
  if (turn.state !== 'failed') return false;
  const failure = turn.error?.trim();
  const notice = message.trim();
  if (failure === undefined || failure === '' || notice === '') return false;
  return failure === notice || failure.includes(notice);
}

function combineDistinctDiagnostics(base: string | undefined, extra: string | undefined): string | undefined {
  const left = base?.trim();
  const right = extra?.trim();
  if (left === undefined || left === '') return right === '' ? undefined : right;
  if (right === undefined || right === '') return left;
  if (left === right || left.includes(right)) return left;
  if (right.includes(left)) return right;
  return `${left}\n\n${right}`;
}

function collectTurnFrameErrorDetails(item: {
  readonly state?: string;
  readonly error?: string;
  readonly steps: readonly { readonly frames?: readonly { readonly kind: string; readonly level?: string; readonly message?: string; readonly detail?: unknown }[] }[];
}): string | undefined {
  let merged: string | undefined;
  for (const step of item.steps) {
    for (const frame of step.frames ?? []) {
      if (frame.kind !== 'notice' || frame.level !== 'error') continue;
      if (typeof frame.message !== 'string' || !repeatsTurnFailure(item, frame.message)) continue;
      const details = noticeFrameErrorDetails(frame.detail);
      if (details !== undefined) merged = combineDistinctDiagnostics(merged, details);
    }
  }
  return merged;
}

function dropTailTurnFailureNotices(
  blocks: Block[],
  tail: { readonly kind: string; readonly turnId?: string; readonly state?: string; readonly error?: string; readonly errorDetails?: string } | undefined,
): void {
  if (tail?.kind !== 'turn' || tail.turnId === undefined || tail.state !== 'failed') return;
  const lastUserIndex = blocks.findLastIndex((block) => block.kind === 'user');
  const combinedTail = [tail.error?.trim(), tail.errorDetails?.trim()].filter(Boolean).join('\n');
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    if (
      block.kind === 'notice' &&
      block.tone === 'danger' &&
      block.compactionPhase === undefined &&
      block.compactionFailure === undefined &&
      block.taskRef === undefined &&
      (block.turnId === tail.turnId || (block.turnId === undefined && index > lastUserIndex)) &&
      (
        (block.id.startsWith('agent-frame-') && repeatsTurnFailure(tail, block.text)) ||
        block.i18n?.key === 'notice.turnFailedDetail' ||
        block.i18n?.key === 'notice.turnFailed' ||
        block.i18n?.key === 'notice.promptFailed'
      )
    ) {
      const uniqueDetail = block.errorDetails?.trim();
      if (uniqueDetail !== undefined && uniqueDetail !== '' && !combinedTail.includes(uniqueDetail)) {
        continue;
      }
      blocks.splice(index, 1);
    }
  }
}

export function turnOutcomeFromItem(item: {
  readonly turnId: string;
  readonly state?: string;
  readonly endedAt?: string;
  readonly error?: string;
  readonly errorDetails?: string;
  readonly steps: readonly { readonly stepId: string; readonly retry?: AgentTurnOutcome['lastRetry'] }[];
}): AgentTurnOutcome | undefined {
  if (item.state !== 'failed' && item.state !== 'cancelled') return undefined;
  const lastRetry = item.steps.findLast((step) => step.retry !== undefined)?.retry;
  return {
    turnId: item.turnId,
    state: item.state,
    endedAt: item.endedAt,
    error: item.error,
    errorDetails: item.errorDetails,
    lastRetry,
  };
}

export function latestTurnOutcome(source: AgentTranscriptProjectionSource | AgentTranscriptResponse): AgentTurnOutcome | undefined {
  const turn = source.items.findLast((item) => item.kind === 'turn');
  if (turn?.kind !== 'turn') return undefined;
  const phase = source.meta?.agent?.phase;
  const phaseTurnId = phase !== undefined && 'turnId' in phase ? phase['turnId'] : undefined;
  const ordinal = 'ordinal' in turn && typeof turn.ordinal === 'number' ? turn.ordinal : Number(turn.turnId.replace(/^t/, ''));
  if (typeof phaseTurnId === 'number' && phaseTurnId > ordinal) return undefined;
  return turnOutcomeFromItem(turn);
}

const terminalTurnProjectionCache = new WeakMap<object, Map<string, readonly Block[]>>();

interface CachedStepProjection {
  readonly blocks: readonly Block[];
  readonly frameTimes: readonly (readonly [string, number])[];
  readonly shellFrameTaskIds: readonly string[];
  readonly openingVia?: UserBlock['via'];
}

const settledStepProjectionCache = new WeakMap<object, Map<string, CachedStepProjection>>();

function isTerminalTurn(item: object): boolean {
  const state = (item as { readonly state?: unknown }).state;
  return state === 'completed' || state === 'failed' || state === 'cancelled';
}

function stepHasAttachments(step: { readonly frames: readonly object[] }): boolean {
  for (const frame of step.frames) {
    const attachmentIds = (frame as { readonly attachmentIds?: readonly string[] }).attachmentIds;
    if (attachmentIds !== undefined && attachmentIds.length > 0) return true;
  }
  return false;
}

function turnHasAttachments(item: {
  readonly attachmentIds?: readonly string[];
  readonly steps: readonly { readonly frames: readonly object[] }[];
}): boolean {
  if (item.attachmentIds !== undefined && item.attachmentIds.length > 0) return true;
  for (const step of item.steps) {
    if (stepHasAttachments(step)) return true;
  }
  return false;
}

function stepHasTaskBackedFrame(step: { readonly frames: readonly object[] }): boolean {
  for (const frame of step.frames) {
    const candidate = frame as { readonly kind?: unknown; readonly taskId?: unknown };
    if (candidate.kind === 'tool' && typeof candidate.taskId === 'string' && candidate.taskId !== '') return true;
  }
  return false;
}

function turnHasTaskBackedFrame(item: {
  readonly steps: readonly { readonly frames: readonly object[] }[];
}): boolean {
  return item.steps.some(stepHasTaskBackedFrame);
}

function isSettledCacheableStep(step: {
  readonly state?: unknown;
  readonly frames: readonly object[];
}): boolean {
  if (step.state === 'running') return false;
  if (stepHasAttachments(step) || stepHasTaskBackedFrame(step)) return false;
  for (const frame of step.frames) {
    const candidate = frame as {
      readonly kind?: unknown;
      readonly state?: unknown;
      readonly toolCallId?: unknown;
      readonly name?: unknown;
      readonly view?: unknown;
    };
    if (candidate.state === 'running') return false;
    if (
      candidate.kind === 'tool' &&
      typeof candidate.toolCallId === 'string' &&
      !candidate.toolCallId.startsWith('external:') &&
      (candidate.name === 'Bash' || candidate.view === 'shell') &&
      shellCommandFromFrame(frame as Parameters<typeof shellCommandFromFrame>[0]) === undefined
    ) {
      return false;
    }
  }
  return true;
}

function cacheTerminalTurnBlocks(
  item: object,
  agentId: string,
  blocks: readonly Block[],
): void {
  const existing = terminalTurnProjectionCache.get(item);
  if (existing !== undefined) {
    existing.set(agentId, blocks);
    return;
  }
  terminalTurnProjectionCache.set(item, new Map([[agentId, blocks]]));
}

function cacheSettledStepProjection(
  step: object,
  key: string,
  entry: CachedStepProjection,
): void {
  const existing = settledStepProjectionCache.get(step);
  if (existing !== undefined) {
    existing.set(key, entry);
    return;
  }
  settledStepProjectionCache.set(step, new Map([[key, entry]]));
}

const cachedTurnSupplementalMeta = new WeakMap<
  object,
  {
    readonly frameTimes: readonly (readonly [string, number])[];
    readonly shellFrameTaskIds: readonly string[];
  }
>();

export function agentTranscriptToBlocks(
  response: AgentTranscriptProjectionSource | AgentTranscriptResponse,
  previous: readonly Block[] = [],
): Block[] {
  const blocks: Block[] = [];
  const deferredTaskBlocks: Block[] = [];
  const markerBlocks: Block[] = [];
  const deliveryBlocks = new Set<Block>();
  const subagentPromptAsUser = response.agent_id !== MAIN_AGENT_ID;
  const phase = response.meta?.agent?.phase;
  const prompts = response.prompts ?? [];
  const tasks = response.tasks ?? [];
  const taskById = new Map(tasks.map((task) => [task.taskId, task]));
  const shellFrameTaskIds = new Set<string>();
  const frameTimes = new Map<string, number>();
  const previousShellCommands = new Map<string, string>();
  for (let index = previous.length - 1; index >= 0; index -= 1) {
    const candidate = previous[index]!;
    if (
      candidate.kind === 'shell' &&
      candidate.commandId !== undefined &&
      candidate.command !== undefined &&
      !previousShellCommands.has(candidate.commandId)
    ) {
      previousShellCommands.set(candidate.commandId, candidate.command);
    }
  }
  const attachments = response.attachments ?? [];
  const attachmentsById =
    attachments.length === 0
      ? undefined
      : new Map(attachments.map((attachment) => [attachment.attachmentId, attachment]));
  const compactionFates = compactionMarkerFates(response.items);
  type TurnItem = Extract<AgentTranscriptProjectionSource['items'][number], { kind: 'turn' }>;
  const ordinalOf = (turn: TurnItem) => 'ordinal' in turn ? turn.ordinal : Number(turn.turnId.replace(/^t/, ''));
  let firstTurn: TurnItem | undefined;
  const pendingShellTaskRefs: {
    readonly item: Extract<AgentTranscriptProjectionSource['items'][number], { kind: 'taskref' }>;
    readonly task: NonNullable<typeof response.tasks>[number];
  }[] = [];
  const pendingNoticeTaskRefs: {
    readonly item: Extract<AgentTranscriptProjectionSource['items'][number], { kind: 'taskref' }>;
    readonly task: NonNullable<typeof response.tasks>[number];
  }[] = [];
  for (const item of response.items) {
    if (item.kind === 'marker') {
      const compactionFate = compactionFates.get(item.markerId);
      if (compactionFate === 'hidden') continue;
      const destination = timestampMs(item.at) === undefined ? blocks : markerBlocks;
      if (compactionFate === 'pending') {
        destination.push({
          kind: 'notice',
          id: `agent-marker-${item.markerId}`,
          text: item.marker,
          tone: 'neutral',
          createdAt: item.at,
          i18n: { key: 'notice.compacting' },
        });
        continue;
      }
      if (
        item.marker === 'message.delivery' &&
        typeof (item as { payload?: unknown }).payload === 'object' &&
        (item as { payload?: unknown }).payload !== null
      ) {
        const payload = (item as { payload?: unknown }).payload as Record<string, unknown>;
        const deliveryPending = (item as ContentWindow).contentRefs?.some((ref) => ref.path[0] === 'payload') === true;
        const rawMessageId = recordString(payload, 'messageId');
        const messageId =
          rawMessageId ??
          (item.markerId.startsWith('message-delivery:') ? item.markerId.slice('message-delivery:'.length) : undefined);
        const text = recordString(payload, 'text') ?? (deliveryPending ? '' : undefined);
        const presentation = readTextPresentation(payload['presentation']);
        if (messageId !== undefined && text !== undefined) {
          const delivery = classifiedTextToBlocks({
            id: messageId,
            classified: classifyTranscriptText({ text, presentation, role: 'user', origin: originFromRecord(payload), subagentPromptAsUser }),
            createdAt: item.at ?? '',
            turnId: normalizeTurnId(payload['turnId']),
            userMessageId: messageId,
            contentSource: { kind: 'marker', id: item.markerId },
            contentPending: deliveryPending,
            media: mediaWithPresentation(mediaFromAttachmentIds(
              Array.isArray(payload['attachmentIds']) ? payload['attachmentIds'].filter((id): id is string => typeof id === 'string') : undefined,
              attachmentsById,
              response.agent_id,
            ), presentation, text),
          });
          for (const block of delivery) deliveryBlocks.add(block);
          destination.push(...delivery);
        }
        continue;
      }
      const marker = markerToBlock(item);
      if (marker !== undefined) destination.push(marker);
      continue;
    }
    if (item.kind === 'taskref') {
      const task = taskById.get(item.taskId);
      if (task === undefined || task.kind === 'subagent') continue;
      if (task.kind === 'shell') {
        pendingShellTaskRefs.push({ item, task });
        continue;
      }
      pendingNoticeTaskRefs.push({ item, task });
      continue;
    }
    if (item.kind !== 'turn') continue;
    if (firstTurn === undefined || ordinalOf(item) < ordinalOf(firstTurn)) firstTurn = item;
    const terminal = isTerminalTurn(item);
    const cacheableTerminal = terminal && !turnHasAttachments(item) && !turnHasTaskBackedFrame(item);
    if (cacheableTerminal) {
      const cached = terminalTurnProjectionCache.get(item)?.get(response.agent_id);
      const cachedMeta = cachedTurnSupplementalMeta.get(item);
      if (cached !== undefined && cachedMeta !== undefined) {
        blocks.push(...cached);
        for (const [frameId, at] of cachedMeta.frameTimes) frameTimes.set(frameId, at);
        for (const taskId of cachedMeta.shellFrameTaskIds) shellFrameTaskIds.add(taskId);
        continue;
      }
    }
    const turnFrameTimes: [string, number][] = [];
    const turnShellTaskIds: string[] = [];
    const blockStart = blocks.length;
    const origin = originFromTurnItem(item);
    const identity = identityFromTurnOrigin(origin);
    const turnPresentation = readTextPresentation((item as { presentation?: unknown }).presentation);
    const turnUserMessageId = turnMessageId(item) ?? identity.userMessageId;
    const turnPromptId = (item as { readonly promptId?: string }).promptId ?? identity.promptId;
    const turnMedia = mediaWithPresentation(mediaFromAttachmentIds(
      (item as { attachmentIds?: readonly string[] }).attachmentIds, attachmentsById, response.agent_id,
    ), turnPresentation, item.prompt);
    const promptPending = (item as ContentWindow).contentRefs?.some((ref) => ['prompt', 'presentation', 'origin', 'attachmentIds'].includes(String(ref.path[0]))) === true;
    let projectedTurnPrompt = false;
    let openingPromptIndex: number | undefined;
    let openingVia: UserBlock['via'];
    const hasNonEmptyTurnPrompt = Boolean(item.prompt?.trim());
    const needsFrameOwnershipCheck = !hasNonEmptyTurnPrompt && (turnUserMessageId !== undefined || turnPromptId !== undefined) && ((turnMedia?.length ?? 0) > 0 || promptPending);
    const frameOwnsMessage = needsFrameOwnershipCheck && item.steps.some((step) => step.frames.some((frame) => {
      if (frame.kind !== 'text' || frame.role !== 'user') return false;
      const msgId = frameMessageId(frame);
      const framePromptId = (frame as { readonly promptId?: string }).promptId;
      return (msgId !== undefined && ((turnUserMessageId !== undefined && msgId === turnUserMessageId) || (turnPromptId !== undefined && msgId === turnPromptId)))
        || (framePromptId !== undefined && turnPromptId !== undefined && framePromptId === turnPromptId);
    }));
    if (hasNonEmptyTurnPrompt || (!frameOwnsMessage && ((turnMedia?.length ?? 0) > 0 || promptPending))) {
      const promptBlocks = classifiedTextToBlocks({
        id: turnUserMessageId ?? `agent-turn-${item.turnId}-prompt`,
        classified: classifyTranscriptText({
          text: item.prompt ?? '',
          presentation: turnPresentation,
          role: 'user',
          origin,
          subagentPromptAsUser,
        }),
        createdAt: (item as { delivery?: { deliveredAt?: string } }).delivery?.deliveredAt ?? item.startedAt ?? '',
        turnId: item.turnId,
        contentSource: { kind: 'turn', id: item.turnId },
        contentPending: promptPending,
        promptId: turnPromptId,
        userMessageId: turnUserMessageId,
        media: turnMedia,
      });
      const promptIndex = promptBlocks.findIndex((block) => block.kind === 'user');
      projectedTurnPrompt = promptIndex >= 0;
      if (projectedTurnPrompt) openingPromptIndex = blocks.length + promptIndex;
      blocks.push(...promptBlocks);
    }
    const isCancelledTurn = 'state' in item && item.state === 'cancelled';
    const lastAssistantFrameId = isCancelledTurn
      ? item.steps
          .flatMap((step) => step.frames)
          .findLast((frame) => assistantTextIsDisplay(frame))?.frameId
      : undefined;
    const stepCacheContextKey = !terminal
      ? `${response.agent_id}\0${item.turnId}\0${projectedTurnPrompt ? `${turnUserMessageId ?? ''}\0${turnPromptId ?? ''}` : ''}\0${turnMessageId(item) ?? ''}\0${item.startedAt ?? ''}\0${item.endedAt ?? ''}\0${item.durationMs ?? ''}`
      : undefined;
    for (const step of item.steps) {
      if (stepCacheContextKey !== undefined && (!('state' in step) || step.state !== 'running')) {
        const cachedStep = settledStepProjectionCache.get(step)?.get(stepCacheContextKey);
        if (cachedStep !== undefined) {
          blocks.push(...cachedStep.blocks);
          openingVia ??= cachedStep.openingVia;
          for (const entry of cachedStep.frameTimes) {
            frameTimes.set(entry[0], entry[1]);
            turnFrameTimes.push([entry[0], entry[1]]);
          }
          for (const taskId of cachedStep.shellFrameTaskIds) {
            shellFrameTaskIds.add(taskId);
            turnShellTaskIds.push(taskId);
          }
          continue;
        }
      }
      const stepBlockStart = blocks.length;
      const stepFrameTimes: [string, number][] = [];
      let stepOpeningVia: UserBlock['via'];
      const stepShellTaskIds: string[] = [];
      let lastTextFrameId: string | undefined;
      let lastThinkingFrameId: string | undefined;
      for (let index = step.frames.length - 1; index >= 0; index -= 1) {
        const candidate = step.frames[index]!;
        if (lastTextFrameId === undefined && candidate.kind === 'text') {
          lastTextFrameId = candidate.frameId;
        }
        if (lastThinkingFrameId === undefined && thinkingFrameIsDisplay(candidate)) {
          lastThinkingFrameId = candidate.frameId;
        }
        if (lastTextFrameId !== undefined && lastThinkingFrameId !== undefined) break;
      }
      for (const frame of step.frames) {
        const frameTime = timestampMs('startedAt' in frame ? frame.startedAt : step.startedAt) ?? timestampMs(step.startedAt);
        if (frameTime !== undefined) {
          frameTimes.set(frame.frameId, frameTime);
          turnFrameTimes.push([frame.frameId, frameTime]);
          stepFrameTimes.push([frame.frameId, frameTime]);
        }
        if (frame.kind === 'tool') {
          const taskId = (frame as typeof frame & { readonly taskId?: string }).taskId;
          if (taskId !== undefined && taskById.get(taskId)?.kind === 'shell') {
            shellFrameTaskIds.add(taskId);
            turnShellTaskIds.push(taskId);
            stepShellTaskIds.push(taskId);
          }
        }
        switch (frame.kind) {
          case 'text':
            if (frame.role === 'user') {
              const frameOrigin = originFromFrame(frame);
              const turnOrigin = originFromTurnItem(item);
              const taskOrigin = frame.taskId !== undefined ? { kind: 'task', taskId: frame.taskId } : undefined;
              const origin = frameOrigin ?? taskOrigin ?? (isUserVisibleOrigin(turnOrigin) ? turnOrigin : undefined);
              const framePresentation = readTextPresentation((frame as { presentation?: unknown }).presentation);
              const userMessageId = frameMessageId(frame);
              const framePromptId = (frame as { readonly promptId?: string }).promptId;
              if (
                projectedTurnPrompt &&
                ((userMessageId !== undefined &&
                  ((turnUserMessageId !== undefined && userMessageId === turnUserMessageId) ||
                    (turnPromptId !== undefined && userMessageId === turnPromptId))) ||
                  (framePromptId !== undefined && turnPromptId !== undefined && framePromptId === turnPromptId))
              ) {
                stepOpeningVia ??= userVia(frameOrigin);
                break;
              }
              blocks.push(
                ...classifiedTextToBlocks({
                  id: userMessageId ?? `agent-frame-${frame.frameId}`,
                  classified: classifyTranscriptText({
                    text: frame.text,
                    presentation: framePresentation,
                    role: 'user',
                    origin,
                    id: frame.frameId,
                    subagentPromptAsUser,
                  }),
                  createdAt:
                    (frame as { delivery?: { deliveredAt?: string } }).delivery?.deliveredAt ??
                    step.startedAt ??
                    item.startedAt ??
                    '',
                  turnId: item.turnId,
                  contentSource: { kind: 'frame', id: frame.frameId, turnId: item.turnId, stepId: step.stepId },
                  contentPending: (frame as ContentWindow).contentRefs?.some((ref) => ['text', 'presentation', 'origin', 'attachmentIds'].includes(String(ref.path[0]))),
                  userMessageId,
                  media: mediaWithPresentation(mediaFromAttachmentIds(
                    (frame as { attachmentIds?: readonly string[] }).attachmentIds,
                    attachmentsById,
                    response.agent_id,
                  ), framePresentation, frame.text),
                }),
              );
              break;
            }
            {
              if (!assistantTextIsDisplay(frame)) break;
              const messageId = frameMessageId(frame) ?? step.stepId;
              blocks.push({
                kind: 'assistant',
                id: `agent-frame-${frame.frameId}`,
                frameId: frame.frameId,
                stepId: step.stepId,
                text: frame.text,
                streaming: isLiveStreamingFrame(item, step, frame, lastTextFrameId, phase),
                stopped: isCancelledTurn && frame.frameId === lastAssistantFrameId,
                createdAt: step.endedAt ?? item.endedAt,
                turnId: item.turnId,
                messageId,
                media: mediaFromAttachmentIds(
                  (frame as { attachmentIds?: readonly string[] }).attachmentIds,
                  attachmentsById,
                  response.agent_id,
                ),
              });
            }
            break;
          case 'thinking':
            if (!thinkingFrameIsDisplay(frame)) break;
            blocks.push({
              kind: 'thinking',
              responseInstanceId: frame.responseInstanceId ?? (frame.recordedStepId !== step.stepId || step.providerResponseId === undefined ? undefined : `provider:${step.providerResponseId}`),
              id: `agent-frame-${frame.frameId}`,
              frameId: frame.frameId,
              stepId: step.stepId,
              text: frame.text,
              streaming: isLiveStreamingFrame(item, step, frame, lastThinkingFrameId, phase),
              createdAt: step.endedAt ?? item.endedAt,
              turnId: item.turnId,
            });
            break;
          case 'tool': {
            const startedAt = timestampMs(frame.startedAt);
            const endedAt = timestampMs(frame.endedAt);
            const toolFrame = frame as typeof frame & { view?: string; taskId?: string };
            const task = toolFrame.taskId === undefined ? undefined : taskById.get(toolFrame.taskId);
            const shellTask = task?.kind === 'shell' ? task : undefined;
            const isShell = !frame.toolCallId.startsWith('external:') && (
              toolFrame.name === 'Bash' ||
              toolFrame.view === 'shell' ||
              (toolFrame.taskId !== undefined && toolFrame.name.toLowerCase().includes('shell')));
            if (
              isShell &&
              (shellTask !== undefined ||
                frame.output !== undefined ||
                frame.inputText !== undefined ||
                typeof frame.input === 'object')
            ) {
              const previousCommand = previousShellCommands.get(frame.toolCallId);
              const command = shellCommandFromFrame(frame) ?? previousCommand;
              const frameOutput =
                typeof frame.output === 'string'
                  ? frame.output
                  : shellObjectOutput(frame.output, frame.state === 'error') ??
                    describeError(frame.error) ??
                    '';
              const fromTask = shellTask?.outputTail !== '' && shellTask?.outputTail !== undefined;
              const output = fromTask ? shellTask.outputTail : frameOutput;
              blocks.push({
                kind: 'shell',
                id: `shell-${frame.toolCallId}`,
                frameId: frame.frameId,
                stepId: step.stepId,
                outputTaskId: fromTask ? shellTask.taskId : undefined,
                commandId: frame.toolCallId,
                command,
                output,
                outputDetail: fromTask && shellTask.detailRef !== undefined
                  ? { agentId: response.agent_id, taskId: shellTask.taskId }
                  : undefined,
                done: shellTask === undefined ? frame.state !== 'running' : shellTask.state !== 'running',
                isError:
                  shellTask === undefined
                    ? frame.state === 'error'
                    : shellTask.state === 'failed' ||
                      shellTask.state === 'timed_out' ||
                      shellTask.state === 'killed' ||
                      shellTask.state === 'lost',
                startedAt: timestampMs(shellTask?.startedAt) ?? startedAt,
                turnId: item.turnId,
              });
              break;
            }
            const tool: ToolBlock = {
              kind: 'tool',
              id: `tool-${frame.toolCallId}`,
              frameId: frame.frameId,
              stepId: step.stepId,
              toolCallId: frame.toolCallId,
              name: frame.name,
              argsText: frame.inputText ?? '',
              args: frame.input,
              display: frame.display as ToolInputDisplay | undefined,
              description: undefined,
              status: frame.state === 'error' ? 'error' : frame.state === 'interrupted' ? 'stopped' : frame.state,
              output: frame.output ?? frame.error,
              outputPending: (frame as ContentWindow).contentRefs?.some((ref) => ref.path[0] === 'output'),
              note: frame.note,
              media: mediaFromAttachmentIds(
                (frame as { readonly attachmentIds?: readonly string[] }).attachmentIds,
                attachmentsById,
                response.agent_id,
              ),
              isError: frame.state === 'error',
              errorCode: frame.errorCode,
              startedAt,
              durationMs:
                startedAt !== undefined && endedAt !== undefined
                  ? Math.max(0, endedAt - startedAt)
                  : item.durationMs,
              durationSource:
                startedAt !== undefined && endedAt !== undefined
                  ? 'frame'
                  : item.durationMs === undefined
                    ? undefined
                    : 'turn',
              progressText: frame.progress?.text,
              agentRefs: frame.agentRefs,
              turnId: item.turnId,
            };
            const messages = projectSendMessages(tool);
            blocks.push(...(messages.length === 0 ? [tool] : messages));
            break;
          }
          case 'notice': {
            const frameDetails = noticeFrameErrorDetails('detail' in frame ? frame.detail : undefined);
            const itemError = 'error' in item && typeof item.error === 'string' ? item.error : undefined;
            const itemErrorDetails = 'errorDetails' in item && typeof item.errorDetails === 'string' ? item.errorDetails : undefined;
            const hasUniqueFrameDetail = frameDetails !== undefined && !(
              (itemError !== undefined && itemError.includes(frameDetails)) ||
              (itemErrorDetails !== undefined && itemErrorDetails.includes(frameDetails))
            );
            if (subagentPromptAsUser && frame.level === 'error' && !hasUniqueFrameDetail &&
              repeatsTurnFailure(item as { readonly state?: string; readonly error?: string }, frame.message)) break;
            blocks.push({
              kind: 'notice',
              id: `agent-frame-${frame.frameId}`,
              turnId: item.turnId,
              text: frame.message,
              tone: frame.level === 'error' ? 'danger' : 'neutral',
              errorDetails: frameDetails,
            });
            break;
          }
        }
      }
      const { nativeFacts: rawNativeFacts, serverToolUsage } = step as {
        readonly nativeFacts?: readonly NativeFact[];
        readonly serverToolUsage?: NativeServerToolUsage;
      };
      const nativeFacts = Array.isArray(rawNativeFacts) && rawNativeFacts.length > 0 ? rawNativeFacts : undefined;
      let lastStepAssistantIndex = -1;
      for (let index = blocks.length - 1; index >= stepBlockStart; index -= 1) {
        if (blocks[index]?.kind === 'assistant') {
          lastStepAssistantIndex = index;
          break;
        }
      }
      if (lastStepAssistantIndex !== -1) {
        if (nativeFacts !== undefined || serverToolUsage !== undefined) {
          const target = blocks[lastStepAssistantIndex] as AssistantBlock;
          blocks[lastStepAssistantIndex] = {
            ...target,
            ...(nativeFacts !== undefined ? { nativeFacts } : {}),
            ...(serverToolUsage !== undefined ? { serverToolUsage } : {}),
          };
        }
      } else if (nativeFacts !== undefined) {
        blocks.push({
          kind: 'assistant',
          id: `agent-step-native-${step.stepId}`,
          stepId: step.stepId,
          text: '',
          streaming: false,
          createdAt: step.endedAt ?? item.endedAt,
          turnId: item.turnId,
          messageId: step.stepId,
          nativeFacts,
          ...(serverToolUsage !== undefined ? { serverToolUsage } : {}),
        });
      }
      openingVia ??= stepOpeningVia;
      if (stepCacheContextKey !== undefined && isSettledCacheableStep(step)) {
        cacheSettledStepProjection(step, stepCacheContextKey, {
          blocks: blocks.slice(stepBlockStart),
          frameTimes: stepFrameTimes,
          shellFrameTaskIds: stepShellTaskIds,
          openingVia: stepOpeningVia,
        });
      }
    }
    deduplicateTurnToolBlocks(blocks, blockStart);
    if (openingPromptIndex !== undefined && openingVia !== undefined) {
      const prompt = blocks[openingPromptIndex];
      if (prompt?.kind === 'user' && prompt.via === undefined) blocks[openingPromptIndex] = { ...prompt, via: openingVia };
    }
    const outcome = subagentPromptAsUser ? turnOutcomeFromItem(item) : undefined;
    if (outcome !== undefined) {
      blocks.push({
        kind: 'notice',
        id: `agent-turn-outcome-${item.turnId}`,
        turnId: item.turnId,
        createdAt: item.endedAt,
        text: outcome.error ?? '',
        tone: outcome.state === 'failed' ? 'danger' : 'neutral',
        errorDetails: outcome.errorDetails,
        i18n: { key: outcome.state === 'failed' ? 'notice.turnFailedDetail' : 'notice.turnCancelledDetail',
          params: { detail: outcome.error === undefined ? '' : `: ${outcome.error}` } },
      });
      if (outcome.lastRetry !== undefined && outcome.error === undefined) {
        const retry = outcome.lastRetry;
        blocks.push({
          kind: 'notice',
          id: `agent-turn-last-retry-${item.turnId}`,
          turnId: item.turnId,
          createdAt: item.endedAt,
          text: retry.errorMessage,
          tone: 'neutral',
          i18n: { key: 'transcript.lastRetryFailed', params: {
            cause: retry.errorName, error: retry.errorMessage,
            attempt: String(retry.failedAttempt), max: String(retry.maxAttempts),
          } },
        });
      }
    }
    if (cacheableTerminal) {
      cacheTerminalTurnBlocks(item, response.agent_id, blocks.slice(blockStart));
      cachedTurnSupplementalMeta.set(item, {
        frameTimes: turnFrameTimes,
        shellFrameTaskIds: turnShellTaskIds,
      });
    }
  }
  for (const { item, task } of pendingShellTaskRefs) {
    if (shellFrameTaskIds.has(task.taskId)) continue;
    deferredTaskBlocks.push({
      kind: 'shell',
      id: `shell-${task.taskId}`,
      commandId: task.taskId,
      command: task.command,
      commandTaskId: task.taskId,
      turnId: normalizeTurnId(task.ownerTurnId),
      output: task.outputTail,
      outputTaskId: task.taskId,
      outputDetail: task.detailRef === undefined ? undefined : { agentId: response.agent_id, taskId: task.taskId },
      done: task.state !== 'running',
      isError:
        task.state === 'failed' ||
        task.state === 'timed_out' ||
        task.state === 'killed' ||
        task.state === 'lost',
      startedAt: timestampMs(item.at ?? task.startedAt),
    });
  }
  const firstTaskWindowAt = timestampMs(firstTurn?.startedAt);
  const firstTaskWindowOrdinal = firstTurn === undefined ? 0 : ordinalOf(firstTurn);
  for (const { item, task } of pendingNoticeTaskRefs) {
    const ownerTurnId = normalizeTurnId(task.ownerTurnId);
    const ownerOrdinal = turnNumberOf(ownerTurnId);
    const taskAt = item.at ?? task.startedAt;
    const taskMs = timestampMs(taskAt);
    if (firstTurn !== undefined && firstTaskWindowOrdinal > 0) {
      if (ownerOrdinal !== undefined && ownerOrdinal < firstTaskWindowOrdinal) continue;
      if (ownerOrdinal === undefined && firstTaskWindowAt !== undefined && taskMs !== undefined && taskMs < firstTaskWindowAt) {
        continue;
      }
    }
    const taskFailed =
      task.state === 'failed' || task.state === 'lost' || task.state === 'timed_out';
    const rawTaskError = task.error ?? task.stateReason;
    const taskError = rawTaskError === undefined ? undefined : rawTaskError.replace(/^(?:Error:\s*){2,}/i, 'Error: ').trim();
    const taskText =
      taskFailed && taskError !== undefined && taskError !== ''
        ? `${task.description ?? task.taskId} — ${taskError}`
        : (task.description ?? task.taskId);
    deferredTaskBlocks.push({
      kind: 'notice',
      id: `agent-taskref-${item.refId}`,
      text: taskText,
      tone: taskFailed ? 'danger' : 'neutral',
      createdAt: taskAt,
      turnId: ownerTurnId,
      taskRef: { taskId: task.taskId, kind: task.kind, state: task.state },
    });
  }
  const steeredPromptsById = new Map<string, TranscriptPrompt>();
  const completedSteerBatches = new Map<string, TranscriptPrompt[]>();
  for (const prompt of prompts) {
    if (prompt.steeredAt === undefined) continue;
    if (!steeredPromptsById.has(prompt.promptId)) steeredPromptsById.set(prompt.promptId, prompt);
    if (prompt.status === 'completed') {
      const batch = completedSteerBatches.get(prompt.steeredAt);
      if (batch === undefined) completedSteerBatches.set(prompt.steeredAt, [prompt]);
      else batch.push(prompt);
    }
  }
  let turnUserMessageIds: Set<string> | undefined;
  if (completedSteerBatches.size > 0) {
    turnUserMessageIds = new Set<string>();
    for (const candidate of blocks) {
      if (!deliveryBlocks.has(candidate) && candidate.kind === 'user' && candidate.turnId !== undefined && candidate.userMessageId !== undefined) {
        turnUserMessageIds.add(candidate.userMessageId);
      }
    }
  }
  const deliveredBlocks = completedSteerBatches.size === 0
    ? blocks
    : blocks.flatMap((block): Block[] => {
        if (deliveryBlocks.has(block)) return [block];
        if (block.kind !== 'user' || block.turnId === undefined || block.userMessageId === undefined) return [block];
        const first = steeredPromptsById.get(block.userMessageId);
        if (first?.steeredAt === undefined) return [block];
        const batch = completedSteerBatches.get(first.steeredAt);
        if (batch === undefined || batch.length < 2 || batch[0]?.promptId !== first.promptId ||
          batch.slice(1).some((prompt) => turnUserMessageIds!.has(prompt.promptId))) return [block];
        const parts = batch.map((prompt) => promptContentParts(prompt.content));
        const combined = parts.flat().filter((part) => part.type === 'text').map((part) => part.text).join('');
        if (combined !== block.text) return [block];
        return batch.map((prompt, index) => {
          const projection = projectMessageContent(parts[index]!);
          return { ...block, id: `user-${prompt.userMessageId ?? prompt.promptId}`,
            text: projection.text, presentation: projection.presentation, media: projection.media.length > 0 ? projection.media : undefined,
            userMessageId: prompt.userMessageId ?? prompt.promptId, promptId: prompt.promptId,
            contentSource: { kind: 'prompt', id: prompt.promptId },
          };
        });
      });
  // Page-global delivery echoes yield to canonical rows, including absorbed prompts.
  const turnBlockIds = new Set<string>();
  for (const block of deliveredBlocks) {
    if (!deliveryBlocks.has(block)) turnBlockIds.add(block.id);
  }
  const baseDeliveries = deliveredBlocks.filter((block) => !deliveryBlocks.has(block) || !turnBlockIds.has(block.id));
  let canonicalDeliveries: Block[];
  if (markerBlocks.length === 0) {
    canonicalDeliveries = baseDeliveries;
  } else {
    const firstAt = timestampMs(firstTurn?.startedAt);
    const firstTurnOrdinal = firstTurn === undefined ? 0 : ordinalOf(firstTurn);
    const sourceTimes = new Map<Block, number | undefined>();
    const sourceTime = (block: Block): number | undefined => {
      if (!sourceTimes.has(block)) sourceTimes.set(block, 'frameId' in block && block.frameId !== undefined
        ? frameTimes.get(block.frameId) ?? blockTimelineMs(block) : blockTimelineMs(block));
      return sourceTimes.get(block);
    };
    const baseSourceTimes = Array.from<number | undefined>({ length: baseDeliveries.length });
    const sourceTimestamps = new Set<number>();
    const turnStartIndex = new Map<string, number>();
    const turnEndIndex = new Map<string, number>();
    const promptIdentities = new Set<string>();
    for (const prompt of prompts) {
      if (prompt.promptId !== undefined) promptIdentities.add(prompt.promptId);
      if (prompt.userMessageId !== undefined) promptIdentities.add(prompt.userMessageId);
    }
    const projectedIds = new Set<string>();
    for (let index = 0; index < baseDeliveries.length; index += 1) {
      const block = baseDeliveries[index]!;
      projectedIds.add(block.id);
      const time = sourceTime(block);
      baseSourceTimes[index] = time;
      if (time !== undefined) sourceTimestamps.add(time);
      const turnId = normalizeTurnId(blockTurnId(block));
      if (turnId !== undefined) {
        if (!turnStartIndex.has(turnId)) turnStartIndex.set(turnId, index);
        turnEndIndex.set(turnId, index);
      }
      if (block.kind === 'user') {
        if (block.promptId !== undefined) promptIdentities.add(block.promptId);
        if (block.userMessageId !== undefined) promptIdentities.add(block.userMessageId);
      }
    }
    const nextSourceTurns = new Map<string, string | undefined>();
    let nextTurnId: string | undefined;
    for (let index = response.items.length - 1; index >= 0; index -= 1) {
      const item = response.items[index]!;
      if (item.kind === 'turn') nextTurnId = item.turnId;
      else if (item.kind === 'marker') {
        nextSourceTurns.set(`agent-marker-${item.markerId}`, nextTurnId);
        const messageId = typeof item.payload === 'object' && item.payload !== null
          ? recordString(item.payload as Record<string, unknown>, 'messageId') : undefined;
        if (messageId !== undefined) nextSourceTurns.set(`user-${messageId}`, nextTurnId);
      }
    }
    const firstTurnPosition = (turnId: string | undefined): number => {
      if (turnId === undefined) return -1;
      const normalized = normalizeTurnId(turnId);
      if (normalized === undefined) return -1;
      return turnStartIndex.get(normalized) ?? -1;
    };
    const markerInsertions = new BucketedInsertionList(baseDeliveries);
    let globalNextCursor = 0;
    const ownerNextCursor = new Map<string, number>();
    for (const marker of markerBlocks.toSorted((left, right) => sourceTime(left)! - sourceTime(right)!)) {
      if (deliveryBlocks.has(marker) && projectedIds.has(marker.id)) continue;
      const at = sourceTime(marker)!;
      const promptOwner = marker.kind === 'system-reminder' || marker.kind === 'system' ? marker.ownerPromptId : undefined;
      const ownsLoadedPrompt = promptOwner !== undefined && promptIdentities.has(promptOwner);
      const isContextBoundary = marker.kind === 'notice' && (
        marker.markerKind === 'context.clear' ||
        marker.markerKind === 'branch.base' ||
        marker.branchBase !== undefined ||
        marker.markerKind === 'context.handoff' ||
        (nextSourceTurns.get(marker.id) === firstTurn?.turnId && marker.markerKind === 'model.switch')
      );
      if (!ownsLoadedPrompt && !isContextBoundary && firstTurn !== undefined && firstTurnOrdinal > 0 && firstAt !== undefined && at < firstAt) continue;
      while (globalNextCursor < baseDeliveries.length) {
        const time = baseSourceTimes[globalNextCursor];
        if (time !== undefined && time > at) break;
        globalNextCursor += 1;
      }
      const owner = normalizeTurnId(blockTurnId(marker));
      const ownerOrdinal = turnNumberOf(owner);
      if (
        !ownsLoadedPrompt &&
        firstTurn !== undefined &&
        firstTurnOrdinal > 0 &&
        ownerOrdinal !== undefined &&
        ownerOrdinal < firstTurnOrdinal
      ) {
        continue;
      }
      const ownerStart = firstTurnPosition(owner);
      const ownerEnd = owner === undefined ? undefined : turnEndIndex.get(owner);
      let nextSlot: number;
      if (ownerStart < 0 || globalNextCursor >= ownerStart) {
        nextSlot = globalNextCursor < baseDeliveries.length ? globalNextCursor : -1;
      } else {
        let cursor = Math.max(ownerStart, ownerNextCursor.get(owner!) ?? ownerStart);
        const boundedOwnerEnd = ownerEnd ?? baseDeliveries.length - 1;
        while (cursor <= boundedOwnerEnd) {
          const time = baseSourceTimes[cursor];
          if (time !== undefined && time > at) break;
          cursor += 1;
        }
        ownerNextCursor.set(owner!, cursor);
        nextSlot = cursor <= boundedOwnerEnd ? cursor : boundedOwnerEnd + 1;
      }
      const structural = firstTurnPosition(nextSourceTurns.get(marker.id));
      const insertion = (sourceTimestamps.has(at) || sourceTimestamps.size === 0) && structural >= 0 ? structural : nextSlot;
      let slot = insertion < 0 ? baseDeliveries.length : insertion;
      if (ownerEnd !== undefined && slot > ownerEnd + 1) {
        slot = ownerEnd + 1;
      } else if (ownerStart < 0 && ownerOrdinal !== undefined) {
        const laterTurnSlot = baseDeliveries.findIndex((candidate) => {
          const candidateOrdinal = turnNumberOf(blockTurnId(candidate));
          return candidateOrdinal !== undefined && candidateOrdinal > ownerOrdinal;
        });
        if (laterTurnSlot >= 0 && slot > laterTurnSlot) slot = laterTurnSlot;
      }
      markerInsertions.insertBefore(slot, marker);
      if (owner !== undefined && (ownerStart < 0 || slot < ownerStart)) {
        turnStartIndex.set(owner, slot);
      }
      if (marker.kind === 'user') {
        if (marker.promptId !== undefined) promptIdentities.add(marker.promptId);
        if (marker.userMessageId !== undefined) promptIdentities.add(marker.userMessageId);
      }
      sourceTimestamps.add(at);
      projectedIds.add(marker.id);
    }
    canonicalDeliveries = markerInsertions.materialize();
  }
  const mergedPromptBlocks = mergeTranscriptPromptBlocks(canonicalDeliveries, prompts, previous, response.items, frameTimes);
  let withTaskBlocks: Block[];
  if (deferredTaskBlocks.length === 0) {
    withTaskBlocks = mergedPromptBlocks;
  } else {
    const lastSlotById = new Map<string, number>();
    for (let index = 0; index < mergedPromptBlocks.length; index += 1) {
      lastSlotById.set(mergedPromptBlocks[index]!.id, index);
    }
    const previousIndex = buildPreviousPositionIndex(previous, lastSlotById);
    const taskInsertionList = new BucketedInsertionList(mergedPromptBlocks, frameTimes);
    const turnRanges = buildTurnRangeMap(mergedPromptBlocks);
    const timedTasks: Block[] = [];
    for (const block of deferredTaskBlocks) {
      const ownerTurnId = normalizeTurnId(blockTurnId(block));
      const ownerRange = ownerTurnId === undefined ? undefined : turnRanges.get(ownerTurnId);
      if (ownerRange !== undefined) {
        const withinSlot = findWithinTurnSlot(mergedPromptBlocks, ownerRange, block);
        const targetSlot = withinSlot ?? (ownerRange.last + 1);
        taskInsertionList.insertBefore(Math.min(targetSlot, ownerRange.last + 1), block);
        continue;
      }
      if (
        blockTimelineMs(block) === undefined &&
        taskInsertionList.insertPreviousPosition(previousIndex, block, true)
      ) {
        continue;
      }
      timedTasks.push(block);
    }
    withTaskBlocks = taskInsertionList.materialize(timedTasks, compareTimedBlocks);
  }
  const projectedSubagents = subagentBlocksFromSnapshot(response, response.agent_id, withTaskBlocks);
  const targetsByTool = new Map<string, Set<string>>();
  for (const event of projectedSubagents.events) {
    if (event.anchorToolCallId === undefined) continue;
    const targets = targetsByTool.get(event.anchorToolCallId) ?? new Set<string>();
    targets.add(event.subagentId);
    targetsByTool.set(event.anchorToolCallId, targets);
  }
  const navigableBlocks = withTaskBlocks.map((block) => {
    if (block.kind !== 'tool') return block;
    const targets = targetsByTool.get(block.toolCallId);
    if (targets === undefined) return block;
    const refs = [...(block.agentRefs ?? [])];
    for (const agentId of targets) {
      if (!refs.some((ref) => ref.agentId === agentId)) refs.push({ agentId });
    }
    return refs.length === block.agentRefs?.length ? block : { ...block, agentRefs: refs };
  });
  const interactionWindowBounds: InteractionWindowBounds | undefined =
    firstTurn === undefined
      ? undefined
      : {
          firstTurnOrdinal: ordinalOf(firstTurn),
          firstTurnStartedMs: timestampMs(firstTurn.startedAt),
        };
  const withSubagents = insertSubagentBlocks(navigableBlocks, projectedSubagents.blocks, previous, frameTimes);
  const withSubagentEvents = insertSubagentEventBlocks(withSubagents, projectedSubagents.events, previous, frameTimes);
  const withInteractions = insertInteractionBlocks(
    withSubagentEvents,
    response.interactions ?? [],
    response.agent_id,
    previous,
    frameTimes,
    interactionWindowBounds,
  );
  const withQuestions = reconcileQuestionTaskNotifications(
    mergeTaskNotifications(enrichUserMediaFromCompressionReminders(placePromptContextAfterUser(withInteractions, response.items))),
    tasks,
  );
  return mergeResponseThinking(foldConsecutiveMarkerDividers(keepLatestExecutorReadings(withQuestions)));
}

export function mergeResponseThinking(blocks: readonly Block[]): Block[] {
  const merged: Block[] = [];
  for (const block of blocks) {
    const previous = merged.at(-1);
    if (block.kind !== 'thinking' || previous?.kind !== 'thinking' ||
      block.responseInstanceId === undefined || block.responseInstanceId === '' ||
      previous.responseInstanceId !== block.responseInstanceId ||
      previous.turnId !== block.turnId || previous.stepId !== block.stepId) {
      merged.push(block);
      continue;
    }
    const fragments: readonly ThinkingBlock[] = [
      ...(previous.fragments ?? [previous]),
      ...(block.fragments ?? [block]),
    ];
    merged[merged.length - 1] = {
      ...previous,
      text: fragments.map((fragment) => fragment.text).join('\n\n'),
      streaming: fragments.some((fragment) => fragment.streaming),
      fragments,
    };
  }
  return merged;
}

/**
 * The engine reports running state — its context size, the identity it is
 * actually running — whenever that state changes. Those are readings, not
 * events: the context number keeps only the newest reading per turn, and the
 * engine identity keeps only the newest report overall, so neither repeats.
 * Per-occurrence facts such as a dropped image, and everything else the engine
 * reported, are left alone.
 */
export function keepLatestExecutorReadings(blocks: readonly Block[]): Block[] {
  const latestByTurn = new Map<string, string>();
  let latestIdentity: string | undefined;
  for (const block of blocks) {
    if (block.kind !== 'notice') continue;
    if (block.executor?.kind === 'usage') {
      latestByTurn.set(block.turnId ?? '', block.id);
      continue;
    }
    // The engine's own identity is session state: the newest report replaces
    // the earlier one wherever the reader is, rather than repeating per turn.
    if (block.executor?.kind === 'session' && block.executor.observed !== undefined) latestIdentity = block.id;
  }
  if (latestByTurn.size === 0 && latestIdentity === undefined) return [...blocks];
  const keep = new Set(latestByTurn.values());
  if (latestIdentity !== undefined) keep.add(latestIdentity);
  return blocks.flatMap((block): Block[] => {
    if (block.kind !== 'notice') return [block];
    const note = block.executor;
    if (note?.kind === 'usage') return keep.has(block.id) ? [block] : [];
    if (note?.kind === 'session' && note.observed !== undefined && !keep.has(block.id)) {
      return note.droppedImage === undefined ? [] : [{ ...block, executor: { ...note, observed: undefined } }];
    }
    return [block];
  });
}

const BOUNDARY_HOOK_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PreInvocation']);

function boundaryHookEvent(event: string | undefined): boolean {
  if (event === undefined) return false;
  return BOUNDARY_HOOK_EVENTS.has(event.slice(event.lastIndexOf(':') + 1));
}

function isBoundaryHookBlock(block: Block): boolean {
  return block.kind === 'system' && block.variant === 'hook_result' && boundaryHookEvent(block.hookEvent);
}

function unanchoredBoundaryHost(blocks: readonly Block[], index: number): number | undefined {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const prior = blocks[cursor]!;
    if (prior.kind === 'system' || prior.kind === 'system-reminder' || prior.kind === 'notice') continue;
    return undefined;
  }
  for (let cursor = index + 1; cursor < blocks.length; cursor += 1) {
    const candidate = blocks[cursor]!;
    if (candidate.kind === 'user') {
      const origin = originFromRecord({ origin: candidate.sourceOrigin });
      if (origin !== undefined && origin.kind !== 'user') continue;
      return cursor;
    }
    if (candidate.kind === 'system' || candidate.kind === 'system-reminder' || candidate.kind === 'notice') continue;
    return undefined;
  }
  return undefined;
}

function placePromptContextAfterUser(blocks: readonly Block[], items: AgentTranscriptProjectionSource['items']): Block[] {
  const usersByPrompt = new Map<string, number[]>();
  const usersByMessage = new Map<string, number[]>();
  const openingUsers = new Map<string, number>();
  const userTurns = new Set(items.flatMap((item) =>
    item.kind === 'turn' && originFromTurnItem(item)?.kind === 'user' ? [item.turnId] : []));
  const obstructedTurns = new Set<string>();
  for (const [index, block] of blocks.entries()) {
    const turnId = blockTurnId(block);
    if (block.kind !== 'user') {
      const context = block.kind === 'system-reminder' || (block.kind === 'system' && block.variant === 'injection') || isBoundaryHookBlock(block);
      if (turnId !== undefined && !context) obstructedTurns.add(turnId);
      continue;
    }
    const origin = originFromRecord({ origin: block.sourceOrigin });
    if (origin !== undefined && origin.kind !== 'user') continue;
    for (const [id, users] of [[block.promptId, usersByPrompt], [block.userMessageId, usersByMessage]] as const) {
      if (id === undefined) continue;
      const indices = users.get(id) ?? [];
      indices.push(index);
      users.set(id, indices);
    }
    if (turnId !== undefined && userTurns.has(turnId) && !openingUsers.has(turnId) && !obstructedTurns.has(turnId)) {
      openingUsers.set(turnId, index);
    }
  }
  const afterUser = new Map<number, Block[]>();
  const moved = new Set<number>();
  for (const [index, block] of blocks.entries()) {
    if (block.kind !== 'system-reminder' && block.kind !== 'system') continue;
    if (block.kind === 'system' && block.variant !== 'injection' && !(block.variant === 'hook_result' && boundaryHookEvent(block.hookEvent))) continue;
    let host: number | undefined;
    if (block.ownerPromptId !== undefined) {
      const candidates = usersByPrompt.get(block.ownerPromptId) ?? usersByMessage.get(block.ownerPromptId) ?? [];
      const sameTurn = candidates.filter((candidate) => block.turnId !== undefined && sameTurnId(blockTurnId(blocks[candidate]!), block.turnId));
      host = candidates.length === 1 ? candidates[0] : sameTurn.length === 1 ? sameTurn[0] : undefined;
    } else if (block.turnId !== undefined) {
      host = openingUsers.get(block.turnId);
    } else if (block.kind === 'system' && block.variant === 'hook_result') {
      host = unanchoredBoundaryHost(blocks, index);
    }
    if (host === undefined || host <= index) continue;
    const context = afterUser.get(host) ?? [];
    const turnId = blockTurnId(blocks[host]!);
    context.push(turnId === block.turnId ? block : { ...block, turnId });
    afterUser.set(host, context);
    moved.add(index);
  }
  return blocks.flatMap((block, index) => moved.has(index) ? [] : [block, ...(afterUser.get(index) ?? [])]);
}

function enrichUserMediaFromCompressionReminders(blocks: Block[]): Block[] {
  const compressionSources: { readonly block: SystemReminderBlock | SystemBlock; readonly paths: readonly string[] }[] = [];
  for (const block of blocks) {
    const isCompressionReminder =
      (block.kind === 'system-reminder' && block.variant === 'image_compression') ||
      (block.kind === 'system' && block.originVariant === 'image_compression');
    if (!isCompressionReminder) continue;
    const paths = extractImageCompressionOriginalPaths(block.text);
    if (paths.length > 0) compressionSources.push({ block, paths });
  }
  if (compressionSources.length === 0) return blocks;

  const usersByPrompt = new Map<string, number[]>();
  const usersByMessage = new Map<string, number[]>();
  const openingUsers = new Map<string, number>();
  for (const [index, block] of blocks.entries()) {
    if (block.kind !== 'user' || block.media === undefined || block.media.length === 0) continue;
    for (const [id, users] of [[block.promptId, usersByPrompt], [block.userMessageId, usersByMessage]] as const) {
      if (id === undefined) continue;
      const indices = users.get(id) ?? [];
      indices.push(index);
      users.set(id, indices);
    }
    if (block.turnId !== undefined && !openingUsers.has(block.turnId)) {
      openingUsers.set(block.turnId, index);
    }
  }

  const pathsByHost = new Map<number, string[]>();
  for (const { block, paths } of compressionSources) {
    let host: number | undefined;
    if (block.ownerPromptId !== undefined) {
      const candidates = usersByPrompt.get(block.ownerPromptId) ?? usersByMessage.get(block.ownerPromptId) ?? [];
      const sameTurn = candidates.filter((candidate) => block.turnId !== undefined && sameTurnId(blockTurnId(blocks[candidate]!), block.turnId));
      host = candidates.length === 1 ? candidates[0] : sameTurn.length === 1 ? sameTurn[0] : undefined;
    } else if (block.turnId !== undefined) {
      host = openingUsers.get(block.turnId);
    }
    if (host === undefined) continue;
    const list = pathsByHost.get(host) ?? [];
    list.push(...paths);
    pathsByHost.set(host, list);
  }
  if (pathsByHost.size === 0) return blocks;

  let changed = false;
  const next = blocks.map((block, index): Block => {
    const paths = pathsByHost.get(index);
    if (paths === undefined || block.kind !== 'user' || block.media === undefined) return block;
    const enriched = applyImageCompressionOriginalPaths(block.media, paths);
    if (enriched === block.media) return block;
    changed = true;
    return { ...block, media: enriched };
  });
  return changed ? next : blocks;
}

/**
 * The engine reports running state — its context size, the identity it is
 * actually running — whenever that state changes. Those are readings, not
 * events: the context number keeps only the newest reading per turn, and the
 * engine identity keeps only the newest report overall, so neither repeats.
 * Per-occurrence facts such as a dropped image, and everything else the engine
 * reported, are left alone.
 */


function isQuestionTaskNotification(
  block: SystemBlock,
  task: TranscriptTask | AgentTranscriptTask | undefined,
): boolean {
  if (block.variant !== 'task') return false;
  if (task?.taskKind === 'question' || (block.taskId?.startsWith('question-') ?? false)) return true;
  const meta = block.taskNotification;
  if (meta === undefined) return false;
  return (
    meta.answerRaw !== undefined ||
    meta.questionOutcome !== undefined ||
    (meta.title !== undefined && /^Background question\b/i.test(meta.title))
  );
}

function questionOutcomeFromTaskNotification(
  block: SystemBlock,
  task: TranscriptTask | AgentTranscriptTask | undefined,
  questions: readonly QuestionItem[],
): QuestionBlock['outcome'] {
  const meta = block.taskNotification;
  const at = task?.endedAt ?? block.createdAt ?? '';
  if (task?.state === 'killed' || task?.state === 'failed' || task?.state === 'timed_out' || task?.state === 'lost') {
    return {
      kind: 'cancelled',
      at,
      reason: task.error ?? task.stateReason ?? meta?.stopReason,
    };
  }
  if (meta?.questionOutcome === 'dismissed' || (meta?.title !== undefined && /\bdismissed\b/i.test(meta.title))) {
    return { kind: 'dismissed', at };
  }
  if (meta?.questionOutcome === 'answered' || meta?.answers !== undefined) {
    let rawAnswers: Record<string, string> | undefined;
    if (meta.answerRaw !== undefined) {
      try {
        const parsed = JSON.parse(meta.answerRaw) as unknown;
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          const inner = (parsed as Record<string, unknown>)['answers'];
          if (typeof inner === 'object' && inner !== null && !Array.isArray(inner)) {
            rawAnswers = Object.fromEntries(
              Object.entries(inner as Record<string, unknown>).flatMap(([k, v]) => (typeof v === 'string' ? [[k, v] as const] : [])),
            );
          }
        }
      } catch {
        rawAnswers = undefined;
      }
    }
    const mapped =
      questions.length > 0 && rawAnswers !== undefined
        ? questionAnswerTexts(questions, rawAnswers) ?? meta.answers
        : meta.answers;
    return { kind: 'answered', at, answers: mapped };
  }
  return undefined;
}

function reconcileQuestionTaskNotifications(
  blocks: readonly Block[],
  tasks: readonly (TranscriptTask | AgentTranscriptTask)[],
): Block[] {
  const taskById = new Map(tasks.map((task) => [task.taskId, task]));
  const questionIndicesByToolCall = new Map<string, number>();
  const questionIndicesById = new Map<string, number>();
  const out = [...blocks];
  for (const [index, block] of out.entries()) {
    if (block.kind !== 'question') continue;
    questionIndicesById.set(block.request.question_id, index);
    if (block.request.tool_call_id !== undefined && block.request.tool_call_id !== '') {
      questionIndicesByToolCall.set(block.request.tool_call_id, index);
    }
  }
  const droppedIndices = new Set<number>();
  for (const [index, block] of out.entries()) {
    if (block.kind !== 'system' || block.variant !== 'task') continue;
    const task = block.taskId === undefined ? undefined : taskById.get(block.taskId);
    if (!isQuestionTaskNotification(block, task)) continue;
    const toolCallId = task?.toolCallId ?? task?.parentToolCallId;
    const strippedQuestionId = block.taskId?.endsWith('-background')
      ? block.taskId.slice(0, -'-background'.length)
      : undefined;
    const questionIndex =
      (toolCallId !== undefined ? questionIndicesByToolCall.get(toolCallId) : undefined) ??
      (block.taskId !== undefined ? questionIndicesById.get(block.taskId) : undefined) ??
      (strippedQuestionId !== undefined ? questionIndicesById.get(strippedQuestionId) : undefined);
    if (questionIndex !== undefined) {
      const existing = out[questionIndex] as QuestionBlock;
      const derived = questionOutcomeFromTaskNotification(block, task, existing.request.questions);
      if (derived !== undefined) {
        if (existing.outcome === undefined) {
          out[questionIndex] = { ...existing, outcome: derived };
        } else if (
          existing.outcome.kind === 'answered' &&
          derived.kind === 'answered' &&
          existing.outcome.answers === undefined &&
          derived.answers !== undefined
        ) {
          out[questionIndex] = {
            ...existing,
            outcome: { ...existing.outcome, answers: derived.answers },
          };
        }
      }
      droppedIndices.add(index);
      continue;
    }
    const meta = block.taskNotification;
    const promptText = task?.description ?? meta?.description;
    const answerEntries = meta?.answers === undefined ? [] : Object.entries(meta.answers);
    const questions: QuestionItem[] =
      answerEntries.length > 0
        ? answerEntries.map(([key, _value], itemIndex) => ({
            id: `q_${itemIndex}`,
            question: key,
            options: [],
          }))
        : promptText !== undefined && promptText !== ''
          ? [{ id: 'q_0', question: promptText, options: [] }]
          : [];
    const outcome = questionOutcomeFromTaskNotification(block, task, questions);
    if (outcome === undefined || questions.length === 0) continue;
    const normalizedAnswers =
      outcome.kind === 'answered' && meta?.answers !== undefined
        ? Object.fromEntries(
            answerEntries.map(([_key, value], itemIndex) => [`q_${itemIndex}`, value] as const),
          )
        : undefined;
    const turnNumber =
      block.turnId !== undefined && /^t?\d+$/.test(block.turnId)
        ? Number(block.turnId.replace(/^t/, ''))
        : undefined;
    const questionId = block.taskId ?? toolCallId ?? block.id;
    out[index] = {
      kind: 'question',
      id: `question-${questionId}`,
      request: {
        question_id: questionId,
        session_id: '',
        turn_id: turnNumber,
        tool_call_id: toolCallId,
        questions,
        created_at: task?.startedAt ?? block.createdAt ?? '',
      },
      outcome:
        outcome.kind === 'answered' && normalizedAnswers !== undefined
          ? { ...outcome, answers: normalizedAnswers }
          : outcome,
    };
  }
  return droppedIndices.size === 0 ? out : out.filter((_block, index) => !droppedIndices.has(index));
}

function isMarkerDivider(block: Block | undefined): block is NoticeBlock {
  return block?.kind === 'notice' && block.id.startsWith('agent-marker-') &&
    block.i18n?.key.startsWith('transcript.marker.') === true;
}

function foldConsecutiveMarkerDividers(blocks: readonly Block[]): Block[] {
  const folded: Block[] = [];
  for (const block of blocks) {
    const previous = folded.at(-1);
    if (isMarkerDivider(block) && isMarkerDivider(previous) &&
      block.goalChange === undefined && previous.goalChange === undefined &&
      (block.compactionPhase === undefined || block.compactionPhase === 'completed' && previous.compactionPhase === 'completed') &&
      block.text === previous.text && block.tone === previous.tone &&
      block.turnId === previous.turnId && block.i18n?.key === previous.i18n?.key &&
      JSON.stringify(block.i18n?.params) === JSON.stringify(previous.i18n?.params)) {
      folded[folded.length - 1] = {
        ...block,
        markerRepeatCount: (previous.markerRepeatCount ?? 1) + (block.markerRepeatCount ?? 1),
        compactionHistory: block.compactionHistory === undefined ? undefined : [...(previous.compactionHistory ?? []), ...block.compactionHistory],
      };
    } else {
      folded.push(block);
    }
  }
  return folded;
}

export function latestFinalAssistantBlockId(
  blocks: readonly Block[],
  options: { readonly busy?: boolean; readonly liveTurnId?: string; readonly incompleteTurnIds?: readonly string[] } = {},
): string | undefined {
  const latestBlock = blocks.findLast((block) => blockTurnId(block) !== undefined);
  const latestTurn = latestBlock === undefined ? undefined : blockTurnId(latestBlock);
  const runningTurn = normalizeTurnId(options.liveTurnId ?? (options.busy ? latestTurn : undefined));
  const excluded = new Set((options.incompleteTurnIds ?? []).map(normalizeTurnId));
  const toolTurns = new Set<string>();
  const streamingTurns = new Set<string>();
  let unscopedTurn = 0;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    const turnId = normalizeTurnId(blockTurnId(block));
    const key = turnId ?? `unscoped-${unscopedTurn}`;
    if (block.kind === 'tool' || block.kind === 'shell' || block.kind === 'approval' || block.kind === 'question' ||
        block.kind === 'subagent' || block.kind === 'subagent-event' && block.event === 'sent' ||
        block.kind === 'message' && block.origin === 'send_message') toolTurns.add(key);
    if (block.kind === 'assistant') {
      if (block.streaming) streamingTurns.add(key);
      if (!block.streaming && !toolTurns.has(key) && !streamingTurns.has(key) &&
          !excluded.has(turnId) && (runningTurn === undefined || turnId !== runningTurn) &&
          !(options.busy && turnId === undefined && unscopedTurn === 0)) {
        return assistantMessageIdFromBlock(block) === undefined ? undefined : block.id;
      }
    }
    if (block.kind === 'user') {
      if (block.promptStatus === undefined && block.steerStatus === undefined && block.optimisticStatus === undefined &&
          (block.promptOutcome === undefined || (block.promptOutcome.inHistory ?? block.promptOutcome.delivered)) &&
          isUndoAnchorOrigin(block.sourceOrigin)) return undefined;
      if (turnId === undefined) unscopedTurn += 1;
    }
  }
  return undefined;
}

export interface LatestRegeneratableAssistantTarget {
  readonly blockId: string;
  readonly messageId?: string;
  readonly isLiveTurn: boolean;
}

export function latestRegeneratableAssistantTarget(
  blocks: readonly Block[],
  options: { readonly busy?: boolean; readonly liveTurnId?: string; readonly incompleteTurnIds?: readonly string[] } = {},
): LatestRegeneratableAssistantTarget | undefined {
  const settledId = latestFinalAssistantBlockId(blocks, options);
  if (settledId !== undefined) {
    return { blockId: settledId, isLiveTurn: false };
  }
  const latestBlock = blocks.findLast((block) => blockTurnId(block) !== undefined);
  const latestTurn = latestBlock === undefined ? undefined : blockTurnId(latestBlock);
  const runningTurn = normalizeTurnId(options.liveTurnId ?? (options.busy ? latestTurn : undefined));
  if (runningTurn === undefined && !options.busy) return undefined;
  const excluded = new Set((options.incompleteTurnIds ?? []).map(normalizeTurnId));
  if (runningTurn !== undefined && excluded.has(runningTurn)) return undefined;

  let liveAssistant: AssistantBlock | undefined;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    if (block.kind === 'notice' && block.compactionPhase === 'completed') break;
    const turnId = normalizeTurnId(blockTurnId(block));
    if (runningTurn !== undefined) {
      if (turnId !== undefined && turnId !== runningTurn) {
        if (liveAssistant !== undefined) break;
        continue;
      }
      if (turnId === undefined) continue;
    } else if (turnId !== undefined) {
      break;
    }
    if (block.kind === 'assistant' && liveAssistant === undefined) {
      liveAssistant = block;
      continue;
    }
    if (block.kind === 'user') {
      if (
        block.promptStatus === undefined &&
        block.steerStatus === undefined &&
        block.optimisticStatus === undefined &&
        (block.promptOutcome === undefined || (block.promptOutcome.inHistory ?? block.promptOutcome.delivered)) &&
        isUndoAnchorOrigin(block.sourceOrigin)
      ) {
        if (
          liveAssistant !== undefined &&
          typeof block.userMessageId === 'string' &&
          block.userMessageId.length > 0
        ) {
          return {
            blockId: liveAssistant.id,
            messageId: block.userMessageId,
            isLiveTurn: true,
          };
        }
        return undefined;
      }
    }
  }
  return undefined;
}

export function settledFinalAssistantBlockIds(
  blocks: readonly Block[],
  options: { readonly busy?: boolean; readonly liveTurnId?: string; readonly incompleteTurnIds?: readonly string[] } = {},
): ReadonlySet<string> {
  const latestBlock = blocks.findLast((block) => blockTurnId(block) !== undefined);
  const latestTurn = latestBlock === undefined ? undefined : blockTurnId(latestBlock);
  const runningTurn = normalizeTurnId(options.liveTurnId ?? (options.busy ? latestTurn : undefined));
  const excluded = new Set((options.incompleteTurnIds ?? []).map(normalizeTurnId));
  const toolTurns = new Set<string>();
  const streamingTurns = new Set<string>();
  const pickedTurns = new Set<string>();
  const result = new Set<string>();
  let unscopedTurn = 0;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    const turnId = normalizeTurnId(blockTurnId(block));
    const key = turnId ?? `unscoped-${unscopedTurn}`;
    if (block.kind === 'tool' || block.kind === 'shell' || block.kind === 'approval' || block.kind === 'question' ||
        block.kind === 'subagent' || block.kind === 'subagent-event' && block.event === 'sent' ||
        block.kind === 'message' && block.origin === 'send_message') toolTurns.add(key);
    if (block.kind === 'assistant') {
      if (block.streaming) streamingTurns.add(key);
      if (!block.streaming && !toolTurns.has(key) && !streamingTurns.has(key) && !pickedTurns.has(key) &&
          !excluded.has(turnId) && (runningTurn === undefined || turnId !== runningTurn) &&
          !(options.busy && turnId === undefined && unscopedTurn === 0)) {
        pickedTurns.add(key);
        if (assistantMessageIdFromBlock(block) !== undefined) {
          result.add(block.id);
        }
      }
    }
    if (block.kind === 'user' && turnId === undefined) unscopedTurn += 1;
  }
  return result;
}

export function regeneratableFinalAssistantBlockIds(
  blocks: readonly Block[],
  options: { readonly busy?: boolean; readonly liveTurnId?: string; readonly incompleteTurnIds?: readonly string[] } = {},
): ReadonlySet<string> {
  const latestBlock = blocks.findLast((block) => blockTurnId(block) !== undefined);
  const latestTurn = latestBlock === undefined ? undefined : blockTurnId(latestBlock);
  const runningTurn = normalizeTurnId(options.liveTurnId ?? (options.busy ? latestTurn : undefined));
  const excluded = new Set((options.incompleteTurnIds ?? []).map(normalizeTurnId));
  let boundary = 0;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    if (block.kind === 'notice' && block.compactionPhase === 'completed') {
      boundary = index + 1;
      break;
    }
  }
  const userAnchorTurns = new Set<string>();
  const unscopedUserSlots = new Set<number>();
  let unscopedUserIndex = 0;
  for (let index = blocks.length - 1; index >= boundary; index -= 1) {
    const block = blocks[index]!;
    if (block.kind !== 'user') continue;
    const turnId = normalizeTurnId(blockTurnId(block));
    const validAnchor =
      block.promptStatus === undefined &&
      block.steerStatus === undefined &&
      block.optimisticStatus === undefined &&
      (block.promptOutcome === undefined || (block.promptOutcome.inHistory ?? block.promptOutcome.delivered)) &&
      isUndoAnchorOrigin(block.sourceOrigin);
    if (turnId !== undefined) {
      if (validAnchor) userAnchorTurns.add(turnId);
    } else {
      if (validAnchor) unscopedUserSlots.add(unscopedUserIndex);
      unscopedUserIndex += 1;
    }
  }
  const toolTurns = new Set<string>();
  const streamingTurns = new Set<string>();
  const pickedTurns = new Set<string>();
  const result = new Set<string>();
  let unscopedTurn = 0;
  for (let index = blocks.length - 1; index >= boundary; index -= 1) {
    const block = blocks[index]!;
    const turnId = normalizeTurnId(blockTurnId(block));
    const key = turnId ?? `unscoped-${unscopedTurn}`;
    if (block.kind === 'tool' || block.kind === 'shell' || block.kind === 'approval' || block.kind === 'question' ||
        block.kind === 'subagent' || block.kind === 'subagent-event' && block.event === 'sent' ||
        block.kind === 'message' && block.origin === 'send_message') toolTurns.add(key);
    if (block.kind === 'assistant') {
      if (block.streaming) streamingTurns.add(key);
      const hasUserAnchor = turnId !== undefined
        ? userAnchorTurns.has(turnId)
        : unscopedUserSlots.has(unscopedTurn);
      if (
        hasUserAnchor &&
        !block.streaming &&
        !toolTurns.has(key) &&
        !streamingTurns.has(key) &&
        !pickedTurns.has(key) &&
        !excluded.has(turnId) &&
        (runningTurn === undefined || turnId !== runningTurn) &&
        !(options.busy && turnId === undefined && unscopedTurn === 0)
      ) {
        pickedTurns.add(key);
        if (assistantMessageIdFromBlock(block) !== undefined) {
          result.add(block.id);
        }
      }
    }
    if (block.kind === 'user' && turnId === undefined) unscopedTurn += 1;
  }
  return result;
}

function toolBlockCallId(block: Block): string | undefined {
  if (block.kind === 'tool') return block.toolCallId;
  if (block.kind === 'shell') return block.commandId;
  return undefined;
}

function isSettledToolBlock(block: Block): boolean {
  if (block.kind === 'tool') return block.status !== 'running';
  if (block.kind === 'shell') return block.done;
  return false;
}

function toolBlockPayloadScore(block: Block): number {
  if (block.kind === 'tool') {
    return (block.output !== undefined ? 4 : 0) + (block.args !== undefined ? 2 : 0) + (block.progressText !== undefined ? 1 : 0);
  }
  if (block.kind === 'shell') {
    return (block.output !== '' ? 4 : 0) + (block.command !== undefined ? 2 : 0);
  }
  return 0;
}

function deduplicateTurnToolBlocks(blocks: Block[], blockStart: number): void {
  let seen: Map<string, number> | undefined;
  let duplicateIndices: Set<number> | undefined;
  for (let i = blockStart; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    const callId = toolBlockCallId(block);
    if (callId === undefined) continue;
    if (seen === undefined) seen = new Map();
    const firstIndex = seen.get(callId);
    if (firstIndex === undefined) {
      seen.set(callId, i);
      continue;
    }
    if (duplicateIndices === undefined) duplicateIndices = new Set();
    const existing = blocks[firstIndex]!;
    const existingSettled = isSettledToolBlock(existing);
    const candidateSettled = isSettledToolBlock(block);
    const candidateWins =
      (candidateSettled && !existingSettled) ||
      (candidateSettled === existingSettled && toolBlockPayloadScore(block) >= toolBlockPayloadScore(existing));
    if (candidateWins) {
      blocks[firstIndex] = block;
    }
    duplicateIndices.add(i);
  }
  if (duplicateIndices === undefined) return;
  let write = blockStart;
  for (let i = blockStart; i < blocks.length; i += 1) {
    if (duplicateIndices.has(i)) continue;
    if (write !== i) blocks[write] = blocks[i]!;
    write += 1;
  }
  blocks.length = write;
}

export function assistantMessageIdFromBlockId(blockId: string): string | undefined {
  if (blockId.startsWith('assistant-live-') || blockId.startsWith('agent-frame-')) return undefined;
  const match = /^assistant-(.+)-(?:\d+|media)$/.exec(blockId);
  return match?.[1];
}

export function assistantMessageIdFromBlock(block: AssistantBlock): string | undefined {
  return block.messageId ?? assistantMessageIdFromBlockId(block.id);
}

function isPromptContentArray(content: unknown): content is PromptItem['content'] {
  return Array.isArray(content);
}

export function appendLocalUserMessage(
  state: SessionViewState,
  input: {
    userMessageId: string;
    promptId: string;
    text: string;
    createdAt: string;
    status: PromptStatus;
    media?: readonly MediaRef[];
    content?: PromptItem['content'];
    origin?: PromptItem['origin'];
    clientRequestId?: string;
    appendTiming?: DeferredAppendTiming;
  },
): SessionViewState {
  // A transcript delivery can outrun the REST submit response. Once a real
  // turn owns this message, a late queued/running echo must not put it back in
  // the composer queue or replace its settled text with an old preview.
  if (state.blocks.some((block) => block.kind === 'user' && block.turnId !== undefined &&
    (block.userMessageId === input.userMessageId ||
      block.promptId === input.promptId ||
      block.userMessageId === input.promptId ||
      block.promptId === input.userMessageId))) {
    return state;
  }
  const item: PromptItem = {
    prompt_id: input.promptId,
    user_message_id: input.userMessageId,
    status: input.status,
    origin: input.origin,
    content: input.content ?? [{ type: 'text', text: input.text }],
    created_at: input.createdAt,
  };
  const queuedPromptIds =
    input.status === 'queued'
      ? state.queuedPromptIds.includes(input.promptId)
        ? state.queuedPromptIds
        : [...state.queuedPromptIds, input.promptId]
      : state.queuedPromptIds.filter((id) => id !== input.promptId);
  const queuedPromptMeta = { ...state.queuedPromptMeta };
  if (input.status === 'queued') {
    const existing = queuedPromptMeta[input.promptId];
    queuedPromptMeta[input.promptId] = {
      appendTiming: input.appendTiming ?? existing?.appendTiming ?? 'agent_idle',
      revision: existing?.revision,
    };
  } else {
    delete queuedPromptMeta[input.promptId];
  }
  let blocks = upsertPromptItemBlocks(state.blocks, item, input.media);
  if (input.clientRequestId !== undefined) {
    blocks = blocks.map((block) =>
      block.kind === 'user' && (block.userMessageId === input.userMessageId || block.promptId === input.promptId)
        ? { ...block, clientRequestId: input.clientRequestId, id: `user-${input.userMessageId}` }
        : block,
    );
  }
  return bump(state, {
    busy: input.status === 'running' ? true : state.busy,
    activePromptId: input.status === 'running' ? input.promptId : state.activePromptId,
    abortablePromptId: input.status === 'running' && state.abortableTurnId === undefined
      ? input.promptId
      : state.abortablePromptId,
    queuedPromptIds,
    queuedPromptMeta,
    blocks: [...blocks],
  });
}

function projectGoalSnapshot(goal: import('@kiki/transcript').GoalMeta): GoalSnapshot {
  const tokenBudget = goal.budgetLimit ?? null;
  const turnBudget = goal.turnBudget ?? null;
  const wallClockBudgetMs = goal.wallClockBudgetMs ?? null;
  const tokensUsed = goal.budgetUsed ?? 0;
  const turnsUsed = goal.turnsUsed ?? 0;
  const wallClockMs = goal.wallClockMs ?? 0;
  const tokenBudgetReached = tokenBudget !== null && tokensUsed >= tokenBudget;
  const turnBudgetReached = turnBudget !== null && turnsUsed >= turnBudget;
  const wallClockBudgetReached = wallClockBudgetMs !== null && wallClockMs >= wallClockBudgetMs;
  return {
    goalId: goal.goalId ?? 'transcript',
    objective: goal.objective,
    completionCriterion: goal.completionCriterion,
    status: goal.status,
    followUpTiming: goal.followUpTiming,
    controlRevision: goal.controlRevision,
    terminalReason: goal.terminalReason,
    turnsUsed,
    tokensUsed,
    wallClockMs,
    budget: {
      tokenBudget,
      turnBudget,
      wallClockBudgetMs,
      remainingTokens: tokenBudget === null ? null : Math.max(0, tokenBudget - tokensUsed),
      remainingTurns: turnBudget === null ? null : Math.max(0, turnBudget - turnsUsed),
      remainingWallClockMs: wallClockBudgetMs === null ? null : Math.max(0, wallClockBudgetMs - wallClockMs),
      tokenBudgetReached,
      turnBudgetReached,
      wallClockBudgetReached,
      overBudget: tokenBudgetReached || turnBudgetReached || wallClockBudgetReached,
    },
  };
}

function mapTranscriptPermission(permission: 'manual' | 'auto' | 'review' | 'yolo' | undefined): PermissionMode | undefined {
  if (permission === 'manual' || permission === 'auto' || permission === 'review' || permission === 'yolo') return permission;
  return undefined;
}

function projectTokenUsage(usage: {
  readonly inputOther: number;
  readonly output: number;
  readonly inputCacheRead: number;
  readonly inputCacheCreation: number;
}): TokenUsage {
  return {
    inputOther: usage.inputOther,
    output: usage.output,
    inputCacheRead: usage.inputCacheRead,
    inputCacheCreation: usage.inputCacheCreation,
  };
}

function projectUsageStatus(
  usage:
    | {
        readonly byModel?: Record<string, TokenUsage>;
        readonly currentTurn?: TokenUsage;
        readonly total?: TokenUsage;
      }
    | undefined,
): UsageStatus | undefined {
  if (usage === undefined) return undefined;
  let byModel: Record<string, TokenUsage> | undefined;
  if (usage.byModel !== undefined) {
    const mapped: Record<string, TokenUsage> = {};
    for (const [model, value] of Object.entries(usage.byModel)) mapped[model] = projectTokenUsage(value);
    byModel = mapped;
  }
  return {
    byModel,
    currentTurn: usage.currentTurn === undefined ? undefined : projectTokenUsage(usage.currentTurn),
    total: usage.total === undefined ? undefined : projectTokenUsage(usage.total),
  };
}

function transcriptTaskToSessionTask(task: TranscriptTask | AgentTranscriptTask): Task {
  const kind = task.kind === 'subagent' ? 'subagent' : task.kind === 'shell' ? 'bash' : 'tool';
  const status =
    task.state === 'running'
      ? 'running'
      : task.state === 'failed' || task.state === 'lost' || task.state === 'timed_out'
        ? 'failed'
        : task.state === 'killed'
          ? 'cancelled'
          : 'completed';
  const preview =
    task.resultSummary !== undefined && task.resultSummary !== ''
      ? task.resultSummary
      : task.outputTail;
  return {
    id: task.taskId,
    session_id: '',
    kind,
    description: task.description ?? '',
    status,
    command: task.command,
    created_at: task.startedAt ?? '',
    started_at: task.startedAt,
    completed_at: task.endedAt,
    output_preview: preview,
    model: task.model,
    thinking_effort: task.thinkingEffort,
    thinking_effort_explicit: task.thinkingEffortExplicit,
    executor_id: task.executorId,
    executor_protocol: task.executorProtocol,
    agent_id: task.agentId,
    profile: task.subagentName,
    parent_tool_call_id: task.parentToolCallId,
    tool_call_id: task.toolCallId,
    question_count: task.questionCount,
    task_kind: task.taskKind,
    lifetime: task.lifetime,
    source_ref: task.sourceRef,
    run_in_background: task.detached,
    exit_code: task.exitCode,
    stop_reason: task.error ?? task.stateReason ?? (task.state === 'timed_out' ? 'timeout' : undefined),
  };
}

function countUnresolvedLostTasks(
  tasks: readonly TranscriptTask[],
  lastTurn: Extract<TranscriptItem, { kind: 'turn' }> | undefined,
): number {
  const latestCompleted = lastTurn !== undefined && lastTurn.state === 'completed' ? lastTurn : undefined;
  const latestStartedMs =
    latestCompleted?.startedAt === undefined ? Number.NaN : Date.parse(latestCompleted.startedAt);
  const latestOrdinal = latestCompleted?.ordinal;
  let count = 0;
  for (const task of tasks) {
    if (task.state !== 'lost') continue;
    if (latestCompleted !== undefined) {
      const endedMs = task.endedAt === undefined ? Number.NaN : Date.parse(task.endedAt);
      if (Number.isFinite(latestStartedMs) && Number.isFinite(endedMs) && endedMs <= latestStartedMs) {
        continue;
      }
      if (!Number.isFinite(endedMs)) {
        if (task.ownerTurnId !== undefined && latestOrdinal !== undefined && task.ownerTurnId < latestOrdinal) {
          continue;
        }
        const startedMs = task.startedAt === undefined ? Number.NaN : Date.parse(task.startedAt);
        if (
          task.ownerTurnId === undefined &&
          Number.isFinite(latestStartedMs) &&
          Number.isFinite(startedMs) &&
          startedMs < latestStartedMs
        ) {
          continue;
        }
      }
    }
    count += 1;
  }
  return count;
}

export function projectAgentTranscriptView(
  previous: SessionViewState,
  agentId: string,
  snapshot: AgentState | AgentTranscriptSnapshot,
  options: {
    readonly retainPendingPrompts?: boolean;
    readonly cold?: boolean;
    /** Where each held turn is incomplete; by default a turn the source window cut (`stepsPartial`) is, at an unknown place. */
    readonly gapOf?: (turn: TranscriptTurn) => TurnGap | undefined;
  } = {},
): SessionViewState {
  const source = agentStateToProjectionSource(agentId, snapshot);
  const projected = agentTranscriptToBlocks(source, previous.blocks);
  const prompts = Array.isArray(snapshot.prompts) ? snapshot.prompts : [...snapshot.prompts.values()];
  const retained =
    options.retainPendingPrompts === false
      ? projected
      : retainPendingPromptBlocks(previous.blocks, projected);
  const withoutRemovedQueuedPrompts = dropAbortedBeforeStartPromptBlocks(retained, prompts);
  // A steer receipt acknowledges queue removal, not context delivery. If the
  // running turn ends before its next step, no user frame is ever accepted;
  // retiring the queued preview as a settled bubble would strand it at the
  // bottom of the timeline. Only the turn-owned frame establishes its place.
  const completedSteerIds = new Set(prompts
    .filter((prompt) => prompt.status === 'completed' && prompt.steeredAt !== undefined)
    .map((prompt) => prompt.promptId));
  const deliveredOnly = completedSteerIds.size === 0
    ? withoutRemovedQueuedPrompts
    : withoutRemovedQueuedPrompts.filter((block) =>
      block.kind !== 'user' || block.turnId !== undefined ||
      block.promptId === undefined || !completedSteerIds.has(block.promptId));
  const controlsByMessage = new Map<string, NonNullable<TranscriptPrompt['runtimeControls']>>();
  for (const prompt of prompts) {
    if (prompt.runtimeControls === undefined) continue;
    controlsByMessage.set(prompt.promptId, prompt.runtimeControls);
    if (prompt.userMessageId !== undefined) controlsByMessage.set(prompt.userMessageId, prompt.runtimeControls);
  }
  const start = snapshot.meta.branchStartOrdinal;
  const branchTurns = start === undefined ? undefined : new Set(snapshot.items.flatMap(item =>
    item.kind === 'turn' && item.ordinal >= start ? [item.turnId] : []));
  const blocks = settleCompletedPrompts(deliveredOnly, prompts).map((block) => {
    if (block.kind !== 'user') return block;
    const runtimeControls = controlsByMessage.get(block.promptId ?? '')
      ?? controlsByMessage.get(block.userMessageId ?? block.id) ?? block.runtimeControls;
    const afterBranchBase = block.turnId === undefined ? undefined : branchTurns?.has(block.turnId);
    return runtimeControls === block.runtimeControls && afterBranchBase === block.afterBranchBase
      ? block : { ...block, runtimeControls, afterBranchBase };
  });
  const withSnapshotFields = overlaySnapshotSubagentFields(blocks, previous.snapshotSubagents);
  if (agentId === MAIN_AGENT_ID) {
    dropTailTurnFailureNotices(withSnapshotFields, snapshot.items.findLast((item) => item.kind === 'turn'));
  }
  const stableBlocks = stabilizeProjectedBlocks(previous.blocks, withSnapshotFields);
  let firstTurn: Extract<TranscriptItem, { kind: 'turn' }> | undefined;
  let lastTurn: Extract<TranscriptItem, { kind: 'turn' }> | undefined;
  // External-executor provenance per turn; entries reuse the previous object
  // when unchanged so badge props stay referentially stable across publishes.
  const previousExecutions = previous.turnExecutions;
  const turnExecutions: Record<string, TurnExecutionInfo> = {};
  let runningTurn: Extract<TranscriptItem, { kind: 'turn' }> | undefined;
  for (const item of snapshot.items) {
    if (item.kind !== 'turn') continue;
    firstTurn ??= item;
    lastTurn = item;
    if (item.state === 'running') runningTurn = item;
    const execution = turnExecutionFromItem(item);
    if (execution === undefined) continue;
    turnExecutions[item.turnId] = sameTurnExecution(previousExecutions[item.turnId], execution)
      ? previousExecutions[item.turnId]!
      : execution;
  }
  const parsedTurnStartedAt =
    runningTurn?.startedAt === undefined ? Number.NaN : Date.parse(runningTurn.startedAt);
  const meta = snapshot.meta.agent;
  const queuedPrompts = prompts
    // Model-switch control items share the drain order under reserved ids;
    // they are not messages and surface through the model-switch event pair,
    // never as queue rows or transcript blocks. Accepted user steers render on
    // the timeline; accepted cron_job steers have no user bubble and remain
    // visible in the queue strip until step-boundary delivery.
    .filter(
      (prompt) =>
        prompt.status === 'queued' &&
        (!prompt.steerAccepted || prompt.originKind === 'cron_job') &&
        !isModelSwitchQueueId(prompt.promptId),
    )
    .toSorted(
      (left, right) =>
        (left.queuePosition ?? Number.MAX_SAFE_INTEGER) -
        (right.queuePosition ?? Number.MAX_SAFE_INTEGER),
    );
  const queuedPromptIds = queuedPrompts.map((prompt) => prompt.promptId);
  const previousQueuedMeta = previous.queuedPromptMeta;
  const queuedPromptMeta: Record<string, QueuedPromptMeta> = {};
  for (const prompt of queuedPrompts) {
    const existing = previousQueuedMeta[prompt.promptId];
    const appendTiming = prompt.appendTiming ?? existing?.appendTiming ?? 'agent_idle';
    const revision = prompt.revision ?? existing?.revision;
    const queuePosition = prompt.queuePosition ?? existing?.queuePosition;
    const runtimeControls = prompt.runtimeControls ?? existing?.runtimeControls;
    const userMessageId = prompt.userMessageId ?? existing?.userMessageId;
    const deliveryReason = prompt.deliveryReason;
    const parts = promptContentParts(prompt.content);
    if (prompt.originKind === 'cron_job') {
      const steerAccepted = prompt.steerAccepted === true ? true : undefined;
      queuedPromptMeta[prompt.promptId] = { appendTiming, revision, queuePosition, runtimeControls, userMessageId, steerAccepted, deliveryReason, originKind: prompt.originKind, content: parts, cronDeliveryMode: prompt.originDeliveryMode ?? existing?.cronDeliveryMode };
    } else {
      const content = parts.length > 0 ? parts : existing?.content;
      queuedPromptMeta[prompt.promptId] =
        existing !== undefined && existing.appendTiming === appendTiming && existing.revision === revision && existing.queuePosition === queuePosition && existing.runtimeControls === runtimeControls && existing.userMessageId === userMessageId && existing.deliveryReason === deliveryReason && existing.content === content
          ? existing
          : { appendTiming, revision, queuePosition, runtimeControls, userMessageId, deliveryReason, content };
    }
  }
  const switchPositions = snapshot.meta.modelSwitchQueuePositions;
  if (switchPositions !== undefined) {
    for (const [operationId, queuePosition] of Object.entries(switchPositions)) {
      const switchId = modelSwitchQueueId(operationId);
      const existing = previousQueuedMeta[switchId];
      queuedPromptMeta[switchId] =
        existing !== undefined && existing.appendTiming === 'agent_idle' && existing.queuePosition === queuePosition
          ? existing
          : { appendTiming: 'agent_idle', queuePosition };
    }
  }
  let running: TranscriptPrompt | undefined;
  for (const prompt of prompts) {
    if (running === undefined && prompt.status === 'running') running = prompt;
  }
  const interactions = Array.isArray(snapshot.interactions)
    ? snapshot.interactions
    : [...snapshot.interactions.values()];
  const todos = Array.isArray(snapshot.todos) ? snapshot.todos : [...snapshot.todos.values()];
  const agentTodo = todos.find((todo) => todo.todoId === 'todo');
  const tasks = Array.isArray(snapshot.tasks) ? snapshot.tasks : [...snapshot.tasks.values()];
  let pendingInteraction: SessionPendingInteraction = 'none';
  for (const interaction of interactions) {
    if (interaction.state !== 'pending') continue;
    if (interaction.interactionKind === 'approval') {
      pendingInteraction = 'approval';
      break;
    }
    if (interaction.interactionKind === 'question') pendingInteraction = 'question';
  }
  const goal = snapshot.meta.goal;
  const phase = meta?.phase;
  const failedPhase = phase?.kind === 'ended' && phase.reason === 'failed'
    || phase?.kind === 'interrupted' && phase.reason === 'error';
  const turnTerminals: Record<string, TurnTailInfo> = {};
  for (const item of snapshot.items) {
    if (item.kind !== 'turn') continue;
    const rawTail = turnTailFromItem(item);
    if (rawTail === undefined) continue;
    const frameDetails = rawTail.state === 'failed' ? collectTurnFrameErrorDetails(item) : undefined;
    const mergedDetails = frameDetails === undefined ? rawTail.errorDetails : combineDistinctDiagnostics(rawTail.errorDetails, frameDetails);
    turnTerminals[item.turnId] = mergedDetails === rawTail.errorDetails ? rawTail : { ...rawTail, errorDetails: mergedDetails };
  }
  const lastTurnTerminal = lastTurn === undefined ? undefined : turnTerminals[lastTurn.turnId];
  const turnTail = lastTurn === undefined ? undefined : lastTurnTerminal ?? (
    failedPhase && phase.turnId === lastTurn.ordinal
      ? turnTailFromItem({ ...lastTurn, state: 'failed', endedAt: new Date(phase.at).toISOString(),
        error: phase.kind === 'interrupted' ? phase.message : undefined,
        durationMs: phase.kind === 'ended' ? phase.durationMs : undefined })
      : undefined
  );
  if (turnTail !== undefined && turnTerminals[turnTail.turnId] === undefined) {
    turnTerminals[turnTail.turnId] = turnTail;
  }
  const gapOf = options.gapOf ?? ((turn: TranscriptTurn) => turnGapOf(turn, false, undefined));
  const turnGaps: Record<string, TurnGap> = {};
  for (const item of snapshot.items) {
    if (item.kind !== 'turn') continue;
    const gap = gapOf(item);
    if (gap !== undefined) turnGaps[item.turnId] = gap;
  }
  const incompleteTurnIds = Object.keys(turnGaps);
  const deliveredAgentMessages: Record<string, string> = {};
  for (const item of snapshot.items) {
    if (item.kind !== 'marker' || item.marker !== 'agent_message.delivered') continue;
    const parsed = agentMessageDeliveredEventSchema.safeParse(item.payload);
    if (!parsed.success) continue;
    const { messageId, deliveredAt } = parsed.data;
    const prevDelivered = deliveredAgentMessages[messageId];
    if (prevDelivered === undefined || deliveredAt < prevDelivered) {
      deliveredAgentMessages[messageId] = deliveredAt;
    }
  }
  return {
    ...previous,
    version: previous.version + 1,
    blocks: stableBlocks,
    loaded: true,
    transcriptReady: true,
    loadError: undefined,
    busy: options.cold !== true && agentBusyFromMeta(source) === true,
    turnStartedAt: options.cold === true || Number.isNaN(parsedTurnStartedAt) ? undefined : parsedTurnStartedAt,
    model: meta?.model ?? previous.model,
    transcriptModel: meta?.model ?? previous.transcriptModel,
    thinkingEffort: meta?.thinkingEffort,
    transcriptThinkingEffort: meta?.thinkingEffort,
    contextTokens: meta?.contextTokens ?? previous.contextTokens,
    maxContextTokens: meta?.maxContextTokens
      ?? (meta?.model !== undefined && previous.model !== undefined && meta.model !== previous.model ? undefined : previous.maxContextTokens),
    usage: keepEqual(previous.usage, projectUsageStatus(meta?.usage)),
    permissionMode: mapTranscriptPermission(meta?.permission) ?? previous.permissionMode,
    planMode: snapshot.meta.modes?.plan !== undefined
      ? true
      : options.cold === true && snapshot.hasMoreOlder === true
        ? previous.session?.agent_config.plan_mode ?? previous.planMode
        : false,
    queuedPromptIds: keepEqual(previous.queuedPromptIds, queuedPromptIds),
    promptQueueHold: keepEqual(previous.promptQueueHold, snapshot.meta.promptQueueHold),
    queuedPromptMeta: keepEqual(previous.queuedPromptMeta, queuedPromptMeta),
    activePromptId: options.cold === true ? undefined : running?.promptId,
    abortablePromptId: options.cold === true ? undefined : runningTurn === undefined
      ? running?.promptId
      : runningTurn.promptId ?? (runningTurn.origin.kind === 'user' ? running?.promptId : undefined),
    abortableTurnId: options.cold === true ? undefined : runningTurn?.ordinal,
    pendingInteraction,
    todos: keepEqual(previous.todos, (agentTodo ?? todos.find((todo) => todo.todoId === 'external-plan'))?.items ?? []),
    todoNotes: agentTodo?.notes,
    todoNotesMeta: agentTodo?.notesMeta,
    todoNotesStatus: agentTodo?.notesStatus,
    // Each task is mapped to a fresh `Task` on every publish; unchanged ones
    // keep their previous object (and the list its identity), the way blocks do.
    tasks: reuseEqualById(previous.tasks, tasks.map(transcriptTaskToSessionTask)),
    goal: keepEqual(previous.goal, goal === undefined ? null : projectGoalSnapshot(goal)),
    // An incomplete oldest turn is not the beginning of history even when no
    // older turn exists: loading older history reads its structure.
    hasMoreHistory: snapshot.hasMoreOlder === true || (firstTurn !== undefined && turnGaps[firstTurn.turnId] !== undefined) ||
      firstTurn?.contentRefs?.some((ref) => ref.direction === 'backward') === true,
    incompleteTurnIds: keepEqual(previous.incompleteTurnIds, incompleteTurnIds),
    turnGaps: keepEqual(previous.turnGaps ?? {}, turnGaps),
    oldestMessageId: firstTurn?.turnId,
    turnExecutions,
    // Only this turn's terminal header or failed phase supplies its tail.
    turnTail: turnTail ?? (lastTurn !== undefined && lastTurn.state !== 'running' && sameTurnId(previous.turnTail?.turnId, lastTurn.turnId) ? previous.turnTail : undefined),
    turnTerminals: keepEqual(previous.turnTerminals ?? {}, turnTerminals),
    // Every loaded turn that failed, not just the tail: its partial text is not
    // a reply the reader received, whatever the prompt window still holds.
    failedTurnIds: keepEqual(previous.failedTurnIds, snapshot.items.flatMap((item) => (item.kind === 'turn' && item.state === 'failed' ? [item.turnId] : []))),
    deliveredAgentMessages: keepEqual(previous.deliveredAgentMessages ?? {}, deliveredAgentMessages),
    lostTaskCount: countUnresolvedLostTasks(tasks, lastTurn),
    nonUserTurnIds: keepEqual(previous.nonUserTurnIds ?? [], snapshot.items.flatMap((item) => (item.kind === 'turn' && item.origin !== undefined && item.origin.kind !== 'user' ? [item.turnId] : []))),
    turnRetry: turnRetryFromItem(lastTurn),
  };
}

type KikiSessionSnapshot = SessionSnapshotResponse & {
  readonly context_tokens?: number;
  readonly max_context_tokens?: number;
};

function sessionCursorFromSnapshot(
  snapshot: KikiSessionSnapshot,
  previous?: SessionViewState,
): SessionViewState['cursor'] {
  const next = { seq: snapshot.as_of_seq, epoch: snapshot.epoch };
  if (previous === undefined) return next;
  if (previous.cursor.epoch !== undefined && snapshot.epoch !== previous.cursor.epoch) return next;
  if (previous.cursor.seq > snapshot.as_of_seq) return previous.cursor;
  return next;
}

export function applyTranscriptShell(
  sessionId: string,
  snapshot: KikiSessionSnapshot,
  previous?: SessionViewState,
): SessionViewState {
  const base = previous ?? createViewState(sessionId);
  const cursor = sessionCursorFromSnapshot(snapshot, previous);
  const lastSeq = Math.max(snapshot.session.last_seq, snapshot.as_of_seq, cursor.seq, previous?.session?.last_seq ?? 0);
  const session = lastSeq > snapshot.session.last_seq ? { ...snapshot.session, last_seq: lastSeq } : snapshot.session;
  const busy = base.transcriptReady ? base.busy : snapshot.session.main_turn_active ?? (snapshot.in_flight_turn !== null);
  const inFlight = snapshot.in_flight_turn;
  const inFlightIsLagging =
    base.transcriptReady &&
    busy &&
    inFlight !== null &&
    base.abortableTurnId !== undefined &&
    inFlight.turn_id < base.abortableTurnId;
  const abortableTurnId = !busy
    ? undefined
    : inFlight === null || inFlightIsLagging
      ? (base.transcriptReady ? base.abortableTurnId : undefined)
      : inFlight.turn_id;
  const abortablePromptId = !busy
    ? undefined
    : inFlight === null || inFlightIsLagging
      ? (base.transcriptReady ? base.abortablePromptId : undefined)
      : base.transcriptReady && (base.abortableTurnId === undefined || inFlight.turn_id === base.abortableTurnId)
        ? (inFlight.current_prompt_id ?? base.abortablePromptId)
        : inFlight.current_prompt_id;
  const authoritativeModel = base.transcriptModel ?? (snapshot.session.agent_config.model !== '' ? snapshot.session.agent_config.model : base.model);
  const syncedSession = base.transcriptModel !== undefined && session.agent_config.model !== base.transcriptModel
    ? { ...session, agent_config: { ...session.agent_config, model: base.transcriptModel } }
    : session;
  return {
    ...base,
    version: base.version + 1,
    session: syncedSession,
    cursor,
    busy,
    abortablePromptId,
    abortableTurnId,
    model: authoritativeModel,
    profile: snapshot.session.agent_config.profile ?? base.profile,
    permissionMode: snapshot.session.agent_config.permission_mode ?? base.permissionMode,
    planMode: snapshot.session.agent_config.plan_mode ?? base.planMode,
    contextTokens: snapshot.context_tokens !== undefined && (snapshot.context_tokens > 0 || base.contextTokens === undefined || !base.transcriptReady)
      ? snapshot.context_tokens
      : base.contextTokens,
    maxContextTokens: snapshot.max_context_tokens ?? base.maxContextTokens,
    snapshotSubagents: snapshot.subagents ?? base.snapshotSubagents,
    agentCounts: snapshot.agent_counts,
    loaded: true,
    loadError: undefined,
    resyncFailed: false,
    resyncAttempt: 0,
    resyncError: undefined,
  };
}

export function completeTranscriptTurnStructure(current: TranscriptTurn, canonical: TranscriptTurn): TranscriptTurn {
  const retainLive = current.state === 'running' || canonical.state === 'running';
  const orphan = current.origin.kind === 'other' && current.message === undefined && current.promptId === undefined && current.startedAt === undefined;
  const opening = orphan ? {
    origin: canonical.origin,
    prompt: canonical.prompt,
    promptId: canonical.promptId,
    message: canonical.message,
    delivery: canonical.delivery,
    presentation: canonical.presentation,
    attachmentIds: canonical.attachmentIds,
    startedAt: canonical.startedAt,
  } : {};
  const previousSteps = new Map(current.steps.map(step => [step.stepId, step]));
  const steps = canonical.steps.map(step => {
    const previous = previousSteps.get(step.stepId);
    if (previous === undefined) return step;
    const previousFrames = new Map(previous.frames.map(frame => [frame.frameId, frame]));
    const frames = step.frames.map(frame => {
      const saved = previousFrames.get(frame.frameId);
      if (saved === undefined) return frame;
      if (retainLive) return saved;
      let merged = mergeContentPreview(saved, frame);
      for (const ref of frame.contentRefs ?? []) if (!(saved.contentRefs ?? []).some(candidate =>
        candidate.path.every((part, index) => ref.path[index] === part) || ref.path.every((part, index) => candidate.path[index] === part)) &&
        contentPathValue(saved, ref.path) !== undefined) merged = adoptContentPreviewField(merged, saved, ref.path);
      return merged;
    });
    const ids = new Set(frames.map(frame => frame.frameId));
    const header = retainLive ? { ...step, ...previous, ordinal: step.ordinal } : step;
    return { ...header, frames: [...frames, ...previous.frames.filter(frame => !ids.has(frame.frameId))] };
  });
  const ids = new Set(steps.map(step => step.stepId));
  return carryContentHydration(current, { ...current, ...opening, stepsPartial: undefined,
    steps: [...steps, ...current.steps.filter(step => !ids.has(step.stepId))],
    contentRefs: [
      ...(current.contentRefs ?? []).filter(ref => ref.path[0] !== 'steps' && (!orphan || (ref.path[0] !== 'prompt' && ref.path[0] !== 'attachmentIds'))),
      ...(orphan ? (canonical.contentRefs ?? []).filter(ref => ref.path[0] === 'prompt' || ref.path[0] === 'attachmentIds') : []),
    ] });
}

export function agentBusyFromMeta(
  response: AgentTranscriptProjectionSource | AgentTranscriptResponse | undefined,
): boolean | undefined {
  if (response === undefined) return undefined;
  if (latestTurnOutcome(response) !== undefined) return false;
  const kind = response.meta?.agent?.phase?.kind;
  if (
    kind === 'running' ||
    kind === 'streaming' ||
    kind === 'tool_call' ||
    kind === 'retrying' ||
    kind === 'awaiting_approval'
  ) {
    return true;
  }
  if (kind === 'idle' || kind === 'ended' || kind === 'interrupted') {
    // A terminal phase only describes the turn it names. A newer turn that is
    // already running (notification-, steer- or agent-message-opened turns
    // replayed cold, or a snapshot meta merged over a live phase) wins.
    return runningTurnAfterPhase(response, response.meta?.agent?.phase) !== undefined;
  }
  if (response.meta?.activity === 'turn') return true;
  if (response.meta?.activity === 'idle' || response.meta?.activity === 'disposing') return false;
  if (response.prompts?.some((prompt) => prompt.status === 'running')) return true;
  if (response.interactions?.some((interaction) => interaction.state === 'pending')) return true;
  for (const item of response.items) {
    if (item.kind !== 'turn') continue;
    const itemState = 'state' in item ? item.state : undefined;
    if (itemState === 'running' || itemState === 'queued') return true;
    for (const step of item.steps) {
      const stepState = 'state' in step ? step.state : undefined;
      if (stepState === 'running') return true;
      if (step.frames.some((frame) => frame.kind === 'tool' && frame.state === 'running')) return true;
    }
  }
  return undefined;
}

/** Latest running turn newer than the turn a terminal phase refers to. */
export function runningTurnAfterPhase(
  response: Pick<AgentTranscriptProjectionSource, 'items'>,
  phase: unknown,
): { readonly ordinal: number } | undefined {
  const phaseTurnId = typeof phase === 'object' && phase !== null && 'turnId' in phase
    ? (phase as { readonly turnId?: unknown }).turnId
    : undefined;
  for (let index = response.items.length - 1; index >= 0; index -= 1) {
    const item = response.items[index]!;
    if (item.kind !== 'turn') continue;
    if (!('state' in item) || item.state !== 'running') return undefined;
    const ordinal = (item as { readonly ordinal?: unknown }).ordinal;
    if (typeof ordinal !== 'number') return undefined;
    if (typeof phaseTurnId === 'number' && ordinal <= phaseTurnId) return undefined;
    return { ordinal };
  }
  return undefined;
}

export { isPromptContentArray };
