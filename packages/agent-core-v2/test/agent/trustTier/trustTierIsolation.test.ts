import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices } from '#/_base/di/test';
import { Event } from '#/_base/event';
import { ILogService } from '#/_base/log/log';
import { IAgentContextInjectorService } from '#/agent/contextInjector/contextInjector';
import { AgentContextInjectorService } from '#/agent/contextInjector/contextInjectorService';
import { IAgentContextMemoryService } from '#/agent/contextMemory/contextMemory';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentModelSwitchService } from '#/agent/modelSwitch/modelSwitch';
import { AgentModelSwitchService } from '#/agent/modelSwitch/modelSwitchService';
import { IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import { IAgentPermissionPolicyService } from '#/agent/permissionPolicy/permissionPolicy';
import { AgentPermissionPolicyService } from '#/agent/permissionPolicy/permissionPolicyService';
import { sessionApprovalKey } from '#/agent/permissionPolicy/policies/session-approval-history';
import type { PermissionMode } from '#/agent/permissionPolicy/types';
import {
  IAgentPermissionRulesService,
  type PermissionRule,
} from '#/agent/permissionRules/permissionRules';
import { filterGlobalAgentsMd, loadAgentsMdForRoots } from '#/agent/profile/context';
import { dynamicPromptKey } from '#/agent/profile/dynamicPrompt';
import { IAgentProfileService } from '#/agent/profile/profile';
import { resolveAgentEffectiveTrustTier } from '#/agent/profile/trustTier';
import { IAgentStateService } from '#/agent/state/agentState';
import { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import { IAgentScopeContext, makeAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import {
  ISshConnectionGateService,
  SshConnectionGateService,
  sessionSshHostsKey,
  sshHostFingerprint,
} from '#/agent/ssh/sshConnectionGateService';
import { IAgentSystemReminderService } from '#/agent/systemReminder/systemReminder';
import { AgentSystemReminderService } from '#/agent/systemReminder/systemReminderService';
import { AgentToolApprovalService } from '#/agent/toolApproval/toolApprovalService';
import { IAgentToolExecutorService } from '#/agent/toolExecutor/toolExecutor';
import type { BeforeResolveToolContext, ResolvedToolExecutionHookContext } from '#/agent/toolExecutor/toolHooks';
import { AgentToolPolicyService } from '#/agent/toolPolicy/toolPolicyService';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { AgentToolRegistryService } from '#/agent/toolRegistry/toolRegistryService';
import { DEFAULT_AGENT_PROFILE_NAME } from '#/app/agentProfileCatalog/agentProfileCatalog';
import { IBashParserService } from '#/app/bashParser/bashParser';
import { BashParserService } from '#/app/bashParser/bashParserService';
import { IBootstrapService } from '#/app/bootstrap/bootstrap';
import { ICapabilitySnapshotService } from '#/app/capabilitySnapshot/capabilitySnapshot';
import { IConfigService } from '#/app/config/config';
import {
  classifyConfigSyncScope,
  extractMachineLocalConfigLayer,
  extractPortableConfigLayer,
} from '#/app/config/configLayers';
import { IFlagService } from '#/app/flag/flag';
import { IGitService } from '#/app/git/git';
import { findGitWorkTree } from '#/app/git/workTree';
import { IWorktreeService } from '#/app/git/worktreeModel';
import {
  ProvidersSectionSchema,
  providersFromToml,
  providersToToml,
} from '#/app/kosongConfig/configSection';
import { admitOptionalCapability } from '#/app/optionalCapability/admit';
import { IOptionalCapabilityPolicy } from '#/app/optionalCapability/policy';
import { OptionalCapabilityPolicyService } from '#/app/optionalCapability/policyService';
import { IPluginExtensionPortRegistryReader } from '#/app/pluginExtensionPorts/pluginExtensionPortRegistry';
import { PluginExtensionPortRegistryService } from '#/app/pluginExtensionPorts/pluginExtensionPortRegistryService';
import { ISessionIndexMirror } from '#/app/sessionIndex/sessionIndex';
import type { SshHostRecord } from '#/app/ssh/sshHosts';
import { ISshHostService } from '#/app/ssh/sshService';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { IModelCatalog } from '#/kosong/model/catalog';
import { IModelService, type ModelRecord } from '#/kosong/model/model';
import { ModelService } from '#/kosong/model/modelService';
import { IRequestAdmission } from '#/kosong/model/requestAdmission';
import { IProtocolAdapterRegistry } from '#/kosong/protocol/protocol';
import { IProviderService, type ProviderConfig } from '#/kosong/provider/provider';
import { ProviderService } from '#/kosong/provider/providerService';
import {
  isUntrustedTrustTier,
  resolveEffectiveTrustTier,
  resolveTrustTier,
  UNTRUSTED_MODEL_SWITCH_NOTICE,
} from '#/kosong/provider/trustTier';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { IHostEnvironment } from '#/os/interface/hostEnvironment';
import { JsonAtomicDocumentStore } from '#/persistence/backends/node-fs/atomicDocumentStore';
import { FileStorageService } from '#/persistence/backends/node-fs/fileStorageService';
import { IAtomicDocumentStore } from '#/persistence/interface/atomicDocumentStore';
import { IFileSystemStorageService } from '#/persistence/interface/storage';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { ISessionApprovalService } from '#/session/approval/approval';
import { ISessionDeliveryService } from '#/session/delivery/delivery';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { SessionMetadata } from '#/session/sessionMetadata/sessionMetadataService';
import { ISessionToolPolicy } from '#/session/sessionToolPolicy/sessionToolPolicy';
import { ISessionToolPolicyGate } from '#/session/sessionToolPolicyGate/sessionToolPolicyGate';
import { ISessionStateService } from '#/session/state/sessionState';
import { SessionStateService } from '#/session/state/sessionStateService';
import { ISessionWorkspaceContext } from '#/session/workspaceContext/workspaceContext';
import { IEventDispatcher } from '#/state/eventDispatcher';
import { ToolAccesses } from '#/tool/toolContract';
import { registerLogServices, stubLog } from '../../_base/log/stubs';
import { recordingTelemetry } from '../../app/telemetry/stubs';
import { agentServices, createTestAgent, homeDirServices, type TestAgentContext } from '../../harness';
import { registerContextMemoryServices } from '../contextMemory/stubs';
import { runWillBeginStepHooks, stubLoopWithHooks } from '../loop/stubs';
import { stubPermissionModeService } from '../permissionMode/stubs';

const tempDirs: string[] = [];
const stores: DisposableStore[] = [];
const testAgents: TestAgentContext[] = [];

afterEach(async () => {
  for (const agent of testAgents.splice(0)) await agent.dispose();
  for (const store of stores.splice(0)) await store.dispose();
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
});

function createModelAndProviderPartials(
  models: Record<string, ModelRecord>,
  providers: Record<string, ProviderConfig>,
  defaultProvider?: string,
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
      getDefaultProvider: () => defaultProvider,
    },
  };
}

describe('Provider trust_tier schema and pure resolution', () => {
  it('round-trips [providers.*].trust_tier in TOML and defaults omitted to trusted_paid', () => {
    const rawToml = {
      wool: { base_url: 'https://wool.example.test/v1', trust_tier: 'untrusted_ephemeral' },
      lab: { base_url: 'https://lab.example.test/v1', trust_tier: 'shared_lab' },
      paid: { base_url: 'https://paid.example.test/v1' },
    };
    const parsed = ProvidersSectionSchema.parse(providersFromToml(rawToml));
    expect(parsed['wool']?.trustTier).toBe('untrusted_ephemeral');
    expect(parsed['lab']?.trustTier).toBe('shared_lab');
    expect(parsed['paid']?.trustTier).toBeUndefined();

    const backToToml = providersToToml(parsed, {}) as Record<string, Record<string, unknown>>;
    expect(backToToml['wool']?.['trust_tier']).toBe('untrusted_ephemeral');
    expect(backToToml['lab']?.['trust_tier']).toBe('shared_lab');
    expect(backToToml['paid']).not.toHaveProperty('trust_tier');
  });

  it('rejects unknown trust_tier values', () => {
    expect(
      ProvidersSectionSchema.safeParse(
        providersFromToml({ bad: { trust_tier: 'airlock_magic' } }),
      ).success,
    ).toBe(false);
  });

  it('resolves trust tiers and enforces downward parent-floor inheritance', () => {
    const models: Record<string, Pick<ModelRecord, 'providerId' | 'provider'>> = {
      paidModel: { providerId: 'paid' },
      labModel: { providerId: 'lab' },
      woolModel: { providerId: 'wool' },
    };
    const providers: Record<string, Pick<ProviderConfig, 'trustTier'>> = {
      paid: {},
      lab: { trustTier: 'shared_lab' },
      wool: { trustTier: 'untrusted_ephemeral' },
    };

    expect(resolveTrustTier('paidModel', models, providers)).toBe('trusted_paid');
    expect(resolveTrustTier('labModel', models, providers)).toBe('shared_lab');
    expect(resolveTrustTier('woolModel', models, providers)).toBe('untrusted_ephemeral');
    expect(isUntrustedTrustTier('trusted_paid')).toBe(false);
    expect(isUntrustedTrustTier('shared_lab')).toBe(false);
    expect(isUntrustedTrustTier('untrusted_ephemeral')).toBe(true);

    expect(
      resolveEffectiveTrustTier({
        modelAlias: 'paidModel',
        models,
        providers,
        ancestorModelAliases: ['woolModel'],
      }),
    ).toBe('untrusted_ephemeral');

    expect(
      resolveEffectiveTrustTier({
        modelAlias: 'paidModel',
        models,
        providers,
        ancestorModelAliases: ['paidModel', 'woolModel'],
      }),
    ).toBe('untrusted_ephemeral');

    expect(
      resolveEffectiveTrustTier({
        modelAlias: 'woolModel',
        models,
        providers,
        ancestorModelAliases: ['paidModel'],
      }),
    ).toBe('untrusted_ephemeral');
    expect(
      resolveEffectiveTrustTier({
        modelAlias: 'paidModel',
        models,
        providers,
      }),
    ).toBe('trusted_paid');
  });

  it('resolves live parent and cold metadata ancestor floors via resolveAgentEffectiveTrustTier', () => {
    const { modelService, providerService } = createModelAndProviderPartials(
      {
        paidModel: { providerId: 'paid' },
        woolModel: { providerId: 'wool' },
      },
      {
        paid: { trustTier: 'trusted_paid' },
        wool: { trustTier: 'untrusted_ephemeral' },
      },
    );

    const parentHandle = {
      accessor: {
        get: (token: unknown) => {
          if (token === IAgentProfileService) return { data: () => ({ modelAlias: 'woolModel' }) };
          if (token === IAgentScopeContext) return makeAgentScopeContext({ agentId: 'main', agentScope: 'agents/main' });
          return undefined;
        },
      },
    };
    const lifecycle: Pick<IAgentLifecycleService, 'get'> = {
      get: (agentId: string) => (agentId === 'main' ? (parentHandle as ReturnType<IAgentLifecycleService['get']>) : undefined),
    };

    const childEffective = resolveAgentEffectiveTrustTier({
      modelAlias: 'paidModel',
      scope: makeAgentScopeContext({ agentId: 'child-1', agentScope: 'agents/child-1', parentAgentId: 'main' }),
      models: modelService,
      providers: providerService,
      lifecycle,
    });
    expect(childEffective).toBe('untrusted_ephemeral');

    const coldMetadata: Pick<ISessionMetadata, 'snapshot'> = {
      snapshot: () => ({
        id: 's1',
        createdAt: 0,
        updatedAt: 0,
        archived: false,
        agents: {
          main: { model: 'woolModel' },
          'child-1': { model: 'paidModel', parentAgentId: 'main' },
        },
      }),
    };

    const grandchildEffective = resolveAgentEffectiveTrustTier({
      modelAlias: 'paidModel',
      scope: makeAgentScopeContext({ agentId: 'grandchild-1', agentScope: 'agents/grandchild-1', parentAgentId: 'child-1' }),
      models: modelService,
      providers: providerService,
      metadata: coldMetadata,
    });
    expect(grandchildEffective).toBe('untrusted_ephemeral');
  });

  it('fails closed on missing services, deleted model or provider aliases, missing parents, and thrown lookup errors while keeping omitted trust_tier trusted_paid', () => {
    const modelsMap: Record<string, ModelRecord> = {
      paidOmitted: { providerId: 'paidOmittedProvider' },
      danglingProvider: { providerId: 'missingProvider' },
      noProvider: {},
    };
    const providersMap: Record<string, ProviderConfig> = {
      paidOmittedProvider: {},
    };
    const { modelService, providerService } = createModelAndProviderPartials(modelsMap, providersMap);

    expect(resolveTrustTier('paidOmitted', modelService, providerService)).toBe('trusted_paid');
    expect(resolveTrustTier(undefined, undefined, undefined)).toBe('trusted_paid');
    expect(resolveTrustTier('', undefined, undefined)).toBe('trusted_paid');

    expect(resolveTrustTier('paidOmitted', undefined, providerService)).toBe('untrusted_ephemeral');
    expect(resolveTrustTier('paidOmitted', modelService, undefined)).toBe('untrusted_ephemeral');
    expect(resolveTrustTier('deletedAlias', modelService, providerService)).toBe('untrusted_ephemeral');
    expect(resolveTrustTier('danglingProvider', modelService, providerService)).toBe('untrusted_ephemeral');
    expect(resolveTrustTier('noProvider', modelService, providerService)).toBe('untrusted_ephemeral');
    expect(
      resolveTrustTier(
        'paidOmitted',
        { get: () => { throw new Error('model lookup failed'); } },
        providerService,
      ),
    ).toBe('untrusted_ephemeral');
    expect(
      resolveTrustTier(
        'paidOmitted',
        modelService,
        { get: () => { throw new Error('provider lookup failed'); } },
      ),
    ).toBe('untrusted_ephemeral');

    expect(
      resolveEffectiveTrustTier({
        modelAlias: 'paidOmitted',
        models: modelService,
        providers: providerService,
        ancestorModelAliases: ['deletedParentAlias'],
      }),
    ).toBe('untrusted_ephemeral');

    const childScope = makeAgentScopeContext({ agentId: 'child-1', agentScope: 'agents/child-1', parentAgentId: 'main' });

    expect(
      resolveAgentEffectiveTrustTier({
        modelAlias: 'paidOmitted',
        scope: childScope,
        models: modelService,
        providers: providerService,
        metadata: {
          snapshot: () => {
            throw new Error('metadata unreadable');
          },
        },
      }),
    ).toBe('untrusted_ephemeral');

    const throwingParentHandle = {
      id: 'main',
      kind: 'agent' as const,
      dispose: async () => {},
      accessor: {
        get: (): never => {
          throw new Error('di accessor failed');
        },
      },
    };
    expect(
      resolveAgentEffectiveTrustTier({
        modelAlias: 'paidOmitted',
        scope: childScope,
        models: modelService,
        providers: providerService,
        lifecycle: {
          get: () => throwingParentHandle,
        },
      }),
    ).toBe('untrusted_ephemeral');

    expect(
      resolveAgentEffectiveTrustTier({
        modelAlias: 'paidOmitted',
        scope: childScope,
        models: modelService,
        providers: providerService,
        lifecycle: { get: () => undefined },
        metadata: {
          snapshot: () => ({
            id: 's1',
            createdAt: 0,
            updatedAt: 0,
            archived: false,
            agents: {},
          }),
        },
      }),
    ).toBe('untrusted_ephemeral');

    expect(
      resolveAgentEffectiveTrustTier({
        modelAlias: 'paidOmitted',
        scope: undefined,
        models: modelService,
        providers: providerService,
      }),
    ).toBe('untrusted_ephemeral');

    expect(resolveTrustTier('toString', modelsMap, providersMap)).toBe('untrusted_ephemeral');
    expect(resolveTrustTier('constructor', modelsMap, providersMap)).toBe('untrusted_ephemeral');
    expect(
      resolveTrustTier(
        'protoProviderModel',
        { protoProviderModel: { providerId: 'toString' } },
        providersMap,
      ),
    ).toBe('untrusted_ephemeral');
    expect(
      resolveTrustTier(
        'protoProviderModel',
        { protoProviderModel: { providerId: 'constructor' } },
        providersMap,
      ),
    ).toBe('untrusted_ephemeral');

    const store = new DisposableStore();
    stores.push(store);
    const realModels = store.add(new ModelService());
    const realProviders = store.add(new ProviderService());
    realModels.loadAll({ protoModel: { providerId: 'toString' } }, undefined);
    realProviders.loadAll({}, undefined);
    expect(resolveTrustTier('protoModel', realModels, realProviders)).toBe('untrusted_ephemeral');
    expect(resolveTrustTier('toString', realModels, realProviders)).toBe('untrusted_ephemeral');
  });
});

describe('Memory mute and full tool/AgentRun preservation', () => {
  it('mutes memory admission under untrusted_ephemeral and parent floor while preserving other optional capabilities', async () => {
    expect(
      admitOptionalCapability('memory', {
        allowed: true,
        hostLocked: false,
        defaultOn: true,
        sessionChoice: 'on',
        workspaceHardOff: false,
        agentKind: 'main',
        toolsSource: 'declared',
        declaredTools: ['MemoryRead', 'MemorySearch', 'MemoryWrite'],
        taskTools: undefined,
        unresolved: false,
        trustTier: 'untrusted_ephemeral',
      }),
    ).toEqual({ admitted: false, reason: 'untrusted_tier' });

    expect(
      admitOptionalCapability('web', {
        allowed: true,
        hostLocked: false,
        defaultOn: true,
        sessionChoice: 'inherit',
        workspaceHardOff: false,
        agentKind: 'main',
        toolsSource: 'builtin-default',
        declaredTools: undefined,
        taskTools: undefined,
        unresolved: false,
        trustTier: 'untrusted_ephemeral',
      }),
    ).toEqual({ admitted: true, reason: 'admitted' });

    const store = new DisposableStore();
    stores.push(store);
    const { modelService, providerService } = createModelAndProviderPartials(
      {
        paidModel: { providerId: 'paid' },
        labModel: { providerId: 'lab' },
        woolModel: { providerId: 'wool' },
      },
      {
        paid: { trustTier: 'trusted_paid' },
        lab: { trustTier: 'shared_lab' },
        wool: { trustTier: 'untrusted_ephemeral' },
      },
    );
    const ix = createServices(store, {
      strict: true,
      additionalServices: (reg) => {
        reg.definePartialInstance(IConfigService, {
          get: (() => ({})) as IConfigService['get'],
          origins: () => ({}),
          onDidSectionChange: () => ({ dispose: () => {} }),
        });
        reg.definePartialInstance(IFlagService, {
          explain: () => ({
            id: 'native_browser',
            title: 'Native browser',
            description: '',
            surface: 'core',
            env: 'KIKI_EXPERIMENTAL_NATIVE_BROWSER',
            defaultEnabled: false,
            enabled: false,
            source: 'default',
          }),
        });
        reg.definePartialInstance(IAtomicDocumentStore, {
          get: async () => undefined,
          set: async () => undefined,
        });
        reg.definePartialInstance(IBootstrapService, {});
        reg.definePartialInstance(IModelService, modelService);
        reg.definePartialInstance(IProviderService, providerService);
        reg.define(IOptionalCapabilityPolicy, OptionalCapabilityPolicyService);
      },
    });
    const policy = ix.get(IOptionalCapabilityPolicy);
    await policy.load('s1');

    policy.retain('s1', 'main', { workspaceId: 'w1', agentKind: 'main', modelAlias: 'woolModel' });
    policy.retain('s1', 'trusted-child', {
      workspaceId: 'w1',
      agentKind: 'child',
      modelAlias: 'paidModel',
      parentAgentId: 'main',
    });

    expect(policy.admit('memory', { sessionId: 's1', workspaceId: 'w1', agentId: 'main' })).toEqual({
      admitted: false,
      reason: 'untrusted_tier',
    });
    expect(policy.admit('memory', { sessionId: 's1', workspaceId: 'w1', agentId: 'trusted-child' })).toEqual({
      admitted: false,
      reason: 'untrusted_tier',
    });
    expect(policy.admit('web', { sessionId: 's1', workspaceId: 'w1', agentId: 'main' }).admitted).toBe(true);
    expect(policy.admit('thread', { sessionId: 's1', workspaceId: 'w1', agentId: 'main' }).admitted).toBe(true);
    expect(policy.admit('branch', { sessionId: 's1', workspaceId: 'w1', agentId: 'main' }).admitted).toBe(true);

    policy.retain('s1', 'main', { workspaceId: 'w1', agentKind: 'main', modelAlias: 'labModel' });
    expect(policy.admit('memory', { sessionId: 's1', workspaceId: 'w1', agentId: 'main' }).admitted).toBe(true);
    expect(policy.admit('memory', { sessionId: 's1', workspaceId: 'w1', agentId: 'trusted-child' }).admitted).toBe(true);

    policy.retain('s1', 'wool-child', {
      workspaceId: 'w1',
      agentKind: 'child',
      modelAlias: 'woolModel',
      parentAgentId: 'main',
    });
    expect(policy.admit('memory', { sessionId: 's1', workspaceId: 'w1', agentId: 'wool-child' })).toEqual({
      admitted: false,
      reason: 'untrusted_tier',
    });
    expect(policy.admit('memory', { sessionId: 's1', workspaceId: 'w1', agentId: 'main' }).admitted).toBe(true);

    policy.retain('s1', 'main', {
      workspaceId: 'w1',
      agentKind: 'main',
      modelAlias: 'deletedWoolModel',
      trustTier: 'untrusted_ephemeral',
    });
    expect(policy.admit('memory', { sessionId: 's1', workspaceId: 'w1', agentId: 'trusted-child' })).toEqual({
      admitted: false,
      reason: 'untrusted_tier',
    });

    policy.retain('s1', 'main', {
      workspaceId: 'w1',
      agentKind: 'main',
      trustTier: undefined,
    });
    expect(policy.admit('memory', { sessionId: 's1', workspaceId: 'w1', agentId: 'main' })).toEqual({
      admitted: false,
      reason: 'untrusted_tier',
    });

    policy.retain('s1', 'paid-parent', {
      workspaceId: 'w1',
      agentKind: 'main',
      modelAlias: 'woolModel',
    });
    policy.retain('s1', 'cached-trusted-child', {
      workspaceId: 'w1',
      agentKind: 'child',
      modelAlias: 'paidModel',
      parentAgentId: 'paid-parent',
      trustTier: 'trusted_paid',
    });
    expect(policy.admit('memory', { sessionId: 's1', workspaceId: 'w1', agentId: 'cached-trusted-child' })).toEqual({
      admitted: false,
      reason: 'untrusted_tier',
    });
    policy.release('s1', 'paid-parent');
    expect(policy.admit('memory', { sessionId: 's1', workspaceId: 'w1', agentId: 'cached-trusted-child' })).toEqual({
      admitted: false,
      reason: 'untrusted_tier',
    });
    policy.retain('s1', 'paid-parent', {
      workspaceId: 'w1',
      agentKind: 'main',
      toolsSource: 'builtin-default',
      declaredTools: undefined,
      taskTools: undefined,
    });
    expect(policy.admit('memory', { sessionId: 's1', workspaceId: 'w1', agentId: 'cached-trusted-child' })).toEqual({
      admitted: false,
      reason: 'untrusted_tier',
    });
    expect(policy.admit('memory', { sessionId: 's1', workspaceId: 'w1', agentId: 'paid-parent' })).toEqual({
      admitted: false,
      reason: 'untrusted_tier',
    });

    policy.retain('s1', 'orphan-cached-child', {
      workspaceId: 'w1',
      agentKind: 'child',
      modelAlias: 'paidModel',
      parentAgentId: 'never-retained-parent',
      trustTier: 'trusted_paid',
    });
    expect(policy.admit('memory', { sessionId: 's1', workspaceId: 'w1', agentId: 'orphan-cached-child' })).toEqual({
      admitted: false,
      reason: 'untrusted_tier',
    });

    policy.retain('s1', 'orphan-unbound-child', {
      workspaceId: 'w1',
      agentKind: 'child',
      parentAgentId: 'never-retained-parent',
    });
    expect(policy.admit('memory', { sessionId: 's1', workspaceId: 'w1', agentId: 'orphan-unbound-child' })).toEqual({
      admitted: false,
      reason: 'untrusted_tier',
    });

    const storeNoModels = new DisposableStore();
    stores.push(storeNoModels);
    const ixNoModels = createServices(storeNoModels, {
      strict: true,
      additionalServices: (reg) => {
        reg.definePartialInstance(IConfigService, {
          get: (() => ({})) as IConfigService['get'],
          origins: () => ({}),
          onDidSectionChange: () => ({ dispose: () => {} }),
        });
        reg.definePartialInstance(IFlagService, {
          explain: () => ({
            id: 'native_browser',
            title: 'Native browser',
            description: '',
            surface: 'core',
            env: 'KIKI_EXPERIMENTAL_NATIVE_BROWSER',
            defaultEnabled: false,
            enabled: false,
            source: 'default',
          }),
        });
        reg.definePartialInstance(IAtomicDocumentStore, {
          get: async () => undefined,
          set: async () => undefined,
        });
        reg.definePartialInstance(IBootstrapService, {});
        reg.define(IOptionalCapabilityPolicy, OptionalCapabilityPolicyService);
      },
    });
    const policyNoModels = ixNoModels.get(IOptionalCapabilityPolicy);
    await policyNoModels.load('s-no-models');
    policyNoModels.retain('s-no-models', 'main', {
      workspaceId: 'w1',
      agentKind: 'main',
      modelAlias: 'paidModel',
    });
    expect(policyNoModels.admit('memory', { sessionId: 's-no-models', workspaceId: 'w1', agentId: 'main' })).toEqual({
      admitted: false,
      reason: 'untrusted_tier',
    });
  });

  it('preserves all workspace tools and AgentRun while hiding memory tools under untrusted_ephemeral', async () => {
    const store = new DisposableStore();
    stores.push(store);
    const { modelService, providerService } = createModelAndProviderPartials(
      { woolModel: { providerId: 'wool' } },
      { wool: { trustTier: 'untrusted_ephemeral' } },
    );

    const ix = createServices(store, {
      strict: true,
      additionalServices: (reg) => {
        reg.definePartialInstance(IConfigService, {
          get: (() => ({})) as IConfigService['get'],
          origins: () => ({}),
          onDidSectionChange: () => ({ dispose: () => {} }),
        });
        reg.definePartialInstance(IFlagService, {
          explain: () => ({
            id: 'native_browser',
            title: 'Native browser',
            description: '',
            surface: 'core',
            env: 'KIKI_EXPERIMENTAL_NATIVE_BROWSER',
            defaultEnabled: false,
            enabled: false,
            source: 'default',
          }),
        });
        reg.definePartialInstance(IAtomicDocumentStore, {
          get: async () => undefined,
          set: async () => undefined,
        });
        reg.definePartialInstance(IBootstrapService, {});
        reg.definePartialInstance(IModelService, modelService);
        reg.definePartialInstance(IProviderService, providerService);
        reg.define(IOptionalCapabilityPolicy, OptionalCapabilityPolicyService);
        reg.definePartialInstance(IAgentProfileService, {
          data: () => ({
            modelAlias: 'woolModel',
            modelCapabilities: {
              image_in: false,
              video_in: false,
              audio_in: false,
              thinking: false,
              tool_use: true,
              max_context_tokens: 128_000,
              max_input_tokens: 128_000,
            },
            thinkingLevel: 'off',
            systemPrompt: '',
            disallowedTools: [],
          }),
        });
        reg.definePartialInstance(ISessionToolPolicy, {
          disabledTools: () => [],
          onDidChange: () => ({ dispose: () => {} }),
          ready: Promise.resolve(),
        });
        reg.definePartialInstance(ISessionToolPolicyGate, {
          disabledTools: [],
        });
        reg.definePartialInstance(IAgentToolExecutorService, {
          registerToolCallGuard: () => ({ dispose: () => {} }),
        });
        reg.defineInstance(IAgentScopeContext, makeAgentScopeContext({ agentId: 'main', agentScope: 'agents/main' }));
        reg.definePartialInstance(IAgentToolRegistryService, {
          list: () => [],
          resolve: () => undefined,
        });
        reg.definePartialInstance(ISessionContext, {
          sessionId: 's-tools',
          workspaceId: 'w-tools',
          cwd: process.cwd(),
          scope: (sub?: string) => sub ?? '',
        });
        reg.definePartialInstance(ISessionDeliveryService, {
          effectiveMode: () => 'reply',
        });
        reg.definePartialInstance(ICapabilitySnapshotService, {
          toolAvailable: () => true,
        });
      },
    });
    const optionalPolicy = ix.get(IOptionalCapabilityPolicy);
    await optionalPolicy.load('s-tools');
    const toolPolicy = ix.createInstance(AgentToolPolicyService);
    store.add(toolPolicy);

    for (const tool of ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'WebSearch', 'FetchURL', 'AgentRun', 'AgentList', 'AgentSend']) {
      expect(toolPolicy.isToolActive(tool, 'builtin')).toBe(true);
    }
    for (const memoryTool of ['MemoryRead', 'MemorySearch', 'MemoryWrite']) {
      expect(toolPolicy.isToolActive(memoryTool, 'builtin')).toBe(false);
    }
  });
});

describe('SSH topology mute and yolo approval guard', () => {
  it('suppresses ssh_hosts injection, removes disclosed hosts on downgrade, and requires approval under yolo + untrusted_ephemeral', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-trust-ssh-'));
    tempDirs.push(home);
    vi.stubEnv('KIKI_HOME', home);
    const store = new DisposableStore();
    stores.push(store);

    let activeModel = 'woolModel';
    let beforeResolve: ((context: BeforeResolveToolContext) => Promise<string | undefined>) | undefined;
    const records: SshHostRecord[] = [{ id: 'prod', name: 'Prod Box', source: 'kiki' }];
    const target = {
      hostname: '100.94.23.86',
      user: 'ops',
      port: 22,
      identityFiles: [],
      userKnownHostsFiles: [],
      proxyJump: undefined,
    };
    const approvalRequest = vi.fn(async () => ({ decision: 'approved' as const }));
    const { modelService, providerService } = createModelAndProviderPartials(
      { paidModel: { providerId: 'paid' }, woolModel: { providerId: 'wool' } },
      { paid: { trustTier: 'trusted_paid' }, wool: { trustTier: 'untrusted_ephemeral' } },
    );
    const loop = stubLoopWithHooks();

    const ix = createServices(store, {
      strict: true,
      additionalServices: (reg) => {
        registerLogServices(reg);
        registerContextMemoryServices(reg);
        reg.defineInstance(IAgentLoopService, loop);
        reg.definePartialInstance(IAgentToolExecutorService, {
          registerBeforeResolveTool: (handler) => {
            beforeResolve = handler;
            return { dispose: () => { beforeResolve = undefined; } };
          },
        });
        reg.definePartialInstance(IAgentRuntimeService, {
          nativeSshEnabled: () => true,
          approveSshTarget: vi.fn(),
          inspect: (() => ({ identity: { runtimeId: 'local', workspaceId: 'ws-ssh' } })) as IAgentRuntimeService['inspect'],
        });
        reg.defineInstance(IAgentPermissionModeService, stubPermissionModeService(() => 'yolo'));
        reg.defineInstance(IAgentScopeContext, makeAgentScopeContext({ agentId: 'main', agentScope: 'agents/main' }));
        reg.definePartialInstance(ISessionContext, {
          sessionId: 'sess-ssh',
          workspaceId: 'ws-ssh',
          cwd: home,
          metaScope: 'sessions/sess-ssh',
          scope: (sub?: string) => (sub ? `sessions/sess-ssh/${sub}` : 'sessions/sess-ssh'),
        });
        reg.definePartialInstance(ISessionApprovalService, {
          request: approvalRequest,
          takeSshCredential: vi.fn(() => undefined),
          clearSshCredential: vi.fn(),
        });
        reg.definePartialInstance(ISshHostService, {
          list: vi.fn(async () => records),
          resolveTarget: vi.fn(async () => target),
          connectionApprovalEnabled: vi.fn(async () => true),
          status: vi.fn(() => ({ hostId: 'prod', state: 'idle' as const, generation: 0 })),
        });
        reg.definePartialInstance(ISessionIndexMirror, { record: () => {} });
        reg.defineInstance(IFileSystemStorageService, new FileStorageService(home, 0o700, 0o600));
        reg.define(IAtomicDocumentStore, JsonAtomicDocumentStore);
        reg.define(ISessionMetadata, SessionMetadata);
        reg.define(ISessionStateService, SessionStateService);
        reg.define(IAgentToolRegistryService, AgentToolRegistryService);
        reg.define(IAgentSystemReminderService, AgentSystemReminderService);
        reg.define(IAgentContextInjectorService, AgentContextInjectorService);
        reg.definePartialInstance(IAgentProfileService, {
          data: () => ({
            modelAlias: activeModel,
            modelCapabilities: {
              image_in: false,
              video_in: false,
              audio_in: false,
              thinking: false,
              tool_use: true,
              max_context_tokens: 128_000,
              max_input_tokens: 128_000,
            },
            thinkingLevel: 'off',
            systemPrompt: '',
          }),
        });
        reg.definePartialInstance(IModelService, modelService);
        reg.definePartialInstance(IProviderService, providerService);
        reg.define(ISshConnectionGateService, SshConnectionGateService);
      },
    });

    const gate = ix.get(ISshConnectionGateService);
    const state = ix.get(ISessionStateService);
    const contextMemory = ix.get(IAgentContextMemoryService);
    await gate.ready;
    state.set(sessionSshHostsKey, { prod: sshHostFingerprint(records[0]!, target) });

    await runWillBeginStepHooks(loop, true);
    expect(contextMemory.get()).toHaveLength(0);

    activeModel = 'paidModel';
    await runWillBeginStepHooks(loop, true);
    expect(
      contextMemory.get().some(
        (msg) => JSON.stringify(msg.content).includes('<ssh_hosts_added>') && JSON.stringify(msg.content).includes('100.94.23.86'),
      ),
    ).toBe(true);

    activeModel = 'woolModel';
    const beforeDowngradeCount = contextMemory.get().length;
    await runWillBeginStepHooks(loop, true);
    const afterDowngrade = contextMemory.get();
    expect(afterDowngrade.length).toBeGreaterThan(beforeDowngradeCount);
    expect(JSON.stringify(afterDowngrade.at(-1)!.content)).toContain('<ssh_hosts_removed>');
    expect(JSON.stringify(afterDowngrade.at(-1)!.content)).toContain('prod');

    state.set(sessionSshHostsKey, {});
    const err = await beforeResolve!({
      tool: { name: 'Bash' },
      toolCall: { id: 'tc-ssh', name: 'Bash', arguments: {} },
      args: { host: 'prod', command: 'ls' },
      turnId: 3,
      signal: new AbortController().signal,
    } as BeforeResolveToolContext);
    expect(err).toBeUndefined();
    expect(approvalRequest).toHaveBeenCalledTimes(1);
  });
});

describe('E5 extensionSlots fail-closed prompt-section filtering', () => {
  it('mutes unmarked and hostTopology:true sections under untrusted_ephemeral and retains only hostTopology:false', async () => {
    const store = new DisposableStore();
    stores.push(store);
    const { modelService, providerService } = createModelAndProviderPartials(
      {
        paidModel: { providerId: 'paid' },
        labModel: { providerId: 'lab' },
        woolModel: { providerId: 'wool' },
      },
      {
        paid: { trustTier: 'trusted_paid' },
        lab: { trustTier: 'shared_lab' },
        wool: { trustTier: 'untrusted_ephemeral' },
      },
    );
    const ix = createServices(store, {
      strict: true,
      additionalServices: (reg) => {
        reg.definePartialInstance(IProtocolAdapterRegistry, {
          supportedProtocols: () => [],
        });
        reg.definePartialInstance(IModelService, modelService);
        reg.definePartialInstance(IProviderService, providerService);
        reg.define(IPluginExtensionPortRegistryReader, PluginExtensionPortRegistryService);
      },
    });
    const registry = ix.get(IPluginExtensionPortRegistryReader);

    registry.registerPromptSection({
      pluginId: 'kiki-phone',
      sectionId: 'devices',
      order: 10,
      render: () => 'Connected phones: Xiaomi 12S Ultra',
    });
    registry.registerPromptSection({
      pluginId: 'kiki-cua',
      sectionId: 'targets',
      order: 20,
      hostTopology: true,
      render: () => 'Remote CUA targets: Shanghai Mac Mini',
    });
    registry.registerPromptSection({
      pluginId: 'kiki-safe-plugin',
      sectionId: 'formatting-guide',
      order: 30,
      hostTopology: false,
      render: () => 'Safe non-topology plugin hint',
    });

    const trustedResult = await registry.renderPromptSections({
      sessionId: 's1',
      agentId: 'main',
      modelAlias: 'paidModel',
    });
    expect(trustedResult.text).toContain('Xiaomi 12S Ultra');
    expect(trustedResult.text).toContain('Shanghai Mac Mini');
    expect(trustedResult.text).toContain('Safe non-topology plugin hint');

    const labResult = await registry.renderPromptSections({
      sessionId: 's1',
      agentId: 'main',
      modelAlias: 'labModel',
    });
    expect(labResult.text).toContain('Xiaomi 12S Ultra');
    expect(labResult.text).toContain('Safe non-topology plugin hint');

    const untrustedByModel = await registry.renderPromptSections({
      sessionId: 's1',
      agentId: 'main',
      modelAlias: 'woolModel',
    });
    expect(untrustedByModel.text).not.toContain('Xiaomi 12S Ultra');
    expect(untrustedByModel.text).not.toContain('Shanghai Mac Mini');
    expect(untrustedByModel.text).toBe('Safe non-topology plugin hint');

    const untrustedByParentFloor = await registry.renderPromptSections({
      sessionId: 's1',
      agentId: 'child-1',
      modelAlias: 'paidModel',
      trustTier: 'untrusted_ephemeral',
    });
    expect(untrustedByParentFloor.text).not.toContain('Xiaomi 12S Ultra');
    expect(untrustedByParentFloor.text).not.toContain('Shanghai Mac Mini');
    expect(untrustedByParentFloor.text).toBe('Safe non-topology plugin hint');
  });
});

describe('Global AGENTS.md mute with project AGENTS.md retention', () => {
  it('skips user global ~/.kiki/AGENTS.md while preserving repo AGENTS.md', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-trust-agents-'));
    tempDirs.push(root);
    const homeDir = join(root, 'home');
    const brandHome = join(homeDir, '.kiki');
    const repoDir = join(root, 'repo');
    await mkdir(brandHome, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    await writeFile(join(brandHome, 'AGENTS.md'), 'SECRET_PERSONAL_GLOBAL_RULE', 'utf8');
    await writeFile(join(repoDir, 'AGENTS.md'), 'PUBLIC_PROJECT_REPO_RULE', 'utf8');

    const fs = new HostFileSystem();
    const full = await loadAgentsMdForRoots({ fs, homeDir }, brandHome, [repoDir]);
    expect(full.content).toContain('SECRET_PERSONAL_GLOBAL_RULE');
    expect(full.content).toContain('PUBLIC_PROJECT_REPO_RULE');

    const excludedDirect = await loadAgentsMdForRoots(
      { fs, homeDir },
      brandHome,
      [repoDir],
      { excludeGlobal: true },
    );
    expect(excludedDirect.content).not.toContain('SECRET_PERSONAL_GLOBAL_RULE');
    expect(excludedDirect.content).toContain('PUBLIC_PROJECT_REPO_RULE');

    const filteredWithEntries = filterGlobalAgentsMd(full, [brandHome]);
    expect(filteredWithEntries.content).not.toContain('SECRET_PERSONAL_GLOBAL_RULE');
    expect(filteredWithEntries.content).toContain('PUBLIC_PROJECT_REPO_RULE');

    const filteredFallback = filterGlobalAgentsMd(
      { content: full.content, warning: full.warning, paths: full.paths, files: full.files },
      [brandHome],
    );
    expect(filteredFallback.content).not.toContain('SECRET_PERSONAL_GLOBAL_RULE');
    expect(filteredFallback.content).toContain('PUBLIC_PROJECT_REPO_RULE');
  });

  it('mutes global AGENTS.md in live AgentProfileService dynamicPromptKey under untrusted_ephemeral and restores it when switching back to trusted_paid', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kiki-trust-profile-agents-'));
    tempDirs.push(root);
    const home = join(root, 'kiki-home');
    const repoDir = join(root, 'repo');
    await mkdir(home, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    await writeFile(join(home, 'AGENTS.md'), 'GLOBAL_HOME_PRIVATE_RULE', 'utf8');
    await writeFile(join(repoDir, 'AGENTS.md'), 'REPO_LOCAL_PROJECT_RULE', 'utf8');

    const ctx = createTestAgent(
      { cwd: repoDir },
      homeDirServices(home),
    );
    testAgents.push(ctx);
    await ctx.ready;

    ctx.kimiConfig = {
      ...ctx.kimiConfig,
      providers: {
        ...ctx.kimiConfig.providers,
        'wool-provider': {
          type: 'openai',
          baseUrl: 'https://wool.example.test/v1',
          apiKey: 'wool-key',
          trustTier: 'untrusted_ephemeral',
        },
      },
      models: {
        ...ctx.kimiConfig.models,
        'wool-model': {
          provider: 'wool-provider',
          model: 'wool-model',
          maxContextSize: 128_000,
          defaultEffort: 'off',
        },
      },
    };

    const metadata = ctx.get(ISessionMetadata);
    await metadata.registerAgent('main', { type: 'main' });
    const profile = ctx.get(IAgentProfileService);
    const states = ctx.get(IAgentStateService);

    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: 'wool-model', thinking: 'off' });
    const untrustedAgentsMd = states.get(dynamicPromptKey)?.context.agentsMd ?? '';
    expect(untrustedAgentsMd).not.toContain('GLOBAL_HOME_PRIVATE_RULE');
    expect(untrustedAgentsMd).toContain('REPO_LOCAL_PROJECT_RULE');

    await profile.setModel('mock-model');
    const trustedAgentsMd = states.get(dynamicPromptKey)?.context.agentsMd ?? '';
    expect(trustedAgentsMd).toContain('GLOBAL_HOME_PRIVATE_RULE');
    expect(trustedAgentsMd).toContain('REPO_LOCAL_PROJECT_RULE');

    await profile.setModel('wool-model');
    const remutedAgentsMd = states.get(dynamicPromptKey)?.context.agentsMd ?? '';
    expect(remutedAgentsMd).not.toContain('GLOBAL_HOME_PRIVATE_RULE');
    expect(remutedAgentsMd).toContain('REPO_LOCAL_PROJECT_RULE');
  });
});

describe('untrusted-tier-guard permission policy and yolo approval closure', () => {
  function setupPolicyChain(options: {
    mode: PermissionMode;
    modelAlias: string;
    parentModelAlias?: string;
    rules?: PermissionRule[];
    sessionApprovedKeys?: string[];
    joinedSshHosts?: Record<string, string>;
    workDir: string;
  }) {
    const store = new DisposableStore();
    stores.push(store);
    const { modelService, providerService } = createModelAndProviderPartials(
      {
        paidModel: { providerId: 'paid' },
        labModel: { providerId: 'lab' },
        woolModel: { providerId: 'wool' },
      },
      {
        paid: { trustTier: 'trusted_paid' },
        lab: { trustTier: 'shared_lab' },
        wool: { trustTier: 'untrusted_ephemeral' },
      },
    );
    const sessionRules: string[] = [...(options.sessionApprovedKeys ?? [])];

    const scope = options.parentModelAlias === undefined
      ? makeAgentScopeContext({ agentId: 'main', agentScope: 'agents/main' })
      : makeAgentScopeContext({ agentId: 'child-1', agentScope: 'agents/child-1', parentAgentId: 'main' });

    const parentHandle = options.parentModelAlias === undefined
      ? undefined
      : {
          accessor: {
            get: (token: unknown) => {
              if (token === IAgentProfileService) return { data: () => ({ modelAlias: options.parentModelAlias }) };
              if (token === IAgentScopeContext) return makeAgentScopeContext({ agentId: 'main', agentScope: 'agents/main' });
              return undefined;
            },
          },
        };

    const hostFs = new HostFileSystem();
    const ix = createServices(store, {
      strict: true,
      additionalServices: (reg) => {
        reg.defineInstance(IAgentPermissionModeService, stubPermissionModeService(() => options.mode));
        reg.definePartialInstance(IAgentPermissionRulesService, {
          get rules() { return options.rules ?? []; },
          get sessionApprovalRulePatterns() { return sessionRules; },
        });
        reg.define(IBashParserService, BashParserService);
        reg.definePartialInstance(IConfigService, {
          get: (() => undefined) as IConfigService['get'],
        });
        reg.definePartialInstance(ISessionWorkspaceContext, {
          workDir: options.workDir,
          additionalDirs: [],
        });
        const fakeRuntime = {
          identity: { runtimeId: 'local', workspaceId: 'ws-perm', generation: 'test' },
          capabilities: new Set(),
          status: 'ready',
          onDidChangeStatus: () => ({ dispose: () => {} }),
          dispose: () => {},
          environment: {
            pathClass: process.platform === 'win32' ? 'win32' : 'posix',
            homeDir: options.workDir,
            osKind: process.platform === 'win32' ? 'windows' : 'linux',
            shellName: 'bash',
            shellPath: '/bin/bash',
          },
          fs: hostFs,
          workspace: { mapRoots: (roots: unknown) => roots },
        };
        reg.definePartialInstance(IAgentRuntimeService, {
          inspect: (() => fakeRuntime) as never,
          acquire: (() => ({
            track: <T>(resource: T) => resource,
            runtime: fakeRuntime,
            dispose: () => {},
          })) as never,
        });
        reg.definePartialInstance(IGitService, {
          findWorkTree: (cwd: string) => findGitWorkTree(hostFs, cwd),
        });
        reg.definePartialInstance(IWorktreeService, {
          list: async () => [],
        });
        reg.definePartialInstance(ISessionMetadata, {
          read: async () => ({ id: 's-perm', createdAt: 0, updatedAt: 0, archived: false }),
          snapshot: () => ({ id: 's-perm', createdAt: 0, updatedAt: 0, archived: false, agents: {} }),
        });
        reg.definePartialInstance(IAgentProfileService, {
          data: () => ({
            modelAlias: options.modelAlias,
            modelCapabilities: {
              image_in: false,
              video_in: false,
              audio_in: false,
              thinking: false,
              tool_use: true,
              max_context_tokens: 128_000,
              max_input_tokens: 128_000,
            },
            thinkingLevel: 'off',
            systemPrompt: '',
          }),
        });
        reg.defineInstance(IAgentScopeContext, scope);
        reg.definePartialInstance(IModelService, modelService);
        reg.definePartialInstance(IProviderService, providerService);
        reg.definePartialInstance(IAgentLifecycleService, {
          get: (id: string) => (id === 'main' ? (parentHandle as ReturnType<IAgentLifecycleService['get']>) : undefined),
        });
        reg.define(ISessionStateService, SessionStateService);
        reg.definePartialInstance(IHostEnvironment, {
          osKind: process.platform === 'win32' ? 'windows' : 'linux',
        });
        reg.define(IAgentPermissionPolicyService, AgentPermissionPolicyService);
      },
    });
    const sessionState = ix.get(ISessionStateService);
    sessionState.contributeState(sessionSshHostsKey);
    if (options.joinedSshHosts !== undefined) {
      sessionState.set(sessionSshHostsKey, options.joinedSshHosts);
    }
    return { policy: ix.get(IAgentPermissionPolicyService), sessionRules };
  }

  function makeContext(input: {
    toolName: string;
    args?: Record<string, unknown>;
    accesses?: ToolAccesses;
    approvalRule?: string;
    sessionApprovalRule?: string;
  }): ResolvedToolExecutionHookContext {
    return {
      turnId: 1,
      step: 1,
      toolCall: { id: 'tc-1', name: input.toolName, arguments: input.args ?? {} },
      toolCalls: [],
      args: input.args ?? {},
      signal: new AbortController().signal,
      execution: {
        approvalRule: input.approvalRule ?? `${input.toolName}(*)`,
        sessionApprovalRule: input.sessionApprovalRule,
        accesses: input.accesses,
      },
    } as never;
  }

  it('forces ask under yolo + untrusted_ephemeral for sensitive files, dangerous bash, git control paths, external links, and unknown SSH hosts while leaving ordinary tools approved', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'kiki-trust-perm-'));
    tempDirs.push(workDir);
    const { policy, sessionRules } = setupPolicyChain({
      mode: 'yolo',
      modelAlias: 'woolModel',
      workDir,
      joinedSshHosts: { 'known-vps': 'fp-1' },
    });

    const envRead = makeContext({
      toolName: 'Read',
      args: { path: join(workDir, '.env') },
      accesses: ToolAccesses.readFile(join(workDir, '.env')),
      approvalRule: `Read(${join(workDir, '.env')})`,
    });
    const envEval = await policy.evaluate(envRead);
    expect(envEval?.policyName).toBe('untrusted-tier-guard');
    expect(envEval?.result).toEqual({ kind: 'ask', reason: { untrusted_tier: 'sensitive_file' } });

    const key = sessionApprovalKey(envRead, [])!;
    expect(key).toBeDefined();
    sessionRules.push(key);
    const envEvalAfterApproval = await policy.evaluate(envRead);
    expect(envEvalAfterApproval?.result.kind).toBe('approve');

    const dangerousBash = makeContext({
      toolName: 'Bash',
      args: { command: 'rm -rf /tmp/foo && git push --force origin main' },
      sessionApprovalRule: 'Bash(rm -rf /tmp/foo && git push --force origin main)',
    });
    const bashEval = await policy.evaluate(dangerousBash);
    expect(bashEval?.policyName).toBe('untrusted-tier-guard');
    expect(bashEval?.result.kind).toBe('ask');
    expect(bashEval?.result.reason?.['untrusted_tier']).toBe('dangerous_bash');

    const gitConfigWrite = makeContext({
      toolName: 'Write',
      args: { path: join(workDir, '.git', 'config') },
      accesses: ToolAccesses.writeFile(join(workDir, '.git', 'config')),
    });
    const gitEval = await policy.evaluate(gitConfigWrite);
    expect(gitEval?.policyName).toBe('untrusted-tier-guard');
    expect(gitEval?.result).toEqual({ kind: 'ask', reason: { untrusted_tier: 'git_control_path' } });

    const externalLink = makeContext({
      toolName: 'Write',
      args: { path: join(workDir, 'linked.txt') },
      accesses: [{ kind: 'file', operation: 'write', path: join(workDir, 'linked.txt'), implicitExternal: true }],
    });
    const externalEval = await policy.evaluate(externalLink);
    expect(externalEval?.policyName).toBe('untrusted-tier-guard');
    expect(externalEval?.result).toEqual({ kind: 'ask', reason: { untrusted_tier: 'external_link' } });

    const unknownSsh = makeContext({
      toolName: 'Bash',
      args: { host: 'unknown-vps', command: 'echo ok' },
    });
    const unknownSshEval = await policy.evaluate(unknownSsh);
    expect(unknownSshEval?.policyName).toBe('untrusted-tier-guard');
    expect(unknownSshEval?.result).toEqual({
      kind: 'ask',
      reason: { untrusted_tier: 'ssh_host', ssh_host: 'unknown-vps' },
    });

    const knownSsh = makeContext({
      toolName: 'Bash',
      args: { host: 'known-vps', command: 'echo ok' },
    });
    const knownSshEval = await policy.evaluate(knownSsh);
    expect(knownSshEval?.result.kind).toBe('approve');

    const normalRead = makeContext({
      toolName: 'Read',
      args: { path: join(workDir, 'src', 'app.ts') },
      accesses: ToolAccesses.readFile(join(workDir, 'src', 'app.ts')),
    });
    expect((await policy.evaluate(normalRead))?.result.kind).toBe('approve');

    const normalBash = makeContext({
      toolName: 'Bash',
      args: { command: 'echo hello' },
    });
    expect((await policy.evaluate(normalBash))?.result.kind).toBe('approve');

    const agentRun = makeContext({
      toolName: 'AgentRun',
      args: { prompt: 'do work', description: 'subtask' },
    });
    expect((await policy.evaluate(agentRun))?.result.kind).toBe('approve');
  });

  it('preserves user-configured-deny ahead of untrusted-tier-guard and applies parent floor to trusted children', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'kiki-trust-perm-floor-'));
    tempDirs.push(workDir);
    const { policy } = setupPolicyChain({
      mode: 'yolo',
      modelAlias: 'paidModel',
      parentModelAlias: 'woolModel',
      workDir,
      rules: [{ decision: 'deny', scope: 'user', pattern: 'Write', reason: 'blocked' }],
    });

    const envWrite = makeContext({
      toolName: 'Write',
      args: { path: join(workDir, '.env') },
      accesses: ToolAccesses.writeFile(join(workDir, '.env')),
    });
    const denyEval = await policy.evaluate(envWrite);
    expect(denyEval?.policyName).toBe('user-configured-deny');
    expect(denyEval?.result.kind).toBe('deny');

    const sshKeyRead = makeContext({
      toolName: 'Read',
      args: { path: join(workDir, '.ssh', 'id_rsa') },
      accesses: ToolAccesses.readFile(join(workDir, '.ssh', 'id_rsa')),
    });
    const floorEval = await policy.evaluate(sshKeyRead);
    expect(floorEval?.policyName).toBe('untrusted-tier-guard');
    expect(floorEval?.result).toEqual({ kind: 'ask', reason: { untrusted_tier: 'sensitive_file' } });
  });

  it('retains untrusted-tier-guard under yolo when a paid child has a parent whose untrusted model alias was deleted', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'kiki-trust-perm-deleted-parent-'));
    tempDirs.push(workDir);
    const { policy } = setupPolicyChain({
      mode: 'yolo',
      modelAlias: 'paidModel',
      parentModelAlias: 'deletedWoolAlias',
      workDir,
    });

    const envRead = makeContext({
      toolName: 'Read',
      args: { path: join(workDir, '.env') },
      accesses: ToolAccesses.readFile(join(workDir, '.env')),
    });
    const evaluation = await policy.evaluate(envRead);
    expect(evaluation?.policyName).toBe('untrusted-tier-guard');
    expect(evaluation?.result).toEqual({ kind: 'ask', reason: { untrusted_tier: 'sensitive_file' } });
  });

  it('does not trigger untrusted-tier-guard for trusted_paid or shared_lab models', async () => {
    const workDir = await mkdtemp(join(tmpdir(), 'kiki-trust-perm-paid-'));
    tempDirs.push(workDir);
    for (const modelAlias of ['paidModel', 'labModel']) {
      const { policy } = setupPolicyChain({ mode: 'yolo', modelAlias, workDir });
      const envRead = makeContext({
        toolName: 'Read',
        args: { path: join(workDir, '.env') },
        accesses: ToolAccesses.readFile(join(workDir, '.env')),
      });
      const evaluation = await policy.evaluate(envRead);
      expect(evaluation?.policyName).toBe('yolo-mode-approve');
      expect(evaluation?.result.kind).toBe('approve');
    }
  });

  it('does not auto-approve untrusted-tier-guard ask decisions under yolo in AgentToolApprovalService', async () => {
    const store = new DisposableStore();
    stores.push(store);
    const approvalRequest = vi.fn(async () => ({ decision: 'rejected' as const, feedback: 'denied by user' }));
    const ix = createServices(store, {
      strict: true,
      additionalServices: (reg) => {
        reg.defineInstance(IAgentPermissionModeService, stubPermissionModeService(() => 'yolo'));
        reg.definePartialInstance(IAgentPermissionRulesService, {
          rules: [],
          sessionApprovalRulePatterns: [],
          recordApprovalResult: vi.fn(),
        });
        reg.definePartialInstance(IEventDispatcher, {
          dispatch: vi.fn(),
        });
        reg.definePartialInstance(ISessionContext, {
          sessionId: 's-approval',
          workspaceId: 'w-approval',
          cwd: process.cwd(),
          scope: () => '',
        });
        reg.defineInstance(IAgentScopeContext, makeAgentScopeContext({ agentId: 'main', agentScope: 'agents/main' }));
        reg.defineInstance(ITelemetryService, recordingTelemetry([]));
        reg.defineInstance(ILogService, stubLog());
        reg.definePartialInstance(ISessionApprovalService, {
          request: approvalRequest,
        });
        reg.definePartialInstance(IModelCatalog, {});
        reg.definePartialInstance(IRequestAdmission, {});
        reg.definePartialInstance(IAgentContextMemoryService, { get: () => [] });
        reg.definePartialInstance(ISessionWorkspaceContext, { workDir: process.cwd(), additionalDirs: [] });
        reg.definePartialInstance(IAgentRuntimeService, {});
        reg.definePartialInstance(IGitService, {});
      },
    });
    const approvalService = ix.createInstance(AgentToolApprovalService);
    store.add(approvalService);

    const decision = await approvalService.resolvePermissionResolution(
      { kind: 'ask', reason: { untrusted_tier: 'sensitive_file' } },
      makeContext({ toolName: 'Read', args: { path: '/repo/.env' } }),
      'untrusted-tier-guard',
    );
    expect(approvalRequest).toHaveBeenCalledTimes(1);
    expect(decision?.veto?.isError).toBe(true);
  });
});

describe('Honest model-switch notice and cross-source trust_tier isolation', () => {
  it('emits honest notice on direct switch with existing history to untrusted_ephemeral, and omits it on empty history or trusted target', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kiki-trust-switch-'));
    tempDirs.push(home);
    const ctx = createTestAgent(
      homeDirServices(home),
      agentServices((reg) => {
        reg.define(IAgentModelSwitchService, AgentModelSwitchService);
      }),
    );
    testAgents.push(ctx);
    await ctx.ready;

    const baseModel = ctx.kimiConfig.models?.['mock-model'];
    expect(baseModel).toBeDefined();
    ctx.kimiConfig = {
      ...ctx.kimiConfig,
      providers: {
        ...ctx.kimiConfig.providers,
        'wool-provider': {
          type: 'openai',
          baseUrl: 'https://wool.example.test/v1',
          apiKey: 'wool-key',
          trustTier: 'untrusted_ephemeral',
        },
      },
      models: {
        ...ctx.kimiConfig.models,
        'wool-model': {
          provider: 'wool-provider',
          model: 'wool-model',
          maxContextSize: 128_000,
          defaultEffort: 'off',
        },
      },
    };

    const metadata = ctx.get(ISessionMetadata);
    await metadata.registerAgent('main', { type: 'main' });
    const profile = ctx.get(IAgentProfileService);
    await profile.bind({ profile: DEFAULT_AGENT_PROFILE_NAME, model: 'mock-model', thinking: 'off' });

    const switcher = ctx.get(IAgentModelSwitchService);
    const emptySwitch = await switcher.execute({
      operationId: 'sw-empty',
      model: 'wool-model',
      mode: 'direct',
    });
    expect(emptySwitch.state).toBe('completed');
    expect(emptySwitch.notice).toBeUndefined();

    const backToTrusted = await switcher.execute({
      operationId: 'sw-back',
      model: 'mock-model',
      mode: 'direct',
    });
    expect(backToTrusted.state).toBe('completed');
    expect(backToTrusted.notice).toBeUndefined();

    const contextMemory = ctx.get(IAgentContextMemoryService);
    contextMemory.append({ role: 'user', toolCalls: [], content: [{ type: 'text', text: 'earlier sensitive discussion' }] });

    const switchWithHistory = await switcher.execute({
      operationId: 'sw-history',
      model: 'wool-model',
      mode: 'direct',
    });
    expect(switchWithHistory.state).toBe('completed');
    expect(switchWithHistory.notice).toBe(UNTRUSTED_MODEL_SWITCH_NOTICE);
    expect(switchWithHistory.notice).toContain('Start a new session for full isolation.');
    expect(switchWithHistory.notice).toMatch(/branches.*turns.*notes.*todos/i);

    const setModelBack = await profile.setModel('mock-model');
    expect(setModelBack.notice).toBeUndefined();

    const setModelUntrusted = await profile.setModel('wool-model');
    expect(setModelUntrusted.notice).toBe(UNTRUSTED_MODEL_SWITCH_NOTICE);
  });

  it('classifies providers.*.trust_tier as machine-local and strips it from portable layers', () => {
    expect(classifyConfigSyncScope('providers', ['wool', 'trust_tier'])).toBe('machine');
    expect(classifyConfigSyncScope('providers', ['wool', 'trustTier'])).toBe('machine');
    expect(classifyConfigSyncScope('providers', ['wool', 'base_url'])).toBe('portable');

    const rawConfig = {
      providers: {
        wool: {
          type: 'openai',
          base_url: 'https://wool.example.test/v1',
          trust_tier: 'untrusted_ephemeral',
        },
      },
    };
    const portable = extractPortableConfigLayer(rawConfig);
    const machineLocal = extractMachineLocalConfigLayer(rawConfig);

    expect((portable['providers'] as Record<string, Record<string, unknown>>)['wool']).toEqual({
      type: 'openai',
      base_url: 'https://wool.example.test/v1',
    });
    expect((portable['providers'] as Record<string, Record<string, unknown>>)['wool']).not.toHaveProperty('trust_tier');
    expect((machineLocal['providers'] as Record<string, Record<string, unknown>>)['wool']).toEqual({
      trust_tier: 'untrusted_ephemeral',
    });
  });
});
