import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { createSecureServer as createHttp2SecureServer } from 'node:http2';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';

import { Agent, ProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { toErrorPayload } from '#/_base/errors/serialize';
import { installGlobalProxyDispatcher } from '#/_base/utils/proxy';
import { APIConnectionError, networkErrorLogFields } from '#/kosong/contract/errors';
import { generate } from '#/kosong/contract/generate';
import { AnthropicChatProvider } from '#/kosong/provider/bases/anthropic/anthropic';
import { GoogleGenAIChatProvider } from '#/kosong/provider/bases/google-genai/google-genai';
import {
  LLM_HTTP_AGENT_OPTIONS,
  closeLlmHttpAgent,
  createLlmHttpAgent,
  getLlmHttpAgent,
  llmFetch,
  llmGoogleGenAIFetch,
  resolveLlmFetchDispatcher,
} from '#/kosong/provider/bases/http-transport';
import { OpenAILegacyChatProvider } from '#/kosong/provider/bases/openai/openai-legacy';
import { OpenAIResponsesChatProvider } from '#/kosong/provider/bases/openai/openai-responses';

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const length =
    body.length < 128
      ? Buffer.from([body.length])
      : (() => {
          const bytes: number[] = [];
          let n = body.length;
          while (n > 0) {
            bytes.unshift(n & 255);
            n >>>= 8;
          }
          return Buffer.from([0x80 | bytes.length, ...bytes]);
        })();
  return Buffer.concat([Buffer.from([tag]), length, body]);
}

function sequence(...parts: Buffer[]): Buffer {
  return der(0x30, ...parts);
}

function oid(hex: string): Buffer {
  return der(0x06, Buffer.from(hex, 'hex'));
}

function asn1Time(date: Date): Buffer {
  const iso = date.toISOString().replaceAll(/[-:T]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return der(0x17, Buffer.from(iso.slice(2), 'ascii'));
}

function createLoopbackTlsCert(): { readonly key: string; readonly cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const algorithm = sequence(oid('2a8648ce3d040302'));
  const name = sequence(der(0x31, sequence(oid('550403'), der(0x0c, Buffer.from('127.0.0.1')))));
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 1;
  const now = Date.now();
  const sanExtension = sequence(
    oid('551d11'),
    der(0x04, sequence(der(0x87, Buffer.from([127, 0, 0, 1])), der(0x82, Buffer.from('localhost')))),
  );
  const extensions = der(0xa3, sequence(sanExtension));
  const tbs = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    algorithm,
    name,
    sequence(asn1Time(new Date(now - 86_400_000)), asn1Time(new Date(now + 30 * 86_400_000))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    extensions,
  );
  const certificate = sequence(tbs, algorithm, der(0x03, Buffer.from([0]), sign('sha256', tbs, privateKey)));
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${certificate.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`,
  };
}

describe('LLM HTTP transport agent and dispatcher compatibility', () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    await closeLlmHttpAgent();
  });

  it('negotiates HTTP/1.1 with fresh Connection: close sockets on HTTP/2-capable TLS servers and survives an aborted large upload', async () => {
    const tls = createLoopbackTlsCert();
    const sockets = new Set<object>();
    const versions: string[] = [];
    const connectionHeaders: Array<string | undefined> = [];
    let stallUploadStarted: (() => void) | undefined;
    const uploadStarted = new Promise<void>((resolve) => {
      stallUploadStarted = resolve;
    });
    const server = createHttp2SecureServer({ key: tls.key, cert: tls.cert, allowHTTP1: true }, (req, res) => {
      versions.push(req.httpVersion);
      sockets.add(req.socket);
      connectionHeaders.push(req.headers.connection);
      if (req.url === '/v1/stall-upload') {
        req.pause();
        req.on('close', () => {
          if (!res.writableEnded) res.destroy();
        });
        stallUploadStarted?.();
        return;
      }
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const agent = createLlmHttpAgent({ connect: { ca: tls.cert } });
    try {
      for (let i = 0; i < 3; i += 1) {
        const request = new Request(`https://127.0.0.1:${port}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ step: i }),
        });
        const response = await llmFetch(request, { dispatcher: agent } as unknown as RequestInit);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ok: true });
      }
      expect(LLM_HTTP_AGENT_OPTIONS.allowH2).toBe(false);
      expect(LLM_HTTP_AGENT_OPTIONS.pipelining).toBe(0);
      expect(LLM_HTTP_AGENT_OPTIONS.pingInterval).toBeUndefined();
      expect(versions).toEqual(['1.1', '1.1', '1.1']);
      expect(connectionHeaders).toEqual(['close', 'close', 'close']);
      expect(sockets.size).toBe(3);

      const abortController = new AbortController();
      const largeBody = Buffer.alloc(12 * 1024 * 1024, 0x61);
      const stalledRequest = llmFetch(
        new Request(`https://127.0.0.1:${port}/v1/stall-upload`, {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: largeBody,
          signal: abortController.signal,
        }),
        { dispatcher: agent } as unknown as RequestInit,
      );
      await uploadStarted;
      abortController.abort(new Error('user cancelled upload'));
      await expect(stalledRequest).rejects.toThrow();

      const followUp = await llmFetch(
        new Request(`https://127.0.0.1:${port}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ step: 'after-abort' }),
        }),
        { dispatcher: agent } as unknown as RequestInit,
      );
      expect(followUp.status).toBe(200);
      expect(await followUp.json()).toEqual({ ok: true });
      expect(versions.at(-1)).toBe('1.1');
    } finally {
      await agent.close();
      for (const socket of sockets) {
        (socket as { destroy?: () => void }).destroy?.();
      }
      await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    }
  });

  it('retires and replaces sharedLlmAgent when an HTTP/2 NGHTTP2_ENHANCE_YOUR_CALM or NGHTTP2_INTERNAL_ERROR failure is observed', async () => {
    const firstShared = getLlmHttpAgent();
    const destroyFirst = vi.spyOn(firstShared, 'destroy').mockRejectedValueOnce(new Error('already closing'));
    const calmCause = Object.assign(
      new Error('Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM'),
      { code: 'ERR_HTTP2_STREAM_ERROR' },
    );
    const calmError = new TypeError('fetch failed', { cause: calmCause });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValueOnce(calmError));

    await expect(
      llmFetch(
        new Request('https://example.test/v1/messages', { method: 'POST', body: '{}' }),
        { dispatcher: firstShared } as unknown as RequestInit,
      ),
    ).rejects.toBe(calmError);
    expect(destroyFirst).toHaveBeenCalledTimes(1);

    const secondShared = getLlmHttpAgent();
    expect(secondShared).not.toBe(firstShared);

    const benignCause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const benignError = new TypeError('fetch failed', { cause: benignCause });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValueOnce(benignError));
    await expect(
      llmFetch(
        new Request('https://example.test/v1/messages', { method: 'POST', body: '{}' }),
        { dispatcher: secondShared } as unknown as RequestInit,
      ),
    ).rejects.toBe(benignError);
    expect(getLlmHttpAgent()).toBe(secondShared);

    const destroySecond = vi.spyOn(secondShared, 'destroy').mockResolvedValueOnce(undefined);
    const internalCause = Object.assign(
      new Error('Stream closed with error code NGHTTP2_INTERNAL_ERROR'),
      { code: 'ERR_HTTP2_STREAM_ERROR' },
    );
    const internalError = new TypeError('fetch failed', { cause: internalCause });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValueOnce(internalError));
    await expect(
      llmFetch(
        new Request('https://example.test/v1/messages', { method: 'POST', body: '{}' }),
        { dispatcher: secondShared } as unknown as RequestInit,
      ),
    ).rejects.toBe(internalError);
    expect(destroySecond).toHaveBeenCalledTimes(1);
    expect(getLlmHttpAgent()).not.toBe(secondShared);
  });

  it('falls back cleanly to HTTP/1.1 TLS and plain HTTP/1.1 with Connection: close to eliminate stale keep-alive races', async () => {
    const tls = createLoopbackTlsCert();
    const tlsConnections = new Set<object>();
    const tlsConnectionHeaders: Array<string | undefined> = [];
    const httpsServer = createHttpsServer({ key: tls.key, cert: tls.cert }, (req, res) => {
      tlsConnections.add(req.socket);
      tlsConnectionHeaders.push(req.headers.connection);
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    const plainConnections = new Set<object>();
    const plainConnectionHeaders: Array<string | undefined> = [];
    const httpServer = createHttpServer((req, res) => {
      plainConnections.add(req.socket);
      plainConnectionHeaders.push(req.headers.connection);
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await Promise.all([
      new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', resolve)),
      new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve)),
    ]);
    const httpsPort = (httpsServer.address() as AddressInfo).port;
    const httpPort = (httpServer.address() as AddressInfo).port;
    const tlsAgent = createLlmHttpAgent({ connect: { ca: tls.cert } });
    try {
      for (let i = 0; i < 3; i += 1) {
        const httpsRes = await llmFetch(
          new Request(`https://127.0.0.1:${httpsPort}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ step: i }),
          }),
          { dispatcher: tlsAgent } as unknown as RequestInit,
        );
        expect(httpsRes.status).toBe(200);
        await httpsRes.text();

        const httpRes = await llmFetch(
          new Request(`http://127.0.0.1:${httpPort}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ step: i }),
          }),
        );
        expect(httpRes.status).toBe(200);
        await httpRes.text();
      }
      expect(tlsConnectionHeaders).toEqual(['close', 'close', 'close']);
      expect(tlsConnections.size).toBe(3);
      expect(plainConnectionHeaders).toEqual(['close', 'close', 'close']);
      expect(plainConnections.size).toBe(3);
    } finally {
      await tlsAgent.close();
      httpsServer.closeAllConnections();
      httpServer.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve) => { httpsServer.close(() => { resolve(); }); }),
        new Promise<void>((resolve) => { httpServer.close(() => { resolve(); }); }),
      ]);
    }
  });

  it('defers to ProxyAgent, installGlobalProxyDispatcher, custom global dispatchers, explicit init.dispatcher, and stubbed globalThis.fetch', async () => {
    const originalGlobal = getGlobalDispatcher();
    expect(resolveLlmFetchDispatcher(undefined, {})).toBe(getLlmHttpAgent());
    expect(resolveLlmFetchDispatcher(undefined, { HTTPS_PROXY: 'http://127.0.0.1:8080' })).toBeUndefined();

    const explicitAgent = new Agent();
    expect(resolveLlmFetchDispatcher({ dispatcher: explicitAgent } as unknown as RequestInit, {})).toBeUndefined();
    await explicitAgent.close();

    const customGlobal = new Agent({ headersTimeout: 100 });
    setGlobalDispatcher(customGlobal);
    try {
      expect(resolveLlmFetchDispatcher(undefined, {})).toBeUndefined();
    } finally {
      setGlobalDispatcher(originalGlobal);
      await customGlobal.close();
    }

    const proxyAgent = new ProxyAgent('http://127.0.0.1:8080');
    setGlobalDispatcher(proxyAgent);
    try {
      expect(resolveLlmFetchDispatcher(undefined, {})).toBeUndefined();
    } finally {
      setGlobalDispatcher(originalGlobal);
      await proxyAgent.close();
    }

    const installed = installGlobalProxyDispatcher({ HTTP_PROXY: 'http://127.0.0.1:8080' });
    expect(installed).toBe(true);
    try {
      expect(resolveLlmFetchDispatcher(undefined, {})).toBeUndefined();
    } finally {
      const active = getGlobalDispatcher();
      setGlobalDispatcher(originalGlobal);
      await active.close();
    }

    const fetchSpy = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ stubbed: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    expect(resolveLlmFetchDispatcher(undefined, {})).toBeUndefined();
    const res1 = await llmFetch(new Request('https://example.test/v1/messages', { method: 'POST', body: '{}' }));
    expect(await res1.json()).toEqual({ stubbed: true });
    const res2 = await llmGoogleGenAIFetch('https://example.test/v1beta/models', { method: 'POST', body: '{}' });
    expect(await res2.json()).toEqual({ stubbed: true });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0]?.[1]).toBeUndefined();
  });

  it('does not silently replay a non-idempotent POST on pre-first-byte socket reset and preserves underlying network error codes across providers', async () => {
    let receivedRequests = 0;
    const server = createHttpServer((req, res) => {
      receivedRequests += 1;
      req.resume();
      req.on('end', () => {
        res.socket?.destroy();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const userMessage = { role: 'user' as const, content: [{ type: 'text' as const, text: 'hello' }], toolCalls: [] };

    try {
      const providers = [
        new AnthropicChatProvider({ model: 'claude-test', baseUrl, apiKey: 'YOUR_API_KEY' }),
        new OpenAILegacyChatProvider({ model: 'gpt-test', baseUrl, apiKey: 'YOUR_API_KEY' }),
        new OpenAIResponsesChatProvider({ model: 'gpt-test', baseUrl, apiKey: 'YOUR_API_KEY' }),
        new GoogleGenAIChatProvider({ model: 'gemini-test', baseUrl, apiKey: 'YOUR_API_KEY' }),
      ];

      for (const provider of providers) {
        const beforeCount = receivedRequests;
        const failure = await generate(provider, '', [], [userMessage]).catch((error: unknown) => error);
        expect(receivedRequests - beforeCount).toBe(1);
        expect(failure).toBeInstanceOf(APIConnectionError);
        const error = failure as APIConnectionError;
        expect(error.cause).toBeDefined();
        const payload = toErrorPayload(error);
        expect(payload.code).toBe('provider.connection_error');
        expect(payload.details?.['networkErrorCode']).toMatch(/^UND_ERR_SOCKET|ECONNRESET|EPIPE|ERR_/);
        expect(networkErrorLogFields(error)['networkErrorCode']).toBe(payload.details?.['networkErrorCode']);
        expect(error.message).toContain(String(payload.details?.['networkErrorCode']));
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    }
  });
});
