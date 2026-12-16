import { createServer, type Server } from 'node:http';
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

    const fetchedAfterPatch = await requestJson<Record<string, unknown>>('GET', '/api/model-aliases/ds');
    expect(fetchedAfterPatch.body.code).toBe(0);
    expect(fetchedAfterPatch.body.data['switch_mode']).toBeUndefined();

    const stale = await requestJson<Record<string, unknown>>('PATCH', '/api/model-aliases/ds', {
      primary_model: 'ds-a',
      base_revision: rev1,
    });
    expect(stale.body.code).toBe(ErrorCode.CONFIG_REVISION_CONFLICT);

    const setDefault = await requestJson<{ default_model: string; model: { id: string } }>('POST', '/api/models/ds:set_default');
    expect(setDefault.body.code).toBe(0);
    expect(setDefault.body.data.default_model).toBe('ds');
    expect(setDefault.body.data.model.id).toBe('ds-b');

    const fastAndSub = await requestJson<Record<string, unknown>>('POST', '/api/config', {
      fast_model: 'ds',
      subagent: { default_model: 'ds' },
    });
    expect(fastAndSub.body.code).toBe(0);

    const unbound = await requestJson<{ id: string; agent_config?: Record<string, unknown> }>('POST', '/api/sessions', {
      metadata: { cwd: workspaceDir },
    });
    expect(unbound.body.code).toBe(0);
    const unboundModels = await requestJson<{ current: Record<string, unknown> }>(
      'GET',
      `/api/sessions/${encodeURIComponent(unbound.body.data.id)}/models`,
    );
    expect(unboundModels.body.code).toBe(0);
    expect(unboundModels.body.data.current).toMatchObject({
      model: 'ds-b',
      model_name: 'DS Beta',
      model_binding: { kind: 'alias', ref: 'ds' },
    });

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

    const aliasAfterDelete = await requestJson<Record<string, unknown>>('GET', '/api/model-aliases/ds');
    expect(aliasAfterDelete.body.code).toBe(ErrorCode.MODEL_NOT_FOUND);

    const deletedScript = await requestJson<Record<string, unknown>>('DELETE', '/api/model-routing-scripts/router_main');
    expect(deletedScript.body.code).toBe(0);
    expect(deletedScript.body.data).toEqual({ deleted: true, id: 'router_main' });

    const scriptAfterDelete = await requestJson<Record<string, unknown>>('GET', '/api/model-routing-scripts/router_main');
    expect(scriptAfterDelete.body.code).toBe(ErrorCode.MODEL_NOT_FOUND);

    await server!.close();
    server = undefined;
    server = await startServer({
      hostIdentity: TEST_HOST_IDENTITY,
      host: '127.0.0.1',
      port: 0,
      homeDir: home,
      logLevel: 'silent',
    });
    base = `http://127.0.0.1:${server.port}`;

    const aliasesAfterRestart = await requestJson<{ items: unknown[] }>('GET', '/api/model-aliases');
    expect(aliasesAfterRestart.body.code).toBe(0);
    expect(aliasesAfterRestart.body.data.items).toEqual([]);

    const scriptsAfterRestart = await requestJson<{ items: unknown[] }>('GET', '/api/model-routing-scripts');
    expect(scriptsAfterRestart.body.code).toBe(0);
    expect(scriptsAfterRestart.body.data.items).toEqual([]);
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

  it('keeps alias repointing working after cold server restart and runs routing script on explicit turn 1 against a loopback provider', async () => {
    const requestedModels: string[] = [];
    const providerServer: Server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(raw) as { model?: string; stream?: boolean };
          if (typeof parsed.model === 'string') requestedModels.push(parsed.model);
          if (parsed.stream === true) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify({ id: 'cmpl-1', object: 'chat.completion.chunk', model: parsed.model ?? 'ds-a-remote', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ id: 'cmpl-1', object: 'chat.completion.chunk', model: parsed.model ?? 'ds-a-remote', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: 'cmpl-1',
            object: 'chat.completion',
            model: parsed.model ?? 'ds-a-remote',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          }));
        } catch {
          res.writeHead(400);
          res.end();
        }
      });
    });
    await new Promise<void>((resolve) => providerServer.listen(0, '127.0.0.1', () => resolve()));
    const providerPort = (providerServer.address() as { port: number }).port;
    const loopbackToml = [
      'default_model = "ds-a"',
      '',
      '[providers.mock]',
      'type = "openai"',
      'api_key = "sk-test"',
      `base_url = "http://127.0.0.1:${providerPort}/v1"`,
      '',
      '[models.ds-a]',
      'provider = "mock"',
      'model = "ds-a-remote"',
      'max_context_size = 128000',
      'display_name = "DS Alpha"',
      'capabilities = ["thinking"]',
      'support_efforts = ["low", "medium", "high"]',
      'default_effort = "high"',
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
      '[model_aliases.ds]',
      'strategy = "off"',
      'targets = [{ model = "ds-a", thinking_effort = "high" }, { model = "ds-b", thinking_effort = "low" }]',
      '',
      '[model_routing_scripts.pick_b]',
      `command = ${JSON.stringify(process.execPath)}`,
      'args = ["-e", "console.log(JSON.stringify({ model: \\"ds-b\\", thinking_effort: \\"low\\" }))"]',
      'timeout_ms = 5000',
      '',
      '[model_aliases.routed]',
      'strategy = "script"',
      'script = "pick_b"',
      'targets = [{ model = "ds-a" }, { model = "ds-b" }]',
      '',
    ].join('\n');

    const waitIdle = async (sessionId: string): Promise<void> => {
      for (let i = 0; i < 100; i += 1) {
        const status = await requestJson<{ busy: boolean }>('GET', `/api/sessions/${encodeURIComponent(sessionId)}/status`);
        if (status.body.code === 0 && !status.body.data.busy) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('Timed out waiting for session idle');
    };

    try {
      await boot(loopbackToml);

      const s1 = await requestJson<{ id: string }>('POST', '/api/sessions', {
        metadata: { cwd: workspaceDir },
        agent_config: { model: 'ds' },
      });
      expect(s1.body.code).toBe(0);
      const sid1 = s1.body.data.id;

      const turn1 = await requestJson<Record<string, unknown>>('POST', `/api/sessions/${encodeURIComponent(sid1)}/prompts`, {
        content: [{ type: 'text', text: 'first turn on ds' }],
      });
      expect(turn1.body.code).toBe(0);
      await waitIdle(sid1);
      expect(requestedModels).toEqual(['ds-a-remote']);

      await server!.close();
      server = undefined;
      server = await startServer({
        hostIdentity: TEST_HOST_IDENTITY,
        host: '127.0.0.1',
        port: 0,
        homeDir: home,
        logLevel: 'silent',
      });
      base = `http://127.0.0.1:${server.port}`;

      const repoint = await requestJson<Record<string, unknown>>('PATCH', '/api/model-aliases/ds', {
        primary_model: 'ds-b',
      });
      expect(repoint.body.code).toBe(0);

      const turn2 = await requestJson<Record<string, unknown>>('POST', `/api/sessions/${encodeURIComponent(sid1)}/prompts`, {
        content: [{ type: 'text', text: 'second turn after cold restore' }],
      });
      expect(turn2.body.code).toBe(0);
      await waitIdle(sid1);
      expect(requestedModels).toEqual(['ds-a-remote', 'ds-b-remote']);

      const afterColdTurn = await requestJson<{ current: Record<string, unknown> }>(
        'GET',
        `/api/sessions/${encodeURIComponent(sid1)}/models`,
      );
      expect(afterColdTurn.body.code).toBe(0);
      expect(afterColdTurn.body.data.current).toMatchObject({
        model: 'ds-b',
        model_binding: { kind: 'alias', ref: 'ds' },
      });

      const s2 = await requestJson<{ id: string }>('POST', '/api/sessions', {
        metadata: { cwd: workspaceDir },
      });
      expect(s2.body.code).toBe(0);
      const sid2 = s2.body.data.id;
      const scriptedTurn1 = await requestJson<Record<string, unknown>>('POST', `/api/sessions/${encodeURIComponent(sid2)}/prompts`, {
        model: 'routed',
        content: [{ type: 'text', text: 'scripted explicit turn 1' }],
      });
      expect(scriptedTurn1.body.code).toBe(0);
      await waitIdle(sid2);
      expect(requestedModels).toEqual(['ds-a-remote', 'ds-b-remote', 'ds-b-remote']);

      const s3 = await requestJson<{ id: string }>('POST', '/api/sessions', {
        metadata: { cwd: workspaceDir },
      });
      expect(s3.body.code).toBe(0);
      const sid3 = s3.body.data.id;
      const nativeExecTurn = await requestJson<Record<string, unknown>>('POST', `/api/sessions/${encodeURIComponent(sid3)}/prompts`, {
        execution: { executor: 'native' },
        model: 'routed',
        content: [{ type: 'text', text: 'native execution scripted turn' }],
      });
      expect(nativeExecTurn.body.code).toBe(0);
      await waitIdle(sid3);
      expect(requestedModels.at(-1)).toBe('ds-b-remote');

      const boundMismatch = await requestJson<Record<string, unknown>>('POST', `/api/sessions/${encodeURIComponent(sid3)}/prompts`, {
        model: 'ds',
        thinking: 'xhigh',
        content: [{ type: 'text', text: 'bound explicit alias effort mismatch' }],
      });
      expect(boundMismatch.body.code).toBe(0);
      await waitIdle(sid3);

      const enableConfirm = await requestJson<Record<string, unknown>>('POST', '/api/config', {
        model_switch: { alias_confirm: true },
      });
      expect(enableConfirm.body.code).toBe(0);
      const promoteBack = await requestJson<Record<string, unknown>>('PATCH', '/api/model-aliases/ds', {
        primary_model: 'ds-a',
      });
      expect(promoteBack.body.code).toBe(0);

      const countBeforeConfirm = requestedModels.length;
      const blockedWithPromptId = await requestJson<Record<string, unknown>>('POST', `/api/sessions/${encodeURIComponent(sid1)}/prompts`, {
        prompt_id: 'pid-confirm-live-1',
        content: [{ type: 'text', text: 'needs confirmation live' }],
      });
      expect(blockedWithPromptId.body.code).toBe(ErrorCode.VALIDATION_FAILED);
      expect((blockedWithPromptId.body as unknown as { details?: Record<string, unknown> }).details).toMatchObject({
        reason: 'model_switch_confirmation_required',
        alias: 'ds',
        fromModel: 'ds-b',
        toModel: 'ds-a',
      });
      expect(requestedModels.length).toBe(countBeforeConfirm);

      const confirmedSamePromptId = await requestJson<Record<string, unknown>>('POST', `/api/sessions/${encodeURIComponent(sid1)}/prompts`, {
        prompt_id: 'pid-confirm-live-1',
        confirm_alias_repoint: true,
        content: [{ type: 'text', text: 'needs confirmation live' }],
      });
      expect(confirmedSamePromptId.body.code).toBe(0);
      await waitIdle(sid1);
      expect(requestedModels.length).toBe(countBeforeConfirm + 1);
      expect(requestedModels.at(-1)).toBe('ds-a-remote');

      const promoteForDurable = await requestJson<Record<string, unknown>>('PATCH', '/api/model-aliases/ds', {
        primary_model: 'ds-b',
      });
      expect(promoteForDurable.body.code).toBe(0);

      const countBeforeDurable = requestedModels.length;
      const blockedDurable = await requestJson<Record<string, unknown>>('POST', `/api/sessions/${encodeURIComponent(sid1)}/prompts`, {
        admission: 'durable',
        prompt_id: 'pid-confirm-durable-1',
        content: [{ type: 'text', text: 'needs confirmation durable' }],
      });
      expect(blockedDurable.body.code).toBe(ErrorCode.VALIDATION_FAILED);
      expect((blockedDurable.body as unknown as { details?: Record<string, unknown> }).details).toMatchObject({
        reason: 'model_switch_confirmation_required',
        alias: 'ds',
        fromModel: 'ds-a',
        toModel: 'ds-b',
      });
      expect(requestedModels.length).toBe(countBeforeDurable);

      const confirmedDurable = await requestJson<Record<string, unknown>>('POST', `/api/sessions/${encodeURIComponent(sid1)}/prompts`, {
        admission: 'durable',
        prompt_id: 'pid-confirm-durable-1',
        confirm_alias_repoint: true,
        content: [{ type: 'text', text: 'needs confirmation durable' }],
      });
      expect(confirmedDurable.body.code).toBe(0);
      for (let i = 0; i < 100 && requestedModels.length < countBeforeDurable + 1; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await waitIdle(sid1);
      expect(requestedModels.length).toBe(countBeforeDurable + 1);
      expect(requestedModels.at(-1)).toBe('ds-b-remote');
    } finally {
      await new Promise<void>((resolve) => providerServer.close(() => resolve()));
    }
  });

  it('bypasses dead provider auth when scripted or promoted alias routes to an authenticated provider, projects alias preview effort, and allows CRUD beside malformed TOML siblings', async () => {
    const requestedModels: string[] = [];
    const providerServer: Server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        const parsed = JSON.parse(raw) as { model?: string; stream?: boolean };
        if (typeof parsed.model === 'string') requestedModels.push(parsed.model);
        if (parsed.stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ id: 'cmpl-2', object: 'chat.completion.chunk', model: parsed.model ?? 'live-remote', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: 'cmpl-2', object: 'chat.completion.chunk', model: parsed.model ?? 'live-remote', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'cmpl-2',
          object: 'chat.completion',
          model: parsed.model ?? 'live-remote',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        }));
      });
    });
    await new Promise<void>((resolve) => providerServer.listen(0, '127.0.0.1', () => resolve()));
    const providerPort = (providerServer.address() as { port: number }).port;

    const toml = [
      'default_model = "preview_low"',
      '',
      '[providers.dead_prov]',
      'type = "openai"',
      'base_url = "http://127.0.0.1:1/v1"',
      '',
      '[providers.live_prov]',
      'type = "openai"',
      'api_key = "sk-live"',
      `base_url = "http://127.0.0.1:${providerPort}/v1"`,
      '',
      '[models.m-dead]',
      'provider = "dead_prov"',
      'model = "dead-remote"',
      'max_context_size = 128000',
      'capabilities = ["thinking"]',
      'support_efforts = ["low", "high"]',
      'default_effort = "high"',
      '',
      '[models.m-live]',
      'provider = "live_prov"',
      'model = "live-remote"',
      'max_context_size = 128000',
      'capabilities = ["thinking"]',
      'support_efforts = ["low", "medium", "high"]',
      'default_effort = "high"',
      '',
      '[model_routing_scripts.pick_live]',
      `command = ${JSON.stringify(process.execPath)}`,
      'args = ["-e", "console.log(JSON.stringify({ model: \\"m-live\\" }))"]',
      'timeout_ms = 5000',
      '',
      '[model_aliases.preview_low]',
      'strategy = "off"',
      'targets = [{ model = "m-live", thinking_effort = "low" }]',
      '',
      '[model_aliases.cross_script]',
      'strategy = "script"',
      'script = "pick_live"',
      'targets = [{ model = "m-dead" }, { model = "m-live" }]',
      '',
      '[model_aliases.cross_promote]',
      'strategy = "off"',
      'targets = [{ model = "m-dead" }, { model = "m-live" }]',
      '',
      '[model_aliases.malformed_empty]',
      'strategy = "off"',
      'targets = []',
      '',
    ].join('\n');

    const waitIdle = async (sessionId: string): Promise<void> => {
      for (let i = 0; i < 100; i += 1) {
        const status = await requestJson<{ busy: boolean }>('GET', `/api/sessions/${encodeURIComponent(sessionId)}/status`);
        if (status.body.code === 0 && !status.body.data.busy) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('Timed out waiting for session idle');
    };

    try {
      await boot(toml);

      const createdSibling = await requestJson<Record<string, unknown>>('POST', '/api/model-aliases', {
        name: 'healthy_sibling',
        strategy: 'off',
        targets: [{ model: 'm-live' }],
      });
      expect(createdSibling.status).toBe(201);
      expect(createdSibling.body.code).toBe(0);

      const unbound = await requestJson<{ id: string }>('POST', '/api/sessions', {
        metadata: { cwd: workspaceDir },
      });
      expect(unbound.body.code).toBe(0);
      const unboundModels = await requestJson<{ current: Record<string, unknown> }>(
        'GET',
        `/api/sessions/${encodeURIComponent(unbound.body.data.id)}/models`,
      );
      expect(unboundModels.body.code).toBe(0);
      expect(unboundModels.body.data.current).toMatchObject({
        model: 'm-live',
        thinking_effort: 'low',
        model_binding: { kind: 'alias', ref: 'preview_low' },
      });

      const scriptedSession = await requestJson<{ id: string }>('POST', '/api/sessions', {
        metadata: { cwd: workspaceDir },
      });
      expect(scriptedSession.body.code).toBe(0);
      const scriptedPrompt = await requestJson<Record<string, unknown>>(
        'POST',
        `/api/sessions/${encodeURIComponent(scriptedSession.body.data.id)}/prompts`,
        {
          model: 'cross_script',
          content: [{ type: 'text', text: 'route past dead provider' }],
        },
      );
      expect(scriptedPrompt.body.code).toBe(0);
      await waitIdle(scriptedSession.body.data.id);
      expect(requestedModels).toEqual(['live-remote']);

      const promotedSession = await requestJson<{ id: string }>('POST', '/api/sessions', {
        metadata: { cwd: workspaceDir },
        agent_config: { model: 'cross_promote' },
      });
      expect(promotedSession.body.code).toBe(0);
      const promoteRes = await requestJson<Record<string, unknown>>('PATCH', '/api/model-aliases/cross_promote', {
        primary_model: 'm-live',
      });
      expect(promoteRes.body.code).toBe(0);

      const promotedPrompt = await requestJson<Record<string, unknown>>(
        'POST',
        `/api/sessions/${encodeURIComponent(promotedSession.body.data.id)}/prompts`,
        {
          content: [{ type: 'text', text: 'follow promoted live provider' }],
        },
      );
      expect(promotedPrompt.body.code).toBe(0);
      await waitIdle(promotedSession.body.data.id);
      expect(requestedModels).toEqual(['live-remote', 'live-remote']);
    } finally {
      await new Promise<void>((resolve) => providerServer.close(() => resolve()));
    }
  });
});
