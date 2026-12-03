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

  it('negotiates HTTP/2 over ALPN and reuses one healthy session across consecutive POSTs', async () => {
    const tls = createLoopbackTlsCert();
    const sessions = new Set<object>();
    const versions: string[] = [];
    const server = createHttp2SecureServer({ key: tls.key, cert: tls.cert, allowHTTP1: true }, (req, res) => {
      versions.push(req.httpVersion);
      if (req.stream?.session !== undefined) sessions.add(req.stream.session);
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
      expect(LLM_HTTP_AGENT_OPTIONS.allowH2).toBe(true);
      expect(LLM_HTTP_AGENT_OPTIONS.pipelining).toBe(0);
      expect(versions).toEqual(['2.0', '2.0', '2.0']);
      expect(sessions.size).toBe(1);
    } finally {
      await agent.close();
      await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    }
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
