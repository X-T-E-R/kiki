/* oxlint-disable typescript-eslint/no-unsafe-declaration-merging, eslint-plugin-import/namespace -- Event2 class+payload-interface declaration merging is the sanctioned event-declaration idiom. */
import { z } from 'zod';

import { isThreadWatchNotificationOrigin, type PromptOrigin } from '#/agent/contextMemory/types';
import { parseDaemonFileUrl } from '#/agent/media/mediaRef';
import { Event2, registerEvent2Class } from '#/app/event/event2';
import type { FinishReason } from '#/kosong/contract/provider';
import type { ContentPart, TextPart } from '#/kosong/contract/message';
import type { TokenUsage } from '#/kosong/contract/usage';
import type { NativeFact, NativeServerToolUsage } from '#/kosong/protocol/nativeTools';

export type TurnEndReason = 'completed' | 'cancelled' | 'failed' | 'blocked';

export type TurnInterruptReason =
  | 'user_cancelled'
  | 'aborted'
  | 'max_steps'
  | 'error'
  | 'filtered'
  | 'blocked';

export interface TurnStartedPayload {
  readonly parentReceiptManaged?: boolean;
  readonly turnId: number;
  readonly origin: PromptOrigin;
  readonly source?: 'native' | 'external';
  readonly prompt?: string;
  readonly promptId?: string;
  readonly promptAttachments?: readonly {
    kind: 'image' | 'video' | 'audio';
    fileId: string;
    name?: string;
    originalFileId?: string;
  }[];
}

export class TurnStarted extends Event2<TurnStartedPayload> {
  static override readonly type = 'turn.started';
  static override readonly observable = true;
}
export interface TurnStarted extends TurnStartedPayload {}

export function turnPromptText(
  input: readonly ContentPart[],
  origin?: PromptOrigin,
): string | undefined {
  const countBlocks = (source: PromptOrigin | undefined): number => source?.kind === 'merged' ? source.origins.reduce((count, item) => count + countBlocks(item), 0) : source?.kind === 'user' ? source.skillActivations?.length ?? 0 : 0;
  const bundledBlocks = countBlocks(origin);
  const text = input
    .filter((part): part is TextPart => part.type === 'text')
    .slice(bundledBlocks)
    .map((part) => part.text)
    .join('');
  return text.length > 0 ? text : undefined;
}

/** Media parts become the turn's transcript attachments only when they point
 *  at a session upload — the id must match the part's daemon file URL (a
 *  provider-issued id on a remote URL is not a session-media file id). */
export function turnPromptAttachments(
  input: readonly ContentPart[],
): TurnStartedPayload['promptAttachments'] {
  const attachments: NonNullable<TurnStartedPayload['promptAttachments']>[number][] = [];
  const promptMediaFileId = (url: string, id: string | undefined): string | undefined => {
    const fileId = parseDaemonFileUrl(url)?.fileId;
    if (id === undefined) return fileId;
    return fileId === id ? id : undefined;
  };
  for (const part of input) {
    if (part.type === 'image_url') {
      const fileId = promptMediaFileId(part.imageUrl.url, part.imageUrl.id);
      if (fileId !== undefined) {
        const originalFileId =
          part.imageUrl.originalFileId !== undefined && part.imageUrl.originalFileId !== fileId
            ? part.imageUrl.originalFileId
            : undefined;
        attachments.push(
          originalFileId !== undefined
            ? { kind: 'image', fileId, name: part.imageUrl.name, originalFileId }
            : { kind: 'image', fileId, name: part.imageUrl.name },
        );
      }
    } else if (part.type === 'video_url') {
      const fileId = promptMediaFileId(part.videoUrl.url, part.videoUrl.id);
      if (fileId !== undefined) {
        attachments.push({ kind: 'video', fileId, name: part.videoUrl.name });
      }
    } else if (part.type === 'audio_url') {
      const fileId = promptMediaFileId(part.audioUrl.url, part.audioUrl.id);
      if (fileId !== undefined) attachments.push({ kind: 'audio', fileId });
    }
  }
  return attachments.length > 0 ? attachments : undefined;
}

export function isDisplayablePromptOrigin(origin: PromptOrigin): boolean {
  if (origin.kind === 'merged') return origin.origins.some(isDisplayablePromptOrigin);
  if (isThreadWatchNotificationOrigin(origin)) return false;
  if (origin.kind === 'external_thread' || origin.kind === 'unknown') return true;
  if (origin.kind === 'user' || origin.kind === 'peer_thread' || origin.kind === 'bridged_peer' || (origin.kind === 'room_message' && origin.targeted)) return true;
  if (origin.kind === 'system_trigger' && (origin.name === 'subagent' || origin.name === 'thread_create')) return true;
  return (
    (origin.kind === 'skill_activation' || origin.kind === 'plugin_command') &&
    origin.trigger === 'user-slash'
  );
}

export interface TurnStepStartedPayload {
  readonly turnId: number;
  readonly step: number;
  readonly stepId?: string;
}

export class TurnStepStarted extends Event2<TurnStepStartedPayload> {
  static override readonly type = 'turn.step.started';
  static override readonly observable = true;
}
export interface TurnStepStarted extends TurnStepStartedPayload {}

export interface TurnStepCompletedPayload {
  readonly turnId: number;
  readonly step: number;
  readonly stepId?: string;
  readonly usage?: TokenUsage;
  readonly finishReason?: string;
  readonly llmFirstTokenLatencyMs?: number;
  readonly llmStreamDurationMs?: number;
  readonly llmRequestBuildMs?: number;
  readonly llmServerFirstTokenMs?: number;
  readonly llmServerDecodeMs?: number;
  readonly llmClientConsumeMs?: number;
  readonly providerFinishReason?: FinishReason;
  readonly rawFinishReason?: string;
  readonly providerMessageId?: string;
  readonly nativeFacts?: readonly NativeFact[];
  readonly serverToolUsage?: NativeServerToolUsage;
}

export class TurnStepCompleted extends Event2<TurnStepCompletedPayload> {
  static override readonly type = 'turn.step.completed';
  static override readonly observable = true;
}
export interface TurnStepCompleted extends TurnStepCompletedPayload {}

export interface TurnStepInterruptedPayload {
  readonly turnId: number;
  readonly step: number;
  readonly stepId?: string;
  readonly reason: string;
  readonly message?: string;
}

const turnStepInterruptedSchema = z.object({
  turnId: z.number(),
  step: z.number(),
  stepId: z.string().optional(),
  reason: z.string(),
  message: z.string().optional(),
});

export class TurnStepInterrupted extends Event2<TurnStepInterruptedPayload> {
  static override readonly type = 'turn.step.interrupted';
  static override readonly durable = true;
  static override readonly observable = true;
  static override readonly schema = turnStepInterruptedSchema;
}
export interface TurnStepInterrupted extends TurnStepInterruptedPayload {}
registerEvent2Class(TurnStepInterrupted);

export interface AssistantDeltaPayload {
  readonly turnId: number;
  readonly step?: number;
  readonly stepId?: string;
  readonly partId?: string;
  readonly delta: string;
  readonly part?: ContentPart;
}

export class AssistantDelta extends Event2<AssistantDeltaPayload> {
  static override readonly type = 'assistant.delta';
  static override readonly observable = true;
}
export interface AssistantDelta extends AssistantDeltaPayload {}

export interface ThinkingDeltaPayload {
  readonly responseInstanceId?: string;
  readonly turnId: number;
  readonly step?: number;
  readonly stepId?: string;
  readonly partId?: string;
  readonly delta: string;
}

export class ThinkingDelta extends Event2<ThinkingDeltaPayload> {
  static override readonly type = 'thinking.delta';
  static override readonly observable = true;
}
export interface ThinkingDelta extends ThinkingDeltaPayload {}

export interface ResponseAttemptDiscardedPayload {
  readonly turnId: number;
  readonly stepId: string;
  readonly partIds: readonly string[];
  readonly toolCallIds: readonly string[];
}

/** Observable-only retraction of partial output from an explicitly discarded internal response attempt. */
export class ResponseAttemptDiscarded extends Event2<ResponseAttemptDiscardedPayload> {
  static override readonly type = 'response.attempt.discarded';
  static override readonly observable = true;
}
export interface ResponseAttemptDiscarded extends ResponseAttemptDiscardedPayload {}

export interface ToolCallDeltaPayload {
  readonly turnId: number;
  readonly step?: number;
  readonly stepId?: string;
  readonly toolCallId: string;
  readonly name?: string;
  readonly argumentsPart?: string;
}

export class ToolCallDelta extends Event2<ToolCallDeltaPayload> {
  static override readonly type = 'tool.call.delta';
  static override readonly observable = true;
}
export interface ToolCallDelta extends ToolCallDeltaPayload {}
