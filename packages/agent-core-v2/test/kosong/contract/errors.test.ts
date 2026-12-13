import { describe, expect, it } from 'vitest';

import { attachErrorDetails, readAttachedErrorDetails, unwrapErrorCause } from '#/errors';

import {
  APIConnectionError,
  APIContextOverflowError,
  APIEmptyResponseError,
  APIProviderOverloadedError,
  APIProviderQuotaExhaustedError,
  APIProviderRateLimitError,
  APIRequestTooLargeError,
  APIStatusError,
  APITimeoutError,
  ChatProviderError,
  classifyApiError,
  classifyBaseApiError,
  createAbortError,
  isAbortError,
  ambiguousRequestDelivery,
  isRetryableGenerateError,
  isRetryableRequestInterruption,
  hasExplicitRetryVeto,
  isRetryableBufferedRequestError,
  isRetryableMalformedFunctionCallError,
  isRetryableMissingTerminalError,
  isProviderInvalidMediaError,
  identifyPoisonedMediaUrls,
  isStructuredQuotaExhaustedCode,
  markProviderEventError,
  markProviderHttpError,
  normalizeAPIStatusError,
  noteConfirmedRequestExecution,
  noteExecutedRequestDelivery,
  noteExplicitUpstreamRetryDenial,
  parseRetryAfterMs,
  sameRequestRetryProhibition,
  requestDeliveryProvenance,
  PROVIDER_API_ERROR_CODE,
  PROVIDER_FILTERED_ERROR_CODE,
  providerErrorKind,
  throwIfAbortError,
} from '#/kosong/contract/errors';

class APIUserAbortError extends Error {
  constructor(message = 'Request was aborted.') {
    super(message);
  }
}

describe('createAbortError', () => {
  it('returns the standard abort DOMException', () => {
    const error = createAbortError();
    expect(error).toBeInstanceOf(DOMException);
    expect(error.name).toBe('AbortError');
    expect(error.message).toBe('The operation was aborted.');
  });
});

describe('isAbortError', () => {
  it('recognizes the standard abort DOMException', () => {
    expect(isAbortError(createAbortError())).toBe(true);
  });

  it('recognizes a bare Error named AbortError', () => {
    const error = new Error('Aborted');
    error.name = 'AbortError';
    expect(isAbortError(error)).toBe(true);
  });

  it('recognizes an SDK APIUserAbortError by constructor name', () => {
    expect(isAbortError(new APIUserAbortError())).toBe(true);
  });

  it('rejects provider errors and plain values', () => {
    expect(isAbortError(new APIConnectionError('Connection error.'))).toBe(false);
    expect(isAbortError(new Error('boom'))).toBe(false);
    expect(isAbortError(null)).toBe(false);
    expect(isAbortError('AbortError')).toBe(false);
  });
});

describe('throwIfAbortError', () => {
  it('throws the standard abort DOMException for every abort shape', () => {
    for (const abort of [
      createAbortError(),
      Object.assign(new Error('Aborted'), { name: 'AbortError' }),
      new APIUserAbortError(),
    ]) {
      let caught: unknown;
      try {
        throwIfAbortError(abort);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DOMException);
      expect((caught as DOMException).name).toBe('AbortError');
    }
  });

  it('does nothing for non-abort errors', () => {
    expect(() => throwIfAbortError(new APIConnectionError('Connection error.'))).not.toThrow();
    expect(() => throwIfAbortError(new Error('boom'))).not.toThrow();
  });

  it('wins at the front of a classification chain, even over network-looking messages', () => {
    const convert = (error: unknown): ChatProviderError => {
      throwIfAbortError(error);
      return new APIConnectionError((error as Error).message);
    };

    const abort = new APIUserAbortError('connection aborted by user');
    let caught: unknown;
    try {
      convert(abort);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DOMException);
    expect((caught as DOMException).name).toBe('AbortError');
    expect(isRetryableGenerateError(caught)).toBe(false);
  });
});

describe('retry veto provenance', () => {
  it('keeps transport replay vetoes separate from buffered user-policy vetoes', () => {
    for (const mark of [markProviderEventError, markProviderHttpError]) {
      const error = mark(new APIStatusError(502, 'stream ended'), 'gateway_stream_terminal_error');
      noteExplicitUpstreamRetryDenial(error, { error: { retryable: false } });
      const wrapped = new Error('wrapped', { cause: error });
      expect(hasExplicitRetryVeto(wrapped)).toBe(true);
      expect(isRetryableBufferedRequestError(wrapped)).toBe(true);
      expect(isRetryableGenerateError(wrapped)).toBe(false);
      expect(isRetryableRequestInterruption(wrapped)).toBe(false);
      expect(readAttachedErrorDetails(error)).not.toHaveProperty('retry');
      attachErrorDetails(wrapped, { retry: false });
      expect(isRetryableBufferedRequestError(wrapped)).toBe(true);
      attachErrorDetails(wrapped, { retry_policy_veto: true });
      expect(isRetryableBufferedRequestError(wrapped)).toBe(false);
    }
    const confirmed = new APIConnectionError('executed');
    noteConfirmedRequestExecution(confirmed);
    expect(isRetryableGenerateError(confirmed)).toBe(false);
    expect(isRetryableRequestInterruption(confirmed)).toBe(false);
    expect(isRetryableBufferedRequestError(confirmed)).toBe(true);
  });

  it('classifies antigravity_malformed_response as stream_terminal across provider_stream, provider_event, and provider_http while honoring local vetoes', () => {
    for (const errorSource of ['provider_stream', 'provider_event', 'provider_http'] as const) {
      const error = new ChatProviderError('The upstream returned a malformed response.', undefined, {
        details: {
          errorSource,
          upstreamErrorType: 'api_error',
          upstreamErrorCode: 'antigravity_malformed_response',
        },
      });
      expect(hasExplicitRetryVeto(error)).toBe(true);
      expect(isRetryableGenerateError(error)).toBe(false);
      expect(isRetryableRequestInterruption(error)).toBe(false);
      expect(isRetryableMissingTerminalError(error)).toBe(false);
      expect(sameRequestRetryProhibition(error.details)).toBe('stream_terminal');

      const withUpstreamDenial = attachErrorDetails(
        new ChatProviderError('The upstream returned a malformed response.', undefined, {
          details: { errorSource, upstreamErrorCode: 'antigravity_malformed_response' },
        }),
        { upstream_retryable: false },
      );
      expect(sameRequestRetryProhibition({ ...withUpstreamDenial.details, ...readAttachedErrorDetails(withUpstreamDenial) })).toBe('stream_terminal');

      expect(sameRequestRetryProhibition({
        errorSource,
        upstreamErrorCode: 'antigravity_malformed_response',
        execution: 'executed',
      })).toBe('local');
      expect(sameRequestRetryProhibition({
        errorSource,
        upstreamErrorCode: 'antigravity_malformed_response',
        retry: false,
      })).toBe('local');
      expect(sameRequestRetryProhibition({
        errorSource,
        upstreamErrorCode: 'antigravity_malformed_response',
        retry: false,
        retry_exhausted: true,
      })).toBe('stream_terminal');
    }

    expect(sameRequestRetryProhibition({
      upstreamErrorCode: 'antigravity_malformed_response',
    })).toBe('local');

    for (const errorSource of ['provider_stream', 'provider_event', 'provider_http'] as const) {
      expect(sameRequestRetryProhibition({
        errorSource,
        upstreamErrorCode: 'antigravity_upstream_terminal_error',
      })).toBe('local');
    }

    const otherStreamCode = new ChatProviderError('transient', undefined, {
      details: { errorSource: 'provider_stream', upstreamErrorCode: 'server_error' },
    });
    expect(hasExplicitRetryVeto(otherStreamCode)).toBe(false);
    const otherTerminalOnStream = new ChatProviderError('terminal', undefined, {
      details: { errorSource: 'provider_stream', upstreamErrorCode: 'gateway_stream_terminal_error' },
    });
    expect(hasExplicitRetryVeto(otherTerminalOnStream)).toBe(false);
    expect(sameRequestRetryProhibition(otherTerminalOnStream.details)).toBe('local');
  });
});

describe('isRetryableMalformedFunctionCallError', () => {
  it.each(['antigravity_malformed_function_call', 'MALFORMED_FUNCTION_CALL'])('accepts only the exact provider code %s through causes', (code) => {
    for (const mark of [markProviderEventError, markProviderHttpError]) {
      const cause = mark(new ChatProviderError('malformed function call'), code);
      noteExplicitUpstreamRetryDenial(cause, { error: { retryable: false } });
      noteExecutedRequestDelivery(cause);
      expect(isRetryableMalformedFunctionCallError(new Error('wrapped', { cause }))).toBe(true);
      expect(sameRequestRetryProhibition({ ...cause.details, ...readAttachedErrorDetails(cause) })).toBe('upstream');
    }
  });

  it('accepts native malformed completion after thinking, but rejects confirmed execution and local vetoes', () => {
    const error = new APIEmptyResponseError('malformed', { rawFinishReason: 'MALFORMED_FUNCTION_CALL' });
    noteExecutedRequestDelivery(error);
    expect(isRetryableMalformedFunctionCallError(new Error('wrapped', { cause: error }))).toBe(true);
    for (const details of [{ execution: 'executed' }, { retry: false }, { retry: false, retry_exhausted: true }]) {
      const wrapped = new Error('wrapped', { cause: error });
      attachErrorDetails(wrapped, details);
      expect(isRetryableMalformedFunctionCallError(wrapped)).toBe(false);
    }
    noteConfirmedRequestExecution(error);
    expect(isRetryableMalformedFunctionCallError(error)).toBe(false);
  });

  it('does not accept unrelated gateway failures, finish reasons or message text', () => {
    expect(isRetryableMalformedFunctionCallError(markProviderEventError(new ChatProviderError('MALFORMED_FUNCTION_CALL'), 'antigravity_missing_terminal'))).toBe(false);
    expect(isRetryableMalformedFunctionCallError(new APIEmptyResponseError('MALFORMED_FUNCTION_CALL', { rawFinishReason: 'STOP' }))).toBe(false);
    expect(isRetryableMalformedFunctionCallError(createAbortError())).toBe(false);
  });
});

describe('isRetryableMissingTerminalError', () => {
  it('allows the exact missing-terminal code with upstream denial without changing general retry classification', () => {
    const error = noteExplicitUpstreamRetryDenial(
      markProviderEventError(new ChatProviderError('Upstream ended without a terminal event'), 'antigravity_missing_terminal'),
      { error: { retryable: false } },
    );
    const wrapped = new Error('wrapped', { cause: error });
    expect(isRetryableMissingTerminalError(wrapped)).toBe(true);
    expect(isRetryableGenerateError(wrapped)).toBe(false);
    expect(isRetryableRequestInterruption(wrapped)).toBe(false);
    expect(sameRequestRetryProhibition(readAttachedErrorDetails(error))).toBe('upstream');
    attachErrorDetails(wrapped, { retry: false, retry_exhausted: true });
    expect(isRetryableMissingTerminalError(wrapped)).toBe(false);
    expect(sameRequestRetryProhibition(readAttachedErrorDetails(wrapped))).toBe('budget');
  });

  it('excludes neighboring codes, local vetoes, and confirmed execution', () => {
    const mark = (code: string) => markProviderEventError(new ChatProviderError('antigravity_missing_terminal'), code);
    expect(isRetryableMissingTerminalError(mark('antigravity_empty_response'))).toBe(false);
    expect(isRetryableMissingTerminalError(mark('antigravity_malformed_function_call'))).toBe(false);
    const error = mark('antigravity_missing_terminal');
    expect(isRetryableMissingTerminalError(attachErrorDetails(new Error('local veto', { cause: error }), { retry: false }))).toBe(false);
    expect(isRetryableMissingTerminalError(noteConfirmedRequestExecution(error))).toBe(false);
  });
});

describe('isRetryableGenerateError', () => {
  it('never retries aborts', () => {
    expect(isRetryableGenerateError(createAbortError())).toBe(false);
    expect(isRetryableGenerateError(new APIUserAbortError())).toBe(false);
  });

  it('retries transient failures', () => {
    expect(isRetryableGenerateError(new APIConnectionError('Connection error.'))).toBe(true);
    expect(isRetryableGenerateError(new APITimeoutError('Request timed out.'))).toBe(true);
    expect(isRetryableGenerateError(new APIProviderRateLimitError('Too many requests'))).toBe(
      true,
    );
    expect(isRetryableGenerateError(new APIProviderOverloadedError(529, 'Overloaded'))).toBe(
      true,
    );
  });

  it.each([408, 409, 429, 500, 501, 502, 503, 504, 520, 529, 599])('retries HTTP %i transient/server errors', (statusCode) => {
    expect(isRetryableGenerateError(new APIStatusError(statusCode, 'Server error'))).toBe(true);
  });

  it.each([400, 401, 403, 404, 422, 499])(
    'does not retry deterministic HTTP %i client errors',
    (statusCode) => {
      expect(isRetryableGenerateError(new APIStatusError(statusCode, 'Client error'))).toBe(false);
    },
  );

  it('does not retry provider-filtered empty responses', () => {
    expect(
      isRetryableGenerateError(new APIEmptyResponseError('filtered', { finishReason: 'filtered' })),
    ).toBe(false);
    expect(
      isRetryableGenerateError(new APIEmptyResponseError('empty', { finishReason: 'completed' })),
    ).toBe(true);
    expect(isRetryableGenerateError(new APIEmptyResponseError('empty'))).toBe(true);
  });
});

describe('normalizeAPIStatusError: 400 body diagnostics', () => {
  it('appends a truncated provider body fragment onto a bare 400 message', () => {
    const error = normalizeAPIStatusError(
      400,
      '400 Bad Request',
      'req-400',
      null,
      null,
      { error: { message: "This model's maximum context length is 8192 tokens" } },
    );
    expect(error.constructor).toBe(APIStatusError);
    expect(error.statusCode).toBe(400);
    expect(error.message).toContain('400 Bad Request');
    expect(error.message).toContain("This model's maximum context length is 8192 tokens");
    expect(isRetryableGenerateError(error)).toBe(false);
  });

  it('falls back to the original 400 message when the body is missing', () => {
    const error = normalizeAPIStatusError(400, '400 Bad Request');
    expect(error.constructor).toBe(APIStatusError);
    expect(error.message).toBe('400 Bad Request');
    expect(isRetryableGenerateError(error)).toBe(false);
  });

  it('truncates a giant 400 body fragment', () => {
    const error = normalizeAPIStatusError(400, '400 Bad Request', null, null, null, {
      message: 'x'.repeat(800),
    });
    expect(error.message).toContain('400 Bad Request');
    expect(error.message).toContain(`${'x'.repeat(500)}...`);
    expect(error.message).not.toContain('x'.repeat(501));
    expect(error.message.length).toBeLessThanOrEqual(700);
  });

  it('does not re-append a body already inlined in the SDK message', () => {
    const detail = `provider-rejected-${'x'.repeat(800)}`;
    const error = normalizeAPIStatusError(400, `400 ${detail}`, null, null, null, { message: detail });
    expect(error.message.length).toBeLessThanOrEqual(700);
    expect((error.message.match(/provider-rejected-/g) ?? []).length).toBe(1);
    expect(error.message).toContain('400');
    expect(isRetryableGenerateError(error)).toBe(false);
  });

  it('redacts sensitive keys and inline secrets from a 400 body', () => {
    const error = normalizeAPIStatusError(400, '400 Bad Request', null, null, null, {
      api_key: 'sk-live-SECRETVALUE',
      Authorization: 'Bearer super-secret-token',
      stack: 'internal stack',
    });
    expect(error.message).toContain('[REDACTED]');
    expect(error.message).toContain('internal stack');
    expect(error.message).not.toContain('sk-live-SECRETVALUE');
    expect(error.message).not.toContain('super-secret-token');
    expect(error.message.length).toBeLessThanOrEqual(700);
  });

  it.each([
    ['api_key=AIza-PLAINSECRET123', 'AIza-PLAINSECRET123'],
    ['token: plainsecret123', 'plainsecret123'],
    ['Authorization: Basic plainsecret123', 'plainsecret123'],
    [
      'Authorization: Digest username="Mufasa", realm="test", nonce="abc", response="VERYSECRET"',
      'VERYSECRET',
    ],
    [
      'Authorization: AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20260101/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=deadbeefsecret',
      'deadbeefsecret',
    ],
    ['Authorization: Basic "plain secret"', 'plain secret'],
  ])('redacts the labeled secret in string body %s', (body, secret) => {
    const error = normalizeAPIStatusError(400, '400 Bad Request', null, null, null, body);
    expect(error.message).toContain('[REDACTED]');
    expect(error.message).toContain('400 Bad Request');
    expect(error.message).not.toContain(secret);
  });

  it('does not redact prose that only mentions token without a value', () => {
    const error = normalizeAPIStatusError(400, '400 Bad Request', null, null, null, {
      message: 'token limit exceeded',
    });
    expect(error.message).toContain('token limit exceeded');
    expect(error.message).not.toContain('[REDACTED]');
  });

  it('redacts labeled secrets already inlined in the SDK message', () => {
    const error = normalizeAPIStatusError(
      400,
      '400 api_key=AIza-PLAINSECRET123 token: plainsecret123 Authorization: Basic plainsecret123',
    );
    expect(error.message).toContain('[REDACTED]');
    expect(error.message).not.toContain('AIza-PLAINSECRET123');
    expect(error.message).not.toContain('plainsecret123');
  });

  it('does not re-append a pretty-printed JSON body already present in the SDK message', () => {
    const payload = { api_key: 'sk-live-SECRETVALUE', stack: 'internal stack' };
    const pretty = JSON.stringify(payload, null, 2);
    const error = normalizeAPIStatusError(400, `400 Bad Request\n${pretty}`, null, null, null, payload);
    expect(error.message).not.toContain('sk-live-SECRETVALUE');
    expect(error.message).toContain('internal stack');
    expect((error.message.match(/\[REDACTED\]/g) ?? []).length).toBe(1);
    expect(error.message).not.toContain(' — ');
    expect(error.message.length).toBeLessThanOrEqual(700);
  });

  it('still appends a distinct non-JSON body that only matches after stripping spaces', () => {
    const error = normalizeAPIStatusError(400, '400 quota exceeded', null, null, null, 'quotaexceeded');
    expect(error.message).toContain('quota exceeded');
    expect(error.message).toContain('quotaexceeded');
    expect(error.message).toContain(' — ');
  });

  it('leads with the upstream message when the SDK message is only the JSON error body', () => {
    const body = { type: 'error', error: { type: 'invalid_request_error', code: 'antigravity_safety', message: 'The upstream response was blocked by a safety policy.', retryable: false } };
    expect(normalizeAPIStatusError(400, JSON.stringify(body), null, null, null, body).message)
      .toBe('antigravity_safety: The upstream response was blocked by a safety policy.');
    expect(normalizeAPIStatusError(400, `400 ${JSON.stringify(body)}`, null, null, null, body).message)
      .toBe('400 antigravity_safety: The upstream response was blocked by a safety policy.');
  });

  it.each([400, 413, 422])('classifies %i with a structured context_length_exceeded nested code as overflow', (statusCode) => {
    const body = { error: { code: 'context_length_exceeded', message: 'context window exceeded' } };
    const error = normalizeAPIStatusError(statusCode, `${String(statusCode)} provider rejected`, null, null, null, body);
    expect(error).toBeInstanceOf(APIContextOverflowError);
    expect((error as APIContextOverflowError).origin).toBe('upstream');
    expect(classifyApiError(error).kind).toBe('context_overflow');
  });

  it('classifies a flat envelope context_length_exceeded code as overflow', () => {
    const error = normalizeAPIStatusError(400, '400 provider rejected', null, null, null, {
      code: 'context_length_exceeded',
      message: 'context window exceeded',
    });
    expect(error).toBeInstanceOf(APIContextOverflowError);
  });

  it('does not treat a context_length_exceeded body string without a structured code as overflow', () => {
    const error = normalizeAPIStatusError(
      400,
      '400 Bad Request',
      null,
      null,
      null,
      { error: { message: 'some other validation failure' } },
    );
    expect(error.constructor).toBe(APIStatusError);
    expect(error).not.toBeInstanceOf(APIContextOverflowError);
  });

  it.each([
    'This endpoint\'s maximum prompt length is 8192 tokens',
    'context size 65536 exceeded',
    'Please reduce the length of the input',
  ])('classifies the vLLM-style message %s as context overflow', (message) => {
    const error = normalizeAPIStatusError(400, `400 ${message}`);
    expect(error).toBeInstanceOf(APIContextOverflowError);
  });

  it('defaults APIContextOverflowError origin to upstream and accepts local_preflight', () => {
    expect(new APIContextOverflowError(400, 'context length exceeded').origin).toBe('upstream');
    expect(
      new APIContextOverflowError(400, 'preflight overflow', null, null, null, 'local_preflight').origin,
    ).toBe('local_preflight');
  });
});

describe('classifyApiError', () => {
  it('classifies typed errors and carries the status code', () => {
    expect(classifyApiError(new APIContextOverflowError(400, 'context length exceeded'))).toEqual({
      kind: 'context_overflow',
      statusCode: 400,
    });
    expect(classifyApiError(new APIProviderRateLimitError('Too many requests'))).toEqual({
      kind: 'rate_limit',
      statusCode: 429,
    });
    expect(classifyApiError(new APIProviderQuotaExhaustedError('quota exhausted'))).toEqual({
      kind: 'quota_exhausted',
      statusCode: 429,
    });
    expect(classifyApiError(new APIProviderOverloadedError(529, 'Overloaded'))).toEqual({
      kind: 'overloaded',
      statusCode: 529,
    });
    expect(classifyApiError(new APIConnectionError('Connection error.'))).toEqual({
      kind: 'network',
      statusCode: undefined,
    });
    expect(classifyApiError(new APITimeoutError('Request timed out.'))).toEqual({
      kind: 'timeout',
      statusCode: undefined,
    });
    expect(classifyApiError(new APIEmptyResponseError('empty'))).toEqual({
      kind: 'empty_response',
      statusCode: undefined,
    });
  });

  it('classifies status errors by status code', () => {
    expect(classifyApiError(new APIStatusError(401, 'Unauthorized')).kind).toBe('auth');
    expect(classifyApiError(new APIStatusError(403, 'Forbidden')).kind).toBe('auth');
    expect(classifyApiError(new APIStatusError(500, 'Internal')).kind).toBe('5xx_server');
    expect(classifyApiError(new APIStatusError(422, 'Nope')).kind).toBe('4xx_client');
    expect(classifyApiError(new APIStatusError(413, 'Request exceeds the maximum size')).kind).toBe(
      '4xx_client',
    );
    expect(classifyApiError(normalizeAPIStatusError(413, 'context length exceeded')).kind).toBe(
      'context_overflow',
    );
  });

  it('falls back to other for unknown values', () => {
    expect(classifyApiError(new Error('boom')).kind).toBe('other');
    expect(classifyApiError('boom').kind).toBe('other');
  });
});

describe('providerErrorKind', () => {
  it('maps every provider error class to a stable kind in its details', () => {
    const cases: [ChatProviderError, string][] = [
      [new APIConnectionError('Connection error.'), 'network'],
      [new APITimeoutError('Request timed out.'), 'network'],
      [new APIProviderRateLimitError('Too many requests'), 'rate_limit'],
      [new APIProviderQuotaExhaustedError('quota exhausted'), 'rate_limit'],
      [new APIProviderOverloadedError(529, 'Overloaded'), 'server'],
      [new APIContextOverflowError(400, 'context length exceeded'), 'context_overflow'],
      [new APIStatusError(401, 'Unauthorized'), 'auth'],
      [new APIStatusError(403, 'Forbidden'), 'auth'],
      [new APIStatusError(400, 'Bad request'), 'invalid_request'],
      [new APIStatusError(500, 'Internal'), 'server'],
      [new APIRequestTooLargeError(413, 'Request exceeds the maximum size.'), 'invalid_request'],
      [new APIEmptyResponseError('empty', { finishReason: 'filtered' }), 'filtered'],
      [new APIEmptyResponseError('empty'), 'unknown'],
      [new ChatProviderError('boom'), 'unknown'],
      [normalizeAPIStatusError(429, 'Too many requests'), 'rate_limit'],
      [normalizeAPIStatusError(400, 'Invalid request'), 'invalid_request'],
      [normalizeAPIStatusError(529, 'Overloaded'), 'server'],
    ];
    expect(cases.map(([error]) => error.details?.['error_kind'])).toEqual(cases.map(([, kind]) => kind));
  });

  it('keeps the provider details that were already present', () => {
    const error = new APIStatusError(429, 'Too many requests', 'req-1', 7_000, 'trace-1');
    expect(error.details).toEqual({
      statusCode: 429,
      requestId: 'req-1',
      retryAfterMs: 7_000,
      traceId: 'trace-1',
      error_kind: 'rate_limit',
    });
  });

  it('reports unknown instead of guessing for an unclassified provider failure', () => {
    expect(providerErrorKind(PROVIDER_API_ERROR_CODE)).toBe('unknown');
    expect(providerErrorKind(PROVIDER_FILTERED_ERROR_CODE)).toBe('filtered');
    expect(new ChatProviderError('boom').details).toEqual({ error_kind: 'unknown' });
  });
});

describe('requestDeliveryProvenance', () => {
  it('leaves a pre-stream HTTP failure unmarked so its existing retry decision stands', () => {
    const unauthorized = new APIStatusError(401, 'unauthorized');
    const rateLimit = new APIStatusError(429, 'slow down');
    expect(requestDeliveryProvenance(unauthorized)).toBeUndefined();
    expect(requestDeliveryProvenance(rateLimit)).toBeUndefined();
    expect(requestDeliveryProvenance(new APIConnectionError('terminated'))).toBeUndefined();
    expect(isRetryableGenerateError(rateLimit)).toBe(true);
    expect(isRetryableGenerateError(new APIConnectionError('terminated'))).toBe(true);
    expect(isRetryableGenerateError(unauthorized)).toBe(false);
  });

  it('retains uncertainty while classifying a no-output connection, timeout, or early EOF as retryable', () => {
    const eof = new ChatProviderError('OpenAI Responses stream ended before a terminal response event.');
    for (const cause of [new APIConnectionError('terminated'), new APITimeoutError('timed out'), eof]) {
      const wrapped = ambiguousRequestDelivery(cause);
      expect(requestDeliveryProvenance(wrapped)).toBe('unknown');
      expect(requestDeliveryProvenance(unwrapErrorCause(wrapped))).toBe('unknown');
      expect(isRetryableGenerateError(wrapped)).toBe(true);
      expect(isRetryableGenerateError(unwrapErrorCause(wrapped))).toBe(true);
      expect(wrapped.message).toBe('The provider request ended without an observed outcome.');
      expect(wrapped.code).toBe(cause.code);
      expect(wrapped.details?.['error_kind']).toBe(cause.details?.['error_kind']);
      expect((unwrapErrorCause(wrapped) as Error).message).toBe(cause.message);
    }
  });

  it('does not equate a parsed failure event with output or tool execution', () => {
    const parsed = attachErrorDetails(new APIStatusError(429, 'slow down', 'req-429', null, 'trace-429'), {
      errorSource: 'provider_event',
    });
    expect(requestDeliveryProvenance(parsed)).toBeUndefined();
    expect(requestDeliveryProvenance(unwrapErrorCause(parsed))).toBeUndefined();
    expect(isRetryableGenerateError(parsed)).toBe(true);
    expect(parsed).toMatchObject({ statusCode: 429, message: 'slow down', requestId: 'req-429', traceId: 'trace-429' });
  });

  it('vetoes both retry paths when execution is confirmed across an error wrapper', () => {
    const cause = new APIConnectionError('provider reported execution');
    const failure = new ChatProviderError('request failed', undefined, { cause });
    noteConfirmedRequestExecution(failure);
    expect(unwrapErrorCause(failure)).toBe(cause);
    for (const error of [failure, unwrapErrorCause(failure)]) {
      expect(requestDeliveryProvenance(error)).toBe('executed');
      expect(isRetryableGenerateError(error)).toBe(false);
      expect(isRetryableRequestInterruption(error)).toBe(false);
    }
  });
});


it('keeps actual observed output non-replayable even when transport delivery is unknown', () => {
  const error = ambiguousRequestDelivery(new APIConnectionError('websocket closed before terminal event (code 1012)'));
  expect(isRetryableGenerateError(error)).toBe(true);
  noteExecutedRequestDelivery(error);
  expect(requestDeliveryProvenance(error)).toBe('unknown');
  expect(isRetryableGenerateError(error)).toBe(false);
  expect(isRetryableGenerateError(unwrapErrorCause(error))).toBe(false);
  expect(isRetryableRequestInterruption(error)).toBe(true);
  attachErrorDetails(error, { retry: false });
  expect(isRetryableRequestInterruption(error)).toBe(false);
});

it.each(['ECONNRESET', 'EPIPE', 'socket hang up', 'unexpected EOF'])('classifies raw %s as a connection interruption', message => {
  const error = classifyBaseApiError(message);
  expect(error.code).toBe('provider.connection_error');
  expect(isRetryableRequestInterruption(error)).toBe(true);
});

it.each([new APIStatusError(503, 'unavailable'), new APIStatusError(429, 'slow down'), new ChatProviderError('decode failed')])('does not discard observed output for a non-network failure: %s', error => {
  noteExecutedRequestDelivery(error);
  expect(isRetryableRequestInterruption(error)).toBe(false);
});

describe('429 fail-fast primitives: retry-after-ms, x-should-retry, and structured quota codes', () => {
  it('parses retry-after-ms ahead of retry-after strictly without masking valid retry-after', () => {
    expect(parseRetryAfterMs(new Headers({ 'retry-after-ms': '1500.6', 'retry-after': '30' }))).toBe(1_501);
    expect(parseRetryAfterMs(new Headers({ 'retry-after-ms': '0.4', 'retry-after': '30' }))).toBe(1);
    expect(parseRetryAfterMs(new Headers({ 'retry-after-ms': '0', 'retry-after': '12' }))).toBe(12_000);
    expect(parseRetryAfterMs(new Headers({ 'retry-after-ms': '0' }))).toBeNull();
    expect(parseRetryAfterMs(new Headers({ 'retry-after-ms': '0oops', 'retry-after': '44083' }))).toBe(44_083_000);
    expect(parseRetryAfterMs(new Headers({ 'retry-after-ms': 'not-a-number', 'retry-after': '12' }))).toBe(12_000);
    expect(parseRetryAfterMs(new Headers({ 'retry-after': '44083oops' }))).toBeNull();
    expect(parseRetryAfterMs(new Headers({ 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }))).toBeNull();
    expect(parseRetryAfterMs({ 'Retry-After': '44083' })).toBe(44_083_000);
    expect(parseRetryAfterMs({})).toBeNull();
  });

  it('honors x-should-retry false and scopes x-should-retry true away from safety and client 4xx errors', () => {
    const deniedHeaders = noteExplicitUpstreamRetryDenial(
      new APIProviderRateLimitError('429 slow down', null, 5_000),
      undefined,
      new Headers({ 'X-Should-Retry': 'false' }),
    );
    expect(isRetryableGenerateError(deniedHeaders)).toBe(false);
    expect(hasExplicitRetryVeto(deniedHeaders)).toBe(true);
    expect(readAttachedErrorDetails(deniedHeaders)).toMatchObject({ upstream_retryable: false, upstream_should_retry: false });

    const deniedRecord = noteExplicitUpstreamRetryDenial(
      new APIStatusError(503, 'maintenance'),
      undefined,
      { 'X-Should-Retry': 'false' },
    );
    expect(isRetryableGenerateError(deniedRecord)).toBe(false);

    const allowedTransient = noteExplicitUpstreamRetryDenial(
      new APIStatusError(425, 'too early'),
      undefined,
      new Headers({ 'x-should-retry': 'true' }),
    );
    expect(isRetryableGenerateError(allowedTransient)).toBe(true);
    expect(isRetryableRequestInterruption(allowedTransient)).toBe(false);

    for (const statusCode of [400, 401, 403, 404, 413, 422]) {
      const clientWithTrue = noteExplicitUpstreamRetryDenial(
        new APIStatusError(statusCode, `client error ${statusCode}`),
        undefined,
        new Headers({ 'x-should-retry': 'true' }),
      );
      expect(isRetryableGenerateError(clientWithTrue)).toBe(false);
      expect(isRetryableBufferedRequestError(clientWithTrue)).toBe(false);
    }

    for (const safetyCode of ['content_filter', 'content_policy_violation']) {
      const safetyWithTrue = noteExplicitUpstreamRetryDenial(
        normalizeAPIStatusError(400, '400 blocked', null, null, null, {
          error: { code: safetyCode, message: 'Policy refusal' },
        }),
        undefined,
        new Headers({ 'x-should-retry': 'true' }),
      );
      expect(isRetryableGenerateError(safetyWithTrue)).toBe(false);
      expect(isRetryableBufferedRequestError(safetyWithTrue)).toBe(false);

      const safetyTypeWithTrue = noteExplicitUpstreamRetryDenial(
        normalizeAPIStatusError(425, '425 blocked', null, null, null, {
          error: { type: safetyCode, message: 'Policy refusal' },
        }),
        undefined,
        new Headers({ 'x-should-retry': 'true' }),
      );
      expect(isRetryableGenerateError(safetyTypeWithTrue)).toBe(false);
      expect(isRetryableBufferedRequestError(safetyTypeWithTrue)).toBe(false);
    }

    const quotaWithTrue = noteExplicitUpstreamRetryDenial(
      new APIProviderQuotaExhaustedError('quota gone'),
      undefined,
      new Headers({ 'x-should-retry': 'true' }),
    );
    expect(isRetryableGenerateError(quotaWithTrue)).toBe(false);

    const overflowWithTrue = noteExplicitUpstreamRetryDenial(
      new APIContextOverflowError(400, 'context length exceeded'),
      undefined,
      new Headers({ 'x-should-retry': 'true' }),
    );
    expect(isRetryableGenerateError(overflowWithTrue)).toBe(false);

    const tooLargeWithTrue = noteExplicitUpstreamRetryDenial(
      new APIRequestTooLargeError(413, 'payload too large'),
      undefined,
      new Headers({ 'x-should-retry': 'true' }),
    );
    expect(isRetryableGenerateError(tooLargeWithTrue)).toBe(false);

    const imageFormatWithTrue = noteExplicitUpstreamRetryDenial(
      new APIStatusError(400, 'invalid image format'),
      undefined,
      new Headers({ 'x-should-retry': 'true' }),
    );
    expect(isRetryableGenerateError(imageFormatWithTrue)).toBe(false);

    const executedWithTrue = noteExplicitUpstreamRetryDenial(
      new APIStatusError(425, 'after output'),
      undefined,
      new Headers({ 'x-should-retry': 'true' }),
    );
    noteExecutedRequestDelivery(executedWithTrue);
    expect(isRetryableGenerateError(executedWithTrue)).toBe(false);
  });

  it.each([
    'insufficient_quota',
    'exceeded_current_quota_error',
    'usage_limit_reached',
    'usage_not_included',
    'credit_balance_exhausted',
    'billing_hard_limit_reached',
    'organization_spend_limit_exceeded',
    'project_spend_limit_exceeded',
    'organization_usage_limit_exceeded',
  ])('classifies structured 429 code %s as APIProviderQuotaExhaustedError without text regexes', (code) => {
    expect(isStructuredQuotaExhaustedCode(code)).toBe(true);
    const byErrorCode = normalizeAPIStatusError(429, '429', 'req-q', 44_083_000, 'trace-q', {
      error: { code, message: 'quota exhausted' },
    });
    expect(byErrorCode).toBeInstanceOf(APIProviderQuotaExhaustedError);
    expect(isRetryableGenerateError(byErrorCode)).toBe(false);
    expect(byErrorCode.details).toMatchObject({ retryAfterMs: 44_083_000, statusCode: 429 });

    const byTopType = normalizeAPIStatusError(429, '429', null, null, null, {
      type: code,
      message: 'quota exhausted',
    });
    expect(byTopType).toBeInstanceOf(APIProviderQuotaExhaustedError);
    expect(isRetryableGenerateError(byTopType)).toBe(false);
  });

  it('keeps natural-language quota wording with rate_limit_error as APIProviderRateLimitError', () => {
    const error = normalizeAPIStatusError(429, '429', null, 44_083_000, null, {
      type: 'error',
      error: {
        type: 'rate_limit_error',
        message: 'Your weekly usage quota has been exhausted.',
      },
    });
    expect(error).toBeInstanceOf(APIProviderRateLimitError);
    expect(error).not.toBeInstanceOf(APIProviderQuotaExhaustedError);
    expect(error.details).toMatchObject({ retryAfterMs: 44_083_000 });
  });
});

describe('isProviderInvalidMediaError', () => {
  it.each([
    'invalid audio data',
    'audio data is invalid',
    'invalid_image_format',
    'could not process the media',
  ])('detects genuine media payload rejection: %s', (message) => {
    expect(isProviderInvalidMediaError(new APIStatusError(400, message))).toBe(true);
  });

  it('detects structured media_type mismatches mentioning media', () => {
    expect(
      isProviderInvalidMediaError(
        new APIStatusError(400, 'media_type mismatch: expected audio/wav but received audio/aac'),
      ),
    ).toBe(true);
  });

  it.each([
    'unsupported content-encoding: dcz',
    'content-encoding zstd is not supported by this upstream',
    'the gzip decoder rejected this request',
    'upstream does not support audio input',
    'audio input is not supported',
    'audio input not supported by this model',
    'the image modality is not enabled for this deployment',
    'model does not support input audio',
    'context length exceeded',
    'too many tokens in the request',
    'maximum context window is 200000 tokens',
    'token limit reached',
  ])('does not misclassify capability/encoding/capacity rejection: %s', (message) => {
    expect(isProviderInvalidMediaError(new APIStatusError(400, message))).toBe(false);
  });

  it('does not misclassify a gateway-wrapped 415 media-type refusal as a media payload error', () => {
    expect(
      isProviderInvalidMediaError(
        new APIStatusError(400, '400 unsupported media type: upstream returned 415 for content-encoding dcz'),
      ),
    ).toBe(false);
  });

  it('ignores non-400 statuses even when the message mentions media', () => {
    expect(isProviderInvalidMediaError(new APIStatusError(500, 'invalid audio data'))).toBe(false);
  });

  it('a genuine media-rejection cause does not override a non-media wrapper in the chain', () => {
    const cause = new APIStatusError(400, 'invalid audio data');
    const wrapper = new APIStatusError(400, 'unsupported content-encoding: dcz');
    (wrapper as { cause?: unknown }).cause = cause;
    expect(isProviderInvalidMediaError(wrapper)).toBe(false);
  });

  it.each([
    'Invalid audio data in input modality: failed to decode',
    'invalid audio data; the modality expects wav bytes',
  ])('media payload rejection mentioning modality without capability negation: %s', (message) => {
    expect(isProviderInvalidMediaError(new APIStatusError(400, message))).toBe(true);
  });

  it.each([
    'the audio modality is not supported for this deployment',
    'audio modalities are not enabled on this model',
    'the image modality is unsupported',
    '415 Unsupported Media Type',
    'upstream returned status code 415',
    'http 415 from gateway',
  ])('capability/status refusal with precise phrasing: %s', (message) => {
    expect(isProviderInvalidMediaError(new APIStatusError(400, message))).toBe(false);
  });

  it('a bare 415 numeric mention without http/status framing is not a non-media veto', () => {
    expect(isProviderInvalidMediaError(new APIStatusError(400, 'invalid audio data: frame 415 corrupt'))).toBe(true);
  });

  it('returns false when nothing in the cause chain is a media rejection', () => {
    const cause = new APIStatusError(400, 'unsupported content-encoding: dcz');
    const wrapper = new APIStatusError(400, 'the request gzip encoding was rejected');
    (wrapper as { cause?: unknown }).cause = cause;
    expect(isProviderInvalidMediaError(wrapper)).toBe(false);
  });
});

describe('identifyPoisonedMediaUrls', () => {
  const media400 = (message: string, body?: Record<string, unknown>): APIStatusError =>
    normalizeAPIStatusError(400, message, null, null, null, body);

  it('attributes nothing when a multi-attachment rejection has neither a structured URL nor a modality', () => {
    const error = media400(
      'Unable to process input: the file or media data is empty, corrupted, or malformed.',
      { error: { code: 'INVALID_MEDIA', message: 'Unable to process input.' } },
    );
    const attribution = identifyPoisonedMediaUrls(error, [
      { urls: ['https://example.test/old.png'], kind: 'image' },
      { urls: ['https://example.test/current.png'], kind: 'image' },
    ]);
    expect(attribution).toEqual({ persistent: [], isolate: [] });
  });

  it('isolates same-modality candidates for a snake_case modality rejection without URLs', () => {
    const error = media400(
      'the attachment has an invalid_audio_format; unable to process it.',
      { error: { code: 'invalid_audio_format', message: 'the attachment has an invalid_audio_format.' } },
    );
    const attribution = identifyPoisonedMediaUrls(error, [
      { urls: ['https://example.test/history-good.png'], kind: 'image' },
      { urls: ['https://example.test/broken.wav'], kind: 'audio' },
    ]);
    expect(attribution).toEqual({ persistent: [], isolate: ['https://example.test/broken.wav'] });
  });

  it('persistently poisons only the attachments pinned by structured URL fields', () => {
    const error = media400(
      'INVALID_MEDIA: failed to decode image.',
      { error: { code: 'INVALID_MEDIA', url: 'https://example.test/corrupt.png' } },
    );
    const attribution = identifyPoisonedMediaUrls(error, [
      { urls: ['https://example.test/good.png'], kind: 'image' },
      { urls: ['https://example.test/corrupt.png'], kind: 'image' },
    ]);
    expect(attribution).toEqual({ persistent: ['https://example.test/corrupt.png'], isolate: [] });
  });

  it('refuses to poison the lone attachment when the rejection modality conflicts with it', () => {
    const error = media400(
      'the attachment has an invalid_audio_format.',
      { error: { code: 'invalid_audio_format', message: 'the attachment has an invalid_audio_format.' } },
    );
    const attribution = identifyPoisonedMediaUrls(error, [
      { urls: ['https://example.test/only.png'], kind: 'image' },
    ]);
    expect(attribution).toEqual({ persistent: [], isolate: [] });
  });

  it('persistently poisons the lone attachment when the modality does not conflict', () => {
    const error = media400(
      'Unable to process input: the file or media data is empty, corrupted, or malformed.',
      { error: { code: 'INVALID_MEDIA', message: 'Unable to process input.' } },
    );
    const attribution = identifyPoisonedMediaUrls(error, [
      { urls: ['https://example.test/only.png'], kind: 'image' },
    ]);
    expect(attribution).toEqual({ persistent: ['https://example.test/only.png'], isolate: [] });
  });

  it('returns empty attribution for a non-media rejection even when attachments exist', () => {
    const error = media400('unsupported content-encoding: dcz');
    const attribution = identifyPoisonedMediaUrls(error, [
      { urls: ['https://example.test/only.png'], kind: 'image' },
    ]);
    expect(attribution).toEqual({ persistent: [], isolate: [] });
  });

  it('does not treat a bare generic media word as a modality', () => {
    const error = media400(
      'the media data is corrupted and cannot be decoded.',
      { error: { code: 'INVALID_MEDIA', message: 'the media data is corrupted.' } },
    );
    const attribution = identifyPoisonedMediaUrls(error, [
      { urls: ['https://example.test/a.png'], kind: 'image' },
      { urls: ['https://example.test/b.png'], kind: 'image' },
    ]);
    expect(attribution).toEqual({ persistent: [], isolate: [] });
  });

  it('isolates the lone audio attachment for an unsupported format rejection without corrupting later turns', () => {
    const error = media400(
      'Unsupported audio format',
      { error: { code: 'INVALID_ARGUMENT', message: 'Unsupported audio format' } },
    );
    const attribution = identifyPoisonedMediaUrls(error, [
      { urls: ['https://example.test/clip.ogg'], kind: 'audio' },
    ]);
    expect(attribution).toEqual({ persistent: [], isolate: ['https://example.test/clip.ogg'] });
  });

  it('isolates the lone audio attachment when generic processing failure wording accompanies an unsupported format rejection', () => {
    const error = media400(
      'Unable to process audio: unsupported audio format',
      { error: { code: 'INVALID_ARGUMENT', message: 'Unable to process audio: unsupported audio format' } },
    );
    const attribution = identifyPoisonedMediaUrls(error, [
      { urls: ['https://example.test/clip.ogg'], kind: 'audio' },
    ]);
    expect(attribution).toEqual({ persistent: [], isolate: ['https://example.test/clip.ogg'] });
  });

  it('isolates rather than poisons the lone attachment when generic processing failure wording carries only modality evidence', () => {
    const error = media400(
      'Could not process audio',
      { error: { code: 'INVALID_MEDIA', message: 'Could not process audio' } },
    );
    const attribution = identifyPoisonedMediaUrls(error, [
      { urls: ['https://example.test/clip.ogg'], kind: 'audio' },
    ]);
    expect(attribution).toEqual({ persistent: [], isolate: ['https://example.test/clip.ogg'] });
  });

  it.each([
    'Invalid audio format: audio_url must be non-empty',
    'Unable to process audio: malformed request',
    'Unable to process audio: session expired',
    'Unable to process audio: corrupt request headers',
    'Invalid audio format: model no longer available',
    'Audio file is invalid for this model: unsupported audio format.',
  ])('only isolates ambiguous request failures: %s', (message) => {
    const error = media400(message, { error: { code: 'invalid_audio_format', message } });
    expect(identifyPoisonedMediaUrls(error, [{ kind: 'audio', urls: ['a'] }])).toEqual({ persistent: [], isolate: ['a'] });
  });

  it.each([
    'Invalid audio format: audio_url must be non-empty',
    'Unable to process audio: malformed request',
    'Audio file is invalid for this model: unsupported audio format.',
    'Invalid audio data: this model only accepts MP3.',
    'This model does not support audio input.',
    'Invalid audio format: WAV is not supported by this model.',
    'Invalid audio data: this model does not support WAV.',
    'Invalid audio format: audio_url must be a string.',
    'media_type mismatch: expected audio/wav but received audio/aac',
  ])('isolates only the named URL on incompatible requests: %s', (message) => {
    const error = media400(message, { error: { code: 'invalid_audio_format', message, audio_url: 'b' } });
    const b = { kind: 'audio', urls: ['b'] } as const;
    expect(identifyPoisonedMediaUrls(error, [b])).toEqual({ persistent: [], isolate: ['b'] });
    expect(identifyPoisonedMediaUrls(error, [{ kind: 'audio', urls: ['a'] }, b])).toEqual({ persistent: [], isolate: ['b'] });
  });

  it.each(['failed to decode audio', 'audio data is corrupted', 'audio_url has expired', 'invalid audio data'])('keeps explicit media evidence: %s', (message) => {
    const error = media400(message, { error: { code: 'INVALID_MEDIA', message } });
    expect(identifyPoisonedMediaUrls(error, [{ kind: 'audio', urls: ['a'] }])).toEqual({ persistent: ['a'], isolate: [] });
    const named = media400(message, { error: { code: 'invalid_audio_format', message, audio_url: 'b' } });
    expect(identifyPoisonedMediaUrls(named, [{ kind: 'audio', urls: ['a'] }, { kind: 'audio', urls: ['b'] }]))
      .toEqual({ persistent: ['b'], isolate: [] });
  });

  it('persistently poisons the lone attachment on explicit expiry evidence', () => {
    const error = media400(
      'INVALID_MEDIA: the audio file reference has expired and cannot be retrieved.',
      { error: { code: 'INVALID_MEDIA', message: 'the audio file reference has expired and cannot be retrieved.' } },
    );
    const attribution = identifyPoisonedMediaUrls(error, [
      { urls: ['https://example.test/clip.ogg'], kind: 'audio' },
    ]);
    expect(attribution).toEqual({ persistent: ['https://example.test/clip.ogg'], isolate: [] });
  });

  it('does not poison the lone attachment when a structured URL points elsewhere', () => {
    const error = media400(
      'INVALID_MEDIA: failed to decode image.',
      { error: { code: 'INVALID_MEDIA', url: 'https://example.test/other.png' } },
    );
    const attribution = identifyPoisonedMediaUrls(error, [
      { urls: ['https://example.test/only.png'], kind: 'image' },
    ]);
    expect(attribution).toEqual({ persistent: [], isolate: [] });
  });

  it('persistently poisons the lone attachment pinned by its own structured URL', () => {
    const error = media400(
      'INVALID_MEDIA: failed to decode image.',
      { error: { code: 'INVALID_MEDIA', url: 'https://example.test/only.png' } },
    );
    const attribution = identifyPoisonedMediaUrls(error, [
      { urls: ['https://example.test/only.png'], kind: 'image' },
    ]);
    expect(attribution).toEqual({ persistent: ['https://example.test/only.png'], isolate: [] });
  });
});
