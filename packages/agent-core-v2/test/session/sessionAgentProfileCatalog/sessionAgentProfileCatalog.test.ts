import { describe, expect, it } from 'vitest';
import { parseAgentFileText } from '@kiki/agent-profiles/agentFile';
import { profilesFromDiscovery } from '@kiki/agent-profiles/agentProfileFromFile';

import { Emitter } from '#/_base/event';
import { createDecorator } from '#/_base/di/instantiation';
import { SyncDescriptor } from '#/_base/di/descriptors';
import { InstantiationService } from '#/_base/di/instantiationService';
import type { IDisposable } from '#/_base/di/lifecycle';
import { Service } from '#/_base/di/service';
import { ServiceCollection } from '#/_base/di/serviceCollection';
import {
  DEFAULT_AGENT_PROFILE_NAME,
  normalizeAgentProfile,
  type AgentProfile,
} from '#/app/agentProfileCatalog/agentProfileCatalog';
import { BUILTIN_AGENT_PROFILE_SOURCE_ID } from '#/app/agentProfileCatalog/builtinAgentProfileLoader';
import { resolveSubagentDispatch } from '#/app/agentProfileCatalog/subagentDispatch';
import { AgentProfileRegistryService } from '#/app/agentProfileCatalog/agentProfileRegistryService';
import { IConfigService } from '#/app/config/config';
import { IFlagService } from '#/app/flag/flag';
import { IAgentExecutorRegistry, type AgentExecutorDescriptor } from '#/app/agentExecutor/agentExecutor';
import { IAgentProfileRegistry } from '#/app/agentProfileCatalog/agentProfileRegistry';
import { ILogService } from '#/_base/log/log';
import { ISessionAgentProfileCatalogSeed } from '#/session/sessionAgentProfileCatalog/agentProfileCatalogSeed';
import { ISessionAgentProfileCatalog } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalog';
import { SessionAgentProfileCatalogService } from '#/session/sessionAgentProfileCatalog/sessionAgentProfileCatalogService';
import { DISABLED_NAMED_PROFILES_SECTION } from '#/workspace/workspaceAgentProfileLoader/configSection';
import {
  AGENT_PROFILE_SOURCE_PRIORITY,
  AgentProfileContribution,
  type AgentProfileContributionRecord,
} from '#/app/agentProfileCatalog/agentProfileContribution';

import { stubLog } from '../../_base/log/stubs';

const WORKSPACE_KEY = 'wd_a';
const executors = { list: () => [] } as unknown as IAgentExecutorRegistry;

function deferred(): { readonly promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((onResolve) => {
    resolve = onResolve;
  });
  return { promise, resolve };
}

interface IContributor {
  readonly record: AgentProfileContributionRecord;
}
const IContributor = createDecorator<IContributor>('test-session-profile-contributor');

class Contributor extends Service implements IContributor {
  declare readonly _serviceBrand: undefined;

  constructor(readonly record: AgentProfileContributionRecord) {
    super();
    this.provide(AgentProfileContribution, record);
  }
}

function profile(name: string, options?: { readonly override?: boolean }): AgentProfile {
  return normalizeAgentProfile({
    name,
    override: options?.override,
    systemPrompt: () => `prompt:${name}`,
  });
}

function configStub(
  initialDisabledNamed: readonly string[] = [],
): {
  readonly service: IConfigService;
  setDisabledNamed(names: readonly string[]): void;
} {
  let disabledNamed = [...initialDisabledNamed];
  const sectionChanges = new Emitter<{ readonly domain: string }>();
  return {
    service: {
      _serviceBrand: undefined,
      ready: Promise.resolve(),
      onDidChangeConfiguration: () => ({ dispose: () => {} }),
      onDidSectionChange: sectionChanges.event,
      get: (domain: string) => {
        if (domain === DISABLED_NAMED_PROFILES_SECTION) return [...disabledNamed];
        return undefined;
      },
      inspect: () => ({
        value: undefined,
        defaultValue: undefined,
        userValue: undefined,
        memoryValue: undefined,
      }),
      getAll: () => ({}),
      set: async () => {},
      replace: async () => {},
      reload: async () => {},
      diagnostics: () => [],
    } as unknown as IConfigService,
    setDisabledNamed: (names) => {
      disabledNamed = [...names];
      sectionChanges.fire({ domain: DISABLED_NAMED_PROFILES_SECTION });
    },
  };
}

function makeCatalog(
  workspaceKey: string = WORKSPACE_KEY,
  disabledNamed: readonly string[] = [],
  initialRecords: readonly AgentProfileContributionRecord[] = [],
  descriptors: readonly AgentExecutorDescriptor[] = [],
  sourceReady?: Promise<void>,
) {
  const container = new InstantiationService(new ServiceCollection(), true);
  const registry = container.createInstance(AgentProfileRegistryService);
  if (sourceReady) registry.registerSourceReadiness('user', workspaceKey, sourceReady);
  const install = (record: AgentProfileContributionRecord): IDisposable => {
    const child = container.createChild(new ServiceCollection()) as InstantiationService;
    child.provide(IContributor, new SyncDescriptor(Contributor, [record] as never));
    child.invokeFunction((accessor) => accessor.get(IContributor));
    return child;
  };
  for (const record of initialRecords) install(record);
  const config = configStub(disabledNamed);
  const warnings: string[] = [];
  const log = stubLog();
  log.warn = (message: string) => warnings.push(message);
  container.provide(IAgentProfileRegistry, registry);
  container.provide(ISessionAgentProfileCatalogSeed, { _serviceBrand: undefined, workspaceKey });
  container.provide(IConfigService, config.service);
  container.provide(ILogService, log);
  container.provide(IFlagService, { enabled: () => false } as unknown as IFlagService);
  container.provide(IAgentExecutorRegistry, { list: () => descriptors } as unknown as IAgentExecutorRegistry);
  container.provide(ISessionAgentProfileCatalog, new SyncDescriptor(SessionAgentProfileCatalogService));
  const catalog = container.invokeFunction(accessor => accessor.get(ISessionAgentProfileCatalog)) as SessionAgentProfileCatalogService;
  const contribute = (
    sourceId: string,
    profiles: readonly AgentProfile[],
    options?: { readonly priority?: number; readonly workspaceKey?: string },
  ): IDisposable => install({
    sourceId,
    priority: options?.priority,
    workspaceKey: options?.workspaceKey,
    contribution: { profiles },
  });
  return { container, registry, catalog, config, warnings, contribute };
}

describe('SessionAgentProfileCatalogService (registry projection)', () => {
  it('projects stable native targets for all four engines into the effective snapshot', async () => {
    const ids = ['codex-app-server', 'claude-acp', 'agy-cli', 'grok-acp'];
    const descriptors = ids.map(id => ({ id, protocol: 'acp' as const, args: [], revision: 'test' }));
    const stack = makeCatalog(WORKSPACE_KEY, [], [], descriptors);
    try {
      await stack.catalog.ready;
      for (const id of ids) {
        const target = stack.catalog.get(`engine:${id}`)!;
        expect(target).toMatchObject({ name: `engine:${id}`, executor: id, configuration: 'native' });
        expect(target.systemPrompt({})).toBe('');
        expect(stack.catalog.snapshot().publicProfiles.get(target.name)).toBe(target);
      }
      expect(stack.registry.entries()).toEqual([]);
    } finally { await stack.container.dispose(); }
  });

  it.each([false, true])('keeps a disabled engine target absent with registered collision %s', async collision => {
    const name = 'engine:claude-acp';
    const records = collision ? [{ sourceId: 'user', contribution: { profiles: [profile(name)] } }] : [];
    const descriptors = ['claude-acp', 'grok-acp'].map(id => ({ id, protocol: 'acp' as const, args: [], revision: 'test' }));
    const stack = makeCatalog(WORKSPACE_KEY, [name], records, descriptors);
    try {
      await stack.catalog.ready;
      expect(stack.catalog.get(name)).toBeUndefined();
      expect(stack.catalog.list().some(item => item.name === name)).toBe(false);
      expect(stack.catalog.snapshot().resolvableProfiles!.has(name)).toBe(false);
      expect(() => stack.catalog.resolveSelection({ profile: name })).toThrow();
      expect(stack.catalog.get('engine:grok-acp')).toMatchObject({ executor: 'grok-acp' });
    } finally { await stack.container.dispose(); }
  });

  it('preserves a registered profile whose name collides with a native target', async () => {
    const registered = profile('engine:claude-acp');
    const stack = makeCatalog(WORKSPACE_KEY, [], [{ sourceId: 'user', contribution: { profiles: [registered] } }],
      [{ id: 'claude-acp', protocol: 'acp', args: [], revision: 'test' }]);
    try {
      await stack.catalog.ready;
      expect(stack.catalog.get(registered.name)?.configuration).toBeUndefined();
      expect(stack.catalog.get(registered.name)?.systemPrompt({})).toBe(`prompt:${registered.name}`);
      expect(stack.warnings).toContainEqual(expect.stringContaining('keeping the registered definition'));
    } finally { await stack.container.dispose(); }
  });
  it('waits for all five loader sources before completing the cold catalog projection', async () => {
    const container = new InstantiationService(new ServiceCollection(), true);
    const registry = container.createInstance(AgentProfileRegistryService);
    const user = deferred();
    const readiness = [
      registry.registerSourceReadiness('user', WORKSPACE_KEY, user.promise),
      registry.registerSourceReadiness('plugin', WORKSPACE_KEY, Promise.resolve()),
      registry.registerSourceReadiness('explicit', WORKSPACE_KEY, Promise.resolve()),
      registry.registerSourceReadiness('extra', WORKSPACE_KEY, Promise.resolve()),
      registry.registerSourceReadiness('workspace', WORKSPACE_KEY, Promise.resolve()),
    ];
    const config = configStub();
    const catalog = new SessionAgentProfileCatalogService(
      registry,
      { _serviceBrand: undefined, workspaceKey: WORKSPACE_KEY },
      config.service,
      stubLog(),
      { enabled: () => false } as unknown as IFlagService, executors,
    );
    const userProfile = profile('user-profile');
    const registration = registry.register({
      sourceId: 'user',
      priority: AGENT_PROFILE_SOURCE_PRIORITY.user,
      workspaceKey: WORKSPACE_KEY,
      contribution: { profiles: [userProfile] },
    });

    await Promise.resolve();
    expect(catalog.complete).toBe(false);
    expect(catalog.get('user-profile')).toBeUndefined();
    user.resolve();
    await catalog.ready;

    expect(catalog.complete).toBe(true);
    expect(catalog.get('user-profile')).toBe(userProfile);
    await registration.dispose();
    for (const handle of readiness) await handle.dispose();
    await catalog.dispose();
    await container.dispose();
  });

  it('completes after one loader fails and keeps profiles from the other sources', async () => {
    const container = new InstantiationService(new ServiceCollection(), true);
    const registry = container.createInstance(AgentProfileRegistryService);
    const workspace = deferred();
    const readiness = [
      registry.registerSourceReadiness('user', WORKSPACE_KEY, Promise.reject(new Error('user failed'))),
      registry.registerSourceReadiness('plugin', WORKSPACE_KEY, Promise.resolve()),
      registry.registerSourceReadiness('explicit', WORKSPACE_KEY, Promise.resolve()),
      registry.registerSourceReadiness('extra', WORKSPACE_KEY, Promise.resolve()),
      registry.registerSourceReadiness('workspace', WORKSPACE_KEY, workspace.promise),
    ];
    const config = configStub();
    const catalog = new SessionAgentProfileCatalogService(
      registry,
      { _serviceBrand: undefined, workspaceKey: WORKSPACE_KEY },
      config.service,
      stubLog(),
      { enabled: () => false } as unknown as IFlagService, executors,
    );
    const workspaceProfile = profile('workspace-profile');
    const registration = registry.register({
      sourceId: 'workspace',
      priority: AGENT_PROFILE_SOURCE_PRIORITY.workspace,
      workspaceKey: WORKSPACE_KEY,
      contribution: { profiles: [workspaceProfile] },
    });

    workspace.resolve();
    await expect(catalog.ready).resolves.toBeUndefined();
    expect(catalog.complete).toBe(true);
    expect(catalog.get('workspace-profile')).toBe(workspaceProfile);
    await registration.dispose();
    for (const handle of readiness) await handle.dispose();
    await catalog.dispose();
    await container.dispose();
  });

  it('preserves the original refresh failure as the cause of a rejected policy refresh', async () => {
    const { container, registry, catalog, contribute } = makeCatalog();
    const cause = new Error('source unavailable');
    const readiness = registry.registerSourceReadiness('user', WORKSPACE_KEY, Promise.resolve(), async () => { throw cause; });
    const registration = contribute('user', [profile('refreshable')], { workspaceKey: WORKSPACE_KEY });
    try {
      await catalog.ready;
      const failure = catalog.refreshSource(catalog.get('refreshable')!);
      await expect(failure).rejects.toMatchObject({ code: 'request.invalid' });
      await expect(failure).rejects.toHaveProperty('cause', cause);
    } finally {
      await registration.dispose();
      await readiness.dispose();
      await container.dispose();
    }
  });

  it('recovers live reprojections after the first source-ready projection fails', async () => {
    const user = deferred();
    const { container, registry, catalog, warnings } = makeCatalog(WORKSPACE_KEY, [], [], [], user.promise);
    const broken = profile('broken');
    Object.defineProperty(broken, 'name', {
      get: () => {
        throw new Error('broken profile getter');
      },
    });
    const brokenRegistration = registry.register({
      sourceId: 'user',
      priority: AGENT_PROFILE_SOURCE_PRIORITY.user,
      workspaceKey: WORKSPACE_KEY,
      contribution: { profiles: [broken] },
    });

    user.resolve();
    await catalog.ready;
    expect(catalog.complete).toBe(false);
    expect(warnings).toContainEqual(expect.stringContaining('keeping the last good catalog'));

    const recovered = profile('recovered');
    const seen: string[] = [];
    const subscription = catalog.onDidChange((sourceId) => seen.push(sourceId));
    const registration = registry.register({
      sourceId: 'user',
      priority: AGENT_PROFILE_SOURCE_PRIORITY.user,
      workspaceKey: WORKSPACE_KEY,
      contribution: { profiles: [recovered] },
    });

    expect(catalog.complete).toBe(true);
    expect(catalog.get('recovered')).toBe(recovered);
    expect(seen).toEqual(['user']);
    subscription.dispose();
    await brokenRegistration.dispose();
    await registration.dispose();
    await container.dispose();
  });

  it('projects global entries and own-workspace entries, filtering other workspace keys', async () => {
    const { container, catalog, contribute } = makeCatalog();
    const globalProfile = profile('global-p');
    const ownProfile = profile('own-ws-p');
    contribute('user', [globalProfile]);
    contribute('workspace', [ownProfile], { workspaceKey: 'wd_a' });
    contribute('workspace', [profile('other-ws-p')], { workspaceKey: 'wd_b' });

    expect(catalog.get('global-p')).toBe(globalProfile);
    expect(catalog.get('own-ws-p')).toBe(ownProfile);
    expect(catalog.get('other-ws-p')).toBeUndefined();
    await catalog.dispose();
    await container.dispose();
  });

  it('excludes same-name profiles of other workspace keys from the merge entirely', async () => {
    const { container, catalog, contribute } = makeCatalog();
    const userProfile = profile('shared');
    const ownProfile = profile('shared');
    contribute('user', [userProfile], {
      priority: AGENT_PROFILE_SOURCE_PRIORITY.user,
    });
    contribute('workspace', [profile('shared')], {
      priority: AGENT_PROFILE_SOURCE_PRIORITY.explicit,
      workspaceKey: 'wd_b',
    });
    contribute('workspace', [ownProfile], {
      priority: AGENT_PROFILE_SOURCE_PRIORITY.workspace,
      workspaceKey: 'wd_a',
    });

    expect(catalog.get('shared')).toBe(ownProfile);
    expect(catalog.inspect('shared')).toEqual({
      name: 'shared',
      profile: ownProfile,
      sourceId: 'workspace',
      priority: AGENT_PROFILE_SOURCE_PRIORITY.workspace,
      suppressed: [
        { sourceId: 'user', priority: AGENT_PROFILE_SOURCE_PRIORITY.user, reason: 'priority' },
      ],
    });
    await catalog.dispose();
    await container.dispose();
  });

  it('lets the higher-priority source win a name collision and reports the suppressed candidate', async () => {
    const { container, catalog, contribute } = makeCatalog();
    const lowProfile = profile('x');
    const highProfile = profile('x');
    contribute('user', [lowProfile], {
      priority: AGENT_PROFILE_SOURCE_PRIORITY.user,
    });
    contribute('workspace', [highProfile], {
      priority: AGENT_PROFILE_SOURCE_PRIORITY.workspace,
      workspaceKey: 'wd_a',
    });

    expect(catalog.get('x')).toBe(highProfile);
    expect(catalog.inspect('x')).toEqual({
      name: 'x',
      profile: highProfile,
      sourceId: 'workspace',
      priority: AGENT_PROFILE_SOURCE_PRIORITY.workspace,
      suppressed: [
        { sourceId: 'user', priority: AGENT_PROFILE_SOURCE_PRIORITY.user, reason: 'priority' },
      ],
    });
    await catalog.dispose();
    await container.dispose();
  });

  it('logs the same duplicate profile warning once across catalog projections', async () => {
    const container = new InstantiationService(new ServiceCollection(), true);
    const registry = container.createInstance(AgentProfileRegistryService);
    const config = configStub();
    const warnings: string[] = [];
    const log = stubLog();
    log.warn = (message: string) => warnings.push(message);
    const low = normalizeAgentProfile({
      name: 'duplicate',
      sourcePath: '/agents/duplicate.md',
      systemPrompt: () => 'low',
    });
    const high = normalizeAgentProfile({
      name: 'duplicate',
      sourcePath: '/agents/based_on_model/duplicate.md',
      systemPrompt: () => 'high',
    });
    const registration = registry.register({
      sourceId: 'user',
      priority: AGENT_PROFILE_SOURCE_PRIORITY.user,
      workspaceKey: WORKSPACE_KEY,
      contribution: { profiles: [low, high] },
    });
    const catalogs = [0, 1].map(() => new SessionAgentProfileCatalogService(
      registry,
      { _serviceBrand: undefined, workspaceKey: WORKSPACE_KEY },
      config.service,
      log,
      { enabled: () => false } as unknown as IFlagService, executors,
    ));
    await Promise.all(catalogs.map((catalog) => catalog.ready));
    await Promise.all(catalogs.map((catalog) => catalog.reload()));

    expect(warnings.filter((message) => message.startsWith('Duplicate agent profile '))).toHaveLength(1);
    for (const catalog of catalogs) await catalog.dispose();
    await registration.dispose();
    await container.dispose();
  });

  it('lets a same-name file profile win the default agent name by source priority', async () => {
    const { container, catalog, contribute } = makeCatalog();
    const builtinProfile = profile(DEFAULT_AGENT_PROFILE_NAME);
    const fileProfile = profile(DEFAULT_AGENT_PROFILE_NAME);
    contribute(BUILTIN_AGENT_PROFILE_SOURCE_ID, [builtinProfile], {
      priority: AGENT_PROFILE_SOURCE_PRIORITY.builtin,
    });
    contribute('workspace', [fileProfile], {
      priority: AGENT_PROFILE_SOURCE_PRIORITY.workspace,
      workspaceKey: 'wd_a',
    });

    expect(catalog.get(DEFAULT_AGENT_PROFILE_NAME)).toMatchObject(fileProfile);
    expect(catalog.inspect(DEFAULT_AGENT_PROFILE_NAME)).toEqual({
      name: DEFAULT_AGENT_PROFILE_NAME,
      profile: expect.objectContaining({ name: fileProfile.name }),
      sourceId: 'workspace',
      priority: AGENT_PROFILE_SOURCE_PRIORITY.workspace,
      suppressed: [
        {
          sourceId: BUILTIN_AGENT_PROFILE_SOURCE_ID,
          priority: AGENT_PROFILE_SOURCE_PRIORITY.builtin,
          reason: 'priority',
        },
      ],
    });
    await catalog.dispose();
    await container.dispose();
  });

  it('keeps the builtin bind candidate when the first projection contains invalid inherit', async () => {
    const builtinProfile = profile(DEFAULT_AGENT_PROFILE_NAME);
    const inherited = normalizeAgentProfile({
      name: 'writer',
      systemPromptMode: 'inherit',
      promptOverrides: { fields: { 'system.language': 'upper' } },
      systemPrompt: () => 'UNRESOLVED',
    });
    const { container, catalog, warnings } = makeCatalog(WORKSPACE_KEY, [], [
      {
        sourceId: BUILTIN_AGENT_PROFILE_SOURCE_ID,
        priority: AGENT_PROFILE_SOURCE_PRIORITY.builtin,
        contribution: { profiles: [builtinProfile] },
      },
      {
        sourceId: 'workspace',
        priority: AGENT_PROFILE_SOURCE_PRIORITY.workspace,
        workspaceKey: WORKSPACE_KEY,
        contribution: { profiles: [inherited] },
      },
    ]);

    expect(catalog.getDefault()).toMatchObject(builtinProfile);
    expect(catalog.resolveSelection({ profile: DEFAULT_AGENT_PROFILE_NAME }).profile).toMatchObject(builtinProfile);
    expect(catalog.get('writer')).toBeUndefined();
    expect(warnings).toContainEqual(expect.stringMatching(/writer.*no lower-priority base profile/));
    await catalog.dispose();
    await container.dispose();
  });

  it('reports a matching invalid profile file when selection fails', async () => {
    const { container, catalog } = makeCatalog(WORKSPACE_KEY, [], [{
      sourceId: 'workspace', priority: AGENT_PROFILE_SOURCE_PRIORITY.workspace,
      workspaceKey: WORKSPACE_KEY,
      contribution: {
        profiles: [],
        skipped: [
          { path: '/project/agents/contestant_deepseek.md', reason: 'Missing required frontmatter field "description"' },
          { path: '/project/agents/unrelated.md', reason: 'Unreadable file' },
        ],
      },
    }]);
    expect(() => catalog.resolveSelection({ profile: 'contestant-deepseek' })).toThrow(
      '/project/agents/contestant_deepseek.md was skipped: Missing required frontmatter field "description"',
    );
    expect(() => catalog.resolveSelection({ profile: 'other' })).not.toThrow(/unrelated\.md/);
    await catalog.dispose();
    await container.dispose();
  });

  it.each(['agent', 'reviewer'])('does not replace an unavailable explicit external %s with a lower-priority native profile', async (name) => {
    const definition = parseAgentFileText({ path: '/user/agents/runner.md', source: 'user',
      text: `---\nname: ${name}\ndescription: External runner\nexecutor: missing-acp\nmodel_alias: vendor-model\n---\nExternal body` });
    const rejected = profilesFromDiscovery({ agents: [definition], routes: [], skipped: [], scannedRoots: [],
      sourceDefinitions: new Map(), scopedBindings: new Map(), dependencyIndex: new Map(), diagnostics: [] },
      () => ({ text: '', environment: { cwd: '/work', date: { disclosed: false } } }), undefined,
      { allowExternal: true, validateExecutor: () => ({ ok: false, diagnostic: 'External executor missing-acp is unavailable' }) });
    const { container, catalog } = makeCatalog(WORKSPACE_KEY, [], [
      { sourceId: BUILTIN_AGENT_PROFILE_SOURCE_ID, priority: AGENT_PROFILE_SOURCE_PRIORITY.builtin,
        contribution: { profiles: [profile(name)] } },
      { sourceId: 'user', priority: AGENT_PROFILE_SOURCE_PRIORITY.user, contribution: rejected },
    ]);
    try {
      await catalog.ready;
      expect(catalog.get(name)).toBeUndefined();
      expect(() => catalog.resolveSelection({ profile: name })).toThrow(/missing-acp.*unavailable/);
      if (name === DEFAULT_AGENT_PROFILE_NAME) expect(() => catalog.getDefault()).toThrow(/missing-acp.*unavailable/);
      expect(catalog.snapshot().resolvableProfiles?.has(name)).toBe(false);
    } finally {
      await catalog.dispose();
      await container.dispose();
    }
  });

  it('lets a higher-priority file profile replace a same-name low-priority candidate', async () => {
    const { container, catalog, contribute } = makeCatalog();
    const builtinProfile = profile(DEFAULT_AGENT_PROFILE_NAME);
    const overrideProfile = profile(DEFAULT_AGENT_PROFILE_NAME, { override: true });
    contribute(BUILTIN_AGENT_PROFILE_SOURCE_ID, [builtinProfile]);
    contribute('workspace', [overrideProfile], {
      priority: AGENT_PROFILE_SOURCE_PRIORITY.workspace,
      workspaceKey: 'wd_a',
    });

    expect(catalog.get(DEFAULT_AGENT_PROFILE_NAME)).toMatchObject(overrideProfile);
    expect(catalog.inspect(DEFAULT_AGENT_PROFILE_NAME)).toEqual({
      name: DEFAULT_AGENT_PROFILE_NAME,
      profile: expect.objectContaining({ name: overrideProfile.name }),
      sourceId: 'workspace',
      priority: AGENT_PROFILE_SOURCE_PRIORITY.workspace,
      suppressed: [
        {
          sourceId: BUILTIN_AGENT_PROFILE_SOURCE_ID,
          priority: 0,
          reason: 'priority',
        },
      ],
    });
    await catalog.dispose();
    await container.dispose();
  });

  it('filters named profiles, rejects their dispatch selection, and hot-reprojects config changes', async () => {
    const { container, catalog, config, contribute } = makeCatalog(
      WORKSPACE_KEY,
      ['reviewer'],
    );
    const defaultProfile = profile(DEFAULT_AGENT_PROFILE_NAME);
    const namedDefaultProfile = profile(DEFAULT_AGENT_PROFILE_NAME, { override: true });
    const reviewerProfile = profile('reviewer');
    const coderProfile = profile('coder');
    contribute(BUILTIN_AGENT_PROFILE_SOURCE_ID, [defaultProfile], {
      priority: AGENT_PROFILE_SOURCE_PRIORITY.builtin,
    });
    contribute('user', [namedDefaultProfile, reviewerProfile, coderProfile], {
      priority: AGENT_PROFILE_SOURCE_PRIORITY.user,
      workspaceKey: WORKSPACE_KEY,
    });

    expect(catalog.getDefault()).toMatchObject(namedDefaultProfile);
    expect(catalog.get(DEFAULT_AGENT_PROFILE_NAME)).toMatchObject(namedDefaultProfile);
    expect(catalog.get('reviewer')).toBeUndefined();
    expect(catalog.get('coder')).toMatchObject(coderProfile);
    expect(() => catalog.resolveSelection({ profile: 'reviewer' })).toThrow(
      'Unknown agent profile: "reviewer"',
    );

    const seen: string[] = [];
    const subscription = catalog.onDidChange((sourceId) => seen.push(sourceId));
    config.setDisabledNamed(['coder']);

    expect(catalog.getDefault()).toMatchObject(namedDefaultProfile);
    expect(catalog.get('reviewer')).toMatchObject(reviewerProfile);
    expect(catalog.get('coder')).toBeUndefined();
    expect(() => catalog.resolveSelection({ profile: 'coder' })).toThrow(
      'Unknown agent profile: "coder"',
    );
    expect(seen).toEqual(['catalog']);
    subscription.dispose();
    await catalog.dispose();
    await container.dispose();
  });

  it('keeps a disabled default profile only on the main-agent binding surface', async () => {
    const { container, catalog, warnings, contribute } = makeCatalog(
      WORKSPACE_KEY,
      [DEFAULT_AGENT_PROFILE_NAME],
    );
    const defaultProfile = profile(DEFAULT_AGENT_PROFILE_NAME);
    const coderProfile = profile('coder');
    contribute(BUILTIN_AGENT_PROFILE_SOURCE_ID, [defaultProfile, coderProfile]);
    await catalog.ready;

    expect(catalog.getDefault()).toMatchObject(defaultProfile);
    expect(catalog.get(DEFAULT_AGENT_PROFILE_NAME)).toBeUndefined();
    expect(catalog.list()).toEqual([coderProfile]);
    expect(catalog.inspect(DEFAULT_AGENT_PROFILE_NAME)).toBeUndefined();
    expect(() => catalog.resolveSelection({ profile: DEFAULT_AGENT_PROFILE_NAME })).toThrow(
      `Unknown agent profile: "${DEFAULT_AGENT_PROFILE_NAME}". Available agent profiles: coder`,
    );
    expect(warnings).toEqual([]);
    await catalog.dispose();
    await container.dispose();
  });

  it('re-projects and fires the source id on relevant registry changes, ignoring other keys', async () => {
    const { container, catalog, contribute } = makeCatalog();
    const seen: string[] = [];
    const subscription = catalog.onDidChange((sourceId) => seen.push(sourceId));

    const ownProfile = profile('own-ws-p');
    contribute('workspace', [ownProfile], { workspaceKey: 'wd_a' });
    expect(catalog.get('own-ws-p')).toBe(ownProfile);

    const globalProfile = profile('global-p');
    const globalHandle = contribute('user', [globalProfile]);
    expect(catalog.get('global-p')).toBe(globalProfile);

    const otherHandle = contribute('workspace', [profile('other-ws-p')], { workspaceKey: 'wd_b' });
    await otherHandle.dispose();
    expect(catalog.get('other-ws-p')).toBeUndefined();

    await globalHandle.dispose();
    expect(catalog.get('global-p')).toBeUndefined();

    expect(seen).toEqual(['workspace', 'user', 'user']);
    subscription.dispose();
    await catalog.dispose();
    await container.dispose();
  });

  it('keeps private profiles resolvable but rejects new dispatch from live and frozen catalogs', async () => {
    const { container, catalog } = makeCatalog();
    const initial = profile('worker');
    catalog.setContribution('hot', { profiles: [profile(DEFAULT_AGENT_PROFILE_NAME), initial] }, 10);
    const frozen = catalog.snapshot();
    expect(resolveSubagentDispatch(catalog, { profileName: DEFAULT_AGENT_PROFILE_NAME },
      { profileName: 'worker', snapshot: frozen }).selection.profile).toBe(initial);

    const hidden = normalizeAgentProfile({ name: 'worker', private: true, systemPrompt: () => 'hidden version' });
    catalog.setContribution('hot', { profiles: [profile(DEFAULT_AGENT_PROFILE_NAME), hidden] }, 10);
    expect(catalog.get('worker')).toBe(hidden);
    expect(catalog.list().map((entry) => entry.name)).not.toContain('worker');
    expect(() => resolveSubagentDispatch(catalog, { profileName: DEFAULT_AGENT_PROFILE_NAME },
      { profileName: 'worker', snapshot: frozen })).toThrow(/private and cannot be dispatched/);
    expect(() => resolveSubagentDispatch(catalog, { profileName: DEFAULT_AGENT_PROFILE_NAME },
      { profileName: 'worker' })).toThrow(/private and cannot be dispatched/);

    catalog.setContribution('hot', { profiles: [profile(DEFAULT_AGENT_PROFILE_NAME)] }, 10);
    expect(() => resolveSubagentDispatch(catalog, { profileName: DEFAULT_AGENT_PROFILE_NAME },
      { profileName: 'worker', snapshot: frozen })).toThrow(/Unknown agent profile/);

    const latest = normalizeAgentProfile({ name: 'worker', systemPrompt: () => 'new version' });
    catalog.setContribution('hot', { profiles: [profile(DEFAULT_AGENT_PROFILE_NAME), latest] }, 10);
    expect(resolveSubagentDispatch(catalog, { profileName: DEFAULT_AGENT_PROFILE_NAME },
      { profileName: 'worker', snapshot: catalog.snapshot() }).selection.profile).toBe(latest);
    await catalog.dispose();
    await container.dispose();
  });

  it('keeps the last good projection when a catalog contribution cannot be projected', async () => {
    const { container, catalog, warnings, contribute } = makeCatalog();
    const stable = profile('stable');
    contribute('user', [stable]);
    const snapshot = catalog.snapshot();
    const broken = profile('broken');
    Object.defineProperty(broken, 'name', {
      get: () => {
        throw new Error('broken profile getter');
      },
    });

    catalog.setContribution('broken', { profiles: [broken] }, 100);

    expect(catalog.get('stable')).toBe(stable);
    expect(catalog.snapshot()).toBe(snapshot);
    expect(warnings).toContainEqual(
      expect.stringContaining('keeping the last good catalog'),
    );
    await catalog.dispose();
    await container.dispose();
  });

  it("fires 'catalog' on reload", async () => {
    const { container, catalog } = makeCatalog();
    const seen: string[] = [];
    const subscription = catalog.onDidChange((sourceId) => seen.push(sourceId));

    await catalog.reload();

    expect(seen).toEqual(['catalog']);
    subscription.dispose();
    await catalog.dispose();
    await container.dispose();
  });

  it('resolves ready after the config snapshot is available', async () => {
    const { container, catalog } = makeCatalog();

    await expect(catalog.ready).resolves.toBeUndefined();
    await expect(catalog.load()).resolves.toBeUndefined();
    await catalog.dispose();
    await container.dispose();
  });

  it('serves the read surface and throws from getDefault without the default profile', async () => {
    const { container, catalog, contribute } = makeCatalog();
    expect(catalog.get('missing')).toBeUndefined();
    expect(catalog.inspect('missing')).toBeUndefined();
    expect(catalog.list()).toEqual([]);
    expect(() => catalog.getDefault()).toThrow(/not available/);

    const defaultProfile = profile(DEFAULT_AGENT_PROFILE_NAME);
    const coderProfile = profile('coder');
    contribute(BUILTIN_AGENT_PROFILE_SOURCE_ID, [defaultProfile]);
    contribute('user', [coderProfile]);

    expect(catalog.getDefault()).toMatchObject(defaultProfile);
    expect(catalog.get('coder')).toBe(coderProfile);
    expect(catalog.list()).toEqual([expect.objectContaining({ name: DEFAULT_AGENT_PROFILE_NAME }), coderProfile]);
    expect(catalog.inspect(DEFAULT_AGENT_PROFILE_NAME)).toEqual({
      name: DEFAULT_AGENT_PROFILE_NAME,
      profile: expect.objectContaining({ name: defaultProfile.name }),
      sourceId: BUILTIN_AGENT_PROFILE_SOURCE_ID,
      priority: 0,
      suppressed: [],
    });
    await catalog.dispose();
    await container.dispose();
  });
});
