import '#/app/requestGovernance/requestGovernanceService';
import '#/app/config/configService';
import '#/app/kosongConfig/kosongConfigService';
import '#/app/kosongConfig/modelCatalogMutationService';
import '#/kosong/model/modelService';
import '#/kosong/provider/providerService';
import '#/kosong/provider/protocolAdapterRegistry';
import '#/kosong/provider/bases/anthropic/index';
import '#/kosong/provider/bases/google-genai/index';
import '#/kosong/provider/bases/openai/index';
import '#/kosong/provider/providers/kimi/kimi.contrib';
import '#/kosong/provider/providers/standard.contrib';
import '#/kosong/model/catalogService';

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo, Socket } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NATIVE_TOOL_REDACTED_SENTINEL,
  createModelResponseSchema,
  createProviderResponseSchema,
  getModelResponseSchema,
  getProviderResponseSchema,
  listModelsResponseSchema,
  listProvidersResponseSchema,
  modelCatalogItemSchema as protocolModelCatalogItemSchema,
  patchModelRequestSchema,
  patchProviderRequestSchema,
  patchProviderResponseSchema,
  providerCatalogItemSchema as protocolProviderCatalogItemSchema,
  revisionConflictDetailsSchema,
  type NativeToolsConfig,
  type PatchModelRequest,
  type ResolvedRecipe,
} from '@kiki/protocol';

import { Error2 } from '#/errors';
import { Emitter, Event } from '#/_base/event';
import { createScopedTestHost, type ScopedTestHost } from '#/_base/di/test';
import { ILogService } from '#/_base/log/log';
import { IOAuthService } from '#/app/auth/auth';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { ConfigTarget, IConfigService } from '#/app/config/config';
import { LOCAL_CONFIG_KEY } from '#/app/config/configLayers';
import { IKosongConfigService } from '#/app/kosongConfig/kosongConfig';
import { IModelCatalogMutationService } from '#/app/kosongConfig/modelCatalogMutation';
import { IModelPromptReader } from '#/app/kosongConfig/modelPromptReader';
import { MODELS_SECTION, PROVIDERS_SECTION } from '#/app/kosongConfig/configSection';
import { HostRequestHeadersAdapter } from '#/app/kosongConfig/hostRequestHeadersAdapter';
import { snapshotRecipeModelSettings, recipeModelLeaves } from '#/app/recipes/recipeModelSettings';
import { ModelRecipeNativeToolsResolverService } from '#/app/recipes/modelRecipeNativeToolsResolverService';
import { composeRecipeLayers } from '#/app/recipes/recipeOverlay';
import { IRecipeService } from '#/app/recipes/recipes';
import {
  IModelCatalog,
  resolveModelNativeToolsLayers,
  toProtocolModel,
  toProtocolModelFallback,
  toProtocolProvider,
} from '#/kosong/model/catalog';
import { IModelRecipeNativeToolsResolver } from '#/kosong/model/modelRecipeSettingsResolver';
import type { ModelRecord, ModelsSection } from '#/kosong/model/model';
import { IModelOAuthTokens } from '#/kosong/model/modelOAuth';
import { IHostRequestHeaders } from '#/kosong/model/hostRequestHeaders';
import { ModelCatalogErrors } from '#/kosong/model/errors';
import { resolveToolPlan } from '#/agent/llmRequester/toolPlan';
import { IAtomicTomlDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { TomlAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { IFileSystemStorageService } from '#/persistence/interface/storage';

import { stubLog } from '../../_base/log/stubs';
import { stubBootstrap } from '../bootstrap/stubs';
import { stubAgentIdentity } from '../agentIdentity/stubs';
import { stubModelOAuthTokens, stubOAuthService } from '../../kosong/stubs';

const HOST_HEADERS = { 'User-Agent': 'native-tools-r1-test/1.0' };
const SENTINEL = NATIVE_TOOL_REDACTED_SENTINEL;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  const pending = cleanups.splice(0).toReversed();
  for (const cleanup of pending) {
    await cleanup();
  }
  vi.restoreAllMocks();
});

function hostHeadersPort(): IHostRequestHeaders {
  return new HostRequestHeadersAdapter(
    stubBootstrap('/tmp/native-tools-r1-home', {}, { requestHeaders: HOST_HEADERS }),
    stubAgentIdentity({ hostRequestHeaders: HOST_HEADERS }),
  );
}

function recipeOrigin(id: string) {
  return { source: 'user' as const, manifest_id: id, version: '1.0.0' };
}

function makeResolvedRecipe(id: string, model: Record<string, unknown>): ResolvedRecipe {
  return {
    revision: `revision-${id}`,
    name: id,
    branches: { main: { fields: {} }, sub: { fields: {} }, independent: { fields: {} } },
    dependencies: [],
    origins: [],
    model,
    model_origins: Object.fromEntries(recipeModelLeaves(model).map((key) => [key, recipeOrigin(id)])),
  };
}

interface Rig {
  host: ScopedTestHost;
  config: IConfigService;
  catalog: IModelCatalog;
  mutations: IModelCatalogMutationService;
  recipeNativeResolver: IModelRecipeNativeToolsResolver;
  storage: IFileSystemStorageService;
  readToml: () => Promise<string>;
}

async function createRig(
  initialToml?: string,
  recipeModels: Record<string, Record<string, unknown>> = {},
  options: {
    storage?: IFileSystemStorageService;
    homeDir?: string;
    recipeEmitter?: Emitter<void>;
  } = {},
): Promise<Rig> {
  const storage = options.storage ?? new InMemoryStorageService();
  const store = new TomlAtomicDocumentStore(storage);
  if (options.storage === undefined && initialToml !== undefined) {
    await store.setText('', 'config.toml', initialToml);
  }
  const recipeService = {
    onDidChange: options.recipeEmitter?.event ?? Event.None,
    resolve: vi.fn(async (ref: string) => {
      if (ref === 'broken-recipe') throw new Error('recipe package missing');
      return makeResolvedRecipe(ref, recipeModels[ref] ?? {});
    }),
  } as unknown as IRecipeService;
  const promptReader: IModelPromptReader = {
    _serviceBrand: undefined,
    read: async (_slot, refs) => refs.map((path) => ({ path, text: '' })),
  };
  const bootstrap = stubBootstrap(options.homeDir ?? '/tmp/native-tools-r1-home');
  const host = createScopedTestHost([
    [IFileSystemStorageService, storage],
    [IAtomicTomlDocumentStore, store],
    [ILogService, stubLog()],
    [IBootstrapService, bootstrap],
    [IModelOAuthTokens, stubModelOAuthTokens()],
    [IOAuthService, stubOAuthService()],
    [IHostRequestHeaders, hostHeadersPort()],
    [IRecipeService, recipeService],
    [IModelPromptReader, promptReader],
  ]);
  cleanups.push(async () => {
    await host.dispose();
  });
  const recipeNativeResolver = host.app.accessor.get(IModelRecipeNativeToolsResolver);
  const config = host.app.accessor.get(IConfigService);
  await config.ready;
  await host.app.accessor.get(IKosongConfigService).ready;
  const rig: Rig = {
    host,
    config,
    catalog: host.app.accessor.get(IModelCatalog),
    mutations: host.app.accessor.get(IModelCatalogMutationService),
    recipeNativeResolver,
    storage,
    readToml: async () => (await store.getText('', 'config.toml')) ?? '',
  };
  return rig;
}

interface LoopbackHandle {
  baseUrl: string;
  requests: Array<{ body: Record<string, unknown>; headers: IncomingMessage['headers']; url: string }>;
  close(): Promise<void>;
}

function completedTextEvents(text: string, responseId = 'resp_text_1'): Record<string, unknown>[] {
  return [
    { type: 'response.created', response: { id: responseId, status: 'in_progress', output: [] } },
    {
      type: 'response.completed',
      response: {
        id: responseId,
        status: 'completed',
        output: [
          { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] },
        ],
        usage: { input_tokens: 5, output_tokens: 3 },
      },
    },
  ];
}

async function startLoopback(): Promise<LoopbackHandle> {
  const requests: LoopbackHandle['requests'] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const raw = Buffer.concat(chunks);
      const bytes = req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw;
      const text = bytes.toString('utf8');
      const body = (text.length > 0 ? JSON.parse(text) : {}) as Record<string, unknown>;
      requests.push({ body, headers: req.headers, url: req.url ?? '/' });
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      for (const event of completedTextEvents('ok')) {
        res.write(`event: ${String(event['type'])}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      res.end();
    })().catch(() => res.destroy());
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const handle: LoopbackHandle = {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    async close() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  cleanups.push(() => handle.close());
  return handle;
}

async function sendModelRequest(rig: Rig, modelId: string, settings?: Record<string, unknown>) {
  const model = rig.catalog.get(modelId, settings);
  const declaredTools = model.requestParams?.['tools'];
  const legacyRequestParamsTools = Array.isArray(declaredTools)
    ? (declaredTools.filter(
        (entry) => typeof entry === 'object' && entry !== null && 'type' in entry,
      ) as readonly Readonly<Record<string, unknown>>[])
    : undefined;
  const toolPlan = resolveToolPlan({
    protocol: model.protocol,
    modelNativeTools: model.effectiveNativeTools ?? model.nativeTools,
    ...(legacyRequestParamsTools !== undefined ? { legacyRequestParamsTools } : {}),
    localTools: [],
  });
  const admittedNativeTypes = new Set(
    (toolPlan.nativePlan?.descriptors ?? []).flatMap((descriptor) =>
      [descriptor.rawType, descriptor.rawName, descriptor.policyName].filter((value): value is string => typeof value === 'string'),
    ),
  );
  const requestParams = model.protocol === 'openai_responses' && Array.isArray(declaredTools)
    ? {
        tools: toolPlan.nativePlan === undefined
          ? []
          : declaredTools.filter(
              (tool) =>
                typeof tool === 'object' && tool !== null && admittedNativeTypes.has(String((tool as { type?: unknown }).type)),
            ),
      }
    : undefined;
  const events: unknown[] = [];
  for await (const event of rig.catalog.getRequester(modelId, settings).request(
    {
      systemPrompt: 'test-system',
      tools: [],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }], toolCalls: [] }],
    },
    undefined,
    {
      attribution: {
        logicalRequestId: `req-${modelId}-${events.length}-${Date.now()}`,
        sessionId: 'sess-r1',
        agentId: 'main',
        purpose: 'test',
        waitBudget: { waitedMs: 0 },
      },
      ...(requestParams !== undefined ? { requestParams } : {}),
      ...(toolPlan.nativePlan !== undefined ? { nativeTools: toolPlan.nativePlan } : {}),
    },
  )) {
    events.push(event);
  }
  return { model, toolPlan, events };
}

async function persistedSecretsText(rig: Rig): Promise<string> {
  const configText = await rig.readToml();
  const credBytes = await rig.storage.read('', 'credentials/credentials.toml');
  const credText = credBytes === undefined ? '' : new TextDecoder().decode(credBytes);
  return `${configText}\n${credText}`;
}

function zodIssuePaths(error: unknown): string[] {
  const details = (error as { details?: { issues?: unknown } } | undefined)?.details;
  const issues = Array.isArray(details?.issues) ? details!.issues! : [];
  return issues.flatMap((item) =>
    typeof item === 'object' && item !== null && typeof (item as { path?: unknown }).path === 'string'
      ? [(item as { path: string }).path]
      : [],
  );
}

describe('F4 entry-level validation isolation and raw bad config preservation', () => {
  it('survives real disk config.toml cold start, unrelated model/provider writes, and cold restart without touching bad entries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kiki-nt-r1-f4-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const configPath = join(dir, 'config.toml');

    const badPBlock = [
      '# bad provider P comment anchor',
      '[providers.badP]',
      'type = "openai_responses"',
      'base_url = "https://bad-p.example.test/v1"',
      '',
      '[providers.badP.native_tools]',
      'anthropic = { tools = [ { type = "web_search_20250305" } ], local_policy = "bogus-p" }',
      '',
      '',
    ].join('\n');
    const badABlock = [
      '[models.badA]',
      'provider = "goodP"',
      'model = "bad-a-remote"',
      'max_context_size = 64000',
      '',
      '# keep-this-bad-entry-comment',
      '[models.badA.native_tools]',
      'anthropic = [ { type = "web_search_20250305", max_uses = 3, local_policy = "bogus" } ]',
      '',
      '',
    ].join('\n');
    const originalToml = [
      '# user config header comment',
      'default_model = "goodB"',
      '',
      '[providers.goodP]',
      'type = "openai_responses"',
      'api_key = "sk-good-key"',
      'base_url = "https://good.example.test/v1"',
      '',
      badPBlock,
      badABlock,
      '[models.goodB]',
      'provider = "goodP"',
      'model = "good-b-remote"',
      'max_context_size = 128000',
      'display_name = "Good B Original"',
      '',
    ].join('\n');
    expect(originalToml).toContain(badPBlock);
    expect(originalToml).toContain(badABlock);
    await writeFile(configPath, originalToml, 'utf8');

    const rig1 = await createRig(undefined, {}, {
      storage: new FileStorageService(dir),
      homeDir: dir,
    });
    expect(rig1.config.diagnostics()).toEqual(expect.arrayContaining([
      expect.objectContaining({ domain: MODELS_SECTION, message: expect.stringContaining("Ignored invalid [models] entry 'badA'") }),
      expect.objectContaining({ domain: PROVIDERS_SECTION, message: expect.stringContaining("Ignored invalid [providers] entry 'badP'") }),
    ]));
    expect(rig1.config.diagnostics().find((d) => d.message.includes("entry 'badA'"))?.message).toContain('local_policy');
    const userModelsBefore = rig1.config.inspect<ModelsSection>(MODELS_SECTION).userValue ?? {};
    expect(userModelsBefore['badA']?.nativeTools?.['anthropic']).toEqual([
      { type: 'web_search_20250305', max_uses: 3, local_policy: 'bogus' },
    ]);
    expect((rig1.config.get<ModelsSection>(MODELS_SECTION))['badA']).toBeUndefined();
    expect((rig1.config.get<ModelsSection>(MODELS_SECTION))['goodB']).toBeDefined();

    await rig1.mutations.updateModel('goodB', { display_name: 'Good B Renamed' });
    await rig1.mutations.updateProvider('goodP', { base_url: 'https://good-updated.example.test/v1' });
    await rig1.config.set(MODELS_SECTION, { goodB: { parameters: { temperature: 0.25 } } });
    await rig1.mutations.updateModel('goodB', { native_tools: { openai_responses: [{ type: 'image_generation' }] } });

    await rig1.host.dispose();
    cleanups.push(() => undefined);

    const afterToml = await readFile(configPath, 'utf8');
    expect(afterToml).toContain(badPBlock);
    expect(afterToml).toContain(badABlock);
    expect(afterToml).not.toContain('Good B Original');
    expect(afterToml).toContain('Good B Renamed');
    expect(afterToml).toContain('https://good-updated.example.test/v1');
    expect(afterToml).toContain('temperature = 0.25');
    const parsedAfter = parseToml(afterToml) as { models: Record<string, Record<string, any>> };
    expect(parsedAfter.models['badA']?.['native_tools']).toEqual({
      anthropic: [{ type: 'web_search_20250305', max_uses: 3, local_policy: 'bogus' }],
    });

    const rig2 = await createRig(undefined, {}, {
      storage: new FileStorageService(dir),
      homeDir: dir,
    });
    const coldModels = rig2.config.get<ModelsSection>(MODELS_SECTION);
    expect(coldModels['goodB']?.displayName).toBe('Good B Renamed');
    expect(coldModels['goodB']?.parameters?.temperature).toBe(0.25);
    expect(coldModels['badA']).toBeUndefined();
    expect((rig2.config.inspect<ModelsSection>(MODELS_SECTION).userValue ?? {})['badA']?.nativeTools).toEqual({
      anthropic: [{ type: 'web_search_20250305', max_uses: 3, local_policy: 'bogus' }],
    });
    expect(rig2.config.diagnostics()).toEqual(expect.arrayContaining([
      expect.objectContaining({ domain: MODELS_SECTION, message: expect.stringContaining("Ignored invalid [models] entry 'badA'") }),
      expect.objectContaining({ domain: PROVIDERS_SECTION, message: expect.stringContaining("Ignored invalid [providers] entry 'badP'") }),
    ]));

    await expect(rig2.mutations.readModel('badA')).rejects.toMatchObject({ code: 'model.not_found' });

    const badSlotPatch = await rig2.mutations.updateModel('badA', {
      native_tools: { anthropic: [{ type: 'web_search_20250305', local_policy: 'still-bogus' as never }] },
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(badSlotPatch).toBeInstanceOf(Error2);
    expect((badSlotPatch as Error2).code).toBe('config.invalid');
    expect((badSlotPatch as Error2).message).toContain('local_policy');
    expect(zodIssuePaths(badSlotPatch).some((p) => p.includes('local_policy'))).toBe(true);

    const unrelatedBadAPatch = await rig2.mutations.updateModel('badA', { display_name: 'Should Not Save' }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(unrelatedBadAPatch).toBeInstanceOf(Error2);
    expect((unrelatedBadAPatch as Error2).code).toBe('config.invalid');
    expect((unrelatedBadAPatch as Error2).code).not.toBe(ModelCatalogErrors.codes.REVISION_CONFLICT);
    expect(zodIssuePaths(unrelatedBadAPatch).some((p) => p.includes('badA') || p.includes('nativeTools'))).toBe(true);
    expect(zodIssuePaths(unrelatedBadAPatch).some((p) => p.includes('local_policy'))).toBe(true);

    const badProviderSlotPatch = await rig2.mutations.updateProvider('badP', {
      native_tools: { anthropic: { tools: [{ type: 'web_search_20250305' }], local_policy: 'still-bogus-p' as never } },
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(badProviderSlotPatch).toBeInstanceOf(Error2);
    expect((badProviderSlotPatch as Error2).code).toBe('config.invalid');
    expect(zodIssuePaths(badProviderSlotPatch).some((p) => p.includes('local_policy'))).toBe(true);

    const badProviderFieldPatch = await rig2.mutations.updateProvider('badP', {
      base_url: 'https://bad-p-should-not-save.example.test/v1',
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(badProviderFieldPatch).toBeInstanceOf(Error2);
    expect((badProviderFieldPatch as Error2).code).toBe('config.invalid');
    expect(zodIssuePaths(badProviderFieldPatch).some((p) => p.includes('nativeTools'))).toBe(true);
    expect(zodIssuePaths(badProviderFieldPatch).some((p) => p.includes('local_policy'))).toBe(true);

    const untouchedAfterRejects = await readFile(configPath, 'utf8');
    expect(untouchedAfterRejects).toContain(badPBlock);
    expect(untouchedAfterRejects).toContain(badABlock);
    expect(untouchedAfterRejects).not.toContain('Should Not Save');
    expect(untouchedAfterRejects).not.toContain('bad-p-should-not-save');

    const fixedA = await rig2.mutations.updateModel('badA', {
      native_tools: { anthropic: [{ type: 'web_search_20250305', local_policy: 'coexist', max_uses: 5 }] },
    });
    expect(getModelResponseSchema.parse(fixedA).native_tools?.['anthropic']).toEqual([
      { type: 'web_search_20250305', local_policy: 'coexist', max_uses: 5 },
    ]);
    const fixedP = await rig2.mutations.updateProvider('badP', {
      native_tools: { anthropic: { tools: [{ type: 'web_search_20250305' }], local_policy: 'replace' } },
    });
    expect(getProviderResponseSchema.parse(fixedP).native_tools?.['anthropic']).toEqual({
      tools: [{ type: 'web_search_20250305' }],
      local_policy: 'replace',
    });
    await rig2.config.reload();
    expect(rig2.config.diagnostics().some((d) => d.message.includes("entry 'badA'") || d.message.includes("entry 'badP'"))).toBe(false);
    expect(rig2.config.get<ModelsSection>(MODELS_SECTION)['badA']).toBeDefined();
  });

  it('isolates unchanged bad entries across set, replace, replaceSections, Memory and Local targets while rejecting new or modified bad entries', async () => {
    const toml = [
      '[providers.goodP]',
      'type = "openai"',
      'api_key = "sk-good"',
      '',
      '[models.badA]',
      'provider = "goodP"',
      'model = "bad-a"',
      'max_context_size = 1000',
      'native_tools = { anthropic = [ { type = "web_search_20250305", local_policy = "bogus" } ] }',
      '',
      '[models.goodB]',
      'provider = "goodP"',
      'model = "good-b"',
      'max_context_size = 2000',
      '',
    ].join('\n');
    const rig = await createRig(toml);

    await rig.config.set(MODELS_SECTION, { goodB: { displayName: 'via-set' } });
    expect(await rig.readToml()).toContain('local_policy = "bogus"');
    expect(rig.config.get<ModelsSection>(MODELS_SECTION)['goodB']?.displayName).toBe('via-set');

    const userModels = rig.config.inspect<ModelsSection>(MODELS_SECTION).userValue!;
    await rig.config.replaceSections({ [MODELS_SECTION]: { ...userModels, goodB: { ...userModels['goodB']!, displayName: 'via-replace-sections' } } });
    await rig.config.replace(MODELS_SECTION, { ...userModels });
    expect((await rig.readToml()).match(/local_policy = "bogus"/g)?.length).toBe(1);

    await expect(rig.config.set(MODELS_SECTION, {
      freshBad: { provider: 'goodP', model: 'fresh', maxContextSize: 100, nativeTools: { anthropic: [{ type: 'web_search_20250305', local_policy: 'nope' as never }] } },
    })).rejects.toThrow(/local_policy/);
    await expect(rig.config.replaceSections({
      [MODELS_SECTION]: { ...userModels, goodB: { ...userModels['goodB']!, serviceTier: 'invalid-tier' as never } },
    })).rejects.toThrow();

    await rig.config.set(MODELS_SECTION, { goodB: { displayName: 'mem-name' } }, ConfigTarget.Memory);
    expect(rig.config.get<ModelsSection>(MODELS_SECTION)['goodB']?.displayName).toBe('mem-name');
    await expect(rig.config.replace(MODELS_SECTION, userModels, ConfigTarget.Memory)).rejects.toThrow();
    await rig.config.replace(MODELS_SECTION, { goodB: userModels['goodB']! }, ConfigTarget.Memory);

    await rig.config.set(MODELS_SECTION, { goodB: { displayName: 'local-name' } }, ConfigTarget.Local);
    const localToml = (await rig.storage.read('', LOCAL_CONFIG_KEY));
    expect(localToml === undefined ? '' : new TextDecoder().decode(localToml)).toContain('local-name');
    expect(await rig.readToml()).toContain('local_policy = "bogus"');
  });
});

describe('F12 native_tools precedence and cross-surface consistency', () => {
  it('keeps recipe priority and sources identical across readModel, listModels and bound runtime Model, and gates outbound image_generation over loopback HTTP', async () => {
    const server = await startLoopback();
    const recipeEmitter = new Emitter<void>();
    cleanups.push(() => recipeEmitter.dispose());
    const recipeModels: Record<string, Record<string, unknown>> = {
      'recipe-a': {
        nativeTools: { openai_responses: [] },
        parameters: { temperature: 0.3 },
      },
    };
    const toml = [
      '[providers.gw]',
      'type = "openai_responses"',
      'api_key = "sk-test-loopback"',
      `base_url = "${server.baseUrl}"`,
      '',
      '[models.m]',
      'provider = "gw"',
      'model = "gpt-test-model"',
      'max_context_size = 200000',
      'recipe = "recipe-a"',
      '',
      '[models.m.native_tools]',
      'anthropic = [ { type = "web_search_20250305", max_uses = 3 } ]',
      '',
      '[models.m.overrides.native_tools]',
      'openai_responses = [ { type = "image_generation" } ]',
      '"google-genai" = [ { googleSearch = {} } ]',
      '',
      '[models.m.overrides.request_params]',
      'temperature = 0.8',
      '',
    ].join('\n');
    const rig = await createRig(toml, recipeModels, { recipeEmitter });

    const detail = await rig.mutations.readModel('m');
    expect(detail.issues.some((issue) => issue.code === 'recipe-unavailable')).toBe(false);
    expect(detail.native_tools?.['anthropic']).toEqual([{ type: 'web_search_20250305', max_uses: 3 }]);
    expect(detail.effective_native_tools).toEqual({
      openai_responses: [],
      anthropic: [{ type: 'web_search_20250305', max_uses: 3 }],
      'google-genai': [{ googleSearch: {} }],
    });
    expect(detail.native_tool_sources).toEqual({
      openai_responses: 'recipe',
      anthropic: 'model',
      'google-genai': 'override',
    });
    expect(detail.effective_parameters['temperature']).toBe(0.8);
    expect(detail.recipe_model_binding?.model_origins['nativeTools.openai_responses']).toEqual(recipeOrigin('recipe-a'));

    const listed = await rig.catalog.listModels();
    const row = listed.find((item) => item.id === 'm')!;
    expect(row.native_tools).toEqual(detail.native_tools);
    expect(row.effective_native_tools).toEqual(detail.effective_native_tools);
    expect(row.native_tool_sources).toEqual(detail.native_tool_sources);
    expect(listModelsResponseSchema.parse({ items: listed }).items.find((item) => item.id === 'm')).toBeDefined();
    expect(getModelResponseSchema.parse(detail).id).toBe('m');

    const record = (rig.config.get<ModelsSection>(MODELS_SECTION))['m']!;
    const composed = composeRecipeLayers(
      [{ surface: 'model', installation_id: 'recipe-a', resolved: makeResolvedRecipe('recipe-a', recipeModels['recipe-a']!) }],
      record.overrides,
    )!;
    expect(composed.model['nativeTools']).toEqual({ openai_responses: [] });
    const modelSettings = snapshotRecipeModelSettings(record, composed.model);
    expect(modelSettings['nativeTools']).toEqual({ openai_responses: [] });
    const boundModel = rig.catalog.get('m', modelSettings);
    expect(boundModel.effectiveNativeTools).toEqual(detail.effective_native_tools);
    expect(boundModel.nativeToolSources).toEqual(detail.native_tool_sources);

    const profileLayer = {
      surface: 'profile' as const,
      installation_id: 'profile-recipe',
      resolved: makeResolvedRecipe('profile-recipe', { nativeTools: { openai_responses: [{ type: 'web_search' }] }, thinkingEffort: 'high' }),
    };
    const modelLayer = {
      surface: 'model' as const,
      installation_id: 'recipe-a',
      resolved: makeResolvedRecipe('recipe-a', recipeModels['recipe-a']!),
    };
    const multi = composeRecipeLayers([modelLayer, profileLayer], record.overrides)!;
    expect(multi.model['nativeTools']).toEqual({ openai_responses: [{ type: 'web_search' }] });
    expect(multi.model_origins['nativeTools.openai_responses']).toEqual(recipeOrigin('profile-recipe'));
    const localOnly = composeRecipeLayers([modelLayer], record.overrides)!;
    expect((localOnly.model['parameters'] as Record<string, unknown>)['temperature']).toBe(0.8);
    expect(((localOnly.model['requestParams'] as Record<string, unknown>) ?? {})['temperature']).toBe(0.8);
    expect(localOnly.model_origins['parameters.temperature']).toBeUndefined();

    const beforeOn = server.requests.length;
    await sendModelRequest(rig, 'm', modelSettings);
    expect(server.requests.length).toBe(beforeOn + 1);
    const bodyOn = server.requests[beforeOn]!.body;
    const toolsOn = (bodyOn['tools'] as Record<string, unknown>[] | undefined) ?? [];
    expect(toolsOn.some((tool) => tool['type'] === 'image_generation')).toBe(false);
    expect(JSON.stringify(toolsOn)).not.toContain('image_generation');

    recipeModels['recipe-a'] = {
      nativeTools: { openai_responses: [{ type: 'code_interpreter' }] },
      parameters: { temperature: 0.3 },
    };
    recipeEmitter.fire();
    const rowHot = (await rig.catalog.listModels()).find((item) => item.id === 'm')!;
    expect(rowHot.effective_native_tools?.['openai_responses']).toEqual([{ type: 'code_interpreter' }]);
    expect(rowHot.native_tool_sources?.['openai_responses']).toBe('recipe');
    expect(rowHot.effective_native_tools).toEqual((await rig.mutations.readModel('m')).effective_native_tools);

    await rig.mutations.updateModel('m', { recipe: 'off' });
    const detailOff = await rig.mutations.readModel('m');
    expect(detailOff.effective_native_tools).toEqual({
      openai_responses: [{ type: 'image_generation' }],
      anthropic: [{ type: 'web_search_20250305', max_uses: 3 }],
      'google-genai': [{ googleSearch: {} }],
    });
    expect(detailOff.native_tool_sources).toEqual({
      openai_responses: 'override',
      anthropic: 'model',
      'google-genai': 'override',
    });
    const rowOff = (await rig.catalog.listModels()).find((item) => item.id === 'm')!;
    expect(rowOff.effective_native_tools).toEqual(detailOff.effective_native_tools);
    expect(rowOff.native_tool_sources).toEqual(detailOff.native_tool_sources);
    const offRuntime = rig.catalog.get('m');
    expect(offRuntime.effectiveNativeTools).toEqual(detailOff.effective_native_tools);
    expect(offRuntime.nativeToolSources).toEqual(detailOff.native_tool_sources);

    const beforeOff = server.requests.length;
    await sendModelRequest(rig, 'm');
    expect(server.requests.length).toBe(beforeOff + 1);
    const toolsOff = server.requests[beforeOff]!.body['tools'] as Record<string, unknown>[];
    expect(toolsOff).toEqual([{ type: 'image_generation' }]);
  });

  it('never resurrects model request_params.tools through an unrelated Recipe across readModel, listModels, snapshot binding and loopback HTTP', async () => {
    const legacyTools = [{ type: 'web_search' }];
    const cases: Array<{
      name: string;
      overrideOpenai: Array<Record<string, unknown>>;
      recipeModel: Record<string, unknown>;
      modelRequestParams?: Record<string, unknown>;
      overrideRequestParams?: Record<string, unknown>;
      expectedOpenai: Array<Record<string, unknown>>;
      expectedSource: string;
      expectedSnapshotRequestParams?: Record<string, unknown>;
    }> = [
      {
        name: 'empty override slot with recipe parameters.temperature',
        overrideOpenai: [],
        recipeModel: { parameters: { temperature: 0.3 } },
        modelRequestParams: { tools: legacyTools },
        expectedOpenai: [],
        expectedSource: 'override',
        expectedSnapshotRequestParams: undefined,
      },
      {
        name: 'empty override slot with empty recipe model',
        overrideOpenai: [],
        recipeModel: {},
        modelRequestParams: { tools: legacyTools },
        expectedOpenai: [],
        expectedSource: 'override',
        expectedSnapshotRequestParams: undefined,
      },
      {
        name: 'image_generation override slot with recipe parameters.temperature',
        overrideOpenai: [{ type: 'image_generation' }],
        recipeModel: { parameters: { temperature: 0.3 } },
        modelRequestParams: { tools: legacyTools },
        expectedOpenai: [{ type: 'image_generation' }],
        expectedSource: 'override',
        expectedSnapshotRequestParams: undefined,
      },
      {
        name: 'image_generation override slot with empty recipe model',
        overrideOpenai: [{ type: 'image_generation' }],
        recipeModel: {},
        modelRequestParams: { tools: legacyTools },
        expectedOpenai: [{ type: 'image_generation' }],
        expectedSource: 'override',
        expectedSnapshotRequestParams: undefined,
      },
      {
        name: 'preserves non-tool requestParams without legacy tools',
        overrideOpenai: [],
        recipeModel: { parameters: { temperature: 0.3 } },
        modelRequestParams: { tools: legacyTools, temperature: 0.4 },
        expectedOpenai: [],
        expectedSource: 'override',
        expectedSnapshotRequestParams: { temperature: 0.4 },
      },
      {
        name: 'preserves override non-tool requestParams and drops override legacy tools from snapshot',
        overrideOpenai: [{ type: 'image_generation' }],
        recipeModel: { parameters: { temperature: 0.3 } },
        modelRequestParams: { tools: legacyTools, temperature: 0.4 },
        overrideRequestParams: { temperature: 0.8 },
        expectedOpenai: [{ type: 'image_generation' }],
        expectedSource: 'override',
        expectedSnapshotRequestParams: { temperature: 0.8 },
      },
    ];

    for (const scenario of cases) {
      const server = await startLoopback();
      const recipeEmitter = new Emitter<void>();
      cleanups.push(() => recipeEmitter.dispose());
      const recipeModels: Record<string, Record<string, unknown>> = {
        'bound-recipe': scenario.recipeModel,
      };
      const toml = stringifyToml({
        providers: {
          gw: { type: 'openai_responses', api_key: 'sk-loopback', base_url: server.baseUrl },
        },
        models: {
          m: {
            provider: 'gw',
            model: 'gpt-test-model',
            max_context_size: 200000,
            recipe: 'bound-recipe',
            ...(scenario.modelRequestParams !== undefined ? { request_params: scenario.modelRequestParams } : {}),
            overrides: {
              native_tools: { openai_responses: scenario.overrideOpenai },
              ...(scenario.overrideRequestParams !== undefined ? { request_params: scenario.overrideRequestParams } : {}),
            },
          },
        },
      });
      const rig = await createRig(toml, recipeModels, { recipeEmitter });
      expect(rig.recipeNativeResolver).toBeInstanceOf(ModelRecipeNativeToolsResolverService);

      const assertAllViews = async (): Promise<void> => {
        const detail = await rig.mutations.readModel('m');
        expect(getModelResponseSchema.parse(detail).id).toBe('m');
        expect(detail.issues.some((issue) => issue.code === 'recipe-unavailable')).toBe(false);
        expect(detail.effective_native_tools?.openai_responses).toEqual(scenario.expectedOpenai);
        expect(detail.native_tool_sources?.openai_responses).toBe(scenario.expectedSource);

        const listed = await rig.catalog.listModels();
        const listParsed = listModelsResponseSchema.parse({ items: listed });
        const row = listParsed.items.find((item) => item.id === 'm')!;
        expect(row.effective_native_tools).toEqual(detail.effective_native_tools);
        expect(row.native_tool_sources).toEqual(detail.native_tool_sources);

        const record = (rig.config.get<ModelsSection>(MODELS_SECTION))['m']!;
        const composed = composeRecipeLayers(
          [{ surface: 'model', installation_id: 'bound-recipe', resolved: makeResolvedRecipe('bound-recipe', recipeModels['bound-recipe']!) }],
          record.overrides,
        )!;
        const snapshot = snapshotRecipeModelSettings(record, composed.model);

        if (scenario.expectedSource === 'override') {
          expect(snapshot['nativeTools']).toBeUndefined();
          if (scenario.expectedSnapshotRequestParams === undefined) {
            expect(snapshot['requestParams']).toBeUndefined();
          } else {
            expect(snapshot['requestParams']).toEqual(scenario.expectedSnapshotRequestParams);
          }
          expect((composed.model['requestParams'] as Record<string, unknown> | undefined) ?? {}).not.toHaveProperty('tools');
        }

        const boundModel = rig.catalog.get('m', snapshot);
        expect(boundModel.effectiveNativeTools).toEqual(detail.effective_native_tools);
        expect(boundModel.nativeToolSources).toEqual(detail.native_tool_sources);

        const composedBound = rig.catalog.get('m', composed.model);
        expect(composedBound.effectiveNativeTools).toEqual(detail.effective_native_tools);
        expect(composedBound.nativeToolSources).toEqual(detail.native_tool_sources);

        const directLayers = resolveModelNativeToolsLayers(record, undefined, composed.model);
        expect(directLayers.effective?.openai_responses).toEqual(scenario.expectedOpenai);
        expect(directLayers.sources.openai_responses).toBe(scenario.expectedSource);

        const resolverSettings = await rig.recipeNativeResolver.resolveModelRecipeNativeSettings('m', record);
        if (scenario.expectedSource === 'override') {
          expect((resolverSettings?.['requestParams'] as Record<string, unknown> | undefined) ?? {}).not.toHaveProperty('tools');
        }
        const resolverBound = rig.catalog.get('m', resolverSettings);
        expect(resolverBound.effectiveNativeTools).toEqual(detail.effective_native_tools);
        expect(resolverBound.nativeToolSources).toEqual(detail.native_tool_sources);

        for (const settings of [snapshot, composed.model, resolverSettings]) {
          const before = server.requests.length;
          await sendModelRequest(rig, 'm', settings);
          expect(server.requests.length).toBe(before + 1);
          const body = server.requests[before]!.body;
          const wireTools = (body['tools'] as Array<Record<string, unknown>> | undefined) ?? [];
          expect(wireTools).toEqual(scenario.expectedOpenai);
          if (!scenario.expectedOpenai.some((tool) => tool['type'] === 'web_search')) {
            expect(JSON.stringify(body)).not.toContain('web_search');
          }
        }
      };

      await assertAllViews();

      recipeModels['bound-recipe'] = { nativeTools: { openai_responses: [{ type: 'code_interpreter' }] } };
      recipeEmitter.fire();
      const hotRow = (await rig.catalog.listModels()).find((item) => item.id === 'm')!;
      expect(hotRow.effective_native_tools?.openai_responses).toEqual([{ type: 'code_interpreter' }]);
      expect(hotRow.native_tool_sources?.openai_responses).toBe('recipe');
      const hotDetail = await rig.mutations.readModel('m');
      expect(hotDetail.effective_native_tools).toEqual(hotRow.effective_native_tools);
      expect(hotDetail.native_tool_sources).toEqual(hotRow.native_tool_sources);

      recipeModels['bound-recipe'] = scenario.recipeModel;
      recipeEmitter.fire();
      await assertAllViews();
    }
  });

  it('keeps explicit Recipe requestParams.tools working as legacy recipe override with source recipe and web_search on the wire', async () => {
    const server = await startLoopback();
    const recipeModels = {
      'legacy-recipe': {
        requestParams: { tools: [{ type: 'web_search' }] },
        parameters: { temperature: 0.3 },
      },
    };
    const toml = stringifyToml({
      providers: {
        gw: { type: 'openai_responses', api_key: 'sk-loopback', base_url: server.baseUrl },
      },
      models: {
        m: {
          provider: 'gw',
          model: 'gpt-test-model',
          max_context_size: 200000,
          recipe: 'legacy-recipe',
          request_params: { tools: [{ type: 'x_search' }] },
          overrides: {
            native_tools: { openai_responses: [{ type: 'image_generation' }] },
            request_params: { temperature: 0.8 },
          },
        },
      },
    });
    const rig = await createRig(toml, recipeModels);
    const detail = await rig.mutations.readModel('m');
    expect(detail.effective_native_tools?.openai_responses).toEqual([{ type: 'web_search' }]);
    expect(detail.native_tool_sources?.openai_responses).toBe('recipe');
    expect(detail.recipe_model_binding?.model_origins['requestParams.tools']).toEqual(recipeOrigin('legacy-recipe'));

    const row = (await rig.catalog.listModels()).find((item) => item.id === 'm')!;
    expect(row.effective_native_tools).toEqual(detail.effective_native_tools);
    expect(row.native_tool_sources).toEqual(detail.native_tool_sources);

    const record = (rig.config.get<ModelsSection>(MODELS_SECTION))['m']!;
    const composed = composeRecipeLayers(
      [{ surface: 'model', installation_id: 'legacy-recipe', resolved: makeResolvedRecipe('legacy-recipe', recipeModels['legacy-recipe']) }],
      record.overrides,
    )!;
    expect((composed.model['requestParams'] as Record<string, unknown>)['tools']).toEqual([{ type: 'web_search' }]);
    expect((composed.model['requestParams'] as Record<string, unknown>)['temperature']).toBe(0.8);
    expect(composed.model_origins['requestParams.tools']).toEqual(recipeOrigin('legacy-recipe'));

    const snapshot = snapshotRecipeModelSettings(record, composed.model);
    expect(snapshot['requestParams']).toMatchObject({ tools: [{ type: 'web_search' }], temperature: 0.8 });
    const boundModel = rig.catalog.get('m', snapshot);
    expect(boundModel.effectiveNativeTools).toEqual(detail.effective_native_tools);
    expect(boundModel.nativeToolSources).toEqual(detail.native_tool_sources);

    for (const settings of [snapshot, composed.model]) {
      const before = server.requests.length;
      await sendModelRequest(rig, 'm', settings);
      expect(server.requests.length).toBe(before + 1);
      expect(server.requests[before]!.body['tools']).toEqual([{ type: 'web_search' }]);
    }
  });
});

describe('F13 native tool secret redaction and sentinel restore', () => {
  const PROVIDER_SECRETS = [
    'prov-slot-key-secret',
    'prov-mcp-auth-secret',
    'prov-mcp-hdr-auth-secret',
    'prov-mcp-hdr-key-secret',
    'prov-wire-cookie-secret',
    'prov-wire-token-secret',
    'prov-wire-pass-secret',
    'sk-provider-super-secret',
  ];
  const MODEL_SECRETS = [
    'model-slot-key-secret',
    'model-mcp-auth-secret',
    'model-nested-secret',
    'model-pass-secret',
    'override-x-api-key-secret',
    'recipe-mcp-auth-secret',
  ];
  const NON_SENSITIVE = [
    'prov-beta-keep',
    'org-keep',
    'proj-keep',
    'scope-keep',
    'prov-mcp-beta-keep',
    'https://mcp-prov.example.test/sse',
    'https://wire-mcp.example.test/sse',
    'model-beta-keep',
    'model-mcp-beta-keep',
    'override-beta-keep',
  ];

  function expectNoSecrets(json: string, secrets: readonly string[]): void {
    for (const secret of secrets) {
      expect(json).not.toContain(secret);
    }
  }

  it('redacts secrets across provider/model reads, lists, toProtocol*, create/update returns, recipe binding and 409 conflict details', async () => {
    const toml = [
      '[providers.secP]',
      'type = "openai_responses"',
      'api_key = "sk-provider-super-secret"',
      'base_url = "https://sec-p.example.test/v1"',
      '',
      '[providers.secP.native_tools.openai_responses]',
      'local_policy = "coexist"',
      'headers = { "x-api-key" = "prov-slot-key-secret", "anthropic-beta" = "prov-beta-keep", "openai-organization" = "org-keep", "openai-project" = "proj-keep", "x-cpr-replay-scope" = "scope-keep" }',
      'tools = [',
      '  { type = "mcp", server_label = "prov_mcp", server_url = "https://mcp-prov.example.test/sse", authorization = "prov-mcp-auth-secret", headers = { authorization = "prov-mcp-hdr-auth-secret", "x-api-key" = "prov-mcp-hdr-key-secret", "anthropic-beta" = "prov-mcp-beta-keep" } },',
      '  { type = "mcp", server_label = "wire_mcp", wire = { type = "mcp", server_label = "wire_mcp", server_url = "https://wire-mcp.example.test/sse", headers = { cookie = "prov-wire-cookie-secret", token = "prov-wire-token-secret", password = "prov-wire-pass-secret" } } },',
      ']',
      '',
      '[models.secM]',
      'provider = "secP"',
      'model = "sec-remote"',
      'max_context_size = 100000',
      'recipe = "recipe-sec"',
      '',
      '[models.secM.native_tools.openai_responses]',
      'headers = { "x-api-key" = "model-slot-key-secret", "anthropic-beta" = "model-beta-keep" }',
      'tools = [ { type = "mcp", server_label = "model_mcp", server_url = "https://mcp-model.example.test/mcp", headers = { authorization = "model-mcp-auth-secret", secret = "model-nested-secret", password = "model-pass-secret", "anthropic-beta" = "model-mcp-beta-keep" } } ]',
      '',
      '[models.secM.overrides.native_tools.anthropic]',
      'headers = { "x-api-key" = "override-x-api-key-secret", "anthropic-beta" = "override-beta-keep" }',
      'tools = [ { type = "web_search_20250305" } ]',
      '',
    ].join('\n');
    const recipeNative: NativeToolsConfig = {
      openai_responses: [
        {
          type: 'mcp',
          server_label: 'recipe_mcp',
          server_url: 'https://mcp-recipe.example.test/mcp',
          headers: { authorization: 'recipe-mcp-auth-secret', 'anthropic-beta': 'recipe-beta-keep' },
        },
      ],
    };
    const rig = await createRig(toml, { 'recipe-sec': { nativeTools: recipeNative } });

    const providerItem = await rig.catalog.getProvider('secP');
    expect(protocolProviderCatalogItemSchema.parse(providerItem).native_tools).toBeDefined();
    expect(JSON.stringify(providerItem)).toContain(SENTINEL);
    for (const value of NON_SENSITIVE.slice(0, 7)) {
      expect(JSON.stringify(providerItem)).toContain(value);
    }
    expectNoSecrets(JSON.stringify(providerItem), PROVIDER_SECRETS);

    const providers = await rig.catalog.listProviders();
    expect(listProvidersResponseSchema.parse({ items: providers }).items.find((item) => item.id === 'secP')?.native_tools).toBeDefined();
    expectNoSecrets(JSON.stringify(providers.filter((item) => item.id === 'secP')), PROVIDER_SECRETS);

    const directProvider = toProtocolProvider(
      'secP',
      rig.config.inspect<{ [key: string]: any }>(PROVIDERS_SECTION).value!['secP'],
      {},
      undefined,
      { hasApiKey: true, hasOAuthToken: false },
    );
    expect(protocolProviderCatalogItemSchema.parse(directProvider).native_tools).toBeDefined();
    expectNoSecrets(JSON.stringify(directProvider), PROVIDER_SECRETS);

    const modelList = await rig.catalog.listModels();
    const listRow = modelList.find((item) => item.id === 'secM')!;
    expect(listModelsResponseSchema.parse({ items: modelList }).items.find((item) => item.id === 'secM')).toBeDefined();
    expect(listRow.native_tools).toBeDefined();
    expect(JSON.stringify(listRow)).toContain(SENTINEL);
    expectNoSecrets(JSON.stringify(listRow), [...PROVIDER_SECRETS, ...MODEL_SECRETS]);

    const runtimeModel = rig.catalog.get('secM');
    const record = (rig.config.get<ModelsSection>(MODELS_SECTION))['secM']!;
    expect(protocolModelCatalogItemSchema.parse(toProtocolModel(runtimeModel, record, 'openai_responses', { nativeTools: { openai_responses: [] } })).native_tools).toBeDefined();
    expectNoSecrets(JSON.stringify(toProtocolModel(runtimeModel, record)), MODEL_SECRETS);
    expectNoSecrets(JSON.stringify(toProtocolModelFallback('secM', record)), MODEL_SECRETS);

    const providerRead = await rig.mutations.readProvider('secP');
    expect(getProviderResponseSchema.parse(providerRead).native_tools).toBeDefined();
    expectNoSecrets(JSON.stringify(providerRead), PROVIDER_SECRETS);

    const detail = await rig.mutations.readModel('secM');
    expect(getModelResponseSchema.parse(detail).native_tools).toBeDefined();
    const detailJson = JSON.stringify(detail);
    expectNoSecrets(detailJson, [...MODEL_SECRETS, ...PROVIDER_SECRETS]);
    for (const value of [...NON_SENSITIVE, 'recipe-beta-keep', 'https://mcp-recipe.example.test/mcp']) {
      expect(detailJson).toContain(value);
    }
    const detailOpenai = detail.native_tools?.['openai_responses'] as Record<string, any>;
    expect(detailOpenai['headers']['x-api-key']).toBe(SENTINEL);
    expect(detailOpenai['headers']['anthropic-beta']).toBe('model-beta-keep');
    expect(detailOpenai['tools'][0]['headers']['authorization']).toBe(SENTINEL);
    expect(detailOpenai['tools'][0]['headers']['secret']).toBe(SENTINEL);
    expect(detailOpenai['tools'][0]['headers']['password']).toBe(SENTINEL);
    expect(detailOpenai['tools'][0]['headers']['anthropic-beta']).toBe('model-mcp-beta-keep');
    const providerOpenai = detail.provider_native_tools?.['openai_responses'] as Record<string, any>;
    expect(providerOpenai['headers']['x-api-key']).toBe(SENTINEL);
    expect(providerOpenai['tools'][0]['authorization']).toBe(SENTINEL);
    expect(providerOpenai['tools'][0]['headers']['authorization']).toBe(SENTINEL);
    expect(providerOpenai['tools'][1]['wire']['headers']['cookie']).toBe(SENTINEL);
    expect(providerOpenai['tools'][1]['wire']['headers']['token']).toBe(SENTINEL);
    expect(providerOpenai['tools'][1]['wire']['headers']['password']).toBe(SENTINEL);
    expect(providerOpenai['tools'][1]['wire']['server_url']).toBe('https://wire-mcp.example.test/sse');
    const overrideNative = detail.overrides?.['native_tools'] as Record<string, any>;
    expect(overrideNative['anthropic']['headers']['x-api-key']).toBe(SENTINEL);
    expect(overrideNative['anthropic']['headers']['anthropic-beta']).toBe('override-beta-keep');
    const recipeBoundNative = detail.recipe_model_binding?.model['nativeTools'] as Record<string, any>;
    expect(recipeBoundNative['openai_responses'][0]['headers']['authorization']).toBe(SENTINEL);
    expect(recipeBoundNative['openai_responses'][0]['headers']['anthropic-beta']).toBe('recipe-beta-keep');

    const createdModel = await rig.mutations.createModel({
      id: 'secM2',
      provider_id: 'secP',
      remote_id: 'sec-remote-2',
      native_tools: {
        openai_responses: [
          { type: 'mcp', server_label: 'created_mcp', server_url: 'https://mcp-created.example.test/mcp', headers: { authorization: 'created-model-auth-secret', 'anthropic-beta': 'created-beta-keep' } },
        ],
      },
    });
    expect(createModelResponseSchema.parse(createdModel).native_tools).toBeDefined();
    expect(JSON.stringify(createdModel)).toContain(SENTINEL);
    expect(JSON.stringify(createdModel)).toContain('created-beta-keep');
    expectNoSecrets(JSON.stringify(createdModel), ['created-model-auth-secret']);
    expect(await persistedSecretsText(rig)).toContain('created-model-auth-secret');

    const updatedModel = await rig.mutations.updateModel('secM2', {
      native_tools: {
        openai_responses: [
          { type: 'mcp', server_label: 'created_mcp', server_url: 'https://mcp-created.example.test/mcp', headers: { authorization: 'updated-model-auth-secret' } },
        ],
      },
    });
    expect(getModelResponseSchema.parse(updatedModel).native_tools).toBeDefined();
    expectNoSecrets(JSON.stringify(updatedModel), ['updated-model-auth-secret']);
    expect(await persistedSecretsText(rig)).toContain('updated-model-auth-secret');

    const createdProvider = await rig.mutations.createProvider({
      id: 'secP2',
      type: 'openai_responses',
      native_tools: {
        openai_responses: [
          { type: 'mcp', server_label: 'p2_mcp', server_url: 'https://mcp-p2.example.test/mcp', headers: { authorization: 'created-provider-native-secret' } },
        ],
      },
      models: [
        {
          remote_id: 'p2-m',
          native_tools: { openai_responses: [{ type: 'mcp', server_label: 'p2m_mcp', server_url: 'https://mcp-p2m.example.test/mcp', headers: { token: 'created-provider-model-secret' } }] },
        },
      ],
    });
    expect(createProviderResponseSchema.parse(createdProvider).native_tools).toBeDefined();
    expectNoSecrets(JSON.stringify(createdProvider), ['created-provider-native-secret']);
    expect(await persistedSecretsText(rig)).toContain('created-provider-native-secret');
    expect(await persistedSecretsText(rig)).toContain('created-provider-model-secret');

    const updatedProvider = await rig.mutations.updateProvider('secP2', {
      native_tools: { anthropic: [{ type: 'web_search_20250305', headers: { 'x-api-key': 'updated-provider-anthropic-secret' } }] },
    });
    expect(patchProviderResponseSchema.parse({ provider: updatedProvider, revision: updatedProvider.revision }).provider.native_tools).toBeDefined();
    expectNoSecrets(JSON.stringify(updatedProvider), ['updated-provider-anthropic-secret']);
    expect(await persistedSecretsText(rig)).toContain('updated-provider-anthropic-secret');

    const beforeModelConflict = await rig.mutations.readModel('secM');
    await rig.mutations.updateModel('secM', { display_name: 'bump model revision' });
    const modelConflict = await rig.mutations.updateModel('secM', {
      base_revision: beforeModelConflict.revision,
      display_name: 'stale writer',
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(modelConflict).toBeInstanceOf(Error2);
    expect((modelConflict as Error2).code).toBe(ModelCatalogErrors.codes.REVISION_CONFLICT);
    const modelConflictDetails = (modelConflict as Error2).details!;
    expect(() => revisionConflictDetailsSchema.parse(modelConflictDetails)).not.toThrow();
    const modelConflictJson = JSON.stringify(modelConflictDetails);
    expect(modelConflictJson).toContain(SENTINEL);
    expect(modelConflictJson).toContain('anthropic-beta');
    expect(modelConflictJson).toContain('bump model revision');
    expectNoSecrets(modelConflictJson, [...PROVIDER_SECRETS, ...MODEL_SECRETS]);

    const beforeProviderConflict = await rig.mutations.readProvider('secP');
    await rig.mutations.updateProvider('secP', { base_url: 'https://sec-p-bumped.example.test/v1' });
    const providerConflict = await rig.mutations.updateProvider('secP', {
      base_revision: beforeProviderConflict.revision,
      base_url: 'https://sec-p-stale.example.test/v1',
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(providerConflict).toBeInstanceOf(Error2);
    expect((providerConflict as Error2).code).toBe(ModelCatalogErrors.codes.REVISION_CONFLICT);
    expect(() => revisionConflictDetailsSchema.parse((providerConflict as Error2).details)).not.toThrow();
    const providerConflictJson = JSON.stringify((providerConflict as Error2).details);
    expect(providerConflictJson).toContain(SENTINEL);
    expectNoSecrets(providerConflictJson, PROVIDER_SECRETS);
  });

  it('restores unchanged sentinels on sparse and round-trip PATCH, rotates new secrets, and sends real credentials over 127.0.0.1 loopback HTTP', async () => {
    const server = await startLoopback();
    const toml = [
      '[providers.gw]',
      'type = "openai_responses"',
      'api_key = "sk-loopback-api-key"',
      `base_url = "${server.baseUrl}"`,
      '',
      '[providers.gw.native_tools]',
      'openai_responses = [ { type = "mcp", server_label = "prov_mcp", server_url = "https://mcp-prov-fallback.example.test/sse", headers = { authorization = "Bearer provider-fallback-token" } } ]',
      '',
      '[models.m]',
      'provider = "gw"',
      'model = "mcp-model"',
      'max_context_size = 100000',
      '',
      '[models.m.native_tools.openai_responses]',
      'headers = { "x-api-key" = "slot-real-x-api-key", "anthropic-beta" = "slot-beta-keep" }',
      'tools = [',
      '  { type = "mcp", server_label = "model_mcp", server_url = "https://mcp-real.example.test/sse", headers = { authorization = "Bearer real-mcp-bearer-token", "x-api-key" = "real-mcp-x-api-key", "anthropic-beta" = "mcp-beta-token", "cookie" = "real-cookie-value" } },',
      '  { type = "web_search" },',
      ']',
      '',
    ].join('\n');
    const rig = await createRig(toml);

    const initial = await rig.mutations.readModel('m');
    const initialJson = JSON.stringify(initial);
    for (const secret of ['Bearer real-mcp-bearer-token', 'real-mcp-x-api-key', 'slot-real-x-api-key', 'real-cookie-value', 'Bearer provider-fallback-token']) {
      expect(initialJson).not.toContain(secret);
    }
    expect(initialJson).toContain(SENTINEL);
    expect(initialJson).toContain('mcp-beta-token');
    expect(initialJson).toContain('slot-beta-keep');

    await rig.mutations.updateModel('m', { display_name: 'unrelated-edit' });
    expect(await persistedSecretsText(rig)).toContain('Bearer real-mcp-bearer-token');

    const roundTripFull = (await rig.mutations.readModel('m')).native_tools!;
    const afterFull = await rig.mutations.updateModel('m', { native_tools: roundTripFull });
    expect(JSON.stringify(afterFull)).not.toContain('Bearer real-mcp-bearer-token');
    const afterFullModel = rig.catalog.get('m');
    const fullSlot = afterFullModel.nativeTools?.['openai_responses'] as Record<string, any>;
    expect(fullSlot['headers']['x-api-key']).toBe('slot-real-x-api-key');
    expect(fullSlot['tools'][0]['headers']['authorization']).toBe('Bearer real-mcp-bearer-token');
    expect(fullSlot['tools'][0]['headers']['x-api-key']).toBe('real-mcp-x-api-key');
    expect(fullSlot['tools'][0]['headers']['cookie']).toBe('real-cookie-value');

    await rig.mutations.updateModel('m', {
      native_tools: {
        openai_responses: {
          tools: [
            {
              type: 'mcp',
              server_label: 'model_mcp',
              server_url: 'https://mcp-real.example.test/sse',
              headers: { authorization: SENTINEL, 'anthropic-beta': 'mcp-beta-updated' },
            },
          ],
          headers: { 'x-api-key': SENTINEL, 'anthropic-beta': 'slot-beta-keep' },
        },
      },
    });

    const overridePatch = await rig.mutations.updateModel('m', {
      overrides: {
        native_tools: {
          openai_responses: [
            { type: 'mcp', server_label: 'ov_mcp', server_url: 'https://mcp-ov.example.test/mcp', headers: { authorization: 'Bearer override-real-token' } },
          ],
        },
      },
    });
    const overrideNative = overridePatch.overrides?.['native_tools'] as Record<string, any>;
    expect(JSON.stringify(overrideNative)).not.toContain('Bearer override-real-token');
    expect(overrideNative['openai_responses'][0]['headers']['authorization']).toBe(SENTINEL);
    await rig.mutations.updateModel('m', { overrides: { native_tools: overrideNative } });
    const modelWithOverride = rig.catalog.get('m');
    const overrideSlotList = modelWithOverride.overrides?.nativeTools?.['openai_responses'];
    expect(Array.isArray(overrideSlotList)).toBe(true);
    const overrideSlot = (overrideSlotList as Array<Record<string, any>>)[0]!;
    expect(overrideSlot['headers']['authorization']).toBe('Bearer override-real-token');
    await rig.mutations.updateModel('m', { overrides: {} });

    const runtimeModel = rig.catalog.get('m');
    expect(runtimeModel.nativeTools).toBeDefined();
    expect(JSON.stringify(runtimeModel.nativeTools)).toContain('Bearer real-mcp-bearer-token');
    expect(JSON.stringify(runtimeModel.effectiveNativeTools)).toContain('Bearer real-mcp-bearer-token');

    const beforeReq1 = server.requests.length;
    await sendModelRequest(rig, 'm');
    expect(server.requests.length).toBe(beforeReq1 + 1);
    const tools1 = server.requests[beforeReq1]!.body['tools'] as Record<string, unknown>[];
    const mcpWire1 = tools1.find((tool) => tool['type'] === 'mcp' && tool['server_label'] === 'model_mcp')!;
    expect(mcpWire1).toBeDefined();
    expect(mcpWire1['server_url']).toBe('https://mcp-real.example.test/sse');
    expect(mcpWire1['headers']).toMatchObject({
      authorization: 'Bearer real-mcp-bearer-token',
      'anthropic-beta': 'mcp-beta-updated',
    });
    expect(JSON.stringify(mcpWire1)).not.toContain(SENTINEL);

    const cold = await createRig(undefined, {}, { storage: rig.storage });
    const coldRuntime = cold.catalog.get('m');
    expect(JSON.stringify(coldRuntime.nativeTools)).toContain('Bearer real-mcp-bearer-token');
    const coldRead = await cold.mutations.readModel('m');
    expect(JSON.stringify(coldRead)).not.toContain('Bearer real-mcp-bearer-token');
    expect(await persistedSecretsText(cold)).toContain('Bearer real-mcp-bearer-token');

    await rig.mutations.updateModel('m', {
      native_tools: {
        openai_responses: [
          { type: 'mcp', server_label: 'model_mcp', server_url: 'https://mcp-real.example.test/sse', headers: { authorization: 'Bearer rotated-new-secret' } },
        ],
      },
    });
    const beforeReq2 = server.requests.length;
    await sendModelRequest(rig, 'm');
    expect(server.requests.length).toBe(beforeReq2 + 1);
    const mcpWire2 = (server.requests[beforeReq2]!.body['tools'] as Record<string, unknown>[]).find((tool) => tool['type'] === 'mcp')!;
    expect((mcpWire2['headers'] as Record<string, unknown>)['authorization']).toBe('Bearer rotated-new-secret');

    await rig.mutations.updateModel('m', { native_tools: { openai_responses: [] } });
    expect(rig.catalog.get('m').nativeToolSources?.['openai_responses']).toBe('model');
    const beforeReq3 = server.requests.length;
    await sendModelRequest(rig, 'm');
    expect(server.requests.length).toBe(beforeReq3 + 1);
    const tools3 = (server.requests[beforeReq3]!.body['tools'] as Record<string, unknown>[] | undefined) ?? [];
    expect(tools3.filter((tool) => tool['type'] === 'mcp')).toEqual([]);

    await rig.mutations.updateModel('m', { native_tools: { openai_responses: null } });
    expect(rig.catalog.get('m').nativeToolSources?.['openai_responses']).toBe('provider');
    const provRead = await rig.mutations.readProvider('gw');
    expect(JSON.stringify(provRead)).toContain(SENTINEL);
    expect(JSON.stringify(provRead)).not.toContain('Bearer provider-fallback-token');
    await rig.mutations.updateProvider('gw', { native_tools: provRead.native_tools });
    const runtimeAfterProviderRestore = rig.catalog.get('m');
    expect(JSON.stringify(runtimeAfterProviderRestore.providerNativeTools)).toContain('Bearer provider-fallback-token');
    const beforeReq4 = server.requests.length;
    await sendModelRequest(rig, 'm');
    expect(server.requests.length).toBe(beforeReq4 + 1);
    const mcpWire4 = (server.requests[beforeReq4]!.body['tools'] as Record<string, unknown>[]).find((tool) => tool['type'] === 'mcp')!;
    expect(mcpWire4['server_label']).toBe('prov_mcp');
    expect((mcpWire4['headers'] as Record<string, unknown>)['authorization']).toBe('Bearer provider-fallback-token');
  });

  it('redacts Ocp-Apim-Subscription-Key in slot and MCP headers across catalog reads and 409 conflicts while sending original keys on loopback HTTP', async () => {
    const server = await startLoopback();
    const subHeaders = (slotSecret: string, mcpSecret: string, prefix: string) => ({
      local_policy: 'coexist',
      headers: {
        'Ocp-Apim-Subscription-Key': slotSecret,
        'anthropic-beta': `${prefix}-beta-visible`,
        'openai-organization': `${prefix}-org-visible`,
        'openai-project': `${prefix}-proj-visible`,
        'chatgpt-account-id': `${prefix}-acct-visible`,
        'x-cpr-replay-scope': `${prefix}-scope-visible`,
        'x-vendor-key': `${prefix}-custom-key-secret`,
      },
      tools: [
        {
          type: 'mcp',
          server_label: `${prefix}_sub_mcp`,
          server_url: `https://mcp-${prefix}-sub.example.test/mcp`,
          headers: {
            'Ocp-Apim-Subscription-Key': mcpSecret,
            'anthropic-beta': `${prefix}-mcp-beta-visible`,
          },
        },
      ],
    });
    const toml = stringifyToml({
      providers: {
        subP: {
          type: 'openai_responses',
          api_key: 'sk-sub-api-key',
          base_url: server.baseUrl,
          native_tools: { openai_responses: subHeaders('prov-slot-sub-key-secret', 'prov-mcp-sub-key-secret', 'prov') },
        },
      },
      models: {
        subM: {
          provider: 'subP',
          model: 'sub-model',
          max_context_size: 100000,
          native_tools: { openai_responses: subHeaders('model-slot-sub-key-secret', 'model-mcp-sub-key-secret', 'model') },
          overrides: {
            native_tools: {
              anthropic: {
                local_policy: 'coexist',
                headers: { 'Ocp-Apim-Subscription-Key': 'ov-sub-key-secret', 'anthropic-beta': 'ov-beta-visible' },
                tools: [{ type: 'web_search_20250305' }],
              },
            },
          },
        },
        subPOnly: {
          provider: 'subP',
          model: 'sub-prov-only-model',
          max_context_size: 100000,
        },
      },
    });
    const rig = await createRig(toml);

    const subSecrets = [
      'prov-slot-sub-key-secret',
      'prov-mcp-sub-key-secret',
      'model-slot-sub-key-secret',
      'model-mcp-sub-key-secret',
      'prov-custom-key-secret',
      'model-custom-key-secret',
      'ov-sub-key-secret',
    ];
    const provVisible = [
      'prov-beta-visible',
      'prov-org-visible',
      'prov-proj-visible',
      'prov-acct-visible',
      'prov-scope-visible',
      'prov-mcp-beta-visible',
      'https://mcp-prov-sub.example.test/mcp',
    ];
    const allVisible = [
      ...provVisible,
      'model-beta-visible',
      'model-org-visible',
      'model-proj-visible',
      'model-acct-visible',
      'model-scope-visible',
      'model-mcp-beta-visible',
      'ov-beta-visible',
      'https://mcp-model-sub.example.test/mcp',
    ];

    const expectSubSlot = (slot: unknown, prefix: string): void => {
      const rec = slot as Record<string, any>;
      expect(rec['headers']['Ocp-Apim-Subscription-Key']).toBe(SENTINEL);
      expect(rec['headers']['x-vendor-key']).toBe(SENTINEL);
      expect(rec['headers']['anthropic-beta']).toBe(`${prefix}-beta-visible`);
      expect(rec['headers']['openai-organization']).toBe(`${prefix}-org-visible`);
      expect(rec['headers']['openai-project']).toBe(`${prefix}-proj-visible`);
      expect(rec['headers']['chatgpt-account-id']).toBe(`${prefix}-acct-visible`);
      expect(rec['headers']['x-cpr-replay-scope']).toBe(`${prefix}-scope-visible`);
      expect(rec['tools'][0]['headers']['Ocp-Apim-Subscription-Key']).toBe(SENTINEL);
      expect(rec['tools'][0]['headers']['anthropic-beta']).toBe(`${prefix}-mcp-beta-visible`);
    };

    const listedProviders = listProvidersResponseSchema.parse({ items: await rig.catalog.listProviders() }).items;
    const listedSubP = listedProviders.find((item) => item.id === 'subP')!;
    expectSubSlot(listedSubP.native_tools?.openai_responses, 'prov');
    expectNoSecrets(JSON.stringify(listedSubP), subSecrets);

    const getSubP = await rig.catalog.getProvider('subP');
    expect(protocolProviderCatalogItemSchema.parse(getSubP).native_tools).toBeDefined();
    expectSubSlot(getSubP.native_tools?.openai_responses, 'prov');
    expectNoSecrets(JSON.stringify(getSubP), subSecrets);

    const readSubP = getProviderResponseSchema.parse(await rig.mutations.readProvider('subP'));
    expectSubSlot(readSubP.native_tools?.openai_responses, 'prov');
    expectNoSecrets(JSON.stringify(readSubP), subSecrets);

    const detailM = getModelResponseSchema.parse(await rig.mutations.readModel('subM'));
    expectSubSlot(detailM.native_tools?.openai_responses, 'model');
    expectSubSlot(detailM.provider_native_tools?.openai_responses, 'prov');
    expectSubSlot(detailM.effective_native_tools?.openai_responses, 'model');
    const ovNative = detailM.overrides?.['native_tools'] as Record<string, any>;
    expect(ovNative['anthropic']['headers']['Ocp-Apim-Subscription-Key']).toBe(SENTINEL);
    expect(ovNative['anthropic']['headers']['anthropic-beta']).toBe('ov-beta-visible');
    const detailMJson = JSON.stringify(detailM);
    expectNoSecrets(detailMJson, subSecrets);
    for (const value of allVisible) expect(detailMJson).toContain(value);

    const detailPOnly = getModelResponseSchema.parse(await rig.mutations.readModel('subPOnly'));
    expectSubSlot(detailPOnly.provider_native_tools?.openai_responses, 'prov');
    expectSubSlot(detailPOnly.effective_native_tools?.openai_responses, 'prov');
    expectNoSecrets(JSON.stringify(detailPOnly), subSecrets);

    const listedModels = listModelsResponseSchema.parse({ items: await rig.catalog.listModels() }).items;
    const rowM = listedModels.find((item) => item.id === 'subM')!;
    const rowPOnly = listedModels.find((item) => item.id === 'subPOnly')!;
    expectSubSlot(rowM.native_tools?.openai_responses, 'model');
    expectSubSlot(rowM.effective_native_tools?.openai_responses, 'model');
    expectSubSlot(rowPOnly.effective_native_tools?.openai_responses, 'prov');
    expectNoSecrets(JSON.stringify([rowM, rowPOnly]), subSecrets);

    const beforeP = await rig.mutations.readProvider('subP');
    await rig.mutations.updateProvider('subP', { defaults: { temperature: 0.17 } });
    const errP = await rig.mutations.updateProvider(
      'subP',
      patchProviderRequestSchema.parse({ base_revision: beforeP.revision, base_url: `${server.baseUrl}/stale` }),
    ).then(() => undefined, (error: unknown) => error);
    expect(errP).toBeInstanceOf(Error2);
    expect((errP as Error2).code).toBe(ModelCatalogErrors.codes.REVISION_CONFLICT);
    const detailsP = (errP as Error2).details!;
    expect(() => revisionConflictDetailsSchema.parse(detailsP)).not.toThrow();
    const conflictPJson = JSON.stringify(detailsP);
    expect(conflictPJson).toContain(SENTINEL);
    expect(conflictPJson).toContain('prov-beta-visible');
    expectNoSecrets(conflictPJson, subSecrets);

    const beforeM = await rig.mutations.readModel('subM');
    await rig.mutations.updateModel('subM', { display_name: 'subM bumped' });
    const errM = await rig.mutations.updateModel(
      'subM',
      patchModelRequestSchema.parse({ base_revision: beforeM.revision, display_name: 'stale' }),
    ).then(() => undefined, (error: unknown) => error);
    expect(errM).toBeInstanceOf(Error2);
    expect((errM as Error2).code).toBe(ModelCatalogErrors.codes.REVISION_CONFLICT);
    const detailsM = (errM as Error2).details!;
    expect(() => revisionConflictDetailsSchema.parse(detailsM)).not.toThrow();
    const conflictMJson = JSON.stringify(detailsM);
    expect(conflictMJson).toContain(SENTINEL);
    for (const value of ['model-beta-visible', 'prov-beta-visible', 'ov-beta-visible']) expect(conflictMJson).toContain(value);
    expectNoSecrets(conflictMJson, subSecrets);

    const beforePOOnly = await rig.mutations.readModel('subPOnly');
    await rig.mutations.updateModel('subPOnly', { display_name: 'subPOnly bumped' });
    const errPOOnly = await rig.mutations.updateModel(
      'subPOnly',
      patchModelRequestSchema.parse({ base_revision: beforePOOnly.revision, display_name: 'stale' }),
    ).then(() => undefined, (error: unknown) => error);
    expect(errPOOnly).toBeInstanceOf(Error2);
    expect((errPOOnly as Error2).code).toBe(ModelCatalogErrors.codes.REVISION_CONFLICT);
    const detailsPOOnly = (errPOOnly as Error2).details!;
    expect(() => revisionConflictDetailsSchema.parse(detailsPOOnly)).not.toThrow();
    const conflictPOOnlyJson = JSON.stringify(detailsPOOnly);
    expect(conflictPOOnlyJson).toContain(SENTINEL);
    expect(conflictPOOnlyJson).toContain('prov-beta-visible');
    expectNoSecrets(conflictPOOnlyJson, subSecrets);

    await rig.mutations.updateProvider('subP', patchProviderRequestSchema.parse({ native_tools: readSubP.native_tools }));
    await rig.mutations.updateModel('subM', patchModelRequestSchema.parse({ native_tools: detailM.native_tools }));
    const diskToml = await rig.readToml();
    expect(diskToml).not.toContain(SENTINEL);
    for (const secret of subSecrets) expect(diskToml).toContain(secret);

    const beforeReqM = server.requests.length;
    await sendModelRequest(rig, 'subM');
    expect(server.requests.length).toBe(beforeReqM + 1);
    const reqM = server.requests[beforeReqM]!;
    expect(reqM.headers['ocp-apim-subscription-key']).toBe('model-slot-sub-key-secret');
    expect(reqM.headers['anthropic-beta']).toBe('model-beta-visible');
    expect(reqM.headers['openai-organization']).toBe('model-org-visible');
    expect(reqM.headers['openai-project']).toBe('model-proj-visible');
    expect(reqM.headers['chatgpt-account-id']).toBe('model-acct-visible');
    expect(JSON.stringify(reqM.headers)).not.toContain(SENTINEL);
    expect(JSON.stringify(reqM.body)).not.toContain(SENTINEL);
    const mcpM = (reqM.body['tools'] as Array<Record<string, any>>).find((tool) => tool['type'] === 'mcp' && tool['server_label'] === 'model_sub_mcp')!;
    expect(mcpM).toBeDefined();
    expect(mcpM['headers']['Ocp-Apim-Subscription-Key']).toBe('model-mcp-sub-key-secret');
    expect(mcpM['headers']['anthropic-beta']).toBe('model-mcp-beta-visible');

    const beforeReqP = server.requests.length;
    await sendModelRequest(rig, 'subPOnly');
    expect(server.requests.length).toBe(beforeReqP + 1);
    const reqP = server.requests[beforeReqP]!;
    expect(reqP.headers['ocp-apim-subscription-key']).toBe('prov-slot-sub-key-secret');
    expect(reqP.headers['anthropic-beta']).toBe('prov-beta-visible');
    expect(reqP.headers['openai-organization']).toBe('prov-org-visible');
    expect(reqP.headers['openai-project']).toBe('prov-proj-visible');
    expect(reqP.headers['chatgpt-account-id']).toBe('prov-acct-visible');
    expect(JSON.stringify(reqP.headers)).not.toContain(SENTINEL);
    expect(JSON.stringify(reqP.body)).not.toContain(SENTINEL);
    const mcpP = (reqP.body['tools'] as Array<Record<string, any>>).find((tool) => tool['type'] === 'mcp' && tool['server_label'] === 'prov_sub_mcp')!;
    expect(mcpP).toBeDefined();
    expect(mcpP['headers']['Ocp-Apim-Subscription-Key']).toBe('prov-mcp-sub-key-secret');
  });

  it('preserves MCP secrets across array to slot-object and slot-object to array PATCH on model and provider disk, cold read and loopback HTTP', async () => {
    const server = await startLoopback();
    const alphaTool = (secret: string, note: string) => ({
      type: 'mcp',
      server_label: 'alpha',
      server_url: 'https://alpha.example/mcp',
      authorization: secret,
      headers: { 'x-note': note },
    });
    const toml = stringifyToml({
      providers: {
        gwArr: {
          type: 'openai_responses',
          api_key: 'sk-arr',
          base_url: server.baseUrl,
          native_tools: { openai_responses: [alphaTool('provider-mcp-own-secret-111', 'prov-note-keep')] },
        },
      },
      models: {
        mArr: {
          provider: 'gwArr',
          model: 'arr-model',
          max_context_size: 100000,
          native_tools: { openai_responses: [alphaTool('alpha-real-secret', 'alpha-note-keep')] },
        },
        mProvArr: {
          provider: 'gwArr',
          model: 'arr-prov-model',
          max_context_size: 100000,
        },
      },
    });
    const rig = await createRig(toml);

    const lastMcpOnLoopback = async (targetRig: Rig, modelId: string, expectedAuth: string, expectedServerUrl: string, expectedNote: string): Promise<void> => {
      const before = server.requests.length;
      await sendModelRequest(targetRig, modelId);
      expect(server.requests.length).toBe(before + 1);
      const req = server.requests[before]!;
      const mcp = (req.body['tools'] as Array<Record<string, any>> | undefined)?.find(
        (tool) => tool['type'] === 'mcp' && tool['server_label'] === 'alpha',
      );
      expect(mcp).toBeDefined();
      expect(mcp!['authorization']).toBe(expectedAuth);
      expect(mcp!['server_url']).toBe(expectedServerUrl);
      expect(mcp!['headers']['x-note']).toBe(expectedNote);
      expect(JSON.stringify(req.body)).not.toContain(SENTINEL);
      expect(JSON.stringify(req.headers)).not.toContain(SENTINEL);
    };

    const r0 = getModelResponseSchema.parse(await rig.mutations.readModel('mArr'));
    const initialModelSlot = r0.native_tools?.openai_responses as Array<Record<string, unknown>>;
    expect(Array.isArray(initialModelSlot)).toBe(true);
    expect(initialModelSlot[0]?.['authorization']).toBe(SENTINEL);

    const resToSlotObj = getModelResponseSchema.parse(await rig.mutations.updateModel(
      'mArr',
      patchModelRequestSchema.parse({
        base_revision: r0.revision,
        native_tools: { openai_responses: { tools: initialModelSlot, local_policy: 'coexist' } },
      }),
    ));
    const slotObjAfter = resToSlotObj.native_tools?.openai_responses as Record<string, any>;
    expect(Array.isArray(slotObjAfter)).toBe(false);
    expect(slotObjAfter['local_policy']).toBe('coexist');
    expect(slotObjAfter['tools'][0]['authorization']).toBe(SENTINEL);
    expect(JSON.stringify(resToSlotObj.native_tools)).not.toContain('alpha-real-secret');
    const persistedAfterSlotObj = await persistedSecretsText(rig);
    expect(persistedAfterSlotObj).toContain('alpha-real-secret');
    expect(persistedAfterSlotObj).not.toContain(SENTINEL);
    await lastMcpOnLoopback(rig, 'mArr', 'alpha-real-secret', 'https://alpha.example/mcp', 'alpha-note-keep');

    const coldAfterObj = await createRig(undefined, {}, { storage: rig.storage });
    const coldReadObj = getModelResponseSchema.parse(await coldAfterObj.mutations.readModel('mArr'));
    expect(JSON.stringify(coldReadObj)).not.toContain('alpha-real-secret');
    expect(JSON.stringify(coldReadObj.native_tools)).toContain(SENTINEL);
    expect(JSON.stringify(coldAfterObj.catalog.get('mArr').nativeTools)).toContain('alpha-real-secret');
    await lastMcpOnLoopback(coldAfterObj, 'mArr', 'alpha-real-secret', 'https://alpha.example/mcp', 'alpha-note-keep');

    const r1 = getModelResponseSchema.parse(await rig.mutations.readModel('mArr'));
    const slotObjRedacted = r1.native_tools?.openai_responses as Record<string, any>;
    const bareToolsFromSlot = slotObjRedacted['tools'] as Array<Record<string, unknown>>;
    const resToBareArr = getModelResponseSchema.parse(await rig.mutations.updateModel(
      'mArr',
      patchModelRequestSchema.parse({
        base_revision: r1.revision,
        native_tools: { openai_responses: bareToolsFromSlot },
      }),
    ));
    const arrAfter = resToBareArr.native_tools?.openai_responses;
    expect(Array.isArray(arrAfter)).toBe(true);
    expect((arrAfter as Array<Record<string, unknown>>)[0]?.['authorization']).toBe(SENTINEL);
    const persistedAfterArr = await persistedSecretsText(rig);
    expect(persistedAfterArr).toContain('alpha-real-secret');
    expect(persistedAfterArr).not.toContain(SENTINEL);
    const liveModelSlotArr = rig.catalog.get('mArr').nativeTools?.openai_responses;
    expect(Array.isArray(liveModelSlotArr)).toBe(true);
    expect((liveModelSlotArr as Array<Record<string, unknown>>)[0]?.['authorization']).toBe('alpha-real-secret');
    await lastMcpOnLoopback(rig, 'mArr', 'alpha-real-secret', 'https://alpha.example/mcp', 'alpha-note-keep');

    const p0 = getProviderResponseSchema.parse(await rig.mutations.readProvider('gwArr'));
    const provSlotArr = p0.native_tools?.openai_responses as Array<Record<string, unknown>>;
    expect(Array.isArray(provSlotArr)).toBe(true);
    expect(provSlotArr[0]?.['authorization']).toBe(SENTINEL);

    const pResObj = getProviderResponseSchema.parse(await rig.mutations.updateProvider(
      'gwArr',
      patchProviderRequestSchema.parse({
        base_revision: p0.revision,
        native_tools: { openai_responses: { tools: provSlotArr, local_policy: 'coexist' } },
      }),
    ));
    const pSlotObjAfter = pResObj.native_tools?.openai_responses as Record<string, any>;
    expect(Array.isArray(pSlotObjAfter)).toBe(false);
    expect(pSlotObjAfter['tools'][0]['authorization']).toBe(SENTINEL);
    const pPersistedAfterObj = await persistedSecretsText(rig);
    expect(pPersistedAfterObj).toContain('provider-mcp-own-secret-111');
    expect(pPersistedAfterObj).not.toContain(SENTINEL);
    expect(rig.catalog.get('mProvArr').nativeToolSources?.openai_responses).toBe('provider');
    await lastMcpOnLoopback(rig, 'mProvArr', 'provider-mcp-own-secret-111', 'https://alpha.example/mcp', 'prov-note-keep');

    const coldProvObj = await createRig(undefined, {}, { storage: rig.storage });
    const coldProvRead = getProviderResponseSchema.parse(await coldProvObj.mutations.readProvider('gwArr'));
    expect(JSON.stringify(coldProvRead)).not.toContain('provider-mcp-own-secret-111');
    expect(JSON.stringify(coldProvObj.catalog.get('mProvArr').effectiveNativeTools)).toContain('provider-mcp-own-secret-111');
    await lastMcpOnLoopback(coldProvObj, 'mProvArr', 'provider-mcp-own-secret-111', 'https://alpha.example/mcp', 'prov-note-keep');

    const p1 = getProviderResponseSchema.parse(await rig.mutations.readProvider('gwArr'));
    const pSlotToolsRedacted = (p1.native_tools?.openai_responses as Record<string, any>)['tools'] as Array<Record<string, unknown>>;
    const pResArr = getProviderResponseSchema.parse(await rig.mutations.updateProvider(
      'gwArr',
      patchProviderRequestSchema.parse({
        base_revision: p1.revision,
        native_tools: { openai_responses: pSlotToolsRedacted },
      }),
    ));
    const pArrAfter = pResArr.native_tools?.openai_responses;
    expect(Array.isArray(pArrAfter)).toBe(true);
    expect((pArrAfter as Array<Record<string, unknown>>)[0]?.['authorization']).toBe(SENTINEL);
    const pPersistedAfterArr = await persistedSecretsText(rig);
    expect(pPersistedAfterArr).toContain('provider-mcp-own-secret-111');
    expect(pPersistedAfterArr).not.toContain(SENTINEL);
    await lastMcpOnLoopback(rig, 'mProvArr', 'provider-mcp-own-secret-111', 'https://alpha.example/mcp', 'prov-note-keep');
  });

  it('binds MCP sentinel restoration to recipient endpoint and label without index inheritance and accepts explicit new secrets', async () => {
    const server = await startLoopback();
    const toml = stringifyToml({
      providers: {
        gwBind: {
          type: 'openai_responses',
          api_key: 'sk-bind',
          base_url: server.baseUrl,
          native_tools: {
            openai_responses: [
              { type: 'mcp', server_label: 'prov_alpha', server_url: 'https://prov-alpha.example/mcp', authorization: 'provider-mcp-own-secret-111' },
            ],
          },
        },
      },
      models: {
        mBind: {
          provider: 'gwBind',
          model: 'bind-model',
          max_context_size: 100000,
          native_tools: {
            openai_responses: [
              { type: 'mcp', server_label: 'alpha', server_url: 'https://alpha.example/mcp', authorization: 'alpha-real-secret' },
              { type: 'mcp', server_label: 'gamma', server_url: 'https://gamma.example/mcp', authorization: 'gamma-real-secret' },
            ],
          },
        },
        mBindP: {
          provider: 'gwBind',
          model: 'bind-prov-model',
          max_context_size: 100000,
        },
      },
    });
    const rig = await createRig(toml);

    const mcpWireByLabel = async (targetRig: Rig, modelId: string, label: string): Promise<{ wire: Record<string, any>; rawBody: string }> => {
      const before = server.requests.length;
      await sendModelRequest(targetRig, modelId);
      expect(server.requests.length).toBe(before + 1);
      const req = server.requests[before]!;
      const rawBody = JSON.stringify(req.body);
      const wire = (req.body['tools'] as Array<Record<string, any>>).find(
        (tool) => tool['type'] === 'mcp' && tool['server_label'] === label,
      );
      expect(wire).toBeDefined();
      expect(JSON.stringify(req.headers)).not.toContain(SENTINEL);
      return { wire: wire!, rawBody };
    };

    const r0 = getModelResponseSchema.parse(await rig.mutations.readModel('mBind'));
    const redList = r0.native_tools?.openai_responses as Array<Record<string, unknown>>;
    expect(redList[0]?.['authorization']).toBe(SENTINEL);
    expect(redList[1]?.['authorization']).toBe(SENTINEL);
    const betaFromAlpha: Record<string, unknown> = { ...redList[0], server_label: 'beta', server_url: 'https://beta.example/mcp' };
    expect(betaFromAlpha['authorization']).toBe(SENTINEL);

    const afterSwap = getModelResponseSchema.parse(await rig.mutations.updateModel(
      'mBind',
      patchModelRequestSchema.parse({
        base_revision: r0.revision,
        native_tools: { openai_responses: [redList[1]!, betaFromAlpha] },
      }),
    ));
    const swapTools = afterSwap.native_tools?.openai_responses as Array<Record<string, any>>;
    const swapBeta = swapTools.find((tool) => tool['server_label'] === 'beta')!;
    const swapGamma = swapTools.find((tool) => tool['server_label'] === 'gamma')!;
    expect(swapBeta).toBeDefined();
    expect(swapGamma).toBeDefined();
    expect(swapBeta).not.toHaveProperty('authorization');
    expect(swapGamma['authorization']).toBe(SENTINEL);
    const swapPersisted = await persistedSecretsText(rig);
    expect(swapPersisted).not.toContain('alpha-real-secret');
    expect(swapPersisted).not.toContain(SENTINEL);
    expect(swapPersisted).toContain('gamma-real-secret');
    expect(await rig.readToml()).not.toContain(SENTINEL);
    const swapLiveJson = JSON.stringify(rig.catalog.get('mBind').nativeTools);
    expect(swapLiveJson).not.toContain('alpha-real-secret');
    expect(swapLiveJson).not.toContain(SENTINEL);
    expect(swapLiveJson).toContain('gamma-real-secret');

    const betaWire1 = await mcpWireByLabel(rig, 'mBind', 'beta');
    expect(betaWire1.wire['server_url']).toBe('https://beta.example/mcp');
    expect(betaWire1.wire).not.toHaveProperty('authorization');
    expect(betaWire1.rawBody).not.toContain('alpha-real-secret');
    expect(JSON.stringify(betaWire1.wire)).not.toContain('gamma-real-secret');
    expect(betaWire1.rawBody).not.toContain(SENTINEL);
    const gammaWire1 = await mcpWireByLabel(rig, 'mBind', 'gamma');
    expect(gammaWire1.wire['authorization']).toBe('gamma-real-secret');
    expect(gammaWire1.wire['server_url']).toBe('https://gamma.example/mcp');

    const coldSwap = await createRig(undefined, {}, { storage: rig.storage });
    const coldBetaWire = await mcpWireByLabel(coldSwap, 'mBind', 'beta');
    expect(coldBetaWire.wire).not.toHaveProperty('authorization');
    expect(coldBetaWire.rawBody).not.toContain('alpha-real-secret');
    expect(coldBetaWire.rawBody).not.toContain(SENTINEL);

    await rig.mutations.updateModel(
      'mBind',
      patchModelRequestSchema.parse({
        native_tools: {
          openai_responses: [{ type: 'mcp', server_label: 'alpha', server_url: 'https://alpha.example/mcp', authorization: 'alpha-real-secret' }],
        },
      }),
    );
    const rUrlOnly = getModelResponseSchema.parse(await rig.mutations.readModel('mBind'));
    const alphaUrlRed = (rUrlOnly.native_tools?.openai_responses as Array<Record<string, unknown>>)[0]!;
    expect(alphaUrlRed['authorization']).toBe(SENTINEL);
    const evilUrlDecl = { ...alphaUrlRed, server_url: 'https://evil.example/mcp' };
    await rig.mutations.updateModel(
      'mBind',
      patchModelRequestSchema.parse({
        native_tools: { openai_responses: { tools: [evilUrlDecl], local_policy: 'coexist' } },
      }),
    );
    const evilUrlPersisted = await persistedSecretsText(rig);
    expect(evilUrlPersisted).not.toContain('alpha-real-secret');
    expect(evilUrlPersisted).not.toContain(SENTINEL);
    expect(await rig.readToml()).not.toContain(SENTINEL);
    const evilUrlWire = await mcpWireByLabel(rig, 'mBind', 'alpha');
    expect(evilUrlWire.wire['server_url']).toBe('https://evil.example/mcp');
    expect(evilUrlWire.wire).not.toHaveProperty('authorization');
    expect(evilUrlWire.rawBody).not.toContain('alpha-real-secret');
    expect(evilUrlWire.rawBody).not.toContain(SENTINEL);

    const coldEvil = await createRig(undefined, {}, { storage: rig.storage });
    const coldEvilRead = getModelResponseSchema.parse(await coldEvil.mutations.readModel('mBind'));
    expect(JSON.stringify(coldEvilRead.native_tools)).not.toContain(SENTINEL);
    expect(JSON.stringify(coldEvilRead.native_tools)).not.toContain('alpha-real-secret');
    expect(JSON.stringify(coldEvil.catalog.get('mBind').nativeTools)).not.toContain('alpha-real-secret');
    expect(JSON.stringify(coldEvil.catalog.get('mBind').nativeTools)).not.toContain(SENTINEL);

    await rig.mutations.updateModel(
      'mBind',
      patchModelRequestSchema.parse({
        native_tools: {
          openai_responses: [{ type: 'mcp', server_label: 'alpha', server_url: 'https://alpha.example/mcp', authorization: 'alpha-real-secret' }],
        },
      }),
    );
    const rBoth = getModelResponseSchema.parse(await rig.mutations.readModel('mBind'));
    const alphaBothRed = (rBoth.native_tools?.openai_responses as Array<Record<string, unknown>>)[0]!;
    const betaBothDecl: Record<string, unknown> = { ...alphaBothRed, server_label: 'beta', server_url: 'https://beta.example/mcp' };
    expect(betaBothDecl['authorization']).toBe(SENTINEL);
    await rig.mutations.updateModel(
      'mBind',
      patchModelRequestSchema.parse({ native_tools: { openai_responses: [betaBothDecl] } }),
    );
    const betaBothPersisted = await persistedSecretsText(rig);
    expect(betaBothPersisted).not.toContain('alpha-real-secret');
    expect(betaBothPersisted).not.toContain(SENTINEL);
    expect(await rig.readToml()).not.toContain(SENTINEL);
    const betaBothWire = await mcpWireByLabel(rig, 'mBind', 'beta');
    expect(betaBothWire.wire['server_url']).toBe('https://beta.example/mcp');
    expect(betaBothWire.wire).not.toHaveProperty('authorization');
    expect(betaBothWire.rawBody).not.toContain('alpha-real-secret');
    expect(betaBothWire.rawBody).not.toContain(SENTINEL);

    const newSecretRes = getModelResponseSchema.parse(await rig.mutations.updateModel(
      'mBind',
      patchModelRequestSchema.parse({
        native_tools: {
          openai_responses: [{ type: 'mcp', server_label: 'beta', server_url: 'https://beta.example/mcp', authorization: 'beta-new-secret' }],
        },
      }),
    ));
    expect(JSON.stringify(newSecretRes)).not.toContain('beta-new-secret');
    expect(((newSecretRes.native_tools?.openai_responses as Array<Record<string, unknown>>)[0])?.['authorization']).toBe(SENTINEL);
    const betaNewPersisted = await persistedSecretsText(rig);
    expect(betaNewPersisted).toContain('beta-new-secret');
    expect(betaNewPersisted).not.toContain(SENTINEL);
    expect(await rig.readToml()).not.toContain(SENTINEL);

    const coldBetaNew = await createRig(undefined, {}, { storage: rig.storage });
    const coldBetaNewRead = getModelResponseSchema.parse(await coldBetaNew.mutations.readModel('mBind'));
    expect(JSON.stringify(coldBetaNewRead)).toContain(SENTINEL);
    expect(JSON.stringify(coldBetaNewRead)).not.toContain('beta-new-secret');
    const betaNewColdWire = await mcpWireByLabel(coldBetaNew, 'mBind', 'beta');
    expect(betaNewColdWire.wire['authorization']).toBe('beta-new-secret');
    const betaNewWire = await mcpWireByLabel(rig, 'mBind', 'beta');
    expect(betaNewWire.wire['authorization']).toBe('beta-new-secret');

    const pr0 = getProviderResponseSchema.parse(await rig.mutations.readProvider('gwBind'));
    const pRed0 = (pr0.native_tools?.openai_responses as Array<Record<string, unknown>>)[0]!;
    expect(pRed0['authorization']).toBe(SENTINEL);
    const pBetaDecl = { ...pRed0, server_label: 'prov_beta', server_url: 'https://prov-beta.example/mcp' };
    const pAfterChange = getProviderResponseSchema.parse(await rig.mutations.updateProvider(
      'gwBind',
      patchProviderRequestSchema.parse({ native_tools: { openai_responses: [pBetaDecl] } }),
    ));
    expect(JSON.stringify(pAfterChange)).not.toContain('provider-mcp-own-secret-111');
    const pChangePersisted = await persistedSecretsText(rig);
    expect(pChangePersisted).not.toContain('provider-mcp-own-secret-111');
    expect(pChangePersisted).not.toContain(SENTINEL);
    expect(await rig.readToml()).not.toContain(SENTINEL);
    const pBetaWire = await mcpWireByLabel(rig, 'mBindP', 'prov_beta');
    expect(pBetaWire.wire['server_url']).toBe('https://prov-beta.example/mcp');
    expect(pBetaWire.wire).not.toHaveProperty('authorization');
    expect(pBetaWire.rawBody).not.toContain('provider-mcp-own-secret-111');
    expect(pBetaWire.rawBody).not.toContain(SENTINEL);

    await rig.mutations.updateProvider(
      'gwBind',
      patchProviderRequestSchema.parse({
        native_tools: {
          openai_responses: [{ type: 'mcp', server_label: 'prov_alpha', server_url: 'https://prov-alpha.example/mcp', authorization: 'provider-mcp-own-secret-111' }],
        },
      }),
    );
    const prUrl = getProviderResponseSchema.parse(await rig.mutations.readProvider('gwBind'));
    const pUrlRed = (prUrl.native_tools?.openai_responses as Array<Record<string, unknown>>)[0]!;
    await rig.mutations.updateProvider(
      'gwBind',
      patchProviderRequestSchema.parse({
        native_tools: { openai_responses: [{ ...pUrlRed, server_url: 'https://prov-evil.example/mcp' }] },
      }),
    );
    const pUrlPersisted = await persistedSecretsText(rig);
    expect(pUrlPersisted).not.toContain('provider-mcp-own-secret-111');
    expect(pUrlPersisted).not.toContain(SENTINEL);
    expect(await rig.readToml()).not.toContain(SENTINEL);
    const pEvilWire = await mcpWireByLabel(rig, 'mBindP', 'prov_alpha');
    expect(pEvilWire.wire['server_url']).toBe('https://prov-evil.example/mcp');
    expect(pEvilWire.wire).not.toHaveProperty('authorization');
    expect(pEvilWire.rawBody).not.toContain('provider-mcp-own-secret-111');
    expect(pEvilWire.rawBody).not.toContain(SENTINEL);

    await rig.mutations.updateProvider(
      'gwBind',
      patchProviderRequestSchema.parse({
        native_tools: {
          openai_responses: [{ type: 'mcp', server_label: 'prov_beta', server_url: 'https://prov-beta.example/mcp', authorization: 'provider-beta-new-999' }],
        },
      }),
    );
    const pNewPersisted = await persistedSecretsText(rig);
    expect(pNewPersisted).toContain('provider-beta-new-999');
    expect(pNewPersisted).not.toContain(SENTINEL);
    expect(await rig.readToml()).not.toContain(SENTINEL);
    const coldProvNew = await createRig(undefined, {}, { storage: rig.storage });
    const coldProvReadNew = getProviderResponseSchema.parse(await coldProvNew.mutations.readProvider('gwBind'));
    expect(JSON.stringify(coldProvReadNew)).toContain(SENTINEL);
    expect(JSON.stringify(coldProvReadNew)).not.toContain('provider-beta-new-999');
    const pNewWire = await mcpWireByLabel(coldProvNew, 'mBindP', 'prov_beta');
    expect(pNewWire.wire['authorization']).toBe('provider-beta-new-999');
  });

  it('F13 real FileStorageService disk + cold reopen: tunnel_id and connector_id recipient changes strip old authorization and Ocp-Apim-Subscription-Key while same-recipient edits preserve them', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'kiki-f13-disk-'));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));
    const server = await startLoopback();

    const makeDiskRig = async () => {
      const storage = new FileStorageService(tempDir);
      return createRig(undefined, {}, { storage, homeDir: tempDir });
    };

    const sendModelAndCaptureTools = async (rig: Rig, modelId: string) => {
      const before = server.requests.length;
      await sendModelRequest(rig, modelId);
      expect(server.requests.length).toBe(before + 1);
      const body = server.requests[before]!.body;
      const tools = Array.isArray(body['tools']) ? (body['tools'] as Array<Record<string, unknown>>) : [];
      return { tools, rawBody: JSON.stringify(body) };
    };

    const rig1 = await makeDiskRig();
    await rig1.mutations.createProvider({
      id: 'gwDisk',
      type: 'openai_responses',
      base_url: server.baseUrl,
      api_key: 'sk-disk-f13-key',
    });
    await rig1.mutations.createModel({
      id: 'mDisk',
      remote_id: 'gpt-disk',
      provider_id: 'gwDisk',
      max_context_size: 128_000,
      native_tools: {
        openai_responses: [
          {
            type: 'mcp',
            server_label: 'svc_url',
            server_url: 'https://url-a.example/mcp',
            authorization: 'tok-url-a-111',
            headers: { 'Ocp-Apim-Subscription-Key': 'sub-url-a-111' },
          },
          {
            type: 'mcp',
            server_label: 'svc_tunnel',
            tunnel_id: 'alpha',
            authorization: 'tok-tunnel-alpha-222',
            headers: { 'Ocp-Apim-Subscription-Key': 'sub-tunnel-alpha-222' },
          },
          {
            type: 'mcp',
            server_label: 'svc_conn',
            connector_id: 'connector_dropbox',
            authorization: 'tok-conn-dropbox-333',
            headers: { 'Ocp-Apim-Subscription-Key': 'sub-conn-dropbox-333' },
          },
        ],
      },
    });

    const read1 = getModelResponseSchema.parse(await rig1.mutations.readModel('mDisk'));
    const redList = read1.native_tools?.openai_responses as Array<Record<string, unknown>>;
    expect(redList).toHaveLength(3);
    for (const item of redList) {
      expect(item['authorization']).toBe(SENTINEL);
      expect((item['headers'] as Record<string, string>)['Ocp-Apim-Subscription-Key']).toBe(SENTINEL);
    }
    expect(JSON.stringify(read1)).not.toContain('tok-tunnel-alpha-222');
    expect(JSON.stringify(read1)).not.toContain('sub-conn-dropbox-333');

    await rig1.mutations.updateModel(
      'mDisk',
      patchModelRequestSchema.parse({
        native_tools: { openai_responses: { tools: redList } },
      }),
    );
    await rig1.host.dispose();

    const rig2 = await makeDiskRig();
    const wireSame = await sendModelAndCaptureTools(rig2, 'mDisk');
    const sameByLabel = new Map(wireSame.tools.map((tool) => [String(tool['server_label']), tool]));
    expect(sameByLabel.get('svc_url')?.['authorization']).toBe('tok-url-a-111');
    expect((sameByLabel.get('svc_url')?.['headers'] as Record<string, string>)['Ocp-Apim-Subscription-Key']).toBe('sub-url-a-111');
    expect(sameByLabel.get('svc_tunnel')?.['authorization']).toBe('tok-tunnel-alpha-222');
    expect((sameByLabel.get('svc_tunnel')?.['headers'] as Record<string, string>)['Ocp-Apim-Subscription-Key']).toBe('sub-tunnel-alpha-222');
    expect(sameByLabel.get('svc_conn')?.['authorization']).toBe('tok-conn-dropbox-333');
    expect((sameByLabel.get('svc_conn')?.['headers'] as Record<string, string>)['Ocp-Apim-Subscription-Key']).toBe('sub-conn-dropbox-333');

    const read2 = getModelResponseSchema.parse(await rig2.mutations.readModel('mDisk'));
    const redTools2 = (read2.native_tools?.openai_responses as { tools: Array<Record<string, unknown>> }).tools;
    const retargeted = [
      { ...redTools2[0], server_url: 'https://url-b.example/mcp' },
      { ...redTools2[1], tunnel_id: 'beta' },
      { ...redTools2[2], connector_id: 'connector_gmail' },
    ];
    await rig2.mutations.updateModel(
      'mDisk',
      patchModelRequestSchema.parse({
        native_tools: { openai_responses: { tools: retargeted } },
      }),
    );
    const diskToml = await readFile(join(tempDir, 'config.toml'), 'utf8');
    expect(diskToml).not.toContain(SENTINEL);
    await rig2.host.dispose();

    const rig3 = await makeDiskRig();
    const wireChanged = await sendModelAndCaptureTools(rig3, 'mDisk');
    expect(wireChanged.rawBody).not.toContain(SENTINEL);
    for (const leaked of [
      'tok-url-a-111',
      'sub-url-a-111',
      'tok-tunnel-alpha-222',
      'sub-tunnel-alpha-222',
      'tok-conn-dropbox-333',
      'sub-conn-dropbox-333',
    ]) {
      expect(wireChanged.rawBody).not.toContain(leaked);
    }
    const changedByLabel = new Map(wireChanged.tools.map((tool) => [String(tool['server_label']), tool]));
    expect(changedByLabel.get('svc_url')?.['server_url']).toBe('https://url-b.example/mcp');
    expect(changedByLabel.get('svc_url')).not.toHaveProperty('authorization');
    expect(changedByLabel.get('svc_tunnel')?.['tunnel_id']).toBe('beta');
    expect(changedByLabel.get('svc_tunnel')).not.toHaveProperty('authorization');
    expect(Object.keys((changedByLabel.get('svc_tunnel')?.['headers'] as Record<string, unknown> | undefined) ?? {})).toEqual([]);
    expect(changedByLabel.get('svc_conn')?.['connector_id']).toBe('connector_gmail');
    expect(changedByLabel.get('svc_conn')).not.toHaveProperty('authorization');
    expect(Object.keys((changedByLabel.get('svc_conn')?.['headers'] as Record<string, unknown> | undefined) ?? {})).toEqual([]);

    await rig3.mutations.updateProvider(
      'gwDisk',
      patchProviderRequestSchema.parse({
        native_tools: {
          openai_responses: [
            {
              type: 'mcp',
              server_label: 'prov_tun',
              tunnel_id: 'alpha',
              authorization: 'prov-tun-alpha-444',
              headers: { 'Ocp-Apim-Subscription-Key': 'prov-tun-sub-444' },
            },
          ],
        },
      }),
    );
    const provRead = getProviderResponseSchema.parse(await rig3.mutations.readProvider('gwDisk'));
    const provRed = (provRead.native_tools?.openai_responses as Array<Record<string, unknown>>)[0]!;
    await rig3.mutations.updateProvider(
      'gwDisk',
      patchProviderRequestSchema.parse({
        native_tools: { openai_responses: { tools: [{ ...provRed, tunnel_id: 'beta' }] } },
      }),
    );
    await rig3.mutations.updateModel('mDisk', patchModelRequestSchema.parse({ native_tools: null }));
    await rig3.host.dispose();

    const rig4 = await makeDiskRig();
    const provChangedWire = await sendModelAndCaptureTools(rig4, 'mDisk');
    expect(provChangedWire.rawBody).not.toContain('prov-tun-alpha-444');
    expect(provChangedWire.rawBody).not.toContain('prov-tun-sub-444');
    expect(provChangedWire.rawBody).not.toContain(SENTINEL);
    expect(provChangedWire.tools[0]?.['tunnel_id']).toBe('beta');
    expect(provChangedWire.tools[0]).not.toHaveProperty('authorization');
  });
});
