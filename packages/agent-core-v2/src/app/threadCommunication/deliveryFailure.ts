import { escapeXml } from '#/_base/utils/xml-escape';
import { renderNotificationXml } from '#/agent/task/notificationXml';
import { ErrorCodes, isError2 } from '#/errors';

import type { ThreadDeliveryReasonCode, ThreadRef } from './threadCommunication';

const MAX_FAILURE_REASON_CHARS = 2_000;

export function threadDeliveryReasonCode(error: unknown): ThreadDeliveryReasonCode {
  if (!isError2(error)) return 'delivery_failed';
  switch (error.code) {
    case ErrorCodes.THREAD_NOT_FOUND: return 'thread_not_found';
    case ErrorCodes.THREAD_ARCHIVED: return 'thread_archived';
    case ErrorCodes.THREAD_DISABLED: return 'communication_disabled';
    case ErrorCodes.THREAD_CROSS_HOST: return 'cross_host';
    case ErrorCodes.EXECUTOR_CANCELLED: return 'cancelled';
  }
  if (error.code.startsWith('prompt.') || error.code.startsWith('request.')) return 'prompt_rejected';
  if (error.code.startsWith('session.')) return 'session_unavailable';
  if (error.code.startsWith('workspace.')) return 'workspace_unavailable';
  if (error.code.startsWith('executor.')) return 'executor_unavailable';
  return 'delivery_failed';
}

export function formatUndeliverableNotification(input: {
  readonly target: ThreadRef;
  readonly targetLabel: string;
  readonly messageId: string;
  readonly reasonCode: ThreadDeliveryReasonCode;
  readonly reason: string;
  readonly notificationId: string;
}): string {
  const trimmedReason = input.reason.trim();
  const safeReason =
    trimmedReason.length <= MAX_FAILURE_REASON_CHARS
      ? trimmedReason
      : `${trimmedReason.slice(0, MAX_FAILURE_REASON_CHARS)}... [truncated]`;
  const detail = safeReason.length > 0 ? `: ${safeReason}` : '';
  return renderNotificationXml({
    id: input.notificationId,
    category: 'thread',
    type: 'thread.delivery_failed',
    source_kind: 'thread',
    source_id: input.target.sessionId,
    title: escapeXml(`Thread delivery failed (${input.target.sessionId})`),
    severity: 'warning',
    body: escapeXml(
      `[Thread delivery failed] Message ${input.messageId} to thread ${input.targetLabel} (session=${input.target.sessionId}, workspace=${input.target.workspaceId}) was not delivered (${input.reasonCode})${detail}`,
    ),
  });
}
