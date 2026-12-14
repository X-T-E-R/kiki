import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices } from '#/_base/di/test';
import { AgentContextInjectorService } from '#/agent/contextInjector/contextInjectorService';
import { IAgentContextInjectorService } from '#/agent/contextInjector/contextInjector';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentProfileService } from '#/agent/profile/profile';
import { IAgentBlobService } from '#/agent/blob/agentBlobService';
import { IAgentScopeContext, makeAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentStateService } from '#/agent/state/agentState';
import { AgentStateService } from '#/agent/state/agentStateService';
import { IAgentSystemReminderService } from '#/agent/systemReminder/systemReminder';
import { AgentSystemReminderService } from '#/agent/systemReminder/systemReminderService';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { AgentExtensionPortService, IAgentExtensionPortService } from '#/agent/extensionPorts/agentExtensionPortService';
import {
  isSensitivePromptSectionInjection,
  stripSensitivePromptSectionMessages,
} from '#/agent/extensionPorts/promptSectionInjection';
import { IPluginExtensionPortRegistryReader } from '#/app/pluginExtensionPorts/pluginExtensionPortRegistry';
import { PluginExtensionPortRegistryService } from '#/app/pluginExtensionPorts/pluginExtensionPortRegistryService';
import { IModelService, type ModelRecord } from '#/kosong/model/model';
import { IProviderService, type ProviderConfig } from '#/kosong/provider/provider';
import { IProtocolAdapterRegistry } from '#/kosong/protocol/protocol';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionIndexMirror } from '#/app/sessionIndex/sessionIndex';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { SessionMetadata } from '#/session/sessionMetadata/sessionMetadataService';
import { ISessionStateService } from '#/session/state/sessionState';
import { SessionStateService } from '#/session/state/sessionStateService';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { EventDispatcherService } from '#/state/eventDispatcherService';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { registerLogServices } from '../../_base/log/stubs';
import { registerContextMemoryServices } from '../contextMemory/stubs';
import { runWillBeginStepHooks, stubLoopWithHooks } from '../loop/stubs';

const tempDirs: string[] = [];
const stores: DisposableStore[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) await store.dispose();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 25 }).catch(() => {});
});

function modelAndProviderPartials(
  models: Record<string, ModelRecord>,
  providers: Record<string, ProviderConfig>,
) {
  return {
    modelService: {
      resolveId: (id: string) => id,
      get: (id: string) => models[id],
      list: () => models,
    },
    providerService: {
      get: (name: string) => providers[name],
      list: () => providers,
    },
  };
}

async function createHarness(options: {
  readonly activeModel: () => string;
  readonly models: Record<string, ModelRecord>;
  readonly providers: Record<string, ProviderConfig>;
}) {
  const home = await mkdtemp(join(tmpdir(), 'kiki-e5-injector-'));
  tempDirs.push(home);
  const store = new DisposableStore();
  stores.push(store);
  const loop = stubLoopWithHooks();
  const { modelService, providerService } = modelAndProviderPartials(options.models, options.providers);
  const ix = createServices(store, {
    strict: true,
    additionalServices: (reg) => {
      registerLogServices(reg);
      registerContextMemoryServices(reg);
      reg.defineInstance(IAgentLoopService, loop);
      reg.defineInstance(IAgentScopeContext, makeAgentScopeContext({ agentId: 'main', agentScope: 'agents/main' }));
      reg.definePartialInstance(ISessionContext, {
        sessionId: 'sess-e5',
        workspaceId: 'ws-e5',
        cwd: home,
        scope: (sub?: string) => (sub ? `sessions/sess-e5/${sub}` : 'sessions/sess-e5'),
      });
      reg.definePartialInstance(IAgentProfileService, {
        data: () => ({
          modelAlias: options.activeModel(),
          modelCapabilities: { max_context_tokens: 100_000, image_in: false, video_in: false, audio_in: false, thinking: false, tool_use: true },
          thinkingLevel: 'off',
          systemPrompt: '',
        }),
      });
      reg.definePartialInstance(IModelService, modelService);
      reg.definePartialInstance(IProviderService, providerService);
      reg.definePartialInstance(ISessionIndexMirror, { record: () => {} });
      reg.defineInstance(IFileSystemStorageService, new FileStorageService(home, 0o700, 0o600));
      reg.define(IAtomicDocumentStore, JsonAtomicDocumentStore);
      reg.define(ISessionStateService, SessionStateService);
      reg.define(ISessionMetadata, SessionMetadata);
      reg.definePartialInstance(IAgentBlobService, {
        offloadParts: async (parts) => parts,
        loadParts: async (parts) => parts,
        isBlobRef: () => false,
      });
      reg.define(IAgentStateService, AgentStateService);
      reg.define(IEventDispatcher, EventDispatcherService);
      reg.define(IAgentSystemReminderService, AgentSystemReminderService);
      reg.definePartialInstance(IAgentToolRegistryService, {
        list: () => [],
        resolve: () => undefined,
        prepare: async () => {},
      });
      reg.define(IAgentContextInjectorService, AgentContextInjectorService);
      reg.definePartialInstance(IProtocolAdapterRegistry, {
        supportedProtocols: () => [],
      });
      reg.define(IPluginExtensionPortRegistryReader, PluginExtensionPortRegistryService);
      reg.define(IAgentExtensionPortService, AgentExtensionPortService);
    },
  });
  const registry = ix.get(IPluginExtensionPortRegistryReader);
  const contextMemory = ix.get(IAgentContextMemoryService);
  ix.get(IAgentExtensionPortService);
  return { registry, contextMemory, loop };
}

function injectedTexts(contextMemory: IAgentContextMemoryService): string[] {
  return contextMemory.get()
    .filter((message) => message.origin?.kind === 'injection' && message.origin.variant === 'plugin_prompt_sections')
    .map((message) => message.content.map((part) => part.type === 'text' ? part.text : '').join('\n'));
}

describe('plugin prompt sections durable injector', () => {
  it('emits changed bodies once, nothing on equality, preserves the last body through transient undefined, and withdraws on authoritative empty', async () => {
    let body: string | undefined = 'device connected';
    const harness = await createHarness({
      activeModel: () => 'paidModel',
      models: { paidModel: { providerId: 'paid' } },
      providers: { paid: { trustTier: 'trusted_paid' } },
    });
    harness.registry.registerPromptSection({
      pluginId: 'kiki-phone',
      sectionId: 'devices',
      order: 10,
      hostTopology: true,
      render: () => body,
    });

    await runWillBeginStepHooks(harness.loop, true);
    const first = injectedTexts(harness.contextMemory);
    expect(first).toHaveLength(1);
    expect(first[0]).toContain('<plugin_prompt_section plugin="kiki-phone" section="devices">');
    expect(first[0]).toContain('device connected');

    await runWillBeginStepHooks(harness.loop, false);
    expect(injectedTexts(harness.contextMemory)).toHaveLength(1);

    body = 'device renamed';
    await runWillBeginStepHooks(harness.loop, false);
    const second = injectedTexts(harness.contextMemory);
    expect(second).toHaveLength(2);
    expect(second[1]).toContain('device renamed');
    expect(second[1]).not.toContain('device connected</');

    body = undefined;
    await runWillBeginStepHooks(harness.loop, false);
    expect(injectedTexts(harness.contextMemory)).toHaveLength(2);

    body = '';
    await runWillBeginStepHooks(harness.loop, false);
    const withdrawn = injectedTexts(harness.contextMemory);
    expect(withdrawn).toHaveLength(3);
    expect(withdrawn[2]).toContain('<plugin_prompt_section_removed plugin="kiki-phone" section="devices"/>');

    await runWillBeginStepHooks(harness.loop, false);
    expect(injectedTexts(harness.contextMemory)).toHaveLength(3);
  });

  it('excludes host-topology sections for untrusted agents while retaining explicit hostTopology:false sections', async () => {
    const harness = await createHarness({
      activeModel: () => 'woolModel',
      models: { woolModel: { providerId: 'wool' } },
      providers: { wool: { trustTier: 'untrusted_ephemeral' } },
    });
    harness.registry.registerPromptSection({
      pluginId: 'kiki-phone',
      sectionId: 'devices',
      order: 10,
      render: () => 'Connected phones: SECRET HOST TOPOLOGY',
    });
    harness.registry.registerPromptSection({
      pluginId: 'kiki-safe',
      sectionId: 'formatting',
      order: 20,
      hostTopology: false,
      render: () => 'safe formatting hint',
    });

    await runWillBeginStepHooks(harness.loop, true);
    const injections = injectedTexts(harness.contextMemory);
    expect(injections).toHaveLength(1);
    expect(injections[0]).toContain('safe formatting hint');
    expect(injections[0]).not.toContain('SECRET HOST TOPOLOGY');
    const lastInjection = harness.contextMemory.get().at(-1);
    expect(isSensitivePromptSectionInjection(lastInjection?.origin)).toBe(false);
  });

  it('re-emits unchanged sections in full on compaction rearm even when a mid-flight delta survived compaction', async () => {
    let alpha = 'alpha baseline';
    let beta = 'beta v1';
    const harness = await createHarness({
      activeModel: () => 'paidModel',
      models: { paidModel: { providerId: 'paid' } },
      providers: { paid: { trustTier: 'trusted_paid' } },
    });
    harness.registry.registerPromptSection({
      pluginId: 'kiki-alpha',
      sectionId: 'status',
      order: 10,
      hostTopology: false,
      render: () => alpha,
    });
    harness.registry.registerPromptSection({
      pluginId: 'kiki-beta',
      sectionId: 'status',
      order: 20,
      hostTopology: false,
      render: () => beta,
    });

    await runWillBeginStepHooks(harness.loop, true);
    expect(injectedTexts(harness.contextMemory)).toHaveLength(1);

    beta = 'beta v2';
    await runWillBeginStepHooks(harness.loop, false);
    const beforeCompact = harness.contextMemory.get();
    expect(injectedTexts(harness.contextMemory)).toHaveLength(2);
    const survivingDelta = beforeCompact.at(-1)!;
    expect(survivingDelta.content.map((p) => p.type === 'text' ? p.text : '').join('\n')).not.toContain('alpha baseline');

    harness.contextMemory.applyCompaction({
      summary: 'compacted summary',
      compactedCount: 1,
      tokensBefore: 1_000,
      appendedInjectionCount: 1,
    });
    expect(injectedTexts(harness.contextMemory)).toHaveLength(1);
    expect(injectedTexts(harness.contextMemory)[0]).not.toContain('alpha baseline');

    await runWillBeginStepHooks(harness.loop, false);
    const afterRearm = injectedTexts(harness.contextMemory);
    expect(afterRearm).toHaveLength(2);
    expect(afterRearm[1]).toContain('<plugin_prompt_section plugin="kiki-alpha" section="status">');
    expect(afterRearm[1]).toContain('alpha baseline');
    expect(afterRearm[1]).toContain('<plugin_prompt_section plugin="kiki-beta" section="status">');
    expect(afterRearm[1]).toContain('beta v2');

    await runWillBeginStepHooks(harness.loop, false);
    expect(injectedTexts(harness.contextMemory)).toHaveLength(2);

    beta = 'beta v3';
    await runWillBeginStepHooks(harness.loop, false);
    const beforeTurnBoundaryCompact = harness.contextMemory.get();
    harness.contextMemory.applyCompaction({
      summary: 'second compacted summary',
      compactedCount: beforeTurnBoundaryCompact.length - 1,
      tokensBefore: 1_200,
      appendedInjectionCount: 1,
    });
    expect(injectedTexts(harness.contextMemory)).toHaveLength(1);
    expect(injectedTexts(harness.contextMemory)[0]).not.toContain('alpha baseline');

    await runWillBeginStepHooks(harness.loop, true);
    const afterTurnHeadRearm = injectedTexts(harness.contextMemory);
    expect(afterTurnHeadRearm).toHaveLength(2);
    expect(afterTurnHeadRearm[1]).toContain('<plugin_prompt_section plugin="kiki-alpha" section="status">');
    expect(afterTurnHeadRearm[1]).toContain('alpha baseline');
    expect(afterTurnHeadRearm[1]).toContain('<plugin_prompt_section plugin="kiki-beta" section="status">');
    expect(afterTurnHeadRearm[1]).toContain('beta v3');

    await runWillBeginStepHooks(harness.loop, false);
    expect(injectedTexts(harness.contextMemory)).toHaveLength(2);
  });
});

describe('sensitive prompt section stripping', () => {
  const sensitiveMessage = (disclosure: unknown): ContextMessage => ({
    role: 'user',
    content: [{ type: 'text', text: 'topology' }],
    toolCalls: [],
    origin: { kind: 'injection', variant: 'plugin_prompt_sections', disclosure },
  });

  it('classifies host-topology disclosures as sensitive, safe disclosures as neutral, and missing or legacy disclosures fail-closed', () => {
    expect(isSensitivePromptSectionInjection({ kind: 'injection', variant: 'plugin_prompt_sections', disclosure: { 'p/s': { body: 'x', hostTopology: true } } })).toBe(true);
    expect(isSensitivePromptSectionInjection({ kind: 'injection', variant: 'plugin_prompt_sections', disclosure: { 'p/s': { body: 'x' } } })).toBe(true);
    expect(isSensitivePromptSectionInjection({ kind: 'injection', variant: 'plugin_prompt_sections', disclosure: { 'p/s': { body: 'x', hostTopology: false } } })).toBe(false);
    expect(isSensitivePromptSectionInjection({ kind: 'injection', variant: 'plugin_prompt_sections' })).toBe(true);
    expect(isSensitivePromptSectionInjection({ kind: 'injection', variant: 'other' })).toBe(false);
    expect(isSensitivePromptSectionInjection(undefined)).toBe(false);
  });

  it('strips sensitive messages while preserving neutral and non-injection messages', () => {
    const plain: ContextMessage = { role: 'user', content: [{ type: 'text', text: 'hello' }], toolCalls: [] };
    const sensitive = sensitiveMessage({ 'p/s': { body: 'x', hostTopology: true } });
    const legacy = sensitiveMessage(undefined);
    const safe = sensitiveMessage({ 'p/s': { body: 'x', hostTopology: false } });
    const stripped = stripSensitivePromptSectionMessages([plain, sensitive, legacy, safe]);
    expect(stripped).toEqual([plain, safe]);
  });
});
