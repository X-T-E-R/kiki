import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { bootstrap, ensureMainAgent, IAgentToolPolicyService, IAgentToolRegistryService, ICapabilityService, IConfigService, IPluginHostService, ISessionManager, ISessionOptionalCapabilityService, IWorkspaceService, logSeed } from '#/index';
import { IAgentLifecycleService } from '#/session/agentLifecycle/agentLifecycle';
import { matchPermissionRule } from '#/agent/permissionRules/matchesRule';
import { IPluginService } from '#/app/plugin/plugin';

it.runIf(process.env['KIKI_DIVE_TEST_RELEASE'])('projects the installed computer preset through real main and child registries and isolates approvals by action', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'dive-session-'));
  const workDir = join(homeDir, 'workdir');
  await mkdir(workDir);
  await mkdir(join(homeDir, 'agents'));
  await writeFile(join(homeDir, 'agents', 'desktop.md'), '---\nname: desktop\ndescription: Computer operator\ntools:\n  - plugin__kiki_dive__*\n---\nUse the assigned desktop.\n');
  vi.stubEnv('PATH', homeDir);
  vi.stubEnv('KIKI_HOME', homeDir);
  vi.stubEnv('USERPROFILE', homeDir);
  vi.stubEnv('HOME', homeDir);
  vi.stubEnv('KIKI_DIVE_PREREQUISITE_ASSET_DIR', process.env['KIKI_DIVE_TEST_RELEASE']);
  vi.stubEnv('KIKI_DIVE_DEVICE_RUNTIME_FILE', join(homeDir, 'offline.json'));
  const { app, memoryReady } = bootstrap({ homeDir, osHomeDir: homeDir, cwd: workDir, interactive: false,
    clientIdentity: { productName: 'test', version: '0.7.8', platform: process.platform } },
  logSeed({ level: 'error', globalLogPath: join(homeDir, 'test.log'), globalMaxBytes: 2e6, globalFiles: 2, sessionMaxBytes: 2e6, sessionFiles: 2 }));
  try {
    await memoryReady;
    await app.accessor.get(IPluginHostService).ready;
    const workspaceId = (await app.accessor.get(IWorkspaceService).createOrTouch(workDir)).id;
    const session = await app.accessor.get(ISessionManager).create({ workspaceId, workDir });
    const main = await ensureMainAgent(session);
    const agents = session.accessor.get(IAgentLifecycleService);
    const ns = 'plugin__kiki_dive__';
    const active = async (agent: typeof main) => {
      const registry = agent.accessor.get(IAgentToolRegistryService);
      const policy = agent.accessor.get(IAgentToolPolicyService);
      await registry.prepare();
      const tools = registry.list().filter((tool) => tool.name.startsWith(ns));
      expect(tools).toHaveLength(4);
      return tools.filter((tool) => policy.isToolActive(tool.name, tool.source)).map((tool) => tool.name);
    };
    expect(await active(main)).toHaveLength(4);
    const endpoint = { base_url: 'https://example.test/v1', model: 'fixture', provider_type: 'openai' as const, capabilities: [], max_context_size: 8192, credential: { kind: 'env' as const, env: 'DIVE_TEST_KEY' } };
    const ordinary = await agents.create({ binding: { endpoint, toolOverride: { tools: ['plugin__*'] } } });
    expect(await active(ordinary)).toEqual([]);
    const profile = await agents.create({ binding: { endpoint, profile: 'desktop' } });
    expect(await active(profile)).toHaveLength(4);
    const granted = await agents.create({ binding: { endpoint, toolOverride: { tools: [ns + 'dive_targets'] } } });
    expect(await active(granted)).toEqual([ns + 'dive_targets']);
    const config = app.accessor.get(IConfigService);
    await config.replace('tools', { disabled: [ns + 'dive_targets'] });
    expect(await active(granted)).toEqual([]);
    expect(await active(main)).toHaveLength(3);
    const optional = session.accessor.get(ISessionOptionalCapabilityService);
    await optional.set('computer', 'off');
    expect(await active(main)).toEqual([]);
    expect(await active(profile)).toEqual([]);
    await optional.set('computer', 'inherit');
    await config.replace('tools', { disabled: [] });
    const registry = main.accessor.get(IAgentToolRegistryService);
    const resolve = async (toolName: string, args: unknown) => {
      const execution = await registry.resolve(toolName)!.resolveExecution(args);
      if (!('execute' in execution)) throw new Error(JSON.stringify(execution.output));
      return { approval: execution.sessionApprovalRule ?? execution.approvalRule,
        matches: (pattern: string, decision: 'allow' | 'deny') => Boolean(matchPermissionRule({ toolName, execution, rule: { pattern, decision, scope: 'user' } })) };
    };
    for (const [tool, write] of [['dive_targets', 'forget'], ['dive_windows', 'focus']] as const) {
      const list = await resolve(ns + tool, { action: 'list' });
      const change = await resolve(ns + tool, { action: write });
      expect(list.matches(list.approval, 'allow')).toBe(true);
      expect(change.matches(list.approval, 'allow')).toBe(false);
      expect(change.matches(`${ns}${tool}(${write})`, 'deny')).toBe(true);
    }
    const oldClick = 'mcp__kiki-computer__click';
    const mix = { actions: [{ kind: 'scroll' }, { kind: 'click', x: 10, y: 20 }] };
    const act = ns + 'dive_act';
    const mixed = await resolve(act, mix);
    expect(mixed.matches(oldClick, 'deny')).toBe(true);
    expect(mixed.matches(`${act}(scroll)`, 'allow')).toBe(false);
    expect((await resolve(act, { actions: [{ kind: 'scroll' }] })).matches(oldClick, 'deny')).toBe(false);
    await config.replace('tools', { disabled: [oldClick] });
    expect(await active(main)).toHaveLength(4);
    await expect(registry.resolve(act)!.resolveExecution(mix)).resolves.toMatchObject({ isError: true });
    await config.replace('permission', { rules: [{ pattern: 'mcp__kiki-computer__invoke_menu', decision: 'deny', scope: 'user' }] });
    expect((await app.accessor.get(IPluginService).listPlugins()).find((plugin) => plugin.id === 'kiki-dive')?.enabled).toBe(false);
    const capabilities = app.accessor.get(ICapabilityService);
    const id = 'kiki-computer';
    const compatibility = await capabilities.getCapability(id);
    expect(compatibility.plan).toBeUndefined();
    expect(compatibility.steps[0]?.detail).toContain('invoke_menu');
    await config.replace('permission', { rules: [] });
    const install = async () => {
      const initial = await capabilities.getCapability(id);
      expect(initial.state).toBe('partial');
      const plan = initial.plan!;
      let progress = await capabilities.installCapability(id, plan.artifact.sha256);
      expect(progress.install.running).toBe(true);
      while (progress.install.running) {
        expect(progress.steps).toEqual([]);
        await delay(1000);
        progress = await capabilities.getCapability(id);
      }
      expect(progress.install.error).toBeUndefined();
      expect(progress.state).toBe('ready');
      return plan.destination;
    };
    const binary = await install();
    const jar = join(binary, '..', 'assets', 'scrcpy-server-v4.0.jar');
    const damaged = await readFile(jar);
    damaged[117] = damaged[117]! ^ 1;
    await writeFile(jar, damaged);
    expect(await install()).toBe(binary);
    const sha = async (file: string) => createHash('sha256').update(await readFile(file)).digest('hex');
    expect(await sha(binary)).toBe('8c66bd03e57e11c0e0b4bd31efe5038166a539a1e55de2a9aeb976746e1947ad');
    expect(await sha(jar)).toBe('84924bd564a1eb6089c872c7521f968058977f91f5ff02514a8c74aff3210f3a');
  } finally {
    await app.dispose();
    vi.unstubAllEnvs();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 4 });
  }
}, 90000);
