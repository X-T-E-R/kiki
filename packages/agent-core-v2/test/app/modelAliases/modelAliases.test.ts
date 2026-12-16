import { rm } from 'node:fs/promises';
import { parse } from 'smol-toml';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { DisposableStore } from '#/_base/di/lifecycle';
import { TestInstantiationService } from '#/_base/di/test';
import { ILogService } from '#/_base/log/log';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentModelSwitchService } from '#/agent/modelSwitch/modelSwitch';
import { AgentModelSwitchService } from '#/agent/modelSwitch/modelSwitchService';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { AgentPromptService } from '#/agent/prompt/promptService';
import { IAgentTokenCountingService } from '#/agent/tokenCounting/tokenCounting';
import { DEFAULT_AGENT_PROFILE_NAME, normalizeAgentProfile } from '#/app/agentProfileCatalog/agentProfileCatalog';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { IConfigRegistry, IConfigService } from '#/app/config/config';
import { ConfigRegistry, ConfigService } from '#/app/config/configService';
import { MODEL_ALIASES_SECTION, MODEL_ROUTING_SCRIPTS_SECTION } from '#/app/modelAliases/configSection';
import { IModelAliasService } from '#/app/modelAliases/modelAlias';
import { ModelAliasService } from '#/app/modelAliases/modelAliasService';
import { runModelRoutingScript } from '#/app/modelAliases/routingScriptRunner';
import { MODEL_SWITCH_SECTION } from '#/app/modelSwitchPreferences/configSection';
import { resolveEffectiveSessionModel } from '#/app/sessionLegacy/sessionModel';
import { IModelCatalog } from '#/kosong/model/catalog';
import { IModelService } from '#/kosong/model/model';
import { resolveEffortWithMismatchPolicy, resolveThinkingEffortNearestForModel } from '#/kosong/model/thinking';
import { HostProcessService } from '#/os/backends/node-local/hostProcessService';
import { IHostProcessService } from '#/os/interface/hostProcess';
import { InMemoryStorageService } from '#/persistence/backends/memory/inMemoryStorageService';
import { TomlAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { IAtomicTomlDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { ISessionDispatchService } from '#/session/dispatch/dispatch';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { stubLog } from '../../_base/log/stubs';
import { stubBootstrap } from '../bootstrap/stubs';
import { agentServices, appServices, createTestAgent, homeDirServices, type TestAgentContext } from '../../harness';
import { createTestTempDir } from '../../helpers/temp';

const disposables = new DisposableStore();
const hosts: TestAgentContext[] = [];
const homes: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await disposables.clear();
  await Promise.all(hosts.splice(0).map((ctx) => ctx.dispose()));
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })));
});

function createConfigHarness(storage = new InMemoryStorageService()) {
  const ix = disposables.add(new TestInstantiationService());
  ix.stub(ILogService, stubLog());
  ix.stub(IBootstrapService, stubBootstrap('/tmp/model-alias-config'));
  ix.stub(IFileSystemStorageService, storage);
  ix.set(IAtomicTomlDocumentStore, new SyncDescriptor(TomlAtomicDocumentStore));
  ix.set(IConfigRegistry, new SyncDescriptor(ConfigRegistry));
  ix.set(IConfigService, new SyncDescriptor(ConfigService));
  return { config: ix.get(IConfigService), storage };
}

async function createAgentHost() {
  const home = await createTestTempDir();
  homes.push(home);
  const ctx = createTestAgent(
    homeDirServices(home),
    appServices((reg) => {
      reg.define(IHostProcessService, HostProcessService);
      reg.define(IModelAliasService, ModelAliasService);
    }),
    agentServices((reg) => {
      reg.define(IAgentModelSwitchService, AgentModelSwitchService);
      reg.define(IAgentPromptService, AgentPromptService);
    }),
  );
  hosts.push(ctx);
  await ctx.ready;
  ctx.kimiConfig = {
    ...ctx.kimiConfig,
    models: {
      ...ctx.kimiConfig.models,
      'ds-a': {
        provider: 'test-provider',
        model: 'ds-a-remote',
        maxContextSize: 128_000,
        maxOutputSize: 4_096,
        capabilities: ['thinking'],
        supportEfforts: ['off', 'low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
      },
      'ds-b': {
        provider: 'test-provider',
        model: 'ds-b-remote',
        maxContextSize: 128_000,
        maxOutputSize: 4_096,
        capabilities: ['thinking'],
        supportEfforts: ['low', 'high'],
        defaultEffort: 'low',
      },
      'ds-small': {
        provider: 'test-provider',
        model: 'ds-small-remote',
        maxContextSize: 64_000,
        maxOutputSize: 4_096,
        capabilities: ['thinking'],
        supportEfforts: ['low', 'medium'],
        defaultEffort: 'low',
      },
    },
  };
  await ctx.get(ISessionMetadata).registerAgent('main', { type: 'main' });
  return { ctx, home };
}

describe('model aliases and routing scripts config sections', () => {
  it('round-trips exact alias keys, per-alias policy overrides, target efforts, and script env keys', async () => {
    const storage = new InMemoryStorageService();
    await storage.write('', 'config.toml', new TextEncoder().encode([
      '[model_aliases."ds_Main"]',
      'strategy = "script"',
      'script = "pick_ds"',
      'switch_mode = "compact"',
      'overflow_mode = "fresh"',
      'effort_mismatch = "clamp_down"',
      'targets = [',
      '  { model = "ds-a", thinking_effort = "xhigh" },',
      '  { model = "ds-b", thinking_effort = "low" },',
      ']',
      '',
      '[model_routing_scripts."pick_ds"]',
      'command = "node"',
      'args = ["-e", "console.log(\'{}\')"]',
      'timeout_ms = 2500',
      '[model_routing_scripts."pick_ds".env]',
      'CUSTOM_TOKEN_FLAG = "1"',
      '',
    ].join('\n')));

    const { config } = createConfigHarness(storage);
    await config.ready;

    expect(config.get(MODEL_ALIASES_SECTION)).toEqual({
      ds_Main: {
        strategy: 'script',
        script: 'pick_ds',
        switchMode: 'compact',
        overflowMode: 'fresh',
        effortMismatch: 'clamp_down',
        targets: [
          { model: 'ds-a', thinkingEffort: 'xhigh' },
          { model: 'ds-b', thinkingEffort: 'low' },
        ],
      },
    });
    expect(config.get(MODEL_ROUTING_SCRIPTS_SECTION)).toEqual({
      pick_ds: {
        command: 'node',
        args: ['-e', "console.log('{}')"],
        timeoutMs: 2500,
        env: { CUSTOM_TOKEN_FLAG: '1' },
      },
    });

    await config.set(MODEL_ALIASES_SECTION, {
      ds_Main: {
        strategy: 'off',
        switchMode: 'direct',
        overflowMode: 'compact',
        effortMismatch: 'target_default',
        targets: [{ model: 'ds-b', thinkingEffort: 'high' }],
      },
    });
    const written = new TextDecoder().decode(await storage.read('', 'config.toml'));
    const reparsed = parse(written) as Record<string, unknown>;
    expect(reparsed['model_aliases']).toEqual({
      ds_Main: {
        strategy: 'off',
        script: 'pick_ds',
        switch_mode: 'direct',
        overflow_mode: 'compact',
        effort_mismatch: 'target_default',
        targets: [{ model: 'ds-b', thinking_effort: 'high' }],
      },
    });
    expect(reparsed['model_routing_scripts']).toEqual({
      pick_ds: {
        command: 'node',
        args: ['-e', "console.log('{}')"],
        timeout_ms: 2500,
        env: { CUSTOM_TOKEN_FLAG: '1' },
      },
    });
  });

  it('rejects empty targets, duplicate targets, and nested aliases', async () => {
    const { config } = createConfigHarness();
    await config.ready;
    await expect(
      config.set(MODEL_ALIASES_SECTION, { bad: { strategy: 'off', targets: [] } }),
    ).rejects.toThrow();
    await expect(
      config.set(MODEL_ALIASES_SECTION, {
        dup: { strategy: 'off', targets: [{ model: 'ds-a' }, { model: 'ds-a' }] },
      }),
    ).rejects.toThrow();
    await expect(
      config.set(MODEL_ALIASES_SECTION, {
        outer: { strategy: 'off', targets: [{ model: 'inner' }] },
        inner: { strategy: 'off', targets: [{ model: 'ds-a' }] },
      }),
    ).rejects.toThrow();
  });

  it('drops nested and cyclic aliases from TOML config loads with warning diagnostics', async () => {
    const storage = new InMemoryStorageService();
    await storage.write('', 'config.toml', new TextEncoder().encode([
      '[model_aliases.valid]',
      'strategy = "off"',
      'targets = [{ model = "ds-a" }]',
      '',
      '[model_aliases.nested]',
      'strategy = "off"',
      'targets = [{ model = "valid" }]',
      '',
      '[model_aliases.cyc_a]',
      'strategy = "off"',
      'targets = [{ model = "cyc_b" }]',
      '',
      '[model_aliases.cyc_b]',
      'strategy = "off"',
      'targets = [{ model = "cyc_a" }]',
      '',
    ].join('\n')));

    const { config } = createConfigHarness(storage);
    await config.ready;

    expect(config.get(MODEL_ALIASES_SECTION)).toEqual({
      valid: {
        strategy: 'off',
        targets: [{ model: 'ds-a' }],
      },
    });
    const diagnostics = config.diagnostics().filter((d) => d.domain === MODEL_ALIASES_SECTION);
    expect(diagnostics.length).toBeGreaterThanOrEqual(3);
  });
});

describe('effort mismatch policies', () => {
  it('applies nearest, target_default, and clamp_down cleanly', () => {
    expect(resolveEffortWithMismatchPolicy('xhigh', ['low', 'medium', 'high'], 'low', 'nearest')).toBe('high');
    expect(resolveEffortWithMismatchPolicy('minimal', ['off', 'low', 'high'], 'high', 'nearest')).toBe('low');
    expect(resolveEffortWithMismatchPolicy('medium', ['low', 'high'], 'high', 'nearest')).toBe('high');

    expect(resolveEffortWithMismatchPolicy('xhigh', ['low', 'medium', 'high'], 'medium', 'target_default')).toBe('medium');
    expect(resolveEffortWithMismatchPolicy('low', ['low', 'medium', 'high'], 'high', 'target_default')).toBe('low');

    expect(resolveEffortWithMismatchPolicy('xhigh', ['low', 'medium'], 'low', 'clamp_down')).toBe('medium');
    expect(resolveEffortWithMismatchPolicy('minimal', ['medium', 'high'], 'high', 'clamp_down')).toBe('medium');
    expect(resolveEffortWithMismatchPolicy('medium', ['low', 'high'], 'high', 'clamp_down')).toBe('low');

    expect(
      resolveThinkingEffortNearestForModel(
        'xhigh',
        {
          capabilities: ['thinking'],
          supportEfforts: ['low', 'medium'],
          defaultEffort: 'low',
        },
        undefined,
        'target_default',
      ),
    ).toBe('low');
  });
});

describe('custom routing script execution and fallbacks', () => {
  it('runs a real local script with JSON stdin and handles failure, timeout, and invalid output gracefully', async () => {
    const processes = new HostProcessService();
    const ok = await runModelRoutingScript(
      processes,
      {
        command: process.execPath,
        args: [
          '-e',
          'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const i=JSON.parse(s);console.log(JSON.stringify({model:i.targets[1].model,thinking_effort:"high",reason:"picked-second"}));});',
        ],
        timeoutMs: 5_000,
      },
      {
        alias: 'ds',
        strategy: 'script',
        phase: 'admission',
        targets: [{ model: 'ds-a' }, { model: 'ds-b' }],
        context: {
          current_model: 'ds-a',
          session_id: 's1',
          agent_id: 'main',
        },
      },
    );
    expect(ok).toEqual({
      ok: true,
      output: { model: 'ds-b', thinking_effort: 'high', reason: 'picked-second' },
    });

    const nonZero = await runModelRoutingScript(
      processes,
      { command: process.execPath, args: ['-e', 'process.exit(3)'], timeoutMs: 5_000 },
      { alias: 'ds', strategy: 'script', phase: 'admission', targets: [{ model: 'ds-a' }], context: {} },
    );
    expect(nonZero.ok).toBe(false);
    if (!nonZero.ok) expect(nonZero.reason).toBe('non_zero_exit');

    const badJson = await runModelRoutingScript(
      processes,
      { command: process.execPath, args: ['-e', 'console.log("not-json")'], timeoutMs: 5_000 },
      { alias: 'ds', strategy: 'script', phase: 'admission', targets: [{ model: 'ds-a' }], context: {} },
    );
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) expect(badJson.reason).toBe('invalid_json');

    const timedOut = await runModelRoutingScript(
      processes,
      { command: process.execPath, args: ['-e', 'setTimeout(()=>{}, 5000)'], timeoutMs: 120 },
      { alias: 'ds', strategy: 'script', phase: 'admission', targets: [{ model: 'ds-a' }], context: {} },
    );
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) expect(timedOut.reason).toBe('timeout');
  });
});

describe('virtual alias lifecycle, turn-admission hot-repoint, overflow upgrade, and dispatch', () => {
  it('supports CRUD, collision rejection, zero-cost alias adoption/detach, and cold snapshot restoration', async () => {
    const { ctx } = await createAgentHost();
    const aliases = ctx.get(IModelAliasService);
    const profile = ctx.get(IAgentProfileService);

    await expect(
      aliases.createAlias({
        name: 'mock-model',
        strategy: 'off',
        targets: [{ model: 'ds-b' }],
      }),
    ).rejects.toThrow(/collides with configured model/i);

    const created = await aliases.createAlias({
      name: 'ds',
      strategy: 'off',
      targets: [
        { model: 'ds-a', thinking_effort: 'high' },
        { model: 'ds-b', thinking_effort: 'low' },
      ],
    });
    expect(created.name).toBe('ds');
    expect(created.targets[0]?.model).toBe('ds-a');

    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: 'ds-a', thinking: 'high' });
    expect(profile.data().modelAlias).toBe('ds-a');
    expect(profile.data().modelBinding).toEqual({
      kind: 'concrete',
      ref: 'ds-a',
    });

    await profile.setModel('ds');
    expect(profile.data().modelAlias).toBe('ds-a');
    expect(profile.data().modelBinding?.kind).toBe('alias');
    expect(profile.data().modelBinding?.ref).toBe('ds');

    await ctx.get(IEventDispatcher).flush();
    const meta = await ctx.get(ISessionMetadata).read();
    expect(meta.agents?.['main']?.model).toBe('ds-a');
    expect(meta.agents?.['main']?.modelBinding).toMatchObject({
      kind: 'alias',
      ref: 'ds',
    });

    await profile.setModel('ds-a');
    expect(profile.data().modelAlias).toBe('ds-a');
    expect(profile.data().modelBinding?.kind).toBe('concrete');
    expect(profile.data().modelBinding?.ref).toBe('ds-a');
  });

  it('repoints an alias-bound session on next turn admission using unified precedence and effort_mismatch inheritance', async () => {
    const { ctx } = await createAgentHost();
    const aliases = ctx.get(IModelAliasService);
    const config = ctx.get(IConfigService);
    const profile = ctx.get(IAgentProfileService);
    const prompt = ctx.get(IAgentPromptService);

    await aliases.createAlias({
      name: 'ds',
      strategy: 'off',
      effort_mismatch: 'clamp_down',
      targets: [
        { model: 'ds-a' },
        { model: 'ds-b' },
      ],
    });

    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: 'ds', thinking: 'medium' });
    expect(profile.data().modelAlias).toBe('ds-a');
    expect(profile.data().thinkingLevel).toBe('medium');
    ctx.appendExchange(1, 'hello before repoint', 'ack before repoint', 10);

    await config.set(MODEL_SWITCH_SECTION, {
      aliasSwitchMode: 'direct',
      effortMismatch: 'target_default',
      rules: [],
    });
    await aliases.updateAlias('ds', { primary_model: 'ds-b' });
    ctx.kimiConfig = {
      ...ctx.kimiConfig,
      models: {
        ...ctx.kimiConfig.models,
        'ds-a': { ...ctx.kimiConfig.models!['ds-a']!, switchMode: 'fresh' },
      },
    };

    ctx.mockNextResponse({ type: 'text', text: 'repointed turn reply' });
    const receipt = await prompt.enqueue({
      id: 'p-repoint-1',
      message: { role: 'user', content: [{ type: 'text', text: 'continue on ds' }], toolCalls: [] },
    });
    expect((await receipt.completion).state).toBe('completed');

    expect(profile.data().modelAlias).toBe('ds-b');
    expect(profile.data().modelBinding).toMatchObject({
      kind: 'alias',
      ref: 'ds',
      requestedEffort: 'medium',
      effortSource: 'explicit',
    });
    expect(profile.getEffectiveThinkingLevel()).toBe('low');
    const contextText = ctx
      .get(IAgentContextMemoryService)
      .get()
      .flatMap((msg) => msg.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])))
      .join('\n');
    expect(contextText).toContain('repointed turn reply');
  });

  it('auto-upgrades overflowing direct switches to compact or fresh based on overflow_mode inheritance', async () => {
    const { ctx } = await createAgentHost();
    const config = ctx.get(IConfigService);
    const profile = ctx.get(IAgentProfileService);
    const switches = ctx.get(IAgentModelSwitchService);
    const tokens = ctx.get(IAgentTokenCountingService);

    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: 'ds-a', thinking: 'low' });
    ctx.appendExchange(1, 'long input '.repeat(120), 'long output '.repeat(120), 70_000);
    expect(tokens.get().size).toBeGreaterThanOrEqual(64_000);

    await config.set(MODEL_SWITCH_SECTION, { overflowMode: 'fresh' });
    const freshReceipt = await switches.execute({
      operationId: 'overflow-to-fresh',
      model: 'ds-small',
      mode: 'direct',
    });
    expect(freshReceipt.state, JSON.stringify(freshReceipt.error)).toBe('completed');
    expect(freshReceipt.mode).toBe('fresh');
    expect(freshReceipt.summaryGenerated).toBe(false);

    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: 'ds-a', thinking: 'low' });
    ctx.appendExchange(2, 'second long input '.repeat(120), 'second long output '.repeat(120), 70_000);
    await config.set(MODEL_SWITCH_SECTION, { overflowMode: 'compact' });
    ctx.mockNextResponse({ type: 'text', text: 'Compacted summary for smaller window.' });

    const compactReceipt = await switches.execute({
      operationId: 'overflow-to-compact',
      model: 'ds-small',
      mode: 'direct',
    });
    expect(compactReceipt.state, JSON.stringify(compactReceipt.error)).toBe('completed');
    expect(compactReceipt.mode).toBe('compact');
    expect(compactReceipt.summaryGenerated).toBe(true);
  });

  it('runs a configured routing script at turn admission and falls back to targets[0] when the script fails', async () => {
    const { ctx } = await createAgentHost();
    const aliases = ctx.get(IModelAliasService);
    const profile = ctx.get(IAgentProfileService);
    const prompt = ctx.get(IAgentPromptService);

    await aliases.createScript({
      id: 'select_second',
      command: process.execPath,
      args: [
        '-e',
        'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const i=JSON.parse(s);console.log(JSON.stringify({model:i.targets[1].model}));});',
      ],
      timeout_ms: 5_000,
    });
    await aliases.createScript({
      id: 'broken_script',
      command: process.execPath,
      args: ['-e', 'process.exit(2)'],
      timeout_ms: 5_000,
    });
    await aliases.createAlias({
      name: 'routed',
      strategy: 'script',
      script: 'select_second',
      targets: [{ model: 'ds-a' }, { model: 'ds-b' }],
    });

    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: 'routed', thinking: 'low' });
    expect(profile.data().modelAlias).toBe('ds-a');

    ctx.mockNextResponse({ type: 'text', text: 'selected ds-b via script' });
    const turn1 = await prompt.enqueue({
      id: 'p-script-1',
      message: { role: 'user', content: [{ type: 'text', text: 'run scripted routing' }], toolCalls: [] },
    });
    expect((await turn1.completion).state).toBe('completed');
    expect(profile.data().modelAlias).toBe('ds-b');

    await aliases.updateAlias('routed', { script: 'broken_script' });
    ctx.mockNextResponse({ type: 'text', text: 'fallback to primary ds-a' });
    const turn2 = await prompt.enqueue({
      id: 'p-script-2',
      message: { role: 'user', content: [{ type: 'text', text: 'run broken script' }], toolCalls: [] },
    });
    expect((await turn2.completion).state).toBe('completed');
    expect(profile.data().modelAlias).toBe('ds-a');
  });

  it('resolves virtual aliases in subagent dispatch while enforcing deny_models on alias and concrete target', async () => {
    const { ctx } = await createAgentHost();
    const aliases = ctx.get(IModelAliasService);
    const dispatch = ctx.get(ISessionDispatchService) as unknown as {
      resolveBinding(input: unknown, target: unknown, caller: unknown): {
        model: string;
        thinking?: string;
        modelBinding?: unknown;
      };
    };

    await aliases.createAlias({
      name: 'ds',
      strategy: 'off',
      targets: [
        { model: 'ds-a', thinking_effort: 'high' },
        { model: 'ds-b', thinking_effort: 'low' },
      ],
    });

    const makeTarget = (overrides: { allowedModels?: string[]; denyModels?: string[] } = {}) => {
      const base = normalizeAgentProfile({
        name: 'worker',
        systemPrompt: () => 'worker',
        allowedModels: overrides.allowedModels,
        denyModels: overrides.denyModels,
      });
      return {
        selection: { profile: base },
        effectiveProfile: base,
      };
    };

    const resolved = dispatch.resolveBinding(
      { modelAlias: 'ds' },
      makeTarget({ allowedModels: ['ds'] }),
      ctx.get(IAgentProfileService).data(),
    );
    expect(resolved.model).toBe('ds-a');
    expect(resolved.thinking).toBe('high');
    expect(resolved.modelBinding).toMatchObject({
      kind: 'alias',
      ref: 'ds',
      requestedEffort: null,
      effortSource: 'target',
    });

    expect(() =>
      dispatch.resolveBinding(
        { modelAlias: 'ds' },
        makeTarget({ denyModels: ['ds'] }),
        ctx.get(IAgentProfileService).data(),
      ),
    ).toThrow(/deny_models/i);

    expect(() =>
      dispatch.resolveBinding(
        { modelAlias: 'ds' },
        makeTarget({ denyModels: ['ds-a'] }),
        ctx.get(IAgentProfileService).data(),
      ),
    ).toThrow(/deny_models/i);

    const profile = ctx.get(IAgentProfileService);
    const allowedWorker = normalizeAgentProfile({
      name: 'worker-alias-allowed',
      systemPrompt: () => 'worker',
      allowedModels: ['ds'],
    });
    await profile.bind({
      resolvedProfile: allowedWorker,
      model: 'ds',
      delegationPosition: 'sub',
    });
    expect(profile.data().modelAlias).toBe('ds-a');
    expect(profile.data().modelBinding).toMatchObject({ kind: 'alias', ref: 'ds' });

    const deniedWorker = normalizeAgentProfile({
      name: 'worker-alias-denied',
      systemPrompt: () => 'worker',
      denyModels: ['ds'],
    });
    await expect(
      profile.bind({
        resolvedProfile: deniedWorker,
        model: 'ds',
        delegationPosition: 'sub',
      }),
    ).rejects.toThrow(/deny_models/i);
  });

  it('persists nullable patches and deletes via config.replace on ModelAliasService', async () => {
    const { ctx } = await createAgentHost();
    const aliases = ctx.get(IModelAliasService);

    await aliases.createScript({
      id: 'temp_script',
      command: process.execPath,
      args: ['-e', 'console.log("{}")'],
      timeout_ms: 2000,
    });
    await aliases.createAlias({
      name: 'ephemeral',
      strategy: 'script',
      script: 'temp_script',
      switch_mode: 'compact',
      overflow_mode: 'fresh',
      effort_mismatch: 'clamp_down',
      targets: [{ model: 'ds-a' }, { model: 'ds-b' }],
    });

    await aliases.updateAlias('ephemeral', {
      strategy: 'off',
      script: null,
      switch_mode: null,
      overflow_mode: null,
      effort_mismatch: null,
    });
    const afterPatch = aliases.get('ephemeral');
    expect(afterPatch).toBeDefined();
    expect(afterPatch?.script).toBeUndefined();
    expect(afterPatch?.switchMode).toBeUndefined();
    expect(afterPatch?.overflowMode).toBeUndefined();
    expect(afterPatch?.effortMismatch).toBeUndefined();

    await aliases.deleteAlias('ephemeral');
    expect(aliases.get('ephemeral')).toBeUndefined();
    expect(aliases.list().some((a) => a.name === 'ephemeral')).toBe(false);

    await aliases.deleteScript('temp_script');
    expect(aliases.getScript('temp_script')).toBeUndefined();
    expect(aliases.listScripts().some((s) => s.id === 'temp_script')).toBe(false);
  });

  it('preserves alias binding across rebuildPromptContext and after_model_switch queued prompts', async () => {
    const { ctx } = await createAgentHost();
    const aliases = ctx.get(IModelAliasService);
    const profile = ctx.get(IAgentProfileService);
    const prompt = ctx.get(IAgentPromptService);

    await aliases.createAlias({
      name: 'ds',
      strategy: 'off',
      targets: [{ model: 'ds-a', thinking_effort: 'high' }, { model: 'ds-b', thinking_effort: 'low' }],
    });

    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: 'ds', thinking: 'high' });
    expect(profile.data().modelBinding).toMatchObject({ kind: 'alias', ref: 'ds' });

    await profile.rebuildPromptContext();
    expect(profile.data().modelAlias).toBe('ds-a');
    expect(profile.data().modelBinding).toMatchObject({ kind: 'alias', ref: 'ds' });

    const switchReceipt = await prompt.switchModel({
      operationId: 'switch-to-alias-ds',
      model: 'ds',
      mode: 'direct',
    });
    expect(switchReceipt.state).toBe('completed');
    expect(switchReceipt.binding?.modelBinding).toMatchObject({ kind: 'alias', ref: 'ds' });

    ctx.mockNextResponse({ type: 'text', text: 'after switch reply' });
    const queuedTurn = await prompt.enqueue({
      id: 'p-after-switch-alias',
      execution: { afterModelSwitch: 'switch-to-alias-ds' },
      message: { role: 'user', content: [{ type: 'text', text: 'hello after switch' }], toolCalls: [] },
    });
    expect((await queuedTurn.completion).state).toBe('completed');
    expect(profile.data().modelAlias).toBe('ds-a');
    expect(profile.data().modelBinding).toMatchObject({ kind: 'alias', ref: 'ds' });
  });

  it('runs routing script on turn 1 when explicitly selecting a scripted alias via prompt execution', async () => {
    const { ctx } = await createAgentHost();
    const aliases = ctx.get(IModelAliasService);
    const profile = ctx.get(IAgentProfileService);
    const prompt = ctx.get(IAgentPromptService);

    await aliases.createScript({
      id: 'pick_b',
      command: process.execPath,
      args: ['-e', 'console.log(JSON.stringify({ model: "ds-b", thinking_effort: "high" }))'],
      timeout_ms: 5_000,
    });
    await aliases.createAlias({
      name: 'routed_first',
      strategy: 'script',
      script: 'pick_b',
      targets: [{ model: 'ds-a' }, { model: 'ds-b' }],
    });

    ctx.mockNextResponse({ type: 'text', text: 'turn 1 on ds-b' });
    const turn = await prompt.enqueue({
      id: 'p-explicit-scripted-turn1',
      execution: { model: 'routed_first' },
      message: { role: 'user', content: [{ type: 'text', text: 'first message' }], toolCalls: [] },
    });
    expect((await turn.completion).state).toBe('completed');
    expect(profile.data().modelAlias).toBe('ds-b');
    expect(profile.data().modelBinding).toMatchObject({ kind: 'alias', ref: 'routed_first' });
  });

  it('enforces alias_confirm on repoint, applies effort_mismatch on concrete switches, and exempts same-physical-model adoption from overflow', async () => {
    const { ctx } = await createAgentHost();
    const aliases = ctx.get(IModelAliasService);
    const config = ctx.get(IConfigService);
    const profile = ctx.get(IAgentProfileService);
    const prompt = ctx.get(IAgentPromptService);
    const switches = ctx.get(IAgentModelSwitchService);

    await aliases.createAlias({
      name: 'ds',
      strategy: 'off',
      targets: [{ model: 'ds-a' }, { model: 'ds-b' }],
    });
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: 'ds', thinking: 'medium' });
    await config.set(MODEL_SWITCH_SECTION, {
      aliasSwitchMode: 'direct',
      aliasConfirm: true,
      effortMismatch: 'clamp_down',
      overflowMode: 'fresh',
      rules: [],
    });
    await aliases.updateAlias('ds', { primary_model: 'ds-b' });

    const blocked = await prompt.enqueue({
      id: 'p-confirm-blocked',
      message: { role: 'user', content: [{ type: 'text', text: 'should need confirmation' }], toolCalls: [] },
    });
    expect((await blocked.completion).state).toBe('failed');
    expect(profile.data().modelAlias).toBe('ds-a');

    ctx.mockNextResponse({ type: 'text', text: 'confirmed repoint reply' });
    const confirmed = await prompt.enqueue({
      id: 'p-confirm-ok',
      execution: { confirmAliasRepoint: true },
      message: { role: 'user', content: [{ type: 'text', text: 'confirmed repoint' }], toolCalls: [] },
    });
    expect((await confirmed.completion).state).toBe('completed');
    expect(profile.data().modelAlias).toBe('ds-b');

    const concreteEffortReceipt = await switches.execute({
      operationId: 'concrete-effort-clamp',
      model: 'ds-b',
      thinking: 'medium',
      mode: 'direct',
    });
    expect(concreteEffortReceipt.state).toBe('completed');
    expect(concreteEffortReceipt.binding?.thinking).toBe('low');

    await aliases.createAlias({
      name: 'small_alias',
      strategy: 'off',
      targets: [{ model: 'ds-small' }],
    });
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: 'ds-small', thinking: 'low' });
    ctx.appendExchange(1, 'heavy '.repeat(120), 'heavy '.repeat(120), 62_000);
    const adoptReceipt = await switches.execute({
      operationId: 'same-model-adopt-near-cap',
      model: 'small_alias',
      mode: 'direct',
    });
    expect(adoptReceipt.state).toBe('completed');
    expect(adoptReceipt.mode).toBe('direct');
    expect(profile.data().modelBinding).toMatchObject({ kind: 'alias', ref: 'small_alias' });

    const setDefaultRes = await ctx.get(IModelCatalog).setDefaultModel('ds');
    expect(setDefaultRes.default_model).toBe('ds');
    expect(setDefaultRes.model.id).toBe('ds-b');

    const effective = resolveEffectiveSessionModel(ctx.get(IModelService), {}, undefined, aliases);
    expect(effective.model).toBe('ds-b');
    expect(effective.modelBinding).toMatchObject({ kind: 'alias', ref: 'ds' });
  });

  it('rejects forbidden concrete switch on alias-constrained child without mutating or hanging, and enforces allowed_efforts on same-target scripts', async () => {
    const { ctx } = await createAgentHost();
    const aliases = ctx.get(IModelAliasService);
    const profile = ctx.get(IAgentProfileService);
    const prompt = ctx.get(IAgentPromptService);
    const switches = ctx.get(IAgentModelSwitchService);

    await aliases.createScript({
      id: 'bump_effort_same_model',
      command: process.execPath,
      args: ['-e', 'console.log(JSON.stringify({ model: "ds-a", thinking_effort: "high" }))'],
      timeout_ms: 5_000,
    });
    await aliases.createAlias({
      name: 'ds',
      strategy: 'off',
      targets: [{ model: 'ds-a', thinking_effort: 'low' }],
    });
    await aliases.createAlias({
      name: 'routed_effort',
      strategy: 'script',
      script: 'bump_effort_same_model',
      targets: [{ model: 'ds-a', thinking_effort: 'low' }],
    });

    const restrictedChild = normalizeAgentProfile({
      name: 'restricted-child',
      systemPrompt: () => 'restricted child',
      allowedModels: ['ds'],
      allowedEfforts: ['low'],
    });
    await profile.bind({
      resolvedProfile: restrictedChild,
      model: 'ds',
      thinking: 'low',
      delegationPosition: 'sub',
    });
    expect(profile.data().modelAlias).toBe('ds-a');
    expect(profile.data().modelBinding).toMatchObject({ kind: 'alias', ref: 'ds' });

    const rejected = await switches.execute({
      operationId: 'forbidden-concrete-switch',
      model: 'ds-small',
      mode: 'direct',
    });
    expect(rejected.state).toBe('failed');
    expect(profile.data().modelAlias).toBe('ds-a');
    expect(profile.data().modelBinding).toMatchObject({ kind: 'alias', ref: 'ds' });

    const validFollowup = await switches.execute({
      operationId: 'valid-alias-switch-after-reject',
      model: 'ds',
      mode: 'direct',
    });
    expect(validFollowup.state).toBe('completed');

    const effortChild = normalizeAgentProfile({
      name: 'effort-child',
      systemPrompt: () => 'effort child',
      allowedModels: ['routed_effort'],
      allowedEfforts: ['low'],
    });
    await profile.bind({
      resolvedProfile: effortChild,
      model: 'routed_effort',
      thinking: 'low',
      delegationPosition: 'sub',
    });
    const blockedEffort = await prompt.enqueue({
      id: 'p-same-target-forbidden-effort',
      message: { role: 'user', content: [{ type: 'text', text: 'bump effort' }], toolCalls: [] },
    });
    expect((await blockedEffort.completion).state).toBe('failed');
    expect(profile.getEffectiveThinkingLevel()).toBe('low');
  });

  it('preserves Follow-target effort provenance across after_model_switch and maps explicit alias effort mismatch on already-bound sessions', async () => {
    const { ctx } = await createAgentHost();
    const aliases = ctx.get(IModelAliasService);
    const config = ctx.get(IConfigService);
    const profile = ctx.get(IAgentProfileService);
    const prompt = ctx.get(IAgentPromptService);

    await aliases.createAlias({
      name: 'ds',
      strategy: 'off',
      targets: [
        { model: 'ds-a', thinking_effort: 'high' },
        { model: 'ds-b', thinking_effort: 'low' },
      ],
    });
    await aliases.createAlias({
      name: 'b_only',
      strategy: 'off',
      effort_mismatch: 'clamp_down',
      targets: [{ model: 'ds-b' }],
    });
    await config.set(MODEL_SWITCH_SECTION, {
      aliasSwitchMode: 'direct',
      aliasConfirm: false,
      effortMismatch: 'clamp_down',
      rules: [],
    });

    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: 'ds-small', thinking: 'low' });
    const switchReceipt = await prompt.switchModel({
      operationId: 'switch-follow-target',
      model: 'ds',
      mode: 'direct',
    });
    expect(switchReceipt.state).toBe('completed');
    expect(switchReceipt.binding?.modelBinding).toMatchObject({
      kind: 'alias',
      ref: 'ds',
      requestedEffort: null,
      effortSource: 'target',
    });

    ctx.mockNextResponse({ type: 'text', text: 'turn after follow-target switch' });
    const turn1 = await prompt.enqueue({
      id: 'p-after-follow-target',
      execution: { afterModelSwitch: 'switch-follow-target' },
      message: { role: 'user', content: [{ type: 'text', text: 'first after switch' }], toolCalls: [] },
    });
    expect((await turn1.completion).state).toBe('completed');
    expect(profile.data().modelBinding).toMatchObject({
      kind: 'alias',
      ref: 'ds',
      requestedEffort: null,
      effortSource: 'target',
    });

    await aliases.updateAlias('ds', { primary_model: 'ds-b' });
    ctx.mockNextResponse({ type: 'text', text: 'turn after promote to b/low' });
    const turn2 = await prompt.enqueue({
      id: 'p-after-promote-follow-target',
      message: { role: 'user', content: [{ type: 'text', text: 'follow b low' }], toolCalls: [] },
    });
    expect((await turn2.completion).state).toBe('completed');
    expect(profile.data().modelAlias).toBe('ds-b');
    expect(profile.getEffectiveThinkingLevel()).toBe('low');

    ctx.mockNextResponse({ type: 'text', text: 'explicit alias mismatch mapped' });
    const turn3 = await prompt.enqueue({
      id: 'p-bound-explicit-alias-mismatch',
      execution: { model: 'b_only', thinking: 'xhigh' },
      message: { role: 'user', content: [{ type: 'text', text: 'use b_only xhigh' }], toolCalls: [] },
    });
    expect((await turn3.completion).state).toBe('completed');
    expect(profile.data().modelAlias).toBe('ds-b');
    expect(profile.getEffectiveThinkingLevel()).toBe('high');
    expect(profile.data().modelBinding).toMatchObject({
      kind: 'alias',
      ref: 'b_only',
      requestedEffort: 'xhigh',
      effortSource: 'explicit',
    });
  });
});
