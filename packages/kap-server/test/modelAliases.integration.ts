import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ErrorCode } from '@kiki/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type RunningServer, startServer } from '../src/start';
import { authHeaders } from './helpers/auth';
import { TEST_HOST_IDENTITY } from './helpers/hostIdentity';

interface Envelope<T> {
  code: number;
  msg: string;
  data: T;
  request_id: string;
}

const BASE_TOML = [
  'default_model = "ds-a"',
  '',
  '[providers.mock]',
  'type = "openai"',
  'api_key = "sk-test"',
  'base_url = "https://api.example.test/v1"',
  '',
  '[models.ds-a]',
  'provider = "mock"',
  'model = "ds-a-remote"',
  'max_context_size = 128000',
  'display_name = "DS Alpha"',
  'capabilities = ["thinking"]',
  'support_efforts = ["low", "medium", "high"]',
  'default_effort = "high"',
  'switch_mode = "compact"',
  '',
  '[models.ds-b]',
  'provider = "mock"',
  'model = "ds-b-remote"',
  'max_context_size = 64000',
  'display_name = "DS Beta"',
  'capabilities = ["thinking"]',
  'support_efforts = ["low", "high"]',
  'default_effort = "low"',
  '',
  '[model_switch]',
  'default_mode = "fresh"',
  'confirm = true',
  'overflow_mode = "fresh"',
  'effort_mismatch = "clamp_down"',
  'alias_switch_mode = "direct"',
  'alias_confirm = false',
  '',
].join('\n');

describe('kap-server model aliases, routing scripts, and switch policy REST API', () => {
  let server: RunningServer | undefined;
  let home: string | undefined;
  let workspaceDir: string | undefined;
  let base: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'kiki-model-aliases-home-'));
    workspaceDir = await mkdtemp(join(tmpdir(), 'kiki-model-aliases-ws-'));
  });

  afterEach(async () => {
    if (server !== undefined) {
      await server.close();
      server = undefined;
    }
    if (home !== undefined) {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      home = undefined;
    }
    if (workspaceDir !== undefined) {
      await rm(workspaceDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      workspaceDir = undefined;
    }
  });

  async function boot(toml = BASE_TOML): Promise<void> {
    await writeFile(join(home!, 'config.toml'), toml, 'utf-8');
    server = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      logLevel: 'silent',
    });
    base = `http://127.0.0.1:${server.port}`;
  }

  async function requestJson<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: Envelope<T> }> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: authHeaders(server!, body === undefined ? undefined : { 'content-type': 'application/json' }),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Envelope<T> };
  }

  it('serves CRUD for /api/model-aliases and /api/model-routing-scripts, projects aliases[] in /api/models, and round-trips switch policies', async () => {
    await boot();

    const cfg = await requestJson<Record<string, unknown>>('GET', '/api/config');
    expect(cfg.body.code).toBe(0);
    expect(cfg.body.data['model_switch']).toMatchObject({
      default_mode: 'fresh',
      confirm: true,
      overflow_mode: 'fresh',
      effort_mismatch: 'clamp_down',
      alias_switch_mode: 'direct',
      alias_confirm: false,
    });

    const patchedCfg = await requestJson<Record<string, unknown>>('POST', '/api/config', {
      model_switch: {
        overflow_mode: 'compact',
        effort_mismatch: 'target_default',
        alias_switch_mode: 'compact',
        alias_confirm: true,
      },
    });
    expect(patchedCfg.body.code).toBe(0);
    expect(patchedCfg.body.data['model_switch']).toMatchObject({
      overflow_mode: 'compact',
      effort_mismatch: 'target_default',
      alias_switch_mode: 'compact',
      alias_confirm: true,
    });

    const scriptCreated = await requestJson<Record<string, unknown>>('POST', '/api/model-routing-scripts', {
      id: 'router_main',
      command: process.execPath,
      args: ['-e', 'console.log("{}")'],
      timeout_ms: 3000,
      env: { ROUTE_MODE: 'canary' },
    });
    expect(scriptCreated.status).toBe(201);
    expect(scriptCreated.body.code).toBe(0);
    expect(scriptCreated.body.data).toMatchObject({
      id: 'router_main',
      command: process.execPath,
      timeout_ms: 3000,
      env: { ROUTE_MODE: 'canary' },
    });

    const scriptsList = await requestJson<{ items: Array<Record<string, unknown>> }>('GET', '/api/model-routing-scripts');
    expect(scriptsList.body.code).toBe(0);
    expect(scriptsList.body.data.items).toHaveLength(1);

    const aliasCreated = await requestJson<Record<string, unknown>>('POST', '/api/model-aliases', {
      name: 'ds',
      strategy: 'script',
      script: 'router_main',
      switch_mode: 'compact',
      overflow_mode: 'fresh',
      effort_mismatch: 'clamp_down',
      targets: [
        { model: 'ds-a', thinking_effort: 'high' },
        { model: 'ds-b', thinking_effort: 'low' },
      ],
    });
    expect(aliasCreated.status).toBe(201);
    expect(aliasCreated.body.code).toBe(0);
    const rev1 = aliasCreated.body.data['revision'] as string;
    expect(typeof rev1).toBe('string');

    const collision = await requestJson<Record<string, unknown>>('POST', '/api/model-aliases', {
      name: 'ds-a',
      strategy: 'off',
      targets: [{ model: 'ds-a' }],
    });
    expect(collision.body.code).toBe(ErrorCode.VALIDATION_FAILED);

    const modelsList = await requestJson<{
      items: Array<Record<string, unknown>>;
      aliases?: Array<Record<string, unknown>>;
    }>('GET', '/api/models');
    expect(modelsList.body.code).toBe(0);
    expect(modelsList.body.data.items.find((item) => item['id'] === 'ds-a')).toMatchObject({
      switch_mode: 'compact',
    });
    expect(modelsList.body.data.aliases).toEqual([
      expect.objectContaining({
        name: 'ds',
        primary_model: 'ds-a',
        effective_effort: 'high',
        strategy: 'script',
        script: 'router_main',
        switch_mode: 'compact',
        overflow_mode: 'fresh',
        effort_mismatch: 'clamp_down',
        targets: [
          expect.objectContaining({ model: 'ds-a', max_context_size: 128000, resolved: true }),
          expect.objectContaining({ model: 'ds-b', max_context_size: 64000, resolved: true }),
        ],
      }),
    ]);

    const promoted = await requestJson<Record<string, unknown>>('PATCH', '/api/model-aliases/ds', {
      primary_model: 'ds-b',
      switch_mode: null,
      base_revision: rev1,
    });
    expect(promoted.body.code).toBe(0);
    expect((promoted.body.data['targets'] as Array<{ model: string }>)[0]?.model).toBe('ds-b');
    expect(promoted.body.data['switch_mode']).toBeUndefined();

    const stale = await requestJson<Record<string, unknown>>('PATCH', '/api/model-aliases/ds', {
      primary_model: 'ds-a',
      base_revision: rev1,
    });
    expect(stale.body.code).toBe(ErrorCode.CONFIG_REVISION_CONFLICT);

    const patchedModel = await requestJson<Record<string, unknown>>('PATCH', '/api/models/ds-a', {
      switch_mode: 'fresh',
    });
    expect(patchedModel.body.code).toBe(0);
    expect(patchedModel.body.data['switch_mode']).toBe('fresh');

    const clearedModel = await requestJson<Record<string, unknown>>('PATCH', '/api/models/ds-a', {
      switch_mode: null,
    });
    expect(clearedModel.body.code).toBe(0);
    expect(clearedModel.body.data['switch_mode']).toBeUndefined();

    const deletedAlias = await requestJson<Record<string, unknown>>('DELETE', '/api/model-aliases/ds');
    expect(deletedAlias.body.code).toBe(0);
    expect(deletedAlias.body.data).toEqual({ deleted: true, name: 'ds' });

    const deletedScript = await requestJson<Record<string, unknown>>('DELETE', '/api/model-routing-scripts/router_main');
    expect(deletedScript.body.code).toBe(0);
    expect(deletedScript.body.data).toEqual({ deleted: true, id: 'router_main' });
  });

  it('exposes model_binding on live and cold session reads for sessions bound to a virtual alias', async () => {
    await boot([
      BASE_TOML,
      '[model_aliases.ds]',
      'strategy = "off"',
      'targets = [{ model = "ds-a", thinking_effort = "high" }, { model = "ds-b" }]',
      '',
    ].join('\n'));

    const created = await requestJson<{ id: string; agent_config?: Record<string, unknown> }>('POST', '/api/sessions', {
      metadata: { cwd: workspaceDir },
      agent_config: { model: 'ds' },
    });
    expect(created.body.code).toBe(0);
    const sessionId = created.body.data.id;
    expect(created.body.data.agent_config).toMatchObject({
      model: 'ds-a',
      model_binding: {
        kind: 'alias',
        ref: 'ds',
      },
    });

    const liveModels = await requestJson<{ current: Record<string, unknown> }>(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionId)}/models`,
    );
    expect(liveModels.body.code).toBe(0);
    expect(liveModels.body.data.current).toMatchObject({
      model: 'ds-a',
      model_binding: {
        kind: 'alias',
        ref: 'ds',
      },
    });

    await server!.close();
    server = undefined;
    await boot([
      BASE_TOML,
      '[model_aliases.ds]',
      'strategy = "off"',
      'targets = [{ model = "ds-a", thinking_effort = "high" }, { model = "ds-b" }]',
      '',
    ].join('\n'));

    const coldSession = await requestJson<{ agent_config?: Record<string, unknown> }>(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionId)}`,
    );
    expect(coldSession.body.code).toBe(0);
    expect(coldSession.body.data.agent_config).toMatchObject({
      model: 'ds-a',
      model_binding: {
        kind: 'alias',
        ref: 'ds',
      },
    });

    const coldModels = await requestJson<{ current: Record<string, unknown> }>(
      'GET',
      `/api/sessions/${encodeURIComponent(sessionId)}/models`,
    );
    expect(coldModels.body.code).toBe(0);
    expect(coldModels.body.data.current).toMatchObject({
      model: 'ds-a',
      model_binding: {
        kind: 'alias',
        ref: 'ds',
      },
    });
  });
});
