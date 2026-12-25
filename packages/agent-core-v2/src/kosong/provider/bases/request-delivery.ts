import {
  ambiguousRequestDelivery,
  isAbortError,
  noteExecutedRequestDelivery,
  requestDeliveryProvenance,
} from '#/kosong/contract/errors';
import type { StreamedMessage } from '#/kosong/contract/provider';
import { isContentPart, isToolCall, isToolCallPart, isVacuousContentPart } from '#/kosong/contract/message';
import { isError2, readAttachedErrorDetails } from '#/_base/errors/errors';

export function guardRequestDelivery(stream: StreamedMessage, enabled: boolean): StreamedMessage {
  if (!enabled) return stream;
  return {
    get id() { return stream.id; },
    get usage() { return stream.usage; },
    get finishReason() { return stream.finishReason; },
    get rawFinishReason() { return stream.rawFinishReason; },
    get traceId() { return stream.traceId; },
    get diagnostics() { return stream.diagnostics; },
    get completionAuthority() { return stream.completionAuthority; },
    get continuationToken() { return stream.continuationToken; },
    get thinkingOnlyRecoveryBlocked() { return stream.thinkingOnlyRecoveryBlocked; },
    get hostedToolExecuted() { return stream.hostedToolExecuted; },
    get serverToolUsage() { return stream.serverToolUsage; },
    get observedReplayScope() { return stream.observedReplayScope; },
    get hasNativeArtifacts() { return stream.hasNativeArtifacts; },
    get canonicalToolCallOrder() { return stream.canonicalToolCallOrder; },
    setIdleActivityCallback(onActivity) { stream.setIdleActivityCallback?.(onActivity); },
    finalizeNativeOutput(message, options) {
      return stream.finalizeNativeOutput ? stream.finalizeNativeOutput(message, options) : Promise.resolve();
    },
    commitMessage(message) { stream.commitMessage?.(message); },
    discardMessage() { stream.discardMessage?.(); },
    cancel() { return stream.cancel?.(); },
    async *[Symbol.asyncIterator]() {
      let yielded = false;
      try {
        for await (const part of stream) {
          yielded ||= isToolCall(part) || isToolCallPart(part) || (isContentPart(part) && !isVacuousContentPart(part));
          yield part;
        }
      } catch (error) {
        if (isAbortError(error)) throw error;
        if (yielded || stream.hostedToolExecuted) {
          noteExecutedRequestDelivery(error);
          throw error;
        }
        if (requestDeliveryProvenance(error) === 'executed') throw error;
        const attached = typeof error === 'object' && error !== null ? readAttachedErrorDetails(error) : undefined;
        const source = attached?.['errorSource'] ?? (isError2(error) ? error.details?.['errorSource'] : undefined);
        if (source === 'provider_event' || source === 'provider_stream' || source === 'provider_http' || requestDeliveryProvenance(error) === 'unknown') throw error;
        throw ambiguousRequestDelivery(error);
      }
    },
  };
}
