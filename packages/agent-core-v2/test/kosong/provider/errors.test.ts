import {
  APIConnectionError as AnthropicConnectionError,
  APIConnectionTimeoutError as AnthropicTimeoutError,
  APIError as AnthropicAPIError,
} from '@anthropic-ai/sdk';
import { Stream as AnthropicStream } from '@anthropic-ai/sdk/core/streaming';
import { ApiError as GoogleApiError } from '@google/genai';
import {
  APIConnectionError as OpenAIConnectionError,
  APIConnectionTimeoutError as OpenAITimeoutError,
  APIError as OpenAIAPIError,
  OpenAIError,
} from 'openai';
import { Stream as OpenAIStream } from 'openai/core/streaming';
import { describe, expect, it } from 'vitest';

import { unwrapErrorCause } from '#/_base/errors/errors';
import { toErrorDisplayMessage } from '#/_base/errors/errorMessage';
import { fromErrorPayload, toErrorPayload } from '#/_base/errors/serialize';
import { attachErrorDetails } from '#/errors';

import { permitsFailureContinuation, requiresNewMessageContinuation } from '#/features/externalHooks/internal/failureRecovery';
import {
  APIConnectionError,
  APIContextOverflowError,
  APIProviderOverloadedError,
  APIProviderQuotaExhaustedError,
  APIProviderRateLimitError,
  APIRequestTooLargeError,
  APIStatusError,
  APITimeoutError,
  ChatProviderError,
  ambiguousRequestDelivery,
  createAbortError,
  extractNetworkErrorDetails,
  hasExplicitRetryVeto,
  requestDeliveryProvenance,
  isRetryableGenerateError,
  isRetryableRequestInterruption,
  isRetryableBufferedRequestError,
  isRetryableUncommittedStreamOverloadError,
  markProviderEventError,
  markProviderHttpError,
  networkErrorLogFields,
  normalizeAPIStatusError,
  noteExecutedRequestDelivery,
  noteExplicitUpstreamRetryDenial,
  sameRequestRetryProhibition,
} from '#/kosong/contract/errors';
import { safeProviderFailureDetails, safeResponsesTransportDiagnostics } from '#/kosong/contract/streamDiagnostics';
import type { ProtocolAdapterConfig } from '#/kosong/protocol/protocol';
import { traitConvertError, type TraitContext } from '#/kosong/protocol/protocolTrait';
import { convertAnthropicError } from '#/kosong/provider/bases/anthropic/anthropic';
import { convertGoogleGenAIError } from '#/kosong/provider/bases/google-genai/google-genai';
import { convertOpenAIError } from '#/kosong/provider/bases/openai/openai-common';
import { OpenAIResponsesStreamedMessage } from '#/kosong/provider/bases/openai/openai-responses';
import { composeOpenAIChatHooks } from '#/kosong/provider/bases/openai/openaiHooks';
import { generate } from '#/kosong/contract/generate';
import { guardRequestDelivery } from '#/kosong/provider/bases/request-delivery';
import { ResponsesWebSocketError } from '#/kosong/provider/bases/openai/responses-websocket';
import { kimiAnthropicTrait, kimiOpenAITrait } from '#/kosong/provider/providers/kimi/kimi.contrib';
import { classifyKimiQuotaError } from '#/kosong/provider/providers/kimi/kimi-errors';

const APIUserAbortError = class extends Error {};

function expectStandardAbort(run: () => unknown): void {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(DOMException);
  expect((thrown as DOMException).name).toBe('AbortError');
}

describe('convertOpenAIError abort guard', () => {
  it('throws the standard abort DOMException for the standard abort shape', () => {
    expectStandardAbort(() => convertOpenAIError(createAbortError()));
  });

  it('throws for a bare Error named AbortError', () => {
    const bare = new Error('aborted');
    bare.name = 'AbortError';
    expectStandardAbort(() => convertOpenAIError(bare));
  });

  it('throws for an SDK APIUserAbortError', () => {
    expectStandardAbort(() => convertOpenAIError(new APIUserAbortError('user aborted')));
  });

  it('never classifies an abort as retryable', () => {
    expect(isRetryableGenerateError(createAbortError())).toBe(false);
  });
});

describe('convertAnthropicError abort guard', () => {
  it('throws the standard abort DOMException for abort shapes', () => {
    expectStandardAbort(() => convertAnthropicError(createAbortError()));
    expectStandardAbort(() => convertAnthropicError(new APIUserAbortError('user aborted')));
  });
});

describe('SDK stream error metadata', () => {
  it.each(['openai', 'anthropic'] as const)(
    'retains whitelisted %s HTTP 200 SSE error identifiers through serialization',
    async (protocol) => {
      const message = 'failed to stream request: empty response detected';
      const body = {
        error: { type: 'internal_server_error', code: 'stream_failed', message, request_id: 'body-request' },
        request_id: 'body-request',
      };
      const response = new Response(`event: error\ndata: ${JSON.stringify(body)}\n\n`, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'x-request-id': 'header-request',
          'request-id': 'header-request',
          'x-trace-id': 'header-trace',
          authorization: 'Bearer fixture-secret',
        },
      });
      const controller = new AbortController();
      const stream = protocol === 'openai'
        ? OpenAIStream.fromSSEResponse(response, controller)
        : AnthropicStream.fromSSEResponse(response, controller);
      let source: unknown;
      try {
        await consume(stream);
      } catch (error) {
        source = error;
      }
      expect(source).toBeInstanceOf(protocol === 'openai' ? OpenAIAPIError : AnthropicAPIError);
      const converted = protocol === 'openai' ? convertOpenAIError(source) : convertAnthropicError(source);
      const expectedMessage = protocol === 'openai' ? `Error: ${message}` : `Anthropic error: ${JSON.stringify(body)}`;
      expect(converted).toMatchObject({ name: 'ChatProviderError', code: 'provider.api_error', message: expectedMessage });
      expect(converted.details).toEqual({
        errorSource: 'provider_stream', upstreamErrorType: 'internal_server_error', upstreamErrorCode: 'stream_failed',
        requestId: 'header-request', traceId: 'header-trace', error_kind: 'unknown',
        upstreamDetails: { request_id: 'body-request' },
      });
      expect(isRetryableGenerateError(converted)).toBe(true);
      expect(convertOpenAIError(converted)).toBe(converted);
      expect(convertAnthropicError(converted)).toBe(converted);
      const payload = toErrorPayload(converted);
      expect(payload.message).toBe(expectedMessage);
      expect(payload.details).toEqual({ ...converted.details, errorSource: protocol === 'openai' ? 'provider_event' : 'provider_stream' });
      expect(fromErrorPayload(payload).details).toEqual(payload.details);
      expect(payload.cause).toBeUndefined();
      expect(JSON.stringify(payload.details)).not.toContain('fixture-secret');
      expect(payload.details).not.toHaveProperty('statusCode');
      expect(payload.details).not.toHaveProperty('headers');
      expect(payload.details).not.toHaveProperty('body');
    },
  );

  it('classifies type-only Anthropic SSE overloaded_error, rate_limit_error, service_unavailable, and api_error as retryable uncommitted stream overloads while rejecting vetoes, 4xx, and non-transient codes', async () => {
    for (const type of ['overloaded_error', 'rate_limit_error', 'service_unavailable', 'api_error'] as const) {
      const sse = `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type, message: `${type} mid-stream` } })}\n\n`;
      const response = new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
      const stream = AnthropicStream.fromSSEResponse(response, new AbortController());
      let source: unknown;
      try {
        await consume(stream);
      } catch (error) {
        source = error;
      }
      const converted = convertAnthropicError(source);
      expect(isRetryableUncommittedStreamOverloadError(converted)).toBe(true);
    }
    const codedApiError = markProviderEventError(new ChatProviderError('upstream api error'), 'api_error');
    expect(isRetryableUncommittedStreamOverloadError(codedApiError)).toBe(true);

    const retryableFalse = convertAnthropicError(new AnthropicAPIError(undefined, {
      type: 'error',
      error: { type: 'api_error', message: 'unknown error', retryable: false },
    }, undefined, new Headers(), 'api_error'));
    expect(isRetryableUncommittedStreamOverloadError(retryableFalse)).toBe(false);

    const localVeto = attachErrorDetails(markProviderEventError(new ChatProviderError('vetoed'), 'api_error'), { retry: false });
    expect(isRetryableUncommittedStreamOverloadError(localVeto)).toBe(false);

    const client400 = attachErrorDetails(new APIStatusError(400, 'bad request', 'req-400'), {
      errorSource: 'provider_event',
      upstreamErrorType: 'api_error',
    });
    expect(isRetryableUncommittedStreamOverloadError(client400)).toBe(false);

    for (const payload of [
      { type: 'error', error: { type: 'api_error', status: 400, message: 'invalid prompt payload' } },
      { type: 'error', error: { type: 'api_error', retry: false, message: 'explicit retry denial' } },
      { type: 'error', error: { type: 'api_error', retryable: false, message: 'explicit retryable denial' } },
    ]) {
      const sse = `event: error\ndata: ${JSON.stringify(payload)}\n\n`;
      const response = new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
      const stream = AnthropicStream.fromSSEResponse(response, new AbortController());
      let source: unknown;
      try {
        await consume(stream);
      } catch (error) {
        source = error;
      }
      const converted = convertAnthropicError(source);
      expect(isRetryableUncommittedStreamOverloadError(converted)).toBe(false);
      expect(isRetryableGenerateError(converted)).toBe(false);
    }

    const nonTransientCode = convertAnthropicError(new AnthropicAPIError(undefined, {
      type: 'error',
      error: { type: 'api_error', code: 'stream_failed', message: 'custom failure' },
    }, undefined, new Headers(), 'api_error'));
    expect(isRetryableUncommittedStreamOverloadError(nonTransientCode)).toBe(false);

    const unnamed429 = attachErrorDetails(new APIStatusError(429, 'slow down', 'req-429'), {
      errorSource: 'provider_event',
    });
    expect(isRetryableUncommittedStreamOverloadError(unnamed429)).toBe(false);
  });

  it('uses an envelope request ID when no response header ID is available', () => {
    const source = new AnthropicAPIError(undefined, {
      request_id: 'body-request',
      error: { type: 'internal_server_error', message: 'stream failed' },
    }, undefined, new Headers());
    expect(convertAnthropicError(source).details).toMatchObject({ requestId: 'body-request', upstreamErrorType: 'internal_server_error' });
  });

  it('omits invalid, oversized and credential-shaped metadata identifiers while retaining non-secret oversized fields in upstreamDetails', () => {
    const source = new OpenAIAPIError(undefined, {
      type: 'Authorization: Bearer fixture-secret', code: 'x'.repeat(201), message: 'stream failed',
      api_key: 'fixture-secret',
    }, 'stream failed', new Headers({ 'x-request-id': 'sk-fixture-secret-123', 'x-trace-id': 'invalid\ttrace' }));
    expect(convertOpenAIError(source).details).toEqual({
      errorSource: 'provider_stream', upstreamErrorType: null, upstreamErrorCode: null,
      requestId: null, traceId: null, error_kind: 'unknown',
      upstreamDetails: { code: 'x'.repeat(201) },
    });
  });

  it('retains error.error.error.message in upstreamDetails when SDK SSE error.message is only a generic transport error', () => {
    const specificNestedMessage = 'Upstream worker stream aborted: backend connection reset by peer.';
    const anthropicSource = new AnthropicAPIError(
      undefined,
      {
        type: 'error',
        error: {
          type: 'api_error',
          code: 'upstream_stream_reset',
          message: specificNestedMessage,
        },
      },
      'generic transport error',
      new Headers(),
    );
    Object.defineProperty(anthropicSource, 'message', {
      value: 'generic transport error',
      configurable: true,
    });
    const convertedAnthropic = convertAnthropicError(anthropicSource);
    expect(convertedAnthropic.message).toBe('Anthropic error: generic transport error');
    expect(toErrorPayload(convertedAnthropic).details).toMatchObject({
      errorSource: 'provider_stream',
      upstreamErrorType: 'api_error',
      upstreamErrorCode: 'upstream_stream_reset',
      upstreamDetails: {
        message: specificNestedMessage,
      },
    });

    const openaiSource = new OpenAIAPIError(
      undefined,
      {
        error: {
          type: 'server_error',
          code: 'upstream_stream_reset',
          message: specificNestedMessage,
        },
      },
      'generic transport error',
      new Headers(),
    );
    Object.defineProperty(openaiSource, 'message', {
      value: 'generic transport error',
      configurable: true,
    });
    const convertedOpenai = convertOpenAIError(openaiSource);
    expect(convertedOpenai.message).toBe('Error: generic transport error');
    expect(toErrorPayload(convertedOpenai).details).toMatchObject({
      errorSource: 'provider_event',
      upstreamErrorType: 'server_error',
      upstreamErrorCode: 'upstream_stream_reset',
      upstreamDetails: {
        message: specificNestedMessage,
      },
    });
  });

  describe('explicit upstream retry veto consumption', () => {
    const gateway502 = (body: Record<string, unknown>, headers: Record<string, string>): OpenAIAPIError =>
      new OpenAIAPIError(502, body, '502 Bad Gateway', new Headers(headers));

    it('vetoes retry on error.retryable:false alone', () => {
      const converted = convertOpenAIError(gateway502(
        { error: { code: 'origin_delivery_unknown', message: 'origin lost the request', retryable: false } },
        {},
      ));
      expect(hasExplicitRetryVeto(converted)).toBe(true);
      expect(isRetryableGenerateError(converted)).toBe(false);
    });

    it('vetoes retry on the x-should-retry:false header alone', () => {
      const converted = convertOpenAIError(gateway502(
        { error: { code: 'origin_delivery_unknown', message: 'origin lost the request' } },
        { 'x-should-retry': 'false' },
      ));
      expect(hasExplicitRetryVeto(converted)).toBe(true);
      expect(isRetryableGenerateError(converted)).toBe(false);
    });

    it('vetoes retry when body and header agree', () => {
      const converted = convertOpenAIError(gateway502(
        { error: { code: 'origin_delivery_unknown', message: 'origin lost the request', retryable: false } },
        { 'x-should-retry': 'false' },
      ));
      expect(hasExplicitRetryVeto(converted)).toBe(true);
      expect(isRetryableGenerateError(converted)).toBe(false);
    });

    it('keeps a bare 502 without directives retryable', () => {
      const converted = convertOpenAIError(gateway502(
        { error: { code: 'origin_delivery_unknown', message: 'origin lost the request' } },
        {},
      ));
      expect(hasExplicitRetryVeto(converted)).toBe(false);
      expect(isRetryableGenerateError(converted)).toBe(true);
    });
  });
});

describe('non-abort classification still works', () => {
  it('passes ChatProviderError through unchanged', () => {
    const original = new ChatProviderError('wire issue');
    expect(convertOpenAIError(original)).toBe(original);
    expect(convertAnthropicError(original)).not.toBeUndefined();
  });

  it('classifies generic errors and keeps status errors retryable', () => {
    const timeout = convertOpenAIError(new Error('request timed out'));
    expect(isRetryableGenerateError(timeout)).toBe(true);

    const status = new APIStatusError(500, 'server error');
    expect(convertOpenAIError(status)).toBe(status);
    expect(isRetryableGenerateError(status)).toBe(true);
  });

  it('includes the provider body message on a 400', () => {
    const err = new OpenAIAPIError(
      400,
      { message: 'content_filter: the request was rejected', type: 'invalid_request_error' },
      'Bad Request',
      new Headers(),
    );
    const result = convertOpenAIError(err);
    expect(result).toBeInstanceOf(APIStatusError);
    expect((result as APIStatusError).statusCode).toBe(400);
    expect(result.message).toContain('content_filter: the request was rejected');
    expect(isRetryableGenerateError(result)).toBe(false);
  });

  it('keeps a body-less 400 as the SDK status message', () => {
    const err = new OpenAIAPIError(400, undefined, 'Bad Request', new Headers());
    const result = convertOpenAIError(err);
    expect(result).toBeInstanceOf(APIStatusError);
    expect(result.message).toBe('400 Bad Request');
    expect(isRetryableGenerateError(result)).toBe(false);
  });

  it('classifies a body-less 520 as a retryable status error', () => {
    const err = new OpenAIAPIError(520, undefined, undefined, new Headers());
    const result = convertOpenAIError(err);
    expect(result).toBeInstanceOf(APIStatusError);
    expect(result).toMatchObject({
      name: 'APIStatusError',
      code: 'provider.api_error',
      statusCode: 520,
      message: '520 status code (no body)',
    });
    expect(isRetryableGenerateError(result)).toBe(true);
  });

  it('bounds an 800-char body already inlined by the OpenAI SDK message', () => {
    const detail = `provider-rejected-${'x'.repeat(800)}`;
    const err = new OpenAIAPIError(
      400,
      { message: detail, type: 'invalid_request_error' },
      'Bad Request',
      new Headers(),
    );
    const result = convertOpenAIError(err);
    expect(result).toBeInstanceOf(APIStatusError);
    expect(result.message.length).toBeLessThanOrEqual(700);
    expect((result.message.match(/provider-rejected-/g) ?? []).length).toBe(1);
    expect(isRetryableGenerateError(result)).toBe(false);
  });

  it('redacts api_key and Authorization from an OpenAI 400 body', () => {
    const err = new OpenAIAPIError(
      400,
      {
        api_key: 'sk-live-SECRETVALUE',
        Authorization: 'Bearer super-secret-token',
        stack: 'internal stack',
      },
      'Bad Request',
      new Headers(),
    );
    const result = convertOpenAIError(err);
    expect(result).toBeInstanceOf(APIStatusError);
    expect(result.message).toContain('[REDACTED]');
    expect(result.message).not.toContain('sk-live-SECRETVALUE');
    expect(result.message).not.toContain('super-secret-token');
    expect(result.message.length).toBeLessThanOrEqual(700);
  });

  it('bounds an 800-char body already inlined by the Anthropic SDK message', () => {
    const detail = `provider-rejected-${'x'.repeat(800)}`;
    const err = AnthropicAPIError.generate(
      400,
      { type: 'error', error: { type: 'invalid_request_error', message: detail } },
      'Bad Request',
      new Headers(),
    );
    const result = convertAnthropicError(err);
    expect(result).toBeInstanceOf(APIStatusError);
    expect(result.message.length).toBeLessThanOrEqual(700);
    expect((result.message.match(/provider-rejected-/g) ?? []).length).toBe(1);
    expect(isRetryableGenerateError(result)).toBe(false);
  });

  it('redacts api_key and Authorization from an Anthropic 400 body', () => {
    const err = AnthropicAPIError.generate(
      400,
      {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          api_key: 'sk-live-SECRETVALUE',
          Authorization: 'Bearer super-secret-token',
          stack: 'internal stack',
        },
      },
      'Bad Request',
      new Headers(),
    );
    const result = convertAnthropicError(err);
    expect(result).toBeInstanceOf(APIStatusError);
    expect(result.message).toContain('[REDACTED]');
    expect(result.message).not.toContain('sk-live-SECRETVALUE');
    expect(result.message).not.toContain('super-secret-token');
    expect(result.message.length).toBeLessThanOrEqual(700);
  });

  it('redacts labeled plaintext secrets inlined in the OpenAI SDK message', () => {
    const labeled = 'api_key=AIza-PLAINSECRET123 token: plainsecret123 Authorization: Basic plainsecret123';
    const err = new OpenAIAPIError(400, { message: labeled }, 'Bad Request', new Headers());
    const result = convertOpenAIError(err);
    expect(result.message).toContain('[REDACTED]');
    expect(result.message).not.toContain('AIza-PLAINSECRET123');
    expect(result.message).not.toContain('plainsecret123');
  });

  it('does not re-append a pretty-printed JSON body already present in the OpenAI message', () => {
    const payload = { api_key: 'sk-live-SECRETVALUE', stack: 'internal stack' };
    const pretty = JSON.stringify(payload, null, 2);
    const err = new OpenAIAPIError(400, payload, pretty, new Headers());
    const result = convertOpenAIError(err);
    expect(result.message).not.toContain('sk-live-SECRETVALUE');
    expect(result.message).toContain('internal stack');
    expect((result.message.match(/\[REDACTED\]/g) ?? []).length).toBe(1);
    expect(result.message).not.toContain(' — ');
  });

  it('keeps a status-less Messages api_error retryable and a status-less invalid_request permanent', () => {
    const retryable = convertAnthropicError(new AnthropicAPIError(undefined, {
      type: 'error',
      error: { type: 'api_error', message: 'upstream reset' },
    }, undefined, new Headers(), 'api_error'));
    expect(retryable).toMatchObject({ name: 'ChatProviderError', code: 'provider.api_error' });
    expect(isRetryableGenerateError(retryable)).toBe(true);

    const permanent = convertAnthropicError(new AnthropicAPIError(undefined, {
      type: 'error',
      error: { type: 'invalid_request_error', message: 'Invalid signature in thinking block' },
    }, undefined, new Headers(), 'invalid_request_error'));
    expect(permanent).toBeInstanceOf(APIStatusError);
    expect(permanent).toMatchObject({ statusCode: 400 });
    expect(isRetryableGenerateError(permanent)).toBe(false);
  });

  it('keeps an explicit upstream retryable false without writing retry false', () => {
    const denied = convertAnthropicError(new AnthropicAPIError(undefined, {
      type: 'error',
      error: { type: 'api_error', code: 'antigravity_missing_terminal', message: 'Upstream completed without a usable answer.', retryable: false },
    }, undefined, new Headers(), 'api_error'));
    expect(denied.details).toMatchObject({
      upstream_retryable: false,
      upstreamErrorCode: 'antigravity_missing_terminal',
      upstreamErrorType: 'api_error',
    });
    expect(denied.details).not.toHaveProperty('retry');
    expect(isRetryableGenerateError(denied)).toBe(false);
    expect(sameRequestRetryProhibition(toErrorPayload(denied).details)).toBe('upstream');
    expect(fromErrorPayload(toErrorPayload(denied)).details).toMatchObject({ upstream_retryable: false });
  });

  it.each([true, 'false', 0, null, undefined])('ignores upstream retryable %j and does not clear a local veto', (retryable) => {
    const body = { type: 'error', error: { type: 'api_error', code: 'antigravity_missing_terminal', message: 'again', retryable } };
    const converted = convertAnthropicError(new AnthropicAPIError(undefined, body, undefined, new Headers(), 'api_error'));
    expect(converted.details).not.toHaveProperty('upstream_retryable');
    expect(isRetryableGenerateError(converted)).toBe(true);
    const local = markProviderEventError(new ChatProviderError('terminal'), 'gateway_stream_terminal_error');
    noteExplicitUpstreamRetryDenial(local, body);
    expect(isRetryableGenerateError(local)).toBe(false);
    expect(sameRequestRetryProhibition(toErrorPayload(local).details)).toBe('stream_terminal');
    expect(toErrorPayload(local).details).not.toHaveProperty('retry');
    expect(hasExplicitRetryVeto(local)).toBe(true);
  });

  it('permits a new message for the recorded Messages gateway terminal details', () => {
    const recorded = new ChatProviderError(
      'Anthropic error: {"error":{"code":"gateway_stream_terminal_error","message":"Upstream stream ended before a terminal event","status":502,"type":"upstream_error"},"type":"error"}',
      undefined,
      { details: {
        errorSource: 'provider_event',
        upstreamErrorType: 'upstream_error',
        upstreamErrorCode: 'gateway_stream_terminal_error',
        requestId: null,
        traceId: null,
        retry: false,
      } },
    );
    const payload = toErrorPayload(recorded);
    expect(payload.details).toMatchObject({ error_kind: 'unknown', errorSource: 'provider_event', retry: false });
    expect(payload.details).not.toHaveProperty('statusCode');
    expect(sameRequestRetryProhibition(payload.details)).toBe('stream_terminal');
    expect(permitsFailureContinuation(payload)).toBe(true);
    expect(isRetryableGenerateError(recorded)).toBe(false);
  });

  it('keeps an HTTP body that names gateway_stream_terminal_error continuable and does not resend it', () => {
    const body = {
      type: 'error',
      error: {
        code: 'gateway_stream_terminal_error',
        message: 'Upstream stream ended before a terminal event',
        status: 502,
        type: 'upstream_error',
      },
    };
    const anthropic = convertAnthropicError(new AnthropicAPIError(502, body, 'Bad Gateway', new Headers()));
    const responses = convertOpenAIError(new OpenAIAPIError(502, body.error, 'Bad Gateway', new Headers()));
    for (const converted of [anthropic, responses]) {
      const payload = toErrorPayload(converted);
      expect(payload).toMatchObject({
        code: 'provider.api_error',
        details: { errorSource: 'provider_http', upstreamErrorCode: 'gateway_stream_terminal_error', statusCode: 502 },
      });
      expect(sameRequestRetryProhibition(payload.details)).toBe('stream_terminal');
      expect(isRetryableGenerateError(converted)).toBe(false);
      expect(permitsFailureContinuation(payload)).toBe(true);
    }
    const permanent = markProviderHttpError(new APIStatusError(502, 'closed'), 'antigravity_upstream_terminal_error');
    expect(sameRequestRetryProhibition(toErrorPayload(permanent).details)).toBe('local');
    expect(permitsFailureContinuation(toErrorPayload(permanent))).toBe(false);
    const ordinary = convertAnthropicError(new AnthropicAPIError(502, {
      type: 'error', error: { type: 'api_error', message: 'temporary' },
    }, 'Bad Gateway', new Headers(), 'api_error'));
    expect(isRetryableGenerateError(ordinary)).toBe(true);
    expect(sameRequestRetryProhibition(toErrorPayload(ordinary).details)).toBeUndefined();
    const executed = markProviderHttpError(new APIStatusError(502, 'closed'), 'gateway_stream_terminal_error');
    attachErrorDetails(executed, { execution: 'executed' });
    expect(sameRequestRetryProhibition(toErrorPayload(executed).details)).toBe('local');
  });

  it('treats Sub2API antigravity_malformed_response as stream_terminal across provider_stream, provider_event, and HTTP 502 while blocking nested permanent faults', () => {
    const body = {
      type: 'error',
      error: {
        type: 'api_error',
        code: 'antigravity_malformed_response',
        message: 'The upstream returned a malformed response.',
        retryable: false,
      },
    };
    const sdkStream = convertAnthropicError(new AnthropicAPIError(undefined, body, undefined, new Headers(), 'api_error'));
    const sseEvent = markProviderEventError(
      convertAnthropicError(new AnthropicAPIError(undefined, body, undefined, new Headers(), 'api_error')),
      'antigravity_malformed_response',
    );
    const http502 = convertAnthropicError(new AnthropicAPIError(502, body, 'Bad Gateway', new Headers()));

    for (const [converted, expectedSource] of [
      [sdkStream, 'provider_stream'],
      [sseEvent, 'provider_event'],
      [http502, 'provider_http'],
    ] as const) {
      const payload = toErrorPayload(converted);
      expect(payload.details).toMatchObject({
        errorSource: expectedSource,
        upstreamErrorCode: 'antigravity_malformed_response',
        upstreamErrorType: 'api_error',
        upstream_retryable: false,
      });
      expect(hasExplicitRetryVeto(converted)).toBe(true);
      expect(isRetryableGenerateError(converted)).toBe(false);
      expect(sameRequestRetryProhibition(payload.details)).toBe('stream_terminal');
      expect(permitsFailureContinuation(payload)).toBe(true);
      expect(requiresNewMessageContinuation(payload)).toBe(true);
    }

    for (const adverseDetails of [
      { errorSource: 'provider_event', upstreamErrorCode: 'antigravity_malformed_response', upstreamDetails: { upstream_code: 'insufficient_quota' } },
      { errorSource: 'provider_event', upstreamErrorCode: 'antigravity_malformed_response', upstream_code: 'benign_outer', upstreamDetails: { error: { upstream_code: 'antigravity_safety' } } },
      { errorSource: 'provider_http', upstreamErrorCode: 'antigravity_malformed_response', statusCode: 502, upstreamStatus: 403 },
      { errorSource: 'provider_http', upstreamErrorCode: 'antigravity_malformed_response', statusCode: 502, upstreamDetails: { status: 403 } },
      { errorSource: 'provider_event', upstreamErrorCode: 'antigravity_malformed_response', execution: 'executed' },
      { errorSource: 'provider_event', upstreamErrorCode: 'antigravity_malformed_response', retry: false },
      { errorSource: 'provider_event', upstreamErrorCode: 'antigravity_upstream_terminal_error' },
      { errorSource: 'provider_event', upstreamErrorCode: 'antigravity_malformed_response', upstreamErrorType: 'permission_error' },
    ]) {
      const error = new ChatProviderError('The upstream returned a malformed response.', undefined, { details: adverseDetails });
      const payload = toErrorPayload(error);
      expect(permitsFailureContinuation(payload)).toBe(false);
    }

    const wrappedCauseFault = new ChatProviderError('outer wrapper', undefined, {
      details: { errorSource: 'provider_http', upstreamErrorCode: 'antigravity_malformed_response', statusCode: 502 },
      cause: new ChatProviderError('inner fault', undefined, {
        details: { upstreamDetails: { error: { upstream_code: 'insufficient_quota' } } },
      }),
    });
    expect(permitsFailureContinuation(toErrorPayload(wrappedCauseFault))).toBe(false);

    const codelessLookalike = convertAnthropicError(new AnthropicAPIError(undefined, {
      type: 'error',
      error: {
        type: 'api_error',
        message: 'antigravity_malformed_response: The upstream returned a malformed response.',
      },
    }, undefined, new Headers(), 'api_error'));
    const lookalikePayload = toErrorPayload(codelessLookalike);
    expect(sameRequestRetryProhibition(lookalikePayload.details)).toBeUndefined();
    expect(requiresNewMessageContinuation(lookalikePayload)).toBe(false);

    const flatHttp502 = convertAnthropicError(new AnthropicAPIError(502, {
      type: 'api_error',
      code: 'antigravity_malformed_response',
      message: 'The upstream returned a malformed response.',
      retryable: false,
    }, 'Bad Gateway', new Headers()));
    const flatPayload = toErrorPayload(flatHttp502);
    expect(flatPayload.details).toMatchObject({
      statusCode: 502,
      errorSource: 'provider_http',
      upstreamErrorCode: 'antigravity_malformed_response',
      upstreamErrorType: 'api_error',
      upstream_retryable: false,
    });
    expect(hasExplicitRetryVeto(flatHttp502)).toBe(true);
    expect(isRetryableGenerateError(flatHttp502)).toBe(false);
    expect(sameRequestRetryProhibition(flatPayload.details)).toBe('stream_terminal');
    expect(permitsFailureContinuation(flatPayload)).toBe(true);
    expect(requiresNewMessageContinuation(flatPayload)).toBe(true);

    const flatHttp502Denied = convertAnthropicError(new AnthropicAPIError(502, {
      type: 'api_error',
      code: 'antigravity_malformed_response',
      upstream_code: 'insufficient_quota',
      message: 'The upstream returned a malformed response.',
      retryable: false,
    }, 'Bad Gateway', new Headers()));
    expect(permitsFailureContinuation(toErrorPayload(flatHttp502Denied))).toBe(false);

    const flatLegacyGateway502 = convertAnthropicError(new AnthropicAPIError(502, {
      type: 'upstream_error',
      code: 'gateway_stream_terminal_error',
      message: 'Upstream stream ended before a terminal event',
    }, 'Bad Gateway', new Headers()));
    expect(toErrorPayload(flatLegacyGateway502).details).not.toHaveProperty('errorSource');

    for (const rawConverted of [
      convertAnthropicError(new AnthropicAPIError(502, {
        status: 403,
        error: {
          status: 503,
          type: 'api_error',
          code: 'antigravity_malformed_response',
          message: 'The upstream returned a malformed response.',
          retryable: false,
        },
      }, 'Bad Gateway', new Headers())),
      convertAnthropicError(new AnthropicAPIError(502, {
        upstream_code: 'insufficient_quota',
        error: {
          upstream_code: 'backend_unavailable',
          type: 'api_error',
          code: 'antigravity_malformed_response',
          message: 'The upstream returned a malformed response.',
          retryable: false,
        },
      }, 'Bad Gateway', new Headers())),
      convertAnthropicError(new AnthropicAPIError(undefined, {
        upstream_code: 'insufficient_quota',
        error: {
          upstream_code: 'backend_unavailable',
          type: 'api_error',
          code: 'antigravity_malformed_response',
          message: 'The upstream returned a malformed response.',
          retryable: false,
        },
      }, undefined, new Headers(), 'api_error')),
      convertAnthropicError(new AnthropicAPIError(undefined, {
        status: 403,
        error: {
          status: 503,
          type: 'api_error',
          code: 'antigravity_malformed_response',
          message: 'The upstream returned a malformed response.',
          retryable: false,
        },
      }, undefined, new Headers(), 'api_error')),
    ]) {
      const payload = toErrorPayload(rawConverted);
      expect(payload.details).toMatchObject({ upstream_permanent_denial: true });
      expect(permitsFailureContinuation(payload)).toBe(false);
    }
  });

  it('redacts labeled plaintext secrets inlined in the Anthropic SDK message', () => {
    const labeled = 'api_key=AIza-PLAINSECRET123 token: plainsecret123 Authorization: Basic plainsecret123';
    const err = AnthropicAPIError.generate(
      400,
      { type: 'error', error: { type: 'invalid_request_error', message: labeled } },
      'Bad Request',
      new Headers(),
    );
    const result = convertAnthropicError(err);
    expect(result.message).toContain('[REDACTED]');
    expect(result.message).not.toContain('AIza-PLAINSECRET123');
    expect(result.message).not.toContain('plainsecret123');
  });
});

async function* streamEvents(events: readonly Record<string, unknown>[]) {
  yield* events;
}

async function consume(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _part of stream) {
    void _part;
  }
}

const QUOTA_MESSAGE =
  'Your account org-0123456789abcdef <ak-test> is suspended due to insufficient balance, please recharge your account or check your plan and billing details';

const TOKEN_QUOTA_MESSAGE =
  'You exceeded your current token quota: <org-0123456789abcdef> 31275, please check your account balance';

function moonshotQuota429(message: string, type?: string): OpenAIAPIError {
  return new OpenAIAPIError(
    429,
    type === undefined ? undefined : { message, type },
    `429 ${message}`,
    new Headers(),
  );
}

describe('classifyKimiQuotaError (Kimi trait classifier)', () => {
  it('classifies a structured exceeded_current_quota_error body as quota-exhausted', () => {
    const error = classifyKimiQuotaError(
      moonshotQuota429('Too many requests', 'exceeded_current_quota_error'),
    );
    expect(error).toBeInstanceOf(APIProviderQuotaExhaustedError);
    expect(isRetryableGenerateError(error)).toBe(false);
  });

  it.each([QUOTA_MESSAGE, TOKEN_QUOTA_MESSAGE])(
    'falls back to billing wording "%s" when no structured body is present',
    (message) => {
      const error = classifyKimiQuotaError(moonshotQuota429(message));
      expect(error).toBeInstanceOf(APIProviderQuotaExhaustedError);
      expect(isRetryableGenerateError(error)).toBe(false);
    },
  );

  it.each(['Too many requests', 'your token quota per minute was exceeded'])(
    'answers undefined for transient 429 "%s"',
    (message) => {
      expect(classifyKimiQuotaError(moonshotQuota429(message))).toBeUndefined();
    },
  );

  it('answers undefined for non-429 and non-SDK shapes', () => {
    expect(
      classifyKimiQuotaError(new OpenAIAPIError(403, undefined, QUOTA_MESSAGE, new Headers())),
    ).toBeUndefined();
    expect(classifyKimiQuotaError(new Error(QUOTA_MESSAGE))).toBeUndefined();
    expect(classifyKimiQuotaError(undefined)).toBeUndefined();
  });

  it('classifies the Anthropic SDK error shape (body nested under .error)', () => {
    const source = AnthropicAPIError.generate(
      429,
      { type: 'error', error: { type: 'exceeded_current_quota_error', message: 'quota gone' } },
      'Too many requests',
      new Headers(),
    );
    const error = classifyKimiQuotaError(source);
    expect(error).toBeInstanceOf(APIProviderQuotaExhaustedError);
    expect(isRetryableGenerateError(error)).toBe(false);
  });

  it('is declared as the convertError hook on both Kimi traits', () => {
    const context: TraitContext = {
      config: { protocol: 'openai', providerType: 'kimi', modelName: '' } as ProtocolAdapterConfig,
      providerId: 'kimi',
    };
    const source = moonshotQuota429('Too many requests', 'exceeded_current_quota_error');
    expect(kimiOpenAITrait.convertError!(source, context)).toBeInstanceOf(
      APIProviderQuotaExhaustedError,
    );
    expect(kimiAnthropicTrait.convertError!(source, context)).toBeInstanceOf(
      APIProviderQuotaExhaustedError,
    );
  });
});

describe('quota convertError hook retry metadata', () => {
  it.each(['anthropic', 'openai'] as const)('preserves an explicit SDK retry denial without changing the %s quota classification', (protocol) => {
    for (const retryable of [false, undefined]) {
      const body = { type: 'exceeded_current_quota_error', message: 'Example quota exhausted', retryable };
      const source = protocol === 'anthropic'
        ? AnthropicAPIError.generate(429, { type: 'error', error: body }, 'Too many requests', new Headers())
        : new OpenAIAPIError(429, body, 'Too many requests', new Headers());
      const converted = protocol === 'anthropic'
        ? convertAnthropicError(source, classifyKimiQuotaError)
        : convertOpenAIError(source, classifyKimiQuotaError);
      expect(converted).toBeInstanceOf(APIProviderQuotaExhaustedError);
      expect(converted).toMatchObject({ statusCode: 429 });
      expect(isRetryableGenerateError(converted)).toBe(false);
      expect(hasExplicitRetryVeto(converted)).toBe(retryable === false);
      if (retryable === false) expect(toErrorPayload(converted).details).toMatchObject({ upstream_retryable: false });
      else expect(toErrorPayload(converted).details).not.toHaveProperty('upstream_retryable');
    }
  });
});

describe('convertError hook consult at the OpenAI boundary', () => {
  const kimiContext: TraitContext = {
    config: { protocol: 'openai', providerType: 'kimi', modelName: '' } as ProtocolAdapterConfig,
    providerId: 'kimi',
  };

  it('prefers the composed hook over the vendor-neutral base classification', () => {
    const hooks = composeOpenAIChatHooks([{ trait: kimiOpenAITrait, context: kimiContext }]);
    const source = moonshotQuota429(QUOTA_MESSAGE);

    expect(convertOpenAIError(source)).toBeInstanceOf(APIProviderRateLimitError);
    expect(convertOpenAIError(source, hooks?.convertError)).toBeInstanceOf(
      APIProviderQuotaExhaustedError,
    );
  });

  it('binds convertError with last-declarer-wins semantics', () => {
    const bound = traitConvertError([
      { trait: { convertError: () => new ChatProviderError('first') }, context: kimiContext },
      { trait: { convertError: () => new ChatProviderError('second') }, context: kimiContext },
    ]);
    expect(bound!(new Error('anything'))?.message).toBe('second');
  });

  it('still throws the standard abort shape when a hook is present', () => {
    expectStandardAbort(() =>
      convertOpenAIError(createAbortError(), () => new ChatProviderError('never')),
    );
  });

  it('passes already-converted errors through without re-consulting the hook', () => {
    const calls: unknown[] = [];
    const converted = new APIProviderQuotaExhaustedError('already classified');
    const result = convertOpenAIError(converted, (error) => {
      calls.push(error);
      return new ChatProviderError('re-classified');
    });
    expect(result).toBe(converted);
    expect(calls).toHaveLength(0);
  });
});

describe('OpenAI base quota classification (vendor-neutral)', () => {
  it("fails fast on OpenAI's own insufficient_quota code without any hook", () => {
    const source = new OpenAIAPIError(
      429,
      {
        message: 'You exceeded your current quota, please check your plan and billing details.',
        type: 'insufficient_quota',
      },
      '429 You exceeded your current quota, please check your plan and billing details.',
      new Headers(),
    );

    const error = convertOpenAIError(source);

    expect(error).toBeInstanceOf(APIProviderQuotaExhaustedError);
    expect(isRetryableGenerateError(error)).toBe(false);
  });

  it('keeps vendor billing wordings a retryable rate limit without a hook', () => {
    const error = convertOpenAIError(moonshotQuota429(QUOTA_MESSAGE));
    expect(error).toBeInstanceOf(APIProviderRateLimitError);
    expect(isRetryableGenerateError(error)).toBe(true);
  });
});

describe('OpenAI Responses quota-exhausted conversion', () => {
  it('fails fast on a streamed insufficient_quota error event', async () => {
    const stream = new OpenAIResponsesStreamedMessage(
      streamEvents([
        {
          type: 'error',
          code: 'insufficient_quota',
          message: 'You exceeded your current quota, please check your plan and billing details.',
          param: null,
        },
      ]),
      true,
    );

    const caught = await consume(stream).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(APIProviderQuotaExhaustedError);
    expect(isRetryableGenerateError(caught)).toBe(false);
  });

  it('consults a convertError hook with the raw in-stream error event', async () => {
    const seen: unknown[] = [];
    const stream = new OpenAIResponsesStreamedMessage(
      streamEvents([
        {
          type: 'error',
          code: 'vendor_quota_gone',
          message: 'vendor says the quota is gone',
          param: null,
        },
      ]),
      true,
      (error) => {
        seen.push(error);
        return (error as { code?: string }).code === 'vendor_quota_gone'
          ? new APIProviderQuotaExhaustedError('vendor quota exhausted')
          : undefined;
      },
    );

    const caught = await consume(stream).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(APIProviderQuotaExhaustedError);
    expect((caught as APIProviderQuotaExhaustedError).message).toBe('vendor quota exhausted');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: 'error', code: 'vendor_quota_gone' });
  });
});

describe.each(['failed', 'error'] as const)('Responses permanent request errors (%s)', shape => {
  function failedEvents(error: Record<string, unknown>) {
    return streamEvents([shape === 'failed'
      ? { type: 'response.failed', request_id: 'request-fixture', response: { id: 'failed', status: 'failed', output: [], error } }
      : { type: 'error', request_id: 'request-fixture', error }]);
  }

  it.each([
    { code: 'invalid_encrypted_content', type: undefined },
    { code: 'invalid_encrypted_content', type: 'invalid_request_error' },
    { code: 'invalid_parameter', type: 'invalid_request_error' },
  ])('rejects $code with type $type as a permanent bad request', async ({ code, type }) => {
    const source = failedEvents({ code, type, message: 'Request rejected.' });
    const failure = await consume(new OpenAIResponsesStreamedMessage(source, true)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(APIStatusError);
    expect(failure).toMatchObject({ statusCode: 400 });
    expect(isRetryableGenerateError(failure)).toBe(false);
    expect(isRetryableRequestInterruption(failure)).toBe(false);
    expect(toErrorPayload(failure)).toMatchObject({
      code: 'provider.api_error',
      message: expect.stringContaining('Request rejected.'),
      details: {
        statusCode: 400, errorSource: 'provider_event', upstreamErrorCode: code,
        upstreamErrorType: type ?? null, requestId: 'request-fixture',
        responsesTransport: { transport: 'sse', webSocketCapabilities: false },
      },
    });
    expect(fromErrorPayload(toErrorPayload(failure)).details).toEqual(toErrorPayload(failure).details);
  });

  it('retains explicit upstream retry denial on a permanent request error', async () => {
    const failure = await consume(new OpenAIResponsesStreamedMessage(failedEvents({
      code: 'invalid_encrypted_content', type: 'invalid_request_error', message: 'Request rejected.', retryable: false,
    }), true)).catch((error: unknown) => error);
    expect(toErrorPayload(failure).details).toMatchObject({ statusCode: 400, upstream_retryable: false });
    expect(sameRequestRetryProhibition(toErrorPayload(failure).details)).toBe('upstream');
  });

  it('preserves a custom conversion veto for a permanent request error', async () => {
    const veto = attachErrorDetails(new ChatProviderError('Custom rejection.'), { retry: false });
    const failure = await consume(new OpenAIResponsesStreamedMessage(failedEvents({
      code: 'invalid_encrypted_content', type: 'invalid_request_error', message: 'Request rejected.',
    }), true, () => veto)).catch((error: unknown) => error);
    expect(failure).toBe(veto);
    expect(toErrorPayload(failure).details).toMatchObject({
      retry: false, upstreamErrorCode: 'invalid_encrypted_content', upstreamErrorType: 'invalid_request_error',
    });
    expect(isRetryableGenerateError(failure)).toBe(false);
  });

  it('retains observed execution when a permanent error follows output', async () => {
    const source = (async function* () {
      yield { type: 'response.output_text.delta', delta: 'Observed output', output_index: 0, content_index: 0 };
      yield* failedEvents({ code: 'invalid_encrypted_content', message: 'Request rejected.' });
    })();
    const failure = await consume(new OpenAIResponsesStreamedMessage(source, true)).catch((error: unknown) => error);
    expect(toErrorPayload(failure).details).toMatchObject({ statusCode: 400, request_delivery: 'executed', request_output: 'observed' });
    expect(isRetryableGenerateError(failure)).toBe(false);
  });

  it.each([
    { code: 'rate_limit_exceeded', type: 'rate_limit_error', name: 'APIProviderRateLimitError' },
    { code: 'server_error', type: 'server_error', name: 'APIStatusError', statusCode: 500 },
    { code: 'websocket_connection_limit_reached', type: undefined, name: 'APIConnectionError' },
    { code: 'invalid_request', type: 'invalid_request_error', name: 'ChatProviderError' },
    { code: 'unknown', type: undefined, name: 'ChatProviderError' },
  ])('keeps $code retryable without treating signature wording as a classification', async ({ code, type, name, statusCode }) => {
    const failure = await consume(new OpenAIResponsesStreamedMessage(failedEvents({
      code, type, message: 'invalid_encrypted_content invalid_request_error signature rejected',
    }), true)).catch((error: unknown) => error);
    expect(failure).toMatchObject({ name });
    if (statusCode !== undefined) expect(failure).toHaveProperty('statusCode', statusCode);
    expect(isRetryableGenerateError(failure)).toBe(true);
  });
});

describe('Responses trusted stream error envelope', () => {
  function sdkSource(event: Record<string, unknown>) {
    return OpenAIStream.fromSSEResponse(new Response(
      `event: error\ndata: ${JSON.stringify(event)}\n\n`, { headers: { 'content-type': 'text/event-stream' } },
    ), new AbortController());
  }

  it('redacts inline audio and headers in flat SDK errors without a status', async () => {
    const audio = `data:audio/wav;base64,${'YWFh'.repeat(3000)}`;
    const source = sdkSource({
      type: 'error', code: 'invalid_audio_format', message: `invalid audio data ${audio}`, retryable: false,
      headers: { 'set-cookie': 'synthetic=example', 'content-encoding': 'gzip' },
    });
    const failure = await consume(new OpenAIResponsesStreamedMessage(source, true)).catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: 'ChatProviderError', message: expect.stringContaining('invalid audio data') });
    expect(hasExplicitRetryVeto(failure)).toBe(true);
    expect(JSON.stringify([toErrorPayload(failure), toErrorDisplayMessage(failure)])).not.toMatch(/set-cookie|synthetic=example|content-encoding|gzip|data:audio|YWFhYWFh/i);
  });

  it.each([
    { type: 'invalid_request_error', code: null, message: "This model's maximum context length is 8192 tokens." },
    { type: 'invalid_request_error', code: 'context_length_exceeded', message: 'Input rejected.' },
    { type: 'context_length_exceeded', code: 'invalid_request', message: 'Input rejected.' },
  ])('prioritizes explicit context overflow over 413 in HTTP and SDK errors: %#', async (wireError) => {
    const event = { type: 'error', status: 413, error: wireError };
    const http = normalizeAPIStatusError(413, wireError.message, null, null, null, event);
    const sse = await consume(new OpenAIResponsesStreamedMessage(sdkSource(event), true)).catch((error: unknown) => error);
    for (const failure of [http, sse]) {
      expect(failure).toBeInstanceOf(APIContextOverflowError);
      expect(failure).toMatchObject({ statusCode: 413 });
    }
  });

  it.each(['event', 'sdk'] as const)('preserves outer status and retry metadata from %s', async (shape) => {
    const event = {
      type: 'error', status: 413, retryable: false, headers: { 'retry-after': '3' },
      error: { type: 'server_error', code: 'server_error', message: 'Request body too large' },
    };
    const source = shape === 'event' ? streamEvents([event]) : sdkSource(event);
    const failure = await consume(new OpenAIResponsesStreamedMessage(source, true)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(APIRequestTooLargeError);
    expect(failure).toMatchObject({ statusCode: 413, retryAfterMs: 3000 });
    expect(hasExplicitRetryVeto(failure)).toBe(true);
    expect(isRetryableGenerateError(failure)).toBe(false);
  });

  it.each(['outer', 'inner'] as const)('confirms execution on an %s error without claiming observed output', async (where) => {
    const event = {
      type: 'error', execution: where === 'outer' ? 'executed' : undefined,
      error: { code: 'request_too_large', status: 413, message: 'Request body too large', retryable: false, execution: where === 'inner' ? 'executed' : undefined },
    };
    const failure = await consume(new OpenAIResponsesStreamedMessage(streamEvents([event]), true)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(APIRequestTooLargeError);
    expect(requestDeliveryProvenance(failure)).toBe('executed');
    expect(toErrorPayload(failure).details).not.toHaveProperty('request_output');
  });
});

describe.each(['failed', 'error', 'sdk'] as const)('Responses classification precedence (%s)', shape => {
  function source(error: Record<string, unknown>) {
    if (shape === 'sdk') return OpenAIStream.fromSSEResponse(new Response(
      `event: error\ndata: ${JSON.stringify({ error })}\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    ), new AbortController());
    return streamEvents([shape === 'failed'
      ? { type: 'response.failed', response: { id: 'failed', status: 'failed', output: [], error } }
      : { type: 'error', error }]);
  }

  it('keeps an explicit rate_limit_exceeded code retryable despite invalid_request_error type', async () => {
    const failure = await consume(new OpenAIResponsesStreamedMessage(source({
      code: 'rate_limit_exceeded', type: 'invalid_request_error', message: 'Too many requests.',
    }), true)).catch((error: unknown) => error);
    expect(isRetryableGenerateError(failure)).toBe(true);
    expect(failure).toMatchObject({ name: 'APIProviderRateLimitError', statusCode: 429 });
  });

  it('does not let embedded status_code=429 override invalid_encrypted_content', async () => {
    const failure = await consume(new OpenAIResponsesStreamedMessage(source({
      code: 'invalid_encrypted_content', message: 'Request rejected: status_code=429',
    }), true)).catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: 'APIStatusError', statusCode: 400 });
    expect(isRetryableGenerateError(failure)).toBe(false);
  });

  it.each([
    { error: { code: 'request_too_large', type: 'invalid_request_error', message: 'request body too large' }, expectedStatus: 413 },
    { error: { code: 'audio_too_large', type: 'invalid_request_error', param: 'input', message: 'The combined audio input is too large.' }, expectedStatus: 400 },
    { error: { code: 'server_error', message: 'failed to create response: status_code=413' }, expectedStatus: 413 },
    { error: { code: 'server_error', status: 413, message: 'upstream rejected the request body' }, expectedStatus: 413 },
    { error: { code: 'server_error', statusCode: 413, message: 'upstream rejected the request body' }, expectedStatus: 413 },
  ])('classifies a 413-semantics stream error as APIRequestTooLargeError ahead of permanent/server_error mapping: %#', async ({ error: wireError, expectedStatus }) => {
    const failure = await consume(new OpenAIResponsesStreamedMessage(source(wireError), true)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(APIRequestTooLargeError);
    expect(failure).toMatchObject({ name: 'APIRequestTooLargeError', statusCode: expectedStatus });
    expect(isRetryableGenerateError(failure)).toBe(false);
  });

  it('normalizes HTTP 400 audio_too_large responses to APIRequestTooLargeError', () => {
    const normalized = normalizeAPIStatusError(
      400,
      'The combined audio input is too large.',
      'req_audio_400',
      null,
      null,
      { error: { message: 'The combined audio input is too large.', type: 'invalid_request_error', param: 'input', code: 'audio_too_large' } },
    );
    expect(normalized).toBeInstanceOf(APIRequestTooLargeError);
    expect(normalized.statusCode).toBe(400);
  });

  it.each([
    { code: 'invalid_encrypted_content', type: undefined },
    { code: 'invalid_parameter', type: 'invalid_request_error' },
  ])('keeps $code permanent when a conversion hook returns a retryable error', async providerError => {
    const hooked = attachErrorDetails(new ChatProviderError('Custom classification.'), { retry: true });
    const stream = new OpenAIResponsesStreamedMessage(source({ ...providerError, message: 'Request rejected.' }), true, () => hooked);
    const failure = await consume(stream).catch((error: unknown) => error);
    expect(failure).toBe(hooked);
    expect(isRetryableGenerateError(failure)).toBe(false);
    expect(isRetryableRequestInterruption(failure)).toBe(false);
    expect(toErrorPayload(failure).details).toMatchObject({ retry: false, upstreamErrorCode: providerError.code });
  });
});

describe('Responses SDK permanent stream errors', () => {
  it.each([
    { code: 'invalid_encrypted_content', type: undefined, retryable: undefined },
    { code: 'invalid_encrypted_content', type: undefined, retryable: false },
    { code: 'invalid_parameter', type: 'invalid_request_error', retryable: undefined },
  ])('rejects the SDK SSE $code error with retryable $retryable', async ({ code, type, retryable }) => {
    const source = OpenAIStream.fromSSEResponse(new Response(`event: error\ndata: ${JSON.stringify({ error: {
      code, type, message: 'Request rejected.', retryable,
    } })}\n\n`, {
      headers: { 'content-type': 'text/event-stream', 'x-request-id': 'request-fixture', 'x-trace-id': 'trace-fixture' },
    }), new AbortController());
    const failure = await consume(new OpenAIResponsesStreamedMessage(source, true)).catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: 'APIStatusError', statusCode: 400 });
    expect(isRetryableGenerateError(failure)).toBe(false);
    expect(toErrorPayload(failure).details).toMatchObject({
      errorSource: 'provider_event', upstreamErrorCode: code, upstreamErrorType: type ?? null,
      requestId: 'request-fixture', traceId: 'trace-fixture',
      responsesTransport: { transport: 'sse' },
    });
    if (retryable === false) expect(toErrorPayload(failure).details).toHaveProperty('upstream_retryable', false);
    else expect(toErrorPayload(failure).details).not.toHaveProperty('upstream_retryable');
  });
});

describe('Responses flat permanent error events', () => {
  it.each(['sse', 'ws'] as const)('rejects invalid_encrypted_content without an error type over %s', async transport => {
    const failure = await consume(new OpenAIResponsesStreamedMessage(streamEvents([{
      type: 'error', code: 'invalid_encrypted_content', message: 'Request rejected.', param: 'input',
    }]), true, undefined, undefined, () => ({
      transport, webSocketCapabilities: false, webSocketCapabilityVersion: null, webSocketConnectionAgeMs: null,
    }))).catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: 'APIStatusError', statusCode: 400,
      message: 'OpenAI Responses stream error: invalid_encrypted_content: Request rejected. (param: input)' });
    expect(toErrorPayload(failure).details).toMatchObject({
      upstreamErrorCode: 'invalid_encrypted_content', upstreamErrorType: 'error', responsesTransport: { transport },
    });
    expect(isRetryableGenerateError(failure)).toBe(false);
  });

  it.each(['sse', 'ws'] as const)('classifies mid-stream upstream_unavailable as 503 overload and retryable uncommitted stream overload over %s', async transport => {
    const source = transport === 'sse'
      ? OpenAIStream.fromSSEResponse(new Response(
        `event: response.output_item.added\ndata: ${JSON.stringify({
          type: 'response.output_item.added', output_index: 0,
          item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'Read', arguments: '' },
        })}\n\n` +
        `event: error\ndata: ${JSON.stringify({
          type: 'error',
          error: { type: 'server_error', code: 'upstream_unavailable', message: 'upstream service is unavailable' },
        })}\n\n`,
        { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req-unavail', 'x-trace-id': 'trace-unavail' } },
      ), new AbortController())
      : streamEvents([
        {
          type: 'response.output_item.added', output_index: 0,
          item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'Read', arguments: '' },
        },
        {
          type: 'response.failed',
          response: {
            id: 'resp_1', status: 'failed', output: [],
            error: { type: 'server_error', code: 'upstream_unavailable', message: 'upstream service is unavailable' },
          },
        },
      ]);
    const failure = await consume(new OpenAIResponsesStreamedMessage(source, true, undefined, undefined, () => ({
      transport, webSocketCapabilities: transport === 'ws', webSocketCapabilityVersion: transport === 'ws' ? 2 : null, webSocketConnectionAgeMs: transport === 'ws' ? 1000 : null,
    }))).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(APIProviderOverloadedError);
    expect(failure).toMatchObject({ name: 'APIProviderOverloadedError', statusCode: 503 });
    expect(toErrorPayload(failure).details).toMatchObject({
      errorSource: 'provider_event',
      upstreamErrorType: 'server_error',
      upstreamErrorCode: 'upstream_unavailable',
      request_delivery: 'executed',
      request_output: 'observed',
    });
    if (transport === 'sse') {
      expect(toErrorPayload(failure).details).toMatchObject({ requestId: 'req-unavail', traceId: 'trace-unavail' });
    }
    expect(isRetryableUncommittedStreamOverloadError(failure)).toBe(true);
  });

  it('falls back to transient stream error types for unrecognized gateway codes while keeping permanent and vetoed codes non-retryable', () => {
    const gatewayReset = convertOpenAIError(new OpenAIAPIError(undefined, {
      error: { type: 'server_error', code: 'upstream_stream_reset', message: 'backend reset' },
    }, 'backend reset', new Headers()));
    noteExecutedRequestDelivery(gatewayReset);
    expect(isRetryableUncommittedStreamOverloadError(gatewayReset)).toBe(true);

    const anthropicApiError = convertAnthropicError(new AnthropicAPIError(undefined, {
      type: 'error',
      error: { type: 'api_error', message: 'unknown error, 100 (1000)' },
    }, 'unknown error, 100 (1000)', new Headers()));
    expect(isRetryableUncommittedStreamOverloadError(anthropicApiError)).toBe(true);

    const terminal = markProviderEventError(new ChatProviderError('terminal'), 'gateway_stream_terminal_error');
    attachErrorDetails(terminal, { upstreamErrorType: 'server_error' });
    expect(isRetryableUncommittedStreamOverloadError(terminal)).toBe(false);

    const safety = markProviderEventError(new ChatProviderError('blocked'), 'content_policy_violation');
    attachErrorDetails(safety, { upstreamErrorType: 'server_error' });
    expect(isRetryableUncommittedStreamOverloadError(safety)).toBe(false);

    const overflow = markProviderEventError(new APIContextOverflowError(400, 'too long'), 'context_length_exceeded');
    attachErrorDetails(overflow, { upstreamErrorType: 'server_error' });
    expect(isRetryableUncommittedStreamOverloadError(overflow)).toBe(false);

    const vetoed = markProviderEventError(new APIProviderOverloadedError(503, 'unavailable'), 'upstream_unavailable');
    attachErrorDetails(vetoed, { upstreamErrorType: 'server_error', upstream_retryable: false });
    expect(isRetryableUncommittedStreamOverloadError(vetoed)).toBe(false);
  });
});

describe('Responses forwarded WebSocket close errors', () => {
  it.each(['sdk', 'failed'] as const)('preserves a custom error conversion veto for %s', async shape => {
    const error = { type: 'websocket_close_error', code: '1012', message: 'Service restarting.' };
    const source = shape === 'sdk'
      ? OpenAIStream.fromSSEResponse(new Response(`event: error\ndata: ${JSON.stringify({ error })}\n\n`, {
        headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req-hook', 'x-trace-id': 'trace-hook' },
      }), new AbortController())
      : streamEvents([{ type: 'response.failed', response: { id: 'failed', status: 'failed', output: [], error } }]);
    const veto = attachErrorDetails(new ChatProviderError('Custom rejection.'), { retry: false });
    const seen: unknown[] = [];
    const failure = await consume(new OpenAIResponsesStreamedMessage(source, true, value => { seen.push(value); return veto; })).catch((error: unknown) => error);
    expect(failure).toBe(veto);
    expect(seen).toHaveLength(1);
    expect(isRetryableRequestInterruption(failure)).toBe(false);
    expect(toErrorPayload(failure).details).toMatchObject({
      upstreamErrorType: 'websocket_close_error',
      upstreamErrorCode: '1012',
      retry: false,
      upstreamDetails: { message: 'Service restarting.' },
    });
    if (shape === 'sdk') {
      expect(toErrorPayload(failure).details).toMatchObject({
        requestId: 'req-hook',
        traceId: 'trace-hook',
      });
    }
  });

  it.each(['sdk', 'failed'] as const)('classifies structured upstream close codes from %s without parsing text', async shape => {
    const error = { type: 'websocket_close_error', code: '1012', message: 'Service restarting.' };
    const source = shape === 'sdk'
      ? OpenAIStream.fromSSEResponse(new Response(`event: error\ndata: ${JSON.stringify({ error })}\n\n`, {
        headers: { 'content-type': 'text/event-stream', 'x-request-id': 'fixture-request' },
      }), new AbortController())
      : streamEvents([{ type: 'response.failed', response: { id: 'failed', status: 'failed', output: [], error } }]);
    const failure = await consume(new OpenAIResponsesStreamedMessage(source, true)).catch((error: unknown) => error);
    expect(toErrorPayload(failure)).toMatchObject({ name: 'APIConnectionError', code: 'provider.connection_error', details: {
      upstreamErrorType: 'websocket_close_error', upstreamErrorCode: '1012', websocketCloseCode: 1012, retry: true,
      responsesTransport: { transport: 'sse', webSocketCapabilities: false },
    } });
    expect(isRetryableRequestInterruption(failure)).toBe(true);
    if (shape === 'sdk') expect(toErrorPayload(failure).details).toHaveProperty('requestId', 'fixture-request');
  });

  it('keeps an unknown forwarded WS close retryable only for buffered requests', async () => {
    const source = OpenAIStream.fromSSEResponse(new Response(`event: error\ndata: ${JSON.stringify({ error: {
      type: 'websocket_close_error', code: '1005', message: 'websocket closed without a close frame',
    } })}\n\n`), new AbortController());
    const failure = await consume(new OpenAIResponsesStreamedMessage(source, true)).catch((error: unknown) => error);
    expect(toErrorPayload(failure).details).toMatchObject({ websocketCloseCode: 1005, retry: false });
    expect(isRetryableGenerateError(failure)).toBe(false);
    expect(isRetryableRequestInterruption(failure)).toBe(false);
    expect(isRetryableBufferedRequestError(failure)).toBe(true);
    attachErrorDetails(failure, { retry_policy_veto: true });
    expect(isRetryableBufferedRequestError(failure)).toBe(false);
  });

  it.each(['1002', '1008', 'not-a-code', '1012-extra'])( 'vetoes forwarded permanent or malformed close code %s', async code => {
    const source = OpenAIStream.fromSSEResponse(new Response(`event: error\ndata: ${JSON.stringify({ error: {
      type: 'websocket_close_error', code, message: 'websocket closed before terminal event (code 1012)',
    } })}\n\n`), new AbortController());
    const failure = await consume(new OpenAIResponsesStreamedMessage(source, true)).catch((error: unknown) => error);
    expect(toErrorPayload(failure)).toMatchObject({ code: 'provider.api_error', details: { retry: false } });
    expect(isRetryableGenerateError(failure)).toBe(false);
    expect(isRetryableRequestInterruption(failure)).toBe(false);
  });

  it.each(['invalid_request_error', 'insufficient_quota', 'antigravity_safety', undefined])('keeps a 1012 text/code lookalike with type %s out of interruption replay', async type => {
    const source = OpenAIStream.fromSSEResponse(new Response(`event: error\ndata: ${JSON.stringify({ error: {
      type, code: '1012', message: 'websocket closed before terminal event (code 1012)',
    } })}\n\n`), new AbortController());
    const failure = await consume(new OpenAIResponsesStreamedMessage(source, true)).catch((error: unknown) => error);
    expect(toErrorPayload(failure)).toMatchObject(type === 'invalid_request_error'
      ? { name: 'APIStatusError', code: 'provider.api_error', details: { statusCode: 400 } }
      : type === 'insufficient_quota'
        ? { name: 'APIProviderQuotaExhaustedError', code: 'provider.api_error', details: { statusCode: 429 } }
        : { name: 'ChatProviderError', code: 'provider.api_error' });
    expect(isRetryableRequestInterruption(failure)).toBe(false);
    expect(isRetryableUncommittedStreamOverloadError(failure)).toBe(false);
  });

  it('preserves HTTP rejection status even when its body describes an upstream close', async () => {
    const source = { [Symbol.asyncIterator]() { return { async next(): Promise<IteratorResult<never>> {
      throw new OpenAIAPIError(400, { type: 'websocket_close_error', code: '1012', message: 'Service restarting.' }, undefined, new Headers());
    } }; } };
    const failure = await consume(new OpenAIResponsesStreamedMessage(source, true)).catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: 'APIStatusError', statusCode: 400 });
    expect(isRetryableRequestInterruption(failure)).toBe(false);
  });
});

describe('Responses native WebSocket failure boundaries', () => {
  it('projects only bounded transport diagnostics without connection identity or headers', () => {
    const diagnostics = { transport: 'ws', webSocketCapabilities: true, webSocketCapabilityVersion: 2, webSocketConnectionAgeMs: 3_600_000 };
    expect(safeProviderFailureDetails({ responsesTransport: { ...diagnostics, url: 'https://example.test/private', headers: { authorization: 'secret' } } }))
      .toEqual({ responsesTransport: diagnostics });
    for (const invalid of [{ ...diagnostics, webSocketConnectionAgeMs: -1 }, { ...diagnostics, webSocketCapabilityVersion: 3 }, { ...diagnostics, transport: 'other' }]) {
      expect(safeResponsesTransportDiagnostics(invalid)).toBeUndefined();
    }
  });
  it.each(['ws', 'sse'] as const)('classifies the exact upstream connection-limit code over %s', async transport => {
    const stream = new OpenAIResponsesStreamedMessage(streamEvents([{ type: 'response.failed', response: {
      id: 'failed', status: 'failed', output: [], error: { code: 'websocket_connection_limit_reached', message: 'native connection limit' },
    } }]), true, undefined, undefined, () => ({
      transport, webSocketCapabilities: transport === 'ws', webSocketCapabilityVersion: transport === 'ws' ? 1 : null, webSocketConnectionAgeMs: transport === 'ws' ? 3600000 : null,
    }));
    const failure = await consume(stream).catch((error: unknown) => error);
    expect(toErrorPayload(failure)).toMatchObject({ code: 'provider.connection_error', details: {
      errorSource: 'provider_event', upstreamErrorCode: 'websocket_connection_limit_reached', responsesTransport: { transport },
    } });
  });

  it.each([
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'observed thought' }] },
    { type: 'reasoning', summary: [], encrypted_content: 'encrypted-fixture' },
    { type: 'web_search_call', id: 'builtin_fixture', status: 'completed' },
    { type: 'message', content: [{ type: 'refusal', refusal: 'refused' }] },
  ])('keeps actual failed-terminal output from being replayed: $type', async item => {
    const stream = new OpenAIResponsesStreamedMessage(streamEvents([{ type: 'response.failed', response: {
      id: 'failed', status: 'failed', output: [item], error: { code: 'websocket_connection_limit_reached', message: 'native limit' },
    } }]), true);
    const failure = await consume(stream).catch((error: unknown) => error);
    expect(isRetryableGenerateError(failure)).toBe(false);
    expect(toErrorPayload(failure).details).toMatchObject({ request_delivery: 'executed', request_output: 'observed' });
  });
});

describe.each(['failed', 'event_error', 'close'] as const)('Responses non-yielded output before %s', ending => {
  it.each([
    { name: 'refusal delta', observed: true, event: { type: 'response.refusal.delta', delta: 'refused' } },
    { name: 'hosted tool', observed: true, event: { type: 'response.output_item.done', item: { type: 'web_search_call', id: 'builtin_fixture', status: 'completed' } } },
    { name: 'encrypted thinking', observed: true, event: { type: 'response.output_item.added', item: { type: 'reasoning', id: 'reason_fixture', summary: [], encrypted_content: 'encrypted-fixture' } } },
    { name: 'reasoning summary', observed: true, event: { type: 'response.reasoning_summary_part.added', part: { type: 'summary_text', text: 'observed thought' } } },
    { name: 'summary part done', observed: true, event: { type: 'response.reasoning_summary_part.done', part: { type: 'summary_text', text: 'observed thought' } } },
    { name: 'summary text done', observed: true, event: { type: 'response.reasoning_summary_text.done', text: 'observed thought' } },
    { name: 'reasoning text delta', observed: true, event: { type: 'response.reasoning_text.delta', delta: 'observed thought' } },
    { name: 'reasoning text done', observed: true, event: { type: 'response.reasoning_text.done', text: 'observed thought' } },
    { name: 'refusal done', observed: true, event: { type: 'response.refusal.done', refusal: 'refused' } },
    { name: 'content refusal done', observed: true, event: { type: 'response.content_part.done', part: { type: 'refusal', refusal: 'refused' } } },
    { name: 'content text done', observed: true, event: { type: 'response.content_part.done', part: { type: 'output_text', text: 'observed text' } } },
    { name: 'output text done', observed: true, event: { type: 'response.output_text.done', text: 'observed text' } },
    { name: 'in-progress output snapshot', observed: true, event: { type: 'response.in_progress', response: { output: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'observed thought' }] }] } } },
    { name: 'empty summary done', observed: false, event: { type: 'response.reasoning_summary_text.done', text: '' } },
    { name: 'empty refusal done', observed: false, event: { type: 'response.content_part.done', part: { type: 'refusal', refusal: '' } } },
    { name: 'empty message', observed: false, event: { type: 'response.output_item.added', item: { type: 'message', id: 'msg_fixture', role: 'assistant', content: [] } } },
    { name: 'empty reasoning', observed: false, event: { type: 'response.output_item.added', item: { type: 'reasoning', id: 'reason_fixture', summary: [] } } },
  ])('preserves $name through generate and the delivery guard', async ({ observed, event }) => {
    const events = (async function* () {
      yield { type: 'response.output_item.added', item: { type: 'message', id: 'msg_fixture', role: 'assistant', content: [] } };
      yield { type: 'response.content_part.added', part: { type: 'refusal', refusal: '' } };
      yield { type: 'response.output_item.added', item: { type: 'reasoning', id: 'reason_fixture', summary: [] } };
      yield { type: 'response.reasoning_summary_part.added', part: { type: 'summary_text', text: '' } };
      yield event;
      if (ending === 'close') throw new ResponsesWebSocketError('fixture close', 'responses_websocket_closed_before_terminal', { status: 1012 });
      if (ending === 'event_error') yield { type: 'error', code: 'websocket_connection_limit_reached', message: 'native limit' };
      else yield { type: 'response.failed', response: { id: 'failed', status: 'failed', output: [], error: { code: 'websocket_connection_limit_reached', message: 'native limit' } } };
    })();
    const stream = new OpenAIResponsesStreamedMessage(events, true);
    const failure = await generate({ name: 'fixture', modelName: 'fixture', thinkingEffort: null,
      generate: async () => guardRequestDelivery(stream, true) }, '', [], []).catch((error: unknown) => error);
    expect(isRetryableGenerateError(failure)).toBe(!observed);
    if (observed) expect(toErrorPayload(failure).details).toMatchObject({ request_delivery: 'executed', request_output: 'observed' });
    else expect(toErrorPayload(failure).details).not.toHaveProperty('request_output', 'observed');
  });
});

describe('convertGoogleGenAIError RetryInfo recovery', () => {
  function googleApiError(status: number, body: unknown): GoogleApiError {
    return new GoogleApiError({ message: JSON.stringify(body), status });
  }

  it('recovers the server-directed retry delay from the RetryInfo detail', () => {
    const error = convertGoogleGenAIError(
      googleApiError(429, {
        error: {
          code: 429,
          message: 'Resource exhausted',
          status: 'RESOURCE_EXHAUSTED',
          details: [
            { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [] },
            { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '5s' },
          ],
        },
      }),
    );
    expect(error).toBeInstanceOf(APIProviderRateLimitError);
    expect((error as APIStatusError).retryAfterMs).toBe(5000);
    expect(isRetryableGenerateError(error)).toBe(true);
  });

  it('parses fractional proto Duration delays', () => {
    const error = convertGoogleGenAIError(
      googleApiError(429, {
        error: {
          details: [
            { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '5.5s' },
          ],
        },
      }),
    );
    expect((error as APIStatusError).retryAfterMs).toBe(5500);
  });

  it('keeps an ordinary HTTP 429 retryable and honors an explicit false without clearing authentication', () => {
    const ordinary = convertAnthropicError(new AnthropicAPIError(429, {
      type: 'error', error: { type: 'rate_limit_error', message: 'slow down' },
    }, 'slow down', new Headers()));
    expect(isRetryableGenerateError(ordinary)).toBe(true);
    expect(ordinary.details).not.toHaveProperty('upstream_retryable');

    const denied = convertAnthropicError(new AnthropicAPIError(429, {
      type: 'error', error: { type: 'rate_limit_error', message: 'slow down', retryable: false },
    }, 'slow down', new Headers()));
    expect(isRetryableGenerateError(denied)).toBe(false);
    expect(toErrorPayload(denied).details).toMatchObject({ upstream_retryable: false, statusCode: 429 });
    expect(toErrorPayload(denied).details).not.toHaveProperty('retry');

    const authenticated = convertAnthropicError(new AnthropicAPIError(401, {
      type: 'error', error: { type: 'authentication_error', message: 'Sign in again', retryable: true },
    }, 'Sign in again', new Headers(), 'authentication_error'));
    expect(isRetryableGenerateError(authenticated)).toBe(false);
    expect(toErrorPayload(authenticated).details).not.toHaveProperty('upstream_retryable');

    const server = convertOpenAIError(new OpenAIAPIError(500, {
      error: { type: 'api_error', message: 'unavailable', retryable: false },
    }, 'unavailable', new Headers()));
    expect(isRetryableGenerateError(server)).toBe(false);
    expect(toErrorPayload(server).details).toMatchObject({ upstream_retryable: false });
    expect(sameRequestRetryProhibition(toErrorPayload(server).details)).toBe('upstream');
  });

  it('keeps a Google explicit retryable false distinct from a gateway terminal and a retry budget', () => {
    const denied = convertGoogleGenAIError(googleApiError(503, {
      error: { code: 503, message: 'unavailable', retryable: false },
    }));
    expect(isRetryableGenerateError(denied)).toBe(false);
    expect(sameRequestRetryProhibition(toErrorPayload(denied).details)).toBe('upstream');
    expect(toErrorPayload(denied).details).not.toHaveProperty('retry');

    const budget = attachErrorDetails(new APIConnectionError('dropped'), {
      retry: false, retry_exhausted: true, retry_attempts: 5, retry_max_attempts: 5,
    });
    expect(isRetryableGenerateError(budget)).toBe(false);
    expect(sameRequestRetryProhibition(toErrorPayload(budget).details)).toBe('budget');
    expect(toErrorPayload(budget).details).not.toHaveProperty('upstream_retryable');
  });

  it('keeps a 429 without RetryInfo a retryable rate limit with no server delay', () => {
    const error = convertGoogleGenAIError(
      googleApiError(429, { error: { code: 429, message: 'Too many requests' } }),
    );
    expect(error).toBeInstanceOf(APIProviderRateLimitError);
    expect((error as APIStatusError).retryAfterMs).toBeNull();
    expect(isRetryableGenerateError(error)).toBe(true);
  });

  it('tolerates a non-JSON ApiError message', () => {
    const error = convertGoogleGenAIError(
      new GoogleApiError({ message: 'Too many requests', status: 429 }),
    );
    expect(error).toBeInstanceOf(APIProviderRateLimitError);
    expect((error as APIStatusError).retryAfterMs).toBeNull();
  });

  it('recovers the delay from a mid-stream error chunk carrying the "got status" prefix', () => {
    const chunk = {
      error: {
        code: 429,
        message: 'Resource exhausted',
        status: 'RESOURCE_EXHAUSTED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '5s' }],
      },
    };
    const error = convertGoogleGenAIError(
      new GoogleApiError({
        message: `got status: RESOURCE_EXHAUSTED. ${JSON.stringify(chunk)}`,
        status: 429,
      }),
    );
    expect(error).toBeInstanceOf(APIProviderRateLimitError);
    expect((error as APIStatusError).retryAfterMs).toBe(5000);
  });

  it('retains ErrorInfo reason and structured details across domains in upstreamDetails without altering execution or retry semantics for non-supported domains', () => {
    const chunk = {
      error: {
        code: 500,
        message: 'Upstream model worker failed',
        status: 'INTERNAL',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'custom_worker_crash',
            domain: 'custom.gateway.domain',
            metadata: { worker_id: 'w-7', api_key: 'sk-SUPERSECRET999' },
          },
        ],
      },
    };
    const error = convertGoogleGenAIError(
      new GoogleApiError({
        message: JSON.stringify(chunk),
        status: 500,
      }),
    );
    expect(error).toBeInstanceOf(APIStatusError);
    expect(error.message).toContain('Upstream model worker failed');
    expect(isRetryableGenerateError(error)).toBe(true);
    const payload = toErrorPayload(error);
    expect(payload.details).toMatchObject({
      statusCode: 500,
      upstreamErrorType: 'INTERNAL',
    });
    expect(payload.details).not.toHaveProperty('upstreamErrorCode');
    expect(JSON.stringify(payload.details)).toContain('custom_worker_crash');
    expect(JSON.stringify(payload.details)).toContain('w-7');
    expect(JSON.stringify(payload.details)).not.toContain('SUPERSECRET999');

    const foreignDomainLookalike = convertGoogleGenAIError(
      new GoogleApiError({
        message: JSON.stringify({
          error: {
            code: 503,
            message: 'Third-party gateway temporary safety check timeout',
            status: 'UNAVAILABLE',
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                reason: 'antigravity_safety',
                domain: 'other.vendor.domain',
              },
            ],
          },
        }),
        status: 503,
      }),
    );
    expect(isRetryableGenerateError(foreignDomainLookalike)).toBe(true);
    const foreignPayload = toErrorPayload(foreignDomainLookalike);
    expect(foreignPayload.details).not.toHaveProperty('retry', false);
    expect(foreignPayload.details).not.toHaveProperty('upstreamErrorCode');
    expect(sameRequestRetryProhibition(foreignPayload.details)).toBeUndefined();
    expect(permitsFailureContinuation(foreignPayload)).toBe(true);
    expect(JSON.stringify(foreignPayload.details?.['upstreamDetails'])).toContain('antigravity_safety');
    expect(JSON.stringify(foreignPayload.details?.['upstreamDetails'])).toContain('other.vendor.domain');

    const supportedDomainSafety = convertGoogleGenAIError(
      new GoogleApiError({
        message: JSON.stringify({
          error: {
            code: 503,
            message: 'Antigravity safety stop',
            status: 'UNAVAILABLE',
            details: [
              {
                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                reason: 'antigravity_safety',
                domain: 'sub2api.antigravity',
              },
            ],
          },
        }),
        status: 503,
      }),
    );
    expect(isRetryableGenerateError(supportedDomainSafety)).toBe(false);
    const supportedPayload = toErrorPayload(supportedDomainSafety);
    expect(supportedPayload.details).toMatchObject({
      statusCode: 503,
      errorSource: 'provider_http',
      upstreamErrorCode: 'antigravity_safety',
    });
    expect(sameRequestRetryProhibition(supportedPayload.details)).toBe('local');
    expect(permitsFailureContinuation(supportedPayload)).toBe(false);
  });

  it('preserves Google HTTP 400 INVALID_ARGUMENT function-call turn ordering message and unknown error codes across normalization and display', () => {
    const turnOrderingMessage =
      'Please ensure that function call turn comes immediately after a user turn or after a function response turn.';
    const google400Body = {
      error: {
        code: 400,
        message: turnOrderingMessage,
        status: 'INVALID_ARGUMENT',
      },
    };
    const googleHttpError = convertGoogleGenAIError(
      new GoogleApiError({
        message: JSON.stringify(google400Body),
        status: 400,
      }),
    );
    expect(googleHttpError).toBeInstanceOf(APIStatusError);
    expect((googleHttpError as APIStatusError).statusCode).toBe(400);
    expect(googleHttpError.message).toContain(turnOrderingMessage);
    const googlePayload = toErrorPayload(googleHttpError);
    expect(googlePayload.details).toMatchObject({
      statusCode: 400,
      upstreamErrorType: 'INVALID_ARGUMENT',
    });

    const translated400 = normalizeAPIStatusError(
      400,
      '400 Bad Request',
      '00000000-0000-4000-8000-000000000001',
      null,
      null,
      {
        error: {
          code: 'unlisted_upstream_turn_order_error',
          status: 'INVALID_ARGUMENT',
          message: turnOrderingMessage,
          client_request_id: '00000000-0000-4000-8000-000000000002',
        },
      },
    );
    expect(translated400.message).toContain(
      `unlisted_upstream_turn_order_error: ${turnOrderingMessage}`,
    );
    const translatedPayload = toErrorPayload(translated400);
    expect(translatedPayload.details).toMatchObject({
      statusCode: 400,
      requestId: '00000000-0000-4000-8000-000000000001',
      upstreamErrorCode: 'unlisted_upstream_turn_order_error',
      upstreamErrorType: 'INVALID_ARGUMENT',
      upstreamDetails: {
        client_request_id: '00000000-0000-4000-8000-000000000002',
      },
    });
  });

  it('retains non-identifier codes (slash/space, >200 chars, or numeric), long type/request_id, full long messages when truncated, and request/trace IDs in upstreamDetails without altering execution or retry semantics', () => {
    const longCauseTail = ' [tail-marker: full upstream diagnostic preserved beyond summary cap]';
    const longUpstreamMessage = `Upstream rejected tool turn order: ${'detail-segment-'.repeat(45)}api_key=sk-live-SUPERSECRET999${longCauseTail}`;
    const longCode = `vendor_long_code_${'c'.repeat(210)}`;
    const longType = `vendor_long_type_${'t'.repeat(210)}`;
    const longBodyRequestId = `req_long_id_${'r'.repeat(210)}`;
    const slashSpaceError = normalizeAPIStatusError(
      400,
      '400 Bad Request',
      'req-slash-space-400',
      null,
      'trace-slash-space-400',
      {
        request_id: longBodyRequestId,
        error: {
          code: 'vendor/quota edge',
          type: 'gateway/upstream rejection',
          message: longUpstreamMessage,
          client_request_id: 'client-req-slash-space',
        },
      },
    );
    expect(slashSpaceError.message.length).toBeLessThanOrEqual(700);
    expect(slashSpaceError.message).toContain('vendor/quota edge:');
    expect(slashSpaceError.message).not.toContain(longCauseTail);
    expect(slashSpaceError.message).not.toContain('SUPERSECRET999');
    expect(isRetryableGenerateError(slashSpaceError)).toBe(false);

    const slashSpacePayload = toErrorPayload(slashSpaceError);
    expect(slashSpacePayload.details).toMatchObject({
      statusCode: 400,
      requestId: 'req-slash-space-400',
      traceId: 'trace-slash-space-400',
      upstreamDetails: {
        request_id: longBodyRequestId,
        code: 'vendor/quota edge',
        type: 'gateway/upstream rejection',
        client_request_id: 'client-req-slash-space',
      },
    });
    const retainedMessage = (
      slashSpacePayload.details?.['upstreamDetails'] as Record<string, unknown> | undefined
    )?.['message'];
    expect(typeof retainedMessage).toBe('string');
    expect(retainedMessage).toContain(longCauseTail);
    expect(retainedMessage).toContain('[REDACTED]');
    expect(retainedMessage).not.toContain('SUPERSECRET999');

    const distinctRequestIdsError = normalizeAPIStatusError(
      400,
      'Bad Request',
      'req-header',
      null,
      null,
      {
        request_id: 'req-body',
        error: {
          code: 'example/turn order',
          message: 'Specific order failure',
        },
      },
    );
    expect(toErrorPayload(distinctRequestIdsError).details).toMatchObject({
      statusCode: 400,
      requestId: 'req-header',
      upstreamDetails: {
        request_id: 'req-body',
        code: 'example/turn order',
      },
    });

    const mixedSecretMultilineError = normalizeAPIStatusError(
      400,
      '400 Bad Request',
      'req-multiline-400',
      null,
      null,
      {
        request_id: 'req-body\nshard-B',
        error: {
          code: 'vendor/quota\nphase-B',
          type: 'type-A api_key=EXAMPLE_ONLY type-B',
          status: 'status-A\nstatus-B',
          message: 'Primary rejection summary.',
          detail:
            'line 1: upstream shard=3 rejected payload\nline 2:\tapi_key=sk-live-RAWSECRET777 on edge-node-9\nline 3: retry after fixing turn order',
          pure_secret_note: 'sk-live-ONLYSECRET888',
          control_only_note: '\t\n\r',
        },
      },
    );
    const mixedPayload = toErrorPayload(mixedSecretMultilineError);
    const serializedMixedDetails = JSON.stringify(mixedPayload.details);
    expect(serializedMixedDetails).not.toContain('RAWSECRET777');
    expect(serializedMixedDetails).not.toContain('ONLYSECRET888');
    expect(serializedMixedDetails).not.toContain('EXAMPLE_ONLY');
    expect(mixedPayload.details).toMatchObject({
      statusCode: 400,
      requestId: 'req-multiline-400',
      upstreamDetails: {
        request_id: 'req-body\nshard-B',
        code: 'vendor/quota\nphase-B',
        type: 'type-A api_key=[REDACTED] type-B',
        status: 'status-A\nstatus-B',
        detail:
          'line 1: upstream shard=3 rejected payload\nline 2:\tapi_key=[REDACTED] on edge-node-9\nline 3: retry after fixing turn order',
      },
    });
    expect(
      (mixedPayload.details?.['upstreamDetails'] as Record<string, unknown> | undefined)?.[
        'pure_secret_note'
      ],
    ).toBeUndefined();
    expect(
      (mixedPayload.details?.['upstreamDetails'] as Record<string, unknown> | undefined)?.[
        'control_only_note'
      ],
    ).toBeUndefined();

    const mixedSecretCodeError = normalizeAPIStatusError(
      400,
      '400 Bad Request',
      'req-code-secret-400',
      null,
      null,
      {
        error: {
          code: 'phase-A api_key=EXAMPLE_ONLY phase-B',
          message: 'Secondary rejection summary.',
        },
      },
    );
    const mixedSecretCodePayload = toErrorPayload(mixedSecretCodeError);
    expect(JSON.stringify(mixedSecretCodePayload.details)).not.toContain('EXAMPLE_ONLY');
    expect(mixedSecretCodePayload.details).toMatchObject({
      statusCode: 400,
      requestId: 'req-code-secret-400',
      upstreamDetails: {
        code: 'phase-A api_key=[REDACTED] phase-B',
      },
    });

    const oversizedFieldsError = normalizeAPIStatusError(
      400,
      '400 Bad Request',
      null,
      null,
      null,
      {
        request_id: longBodyRequestId,
        error: {
          code: longCode,
          type: longType,
          message: 'Short upstream rejection reason.',
        },
      },
    );
    expect(toErrorPayload(oversizedFieldsError).details).toMatchObject({
      statusCode: 400,
      upstreamDetails: {
        request_id: longBodyRequestId,
        code: longCode,
        type: longType,
      },
    });

    const numericCodeError = normalizeAPIStatusError(
      502,
      '502 Bad Gateway',
      'req-numeric-502',
      null,
      'trace-numeric-502',
      {
        error: {
          code: 400102,
          status: 'UPSTREAM_BAD_GATEWAY',
          message: 'Upstream worker pool saturation.',
        },
      },
    );
    expect(numericCodeError.message).toContain('400102: Upstream worker pool saturation.');
    expect(isRetryableGenerateError(numericCodeError)).toBe(true);
    expect(sameRequestRetryProhibition(toErrorPayload(numericCodeError).details)).toBeUndefined();
    expect(toErrorPayload(numericCodeError).details).toMatchObject({
      statusCode: 502,
      requestId: 'req-numeric-502',
      traceId: 'trace-numeric-502',
      upstreamErrorType: 'UPSTREAM_BAD_GATEWAY',
      upstreamDetails: {
        code: 400102,
      },
    });
  });
});

describe('network cause preservation and sanitized diagnostics', () => {
  function makeNestedUndiciSocketError(): TypeError {
    const osError = Object.assign(new Error('read ECONNRESET'), {
      code: 'ECONNRESET',
      errno: -4077,
      syscall: 'read',
      hostname: 'api.example.test',
    });
    const undiciError = Object.assign(new Error('other side closed', { cause: osError }), {
      code: 'UND_ERR_SOCKET',
      socket: { remoteAddress: '203.0.113.10' },
    });
    return new TypeError('fetch failed', { cause: undiciError });
  }

  it('preserves cause chain and network codes across Anthropic, OpenAI, and GoogleGenAI without breaking unwrapErrorCause or retry contracts', () => {
    const fetchFailure = makeNestedUndiciSocketError();
    const anthropicConverted = convertAnthropicError(new AnthropicConnectionError({ cause: fetchFailure }));
    const openaiConverted = convertOpenAIError(new OpenAIConnectionError({ cause: fetchFailure }));
    const googleConverted = convertGoogleGenAIError(fetchFailure);

    for (const converted of [anthropicConverted, openaiConverted, googleConverted]) {
      expect(converted).toBeInstanceOf(APIConnectionError);
      expect(converted.cause).toBeDefined();
      expect(unwrapErrorCause(converted)).toBe(converted);
      expect(isRetryableGenerateError(converted)).toBe(true);
      expect(isRetryableRequestInterruption(converted)).toBe(true);
      expect(converted.message).toContain('UND_ERR_SOCKET');
      expect(converted.message).toContain('ECONNRESET');
      expect(converted.message).toContain('syscall=read');
      expect(converted.message).toContain('errno=-4077');
      expect(converted.message).toContain('host=api.example.test');
      const payload = toErrorPayload(converted);
      expect(payload.code).toBe('provider.connection_error');
      expect(payload.details).toMatchObject({
        networkErrorCode: 'UND_ERR_SOCKET',
        networkErrorCodes: ['UND_ERR_SOCKET', 'ECONNRESET'],
        networkErrorErrno: -4077,
        networkErrorSyscall: 'read',
        networkErrorHost: 'api.example.test',
        networkErrorStage: 'socket',
      });
      expect(safeProviderFailureDetails(payload.details)).toMatchObject({
        networkErrorCode: 'UND_ERR_SOCKET',
        networkErrorErrno: -4077,
        networkErrorSyscall: 'read',
        networkErrorStage: 'socket',
      });
      expect(networkErrorLogFields(converted)).toMatchObject({
        networkErrorCode: 'UND_ERR_SOCKET',
        networkErrorCodes: ['UND_ERR_SOCKET', 'ECONNRESET'],
        networkErrorErrno: -4077,
        networkErrorSyscall: 'read',
        networkErrorHost: 'api.example.test',
        networkErrorStage: 'socket',
      });

      const ambiguous = ambiguousRequestDelivery(converted);
      expect(unwrapErrorCause(ambiguous)).toBe(converted);
      expect(convertAnthropicError(ambiguous)).toBe(ambiguous);
      expect(convertOpenAIError(ambiguous)).toBe(ambiguous);
      expect(convertGoogleGenAIError(ambiguous)).toBe(ambiguous);
      expect(networkErrorLogFields(ambiguous)).toMatchObject({
        networkErrorCode: 'UND_ERR_SOCKET',
        networkErrorSyscall: 'read',
        networkErrorErrno: -4077,
      });
    }
  });

  it('classifies UND_ERR_CONNECT_TIMEOUT and AggregateError WSAETIMEDOUT as APITimeoutError while preserving nested causes', () => {
    const connectTimeout = Object.assign(new Error('Connect Timeout Error (attempted address: api.example.test:443, timeout: 10000ms)'), {
      code: 'UND_ERR_CONNECT_TIMEOUT',
    });
    const openaiTimeout = convertOpenAIError(new OpenAITimeoutError({ message: 'Request timed out.' }));
    expect(openaiTimeout).toBeInstanceOf(APITimeoutError);
    expect(unwrapErrorCause(openaiTimeout)).toBe(openaiTimeout);

    const anthropicTimeout = convertAnthropicError(new AnthropicTimeoutError({ message: 'Request timed out.' }));
    expect(anthropicTimeout).toBeInstanceOf(APITimeoutError);
    expect(unwrapErrorCause(anthropicTimeout)).toBe(anthropicTimeout);

    const googleConnectTimeout = convertGoogleGenAIError(new TypeError('fetch failed', { cause: connectTimeout }));
    expect(googleConnectTimeout).toBeInstanceOf(APITimeoutError);
    expect(googleConnectTimeout.cause).toBeInstanceOf(TypeError);
    expect(unwrapErrorCause(googleConnectTimeout)).toBe(googleConnectTimeout);
    expect(toErrorPayload(googleConnectTimeout).details).toMatchObject({
      networkErrorCode: 'UND_ERR_CONNECT_TIMEOUT',
      networkErrorStage: 'connect',
    });

    const wsaError = Object.assign(new Error('connect WSAETIMEDOUT 203.0.113.10:443'), {
      code: 'WSAETIMEDOUT',
      errno: 10060,
      syscall: 'connect',
    });
    const aggregate = new AggregateError([wsaError], 'Aggregate connect failure');
    const convertedAggregate = convertGoogleGenAIError(new TypeError('fetch failed', { cause: aggregate }));
    expect(convertedAggregate).toBeInstanceOf(APITimeoutError);
    expect(convertedAggregate.message).toContain('WSAETIMEDOUT');
    expect(toErrorPayload(convertedAggregate).details).toMatchObject({
      networkErrorCode: 'WSAETIMEDOUT',
      networkErrorErrno: 10060,
      networkErrorSyscall: 'connect',
    });
  });

  it('redacts secrets in http/https/ws/wss/socks URLs, query parameters, and tokens and handles cyclic causes safely', () => {
    const leaf = Object.assign(
      new Error(
        'Proxy tunnel failed for https://alice:SuperSecretPass@proxy.example.test:8080/v1?api_key=sk-secret-1234567890 wss://bob:WsSecretPass@ws.example.test/v1/responses?key=ws_secret_val&sig=abc123 socks5://carol:SocksPass@socks.example.test:1080/tunnel?token=socks_tok Bearer tok_SECRET_ABC AIzaSyD123456789012345678901234567',
      ),
      { code: 'ECONNRESET', syscall: 'connect', errno: -104, host: 'wss://bob:WsSecretPass@ws.example.test/v1?key=ws_secret_val' },
    );
    const outer = new TypeError('fetch failed', { cause: leaf });
    (leaf as { cause?: unknown }).cause = outer;

    const converted = convertOpenAIError(new OpenAIConnectionError({ cause: outer }));
    const serialized = JSON.stringify({
      message: converted.message,
      payload: toErrorPayload(converted),
      logFields: networkErrorLogFields(converted),
      extracted: extractNetworkErrorDetails(converted),
    });
    expect(serialized).toContain('ECONNRESET');
    expect(serialized).toContain('ws.example.test');
    expect(serialized).not.toContain('SuperSecretPass');
    expect(serialized).not.toContain('WsSecretPass');
    expect(serialized).not.toContain('ws_secret_val');
    expect(serialized).not.toContain('SocksPass');
    expect(serialized).not.toContain('socks_tok');
    expect(serialized).not.toContain('sk-secret-1234567890');
    expect(serialized).not.toContain('tok_SECRET_ABC');
    expect(serialized).not.toContain('AIzaSyD123456789012345678901234567');
  });

  it('ignores lowercase wrapper codes so real OS network codes are not shadowed and leaves non-network errors clean', () => {
    const osReset = Object.assign(new Error('read ECONNRESET'), {
      code: 'ECONNRESET',
      errno: -4077,
      syscall: 'read',
    });
    const wsErrorWithOsCause = new ResponsesWebSocketError('responses_websocket_error: socket closed', 'responses_websocket_error', {
      cause: osReset,
    });
    const wsDetails = extractNetworkErrorDetails(wsErrorWithOsCause);
    expect(wsDetails).toMatchObject({
      networkErrorCode: 'ECONNRESET',
      networkErrorCodes: ['ECONNRESET'],
      networkErrorErrno: -4077,
      networkErrorSyscall: 'read',
      networkErrorStage: 'socket',
    });

    const plainWsClose = new ResponsesWebSocketError(
      'Responses WebSocket closed before a terminal response event.',
      'responses_websocket_closed_before_terminal',
      { status: 1012 },
    );
    expect(extractNetworkErrorDetails(plainWsClose)).toBeUndefined();

    const nonNetworkError = Object.assign(new OpenAIError('Unexpected JSON schema in tool payload'), {
      code: 'invalid_request_error',
    });
    const convertedNonNetwork = convertOpenAIError(nonNetworkError);
    expect(convertedNonNetwork).toBeInstanceOf(ChatProviderError);
    expect(convertedNonNetwork).not.toBeInstanceOf(APIConnectionError);
    expect(convertedNonNetwork.details).toEqual({ error_kind: 'unknown' });
    expect(networkErrorLogFields(convertedNonNetwork)).toEqual({});
  });
});

describe('provider boundary x-should-retry and structured quota error propagation', () => {
  it('propagates x-should-retry: false and usage_limit_reached across Anthropic, OpenAI, and Google GenAI', () => {
    const anthropicDenied = convertAnthropicError(
      AnthropicAPIError.generate(
        429,
        { type: 'error', error: { type: 'rate_limit_error', message: 'rate limited' } },
        '429 rate limited',
        new Headers({ 'x-should-retry': 'false', 'retry-after': '44083' }),
      ),
    );
    expect(anthropicDenied).toBeInstanceOf(APIProviderRateLimitError);
    expect(isRetryableGenerateError(anthropicDenied)).toBe(false);
    expect(toErrorPayload(anthropicDenied).details).toMatchObject({
      upstream_retryable: false,
      retryAfterMs: 44_083_000,
    });

    const anthropicQuota = convertAnthropicError(
      AnthropicAPIError.generate(
        429,
        { type: 'error', error: { type: 'usage_limit_reached', message: 'usage limit reached' } },
        '429 usage limit reached',
        new Headers({ 'retry-after': '44083' }),
      ),
    );
    expect(anthropicQuota).toBeInstanceOf(APIProviderQuotaExhaustedError);
    expect(isRetryableGenerateError(anthropicQuota)).toBe(false);

    const openaiDenied = convertOpenAIError(
      new OpenAIAPIError(
        429,
        { type: 'rate_limit_error', message: 'slow down' },
        '429 slow down',
        new Headers({ 'x-should-retry': 'false', 'retry-after-ms': '1500' }),
      ),
    );
    expect(openaiDenied).toBeInstanceOf(APIProviderRateLimitError);
    expect((openaiDenied as APIProviderRateLimitError).retryAfterMs).toBe(1_500);
    expect(isRetryableGenerateError(openaiDenied)).toBe(false);

    const openaiQuota = convertOpenAIError(
      new OpenAIAPIError(
        429,
        { code: 'usage_limit_reached', message: 'usage limit reached' },
        '429 usage limit reached',
        new Headers(),
      ),
    );
    expect(openaiQuota).toBeInstanceOf(APIProviderQuotaExhaustedError);
    expect(isRetryableGenerateError(openaiQuota)).toBe(false);

    const googleSource = Object.assign(
      new GoogleApiError({
        message: JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'limit reached' } }),
        status: 429,
      }),
      { headers: new Headers({ 'x-should-retry': 'false', 'retry-after': '44083', 'x-trace-id': 'trace-google-429' }) },
    );
    const googleConverted = convertGoogleGenAIError(googleSource);
    expect(googleConverted).toBeInstanceOf(APIProviderRateLimitError);
    expect((googleConverted as APIProviderRateLimitError).retryAfterMs).toBe(44_083_000);
    expect((googleConverted as APIProviderRateLimitError).traceId).toBe('trace-google-429');
    expect(isRetryableGenerateError(googleConverted)).toBe(false);
    expect(toErrorPayload(googleConverted).details).toMatchObject({
      upstream_retryable: false,
      retryAfterMs: 44_083_000,
      traceId: 'trace-google-429',
    });

    const googleShortInfoLongHeader = Object.assign(
      new GoogleApiError({
        message: JSON.stringify({
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: 'limit reached',
            details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '5s' }],
          },
        }),
        status: 429,
      }),
      { headers: new Headers({ 'retry-after': '44083' }) },
    );
    const shortInfoConverted = convertGoogleGenAIError(googleShortInfoLongHeader);
    expect(shortInfoConverted).toBeInstanceOf(APIProviderRateLimitError);
    expect((shortInfoConverted as APIProviderRateLimitError).retryAfterMs).toBe(44_083_000);

    const googleLongInfoShortHeader = Object.assign(
      new GoogleApiError({
        message: JSON.stringify({
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: 'limit reached',
            details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '90s' }],
          },
        }),
        status: 429,
      }),
      { headers: new Headers({ 'retry-after': '5' }) },
    );
    const longInfoConverted = convertGoogleGenAIError(googleLongInfoShortHeader);
    expect(longInfoConverted).toBeInstanceOf(APIProviderRateLimitError);
    expect((longInfoConverted as APIProviderRateLimitError).retryAfterMs).toBe(90_000);
  });

  it('propagates embedded x-should-retry: false and structured usage_limit_reached on OpenAI Responses stream events', async () => {
    const deniedStream = new OpenAIResponsesStreamedMessage(
      streamEvents([
        {
          type: 'error',
          code: 'rate_limit_exceeded',
          message: 'Rate limit reached',
          param: null,
          headers: { 'X-Should-Retry': 'false', 'Retry-After': '44083' },
        },
      ]),
      true,
    );
    const deniedCaught = await consume(deniedStream).then(() => undefined, (error: unknown) => error);
    expect(deniedCaught).toBeInstanceOf(APIProviderRateLimitError);
    expect((deniedCaught as APIProviderRateLimitError).retryAfterMs).toBe(44_083_000);
    expect(isRetryableGenerateError(deniedCaught)).toBe(false);

    const quotaStream = new OpenAIResponsesStreamedMessage(
      streamEvents([
        {
          type: 'error',
          code: 'usage_limit_reached',
          message: 'Weekly usage limit reached',
          param: null,
        },
      ]),
      true,
    );
    const quotaCaught = await consume(quotaStream).then(() => undefined, (error: unknown) => error);
    expect(quotaCaught).toBeInstanceOf(APIProviderQuotaExhaustedError);
    expect(isRetryableGenerateError(quotaCaught)).toBe(false);
  });
});
