import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'pathe';
import { HostFileSystem } from '#/os/backends/node-local/hostFsService';
import { symlinkDir } from '../../_base/utils/symlink';
import { createControlledPromise } from '@antfu/utils';
import { Event } from '#/_base/event';
import { Error2, ErrorCodes } from '#/errors';
import type { ILogService } from '#/_base/log/log';
import { RuntimeSkillDiscovery } from '#/workspace/workspaceSkillCatalog/runtimeSkillDiscovery';
import { FakeRuntime } from '#/runtime/fakeRuntime';
import type { Runtime } from '#/runtime/runtime';
import type { IHostFileSystem } from '#/os/interface/hostFileSystem';
import type { SkillToolInput } from '#/agent/tools/skill/skill';
import { stubWorkspaceContext } from '../../session/workspaceContext/stub-workspace-context';

import { SyncDescriptor } from '#/_base/di/descriptors';
import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices, type TestInstantiationService } from '#/_base/di/test';
import type { ContextMessage } from '#/agent/contextMemory/types';
import { IAgentPromptService, promptRetryFor } from '#/agent/prompt/prompt';
import { IAgentProfileService, type ProfileData } from '#/agent/profile/profile';
import { IAgentLoopService } from '#/agent/loop/loop';
import { IAgentSkillService } from '#/agent/skill/skill';
import { IPluginService } from '#/app/plugin/plugin';
import { IPluginUsageService } from '#/app/pluginUsage/pluginUsage';
import { IAgentScopeContext, makeAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { InMemorySkillCatalog } from '#/app/skillCatalog/registry';
import { parseSkillText } from '#/app/skillCatalog/parser';
import { summarizeSkill } from '#/app/skillCatalog/types';
import type { generate as kosongGenerate } from '#/kosong/contract/generate';
import { ISessionSkillCatalog } from '#/session/sessionSkillCatalog/skillCatalog';
import { ISessionContext } from '#/session/sessionContext/sessionContext';
import { ISessionMetadata } from '#/session/sessionMetadata/sessionMetadata';
import { IEventService } from '#/app/event/event';
import { IWorkAdmissionService } from '#/app/workAdmission/workAdmission';
import { WorkAdmissionService } from '#/app/workAdmission/workAdmissionService';
import { AgentSkillService } from '#/agent/skill/skillService';
import {
  MAX_SKILL_QUERY_DEPTH,
  NestedSkillTooDeepError,
  SkillToolInputSchema,
} from '#/agent/tools/skill/skill';
import { SkillTool } from '#/agent/tools/skill/skillTool';
import { ITelemetryService } from '#/app/telemetry/telemetry';
import { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { TOOL_SELECT_FLAG_ENV } from '#/agent/toolSelect/flag';
import { IAgentToolSelectService } from '#/agent/toolSelect/toolSelect';
import '#/agent/tools/select-tools/selectToolsTool';
import '#/agent/tools/select-tools/callTool';
import type { Turn } from '#/agent/loop/loop';
import { executeTool } from '../../tools/fixtures/execute-tool';
import { stubSkill } from '../../app/skillCatalog/stubs';
import { registerTestAgentWireServices } from '../../wire/stubs';
import {
  createTestAgent,
  InMemoryWireRecordPersistence,
  skillServices,
  type TestAgentContext,
} from '../../harness';

type GenerateFn = typeof kosongGenerate;

const COMMIT_SKILL = stubSkill('commit', {
  description: 'commit changes',
  path: '/skills/commit/SKILL.md',
  dir: '/skills/commit',
  content: '# Commit',
  metadata: {},
  source: 'user',
});

function stubSessionContext(sessionId = 'test-session'): ISessionContext {
  return {
    _serviceBrand: undefined,
    sessionId,
    workspaceId: 'test-workspace',
    sessionDir: '/sessions/test',
    metaScope: 'sessions/test',
    cwd: '/sessions/test',
    scope: (subKey?: string) => (subKey ? `sessions/test/${subKey}` : 'sessions/test'),
  };
}

function fakeTurn(): Turn {
  return {
    id: 1,
    signal: new AbortController().signal,
    ready: Promise.resolve(),
    result: Promise.resolve({ type: 'completed', steps: 0, truncated: false }),
    cancel: () => true,
  };
}

describe('AgentSkillService', () => {
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let prompted: ContextMessage[];
  let skills: InMemorySkillCatalog;

  beforeEach(() => {
    disposables = new DisposableStore();
    prompted = [];
    ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.definePartialInstance(IAgentPromptService, {
          enqueue: ({ message }: { message: ContextMessage }) => { prompted.push(message); return Promise.resolve({ launched: Promise.resolve(fakeTurn()) } as never); },
          inject: (message: ContextMessage) => { prompted.push(message); return Promise.resolve(fakeTurn()); },
          retry: () => Promise.resolve(undefined),
          clear: async () => {},
        });
        reg.definePartialInstance(IAgentLoopService, {
          status: () => ({ state: 'idle', activeTurnId: undefined, pendingTurnIds: [], hasPendingRequests: false, activeTraceId: undefined }),
        });
        reg.definePartialInstance(IAgentProfileService, {
          data: () => ({ executorId: 'native', executorProtocol: 'native' } as ProfileData),
        });
        registerTestAgentWireServices(reg, 'wire/skill-test');
        reg.definePartialInstance(ITelemetryService, { track: () => {}, track2: () => {} });
        reg.definePartialInstance(IAgentToolRegistryService, {
          register: () => ({ dispose: () => {} }),
        });
        reg.definePartialInstance(ISessionMetadata, {
          read: async () => ({ id: 'test-session', createdAt: 0, updatedAt: 0, archived: false }),
          getAgentExecutor: async () => undefined,
          update: async () => {},
        });
        reg.definePartialInstance(IEventService, { publish: () => {} });
        reg.defineInstance(ISessionContext, stubSessionContext());
        reg.defineInstance(IAgentScopeContext, makeAgentScopeContext({ agentId: 'main', agentScope: '' }));
        reg.define(IWorkAdmissionService, WorkAdmissionService);
      },
    });
    skills = new InMemorySkillCatalog();
    skills.register(COMMIT_SKILL);
    const skillCatalog: ISessionSkillCatalog = {
      _serviceBrand: undefined,
      catalog: skills,
      ready: Promise.resolve(),
      onDidChange: () => ({ dispose: () => {} }),
      load: async () => {},
      reload: async () => {},
      list: async () => skills.listSkills().map(summarizeSkill),
    };
    ix.set(ISessionSkillCatalog, skillCatalog);
    ix.set(IAgentSkillService, new SyncDescriptor(AgentSkillService));
  });
  afterEach(() => disposables.dispose());

  it('activate prompts with the rendered skill for a known skill', async () => {
    const svc = ix.get(IAgentSkillService);
    const turn = await svc.activate({ name: 'commit' });

    expect(turn).toBeDefined();
    expect(prompted).toHaveLength(1);
    expect(prompted[0]!.role).toBe('user');
    expect(prompted[0]!.origin).toMatchObject({
      kind: 'skill_activation',
      skillName: 'commit',
    });
  });

  it('loads a user command once with arguments and retains attachment content', async () => {
    skills.register(parseSkillText({
      skillMdPath: '/home/commands/brainstorm.md', skillDirName: 'brainstorm', source: 'user',
      text: 'Discuss $ARGUMENTS. Do not create files.',
    }));
    await ix.get(IAgentSkillService).activate({
      name: 'brainstorm', args: 'menu options', content: [{ type: 'text', text: 'Attached note' }],
    });
    expect(prompted).toHaveLength(1);
    expect(prompted[0]?.origin).toMatchObject({ trigger: 'user-slash', skillType: 'prompt' });
    const text = prompted[0]?.content[0];
    expect(text?.type).toBe('text');
    if (text?.type === 'text') {
      expect(text.text.match(/Discuss menu options\./g)).toHaveLength(1);
      expect(text.text).not.toContain('$ARGUMENTS');
    }
    expect(prompted[0]?.content[1]).toEqual({ type: 'text', text: 'Attached note' });
    expect(skills.getModelSkillListing()).not.toContain('brainstorm');
  });

  it('activate applies the same workspace usage gate as SkillTool', async () => {
    ix.stub(IPluginService, {
      pluginSkillOwner: async () => 'demo',
      getPluginInfo: async () => ({ enabled: true, state: 'ok' }),
    } as unknown as IPluginService);
    ix.stub(IPluginUsageService, {
      enabled: () => true,
      allows: async () => false,
    } as unknown as IPluginUsageService);

    const svc = ix.get(IAgentSkillService);
    await expect(svc.activate({ name: 'commit' })).rejects.toMatchObject({
      code: ErrorCodes.SKILL_NOT_FOUND,
      message: expect.stringContaining('disabled in this workspace'),
    });
  });

  it('activate throws for an unknown skill', async () => {
    const svc = ix.get(IAgentSkillService);
    await expect(svc.activate({ name: 'missing' })).rejects.toThrow(/not found/i);
  });

  it('activate waits for the catalog to be ready before resolving', async () => {
    let resolveReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const skills = new InMemorySkillCatalog();
    skills.register(COMMIT_SKILL);
    ix.set(ISessionSkillCatalog, {
      _serviceBrand: undefined,
      catalog: skills,
      ready,
      onDidChange: () => ({ dispose: () => {} }),
      load: async () => {},
      reload: async () => {},
      list: async () => skills.listSkills().map(summarizeSkill),
    } satisfies ISessionSkillCatalog);
    ix.set(IAgentSkillService, new SyncDescriptor(AgentSkillService));

    const svc = ix.get(IAgentSkillService);
    let finished = false;
    const activation = svc.activate({ name: 'commit' }).then(() => {
      finished = true;
    });

    await Promise.resolve();
    expect(finished).toBe(false);

    resolveReady();
    await activation;

    expect(finished).toBe(true);
    expect(prompted).toHaveLength(1);
  });
});

describe('SkillTool', () => {
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let prompted: ContextMessage[];
  let skills: InMemorySkillCatalog;

  beforeEach(() => {
    disposables = new DisposableStore();
    prompted = [];
    ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.definePartialInstance(IAgentPromptService, {
          enqueue: ({ message }: { message: ContextMessage }) => { prompted.push(message); return Promise.resolve({ launched: Promise.resolve(fakeTurn()) } as never); },
          inject: (message: ContextMessage) => { prompted.push(message); return Promise.resolve(fakeTurn()); },
          retry: () => Promise.resolve(undefined),
          clear: async () => {},
        });
        reg.definePartialInstance(IAgentLoopService, {
          status: () => ({ state: 'idle', activeTurnId: undefined, pendingTurnIds: [], hasPendingRequests: false, activeTraceId: undefined }),
        });
        reg.definePartialInstance(IAgentProfileService, {
          data: () => ({ executorId: 'native', executorProtocol: 'native' } as ProfileData),
        });
        registerTestAgentWireServices(reg, 'wire/skill-test');
        reg.definePartialInstance(ITelemetryService, { track: () => {}, track2: () => {} });
        reg.definePartialInstance(IAgentToolRegistryService, {
          register: () => ({ dispose: () => {} }),
        });
        reg.definePartialInstance(ISessionMetadata, {
          read: async () => ({ id: 'test-session', createdAt: 0, updatedAt: 0, archived: false }),
          getAgentExecutor: async () => undefined,
          update: async () => {},
        });
        reg.definePartialInstance(IEventService, { publish: () => {} });
        reg.defineInstance(ISessionContext, stubSessionContext());
        reg.defineInstance(IAgentScopeContext, makeAgentScopeContext({ agentId: 'main', agentScope: '' }));
        reg.define(IWorkAdmissionService, WorkAdmissionService);
      },
    });
    skills = new InMemorySkillCatalog();
    skills.register(COMMIT_SKILL);
    ix.set(ISessionSkillCatalog, {
      _serviceBrand: undefined,
      catalog: skills,
      ready: Promise.resolve(),
      onDidChange: () => ({ dispose: () => {} }),
      load: async () => {},
      reload: async () => {},
      list: async () => skills.listSkills().map(summarizeSkill),
    } satisfies ISessionSkillCatalog);
    ix.set(IAgentSkillService, new SyncDescriptor(AgentSkillService));
  });
  afterEach(() => disposables.dispose());

  function toolContext(args: SkillToolInput) {
    return {
      turnId: 0,
      toolCallId: 'call_skill',
      args,
      signal: new AbortController().signal,
    };
  }

  function stubSkillService(): IAgentSkillService {
    return {
      _serviceBrand: undefined,
      activate: () => Promise.reject(new Error('not implemented')),
      promptWithSkills: () => Promise.reject(new Error('not implemented')),
      recordModelToolActivation: () => {},
    };
  }

  function makeTool(
    ix: TestInstantiationService,
    depth?: number,
    text = '# Explicit $ARGUMENTS',
    fs: Partial<IHostFileSystem> = {},
    plugins?: IPluginService,
    usage?: IPluginUsageService,
  ): SkillTool {
    const fake = new FakeRuntime({ workspaceId: 'test', runtimeId: 'test', generation: '1' });
    Object.defineProperty(fake, 'fs', { value: {
      realpath: async (path: string) => path,
      readText: async () => text,
      ...fs,
    } as unknown as IHostFileSystem });
    const runtime: Runtime = fake;
    const tool = new SkillTool(
      ix.get(ISessionSkillCatalog),
      stubSkillService(),
      stubSessionContext(),
      {
        _serviceBrand: undefined,
        onDidChange: Event.None as Event<void>,
        inspect: () => runtime,
        isAvailable: () => true,
        acquire: () => ({ runtime, dispose: () => {}, track: (value) => value }),
      },
      stubWorkspaceContext('/workspace'),
      plugins,
      usage,
    );
    return depth === undefined ? tool : tool.withInitialQueryDepth(depth);
  }

  it('applies the workspace usage gate to name and explicit-path skill activation', async () => {
    const plugins = {
      pluginSkillOwner: async () => 'demo',
      getPluginInfo: async () => ({ enabled: true, state: 'ok' }),
    } as unknown as IPluginService;
    const usage = {
      enabled: () => true,
      allows: async () => false,
    } as unknown as IPluginUsageService;
    const tool = makeTool(ix, undefined, '# Explicit $ARGUMENTS', {}, plugins, usage);

    const byName = await executeTool(tool, toolContext({ skill: 'commit' }));
    const byPath = await executeTool(tool, toolContext({ path: 'skills/review.md' }));

    expect(byName).toMatchObject({ isError: true, output: expect.stringContaining('disabled in this workspace') });
    expect(byPath).toMatchObject({ isError: true, output: expect.stringContaining('disabled in this workspace') });
  });

  it('exposes metadata and schema for model-invoked skills', () => {
    const tool = makeTool(ix);

    expect(tool.name).toBe('Skill');
    expect(tool.parameters).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: {
        skill: { type: 'string' },
        args: { type: 'string' },
      },
    });
    expect(SkillToolInputSchema.safeParse({ skill: 'commit' }).success).toBe(true);
    expect(SkillToolInputSchema.safeParse({ skill: 'commit', args: '-m fix' }).success).toBe(true);
    expect(SkillToolInputSchema.safeParse({}).success).toBe(false);
    expect(SkillToolInputSchema.safeParse({ path: 'review.md' }).success).toBe(true);
    expect(SkillToolInputSchema.safeParse({ path: 'review.md', skill: 'commit' }).success).toBe(false);
  });

  it('loads an explicit file with args, provenance and resource root without replacing the catalog', async () => {
    const tool = makeTool(ix, undefined, '---\nname: commit\narguments: [target]\n---\nReview $target');
    const result = await executeTool(tool, toolContext({ path: 'skills/review.md', args: 'staged' }));
    expect(result.isError).not.toBe(true);
    expect(result.delivery).toMatchObject({ kind: 'steer', message: {
      origin: { skillName: 'commit', skillArgs: 'staged', skillPath: '/workspace/skills/review.md', skillSource: 'extra' },
    } });
    expect(JSON.stringify(result.delivery)).toContain('Review staged');
    expect(JSON.stringify(result.delivery)).toContain('/workspace/skills');
    expect(skills.getSkill('commit')).toEqual(COMMIT_SKILL);
    expect(skills.listSkills()).toHaveLength(1);
  });

  it('enforces user-only and inline restrictions for explicit paths', async () => {
    for (const metadata of ['disable-model-invocation: true', 'type: flow']) {
      const result = await executeTool(makeTool(ix, undefined, `---\nname: private\n${metadata}\n---\nSecret`), toolContext({ path: 'private.md' }));
      expect(result.isError).toBe(true);
      expect(result.delivery).toBeUndefined();
    }
  });

  it('rejects a plain user command both by name and by explicit model path', async () => {
    skills.register(parseSkillText({
      skillMdPath: '/workspace/.kiki/commands/brainstorm.md', skillDirName: 'brainstorm',
      source: 'project', text: 'Discuss options.',
    }));
    for (const input of [{ skill: 'brainstorm' }, { path: '.kiki/commands/brainstorm.md' }]) {
      const result = await executeTool(makeTool(ix, undefined, 'Discuss options.'), toolContext(input));
      expect(result.isError).toBe(true);
      expect(result.delivery).toBeUndefined();
      expect(result.output).toContain('only be triggered by the user');
    }
  });

  it('resolves only prompt command identities on every explicit load', async () => {
    const commandPath = '/workspace/.kiki/commands/brainstorm.md';
    skills.register(parseSkillText({
      skillMdPath: commandPath,
      skillDirName: 'brainstorm',
      source: 'project',
      text: 'Discuss options.',
    }));
    const realpath = vi.fn(async (path: string) => path);
    const tool = makeTool(ix, undefined, '# Independent', { realpath });

    await executeTool(tool, toolContext({ path: '/workspace/independent.md' }));
    await executeTool(tool, toolContext({ path: '/workspace/independent.md' }));

    expect(realpath.mock.calls.filter(([path]) => path === commandPath)).toHaveLength(2);
    expect(realpath).not.toHaveBeenCalledWith(COMMIT_SKILL.path);
  });

  it.each([false, true])('rejects a command symlink created or retargeted after an earlier check (existing: %s)', async existing => {
    const dir = await mkdtemp(join(tmpdir(), 'kiki-command-retarget-'));
    const link = join(dir, '.kiki', 'commands');
    try {
      await mkdir(join(dir, '.kiki'));
      for (const target of ['prompts-a', 'prompts-b']) {
        await mkdir(join(dir, target));
        await writeFile(join(dir, target, 'review.md'), '# Review');
      }
      await writeFile(join(dir, 'independent.md'), '# Independent');
      if (existing) await symlinkDir(join(dir, 'prompts-a'), link);
      const commandPath = '/workspace/.kiki/commands/review.md';
      skills.register(parseSkillText({ skillMdPath: commandPath, skillDirName: 'review', source: 'project', text: '# Review' }));
      const hostFs = new HostFileSystem();
      const tool = makeTool(ix, undefined, '# Independent', { realpath: async path => {
        const resolved = await hostFs.realpath(join(dir, path.slice('/workspace/'.length)));
        return `/workspace/${relative(dir, resolved)}`;
      } });
      expect((await executeTool(tool, toolContext({ path: '/workspace/independent.md' }))).isError).not.toBe(true);
      if (existing) await rm(link, { recursive: true, force: true });
      await symlinkDir(join(dir, 'prompts-b'), link);
      const result = await executeTool(tool, toolContext({ path: '/workspace/prompts-b/review.md' }));
      expect(result.isError).toBe(true);
      expect(result.delivery).toBeUndefined();
      expect(result.output).toContain('only be triggered by the user');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it.each(['file', 'directory'])('rejects physical aliases of a discovered command %s symlink', async (linkKind) => {
    const root = '/workspace/.kiki/commands';
    const target = '/workspace/prompts/review.md';
    const fs = {
      realpath: async (path: string) => path === `${root}/review.md` || path === '/workspace/alias.md' ? target : path,
      readText: async () => 'Review the current changes.',
      readdir: async () => [{ name: 'review.md', isFile: linkKind !== 'file', isDirectory: false, isSymbolicLink: linkKind === 'file' }],
      stat: async () => ({ isFile: true, isDirectory: false }),
    } as unknown as IHostFileSystem;
    const discovery = new RuntimeSkillDiscovery({ warn: vi.fn() } as unknown as ILogService, fs);
    const discovered = await discovery.discover([{ path: root, source: 'project', scanMode: 'commands' }]);
    expect(discovered.skills).toHaveLength(1);
    expect(discovered.skills[0]!.metadata.promptCommand).toBe(true);
    for (const skill of discovered.skills) skills.register(skill);
    const tool = makeTool(ix, undefined, '', fs);
    for (const path of [target, '/workspace/alias.md']) {
      const result = await executeTool(tool, toolContext({ path }));
      expect(result.isError).toBe(true);
      expect(result.delivery).toBeUndefined();
      expect(result.output).toContain('only be triggered by the user');
    }
    const ordinary = await executeTool(tool, toolContext({ path: '/workspace/independent.md' }));
    expect(ordinary.isError).not.toBe(true);
    expect(ordinary.delivery).toBeDefined();
  });

  it.each([ErrorCodes.OS_FS_NOT_FOUND, ErrorCodes.OS_FS_NOT_DIRECTORY])('ignores a vanished command with %s without losing live command protection', async (code) => {
    const root = '/workspace/.kiki/commands';
    let vanished = false;
    const fs = {
      realpath: async (path: string) => {
        if (path === `${root}/gone.md` && vanished) throw new Error2(code, 'Command path no longer exists');
        if (path === `${root}/live.md` || path === '/workspace/alias.md') return '/workspace/live.md';
        return path;
      },
      readText: async () => '# Instructions',
      readdir: async () => ['gone.md', 'live.md'].map((name) => ({ name, isFile: true, isDirectory: false })),
      stat: async () => ({ isFile: true, isDirectory: false }),
    } as unknown as IHostFileSystem;
    const discovered = await new RuntimeSkillDiscovery({ warn: vi.fn() } as unknown as ILogService, fs)
      .discover([{ path: root, source: 'project', scanMode: 'commands' }]);
    expect(discovered.skills).toHaveLength(2);
    for (const skill of discovered.skills) skills.register(skill);
    vanished = true;
    const tool = makeTool(ix, undefined, '', fs);
    const ordinary = await executeTool(tool, toolContext({ path: '/workspace/independent.md' }));
    expect(ordinary.isError).not.toBe(true);
    expect(ordinary.delivery).toBeDefined();
    for (const path of ['/workspace/live.md', '/workspace/alias.md']) {
      const result = await executeTool(tool, toolContext({ path }));
      expect(result.isError).toBe(true);
      expect(result.delivery).toBeUndefined();
      expect(result.output).toContain('only be triggered by the user');
    }
  });

  it.each([ErrorCodes.OS_FS_PERMISSION_DENIED, ErrorCodes.OS_FS_UNKNOWN])('does not ignore unresolved command identity errors with %s', async (code) => {
    const commandPath = '/workspace/.kiki/commands/private.md';
    skills.register(parseSkillText({ skillMdPath: commandPath, skillDirName: 'private', source: 'project', text: '# Private' }));
    const failure = new Error2(code, 'Cannot resolve command identity');
    const readText = vi.fn(async () => '# Independent');
    const tool = makeTool(ix, undefined, '', {
      realpath: async (path) => { if (path === commandPath) throw failure; return path; },
      readText,
    });
    await expect(executeTool(tool, toolContext({ path: '/workspace/independent.md' }))).rejects.toBe(failure);
    expect(readText).not.toHaveBeenCalled();
  });

  it('does not resolve a built-in command URI as a host file when checking command aliases', async () => {
    skills.register(stubSkill('built-in-command', {
      source: 'builtin',
      path: 'builtin://built-in-command',
      dir: 'builtin://built-in-command',
      metadata: { promptCommand: true, disableModelInvocation: true },
    }));
    const realpath = vi.fn(async (path: string) => {
      if (path.startsWith('builtin://')) throw new Error2(ErrorCodes.OS_FS_UNKNOWN, 'Not a host path');
      return path;
    });
    const result = await executeTool(
      makeTool(ix, undefined, '# Independent', { realpath }),
      toolContext({ path: '/workspace/independent.md' }),
    );
    expect(result.isError).not.toBe(true);
    expect(realpath).not.toHaveBeenCalledWith('builtin://built-in-command');
  });

  it('does not read outside an isolated runtime workspace', async () => {
    await expect(makeTool(ix).resolveExecution({ path: '/outside/skill.md' })).rejects.toThrow();
  });

  it('declares a sensitive canonical symlink target before reading skill content', async () => {
    const readText = vi.fn(async () => '# forbidden');
    const tool = makeTool(ix, undefined, '', { realpath: async () => '/workspace/.env', readText });
    const resolved = await tool.resolveExecution({ path: 'safe.md' });
    expect(resolved).toMatchObject({ accesses: [{ path: '/workspace/.env' }] });
    expect(readText).not.toHaveBeenCalled();
  });

  it.each([
    ['commands/review.md', '/workspace/ordinary.md'],
    ['ordinary.md', '/workspace/commands/review.md'],
  ])('keeps user-only command policy across a symlink from %s', async (path, target) => {
    const tool = makeTool(ix, undefined, '# user-only command', { realpath: async () => target });
    const result = await executeTool(tool, toolContext({ path }));
    expect(result.isError).toBe(true);
    expect(result.delivery).toBeUndefined();
    expect(result.output).toContain('only be triggered by the user');
  });

  it('uses the canonical path for admission and provenance without reading during preparation', async () => {
    const readText = vi.fn(async () => '# approved file');
    const tool = makeTool(ix, undefined, '', { realpath: async () => '/workspace/actual.md', readText });
    const execution = await tool.resolveExecution({ path: 'link.md' });
    expect(execution).toMatchObject({ display: { kind: 'skill_call', skill_name: '/workspace/actual.md' } });
    expect(readText).not.toHaveBeenCalled();
    const result = await executeTool(tool, toolContext({ path: 'link.md' }));
    expect(result.delivery).toMatchObject({ message: { origin: { skillPath: '/workspace/actual.md' } } });
    expect(readText).toHaveBeenCalledWith('/workspace/actual.md');
  });

  it('returns a tool error when the skill is unknown', async () => {
    const result = await executeTool(
      makeTool(ix),
      toolContext({ skill: 'missing' }),
    );

    expect(result).toMatchObject({
      isError: true,
      output: 'Skill "missing" not found in the current skill listing.',
    });
  });

  it('rejects skills that disable model invocation', async () => {
    skills.register(stubSkill('private', { metadata: { disableModelInvocation: true } }));

    const result = await executeTool(
      makeTool(ix),
      toolContext({ skill: 'private' }),
    );

    expect(result).toMatchObject({
      isError: true,
      output: 'Skill "private" can only be triggered by the user (model invocation is disabled).',
    });
  });

  it('rejects non-inline skill types in the current v1 runtime', async () => {
    skills.register(stubSkill('flow-only', { metadata: { type: 'flow' } }));

    const result = await executeTool(
      makeTool(ix),
      toolContext({ skill: 'flow-only' }),
    );

    expect(result).toMatchObject({
      isError: true,
      output: 'Skill "flow-only" is not an inline skill and cannot be invoked by the model in v1.',
    });
  });

  it('loads inline skills through the model-tool wrapper without exposing the body in output', async () => {
    const result = await executeTool(
      makeTool(ix),
      toolContext({ skill: 'commit', args: 'src/app.ts' }),
    );

    expect(result).toMatchObject({
      output: 'Skill "commit" loaded.',
    });
    expect(result.output).not.toContain('# Commit');
    expect(prompted).toHaveLength(0);
    expect(result.delivery?.kind).toBe('steer');
    expect(result.delivery?.message.origin).toMatchObject({
      kind: 'skill_activation',
      skillName: 'commit',
      trigger: 'model-tool',
    });
    expect(result.delivery?.message.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining(
        '<skill-loaded name="commit" trigger="model-tool" source="user" dir="/skills/commit" args="src/app.ts">',
      ),
    });
    expect(result.delivery?.message.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('ARGUMENTS: src/app.ts'),
    });
  });

  it('requires matching skills to invoke the Skill tool in its description', () => {
    const tool = makeTool(ix);
    expect(tool.description).toContain('BLOCKING REQUIREMENT');
    expect(tool.description).toContain('MUST call this tool');
  });

  it('honors initialQueryDepth as an alias for queryDepth', async () => {
    const nested = await executeTool(
      makeTool(ix, 2),
      toolContext({ skill: 'commit' }),
    );
    const root = await executeTool(
      makeTool(ix, 0),
      toolContext({ skill: 'commit' }),
    );

    expect(prompted).toHaveLength(0);
    expect(nested.delivery?.message.origin).toMatchObject({
      kind: 'skill_activation',
      trigger: 'nested-skill',
    });
    expect(root.delivery?.message.origin).toMatchObject({
      kind: 'skill_activation',
      trigger: 'model-tool',
    });
  });

  it('throws a structured recursion error when nested skill invocation is too deep', async () => {
    await expect(
      executeTool(
        makeTool(ix, MAX_SKILL_QUERY_DEPTH),
        toolContext({ skill: 'commit' }),
      ),
    ).rejects.toBeInstanceOf(NestedSkillTooDeepError);
    expect(prompted).toHaveLength(0);
  });
});

describe('AgentSkillService busy delivery (harness)', () => {
  let ctx: TestAgentContext;

  afterEach(async () => {
    await ctx.dispose();
  });

  it('commits managed activation receipts through inject and enqueue delivery', async () => {
    const catalog = new InMemorySkillCatalog();
    catalog.register(stubSkill('workflow', { content: 'Workflow: $ARGUMENTS', metadata: {} }));
    const gate = createControlledPromise<void>();
    let generateCalls = 0;
    const generate: GenerateFn = async (_chat, _systemPrompt, _tools, _history, callbacks, options) => {
      generateCalls += 1;
      options?.onRequestStart?.();
      if (generateCalls === 1) await gate;
      options?.signal?.throwIfAborted();
      await callbacks?.onMessagePart?.({ type: 'text', text: `response-${String(generateCalls)}` });
      options?.onStreamEnd?.();
      return {
        id: `managed-${String(generateCalls)}`,
        message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], toolCalls: [] },
        usage: { inputOther: 1, output: 1, inputCacheRead: 0, inputCacheCreation: 0 },
        finishReason: 'completed', rawFinishReason: 'stop', traceId: null,
      };
    };
    ctx = createTestAgent(skillServices(catalog), { generate, persistence: new InMemoryWireRecordPersistence() });
    const prompt = ctx.get(IAgentPromptService);
    const promptRetry = promptRetryFor(prompt);
    const initial = ctx.rpc.prompt({ input: [{ type: 'text', text: 'start' }] });
    await vi.waitFor(() => expect(generateCalls).toBe(1));

    const active = await ctx.get(IAgentSkillService).activate({
      name: 'workflow', args: 'active', userInput: '/workflow active', promptId: 'skill-active', retryFingerprint: 'fingerprint-active',
    });
    expect(active.turn_id).toBe(0);
    await expect(promptRetry.lookup('skill-active', 'fingerprint-active')).resolves.toMatchObject({
      status: 'running', userMessageId: 'skill-active',
    });
    await expect(ctx.get(IAgentSkillService).activate({
      name: 'workflow', args: 'active', userInput: '/workflow active', promptId: 'skill-active', retryFingerprint: 'fingerprint-active',
    })).rejects.toMatchObject({ code: ErrorCodes.INTERNAL });
    expect(generateCalls).toBe(1);

    gate.resolve();
    await initial;
    await ctx.untilTurnEnd();
    const replayActive = await ctx.get(IAgentSkillService).activate({
      name: 'workflow', args: 'active', userInput: '/workflow active', promptId: 'skill-active', retryFingerprint: 'fingerprint-active',
    });
    expect(replayActive.turn_id).toBe(0);
    expect(generateCalls).toBe(2);

    const idle = await ctx.get(IAgentSkillService).activate({
      name: 'workflow', args: 'idle', promptId: 'skill-idle', retryFingerprint: 'fingerprint-idle',
    });
    expect(idle.turn_id).toBe(1);
    await expect(promptRetry.lookup('skill-idle', 'fingerprint-idle')).resolves.toMatchObject({
      status: 'running', userMessageId: 'skill-idle',
    });
    const replayIdle = await ctx.get(IAgentSkillService).activate({
      name: 'workflow', args: 'idle', promptId: 'skill-idle', retryFingerprint: 'fingerprint-idle',
    });
    expect(replayIdle.turn_id).toBe(1);
    expect(generateCalls).toBe(2);
    await ctx.untilTurnEnd();
    expect(generateCalls).toBe(3);
  });

  it('single-flights managed retry operations and rejects target fingerprint changes', async () => {
    ctx = createTestAgent(skillServices(new InMemorySkillCatalog()));
    const retry = promptRetryFor(ctx.get(IAgentPromptService));
    const gate = createControlledPromise<void>();
    let calls = 0;
    const operation = async (): Promise<string> => {
      calls++;
      await gate;
      return 'activated';
    };
    const first = retry.run('retry-flight', 'target-a', operation);
    const second = retry.run('retry-flight', 'target-a', operation);
    await expect(retry.run('retry-flight', 'target-b', operation)).rejects.toMatchObject({
      code: ErrorCodes.PROMPT_ID_CONFLICT,
    });
    gate.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual(['activated', 'activated']);
    expect(calls).toBe(1);
  });

  it('preserves a managed launch rejection on retry without launching a second turn', async () => {
    const catalog = new InMemorySkillCatalog();
    catalog.register(stubSkill('workflow', { content: 'Workflow: $ARGUMENTS', metadata: {} }));
    ctx = createTestAgent(skillServices(catalog));
    const prompt = ctx.get(IAgentPromptService);
    const enqueue = vi.spyOn(ctx.get(IAgentLoopService), 'enqueue').mockImplementation(() => {
      throw new Error2(ErrorCodes.CONFIG_INVALID, 'model effort is unavailable', { details: { requiredParameter: 'effort' } });
    });
    const input = { name: 'workflow', args: 'retry-me', promptId: 'skill-launch-failure', retryFingerprint: 'fingerprint-failure' };
    try {
      await expect(ctx.get(IAgentSkillService).activate(input)).rejects.toMatchObject({ code: ErrorCodes.CONFIG_INVALID });
      await expect(promptRetryFor(prompt).lookup(input.promptId, input.retryFingerprint)).resolves.toMatchObject({ status: 'running' });
      expect(prompt.lookup(input.promptId)?.terminal?.state).toBe('failed');
      await expect(ctx.get(IAgentSkillService).activate(input)).rejects.toMatchObject({
        code: ErrorCodes.CONFIG_INVALID, details: { requiredParameter: 'effort' },
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
    } finally { enqueue.mockRestore(); }
  });


  it('keeps the accepted managed receipt after idle launch failure for retry', async () => {
    const catalog = new InMemorySkillCatalog();
    catalog.register(stubSkill('workflow', { content: 'Workflow: $ARGUMENTS', metadata: {} }));
    const generate: GenerateFn = async () => {
      throw new Error('fixture provider failed after admission');
    };
    ctx = createTestAgent(skillServices(catalog), { generate });
    const prompt = ctx.get(IAgentPromptService);
    const launched = await ctx.get(IAgentSkillService).activate({
      name: 'workflow', args: 'retry-me', promptId: 'skill-launch-failure', retryFingerprint: 'fingerprint-failure',
    });
    expect(launched.turn_id).toBe(0);
    await ctx.untilTurnEnd();
    await ctx.get(IAgentLoopService).settled();
    await expect(promptRetryFor(prompt).lookup('skill-launch-failure', 'fingerprint-failure')).resolves.toMatchObject({
      status: 'running', userMessageId: 'skill-launch-failure',
    });
  });

  it('steers the activation into the running turn and launches a new one when idle', async () => {
    const catalog = new InMemorySkillCatalog();
    catalog.register(
      stubSkill('workflow', {
        content: 'Workflow: $ARGUMENTS',
        metadata: {},
      }),
    );

    const gate = createControlledPromise<void>();
    let generateCalls = 0;
    const generate: GenerateFn = async (_chat, _systemPrompt, _tools, _history, callbacks, options) => {
      generateCalls += 1;
      const n = generateCalls;
      options?.onRequestStart?.();
      if (n === 1) await gate;
      options?.signal?.throwIfAborted();
      const text = `response-${String(n)}`;
      await callbacks?.onMessagePart?.({ type: 'text', text });
      options?.onStreamEnd?.();
      return {
        id: `mock-${String(n)}`,
        message: { role: 'assistant', content: [{ type: 'text', text }], toolCalls: [] },
        usage: { inputOther: 1, output: 1, inputCacheRead: 0, inputCacheCreation: 0 },
        finishReason: 'completed',
        rawFinishReason: 'stop',
        traceId: null,
      };
    };

    const persistence = new InMemoryWireRecordPersistence();
    ctx = createTestAgent(skillServices(catalog), { generate, persistence });

    const promptPromise = ctx.rpc.prompt({ input: [{ type: 'text', text: 'start' }] });
    await vi.waitFor(() => {
      expect(generateCalls).toBe(1);
    });

    const busyActivation = ctx.get(IAgentSkillService).activate({ name: 'workflow', args: 'mission-1' });
    const busyResult = await busyActivation;
    expect(busyResult.turn_id).toBe(0);
    expect(generateCalls).toBe(1);

    gate.resolve();
    await promptPromise;
    await ctx.untilTurnEnd();
    await ctx.get(IAgentLoopService).settled();

    const idleResult = await ctx.get(IAgentSkillService).activate({ name: 'workflow', args: 'mission-2' });
    expect(idleResult.turn_id).toBe(1);
    await ctx.untilTurnEnd();
    expect(generateCalls).toBe(3);

    const activations = ctx
      .contextData()
      .history.filter((m) => m.role === 'user' && m.origin?.kind === 'skill_activation');
    expect(activations.map((m) => (m.origin?.kind === 'skill_activation' ? m.origin.skillArgs : ''))).toEqual([
      'mission-1',
      'mission-2',
    ]);

    const types = persistence.records.map((record) => record.type);
    expect(types.filter((type) => type === 'turn.prompt')).toHaveLength(2);
    expect(types.filter((type) => type === 'turn.steer')).toHaveLength(1);
    const steer = persistence.records.find((record) => record.type === 'turn.steer');
    expect(steer).toMatchObject({ origin: { kind: 'skill_activation', skillArgs: 'mission-1' } });
  });

  it('queues a skill behind the target agent model switch dependency', async () => {
    const catalog = new InMemorySkillCatalog();
    catalog.register(stubSkill('workflow', { content: 'Workflow: $ARGUMENTS', metadata: {} }));
    ctx = createTestAgent(skillServices(catalog));
    const prompt = ctx.get(IAgentPromptService);
    const enqueue = vi.spyOn(prompt, 'enqueue').mockResolvedValue({
      id: 'switch-queued',
      userMessageId: 'switch-queued',
      createdAt: new Date().toISOString(),
      state: 'pending',
      message: {} as never,
      appendTiming: 'agent_idle',
      revision: 0,
      launched: Promise.resolve({ id: 7 } as unknown as Turn),
      completion: Promise.resolve({ promptId: 'switch-queued', state: 'blocked', result: undefined }),
    } as never);

    try {
      const launched = await ctx.get(IAgentSkillService).activate({
        name: 'workflow',
        afterModelSwitch: 'switch-1',
      });
      expect(launched).toMatchObject({ state: 'queued', prompt_id: 'switch-queued' });
      expect(launched.turn_id).toBeUndefined();
      expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
        execution: { afterModelSwitch: 'switch-1' },
        waitForLaunch: false,
      }));
    } finally {
      enqueue.mockRestore();
    }
  });

  it('rejects skill activation for an external executor instead of sending an ordinary prompt', async () => {
    const catalog = new InMemorySkillCatalog();
    catalog.register(stubSkill('workflow', { content: 'Workflow: $ARGUMENTS', metadata: {} }));
    ctx = createTestAgent(skillServices(catalog));
    const profile = ctx.get(IAgentProfileService);
    const binding = profile.data();
    vi.spyOn(profile, 'data').mockReturnValue({ ...binding, executorId: 'external-test', executorProtocol: 'acp-v1' });

    await expect(ctx.get(IAgentSkillService).activate({ name: 'workflow' })).rejects.toMatchObject({
      code: ErrorCodes.REQUEST_INVALID,
      message: expect.stringContaining('ordinary prompts'),
    });
  });

  it('tracks live consecutive skill-chain depth in the agent loop without depth injection and resets after non-skill work', async () => {
    const catalog = new InMemorySkillCatalog();
    for (const name of ['s1', 's2', 's3', 's4']) {
      catalog.register(stubSkill(name, { content: `Loaded ${name}`, metadata: {} }));
    }
    ctx = createTestAgent(skillServices(catalog));
    ctx.get(IAgentToolRegistryService).register({
      name: 'Work',
      foregroundPolicy: 'instant',
      description: 'Non-skill work',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      resolveExecution: () => ({
        approvalRule: '',
        execute: async () => ({ output: 'work done' }),
      }),
    });
    ctx.configure({ tools: ['Skill', 'Work'] });

    ctx.mockNextResponse({ type: 'function', id: 'c1', name: 'Skill', arguments: JSON.stringify({ skill: 's1' }) });
    ctx.mockNextResponse({ type: 'function', id: 'c2', name: 'Skill', arguments: JSON.stringify({ skill: 's2' }) });
    ctx.mockNextResponse({ type: 'function', id: 'c3', name: 'Skill', arguments: JSON.stringify({ skill: 's3' }) });
    ctx.mockNextResponse({ type: 'function', id: 'c4', name: 'Skill', arguments: JSON.stringify({ skill: 's4' }) });
    ctx.mockNextResponse({ type: 'function', id: 'c4-retry', name: 'Skill', arguments: JSON.stringify({ skill: 's4' }) });
    ctx.mockNextResponse({ type: 'function', id: 'c5', name: 'Work', arguments: '{}' });
    ctx.mockNextResponse({ type: 'function', id: 'c6', name: 'Skill', arguments: JSON.stringify({ skill: 's4' }) });
    ctx.mockNextResponse({ type: 'text', text: 'all done' });

    await ctx.rpc.prompt({ input: [{ type: 'text', text: 'run chain' }] });
    await ctx.untilTurnEnd();

    const history = ctx.contextData().history;
    const activations = history
      .filter((m) => m.role === 'user' && m.origin?.kind === 'skill_activation')
      .map((m) => (m.origin?.kind === 'skill_activation' ? { name: m.origin.skillName, trigger: m.origin.trigger } : null));
    expect(activations).toEqual([
      { name: 's1', trigger: 'model-tool' },
      { name: 's2', trigger: 'nested-skill' },
      { name: 's3', trigger: 'nested-skill' },
      { name: 's4', trigger: 'model-tool' },
    ]);

    for (const rejectedId of ['c4', 'c4-retry']) {
      const rejected = history.find((m) => m.role === 'tool' && m.toolCallId === rejectedId);
      expect(rejected).toBeDefined();
      expect(JSON.stringify(rejected?.content)).toContain(`exceeded the maximum depth of ${String(MAX_SKILL_QUERY_DEPTH)}`);
    }
  });

  it('injects exact active plugin tool names with SelectTools and CallTool guidance when loading a plugin skill', async () => {
    const catalog = new InMemorySkillCatalog();
    catalog.register(stubSkill('bilibili-operator', {
      source: 'extra',
      path: '/plugins/kiki-bilibili/skills/bilibili-operator/SKILL.md',
      dir: '/plugins/kiki-bilibili/skills/bilibili-operator',
      content: 'Use bilibili_discover and bilibili_watch.',
      plugin: { id: 'kiki-bilibili' },
      metadata: {},
    }));
    catalog.register(stubSkill('plain-skill', {
      source: 'user',
      content: 'Plain instructions.',
      metadata: {},
    }));
    ctx = createTestAgent(skillServices(catalog));
    const registry = ctx.get(IAgentToolRegistryService);
    const regDiscover = registry.register({
      name: 'plugin__kiki_bilibili__bilibili_discover',
      foregroundPolicy: 'instant',
      description: 'Discover',
      parameters: { type: 'object', properties: {} },
      resolveExecution: () => ({ approvalRule: '', execute: async () => ({ output: 'ok' }) }),
    }, { source: 'plugin' });
    const regWatch = registry.register({
      name: 'plugin__kiki_bilibili__bilibili_watch',
      foregroundPolicy: 'instant',
      description: 'Watch',
      parameters: { type: 'object', properties: {} },
      resolveExecution: () => ({ approvalRule: '', execute: async () => ({ output: 'ok' }) }),
    }, { source: 'plugin' });
    const regOther = registry.register({
      name: 'plugin__other_plugin__other_tool',
      foregroundPolicy: 'instant',
      description: 'Other',
      parameters: { type: 'object', properties: {} },
      resolveExecution: () => ({ approvalRule: '', execute: async () => ({ output: 'ok' }) }),
    }, { source: 'plugin' });
    const regDisabled = registry.register({
      name: 'plugin__kiki_bilibili__bilibili_publish',
      foregroundPolicy: 'instant',
      description: 'Publish',
      parameters: { type: 'object', properties: {} },
      resolveExecution: () => ({ approvalRule: '', execute: async () => ({ output: 'ok' }) }),
    }, { source: 'plugin' });
    try {
      vi.stubEnv(TOOL_SELECT_FLAG_ENV, '1');
      ctx.get(IAgentToolSelectService);
      ctx.configure({
        provider: {
          type: 'anthropic',
          apiKey: 'test-key',
          baseUrl: 'https://api.example.test/v1',
          model: 'gemini-4-neon',
        },
        modelCapabilities: {
          image_in: false,
          video_in: false,
          audio_in: false,
          thinking: false,
          tool_use: true,
          max_context_tokens: 128_000,
        },
        tools: [
          'Skill',
          'plugin__kiki_bilibili__bilibili_discover',
          'plugin__kiki_bilibili__bilibili_watch',
          'plugin__other_plugin__other_tool',
        ],
      });

      ctx.mockNextResponse({ type: 'function', id: 'call_plugin_skill', name: 'Skill', arguments: JSON.stringify({ skill: 'bilibili-operator' }) });
      ctx.mockNextResponse({ type: 'function', id: 'call_plain_skill', name: 'Skill', arguments: JSON.stringify({ skill: 'plain-skill' }) });
      ctx.mockNextResponse({ type: 'text', text: 'done' });

      await ctx.rpc.prompt({ input: [{ type: 'text', text: 'load both skills' }] });
      await ctx.untilTurnEnd();

      const skillMessages = ctx.contextData().history
        .filter((m) => m.role === 'user' && m.origin?.kind === 'skill_activation')
        .map((m) => m.content.map((p) => (p.type === 'text' ? p.text : '')).join(''));

      const biliMsg = skillMessages.find((text) => text.includes('name="bilibili-operator"'));
      expect(biliMsg).toBeDefined();
      expect(biliMsg).toContain(
        'Active plugin tools (load with SelectTools, then call through CallTool using these exact names): plugin__kiki_bilibili__bilibili_discover, plugin__kiki_bilibili__bilibili_watch',
      );
      expect(biliMsg).not.toContain('plugin__kiki_bilibili__bilibili_publish');
      expect(biliMsg).not.toContain('plugin__other_plugin__other_tool');

      const plainMsg = skillMessages.find((text) => text.includes('name="plain-skill"'));
      expect(plainMsg).toBeDefined();
      expect(plainMsg).not.toContain('Active plugin tools');
    } finally {
      vi.unstubAllEnvs();
      await regDiscover.dispose();
      await regWatch.dispose();
      await regOther.dispose();
      await regDisabled.dispose();
    }
  });
});
