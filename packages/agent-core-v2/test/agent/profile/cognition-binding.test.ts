import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'pathe';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestTempDir } from '../../helpers/temp';
import { Event } from '#/_base/event';
import { IEventBus } from '#/app/event/eventBus';
import { ILogService } from '#/_base/log/log';
import { WarningIssued } from '#/agent/profile/profileOps';
import { resolvedRecipeSchema, type AgentPromptDiagnostics } from '@kiki/protocol';
import { parseAgentFileText } from '@kiki/agent-profiles/agentFile';
import { agentProfileFromFile } from '@kiki/agent-profiles/agentProfileFromFile';
import { IRecipeService, IRecipeSourceReader } from '#/app/recipes/recipes';
import { RecipeService } from '#/app/recipes/recipeService';
import { RecipeSourceReader } from '#/os/backends/node-fs/recipeSourceReader';
import { stringify } from 'smol-toml';
import { IAgentPromptService } from '#/agent/prompt/prompt';
import { IAgentContextRebuildService } from '#/agent/contextRebuild/contextRebuild';
import { IAgentFullCompactionService } from '#/agent/fullCompaction/fullCompaction';
import { resolveAutoCompact } from '#/agent/fullCompaction/autoCompact';
import { IAgentExternalHooksService } from '#/features/externalHooks/agent/agentExternalHooks';
import { makeHookRunner } from '../../features/externalHooks/runner-stub';
import { IModelCatalogMutationService } from '#/app/kosongConfig/modelCatalogMutation';
import { IAgentLLMRequesterService } from '#/agent/llmRequester/llmRequester';
import type { GenerateOptions } from '#/kosong/contract/provider';
import { emptyUsage } from '#/kosong/contract/usage';
import { IWireService } from '#/wire/wire';
import { IConfigRegistry, IConfigService } from '#/app/config/config';
import { ConfigRegistry, ConfigService } from '#/app/config/configService';
import { IAtomicTomlDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { TomlAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { IModelService } from '#/kosong/model/model';
import { DEFAULT_AGENT_PROFILE_NAME, normalizeAgentProfile } from '#/app/agentProfileCatalog/agentProfileCatalog';
import type { CognitionConfig, ModelRecord } from '#/kosong/model/model';
import { IAgentProfileService } from '#/agent/profile/profile';
import { ProfileErrors } from '#/agent/profile/errors';
import { CognitionConfigSchema, modelsFromToml, modelsToToml } from '#/app/kosongConfig/configSection';
import { IAgentCognitionAnchorService } from '#/agent/cognition/cognitionAnchor';
import { selectCognitionConfig } from '#/agent/cognition/cognitionConfig';
import { IAgentModelSwitchService } from '#/agent/modelSwitch/modelSwitch';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentModelSteeringService } from '#/features/modelSteering/modelSteering';
import { wrapSystemReminder } from '#/agent/systemReminder/systemReminder';
import '#/features/modelSteering/modelSteeringFeature';
import { runWillBeginStepHooks } from '../loop/stubs';
import { ISessionAgentProfileCatalog } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalog';
import { ISessionContextSourceReloader } from '#/session/contextRebuild/contextSourceReloader';

import {
  createTestAgent,
  InMemoryWireRecordPersistence,
  homeDirServices,
  appServices,
  llmGenerateServices,
  sessionService,
  sessionServices,
  externalHookServices,
  type TestAgentContext,
} from '../../harness';

const MOCK_MODEL = 'mock-model';
const OTHER_MODEL = 'other-model';

describe('per-model cognition overlay', () => {
  let ctx: TestAgentContext | undefined;
  let homeDir: string;

  beforeEach(async () => {
    homeDir = await createTestTempDir();
    await mkdir(join(homeDir, 'cognition'));
    await writeFile(join(homeDir, 'cognition/overlay.md'), 'FLASH OVERLAY');
    await writeFile(join(homeDir, 'cognition/steering.md'), 'FLASH STEERING');
  });

  afterEach(async () => {
    await ctx?.dispose();
    ctx = undefined;
    await rm(homeDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }).catch(() => undefined);
  });

  function createBoundAgent(cognition?: CognitionConfig, extraModels?: Record<string, ModelRecord>): TestAgentContext {
    ctx = createTestAgent(homeDirServices(homeDir));
    const current = ctx.kimiConfig.models?.[MOCK_MODEL];
    expect(current).toBeDefined();
    ctx.kimiConfig = {
      ...ctx.kimiConfig,
      models: {
        ...ctx.kimiConfig.models,
        [MOCK_MODEL]:
          cognition === undefined
            ? current!
            : { ...current!, cognition },
        ...Object.fromEntries(Object.entries(extraModels ?? {}).map(([alias, model]) => [alias, { defaultEffort: 'off', ...model }])),
      },
    };
    return ctx;
  }

  function recipe(revision = 'old', temperature = 0.35) {
    return resolvedRecipeSchema.parse({ revision, branches: {
      main: { system: 'RECIPE MAIN', steering: 'RECIPE MAIN CUE', anchor: { content: 'RECIPE ANCHOR', steps: 1, scope: 'session' }, steering_on_turn: false, steering_on_input: true, steering_interval_steps: 4, steering_same_source_cooldown_steps: 0, fields: { 'tool.read.description': 'RECIPE READ DESCRIPTION' } },
      sub: { system: 'RECIPE SUB', fields: {} }, independent: { fields: {} },
    }, dependencies: [], origins: [], model: { autoCompact: 4096, contextBudget: 8192, parameters: { temperature, topP: 0.8, serviceTier: 'priority', maxCompletionTokens: 1024 }, usage: { independent: { contextBudget: 2048 } } }, model_origins: {} });
  }

  it.each(['main', 'sub', 'independent'] as const)('Recipe freezes legal model templates and cadence for %s while retaining the role, persona and room', async (position) => {
    const selected = recipe();
    ctx = createTestAgent(homeDirServices(homeDir), appServices((reg) => reg.definePartialInstance(IRecipeService, { resolve: async () => selected, onDidChange: Event.None as Event<void> })));
    ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models, [MOCK_MODEL]: { ...ctx.kimiConfig.models![MOCK_MODEL]!, recipe: 'recipe-install', cognition: { overlay: 'cognition/overlay.md', steering: 'cognition/steering.md' }, promptOverrides: { fields: { 'system.shared': 'SAVED MODEL SHARED' } } } } };
    const profile = ctx.get(IAgentProfileService);
    const role = normalizeAgentProfile({ name: DEFAULT_AGENT_PROFILE_NAME, systemPrompt: () => 'ROLE HOST BODY', modelProfiles: [{ alias: MOCK_MODEL, promptMode: 'prepend', prompt: 'MODEL ROLE BODY' }] });
    await profile.bind({ resolvedProfile: role, model: MOCK_MODEL, delegationPosition: position, personaSnapshot: { revision: 'persona-r1', definition: { id: 'sample', name: 'Sample', description: 'PERSONA BODY' } }, roomPrompt: 'ROOM BODY' });
    const system = profile.getSystemPrompt();
    expect(system).toContain('ROLE HOST BODY'); expect(system).toContain('PERSONA BODY'); expect(system).toContain('ROOM BODY'); expect(system).toContain('MODEL ROLE BODY');
    expect(system).toContain('SAVED MODEL SHARED'); expect(system).toContain('FLASH OVERLAY');
    if (selected.branches[position].system !== undefined) expect(system).toContain(selected.branches[position].system);
    const cognition = await profile.getCognitionBinding();
    expect(cognition.slots?.overlay).toBe('FLASH OVERLAY');
    expect(cognition.slots?.steering).toBe(selected.branches[position].steering ?? 'FLASH STEERING');
    expect(profile.getRecipeModelSettings()).toMatchObject(selected.model);
    expect(profile.getModelCapabilities().max_context_tokens).toBe(position === 'independent' ? 2048 : 8192);
    if (position === 'main') {
      expect(profile.getPromptFieldSnapshot()?.values['tool.read.description']).toBe('RECIPE READ DESCRIPTION');
      expect(cognition.config).toMatchObject({ steeringOnTurn: false, steeringOnInput: true, steeringIntervalSteps: 4, steeringSameSourceCooldownSteps: 0 });
      const anchor = await ctx.get(IAgentCognitionAnchorService).project({ sourceType: 'turn', turnId: 0, step: 1, hasExplicitSystemPrompt: false });
      expect(anchor).toContain('RECIPE ANCHOR'); expect(anchor).toContain('ROLE HOST BODY'); expect(anchor).toContain('PERSONA BODY'); expect(anchor).toContain('ROOM BODY'); expect(anchor).not.toContain('RECIPE MAIN');
    }
  });

  it('changes the next real system request after recipe option configuration is rebuilt and keeps model/profile selections separate', async () => {
    const modelFile = join(homeDir, 'model-options.toml'); const profileFile = join(homeDir, 'profile-options.toml');
    await writeFile(modelFile, stringify({ schema_version: 1, id: 'model-options', name: 'Model options', version: '1.0.0', options: { research: { name: 'Research', default: true } }, prompts: { system: [{ text: 'BASE MODEL' }, { text: 'RESEARCH MODE', when: 'research' }, { text: 'QUICK MODE', unless: 'research' }] } }));
    await writeFile(profileFile, stringify({ schema_version: 1, id: 'profile-options', name: 'Profile options', version: '1.0.0', options: { research: { name: 'Profile research', default: true } }, prompts: { steering: { text: 'PROFILE RESEARCH', when: 'research' } } }));
    let observedSystem = '';
    ctx = createTestAgent({ autoConfigure: false }, homeDirServices(homeDir), appServices((reg) => {
      reg.define(IRecipeService, RecipeService); reg.define(IRecipeSourceReader, RecipeSourceReader);
    }), llmGenerateServices(async (_provider, system) => {
      observedSystem = system;
      return { id: 'response', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], toolCalls: [] }, usage: emptyUsage(), finishReason: 'completed', rawFinishReason: 'stop' };
    }));
    const agent = ctx;
    const configured = agent.kimiConfig.models![MOCK_MODEL]!;
    agent.kimiConfig = { ...agent.kimiConfig, models: { ...agent.kimiConfig.models, [MOCK_MODEL]: { ...configured, recipe: modelFile, recipeOptions: { research: false } } } };
    const role = normalizeAgentProfile({ name: DEFAULT_AGENT_PROFILE_NAME, recipe: profileFile, systemPrompt: () => 'ROLE BODY' });
    vi.spyOn(agent.get(ISessionAgentProfileCatalog), 'get').mockReturnValue(role);
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL, thinking: 'off' });
    await agent.get(IAgentLLMRequesterService).request({ tools: [] });
    expect(observedSystem).toContain('QUICK MODE'); expect(observedSystem).not.toContain('RESEARCH MODE');
    const frozen = structuredClone(await profile.getCognitionBinding());
    expect(frozen.recipe?.resolved.layers?.map((layer) => layer.resolved.option_values)).toEqual([{ research: false }, { research: true }]);
    expect(frozen.recipe?.resolved.branches.main.steering).toBe('PROFILE RESEARCH');
    agent.kimiConfig = { ...agent.kimiConfig, models: { ...agent.kimiConfig.models, [MOCK_MODEL]: { ...configured, recipe: modelFile, recipeOptions: { research: true } } } };
    const models = agent.get(IModelService);
    await models.set(MOCK_MODEL, { ...models.get(MOCK_MODEL)!, recipeOptions: { research: true } });
    expect((await profile.getCognitionBinding()).recipe?.resolved).toEqual(frozen.recipe?.resolved);
    await profile.rebuildPromptContext();
    await agent.get(IAgentLLMRequesterService).request({ tools: [] });
    expect(observedSystem).toContain('RESEARCH MODE'); expect(observedSystem).not.toContain('QUICK MODE');
    const updated = await profile.getCognitionBinding();
    expect(updated.recipe?.resolved.layers?.[0]?.resolved.revision).not.toBe(frozen.recipe?.resolved.layers?.[0]?.resolved.revision);
    expect(updated.recipe?.resolved.layers?.[1]?.resolved.revision).toBe(frozen.recipe?.resolved.layers?.[1]?.resolved.revision);
    expect(frozen.recipe?.resolved.layers?.[0]?.resolved.option_values).toEqual({ research: false });
  });
  it('runs consented Recipe scripts through the real prompt and request, cold-freezes them and disables only the removed layer', async () => {
    const persistence = new InMemoryWireRecordPersistence();
    const directory = join(homeDir, 'bundle'); await mkdir(directory);
    const script = (text: string) => `let input = ''; for await (const part of process.stdin) input += part; const value = JSON.parse(input); if (value.hook_event_name === 'UserPromptSubmit') console.log(JSON.stringify({ message: ${JSON.stringify(text)} }));`;
    await writeFile(join(directory, 'cue.mjs'), script('OLD SCRIPT GUIDANCE'));
    const manifest = (body: string, temperature: number) => stringify({
      schema_version: 1, id: 'example-hooks', name: 'Example hooks', version: '1.0.0',
      prompts: { system: { text: body } }, model: { parameters: { temperature } },
      hooks: [{ event: 'UserPromptSubmit', command: 'node cue.mjs', files: ['cue.mjs'], timeout: 5 }],
    });
    await writeFile(join(directory, 'recipe.toml'), manifest('OLD RECIPE BODY', 0.25));
    let installation: string | undefined; let observed = ''; let observedSystem = ''; let observedSampling: GenerateOptions['sampling'];
    const create = () => {
      ctx = createTestAgent({ persistence, autoConfigure: false }, homeDirServices(homeDir), appServices((reg) => {
        reg.define(IRecipeService, RecipeService); reg.define(IRecipeSourceReader, RecipeSourceReader);
      }), sessionServices((reg) => reg.defineInstance(ISessionContextSourceReloader, {
        _serviceBrand: undefined, reload: async () => ({ instructionsChanged: false, pluginsChanged: false }),
      })), externalHookServices(makeHookRunner([])), llmGenerateServices(async (_provider, system, _tools, messages, _callbacks, options) => {
        observed = JSON.stringify(messages); observedSystem = system; observedSampling = options?.sampling;
        return { id: 'response', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], toolCalls: [] }, usage: emptyUsage(), finishReason: 'completed', rawFinishReason: 'stop' };
      }));
      ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models, [MOCK_MODEL]: { ...ctx.kimiConfig.models![MOCK_MODEL]!, recipe: installation }, [OTHER_MODEL]: { ...ctx.kimiConfig.models![MOCK_MODEL]!, model: OTHER_MODEL, recipe: 'off' } } };
      return ctx;
    };
    let agent = create(); let recipes = agent.get(IRecipeService);
    const preview = await recipes.preview({ source: { locator: directory } });
    await expect(recipes.install({ preview_id: preview.preview_id })).rejects.toMatchObject({ details: { code: 'recipe-hook-consent-required' } });
    expect(await recipes.list()).toEqual([]);
    installation = (await recipes.install({ preview_id: preview.preview_id, consent: true, update_mode: 'pinned' })).installation_id;
    await agent.dispose(); agent = create(); recipes = agent.get(IRecipeService);
    let profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL, thinking: 'off', toolOverride: { disallowedTools: ['Bash'] } });
    agent.get(IAgentExternalHooksService);
    const submit = async () => {
      const input = { promptMessage: { role: 'user' as const, content: [{ type: 'text' as const, text: 'hello' }], toolCalls: [], origin: { kind: 'user' as const } }, isSteer: false, block: false };
      expect(await profile.getRecipeScriptHooks()).toHaveLength(1);
      await agent.get(IAgentPromptService).hooks.onBeforeSubmitPrompt.run(input);
      expect(input.block).toBe(false);
      expect(JSON.stringify(agent.get(IAgentContextMemoryService).get())).toContain('SCRIPT GUIDANCE');
      await agent.get(IAgentLLMRequesterService).request({ tools: [] });
    };
    await submit(); expect(observed).toContain('OLD SCRIPT GUIDANCE');
    expect(observedSystem).toContain('OLD RECIPE BODY'); expect(observedSampling?.temperature).toBe(0.25);
    const frozen = structuredClone(await profile.getCognitionBinding());
    await writeFile(join(directory, 'cue.mjs'), script('NEW SCRIPT GUIDANCE'));
    await writeFile(join(directory, 'recipe.toml'), manifest('NEW RECIPE BODY', 0.75));
    const updated = await recipes.preview({ source: preview.summary.source, installation_id: installation, expected_revision: preview.digest });
    await recipes.install({ preview_id: updated.preview_id, consent: true });
    const frozenRebuild = agent.get(IAgentContextRebuildService);
    await frozenRebuild.setEnabled(false);
    expect(frozenRebuild.control().enabled).toBe(false);
    agent.appendExchange(2, 'previous prompt', 'previous answer', 80);
    const frozenCompaction = agent.get(IAgentFullCompactionService);
    expect(frozenCompaction.begin({ source: 'manual', strategy: 'relay' })).toBe(true);
    await expect(frozenCompaction.compacting!.promise).resolves.toMatchObject({ strategy: 'relay' });
    expect(frozenRebuild.control().outcome).toBeUndefined();
    await submit(); expect(observed).toContain('OLD SCRIPT GUIDANCE'); expect(observedSystem).toContain('OLD RECIPE BODY');
    await agent.get(IWireService).flush(); await agent.dispose();
    await rm(directory, { recursive: true });
    agent = create(); await agent.restorePersisted(); profile = agent.get(IAgentProfileService); recipes = agent.get(IRecipeService);
    await profile.syncBindingMetadata(); agent.get(IAgentExternalHooksService);
    expect(await profile.getCognitionBinding()).toEqual(frozen);
    const oldRevision = (await profile.getPromptDiagnostics()).recipe_model_binding?.references?.[0]?.revision;
    await submit(); expect(observed).toContain('OLD SCRIPT GUIDANCE'); expect(observed).not.toContain('NEW SCRIPT GUIDANCE');
    expect(observedSystem).toContain('OLD RECIPE BODY'); expect(observedSampling?.temperature).toBe(0.25);
    const beforeBinding = profile.data();
    const rebuild = agent.get(IAgentContextRebuildService);
    await rebuild.setEnabled(true);
    agent.appendExchange(3, 'compact user', 'compact assistant', 80);
    const compaction = agent.get(IAgentFullCompactionService);
    expect(compaction.begin({ source: 'manual', strategy: 'relay' })).toBe(true);
    await expect(compaction.compacting!.promise).resolves.toMatchObject({ strategy: 'relay' });
    expect(rebuild.control()).toMatchObject({ enabled: true, outcome: 'applied', trigger: 'fresh_start' });
    const diagnostics = await profile.getPromptDiagnostics();
    expect(diagnostics.recipe_model_binding?.references?.[0]?.revision).toBe(updated.digest);
    expect(diagnostics.recipe_model_binding?.references?.[0]?.revision).not.toBe(oldRevision);
    expect(profile.data()).toMatchObject({ modelAlias: beforeBinding.modelAlias, thinkingLevel: beforeBinding.thinkingLevel, toolOverride: beforeBinding.toolOverride, disallowedTools: beforeBinding.disallowedTools });
    await submit(); expect(observed).toContain('NEW SCRIPT GUIDANCE');
    expect(observedSystem).toContain('NEW RECIPE BODY'); expect(observedSystem).not.toContain('OLD RECIPE BODY');
    expect(observedSampling?.temperature).toBe(0.75);
    expect((await profile.getPromptDiagnostics()).request?.binding_revision).toBe(diagnostics.binding_revision);
    const configuredModel = agent.kimiConfig.models![MOCK_MODEL]!;
    agent.kimiConfig = { ...agent.kimiConfig, models: { ...agent.kimiConfig.models, [MOCK_MODEL]: { ...configuredModel, recipe: 'missing-recipe' } } };
    agent.notifyModelConfigChanged();
    await expect(rebuild.rebuild()).rejects.toThrow('Recipe installation not found');
    expect(rebuild.control()).toMatchObject({ outcome: 'partial', trigger: 'manual', error: expect.stringContaining('Recipe installation not found') });
    expect(rebuild.control().rebuilt).not.toContain('profile');
    expect((await profile.getCognitionBinding()).recipe?.resolved.layers?.[0]?.resolved.revision).toBe(updated.digest);
    await submit(); expect(observedSystem).toContain('NEW RECIPE BODY'); expect(observedSampling?.temperature).toBe(0.75);
    vi.spyOn(agent.get(ISessionAgentProfileCatalog), 'get').mockReturnValue(undefined);
    await expect(rebuild.rebuild()).rejects.toThrow('Recipe installation not found');
    expect(rebuild.control()).toMatchObject({ outcome: 'partial', trigger: 'manual' });
    expect(rebuild.control().rebuilt).not.toContain('profile');
    const role = normalizeAgentProfile({ name: DEFAULT_AGENT_PROFILE_NAME, recipe: installation, systemPrompt: () => 'ROLE BODY' });
    await profile.bind({ resolvedProfile: role, model: OTHER_MODEL }); expect(await profile.getRecipeScriptHooks()).toHaveLength(1);
    await profile.bind({ resolvedProfile: { ...role, recipe: 'off' }, model: OTHER_MODEL }); expect(await profile.getRecipeScriptHooks()).toEqual([]);
    expect(await recipes.list()).toHaveLength(1);
  });

  it('freezes source inheritance through actual requests and cold recovery, then resolves updated model/profile Recipe layers on rebuild', async () => {
    const persistence = new InMemoryWireRecordPersistence();
    let user = 'USER OLD';
    let modelPack = resolvedRecipeSchema.parse({ ...recipe('source-model-old'), model: {}, branches: { main: { steering: user, steering_sources: { thread: { mode: 'inherit' }, task: { mode: 'custom', custom: { steering: 'MODEL TASK' } } }, fields: {} }, sub: { fields: {} }, independent: { fields: {} } } });
    let profilePack = resolvedRecipeSchema.parse({ ...recipe('source-profile-old'), model: {}, branches: { main: { steering_sources: { task: { mode: 'off' }, agent: { mode: 'custom', custom: { steering: 'PROFILE AGENT' } } }, fields: {} }, sub: { fields: {} }, independent: { fields: {} } } });
    const role = normalizeAgentProfile({ name: DEFAULT_AGENT_PROFILE_NAME, recipe: 'profile-source', systemPrompt: () => 'ROLE' });
    const create = () => {
      ctx = createTestAgent({ persistence, autoConfigure: false }, homeDirServices(homeDir), appServices((reg) => reg.definePartialInstance(IRecipeService, { resolve: async (id) => structuredClone(id === 'model-source' ? modelPack : profilePack), onDidChange: Event.None as Event<void> })));
      ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models, [MOCK_MODEL]: { ...ctx.kimiConfig.models![MOCK_MODEL]!, recipe: 'model-source', cognition: { steering: { text: 'MANUAL USER' }, steeringSources: { room: { mode: 'inherit' } } } } } };
      vi.spyOn(ctx.get(ISessionAgentProfileCatalog), 'get').mockReturnValue(role);
      return ctx;
    };
    let agent = create(); let profile = agent.get(IAgentProfileService);
    await profile.bind({ resolvedProfile: role, model: MOCK_MODEL });
    const frozen = await profile.getCognitionBinding();
    expect(frozen.steeringSources).toMatchObject({ room: { mode: 'inherit' }, thread: { mode: 'inherit' }, task: { mode: 'off', custom: { steering: 'MODEL TASK' } }, agent: { mode: 'custom', custom: { steering: 'PROFILE AGENT' } } });
    const request = async () => {
      agent.get(IAgentContextMemoryService).append({ role: 'user', toolCalls: [], content: [{ type: 'text', text: 'Peer input' }], origin: { kind: 'peer_thread', source: { hostId: 'example-host', workspaceId: 'example-workspace', sessionId: 'example-session' }, messageId: 'example-peer', acceptedAt: 1 } });
      await runWillBeginStepHooks(agent.get(IAgentLoopService), true);
      agent.mockNextResponse({ type: 'text', text: 'Answer' });
      await agent.get(IAgentLLMRequesterService).request({ tools: [] });
      return agent.llmCalls.at(-1)!.history.flatMap((message) => message.content).filter((part) => part.type === 'text').map((part) => part.text);
    };
    expect(await request()).toContain(wrapSystemReminder('USER OLD'));
    await agent.get(IWireService).flush(); await agent.dispose();
    user = 'USER NEW'; modelPack = { ...modelPack, revision: 'source-model-new', branches: { ...modelPack.branches, main: { ...modelPack.branches.main, steering: user } } };
    profilePack = { ...profilePack, revision: 'source-profile-new' };
    agent = create(); await agent.restorePersisted(); profile = agent.get(IAgentProfileService); await profile.syncBindingMetadata();
    expect(await profile.getCognitionBinding()).toEqual(frozen);
    expect(await request()).not.toContain(wrapSystemReminder('USER NEW'));
    await profile.rebuildPromptContext();
    expect((await profile.getCognitionBinding()).steeringSources?.thread?.mode).toBe('inherit');
    expect(await request()).toContain(wrapSystemReminder('USER NEW'));
  });

  it('freezes the effective request and cold recovery, adopts explicit rebuilds, and restores original model settings when switching away', async () => {
    const persistence = new InMemoryWireRecordPersistence();
    let selected = recipe();
    let observed: { system: string; options?: GenerateOptions } | undefined;
    const create = () => {
      ctx = createTestAgent({ persistence, autoConfigure: false }, homeDirServices(homeDir), appServices((reg) => reg.definePartialInstance(IRecipeService, { resolve: async () => structuredClone(selected), onDidChange: Event.None as Event<void> })), llmGenerateServices(async (_provider, system, _tools, _messages, _callbacks, options) => {
        observed = { system, options };
        return { id: 'response', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], toolCalls: [] }, usage: emptyUsage(), finishReason: 'completed', rawFinishReason: 'stop' };
      }));
      const base = ctx.kimiConfig.models![MOCK_MODEL]!;
      ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models, [MOCK_MODEL]: { ...base, recipe: 'recipe-install', cognition: { overlay: 'cognition/overlay.md' }, parameters: { temperature: 0.1 } }, [OTHER_MODEL]: { ...base, model: OTHER_MODEL, parameters: { temperature: 0.1 } } } };
      return ctx;
    };
    let agent = create(); let profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    const oldPrompt = profile.getSystemPrompt();
    await agent.get(IAgentLLMRequesterService).request({ tools: [] });
    expect(observed?.system).toContain('RECIPE MAIN');
    expect(observed?.options).toMatchObject({ sampling: { temperature: 0.35, topP: 0.8 }, serviceTier: 'priority', maxCompletionTokens: 1024 });
    selected = recipe('new', 0.75); selected.branches.main.system = 'UPDATED RECIPE MAIN';
    await agent.get(IWireService).flush(); await agent.dispose();
    agent = create(); await agent.restorePersisted(); profile = agent.get(IAgentProfileService);
    await profile.syncBindingMetadata(); expect(profile.getSystemPrompt()).toBe(oldPrompt);
    expect(profile.getRecipeModelSettings()?.['parameters']).toMatchObject({ temperature: 0.35 });
    await agent.get(IAgentLLMRequesterService).request({ tools: [] });
    expect(observed?.options?.sampling?.temperature).toBe(0.35);
    await profile.rebuildPromptContext();
    expect(profile.getSystemPrompt()).toContain('UPDATED RECIPE MAIN'); expect(profile.getRecipeModelSettings()?.['parameters']).toMatchObject({ temperature: 0.75 });
    await profile.setModel(OTHER_MODEL);
    expect(profile.getRecipeModelSettings()).toBeUndefined(); expect(profile.getSystemPrompt()).not.toContain('RECIPE MAIN');
    await agent.get(IAgentLLMRequesterService).request({ tools: [] }); expect(observed?.options?.sampling?.temperature).toBe(0.1);
  });

  it('freezes native multiline bodies through actual requests and cold recovery until explicit rebuild', async () => {
    const persistence = new InMemoryWireRecordPersistence();
    let body = 'NATIVE OLD\n完整正文\n';
    let observed = '';
    const create = () => {
      ctx = createTestAgent({ persistence, autoConfigure: false }, homeDirServices(homeDir), llmGenerateServices(async (_provider, system) => {
        observed = system;
        return { id: 'response', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], toolCalls: [] }, usage: emptyUsage(), finishReason: 'completed', rawFinishReason: 'stop' };
      }));
      ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models, [MOCK_MODEL]: { ...ctx.kimiConfig.models![MOCK_MODEL]!, cognition: { overlay: { text: body }, steering: { text: `cue:${body}` }, anchor: { text: `anchor:${body}` }, anchorSteps: 1 }, promptOverrides: { fields: { 'system.shared': `shared:${body}` } } } } };
      const role = normalizeAgentProfile({ name: DEFAULT_AGENT_PROFILE_NAME, systemPrompt: () => 'ROLE BODY' });
      vi.spyOn(ctx.get(ISessionAgentProfileCatalog), 'get').mockImplementation((name) => name === role.name ? role : undefined);
      vi.spyOn(ctx.get(ISessionAgentProfileCatalog), 'getDefault').mockReturnValue(role);
      return ctx;
    };
    let agent = create(); let profile = agent.get(IAgentProfileService);
    await profile.bind({ resolvedProfile: normalizeAgentProfile({ name: DEFAULT_AGENT_PROFILE_NAME, systemPrompt: () => 'ROLE BODY' }), model: MOCK_MODEL, personaSnapshot: { revision: 'persona-r1', definition: { id: 'sample', name: 'Sample', description: 'PERSONA BODY' } }, roomPrompt: 'ROOM BODY' });
    const old = await profile.getCognitionBinding();
    expect(old.slots).toEqual({ overlay: body, steering: `cue:${body}`, anchor: `anchor:${body}` });
    const prompt = profile.getSystemPrompt();
    expect(prompt).toContain('ROLE BODY'); expect(prompt).toContain('PERSONA BODY'); expect(prompt).toContain('ROOM BODY'); expect(prompt).toContain(body);
    await agent.get(IAgentLLMRequesterService).request({ tools: [] });
    expect(observed).toContain(body); expect(observed).toContain(`shared:${body}`);
    expect(await agent.get(IAgentCognitionAnchorService).project({ sourceType: 'turn', turnId: 0, step: 1, hasExplicitSystemPrompt: false })).toBe(`anchor:${body}`);
    agent.get(IAgentModelSteeringService);
    agent.get(IAgentContextMemoryService).append({ role: 'user', toolCalls: [], content: [{ type: 'text', text: 'User request' }], origin: { kind: 'user' } });
    await runWillBeginStepHooks(agent.get(IAgentLoopService), true);
    expect(agent.get(IAgentContextMemoryService).get().some((message) => message.content.some((part) => part.type === 'text' && part.text === wrapSystemReminder(`cue:${body}`)))).toBe(true);
    await agent.get(IWireService).flush(); await agent.dispose();
    body = 'NATIVE NEW\n新的正文\n';
    agent = create(); await agent.restorePersisted(); profile = agent.get(IAgentProfileService);
    await profile.syncBindingMetadata();
    expect(profile.getSystemPrompt()).toBe(prompt);
    expect(await profile.getCognitionBinding()).toEqual(old);
    expect(await profile.preparePromptConfiguration()).toBe(false);
    await profile.rebuildPromptContext();
    expect((await profile.getCognitionBinding()).slots?.overlay).toBe(body);
    expect(profile.getSystemPrompt()).toContain('ROLE BODY'); expect(profile.getSystemPrompt()).toContain('PERSONA BODY'); expect(profile.getSystemPrompt()).toContain('ROOM BODY');
  });

  it('keeps explicit empty native slots without inheriting common or replacing the role with an empty anchor', async () => {
    const agent = createBoundAgent({ overlay: { text: 'COMMON BODY' }, steering: { text: 'COMMON CUE' }, anchor: { text: 'COMMON ANCHOR' }, main: { overlay: { text: '' }, steering: { text: '' }, anchor: { text: '' } } });
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ resolvedProfile: normalizeAgentProfile({ name: DEFAULT_AGENT_PROFILE_NAME, systemPrompt: () => 'ROLE BODY' }), model: MOCK_MODEL });
    const binding = await profile.getCognitionBinding();
    expect(binding.config?.anchor).toEqual({ text: '' });
    expect(binding.slots).toEqual({ overlay: undefined, steering: undefined, anchor: undefined });
    expect(profile.getSystemPrompt()).toContain('ROLE BODY');
    expect(profile.getSystemPrompt()).not.toContain('COMMON BODY');
    expect(await agent.get(IAgentCognitionAnchorService).project({ sourceType: 'turn', turnId: 0, step: 1, hasExplicitSystemPrompt: false })).toBeUndefined();
    agent.get(IAgentModelSteeringService);
    await runWillBeginStepHooks(agent.get(IAgentLoopService), true);
    expect(agent.get(IAgentContextMemoryService).get().some((message) => message.role === 'user' && message.content.some((part) => part.type === 'text' && part.text === ''))).toBe(false);
  });

  it.each(['main', 'sub', 'independent'] as const)('selects native body and provenance for %s without per-slot inheritance', async (position) => {
    const agent = createBoundAgent({ overlay: { text: 'COMMON BODY' }, steering: { text: 'COMMON CUE' }, main: { overlay: { text: 'MAIN BODY' } }, independent: 'off' });
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL, delegationPosition: position });
    const binding = await profile.getCognitionBinding();
    expect(binding.slots?.overlay).toBe(position === 'main' ? 'MAIN BODY' : position === 'sub' ? 'COMMON BODY' : undefined);
    expect(binding.slots?.steering).toBe(position === 'sub' ? 'COMMON CUE' : undefined);
    const diagnostics = await profile.getPromptDiagnostics();
    expect(diagnostics.channels.find((channel) => channel.id === 'cognition.overlay')).toMatchObject({ selection: position === 'main' ? 'main' : position === 'sub' ? 'common' : 'off', state: position === 'independent' ? 'inactive' : 'effective' });
    if (position !== 'independent') expect(diagnostics.channels.find((channel) => channel.id === 'cognition.overlay')?.sources[0]).toMatchObject({ surface: 'model-cognition', kind: 'inline' });
  });

  it('combines a profile Recipe with frozen native inline bodies and uncovered steering cadence', async () => {
    const persistence = new InMemoryWireRecordPersistence();
    let body = 'NATIVE INLINE\n原正文';
    let selected = resolvedRecipeSchema.parse({ ...recipe('profile-inline-old'), branches: { main: { system: 'PROFILE SEGMENT', fields: {} }, sub: { fields: {} }, independent: { fields: {} } } });
    let observed = '';
    const role = normalizeAgentProfile({ name: DEFAULT_AGENT_PROFILE_NAME, recipe: 'profile-inline', systemPrompt: () => 'ROLE BODY' });
    const create = () => {
      ctx = createTestAgent({ persistence, autoConfigure: false }, homeDirServices(homeDir), appServices((reg) => reg.definePartialInstance(IRecipeService, { resolve: async () => structuredClone(selected), onDidChange: Event.None as Event<void> })), llmGenerateServices(async (_provider, system) => {
        observed = system;
        return { id: 'response', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], toolCalls: [] }, usage: emptyUsage(), finishReason: 'completed', rawFinishReason: 'stop' };
      }));
      ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models, [MOCK_MODEL]: { ...ctx.kimiConfig.models![MOCK_MODEL]!, cognition: { overlay: { text: body }, steering: { text: `cue:${body}` }, steeringOnTurn: false, steeringOnInput: false, steeringIntervalSteps: 2 } } } };
      vi.spyOn(ctx.get(ISessionAgentProfileCatalog), 'get').mockReturnValue(role);
      return ctx;
    };
    let agent = create(); let profile = agent.get(IAgentProfileService);
    await profile.bind({ resolvedProfile: role, model: MOCK_MODEL });
    await agent.get(IAgentLLMRequesterService).request({ tools: [] });
    expect(observed).toContain(body); expect(observed).toContain('PROFILE SEGMENT'); expect(observed).toContain('ROLE BODY');
    const frozen = await profile.getCognitionBinding();
    expect(frozen.slots).toMatchObject({ overlay: body, steering: `cue:${body}` });
    expect(frozen.config).toMatchObject({ steeringOnTurn: false, steeringOnInput: false, steeringIntervalSteps: 2 });
    expect((await profile.getPromptDiagnostics()).recipe_model_binding?.references).toEqual([{ surface: 'profile', installation_id: 'profile-inline', revision: 'profile-inline-old' }]);
    await agent.get(IWireService).flush(); await agent.dispose();
    body = 'NATIVE NEW\n新正文'; selected = { ...selected, revision: 'profile-inline-new' };
    agent = create(); await agent.restorePersisted(); profile = agent.get(IAgentProfileService);
    await profile.syncBindingMetadata(); await agent.get(IAgentLLMRequesterService).request({ tools: [] });
    expect(await profile.getCognitionBinding()).toEqual(frozen); expect(observed).toContain('NATIVE INLINE\n原正文'); expect(observed).not.toContain(body);
    await profile.rebuildPromptContext(); await agent.get(IAgentLLMRequesterService).request({ tools: [] });
    expect(observed).toContain(body); expect((await profile.getCognitionBinding()).config?.steeringIntervalSteps).toBe(2);
  });

  it('resolves two writable profile Recipe references on one model through real requests without changing the global model', async () => {
    const packages = new Map([['model-pack', recipe('model-revision')], ['profile-a', resolvedRecipeSchema.parse({ ...recipe('profile-a-revision'), model: { parameters: { topP: 0.6, serviceTier: 'flex' } }, branches: { main: { system: 'PROFILE A SEGMENT', fields: { 'tool.read.description': 'PROFILE A READ' } }, sub: { fields: {} }, independent: { fields: {} } } })], ['profile-b', resolvedRecipeSchema.parse({ ...recipe('profile-b-revision'), model: { parameters: { topP: 0.9 } }, branches: { main: { system: 'PROFILE B SEGMENT', fields: {} }, sub: { fields: {} }, independent: { fields: {} } } })]]);
    let observed: { system: string; options?: GenerateOptions } | undefined;
    for (const id of ['profile-a', 'profile-b']) {
      ctx = createTestAgent(homeDirServices(homeDir), appServices((reg) => reg.definePartialInstance(IRecipeService, { resolve: async (ref) => structuredClone(packages.get(ref)!), onDidChange: Event.None as Event<void> })), llmGenerateServices(async (_provider, system, _tools, _messages, _callbacks, options) => {
        observed = { system, options };
        return { id: 'response', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], toolCalls: [] }, usage: emptyUsage(), finishReason: 'completed', rawFinishReason: 'stop' };
      }));
      const saved = { ...ctx.kimiConfig.models![MOCK_MODEL]!, recipe: 'model-pack', cognition: { overlay: 'cognition/overlay.md' }, overrides: { requestParams: { temperature: 0.4 } } };
      ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models, [MOCK_MODEL]: saved } };
      if (id === 'profile-a') {
        const entity = await ctx.get(IModelCatalogMutationService).readModel(MOCK_MODEL);
        expect(entity.effective_parameters?.temperature).toBe(0.4);
        expect(entity.parameter_sources?.['temperature']).toContain('overrides');
        expect(entity.recipe_model_binding?.revision).toBe('model-revision');
      }
      const text = `---\nname: agent\ndescription: Example role\nmodel_alias: ${MOCK_MODEL}\nrecipe: installation:${id}\n${id === 'profile-a' ? 'service_tier: default\nrequest_params:\n  temperature: 0.2\ncontext_budget: 4096\nmax_completion_tokens: 512\nmodel_profiles:\n  - alias: mock-model\n    max_completion_tokens: 256\n    prompt_mode: append\n    prompt: LOCAL MODEL ROLE\n    prompt_overrides:\n      fields:\n        tool.read.description: LOCAL PROFILE MODEL READ\n' : ''}---\nPROFILE ROLE BODY`;
      const definition = parseAgentFileText({ path: join(homeDir, 'agent.md'), source: 'explicit', text });
      const role = agentProfileFromFile(definition, () => ({ text: 'HOST BASE', environment: { cwd: homeDir, date: { disclosed: false } } }));
      vi.spyOn(ctx.get(ISessionAgentProfileCatalog), 'get').mockImplementation(() => role);
      const profile = ctx.get(IAgentProfileService);
      await profile.bind({ resolvedProfile: role, model: MOCK_MODEL });
      await ctx.get(IAgentLLMRequesterService).request({ tools: [] });
      expect(observed?.system).toContain(id === 'profile-a' ? 'PROFILE A SEGMENT' : 'PROFILE B SEGMENT');
      expect(observed?.system).not.toContain('RECIPE MAIN');
      expect(observed?.system).toContain('PROFILE ROLE BODY'); expect(observed?.system).toContain('FLASH OVERLAY');
      expect(observed?.options).toMatchObject({ sampling: { temperature: id === 'profile-a' ? 0.2 : 0.4, topP: id === 'profile-a' ? 0.6 : 0.9 }, serviceTier: id === 'profile-a' ? 'default' : 'priority', maxCompletionTokens: id === 'profile-a' ? 256 : 1024 });
      expect(profile.getModelCapabilities().max_context_tokens).toBe(id === 'profile-a' ? 4096 : 8192);
      expect((await profile.getCognitionBinding()).slots?.steering).toBe('RECIPE MAIN CUE');
      const diagnostics = await profile.getPromptDiagnostics();
      expect(diagnostics.recipe_model_binding?.references).toEqual([{ surface: 'model', installation_id: 'model-pack', revision: 'model-revision' }, { surface: 'profile', installation_id: id, revision: `${id}-revision` }]);
      expect(diagnostics.disk_changed).toBe(false);
      if (id === 'profile-a') {
        expect(observed?.system).toContain('LOCAL MODEL ROLE');
        expect(profile.getPromptFieldSnapshot().values['tool.read.description']).toBe('LOCAL PROFILE MODEL READ');
      }
      expect(ctx.kimiConfig.models![MOCK_MODEL]).toEqual(saved);
      await ctx.dispose(); ctx = undefined;
    }
  });

  it('exposes a steering-only profile Recipe and sends its complete content through the requester', async () => {
    const packageDir = join(homeDir, 'research-recipe');
    await mkdir(packageDir);
    const cue = 'FOLLOW THE EVIDENCE\nKeep the strongest baseline and continue the current research.';
    await writeFile(join(packageDir, 'steering.md'), cue);
    await writeFile(join(packageDir, 'recipe.toml'), stringify({ schema_version: 1, id: 'research', name: 'Research guidance', version: '1.0.0', prompts: { steering: { file: 'steering.md' } } }));
    let observedSystem = '';
    let observedMessages = '';
    ctx = createTestAgent({ autoConfigure: false }, homeDirServices(homeDir), appServices((reg) => {
      reg.define(IRecipeService, RecipeService); reg.define(IRecipeSourceReader, RecipeSourceReader);
    }), llmGenerateServices(async (_provider, system, _tools, messages) => {
      observedSystem = system;
      observedMessages = JSON.stringify(messages);
      expect(messages.some((message) => message.role === 'user' && message.content.some((part) => part.type === 'text' && part.text === wrapSystemReminder(cue)))).toBe(true);
      return { id: 'response', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], toolCalls: [] }, usage: emptyUsage(), finishReason: 'completed', rawFinishReason: 'stop' };
    }));
    const profile = ctx.get(IAgentProfileService);
    await profile.bind({ resolvedProfile: normalizeAgentProfile({ name: DEFAULT_AGENT_PROFILE_NAME, sourcePath: join(homeDir, 'role.md'), recipe: './research-recipe/recipe.toml', systemPrompt: () => 'ROLE BODY' }), model: MOCK_MODEL, thinking: 'off' });
    const binding = await profile.getCognitionBinding();
    expect(binding.recipe?.resolved.layers?.[0]?.surface).toBe('profile');
    expect(binding.slots?.steering).toBe(cue);
    expect(binding.recipe?.resolved.branches.main.system).toBeUndefined();
    const diagnostics = await profile.getPromptDiagnostics();
    expect(diagnostics.recipe_model_binding?.references).toContainEqual(expect.objectContaining({ surface: 'profile', name: 'Research guidance' }));
    expect(diagnostics.channels.find((channel) => channel.id === 'recipe.profile.steering')).toMatchObject({ state: 'effective', recipe: { name: 'Research guidance', slot: 'steering', content: cue, origins: [expect.objectContaining({ file: 'steering.md' })] } });
    expect(diagnostics.channels.find((channel) => channel.id === 'recipe.profile.system')?.state).toBe('inactive');
    ctx.get(IAgentContextMemoryService).append({ role: 'user', content: [{ type: 'text', text: 'Continue the research' }], toolCalls: [], origin: { kind: 'user' } });
    ctx.get(IAgentModelSteeringService);
    await runWillBeginStepHooks(ctx.get(IAgentLoopService), true);
    await ctx.get(IAgentLLMRequesterService).request({ tools: [] });
    expect(observedSystem).toContain('ROLE BODY');
    expect(observedSystem).not.toContain(cue);
    expect(observedMessages).toContain('FOLLOW THE EVIDENCE');
  });

  it.each(['same-revision', 'changed-revision', 'unavailable'] as const)('projects legacy frozen Recipe diagnostics when the current package is %s', async (state) => {
    const persistence = new InMemoryWireRecordPersistence();
    let selected: ReturnType<typeof recipe> | undefined = recipe('frozen-revision');
    const role = normalizeAgentProfile({ name: DEFAULT_AGENT_PROFILE_NAME, recipe: 'profile-pack', systemPrompt: () => 'ROLE BODY' });
    const create = () => {
      ctx = createTestAgent({ persistence, autoConfigure: false }, homeDirServices(homeDir), appServices((reg) => reg.definePartialInstance(IRecipeService, {
        resolve: async () => { if (selected === undefined) throw new Error('Recipe installation not found'); return structuredClone(selected); }, onDidChange: Event.None as Event<void>,
      })));
      vi.spyOn(ctx.get(ISessionAgentProfileCatalog), 'get').mockReturnValue(role);
      return ctx;
    };
    let agent = create();
    await agent.get(IAgentProfileService).bind({ resolvedProfile: role, model: MOCK_MODEL });
    const frozen = structuredClone(await agent.get(IAgentProfileService).getCognitionBinding());
    await agent.get(IWireService).flush(); await agent.dispose();
    for (const record of persistence.records) {
      if (record.type !== 'profile.bind') continue;
      const bound = record['boundProfile'] as { promptBase: { promptDiagnostics: AgentPromptDiagnostics } };
      for (const channel of bound.promptBase.promptDiagnostics.channels) if (channel.recipe !== undefined) {
        delete channel.recipe.name;
        delete channel.recipe.content;
      }
    }
    selected = state === 'unavailable' ? undefined : { ...recipe(state === 'same-revision' ? 'frozen-revision' : 'new-revision'), name: 'Current package name' };
    if (state === 'changed-revision') selected!.branches.main.steering = 'NEW DISK STEERING';
    agent = create(); await agent.restorePersisted();
    const profile = agent.get(IAgentProfileService);
    await profile.syncBindingMetadata();
    const warnings: WarningIssued[] = [];
    agent.get(IEventBus).subscribe(WarningIssued, (event) => warnings.push(event));
    const diagnostics = await profile.getPromptDiagnostics();
    const reference = diagnostics.recipe_model_binding?.references?.find((entry) => entry.surface === 'profile');
    expect(reference).toMatchObject({ installation_id: 'profile-pack', revision: 'frozen-revision' });
    expect(reference?.name).toBe(state === 'same-revision' ? 'Current package name' : undefined);
    expect(diagnostics.channels.find((channel) => channel.id === 'recipe.profile.steering')).toMatchObject({ state: 'effective', recipe: { content: 'RECIPE MAIN CUE', revision: 'frozen-revision' } });
    expect(JSON.stringify(diagnostics.channels)).not.toContain('NEW DISK STEERING');
    if (state === 'unavailable') expect(diagnostics.disk_error).toContain('Recipe installation not found');
    else expect(diagnostics.disk_changed).toBe(state === 'changed-revision');
    expect(await profile.getCognitionBinding()).toEqual(frozen);
    expect(warnings).toEqual([]);
  });

  it.each(['installation:missing-profile-recipe', './missing-profile-recipe.toml'])('reports the profile and reference for an unavailable Recipe %s without replacing the saved binding', async (reference) => {
    ctx = createTestAgent({ autoConfigure: false }, homeDirServices(homeDir), appServices((reg) => {
      reg.define(IRecipeService, RecipeService); reg.define(IRecipeSourceReader, RecipeSourceReader);
    }));
    const profile = ctx.get(IAgentProfileService);
    const role = normalizeAgentProfile({ name: 'example-role', sourcePath: join(homeDir, 'role.md'), systemPrompt: () => 'KEPT ROLE' });
    await profile.bind({ resolvedProfile: role, model: MOCK_MODEL, thinking: 'off' });
    const previous = structuredClone(profile.data());
    const warnings: WarningIssued[] = [];
    ctx.get(IEventBus).subscribe(WarningIssued, (event) => warnings.push(event));
    const warn = vi.spyOn(ctx.get(ILogService), 'warn');
    await expect(profile.bind({ resolvedProfile: { ...role, recipe: reference }, model: MOCK_MODEL, thinking: 'off' })).rejects.toMatchObject({
      message: expect.stringContaining(`Profile "example-role"`),
      details: expect.objectContaining({ profile: 'example-role', reference, surface: 'profile', profilePath: role.sourcePath }),
    });
    expect(warnings).toContainEqual(expect.objectContaining({ code: 'profile.recipe_resolution_failed', message: expect.stringContaining(reference) }));
    expect(warnings.at(-1)?.message).toMatch(/Recipe installation not found|ENOENT/);
    expect(warn).toHaveBeenCalledWith('Profile Recipe resolution failed', expect.objectContaining({ profile: 'example-role', reference, reason: expect.any(String) }));
    const warningCount = warnings.length;
    const warnCount = warn.mock.calls.length;
    vi.spyOn(ctx.get(ISessionAgentProfileCatalog), 'get').mockReturnValue({ ...role, recipe: reference });
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await profile.getPromptDiagnostics()).disk_error).toContain(reference);
    }
    expect(warnings).toHaveLength(warningCount);
    expect(warn).toHaveBeenCalledTimes(warnCount);
    expect(structuredClone(profile.data())).toEqual(previous);
  });

  it('cold-restores profile Recipe revisions and local declarations, rebuilds explicitly, and preserves the binding on an invalid reference', async () => {
    const persistence = new InMemoryWireRecordPersistence();
    let selected = recipe('profile-old', 0.45);
    delete (selected.model['parameters'] as Record<string, unknown>)['topP'];
    let reference = 'profile-pack';
    let temperature = 0.2;
    let lowerTopP = 0.65;
    let observed: GenerateOptions | undefined;
    const role = () => normalizeAgentProfile({ name: DEFAULT_AGENT_PROFILE_NAME, recipe: reference, systemPrompt: () => 'ROLE PROFILE', requestParams: { temperature } });
    const create = () => {
      ctx = createTestAgent({ persistence, autoConfigure: false }, homeDirServices(homeDir), appServices((reg) => reg.definePartialInstance(IRecipeService, { resolve: async (id) => { if (id !== 'profile-pack') throw new Error('Recipe installation not found'); return structuredClone(selected); }, onDidChange: Event.None as Event<void> })), llmGenerateServices(async (_provider, _system, _tools, _messages, _callbacks, options) => {
        observed = options;
        return { id: 'response', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], toolCalls: [] }, usage: emptyUsage(), finishReason: 'completed', rawFinishReason: 'stop' };
      }));
      ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models, [MOCK_MODEL]: { ...ctx.kimiConfig.models![MOCK_MODEL]!, parameters: { topP: lowerTopP } } } };
      vi.spyOn(ctx.get(ISessionAgentProfileCatalog), 'get').mockImplementation(() => role());
      return ctx;
    };
    let agent = create(); let profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    const oldPrompt = profile.getSystemPrompt();
    await agent.get(IWireService).flush(); await agent.dispose();
    selected = recipe('profile-new', 0.75); selected.branches.main.system = 'UPDATED PROFILE PACK'; temperature = 0.25; lowerTopP = 0.95;
    delete (selected.model['parameters'] as Record<string, unknown>)['topP'];
    agent = create(); await agent.restorePersisted(); profile = agent.get(IAgentProfileService);
    await profile.syncBindingMetadata(); await agent.get(IAgentLLMRequesterService).request({ tools: [] });
    expect(profile.getSystemPrompt()).toBe(oldPrompt); expect(observed?.sampling).toMatchObject({ temperature: 0.2, topP: 0.65 });
    expect((await profile.getPromptDiagnostics()).recipe_model_binding?.references?.[0]?.revision).toBe('profile-old');
    await profile.rebuildPromptContext(); await agent.get(IAgentLLMRequesterService).request({ tools: [] });
    expect(profile.getSystemPrompt()).toContain('UPDATED PROFILE PACK'); expect(observed?.sampling).toMatchObject({ temperature: 0.25, topP: 0.95 });
    const valid = profile.getSystemPrompt(); reference = 'missing-pack';
    await expect(profile.rebuildPromptContext()).rejects.toThrow('Recipe installation not found');
    expect(profile.getSystemPrompt()).toBe(valid); await agent.get(IAgentLLMRequesterService).request({ tools: [] }); expect(observed?.sampling?.temperature).toBe(0.25);
  });

  it.each(['modified', 'deleted'] as const)('cold-recovers frozen prompt inputs after their files are %s', async (change) => {
    const persistence = new InMemoryWireRecordPersistence();
    await writeFile(join(homeDir, 'cognition/anchor.md'), 'OLD ANCHOR');
    await writeFile(join(homeDir, 'fields.toml'), 'schema_version = 1\n[fields]\n"system.shared" = "OLD SHARED"\n"tool.read.description" = "OLD READ"');
    const create = () => {
      ctx = createTestAgent({ persistence, autoConfigure: false }, homeDirServices(homeDir));
      ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models, [MOCK_MODEL]: { ...ctx.kimiConfig.models![MOCK_MODEL]!, cognition: { overlay: 'cognition/overlay.md', steering: 'cognition/steering.md', anchor: 'cognition/anchor.md' }, promptOverrides: { files: ['fields.toml'] } } } };
      return ctx;
    };
    let agent = create();
    let profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    const prompt = profile.getSystemPrompt();
    const fields = profile.getPromptFieldSnapshot();
    const cognition = await profile.getCognitionBinding();
    await agent.get(IWireService).flush();
    await agent.dispose();
    for (const file of ['cognition/overlay.md', 'cognition/steering.md', 'cognition/anchor.md', 'fields.toml']) {
      if (change === 'deleted') await rm(join(homeDir, file));
      else await writeFile(join(homeDir, file), file.endsWith('.toml') ? 'schema_version = 1\n[fields]\n"system.shared" = "NEW SHARED"\n"tool.read.description" = "NEW READ"' : 'NEW CONTENT');
    }
    agent = create();
    await agent.restorePersisted();
    profile = agent.get(IAgentProfileService);
    await profile.syncBindingMetadata();
    expect(profile.getSystemPrompt()).toBe(prompt);
    expect(profile.getPromptFieldSnapshot()).toEqual(fields);
    expect(await profile.getCognitionBinding()).toEqual(cognition);
    expect(await profile.preparePromptConfiguration()).toBe(false);
    agent.get(IAgentContextMemoryService).append({ role: 'user', content: [{ type: 'text', text: 'Human request' }], toolCalls: [], origin: { kind: 'user' } });
    agent.get(IAgentModelSteeringService);
    await runWillBeginStepHooks(agent.get(IAgentLoopService), true);
    expect(agent.get(IAgentContextMemoryService).get().some((message) => message.origin?.kind === 'injection' && message.origin.variant === 'model_steering' && message.content.some((part) => part.type === 'text' && part.text === wrapSystemReminder('FLASH STEERING')))).toBe(true);
    expect(await agent.get(IAgentCognitionAnchorService).project({ sourceType: 'turn', turnId: 0, step: 1, hasExplicitSystemPrompt: false })).toBe('OLD ANCHOR');
  });

  it('keeps prompt variables and overrides frozen until an explicit context rebuild', async () => {
    const agent = createBoundAgent({ overlay: 'cognition/overlay.md' });
    const config = agent.get(IConfigService);
    const get = config.get.bind(config);
    let value = 'OLD VARIABLE';
    vi.spyOn(config, 'get').mockImplementation(((domain: string) => domain === 'prompt'
      ? { variables: { example: value }, overrides: { fields: { 'system.shared': '${example}', 'tool.read.description': '${example}' } } }
      : get(domain)) as IConfigService['get']);
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    value = 'NEW VARIABLE';
    expect(await profile.preparePromptConfiguration()).toBe(false);
    await profile.refreshSystemPrompt();
    expect(profile.getSystemPrompt()).toContain('OLD VARIABLE');
    expect(profile.getSystemPrompt()).not.toContain('NEW VARIABLE');
    expect(profile.data().boundProfile?.promptBase?.inputs?.variables).toEqual({ example: 'OLD VARIABLE' });
    await profile.rebuildPromptContext();
    expect(profile.getSystemPrompt()).toContain('NEW VARIABLE');
    expect(profile.data().boundProfile?.promptBase?.inputs?.variables).toEqual({ example: 'NEW VARIABLE' });
  });

  it.each(['body-only', 'unchanged-projections', 'missing-projections', 'corrupt-inputs', 'pre-diagnostics'] as const)('recovers legacy evidence or reports the exact missing inputs: %s', async (format) => {
    const persistence = new InMemoryWireRecordPersistence();
    const cognition = { overlay: 'cognition/overlay.md', steering: format.includes('projections') ? 'cognition/steering.md' : undefined };
    const create = () => {
      ctx = createTestAgent({ persistence, autoConfigure: false }, homeDirServices(homeDir));
      ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models, [MOCK_MODEL]: { ...ctx.kimiConfig.models![MOCK_MODEL]!, cognition } } };
      return ctx;
    };
    let agent = create();
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    const prompt = profile.getSystemPrompt();
    await agent.get(IWireService).flush();
    await agent.dispose();
    for (const record of persistence.records) {
      if (record.type !== 'profile.bind') continue;
      const bound = record['boundProfile'] as { promptBase: { inputs?: { revision: string }; promptDiagnostics?: unknown } };
      if (format === 'corrupt-inputs') bound.promptBase.inputs!.revision = 'corrupt';
      else delete bound.promptBase.inputs;
      if (format === 'pre-diagnostics') delete bound.promptBase.promptDiagnostics;
    }
    if (format !== 'unchanged-projections') await rm(join(homeDir, 'cognition'), { recursive: true });
    agent = create();
    await agent.restorePersisted();
    const restored = agent.get(IAgentProfileService);
    if (format === 'missing-projections') await expect(restored.syncBindingMetadata()).rejects.toThrow(/legacy binding.*cognition.steering/);
    else if (format === 'corrupt-inputs') await expect(restored.syncBindingMetadata()).rejects.toThrow(/saved prompt inputs are incomplete or invalid/);
    else {
      await restored.syncBindingMetadata();
      expect(restored.getSystemPrompt()).toBe(prompt);
      expect(await restored.preparePromptConfiguration()).toBe(false);
    }
  });

  it.each([false, true])('commits explicit model resume with new_window=%s and freezes its new inputs for cold recovery', async (newWindow) => {
    const persistence = new InMemoryWireRecordPersistence();
    const create = () => {
      ctx = createTestAgent({ persistence, autoConfigure: false }, homeDirServices(homeDir));
      ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models, [MOCK_MODEL]: { ...ctx.kimiConfig.models![MOCK_MODEL]!, cognition: { overlay: 'cognition/overlay.md' } }, [OTHER_MODEL]: { provider: 'test-provider', model: OTHER_MODEL, maxContextSize: 1_000_000, defaultEffort: 'off', cognition: { overlay: 'cognition/steering.md' } } } };
      return ctx;
    };
    let agent = create();
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    await agent.get(ISessionMetadata).registerAgent('main', { type: 'main' });
    await expect(profile.prepareResumeBinding({ modelAlias: OTHER_MODEL })).rejects.toThrow(/allow_model_change/);
    const binding = await profile.prepareResumeBinding({ modelAlias: OTHER_MODEL, allowModelChange: !newWindow, newWindow });
    await agent.get(IAgentModelSwitchService).execute({ operationId: `frozen-resume-${newWindow}`, model: binding.model, thinking: binding.thinking, mode: newWindow ? 'fresh' : 'direct' }, { binding });
    expect(profile.getSystemPrompt()).toContain('FLASH STEERING');
    expect(profile.getSystemPrompt()).not.toContain('FLASH OVERLAY');
    await agent.get(IWireService).flush();
    await agent.dispose();
    await rm(join(homeDir, 'cognition'), { recursive: true });
    agent = create();
    await agent.restorePersisted();
    const restored = agent.get(IAgentProfileService);
    await restored.syncBindingMetadata();
    expect(restored.data().modelAlias).toBe(OTHER_MODEL);
    expect(restored.getSystemPrompt()).toContain('FLASH STEERING');
  });

  it.each(['main', 'sub', 'independent'] as const)('keeps common overlays for two models but delivers main-only cues only to %s', async (position) => {
    await writeFile(join(homeDir, 'cognition/second-steering.md'), 'SECOND MAIN CUE');
    const first: CognitionConfig = { overlay: 'cognition/overlay.md', main: { overlay: 'cognition/overlay.md', steering: 'cognition/steering.md' } };
    const agent = createBoundAgent(first, { [OTHER_MODEL]: { provider: 'test-provider', model: OTHER_MODEL, maxContextSize: 1_000_000, cognition: { overlay: 'cognition/overlay.md', main: { overlay: 'cognition/overlay.md', steering: 'cognition/second-steering.md' } } } });
    const profile = agent.get(IAgentProfileService);
    agent.get(IAgentModelSteeringService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL, delegationPosition: position });
    agent.get(IAgentContextMemoryService).append({ role: 'user', content: [{ type: 'text', text: 'Human request' }], toolCalls: [], origin: { kind: 'user' } });
    expect(profile.getSystemPrompt()).toContain('FLASH OVERLAY');
    await runWillBeginStepHooks(agent.get(IAgentLoopService), true);
    const cues = () => agent.get(IAgentContextMemoryService).get().filter((message) => message.origin?.kind === 'injection' && message.origin.variant === 'model_steering');
    expect(cues()).toHaveLength(position === 'main' ? 1 : 0);
    await profile.setModel(OTHER_MODEL);
    expect(profile.getSystemPrompt()).toContain('FLASH OVERLAY');
    await runWillBeginStepHooks(agent.get(IAgentLoopService), true);
    expect(cues()).toHaveLength(position === 'main' ? 2 : 0);
    if (position === 'main') expect(cues().at(-1)?.content[0]).toMatchObject({ text: wrapSystemReminder('SECOND MAIN CUE') });
    await agent.get(ISessionMetadata).registerAgent('main', { type: 'main' });
    const binding = await profile.prepareResumeBinding({ modelAlias: MOCK_MODEL, allowModelChange: true });
    await agent.get(IAgentModelSwitchService).execute({ operationId: `cognition-resume-${position}`, model: binding.model, thinking: binding.thinking, mode: 'direct' }, { binding });
    expect((await profile.getCognitionBinding()).config?.steering).toBe(position === 'main' ? 'cognition/steering.md' : undefined);
    const diagnostic = await profile.getPromptDiagnostics();
    expect(diagnostic.identity.delegation_position).toBe(position);
    expect(diagnostic.disk_changed).toBe(false);
  });

  it('uses a whole independent main object without flat steering, anchor or replace defaults', async () => {
    const agent = createBoundAgent({ overlay: 'cognition/overlay.md', overlayMode: 'replace', steering: 'cognition/missing.md', anchor: 'cognition/missing.md', anchorScope: 'turn', anchorSteps: 3, main: { overlay: 'cognition/overlay.md' } });
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    expect(profile.getSystemPrompt()).not.toBe('FLASH OVERLAY');
    expect((await profile.getCognitionBinding()).config).toMatchObject({ overlay: 'cognition/overlay.md' });
    expect((await profile.getCognitionBinding()).config?.steering).toBeUndefined();
    expect(await agent.get(IAgentCognitionAnchorService).project({ sourceType: 'turn', turnId: 0, step: 1, hasExplicitSystemPrompt: false })).toBeUndefined();
    const diagnostic = await profile.getPromptDiagnostics();
    expect(diagnostic.channels.find((channel) => channel.id === 'cognition.anchor')?.state).toBe('inactive');
    expect(diagnostic.channels.find((channel) => channel.id === 'cognition.overlay')?.selection).toBe('main');
    expect(diagnostic.file_checks).toBeUndefined();
    const bindingBefore = structuredClone(await profile.getCognitionBinding());
    const checked = await profile.getPromptDiagnostics({ checkAllPromptFiles: true });
    expect(checked.file_checks).toMatchObject([
      { channel: 'cognition_overlay', branch: 'common', status: 'ok' },
      { channel: 'cognition_steering', branch: 'common', path: 'cognition/missing.md', status: 'error' },
      { channel: 'cognition_anchor', branch: 'common', path: 'cognition/missing.md', status: 'error' },
      { channel: 'cognition_overlay', branch: 'main', status: 'ok' },
    ]);
    expect(await profile.getCognitionBinding()).toEqual(bindingBefore);
    expect(checked.binding_revision).toBe(diagnostic.binding_revision);
  });

  it('keeps the previous cognition and binding when model resume fails after loading its candidate cognition', async () => {
    const agent = createBoundAgent({ overlay: 'cognition/overlay.md', main: { overlay: 'cognition/overlay.md', steering: 'cognition/steering.md' } }, {
      [OTHER_MODEL]: { provider: 'test-provider', model: OTHER_MODEL, maxContextSize: 1_000_000, cognition: { overlay: 'cognition/overlay.md' }, promptOverrides: { main: { files: ['missing-candidate-fields.toml'] } } },
    });
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    const before = structuredClone(await profile.getCognitionBinding());
    const promptBefore = profile.getSystemPrompt();
    await expect(profile.prepareResumeBinding({ modelAlias: OTHER_MODEL, allowModelChange: true })).rejects.toThrow(/could not be resolved/);
    expect(profile.data().modelAlias).toBe(MOCK_MODEL);
    expect(profile.getSystemPrompt()).toBe(promptBefore);
    expect(await profile.getCognitionBinding()).toEqual(before);
    expect((await profile.getPromptDiagnostics()).binding_revision).toBe(before.bindingRevision);
  });

  it('steering cadence validates and round-trips model and identity policy fields', () => {
    for (const steeringIntervalSteps of [-1, 1.5, '2']) expect(CognitionConfigSchema.safeParse({ steeringIntervalSteps }).success).toBe(false);
    expect(CognitionConfigSchema.safeParse({ steeringOnInput: 'false' }).success).toBe(false);
    expect(CognitionConfigSchema.safeParse({ steeringOnTurn: false, steeringOnInput: false, steeringIntervalSteps: 0 }).success).toBe(true);
    expect(CognitionConfigSchema.safeParse({ steeringIntervalSteps: 1_000_000 }).success).toBe(true);
    const raw = { example: { model: 'example', cognition: {
      steering: 'common.md', steering_on_turn: false, steering_on_input: false, steering_interval_steps: 4, steering_same_source_cooldown_steps: 0,
      main: { steering: 'main.md', steering_on_input: true, steering_interval_steps: 2 }, independent: 'same',
    } } };
    const parsed = modelsFromToml(raw);
    expect(parsed).toMatchObject({ example: { cognition: { steeringOnTurn: false, steeringOnInput: false, steeringIntervalSteps: 4, steeringSameSourceCooldownSteps: 0,
      main: { steeringOnInput: true, steeringIntervalSteps: 2 }, independent: 'same' } } });
    expect(modelsToToml(parsed, {})).toEqual(raw);
  });

  it('steering cadence uses the existing common, same, off and whole-object identity selection', () => {
    const common: CognitionConfig = { steering: 'common.md', steeringOnTurn: false, steeringOnInput: false, steeringIntervalSteps: 4 };
    expect(selectCognitionConfig(common, 'sub')).toMatchObject(common);
    expect(selectCognitionConfig({ ...common, main: 'same' }, 'main')).toMatchObject(common);
    expect(selectCognitionConfig({ ...common, independent: 'same' }, 'independent')).toMatchObject(common);
    expect(selectCognitionConfig({ ...common, independent: 'off' }, 'independent')).toBeUndefined();
    expect(selectCognitionConfig({ ...common, main: { steering: 'main.md', steeringIntervalSteps: 2 } }, 'main')).toEqual({ steering: 'main.md', steeringIntervalSteps: 2 });
  });

  it('steering cadence cold-recovers frozen policy and text despite changed current model configuration', async () => {
    const persistence = new InMemoryWireRecordPersistence();
    let interval = 3;
    const create = () => {
      ctx = createTestAgent({ persistence, autoConfigure: false }, homeDirServices(homeDir));
      ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models, [MOCK_MODEL]: {
        ...ctx.kimiConfig.models![MOCK_MODEL]!, cognition: { steering: 'cognition/steering.md', steeringOnTurn: false, steeringOnInput: false, steeringIntervalSteps: interval },
      } } };
      return ctx;
    };
    let agent = create();
    await agent.get(IAgentProfileService).bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    const binding = await agent.get(IAgentProfileService).getCognitionBinding();
    expect(binding.config?.steeringIntervalSteps).toBe(3);
    await agent.get(IWireService).flush();
    await agent.dispose();
    interval = 1;
    await writeFile(join(homeDir, 'cognition/steering.md'), 'CHANGED STEERING');
    agent = create();
    await agent.restorePersisted();
    const profile = agent.get(IAgentProfileService);
    await profile.syncBindingMetadata();
    expect(await profile.getCognitionBinding()).toEqual(binding);
    agent.get(IAgentModelSteeringService);
    const loop = agent.get(IAgentLoopService);
    const memory = agent.get(IAgentContextMemoryService);
    memory.append({ role: 'user', content: [{ type: 'text', text: 'Human request' }], toolCalls: [], origin: { kind: 'user' } });
    const cues = () => memory.get().filter((message) => message.origin?.kind === 'injection' && message.origin.variant === 'model_steering');
    await runWillBeginStepHooks(loop, true);
    await runWillBeginStepHooks(loop, false);
    expect(cues()).toHaveLength(0);
    await runWillBeginStepHooks(loop, false);
    expect(cues()).toHaveLength(1);
    expect(cues()[0]!.content).toEqual([{ type: 'text', text: wrapSystemReminder('FLASH STEERING') }]);
  });

  it('validates every branch structure and path without requiring unselected files', () => {
    for (const value of [{ main: {} }, { main: 'same' }, { independent: true }, { main: { main: 'off' } }, { main: { overlay: '../escape.md' } }, { independent: { anchor: 'C:/escape.md' } }, { sub: 'off' }]) expect(CognitionConfigSchema.safeParse(value).success).toBe(false);
    expect(CognitionConfigSchema.safeParse({ anchorSteps: 2 }).success).toBe(true);
    const raw = { example: { model: 'example', cognition: { overlay: 'common.md', main: { overlay_mode: 'prepend', anchor_steps: 2, anchor_scope: 'turn' }, independent: 'off' } } };
    const parsed = modelsFromToml(raw);
    expect(parsed).toMatchObject({ example: { cognition: { main: { overlayMode: 'prepend', anchorSteps: 2, anchorScope: 'turn' } } } });
    expect(modelsToToml(parsed, {})).toEqual(raw);
  });

  it('appends overlay when the bound model declares it', async () => {
    const agent = createBoundAgent({ overlay: 'cognition/overlay.md' });
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    expect(profile.data().profileName).toBe(DEFAULT_AGENT_PROFILE_NAME);
    expect(profile.getSystemPrompt()).toContain('FLASH OVERLAY');
    expect(profile.getSystemPrompt()).toMatch(/FLASH OVERLAY\s*$/);
  });

  it('prepends overlay when overlay_mode is prepend', async () => {
    const agent = createBoundAgent({ overlay: 'cognition/overlay.md', overlayMode: 'prepend' });
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    expect(profile.getSystemPrompt()).toMatch(/^FLASH OVERLAY\n\n/);
    expect(profile.data().profileName).toBe(DEFAULT_AGENT_PROFILE_NAME);
  });

  it('wraps overlay around the profile when overlay_mode is wrap', async () => {
    const agent = createBoundAgent({ overlay: 'cognition/overlay.md', overlayMode: 'wrap' });
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    const prompt = profile.getSystemPrompt();
    expect(prompt).toMatch(/^FLASH OVERLAY\n\n/);
    expect(prompt).toContain('End of assignment');
    expect(profile.data().profileName).toBe(DEFAULT_AGENT_PROFILE_NAME);
  });

  it('replaces the opening identity when overlay_mode is persona', async () => {
    const agent = createBoundAgent({ overlay: 'cognition/overlay.md', overlayMode: 'persona' });
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    const prompt = profile.getSystemPrompt();
    expect(prompt).toMatch(/^FLASH OVERLAY\n\n/);
    expect(profile.data().profileName).toBe(DEFAULT_AGENT_PROFILE_NAME);
  });

  it('replaces the whole prompt when overlay_mode is replace', async () => {
    const agent = createBoundAgent({ overlay: 'cognition/overlay.md', overlayMode: 'replace' });
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    expect(profile.getSystemPrompt()).toBe('FLASH OVERLAY');
    expect(profile.data().profileName).toBe(DEFAULT_AGENT_PROFILE_NAME);
  });


  it('does not rewrite a model that has no cognition block', async () => {
    const agent = createBoundAgent();
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    expect(profile.getSystemPrompt()).not.toContain('FLASH OVERLAY');
  });

  it('keeps the explore profile identity when overlaying Flash', async () => {
    const agent = createBoundAgent({ overlay: 'cognition/overlay.md' });
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: 'explore', model: MOCK_MODEL });
    expect(profile.data().profileName).toBe('explore');
    expect(profile.data().routeId).toBeUndefined();
    expect(profile.getSystemPrompt()).toContain('FLASH OVERLAY');
  });

  it('fails closed when overlay is declared but the file is missing', async () => {
    const agent = createBoundAgent({ overlay: 'cognition/missing.md' });
    const profile = agent.get(IAgentProfileService);
    await expect(
      profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL }),
    ).rejects.toMatchObject({
      code: ProfileErrors.codes.COGNITION_FILE_MISSING,
    });
  });

  it('fails closed when steering is declared but the file is missing', async () => {
    const agent = createBoundAgent({ steering: 'cognition/missing.md' });
    const profile = agent.get(IAgentProfileService);
    await expect(
      profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL }),
    ).rejects.toMatchObject({
      code: ProfileErrors.codes.COGNITION_FILE_MISSING,
    });
  });

  it('drops the overlay when setModel switches to a model without one', async () => {
    const agent = createBoundAgent(
      { overlay: 'cognition/overlay.md' },
      {
        [OTHER_MODEL]: {
          provider: 'test-provider',
          model: OTHER_MODEL,
          maxContextSize: 1_000_000,
        },
      },
    );
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    expect(profile.getSystemPrompt()).toContain('FLASH OVERLAY');

    await profile.setModel(OTHER_MODEL);
    expect(profile.data().modelAlias).toBe(OTHER_MODEL);
    expect(profile.getSystemPrompt()).not.toContain('FLASH OVERLAY');
    expect(profile.data().profileName).toBe(DEFAULT_AGENT_PROFILE_NAME);
  });

  it('picks the overlay up when setModel switches to a model that declares one', async () => {
    const agent = createBoundAgent(
      { overlay: 'cognition/overlay.md' },
      {
        [OTHER_MODEL]: {
          provider: 'test-provider',
          model: OTHER_MODEL,
          maxContextSize: 1_000_000,
        },
      },
    );
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: OTHER_MODEL });
    expect(profile.getSystemPrompt()).not.toContain('FLASH OVERLAY');

    await profile.setModel(MOCK_MODEL);
    expect(profile.getSystemPrompt()).toContain('FLASH OVERLAY');
  });

  it('does not overlay a different model in the same catalog', async () => {
    const agent = createBoundAgent(
      { overlay: 'cognition/overlay.md' },
      {
        [OTHER_MODEL]: {
          provider: 'test-provider',
          model: OTHER_MODEL,
          maxContextSize: 1_000_000,
        },
      },
    );
    const profile = agent.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: OTHER_MODEL });
    expect(profile.getSystemPrompt()).not.toContain('FLASH OVERLAY');
  });

  it('applies a matching model_profiles prompt before the cognition overlay', async () => {
    const custom = normalizeAgentProfile({
      name: DEFAULT_AGENT_PROFILE_NAME,
      modelProfiles: [
        {
          alias: MOCK_MODEL,
          when: 'When the live alias matches.',
          promptMode: 'prepend',
          prompt: 'ROLE DELTA',
        },
      ],
      systemPrompt: () => 'PROFILE BODY',
    });
    const catalog: ISessionAgentProfileCatalog = {
      _serviceBrand: undefined,
      ready: Promise.resolve(),
      onDidChange: Event.None as ISessionAgentProfileCatalog['onDidChange'],
      get: (name) => (name === custom.name ? custom : undefined),
      getDefault: () => custom,
      list: () => [custom],
      listRoutes: () => [],
      routeDiagnostics: () => [],
      resolveSelection: () => ({ profile: custom, baseProfile: custom, route: undefined }),
      inspect: () => undefined,
      load: async () => {},
      reload: async () => {},
    };
    ctx = createTestAgent(
      homeDirServices(homeDir),
      sessionService(ISessionAgentProfileCatalog, catalog),
    );
    const current = ctx.kimiConfig.models?.[MOCK_MODEL];
    expect(current).toBeDefined();
    ctx.kimiConfig = {
      ...ctx.kimiConfig,
      models: {
        ...ctx.kimiConfig.models,
        [MOCK_MODEL]: { ...current!, cognition: { overlay: 'cognition/overlay.md' } },
      },
    };
    const profile = ctx.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: MOCK_MODEL });
    const prompt = profile.getSystemPrompt();
    expect(prompt).toMatch(/^ROLE DELTA\n\nPROFILE BODY/);
    expect(prompt).toMatch(/FLASH OVERLAY\s*$/);
    expect(prompt.indexOf('ROLE DELTA')).toBeLessThan(prompt.indexOf('FLASH OVERLAY'));
    expect(prompt).not.toContain('When the live alias matches.');
  });

  it.each([false, true])('consumes a profile Recipe file path and preserves its restore preference without installing it or rewriting the model: off=%s', async (off) => {
    const persistence = new InMemoryWireRecordPersistence();
    const roles = join(homeDir, 'roles');
    const pack = join(roles, 'focus');
    await mkdir(pack, { recursive: true });
    const writePack = async (body: string) => {
      await writeFile(join(pack, 'body.md'), body);
      await writeFile(join(pack, 'recipe.toml'), stringify({ schema_version: 1, id: 'focus', name: 'Focus', version: '1.0.0', model: { parameters: { temperature: 0.55 } }, prompts: { system: { file: 'body.md' } } }));
    };
    await writePack('FILE BODY');
    const absolutePack = join(homeDir, 'absolute-recipe.toml');
    await writeFile(absolutePack, stringify({ schema_version: 1, id: 'absolute', name: 'Absolute', version: '1.0.0', prompts: { system: { text: 'ABSOLUTE BODY' } } }));
    const installedPack = join(homeDir, 'installed');
    await mkdir(installedPack);
    await writeFile(join(installedPack, 'recipe.toml'), stringify({ schema_version: 1, id: 'installed', name: 'Installed', version: '1.0.0', prompts: { system: { text: 'INSTALLED BODY' } } }));
    const profilePath = join(roles, 'reviewer.md');
    const roleFor = (recipe: string) => {
      const definition = parseAgentFileText({ path: profilePath, source: 'explicit', text: `---\nname: agent\ndescription: Example role\nmodel_alias: ${MOCK_MODEL}\nrecipe: ${JSON.stringify(recipe)}\n---\nPROFILE ROLE BODY` });
      return agentProfileFromFile(definition, () => ({ text: 'HOST BASE', environment: { cwd: homeDir, date: { disclosed: false } } }));
    };
    const relativeRole = roleFor('./focus/recipe.toml');
    let observed = '';
    let sampling: GenerateOptions['sampling'] | undefined;
    const create = () => {
      ctx = createTestAgent({ persistence, autoConfigure: false }, homeDirServices(homeDir), appServices((reg) => {
        reg.define(IRecipeService, RecipeService); reg.define(IRecipeSourceReader, RecipeSourceReader);
      }), sessionServices((reg) => reg.defineInstance(ISessionContextSourceReloader, {
        _serviceBrand: undefined, reload: async () => ({ instructionsChanged: false, pluginsChanged: false }),
      })), llmGenerateServices(async (_provider, system, _tools, _messages, _callbacks, options) => {
        observed = system; sampling = options?.sampling;
        return { id: 'response', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], toolCalls: [] }, usage: emptyUsage(), finishReason: 'completed', rawFinishReason: 'stop' };
      }));
      const current = ctx.kimiConfig.models![MOCK_MODEL]!;
      ctx.kimiConfig = { ...ctx.kimiConfig, models: { ...ctx.kimiConfig.models, [MOCK_MODEL]: { ...current, cognition: { steering: { text: 'LOWER STEERING' }, steeringOnTurn: false } } } };
      vi.spyOn(ctx.get(ISessionAgentProfileCatalog), 'get').mockReturnValue(relativeRole);
      return ctx;
    };
    let agent = create();
    const saved = structuredClone(agent.kimiConfig.models![MOCK_MODEL]);
    const recipes = agent.get(IRecipeService);
    const installed = await recipes.install({ preview_id: (await recipes.preview({ source: { locator: installedPack } })).preview_id });
    let profile = agent.get(IAgentProfileService);
    await profile.bind({ resolvedProfile: relativeRole, model: MOCK_MODEL });
    await agent.get(IAgentLLMRequesterService).request({ tools: [] });
    expect(observed).toContain('FILE BODY');
    expect(observed).toContain('PROFILE ROLE BODY');
    expect((await profile.getCognitionBinding()).slots?.steering).toBe('LOWER STEERING');
    expect((await profile.getCognitionBinding()).config?.steeringOnTurn).toBe(false);
    expect(sampling?.temperature).toBe(0.55);
    expect(profile.getRecipeModelSettings()).toMatchObject({ parameters: { temperature: 0.55 } });
    expect(agent.kimiConfig.models![MOCK_MODEL]).toEqual(saved);
    expect((await recipes.list()).map((item) => item.manifest_id)).toEqual(['installed']);
    const reference = (await profile.getPromptDiagnostics()).recipe_model_binding?.references?.[0];
    expect(reference?.surface).toBe('profile');
    expect(reference?.installation_id.replaceAll('\\', '/')).toContain('/roles/focus/recipe.toml');
    const frozen = await profile.getCognitionBinding();
    if (off) await agent.get(IAgentContextRebuildService).setEnabled(false);
    await writePack('FILE NEW');
    await agent.get(IWireService).flush(); await agent.dispose();
    agent = create(); await agent.restorePersisted(); profile = agent.get(IAgentProfileService);
    await profile.syncBindingMetadata();
    await agent.get(IAgentLLMRequesterService).request({ tools: [] });
    expect(observed).toContain(off ? 'FILE BODY' : 'FILE NEW');
    expect(observed).not.toContain(off ? 'FILE NEW' : 'FILE BODY');
    if (off) expect(await profile.getCognitionBinding()).toEqual(frozen);
    else expect((await profile.getCognitionBinding()).slots?.steering).toBe('LOWER STEERING');
    const rebuild = agent.get(IAgentContextRebuildService);
    expect(rebuild.control().enabled).toBe(!off);
    expect((await rebuild.rebuild()).outcome).toBe('applied');
    expect(rebuild.control().trigger).toBe('manual');
    await agent.get(IAgentLLMRequesterService).request({ tools: [] });
    expect(observed).toContain('FILE NEW');
    expect((await profile.getPromptDiagnostics()).request?.binding_revision).toBe((await profile.getPromptDiagnostics()).binding_revision);
    expect((await profile.getCognitionBinding()).slots?.steering).toBe('LOWER STEERING');
    const absoluteRole = roleFor(absolutePack.replaceAll('\\', '/'));
    await profile.bind({ resolvedProfile: absoluteRole, model: MOCK_MODEL });
    await agent.get(IAgentLLMRequesterService).request({ tools: [] });
    expect(observed).toContain('ABSOLUTE BODY');
    expect(observed).not.toContain('FILE NEW');
    const installedRole = roleFor(`installation:${installed.installation_id}`);
    await profile.bind({ resolvedProfile: installedRole, model: MOCK_MODEL });
    await agent.get(IAgentLLMRequesterService).request({ tools: [] });
    expect(observed).toContain('INSTALLED BODY');
    expect(agent.kimiConfig.models![MOCK_MODEL]!.recipe).toBeUndefined();
    expect(agent.kimiConfig.models![MOCK_MODEL]!.model).toBe(saved!.model);
    const offRole = roleFor('off');
    await profile.bind({ resolvedProfile: offRole, model: MOCK_MODEL });
    await agent.get(IAgentLLMRequesterService).request({ tools: [] });
    expect(observed).not.toContain('INSTALLED BODY');
    expect(observed).not.toContain('ABSOLUTE BODY');
    expect(observed).toContain('PROFILE ROLE BODY');
    expect((await profile.getCognitionBinding()).slots?.steering).toBe('LOWER STEERING');
  });

  function recipeReference(reference: string) {
    return { provider: 'example', name: 'example-model', protocol: 'openai', max_context_size: 8192, recipe: reference };
  }

  async function writeRecipePack(home: string, body: string, temperature: number, version: string) {
    await mkdir(join(home, 'recipes'), { recursive: true });
    await writeFile(join(home, 'recipes/body.md'), body);
    await writeFile(join(home, 'recipes/focus.toml'), stringify({ schema_version: 1, id: 'focus', name: 'Focus', version, model: { parameters: { temperature } }, prompts: { system: { file: 'body.md' } } }));
  }

  function bootDeclaringHome(home: string) {
    let observed = '';
    let sampling: GenerateOptions['sampling'];
    const agent = ctx = createTestAgent({ autoConfigure: false }, homeDirServices(home), appServices((reg) => {
      reg.define(IAtomicTomlDocumentStore, TomlAtomicDocumentStore);
      reg.define(IConfigRegistry, ConfigRegistry); reg.define(IConfigService, ConfigService);
      reg.define(IRecipeService, RecipeService); reg.define(IRecipeSourceReader, RecipeSourceReader);
    }), llmGenerateServices(async (_provider, system, _tools, _messages, _callbacks, options) => {
      observed = system; sampling = options?.sampling;
      return { id: 'response', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], toolCalls: [] }, usage: emptyUsage(), finishReason: 'completed', rawFinishReason: 'stop' };
    }));
    return {
      config: agent.get(IConfigService),
      mutations: agent.get(IModelCatalogMutationService),
      profile: agent.get(IAgentProfileService),
      recipes: agent.get(IRecipeService),
      request: () => agent.get(IAgentLLMRequesterService).request({ tools: [] }),
      system: () => observed,
      sampling: () => sampling,
    };
  }

  async function readSavedRecipe(home: ReturnType<typeof bootDeclaringHome>, alias: string, body: string, temperature: number) {
    await home.config.ready;
    ctx!.get(IModelService).loadAll(home.config.get('models'), alias);
    const entity = await home.mutations.readModel(alias);
    expect(entity.recipe_model_binding?.references?.[0]?.revision).toBeDefined();
    expect(entity.effective_parameters?.temperature).toBe(temperature);
    const role = normalizeAgentProfile({ name: DEFAULT_AGENT_PROFILE_NAME, systemPrompt: () => 'ROLE' });
    await home.profile.bind({ resolvedProfile: role, model: alias });
    await home.request();
    expect(home.system()).toContain(body);
    expect(home.sampling()?.temperature).toBe(temperature);
    return role;
  }

  async function saveClearAndFreeze(home: ReturnType<typeof bootDeclaringHome>, directory: string, alias: string, role: ReturnType<typeof normalizeAgentProfile>, restoredBody: string, restoredTemperature: number, changedBody: string) {
    const updated = await home.mutations.updateModel(alias, { recipe: './recipes/../recipes/focus.toml' });
    expect(updated.effective_parameters?.temperature).toBe(restoredTemperature);
    await home.mutations.updateModel(alias, { recipe: null });
    await home.mutations.updateModel(alias, { recipe: './recipes/focus.toml' });
    ctx!.get(IModelService).loadAll(home.config.get('models'), alias);
    await home.profile.bind({ resolvedProfile: role, model: alias });
    await home.request();
    expect(home.system()).toContain(restoredBody);
    expect(home.sampling()?.temperature).toBe(restoredTemperature);
    const frozen = await home.profile.getCognitionBinding();
    await writeFile(join(directory, 'recipes/body.md'), changedBody);
    await home.request();
    expect(await home.profile.getCognitionBinding()).toEqual(frozen);
    expect(home.system()).not.toContain(changedBody);
    await home.profile.rebuildPromptContext();
    await home.request();
    expect(home.system()).toContain(changedBody);
  }

  it('resolves an inherited child Recipe from the base file, then saves and freezes the local pack', async () => {
    const base = join(homeDir, 'a');
    const child = join(homeDir, 'b');
    await writeRecipePack(base, 'SPACE A', 0.25, '1.0.0');
    await writeRecipePack(child, 'SPACE B', 0.75, '2.0.0');
    await writeFile(join(base, 'config.toml'), stringify({ providers: { example: { type: 'openai', base_url: 'https://example.test/v1' } }, models: { 'model.a': recipeReference('./recipes/focus.toml') }, default_model: 'model.a' }));
    await writeFile(join(child, 'config.toml'), stringify({ providers: { example: { type: 'openai', base_url: 'https://child.example.test/v1' } }, models: { 'model.b': recipeReference('./recipes/focus.toml'), 'model.a': { parameters: { top_p: 0.6 } } }, default_model: 'model.b' }));
    await writeFile(join(child, 'home.toml'), stringify({ schema: 1, id: 'h-example', name: 'Example', base, inherit: { credentials: 'isolated' } }));
    const home = bootDeclaringHome(child);
    const role = await readSavedRecipe(home, 'model.a', 'SPACE A', 0.25);
    await saveClearAndFreeze(home, child, 'model.a', role, 'SPACE B', 0.75, 'SPACE B UPDATED');
    expect(home.system()).toContain('SPACE B UPDATED');
    expect(home.sampling()?.temperature).toBe(0.75);
  });

  it('resolves the declaring base Recipe through a saved clear and a frozen rebuild', async () => {
    const base = join(homeDir, 'a');
    await writeRecipePack(base, 'SPACE A', 0.25, '1.0.0');
    await writeFile(join(base, 'config.toml'), stringify({ providers: { example: { type: 'openai', base_url: 'https://example.test/v1' } }, models: { 'model.a': recipeReference('./recipes/focus.toml') }, default_model: 'model.a' }));
    const home = bootDeclaringHome(base);
    const role = await readSavedRecipe(home, 'model.a', 'SPACE A', 0.25);
    await saveClearAndFreeze(home, base, 'model.a', role, 'SPACE A', 0.25, 'SPACE A UPDATED');
    expect(home.system()).toContain('SPACE A UPDATED');
    expect(home.sampling()?.temperature).toBe(0.25);
  });

  it('resolves the child pack when config inheritance is off, then freezes that local body', async () => {
    const base = join(homeDir, 'a');
    const child = join(homeDir, 'b');
    await writeRecipePack(base, 'SPACE A', 0.25, '1.0.0');
    await writeRecipePack(child, 'SPACE B UPDATED', 0.75, '2.0.0');
    await writeFile(join(base, 'config.toml'), stringify({ providers: { example: { type: 'openai', base_url: 'https://example.test/v1' } }, models: { 'model.a': recipeReference('./recipes/focus.toml') }, default_model: 'model.a' }));
    await writeFile(join(child, 'config.toml'), stringify({ providers: { example: { type: 'openai', base_url: 'https://child.example.test/v1' } }, models: { 'model.b': recipeReference('./recipes/focus.toml'), 'model.a': { parameters: { top_p: 0.6 } } }, default_model: 'model.b' }));
    await writeFile(join(child, 'home.toml'), stringify({ schema: 1, id: 'h-example', name: 'Example', base, inherit: { config: false, agents: true, credentials: 'isolated' } }));
    await writeFile(join(child, 'space-preferences.json'), JSON.stringify({ schema: 2, groups: { agents: 'follow' } }));
    const home = bootDeclaringHome(child);
    const role = await readSavedRecipe(home, 'model.b', 'SPACE B UPDATED', 0.75);
    await saveClearAndFreeze(home, child, 'model.b', role, 'SPACE B', 0.75, 'SPACE B SECOND UPDATE');
    expect(home.system()).toContain('SPACE B SECOND UPDATE');
    expect(home.system()).not.toContain('SPACE A');
    expect(home.sampling()?.temperature).toBe(0.75);
  });

  it('uses an inherited base installation and profile Recipe when config inheritance is off', async () => {
    const base = join(homeDir, 'a');
    const child = join(homeDir, 'b');
    await writeRecipePack(base, 'SPACE A UPDATED', 0.25, '1.0.0');
    await writeRecipePack(child, 'SPACE B UPDATED', 0.75, '2.0.0');
    await writeFile(join(base, 'config.toml'), stringify({ providers: { example: { type: 'openai', base_url: 'https://example.test/v1' } }, models: { 'model.a': recipeReference('./recipes/focus.toml') }, default_model: 'model.a' }));
    await writeFile(join(child, 'config.toml'), stringify({ providers: { example: { type: 'openai', base_url: 'https://child.example.test/v1' } }, models: { 'model.b': recipeReference('./recipes/focus.toml'), 'model.a': { parameters: { top_p: 0.6 } } }, default_model: 'model.b' }));
    await writeFile(join(child, 'home.toml'), stringify({ schema: 1, id: 'h-example', name: 'Example', base, inherit: { config: false, agents: true, credentials: 'isolated' } }));
    await writeFile(join(child, 'space-preferences.json'), JSON.stringify({ schema: 2, groups: { agents: 'follow' } }));
    const installer = bootDeclaringHome(base);
    await installer.config.ready;
    const installationId = (await installer.recipes.install({ preview_id: (await installer.recipes.preview({ source: { locator: join(base, 'recipes/focus.toml') } })).preview_id, update_mode: 'pinned' })).installation_id;
    await ctx!.dispose();
    const home = bootDeclaringHome(child);
    const role = await readSavedRecipe(home, 'model.b', 'SPACE B UPDATED', 0.75);
    expect((await home.recipes.get(installationId))?.editable).toBe(false);
    const inherited = await home.mutations.updateModel('model.b', { recipe: `installation:${installationId}` });
    expect(inherited.effective_parameters?.temperature).toBe(0.25);
    ctx!.get(IModelService).loadAll(home.config.get('models'), 'model.b');
    await home.profile.bind({ resolvedProfile: role, model: 'model.b' });
    await home.request();
    expect(home.system()).toContain('SPACE A UPDATED');
    expect(home.sampling()?.temperature).toBe(0.25);
    const disabled = await home.mutations.updateModel('model.b', { recipe: 'off' });
    expect(disabled.issues.some((issue) => issue.code === 'recipe-unavailable')).toBe(false);
    ctx!.get(IModelService).loadAll(home.config.get('models'), 'model.b');
    await home.profile.bind({ resolvedProfile: role, model: 'model.b' });
    await home.request();
    expect(home.system()).not.toContain('SPACE A UPDATED');
    const inheritedRole = normalizeAgentProfile({ name: DEFAULT_AGENT_PROFILE_NAME, recipe: `installation:${installationId}`, systemPrompt: () => 'INHERITED ROLE' });
    await home.config.replace('experimental', { recipes: false });
    await expect(home.recipes.resolve(installationId)).rejects.toThrow('Enable experimental recipes');
    await home.config.replace('experimental', { recipes: true });
    await home.profile.bind({ resolvedProfile: inheritedRole, model: 'model.b' });
    await home.request();
    expect(home.system()).toContain('SPACE A UPDATED');
    expect(home.system()).toContain('INHERITED ROLE');
  });

  it('gates subagent parent_steering via model_profiles.recipe_options without leaking to non-review roles or non-matching models', async () => {
    const pack = join(homeDir, 'sol-pack');
    await mkdir(pack, { recursive: true });
    await writeFile(join(pack, 'sub.md'), 'SOL SUB SYSTEM');
    await writeFile(join(pack, 'review-parent.md'), 'CALIBRATE SOL REVIEW VERDICT');
    await writeFile(
      join(pack, 'recipe.toml'),
      stringify({
        schema_version: 1,
        id: 'sol-behavior',
        name: 'Sol Behavior',
        version: '1.0.0',
        options: {
          review_calibration: { name: 'Review calibration', default: false },
        },
        prompts: {
          system: { file: 'sub.md' },
          parent_steering: { file: 'review-parent.md', when: 'review_calibration' },
          main: { system: { text: 'SOL MAIN SYSTEM' } },
        },
      }),
    );

    ctx = createTestAgent(
      { autoConfigure: false },
      homeDirServices(homeDir),
      appServices((reg) => {
        reg.define(IRecipeService, RecipeService);
        reg.define(IRecipeSourceReader, RecipeSourceReader);
      }),
    );
    const recipes = ctx.get(IRecipeService);
    const installed = await recipes.install({
      preview_id: (await recipes.preview({ source: { locator: pack } })).preview_id,
    });
    const current = ctx.kimiConfig.models![MOCK_MODEL]!;
    ctx.kimiConfig = {
      ...ctx.kimiConfig,
      models: {
        ...ctx.kimiConfig.models,
        [MOCK_MODEL]: { ...current, recipe: `installation:${installed.installation_id}` },
        [OTHER_MODEL]: {
          provider: 'test-provider',
          model: OTHER_MODEL,
          maxContextSize: 1_000_000,
          defaultEffort: 'off',
        },
      },
    };
    ctx.get(IModelService).loadAll(ctx.get(IConfigService).get('models'), MOCK_MODEL);

    const reviewerDef = parseAgentFileText({
      path: join(homeDir, 'agents/reviewer.md'),
      source: 'explicit',
      text: `---
name: reviewer
description: Independent reviewer
model_alias: ${MOCK_MODEL}
model_profiles:
  - alias: ${MOCK_MODEL}
    recipe_options:
      review_calibration: true
  - alias: ${OTHER_MODEL}
---
REVIEWER BODY`,
    });
    const reviewerProfile = agentProfileFromFile(reviewerDef, () => ({
      text: 'HOST BASE',
      environment: { cwd: homeDir, date: { disclosed: false } },
    }));
    const implementerProfile = normalizeAgentProfile({
      name: 'implementer',
      modelAlias: MOCK_MODEL,
      systemPrompt: () => 'IMPLEMENTER BODY',
    });

    const profile = ctx.get(IAgentProfileService);
    await profile.bind({ resolvedProfile: reviewerProfile, model: MOCK_MODEL, delegationPosition: 'sub' });
    expect(profile.getParentSteering()).toBe('CALIBRATE SOL REVIEW VERDICT');
    const subDiag = await profile.getPromptDiagnostics();
    expect(subDiag.channels.find((ch) => ch.channel === 'cognition_parent_steering')).toMatchObject({
      id: 'recipe.model.parent_steering',
      state: 'effective',
      recipe: {
        slot: 'parent_steering',
        content: 'CALIBRATE SOL REVIEW VERDICT',
      },
    });

    await profile.bind({ resolvedProfile: implementerProfile, model: MOCK_MODEL, delegationPosition: 'sub' });
    expect(profile.getParentSteering()).toBeUndefined();
    const implDiag = await profile.getPromptDiagnostics();
    expect(implDiag.channels.find((ch) => ch.channel === 'cognition_parent_steering')).toMatchObject({
      id: 'recipe.model.parent_steering',
      state: 'inactive',
    });

    await profile.bind({ resolvedProfile: reviewerProfile, model: MOCK_MODEL, delegationPosition: 'main' });
    expect(profile.getParentSteering()).toBeUndefined();

    await profile.bind({ resolvedProfile: reviewerProfile, model: OTHER_MODEL, delegationPosition: 'sub' });
    expect(profile.getParentSteering()).toBeUndefined();
    const otherDiag = await profile.getPromptDiagnostics();
    expect(otherDiag.recipe_model_binding).toBeUndefined();
  });

  it('keeps model_profiles auto_compact active when the bound model also uses a recipe', async () => {
    const selected = resolvedRecipeSchema.parse({
      revision: 'recipe-ac-r1',
      branches: { main: { system: 'RECIPE MAIN', fields: {} }, sub: { fields: {} }, independent: { fields: {} } },
      dependencies: [],
      origins: [],
      model: { parameters: { temperature: 0.4 } },
      model_origins: {},
    });
    ctx = createTestAgent(
      homeDirServices(homeDir),
      appServices((reg) => reg.definePartialInstance(IRecipeService, { resolve: async () => selected, onDidChange: Event.None as Event<void> })),
    );
    const baseModel = ctx.kimiConfig.models![MOCK_MODEL]!;
    ctx.kimiConfig = {
      ...ctx.kimiConfig,
      models: {
        ...ctx.kimiConfig.models,
        [MOCK_MODEL]: { ...baseModel, maxContextSize: 1_000_000, autoCompact: 400_000, recipe: 'recipe-ac' },
        [OTHER_MODEL]: { ...baseModel, model: 'other-model', maxContextSize: 1_000_000, autoCompact: 400_000, recipe: 'recipe-ac' },
      },
    };
    const role = normalizeAgentProfile({
      name: 'director',
      autoCompact: 180_000,
      systemPrompt: () => 'DIRECTOR BODY',
      modelProfiles: [
        { alias: MOCK_MODEL, autoCompact: 200_000 },
        { alias: OTHER_MODEL },
      ],
    });
    const profile = ctx.get(IAgentProfileService);
    await profile.bind({ resolvedProfile: role, model: MOCK_MODEL });
    const matchedContext = profile.resolveModelContext();
    expect(matchedContext.profileAutoCompact).toBe(200_000);
    expect(resolveAutoCompact(matchedContext)).toMatchObject({ tokens: 200_000, source: 'profile' });

    await profile.bind({ resolvedProfile: role, model: OTHER_MODEL });
    const fallbackContext = profile.resolveModelContext();
    expect(fallbackContext.profileAutoCompact).toBe(180_000);
    expect(resolveAutoCompact(fallbackContext)).toMatchObject({ tokens: 180_000, source: 'profile' });
  });

  it('injects profile-level parent_steering on any model, overrides recipe parent_steering, refreshes contentRevision, and preserves recipe fallback when omitted', async () => {
    const pack = join(homeDir, 'recipe-pack');
    await mkdir(pack, { recursive: true });
    await writeFile(join(pack, 'sub.md'), 'RECIPE SUB SYSTEM');
    await writeFile(join(pack, 'recipe-parent.md'), 'RECIPE FALLBACK PARENT STEERING');
    await writeFile(
      join(pack, 'recipe.toml'),
      stringify({
        schema_version: 1,
        id: 'recipe-parent-fallback',
        name: 'Recipe Parent Fallback',
        version: '1.0.0',
        prompts: {
          system: { file: 'sub.md' },
          parent_steering: { file: 'recipe-parent.md' },
        },
      }),
    );

    ctx = createTestAgent(
      { autoConfigure: false },
      homeDirServices(homeDir),
      appServices((reg) => {
        reg.define(IRecipeService, RecipeService);
        reg.define(IRecipeSourceReader, RecipeSourceReader);
      }),
    );
    const recipes = ctx.get(IRecipeService);
    const installed = await recipes.install({
      preview_id: (await recipes.preview({ source: { locator: pack } })).preview_id,
    });
    const current = ctx.kimiConfig.models![MOCK_MODEL]!;
    ctx.kimiConfig = {
      ...ctx.kimiConfig,
      models: {
        ...ctx.kimiConfig.models,
        [MOCK_MODEL]: { ...current, recipe: `installation:${installed.installation_id}` },
        [OTHER_MODEL]: {
          provider: 'test-provider',
          model: OTHER_MODEL,
          maxContextSize: 1_000_000,
          defaultEffort: 'off',
        },
      },
    };
    ctx.get(IModelService).loadAll(ctx.get(IConfigService).get('models'), MOCK_MODEL);

    const buildReviewer = (parentSteering: string) =>
      agentProfileFromFile(
        parseAgentFileText({
          path: join(homeDir, 'agents/reviewer.md'),
          source: 'explicit',
          text: `---\nname: reviewer\ndescription: Independent reviewer\nparent_steering: ${parentSteering}\n---\nREVIEWER BODY`,
        }),
        () => ({ text: 'HOST BASE', environment: { cwd: homeDir, date: { disclosed: false } } }),
      );
    const reviewerV1 = buildReviewer('PROFILE REVIEW STEERING V1');
    const reviewerV2 = buildReviewer('PROFILE REVIEW STEERING V2');
    const plainSub = normalizeAgentProfile({
      name: 'plain-sub',
      systemPrompt: () => 'PLAIN SUB BODY',
    });

    const profile = ctx.get(IAgentProfileService);

    await profile.bind({ resolvedProfile: reviewerV1, model: OTHER_MODEL, delegationPosition: 'sub' });
    expect(profile.getParentSteering()).toBe('PROFILE REVIEW STEERING V1');
    const otherRev1 = profile.getCognitionSnapshot()?.contentRevision;
    expect(otherRev1).toBeTruthy();
    const otherDiag = await profile.getPromptDiagnostics();
    expect(otherDiag.channels.find((ch) => ch.id === 'profile.parent_steering')).toMatchObject({
      channel: 'cognition_parent_steering',
      state: 'effective',
    });

    await profile.bind({ resolvedProfile: reviewerV2, model: OTHER_MODEL, delegationPosition: 'sub' });
    expect(profile.getParentSteering()).toBe('PROFILE REVIEW STEERING V2');
    expect(profile.getCognitionSnapshot()?.contentRevision).not.toBe(otherRev1);

    await profile.bind({ resolvedProfile: reviewerV1, model: MOCK_MODEL, delegationPosition: 'sub' });
    expect(profile.getParentSteering()).toBe('PROFILE REVIEW STEERING V1');
    const overrideDiag = await profile.getPromptDiagnostics();
    expect(overrideDiag.channels.find((ch) => ch.id === 'profile.parent_steering')).toMatchObject({
      channel: 'cognition_parent_steering',
      state: 'effective',
    });
    expect(overrideDiag.channels.find((ch) => ch.id === 'recipe.model.parent_steering')).toMatchObject({
      channel: 'cognition_parent_steering',
      state: 'shadowed',
    });

    await profile.bind({ resolvedProfile: reviewerV1, model: OTHER_MODEL, delegationPosition: 'main' });
    expect(profile.getParentSteering()).toBeUndefined();
    const mainDiag = await profile.getPromptDiagnostics();
    expect(mainDiag.channels.find((ch) => ch.id === 'profile.parent_steering')).toMatchObject({
      channel: 'cognition_parent_steering',
      state: 'inactive',
    });

    await profile.bind({ resolvedProfile: plainSub, model: MOCK_MODEL, delegationPosition: 'sub' });
    expect(profile.getParentSteering()).toBe('RECIPE FALLBACK PARENT STEERING');
    const fallbackDiag = await profile.getPromptDiagnostics();
    expect(fallbackDiag.channels.find((ch) => ch.id === 'profile.parent_steering')).toBeUndefined();
    expect(fallbackDiag.channels.find((ch) => ch.id === 'recipe.model.parent_steering')).toMatchObject({
      channel: 'cognition_parent_steering',
      state: 'effective',
    });
  });
});
