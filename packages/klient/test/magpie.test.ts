import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { json } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createKlient } from '@kiki/klient/http';
import { runMagpie } from '../src/magpie';

const id = 'magpie-bridge';
const model = (name: string, source = 'here') => ({
  id: `${id}/${source}/${name}`, provider_id: id, protocol_source: 'plugin', remote_id: name,
  effective_protocol: 'openai', max_context_size: 16384,
});
const connection = { configured: true, auth: 'attribution', baseUrl: 'http://127.0.0.1:8000' };
const sourceId = 'plugin-quota:magpie-bridge/quotas/gateway';
const calls: string[] = [];
let enabled = true;
let readOnly = false;
let items: { id: string; reason: string; protocol?: string }[];
let published: ReturnType<typeof model>[];
let gatewayDefault: string | undefined;
let defaultModel: string | undefined;
let client: ReturnType<typeof createKlient>;
const server = createServer((req, res) => { void respond(req, res); });
async function respond(req: IncomingMessage, res: ServerResponse) {
  const path = req.url!;
  const body = req.method === 'POST' ? await json(req) as { action?: string; procedure?: { method: string }; params?: string[]; source_id?: string } : undefined;
  const operation = body?.procedure?.method ?? body?.action ?? path;
  calls.push(operation);
  let data: unknown;
  if (path === '/api/plugins/magpie-bridge/panels/connection/bridge') {
    data = { result: { ok: true, connection, details: { statusText: 'Gateway', source: 'here', items, readOnly } } };
  } else if (path === '/api/klient/call' && operation === 'listProviders') {
    data = [{ id, type: 'plugin', has_api_key: false, status: 'connected', default_model: gatewayDefault,
      models: published.map(item => item.id), plugin: { plugin_id: id, readiness: 'ready', model_count: published.length } }];
  } else if (path === '/api/klient/call' && operation === 'listModels') {
    data = published;
  } else if (path === '/api/klient/call' && operation === 'setDefaultModel') {
    defaultModel = body!.params?.[0];
    data = { default_model: defaultModel, model: published.find(item => item.id === defaultModel) };
  } else if (path === '/api/config') {
    data = { default_model: defaultModel };
  } else if (path === '/api/usage/provider-quotas' || (path === '/api/usage/provider-quotas/refresh' && body?.source_id === sourceId && enabled)) {
    data = { schema_version: '1', generated_at: new Date().toISOString(), sources: [{
      id: sourceId, label: 'Magpie', kind: 'provider', provider_id: id, account_label: 'Gateway',
      enabled, supported: true, status: enabled ? 'ready' : 'off', revision: 'current', refreshing: false,
      refresh_mode: 'explicit', auth: { action: 'open_plugin_panel', provider: id, plugin_id: id, panel_id: 'connection' },
      source: { label: 'Gateway' }, meters: [],
    }] };
  } else {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ code: 0, msg: 'OK', data, request_id: 'test' }));
}

beforeEach(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port');
  client = createKlient({ endpoint: `http://127.0.0.1:${address.port}`, token: 'test-owner', batch: false });
  items = ['one', 'two'].map(name => ({ id: name, reason: '', protocol: 'openai' }));
  published = [model('one'), model('two')];
  defaultModel = gatewayDefault = undefined;
  enabled = true;
  readOnly = false;
  calls.length = 0;
});
afterEach(async () => {
  await client.close();
  server.close();
  await once(server, 'close');
});
const connect = () => runMagpie(client, { action: 'connect', args: { mode: 'local' } });
const refresh = '/api/usage/provider-quotas/refresh';

describe('Magpie catalog handoff', () => {
  it('does not accept another gateway’s catalog even with identical wire names', async () => {
    published = [model('one', 'old'), model('two', 'old')];
    expect(await connect()).toMatchObject({ ok: false, state: 'unpublished' });
    expect(calls).not.toContain(refresh);
    expect(defaultModel).toBeUndefined();
  });
  it.each(['empty', 'read-only', 'pending'])('refreshes enabled quotas once without declaring %s chat-ready', async state => {
    readOnly = state === 'read-only';
    published = [];
    items = state === 'pending' ? [{ id: 'one', reason: 'Needs a context size' }] : [];
    expect(await connect()).toMatchObject({ ok: false, state });
    expect(calls.filter(call => call === refresh)).toHaveLength(1);
    expect(calls).not.toContain('setDefaultModel');
  });
  it('respects disabled quotas and an existing default', async () => {
    enabled = false;
    defaultModel = 'other/model';
    expect(await connect()).toMatchObject({ state: 'ready', defaultModel: 'other/model' });
    expect(calls).not.toContain(refresh);
    expect(calls).not.toContain('setDefaultModel');
  });
  it('applies only a published gateway default after the quota read', async () => {
    gatewayDefault = model('two').id;
    expect(await connect()).toMatchObject({ state: 'ready', defaultModel: gatewayDefault });
    expect(defaultModel).toBe(gatewayDefault);
    expect(calls.indexOf(refresh)).toBeGreaterThan(calls.indexOf('listModels'));
    expect(calls.indexOf('setDefaultModel')).toBeGreaterThan(calls.indexOf(refresh));
  });
  it('waits for an explicit choice and does not refresh twice or overwrite an intervening choice', async () => {
    expect(await connect()).toMatchObject({ state: 'choose' });
    expect(defaultModel).toBeUndefined();
    expect(await runMagpie(client, { action: 'select', model: model('one').id })).toMatchObject({ state: 'ready' });
    expect(await runMagpie(client, { action: 'select', model: model('two').id })).toMatchObject({ ok: false });
    expect(defaultModel).toBe(model('one').id);
    expect(calls.filter(call => call === refresh)).toHaveLength(1);
  });
});
