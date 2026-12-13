import { describe, expect, it } from 'vitest';
import { attachErrorDetails, Error2, unwrapErrorCause } from '#/errors';
import { APIConnectionError, APIEmptyResponseError, APIProviderQuotaExhaustedError, APIStatusError, APITimeoutError, ChatProviderError, ambiguousRequestDelivery, markProviderEventError, markProviderHttpError, normalizeAPIStatusError, isRetryableGenerateError, isRetryableRequestInterruption, noteConfirmedRequestExecution, noteExecutedRequestDelivery, noteExplicitUpstreamRetryDenial, requestDeliveryProvenance } from '#/kosong/contract/errors';
import { compactionFailureKind, describeCompactionFailure, isRetryableCompactionError } from '#/agent/fullCompaction/compactionFailure';

describe('compaction-only retry classification', () => {
  it('never retries 409 CONTENT_FILTERED, even though general 409 remains retryable', () => {
    const error = normalizeAPIStatusError(409, 'Conflict', 'req-409', null, 'trace-409', {
      error: { code: 'CONTENT_FILTERED', message: 'Rejected by moderation' },
    });
    expect(error.message).toContain('CONTENT_FILTERED');
    expect(compactionFailureKind(error)).toBe('filtered');
    expect(isRetryableCompactionError(error)).toBe(false);
    expect(isRetryableGenerateError(error)).toBe(true);
    expect(describeCompactionFailure(error, 'anthropic', 'opus', 1)).toContain('filtered; HTTP 409 CONTENT_FILTERED; anthropic/opus; request req-409; 1 attempt');
    expect(describeCompactionFailure(error, 'anthropic', 'opus', 1)).toContain('Rejected by moderation');
    expect(isRetryableCompactionError(new APIStatusError(409, 'temporary conflict'))).toBe(true);
  });

  it('rejects filtered empty responses, auth, quota and non-overflow 400 without retries', () => {
    for (const error of [
      new APIEmptyResponseError('filtered', { finishReason: 'filtered' }),
      new APIStatusError(401, 'unauthorized'), new APIStatusError(403, 'forbidden'),
      new APIProviderQuotaExhaustedError('insufficient_quota'), new APIStatusError(400, 'invalid request'),
    ]) expect(isRetryableCompactionError(error)).toBe(false);
    expect(isRetryableCompactionError(new APIEmptyResponseError('empty'))).toBe(true);
    expect(isRetryableCompactionError(new APIStatusError(503, 'down'))).toBe(true);
  });

  it('retries discarded empty and interrupted summaries after observed output while preserving refusals', () => {
    const observed = <T extends Error>(error: T): T => attachErrorDetails(error, { request_delivery: 'executed', request_output: 'observed' });
    const empty = observed(new APIEmptyResponseError('thinking only'));
    expect(isRetryableGenerateError(empty)).toBe(false);
    expect(isRetryableCompactionError(empty)).toBe(true);
    expect(isRetryableCompactionError(new Error2(empty.code, 'summary request failed', { cause: empty }))).toBe(true);
    expect(isRetryableCompactionError(observed(new APIConnectionError('interrupted output')))).toBe(true);
    for (const error of [
      new APIEmptyResponseError('filtered', { finishReason: 'filtered' }),
      new APIStatusError(401, 'unauthorized'), new APIStatusError(403, 'forbidden'),
      new APIProviderQuotaExhaustedError('insufficient_quota'),
      attachErrorDetails(new APIEmptyResponseError('empty'), { retry_policy_veto: true }),
    ]) expect(isRetryableCompactionError(observed(error))).toBe(false);
    const cancelled = new Error2(empty.code, 'cancelled', { name: 'AbortError', cause: empty });
    expect(isRetryableCompactionError(cancelled)).toBe(false);
  });

  it.each([
    'gateway_stream_terminal_error', 'antigravity_missing_terminal', 'antigravity_thinking_only',
    'antigravity_malformed_response', 'antigravity_upstream_terminal_error', 'antigravity_malformed_function_call',
    'overloaded_error', 'api_error', 'upstream_error',
  ])('retries buffered %s failures independently of ordinary request replay restrictions', (code) => {
    for (const mark of [markProviderEventError, markProviderHttpError]) {
      for (const upstreamRetryable of [undefined, false]) {
        const error = mark(new APIStatusError(502, 'upstream failed'), code);
        attachErrorDetails(error, { upstream_retryable: upstreamRetryable });
        noteExecutedRequestDelivery(error);
        const wrapped = new Error2(error.code, 'summary request failed', { cause: error });
        expect(isRetryableGenerateError(wrapped)).toBe(false);
        expect(isRetryableRequestInterruption(wrapped)).toBe(false);
        expect(isRetryableCompactionError(wrapped)).toBe(true);
        attachErrorDetails(wrapped, { retry_policy_veto: true });
        expect(isRetryableCompactionError(wrapped)).toBe(false);
      }
    }
    if (code === 'antigravity_malformed_function_call' || code === 'antigravity_missing_terminal') {
      const non502 = markProviderEventError(new ChatProviderError('upstream failed'), code);
      attachErrorDetails(non502, { upstreamErrorType: 'api_error', upstream_retryable: false });
      noteExecutedRequestDelivery(non502);
      const wrapped = new Error2(non502.code, 'summary request failed', { cause: non502 });
      expect(isRetryableCompactionError(wrapped)).toBe(true);
      attachErrorDetails(wrapped, { retry_exhausted: true });
      expect(isRetryableCompactionError(wrapped)).toBe(false);
      const vetoed = new Error2(non502.code, 'summary request failed', { cause: non502 });
      attachErrorDetails(vetoed, { retry_policy_veto: true });
      expect(isRetryableCompactionError(vetoed)).toBe(false);
    }
  });

  it('ignores only transport vetoes, not confirmed execution or user policy vetoes, for buffered summaries', () => {
    const confirmed = new APIConnectionError('upstream already generating');
    noteConfirmedRequestExecution(confirmed);
    const closed = attachErrorDetails(new ChatProviderError('websocket closed without a terminal frame'), { websocketCloseCode: 1005, retry: false });
    for (const error of [confirmed, closed]) {
      const wrapped = new Error2(error.code, 'summary request failed', { cause: error });
      expect(isRetryableGenerateError(wrapped)).toBe(false);
      expect(isRetryableRequestInterruption(wrapped)).toBe(false);
      expect(isRetryableCompactionError(wrapped)).toBe(error === closed);
      attachErrorDetails(wrapped, { retry_policy_veto: true });
      expect(isRetryableCompactionError(wrapped)).toBe(false);
    }
  });

  it('keeps safety stops and client failures non-retryable even with stream error metadata', () => {
    const safety = markProviderEventError(new ChatProviderError('safety stop'), 'antigravity_safety');
    noteExecutedRequestDelivery(safety);
    expect(compactionFailureKind(safety)).toBe('filtered');
    expect(isRetryableCompactionError(safety)).toBe(false);

    const softSafetyCut = markProviderEventError(
      attachErrorDetails(new ChatProviderError('Upstream stream ended after Gemini soft safety filter block'), {
        upstreamStatus: 502,
        upstream_retryable: false,
        upstreamDetails: { error: { upstream_code: 'antigravity_soft_safety_stream_cut' } },
      }),
      'gateway_stream_terminal_error',
    );
    expect(compactionFailureKind(softSafetyCut)).toBe('filtered');
    expect(isRetryableCompactionError(softSafetyCut)).toBe(false);

    const streamFiltered = attachErrorDetails(
      markProviderEventError(new APIStatusError(502, 'Upstream stream ended before a terminal event'), 'gateway_stream_terminal_error'),
      { compaction_stream_filtered: true },
    );
    expect(compactionFailureKind(streamFiltered)).toBe('filtered');
    expect(isRetryableCompactionError(streamFiltered)).toBe(false);

    for (const status of [400, 401, 403, 404, 422]) {
      const error = attachErrorDetails(new ChatProviderError('rejected'), { upstreamStatus: status });
      expect(isRetryableCompactionError(error)).toBe(false);
    }
    const cancelled = new Error('wrapper', { cause: new DOMException('cancelled', 'AbortError') });
    expect(isRetryableCompactionError(cancelled)).toBe(false);
  });

  it('names manual and automatic failures from their actual trigger', () => {
    const error = new Error('summary failed');
    expect(describeCompactionFailure(error, 'fixture', 'model', 1, 'manual')).toMatch(/^Manual compaction failed/);
    expect(describeCompactionFailure(error, 'fixture', 'model', 1, 'auto')).toMatch(/^Automatic compaction failed/);
  });

  it('classifies no-output unknown delivery and parsed failures through the shared retry policy', () => {
    const unknown = ambiguousRequestDelivery(new APIConnectionError('terminated'));
    const timedOut = ambiguousRequestDelivery(new APITimeoutError('timed out'));
    const parsed = attachErrorDetails(new APIStatusError(429, 'slow down'), { errorSource: 'provider_event' });
    for (const error of [unknown, timedOut, parsed]) {
      expect(isRetryableCompactionError(error)).toBe(true);
      expect(isRetryableCompactionError(unwrapErrorCause(error))).toBe(true);
    }
    expect(requestDeliveryProvenance(unknown)).toBe('unknown');
    expect(parsed).toMatchObject({ statusCode: 429, message: 'slow down' });
    expect(isRetryableCompactionError(new APIStatusError(503, 'down'))).toBe(true);
    expect(requestDeliveryProvenance(new APIStatusError(401, 'unauthorized'))).toBeUndefined();
  });

  it('attaches sanitized status detail for all 4xx and 5xx, and formats stream error compaction failures accurately', () => {
    expect(normalizeAPIStatusError(403, 'Forbidden', null, null, null, { error: { code: 'FORBIDDEN', message: 'bad scope' } }).message).toContain('FORBIDDEN: bad scope');
    expect(normalizeAPIStatusError(429, 'Rate limit', null, null, null, { error: { code: 'RATE_LIMITED', message: 'slow down' } }).message).toContain('RATE_LIMITED: slow down');
    expect(normalizeAPIStatusError(502, '502 Bad Gateway', 'req-502', null, 'trace-502', { error: { code: 'gateway_stream_terminal_error', type: 'upstream_error', message: 'Upstream stream ended before a terminal event', extra_field: 'preserved' } })).toMatchObject({
      statusCode: 502,
      requestId: 'req-502',
      traceId: 'trace-502',
    });
    const status502 = normalizeAPIStatusError(502, '502 Bad Gateway', 'req-502', null, 'trace-502', { error: { code: 'gateway_stream_terminal_error', type: 'upstream_error', message: 'Upstream stream ended before a terminal event', extra_field: 'preserved' } });
    expect(status502.message).toContain('gateway_stream_terminal_error: Upstream stream ended before a terminal event');
    expect(normalizeAPIStatusError(409, 'Conflict', null, null, null, { error: { api_key: 'sk-SUPERSECRET123', code: 'CONTENT_FILTERED', message: 'filtered' } }).message).not.toContain('SUPERSECRET');

    const streamCompactionCause = attachErrorDetails(
      new Error2(
        'provider.api_error',
        'Anthropic error: {"error":{"code":"gateway_stream_terminal_error","message":"Upstream stream ended before a terminal event","status":502,"type":"upstream_error"},"type":"error"}',
      ),
      {
        errorSource: 'provider_stream',
        upstreamErrorType: 'upstream_error',
        upstreamErrorCode: 'gateway_stream_terminal_error',
        upstreamStatus: 502,
        requestId: 'req-stream-502',
      },
    );
    const described = describeCompactionFailure(
      ambiguousRequestDelivery(streamCompactionCause),
      'anthropic',
      'axon-message/gemini-4-argon',
      1,
    );
    expect(described).toContain('HTTP 502 gateway_stream_terminal_error; anthropic/axon-message/gemini-4-argon; request req-stream-502; 1 attempt');
    expect(described).toContain('Upstream stream ended before a terminal event');
    expect(described).not.toContain('HTTP n/a error');
  });

  it('fails fast on 429 with excessive Retry-After, explicit upstream_retryable=false, and x-should-retry=false while honoring custom maxRetryAfterMs and transient RPM 429', () => {
    expect(isRetryableCompactionError(new APIStatusError(429, 'rate limit', null, 44_083_000))).toBe(false);
    expect(isRetryableCompactionError(new APIStatusError(429, 'rate limit', null, 90_000))).toBe(false);
    expect(isRetryableCompactionError(new APIStatusError(429, 'rate limit', null, 90_000), 120_000)).toBe(true);
    expect(isRetryableCompactionError(new APIStatusError(429, 'rate limit', null, 15_000))).toBe(true);
    expect(isRetryableCompactionError(attachErrorDetails(new APIStatusError(429, 'rate limit'), { upstream_retryable: false }))).toBe(false);
    expect(isRetryableCompactionError(attachErrorDetails(new APIStatusError(503, 'maintenance'), { upstream_retryable: false }))).toBe(false);
    expect(
      isRetryableCompactionError(
        noteExplicitUpstreamRetryDenial(new APIStatusError(503, 'maintenance'), undefined, new Headers({ 'x-should-retry': 'false' })),
      ),
    ).toBe(false);
    expect(
      isRetryableCompactionError(
        noteExplicitUpstreamRetryDenial(
          markProviderHttpError(new APIStatusError(502, 'bad gateway'), 'upstream_error'),
          undefined,
          new Headers({ 'x-should-retry': 'false' }),
        ),
      ),
    ).toBe(false);
    expect(isRetryableCompactionError(new APIStatusError(503, 'relay overloaded', null, 120_000))).toBe(true);

    const transientRpm429 = new APIStatusError(429, '429 Quota exceeded for metric requests per minute');
    expect(compactionFailureKind(transientRpm429)).toBe('upstream');
    expect(isRetryableCompactionError(transientRpm429)).toBe(true);

    const structuredQuota = normalizeAPIStatusError(429, '429 limit reached', null, null, null, {
      error: { code: 'usage_limit_reached', message: 'weekly quota exhausted' },
    });
    expect(compactionFailureKind(structuredQuota)).toBe('quota');
    expect(isRetryableCompactionError(structuredQuota)).toBe(false);
  });
});
