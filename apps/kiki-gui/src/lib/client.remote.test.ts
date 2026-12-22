import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRemoteSpaceClient, KikiClient } from './client';

const connectionId = '11111111-1111-4111-8111-111111111111';
const reply = (data: unknown) => Response.json({ code: 0, msg: 'success', data });
const meta = { server_home_id: '22222222-2222-4222-8222-222222222222', server_id: 'example-instance', server_version: '0.1.0',
  dangerous_bypass_auth: false, started_at: '2026-01-01T00:00:00Z', open_in_apps: [],
  capabilities: { websocket: true, file_upload: true, fs_query: true, mcp: true, tasks: true } };

describe('remote space transport', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('uses injected fetch for meta, the dedicated snapshot klient and memory requests', async () => {
    const nativeFetch = vi.fn(() => { throw new Error('raw fetch must not run'); });
    vi.stubGlobal('fetch', nativeFetch);
    const injectedFetch = vi.fn<typeof fetch>(async (input) => {
      const path = new URL((input instanceof Request ? input.url : input.toString())).pathname;
      if (path.endsWith('/meta')) return reply(meta);
      if (path.endsWith('/snapshot')) return Response.json({ code: 40001, msg: 'example snapshot error', data: null });
      return reply({ enabled: true });
    });
    const client = new KikiClient({ baseUrl: 'http://source.example.test', token: 'source-token',
      transport: { fetch: injectedFetch, eventsUrl: 'ws://source.example.test/broker/events' } });
    try {
      await expect(client.meta()).resolves.toMatchObject(meta);
      await expect(client.sessionView('same-session').snapshot()).rejects.toMatchObject({ code: 40001 });
      await expect(client.getMemorySettings()).resolves.toEqual({ enabled: true });
      expect(injectedFetch.mock.calls.map(([input]) => new URL((input instanceof Request ? input.url : input.toString())).pathname)).toEqual([
        '/api/meta', '/api/klient/session-view/same-session/snapshot', '/api/memory/settings',
      ]);
      expect(injectedFetch.mock.calls[2]?.[1]?.headers).toMatchObject({ authorization: 'Bearer source-token' });
      expect(injectedFetch.mock.calls[2]?.[1]?.signal).toBeInstanceOf(AbortSignal);
      expect(nativeFetch).not.toHaveBeenCalled();
    } finally { await client.klient.close(); }
  });

  it('sends remote reads only to the source broker, including the snapshot path', async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      calls.push({ url: (input instanceof Request ? input.url : input.toString()), body: JSON.parse(init?.body as string) });
      expect((input instanceof Request ? input.url : input.toString())).toBe(`http://source.example.test/api/remote-connections/${connectionId}/call`);
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer source-token');
      const operation = (calls.at(-1)!.body as { operation: string }).operation;
      return operation === 'meta' ? reply(meta) : Response.json({ code: 40001, msg: 'example read error', data: null });
    }));
    const client = createRemoteSpaceClient({ endpoint: 'http://source.example.test', token: 'source-token', connectionId });
    try {
      await client.meta();
      await expect(client.sessionView('same-session').snapshot()).rejects.toMatchObject({ code: 40001 });
      await expect(client.getMemorySettings()).rejects.toMatchObject({ code: 40001 });
      expect(calls).toHaveLength(3);
      expect(calls[1]?.body).toMatchObject({ operation: 'snapshot', params: { sessionId: 'same-session' } });
      await expect(client.klient.rest!.connections.list()).rejects.toThrow('Operation is not available to a remote space');
      expect(calls).toHaveLength(3);
    } finally { await client.klient.close(); }
  });

  it('rejects malformed connection ids before any fetch', () => {
    const fetchMock = vi.fn(); vi.stubGlobal('fetch', fetchMock);
    expect(() => createRemoteSpaceClient({ endpoint: 'http://source.example.test', token: 'source-token', connectionId: 'bad-id' })).toThrow('Invalid connectionId');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches model aliases through the broker operation alongside remote models', async () => {
    const modelItem = {
      id: 'openai/gpt-5',
      remote_id: 'gpt-5',
      provider_id: 'openai',
      display_name: 'GPT-5',
      capabilities: ['tool_use'],
    };
    const aliasItem = {
      name: 'fast',
      targets: [{ model: 'openai/gpt-5' }],
      primary_model: 'openai/gpt-5',
      revision: 'rev-1',
    };
    const operations: string[] = [];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      expect(input instanceof Request ? input.url : input.toString()).toBe(`http://source.example.test/api/remote-connections/${connectionId}/call`);
      const body = JSON.parse(init?.body as string) as { operation: string; body?: { calls?: Array<{ id: string }> } };
      operations.push(body.operation);
      if (body.operation === 'modelAliases') return reply({ items: [aliasItem] });
      if (body.operation === 'procedureBatch') {
        const id = body.body?.calls?.[0]?.id ?? '1';
        return new Response(`${JSON.stringify({ id, envelope: { code: 0, msg: 'success', data: [modelItem] } })}\n`, {
          status: 200,
          headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
        });
      }
      if (body.operation === 'procedure') return reply([modelItem]);
      throw new Error(`unexpected broker operation: ${body.operation}`);
    }));
    const client = createRemoteSpaceClient({ endpoint: 'http://source.example.test', token: 'source-token', connectionId });
    try {
      const result = await client.listModels();
      expect(result).toEqual({ items: [modelItem], aliases: [aliasItem] });
      expect(result.aliasesComplete).not.toBe(false);
      expect(operations).toContain('modelAliases');
    } finally { await client.klient.close(); }
  });

  it.each([
    { label: '40301 local_owner_required', status: 403, code: 40301, msg: 'local_owner_required' },
    { label: '40101 local_owner_required', status: 403, code: 40101, msg: 'local_owner_required' },
    { label: '40101 unknown_connection_operation', status: 400, code: 40101, msg: 'unknown_connection_operation' },
    { label: '404 route missing', status: 404, code: 404, msg: 'Not Found' },
    { label: '40401 route missing', status: 404, code: 40401, msg: 'not_found' },
    { label: '400 unknown_connection_operation', status: 400, code: 400, msg: 'unknown_connection_operation' },
    { label: '40001 unknown_connection_operation', status: 400, code: 40001, msg: 'unknown_connection_operation' },
    { label: '501 unimplemented', status: 501, code: 501, msg: 'Not Implemented' },
  ])('falls back to empty aliases when an older remote rejects modelAliases with $label', async ({ status, code, msg }) => {
    const modelItem = {
      id: 'openai/gpt-5',
      remote_id: 'gpt-5',
      provider_id: 'openai',
      display_name: 'GPT-5',
      capabilities: ['tool_use'],
    };
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(init?.body as string) as { operation: string; body?: { calls?: Array<{ id: string }> } };
      if (body.operation === 'modelAliases') {
        return Response.json({ code, msg, data: null }, { status });
      }
      if (body.operation === 'procedureBatch') {
        const id = body.body?.calls?.[0]?.id ?? '1';
        return new Response(`${JSON.stringify({ id, envelope: { code: 0, msg: 'success', data: [modelItem] } })}\n`, {
          status: 200,
          headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
        });
      }
      if (body.operation === 'procedure') return reply([modelItem]);
      throw new Error(`unexpected broker operation: ${body.operation}`);
    }));
    const client = createRemoteSpaceClient({ endpoint: 'http://source.example.test', token: 'source-token', connectionId });
    try {
      await expect(client.listModels()).resolves.toEqual({ items: [modelItem], aliases: [], aliasesComplete: false });
    } finally { await client.klient.close(); }
  });

  it.each([
    { label: '401 Unauthorized', status: 401, code: 401, msg: 'Unauthorized' },
    { label: '40101 Unauthorized', status: 401, code: 40101, msg: 'Unauthorized' },
    { label: '500 Internal Server Error', status: 500, code: 500, msg: 'Internal Server Error' },
  ])('rethrows non-compatibility errors from modelAliases ($label)', async ({ status, code, msg }) => {
    const modelItem = {
      id: 'openai/gpt-5',
      remote_id: 'gpt-5',
      provider_id: 'openai',
      display_name: 'GPT-5',
      capabilities: ['tool_use'],
    };
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(init?.body as string) as { operation: string; body?: { calls?: Array<{ id: string }> } };
      if (body.operation === 'modelAliases') {
        return Response.json({ code, msg, data: null }, { status });
      }
      if (body.operation === 'procedureBatch') {
        const id = body.body?.calls?.[0]?.id ?? '1';
        return new Response(`${JSON.stringify({ id, envelope: { code: 0, msg: 'success', data: [modelItem] } })}\n`, {
          status: 200,
          headers: { 'content-type': 'application/x-ndjson; charset=utf-8' },
        });
      }
      if (body.operation === 'procedure') return reply([modelItem]);
      throw new Error(`unexpected broker operation: ${body.operation}`);
    }));
    const client = createRemoteSpaceClient({ endpoint: 'http://source.example.test', token: 'source-token', connectionId });
    try {
      await expect(client.listModels()).rejects.toMatchObject({ code, message: `${msg} (code ${code})` });
    } finally { await client.klient.close(); }
  });
});
